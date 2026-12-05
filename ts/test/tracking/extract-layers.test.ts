import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { candidateWrappers, extractCalls, extractCallsWithDiagnostics, type ExtractResult } from "../../src/tracking/extract/index.js";
import { listRepoFiles } from "../../src/tracking/extract/files.js";
import type { AuditConfig, RepoCoverage, TrackingCall } from "../../src/tracking/types.js";

let tmp: string;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "eyd-layers-"));
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function writeRepos(name: string, repos: Record<string, Record<string, string>>): Promise<AuditConfig["repos"]> {
  const list: AuditConfig["repos"] = [];
  for (const [repo, files] of Object.entries(repos)) {
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(tmp, name, repo, ...rel.split("/"));
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, text);
    }
    list.push({ name: repo, path: path.join(tmp, name, repo) });
  }
  return list;
}

async function extract(name: string, repos: Record<string, Record<string, string>>, overrides: Partial<AuditConfig> = {}): Promise<ExtractResult> {
  return extractCallsWithDiagnostics({ repos: await writeRepos(name, repos), wrappers: [], destinations: {}, includeTests: false, ...overrides });
}

const nameOf = (c: TrackingCall) =>
  c.event.kind === "literal" ? c.event.name : c.event.kind === "reference" ? (c.event.name ?? c.event.expression) : c.event.kind === "template" ? c.event.pattern : c.event.expression;
const sites = (r: ExtractResult) => r.calls.map((c) => [c.location.file, nameOf(c)]);
const coverage = (r: ExtractResult, repo = "app"): RepoCoverage => r.coverage.find((c) => c.repo === repo)!;
const candidates = (r: ExtractResult, repo = "app") => coverage(r, repo).candidateWrappers.map((c) => [c.callee, c.callSites]);

/**
 * Events published through a registry of processors, one of which posts them to the backend's analytics endpoint: no
 * SDK anywhere, and no wrapper declared.
 */
const publisherRepo = {
  "src/types.ts": [
    `export enum Event { ACCOUNT_CREATED = "account:created", ACCOUNT_DELETED = "account:deleted" }`,
    `export enum EventPublishType { PANEL_OPENED = "panel_opened" }`,
    `export interface EventProcessor { processEvent(event: Event, identity: object, properties: any): Promise<void> }`,
  ].join("\n"),
  "src/api.ts": [
    `export default class API {`,
    `  constructor(private host: string) {}`,
    `  async post(url: string, options: { headers?: object; body?: unknown }) { return fetch(this.host + url, { method: "POST", body: JSON.stringify(options.body) }); }`,
    `}`,
  ].join("\n"),
  "src/processors/Processors.ts": [
    `import { Event, EventProcessor } from "../types";`,
    `export default class Processor implements EventProcessor {`,
    `  processors: EventProcessor[] = [];`,
    `  constructor(processors: EventProcessor[]) { this.processors = processors; }`,
    `  async processEvent(event: Event, identity: object, properties: any) {`,
    `    for (const eventProcessor of this.processors) await eventProcessor.processEvent(event, identity, properties);`,
    `  }`,
    `}`,
  ].join("\n"),
  "src/processors/BrokerProcessor.ts": [
    `import API from "../api";`,
    `import { Event, EventProcessor } from "../types";`,
    `const api = new API("https://accounts.example.com");`,
    `export default class BrokerProcessor implements EventProcessor {`,
    `  async processEvent(event: Event, identity: object, properties: Record<string, unknown>) {`,
    `    const payload = { type: event, identity, properties: { ...properties, version: "1.0" } };`,
    `    await api.post("/api/v2/analytics/event", { headers: {}, body: payload });`,
    `  }`,
    `}`,
  ].join("\n"),
  "src/processors/LoggingProcessor.ts": [
    `import { Event, EventProcessor } from "../types";`,
    `export default class LoggingProcessor implements EventProcessor {`,
    `  async processEvent(event: Event, identity: object, properties: any) { console.log(event, properties); }`,
    `}`,
  ].join("\n"),
  "src/processors/index.ts": [
    `import Processors from "./Processors";`,
    `import BrokerProcessor from "./BrokerProcessor";`,
    `import LoggingProcessor from "./LoggingProcessor";`,
    `export const processors = new Processors([new LoggingProcessor(), new BrokerProcessor()]);`,
  ].join("\n"),
  "src/events.ts": [
    `import { Event } from "./types";`,
    `import { processors } from "./processors";`,
    `export const publishEvent = async (event: Event, properties: any) => {`,
    `  await processors.processEvent(event, { id: "me" }, properties);`,
    `};`,
  ].join("\n"),
  "src/publishers/account.ts": [
    `import { publishEvent } from "../events";`,
    `import { Event } from "../types";`,
    `export async function created(tenantId: string) {`,
    `  const properties = { tenantId };`,
    `  await publishEvent(Event.ACCOUNT_CREATED, properties);`,
    `}`,
    `export async function deleted(tenantId: string) {`,
    `  await publishEvent(Event.ACCOUNT_DELETED, { tenantId, hard: true });`,
    `}`,
  ].join("\n"),
};

describe("layered publishers, found without declared wrappers", () => {
  it("follows an event through a registry of typed processors to the one that posts it to an analytics endpoint", async () => {
    const r = await extract("registry", { app: publisherRepo });
    expect(sites(r)).toEqual([
      ["src/publishers/account.ts", "account:created"],
      ["src/publishers/account.ts", "account:deleted"],
    ]);
    const [created, deleted] = r.calls;
    expect(created!.via).toEqual(["publishEvent", "Processor.processEvent", "BrokerProcessor.processEvent"]);
    // The endpoint forwards to whatever the backend sends to: no destination is claimed.
    expect(created!.destinations).toEqual([]);
    expect(created!.properties).toEqual([
      { name: "tenantId", valueKind: "unknown" },
      { name: "version", valueKind: "string", literal: "1.0", addedBy: "BrokerProcessor.processEvent" },
    ]);
    expect(deleted!.properties.map((p) => p.name)).toEqual(["tenantId", "hard", "version"]);
    expect(coverage(r).candidateWrappers).toEqual([]);
  });

  it("does not take a call passing another enum's member for a wrapper that declares its event parameter's enum", async () => {
    const r = await extract("other-enum", {
      app: {
        ...publisherRepo,
        "src/client.ts": [
          `import { EventPublishType } from "./types";`,
          `import { API } from "./frontend";`,
          `export const opened = () => API.publishEvent(EventPublishType.PANEL_OPENED);`,
        ].join("\n"),
        "src/frontend.ts": `export const API: any = {};\n`,
      },
    });
    expect(sites(r).map(([file]) => file)).not.toContain("src/client.ts");
  });

  it("reads registries iterated with forEach, a Map's get and Object.values of a Record", async () => {
    const r = await extract("collections", {
      app: {
        "src/handlers.ts": [
          `import posthog from "posthog-js";`,
          `export interface Handler { handle(name: string, props?: object): void }`,
          `export class PosthogHandler implements Handler { handle(name: string, props?: object) { posthog.capture(name, props); } }`,
          `export class NoopHandler implements Handler { handle(name: string) { return name; } }`,
        ].join("\n"),
        "src/hub.ts": [
          `import type { Handler } from "./handlers";`,
          `export class Hub {`,
          `  private list: Handler[] = [];`,
          `  private byKind = new Map<string, Handler>();`,
          `  private byName: Record<string, Handler> = {};`,
          `  all(name: string, props?: object) { this.list.forEach((h) => h.handle(name, props)); }`,
          `  one(kind: string, name: string) { this.byKind.get(kind)?.handle(name); }`,
          `  each(name: string) { Object.values(this.byName).forEach((h) => h.handle(name)); }`,
          `}`,
          `export const hub = new Hub();`,
        ].join("\n"),
        "src/use.ts": [
          `import { hub } from "./hub";`,
          `hub.all("List Event", { plan: "pro" });`,
          `hub.one("web", "Map Event");`,
          `hub.each("Record Event");`,
        ].join("\n"),
      },
    });
    expect(sites(r)).toEqual([
      ["src/use.ts", "List Event"],
      ["src/use.ts", "Map Event"],
      ["src/use.ts", "Record Event"],
    ]);
    expect(r.calls[0]!.via).toEqual(["Hub.all", "PosthogHandler.handle"]);
    expect(r.calls[0]!.destinations).toEqual(["posthog"]);
  });

  it("binds a publisher typed by an interface to the implementation that sends", async () => {
    const r = await extract("interface", {
      app: {
        "src/publisher.ts": [
          `import posthog from "posthog-js";`,
          `export interface Publisher { publish(event: string, props?: object): void }`,
          `export class PosthogPublisher implements Publisher { publish(event: string, props?: object) { posthog.capture(event, props); } }`,
        ].join("\n"),
        "src/service.ts": [
          `import type { Publisher } from "./publisher";`,
          `export class Service {`,
          `  constructor(private readonly publisher: Publisher) {}`,
          `  save() { this.publisher.publish("Document Saved", { pages: 2 }); }`,
          `}`,
        ].join("\n"),
      },
    });
    expect(sites(r)).toEqual([["src/service.ts", "Document Saved"]]);
    expect(r.calls[0]!.via).toEqual(["PosthogPublisher.publish"]);
  });
});

describe("analytics endpoints", () => {
  it("reads fetch, sendBeacon and client.post requests with an event-shaped body to an analytics URL", async () => {
    const r = await extract("http", {
      app: {
        "src/telemetry.ts": [
          `const BASE = "https://example.com";`,
          `export function trackOnPageHide(event: { name: string }, properties: object) {`,
          "  void fetch(`${BASE}/telemetry/page-hide`, { method: \"POST\", keepalive: true, body: JSON.stringify({ event: event.name, properties }) });",
          `}`,
          `export function beacon(name: string) { navigator.sendBeacon("/api/track", JSON.stringify({ event: name })); }`,
          `export function report(client: { post(url: string, data: object): void }, eventName: string, props: object) {`,
          `  client.post("/v1/analytics", { eventName, ...props });`,
          `}`,
        ].join("\n"),
        "src/use.ts": [
          `import { beacon, report, trackOnPageHide } from "./telemetry";`,
          `trackOnPageHide({ name: "Page Left" }, { seconds: 3 });`,
          `beacon("Tab Hidden");`,
          `report(api, "Report Sent", { rows: 1 });`,
          `fetch("/api/analytics/collect", { method: "POST", body: JSON.stringify({ event: "Direct Event", properties: { a: 1 } }) });`,
        ].join("\n"),
        // Read for calls only because of the request itself: no SDK or wrapper is named in it.
        "src/direct.ts": `declare const api: { post<T>(url: string, data: object): T };\napi.post<void>("/v1/track", { event: "Typed Post", properties: { b: 2 } });\n`,
      },
    });
    expect(sites(r)).toEqual([
      ["src/direct.ts", "Typed Post"],
      ["src/use.ts", "Page Left"],
      ["src/use.ts", "Tab Hidden"],
      ["src/use.ts", "Report Sent"],
      ["src/use.ts", "Direct Event"],
    ]);
    expect(r.calls.map((c) => c.properties.map((p) => p.name))).toEqual([["b"], ["seconds"], [], ["rows"], ["a"]]);
    expect(r.calls.every((c) => c.destinations.length === 0)).toBe(true);
  });

  it("leaves out requests to other URLs, and bodies whose only name-like key has no properties next to it", async () => {
    const r = await extract("http-not", {
      app: {
        "src/x.ts": [
          `export function rename(name: string) { return fetch("/api/users", { method: "POST", body: JSON.stringify({ event: name }) }); }`,
          `export function query(type: string) { return fetch("/api/analytics/query", { method: "POST", body: JSON.stringify({ type }) }); }`,
          `export function read() { return fetch("/api/analytics/summary"); }`,
          `rename("Signed Up");`,
          `query("bar");`,
          `axios.post("/projects/track-list", { event: "Not An Endpoint" });`,
        ].join("\n"),
      },
    });
    expect(r.calls).toEqual([]);
  });
});

describe("wrapper scope", () => {
  const files = {
    web: { "src/a.ts": `logIt("Web Event");\n` },
    api: { "src/b.ts": `logIt("Api Event");\n` },
  };

  it("applies a declared wrapper only to calls in the repos it names", async () => {
    const wrappers: AuditConfig["wrappers"] = [{ callee: "logIt", event: { arg: 0 }, repos: ["web"] }];
    const r = await extract("scope", files, { wrappers });
    expect(r.calls.map((c) => [c.location.repo, nameOf(c)])).toEqual([["web", "Web Event"]]);
    const all = await extract("scope-all", files, { wrappers: [{ callee: "logIt", event: { arg: 0 } }] });
    expect(all.calls.map((c) => c.location.repo).sort()).toEqual(["api", "web"]);
  });

  it("rejects repos the config doesn't define, naming the wrapper", async () => {
    const repos = await writeRepos("scope-bad", files);
    const config: AuditConfig = { repos, wrappers: [{ callee: "logIt", event: { arg: 0 }, repos: ["web", "mobile"] }], destinations: {}, includeTests: false };
    await expect(extractCalls(config)).rejects.toThrow(/wrappers\.0\.repos: "mobile" is not a configured repo/);
    await expect(extractCalls({ ...config, wrappers: [{ callee: "logIt", event: { arg: 0 }, repos: [] }] })).rejects.toThrow(/wrappers\.0\.repos/);
  });

  it("suggests candidates for their repo, and a one-word callee pinned to the factory its calls got it from", async () => {
    const r = await extract("suggest", {
      app: {
        "src/hooks.ts": `export function useTrack() { return (name: string, props?: object) => console.info(name, props); }\n`,
        "src/a.ts": `import { useTrack } from "./hooks";\nexport function A() { const track = useTrack(); track("Signed Up", { plan: "pro" }); }\n`,
        "src/c.ts": `import { useTrack } from "./hooks";\nexport function C() { const { track } = useTrack(); track("Logged Out"); }\n`,
        "src/other.ts": `function track(name: string) { return name; }\ntrack("Not Tracking");\n`,
      },
    });
    // The `track` of other.ts is another function: a suggestion of its own, without the factory.
    expect(coverage(r).candidateWrappers.map((c) => [c.callSites, c.suggestedWrapper])).toEqual([
      [2, { callee: "track", event: { arg: 0 }, properties: { arg: 1 }, returnedBy: "useTrack", repos: ["app"] }],
      [1, { callee: "track", event: { arg: 0 }, repos: ["app"] }],
    ]);
    // Declared as suggested, it matches the factory's calls and leaves the other `track` alone.
    const [repo] = await writeRepos("suggest", { app: {} });
    const declared = await extractCalls({ repos: [repo!], wrappers: [coverage(r).candidateWrappers[0]!.suggestedWrapper], destinations: {}, includeTests: false });
    expect(declared.map(nameOf)).toEqual(["Signed Up", "Logged Out"]);
  });

  it("groups candidates from several repos into one suggestion for each of them", () => {
    const at = (repo: string, file: string) => ({ location: { repo, file, line: 1, column: 1 }, callee: "trackEvent", arg: 0, receiver: false, second: false });
    const [c] = candidateWrappers([at("web", "a.ts"), at("api", "b.ts")]);
    expect(c!.suggestedWrapper.repos).toEqual(["api", "web"]);
  });
});

describe("look-alike candidates", () => {
  it("leaves out metric recorders and functions that only pass messages to another window or a registered handler", async () => {
    const r = await extract("lookalikes", {
      app: {
        "src/telemetry/metrics.ts": [
          `import { counter } from "../otel";`,
          `export const recordSsoConfigChangeMetric = (p: { action: string }) => counter.add(1, { action: p.action });`,
        ].join("\n"),
        "src/otel.ts": `export const counter = { add(n: number, attrs: object) { return [n, attrs]; } };\n`,
        "src/preview.ts": [
          `type Handler = (name: string, payload?: unknown) => void;`,
          `export class PreviewStore {`,
          `  private handler?: Handler;`,
          `  registerEventHandler(h: Handler) { this.handler = h; }`,
          `  sendEvent(name: string, payload?: unknown) { const handler = this.handler; handler?.(name, payload); }`,
          `  startDrag() { this.sendEvent("dragging-new-component", { dragging: true }); }`,
          `}`,
          `export const previewStore = new PreviewStore();`,
        ].join("\n"),
        "src/frame.ts": [
          `let iframe: HTMLIFrameElement | undefined;`,
          `let sendPreviewEvent: (name: string, payload?: unknown) => void;`,
          `sendPreviewEvent = (name, payload) => { iframe?.contentWindow?.postMessage(JSON.stringify({ name, payload }), "*"); };`,
          `export function done() { sendPreviewEvent("event-completed", 1); }`,
        ].join("\n"),
        "src/use.ts": [
          `import { recordSsoConfigChangeMetric } from "./telemetry/metrics";`,
          `import { previewStore } from "./preview";`,
          `recordSsoConfigChangeMetric({ action: "sso_config_updated" });`,
          `previewStore.sendEvent("builder-state", { a: 1 });`,
        ].join("\n"),
      },
    });
    expect(candidates(r)).toEqual([]);
  });

  it("still suggests a function that passes the name on to code the audit doesn't know", async () => {
    const r = await extract("unknown-sdk", {
      app: {
        "src/track.ts": `import Plausible from "plausible-tracker";\nconst plausible = Plausible();\nexport function trackEvent(name: string) { plausible.trackEvent(name); }\n`,
        "src/use.ts": `import { trackEvent } from "./track";\ntrackEvent("Signed Up");\n`,
      },
    });
    expect(candidates(r)).toEqual([["trackEvent", 1]]);
  });
});

describe("vendored bundles", () => {
  const sneaky = `import posthog from "posthog-js";\nposthog.capture("Must Not Appear");\n`;
  const real = `import posthog from "posthog-js";\nposthog.capture("Real Event");\n`;

  it("skips versioned, minified and vendored-folder scripts, counting each as skipped", async () => {
    const r = await extract("vendored", {
      app: {
        "src/app.ts": real,
        "public/libraries/lodash@4.17.21.js": sneaky,
        "public/libraries/notes.md": "x\n",
        "src/lib/jquery-3.6.0.js": sneaky,
        "src/page.min.js": sneaky,
        "static/vendor/chart.js": sneaky,
        "third_party/sdk/index.ts": sneaky,
        "third_party/sdk/tool.py": "\n",
      },
    });
    expect(sites(r)).toEqual([["src/app.ts", "Real Event"]]);
    expect(r.diagnostics.skipped.filter((s) => s.reason === "vendored bundle").map((s) => s.file).sort()).toEqual([
      "public/libraries/lodash@4.17.21.js",
      "src/lib/jquery-3.6.0.js",
      "src/page.min.js",
      "static/vendor/chart.js",
      "third_party/sdk/index.ts",
    ]);
    // Vendored code is neither scanned nor counted as unsupported first-party code.
    expect(coverage(r)).toMatchObject({ filesScanned: 1, unsupportedFiles: {} });
  });

  it("reads a vendored folder an include glob names, and skips nothing outside the globs", async () => {
    const [repo] = await writeRepos("vendored-include", { app: { "third_party/sdk/index.ts": real, "src/x.min.js": sneaky, "src/a.ts": real } });
    const files = await listRepoFiles(repo!.path, ["third_party/**"]);
    expect(files.scanned.map((f) => f.rel)).toEqual(["third_party/sdk/index.ts"]);
    expect(files.skipped).toEqual([]);
  });
});
