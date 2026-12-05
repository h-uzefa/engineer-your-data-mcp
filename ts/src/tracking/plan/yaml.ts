import { LineCounter, parseDocument } from "yaml";
import { z } from "zod";
import type { PlannedEvent } from "../types.js";
import {
  describePath,
  lineFinder,
  plannedEvent,
  plannedProperty,
  planError,
  zodIssues,
  type PlanIssue,
  type PlanText,
} from "./common.js";

const nonBlank = z.string().refine((s) => s.trim() !== "", "must not be empty");

const propertySchema = z.strictObject({
  name: nonBlank,
  type: z.enum(["string", "number", "boolean", "object", "array"]).optional(),
  required: z.boolean().default(false),
  enum: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1, "must list at least one value").optional(),
  description: z.string().optional(),
});

const eventSchema = z.strictObject({
  name: nonBlank,
  description: z.string().optional(),
  owner: z.string().optional(),
  status: z.enum(["active", "deprecated"]).default("active"),
  destinations: z.array(nonBlank).default([]),
  properties: z.array(propertySchema).default([]),
});

/**
 * The canonical plan-as-code format (docs/tracking-plan.md). Objects are
 * strict: an unknown key is almost always a typo (`requried: true`) that
 * would otherwise silently loosen the plan.
 */
const planSchema = z
  .strictObject({ events: z.array(eventSchema) })
  .superRefine((plan, ctx) => {
    const eventNames = new Set<string>();
    plan.events.forEach((event, e) => {
      if (eventNames.has(event.name)) {
        ctx.addIssue({ code: "custom", path: ["events", e, "name"], message: `duplicate event name "${event.name}"` });
      }
      eventNames.add(event.name);
      const propertyNames = new Set<string>();
      event.properties.forEach((property, p) => {
        const path = ["events", e, "properties", p];
        if (propertyNames.has(property.name)) {
          ctx.addIssue({ code: "custom", path: [...path, "name"], message: `duplicate property name "${property.name}"` });
        }
        propertyNames.add(property.name);
        if (!property.enum || !property.type) return;
        if (property.type === "object" || property.type === "array") {
          ctx.addIssue({ code: "custom", path: [...path, "enum"], message: `enum is only allowed on string, number or boolean properties` });
          return;
        }
        property.enum.forEach((value, v) => {
          if (typeof value !== property.type) {
            ctx.addIssue({
              code: "custom",
              path: [...path, "enum", v],
              message: `${JSON.stringify(value)} is not a ${property.type}`,
            });
          }
        });
      });
    });
  });

const ALLOWED_KEYS: Record<number, string[]> = {
  0: ["events"],
  2: Object.keys(eventSchema.shape),
  4: Object.keys(propertySchema.shape),
};

export function parseYamlPlan(source: PlanText): PlannedEvent[] {
  const lineCounter = new LineCounter();
  const doc = parseDocument(source.text, { lineCounter });
  if (doc.errors.length > 0) {
    throw planError(
      source.file,
      "yaml",
      doc.errors.map((err) => ({
        line: err.linePos?.[0].line,
        // The library's message ends with the position and a code excerpt; the line is already in front.
        message: err.message.split("\n")[0]!.replace(/ at line \d+, column \d+:?$/, ""),
      })),
    );
  }
  let data: unknown;
  try {
    data = doc.toJS();
  } catch (err) {
    // The library refuses to expand aliases past a limit (a "billion laughs" file).
    throw planError(source.file, "yaml", [{ message: err instanceof Error ? err.message : String(err) }]);
  }
  if (data === null || data === undefined) {
    throw planError(source.file, "yaml", [{ message: "the file is empty; expected a top-level `events:` list" }]);
  }

  const parsed = planSchema.safeParse(data);
  if (!parsed.success) {
    const lineOf = lineFinder(source.text, { doc, lineCounter });
    const issues: PlanIssue[] = parsed.error.issues.flatMap((issue) =>
      issue.code === "unrecognized_keys"
        ? issue.keys.map((key) => ({
            line: lineOf([...issue.path, key], { key: true }),
            at: describePath(issue.path, data),
            message: `unknown key "${key}" (allowed: ${(ALLOWED_KEYS[issue.path.length] ?? []).join(", ")})`,
          }))
        : zodIssues([issue], data, lineOf),
    );
    throw planError(source.file, "yaml", issues);
  }

  return parsed.data.events.map((event) =>
    plannedEvent({
      ...event,
      properties: event.properties.map((property) => plannedProperty(property)),
      source: "yaml",
    }),
  );
}
