import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { DataEngine } from "../engine/engine.js";
import { UserError, Workspace, pathExists } from "../engine/workspace.js";
import { log } from "../log.js";
import { DEFAULT_CONFIG_FILE, invalidConfig, loadConfig, writeStarterConfig } from "./config.js";
import { extractCalls, extractCallsWithDiagnostics } from "./extract/index.js";
import { loadObserved } from "./observed/index.js";
import { loadPlan } from "./plan/index.js";
import { toMarkdown, toSarif, type SarifOptions } from "./report/index.js";
import { runAudit } from "./rules/index.js";
import type { AuditConfig, AuditReport, Finding, ObservedEvent, ObservedSource, TrackingCall } from "./types.js";

/** The pipeline stages, injectable so every surface can be tested without the real extractors or DuckDB. */
export interface AuditDeps {
  extractCalls: typeof extractCalls;
  loadPlan: typeof loadPlan;
  loadObserved: typeof loadObserved;
  runAudit: typeof runAudit;
  /** Open an engine sandboxed to `dir` for reading event exports; the pipeline closes it. */
  openEngine: (dir: string) => Promise<DataEngine>;
}

/**
 * Extract calls and say on stderr what the user can act on: declared
 * wrappers that matched nothing (usually a misspelt callee) and files that
 * could not be parsed. Observed-event warnings are logged by loadObserved.
 */
async function extractAndReport(config: AuditConfig): Promise<TrackingCall[]> {
  const { calls, diagnostics } = await extractCallsWithDiagnostics(config);
  for (const w of diagnostics.unresolvedWrappers) if (!w.location) log.info(`tracking calls: wrapper '${w.callee}': ${w.reason}`);
  const { failures } = diagnostics;
  if (failures.length) {
    const first = failures[0]!;
    const more = failures.length > 1 ? ` and ${failures.length - 1} more` : "";
    log.info(`tracking calls: skipped files that could not be parsed: ${first.repo}/${first.file} (${first.message})${more}`);
  }
  return calls;
}

const DEFAULT_DEPS: AuditDeps = {
  extractCalls: extractAndReport,
  loadPlan,
  loadObserved,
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
  const report = await pipeline(config, options.generatedAt, deps, async (sources) => {
    const engine = await deps.openEngine(dir);
    try {
      return await deps.loadObserved(engine, sources);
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
  return pipeline(config, options.generatedAt, deps, async (sources) => {
    if (!options.engine) throw new Error("runConfiguredAudit: the config has observed sources, so an engine is required");
    return deps.loadObserved(options.engine, sources);
  });
}

async function pipeline(
  config: AuditConfig,
  generatedAt: string | undefined,
  deps: AuditDeps,
  readObserved: (sources: ObservedSource[]) => Promise<ObservedEvent[]>,
): Promise<AuditReport> {
  if (generatedAt !== undefined && Number.isNaN(Date.parse(generatedAt))) {
    throw new UserError(`generatedAt is not an ISO timestamp: ${generatedAt}`);
  }
  const calls = await deps.extractCalls(config);
  const plan = config.plan ? await deps.loadPlan(config.plan.file, config.plan.format) : undefined;
  const observed = config.observed?.length ? await readObserved(config.observed) : undefined;
  return deps.runAudit({ calls, plan, observed, config, generatedAt: generatedAt ?? new Date().toISOString() });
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
    if (values.format || values.out || values["fail-on"]) throw usage("audit init only takes --config");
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
  return { command: "run", config, format: format ?? "markdown", out, failOn };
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
    const text = (format: ReportFormat): string => {
      if (format === "markdown") return ensureNewline(render.toMarkdown(report));
      return `${JSON.stringify(format === "json" ? report : render.toSarif(report, sarifPlacement(io.cwd, configFile, config)), null, 2)}\n`;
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
 * SARIF paths relative to the directory the audit runs in, which in the
 * GitHub Action is the checkout that code scanning resolves `%SRCROOT%`
 * against. Repos below it are annotated in place, and results without call
 * sites are anchored to the config file, because code scanning rejects an
 * upload with any result that has no location.
 */
export function sarifPlacement(root: string, configFile: string, config: Pick<AuditConfig, "repos">): SarifOptions {
  const below = (target: string): string | undefined => {
    const rel = path.relative(path.resolve(root), path.resolve(target));
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
    return rel.split(path.sep).join("/");
  };
  const repoRoots: Record<string, string> = {};
  for (const repo of config.repos) {
    const rel = below(repo.path);
    if (rel !== undefined) repoRoots[repo.name] = rel;
  }
  const anchorFile = below(configFile);
  return { ...(anchorFile ? { anchorFile } : {}), repoRoots };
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
