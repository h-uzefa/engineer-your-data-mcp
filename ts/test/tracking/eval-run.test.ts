import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Runs eval/run.mjs end to end from a sandbox: a copy of the scripts, golden
 * files of its own, two corpus roots and a stub extractor in place of dist/,
 * which finds one call on a first run and both once wrappers are declared.
 */
const EVAL_DIR = fileURLToPath(new URL("../../eval", import.meta.url));
const APP = fileURLToPath(new URL("./fixtures/eval/demo/src/app.ts", import.meta.url));
const run = promisify(execFile);

const STUB_EXTRACTOR = `
const call = (repo, line, name) => ({
  id: repo + ":" + line,
  location: { repo, file: "src/app.ts", line, column: 3 },
  callee: "analytics.track",
  via: [],
  destinations: [],
  event: { kind: "literal", name },
  properties: [],
  propertiesOpen: false,
  isTest: false,
});
export async function extractCalls(config) {
  const repo = config.repos[0].name;
  const calls = [call(repo, 4, "Signed Up")];
  if (config.wrappers.length) calls.push(call(repo, 8, "Order Placed"));
  return calls;
}
`;

const golden = (repo: string, corpus?: string) => ({
  repo,
  url: `https://example.com/${repo}.git`,
  sha: "0123456789abcdef0123456789abcdef01234567",
  coverage: "all",
  ...(corpus && { corpus }),
  wrappers: [{ callee: "analytics.track", event: { arg: 0 }, properties: { arg: 1 } }],
  files: [
    {
      file: "src/app.ts",
      calls: [
        { line: 4, callee: "analytics.track", kind: "literal", name: "Signed Up", properties: [] },
        { line: 8, callee: "analytics.track", kind: "literal", name: "Order Placed", properties: [] },
      ],
    },
  ],
});

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function sandbox() {
  const root = await mkdtemp(path.join(tmpdir(), "eyd-eval-run-"));
  scratch.push(root);
  const evalDir = path.join(root, "eval");
  await mkdir(path.join(evalDir, "golden"), { recursive: true });
  for (const file of ["run.mjs", "golden.mjs", "metrics.mjs", "table.mjs"]) await copyFile(path.join(EVAL_DIR, file), path.join(evalDir, file));
  await mkdir(path.join(root, "dist", "tracking", "extract"), { recursive: true });
  await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(path.join(root, "dist", "tracking", "extract", "index.js"), STUB_EXTRACTOR);
  await writeFile(path.join(evalDir, "golden", "demo.json"), JSON.stringify(golden("demo")));
  await writeFile(path.join(evalDir, "golden", "held.json"), JSON.stringify(golden("held", "heldout")));
  const original = path.join(root, "original");
  const heldout = path.join(root, "heldout");
  for (const dir of [path.join(original, "demo"), path.join(heldout, "held")]) {
    await mkdir(path.join(dir, "src"), { recursive: true });
    await copyFile(APP, path.join(dir, "src", "app.ts"));
  }
  const exec = (args: string[], corpus: string[]) =>
    run(process.execPath, [path.join(evalDir, "run.mjs"), ...args], {
      env: { ...process.env, EYD_CORPUS: corpus.join(path.delimiter) },
    }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (err: { code: number; stdout: string; stderr: string }) => ({ code: err.code, stdout: err.stdout, stderr: err.stderr }),
    );
  return { root, original, heldout, exec };
}

describe("run.mjs", () => {
  it("scores every repo as a first run and with its declared wrappers, per corpus set in labelling order", async () => {
    const { root, original, heldout, exec } = await sandbox();
    // Blind round 2 in a root of its own; its name sorts before "heldout", but it was labelled after it.
    const blind2 = path.join(root, "blind2");
    await writeFile(path.join(root, "eval", "golden", "aardvark.json"), JSON.stringify(golden("aardvark", "blind2")));
    await mkdir(path.join(blind2, "aardvark", "src"), { recursive: true });
    await copyFile(APP, path.join(blind2, "aardvark", "src", "app.ts"));
    const report = path.join(root, "out", "report.json");
    const result = await exec(["--json", report], [original, heldout, blind2]);
    expect(result.stderr).not.toContain("Error");
    expect(result.code).toBe(0);

    const lines = result.stdout.split("\n");
    const row = (label: string, mode: string) => lines.find((l) => new RegExp(`^${label}\\s+${mode}\\s`).test(l));
    expect(row("demo", "first-run")).toMatch(/\s50\.0%/);
    expect(lines[lines.indexOf(row("demo", "first-run")!) + 1]).toMatch(/^\s+declared\s.*\s100\.0%/);
    const totals = ["original", "heldout", "blind2"].map((set) => lines.indexOf(row(`TOTAL ${set}`, "first-run")!));
    expect(totals.every((i) => i >= 0)).toBe(true);
    expect([...totals].sort((a, b) => a - b)).toEqual(totals);
    expect(row("TOTAL", "first-run")).toMatch(/\s6\s+3\s+3\s+50\.0%/);
    expect(result.stdout).toContain(
      "First run, no wrappers declared: original (1 repo, 2 labelled calls): recall 50.0%, precision 100.0%, names 100.0%; " +
        "heldout (1 repo, 2 labelled calls): recall 50.0%, precision 100.0%, names 100.0%; " +
        "blind2 (1 repo, 2 labelled calls): recall 50.0%, precision 100.0%, names 100.0%.",
    );

    const json = JSON.parse(await readFile(report, "utf8"));
    expect(json.headline).toBe("firstRun");
    expect(json.corpusRoots).toEqual([original, heldout, blind2]);
    expect(json.totals.firstRun.all.counts).toMatchObject({ golden: 6, matched: 3 });
    expect(json.totals.declared.all.counts).toMatchObject({ golden: 6, matched: 6 });
    expect(json.totals.firstRun.sets.map((s: { corpus: string }) => s.corpus)).toEqual(["original", "heldout", "blind2"]);
    expect(json.repos.map((r: { repo: string; corpus: string; checkout: string }) => [r.repo, r.corpus, r.checkout])).toEqual([
      ["demo", "original", path.join(original, "demo")],
      ["held", "heldout", path.join(heldout, "held")],
      ["aardvark", "blind2", path.join(blind2, "aardvark")],
    ]);
    expect(json.repos[0].firstRun.missed).toEqual([{ file: "src/app.ts", line: 8, callee: "analytics.track", kind: "literal", name: "Order Placed" }]);
  });

  it("extracts a repo without declared wrappers once and shows a single corpus set without set totals", async () => {
    const { root, heldout, exec } = await sandbox();
    await writeFile(path.join(root, "eval", "golden", "held.json"), JSON.stringify({ ...golden("held", "heldout"), wrappers: [] }));
    const report = path.join(root, "report.json");
    const result = await exec(["held", "--json", report], [heldout]);
    expect(result.code).toBe(0);
    expect(result.stderr.match(/held: extracting/g)).toEqual(["held: extracting"]);
    expect(result.stderr).toContain("held: extracting (first run)");

    const lines = result.stdout.split("\n");
    const first = lines.findIndex((l) => /^held\s+first-run\s/.test(l));
    expect(lines[first + 1]).toMatch(/^\s+declared\s.*\s50\.0%/);
    // The reused first run has no time of its own.
    expect(lines[first + 1]).not.toMatch(/\d\.\d$/);
    expect(result.stdout).not.toContain("TOTAL heldout");
    expect(lines.find((l) => /^TOTAL\s+first-run\s/.test(l))).toMatch(/\s2\s+1\s+1\s+50\.0%/);
    expect(result.stdout).toContain("First run, no wrappers declared: heldout (1 repo, 2 labelled calls): recall 50.0%");

    const json = JSON.parse(await readFile(report, "utf8"));
    expect(json.repos[0].declared.counts).toEqual(json.repos[0].firstRun.counts);
    expect(json.totals.declared.sets.map((s: { corpus: string }) => s.corpus)).toEqual(["heldout"]);
  });

  it("gates --min-recall on the first run", async () => {
    const { original, heldout, exec } = await sandbox();
    const failing = await exec(["--min-recall", "0.6"], [original, heldout]);
    expect(failing.code).toBe(1);
    expect(failing.stderr).toContain("First-run recall 50.0% is below --min-recall 60.0%");
    expect((await exec(["--min-recall", "0.5"], [original, heldout])).code).toBe(0);
  });

  it("refuses --min-recall when the selected repos have no labelled calls, instead of calling an unmeasured recall too low", async () => {
    const { root, original, exec } = await sandbox();
    // Like mattermost: look-alike files only, so there is no recall to gate on.
    const empty = { ...golden("empty", "blind2"), files: [{ file: "src/app.ts", calls: [] }] };
    await writeFile(path.join(root, "eval", "golden", "empty.json"), JSON.stringify(empty));
    await mkdir(path.join(original, "empty", "src"), { recursive: true });
    await copyFile(APP, path.join(original, "empty", "src", "app.ts"));
    const report = path.join(root, "out", "empty.json");

    const result = await exec(["empty", "--min-recall", "0.5", "--json", report], [original]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--min-recall can't be checked: the selected repos have no labelled calls");
    expect(result.stderr).not.toContain("is below");
    // The scores that could be measured are still printed and written.
    expect(result.stdout).toContain("blind2 (1 repo, 0 labelled calls)");
    // The stub's first-run call lands in a look-alike file: a false positive, still scored.
    const totals = JSON.parse(await readFile(report, "utf8")).totals.firstRun.all;
    expect(totals.counts).toMatchObject({ golden: 0, extracted: 1, matched: 0 });
    expect(totals.metrics).toMatchObject({ recall: null, precision: 0 });
    // Without the gate the same run is fine.
    expect((await exec(["empty"], [original])).code).toBe(0);
  });

  it("refuses a repo missing from every root or present in two", async () => {
    const { original, heldout, exec } = await sandbox();
    const missing = await exec([], [original]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain(`held: no checkout in ${original}`);

    await mkdir(path.join(heldout, "demo"));
    const twice = await exec(["demo"], [original, heldout]);
    expect(twice.code).toBe(2);
    expect(twice.stderr).toContain("demo: checked out in more than one corpus root");
  });

  it("refuses the removed --no-wrappers option and a missing EYD_CORPUS", async () => {
    const { original, exec } = await sandbox();
    const removed = await exec(["--no-wrappers"], [original]);
    expect(removed.code).toBe(2);
    expect(removed.stderr).toContain("--no-wrappers");
    const unset = await exec([], []);
    expect(unset.code).toBe(2);
    expect(unset.stderr).toContain("Set EYD_CORPUS");
  });
});
