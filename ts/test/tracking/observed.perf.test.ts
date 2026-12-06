import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterAll, describe, expect, it } from "vitest";
import { DataEngine, Workspace } from "../../src/index.js";
import { loadObservedWithWarnings } from "../../src/tracking/observed/index.js";

/**
 * Opt-in benchmark: OBSERVED_BENCH=1 npx vitest run test/tracking/observed.perf.test.ts
 * Generates a 1,000,000-event Mixpanel export (~330 MB) in a temp workspace.
 */
const EVENTS = 1_000_000;

describe.runIf(process.env.OBSERVED_BENCH)("loadObserved on a large export", () => {
  let outer: string | undefined;
  afterAll(async () => {
    if (outer) await rm(outer, { recursive: true, force: true });
  });

  it(`aggregates ${EVENTS.toLocaleString("en")} events well under 30 s`, async () => {
    outer = await mkdtemp(path.join(os.tmpdir(), "eyd-observed-bench-"));
    const file = path.join(outer, "mixpanel.ndjson");
    await pipeline(Readable.from(mixpanelLines(EVENTS)), createWriteStream(file));
    const engine = await DataEngine.create(await Workspace.open(outer));
    try {
      const started = performance.now();
      const { events } = await loadObservedWithWarnings(engine, [{ destination: "mixpanel", format: "mixpanel", source: "mixpanel.ndjson" }]);
      const seconds = (performance.now() - started) / 1000;
      const megabytes = (await stat(file)).size / 1e6;
      console.log(`loadObserved: ${EVENTS} events (${megabytes.toFixed(0)} MB) in ${seconds.toFixed(2)} s`);

      expect(events.reduce((n, e) => n + e.count, 0)).toBe(EVENTS);
      expect(events).toHaveLength(40);
      expect(seconds).toBeLessThan(30);
    } finally {
      await engine.close();
    }
  }, 300_000);
});

/** Deterministic Mixpanel-style lines: vendor defaults, mixed types, missing and null values, s and ms times. */
function* mixpanelLines(count: number): Generator<string> {
  let seed = 1;
  const random = () => {
    // mulberry32
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const start = 1_700_000_000;
  for (let i = 0; i < count; i++) {
    const time = start + i * 3;
    const properties: Record<string, unknown> = {
      time: i % 2 ? time : time * 1000 + 123,
      distinct_id: `user-${Math.floor(random() * 50_000)}`,
      $insert_id: `ins-${i}`,
      $browser: ["Chrome", "Firefox", "Safari"][i % 3],
      $current_url: `https://app.example.test/p/${i % 997}`,
      mp_lib: "web",
      plan: random() < 0.95 ? "pro" : 3,
      amount: random() < 0.5 ? random() * 100 : null,
      is_trial: random() < 0.5,
      items: [1, 2],
      source: { page: "home" },
    };
    if (random() < 0.3) delete properties.plan;
    yield `${JSON.stringify({ event: `Event ${Math.floor(random() * 40)}`, properties })}\n`;
  }
}
