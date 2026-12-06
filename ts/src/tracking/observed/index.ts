import { z } from "zod";
import type { DataEngine } from "../../engine/engine.js";
import { UserError } from "../../engine/workspace.js";
import { log } from "../../log.js";
import type { ObservedEvent, ObservedSource, ValueKind } from "../types.js";
import { aggregate, type Aggregated, type EventAggregate, type PropertyAggregate } from "./aggregate.js";
import { layoutFor, type Layout } from "./formats.js";
import { openSource, type Relation } from "./source.js";

export { VENDOR_LAYOUTS, type Layout, type VendorFormat } from "./formats.js";

/**
 * Caps on what is reported. Thousands of distinct names usually mean ids or
 * values embedded in event or property names; past a cap only the most
 * frequent are kept and a warning says so. Tracking plans are far smaller
 * (Amplitude's default limit is 2,000 event types per project).
 * The per-source property cap bounds memory: without it, the two caps above
 * would let 5 million properties through from a few thousand records.
 */
export const MAX_EVENTS_PER_SOURCE = 10_000;
export const MAX_PROPERTIES_PER_EVENT = 500;
export const MAX_PROPERTIES_PER_SOURCE = 200_000;

export interface ObservedLoad {
  events: ObservedEvent[];
  /** Data problems that didn't stop the load: skipped records, unreadable timestamps or properties, capped names. */
  warnings: string[];
}

const nonEmpty = z.string().trim().min(1);
const sourceSchema = z
  .strictObject({
    destination: nonEmpty,
    format: z.enum(["mixpanel", "amplitude", "posthog", "segment", "generic"]),
    source: nonEmpty,
    columns: z.strictObject({ event: nonEmpty, timestamp: nonEmpty, properties: nonEmpty.optional() }).optional(),
  })
  .refine((s) => (s.format === "generic") === (s.columns !== undefined), {
    message: "`columns` is required for format 'generic' and not allowed for the vendor formats",
    path: ["columns"],
  });

/**
 * Aggregate raw exported events into per-event, per-destination summaries
 * using the DuckDB engine. Warnings are logged; use `loadObservedWithWarnings`
 * to handle them yourself.
 */
export async function loadObserved(engine: DataEngine, sources: ObservedSource[]): Promise<ObservedEvent[]> {
  const { events, warnings } = await loadObservedWithWarnings(engine, sources);
  for (const warning of warnings) log.info(`observed events: ${warning}`);
  return events;
}

/**
 * Like `loadObserved`, but returns the warnings. Sources with the same
 * destination are merged, so an event exported in several files or formats
 * is reported once per destination.
 */
export async function loadObservedWithWarnings(engine: DataEngine, sources: readonly ObservedSource[]): Promise<ObservedLoad> {
  const parsed = z.array(sourceSchema).safeParse(sources);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (i) => `observed${i.path.map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`)).join("")}: ${i.message}`,
    );
    throw new UserError(`Invalid observed sources: ${issues.join("; ")}`);
  }

  const warnings: string[] = [];
  const merged = new Map<string, Merged>();
  for (const source of parsed.data) {
    const layout = layoutFor(source);
    const label = `'${source.source}' (${source.destination})`;
    let result: Aggregated;
    let relation: Relation;
    try {
      relation = await openSource(engine, source.source, layout, source.format !== "generic");
      result = await aggregate(engine, relation, layout, {
        events: MAX_EVENTS_PER_SOURCE,
        properties: MAX_PROPERTIES_PER_EVENT,
        propertiesPerSource: MAX_PROPERTIES_PER_SOURCE,
      });
      if (!result.events.length) warnings.push(await explainEmpty(engine, relation.sql, label, layout, result.unnamed, source.format));
    } catch (err) {
      throw withSource(err, label);
    }
    warnings.push(...fieldWarnings(relation, label, layout), ...sourceWarnings(result, label, layout));
    for (const event of result.events) {
      const key = JSON.stringify([source.destination, event.name]);
      const existing = merged.get(key);
      if (existing) mergeInto(existing, event);
      else merged.set(key, { destination: source.destination, ...event, properties: new Map(event.properties.map((p) => [p.name, p])) });
    }
  }

  const events = [...merged.values()].sort((a, b) => compare(a.destination, b.destination) || compare(a.name, b.name));
  // propertyCount is at least the number of properties kept, so this is every event that lost some to a cap.
  const reported = (e: Merged) => Math.min(e.properties.size, MAX_PROPERTIES_PER_EVENT);
  const capped = events.filter((e) => reported(e) < e.propertyCount);
  if (capped.length) {
    const shown = capped.slice(0, 5).map((e) => `'${e.name}' (${e.destination}, ${reported(e)} of ${e.propertyCount})`);
    const more = capped.length > shown.length ? ` and ${capped.length - shown.length} more` : "";
    warnings.push(
      `${capped.length === 1 ? "1 event has" : `${capped.length} events have`} more distinct properties than are reported ` +
        `(at most ${MAX_PROPERTIES_PER_EVENT} per event and ${MAX_PROPERTIES_PER_SOURCE.toLocaleString("en")} per source); ` +
        `only the most frequent are kept: ${shown.join(", ")}${more}. ` +
        "This usually means ids or values are embedded in event or property names.",
    );
  }
  return { events: events.map(finish), warnings };
}

type Merged = Omit<EventAggregate, "properties"> & { destination: string; properties: Map<string, PropertyAggregate> };

function mergeInto(target: Merged, event: EventAggregate): void {
  target.count += event.count;
  if (event.firstSeen && (!target.firstSeen || event.firstSeen < target.firstSeen)) target.firstSeen = event.firstSeen;
  if (event.lastSeen && (!target.lastSeen || event.lastSeen > target.lastSeen)) target.lastSeen = event.lastSeen;
  for (const property of event.properties) {
    const existing = target.properties.get(property.name);
    if (!existing) {
      target.properties.set(property.name, property);
      continue;
    }
    const types = { ...existing.types };
    for (const [kind, count] of Object.entries(property.types) as [ValueKind, number][]) types[kind] = (types[kind] ?? 0) + count;
    target.properties.set(property.name, { name: property.name, seen: existing.seen + property.seen, types });
  }
  // Exact unless a source hit the cap, and then the cap warning fires anyway.
  target.propertyCount = Math.max(target.propertyCount, event.propertyCount, target.properties.size);
}

function finish(event: Merged): ObservedEvent {
  let properties = [...event.properties.values()];
  // Each source is capped in SQL; merging sources can exceed the cap again.
  if (properties.length > MAX_PROPERTIES_PER_EVENT) {
    properties = properties.sort((a, b) => b.seen - a.seen || compare(a.name, b.name)).slice(0, MAX_PROPERTIES_PER_EVENT);
  }
  return {
    name: event.name,
    destination: event.destination,
    count: event.count,
    // Absent when no event had a readable timestamp (a warning says so).
    ...(event.firstSeen ? { firstSeen: event.firstSeen } : {}),
    ...(event.lastSeen ? { lastSeen: event.lastSeen } : {}),
    properties: properties
      .sort((a, b) => compare(a.name, b.name))
      .map((p) => ({ name: p.name, types: p.types, missingRate: (event.count - (p.seen - (p.types.null ?? 0))) / event.count })),
  };
}

function sourceWarnings(result: Aggregated, label: string, layout: Layout): string[] {
  const warnings: string[] = [];
  const sum = (pick: (e: EventAggregate) => number) => result.events.reduce((n, e) => n + pick(e), 0);
  if (result.omitted.events) {
    warnings.push(
      `${label}: ${result.events.length + result.omitted.events} distinct event names; only the ${result.events.length} most frequent are reported ` +
        `(${result.omitted.records} records omitted). This usually means ids or values are embedded in event names.`,
    );
  }
  if (result.unnamed && result.events.length) {
    warnings.push(`${label}: ${some(result.unnamed, "record")} no event name in '${layout.event}' and ${result.unnamed === 1 ? "was" : "were"} skipped.`);
  }
  const withoutTimestamp = sum((e) => e.withoutTimestamp);
  if (withoutTimestamp) {
    const field = "field" in layout.timestamp ? layout.timestamp.field : `${layout.properties}.${layout.timestamp.property}`;
    warnings.push(`${label}: ${some(withoutTimestamp, "event")} a missing or unreadable timestamp in '${field}'; first/last seen ignore it.`);
  }
  if (layout.properties && result.events.length && !sum((e) => e.withProperties)) {
    warnings.push(
      `${label}: no event has a value in '${layout.properties}', so no properties are reported. Check that the field name and format match the export.`,
    );
  }
  const unreadable = sum((e) => e.unreadableProperties);
  if (unreadable) {
    warnings.push(
      `${label}: ${some(unreadable, "event")} '${layout.properties}' that is not a JSON object (or repeats a key); counted as having no properties.`,
    );
  }
  return warnings;
}

/** Columns listed by name in a warning before the rest are counted. */
const LISTED_FIELDS = 10;

/**
 * What a generic source's columns mean for its properties: columns it has but doesn't read because
 * `columns.properties` names one column of properties, or no column to read properties from at all.
 */
function fieldWarnings(relation: Relation, label: string, layout: Layout): string[] {
  const { unread } = relation;
  const eventAndTime = `'${layout.event}' and '${"field" in layout.timestamp ? layout.timestamp.field : layout.timestamp.property}'`;
  if (layout.otherFieldsAreProperties) {
    return relation.otherFields ? [] : [`${label}: has no columns besides ${eventAndTime}, so no properties are reported.`];
  }
  if (!layout.properties || !unread?.names.length) return [];
  const { names, sampled } = unread;
  const shown = names.slice(0, LISTED_FIELDS).map((n) => `'${n}'`).join(", ");
  const more = names.length > LISTED_FIELDS ? ` and ${names.length - LISTED_FIELDS} more` : "";
  return [
    `${label}: columns.properties is '${layout.properties}', so ${names.length === 1 ? "1 other column is" : `${names.length} other columns are`} not read` +
      `${sampled ? ` (seen in the first ${sampled.toLocaleString("en")} records)` : ""}: ${shown}${more}. ` +
      `To read every column besides ${eventAndTime} as a property, leave columns.properties out.`,
  ];
}

/** "1 event has" / "3 events have". */
const some = (n: number, noun: string): string => (n === 1 ? `1 ${noun} has` : `${n} ${noun}s have`);

/** Say why a source produced no events: an empty export is valid, a wrong `format` is not. */
async function explainEmpty(
  engine: DataEngine,
  relation: string,
  label: string,
  layout: Layout,
  unnamed: number,
  format: ObservedSource["format"],
): Promise<string> {
  if (unnamed) {
    throw new UserError(`No record has an event name in '${layout.event}' (${unnamed} read). Check that format '${format}' matches the export.`);
  }
  const records = Number((await engine.all(`SELECT count(*) AS n FROM ${relation}`)).rows[0]?.n ?? 0);
  if (!records) return `${label}: contains no records.`;
  const skipped = [
    ...(layout.trackOnly ? [`records where ${layout.trackOnly.field} is not '${layout.trackOnly.value}'`] : []),
    ...(layout.identityEvents.length ? [`identity calls (${layout.identityEvents.join(", ")})`] : []),
  ];
  const read = records === 1 ? "1 record" : `${records} records`;
  return `${label}: no track events in ${read}${skipped.length ? ` (skipped: ${skipped.join("; ")})` : ""}.`;
}

/** Name the source in errors caused by its files or configuration. */
function withSource(err: unknown, label: string): unknown {
  if (err instanceof UserError) return new UserError(`${label}: ${err.message}`, { cause: err });
  if (err instanceof Error && /^(Invalid Input|IO|Conversion|Permission) Error:/.test(err.message)) {
    return new UserError(`${label}: ${err.message}`, { cause: err });
  }
  return err;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
