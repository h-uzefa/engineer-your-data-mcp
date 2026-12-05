import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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
  run?: string;
  env?: Record<string, string>;
}

let tmp: string;
let steps: Step[];

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "eyd-action-"));
  const action = parse(await readFile(path.join(ROOT, "action.yml"), "utf8")) as { runs: { using: string; steps: Step[] } };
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
});
