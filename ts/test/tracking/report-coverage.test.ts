import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { destinationLines, FINGERPRINT_KEY, MAX_MARKDOWN_CHARS, toMarkdown, toSarif } from "../../src/tracking/report/index.js";
import { applyBaseline, runAudit, type AuditInput } from "../../src/tracking/rules/index.js";
import type { AuditReport, IgnoreEntry } from "../../src/tracking/types.js";
import { call, candidate, config, coverage, input, observed, planned } from "./fixtures/rules/factory.js";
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

  it("warns the same way without coverage, when repos were audited but no call site was found", () => {
    const plain = toMarkdown(audit({ calls: [], plan: [planned("Signed Up")], config: config({ planCoverage: "partial" }) }));
    expect(plain).toContain("> No tracking calls were found in the audited code, so nothing in code was checked. This is not a clean pass: see the input warnings below.");
    expect(plain).toContain("No findings, but nothing in code was checked: see the warning above.");
    expect(plain).not.toMatch(/^No findings\.$/m);
    expect(plain).not.toContain("### Coverage");
    // A plan checked against data alone, with no repo, is a clean pass when nothing is wrong.
    expect(toMarkdown(audit({ calls: [], config: config({ repos: [] }) }))).toMatch(/^No findings\.$/m);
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

  it("never reads as a clean pass when some repos were read but others were not fully audited", () => {
    const partial = [coverage("web"), coverage("api", { callSites: 0, unsupportedFiles: { ".py": 3 } })];
    const report = audit({ calls: [call("Signed Up")], plan: [planned("Signed Up")], coverage: partial });
    expect(report.findings).toEqual([]);
    const md = toMarkdown(report);
    expect(md).toContain("No findings in the code that was read, but not all of it was audited: see the coverage above.");
    expect(md).not.toMatch(/^No findings\.$/m);
    expect(md.indexOf("### Coverage")).toBeLessThan(md.indexOf("No findings in the code"));
    const known = toMarkdown(applyBaseline(report, report));
    expect(known).toContain("No new findings since the baseline in the code that was read, but not all of it was audited: see the coverage above.");
  });

  it("points at input warnings that can hide findings instead of reporting a clean pass", () => {
    const md = toMarkdown(audit({ calls: [call("Signed Up")], plan: [planned("Signed Up")], warnings: ["src/broken.ts could not be parsed"] }));
    expect(md).toContain("No findings, but check the input warnings below: they can hide findings.");
    expect(md).not.toMatch(/^No findings\.$/m);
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

  it("stays under the comment limit with many long ignore entries, listing stale ones first", () => {
    const long = "y".repeat(20_000);
    const ignore: IgnoreEntry[] = Array.from({ length: 400 }, (_, i) => ({ event: `${long}${i}`, path: `web/${long}/**`, reason: `${long}\nsecond line` }));
    ignore.push({ event: "Signed Up", reason: "kept" });
    const calls = [call("Signed Up"), ...Array.from({ length: 300 }, (_, i) => call(`Event ${i} ${long.slice(0, 3000)}`))];
    const report = audit({ calls, plan: [planned("Report Downloaded")], config: config({ ignore }) });
    const md = toMarkdown(report);
    expect(md.length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
    expect(md).toContain("Ignored by config (401 entries, 400 stale)");
    expect(md).toMatch(/_…and \d+ more entries \(see `suppressed\.ignored` in the JSON output\)\._/);
    // Every line of an entry stays one list item.
    expect(md).not.toContain("\nsecond line");
  });

  it("does not read as a clean pass when the coverage is too long for any listing", () => {
    const huge = [coverage("web"), coverage("api", { callSites: 0, candidateWrappers: [candidate(`fn_${"x".repeat(60_000)}`, 3)] })];
    const md = toMarkdown(audit({ calls: [call("Signed Up")], plan: [planned("Signed Up")], coverage: huge }));
    expect(md.length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
    expect(md).toContain("No findings, but the coverage and input warnings are too long to show in a comment: see the JSON output before taking this as a clean pass.");
  });

  it("says what was not audited when the coverage is too long to list beside findings", () => {
    const huge = [coverage("web"), coverage("api", { callSites: 0, candidateWrappers: [candidate(`fn_${"x".repeat(60_000)}`, 3)] })];
    const md = toMarkdown(audit({ calls: [call("Signed Up"), call("Logged In")], plan: [planned("Signed Up")], coverage: huge }));
    expect(md.length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
    expect(md).toContain("| warning | Event not in the tracking plan (`unplanned_event`) | 1 |");
    // The findings are short; the coverage is what did not fit, and it can hide findings.
    expect(md).not.toContain("The findings are too long");
    expect(md).toContain(
      "_This report is too long to list in a comment; see the JSON or SARIF output for the findings._ Not all of the code was audited, or reading the inputs raised warnings, which can hide findings: see `coverage` and `warnings` in the JSON output.",
    );
  });

  it("stays under the cap whatever a report read back from JSON carries in generatedAt", () => {
    const report = { ...audit({ calls: [call("Signed Up")] }), generatedAt: "x".repeat(MAX_MARKDOWN_CHARS + 1_000) };
    expect(toMarkdown(report).length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
  });

  it("falls back to the counts and rule table when even the shortest listing is too long", () => {
    // A suggested wrapper is never cut, since a cut entry would not paste; a huge one forces the fallback.
    const huge = [coverage("web", { candidateWrappers: [candidate(`fn_${"x".repeat(60_000)}`, 3)] })];
    const report = audit({ calls: [], plan: [planned("Signed Up")], coverage: huge });
    const md = toMarkdown(report);
    expect(md.length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
    expect(md).toContain("> [!WARNING]");
    expect(md).toContain("| warning | Planned event never sent (`planned_not_in_code`) | 1 |");
    expect(md).toContain("_This report is too long to list in a comment; see the JSON or SARIF output for the findings._ Not all of the code was audited");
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
    expect(report.suppressed).toEqual({
      byRuleConfig: 1,
      byIgnore: 1,
      byComment: 1,
      byBaseline: 0,
      ignored: [{ entry: { path: "web/src/legacy/**", reason: "being deleted" }, matched: 1 }],
    });
    expect(toMarkdown(report)).toContain(
      "Not shown: 3 findings (1 of rules turned off in the config, 1 matching `ignore` entries, 1 silenced by `tracking-audit-ignore` comments).",
    );
  });

  it("says how many findings are new since the baseline and how many it already knew", () => {
    const report = runAudit(scenario());
    const known = report.findings.length - 3;
    const md = toMarkdown(applyBaseline(report, report.findings.slice(3).map((f) => f.fingerprint!)));
    expect(md).toMatch(new RegExp(`\\*\\*\\d+ errors?, \\d+ warnings?, \\d+ info\\*\\* · 3 new since baseline \\(${known} already known\\) · `));
    expect(md).toContain(`Not shown: ${known} findings (${known} already in the baseline).`);
  });

  it("states the baseline even when nothing is new, or nothing was known", () => {
    const report = runAudit(scenario());
    const quiet = toMarkdown(applyBaseline(report, report));
    expect(quiet).toContain(`**0 errors, 0 warnings, 0 info** · 0 new since baseline (${report.findings.length} already known) · `);
    expect(quiet).toContain("No new findings since the baseline.");
    const fresh = toMarkdown(applyBaseline(report, []));
    expect(fresh).toContain(` · ${report.findings.length} new since baseline (0 already known) · `);
    // Without a baseline, nothing is said about one.
    expect(toMarkdown(report)).not.toContain("since baseline");
  });

  describe("ignore entries", () => {
    const calls = [...snake, call("Billing Updated", { repo: "api" }), call("Logged In", { file: "src/legacy/a.ts" }), call("Signed Up", { file: "src/legacy/b.ts" })];
    const ignore: IgnoreEntry[] = [
      { path: "web/src/legacy/**", reason: "being deleted" },
      { rule: "naming_convention", event: "Old*", reason: "renamed in 2024" },
      { rule: "unplanned_event", event: "Logged In" },
    ];
    const report = audit({ calls, plan: [planned("Signed Up"), planned("Report Downloaded")], config: config({ ignore }) });
    const md = toMarkdown(report);
    const block = md.slice(md.indexOf("<details><summary><b>Ignored by config"), md.indexOf("</details>", md.indexOf("Ignored by config")));

    it("are listed in a collapsed block with their reason and how many findings each matched, stale ones first", () => {
      expect(report.suppressed!.ignored).toEqual([
        { entry: ignore[0], matched: 1 },
        { entry: ignore[1], matched: 0 },
        { entry: ignore[2], matched: 1 },
      ]);
      expect(block.split("\n")).toEqual([
        "<details><summary><b>Ignored by config (3 entries, 1 stale)</b></summary>",
        "",
        '- `ignore[1]` (rule `naming_convention`, event `Old*`): **stale**: left no finding out in this audit; remove it if it is no longer needed. Reason: renamed in 2024',
        "- `ignore[0]` (path `web/src/legacy/**`): matched 1 finding. Reason: being deleted",
        "- `ignore[2]` (rule `unplanned_event`, event `Logged In`): matched 1 finding. _No reason given._",
        "",
        "",
      ]);
      // After the findings, before the input warnings (which name the stale entry too).
      expect(md.indexOf("Ignored by config")).toBeGreaterThan(md.indexOf("<details><summary><b>Info"));
      expect(md.indexOf("Ignored by config")).toBeLessThan(md.indexOf("Input warnings"));
    });

    it("are listed when no finding remains, and carried by the JSON report", () => {
      const quiet = audit({ calls: [call("Signed Up"), call("Logged In")], plan: [planned("Signed Up")], config: config({ ignore: [{ event: "Logged In", reason: "r" }] }) });
      expect(quiet.findings).toEqual([]);
      expect(toMarkdown(quiet)).toContain("No findings.\n\n<details><summary><b>Ignored by config (1 entry)</b></summary>\n\n- `ignore[0]` (event `Logged In`): matched 1 finding. Reason: r\n");
      const json = JSON.parse(JSON.stringify(report)) as AuditReport;
      expect(json.suppressed!.ignored).toEqual(report.suppressed!.ignored);
      expect(toMarkdown(json)).toBe(md);
    });

    it("leave the SARIF output unchanged", () => {
      const { ignored: _, ...counts } = report.suppressed!;
      expect(toSarif(report)).toEqual(toSarif({ ...report, suppressed: counts }));
    });

    it("are not listed without ignore entries", () => {
      expect(toMarkdown(runAudit(scenario()))).not.toContain("Ignored by config");
    });

    it("show a reason as text: HTML in it cannot hide the rest of the report", () => {
      const reason = "<!-- legacy, see </details> and `<Old>` in code";
      const quiet = audit({ calls: [call("Signed Up"), call("Logged In")], plan: [planned("Signed Up")], config: config({ ignore: [{ event: "Logged In", reason }] }), warnings: ["src/broken.ts could not be parsed"] });
      const text = toMarkdown(quiet);
      expect(text).toContain("Reason: &lt;!-- legacy, see &lt;/details> and `<Old>` in code");
      expect(text).not.toContain("<!--");
      // Every collapsed block still closes where it should, so the input warnings stay in view.
      expect(text.match(/<details>/g)).toHaveLength(2);
      expect(text.match(/<\/details>/g)).toHaveLength(2);
      expect(text).toContain("- src/broken.ts could not be parsed");
    });

    it("keep the text of a warning that reads like HTML, which GitHub would otherwise strip", () => {
      const stale = audit({ calls: [call("Signed Up")], plan: [planned("Signed Up")], config: config({ ignore: [{ path: "src/legacy/**" }] }) });
      expect(stale.warnings[0]).toContain('A `path` is matched against "<repo>/<file>" of the call sites');
      expect(toMarkdown(stale)).toContain('A `path` is matched against "&lt;repo>/&lt;file>" of the call sites');
    });

    it("call an entry stale for leaving no finding out, without claiming it matched nothing", () => {
      // The path matches one call site of a naming finding that another call site keeps in the report.
      const billing = [call("Billing Updated", { repo: "api", file: "src/legacy/a.ts" }), call("Billing Updated", { repo: "api", file: "src/b.ts" })];
      const partial = audit({ calls: [...snake, ...billing], config: config({ ignore: [{ path: "api/src/legacy/**" }] }) });
      expect(partial.warnings).toEqual([]);
      expect(toMarkdown(partial)).toContain("- `ignore[0]` (path `api/src/legacy/**`): **stale**: left no finding out in this audit; remove it if it is no longer needed. _No reason given._");
    });

    it("do not call an entry for an opt-in rule stale when that rule may not have run", () => {
      const ignore: IgnoreEntry[] = [{ rule: "inconsistent_properties", event: "Search", reason: "two variants on purpose" }];
      const calls = [call("Search", { props: { q: "a" } }), call("Search", { props: {} })];
      const dormant = toMarkdown(audit({ calls, config: config({ ignore }) }));
      expect(dormant).toContain("Ignored by config (1 entry)</b>");
      expect(dormant).toContain(
        "- `ignore[0]` (rule `inconsistent_properties`, event `Search`): left no finding out, but `inconsistent_properties` may not have run: it is off unless `rules` in the config turns it on. Reason: two variants on purpose",
      );
      expect(dormant).not.toContain("stale");
      // Turned on, it ran (it reports `Filter`): an entry that matched none of its findings is stale.
      const other = [call("Filter", { props: { q: "a" } }), call("Filter", { props: {} })];
      const ran = toMarkdown(audit({ calls: other, config: config({ ignore, rules: { inconsistent_properties: "info" } }) }));
      expect(ran).toContain("Ignored by config (1 entry, 1 stale)</b>");
      expect(ran).toContain("- `ignore[0]` (rule `inconsistent_properties`, event `Search`): **stale**");
    });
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

  it("places results at line 1 when a plan or destination name is also an Object property", () => {
    // `constructor` and `toString` are inherited by every object; looking them up must not yield a function.
    const report = audit({
      calls: [call("Signed Up")],
      plan: [planned("constructor"), planned("toString")],
      observed: [observed("hasOwnProperty", "valueOf", 40)],
    });
    const log = toSarif(report, { anchorFile: "tracking.config.yaml", anchorLines: {}, planFile: { path: "plan.yaml" }, planLines: { toString: 7 } });
    const lines = log.runs[0]!.results.flatMap((r) => (r.properties?.event ? [`${r.ruleId} ${String(r.properties.event)} ${r.locations![0]!.physicalLocation.region.startLine}`] : []));
    expect(lines).toEqual(
      expect.arrayContaining(["planned_not_in_code constructor 1", "planned_not_in_code toString 7", "planned_not_observed constructor 1", "observed_not_in_code hasOwnProperty 1"]),
    );
    expect(sarifProblems(JSON.parse(JSON.stringify(log)), { requireLocations: true })).toEqual([]);
    const bad = toSarif(report, { anchorFile: "c.yaml", anchorLines: { valueOf: Number.NaN }, planFile: { path: "p.yaml" }, planLines: { constructor: 2.5 } });
    expect(sarifProblems(JSON.parse(JSON.stringify(bad)), { requireLocations: true })).toEqual([]);
  });

  it("locates a result at its first 10 call sites, as code scanning accepts", () => {
    const calls = Array.from({ length: 15 }, (_, i) => call("Logged In", { line: i + 1 }));
    const log = toSarif(audit({ calls, plan: [planned("Signed Up")] }));
    const unplanned = log.runs[0]!.results.find((r) => r.ruleId === "unplanned_event")!;
    expect(unplanned.locations).toHaveLength(10);
    expect(sarifProblems(log)).toEqual([]);
  });
});

/**
 * The properties SARIF 2.1.0 defines for each object the reporter writes. The
 * official schema sets `additionalProperties: false` on all of them (a
 * property bag is the only open object), so any other key makes a log invalid.
 */
const SARIF_KEYS: Record<string, string[]> = {
  log: ["$schema", "version", "runs", "inlineExternalProperties", "properties"],
  run: ["tool", "invocations", "originalUriBaseIds", "results", "artifacts", "automationDetails", "baselineGuid", "columnKind", "properties"],
  tool: ["driver", "extensions", "properties"],
  driver: ["name", "guid", "organization", "product", "fullName", "version", "semanticVersion", "informationUri", "downloadUri", "rules", "notifications", "properties"],
  rule: ["id", "guid", "name", "shortDescription", "fullDescription", "messageStrings", "defaultConfiguration", "helpUri", "help", "relationships", "properties"],
  configuration: ["enabled", "level", "rank", "parameters", "properties"],
  multiformat: ["text", "markdown", "properties"],
  message: ["text", "markdown", "id", "arguments", "properties"],
  invocation: ["executionSuccessful", "startTimeUtc", "endTimeUtc", "exitCode", "toolExecutionNotifications", "toolConfigurationNotifications", "commandLine", "properties"],
  notification: ["message", "level", "locations", "descriptor", "associatedRule", "timeUtc", "exception", "threadId", "properties"],
  artifactLocation: ["uri", "uriBaseId", "index", "description", "properties"],
  result: ["ruleId", "ruleIndex", "rule", "kind", "level", "message", "locations", "partialFingerprints", "fingerprints", "relatedLocations", "baselineState", "rank", "guid", "properties"],
  location: ["id", "physicalLocation", "logicalLocations", "message", "annotations", "relationships", "properties"],
  physicalLocation: ["artifactLocation", "region", "contextRegion", "address", "properties"],
  region: ["startLine", "startColumn", "endLine", "endColumn", "charOffset", "charLength", "byteOffset", "byteLength", "snippet", "message", "sourceLanguage", "properties"],
};

/** Keys that SARIF 2.1.0 does not define on the object where they appear, as "path: key". */
function unknownSarifKeys(log: unknown): string[] {
  const out: string[] = [];
  const obj = (v: unknown) => v as Record<string, unknown>;
  const check = (value: unknown, kind: string, where: string) => {
    for (const key of Object.keys(obj(value))) if (!SARIF_KEYS[kind]!.includes(key)) out.push(`${where}: ${key}`);
  };
  check(log, "log", "log");
  obj(log).runs && (obj(log).runs as unknown[]).forEach((run, r) => {
    const at = `runs[${r}]`;
    check(run, "run", at);
    const tool = obj(obj(run).tool);
    check(tool, "tool", `${at}.tool`);
    const driver = obj(tool.driver);
    check(driver, "driver", `${at}.tool.driver`);
    (driver.rules as unknown[]).forEach((rule, i) => {
      const rw = `${at}.tool.driver.rules[${i}]`;
      check(rule, "rule", rw);
      for (const k of ["shortDescription", "fullDescription", "help"]) if (obj(rule)[k]) check(obj(rule)[k], "multiformat", `${rw}.${k}`);
      if (obj(rule).defaultConfiguration) check(obj(rule).defaultConfiguration, "configuration", `${rw}.defaultConfiguration`);
    });
    (obj(run).invocations as unknown[]).forEach((inv, i) => {
      check(inv, "invocation", `${at}.invocations[${i}]`);
      ((obj(inv).toolExecutionNotifications as unknown[]) ?? []).forEach((n, j) => {
        check(n, "notification", `${at}.invocations[${i}].toolExecutionNotifications[${j}]`);
        check(obj(n).message, "message", `${at}.invocations[${i}].toolExecutionNotifications[${j}].message`);
      });
    });
    for (const [base, value] of Object.entries(obj(obj(run).originalUriBaseIds ?? {}))) {
      check(value, "artifactLocation", `${at}.originalUriBaseIds.${base}`);
      if (obj(value).description) check(obj(value).description, "message", `${at}.originalUriBaseIds.${base}.description`);
    }
    (obj(run).results as unknown[]).forEach((result, i) => {
      const rw = `${at}.results[${i}]`;
      check(result, "result", rw);
      check(obj(result).message, "message", `${rw}.message`);
      for (const value of Object.values(obj(obj(result).partialFingerprints ?? {}))) if (typeof value !== "string") out.push(`${rw}.partialFingerprints: non-string`);
      ((obj(result).locations as unknown[]) ?? []).forEach((loc, j) => {
        check(loc, "location", `${rw}.locations[${j}]`);
        const physical = obj(obj(loc).physicalLocation);
        check(physical, "physicalLocation", `${rw}.locations[${j}].physicalLocation`);
        check(physical.artifactLocation, "artifactLocation", `${rw}.locations[${j}].physicalLocation.artifactLocation`);
        check(physical.region, "region", `${rw}.locations[${j}].physicalLocation.region`);
      });
    });
  });
  return out;
}

describe("toSarif: SARIF 2.1.0 structure", () => {
  const report = runAudit({ ...scenario(), coverage: thin });
  const logs = {
    bare: toSarif(report),
    "repos under the checkout": toSarif(report, {
      version: "1.2.3",
      repoRoots: { web: "apps/web", api: "." },
      anchorFile: "tracking.config.yaml",
      anchorLines: { mixpanel: 4 },
      planFile: { path: "plans/tracking-plan.yaml" },
      planLines: { "Report Downloaded": 12 },
    }),
    "a repo and the plan outside the checkout": toSarif(report, {
      version: "main@4f2a",
      repoRoots: { web: "" },
      repoUris: { api: "file:///srv/checkouts/api/" },
      anchorFile: { uri: "file:///home/ci/configs/tracking%20audit.yaml" },
      planFile: { uri: "file:///home/ci/plans/plan.yaml" },
    }),
  };

  it.each(Object.entries(logs))("uses only properties the spec defines: %s", (_, log) => {
    const json = JSON.parse(JSON.stringify(log)) as unknown;
    expect(unknownSarifKeys(json)).toEqual([]);
    expect(sarifProblems(json)).toEqual([]);
  });

  it.each(Object.entries(logs))("writes only relative URIs with declared bases, and a fingerprint per result: %s", (_, log) => {
    const run = log.runs[0]!;
    const text = JSON.stringify(log);
    expect(text).not.toMatch(/file:/);
    expect(text).not.toContain("/srv/");
    expect(text).not.toContain("/home/");
    for (const r of run.results) {
      expect(r.partialFingerprints?.[FINGERPRINT_KEY]).toMatch(/^[0-9a-f]{16}$/);
      for (const l of r.locations ?? []) {
        const { uri, uriBaseId } = l.physicalLocation.artifactLocation;
        expect(uri).not.toMatch(/^[a-z][a-z0-9+.-]*:|^\//i);
        expect(Object.keys(run.originalUriBaseIds ?? {})).toContain(uriBaseId);
      }
    }
    expect(new Set(run.results.map((r) => r.partialFingerprints![FINGERPRINT_KEY])).size).toBe(run.results.length);
  });

  it("names the outside files by their file name under their own bases", () => {
    const run = logs["a repo and the plan outside the checkout"].runs[0]!;
    const uris = new Set(run.results.flatMap((r) => (r.locations ?? []).map((l) => `${l.physicalLocation.artifactLocation.uriBaseId} ${l.physicalLocation.artifactLocation.uri}`)));
    expect(uris).toContain("PLANROOT plan.yaml");
    expect(uris).toContain("CONFIGROOT tracking%20audit.yaml");
    expect([...uris].some((u) => u.startsWith("api src/"))).toBe(true);
    expect([...uris].some((u) => u.startsWith("%SRCROOT% src/"))).toBe(true);
    expect(Object.keys(run.originalUriBaseIds!).sort()).toEqual(["%SRCROOT%", "CONFIGROOT", "PLANROOT", "api"]);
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

  it("keeps destinations named like Object properties", () => {
    const text = "observed:\n  - { destination: __proto__, format: generic, source: a.json }\n  - { destination: constructor, format: generic, source: b.json }\n";
    const lines = destinationLines(text);
    expect(Object.hasOwn(lines, "__proto__")).toBe(true);
    expect(lines["__proto__"]).toBe(2);
    expect(lines.constructor).toBe(3);
    expect(Object.keys(lines)).toEqual(["__proto__", "constructor"]);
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
