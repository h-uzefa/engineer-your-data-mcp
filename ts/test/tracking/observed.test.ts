import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DataEngine, UserError, Workspace } from "../../src/index.js";
import {
  MAX_EVENTS_PER_SOURCE,
  MAX_PROPERTIES_PER_EVENT,
  MAX_PROPERTIES_PER_SOURCE,
  loadObserved,
  loadObservedWithWarnings,
} from "../../src/tracking/observed/index.js";
import type { ObservedEvent, ObservedSource } from "../../src/tracking/types.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/observed/", import.meta.url));

let outer: string;
let dir: string;
let engine: DataEngine;

/**
 * Workspace layout: the plain-text fixtures under `fixtures/`, plus the
 * files as vendors deliver them under `exports/`: Amplitude's gzipped
 * hourly files and a Segment S3 log named `<timestamp>.<id>.gz`.
 */
beforeAll(async () => {
  outer = await mkdtemp(path.join(os.tmpdir(), "eyd-observed-"));
  dir = path.join(outer, "workspace");
  await cp(FIXTURES, path.join(dir, "fixtures"), { recursive: true });
  await gzip("fixtures/amplitude/2024-01-01_10.jsonl", "exports/amplitude/123456_2024-01-01_10#0.json.gz");
  await gzip("fixtures/amplitude/2024-01-01_11.jsonl", "exports/amplitude/123456_2024-01-01_11#0.json.gz");
  await gzip("fixtures/segment.ndjson", "exports/segment/1709251200000.6f1c2b.gz");
  await writeFile(path.join(dir, "exports/empty.jsonl"), "");
  await writeFile(path.join(outer, "outside.jsonl"), '{"event":"secret","properties":{}}\n');
  engine = await DataEngine.create(await Workspace.open(dir));
}, 60_000);

afterAll(async () => {
  await engine?.close();
  await rm(outer, { recursive: true, force: true });
});

async function gzip(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(path.join(dir, to)), { recursive: true });
  await writeFile(path.join(dir, to), gzipSync(await readFile(path.join(dir, from))));
}

const load = (...sources: ObservedSource[]) => loadObservedWithWarnings(engine, sources);
const find = (events: ObservedEvent[], name: string) => events.find((e) => e.name === name);

describe("vendor exports", () => {
  it("mixpanel: drops vendor properties and identity calls, reads times in s and ms", async () => {
    const { events, warnings } = await load({ destination: "mixpanel", format: "mixpanel", source: "fixtures/mixpanel.jsonl" });

    expect(events.map((e) => e.name)).toEqual(["Checkout Started", "Signed Up"]);
    expect(find(events, "Signed Up")).toEqual({
      name: "Signed Up",
      destination: "mixpanel",
      count: 3,
      firstSeen: "2024-01-01T10:00:00.000Z",
      lastSeen: "2024-01-03T10:00:00.123Z",
      properties: [
        { name: "plan", types: { string: 2, number: 1 }, missingRate: 0 },
        { name: "referrer", types: { string: 1, null: 1 }, missingRate: 2 / 3 },
        { name: "trial", types: { boolean: 3 }, missingRate: 0 },
      ],
    });
    expect(find(events, "Checkout Started")).toMatchObject({
      count: 2,
      firstSeen: "2024-01-04T10:00:00.000Z",
      lastSeen: "2024-01-04T10:00:00.000Z",
      properties: [
        { name: "cart", types: { object: 2 }, missingRate: 0 },
        { name: "coupon", types: { string: 1 }, missingRate: 0.5 },
        { name: "items", types: { array: 2 }, missingRate: 0 },
      ],
    });
    expect(warnings).toEqual([
      "'fixtures/mixpanel.jsonl' (mixpanel): 1 record has no event name in 'event' and was skipped.",
      "'fixtures/mixpanel.jsonl' (mixpanel): 1 event has a missing or unreadable timestamp in 'properties.time'; first/last seen ignore it.",
    ]);
  });

  it("amplitude: reads gzipped files matched by a glob, event_properties only", async () => {
    const { events, warnings } = await load({ destination: "amplitude", format: "amplitude", source: "exports/amplitude/*.json.gz" });

    expect(warnings).toEqual([]);
    expect(events).toEqual([
      {
        name: "Song Played",
        destination: "amplitude",
        count: 3,
        // event_time has no offset and is UTC, whatever the machine's time zone.
        firstSeen: "2024-01-01T10:15:00.250Z",
        lastSeen: "2024-01-01T11:50:00.000Z",
        properties: [
          { name: "genre", types: { string: 2 }, missingRate: 1 / 3 },
          { name: "shuffle", types: { boolean: 1 }, missingRate: 2 / 3 },
          { name: "song_id", types: { number: 2, string: 1 }, missingRate: 0 },
        ],
      },
      // Autocapture events are real events; only their "[Amplitude] ..." properties are vendor noise.
      { name: "[Amplitude] Page Viewed", destination: "amplitude", count: 1, firstSeen: "2024-01-01T10:20:00.000Z", lastSeen: "2024-01-01T10:20:00.000Z", properties: [] },
    ]);
  });

  it("posthog: JSON lines, CSV and Parquet exports give the same result", async () => {
    // Parquet batch exports store properties as a JSON string and timestamps as TIMESTAMPTZ.
    await engine.exec(`
      COPY (
        SELECT event, CAST(timestamp AS TIMESTAMPTZ) AS timestamp, CAST(properties AS VARCHAR) AS properties
        FROM read_json('${path.join(dir, "fixtures/posthog.jsonl")}', columns = {event: 'VARCHAR', timestamp: 'VARCHAR', properties: 'JSON'})
      ) TO '${path.join(dir, "exports/posthog.parquet.zst")}' (FORMAT parquet, COMPRESSION zstd)`);

    const expected: ObservedEvent[] = [
      { name: "$pageview", destination: "posthog", count: 1, firstSeen: "2024-02-01T08:00:00.000Z", lastSeen: "2024-02-01T08:00:00.000Z", properties: [] },
      {
        name: "project created",
        destination: "posthog",
        count: 2,
        firstSeen: "2024-02-01T09:00:00.000Z",
        lastSeen: "2024-02-01T10:30:00.000Z",
        properties: [
          { name: "members", types: { number: 1, string: 1 }, missingRate: 0 },
          { name: "template", types: { string: 1, null: 1 }, missingRate: 0.5 },
        ],
      },
    ];
    for (const source of ["fixtures/posthog.jsonl", "fixtures/posthog.csv", "exports/posthog.parquet.zst"]) {
      const { events, warnings } = await load({ destination: "posthog", format: "posthog", source });
      expect(events, source).toEqual(expected);
      expect(warnings, source).toEqual([]);
    }
  });

  it("segment: keeps only track calls, from S3 log files named without .json", async () => {
    const { events, warnings } = await load({ destination: "segment", format: "segment", source: "exports/segment/*.gz" });

    expect(warnings).toEqual([]);
    expect(events).toEqual([
      {
        name: "Order Completed",
        destination: "segment",
        count: 2,
        firstSeen: "2024-03-01T10:00:00.000Z",
        lastSeen: "2024-03-02T10:00:00.000Z",
        properties: [
          { name: "coupon", types: { null: 1 }, missingRate: 1 },
          { name: "order_id", types: { string: 2 }, missingRate: 0 },
          { name: "products", types: { array: 1 }, missingRate: 0.5 },
          { name: "revenue", types: { number: 1, string: 1 }, missingRate: 0 },
        ],
      },
    ]);
  });
});

describe("generic sources", () => {
  it("maps configured columns, with JSON-string properties and mixed timestamp formats", async () => {
    const { events, warnings } = await load({
      destination: "warehouse",
      format: "generic",
      source: "fixtures/generic.ndjson",
      columns: { event: "name", timestamp: "ts", properties: "props" },
    });

    // The record's other key is named, so a property kept in a column of its own isn't lost unnoticed.
    expect(warnings).toEqual([
      "'fixtures/generic.ndjson' (warehouse): columns.properties is 'props', so 1 other column is not read: 'user'. " +
        "To read every column besides 'name' and 'ts' as a property, leave columns.properties out.",
    ]);
    expect(events).toEqual([
      {
        name: "invite_sent",
        destination: "warehouse",
        count: 3,
        firstSeen: "2024-03-01T10:00:00.000Z",
        lastSeen: "2024-03-03T10:00:00.000Z",
        properties: [
          { name: "channel", types: { string: 2 }, missingRate: 1 / 3 },
          { name: "count", types: { number: 1 }, missingRate: 2 / 3 },
        ],
      },
    ]);
  });

  it("reads a session table; struct properties can't tell null from not sent, so null counts as missing", async () => {
    await engine.exec(`
      CREATE OR REPLACE TABLE app_events AS
      SELECT * FROM (VALUES
        ('report exported', TIMESTAMPTZ '2024-04-01 12:00:00+02', {'format': 'pdf', 'pages': NULL::INTEGER}),
        ('report exported', TIMESTAMPTZ '2024-04-02 12:00:00+02', {'format': NULL, 'pages': 3})
      ) AS t(action, happened_at, details)`);

    const { events } = await load({
      destination: "warehouse",
      format: "generic",
      source: "app_events",
      columns: { event: "action", timestamp: "happened_at", properties: "details" },
    });

    expect(events).toEqual([
      {
        name: "report exported",
        destination: "warehouse",
        count: 2,
        firstSeen: "2024-04-01T10:00:00.000Z",
        lastSeen: "2024-04-02T10:00:00.000Z",
        properties: [
          { name: "format", types: { string: 1 }, missingRate: 0.5 },
          { name: "pages", types: { number: 1 }, missingRate: 0.5 },
        ],
      },
    ]);
  });

  it("reads map properties and epoch-number timestamps from a table, and rejects other types", async () => {
    await engine.exec(`
      CREATE OR REPLACE TABLE map_events AS
      SELECT * FROM (VALUES
        ('search', 1704103200123::BIGINT, MAP {'query': 'shoes', 'filter': NULL}),
        ('search', 1704103260::BIGINT, MAP {'query': 'hats'})
      ) AS t(name, sent_at, props)`);
    const { events } = await load({
      destination: "warehouse",
      format: "generic",
      source: "map_events",
      columns: { event: "name", timestamp: "sent_at", properties: "props" },
    });
    expect(events).toEqual([
      {
        name: "search",
        destination: "warehouse",
        count: 2,
        firstSeen: "2024-01-01T10:00:00.123Z",
        lastSeen: "2024-01-01T10:01:00.000Z",
        properties: [
          { name: "filter", types: { null: 1 }, missingRate: 1 },
          { name: "query", types: { string: 2 }, missingRate: 0 },
        ],
      },
    ]);

    await expect(
      load({ destination: "warehouse", format: "generic", source: "map_events", columns: { event: "name", timestamp: "sent_at", properties: "sent_at" } }),
    ).rejects.toThrow(/The properties field 'sent_at' has type BIGINT; expected a JSON object/);
  });

  it("without columns.properties, reads every other key of a JSON record as a property, keeping its JSON type", async () => {
    const { events, warnings } = await load({
      destination: "warehouse",
      format: "generic",
      source: "fixtures/generic.ndjson",
      columns: { event: "name", timestamp: "ts" },
    });
    expect(warnings).toEqual([]);
    expect(events).toEqual([
      {
        name: "invite_sent",
        destination: "warehouse",
        count: 3,
        firstSeen: "2024-03-01T10:00:00.000Z",
        lastSeen: "2024-03-03T10:00:00.000Z",
        // A JSON null is sent as null, not missing; the name and time are not properties.
        properties: [
          { name: "props", types: { string: 2, null: 1 }, missingRate: 1 / 3 },
          { name: "user", types: { string: 3 }, missingRate: 0 },
        ],
      },
    ]);
  });

  it("without columns.properties, reads every other column of a warehouse CSV as a property, typed by its column", async () => {
    const { events, warnings } = await load({
      destination: "warehouse",
      format: "generic",
      source: "fixtures/warehouse.csv",
      columns: { event: "event", timestamp: "ts" },
    });
    expect(warnings).toEqual([]);
    expect(events).toEqual([
      {
        name: "Order Placed",
        destination: "warehouse",
        count: 3,
        firstSeen: "2024-05-01T10:00:00.000Z",
        lastSeen: "2024-05-02T09:30:00.000Z",
        properties: [
          { name: "amount", types: { number: 3 }, missingRate: 0 },
          // An empty cell is a property not sent.
          { name: "plan", types: { string: 2 }, missingRate: 1 / 3 },
          { name: "source", types: { string: 3 }, missingRate: 0 },
        ],
      },
      {
        name: "Plan Changed",
        destination: "warehouse",
        count: 1,
        firstSeen: "2024-05-03T08:00:00.000Z",
        lastSeen: "2024-05-03T08:00:00.000Z",
        properties: [{ name: "plan", types: { string: 1 }, missingRate: 0 }],
      },
    ]);
  });

  it("types a CSV column as a whole, so text that sometimes looks like a number is not reported as drift", async () => {
    await writeFile(
      path.join(dir, "exports/typed.csv"),
      [
        "event,ts,zip,coupon,amount,trial,meta,version",
        'Order Placed,2024-05-01T10:00:00Z,02134,SAVE10,12.5,true,"{""a"": 1}",1.2.0',
        'Order Placed,2024-05-02T10:00:00Z,10001,2024,N/A,false,"[1, 2]",2',
        "Order Placed,2024-05-03T10:00:00Z,94105,,,,,3",
        "",
      ].join("\n"),
    );
    const { events, warnings } = await load({
      destination: "warehouse",
      format: "generic",
      source: "exports/typed.csv",
      columns: { event: "event", timestamp: "ts" },
    });
    expect(warnings).toEqual([]);
    expect(events).toMatchObject([
      {
        name: "Order Placed",
        count: 3,
        properties: [
          // A column with any text that isn't a JSON value is text, as a warehouse column of text would be.
          { name: "amount", types: { string: 2 }, missingRate: 1 / 3 },
          { name: "coupon", types: { string: 2 }, missingRate: 1 / 3 },
          // Every value in it is JSON, so each keeps its JSON type.
          { name: "meta", types: { object: 1, array: 1 }, missingRate: 1 / 3 },
          { name: "trial", types: { boolean: 2 }, missingRate: 1 / 3 },
          { name: "version", types: { string: 3 }, missingRate: 0 },
          { name: "zip", types: { string: 3 }, missingRate: 0 },
        ],
      },
    ]);
  });

  it("without columns.properties, types the other columns of a table or Parquet file by their DuckDB types", async () => {
    await engine.exec(`
      CREATE OR REPLACE TABLE orders AS
      SELECT * FROM (VALUES
        ('Order Placed', TIMESTAMP '2024-05-01 10:00:00', 'pro', '02134', 12.50::DECIMAL(10, 2), 3, true, {'coupon': 'X'}, ['a', 'b'], DATE '2024-05-01'),
        ('Order Placed', TIMESTAMP '2024-05-02 10:00:00', NULL, '10001', 0.00::DECIMAL(10, 2), NULL, false, NULL, [], DATE '2024-05-02')
      ) AS t(event, ts, plan, zip, amount, seats, trial, meta, tags, day)`);
    await engine.exec(`COPY orders TO '${path.join(dir, "exports/orders.parquet")}' (FORMAT parquet)`);
    const expected = [
      { name: "amount", types: { number: 2 }, missingRate: 0 },
      { name: "day", types: { string: 2 }, missingRate: 0 },
      { name: "meta", types: { object: 1 }, missingRate: 0.5 },
      { name: "plan", types: { string: 1 }, missingRate: 0.5 },
      { name: "seats", types: { number: 1 }, missingRate: 0.5 },
      { name: "tags", types: { array: 2 }, missingRate: 0 },
      { name: "trial", types: { boolean: 2 }, missingRate: 0 },
      // Text in a text column stays a string, digits or not.
      { name: "zip", types: { string: 2 }, missingRate: 0 },
    ];
    for (const source of ["orders", "exports/orders.parquet"]) {
      const { events, warnings } = await load({ destination: "warehouse", format: "generic", source, columns: { event: "event", timestamp: "ts" } });
      expect(warnings, source).toEqual([]);
      expect(events, source).toMatchObject([{ name: "Order Placed", count: 2, properties: expected }]);
    }

    await engine.exec("CREATE OR REPLACE TABLE bare AS SELECT 'Order Placed' AS event, TIMESTAMP '2024-05-01 10:00:00' AS ts");
    const bare = await load({ destination: "warehouse", format: "generic", source: "bare", columns: { event: "event", timestamp: "ts" } });
    expect(bare.events).toMatchObject([{ name: "Order Placed", count: 1, properties: [] }]);
    expect(bare.warnings).toEqual(["'bare' (warehouse): has no columns besides 'event' and 'ts', so no properties are reported."]);
  });

  it("with columns.properties, names the other columns it doesn't read", async () => {
    await writeFile(
      path.join(dir, "exports/with-props.csv"),
      ['event,ts,props,user_id,app_version', 'Order Placed,2024-05-01T10:00:00Z,"{""plan"": ""pro""}",u1,1.2.0', ""].join("\n"),
    );
    const { events, warnings } = await load({
      destination: "warehouse",
      format: "generic",
      source: "exports/with-props.csv",
      columns: { event: "event", timestamp: "ts", properties: "props" },
    });
    expect(events).toMatchObject([{ name: "Order Placed", properties: [{ name: "plan", types: { string: 1 } }] }]);
    expect(warnings).toEqual([
      "'exports/with-props.csv' (warehouse): columns.properties is 'props', so 2 other columns are not read: 'user_id', 'app_version'. " +
        "To read every column besides 'event' and 'ts' as a property, leave columns.properties out.",
    ]);

    // JSON records are not all read for this: the keys of the first 1,000 are listed, and the warning says so.
    const lines = Array.from({ length: 1001 }, (_, i) => JSON.stringify({ e: "x", t: i, p: {}, ...(i === 1000 ? { late: 1 } : { early: 1 }) }));
    await writeFile(path.join(dir, "exports/many.jsonl"), `${lines.join("\n")}\n`);
    const many = await load({ destination: "warehouse", format: "generic", source: "exports/many.jsonl", columns: { event: "e", timestamp: "t", properties: "p" } });
    expect(many.warnings).toContain(
      "'exports/many.jsonl' (warehouse): columns.properties is 'p', so 1 other column is not read (seen in the first 1,000 records): 'early'. " +
        "To read every column besides 'e' and 't' as a property, leave columns.properties out.",
    );

    // Vendor layouts read their own fields; other top-level fields are not properties and are not listed.
    expect((await load({ destination: "posthog", format: "posthog", source: "fixtures/posthog.csv" })).warnings.join("\n")).not.toContain("not read");
  });
});

describe("timestamps", () => {
  it("applies named time zones and offsets written after a space, instead of dropping them", async () => {
    const stamps: Record<string, string> = {
      NewYork: "2024-01-01 10:00:00 America/New_York",
      Abbreviation: "2024-01-01 10:00:00 CET",
      SpacedOffset: "2024-01-01 10:00:00 +02:00",
      SpacedZulu: "2024-01-01 10:00:00 Z",
      Naive: "2024-01-01 10:00:00",
      BeforeChrist: "2024-01-01 10:00:00 BC",
    };
    await writeFile(
      path.join(dir, "exports/zones.ndjson"),
      Object.entries(stamps)
        .map(([event, timestamp]) => JSON.stringify({ type: "track", event, timestamp, properties: {} }))
        .join("\n"),
    );

    const { events, warnings } = await load({ destination: "segment", format: "segment", source: "exports/zones.ndjson" });

    expect(Object.fromEntries(events.map((e) => [e.name, e.firstSeen]))).toEqual({
      NewYork: "2024-01-01T15:00:00.000Z",
      Abbreviation: "2024-01-01T09:00:00.000Z",
      SpacedOffset: "2024-01-01T08:00:00.000Z",
      SpacedZulu: "2024-01-01T10:00:00.000Z",
      Naive: "2024-01-01T10:00:00.000Z",
      // Not a time zone: reported as unreadable rather than read as year 2024, and left out.
      BeforeChrist: undefined,
    });
    expect(events.find((e) => e.name === "BeforeChrist")).not.toHaveProperty("lastSeen");
    expect(warnings).toEqual([
      "'exports/zones.ndjson' (segment): 1 event has a missing or unreadable timestamp in 'timestamp'; first/last seen ignore it.",
    ]);
  });
});

describe("combining and capping", () => {
  it("merges sources of the same destination into one entry per event", async () => {
    const separate = await load(
      { destination: "amplitude", format: "amplitude", source: "exports/amplitude/123456_2024-01-01_10#0.json.gz" },
      { destination: "amplitude", format: "amplitude", source: "exports/amplitude/123456_2024-01-01_11#0.json.gz" },
    );
    const globbed = await load({ destination: "amplitude", format: "amplitude", source: "exports/amplitude/*.json.gz" });
    expect(separate.events).toEqual(globbed.events);

    const both = await load(
      { destination: "segment", format: "segment", source: "fixtures/segment.ndjson" },
      { destination: "mixpanel", format: "mixpanel", source: "fixtures/mixpanel.jsonl" },
    );
    expect(both.events.map((e) => `${e.destination}/${e.name}`)).toEqual([
      "mixpanel/Checkout Started",
      "mixpanel/Signed Up",
      "segment/Order Completed",
    ]);
  });

  it("reports the property cap instead of truncating silently", async () => {
    const total = MAX_PROPERTIES_PER_EVENT + 10;
    const wide = Object.fromEntries(Array.from({ length: total }, (_, i) => [`p${String(i).padStart(3, "0")}`, i]));
    const narrow = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${String(total - 1 - i).padStart(3, "0")}`, i]));
    await writeFile(
      path.join(dir, "exports/wide.jsonl"),
      [wide, narrow].map((p, i) => JSON.stringify({ event: "Wide", properties: { time: 1704103200 + i, ...p } })).join("\n"),
    );

    const { events, warnings } = await load({ destination: "mixpanel", format: "mixpanel", source: "exports/wide.jsonl" });

    const properties = events[0]!.properties;
    expect(properties).toHaveLength(MAX_PROPERTIES_PER_EVENT);
    // The ten properties both events send are the most frequent, so they survive the cap.
    expect(properties.filter((p) => p.missingRate === 0)).toHaveLength(10);
    expect(properties.at(-1)!.name).toBe(`p${total - 1}`);
    expect(warnings).toEqual([
      `1 event has more distinct properties than are reported (at most ${MAX_PROPERTIES_PER_EVENT} per event and ` +
        `${MAX_PROPERTIES_PER_SOURCE.toLocaleString("en")} per source); only the most frequent are kept: ` +
        `'Wide' (mixpanel, ${MAX_PROPERTIES_PER_EVENT} of ${total}). This usually means ids or values are embedded in event or property names.`,
    ]);
  });

  it("bounds the properties reported per source, sharing them out so every event keeps its most frequent", async () => {
    // Many generated event names that each carry many properties: the per-event cap alone would let
    // MAX_EVENTS_PER_SOURCE x MAX_PROPERTIES_PER_EVENT rows (5 million) reach JavaScript.
    const names = 1_000;
    const perEvent = MAX_PROPERTIES_PER_SOURCE / names + 50;
    const props = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${String(i).padStart(3, "0")}`, i]));
    const lines: string[] = [];
    for (let i = 0; i < names; i++) {
      const event = `Viewed /item/${String(i).padStart(4, "0")}`;
      // The ten properties sent twice are each event's most frequent.
      lines.push(JSON.stringify({ event, properties: { time: 1704103200, ...props(perEvent) } }));
      lines.push(JSON.stringify({ event, properties: { time: 1704103200, ...props(10) } }));
    }
    await writeFile(path.join(dir, "exports/generated.jsonl"), lines.join("\n"));

    const { events, warnings } = await load({ destination: "mixpanel", format: "mixpanel", source: "exports/generated.jsonl" });

    expect(events).toHaveLength(names);
    expect(events.reduce((n, e) => n + e.properties.length, 0)).toBe(MAX_PROPERTIES_PER_SOURCE);
    for (const event of events) {
      expect(event.properties).toHaveLength(MAX_PROPERTIES_PER_SOURCE / names);
      expect(event.properties.filter((p) => p.missingRate === 0)).toHaveLength(10);
    }
    expect(warnings).toEqual([
      `${names} events have more distinct properties than are reported (at most ${MAX_PROPERTIES_PER_EVENT} per event and ` +
        `${MAX_PROPERTIES_PER_SOURCE.toLocaleString("en")} per source); only the most frequent are kept: ` +
        `'Viewed /item/0000' (mixpanel, 200 of ${perEvent}), 'Viewed /item/0001' (mixpanel, 200 of ${perEvent}), ` +
        `'Viewed /item/0002' (mixpanel, 200 of ${perEvent}), 'Viewed /item/0003' (mixpanel, 200 of ${perEvent}), ` +
        `'Viewed /item/0004' (mixpanel, 200 of ${perEvent}) and ${names - 5} more. This usually means ids or values are embedded in event or property names.`,
    ]);
  }, 60_000);

  it("reports the event cap, keeping the most frequent names", async () => {
    const extra = 11;
    const lines = Array.from({ length: MAX_EVENTS_PER_SOURCE + extra - 1 }, (_, i) => ({ type: "track", event: `Viewed /item/${i}` }));
    lines.push({ type: "track", event: "Kept" }, { type: "track", event: "Kept" });
    await writeFile(path.join(dir, "exports/names.ndjson"), lines.map((l) => JSON.stringify(l)).join("\n"));

    const { events, warnings } = await load({ destination: "segment", format: "segment", source: "exports/names.ndjson" });

    expect(events).toHaveLength(MAX_EVENTS_PER_SOURCE);
    expect(find(events, "Kept")?.count).toBe(2);
    expect(warnings).toContain(
      `'exports/names.ndjson' (segment): ${MAX_EVENTS_PER_SOURCE + extra} distinct event names; only the ${MAX_EVENTS_PER_SOURCE} most frequent are reported ` +
        `(${extra} records omitted). This usually means ids or values are embedded in event names.`,
    );
  });
});

describe("errors and warnings", () => {
  it("errors clearly when a glob matches no files", async () => {
    await expect(load({ destination: "amplitude", format: "amplitude", source: "exports/amplitude/*.parquet" })).rejects.toThrow(
      new UserError("'exports/amplitude/*.parquet' (amplitude): No files match 'exports/amplitude/*.parquet' in the workspace."),
    );
    await expect(load({ destination: "amplitude", format: "amplitude", source: "missing/**/*.json.gz" })).rejects.toThrow(/No files match/);
  });

  it("names a missing file or table", async () => {
    await expect(load({ destination: "mixpanel", format: "mixpanel", source: "exports/nope.jsonl" })).rejects.toThrow(/File not found: exports\/nope.jsonl/);
    await expect(load({ destination: "mixpanel", format: "mixpanel", source: "nope" })).rejects.toThrow(
      /'nope' is neither a session table nor a file in the workspace/,
    );
  });

  it("warns, without failing, on an export with no events", async () => {
    const empty = await load({ destination: "mixpanel", format: "mixpanel", source: "exports/empty.jsonl" });
    expect(empty).toEqual({ events: [], warnings: ["'exports/empty.jsonl' (mixpanel): contains no records."] });

    await writeFile(path.join(dir, "exports/identify-only.ndjson"), '{"type":"identify","userId":"u1"}\n{"type":"page","name":"Home"}\n');
    const noTracks = await load({ destination: "segment", format: "segment", source: "exports/identify-only.ndjson" });
    expect(noTracks.events).toEqual([]);
    expect(noTracks.warnings).toEqual([
      "'exports/identify-only.ndjson' (segment): no track events in 2 records (skipped: records where type is not 'track').",
    ]);
  });

  it("rejects a format that doesn't match the export", async () => {
    await expect(load({ destination: "amplitude", format: "amplitude", source: "fixtures/posthog.jsonl" })).rejects.toThrow(
      /No record has an event name in 'event_type' \(4 read\)\. Check that format 'amplitude' matches the export/,
    );
    await expect(
      load({ destination: "x", format: "generic", source: "fixtures/posthog.csv", columns: { event: "event", timestamp: "time" } }),
    ).rejects.toThrow(/Unknown column\(s\): time\. Available: event, timestamp, distinct_id, properties/);
  });

  it("says to unzip a zip archive instead of reading it as JSON", async () => {
    await writeFile(path.join(dir, "exports/amplitude-export.zip"), Buffer.from("PK\x03\x04"));
    await expect(load({ destination: "amplitude", format: "amplitude", source: "exports/amplitude-export.zip" })).rejects.toThrow(
      new UserError(
        "'exports/amplitude-export.zip' (amplitude): 'exports/amplitude-export.zip' is a zip archive. Unzip it and point the source at the files inside, e.g. 'export/*.json.gz'.",
      ),
    );
  });

  it("warns when no event has a value in the properties field", async () => {
    const { events, warnings } = await load({
      destination: "warehouse",
      format: "generic",
      source: "fixtures/generic.ndjson",
      columns: { event: "name", timestamp: "ts", properties: "properties" },
    });
    expect(events).toMatchObject([{ name: "invite_sent", count: 3, properties: [] }]);
    expect(warnings).toEqual([
      "'fixtures/generic.ndjson' (warehouse): columns.properties is 'properties', so 2 other columns are not read: 'props', 'user'. " +
        "To read every column besides 'name' and 'ts' as a property, leave columns.properties out.",
      "'fixtures/generic.ndjson' (warehouse): no event has a value in 'properties', so no properties are reported. Check that the field name and format match the export.",
    ]);
  });

  it("warns about properties that aren't a JSON object", async () => {
    await writeFile(
      path.join(dir, "exports/odd.jsonl"),
      ['{"event":"A","properties":{"time":1704103200,"x":1}}', '{"event":"A","properties":[1,2]}', '{"event":"A","properties":null}'].join("\n"),
    );
    const { events, warnings } = await load({ destination: "mixpanel", format: "mixpanel", source: "exports/odd.jsonl" });
    expect(events[0]).toMatchObject({ count: 3, properties: [{ name: "x", types: { number: 1 }, missingRate: 2 / 3 }] });
    expect(warnings).toContain(
      "'exports/odd.jsonl' (mixpanel): 1 event has 'properties' that is not a JSON object (or repeats a key); counted as having no properties.",
    );
  });

  it("reports malformed JSON with the source and file", async () => {
    await writeFile(path.join(dir, "exports/broken.jsonl"), '{"event":"A","properties":{}}\n{"event":"B","prop\n');
    await expect(load({ destination: "mixpanel", format: "mixpanel", source: "exports/broken.jsonl" })).rejects.toThrow(
      /^'exports\/broken\.jsonl' \(mixpanel\): .*broken\.jsonl/s,
    );
  });

  it("never reads outside the workspace, even through a symlink", async () => {
    await expect(load({ destination: "mixpanel", format: "mixpanel", source: "../outside.jsonl" })).rejects.toThrow(/outside the workspace/);
    await expect(load({ destination: "mixpanel", format: "mixpanel", source: "../*.jsonl" })).rejects.toThrow(/outside the workspace/);

    await mkdir(path.join(dir, "linked"));
    await symlink(path.join(outer, "outside.jsonl"), path.join(dir, "linked/events.jsonl"));
    await expect(load({ destination: "mixpanel", format: "mixpanel", source: "linked/*.jsonl" })).rejects.toThrow(/outside the workspace/);
  });

  it("reads matched files once each, even when their paths contain glob characters", async () => {
    // Unescaped, DuckDB would expand 'events[1].jsonl' to 'events1.jsonl' and read that file twice.
    await mkdir(path.join(dir, "exports/brackets"));
    await writeFile(path.join(dir, "exports/brackets/events[1].jsonl"), '{"event":"Bracketed","properties":{"time":1704103200}}\n');
    await writeFile(path.join(dir, "exports/brackets/events1.jsonl"), '{"event":"Plain","properties":{"time":1704103200}}\n');
    const { events } = await load({ destination: "mixpanel", format: "mixpanel", source: "exports/brackets/*.jsonl" });
    expect(events.map((e) => [e.name, e.count])).toEqual([
      ["Bracketed", 1],
      ["Plain", 1],
    ]);

  });

  it("skips hidden files such as .DS_Store, as shell globs do", async () => {
    await mkdir(path.join(dir, "exports/logs/.cache"), { recursive: true });
    await cp(path.join(dir, "exports/segment/1709251200000.6f1c2b.gz"), path.join(dir, "exports/logs/1709251200000.6f1c2b.gz"));
    await writeFile(path.join(dir, "exports/logs/.DS_Store"), Buffer.from([0, 0, 0, 1, 66, 117, 100, 49]));
    await writeFile(path.join(dir, "exports/logs/.cache/state.gz"), "not an export");

    for (const source of ["exports/logs/*", "exports/logs/**"]) {
      const { events } = await load({ destination: "segment", format: "segment", source });
      expect(events.map((e) => [e.name, e.count]), source).toEqual([["Order Completed", 2]]);
    }
    // Asking for hidden files by name still reads them.
    await expect(load({ destination: "segment", format: "segment", source: "exports/logs/.DS_*" })).rejects.toThrow(/\.DS_Store/);
  });

  it("validates sources at the boundary", async () => {
    const invalid = (source: unknown) => loadObservedWithWarnings(engine, [source as ObservedSource]);
    await expect(invalid({ destination: "x", format: "generic", source: "a.jsonl" })).rejects.toThrow(
      /observed\[0\]\.columns: `columns` is required for format 'generic'/,
    );
    await expect(
      invalid({ destination: "x", format: "mixpanel", source: "a.jsonl", columns: { event: "e", timestamp: "t" } }),
    ).rejects.toThrow(/not allowed for the vendor formats/);
    await expect(invalid({ destination: "x", format: "heap", source: "a.jsonl" })).rejects.toThrow(/observed\[0\]\.format/);
    await expect(invalid({ destination: " ", format: "mixpanel", source: "a.jsonl" })).rejects.toThrow(/observed\[0\]\.destination/);
    await expect(invalid({ destination: "x", format: "mixpanel", source: "a.jsonl", extra: 1 })).rejects.toThrow(UserError);
  });
});

describe("loadObserved", () => {
  it("returns the events and logs the warnings", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const events = await loadObserved(engine, [{ destination: "mixpanel", format: "mixpanel", source: "fixtures/mixpanel.jsonl" }]);
      expect(events.map((e) => e.name)).toEqual(["Checkout Started", "Signed Up"]);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("observed events: 'fixtures/mixpanel.jsonl' (mixpanel): 1 record has no event name"));
    } finally {
      stderr.mockRestore();
    }
  });
});
