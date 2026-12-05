import { z } from "zod";
import { UserError } from "../../engine/workspace.js";
import type {
  AuditConfig,
  AuditReport,
  DestinationTransform,
  EventNameRef,
  FindingRule,
  NamingStyle,
  ObservedEvent,
  PlannedEvent,
  PropertyRef,
  SourceLocation,
  TrackingCall,
  ValueKind,
} from "../types.js";
import { RULES } from "./catalog.js";
import { NAMING_STYLES } from "./names.js";

// Schemas are typed against the contract, so a change to types.ts that they
// no longer satisfy fails the type check instead of drifting silently.

const valueKind = z.enum(["string", "number", "boolean", "null", "object", "array", "unknown"] satisfies ValueKind[]);
const plannedKind = z.enum(["string", "number", "boolean", "object", "array"]);
const scalar = z.union([z.string(), z.number(), z.boolean()]);

const sourceLocation: z.ZodType<SourceLocation> = z.object({
  repo: z.string(),
  file: z.string(),
  line: z.number().int().min(1),
  column: z.number().int().min(0),
});

const eventNameRef: z.ZodType<EventNameRef> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("literal"), name: z.string() }),
  z.object({ kind: z.literal("reference"), expression: z.string(), name: z.string().optional(), definedAt: sourceLocation.optional() }),
  z.object({ kind: z.literal("template"), expression: z.string(), pattern: z.string() }),
  z.object({ kind: z.literal("dynamic"), expression: z.string() }),
]);

const propertyRef: z.ZodType<PropertyRef> = z.object({
  name: z.string(),
  valueKind,
  literal: z.union([scalar, z.null()]).optional(),
});

const trackingCall: z.ZodType<TrackingCall> = z.object({
  id: z.string(),
  location: sourceLocation,
  callee: z.string(),
  via: z.array(z.string()),
  destinations: z.array(z.string()),
  event: eventNameRef,
  properties: z.array(propertyRef),
  propertiesOpen: z.boolean(),
  isTest: z.boolean(),
});

const plannedEvent: z.ZodType<PlannedEvent> = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  owner: z.string().optional(),
  status: z.enum(["active", "deprecated"]),
  properties: z.array(
    z.object({
      name: z.string(),
      type: plannedKind.optional(),
      required: z.boolean(),
      enum: z.array(scalar).optional(),
      description: z.string().optional(),
    }),
  ),
  destinations: z.array(z.string()),
  source: z.string(),
});

const observedEvent: z.ZodType<ObservedEvent> = z.object({
  name: z.string(),
  destination: z.string(),
  count: z.number().int().min(0),
  firstSeen: z.string(),
  lastSeen: z.string(),
  properties: z.array(
    z.object({
      name: z.string(),
      types: z.partialRecord(valueKind, z.number().min(0)),
      missingRate: z.number().min(0).max(1),
    }),
  ),
});

const transform: z.ZodType<DestinationTransform> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("drop_properties"), names: z.array(z.string()) }),
  z.object({ type: z.literal("drop_properties_equal_to"), field: z.literal("user_id") }),
  z.object({ type: z.literal("rename_events"), map: z.record(z.string(), z.string()) }),
  z.object({ type: z.literal("prefix_events"), prefix: z.string() }),
]);

/** The parts of `AuditConfig` the rules read. */
export interface RulesConfig {
  repos: { name: string }[];
  destinations: AuditConfig["destinations"];
  naming?: NamingStyle;
  includeTests: boolean;
}

const rulesConfig: z.ZodType<RulesConfig> = z.object({
  repos: z.array(z.object({ name: z.string() })),
  destinations: z.record(z.string(), z.object({ transforms: z.array(transform) })),
  naming: z.enum(NAMING_STYLES as readonly [NamingStyle, ...NamingStyle[]]).optional(),
  includeTests: z.boolean(),
});

const auditInput = z.object({
  calls: z.array(trackingCall),
  plan: z.array(plannedEvent).optional(),
  observed: z.array(observedEvent).optional(),
  config: rulesConfig,
  generatedAt: z.iso.datetime({ offset: true }),
});

export interface ParsedInput {
  calls: TrackingCall[];
  plan?: PlannedEvent[];
  observed?: ObservedEvent[];
  config: RulesConfig;
  generatedAt: string;
}

/** Validate audit input, which may come from JSON (MCP, CI), with a readable error. */
export function parseInput(input: unknown): ParsedInput {
  return parse(auditInput, input, "audit input");
}

const count = z.number().int().min(0);
const auditReport: z.ZodType<AuditReport> = z.object({
  generatedAt: z.string(),
  summary: z.object({
    callSites: count,
    distinctEvents: count,
    unresolvedCallSites: count,
    plannedEvents: count,
    observedEvents: count,
    findings: z.object({ error: count, warning: count, info: count }),
  }),
  findings: z.array(
    z.object({
      rule: z.enum(Object.keys(RULES) as [FindingRule, ...FindingRule[]]),
      severity: z.enum(["error", "warning", "info"]),
      event: z.string().optional(),
      property: z.string().optional(),
      message: z.string(),
      fix: z.string().optional(),
      evidence: z.object({
        calls: z.array(sourceLocation).optional(),
        plan: z.object({ name: z.string(), source: z.string() }).optional(),
        observed: z.object({ name: z.string(), destination: z.string(), count, lastSeen: z.string() }).optional(),
      }),
    }),
  ),
});

/** Validate a report before rendering it, since it may be read back from JSON. */
export function parseReport(report: unknown): AuditReport {
  return parse(auditReport, report, "audit report");
}

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.slice(0, 5).map((issue) => {
    const where = issue.path.map((p, i) => (typeof p === "number" ? `[${p}]` : i === 0 ? String(p) : `.${String(p)}`)).join("");
    return `${where || what}: ${issue.message}`;
  });
  const more = result.error.issues.length > issues.length ? ` (and ${result.error.issues.length - issues.length} more)` : "";
  throw new UserError(`Invalid ${what}: ${issues.join("; ")}${more}`);
}
