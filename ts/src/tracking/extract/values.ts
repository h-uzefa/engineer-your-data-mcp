import type { FindingRule, ValueKind } from "../types.js";
import type { Destination } from "./sdks.js";

/**
 * A summarised expression. The AST is dropped after each file is analysed,
 * so everything later stages need (constant values, which parameter flows
 * into which argument, object literal shapes) is kept in this form.
 * `s`/`e` are source offsets of the expression in its file.
 */
export type Val =
  | { k: "str"; v: string; s: number; e: number }
  | { k: "num"; v: number; s: number; e: number }
  | { k: "bool"; v: boolean; s: number; e: number }
  | { k: "null"; s: number; e: number }
  /** Template literal with interpolations. */
  | { k: "tpl"; quasis: string[]; exprs: Val[]; s: number; e: number }
  /** String concatenation with `+`. */
  | { k: "concat"; parts: Val[]; s: number; e: number }
  /**
   * Object literal; `open` when it has computed keys we could not read. `enum`: a TypeScript enum, whose members are
   * of its own type (another enum's, or a string, don't fit where it is declared), unlike a constant object's.
   */
  | { k: "obj"; props: Map<string, Val>; spreads: Val[]; open: boolean; s: number; e: number; enum?: true }
  | { k: "arr"; s: number; e: number }
  | { k: "fn"; id: number; s: number; e: number }
  | { k: "new"; cls: string; s: number; e: number }
  /**
   * A module-level analytics client (`new PostHog(key)`, `AnalyticsBrowser.load(...)`), so other
   * modules importing it are recognised. `server` when its file imports the server SDK flavour.
   */
  | { k: "sdk"; dest: Destination; server: boolean; s: number; e: number }
  /** A module-level binding (const, import, enum, function), resolved across files later. */
  | { k: "ref"; root: string; path: string[]; s: number; e: number }
  /** A function-local const, already resolved within the file. */
  | { k: "local"; val: Val; s: number; e: number }
  /** A reference that can't be followed, e.g. a missing key of a local object. */
  | { k: "unres"; s: number; e: number }
  | { k: "this"; path: string[]; s: number; e: number }
  /** A parameter (or a property path of one) of function `fn`. */
  | { k: "param"; fn: number; index: number; path: string[]; s: number; e: number }
  /** A rest parameter `...args` of function `fn`, starting at `index`. */
  | { k: "rest"; fn: number; index: number; s: number; e: number }
  /** A spread call argument `...x`. */
  | { k: "spread"; val: Val; s: number; e: number }
  /** One of several values (`a ? b : c`, `a ?? b`). */
  | { k: "alt"; options: Val[]; s: number; e: number }
  /**
   * Anything else. `relay` marks a value the code passes on rather than builds: `callback`, the result of
   * calling a function the enclosing function received as a parameter (`transform(row)`), or `queue`, an
   * item taken out of a class's own queue (`this.queue.shift()`), and members of either. `json` is the value
   * `JSON.stringify(json)` serialises, which a request body sends with its keys.
   */
  | { k: "dyn"; kind: ValueKind; s: number; e: number; relay?: "callback" | "queue"; json?: Val };

/**
 * How a call's callee was bound where it was written. An SDK sink is named as the SDK names it (`logEvent`, `gtag`,
 * whatever the import was renamed to); `fn` when it is called as a function, not a method.
 */
export type Target =
  | { k: "sdk"; dest: Destination; sink: string; fn: boolean }
  /**
   * A request to a first-party analytics endpoint (see `ANALYTICS_URL`): `fetch(url, init)` with the event in
   * `init.body`, `navigator.sendBeacon(url, data)`, or `client.post(url, data)` with the event in `data`, or in its
   * `body`, `json` or `data` key (`options`).
   */
  | { k: "http"; form: "init" | "data" | "options" }
  | { k: "ident"; name: string; bind: IdentBind }
  | { k: "member"; method: string; recv: Receiver; recvText: string }
  | { k: "other" };

export type IdentBind =
  | { k: "import"; source: string; imported: string }
  | { k: "local"; fnId: number }
  /**
   * `const f = g()` or, `destructured`, `const { f } = g()`: `context` is
   * the text of `g`, `source` its import.
   */
  | { k: "result"; context: string; source?: string; destructured: boolean }
  /** A parameter typed as a class's method, `capture: ServerPosthog["capture"]`; `source` is the class's import. */
  | { k: "method"; classes: string[]; method: string; source?: string }
  | { k: "free" }
  | { k: "other" };

export type Receiver =
  | { k: "this"; owner?: string }
  | { k: "import"; source: string; imported: string }
  /** A module-level const of this file, e.g. an object literal with methods. */
  | { k: "local"; name: string }
  /**
   * Class names known from a type annotation or `new X()`. `context` is the
   * receiver text plus the factory that produced it (`useTelemetry telemetry`),
   * `source` that factory's import and `imported` its name there, when the
   * receiver is the factory's whole result (`getClient()`, `const c = getClient()`).
   */
  | { k: "hint"; classes: string[]; context?: string; source?: string; imported?: string }
  | { k: "other"; context?: string; source?: string; imported?: string };

export interface CallRecord {
  /** Offset of the call expression. */
  at: number;
  /** Normalised callee text, e.g. "this.telemetry.track". */
  callee: string;
  target: Target;
  args: Val[];
}

export interface FnInfo {
  id: number;
  name?: string;
  owner?: string;
  /** Classes and interfaces the owning class extends or implements. */
  ownerTypes?: string[];
  /** "Owner.name" or "name"; used in `via` chains. */
  display: string;
  at: number;
  /** Calls (anywhere inside, including nested callbacks) whose arguments use this function's parameters. */
  flows: CallRecord[];
  /**
   * Default values of parameters, keyed by parameter index and property path (`0` for `(name = "X")`,
   * `0.eventName` for `({ eventName = "X" })`): what a caller that leaves the argument out sends.
   */
  defaults?: Map<string, Val>;
  /** The type each parameter declares by name, by parameter index (`0` → `Event` for `(event: Event)`). */
  paramTypes?: Map<number, string>;
  /** Offset of the call that is the function's whole body (`(p) => track("X", p)`), when it is one call. */
  sole?: number;
}

/**
 * A call that looks like tracking (a tracking-like name or an analytics receiver, with an event-like argument),
 * recorded in the index pass so calls the audit did not recognise can be reported as candidate wrappers.
 */
export interface CandidateCall {
  at: number;
  /** Callee text with `?.`, `!` and casts removed, e.g. "platform.analytics.logEvent". */
  callee: string;
  /** Where the event-like name is: an argument, or a key of an object argument. */
  arg: number;
  key?: string;
  /** The receiver or the function's import path reads like analytics code. */
  receiver: boolean;
  /** An argument follows the name (positional form), likely the properties. */
  second: boolean;
  /** The factory a one-word callee is the result of (`useTrack` for `const track = useTrack()`), for `returnedBy`. */
  factory?: string;
  /** The function the callee is bound to, to leave out messaging look-alikes (see {@link FileSummary.messengers}). */
  bound?: CandidateBinding;
}

/**
 * A candidate's callee as bound where it is written: a key of {@link FileSummary.messengers} in the same file
 * (`#<fn id>`, a function's name, or `Class.method` for `this.method`), or an import (and, for `x.method()` on an
 * imported object or instance, the method).
 */
export type CandidateBinding = { key: string } | { source: string; imported: string; method?: string };

/** Rules a `tracking-audit-ignore` comment silences ("*": all), and names in it that are not rules. */
export interface Suppression {
  rules: (FindingRule | "*")[];
  unknown: string[];
  /** Nothing but the comment is on its first line, so it also applies to the line below it. */
  ownLine?: boolean;
}

/** Key of a parameter (and property path into it) in {@link FnInfo.defaults}. */
export function paramKey(index: number, path: readonly string[]): string {
  return [index, ...path].join(".");
}

export type TopBinding =
  | { k: "const"; val: Val }
  | { k: "fn"; id: number }
  | { k: "class" }
  | { k: "import"; source: string; imported: string }
  | { k: "var" };

export type ExportEntry =
  | { k: "local"; name: string }
  | { k: "reexport"; source: string; imported: string }
  | { k: "ns"; source: string };

export interface FileSummary {
  repo: string;
  rel: string;
  abs: string;
  isTest: boolean;
  /** Offsets where each line starts, for turning offsets into line/column. */
  lineStarts: Uint32Array;
  /** The file says it is generated (`@generated`, "Do not edit", "Generated by ..." in its first lines). */
  generated: boolean;
  top: Map<string, TopBinding>;
  exports: Map<string, ExportEntry>;
  stars: string[];
  /** Functions whose parameters flow into calls (wrapper candidates). */
  fns: Map<number, FnInfo>;
  /** Call sites recorded in the "calls" pass. */
  calls: CallRecord[];
  /** SDK families imported here (statically or with `import()`), as evidence for receivers like `api.capture`. */
  sdkImports: Set<Destination>;
  /** SDK families imported in their server flavour (object-argument calls). */
  sdkServer: Set<Destination>;
  /** Analytics packages imported here, by package name (see `analyticsPackage`), with their destination. */
  analytics: Map<string, Destination>;
  /** Tracking-looking calls ("index" pass only); the caller takes them out of the summary. */
  candidates: CandidateCall[];
  /**
   * Functions named like tracking (`sendEvent`) whose parameters only reach another window or a registered handler:
   * a `postMessage` or `dispatchEvent`, or an optional call (`handler?.(name)`). Messaging that looks like tracking,
   * so their calls are not candidate wrappers. Keyed `#<fn id>` and by name (`sendPreviewEvent`,
   * `PreviewStore.sendEvent`); "index" pass only.
   */
  messengers: Set<string>;
  /** `tracking-audit-ignore` comments by the 1-based line they end on ("calls" pass only). */
  suppressions: Map<number, Suppression>;
  /**
   * Calls inside functions the index pass left out of `fns` (see `AnalyzeOptions.keepFlow`): the names they call, and
   * whether any is bound through an import or a factory, so they can be read again if a wrapper of that name, or in
   * an imported module, turns up. `imports` are the imports they are bound through, as "source\0imported" (plus
   * "\0method" on a namespace import), for following a barrel's renamed re-exports. Absent when nothing was left out.
   */
  deferred?: { names: Set<string>; bound: boolean; imports?: Set<string> };
  /** Classes declared here and what they extend or implement, for typed receivers. */
  classes: Map<string, string[]>;
  /**
   * What module-level functions return, by function id, when it is known: instances of classes
   * (`() => new Telemetry()`, or a module-level instance) or an SDK client (`() => client`), so a
   * receiver produced by calling the function in another module is typed like one created there.
   */
  returns: Map<number, Returned>;
}

/** What a function returns: instances of `classes`, or a client of `sdk` (`server` when the server flavour). */
export interface Returned {
  classes: string[];
  sdk?: Destination;
  server: boolean;
}

export function lineStartsOf(text: string): Uint32Array {
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  const starts = new Uint32Array(lines);
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts[n++] = i + 1;
  return starts;
}

/** 1-based line and column of an offset. */
export function position(lineStarts: ArrayLike<number>, offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - lineStarts[lo]! + 1 };
}

/** Strip wrappers that don't change which value an expression refers to. */
export function unwrapLocal(val: Val): Val {
  let v = val;
  while (v.k === "local") v = v.val;
  return v;
}

/**
 * One copy of each string kept across file summaries. Names the parser hands out are slices of the file's source
 * text, and V8 keeps the whole text alive as long as any slice of it is: kept summaries would hold every file of the
 * repo in memory. A pooled string is a fresh copy, and repeated names (`track`, import paths) are stored once.
 */
export class StringPool {
  private readonly pool = new Map<string, string>();

  intern(s: string): string {
    let copy = this.pool.get(s);
    if (copy === undefined) {
      // Short strings are copied, not sliced, by V8; longer ones need a real copy.
      copy = s.length < 13 ? s : (JSON.parse(JSON.stringify(s)) as string);
      this.pool.set(copy, copy);
    }
    return copy;
  }

  /**
   * Replace every string reachable from `root` (object fields, array items, Map keys and values, Set items) with
   * its pooled copy, in place. Typed arrays and functions are left alone; each object is visited once.
   */
  detach<T>(root: T): T {
    const seen = new Set<object>();
    const visit = (value: unknown): unknown => {
      if (typeof value === "string") return this.intern(value);
      if (!value || typeof value !== "object" || seen.has(value) || ArrayBuffer.isView(value)) return value;
      seen.add(value);
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) value[i] = visit(value[i]);
      } else if (value instanceof Map) {
        const entries = [...value];
        value.clear();
        for (const [k, v] of entries) value.set(visit(k), visit(v));
      } else if (value instanceof Set) {
        const items = [...value];
        value.clear();
        for (const v of items) value.add(visit(v));
      } else {
        const record = value as Record<string, unknown>;
        for (const key of Object.keys(record)) record[key] = visit(record[key]);
      }
      return value;
    };
    return visit(root) as T;
  }
}
