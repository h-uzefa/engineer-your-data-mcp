import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DataEngine } from "../../src/engine/engine.js";
import { MAX_RESULT_CHARS } from "../../src/tools/common.js";
import { registerTrackingTools } from "../../src/tools/tracking.js";
import { VERSION } from "../../src/version.js";
import { STARTER_CONFIG, displayPath, loadConfig } from "../../src/tracking/config.js";
import {
  parseAuditArgs,
  runAuditCommand,
  runTrackingAudit,
  type AuditDeps,
  type CommandDeps,
  type Extraction,
} from "../../src/tracking/index.js";
import type { PlanFormat } from "../../src/tracking/plan/index.js";
import { runAudit, type AuditInput } from "../../src/tracking/rules/index.js";
import type {
  AuditConfig,
  AuditReport,
  EventNameRef,
  Finding,
  ObservedEvent,
  ObservedSource,
  PlannedEvent,
  TrackingCall,
} from "../../src/tracking/types.js";
import { setup, type Harness } from "../helpers.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "surfaces");

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "eyd-surfaces-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

let dirCount = 0;
/** A fresh directory with the given files (and an `app/` repo folder). */
async function project(files: Record<string, string>): Promise<string> {
  const dir = path.join(tmp, `p${++dirCount}`);
  await mkdir(path.join(dir, "app"), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  return dir;
}

const trackingCall = (file: string, line: number, event: EventNameRef, repo = "web"): TrackingCall => ({
  id: `${repo}:${file}:${line}`,
  location: { repo, file, line, column: 3 },
  callee: "analytics.track",
  via: [],
  destinations: ["posthog"],
  event,
  properties: [{ name: "plan", valueKind: "string", literal: "pro" }],
  propertiesOpen: false,
  isTest: false,
});

const finding = (severity: Finding["severity"], event: string, message = `${event} is not in the plan`): Finding => ({
  rule: "unplanned_event",
  severity,
  event,
  message,
  evidence: { calls: [{ repo: "web", file: "src/a.ts", line: 1, column: 1 }] },
});

function reportOf(findings: Finding[]): AuditReport {
  const count = (s: Finding["severity"]) => findings.filter((f) => f.severity === s).length;
  return {
    generatedAt: "2026-01-02T03:04:05.000Z",
    summary: {
      callSites: 3,
      distinctEvents: 2,
      unresolvedCallSites: 0,
      plannedEvents: 0,
      observedEvents: 0,
      findings: { error: count("error"), warning: count("warning"), info: count("info") },
    },
    findings,
    warnings: [],
  };
}

/** Pipeline stages that record their inputs; no extractor, plan importer or DuckDB involved. */
function fakeDeps(findings: Finding[] = [], calls: TrackingCall[] = []) {
  const engine = { close: vi.fn(async () => undefined) };
  const deps = {
    extractCalls: vi.fn(async (_config: AuditConfig, _warnings?: string[]): Promise<Extraction> => ({ calls })),
    loadPlan: vi.fn(async (_file: string, _format?: PlanFormat): Promise<PlannedEvent[]> => [
      { name: "Signed Up", status: "active", properties: [], destinations: [], source: "yaml" },
    ]),
    loadObserved: vi.fn(async (_engine: DataEngine, _sources: ObservedSource[]): Promise<ObservedEvent[]> => []),
    runAudit: vi.fn((_input: AuditInput) => reportOf(findings)),
    openEngine: vi.fn(async (_dir: string) => engine as unknown as DataEngine),
    toMarkdown: vi.fn((report: AuditReport) => `# Tracking audit\n${report.findings.length} findings`),
    toSarif: vi.fn(() => ({ $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0" as const, runs: [] })),
  } satisfies Omit<CommandDeps, "applyBaseline">;
  return { deps, engine };
}

async function configError(file: string): Promise<string> {
  try {
    await loadConfig(file);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error(`expected ${file} to be rejected`);
}

describe("loadConfig", () => {
  it("applies defaults and resolves paths against the config file's directory", async () => {
    const dir = await project({ "tracking.config.yaml": "repos:\n  - path: app\n" });
    const config = await loadConfig(path.relative(process.cwd(), path.join(dir, "tracking.config.yaml")));
    expect(config).toEqual({
      repos: [{ name: "app", path: path.join(dir, "app") }],
      wrappers: [],
      destinations: {},
      includeTests: false,
    });
  });

  it("reads every option", async () => {
    const config = await loadConfig(path.join(FIXTURES, "full.config.yaml"));
    expect(config.repos).toEqual([
      { name: "web", path: path.join(FIXTURES, "app"), include: ["src/**"], exclude: ["src/legacy/**"], group: "shop" },
      { name: "src", path: path.join(FIXTURES, "app", "src") },
    ]);
    expect(config.plan).toEqual({ file: path.join(FIXTURES, "plan", "tracking-plan.yaml"), format: "yaml" });
    // Observed sources stay relative: the engine reading them is rooted at the config's folder.
    expect(config.observed?.map((o) => o.source)).toEqual(["exports/posthog/*.json", "exports/events.parquet"]);
    expect(config.observed?.[1]?.columns).toEqual({ event: "event_name", timestamp: "sent_at", properties: "props" });
    expect(config.wrappers).toEqual([
      { callee: "analytics.logEvent", event: { arg: 0, property: "type" }, properties: { arg: 0 }, destinations: ["posthog"] },
      { callee: "capture", returnedBy: "usePostHogCapture", event: { arg: 0 } },
    ]);
    expect(config.destinations).toEqual({
      posthog: {
        transforms: [
          { type: "drop_properties_equal_to", field: "user_id" },
          { type: "rename_events", map: { "Sign Up": "Signed Up" } },
        ],
        ignoreEvents: ["session_heartbeat"],
      },
      warehouse: { transforms: [] },
    });
    expect(config).toMatchObject({
      naming: "Title Case",
      includeTests: true,
      thresholds: { driftMinShare: 0.05, driftMinEvents: 25, typoMinLength: 6 },
    });
  });

  it("names the field of every schema problem at once", async () => {
    const dir = await project({
      "bad.yaml": [
        "repos:",
        "  - path: 42",
        "include_tests: true",
        "naming: shouty",
        "observed:",
        "  - { destination: dw, format: generic, source: events.parquet }",
        "wrappers:",
        "  - { callee: track, event: { arg: -1 } }",
        "destinations:",
        "  mixpanel: { transforms: [{ type: uppercase }] }",
      ].join("\n"),
    });
    const message = await configError(path.join(dir, "bad.yaml"));
    expect(message).toMatch(/^Invalid config .*bad\.yaml:/);
    expect(message).toContain("repos[0].path: Invalid input: expected string, received number");
    expect(message).toContain("include_tests: unknown option (did you mean 'includeTests'?)");
    expect(message).toMatch(/naming: Invalid option: expected one of .*"snake_case"/);
    expect(message).toContain("observed[0].columns: format generic needs columns");
    expect(message).toContain("wrappers[0].event.arg: Too small");
    expect(message).toContain("destinations.mixpanel.transforms[0].type: expected type to be one of drop_properties,");
  });

  it("reports missing required fields", async () => {
    const dir = await project({ "a.yaml": "plan: { format: avo }\n" });
    const message = await configError(path.join(dir, "a.yaml"));
    expect(message).toContain("repos: missing (expected array)");
    expect(message).toContain("plan.file: missing (expected string)");
  });

  it("requires repo directories and the plan file to exist", async () => {
    const dir = await project({
      "c.yaml": "repos:\n  - path: missing\n  - path: c.yaml\nplan: { file: plan.yaml }\n",
    });
    const message = await configError(path.join(dir, "c.yaml"));
    expect(message).toContain(`repos[0].path: directory not found: missing (resolved to ${displayPath(path.join(dir, "missing"))})`);
    expect(message).toContain("repos[1].path: not a directory: c.yaml");
    expect(message).toContain("plan.file: file not found: plan.yaml");
  });

  it("keeps include and exclude globs inside the repo", async () => {
    const dir = await project({
      "g.yaml": 'repos:\n  - path: app\n    include: ["../../**/*.ts", "src/**", "src/../../x/**"]\n    exclude: ["/etc/**", "**/..cache/**"]\n',
    });
    const message = await configError(path.join(dir, "g.yaml"));
    expect(message).toContain("repos[0].include[0]: must be a glob relative to the repo's path");
    expect(message).toContain("repos[0].include[2]: must be a glob relative to the repo's path");
    expect(message).toContain("repos[0].exclude[0]: must be a glob relative to the repo's path");
    expect(message).not.toContain("include[1]");
    expect(message).not.toContain("exclude[1]");
  });

  it("requires unique repo names", async () => {
    const dir = await project({ "d.yaml": "repos:\n  - { path: app }\n  - { path: ., name: app }\n" });
    await expect(loadConfig(path.join(dir, "d.yaml"))).rejects.toThrow("repos[1].name: 'app' is used by another repo");
  });

  it("explains unreadable, empty and malformed files", async () => {
    const dir = await project({ "empty.yaml": "# nothing yet\n", "broken.yaml": "repos: [path: app\n" });
    await expect(loadConfig(path.join(dir, "none.yaml"))).rejects.toThrow(/Config file not found: .*none\.yaml/);
    await expect(loadConfig(path.join(dir, "empty.yaml"))).rejects.toThrow(/is empty/);
    await expect(loadConfig(path.join(dir, "broken.yaml"))).rejects.toThrow(/is not valid YAML/);
    await expect(loadConfig(path.join(dir, "app"))).rejects.toThrow(/Cannot read config file/);
  });
});

describe("runTrackingAudit", () => {
  it("runs extract, plan, observed and rules with the loaded config", async () => {
    const dir = await project({
      "tracking-plan.yaml": "events: []\n",
      "tracking.config.yaml": [
        "repos: [{ path: app }]",
        "plan: { file: tracking-plan.yaml, format: yaml }",
        "observed: [{ destination: posthog, format: posthog, source: exports/*.json }]",
      ].join("\n"),
    });
    const calls = [trackingCall("src/a.ts", 4, { kind: "literal", name: "Signed Up" })];
    const { deps, engine } = fakeDeps([], calls);

    const result = await runTrackingAudit({ configFile: path.join(dir, "tracking.config.yaml"), generatedAt: "2026-01-02T03:04:05.000Z", deps });

    expect(result.report.generatedAt).toBe("2026-01-02T03:04:05.000Z");
    // The calls come back with the report, for an inventory of what the code sends.
    expect(result.calls).toBe(calls);
    expect(result.config.repos[0]!.path).toBe(path.join(dir, "app"));
    const config = deps.extractCalls.mock.calls[0]![0];
    expect(config.repos[0]!.path).toBe(path.join(dir, "app"));
    expect(deps.loadPlan).toHaveBeenCalledWith(path.join(dir, "tracking-plan.yaml"), "yaml");
    expect(deps.openEngine).toHaveBeenCalledWith(dir);
    expect(deps.loadObserved).toHaveBeenCalledWith(engine, [{ destination: "posthog", format: "posthog", source: "exports/*.json" }], []);
    expect(engine.close).toHaveBeenCalledOnce();
    expect(deps.runAudit).toHaveBeenCalledWith({
      calls,
      plan: [expect.objectContaining({ name: "Signed Up" })],
      observed: [],
      config,
      generatedAt: "2026-01-02T03:04:05.000Z",
      warnings: [],
    });
  });

  it("carries what the stages could not read into the report's warnings", async () => {
    const dir = await project({
      "tracking.config.yaml": ["repos: [{ path: app }]", "observed: [{ destination: posthog, format: posthog, source: exports/*.json }]"].join("\n"),
    });
    const { deps } = fakeDeps();
    deps.extractCalls.mockImplementation(async (_config: AuditConfig, warnings?: string[]) => {
      warnings?.push("1 file could not be parsed");
      return { calls: [] };
    });
    deps.loadObserved.mockImplementation(async (_engine: DataEngine, _sources: ObservedSource[], warnings?: string[]) => {
      warnings?.push("2 records had no event name");
      return [];
    });
    deps.runAudit.mockImplementation(runAudit);
    const { report } = await runTrackingAudit({ configFile: path.join(dir, "tracking.config.yaml"), deps });
    expect(report.warnings).toEqual([expect.stringMatching(/not a clean pass\.$/), "1 file could not be parsed", "2 records had no event name"]);
  });

  it("uses code alone when no plan or data is configured, without opening an engine", async () => {
    const dir = await project({ "tracking.config.yaml": "repos: [{ path: app }]\n" });
    const { deps } = fakeDeps();
    await runTrackingAudit({ configFile: path.join(dir, "tracking.config.yaml"), deps });
    expect(deps.loadPlan).not.toHaveBeenCalled();
    expect(deps.openEngine).not.toHaveBeenCalled();
    const input = deps.runAudit.mock.calls[0]![0];
    expect(input).toMatchObject({ plan: undefined, observed: undefined });
    expect(new Date(input.generatedAt).toISOString()).toBe(input.generatedAt);
  });

  it("closes the engine when reading observed events fails", async () => {
    const dir = await project({
      "tracking.config.yaml": "repos: [{ path: app }]\nobserved: [{ destination: mixpanel, format: mixpanel, source: e.json }]\n",
    });
    const { deps, engine } = fakeDeps();
    deps.loadObserved.mockRejectedValueOnce(new Error("export is corrupt"));
    await expect(runTrackingAudit({ configFile: path.join(dir, "tracking.config.yaml"), deps })).rejects.toThrow("export is corrupt");
    expect(engine.close).toHaveBeenCalledOnce();
    expect(deps.runAudit).not.toHaveBeenCalled();
  });

  it("scopes a wrapper declared in YAML to its repos, and names vendored files it did not read", async () => {
    const dir = await project({
      "tracking.config.yaml": [
        "repos: [{ path: web }, { path: api }]",
        "wrappers: [{ callee: track, event: { arg: 0 }, repos: [web] }]",
      ].join("\n"),
      "web/src/a.ts": 'track("Web Event");\n',
      "web/public/libraries/lodash@4.17.21.js": 'import posthog from "posthog-js";\nposthog.capture("Vendored Event");\n',
      "api/src/b.ts": 'track("Api Event");\n',
    });
    const { calls, report } = await runTrackingAudit({ configFile: path.join(dir, "tracking.config.yaml") });
    expect(calls.map((c) => [c.location.repo, c.event.kind === "literal" && c.event.name])).toEqual([["web", "Web Event"]]);
    expect(report.warnings).toContainEqual(
      "1 file looks like vendored third-party code (by folder or file name) and was not read: web/public/libraries/lodash@4.17.21.js. " +
        "If one is your own code, name its folder in the repo's `include` globs, or rename a file named like a library release.",
    );
  });

  it("rejects a generatedAt that isn't a timestamp", async () => {
    const dir = await project({ "tracking.config.yaml": "repos: [{ path: app }]\n" });
    await expect(
      runTrackingAudit({ configFile: path.join(dir, "tracking.config.yaml"), generatedAt: "yesterday", deps: fakeDeps().deps }),
    ).rejects.toThrow(/not an ISO timestamp/);
  });
});

describe("audit command", () => {
  it("parses arguments with defaults", () => {
    expect(parseAuditArgs([])).toEqual({ command: "run", config: "tracking.config.yaml", format: "markdown", out: [], failOn: "error" });
    expect(parseAuditArgs(["--config=ci/audit.yaml", "--format", "json", "--fail-on", "never"])).toMatchObject({
      config: "ci/audit.yaml",
      format: "json",
      failOn: "never",
    });
    const outs = (argv: string[]) => {
      const args = parseAuditArgs(argv);
      if (args.command !== "run") throw new Error(`expected a run, got ${args.command}`);
      return args.out;
    };
    expect(outs(["--out", "a.sarif", "--out", "b.MD", "--out", "c.sarif.json", "--out", "d.json"])).toEqual([
      { file: "a.sarif", format: "sarif" },
      { file: "b.MD", format: "markdown" },
      { file: "c.sarif.json", format: "sarif" },
      { file: "d.json", format: "json" },
    ]);
    expect(outs(["--format", "json", "--out", "report.txt"])).toEqual([{ file: "report.txt", format: "json" }]);
    expect(parseAuditArgs(["init", "--config", "x.yaml"])).toEqual({ command: "init", config: "x.yaml" });
    expect(parseAuditArgs(["--help"])).toEqual({ command: "help" });
  });

  it.each([
    [["--verbose"], /Unknown option --verbose$/m],
    [["--fial-on", "never"], /Unknown option --fial-on \(did you mean --fail-on\?\)/],
    [["--sarifroot=out"], /Unknown option --sarifroot \(did you mean --sarif-root\?\)/],
    [["--format", "html"], /--format must be one of markdown, json, sarif \(got 'html'\)/],
    [["--fail-on", "info"], /--fail-on must be one of error, warning, never/],
    [["--config"], /argument missing/],
    [["--out", "report.txt"], /Can't tell the report format of report\.txt/],
    [["check"], /Unknown subcommand or argument: check$/m],
    [["call"], /Unknown subcommand or argument: call \(did you mean audit calls\?\)/],
    [["init", "--out", "x.md"], /audit init only takes --config/],
  ])("rejects bad usage %j", (argv, message) => {
    expect(() => parseAuditArgs(argv)).toThrow(message);
    expect(() => parseAuditArgs(argv)).toThrow(/audit --help/);
  });

  async function run(argv: string[], deps: Partial<CommandDeps>, cwd: string) {
    let stdout = "";
    let stderr = "";
    const code = await runAuditCommand(argv, { cwd, stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) }, deps);
    return { code, stdout, stderr };
  }

  it("exits 1 on findings at or above --fail-on, else 0", async () => {
    const dir = await project({ "tracking.config.yaml": "repos: [{ path: app }]\n" });
    const errors = fakeDeps([finding("error", "Sign Up"), finding("warning", "signup")]).deps;
    const warnings = fakeDeps([finding("warning", "signup"), finding("info", "x")]).deps;
    const info = fakeDeps([finding("info", "x")]).deps;

    const failed = await run([], errors, dir);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toBe("# Tracking audit\n2 findings\n");
    expect(failed.stderr).toContain("1 error, 1 warning, 0 info, 3 call sites scanned");
    expect(failed.stderr).toContain("Failing: findings at or above 'error'");

    expect((await run(["--fail-on", "never"], errors, dir)).code).toBe(0);
    expect((await run([], warnings, dir)).code).toBe(0);
    expect((await run(["--fail-on", "warning"], warnings, dir)).code).toBe(1);
    expect((await run(["--fail-on", "warning"], info, dir)).code).toBe(0);
  });

  it("writes each --out file in the format of its extension", async () => {
    const dir = await project({ "tracking.config.yaml": "repos: [{ path: app }]\n" });
    const { deps } = fakeDeps([finding("warning", "signup")]);
    const result = await run(["--out", "out/audit.sarif", "--out", "out/audit.md", "--out", "out/audit.json"], deps, dir);
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr).toContain("Report written to out/audit.sarif, out/audit.md, out/audit.json");
    expect(JSON.parse(await readFile(path.join(dir, "out/audit.sarif"), "utf8"))).toEqual({
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
      version: "2.1.0",
      runs: [],
    });
    expect(await readFile(path.join(dir, "out/audit.md"), "utf8")).toBe("# Tracking audit\n1 findings\n");
    expect(JSON.parse(await readFile(path.join(dir, "out/audit.json"), "utf8"))).toEqual(reportOf([finding("warning", "signup")]));
  });

  it("places SARIF paths relative to the working directory: repos by folder, unlocated results at the config", async () => {
    const dir = await project({ "ci/tracking.config.yaml": "repos: [{ path: ../app }]\n" });
    const { deps } = fakeDeps([finding("warning", "signup")]);
    expect((await run(["--config", "ci/tracking.config.yaml", "--out", "audit.sarif"], deps, dir)).code).toBe(0);
    expect(deps.toSarif).toHaveBeenCalledWith(expect.anything(), { version: VERSION, anchorFile: "ci/tracking.config.yaml", repoRoots: { app: "app" } });
  });

  it("resolves SARIF paths against the git checkout around the working directory, not the directory itself", async () => {
    const dir = await project({ ".git/HEAD": "ref: refs/heads/main\n", "ci/tracking.config.yaml": "repos: [{ path: ../app }]\n" });
    const { deps } = fakeDeps([finding("warning", "signup")]);
    // Run from a subfolder, as when calling the CLI from a package inside a monorepo.
    expect((await run(["--config", "tracking.config.yaml", "--out", "../audit.sarif"], deps, path.join(dir, "ci"))).code).toBe(0);
    expect(deps.toSarif).toHaveBeenCalledWith(expect.anything(), { version: VERSION, anchorFile: "ci/tracking.config.yaml", repoRoots: { app: "app" } });
  });

  it("takes --sarif-root, and marks repos and a config outside it", async () => {
    const dir = await project({ "ci/tracking.config.yaml": "repos: [{ path: ../app }, { name: lib, path: ../ci/lib }]\n", "ci/lib/x.ts": "" });
    const { deps } = fakeDeps([finding("warning", "signup")]);
    expect((await run(["--config", "ci/tracking.config.yaml", "--format", "sarif", "--sarif-root", "app"], deps, dir)).code).toBe(0);
    expect(deps.toSarif).toHaveBeenCalledWith(expect.anything(), {
      version: VERSION,
      anchorFile: { uri: pathToFileURL(path.join(dir, "ci/tracking.config.yaml")).href },
      repoRoots: { app: "" },
      repoUris: { lib: pathToFileURL(path.join(dir, "ci/lib")).href },
    });
    expect(parseAuditArgs(["--sarif-root", "x"])).toMatchObject({ command: "run", sarifRoot: "x" });
    expect(() => parseAuditArgs(["init", "--sarif-root", "x"])).toThrow(/audit init only takes --config/);
  });

  it("compares SARIF paths through symlinks, so a root given by another path to the same folder still contains the repos", async () => {
    const dir = await project({ "tracking.config.yaml": "repos: [{ path: app }]\n" });
    const link = `${dir}-link`;
    await symlink(dir, link);
    const { deps } = fakeDeps([finding("warning", "signup")]);
    expect((await run(["--format", "sarif", "--sarif-root", link], deps, dir)).code).toBe(0);
    expect(deps.toSarif).toHaveBeenCalledWith(expect.anything(), { version: VERSION, anchorFile: "tracking.config.yaml", repoRoots: { app: "app" } });
  });

  it("anchors SARIF results without call sites at their plan entry and their destination in the config", async () => {
    const dir = await project({
      "tracking.config.yaml": [
        "repos: [{ path: app }]",
        "plan: { file: plan.yaml }",
        "observed:",
        "  - destination: posthog",
        "    format: posthog",
        "    source: exports/*.json",
      ].join("\n"),
      "plan.yaml": ["events:", "  - name: Signed Up", "    description: Someone signed up", "  - name: Report Downloaded", ""].join("\n"),
    });
    const notSent: Finding = {
      rule: "planned_not_in_code",
      severity: "warning",
      event: "Report Downloaded",
      message: "m",
      evidence: { plan: { name: "Report Downloaded", source: "yaml" } },
    };
    const { deps } = fakeDeps([notSent, finding("warning", "signup")]);
    expect((await run(["--format", "sarif"], deps, dir)).code).toBe(0);
    expect(deps.toSarif).toHaveBeenCalledWith(expect.anything(), {
      version: VERSION,
      anchorFile: "tracking.config.yaml",
      anchorLines: { posthog: 4 },
      planFile: { path: "plan.yaml" },
      planLines: { "Report Downloaded": 4 },
      repoRoots: { app: "app" },
    });
  });

  it("prints JSON to stdout with --format json", async () => {
    const dir = await project({ "tracking.config.yaml": "repos: [{ path: app }]\n" });
    const result = await run(["--format", "json"], fakeDeps([finding("info", "x")]).deps, dir);
    expect(JSON.parse(result.stdout)).toEqual(reportOf([finding("info", "x")]));
  });

  it("exits 2 with a clear message when the audit can't run", async () => {
    const dir = await project({ "bad.yaml": "repos: []\n" });
    const { deps } = fakeDeps();

    const missing = await run([], deps, dir);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toBe("error: No audit config at tracking.config.yaml. Create one with: engineer-your-data audit init\n");

    const invalid = await run(["--config", "bad.yaml"], deps, dir);
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain("repos: list at least one repo to scan");

    const usage = await run(["--format", "html"], deps, dir);
    expect(usage.code).toBe(2);

    await writeFile(path.join(dir, "tracking.config.yaml"), "repos: [{ path: app }]\n");
    deps.extractCalls.mockRejectedValueOnce(new Error("parser crashed"));
    const crashed = await run([], deps, dir);
    expect(crashed.code).toBe(2);
    expect(crashed.stderr).toMatch(/^error: the audit failed: Error: parser crashed/);
    expect(deps.extractCalls).toHaveBeenCalledOnce();
  });

  it("rejects observed exports outside the config file's folder before scanning", async () => {
    const outside = path.join(tmp, "elsewhere", "e.json").replaceAll("\\", "/");
    const dir = await project({
      "ci/tracking.config.yaml": [
        "repos: [{ path: ../app }]",
        "observed:",
        "  - { destination: m, format: mixpanel, source: exports/*.json }",
        "  - { destination: p, format: posthog, source: ../exports/*.json }",
        `  - { destination: a, format: amplitude, source: "${outside}" }`,
        "  - { destination: s, format: segment, source: events_table }",
      ].join("\n"),
    });
    const { deps } = fakeDeps();
    const result = await run(["--config", "ci/tracking.config.yaml"], deps, dir);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("observed[1].source: ../exports/*.json is outside the config file's folder");
    expect(result.stderr).toContain(`observed[2].source: ${outside} is outside the config file's folder`);
    expect(result.stderr).not.toContain("observed[0]");
    expect(result.stderr).not.toContain("observed[3]");
    expect(deps.extractCalls).not.toHaveBeenCalled();
    expect(deps.openEngine).not.toHaveBeenCalled();
  });

  it("prints help", async () => {
    const result = await run(["--help"], {}, tmp);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("engineer-your-data audit init");
    expect(result.stdout).toContain("Exit codes: 0 passed, 1 findings");
  });

  it("init writes a commented starter config that loads, and never overwrites", async () => {
    const dir = await project({});
    const created = await run(["init"], {}, dir);
    expect(created.code).toBe(0);
    expect(created.stderr).toContain("Wrote tracking.config.yaml");
    const file = path.join(dir, "tracking.config.yaml");
    expect(await readFile(file, "utf8")).toBe(STARTER_CONFIG);
    expect(await loadConfig(file)).toEqual({
      repos: [{ name: path.basename(dir), path: dir }],
      wrappers: [],
      destinations: {},
      includeTests: false,
    });

    await writeFile(file, "repos: [{ path: app }]\n");
    const again = await run(["init"], {}, dir);
    expect(again.code).toBe(2);
    expect(again.stderr).toMatch(/already exists/);
    expect(await readFile(file, "utf8")).toBe("repos: [{ path: app }]\n");
  });

  it("documents every option in the starter config", () => {
    for (const option of ["repos", "name", "include", "exclude", "wrappers", "callee", "event", "properties", "destinations", "plan", "observed", "columns", "transforms", "naming", "includeTests"]) {
      expect(STARTER_CONFIG).toMatch(new RegExp(`^ *#? *-? *${option}:`, "m"));
    }
  });
});

describe("MCP tracking tools", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });
  afterAll(async () => {
    await h.close();
  });

  /** A server with only the tracking tools, over the harness engine, with fake pipeline stages. */
  async function connect(deps: Partial<AuditDeps>) {
    const server = new McpServer({ name: "tracking-test", version: "0.0.0" });
    registerTrackingTools(server, h.engine, deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientTransport);
    return {
      async call(name: string, args: Record<string, unknown>) {
        const result = await client.callTool({ name, arguments: args });
        const text = (result.content as { text: string }[])[0]!.text;
        if (result.isError) throw new Error(text);
        return { text, json: JSON.parse(text) };
      },
      close: () => client.close(),
    };
  }

  const writeConfig = async (name: string, yaml: string) => {
    await mkdir(path.dirname(path.join(h.dir, name)), { recursive: true });
    await writeFile(path.join(h.dir, name), yaml);
  };

  it("rejects configs and config paths outside the workspace", async () => {
    await mkdir(path.join(h.dir, "app"), { recursive: true });
    await writeConfig("outside-repo.yaml", "repos: [{ path: .. }]\n");
    await writeConfig("outside-plan.yaml", "repos: [{ path: app }]\nplan: { file: ../secret.csv }\n");
    await writeConfig("outside-observed.yaml", "repos: [{ path: app }]\nobserved: [{ destination: x, format: posthog, source: ../exports/*.json }]\n");
    await writeConfig("absolute-observed.yaml", `repos: [{ path: app }]\nobserved: [{ destination: x, format: posthog, source: "${path.join(path.dirname(h.dir), "e.json").replaceAll("\\", "/")}" }]\n`);
    await writeConfig("outside-include.yaml", 'repos: [{ path: app, include: ["../../**/*.ts"] }]\n');

    for (const tool of ["audit_tracking", "find_tracking_calls"]) {
      expect(await h.callError(tool, { config: "outside-include.yaml" })).toMatch(/repos\[0\]\.include\[0\]: must be a glob relative to the repo's path/);
      expect(await h.callError(tool, { config: "../secret.csv" })).toMatch(/outside the workspace/);
      expect(await h.callError(tool, { config: "outside-repo.yaml" })).toMatch(/repos\[0\]\.path: Path is outside the workspace/);
      expect(await h.callError(tool, { config: "outside-plan.yaml" })).toMatch(/plan\.file: Path is outside the workspace/);
      expect(await h.callError(tool, { config: "outside-observed.yaml" })).toMatch(/observed\[0\]\.source: Path is outside the workspace/);
      expect(await h.callError(tool, { config: "absolute-observed.yaml" })).toMatch(/observed\[0\]\.source: Path is outside the workspace/);
    }
    expect(await h.callError("audit_tracking", {})).toMatch(/File not found: tracking\.config\.yaml/);
  });

  it.skipIf(process.platform === "win32")("rejects a repo symlinked to outside the workspace", async () => {
    await symlink(path.dirname(h.dir), path.join(h.dir, "linked"));
    await writeConfig("linked.yaml", "repos: [{ path: linked }]\n");
    expect(await h.callError("audit_tracking", { config: "linked.yaml" })).toMatch(/repos\[0\]\.path: Path is outside the workspace/);
  });

  it("audits with paths rebased onto the workspace, most severe findings first", async () => {
    await mkdir(path.join(h.dir, "web"), { recursive: true });
    await writeConfig(
      "audit/tracking.config.yaml",
      [
        "repos: [{ path: ../web }]",
        "observed:",
        "  - { destination: posthog, format: posthog, source: exports/*.json }",
        "  - { destination: warehouse, format: generic, source: events_table, columns: { event: e, timestamp: t } }",
      ].join("\n"),
    );
    await h.engine.saveAs("events_table", "SELECT 'Signed Up' AS e, now() AS t");
    const { deps } = fakeDeps([finding("info", "a"), finding("error", "b"), finding("warning", "c"), finding("error", "d")]);
    const tools = await connect(deps);
    try {
      const { json } = await tools.call("audit_tracking", { config: "audit/tracking.config.yaml" });
      expect(json.findings.map((f: Finding) => `${f.severity}:${f.event}`)).toEqual(["error:b", "error:d", "warning:c", "info:a"]);
      expect(json).toMatchObject({ config: "audit/tracking.config.yaml", returned: 4, truncated: false, summary: { callSites: 3 } });
      expect(json.note).toBeUndefined();
      expect(deps.extractCalls.mock.calls[0]![0].repos[0]!.path).toBe(path.join(h.dir, "web"));
      expect(deps.loadObserved).toHaveBeenCalledWith(
        h.engine,
        [expect.objectContaining({ source: "audit/exports/*.json" }), expect.objectContaining({ source: "events_table" })],
        [],
      );
      expect(json.warnings).toEqual([]);
      expect(deps.openEngine).not.toHaveBeenCalled();
    } finally {
      await tools.close();
    }
  });

  it("caps findings to the response limit and says so", async () => {
    await writeConfig("tracking.config.yaml", "repos: [{ path: app }]\n");
    const many = Array.from({ length: 400 }, (_, i) => finding(i % 2 ? "warning" : "error", `Event ${i}`, `Event ${i}: ${"x".repeat(300)}`));
    const tools = await connect(fakeDeps(many).deps);
    try {
      const { text, json } = await tools.call("audit_tracking", {});
      expect(text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
      expect(json.truncated).toBe(true);
      expect(json.returned).toBe(json.findings.length);
      expect(json.returned).toBeGreaterThan(50);
      expect(json.findings.every((f: Finding) => f.severity === "error")).toBe(true);
      expect(json.note).toMatch(new RegExp(`Only the ${json.returned} most severe of 400 findings`));
      expect(json.summary.findings).toEqual({ error: 200, warning: 200, info: 0 });
    } finally {
      await tools.close();
    }
  });

  it("finds call sites by event and file", async () => {
    await writeConfig("tracking.config.yaml", "repos: [{ path: app }]\n");
    const calls = [
      trackingCall("src/billing/checkout.ts", 20, { kind: "literal", name: "Checkout Completed" }),
      trackingCall("src/auth/signup.ts", 9, { kind: "reference", expression: "EVENTS.SIGNED_UP", name: "Signed Up" }),
      trackingCall("src/auth/signup.ts", 3, { kind: "literal", name: "signed up" }),
      trackingCall("src/editor/panel.ts", 7, { kind: "template", expression: "`${panel} opened`", pattern: "* opened" }),
      trackingCall("src/editor/panel.ts", 30, { kind: "dynamic", expression: "eventName" }),
      trackingCall("lib/track.ts", 1, { kind: "literal", name: "Signed Up" }, "api"),
    ];
    const { deps } = fakeDeps([], calls);
    const tools = await connect(deps);
    const find = async (args: Record<string, unknown>) => (await tools.call("find_tracking_calls", args)).json;
    const where = (result: { calls: TrackingCall[] }) => result.calls.map((c) => `${c.location.repo}/${c.location.file}:${c.location.line}`);
    try {
      const signedUp = await find({ event: "Signed Up" });
      expect(where(signedUp)).toEqual(["api/lib/track.ts:1", "web/src/auth/signup.ts:3", "web/src/auth/signup.ts:9"]);
      expect(signedUp).toMatchObject({ total_calls: 6, matched: 3, returned: 3, truncated: false });

      expect(where(await find({ event: "EVENTS.SIGNED_UP" }))).toEqual(["web/src/auth/signup.ts:9"]);
      expect(where(await find({ event: "Settings opened" }))).toEqual(["web/src/editor/panel.ts:7"]);
      expect(where(await find({ event: "checkout*" }))).toEqual(["web/src/billing/checkout.ts:20"]);
      expect(where(await find({ file: "src/auth/*" }))).toEqual(["web/src/auth/signup.ts:3", "web/src/auth/signup.ts:9"]);
      expect(where(await find({ file: "api/" }))).toEqual(["api/lib/track.ts:1"]);
      expect(where(await find({ event: "signed up", file: "signup" }))).toEqual(["web/src/auth/signup.ts:3", "web/src/auth/signup.ts:9"]);

      const limited = await find({ limit: 2 });
      expect(limited).toMatchObject({ total_calls: 6, matched: 6, offset: 0, returned: 2, truncated: true, next_offset: 2 });
      expect(limited.note).toMatch(/Showing matching calls 1-2 of 6\. Call again with offset 2 for the next ones, with compact/);
      expect(limited.calls[0]).toEqual(calls[5]);
    } finally {
      await tools.close();
    }
  });

  it("pages through the matching calls with offset, and says where the next page starts", async () => {
    await writeConfig("tracking.config.yaml", "repos: [{ path: app }]\n");
    const calls = Array.from({ length: 7 }, (_, i) => trackingCall(`src/f${i}.ts`, i + 1, { kind: "literal", name: `Event ${i}` }));
    const tools = await connect(fakeDeps([], calls).deps);
    const find = async (args: Record<string, unknown>) => (await tools.call("find_tracking_calls", args)).json;
    try {
      const seen: string[] = [];
      let offset: number | undefined = 0;
      let pages = 0;
      while (offset !== undefined) {
        const page = await find({ limit: 3, offset });
        expect(page).toMatchObject({ total_calls: 7, matched: 7, offset, returned: page.calls.length });
        seen.push(...page.calls.map((c: TrackingCall) => c.location.file));
        expect(page.truncated).toBe(page.next_offset !== undefined);
        offset = page.next_offset;
        pages++;
      }
      expect(pages).toBe(3);
      expect(seen).toEqual(calls.map((c) => c.location.file));

      const last = await find({ limit: 3, offset: 6 });
      expect(last).toMatchObject({ returned: 1, truncated: false });
      expect(last.next_offset).toBeUndefined();
      expect(last.note).toBeUndefined();

      const past = await find({ offset: 10 });
      expect(past).toMatchObject({ matched: 7, returned: 0, calls: [], truncated: false });
      expect(past.note).toBe("offset 10 is past the last of the 7 matching calls.");
      // Paging applies to the filtered list.
      expect((await find({ event: "Event 5", offset: 0 })).calls.map((c: TrackingCall) => c.location.file)).toEqual(["src/f5.ts"]);
    } finally {
      await tools.close();
    }
  });

  it("lists a large repo's calls in a few compact pages: event, kind and location only", async () => {
    await writeConfig("tracking.config.yaml", "repos: [{ path: app }]\n");
    const few = [
      trackingCall("src/a.ts", 3, { kind: "literal", name: "Signed Up" }),
      trackingCall("src/a.ts", 9, { kind: "reference", expression: "EVENTS.GONE" }),
      trackingCall("src/b.ts", 1, { kind: "template", expression: "`${x} opened`", pattern: "* opened" }),
      trackingCall("src/b.ts", 5, { kind: "dynamic", expression: "isNew ? A : B", alternatives: ["Item Created", "Item Updated"] }),
    ];
    // About the size of n8n: 1,100 call sites, each with a few properties.
    const many = Array.from({ length: 1100 }, (_, i) => ({
      ...trackingCall(`packages/editor-ui/src/components/feature-${i % 40}/Component${i}.vue`, 100 + i, { kind: "literal", name: `Feature ${i} Used` }),
      properties: ["plan", "source", "workflow_id", "node_type"].map((name) => ({ name, valueKind: "unknown" as const })),
    }));
    let tools = await connect(fakeDeps([], few).deps);
    const find = async (args: Record<string, unknown>) => (await tools.call("find_tracking_calls", args)).json;
    try {
      expect((await find({ compact: true })).calls).toEqual([
        { event: "Signed Up", kind: "exact", at: "web/src/a.ts:3" },
        { event: "EVENTS.GONE", kind: "unresolved", at: "web/src/a.ts:9" },
        { event: "* opened", kind: "template", at: "web/src/b.ts:1" },
        { event: "Item Created | Item Updated", kind: "exact", at: "web/src/b.ts:5" },
      ]);
    } finally {
      await tools.close();
    }

    tools = await connect(fakeDeps([], many).deps);
    try {
      // In full detail, the default page is 100 calls and fewer fit.
      const detailed = await find({});
      expect(detailed.returned).toBeLessThanOrEqual(100);
      expect(detailed.next_offset).toBe(detailed.returned);

      const listed: string[] = [];
      let offset: number | undefined = 0;
      let pages = 0;
      while (offset !== undefined) {
        const { text, json } = await tools.call("find_tracking_calls", { compact: true, offset });
        expect(text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
        expect(json.matched).toBe(1100);
        listed.push(...json.calls.map((c: { at: string }) => c.at));
        offset = json.next_offset;
        pages++;
      }
      expect(pages).toBeLessThanOrEqual(3);
      expect(new Set(listed).size).toBe(1100);
    } finally {
      await tools.close();
    }
  });

  it("lists a call too large for a result compact, so paging always moves on", async () => {
    await writeConfig("tracking.config.yaml", "repos: [{ path: app }]\n");
    // Generated code: one call with thousands of properties, more than a whole result holds.
    const huge = {
      ...trackingCall("src/generated.ts", 1, { kind: "literal", name: "Form Submitted" }),
      properties: Array.from({ length: 3000 }, (_, i) => ({ name: `field_${i}_of_the_generated_form`, valueKind: "string" as const })),
    };
    const tools = await connect(fakeDeps([], [huge, trackingCall("src/z.ts", 2, { kind: "literal", name: "Signed Up" })]).deps);
    try {
      const { text, json } = await tools.call("find_tracking_calls", {});
      expect(text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
      expect(json).toMatchObject({ matched: 2, returned: 2, truncated: false, compact: true });
      expect(json.calls[0]).toEqual({ event: "Form Submitted", kind: "exact", at: "web/src/generated.ts:1" });
      expect(json.note).toMatch(/too large to list in full/);
      expect(json.next_offset).toBeUndefined();
    } finally {
      await tools.close();
    }
  });

  it("rejects a negative offset and a limit outside 1-1000", async () => {
    await writeConfig("tracking.config.yaml", "repos: [{ path: app }]\n");
    const tools = await connect(fakeDeps([], []).deps);
    try {
      await expect(tools.call("find_tracking_calls", { offset: -1 })).rejects.toThrow(/offset/);
      await expect(tools.call("find_tracking_calls", { limit: 1001 })).rejects.toThrow(/limit/);
      await expect(tools.call("find_tracking_calls", { limit: 0 })).rejects.toThrow(/limit/);
    } finally {
      await tools.close();
    }
  });
});
