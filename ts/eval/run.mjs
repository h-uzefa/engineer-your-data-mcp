#!/usr/bin/env node
// @ts-check
/**
 * Measure the built tracking-call extractor against the golden labels, in two
 * modes per repo: first run (no declared wrappers, the headline) and with the
 * wrappers the golden file declares. See README.md. Exit codes: 0 done,
 * 1 first-run recall below --min-recall, 2 nothing could be measured (bad
 * arguments, no build, corpus mismatch, extractor missing or failing,
 * --min-recall on repos without labelled calls).
 */
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { GOLDEN_DIR, auditConfig, byCorpusSet, corpusOf, corpusRoots, loadGoldens, locateRepo, verifyCorpus } from "./golden.mjs";
import { LINE_TOLERANCE, checkExtracted, evaluateRepo, totalsByCorpus } from "./metrics.mjs";
import { formatTable, percent } from "./table.mjs";

/** @typedef {import("../src/tracking/types.js").TrackingCall} TrackingCall */
/** @typedef {import("../src/tracking/types.js").AuditConfig} AuditConfig */
/** @typedef {import("./golden.mjs").Golden} Golden */
/** @typedef {import("./metrics.mjs").Metrics} Metrics */
/** @typedef {import("./metrics.mjs").Counts} Counts */
/** @typedef {import("./metrics.mjs").RepoResult & { seconds: number }} Measured */
/** @typedef {{ counts: Counts, metrics: Metrics }} Totals */

const EXTRACTOR = new URL("../dist/tracking/extract/index.js", import.meta.url);

const USAGE = `Usage: EYD_CORPUS=<dir>[${path.delimiter}<dir>...] node eval/run.mjs [repo...] [options]

Runs the built extractor (dist/) on each corpus repo twice, without and with
the wrappers declared in eval/golden/<repo>.json, and scores both against the
labels. The first run, with nothing declared, is the headline. Build first
with \`npm run build\`.

  repo...              Only these repos (default: every golden file)
  --json <file>        Also write the full report, with every miss, as JSON
  --min-recall <0-1>   Exit 1 when the first-run recall over all repos is below this
  -h, --help           Show this help

EYD_CORPUS names the directories holding one checkout per repo, as made by
eval/clone-corpus.sh, separated by "${path.delimiter}"; each repo must be in exactly one.`;

/** An error the user can fix; printed without a stack trace. */
class UsageError extends Error {}

/** @param {string[]} argv */
function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: "string" },
        "min-recall": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new UsageError(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
  }
  const { values, positionals } = parsed;
  let minRecall;
  if (values["min-recall"] !== undefined) {
    minRecall = Number(values["min-recall"]);
    if (!Number.isFinite(minRecall) || minRecall < 0 || minRecall > 1) {
      throw new UsageError(`--min-recall must be a number between 0 and 1, got "${values["min-recall"]}"`);
    }
  }
  return { help: values.help === true, repos: positionals, json: values.json, minRecall };
}

/** @returns {Promise<(config: AuditConfig) => Promise<TrackingCall[]>>} */
async function loadExtractor() {
  try {
    await access(EXTRACTOR);
  } catch {
    throw new UsageError(`No built extractor at ${fileURLToPath(EXTRACTOR)}. Run \`npm run build\` in ts/ first.`);
  }
  const mod = await import(EXTRACTOR.href);
  if (typeof mod.extractCalls !== "function") {
    throw new UsageError(`${fileURLToPath(EXTRACTOR)} does not export an extractCalls function.`);
  }
  return mod.extractCalls;
}

/**
 * Extract one repo and score it.
 * @param {(config: AuditConfig) => Promise<TrackingCall[]>} extractCalls
 * @param {Golden} golden
 * @param {string} dir The repo's checkout.
 * @param {boolean} declaredWrappers
 * @returns {Promise<Measured>}
 */
async function measure(extractCalls, golden, dir, declaredWrappers) {
  const config = auditConfig(golden, dir, { declaredWrappers });
  process.stderr.write(`${golden.repo}: extracting (${declaredWrappers ? "declared wrappers" : "first run"})...\n`);
  const started = performance.now();
  let calls;
  try {
    calls = await extractCalls(config);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The stub at src/tracking/extract throws exactly this; other errors are real failures.
    if (message.startsWith("extractCalls: not implemented")) {
      throw new UsageError(`The built extractor is not implemented yet (extractCalls threw "${message}"). Nothing to measure.`);
    }
    console.error(`${golden.repo}: extractCalls failed`);
    throw err;
  }
  const seconds = (performance.now() - started) / 1000;
  let checked;
  try {
    checked = checkExtracted(calls, golden.repo);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  return { ...evaluateRepo(golden, checked), seconds };
}

/**
 * @param {string} label
 * @param {string} mode
 * @param {Pick<Measured, "counts" | "metrics"> & { seconds?: number }} row
 * @returns {string[]}
 */
const cells = (label, mode, { counts, metrics, seconds }) => [
  label,
  mode,
  String(counts.files),
  String(counts.golden),
  String(counts.extracted),
  String(counts.matched),
  percent(metrics.recall),
  percent(metrics.precision),
  percent(metrics.name_accuracy),
  percent(metrics.resolution_rate),
  percent(metrics.bounded_rate),
  percent(metrics.kind_accuracy),
  percent(metrics.property_recall),
  percent(metrics.property_precision),
  seconds === undefined ? "" : seconds.toFixed(1),
];

const TITLES = ["repo", "mode", "files", "golden", "extracted", "matched", "recall", "precision", "names", "resolved", "bounded", "kinds", "props R", "props P", "seconds"];

/**
 * One row per repo and mode, the first run above the declared one, then the
 * totals of each corpus set and over all of them.
 * @param {{ repo: string, corpus: string, firstRun: Measured, declared: Measured }[]} repos
 * @param {Record<"firstRun" | "declared", ReturnType<typeof totalsByCorpus>>} totals
 */
function table(repos, totals) {
  /** @type {(string[] | null)[]} */
  const rows = [];
  const several = totals.firstRun.sets.length > 1;
  for (const [i, set] of totals.firstRun.sets.entries()) {
    for (const r of repos.filter((repo) => repo.corpus === set.corpus)) {
      // Without declared wrappers the first run's result is reused: no time of its own.
      const declared = r.declared === r.firstRun ? { counts: r.declared.counts, metrics: r.declared.metrics } : r.declared;
      rows.push(cells(r.repo, "first-run", r.firstRun), cells("", "declared", declared));
    }
    if (several) {
      const declared = /** @type {Totals} */ (totals.declared.sets[i]);
      rows.push(null, cells(`TOTAL ${set.corpus}`, "first-run", set), cells("", "declared", declared), null);
    }
  }
  if (!several) rows.push(null);
  rows.push(cells("TOTAL", "first-run", totals.firstRun.all), cells("", "declared", totals.declared.all));
  return formatTable(TITLES, rows, { left: 2 });
}

/**
 * The headline: first-run recall, precision and name accuracy per corpus set.
 * @param {ReturnType<typeof totalsByCorpus>} firstRun
 * @param {{ corpus: string }[]} repos
 */
function headline(firstRun, repos) {
  const parts = firstRun.sets.map(({ corpus, counts, metrics }) => {
    const n = repos.filter((r) => r.corpus === corpus).length;
    return (
      `${corpus} (${n} ${n === 1 ? "repo" : "repos"}, ${counts.golden} labelled calls): recall ${percent(metrics.recall)}, ` +
      `precision ${percent(metrics.precision)}, names ${percent(metrics.name_accuracy)}`
    );
  });
  return `First run, no wrappers declared: ${parts.join("; ")}.`;
}

/** @param {string[]} argv */
async function main(argv) {
  const cli = parseCli(argv);
  if (cli.help) {
    console.log(USAGE);
    return 0;
  }
  const roots = corpusRoots(process.env.EYD_CORPUS);
  if (!roots.length) throw new UsageError(`Set EYD_CORPUS to the corpus directory.\n\n${USAGE}`);

  const loaded = await loadGoldens(GOLDEN_DIR, cli.repos).catch((err) => {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  });
  // Grouped by set, in the order the sets were labelled; repos keep loadGoldens' order within a set.
  const goldens = byCorpusSet(loaded);
  const extractCalls = await loadExtractor();

  // Check every checkout before spending minutes on extraction.
  const problems = [];
  /** @type {Map<string, string>} */
  const dirs = new Map();
  for (const golden of goldens) {
    const located = await locateRepo(golden.repo, roots);
    if ("problem" in located) problems.push(located.problem);
    else {
      dirs.set(golden.repo, located.dir);
      problems.push(...(await verifyCorpus(golden, located.dir)));
    }
  }
  if (problems.length) {
    const shown = problems.slice(0, 15).map((p) => `  ${p}`);
    if (problems.length > shown.length) shown.push(`  ... and ${problems.length - shown.length} more`);
    throw new UsageError(
      `The corpus in ${roots.join(", ")} does not match the golden labels:\n${shown.join("\n")}\n` +
        "Check out each repo at its recorded sha with eval/clone-corpus.sh.",
    );
  }

  const repos = [];
  for (const golden of goldens) {
    const dir = /** @type {string} */ (dirs.get(golden.repo));
    const firstRun = await measure(extractCalls, golden, dir, false);
    // Nothing declared: the declared run would repeat the first one.
    const declared = golden.wrappers.length ? await measure(extractCalls, golden, dir, true) : firstRun;
    repos.push({ repo: golden.repo, corpus: corpusOf(golden), sha: golden.sha, coverage: golden.coverage, checkout: dir, firstRun, declared });
  }
  const totals = {
    firstRun: totalsByCorpus(repos.map((r) => ({ corpus: r.corpus, counts: r.firstRun.counts }))),
    declared: totalsByCorpus(repos.map((r) => ({ corpus: r.corpus, counts: r.declared.counts }))),
  };
  console.log(table(repos, totals));
  console.log(`\n${headline(totals.firstRun, repos)}`);

  if (cli.json) {
    const report = {
      generatedAt: new Date().toISOString(),
      corpusRoots: roots,
      lineTolerance: LINE_TOLERANCE,
      headline: "firstRun",
      totals,
      repos,
    };
    const out = path.resolve(cli.json);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\nReport written to ${out}`);
  }

  const recall = totals.firstRun.all.metrics.recall;
  if (cli.minRecall !== undefined && recall === null) {
    // Only look-alike files (such as mattermost's): nothing to gate on, which is not a low score.
    console.error("--min-recall can't be checked: the selected repos have no labelled calls, so there is no recall to compare.");
    return 2;
  }
  if (cli.minRecall !== undefined && recall !== null && recall < cli.minRecall) {
    console.error(`First-run recall ${percent(recall)} is below --min-recall ${percent(cli.minRecall)}`);
    return 1;
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(err instanceof UsageError ? err.message : err);
    process.exitCode = 2;
  },
);
