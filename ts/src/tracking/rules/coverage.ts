import { stringify } from "yaml";
import type { AuditConfig, CandidateWrapper, RepoCoverage } from "../types.js";
import { compareText, count, list, num } from "./context.js";
import { code } from "./names.js";

/** Candidate wrappers named per repo in its warning; the Markdown report lists more. */
const CANDIDATES_NAMED = 3;
/** File extensions named per repo in its warning. */
const EXTENSIONS_NAMED = 5;

/** Whether a repo's coverage needs the reader's attention: something in it was not, or could not be, audited. */
export function needsAttention(c: RepoCoverage): boolean {
  return (
    c.filesScanned === 0 ||
    c.callSites === 0 ||
    c.parseFailures > 0 ||
    Object.keys(c.unsupportedFiles).length > 0 ||
    c.silentAnalyticsImports.length > 0 ||
    c.candidateWrappers.length > 0
  );
}

/** Candidates with the most call sites first, then by callee. */
export function sortCandidates(candidates: readonly CandidateWrapper[]): CandidateWrapper[] {
  return [...candidates].sort((a, b) => b.callSites - a.callSites || compareText(a.callee, b.callee));
}

/** Unsupported files by extension, most first: "412 .py and 80 .swift". */
export function unsupportedSummary(files: Record<string, number>, max = EXTENSIONS_NAMED): string {
  const entries = Object.entries(files)
    .filter(([, n]) => n > 0)
    .sort(([a, x], [b, y]) => y - x || compareText(a, b));
  return list(
    entries.map(([ext, n]) => `${num(n)} ${ext}`),
    max,
  );
}

/** A wrapper entry as one line of flow-style YAML, ready to paste into the `wrappers` list. */
export function wrapperYaml(wrapper: AuditConfig["wrappers"][number]): string {
  return stringify(wrapper, { collectionStyle: "flow", lineWidth: 0 }).trim();
}

/** How the warning that nothing in code was checked ends; the Markdown report looks for it. */
export const NOT_A_CLEAN_PASS = "so nothing in code was checked: this report is not a clean pass.";

/**
 * Warnings that keep a thin or empty code result from passing silently: first
 * one when no call site is in scope although repos were audited (the report is
 * then not a clean pass), with or without coverage, then per repo, in coverage
 * order: no files scanned, no calls found, files in unsupported languages,
 * analytics imports with no recognised call, and one summary of the candidate
 * wrappers with a suggested config entry. Parse failures are left to the
 * extractor's own warnings. With no repo configured and no coverage (a plan
 * against data only) there is nothing to warn about.
 */
export function coverageWarnings(coverage: readonly RepoCoverage[], calls: { inScope: number; total: number; repos: number }): string[] {
  const warnings: string[] = [];
  if (calls.inScope === 0 && (coverage.length || calls.repos)) {
    const files = coverage.length ? coverage.reduce((sum, c) => sum + c.filesScanned, 0) : undefined;
    const why =
      files === 0
        ? "No source files were scanned in the audited repos"
        : calls.total > 0
          ? `Only tests send tracking calls (${count(calls.total, "call site")}), and tests are left out unless \`includeTests\` is set`
          : files === undefined
            ? "No tracking calls were found in the audited repos"
            : `No tracking calls were found in ${count(files, "scanned file")}`;
    warnings.push(`${why}, ${NOT_A_CLEAN_PASS}`);
  }

  for (const c of coverage) {
    const repo = code(c.repo);
    if (c.filesScanned === 0) {
      warnings.push(`${repo}: no source files were scanned, so none of its tracking calls are in this report. Check the repo's path and its include and exclude patterns.`);
    } else if (c.callSites === 0) {
      warnings.push(`${repo}: no tracking calls were found in ${count(c.filesScanned, "scanned file")}.`);
    }

    const unsupported = Object.values(c.unsupportedFiles).reduce((sum, n) => sum + n, 0);
    if (unsupported > 0) {
      warnings.push(
        `${repo}: ${unsupportedSummary(c.unsupportedFiles)} ${unsupported === 1 ? "file is" : "files are"} in languages the audit does not read, so tracking calls in ${unsupported === 1 ? "it are" : "them are"} not checked.`,
      );
    }

    const silent = [...c.silentAnalyticsImports].sort(compareText);
    if (silent.length) {
      warnings.push(
        `${repo} imports ${list(silent.map(code))}, but no call to ${silent.length === 1 ? "it" : "them"} was recognised. ` +
          "If events go through a function the audit does not discover, declare it under `wrappers` in the audit config.",
      );
    }

    if (c.candidateWrappers.length) {
      const candidates = sortCandidates(c.candidateWrappers);
      const n = candidates.length;
      const named = candidates.map((w) => `${code(w.callee)} (${count(w.callSites, "call site")})`);
      warnings.push(
        `${repo}: ${count(n, "function")} ${n === 1 ? "looks like a tracking call" : "look like tracking calls"} but ${n === 1 ? "was" : "were"} not recognised: ${list(named, CANDIDATES_NAMED)}. ` +
          `If ${n === 1 ? "it sends" : "they send"} events, add ${n === 1 ? "it" : "them"} under \`wrappers\` in the audit config, ` +
          `e.g. ${code(`- ${wrapperYaml(candidates[0]!.suggestedWrapper)}`)}; the Markdown report suggests an entry for each.`,
      );
    }
  }
  return warnings;
}
