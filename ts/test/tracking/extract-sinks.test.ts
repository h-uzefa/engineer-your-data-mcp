import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseSuppression } from "../../src/tracking/extract/analyze.js";
import { extractCallsWithDiagnostics, type ExtractResult } from "../../src/tracking/extract/index.js";
import type { AuditConfig, TrackingCall } from "../../src/tracking/types.js";

let tmp: string;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "eyd-sinks-"));
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function extract(name: string, files: Record<string, string>, overrides: Partial<AuditConfig> = {}): Promise<ExtractResult> {
  const root = path.join(tmp, name);
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, text);
  }
  return extractCallsWithDiagnostics({ repos: [{ name: "app", path: root }], wrappers: [], destinations: {}, includeTests: false, ...overrides });
}

const nameOf = (c: TrackingCall) => (c.event.kind === "literal" || c.event.kind === "reference" ? c.event.name : c.event.kind === "template" ? c.event.pattern : c.event.expression);
const summary = (c: TrackingCall) => ({ line: c.location.line, name: nameOf(c), destinations: c.destinations, props: c.properties.map((p) => p.name) });

describe("SDK sinks added for GTM, Firebase, Snowplow, Braze and Vercel", () => {
  it("reads dataLayer.push objects with an event key, and nothing else pushed to it", async () => {
    const r = await extract("gtm", {
      "src/a.ts": [
        `window.dataLayer.push({ event: "signup_completed", plan: "pro" });`,
        `dataLayer.push({ ecommerce: null });`,
        `window.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });`,
        `const dl = (window.dataLayer = window.dataLayer || []);`,
        `dl.push({ event: "via_local", step: 2 });`,
        `const list: string[] = [];`,
        `list.push("not an event");`,
        `export function pushEvent(event: string, data: Record<string, unknown>) { window.dataLayer?.push({ event, ...data }); }`,
        `pushEvent("from_wrapper", { source: "nav" });`,
      ].join("\n"),
    });
    expect(r.calls.map(summary)).toEqual([
      { line: 1, name: "signup_completed", destinations: ["gtm"], props: ["plan"] },
      { line: 5, name: "via_local", destinations: ["gtm"], props: ["step"] },
      { line: 9, name: "from_wrapper", destinations: ["gtm"], props: ["source"] },
    ]);
  });

  it("reads Firebase's modular logEvent(analytics, name, params) and React Native's analytics().logEvent(name, params)", async () => {
    const r = await extract("firebase", {
      "src/web.ts": [
        `import { getAnalytics, logEvent } from "firebase/analytics";`,
        `const analytics = getAnalytics();`,
        `logEvent(analytics, "purchase", { value: 9.99 });`,
      ].join("\n"),
      "src/native.ts": [`import analytics from "@react-native-firebase/analytics";`, `analytics().logEvent("screen_opened", { screen: "home" });`].join("\n"),
    });
    expect(r.calls.map(summary)).toEqual([
      { line: 2, name: "screen_opened", destinations: ["firebase"], props: ["screen"] },
      { line: 3, name: "purchase", destinations: ["firebase"], props: ["value"] },
    ]);
  });

  it("names Snowplow structured events by their action and self-describing events by their schema", async () => {
    const r = await extract("snowplow", {
      "src/a.ts": [
        `import { trackStructEvent, trackSelfDescribingEvent } from "@snowplow/browser-tracker";`,
        `trackStructEvent({ category: "video", action: "play", label: "intro" });`,
        `trackSelfDescribingEvent({ event: { schema: "iglu:com.acme/signed_up/jsonschema/1-0-0", data: { plan: "pro" } } });`,
        `import { newTracker } from "@snowplow/react-native-tracker";`,
        `const tracker = newTracker({ namespace: "n" });`,
        `tracker.trackSelfDescribingEvent({ schema: "iglu:com.acme/link_clicked/jsonschema/1-0-0", data: { href: "/" } });`,
        `tracker.trackStructuredEvent({ category: "nav", action: "open_menu" });`,
      ].join("\n"),
    });
    expect(r.calls.map(summary)).toEqual([
      { line: 2, name: "play", destinations: ["snowplow"], props: ["category", "label"] },
      { line: 3, name: "signed_up", destinations: ["snowplow"], props: ["plan"] },
      { line: 6, name: "link_clicked", destinations: ["snowplow"], props: ["href"] },
      { line: 7, name: "open_menu", destinations: ["snowplow"], props: ["category"] },
    ]);
  });

  it("follows the schema name through a wrapper forwarding a self-describing event's schema", async () => {
    const r = await extract("snowplow-wrapper", {
      "src/a.ts": [
        `import { trackSelfDescribingEvent } from "@snowplow/browser-tracker";`,
        `export function sendSchema(schema: string, data: object) { trackSelfDescribingEvent({ event: { schema, data } }); }`,
        `sendSchema("iglu:com.acme/checkout_started/jsonschema/1-0-0", { items: 2 });`,
      ].join("\n"),
    });
    expect(r.calls.map(summary)).toEqual([{ line: 3, name: "checkout_started", destinations: ["snowplow"], props: ["items"] }]);
  });

  it("reads Braze's logCustomEvent and Vercel's track, from the browser and the server packages", async () => {
    const r = await extract("braze-vercel", {
      "src/a.ts": [
        `import * as braze from "@braze/web-sdk";`,
        `import { logCustomEvent } from "@braze/web-sdk";`,
        `braze.logCustomEvent("Upgraded", { plan: "pro" });`,
        `logCustomEvent("Downgraded");`,
      ].join("\n"),
      "src/b.ts": [
        `import { track } from "@vercel/analytics";`,
        `import { track as serverTrack } from "@vercel/analytics/server";`,
        `track("Signup", { plan: "free" });`,
        `export async function action() { await serverTrack("Server Signup", { region: "eu" }); }`,
      ].join("\n"),
    });
    expect(r.calls.map(summary)).toEqual([
      { line: 3, name: "Upgraded", destinations: ["braze"], props: ["plan"] },
      { line: 4, name: "Downgraded", destinations: ["braze"], props: [] },
      { line: 3, name: "Signup", destinations: ["vercel"], props: ["plan"] },
      { line: 4, name: "Server Signup", destinations: ["vercel"], props: ["region"] },
    ]);
  });

  it("does not take a same-named function from another package for a sink", async () => {
    const r = await extract("not-sinks", {
      "src/a.ts": [`import { track } from "./local";`, `import { logEvent } from "./log";`, `track("Local One");`, `logEvent(null, "Not Firebase", {});`].join("\n"),
      "src/local.ts": `export function track(n: string) { return n; }\n`,
      "src/log.ts": `export function logEvent(_a: unknown, n: string, _p: object) { return n; }\n`,
    });
    expect(r.calls).toEqual([]);
  });
});

describe("per-event helpers (Segment Typewriter, Avo Codegen, one-call functions)", () => {
  const typewriter = [
    `/**`,
    ` * This client was automatically generated by Segment Typewriter. ** Do Not Edit **`,
    ` */`,
    `const analytics = () => (window as any).analytics;`,
    `export function orderCompleted(props: { orderId: string; total: number }, options?: object): void {`,
    `  const a = analytics();`,
    `  if (a) {`,
    `    a.track("Order Completed", props || {}, options);`,
    `  }`,
    `}`,
    `export function productViewed(props: { sku: string }): void {`,
    `  const a = analytics();`,
    `  if (a) a.track("Product Viewed", props || {});`,
    `}`,
    `export default { orderCompleted, productViewed };`,
  ].join("\n");

  it("reports the callers of a generated helper as call sites of its event, instead of its body", async () => {
    const r = await extract("typewriter", {
      "src/analytics/index.ts": typewriter,
      "src/checkout.ts": [
        `import typewriter from "./analytics";`,
        `import { orderCompleted as completed } from "./analytics";`,
        `typewriter.orderCompleted({ orderId: "o-1", total: 3 });`,
        `export function done(id: string) { completed({ orderId: id, total: 0 }); }`,
      ].join("\n"),
    });
    const sites = r.calls.map((c) => ({ file: c.location.file, line: c.location.line, callee: c.callee, event: c.event, props: c.properties }));
    expect(sites).toEqual([
      // productViewed is never called: its own call stays, so the event is still known to be sent.
      { file: "src/analytics/index.ts", line: 13, callee: "a.track", event: { kind: "literal", name: "Product Viewed" }, props: [] },
      {
        file: "src/checkout.ts",
        line: 3,
        callee: "typewriter.orderCompleted",
        event: { kind: "reference", expression: "(sent by orderCompleted)", name: "Order Completed", definedAt: { repo: "app", file: "src/analytics/index.ts", line: 8, column: 13 } },
        props: [
          { name: "orderId", valueKind: "string", literal: "o-1" },
          { name: "total", valueKind: "number", literal: 3 },
        ],
      },
      {
        file: "src/checkout.ts",
        line: 4,
        callee: "completed",
        event: expect.objectContaining({ name: "Order Completed" }),
        props: [
          { name: "orderId", valueKind: "unknown" },
          { name: "total", valueKind: "number", literal: 0 },
        ],
      },
    ]);
    expect(r.calls[1]).toMatchObject({ via: ["orderCompleted"], destinations: ["segment"], propertiesOpen: false });
    expect(r.diagnostics.wrappers.filter((w) => w.sends).map((w) => [w.name, w.sends])).toEqual([
      ["orderCompleted", "Order Completed"],
      ["productViewed", "Product Viewed"],
    ]);
  });

  it("maps the keys an Avo-style helper writes from its parameters onto each caller's argument", async () => {
    const r = await extract("avo", {
      "src/Avo.ts": [
        `// Generated by Avo VERSION 1.0.0, PLEASE EDIT WITH CARE`,
        `import posthog from "posthog-js";`,
        `export function signupCompleted({ userEmail_, plan }: { userEmail_: string; plan: string }) {`,
        `  if (!userEmail_) console.warn("missing email");`,
        `  posthog.capture("Signup Completed", { "User Email": userEmail_, Plan: plan, Source: "web" });`,
        `}`,
        `export function appOpened() {`,
        `  posthog.capture("App Opened", {});`,
        `}`,
      ].join("\n"),
      "src/use.ts": [`import * as Avo from "./Avo";`, `Avo.signupCompleted({ userEmail_: "a@b.c", plan: "pro" });`, `Avo.appOpened();`].join("\n"),
    });
    expect(r.calls.map((c) => [c.location.file, c.location.line, nameOf(c), c.properties])).toEqual([
      [
        "src/use.ts",
        2,
        "Signup Completed",
        [
          { name: "User Email", valueKind: "string", literal: "a@b.c" },
          { name: "Plan", valueKind: "string", literal: "pro" },
          { name: "Source", valueKind: "string", literal: "web" },
        ],
      ],
      ["src/use.ts", 3, "App Opened", []],
    ]);
  });

  it("treats a one-call function forwarding its parameter as a helper in app code too", async () => {
    const r = await extract("one-call", {
      "src/track.ts": [
        `import posthog from "posthog-js";`,
        `export const trackSignup = (props: Record<string, unknown>) => posthog.capture("Signed Up", props);`,
        `export function trackInvite(props: object) {`,
        `  return posthog.capture("Invited", { ...props, channel: "email" });`,
        `}`,
      ].join("\n"),
      "src/use.ts": [`import { trackSignup, trackInvite } from "./track";`, `trackSignup({ plan: "pro" });`, `trackSignup({ plan: "free" });`, `trackInvite({ role: "admin" });`].join("\n"),
    });
    expect(r.calls.map((c) => [c.location.file, c.location.line, nameOf(c), c.properties.map((p) => p.name)])).toEqual([
      ["src/use.ts", 2, "Signed Up", ["plan"]],
      ["src/use.ts", 3, "Signed Up", ["plan"]],
      ["src/use.ts", 4, "Invited", ["role", "channel"]],
    ]);
  });

  it("leaves ordinary functions that send a fixed event at their own call site", async () => {
    const r = await extract("not-helpers", {
      "src/a.ts": [
        `import posthog from "posthog-js";`,
        `export function onCheckout(cart: { items: unknown[] }) {`,
        `  validate(cart);`,
        `  posthog.capture("Checkout Started", cart);`,
        `}`,
        `export const projectCreated = ({ id }: { id: string }) => posthog.capture("Project Created", { project_id: id });`,
        `function validate(_c: unknown) {}`,
      ].join("\n"),
      "src/b.ts": [`import { onCheckout, projectCreated } from "./a";`, `onCheckout({ items: [] });`, `projectCreated({ id: "p" });`].join("\n"),
    });
    expect(r.calls.map((c) => [c.location.file, c.location.line, nameOf(c)])).toEqual([
      ["src/a.ts", 4, "Checkout Started"],
      ["src/a.ts", 6, "Project Created"],
    ]);
  });
});

describe("tracking-audit-ignore comments", () => {
  it("sets suppress from a comment on the call's line or alone on the line above, in every comment form", async () => {
    const r = await extract("suppress", {
      "src/a.tsx": [
        `import posthog from "posthog-js";`,
        `// tracking-audit-ignore`,
        `posthog.capture("All Rules");`,
        `posthog.capture("Same Line"); // tracking-audit-ignore naming_convention, unplanned_event`,
        `posthog.capture("Next Line Not Silenced");`,
        `/* tracking-audit-ignore near_duplicate_names */`,
        `posthog.capture("Block");`,
        `posthog.capture("Plain");`,
        `export const View = () => (`,
        `  <div>`,
        `    {/* tracking-audit-ignore unplanned_event */}`,
        `    <button onClick={() => posthog.capture("From Jsx")} />`,
        `  </div>`,
        `);`,
        `// tracking-audit-ignore unplanned_event -- legacy name kept for dashboards`,
        `posthog.capture("With Reason");`,
      ].join("\n"),
    });
    expect(r.calls.map((c) => [nameOf(c), c.suppress])).toEqual([
      ["All Rules", ["*"]],
      ["Same Line", ["naming_convention", "unplanned_event"]],
      ["Next Line Not Silenced", undefined],
      ["Block", ["near_duplicate_names"]],
      ["Plain", undefined],
      ["From Jsx", ["unplanned_event"]],
      ["With Reason", ["unplanned_event"]],
    ]);
    expect(r.diagnostics.warnings).toEqual([]);
  });

  it("reports names that are not rules, and silences nothing when none is", async () => {
    const r = await extract("suppress-typo", {
      "src/a.ts": [
        `import posthog from "posthog-js";`,
        `// tracking-audit-ignore naming_convnetion`,
        `posthog.capture("Typo");`,
        `// tracking-audit-ignore unplanned_event, made_up`,
        `posthog.capture("Partly");`,
      ].join("\n"),
    });
    expect(r.calls.map((c) => [nameOf(c), c.suppress])).toEqual([
      ["Typo", undefined],
      ["Partly", ["unplanned_event"]],
    ]);
    expect(r.diagnostics.warnings).toEqual([
      "app/src/a.ts:2: tracking-audit-ignore names `naming_convnetion`, which is not a rule; the comment silences nothing",
      "app/src/a.ts:4: tracking-audit-ignore names `made_up`, which is not a rule",
    ]);
  });

  it("parses the comment text", () => {
    expect(parseSuppression(" tracking-audit-ignore")).toEqual({ rules: ["*"], unknown: [] });
    expect(parseSuppression("* tracking-audit-ignore naming_convention,unplanned_event ")).toEqual({ rules: ["naming_convention", "unplanned_event"], unknown: [] });
    expect(parseSuppression(" eslint-disable-line")).toBeUndefined();
    expect(parseSuppression(" tracking-audit-ignored")).toBeUndefined();
  });
});

describe("resolvePackages", () => {
  const files = {
    "package.json": JSON.stringify({ name: "app", private: true }),
    "src/a.ts": [
      `import posthog from "posthog-js";`,
      `import { EVENTS } from "@acme/events";`,
      `import { SIGNED_OUT, Flow } from "@acme/typed-events";`,
      `posthog.capture(EVENTS.SIGNED_UP);`,
      `posthog.capture(SIGNED_OUT);`,
      `posthog.capture(Flow.Started);`,
    ].join("\n"),
    // Source shipped next to the build: read in preference to it.
    "node_modules/@acme/events/package.json": JSON.stringify({ name: "@acme/events", exports: { ".": { import: "./dist/index.mjs", types: "./dist/index.d.ts" } } }),
    "node_modules/@acme/events/dist/index.mjs": `export const EVENTS = { SIGNED_UP: "From Build" };\nposthog.capture("Never Scanned");\n`,
    "node_modules/@acme/events/src/index.ts": `export { EVENTS } from "./events";\n`,
    "node_modules/@acme/events/src/events.ts": `export const EVENTS = { SIGNED_UP: "Signed Up" } as const;\n`,
    // Declarations only: constants and enums are still there.
    "node_modules/@acme/typed-events/package.json": JSON.stringify({ name: "@acme/typed-events", types: "lib/index.d.ts" }),
    "node_modules/@acme/typed-events/lib/index.d.ts": `export declare const SIGNED_OUT = "Signed Out";\nexport * from "./flow";\n`,
    "node_modules/@acme/typed-events/lib/flow.d.ts": `export declare enum Flow { Started = "Flow Started" }\n`,
  };

  it("resolves constants imported from listed packages, reading their source and never scanning them for calls", async () => {
    const r = await extract("resolve", files, { resolvePackages: ["@acme/events", "@acme/typed-events", "@acme/missing"] });
    expect(r.calls.map((c) => [c.location.file, c.event])).toEqual([
      ["src/a.ts", { kind: "reference", expression: "EVENTS.SIGNED_UP", name: "Signed Up", definedAt: { repo: "app", file: "node_modules/@acme/events/src/events.ts", line: 1, column: 36 } }],
      ["src/a.ts", { kind: "reference", expression: "SIGNED_OUT", name: "Signed Out", definedAt: expect.objectContaining({ file: "node_modules/@acme/typed-events/lib/index.d.ts" }) }],
      ["src/a.ts", { kind: "reference", expression: "Flow.Started", name: "Flow Started", definedAt: expect.objectContaining({ file: "node_modules/@acme/typed-events/lib/flow.d.ts" }) }],
    ]);
    expect(r.diagnostics.warnings).toEqual(['Repo "app": resolvePackages lists @acme/missing, which is not installed under its node_modules']);
  });

  it("leaves them unresolved when the package is not listed", async () => {
    const r = await extract("resolve", files);
    expect(r.calls.map((c) => c.event)).toEqual([
      { kind: "reference", expression: "EVENTS.SIGNED_UP" },
      { kind: "reference", expression: "SIGNED_OUT" },
      { kind: "reference", expression: "Flow.Started" },
    ]);
  });
});

describe("review fixes", () => {
  it("keeps addedBy at a helper's callers for keys the wrapper it calls adds, and none for the helper's own keys", async () => {
    const r = await extract("helper-added", {
      "src/telemetry.ts": [
        `import posthog from "posthog-js";`,
        `export function track(name: string, props: Record<string, unknown>) { posthog.capture(name, { ...props, app_version: "1.2" }); }`,
      ].join("\n"),
      "src/helpers.ts": [
        `import { track } from "./telemetry";`,
        `export const trackSignedUp = (props: { plan: string }) => track("Signed Up", { ...props, channel: "web" });`,
        `export const trackSignedUpAgain = (props: { plan: string }) => trackSignedUp(props);`,
      ].join("\n"),
      "src/use.ts": [`import { trackSignedUp, trackSignedUpAgain } from "./helpers";`, `trackSignedUp({ plan: "pro" });`, `trackSignedUpAgain({ plan: "free" });`].join("\n"),
    });
    const expected = (plan: string) => [
      { name: "plan", valueKind: "string", literal: plan },
      { name: "channel", valueKind: "string", literal: "web" },
      { name: "app_version", valueKind: "string", literal: "1.2", addedBy: "track" },
    ];
    expect(r.calls.map((c) => [c.location.file, c.location.line, nameOf(c), c.properties])).toEqual([
      ["src/use.ts", 2, "Signed Up", expected("pro")],
      ["src/use.ts", 3, "Signed Up", expected("free")],
    ]);
  });

  it("does not take a function building its own properties from a parameter's fields for a helper, even with a conditional spread", async () => {
    const r = await extract("helper-guard", {
      "src/a.ts": [
        `import posthog from "posthog-js";`,
        `export function variableCreated({ user, projectId }: { user: { id: string }; projectId?: string }) {`,
        `  posthog.capture("Variable Created", { user_id: user.id, ...(projectId && { project_id: projectId }) });`,
        `}`,
        `export const blockTracked = (action: string, presetId?: string) => posthog.capture("Block", { action, ...(presetId && { presetId }) });`,
        `export const opened = (props?: Record<string, unknown>) => posthog.capture("Opened", props ?? {});`,
        `export const closed = (props?: Record<string, unknown>) => posthog.capture("Closed", { ...(props || {}), at: "x" });`,
      ].join("\n"),
      "src/b.ts": [
        `import { variableCreated, blockTracked, opened, closed } from "./a";`,
        `variableCreated({ user: { id: "1" }, projectId: "p" });`,
        `blockTracked("save", "p1");`,
        `opened({ from: "menu" });`,
        `closed({ from: "menu" });`,
      ].join("\n"),
    });
    expect(r.calls.map((c) => [c.location.file, c.location.line, nameOf(c)])).toEqual([
      ["src/a.ts", 3, "Variable Created"],
      ["src/a.ts", 5, "Block"],
      ["src/b.ts", 4, "Opened"],
      ["src/b.ts", 5, "Closed"],
    ]);
  });

  it("reads the rule list after a colon, an equals sign or in parentheses instead of silencing every rule", () => {
    expect(parseSuppression(" tracking-audit-ignore: naming_convention")).toEqual({ rules: ["naming_convention"], unknown: [] });
    expect(parseSuppression(" tracking-audit-ignore=naming_convention,unplanned_event")).toEqual({ rules: ["naming_convention", "unplanned_event"], unknown: [] });
    expect(parseSuppression(" tracking-audit-ignore(naming_convention) legacy")).toEqual({ rules: ["naming_convention"], unknown: [] });
    expect(parseSuppression(" tracking-audit-ignore: -- legacy")).toEqual({ rules: ["*"], unknown: [] });
    expect(parseSuppression(" tracking-audit-ignore -- legacy name")).toEqual({ rules: ["*"], unknown: [] });
  });

  it("resolves a listed package from each repo's own node_modules", async () => {
    const pkg = (v: string) => ({
      "node_modules/@acme/events/package.json": JSON.stringify({ name: "@acme/events", main: "index.js" }),
      "node_modules/@acme/events/index.js": `export const SIGNED_UP = "${v}";\n`,
      "src/x.ts": `import posthog from "posthog-js";\nimport { SIGNED_UP } from "@acme/events";\nposthog.capture(SIGNED_UP);\n`,
    });
    const root = path.join(tmp, "two-installs");
    for (const [repo, files] of Object.entries({ a: pkg("Signed Up v1"), b: pkg("Signed Up v2") }))
      for (const [rel, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, repo, rel)), { recursive: true });
        await writeFile(path.join(root, repo, rel), text);
      }
    const r = await extractCallsWithDiagnostics({
      repos: [
        { name: "a", path: path.join(root, "a") },
        { name: "b", path: path.join(root, "b") },
      ],
      wrappers: [],
      destinations: {},
      includeTests: false,
      resolvePackages: ["@acme/events"],
    });
    expect(r.calls.map((c) => [c.location.repo, nameOf(c), c.event.kind === "reference" && c.event.definedAt?.repo])).toEqual([
      ["a", "Signed Up v1", "a"],
      ["b", "Signed Up v2", "b"],
    ]);
    // Each repo reads its own copy: they don't import from one another.
    expect(r.diagnostics.notes.filter((n) => n.startsWith("repos analysed together"))).toEqual([]);
  });
});
