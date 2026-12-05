import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DataEngine } from "../engine/engine.js";
import { UserError, Workspace, pathExists } from "../engine/workspace.js";
import { log } from "../log.js";
import { DEFAULT_CONFIG_FILE, invalidConfig, loadConfig, writeStarterConfig } from "./config.js";
import { isTestPath } from "./extract/files.js";
import { extractCallsWithDiagnostics } from "./extract/index.js";
import { loadObservedWithWarnings } from "./observed/index.js";
import { loadPlan } from "./plan/index.js";
import { toMarkdown, toSarif, type SarifOptions } from "./report/index.js";
import { runAudit } from "./rules/index.js";
import type { AuditConfig, AuditReport, Finding, ObservedEvent, ObservedSource, TrackingCall } from "./types.js";

/**
 * The pipeline stages, injectable so every surface can be tested without the
 * real extractors or DuckDB. Stages that read inputs push what the user can
 * act on to `warnings`, which the report carries.
 */
export interface AuditDeps {
  extractCalls: (config: AuditConfig, warnings?: string[]) => Promise<TrackingCall[]>;
  loadPlan: typeof loadPlan;
  loadObserved: (engine: DataEngine, sources: ObservedSource[], warnings?: string[]) => Promise<ObservedEvent[]>;
  runAudit: typeof runAudit;
  /** Open an engine sandboxed to `dir` for reading event exports; the pipeline closes it. */
  openEngine: (dir: string) => Promise<DataEngine>;
}

const LISTED = 5;

/**
 * Extract calls and collect what the user can act on: declared wrappers that
 * matched nothing (usually a misspelt callee), files that could not be parsed
 * or were skipped, and resolver problems. Also logged to stderr for the CLI.
 */
async function extractAndReport(config: AuditConfig, warnings: string[] = []): Promise<TrackingCall[]> {
  const { calls, diagnostics } = await extractCallsWithDiagnostics(config);
  const found: string[] = [];
  for (const w of diagnostics.unresolvedWrappers)
    if (!w.location) found.push(`Declared wrapper '${w.callee}' matched no call site; check that its callee is written as at the call sites.`);
  const { failures, skipped } = diagnostics;
  if (failures.length) {
    const shown = failures.slice(0, LISTED).map((f) => `${f.repo}/${f.file} (${f.message})`);
    found.push(
      `${failures.length === 1 ? "1 file" : `${failures.length} files`} could not be parsed and ${failures.length === 1 ? "was" : "were"} skipped, ` +
        `so calls in ${failures.length === 1 ? "it are" : "them are"} missing: ${shown.join("; ")}${failures.length > LISTED ? ` and ${failures.length - LISTED} more` : ""}.`,
    );
  }
  // Minified bundles are not first-party code, and skipped tests are only worth a word when tests are audited.
  const notMinified = skipped.filter((f) => f.reason !== "minified" && (config.includeTests || !isTestPath(f.file)));
  if (notMinified.length) {
    const shown = notMinified.slice(0, LISTED).map((f) => `${f.repo}/${f.file} (${f.reason})`);
    found.push(`${notMinified.length === 1 ? "1 file was" : `${notMinified.length} files were`} skipped: ${shown.join("; ")}${notMinified.length > LISTED ? ` and ${notMinified.length - LISTED} more` : ""}.`);
  }
  found.push(...diagnostics.warnings);
  for (const w of found) log.info(`tracking calls: ${w}`);
  warnings.push(...found);
  return calls;
}

async function loadObservedAndReport(engine: DataEngine, sources: ObservedSource[], warnings: string[] = []): Promise<ObservedEvent[]> {
  const loaded = await loadObservedWithWarnings(engine, sources);
  for (const w of loaded.warnings) log.info(`observed events: ${w}`);
  warnings.push(...loaded.warnings);
  return loaded.events;
}

const DEFAULT_DEPS: AuditDeps = {
  extractCalls: extractAndReport,
  loadPlan,
  loadObserved: loadObservedAndReport,
  runAudit,
  openEngine: async (dir) => DataEngine.create(await Workspace.open(dir)),
};

export interface TrackingAuditOptions {
  configFile: string;
  /** ISO timestamp for the report; defaults to now. */
  generatedAt?: string;
  deps?: Partial<AuditDeps>;
}

/**
 * Load the config and run the whole audit: extract → plan → observed → rules.
 * Observed sources are read by an engine whose workspace is the config file's
 * directory, opened only when sources are configured and always closed.
 */
export async function runTrackingAudit(options: TrackingAuditOptions): Promise<AuditReport> {
  return (await auditConfigFile(options)).report;
}

/** {@link runTrackingAudit}, also returning the loaded config (absolute repo and plan paths). */
async function auditConfigFile(options: TrackingAuditOptions): Promise<{ config: AuditConfig; report: AuditReport }> {
  const deps = { ...DEFAULT_DEPS, ...options.deps };
  const config = await loadConfig(options.configFile);
  const dir = path.dirname(path.resolve(options.configFile));
  checkObservedInside(options.configFile, dir, config.observed ?? []);
  const report = await pipeline(config, options.generatedAt, deps, async (sources, warnings) => {
    const engine = await deps.openEngine(dir);
    try {
      return await deps.loadObserved(engine, sources, warnings);
    } finally {
      await engine.close();
    }
  });
  return { config, report };
}

/**
 * The engine reading observed sources may only read inside the config file's
 * folder. Reject sources outside it now, by field, instead of failing with a
 * DuckDB permission error after the code has been scanned.
 */
function checkObservedInside(configFile: string, dir: string, sources: ObservedSource[]): void {
  const problems = sources.flatMap((source, i) => {
    // Normalised, so a `..` anywhere (even after a wildcard) shows up as a leading `..`.
    const fromDir = path.relative(dir, path.resolve(dir, source.source));
    const outside = fromDir === ".." || fromDir.startsWith(`..${path.sep}`) || path.isAbsolute(fromDir);
    return outside
      ? [`observed[${i}].source: ${source.source} is outside the config file's folder (${dir}), the only place the audit reads event exports from`]
      : [];
  });
  if (problems.length) throw invalidConfig(configFile, problems);
}

/**
 * Run the audit for an already loaded config, reading observed sources with
 * the caller's engine (which stays open). The MCP tools use this so paths are
 * checked against the server's workspace and session tables can be sources.
 */
export async function runConfiguredAudit(
  config: AuditConfig,
  options: { engine?: DataEngine; generatedAt?: string; deps?: Partial<AuditDeps> } = {},
): Promise<AuditReport> {
  const deps = { ...DEFAULT_DEPS, ...options.deps };
  return pipeline(config, options.generatedAt, deps, async (sources, warnings) => {
    if (!options.engine) throw new Error("runConfiguredAudit: the config has observed sources, so an engine is required");
    return deps.loadObserved(options.engine, sources, warnings);
  });
}

async function pipeline(
  config: AuditConfig,
  generatedAt: string | undefined,
  deps: AuditDeps,
  readObserved: (sources: ObservedSource[], warnings: string[]) => Promise<ObservedEvent[]>,
): Promise<AuditReport> {
  if (generatedAt !== undefined && Number.isNaN(Date.parse(generatedAt))) {
    throw new UserError(`generatedAt is not an ISO timestamp: ${generatedAt}`);
  }
  const warnings: string[] = [];
  const calls = await deps.extractCalls(config, warnings);
  const plan = config.plan ? await deps.loadPlan(config.plan.file, config.plan.format) : undefined;
  const observed = config.observed?.length ? await readObserved(config.observed, warnings) : undefined;
  return deps.runAudit({ calls, plan, observed, config, generatedAt: generatedAt ?? new Date().toISOString(), warnings });
}

// ── CLI: engineer-your-data audit ─────────────────────────────────────────

export const AUDIT_HELP = `Usage:
  engineer-your-data audit [options]          Check tracking calls in code against the plan and observed events
  engineer-your-data audit init [--config <file>]  Write a commented starter config

Options:
  --config <file>     Audit config (default: ./${DEFAULT_CONFIG_FILE})
  --format <format>   markdown, json or sarif (default: markdown, or taken from the --out extension)
  --out <file>        Write the report to a file instead of stdout. Repeat to write several formats,
                      e.g. --out audit.sarif --out audit.md
  --fail-on <level>   Exit 1 when a finding is at least this severe: error, warning or never (default: error)
  --sarif-root <dir>  The checkout GitHub code scanning resolves SARIF paths against
                      (default: the git repository around the working directory, else the working directory)
  --help              Show this help

Exit codes: 0 passed, 1 findings at or above --fail-on, 2 the audit could not run (usage, config or input error).
`;

export type ReportFormat = "markdown" | "json" | "sarif";
export type FailOn = "error" | "warning" | "never";

export type AuditArgs =
  | { command: "help" }
  | { command: "init"; config: string }
  | {
      command: "run";
      config: string;
      /** Format of the report on stdout, used when there is no --out. */
      format: ReportFormat;
      out: { file: string; format: ReportFormat }[];
      failOn: FailOn;
      /** Root for SARIF paths; default: the git checkout around the working directory. */
      sarifRoot?: string;
    };

const FORMATS: readonly ReportFormat[] = ["markdown", "json", "sarif"];
const FAIL_ON: readonly FailOn[] = ["error", "warning", "never"];
const BLOCKING: Record<FailOn, Finding["severity"][]> = { error: ["error"], warning: ["error", "warning"], never: [] };

/** Parse `audit` arguments (everything after the subcommand). Throws UserError on bad usage. */
export function parseAuditArgs(argv: string[]): AuditArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string" },
        format: { type: "string" },
        out: { type: "string", multiple: true },
        "fail-on": { type: "string" },
        "sarif-root": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const option = /'(-[^' ]+)/.exec((err as Error).message)?.[1];
    throw usage(code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" && option ? `Unknown option ${option}` : (err as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) return { command: "help" };
  const config = values.config ?? DEFAULT_CONFIG_FILE;

  if (positionals[0] === "init") {
    if (positionals.length > 1) throw usage(`Unexpected argument: ${positionals[1]}`);
    if (values.format || values.out || values["fail-on"] || values["sarif-root"]) throw usage("audit init only takes --config");
    return { command: "init", config };
  }
  if (positionals.length) throw usage(`Unknown subcommand or argument: ${positionals[0]}`);

  const format = values.format;
  if (format !== undefined && !isOneOf(format, FORMATS)) throw usage(`--format must be one of ${FORMATS.join(", ")} (got '${format}')`);
  const failOn = values["fail-on"] ?? "error";
  if (!isOneOf(failOn, FAIL_ON)) throw usage(`--fail-on must be one of ${FAIL_ON.join(", ")} (got '${failOn}')`);
  const out = (values.out ?? []).map((file) => {
    const fileFormat = format ?? formatFromExtension(file);
    if (!fileFormat) throw usage(`Can't tell the report format of ${file} from its extension; pass --format or use .md, .json or .sarif`);
    return { file, format: fileFormat };
  });
  return { command: "run", config, format: format ?? "markdown", out, failOn, ...(values["sarif-root"] && { sarifRoot: values["sarif-root"] }) };
}

export interface CommandIO {
  /** Directory relative paths in arguments resolve against. */
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export type CommandDeps = AuditDeps & { toMarkdown: typeof toMarkdown; toSarif: typeof toSarif };

/** Run `engineer-your-data audit ...` and return the process exit code. Never throws. */
export async function runAuditCommand(argv: string[], io: CommandIO, deps: Partial<CommandDeps> = {}): Promise<number> {
  const render = { toMarkdown, toSarif, ...deps };
  try {
    const args = parseAuditArgs(argv);
    if (args.command === "help") {
      io.stdout(AUDIT_HELP);
      return 0;
    }
    const configFile = path.resolve(io.cwd, args.config);
    if (args.command === "init") {
      if (await pathExists(configFile)) throw new UserError(`${args.config} already exists. Edit it, or remove it first to start over.`);
      await writeStarterConfig(configFile);
      io.stderr(`Wrote ${args.config}. Point \`repos\` at your code, then run: engineer-your-data audit${args.config === DEFAULT_CONFIG_FILE ? "" : ` --config ${args.config}`}\n`);
      return 0;
    }
    if (!(await pathExists(configFile))) {
      throw new UserError(`No audit config at ${args.config}. Create one with: engineer-your-data audit init`);
    }

    const { config, report } = await auditConfigFile({ configFile, deps });
    const wantsSarif = args.format === "sarif" && !args.out.length ? true : args.out.some((o) => o.format === "sarif");
    let placement: SarifOptions | undefined;
    if (wantsSarif) {
      const root = args.sarifRoot ? path.resolve(io.cwd, args.sarifRoot) : ((await gitRoot(io.cwd)) ?? io.cwd);
      placement = await sarifPlacement(root, configFile, config, report);
    }
    const text = (format: ReportFormat): string => {
      if (format === "markdown") return ensureNewline(render.toMarkdown(report));
      return `${JSON.stringify(format === "json" ? report : render.toSarif(report, placement), null, 2)}\n`;
    };
    if (!args.out.length) io.stdout(text(args.format));
    for (const { file, format } of args.out) {
      const content = text(format);
      const target = path.resolve(io.cwd, file);
      try {
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content, "utf8");
      } catch (err) {
        throw new UserError(`Cannot write ${file}: ${(err as Error).message}`);
      }
    }

    const { findings } = report.summary;
    const failed = report.findings.some((f) => BLOCKING[args.failOn].includes(f.severity));
    io.stderr(
      `Tracking audit: ${count(findings.error, "error")}, ${count(findings.warning, "warning")}, ${findings.info} info, ` +
        `${count(report.summary.callSites, "call site")} scanned` +
        `${args.out.length ? `. Report written to ${args.out.map((o) => o.file).join(", ")}` : ""}.` +
        `${failed ? ` Failing: findings at or above '${args.failOn}'.` : ""}\n`,
    );
    return failed ? 1 : 0;
  } catch (err) {
    if (err instanceof UserError) io.stderr(`error: ${err.message}\n`);
    else io.stderr(`error: the audit failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    return 2;
  }
}

/**
 * Where SARIF results go, relative to `root`, the checkout GitHub code
 * scanning resolves `%SRCROOT%` against (in the Action, the working
 * directory). Repos below it are annotated in place; repos outside it get
 * absolute `file:` URIs. Results without call sites point at the planned
 * event's line in the plan, or else at the config file (the line naming the
 * destination, for data findings), because code scanning rejects an upload
 * with any result that has no location.
 */
export async function sarifPlacement(
  root: string,
  configFile: string,
  config: Pick<AuditConfig, "repos" | "plan" | "observed">,
  report?: Pick<AuditReport, "findings">,
): Promise<SarifOptions> {
  // Through symlinks: the runner's workspace path and the working directory node reports can differ
  // (`/var` and `/private/var` on macOS), and would otherwise put every repo "outside" the checkout.
  const real = async (p: string) => realpath(path.resolve(p)).catch(() => path.resolve(p));
  const base = await real(root);
  const below = async (target: string): Promise<string | undefined> => {
    const rel = path.relative(base, await real(target));
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
    return rel.split(path.sep).join("/");
  };
  const repoRoots: Record<string, string> = {};
  const repoUris: Record<string, string> = {};
  for (const repo of config.repos) {
    const rel = await below(repo.path);
    if (rel !== undefined) repoRoots[repo.name] = rel;
    else repoUris[repo.name] = pathToFileURL(path.resolve(repo.path)).href;
  }
  const fileOf = async (file: string) => {
    const rel = await below(file);
    return rel !== undefined ? { path: rel } : { uri: pathToFileURL(path.resolve(file)).href };
  };
  const anchor = await fileOf(configFile);
  const options: SarifOptions = { anchorFile: "path" in anchor ? anchor.path : anchor, repoRoots };
  if (Object.keys(repoUris).length) options.repoUris = repoUris;

  const destinations = [...new Set((config.observed ?? []).map((o) => o.destination))];
  const anchorLines = linesOf(await readFile(configFile, "utf8").catch(() => ""), destinations, (name) => [
    new RegExp(`^\\s*-?\\s*destination:\\s*["']?${escapeRegExp(name)}["']?\\s*(#.*)?$`),
  ]);
  if (Object.keys(anchorLines).length) options.anchorLines = anchorLines;

  if (config.plan) {
    options.planFile = await fileOf(config.plan.file);
    const planned = [...new Set((report?.findings ?? []).flatMap((f) => (f.evidence.plan && !f.evidence.calls?.length ? [f.evidence.plan.name] : [])))];
    const planLines = linesOf(await readFile(config.plan.file, "utf8").catch(() => ""), planned, (name) => {
      const n = escapeRegExp(name);
      // A key or a name field in YAML or JSON, then the name as a quoted value or CSV cell, then anywhere.
      return [new RegExp(`(^|\\s|["'])${n}["']?\\s*:`), new RegExp(`name["']?\\s*[:=]\\s*["']?${n}["']?\\s*[,}]?\\s*$`), new RegExp(`(^|[\\s,"'])${n}($|[\\s,"'])`)];
    });
    if (Object.keys(planLines).length) options.planLines = planLines;
  }
  return options;
}

/** 1-based line of each name in `text`: the first line matching its first pattern, else its next one. */
function linesOf(text: string, names: readonly string[], patterns: (name: string) => RegExp[]): Record<string, number> {
  if (!text || !names.length) return {};
  const lines = text.split(/\r?\n/);
  const out: Record<string, number> = {};
  for (const name of names) {
    for (const re of patterns(name)) {
      const i = lines.findIndex((line) => re.test(line));
      if (i >= 0) {
        out[name] = i + 1;
        break;
      }
    }
  }
  return out;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The nearest directory at or above `dir` holding `.git` (a folder, or a file in worktrees and submodules). */
export async function gitRoot(dir: string): Promise<string | undefined> {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (await stat(path.join(current, ".git")).then(() => true, () => false)) return current;
    if (path.dirname(current) === current) return undefined;
  }
}

function formatFromExtension(file: string): ReportFormat | undefined {
  const lower = file.toLowerCase();
  if (lower.endsWith(".sarif") || lower.endsWith(".sarif.json")) return "sarif";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  return undefined;
}

function isOneOf<T extends string>(value: string, options: readonly T[]): value is T {
  return (options as readonly string[]).includes(value);
}

function usage(message: string): UserError {
  return new UserError(`${message}\nRun \`engineer-your-data audit --help\` for usage.`);
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function ensureNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}
