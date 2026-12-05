import { z } from "zod";
import { UserError } from "../../engine/workspace.js";
import type { AuditReport, Finding } from "../types.js";
import { parseReport } from "./input.js";

const fingerprints = z.array(z.string().min(1));

/**
 * Leave out the findings a baseline already has, so only new ones are
 * reported (and fail CI). The baseline is a previous JSON report
 * (`audit --format json`) or a list of fingerprints; findings are matched by
 * `fingerprint` alone, so a finding stays known when its code moves within a
 * file, and a finding without a fingerprint is always new.
 *
 * Returns a new report: the remaining findings, the summary's finding counts
 * recomputed, and `suppressed.byBaseline` raised by the number left out. When
 * the baseline report was itself written with a baseline, the findings that
 * one left out are reported again, and a warning says so. Pure: neither
 * argument is modified.
 *
 * Throws a `UserError` when either argument is not a report (or a list of
 * fingerprints), or when a baseline report has findings without fingerprints,
 * which reports written before fingerprints existed do.
 */
export function applyBaseline(report: AuditReport, baseline: AuditReport | readonly string[]): AuditReport {
  const current = parseReport(report);
  const { fingerprints, filtered } = Array.isArray(baseline)
    ? { fingerprints: parseFingerprints(baseline), filtered: 0 }
    : baselineFingerprints(baseline);
  const known = new Set(fingerprints);
  const findings = current.findings.filter((f) => f.fingerprint === undefined || !known.has(f.fingerprint));
  const bySeverity: Record<Finding["severity"], number> = { error: 0, warning: 0, info: 0 };
  for (const f of findings) bySeverity[f.severity]++;
  const before = current.suppressed ?? { byRuleConfig: 0, byIgnore: 0, byComment: 0, byBaseline: 0 };
  // A baseline report written with a baseline lacks the findings that one knew: they come back as new.
  const warning = filtered
    ? `The baseline report was itself written with a baseline, which left out ${filtered === 1 ? "1 finding" : `${filtered} findings`}, ` +
      `so ${filtered === 1 ? "it is" : "those are"} reported as new here. Write the baseline from a run without \`--baseline\`.`
    : undefined;
  return {
    ...current,
    summary: { ...current.summary, findings: bySeverity },
    findings,
    warnings: warning ? [...current.warnings, warning] : current.warnings,
    suppressed: { ...before, byBaseline: before.byBaseline + current.findings.length - findings.length },
  };
}

function parseFingerprints(list: unknown): string[] {
  const result = fingerprints.safeParse(list);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  throw new UserError(`Invalid baseline: [${issue.path.join("][")}]: ${issue.message}; expected a JSON report or a list of fingerprints`);
}

/** The fingerprints of a baseline report, and how many findings its own baseline left out of it. */
function baselineFingerprints(value: unknown): { fingerprints: string[]; filtered: number } {
  let previous: AuditReport;
  try {
    previous = parseReport(value);
  } catch (err) {
    if (err instanceof UserError) throw new UserError(`${err.message.replace(/^Invalid audit report/, "Invalid baseline")} (expected a JSON report or a list of fingerprints)`);
    throw err;
  }
  const missing = previous.findings.findIndex((f) => f.fingerprint === undefined);
  if (missing >= 0) {
    throw new UserError(
      `Invalid baseline: findings[${missing}] has no fingerprint, so the report was written by an older version. ` +
        "Write a new baseline with `engineer-your-data audit --format json`.",
    );
  }
  return { fingerprints: previous.findings.map((f) => f.fingerprint!), filtered: previous.suppressed?.byBaseline ?? 0 };
}
