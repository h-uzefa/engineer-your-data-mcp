import { RULE_ORDER, RULES } from "../rules/index.js";
import { parseReport } from "../rules/input.js";
import type { AuditReport, Finding, FindingRule, SourceLocation } from "../types.js";

// The subset of SARIF 2.1.0 this report emits (OASIS SARIF v2.1.0, §3).

type Message = { text: string };
type SarifLevel = "error" | "warning" | "note";

export type SarifLocation = {
  physicalLocation: {
    artifactLocation: { uri: string; uriBaseId: string };
    region: { startLine: number; startColumn?: number };
  };
};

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
    invocations: { executionSuccessful: boolean; endTimeUtc: string }[];
    originalUriBaseIds?: Record<string, { description: Message }>;
    results: SarifResult[];
  }[];
};

const LEVEL: Record<Finding["severity"], SarifLevel> = { error: "error", warning: "warning", info: "note" };
/** GitHub code scanning resolves this base against the checked-out repository. */
const SOURCE_ROOT = "%SRCROOT%";

export interface SarifOptions {
  /**
   * Repo-relative path of a file, such as the tracking plan or the audit
   * config, where results without call sites are placed (line 1). GitHub code
   * scanning rejects the whole upload when any result has no location, so set
   * this for logs uploaded there.
   */
  anchorFile?: string;
  /**
   * Each repo's folder relative to the root GitHub resolves `%SRCROOT%`
   * against (the checkout), e.g. `{ web: "apps/web" }`. A listed repo's file
   * URIs are written under `%SRCROOT%` with that prefix, so code scanning can
   * annotate repos that are not at the checkout root. Use "" for the root.
   */
  repoRoots?: Record<string, string>;
}

/**
 * SARIF 2.1.0 log so findings show as GitHub code-scanning annotations.
 *
 * One result per finding, located at its call sites. Findings without call
 * sites (a planned event nobody sends, an observed event) have no location
 * unless `options.anchorFile` gives one. Without it the log is valid SARIF,
 * but GitHub code scanning refuses to process it if any such result is present.
 *
 * File URIs of repos listed in `options.repoRoots` are relative to
 * `%SRCROOT%`. Other repos' URIs are relative to the repo: when it is the only
 * repo the base is `%SRCROOT%`; otherwise each repo name is its own
 * `uriBaseId`, so results from different repos stay apart. Every base used is
 * declared in `originalUriBaseIds`; the anchor file is always under `%SRCROOT%`.
 */
export function toSarif(report: AuditReport, options: SarifOptions = {}): SarifLog {
  const { findings, generatedAt } = parseReport(report);
  const roots = new Map(
    Object.entries(options.repoRoots ?? {}).map(([repo, root]) => [repo, root.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "")]),
  );
  const unmapped = [...new Set(findings.flatMap((f) => f.evidence.calls?.map((c) => c.repo) ?? []))].filter((r) => !roots.has(r));
  const placeOf = (c: SourceLocation): Place => {
    const root = roots.get(c.repo);
    if (root !== undefined) return { uri: uriOf(root && root !== "." ? `${root}/${c.file}` : c.file), base: SOURCE_ROOT };
    // %SRCROOT% is a single repo's root only when no other repo shares it.
    return { uri: uriOf(c.file), base: unmapped.length > 1 || roots.size ? c.repo : SOURCE_ROOT };
  };
  const anchor = options.anchorFile ? anchorLocation(options.anchorFile) : undefined;
  const results = findings.map((f) => result(f, placeOf, anchor));

  const bases = new Set(results.flatMap((r) => r.locations?.map((l) => l.physicalLocation.artifactLocation.uriBaseId) ?? []));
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
        invocations: [{ executionSuccessful: true, endTimeUtc: utc(generatedAt) }],
        ...(bases.size ? { originalUriBaseIds } : {}),
        results,
      },
    ],
  };
}

type Place = { uri: string; base: string };

function result(f: Finding, placeOf: (c: SourceLocation) => Place, anchor: SarifLocation | undefined): SarifResult {
  const calls = f.evidence.calls ?? [];
  const locations = calls.length ? calls.map((c) => location(c, placeOf(c))) : anchor ? [anchor] : [];
  const properties = {
    ...(f.event !== undefined ? { event: f.event } : {}),
    ...(f.property !== undefined ? { property: f.property } : {}),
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
      artifactLocation: { uri: place.uri, uriBaseId: place.base },
      // SARIF columns are 1-based; a 0 column would make the log invalid, so it is left out.
      region: { startLine: c.line, ...(c.column >= 1 ? { startColumn: c.column } : {}) },
    },
  };
}

function anchorLocation(file: string): SarifLocation {
  const path = file.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  return { physicalLocation: { artifactLocation: { uri: uriOf(path), uriBaseId: SOURCE_ROOT }, region: { startLine: 1 } } };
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
