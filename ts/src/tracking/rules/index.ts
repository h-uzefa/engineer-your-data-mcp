import type { AuditConfig, AuditReport, Finding, ObservedEvent, PlannedEvent, RepoCoverage, TrackingCall } from "../types.js";
import { buildContext, callsBehind, compareFindings, sha1 } from "./context.js";
import { coverageWarnings } from "./coverage.js";
import { dataRules } from "./data.js";
import { hygieneRules } from "./hygiene.js";
import { parseInput } from "./input.js";
import { planRules } from "./plan.js";
import { unmatchedIgnoreWarning } from "./suppress.js";

export { applyBaseline, parseBaseline } from "./baseline.js";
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
  /** What the extractor could and could not read per repo; copied to the report and turned into warnings. */
  coverage?: RepoCoverage[];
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
 * Every finding gets a `fingerprint` (see `fingerprintOf`), unique within the
 * report. Then, in this order:
 * - `config.rules`: a rule set to "off" is left out, a severity replaces the rule's own;
 * - `// tracking-audit-ignore` comments (`TrackingCall.suppress`) and `config.ignore`
 *   entries silence call sites. Findings of the rules in `CALL_LEVEL_RULES` drop
 *   the silenced call sites (their messages count only the rest) and are left out
 *   when none remain; other findings are left out only when every call site they
 *   list is silenced. Findings without call sites are left out by an ignore entry
 *   without `path` that matches them;
 * - `config.planCoverage: partial` skips planned_not_in_code, with a warning.
 * Opt-in rules (inconsistent_properties) run only when `config.rules` names them.
 * What each mechanism left out is counted in `suppressed`; with `config.ignore`,
 * `suppressed.ignored` lists each entry with the findings it left out or took
 * call sites out of, and a warning names the entries that matched nothing
 * (unless their rule is turned off or not opted into).
 *
 * When repos are configured (or coverage is given) but no call site is in
 * scope, the first warning says the report is not a clean pass, with or
 * without coverage. With `coverage`, the report carries it and warns about
 * repos with no files scanned or no calls found, unsupported languages,
 * analytics imports with no recognised call, and candidate wrappers.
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
  const all = [...planRules(ctx), ...dataRules(ctx), ...hygieneRules(ctx)].sort(compareFindings);
  makeUnique(all);
  const findings = ctx.suppression.apply(all, callsBehind).sort(compareFindings);
  const unmatched = unmatchedIgnoreWarning(ctx.suppression.unmatched());
  if (unmatched) ctx.warnings.push(unmatched);
  const bySeverity: Record<Finding["severity"], number> = { error: 0, warning: 0, info: 0 };
  for (const f of findings) bySeverity[f.severity]++;
  const coverage = coverageWarnings(parsed.coverage ?? [], { inScope: ctx.calls.length, total: parsed.calls.length, repos: parsed.config.repos.length });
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
    warnings: [...coverage, ...(parsed.warnings ?? []), ...ctx.warnings],
    ...(parsed.coverage ? { coverage: parsed.coverage } : {}),
    suppressed: {
      ...ctx.suppression.counts,
      byBaseline: 0,
      ...(parsed.config.ignore?.length ? { ignored: ctx.suppression.ignored() } : {}),
    },
  };
}

/**
 * Fingerprints are built to differ, but a repeat would make a baseline hide
 * both findings; later ones (in report order) get a derived fingerprint.
 */
function makeUnique(findings: Finding[]): void {
  const seen = new Map<string, number>();
  for (const f of findings) {
    const fingerprint = f.fingerprint!;
    const n = seen.get(fingerprint) ?? 0;
    seen.set(fingerprint, n + 1);
    if (n) f.fingerprint = sha1(`${fingerprint}#${n}`);
  }
}
