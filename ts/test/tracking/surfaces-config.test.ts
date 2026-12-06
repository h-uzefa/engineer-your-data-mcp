import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UserError } from "../../src/engine/workspace.js";
import { STARTER_CONFIG, didYouMean, displayPath, loadConfig, starterConfig } from "../../src/tracking/config.js";
import { projects, run } from "./fixtures/surfaces/harness.js";

let p: Awaited<ReturnType<typeof projects>>;
beforeAll(async () => {
  p = await projects("eyd-config-");
});
afterAll(async () => {
  await p.cleanup();
});

async function configError(file: string): Promise<string> {
  try {
    await loadConfig(file);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error(`expected ${file} to be rejected`);
}

describe("loadConfig: rule settings, ignores and the other keys of this version", () => {
  it("reads rules, ignore, planCoverage, resolvePackages and per-repo naming", async () => {
    const dir = await p.create({
      "tracking.config.yaml": [
        "repos:",
        "  - { path: app, naming: snake_case }",
        "  - { path: app/legacy, name: legacy, naming: off }",
        "rules:",
        "  naming_convention: off",
        "  unplanned_event: error",
        "ignore:",
        '  - { rule: unplanned_event, event: "debug_*", reason: Internal events }',
        '  - { path: "app/src/legacy/**" }',
        '  - { property: "$*" }',
        "planCoverage: partial",
        'resolvePackages: ["@acme/analytics-events", tracking-names]',
      ].join("\n"),
      "app/legacy/x.ts": "",
    });
    const config = await loadConfig(path.join(dir, "tracking.config.yaml"));
    expect(config).toEqual({
      repos: [
        { name: "app", path: path.join(dir, "app"), naming: "snake_case" },
        { name: "legacy", path: path.join(dir, "app", "legacy"), naming: "off" },
      ],
      wrappers: [],
      destinations: {},
      includeTests: false,
      rules: { naming_convention: "off", unplanned_event: "error" },
      ignore: [
        { rule: "unplanned_event", event: "debug_*", reason: "Internal events" },
        { path: "app/src/legacy/**" },
        { property: "$*" },
      ],
      planCoverage: "partial",
      resolvePackages: ["@acme/analytics-events", "tracking-names"],
    });
  });

  it("suggests the intended spelling of unknown options, from the options valid where they are", async () => {
    const dir = await p.create({
      "typos.yaml": [
        "repos:",
        "  - { path: app, exlude: ['**/legacy/**'], colour: blue }",
        "wrapers: []",
        "wrappers:",
        "  - { callee: track, evnt: { arg: 0 } }",
        "observed:",
        "  - { destination: x, format: posthog, source: e.json, colums: { event: e, timestamp: t } }",
        "rules: { naming: off, unplaned_event: error }",
        "planCoverag: partial",
      ].join("\n"),
    });
    const message = await configError(path.join(dir, "typos.yaml"));
    expect(message).toContain("repos[0].exlude: unknown option (did you mean 'exclude'?)");
    expect(message).toContain("repos[0].colour: unknown option\n");
    expect(message).toContain("wrapers: unknown option (did you mean 'wrappers'?)");
    // `event` is the wrapper's option; `events`-like keys of other objects are not offered.
    expect(message).toContain("wrappers[0].evnt: unknown option (did you mean 'event'?)");
    expect(message).toContain("observed[0].colums: unknown option (did you mean 'columns'?)");
    expect(message).toContain("rules.naming: unknown rule (did you mean 'naming_convention'?)");
    expect(message).toContain("rules.unplaned_event: unknown rule (did you mean 'unplanned_event'?)");
    expect(message).toContain("planCoverag: unknown option (did you mean 'planCoverage'?)");
  });

  it("suggests the intended value of a misspelt choice", async () => {
    const dir = await p.create({
      "values.yaml": [
        "repos: [{ path: app, naming: shouting }]",
        "naming: title case",
        "planCoverage: parital",
        "ignore: [{ rule: unplaned_event }]",
        "rules: { naming_convention: of }",
      ].join("\n"),
    });
    const message = await configError(path.join(dir, "values.yaml"));
    expect(message).toMatch(/naming: Invalid option: expected one of .* \(did you mean 'Title Case'\?\)/);
    expect(message).toMatch(/planCoverage: Invalid option: .* \(did you mean 'partial'\?\)/);
    expect(message).toMatch(/ignore\[0\]\.rule: Invalid option: .* \(did you mean 'unplanned_event'\?\)/);
    expect(message).toMatch(/rules\.naming_convention: Invalid option: .* \(did you mean 'off'\?\)/);
    expect(message).toMatch(/repos\[0\]\.naming: Invalid option: expected one of [^\n]*"off"\n/);
  });

  it("checks that wrappers[].repos name repos of the config, by the names repos end up with", async () => {
    const dir = await p.create({
      "ok.yaml": [
        "repos: [{ path: app }, { path: app/web, name: web }]",
        "wrappers:",
        "  - { callee: track, event: { arg: 0 }, repos: [web] }",
        // A repo without a name is named after its folder.
        "  - { callee: logEvent, event: { arg: 0 }, repos: [app, web] }",
        "  - { callee: capture, event: { arg: 0 } }",
      ].join("\n"),
      "bad.yaml": [
        "repos: [{ path: app }, { path: app/web, name: web }]",
        "wrappers:",
        "  - { callee: track, event: { arg: 0 }, repos: [app, wbe, mobile] }",
        "plan: { file: missing.yaml }",
      ].join("\n"),
      "empty.yaml": "repos: [{ path: app }]\nwrappers: [{ callee: track, event: { arg: 0 }, repos: [] }]\n",
      "app/web/x.ts": "",
    });
    const config = await loadConfig(path.join(dir, "ok.yaml"));
    expect(config.wrappers.map((w) => w.repos)).toEqual([["web"], ["app", "web"], undefined]);

    // Reported with the other problems of the config at once.
    const message = await configError(path.join(dir, "bad.yaml"));
    expect(message).toContain("wrappers[0].repos[1]: 'wbe' is not the name of a repo in this config (app, web); did you mean 'web'?");
    expect(message).toContain("wrappers[0].repos[2]: 'mobile' is not the name of a repo in this config (app, web)\n");
    expect(message).toContain("plan.file: file not found");
    expect(message).not.toContain("wrappers[0].repos[0]");
    expect(await configError(path.join(dir, "empty.yaml"))).toContain(
      "wrappers[0].repos: list at least one repo name, or leave repos out to apply the wrapper to every repo",
    );
  });

  it("validates ignore entries and package names by field", async () => {
    const dir = await p.create({
      "bad.yaml": [
        "repos: [{ path: app }]",
        "ignore:",
        "  - { reason: everything }",
        "  - { path: /home/me/web/src/**, reason: absolute }",
        "  - { event: 'x', note: typo }",
        "resolvePackages: ['../../etc', '@acme/../../x', 'a/b', '/abs', '@ok/fine', '.hidden']",
      ].join("\n"),
    });
    const message = await configError(path.join(dir, "bad.yaml"));
    expect(message).toContain("ignore[0]: give at least one of rule, event, property or path");
    expect(message).toContain("ignore[1].path: is matched against '<repo>/<file>' (e.g. web/src/legacy/**), so it can't be an absolute path");
    expect(message).toContain("ignore[2].note: unknown option");
    for (const i of [0, 1, 2, 3, 5]) expect(message).toContain(`resolvePackages[${i}]: must be an npm package name`);
    expect(message).not.toContain("resolvePackages[4]");
  });

  it("shows paths relative to the working directory", async () => {
    // The working directory as node reports it, through symlinks (the temp folder is one on macOS).
    const dir = await realpath(await p.create({ "tracking.config.yaml": "repos:\n  - path: missing\nplan: { file: plans/plan.yaml }\n" }));
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const message = await configError(path.join(dir, "tracking.config.yaml"));
      expect(message).toMatch(/^Invalid config tracking\.config\.yaml:/);
      expect(message).toContain("repos[0].path: directory not found: missing (resolved to missing)");
      expect(message).toContain("plan.file: file not found: plans/plan.yaml (resolved to plans/plan.yaml)");
      await expect(loadConfig("nope.yaml")).rejects.toThrow("Config file not found: nope.yaml");
    } finally {
      process.chdir(cwd);
    }
    expect(displayPath(path.join(cwd, "a", "b.yaml"))).toBe("a/b.yaml");
    expect(displayPath(cwd)).toBe(".");
    expect(displayPath(path.dirname(cwd))).toBe(path.dirname(cwd));
  });

  it("confines repo and plan paths through the caller's check before looking at them", async () => {
    const dir = await p.create({ "c.yaml": "repos: [{ path: app }, { path: ../elsewhere }]\nplan: { file: ../plan.yaml }\n" });
    const seen: string[] = [];
    const confine = async (absolute: string) => {
      seen.push(absolute);
      if (!absolute.startsWith(dir + path.sep)) throw new UserError("Path is outside the workspace");
      return absolute;
    };
    const message = await loadConfig(path.join(dir, "c.yaml"), { confine }).then(
      () => "",
      (err: Error) => err.message,
    );
    expect(seen).toEqual([path.join(dir, "app"), path.join(path.dirname(dir), "elsewhere"), path.join(path.dirname(dir), "plan.yaml")]);
    // Rejected paths are reported as such, never as missing: their existence is not looked up.
    expect(message).toContain("repos[1].path: Path is outside the workspace");
    expect(message).toContain("plan.file: Path is outside the workspace");
    expect(message).not.toContain("not found");
  });
});

describe("didYouMean", () => {
  it.each([
    ["exlude", ["include", "exclude"], "exclude"],
    ["wrapers", ["wrappers", "repos"], "wrappers"],
    ["include_tests", ["includeTests"], "includeTests"],
    ["evnet", ["event", "property"], "event"],
    ["naming", ["naming_convention", "near_duplicate_names"], "naming_convention"],
    ["colour", ["include", "exclude", "name"], undefined],
    ["x", ["max", "arg"], undefined],
    ["", ["a"], undefined],
  ])("%s → %s", (input, candidates, expected) => {
    expect(didYouMean(input, candidates)).toBe(expected);
  });
});

describe("audit init", () => {
  it("creates missing parent folders and points the starter config at the folder it ran in", async () => {
    const dir = await p.create();
    const created = await run(["init", "--config", "ci/audit/tracking.yaml"], {}, dir);
    expect(created).toMatchObject({ code: 0, stdout: "" });
    expect(created.stderr).toContain("Wrote ci/audit/tracking.yaml. Point `repos` at your code, then run: engineer-your-data audit --config ci/audit/tracking.yaml");
    const file = path.join(dir, "ci", "audit", "tracking.yaml");
    expect(await readFile(file, "utf8")).toBe(starterConfig("../.."));
    expect((await loadConfig(file)).repos).toEqual([{ name: path.basename(dir), path: dir }]);

    const again = await run(["init", "--config", "ci/audit/tracking.yaml"], {}, dir);
    expect(again.code).toBe(2);
    expect(again.stderr).toContain("ci/audit/tracking.yaml already exists");
  });

  it("exits 2 when the parent folder can't be created", async () => {
    const dir = await p.create({ "ci": "a file, not a folder" });
    const result = await run(["init", "--config", "ci/tracking.yaml"], {}, dir);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^error: Cannot create the folder for .*ci[\\/]tracking\.yaml/);
  });

  it("quotes a repo path YAML would misread", async () => {
    expect(starterConfig("../my repo: x")).toContain('  - path: "../my repo: x"\n');
    expect(STARTER_CONFIG).toContain("  - path: .\n");
    // A folder name YAML reads as a number, a boolean or null (init run in ./2024 with --config ../t.yaml).
    for (const folder of ["2024", "1e3", "0x1F", "true", "null", "~", ".5"]) {
      expect((parse(starterConfig(folder)) as { repos: { path: unknown }[] }).repos[0]!.path, folder).toBe(folder);
    }
  });

  it("documents the options of this version in the starter config, and it loads", async () => {
    for (const option of ["rules", "ignore", "planCoverage", "resolvePackages", "naming", "group", "returnedBy", "thresholds"]) {
      expect(STARTER_CONFIG).toMatch(new RegExp(`^ *#? *-? *${option}:`, "m"));
    }
    expect(STARTER_CONFIG).toContain("// tracking-audit-ignore naming_convention, unplanned_event");
    const dir = await p.create();
    await writeFile(path.join(dir, "t.yaml"), STARTER_CONFIG);
    await expect(loadConfig(path.join(dir, "t.yaml"))).resolves.toMatchObject({ repos: [{ path: dir }] });
  });
});
