import { McpServer } from "@modelcontextprotocol/server";
import { createRequire } from "node:module";
import type { DataEngine } from "./engine/engine.js";
import { registerApiTools } from "./tools/api.js";
import { registerChartTools } from "./tools/chart.js";
import { registerFileTools } from "./tools/files.js";
import { registerQualityTools } from "./tools/quality.js";
import { registerQueryTools } from "./tools/query.js";
import { registerTrackingTools } from "./tools/tracking.js";

export const VERSION: string = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

/**
 * Build an MCP server exposing the data tools over the given engine.
 *
 * Relative file paths inside `query` SQL resolve against the process working
 * directory, so callers should `process.chdir(engine.workspace.root)` (the
 * CLI does this). Tool arguments such as `source` and `path` are always
 * resolved against the workspace regardless.
 */
export function createServer(engine: DataEngine): McpServer {
  const server = new McpServer(
    { name: "engineer-your-data", version: VERSION },
    { instructions: instructions(engine.workspace.root) },
  );
  registerFileTools(server, engine);
  registerQueryTools(server, engine);
  registerQualityTools(server, engine);
  registerChartTools(server, engine);
  registerApiTools(server, engine);
  registerTrackingTools(server, engine);
  return server;
}

function instructions(root: string): string {
  return [
    `Engineer Your Data runs a sandboxed DuckDB engine over the workspace ${root}. Nothing outside it can be read or written.`,
    "Work on data by reference: pass a file path or session table name as `source` instead of copying rows into tool arguments.",
    "Typical flow: list_files → describe_data → profile_data / data_quality_report → query (save_as to keep intermediate tables) → validate_schema → write_file / create_chart.",
    "Results are capped; when a result says truncated=true, aggregate or filter in SQL rather than paging through everything.",
    "For product analytics tracking (events sent in code vs the tracking plan vs exported event data), use find_tracking_calls and audit_tracking with a tracking audit config (tracking.config.yaml).",
  ].join("\n");
}
