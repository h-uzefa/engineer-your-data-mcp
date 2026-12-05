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

    expect(warnings).toEqual([]);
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

  it("works without a properties column", async () => {
    const { events } = await load({
      destination: "warehouse",
      format: "generic",
      source: "fixtures/generic.ndjson",
      columns: { event: "name", timestamp: "ts" },
    });
    expect(events).toMatchObject([{ name: "invite_sent", count: 3, properties: [] }]);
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
      `1 event has more than ${MAX_PROPERTIES_PER_EVENT} distinct properties; only the ${MAX_PROPERTIES_PER_EVENT} most frequent are reported: ` +
        `'Wide' (mixpanel, ${total}). This usually means ids or values are embedded in property names.`,
    ]);
  });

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
