import { readFileSync } from "node:fs";
import { analyzeFile, objectKey } from "./analyze.js";
import type { ModuleResolver } from "./modules.js";
import { unwrapLocal, type FileSummary, type StringPool, type Val } from "./values.js";

export interface FileMeta {
  repo: string;
  rel: string;
  abs: string;
  isTest: boolean;
}

/** A value after following references: a summarised expression in some file, or a module namespace. */
export type Resolved = { file: FileSummary; val: Val } | { ns: FileSummary };

export interface ResolvedString {
  value: string;
  file: FileSummary;
  at: number;
}

const MAX_HOPS = 24;

/** A Map or Set no one may add to: shared by every kept summary whose collection is empty, so a write fails loudly. */
class EmptyMap<K, V> extends Map<K, V> {
  override set(): this {
    throw new Error("internal: a kept file summary is read-only");
  }
}
class EmptySet<T> extends Set<T> {
  override add(): this {
    throw new Error("internal: a kept file summary is read-only");
  }
}
const EMPTY_MAP: Map<never, never> = new EmptyMap();
const EMPTY_SET: Set<never> = new EmptySet();
/** Frozen, so a push fails loudly (ES modules are strict). */
const EMPTY_LIST = Object.freeze([]) as unknown as never[];

function shareEmpty(s: FileSummary): void {
  if (!s.exports.size) s.exports = EMPTY_MAP;
  if (!s.fns.size) s.fns = EMPTY_MAP;
  if (!s.sdkImports.size) s.sdkImports = EMPTY_SET;
  if (!s.sdkServer.size) s.sdkServer = EMPTY_SET;
  if (!s.analytics.size) s.analytics = EMPTY_MAP;
  if (!s.suppressions.size) s.suppressions = EMPTY_MAP;
  if (!s.classes.size) s.classes = EMPTY_MAP;
  if (!s.messengers.size) s.messengers = EMPTY_SET;
  if (!s.returns.size) s.returns = EMPTY_MAP;
  if (!s.stars.length) s.stars = EMPTY_LIST;
  if (!s.calls.length) s.calls = EMPTY_LIST;
}

/**
 * Cross-file symbol table over file summaries. Files outside the scanned
 * set (excluded by globs, or tests) are summarised on demand when an import
 * leads into them, so constants defined there still resolve.
 */
export class Project {
  readonly summaries = new Map<string, FileSummary>();
  readonly failures: { meta: FileMeta; message: string }[] = [];
  private readonly lazyFailed = new Set<string>();
  private readonly lookupCache = new Map<string, Resolved | null>();
  /** Wrapper discovery is over: summaries no longer need the calls inside their functions. */
  private discovered = false;

  constructor(
    readonly resolver: ModuleResolver,
    private readonly known: Map<string, FileMeta>,
    readonly pool: StringPool,
  ) {}

  /** A file that already failed (and was reported): don't retry it on demand. */
  markFailed(abs: string): void {
    this.lazyFailed.add(abs);
  }

  /**
   * Keep a file's summary in compact form: strings detached from its source text, flows dropped once discovery is
   * done, and empty collections shared (most files have no classes, analytics imports or wrapper candidates).
   */
  keep(summary: FileSummary): FileSummary {
    summary.candidates = EMPTY_LIST;
    if (this.discovered) {
      summary.fns.clear();
      summary.deferred = undefined;
    }
    this.pool.detach(summary);
    shareEmpty(summary);
    this.summaries.set(summary.abs, summary);
    return summary;
  }

  /** A kept summary's flows read again in full (see `FileSummary.deferred`), replacing the partial ones. */
  refreshFlows(summary: FileSummary, fresh: FileSummary): void {
    summary.fns = fresh.fns.size ? this.pool.detach(fresh.fns) : EMPTY_MAP;
    summary.deferred = undefined;
  }

  /** After wrapper discovery: drop what only discovery reads (the calls inside each function), here and in later loads. */
  discoveryDone(): void {
    this.discovered = true;
    for (const s of this.summaries.values()) {
      s.fns.clear();
      s.deferred = undefined;
    }
  }

  /** The repo of the file `spec` resolves to from `from`, without analysing that file. */
  repoOf(from: FileSummary, spec: string): string | undefined {
    const abs = this.resolver.resolve(from.abs, spec);
    return abs ? this.known.get(abs)?.repo : undefined;
  }

  module(from: FileSummary, spec: string): FileSummary | undefined {
    const abs = this.resolver.resolve(from.abs, spec);
    return abs ? this.load(abs) : undefined;
  }

  /** The summary of a known file, analysing it now if it wasn't scanned. */
  load(abs: string): FileSummary | undefined {
    const existing = this.summaries.get(abs);
    if (existing || this.lazyFailed.has(abs)) return existing;
    const meta = this.known.get(abs);
    if (!meta) return undefined;
    let text: string;
    try {
      text = readFileSync(abs, "utf8");
    } catch (err) {
      this.lazyFailed.add(abs);
      this.failures.push({ meta, message: `unreadable: ${(err as Error).message}` });
      return undefined;
    }
    const result = analyzeFile(meta, text, { mode: "index" });
    if (!result.ok) {
      this.lazyFailed.add(abs);
      this.failures.push({ meta, message: result.error });
      return undefined;
    }
    return this.keep(result.summary);
  }

  /** What `import { name } from spec` (or default / `* as`) refers to. */
  importBinding(file: FileSummary, source: string, imported: string, hops = 0): Resolved | undefined {
    const target = this.module(file, source);
    if (!target) return undefined;
    if (imported === "*") return { ns: target };
    const found = this.exportValue(target, imported, new Set(), hops + 1);
    if (found || imported === "default") return found;
    // CommonJS interop: `const { x } = require("./m")` with `module.exports = { x }`.
    const def = this.exportValue(target, "default", new Set(), hops + 1);
    if (def && "file" in def) {
      const obj = this.deref(def.file, def.val, hops + 1);
      if (obj && "file" in obj && obj.val.k === "obj") {
        const v = objectKey(obj.val, imported);
        if (v) return { file: obj.file, val: v };
      }
    }
    return undefined;
  }

  /** The value a module exports under `name`, following re-exports and `export *`. */
  exportValue(file: FileSummary, name: string, seen: Set<string>, hops: number): Resolved | undefined {
    const key = `${file.abs}\0${name}`;
    if (seen.has(key) || hops > MAX_HOPS) return undefined;
    seen.add(key);
    const entry = file.exports.get(name);
    if (entry) {
      switch (entry.k) {
        case "local":
          return this.binding(file, entry.name, hops + 1);
        case "reexport": {
          const target = this.module(file, entry.source);
          if (!target) return undefined;
          return entry.imported === "*" ? { ns: target } : this.exportValue(target, entry.imported, seen, hops + 1);
        }
        case "ns": {
          const target = this.module(file, entry.source);
          return target ? { ns: target } : undefined;
        }
      }
    }
    if (name === "default") return undefined;
    for (const star of file.stars) {
      const target = this.module(file, star);
      const found = target && this.exportValue(target, name, seen, hops + 1);
      if (found) return found;
    }
    return undefined;
  }

  /** A module-level binding of `file` by local name. */
  binding(file: FileSummary, name: string, hops: number): Resolved | undefined {
    const b = file.top.get(name);
    if (!b || hops > MAX_HOPS) return undefined;
    switch (b.k) {
      case "const":
        return { file, val: b.val };
      case "fn":
        return { file, val: { k: "fn", id: b.id, s: b.id, e: b.id } };
      case "class":
        return { file, val: { k: "new", cls: name, s: 0, e: 0 } };
      case "import":
        return this.importBinding(file, b.source, b.imported, hops + 1);
      default:
        return undefined;
    }
  }

  /**
   * The name a class is declared with, for a name `file` knows it by: `Processors` after
   * `import Processors from "./Processors"` is the `class Processor` that module exports. Other names stay as they are.
   */
  className(file: FileSummary, name: string): string {
    const b = file.top.get(name);
    if (b?.k !== "import") return name;
    const r = this.importBinding(file, b.source, b.imported);
    return r && "file" in r && r.val.k === "new" ? r.val.cls : name;
  }

  /** Follow `ref`/`local` values until reaching a concrete value or a namespace. */
  deref(file: FileSummary, val: Val, hops = 0): Resolved | undefined {
    const v = unwrapLocal(val);
    if (v.k !== "ref") return { file, val: v };
    return this.lookup(file, v.root, v.path, hops + 1);
  }

  /** Resolve `root.path[0].path[1]…` as seen from `file`. */
  lookup(file: FileSummary, root: string, path: readonly string[], hops = 0): Resolved | undefined {
    if (hops > MAX_HOPS) return undefined;
    const cacheKey = `${file.abs}\0${root}\0${path.join("\0")}`;
    const cached = this.lookupCache.get(cacheKey);
    if (cached !== undefined) return cached ?? undefined;
    this.lookupCache.set(cacheKey, null);
    let cur = this.binding(file, root, hops + 1);
    for (const key of path) {
      if (!cur) break;
      if ("ns" in cur) {
        cur = this.exportValue(cur.ns, key, new Set(), hops + 1);
        continue;
      }
      const d = this.deref(cur.file, cur.val, hops + 1);
      if (!d || !("file" in d) || d.val.k !== "obj") {
        cur = d && "ns" in d ? this.exportValue(d.ns, key, new Set(), hops + 1) : undefined;
        continue;
      }
      const next = objectKey(d.val, key);
      cur = next ? { file: d.file, val: next } : undefined;
    }
    const result = cur && "file" in cur ? this.deref(cur.file, cur.val, hops + 1) : cur;
    this.lookupCache.set(cacheKey, result ?? null);
    return result;
  }

  /** The string a value evaluates to, when every part of it is a constant. */
  stringOf(file: FileSummary, val: Val, hops = 0): ResolvedString | undefined {
    if (hops > MAX_HOPS) return undefined;
    const d = this.deref(file, val, hops + 1);
    if (!d || !("file" in d)) return undefined;
    const v = d.val;
    switch (v.k) {
      case "str":
        return { value: v.v, file: d.file, at: v.s };
      case "tpl": {
        let out = v.quasis[0] ?? "";
        for (let i = 0; i < v.exprs.length; i++) {
          const part = this.stringOf(d.file, v.exprs[i]!, hops + 1);
          if (!part) return undefined;
          out += part.value + (v.quasis[i + 1] ?? "");
        }
        return { value: out, file: d.file, at: v.s };
      }
      case "concat": {
        let out = "";
        for (const p of v.parts) {
          const part = this.stringOf(d.file, p, hops + 1);
          if (!part) return undefined;
          out += part.value;
        }
        return { value: out, file: d.file, at: v.s };
      }
      default:
        return undefined;
    }
  }
}
