import type { AuditConfig, AuditReport, Finding, ObservedEvent, PlannedEvent, TrackingCall } from "../types.js";
import { buildContext, compareFindings } from "./context.js";
import { dataRules } from "./data.js";
import { hygieneRules } from "./hygiene.js";
import { parseInput } from "./input.js";
import { planRules } from "./plan.js";

export { RULES, RULE_ORDER, SEVERITY_ORDER, type RuleInfo } from "./catalog.js";
export { MAX_EVIDENCE_CALLS } from "./context.js";

export interface AuditInput {
  calls: TrackingCall[];
  plan?: PlannedEvent[];
  observed?: ObservedEvent[];
  config: AuditConfig;
  /** ISO timestamp, passed in so reports are reproducible. */
  generatedAt: string;
  /** Problems reading the inputs, carried into the report as they are. */
  warnings?: string[];
}

/**
 * Compare code, plan and data and return every finding. Pure: no I/O, and the
 * same input always gives the same report (findings sorted by severity, rule,
 * event, property, destination and location).
 *
 * Each input is optional: plan rules need `plan`, data rules need `observed`,
 * and "not in code" rules need at least one configured repo or call. Test
 * calls are ignored unless `config.includeTests`.
 *
 * Summary counts: `distinctEvents` counts exact names plus template patterns;
 * `unresolvedCallSites` counts calls whose exact name is unknown (dynamic,
 * unresolved constants, templates); `observedEvents` counts distinct names
 * across destinations.
 *
 * Throws a `UserError` when the input does not match the contract.
 */
export function runAudit(input: AuditInput): AuditReport {
  const parsed = parseInput(input);
  const ctx = buildContext(parsed);
  const findings = [...planRules(ctx), ...dataRules(ctx), ...hygieneRules(ctx)].sort(compareFindings);
  const bySeverity: Record<Finding["severity"], number> = { error: 0, warning: 0, info: 0 };
  for (const f of findings) bySeverity[f.severity]++;
  return {
    generatedAt: parsed.generatedAt,
    summary: {
      callSites: ctx.calls.length,
      distinctEvents: ctx.byName.size + new Set(ctx.templates.map((t) => t.pattern)).size,
      unresolvedCallSites: ctx.unresolved.length + ctx.templates.length,
      plannedEvents: ctx.plan?.size ?? 0,
      observedEvents: new Set(parsed.observed?.map((e) => e.name)).size,
      findings: bySeverity,
    },
    findings,
    warnings: [...(parsed.warnings ?? [])],
  };
}
