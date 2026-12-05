import type { PlannedEvent, PlannedProperty } from "../types.js";
import { isTrue, readPlanCsv, splitList, type CsvRow, type CsvTable } from "./csv.js";
import { normaliseKind, plannedEvent, plannedProperty, planError, type PlanIssue, type PlanText } from "./common.js";

const CSV_COLUMNS = ["Object Type", "Object Name", "Event Property Name"];

interface Entity {
  properties: PlannedProperty[];
  /** Property groups the entity pulls in, expanded once the whole file is read. */
  groups: string[];
}

/**
 * Amplitude Data's tracking plan CSV (Data → Events → export, or
 * `GET /v1/projects/{id}/tracking-plan/export`). An `Object Type` row starts
 * an event or a property group; `Event Property Name` rows below it (or on
 * the same row) list its properties. Rows that repeat the object name are
 * read as more properties of the same object. Headers match the docs
 * regardless of capitalisation.
 */
export function importAmplitude(source: PlanText): PlannedEvent[] {
  const table = readPlanCsv(source, "amplitude", CSV_COLUMNS);
  const issues: PlanIssue[] = [];
  const events = new Map<string, { event: PlannedEvent; entity: Entity }>();
  const groups = new Map<string, Entity>();
  let current: Entity | "skip" | undefined;

  for (const row of table.rows) {
    const objectType = table.get(row, "Object Type").trim().toLowerCase();
    const objectName = table.get(row, "Object Name");
    // Neither is part of the plan. In an export, "Ignore" marks an entity that is
    // unexpected (seen in data, never planned), blocked or deleted; "Remove"
    // takes an entity out of the plan on re-import.
    const action = table.get(row, "Action").trim().toLowerCase();
    const removed = action === "ignore" || action === "remove";

    if (objectType !== "" || objectName.trim() !== "") {
      if (objectName.trim() === "") {
        issues.push({ line: row.line, message: `"Object Type" is "${objectType}" but "Object Name" is empty` });
        current = "skip";
      } else if (removed) {
        current = "skip";
      } else if (objectType === "event" || objectType === "") {
        current = eventEntity(table, row, objectName, events);
      } else if (objectType === "property group") {
        current = groups.get(objectName) ?? { properties: [], groups: [] };
        groups.set(objectName, current);
      } else {
        current = "skip";
      }
    }

    const propertyType = table.get(row, "Property Type").trim().toLowerCase();
    const propertyName = table.get(row, "Event Property Name");
    if (propertyType === "event property group") {
      if (current && current !== "skip" && !removed) {
        current.groups.push(...splitList(table.get(row, "Property Group Names") || propertyName));
      }
      continue;
    }
    if (propertyName.trim() === "") continue;
    if (current === undefined) {
      issues.push({ line: row.line, message: `property "${propertyName}" comes before any event or property group row` });
      continue;
    }
    // Only event properties belong to the event; a repeated property keeps its first definition.
    if (current === "skip" || removed || (propertyType !== "" && propertyType !== "event property")) continue;
    if (current.properties.some((p) => p.name === propertyName)) continue;
    current.properties.push(csvProperty(table, row, propertyName));
  }

  if (issues.length > 0) throw planError(source.file, "amplitude", issues);
  return [...events.values()].map(({ event, entity }) => ({
    ...event,
    properties: withGroups(entity, groups),
  }));
}

function eventEntity(
  table: CsvTable,
  row: CsvRow,
  name: string,
  events: Map<string, { event: PlannedEvent; entity: Entity }>,
): Entity {
  const existing = events.get(name);
  const groups = splitList(table.get(row, "Property Group Names"));
  if (existing) {
    existing.entity.groups.push(...groups);
    return existing.entity;
  }
  const entity: Entity = { properties: [], groups };
  events.set(name, {
    event: plannedEvent({
      name,
      description: table.get(row, "Object Description"),
      owner: table.get(row, "Object Owner"),
      status: table.get(row, "Event Activity").trim().toLowerCase() === "inactive" ? "deprecated" : "active",
      properties: [],
      destinations: [], // the plan lives in Amplitude but says nothing about other destinations
      source: "amplitude",
    }),
    entity,
  });
  return entity;
}

/**
 * Value types are string, number, boolean, any, enum and const; "Property is
 * array" wraps any of them. Enum and const values are text in the export, so
 * they are kept as strings and the type is left unchecked.
 */
function csvProperty(table: CsvTable, row: CsvRow, name: string): PlannedProperty {
  const valueType = table.get(row, "Property Value Type").trim().toLowerCase();
  const constValue = table.get(row, "Const Value").trim();
  return plannedProperty({
    name,
    type: isTrue(table.get(row, "Property Is Array")) ? "array" : normaliseKind(valueType),
    required: isTrue(table.get(row, "Property Required")),
    enum: valueType === "const" && constValue !== "" ? [constValue] : splitList(table.get(row, "Enum Values")),
    description: table.get(row, "Property Description"),
  });
}

/** The entity's own properties first, then those of its property groups that it doesn't define itself. */
function withGroups(entity: Entity, groups: Map<string, Entity>): PlannedProperty[] {
  const properties = [...entity.properties];
  for (const groupName of new Set(entity.groups)) {
    // A group missing from the file can't be expanded; its properties then show up as unplanned findings.
    for (const property of groups.get(groupName)?.properties ?? []) {
      if (!properties.some((p) => p.name === property.name)) properties.push(property);
    }
  }
  return properties;
}
