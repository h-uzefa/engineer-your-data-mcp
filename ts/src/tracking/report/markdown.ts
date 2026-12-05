import { MAX_EVIDENCE_CALLS, RULE_ORDER, RULES, SEVERITY_ORDER } from "../rules/index.js";
import { parseReport } from "../rules/input.js";
import { code } from "../rules/names.js";
import type { AuditReport, Finding, SourceLocation } from "../types.js";

/** GitHub rejects comments over 65,536 characters; stay well clear of it. */
export const MAX_MARKDOWN_CHARS = 50_000;
/** Findings listed per rule, tried in order until the report fits. */
const LIST_LIMITS = [25, 10, 5, 2, 0];
const LOCATIONS_SHOWN = 3;
const NUMBER = new Intl.NumberFormat("en-US");
const num = (n: number) => NUMBER.format(n);
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const HEADINGS: Record<Finding["severity"], string> = { error: "Errors", warning: "Warnings", info: "Info" };

/**
 * Human-readable report for PR comments and terminals: a summary table, then
 * findings grouped by severity and rule with file:line references. Long
 * lists are cut per rule (with counts) so the comment stays under GitHub's limit;
 * the JSON and SARIF outputs always carry every finding.
 */
export function toMarkdown(report: AuditReport): string {
  const valid = parseReport(report);
  let text = "";
  for (const limit of LIST_LIMITS) {
    text = render(valid, limit);
    if (text.length <= MAX_MARKDOWN_CHARS) break;
  }
  return text;
}

function render(report: AuditReport, limit: number): string {
  const { summary, findings } = report;
  const multiRepo = new Set(findings.flatMap((f) => f.evidence.calls?.map((c) => c.repo) ?? [])).size > 1;
  const lines: string[] = ["## Tracking audit", ""];

  const scope = [
    `${plural(summary.callSites, "call site")} (${plural(summary.distinctEvents, "distinct event")}, ${num(summary.unresolvedCallSites)} unresolved)`,
    ...(summary.plannedEvents ? [plural(summary.plannedEvents, "planned event")] : []),
    ...(summary.observedEvents ? [plural(summary.observedEvents, "observed event")] : []),
  ];
  const counts = `${plural(summary.findings.error, "error")}, ${plural(summary.findings.warning, "warning")}, ${num(summary.findings.info)} info`;
  lines.push(`**${counts}** · ${scope.join(" · ")}`, "");

  if (!findings.length) {
    lines.push("No findings.", "", ...warningLines(report, limit), footer(report));
    return lines.join("\n");
  }

  const byRule = new Map<Finding["rule"], Finding[]>();
  for (const f of findings) {
    const list = byRule.get(f.rule);
    if (list) list.push(f);
    else byRule.set(f.rule, [f]);
  }

  lines.push("| Severity | Rule | Findings |", "|---|---|--:|");
  for (const rule of RULE_ORDER) {
    const list = byRule.get(rule);
    if (list) lines.push(`| ${RULES[rule].severity} | ${RULES[rule].title} (\`${rule}\`) | ${num(list.length)} |`);
  }
  lines.push("");

  for (const severity of SEVERITY_ORDER) {
    const rules = RULE_ORDER.filter((r) => RULES[r].severity === severity && byRule.has(r));
    if (!rules.length) continue;
    const total = rules.reduce((sum, r) => sum + byRule.get(r)!.length, 0);
    // Hygiene findings are collapsed so errors and drift stay in view.
    const collapsed = severity === "info";
    lines.push(collapsed ? `<details><summary><b>${HEADINGS[severity]} (${num(total)})</b></summary>` : `### ${HEADINGS[severity]} (${num(total)})`, "");
    for (const rule of rules) {
      const list = byRule.get(rule)!;
      lines.push(`**${RULES[rule].title}** (\`${rule}\`, ${num(list.length)})`, "");
      for (const f of list.slice(0, limit)) lines.push(`- ${item(f, multiRepo)}`);
      const hidden = list.length - Math.min(limit, list.length);
      if (hidden) lines.push(`- _…and ${plural(hidden, "more finding")} (see the JSON or SARIF output)._`);
      lines.push("");
    }
    if (collapsed) lines.push("</details>", "");
  }
  lines.push(...warningLines(report, limit), footer(report));
  return lines.join("\n");
}

/** Problems reading the inputs, which may hide findings; collapsed, after the findings. */
function warningLines(report: AuditReport, limit: number): string[] {
  const { warnings } = report;
  if (!warnings.length) return [];
  const shown = warnings.slice(0, Math.max(limit, 2));
  const lines = [`<details><summary><b>Input warnings (${num(warnings.length)})</b></summary>`, ""];
  for (const w of shown) lines.push(`- ${oneLine(w)}`);
  if (warnings.length > shown.length) lines.push(`- _…and ${plural(warnings.length - shown.length, "more warning")} (see the JSON output)._`);
  lines.push("", "</details>", "");
  return lines;
}

function item(f: Finding, multiRepo: boolean): string {
  let text = oneLine(f.message);
  if (f.fix) text += ` **Fix:** ${oneLine(f.fix)}`;
  const calls = f.evidence.calls ?? [];
  if (calls.length) {
    const shown = calls.slice(0, LOCATIONS_SHOWN).map((c) => code(where(c, multiRepo)));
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

function footer(report: AuditReport): string {
  return `<sub>Generated ${report.generatedAt} by engineer-your-data.</sub>`;
}
