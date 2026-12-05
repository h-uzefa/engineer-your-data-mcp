import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ident, literal, type DataEngine } from "../engine/engine.js";
import { UserError, detectFormat, pathExists } from "../engine/workspace.js";
import { limitArg, registerTool, sourceArg, type ToolRegistrar } from "./common.js";

const MAX_LISTED_FILES = 1000;
const MAX_INLINE_ROWS = 5000;
const SKIPPED_DIRS = new Set(["node_modules", "__pycache__"]);

export const registerFileTools: ToolRegistrar = (server, engine) => {
  registerTool(
    server,
    "list_files",
    {
      title: "List workspace files",
      description:
        "List files in a workspace directory. Hidden files/directories and node_modules are skipped. Data files are tagged with their format.",
      inputSchema: z.object({
        directory: z.string().default(".").describe("Workspace-relative directory."),
        pattern: z
          .string()
          .optional()
          .describe("Glob matched against file names, e.g. '*.csv' or 'events_202?_*.parquet'."),
        recursive: z.boolean().default(false).describe("Include subdirectories."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ directory, pattern, recursive }) => {
      const root = await engine.workspace.resolve(directory, { mustExist: true });
      if (!(await stat(root)).isDirectory()) throw new UserError(`Not a directory: ${directory}`);
      const matcher = pattern ? globToRegExp(pattern) : undefined;
      const files: { path: string; size: number; modified: string; format?: string }[] = [];
      let truncated = false;

      const walk = async (dir: string): Promise<void> => {
        const entries = await readdir(dir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (recursive && !SKIPPED_DIRS.has(entry.name)) await walk(full);
            continue;
          }
          if (!entry.isFile() || (matcher && !matcher.test(entry.name))) continue;
          if (files.length >= MAX_LISTED_FILES) {
            truncated = true;
            return;
          }
          const info = await stat(full);
          files.push({
            path: engine.workspace.relative(full),
            size: info.size,
            modified: info.mtime.toISOString(),
            format: detectFormat(full),
          });
        }
      };
      await walk(root);
      return { directory: engine.workspace.relative(root), files, total: files.length, truncated };
    },
  );

  registerTool(
    server,
    "describe_data",
    {
      title: "Describe a dataset",
      description:
        "Show a dataset's columns and types, its row count, and a few sample rows. Use this first on any file or table you haven't seen.",
      inputSchema: z.object({
        source: sourceArg,
        preview_rows: z.number().int().min(0).max(50).default(5).describe("Sample rows to include."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ source, preview_rows }) =>
      engine.withSource(source, async (relation) => {
        const columns = await engine.columns(relation);
        const page = await engine.page(`SELECT * FROM ${relation}`, [], Math.max(preview_rows, 1));
        return {
          source,
          ...(await fileMetadata(engine, source)),
          row_count: page.row_count,
          column_count: columns.length,
          columns,
          preview: page.rows.slice(0, preview_rows),
        };
      }),
  );

  registerTool(
    server,
    "read_rows",
    {
      title: "Read rows",
      description:
        "Read a page of rows from a dataset, optionally selecting columns. For filtering, joins or aggregation use `query`.",
      inputSchema: z.object({
        source: sourceArg,
        columns: z.array(z.string()).optional().describe("Columns to return (default: all)."),
        limit: limitArg(50),
        offset: z.number().int().min(0).default(0).describe("Rows to skip."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ source, columns, limit, offset }) =>
      engine.withSource(source, async (relation) => {
        if (columns?.length) await engine.requireColumns(relation, columns);
        const select = columns?.length ? columns.map(ident).join(", ") : "*";
        return { source, ...(await engine.page(`SELECT ${select} FROM ${relation}`, [], limit, offset)) };
      }),
  );

  registerTool(
    server,
    "write_file",
    {
      title: "Write a data file",
      description:
        "Write a dataset to a workspace file. Pass `source` (a file or session table) to export it, or `rows` to write small inline data. " +
        "The format comes from the extension: .csv, .tsv, .json (array), .jsonl/.ndjson, .parquet, .xlsx. Existing files are only replaced with overwrite=true.",
      inputSchema: z.object({
        path: z.string().min(1).describe("Workspace-relative output path."),
        source: sourceArg.optional(),
        rows: z
          .array(z.record(z.string(), z.unknown()))
          .min(1)
          .max(MAX_INLINE_ROWS)
          .optional()
          .describe(`Inline records (up to ${MAX_INLINE_ROWS}). Prefer \`source\` for anything already in a file or table.`),
        overwrite: z.boolean().default(false).describe("Replace the file if it exists."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: target, source, rows, overwrite }) => {
      if ((source === undefined) === (rows === undefined)) {
        throw new UserError("Pass exactly one of `source` or `rows`.");
      }
      const absolute = await engine.workspace.resolve(target, { mustExist: false });
      const copyOptions = copyOptionsFor(absolute);
      if (absolute.endsWith(".xlsx")) engine.requireExcel();
      if (!overwrite && (await pathExists(absolute))) {
        throw new UserError(`File already exists: ${target}. Pass overwrite=true to replace it.`);
      }

      const copy = async (relation: string) => {
        await mkdir(path.dirname(absolute), { recursive: true });
        await engine.exec(`COPY (SELECT * FROM ${relation}) TO ${literal(absolute)} (${copyOptions})`);
        const written = await engine.all(`SELECT count(*) AS n FROM ${relation}`);
        return {
          path: engine.workspace.relative(absolute),
          rows_written: Number(written.rows[0]?.n ?? 0),
          bytes: (await stat(absolute)).size,
        };
      };
      if (!rows) return engine.withSource(source!, copy);
      const staged = await engine.stageRecords(rows);
      try {
        return await copy(engine.reader(staged, "json"));
      } finally {
        await engine.unstage(staged);
      }
    },
  );
};

function copyOptionsFor(file: string): string {
  switch (path.extname(file).toLowerCase()) {
    case ".csv":
      return "FORMAT csv, HEADER true";
    case ".tsv":
      return "FORMAT csv, HEADER true, DELIMITER '\t'";
    case ".json":
      return "FORMAT json, ARRAY true";
    case ".jsonl":
    case ".ndjson":
      return "FORMAT json";
    case ".parquet":
      return "FORMAT parquet";
    case ".xlsx":
      return "FORMAT xlsx, HEADER true";
    default:
      throw new UserError(`Unsupported output extension '${path.extname(file)}'. Use .csv, .tsv, .json, .jsonl, .ndjson, .parquet or .xlsx.`);
  }
}

async function fileMetadata(engine: DataEngine, source: string): Promise<Record<string, unknown>> {
  if (await engine.tableExists(source)) return { kind: "table" };
  const absolute = await engine.workspace.resolve(source, { mustExist: true });
  const info = await stat(absolute);
  return { kind: "file", format: detectFormat(absolute), size: info.size, modified: info.mtime.toISOString() };
}


export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}
