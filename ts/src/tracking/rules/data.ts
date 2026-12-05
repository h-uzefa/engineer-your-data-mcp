import type {
  DestinationTransform,
  Finding,
  ObservedEvent,
  ObservedProperty,
  PlannedEvent,
  PlannedProperty,
  Thresholds,
  TrackingCall,
  ValueKind,
} from "../types.js";
import { compareText, count, finding, groupBy, list, num, unresolvedNote, type Context } from "./context.js";
import { NameIndex, code, isAutoEvent, patternMatcher } from "./names.js";

type Kind = Exclude<ValueKind, "null" | "unknown">;
const KINDS: readonly Kind[] = ["string", "number", "boolean", "object", "array"];
const ARTICLE: Record<Kind, string> = { string: "a string", number: "a number", boolean: "a boolean", object: "an object", array: "an array" };

/**
 * The name a destination stores an event under, applying its `rename_events`
 * and `prefix_events` transforms in the order they are configured.
 */
export function storedName(name: string, transforms: readonly DestinationTransform[]): string {
  let out = name;
  for (const t of transforms) {
    if (t.type === "rename_events" && Object.hasOwn(t.map, out)) out = t.map[out]!;
    else if (t.type === "prefix_events") out = t.prefix + out;
  }
  return out;
}

/**
 * Plan/code ↔ data: planned_not_observed, observed_not_in_code and
 * observed_property_type_drift, per destination.
 *
 * Destination transforms are applied first, so differences a destination
 * causes on purpose are not reported:
 * - `rename_events`, `prefix_events`: code and plan names are compared in the
 *   form the destination stores them, so a renamed or prefixed event is
 *   neither "not observed" nor "not in code", and observed events are matched
 *   back to their plan entry for the property checks.
 * - `drop_properties`: the listed properties are skipped at that destination
 *   (no type or missing checks).
 * - `drop_properties_equal_to: user_id`: the "required property missing" check
 *   is skipped at that destination for properties planned as string, number
 *   or untyped, the only values that can equal a user id. Type checks still run.
 *
 * Code ↔ plan rules are unaffected: they compare what the code sends, before
 * any destination rewrites it.
 *
 * Evidence lists only call sites that can reach the finding's destination
 * (those sending to it, or with unknown destinations). The exception is a
 * planned event that no such call sends: its finding lists the calls sending
 * it elsewhere, since those are the ones to change.
 */
export function dataRules(ctx: Context): Finding[] {
  if (!ctx.observed) return [];
  const byDestination = groupBy(ctx.observed, (e) => e.destination);
  const findings: Finding[] = [];
  for (const destination of [...byDestination.keys()].sort(compareText)) {
    const events = byDestination.get(destination)!.sort((a, b) => compareText(a.name, b.name));
    findings.push(...destinationRules(ctx, destination, events));
  }
  return findings;
}

function destinationRules(ctx: Context, destination: string, events: ObservedEvent[]): Finding[] {
  const settings = Object.entries(ctx.config.destinations).find(([name]) => sameDestination(name, destination))?.[1];
  const transforms = settings?.transforms ?? [];
  const ignored = new Set(settings?.ignoreEvents ?? []);
  const stored = (name: string) => storedName(name, transforms);
  const observedNames = new Set(events.map((e) => e.name));
  const dest = code(destination);
  const findings: Finding[] = [];

  /** Stored name → name as sent in code. */
  const codeNames = new Map<string, string>();
  for (const name of ctx.byName.keys()) if (!codeNames.has(stored(name))) codeNames.set(stored(name), name);
  const codeIndex = new NameIndex(codeNames.keys(), ctx.thresholds.typoMinLength);
  const templates = ctx.templates.flatMap((t) => {
    const matcher = patternMatcher(stored(t.pattern));
    return matcher ? [{ ...t, matcher }] : [];
  });
  const callsOf = (observedName: string): TrackingCall[] => {
    const name = codeNames.get(observedName);
    return [...(name ? ctx.byName.get(name)! : []), ...templates.filter((t) => t.matcher.test(observedName)).map((t) => t.call)];
  };

  const planEvents = [...(ctx.plan?.values() ?? [])].sort((a, b) => compareText(a.name, b.name));
  /** Stored name → plan entry. */
  const planned = new Map<string, PlannedEvent>();
  for (const event of planEvents) if (!planned.has(stored(event.name))) planned.set(stored(event.name), event);

  /** Calls that can reach this destination: those sending to it, and those whose destinations are unknown. */
  const reaching = (calls: TrackingCall[]) =>
    calls.filter((c) => !c.destinations.length || c.destinations.some((d) => sameDestination(d, destination)));

  if (ctx.plan) {
    const window = observedWindow(events);
    for (const event of planEvents) {
      if (event.status !== "active") continue;
      if (event.destinations.length && !event.destinations.some((d) => sameDestination(d, destination))) continue;
      const name = stored(event.name);
      if (observedNames.has(name)) continue;
      const calls = callsOf(name);
      const renamed = name !== event.name ? ` (looked for ${code(name)} after its transforms)` : "";
      const reach = reaching(calls);
      const others = calls.length - reach.length;
      const reached = new Set(reach);
      const elsewhere = [...new Set(calls.filter((c) => !reached.has(c)).flatMap((c) => c.destinations))].sort(compareText);
      const inCode = !ctx.hasCode
        ? ""
        : !calls.length
          ? " No audited call site sends it either."
          : !reach.length
            ? ` It is sent from ${count(calls.length, "call site")}, but only to ${list(elsewhere.map(code))}.`
            : others
              ? ` It is sent from ${count(reach.length, "call site")} that can reach ${dest} (and from ${num(others)} more that only ${others === 1 ? "sends" : "send"} it to ${list(elsewhere.map(code))}).`
              : ` It is sent from ${count(calls.length, "call site")}.`;
      findings.push(
        finding("planned_not_observed", {
          event: event.name,
          destination,
          message: `${code(event.name)} is planned for ${dest} but did not arrive in its exported data${window}${renamed}.${inCode}`,
          fix:
            ctx.hasCode && !calls.length
              ? ctx.config.planCoverage === "partial"
                ? `If a repo outside this audit sends ${code(event.name)}, check that it reaches ${dest}; otherwise instrument it, or mark it deprecated in the plan.`
                : `Instrument ${code(event.name)} first, or mark it deprecated in the plan.`
              : !reach.length
                ? `Send ${code(event.name)} to ${dest} from these calls as well, or remove ${dest} from its planned destinations.`
                : `Check that the event reaches ${dest} (destination filters, consent, ad blockers), or remove ${dest} from its planned destinations.`,
          // The calls that should have delivered it; when none can, the ones to change.
          calls: reach.length ? reach : calls,
          plan: event,
        }),
      );
    }
  }

  const dropped = new Set(transforms.flatMap((t) => (t.type === "drop_properties" ? t.names : [])));
  const dropsUserIdValues = transforms.some((t) => t.type === "drop_properties_equal_to");

  for (const event of events) {
    const plan = planned.get(event.name);
    // Events the SDK collects by itself, unless the team planned them as their own.
    if (ignored.has(event.name) || (!plan && isAutoEvent(event.name))) continue;
    const calls = callsOf(event.name);
    const lastSeen = event.lastSeen ? `, last seen ${day(event.lastSeen)}` : "";

    if (ctx.hasCode && !calls.length && plan?.status === "deprecated") {
      findings.push(
        finding("deprecated_event_sent", {
          event: event.name,
          destination,
          message:
            `${code(plan.name)} is deprecated in the tracking plan but still arrives at ${dest} (${count(event.count, "event")}${lastSeen}). ` +
            "No audited call site sends it, so an older client release or an app outside this audit does.",
          fix: `Find the client still sending ${code(plan.name)} (check app versions in the export), or mark it active in the plan if it is still needed.`,
          plan,
          observed: event,
        }),
      );
    } else if (ctx.hasCode && !calls.length) {
      const lookalike = codeIndex.closest(event.name);
      const sent = lookalike ? codeNames.get(lookalike)! : undefined;
      findings.push(
        finding("observed_not_in_code", {
          event: event.name,
          destination,
          message:
            `${code(event.name)} arrived at ${dest} (${count(event.count, "event")}${lastSeen}) but no audited call site sends it.` +
            (plan ? " It is in the tracking plan, so a client outside this audit may send it." : "") +
            unresolvedNote(ctx),
          fix: sent
            ? `If it is the same event as ${code(sent)} in code, map ${code(sent)} to ${code(event.name)} with a rename_events transform on ${dest}.`
            : "Add the repo that sends it to the audit, or stop sending it if it is obsolete.",
          ...(plan ? { plan } : {}),
          observed: event,
        }),
      );
    }

    // Property findings are about what arrived here, so they point only at calls that can send it here.
    const scope: Scope = { event, destination, dest, calls: reaching(calls), thresholds: ctx.thresholds, ...(plan ? { plan } : {}) };
    const seen = new Set<string>();
    for (const property of [...event.properties].sort((a, b) => compareText(a.name, b.name))) {
      seen.add(property.name);
      if (property.name.startsWith("$") || dropped.has(property.name)) continue;
      const def = plan?.properties.find((p) => p.name === property.name);
      const drift = typeDrift(scope, property, def);
      if (drift) findings.push(drift);
      const missing = def && missingRequired(scope, def, property.missingRate, dropsUserIdValues);
      if (missing) findings.push(missing);
    }
    // Planned properties that never arrived at all.
    for (const def of plan?.properties ?? []) {
      if (seen.has(def.name) || dropped.has(def.name)) continue;
      seen.add(def.name);
      const missing = missingRequired(scope, def, 1, dropsUserIdValues);
      if (missing) findings.push(missing);
    }
  }
  return findings;
}

/**
 * Destination names come from SDK ids in code (`mixpanel`), plan exports
 * (lower-cased by the importers), YAML plans and the config, as people write
 * them (`Mixpanel`); case is not a difference worth reporting.
 */
function sameDestination(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** One observed event at one destination, with its plan entry and the calls that send it. */
interface Scope {
  event: ObservedEvent;
  destination: string;
  /** `destination` formatted for messages. */
  dest: string;
  calls: TrackingCall[];
  thresholds: Thresholds;
  plan?: PlannedEvent;
}

function typeDrift(
  { event, destination, dest, calls, plan, thresholds }: Scope,
  property: ObservedProperty,
  def: PlannedProperty | undefined,
): Finding | undefined {
  const kinds = KINDS.map((k) => [k, property.types[k] ?? 0] as const)
    .filter(([, n]) => n > 0)
    .sort(([a, x], [b, y]) => y - x || KINDS.indexOf(a) - KINDS.indexOf(b));
  const total = kinds.reduce((sum, [, n]) => sum + n, 0);
  if (!total) return undefined;
  const expected = def?.type ?? kinds[0]![0];
  const offending = kinds.filter(([k, n]) => k !== expected && n >= thresholds.driftMinEvents && n / total >= thresholds.driftMinShare);
  if (!offending.length) return undefined;
  const shown = kinds.map(([k, n]) => `${k} in ${count(n, "event")} (${percent(n / total)})`);
  const prop = code(property.name);
  return finding("observed_property_type_drift", {
    event: event.name,
    property: property.name,
    destination,
    message: `${prop} on ${code(event.name)} arrives at ${dest} as ${list(shown)}${def?.type ? `; the plan says ${def.type}` : ""}.`,
    fix: def?.type
      ? `Send ${prop} as ${ARTICLE[expected]} from every client, or change its type in the plan.`
      : `Send ${prop} as ${ARTICLE[expected]} from every call site.`,
    calls: calls.filter((c) => c.properties.some((p) => p.name === property.name)),
    // missingRequired can report the same property at the same destination.
    identity: "type",
    ...(plan ? { plan } : {}),
    observed: event,
  });
}

/** A required planned property that arrives missing or null too often. */
function missingRequired(
  { event, destination, dest, calls, plan, thresholds }: Scope,
  def: PlannedProperty,
  missingRate: number,
  dropsUserIdValues: boolean,
): Finding | undefined {
  if (!def.required || !plan) return undefined;
  if (dropsUserIdValues && (!def.type || def.type === "string" || def.type === "number")) return undefined;
  const missing = Math.round(missingRate * event.count);
  if (missingRate < thresholds.driftMinShare || missing < thresholds.driftMinEvents) return undefined;
  const name = code(def.name);
  const lacking = calls.filter((c) => !c.properties.some((p) => p.name === def.name));
  return finding("observed_property_type_drift", {
    event: event.name,
    property: def.name,
    destination,
    message: `${name} is required on ${code(event.name)} but is missing or null in ${percent(missingRate)} of its events at ${dest} (${num(missing)} of ${num(event.count)}).`,
    fix: `Send ${name} with a value from every call site of ${code(plan.name)}; the plan marks it as required.`,
    calls: lacking.length ? lacking : calls,
    identity: "missing",
    plan,
    observed: event,
  });
}

function percent(share: number): string {
  return `${Number((share * 100).toFixed(1))}%`;
}

/** ISO timestamps shortened to the date; anything else as given. */
function day(timestamp: string): string {
  return /^\d{4}-\d{2}-\d{2}/.test(timestamp) ? timestamp.slice(0, 10) : timestamp;
}

/** " (2026-11-01 to 2026-11-30)": the span the export covers, so a missing rare event can be judged. */
function observedWindow(events: ObservedEvent[]): string {
  const first = events.flatMap((e) => (e.firstSeen ? [e.firstSeen] : [])).sort(compareText)[0];
  const last = events.flatMap((e) => (e.lastSeen ? [e.lastSeen] : [])).sort(compareText).at(-1);
  return first && last ? ` (${day(first)} to ${day(last)})` : "";
}
