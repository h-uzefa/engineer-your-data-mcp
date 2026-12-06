import type { AuditConfig } from "../types.js";
import { objectKey } from "./analyze.js";
import { GTAG, HTTP_EVENT_KEYS, HTTP_GENERIC_EVENT_KEYS, isServerPackage, isSinkMethod, objectKeys, sdkForName, sdkForPackage, sinkLayout, type Destination } from "./sdks.js";
import type { Project } from "./symbols.js";
import { paramKey, unwrapLocal, type CallRecord, type FileSummary, type FnInfo, type Receiver, type Returned, type Target, type Val } from "./values.js";

export interface ArgPath {
  arg: number;
  property?: string;
  /** A key below `property`: Snowplow's `{ event: { schema, data } }`. */
  sub?: string;
}

/**
 * Where the event name sits; `nameKeys` are properties read when an event *object* is passed (`event.name`).
 * `iglu`: the value is an Iglu schema URI whose name part is the event name (Snowplow self-describing events).
 */
export interface EventPath extends ArgPath {
  nameKeys?: string[];
  iglu?: boolean;
}

/** The one event a per-event helper sends, resolved where the helper defines it. */
export interface FixedEvent {
  name: string;
  file: FileSummary;
  at: number;
}

export interface Wrapper {
  name?: string;
  owner?: string;
  ownerTypes?: string[];
  display: string;
  file: FileSummary;
  fnId: number;
  event: EventPath;
  properties?: ArgPath;
  destinations: Set<string>;
  /** This wrapper first, then the wrappers it calls, down to the SDK. */
  via: string[];
  /**
   * What the wrapper sends when a caller leaves the event argument out, in its own file: the default of the
   * parameter (`{ eventName = "X" }`) or the other side of `eventName || "X"`. Empty when it sends nothing then.
   */
  fallback: Val[];
  /** Property keys the wrapper (or one it calls) adds to what its callers pass (`{ ...props, source }`). */
  added: AddedProperty[];
  /**
   * A per-event helper (Segment Typewriter, Avo Codegen, or a one-call function in app code): it always sends this
   * event, so `event` is unused, and its callers are the call sites. `properties` is then the caller's argument it
   * forwards as the properties, and `added` the keys it writes itself, which are the event's own properties.
   */
  fixed?: FixedEvent;
  /** Helper: offsets of the calls in its body that send the event, reported only when nothing calls the helper. */
  sends?: number[];
  /** Helper: it also sends properties it doesn't name (a spread of a computed object), so its callers' lists are open. */
  propertiesOpen?: boolean;
  /** The type its event parameter declares by name (`event: Event`), read in its file. */
  eventType?: string;
}

/**
 * A key a wrapper adds: with a value of its own (`app: "web"`), or one read from its caller's arguments
 * (`{ source }` with `source` a parameter or an option of one).
 */
export interface AddedProperty {
  name: string;
  /** Who adds it, for `PropertyRef.addedBy`. */
  by: string;
  val?: Val;
  param?: ArgPath;
  /**
   * Written by a per-event helper itself (or a helper it calls): one of its event's own properties, so its callers
   * report it without `addedBy`. Keys the wrapper the helper sends through adds keep `addedBy`.
   */
  own?: boolean;
}

/** How to read a matched call: which argument holds the name and properties, and where it ends up. */
export interface CallSpec {
  event: EventPath;
  properties?: ArgPath;
  destinations: Iterable<string>;
  via: readonly string[];
  wrapper?: Wrapper;
  /** Strength of the evidence: 3 SDK or configured, 2 resolved binding, 1 name with analytics receiver, 0 name only. */
  rank: number;
  /**
   * The declared one-word callee, when the call is bound to a readable function that sends nothing: it counts
   * only if that name is never a factory's result read as a wrapper elsewhere (see {@link Wrappers.factoryBound}).
   */
  doubtful?: string;
}

type ConfigWrapper = AuditConfig["wrappers"][number];

/** Receivers, factories and import paths that say "this is analytics code". */
const TRACKING_HINT = /analytic|telemetr|track|segment|mixpanel|amplitude|posthog|rudder/i;
/** Names of objects that hold event names: `TELEMETRY_EVENT`, `AnalyticsEvents`, `trackingEvents`. */
const REGISTRY_HINT = /event|telemetr|analytic|tracking/i;

/** Names too common to match on an import path alone: `logger.log("x")`, `emitter.emit("change")`. */
const VERY_GENERIC = new Set([
  "add", "alias", "apply", "bind", "call", "create", "debug", "dispatch", "emit", "error", "event", "execute", "fetch",
  "fire", "flush", "get", "group", "handle", "identify", "info", "init", "invoke", "load", "log", "next", "on", "page",
  "post", "process", "publish", "push", "put", "record", "reject", "report", "request", "reset", "resolve", "run",
  "save", "send", "set", "start", "stop", "submit", "then", "trigger", "update", "use", "warn", "write",
]);

const MAX_ROUNDS = 25;

export class Wrappers {
  private readonly byFn = new Map<string, Wrapper>();
  private readonly byName = new Map<string, Wrapper[]>();
  private readonly byOwner = new Map<string, Wrapper[]>();
  private readonly byFile = new Map<string, Wrapper[]>();
  /** Classes declared in the analysed files, with what they extend or implement. */
  private readonly classes = new Map<string, string[]>();
  private self?: { file: FileSummary; fnId: number };
  private readonly configured: { callee: string; wrapper: ConfigWrapper; index: number }[];
  /** Calls matched by name but refused by the false-positive guard (final pass only). */
  readonly rejected: { file: FileSummary; rec: CallRecord }[] = [];
  /** Calls each declared wrapper matched, by its index in the config (a callee may be declared once per repo). */
  readonly configHits = new Map<number, number>();
  /**
   * Declared one-word callees seen bound to a factory's result that discovery reads as a wrapper
   * (`const capture = useCapture()` where `useCapture` returns an anonymous tracking function).
   */
  readonly factoryBound = new Set<string>();
  /** Repo → the other repos its files import from, computed on first use. */
  private readonly repoDeps = new Map<string, Set<string>>();

  constructor(
    private readonly project: Project,
    config: ConfigWrapper[],
  ) {
    this.configured = config.map((wrapper, index) => ({ callee: normalizeCallee(wrapper.callee), wrapper, index }));
    for (const c of this.configured) this.configHits.set(c.index, 0);
  }

  get all(): Wrapper[] {
    return [...this.byFn.values()];
  }

  /** Method and function names any wrapper, helper or configured callee can be called by. */
  names(): Set<string> {
    const names = new Set<string>(this.byName.keys());
    for (const w of this.byFn.values()) if (w.fixed && w.name) names.add(w.name);
    for (const c of this.configured) names.add(c.callee.split(".").pop()!);
    return names;
  }

  /**
   * Find wrappers: functions that pass one of their parameters as the event
   * name to a sink or to another wrapper. Each round re-derives every
   * wrapper from the previous round's set, until nothing changes, so chains
   * of any depth (app → shared SDK repo → vendor SDK) are found and the
   * result doesn't depend on the order files were read in. Returns false
   * when it gave up before reaching the fixed point.
   */
  discover(files: FileSummary[]): boolean {
    // Discovery may run again once more of the files' calls are read; it always starts over from the files.
    this.classes.clear();
    this.reindex(new Map());
    for (const f of files) for (const [cls, supers] of f.classes) this.classes.set(cls, [...(this.classes.get(cls) ?? []), ...supers]);
    const candidates = files.filter((f) => !f.isTest && f.fns.size);
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const next = new Map<string, Wrapper>();
      for (const file of candidates)
        for (const fn of file.fns.values()) {
          const w = this.infer(file, fn);
          if (w) next.set(`${file.abs}#${fn.id}`, w);
        }
      const stable = next.size === this.byFn.size && [...next].every(([k, w]) => fingerprint(w) === fingerprint(this.byFn.get(k)));
      this.reindex(next);
      if (stable) return true;
    }
    return false;
  }

  /** Is `fn` a wrapper, given the wrappers known so far? Its strongest-evidence call decides how it's read. */
  private infer(file: FileSummary, fn: FnInfo): Wrapper | undefined {
    let best: { rank: number; spec: CallSpec; event: EventPath; properties?: ArgPath; fallback: Val[]; added: AddedProperty[] } | undefined;
    const destinations = new Set<string>();
    let properties: ArgPath | undefined;
    const helper: HelperEvidence[] = [];
    for (const rec of fn.flows) {
      this.self = { file, fnId: fn.id };
      const spec = this.match(file, rec, false);
      this.self = undefined;
      // Direct recursion still resolves to itself.
      if (!spec || (spec.wrapper?.file === file && spec.wrapper.fnId === fn.id)) continue;
      const ev = spec.wrapper?.fixed ? undefined : this.valueAt(file, rec.args, spec.event);
      const flow = ev && paramFlow(ev, fn.id);
      if (!flow || flow.path.length > 1) {
        const h = this.helperEvidence(file, fn, rec, spec, ev);
        if (h) helper.push(h);
        continue;
      }
      const props = spec.properties && this.valueAt(file, rec.args, spec.properties);
      const pflow = props && propsFlow(props, fn.id);
      properties ??= pflow;
      for (const d of spec.destinations) destinations.add(d);
      const event: EventPath = { arg: flow.index, property: flow.path[0] };
      if (spec.event.iglu) event.iglu = true;
      const nameKeys = flow.path.length === 0 ? [...new Set([...flow.nameKeys, ...(spec.event.nameKeys ?? [])])] : flow.nameKeys;
      if (nameKeys.length) event.nameKeys = nameKeys;
      // Sent when the argument is left out: the parameter's default, or the values next to it (`name || "X"`).
      // Without a name among them (`name ?? undefined`, `name || ""`) nothing is sent; with one, every value is kept, so a
      // default that is partly unknown (`name || (x ? "A" : compute())`) stays unknown instead of becoming "A".
      const declared = fn.defaults?.get(paramKey(flow.index, flow.path));
      const others = [...leaves(ev, []), ...(declared ? leaves(declared, []) : [])].filter((l) => !(l.k === "param" && l.fn === fn.id) && l.k !== "null");
      const nameLike = (l: Val) => l.k === "ref" || l.k === "tpl" || l.k === "concat" || (l.k === "str" && l.v !== "");
      const fallback = others.some(nameLike) ? others.filter((l) => !(l.k === "str" && l.v === "")) : [];
      if (!best || spec.rank > best.rank) best = { rank: spec.rank, spec, event, properties: pflow, fallback, added: this.addedBy(file, fn, rec, spec, props) };
    }
    if (!best) return this.helperOf(file, fn, helper);
    const eventType = best.event.property === undefined ? fn.paramTypes?.get(best.event.arg) : undefined;
    return {
      name: fn.name,
      owner: fn.owner,
      ownerTypes: fn.ownerTypes,
      display: fn.display,
      file,
      fnId: fn.id,
      event: best.event,
      properties: best.properties ?? properties,
      destinations,
      via: [fn.display, ...best.spec.via],
      fallback: best.fallback,
      added: best.added,
      ...(eventType !== undefined && { eventType }),
    };
  }

  /**
   * Keys `fn` adds in the call `rec` it sends through: the keys of an object literal it passes as the properties,
   * plus those the wrapper it calls adds, read through this call's arguments.
   */
  private addedBy(file: FileSummary, fn: FnInfo, rec: CallRecord, spec: CallSpec, props: Val | undefined): AddedProperty[] {
    const out: AddedProperty[] = [];
    const own = (name: string, val: Val, by: string) => {
      const u = unwrapLocal(val);
      // From the caller's arguments; any other value (a constant, or something only known at run time) is the wrapper's own.
      if (u.k === "param" && u.fn === fn.id && u.path.length <= 1) out.push({ name, by, param: { arg: u.index, property: u.path[0] } });
      else out.push({ name, by, val });
    };
    const obj = props && unwrapLocal(props);
    // `dataLayer.push({ event, ...data })`: the properties are the object holding the name, which is not one of them.
    const sameObject = spec.properties?.property === undefined && spec.properties?.arg === spec.event.arg ? spec.event.property : undefined;
    if (obj?.k === "obj") for (const [name, val] of obj.props) if (name !== sameObject) own(name, val, fn.display);
    for (const inner of spec.wrapper?.added ?? []) {
      if (out.some((a) => a.name === inner.name)) continue;
      if (inner.val) out.push(inner);
      else {
        const v = inner.param && this.valueAt(file, rec.args, inner.param);
        if (v) own(inner.name, v, inner.by);
      }
    }
    return out;
  }

  /**
   * A call in `fn` sending one fixed event (a string or constant name, or another helper's event) with properties
   * taken from `fn`'s parameters, when `fn` may be a per-event helper: the file says it is generated, or the call is
   * `fn`'s whole body. An ordinary function that also does other things and happens to send a fixed event is not one.
   */
  private helperEvidence(file: FileSummary, fn: FnInfo, rec: CallRecord, spec: CallSpec, ev: Val | undefined): HelperEvidence | undefined {
    if (!fn.name || (!file.generated && fn.sole !== rec.at)) return undefined;
    let fixed = spec.wrapper?.fixed;
    if (!fixed) {
      if (!ev || isParamFlow(ev)) return undefined;
      const s = this.project.stringOf(file, ev);
      if (!s) return undefined;
      fixed = { name: spec.event.iglu ? (igluName(s.value) ?? s.value) : s.value, file: s.file, at: s.at };
    }
    const props = spec.properties && this.valueAt(file, rec.args, spec.properties);
    // In app code the helper must pass a parameter on as the properties (`(props) => track("X", props)`, or a spread of
    // it): a function building its own object from its arguments (`({ id }) => track("X", { project_id: id })`, also
    // with `...(id && { project_id: id })`) is an ordinary function whose call site is its body. A generated file's
    // helper may map keys (Avo) or take nothing.
    const forward = props && (file.generated ? propsFlow(props, fn.id) : forwardedParam(props, fn.id));
    if (!file.generated && !forward) return undefined;
    // The keys it writes (and those a helper it calls writes) are its event's own; the wrapper it sends through adds the rest.
    const written = props && unwrapLocal(props);
    const own = new Set(written?.k === "obj" ? written.props.keys() : []);
    if (spec.wrapper?.fixed) for (const a of spec.wrapper.added) if (a.own) own.add(a.name);
    const added = this.addedBy(file, fn, rec, spec, props).map((a) => (own.has(a.name) ? { ...a, own: true } : a));
    // Keys it sends without naming them: a spread of something other than the forwarded parameter, or a value it computes.
    const obj = props && this.object(file, props);
    const open = obj
      ? obj.open || obj.spreads.some((sp) => !isParamFlow(sp))
      : props !== undefined && !forward && unwrapLocal(props).k !== "null";
    return { fixed, spec, at: rec.at, forward, added, open: open || !!spec.wrapper?.propertiesOpen };
  }

  /** `fn` as a per-event helper, when every helper-like call in it sends the same event. */
  private helperOf(file: FileSummary, fn: FnInfo, evidence: HelperEvidence[]): Wrapper | undefined {
    const first = evidence[0];
    if (!first || new Set(evidence.map((h) => h.fixed.name)).size !== 1) return undefined;
    const added: AddedProperty[] = [];
    for (const h of evidence) for (const a of h.added) if (!added.some((x) => x.name === a.name)) added.push(a);
    return {
      name: fn.name,
      owner: fn.owner,
      ownerTypes: fn.ownerTypes,
      display: fn.display,
      file,
      fnId: fn.id,
      event: { arg: -1 },
      properties: evidence.find((h) => h.forward)?.forward,
      destinations: new Set(evidence.flatMap((h) => [...h.spec.destinations])),
      via: [fn.display, ...first.spec.via],
      fallback: [],
      added,
      fixed: first.fixed,
      sends: evidence.map((h) => h.at),
      ...(evidence.some((h) => h.open) && { propertiesOpen: true }),
    };
  }

  private reindex(wrappers: Map<string, Wrapper>): void {
    this.byFn.clear();
    this.byName.clear();
    this.byOwner.clear();
    this.byFile.clear();
    for (const [key, w] of wrappers) {
      this.byFn.set(key, w);
      // Helpers are matched only where a call is bound to them (an import, a local function, `this`), never by name.
      if (w.fixed) {
        if (w.name) for (const owner of new Set([w.owner, ...(w.ownerTypes ?? [])])) if (owner) push(this.byOwner, `${owner}.${w.name}`, w);
        continue;
      }
      push(this.byFile, w.file.abs, w);
      if (!w.name) continue;
      push(this.byName, w.name, w);
      // Typed receivers name the class or an interface it implements: `telemetry: Telemetry`.
      for (const owner of new Set([w.owner, ...(w.ownerTypes ?? [])])) if (owner) push(this.byOwner, `${owner}.${w.name}`, w);
    }
  }

  /** Decide whether a call sends an event, and how to read it. `final` records guard rejections. */
  match(file: FileSummary, rec: CallRecord, final: boolean): CallSpec | undefined {
    const configured = this.configured.find(
      (c) =>
        (rec.callee === c.callee || rec.callee.endsWith(`.${c.callee}`)) &&
        (c.wrapper.repos === undefined || c.wrapper.repos.includes(file.repo)) &&
        (c.wrapper.returnedBy === undefined || sameFactory(factoryOf(rec.target), c.wrapper.returnedBy)),
    );
    if (configured) {
      // Counted as a hit whenever a declared wrapper matches a call that sends an event, even when discovery
      // reads the call: "matched no call site" is for misspelt callees.
      const hit = (spec: CallSpec | undefined) => {
        if (spec && final) this.configHits.set(configured.index, (this.configHits.get(configured.index) ?? 0) + 1);
        return spec;
      };
      const bare = !configured.callee.includes(".");
      if (rec.callee !== configured.callee) {
        // A callee matched only as a suffix yields to what the call is bound to precisely, an SDK or a discovered
        // wrapper, whose argument layout is then known exactly. A bare name (`capture`) declares a function, so on
        // a method call (`getServerPosthog().capture`) it only fills in when discovery finds nothing at all.
        const bound = this.discovered(file, rec, false);
        if (bound && bare) return hit(bound);
        // `telemetry.track` declared with destinations: the receiver matches, so the call is the declared one and
        // its destinations are a deliberate statement (a backend forwarding events, say); the layout is discovery's.
        if (bound && bound.rank >= 2)
          return hit(configured.wrapper.destinations ? { ...bound, destinations: configured.wrapper.destinations } : bound);
      }
      let doubtful = false;
      if (rec.callee === configured.callee && bare && rec.target.k === "ident") {
        // `capture("x")` bound to a function the audit can read that sends nothing (a local test helper also
        // called `capture`), while other functions of that name do send events: the declaration means those.
        // When the functions that send are anonymous, returned by a factory, whether any are is known only once
        // every file is read, so the call is kept as doubtful and settled then.
        if (this.precise(file, rec.target) === "none") {
          if (this.byName.get(configured.callee)?.length) return undefined;
          doubtful = true;
        } else if (final && rec.target.bind.k === "result" && this.discovered(file, rec, false)?.wrapper) this.factoryBound.add(configured.wrapper.callee);
      }
      const spec = this.configSpec(file, rec, configured);
      // `capture({ distinctId, event, properties })` doesn't fit a `capture(name, props)` declaration: an object
      // literal is not a name. Discovery may know the call (a posthog-node style wrapper); otherwise it isn't one.
      if (!this.fits(file, rec, spec)) return hit(this.discovered(file, rec, final));
      return hit(doubtful ? { ...spec, doubtful: configured.wrapper.callee } : spec);
    }
    return this.discovered(file, rec, final);
  }

  /** {@link match} without configured wrappers. */
  private discovered(file: FileSummary, rec: CallRecord, final: boolean): CallSpec | undefined {
    const t = rec.target;
    if (t.k === "sdk") return this.sdkSpec(file, rec, t.dest, t.sink, t.fn, 3);
    if (t.k === "http") return this.httpSpec(file, rec, t.form);
    if (t.k === "member") {
      const client = this.importedClient(file, t);
      if (client) return isSinkMethod(client.dest, t.method) ? this.sdkSpec(file, rec, client.dest, t.method, false, 3, client.server) : undefined;
      // `getPostHog().capture(...)` or `const ph = makeClient()` with the factory imported from a module where it returns a client.
      const made = this.factoryReturn(file, t.recv);
      if (made?.sdk) return isSinkMethod(made.sdk, t.method) ? this.sdkSpec(file, rec, made.sdk, t.method, false, 3, made.server) : undefined;
    }
    if (t.k === "ident" && t.bind.k === "method" && t.bind.source) {
      // `capture: PostHog["capture"]`, typed as an SDK client's method.
      const dest = sdkForPackage(t.bind.source);
      if (dest)
        return isSinkMethod(dest, t.bind.method) ? this.sdkSpec(file, rec, dest, t.bind.method, false, 3, isServerPackage(t.bind.source)) : undefined;
    }
    const precise = this.precise(file, t);
    if (precise) return precise === "none" ? undefined : specOf(precise, 2);
    if (t.k === "member") {
      const dest = this.sdkByEvidence(file, t);
      const spec = dest && this.sdkSpec(file, rec, dest, t.method, false, 2);
      // An SDK imported somewhere in the file is weak evidence: when the call doesn't fit that SDK
      // (`instance.track(EVENTS.X)` passing an event definition), let the name-based match have a go.
      if (spec && this.valueAt(file, rec.args, spec.event) !== undefined) return spec;
    }
    if (t.k === "ident" && t.bind.k === "method") {
      return this.byNameMatch(file, rec, t.bind.method, {
        receiver: t.bind.classes.join(" "),
        receiverName: t.bind.classes[0],
        source: t.bind.source ?? "",
        origin: t.bind.source ? this.project.module(file, t.bind.source) : undefined,
      }, final);
    }
    if (t.k === "ident" && (t.bind.k === "import" || t.bind.k === "result" || t.bind.k === "free")) {
      const source = t.bind.k === "free" ? undefined : t.bind.source;
      return this.byNameMatch(file, rec, t.name, {
        receiver: t.bind.k === "result" ? t.bind.context : "",
        source: source ?? "",
        // `const capture = usePostHogCapture()`: the wrapper is most likely defined in the factory's module.
        origin: t.bind.k === "result" && source ? this.project.module(file, source) : undefined,
        anyName: t.bind.k === "result" && !t.bind.destructured,
      }, final);
    }
    if (t.k === "member") {
      const r = t.recv;
      const source = r.k === "import" || r.k === "hint" || r.k === "other" ? r.source : undefined;
      return this.byNameMatch(file, rec, t.method, {
        receiver: r.k === "hint" || r.k === "other" ? (r.context ?? t.recvText) : t.recvText,
        receiverName: t.recvText.replace(/\(\)$/, "").split(".").pop(),
        source: source ?? "",
        origin: source && r.k !== "import" ? this.project.module(file, source) : undefined,
      }, final);
    }
    return undefined;
  }

  /** Can the spec's event path hold an event name in this call? An object literal can't, unless the name is one of its keys. */
  private fits(file: FileSummary, rec: CallRecord, spec: CallSpec): boolean {
    const ev = this.valueAt(file, rec.args, spec.event);
    const u = ev && unwrapLocal(ev);
    if (!u || u.k !== "obj") return true;
    return !!spec.event.nameKeys?.some((key) => objectKey(u, key) !== undefined);
  }

  private configSpec(file: FileSummary, rec: CallRecord, c: (typeof this.configured)[number]): CallSpec {
    const t = rec.target;
    const precise = t.k === "sdk" ? undefined : this.precise(file, t);
    const found = precise && precise !== "none" ? precise : undefined;
    // Without declared destinations, keep the ones discovery found for the same callee.
    let destinations: Iterable<string> = c.wrapper.destinations ?? [];
    if (!c.wrapper.destinations) {
      if (t.k === "sdk") destinations = [t.dest];
      else if (found) destinations = found.destinations;
    }
    const event: EventPath = { arg: c.wrapper.event.arg, property: c.wrapper.event.property };
    // The config says where the event is, but not how the wrapper reads an event-definition object
    // (`track(EVENTS.X)` sending `EVENTS.X.name`); discovery knows, from the wrapper it bound or same-named ones.
    const candidates = found ? [found] : (this.byName.get(c.callee.split(".").pop()!) ?? []).filter((w) => this.reaches(file, w.file));
    const nameKeys = new Set(
      candidates.filter((w) => w.event.arg === event.arg && w.event.property === event.property).flatMap((w) => w.event.nameKeys ?? []),
    );
    if (nameKeys.size) event.nameKeys = [...nameKeys];
    return {
      event,
      properties: c.wrapper.properties ? { arg: c.wrapper.properties.arg, property: c.wrapper.properties.property } : undefined,
      destinations,
      via: [c.wrapper.callee],
      rank: 3,
    };
  }

  /** An SDK client created in another module and imported here (`import { posthog } from "./lib/posthog"`). */
  private importedClient(file: FileSummary, t: Target & { k: "member" }): (Val & { k: "sdk" }) | undefined {
    if (t.recv.k !== "import") return undefined;
    const r = this.project.importBinding(file, t.recv.source, t.recv.imported);
    const d = r && "file" in r ? this.project.deref(r.file, r.val) : undefined;
    return d && "file" in d && d.val.k === "sdk" ? d.val : undefined;
  }

  /** What an imported factory returns, for a receiver that is its whole result (see {@link FileSummary.returns}). */
  private factoryReturn(file: FileSummary, recv: Receiver): Returned | undefined {
    if ((recv.k !== "other" && recv.k !== "hint") || !recv.source || !recv.imported) return undefined;
    const r = this.project.importBinding(file, recv.source, recv.imported);
    if (!r || !("file" in r) || r.val.k !== "fn") return undefined;
    return r.file.returns.get(r.val.id);
  }

  /**
   * How a call of SDK sink `sink` (a method, or with `fn` an imported function) reads its arguments. `server`: the
   * client is the server SDK flavour, whose calls take one object; defaults to what this file imports.
   */
  private sdkSpec(
    file: FileSummary,
    rec: CallRecord,
    dest: Destination,
    sink: string,
    fn: boolean,
    rank: number,
    server = file.sdkServer.has(dest),
  ): CallSpec | undefined {
    if (fn && sink === GTAG) {
      const first = rec.args[0] && unwrapLocal(rec.args[0]);
      if (!first || first.k !== "str" || first.v !== "event") return undefined;
      return { event: { arg: 1 }, properties: { arg: 2 }, destinations: [dest], via: [], rank };
    }
    const layout = sinkLayout(dest, sink, fn);
    if (layout.form === "positional")
      return { event: { arg: layout.event }, properties: { arg: layout.properties }, destinations: [dest], via: [], rank };
    if (layout.form === "object") {
      const arg = rec.args[0];
      if (!arg || arg.k === "spread") return undefined;
      const obj = this.object(file, arg);
      // Only an object (or, in a wrapper's body, a parameter holding one) is such an event.
      if (!obj && unwrapLocal(arg).k !== "param") return undefined;
      let event: EventPath = { arg: 0, property: layout.event, ...(layout.eventSub !== undefined && { sub: layout.eventSub }) };
      let properties: ArgPath = { arg: 0, ...(layout.properties !== undefined && { property: layout.properties }), ...(layout.propertiesSub !== undefined && { sub: layout.propertiesSub }) };
      // React Native's `trackSelfDescribingEvent({ schema, data })` takes the inner object itself.
      if (obj && layout.eventSub !== undefined && objectKey(obj, layout.event) === undefined && objectKey(obj, layout.eventSub) !== undefined) {
        event = { arg: 0, property: layout.eventSub };
        properties = { arg: 0, ...(layout.propertiesSub !== undefined && { property: layout.propertiesSub }) };
      }
      if (layout.iglu) event.iglu = true;
      // `dataLayer.push({ ecommerce: null })` is not an event: the name key must be there. Nor is the GTM snippet's
      // own `{ "gtm.start": ..., event: "gtm.js" }`: GTM's `gtm.*` events are its built-in ones.
      const name = obj && objectKey(obj, event.property!);
      if (obj && (!name || (dest === "gtm" && name.k === "str" && name.v.startsWith("gtm.")))) return undefined;
      return { event, properties, destinations: [dest], via: [], rank };
    }
    const arg = rec.args[0];
    const first = arg && unwrapLocal(arg.k === "spread" ? arg.val : arg);
    // An object literal decides; a forwarded variable takes the form of the SDK flavour this file imports.
    const objectForm =
      !!arg && (this.object(file, arg) !== undefined || (first?.k !== "str" && first?.k !== "tpl" && first?.k !== "concat" && server));
    if (objectForm) {
      const keys = objectKeys(dest);
      return { event: { arg: 0, property: keys.event }, properties: { arg: 0, property: keys.properties }, destinations: [dest], via: [], rank };
    }
    return { event: { arg: 0 }, properties: { arg: 1 }, destinations: [dest], via: [], rank };
  }

  /**
   * How a request to an analytics endpoint carries its event: an object body (`init.body` of `fetch`, the data of
   * `sendBeacon`, the data of `client.post` or its `body`, `json` or `data` key; serialised with `JSON.stringify` or
   * not) holding the name under an event key (`event`, `eventName`...), or under `type`, `name` or `action` when a
   * `properties` key sits next to it, as an event's does. Its destination is whatever the endpoint forwards to: unknown.
   */
  private httpSpec(file: FileSummary, rec: CallRecord, form: "init" | "data" | "options"): CallSpec | undefined {
    const payload = rec.args[1];
    if (!payload || payload.k === "spread") return undefined;
    const eventKey = (body: Val & { k: "obj" }) => {
      // Keys written in the body: a spread of the caller's properties may hold any key, which says nothing.
      const has = (key: string) => body.props.has(key);
      return HTTP_EVENT_KEYS.find(has) ?? (has("properties") ? HTTP_GENERIC_EVENT_KEYS.find(has) : undefined);
    };
    let outer: string | undefined;
    let body: (Val & { k: "obj" }) | undefined;
    if (form === "data") body = this.object(file, serialised(payload));
    else {
      const options = this.object(file, payload);
      if (!options) return undefined;
      // `axios.post(url, { event, properties })`: the data itself; else the body in the request's options.
      if (form === "options" && eventKey(options) !== undefined) body = options;
      else
        for (const key of form === "init" ? ["body"] : ["body", "json", "data"]) {
          const inner = objectKey(options, key);
          body = inner && this.object(file, serialised(inner));
          if (body) {
            outer = key;
            break;
          }
        }
    }
    const key = body && eventKey(body);
    if (!body || key === undefined) return undefined;
    const at = (k: string): ArgPath => (outer === undefined ? { arg: 1, property: k } : { arg: 1, property: outer, sub: k });
    // Without a `properties` key, the body's other keys: never the request's options (`method`, `headers`).
    const properties = body.props.has("properties") ? at("properties") : outer === undefined ? { arg: 1 } : { arg: 1, property: outer };
    return { event: at(key), properties, destinations: [], via: [], rank: 3 };
  }

  /**
   * Resolve the callee through bindings: local functions, imports, `this`
   * in the owning class, module-level objects and typed receivers.
   * "none" means the callee is known and is not a wrapper.
   */
  private precise(file: FileSummary, t: Target): Wrapper | "none" | undefined {
    if (t.k === "ident") {
      if (t.bind.k === "local") return this.byFn.get(`${file.abs}#${t.bind.fnId}`) ?? "none";
      if (t.bind.k === "method") return this.classMethod(t.bind.classes, t.bind.method, file);
      if (t.bind.k === "import") {
        const r = this.project.importBinding(file, t.bind.source, t.bind.imported);
        if (!r) return undefined;
        return ("file" in r && r.val.k === "fn" && this.byFn.get(`${r.file.abs}#${r.val.id}`)) || "none";
      }
      return undefined;
    }
    if (t.k !== "member") return undefined;
    const recv = t.recv;
    switch (recv.k) {
      case "this":
        return recv.owner ? this.ownerMethod(recv.owner, t.method, file) : undefined;
      case "import": {
        const r = this.project.importBinding(file, recv.source, recv.imported);
        return r ? this.methodOf(r, t.method, file) : undefined;
      }
      case "local": {
        const r = this.project.binding(file, recv.name, 0);
        return r ? this.methodOf(r, t.method, file) : undefined;
      }
      case "hint":
      case "other": {
        const own = recv.k === "hint" ? recv.classes.map((c) => this.project.className(file, c)) : [];
        const classes = [...own, ...(this.factoryReturn(file, recv)?.classes ?? [])];
        return classes.length ? this.classMethod(classes, t.method, file) : undefined;
      }
      default:
        return undefined;
    }
  }

  /** Walk up `extends`/`implements`; if every type is a class of ours and none wraps this method, it isn't tracking. */
  private classMethod(classes: readonly string[], method: string, file: FileSummary): Wrapper | "none" | undefined {
    const seen = new Set<string>();
    const queue = [...classes];
    let allKnown = true;
    while (queue.length) {
      const cls = queue.shift()!;
      if (seen.has(cls)) continue;
      seen.add(cls);
      const w = this.ownerMethod(cls, method, file);
      if (w) return w;
      const supers = this.classes.get(cls);
      if (supers) queue.push(...supers);
      else allKnown = false;
    }
    return allKnown ? "none" : undefined;
  }

  private methodOf(r: NonNullable<ReturnType<Project["importBinding"]>>, method: string, from: FileSummary): Wrapper | "none" | undefined {
    if ("ns" in r) {
      const exp = this.project.exportValue(r.ns, method, new Set(), 0);
      if (!exp || !("file" in exp)) return undefined;
      return exp.val.k === "fn" ? (this.byFn.get(`${exp.file.abs}#${exp.val.id}`) ?? "none") : undefined;
    }
    const d = this.project.deref(r.file, r.val);
    if (!d) return undefined;
    if ("ns" in d) return this.methodOf(d, method, from);
    if (d.val.k === "new") {
      // `export const processors = new Processors([...])`, the class imported there under another name than its own.
      const w = this.classMethod([this.project.className(d.file, d.val.cls)], method, from);
      return w === "none" ? undefined : w;
    }
    if (d.val.k === "obj") {
      const m = objectKey(d.val, method);
      const f = m && this.project.deref(d.file, m);
      if (f && "file" in f && f.val.k === "fn") return this.byFn.get(`${f.file.abs}#${f.val.id}`) ?? "none";
    }
    return undefined;
  }

  /**
   * The wrapper `owner.method` names: the class's own method, else, for an interface or base class, one of its
   * implementations, the nearest. Not a composite, which passes the event on to another implementation (a fan-out over
   * `EventProcessor[]`, a filter around one): composites would pick each other round after round, so discovery never
   * settled. What a composite reaches, another implementation sends.
   */
  private ownerMethod(owner: string, method: string, from: FileSummary): Wrapper | undefined {
    const all = this.byOwner.get(`${owner}.${method}`);
    const list = all?.filter((w) => !this.isSelf(w) && this.reaches(from, w.file));
    if (!all || !list?.length) return undefined;
    const own = list.filter((w) => w.owner === owner);
    if (own.length) return pick(own, from);
    const implementations = new Set(all.map((w) => w.via[0]));
    const senders = list.filter((w) => w.via.length < 2 || !implementations.has(w.via[1]));
    if (senders.length) return pick(senders, from);
    // Every one reachable passes it on: the shortest way to a sink, which also settles.
    const hops = Math.min(...list.map((w) => w.via.length));
    return pick(list.filter((w) => w.via.length === hops), from);
  }

  /** While inferring a function, it can't be its own wrapper (that would make discovery oscillate). */
  private isSelf(w: Wrapper): boolean {
    return !!this.self && w.file === this.self.file && w.fnId === this.self.fnId;
  }

  /** Name-based SDK detection, only with an import of that SDK in the same file as evidence. */
  private sdkByEvidence(file: FileSummary, t: Target & { k: "member" }): Destination | undefined {
    if (!file.sdkImports.size) return undefined;
    const last = t.recvText.replace(/\(\)$/, "").split(".").pop() ?? "";
    const named = sdkForName(last);
    if (named && file.sdkImports.has(named) && isSinkMethod(named, t.method)) return named;
    // `const api = getPostHog(); api.capture(...)` in a file that imports posthog-js.
    if (t.recv.k === "other")
      for (const dest of file.sdkImports) if (isSinkMethod(dest, t.method)) return dest;
    return undefined;
  }

  /**
   * Match by function or method name, guarded against generic names. The
   * call is accepted when its receiver (or the factory that produced it)
   * looks like analytics code or came from the wrapper's module; else, for
   * names that aren't very generic, when it was imported from an analytics
   * path; else, for multi-word names like `trackEvent`, when it passes a
   * name-like event argument. The event argument must exist either way.
   */
  private byNameMatch(file: FileSummary, rec: CallRecord, name: string, evidence: Evidence, final: boolean): CallSpec | undefined {
    // A name alone never links unrelated repos: n8n's `telemetry.track` is not what a Langfuse `analytics.track` calls.
    let all = this.byName.get(name)?.filter((w) => !this.isSelf(w) && this.reaches(file, w.file)) ?? [];
    if (evidence.origin) {
      // `const capture = useEvalCapture()`: the factory's module defines the function it returns, under any name.
      const local = (this.byFile.get(evidence.origin.abs) ?? []).filter((w) => !this.isSelf(w));
      const named = local.filter((w) => w.name === name);
      if (named.length) all = named;
      else if (local.length && evidence.anyName) all = local;
    }
    if (!all.length) return undefined;
    const wrapper = this.choose(all, file, rec, evidence);
    if (!wrapper) return undefined;
    const ev = this.valueAt(file, rec.args, wrapper.event);
    const strong = TRACKING_HINT.test(evidence.receiver) || (evidence.origin !== undefined && wrapper.file === evidence.origin);
    // One-word names (`track`, `capture`) are everywhere: `t.capture("screen")`, `meta.track("failed")`.
    const oneWord = /^[a-z]+$/.test(name);
    const accepted =
      ev !== undefined &&
      !this.otherEnum(file, ev, wrapper) &&
      (strong ||
        (!VERY_GENERIC.has(name) &&
          (TRACKING_HINT.test(evidence.source) || this.registryConstant(file, ev) || (!oneWord && this.nameLike(file, ev)))));
    if (!accepted) {
      if (final) this.rejected.push({ file, rec });
      return undefined;
    }
    return specOf(wrapper, strong ? 1 : 0);
  }

  /** Can code in `from`'s repo call a wrapper in `to`'s repo? Only if it is the same repo or imports from that repo. */
  private reaches(from: FileSummary, to: FileSummary): boolean {
    if (from.repo === to.repo) return true;
    let deps = this.repoDeps.get(from.repo);
    if (!deps) {
      deps = new Set();
      for (const s of this.project.summaries.values()) {
        if (s.repo !== from.repo) continue;
        for (const b of s.top.values()) {
          // `./x` stays in its folder; bare specifiers, aliases and `../` can lead into another repo.
          if (b.k !== "import" || b.source.startsWith("./")) continue;
          const repo = this.project.repoOf(s, b.source);
          if (repo !== undefined && repo !== from.repo) deps.add(repo);
        }
      }
      this.repoDeps.set(from.repo, deps);
    }
    return deps.has(to.repo);
  }

  /**
   * Several wrappers can share a name (a frontend `TelemetryService.track`
   * and a backend `Telemetry.track`). Pick the one the call fits best: its
   * arguments can hold the event, it lives in the module that produced the
   * receiver, its class (or an interface it implements) is named like the
   * receiver, and it sits close by in the directory tree.
   */
  private choose(list: Wrapper[], file: FileSummary, rec: CallRecord, evidence: Evidence): Wrapper | undefined {
    let best: Wrapper | undefined;
    let bestScore = Number.NEGATIVE_INFINITY;
    const receiverName = evidence.receiverName?.toLowerCase();
    for (const w of list) {
      const ev = this.valueAt(file, rec.args, w.event);
      let score = ev === undefined ? -1000 : 0;
      if (w.file === file) score += 1_000_000;
      else if (evidence.origin && w.file === evidence.origin) score += 100_000;
      if (receiverName && [w.owner, ...(w.ownerTypes ?? [])].some((o) => o?.toLowerCase() === receiverName)) score += 8;
      if (ev && w.event.nameKeys?.length && this.object(file, ev)) score += 4;
      score += proximity(w.file, file);
      if (score > bestScore) {
        best = w;
        bestScore = score;
      }
    }
    return best;
  }

  /**
   * A constant read from an event registry, e.g. `deps.track(TELEMETRY_EVENT.AGENTS.ADDED)`, holding a
   * name or an event definition: evidence even for one-word names, unlike a bare literal (`meta.track("failed")`).
   */
  private registryConstant(file: FileSummary, val: Val): boolean {
    const u = unwrapLocal(val);
    if (u.k !== "ref" || !u.path.length || ![u.root, ...u.path.slice(0, -1)].some((segment) => REGISTRY_HINT.test(segment))) return false;
    if (this.project.stringOf(file, u)) return true;
    const d = this.project.deref(file, u);
    return !!d && "file" in d && d.val.k === "obj";
  }

  /**
   * A member of one enum (or constant object) passed where the wrapper's event parameter declares an enum:
   * `API.publishEvent(EventPublishType.X)` is not a call of `publishEvent(event: Event)`, since string enums don't mix.
   * A parameter typed by a constant object (`event: AppEvent`, its values) takes another's member of the same value.
   */
  private otherEnum(file: FileSummary, ev: Val, w: Wrapper): boolean {
    const u = unwrapLocal(ev);
    if (w.eventType === undefined || u.k !== "ref" || !u.path.length) return false;
    const passed = this.project.lookup(file, u.root, u.path.slice(0, -1));
    const type = this.project.binding(w.file, w.eventType, 0);
    const declared = type && "file" in type ? this.project.deref(type.file, type.val) : undefined;
    if (!passed || !("file" in passed) || !declared || !("file" in declared)) return false;
    if (passed.val.k !== "obj" || declared.val.k !== "obj" || !declared.val.enum) return false;
    return passed.file !== declared.file || passed.val.s !== declared.val.s;
  }

  /** Something that reads as an event name: a string, template, constant or registry member. */
  private nameLike(file: FileSummary, val: Val): boolean {
    const u = unwrapLocal(val);
    switch (u.k) {
      case "str":
      case "tpl":
      case "concat":
      case "unres":
        return true;
      case "ref":
        return u.path.length > 0 || this.project.stringOf(file, u) !== undefined;
      case "this":
        return u.path.length >= 2;
      default:
        return false;
    }
  }

  /** The argument (or a property of an object argument) at `p`. */
  valueAt(file: FileSummary, args: readonly Val[], p: ArgPath): Val | undefined {
    let v: Val | undefined;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a.k === "spread") {
        // `fn(...args)` forwards a rest parameter: argument p is the wrapper's parameter index + (p - i).
        // Any other spread (`track(...eventArgs)`) may hold the argument, with a value we can't see.
        const inner = unwrapLocal(a.val);
        if (inner.k === "rest") v = { k: "param", fn: inner.fn, index: inner.index + p.arg - i, path: [], s: a.s, e: a.e };
        else v = { k: "dyn", kind: "unknown", s: a.s, e: a.e };
        break;
      }
      if (i === p.arg) {
        v = a;
        break;
      }
    }
    if (!v || p.property === undefined) return v;
    const prop = this.propertyOf(file, v, p.property, 0);
    return prop && p.sub !== undefined ? this.propertyOf(file, prop, p.sub, 0) : prop;
  }

  /** Property `key` of a value: an object literal, a constant, a parameter, or each branch of a conditional. */
  private propertyOf(file: FileSummary, v: Val, key: string, depth: number): Val | undefined {
    const u = unwrapLocal(v);
    if (u.k === "param") return { ...u, path: [...u.path, key] };
    // A request body `JSON.stringify({ event, ... })` sends the keys of what it serialises.
    if (u.k === "dyn" && u.json && depth < 6) return this.propertyOf(file, u.json, key, depth + 1);
    // `send(saved ? { event: SET, ... } : { event: DELETED, ... })`: each branch's key, so the names stay alternatives.
    if (u.k === "alt" && depth < 6) {
      const options = u.options.map((o) => this.propertyOf(file, o, key, depth + 1));
      return options.every((o) => o !== undefined) ? { k: "alt", options: options as Val[], s: v.s, e: v.e } : { k: "dyn", kind: "unknown", s: v.s, e: v.e };
    }
    const obj = this.object(file, v);
    if (!obj) {
      // A literal of another type can't carry the key (`track("x")` vs a `track({ event })` wrapper);
      // a variable holding the object can, with an unknown value.
      if (["str", "tpl", "concat", "num", "bool", "null", "arr", "fn"].includes(u.k)) return undefined;
      return { k: "dyn", kind: "unknown", s: v.s, e: v.e };
    }
    const found = objectKey(obj, key);
    // `track(EVENTS.SIGNED_UP)` for a wrapper sending `event.name`: still a reference to the constant, read where it is
    // defined, not a literal written at the call.
    if (found && u.k === "ref" && unwrapLocal(found).k !== "obj") return { k: "ref", root: u.root, path: [...u.path, key], s: v.s, e: v.e };
    if (found) return found;
    // Not in the literal: absent, unless a spread we can't see might supply it.
    const hidden = obj.open || obj.spreads.some((sp) => !["obj", "param", "ref"].includes(unwrapLocal(sp).k));
    return hidden ? { k: "dyn", kind: "unknown", s: obj.s, e: obj.e } : undefined;
  }

  /** An object literal value, following constants. */
  object(file: FileSummary, val: Val): (Val & { k: "obj" }) | undefined {
    const u = unwrapLocal(val);
    if (u.k === "obj") return u;
    if (u.k !== "ref") return undefined;
    const d = this.project.deref(file, u);
    return d && "file" in d && d.val.k === "obj" ? d.val : undefined;
  }
}

/** The value `JSON.stringify(value)` serialises, or the value itself. */
function serialised(v: Val): Val {
  const u = unwrapLocal(v);
  return u.k === "dyn" && u.json ? u.json : v;
}

function specOf(w: Wrapper, rank: number): CallSpec {
  return { event: w.event, properties: w.properties, destinations: w.destinations, via: w.via, wrapper: w, rank };
}

/** A call that would make its function a per-event helper (see `helperEvidence`). */
interface HelperEvidence {
  fixed: FixedEvent;
  spec: CallSpec;
  at: number;
  forward?: ArgPath;
  added: AddedProperty[];
  open: boolean;
}

/** The name part of an Iglu schema URI, `iglu:com.acme/signed_up/jsonschema/1-0-0` → `signed_up`. */
export function igluName(uri: string): string | undefined {
  return /^iglu:[^/]+\/([^/]+)\/[^/]+\/[^/]+$/.exec(uri)?.[1];
}

/** What a wrapper resolves to, for detecting the end of discovery. */
function fingerprint(w: Wrapper | undefined): string {
  return w
    ? JSON.stringify([
        w.event,
        w.properties,
        [...w.destinations].sort(),
        w.via,
        w.fallback.map((f) => [f.k, f.s, f.e]),
        w.added.map((a) => [a.name, a.param]),
        w.fixed && [w.fixed.name, w.fixed.file.abs, w.fixed.at],
        w.sends,
        w.propertiesOpen,
      ])
    : "";
}

interface Evidence {
  /** Receiver text plus the factory that produced it, e.g. "useTelemetry telemetry". */
  receiver: string;
  /** Last segment of the receiver, compared with class and interface names. */
  receiverName?: string;
  /** Import path of the receiver or function. */
  source: string;
  /** The module the receiver's factory was imported from. */
  origin?: FileSummary;
  /** The callee is the factory's result itself, so a wrapper of any name in `origin` can be it. */
  anyName?: boolean;
}

/** The wrapper defined nearest to the call: same file, then closest by path. */
function pick(list: Wrapper[] | undefined, from: FileSummary): Wrapper | undefined {
  if (!list?.length) return undefined;
  let best: Wrapper | undefined;
  let bestScore = -1;
  for (const w of list) {
    const score = w.file === from ? Number.MAX_SAFE_INTEGER : proximity(w.file, from);
    if (score > bestScore) {
      best = w;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Directory closeness: shared leading directories weigh most, shared
 * directory names anywhere (`frontend`, `server`) break ties between
 * sibling packages.
 */
function proximity(a: FileSummary, b: FileSummary): number {
  if (a.repo !== b.repo) return 0;
  const pa = a.rel.split("/").slice(0, -1);
  const pb = b.rel.split("/").slice(0, -1);
  let prefix = 0;
  while (prefix < pa.length && prefix < pb.length && pa[prefix] === pb[prefix]) prefix++;
  const names = new Set(pb);
  const overlap = pa.filter((d) => names.has(d)).length;
  return 1 + 4 * prefix + overlap;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * The factory a callee was obtained from: `useCapture` for `capture` after
 * `const capture = useCapture()` or `capture: ReturnType<typeof useCapture>`,
 * and for `useCapture().capture` or `a.capture` after `const a = useCapture()`.
 */
function factoryOf(t: Target): string | undefined {
  if (t.k === "ident") return t.bind.k === "result" ? t.bind.context : undefined;
  if (t.k !== "member") return undefined;
  if (/\(\)$/.test(t.recvText)) return t.recvText.slice(0, -2);
  const r = t.recv;
  // Receivers bound to a call result carry "factory receiver" as their context.
  const context = r.k === "hint" || r.k === "other" ? r.context : undefined;
  return context?.includes(" ") ? context.slice(0, context.lastIndexOf(" ")) : undefined;
}

/** `analytics.useCapture` written either way, with or without the object it hangs off. */
function sameFactory(found: string | undefined, declared: string): boolean {
  if (!found) return false;
  const a = normalizeCallee(found);
  const b = normalizeCallee(declared);
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

export function normalizeCallee(callee: string): string {
  return callee.replace(/\?\./g, ".").replace(/!/g, "").replace(/\s+/g, "");
}

/** Leaves of a value through locals and alternatives (`a ? b : c`, `a ?? b`). */
function leaves(v: Val, out: Val[], depth = 0): Val[] {
  if (depth > 6) return out;
  if (v.k === "local") leaves(v.val, out, depth + 1);
  else if (v.k === "alt") for (const o of v.options) leaves(o, out, depth + 1);
  else out.push(v);
  return out;
}

/**
 * Which parameter of `fnId` a value comes from. For
 * `typeof e === "string" ? e : e.name` this is parameter `e` with name key
 * "name", so call sites passing event objects still resolve.
 */
export function paramFlow(v: Val, fnId: number): { index: number; path: string[]; nameKeys: string[] } | undefined {
  const params = leaves(v, []).filter((l): l is Val & { k: "param" } => l.k === "param" && l.fn === fnId);
  if (!params.length) return undefined;
  const primary = params.reduce((a, b) => (b.path.length < a.path.length ? b : a));
  const nameKeys = params
    .filter((p) => p.index === primary.index && p.path.length === primary.path.length + 1 && primary.path.every((k, i) => p.path[i] === k))
    .map((p) => p.path.at(-1)!);
  return { index: primary.index, path: primary.path, nameKeys };
}

function propsFlow(v: Val, fnId: number): ArgPath | undefined {
  for (const leaf of leaves(v, [])) {
    if (leaf.k === "param" && leaf.fn === fnId && leaf.path.length <= 1) return { arg: leaf.index, property: leaf.path[0] };
    if (leaf.k === "obj")
      for (const sp of leaf.spreads) {
        const inner = propsFlow(sp, fnId);
        if (inner) return inner;
      }
  }
  return undefined;
}

/**
 * The parameter of `fnId` a value passes on whole as the properties: the parameter (or one property of it), a spread of
 * it in an object literal, or either with an empty fallback (`props ?? {}`, `...(props || {})`). A parameter that only
 * decides whether keys of the function's own are added (`...(projectId && { project_id: projectId })`) is not one.
 */
function forwardedParam(v: Val, fnId: number, depth = 0): ArgPath | undefined {
  if (depth > 6) return undefined;
  const u = unwrapLocal(v);
  switch (u.k) {
    case "param":
      return u.fn === fnId && u.path.length <= 1 ? { arg: u.index, property: u.path[0] } : undefined;
    case "alt": {
      let found: ArgPath | undefined;
      for (const o of u.options) {
        const f = forwardedParam(o, fnId, depth + 1);
        if (f) found ??= f;
        else if (!isEmpty(o)) return undefined;
      }
      return found;
    }
    case "obj":
      for (const sp of u.spreads) {
        const f = forwardedParam(sp, fnId, depth + 1);
        if (f) return f;
      }
      return undefined;
    default:
      return undefined;
  }
}

/** `{}` or `null`: a fallback that adds no properties. */
function isEmpty(v: Val): boolean {
  const u = unwrapLocal(v);
  return u.k === "null" || (u.k === "obj" && !u.props.size && !u.spreads.length && !u.open);
}

/** True when a value is (or may be) a parameter: such calls are a wrapper's plumbing, not call sites. */
export function isParamFlow(v: Val): boolean {
  return leaves(v, []).some((l) => l.k === "param" || l.k === "rest");
}
