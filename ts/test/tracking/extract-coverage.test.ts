import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { candidateWrappers, extractCalls, extractCallsWithDiagnostics, type ExtractResult } from "../../src/tracking/extract/index.js";
import { listRepoFiles, parseGitignore } from "../../src/tracking/extract/files.js";
import type { AuditConfig, RepoCoverage } from "../../src/tracking/types.js";

const run = promisify(execFile);
let tmp: string;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "eyd-coverage-"));
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** Write `files` under a fresh folder per repo and extract them together. */
async function extract(name: string, repos: Record<string, Record<string, string>>, overrides: Partial<AuditConfig> = {}): Promise<ExtractResult> {
  const list = await writeRepos(name, repos);
  return extractCallsWithDiagnostics({ repos: list, wrappers: [], destinations: {}, includeTests: false, ...overrides });
}

async function writeRepos(name: string, repos: Record<string, Record<string, string>>): Promise<AuditConfig["repos"]> {
  const base = path.join(tmp, name);
  const list: AuditConfig["repos"] = [];
  for (const [repo, files] of Object.entries(repos)) {
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(base, repo, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, text);
    }
    list.push({ name: repo, path: path.join(base, repo) });
  }
  return list;
}

const coverage = (r: ExtractResult, repo: string): RepoCoverage => {
  const c = r.coverage.find((x) => x.repo === repo);
  if (!c) throw new Error(`no coverage for ${repo}`);
  return c;
};

const names = (r: ExtractResult) => r.calls.map((c) => (c.event.kind === "literal" || c.event.kind === "reference" ? c.event.name : c.event.expression));

describe("coverage", () => {
  it("counts files, unsupported languages, parse failures, call sites and wrappers per repo, in config order", async () => {
    const r = await extract("counts", {
      web: {
        "src/track.ts": `import posthog from "posthog-js";\nexport function track(name: string) { posthog.capture(name); }\n`,
        "src/app.ts": `import { track } from "./track";\ntrack("Signed Up");\ntrack("Logged In");\n`,
        "src/broken.ts": `export const = ;\n`,
        "src/app.test.ts": `import { track } from "./track";\ntrack("Test Only");\n`,
        "ios/App.swift": "// tracking lives here too\n",
        "ios/Analytics.swift": "\n",
        "server/app.py": "\n",
        "node_modules/dep/setup.py": "\n",
        "docs/readme.md": "\n",
      },
      api: { "main.go": "package main\n", "handler.rb": "\n" },
    });
    expect(r.coverage.map((c) => c.repo)).toEqual(["web", "api"]);
    expect(coverage(r, "web")).toEqual({
      repo: "web",
      filesScanned: 3,
      unsupportedFiles: { ".py": 1, ".swift": 2 },
      parseFailures: 1,
      callSites: 2,
      wrappersDiscovered: 1,
      silentAnalyticsImports: [],
      candidateWrappers: [],
    });
    expect(coverage(r, "api")).toMatchObject({ filesScanned: 0, unsupportedFiles: { ".go": 1, ".rb": 1 }, callSites: 0 });
    // The signature of extractCalls is unchanged: calls only.
    expect((await extractCalls({ repos: [{ name: "api", path: path.join(tmp, "counts", "api") }], wrappers: [], destinations: {}, includeTests: false })).length).toBe(0);
  });

  it("reads a CommonJS file that returns at the top level, and still fails files no module system accepts", async () => {
    const bail = (sdk: string) => `const { PostHog } = require("${sdk}");\nconst client = new PostHog("k");\nif (process.env.CI) return;\n`;
    const r = await extract("cjs-return", {
      app: {
        // An Electron or CLI entry: Node wraps a CommonJS file in a function, so this is valid and runs.
        "shell/main.js": `${bail("posthog-node")}client.capture({ distinctId: "d", event: "Shell Started" });\n`,
        "bin/cli.cjs": `${bail("posthog-node")}client.capture({ distinctId: "d", event: "CLI Ran" });\n`,
        // JSX in a .js file still parses on the second reading.
        "src/view.js": `const React = require("react");\nconst { PostHog } = require("posthog-node");\nif (!React) return;\nnew PostHog("k").capture({ distinctId: "d", event: "View Shown" });\nmodule.exports = () => <div />;\n`,
        // Not CommonJS: an ES module, a TypeScript file, and a .js file that both imports and returns at the top.
        "src/esm.mjs": `import { PostHog } from "posthog-node";\nif (process.env.CI) return;\nnew PostHog("k").capture({ distinctId: "d", event: "Esm Lost" });\n`,
        "src/typed.ts": `import { PostHog } from "posthog-node";\nif (process.env.CI) return;\nnew PostHog("k").capture({ distinctId: "d", event: "Ts Lost" });\n`,
        "src/mixed.js": `import { PostHog } from "posthog-node";\nif (process.env.CI) return;\nnew PostHog("k").capture({ distinctId: "d", event: "Mixed Lost" });\n`,
        // A real syntax error keeps the message of the first reading, not one about CommonJS.
        "src/broken.js": `const = ;\n`,
      },
    });
    expect(names(r).sort()).toEqual(["CLI Ran", "Shell Started", "View Shown"]);
    expect(coverage(r, "app").parseFailures).toBe(4);
    const failures = new Map(r.diagnostics.failures.map((f) => [f.file, f.message]));
    expect([...failures.keys()].sort()).toEqual(["src/broken.js", "src/esm.mjs", "src/mixed.js", "src/typed.ts"]);
    for (const file of ["src/esm.mjs", "src/mixed.js", "src/typed.ts"]) expect(failures.get(file)).toMatch(/return/i);
    expect(failures.get("src/broken.js")).not.toMatch(/outside a module|return/i);
  });

  it("counts unsupported files only within the include/exclude globs", async () => {
    const r = await extract("globs", { app: { "a/x.py": "\n", "b/y.py": "\n", "a/z.kt": "\n" } });
    expect(coverage(r, "app").unsupportedFiles).toEqual({ ".kt": 1, ".py": 2 });
    const [repo] = await writeRepos("globs", { app: {} });
    const scoped = await extractCallsWithDiagnostics({ repos: [{ ...repo!, include: ["a/**"], exclude: ["**/*.kt"] }], wrappers: [], destinations: {}, includeTests: false });
    expect(coverage(scoped, "app").unsupportedFiles).toEqual({ ".py": 1 });
  });

  it("reports analytics packages imported with no recognised call to their destination", async () => {
    const r = await extract("silent", {
      app: {
        "src/segment.ts": `import { AnalyticsBrowser } from "@segment/analytics-next";\nexport const analytics = AnalyticsBrowser.load({ writeKey: "k" });\n`,
        "src/firebase.ts": `import { getAnalytics } from "firebase/analytics";\nexport const fb = getAnalytics();\n`,
        "src/posthog.ts": `import posthog from "posthog-js/dist/module";\nposthog.capture("Seen");\n`,
        "src/react.tsx": `import { Analytics } from "@vercel/analytics/react";\nexport const A = () => <Analytics />;\n`,
        "src/other.ts": `import { z } from "zod";\nexport const s = z.string();\n`,
      },
    });
    expect(coverage(r, "app").silentAnalyticsImports).toEqual(["@segment/analytics-next", "@vercel/analytics", "firebase/analytics"]);
    expect(r.calls.map((c) => c.destinations)).toEqual([["posthog"]]);
  });

  it("does not count an import as silent when a wrapper in the repo sends to that destination", async () => {
    const r = await extract("wrapped", {
      sdk: { "src/index.ts": `import mixpanel from "mixpanel-browser";\nexport function track(name: string) { mixpanel.track(name); }\n` },
    });
    expect(coverage(r, "sdk")).toMatchObject({ callSites: 0, wrappersDiscovered: 1, silentAnalyticsImports: [] });
  });
});

describe("candidate wrappers", () => {
  const hoppscotchLike = {
    "src/platform.ts": `export const platform: { analytics?: { logEvent(ev: { type: string }): void } } = {};\n`,
    "src/a.ts": [
      `import { platform } from "./platform";`,
      `export function save() {`,
      `  platform.analytics?.logEvent({ type: "HOPP_SAVE_REQUEST", platform: "rest" });`,
      `}`,
      `export function run() {`,
      `  platform.analytics?.logEvent({ type: "HOPP_REQUEST_RUN", platform: "rest", strategy: "proxy" });`,
      `}`,
    ].join("\n"),
    "src/b.vue": [
      `<template><button @click="go">Go</button></template>`,
      `<script setup lang="ts">`,
      `import { platform } from "./platform";`,
      `const go = () => platform.analytics?.logEvent({ type: "HOPP_IMPORT_COLLECTION", source: "file" });`,
      `</script>`,
    ].join("\n"),
  };

  it("surfaces calls named like tracking with the name in an object argument, with a wrapper that matches them", async () => {
    const r = await extract("hopp", { app: hoppscotchLike });
    expect(r.calls).toEqual([]);
    const [candidate, ...rest] = coverage(r, "app").candidateWrappers;
    expect(rest).toEqual([]);
    expect(candidate).toEqual({
      callee: "platform.analytics.logEvent",
      callSites: 3,
      example: { repo: "app", file: "src/a.ts", line: 3, column: 3 },
      reason: "3 calls pass an event-like name in property `type` to a receiver named like analytics code",
      suggestedWrapper: { callee: "platform.analytics.logEvent", event: { arg: 0, property: "type" }, repos: ["app"] },
    });
    // Declaring the suggestion recognises every call, with the object's other keys as properties, and the candidate goes.
    const [repo] = await writeRepos("hopp", { app: {} });
    const declared = await extractCallsWithDiagnostics({ repos: [repo!], wrappers: [candidate!.suggestedWrapper], destinations: {}, includeTests: false });
    expect(names(declared)).toEqual(["HOPP_SAVE_REQUEST", "HOPP_REQUEST_RUN", "HOPP_IMPORT_COLLECTION"]);
    expect(declared.calls[1]!.properties.map((p) => p.name)).toEqual(["platform", "strategy"]);
    expect(coverage(declared, "app").candidateWrappers).toEqual([]);
  });

  it("leaves out look-alikes: loggers, routers, emitters, lone words, plumbing and recognised calls", async () => {
    const r = await extract("lookalikes", {
      app: {
        "src/x.ts": [
          `import posthog from "posthog-js";`,
          `import { logger, router, emitter, meta } from "./deps";`,
          `const SOURCES = { SIDEBAR: "sidebar_tab" };`,
          `logger.track("User Signed Up");`,
          `router.capture("Checkout Started");`,
          `this.logger.trackEvent("Signed Up");`,
          `emitter.emit("Signed Up");`,
          `console.log("Signed Up");`,
          `meta.track("failed");`,
          `capture("thing");`,
          `trackDotShown(SOURCES.SIDEBAR);`,
          `posthog.capture("Recognised Event");`,
          `export function forward(name: string) { trackEvent(name); }`,
          `trackEvent("Real Candidate");`,
          `analytics.identify("user-1");`,
        ].join("\n"),
        "src/deps.ts": `export const logger = {}, router = {}, emitter = {}, meta = {};\n`,
      },
    });
    expect(names(r)).toEqual(["Recognised Event"]);
    expect(coverage(r, "app").candidateWrappers.map((c) => [c.callee, c.callSites])).toEqual([["trackEvent", 1]]);
  });

  it("accepts a lone track or capture with a multi-word name or an event-registry constant", async () => {
    const r = await extract("lone", {
      app: {
        "src/x.ts": [`import { EVENTS } from "./events";`, `track("Signed Up");`, `client.capture(EVENTS.SIGNED_UP);`, `track("failed");`].join("\n"),
        "src/events.ts": `export const EVENTS = { SIGNED_UP: "Signed Up" };\n`,
      },
    });
    expect(coverage(r, "app").candidateWrappers.map((c) => [c.callee, c.callSites])).toEqual([
      ["client.capture", 1],
      ["track", 1],
    ]);
  });

  it("ranks by number of calls and keeps the ten most called", () => {
    const list = Array.from({ length: 12 }, (_, i) =>
      Array.from({ length: i + 1 }, (_, j) => ({
        location: { repo: "app", file: `src/f${i}.ts`, line: j + 1, column: 1 },
        callee: `svc${i}.trackEvent`,
        arg: 0,
        receiver: false,
        second: j % 2 === 0,
      })),
    ).flat();
    const out = candidateWrappers(list);
    expect(out.map((c) => c.callSites)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(out[0]).toMatchObject({ callee: "svc11.trackEvent", suggestedWrapper: { callee: "svc11.trackEvent", event: { arg: 0 }, properties: { arg: 1 } } });
  });

  it("groups receivers that differ only in what they hang off, suggesting their shared suffix", () => {
    const at = (file: string, callee: string) => ({ location: { repo: "app", file, line: 1, column: 1 }, callee, arg: 0, key: "event", receiver: true, second: false });
    const [c] = candidateWrappers([at("a.ts", "this.analytics.send"), at("b.ts", "deps.analytics.send"), at("c.ts", "this.analytics.send")]);
    expect(c).toMatchObject({ callee: "this.analytics.send", callSites: 3, suggestedWrapper: { callee: "analytics.send", event: { arg: 0, property: "event" } } });
  });
});

describe("file listing", () => {
  const sneaky = `import posthog from "posthog-js";\nposthog.capture("Must Not Appear");\n`;
  const real = `import posthog from "posthog-js";\nposthog.capture("Real Event");\n`;

  it("skips build output, exports, generated code and Storybook builds by default, unless an include glob names them", async () => {
    const r = await extract("defaults", {
      app: {
        "src/app.ts": real,
        "out/app.js": sneaky,
        "storybook-static/main.js": sneaky,
        "src/generated/client.ts": sneaky,
        ".output/server.mjs": sneaky,
        ".turbo/cache.js": sneaky,
      },
    });
    expect(names(r)).toEqual(["Real Event"]);
    const [repo] = await writeRepos("defaults", { app: {} });
    const forced = await extractCalls({ repos: [{ ...repo!, include: ["src/**", "src/generated/**"] }], wrappers: [], destinations: {}, includeTests: false });
    expect(forced.map((c) => c.location.file)).toEqual(["src/app.ts", "src/generated/client.ts"]);
  });

  it("honours root and nested .gitignore files outside a git checkout, with negation and folder-only patterns", async () => {
    const root = (await writeRepos("ignore-walk", {
      app: {
        ".gitignore": "# build copies\nlib/\n*.gen.ts\n!keep.gen.ts\n/top-only.ts\n",
        "src/app.ts": real,
        "src/lib/copy.ts": sneaky,
        "src/x.gen.ts": sneaky,
        "src/keep.gen.ts": real,
        "top-only.ts": sneaky,
        "src/top-only.ts": real,
        "pkg/.gitignore": "secret/\n",
        "pkg/secret/a.ts": sneaky,
        "pkg/public/a.ts": real,
      },
    }))[0]!.path;
    const files = await listRepoFiles(root);
    expect(files.lister).toBe("walk");
    expect(files.scanned.map((f) => f.rel)).toEqual(["pkg/public/a.ts", "src/app.ts", "src/keep.gen.ts", "src/top-only.ts"]);
  });

  it("parses the common .gitignore syntax", () => {
    const rules = parseGitignore("# c\n\n  \nbuild/\n!build/keep\n\\#hash\n*.log   \n/abs\n");
    expect(rules.map((r) => [r.re.source, r.negate, r.dirOnly])).toEqual([
      [expect.stringContaining("build"), false, true],
      [expect.stringContaining("keep"), true, false],
      [expect.stringContaining("#hash"), false, false],
      [expect.stringContaining("\\.log"), false, false],
      [expect.stringContaining("abs"), false, false],
    ]);
    expect(rules[3]!.re.test("deep/err.log")).toBe(true);
    expect(rules[4]!.re.test("abs")).toBe(true);
    expect(rules[4]!.re.test("deep/abs")).toBe(false);
  });

  const hasGit = run("git", ["--version"]).then(
    () => true,
    () => false,
  );

  it("uses git ls-files in a checkout, so a gitignored copy of the source is not scanned twice", async () => {
    if (!(await hasGit)) return;
    const [repo] = await writeRepos("git-repo", {
      app: {
        ".gitignore": "lib/\n",
        "src/app.ts": real,
        "src/untracked.ts": `import posthog from "posthog-js";\nposthog.capture("Untracked But Not Ignored");\n`,
        "lib/app.js": sneaky,
        "py/x.py": "\n",
      },
    });
    await run("git", ["init", "-q"], { cwd: repo!.path });
    await run("git", ["add", "src/app.ts", ".gitignore"], { cwd: repo!.path });
    const files = await listRepoFiles(repo!.path);
    expect(files.lister).toBe("git");
    expect(files.warnings).toEqual([]);
    expect(files.scanned.map((f) => f.rel)).toEqual(["src/app.ts", "src/untracked.ts"]);
    expect(files.unsupported).toEqual({ ".py": 1 });
    const r = await extractCallsWithDiagnostics({ repos: [repo!], wrappers: [], destinations: {}, includeTests: false });
    expect(names(r)).toEqual(["Real Event", "Untracked But Not Ignored"]);
  });

  it("falls back to walking the folder, with a warning, when git fails in what looks like a checkout", async () => {
    const [repo] = await writeRepos("git-broken", { app: { ".git": "gitdir: /nonexistent/elsewhere\n", ".gitignore": "lib/\n", "src/app.ts": real, "lib/copy.ts": sneaky } });
    const r = await extractCallsWithDiagnostics({ repos: [repo!], wrappers: [], destinations: {}, includeTests: false });
    expect(names(r)).toEqual(["Real Event"]);
    expect(r.diagnostics.warnings).toEqual([expect.stringMatching(/`git ls-files` failed .*listed the folder instead/)]);
  });
});

describe("config", () => {
  it("accepts the audit's other keys: rules, ignore, planCoverage, resolvePackages and per-repo naming and group", async () => {
    const [repo] = await writeRepos("keys", { app: { "src/a.ts": `posthog.capture("X");\n` } });
    const calls = await extractCalls({
      repos: [{ ...repo!, naming: "snake_case", group: "web" }],
      wrappers: [],
      destinations: {},
      includeTests: false,
      rules: { naming_convention: "off", unplanned_event: "error" },
      ignore: [{ rule: "unplanned_event", event: "Legacy *", path: "app/src/**", reason: "old" }],
      planCoverage: "partial",
      resolvePackages: ["@acme/events", "plain-name"],
    });
    expect(calls).toHaveLength(1);
  });

  it("rejects invalid values of those keys, naming the field", async () => {
    const [repo] = await writeRepos("bad-keys", { app: {} });
    const base: AuditConfig = { repos: [repo!], wrappers: [], destinations: {}, includeTests: false };
    const bad = (overrides: Record<string, unknown>) => extractCalls({ ...base, ...overrides } as AuditConfig);
    await expect(bad({ rules: { naming_convention: "loud" } })).rejects.toThrow(/rules\.naming_convention/);
    await expect(bad({ rules: { no_such_rule: "off" } })).rejects.toThrow(/rules/);
    await expect(bad({ planCoverage: "some" })).rejects.toThrow(/planCoverage/);
    await expect(bad({ resolvePackages: ["../../etc"] })).rejects.toThrow(/resolvePackages\.0: must be an npm package name/);
    await expect(bad({ repos: [{ ...repo!, naming: "Shouting" }] })).rejects.toThrow(/repos\.0\.naming/);
  });
});

describe("repos analysed one group at a time", () => {
  it("analyses repos that import from one another together, and the others apart, with the same results", async () => {
    const r = await extract("groups", {
      sdk: {
        "package.json": JSON.stringify({ name: "@acme/sdk", main: "src/index.ts" }),
        "src/index.ts": `import posthog from "posthog-js";\nexport function report(name: string) { posthog.capture(name); }\n`,
      },
      app: { "src/a.ts": `import { report } from "@acme/sdk";\nreport("From App");\n` },
      other: { "src/b.ts": `import { report } from "./local";\nreport("Not The SDK");\n`, "src/local.ts": `export function report(n: string) { return n; }\n` },
    });
    expect(names(r)).toEqual(["From App"]);
    expect(r.calls[0]!.via).toEqual(["report"]);
    expect(r.diagnostics.notes).toContain("repos analysed together, since they import from one another: sdk, app");
  });

  it("reads again the files whose calls turn out to reach a wrapper, through renamed imports and chains", async () => {
    const r = await extract("reread", {
      app: {
        "src/sink.ts": `import posthog from "posthog-js";\nexport function send(name: string, props?: object) { posthog.capture(name, props); }\n`,
        "src/mid.ts": `import { send as deliver } from "./sink";\nexport function report(event: string) { deliver(event, { via: "mid" }); }\n`,
        "src/top.ts": `import * as mid from "./mid";\nexport const outer = { emitIt(n: string) { mid.report(n); } };\n`,
        "src/use.ts": `import { outer } from "./top";\nouter.emitIt("Deep Event");\n`,
      },
    });
    expect(names(r)).toEqual(["Deep Event"]);
    expect(r.calls[0]!.via).toEqual(["outer.emitIt", "report", "send"]);
    expect(r.calls[0]!.properties).toEqual([{ name: "via", valueKind: "string", literal: "mid", addedBy: "report" }]);
  });
});

describe("review fixes", () => {
  const hasGit = run("git", ["--version"]).then(
    () => true,
    () => false,
  );
  const tracked = `import posthog from "posthog-js";\nposthog.capture("Real Event");\n`;

  it("walks a repo folder that the git checkout around it ignores, instead of listing nothing", async () => {
    if (!(await hasGit)) return;
    const [outer] = await writeRepos("ignored-by-outer", { outer: { ".gitignore": "copies/\n", "copies/app/src/a.ts": tracked, "copies/app/.gitignore": "lib/\n", "copies/app/lib/a.ts": tracked } });
    await run("git", ["init", "-q"], { cwd: outer!.path });
    const app = path.join(outer!.path, "copies", "app");
    const files = await listRepoFiles(app);
    expect(files.scanned.map((f) => f.rel)).toEqual(["src/a.ts"]);
    const r = await extractCallsWithDiagnostics({ repos: [{ name: "app", path: app }], wrappers: [], destinations: {}, includeTests: false });
    expect(names(r)).toEqual(["Real Event"]);
    expect(coverage(r, "app").filesScanned).toBe(1);
  });

  it("lists the repo's own checkout even when git variables in the environment point at another one (a hook)", async () => {
    if (!(await hasGit)) return;
    const [app, other] = await writeRepos("git-env", { app: { ".gitignore": "lib/\n", "src/a.ts": tracked, "lib/a.ts": tracked }, other: { "x.txt": "x\n" } });
    await run("git", ["init", "-q"], { cwd: app!.path });
    await run("git", ["init", "-q"], { cwd: other!.path });
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
    process.env.GIT_DIR = path.join(other!.path, ".git");
    process.env.GIT_WORK_TREE = other!.path;
    process.env.GIT_INDEX_FILE = path.join(other!.path, ".git", "index");
    try {
      const files = await listRepoFiles(app!.path);
      expect(files.lister).toBe("git");
      expect(files.warnings).toEqual([]);
      expect(files.scanned.map((f) => f.rel)).toEqual(["src/a.ts"]);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("does not take the `heap` data-structure package for Heap analytics", async () => {
    const r = await extract("heap-pkg", {
      app: { "src/a.ts": `import Heap from "heap";\nexport const h = new Heap();\n`, "src/b.ts": `import heap from "@heap/heap-api";\nexport const x = heap;\n` },
    });
    expect(coverage(r, "app").silentAnalyticsImports).toEqual(["@heap/heap-api"]);
  });

  it("does not count minified files it skipped as scanned", async () => {
    const r = await extract("minified", { app: { "src/a.ts": tracked, "src/bundle.js": `var a=1;${"x=1;".repeat(2000)}\n` } });
    expect(coverage(r, "app").filesScanned).toBe(1);
    expect(r.diagnostics.skipped).toEqual([{ repo: "app", file: "src/bundle.js", reason: "minified" }]);
  });

  describe("reads again files that call a wrapper through a barrel's renamed re-export", () => {
    const sink = `import posthog from "posthog-js";\nexport function track(name: string, p?: object) { posthog.capture(name, p); }\n`;
    const use = `import { logClick } from "./mid";\nlogClick("Save Clicked");\n`;
    const cases: Record<string, Record<string, string>> = {
      "a named import": {
        "src/track.ts": sink,
        "src/index.ts": `export { track as sendIt } from "./track";\n`,
        "src/mid.ts": `import { sendIt } from "./index";\nexport function logClick(label: string) { sendIt(label, { kind: "click" }); }\n`,
      },
      "an anonymous default export": {
        "src/track.ts": `import posthog from "posthog-js";\nexport default function (name: string, p?: object) { posthog.capture(name, p); }\n`,
        "src/index.ts": `export { default as trackIt } from "./track";\n`,
        "src/mid.ts": `import { trackIt } from "./index";\nexport function logClick(label: string) { trackIt(label, { kind: "click" }); }\n`,
      },
      "an import exported again under another name": {
        "src/track.ts": sink,
        "src/index.ts": `import { track } from "./track";\nexport { track as sendIt };\n`,
        "src/mid.ts": `import { sendIt } from "./index";\nexport function logClick(label: string) { sendIt(label, { kind: "click" }); }\n`,
      },
      "a namespace import": {
        "src/track.ts": sink,
        "src/index.ts": `export { track as sendIt } from "./track";\n`,
        "src/mid.ts": `import * as A from "./index";\nexport function logClick(label: string) { A.sendIt(label, { kind: "click" }); }\n`,
      },
    };
    for (const [label, files] of Object.entries(cases)) {
      it(label, async () => {
        const r = await extract(`barrel-${label.replace(/\W+/g, "-")}`, { app: { ...files, "src/use.ts": use } });
        expect(r.calls.map((c) => [c.location.file, c.callee, names({ ...r, calls: [c] })[0]])).toContainEqual(["src/use.ts", "logClick", "Save Clicked"]);
      });
    }
  });
});
