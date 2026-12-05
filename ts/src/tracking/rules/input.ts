import { z } from "zod";
import { UserError } from "../../engine/workspace.js";
import type {
  AuditConfig,
  AuditReport,
  CandidateWrapper,
  DestinationTransform,
  EventNameRef,
  Finding,
  FindingRule,
  IgnoreEntry,
  NamingStyle,
  ObservedEvent,
  PlannedEvent,
  PropertyRef,
  RepoCoverage,
  SourceLocation,
  Thresholds,
  TrackingCall,
  ValueKind,
} from "../types.js";
import { RULES } from "./catalog.js";
import { NAMING_STYLES } from "./names.js";

// Schemas are typed against the contract, so a change to types.ts that they
// no longer satisfy fails the type check instead of drifting silently.

const valueKind = z.enum(["string", "number", "boolean", "null", "object", "array", "unknown"] satisfies ValueKind[]);
const ruleId = z.enum(Object.keys(RULES) as [FindingRule, ...FindingRule[]]);
const severity = z.enum(["error", "warning", "info"] satisfies Finding["severity"][]);
const namingStyle = z.enum(NAMING_STYLES as readonly [NamingStyle, ...NamingStyle[]]);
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
  z.object({ kind: z.literal("dynamic"), expression: z.string(), alternatives: z.array(z.string()).min(2).optional() }),
]);

const propertyRef: z.ZodType<PropertyRef> = z.object({
  name: z.string(),
  valueKind,
  literal: z.union([scalar, z.null()]).optional(),
  addedBy: z.string().optional(),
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
  suppress: z.array(z.union([ruleId, z.literal("*")])).optional(),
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
  firstSeen: z.string().optional(),
  lastSeen: z.string().optional(),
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
  repos: { name: string; group?: string; naming?: NamingStyle | "off" }[];
  destinations: AuditConfig["destinations"];
  naming?: NamingStyle;
  includeTests: boolean;
  thresholds?: Partial<Thresholds>;
  rules?: AuditConfig["rules"];
  ignore?: IgnoreEntry[];
  planCoverage?: "full" | "partial";
}

/** Defaults for `AuditConfig.thresholds`. */
export const DEFAULT_THRESHOLDS: Thresholds = { driftMinShare: 0.01, driftMinEvents: 10, typoMinLength: 8 };

const thresholds: z.ZodType<Partial<Thresholds>> = z.object({
  driftMinShare: z.number().min(0).max(1).optional(),
  driftMinEvents: z.number().int().min(1).optional(),
  typoMinLength: z.number().int().min(1).optional(),
});

const ignoreEntry: z.ZodType<IgnoreEntry> = z
  .object({
    rule: ruleId.optional(),
    event: z.string().min(1).optional(),
    property: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
    reason: z.string().optional(),
  })
  // An entry with nothing to match would leave out every finding.
  .refine((e) => e.rule !== undefined || e.event !== undefined || e.property !== undefined || e.path !== undefined, {
    message: "an ignore entry needs at least one of rule, event, property or path",
  });

const rulesConfig: z.ZodType<RulesConfig> = z.object({
  repos: z.array(z.object({ name: z.string(), group: z.string().optional(), naming: z.union([namingStyle, z.literal("off")]).optional() })),
  destinations: z.record(z.string(), z.object({ transforms: z.array(transform), ignoreEvents: z.array(z.string()).optional() })),
  naming: namingStyle.optional(),
  includeTests: z.boolean(),
  thresholds: thresholds.optional(),
  rules: z.partialRecord(ruleId, z.union([severity, z.literal("off")])).optional(),
  ignore: z.array(ignoreEntry).optional(),
  planCoverage: z.enum(["full", "partial"]).optional(),
});

const count = z.number().int().min(0);
const argIndex = z.number().int().min(0);

const wrapper: z.ZodType<AuditConfig["wrappers"][number]> = z.object({
  callee: z.string().min(1),
  event: z.object({ arg: argIndex, property: z.string().optional() }),
  properties: z.object({ arg: argIndex, property: z.string().optional() }).optional(),
  destinations: z.array(z.string()).optional(),
  returnedBy: z.string().optional(),
  repos: z.array(z.string()).optional(),
});

const candidateWrapper: z.ZodType<CandidateWrapper> = z.object({
  callee: z.string(),
  callSites: count,
  example: sourceLocation,
  reason: z.string(),
  suggestedWrapper: wrapper,
});

const repoCoverage: z.ZodType<RepoCoverage> = z.object({
  repo: z.string(),
  filesScanned: count,
  unsupportedFiles: z.record(z.string(), count),
  parseFailures: count,
  callSites: count,
  wrappersDiscovered: count,
  silentAnalyticsImports: z.array(z.string()),
  candidateWrappers: z.array(candidateWrapper),
});

const auditInput = z.object({
  calls: z.array(trackingCall),
  plan: z.array(plannedEvent).optional(),
  observed: z.array(observedEvent).optional(),
  config: rulesConfig,
  generatedAt: z.iso.datetime({ offset: true }),
  warnings: z.array(z.string()).optional(),
  coverage: z.array(repoCoverage).optional(),
});

export interface ParsedInput {
  calls: TrackingCall[];
  plan?: PlannedEvent[];
  observed?: ObservedEvent[];
  config: RulesConfig;
  generatedAt: string;
  warnings?: string[];
  coverage?: RepoCoverage[];
}

/** Validate audit input, which may come from JSON (MCP, CI), with a readable error. */
export function parseInput(input: unknown): ParsedInput {
  return parse(auditInput, input, "audit input");
}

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
      fingerprint: z.string().min(1).optional(),
      rule: ruleId,
      severity,
      event: z.string().optional(),
      property: z.string().optional(),
      destination: z.string().optional(),
      message: z.string(),
      fix: z.string().optional(),
      evidence: z.object({
        calls: z.array(sourceLocation).optional(),
        plan: z.object({ name: z.string(), source: z.string() }).optional(),
        observed: z.object({ name: z.string(), destination: z.string(), count, lastSeen: z.string().optional() }).optional(),
      }),
    }),
  ),
  // Reports written before warnings were part of the contract have none.
  warnings: z.array(z.string()).default([]),
  coverage: z.array(repoCoverage).optional(),
  baseline: z.object({ knownFindings: count, newFindings: count }).optional(),
  suppressed: z
    .object({
      byRuleConfig: count,
      byIgnore: count,
      byComment: count,
      byBaseline: count,
      ignored: z.array(z.object({ entry: ignoreEntry, matched: count })).optional(),
    })
    .optional(),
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
