import {
  DuckDBConnection,
  DuckDBInstance,
  DuckDBTypeId,
  StatementType,
  type DuckDBResultReader,
  type DuckDBValue,
} from "@duckdb/node-api";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { log } from "../log.js";
import {
  SUPPORTED_EXTENSIONS,
  UserError,
  Workspace,
  detectFormat,
  type FileFormat,
} from "./workspace.js";

/** Hard cap on rows returned to the model in a single tool result. */
export const MAX_ROWS = 1000;
/** Text cells longer than this are shortened in results shown to the model. */
export const MAX_CELL_CHARS = 2000;
const EXCEL_INSTALL_WAIT_MS = 8000;

export interface EngineOptions {
  /** Cancel any single statement that runs longer than this. Default 120 s. */
  queryTimeoutMs?: number;
  /** DuckDB memory_limit, e.g. "4GB". Default: half of system memory. Larger work spills to disk. */
  memoryLimit?: string;
  /**
   * Load DuckDB's excel extension so .xlsx files can be read (default true). Its first use downloads
   * the extension; false never loads or downloads it, so the engine stays off the network, and
   * reading an .xlsx file fails with an explanation.
   */
  excel?: boolean;
}

export const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

export type Row = Record<string, unknown>;
export type Param = DuckDBValue;
export interface Column {
  name: string;
  type: string;
}
export interface RowSet {
  columns: Column[];
  rows: Row[];
}
export interface Page extends RowSet {
  row_count: number;
  returned: number;
  truncated: boolean;
}

export const ident = (name: string): string => `"${name.replaceAll('"', '""')}"`;
export const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;

const INTEGER_TYPES = new Set<DuckDBTypeId>([
  DuckDBTypeId.TINYINT,
  DuckDBTypeId.SMALLINT,
  DuckDBTypeId.INTEGER,
  DuckDBTypeId.BIGINT,
  DuckDBTypeId.UTINYINT,
  DuckDBTypeId.USMALLINT,
  DuckDBTypeId.UINTEGER,
  DuckDBTypeId.UBIGINT,
  DuckDBTypeId.HUGEINT,
  DuckDBTypeId.UHUGEINT,
]);

/**
 * An in-process DuckDB database sandboxed to the workspace.
 *
 * DuckDB itself enforces the sandbox: external access is disabled except for
 * the workspace and a private scratch directory, and the configuration is
 * locked so SQL written by the model cannot loosen it.
 *
 * Statements run one at a time on a single connection.
 */
export class DataEngine {
  private queue: Promise<unknown> = Promise.resolve();
  private excelUnavailable?: string;
  /** Opened with `excel: false`: the extension is never loaded or downloaded. */
  private excelOff = false;
  private readonly csvCache = new Map<string, CsvOptions>();
  private closed = false;

  private constructor(
    readonly workspace: Workspace,
    private readonly instance: DuckDBInstance,
    private readonly conn: DuckDBConnection,
    private readonly scratchDir: string,
    private readonly queryTimeoutMs: number,
  ) {}

  static async create(workspace: Workspace, options: EngineOptions = {}): Promise<DataEngine> {
    const scratchDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "eyd-")));
    const instance = await DuckDBInstance.create(":memory:");
    let conn: DuckDBConnection | undefined;
    try {
      conn = await instance.connect();
      const engine = new DataEngine(workspace, instance, conn, scratchDir, options.queryTimeoutMs ?? 120_000);
      if (options.excel ?? true) await engine.loadExcel();
      else engine.excelOff = true;
      const memoryLimit = options.memoryLimit ?? `${Math.floor(os.totalmem() / 2 / 1024 / 1024)}MB`;
      await conn.run(`SET memory_limit = ${literal(memoryLimit)}`);
      await conn.run(`SET temp_directory = ${literal(path.join(scratchDir, "spill"))}`);
      await conn.run(
        `SET allowed_directories = [${literal(workspace.root)}, ${literal(scratchDir)}]`,
      );
      await conn.run("SET enable_external_access = false");
      await conn.run("SET autoinstall_known_extensions = false");
      await conn.run("SET lock_configuration = true");
      return engine;
    } catch (err) {
      conn?.closeSync();
      instance.closeSync();
      await rm(scratchDir, { recursive: true, force: true });
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.queue.catch(() => undefined);
    this.conn.closeSync();
    this.instance.closeSync();
    await rm(this.scratchDir, { recursive: true, force: true });
  }

  /** Run a statement and return every row. Only use for bounded results. */
  async all(sql: string, params: Param[] = []): Promise<RowSet> {
    return this.exclusive(async () => toRowSet(await this.conn.runAndReadAll(sql, params)));
  }

  /** Run a statement, reading at most `limit` rows. */
  async head(sql: string, limit: number, params: Param[] = []): Promise<RowSet & { more: boolean }> {
    return this.exclusive(async () => {
      const reader = await this.conn.streamAndReadUntil(sql, limit + 1, params);
      try {
        const set = toRowSet(reader);
        const more = set.rows.length > limit || !reader.done;
        return { ...set, rows: set.rows.slice(0, limit), more };
      } finally {
        reader.closeSync();
      }
    });
  }

  async exec(sql: string, params: Param[] = []): Promise<void> {
    await this.exclusive(() => this.conn.run(sql, params));
  }

  /** Count rows and return the first `limit` (after `offset`) rows of a SELECT. */
  async page(selectSql: string, params: Param[], limit: number, offset = 0): Promise<Page> {
    const count = await this.all(`SELECT count(*) AS n FROM (\n${selectSql}\n)`, params);
    const rowCount = Number(count.rows[0]?.n ?? 0);
    const data = await this.all(
      `SELECT * FROM (\n${selectSql}\n) LIMIT ${clampLimit(limit)} OFFSET ${Math.max(0, offset)}`,
      params,
    );
    return {
      row_count: rowCount,
      returned: data.rows.length,
      truncated: offset + data.rows.length < rowCount,
      ...data,
    };
  }

  /**
   * Run `fn` against a `source`: a session table name, or a data file inside
   * the workspace. CSV files are read with options adapted to the file
   * (encoding, ragged rows, types that change past DuckDB's detection
   * sample); every adaptation is reported in `warnings` on the result.
   */
  async withSource<T extends object>(
    source: string,
    fn: (relation: string) => Promise<T>,
  ): Promise<T & { warnings?: string[] }> {
    if (TABLE_NAME.test(source) && (await this.tableExists(source))) return fn(ident(source));
    const absolute = await this.workspace.resolve(source, { mustExist: true });
    const format = detectFormat(absolute);
    if (!format) {
      throw new UserError(
        `'${source}' is neither a session table nor a supported data file (${SUPPORTED_EXTENSIONS}).`,
      );
    }
    if (format !== "csv") return fn(this.reader(absolute, format));

    const csv = await this.csvOptions(absolute);
    for (;;) {
      try {
        const result = await fn(csvReader(absolute, csv));
        return csv.warnings.length ? { ...result, warnings: [...csv.warnings] } : result;
      } catch (err) {
        if (!adaptCsv(csv, err)) throw err;
      }
    }
  }

  reader(absolutePath: string, format: FileFormat): string {
    const file = literal(absolutePath);
    switch (format) {
      case "csv":
        return `read_csv(${file})`;
      case "json":
        return `read_json_auto(${file})`;
      case "parquet":
        return `read_parquet(${file})`;
      case "xlsx":
        this.requireExcel();
        return `read_xlsx(${file})`;
    }
  }

  async columns(relation: string): Promise<Column[]> {
    const described = await this.all(`DESCRIBE SELECT * FROM ${relation}`);
    return described.rows.map((r) => ({ name: String(r.column_name), type: String(r.column_type) }));
  }

  /** Check that every name exists in the relation's columns; returns them unchanged. */
  async requireColumns(relation: string, names: string[]): Promise<Column[]> {
    const columns = await this.columns(relation);
    const known = new Set(columns.map((c) => c.name));
    const missing = names.filter((n) => !known.has(n));
    if (missing.length) {
      throw new UserError(
        `Unknown column(s): ${missing.join(", ")}. Available: ${columns.map((c) => c.name).join(", ")}`,
      );
    }
    return columns;
  }

  async saveAs(table: string, selectSql: string, params: Param[] = []): Promise<void> {
    assertTableName(table);
    await this.exec(`CREATE OR REPLACE TABLE ${ident(table)} AS (\n${selectSql}\n)`, params);
  }

  async tableExists(table: string): Promise<boolean> {
    const result = await this.all(
      "SELECT 1 FROM duckdb_tables() WHERE schema_name = 'main' AND table_name = ?",
      [table],
    );
    return result.rows.length > 0;
  }

  async listTables(): Promise<{ name: string; row_count: number; columns: number }[]> {
    const result = await this.all(
      "SELECT table_name, estimated_size, column_count FROM duckdb_tables() WHERE schema_name = 'main' ORDER BY table_name",
    );
    return result.rows.map((r) => ({
      name: String(r.table_name),
      row_count: Number(r.estimated_size),
      columns: Number(r.column_count),
    }));
  }

  /** Reject anything but a single read-only statement. */
  async assertReadOnlyQuery(sql: string): Promise<void> {
    await this.exclusive(async () => {
      const statements = await this.conn.extractStatements(sql);
      if (statements.count !== 1) {
        throw new UserError(`Provide exactly one SQL statement (got ${statements.count}).`);
      }
      const prepared = await statements.prepare(0);
      try {
        if (prepared.statementType !== StatementType.SELECT) {
          throw new UserError(
            "Only read-only statements (SELECT, WITH, DESCRIBE, SUMMARIZE) are allowed. Use save_as to keep a result as a table.",
          );
        }
      } finally {
        prepared.destroySync();
      }
    });
  }

  /** Write JSON records to a scratch NDJSON file DuckDB is allowed to read. */
  async stageRecords(records: unknown[]): Promise<string> {
    const file = path.join(this.scratchDir, `staged-${Date.now()}-${Math.random().toString(36).slice(2)}.ndjson`);
    await writeFile(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    return file;
  }

  async unstage(file: string): Promise<void> {
    await rm(file, { force: true });
  }

  requireExcel(): void {
    if (this.excelOff) {
      throw new UserError(
        "Excel files are not read here: this engine runs without DuckDB's excel extension, so it never downloads anything. " +
          "Save the sheet as CSV (or JSON or Parquet) and read that instead.",
      );
    }
    if (this.excelUnavailable) {
      throw new UserError(
        `Excel support is unavailable: ${this.excelUnavailable}. ` +
          "Every other format works. Excel needs a one-time download of DuckDB's excel extension; once it is downloaded, restart the server.",
      );
    }
  }

  /**
   * Excel support is a DuckDB extension that must be loaded before the
   * sandbox locks. If it isn't downloaded yet, fetch it without letting a
   * slow or missing network block startup: wait briefly, then let the
   * download finish in the background for the next start.
   */
  private async loadExcel(): Promise<void> {
    try {
      await this.conn.run("LOAD excel");
      return;
    } catch {
      // Not installed yet.
    }
    const install = installExcelExtension();
    const outcome = await Promise.race([
      install.then(() => "installed" as const),
      new Promise<"waiting">((resolve) => setTimeout(resolve, EXCEL_INSTALL_WAIT_MS, "waiting").unref()),
    ]).catch((err: Error) => err);
    if (outcome === "installed") {
      try {
        await this.conn.run("LOAD excel");
        return;
      } catch (err) {
        this.excelUnavailable = `the excel extension failed to load (${firstLine(err)})`;
        return;
      }
    }
    if (outcome === "waiting") {
      this.excelUnavailable = "the excel extension is still downloading";
      install.catch((err) => log.error("excel extension download failed", firstLine(err)));
    } else {
      this.excelUnavailable = `the excel extension could not be downloaded (${firstLine(outcome)})`;
    }
  }

  /** Reader options learned per file version (path, size, mtime). */
  private async csvOptions(file: string): Promise<CsvOptions> {
    const info = await stat(file);
    const key = `${file}:${info.size}:${info.mtimeMs}`;
    let csv = this.csvCache.get(key);
    if (!csv) {
      csv = { warnings: [] };
      if (await this.looksRagged(file)) {
        csv.nullPadding = true;
        csv.warnings.push(
          "Rows have different numbers of fields. Short rows were padded with NULL and extra fields became extra columns (column3, ...). Check the file for stray delimiters.",
        );
      }
      this.csvCache.set(key, csv);
    }
    return csv;
  }

  /**
   * When row lengths vary, DuckDB's sniffer silently falls back to a single
   * column named like "a,b,c". Detect that and confirm padding fixes it.
   */
  private async looksRagged(file: string): Promise<boolean> {
    let plain: RowSet;
    try {
      plain = await this.all(`SELECT Columns FROM sniff_csv(${literal(file)})`);
    } catch {
      // Unreadable as-is (e.g. not UTF-8): the real read reports and adapts to that.
      return false;
    }
    const columns = plain.rows[0]?.Columns as { name: string }[] | undefined;
    if (columns?.length !== 1 || !/[,;\t|]/.test(columns[0]!.name)) return false;
    const padded = await this.all(`SELECT Columns FROM sniff_csv(${literal(file)}, null_padding = true)`);
    return ((padded.rows[0]?.Columns as unknown[] | undefined)?.length ?? 0) > 1;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Data engine is closed"));
    const guarded = () => this.withTimeout(fn);
    const run = this.queue.then(guarded, guarded);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async withTimeout<T>(fn: () => Promise<T>): Promise<T> {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      this.conn.interrupt();
    }, this.queryTimeoutMs);
    try {
      return await fn();
    } catch (err) {
      if (timedOut) {
        throw new UserError(
          `Query cancelled after the ${Math.round(this.queryTimeoutMs / 1000)} s time limit. ` +
            "Filter, aggregate or sample first (e.g. USING SAMPLE 10%), or save an intermediate result with save_as.",
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

interface CsvOptions {
  encoding?: "latin-1";
  nullPadding?: boolean;
  fullSample?: boolean;
  warnings: string[];
}

function csvReader(file: string, csv: CsvOptions): string {
  const options = [literal(file)];
  if (csv.encoding) options.push(`encoding = ${literal(csv.encoding)}`);
  // DuckDB's parallel scanner can't combine null_padding with quoted newlines.
  if (csv.nullPadding) options.push("null_padding = true", "parallel = false");
  if (csv.fullSample) options.push("sample_size = -1");
  return `read_csv(${options.join(", ")})`;
}

/** Adjust reader options after a read error; false when the error isn't one we can adapt to. */
function adaptCsv(csv: CsvOptions, err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (!csv.encoding && /not utf-8 encoded|invalid unicode/i.test(message)) {
    csv.encoding = "latin-1";
    csv.warnings.push("The file is not valid UTF-8, so it was read as Latin-1. Check accented characters if it uses another encoding.");
    return true;
  }
  if (!csv.fullSample && /CSV Error/.test(message) && /Could not convert/.test(message)) {
    csv.fullSample = true;
    csv.warnings.push(
      "Some values didn't match the column types guessed from the first rows, so types were detected from the whole file. Columns with mixed values are read as text; data_quality_report shows which.",
    );
    return true;
  }
  return false;
}

/** Download the excel extension using a separate, unsandboxed DuckDB instance. */
async function installExcelExtension(): Promise<void> {
  const instance = await DuckDBInstance.create(":memory:");
  try {
    const conn = await instance.connect();
    try {
      await conn.run("INSTALL excel");
    } finally {
      conn.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0]!;
}

export function assertTableName(table: string): void {
  if (!TABLE_NAME.test(table)) {
    throw new UserError(
      `Invalid table name '${table}': use letters, digits and underscores, starting with a letter or underscore.`,
    );
  }
}

export function clampLimit(limit: number): number {
  return Math.min(Math.max(1, Math.floor(limit)), MAX_ROWS);
}

function toRowSet(reader: DuckDBResultReader): RowSet {
  const names = reader.columnNames();
  const types = reader.columnTypes();
  const rows = reader.getRowObjectsJson().map((row) => {
    const out: Row = {};
    names.forEach((name, i) => {
      out[name] = toJsonValue(row[name], types[i]!.typeId);
    });
    return out;
  });
  return { columns: names.map((name, i) => ({ name, type: types[i]!.toString() })), rows };
}

/** DuckDB serialises 64/128-bit integers and decimals as strings; make them numbers when exact enough. */
function toJsonValue(value: unknown, typeId: DuckDBTypeId): unknown {
  if (typeof value !== "string") return value;
  if (typeId === DuckDBTypeId.VARCHAR && value.length > MAX_CELL_CHARS) {
    return `${value.slice(0, MAX_CELL_CHARS)}… [${value.length - MAX_CELL_CHARS} more characters]`;
  }
  if (INTEGER_TYPES.has(typeId)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value;
  }
  if (typeId === DuckDBTypeId.DECIMAL) {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  return value;
}
