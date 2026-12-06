import { RULE_ORDER, RULES } from "../rules/index.js";
import { parseReport } from "../rules/input.js";
import type { AuditReport, Finding, FindingRule, SourceLocation } from "../types.js";

// The subset of SARIF 2.1.0 this report emits (OASIS SARIF v2.1.0, §3).

type Message = { text: string };
type SarifLevel = "error" | "warning" | "note";

export type SarifLocation = {
  physicalLocation: {
    /** Relative to `uriBaseId`; `uriBaseId` is absent only for a non-`file:` URI given as a `{ uri }` file. */
    artifactLocation: { uri: string; uriBaseId?: string };
    region: { startLine: number; startColumn?: number };
  };
};

export type SarifNotification = { level: "warning"; message: Message };

export type SarifResult = {
  ruleId: FindingRule;
  ruleIndex: number;
  level: SarifLevel;
  message: Message;
  locations?: SarifLocation[];
  /** The finding's fingerprint, so code scanning tracks an alert across commits as baselines do. */
  partialFingerprints?: Record<string, string>;
  properties?: Record<string, unknown>;
};

export type SarifLog = {
  $schema: string;
  version: "2.1.0";
  runs: {
    tool: {
      driver: {
        name: string;
        informationUri: string;
        version?: string;
        semanticVersion?: string;
        rules: {
          id: FindingRule;
          name: string;
          shortDescription: Message;
          fullDescription: Message;
          help: Message;
          defaultConfiguration: { level: SarifLevel };
        }[];
      };
    };
    invocations: { executionSuccessful: boolean; endTimeUtc: string; toolExecutionNotifications?: SarifNotification[] }[];
    originalUriBaseIds?: Record<string, { description: Message }>;
    results: SarifResult[];
  }[];
};

const LEVEL: Record<Finding["severity"], SarifLevel> = { error: "error", warning: "warning", info: "note" };
/** GitHub code scanning resolves this base against the checked-out repository. */
const SOURCE_ROOT = "%SRCROOT%";
/** Bases for an anchor file or plan outside the checkout, given as `{ uri }`. */
const CONFIG_ROOT = "CONFIGROOT";
const PLAN_ROOT = "PLANROOT";
/** Key of the finding fingerprint in `partialFingerprints`; versioned as SARIF recommends. */
export const FINGERPRINT_KEY = "trackingAuditFingerprint/v1";
/** GitHub code scanning uses only the first location and accepts at most 10 per result. */
const MAX_LOCATIONS = 10;

/**
 * A file outside the repos that results can point at: a path relative to
 * `%SRCROOT%`, or a `file:` URI of a file outside the checkout, of which only
 * the file name is written (relative to its own base, so the log carries no
 * machine paths).
 */
export type SarifFile = { path: string } | { uri: string };

export interface SarifOptions {
  /** The audit's version, written as the driver's `version` (and `semanticVersion` when it is one). */
  version?: string;
  /**
   * The file, usually the audit config, where results without call sites or a
   * plan entry are placed: at `anchorLines[destination]` for data findings
   * (the line naming that destination, see `destinationLines`), else line 1.
   * GitHub code scanning rejects the whole upload when any result has no
   * location, so set this for logs uploaded there. A string is a path
   * relative to `%SRCROOT%`.
   */
  anchorFile?: string | SarifFile;
  /** Lines of `anchorFile` by destination name. */
  anchorLines?: Record<string, number>;
  /** The tracking plan: results about a planned event without call sites point at its entry here. */
  planFile?: SarifFile;
  /** Line of each planned event's entry in `planFile` (line 1 when missing). */
  planLines?: Record<string, number>;
  /**
   * Each repo's folder relative to the root GitHub resolves `%SRCROOT%`
   * against (the checkout), e.g. `{ web: "apps/web" }`. A listed repo's file
   * URIs are written under `%SRCROOT%` with that prefix, so code scanning can
   * annotate repos that are not at the checkout root. Use "" for the root.
   */
  repoRoots?: Record<string, string>;
  /**
   * Repos outside the checkout, keyed by name (the values, their `file:`
   * URIs, are not written). Their file URIs are relative to a base named
   * after the repo, as for any repo not in `repoRoots`, even when it is the
   * only repo.
   */
  repoUris?: Record<string, string>;
}

/**
 * SARIF 2.1.0 log so findings show as GitHub code-scanning annotations.
 *
 * One result per finding, located at its call sites (the first 10). Findings
 * without call sites point at the planned event's entry in `options.planFile`,
 * or else at `options.anchorFile`; without either they have no location. Such
 * a log is valid SARIF, but GitHub code scanning refuses to process it.
 *
 * Every file URI is relative, with a `uriBaseId` declared in
 * `originalUriBaseIds` (without its absolute location, so no machine path is
 * written). Repos listed in `options.repoRoots` are under `%SRCROOT%`. Other
 * repos' URIs are relative to the repo: when it is the only repo and none is
 * outside the checkout the base is `%SRCROOT%`; otherwise each repo name is
 * its own base, so results from different repos stay apart.
 *
 * Each result carries the finding's fingerprint in `partialFingerprints`. The
 * report's warnings (input problems and coverage gaps) become tool execution
 * notifications of the run.
 */
export function toSarif(report: AuditReport, options: SarifOptions = {}): SarifLog {
  const { findings, generatedAt, warnings } = parseReport(report);
  const roots = new Map(Object.entries(options.repoRoots ?? {}).map(([repo, root]) => [repo, cleanPath(root)]));
  const outside = new Set(Object.keys(options.repoUris ?? {}).filter((repo) => !roots.has(repo)));
  const unmapped = [...new Set(findings.flatMap((f) => f.evidence.calls?.map((c) => c.repo) ?? []))].filter((r) => !roots.has(r));
  const ownBases = unmapped.length > 1 || roots.size > 0 || outside.size > 0;
  const placeOf = (c: SourceLocation): Place => {
    const root = roots.get(c.repo);
    if (root !== undefined) return { uri: uriOf(root && root !== "." ? `${root}/${c.file}` : c.file), base: SOURCE_ROOT };
    // %SRCROOT% is a single repo's root only when no other repo shares it and it is not outside the checkout.
    return { uri: uriOf(c.file), base: ownBases ? c.repo : SOURCE_ROOT };
  };
  const anchorFile = typeof options.anchorFile === "string" ? { path: options.anchorFile } : options.anchorFile;
  const fallback = (f: Finding): SarifLocation | undefined => {
    if (f.evidence.plan && options.planFile) return fileLocation(options.planFile, PLAN_ROOT, lineIn(options.planLines, f.evidence.plan.name));
    const destination = f.destination ?? f.evidence.observed?.destination;
    return anchorFile ? fileLocation(anchorFile, CONFIG_ROOT, lineIn(options.anchorLines, destination)) : undefined;
  };
  const results = findings.map((f) => result(f, placeOf, fallback));

  const bases = new Set(
    results.flatMap((r) => r.locations?.flatMap((l) => (l.physicalLocation.artifactLocation.uriBaseId ? [l.physicalLocation.artifactLocation.uriBaseId] : [])) ?? []),
  );
  const originalUriBaseIds = Object.fromEntries([...bases].sort().map((base) => [base, { description: { text: describeBase(base, outside) } }]));
  const version = options.version;

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "engineer-your-data",
            informationUri: "https://github.com/saratihq/engineer-your-data-mcp",
            ...(version ? { version, ...(SEMVER.test(version) ? { semanticVersion: version } : {}) } : {}),
            rules: RULE_ORDER.map((id) => ({
              id,
              name: id.replace(/(^|_)(\w)/g, (_, __, c: string) => c.toUpperCase()),
              shortDescription: { text: RULES[id].title },
              fullDescription: { text: RULES[id].description },
              help: { text: RULES[id].description },
              defaultConfiguration: { level: LEVEL[RULES[id].severity] },
            })),
          },
        },
        invocations: [
          {
            executionSuccessful: true,
            endTimeUtc: utc(generatedAt),
            ...(warnings.length ? { toolExecutionNotifications: warnings.map((text) => ({ level: "warning" as const, message: { text } })) } : {}),
          },
        ],
        ...(bases.size ? { originalUriBaseIds } : {}),
        results,
      },
    ],
  };
}

/** Semantic Versioning 2.0.0, which `semanticVersion` must follow. */
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function describeBase(base: string, outside: ReadonlySet<string>): string {
  if (base === SOURCE_ROOT) return "Root of the repository the audit ran in.";
  if (base === CONFIG_ROOT) return "Folder of the audit config file, outside the repository the audit ran in.";
  if (base === PLAN_ROOT) return "Folder of the tracking plan, outside the repository the audit ran in.";
  return `Root of the "${base}" repository in the audit config${outside.has(base) ? ", outside the repository the audit ran in" : ""}.`;
}

type Place = { uri: string; base: string };

function result(f: Finding, placeOf: (c: SourceLocation) => Place, fallback: (f: Finding) => SarifLocation | undefined): SarifResult {
  const calls = (f.evidence.calls ?? []).slice(0, MAX_LOCATIONS);
  const anchor = calls.length ? undefined : fallback(f);
  const locations = calls.length ? calls.map((c) => location(c, placeOf(c))) : anchor ? [anchor] : [];
  const properties = {
    ...(f.event !== undefined ? { event: f.event } : {}),
    ...(f.property !== undefined ? { property: f.property } : {}),
    ...(f.destination !== undefined ? { destination: f.destination } : {}),
    ...(f.evidence.plan ? { plan: f.evidence.plan } : {}),
    ...(f.evidence.observed ? { observed: f.evidence.observed } : {}),
  };
  return {
    ruleId: f.rule,
    ruleIndex: RULE_ORDER.indexOf(f.rule),
    level: LEVEL[f.severity],
    message: { text: f.fix ? `${f.message} Fix: ${f.fix}` : f.message },
    ...(locations.length ? { locations } : {}),
    ...(f.fingerprint ? { partialFingerprints: { [FINGERPRINT_KEY]: f.fingerprint } } : {}),
    ...(Object.keys(properties).length ? { properties } : {}),
  };
}

function location(c: SourceLocation, place: Place): SarifLocation {
  return {
    physicalLocation: {
      artifactLocation: { uri: place.uri, uriBaseId: place.base },
      // SARIF columns are 1-based; a 0 column would make the log invalid, so it is left out.
      region: { startLine: c.line, ...(c.column >= 1 ? { startColumn: c.column } : {}) },
    },
  };
}

/**
 * The line `lines` gives for `key`, else 1. Only own entries count: names come
 * from plans and data, and an event called `constructor` must not pick up
 * `Object.prototype.constructor` (a `null` startLine makes the log invalid).
 */
function lineIn(lines: Record<string, number> | undefined, key: string | undefined): number {
  const line = lines && key !== undefined && Object.hasOwn(lines, key) ? lines[key] : undefined;
  return typeof line === "number" && Number.isInteger(line) && line >= 1 ? line : 1;
}

/**
 * A location in a file outside the repos. A `file:` URI is written as its file
 * name relative to `outsideBase`; any other URI (an https link, say) as given.
 */
function fileLocation(file: SarifFile, outsideBase: string, line: number): SarifLocation {
  const artifactLocation = "path" in file ? { uri: uriOf(cleanPath(file.path)), uriBaseId: SOURCE_ROOT } : outsideUri(file.uri, outsideBase);
  return { physicalLocation: { artifactLocation, region: { startLine: Math.max(1, Math.floor(line)) } } };
}

function outsideUri(uri: string, base: string): { uri: string; uriBaseId?: string } {
  if (!/^file:/i.test(uri)) return { uri };
  const name = decodeURIComponent(new URL(uri).pathname.replace(/\/+$/, "").split("/").at(-1) ?? "");
  return { uri: uriOf(name), uriBaseId: base };
}

function cleanPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
}

/** Percent-encode each segment so paths with spaces or `#` stay valid URI references. */
function uriOf(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** SARIF timestamps are UTC; `generatedAt` may carry an offset. */
function utc(timestamp: string): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? timestamp : date.toISOString();
}
