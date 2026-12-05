import {
  parseSync,
  rawTransferSupported,
  visitorKeys,
  type BindingPattern,
  type CallExpression,
  type Class,
  type Expression,
  type Function as FunctionNode,
  type JSXOpeningElement,
  type ArrowFunctionExpression,
  type Node,
  type ObjectExpression,
  type ParamPattern,
  type PropertyKey,
  type Statement,
  type TSEnumDeclaration,
  type TSTypeAnnotation,
  type VariableDeclarator,
} from "oxc-parser";
import type { FindingRule } from "../types.js";
import { extractScripts } from "./files.js";
import { ANALYTICS_URL, analyticsPackage, GTAG, isServerPackage, isSinkFunction, isSinkMethod, sdkForGlobal, sdkForPackage, type Destination } from "./sdks.js";
import {
  lineStartsOf,
  paramKey,
  position,
  type CallRecord,
  type CandidateBinding,
  type ExportEntry,
  type FileSummary,
  type FnInfo,
  type IdentBind,
  type Receiver,
  type Suppression,
  type Target,
  type TopBinding,
  type Val,
} from "./values.js";

const RAW_TRANSFER = rawTransferSupported();

export interface FileRef {
  repo: string;
  rel: string;
  abs: string;
  isTest: boolean;
}

export interface AnalyzeOptions {
  /**
   * "index": symbols, exports and wrapper candidates (calls that use a
   * parameter). "calls": additionally record every call `want` accepts.
   */
  mode: "index" | "calls";
  want?: (target: Target, name: string) => boolean;
  /** Vue and Svelte: analyse the markup event handlers it accepts too (see `extractScripts`). */
  handlers?: (expression: string) => boolean;
  /** "index": also record calls that look like tracking (see {@link FileSummary.candidates}). */
  candidates?: boolean;
  /**
   * "index": callees a declared wrapper matches. Other calls to a function of the same file that passes nothing on
   * are dropped from the summary, since they can't make the caller a wrapper.
   */
  declared?: (callee: string) => boolean;
  /**
   * "index": which calls inside functions to keep in `fns`; the others are only noted in `deferred`. Lets the first
   * index pass keep just the calls that can reach a sink, and read a file again when it turns out to call a wrapper.
   */
  keepFlow?: (rec: CallRecord) => boolean;
}

/** The name a call is made by, as wrappers are matched: the method, the function, or the import it is bound to. */
export function calledNames(target: Target): string[] {
  switch (target.k) {
    case "sdk":
      return [target.sink];
    case "member":
      return [target.method];
    case "ident":
      return target.bind.k === "import" ? [target.name, target.bind.imported] : target.bind.k === "method" ? [target.name, target.bind.method] : [target.name];
    default:
      return [];
  }
}

/**
 * The import a call is bound through, as "source\0imported" (and "\0method" for `ns.method()` on `import * as ns`), so
 * a wrapper re-exported under another name through a barrel can still be found to be what the call reaches.
 */
function importedVia(target: Target): string | undefined {
  if (target.k === "ident") return target.bind.k === "import" ? `${target.bind.source}\0${target.bind.imported}` : undefined;
  if (target.k !== "member") return undefined;
  const r = target.recv;
  if (r.k === "import") return r.imported === "*" ? `${r.source}\0*\0${target.method}` : `${r.source}\0${r.imported}`;
  return (r.k === "hint" || r.k === "other") && r.source !== undefined && r.imported !== undefined ? `${r.source}\0${r.imported}` : undefined;
}

/** A call whose callee may be bound, through an import or a factory, to a function of another module under another name. */
function boundElsewhere(target: Target): boolean {
  if (target.k === "ident") return target.bind.k === "import" || target.bind.k === "result" || target.bind.k === "method";
  if (target.k !== "member") return false;
  const r = target.recv;
  return r.k === "import" || r.k === "local" || ((r.k === "hint" || r.k === "other") && r.source !== undefined);
}

export type AnalyzeResult = { ok: true; summary: FileSummary } | { ok: false; error: string };

/** Parse one file and summarise what the extractor needs from it. Never throws for bad input. */
export function analyzeFile(file: FileRef, text: string, options: AnalyzeOptions): AnalyzeResult {
  let code = text;
  let filename = file.abs;
  if (/\.(vue|svelte)$/.test(file.abs)) {
    const scripts = extractScripts(text, options.handlers, file.abs.endsWith(".vue") ? "vue" : "svelte");
    if (!scripts) return { ok: true, summary: emptySummary(file, text, false) };
    code = scripts.code;
    filename = `${file.abs}.${scripts.lang}`;
  }
  let result;
  try {
    result = parseSource(filename, code, /\.c?js$/.test(file.abs));
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  const errors = parseErrors(result);
  if (errors.length) return { ok: false, error: errors[0]!.message };
  const analyzer = new Analyzer(file, code, options, isGeneratedHeader(code));
  try {
    analyzer.run(result.program.body);
  } catch (err) {
    // The walk is recursive: generated code nested thousands of levels deep (a huge `a + b + ...`) overflows the
    // stack. One unanalysable file is reported like a parse failure; it never stops the run.
    const message = (err as Error).message;
    return { ok: false, error: err instanceof RangeError ? `too deeply nested to analyse (${message})` : `could not analyse: ${message}` };
  }
  if (options.mode === "calls") readSuppressions(analyzer.summary, code, result.comments);
  return { ok: true, summary: analyzer.summary };
}

type ParseResult = ReturnType<typeof parseSync>;

const parseErrors = (result: ParseResult) => result.errors.filter((e) => e.severity === "Error");

/**
 * Parse as an ES module or a script, whichever the code is. Node runs a .js or .cjs file that has no import or export
 * inside a function, so it may `return` at the top level (an Electron or CLI entry that bails out early), which
 * neither allows. With `commonjs`, a file that fails is read again as CommonJS, kept only when that parses cleanly.
 */
function parseSource(filename: string, code: string, commonjs: boolean): ParseResult {
  // JSX in .js files is common (Create React App, Next.js pages); JSX is a superset of JS for parsing.
  const lang = /\.[cm]?js$/.test(filename) ? "jsx" : undefined;
  // Raw transfer hands the AST over in a shared buffer instead of as JSON: the same AST, about twice as fast.
  const parse = (sourceType: "unambiguous" | "commonjs") =>
    parseSync(filename, code, { preserveParens: false, sourceType, ...(lang && { lang }), ...(RAW_TRANSFER && { experimentalRawTransfer: true }) });
  const result = parse("unambiguous");
  if (!commonjs || !parseErrors(result).length) return result;
  const cjs = parse("commonjs");
  return parseErrors(cjs).length ? result : cjs;
}

function emptySummary(file: FileRef, text: string, generated: boolean): FileSummary {
  return {
    ...file,
    lineStarts: lineStartsOf(text),
    generated,
    top: new Map(),
    exports: new Map(),
    stars: [],
    fns: new Map(),
    calls: [],
    sdkImports: new Set(),
    sdkServer: new Set(),
    analytics: new Map(),
    candidates: [],
    messengers: new Set(),
    suppressions: new Map(),
    classes: new Map(),
    returns: new Map(),
  };
}

/** Comments before the first statement that say the file is generated (Segment Typewriter, Avo, GraphQL codegen...). */
const GENERATED_MARK = /@generated\b|\bauto-?generated\b|\bautomatically generated\b|\bdo not edit\b|\bgenerated (?:by|with|from)\b/i;

export function isGeneratedHeader(code: string): boolean {
  const head = /^(?:#![^\n]*\n)?(?:\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/))+/.exec(code.slice(0, 4000).replace(/^\s+/, ""));
  return !!head && GENERATED_MARK.test(head[0]);
}

/** Every rule name, so a misspelt name in a `tracking-audit-ignore` comment is reported instead of silencing nothing. */
export const RULE_NAMES: Readonly<Record<FindingRule, true>> = {
  unplanned_event: true,
  planned_not_in_code: true,
  property_unplanned: true,
  property_missing: true,
  property_type_mismatch: true,
  planned_not_observed: true,
  observed_not_in_code: true,
  observed_property_type_drift: true,
  deprecated_event_sent: true,
  naming_convention: true,
  near_duplicate_names: true,
  inconsistent_properties: true,
  unresolved_event_name: true,
};

const SUPPRESS_MARK = /(?:^|[\s*])tracking-audit-ignore(?![\w-])([^\n]*)/;

/**
 * `// tracking-audit-ignore` (every rule) or `// tracking-audit-ignore naming_convention, unplanned_event`, also
 * inside a block comment. Words after the names that aren't rule names (a reason) are reported, not guessed at.
 */
export function parseSuppression(comment: string): Suppression | undefined {
  const m = SUPPRESS_MARK.exec(comment);
  if (!m) return undefined;
  // Words after the marker (also after `:`, `=` or `(`), up to anything that isn't a list of names (`--` and a reason,
  // say). Without the separators, `tracking-audit-ignore: naming_convention` would silence every rule.
  const list = /^\s*[:=(]?[\s,]*((?:[A-Za-z_][\w-]*[\s,]*)*)/.exec(m[1] ?? "")![1]!;
  const names = list.split(/[\s,]+/).filter(Boolean);
  if (!names.length) return { rules: ["*"], unknown: [] };
  const rules = names.filter((n): n is FindingRule => Object.hasOwn(RULE_NAMES, n));
  return { rules, unknown: names.filter((n) => !Object.hasOwn(RULE_NAMES, n)) };
}

/**
 * Suppression comments by the line they end on: one applies to a call on that line, and, when it stands on its own
 * line, to a call on the next (a trailing comment after one call never silences the call below it).
 */
function readSuppressions(summary: FileSummary, code: string, comments: readonly { value: string; start: number; end: number }[]): void {
  for (const c of comments) {
    if (!c.value.includes("tracking-audit-ignore")) continue;
    const s = parseSuppression(c.value);
    if (!s) continue;
    const start = position(summary.lineStarts, c.start);
    const eol = code.indexOf("\n", c.end);
    const before = code.slice(c.start - start.column + 1, c.start);
    const after = code.slice(c.end, eol === -1 ? code.length : eol);
    // JSX writes it as `{/* tracking-audit-ignore */}`.
    if (/^\s*\{?\s*$/.test(before) && /^\s*\}?\s*$/.test(after)) s.ownLine = true;
    summary.suppressions.set(position(summary.lineStarts, Math.max(0, c.end - 1)).line, s);
  }
}

// ── Scopes ─────────────────────────────────────────────────────────────────

interface Binding {
  k: "const" | "let" | "param" | "fn" | "class" | "import" | "other";
  scope: Scope;
  top: boolean;
  init?: Expression | TSEnumDeclaration;
  /** Destructuring path into `init`. */
  path?: string[];
  val?: Val | null;
  param?: { fn: number; index: number; path: string[]; rest: boolean };
  fnNode?: FunctionNode | ArrowFunctionExpression;
  source?: string;
  imported?: string;
  types?: string[];
  /** The declared TypeScript type, e.g. `ReturnType<typeof useCapture>`, `Deps["capture"]` or `EventProcessor[]`. */
  typeNode?: Node;
  sdk?: Destination | null;
}

interface Scope {
  parent: Scope | undefined;
  vars: Map<string, Binding>;
}

interface ClassCtx {
  name: string;
  /** Superclass and implemented interfaces: `class TelemetryService implements Telemetry`. */
  types: string[];
  /** `imported`: the field holds an imported binding (`private client = posthog`), resolved across files later. */
  fields: Map<string, { sdk?: Destination; classes: string[]; imported?: { source: string; imported: string }; typeNode?: Node }>;
  pending: { rec: CallRecord; method: string; field: string; recvText: string }[];
}

interface ThisCtx {
  owner?: string;
  cls?: ClassCtx;
}

interface FnMeta {
  name?: string;
  owner?: string;
  ownerTypes?: string[];
  display: string;
  sole?: number;
}

/** Callee names that read as sending an event (`trackEvent`, `logEvent`, `sendTelemetryEvent`, `publishUserEvent`). */
const CANDIDATE_NAME =
  /^(?:track[A-Z]\w*|(?:log|send|record|report)(?:[A-Z]\w*)?Event|(?:log|send|track|record)Analytics\w*|publish\w*Event)$/;
/** One-word names that are tracking only with more evidence: `logger.track` and `router.capture` are not. */
const CANDIDATE_WORD = /^(?:track|capture)$/;
/** Metric recorders (`recordSsoConfigChangeMetric`, `trackMetrics`): measurements, not named events. */
const METRIC_NAME = /Metrics?(?:[A-Z_]|$)/;
/** Methods that hand a message to another window or to DOM listeners, not to an analytics service. */
const MESSAGE_METHODS = new Set(["postMessage", "dispatchEvent"]);
/** Names of registered handlers (`previewEventHandler`, `listener`, `onEvent`), which an optional call may find unset. */
const HANDLER_NAME = /[Hh]andler|[Ll]istener|[Cc]allback|^cb$|^on[A-Z]/;
/** Receivers or import paths that read like analytics code. */
const ANALYTICS_RECEIVER = /analytic|telemetr|tracking|tracker|metrics?[-_]?events?|posthog|mixpanel|amplitude|rudder/i;
/** Methods of an analytics receiver that send events; `identify`, `page`, `reset`, `init`... don't. */
const SENDING_METHOD = /^(?:track|capture|log|send|record|report|publish|emit|fire|trigger)|^event$/i;
/** Receivers whose `track`/`capture`/`logEvent` are something else: loggers, routers, emitters, error reporters, tests. */
const OTHER_RECEIVER =
  /^(?:logger|log|console|router|route|history|navigation|navigator|emitter|eventemitter|eventbus|bus|events?|socket|io|ws|span|tracer|sentry|bugsnag|rollbar|datadog|dd|newrelic|expect|jest|vi|cy|sinon|spy|mock)$/i;
/** Keys of an object argument that carry an event name: `logEvent({ type: "X", ... })`. */
const NAME_KEYS = ["type", "event", "name", "action", "eventName", "eventType", "event_type", "event_name"];
/** A name with several words (`Signed Up`, `signed_up`, `auth:login`, `SignedUp`), not a lone word like `failed`. */
const MULTIWORD = /[ _:./-]|[a-z][A-Z]/;
/** Objects and imports named like an event registry: `TELEMETRY_EVENTS`, `AnalyticsEvents`, `./tracking/events`. */
const REGISTRY = /event|analytic|tracking|telemetr/i;

/**
 * How much an argument must look like an event name to make a call a candidate: "any" name-like value (the receiver
 * is analytics code), a string or an event-"registry" constant (the callee is named like tracking), or only a
 * "multiword" string or a registry constant (a bare `track` or `capture`).
 */
type Strictness = "any" | "registry" | "multiword";

const TS_EXPRESSIONS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "TSExportAssignment",
]);
const MAX_DEPTH = 12;
const MAX_ARGS = 6;
/** In the index pass, longer strings are summarised as an unknown string: no event name is that long. */
const MAX_STRING = 1000;
/** Calls whose result is the object passed in: lets `Object.freeze({...})` and `defineEvents({...})` registries resolve. */
const PASS_THROUGH = /^(Object\.(freeze|seal)|define[A-Z]\w*)$/;
/** Utility types whose members are those of their first type argument (narrowed, but never renamed). */
const UTILITY_TYPES = new Set(["Omit", "Pick", "Partial", "Required", "Readonly", "NonNullable"]);
/** Calls that return the function they're given: higher-order components and React's `useCallback`. */
const FUNCTION_WRAPPERS = /^((React\.)?(forwardRef|memo|useCallback)|observer)$/;
/** Collection methods whose callback's first parameter is an item: `processors.forEach((p) => p.process(e))`. */
const ITERATORS = new Set(["forEach", "map", "flatMap", "filter", "some", "every", "find"]);
/** Generic collection types whose item type is the first type argument, and those keyed by the first (`Map<K, T>`). */
const ONE_ITEM_TYPES = new Set(["Array", "ReadonlyArray", "Set", "ReadonlySet", "Iterable", "IterableIterator"]);
const KEYED_ITEM_TYPES = new Set(["Map", "ReadonlyMap", "Record"]);

type Fn = FunctionNode | ArrowFunctionExpression;

class Analyzer {
  readonly summary: FileSummary;
  private readonly module: Scope = { parent: undefined, vars: new Map() };
  private readonly fnStack: number[] = [];
  private readonly thisStack: ThisCtx[] = [];
  private readonly meta = new Map<number, FnMeta>();
  /** Type aliases and interfaces declared in this file, by name: what typed parameters resolve through. */
  private readonly typeDecls = new Map<string, Node>();
  /** Parameter defaults by function, recorded while binding parameters (see {@link FnInfo.defaults}). */
  private readonly paramDefaults = new Map<number, Map<string, Val>>();
  /** Declared type names of parameters, by function (see {@link FnInfo.paramTypes}). */
  private readonly paramTypeNames = new Map<number, Map<number, string>>();
  /** Where the parameters of functions named like tracking go (see {@link FileSummary.messengers}), by function. */
  private readonly outlets = new Map<number, { messaging: boolean; other: boolean }>();

  constructor(
    file: FileRef,
    code: string,
    private readonly options: AnalyzeOptions,
    generated: boolean,
  ) {
    this.summary = emptySummary(file, code, generated);
  }

  run(body: Statement[]): void {
    this.hoist(body, this.module);
    for (const stmt of body) this.visit(stmt, this.module);
    // The calls pass reads only the calls: constants and exports come from the index pass's summary.
    if (this.options.mode === "calls") return;
    this.collectTop();
    this.collectExports(body);
    this.pruneFlows();
    this.collectMessengers();
  }

  /** {@link FileSummary.messengers}: functions named like tracking whose parameters reach only messaging outlets. */
  private collectMessengers(): void {
    for (const [id, o] of this.outlets) {
      if (!o.messaging || o.other) continue;
      const meta = this.meta.get(id);
      this.summary.messengers.add(`#${id}`);
      if (meta?.name) this.summary.messengers.add(meta.display);
    }
  }

  /**
   * Drop calls to functions of this file that pass nothing on (have no flows left), to a fixed point: wrapper
   * discovery could never read them, and flows are most of what a kept summary holds. Calls a declared wrapper
   * matches stay, since the declaration makes them sinks.
   */
  private pruneFlows(): void {
    const fns = this.summary.fns;
    const declared = this.options.declared;
    const dead = (rec: CallRecord) =>
      rec.target.k === "ident" && rec.target.bind.k === "local" && !fns.get(rec.target.bind.fnId)?.flows.length && !declared?.(rec.callee);
    for (let changed = true; changed; ) {
      changed = false;
      for (const [id, fn] of fns) {
        if (!fn.flows.some(dead)) continue;
        fn.flows = fn.flows.filter((rec) => !dead(rec));
        if (!fn.flows.length) fns.delete(id);
        changed = true;
      }
    }
  }

  // ── Declarations ─────────────────────────────────────────────────────────

  private hoist(statements: readonly Node[], scope: Scope): void {
    for (const stmt of statements) {
      let decl: Node | null = stmt;
      if (stmt.type === "ExportNamedDeclaration") decl = stmt.declaration;
      else if (stmt.type === "ExportDefaultDeclaration") {
        const d = stmt.declaration;
        decl = (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && d.id ? d : null;
      }
      if (!decl) continue;
      switch (decl.type) {
        case "VariableDeclaration":
          // `declare const analytics: ...` describes a global; it stays free so globals are recognised. A declaration
          // with a value (`export declare const SIGNED_UP = "Signed Up"` in a package's .d.ts) is a constant.
          if (decl.declare && decl.declarations.every((d) => !d.init)) break;
          for (const d of decl.declarations) this.bindDeclarator(d, decl.kind === "const", scope);
          break;
        case "FunctionDeclaration":
          if (decl.id) this.bind(scope, decl.id.name, { k: "fn", fnNode: decl });
          break;
        case "ClassDeclaration":
          if (decl.id) this.bind(scope, decl.id.name, { k: "class" });
          break;
        case "TSEnumDeclaration":
          this.bind(scope, decl.id.name, { k: "const", init: decl });
          break;
        case "TSTypeAliasDeclaration":
          if (!this.typeDecls.has(decl.id.name)) this.typeDecls.set(decl.id.name, decl.typeAnnotation);
          break;
        case "TSInterfaceDeclaration":
          if (!this.typeDecls.has(decl.id.name)) this.typeDecls.set(decl.id.name, decl.body);
          break;
        case "ImportDeclaration": {
          const source = decl.source.value;
          this.noteImport(source);
          for (const spec of decl.specifiers) {
            const imported =
              spec.type === "ImportDefaultSpecifier"
                ? "default"
                : spec.type === "ImportNamespaceSpecifier"
                  ? "*"
                  : spec.imported.type === "Literal"
                    ? spec.imported.value
                    : spec.imported.name;
            this.bind(scope, spec.local.name, { k: "import", source, imported });
          }
          break;
        }
        case "TSImportEqualsDeclaration": {
          const ref = decl.moduleReference;
          if (ref.type === "TSExternalModuleReference") {
            this.noteImport(ref.expression.value);
            this.bind(scope, decl.id.name, { k: "import", source: ref.expression.value, imported: "*" });
          }
          break;
        }
      }
    }
  }

  private bind(scope: Scope, name: string, b: Omit<Binding, "scope" | "top">): void {
    scope.vars.set(name, { ...b, scope, top: scope === this.module });
  }

  private bindDeclarator(d: VariableDeclarator, isConst: boolean, scope: Scope): void {
    const init = d.init ? unwrap(d.init) : undefined;
    const required = init && requireSource(init);
    if (required !== undefined) {
      this.noteImport(required);
      if (d.id.type === "Identifier") this.bind(scope, d.id.name, { k: "import", source: required, imported: "*" });
      else if (d.id.type === "ObjectPattern")
        for (const p of d.id.properties) {
          const key = p.type === "Property" ? keyName(p.key, p.computed) : undefined;
          const local = p.type === "Property" ? patternName(p.value) : undefined;
          if (key && local) this.bind(scope, local, { k: "import", source: required, imported: key });
        }
      return;
    }
    if (d.id.type === "Identifier") {
      const fn = init && (isFunction(init) ? init : componentOf(init));
      if (isConst && fn) {
        this.bind(scope, d.id.name, { k: "fn", fnNode: fn });
        return;
      }
      const typed = d.id.typeAnnotation?.typeAnnotation ?? (d.init ? typedCollection(d.init) : undefined);
      this.bind(scope, d.id.name, {
        k: isConst ? "const" : "let",
        init: d.init ?? undefined,
        types: typeNames(d.id.typeAnnotation),
        ...(typed && { typeNode: typed }),
      });
      return;
    }
    this.bindPattern(d.id, isConst ? "const" : "let", scope, d.init ?? undefined, []);
  }

  private bindPattern(p: BindingPattern, k: "const" | "let" | "other", scope: Scope, init: Expression | undefined, path: string[]): void {
    switch (p.type) {
      case "Identifier":
        this.bind(scope, p.name, k === "other" ? { k } : { k, init, path, types: typeNames(p.typeAnnotation) });
        break;
      case "AssignmentPattern":
        this.bindPattern(p.left, k, scope, init, path);
        break;
      case "ObjectPattern":
        for (const prop of p.properties) {
          if (prop.type === "RestElement") this.bindPattern(prop.argument, "other", scope, undefined, []);
          else {
            const key = keyName(prop.key, prop.computed);
            this.bindPattern(prop.value, key === undefined ? "other" : k, scope, init, key === undefined ? [] : [...path, key]);
          }
        }
        break;
      case "ArrayPattern":
        for (const el of p.elements) if (el) this.bindPattern(el.type === "RestElement" ? el.argument : el, "other", scope, undefined, []);
        break;
    }
  }

  /** `contextual`: parameter types the function gets from where it is written, when its own parameters are untyped. */
  private bindParams(fn: Fn, scope: Scope, contextual?: readonly (Node | undefined)[]): void {
    let index = 0;
    for (const p of fn.params as ParamPattern[]) {
      if (index === 0 && p.type === "Identifier" && p.name === "this") continue;
      if (p.type === "RestElement") {
        if (p.argument.type === "Identifier")
          this.bind(scope, p.argument.name, { k: "param", param: { fn: fn.start, index, path: [], rest: true } });
        else if (p.argument.type === "ArrayPattern")
          p.argument.elements.forEach((el, j) => {
            if (el && el.type !== "RestElement") this.bindParam(el, fn.start, index + j, [], scope);
          });
        else this.bindPattern(p.argument, "other", scope, undefined, []);
      } else if (p.type === "TSParameterProperty") this.bindParam(p.parameter, fn.start, index, [], scope);
      else this.bindParam(p, fn.start, index, [], scope, contextual?.[index]);
      index++;
    }
  }

  /**
   * `typeNode` is the type the enclosing pattern declares for this element, e.g. the member type of
   * `capture` in `({ capture }: { capture: ReturnType<typeof useCapture> })`.
   */
  private bindParam(p: BindingPattern, fn: number, index: number, path: string[], scope: Scope, typeNode?: Node): void {
    const own = (p as { typeAnnotation?: TSTypeAnnotation | null }).typeAnnotation?.typeAnnotation;
    const type = own ?? typeNode;
    switch (p.type) {
      case "Identifier":
        this.bind(scope, p.name, { k: "param", param: { fn, index, path, rest: false }, types: type ? this.typeRefNames(type) : [], typeNode: type });
        // `(event: Event)`: the declared type's name, which pins an enum's members as what callers can pass.
        if (!path.length && own?.type === "TSTypeReference" && own.typeName.type === "Identifier" && !own.typeArguments) {
          let types = this.paramTypeNames.get(fn);
          if (!types) this.paramTypeNames.set(fn, (types = new Map()));
          types.set(index, own.typeName.name);
        }
        break;
      case "AssignmentPattern": {
        this.visit(p.right, scope);
        // `(name = "Default")` or `({ eventName = "Default" })`: what a caller leaving the argument out sends.
        let defaults = this.paramDefaults.get(fn);
        if (!defaults) this.paramDefaults.set(fn, (defaults = new Map()));
        defaults.set(paramKey(index, path), this.summarize(p.right, scope, 1));
        this.bindParam(p.left, fn, index, path, scope, type);
        break;
      }
      case "ObjectPattern":
        for (const prop of p.properties) {
          // `({ eventName, ...rest })`: `rest` is the same argument minus the named keys, so forwarding it
          // forwards the caller's other keys.
          if (prop.type === "RestElement" && prop.argument.type === "Identifier") {
            this.bindParam(prop.argument, fn, index, path, scope);
            continue;
          }
          const key = prop.type === "Property" ? keyName(prop.key, prop.computed) : undefined;
          if (prop.type === "Property" && key !== undefined)
            this.bindParam(prop.value, fn, index, [...path, key], scope, type && this.memberType(type, key, 0));
          else this.bindPattern(prop.type === "RestElement" ? prop.argument : prop.value, "other", scope, undefined, []);
        }
        break;
      case "ArrayPattern":
        this.bindPattern(p, "other", scope, undefined, []);
        break;
    }
  }

  // ── Declared types ───────────────────────────────────────────────────────

  /** The declared type of `key` in an object type: a type literal, a local interface or alias, or an intersection. */
  private memberType(type: Node, key: string, depth: number): Node | undefined {
    if (depth > MAX_DEPTH) return undefined;
    switch (type.type) {
      case "TSTypeLiteral":
      case "TSInterfaceBody": {
        const members = type.type === "TSTypeLiteral" ? type.members : type.body;
        for (const m of members)
          if (m.type === "TSPropertySignature" && keyName(m.key, m.computed) === key) return m.typeAnnotation?.typeAnnotation;
        return undefined;
      }
      case "TSTypeReference": {
        const name = type.typeName.type === "Identifier" ? type.typeName.name : undefined;
        // `Omit<Props, "x">`, `Partial<Props>`...: the members come from the first type argument.
        const first = type.typeArguments?.params[0];
        if (name && first && UTILITY_TYPES.has(name)) return this.memberType(first, key, depth + 1);
        const decl = name === undefined ? undefined : this.typeDecls.get(name);
        return decl && this.memberType(decl, key, depth + 1);
      }
      case "TSParenthesizedType":
        return this.memberType(type.typeAnnotation, key, depth + 1);
      case "TSIntersectionType":
        for (const t of type.types) {
          const found = this.memberType(t, key, depth + 1);
          if (found) return found;
        }
        return undefined;
      default:
        return undefined;
    }
  }

  /**
   * The declared parameter types of a function type, `(capture: Capture, flag: boolean) => void`, through
   * parentheses, `| undefined` and local aliases.
   */
  private paramTypes(type: Node, depth = 0): (Node | undefined)[] | undefined {
    if (depth > MAX_DEPTH) return undefined;
    switch (type.type) {
      case "TSFunctionType":
        return (type.params as ParamPattern[]).map((p) =>
          p.type === "RestElement" ? undefined : ((p as { typeAnnotation?: TSTypeAnnotation | null }).typeAnnotation?.typeAnnotation ?? undefined),
        );
      case "TSParenthesizedType":
        return this.paramTypes(type.typeAnnotation, depth + 1);
      case "TSUnionType":
        for (const t of type.types) {
          const found = this.paramTypes(t, depth + 1);
          if (found) return found;
        }
        return undefined;
      case "TSTypeReference": {
        const decl = type.typeName.type === "Identifier" ? this.typeDecls.get(type.typeName.name) : undefined;
        return decl && decl.type !== "TSInterfaceBody" ? this.paramTypes(decl, depth + 1) : undefined;
      }
      default:
        return undefined;
    }
  }

  /** The declared type of a local function's parameter `index`, e.g. a component's props type. */
  private declaredParamType(name: string, scope: Scope, index: number): Node | undefined {
    const b = this.lookup(scope, name);
    const p = b?.k === "fn" ? (b.fnNode?.params[index] as ParamPattern | undefined) : undefined;
    if (!p || p.type === "RestElement") return undefined;
    const target = p.type === "TSParameterProperty" ? p.parameter : p.type === "AssignmentPattern" ? p.left : p;
    return (target as { typeAnnotation?: TSTypeAnnotation | null }).typeAnnotation?.typeAnnotation ?? undefined;
  }

  /**
   * Contextual typing: an untyped callback written where a typed one is expected takes the expected parameter
   * types, so `captureOpen={(capture) => capture("x")}` on a component whose props declare
   * `captureOpen: (capture: ReturnType<typeof useCapture>) => void` binds `capture` like an annotation would.
   */
  private visitContextual(node: Node, expected: Node | undefined, scope: Scope): void {
    const fn = isExpression(node) ? unwrap(node) : undefined;
    const types = fn && isFunction(fn) && expected ? this.paramTypes(expected) : undefined;
    if (fn && isFunction(fn) && types) this.visitFunction(fn, scope, fn.type === "FunctionExpression" ? fn.id?.name : undefined, undefined, undefined, types);
    else this.visit(node, scope);
  }

  /** Class or interface names a type refers to, through local aliases: `Telemetry`, `Telemetry | null`. */
  private typeRefNames(type: Node, depth = 0): string[] {
    if (depth > MAX_DEPTH) return [];
    if (type.type === "TSUnionType" || type.type === "TSIntersectionType") return type.types.flatMap((t) => this.typeRefNames(t, depth + 1));
    if (type.type !== "TSTypeReference") return [];
    let name: Node = type.typeName;
    while (name.type === "TSQualifiedName") name = name.left;
    if (name.type !== "Identifier") return [];
    const alias = this.typeDecls.get(name.name);
    // An alias of another named type (`type Client = PostHog`) names that type; an object type names nothing.
    if (alias && alias.type !== "TSInterfaceBody") {
      const inner = this.typeRefNames(alias, depth + 1);
      if (inner.length) return inner;
    }
    return [name.name];
  }

  /**
   * The declared type of what a collection holds, so dispatching through a registry binds like a typed receiver:
   * `this.processors` declared `EventProcessor[]` (or `Set<T>`, `Map<K, T>`, `Record<K, T>`, `{ [k: string]: T }`),
   * a local or parameter declared so, `Object.values(...)` and `.values()` of one, and `.get(k)` or `[k]` of one.
   */
  private elementOf(expr: Expression, scope: Scope, depth: number): Node | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const e = unwrapAwait(expr);
    let declared: Node | undefined;
    if (e.type === "MemberExpression" && !e.computed && unwrap(e.object).type === "ThisExpression") {
      const key = memberName(e);
      declared = key === undefined ? undefined : this.thisStack.at(-1)?.cls?.fields.get(key)?.typeNode;
    } else if (e.type === "Identifier") declared = this.lookup(scope, e.name)?.typeNode;
    else if (e.type === "CallExpression") {
      const fn = unwrap(e.callee);
      const arg = e.arguments[0];
      // `Object.values(this.handlers)`, `this.handlers.values()`: the same items.
      if (exprText(fn) === "Object.values" && arg && arg.type !== "SpreadElement") return this.elementOf(arg, scope, depth + 1);
      if (fn.type === "MemberExpression" && memberName(fn) === "values" && !e.arguments.length) return this.elementOf(fn.object, scope, depth + 1);
      return undefined;
    }
    return declared && this.itemType(declared, 0);
  }

  /** The item type of a collection type: `T` of `T[]`, `Array<T>`, `Set<T>`, `Map<K, T>`, `Record<K, T>`, `{ [k: string]: T }`. */
  private itemType(type: Node, depth: number): Node | undefined {
    if (depth > MAX_DEPTH) return undefined;
    switch (type.type) {
      case "TSArrayType":
        return type.elementType;
      case "TSTypeOperator":
      case "TSParenthesizedType":
        return this.itemType(type.typeAnnotation, depth + 1);
      case "TSUnionType":
        for (const t of type.types) {
          const found = this.itemType(t, depth + 1);
          if (found) return found;
        }
        return undefined;
      case "TSTypeLiteral":
      case "TSInterfaceBody": {
        const members = type.type === "TSTypeLiteral" ? type.members : type.body;
        const index = members.find((m) => m.type === "TSIndexSignature");
        return index?.type === "TSIndexSignature" ? index.typeAnnotation.typeAnnotation : undefined;
      }
      case "TSTypeReference":
      // `new Map<string, Handler>()`, as `typedCollection` keeps it.
      case "NewExpression": {
        const named = type.type === "NewExpression" ? type.callee : type.typeName;
        if (named.type !== "Identifier") return undefined;
        const params = type.typeArguments?.params ?? [];
        if (ONE_ITEM_TYPES.has(named.name)) return params[0];
        if (KEYED_ITEM_TYPES.has(named.name)) return params[1];
        const alias = type.type === "TSTypeReference" ? this.typeDecls.get(named.name) : undefined;
        return alias && this.itemType(alias, depth + 1);
      }
      default:
        return undefined;
    }
  }

  /**
   * How a function-typed parameter is bound, from its declared type:
   * `ReturnType<typeof useCapture>` is what that factory returns, and
   * `Client["capture"]` is that class's method. Followed through local aliases.
   */
  private typedCallee(type: Node, scope: Scope, depth = 0): IdentBind | undefined {
    if (depth > MAX_DEPTH) return undefined;
    if (type.type === "TSTypeReference" && type.typeName.type === "Identifier") {
      const name = type.typeName.name;
      const query = type.typeArguments?.params[0];
      if (name === "ReturnType" && query?.type === "TSTypeQuery" && query.exprName.type !== "TSImportType") {
        const context = typeNameText(query.exprName);
        const root = context.split(".")[0]!;
        const rb = this.lookup(scope, root);
        return { k: "result", context, source: rb?.k === "import" ? rb.source : undefined, destructured: false };
      }
      const alias = this.typeDecls.get(name);
      return alias && this.typedCallee(alias, scope, depth + 1);
    }
    if (type.type === "TSIndexedAccessType" && type.indexType.type === "TSLiteralType") {
      const literal = type.indexType.literal;
      const method = literal.type === "Literal" && typeof literal.value === "string" ? literal.value : undefined;
      const classes = method === undefined ? [] : this.typeRefNames(type.objectType);
      if (!classes.length) return undefined;
      const rb = this.lookup(scope, classes[0]!);
      return { k: "method", classes, method: method!, source: rb?.k === "import" ? rb.source : undefined };
    }
    return undefined;
  }

  private lookup(scope: Scope, name: string): Binding | undefined {
    for (let s: Scope | undefined = scope; s; s = s.parent) {
      const b = s.vars.get(name);
      if (b) return b;
    }
    return undefined;
  }

  private noteImport(source: string): void {
    const pkg = analyticsPackage(source);
    if (pkg) this.summary.analytics.set(pkg.name, pkg.destination);
    const dest = sdkForPackage(source);
    if (!dest) return;
    this.summary.sdkImports.add(dest);
    if (isServerPackage(source)) this.summary.sdkServer.add(dest);
  }

  // ── Walk ─────────────────────────────────────────────────────────────────

  private visit(node: Node, scope: Scope): void {
    switch (node.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
        this.visitFunction(node, scope, node.id?.name);
        return;
      case "ArrowFunctionExpression":
        this.visitFunction(node, scope, undefined);
        return;
      case "ClassDeclaration":
      case "ClassExpression":
        this.visitClass(node, scope, undefined);
        return;
      case "VariableDeclarator":
        if (node.id.type !== "Identifier") this.visitPatternDefaults(node.id, scope);
        if (node.init) this.visitNamed(node.init, scope, node.id.type === "Identifier" ? node.id.name : undefined, undefined);
        return;
      case "ObjectExpression":
        this.visitObject(node, scope, undefined);
        return;
      case "AssignmentExpression":
        this.visitAssignment(node.left, node.right, scope);
        return;
      case "CallExpression": {
        this.onCall(node, scope);
        const callee = unwrap(node.callee);
        // `this.processors.forEach((p) => p.processEvent(...))`: the callback's parameter is an item of the collection.
        const first = node.arguments[0] && node.arguments[0].type !== "SpreadElement" ? unwrap(node.arguments[0]) : undefined;
        if (callee.type === "MemberExpression" && first && isFunction(first) && ITERATORS.has(memberName(callee) ?? "")) {
          const item = this.elementOf(unwrap(callee.object), scope, 0);
          if (item) {
            this.visit(node.callee, scope);
            this.visitFunction(first, scope, first.type === "FunctionExpression" ? first.id?.name : undefined, undefined, undefined, [item]);
            for (const arg of node.arguments.slice(1)) this.visit(arg, scope);
            return;
          }
        }
        if (callee.type !== "Identifier" || !node.arguments.some((a) => isFunction(a.type === "SpreadElement" ? a : unwrap(a)))) break;
        // `withCapture((capture) => ...)` where `withCapture` declares its callback's parameter types.
        this.visit(node.callee, scope);
        if (node.typeArguments) this.visit(node.typeArguments, scope);
        node.arguments.forEach((arg, i) => this.visitContextual(arg, arg.type === "SpreadElement" ? undefined : this.declaredParamType(callee.name, scope, i), scope));
        return;
      }
      case "JSXOpeningElement": {
        this.onJsx(node, scope);
        const props = node.name.type === "JSXIdentifier" ? this.declaredParamType(node.name.name, scope, 0) : undefined;
        if (!props) break;
        this.visit(node.name, scope);
        for (const attr of node.attributes) {
          const value = attr.type === "JSXAttribute" && attr.value?.type === "JSXExpressionContainer" ? attr.value.expression : undefined;
          if (attr.type !== "JSXAttribute" || attr.name.type !== "JSXIdentifier" || !value || value.type === "JSXEmptyExpression") this.visit(attr, scope);
          else this.visitContextual(value, this.memberType(props, attr.name.name, 0), scope);
        }
        return;
      }
      case "ImportExpression":
        if (node.source.type === "Literal" && typeof node.source.value === "string") this.noteImport(node.source.value);
        break;
      case "ExportDefaultDeclaration":
        this.visitNamed(node.declaration as Expression, scope, "default", undefined);
        return;
      case "BlockStatement":
      case "StaticBlock":
        this.visitStatements(node.body, scope);
        return;
      case "SwitchStatement": {
        this.visit(node.discriminant, scope);
        const inner = this.child(scope);
        this.hoist(node.cases.flatMap((c) => c.consequent), inner);
        for (const c of node.cases) {
          if (c.test) this.visit(c.test, inner);
          for (const s of c.consequent) this.visit(s, inner);
        }
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const inner = this.child(scope);
        const decl = node.type === "ForStatement" ? node.init : node.left;
        // `for (const processor of this.processors)`: each item is what the collection declares it holds.
        const item = node.type === "ForOfStatement" ? this.elementOf(node.right, scope, 0) : undefined;
        if (decl && decl.type === "VariableDeclaration")
          for (const d of decl.declarations)
            if (item && d.id.type === "Identifier") this.bind(inner, d.id.name, { k: "other", types: this.typeRefNames(item), typeNode: item });
            else this.bindPattern(d.id, "other", inner, undefined, []);
        this.visitChildren(node, inner);
        return;
      }
      case "CatchClause": {
        const inner = this.child(scope);
        if (node.param) this.bindPattern(node.param, "other", inner, undefined, []);
        this.visit(node.body, inner);
        return;
      }
      case "TSModuleDeclaration":
        // `namespace Legacy { ... }` runs like a block; `declare module` / `declare namespace` only describe types.
        if (!node.declare && node.body) this.visit(node.body, scope);
        return;
      case "TSModuleBlock":
        this.visitStatements(node.body, scope);
        return;
      case "ImportDeclaration":
        return;
    }
    if (node.type.startsWith("TS") && !TS_EXPRESSIONS.has(node.type)) return;
    this.visitChildren(node, scope);
  }

  private visitChildren(node: Node, scope: Scope): void {
    const keys = visitorKeys[node.type];
    if (!keys) return;
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const c of child) if (c && typeof c === "object" && "type" in c) this.visit(c as Node, scope);
      } else if (child && typeof child === "object" && "type" in child) this.visit(child as Node, scope);
    }
  }

  private visitStatements(body: readonly Node[], scope: Scope): void {
    const inner = body.some(isDeclaration) ? this.child(scope) : scope;
    if (inner !== scope) this.hoist(body, inner);
    for (const stmt of body) this.visit(stmt, inner);
  }

  private visitPatternDefaults(p: BindingPattern, scope: Scope): void {
    if (p.type === "AssignmentPattern") {
      this.visit(p.right, scope);
      this.visitPatternDefaults(p.left, scope);
    } else if (p.type === "ObjectPattern") {
      for (const prop of p.properties) this.visitPatternDefaults(prop.type === "RestElement" ? prop.argument : prop.value, scope);
    } else if (p.type === "ArrayPattern") {
      for (const el of p.elements) if (el) this.visitPatternDefaults(el.type === "RestElement" ? el.argument : el, scope);
    }
  }

  private child(scope: Scope): Scope {
    return { parent: scope, vars: new Map() };
  }

  /** Visit an expression that a parent names: `const x = () => {}`, `{ x() {} }`, `this.x = function () {}`. */
  private visitNamed(node: Node, scope: Scope, name: string | undefined, owner: string | undefined, thisCtx?: ThisCtx): void {
    const inner = unwrap(node as Expression);
    // `const track = useCallback((name) => ..., [])` and `forwardRef(...)` name the function they wrap.
    const fn = isFunction(inner) ? inner : componentOf(inner);
    if (fn) {
      if (fn !== inner && inner.type === "CallExpression") for (const arg of inner.arguments.slice(1)) this.visit(arg, scope);
      // The name callers use: the binding's, except for `export default function name() {}`.
      const own = fn.type === "ArrowFunctionExpression" ? undefined : fn.id?.name;
      this.visitFunction(fn, scope, name === "default" ? (own ?? name) : (name ?? own), owner, thisCtx);
    }
    else if (inner.type === "ObjectExpression") this.visitObject(inner, scope, name);
    else if (inner.type === "ClassExpression" || inner.type === "ClassDeclaration") this.visitClass(inner, scope, name);
    else this.visit(node, scope);
  }

  private visitObject(node: ObjectExpression, scope: Scope, owner: string | undefined): void {
    for (const prop of node.properties) {
      if (prop.type === "SpreadElement") {
        this.visit(prop.argument, scope);
        continue;
      }
      if (prop.computed) this.visit(prop.key as Node, scope);
      const name = keyName(prop.key, prop.computed);
      const value = unwrap(prop.value);
      if (isFunction(value) && value.type === "FunctionExpression")
        this.visitFunction(value, scope, name ?? value.id?.name, owner, { owner });
      else this.visitNamed(prop.value, scope, name, owner);
    }
  }

  private visitAssignment(left: Node, right: Expression, scope: Scope): void {
    const cls = this.thisStack.at(-1)?.cls;
    if (left.type === "MemberExpression" && !left.computed && left.property.type === "Identifier") {
      const target = unwrap(left.object);
      if (target.type === "ThisExpression" && cls) {
        const field = cls.fields.get(left.property.name) ?? { classes: [] };
        field.sdk ??= this.sdkOf(right, scope);
        const v = unwrap(right);
        if (v.type === "NewExpression" && v.callee.type === "Identifier") field.classes.push(v.callee.name);
        field.imported ??= this.importOf(v, scope);
        field.typeNode ??= typedCollection(v);
        cls.fields.set(left.property.name, field);
      }
      this.visit(left.object, scope);
      this.visitNamed(right, scope, left.property.name, exprText(target));
      return;
    }
    this.visit(left, scope);
    // `send = (name) => ...`, also Svelte's `$: send = ...`: the function is called by that name.
    if (left.type === "Identifier") this.visitNamed(right, scope, left.name, undefined);
    else this.visit(right, scope);
  }

  private visitFunction(
    fn: Fn,
    scope: Scope,
    name: string | undefined,
    owner?: string,
    thisCtx?: ThisCtx,
    contextual?: readonly (Node | undefined)[],
  ): void {
    const id = fn.start;
    const ownerTypes = thisCtx?.cls && thisCtx.cls.name === owner && thisCtx.cls.types.length ? thisCtx.cls.types : undefined;
    this.meta.set(id, { name, owner, ownerTypes, display: owner && name ? `${owner}.${name}` : (name ?? "(anonymous)"), sole: soleCall(fn) });
    const inner = this.child(scope);
    this.bindParams(fn, inner, contextual);
    const isArrow = fn.type === "ArrowFunctionExpression";
    if (!isArrow) this.thisStack.push(thisCtx ?? {});
    this.fnStack.push(id);
    const body = fn.body;
    if (body && body.type === "BlockStatement") {
      this.hoist(body.body, inner);
      for (const stmt of body.body) this.visit(stmt, inner);
    } else if (body) this.visit(body, inner);
    this.fnStack.pop();
    if (!isArrow) this.thisStack.pop();
  }

  private visitClass(node: Class, scope: Scope, hint: string | undefined): void {
    const name = node.id?.name ?? hint ?? "(class)";
    for (const d of node.decorators) this.visit(d, scope);
    if (node.superClass) this.visit(node.superClass, scope);
    const types: string[] = [];
    if (node.superClass?.type === "Identifier") types.push(node.superClass.name);
    for (const i of node.implements ?? []) if (i.expression.type === "Identifier") types.push(i.expression.name);
    const ctx: ClassCtx = { name, types, fields: new Map(), pending: [] };
    if (node.id) this.summary.classes.set(name, types);
    const field = (key: string) => {
      const f = ctx.fields.get(key) ?? { classes: [] };
      ctx.fields.set(key, f);
      return f;
    };
    // Field evidence first: methods may use `this.client` before the declaration that types it.
    for (const m of node.body.body) {
      if (m.type === "PropertyDefinition" || m.type === "AccessorProperty") {
        const key = keyName(m.key, m.computed);
        if (key === undefined) continue;
        const f = field(key);
        const types = typeNames(m.typeAnnotation);
        f.classes.push(...types);
        f.typeNode ??= m.typeAnnotation?.typeAnnotation ?? (m.value ? typedCollection(m.value) : undefined);
        f.sdk ??= this.sdkFromTypes(types, scope) ?? (m.value ? this.sdkOf(m.value, scope) : undefined);
        const v = m.value && unwrap(m.value);
        if (v && v.type === "NewExpression" && v.callee.type === "Identifier") f.classes.push(v.callee.name);
        if (v) f.imported ??= this.importOf(v, scope);
      } else if (m.type === "MethodDefinition") {
        const key = keyName(m.key, m.computed);
        if (m.kind === "get" && key !== undefined && m.value.body) {
          const ret = m.value.body.body.find((s) => s.type === "ReturnStatement");
          if (ret?.type === "ReturnStatement" && ret.argument) field(key).sdk ??= this.sdkOf(ret.argument, scope);
        }
        if (m.kind === "constructor")
          for (const p of m.value.params)
            if (p.type === "TSParameterProperty") {
              const param = p.parameter.type === "AssignmentPattern" ? p.parameter.left : p.parameter;
              if (param.type !== "Identifier") continue;
              const types = typeNames(param.typeAnnotation);
              const f = field(param.name);
              f.classes.push(...types);
              f.typeNode ??= param.typeAnnotation?.typeAnnotation;
              f.sdk ??= this.sdkFromTypes(types, scope);
            }
      }
    }
    const thisCtx: ThisCtx = { owner: name, cls: ctx };
    for (const m of node.body.body) {
      if (m.type === "MethodDefinition") {
        for (const d of m.decorators) this.visit(d, scope);
        if (m.computed) this.visit(m.key as Node, scope);
        this.visitFunction(m.value, scope, keyName(m.key, m.computed), name, thisCtx);
      } else if (m.type === "PropertyDefinition" || m.type === "AccessorProperty") {
        for (const d of m.decorators) this.visit(d, scope);
        if (!m.value) continue;
        this.thisStack.push(thisCtx);
        this.visitNamed(m.value, scope, keyName(m.key, m.computed), name, thisCtx);
        this.thisStack.pop();
      } else if (m.type === "StaticBlock") {
        this.thisStack.push(thisCtx);
        this.visit(m, scope);
        this.thisStack.pop();
      }
    }
    for (const p of ctx.pending) {
      const f = ctx.fields.get(p.field);
      if (f?.sdk && isSinkMethod(f.sdk, p.method)) p.rec.target = { k: "sdk", dest: f.sdk, sink: p.method, fn: false };
      else
        p.rec.target = {
          k: "member",
          method: p.method,
          recvText: p.recvText,
          recv: f?.classes.length
            ? { k: "hint", classes: f.classes, context: p.recvText }
            : f?.imported
              ? { k: "import", ...f.imported }
              : { k: "other", context: p.recvText },
        };
    }
  }

  // ── Calls ────────────────────────────────────────────────────────────────

  private onCall(node: CallExpression, scope: Scope): void {
    const callee = unwrap(node.callee);
    let target: Target = { k: "other" };
    let name = "";
    let pendingField: string | undefined;
    if (callee.type === "Identifier") {
      name = callee.name;
      target = this.identTarget(name, scope);
    } else if (callee.type === "MemberExpression") {
      const method = memberName(callee);
      if (method !== undefined) {
        name = method;
        const obj = unwrap(callee.object);
        const recvText = exprText(obj);
        const cls = this.thisStack.at(-1)?.cls;
        if (method === GTAG && isGlobalObject(obj, scope, this)) target = { k: "sdk", dest: "ga4", sink: GTAG, fn: true };
        else if (cls && obj.type === "MemberExpression" && unwrap(obj.object).type === "ThisExpression" && memberName(obj) !== undefined) {
          pendingField = memberName(obj);
          target = { k: "member", method, recvText, recv: { k: "other", context: recvText } };
        } else {
          const dest = this.sdkOf(obj, scope);
          target =
            dest && isSinkMethod(dest, method)
              ? { k: "sdk", dest, sink: method, fn: false }
              : { k: "member", method, recvText, recv: this.receiverOf(obj, scope, recvText) };
        }
      }
    }
    const http = target.k === "sdk" ? undefined : this.httpSink(node, callee, name, scope);
    if (http) target = { k: "http", form: http };
    if (this.options.candidates && target.k !== "sdk" && target.k !== "http") this.noteCandidate(node, callee, name, target, scope);
    const rec = this.record(
      name,
      target,
      node.arguments.length > 0,
      () => ({ at: node.start, callee: exprText(callee), target, args: this.summarizeArgs(node, scope) }),
      this.messaging(node, callee, name, scope),
    );
    if (rec && pendingField !== undefined && target.k === "member")
      this.thisStack.at(-1)!.cls!.pending.push({ rec, method: target.method, field: pendingField, recvText: target.recvText });
  }

  /**
   * `<TrackedButton trackingEvent="x" plan={plan} />` passes its props as one
   * object, so a component that forwards a prop to a sink is a wrapper and
   * its JSX usages are call sites.
   */
  private onJsx(node: JSXOpeningElement, scope: Scope): void {
    if (node.name.type !== "JSXIdentifier" || !/^[A-Z]/.test(node.name.name)) return;
    const name = node.name.name;
    const target = this.identTarget(name, scope);
    this.record(name, target, node.attributes.length > 0, () => {
      const props = new Map<string, Val>();
      const spreads: Val[] = [];
      for (const attr of node.attributes) {
        if (attr.type === "JSXSpreadAttribute") {
          spreads.push(this.summarize(attr.argument, scope, 1));
          continue;
        }
        if (attr.name.type !== "JSXIdentifier") continue;
        const v = attr.value;
        const s = attr.start;
        const e = attr.end;
        if (!v) props.set(attr.name.name, { k: "bool", v: true, s, e });
        else if (v.type === "Literal") props.set(attr.name.name, { k: "str", v: v.value, s: v.start, e: v.end });
        else if (v.type === "JSXExpressionContainer")
          props.set(attr.name.name, v.expression.type === "JSXEmptyExpression" ? { k: "dyn", kind: "unknown", s, e } : this.summarize(v.expression, scope, 1));
        else props.set(attr.name.name, { k: "dyn", kind: "object", s: v.start, e: v.end });
      }
      return { at: node.start, callee: name, target, args: [{ k: "obj", props, spreads, open: false, s: node.start, e: node.end }] };
    });
  }

  /**
   * Keep a call: in "calls" mode when `want` accepts it, in "index" mode
   * when its arguments use a parameter of an enclosing function (a flow).
   */
  private record(name: string, target: Target, hasArgs: boolean, build: () => CallRecord, messaging = false): CallRecord | undefined {
    if (this.options.mode === "calls") {
      if (!name || !this.options.want?.(target, name)) return undefined;
      const rec = build();
      this.summary.calls.push(rec);
      return rec;
    }
    if (!this.fnStack.length || !hasArgs) return undefined;
    const rec = build();
    const ids = new Set<number>();
    for (const a of rec.args) paramFns(a, ids, 0);
    for (const id of ids) {
      if (!looksLikeTracking(this.meta.get(id)?.name)) continue;
      const o = this.outlets.get(id) ?? { messaging: false, other: false };
      if (messaging) o.messaging = true;
      else if (!sendsNothing(rec.callee)) o.other = true;
      this.outlets.set(id, o);
    }
    // In a generated file, a function sending a fixed event without parameters is still a per-event helper.
    if (!ids.size && this.summary.generated) ids.add(this.fnStack.at(-1)!);
    if (!ids.size) return undefined;
    if (this.options.keepFlow && !this.options.keepFlow(rec)) {
      const deferred = (this.summary.deferred ??= { names: new Set(), bound: false });
      for (const n of calledNames(rec.target)) deferred.names.add(n);
      if (boundElsewhere(rec.target)) deferred.bound = true;
      const via = importedVia(rec.target);
      if (via) (deferred.imports ??= new Set()).add(via);
      return rec;
    }
    for (const id of ids) this.fnInfo(id).flows.push(rec);
    return rec;
  }

  private fnInfo(id: number): FnInfo {
    let info = this.summary.fns.get(id);
    if (!info) {
      const meta = this.meta.get(id) ?? { display: "(anonymous)" };
      info = { id, name: meta.name, owner: meta.owner, ownerTypes: meta.ownerTypes, display: meta.display, at: id, flows: [] };
      const defaults = this.paramDefaults.get(id);
      if (defaults) info.defaults = defaults;
      const types = this.paramTypeNames.get(id);
      if (types) info.paramTypes = types;
      if (meta.sole !== undefined) info.sole = meta.sole;
      this.summary.fns.set(id, info);
    }
    return info;
  }

  /**
   * A request to a first-party analytics endpoint ({@link ANALYTICS_URL}): `fetch(url, init)` (the global, or one
   * imported), `navigator.sendBeacon(url, data)` or `client.post(url, data)`, with the URL written in the call or in a
   * constant. Whether its body carries an event is up to the wrappers' reading of it (`Wrappers.httpSpec`).
   */
  private httpSink(node: CallExpression, callee: Expression, name: string, scope: Scope): "init" | "data" | "options" | undefined {
    let form: "init" | "data" | "options";
    if (callee.type === "Identifier" && name === "fetch") {
      const b = this.lookup(scope, name);
      if (b && b.k !== "import") return undefined;
      form = "init";
    } else if (callee.type === "MemberExpression" && name === "sendBeacon") form = "data";
    else if (callee.type === "MemberExpression" && name === "post") form = "options";
    else return undefined;
    const url = node.arguments[0];
    if (!url || url.type === "SpreadElement" || node.arguments.length < 2) return undefined;
    return this.urlText(url, scope, 0).some((t) => ANALYTICS_URL.test(t)) ? form : undefined;
  }

  /** The literal parts of a URL: a string, a template's text, the strings of a `+` concatenation, or a constant's. */
  private urlText(node: Expression, scope: Scope, depth: number): string[] {
    const e = unwrap(node);
    if (depth > 2) return [];
    switch (e.type) {
      case "Literal":
        return typeof e.value === "string" ? [e.value] : [];
      case "TemplateLiteral":
        return e.quasis.map((q) => q.value.cooked ?? q.value.raw);
      case "BinaryExpression":
        return e.operator === "+" ? [...this.urlText(e.left, scope, depth + 1), ...this.urlText(e.right, scope, depth + 1)] : [];
      case "Identifier": {
        const b = this.lookup(scope, e.name);
        return b?.k === "const" && b.init && b.init.type !== "TSEnumDeclaration" && !b.path?.length ? this.urlText(b.init, b.scope, depth + 1) : [];
      }
      default:
        return [];
    }
  }

  /**
   * A call that looks like tracking but may not be recognised: a tracking-like name (`trackEvent`, `logEvent`), or a
   * sending method of an analytics receiver (`platform.analytics.logEvent`), or `track`/`capture` with a multi-word
   * name, never on a logger, router or emitter; and an event-like argument: a string, template or constant first, or
   * an object argument with a `type`/`event`/`name`/`action` key holding one. Calls whose arguments come from the
   * enclosing function's parameters are a wrapper's plumbing, not candidates.
   */
  private noteCandidate(node: CallExpression, callee: Expression, name: string, target: Target, scope: Scope): void {
    // `recordSsoConfigChangeMetric({ action })` records a measurement, not a named event.
    if (!name || node.arguments.length === 0 || METRIC_NAME.test(name)) return;
    const strongName = CANDIDATE_NAME.test(name);
    const word = CANDIDATE_WORD.test(name);
    let receiverText = "";
    let source = "";
    if (callee.type === "MemberExpression") {
      receiverText = exprText(callee.object);
      const last = receiverText.replace(/\(\)$/, "").split(".").pop() ?? "";
      if (OTHER_RECEIVER.test(last)) return;
    }
    const root = rootIdent(callee);
    const rb = root ? this.lookup(scope, root) : undefined;
    if (rb?.k === "import") source = rb.source!;
    const receiver = ANALYTICS_RECEIVER.test(receiverText) || ANALYTICS_RECEIVER.test(source);
    const viaReceiver = receiver && SENDING_METHOD.test(name);
    if (!strongName && !word && !viaReceiver) return;
    // An analytics receiver makes any name-like value evidence; a tracking-like name, a string or an event-registry
    // constant (`trackDotShown(SOURCES.SIDEBAR)` passes a property, not a name); a bare `track`/`capture`, only a
    // multi-word string or a registry constant.
    const strict: Strictness = viaReceiver ? "any" : strongName ? "registry" : "multiword";
    const args = node.arguments.slice(0, MAX_ARGS);
    let found: { arg: number; key?: string } | undefined;
    const first = args[0];
    if (first && first.type !== "SpreadElement" && this.eventLike(first, scope, strict)) found = { arg: 0 };
    else
      for (let i = 0; i < args.length && !found; i++) {
        const a = args[i]!;
        const obj = a.type === "SpreadElement" ? undefined : unwrap(a);
        if (obj?.type !== "ObjectExpression") continue;
        for (const p of obj.properties) {
          if (p.type !== "Property" || p.computed) continue;
          const key = keyName(p.key, false);
          if (key !== undefined && NAME_KEYS.includes(key) && this.eventLike(p.value, scope, strict)) {
            found = { arg: i, key };
            break;
          }
        }
      }
    if (!found) return;
    const bound = this.boundTo(callee, name, scope);
    this.summary.candidates.push({
      at: node.start,
      callee: exprText(callee),
      arg: found.arg,
      ...(found.key !== undefined && { key: found.key }),
      receiver,
      second: found.key === undefined && node.arguments.length > found.arg + 1,
      ...(target.k === "ident" && target.bind.k === "result" && { factory: target.bind.context }),
      ...(bound && { bound }),
    });
  }

  /** What a candidate's callee is bound to, as {@link CandidateBinding} says. */
  private boundTo(callee: Expression, name: string, scope: Scope): CandidateBinding | undefined {
    if (callee.type === "Identifier") {
      const b = this.lookup(scope, name);
      // Not declared here, or a variable assigned a function later (`$: send = (...) => ...`): the function of that name.
      if (!b || b.k === "let") return { key: name };
      if (b.k === "fn") return { key: `#${b.fnNode!.start}` };
      return b.k === "import" ? { source: b.source!, imported: b.imported! } : undefined;
    }
    if (callee.type !== "MemberExpression") return undefined;
    const obj = unwrap(callee.object);
    if (obj.type === "ThisExpression") {
      const owner = this.thisStack.at(-1)?.owner;
      return owner ? { key: `${owner}.${name}` } : undefined;
    }
    const b = obj.type === "Identifier" ? this.lookup(scope, obj.name) : undefined;
    return b?.k === "import" ? { source: b.source!, imported: b.imported!, method: name } : undefined;
  }

  /**
   * Whether a call hands what it is given to another window or to a handler rather than sending it: `postMessage`,
   * `dispatchEvent`, or an optional call of a handler the code keeps, which may not be registered: a variable
   * (`previewEventHandler?.(name)`) or a field (`this.onEvent?.(name)`) named like one. A function the caller passes in
   * (`capture: ReturnType<typeof useCapture>`, `props.onTrack`), an import, a global or client's method
   * (`window.tracker?.(name)`, `sdk.client?.logEvent?.(name)`) or a local copy of one (`const send = umami?.track`)
   * may well send, so calling it is not.
   */
  private messaging(node: CallExpression, callee: Expression, name: string, scope: Scope): boolean {
    if (this.options.mode !== "index") return false;
    if (callee.type === "MemberExpression" && MESSAGE_METHODS.has(name)) return true;
    if (!node.optional || !HANDLER_NAME.test(name)) return false;
    if (callee.type === "Identifier") {
      const k = this.lookup(scope, name)?.k;
      return k === "const" || k === "let";
    }
    return callee.type === "MemberExpression" && unwrap(callee.object).type === "ThisExpression";
  }

  /**
   * Whether an argument reads as an event name: a string, a template with text, a member of a constant, an import or an
   * unknown global (`EVENTS.SIGNED_UP`), a constant holding a string; never a parameter, a call result or other value.
   * See {@link Strictness} for what each level accepts.
   */
  private eventLike(node: Node, scope: Scope, strict: Strictness): boolean {
    const e = isExpression(node) ? unwrap(node) : undefined;
    if (!e) return false;
    switch (e.type) {
      case "Literal":
        return typeof e.value === "string" && looksLikeName(e.value) && (strict !== "multiword" || MULTIWORD.test(e.value));
      case "TemplateLiteral":
        return strict !== "multiword" && e.quasis.some((q) => /[A-Za-z]/.test(q.value.cooked ?? q.value.raw));
      case "MemberExpression": {
        const root = rootIdent(e);
        if (!root || e.computed) return false;
        const b = this.lookup(scope, root);
        if (b && b.k !== "import" && b.k !== "const" && b.k !== "class") return false;
        return strict === "any" || REGISTRY.test(exprText(e.object));
      }
      case "Identifier": {
        const b = this.lookup(scope, e.name);
        if (b?.k === "import") return strict === "any" || REGISTRY.test(`${e.name} ${b.source}`);
        const init = b?.k === "const" && b.init && b.init.type !== "TSEnumDeclaration" ? unwrap(b.init) : undefined;
        return strict !== "multiword" && init?.type === "Literal" && typeof init.value === "string" && looksLikeName(init.value);
      }
      default:
        return false;
    }
  }

  private identTarget(name: string, scope: Scope): Target {
    const b = this.lookup(scope, name);
    if (!b) return name === GTAG ? { k: "sdk", dest: "ga4", sink: GTAG, fn: true } : { k: "ident", name, bind: { k: "free" } };
    let bind: IdentBind = { k: "other" };
    switch (b.k) {
      case "import": {
        const dest = sdkForPackage(b.source!);
        if (dest && isSinkFunction(dest, b.imported!)) return { k: "sdk", dest, sink: b.imported!, fn: true };
        bind = { k: "import", source: b.source!, imported: b.imported! };
        break;
      }
      case "fn":
        bind = { k: "local", fnId: b.fnNode!.start };
        break;
      case "param":
        // `capture: ReturnType<typeof usePostHogCapture>` or `capture: ServerPosthog["capture"]`.
        bind = (b.typeNode && this.typedCallee(b.typeNode, b.scope)) ?? bind;
        break;
      case "const":
      case "let": {
        const init = b.init && b.init.type !== "TSEnumDeclaration" ? unwrapAwait(b.init) : undefined;
        if (init?.type === "CallExpression") {
          const fn = unwrap(init.callee);
          const root = rootIdent(fn);
          const rb = root ? this.lookup(b.scope, root) : undefined;
          bind = { k: "result", context: exprText(fn), source: rb?.k === "import" ? rb.source : undefined, destructured: !!b.path?.length };
        } else if (init?.type === "MemberExpression") bind = { k: "result", context: exprText(init), destructured: !!b.path?.length };
        break;
      }
    }
    return { k: "ident", name, bind };
  }

  private receiverOf(obj: Expression, scope: Scope, recvText: string): Receiver {
    if (obj.type === "ThisExpression") return { k: "this", owner: this.thisStack.at(-1)?.owner };
    if (obj.type === "NewExpression" && obj.callee.type === "Identifier") return { k: "hint", classes: [obj.callee.name], context: recvText };
    // `this.handlers.get(kind)?.handle(...)` and `this.handlers[kind].handle(...)`: an item of a typed collection.
    const getter = obj.type === "CallExpression" && obj.arguments.length === 1 ? unwrap(obj.callee) : undefined;
    const keyed =
      getter?.type === "MemberExpression" && memberName(getter) === "get"
        ? getter.object
        : obj.type === "MemberExpression" && obj.computed
          ? obj.object
          : undefined;
    const item = keyed && this.elementOf(keyed, scope, 0);
    if (item) {
      const classes = this.typeRefNames(item);
      if (classes.length) return { k: "hint", classes, context: recvText };
    }
    if (obj.type === "CallExpression") {
      // `getServerPosthog().capture(...)`: the factory's module (or, for a local factory, what it returns) says what this is.
      const fn = unwrap(obj.callee);
      const fb = fn.type === "Identifier" ? this.lookup(scope, fn.name) : undefined;
      if (fb?.k === "import") return { k: "other", context: recvText, source: fb.source, imported: fb.imported };
      const classes = fb?.k === "fn" && fb.fnNode ? this.returnedClasses(fb.fnNode, []) : [];
      return classes.length ? { k: "hint", classes, context: recvText } : { k: "other", context: recvText };
    }
    if (obj.type !== "Identifier") return { k: "other", context: recvText };
    const b = this.lookup(scope, obj.name);
    if (!b) return { k: "other", context: recvText };
    if (b.k === "import") return { k: "import", source: b.source!, imported: b.imported! };
    const init = b.init && b.init.type !== "TSEnumDeclaration" ? unwrapAwait(b.init) : undefined;
    // A module-level const holding a factory's result (`const client = getClient()`) is typed by the factory, like a local one.
    const factoryCall = init?.type === "CallExpression" && unwrap(init.callee).type === "Identifier" && !PASS_THROUGH.test(exprText(init.callee));
    if (b.top && (b.k === "const" || b.k === "class" || b.k === "fn") && !factoryCall) return { k: "local", name: obj.name };
    const classes = [...(b.types ?? [])];
    let context = recvText;
    let source: string | undefined;
    let imported: string | undefined;
    if (init?.type === "NewExpression" && init.callee.type === "Identifier") classes.push(init.callee.name);
    else if (init?.type === "CallExpression") {
      const fn = unwrap(init.callee);
      context = `${exprText(fn)} ${recvText}`;
      const root = rootIdent(fn);
      const rb = root ? this.lookup(b.scope, root) : undefined;
      if (rb?.k === "import") source = rb.source;
      // `const c = getClient()` with `getClient` imported: what it returns is read in its module.
      if (rb?.k === "import" && fn.type === "Identifier" && !b.path?.length) imported = rb.imported;
      // Singletons: `const a = Analytics.getInstance()`.
      if (fn.type === "MemberExpression" && root && /^[A-Z]/.test(root)) classes.push(root);
      // A local factory: `const { instance } = buildTelemetry()` where it returns `{ instance: new Telemetry() }`.
      if (fn.type === "Identifier" && rb?.k === "fn" && rb.fnNode) classes.push(...this.returnedClasses(rb.fnNode, b.path ?? []));
    }
    return classes.length ? { k: "hint", classes, context, source, imported } : { k: "other", context, source, imported };
  }

  private summarizeArgs(node: CallExpression, scope: Scope): Val[] {
    return node.arguments.slice(0, MAX_ARGS).map((a) =>
      a.type === "SpreadElement" ? { k: "spread", val: this.summarize(a.argument, scope, 0), s: a.start, e: a.end } : this.summarize(a, scope, 0),
    );
  }

  // ── SDK evidence ─────────────────────────────────────────────────────────

  /** Which SDK an expression evaluates to, from imports, globals, `new`, type annotations and initialisers. */
  private sdkOf(node: Expression, scope: Scope, depth = 0): Destination | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const e = unwrapAwait(node);
    switch (e.type) {
      case "Identifier": {
        const b = this.lookup(scope, e.name);
        if (!b) return sdkForGlobal(e.name);
        if (b.k === "import") return sdkForPackage(b.source!);
        return this.bindingSdk(b, depth);
      }
      case "MemberExpression": {
        const obj = unwrap(e.object);
        const prop = memberName(e);
        if (prop === undefined) return undefined;
        if (isGlobalObject(obj, scope, this)) return sdkForGlobal(prop);
        if (prop === "default" || prop === "instance" || prop === "client") return this.sdkOf(obj, scope, depth + 1);
        return undefined;
      }
      case "CallExpression": {
        const callee = unwrap(e.callee);
        if (callee.type === "MemberExpression") return this.sdkOf(callee.object, scope, depth + 1);
        if (callee.type === "Identifier") {
          const b = this.lookup(scope, callee.name);
          if (b?.k === "fn" && b.fnNode) return this.returnsSdk(b.fnNode, depth);
          return this.sdkOf(callee, scope, depth + 1);
        }
        return undefined;
      }
      case "NewExpression":
        return this.sdkOf(e.callee, scope, depth + 1);
      // `const dl = (window.dataLayer = window.dataLayer || [])`: the assigned global.
      case "AssignmentExpression":
        return (e.left.type === "MemberExpression" || e.left.type === "Identifier" ? this.sdkOf(e.left, scope, depth + 1) : undefined) ?? this.sdkOf(e.right, scope, depth + 1);
      case "ConditionalExpression":
        return this.sdkOf(e.consequent, scope, depth + 1) ?? this.sdkOf(e.alternate, scope, depth + 1);
      case "LogicalExpression":
        return this.sdkOf(e.left, scope, depth + 1) ?? this.sdkOf(e.right, scope, depth + 1);
      case "ImportExpression":
        return e.source.type === "Literal" && typeof e.source.value === "string" ? sdkForPackage(e.source.value) : undefined;
      default:
        return undefined;
    }
  }

  /** Which SDK a variable or parameter holds, from its type annotation or initialiser. */
  private bindingSdk(b: Binding, depth = 0): Destination | undefined {
    if (b.k !== "const" && b.k !== "let" && b.k !== "param") return undefined;
    if (b.sdk !== undefined) return b.sdk ?? undefined;
    b.sdk = null;
    let dest = this.sdkFromTypes(b.types ?? [], b.scope);
    // `const { default: posthog } = await import("posthog-js")` keeps the SDK; other destructured keys don't.
    const whole = !b.path?.length || (b.path.length === 1 && b.path[0] === "default");
    if (!dest && b.init && b.init.type !== "TSEnumDeclaration" && whole) dest = this.sdkOf(b.init, b.scope, depth + 1);
    b.sdk = dest ?? null;
    return dest;
  }

  /** The import an expression names directly, e.g. a class field `private client = posthog`. */
  private importOf(node: Expression, scope: Scope): { source: string; imported: string } | undefined {
    if (node.type !== "Identifier") return undefined;
    const b = this.lookup(scope, node.name);
    return b?.k === "import" ? { source: b.source!, imported: b.imported! } : undefined;
  }

  /** {@link returnedClasses}, also following module-level instances: `() => shared` after `const shared = new Telemetry()`. */
  private returnedClasses(fn: Fn, path: readonly string[]): string[] {
    return returnedClasses(fn, path, (name) => {
      const b = this.module.vars.get(name);
      return b?.k === "const" && b.init && b.init.type !== "TSEnumDeclaration" && !b.path?.length ? b.init : undefined;
    });
  }

  /** A module-level helper like `getClient = () => client` whose returned value is an SDK client. */
  private returnsSdk(fn: Fn, depth: number): Destination | undefined {
    const body = fn.body;
    if (!body) return undefined;
    if (body.type !== "BlockStatement") return this.sdkOf(body, this.module, depth + 1);
    for (const stmt of body.body)
      if (stmt.type === "ReturnStatement" && stmt.argument) {
        const dest = this.sdkOf(stmt.argument, this.module, depth + 1);
        if (dest) return dest;
      }
    return undefined;
  }

  private sdkFromTypes(types: readonly string[], scope: Scope): Destination | undefined {
    for (const t of types) {
      const b = this.lookup(scope, t);
      if (b?.k === "import") {
        const dest = sdkForPackage(b.source!);
        if (dest) return dest;
      }
    }
    return undefined;
  }

  isFree(name: string, scope: Scope): boolean {
    return !this.lookup(scope, name);
  }

  // ── Values ───────────────────────────────────────────────────────────────

  private summarize(node: Expression, scope: Scope, depth: number): Val {
    const s = node.start;
    const e = node.end;
    if (depth > MAX_DEPTH) return { k: "dyn", kind: "unknown", s, e };
    switch (node.type) {
      case "Literal": {
        const v = node.value;
        // Kept summaries hold prompts, SQL and inlined data as "some string": no event name is that long.
        if (typeof v === "string") return v.length > MAX_STRING && this.options.mode === "index" ? { k: "dyn", kind: "string", s, e } : { k: "str", v, s, e };
        if (typeof v === "number") return { k: "num", v, s, e };
        if (typeof v === "boolean") return { k: "bool", v, s, e };
        if (v === null && !("regex" in node && node.regex)) return { k: "null", s, e };
        return { k: "dyn", kind: "unknown", s, e };
      }
      case "TemplateLiteral": {
        const quasis = node.quasis.map((q) => q.value.cooked ?? q.value.raw);
        if (this.options.mode === "index" && quasis.reduce((n, q) => n + q.length, 0) > MAX_STRING) return { k: "dyn", kind: "string", s, e };
        if (!node.expressions.length) return { k: "str", v: quasis[0] ?? "", s, e };
        return { k: "tpl", quasis, exprs: node.expressions.map((x) => this.summarize(x, scope, depth + 1)), s, e };
      }
      case "BinaryExpression": {
        if (node.operator === "+") {
          const parts: Val[] = [];
          const flatten = (x: Expression): void => {
            const u = unwrap(x);
            if (u.type === "BinaryExpression" && u.operator === "+") {
              flatten(u.left);
              flatten(u.right);
            } else parts.push(this.summarize(u, scope, depth + 1));
          };
          flatten(node);
          if (parts.some((p) => p.k === "str" || p.k === "tpl")) return { k: "concat", parts, s, e };
          return { k: "dyn", kind: "unknown", s, e };
        }
        const kind = /^(==|!=|===|!==|<|>|<=|>=|instanceof|in)$/.test(node.operator) ? "boolean" : "number";
        return { k: "dyn", kind, s, e };
      }
      case "Identifier":
        return this.identVal(node.name, scope, s, e);
      case "ThisExpression":
        return { k: "this", path: [], s, e };
      case "MemberExpression":
        return this.memberVal(node, scope);
      case "ObjectExpression": {
        const props = new Map<string, Val>();
        const spreads: Val[] = [];
        let open = false;
        for (const p of node.properties) {
          if (p.type === "SpreadElement") {
            spreads.push(this.summarize(p.argument, scope, depth + 1));
            continue;
          }
          const key = keyName(p.key, p.computed);
          if (key === undefined) {
            open = true;
            continue;
          }
          props.set(key, p.method || p.kind !== "init" ? { k: "fn", id: p.value.start, s: p.value.start, e: p.value.end } : this.summarize(p.value, scope, depth + 1));
        }
        return { k: "obj", props, spreads, open, s, e };
      }
      case "ArrayExpression":
        return { k: "arr", s, e };
      case "ConditionalExpression":
        return { k: "alt", options: [this.summarize(node.consequent, scope, depth + 1), this.summarize(node.alternate, scope, depth + 1)], s, e };
      case "LogicalExpression":
        return { k: "alt", options: [this.summarize(node.left, scope, depth + 1), this.summarize(node.right, scope, depth + 1)], s, e };
      case "UnaryExpression":
        if (node.operator === "!" || node.operator === "delete") return { k: "dyn", kind: "boolean", s, e };
        if (node.operator === "typeof") return { k: "dyn", kind: "string", s, e };
        if ((node.operator === "-" || node.operator === "+") && node.argument.type === "Literal" && typeof node.argument.value === "number")
          return { k: "num", v: node.operator === "-" ? -node.argument.value : node.argument.value, s, e };
        return { k: "dyn", kind: node.operator === "void" ? "unknown" : "number", s, e };
      case "UpdateExpression":
        return { k: "dyn", kind: "number", s, e };
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return { k: "fn", id: node.start, s, e };
      case "NewExpression":
        return node.callee.type === "Identifier" ? { k: "new", cls: node.callee.name, s, e } : { k: "dyn", kind: "object", s, e };
      case "CallExpression": {
        const arg = node.arguments[0];
        const callee = exprText(unwrap(node.callee));
        if (node.arguments.length === 1 && arg && arg.type !== "SpreadElement" && PASS_THROUGH.test(callee)) {
          const inner = this.summarize(arg, scope, depth + 1);
          if (unwrapVal(inner).k === "obj") return inner;
        }
        const component = componentOf(node);
        if (component) return { k: "fn", id: component.start, s, e };
        // `body: JSON.stringify({ event, properties })`: a string, sending the keys of the value it serialises.
        if (callee === "JSON.stringify" && arg && arg.type !== "SpreadElement") return { k: "dyn", kind: "string", s, e, json: this.summarize(arg, scope, depth + 1) };
        // `transform(row)` where `transform` is a parameter: the caller's function decides the value.
        const fn = unwrap(node.callee);
        const fb = fn.type === "Identifier" ? this.lookup(scope, fn.name) : undefined;
        if (fb?.k === "param" && !fb.top) return { k: "dyn", kind: "unknown", s, e, relay: "callback" };
        // `this.queue.shift()`: an event queued earlier (by the wrapper's own calls, already reported) being replayed.
        if (fn.type === "MemberExpression" && /^(shift|pop)$/.test(memberName(fn) ?? "")) {
          const queue = unwrap(fn.object);
          if (queue.type === "MemberExpression" && unwrap(queue.object).type === "ThisExpression") return { k: "dyn", kind: "unknown", s, e, relay: "queue" };
        }
        return { k: "dyn", kind: "unknown", s, e };
      }
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
      case "ParenthesizedExpression":
      case "ChainExpression":
        return this.summarize(node.expression, scope, depth);
      default:
        return { k: "dyn", kind: "unknown", s, e };
    }
  }

  private identVal(name: string, scope: Scope, s: number, e: number): Val {
    const b = this.lookup(scope, name);
    if (!b) return { k: "dyn", kind: "unknown", s, e };
    if (b.top) return b.k === "let" || b.k === "other" || b.k === "param" ? { k: "dyn", kind: "unknown", s, e } : { k: "ref", root: name, path: [], s, e };
    switch (b.k) {
      case "param":
        return b.param!.rest
          ? { k: "rest", fn: b.param!.fn, index: b.param!.index, s, e }
          : { k: "param", fn: b.param!.fn, index: b.param!.index, path: b.param!.path, s, e };
      case "const":
        return { k: "local", val: this.constVal(b), s, e };
      case "fn":
        return { k: "fn", id: b.fnNode!.start, s, e };
      default:
        return { k: "dyn", kind: "unknown", s, e };
    }
  }

  private memberVal(node: Expression & { type: "MemberExpression" }, scope: Scope): Val {
    const s = node.start;
    const e = node.end;
    const path: string[] = [];
    let cur: Expression = node;
    while (cur.type === "MemberExpression") {
      const key = memberName(cur);
      if (key === undefined) return { k: "dyn", kind: "unknown", s, e };
      path.unshift(key);
      cur = unwrap(cur.object);
    }
    if (cur.type === "ThisExpression") return { k: "this", path, s, e };
    if (cur.type !== "Identifier") return { k: "dyn", kind: "unknown", s, e };
    const b = this.lookup(scope, cur.name);
    // A member of an unknown global (`EVENTS.X` with no declaration) is still a reference, just unresolvable.
    if (!b) return { k: "unres", s, e };
    const root = this.identVal(cur.name, scope, cur.start, cur.end);
    if (root.k === "dyn" && b.k !== "const") return { k: "dyn", kind: "unknown", s, e };
    const resolved = selectPath(root, path, s, e);
    return resolved.k === "local" || resolved.k === "ref" || resolved.k === "param" || resolved.k === "unres"
      ? resolved
      : { k: "local", val: resolved, s, e };
  }

  private constVal(b: Binding): Val {
    if (b.val) return b.val;
    const init = b.init;
    if (!init || b.val === null) return { k: "dyn", kind: "unknown", s: 0, e: 0 };
    b.val = null;
    let val = init.type === "TSEnumDeclaration" ? this.enumVal(init, b.scope) : this.summarize(init, b.scope, 1);
    if (b.path?.length) val = selectPath(val, b.path, init.start, init.end);
    b.val = val;
    return val;
  }

  private enumVal(node: TSEnumDeclaration, scope: Scope): Val {
    const props = new Map<string, Val>();
    let next = 0;
    for (const m of node.body.members) {
      const key = m.id.type === "Identifier" ? m.id.name : m.id.type === "Literal" ? m.id.value : undefined;
      if (key === undefined) continue;
      if (m.initializer) {
        const v = this.summarize(m.initializer, scope, 1);
        props.set(key, v);
        next = v.k === "num" ? v.v + 1 : Number.NaN;
      } else {
        props.set(key, Number.isNaN(next) ? { k: "dyn", kind: "number", s: m.start, e: m.end } : { k: "num", v: next, s: m.start, e: m.end });
        next++;
      }
    }
    return { k: "obj", props, spreads: [], open: false, s: node.start, e: node.end, enum: true };
  }

  // ── Module surface ───────────────────────────────────────────────────────

  private collectTop(): void {
    for (const [name, b] of this.module.vars) {
      let top: TopBinding;
      switch (b.k) {
        case "import":
          top = { k: "import", source: b.source!, imported: b.imported! };
          break;
        case "fn": {
          top = { k: "fn", id: b.fnNode!.start };
          const classes = this.returnedClasses(b.fnNode!, []);
          const sdk = this.returnsSdk(b.fnNode!, 0);
          if (classes.length || sdk) this.summary.returns.set(b.fnNode!.start, { classes, sdk, server: !!sdk && this.summary.sdkServer.has(sdk) });
          break;
        }
        case "class":
          top = { k: "class" };
          break;
        case "const":
        case "let": {
          // An exported client (`export const posthog = new PostHog(key)`) is recognised where it is imported.
          // Constants that are plain data keep their value even when typed with an SDK type.
          const val = b.k === "const" ? this.constVal(b) : undefined;
          const data = val && ["str", "tpl", "concat", "num", "bool", "null", "obj", "arr", "fn"].includes(unwrapVal(val).k);
          const dest = data ? undefined : this.bindingSdk(b);
          if (dest) top = { k: "const", val: { k: "sdk", dest, server: this.summary.sdkServer.has(dest), s: 0, e: 0 } };
          else top = val ? { k: "const", val } : { k: "var" };
          break;
        }
        default:
          top = { k: "var" };
      }
      this.summary.top.set(name, top);
    }
  }

  private collectExports(body: Statement[]): void {
    const { exports, top } = this.summary;
    const setDefault = (node: Node): void => {
      const d = unwrap(node as Expression);
      if (d.type === "Identifier") exports.set("default", { k: "local", name: d.name });
      else if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && d.id) exports.set("default", { k: "local", name: d.id.name });
      else {
        top.set(
          "default",
          isFunction(d) ? { k: "fn", id: d.start } : d.type === "ClassDeclaration" || d.type === "ClassExpression" ? { k: "class" } : { k: "const", val: this.summarize(d, this.module, 0) },
        );
        exports.set("default", { k: "local", name: "default" });
      }
    };
    for (const stmt of body) {
      switch (stmt.type) {
        case "ExportNamedDeclaration": {
          // `export declare const X = "..."` and `export declare enum` (a package's .d.ts) count as "type" exports,
          // but hold values; type aliases and interfaces don't.
          const d = stmt.declaration;
          const declaredValue = d?.type === "TSEnumDeclaration" || (d?.type === "VariableDeclaration" && d.declarations.some((x) => x.init));
          if (stmt.exportKind === "type" && !declaredValue) break;
          if (stmt.declaration) for (const n of declaredNames(stmt.declaration)) exports.set(n, { k: "local", name: n });
          for (const spec of stmt.specifiers) {
            if (spec.exportKind === "type") continue;
            const exported = moduleExportName(spec.exported);
            const local = moduleExportName(spec.local);
            const entry: ExportEntry = stmt.source ? { k: "reexport", source: stmt.source.value, imported: local } : { k: "local", name: local };
            exports.set(exported, entry);
          }
          break;
        }
        case "ExportAllDeclaration":
          if (stmt.exportKind === "type") break;
          if (stmt.exported) exports.set(moduleExportName(stmt.exported), { k: "ns", source: stmt.source.value });
          else this.summary.stars.push(stmt.source.value);
          break;
        case "ExportDefaultDeclaration":
          setDefault(stmt.declaration);
          break;
        case "TSExportAssignment":
          setDefault(stmt.expression);
          break;
        case "ExpressionStatement": {
          // CommonJS: `module.exports = {...}` and `exports.name = ...`.
          const x = stmt.expression;
          if (x.type !== "AssignmentExpression" || x.operator !== "=" || x.left.type !== "MemberExpression") break;
          const left = exprText(x.left);
          if (left === "module.exports") setDefault(x.right);
          else {
            const m = /^(?:module\.)?exports\.(\w+)$/.exec(left);
            if (m) {
              const local = `exports.${m[1]}`;
              top.set(local, isFunction(unwrap(x.right)) ? { k: "fn", id: unwrap(x.right).start } : { k: "const", val: this.summarize(x.right, this.module, 0) });
              exports.set(m[1]!, { k: "local", name: local });
            }
          }
          break;
        }
      }
    }
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

function isExpression(node: Node): node is Expression {
  return node.type !== "SpreadElement" && node.type !== "JSXEmptyExpression";
}

function isFunction(node: Node): node is Fn {
  return node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression" || node.type === "FunctionDeclaration";
}

/** `forwardRef(function Button(props) {...})` is still that component; `useCallback(fn, deps)` is `fn`. */
function componentOf(node: Expression): Fn | undefined {
  if (node.type !== "CallExpression" || !FUNCTION_WRAPPERS.test(exprText(node.callee))) return undefined;
  const arg = node.arguments[0];
  if (!arg || arg.type === "SpreadElement") return undefined;
  const fn = unwrap(arg);
  return isFunction(fn) ? fn : undefined;
}

/** The call a function's body consists of: `(p) => track("X", p)`, `{ return track("X", p); }`, `{ await track(...) }`. */
function soleCall(fn: Fn): number | undefined {
  const body = fn.body;
  if (!body) return undefined;
  let expr: Expression | null | undefined;
  if (body.type !== "BlockStatement") expr = body;
  else if (body.body.length === 1) {
    const stmt = body.body[0]!;
    expr = stmt.type === "ExpressionStatement" ? stmt.expression : stmt.type === "ReturnStatement" ? stmt.argument : undefined;
  }
  if (!expr) return undefined;
  let e = unwrapAwait(expr);
  if (e.type === "UnaryExpression" && e.operator === "void") e = unwrapAwait(e.argument);
  return e.type === "CallExpression" ? e.start : undefined;
}

/** A function name a candidate wrapper could be called by (see `noteCandidate`). */
function looksLikeTracking(name: string | undefined): boolean {
  return !!name && (CANDIDATE_NAME.test(name) || CANDIDATE_WORD.test(name));
}

/**
 * Calls that send nothing anywhere: a log message mentioning a name (`console.error`, `logger.warn`, `this.log.info`),
 * or serialising it for the call around (`postMessage(JSON.stringify({ name }))`).
 */
function sendsNothing(callee: string): boolean {
  return callee === "JSON.stringify" || /(?:^|\.)(?:console|logger|log)\.\w+$/i.test(callee);
}

/** A string that could be an event name: short, starting with a letter, words and separators only; not a URL or path. */
function looksLikeName(s: string): boolean {
  return /^[A-Za-z$][\w $:.#/-]{1,119}$/.test(s) && !/^(?:https?|mailto|data):|\/\/|\s\s|\s$/.test(s);
}

function isDeclaration(node: Node): boolean {
  return (
    node.type === "VariableDeclaration" ||
    node.type === "FunctionDeclaration" ||
    node.type === "ClassDeclaration" ||
    node.type === "TSEnumDeclaration"
  );
}

/** A collection created with its item type spelled out, `new Map<string, Handler>()`: read like a declared type. */
function typedCollection(init: Expression): Node | undefined {
  const e = unwrap(init);
  return e.type === "NewExpression" && e.typeArguments && e.callee.type === "Identifier" && (ONE_ITEM_TYPES.has(e.callee.name) || KEYED_ITEM_TYPES.has(e.callee.name))
    ? e
    : undefined;
}

/** Drop TypeScript-only wrappers and parentheses. */
export function unwrap(node: Expression): Expression {
  let n = node;
  for (;;) {
    switch (n.type) {
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
      case "ParenthesizedExpression":
      case "ChainExpression":
        n = n.expression as Expression;
        continue;
      default:
        return n;
    }
  }
}

function unwrapAwait(node: Expression): Expression {
  const n = unwrap(node);
  return n.type === "AwaitExpression" ? unwrap(n.argument) : n;
}

function unwrapVal(v: Val): Val {
  return v.k === "local" ? unwrapVal(v.val) : v;
}

function requireSource(init: Expression): string | undefined {
  if (init.type !== "CallExpression" || init.callee.type !== "Identifier" || init.callee.name !== "require") return undefined;
  const arg = init.arguments[0];
  return arg && arg.type === "Literal" && typeof arg.value === "string" ? arg.value : undefined;
}

function keyName(key: PropertyKey, computed: boolean): string | undefined {
  if (key.type === "Identifier" && !computed) return key.name;
  if (key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number")) return String(key.value);
  if (key.type === "TemplateLiteral" && !key.expressions.length) return key.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

function memberName(node: Expression & { type: "MemberExpression" }): string | undefined {
  if (!node.computed) return node.property.type === "Identifier" ? node.property.name : undefined;
  const p = node.property;
  return p.type === "Literal" && typeof p.value === "string" ? p.value : undefined;
}

function moduleExportName(n: { type: string; name?: string; value?: unknown }): string {
  return n.type === "Literal" ? String(n.value) : (n.name ?? "");
}

function patternName(p: BindingPattern): string | undefined {
  if (p.type === "Identifier") return p.name;
  if (p.type === "AssignmentPattern") return patternName(p.left);
  return undefined;
}

function declaredNames(decl: Node): string[] {
  switch (decl.type) {
    case "VariableDeclaration":
      return decl.declarations.flatMap((d) => patternNames(d.id));
    case "FunctionDeclaration":
    case "ClassDeclaration":
      return decl.id ? [decl.id.name] : [];
    case "TSEnumDeclaration":
      return [decl.id.name];
    default:
      return [];
  }
}

function patternNames(p: BindingPattern): string[] {
  switch (p.type) {
    case "Identifier":
      return [p.name];
    case "AssignmentPattern":
      return patternNames(p.left);
    case "ObjectPattern":
      return p.properties.flatMap((prop) => patternNames(prop.type === "RestElement" ? prop.argument : prop.value));
    case "ArrayPattern":
      return p.elements.flatMap((el) => (el ? patternNames(el.type === "RestElement" ? el.argument : el) : []));
    default:
      return [];
  }
}

/**
 * Classes a function returns instances of, at `path` into its result:
 * `() => new Telemetry()`, or `{ instance }` after `const instance = new Telemetry()`.
 * Reads the function's own body only (not nested functions), without following calls.
 */
export function returnedClasses(fn: Fn, path: readonly string[], outer?: (name: string) => Expression | undefined): string[] {
  const body = fn.body;
  if (!body) return [];
  const returned: Expression[] = [];
  const declared = new Map<string, Expression>();
  const walk = (node: Node, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    if (isFunction(node)) return;
    if (node.type === "ReturnStatement") {
      if (node.argument) returned.push(node.argument);
      return;
    }
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) declared.set(node.id.name, node.init);
    const keys = visitorKeys[node.type];
    if (!keys) return;
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const c of child) if (c && typeof c === "object" && "type" in c) walk(c as Node, depth + 1);
      } else if (child && typeof child === "object" && "type" in child) walk(child as Node, depth + 1);
    }
  };
  if (body.type === "BlockStatement") for (const stmt of body.body) walk(stmt, 0);
  else returned.push(body);
  // Parameters shadow module-level names: `(client) => client` returns what the caller passed.
  const params = new Set((fn.params as ParamPattern[]).flatMap((p) => patternNames((p.type === "TSParameterProperty" ? p.parameter : p.type === "RestElement" ? p.argument : p) as BindingPattern)));
  const classes = new Set<string>();
  const resolve = (expr: Expression, rest: readonly string[], depth: number): void => {
    if (depth > MAX_DEPTH) return;
    const e = unwrapAwait(expr);
    if (e.type === "Identifier") {
      const init = declared.get(e.name) ?? (params.has(e.name) ? undefined : outer?.(e.name));
      if (init) resolve(init, rest, depth + 1);
    } else if (!rest.length) {
      if (e.type === "NewExpression" && e.callee.type === "Identifier") classes.add(e.callee.name);
    } else if (e.type === "ObjectExpression") {
      for (const p of e.properties)
        if (p.type === "Property" && keyName(p.key, p.computed) === rest[0]) resolve(p.value, rest.slice(1), depth + 1);
    }
  };
  for (const r of returned) resolve(r, path, 0);
  return [...classes];
}

/** `a.b.c` for a type name or `typeof` query. */
function typeNameText(name: Node): string {
  if (name.type === "Identifier") return name.name;
  if (name.type === "TSQualifiedName") return `${typeNameText(name.left)}.${name.right.name}`;
  return "this";
}

function typeNames(annotation: TSTypeAnnotation | null | undefined): string[] {
  if (!annotation) return [];
  const out: string[] = [];
  const visit = (t: Node): void => {
    if (t.type === "TSTypeReference") {
      let name: Node = t.typeName;
      while (name.type === "TSQualifiedName") name = name.left;
      if (name.type === "Identifier") out.push(name.name);
    } else if (t.type === "TSUnionType" || t.type === "TSIntersectionType") for (const x of t.types) visit(x);
  };
  visit(annotation.typeAnnotation);
  return out;
}

function rootIdent(node: Expression): string | undefined {
  let n = node;
  for (;;) {
    n = unwrap(n);
    if (n.type === "Identifier") return n.name;
    if (n.type === "MemberExpression") n = n.object;
    else if (n.type === "CallExpression") n = n.callee;
    else return undefined;
  }
}

function isGlobalObject(node: Expression, scope: Scope, analyzer: Analyzer): boolean {
  return node.type === "Identifier" && /^(window|globalThis|self)$/.test(node.name) && analyzer.isFree(node.name, scope);
}

/**
 * Compact text of a callee or receiver, with optional chaining, non-null
 * assertions and casts removed so equivalent calls compare equal.
 */
export function exprText(node: Expression): string {
  const n = unwrap(node);
  switch (n.type) {
    case "Identifier":
      return n.name;
    case "ThisExpression":
      return "this";
    case "Super":
      return "super";
    case "MemberExpression": {
      const key = memberName(n);
      return key !== undefined ? `${exprText(n.object)}.${key}` : `${exprText(n.object)}[…]`;
    }
    case "CallExpression":
      return `${exprText(n.callee)}()`;
    case "AwaitExpression":
      return exprText(n.argument);
    case "NewExpression":
      return `new ${exprText(n.callee)}()`;
    default:
      return "(…)";
  }
}

/** Follow a property path through a summarised value. */
export function selectPath(val: Val, path: readonly string[], s: number, e: number): Val {
  let v = val;
  for (let i = 0; i < path.length; i++) {
    const key = path[i]!;
    const rest = path.slice(i + 1);
    const u = unwrapVal(v);
    switch (u.k) {
      case "ref":
        return { k: "ref", root: u.root, path: [...u.path, key, ...rest], s, e };
      case "param":
        return { k: "param", fn: u.fn, index: u.index, path: [...u.path, key, ...rest], s, e };
      case "this":
        return { k: "this", path: [...u.path, key, ...rest], s, e };
      case "rest":
        // `args[1]` of `(...args)` is parameter index + 1.
        if (!/^\d+$/.test(key)) return { k: "unres", s, e };
        return { k: "param", fn: u.fn, index: u.index + Number(key), path: rest, s, e };
      case "obj": {
        const found = objectKey(u, key);
        if (!found) return { k: "unres", s, e };
        v = found;
        break;
      }
      // A member of a function result or a conditional (`const { event } = yield call(worker)`) is computed, not a
      // constant that failed to resolve.
      case "dyn":
        return u.relay ? { k: "dyn", kind: "unknown", s, e, relay: u.relay } : { k: "dyn", kind: "unknown", s, e };
      case "alt":
      case "new":
        return { k: "dyn", kind: "unknown", s, e };
      default:
        return { k: "unres", s, e };
    }
  }
  return v;
}

/** A key of an object value, looking through spreads (last one wins). */
export function objectKey(obj: Val & { k: "obj" }, key: string): Val | undefined {
  const own = obj.props.get(key);
  if (own) return own;
  for (let i = obj.spreads.length - 1; i >= 0; i--) {
    const sp = unwrapVal(obj.spreads[i]!);
    if (sp.k === "obj") {
      const v = objectKey(sp, key);
      if (v) return v;
    } else if (sp.k === "param") return { k: "param", fn: sp.fn, index: sp.index, path: [...sp.path, key], s: sp.s, e: sp.e };
    else if (sp.k === "ref") return { k: "ref", root: sp.root, path: [...sp.path, key], s: sp.s, e: sp.e };
  }
  return undefined;
}

/**
 * Ids of functions whose parameters a call argument can pass on as an event name or properties: the parameter itself
 * or one property of it (`p`, `p.name`), directly, through a conditional, or as a value or spread of an object literal
 * up to two levels deep (`{ event: name }`, Snowplow's `{ event: { schema: name } }`). Deeper paths (`p.a.b`) never
 * make a wrapper, so the call is not kept for them: these calls are most of what the index pass would otherwise hold.
 */
function paramFns(v: Val, out: Set<number>, nesting: number, depth = 0): void {
  if (depth > 10) return;
  switch (v.k) {
    case "param":
      if (v.path.length <= 1) out.add(v.fn);
      break;
    case "rest":
      out.add(v.fn);
      break;
    case "local":
    case "spread":
      paramFns(v.val, out, nesting, depth + 1);
      break;
    case "dyn":
      if (v.json) paramFns(v.json, out, nesting, depth + 1);
      break;
    case "alt":
      for (const o of v.options) paramFns(o, out, nesting, depth + 1);
      break;
    case "obj":
      if (nesting >= 2) break;
      for (const p of v.props.values()) paramFns(p, out, nesting + 1, depth + 1);
      for (const p of v.spreads) paramFns(p, out, nesting + 1, depth + 1);
      break;
  }
}
