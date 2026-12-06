import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { sarifProblems } from "./fixtures/report/sarif-check.js";

/**
 * Runs the shell steps of the composite GitHub Action (../../../action.yml)
 * locally, the way the runner does (`bash --noprofile --norc -eo pipefail`),
 * with the runner's files and variables faked and `gh`/`npm` stubbed. The
 * steps that `uses:` other actions (setup-node, upload-sarif) are GitHub's
 * and are not run here. Needs bash and the built CLI (`npm run build`).
 */
const ROOT = path.resolve(import.meta.dirname, "../../..");
const CLI = path.join(ROOT, "ts", "dist", "cli.js");
const runnable = process.platform !== "win32" && existsSync(CLI);
/** Absolute, so a step can be run with a PATH that leaves out a tool (gh, node). */
const BASH = runnable ? spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim() : "bash";
/** What the "Find the audit CLI" step hands the later steps when the action runs from its own source. */
const SOURCE_CLI = { CLI, CLI_LABEL: "the action's source" };

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  "continue-on-error"?: string;
}

interface Action {
  inputs: Record<string, { description: string; default: string }>;
  outputs: Record<string, { value: string }>;
  runs: { using: string; steps: Step[] };
}

let tmp: string;
let action: Action;
let steps: Step[];

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "eyd-action-"));
  action = parse(await readFile(path.join(ROOT, "action.yml"), "utf8")) as Action;
  expect(action.runs.using).toBe("composite");
  steps = action.runs.steps;
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function script(name: string): string {
  const step = steps.find((s) => s.name === name);
  if (!step?.run) throw new Error(`action.yml has no run step named "${name}"`);
  return step.run;
}

let count = 0;
/** A fresh fake runner: workspace with a config and an app, temp dir, output files and a bin dir for stubs. */
async function runner(files: Record<string, string>) {
  const dir = path.join(tmp, `r${++count}`);
  const workspace = path.join(dir, "workspace");
  const temp = path.join(dir, "runner-temp");
  const bin = path.join(dir, "bin");
  for (const d of [workspace, temp, bin]) await mkdir(d, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(workspace, name)), { recursive: true });
    await writeFile(path.join(workspace, name), content);
  }
  const output = path.join(dir, "github-output");
  const summary = path.join(dir, "step-summary");
  await writeFile(output, "");
  await writeFile(summary, "");
  const exec = (run: string, env: Record<string, string>) => {
    const result = spawnSync(BASH, ["--noprofile", "--norc", "-eo", "pipefail", "-c", run], {
      cwd: workspace,
      encoding: "utf8",
      env: {
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        HOME: process.env.HOME ?? dir,
        GITHUB_ACTION_PATH: ROOT,
        GITHUB_WORKSPACE: workspace,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        ...env,
      },
    });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const outputs = async () =>
    Object.fromEntries(
      (await readFile(output, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
  const stub = async (name: string, body: string) => {
    await writeFile(path.join(bin, name), `#!${BASH}\n${body}\n`);
    await chmod(path.join(bin, name), 0o755);
  };
  return { dir, workspace, temp, bin, exec, outputs, stub, summary };
}

/** A stand-in for an older release's CLI: `audit --help` without --baseline, and otherwise the MCP server, which exits 0 on EOF. */
async function oldCli(dir: string): Promise<string> {
  const file = path.join(dir, "old-cli.js");
  await writeFile(file, `if (process.argv.includes("--help")) console.log("Usage: engineer-your-data audit [--config <file>]");\n`);
  return file;
}

const APP = {
  "tracking.config.yaml": "repos: [{ path: app }]\nplan: { file: plan.yaml }\n",
  "plan.yaml": [
    "events:",
    "  - name: Signed Up",
    "    properties:",
    "      - { name: plan, type: string, required: true }",
    "  - name: Report Downloaded",
    "",
  ].join("\n"),
  "app/src/signup.ts": `import posthog from "posthog-js";\nexport const done = () => posthog.capture("Signed Up", { plan: 3 });\n`,
};

describe.runIf(runnable)("GitHub Action steps", () => {
  it("runs the audit from the action's source, writes both reports and the step summary, and fails on errors", async () => {
    const r = await runner(APP);
    const result = r.exec(script("Run the tracking audit"), { CONFIG: "tracking.config.yaml", FAIL_ON: "error", ...SOURCE_CLI });
    expect(result, result.stderr).toMatchObject({ code: 0 });
    const out = await r.outputs();
    // property_type_mismatch (plan is a number) is an error, so the audit exits 1 and the last step fails the job.
    expect(out["exit-code"]).toBe("1");
    const md = await readFile(out["markdown-file"]!, "utf8");
    expect(md).toContain("## Tracking audit");
    expect(md).toContain("property_type_mismatch");
    expect(await readFile(r.summary, "utf8")).toBe(md);
    const sarif = JSON.parse(await readFile(out["sarif-file"]!, "utf8"));
    // Every result is located (the planned-but-unsent event at its plan line), as code scanning requires.
    expect(sarifProblems(sarif, { requireLocations: true })).toEqual([]);
    const uris = sarif.runs[0].results.flatMap((res: { locations: { physicalLocation: { artifactLocation: { uri: string } } }[] }) =>
      res.locations.map((l) => l.physicalLocation.artifactLocation.uri),
    );
    expect(uris).toContain("app/src/signup.ts");
    expect(uris).toContain("plan.yaml");

    const fail = r.exec(script("Fail on findings"), { CODE: out["exit-code"]!, FAIL_ON: "error" });
    expect(fail.code).toBe(1);
    expect(fail.stdout).toContain("::error title=Tracking audit::Found tracking issues at or above 'error'");
  });

  it("stops with exit code 2 and says why when an npm version runs without writing a report", async () => {
    const r = await runner(APP);
    // A version without the audit command starts the MCP server, which exits 0 on EOF.
    const CLI_LABEL = "engineer-your-data@0.2.0 from npm";
    const result = r.exec(script("Run the tracking audit"), { CONFIG: "tracking.config.yaml", FAIL_ON: "error", CLI: await oldCli(r.dir), CLI_LABEL });
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("::error title=Tracking audit::The audit from engineer-your-data@0.2.0 from npm exited with code 0 without writing a report");
    expect((await r.outputs())["exit-code"]).toBe("2");
  });

  it("warns with an annotation when no tracking call was found, which is not a clean pass", async () => {
    const r = await runner({ "tracking.config.yaml": "repos: [{ path: app }]\n", "app/README.md": "# no code\n" });
    const result = r.exec(script("Run the tracking audit"), { CONFIG: "tracking.config.yaml", FAIL_ON: "error", ...SOURCE_CLI });
    expect(result, result.stderr).toMatchObject({ code: 0 });
    expect((await r.outputs())["exit-code"]).toBe("0");
    expect(result.stdout).toContain("::warning title=Tracking audit::No tracking calls were found in the audited code, so nothing in code was checked.");
    expect(result.stderr).toContain("this is not a clean pass");
    const quiet = await runner(APP);
    expect(quiet.exec(script("Run the tracking audit"), { CONFIG: "tracking.config.yaml", FAIL_ON: "error", ...SOURCE_CLI }).stdout).not.toContain("::warning");
  });

  it("exits 2 with the CLI's message when the config is invalid", async () => {
    const r = await runner({ "tracking.config.yaml": "repos: []\n" });
    const result = r.exec(script("Run the tracking audit"), { CONFIG: "tracking.config.yaml", FAIL_ON: "error", ...SOURCE_CLI });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("repos: list at least one repo to scan");
    expect(result.stdout).toContain("::error title=Tracking audit::The audit could not run (exit code 2)");
  });

  /** A report with `findings` new findings, as the comment step finds it: Markdown and JSON side by side. */
  async function reports(r: Awaited<ReturnType<typeof runner>>, findings: number, markdown = "## Tracking audit\n\nSome findings.\n") {
    const report = path.join(r.dir, "report.md");
    await writeFile(report, markdown);
    const json = path.join(r.dir, "report.json");
    await writeFile(json, JSON.stringify({ findings: Array.from({ length: findings }, (_, i) => ({ rule: "unplanned_event", event: `E${i}` })) }));
    return { REPORT: report, JSON_REPORT: json };
  }

  /** A gh that logs its arguments, lists the comment ids in GH_IDS, and fails the requests whose method is in GH_FAIL with a 403. */
  async function fakeGh(r: Awaited<ReturnType<typeof runner>>) {
    const log = path.join(r.dir, "gh.log");
    await r.stub(
      "gh",
      [
        `printf '%s\\n' "$*" >> "${log}"`,
        `if [[ " $* " == *" --paginate "* ]]; then`,
        `  if [[ "$GH_FAIL" == *LIST* ]]; then echo "gh: Resource not accessible by integration (HTTP 403)" >&2; exit 1; fi`,
        `  printf '%s' "$GH_IDS"; exit 0`,
        `fi`,
        `for m in POST PATCH; do`,
        `  if [[ " $* " == *" --method $m "* && "$GH_FAIL" == *$m* ]]; then echo "gh: Resource not accessible by integration (HTTP 403)" >&2; exit 1; fi`,
        `done`,
      ].join("\n"),
    );
    return { calls: async () => (existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n") : []) };
  }

  const PR_ENV = { REPO: "o/r", HEAD_REPO: "o/r", PR: "7", RUN_URL: "https://example.test/run", GH_TOKEN: "t", ACTOR: "someone" };

  it("creates one pull request comment per config, then updates it, through gh api", async () => {
    const r = await runner({});
    const gh = await fakeGh(r);
    const env = { ...PR_ENV, CONFIG: "ci/a b.yaml", ...(await reports(r, 2)) };

    expect(r.exec(script("Comment on the pull request"), { ...env, GH_IDS: "" }).code).toBe(0);
    expect(r.exec(script("Comment on the pull request"), { ...env, GH_IDS: "42\n43" }).code).toBe(0);
    const calls = await gh.calls();
    expect(calls[0]).toMatch(/^api --paginate repos\/o\/r\/issues\/7\/comments --jq /);
    expect(calls[1]).toBe(`api --method POST repos/o/r/issues/7/comments -F body=@${path.join(r.dir, "comment.md")}`);
    expect(calls[3]).toBe(`api --method PATCH repos/o/r/issues/comments/42 -F body=@${path.join(r.dir, "comment.md")}`);
    const body = await readFile(path.join(r.dir, "comment.md"), "utf8");
    // The marker names the config (unsafe characters replaced), so each config keeps its own comment.
    expect(body).toBe("<!-- engineer-your-data:tracking-audit config=ci/a_b.yaml -->\n## Tracking audit\n\nSome findings.\n");
  });

  it("doesn't comment without new findings, and turns an earlier comment into a short note instead of leaving its findings up", async () => {
    const r = await runner({});
    const gh = await fakeGh(r);
    const env = { ...PR_ENV, CONFIG: "c.yaml", BASELINE_USED: "base", BASE_REF: "main", ...(await reports(r, 0)) };

    const none = r.exec(script("Comment on the pull request"), { ...env, GH_IDS: "" });
    expect(none).toMatchObject({ code: 0 });
    expect(none.stdout).toContain("No new tracking findings, so no comment.");
    // Only the lookup: nothing is posted.
    expect(await gh.calls()).toEqual([expect.stringMatching(/^api --paginate /)]);

    const earlier = r.exec(script("Comment on the pull request"), { ...env, GH_IDS: "42" });
    expect(earlier.code).toBe(0);
    expect((await gh.calls())[2]).toBe(`api --method PATCH repos/o/r/issues/comments/42 -F body=@${path.join(r.dir, "comment.md")}`);
    expect(await readFile(path.join(r.dir, "comment.md"), "utf8")).toBe(
      "<!-- engineer-your-data:tracking-audit config=c.yaml -->\n## Tracking audit\n\n" +
        "No new tracking findings: this pull request adds none (findings already on `main` are left out). The report is in the [job summary](https://example.test/run).\n",
    );

    // Without a baseline, no finding at all.
    expect(r.exec(script("Comment on the pull request"), { ...env, BASELINE_USED: "", GH_IDS: "42" }).code).toBe(0);
    expect(await readFile(path.join(r.dir, "comment.md"), "utf8")).toContain("\nNo tracking findings. The report is in the [job summary]");
  });

  it("never fails the run over the comment: a 403 from GitHub (a read-only token) becomes a notice", async () => {
    const r = await runner({});
    const gh = await fakeGh(r);
    const env = { ...PR_ENV, CONFIG: "c.yaml", ...(await reports(r, 1)) };

    const post = r.exec(script("Comment on the pull request"), { ...env, GH_IDS: "", GH_FAIL: "POST" });
    expect(post).toMatchObject({ code: 0, stderr: "" });
    expect(post.stdout).toContain(
      "::notice title=Tracking audit::Could not post the pull request comment, so the report is in the job summary instead (gh: Resource not accessible by integration (HTTP 403)). " +
        "Commenting needs 'permissions: pull-requests: write'; set comment to false to skip it.",
    );
    const patch = r.exec(script("Comment on the pull request"), { ...env, GH_IDS: "42", GH_FAIL: "PATCH" });
    expect(patch.code).toBe(0);
    expect(patch.stdout).toContain("::notice title=Tracking audit::Could not post the pull request comment");

    const list = r.exec(script("Comment on the pull request"), { ...env, GH_FAIL: "LIST" });
    expect(list.code).toBe(0);
    expect(list.stdout).toContain("::notice title=Tracking audit::Could not read the pull request's comments, so the report is in the job summary instead of a comment (gh: Resource not accessible");
    expect((await gh.calls()).filter((c) => c.includes("--method"))).toHaveLength(2);
  });

  it("skips the comment for Dependabot and when gh is missing, with a notice", async () => {
    const r = await runner({});
    const gh = await fakeGh(r);
    const env = { ...PR_ENV, CONFIG: "c.yaml", ...(await reports(r, 1)) };
    const dependabot = r.exec(script("Comment on the pull request"), { ...env, ACTOR: "dependabot[bot]" });
    expect(dependabot.code).toBe(0);
    expect(dependabot.stdout).toContain("::notice title=Tracking audit::Dependabot's pull requests get a read-only token");
    expect(await gh.calls()).toEqual([]);

    // A PATH without gh (nor anything else; the checks before it need only bash).
    const empty = path.join(r.dir, "empty-bin");
    await mkdir(empty);
    const noGh = r.exec(script("Comment on the pull request"), { ...env, PATH: empty });
    expect(noGh.code).toBe(0);
    expect(noGh.stdout).toContain("::notice title=Tracking audit::The GitHub CLI (gh) is not installed on this runner");
  });

  it("truncates a comment over GitHub's limit and links the job summary", async () => {
    const r = await runner({});
    await r.stub("gh", "exit 0");
    const env = { ...PR_ENV, CONFIG: "c.yaml", ...(await reports(r, 1, `${"- a long finding line\n".repeat(4000)}`)) };
    expect(r.exec(script("Comment on the pull request"), env).code).toBe(0);
    const body = await readFile(path.join(r.dir, "comment.md"), "utf8");
    expect(body.length).toBeLessThan(65_536);
    expect(body).toContain("_Report truncated. The full report is in the [job summary](https://example.test/run)._");
  });

  it("skips the comment on pull requests from forks, whose token is read-only", async () => {
    const r = await runner({});
    await r.stub("gh", "echo called >&2; exit 1");
    const env = { CONFIG: "c.yaml", REPORT: "/nonexistent", JSON_REPORT: "/nonexistent", REPO: "o/r", HEAD_REPO: "fork/r", PR: "1", RUN_URL: "u" };
    const result = r.exec(script("Comment on the pull request"), env);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("::notice title=Tracking audit::Pull requests from forks get a read-only token");
    expect(result.stderr).not.toContain("called");
  });

  it("only builds the source when the action's dist is missing", async () => {
    const r = await runner({});
    await r.stub("npm", "echo npm-called; exit 1");
    // dist/cli.js exists here (the tests run after the build), so neither npm ci nor the build runs.
    const result = r.exec(script("Build the audit from the action's source"), {});
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("npm-called");
  });

  it("says in the pull request comment when findings already on the base branch are left out", async () => {
    const r = await runner({});
    await r.stub("gh", "exit 0");
    const env = { ...PR_ENV, CONFIG: "c.yaml", BASE_REF: "main", BASELINE_USED: "base", ...(await reports(r, 1, "## Tracking audit\n")) };
    expect(r.exec(script("Comment on the pull request"), env).code).toBe(0);
    expect(await readFile(path.join(r.dir, "comment.md"), "utf8")).toBe(
      "<!-- engineer-your-data:tracking-audit config=c.yaml -->\n_Only findings this pull request adds are listed; those already on `main` are left out._\n\n## Tracking audit\n",
    );
  });

  it("checks its inputs before doing anything", async () => {
    const r = await runner({});
    const ok = { FAIL_ON: "error", COMMENT: "true", UPLOAD_SARIF: "auto", BASELINE: "auto", VERSION: "", CLI_PATH: "" };
    expect(r.exec(script("Check the inputs"), ok).code).toBe(0);
    expect(r.exec(script("Check the inputs"), { ...ok, CLI_PATH: "ts/dist/cli.js" }).code).toBe(0);
    const bad = r.exec(script("Check the inputs"), { ...ok, UPLOAD_SARIF: "yes", COMMENT: "1", BASELINE: "", VERSION: "0.3.0", CLI_PATH: "ts/dist/cli.js" });
    expect(bad.code).toBe(2);
    expect(bad.stdout).toContain("::error title=Tracking audit::Input upload-sarif must be one of: auto true false (got 'yes').");
    expect(bad.stdout).toContain("::error title=Tracking audit::Input comment must be one of: true false (got '1').");
    expect(bad.stdout).toContain("::error title=Tracking audit::Input baseline must be auto, none or the path of a JSON report.");
    expect(bad.stdout).toContain("::error title=Tracking audit::Set either version (an npm release) or cli-path (a CLI built in the workspace), not both.");
  });

  it("sets up Node only when the runner has none, or one older than 22, so the caller's Node stays", async () => {
    const r = await runner({});
    const current = r.exec(script("Check for Node.js"), {});
    expect(current, current.stderr).toMatchObject({ code: 0 });
    // The node on PATH, which the tests (like CI) run on Node 22 or later.
    expect(current.stdout).toMatch(/^Using the runner's Node\.js v\d+\.\d+\.\d+\.$/m);
    expect((await r.outputs()).setup).toBe("false");

    await r.stub("node", `if [ "$1" = "-p" ]; then echo 20; else echo v20.11.0; fi`);
    const old = r.exec(script("Check for Node.js"), {});
    expect(old.stdout).toContain("Node.js v20.11.0 is older than 22, which the audit needs; setting up Node.js 22.");
    expect((await r.outputs()).setup).toBe("true");

    const empty = path.join(r.dir, "empty-bin");
    await mkdir(empty);
    const none = r.exec(script("Check for Node.js"), { PATH: empty });
    expect(none.stdout).toContain("Node.js is not installed; setting up Node.js 22.");
    expect((await r.outputs()).setup).toBe("true");
  });

  it("finds the CLI to run: the action's source, a CLI built in the workspace, or an npm release", async () => {
    const r = await runner({ "tools/eyd/dist/cli.js": "" });
    const find = async (env: Record<string, string>) => {
      await writeFile(path.join(r.dir, "github-output"), "");
      const result = r.exec(script("Find the audit CLI"), { VERSION: "", CLI_PATH: "", ...env });
      return { ...result, out: await r.outputs() };
    };
    expect((await find({})).out).toEqual({ path: CLI, label: "the action's source" });

    // Relative to the working directory, made absolute: the base audit runs elsewhere.
    const local = await find({ CLI_PATH: "tools/eyd/dist/cli.js" });
    expect(local.out.label).toBe("the CLI at tools/eyd/dist/cli.js");
    expect(path.isAbsolute(local.out.path!)).toBe(true);
    expect(await realpath(local.out.path!)).toBe(await realpath(path.join(r.workspace, "tools/eyd/dist/cli.js")));
    const missing = await find({ CLI_PATH: "ts/dist/cli.js" });
    expect(missing.code).toBe(2);
    expect(missing.stdout).toContain("::error title=Tracking audit::Input cli-path: there is no file ts/dist/cli.js");

    // npm installs the release into a folder of its own; the command is the package's bin.
    await r.stub(
      "npm",
      [
        `prefix=$3; spec=\${@: -1}`,
        `if [ "$spec" = "engineer-your-data@9.9.9" ]; then echo "npm error 404" >&2; exit 1; fi`,
        `mkdir -p "$prefix/node_modules/engineer-your-data/bin"`,
        `echo '{"name":"engineer-your-data","bin":{"engineer-your-data":"bin/run.js"}}' > "$prefix/node_modules/engineer-your-data/package.json"`,
      ].join("\n"),
    );
    const npm = await find({ VERSION: "0.3.0" });
    expect(npm, npm.stderr).toMatchObject({ code: 0 });
    expect(npm.out.label).toBe("engineer-your-data@0.3.0 from npm");
    expect(npm.out.path).toMatch(/engineer-your-data\.\w+\/node_modules\/engineer-your-data\/bin\/run\.js$/);
    expect(npm.out.path!.startsWith(r.temp)).toBe(true);
    const unpublished = await find({ VERSION: "9.9.9" });
    expect(unpublished.code).toBe(2);
    expect(unpublished.stdout).toContain("::error title=Tracking audit::Could not install engineer-your-data@9.9.9 from npm");
  });

  it("explains a skipped SARIF upload with a notice", async () => {
    const r = await runner({});
    const result = r.exec(script("Explain a skipped upload"), {});
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^::notice title=Tracking audit::Findings were not uploaded to code scanning/);
  });
});

describe("GitHub Action structure", () => {
  it("declares its inputs with their defaults, and its outputs", () => {
    expect(Object.fromEntries(Object.entries(action.inputs).map(([name, input]) => [name, input.default]))).toEqual({
      config: "tracking.config.yaml",
      "fail-on": "error",
      comment: "true",
      baseline: "auto",
      "upload-sarif": "auto",
      version: "",
      "cli-path": "",
    });
    for (const input of Object.values(action.inputs)) expect(input.description.length).toBeGreaterThan(20);
    expect(Object.keys(action.outputs)).toEqual(["exit-code", "markdown-file", "sarif-file", "json-file"]);
  });

  it("runs its steps in order: inputs, node, build, CLI, base audit, head audit, upload, comment, result", () => {
    expect(steps.map((s) => s.name ?? s.uses)).toEqual([
      "Check the inputs",
      "Check for Node.js",
      "actions/setup-node@v7",
      "Build the audit from the action's source",
      "Find the audit CLI",
      "Audit the base branch",
      "Run the tracking audit",
      "Upload SARIF to code scanning",
      "Explain a skipped upload",
      "Comment on the pull request",
      "Fail on findings",
    ]);
  });

  it("sets up Node only when needed, builds only without version or cli-path, and runs one CLI everywhere", () => {
    expect(steps.find((s) => s.uses === "actions/setup-node@v7")!.if).toBe("steps.node.outputs.setup == 'true'");
    expect(steps.find((s) => s.name === "Build the audit from the action's source")!.if).toBe("inputs.version == '' && inputs.cli-path == ''");
    expect(steps.find((s) => s.name === "Find the audit CLI")).toMatchObject({ id: "cli", env: { VERSION: "${{ inputs.version }}", CLI_PATH: "${{ inputs.cli-path }}" } });
    for (const name of ["Audit the base branch", "Run the tracking audit"]) {
      const step = steps.find((s) => s.name === name)!;
      expect(step.env, name).toMatchObject({ CLI: "${{ steps.cli.outputs.path }}", CLI_LABEL: "${{ steps.cli.outputs.label }}" });
      expect(step.run, name).not.toMatch(/npx|engineer-your-data@/);
    }
  });

  it("gives the comment step what it needs to skip, count new findings and say why it didn't comment", () => {
    expect(steps.find((s) => s.name === "Comment on the pull request")!.env).toMatchObject({
      JSON_REPORT: "${{ steps.audit.outputs.json-file }}",
      ACTOR: "${{ github.actor }}",
    });
  });

  it("pins every action it uses to an existing major version", () => {
    // Checked against each repository's releases (gh api repos/<owner>/<repo>/releases): setup-node v7.2.0, codeql-action v4.39.5.
    const uses = steps.flatMap((s) => (s.uses ? [s.uses] : []));
    expect(uses).toEqual(["actions/setup-node@v7", "github/codeql-action/upload-sarif@v4"]);
    for (const ref of uses) expect(ref).toMatch(/^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@v\d+$/);
  });

  it("audits the base branch only for pull requests with baseline auto, and hands its report to the head audit", () => {
    const base = steps.find((s) => s.name === "Audit the base branch")!;
    expect(base).toMatchObject({ id: "base", if: "inputs.baseline == 'auto' && github.event_name == 'pull_request'" });
    expect(base.env).toMatchObject({ CONFIG: "${{ inputs.config }}", BASE_SHA: "${{ github.event.pull_request.base.sha }}" });
    const head = steps.find((s) => s.name === "Run the tracking audit")!;
    expect(head.env).toMatchObject({ BASELINE: "${{ inputs.baseline }}", BASE_FILE: "${{ steps.base.outputs.file }}" });
  });

  it("uploads SARIF unless turned off, and in auto mode carries on when code scanning is unavailable", () => {
    const upload = steps.find((s) => s.name === "Upload SARIF to code scanning")!;
    expect(upload).toMatchObject({ id: "upload", if: "inputs.upload-sarif != 'false'", "continue-on-error": "${{ inputs.upload-sarif == 'auto' }}" });
    expect(steps.find((s) => s.name === "Explain a skipped upload")!.if).toBe("steps.upload.outcome == 'failure'");
  });

  it("takes the job's result from the head audit", () => {
    const fail = steps.find((s) => s.name === "Fail on findings")!;
    expect(fail.if).toBe("steps.audit.outputs.exit-code != '0'");
    expect(fail.env).toMatchObject({ CODE: "${{ steps.audit.outputs.exit-code }}" });
    expect(action.outputs["exit-code"]!.value).toBe("${{ steps.audit.outputs.exit-code }}");
  });

  it("passes inputs to scripts only through env", () => {
    for (const step of steps) if (step.run) expect(step.run, step.name).not.toContain("${{");
  });
});

/** Git without the user's or the system's config (no signing, hooks or aliases), with a fixed identity. */
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
};
const hasGit = spawnSync("git", ["--version"]).status === 0;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// Each test makes git repositories and worktrees and runs the CLI two or three times: up to 1.5 s locally, but
// 4 to 5.5 s on shared macOS runners, over the 5 s default.
describe.runIf(runnable && hasGit)("GitHub Action baseline on pull requests", { timeout: 30_000 }, () => {
  /**
   * An origin repository whose main branch has the audit config, a plan and a call with an error, and a
   * feature branch adding a call with a new warning; the runner's workspace is a one-commit clone of the
   * feature branch, as actions/checkout makes.
   */
  async function pullRequest(base: Record<string, string> = APP, change: Record<string, string> = {}) {
    const r = await runner({});
    const origin = path.join(r.dir, "origin");
    await mkdir(origin);
    git(origin, "init", "-q", "-b", "main");
    for (const [name, content] of Object.entries(base)) {
      await mkdir(path.dirname(path.join(origin, name)), { recursive: true });
      await writeFile(path.join(origin, name), content);
    }
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "base");
    const baseSha = git(origin, "rev-parse", "HEAD");
    git(origin, "checkout", "-q", "-b", "feature");
    const head = {
      "app/src/report.ts": `import posthog from "posthog-js";\nexport const report = () => posthog.capture("Report Downloaded", { format: "csv" });\n`,
      ...change,
    };
    for (const [name, content] of Object.entries(head)) {
      await mkdir(path.dirname(path.join(origin, name)), { recursive: true });
      await writeFile(path.join(origin, name), content);
    }
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "head");
    git(r.workspace, "clone", "-q", "--depth=1", "--branch", "feature", pathToFileURL(origin).href, ".");
    const env = { ...GIT_ENV, CONFIG: "tracking.config.yaml", ...SOURCE_CLI, BASE_SHA: baseSha, BASE_REF: "main" };
    return { r, env, baseSha };
  }

  it("audits a multi-repo config: a sibling repo stays where it is, and installed packages resolve as in the head audit", async () => {
    const { r, env } = await pullRequest({
      "tracking.config.yaml": "repos: [{ path: app }, { path: ../shared }]\nplan: { file: plan.yaml }\nresolvePackages: ['@acme/events']\n",
      "plan.yaml": APP["plan.yaml"],
      ".gitignore": "node_modules/\n",
      "app/src/signup.ts": `import posthog from "posthog-js";\nimport { EVENTS } from "@acme/events";\nexport const done = () => posthog.capture(EVENTS.SIGNED_UP, { plan: 3 });\n`,
    });
    // A repo checked out next to this one (actions/checkout with another `path`), and the app's dependencies, installed
    // in the checkout only: the base worktree has neither.
    await mkdir(path.join(r.dir, "shared/src"), { recursive: true });
    await writeFile(path.join(r.dir, "shared/src/track.ts"), `import posthog from "posthog-js";\nexport const t = () => posthog.capture("Shared Thing Happened", {});\n`);
    const installed = path.join(r.workspace, "app/node_modules/@acme/events");
    await mkdir(installed, { recursive: true });
    await writeFile(path.join(installed, "package.json"), JSON.stringify({ name: "@acme/events", version: "1.0.0", main: "index.js" }));
    await writeFile(path.join(installed, "index.js"), `export const EVENTS = { SIGNED_UP: "Signed Up" };\n`);

    const base = r.exec(script("Audit the base branch"), env);
    expect(base, base.stderr + base.stdout).toMatchObject({ code: 0 });
    expect(base.stdout).not.toContain("::warning");
    const file = (await r.outputs()).file!;
    expect(file).toBeDefined();
    const known = JSON.parse(await readFile(file, "utf8")) as { findings: { rule: string; event?: string; evidence: { calls?: { repo: string }[] } }[] };
    // The constant resolved through the package (no unresolved name), and the sibling repo was read under its own name.
    expect(known.findings.map((f) => `${f.rule}:${f.event}`).sort()).toEqual([
      "planned_not_in_code:Report Downloaded",
      "property_type_mismatch:Signed Up",
      "unplanned_event:Shared Thing Happened",
    ]);
    expect(new Set(known.findings.flatMap((f) => (f.evidence.calls ?? []).map((c) => c.repo)))).toEqual(new Set(["app", "shared"]));
    // The worktree is gone, and what it was given came from links or copies: the checkout's package is untouched.
    expect(git(r.workspace, "worktree", "list").split("\n")).toHaveLength(1);
    expect(await readFile(path.join(installed, "index.js"), "utf8")).toContain("Signed Up");
    expect((await stat(path.join(installed, "index.js"))).nlink).toBe(1);

    // Every base finding matches its head counterpart, so only the pull request's own finding is new.
    const head = r.exec(script("Run the tracking audit"), { ...env, FAIL_ON: "warning", BASELINE: "auto", BASE_FILE: file });
    expect(head, head.stderr).toMatchObject({ code: 0 });
    const out = await r.outputs();
    expect(out["exit-code"]).toBe("1");
    const report = JSON.parse(await readFile(out["json-file"]!, "utf8")) as { findings: { rule: string }[] };
    expect(report.findings.map((f) => f.rule)).toEqual(["property_unplanned"]);
    expect(head.stderr).toContain("left out: 2 in the baseline");
  });

  it("gives the base audit the files of an installed package that the head audit reads, and no others", async () => {
    // The package's entry point is reached only through a symlinked folder, which the audit doesn't follow (like
    // its own node_modules and hidden folders), so neither audit resolves the constant: the base audit must not
    // read more of the package than the head audit, or its finding differs and the head's looks new.
    const { r, env } = await pullRequest({
      "tracking.config.yaml": "repos: [{ path: app }]\nplan: { file: plan.yaml }\nresolvePackages: ['@acme/events']\n",
      "plan.yaml": APP["plan.yaml"],
      ".gitignore": "node_modules/\n",
      "app/src/signup.ts": `import posthog from "posthog-js";\nimport { EVENTS } from "@acme/events";\nexport const done = () => posthog.capture(EVENTS.SIGNED_UP, { plan: "pro" });\n`,
    });
    const installed = path.join(r.workspace, "app/node_modules/@acme/events");
    await mkdir(path.join(installed, "src"), { recursive: true });
    await writeFile(path.join(installed, "package.json"), JSON.stringify({ name: "@acme/events", version: "1.0.0", main: "dist/index.js" }));
    await writeFile(path.join(installed, "src/index.js"), `export const EVENTS = { SIGNED_UP: "Signed Up" };\n`);
    await symlink("src", path.join(installed, "dist"));

    const base = r.exec(script("Audit the base branch"), env);
    expect(base, base.stderr + base.stdout).toMatchObject({ code: 0 });
    const file = (await r.outputs()).file!;
    const head = r.exec(script("Run the tracking audit"), { ...env, FAIL_ON: "warning", BASELINE: "auto", BASE_FILE: file });
    expect(head, head.stderr).toMatchObject({ code: 0 });
    const report = JSON.parse(await readFile((await r.outputs())["json-file"]!, "utf8")) as { findings: { rule: string; event?: string }[] };
    expect(report.findings.map((f) => `${f.rule}:${f.event}`)).toEqual(["property_unplanned:Report Downloaded"]);
  });

  it("gives the base audit the event exports an earlier step downloaded, so both audits read the same events", async () => {
    const { r, env } = await pullRequest({
      ...APP,
      "tracking.config.yaml": [
        "repos: [{ path: app }]",
        "plan: { file: plan.yaml }",
        "observed:",
        "  - { destination: posthog, format: generic, source: 'exports/daily/*.jsonl', columns: { event: event, timestamp: ts } }",
        "  - { destination: posthog, format: generic, source: exports/latest.jsonl, columns: { event: event, timestamp: ts } }",
        "",
      ].join("\n"),
      ".gitignore": "exports/\n",
    });
    // Exports git doesn't track, in the head checkout only, as a download step before the action leaves them.
    const line = (event: string) => `${JSON.stringify({ event, ts: "2024-05-01T10:00:00Z", plan: "pro" })}\n`;
    await mkdir(path.join(r.workspace, "exports/daily"), { recursive: true });
    await writeFile(path.join(r.workspace, "exports/daily/2024-05-01.jsonl"), line("Signed Up") + line("Legacy Thing"));
    await writeFile(path.join(r.workspace, "exports/latest.jsonl"), line("Old Export"));
    // Not matched by the pattern: left out.
    await writeFile(path.join(r.workspace, "exports/daily/notes.txt"), "x\n");

    const base = r.exec(script("Audit the base branch"), env);
    expect(base, base.stderr + base.stdout).toMatchObject({ code: 0 });
    expect(base.stdout).not.toContain("::warning");
    const file = (await r.outputs()).file!;
    expect(file).toBeDefined();
    const known = JSON.parse(await readFile(file, "utf8")) as { findings: { rule: string; event?: string }[] };
    expect(known.findings.filter((f) => f.rule === "observed_not_in_code").map((f) => f.event).sort()).toEqual(["Legacy Thing", "Old Export"]);
    // The worktree is gone, and the checkout's exports are untouched.
    expect(git(r.workspace, "worktree", "list").split("\n")).toHaveLength(1);
    expect((await stat(path.join(r.workspace, "exports/latest.jsonl"))).nlink).toBe(1);

    const head = r.exec(script("Run the tracking audit"), { ...env, FAIL_ON: "warning", BASELINE: "auto", BASE_FILE: file });
    expect(head, head.stderr).toMatchObject({ code: 0 });
    const report = JSON.parse(await readFile((await r.outputs())["json-file"]!, "utf8")) as { findings: { rule: string; event?: string }[] };
    expect(report.findings.map((f) => f.rule)).not.toContain("observed_not_in_code");
  });

  it("resolves a workspace package kept in the checkout from the base commit's copy, so a renamed constant is new", async () => {
    // A monorepo audited from its root: node_modules/@acme/events links to packages/events, which git tracks. The
    // pull request renames the event behind the constant; the base audit must read the base commit's constant.
    const events = (name: string) => `export const EVENTS = { SIGNED_UP: "${name}" };\n`;
    const { r, env } = await pullRequest(
      {
        "tracking.config.yaml": "repos: [{ path: ., include: ['app/**'] }]\nplan: { file: plan.yaml }\nresolvePackages: ['@acme/events']\n",
        "plan.yaml": APP["plan.yaml"],
        ".gitignore": "node_modules/\n",
        "packages/events/package.json": JSON.stringify({ name: "@acme/events", version: "1.0.0", main: "index.js" }),
        "packages/events/index.js": events("Signed Up"),
        "app/src/signup.ts": `import posthog from "posthog-js";\nimport { EVENTS } from "@acme/events";\nexport const done = () => posthog.capture(EVENTS.SIGNED_UP, { plan: "pro" });\n`,
      },
      { "packages/events/index.js": events("signed_up") },
    );
    await mkdir(path.join(r.workspace, "node_modules/@acme"), { recursive: true });
    await symlink("../../packages/events", path.join(r.workspace, "node_modules/@acme/events"));

    const base = r.exec(script("Audit the base branch"), env);
    expect(base, base.stderr + base.stdout).toMatchObject({ code: 0 });
    const file = (await r.outputs()).file!;
    const known = JSON.parse(await readFile(file, "utf8")) as { findings: { rule: string; event?: string }[] };
    expect(known.findings.map((f) => `${f.rule}:${f.event}`).sort()).toEqual(["planned_not_in_code:Report Downloaded"]);

    const head = r.exec(script("Run the tracking audit"), { ...env, FAIL_ON: "warning", BASELINE: "auto", BASE_FILE: file });
    expect(head, head.stderr).toMatchObject({ code: 0 });
    const report = JSON.parse(await readFile((await r.outputs())["json-file"]!, "utf8")) as { findings: { rule: string; event?: string }[] };
    expect(report.findings.map((f) => `${f.rule}:${f.event}`).sort()).toEqual([
      "planned_not_in_code:Signed Up",
      "property_unplanned:Report Downloaded",
      "unplanned_event:signed_up",
    ]);
  });

  it("audits the base commit in a separate worktree and fails only on findings the pull request adds", async () => {
    const { r, env, baseSha } = await pullRequest();
    expect(spawnSync("git", ["cat-file", "-e", `${baseSha}^{commit}`], { cwd: r.workspace, env: { ...process.env, ...GIT_ENV } }).status).not.toBe(0);

    const base = r.exec(script("Audit the base branch"), env);
    expect(base, base.stderr).toMatchObject({ code: 0 });
    const file = (await r.outputs()).file!;
    const known = JSON.parse(await readFile(file, "utf8")) as { findings: { rule: string }[] };
    expect(known.findings.map((f) => f.rule).sort()).toEqual(["planned_not_in_code", "property_type_mismatch"]);
    // The worktree is gone again, and the head checkout untouched.
    expect(git(r.workspace, "worktree", "list").split("\n")).toHaveLength(1);
    expect(git(r.workspace, "status", "--porcelain")).toBe("");

    const head = r.exec(script("Run the tracking audit"), { ...env, FAIL_ON: "error", BASELINE: "auto", BASE_FILE: file });
    expect(head, head.stderr).toMatchObject({ code: 0 });
    const out = await r.outputs();
    expect(out.baseline).toBe("base");
    // The base branch's error is left out, so only the new warning remains and the run passes.
    expect(out["exit-code"]).toBe("0");
    const md = await readFile(out["markdown-file"]!, "utf8");
    expect(md).toContain("property_unplanned");
    expect(md).not.toContain("property_type_mismatch");
    expect(head.stderr).toContain("left out: 1 in the baseline");
    const report = JSON.parse(await readFile(out["json-file"]!, "utf8")) as { findings: { rule: string }[] };
    expect(report.findings.map((f) => f.rule)).toEqual(["property_unplanned"]);
  });

  it("gives code scanning every finding, since it compares with the base branch itself", async () => {
    const { r, env } = await pullRequest();
    r.exec(script("Audit the base branch"), env);
    const file = (await r.outputs()).file!;
    const rulesIn = async (sarifFile: string) =>
      (JSON.parse(await readFile(sarifFile, "utf8")) as { runs: { results: { ruleId: string }[] }[] }).runs[0]!.results.map((res) => res.ruleId).sort();

    // Without the known findings, code scanning would list them as fixed by the pull request.
    const head = r.exec(script("Run the tracking audit"), { ...env, FAIL_ON: "error", BASELINE: "auto", BASE_FILE: file, UPLOAD_SARIF: "auto" });
    expect(head, head.stderr).toMatchObject({ code: 0 });
    let out = await r.outputs();
    expect(out["exit-code"]).toBe("0");
    expect(await rulesIn(out["sarif-file"]!)).toEqual(["property_type_mismatch", "property_unplanned"]);
    expect((JSON.parse(await readFile(out["json-file"]!, "utf8")) as { findings: unknown[] }).findings).toHaveLength(1);

    // Nothing is uploaded with upload-sarif false, so the audit runs once.
    await writeFile(path.join(r.dir, "github-output"), "");
    const once = r.exec(script("Run the tracking audit"), { ...env, FAIL_ON: "error", BASELINE: "auto", BASE_FILE: file, UPLOAD_SARIF: "false" });
    expect(once.code).toBe(0);
    out = await r.outputs();
    expect(await rulesIn(out["sarif-file"]!)).toEqual(["property_unplanned"]);
  });

  it("matches base findings when repos take their default name from the checkout's folder", async () => {
    // `path: .` without a name, as `audit init` writes it: the repo is named after the folder it resolves to,
    // which must be the same for the base worktree as for the head checkout, or no fingerprint matches.
    const { r, env } = await pullRequest({ ...APP, "tracking.config.yaml": "repos: [{ path: ., include: ['app/**'] }]\nplan: { file: plan.yaml }\n" });
    const base = r.exec(script("Audit the base branch"), env);
    expect(base, base.stderr).toMatchObject({ code: 0 });
    const file = (await r.outputs()).file!;
    const known = JSON.parse(await readFile(file, "utf8")) as { findings: { evidence: { calls?: { repo: string }[] } }[] };
    const repos = new Set(known.findings.flatMap((f) => (f.evidence.calls ?? []).map((c) => c.repo)));
    expect([...repos]).toEqual([path.basename(r.workspace)]);

    const head = r.exec(script("Run the tracking audit"), { ...env, FAIL_ON: "error", BASELINE: "auto", BASE_FILE: file });
    expect(head, head.stderr).toMatchObject({ code: 0 });
    const out = await r.outputs();
    expect(out["exit-code"]).toBe("0");
    const report = JSON.parse(await readFile(out["json-file"]!, "utf8")) as { findings: { rule: string }[] };
    expect(report.findings.map((f) => f.rule)).toEqual(["property_unplanned"]);
  });

  it("finds the git checkout from the config's folder, so a checkout below the workspace gets a baseline too", async () => {
    const { r, env } = await pullRequest();
    // actions/checkout with `path: repo`: the workspace itself is not a git checkout, the folder below it is.
    const nested = path.join(r.dir, "nested");
    await mkdir(nested);
    await rename(r.workspace, path.join(nested, "repo"));
    await rename(nested, r.workspace);
    const base = r.exec(script("Audit the base branch"), { ...env, CONFIG: "repo/tracking.config.yaml", GIT_CEILING_DIRECTORIES: path.dirname(r.workspace) });
    expect(base, base.stderr + base.stdout).toMatchObject({ code: 0 });
    const file = (await r.outputs()).file;
    expect(file).toBeDefined();
    const known = JSON.parse(await readFile(file!, "utf8")) as { findings: { rule: string }[] };
    expect(known.findings.map((f) => f.rule).sort()).toEqual(["planned_not_in_code", "property_type_mismatch"]);
    expect(git(path.join(r.workspace, "repo"), "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("skips the base audit, with a notice, for an npm version without --baseline", async () => {
    const { r, env } = await pullRequest();
    // An older release: its audit help has no --baseline, so the head audit must not be given one.
    const base = r.exec(script("Audit the base branch"), { ...env, CLI: await oldCli(r.dir), CLI_LABEL: "engineer-your-data@0.2.0 from npm" });
    expect(base, base.stderr).toMatchObject({ code: 0 });
    expect(base.stdout).toContain("::notice title=Tracking audit::engineer-your-data@0.2.0 from npm has no --baseline option. Every finding is reported.");
    expect((await r.outputs()).file).toBeUndefined();
    expect(git(r.workspace, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("reports every finding, with a warning, when the base commit can't be checked out", async () => {
    const { r, env } = await pullRequest();
    // A git that fails to add worktrees (an LFS download error, a full disk) must not fail the job.
    const real = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    await r.stub("git", `if [[ " $* " == *" worktree add "* ]]; then echo "fatal: cannot check out" >&2; exit 128; fi\nexec "${real}" "$@"`);
    const base = r.exec(script("Audit the base branch"), env);
    expect(base, base.stderr).toMatchObject({ code: 0 });
    expect(base.stdout).toContain("::warning title=Tracking audit::Could not check out the base commit of main");
    expect((await r.outputs()).file).toBeUndefined();
  });

  it("reports every finding with baseline none, and takes a baseline file by path", async () => {
    const { r, env } = await pullRequest();
    const none = r.exec(script("Run the tracking audit"), { ...env, FAIL_ON: "error", BASELINE: "none", BASE_FILE: "" });
    expect(none.code).toBe(0);
    let out = await r.outputs();
    expect(out["exit-code"]).toBe("1");
    expect(out.baseline).toBeUndefined();

    await writeFile(path.join(r.workspace, "known.json"), await readFile(out["json-file"]!, "utf8"));
    await writeFile(path.join(r.dir, "github-output"), "");
    const known = r.exec(script("Run the tracking audit"), { ...env, FAIL_ON: "warning", BASELINE: "known.json", BASE_FILE: "" });
    expect(known.code).toBe(0);
    out = await r.outputs();
    expect(out).toMatchObject({ "exit-code": "0", baseline: "file" });
  });

  it("reports every finding, with a notice, when the base branch has no config yet", async () => {
    const { "tracking.config.yaml": _config, ...withoutConfig } = APP;
    const { r, env } = await pullRequest(withoutConfig);
    // The pull request adds the config.
    await writeFile(path.join(r.workspace, "tracking.config.yaml"), APP["tracking.config.yaml"]);
    const base = r.exec(script("Audit the base branch"), env);
    expect(base.code).toBe(0);
    expect(base.stdout).toContain("::notice title=Tracking audit::main has no tracking.config.yaml yet, so every finding is new. Every finding is reported.");
    expect((await r.outputs()).file).toBeUndefined();
    expect(git(r.workspace, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("warns and reports every finding when the base branch's audit fails, saying exactly why", async () => {
    const { r, env } = await pullRequest({ ...APP, "tracking.config.yaml": "repos: [{ path: app, exlude: [x] }]\n" });
    const base = r.exec(script("Audit the base branch"), env);
    expect(base.code).toBe(0);
    expect(base.stderr).toContain("repos[0].exlude: unknown option (did you mean 'exclude'?)");
    // The CLI's error, every problem it lists, on one annotation, naming the config as the user wrote it.
    expect(base.stdout).toContain(
      "::warning title=Tracking audit::Auditing main failed (exit code 2), so every finding is reported: " +
        "Invalid config tracking.config.yaml:%0A  - repos[0].exlude: unknown option (did you mean 'exclude'?)\n",
    );
    expect((await r.outputs()).file).toBeUndefined();

    // A config the base audit can't even map to the base commit is audited as written, and fails the same way.
    const broken = await pullRequest({ ...APP, "tracking.config.yaml": "repos: [\n" });
    const yaml = broken.r.exec(script("Audit the base branch"), broken.env);
    expect(yaml.code).toBe(0);
    expect(yaml.stdout).toMatch(/^::notice title=Tracking audit::Auditing main with tracking\.config\.yaml as written, since its paths couldn't be mapped to the base commit: YAMLParseError: /m);
    expect(yaml.stdout).toMatch(/^::warning title=Tracking audit::Auditing main failed \(exit code 2\), so every finding is reported: tracking\.config\.yaml is not valid YAML: /m);
    expect((await broken.r.outputs()).file).toBeUndefined();
  });

  it("skips with a notice when the base commit can't be fetched or there is no git checkout", async () => {
    const { r, env } = await pullRequest();
    const missing = r.exec(script("Audit the base branch"), { ...env, BASE_SHA: "0".repeat(40) });
    expect(missing.code).toBe(0);
    expect(missing.stdout).toContain(`::notice title=Tracking audit::Could not fetch the base commit of main (${"0".repeat(40)}).`);

    const plain = await runner(APP);
    const result = plain.exec(script("Audit the base branch"), { ...env, GIT_CEILING_DIRECTORIES: path.dirname(plain.workspace) });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("::notice title=Tracking audit::The config's folder is not in a git checkout");
  });
});

interface Workflow {
  on: Record<string, { paths?: string[] } | null>;
  permissions: Record<string, string>;
  jobs: Record<string, { "runs-on": string; steps: (Step & { with?: Record<string, unknown>; "working-directory"?: string })[] }>;
}

describe("dogfood workflow (.github/workflows/action-dogfood.yml)", () => {
  let workflow: Workflow;
  let job: Workflow["jobs"][string];
  beforeAll(async () => {
    workflow = parse(await readFile(path.join(ROOT, ".github/workflows/action-dogfood.yml"), "utf8")) as Workflow;
    job = Object.values(workflow.jobs)[0]!;
  });
  const actionStep = () => job.steps.find((s) => s.uses === "./")!;
  const fixture = () => String(actionStep().with!.config);

  it("runs on pushes and pull requests that touch the action, the package or itself, with only the permissions it uses", () => {
    for (const event of ["push", "pull_request"]) {
      expect(workflow.on[event]?.paths, event).toEqual(["action.yml", "ts/**", ".github/workflows/action-dogfood.yml"]);
    }
    // No security-events: it uploads no SARIF, so the fixture's deliberate findings never become alerts here.
    expect(workflow.permissions).toEqual({ contents: "read", "pull-requests": "write" });
  });

  it("builds the CLI of this commit and runs this commit's action with it, commenting but not uploading SARIF", () => {
    const build = job.steps.findIndex((s) => s.name === "Build the CLI");
    expect(job.steps[build]).toMatchObject({ "working-directory": "ts", run: expect.stringContaining("npm run build") });
    expect(job.steps.indexOf(actionStep())).toBeGreaterThan(build);
    const inputs = Object.fromEntries(Object.entries(actionStep().with!).map(([k, v]) => [k, String(v)]));
    expect(inputs).toEqual({ config: fixture(), "cli-path": "ts/dist/cli.js", "fail-on": "error", "upload-sarif": "false", comment: "true" });
    // Every input it passes is one the action declares.
    for (const input of Object.keys(inputs)) expect(Object.keys(parse(readFileSync(path.join(ROOT, "action.yml"), "utf8")).inputs)).toContain(input);
    expect(existsSync(path.join(ROOT, fixture()))).toBe(true);
    expect(fixture()).toMatch(/^ts\/test\/tracking\/fixtures\/action-dogfood\//);
  });

  it.runIf(runnable)("passes its check with the action's reports, on pushes and on pull requests, and fails on unexpected ones", async () => {
    // The checkout as the workflow sees it: the fixture at its path from the repository root.
    const r = await runner({});
    await cp(path.join(ROOT, path.dirname(fixture())), path.join(r.workspace, path.dirname(fixture())), { recursive: true });
    const audit = (env: Record<string, string>) =>
      r.exec(script("Run the tracking audit"), {
        CONFIG: fixture(),
        FAIL_ON: "error",
        UPLOAD_SARIF: String(actionStep().with!["upload-sarif"]),
        BASELINE: "auto",
        BASE_FILE: "",
        ...SOURCE_CLI,
        ...env,
      });
    const check = async (event: string) => {
      const out = await r.outputs();
      const env = { EXIT_CODE: out["exit-code"]!, MARKDOWN: out["markdown-file"]!, SARIF: out["sarif-file"]!, JSON: out["json-file"]!, GITHUB_EVENT_NAME: event };
      return r.exec(job.steps.find((s) => s.name === "Check the reports")!.run!, env);
    };

    // A push: no baseline, every finding.
    expect(audit({}).code).toBe(0);
    const push = await check("push");
    expect(push, push.stdout + push.stderr).toMatchObject({ code: 0 });

    // A pull request whose base branch has the same fixture: nothing new, in the JSON and the SARIF report alike.
    const known = (await r.outputs())["json-file"]!;
    await writeFile(path.join(r.dir, "github-output"), "");
    expect(audit({ BASE_FILE: known }).code).toBe(0);
    expect((await check("pull_request")).code).toBe(0);
    // The same reports on a push would mean findings went missing.
    const missing = await check("push");
    expect(missing.code).toBe(1);
    expect(missing.stdout).toContain("::error::The dogfood audit reported findings [], expected");
  });
});
