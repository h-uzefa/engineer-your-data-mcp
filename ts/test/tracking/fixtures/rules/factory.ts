import type {
  AuditConfig,
  EventNameRef,
  ObservedEvent,
  ObservedProperty,
  PlannedEvent,
  PlannedProperty,
  PropertyRef,
  TrackingCall,
  ValueKind,
} from "../../../../src/tracking/types.js";
import type { AuditInput } from "../../../../src/tracking/rules/index.js";

/** A literal value, or `{ kind }` for an identifier or expression whose value is unknown. */
export type PropValue = string | number | boolean | null | { kind: ValueKind };

export interface CallOptions {
  repo?: string;
  file?: string;
  line?: number;
  column?: number;
  callee?: string;
  props?: Record<string, PropValue>;
  open?: boolean;
  isTest?: boolean;
  destinations?: string[];
}

let nextLine = 1;

/** A tracking call; a string event is a literal name. */
export function call(event: string | EventNameRef, options: CallOptions = {}): TrackingCall {
  const location = {
    repo: options.repo ?? "web",
    file: options.file ?? "src/app.ts",
    line: options.line ?? nextLine++,
    column: options.column ?? 5,
  };
  return {
    id: `${location.repo}:${location.file}:${location.line}:${location.column}`,
    location,
    callee: options.callee ?? "analytics.track",
    via: [],
    destinations: options.destinations ?? [],
    event: typeof event === "string" ? { kind: "literal", name: event } : event,
    properties: Object.entries(options.props ?? {}).map(([name, value]) => prop(name, value)),
    propertiesOpen: options.open ?? false,
    isTest: options.isTest ?? false,
  };
}

function prop(name: string, value: PropValue): PropertyRef {
  if (value !== null && typeof value === "object") return { name, valueKind: value.kind };
  const valueKind: ValueKind = value === null ? "null" : (typeof value as "string" | "number" | "boolean");
  return { name, valueKind, literal: value };
}

export const ref = (expression: string, name?: string): EventNameRef =>
  name === undefined ? { kind: "reference", expression } : { kind: "reference", expression, name };
export const template = (expression: string, pattern: string): EventNameRef => ({ kind: "template", expression, pattern });
export const dynamic = (expression: string): EventNameRef => ({ kind: "dynamic", expression });

/** `"string!"` is a required string; `"string"` an optional one; objects give full control. */
export type PropSpec = `${NonNullable<PlannedProperty["type"]>}${"" | "!"}` | "any" | "any!" | Omit<PlannedProperty, "name">;

export function planned(
  name: string,
  properties: Record<string, PropSpec> = {},
  options: { status?: PlannedEvent["status"]; destinations?: string[] } = {},
): PlannedEvent {
  return {
    name,
    status: options.status ?? "active",
    properties: Object.entries(properties).map(([prop, spec]): PlannedProperty => {
      if (typeof spec === "object") return { name: prop, ...spec };
      const required = spec.endsWith("!");
      const type = spec.replace("!", "");
      return type === "any" ? { name: prop, required } : { name: prop, type: type as NonNullable<PlannedProperty["type"]>, required };
    }),
    destinations: options.destinations ?? [],
    source: "yaml",
  };
}

export function observed(
  name: string,
  destination: string,
  count: number,
  properties: Record<string, { types: ObservedProperty["types"]; missingRate?: number }> = {},
): ObservedEvent {
  return {
    name,
    destination,
    count,
    firstSeen: "2026-11-01T00:00:00Z",
    lastSeen: "2026-11-30T23:59:59Z",
    properties: Object.entries(properties).map(([prop, p]) => ({ name: prop, types: p.types, missingRate: p.missingRate ?? 0 })),
  };
}

export function config(overrides: Partial<AuditConfig> = {}): AuditConfig {
  return {
    repos: [
      { name: "web", path: "/repos/web" },
      { name: "api", path: "/repos/api" },
    ],
    wrappers: [],
    destinations: {},
    includeTests: false,
    ...overrides,
  };
}

export const GENERATED_AT = "2026-12-01T12:00:00Z";

export function input(parts: Partial<AuditInput> = {}): AuditInput {
  return { calls: [], config: config(), generatedAt: GENERATED_AT, ...parts };
}
