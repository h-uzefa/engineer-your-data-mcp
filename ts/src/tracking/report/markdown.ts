import { NOT_A_CLEAN_PASS, needsAttention, sortCandidates, unsupportedSummary, wrapperYaml } from "../rules/coverage.js";
import { MAX_EVIDENCE_CALLS, RULE_ORDER, RULES, SEVERITY_ORDER } from "../rules/index.js";
import { parseReport } from "../rules/input.js";
import { code } from "../rules/names.js";
import type { AuditReport, Finding, IgnoreEntry, RepoCoverage, SourceLocation } from "../types.js";

/** GitHub rejects comments over 65,536 characters; stay well clear of it. */
export const MAX_MARKDOWN_CHARS = 50_000;
/** Findings listed per rule, tried in order until the report fits. */
const LIST_LIMITS = [25, 10, 5, 2, 0];
const LOCATIONS_SHOWN = 3;
/** Repos in the coverage table and suggested wrapper entries, at most. */
const COVERAGE_ROWS = 20;
const CANDIDATES_SHOWN = 10;
/** Ignore entries listed at least, however short the findings lists get. */
const IGNORES_SHOWN = 5;
/** Longest finding or warning text shown; names from code can be arbitrarily long. */
const MAX_ITEM_CHARS = 2_000;
const NUMBER = new Intl.NumberFormat("en-US");
const num = (n: number) => NUMBER.format(n);
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const HEADINGS: Record<Finding["severity"], string> = { error: "Errors", warning: "Warnings", info: "Info" };

/**
 * Human-readable report for PR comments and terminals: a summary with what is
 * new since the baseline (when one was applied) and what was left out
 * (baseline, rule settings, ignore entries, comments), a coverage section when
 * a repo was not fully audited (with ready-to-paste wrapper entries for calls
 * that look like tracking), then findings grouped by severity and rule with
 * file:line references, each `ignore` entry with its reason and match count
 * (stale ones flagged), and the input warnings. An empty report says so only
 * when everything was read; otherwise it points at what was not. Long lists
 * are cut (with counts) so the comment stays under GitHub's limit; the JSON
 * and SARIF outputs always carry every finding.
 */
export function toMarkdown(report: AuditReport): string {
  const valid = parseReport(report);
  for (const limit of LIST_LIMITS) {
    const text = render(valid, limit);
    if (text.length <= MAX_MARKDOWN_CHARS) return text;
  }
  return minimal(valid);
}

function render(report: AuditReport, limit: number): string {
  const { findings } = report;
  const multiRepo = new Set(findings.flatMap((f) => f.evidence.calls?.map((c) => c.repo) ?? [])).size > 1;
  const lines = header(report);
  lines.push(...coverageLines(report, limit));

  if (!findings.length) {
    lines.push(noFindings(report), "", ...ignoredLines(report, limit), ...warningLines(report, limit), footer(report));
    return lines.join("\n");
  }

  const groups = groupFindings(findings);
  lines.push(...ruleTable(groups), "");
  for (const severity of SEVERITY_ORDER) {
    const rules = groups.filter((g) => g.severity === severity);
    if (!rules.length) continue;
    const total = rules.reduce((sum, g) => sum + g.findings.length, 0);
    // Hygiene findings are collapsed so errors and drift stay in view.
    const collapsed = severity === "info";
    lines.push(collapsed ? `<details><summary><b>${HEADINGS[severity]} (${num(total)})</b></summary>` : `### ${HEADINGS[severity]} (${num(total)})`, "");
    for (const { rule, findings: list } of rules) {
      lines.push(`**${RULES[rule].title}** (\`${rule}\`, ${num(list.length)})`, "");
      for (const f of list.slice(0, limit)) lines.push(`- ${item(f, multiRepo)}`);
      const hidden = list.length - Math.min(limit, list.length);
      if (hidden) lines.push(`- _…and ${plural(hidden, "more finding")} (see the JSON or SARIF output)._`);
      lines.push("");
    }
    if (collapsed) lines.push("</details>", "");
  }
  lines.push(...ignoredLines(report, limit), ...warningLines(report, limit), footer(report));
  return lines.join("\n");
}

/** The title, a warning when nothing in code was checked, the counts, and what was left out. */
function header(report: AuditReport): string[] {
  const { summary } = report;
  const lines = ["## Tracking audit", ""];
  if (nothingInCode(report)) {
    const see = (report.coverage ?? []).some(needsAttention) ? "the coverage below" : "the input warnings below";
    lines.push(
      "> [!WARNING]",
      `> No tracking calls were found in the audited code, so nothing in code was checked. This is not a clean pass: see ${see}.`,
      "",
    );
  }
  const scope = [
    `${plural(summary.callSites, "call site")} (${plural(summary.distinctEvents, "distinct event")}, ${num(summary.unresolvedCallSites)} unresolved)`,
    ...(summary.plannedEvents ? [plural(summary.plannedEvents, "planned event")] : []),
    ...(summary.observedEvents ? [plural(summary.observedEvents, "observed event")] : []),
  ];
  const counts = `${plural(summary.findings.error, "error")}, ${plural(summary.findings.warning, "warning")}, ${num(summary.findings.info)} info`;
  // Stated whenever a baseline was applied, so "nothing new" never reads like "no baseline".
  const known = report.baseline ? ` · ${num(report.baseline.newFindings)} new since baseline (${num(report.baseline.knownFindings)} already known)` : "";
  lines.push(`**${counts}**${known} · ${scope.join(" · ")}`, "");
  const left = leftOut(report);
  if (left) lines.push(left, "");
  return lines;
}

/**
 * No call site was in scope although code was audited: the report carries
 * coverage, or the rules warned that it is not a clean pass (they do whenever
 * repos are configured, coverage or not).
 */
function nothingInCode(report: AuditReport): boolean {
  return report.summary.callSites === 0 && (Boolean(report.coverage?.length) || report.warnings.some((w) => w.endsWith(NOT_A_CLEAN_PASS)));
}

/** What an empty report means; never a plain "No findings." when part of the input was not audited or read. */
function noFindings(report: AuditReport): string {
  if (nothingInCode(report)) return "No findings, but nothing in code was checked: see the warning above.";
  const none = report.baseline ? "No new findings since the baseline" : "No findings";
  if ((report.coverage ?? []).some(needsAttention)) return `${none} in the code that was read, but not all of it was audited: see the coverage above.`;
  if (report.warnings.length) return `${none}, but check the input warnings below: they can hide findings.`;
  return `${none}.`;
}

/** "Not shown: 7 findings (4 already in the baseline, 2 of rules turned off in the config, 1 matching `ignore` entries)." */
function leftOut(report: AuditReport): string | undefined {
  const s = report.suppressed;
  if (!s) return undefined;
  const parts = [
    ...(s.byBaseline ? [`${num(s.byBaseline)} already in the baseline`] : []),
    ...(s.byRuleConfig ? [`${num(s.byRuleConfig)} of rules turned off in the config`] : []),
    ...(s.byIgnore ? [`${num(s.byIgnore)} matching \`ignore\` entries`] : []),
    ...(s.byComment ? [`${num(s.byComment)} silenced by \`tracking-audit-ignore\` comments`] : []),
  ];
  const total = s.byBaseline + s.byRuleConfig + s.byIgnore + s.byComment;
  return total ? `Not shown: ${plural(total, "finding")} (${parts.join(", ")}).` : undefined;
}

interface RuleGroup {
  severity: Finding["severity"];
  rule: Finding["rule"];
  findings: Finding[];
}

/** Findings by their severity (which `rules` settings can change) and rule, in report order. */
function groupFindings(findings: readonly Finding[]): RuleGroup[] {
  const groups: RuleGroup[] = [];
  for (const severity of SEVERITY_ORDER) {
    for (const rule of RULE_ORDER) {
      const list = findings.filter((f) => f.severity === severity && f.rule === rule);
      if (list.length) groups.push({ severity, rule, findings: list });
    }
  }
  return groups;
}

function ruleTable(groups: readonly RuleGroup[]): string[] {
  return ["| Severity | Rule | Findings |", "|---|---|--:|", ...groups.map((g) => `| ${g.severity} | ${RULES[g.rule].title} (\`${g.rule}\`) | ${num(g.findings.length)} |`)];
}

/**
 * Repos the audit could not fully read: a table, analytics imports with no
 * recognised call, and wrapper entries to paste for calls that look like
 * tracking. Empty when every repo was read and sends events.
 */
function coverageLines(report: AuditReport, limit: number): string[] {
  const coverage = report.coverage ?? [];
  if (!coverage.some(needsAttention)) return [];
  const lines = ["### Coverage", "", "| Repo | Files scanned | Unsupported files | Call sites | Candidate wrappers |", "|---|--:|---|--:|--:|"];
  for (const c of coverage.slice(0, COVERAGE_ROWS)) {
    const unsupported = Object.keys(c.unsupportedFiles).length ? unsupportedSummary(c.unsupportedFiles, 3) : "none";
    lines.push(`| ${cell(code(clip(c.repo, 200)))} | ${num(c.filesScanned)} | ${cell(unsupported)} | ${num(c.callSites)} | ${num(c.candidateWrappers.length)} |`);
  }
  if (coverage.length > COVERAGE_ROWS) lines.push(`| _…and ${plural(coverage.length - COVERAGE_ROWS, "more repo")}_ | | | | |`);
  lines.push("");

  const silent = coverage.filter((c) => c.silentAnalyticsImports.length);
  if (silent.length) {
    const shown = silent.slice(0, COVERAGE_ROWS).map((c) => `${code(c.repo)}: ${[...c.silentAnalyticsImports].sort().map(code).join(", ")}`);
    lines.push(`**Analytics imports with no recognised call:** ${clip(shown.join("; "))}. Events sent through them are not audited.`, "");
  }
  lines.push(...candidateLines(coverage, Math.min(CANDIDATES_SHOWN, Math.max(limit, 3))));
  return lines;
}

/** Suggested `wrappers` entries, one per distinct suggestion, with where and why as YAML comments. */
function candidateLines(coverage: readonly RepoCoverage[], max: number): string[] {
  const bySuggestion = new Map<string, { repos: string[]; callSites: number; example: SourceLocation; reason: string }>();
  for (const c of coverage) {
    for (const w of sortCandidates(c.candidateWrappers)) {
      const yaml = wrapperYaml(w.suggestedWrapper);
      const seen = bySuggestion.get(yaml);
      if (seen) {
        seen.repos.push(c.repo);
        seen.callSites += w.callSites;
      } else bySuggestion.set(yaml, { repos: [c.repo], callSites: w.callSites, example: w.example, reason: w.reason });
    }
  }
  if (!bySuggestion.size) return [];
  const entries = [...bySuggestion].sort(([a, x], [b, y]) => y.callSites - x.callSites || (a < b ? -1 : a > b ? 1 : 0));
  const yaml = ["wrappers:"];
  for (const [entry, w] of entries.slice(0, max)) {
    const where = `${w.repos.join(", ")}: ${plural(w.callSites, "call site")}, e.g. ${w.example.file}:${w.example.line}`;
    yaml.push(`  # ${clip(oneLine(`${where}. ${w.reason}`), 300)}`, `  - ${entry}`);
  }
  const fence = "`".repeat(Math.max(3, ...yaml.map((l) => longestRun(l) + 1)));
  const n = entries.length;
  const lines = [
    `**${plural(n, "function")} ${n === 1 ? "looks like a tracking call" : "look like tracking calls"} but ${n === 1 ? "was" : "were"} not recognised.** If ${n === 1 ? "it sends" : "they send"} events, add ${n === 1 ? "it" : "them"} to the audit config:`,
    "",
    `${fence}yaml`,
    ...yaml,
    fence,
    "",
  ];
  if (n > max) lines.push(`_…and ${plural(n - max, "more suggestion")} (see \`coverage\` in the JSON output)._`, "");
  return lines;
}

/**
 * Each `ignore` entry with its reason and how many findings it matched (left
 * out, or took call sites out of), so ignores stay reviewable; collapsed,
 * after the findings. Stale entries, which left no finding out, come first.
 */
function ignoredLines(report: AuditReport, limit: number): string[] {
  // An opt-in rule with no finding in the report may not have run, so entries for it cannot be judged (as the warning does not).
  const ran = new Set(report.findings.map((f) => f.rule));
  const unjudged = ({ entry }: { entry: IgnoreEntry }) => entry.rule !== undefined && RULES[entry.rule].optIn === true && !ran.has(entry.rule);
  const ignored = (report.suppressed?.ignored ?? []).map((ignore, index) => ({ ...ignore, index }));
  if (!ignored.length) return [];
  const stale = new Set(ignored.filter((i) => i.matched === 0 && !unjudged(i)));
  const ordered = [...stale, ...ignored.filter((i) => !stale.has(i))];
  const shown = ordered.slice(0, Math.max(limit, IGNORES_SHOWN));
  const summary = `${plural(ignored.length, "entry", "entries")}${stale.size ? `, ${num(stale.size)} stale` : ""}`;
  const lines = [`<details><summary><b>Ignored by config (${summary})</b></summary>`, ""];
  for (const ignore of shown) {
    const { entry, matched, index } = ignore;
    const fields = (["rule", "event", "property", "path"] as const).flatMap((k) => (entry[k] !== undefined ? [`${k} ${code(clip(oneLine(entry[k]), 200))}`] : []));
    const what = matched
      ? `matched ${plural(matched, "finding")}`
      : unjudged(ignore)
        ? `left no finding out, but \`${entry.rule}\` may not have run: it is off unless \`rules\` in the config turns it on`
        : "**stale**: left no finding out in this audit; remove it if it is no longer needed";
    const why = entry.reason?.trim() ? `Reason: ${inert(clip(oneLine(entry.reason), 300))}` : "_No reason given._";
    lines.push(`- \`ignore[${index}]\` (${fields.join(", ")}): ${what}. ${why}`);
  }
  if (ignored.length > shown.length) lines.push(`- _…and ${plural(ignored.length - shown.length, "more entry", "more entries")} (see \`suppressed.ignored\` in the JSON output)._`);
  lines.push("", "</details>", "");
  return lines;
}

/** Problems reading the inputs, which may hide findings; collapsed, after the findings. */
function warningLines(report: AuditReport, limit: number): string[] {
  const { warnings } = report;
  if (!warnings.length) return [];
  const shown = warnings.slice(0, Math.max(limit, 2));
  const lines = [`<details><summary><b>Input warnings (${num(warnings.length)})</b></summary>`, ""];
  for (const w of shown) lines.push(`- ${inert(clip(oneLine(w)))}`);
  if (warnings.length > shown.length) lines.push(`- _…and ${plural(warnings.length - shown.length, "more warning")} (see the JSON output)._`);
  lines.push("", "</details>", "");
  return lines;
}

/** Last resort when even the shortest listing is too long: counts and the rule table only. */
function minimal(report: AuditReport): string {
  const lines = header(report);
  if (report.findings.length) {
    // Coverage and warnings may be what did not fit; they can hide findings, so they are not dropped silently.
    const gaps = (report.coverage ?? []).some(needsAttention) || report.warnings.length > 0;
    lines.push(
      ...ruleTable(groupFindings(report.findings)),
      "",
      "_This report is too long to list in a comment; see the JSON or SARIF output for the findings._" +
        (gaps ? " Not all of the code was audited, or reading the inputs raised warnings, which can hide findings: see `coverage` and `warnings` in the JSON output." : ""),
    );
  } else {
    // What was not audited is what did not fit, so an empty report must not read as a clean pass.
    lines.push("No findings, but the coverage and input warnings are too long to show in a comment: see the JSON output before taking this as a clean pass.");
  }
  lines.push("", footer(report));
  return lines.join("\n");
}

function item(f: Finding, multiRepo: boolean): string {
  let text = oneLine(f.message);
  if (f.fix) text += ` **Fix:** ${oneLine(f.fix)}`;
  text = clip(text);
  const calls = f.evidence.calls ?? [];
  if (calls.length) {
    const shown = calls.slice(0, LOCATIONS_SHOWN).map((c) => code(clip(where(c, multiRepo), 300)));
    const rest = calls.length - shown.length;
    const more = rest > 0 ? ` and ${calls.length >= MAX_EVIDENCE_CALLS ? "more" : `${num(rest)} more`}` : "";
    text += ` (${shown.join(", ")}${more})`;
  }
  return text;
}

function where(location: SourceLocation, multiRepo: boolean): string {
  return `${multiRepo ? `${location.repo}/` : ""}${location.file}:${location.line}`;
}

/** Names from code or data can contain line breaks, which would end a list item. */
function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, " ");
}

/**
 * Free text (an ignore reason, a warning) made inert: outside code spans a `<`
 * would start HTML, and a stray `<!--` or `</details>` would hide or break the
 * rest of the report. Code spans are kept as written, since `&lt;` would show
 * literally inside them.
 */
function inert(text: string): string {
  const html = (part: string) => part.replace(/</g, "&lt;");
  let out = "";
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf("`", at);
    if (open < 0) break;
    out += html(text.slice(at, open));
    const run = /^`+/.exec(text.slice(open))![0];
    // A code span ends at the next run of exactly as many backticks; without one, the backticks are text.
    const close = new RegExp(`(?<!\`)${run}(?!\`)`, "g");
    close.lastIndex = open + run.length;
    const end = close.exec(text);
    at = end ? end.index + run.length : open + run.length;
    out += text.slice(open, at);
  }
  return out + html(text.slice(at));
}

/** Text cut to `max` characters, so one huge name cannot push the comment over the limit. */
function clip(text: string, max = MAX_ITEM_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** A table cell: pipes would end it, even inside code spans. */
function cell(text: string): string {
  return oneLine(text).replace(/\|/g, "\\|");
}

function longestRun(text: string): number {
  return Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
}

function footer(report: AuditReport): string {
  // A report read back from JSON can carry any text here; keep the cap a guarantee.
  return `<sub>Generated ${clip(oneLine(report.generatedAt), 100)} by engineer-your-data.</sub>`;
}
