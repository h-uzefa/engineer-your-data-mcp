#!/usr/bin/env node
// @ts-check
/**
 * Precision of the built audit's findings on the open-source corpus, against
 * the hand labels in eval/findings/labels.json. See README.md. Exit codes:
 * 0 done, 2 nothing could be measured (bad arguments or labels, no build,
 * corpus mismatch).
 */
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { corpusRoots, headSha, locateRepo } from "./golden.mjs";
import { SAMPLE_PER_RULE, findingKey, keyString, parseLabels, sampleFindings, scorePrecision } from "./precision.mjs";
import { formatTable, percent } from "./table.mjs";

/** @typedef {import("../src/tracking/types.js").AuditReport} AuditReport */
/** @typedef {import("./precision.mjs").LabelSet} LabelSet */

const PACKAGE = new URL("../dist/index.js", import.meta.url);
const LABELS_FILE = fileURLToPath(new URL("./findings/labels.json", import.meta.url));
/** Rules off by default (RuleInfo.optIn), enabled here at the severity they get once enabled. */
const OPT_IN_RULES = { inconsistent_properties: "info" };

const USAGE = `Usage: EYD_CORPUS=<dir>[${path.delimiter}<dir>...] node eval/findings.mjs [options]

Runs the built audit (dist/) on every repo named in eval/findings/labels.json,
code only and as a first run (no plan, no event data, no declared wrappers,
tests excluded, each repo its own group, opt-in rules switched on), and
reports per rule how many of the labelled findings are real. Build first with
\`npm run build\`.

  --json <file>      Also write every finding with its label, or null, as JSON
  --sample <file>    Write up to ${SAMPLE_PER_RULE} unlabelled findings per rule (fewer when some are
                     labelled), spread across repos, as entries to label by hand
  -h, --help         Show this help

EYD_CORPUS names the directories holding one checkout per repo, as for run.mjs.`;

/** An error the user can fix; printed without a stack trace. */
class UsageError extends Error {}

/** @param {string[]} argv */
function parseCli(argv) {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        json: { type: "string" },
        sample: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    return { help: values.help === true, json: values.json, sample: values.sample };
  } catch (err) {
    throw new UsageError(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
  }
}

/** @returns {Promise<LabelSet>} */
async function loadLabels() {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(LABELS_FILE, "utf8"));
  } catch (err) {
    throw new UsageError(`Cannot read ${LABELS_FILE}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return parseLabels(parsed, path.basename(LABELS_FILE));
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

/** @returns {Promise<(options: { configFile: string, generatedAt?: string }) => Promise<{ report: AuditReport }>>} */
async function loadAudit() {
  try {
    await access(PACKAGE);
  } catch {
    throw new UsageError(`No build at ${fileURLToPath(PACKAGE)}. Run \`npm run build\` in ts/ first.`);
  }
  const mod = await import(PACKAGE.href);
  if (typeof mod.runTrackingAudit !== "function") throw new UsageError(`${fileURLToPath(PACKAGE)} does not export runTrackingAudit.`);
  return mod.runTrackingAudit;
}

/**
 * Run the audit with a config written to a temporary folder outside every
 * repo, so nothing is left in the checkouts.
 * @param {(options: { configFile: string, generatedAt?: string }) => Promise<{ report: AuditReport }>} runTrackingAudit
 * @param {{ repo: string, dir: string }[]} repos
 */
async function audit(runTrackingAudit, repos) {
  const dir = await mkdtemp(path.join(tmpdir(), "eyd-findings-"));
  try {
    const configFile = path.join(dir, "tracking.config.yaml");
    // YAML is a superset of JSON. Tests are excluded explicitly, not by relying on the default.
    // Opt-in rules are switched on (at their catalog severity), so their precision is still measured.
    const config = {
      repos: repos.map(({ repo, dir: repoDir }) => ({ name: repo, path: repoDir, group: repo })),
      includeTests: false,
      rules: OPT_IN_RULES,
    };
    await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`);
    const { report } = await runTrackingAudit({ configFile });
    return report;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** @param {string} file @param {unknown} value */
async function writeJson(file, value) {
  const out = path.resolve(file);
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify(value, null, 2)}\n`);
  return out;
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
  const labels = await loadLabels();
  const runTrackingAudit = await loadAudit();

  const problems = [];
  const repos = [];
  for (const { repo, sha } of labels.repos) {
    const located = await locateRepo(repo, roots);
    if ("problem" in located) {
      problems.push(located.problem);
      continue;
    }
    const head = await headSha(located.dir);
    if (head !== null && head !== sha) problems.push(`${repo}: checked out at ${head}, but the labels are for ${sha}`);
    repos.push({ repo, dir: located.dir });
  }
  if (problems.length) {
    throw new UsageError(`The corpus in ${roots.join(", ")} does not match the labels:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  }

  process.stderr.write(`Auditing ${repos.map((r) => r.repo).join(", ")}...\n`);
  const report = await audit(runTrackingAudit, repos);
  const { rules, total, matches } = scorePrecision(report.findings, labels.labels);

  /** @param {string} name @param {Omit<import("./precision.mjs").RulePrecision, "rule">} r */
  const cells = (name, r) => [
    name,
    String(r.fired),
    String(r.labelled),
    String(r.real),
    String(r.false),
    String(r.debatable),
    percent(r.precision),
    percent(r.lenient),
    String(r.stale),
  ];
  console.log(
    formatTable(
      ["rule", "fired", "labelled", "real", "false", "debatable", "precision", "lenient", "stale labels"],
      [...rules.map((r) => cells(r.rule, r)), null, cells("TOTAL", total)],
    ),
  );
  console.log("\nprecision: real / labelled; lenient: debatable findings counted as real.");

  if (cli.json) {
    const out = await writeJson(cli.json, {
      generatedAt: new Date().toISOString(),
      corpusRoots: roots,
      rules,
      total,
      findings: matches.map(({ finding, label }) => ({ key: findingKey(finding), label, finding })),
    });
    console.log(`Findings written to ${out}`);
  }
  if (cli.sample) {
    const labelled = new Set(labels.labels.map(keyString));
    const sample = sampleFindings(report.findings, labelled).map((f) => ({
      ...findingKey(f),
      label: null,
      message: f.message,
      calls: (f.evidence.calls ?? []).map((c) => `${c.repo}/${c.file}:${c.line}`),
    }));
    const out = await writeJson(cli.sample, sample);
    console.log(`${sample.length} findings to label written to ${out}`);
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
