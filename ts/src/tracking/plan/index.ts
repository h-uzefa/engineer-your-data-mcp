import type { AuditConfig, PlannedEvent } from "../types.js";

export type PlanFormat = NonNullable<AuditConfig["plan"]>["format"];

/** Load a tracking plan file. The format is detected from the content when omitted. */
export async function loadPlan(file: string, format?: PlanFormat): Promise<PlannedEvent[]> {
  void file;
  void format;
  throw new Error("loadPlan: not implemented");
}
