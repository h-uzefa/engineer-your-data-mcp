import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractCalls, extractCallsWithDiagnostics, type ExtractResult } from "../../src/tracking/extract/index.js";
import { extractScripts, globToRegExp, isTestPath } from "../../src/tracking/extract/files.js";
import type { AuditConfig, TrackingCall } from "../../src/tracking/types.js";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "extract");

interface Workspace {
  root: string;
  sdk: string;
  app: string;
}

/**
 * Copy the source fixtures to a temp dir and add what git can't hold here:
 * JSON configs (ignored by the repo's .gitignore), symlinks, dependency and
 * build directories, oversized and minified files.
 */
async function makeWorkspace(): Promise<Workspace> {
  const root = await mkdtemp(path.join(os.tmpdir(), "eyd-extract-"));
  await cp(FIXTURES, root, { recursive: true });
  const sdk = path.join(root, "sdk-repo");
  const app = path.join(root, "app-repo");
  await writeFile(path.join(sdk, "package.json"), JSON.stringify({ name: "@acme/analytics", main: "dist/index.js" }));
  await writeFile(path.join(app, "package.json"), JSON.stringify({ name: "app", private: true }));
  await writeFile(
    path.join(app, "tsconfig.json"),
    `{\n  // comments and trailing commas, as tsconfig allows\n  "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"], }, },\n}\n`,
  );
  const sneaky = `import posthog from "posthog-js";\nposthog.capture("Must Not Appear");\n`;
  await mkdir(path.join(app, "node_modules", "dep"), { recursive: true });
  await writeFile(path.join(app, "node_modules", "dep", "index.js"), sneaky);
  await mkdir(path.join(app, "dist"), { recursive: true });
  await writeFile(path.join(app, "dist", "bundle.js"), sneaky);
  await writeFile(path.join(app, "src", "types.d.ts"), `declare function trackEvent(name: string): void;\n`);
  await writeFile(path.join(app, "src", "vendor.min.js"), sneaky);
  await writeFile(path.join(app, "src", "bundled.js"), `${sneaky.replace(/\n/g, ";")}${"var x=1;".repeat(1000)}`);
  await writeFile(path.join(app, "src", "huge.ts"), `${sneaky}${"// padding\n".repeat(100_000)}`);
  await writeFile(path.join(root, "outside.ts"), sneaky);
  await symlink(path.join(root, "outside.ts"), path.join(app, "src", "outside.ts"));
  await writeFile(path.join(app, "src", "panel.spec.tsx"), `import { telemetry } from "./telemetry";\ntelemetry.track("Spec Event");\n`);
  await mkdir(path.join(app, ".storybook"), { recursive: true });
  await writeFile(path.join(app, ".storybook", "preview.ts"), sneaky);
  return { root, sdk, app };
}

function config(ws: Workspace, overrides: Partial<AuditConfig> = {}): AuditConfig {
  return {
    repos: [
      { name: "sdk", path: ws.sdk },
      { name: "app", path: ws.app },
    ],
    wrappers: [],
    destinations: {},
    includeTests: false,
    ...overrides,
  };
}

/** 1-based line of the fixture line tagged `// #marker`. */
async function lineOf(file: string, marker: string): Promise<number> {
  const lines = (await readFile(path.join(FIXTURES, file), "utf8")).split("\n");
  const index = lines.findIndex((l) => l.includes(`// #${marker}`));
  if (index === -1) throw new Error(`marker #${marker} not found in ${file}`);
  return index + 1;
}

async function callAt(calls: TrackingCall[], file: string, marker: string): Promise<TrackingCall | undefined> {
  const [repoDir, ...rest] = file.split("/");
  const repo = repoDir === "sdk-repo" ? "sdk" : "app";
  const line = await lineOf(file, marker);
  return calls.find((c) => c.location.repo === repo && c.location.file === rest.join("/") && c.location.line === line);
}

let ws: Workspace;
let result: ExtractResult;
const at = async (file: string, marker: string): Promise<TrackingCall> => {
  const call = await callAt(result.calls, file, marker);
  if (!call) throw new Error(`no call extracted at ${file} #${marker}`);
  return call;
};

beforeAll(async () => {
  ws = await makeWorkspace();
  result = await extractCallsWithDiagnostics(config(ws));
});

afterAll(async () => {
  await rm(ws.root, { recursive: true, force: true });
});

describe("wrapper discovery", () => {
  it("finds wrappers across repos, transitively, with their argument positions and destinations", () => {
    const byName = new Map(result.diagnostics.wrappers.map((w) => [w.name, w]));
    expect(byName.get("trackEvent")).toMatchObject({
      location: { repo: "sdk", file: "src/client.ts" },
      event: { arg: 0 },
      properties: { arg: 1 },
      destinations: ["mixpanel", "segment"],
    });
    expect(byName.get("Tracker.track")).toMatchObject({ event: { arg: 0 }, via: ["Tracker.track", "trackEvent"] });
    expect(byName.get("telemetry.track")).toMatchObject({
      location: { repo: "app", file: "src/telemetry.ts" },
      event: { arg: 0, nameKeys: ["name"] },
      destinations: ["mixpanel", "segment"],
      via: ["telemetry.track", "trackEvent"],
    });
    expect(byName.get("logEvent")).toMatchObject({ event: { arg: 0, property: "type" }, properties: { arg: 0 } });
    expect(byName.get("send")?.via).toEqual(["send", "telemetry.track", "trackEvent"]);
  });

  it("reports calls through app wrappers with the chain down to the SDK", async () => {
    const call = await at("app-repo/src/checkout.ts", "reexport");
    expect(call.callee).toBe("telemetry.track");
    expect(call.via).toEqual(["telemetry.track", "trackEvent"]);
    expect(call.destinations).toEqual(["mixpanel", "segment"]);
  });

  it("matches method wrappers on instances and precisely imported generic names", async () => {
    expect((await at("app-repo/src/checkout.ts", "method")).event).toEqual({ kind: "literal", name: "Tracker Event" });
    expect((await at("app-repo/src/checkout.ts", "method")).via).toEqual(["Tracker.track", "trackEvent"]);
    expect((await at("app-repo/src/checkout.ts", "generic-import")).event).toEqual({ kind: "literal", name: "Sent Event" });
  });

  it("does not report the forwarding calls inside wrapper bodies", () => {
    const inWrappers = result.calls.filter((c) => c.location.file === "src/client.ts" || c.location.file === "src/telemetry.ts");
    expect(inWrappers).toEqual([]);
  });
});

describe("false-positive guard", () => {
  it("does not match generic method names without analytics evidence", async () => {
    for (const marker of ["queue", "socket", "progress", "cache", "local-analytics", "one-word"])
      expect(await callAt(result.calls, "app-repo/src/guard.ts", marker), marker).toBeUndefined();
  });

  it("explains the calls it refused by name", async () => {
    const refused = result.diagnostics.unresolvedWrappers.filter((u) => u.location?.file === "src/guard.ts").map((u) => u.location!.line);
    expect(refused).toContain(await lineOf("app-repo/src/guard.ts", "queue"));
    expect(refused).toContain(await lineOf("app-repo/src/guard.ts", "socket"));
    expect(refused).toContain(await lineOf("app-repo/src/guard.ts", "one-word"));
  });

  it("accepts a distinctive wrapper name with a name-like argument when the import can't be followed", async () => {
    const call = await at("app-repo/src/external.ts", "unresolvable-import");
    expect(call).toMatchObject({ event: { kind: "literal", name: "External Event" }, via: ["trackEvent"], destinations: ["mixpanel", "segment"] });
  });
});

describe("event names", () => {
  const named = async (marker: string) => (await at("app-repo/src/checkout.ts", marker)).event;

  it("resolves constants through re-exports, aliases and nested objects in another repo", async () => {
    expect(await named("reexport")).toEqual({
      kind: "reference",
      expression: "Events.SIGNED_UP",
      name: "Signed Up",
      definedAt: { repo: "sdk", file: "src/events.ts", line: 2, column: 14 },
    });
    expect(await named("nested")).toMatchObject({ kind: "reference", name: "Nested Opened" });
  });

  it("resolves enums, Object.freeze, namespace imports through tsconfig paths, default exports and local consts", async () => {
    expect(await named("enum")).toMatchObject({ kind: "reference", expression: "CO.Started", name: "Checkout Started" });
    expect(await named("namespace")).toMatchObject({ kind: "reference", expression: "C.PAGE_EVENTS.VIEWED", name: "Page Viewed" });
    expect(await named("default")).toMatchObject({ kind: "reference", name: "Logged Out" });
    expect(await named("const-template")).toMatchObject({ kind: "reference", name: "app:clicked" });
    expect(await named("local")).toMatchObject({ kind: "reference", expression: "local", name: "Local Constant" });
  });

  it("reads the name of an event-definition object when the wrapper does (`event.name`)", async () => {
    expect(await named("event-object")).toMatchObject({ kind: "reference", name: "User Invited" });
  });

  it("turns template literals into patterns", async () => {
    expect(await named("template")).toEqual({ kind: "template", expression: "`checkout:${step}:done`", pattern: "checkout:*:done" });
  });

  it("never guesses: variables are dynamic, unknown members stay unnamed references", async () => {
    expect(await named("dynamic")).toEqual({ kind: "dynamic", expression: "eventName" });
    expect(await named("unresolved")).toEqual({ kind: "reference", expression: "C.MISSING" });
  });

  it("reads names from an object argument, and the other keys as properties", async () => {
    const call = await at("app-repo/src/checkout.ts", "object-arg");
    expect(call.event).toEqual({ kind: "literal", name: "Checkout Completed" });
    expect(call.properties.filter((p) => !p.addedBy).map((p) => p.name)).toEqual(["total", "currency"]);
    expect(call.propertiesOpen).toBe(false);
  });
});

describe("properties", () => {
  it("records literal kinds and values; shorthand and expressions are unknown; spreads open the list", async () => {
    const call = await at("app-repo/src/checkout.ts", "reexport");
    expect(call.properties.filter((p) => !p.addedBy)).toEqual([
      { name: "plan", valueKind: "string", literal: "pro" },
      { name: "seats", valueKind: "number", literal: 3 },
      { name: "trial", valueKind: "boolean", literal: false },
      { name: "coupon", valueKind: "null", literal: null },
      { name: "total", valueKind: "number", literal: -1.5 },
      { name: "user", valueKind: "unknown" },
    ]);
    expect(call.propertiesOpen).toBe(true);
  });

  it("records structural kinds for arrays, objects and templates", async () => {
    const call = await at("app-repo/src/checkout.ts", "enum");
    expect(Object.fromEntries(call.properties.filter((p) => !p.addedBy).map((p) => [p.name, p.valueKind]))).toEqual({
      step: "number",
      id: "unknown",
      ok: "unknown",
      tags: "array",
      meta: "object",
      label: "string",
    });
    expect(call.propertiesOpen).toBe(false);
  });

  it("has no properties and a closed list when none are passed", async () => {
    const call = await at("app-repo/src/checkout.ts", "nested");
    expect(call.properties.filter((p) => !p.addedBy)).toEqual([]);
    expect(call.propertiesOpen).toBe(false);
  });

  it("adds the keys a wrapper adds itself, marked with the wrapper, through chains of wrappers", async () => {
    // The SDK repo's `trackEvent` sends `{ ...properties, sdk_version: "1.0.0" }`; the app calls it directly and through its own wrappers.
    const added = { name: "sdk_version", valueKind: "string", literal: "1.0.0", addedBy: "trackEvent" };
    for (const marker of ["nested", "object-arg", "reexport", "enum"]) {
      const call = await at("app-repo/src/checkout.ts", marker);
      expect(call.properties.filter((p) => p.addedBy)).toEqual([added]);
    }
  });
});

describe("SDK sinks", () => {
  const sink = (marker: string) => at("app-repo/src/sinks.ts", marker);

  it("recognises each vendor SDK by import or global", async () => {
    const cases: [string, string, string][] = [
      ["posthog", "PostHog Event", "posthog"],
      ["posthog-node", "Server Event", "posthog"],
      ["amplitude", "Amplitude Event", "amplitude"],
      ["rudderstack", "Rudder Event", "rudderstack"],
      ["mixpanel", "Mixpanel Event", "mixpanel"],
      ["heap", "Heap Event", "heap"],
      ["ga4", "purchase", "ga4"],
    ];
    for (const [marker, name, destination] of cases) {
      const call = await sink(marker);
      expect(call.event, marker).toEqual({ kind: "literal", name });
      expect(call.destinations, marker).toEqual([destination]);
      expect(call.via, marker).toEqual([]);
    }
  });

  it("reads posthog-node's object form and gtag's parameters", async () => {
    expect((await sink("posthog-node")).properties).toEqual([{ name: "b", valueKind: "number", literal: 2 }]);
    expect((await sink("ga4")).properties).toEqual([{ name: "value", valueKind: "number", literal: 9.99 }]);
    expect(await callAt(result.calls, "app-repo/src/sinks.ts", "ga4-config")).toBeUndefined();
  });
});

describe("files", () => {
  it("extracts Vue <script> blocks with the original line numbers", async () => {
    const call = await at("app-repo/src/components/Banner.vue", "vue");
    expect(call.event).toMatchObject({ kind: "reference", name: "Checkout Completed" });
    expect(call.location.column).toBe(3);
  });

  it("reports files that fail to parse and keeps going", () => {
    expect(result.diagnostics.failures).toEqual([expect.objectContaining({ repo: "app", file: "src/broken.ts" })]);
    expect(result.calls.some((c) => c.location.file === "src/broken.ts")).toBe(false);
  });

  it("skips dependencies, build output, hidden dirs, declarations, minified, oversized files and symlinks leaving the repo", () => {
    expect(result.calls.some((c) => c.event.kind === "literal" && c.event.name === "Must Not Appear")).toBe(false);
    const skipped = new Map(result.diagnostics.skipped.map((s) => [s.file, s.reason]));
    expect(skipped.get("src/huge.ts")).toBe("larger than 1 MB");
    expect(skipped.get("src/bundled.js")).toBe("minified");
    expect(skipped.get("src/outside.ts")).toBe("symlink leaves the repo");
  });

  it("excludes test call sites unless includeTests is set", async () => {
    expect(await callAt(result.calls, "app-repo/src/__tests__/helpers.ts", "test")).toBeUndefined();
    expect(result.calls.every((c) => !c.isTest)).toBe(true);
    const withTests = await extractCalls(config(ws, { includeTests: true }));
    const test = await callAt(withTests, "app-repo/src/__tests__/helpers.ts", "test");
    expect(test).toMatchObject({ isTest: true, event: { kind: "literal", name: "Test Only Event" } });
    expect(withTests.find((c) => c.location.file === "src/panel.spec.tsx")?.isTest).toBe(true);
  });

  it("honours include and exclude globs, still resolving constants from files outside them", async () => {
    const included = await extractCalls(config(ws, { repos: [{ name: "sdk", path: ws.sdk }, { name: "app", path: ws.app, include: ["src/components/**"] }] }));
    expect(included.map((c) => c.location.file)).toEqual(["src/components/Banner.vue"]);
    expect(included[0]!.event).toMatchObject({ name: "Checkout Completed" });
    const excluded = await extractCalls(config(ws, { repos: [{ name: "sdk", path: ws.sdk }, { name: "app", path: ws.app, exclude: ["sinks.ts", "src/components/**"] }] }));
    expect(excluded.some((c) => c.location.file === "src/sinks.ts" || c.location.file.endsWith(".vue"))).toBe(false);
    expect(excluded.length).toBeGreaterThan(0);
  });
});

describe("output", () => {
  it("gives each call a stable id from repo, file, line and column", () => {
    for (const c of result.calls) {
      const { repo, file, line, column } = c.location;
      expect(c.id).toBe(createHash("sha1").update(`${repo}:${file}:${line}:${column}`).digest("hex").slice(0, 16));
    }
    expect(new Set(result.calls.map((c) => c.id)).size).toBe(result.calls.length);
  });

  it("sorts by repo, file, line and column", () => {
    const keys = result.calls.map((c) => [c.location.repo, c.location.file, c.location.line, c.location.column] as const);
    const sorted = [...keys].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[2] - b[2] || a[3] - b[3]));
    expect(keys).toEqual(sorted);
  });
});

describe("configured wrappers", () => {
  it("override discovery for the same callee", async () => {
    const calls = await extractCalls(
      config(ws, { wrappers: [{ callee: "telemetry.track", event: { arg: 0 }, properties: { arg: 1 }, destinations: ["warehouse"] }] }),
    );
    const call = await callAt(calls, "app-repo/src/checkout.ts", "reexport");
    expect(call).toMatchObject({ destinations: ["warehouse"], via: ["telemetry.track"], event: { name: "Signed Up" } });
  });

  it("cover wrappers with no visible SDK, including names inside object arguments", async () => {
    const dir = path.join(ws.root, "platform-repo");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "request.ts"),
      `declare const platform: { analytics?: { logEvent(ev: object): void } };\nplatform.analytics?.logEvent({ type: "HOPP_SAVE_REQUEST", createdNow: true });\n`,
    );
    const { calls, diagnostics } = await extractCallsWithDiagnostics({
      repos: [{ name: "platform", path: dir }],
      wrappers: [
        { callee: "platform.analytics.logEvent", event: { arg: 0, property: "type" } },
        { callee: "neverCalled", event: { arg: 0 } },
      ],
      destinations: {},
      includeTests: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      callee: "platform.analytics.logEvent",
      event: { kind: "literal", name: "HOPP_SAVE_REQUEST" },
      properties: [{ name: "createdNow", valueKind: "boolean", literal: true }],
      via: ["platform.analytics.logEvent"],
    });
    expect(diagnostics.unresolvedWrappers).toContainEqual({ callee: "neverCalled", reason: "configured wrapper matched no call site" });
  });

  it("yield to an SDK the call is bound to when they match only as a suffix, and never take an object literal as a name", async () => {
    const r = await extractInline(
      "config-vs-sdk",
      {
        app: {
          "src/server.ts": `import { PostHog } from "posthog-node";\nconst client = new PostHog("key");\nexport function signup(id: string) {\n  client.capture({ distinctId: id, event: "Signed Up", properties: { plan: "pro" } });\n}\n`,
          "src/hook.ts": `declare function useCapture(): (name: string, props?: object) => void;\nconst capture = useCapture();\ncapture("Clicked", { button: "save" });\ncapture({ not: "an event name" });\n`,
        },
      },
      { wrappers: [{ callee: "capture", event: { arg: 0 }, properties: { arg: 1 } }] },
    );
    expect(r.calls.map((c) => [c.event, c.properties.map((p) => p.name), c.via])).toEqual([
      [{ kind: "literal", name: "Clicked" }, ["button"], ["capture"]],
      [{ kind: "literal", name: "Signed Up" }, ["plan"], []],
    ]);
  });

  it("keep their declared destinations when a suffix match takes its layout from the wrapper the call is bound to", async () => {
    const r = await extractInline(
      "suffix-destinations",
      {
        app: {
          "src/telemetry.ts": [
            `import posthog from "posthog-js";`,
            `export class Telemetry {`,
            `  track(event: { name: string }, props?: object) { posthog.capture(event.name, props); }`,
            `}`,
            `const EVENTS = { OPENED: { name: "Opened" } } as const;`,
            `export class Panel {`,
            `  constructor(private telemetry: Telemetry) {}`,
            `  open() { this.telemetry.track(EVENTS.OPENED, { from: "menu" }); }`,
            `}`,
          ].join("\n"),
        },
      },
      { wrappers: [{ callee: "telemetry.track", event: { arg: 0 }, properties: { arg: 1 }, destinations: ["warehouse"] }] },
    );
    // The name comes from discovery (it reads `.name` of the event object); the destinations from the declaration.
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ event: { name: "Opened" }, destinations: ["warehouse"], via: ["Telemetry.track"] });
    expect(r.calls[0]!.properties.map((p) => p.name)).toEqual(["from"]);
  });

  it("read properties nested under a key of an object argument", async () => {
    const dir = path.join(ws.root, "server-repo");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "signup.ts"),
      `declare function captureServerEvent(ev: object): void;\ncaptureServerEvent({ event: "Signed Up", distinctId: "u1", properties: { plan: "pro", seats: 3 } });\n`,
    );
    const calls = await extractCalls({
      repos: [{ name: "server", path: dir }],
      wrappers: [{ callee: "captureServerEvent", event: { arg: 0, property: "event" }, properties: { arg: 0, property: "properties" } }],
      destinations: {},
      includeTests: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ event: { kind: "literal", name: "Signed Up" }, propertiesOpen: false });
    expect(calls[0]!.properties.map((p) => p.name)).toEqual(["plan", "seats"]);
  });
});

describe("config validation", () => {
  const base = { wrappers: [], destinations: {}, includeTests: false };

  it("rejects relative repo paths, missing directories and duplicate names", async () => {
    await expect(extractCalls({ ...base, repos: [{ name: "x", path: "relative/dir" }] })).rejects.toThrow(/absolute path/);
    await expect(extractCalls({ ...base, repos: [{ name: "x", path: path.join(ws.root, "nope") }] })).rejects.toThrow(/cannot read/);
    await expect(
      extractCalls({ ...base, repos: [{ name: "x", path: ws.app }, { name: "x", path: ws.sdk }] }),
    ).rejects.toThrow(/used twice/);
    await expect(extractCalls({ ...base, repos: [{ name: "x", path: ws.app }], wrappers: [{ callee: "", event: { arg: -1 } }] })).rejects.toThrow(
      /Invalid audit config/,
    );
  });

  it("returns an empty result for a repo without tracking", async () => {
    const dir = path.join(ws.root, "quiet-repo");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.ts"), "export const answer = 42;\n");
    expect(await extractCalls({ ...base, repos: [{ name: "quiet", path: dir }] })).toEqual([]);
  });
});

describe("helpers", () => {
  it("globToRegExp: ** spans directories, bare names match at any depth, braces alternate", () => {
    expect(globToRegExp("src/**/*.ts").test("src/a/b/c.ts")).toBe(true);
    expect(globToRegExp("src/**/*.ts").test("src/c.ts")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/c.ts")).toBe(false);
    expect(globToRegExp("legacy").test("packages/legacy/x.ts")).toBe(true);
    expect(globToRegExp("*.{ts,tsx}").test("a/b.tsx")).toBe(true);
    expect(globToRegExp("*.{ts,tsx}").test("a/b.js")).toBe(false);
  });

  it("globToRegExp: a trailing slash names a directory at any depth, a leading slash anchors to the root", () => {
    expect(globToRegExp("legacy/").test("legacy/a.ts")).toBe(true);
    expect(globToRegExp("legacy/").test("pkg/legacy/a.ts")).toBe(true);
    expect(globToRegExp("/src").test("src/a.ts")).toBe(true);
    expect(globToRegExp("/src").test("pkg/src/a.ts")).toBe(false);
    expect(globToRegExp("/src/**").test("src/a/b.ts")).toBe(true);
  });

  it("extractScripts keeps offsets and line numbers, and handles '>' inside attributes", () => {
    const sfc = `<template>\n  <a/>\n</template>\n<script setup lang="ts" generic="T extends Map<K, V>">\nconst x = 1;\n</script>\n`;
    const out = extractScripts(sfc)!;
    expect(out.lang).toBe("ts");
    expect(out.code.length).toBe(sfc.length);
    expect(out.code.split("\n")[4]).toBe("const x = 1;");
    expect(out.code.includes("template")).toBe(false);
  });

  it("isTestPath recognises test directories and file suffixes", () => {
    expect(isTestPath("src/__tests__/a.ts")).toBe(true);
    expect(isTestPath("e2e/login.ts")).toBe(true);
    expect(isTestPath("src/a.spec.tsx")).toBe(true);
    expect(isTestPath("src/a.cy.ts")).toBe(true);
    expect(isTestPath("src/contest.ts")).toBe(false);
    expect(isTestPath("src/latest/index.ts")).toBe(false);
  });
});

/** Write small repos from inline sources under the workspace and extract from them. */
async function extractInline(
  name: string,
  repos: Record<string, Record<string, string>>,
  overrides: Partial<AuditConfig> = {},
): Promise<ExtractResult> {
  const base = path.join(ws.root, "inline", name);
  const list: AuditConfig["repos"] = [];
  for (const [repo, files] of Object.entries(repos)) {
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(base, repo, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, text);
    }
    list.push({ name: repo, path: path.join(base, repo) });
  }
  return extractCallsWithDiagnostics({ repos: list, wrappers: [], destinations: {}, includeTests: false, ...overrides });
}

const eventNames = (r: ExtractResult) => r.calls.map((c) => (c.event.kind === "literal" || c.event.kind === "reference" ? c.event.name : c.event.expression));

describe("SDK clients created in one module and used in another", () => {
  it("recognises imported Segment, PostHog and Mixpanel instances, by name, default and class field", async () => {
    const r = await extractInline("imported-clients", {
      app: {
        "src/lib/analytics.ts": [
          `import { AnalyticsBrowser } from "@segment/analytics-next";`,
          `import { PostHog } from "posthog-node";`,
          `import Mixpanel from "mixpanel";`,
          `export const analytics = AnalyticsBrowser.load({ writeKey: "k" });`,
          `export const posthog = new PostHog("key");`,
          `export const mixpanel = Mixpanel.init("token");`,
          `export default analytics;`,
        ].join("\n"),
        "src/use.ts": [
          `import { analytics, posthog, mixpanel } from "./lib/analytics";`,
          `import seg from "./lib/analytics";`,
          `analytics.track("Segment Event", { a: 1 });`,
          `posthog.capture({ distinctId: "u", event: "PostHog Event", properties: { b: 2 } });`,
          `mixpanel.track("Mixpanel Event");`,
          `seg.track("Default Import Event");`,
          `export class Tracker {`,
          `  private client = posthog;`,
          `  send(name: string) { this.client.capture({ distinctId: "u", event: name }); }`,
          `}`,
          `new Tracker().send("Field Event");`,
        ].join("\n"),
      },
    });
    const byName = new Map(r.calls.map((c) => [c.event.kind === "literal" ? c.event.name : "", c]));
    expect(byName.get("Segment Event")).toMatchObject({ destinations: ["segment"], via: [], properties: [{ name: "a", valueKind: "number", literal: 1 }] });
    expect(byName.get("PostHog Event")).toMatchObject({ destinations: ["posthog"], properties: [{ name: "b", valueKind: "number", literal: 2 }] });
    expect(byName.get("Mixpanel Event")?.destinations).toEqual(["mixpanel"]);
    expect(byName.get("Default Import Event")?.destinations).toEqual(["segment"]);
    expect(byName.get("Field Event")).toMatchObject({ destinations: ["posthog"], via: ["Tracker.send"] });
  });
});

describe("wrapper shapes", () => {
  it("finds call sites of wrappers memoised with useCallback", async () => {
    const r = await extractInline("use-callback", {
      app: {
        "src/Panel.tsx": [
          `import { useCallback } from "react";`,
          `import posthog from "posthog-js";`,
          `export function Panel() {`,
          `  const trackClick = useCallback((name: string, props?: object) => posthog.capture(name, props), []);`,
          `  trackClick("Panel Clicked", { a: 1 });`,
          `  return null;`,
          `}`,
        ].join("\n"),
      },
    });
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ callee: "trackClick", event: { kind: "literal", name: "Panel Clicked" }, via: ["trackClick"] });
  });

  it("does not report a component's other props as event properties", async () => {
    const r = await extractInline("jsx-props", {
      app: {
        "src/Button.tsx": [
          `import posthog from "posthog-js";`,
          `export const TrackedButton = ({ eventName, label }: { eventName: string; label: string }) => (`,
          `  <button onClick={() => posthog.capture(eventName, { source: "button" })}>{label}</button>`,
          `);`,
          `export const SpreadButton = ({ eventName, ...rest }: { eventName: string; [k: string]: unknown }) => (`,
          `  <button onClick={() => posthog.capture(eventName, rest)} />`,
          `);`,
          `export const A = () => <TrackedButton eventName="Plain Click" label="Go" />;`,
          `export const B = () => <SpreadButton eventName="Spread Click" plan="pro" />;`,
        ].join("\n"),
      },
    });
    const plain = r.calls.find((c) => c.callee === "TrackedButton");
    // `label` is not sent; `source` is, added by the component.
    expect(plain).toMatchObject({
      event: { kind: "literal", name: "Plain Click" },
      properties: [{ name: "source", valueKind: "string", literal: "button", addedBy: "TrackedButton" }],
    });
    const spread = r.calls.find((c) => c.callee === "SpreadButton");
    expect(spread).toMatchObject({ event: { kind: "literal", name: "Spread Click" }, properties: [{ name: "plan", valueKind: "string", literal: "pro" }] });
  });

  it("matches wrappers whose names start with $", async () => {
    const r = await extractInline("dollar", {
      app: {
        "src/plugin.ts": [
          `import posthog from "posthog-js";`,
          `export default { install(app: any) { app.config.globalProperties.$trackEvent = (name: string) => posthog.capture(name); } };`,
        ].join("\n"),
        "src/Comp.ts": `export default { methods: { go(this: any) { this.$trackEvent("Dollar Event"); } } };\n`,
      },
    });
    expect(eventNames(r)).toEqual(["Dollar Event"]);
  });

  it("accepts a one-word method called with an event-registry constant, and still refuses literals", async () => {
    const r = await extractInline("registry-arg", {
      app: {
        "src/telemetry.ts": [
          `import posthog from "posthog-js";`,
          `export const TELEMETRY_EVENT = { AGENTS: { ADDED: "Agent added" } } as const;`,
          `export class Telemetry { track(event: string, props?: object) { posthog.capture(event, props); } }`,
        ].join("\n"),
        "src/tool.ts": [
          `import { TELEMETRY_EVENT } from "./telemetry";`,
          `export function run(deps: { track(e: string, p: object): void }, meta: { track(s: string): void }) {`,
          `  deps.track(TELEMETRY_EVENT.AGENTS.ADDED, { kind: "x" });`,
          `  meta.track("model_failed");`,
          `}`,
        ].join("\n"),
      },
    });
    expect(eventNames(r)).toEqual(["Agent added"]);
  });

  it("reads calls inside TypeScript namespaces", async () => {
    const r = await extractInline("namespace", {
      app: { "src/legacy.ts": `import posthog from "posthog-js";\nnamespace Legacy {\n  export function go() { posthog.capture("In Namespace"); }\n}\n` },
    });
    expect(eventNames(r)).toEqual(["In Namespace"]);
  });
});

describe("properties passed as variables", () => {
  it("lists the keys of a constant object but marks the list open, since the object can change", async () => {
    const r = await extractInline("props-variable", {
      app: {
        "src/a.ts": [
          `import posthog from "posthog-js";`,
          `export function f(user: string) {`,
          `  const payload: Record<string, unknown> = { a: 1 };`,
          `  payload.b = user;`,
          `  posthog.capture("Payload Event", payload);`,
          `  posthog.capture("Literal Event", { a: 1 });`,
          `}`,
        ].join("\n"),
      },
    });
    expect(r.calls.map((c) => [c.properties.map((p) => p.name), c.propertiesOpen])).toEqual([
      [["a"], true],
      [["a"], false],
    ]);
  });
});

describe("robustness", () => {
  it("reports a file too deeply nested to analyse and keeps going", async () => {
    const terms = Array.from({ length: 40_000 }, (_, i) => `"p${i}"`).join(" +\n");
    const r = await extractInline("deep", {
      app: {
        "src/generated.ts": `import posthog from "posthog-js";\nexport function f(x: string) { posthog.capture(x + ${terms}); }\n`,
        "src/ok.ts": `import posthog from "posthog-js";\nposthog.capture("Still Found");\n`,
      },
    });
    expect(r.diagnostics.failures).toEqual([expect.objectContaining({ file: "src/generated.ts" })]);
    expect(eventNames(r)).toEqual(["Still Found"]);
  });
});

describe("JavaScript with JSX", () => {
  it("parses JSX in .js files", async () => {
    const r = await extractInline("jsx-in-js", {
      app: { "src/Page.js": `import posthog from "posthog-js";\nexport const Page = () => <button onClick={() => posthog.capture("JS JSX Click")} />;\n` },
    });
    expect(r.diagnostics.failures).toEqual([]);
    expect(eventNames(r)).toEqual(["JS JSX Click"]);
  });
});

describe("repo boundaries", () => {
  it("never reads a tsconfig `extends` target outside the repos", async () => {
    const base = path.join(ws.root, "inline", "extends-outside");
    await mkdir(path.join(base, "app", "src"), { recursive: true });
    await writeFile(path.join(base, "secret.json"), "TOP-SECRET-CONTENT that is not JSON\n");
    await writeFile(path.join(base, "app", "tsconfig.json"), `{ "extends": "../secret.json" }`);
    await writeFile(path.join(base, "app", "src", "a.ts"), `import posthog from "posthog-js";\nposthog.capture("Inside");\n`);
    const r = await extractCallsWithDiagnostics({ repos: [{ name: "app", path: path.join(base, "app") }], wrappers: [], destinations: {}, includeTests: false });
    expect(JSON.stringify(r.diagnostics)).not.toContain("TOP-SECRET");
    expect(r.diagnostics.warnings.some((w) => w.includes("outside the configured repos"))).toBe(true);
    expect(eventNames(r)).toEqual(["Inside"]);
  });

  it("still follows a relative `extends` inside the repo", async () => {
    const r = await extractInline("extends-inside", {
      app: {
        "tsconfig.base.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "#events/*": ["shared/*"] } } }`,
        "web/tsconfig.json": `{ "extends": "../tsconfig.base.json" }`,
        "shared/events.ts": `export const EVENTS = { OPENED: "Opened" } as const;\n`,
        "web/src/a.ts": `import posthog from "posthog-js";\nimport { EVENTS } from "#events/events";\nposthog.capture(EVENTS.OPENED);\n`,
      },
    });
    expect(r.calls[0]?.event).toMatchObject({ kind: "reference", name: "Opened" });
  });

  it("matches wrappers by name only in the repo that defines them or repos importing from it", async () => {
    const sdk = `import posthog from "posthog-js";\nexport class Telemetry {\n  track(event: string, props?: object) {\n    posthog.capture(event, props);\n  }\n}\n`;
    const r = await extractInline("name-isolation", {
      shared: { "package.json": `{ "name": "@acme/telemetry", "main": "src/index.ts" }`, "src/index.ts": sdk },
      consumer: {
        "src/svc.ts": `import type { Telemetry } from "@acme/telemetry";\nexport class Svc {\n  constructor(private telemetry: Telemetry) {}\n  run() {\n    this.telemetry.track("Injected Event");\n  }\n}\n`,
      },
      unrelated: { "src/other.ts": `declare const telemetry: { track(name: string): void };\ntelemetry.track("Unrelated Event");\n` },
    });
    expect(eventNames(r)).toContain("Injected Event");
    expect(eventNames(r)).not.toContain("Unrelated Event");
  });

  it("rejects repos whose paths overlap, which would report every call twice", async () => {
    await expect(extractCalls({ ...config(ws), repos: [{ name: "a", path: ws.app }, { name: "b", path: ws.app }] })).rejects.toThrow(/overlap/);
    await expect(
      extractCalls({ ...config(ws), repos: [{ name: "all", path: ws.root }, { name: "app", path: ws.app }] }),
    ).rejects.toThrow(/overlap/);
  });
});

describe("typed callees", () => {
  // A hook returning a capture function, as in many React apps.
  const hook = [
    `import posthog from "posthog-js";`,
    `export function useCapture() {`,
    `  return (event: string, properties?: Record<string, unknown>) => posthog.capture(event, properties);`,
    `}`,
  ].join("\n");

  it("binds parameters typed as a factory's return, directly, through an alias or a destructured object type", async () => {
    const r = await extractInline("typed-returntype", {
      app: {
        "src/useCapture.ts": hook,
        "src/direct.ts": [
          `import type { useCapture } from "./useCapture";`,
          `export const onDelete = (capture: ReturnType<typeof useCapture>) => capture("item:deleted", { source: "menu" });`,
        ].join("\n"),
        "src/alias.ts": [
          `import type { useCapture } from "./useCapture";`,
          `type Capture = ReturnType<typeof useCapture>;`,
          `export function analytics(capture: Capture) { capture("form:abandoned", { ms: 3 }); }`,
        ].join("\n"),
        "src/destructured.ts": [
          `import type { useCapture } from "./useCapture";`,
          `interface Deps { capture: ReturnType<typeof useCapture>; table: string }`,
          `export function rowActions({ capture, table }: Deps) { capture("row:copied", { table }); }`,
          `export function inline({ capture }: { capture: ReturnType<typeof useCapture> }) { capture("row:opened"); }`,
        ].join("\n"),
      },
    });
    expect(eventNames(r).sort()).toEqual(["form:abandoned", "item:deleted", "row:copied", "row:opened"]);
    expect(r.calls.every((c) => c.destinations.includes("posthog"))).toBe(true);
  });

  it("binds a parameter typed as a class's method, `Client[\"capture\"]`, to that method", async () => {
    const r = await extractInline("typed-method", {
      app: {
        "src/ServerPosthog.ts": [
          `import { PostHog } from "posthog-node";`,
          `export class ServerPosthog {`,
          `  private client = new PostHog("key");`,
          `  capture(message: { distinctId: string; event: string; properties?: object }) { this.client.capture(message); }`,
          `}`,
        ].join("\n"),
        "src/activity.ts": [
          `import type { ServerPosthog } from "./ServerPosthog";`,
          `const ACTIVITY = "backend:activity";`,
          `type Deps = { capture: ServerPosthog["capture"] };`,
          `export const tracker = ({ capture }: Deps) => (userId: string) => capture({ distinctId: userId, event: ACTIVITY, properties: { userId } });`,
        ].join("\n"),
        "src/sdk-typed.ts": [
          `import type { PostHog } from "posthog-node";`,
          `export function report(capture: PostHog["capture"]) { capture({ distinctId: "x", event: "sdk:typed" }); }`,
        ].join("\n"),
      },
    });
    const activity = r.calls.find((c) => c.location.file === "src/activity.ts");
    expect(activity).toMatchObject({ event: { kind: "reference", name: "backend:activity" }, properties: [{ name: "userId" }] });
    expect(r.calls.find((c) => c.location.file === "src/sdk-typed.ts")).toMatchObject({ event: { kind: "literal", name: "sdk:typed" }, destinations: ["posthog"] });
  });

  it("follows the factory a receiver comes from: `getClient().capture(...)` and a local `build()` returning `new Telemetry()`", async () => {
    const r = await extractInline("receiver-factories", {
      app: {
        "src/server.ts": [
          `import { PostHog } from "posthog-node";`,
          `export class ServerPosthog {`,
          `  private client = new PostHog("key");`,
          `  capture(message: { distinctId: string; event: string; properties?: object }) { this.client.capture(message); }`,
          `}`,
          `export const getServerPosthog = () => new ServerPosthog();`,
        ].join("\n"),
        "src/share.ts": [
          `import { getServerPosthog } from "./server";`,
          `export function shared(userId: string, properties: object) {`,
          `  getServerPosthog().capture({ distinctId: userId, event: "share:changed", properties });`,
          `}`,
          `export function forward(distinctId: string, event: string, properties: object) {`,
          `  getServerPosthog().capture({ distinctId, event, properties });`,
          `}`,
          `forward("u", "share:forwarded", {});`,
        ].join("\n"),
        "src/telemetry.ts": [
          `import { Analytics } from "@segment/analytics-node";`,
          `const EVENTS = { OPENED: { name: "Workflow opened" } } as const;`,
          `export class Telemetry {`,
          `  private client = new Analytics({ writeKey: "k" });`,
          `  track(event: { name: string } | string, properties?: object) {`,
          `    this.client.track({ userId: "u", event: typeof event === "string" ? event : event.name, properties });`,
          `  }`,
          `}`,
          `const build = () => { const instance = new Telemetry(); return { instance }; };`,
          `export function check() {`,
          `  const { instance } = build();`,
          `  instance.track(EVENTS.OPENED, { id: 1 });`,
          `}`,
        ].join("\n"),
      },
    });
    const byFile = (f: string) => r.calls.filter((c) => c.location.file === f).map((c) => (c.event.kind === "literal" || c.event.kind === "reference" ? c.event.name : c.event.kind));
    // The forwarding call inside `forward` is a wrapper body, not a call site; its caller is.
    expect(byFile("src/share.ts").sort()).toEqual(["share:changed", "share:forwarded"]);
    expect(r.calls.find((c) => c.location.file === "src/share.ts" && c.location.line === 3)!.event).toEqual({ kind: "literal", name: "share:changed" });
    expect(byFile("src/telemetry.ts")).toEqual(["Workflow opened"]);
    expect(r.calls.find((c) => c.location.file === "src/telemetry.ts")!.via[0]).toBe("Telemetry.track");
  });
});

describe("conditional names, spreads and markup handlers", () => {
  it("lists every name of a conditional whose branches are all known, and never a partial list", async () => {
    const r = await extractInline("alternatives", {
      app: {
        "src/a.ts": [
          `import posthog from "posthog-js";`,
          `const EVENTS = { CREATED: "Item created" } as const;`,
          `export function save(isNew: boolean, kind: string) {`,
          `  posthog.capture(isNew ? EVENTS.CREATED : "Item updated");`,
          `  const event = isNew ? "A" : kind === "x" ? "B" : "C";`,
          `  posthog.capture(event);`,
          `  const label = document.title;`,
          `  posthog.capture(label ?? "Fallback");`,
          `}`,
        ].join("\n"),
      },
    });
    expect(r.calls.map((c) => c.event)).toEqual([
      { kind: "dynamic", expression: 'isNew ? EVENTS.CREATED : "Item updated"', alternatives: ["Item created", "Item updated"] },
      { kind: "dynamic", expression: "event", alternatives: ["A", "B", "C"] },
      { kind: "dynamic", expression: 'label ?? "Fallback"' },
    ]);
  });

  it("reports a call whose name comes from a spread as dynamic, instead of dropping it", async () => {
    const r = await extractInline("spread-args", {
      app: {
        "src/a.ts": [
          `import posthog from "posthog-js";`,
          `export const track = (name: string, props?: object) => posthog.capture(name, props);`,
          `const args = ["Spread Event", { a: 1 }] as const;`,
          `track(...args);`,
          `export const forward = (...rest: [string, object?]) => track(...rest);`,
          `forward("Rest Event");`,
        ].join("\n"),
      },
    });
    expect(r.calls.map((c) => [c.callee, c.event.kind, eventNames({ ...r, calls: [c] })[0]])).toEqual([
      ["track", "dynamic", "...args"],
      ["forward", "literal", "Rest Event"],
    ]);
  });

  it("analyses Vue and Svelte event handlers in the component's scope, at their line in the file", async () => {
    const r = await extractInline("markup-handlers", {
      app: {
        "src/useTelemetry.ts": [
          `import posthog from "posthog-js";`,
          `export function useTelemetry() {`,
          `  return { track(event: string, properties?: object) { posthog.capture(event, properties); } };`,
          `}`,
        ].join("\n"),
        "src/Panel.vue": [
          `<template>`,
          `  <button @click="telemetry.track('Panel opened', { from: 'header' })">Open</button>`,
          `  <button v-on:click.prevent="busy = true; telemetry.track(busy ? 'Saved' : 'Discarded')">Save</button>`,
          `  <a @click="unrelated('x')" :title="telemetry.track">x</a>`,
          `  <i @click="telemetry.track(((">broken</i>`,
          `</template>`,
          `<script setup lang="ts">`,
          `import { useTelemetry } from "./useTelemetry";`,
          `const telemetry = useTelemetry();`,
          `let busy = false;`,
          `</script>`,
          `<style>.a { color: red; } @media (x) {}</style>`,
        ].join("\n"),
        "src/Only.vue": `<template>\n  <b @click="$telemetry.track('Template only')">b</b>\n</template>\n`,
        "src/Card.svelte": [
          `<script>`,
          `  import posthog from "posthog-js";`,
          `</script>`,
          `<button on:click={() => posthog.capture("Card clicked", { n: { deep: 1 } })}>x</button>`,
        ].join("\n"),
      },
    });
    const at = (c: TrackingCall) => `${c.location.file}:${c.location.line}:${c.location.column}`;
    expect(r.calls.map((c) => [at(c), eventNames({ ...r, calls: [c] })[0]])).toEqual([
      ["src/Card.svelte:4:25", "Card clicked"],
      // A component without a script: `$telemetry` is a global property, recognised by its name.
      ["src/Only.vue:2:14", "Template only"],
      ["src/Panel.vue:2:19", "Panel opened"],
      ["src/Panel.vue:3:44", "busy ? 'Saved' : 'Discarded'"],
    ]);
    expect(r.calls[2]!.properties).toEqual([{ name: "from", valueKind: "string", literal: "header" }]);
    expect(r.diagnostics.failures).toEqual([]);
  });
});

describe("declared wrappers with one-word callees", () => {
  const app = {
    "src/useCapture.ts": [
      `import posthog from "posthog-js";`,
      `export function useCapture() {`,
      `  const capture = (event: string, properties?: object) => posthog.capture(event, properties);`,
      `  return capture;`,
      `}`,
    ].join("\n"),
    "src/Page.tsx": [
      `import { useCapture } from "./useCapture";`,
      `export function Page() {`,
      `  const capture = useCapture();`,
      `  capture("page:opened", { tab: "a" });`,
      `  return null;`,
      `}`,
    ].join("\n"),
    "src/__tests__/harness.ts": [
      `const recorded: string[] = [];`,
      `function capture(fn: string, opts: { query: string }) { recorded.push(fn + opts.query); }`,
      `export const mock = { query: (opts: { query: string }) => capture("queryClickhouse", opts) };`,
    ].join("\n"),
    "src/server.ts": [
      `import { PostHog } from "posthog-node";`,
      `const client = new PostHog("key");`,
      `export const getClient = () => client;`,
      `export function shared(userId: string) {`,
      `  getClient().capture({ distinctId: userId, event: "share:changed" });`,
      `}`,
    ].join("\n"),
  };

  it("leave out calls bound to a readable function that sends nothing, when wrappers of that name exist", async () => {
    const r = await extractInline("bare-declared", { app }, { includeTests: true, wrappers: [{ callee: "capture", event: { arg: 0 }, properties: { arg: 1 } }] });
    expect(eventNames(r).sort()).toEqual(["page:opened", "share:changed"]);
    // The method call keeps posthog-node's object form instead of the declared `capture(name, props)`.
    expect(r.calls.find((c) => c.location.file === "src/server.ts")!.event).toEqual({ kind: "literal", name: "share:changed" });
  });

  it("count a call discovery reads as a match, so only misspelt callees are reported as matching nothing", async () => {
    const r = await extractInline("bare-hits", { app: { "src/server.ts": app["src/server.ts"] } }, {
      wrappers: [
        { callee: "capture", event: { arg: 0 } },
        { callee: "captur", event: { arg: 0 } },
      ],
    });
    // `getClient().capture(...)` is read by discovery (posthog-node's object form), but it is still the declared callee.
    expect(r.calls.map((c) => c.event)).toEqual([{ kind: "literal", name: "share:changed" }]);
    expect(r.diagnostics.unresolvedWrappers.map((w) => w.callee)).toEqual(["captur"]);
  });

  it("match only calls of the function a factory returns with returnedBy", async () => {
    const declared = (returnedBy: string) =>
      extractInline(`returned-by-${returnedBy}`, { app }, { includeTests: true, wrappers: [{ callee: "capture", event: { arg: 0 }, returnedBy, destinations: ["custom"] }] });
    const r = await declared("useCapture");
    expect(r.calls.find((c) => c.location.file === "src/Page.tsx")).toMatchObject({ via: ["capture"], destinations: ["custom"] });
    // Another factory: the declaration doesn't apply, and discovery still finds the call on its own.
    const other = await declared("useOther");
    expect(other.calls.find((c) => c.location.file === "src/Page.tsx")!.destinations).toEqual(["posthog"]);
  });
});

describe("relays, defaults and computed members", () => {
  it("leaves out a relay whose whole event object comes from a callback the caller passes in", async () => {
    const r = await extractInline("relay", {
      app: {
        "src/export.ts": [
          `import { PostHog } from "posthog-node";`,
          `const build = (row: { id: string }) => ({ distinctId: row.id, event: "row exported" });`,
          `export async function exportRows(posthog: PostHog, rows: AsyncIterable<{ id: string }>, transform: (row: { id: string }) => Parameters<PostHog["capture"]>[0]) {`,
          `  for await (const row of rows) posthog.capture(transform(row));`,
          `  for await (const row of rows) { const message = transform(row); posthog.capture(message); }`,
          `  for await (const row of rows) posthog.capture(build(row));`,
          `}`,
        ].join("\n"),
        "src/browser.ts": [
          `import posthog from "posthog-js";`,
          `export function clicked(getName: () => string) { posthog.capture(getName(), { a: 1 }); }`,
        ].join("\n"),
      },
    });
    // Built by a module function, the call is still instrumentation (with a name we can't see); a callback in the
    // name position only is a dynamic name, not a relay of whole events.
    expect(r.calls.map((c) => [c.location.file, c.location.line, c.event.kind])).toEqual([
      ["src/browser.ts", 2, "dynamic"],
      ["src/export.ts", 6, "dynamic"],
    ]);
  });

  it("reports the wrapper's default name for callers that leave the event out", async () => {
    const r = await extractInline("defaults", {
      app: {
        "src/useOnUpgrade.tsx": [
          `import posthog from "posthog-js";`,
          `export const useOnUpgrade = (props: { logEventName?: string; logEventData?: object }) => {`,
          `  const { logEventName, logEventData } = props;`,
          `  const onUpgrade = () => posthog.capture(logEventName || "UPGRADE_CLICKED", logEventData);`,
          `  return { onUpgrade };`,
          `};`,
          `const DEFAULT_EVENT = "Button clicked";`,
          `export function TrackedButton({ eventName = DEFAULT_EVENT, label }: { eventName?: string; label: string }) {`,
          `  return <button onClick={() => posthog.capture(eventName, { label })}>{label}</button>;`,
          `}`,
          `export function Quiet({ eventName }: { eventName?: string }) {`,
          `  return <button onClick={() => posthog.capture(eventName ?? undefined)} />;`,
          `}`,
        ].join("\n"),
        "src/Page.tsx": [
          `import { useOnUpgrade, TrackedButton, Quiet } from "./useOnUpgrade";`,
          `export function Page() {`,
          `  const a = useOnUpgrade({ logEventName: "BRANDING_UPGRADE", logEventData: { source: "banner" } });`,
          `  const b = useOnUpgrade({ logEventData: { source: "settings" } });`,
          `  return <>`,
          `    <TrackedButton label="Save" />`,
          `    <TrackedButton eventName="Saved" label="Save" />`,
          `    <Quiet />`,
          `  </>;`,
          `}`,
        ].join("\n"),
      },
    });
    const page = r.calls.filter((c) => c.location.file === "src/Page.tsx");
    expect(page.map((c) => [c.location.line, c.event])).toEqual([
      [3, { kind: "literal", name: "BRANDING_UPGRADE" }],
      [4, { kind: "reference", expression: "(default of useOnUpgrade)", name: "UPGRADE_CLICKED", definedAt: { repo: "app", file: "src/useOnUpgrade.tsx", line: 4, column: 59 } }],
      [6, { kind: "reference", expression: "(default of TrackedButton)", name: "Button clicked", definedAt: { repo: "app", file: "src/useOnUpgrade.tsx", line: 7, column: 23 } }],
      [7, { kind: "literal", name: "Saved" }],
    ]);
    // The properties the caller passes still count when the name is the default.
    expect(page[1]!.properties.map((p) => p.name)).toEqual(["source"]);
  });

  it("types an untyped callback from the props or parameter type it is written against", async () => {
    const r = await extractInline("contextual", {
      app: {
        "src/useCapture.ts": [
          `import posthog from "posthog-js";`,
          `export function useCapture() {`,
          `  return (event: string, properties?: Record<string, unknown>) => posthog.capture(event, properties);`,
          `}`,
        ].join("\n"),
        "src/DeleteButton.tsx": [
          `import { useCapture } from "./useCapture";`,
          `type Shared = { title: string };`,
          `type Props = Omit<Shared, "x"> & {`,
          `  captureOpen?: ((capture: ReturnType<typeof useCapture>, isTable: boolean) => void) | undefined;`,
          `};`,
          `function DeleteButton({ captureOpen }: Props) {`,
          `  const capture = useCapture();`,
          `  return <button onClick={() => captureOpen?.(capture, false)} />;`,
          `}`,
          `export function DeleteMonitor() {`,
          `  return <DeleteButton title="x" captureOpen={(capture, isTable) => capture("monitor:delete_open", { source: isTable ? "table" : "page" })} />;`,
          `}`,
          `function withCapture(run: (capture: ReturnType<typeof useCapture>) => void) { run(useCapture()); }`,
          `withCapture((capture) => capture("monitor:bulk_delete"));`,
          `withCapture(function (capture) { capture("monitor:bulk_archive"); });`,
        ].join("\n"),
      },
    });
    expect(eventNames(r).sort()).toEqual(["monitor:bulk_archive", "monitor:bulk_delete", "monitor:delete_open"]);
    expect(r.calls.every((c) => c.destinations.includes("posthog"))).toBe(true);
  });

  it("calls a member of a computed value dynamic, and keeps a constant event definition read through `.name` a reference", async () => {
    const r = await extractInline("computed-members", {
      app: {
        "src/events.ts": `export const EVENTS = { OPENED: { name: "Workflow opened" } } as const;\n`,
        "src/track.ts": [
          `import posthog from "posthog-js";`,
          `export function track(event: { name: string }, properties?: object) { posthog.capture(event.name, properties); }`,
        ].join("\n"),
        "src/saga.ts": [
          `import posthog from "posthog-js";`,
          `import { track } from "./track";`,
          `import { EVENTS } from "./events";`,
          `declare function call(fn: unknown): { event: string };`,
          `export function* replay(worker: unknown) {`,
          `  const { event } = yield call(worker);`,
          `  posthog.capture(event);`,
          `  const response = call(worker);`,
          `  posthog.capture(response.event);`,
          `  track(EVENTS.OPENED, { id: 1 });`,
          `}`,
        ].join("\n"),
      },
    });
    expect(r.calls.map((c) => c.event)).toEqual([
      { kind: "dynamic", expression: "event" },
      { kind: "dynamic", expression: "response.event" },
      { kind: "reference", expression: "EVENTS.OPENED", name: "Workflow opened", definedAt: { repo: "app", file: "src/events.ts", line: 1, column: 41 } },
    ]);
  });

  it("analyses Vue bindings and interpolations and Svelte expressions, not only event handlers", async () => {
    const r = await extractInline("markup-expressions", {
      app: {
        "src/useTelemetry.ts": [
          `import posthog from "posthog-js";`,
          `export function useTelemetry() {`,
          `  return { track(event: string, properties?: object) { posthog.capture(event, properties); return ""; } };`,
          `}`,
        ].join("\n"),
        "src/Toolbar.vue": [
          `<template>`,
          `  <Menu :on-select="(item) => telemetry.track('Menu selected', { item })" :options="{ a: 1, b: 2 }" />`,
          `  <p v-if="ready && telemetry.track('Toolbar shown')">{{ telemetry.track("Label rendered") }}</p>`,
          `  <i :title="telemetry.track">{{ count }}</i>`,
          `</template>`,
          `<script setup lang="ts">`,
          `import { useTelemetry } from "./useTelemetry";`,
          `const telemetry = useTelemetry();`,
          `const ready = true;`,
          `const count = 1;`,
          `</script>`,
        ].join("\n"),
        "src/Card.svelte": [
          `<script>`,
          `  import posthog from "posthog-js";`,
          `  let items = [];`,
          `</script>`,
          `<Item onselect={() => posthog.capture("Item selected", { n: { deep: 1 } })} />`,
          `{#each items as item}`,
          `  <span>{posthog.capture("Item rendered") || item}</span>`,
          `{/each}`,
          `<b on:click={() => posthog.capture("Bold clicked")}>{label}</b>`,
        ].join("\n"),
      },
    });
    const at = (c: TrackingCall) => `${c.location.file}:${c.location.line}:${c.location.column}`;
    expect(r.calls.map((c) => [at(c), eventNames({ ...r, calls: [c] })[0]])).toEqual([
      ["src/Card.svelte:5:23", "Item selected"],
      ["src/Card.svelte:7:10", "Item rendered"],
      ["src/Card.svelte:9:20", "Bold clicked"],
      ["src/Toolbar.vue:2:31", "Menu selected"],
      ["src/Toolbar.vue:3:21", "Toolbar shown"],
      ["src/Toolbar.vue:3:58", "Label rendered"],
    ]);
    expect(r.calls.find((c) => c.event.kind === "literal" && c.event.name === "Menu selected")!.properties.map((p) => p.name)).toEqual(["item"]);
    expect(r.diagnostics.failures).toEqual([]);
  });
});

describe("receivers made by factories in other modules", () => {
  it("types a receiver by what an imported factory returns: an SDK client or an instance of a wrapper class", async () => {
    const r = await extractInline("imported-factories", {
      app: {
        "src/analytics.ts": [
          `import posthog from "posthog-js";`,
          `export class AnalyticsClient {`,
          `  track(name: string, props?: object) { posthog.capture(name, props); }`,
          `}`,
        ].join("\n"),
        "src/client.ts": [
          `import { PostHog } from "posthog-node";`,
          `import { AnalyticsClient } from "./analytics";`,
          `const client = new PostHog("key");`,
          `export const getPostHog = () => client;`,
          `export function makeClient() { return new PostHog("key"); }`,
          `export function getClient() { return new AnalyticsClient(); }`,
          `const shared = new AnalyticsClient();`,
          `export const sharedClient = () => shared;`,
          `export const passThrough = (shared: unknown) => shared;`,
        ].join("\n"),
        "src/use.ts": [
          `import { getPostHog, makeClient, getClient, sharedClient, passThrough } from "./client";`,
          `const moduleClient = getClient();`,
          `export function run(userId: string) {`,
          `  getPostHog().capture({ distinctId: userId, event: "via getter" });`,
          `  const ph = makeClient();`,
          `  ph.capture({ distinctId: userId, event: "via factory" });`,
          `  const c = getClient();`,
          `  c.track("via class factory");`,
          `  sharedClient().track("via shared instance");`,
          `  moduleClient.track("via module-level result");`,
          `  passThrough({}).track("not a client");`,
          `}`,
        ].join("\n"),
      },
    });
    const use = r.calls.filter((c) => c.location.file === "src/use.ts");
    expect(use.map((c) => [eventNames({ ...r, calls: [c] })[0], c.via, c.destinations])).toEqual([
      ["via getter", [], ["posthog"]],
      ["via factory", [], ["posthog"]],
      ["via class factory", ["AnalyticsClient.track"], ["posthog"]],
      ["via shared instance", ["AnalyticsClient.track"], ["posthog"]],
      ["via module-level result", ["AnalyticsClient.track"], ["posthog"]],
    ]);
  });
});

describe("event objects chosen by a conditional, and replayed queues", () => {
  it("lists the names of a conditional between two event objects", async () => {
    const r = await extractInline("alt-objects", {
      app: {
        "src/telemetry.ts": [
          `import { PostHog } from "posthog-node";`,
          `export enum PostHogEventTypes { DelegationSet = "Delegation Set", DelegationDeleted = "Delegation Deleted" }`,
          `const client = new PostHog("key");`,
          `export function emit(req: { userId: string }, event: { event: PostHogEventTypes; properties?: object }) {`,
          `  client.capture({ distinctId: req.userId, ...event });`,
          `}`,
        ].join("\n"),
        "src/router.ts": [
          `import { emit, PostHogEventTypes } from "./telemetry";`,
          `declare function load(): { event: PostHogEventTypes };`,
          `export function save(req: { userId: string }, saved: boolean) {`,
          `  emit(req, saved ? { event: PostHogEventTypes.DelegationSet, properties: { a: 1 } } : { event: PostHogEventTypes.DelegationDeleted });`,
          `  const other = load();`,
          `  emit(req, saved ? { event: PostHogEventTypes.DelegationSet } : other);`,
          `}`,
        ].join("\n"),
      },
    });
    const router = r.calls.filter((c) => c.location.file === "src/router.ts");
    // Partly unknown (`: other`), it stays dynamic without a partial list.
    expect(router.map((c) => [c.event.kind, c.event.kind === "dynamic" ? c.event.alternatives : "n/a"])).toEqual([
      ["dynamic", ["Delegation Deleted", "Delegation Set"]],
      ["dynamic", undefined],
    ]);
  });

  it("leaves out a wrapper replaying its own queue, whose callers are the call sites", async () => {
    const r = await extractInline("queue-replay", {
      app: {
        "src/segment.ts": [
          `import { AnalyticsBrowser } from "@segment/analytics-next";`,
          `export class SegmentSingleton {`,
          `  private queue: { name: string; data: object }[] = [];`,
          `  private analytics?: AnalyticsBrowser;`,
          `  private flush() {`,
          `    while (this.queue.length > 0) {`,
          `      const event = this.queue.shift();`,
          `      if (event) this.track(event.name, event.data);`,
          `    }`,
          `  }`,
          `  track(name: string, data: object) {`,
          `    if (!this.analytics) { this.queue.push({ name, data }); return; }`,
          `    this.analytics.track(name, data);`,
          `  }`,
          `}`,
          `export const segment = new SegmentSingleton();`,
          `segment.track("Page loaded", { a: 1 });`,
        ].join("\n"),
      },
    });
    expect(eventNames(r)).toEqual(["Page loaded"]);
  });
});

describe("declared one-word callees and anonymous factory functions", () => {
  const files = {
    "src/useCapture.ts": [
      `import posthog from "posthog-js";`,
      `export function useCapture() {`,
      `  return (event: string, properties?: object) => posthog.capture(event, properties);`,
      `}`,
    ].join("\n"),
    "src/Page.tsx": [
      `import { useCapture } from "./useCapture";`,
      `export function Page() {`,
      `  const capture = useCapture();`,
      `  capture("page:opened");`,
      `  return null;`,
      `}`,
    ].join("\n"),
    "src/gestures.ts": [
      `const captured: unknown[] = [];`,
      `function capture(element: unknown, pointerId: string) { captured.push([element, pointerId]); }`,
      `export const onDown = () => capture("pointer-down", "pointer-1");`,
    ].join("\n"),
  };
  const declared = { wrappers: [{ callee: "capture", event: { arg: 0 } }] };

  it("leave out a same-named local function that sends nothing when the name is a factory's tracking function", async () => {
    const r = await extractInline("bare-anonymous", { app: files }, declared);
    expect(eventNames(r)).toEqual(["page:opened"]);
    expect(r.diagnostics.notes.some((n) => n.includes("declared `capture` left out"))).toBe(true);
  });

  it("keep it when nothing else of that name tracks, since the declaration then means that function", async () => {
    const { "src/Page.tsx": _page, ...rest } = files;
    const r = await extractInline("bare-only-local", { app: rest }, declared);
    expect(r.calls.map((c) => [c.location.file, c.callee])).toEqual([["src/gestures.ts", "capture"]]);
  });
});
