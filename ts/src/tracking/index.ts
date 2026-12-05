import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { DataEngine } from "../engine/engine.js";
import { UserError, Workspace } from "../engine/workspace.js";
import { log } from "../log.js";
import { DEFAULT_CONFIG_FILE, displayPath, invalidConfig, loadConfig, writeStarterConfig } from "./config.js";
import { isTestPath } from "./extract/files.js";
import { extractCallsWithDiagnostics, type ExtractResult } from "./extract/index.js";
import { loadObservedWithWarnings } from "./observed/index.js";
import { loadPlan } from "./plan/index.js";
import { toMarkdown, toSarif, type SarifOptions } from "./report/index.js";
import { runAudit } from "./rules/index.js";
import type {
  AuditConfig,
  AuditReport,
  Finding,
  FindingRule,
  ObservedEvent,
  ObservedSource,
  PropertyRef,
  RepoCoverage,
  SourceLocation,
  TrackingCall,
} from "./types.js";

/** What extraction hands the rules: every call site, and per-repo coverage when the extractor reports it. */
export interface Extraction {
  calls: TrackingCall[];
  coverage?: RepoCoverage[];
}

/** The findings of an earlier report to leave out of a new one, identified by fingerprint (`--baseline`). */
export interface Baseline {
  findings: { fingerprint: string }[];
}

/**
 * The pipeline stages, injectable so every surface can be tested without the
 * real extractors or DuckDB. Stages that read inputs push what the user can
 * act on to `warnings`, which the report carries.
 */
export interface AuditDeps {
  extractCalls: (config: AuditConfig, warnings?: string[]) => Promise<Extraction>;
  loadPlan: typeof loadPlan;
  loadObserved: (engine: DataEngine, sources: ObservedSource[], warnings?: string[]) => Promise<ObservedEvent[]>;
  runAudit: typeof runAudit;
  /** Leave out the findings the baseline already has and recount the summary. */
  applyBaseline: (report: AuditReport, baseline: Baseline) => AuditReport;
  /** Open an engine sandboxed to `dir` for reading event exports; the pipeline closes it. */
  openEngine: (dir: string) => Promise<DataEngine>;
}

const LISTED = 5;

/**
 * Extract calls and coverage, and collect what the user can act on: declared
 * wrappers that matched nothing (usually a misspelt callee), files that could
 * not be parsed or were skipped, and resolver problems. Also logged to stderr.
 */
export async function extractForAudit(config: AuditConfig, warnings: string[] = []): Promise<Extraction> {
  const result = await extractCallsWithDiagnostics(config);
  const { diagnostics } = result;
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
  const coverage = coverageOf(result);
  return { calls: result.calls, ...(coverage && { coverage }) };
}

/** Per-repo coverage as the extractor reports it, on its result or its diagnostics. */
function coverageOf(result: ExtractResult): RepoCoverage[] | undefined {
  const reported = result as ExtractResult & { coverage?: RepoCoverage[]; diagnostics: { coverage?: RepoCoverage[] } };
  return reported.coverage ?? reported.diagnostics.coverage;
}

async function loadObservedAndReport(engine: DataEngine, sources: ObservedSource[], warnings: string[] = []): Promise<ObservedEvent[]> {
  const loaded = await loadObservedWithWarnings(engine, sources);
  // They may quote names from the data, which must not reach a terminal as control sequences.
  const safe = loaded.warnings.map(untrustedText);
  for (const w of safe) log.info(`observed events: ${w}`);
  warnings.push(...safe);
  return loaded.events;
}

const DEFAULT_DEPS: AuditDeps = {
  extractCalls: extractForAudit,
  loadPlan,
  loadObserved: loadObservedAndReport,
  runAudit,
  applyBaseline: subtractBaseline,
  // Without the excel extension: event exports are never spreadsheets, and loading it may download it.
  openEngine: async (dir) => DataEngine.create(await Workspace.open(dir), { excel: false }),
};

export interface TrackingAuditOptions {
  configFile: string;
  /** ISO timestamp for the report; defaults to now. */
  generatedAt?: string;
  /** Findings of an earlier report to leave out, so only new ones are reported; see {@link loadBaseline}. */
  baseline?: Baseline;
  /** Called with a line of progress per stage, and per repo once the code is scanned. */
  progress?: (message: string) => void;
  deps?: Partial<AuditDeps>;
}

export interface TrackingAuditResult {
  /** The loaded config, with absolute repo and plan paths. */
  config: AuditConfig;
  report: AuditReport;
  /** Every call site found, test calls included when the config includes tests: an inventory of what the code sends. */
  calls: TrackingCall[];
}

/**
 * Load the config and run the whole audit: extract → plan → observed → rules → baseline.
 * Observed sources are read by an engine whose workspace is the config file's
 * directory, opened only when sources are configured, always closed, and
 * without network access (no DuckDB extension is installed or loaded).
 */
export async function runTrackingAudit(options: TrackingAuditOptions): Promise<TrackingAuditResult> {
  const deps = { ...DEFAULT_DEPS, ...options.deps };
  const config = await loadConfig(options.configFile);
  const dir = path.dirname(path.resolve(options.configFile));
  checkObservedInside(options.configFile, dir, config.observed ?? []);
  const { report, calls } = await pipeline(config, options, deps, async (sources, warnings) => {
    const engine = await deps.openEngine(dir);
    try {
      return await deps.loadObserved(engine, sources, warnings);
    } catch (err) {
      throw inConfigFolder(err);
    } finally {
      await engine.close();
    }
  });
  return { config, report, calls };
}

/** Errors from the engine name its workspace, which on the command line is the config file's folder. */
function inConfigFolder(err: unknown): unknown {
  return err instanceof UserError ? new UserError(err.message.replaceAll("the workspace", "the config file's folder")) : err;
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
      ? [`observed[${i}].source: ${source.source} is outside the config file's folder (${displayPath(dir)}), the only place the audit reads event exports from`]
      : [];
  });
  if (problems.length) throw invalidConfig(displayPath(path.resolve(configFile)), problems);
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
  const { report } = await pipeline(config, options, deps, async (sources, warnings) => {
    if (!options.engine) throw new Error("runConfiguredAudit: the config has observed sources, so an engine is required");
    return deps.loadObserved(options.engine, sources, warnings);
  });
  return report;
}

async function pipeline(
  config: AuditConfig,
  options: Pick<TrackingAuditOptions, "generatedAt" | "baseline" | "progress">,
  deps: AuditDeps,
  readObserved: (sources: ObservedSource[], warnings: string[]) => Promise<ObservedEvent[]>,
): Promise<{ report: AuditReport; calls: TrackingCall[] }> {
  const { generatedAt, progress } = options;
  if (generatedAt !== undefined && Number.isNaN(Date.parse(generatedAt))) {
    throw new UserError(`generatedAt is not an ISO timestamp: ${generatedAt}`);
  }
  const warnings: string[] = [];
  const { calls, coverage } = await extractWithProgress(config, deps, warnings, progress);
  if (config.plan) progress?.(`Reading the tracking plan ${displayPath(config.plan.file)}`);
  const plan = config.plan ? await deps.loadPlan(config.plan.file, config.plan.format) : undefined;
  let observed: ObservedEvent[] | undefined;
  if (config.observed?.length) {
    progress?.(`Reading exported events for ${[...new Set(config.observed.map((o) => o.destination))].join(", ")}`);
    const from = warnings.length;
    const events = await readObserved(config.observed, warnings);
    for (let i = from; i < warnings.length; i++) warnings[i] = untrustedText(warnings[i]!);
    observed = untrustedNames(events, warnings);
  }
  // The rules put the coverage into the report.
  const input ={ calls, plan, observed, config, generatedAt: generatedAt ?? new Date().toISOString(), warnings, ...(coverage && { coverage }) };
  const audited = deps.runAudit(input);
  const report = options.baseline ? deps.applyBaseline(audited, options.baseline) : audited;
  return { report, calls };
}

async function extractWithProgress(
  config: AuditConfig,
  deps: Pick<AuditDeps, "extractCalls">,
  warnings: string[],
  progress: ((message: string) => void) | undefined,
): Promise<Extraction> {
  progress?.(`Scanning ${count(config.repos.length, "repo")}: ${config.repos.map((r) => r.name).join(", ")}`);
  const extraction = await deps.extractCalls(config, warnings);
  if (progress) {
    for (const repo of config.repos) {
      const coverage = extraction.coverage?.find((c) => c.repo === repo.name);
      const sites = coverage?.callSites ?? extraction.calls.filter((c) => c.location.repo === repo.name).length;
      progress(`  ${repo.name}: ${coverage ? `${count(coverage.filesScanned, "file")}, ` : ""}${count(sites, "call site")}`);
    }
  }
  return extraction;
}

// ── Untrusted names ────────────────────────────────────────────────────────

/** Longest observed event or property name passed on as is. */
export const MAX_OBSERVED_NAME = 200;
/** Longest warning about exported data passed on as is: such warnings quote names from the data. */
const MAX_OBSERVED_WARNING = 2000;
/**
 * Characters that don't show or that reorder text: C0 and C1 controls, the soft hyphen and other
 * invisible format characters, zero-width characters, line and paragraph separators, bidirectional
 * controls, the byte order mark, interlinear annotations, variation selectors and the Unicode tag
 * characters, which spell out hidden ASCII. Kept where emoji need them: the emoji presentation
 * selector (U+FE0F) and a zero-width joiner between two pictographs (👩‍💻), so names with emoji still
 * match the code's.
 */
const INVISIBLE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u206f\ufe00-\ufe0e\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]|(?<!\p{Extended_Pictographic}\p{Emoji_Modifier}?\ufe0f?)\u200d|\u200d(?!\p{Extended_Pictographic})/gu;

/** `text` with every invisible character written as a visible `\uXXXX` (or `\u{XXXXX}`) escape. */
function escapeInvisible(text: string): string {
  return text.replace(INVISIBLE, (c) => {
    const code = c.codePointAt(0)!;
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

/** `text` cut to `max` UTF-16 units without splitting a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\ud800-\udbff]/.test(text[max - 1]!) ? max - 1 : max;
  return text.slice(0, end);
}

/** A warning about exported data, which may quote names from it, made safe to show as text. */
function untrustedText(text: string): string {
  const out = escapeInvisible(text);
  return out.length > MAX_OBSERVED_WARNING ? `${cut(out, MAX_OBSERVED_WARNING)}… (cut)` : out;
}

/**
 * Event and property names in exported data were sent by whatever reached the
 * analytics endpoint, so they are data, never instructions. Before they reach
 * a report, a terminal or a model, invisible and control characters are
 * written as visible `\uXXXX` escapes, and long names are cut, keeping a hash
 * of the full name so distinct names stay distinct.
 */
function untrustedNames(events: ObservedEvent[], warnings: string[]): ObservedEvent[] {
  let changed = 0;
  const clean = (name: string): string => {
    let out = escapeInvisible(name);
    if (out.length > MAX_OBSERVED_NAME) out = `${cut(out, MAX_OBSERVED_NAME)}…#${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
    if (out !== name) changed++;
    return out;
  };
  const cleaned = events.map((event) => ({
    ...event,
    name: clean(event.name),
    properties: event.properties.map((p) => ({ ...p, name: clean(p.name) })),
  }));
  if (changed) {
    warnings.push(
      `${count(changed, "event or property name")} in the exported data held control or invisible characters or ran over ${MAX_OBSERVED_NAME} characters; ` +
        "they are shown with those characters escaped and cut to length.",
    );
  }
  return cleaned;
}

// ── Baselines ─────────────────────────────────────────────────────────────

const baselineSchema = z.object({
  findings: z.array(
    z.object({
      fingerprint: z.string().min(1).optional(),
      rule: z.string().min(1),
      event: z.string().optional(),
      property: z.string().optional(),
      destination: z.string().optional(),
      evidence: z.object({ calls: z.array(z.object({ repo: z.string(), file: z.string() })).optional() }),
    }),
  ),
});

/** Read a baseline: a JSON report written by `engineer-your-data audit --format json`. */
export async function loadBaseline(file: string): Promise<Baseline> {
  const label = displayPath(path.resolve(file));
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new UserError(code === "ENOENT" ? `Baseline file not found: ${label}` : `Cannot read baseline ${label}: ${(err as Error).message}`);
  }
  const expected = "a baseline is a report written by `engineer-your-data audit --format json`";
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new UserError(`Baseline ${label} is not JSON (${(err as Error).message}); ${expected}.`);
  }
  const parsed = baselineSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new UserError(`Baseline ${label} is not an audit report (${issue.path.join(".") || "top level"}: ${issue.message}); ${expected}.`);
  }
  return { findings: parsed.data.findings.map((f) => ({ fingerprint: f.fingerprint ?? fingerprintOf(f) })) };
}

type Fingerprinted = Pick<Finding, "fingerprint" | "event" | "property" | "destination"> & {
  rule: string;
  evidence: { calls?: Pick<SourceLocation, "repo" | "file">[] };
};

/**
 * A finding's identity as the contract defines it (rule, event, property, destination and the
 * repo/file of its first call site, not lines), for findings that don't carry a fingerprint.
 */
function fingerprintOf(finding: Fingerprinted): string {
  if (finding.fingerprint) return finding.fingerprint;
  const first = finding.evidence.calls?.[0];
  const key = [finding.rule, finding.event ?? "", finding.property ?? "", finding.destination ?? "", first ? `${first.repo}/${first.file}` : ""];
  return createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 16);
}

/**
 * Leave out the findings the baseline has. Fingerprints count as a multiset: two
 * findings sharing one where the baseline had it once leave one of them in.
 */
function subtractBaseline(report: AuditReport, baseline: Baseline): AuditReport {
  const known = new Map<string, number>();
  for (const { fingerprint } of baseline.findings) known.set(fingerprint, (known.get(fingerprint) ?? 0) + 1);
  const findings = report.findings.filter((finding) => {
    const fingerprint = fingerprintOf(finding);
    const left = known.get(fingerprint) ?? 0;
    if (!left) return true;
    known.set(fingerprint, left - 1);
    return false;
  });
  const bySeverity: Record<Finding["severity"], number> = { error: 0, warning: 0, info: 0 };
  for (const f of findings) bySeverity[f.severity]++;
  const suppressed = { byRuleConfig: 0, byIgnore: 0, byComment: 0, byBaseline: 0, ...report.suppressed };
  suppressed.byBaseline += report.findings.length - findings.length;
  return { ...report, summary: { ...report.summary, findings: bySeverity }, findings, suppressed };
}

// ── Call inventory (`audit calls`) ────────────────────────────────────────

export interface InventoryCall {
  location: SourceLocation;
  callee: string;
  via: string[];
  /** How the name is written when it isn't a string literal: a constant, a template, a conditional. */
  expression?: string;
  /** As sent, including keys a wrapper adds (`addedBy`). */
  properties: PropertyRef[];
  propertiesOpen: boolean;
  destinations: string[];
  isTest: boolean;
  suppress?: (FindingRule | "*")[];
}

export interface InventoryEvent {
  /** The exact name, a template's pattern (`* opened`), or the expression when the name is unknown. */
  name: string;
  kind: "exact" | "template" | "unresolved";
  callSites: number;
  /** Every destination and property name its call sites send. */
  destinations: string[];
  properties: string[];
  calls: InventoryCall[];
}

export interface CallInventory {
  generatedAt: string;
  summary: {
    callSites: number;
    /** Exact names plus template patterns. */
    events: number;
    /** Calls whose exact name is unknown: dynamic names, unresolved constants and templates. */
    unresolvedCallSites: number;
  };
  /** Totals per repo, with what the extractor could and couldn't read when it reports coverage. */
  repos: { repo: string; callSites: number; events: number; coverage?: RepoCoverage }[];
  /**
   * Every event with its call sites. A conditional name (`a ? "X" : "Y"`) is listed under each
   * name it can send, as the rules count it.
   */
  events: InventoryEvent[];
  warnings: string[];
}

type NameRef = { name: string; kind: InventoryEvent["kind"] };

function namesOf(call: TrackingCall): NameRef[] {
  const { event } = call;
  switch (event.kind) {
    case "literal":
      return [{ name: event.name, kind: "exact" }];
    case "reference":
      return [event.name === undefined ? { name: event.expression, kind: "unresolved" } : { name: event.name, kind: "exact" }];
    case "template":
      return [{ name: event.pattern, kind: event.pattern.includes("*") ? "template" : "exact" }];
    case "dynamic":
      return event.alternatives?.length
        ? event.alternatives.map((name) => ({ name, kind: "exact" as const }))
        : [{ name: event.expression, kind: "unresolved" }];
  }
}

const KIND_ORDER: Record<InventoryEvent["kind"], number> = { exact: 0, template: 1, unresolved: 2 };
const byLocation = (a: { location: SourceLocation }, b: { location: SourceLocation }) =>
  cmp(a.location.repo, b.location.repo) || cmp(a.location.file, b.location.file) || a.location.line - b.location.line || a.location.column - b.location.column;

/** Group call sites by event: what each event is sent with, from where and to where. */
export function buildInventory(
  config: Pick<AuditConfig, "repos">,
  extraction: Extraction,
  options: { generatedAt: string; warnings: string[] },
): CallInventory {
  const calls = [...extraction.calls].sort(byLocation);
  const events = new Map<string, InventoryEvent>();
  for (const call of calls) {
    const entry: InventoryCall = {
      location: call.location,
      callee: call.callee,
      via: call.via,
      ...(call.event.kind !== "literal" && { expression: call.event.expression }),
      properties: call.properties,
      propertiesOpen: call.propertiesOpen,
      destinations: call.destinations,
      isTest: call.isTest,
      ...(call.suppress && { suppress: call.suppress }),
    };
    for (const { name, kind } of namesOf(call)) {
      const key = `${kind}\0${name}`;
      let event = events.get(key);
      if (!event) events.set(key, (event = { name, kind, callSites: 0, destinations: [], properties: [], calls: [] }));
      event.callSites++;
      event.calls.push(entry);
    }
  }
  for (const event of events.values()) {
    event.destinations = [...new Set(event.calls.flatMap((c) => c.destinations))].sort(cmp);
    event.properties = [...new Set(event.calls.flatMap((c) => c.properties.map((p) => p.name)))].sort(cmp);
  }
  const sorted = [...events.values()].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || cmp(a.name, b.name));
  const named = (list: TrackingCall[]) => new Set(list.flatMap((c) => namesOf(c).filter((n) => n.kind !== "unresolved").map((n) => `${n.kind}\0${n.name}`))).size;
  return {
    generatedAt: options.generatedAt,
    summary: {
      callSites: calls.length,
      events: named(calls),
      unresolvedCallSites: calls.filter((c) => namesOf(c).some((n) => n.kind !== "exact")).length,
    },
    repos: config.repos.map((repo) => {
      const own = calls.filter((c) => c.location.repo === repo.name);
      const coverage = extraction.coverage?.find((c) => c.repo === repo.name);
      return { repo: repo.name, callSites: own.length, events: named(own), ...(coverage && { coverage }) };
    }),
    events: sorted,
    warnings: options.warnings,
  };
}

const CSV_COLUMNS = ["event", "event_kind", "expression", "repo", "file", "line", "column", "callee", "via", "destinations", "properties", "properties_open", "is_test"];

/**
 * One row per call site. `event` is the name, a template's pattern, or every name a conditional
 * can send (separated by " | "), and empty when unknown; `properties` lists names separated by
 * ";", each key a wrapper adds marked "(added by <wrapper>)".
 */
export function callsToCsv(calls: TrackingCall[]): string {
  const rows = [...calls].sort(byLocation).map((call) => [
    namesOf(call).filter((n) => n.kind !== "unresolved").map((n) => n.name).join(" | "),
    call.event.kind,
    call.event.kind === "literal" ? "" : call.event.expression,
    call.location.repo,
    call.location.file,
    call.location.line,
    call.location.column,
    call.callee,
    call.via.join(" > "),
    call.destinations.join(";"),
    call.properties.map((p) => (p.addedBy ? `${p.name} (added by ${p.addedBy})` : p.name)).join(";"),
    call.propertiesOpen,
    call.isTest,
  ]);
  return [CSV_COLUMNS, ...rows].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

function csvCell(value: string | number | boolean): string {
  if (typeof value !== "string") return String(value);
  // Spreadsheets run a cell starting with =, +, -, @ (or a tab or CR) as a formula; a leading ' keeps it text.
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

// ── CLI: engineer-your-data audit ─────────────────────────────────────────

export const AUDIT_HELP = `Usage:
  engineer-your-data audit [options]                  Check tracking calls in code against the plan and observed events
  engineer-your-data audit calls [--config <file>] [--format json|csv] [--out <file>]
                                                      List every tracking call: events, call sites, properties, destinations
  engineer-your-data audit init [--config <file>]     Write a commented starter config (never overwrites)

Options:
  --config <file>        Audit config (default: ./${DEFAULT_CONFIG_FILE})
  --format <format>      markdown, json or sarif (default: markdown, or taken from the --out extension);
                         json or csv for audit calls (default: json)
  --out <file>           Write to a file instead of stdout. Repeat to write several formats,
                         e.g. --out audit.sarif --out audit.md
  --fail-on <level>      Exit 1 when a finding is at least this severe: error, warning or never (default: error)
  --baseline <file>      A JSON report (--format json) of an earlier run: its findings are left out,
                         so only new ones are reported and can fail the run
  --sarif-root <dir>     The checkout GitHub code scanning resolves SARIF paths against
                         (default: the git repository around the working directory, else the working directory)
  --help                 Show this help

Exit codes: 0 passed, 1 findings at or above --fail-on (after rule settings, ignores, ignore comments
and the baseline), 2 the audit could not run (usage, config or input error).
`;

export type ReportFormat = "markdown" | "json" | "sarif";
export type InventoryFormat = "json" | "csv";
export type FailOn = "error" | "warning" | "never";

export type AuditArgs =
  | { command: "help" }
  | { command: "init"; config: string }
  | { command: "calls"; config: string; format: InventoryFormat; out: { file: string; format: InventoryFormat }[] }
  | {
      command: "run";
      config: string;
      /** Format of the report on stdout, used when there is no --out. */
      format: ReportFormat;
      out: { file: string; format: ReportFormat }[];
      failOn: FailOn;
      /** A JSON report whose findings are left out. */
      baseline?: string;
      /** Root for SARIF paths; default: the git checkout around the working directory. */
      sarifRoot?: string;
    };

const FORMATS: readonly ReportFormat[] = ["markdown", "json", "sarif"];
const INVENTORY_FORMATS: readonly InventoryFormat[] = ["json", "csv"];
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
        baseline: { type: "string" },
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
  // An empty value is usually an unset variable in a script; ignoring it would quietly change what runs.
  for (const [name, value] of Object.entries(values)) {
    if (value === "" || (Array.isArray(value) && value.includes(""))) throw usage(`--${name} needs a value`);
  }
  const config = values.config ?? DEFAULT_CONFIG_FILE;
  const given = (names: (keyof typeof values)[]) => names.filter((n) => values[n] !== undefined);

  const subcommand = positionals[0];
  if (subcommand === "init" || subcommand === "calls") {
    if (positionals.length > 1) throw usage(`Unexpected argument: ${positionals[1]}`);
  } else if (positionals.length) {
    throw usage(`Unknown subcommand or argument: ${positionals[0]}`);
  }

  if (subcommand === "init") {
    if (given(["format", "out", "fail-on", "baseline", "sarif-root"]).length) throw usage("audit init only takes --config");
    return { command: "init", config };
  }

  if (subcommand === "calls") {
    if (given(["fail-on", "baseline", "sarif-root"]).length) throw usage("audit calls only takes --config, --format and --out");
    const format = values.format;
    if (format !== undefined && !isOneOf(format, INVENTORY_FORMATS)) {
      throw usage(`--format must be one of ${INVENTORY_FORMATS.join(", ")} for audit calls (got '${format}')`);
    }
    const out = (values.out ?? []).map((file) => {
      const fileFormat = format ?? inventoryFormatFromExtension(file);
      if (!fileFormat) throw usage(`Can't tell the format of ${file} from its extension; pass --format or use .json or .csv`);
      return { file, format: fileFormat };
    });
    return { command: "calls", config, format: format ?? "json", out };
  }

  const format = values.format;
  if (format !== undefined && !isOneOf(format, FORMATS)) throw usage(`--format must be one of ${FORMATS.join(", ")} (got '${format}')`);
  const failOn = values["fail-on"] ?? "error";
  if (!isOneOf(failOn, FAIL_ON)) throw usage(`--fail-on must be one of ${FAIL_ON.join(", ")} (got '${failOn}')`);
  const out = (values.out ?? []).map((file) => {
    const fileFormat = format ?? formatFromExtension(file);
    if (!fileFormat) throw usage(`Can't tell the report format of ${file} from its extension; pass --format or use .md, .json or .sarif`);
    return { file, format: fileFormat };
  });
  return {
    command: "run",
    config,
    format: format ?? "markdown",
    out,
    failOn,
    ...(values.baseline && { baseline: values.baseline }),
    ...(values["sarif-root"] && { sarifRoot: values["sarif-root"] }),
  };
}

export interface CommandIO {
  /** Directory relative paths in arguments resolve against. */
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Whether stderr is a terminal. Progress lines are written only then, so logs and CI output stay clean. */
  stderrIsTTY?: boolean;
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
      if (await exists(configFile, args.config)) throw new UserError(`${args.config} already exists. Edit it, or remove it first to start over.`);
      // The starter scans the folder init ran in, wherever the config goes.
      const repoPath = path.relative(path.dirname(configFile), io.cwd).split(path.sep).join("/") || ".";
      await writeStarterConfig(configFile, repoPath);
      io.stderr(`Wrote ${args.config}. Point \`repos\` at your code, then run: engineer-your-data audit${args.config === DEFAULT_CONFIG_FILE ? "" : ` --config ${args.config}`}\n`);
      return 0;
    }
    if (!(await exists(configFile, args.config))) {
      throw new UserError(`No audit config at ${args.config}. Create one with: engineer-your-data audit init`);
    }
    const progress = io.stderrIsTTY ? (message: string) => io.stderr(`${message}\n`) : undefined;

    if (args.command === "calls") {
      const config = await loadConfig(configFile);
      const warnings: string[] = [];
      const extraction = await extractWithProgress(config, { ...DEFAULT_DEPS, ...deps }, warnings, progress);
      const inventory = buildInventory(config, extraction, { generatedAt: new Date().toISOString(), warnings });
      const text = (format: InventoryFormat) => (format === "csv" ? callsToCsv(extraction.calls) : `${JSON.stringify(inventory, null, 2)}\n`);
      if (!args.out.length) io.stdout(text(args.format));
      for (const { file, format } of args.out) await writeOut(io.cwd, file, text(format));
      const { summary } = inventory;
      io.stderr(
        `Tracking calls: ${count(summary.callSites, "call site")} of ${count(summary.events, "event")} in ${count(config.repos.length, "repo")}` +
          `${summary.unresolvedCallSites ? ` (${summary.unresolvedCallSites} without an exact name)` : ""}` +
          `${args.out.length ? `. Written to ${args.out.map((o) => o.file).join(", ")}` : ""}.\n`,
      );
      return 0;
    }

    // Read before the audit runs, so a bad baseline fails in a second, not after the scan.
    const baseline = args.baseline ? await loadBaseline(path.resolve(io.cwd, args.baseline)) : undefined;
    const { config, report } = await runTrackingAudit({ configFile, deps, ...(baseline && { baseline }), ...(progress && { progress }) });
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
    for (const { file, format } of args.out) await writeOut(io.cwd, file, text(format));

    const { findings } = report.summary;
    const failed = report.findings.some((f) => BLOCKING[args.failOn].includes(f.severity));
    io.stderr(
      `Tracking audit: ${count(findings.error, "error")}, ${count(findings.warning, "warning")}, ${findings.info} info, ` +
        `${count(report.summary.callSites, "call site")} scanned${leftOut(report.suppressed)}` +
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

/** Whether `file` exists; a parent that is a file means it doesn't. */
async function exists(file: string, label: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new UserError(`Cannot read ${label}: ${(err as Error).message}`);
  }
}

async function writeOut(cwd: string, file: string, content: string): Promise<void> {
  const target = path.resolve(cwd, file);
  try {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  } catch (err) {
    throw new UserError(`Cannot write ${file}: ${(err as Error).message}`);
  }
}

/** "; left out: 3 in the baseline, 1 by ignore comments", or nothing when nothing was. */
function leftOut(suppressed: AuditReport["suppressed"]): string {
  if (!suppressed) return "";
  const parts = (
    [
      [suppressed.byBaseline, "in the baseline"],
      [suppressed.byIgnore, "by the ignore list"],
      [suppressed.byComment, "by ignore comments"],
      [suppressed.byRuleConfig, "by rule settings"],
    ] as const
  ).flatMap(([n, why]) => (n > 0 ? [`${n} ${why}`] : []));
  return parts.length ? `; left out: ${parts.join(", ")}` : "";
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

function inventoryFormatFromExtension(file: string): InventoryFormat | undefined {
  const lower = file.toLowerCase();
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".json")) return "json";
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

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function ensureNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}
