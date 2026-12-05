export { createServer, VERSION } from "./server.js";
export { DataEngine, MAX_ROWS, type Column, type EngineOptions, type Page, type Row, type RowSet } from "./engine/engine.js";
export { UserError, Workspace, type FileFormat } from "./engine/workspace.js";

// Tracking audit ("drift checker"): the same pipeline the `audit` CLI command and the MCP tools run.
export {
  MAX_OBSERVED_NAME,
  buildInventory,
  callsToCsv,
  extractForAudit,
  gitRoot,
  loadBaseline,
  runAuditCommand,
  runConfiguredAudit,
  runTrackingAudit,
  sarifPlacement,
  type AuditDeps,
  type Baseline,
  type CallInventory,
  type Extraction,
  type InventoryCall,
  type InventoryEvent,
  type InventoryFormat,
  type TrackingAuditOptions,
  type TrackingAuditResult,
} from "./tracking/index.js";
export { DEFAULT_CONFIG_FILE, loadConfig, starterConfig } from "./tracking/config.js";
export { extractCalls, extractCallsWithDiagnostics, type ExtractDiagnostics, type ExtractResult } from "./tracking/extract/index.js";
export { loadPlan, parsePlan, type PlanFormat } from "./tracking/plan/index.js";
export { loadObserved, loadObservedWithWarnings, type ObservedLoad } from "./tracking/observed/index.js";
export { applyBaseline, parseBaseline, runAudit, type AuditInput } from "./tracking/rules/index.js";
export { DEFAULT_THRESHOLDS } from "./tracking/rules/input.js";
export { AUTO_EVENTS } from "./tracking/rules/names.js";
export { FINGERPRINT_KEY, destinationLines, toMarkdown, toSarif, type SarifFile, type SarifOptions } from "./tracking/report/index.js";
export type * from "./tracking/types.js";
