import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { GOLDEN_DIR, ORIGINAL_CORPUS, corpusOf, loadGoldens } from "../../eval/golden.mjs";
import { codeSpans, findingKey, keyString, parseLabels, sampleFindings, scorePrecision } from "../../eval/precision.mjs";
import type { Finding } from "../../src/tracking/types.js";

const EVAL_DIR = fileURLToPath(new URL("../../eval", import.meta.url));
const SHA = "0123456789abcdef0123456789abcdef01234567";

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function finding(rule: Finding["rule"], at: string | null, fields: Partial<Finding> = {}): Finding {
  const [repo, ...rest] = (at ?? "").split("/");
  return {
    rule,
    severity: "info",
    message: fields.message ?? "A finding.",
    ...fields,
    evidence: at ? { calls: [{ repo: repo!, file: rest.join("/"), line: 7, column: 1 }] } : {},
  };
}

describe("codeSpans", () => {
  it("reads single and padded multi-backtick spans as the report writes them", () => {
    expect(codeSpans("`a` passed to `b.track` at 1 call site")).toEqual(["a", "b.track"]);
    expect(codeSpans("from the template `` `${x} opened` `` (pattern `* opened`)")).toEqual(["`${x} opened`", "* opened"]);
    expect(codeSpans("no spans here")).toEqual([]);
  });
});

describe("findingKey", () => {
  it("keys a finding by rule, event, property and the file of its first call, not the line", () => {
    const f = finding("inconsistent_properties", "web/src/a.ts", { event: "Signed Up", property: "plan" });
    expect(findingKey(f)).toEqual({ rule: "inconsistent_properties", event: "Signed Up", property: "plan", path: "web/src/a.ts" });
    const moved = { ...f, evidence: { calls: [{ repo: "web", file: "src/a.ts", line: 99, column: 4 }] } };
    expect(keyString(findingKey(moved))).toBe(keyString(findingKey(f)));
  });

  it("tells findings without an event apart by the code spans of their message", () => {
    const a = finding("unresolved_event_name", "web/src/a.ts", { message: "The event name `x` passed to `track` could not be resolved." });
    const b = finding("unresolved_event_name", "web/src/a.ts", { message: "The event name `y` passed to `track` could not be resolved." });
    expect(findingKey(a)).toEqual({ rule: "unresolved_event_name", subject: "x track", path: "web/src/a.ts" });
    expect(keyString(findingKey(a))).not.toBe(keyString(findingKey(b)));
    expect(findingKey(finding("near_duplicate_names", null, { message: "3 more groups are not listed." }))).toEqual({ rule: "near_duplicate_names", path: "" });
  });
});

describe("parseLabels", () => {
  const valid = () => ({
    repos: [{ repo: "web", sha: SHA }],
    labels: [
      { rule: "naming_convention", event: "bad_name", path: "web/src/a.ts", label: "real" },
      { rule: "unresolved_event_name", subject: "x track", path: "web/src/a.ts", label: "false", note: "a constant" },
    ],
  });

  it("accepts well-formed labels", () => {
    expect(parseLabels(valid(), "labels.json").labels).toHaveLength(2);
  });

  it.each([
    ["no repos", (l: any) => (l.repos = []), "repos must be a non-empty array"],
    ["a short sha", (l: any) => (l.repos[0].sha = "abc"), "repos[0].sha"],
    ["an unknown verdict", (l: any) => (l.labels[0].label = "maybe"), "labels[0].label must be one of real, false, debatable"],
    ["a misspelt field", (l: any) => (l.labels[0].evnt = "x"), "labels[0].evnt is not a label field"],
    ["a path in an unlisted repo", (l: any) => (l.labels[0].path = "api/src/a.ts"), "labels[0].path must start with one of the repos"],
    ["a subject next to an event", (l: any) => (l.labels[0].subject = "x"), "subject is only for findings without an event"],
    ["an empty note", (l: any) => (l.labels[1].note = ""), "labels[1].note must be a non-empty string"],
    ["two labels for one finding", (l: any) => l.labels.push({ ...l.labels[0], label: "false" }), "labels[2] labels the same finding"],
    // Each listed repo becomes a repo of the audit config, whose names must be unique.
    ["a repo listed twice", (l: any) => l.repos.push({ repo: "web", sha: SHA }), "repos[1].repo lists web again"],
    // A path without a file, or one that climbs out, can never match a finding's "<repo>/<file>".
    ["a path that is only the repo", (l: any) => (l.labels[0].path = "web"), 'labels[0].path must be "<repo>/<file>"'],
    ["a path with an empty file", (l: any) => (l.labels[0].path = "web/"), 'labels[0].path must be "<repo>/<file>"'],
    ["a path that climbs out", (l: any) => (l.labels[0].path = "web/../api/a.ts"), 'labels[0].path must be "<repo>/<file>"'],
    ["a path with backslashes", (l: any) => (l.labels[0].path = "web\\src\\a.ts"), 'labels[0].path must be "<repo>/<file>"'],
  ])("rejects %s", (_name, mutate, message) => {
    const labels = valid();
    mutate(labels);
    expect(() => parseLabels(labels, "labels.json")).toThrow(message);
  });
});

describe("sampleFindings", () => {
  const many = (rule: Finding["rule"], repo: string, n: number) =>
    Array.from({ length: n }, (_, i) => finding(rule, `${repo}/src/f${i}.ts`, { event: `${repo}_${i}` }));

  it("takes findings of each rule round-robin across repos, deterministically", () => {
    const findings = [...many("naming_convention", "big", 6), ...many("naming_convention", "small", 1), ...many("inconsistent_properties", "big", 2)];
    const picked = sampleFindings(findings, new Set(), 4);
    expect(picked.map((f) => `${f.rule}:${f.event}`)).toEqual([
      "inconsistent_properties:big_0",
      "inconsistent_properties:big_1",
      "naming_convention:big_0",
      "naming_convention:small_0",
      "naming_convention:big_1",
      "naming_convention:big_2",
    ]);
    expect(sampleFindings([...findings].reverse(), new Set(), 4)).toEqual(picked);
  });

  it("skips labelled findings and only tops a rule up to the target", () => {
    const findings = many("naming_convention", "big", 5);
    const labelled = new Set([keyString(findingKey(findings[0]!)), keyString(findingKey(findings[1]!))]);
    expect(sampleFindings(findings, labelled, 3).map((f) => f.event)).toEqual(["big_2"]);
    expect(sampleFindings(findings, labelled, 2)).toEqual([]);
  });

  it("offers one finding per key", () => {
    const twin = finding("naming_convention", "big/src/a.ts", { event: "x" });
    expect(sampleFindings([twin, { ...twin }], new Set(), 5)).toHaveLength(1);
  });
});

describe("scorePrecision", () => {
  it("scores labelled findings per rule, counting debatable ones against strict precision", () => {
    const findings = [
      finding("naming_convention", "web/src/a.ts", { event: "a" }),
      finding("naming_convention", "web/src/b.ts", { event: "b" }),
      finding("naming_convention", "web/src/c.ts", { event: "c" }),
      finding("naming_convention", "web/src/d.ts", { event: "unlabelled" }),
      finding("unresolved_event_name", "web/src/e.ts", { message: "`x` passed to `track`" }),
    ];
    const labels = [
      { rule: "naming_convention", event: "a", path: "web/src/a.ts", label: "real" as const },
      { rule: "naming_convention", event: "b", path: "web/src/b.ts", label: "debatable" as const },
      { rule: "naming_convention", event: "c", path: "web/src/c.ts", label: "false" as const },
      { rule: "unresolved_event_name", subject: "x track", path: "web/src/e.ts", label: "real" as const },
      { rule: "unresolved_event_name", subject: "gone track", path: "web/src/e.ts", label: "real" as const },
      { rule: "near_duplicate_names", event: "fixed", path: "web/src/f.ts", label: "real" as const },
    ];
    const { rules, total, matches } = scorePrecision(findings, labels);
    expect(rules).toEqual([
      { rule: "naming_convention", fired: 4, labelled: 3, real: 1, false: 1, debatable: 1, precision: 1 / 3, lenient: 2 / 3, stale: 0 },
      { rule: "near_duplicate_names", fired: 0, labelled: 0, real: 0, false: 0, debatable: 0, precision: null, lenient: null, stale: 1 },
      { rule: "unresolved_event_name", fired: 1, labelled: 1, real: 1, false: 0, debatable: 0, precision: 1, lenient: 1, stale: 1 },
    ]);
    expect(total).toEqual({ fired: 5, labelled: 4, real: 2, false: 1, debatable: 1, precision: 0.5, lenient: 0.75, stale: 2 });
    expect(matches.filter((m) => m.label === null).map((m) => m.finding.event)).toEqual(["unlabelled"]);
  });
});

describe("eval/findings/labels.json", () => {
  it("is valid and labels the original corpus at the golden commits", async () => {
    const labels = parseLabels(JSON.parse(await readFile(path.join(EVAL_DIR, "findings", "labels.json"), "utf8")), "labels.json");
    const original = (await loadGoldens(GOLDEN_DIR)).filter((g) => corpusOf(g) === ORIGINAL_CORPUS);
    expect(labels.repos).toEqual(original.map((g) => ({ repo: g.repo, sha: g.sha })));
    const rules = new Set(labels.labels.map((l) => l.rule));
    for (const rule of rules) expect(labels.labels.filter((l) => l.rule === rule).length, rule).toBeLessThanOrEqual(40);
  });
});

describe("findings.mjs", () => {
  /** Stands in for dist/index.js: two findings per configured repo. */
  const STUB_PACKAGE = `
import { readFileSync } from "node:fs";
export async function runTrackingAudit({ configFile }) {
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  // The config a new user starts from, stated rather than left to defaults.
  if (config.includeTests !== false) throw new Error("tests should be excluded explicitly");
  if (config.wrappers !== undefined || config.plan !== undefined || config.observed !== undefined) throw new Error("code only, nothing declared");
  const findings = config.repos.flatMap((r) => {
    if (r.group !== r.name) throw new Error("each repo should be its own group");
    if (configFile.startsWith(r.path)) throw new Error("the config should live outside the checkouts");
    const at = (line) => ({ calls: [{ repo: r.name, file: "src/a.ts", line, column: 1 }] });
    return [
      { rule: "naming_convention", severity: "info", event: "bad_name", message: "\`bad_name\` does not follow Title Case.", evidence: at(3) },
      { rule: "unresolved_event_name", severity: "info", message: "The event name \`x\` passed to \`track\` could not be resolved.", evidence: at(9) },
    ];
  });
  const report = { generatedAt: "2026-01-01T00:00:00.000Z", summary: {}, findings, warnings: [] };
  return { config, report, calls: [] };
}
`;

  async function sandbox(labels: unknown) {
    const root = await mkdtemp(path.join(tmpdir(), "eyd-eval-findings-"));
    scratch.push(root);
    const evalDir = path.join(root, "eval");
    await mkdir(path.join(evalDir, "findings"), { recursive: true });
    for (const file of ["findings.mjs", "golden.mjs", "precision.mjs", "table.mjs"]) await copyFile(path.join(EVAL_DIR, file), path.join(evalDir, file));
    await writeFile(path.join(evalDir, "findings", "labels.json"), JSON.stringify(labels));
    await mkdir(path.join(root, "dist"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(path.join(root, "dist", "index.js"), STUB_PACKAGE);
    const corpus = path.join(root, "corpus");
    await mkdir(path.join(corpus, "web", "src"), { recursive: true });
    const exec = (...args: string[]) =>
      promisify(execFile)(process.execPath, [path.join(evalDir, "findings.mjs"), ...args], { env: { ...process.env, EYD_CORPUS: corpus } }).then(
        ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
        (err: { code: number; stdout: string; stderr: string }) => ({ code: err.code, stdout: err.stdout, stderr: err.stderr }),
      );
    return { root, corpus, exec };
  }

  const labels = {
    repos: [{ repo: "web", sha: SHA }],
    labels: [
      { rule: "naming_convention", event: "bad_name", path: "web/src/a.ts", label: "real" },
      { rule: "unresolved_event_name", subject: "y track", path: "web/src/a.ts", label: "false" },
    ],
  };

  it("reports per-rule precision on the labelled findings and samples the rest", async () => {
    const { root, exec } = await sandbox(labels);
    const json = path.join(root, "out", "findings.json");
    const sample = path.join(root, "out", "sample.json");
    const result = await exec("--json", json, "--sample", sample);
    expect(result.code).toBe(0);
    const row = (rule: string) => result.stdout.split("\n").find((l) => l.startsWith(rule));
    expect(row("naming_convention")).toMatch(/^naming_convention\s+1\s+1\s+1\s+0\s+0\s+100\.0%\s+100\.0%\s+0$/);
    expect(row("unresolved_event_name")).toMatch(/^unresolved_event_name\s+1\s+0\s+0\s+0\s+0\s+-\s+-\s+1$/);

    const written = JSON.parse(await readFile(json, "utf8"));
    expect(written.findings.map((f: { label: { label: string } | null }) => f.label?.label ?? null)).toEqual(["real", null]);
    expect(JSON.parse(await readFile(sample, "utf8"))).toEqual([
      {
        rule: "unresolved_event_name",
        subject: "x track",
        path: "web/src/a.ts",
        label: null,
        message: "The event name `x` passed to `track` could not be resolved.",
        calls: ["web/src/a.ts:9"],
      },
    ]);
  });

  it("refuses a checkout at another commit and invalid labels", async () => {
    const { corpus, exec } = await sandbox(labels);
    await mkdir(path.join(corpus, "web", ".git"));
    await writeFile(path.join(corpus, "web", ".git", "HEAD"), `${"f".repeat(40)}\n`);
    const moved = await exec();
    expect(moved.code).toBe(2);
    expect(moved.stderr).toContain(`web: checked out at ${"f".repeat(40)}, but the labels are for ${SHA}`);

    const broken = await sandbox({ ...labels, labels: [{ ...labels.labels[0], label: "yes" }] });
    const invalid = await broken.exec();
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain("labels.json: labels[0].label must be one of real, false, debatable");
  });
});
