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
 * recomputed, and `suppressed.byBaseline` raised by the number left out. Pure:
 * neither argument is modified.
 *
 * Throws a `UserError` when either argument is not a report (or a list of
 * fingerprints), or when a baseline report has findings without fingerprints,
 * which reports written before fingerprints existed do.
 */
export function applyBaseline(report: AuditReport, baseline: AuditReport | readonly string[]): AuditReport {
  const current = parseReport(report);
  const known = new Set(Array.isArray(baseline) ? parseFingerprints(baseline) : baselineFingerprints(baseline));
  const findings = current.findings.filter((f) => f.fingerprint === undefined || !known.has(f.fingerprint));
  const bySeverity: Record<Finding["severity"], number> = { error: 0, warning: 0, info: 0 };
  for (const f of findings) bySeverity[f.severity]++;
  const before = current.suppressed ?? { byRuleConfig: 0, byIgnore: 0, byComment: 0, byBaseline: 0 };
  return {
    ...current,
    summary: { ...current.summary, findings: bySeverity },
    findings,
    suppressed: { ...before, byBaseline: before.byBaseline + current.findings.length - findings.length },
  };
}

function parseFingerprints(list: unknown): string[] {
  const result = fingerprints.safeParse(list);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  throw new UserError(`Invalid baseline: [${issue.path.join("][")}]: ${issue.message}; expected a JSON report or a list of fingerprints`);
}

function baselineFingerprints(value: unknown): string[] {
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
  return previous.findings.map((f) => f.fingerprint!);
}
