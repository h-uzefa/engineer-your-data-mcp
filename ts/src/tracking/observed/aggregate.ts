import { ident, literal, type DataEngine, type Row } from "../../engine/engine.js";
import { UserError } from "../../engine/workspace.js";
import type { ValueKind } from "../types.js";
import type { Layout } from "./formats.js";
import type { Relation } from "./source.js";

export interface PropertyAggregate {
  name: string;
  /** Events where the key was present, null values included. */
  seen: number;
  types: Partial<Record<ValueKind, number>>;
}

export interface EventAggregate {
  name: string;
  count: number;
  /** ISO 8601 (UTC, milliseconds); undefined when no event had a readable timestamp. */
  firstSeen?: string;
  lastSeen?: string;
  withoutTimestamp: number;
  /** Events whose properties were present but not a JSON object (or had duplicate keys). */
  unreadableProperties: number;
  /** Events with a value in the properties field, readable or not. */
  withProperties: number;
  /** Distinct property names before the cap. */
  propertyCount: number;
  /** The `cap` most frequent properties. */
  properties: PropertyAggregate[];
}

export interface Aggregated {
  events: EventAggregate[];
  /** Records without an event name. */
  unnamed: number;
  /** Event names past the event cap, and how many records they had. */
  omitted: { events: number; records: number };
}

export interface Limits {
  /** Most frequent event names kept per source. */
  events: number;
  /** Most frequent properties kept per event. */
  properties: number;
  /** Properties kept per source, over all events, so memory stays bounded when many events carry many properties. */
  propertiesPerSource: number;
}

const PROPERTIES_MAP = "MAP(VARCHAR, JSON)";
const ISO_8601 = "'%Y-%m-%dT%H:%M:%S.%gZ'";
const NUMBER_TYPE = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|DECIMAL)\b/;
/** The date and optional clock time an ISO 8601 string starts with: `2024-01-01`, `2024-01-01T10:00:00.123`. */
const DATE_TIME = String.raw`\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}([Tt ]\d{1,2}:\d\d(:\d\d(\.\d+)?)?)?`;

/** json_type() results per contract kind; anything else counts as "unknown". */
const KINDS: [Exclude<ValueKind, "unknown">, string][] = [
  ["string", "kind = 'VARCHAR'"],
  ["number", "kind IN ('BIGINT', 'UBIGINT', 'DOUBLE')"],
  ["boolean", "kind = 'BOOLEAN'"],
  ["null", "kind IS NULL OR kind = 'NULL'"],
  ["object", "kind = 'OBJECT'"],
  ["array", "kind = 'ARRAY'"],
];

/**
 * Aggregate one source in a single scan: each event row is unnested into one
 * marker row (key NULL, carrying count and time range) plus one row per
 * property, and everything is grouped by (event, key) at once. Only the
 * capped result reaches JavaScript, so memory stays bounded when names are
 * generated (an id in every event or property name).
 */
export async function aggregate(engine: DataEngine, relation: Relation, layout: Layout, limits: Limits): Promise<Aggregated> {
  const typeOf = (field: string) => relation.types.get(field)!;
  const { otherFields } = relation;
  const properties = layout.properties
    ? propertiesSql("props_raw", typeOf(layout.properties), layout.properties)
    : otherFields
      ? { map: "props_raw", nullIsMissing: otherFields.nullIsMissing }
      : { map: `NULL::${PROPERTIES_MAP}`, nullIsMissing: false };
  const timestamp =
    "field" in layout.timestamp
      ? timestampSql("ts_raw", typeOf(layout.timestamp.field), layout.timestamp.field)
      : timestampSql(`props[${literal(layout.timestamp.property)}]`, "JSON", layout.timestamp.property);

  const read = `
    SELECT nullif(CAST(${ident(layout.event)} AS VARCHAR), '') AS event,
      ${layout.properties ? ident(layout.properties) : (otherFields?.map ?? "NULL")} AS props_raw,
      ${"field" in layout.timestamp ? ident(layout.timestamp.field) : "NULL"} AS ts_raw
    FROM ${relation.sql}
    ${layout.trackOnly ? `WHERE ${ident(layout.trackOnly.field)} = ${literal(layout.trackOnly.value)}` : ""}`;
  const parsed = `SELECT event, props_raw, ${properties.map} AS props, ts_raw FROM (${read})`;
  const events = `
    SELECT event, props, props_raw IS NOT NULL AS has_props, props_raw IS NOT NULL AND props IS NULL AS unreadable, ${timestamp} AS ts
    FROM (${parsed})
    ${layout.identityEvents.length ? `WHERE event IS NULL OR event NOT IN (${layout.identityEvents.map(literal).join(", ")})` : ""}`;
  // Years outside 1000-9999 are garbage (bad units, zeros) and can't be written as ISO 8601.
  const checked = `SELECT event, props, has_props, unreadable, CASE WHEN year(ts) BETWEEN 1000 AND 9999 THEN ts END AS ts FROM (${events})`;
  const entries = `
    SELECT event, ts, has_props, unreadable,
      unnest(list_prepend({'key': NULL::VARCHAR, 'value': NULL::JSON}, IF(event IS NULL, [], coalesce(map_entries(props), [])))) AS e
    FROM (${checked})`;
  const skip = [internalSql("e.key", layout.internal), ...(properties.nullIsMissing ? ["e.value IS NULL"] : [])];
  const marker = "FILTER (WHERE e.key IS NULL)";
  const sql = `
    WITH grouped AS MATERIALIZED (
      SELECT event, e.key AS name, count(*) AS n,
        min(ts) ${marker} AS first_ts, max(ts) ${marker} AS last_ts,
        count(*) FILTER (WHERE e.key IS NULL AND ts IS NULL) AS no_ts,
        count(*) FILTER (WHERE e.key IS NULL AND unreadable) AS unreadable,
        count(*) FILTER (WHERE e.key IS NULL AND has_props) AS with_props,
        ${KINDS.map(([kind, test]) => `count(*) FILTER (WHERE ${test}) AS ${ident(`n_${kind}`)}`).join(",\n        ")}
      FROM (SELECT event, ts, has_props, unreadable, e, json_type(e.value) AS kind FROM (${entries}))
      WHERE e.key IS NULL OR NOT (${skip.join(" OR ")})
      GROUP BY event, e.key
    ),
    ranked AS (
      SELECT event, row_number() OVER (ORDER BY n DESC, event) AS event_rank,
        count(*) OVER () AS event_names, sum(n) OVER () AS event_records
      FROM grouped WHERE name IS NULL AND event IS NOT NULL
    ),
    kept AS (
      SELECT g.*, r.event_rank, r.event_names, r.event_records,
        count(g.name) OVER (PARTITION BY g.event) AS property_count,
        row_number() OVER (PARTITION BY g.event, g.name IS NULL ORDER BY g.n DESC, g.name) AS property_rank
      FROM grouped g LEFT JOIN ranked r ON g.event = r.event
      WHERE g.event IS NULL OR r.event_rank <= ${limits.events}
    )
    SELECT event, name, n, no_ts, unreadable, with_props, ${KINDS.map(([kind]) => ident(`n_${kind}`)).join(", ")},
      event_names, event_records, property_count,
      strftime(first_ts, ${ISO_8601}) AS first_seen, strftime(last_ts, ${ISO_8601}) AS last_seen
    FROM kept
    WHERE name IS NULL OR property_rank <= ${limits.properties}
    -- The per-source budget is shared out evenly: every event's most frequent property, then every event's second, ...
    QUALIFY name IS NULL
      OR row_number() OVER (PARTITION BY name IS NULL ORDER BY property_rank, event_rank) <= ${limits.propertiesPerSource}
    ORDER BY event NULLS FIRST, name NULLS FIRST`;

  return collect((await engine.all(sql)).rows);
}

/** Rows arrive ordered by event, each event's marker row (name NULL) before its properties. */
function collect(rows: Row[]): Aggregated {
  const result: Aggregated = { events: [], unnamed: 0, omitted: { events: 0, records: 0 } };
  let current: EventAggregate | undefined;
  for (const row of rows) {
    if (row.event === null) {
      result.unnamed = Number(row.n);
    } else if (row.name === null) {
      // Totals over all event names, before the cap; the same on every row.
      result.omitted = { events: Number(row.event_names), records: Number(row.event_records) };
      current = {
        name: String(row.event),
        count: Number(row.n),
        ...(row.first_seen !== null ? { firstSeen: String(row.first_seen), lastSeen: String(row.last_seen) } : {}),
        withoutTimestamp: Number(row.no_ts),
        unreadableProperties: Number(row.unreadable),
        withProperties: Number(row.with_props),
        propertyCount: Number(row.property_count),
        properties: [],
      };
      result.events.push(current);
    } else {
      const seen = Number(row.n);
      const types: PropertyAggregate["types"] = {};
      let known = 0;
      for (const [kind] of KINDS) {
        const count = Number(row[`n_${kind}`]);
        if (count > 0) types[kind] = count;
        known += count;
      }
      if (seen > known) types.unknown = seen - known;
      current!.properties.push({ name: String(row.name), seen, types });
    }
  }
  result.omitted.events -= result.events.length;
  result.omitted.records -= result.events.reduce((n, e) => n + e.count, 0);
  return result;
}

/**
 * Properties as MAP(VARCHAR, JSON), so each value keeps its JSON type and a
 * missing key stays distinguishable from a null value.
 */
function propertiesSql(column: string, type: string, field: string): { map: string; nullIsMissing: boolean } {
  if (type === "JSON") {
    // PostHog's API and Parquet exports carry properties as a JSON-encoded string.
    return {
      map: `coalesce(try_cast(${column} AS ${PROPERTIES_MAP}), try_cast(try_cast(${column} ->> '$' AS JSON) AS ${PROPERTIES_MAP}))`,
      nullIsMissing: false,
    };
  }
  if (type === "VARCHAR") return { map: `try_cast(try_cast(${column} AS JSON) AS ${PROPERTIES_MAP})`, nullIsMissing: false };
  // A struct has a field for every key seen anywhere in the data, so null there may just mean "not sent".
  if (type.startsWith("STRUCT")) return { map: `try_cast(to_json(${column}) AS ${PROPERTIES_MAP})`, nullIsMissing: true };
  if (type.startsWith("MAP")) return { map: `try_cast(to_json(${column}) AS ${PROPERTIES_MAP})`, nullIsMissing: false };
  throw new UserError(`The properties field '${field}' has type ${type}; expected a JSON object, a JSON string, a struct or a map.`);
}

/** Event time as a UTC TIMESTAMP, from whatever type the export stores it in. */
function timestampSql(value: string, type: string, field: string): string {
  if (type === "JSON") return textTimestampSql(`(${value} ->> '$')`);
  if (type === "VARCHAR") return textTimestampSql(value);
  if (type === "TIMESTAMP WITH TIME ZONE") return `timezone('UTC', ${value})`;
  if (/^(TIMESTAMP|DATE)/.test(type)) return `CAST(${value} AS TIMESTAMP)`;
  if (NUMBER_TYPE.test(type)) return epochSql(`CAST(${value} AS DOUBLE)`);
  throw new UserError(`The timestamp field '${field}' has type ${type}; expected a timestamp, an epoch number or an ISO 8601 string.`);
}

/**
 * Text timestamps: epoch numbers, or ISO 8601 strings. A string that ends
 * with its date and time is taken as UTC, which is what every vendor export
 * uses; anything after the time (`Z`, `+02:00`, ` UTC`, ` America/New_York`)
 * is a zone and is applied. Both casts are needed: TIMESTAMP silently drops
 * a zone, and TIMESTAMPTZ applies the machine's time zone when there is none.
 * Text that doesn't start with an ISO date counts as unreadable.
 */
function textTimestampSql(text: string): string {
  const number = `TRY_CAST(${text} AS DOUBLE)`;
  // DuckDB rejects a space before a numeric offset or `Z` (`10:00:00 +02:00`).
  const zoned = String.raw`regexp_replace(${text}, '\s+([+-]\d|[zZ]\s*$)', '\1')`;
  return `CASE WHEN ${number} IS NOT NULL THEN ${epochSql(number)}
    WHEN regexp_full_match(${text}, '${DATE_TIME}\\s*') THEN TRY_CAST(${text} AS TIMESTAMP)
    WHEN regexp_matches(${text}, '^${DATE_TIME}') THEN timezone('UTC', TRY_CAST(${zoned} AS TIMESTAMPTZ))
    END`;
}

/**
 * Epoch number → TIMESTAMP. The unit (s, ms, µs or ns) is read from each
 * value's magnitude: every threshold is year 5138 in the smaller unit and
 * 1973 in the larger. Mixpanel alone exports s or ms depending on `time_in_ms`.
 */
function epochSql(value: string): string {
  return `CASE WHEN abs(${value}) < 1e11 THEN make_timestamp(TRY_CAST(${value} * 1e6 AS BIGINT))
    WHEN abs(${value}) < 1e14 THEN make_timestamp(TRY_CAST(${value} * 1e3 AS BIGINT))
    WHEN abs(${value}) < 1e17 THEN make_timestamp(TRY_CAST(${value} AS BIGINT))
    ELSE make_timestamp(TRY_CAST(${value} / 1e3 AS BIGINT)) END`;
}

function internalSql(key: string, internal: Layout["internal"]): string {
  const tests = [
    ...(internal.names.length ? [`${key} IN (${internal.names.map(literal).join(", ")})`] : []),
    ...internal.prefixes.map((prefix) => `starts_with(${key}, ${literal(prefix)})`),
  ];
  return tests.length ? tests.join(" OR ") : "false";
}
