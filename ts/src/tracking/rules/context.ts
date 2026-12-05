import type {
  Finding,
  FindingRule,
  ObservedEvent,
  ObservedProperty,
  PlannedEvent,
  SourceLocation,
  Thresholds,
  TrackingCall,
  ValueKind,
} from "../types.js";
import { RULE_ORDER, RULES, SEVERITY_ORDER } from "./catalog.js";
import { DEFAULT_THRESHOLDS, type ParsedInput, type RulesConfig } from "./input.js";
import { patternMatcher, type NameMatcher } from "./names.js";

/** Call sites listed per finding; the message always states the full count. */
export const MAX_EVIDENCE_CALLS = 20;

export interface TemplateCall {
  call: TrackingCall;
  pattern: string;
  matcher: NameMatcher;
}

/** Inputs indexed once and shared by every rule. */
export interface Context {
  config: RulesConfig;
  thresholds: Thresholds;
  /** The repo group a call's repo belongs to (`repos[].group`, "" for none): hygiene rules compare within one. */
  groupOf: (repo: string) => string;
  /** Calls in scope: test calls are dropped unless `includeTests`. */
  calls: TrackingCall[];
  /** Whether code was audited at all. Without it every planned or observed event would be "not in code". */
  hasCode: boolean;
  /**
   * Calls by exact event name (literals and resolved references), names sorted. A call with a
   * conditional name (`alternatives`) is listed under each of its names.
   */
  byName: Map<string, TrackingCall[]>;
  /** Template names with a usable wildcard pattern. */
  templates: TemplateCall[];
  /** Calls whose event name is unknown: dynamic (without alternatives), unresolved references, and templates that match anything. */
  unresolved: TrackingCall[];
  /** Plan by event name; the first entry wins when a name repeats. */
  plan?: Map<string, PlannedEvent>;
  /** Observed events, one per destination and name. */
  observed?: ObservedEvent[];
}

export function buildContext(input: ParsedInput): Context {
  const calls = input.config.includeTests ? input.calls : input.calls.filter((c) => !c.isTest);
  const named: [string, TrackingCall][] = [];
  const templates: TemplateCall[] = [];
  const unresolved: TrackingCall[] = [];
  for (const call of calls) {
    const names = eventNames(call);
    if (names.length) {
      for (const name of names) named.push([name, call]);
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

  const groups = new Map(input.config.repos.map((r) => [r.name, r.group ?? ""]));
  const byName = new Map<string, TrackingCall[]>();
  for (const [name, call] of named) {
    const list = byName.get(name);
    if (list) list.push(call);
    else byName.set(name, [call]);
  }
  return {
    config: input.config,
    thresholds: { ...DEFAULT_THRESHOLDS, ...input.config.thresholds },
    groupOf: (repo) => groups.get(repo) ?? "",
    calls,
    hasCode: input.config.repos.length > 0 || calls.length > 0,
    byName: new Map([...byName].sort(([a], [b]) => compareText(a, b))),
    templates,
    unresolved,
    ...(plan ? { plan } : {}),
    ...(input.observed ? { observed: mergeObserved(input.observed) } : {}),
  };
}

/**
 * One row per destination and event. Several exports of one destination (web
 * and server files, say) can each report an event; reported separately, every
 * finding would repeat and drift split across them could go unnoticed. Counts
 * and property types add up, and a property a row lacks was missing in all of
 * that row's events.
 */
function mergeObserved(events: readonly ObservedEvent[]): ObservedEvent[] {
  return [...groupBy(events, (e) => `${e.destination}\u0000${e.name}`).values()].map((rows) => {
    if (rows.length === 1) return rows[0]!;
    const total = rows.reduce((sum, r) => sum + r.count, 0);
    const names = new Set(rows.flatMap((r) => r.properties.map((p) => p.name)));
    const properties = [...names].map((name): ObservedProperty => {
      const types: ObservedProperty["types"] = {};
      // Whole events, so the sum does not depend on the order of the rows.
      let missing = 0;
      for (const row of rows) {
        const p = row.properties.find((q) => q.name === name);
        missing += p ? Math.round(p.missingRate * row.count) : row.count;
        for (const [kind, n] of Object.entries(p?.types ?? {}) as [ValueKind, number][]) types[kind] = (types[kind] ?? 0) + n;
      }
      return { name, types, missingRate: total ? Math.min(1, missing / total) : 0 };
    });
    const times = (pick: (e: ObservedEvent) => string | undefined) =>
      rows.flatMap((r) => (pick(r) ? [pick(r)!] : [])).sort(compareText);
    const firstSeen = times((e) => e.firstSeen)[0];
    const lastSeen = times((e) => e.lastSeen).at(-1);
    return {
      name: rows[0]!.name,
      destination: rows[0]!.destination,
      count: total,
      ...(firstSeen ? { firstSeen } : {}),
      ...(lastSeen ? { lastSeen } : {}),
      properties,
    };
  });
}

/** The event name when it is known exactly. */
export function exactName(call: TrackingCall): string | undefined {
  if (call.event.kind === "literal") return call.event.name;
  if (call.event.kind === "reference") return call.event.name;
  return undefined;
}

/** Every name a call can send: its exact name, or each alternative of a conditional; empty when unknown. */
export function eventNames(call: TrackingCall): string[] {
  const exact = exactName(call);
  if (exact !== undefined) return [exact];
  return call.event.kind === "dynamic" ? [...new Set(call.event.alternatives ?? [])] : [];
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
    evidence.observed = {
      name: observed.name,
      destination: observed.destination,
      count: observed.count,
      ...(observed.lastSeen ? { lastSeen: observed.lastSeen } : {}),
    };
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
    compareText(a.destination ?? "", b.destination ?? "") ||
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
