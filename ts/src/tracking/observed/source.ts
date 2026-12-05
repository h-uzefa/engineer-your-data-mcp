import { stat } from "node:fs/promises";
import path from "node:path";
import { TABLE_NAME, ident, literal, type DataEngine } from "../../engine/engine.js";
import { UserError, pathExists, type Workspace } from "../../engine/workspace.js";
import { layoutFields, type Layout } from "./formats.js";

/** Something to SELECT from, with the DuckDB type of each field the layout reads. */
export interface Relation {
  sql: string;
  types: Map<string, string>;
  /**
   * With `layout.otherFieldsAreProperties`: SQL over a row of `sql` giving those fields as a MAP(VARCHAR, JSON),
   * and whether a NULL value in it means the property wasn't sent. Absent when the source has no other field.
   */
  otherFields?: { map: string; nullIsMissing: boolean };
  /**
   * Fields of a generic source that are not read: every other column of a table, CSV or Parquet file, or the
   * other top-level keys of the first `sampled` JSON records. Absent for vendor layouts.
   */
  unread?: { names: string[]; sampled?: number };
}

/** JSON records whose keys are listed to name the fields a generic source doesn't read; the rest are not parsed for it. */
export const KEY_SAMPLE = 1000;

type Container = "json" | "csv" | "parquet";

const CONTAINERS: Record<string, Container> = {
  ".json": "json",
  ".jsonl": "json",
  ".ndjson": "json",
  ".csv": "csv",
  ".tsv": "csv",
  ".parquet": "parquet",
};
/** DuckDB decompresses these itself. Parquet compresses internally, so PostHog's `.parquet.zst` is plain Parquet. */
const COMPRESSION = new Set([".gz", ".zst"]);
const GLOB = /[*?[]/;

/**
 * Open a session table, a workspace file or a glob of files.
 *
 * `vendorExport` files whose names don't reveal a format are read as JSON
 * lines, the only layout vendors' raw exports use (Segment's S3 files are
 * named `<timestamp>.<uuid>.gz`).
 */
export async function openSource(engine: DataEngine, source: string, layout: Layout, vendorExport: boolean): Promise<Relation> {
  if (TABLE_NAME.test(source) && (await engine.tableExists(source))) return describe(engine, ident(source), layout, "typed", vendorExport);

  const files = await matchFiles(engine, source);
  const archive = files.find((file) => path.extname(file).toLowerCase() === ".zip");
  if (archive) {
    throw new UserError(
      `'${engine.workspace.relative(archive)}' is a zip archive. Unzip it and point the source at the files inside, e.g. 'export/*.json.gz'.`,
    );
  }
  const containers = new Set(files.map((file) => containerOf(file) ?? (vendorExport ? "json" : undefined)));
  if (containers.has(undefined)) {
    const unknown = files.find((file) => !containerOf(file))!;
    throw new UserError(
      `Can't tell the format of '${engine.workspace.relative(unknown)}'. Use .json, .jsonl, .ndjson, .csv, .tsv or .parquet (optionally .gz or .zst), or load it into a table first.`,
    );
  }
  if (containers.size > 1) {
    throw new UserError(`'${source}' matches files of different formats (${[...containers].join(", ")}). Use one source per format.`);
  }

  const list = `[${files.map((file) => literal(globLiteral(engine.workspace, file))).join(", ")}]`;
  const unionByName = files.length > 1 ? ", union_by_name = true" : "";
  switch ([...containers][0]!) {
    case "json": {
      if (layout.otherFieldsAreProperties) return jsonRecords(list, layout);
      // Naming the fields makes DuckDB skip the rest of each record and keep properties as raw JSON.
      // Letting it infer a schema would merge every event's properties into one struct and lose
      // both the per-value JSON types and the difference between a missing key and a null.
      const types = new Map(
        layoutFields(layout).map((field) => [
          field,
          field === layout.event || field === layout.trackOnly?.field ? "VARCHAR" : "JSON",
        ]),
      );
      const columns = [...types].map(([field, type]) => `${literal(field)}: ${literal(type)}`).join(", ");
      const relation: Relation = { sql: `read_json(${list}, format = 'auto', columns = {${columns}})`, types };
      if (!vendorExport) relation.unread = await unreadKeys(engine, list, layout);
      return relation;
    }
    case "csv":
      // All text: timestamps and JSON properties are parsed per value, so no column type is guessed from the first rows.
      return describe(engine, `read_csv(${list}, all_varchar = true${unionByName})`, layout, "text", vendorExport);
    case "parquet":
      return describe(engine, `read_parquet(${list}${unionByName})`, layout, "typed", vendorExport);
  }
}

/**
 * A relation with a fixed set of columns. `cells` says how values of the other columns become properties:
 * "typed" columns by their DuckDB type (VARCHAR a string, numbers and DECIMAL a number, BOOLEAN a boolean,
 * STRUCT and MAP an object, LIST an array, dates and times a string). A CSV is read as "text", so each of its
 * columns is typed as a whole, as a warehouse column would be: when every cell in it is a JSON value (a number,
 * boolean, object or array), each keeps its JSON type; otherwise the column is text and every cell a string, so
 * text that only sometimes looks like a number (zip codes, coupon codes) is not taken for type drift.
 * An empty cell or NULL is a property not sent.
 */
async function describe(engine: DataEngine, sql: string, layout: Layout, cells: "typed" | "text", vendorExport: boolean): Promise<Relation> {
  const fields = layoutFields(layout);
  const columns = await engine.requireColumns(sql, fields);
  const types = new Map(columns.filter((c) => fields.includes(c.name)).map((c) => [c.name, c.type]));
  const others = columns.map((c) => c.name).filter((name) => !fields.includes(name));
  if (vendorExport) return { sql, types };
  if (!layout.otherFieldsAreProperties) return { sql, types, unread: { names: others } };
  if (!others.length) return { sql, types, unread: { names: [] } };
  const json = cells === "text" ? await jsonColumns(engine, sql, others) : new Set<string>();
  const value = (name: string) => (json.has(name) ? `try_cast(${ident(name)} AS JSON)` : `to_json(${ident(name)})`);
  const map = `MAP {${others.map((name) => `${literal(name)}: ${value(name)}`).join(", ")}}`;
  return { sql, types, otherFields: { map, nullIsMissing: true }, unread: { names: [] } };
}

/** The text columns in which every non-empty cell is a JSON value, found in one scan of the source. */
async function jsonColumns(engine: DataEngine, sql: string, names: string[]): Promise<Set<string>> {
  const tests = names.map((name, i) => `bool_and(${ident(name)} IS NULL OR try_cast(${ident(name)} AS JSON) IS NOT NULL) AS ${ident(`c${i}`)}`);
  const { rows } = await engine.all(`SELECT ${tests.join(", ")} FROM ${sql}`);
  return new Set(names.filter((_, i) => rows[0]?.[`c${i}`] === true));
}

/**
 * JSON records whose top-level keys, other than the event and the timestamp, are the properties. Each
 * record is read whole as a map, so every value keeps its JSON type and a missing key stays apart from a
 * null; a record that is not a JSON object (or repeats a key) has no event name and is skipped as unnamed.
 */
function jsonRecords(list: string, layout: Layout): Relation {
  const timestamp = (layout.timestamp as { field: string }).field;
  let name = "record";
  while (name === layout.event || name === timestamp) name = `_${name}`;
  const record = ident(name);
  const sql = `(SELECT ${record}[${literal(layout.event)}] ->> '$' AS ${ident(layout.event)}, ${record}[${literal(timestamp)}] AS ${ident(timestamp)}, ${record}
    FROM (SELECT try_cast("json" AS MAP(VARCHAR, JSON)) AS ${record} FROM read_json_objects(${list}, format = 'auto')))`;
  return {
    sql,
    types: new Map([
      [layout.event, "VARCHAR"],
      [timestamp, "JSON"],
    ]),
    // The event and timestamp keys are in the layout's internal names, so they are not counted as properties.
    otherFields: { map: record, nullIsMissing: false },
    unread: { names: [] },
  };
}

/** Top-level keys of the first JSON records (all of them, when there are no more than KEY_SAMPLE) that the layout doesn't read. */
async function unreadKeys(engine: DataEngine, list: string, layout: Layout): Promise<Relation["unread"]> {
  const fields = layoutFields(layout);
  // One record past the sample tells whether there are more.
  const { rows } = await engine.all(
    `WITH head AS MATERIALIZED (SELECT "json" FROM read_json_objects(${list}, format = 'auto') LIMIT ${KEY_SAMPLE + 1}),
       numbered AS (SELECT "json", row_number() OVER () AS n FROM head)
     SELECT DISTINCT unnest(json_keys("json")) AS key, (SELECT count(*) FROM head) AS records
     FROM numbered WHERE n <= ${KEY_SAMPLE} AND json_type("json") = 'OBJECT'
     ORDER BY key`,
  );
  const names = rows.map((r) => String(r.key)).filter((key) => !fields.includes(key));
  return rows.some((r) => Number(r.records) > KEY_SAMPLE) ? { names, sampled: KEY_SAMPLE } : { names };
}

/** Real paths of the matched files, all inside the workspace, in a stable order. */
async function matchFiles(engine: DataEngine, source: string): Promise<string[]> {
  const { workspace } = engine;
  if (!GLOB.test(source)) {
    if (TABLE_NAME.test(source) && !(await pathExists(path.resolve(workspace.root, source)))) {
      throw new UserError(`'${source}' is neither a session table nor a file in the workspace.`);
    }
    const file = await workspace.resolve(source, { mustExist: true });
    if (!(await stat(file)).isFile()) {
      throw new UserError(`'${source}' is a directory. Use a glob such as '${source}/*.json.gz'.`);
    }
    return [file];
  }

  // Resolve the directory part through symlinks; DuckDB's sandbox only knows the workspace's real path.
  const segments = path.resolve(workspace.root, source).split(path.sep);
  const firstGlob = segments.findIndex((segment) => GLOB.test(segment));
  const base = await workspace.resolve(segments.slice(0, firstGlob).join(path.sep) || path.sep, { mustExist: false });
  if (!(await pathExists(base))) throw noMatch(source);
  const pattern = path.join(globLiteral(workspace, base), ...segments.slice(firstGlob));
  // DuckDB's glob also matches hidden files (.DS_Store, .git/...); skip them, as shells do, unless the pattern names them.
  const hidden = (file: string) => path.relative(base, file).split(path.sep).some((segment) => segment.startsWith("."));
  const wantsHidden = segments.slice(firstGlob).some((segment) => segment.startsWith("."));

  const listed = await engine.all("SELECT file FROM glob(?) ORDER BY file", [pattern]);
  const files: string[] = [];
  for (const row of listed.rows) {
    if (!wantsHidden && hidden(String(row.file))) continue;
    // A symlink inside the workspace may point outside it.
    const file = await workspace.resolve(String(row.file), { mustExist: true });
    if ((await stat(file)).isFile()) files.push(file);
  }
  if (!files.length) throw noMatch(source);
  return files;
}

/**
 * DuckDB expands glob characters in every path it reads; bracketing them makes
 * a real path match only itself. The workspace root stays as written, because
 * DuckDB checks paths against it before expanding them.
 */
function globLiteral(workspace: Workspace, file: string): string {
  return workspace.root + file.slice(workspace.root.length).replace(/[*?[]/g, "[$&]");
}

function containerOf(file: string): Container | undefined {
  let name = path.basename(file).toLowerCase();
  const outer = path.extname(name);
  if (COMPRESSION.has(outer)) name = name.slice(0, -outer.length);
  return CONTAINERS[path.extname(name)];
}

function noMatch(source: string): UserError {
  return new UserError(`No files match '${source}' in the workspace.`);
}
