import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { sarifProblems } from "./fixtures/report/sarif-check.js";

/**
 * Runs the shell steps of the composite GitHub Action (../../../action.yml)
 * locally, the way the runner does (`bash --noprofile --norc -eo pipefail`),
 * with the runner's files and variables faked and `gh`/`npx` stubbed. The
 * steps that `uses:` other actions (setup-node, upload-sarif) are GitHub's
 * and are not run here. Needs bash and the built CLI (`npm run build`).
 */
const ROOT = path.resolve(import.meta.dirname, "../../..");
const CLI = path.join(ROOT, "ts", "dist", "cli.js");
const runnable = process.platform !== "win32" && existsSync(CLI);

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
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", run], {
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
    await writeFile(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    await chmod(path.join(bin, name), 0o755);
  };
  return { dir, workspace, exec, outputs, stub, summary };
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
    const result = r.exec(script("Run the tracking audit"), { CONFIG: "tracking.config.yaml", FAIL_ON: "error", VERSION: "" });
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
    // What npx does for a version without the audit command: start the MCP server, which exits 0 on EOF.
    await r.stub("npx", "exit 0");
    const result = r.exec(script("Run the tracking audit"), { CONFIG: "tracking.config.yaml", FAIL_ON: "error", VERSION: "0.2.0" });
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("::error title=Tracking audit::The audit from engineer-your-data@0.2.0 from npm exited with code 0 without writing a report");
    expect((await r.outputs())["exit-code"]).toBe("2");
  });

  it("warns with an annotation when no tracking call was found, which is not a clean pass", async () => {
    const r = await runner({ "tracking.config.yaml": "repos: [{ path: app }]\n", "app/README.md": "# no code\n" });
    const result = r.exec(script("Run the tracking audit"), { CONFIG: "tracking.config.yaml", FAIL_ON: "error", VERSION: "" });
    expect(result, result.stderr).toMatchObject({ code: 0 });
    expect((await r.outputs())["exit-code"]).toBe("0");
    expect(result.stdout).toContain("::warning title=Tracking audit::No tracking calls were found in the audited code, so nothing in code was checked.");
    expect(result.stderr).toContain("this is not a clean pass");
    const quiet = await runner(APP);
    expect(quiet.exec(script("Run the tracking audit"), { CONFIG: "tracking.config.yaml", FAIL_ON: "error", VERSION: "" }).stdout).not.toContain("::warning");
  });

  it("exits 2 with the CLI's message when the config is invalid", async () => {
    const r = await runner({ "tracking.config.yaml": "repos: []\n" });
    const result = r.exec(script("Run the tracking audit"), { CONFIG: "tracking.config.yaml", FAIL_ON: "error", VERSION: "" });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("repos: list at least one repo to scan");
    expect(result.stdout).toContain("::error title=Tracking audit::The audit could not run (exit code 2)");
  });

  it("creates one pull request comment per config, then updates it, through gh api", async () => {
    const r = await runner({});
    const report = path.join(r.dir, "report.md");
    await writeFile(report, "## Tracking audit\n\nNo findings.\n");
    const log = path.join(r.dir, "gh.log");
    // `gh api --paginate .../comments --jq ...` lists ids of comments with the marker; GH_IDS fakes them.
    await r.stub("gh", `printf '%s\\n' "$*" >> "${log}"\nif [[ "$*" == *--paginate* ]]; then printf '%s' "$GH_IDS"; fi`);
    const env = { CONFIG: "ci/a b.yaml", REPORT: report, REPO: "o/r", HEAD_REPO: "o/r", PR: "7", RUN_URL: "https://example.test/run", GH_TOKEN: "t" };

    expect(r.exec(script("Comment on the pull request"), { ...env, GH_IDS: "" }).code).toBe(0);
    expect(r.exec(script("Comment on the pull request"), { ...env, GH_IDS: "42\n43" }).code).toBe(0);
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls[0]).toMatch(/^api --paginate repos\/o\/r\/issues\/7\/comments --jq /);
    expect(calls[1]).toBe(`api --method POST repos/o/r/issues/7/comments -F body=@${path.join(r.dir, "comment.md")}`);
    expect(calls[3]).toBe(`api --method PATCH repos/o/r/issues/comments/42 -F body=@${path.join(r.dir, "comment.md")}`);
    const body = await readFile(path.join(r.dir, "comment.md"), "utf8");
    // The marker names the config (unsafe characters replaced), so each config keeps its own comment.
    expect(body).toBe("<!-- engineer-your-data:tracking-audit config=ci/a_b.yaml -->\n## Tracking audit\n\nNo findings.\n");
  });

  it("truncates a comment over GitHub's limit and links the job summary", async () => {
    const r = await runner({});
    const report = path.join(r.dir, "report.md");
    await writeFile(report, `${"- a long finding line\n".repeat(4000)}`);
    await r.stub("gh", "exit 0");
    const env = { CONFIG: "c.yaml", REPORT: report, REPO: "o/r", HEAD_REPO: "o/r", PR: "1", RUN_URL: "https://example.test/run" };
    expect(r.exec(script("Comment on the pull request"), env).code).toBe(0);
    const body = await readFile(path.join(r.dir, "comment.md"), "utf8");
    expect(body.length).toBeLessThan(65_536);
    expect(body).toContain("_Report truncated. The full report is in the [job summary](https://example.test/run)._");
  });

  it("skips the comment on pull requests from forks, whose token is read-only", async () => {
    const r = await runner({});
    await r.stub("gh", "echo called >&2; exit 1");
    const env = { CONFIG: "c.yaml", REPORT: "/nonexistent", REPO: "o/r", HEAD_REPO: "fork/r", PR: "1", RUN_URL: "u" };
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
    const report = path.join(r.dir, "report.md");
    await writeFile(report, "## Tracking audit\n");
    await r.stub("gh", "exit 0");
    const env = { CONFIG: "c.yaml", REPORT: report, REPO: "o/r", HEAD_REPO: "o/r", PR: "1", RUN_URL: "u", BASE_REF: "main", BASELINE_USED: "base" };
    expect(r.exec(script("Comment on the pull request"), env).code).toBe(0);
    expect(await readFile(path.join(r.dir, "comment.md"), "utf8")).toBe(
      "<!-- engineer-your-data:tracking-audit config=c.yaml -->\n_Only findings this pull request adds are listed; those already on `main` are left out._\n\n## Tracking audit\n",
    );
  });

  it("checks its inputs before doing anything", async () => {
    const r = await runner({});
    const ok = { FAIL_ON: "error", COMMENT: "true", UPLOAD_SARIF: "auto", BASELINE: "auto" };
    expect(r.exec(script("Check the inputs"), ok).code).toBe(0);
    const bad = r.exec(script("Check the inputs"), { ...ok, UPLOAD_SARIF: "yes", COMMENT: "1", BASELINE: "" });
    expect(bad.code).toBe(2);
    expect(bad.stdout).toContain("::error title=Tracking audit::Input upload-sarif must be one of: auto true false (got 'yes').");
    expect(bad.stdout).toContain("::error title=Tracking audit::Input comment must be one of: true false (got '1').");
    expect(bad.stdout).toContain("::error title=Tracking audit::Input baseline must be auto, none or the path of a JSON report.");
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
    });
    for (const input of Object.values(action.inputs)) expect(input.description.length).toBeGreaterThan(20);
    expect(Object.keys(action.outputs)).toEqual(["exit-code", "markdown-file", "sarif-file", "json-file"]);
  });

  it("runs its steps in order: inputs, node, build, base audit, head audit, upload, comment, result", () => {
    expect(steps.map((s) => s.name ?? s.uses)).toEqual([
      "Check the inputs",
      "actions/setup-node@v7",
      "Build the audit from the action's source",
      "Audit the base branch",
      "Run the tracking audit",
      "Upload SARIF to code scanning",
      "Explain a skipped upload",
      "Comment on the pull request",
      "Fail on findings",
    ]);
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

describe.runIf(runnable && hasGit)("GitHub Action baseline on pull requests", () => {
  /**
   * An origin repository whose main branch has the audit config, a plan and a call with an error, and a
   * feature branch adding a call with a new warning; the runner's workspace is a one-commit clone of the
   * feature branch, as actions/checkout makes.
   */
  async function pullRequest(base: Record<string, string> = APP) {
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
    await mkdir(path.join(origin, "app/src"), { recursive: true });
    await writeFile(path.join(origin, "app/src/report.ts"), `import posthog from "posthog-js";\nexport const report = () => posthog.capture("Report Downloaded", { format: "csv" });\n`);
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "head");
    git(r.workspace, "clone", "-q", "--depth=1", "--branch", "feature", pathToFileURL(origin).href, ".");
    const env = { ...GIT_ENV, CONFIG: "tracking.config.yaml", VERSION: "", BASE_SHA: baseSha, BASE_REF: "main" };
    return { r, env, baseSha };
  }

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
    await r.stub("npx", `if [[ " $* " == *" --help "* ]]; then echo "Usage: engineer-your-data audit [--config <file>]"; exit 0; fi\necho "npx $*" >&2; exit 2`);
    const base = r.exec(script("Audit the base branch"), { ...env, VERSION: "0.2.0" });
    expect(base, base.stderr).toMatchObject({ code: 0 });
    expect(base.stdout).toContain("::notice title=Tracking audit::engineer-your-data@0.2.0 has no --baseline option. Every finding is reported.");
    expect(base.stderr).not.toContain("npx");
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

  it("warns and reports every finding when the base branch's audit fails", async () => {
    const { r, env } = await pullRequest({ ...APP, "tracking.config.yaml": "repos: [{ path: app, exlude: [x] }]\n" });
    const base = r.exec(script("Audit the base branch"), env);
    expect(base.code).toBe(0);
    expect(base.stderr).toContain("repos[0].exlude: unknown option (did you mean 'exclude'?)");
    expect(base.stdout).toContain("::warning title=Tracking audit::Auditing main failed (exit code 2; see the output above), so every finding is reported.");
    expect((await r.outputs()).file).toBeUndefined();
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
