import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { destinationLines, FINGERPRINT_KEY, MAX_MARKDOWN_CHARS, toMarkdown, toSarif } from "../../src/tracking/report/index.js";
import { applyBaseline, runAudit, type AuditInput } from "../../src/tracking/rules/index.js";
import type { AuditReport } from "../../src/tracking/types.js";
import { call, candidate, config, coverage, input, planned } from "./fixtures/rules/factory.js";
import { scenario } from "./fixtures/rules/scenario.js";
import { sarifProblems } from "./fixtures/report/sarif-check.js";

const audit = (parts: Partial<AuditInput>): AuditReport => runAudit(input(parts));
const thin = [
  coverage("web", { filesScanned: 0, callSites: 0 }),
  coverage("api", {
    callSites: 0,
    unsupportedFiles: { ".py": 412, ".swift": 80 },
    silentAnalyticsImports: ["posthog-node"],
    candidateWrappers: [candidate("logActivity", 3, "name"), candidate("platform.analytics.logEvent", 64)],
  }),
];

/** The body of the first fenced block with this info string. */
function fenced(md: string, info: string): string {
  const match = new RegExp("^(`{3,})" + info + "\\n([\\s\\S]*?)\\n\\1$", "m").exec(md);
  if (!match) throw new Error(`no ${info} block in:\n${md}`);
  return match[2]!;
}

describe("toMarkdown: coverage", () => {
  const md = toMarkdown(audit({ calls: [], coverage: thin }));

  it("warns at the top that nothing in code was checked, so an empty report is not a clean pass", () => {
    expect(md.indexOf("> [!WARNING]")).toBeGreaterThan(0);
    expect(md.indexOf("> [!WARNING]")).toBeLessThan(md.indexOf("**0 errors"));
    expect(md).toContain("> No tracking calls were found in the audited code, so nothing in code was checked. This is not a clean pass");
    expect(md).toContain("No findings, but nothing in code was checked: see the warning above.");
    expect(md).not.toMatch(/^No findings\.$/m);
  });

  it("puts a coverage table near the top, before the warnings", () => {
    expect(md.indexOf("### Coverage")).toBeLessThan(md.indexOf("No findings"));
    expect(md).toContain(
      [
        "| Repo | Files scanned | Unsupported files | Call sites | Candidate wrappers |",
        "|---|--:|---|--:|--:|",
        "| `web` | 0 | none | 0 | 0 |",
        "| `api` | 120 | 412 .py and 80 .swift | 0 | 2 |",
      ].join("\n"),
    );
    expect(md).toContain("**Analytics imports with no recognised call:** `api`: `posthog-node`. Events sent through them are not audited.");
  });

  it("suggests wrapper entries as YAML that pastes into the config", () => {
    expect(md).toContain("**2 functions look like tracking calls but were not recognised.** If they send events, add them to the audit config:");
    const yaml = fenced(md, "yaml");
    expect(yaml).toContain("  # api: 64 call sites, e.g. src/editor/save.ts:42. 64 calls pass an event-like name in property `type`");
    expect(parse(yaml)).toEqual({
      wrappers: [
        { callee: "platform.analytics.logEvent", event: { arg: 0, property: "type" } },
        { callee: "logActivity", event: { arg: 0, property: "name" } },
      ],
    });
  });

  it("suggests a wrapper several repos share once", () => {
    const shared = [coverage("web", { candidateWrappers: [candidate("track", 5)] }), coverage("api", { candidateWrappers: [candidate("track", 2)] })];
    const yaml = fenced(toMarkdown(audit({ calls: [call("Signed Up")], coverage: shared })), "yaml");
    expect(yaml).toContain("# web, api: 7 call sites");
    expect(parse(yaml)).toEqual({ wrappers: [{ callee: "track", event: { arg: 0, property: "type" } }] });
  });

  it("has no coverage section when every repo was read and sends events", () => {
    const md = toMarkdown(audit({ calls: [call("Signed Up")], coverage: [coverage("web"), coverage("api")] }));
    expect(md).not.toContain("### Coverage");
    expect(md).not.toContain("[!WARNING]");
    expect(md).toContain("No findings.");
  });

  it("stays under the comment limit with many repos, candidates and very long names", () => {
    const long = "x".repeat(100_000);
    const many = Array.from({ length: 300 }, (_, r) =>
      coverage(`repo-${r}-${long.slice(0, 500)}`, {
        callSites: 0,
        unsupportedFiles: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`.ext${i}`, i + 1])),
        silentAnalyticsImports: [`pkg-${long.slice(0, 2000)}`],
        candidateWrappers: Array.from({ length: 50 }, (_, i) => ({ ...candidate(`fn${r}_${i}_${long.slice(0, 300)}`, i + 1), reason: long })),
      }),
    );
    const calls = Array.from({ length: 50 }, (_, i) => call(`${long}${i}`, { file: `src/${long.slice(0, 1000)}/${i}.ts` }));
    const report = audit({ calls, plan: [planned("Signed Up")], coverage: many, warnings: [long, long, long] });
    const md = toMarkdown(report);
    expect(md.length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
    expect(md).toContain("### Coverage");
    expect(md).toContain("_…and 280 more repos_");
  });

  it("falls back to the counts and rule table when even the shortest listing is too long", () => {
    // A suggested wrapper is never cut, since a cut entry would not paste; a huge one forces the fallback.
    const huge = [coverage("web", { candidateWrappers: [candidate(`fn_${"x".repeat(60_000)}`, 3)] })];
    const report = audit({ calls: [], plan: [planned("Signed Up")], coverage: huge });
    const md = toMarkdown(report);
    expect(md.length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
    expect(md).toContain("> [!WARNING]");
    expect(md).toContain("| warning | Planned event never sent (`planned_not_in_code`) | 1 |");
    expect(md).toContain("_The findings are too long to list in a comment; see the JSON or SARIF output._");
  });
});

describe("toMarkdown: what was left out", () => {
  const snake = ["user_signed_in", "workspace_created", "api_key_created", "webhook_failed", "export_finished"].map((n) => call(n, { repo: "api" }));

  it("counts findings left out by rule settings, ignore entries and comments", () => {
    const calls = [...snake, call("Billing Updated", { repo: "api", suppress: ["naming_convention"] }), call("Logged In"), call("Signed Up", { file: "src/legacy/a.ts" })];
    const report = audit({
      calls,
      plan: [planned("Report Downloaded")],
      config: config({ rules: { planned_not_in_code: "off" }, ignore: [{ path: "web/src/legacy/**", reason: "being deleted" }] }),
    });
    expect(report.suppressed).toEqual({ byRuleConfig: 1, byIgnore: 1, byComment: 1, byBaseline: 0 });
    expect(toMarkdown(report)).toContain(
      "Not shown: 3 findings (1 of rules turned off in the config, 1 matching `ignore` entries, 1 silenced by `tracking-audit-ignore` comments).",
    );
  });

  it("says how many findings are new since the baseline", () => {
    const report = runAudit(scenario());
    const md = toMarkdown(applyBaseline(report, report.findings.slice(3).map((f) => f.fingerprint!)));
    expect(md).toMatch(/\*\*\d+ errors?, \d+ warnings?, \d+ info\*\* \(3 new since baseline\) · /);
    expect(md).toContain(`Not shown: ${report.findings.length - 3} findings (${report.findings.length - 3} already in the baseline).`);
    expect(toMarkdown(applyBaseline(report, report))).toContain("No new findings since the baseline.");
  });

  it("lists findings under the severity their rule settings give them", () => {
    const report = runAudit({ ...scenario(), config: { ...scenario().config, rules: { naming_convention: "error" } } });
    const md = toMarkdown(report);
    const errors = md.slice(md.indexOf("### Errors"), md.indexOf("### Warnings"));
    expect(errors).toContain("**Event name breaks the naming convention** (`naming_convention`, 2)");
    expect(md).toContain("| error | Event name breaks the naming convention (`naming_convention`) | 2 |");
    expect(md).not.toContain("| info | Event name breaks the naming convention");
  });
});

describe("toSarif: fingerprints, version and coverage", () => {
  const report = runAudit(scenario());

  it("carries each finding's fingerprint as a partial fingerprint", () => {
    const results = toSarif(report).runs[0]!.results;
    expect(results.map((r) => r.partialFingerprints?.[FINGERPRINT_KEY])).toEqual(report.findings.map((f) => f.fingerprint));
  });

  it("writes the version, as a semantic version when it is one, and keeps the one-argument call", () => {
    expect(toSarif(report, { version: "0.4.0" }).runs[0]!.tool.driver).toMatchObject({ version: "0.4.0", semanticVersion: "0.4.0" });
    const local = toSarif(report, { version: "0.4.0-dev+abc123" }).runs[0]!.tool.driver;
    expect(local).toMatchObject({ version: "0.4.0-dev+abc123", semanticVersion: "0.4.0-dev+abc123" });
    const custom = toSarif(report, { version: "main@4f2a" }).runs[0]!.tool.driver;
    expect(custom.version).toBe("main@4f2a");
    expect(custom).not.toHaveProperty("semanticVersion");
    const plain = toSarif(report).runs[0]!.tool.driver;
    expect(plain).not.toHaveProperty("version");
    expect(plain).not.toHaveProperty("semanticVersion");
  });

  it("reports coverage gaps as tool execution notifications", () => {
    const log = toSarif(audit({ calls: [], coverage: thin }), { anchorFile: "tracking.config.yaml" });
    const notes = log.runs[0]!.invocations[0]!.toolExecutionNotifications!.map((n) => n.message.text);
    expect(notes[0]).toBe("No tracking calls were found in 120 scanned files, so nothing in code was checked: this report is not a clean pass.");
    expect(notes.some((n) => n.includes("412 .py and 80 .swift files"))).toBe(true);
    expect(sarifProblems(log, { requireLocations: true })).toEqual([]);
  });

  it("locates a result at its first 10 call sites, as code scanning accepts", () => {
    const calls = Array.from({ length: 15 }, (_, i) => call("Logged In", { line: i + 1 }));
    const log = toSarif(audit({ calls, plan: [planned("Signed Up")] }));
    const unplanned = log.runs[0]!.results.find((r) => r.ruleId === "unplanned_event")!;
    expect(unplanned.locations).toHaveLength(10);
    expect(sarifProblems(log)).toEqual([]);
  });
});

describe("destinationLines", () => {
  it("finds each observed destination in block and flow style", () => {
    const config = [
      "repos: [{ path: app }]",
      "observed:",
      "  - { destination: posthog, format: posthog, source: exports/*.json }",
      "  # the warehouse copy",
      "  - destination: \"mixpanel\"",
      "    format: mixpanel",
      "    source: mp/*.json",
      "  -   format: amplitude",
      "      destination: 'amplitude' # renamed events",
      "  - { destination: posthog, format: posthog, source: more/*.json }",
    ].join("\n");
    expect(destinationLines(config)).toEqual({ posthog: 3, mixpanel: 5, amplitude: 9 });
  });

  it("reads JSON configs too", () => {
    expect(destinationLines('{\n  "observed": [\n    { "destination": "segment", "format": "segment", "source": "s.json" }\n  ]\n}')).toEqual({ segment: 3 });
  });

  it.each([
    ["text that does not parse", "observed: [\n  - { destination: x"],
    ["a config without observed sources", "repos: [{ path: app }]\n"],
    ["observed that is not a list", "observed: posthog\n"],
    ["a non-mapping document", "- a\n- b\n"],
  ])("returns nothing for %s", (_, text) => {
    expect(destinationLines(text)).toEqual({});
  });
});
