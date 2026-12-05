export { createServer, VERSION } from "./server.js";
export { DataEngine, MAX_ROWS, type Column, type EngineOptions, type Page, type Row, type RowSet } from "./engine/engine.js";
export { UserError, Workspace, type FileFormat } from "./engine/workspace.js";

// Tracking audit ("drift checker"): the same pipeline the `audit` CLI command and the MCP tools run.
export {
  gitRoot,
  runAuditCommand,
  runConfiguredAudit,
  runTrackingAudit,
  sarifPlacement,
  type AuditDeps,
  type TrackingAuditOptions,
} from "./tracking/index.js";
export { DEFAULT_CONFIG_FILE, loadConfig } from "./tracking/config.js";
export { extractCalls, extractCallsWithDiagnostics, type ExtractDiagnostics, type ExtractResult } from "./tracking/extract/index.js";
export { loadPlan, parsePlan, type PlanFormat } from "./tracking/plan/index.js";
export { loadObserved, loadObservedWithWarnings, type ObservedLoad } from "./tracking/observed/index.js";
export { runAudit, type AuditInput } from "./tracking/rules/index.js";
export { DEFAULT_THRESHOLDS } from "./tracking/rules/input.js";
export { AUTO_EVENTS } from "./tracking/rules/names.js";
export { toMarkdown, toSarif, type SarifFile, type SarifOptions } from "./tracking/report/index.js";
export type * from "./tracking/types.js";
