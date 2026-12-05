import type { Finding, FindingRule, ObservedEvent, PlannedEvent, SourceLocation, TrackingCall } from "../types.js";
import { RULE_ORDER, RULES, SEVERITY_ORDER } from "./catalog.js";
import type { ParsedInput, RulesConfig } from "./input.js";
import { patternMatcher } from "./names.js";

/** Call sites listed per finding; the message always states the full count. */
export const MAX_EVIDENCE_CALLS = 20;

export interface TemplateCall {
  call: TrackingCall;
  pattern: string;
  matcher: RegExp;
}

/** Inputs indexed once and shared by every rule. */
export interface Context {
  config: RulesConfig;
  /** Calls in scope: test calls are dropped unless `includeTests`. */
  calls: TrackingCall[];
  /** Whether code was audited at all. Without it every planned or observed event would be "not in code". */
  hasCode: boolean;
  /** Calls by exact event name (literals and resolved references), names sorted. */
  byName: Map<string, TrackingCall[]>;
  /** Template names with a usable wildcard pattern. */
  templates: TemplateCall[];
  /** Calls whose event name is unknown: dynamic, unresolved references, and templates that match anything. */
  unresolved: TrackingCall[];
  /** Plan by event name; the first entry wins when a name repeats. */
  plan?: Map<string, PlannedEvent>;
  observed?: ObservedEvent[];
}

export function buildContext(input: ParsedInput): Context {
  const calls = input.config.includeTests ? input.calls : input.calls.filter((c) => !c.isTest);
  const named: TrackingCall[] = [];
  const templates: TemplateCall[] = [];
  const unresolved: TrackingCall[] = [];
  for (const call of calls) {
    if (exactName(call) !== undefined) {
      named.push(call);
      continue;
    }
    const matcher = call.event.kind === "template" ? patternMatcher(call.event.pattern) : undefined;
    if (call.event.kind === "template" && matcher) templates.push({ call, pattern: call.event.pattern, matcher });
    else unresolved.push(call);
  }

  let plan: Map<string, PlannedEvent> | undefined;
  if (input.plan) {
    plan = new Map();
    for (const event of input.plan) if (!plan.has(event.name)) plan.set(event.name, event);
  }

  return {
    config: input.config,
    calls,
    hasCode: input.config.repos.length > 0 || calls.length > 0,
    byName: new Map([...groupBy(named, (c) => exactName(c)!)].sort(([a], [b]) => compareText(a, b))),
    templates,
    unresolved,
    ...(plan ? { plan } : {}),
    ...(input.observed ? { observed: input.observed } : {}),
  };
}

/** The event name when it is known exactly. */
export function exactName(call: TrackingCall): string | undefined {
  if (call.event.kind === "literal") return call.event.name;
  if (call.event.kind === "reference") return call.event.name;
  return undefined;
}

/** Locale-independent comparison, so output does not depend on the machine. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareLocation(a: SourceLocation, b: SourceLocation): number {
  return compareText(a.repo, b.repo) || compareText(a.file, b.file) || a.line - b.line || a.column - b.column;
}

/** Sorted, de-duplicated and capped call locations for `evidence.calls`. */
export function locations(calls: readonly TrackingCall[]): SourceLocation[] {
  const unique = new Map(calls.map((c) => [c.id, c.location]));
  return [...unique.values()].sort(compareLocation).slice(0, MAX_EVIDENCE_CALLS);
}

type FindingFields = Omit<Finding, "rule" | "severity" | "evidence"> & {
  calls?: readonly TrackingCall[];
  plan?: PlannedEvent;
  observed?: NonNullable<Finding["evidence"]["observed"]>;
};

/** Build a finding with the rule's severity and normalised evidence. */
export function finding(rule: FindingRule, fields: FindingFields): Finding {
  const { calls, plan, observed, ...rest } = fields;
  const evidence: Finding["evidence"] = {};
  if (calls?.length) evidence.calls = locations(calls);
  if (plan) evidence.plan = { name: plan.name, source: plan.source };
  if (observed) {
    evidence.observed = { name: observed.name, destination: observed.destination, count: observed.count, lastSeen: observed.lastSeen };
  }
  return { rule, severity: RULES[rule].severity, ...rest, evidence };
}

/** Severity, then rule, then subject, then location: stable regardless of input order. */
export function compareFindings(a: Finding, b: Finding): number {
  const firstCall = (f: Finding) => f.evidence.calls?.[0];
  const ca = firstCall(a);
  const cb = firstCall(b);
  return (
    SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
    RULE_ORDER.indexOf(a.rule) - RULE_ORDER.indexOf(b.rule) ||
    compareText(a.event ?? "", b.event ?? "") ||
    compareText(a.property ?? "", b.property ?? "") ||
    compareText(a.evidence.observed?.destination ?? "", b.evidence.observed?.destination ?? "") ||
    (ca && cb ? compareLocation(ca, cb) : ca ? -1 : cb ? 1 : 0) ||
    compareText(a.message, b.message)
  );
}

const NUMBER = new Intl.NumberFormat("en-US");
export const num = (n: number): string => NUMBER.format(n);
export const count = (n: number, one: string, many = `${one}s`): string => `${num(n)} ${n === 1 ? one : many}`;

/** Items grouped by key, in first-seen order. */
export function groupBy<T>(items: Iterable<T>, keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** "a, b and 3 more" for messages that list names. */
export function list(items: readonly string[], max = 5): string {
  if (items.length <= max) return items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "");
  return `${items.slice(0, max).join(", ")} and ${num(items.length - max)} more`;
}

/** A sentence telling the reader unresolved names may explain a "not found" finding. */
export function unresolvedNote(ctx: Context): string {
  return ctx.unresolved.length
    ? ` ${count(ctx.unresolved.length, "call site")} with unresolved event names may send it.`
    : "";
}
