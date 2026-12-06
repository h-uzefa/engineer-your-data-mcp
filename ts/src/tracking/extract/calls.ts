import { createHash } from "node:crypto";
import type { EventNameRef, PropertyRef, SourceLocation, TrackingCall, ValueKind } from "../types.js";
import type { Project } from "./symbols.js";
import { position, unwrapLocal, type CallRecord, type FileSummary, type Val } from "./values.js";
import { objectKey } from "./analyze.js";
import { igluName, isParamFlow, type CallSpec, type Wrapper, type Wrappers } from "./wrappers.js";

const MAX_EXPRESSION = 200;
const MAX_LITERAL = 200;

export function callId(loc: SourceLocation): string {
  return createHash("sha1").update(`${loc.repo}:${loc.file}:${loc.line}:${loc.column}`).digest("hex").slice(0, 16);
}

export function locationOf(file: FileSummary, offset: number): SourceLocation {
  return { repo: file.repo, file: file.rel, ...position(file.lineStarts, offset) };
}

/**
 * Turn a matched call into a TrackingCall, or undefined when it sends no
 * event (an optional event prop left out) or only forwards a parameter (the
 * body of a wrapper, whose own call sites are reported instead).
 */
export function buildCall(
  project: Project,
  wrappers: Wrappers,
  file: FileSummary,
  source: string,
  rec: CallRecord,
  spec: CallSpec,
): TrackingCall | undefined {
  if (spec.wrapper?.fixed) return helperCall(wrappers, file, rec, spec, spec.wrapper);
  // A relay passes on events it did not build: the whole event object comes from a function the caller passed in
  // (`capture(transform(row))` in a job exporting rows to a customer's own analytics project), or the event is replayed
  // from the wrapper's own queue (`const e = this.queue.shift(); this.track(e.name)`), whose callers were reported.
  const whole = spec.event.property !== undefined ? rec.args[spec.event.arg] : undefined;
  const relayed = whole && unwrapLocal(whole);
  if (relayed?.k === "dyn" && relayed.relay) return undefined;
  let ev = wrappers.valueAt(file, rec.args, spec.event);
  const replayed = ev && unwrapLocal(ev);
  if (replayed?.k === "dyn" && replayed.relay === "queue") return undefined;
  let event: EventNameRef;
  if (!ev) {
    // Left out: the wrapper's default name when it has one (`{ eventName = "X" }`, `eventName || "X"`), else no event.
    if (!spec.wrapper?.fallback.length) return undefined;
    event = fallbackName(project, spec.wrapper);
  } else {
    // An event object, `track({ name: "X", ... })` for a wrapper reading `.name`: the name is that key. When the
    // key holds a parameter (`capture({ distinctId, event, properties })` in a wrapper), the call only forwards it.
    const obj = unwrapLocal(ev);
    const key = obj.k === "obj" ? spec.event.nameKeys?.find((k) => objectKey(obj, k) !== undefined) : undefined;
    const named = obj.k === "obj" && key !== undefined ? objectKey(obj, key) : undefined;
    if (isParamFlow(named ?? ev)) return undefined;
    // Written in place, the name is what the key holds; a constant event definition stays a reference.
    if (ev.k === "obj" && named) ev = named;
    event = eventName(project, file, ev, spec.event.nameKeys ?? [], (v: Val) => collapse(source.slice(v.s, v.e)));
    if (spec.event.iglu) event = schemaName(event);
  }

  let props: Val | undefined;
  let exclude: string | undefined;
  if (spec.properties) {
    props = wrappers.valueAt(file, rec.args, spec.properties);
    // `logEvent(ev)` sending `ev.type` as the name and `ev` as properties: the name isn't a property. Nor is it in a
    // request body sent as a whole (`fetch(url, { body: JSON.stringify({ event, plan }) })`).
    const [parent, key] = spec.event.sub !== undefined ? [spec.event.property, spec.event.sub] : [undefined, spec.event.property];
    if (spec.properties.arg === spec.event.arg && spec.properties.property === parent && spec.properties.sub === undefined) exclude = key;
  } else if (spec.event.property !== undefined && !spec.wrapper) {
    // A configured `logEvent({ type: "X", plan: "pro" })`: the other keys of the object are the properties.
    // Not for discovered wrappers: their other keys are visibly not forwarded (`<Button eventName label>`).
    props = wrappers.valueAt(file, rec.args, { arg: spec.event.arg });
    exclude = spec.event.property;
  } else {
    // The wrapper's handling of properties wasn't visible (e.g. they go through a sanitiser):
    // an object literal right after the name is still what the caller sends.
    const next = wrappers.valueAt(file, rec.args, { arg: spec.event.arg + 1 });
    if (next && unwrapLocal(next).k === "obj") props = next;
  }
  const { properties, open } = propertiesOf(wrappers, file, props, exclude);
  // Keys the wrapper adds itself, with the caller's value when it passes it on (`{ source }` from an option).
  for (const a of spec.wrapper?.added ?? []) {
    if (properties.some((p) => p.name === a.name)) continue;
    const val = a.val ?? (a.param && wrappers.valueAt(file, rec.args, a.param));
    if (val) properties.push({ ...propertyRef(a.name, unwrapLocal(val)), addedBy: a.by });
  }
  const location = locationOf(file, rec.at);
  return {
    id: callId(location),
    location,
    callee: rec.callee,
    via: [...spec.via],
    destinations: [...new Set(spec.destinations)].sort(),
    event,
    properties,
    propertiesOpen: open,
    isTest: file.isTest,
  };
}

/**
 * A call of a per-event helper (`orderCompleted({ total })` from Segment Typewriter): the event is the one the helper
 * sends, defined in its body; the properties are what the caller passes where the helper forwards them, plus the keys
 * the helper writes itself (Avo's `{ "User Email": userEmail }`, filled from the caller's argument when it maps one),
 * and those the wrapper it sends through adds, which keep `addedBy` as at any call of that wrapper.
 */
function helperCall(wrappers: Wrappers, file: FileSummary, rec: CallRecord, spec: CallSpec, helper: Wrapper): TrackingCall {
  const fixed = helper.fixed!;
  const event: EventNameRef = { kind: "reference", expression: `(sent by ${helper.display})`, name: fixed.name, definedAt: locationOf(fixed.file, fixed.at) };
  const forwarded = helper.properties && wrappers.valueAt(file, rec.args, helper.properties);
  const { properties, open } = propertiesOf(wrappers, file, forwarded, undefined);
  for (const a of helper.added) {
    if (properties.some((p) => p.name === a.name)) continue;
    const val = a.val ?? (a.param && wrappers.valueAt(file, rec.args, a.param));
    if (val) properties.push(a.own ? propertyRef(a.name, unwrapLocal(val)) : { ...propertyRef(a.name, unwrapLocal(val)), addedBy: a.by });
  }
  const location = locationOf(file, rec.at);
  return {
    id: callId(location),
    location,
    callee: rec.callee,
    via: [...spec.via],
    destinations: [...new Set(spec.destinations)].sort(),
    event,
    properties,
    propertiesOpen: open || !!helper.propertiesOpen,
    isTest: file.isTest,
  };
}

/** Snowplow self-describing events are named by their schema: `iglu:com.acme/signed_up/jsonschema/1-0-0` is `signed_up`. */
function schemaName(event: EventNameRef): EventNameRef {
  if (event.kind === "literal") return { ...event, name: igluName(event.name) ?? event.name };
  if (event.kind === "reference" && event.name !== undefined) return { ...event, name: igluName(event.name) ?? event.name };
  if (event.kind === "template") return { ...event, pattern: igluName(event.pattern) ?? event.pattern };
  return event;
}

function eventName(project: Project, file: FileSummary, val: Val, nameKeys: string[], text: (v: Val) => string): EventNameRef {
  const expression = text(val);
  const u = unwrapLocal(val);
  if (u.k === "str" && val.k === "str") return { kind: "literal", name: u.v };
  if (u.k === "tpl" || u.k === "concat") {
    const parts = u.k === "tpl" ? interleave(u.quasis, u.exprs) : u.parts;
    // Interpolations that are constants are filled in; the rest become `*`.
    const pattern = parts
      .map((p) => (typeof p === "string" ? p : (project.stringOf(file, p)?.value ?? "*")))
      .join("")
      .replace(/\*+/g, "*");
    return { kind: "template", expression, pattern };
  }
  if (u.k === "str" || u.k === "ref" || u.k === "obj" || u.k === "new") {
    const resolved = resolveName(project, file, val, nameKeys);
    return resolved
      ? { kind: "reference", expression, name: resolved.value, definedAt: locationOf(resolved.file, resolved.at) }
      : { kind: "reference", expression };
  }
  if (u.k === "unres" || u.k === "this") return { kind: "reference", expression };
  const alternatives = alternativeNames(project, file, u);
  return alternatives ? { kind: "dynamic", expression, alternatives } : { kind: "dynamic", expression };
}

/**
 * The name a wrapper sends when its caller leaves the event out. A single constant resolves like any reference,
 * defined in the wrapper; several are alternatives; anything unknown leaves it dynamic.
 */
function fallbackName(project: Project, wrapper: Wrapper): EventNameRef {
  const expression = `(default of ${wrapper.display})`;
  const resolved = wrapper.fallback.map((v) => project.stringOf(wrapper.file, v));
  const names = [...new Set(resolved.map((r) => r?.value))];
  if (resolved.every((r) => r !== undefined)) {
    if (names.length === 1) return { kind: "reference", expression, name: names[0]!, definedAt: locationOf(resolved[0]!.file, resolved[0]!.at) };
    return { kind: "dynamic", expression, alternatives: (names as string[]).sort() };
  }
  return { kind: "dynamic", expression };
}

/**
 * Every name a conditional can send, when each branch is a string or a constant
 * (`isNew ? "Created" : "Updated"`, nested ternaries, `a ?? "Fallback"` only if `a`
 * is a constant too). Undefined when any branch is unknown: never a partial list.
 */
function alternativeNames(project: Project, file: FileSummary, val: Val): string[] | undefined {
  if (val.k !== "alt") return undefined;
  const names = new Set<string>();
  const visit = (v: Val, depth: number): boolean => {
    const u = unwrapLocal(v);
    if (depth > 8) return false;
    if (u.k === "alt") return u.options.every((o) => visit(o, depth + 1));
    const resolved = u.k === "str" ? u.v : project.stringOf(file, u)?.value;
    if (resolved === undefined) return false;
    names.add(resolved);
    return true;
  };
  if (!visit(val, 0) || names.size < 2) return undefined;
  return [...names].sort();
}

function resolveName(project: Project, file: FileSummary, val: Val, nameKeys: string[]) {
  const direct = project.stringOf(file, val);
  if (direct) return direct;
  // Event-definition objects: `track(EVENTS.SIGNED_UP)` where the wrapper reads `.name`.
  const d = project.deref(file, val);
  if (!d || !("file" in d) || d.val.k !== "obj") return undefined;
  for (const key of nameKeys) {
    const v = d.val.props.get(key);
    const s = v && project.stringOf(d.file, v);
    if (s) return s;
  }
  return undefined;
}

function interleave(quasis: string[], exprs: Val[]): (string | Val)[] {
  const out: (string | Val)[] = [];
  quasis.forEach((q, i) => {
    out.push(q);
    if (exprs[i]) out.push(exprs[i]);
  });
  return out;
}

function propertiesOf(wrappers: Wrappers, file: FileSummary, sent: Val | undefined, exclude: string | undefined): { properties: PropertyRef[]; open: boolean } {
  if (!sent) return { properties: [], open: false };
  // `JSON.stringify({ ... })` sends the keys of the object it serialises.
  const u = unwrapLocal(sent);
  const val = u.k === "dyn" && u.json ? u.json : sent;
  const obj = wrappers.object(file, val);
  // A variable or call result: the properties exist but aren't visible here.
  if (!obj) return { properties: [], open: unwrapLocal(val).k !== "null" };
  const properties: PropertyRef[] = [];
  for (const [name, v] of obj.props) {
    if (name === exclude) continue;
    properties.push(propertyRef(name, v));
  }
  // An object passed by name (`track("x", payload)`) can gain keys after it is declared.
  return { properties, open: obj.open || obj.spreads.length > 0 || val.k !== "obj" };
}

/** Literal kinds only: identifiers and other expressions are "unknown", as the contract says. */
function propertyRef(name: string, v: Val): PropertyRef {
  switch (v.k) {
    case "str":
      return v.v.length <= MAX_LITERAL ? { name, valueKind: "string", literal: v.v } : { name, valueKind: "string" };
    case "num":
      return { name, valueKind: "number", literal: v.v };
    case "bool":
      return { name, valueKind: "boolean", literal: v.v };
    case "null":
      return { name, valueKind: "null", literal: null };
    case "tpl":
    case "concat":
      return { name, valueKind: "string" };
    case "obj":
      return { name, valueKind: "object" };
    case "arr":
      return { name, valueKind: "array" };
    default:
      return { name, valueKind: "unknown" satisfies ValueKind };
  }
}

function collapse(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > MAX_EXPRESSION ? `${t.slice(0, MAX_EXPRESSION - 1)}…` : t;
}
