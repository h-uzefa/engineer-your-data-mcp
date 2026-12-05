import type { AuditReport } from "../types.js";

/** Human-readable report for PR comments and terminals. */
export function toMarkdown(report: AuditReport): string {
  void report;
  throw new Error("toMarkdown: not implemented");
}

/** SARIF 2.1.0 log so findings show as GitHub code-scanning annotations. */
export function toSarif(report: AuditReport): Record<string, unknown> {
  void report;
  throw new Error("toSarif: not implemented");
}
