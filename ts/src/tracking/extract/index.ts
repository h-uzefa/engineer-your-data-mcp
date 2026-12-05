import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { UserError } from "../../engine/workspace.js";
import type { AuditConfig, SourceLocation, TrackingCall } from "../types.js";
import { analyzeFile } from "./analyze.js";
import { buildCall, locationOf } from "./calls.js";
import { isInside, isTestPath, listRepoFiles, looksMinified, type SourceFile } from "./files.js";
import { ModuleResolver } from "./modules.js";
import { SINK_NAMES } from "./sdks.js";
import { Project, type FileMeta } from "./symbols.js";
import type { FileSummary, Target } from "./values.js";
import { Wrappers, type ArgPath, type EventPath } from "./wrappers.js";

export interface DiscoveredWrapper {
  /** "Class.method", "object.method" or "function". */
  name: string;
  location: SourceLocation;
  event: EventPath;
  properties?: ArgPath;
  destinations: string[];
  via: string[];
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
  /** Problems that may hide calls: unreadable configs, discovery stopped early. */
  warnings: string[];
  /** For debugging the extractor: how many calls the generic-name guard refused beyond the samples. */
  notes: string[];
  timings: { listMs: number; indexMs: number; wrappersMs: number; callsMs: number; totalMs: number };
}

export interface ExtractResult {
  calls: TrackingCall[];
  diagnostics: ExtractDiagnostics;
}

const ConfigSchema = z.object({
  repos: z.array(
    z.object({
      name: z.string().min(1),
      path: z.string().min(1).refine((p) => path.isAbsolute(p), "must be an absolute path"),
      include: z.array(z.string().min(1)).optional(),
      exclude: z.array(z.string().min(1)).optional(),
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
      }),
    )
    .default([]),
  includeTests: z.boolean().default(false),
});

const READ_BATCH = 64;
const MAX_REJECTION_SAMPLES = 50;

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

/** {@link extractCalls}, plus what was skipped, which wrappers were found, and timings. */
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

  // 1. Files of every repo. Wrappers in one repo (a shared SDK) are called from others, so all are analysed together.
  const repos: { name: string; root: string; all: SourceFile[]; scanned: Set<string> }[] = [];
  const known = new Map<string, FileMeta>();
  const packageJsons: string[] = [];
  const tsconfigs: string[] = [];
  for (const repo of cfg.repos) {
    const root = path.resolve(repo.path);
    const files = await listRepoFiles(root, repo.include, repo.exclude);
    for (const s of files.skipped) diagnostics.skipped.push({ repo: repo.name, ...s });
    for (const f of files.all.values()) known.set(f.abs, { repo: repo.name, rel: f.rel, abs: f.abs, isTest: isTestPath(f.rel) });
    packageJsons.push(...files.packageJsons);
    tsconfigs.push(...files.tsconfigs);
    repos.push({ name: repo.name, root, all: [...files.all.values()], scanned: new Set(files.scanned.map((f) => f.abs)) });
  }
  const resolver = await ModuleResolver.create({ roots: repos.map((r) => r.root), files: known.keys(), packageJsons, tsconfigs });
  diagnostics.warnings.push(...resolver.warnings);
  const project = new Project(resolver, known);
  const listed = performance.now();
  diagnostics.timings.listMs = Math.round(listed - started);

  // 2. Index pass: symbols, exports and wrapper candidates. Every file of a repo counts here, not just
  //    those matching its globs: a wrapper or constant outside them is still what the scanned files call.
  const indexed: FileSummary[] = [];
  const perRepo = new Map<string, { name: string; files: number; analyzed: number; callSites: number }>();
  for (const repo of repos) {
    const stats = { name: repo.name, files: repo.scanned.size, analyzed: 0, callSites: 0 };
    perRepo.set(repo.name, stats);
    diagnostics.repos.push(stats);
    const metas = repo.all.map((f) => known.get(f.abs)!).filter((m) => cfg.includeTests || !m.isTest);
    await forEachText(metas, diagnostics, (meta, text) => {
      if (looksMinified(text)) {
        diagnostics.skipped.push({ repo: meta.repo, file: meta.rel, reason: "minified" });
        project.markFailed(meta.abs);
        return;
      }
      const result = analyzeFile(meta, text, { mode: "index" });
      if (!result.ok) {
        diagnostics.failures.push({ repo: meta.repo, file: meta.rel, message: result.error });
        project.markFailed(meta.abs);
        return;
      }
      project.summaries.set(meta.abs, result.summary);
      indexed.push(result.summary);
      stats.analyzed++;
    });
  }
  const indexDone = performance.now();
  diagnostics.timings.indexMs = Math.round(indexDone - listed);

  // 3. Wrappers, to a fixed point across all repos.
  const wrappers = new Wrappers(project, cfg.wrappers);
  if (!wrappers.discover(indexed)) diagnostics.warnings.push("wrapper discovery stopped before reaching a fixed point; some wrappers may be missing");
  const wrappersDone = performance.now();
  diagnostics.timings.wrappersMs = Math.round(wrappersDone - indexDone);

  // 4. Call pass: re-parse only files that can contain a matching call.
  const callNames = new Set([...wrappers.names(), ...SINK_NAMES]);
  // Not `\b`: names like `$track` start with a non-word character.
  const nameRe = new RegExp(`(?<![\\w$])(?:${[...callNames].map(escapeRe).join("|")})(?![\\w$])`);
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
  const calls: TrackingCall[] = [];
  const doubtful: { call: TrackingCall; callee: string }[] = [];
  const byAbs = new Map(indexed.map((s) => [s.abs, s]));
  const scanned = new Set(repos.flatMap((r) => [...r.scanned]));
  await forEachText(
    indexed.filter((s) => scanned.has(s.abs)).map((s) => known.get(s.abs)!),
    diagnostics,
    (meta, text) => {
      const summary = byAbs.get(meta.abs)!;
      const aliased = [...summary.top.values()].some((b) => b.k === "import" && importsWrapper(summary, b.source, b.imported));
      if (!aliased && !nameRe.test(text)) return;
      const want = (t: Target, name: string): boolean =>
        t.k === "sdk" || callNames.has(name) || (t.k === "ident" && t.bind.k === "import" && importsWrapper(summary, t.bind.source, t.bind.imported));
      const result = analyzeFile(meta, text, { mode: "calls", want, handlers: (expression) => nameRe.test(expression) });
      if (!result.ok) {
        diagnostics.failures.push({ repo: meta.repo, file: meta.rel, message: result.error });
        return;
      }
      for (const rec of result.summary.calls) {
        const spec = wrappers.match(summary, rec, true);
        const call = spec && buildCall(project, wrappers, summary, text, rec, spec);
        if (!call) continue;
        if (spec.doubtful) {
          doubtful.push({ call, callee: spec.doubtful });
          continue;
        }
        calls.push(call);
        perRepo.get(meta.repo)!.callSites++;
      }
    },
  );
  // Declared one-word callees bound to a readable function that sends nothing count only when that name is never a
  // factory's tracking function elsewhere; otherwise the declaration means those, and `returnedBy` says so exactly.
  const dropped = new Map<string, number>();
  for (const d of doubtful) {
    if (wrappers.factoryBound.has(d.callee)) {
      dropped.set(d.callee, (dropped.get(d.callee) ?? 0) + 1);
      continue;
    }
    calls.push(d.call);
    perRepo.get(d.call.location.repo)!.callSites++;
  }
  for (const [callee, n] of dropped)
    diagnostics.notes.push(
      `${n} call${n === 1 ? "" : "s"} of declared \`${callee}\` left out: bound to a function that sends nothing, while \`${callee}\` elsewhere is a factory's tracking function (set \`returnedBy\` to choose)`,
    );
  const callsDone = performance.now();
  diagnostics.timings.callsMs = Math.round(callsDone - wrappersDone);

  calls.sort(
    (a, b) =>
      cmp(a.location.repo, b.location.repo) || cmp(a.location.file, b.location.file) || a.location.line - b.location.line || a.location.column - b.location.column,
  );
  for (const f of project.failures) diagnostics.failures.push({ repo: f.meta.repo, file: f.meta.rel, message: f.message });
  diagnostics.wrappers = wrappers.all
    .map((w) => ({
      name: w.display,
      location: locationOf(w.file, w.fnId),
      event: w.event,
      properties: w.properties,
      destinations: [...w.destinations].sort(),
      via: w.via,
    }))
    .sort((a, b) => cmp(a.location.repo, b.location.repo) || cmp(a.location.file, b.location.file) || a.location.line - b.location.line);
  for (const [callee, hits] of wrappers.configHits)
    if (!hits) diagnostics.unresolvedWrappers.push({ callee, reason: "configured wrapper matched no call site" });
  for (const r of wrappers.rejected.slice(0, MAX_REJECTION_SAMPLES))
    diagnostics.unresolvedWrappers.push({
      callee: r.rec.callee,
      reason: "name matches a wrapper, but the call has no tracking evidence (receiver, import or event-like argument)",
      location: locationOf(r.file, r.rec.at),
    });
  if (wrappers.rejected.length > MAX_REJECTION_SAMPLES)
    diagnostics.notes.push(`${wrappers.rejected.length - MAX_REJECTION_SAMPLES} more calls refused by the generic-name guard`);
  diagnostics.timings.totalMs = Math.round(performance.now() - started);
  return { calls, diagnostics };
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
