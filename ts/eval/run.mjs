#!/usr/bin/env node
// @ts-check
/**
 * Measure the built tracking-call extractor against the golden labels.
 * See README.md. Exit codes: 0 done, 1 recall below --min-recall,
 * 2 nothing could be measured (bad arguments, no build, corpus mismatch,
 * extractor missing or failing).
 */
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { GOLDEN_DIR, auditConfig, loadGoldens, verifyCorpus } from "./golden.mjs";
import { LINE_TOLERANCE, evaluateRepo, total } from "./metrics.mjs";

/** @typedef {import("../src/tracking/types.js").TrackingCall} TrackingCall */
/** @typedef {import("../src/tracking/types.js").AuditConfig} AuditConfig */
/** @typedef {import("./metrics.mjs").Metrics} Metrics */
/** @typedef {import("./metrics.mjs").Counts} Counts */

const EXTRACTOR = new URL("../dist/tracking/extract/index.js", import.meta.url);

const USAGE = `Usage: EYD_CORPUS=<dir> node eval/run.mjs [repo...] [options]

Runs the built extractor (dist/) on each corpus repo and scores it against
eval/golden/<repo>.json. Build first with \`npm run build\`.

  repo...              Only these repos (default: every golden file)
  --json <file>        Also write the full report, with every miss, as JSON
  --min-recall <0-1>   Exit 1 when total recall is below this
  --no-wrappers        Leave out the declared wrappers, measuring discovery alone
  -h, --help           Show this help

EYD_CORPUS is the directory holding one checkout per repo, as made by
eval/clone-corpus.sh.`;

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
        "no-wrappers": { type: "boolean", default: false },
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
  return {
    help: values.help === true,
    repos: positionals,
    json: values.json,
    minRecall,
    declaredWrappers: values["no-wrappers"] !== true,
  };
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
 * The extractor is a separate module; check its output before scoring so a
 * contract break reads as such rather than as a crash inside the metrics.
 * @param {unknown} value
 * @param {string} repo
 * @returns {TrackingCall[]}
 */
function checkCalls(value, repo) {
  if (!Array.isArray(value)) throw new UsageError(`${repo}: extractCalls returned ${typeof value}, expected an array`);
  for (const [i, call] of value.entries()) {
    const ok =
      typeof call?.location?.file === "string" &&
      Number.isInteger(call.location.line) &&
      typeof call.callee === "string" &&
      typeof call.event?.kind === "string" &&
      Array.isArray(call.properties) &&
      call.properties.every((/** @type {{ name?: unknown }} */ p) => typeof p?.name === "string");
    if (!ok) {
      throw new UsageError(`${repo}: call ${i} does not fit the TrackingCall contract: ${JSON.stringify(call).slice(0, 300)}`);
    }
  }
  return value;
}

/** @param {number | null} value */
const percent = (value) => (value === null ? "-" : `${(value * 100).toFixed(1)}%`);

/**
 * @param {{ repo: string, seconds: number | null, counts: Counts, metrics: Metrics }[]} rows
 */
function table(rows) {
  /** @type {[string, (row: typeof rows[number]) => string | number][]} */
  const columns = [
    ["repo", (r) => r.repo],
    ["files", (r) => r.counts.files],
    ["golden", (r) => r.counts.golden],
    ["extracted", (r) => r.counts.extracted],
    ["matched", (r) => r.counts.matched],
    ["recall", (r) => percent(r.metrics.recall)],
    ["precision", (r) => percent(r.metrics.precision)],
    ["names", (r) => percent(r.metrics.name_accuracy)],
    ["resolved", (r) => percent(r.metrics.resolution_rate)],
    ["kinds", (r) => percent(r.metrics.kind_accuracy)],
    ["props R", (r) => percent(r.metrics.property_recall)],
    ["props P", (r) => percent(r.metrics.property_precision)],
    ["seconds", (r) => (r.seconds === null ? "" : r.seconds.toFixed(1))],
  ];
  const cells = [columns.map(([title]) => title), ...rows.map((row) => columns.map(([, cell]) => String(cell(row))))];
  const widths = columns.map((_, i) => Math.max(...cells.map((line) => (line[i] ?? "").length)));
  const format = (/** @type {string[]} */ line) =>
    line.map((cell, i) => (i === 0 ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0))).join("  ");
  const lines = cells.map(format);
  lines.splice(1, 0, widths.map((w) => "-".repeat(w)).join("  "));
  if (rows.length > 1) lines.splice(lines.length - 1, 0, widths.map((w) => "-".repeat(w)).join("  "));
  return lines.join("\n");
}

/** @param {string[]} argv */
async function main(argv) {
  const cli = parseCli(argv);
  if (cli.help) {
    console.log(USAGE);
    return 0;
  }
  const corpus = process.env.EYD_CORPUS;
  if (!corpus) throw new UsageError(`Set EYD_CORPUS to the corpus directory.\n\n${USAGE}`);
  const corpusRoot = path.resolve(corpus);

  const goldens = await loadGoldens(GOLDEN_DIR, cli.repos).catch((err) => {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  });
  const extractCalls = await loadExtractor();

  // Check every checkout before spending minutes on extraction.
  const problems = [];
  for (const golden of goldens) problems.push(...(await verifyCorpus(golden, path.join(corpusRoot, golden.repo))));
  if (problems.length) {
    const shown = problems.slice(0, 15).map((p) => `  ${p}`);
    if (problems.length > shown.length) shown.push(`  ... and ${problems.length - shown.length} more`);
    throw new UsageError(
      `The corpus at ${corpusRoot} does not match the golden labels:\n${shown.join("\n")}\n` +
        "Check out each repo at its recorded sha with eval/clone-corpus.sh.",
    );
  }

  const results = [];
  for (const golden of goldens) {
    const config = auditConfig(golden, path.join(corpusRoot, golden.repo), { declaredWrappers: cli.declaredWrappers });
    process.stderr.write(`${golden.repo}: extracting...\n`);
    const started = performance.now();
    let calls;
    try {
      calls = await extractCalls(config);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/not implemented/i.test(message)) {
        throw new UsageError(
          `The built extractor is not implemented yet (extractCalls threw "${message}"). Nothing to measure.`,
        );
      }
      console.error(`${golden.repo}: extractCalls failed`);
      throw err;
    }
    const seconds = (performance.now() - started) / 1000;
    const result = evaluateRepo(golden, checkCalls(calls, golden.repo));
    results.push({ ...result, sha: golden.sha, coverage: golden.coverage, seconds });
  }

  const totals = total(results);
  console.log(table([...results, { repo: "TOTAL", seconds: null, ...totals }]));

  if (cli.json) {
    const report = {
      generatedAt: new Date().toISOString(),
      corpus: corpusRoot,
      declaredWrappers: cli.declaredWrappers,
      lineTolerance: LINE_TOLERANCE,
      total: totals,
      repos: results,
    };
    const out = path.resolve(cli.json);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\nReport written to ${out}`);
  }

  const recall = totals.metrics.recall;
  if (cli.minRecall !== undefined && (recall === null || recall < cli.minRecall)) {
    console.error(`Recall ${percent(recall)} is below --min-recall ${percent(cli.minRecall)}`);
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
