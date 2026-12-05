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

/**
 * SARIF 2.1.0 log so findings show as GitHub code-scanning annotations.
 *
 * One result per finding, located at its call sites. Findings without call
 * sites (a planned event nobody sends, an observed event) are kept without
 * locations; GitHub code scanning does not display those, other SARIF viewers do.
 *
 * File URIs are relative to their repo. With one repo the base is
 * `%SRCROOT%`; with several, each repo name is its own `uriBaseId` (declared
 * in `originalUriBaseIds`), so results from different repos stay apart.
 */
export function toSarif(report: AuditReport): SarifLog {
  const { findings, generatedAt } = parseReport(report);
  const repos = [...new Set(findings.flatMap((f) => f.evidence.calls?.map((c) => c.repo) ?? []))].sort();
  const baseOf = (repo: string) => (repos.length > 1 ? repo : SOURCE_ROOT);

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
        ...(repos.length > 1
          ? {
              originalUriBaseIds: Object.fromEntries(
                repos.map((repo) => [repo, { description: { text: `Root of the "${repo}" repository in the audit config.` } }]),
              ),
            }
          : {}),
        results: findings.map((f) => result(f, baseOf)),
      },
    ],
  };
}

function result(f: Finding, baseOf: (repo: string) => string): SarifResult {
  const locations = (f.evidence.calls ?? []).map((c) => location(c, baseOf(c.repo)));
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

function location(c: SourceLocation, uriBaseId: string): SarifLocation {
  return {
    physicalLocation: {
      // Percent-encode each segment so paths with spaces or `#` stay valid URI references.
      artifactLocation: { uri: c.file.split("/").map(encodeURIComponent).join("/"), uriBaseId },
      // SARIF columns are 1-based; a 0 column would make the log invalid, so it is left out.
      region: { startLine: c.line, ...(c.column >= 1 ? { startColumn: c.column } : {}) },
    },
  };
}

/** SARIF timestamps are UTC; `generatedAt` may carry an offset. */
function utc(timestamp: string): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? timestamp : date.toISOString();
}
