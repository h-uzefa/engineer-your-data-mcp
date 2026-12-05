import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { UserError } from "../../engine/workspace.js";
import type { AuditConfig, CandidateWrapper, FindingRule, NamingStyle, RepoCoverage, SourceLocation, TrackingCall } from "../types.js";
import { analyzeFile, calledNames, objectKey, RULE_NAMES } from "./analyze.js";
import { buildCall, locationOf } from "./calls.js";
import { isInside, isTestPath, listPackageFiles, listRepoFiles, looksMinified, type SourceFile } from "./files.js";
import { ModuleResolver } from "./modules.js";
import { mentionsAnalyticsRequest, SINK_NAMES, SINK_TEXT, type Destination } from "./sdks.js";
import { Project, type FileMeta } from "./symbols.js";
import { position, StringPool, type CallRecord, type CandidateBinding, type CandidateCall, type FileSummary, type Suppression, type Target } from "./values.js";
import { normalizeCallee, Wrappers, type ArgPath, type EventPath, type Wrapper } from "./wrappers.js";

export interface DiscoveredWrapper {
  /** "Class.method", "object.method" or "function". */
  name: string;
  location: SourceLocation;
  event: EventPath;
  properties?: ArgPath;
  destinations: string[];
  via: string[];
  /** A per-event helper: the one event it sends, whose call sites are its callers. */
  sends?: string;
}

export interface ExtractDiagnostics {
  /** `files` match the repo's globs (call sites come from these); `analyzed` were parsed for symbols and wrappers. */
  repos: { name: string; files: number; analyzed: number; callSites: number }[];
  /** Files that failed to parse or read; they are skipped, never fatal. */
  failures: { repo: string; file: string; message: string }[];
  /** Files left out on purpose: too large, minified, symlinks leaving the repo. */
  skipped: { repo: string; file: string; reason: string }[];
  wrappers: DiscoveredWrapper[];
  /** Configured wrappers that matched no call site, and calls refused by the generic-name guard. */
  unresolvedWrappers: { callee: string; reason: string; location?: SourceLocation }[];
  /** Problems that may hide calls: unreadable configs, discovery stopped early, git failing, unknown rules in comments. */
  warnings: string[];
  /** For debugging the extractor: how many calls the generic-name guard refused beyond the samples. */
  notes: string[];
  timings: { listMs: number; indexMs: number; wrappersMs: number; callsMs: number; totalMs: number };
}

export interface ExtractResult {
  calls: TrackingCall[];
  diagnostics: ExtractDiagnostics;
  /** Per repo, in config order: what could and could not be read, so a thin result is never silent. */
  coverage: RepoCoverage[];
}

const FINDING_RULES = Object.keys(RULE_NAMES) as [FindingRule, ...FindingRule[]];
const NAMING_STYLES = [
  "snake_case",
  "SCREAMING_SNAKE_CASE",
  "camelCase",
  "PascalCase",
  "kebab-case",
  "Title Case",
  "Sentence case",
  "lower case",
] as const satisfies readonly NamingStyle[];
/** npm package names only: they are joined to the repo's node_modules path, so no `..` or separators beyond a scope. */
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/i;

const ConfigSchema = z.object({
  repos: z.array(
    z.object({
      name: z.string().min(1),
      path: z.string().min(1).refine((p) => path.isAbsolute(p), "must be an absolute path"),
      include: z.array(z.string().min(1)).optional(),
      exclude: z.array(z.string().min(1)).optional(),
      group: z.string().min(1).optional(),
      naming: z.enum([...NAMING_STYLES, "off"]).optional(),
    }),
  ),
  wrappers: z
    .array(
      z.object({
        callee: z.string().min(1),
        event: z.object({ arg: z.number().int().min(0), property: z.string().min(1).optional() }),
        properties: z.object({ arg: z.number().int().min(0), property: z.string().min(1).optional() }).optional(),
        destinations: z.array(z.string().min(1)).optional(),
        returnedBy: z.string().min(1).optional(),
        repos: z.array(z.string().min(1)).min(1).optional(),
      }),
    )
    .default([]),
  includeTests: z.boolean().default(false),
  rules: z.partialRecord(z.enum(FINDING_RULES), z.enum(["off", "error", "warning", "info"])).optional(),
  ignore: z
    .array(
      z.object({
        rule: z.enum(FINDING_RULES).optional(),
        event: z.string().min(1).optional(),
        property: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
        reason: z.string().optional(),
      }),
    )
    .optional(),
  planCoverage: z.enum(["full", "partial"]).optional(),
  resolvePackages: z.array(z.string().regex(PACKAGE_NAME, "must be an npm package name, e.g. @acme/analytics-events")).optional(),
});

type Config = z.infer<typeof ConfigSchema>;

const READ_BATCH = 64;
const MAX_REJECTION_SAMPLES = 50;
/** Candidate wrappers reported per repo, the most called first. */
const MAX_CANDIDATES = 10;
/** Import specifiers in source text, for grouping repos before they are parsed (a superset of what parsing finds). */
const IMPORT_SPECIFIER = /\bfrom\s*["']([^"'\n]+)["']|\b(?:import|require)\s*\(\s*["']([^"'\n]+)["']|\bimport\s*["']([^"'\n]+)["']/g;

/** One configured repo while it is extracted. */
interface Repo {
  name: string;
  root: string;
  all: SourceFile[];
  scanned: Set<string>;
  unsupported: Record<string, number>;
  stats: ExtractDiagnostics["repos"][number];
  /** Scanned files read for call sites (tests only with `includeTests`). */
  considered: number;
  /** Analytics packages imported by scanned files, with their destination. */
  analytics: Map<string, Destination>;
  candidates: Candidate[];
  /** Destinations of the wrappers and helpers defined in this repo. */
  wrapperDestinations: Set<string>;
  wrappers: number;
}

/** A tracking-looking call (see `CandidateCall`), located: what {@link candidateWrappers} groups. */
export interface Candidate {
  location: SourceLocation;
  callee: string;
  arg: number;
  key?: string;
  receiver: boolean;
  second: boolean;
  /** The factory a one-word callee is the result of: such calls are grouped by it, and it is suggested as `returnedBy`. */
  factory?: string;
}

/**
 * Find every tracking call in the configured repos: direct SDK calls,
 * calls through discovered or configured wrappers, with event names
 * resolved through constants where possible.
 *
 * Reads files as text only; never executes or imports repo code.
 */
export async function extractCalls(config: AuditConfig): Promise<TrackingCall[]> {
  return (await extractCallsWithDiagnostics(config)).calls;
}

/** {@link extractCalls}, plus what was skipped, which wrappers were found, timings and per-repo coverage. */
export async function extractCallsWithDiagnostics(config: AuditConfig): Promise<ExtractResult> {
  const parsed = ConfigSchema.safeParse(config);
  if (!parsed.success)
    throw new UserError(`Invalid audit config: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  const cfg = parsed.data;
  const names = new Set<string>();
  for (const repo of cfg.repos) {
    if (names.has(repo.name)) throw new UserError(`Invalid audit config: repo name "${repo.name}" is used twice`);
    names.add(repo.name);
  }
  cfg.wrappers.forEach((w, i) => {
    const unknown = (w.repos ?? []).filter((r) => !names.has(r));
    if (unknown.length)
      throw new UserError(
        `Invalid audit config: wrappers.${i}.repos: ${unknown.map((r) => `"${r}"`).join(", ")} ${unknown.length === 1 ? "is not a configured repo" : "are not configured repos"} (repos: ${[...names].map((r) => `"${r}"`).join(", ")})`,
      );
  });

  const started = performance.now();
  const diagnostics: ExtractDiagnostics = {
    repos: [],
    failures: [],
    skipped: [],
    wrappers: [],
    unresolvedWrappers: [],
    warnings: [],
    notes: [],
    timings: { listMs: 0, indexMs: 0, wrappersMs: 0, callsMs: 0, totalMs: 0 },
  };

  // A file must belong to one repo: overlapping paths would report each of its calls once per repo.
  const reals: { name: string; real: string }[] = [];
  for (const repo of cfg.repos) {
    const info = await stat(repo.path).catch((err: Error) => {
      throw new UserError(`Repo "${repo.name}": cannot read ${repo.path} (${err.message})`);
    });
    if (!info.isDirectory()) throw new UserError(`Repo "${repo.name}": ${repo.path} is not a directory`);
    const real = await realpath(repo.path);
    const other = reals.find((r) => isInside(r.real, real) || isInside(real, r.real));
    if (other) throw new UserError(`Invalid audit config: repos "${other.name}" and "${repo.name}" overlap (${repo.path})`);
    reals.push({ name: repo.name, real });
  }

  // 1. Files of every repo, and the packages whose source may be read for constants.
  const repos: Repo[] = [];
  const known = new Map<string, FileMeta>();
  const packageJsons: string[] = [];
  const tsconfigs: string[] = [];
  const installed: { root: string; manifest: string }[] = [];
  for (const repo of cfg.repos) {
    const root = path.resolve(repo.path);
    const files = await listRepoFiles(root, repo.include, repo.exclude);
    for (const s of files.skipped) diagnostics.skipped.push({ repo: repo.name, ...s });
    diagnostics.warnings.push(...files.warnings);
    for (const f of files.all.values()) known.set(f.abs, { repo: repo.name, rel: f.rel, abs: f.abs, isTest: isTestPath(f.rel) });
    packageJsons.push(...files.packageJsons);
    tsconfigs.push(...files.tsconfigs);
    for (const name of cfg.resolvePackages ?? []) {
      const manifest = await installedPackage(root, repo.name, name, known, diagnostics);
      if (manifest) installed.push({ root, manifest });
    }
    const stats = { name: repo.name, files: files.scanned.length, analyzed: 0, callSites: 0 };
    diagnostics.repos.push(stats);
    repos.push({
      name: repo.name,
      root,
      all: [...files.all.values()],
      scanned: new Set(files.scanned.map((f) => f.abs)),
      unsupported: files.unsupported,
      stats,
      considered: 0,
      analytics: new Map(),
      candidates: [],
      wrapperDestinations: new Set(),
      wrappers: 0,
    });
  }
  const resolver = await ModuleResolver.create({ roots: repos.map((r) => r.root), files: known.keys(), packageJsons, tsconfigs, installed });
  diagnostics.warnings.push(...resolver.warnings);
  // Repos that import from one another are analysed together (a shared SDK repo's wrappers are what the apps call);
  // the others one group at a time, so memory follows the largest group rather than the whole config.
  const groups = repos.length > 1 ? await connectedRepos(repos, resolver, known, cfg.includeTests) : [repos];
  for (const g of groups) if (g.length > 1) diagnostics.notes.push(`repos analysed together, since they import from one another: ${g.map((r) => r.name).join(", ")}`);
  diagnostics.timings.listMs = Math.round(performance.now() - started);

  const calls: TrackingCall[] = [];
  const configHits = new Map(cfg.wrappers.map((_, i) => [i, 0]));
  let rejectedTotal = 0;
  const recognised = new Set<string>();
  for (const group of groups) {
    const out = await extractGroup(group, cfg, resolver, known, diagnostics);
    // Imports of one group are not looked up from another: keep memory to the group at hand.
    resolver.clearCache();
    calls.push(...out.calls);
    for (const [i, hits] of out.configHits) configHits.set(i, (configHits.get(i) ?? 0) + hits);
    for (const r of out.rejected) {
      if (rejectedTotal++ < MAX_REJECTION_SAMPLES) {
        diagnostics.unresolvedWrappers.push({
          callee: r.callee,
          reason: "name matches a wrapper, but the call has no tracking evidence (receiver, import or event-like argument)",
          location: r.location,
        });
      }
    }
    for (const loc of out.leftOut) recognised.add(locationKey(loc));
  }

  calls.sort(
    (a, b) =>
      cmp(a.location.repo, b.location.repo) || cmp(a.location.file, b.location.file) || a.location.line - b.location.line || a.location.column - b.location.column,
  );
  diagnostics.wrappers.sort((a, b) => cmp(a.location.repo, b.location.repo) || cmp(a.location.file, b.location.file) || a.location.line - b.location.line);
  // A callee declared more than once (once per repo, say) is told apart by its entry.
  const unmatched = [...configHits]
    .filter(([, hits]) => !hits)
    .map(([i]) => {
      const { callee } = cfg.wrappers[i]!;
      const twice = cfg.wrappers.filter((w) => w.callee === callee).length > 1;
      return { callee, reason: `configured wrapper matched no call site${twice ? ` (wrappers.${i})` : ""}` };
    });
  diagnostics.unresolvedWrappers.unshift(...unmatched);
  if (rejectedTotal > MAX_REJECTION_SAMPLES) diagnostics.notes.push(`${rejectedTotal - MAX_REJECTION_SAMPLES} more calls refused by the generic-name guard`);

  for (const c of calls) recognised.add(locationKey(c.location));
  const coverage = repos.map((repo) => coverageOf(repo, calls, diagnostics, recognised));
  diagnostics.timings.totalMs = Math.round(performance.now() - started);
  return { calls, diagnostics, coverage };
}

interface GroupResult {
  calls: TrackingCall[];
  /** Calls each declared wrapper matched, by its index in `wrappers`. */
  configHits: Map<number, number>;
  rejected: { callee: string; location: SourceLocation }[];
  /**
   * Calls recognised and then left out on purpose (a declared one-word callee bound elsewhere, a helper's own call
   * whose callers are reported instead): not candidate wrappers.
   */
  leftOut: SourceLocation[];
}

/** Index, discover wrappers and read call sites for repos that import from one another; nothing is kept but the results. */
async function extractGroup(
  group: Repo[],
  cfg: Config,
  resolver: ModuleResolver,
  known: Map<string, FileMeta>,
  diagnostics: ExtractDiagnostics,
): Promise<GroupResult> {
  const groupStarted = performance.now();
  const pool = new StringPool();
  const project = new Project(resolver, known, pool);

  // 2. Index pass: symbols, exports and wrapper candidates. Every file of a repo counts here, not just
  //    those matching its globs: a wrapper or constant outside them is still what the scanned files call.
  const indexed: FileSummary[] = [];
  const configured = cfg.wrappers.map((w) => normalizeCallee(w.callee));
  const configuredNames = new Set(configured.map((c) => c.split(".").pop()!));
  const declared = (callee: string) => configured.some((c) => callee === c || callee.endsWith(`.${c}`));
  // Calls inside functions are kept only when they can reach a sink (an SDK method or function, or a declared
  // wrapper); a file whose other calls turn out to name a wrapper is read again in full below.
  const keepFlow = (rec: CallRecord) =>
    rec.target.k === "sdk" ||
    rec.target.k === "http" ||
    calledNames(rec.target).some((n) => SINK_NAMES.has(n) || configuredNames.has(n)) ||
    declared(rec.callee);
  // Candidates are kept once every file is indexed: whether their callee only passes messages on is read where it is defined.
  const noted: { repo: Repo; file: FileSummary; call: CandidateCall }[] = [];
  for (const repo of group) {
    const metas = repo.all.map((f) => known.get(f.abs)!).filter((m) => cfg.includeTests || !m.isTest);
    await forEachText(metas, diagnostics, (meta, text) => {
      const scanned = repo.scanned.has(meta.abs);
      if (looksMinified(text)) {
        diagnostics.skipped.push({ repo: meta.repo, file: meta.rel, reason: "minified" });
        project.markFailed(meta.abs);
        return;
      }
      if (scanned) repo.considered++;
      const result = analyzeFile(meta, text, { mode: "index", candidates: scanned, declared, keepFlow });
      if (!result.ok) {
        diagnostics.failures.push({ repo: meta.repo, file: meta.rel, message: result.error });
        project.markFailed(meta.abs);
        return;
      }
      const summary = result.summary;
      const candidates = summary.candidates;
      indexed.push(project.keep(summary));
      repo.stats.analyzed++;
      if (!scanned) return;
      for (const [name, dest] of summary.analytics) repo.analytics.set(name, dest);
      for (const c of candidates) noted.push({ repo, file: summary, call: pool.detach(c) });
    });
  }
  for (const { repo, file, call: c } of noted) {
    if (c.bound && messenger(project, file, c.bound)) continue;
    repo.candidates.push({
      location: { repo: repo.name, file: file.rel, ...position(file.lineStarts, c.at) },
      callee: c.callee,
      arg: c.arg,
      ...(c.key !== undefined && { key: c.key }),
      receiver: c.receiver,
      second: c.second,
      ...(c.factory !== undefined && { factory: c.factory }),
    });
  }
  const indexDone = performance.now();
  diagnostics.timings.indexMs += Math.round(indexDone - groupStarted);

  // 3. Wrappers, to a fixed point across the group's repos. Each time discovery finds wrappers that files left out
  //    calls to (by name, or through an import of the module defining them), those files are read again in full and
  //    discovery runs again, until no more files are needed.
  const wrappers = new Wrappers(project, cfg.wrappers);
  let fixedPoint = true;
  for (;;) {
    fixedPoint = wrappers.discover(indexed) && fixedPoint;
    const names = wrappers.names();
    const wrapperFiles = new Set(wrappers.all.map((w) => w.file.abs));
    const reread = indexed.filter(
      (s) => s.deferred && ([...s.deferred.names].some((n) => names.has(n)) || (s.deferred.bound && importsFromWrapperFile(project, s, wrapperFiles))),
    );
    if (!reread.length) break;
    const byAbs = new Map(reread.map((s) => [s.abs, s]));
    await forEachText(
      reread.map((s) => known.get(s.abs)!),
      diagnostics,
      (meta, text) => {
        const result = analyzeFile(meta, text, { mode: "index", declared });
        if (result.ok) project.refreshFlows(byAbs.get(meta.abs)!, result.summary);
        else diagnostics.failures.push({ repo: meta.repo, file: meta.rel, message: result.error });
      },
    );
    // A file that could not be read again keeps the calls it had; it isn't retried.
    for (const s of reread) s.deferred = undefined;
  }
  if (!fixedPoint) diagnostics.warnings.push("wrapper discovery stopped before reaching a fixed point; some wrappers may be missing");
  project.discoveryDone();
  const byRepo = new Map(group.map((r) => [r.name, r]));
  for (const w of wrappers.all) {
    diagnostics.wrappers.push({
      name: w.display,
      location: locationOf(w.file, w.fnId),
      event: w.event,
      properties: w.properties,
      destinations: [...w.destinations].sort(),
      via: w.via,
      ...(w.fixed && { sends: w.fixed.name }),
    });
    const repo = byRepo.get(w.file.repo);
    if (!repo) continue;
    repo.wrappers++;
    for (const d of w.destinations) repo.wrapperDestinations.add(d);
  }
  const wrappersDone = performance.now();
  diagnostics.timings.wrappersMs += Math.round(wrappersDone - indexDone);

  // 4. Call pass: re-parse only files that can contain a matching call.
  const wrapperNames = wrappers.names();
  const callNames = new Set([...wrapperNames, ...SINK_NAMES]);
  // Not `\b`: names like `$track` start with a non-word character.
  const namesRe = wrapperNames.size ? new RegExp(`(?<![\\w$])(?:${[...wrapperNames].map(escapeRe).join("|")})(?![\\w$])`) : undefined;
  const mentions = (text: string) => SINK_TEXT.test(text) || !!namesRe?.test(text) || mentionsAnalyticsRequest(text);
  const wrapperFiles = new Set(wrappers.all.map((w) => w.file.abs));
  const importCache = new Map<string, boolean>();
  const importsWrapper = (file: FileSummary, source: string, imported: string): boolean => {
    const key = `${path.dirname(file.abs)}\0${source}\0${imported}`;
    let hit = importCache.get(key);
    if (hit === undefined) {
      const r = project.importBinding(file, source, imported);
      hit = !!r && "file" in r && r.val.k === "fn" && wrapperFiles.has(r.file.abs);
      importCache.set(key, hit);
    }
    return hit;
  };
  // The calls in a per-event helper's body that send its event: reported only when nothing calls the helper.
  const helperSends = new Map<string, Map<number, string>>();
  for (const w of wrappers.all) {
    if (!w.fixed) continue;
    let sends = helperSends.get(w.file.abs);
    if (!sends) helperSends.set(w.file.abs, (sends = new Map()));
    for (const at of w.sends ?? []) sends.set(at, helperKey(w));
  }
  const calledHelpers = new Set<string>();
  const found: { call: TrackingCall; doubtful?: string; helper?: string }[] = [];
  const byAbs = new Map(indexed.map((s) => [s.abs, s]));
  const scanned = new Set(group.flatMap((r) => [...r.scanned]));
  await forEachText(
    indexed.filter((s) => scanned.has(s.abs)).map((s) => known.get(s.abs)!),
    diagnostics,
    (meta, text) => {
      const summary = byAbs.get(meta.abs)!;
      const aliased = [...summary.top.values()].some((b) => b.k === "import" && importsWrapper(summary, b.source, b.imported));
      if (!aliased && !mentions(text)) return;
      const want = (t: Target, name: string): boolean =>
        t.k === "sdk" ||
        t.k === "http" ||
        callNames.has(name) ||
        (t.k === "ident" && t.bind.k === "import" && importsWrapper(summary, t.bind.source, t.bind.imported));
      const result = analyzeFile(meta, text, { mode: "calls", want, handlers: mentions });
      if (!result.ok) {
        diagnostics.failures.push({ repo: meta.repo, file: meta.rel, message: result.error });
        return;
      }
      for (const rec of result.summary.calls) {
        const spec = wrappers.match(summary, rec, true);
        const call = spec && buildCall(project, wrappers, summary, text, rec, spec);
        if (!call) continue;
        applySuppression(call, result.summary.suppressions, diagnostics);
        if (spec.wrapper?.fixed) calledHelpers.add(helperKey(spec.wrapper));
        found.push({ call: pool.detach(call), doubtful: spec.doubtful, helper: helperSends.get(meta.abs)?.get(rec.at) });
      }
    },
  );
  // Declared one-word callees bound to a readable function that sends nothing count only when that name is never a
  // factory's tracking function elsewhere; otherwise the declaration means those, and `returnedBy` says so exactly.
  const calls: TrackingCall[] = [];
  const leftOut: SourceLocation[] = [];
  const dropped = new Map<string, number>();
  for (const f of found) {
    if (f.helper !== undefined && calledHelpers.has(f.helper)) {
      leftOut.push(f.call.location);
      continue;
    }
    if (f.doubtful !== undefined && wrappers.factoryBound.has(f.doubtful)) {
      dropped.set(f.doubtful, (dropped.get(f.doubtful) ?? 0) + 1);
      leftOut.push(f.call.location);
      continue;
    }
    calls.push(f.call);
    group.find((r) => r.name === f.call.location.repo)!.stats.callSites++;
  }
  for (const [callee, n] of dropped)
    diagnostics.notes.push(
      `${n} call${n === 1 ? "" : "s"} of declared \`${callee}\` left out: bound to a function that sends nothing, while \`${callee}\` elsewhere is a factory's tracking function (set \`returnedBy\` to choose)`,
    );
  for (const f of project.failures) diagnostics.failures.push({ repo: f.meta.repo, file: f.meta.rel, message: f.message });
  diagnostics.timings.callsMs += Math.round(performance.now() - wrappersDone);
  return {
    calls,
    configHits: wrappers.configHits,
    rejected: wrappers.rejected.map((r) => ({ callee: r.rec.callee, location: locationOf(r.file, r.rec.at) })),
    leftOut,
  };
}

/**
 * Whether a file whose left-out calls are bound through imports may call a wrapper: it imports a module defining one,
 * or an import those calls use leads to one through a barrel's re-exports, under whatever name it is imported or
 * re-exported (`export { track as send } from`, `export { default as track } from`, `import * as A` and `A.send()`).
 */
function importsFromWrapperFile(project: Project, s: FileSummary, wrapperFiles: Set<string>): boolean {
  for (const b of s.top.values()) if (b.k === "import" && wrapperFiles.has(project.module(s, b.source)?.abs ?? "")) return true;
  const inWrapperFile = (r: ReturnType<Project["importBinding"]>) => !!r && "file" in r && wrapperFiles.has(r.file.abs);
  for (const via of s.deferred?.imports ?? []) {
    const [source, imported, method] = via.split("\0") as [string, string, string | undefined];
    if (imported !== "*") {
      if (inWrapperFile(project.importBinding(s, source, imported))) return true;
    } else if (method !== undefined) {
      const ns = project.module(s, source);
      if (ns && inWrapperFile(project.exportValue(ns, method, new Set(), 0))) return true;
    }
  }
  return false;
}

/**
 * Whether a candidate's callee is a function that only passes messages on (`FileSummary.messengers`): one of this
 * file's, an imported function, or a method of an imported object or class instance (`previewStore.sendEvent`).
 */
function messenger(project: Project, file: FileSummary, bound: CandidateBinding): boolean {
  if ("key" in bound) return file.messengers.has(bound.key);
  const r = project.importBinding(file, bound.source, bound.imported);
  if (!r) return false;
  const fnKey = (x: ReturnType<Project["deref"]>) => (x && "file" in x && x.val.k === "fn" ? x.file.messengers.has(`#${x.val.id}`) : false);
  if (bound.method === undefined) return fnKey(r);
  if ("ns" in r) return fnKey(project.exportValue(r.ns, bound.method, new Set(), 0));
  const d = project.deref(r.file, r.val);
  if (!d || !("file" in d)) return false;
  if (d.val.k === "obj") {
    const m = objectKey(d.val, bound.method);
    return !!m && fnKey(project.deref(d.file, m));
  }
  if (d.val.k !== "new") return false;
  const cls = project.binding(d.file, d.val.cls, 0);
  return !!cls && "file" in cls && cls.val.k === "new" && cls.file.messengers.has(`${cls.val.cls}.${bound.method}`);
}

function helperKey(w: Wrapper): string {
  return `${w.file.abs}#${w.fnId}`;
}

/**
 * A `tracking-audit-ignore` comment on the call's line, or standing alone on the line above, sets `suppress`.
 * Names in it that are not rules are reported; a comment naming no rule at all silences nothing.
 */
function applySuppression(call: TrackingCall, suppressions: Map<number, Suppression>, diagnostics: ExtractDiagnostics): void {
  const { line } = call.location;
  const above = suppressions.get(line - 1);
  const s = suppressions.get(line) ?? (above?.ownLine ? above : undefined);
  if (!s) return;
  const where = `${call.location.repo}/${call.location.file}:${s === above ? line - 1 : line}`;
  if (s.unknown.length) {
    const message = `${where}: tracking-audit-ignore names ${s.unknown.map((n) => `\`${n}\``).join(", ")}, which ${s.unknown.length === 1 ? "is not a rule" : "are not rules"}${s.rules.length ? "" : "; the comment silences nothing"}`;
    if (!diagnostics.warnings.includes(message)) diagnostics.warnings.push(message);
  }
  if (s.rules.length) call.suppress = s.rules.includes("*") ? ["*"] : [...new Set(s.rules)];
}

/**
 * Repos grouped by imports between them, found from the specifiers in their source text before anything is parsed:
 * a file in one repo importing a file of another puts both in one group. Text matching is a superset of what parsing
 * finds (commented-out imports count too), so a group is never split where the analysis would cross repos.
 */
async function connectedRepos(repos: Repo[], resolver: ModuleResolver, known: Map<string, FileMeta>, includeTests: boolean): Promise<Repo[][]> {
  const parent = new Map(repos.map((r) => [r.name, r.name]));
  const find = (name: string): string => {
    let root = name;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(name, root);
    return root;
  };
  for (const repo of repos) {
    const metas = repo.all.map((f) => known.get(f.abs)!).filter((m) => includeTests || !m.isTest);
    for (let i = 0; i < metas.length; i += READ_BATCH) {
      const batch = metas.slice(i, i + READ_BATCH);
      // A file that can't be read here is reported by the index pass, which reads it again.
      const texts = await Promise.all(batch.map((m) => readFile(m.abs, "utf8").catch(() => "")));
      texts.forEach((text, j) => {
        const meta = batch[j]!;
        for (const m of text.matchAll(IMPORT_SPECIFIER)) {
          const spec = m[1] ?? m[2] ?? m[3]!;
          // `./x` stays in its folder, so in its repo.
          if (spec.startsWith("./")) continue;
          const target = resolver.resolveAcross(meta.abs, spec);
          const other = target && known.get(target)?.repo;
          if (other && other !== repo.name) parent.set(find(other), find(repo.name));
        }
      });
    }
  }
  const groups = new Map<string, Repo[]>();
  for (const repo of repos) {
    const root = find(repo.name);
    const list = groups.get(root);
    if (list) list.push(repo);
    else groups.set(root, [repo]);
  }
  return [...groups.values()];
}

/**
 * An installed package listed in `resolvePackages`: its files become known (read for constants on demand, never
 * scanned for calls, never executed) and its package.json is returned for the resolver. Missing packages and
 * symlinks leading out of the repo are warned about.
 */
async function installedPackage(root: string, repo: string, name: string, known: Map<string, FileMeta>, diagnostics: ExtractDiagnostics): Promise<string | undefined> {
  const dir = path.join(root, "node_modules", ...name.split("/"));
  const manifest = path.join(dir, "package.json");
  const real = await realpath(manifest).catch(() => undefined);
  if (!real) {
    diagnostics.warnings.push(`Repo "${repo}": resolvePackages lists ${name}, which is not installed under its node_modules`);
    return undefined;
  }
  if (!isInside(await realpath(root), real)) {
    diagnostics.warnings.push(`Repo "${repo}": ${name} under node_modules links outside the repo, so it was not read`);
    return undefined;
  }
  const { files, truncated, unreadable } = await listPackageFiles(root, dir);
  if (truncated) diagnostics.warnings.push(`Repo "${repo}": ${name} has more source files than are read; constants in the rest won't resolve`);
  if (unreadable.length) diagnostics.warnings.push(`Repo "${repo}": folders of ${name} could not be read: ${unreadable.join("; ")}`);
  for (const f of files) if (!known.has(f.abs)) known.set(f.abs, { repo, rel: f.rel, abs: f.abs, isTest: false });
  return manifest;
}

function coverageOf(repo: Repo, calls: TrackingCall[], diagnostics: ExtractDiagnostics, recognised: Set<string>): RepoCoverage {
  const own = calls.filter((c) => c.location.repo === repo.name);
  const sent = new Set([...own.flatMap((c) => c.destinations), ...repo.wrapperDestinations]);
  const silent = [...repo.analytics].filter(([, dest]) => !sent.has(dest)).map(([name]) => name);
  return {
    repo: repo.name,
    filesScanned: repo.considered,
    unsupportedFiles: Object.fromEntries(Object.entries(repo.unsupported).sort(([a], [b]) => cmp(a, b))),
    parseFailures: diagnostics.failures.filter((f) => f.repo === repo.name).length,
    callSites: own.length,
    wrappersDiscovered: repo.wrappers,
    silentAnalyticsImports: silent.sort(),
    candidateWrappers: candidateWrappers(repo.candidates.filter((c) => !recognised.has(locationKey(c.location)))),
  };
}

/**
 * Unrecognised tracking-looking calls grouped by callee (its last two segments, so `this.analytics.logEvent` and
 * `analytics.logEvent` are one; a one-word callee also by the factory it came from), the most called first, each with
 * a wrapper entry that would match them all, in their repos.
 */
export function candidateWrappers(list: readonly Candidate[]): CandidateWrapper[] {
  const groups = new Map<string, Candidate[]>();
  for (const c of list) {
    const key = c.callee.split(".").slice(-2).join(".");
    const id = !key.includes(".") && c.factory !== undefined ? `${key}\0${c.factory}` : key;
    const g = groups.get(id);
    if (g) g.push(c);
    else groups.set(id, [c]);
  }
  const out: (CandidateWrapper & { order: string })[] = [];
  for (const [id, members] of groups) {
    const key = id.split("\0")[0]!;
    // The form most calls use: the name in an argument, or under a key of an object argument.
    const forms = new Map<string, { arg: number; key?: string; n: number; second: number }>();
    for (const c of members) {
      const formId = `${c.arg}\0${c.key ?? ""}`;
      const f = forms.get(formId) ?? { arg: c.arg, key: c.key, n: 0, second: 0 };
      f.n++;
      if (c.second) f.second++;
      forms.set(formId, f);
    }
    const form = [...forms.values()].sort((a, b) => b.n - a.n || a.arg - b.arg)[0]!;
    const callees = new Map<string, number>();
    for (const c of members) callees.set(c.callee, (callees.get(c.callee) ?? 0) + 1);
    const callee = [...callees].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0]![0];
    const first = [...members].sort(
      (a, b) => cmp(a.location.file, b.location.file) || a.location.line - b.location.line || a.location.column - b.location.column,
    )[0]!;
    const n = members.length;
    const where = form.key !== undefined ? `in property \`${form.key}\`` : form.arg === 0 ? "as the first argument" : `as argument ${form.arg + 1}`;
    const receiver = members.some((c) => c.receiver) ? " to a receiver named like analytics code" : "";
    const suggested = commonSuffix([...callees.keys()], key);
    // A one-word callee (`track`) is too common to declare alone: pinned to the factory its calls got it from.
    const factory = suggested.includes(".") ? undefined : members[0]!.factory;
    out.push({
      callee,
      callSites: n,
      example: first.location,
      reason: `${n} call${n === 1 ? " passes" : "s pass"} an event-like name ${where}${receiver}`,
      suggestedWrapper: {
        callee: suggested,
        event: form.key !== undefined ? { arg: form.arg, property: form.key } : { arg: form.arg },
        ...(form.key === undefined && form.second > 0 && { properties: { arg: form.arg + 1 } }),
        ...(factory !== undefined && { returnedBy: factory }),
        repos: [...new Set(members.map((c) => c.location.repo))].sort(),
      },
      order: id,
    });
  }
  return out
    .sort((a, b) => b.callSites - a.callSites || cmp(a.order, b.order))
    .slice(0, MAX_CANDIDATES)
    .map(({ order: _order, ...c }) => c);
}

/** The longest dot-suffix every callee shares, at least `min` (their last two segments). */
function commonSuffix(callees: string[], min: string): string {
  const split = callees.map((c) => c.split("."));
  const shortest = Math.min(...split.map((s) => s.length));
  let n = min.split(".").length;
  while (n < shortest && split.every((s) => s.at(-n - 1) === split[0]!.at(-n - 1))) n++;
  return split[0]!.slice(-n).join(".");
}

function locationKey(loc: SourceLocation): string {
  return `${loc.repo}\0${loc.file}\0${loc.line}\0${loc.column}`;
}

/** Read files in small concurrent batches, handing each to `fn` in order. Read errors are recorded, not thrown. */
async function forEachText(metas: FileMeta[], diagnostics: ExtractDiagnostics, fn: (meta: FileMeta, text: string) => void): Promise<void> {
  for (let i = 0; i < metas.length; i += READ_BATCH) {
    const batch = metas.slice(i, i + READ_BATCH);
    const texts = await Promise.all(batch.map((m) => readFile(m.abs, "utf8").catch((err: Error) => err)));
    texts.forEach((text, j) => {
      const meta = batch[j]!;
      if (text instanceof Error) diagnostics.failures.push({ repo: meta.repo, file: meta.rel, message: `unreadable: ${text.message}` });
      else fn(meta, text);
    });
  }
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
