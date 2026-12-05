import { describe, expect, it } from "vitest";
import { UserError } from "../../src/engine/workspace.js";
import { MAX_MARKDOWN_CHARS, toMarkdown, toSarif } from "../../src/tracking/report/index.js";
import { RULES, runAudit } from "../../src/tracking/rules/index.js";
import type { AuditReport, Finding } from "../../src/tracking/types.js";
import { call, input, planned } from "./fixtures/rules/factory.js";
import { scenario } from "./fixtures/rules/scenario.js";
import { sarifProblems } from "./fixtures/report/sarif-check.js";

const report = runAudit(scenario());

function makeReport(findings: Finding[]): AuditReport {
  const count = (s: Finding["severity"]) => findings.filter((f) => f.severity === s).length;
  return {
    generatedAt: "2026-12-01T12:00:00Z",
    summary: {
      callSites: 10,
      distinctEvents: 5,
      unresolvedCallSites: 0,
      plannedEvents: 0,
      observedEvents: 0,
      findings: { error: count("error"), warning: count("warning"), info: count("info") },
    },
    findings,
    warnings: [],
  };
}

const at = (repo: string, file: string, line: number, column = 3) => ({ repo, file, line, column });

describe("toMarkdown", () => {
  it("matches the snapshot", async () => {
    await expect(toMarkdown(report)).toMatchFileSnapshot("./fixtures/report/scenario.md");
  });

  it("summarises counts and lists each rule once in the table", () => {
    const md = toMarkdown(report);
    const { error, warning, info } = report.summary.findings;
    expect(md).toContain(`**${error} errors, ${warning} warnings, ${info} info**`);
    for (const rule of new Set(report.findings.map((f) => f.rule))) {
      expect(md.match(new RegExp(`\\| \\S+ \\| [^|]+ \\(\`${rule}\`\\) \\| \\d+ \\|`, "g"))).toHaveLength(1);
    }
  });

  it("shows errors and warnings, and collapses info", () => {
    const md = toMarkdown(report);
    expect(md.indexOf("### Errors")).toBeLessThan(md.indexOf("### Warnings"));
    expect(md.indexOf("### Warnings")).toBeLessThan(md.indexOf("<details><summary><b>Info"));
    expect(md.trimEnd()).toMatch(/<\/details>\n\n<sub>Generated 2026-12-01T12:00:00Z by engineer-your-data\.<\/sub>$/);
  });

  it("says when there is nothing to report", () => {
    const md = toMarkdown(runAudit(input({ calls: [call("Signed Up")], plan: [planned("Signed Up")] })));
    expect(md).toContain("No findings.");
    expect(md).not.toContain("| Severity |");
  });

  it("prefixes locations with the repo only when several repos appear", () => {
    const one = makeReport([{ rule: "unplanned_event", severity: "warning", event: "A", message: "m", evidence: { calls: [at("web", "src/a.ts", 4)] } }]);
    expect(toMarkdown(one)).toContain("(`src/a.ts:4`)");
    const two = makeReport([
      { rule: "unplanned_event", severity: "warning", event: "A", message: "m", evidence: { calls: [at("web", "src/a.ts", 4), at("api", "lib/b.ts", 9)] } },
    ]);
    expect(toMarkdown(two)).toContain("(`web/src/a.ts:4`, `api/lib/b.ts:9`)");
  });

  it("shows three locations and counts the rest", () => {
    const calls = Array.from({ length: 5 }, (_, i) => at("web", "src/a.ts", i + 1));
    const md = toMarkdown(makeReport([{ rule: "unplanned_event", severity: "warning", event: "A", message: "m", evidence: { calls } }]));
    expect(md).toContain("(`src/a.ts:1`, `src/a.ts:2`, `src/a.ts:3` and 2 more)");
  });

  it("keeps names with line breaks or backticks on one list item", () => {
    const md = toMarkdown(
      makeReport([{ rule: "unplanned_event", severity: "warning", event: "a\nb", message: "`a\nb` is not planned.", evidence: { calls: [at("web", "src/we`ird.ts", 1)] } }]),
    );
    expect(md).toContain("- `a b` is not planned. (`` src/we`ird.ts:1 ``)");
  });

  it("stays under the comment limit by listing fewer findings per rule", () => {
    const rules = Object.keys(RULES) as Finding["rule"][];
    const findings: Finding[] = Array.from({ length: 3000 }, (_, i) => {
      const rule = rules[i % rules.length]!;
      return {
        rule,
        severity: RULES[rule].severity,
        event: `Event ${i}`,
        message: `\`Event ${i}\` ${"is a long message about a finding. ".repeat(8)}`,
        fix: "Do the thing.",
        evidence: { calls: [at("web", `src/feature-${i}/component.tsx`, i + 1)] },
      };
    });
    const md = toMarkdown(makeReport(findings));
    expect(md.length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
    expect(md).toMatch(/_…and \d+ more findings \(see the JSON or SARIF output\)\._/);
    // Every rule still appears in the table with its full count.
    for (const rule of rules) expect(md).toContain(`(\`${rule}\`) | ${findings.filter((f) => f.rule === rule).length} |`);
  });

  it("rejects something that is not a report", () => {
    expect(() => toMarkdown({ findings: [] } as unknown as AuditReport)).toThrow(UserError);
  });
});

describe("toSarif", () => {
  const sarif = toSarif(report);
  const run = sarif.runs[0]!;

  it("matches the snapshot", async () => {
    await expect(`${JSON.stringify(sarif, null, 2)}\n`).toMatchFileSnapshot("./fixtures/report/scenario.sarif.json");
  });

  it("is a SARIF 2.1.0 log with one run", () => {
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.$schema).toBe("https://json.schemastore.org/sarif-2.1.0.json");
    expect(sarif.runs).toHaveLength(1);
    expect(run.invocations).toEqual([{ executionSuccessful: true, endTimeUtc: "2026-12-01T12:00:00.000Z" }]);
  });

  it("describes every rule with the metadata code scanning requires", () => {
    const rules = run.tool.driver.rules;
    expect(run.tool.driver.name).toBe("engineer-your-data");
    expect(rules.map((r) => r.id)).toEqual(Object.keys(RULES));
    for (const r of rules) {
      expect(r.name).toMatch(/^[A-Z][A-Za-z]+$/);
      expect(r.shortDescription.text).toBe(RULES[r.id].title);
      expect(r.fullDescription.text.length).toBeGreaterThan(20);
      expect(r.help.text.length).toBeGreaterThan(20);
      expect(["error", "warning", "note"]).toContain(r.defaultConfiguration.level);
    }
    expect(rules.find((r) => r.id === "naming_convention")!.defaultConfiguration.level).toBe("note");
  });

  it("emits one result per finding with a matching rule index and level", () => {
    expect(run.results).toHaveLength(report.findings.length);
    run.results.forEach((result, i) => {
      const f = report.findings[i]!;
      expect(result.ruleId).toBe(f.rule);
      expect(run.tool.driver.rules[result.ruleIndex]!.id).toBe(f.rule);
      expect(result.level).toBe({ error: "error", warning: "warning", info: "note" }[f.severity]);
      expect(result.message.text).toBe(f.fix ? `${f.message} Fix: ${f.fix}` : f.message);
    });
  });

  it("locates results at their call sites and keeps results without any", () => {
    run.results.forEach((result, i) => {
      const calls = report.findings[i]!.evidence.calls ?? [];
      if (!calls.length) {
        expect(result.locations).toBeUndefined();
        return;
      }
      expect(result.locations!.map((l) => [l.physicalLocation.artifactLocation, l.physicalLocation.region])).toEqual(
        calls.map((c) => [{ uri: c.file, uriBaseId: c.repo }, { startLine: c.line, startColumn: c.column }]),
      );
    });
    expect(run.results.some((r) => !r.locations)).toBe(true);
  });

  it("declares each repo as a URI base when there are several", () => {
    expect(run.originalUriBaseIds).toEqual({
      api: { description: { text: 'Root of the "api" repository in the audit config.' } },
      web: { description: { text: 'Root of the "web" repository in the audit config.' } },
    });
  });

  it("uses %SRCROOT% for a single repo, encodes paths and omits unknown columns", () => {
    const single = toSarif(
      makeReport([{ rule: "unplanned_event", severity: "warning", event: "A", message: "m", evidence: { calls: [at("web", "src/my page#2.ts", 7, 0)] } }]),
    );
    // Declared too: GitHub's SARIF reference says relative URIs need it to be valid SARIF.
    expect(single.runs[0]!.originalUriBaseIds).toEqual({ "%SRCROOT%": { description: { text: "Root of the repository the audit ran in." } } });
    expect(single.runs[0]!.results[0]!.locations).toEqual([
      { physicalLocation: { artifactLocation: { uri: "src/my%20page%232.ts", uriBaseId: "%SRCROOT%" }, region: { startLine: 7 } } },
    ]);
  });

  it("places results without call sites at an anchor file, since GitHub rejects an upload with any unlocated result", () => {
    const anchored = toSarif(report, { anchorFile: "./tracking/plan.yml" }).runs[0]!;
    expect(anchored.results.every((r) => r.locations?.length)).toBe(true);
    const unlocated = report.findings.flatMap((f, i) => (f.evidence.calls?.length ? [] : [anchored.results[i]!]));
    expect(unlocated.length).toBeGreaterThan(0);
    for (const r of unlocated) {
      expect(r.locations).toEqual([
        { physicalLocation: { artifactLocation: { uri: "tracking/plan.yml", uriBaseId: "%SRCROOT%" }, region: { startLine: 1 } } },
      ]);
    }
    // Results at call sites keep their own locations.
    expect(anchored.results.filter((r) => !unlocated.includes(r))).toEqual(run.results.filter((r) => r.locations));
    expect(anchored.originalUriBaseIds).toHaveProperty("%SRCROOT%");
  });

  it("writes repos listed in repoRoots under %SRCROOT% with their folder, so repos below the checkout root are annotated", () => {
    const log = toSarif(
      makeReport([
        { rule: "unplanned_event", severity: "warning", event: "A", message: "m", evidence: { calls: [at("web", "src/a.ts", 3)] } },
        { rule: "unplanned_event", severity: "warning", event: "B", message: "m", evidence: { calls: [at("api", "lib/b.ts", 4)] } },
        { rule: "unplanned_event", severity: "warning", event: "C", message: "m", evidence: { calls: [at("other", "c.ts", 5)] } },
      ]),
      { repoRoots: { web: "./apps/web/", api: "" } },
    ).runs[0]!;
    const uris = log.results.map((r) => r.locations![0]!.physicalLocation.artifactLocation);
    expect(uris).toEqual([
      { uri: "apps/web/src/a.ts", uriBaseId: "%SRCROOT%" },
      { uri: "lib/b.ts", uriBaseId: "%SRCROOT%" },
      // A repo outside the checkout keeps paths relative to itself, under its own base.
      { uri: "c.ts", uriBaseId: "other" },
    ]);
    expect(Object.keys(log.originalUriBaseIds ?? {})).toEqual(["%SRCROOT%", "other"]);
  });

  it("carries the event, property and data evidence as properties", () => {
    const drift = run.results.find((r) => r.ruleId === "observed_property_type_drift")!;
    expect(drift.properties).toMatchObject({
      event: expect.any(String),
      property: expect.any(String),
      destination: "mixpanel",
      observed: { destination: "mixpanel" },
    });
  });

  it("passes the structural SARIF checks, and with an anchor every result is located as code scanning requires", () => {
    expect(sarifProblems(sarif)).toEqual([]);
    const placed = toSarif(
      { ...report, warnings: ["1 file could not be parsed"] },
      { anchorFile: "ci/tracking.config.yaml", repoRoots: { web: "apps/web" }, repoUris: { api: "file:///srv/api" } },
    );
    expect(sarifProblems(placed, { requireLocations: true })).toEqual([]);
    expect(sarifProblems(toSarif(report), { requireLocations: true }).length).toBeGreaterThan(0);
  });

  it("writes repos outside the checkout relative to their own base, never as absolute file URIs", () => {
    const log = toSarif(
      makeReport([
        { rule: "unplanned_event", severity: "warning", event: "A", message: "m", evidence: { calls: [at("web", "src/a b.ts", 3)] } },
        { rule: "unplanned_event", severity: "warning", event: "B", message: "m", evidence: { calls: [at("api", "lib/b.ts", 4)] } },
      ]),
      { repoRoots: { web: "" }, repoUris: { api: "file:///private/tmp/corpus/api/" } },
    ).runs[0]!;
    expect(log.results.map((r) => r.locations![0]!.physicalLocation.artifactLocation)).toEqual([
      { uri: "src/a%20b.ts", uriBaseId: "%SRCROOT%" },
      { uri: "lib/b.ts", uriBaseId: "api" },
    ]);
    expect(log.originalUriBaseIds).toEqual({
      "%SRCROOT%": { description: { text: "Root of the repository the audit ran in." } },
      api: { description: { text: 'Root of the "api" repository in the audit config, outside the repository the audit ran in.' } },
    });
    expect(JSON.stringify(log)).not.toContain("file:");
  });

  it("gives a lone repo outside the checkout its own base instead of %SRCROOT%", () => {
    const log = toSarif(makeReport([{ rule: "unplanned_event", severity: "warning", event: "A", message: "m", evidence: { calls: [at("api", "lib/b.ts", 4)] } }]), {
      repoUris: { api: "file:///srv/api" },
    }).runs[0]!;
    expect(log.results[0]!.locations![0]!.physicalLocation.artifactLocation).toEqual({ uri: "lib/b.ts", uriBaseId: "api" });
  });

  it("points results about a planned event at its line in the plan, and data results at their destination in the config", () => {
    const log = toSarif(report, {
      anchorFile: "tracking.config.yaml",
      anchorLines: { mixpanel: 12 },
      planFile: { path: "plans/tracking-plan.yaml" },
      planLines: { "Report Downloaded": 40 },
    }).runs[0]!;
    const unlocated = report.findings.flatMap((f, i) => (f.evidence.calls?.length ? [] : [{ f, r: log.results[i]! }]));
    const where = (r: (typeof log.results)[number]) => {
      const p = r.locations![0]!.physicalLocation;
      return `${p.artifactLocation.uri}:${p.region.startLine}`;
    };
    const byRule = unlocated.map(({ f, r }) => `${f.rule} ${f.event ?? ""} -> ${where(r)}`);
    expect(byRule).toContain("planned_not_in_code Report Downloaded -> plans/tracking-plan.yaml:40");
    expect(byRule).toContain("planned_not_observed Report Downloaded -> plans/tracking-plan.yaml:40");
    expect(byRule).toContain("observed_not_in_code Old Onboarding Step -> tracking.config.yaml:12");
    // A plan entry without a known line falls back to the top of the plan; a plan outside the checkout keeps only its name.
    const elsewhere = toSarif(
      makeReport([
        { rule: "planned_not_in_code", severity: "warning", event: "X", message: "m", evidence: { plan: { name: "X", source: "yaml" } } },
        { rule: "observed_not_in_code", severity: "warning", event: "Y", destination: "posthog", message: "m", evidence: {} },
      ]),
      { anchorFile: { uri: "file:///etc/audit/tracking%20config.yaml" }, anchorLines: { posthog: 7 }, planFile: { uri: "file:///plans/plan.yaml" } },
    ).runs[0]!;
    expect(elsewhere.results.map((r) => r.locations)).toEqual([
      [{ physicalLocation: { artifactLocation: { uri: "plan.yaml", uriBaseId: "PLANROOT" }, region: { startLine: 1 } } }],
      [{ physicalLocation: { artifactLocation: { uri: "tracking%20config.yaml", uriBaseId: "CONFIGROOT" }, region: { startLine: 7 } } }],
    ]);
    expect(Object.keys(elsewhere.originalUriBaseIds ?? {})).toEqual(["CONFIGROOT", "PLANROOT"]);
    expect(sarifProblems({ ...toSarif(makeReport([])), runs: [elsewhere] }, { requireLocations: true })).toEqual([]);
  });

  it("reports the input warnings as tool execution notifications", () => {
    const log = toSarif({ ...makeReport([]), warnings: ["2 files could not be parsed and were skipped"] }).runs[0]!;
    expect(log.invocations[0]!.toolExecutionNotifications).toEqual([
      { level: "warning", message: { text: "2 files could not be parsed and were skipped" } },
    ]);
    expect(run.invocations[0]!.toolExecutionNotifications).toBeUndefined();
  });

  it("converts offsets in generatedAt to UTC", () => {
    const shifted = toSarif({ ...makeReport([]), generatedAt: "2026-12-01T14:00:00+02:00" });
    expect(shifted.runs[0]!.invocations[0]!.endTimeUtc).toBe("2026-12-01T12:00:00.000Z");
    expect(shifted.runs[0]!.results).toEqual([]);
  });
});
