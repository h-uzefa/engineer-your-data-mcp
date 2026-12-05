import type { Finding, FindingRule, PlannedEvent, PlannedProperty, PropertyRef, TrackingCall } from "../types.js";
import { compareText, count, finding, groupBy, list, unresolvedNote, type Context } from "./context.js";
import { NameIndex, code, isReserved } from "./names.js";
import type { Suppression } from "./suppress.js";

/**
 * Code ↔ plan: unplanned_event, planned_not_in_code, property_unplanned,
 * property_missing and property_type_mismatch.
 *
 * Template names (`${feature} opened`) count as planned when their pattern
 * matches a planned name; their properties are checked against every active
 * event they match (a property is unplanned only if none defines it, and
 * required only if all require it).
 *
 * unplanned_event, deprecated_event_sent and the property rules are reported
 * per call site: suppressed call sites are left out of their findings. With
 * `planCoverage: partial`, planned_not_in_code is skipped (other repos may send
 * those events) and a warning says so.
 */
export function planRules(ctx: Context): Finding[] {
  const plan = ctx.plan;
  if (!plan) return [];
  const planNames = [...plan.keys()].sort(compareText);
  const planIndex = new NameIndex(planNames, ctx.thresholds.typoMinLength);
  const covered = new Set<string>();
  const findings: Finding[] = [];
  const properties = new PropertyChecks(ctx.suppression);
  const push = (f: Finding | undefined): void => {
    if (f) findings.push(f);
  };

  for (const [name, calls] of ctx.byName) {
    const planned = plan.get(name);
    if (!planned) {
      // Vendor events sent by hand (a manual `$pageview` in a single-page app) belong to the SDK, not the plan.
      if (isReserved(name)) continue;
      push(unplanned(ctx, name, code(name), calls, planIndex.closest(name)));
      continue;
    }
    covered.add(name);
    if (planned.status === "deprecated") push(deprecated(ctx, name, calls, planned));
    else for (const call of calls) properties.check(name, call, [planned]);
  }

  for (const [pattern, templates] of groupBy(ctx.templates, (t) => t.pattern)) {
    const matcher = templates[0]!.matcher;
    const calls = templates.map((t) => t.call);
    const matches = planNames.filter((n) => matcher.test(n)).map((n) => plan.get(n)!);
    const expression = calls.map(templateExpression).sort(compareText)[0]!;
    if (!matches.length) {
      push(unplanned(ctx, pattern, `${code(expression)} (pattern ${code(pattern)})`, calls, undefined));
      continue;
    }
    for (const m of matches) covered.add(m.name);
    const active = matches.filter((m) => m.status === "active");
    if (!active.length) push(deprecated(ctx, pattern, calls, matches[0]!));
    else for (const call of calls) properties.check(active.length === 1 ? active[0]!.name : pattern, call, active);
  }

  findings.push(...properties.findings());

  if (ctx.hasCode) {
    const unsent = planNames.filter((name) => plan.get(name)!.status === "active" && !covered.has(name));
    if (ctx.config.planCoverage === "partial") {
      if (ctx.config.rules?.planned_not_in_code !== "off") ctx.warnings.push(partialCoverageNote(unsent.length));
      return findings;
    }
    const codeIndex = new NameIndex(ctx.byName.keys(), ctx.thresholds.typoMinLength);
    for (const name of unsent) {
      const planned = plan.get(name)!;
      const lookalike = codeIndex.closest(name);
      findings.push(
        finding("planned_not_in_code", {
          event: name,
          message: `${code(name)} is in the tracking plan but no audited call site sends it.${unresolvedNote(ctx)}`,
          fix: lookalike
            ? `Code sends ${code(lookalike)}, which looks like the same event: use one name in both the code and the plan.`
            : `Instrument ${code(name)}, or mark it deprecated in the plan if it is no longer needed.`,
          plan: planned,
        }),
      );
    }
  }
  return findings;
}

function partialCoverageNote(unsent: number): string {
  const skipped = unsent
    ? `${count(unsent, "active planned event")} that no audited repo sends ${unsent === 1 ? "is" : "are"} not reported, since repos outside this audit may send ${unsent === 1 ? "it" : "them"}`
    : "every active planned event has a call site in the audited repos";
  return `planCoverage is partial, so planned_not_in_code is skipped: ${skipped}.`;
}

function unplanned(ctx: Context, event: string, shown: string, all: TrackingCall[], lookalike: string | undefined): Finding | undefined {
  const calls = ctx.suppression.keep("unplanned_event", { event }, all);
  if (!calls.length) return undefined;
  return finding("unplanned_event", {
    event,
    message: `${shown} is sent from ${count(calls.length, "call site")} but is not in the tracking plan.`,
    fix: lookalike
      ? `If it is the same event as the planned ${code(lookalike)}, rename it to that; otherwise add ${code(event)} to the plan.`
      : `Add ${code(event)} to the tracking plan, or remove the calls if the event is not needed.`,
    calls,
    unsuppressed: all,
  });
}

function deprecated(ctx: Context, event: string, all: TrackingCall[], planned: PlannedEvent): Finding | undefined {
  const calls = ctx.suppression.keep("deprecated_event_sent", { event }, all);
  if (!calls.length) return undefined;
  return finding("deprecated_event_sent", {
    event,
    message: `${code(planned.name)} is deprecated in the tracking plan but still sent from ${count(calls.length, "call site")}.`,
    fix: `Remove these calls, or mark ${code(planned.name)} active in the plan if it is still needed.`,
    calls,
    unsuppressed: all,
    plan: planned,
  });
}

function templateExpression(call: TrackingCall): string {
  return call.event.kind === "template" ? call.event.expression : "";
}

const ARTICLE: Record<NonNullable<PlannedProperty["type"]>, string> = {
  string: "a string",
  number: "a number",
  boolean: "a boolean",
  object: "an object",
  array: "an array",
};

interface Group {
  rule: FindingRule;
  event: string;
  property: string;
  /** "type" or "value" for property_type_mismatch, so both can be reported for one property. */
  variant: string;
  calls: TrackingCall[];
  /** The offending kind or value each call sends, by call id. */
  details: Map<string, string>;
  targets: PlannedEvent[];
}

/** Collects property findings per event and property, so each is reported once with all its call sites. */
class PropertyChecks {
  private readonly groups = new Map<string, Group>();

  constructor(private readonly suppression: Suppression) {}

  check(event: string, call: TrackingCall, targets: PlannedEvent[]): void {
    const sent = new Map<string, PropertyRef>();
    for (const p of call.properties) if (!sent.has(p.name)) sent.set(p.name, p);

    for (const [name, prop] of sent) {
      // `$`-prefixed properties ($set, $groups) are vendor instructions, not event properties.
      if (name.startsWith("$")) continue;
      const defs = targets.flatMap((t) => t.properties.filter((p) => p.name === name));
      if (!defs.length) {
        // A key a wrapper adds to every event it sends is planned once (as a common property), not per event.
        if (!prop.addedBy) this.add("property_unplanned", event, name, "", call, targets);
        continue;
      }
      if (prop.valueKind === "unknown") continue;
      if (prop.valueKind === "null") {
        if (isRequired(name, targets)) this.add("property_type_mismatch", event, name, "type", call, targets, "null");
        continue;
      }
      if (defs.every((d) => d.type) && !defs.some((d) => d.type === prop.valueKind)) {
        this.add("property_type_mismatch", event, name, "type", call, targets, prop.valueKind);
        continue;
      }
      const value = prop.literal;
      if (value !== undefined && value !== null && defs.every((d) => d.enum) && !defs.some((d) => d.enum!.includes(value))) {
        this.add("property_type_mismatch", event, name, "value", call, targets, JSON.stringify(value));
      }
    }

    // An open property list (spread, variable) may well contain the property.
    if (call.propertiesOpen) return;
    const required = new Set(targets[0]!.properties.filter((p) => p.required).map((p) => p.name));
    for (const name of required) {
      if (!sent.has(name) && isRequired(name, targets)) this.add("property_missing", event, name, "", call, targets);
    }
  }

  private add(
    rule: FindingRule,
    event: string,
    property: string,
    variant: string,
    call: TrackingCall,
    targets: PlannedEvent[],
    detail?: string,
  ): void {
    const key = [rule, event, property, variant].join("\u0000");
    let group = this.groups.get(key);
    if (!group) {
      group = { rule, event, property, variant, calls: [], details: new Map(), targets };
      this.groups.set(key, group);
    }
    group.calls.push(call);
    if (detail !== undefined) group.details.set(call.id, detail);
  }

  findings(): Finding[] {
    return [...this.groups.values()].flatMap((g) => {
      const calls = this.suppression.keep(g.rule, { event: g.event, property: g.property }, g.calls);
      return calls.length ? [this.finding(g, calls)] : [];
    });
  }

  private finding(g: Group, calls: TrackingCall[]): Finding {
    const defs = g.targets.flatMap((t) => t.properties.filter((p) => p.name === g.property));
    const plan = g.targets.length === 1 ? g.targets[0] : undefined;
    const base = { event: g.event, property: g.property, calls, unsuppressed: g.calls, ...(plan ? { plan } : {}), ...(g.variant ? { identity: g.variant } : {}) };
    const where = count(calls.length, "call site");
    const prop = code(g.property);
    const ev = code(g.event);

    if (g.rule === "property_unplanned") {
      const planned = [...new Set(g.targets.flatMap((t) => t.properties.map((p) => p.name)))];
      const lookalike = new NameIndex(planned).closest(g.property);
      return finding(g.rule, {
        ...base,
        message: `${ev} is sent with ${prop} from ${where}, but the plan does not define it for this event.`,
        fix: lookalike
          ? `Rename it to the planned ${code(lookalike)} if it is the same property; otherwise add ${prop} to the plan.`
          : `Add ${prop} to the plan for ${ev}, or stop sending it.`,
      });
    }

    if (g.rule === "property_missing") {
      const type = defs.find((d) => d.type)?.type;
      return finding(g.rule, {
        ...base,
        message: `${ev} requires ${prop}, but ${where} ${calls.length === 1 ? "does" : "do"} not send it.`,
        fix: `Add ${prop}${type ? ` (${type})` : ""} to these calls.`,
      });
    }

    // How many of the reported call sites send each offending kind or value.
    const tally = new Map<string, number>();
    for (const call of calls) {
      const detail = g.details.get(call.id);
      if (detail !== undefined) tally.set(detail, (tally.get(detail) ?? 0) + 1);
    }
    const details = [...tally].sort(([a, x], [b, y]) => y - x || compareText(a, b));
    const shown = details.map(([detail, n]) => `${g.variant === "value" ? code(detail) : detail} (${count(n, "call site")})`);
    if (g.variant === "value") {
      const allowed = [...new Set(defs.flatMap((d) => d.enum ?? []))].map((v) => code(JSON.stringify(v)));
      return finding(g.rule, {
        ...base,
        message: `${prop} on ${ev} is sent with ${details.length === 1 ? "a value" : "values"} the plan does not allow: ${list(shown)}. Allowed: ${list(allowed, 10)}.`,
        fix: `Use one of the allowed values, or add the new value to the plan for ${prop}.`,
      });
    }
    const types = [...new Set(defs.flatMap((d) => (d.type ? [d.type] : [])))];
    const expected = types.length ? types.map((t) => ARTICLE[t]).join(" or ") : "a value";
    const onlyNull = details.length === 1 && details[0]![0] === "null";
    return finding(g.rule, {
      ...base,
      message: onlyNull
        ? `${prop} on ${ev} is required, but ${where} ${calls.length === 1 ? "sends" : "send"} null.`
        : `${prop} on ${ev} is sent as ${list(shown)}, but the plan expects ${expected}.`,
      fix: `Send ${prop} as ${expected}.`,
    });
  }
}

function isRequired(name: string, targets: PlannedEvent[]): boolean {
  return targets.every((t) => t.properties.some((p) => p.name === name && p.required));
}
