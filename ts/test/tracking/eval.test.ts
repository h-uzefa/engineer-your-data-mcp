import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { GOLDEN_DIR, auditConfig, byCorpusSet, corpusOf, corpusRoots, loadGoldens, locateRepo, parseGolden, verifyCorpus } from "../../eval/golden.mjs";
import { checkExtracted, evaluateRepo, resolvedName, total, totalsByCorpus } from "../../eval/metrics.mjs";
import { formatTable, percent } from "../../eval/table.mjs";
import type { EventNameRef, TrackingCall } from "../../src/tracking/types.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/eval", import.meta.url));
const EVAL_DIR = fileURLToPath(new URL("../../eval", import.meta.url));

const scratch: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "eyd-eval-"));
  scratch.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A minimal valid golden set; tests copy and break it. */
function golden() {
  return {
    repo: "demo",
    url: "https://example.com/demo.git",
    sha: "0123456789abcdef0123456789abcdef01234567",
    coverage: "sample",
    wrappers: [{ callee: "analytics.track", event: { arg: 0 }, properties: { arg: 1 } }],
    files: [
      {
        file: "src/a.ts",
        calls: [
          { line: 10, callee: "analytics.track", kind: "literal", name: "Signed Up", properties: ["plan"] },
          { line: 20, callee: "analytics.track", kind: "reference", name: "Order Placed", properties: ["total", "currency"] },
          { line: 30, callee: "analytics.track", kind: "template", name: null, properties: [] },
          { line: 31, callee: "analytics?.track", kind: "dynamic", name: null, properties: [] },
        ],
      },
      { file: "src/lookalike.ts", note: "event bus", calls: [] },
    ],
  };
}

function call(file: string, line: number, event: EventNameRef, properties: string[] = []): TrackingCall {
  return {
    id: `${file}:${line}`,
    location: { repo: "demo", file, line, column: 3 },
    callee: "analytics.track",
    via: [],
    destinations: [],
    event,
    properties: properties.map((name) => ({ name, valueKind: "unknown" })),
    propertiesOpen: false,
    isTest: false,
  };
}

const literal = (name: string): EventNameRef => ({ kind: "literal", name });

describe("parseGolden", () => {
  it("accepts a well-formed golden set", () => {
    const parsed = parseGolden(golden(), "demo.json");
    expect(parsed.files).toHaveLength(2);
  });

  it.each([
    ["a missing sha", (g: any) => delete g.sha, "sha"],
    ["a repo name with a path", (g: any) => (g.repo = "../etc"), "repo"],
    ["a url with whitespace", (g: any) => (g.url = "https://example.com/x --upload-pack=y"), "url must be an https URL"],
    ["a file outside the repo", (g: any) => (g.files[0].file = "../secret.ts"), "files[0].file"],
    ["an absolute file path", (g: any) => (g.files[0].file = "/src/a.ts"), "files[0].file"],
    ["a duplicate file", (g: any) => g.files.push({ file: "src/a.ts", calls: [] }), "duplicates"],
    ["an unknown kind", (g: any) => (g.files[0].calls[0].kind = "constant"), "kind must be one of"],
    ["a literal without a name", (g: any) => (g.files[0].calls[0].name = null), "required for a literal"],
    ["a dynamic call with a name", (g: any) => (g.files[0].calls[3].name = "Guess"), "must be null for kind dynamic"],
    ["a zero line", (g: any) => (g.files[0].calls[0].line = 0), "line must be a positive integer"],
    ["duplicate properties", (g: any) => (g.files[0].calls[1].properties = ["total", "total"]), "duplicates"],
    ["a wrapper without an event index", (g: any) => (g.wrappers[0].event = {}), "wrappers[0].event.arg"],
    ["a corpus that is a path", (g: any) => (g.corpus = "../heldout"), "corpus must be a plain name"],
    ["the default corpus spelt out", (g: any) => (g.corpus = "original"), "leave it out for the original set"],
  ])("rejects %s", (_label, mutate, message) => {
    const g = golden();
    mutate(g);
    expect(() => parseGolden(g, "demo.json")).toThrow(message);
  });

  it("puts a golden set in the original corpus unless it names another", () => {
    expect(corpusOf(parseGolden(golden(), "demo.json"))).toBe("original");
    expect(corpusOf(parseGolden({ ...golden(), corpus: "heldout" }, "demo.json"))).toBe("heldout");
  });

  it("groups golden sets by corpus set in labelling order, unlisted sets last by name", () => {
    const set = (repo: string, corpus?: string) => parseGolden({ ...golden(), repo, ...(corpus && { corpus }) }, `${repo}.json`);
    const ordered = byCorpusSet([set("a", "zeta"), set("b", "blind2"), set("c"), set("d", "heldout"), set("e", "alpha"), set("f", "blind2"), set("g")]);
    expect(ordered.map((g) => [g.repo, corpusOf(g)])).toEqual([
      ["c", "original"],
      ["g", "original"],
      ["d", "heldout"],
      ["b", "blind2"],
      ["f", "blind2"],
      ["e", "alpha"],
      ["a", "zeta"],
    ]);
  });

  it("names the source and path in errors", () => {
    const g = golden();
    (g.files[0]!.calls[2] as { name: string | null }).name = "x";
    expect(() => parseGolden(g, "demo.json")).toThrow("demo.json: files[0].calls[2].name must be null for kind template");
  });
});

describe("resolvedName", () => {
  it("counts literal and resolved reference names only", () => {
    expect(resolvedName({ kind: "literal", name: "A" })).toBe("A");
    expect(resolvedName({ kind: "reference", expression: "EVENTS.A", name: "A" })).toBe("A");
    expect(resolvedName({ kind: "reference", expression: "EVENTS.A" })).toBeNull();
    expect(resolvedName({ kind: "template", expression: "`${x} opened`", pattern: "* opened" })).toBeNull();
    expect(resolvedName({ kind: "dynamic", expression: "name" })).toBeNull();
  });
});

describe("evaluateRepo", () => {
  const g = parseGolden(golden(), "demo.json");

  it("counts a conditional with all its alternatives as bounded, not as resolved", () => {
    const result = evaluateRepo(g, [
      call("src/a.ts", 10, literal("Signed Up")),
      call("src/a.ts", 31, { kind: "dynamic", expression: "a ? 'X' : 'Y'", alternatives: ["X", "Y"] }),
    ]);
    expect(result.counts).toMatchObject({ matched: 2, resolved: 1, bounded: 2, guessed: 0 });
    expect(result.metrics.bounded_rate).toBe(1);
  });

  it("scores recall, precision, names, kinds and properties on sampled files only", () => {
    const result = evaluateRepo(g, [
      call("src/a.ts", 11, literal("Signed Up"), ["plan", "source"]), // one line off: still a match
      call("src/a.ts", 20, { kind: "reference", expression: "EVENTS.ORDER", name: "Order Placed" }, ["total"]),
      call("src/a.ts", 30, { kind: "template", expression: "`${x}`", pattern: "*" }),
      call("src/a.ts", 31, { kind: "reference", expression: "props.event" }), // wrong kind, no name
      call("src/lookalike.ts", 5, literal("ready")), // false positive in a look-alike file
      call("src/unsampled.ts", 1, literal("Elsewhere")), // not labelled: ignored
    ]);

    expect(result.counts).toMatchObject({ files: 2, golden: 4, extracted: 5, matched: 4, named: 2, namesCorrect: 2, resolved: 2 });
    expect(result.metrics.recall).toBe(1);
    expect(result.metrics.precision).toBe(4 / 5);
    expect(result.metrics.name_accuracy).toBe(1);
    expect(result.metrics.resolution_rate).toBe(2 / 4);
    expect(result.metrics.bounded_rate).toBe(2 / 4);
    expect(result.metrics.kind_accuracy).toBe(3 / 4);
    // golden keys: plan, total, currency; extracted: plan, source, total
    expect(result.metrics.property_recall).toBe(2 / 3);
    expect(result.metrics.property_precision).toBe(2 / 3);

    expect(result.missed).toEqual([]);
    expect(result.spurious).toEqual([{ file: "src/lookalike.ts", line: 5, callee: "analytics.track", event: literal("ready") }]);
    expect(result.wrongKinds).toEqual([{ file: "src/a.ts", line: 31, expected: "dynamic", actual: "reference" }]);
    expect(result.wrongProperties).toEqual([
      { file: "src/a.ts", line: 10, missing: [], extra: ["source"] },
      { file: "src/a.ts", line: 20, missing: ["currency"], extra: [] },
    ]);
  });

  it("scores the keys written at the call site, not those a wrapper adds, as the labels do", () => {
    const wrapped = call("src/a.ts", 10, literal("Signed Up"), ["plan"]);
    wrapped.properties.push({ name: "sdk_version", valueKind: "string", literal: "1.0.0", addedBy: "trackEvent" });
    const result = evaluateRepo(g, [wrapped]);
    expect(result.counts).toMatchObject({ extractedProperties: 1, propertiesCorrect: 1 });
    expect(result.wrongProperties).toEqual([]);
  });

  it("does not match calls more than one line away", () => {
    const result = evaluateRepo(g, [call("src/a.ts", 12, literal("Signed Up"))]);
    expect(result.counts.matched).toBe(0);
    expect(result.missed.map((m) => m.line)).toEqual([10, 20, 30, 31]);
    expect(result.spurious.map((s) => s.line)).toEqual([12]);
  });

  it("pairs one-to-one, preferring the closest line", () => {
    const adjacent = parseGolden(
      {
        ...golden(),
        files: [
          {
            file: "src/a.ts",
            calls: [
              { line: 5, callee: "analytics.track", kind: "literal", name: "A", properties: [] },
              { line: 6, callee: "analytics.track", kind: "literal", name: "B", properties: [] },
            ],
          },
        ],
      },
      "adjacent.json",
    );
    const both = evaluateRepo(adjacent, [call("src/a.ts", 6, literal("B")), call("src/a.ts", 5, literal("A"))]);
    expect(both.counts).toMatchObject({ matched: 2, namesCorrect: 2 });

    // One extracted call within reach of both golden calls is used once.
    const one = evaluateRepo(adjacent, [call("src/a.ts", 6, literal("A"))]);
    expect(one.counts.matched).toBe(1);
    expect(one.wrongNames).toEqual([{ file: "src/a.ts", line: 6, expected: "B", actual: "A" }]);
    expect(one.missed.map((m) => m.line)).toEqual([5]);

    // An extractor that reports every call one line late still matches both:
    // taking the exact-line pair first would leave the call at line 5 unmatched.
    const shifted = evaluateRepo(adjacent, [call("src/a.ts", 6, literal("A")), call("src/a.ts", 7, literal("B"))]);
    expect(shifted.counts).toMatchObject({ matched: 2, namesCorrect: 2 });
    expect(shifted.missed).toEqual([]);
    expect(shifted.spurious).toEqual([]);
  });

  it("counts a name given to an unknowable event as guessed, not as accurate", () => {
    const result = evaluateRepo(g, [call("src/a.ts", 31, { kind: "reference", expression: "x", name: "Guess" })]);
    expect(result.counts).toMatchObject({ matched: 1, named: 0, resolved: 1, guessed: 1 });
    expect(result.metrics.name_accuracy).toBeNull();
  });

  it("records a wrong or missing name against the golden name", () => {
    const result = evaluateRepo(g, [
      call("src/a.ts", 10, literal("Sign Up")),
      call("src/a.ts", 20, { kind: "reference", expression: "EVENTS.ORDER" }),
    ]);
    expect(result.metrics.name_accuracy).toBe(0);
    expect(result.wrongNames).toEqual([
      { file: "src/a.ts", line: 10, expected: "Signed Up", actual: "Sign Up" },
      { file: "src/a.ts", line: 20, expected: "Order Placed", actual: null },
    ]);
  });

  it("normalises extracted paths", () => {
    const result = evaluateRepo(g, [call("./src/a.ts", 10, literal("Signed Up")), call("src\\a.ts", 20, literal("Order Placed"))]);
    expect(result.counts.matched).toBe(2);
  });

  it("reports null ratios when nothing was extracted", () => {
    const result = evaluateRepo(g, []);
    expect(result.metrics.recall).toBe(0);
    expect(result.metrics.precision).toBeNull();
    expect(result.metrics.name_accuracy).toBeNull();
  });
});

describe("checkExtracted", () => {
  const ok = call("src/a.ts", 10, literal("Signed Up"), ["plan"]);

  it("accepts calls that fit the contract", () => {
    const calls = [ok, call("src/a.ts", 20, { kind: "reference", expression: "EVENTS.X" })];
    expect(checkExtracted(calls, "demo")).toBe(calls);
  });

  it.each([
    ["a non-array result", undefined, "returned undefined, expected an array"],
    ["an absolute file path", [{ ...ok, location: { ...ok.location, file: "/corpus/demo/src/a.ts" } }], "relative to the repo root"],
    ["a file outside the repo", [{ ...ok, location: { ...ok.location, file: "../demo/src/a.ts" } }], "relative to the repo root"],
    ["an unknown event kind", [{ ...ok, event: { kind: "constant", name: "X" } }], "call 0 does not fit"],
    ["a literal without a name", [{ ...ok, event: { kind: "literal" } }], "call 0 does not fit"],
    ["a reference with a non-string name", [{ ...ok, event: { kind: "reference", expression: "E.X", name: 1 } }], "call 0 does not fit"],
    ["a property without a name", [{ ...ok, properties: [{ valueKind: "string" }] }], "call 0 does not fit"],
  ])("rejects %s", (_label, value, message) => {
    expect(() => checkExtracted(value, "demo")).toThrow(message);
  });
});

describe("total", () => {
  it("micro-averages across repos", () => {
    const g = parseGolden(golden(), "demo.json");
    const full = evaluateRepo(g, [
      call("src/a.ts", 10, literal("Signed Up")),
      call("src/a.ts", 20, literal("Order Placed")),
      call("src/a.ts", 30, literal("x")),
      call("src/a.ts", 31, literal("y")),
    ]);
    const empty = evaluateRepo(g, []);
    const { counts, metrics } = total([full, empty]);
    expect(counts).toMatchObject({ files: 4, golden: 8, matched: 4, extracted: 4 });
    expect(metrics.recall).toBe(0.5);
    expect(metrics.precision).toBe(1);
  });

  it("totals each corpus set apart and all of them together", () => {
    const g = parseGolden(golden(), "demo.json");
    const full = evaluateRepo(g, [call("src/a.ts", 10, literal("Signed Up")), call("src/a.ts", 20, literal("Order Placed"))]);
    const empty = evaluateRepo(g, []);
    const { sets, all } = totalsByCorpus([
      { corpus: "original", counts: full.counts },
      { corpus: "heldout", counts: empty.counts },
      { corpus: "original", counts: empty.counts },
    ]);
    expect(sets.map((s) => [s.corpus, s.counts.golden, s.counts.matched])).toEqual([
      ["original", 8, 2],
      ["heldout", 4, 0],
    ]);
    expect(sets[0]!.metrics.recall).toBe(0.25);
    expect(sets[1]!.metrics.recall).toBe(0);
    expect(all.counts).toMatchObject({ golden: 12, matched: 2 });
  });
});

describe("corpus roots", () => {
  it("splits EYD_CORPUS like PATH, resolving and de-duplicating entries", () => {
    expect(corpusRoots(undefined)).toEqual([]);
    expect(corpusRoots("")).toEqual([]);
    const a = path.resolve("corpus-a");
    expect(corpusRoots(`corpus-a${path.delimiter}${path.delimiter}${a}${path.delimiter}/b`)).toEqual([a, path.resolve("/b")]);
    expect(corpusRoots("/x;/y", ";")).toEqual([path.resolve("/x"), path.resolve("/y")]);
  });

  it("finds a repo in exactly one root", async () => {
    const one = await tempDir();
    const two = await tempDir();
    await mkdir(path.join(one, "demo"));
    await mkdir(path.join(two, "held"));
    await writeFile(path.join(two, "file-not-dir"), "");
    expect(await locateRepo("demo", [one, two])).toEqual({ dir: path.join(one, "demo") });
    expect(await locateRepo("held", [one, two])).toEqual({ dir: path.join(two, "held") });
    expect(await locateRepo("file-not-dir", [one, two])).toEqual({ problem: `file-not-dir: no checkout in ${one}, ${two}` });
    await mkdir(path.join(two, "demo"));
    const twice = await locateRepo("demo", [one, two]);
    expect("problem" in twice && twice.problem).toContain("demo: checked out in more than one corpus root");
  });
});

describe("formatTable", () => {
  it("aligns text left and numbers right, with separators", () => {
    const text = formatTable(["repo", "mode", "recall"], [["a", "first-run", percent(0.5)], ["", "declared", percent(null)], null, ["TOTAL", "first-run", percent(1)]], { left: 2 });
    expect(text.split("\n")).toEqual([
      "repo   mode       recall",
      "-----  ---------  ------",
      "a      first-run   50.0%",
      "       declared        -",
      "-----  ---------  ------",
      "TOTAL  first-run  100.0%",
    ]);
  });
});

describe("verifyCorpus", () => {
  const demo = (calls: unknown[], file = "src/app.ts") => parseGolden({ ...golden(), files: [{ file, calls }] }, "demo.json");
  const repoDir = `${FIXTURES}/demo`;

  it("accepts labels that fit the checkout, including chains split over two lines", async () => {
    const g = demo([
      { line: 4, callee: "analytics.track", kind: "literal", name: "Signed Up", properties: ["plan"] },
      { line: 8, callee: "analytics.track", kind: "literal", name: "Order Placed", properties: ["total"] },
    ]);
    expect(await verifyCorpus(g, repoDir)).toEqual([]);
  });

  it("reports labels on the wrong line and missing files", async () => {
    const wrongLine = demo([{ line: 3, callee: "analytics.track", kind: "literal", name: "Signed Up", properties: [] }]);
    expect(await verifyCorpus(wrongLine, repoDir)).toEqual(["demo/src/app.ts:3: expected analytics.track(...)"]);
    expect(await verifyCorpus(demo([], "src/gone.ts"), repoDir)).toEqual(["demo/src/gone.ts: missing"]);
  });

  it("reports a missing checkout once instead of every file", async () => {
    const missing = path.join(await tempDir(), "demo");
    expect(await verifyCorpus(demo([]), missing)).toEqual([`demo: no checkout at ${missing}`]);
  });

  it("rejects a label line that only mentions the callee without calling it", async () => {
    // Line 1 imports `analytics`; a single-segment callee must be called there, not just named.
    const g = demo([{ line: 1, callee: "analytics", kind: "literal", name: "x", properties: [] }]);
    expect(await verifyCorpus(g, repoDir)).toEqual(["demo/src/app.ts:1: expected analytics(...)"]);
  });

  it("checks the commit of a git checkout, through loose refs, packed refs or a detached HEAD", async () => {
    const dir = await tempDir();
    await cp(repoDir, dir, { recursive: true });
    const git = path.join(dir, ".git");
    await mkdir(path.join(git, "refs", "heads"), { recursive: true });
    const g = demo([{ line: 4, callee: "analytics.track", kind: "literal", name: "Signed Up", properties: ["plan"] }]);
    const other = "f".repeat(40);

    await writeFile(path.join(git, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(git, "refs", "heads", "main"), `${other}\n`);
    expect(await verifyCorpus(g, dir)).toEqual([`demo: checked out at ${other}, but the labels are for ${g.sha}`]);

    await rm(path.join(git, "refs", "heads", "main"));
    await writeFile(path.join(git, "packed-refs"), `# pack-refs with: peeled fully-peeled sorted\n${g.sha} refs/heads/main\n`);
    expect(await verifyCorpus(g, dir)).toEqual([]);

    await writeFile(path.join(git, "HEAD"), `${other}\n`);
    expect(await verifyCorpus(g, dir)).toEqual([`demo: checked out at ${other}, but the labels are for ${g.sha}`]);
  });
});

describe("clone-corpus.sh", () => {
  const run = promisify(execFile);

  /** A copy of the eval scripts with one golden file, so tests can plant bad labels. */
  async function sandbox(goldenFile: (root: string) => Record<string, unknown>) {
    const root = await tempDir();
    const evalDir = path.join(root, "eval");
    await mkdir(path.join(evalDir, "golden"), { recursive: true });
    for (const file of ["clone-corpus.sh", "golden.mjs"]) await copyFile(path.join(EVAL_DIR, file), path.join(evalDir, file));
    await writeFile(path.join(evalDir, "golden", "demo.json"), JSON.stringify(goldenFile(root)));
    return { root, script: path.join(evalDir, "clone-corpus.sh"), target: path.join(root, "corpus") };
  }

  it("refuses a golden file whose sha could smuggle options into git", async () => {
    // Before validation, git fetch read this sha as --upload-pack and ran the
    // command (for a local-path url; the .invalid host never resolves).
    const { root, script, target } = await sandbox((dir) => ({
      ...golden(),
      url: "https://example.invalid/demo.git",
      sha: `--upload-pack=touch ${path.join(dir, "pwned")}`,
    }));
    const result = await run("bash", [script, target, "demo"]).catch((err: { code: number; stderr: string }) => err);
    expect(result).toMatchObject({ code: 1 });
    expect((result as { stderr: string }).stderr).toContain("sha must be a full 40-character commit sha");
    expect(existsSync(path.join(target, "demo"))).toBe(false);
    expect(existsSync(path.join(root, "pwned"))).toBe(false);
  });

  it("refuses repo arguments that are not plain names", async () => {
    const { script, target } = await sandbox(() => golden());
    const result = await run("bash", [script, target, "../eval/golden/demo"]).catch((err: { code: number; stderr: string }) => err);
    expect(result).toMatchObject({ code: 1 });
    expect((result as { stderr: string }).stderr).toContain("not a plain repo name");
  });
});

describe("auditConfig", () => {
  it("declares the repo's wrappers unless discovery is measured alone", () => {
    const g = parseGolden(golden(), "demo.json");
    expect(auditConfig(g, "/corpus/demo", { declaredWrappers: true })).toEqual({
      repos: [{ name: "demo", path: "/corpus/demo" }],
      wrappers: g.wrappers,
      destinations: {},
      includeTests: true,
    });
    expect(auditConfig(g, "/corpus/demo", { declaredWrappers: false }).wrappers).toEqual([]);
  });
});

describe("golden labels", () => {
  it("are all valid and named after their repo", async () => {
    const goldens = await loadGoldens(GOLDEN_DIR);
    expect(goldens.map((g) => [g.repo, corpusOf(g)])).toEqual([
      ["appsmith", "original"],
      ["budibase", "heldout"],
      ["cal.diy", "heldout"],
      ["chatwoot", "original"],
      ["documenso", "original"],
      ["formbricks", "heldout"],
      ["hoppscotch", "original"],
      ["infisical", "original"],
      ["langfuse", "original"],
      ["lobehub", "blind2"],
      ["mattermost", "blind2"],
      ["n8n", "original"],
      ["papermark", "blind2"],
    ]);
    for (const g of goldens) {
      expect(g.files.filter((f) => f.calls.length === 0).length, `${g.repo} has look-alike files`).toBeGreaterThanOrEqual(5);
    }
  });

  it("rejects an unknown repo name", async () => {
    await expect(loadGoldens(GOLDEN_DIR, ["nope"])).rejects.toThrow("No golden labels for nope");
  });

  it("keep blind round 2 out of the extractor and its tests", async () => {
    // eval/README.md: a fix motivated by a blind repo makes it part of the training set. Code or
    // tests naming one (its repo or its own packages, such as @lobehub/analytics) mean the set
    // is no longer blind: move it out of "blind2" and label a fresh blind set instead.
    const blind = (await loadGoldens(GOLDEN_DIR)).filter((g) => corpusOf(g) === "blind2").map((g) => g.repo.toLowerCase());
    expect(blind).toEqual(["lobehub", "mattermost", "papermark"]);
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const hits: string[] = [];
    for (const top of ["src", "test"]) {
      for (const entry of await readdir(path.join(root, top), { recursive: true })) {
        const file = `${top}/${entry.split(path.sep).join("/")}`;
        // The eval tests list the golden repos by name on purpose.
        if (/^test\/tracking\/eval[\w-]*\.test\.ts$/.test(file)) continue;
        if (!(await stat(path.join(root, file))).isFile()) continue;
        const text = (await readFile(path.join(root, file), "utf8")).toLowerCase();
        hits.push(...blind.filter((repo) => text.includes(repo)).map((repo) => `${file} names ${repo}`));
      }
    }
    expect(hits).toEqual([]);
  });
});
