/**
 * Data contract for the tracking audit ("drift checker").
 *
 * Three independent inputs are normalised into these shapes and then compared:
 *   code     → TrackingCall[]   (extractors: what the code sends)
 *   plan     → PlannedEvent[]   (importers: what the team intended)
 *   data     → ObservedEvent[]  (DuckDB over event exports: what actually arrived)
 * The rules engine turns them into Finding[].
 *
 * Every producer only depends on this file, so extractors, importers, the
 * observed-events builder and the rules engine can be built independently.
 */

// ── Code ──────────────────────────────────────────────────────────────────

export interface SourceLocation {
  /** Repository or project name as given in the config. */
  repo: string;
  /** Path relative to the repo root, forward slashes. */
  file: string;
  /**
   * 1-based line of the start of the call expression (or declaration). For
   * Vue/Svelte single-file components it is the line in the component file.
   */
  line: number;
  /** 1-based column in JavaScript string characters (UTF-16 code units), as SARIF expects. */
  column: number;
}

/**
 * How an event name appears at a call site. Real code rarely uses plain
 * string literals: names come from constant objects, enums, object
 * arguments (`logEvent({ type: "X" })`) or are computed.
 */
export type EventNameRef =
  | { kind: "literal"; name: string }
  /** A reference such as `EVENTS.SIGNED_UP` or `events.signedUp`; `name` is set when it resolved to a string. */
  | { kind: "reference"; expression: string; name?: string; definedAt?: SourceLocation }
  /**
   * A template literal with interpolation (`${feature} opened`) or a string
   * concatenation (`"Clicked " + x`). Interpolations that resolve to constants
   * are filled in and `*` stands for each of the rest, so a pattern without
   * `*` is fully resolved.
   */
  | { kind: "template"; expression: string; pattern: string }
  /**
   * Anything else (a variable, a function result, a conditional `a ? X : Y`). Reported, never guessed.
   * `alternatives` lists every name a conditional can send when each of its branches is a string or a
   * constant (`isNew ? "Created" : "Updated"`); it is absent when any branch is unknown, never partial.
   * The rules treat such a call as a call site of each alternative.
   */
  | { kind: "dynamic"; expression: string; alternatives?: string[] };

export type ValueKind = "string" | "number" | "boolean" | "null" | "object" | "array" | "unknown";

export interface PropertyRef {
  name: string;
  /** The literal type when the value is a literal; "unknown" for identifiers and expressions. */
  valueKind: ValueKind;
  /** The literal value, when it is a short string/number/boolean literal. */
  literal?: string | number | boolean | null;
  /**
   * The wrapper that adds this key, when the call site doesn't write it (`track(name, props)` sending
   * `{ ...props, source }`). It is sent all the same, so a plan requiring it is satisfied; whether the
   * plan lists it is the wrapper's concern, not each call site's.
   */
  addedBy?: string;
}

export interface TrackingCall {
  /** Stable id: hash of repo, file, line and column. */
  id: string;
  location: SourceLocation;
  /** The call as written, e.g. "telemetry.track", "AnalyticsUtil.logEvent", "trackEvent". */
  callee: string;
  /** Wrapper chain from this call to the SDK, outermost first; empty for direct SDK calls. */
  via: string[];
  /** Destinations this call reaches (from wrapper discovery or config), e.g. ["segment", "mixpanel"]. */
  destinations: string[];
  event: EventNameRef;
  properties: PropertyRef[];
  /** True when properties include a spread or a non-literal object, so the list may be incomplete. */
  propertiesOpen: boolean;
  isTest: boolean;
  /**
   * Rules silenced at this call site by a comment on the same line or the line above:
   * `// tracking-audit-ignore` (every rule, "*") or `// tracking-audit-ignore naming_convention, unplanned_event`.
   * Absent when there is no such comment.
   */
  suppress?: (FindingRule | "*")[];
}

// ── Coverage ──────────────────────────────────────────────────────────────

/**
 * What the extractor could and could not read in one repo, so an empty or thin
 * result is never silent: unsupported languages, analytics imports with no
 * recognised calls, and functions that look like tracking calls but weren't matched.
 */
export interface RepoCoverage {
  repo: string;
  /** Source files read for call sites (after include/exclude, .gitignore and skip rules). */
  filesScanned: number;
  /** Files in languages the extractor doesn't read, by extension, e.g. { ".py": 412, ".swift": 80 }. */
  unsupportedFiles: Record<string, number>;
  parseFailures: number;
  callSites: number;
  wrappersDiscovered: number;
  /** Analytics packages imported in this repo with no recognised call to them, e.g. "@segment/analytics-next". */
  silentAnalyticsImports: string[];
  /** Calls that look like tracking (name-like first argument, tracking-like name) but weren't recognised. */
  candidateWrappers: CandidateWrapper[];
}

export interface CandidateWrapper {
  /** As written at call sites, e.g. "platform.analytics.logEvent". */
  callee: string;
  callSites: number;
  example: SourceLocation;
  /** Why it looks like tracking, e.g. "64 calls pass an event-like name in property `type`". */
  reason: string;
  /** A wrapper entry that would include these calls if added to the config. */
  suggestedWrapper: AuditConfig["wrappers"][number];
}

// ── Plan ──────────────────────────────────────────────────────────────────

export interface PlannedProperty {
  name: string;
  type?: Exclude<ValueKind, "null" | "unknown">;
  required: boolean;
  /** Allowed values, when the plan restricts them. */
  enum?: (string | number | boolean)[];
  description?: string;
}

export interface PlannedEvent {
  name: string;
  description?: string;
  owner?: string;
  status: "active" | "deprecated";
  properties: PlannedProperty[];
  /** Destinations the event should reach; empty means "all configured". */
  destinations: string[];
  /** Where this entry came from: "yaml", "avo", "segment-protocols", "amplitude", "mixpanel-lexicon". */
  source: string;
}

// ── Data ──────────────────────────────────────────────────────────────────

export interface ObservedProperty {
  name: string;
  /** How often each JSON type was seen, e.g. { string: 980, number: 20 }. */
  types: Partial<Record<ValueKind, number>>;
  /** Share of events where the property was missing or null, 0-1. */
  missingRate: number;
}

export interface ObservedEvent {
  name: string;
  /** Destination the export came from, e.g. "mixpanel". */
  destination: string;
  count: number;
  /** ISO timestamps of the earliest and latest event; absent when no event of this name had a readable timestamp. */
  firstSeen?: string;
  lastSeen?: string;
  properties: ObservedProperty[];
}

// ── Config ────────────────────────────────────────────────────────────────

/**
 * A rewrite a destination applies before storing events, so differences it
 * causes are not reported as drift. Example: dropping properties whose value
 * equals the user id before sending to one destination.
 */
export type DestinationTransform =
  | { type: "drop_properties"; names: string[] }
  | { type: "drop_properties_equal_to"; field: "user_id" }
  /** `map` goes from the name sent in code to the name the destination stores. Transforms apply in the order listed. */
  | { type: "rename_events"; map: Record<string, string> }
  | { type: "prefix_events"; prefix: string };

export type NamingStyle =
  | "snake_case"
  | "SCREAMING_SNAKE_CASE"
  | "camelCase"
  | "PascalCase"
  | "kebab-case"
  | "Title Case"
  | "Sentence case"
  | "lower case";

/** Raw event data exported from a destination, read through the DuckDB engine. */
export interface ObservedSource {
  /** Destination name matching `AuditConfig.destinations`, e.g. "mixpanel". */
  destination: string;
  /**
   * Export layout. "generic" means one row per event with the columns named
   * in `columns`; the others are the vendors' standard raw-export layouts.
   */
  format: "mixpanel" | "amplitude" | "posthog" | "segment" | "generic";
  /**
   * File or glob relative to the config file's folder (e.g. "exports/mixpanel/*.json"),
   * which must stay inside it (the workspace, in MCP mode), or a session table name.
   */
  source: string;
  columns?: { event: string; timestamp: string; properties?: string };
}

export interface AuditConfig {
  /**
   * Repo paths are absolute after `loadConfig` (written relative to the config file).
   * `group` names the product a repo belongs to: the naming, near-duplicate and
   * property-consistency checks compare event names only within a group. Repos
   * without one form a single group, as for one product split over several repos;
   * give unrelated repos audited together different groups.
   */
  repos: {
    name: string;
    path: string;
    include?: string[];
    exclude?: string[];
    group?: string;
    /** Naming style for this repo, overriding the top-level `naming`; "off" skips the naming check here. */
    naming?: NamingStyle | "off";
  }[];
  /** Tracking plan file (absolute after `loadConfig`); format auto-detected when omitted. */
  plan?: { file: string; format?: "yaml" | "avo" | "segment-protocols" | "amplitude" | "mixpanel-lexicon" };
  observed?: ObservedSource[];
  /**
   * Functions that send events, beyond the SDKs and wrappers recognised
   * automatically (extractors bind wrappers by their declarations, so a
   * function returned by a hook or factory is found without config).
   * A declared wrapper overrides discovery for the calls it matches.
   */
  wrappers: {
    /**
     * Callee as written at call sites, e.g. "trackEvent" or "AnalyticsUtil.logEvent".
     * Matches exactly or as a dot-suffix ("telemetry.track" matches `this.telemetry.track`),
     * ignoring `?.` and `!`. A suffix match yields to an SDK or discovered wrapper the call is
     * bound to through imports or types, which then says where the name and properties are
     * (declared `destinations` still apply). A one-word callee (`capture`) names a function: on a
     * method call (`client.capture`) it only applies when discovery finds nothing, and a call
     * bound to a function the audit can read that sends nothing is left out when other functions
     * of that name do send events (`returnedBy` pins it down further). A call whose name argument
     * is an object literal (without `event.property`) is not taken as a call of this wrapper.
     */
    callee: string;
    /** Argument index holding the event name, or the property holding it in an object argument. */
    event: { arg: number; property?: string };
    /**
     * Where the properties object is: an argument, or a property of an object argument
     * (`{ arg: 0, property: "properties" }` for `capture({ event, distinctId, properties })`).
     * When omitted and the name sits in an object argument, the object's other keys are the properties.
     */
    properties?: { arg: number; property?: string };
    /** Destinations its events reach; default: whatever discovery found for the call, else none (any destination). */
    destinations?: string[];
    /**
     * Only calls of the function this factory returns, for one-word callees that unrelated code also
     * uses: `{ callee: capture, returnedBy: usePostHogCapture }` matches `const capture = usePostHogCapture()`,
     * `const { capture } = usePostHogCapture()` and parameters typed `ReturnType<typeof usePostHogCapture>`
     * (directly or through a type alias or object type in the same file), and no other `capture(...)`.
     */
    returnedBy?: string;
    /** Repos (by `repos[].name`) this wrapper applies to; default every repo in the config. */
    repos?: string[];
  }[];
  /**
   * Destination names are compared case-insensitively across code, plan, config and observed data.
   * SDKs recognised in code report posthog, segment, rudderstack, mixpanel, amplitude, ga4, heap, gtm,
   * firebase, snowplow, braze and vercel.
   * `ignoreEvents` lists events the destination's SDK sends by itself (beyond the built-in list for
   * each vendor, see `autoEvents`), which the data rules then never report as not sent by code.
   */
  destinations: Record<string, { transforms: DestinationTransform[]; ignoreEvents?: string[] }>;
  /** Expected naming style; when omitted, the dominant style in the code is inferred and outliers reported. */
  naming?: NamingStyle;
  includeTests: boolean;
  /** Limits the rules use; defaults in `DEFAULT_THRESHOLDS`. */
  thresholds?: Partial<Thresholds>;
  /** Turn rules off or change their severity, e.g. { naming_convention: "off", unplanned_event: "error" }. */
  rules?: Partial<Record<FindingRule, "off" | Finding["severity"]>>;
  /** Known findings to leave out. Every field given must match; event, property and path accept `*` globs. */
  ignore?: IgnoreEntry[];
  /**
   * "partial" when the configured repos are only part of what sends the planned events (one repo per CI
   * run): plan entries no scanned repo sends are then not reported as planned_not_in_code. Default "full".
   */
  planCoverage?: "full" | "partial";
  /**
   * Installed packages (under each repo's node_modules) whose source may be read, never executed,
   * to resolve event-name constants imported from them, e.g. ["@acme/analytics-events"].
   */
  resolvePackages?: string[];
}

export interface IgnoreEntry {
  rule?: FindingRule;
  event?: string;
  property?: string;
  /** Matched against "repo/file" of the finding's call sites, e.g. "web/src/legacy/**". */
  path?: string;
  /** Why it is ignored; shown in reports so ignores stay reviewable. */
  reason?: string;
}

export interface Thresholds {
  /**
   * observed_property_type_drift: a minority type, or a required property arriving missing or null,
   * is reported once it reaches this share of an event's arrivals (0-1) ...
   */
  driftMinShare: number;
  /** ... and this many events. */
  driftMinEvents: number;
  /**
   * near_duplicate_names and the rename suggestions: names one edit apart count as the same event
   * only when both are at least this long (after removing case, spaces and punctuation).
   */
  typoMinLength: number;
}

// ── Findings ──────────────────────────────────────────────────────────────

export type FindingRule =
  // code ↔ plan
  | "unplanned_event" // sent in code, not in the plan
  | "planned_not_in_code" // in the plan, no call site sends it
  | "property_unplanned" // a call sends a property the plan doesn't define
  | "property_missing" // a call omits a required planned property
  | "property_type_mismatch" // literal value type differs from the plan
  // plan/code ↔ data
  | "planned_not_observed" // in the plan (and maybe code) but never arrived
  | "observed_not_in_code" // arrived, but no call site sends it (dead plan, other client, renamed)
  | "observed_property_type_drift" // a property arrives with mixed or unexpected types
  // plan ↔ code or data
  | "deprecated_event_sent" // deprecated in the plan, but code still sends it or it still arrives
  // code hygiene (no plan or data needed)
  | "naming_convention" // name doesn't match the configured or dominant style
  | "near_duplicate_names" // e.g. "Signup Completed" vs "Sign Up Completed"
  | "inconsistent_properties" // call sites of one event send different property sets
  | "unresolved_event_name"; // dynamic name the checker could not resolve

export interface Finding {
  /**
   * Stable identity for baselines and SARIF partialFingerprints, so it survives unrelated edits.
   * Findings about an event as a whole (e.g. unplanned_event, property_missing across call sites,
   * naming_convention, planned_* and observed_*) hash rule, event, property, destination and the
   * repo or group only: fixing one of several call sites, or moving code, must not make the rest
   * look new. Findings inherently about one call site (unresolved_event_name) also hash its
   * repo/file, never line numbers. Set by runAudit on every finding it returns.
   */
  fingerprint?: string;
  rule: FindingRule;
  severity: "error" | "warning" | "info";
  event?: string;
  property?: string;
  /** The destination a data finding is about, as named in the observed sources. */
  destination?: string;
  message: string;
  /** Concrete suggestion, e.g. the rename or the plan entry to add. */
  fix?: string;
  evidence: {
    calls?: SourceLocation[];
    plan?: Pick<PlannedEvent, "name" | "source">;
    /** What arrived; absent when the finding is that nothing did (planned_not_observed). */
    observed?: Pick<ObservedEvent, "name" | "destination" | "count" | "lastSeen">;
  };
}

export interface AuditReport {
  generatedAt: string;
  summary: {
    /** Call sites in scope (test calls only with `includeTests`). */
    callSites: number;
    /** Exact event names plus distinct template patterns. */
    distinctEvents: number;
    /** Calls whose exact name is unknown: dynamic names, unresolved constants and templates. */
    unresolvedCallSites: number;
    plannedEvents: number;
    /** Distinct event names across all destinations. */
    observedEvents: number;
    findings: Record<Finding["severity"], number>;
  };
  findings: Finding[];
  /**
   * Problems reading the inputs that the findings can't show: files that could not be parsed,
   * declared wrappers that matched nothing, export rows without a name or timestamp, capped
   * property lists. Empty when everything was read.
   */
  warnings: string[];
  /** Per-repo coverage; set by runAudit whenever extraction coverage was passed in. */
  coverage?: RepoCoverage[];
  /**
   * Set by applyBaseline: how many findings were already in the baseline and how many are new,
   * so "no new findings" is distinguishable from "no baseline applied".
   */
  baseline?: { knownFindings: number; newFindings: number };
  /** Findings left out, by mechanism, so a quiet report is explainable. */
  suppressed?: {
    byRuleConfig: number;
    byIgnore: number;
    byComment: number;
    byBaseline: number;
    /** Each config ignore entry with how many findings it removed, so ignores (and their reasons) stay reviewable. */
    ignored?: { entry: IgnoreEntry; matched: number }[];
  };
}
