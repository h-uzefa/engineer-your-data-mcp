import { z } from "zod";
import type { PlannedEvent } from "../types.js";
import {
  isRecord,
  jsonSchemaProperties,
  jsonSchemaProperty,
  lineFinder,
  plannedEvent,
  planError,
  zodIssues,
  type PlanText,
} from "./common.js";

/** A Track rule's JSON Schema: the event's own properties sit under `properties.properties`. */
const trackSchema = z.looseObject({
  description: z.string().nullish(),
  properties: z
    .looseObject({
      properties: z
        .looseObject({
          properties: z.record(z.string(), jsonSchemaProperty).default({}),
          required: z.array(z.string()).default([]),
        })
        .optional(),
    })
    .optional(),
});

/** A rule from the Public API (`GET /tracking-plans/{id}/rules`). Identify, group and common rules are skipped. */
const publicRule = z.looseObject({
  type: z.string(),
  key: z.string().nullish(),
  version: z.number().default(1),
  jsonSchema: trackSchema.nullish(),
  deprecatedAt: z.string().nullish(),
});

/** A tracking plan from the retired Config API, also the shape of Typewriter's `plan.json`. */
const configApiPlan = z.looseObject({
  rules: z.looseObject({
    events: z.array(
      z.looseObject({
        name: z.string(),
        version: z.number().default(1),
        description: z.string().nullish(),
        rules: trackSchema.nullish(),
      }),
    ),
  }),
});

interface Rule {
  name: string;
  version: number;
  deprecated: boolean;
  description?: string | null;
  schema?: z.output<typeof trackSchema> | null;
}

/**
 * Segment Protocols tracking plan rules, as returned by the Public API
 * (`{"data": {"rules": [...]}}`), saved as `{"rules": [...]}` or a bare list,
 * or as a Config API plan (`{"rules": {"events": [...]}}`).
 */
export function importSegment(data: unknown, source: PlanText): PlannedEvent[] {
  const lineOf = lineFinder(source.text);
  const fail = (issues: readonly z.core.$ZodIssue[]) => planError(source.file, "segment-protocols", zodIssues(issues, data, lineOf));

  let rules: Rule[];
  const publicRules = Array.isArray(data)
    ? { list: data, path: [] }
    : isRecord(data) && isRecord(data.data) && Array.isArray(data.data.rules)
      ? { list: data.data.rules, path: ["data", "rules"] }
      : isRecord(data) && Array.isArray(data.rules)
        ? { list: data.rules, path: ["rules"] }
        : undefined;

  if (publicRules) {
    const parsed = z.array(publicRule).safeParse(publicRules.list);
    if (!parsed.success) {
      throw fail(parsed.error.issues.map((issue) => ({ ...issue, path: [...publicRules.path, ...issue.path] })));
    }
    const missingKey = parsed.data.findIndex((r) => r.type.toUpperCase() === "TRACK" && !r.key?.trim());
    if (missingKey !== -1) {
      throw planError(source.file, "segment-protocols", [
        {
          line: lineOf([...publicRules.path, missingKey]),
          at: `rules[${missingKey}]`,
          message: "a TRACK rule has no event name (`key`)",
        },
      ]);
    }
    rules = parsed.data
      .filter((r) => r.type.toUpperCase() === "TRACK")
      .map((r) => ({ name: r.key!, version: r.version, deprecated: isDeprecated(r.deprecatedAt), schema: r.jsonSchema }));
  } else if (isRecord(data) && isRecord(data.rules)) {
    const parsed = configApiPlan.safeParse(data);
    if (!parsed.success) throw fail(parsed.error.issues);
    rules = parsed.data.rules.events.map((e) => ({
      name: e.name,
      version: e.version,
      deprecated: false,
      description: e.description,
      schema: e.rules,
    }));
  } else {
    throw planError(source.file, "segment-protocols", [
      {
        message:
          'expected the Public API rules response {"data": {"rules": [...]}}, a {"rules": [...]} list, or a Config API plan {"rules": {"events": [...]}}',
      },
    ]);
  }

  return latestVersions(rules).map((rule) => {
    const schema = rule.schema?.properties?.properties;
    return plannedEvent({
      name: rule.name,
      description: rule.description ?? rule.schema?.description,
      status: rule.deprecated ? "deprecated" : "active",
      properties: jsonSchemaProperties(schema?.properties ?? {}, schema?.required ?? []),
      destinations: [], // Protocols plans apply per source, not per destination
      source: "segment-protocols",
    });
  });
}

/**
 * Protocols keeps old event versions next to new ones; clients choose with
 * `context.protocols.event_version`. Plan against the newest live version.
 */
function latestVersions(rules: Rule[]): Rule[] {
  const byName = new Map<string, Rule>();
  for (const rule of rules) {
    const current = byName.get(rule.name);
    const better =
      !current ||
      (current.deprecated && !rule.deprecated) ||
      (current.deprecated === rule.deprecated && rule.version > current.version);
    if (better) byName.set(rule.name, rule);
  }
  return [...byName.values()];
}

/** The API is written in Go; an unset timestamp may arrive as Go's zero time (year 1) instead of null. */
function isDeprecated(deprecatedAt: string | null | undefined): boolean {
  if (!deprecatedAt) return false;
  const time = Date.parse(deprecatedAt);
  return Number.isFinite(time) && time > 0;
}
