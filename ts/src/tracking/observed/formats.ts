import type { ObservedSource } from "../types.js";

export type VendorFormat = Exclude<ObservedSource["format"], "generic">;

/** Where an export layout keeps each part of an event, and what in it is vendor noise. */
export interface Layout {
  /** Field with the event name. */
  event: string;
  /** Field with the event time, or the property holding it (Mixpanel keeps `time` inside `properties`). */
  timestamp: { field: string } | { property: string };
  /** Field with the event properties: a JSON object, a JSON-encoded string, a struct or a map. */
  properties?: string;
  /**
   * Without a properties field, every field other than the event and the timestamp is a property: each
   * column of a warehouse-style table (a CSV, Parquet file or session table) or top-level key of a JSON record.
   */
  otherFieldsAreProperties?: boolean;
  /** Only records where `field` equals `value` are track calls. */
  trackOnly?: { field: string; value: string };
  /** Identity calls the vendor stores as events. They come from identify/alias APIs, never from track calls. */
  identityEvents: readonly string[];
  /** Properties the vendor or its SDKs add to every event; they are not part of a tracking plan. */
  internal: { names: readonly string[]; prefixes: readonly string[] };
}

/**
 * The vendors' raw-export layouts, and what each excludes by default:
 *
 * | Format    | Vendor-internal properties                                  | Identity calls                                                     |
 * |-----------|-------------------------------------------------------------|--------------------------------------------------------------------|
 * | mixpanel  | `$*` (incl. `$insert_id`), `mp_*`, `distinct_id`, `time`     | $identify, $create_alias, $merge                                   |
 * | amplitude | `$*` (revenue: `$price`, `$revenue`, ...), `[Amplitude] *`  | $identify, $groupidentify                                          |
 * | posthog   | `$*`, `distinct_id`, `token`                                | $identify, $groupidentify, $create_alias, $merge_dangerously, $set |
 * | segment   | none                                                        | not stored as track calls; only `type: "track"` is read            |
 * | generic   | none; without `columns.properties`, the event and timestamp | none                                                               |
 *
 * Only event-level properties are read: Amplitude `user_properties` and
 * top-level system fields (`device_id`, `os_name`, ...), Segment
 * `context`/`traits` and PostHog `person_properties` describe the user or
 * device, not the event, and would show up as unplanned on every event.
 * SDK-generated events (`$pageview`, `[Amplitude] Page Viewed`, ...) are
 * kept: they did arrive, and some plans include them.
 */
export const VENDOR_LAYOUTS: Readonly<Record<VendorFormat, Layout>> = {
  /** Raw Event Export API: JSON lines `{"event", "properties": {"time", "distinct_id", "$insert_id", ...}}`, time in s or ms. */
  mixpanel: {
    event: "event",
    timestamp: { property: "time" },
    properties: "properties",
    identityEvents: ["$identify", "$create_alias", "$merge"],
    internal: { names: ["distinct_id", "time"], prefixes: ["$", "mp_"] },
  },
  /** Export API: zip of gzipped JSON-lines files with `event_type`, `event_time` (UTC, no offset), `event_properties`, ... */
  amplitude: {
    event: "event_type",
    timestamp: { field: "event_time" },
    properties: "event_properties",
    identityEvents: ["$identify", "$groupidentify"],
    internal: { names: [], prefixes: ["$", "[Amplitude] "] },
  },
  /** Batch / file-download exports: `event`, `timestamp` (ISO 8601) and `properties` (object, or JSON string in Parquet and CSV). */
  posthog: {
    event: "event",
    timestamp: { field: "timestamp" },
    properties: "properties",
    identityEvents: ["$identify", "$groupidentify", "$create_alias", "$merge_dangerously", "$set"],
    // posthog-js copies distinct_id and the project token into every event's properties.
    internal: { names: ["distinct_id", "token"], prefixes: ["$"] },
  },
  /** S3 / raw logs: one Segment message per line; identify, page, screen, group and alias messages are skipped. */
  segment: {
    event: "event",
    timestamp: { field: "timestamp" },
    properties: "properties",
    trackOnly: { field: "type", value: "track" },
    identityEvents: [],
    internal: { names: [], prefixes: [] },
  },
};

/** Layout for a validated source: a vendor's, or one built from the configured columns. */
export function layoutFor(source: ObservedSource): Layout {
  if (source.format !== "generic") return VENDOR_LAYOUTS[source.format];
  const columns = source.columns!;
  if (columns.properties) {
    return {
      event: columns.event,
      timestamp: { field: columns.timestamp },
      properties: columns.properties,
      identityEvents: [],
      internal: { names: [], prefixes: [] },
    };
  }
  return {
    event: columns.event,
    timestamp: { field: columns.timestamp },
    otherFieldsAreProperties: true,
    identityEvents: [],
    // A JSON record's own name and time are keys like the properties; they are not properties.
    internal: { names: [columns.event, columns.timestamp], prefixes: [] },
  };
}

/** Top-level fields a layout reads; other fields are never parsed. */
export function layoutFields(layout: Layout): string[] {
  const fields = [layout.event];
  if ("field" in layout.timestamp) fields.push(layout.timestamp.field);
  if (layout.properties) fields.push(layout.properties);
  if (layout.trackOnly) fields.push(layout.trackOnly.field);
  return [...new Set(fields)];
}
