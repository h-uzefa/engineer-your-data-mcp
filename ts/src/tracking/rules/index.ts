import type { AuditConfig, AuditReport, ObservedEvent, PlannedEvent, TrackingCall } from "../types.js";

export interface AuditInput {
  calls: TrackingCall[];
  plan?: PlannedEvent[];
  observed?: ObservedEvent[];
  config: AuditConfig;
  /** ISO timestamp, passed in so reports are reproducible. */
  generatedAt: string;
}

/** Compare code, plan and data and return every finding. Pure: no I/O. */
export function runAudit(input: AuditInput): AuditReport {
  void input;
  throw new Error("runAudit: not implemented");
}
