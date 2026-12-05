import { LineCounter, isMap, isNode, isScalar, parseDocument, type Document } from "yaml";
import { z } from "zod";
import { UserError } from "../../engine/workspace.js";
import type { AuditConfig, PlannedEvent, PlannedProperty } from "../types.js";

export type PlanFormat = NonNullable<NonNullable<AuditConfig["plan"]>["format"]>;
export type PlannedType = NonNullable<PlannedProperty["type"]>;
export type EnumValue = NonNullable<PlannedProperty["enum"]>[number];

/** What each format is called in messages. Keyed by format so a new format can't be forgotten. */
export const FORMAT_LABELS: Record<PlanFormat, string> = {
  yaml: "YAML tracking plan",
  avo: "Avo tracking plan export (JSON Schema)",
  "segment-protocols": "Segment Protocols tracking plan",
  amplitude: "Amplitude Data tracking plan CSV",
  "mixpanel-lexicon": "Mixpanel Lexicon export",
};

export const PLAN_FORMATS = Object.keys(FORMAT_LABELS) as PlanFormat[];

export function isPlanFormat(value: unknown): value is PlanFormat {
  return typeof value === "string" && Object.hasOwn(FORMAT_LABELS, value);
}

/** The plan text plus the name to show in messages. */
export interface PlanText {
  file: string;
  text: string;
}

/** One problem in a plan file. `at` names the event/field, e.g. `event "Signup": properties[0].type`. */
export interface PlanIssue {
  line?: number;
  at?: string;
  message: string;
}

const MAX_LISTED_ISSUES = 20;

/** All issues in one error, compiler style (`file:line: ...`) and in file order, so a user can fix them in one pass. */
export function planError(file: string, format: PlanFormat, issues: PlanIssue[]): UserError {
  const sorted = [...issues].sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  const lines = sorted.slice(0, MAX_LISTED_ISSUES).map((issue) => {
    const where = issue.line === undefined ? file : `${file}:${issue.line}`;
    return `  ${where}: ${issue.at ? `${issue.at}: ` : ""}${issue.message}`;
  });
  if (issues.length > MAX_LISTED_ISSUES) lines.push(`  ...and ${issues.length - MAX_LISTED_ISSUES} more`);
  return new UserError(`${file} is not a valid ${FORMAT_LABELS[format]}:\n${lines.join("\n")}`);
}

export function parseJson(source: PlanText, format: PlanFormat): unknown {
  try {
    return JSON.parse(source.text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw planError(source.file, format, [{ message: `not valid JSON (${detail})` }]);
  }
}

export type IssuePath = readonly PropertyKey[];

export type LineOf = (path: IssuePath, options?: { key?: boolean }) => number | undefined;

/**
 * Line numbers for paths into a parsed YAML or JSON document. JSON is valid
 * YAML, so vendor JSON files get line numbers in errors too; the document is
 * only built when there is an error to report. With `key`, the line of the
 * last segment's key rather than its value (they differ for block values).
 */
export function lineFinder(text: string, parsed?: { doc: Document; lineCounter: LineCounter }): LineOf {
  let cached = parsed;
  return (path, options) => {
    cached ??= (() => {
      const lineCounter = new LineCounter();
      return { doc: parseDocument(text, { lineCounter }), lineCounter };
    })();
    const { doc, lineCounter } = cached;
    const nodeAt = (p: IssuePath) => (p.length === 0 ? doc.contents : doc.getIn(p, true));
    const lineOfNode = (node: unknown) => (isNode(node) && node.range ? lineCounter.linePos(node.range[0]).line : undefined);

    if (options?.key && path.length > 0) {
      const parent = nodeAt(path.slice(0, -1));
      const pair = isMap(parent) ? parent.items.find((p) => isScalar(p.key) && p.key.value === path.at(-1)) : undefined;
      const line = lineOfNode(pair?.key);
      if (line !== undefined) return line;
    }
    // A missing key has no node: point at the nearest ancestor that exists.
    for (let depth = path.length; depth >= 0; depth--) {
      const line = lineOfNode(nodeAt(path.slice(0, depth)));
      if (line !== undefined) return line;
    }
    return undefined;
  };
}

/** Array keys whose elements are events or properties, for naming them in messages. */
const NAMED_ELEMENTS: Record<string, string> = {
  events: "event",
  rules: "event",
  results: "event",
  entries: "event",
  properties: "property",
};

/**
 * Describe a path for a human: elements of event and property lists are
 * named by their `name` (or Segment's `key`), the rest stays a dotted path.
 * `["events", 2, "properties", 0, "type"]` → `event "Signup", property "plan": type`.
 */
export function describePath(path: IssuePath, data: unknown): string {
  const subjects: string[] = [];
  let rest: string[] = [];
  let node: unknown = data;
  for (const segment of path) {
    node = isRecord(node) || Array.isArray(node) ? (node as Record<PropertyKey, unknown>)[segment] : undefined;
    if (typeof segment !== "number") {
      rest.push(String(segment));
      continue;
    }
    const parent = rest.pop();
    const kind = parent === undefined ? "event" : NAMED_ELEMENTS[parent];
    const name = isRecord(node) ? (node.name ?? node.key) : undefined;
    if (kind && typeof name === "string" && name.trim() !== "") {
      subjects.push(`${kind} "${name}"`);
      rest = [];
    } else {
      rest.push(`${parent ?? ""}[${segment}]`);
    }
  }
  return [subjects.join(", "), rest.join(".")].filter((s) => s !== "").join(": ");
}

export function valueAt(data: unknown, path: IssuePath): unknown {
  let node = data;
  for (const segment of path) {
    if (!isRecord(node) && !Array.isArray(node)) return undefined;
    node = (node as Record<PropertyKey, unknown>)[segment];
  }
  return node;
}

/** Turn zod issues into plan issues with readable messages, event names and lines. */
export function zodIssues(
  issues: readonly z.core.$ZodIssue[],
  data: unknown,
  lineOf: LineOf,
): PlanIssue[] {
  return issues.map((issue) => ({
    line: lineOf(issue.path),
    at: describePath(issue.path, data),
    message: issueMessage(issue, valueAt(data, issue.path)),
  }));
}

function issueMessage(issue: z.core.$ZodIssue, value: unknown): string {
  switch (issue.code) {
    case "invalid_type":
      return value === undefined ? `missing (expected ${issue.expected})` : `expected ${issue.expected}, got ${kindOf(value)}`;
    case "invalid_value":
      return `must be one of ${issue.values.map((v) => JSON.stringify(v)).join(", ")} (got ${JSON.stringify(value)})`;
    default:
      return issue.message;
  }
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ── Normalisation ─────────────────────────────────────────────────────────

/** Vendor type names → the contract's kinds. Dates arrive as strings, so they are strings. */
const KINDS: Record<string, PlannedType> = {
  string: "string",
  text: "string",
  datetime: "string",
  "date-time": "string",
  date: "string",
  number: "number",
  integer: "number",
  int: "number",
  float: "number",
  decimal: "number",
  boolean: "boolean",
  bool: "boolean",
  object: "object",
  array: "array",
  list: "array",
};

/**
 * A vendor type name as a planned type. "any", "enum", "const", "null" and
 * anything unrecognised give undefined, meaning "not type-checked", rather
 * than a guess that would produce false type-mismatch findings.
 */
export function normaliseKind(name: string): PlannedType | undefined {
  return KINDS[name.trim().toLowerCase()];
}

/** A JSON Schema `type`; `["string", "null"]` (nullable) is a string, a real union is unchecked. */
export function jsonSchemaKind(type: string | string[] | undefined): PlannedType | undefined {
  if (type === undefined) return undefined;
  const names = (Array.isArray(type) ? type : [type]).filter((t) => t.trim().toLowerCase() !== "null");
  const kinds = new Set(names.map(normaliseKind));
  if (kinds.size !== 1) return undefined;
  return [...kinds][0];
}

/** Allowed values, keeping only scalars (a nullable enum lists `null`, which isn't a value to check). */
export function enumValues(values: readonly unknown[] | null | undefined): EnumValue[] | undefined {
  const kept = (values ?? []).filter(
    (v): v is EnumValue => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
  );
  return kept.length > 0 ? unique(kept) : undefined;
}

export function plannedProperty(p: {
  name: string;
  type?: PlannedType;
  required: boolean;
  enum?: EnumValue[];
  description?: string | null;
}): PlannedProperty {
  const allowed = p.enum?.length ? enumOfType(p.enum, p.type) : undefined;
  return {
    name: p.name,
    ...(p.type ? { type: p.type } : {}),
    required: p.required,
    ...(allowed ? { enum: allowed } : {}),
    ...(p.description?.trim() ? { description: p.description.trim() } : {}),
  };
}

/**
 * Allowed values as the property's type, so a check of a literal against the
 * enum agrees with its check against the type. CSV exports hold every value
 * as text ("1", "TRUE"). Undefined when the values don't all fit the type, or
 * the type is an array or object: call-site checks never see those literals.
 */
function enumOfType(values: EnumValue[], type: PlannedType | undefined): EnumValue[] | undefined {
  const convert = (v: EnumValue): EnumValue | undefined => {
    switch (type) {
      case undefined:
        return v;
      case "string":
        return String(v);
      case "number": {
        const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
        return typeof n === "number" && Number.isFinite(n) ? n : undefined;
      }
      case "boolean":
        if (typeof v === "boolean") return v;
        return /^true$/i.test(String(v)) ? true : /^false$/i.test(String(v)) ? false : undefined;
      default:
        return undefined;
    }
  };
  const converted = values.map(convert);
  return converted.every((v) => v !== undefined) ? unique(converted) : undefined;
}

export function plannedEvent(e: {
  name: string;
  description?: string | null;
  owner?: string | null;
  status: PlannedEvent["status"];
  properties: PlannedProperty[];
  destinations: string[];
  source: string;
}): PlannedEvent {
  return {
    name: e.name,
    ...(e.description?.trim() ? { description: e.description.trim() } : {}),
    ...(e.owner?.trim() ? { owner: e.owner.trim() } : {}),
    status: e.status,
    properties: e.properties,
    destinations: e.destinations,
    source: e.source,
  };
}

/** JSON Schema property definitions as used by Avo, Segment and Mixpanel. */
export const jsonSchemaProperty = z.looseObject({
  type: z.union([z.string(), z.array(z.string())]).optional(),
  description: z.string().nullish(),
  enum: z.array(z.unknown()).nullish(),
  const: z.unknown().optional(),
});
export type JsonSchemaProperty = z.output<typeof jsonSchemaProperty>;

/**
 * Planned properties from a JSON Schema `properties` map and its `required`
 * list. A required name without a definition must still be sent, so it is
 * kept, with its type unchecked.
 */
export function jsonSchemaProperties(
  properties: Record<string, JsonSchemaProperty>,
  required: readonly string[],
): PlannedProperty[] {
  const requiredSet = new Set(required);
  const described = Object.entries(properties).map(([name, schema]) =>
    plannedProperty({
      name,
      type: jsonSchemaKind(schema.type),
      required: requiredSet.has(name),
      enum: schema.const !== undefined ? enumValues([schema.const]) : enumValues(schema.enum),
      description: schema.description,
    }),
  );
  const undescribed = [...requiredSet]
    .filter((name) => !Object.hasOwn(properties, name))
    .map((name) => plannedProperty({ name, required: true }));
  return [...described, ...undescribed];
}

/** Vendor destination names, lower-cased to compare with config keys such as `segment`. */
export function destinationName(name: string): string {
  return name.trim().toLowerCase();
}

export function unique<T>(values: Iterable<T>): T[] {
  return [...new Set(values)];
}

/**
 * Collapse vendor entries that share an event name. Avo exports each event
 * variant as its own entry under the base name, and the code sends them all
 * under that one name, so the merged event accepts what any variant sends:
 * a property is required only if every variant requires it, types and enums
 * are kept only where the variants agree.
 */
export function mergeByName(events: PlannedEvent[]): PlannedEvent[] {
  const groups = new Map<string, PlannedEvent[]>();
  for (const event of events) {
    const group = groups.get(event.name);
    if (group) group.push(event);
    else groups.set(event.name, [event]);
  }
  return [...groups.values()].map((group) => (group.length === 1 ? group[0]! : mergeGroup(group)));
}

function mergeGroup(group: PlannedEvent[]): PlannedEvent {
  const first = group[0]!;
  return plannedEvent({
    name: first.name,
    description: group.find((e) => e.description)?.description,
    owner: group.find((e) => e.owner)?.owner,
    status: group.some((e) => e.status === "active") ? "active" : "deprecated",
    // An empty list means "all destinations", which absorbs any narrower list.
    destinations: group.some((e) => e.destinations.length === 0) ? [] : unique(group.flatMap((e) => e.destinations)),
    properties: mergeProperties(group.map((e) => e.properties)),
    source: first.source,
  });
}

function mergeProperties(variants: PlannedProperty[][]): PlannedProperty[] {
  const names = unique(variants.flatMap((props) => props.map((p) => p.name)));
  return names.map((name) => {
    const defs = variants.map((props) => props.find((p) => p.name === name));
    const present = defs.filter((d): d is PlannedProperty => d !== undefined);
    const types = new Set(present.map((d) => d.type));
    return plannedProperty({
      name,
      type: types.size === 1 ? [...types][0] : undefined,
      required: defs.every((d) => d?.required === true),
      enum: present.every((d) => d.enum) ? unique(present.flatMap((d) => d.enum ?? [])) : undefined,
      description: present.find((d) => d.description)?.description,
    });
  });
}
