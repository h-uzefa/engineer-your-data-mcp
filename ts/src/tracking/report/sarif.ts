import { RULE_ORDER, RULES } from "../rules/index.js";
import { parseReport } from "../rules/input.js";
import type { AuditReport, Finding, FindingRule, SourceLocation } from "../types.js";

// The subset of SARIF 2.1.0 this report emits (OASIS SARIF v2.1.0, §3).

type Message = { text: string };
type SarifLevel = "error" | "warning" | "note";

export type SarifLocation = {
  physicalLocation: {
    /** `uriBaseId` is absent for absolute `file:` URIs (files outside the checkout). */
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

/** A file outside the repos that results can point at: relative to `%SRCROOT%`, or an absolute `file:` URI. */
export type SarifFile = { path: string } | { uri: string };

export interface SarifOptions {
  /**
   * The file, usually the audit config, where results without call sites or a
   * plan entry are placed: at `anchorLines[destination]` for data findings
   * (the line naming that destination), else line 1. GitHub code scanning
   * rejects the whole upload when any result has no location, so set this for
   * logs uploaded there. A string is a path relative to `%SRCROOT%`.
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
   * Absolute `file:` URIs of repos outside the checkout. Their results get
   * absolute URIs, which viewers open directly; GitHub keeps them but cannot
   * show them on a file of the uploading repository.
   */
  repoUris?: Record<string, string>;
}

/**
 * SARIF 2.1.0 log so findings show as GitHub code-scanning annotations.
 *
 * One result per finding, located at its call sites. Findings without call
 * sites point at the planned event's entry in `options.planFile`, or else at
 * `options.anchorFile`; without either they have no location. Such a log is
 * valid SARIF, but GitHub code scanning refuses to process it.
 *
 * File URIs of repos listed in `options.repoRoots` are relative to
 * `%SRCROOT%`, and those in `options.repoUris` are absolute. Other repos' URIs
 * are relative to the repo: when it is the only repo the base is `%SRCROOT%`;
 * otherwise each repo name is its own `uriBaseId`, so results from different
 * repos stay apart. Every base used is declared in `originalUriBaseIds`.
 *
 * The report's warnings become tool execution notifications of the run.
 */
export function toSarif(report: AuditReport, options: SarifOptions = {}): SarifLog {
  const { findings, generatedAt, warnings } = parseReport(report);
  const roots = new Map(Object.entries(options.repoRoots ?? {}).map(([repo, root]) => [repo, cleanPath(root)]));
  const absolute = new Map(Object.entries(options.repoUris ?? {}).map(([repo, uri]) => [repo, uri.replace(/\/+$/, "")]));
  const unmapped = [...new Set(findings.flatMap((f) => f.evidence.calls?.map((c) => c.repo) ?? []))].filter(
    (r) => !roots.has(r) && !absolute.has(r),
  );
  const placeOf = (c: SourceLocation): Place => {
    const root = roots.get(c.repo);
    if (root !== undefined) return { uri: uriOf(root && root !== "." ? `${root}/${c.file}` : c.file), base: SOURCE_ROOT };
    const repoUri = absolute.get(c.repo);
    if (repoUri !== undefined) return { uri: `${repoUri}/${uriOf(c.file)}` };
    // %SRCROOT% is a single repo's root only when no other repo shares it.
    return { uri: uriOf(c.file), base: unmapped.length > 1 || roots.size || absolute.size ? c.repo : SOURCE_ROOT };
  };
  const anchorFile = typeof options.anchorFile === "string" ? { path: options.anchorFile } : options.anchorFile;
  const fallback = (f: Finding): SarifLocation | undefined => {
    if (f.evidence.plan && options.planFile) return fileLocation(options.planFile, options.planLines?.[f.evidence.plan.name] ?? 1);
    const destination = f.destination ?? f.evidence.observed?.destination;
    return anchorFile ? fileLocation(anchorFile, (destination && options.anchorLines?.[destination]) || 1) : undefined;
  };
  const results = findings.map((f) => result(f, placeOf, fallback));

  const bases = new Set(
    results.flatMap((r) => r.locations?.flatMap((l) => (l.physicalLocation.artifactLocation.uriBaseId ? [l.physicalLocation.artifactLocation.uriBaseId] : [])) ?? []),
  );
  const originalUriBaseIds = Object.fromEntries(
    [...bases].sort().map((base) => [
      base,
      { description: { text: base === SOURCE_ROOT ? "Root of the repository the audit ran in." : `Root of the "${base}" repository in the audit config.` } },
    ]),
  );

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "engineer-your-data",
            informationUri: "https://github.com/h-uzefa/engineer-your-data-mcp",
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

type Place = { uri: string; base?: string };

function result(f: Finding, placeOf: (c: SourceLocation) => Place, fallback: (f: Finding) => SarifLocation | undefined): SarifResult {
  const calls = f.evidence.calls ?? [];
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
    ...(Object.keys(properties).length ? { properties } : {}),
  };
}

function location(c: SourceLocation, place: Place): SarifLocation {
  return {
    physicalLocation: {
      artifactLocation: { uri: place.uri, ...(place.base ? { uriBaseId: place.base } : {}) },
      // SARIF columns are 1-based; a 0 column would make the log invalid, so it is left out.
      region: { startLine: c.line, ...(c.column >= 1 ? { startColumn: c.column } : {}) },
    },
  };
}

function fileLocation(file: SarifFile, line: number): SarifLocation {
  const artifactLocation = "uri" in file ? { uri: file.uri } : { uri: uriOf(cleanPath(file.path)), uriBaseId: SOURCE_ROOT };
  return { physicalLocation: { artifactLocation, region: { startLine: Math.max(1, Math.floor(line)) } } };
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
