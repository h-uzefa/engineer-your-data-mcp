import type { ValueKind } from "../types.js";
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
  /** Object literal; `open` when it has computed keys we could not read. */
  | { k: "obj"; props: Map<string, Val>; spreads: Val[]; open: boolean; s: number; e: number }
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
   * item taken out of a class's own queue (`this.queue.shift()`), and members of either.
   */
  | { k: "dyn"; kind: ValueKind; s: number; e: number; relay?: "callback" | "queue" };

/** How a call's callee was bound where it was written. */
export type Target =
  | { k: "sdk"; dest: Destination; gtag: boolean }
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
  lineStarts: number[];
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

export function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

/** 1-based line and column of an offset. */
export function position(lineStarts: number[], offset: number): { line: number; column: number } {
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
