import { z } from "zod";
import type { PlannedEvent, PlannedProperty } from "../types.js";
import { isTrue, readPlanCsv, type CsvRow, type CsvTable } from "./csv.js";
import {
  isRecord,
  jsonSchemaProperties,
  jsonSchemaProperty,
  lineFinder,
  mergeByName,
  normaliseKind,
  plannedEvent,
  plannedProperty,
  planError,
  zodIssues,
  type PlanIssue,
  type PlanText,
} from "./common.js";

const mixpanelMetadata = z
  .looseObject({
    "com.mixpanel": z
      .looseObject({
        dropped: z.boolean().optional(),
        contacts: z.array(z.string()).optional(),
        teamContacts: z.array(z.string()).optional(),
      })
      .optional(),
  })
  .nullish();

/** An entry of the Lexicon Schemas API (`GET /projects/{id}/schemas` → `results`, or an upload body's `entries`). */
const schemaEntry = z.looseObject({
  entityType: z.string(),
  name: z.string(),
  schemaJson: z.looseObject({
    description: z.string().nullish(),
    properties: z.record(z.string(), jsonSchemaProperty.extend({ metadata: mixpanelMetadata })).default({}),
    required: z.array(z.string()).default([]),
    metadata: mixpanelMetadata,
  }),
});

export function importMixpanelSchemas(data: unknown, source: PlanText): PlannedEvent[] {
  const envelope = Array.isArray(data)
    ? { list: data, path: [] }
    : isRecord(data) && Array.isArray(data.results)
      ? { list: data.results, path: ["results"] }
      : isRecord(data) && Array.isArray(data.entries)
        ? { list: data.entries, path: ["entries"] }
        : undefined;
  if (!envelope) {
    throw planError(source.file, "mixpanel-lexicon", [
      { message: 'expected the Lexicon Schemas API response {"results": [...]}, an upload body {"entries": [...]}, or a list of schemas' },
    ]);
  }
  const parsed = z.array(schemaEntry).safeParse(envelope.list);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({ ...issue, path: [...envelope.path, ...issue.path] }));
    throw planError(source.file, "mixpanel-lexicon", zodIssues(issues, data, lineFinder(source.text)));
  }

  const events = parsed.data
    .filter((entry) => entry.entityType === "event")
    .map((entry) => {
      const meta = entry.schemaJson.metadata?.["com.mixpanel"];
      // Dropped properties are discarded at ingestion, so sending them is drift, not intent.
      const dropped = new Set(
        Object.entries(entry.schemaJson.properties)
          .filter(([, p]) => p.metadata?.["com.mixpanel"]?.dropped === true)
          .map(([name]) => name),
      );
      const kept = Object.fromEntries(Object.entries(entry.schemaJson.properties).filter(([name]) => !dropped.has(name)));
      return plannedEvent({
        name: entry.name,
        description: entry.schemaJson.description,
        owner: [...(meta?.contacts ?? []), ...(meta?.teamContacts ?? [])].join(", "),
        status: meta?.dropped ? "deprecated" : "active",
        properties: jsonSchemaProperties(kept, entry.schemaJson.required.filter((name) => !dropped.has(name))),
        destinations: [],
        source: "mixpanel-lexicon",
      });
    });
  return mergeByName(events);
}

const CSV_COLUMNS = ["Entity Type", "Entity Name", "Property Name"];

/**
 * Lexicon's CSV export (Lexicon → Export → "Events & Properties"): an entity
 * row (`Entity Type` = event) followed by one row per property with the
 * entity columns blank. User profile rows use other entity types and are skipped.
 */
export function importMixpanelCsv(source: PlanText): PlannedEvent[] {
  const table = readPlanCsv(source, "mixpanel-lexicon", CSV_COLUMNS);
  const issues: PlanIssue[] = [];
  const events = new Map<string, PlannedEvent>();
  let current: PlannedEvent | "skip" | undefined;

  for (const row of table.rows) {
    const entityType = table.get(row, "Entity Type").trim().toLowerCase();
    const entityName = table.get(row, "Entity Name");
    if (entityType !== "" || entityName.trim() !== "") {
      if (entityName.trim() === "") {
        issues.push({ line: row.line, message: `"Entity Type" is "${entityType}" but "Entity Name" is empty` });
        current = "skip";
      } else if (entityType === "event" || entityType === "") {
        current = events.get(entityName);
        if (!current) {
          current = plannedEvent({
            name: entityName,
            description: table.get(row, "Entity Description"),
            status: isTrue(table.get(row, "Event Dropped")) ? "deprecated" : "active",
            properties: [],
            destinations: [],
            source: "mixpanel-lexicon",
          });
          events.set(entityName, current);
        }
      } else {
        current = "skip";
      }
    }

    const propertyName = table.get(row, "Property Name");
    if (propertyName.trim() === "") continue;
    if (current === undefined) {
      issues.push({ line: row.line, message: `property "${propertyName}" comes before any entity row` });
      continue;
    }
    // Dropped properties are discarded at ingestion; a repeated property keeps its first definition.
    if (current === "skip" || isTrue(table.get(row, "Property Dropped"))) continue;
    if (current.properties.some((p) => p.name === propertyName)) continue;
    current.properties.push(csvProperty(table, row, propertyName));
  }

  if (issues.length > 0) throw planError(source.file, "mixpanel-lexicon", issues);
  return [...events.values()];
}

function csvProperty(table: CsvTable, row: CsvRow, name: string): PlannedProperty {
  return plannedProperty({
    name,
    type: normaliseKind(table.get(row, "Property Type")),
    required: isTrue(table.get(row, "Property Required")),
    description: table.get(row, "Property Description"),
  });
}
