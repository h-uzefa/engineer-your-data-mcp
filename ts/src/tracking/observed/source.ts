import { stat } from "node:fs/promises";
import path from "node:path";
import { TABLE_NAME, ident, literal, type DataEngine } from "../../engine/engine.js";
import { UserError, pathExists, type Workspace } from "../../engine/workspace.js";
import { layoutFields, type Layout } from "./formats.js";

/** Something to SELECT from, with the DuckDB type of each field the layout reads. */
export interface Relation {
  sql: string;
  types: Map<string, string>;
}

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
  if (TABLE_NAME.test(source) && (await engine.tableExists(source))) return describe(engine, ident(source), layout);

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
      return { sql: `read_json(${list}, format = 'auto', columns = {${columns}})`, types };
    }
    case "csv":
      // All text: timestamps and JSON properties are parsed per value, so no column type is guessed from the first rows.
      return describe(engine, `read_csv(${list}, all_varchar = true${unionByName})`, layout);
    case "parquet":
      return describe(engine, `read_parquet(${list}${unionByName})`, layout);
  }
}

async function describe(engine: DataEngine, sql: string, layout: Layout): Promise<Relation> {
  const fields = layoutFields(layout);
  const columns = await engine.requireColumns(sql, fields);
  const types = new Map(columns.filter((c) => fields.includes(c.name)).map((c) => [c.name, c.type]));
  return { sql, types };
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
