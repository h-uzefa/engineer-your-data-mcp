import type { CallToolResult, McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MAX_ROWS, TABLE_NAME, type DataEngine } from "../engine/engine.js";
import { UserError } from "../engine/workspace.js";
import { log } from "../log.js";

export const sourceArg = z
  .string()
  .min(1)
  .describe(
    "A workspace-relative data file (.csv, .tsv, .json, .jsonl, .ndjson, .parquet, .xlsx) or the name of a session table created with save_as.",
  );

export const saveAsArg = z
  .string()
  .regex(TABLE_NAME, "Use letters, digits and underscores, starting with a letter or underscore")
  .optional()
  .describe(
    "Store the full result as a session table with this name (replacing any table of that name). Later calls can use it as `source` or in SQL.",
  );

export const limitArg = (defaultRows: number) =>
  z
    .number()
    .int()
    .min(1)
    .max(MAX_ROWS)
    .default(defaultRows)
    .describe(`Maximum rows to return (1-${MAX_ROWS}).`);

export interface ToolSpec<S extends z.ZodObject> {
  title: string;
  description: string;
  inputSchema: S;
  annotations: ToolAnnotations;
}

/**
 * Register a tool whose handler returns a JSON-serialisable payload.
 * Errors become `isError` results with a readable message instead of
 * protocol errors, so the model can correct its call.
 */
export function registerTool<S extends z.ZodObject>(
  server: McpServer,
  name: string,
  spec: ToolSpec<S>,
  handler: (args: z.output<S>) => Promise<unknown>,
): void {
  server.registerTool(name, spec, (async (args: z.output<S>): Promise<CallToolResult> => {
    try {
      const payload = await handler(args);
      return { content: [{ type: "text", text: fitToLimit(payload) }] };
    } catch (err) {
      const message = errorMessage(err);
      if (isDuckDbError(message)) log.info(`tool ${name}: ${message.split("\n")[0]}`);
      else if (!(err instanceof UserError)) log.error(`tool ${name} failed`, err);
      const hint = hintFor(message);
      return { isError: true, content: [{ type: "text", text: hint ? `${message}\n\nHint: ${hint}` : message }] };
    }
  }) as never);
}

/**
 * Keep results within what MCP clients accept (Claude Code rejects tool
 * output over ~25k tokens by default). Row lists are trimmed and flagged;
 * anything else that is still too large becomes an actionable error.
 */
export const MAX_RESULT_CHARS = 60_000;
const ROW_KEYS = ["rows", "preview", "records"] as const;

export function fitToLimit(payload: unknown): string {
  const text = JSON.stringify(payload);
  if (text.length <= MAX_RESULT_CHARS) return text;
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    const key = ROW_KEYS.find((k) => Array.isArray(record[k]) && (record[k] as unknown[]).length > 1);
    if (key) {
      const rows = record[key] as unknown[];
      const trimmed = (keep: number) =>
        JSON.stringify({
          ...record,
          [key]: rows.slice(0, keep),
          ...("returned" in record ? { returned: keep } : {}),
          truncated: true,
          note: `Only the first ${keep} of ${rows.length} rows fit in the response. Select fewer columns, aggregate, or use write_file to export.`,
        });
      let keep = Math.max(1, Math.floor(rows.length * (MAX_RESULT_CHARS / text.length) * 0.9));
      for (;;) {
        const out = trimmed(keep);
        if (out.length <= MAX_RESULT_CHARS) return out;
        if (keep === 1) break;
        keep = Math.max(1, Math.floor(keep * 0.7));
      }
    }
  }
  throw new UserError(
    `The result is too large to return (${text.length} characters). Narrow it, e.g. pass fewer \`columns\`, or export it with write_file.`,
  );
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Point the model at the fix for common messy-file failures. */
function hintFor(message: string): string | undefined {
  if (/unicode|utf-?8|encoding/i.test(message)) {
    return "The file is probably not UTF-8. Read it with query, e.g. SELECT * FROM read_csv('file.csv', encoding='latin-1'), and save_as a table.";
  }
  if (/CSV Error|Could not convert string|sniff/i.test(message)) {
    return "CSV auto-detection guessed wrong. Use query with explicit options, e.g. read_csv('file.csv', all_varchar=true) or read_csv('file.csv', delim=';', header=true, ignore_errors=true), then save_as a table.";
  }
  return undefined;
}

/** SQL errors (bad column, syntax, sandbox denial) are caused by the call, not by a bug here. */
function isDuckDbError(message: string): boolean {
  return /^(Binder|Parser|Catalog|Conversion|Permission|Invalid Input|Out of Range|Constraint|Not implemented|IO) Error:/.test(message);
}

export type ToolRegistrar = (server: McpServer, engine: DataEngine) => void;
