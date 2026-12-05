import { z } from "zod";
import type { PlannedEvent } from "../types.js";
import {
  destinationName,
  isRecord,
  jsonSchemaProperties,
  jsonSchemaProperty,
  lineFinder,
  mergeByName,
  plannedEvent,
  planError,
  unique,
  zodIssues,
  type PlanText,
} from "./common.js";

/**
 * Avo's export API (`/export/v1`, default `payloadFormat=jsonSchema`). Only
 * the parts the audit uses are checked; everything else is allowed through.
 * Event properties live at `rules.properties.properties`; user and group
 * properties next to them belong to identify/group calls, not to the event.
 */
const avoExport = z.looseObject({
  events: z.array(
    z.looseObject({
      name: z.string().refine((s) => s.trim() !== "", "must not be empty"),
      description: z.string().nullish(),
      sources: z
        .array(z.looseObject({ destinations: z.array(z.looseObject({ id: z.string() })).default([]) }))
        .default([]),
      rules: z
        .looseObject({
          properties: z
            .looseObject({
              properties: z
                .looseObject({
                  properties: z
                    .record(z.string(), jsonSchemaProperty.extend({ isSystemProperty: z.boolean().optional() }))
                    .default({}),
                  required: z.array(z.string()).default([]),
                })
                .optional(),
            })
            .optional(),
        })
        .optional(),
    }),
  ),
  destinations: z.record(z.string(), z.looseObject({ name: z.string() })).default({}),
});

/**
 * Avo's other payload formats: `snowplowSchemas` is `{"eventSchemas": [...]}`,
 * `ndjson` is one `{"schema": "iglu:...", "data": {...}}` envelope per line.
 */
export function isAvoSnowplowPayload(data: unknown): boolean {
  return isRecord(data) && ("eventSchemas" in data || (typeof data.schema === "string" && data.schema.startsWith("iglu:")));
}

export const AVO_PAYLOAD_HINT = "export with the default payloadFormat=jsonSchema instead";

export function importAvo(data: unknown, source: PlanText): PlannedEvent[] {
  if (isAvoSnowplowPayload(data)) {
    throw planError(source.file, "avo", [{ message: `this is Avo's Snowplow/NDJSON export; ${AVO_PAYLOAD_HINT}` }]);
  }
  const parsed = avoExport.safeParse(data);
  if (!parsed.success) {
    throw planError(source.file, "avo", zodIssues(parsed.error.issues, data, lineFinder(source.text)));
  }

  const destinations = parsed.data.destinations;
  const destinationLabel = (id: string) => destinationName(Object.hasOwn(destinations, id) ? destinations[id]!.name : id);
  const events = parsed.data.events.map((event) => {
    const schema = event.rules?.properties?.properties;
    const properties = schema?.properties ?? {};
    // System properties (app version, platform, ...) are attached globally by
    // Avo's codegen or middleware, not at each call site, so a call that omits
    // them is not missing anything.
    const required = (schema?.required ?? []).filter((name) => properties[name]?.isSystemProperty !== true);
    return plannedEvent({
      name: event.name,
      description: event.description,
      status: "active", // archived events are not exported
      properties: jsonSchemaProperties(properties, required),
      destinations: unique(event.sources.flatMap((s) => s.destinations.map((d) => destinationLabel(d.id)))),
      source: "avo",
    });
  });
  return mergeByName(events);
}
