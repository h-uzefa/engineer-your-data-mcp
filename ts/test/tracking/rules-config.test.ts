import { describe, expect, it } from "vitest";
import { UserError } from "../../src/engine/workspace.js";
import { nameGlob, pathGlob } from "../../src/tracking/rules/glob.js";
import { applyBaseline, runAudit, type AuditInput } from "../../src/tracking/rules/index.js";
import { CALL_LEVEL_RULES } from "../../src/tracking/rules/suppress.js";
import type { AuditReport, Finding, FindingRule, IgnoreEntry } from "../../src/tracking/types.js";
import { call, candidate, config, coverage, dynamic, input, planned, type CallOptions } from "./fixtures/rules/factory.js";
import { scenario } from "./fixtures/rules/scenario.js";

const audit = (parts: Partial<AuditInput>): AuditReport => runAudit(input(parts));
const ofRule = (report: AuditReport, rule: FindingRule): Finding[] => report.findings.filter((f) => f.rule === rule);
const lines = (f: Finding | undefined): number[] => f?.evidence.calls?.map((c) => c.line) ?? [];
const NONE = { byRuleConfig: 0, byIgnore: 0, byComment: 0, byBaseline: 0 };

describe("fingerprints", () => {
  const report = runAudit(scenario());
  const keyed = (r: AuditReport) => r.findings.map((f) => `${f.rule} ${f.event} ${f.property} ${f.destination} ${f.fingerprint}`).sort();

  it("gives every finding a unique 16-hex-digit fingerprint", () => {
    const fingerprints = report.findings.map((f) => f.fingerprint);
    for (const fp of fingerprints) expect(fp).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set(fingerprints).size).toBe(fingerprints.length);
  });

  it("survives code moving within its files and any input order", () => {
    const base = scenario();
    const moved: AuditInput = {
      ...base,
      calls: base.calls.map((c) => ({ ...c, id: `${c.id}:moved`, location: { ...c.location, line: c.location.line + 100, column: 1 } })).reverse(),
      plan: [...base.plan!].reverse(),
      observed: [...base.observed!].reverse(),
    };
    expect(keyed(runAudit(moved))).toEqual(keyed(report));
  });

  it("survives call sites added after the first one, and lines moving past each other", () => {
    const keyedOf = (calls: ReturnType<typeof call>[]) => keyed(audit({ plan: [planned("X", { a: "string!" })], calls }));
    const base = [call("Y", { file: "src/b.ts", line: 10 }), call("X", { file: "src/b.ts", line: 20 }), call("Y_z", { file: "src/b.ts", line: 30 })];
    const reordered = [call("Y_z", { file: "src/b.ts", line: 2 }), call("X", { file: "src/b.ts", line: 50 }), call("Y", { file: "src/b.ts", line: 40 })];
    expect(keyedOf(reordered)).toEqual(keyedOf(base));
    // A new call site in a file that sorts after the first one changes no fingerprint.
    const more = [...base, call("Y", { file: "src/c.ts", line: 1 }), call("X", { file: "src/z.ts", line: 1 })];
    const fingerprints = (calls: ReturnType<typeof call>[]) => audit({ plan: [planned("X", { a: "string!" })], calls }).findings.map((f) => `${f.rule} ${f.event} ${f.fingerprint}`);
    expect(fingerprints(more).filter((k) => k.startsWith("unplanned_event Y ") || k.startsWith("property_missing X "))).toEqual(
      fingerprints(base).filter((k) => k.startsWith("unplanned_event Y ") || k.startsWith("property_missing X ")),
    );
  });

  it("does not change when a call site of a per-call-site finding is silenced, so a baseline still knows it", () => {
    const plan = [planned("Signed Up", { method: "string!" })];
    const calls = (suppress?: CallOptions["suppress"]) => [
      call("Signed Up", { file: "src/a.ts", line: 1, ...(suppress ? { suppress } : {}) }),
      call("Signed Up", { file: "src/b.ts", line: 2 }),
      call(dynamic("name"), { file: "src/a.ts", line: 3, ...(suppress ? { suppress } : {}) }),
      call(dynamic("name"), { file: "src/b.ts", line: 4 }),
      call("Logged In", { file: "src/a.ts", line: 5, ...(suppress ? { suppress } : {}) }),
      call("Logged In", { file: "src/b.ts", line: 6 }),
    ];
    const base = audit({ plan, calls: calls() });
    // A pull request silences the first call site of each finding: the rest are the same findings as before.
    const head = audit({ plan, calls: calls(["*"]) });
    expect(head.findings.map((f) => `${f.rule} ${f.evidence.calls!.map((c) => c.file).join(",")}`).sort()).toEqual([
      "property_missing src/b.ts",
      "unplanned_event src/b.ts",
      "unresolved_event_name src/b.ts",
    ]);
    expect(head.findings.map((f) => f.fingerprint).sort()).toEqual(
      base.findings.filter((f) => f.rule !== "planned_not_in_code").map((f) => f.fingerprint).sort(),
    );
    expect(applyBaseline(head, base).findings).toEqual([]);
  });

  describe("of a finding about an event", () => {
    const plan = [planned("Signed Up", { method: "string!" }), planned("Logged In", { method: "string!" })];
    const missing = (calls: ReturnType<typeof call>[]) => audit({ plan, calls });
    const base = missing([call("Signed Up", { file: "src/signup.ts", line: 10 }), call("Signed Up", { file: "src/invite.ts", line: 20 })]);

    it("stays known when one of its call sites is fixed", () => {
      expect(ofRule(base, "property_missing")).toHaveLength(1);
      const fixed = missing([call("Signed Up", { file: "src/signup.ts", line: 10, props: { method: "email" } }), call("Signed Up", { file: "src/invite.ts", line: 20 })]);
      expect(ofRule(fixed, "property_missing")[0]!.evidence.calls!.map((c) => c.file)).toEqual(["src/invite.ts"]);
      expect(applyBaseline(fixed, base).findings).toEqual([]);
      expect(applyBaseline(fixed, base).baseline).toEqual({ knownFindings: 2, newFindings: 0 });
    });

    it("stays known when the call site its evidence lists first is fixed, for event- and call-level rules alike", () => {
      // src/a.ts sorts before src/b.ts: the fixed call site is the one a file-based fingerprint would have used.
      const sites = (fixed: boolean) => [
        call("Signed Up", { file: "src/a.ts", line: 1, ...(fixed ? { props: { method: "email" } } : {}) }),
        call("Signed Up", { file: "src/b.ts", line: 2 }),
        ...(fixed ? [] : [call("legacy_opened", { file: "src/a.ts", line: 3 })]),
        call("legacy_opened", { file: "src/b.ts", line: 4 }),
      ];
      const run = (fixed: boolean) => audit({ plan: plan.slice(0, 1), calls: sites(fixed), config: config({ naming: "Title Case" }) });
      const [before, after] = [run(false), run(true)];
      const rules = (r: AuditReport) => r.findings.map((f) => `${f.rule} ${f.event} ${f.evidence.calls?.map((c) => c.file).join(",")}`);
      expect(rules(before)).toEqual(["property_missing Signed Up src/a.ts,src/b.ts", "unplanned_event legacy_opened src/a.ts,src/b.ts", "naming_convention legacy_opened src/a.ts,src/b.ts"]);
      expect(rules(after)).toEqual(["property_missing Signed Up src/b.ts", "unplanned_event legacy_opened src/b.ts", "naming_convention legacy_opened src/b.ts"]);
      expect(applyBaseline(after, before).findings).toEqual([]);
      expect(applyBaseline(after, before).baseline).toEqual({ knownFindings: 3, newFindings: 0 });
    });

    it("stays known when a call moves to another file", () => {
      const moved = missing([call("Signed Up", { file: "src/auth/signup.ts", line: 3 }), call("Signed Up", { file: "src/invite.ts", line: 20 })]);
      expect(applyBaseline(moved, base).findings).toEqual([]);
    });

    it("is new for another event with the same problem", () => {
      const more = missing([...[10, 20].map((line) => call("Signed Up", { file: "src/signup.ts", line })), call("Logged In", { file: "src/signup.ts", line: 30 })]);
      expect(applyBaseline(more, base).findings.map((f) => `${f.rule} ${f.event}`)).toEqual(["property_missing Logged In"]);
    });

    it("leaves out the call sites' files for every rule but unresolved_event_name", () => {
      const fingerprints = (file: string) =>
        Object.fromEntries(
          runAudit({ ...scenario(), calls: scenario().calls.map((c) => ({ ...c, location: { ...c.location, file: `${file}/${c.location.file}` } })) }).findings.map((f) => [
            `${f.rule} ${f.event} ${f.property} ${f.destination} ${f.message}`,
            f.fingerprint,
          ]),
        );
      const [before, after] = [fingerprints("a"), fingerprints("b")];
      for (const [key, fingerprint] of Object.entries(before)) {
        if (key.startsWith("unresolved_event_name ")) expect(after[key], key).not.toBe(fingerprint);
        else expect(after[key], key).toBe(fingerprint);
      }
    });

    it("keeps the repo or group the rule compares within", () => {
      const grouped = config({ repos: [{ name: "web", path: "/w", group: "a" }, { name: "api", path: "/a", group: "b" }], rules: { inconsistent_properties: "info" } });
      const titled = ["Signed Up", "Logged In", "Project Created", "Invite Sent", "Billing Updated"];
      const calls = (repo: string) => [
        ...titled.map((n) => call(n, { repo })),
        call("settings_saved", { repo }),
        call("Search", { repo, props: { q: "a" } }),
        call("Search", { repo, props: {} }),
        call("Signup Completed", { repo }),
        call("Sign Up Completed", { repo }),
      ];
      const both = audit({ calls: [...calls("web"), ...calls("api")], config: grouped });
      for (const rule of ["naming_convention", "inconsistent_properties", "near_duplicate_names"] as const) {
        const found = ofRule(both, rule);
        expect(found, rule).toHaveLength(2);
        // Each is the finding a run over its repo alone reports, not a variant made unique within the report.
        for (const repo of ["web", "api"]) {
          const alone = ofRule(audit({ calls: calls(repo), config: grouped }), rule);
          expect(found.find((f) => f.evidence.calls![0]!.repo === repo)!.fingerprint, `${rule} ${repo}`).toBe(alone[0]!.fingerprint);
        }
      }
    });
  });

  it("of an unresolved name changes when its first call site moves to another file", () => {
    const fingerprint = (options: CallOptions) => ofRule(audit({ calls: [call(dynamic("name"), options)] }), "unresolved_event_name")[0]!.fingerprint;
    expect(fingerprint({ file: "src/a.ts", line: 3 })).toBe(fingerprint({ file: "src/a.ts", line: 90 }));
    expect(fingerprint({ file: "src/a.ts" })).not.toBe(fingerprint({ file: "src/b.ts" }));
    expect(fingerprint({ repo: "web" })).not.toBe(fingerprint({ repo: "api" }));
  });

  it("tells apart findings that share their rule, event, property and first file", () => {
    const plan = [planned("Signed Up", { method: { type: "string", required: true, enum: ["email"] } })];
    const mismatches = ofRule(
      audit({ plan, calls: [call("Signed Up", { file: "src/a.ts", props: { method: 1 } }), call("Signed Up", { file: "src/a.ts", props: { method: "sso" } })] }),
      "property_type_mismatch",
    );
    const mixed = ["a_b", "c_d", "e_f", "Gh Ij", "Kl Mn", "Op Qr"].flatMap((n) => [call(n, { repo: "web" }), call(n, { repo: "api" })]);
    const mixing = ofRule(audit({ calls: mixed }), "naming_convention").filter((f) => !f.event);
    const unresolved = ofRule(audit({ calls: [call(dynamic("a"), { file: "src/x.ts" }), call(dynamic("b"), { file: "src/x.ts" })] }), "unresolved_event_name");
    for (const pair of [mismatches, mixing, unresolved]) {
      expect(pair).toHaveLength(2);
      expect(pair[0]!.fingerprint).not.toBe(pair[1]!.fingerprint);
    }
  });
});

describe("rule settings", () => {
  it("leave out rules turned off, counting what they left out", () => {
    const parts = { calls: [call("Signed Up"), call(dynamic("name"))], plan: [planned("Report Downloaded")] };
    expect(audit(parts).findings.map((f) => f.rule)).toEqual(["unplanned_event", "planned_not_in_code", "unresolved_event_name"]);
    const report = audit({ ...parts, config: config({ rules: { unplanned_event: "off", unresolved_event_name: "off" } }) });
    expect(report.findings.map((f) => f.rule)).toEqual(["planned_not_in_code"]);
    expect(report.suppressed).toEqual({ ...NONE, byRuleConfig: 2 });
  });

  it("override severities, which the summary counts and the order follow", () => {
    const report = runAudit({ ...scenario(), config: { ...scenario().config, rules: { naming_convention: "error", planned_not_in_code: "info" } } });
    expect(new Set(ofRule(report, "naming_convention").map((f) => f.severity))).toEqual(new Set(["error"]));
    expect(new Set(ofRule(report, "planned_not_in_code").map((f) => f.severity))).toEqual(new Set(["info"]));
    for (const severity of ["error", "warning", "info"] as const) {
      expect(report.summary.findings[severity]).toBe(report.findings.filter((f) => f.severity === severity).length);
    }
    const rank = { error: 0, warning: 1, info: 2 };
    const ranks = report.findings.map((f) => rank[f.severity]);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(report.suppressed).toEqual(NONE);
  });

  it("take precedence over comments and ignore entries when counting", () => {
    const calls = [call("Signed Up", { suppress: ["*"] })];
    const report = audit({ calls, plan: [planned("X")], config: config({ rules: { unplanned_event: "off" }, ignore: [{ event: "Signed Up" }] }) });
    expect(report.suppressed).toEqual({ ...NONE, byRuleConfig: 1, ignored: [{ entry: { event: "Signed Up" }, matched: 0 }] });
  });
});

describe("tracking-audit-ignore comments", () => {
  const plan = [planned("Signed Up", { method: "string!" })];
  const snake = ["user_signed_in", "workspace_created", "api_key_created", "webhook_failed", "export_finished"].map((n) => call(n, { repo: "api" }));

  it("take a call site out of a per-call-site finding, whose message counts only the rest", () => {
    const calls = [call("Signed Up", { line: 1 }), call("Signed Up", { line: 2, suppress: ["property_missing"] }), call("Signed Up", { line: 3 })];
    const report = audit({ plan, calls });
    const [f] = ofRule(report, "property_missing");
    expect(f!.message).toBe("`Signed Up` requires `method`, but 2 call sites do not send it.");
    expect(lines(f)).toEqual([1, 3]);
    // Still reported, so nothing is counted as left out.
    expect(report.suppressed).toEqual(NONE);
  });

  it("leave out a per-call-site finding once every call site is silenced", () => {
    const report = audit({ plan, calls: [call("Signed Up", { suppress: ["*"] }), call("Signed Up", { suppress: ["property_missing", "naming_convention"] })] });
    expect(report.findings).toEqual([]);
    expect(report.suppressed).toEqual({ ...NONE, byComment: 1 });
  });

  it("recount a type mismatch from the call sites left", () => {
    const typed = [planned("Signed Up", { seats: "number" })];
    const calls = [call("Signed Up", { props: { seats: "3" } }), call("Signed Up", { props: { seats: true }, suppress: ["property_type_mismatch"] })];
    expect(ofRule(audit({ plan: typed, calls }), "property_type_mismatch")[0]!.message).toBe("`seats` on `Signed Up` is sent as string (1 call site), but the plan expects a number.");
  });

  it("leave out an event-level finding only when every call site it lists is silenced", () => {
    const billing = (suppress: CallOptions["suppress"][]) => suppress.map((s, i) => call("Billing Updated", { repo: "api", line: 200 + i, suppress: s }));
    const some = audit({ calls: [...snake, ...billing([["naming_convention"], undefined])] });
    expect(lines(ofRule(some, "naming_convention")[0])).toEqual([200, 201]);
    const all = audit({ calls: [...snake, ...billing([["naming_convention"], ["*"]])] });
    expect(ofRule(all, "naming_convention")).toEqual([]);
    expect(all.suppressed).toEqual({ ...NONE, byComment: 1 });
  });

  it("silence only the rules they name", () => {
    const report = audit({ calls: [...snake, call("Billing Updated", { repo: "api", suppress: ["unplanned_event"] })] });
    expect(ofRule(report, "naming_convention").map((f) => f.event)).toEqual(["Billing Updated"]);
  });

  it("count under ignore entries when one silenced any of the call sites", () => {
    const calls = [...snake, call("Billing Updated", { repo: "api", file: "src/legacy/a.ts" }), call("Billing Updated", { repo: "api", suppress: ["naming_convention"] })];
    const report = audit({ calls, config: config({ ignore: [{ path: "api/src/legacy/**" }] }) });
    expect(ofRule(report, "naming_convention")).toEqual([]);
    expect(report.suppressed).toEqual({ ...NONE, byIgnore: 1, ignored: [{ entry: { path: "api/src/legacy/**" }, matched: 1 }] });
  });

  it("apply to every per-call-site rule", () => {
    expect([...CALL_LEVEL_RULES].sort()).toEqual(
      ["deprecated_event_sent", "property_missing", "property_type_mismatch", "property_unplanned", "unplanned_event", "unresolved_event_name"].sort(),
    );
    const calls = [
      call("Unplanned", { suppress: ["unplanned_event"] }),
      call("Legacy", { suppress: ["deprecated_event_sent"] }),
      call("Signed Up", { props: { extra: 1, method: 2 }, suppress: ["property_unplanned", "property_type_mismatch"] }),
      call("Signed Up", { props: {}, suppress: ["property_missing"] }),
      call(dynamic("name"), { suppress: ["unresolved_event_name"] }),
    ];
    const report = audit({ calls, plan: [...plan, planned("Unplanned2"), planned("Legacy", {}, { status: "deprecated" })], config: config({ rules: { planned_not_in_code: "off" } }) });
    expect(report.findings).toEqual([]);
    expect(report.suppressed).toEqual({ ...NONE, byRuleConfig: 1, byComment: 6 });
  });
});

describe("ignore entries", () => {
  const plan = [planned("Signed Up", { method: "string!", plan: "string" }), planned("Report Downloaded")];
  const calls = [call("Signed Up", { props: { plan: 1 } }), call("Logged In")];
  const remaining = (ignore: IgnoreEntry[]) =>
    audit({ plan, calls, config: config({ ignore }) }).findings.map((f) => `${f.rule} ${f.event}${f.property ? `.${f.property}` : ""}`);
  const all = ["property_missing Signed Up.method", "property_type_mismatch Signed Up.plan", "unplanned_event Logged In", "planned_not_in_code Report Downloaded"];

  it.each<[string, IgnoreEntry[], string[]]>([
    ["nothing", [], all],
    ["a rule", [{ rule: "property_missing" }], all.filter((s) => !s.startsWith("property_missing"))],
    ["an event glob", [{ event: "Signed*" }], all.filter((s) => !s.includes("Signed Up"))],
    ["a property glob", [{ property: "meth*" }], all.filter((s) => !s.endsWith(".method"))],
    ["only when every field matches", [{ rule: "property_missing", event: "Logged In" }], all],
    ["a property never matching findings without one", [{ property: "*" , rule: "unplanned_event" }], all],
    ["an exact event, not a prefix", [{ event: "Signed" }], all],
    ["a path for findings with call sites only", [{ path: "**" }], ["planned_not_in_code Report Downloaded"]],
  ])("leave out findings matching %s", (_, ignore, expected) => {
    expect(remaining(ignore)).toEqual(expected);
  });

  it("count each finding they leave out, in total and per entry", () => {
    const ignore: IgnoreEntry[] = [{ event: "Signed*", reason: "migrating" }, { rule: "planned_not_in_code" }, { event: "Nothing*", reason: "gone" }];
    expect(audit({ plan, calls, config: config({ ignore }) }).suppressed).toEqual({
      ...NONE,
      byIgnore: 3,
      ignored: [
        { entry: ignore[0], matched: 2 },
        { entry: ignore[1], matched: 1 },
        { entry: ignore[2], matched: 0 },
      ],
    });
    // Without ignore entries the report has no list.
    expect(audit({ plan, calls }).suppressed).toEqual(NONE);
  });

  it("credit every entry that matched a finding they leave out, and one that took call sites out of a finding left in", () => {
    const sites = [call("Signed Up", { file: "src/legacy/a.ts", line: 1 }), call("Signed Up", { file: "src/new/b.ts", line: 2 }), call("Logged In", { file: "src/legacy/c.ts" })];
    const ignore: IgnoreEntry[] = [{ path: "web/src/legacy/**" }, { rule: "unplanned_event" }, { event: "Signed Up", property: "method" }];
    const report = audit({ plan: plan.slice(0, 1), calls: sites, config: config({ ignore }) });
    expect(report.findings).toEqual([]);
    // [0] took a call site out of property_missing (left out by [2]) and matched unplanned_event Logged In with [1].
    expect(report.suppressed!.ignored).toEqual([
      { entry: ignore[0], matched: 2 },
      { entry: ignore[1], matched: 1 },
      { entry: ignore[2], matched: 1 },
    ]);
    expect(report.suppressed!.byIgnore).toBe(2);
  });

  it("count 0 for an entry whose call sites leave an event-level finding in the report", () => {
    const snake = ["user_signed_in", "workspace_created", "api_key_created", "webhook_failed", "export_finished"].map((n) => call(n, { repo: "api" }));
    const billing = [call("Billing Updated", { repo: "api", file: "src/legacy/a.ts" }), call("Billing Updated", { repo: "api", file: "src/b.ts" })];
    const report = audit({ calls: [...snake, ...billing], config: config({ ignore: [{ path: "api/src/legacy/**" }] }) });
    expect(ofRule(report, "naming_convention")).toHaveLength(1);
    expect(report.suppressed!.ignored).toEqual([{ entry: { path: "api/src/legacy/**" }, matched: 0 }]);
    // It matched a call site, so the warning does not call it unmatched.
    expect(report.warnings).toEqual([]);
  });

  it("with a path, take matching call sites out of a per-call-site finding", () => {
    const calls = [call("Signed Up", { file: "src/legacy/a.ts", line: 1 }), call("Signed Up", { file: "src/new/b.ts", line: 2 })];
    const ignore = [{ rule: "property_missing" as const, path: "web/src/legacy/**" }];
    const [f] = ofRule(audit({ plan: plan.slice(0, 1), calls, config: config({ ignore }) }), "property_missing");
    expect(f!.message).toBe("`Signed Up` requires `method`, but 1 call site does not send it.");
    expect(f!.evidence.calls!.map((c) => c.file)).toEqual(["src/new/b.ts"]);
  });

  it("with a path, leave out an event-level finding only when all its call sites match", () => {
    const snake = ["user_signed_in", "workspace_created", "api_key_created", "webhook_failed", "export_finished"].map((n) => call(n, { repo: "api" }));
    const billing = [call("Billing Updated", { repo: "api", file: "src/legacy/a.ts" }), call("Billing Updated", { repo: "api", file: "src/b.ts" })];
    const naming = (path: string) => ofRule(audit({ calls: [...snake, ...billing], config: config({ ignore: [{ path }] }) }), "naming_convention");
    expect(naming("api/src/legacy/**")).toHaveLength(1);
    expect(naming("api/src/")).toEqual([]);
  });
});

describe("ignore entries that match nothing", () => {
  const plan = [planned("Signed Up", { method: "string!" })];
  const calls = [call("Signed Up", { file: "src/legacy/a.ts" }), call("Signed Up", { file: "src/b.ts" })];
  const warningsWith = (ignore: IgnoreEntry[], rules: NonNullable<AuditInput["config"]["rules"]> = {}) =>
    audit({ plan, calls, config: config({ ignore, rules }) }).warnings;

  it("are named in a warning, with a hint when a path lacks its repo name", () => {
    expect(warningsWith([{ rule: "property_missing", path: "src/legacy/**" }, { event: "Signed Up" }])).toEqual([
      'An `ignore` entry matched no finding: ignore[0] (rule "property_missing", path "src/legacy/**"). ' +
        'A `path` is matched against "<repo>/<file>" of the call sites, starting with the repo name. Remove it if no longer needed.',
    ]);
    expect(warningsWith([{ event: "Old*" }, { property: "x" }])).toEqual([
      '2 `ignore` entries matched no finding: ignore[0] (event "Old*"), ignore[1] (property "x"). Remove them if no longer needed.',
    ]);
  });

  it("are not named when they matched a call site, even one that left its finding in", () => {
    expect(warningsWith([{ rule: "property_missing", path: "web/src/legacy/**" }])).toEqual([]);
    expect(warningsWith([{ rule: "property_missing", event: "Signed Up" }, { rule: "property_missing" }])).toEqual([]);
  });

  it("are not named when they matched a later call site of an event-level finding", () => {
    const snake = ["user_signed_in", "workspace_created", "api_key_created", "webhook_failed", "export_finished"].map((n) => call(n, { repo: "api" }));
    const billing = [call("Billing Updated", { repo: "api", file: "src/b.ts" }), call("Billing Updated", { repo: "api", file: "src/legacy/a.ts" })];
    for (const order of [billing, [...billing].reverse()]) {
      const report = audit({ calls: [...snake, ...order], config: config({ ignore: [{ rule: "naming_convention", path: "api/src/legacy/**" }] }) });
      expect(ofRule(report, "naming_convention")).toHaveLength(1);
      expect(report.warnings).toEqual([]);
    }
  });

  it("are not named when their rule is turned off, since its findings never reach them", () => {
    expect(warningsWith([{ rule: "property_missing" }], { property_missing: "off" })).toEqual([]);
  });
});

describe("ignore globs", () => {
  it.each<[string, string, boolean]>([
    ["Signed*", "Signed Up", true],
    ["*Up", "Signed Up", true],
    ["*", "", true],
    ["S*d U*", "Signed Up", true],
    ["Signed", "Signed Up", false],
    ["signed*", "Signed Up", false],
    ["page/*", "page/settings/billing", true],
    ["a**b", "a/x/b", true],
  ])("name %j against %j: %s", (pattern, name, expected) => {
    expect(nameGlob(pattern)(name)).toBe(expected);
  });

  it.each<[string, string, boolean]>([
    ["web/src/legacy/**", "web/src/legacy/a.ts", true],
    ["web/src/legacy/**", "web/src/legacy/x/y/a.ts", true],
    ["web/src/legacy/**", "web/src/legacy-v2/a.ts", false],
    ["web/src/legacy/", "web/src/legacy/x/a.ts", true],
    ["web/src/*.ts", "web/src/a.ts", true],
    ["web/src/*.ts", "web/src/x/a.ts", false],
    ["**/generated/**", "web/src/generated/a.ts", true],
    ["**/*.test.ts", "web/a.test.ts", true],
    ["web/**/a.ts", "web/a.ts", true],
    ["web/**/**/a.ts", "web/x/a.ts", true],
    ["./web/**", "web/a.ts", true],
    // Paths start at the repo name; a leading slash would otherwise make the entry match nothing, silently.
    ["/web/src/**", "web/src/a.ts", true],
    ["//web/**", "web/a.ts", true],
    ["web\\src\\**", "web/src/a.ts", true],
    ["web/src/a.ts", "web/src/a.ts", true],
    ["web/src/a.ts", "api/src/a.ts", false],
    ["Web/**", "web/a.ts", false],
  ])("path %j against %j: %s", (pattern, path, expected) => {
    expect(pathGlob(pattern)(path)).toBe(expected);
  });

  it("match in linear time, whatever the wildcards", () => {
    const path = `${"a".repeat(2000)}/${"a/".repeat(200)}x`;
    const started = performance.now();
    expect(pathGlob(`${"*a".repeat(30)}b/**/${"*a".repeat(30)}c`)(path)).toBe(false);
    expect(pathGlob(`${"**/".repeat(30)}y`)(path)).toBe(false);
    expect(nameGlob(`${"*a".repeat(30)}b`)("a".repeat(5000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("planCoverage", () => {
  const plan = [planned("Signed Up"), planned("Report Downloaded"), planned("Editor Opened"), planned("Old", {}, { status: "deprecated" })];
  const calls = [call("Signed Up")];

  it("full, the default, reports planned events no call site sends", () => {
    const report = audit({ plan, calls });
    expect(ofRule(report, "planned_not_in_code").map((f) => f.event)).toEqual(["Editor Opened", "Report Downloaded"]);
    expect(report.warnings).toEqual([]);
  });

  it("partial skips planned_not_in_code and says so once", () => {
    const report = audit({ plan, calls, config: config({ planCoverage: "partial" }) });
    expect(ofRule(report, "planned_not_in_code")).toEqual([]);
    expect(report.warnings).toEqual([
      "planCoverage is partial, so planned_not_in_code is skipped: 2 active planned events that no audited repo sends are not reported, since repos outside this audit may send them.",
    ]);
  });

  it("partial says the rule is skipped even when nothing was left out, unless it is off", () => {
    expect(audit({ plan: plan.slice(0, 1), calls, config: config({ planCoverage: "partial" }) }).warnings).toEqual([
      "planCoverage is partial, so planned_not_in_code is skipped: every active planned event has a call site in the audited repos.",
    ]);
    expect(audit({ plan, calls, config: config({ planCoverage: "partial", rules: { planned_not_in_code: "off" } }) }).warnings).toEqual([]);
  });
});

describe("coverage", () => {
  const thin = [
    coverage("web", { filesScanned: 0, callSites: 0 }),
    coverage("api", {
      callSites: 0,
      unsupportedFiles: { ".swift": 80, ".py": 412 },
      silentAnalyticsImports: ["posthog-node", "@segment/analytics-node"],
      candidateWrappers: [candidate("logActivity", 3, "name"), candidate("platform.analytics.logEvent", 64)],
    }),
  ];

  it("is copied to the report, with no warnings when every repo was read and sends events", () => {
    const covered = [coverage("web"), coverage("api")];
    const report = audit({ calls: [call("Signed Up")], coverage: covered });
    expect(report.coverage).toEqual(covered);
    expect(report.warnings).toEqual([]);
  });

  it("keeps every field of a suggested wrapper entry, including the repos it is scoped to", () => {
    const scoped = { ...candidate("logActivity", 3), suggestedWrapper: { callee: "logActivity", event: { arg: 0 }, repos: ["web"] } };
    const report = audit({ calls: [call("Signed Up")], coverage: [coverage("web", { candidateWrappers: [scoped] })] });
    expect(report.coverage![0]!.candidateWrappers[0]!.suggestedWrapper).toEqual({ callee: "logActivity", event: { arg: 0 }, repos: ["web"] });
  });

  it("warns, first, that a report with no call sites is not a clean pass, then about each gap per repo", () => {
    const report = audit({ calls: [], coverage: thin, warnings: ["1 file could not be parsed"] });
    expect(report.findings).toEqual([]);
    expect(report.warnings).toEqual([
      "No tracking calls were found in 120 scanned files, so nothing in code was checked: this report is not a clean pass.",
      "`web`: no source files were scanned, so none of its tracking calls are in this report. Check the repo's path and its include and exclude patterns.",
      "`api`: no tracking calls were found in 120 scanned files.",
      "`api`: 412 .py and 80 .swift files are in languages the audit does not read, so tracking calls in them are not checked.",
      "`api` imports `@segment/analytics-node` and `posthog-node`, but no call to them was recognised. If events go through a function the audit does not discover, declare it under `wrappers` in the audit config.",
      "`api`: 2 functions look like tracking calls but were not recognised: `platform.analytics.logEvent` (64 call sites) and `logActivity` (3 call sites). " +
        "If they send events, add them under `wrappers` in the audit config, e.g. `- { callee: platform.analytics.logEvent, event: { arg: 0, property: type } }`; " +
        "the Markdown report suggests an entry for each.",
      "1 file could not be parsed",
    ]);
  });

  it("says when nothing was scanned at all, or only tests send events", () => {
    const none = audit({ coverage: [coverage("web", { filesScanned: 0, callSites: 0 })] });
    expect(none.warnings[0]).toBe("No source files were scanned in the audited repos, so nothing in code was checked: this report is not a clean pass.");
    const tests = audit({ calls: [call("Signed Up", { isTest: true })], coverage: [coverage("web", { callSites: 1 })] });
    expect(tests.warnings).toEqual([
      "Only tests send tracking calls (1 call site), and tests are left out unless `includeTests` is set, so nothing in code was checked: this report is not a clean pass.",
    ]);
  });

  it("says a report with repos but no call sites is not a clean pass, even without coverage", () => {
    // Callers that pass no coverage (older surfaces, the MCP tools) must not get a quiet "no findings".
    const empty = audit({ calls: [], plan: [planned("Signed Up")], config: config({ planCoverage: "partial" }) });
    expect(empty.coverage).toBeUndefined();
    expect(empty.warnings[0]).toBe("No tracking calls were found in the audited repos, so nothing in code was checked: this report is not a clean pass.");
    const tests = audit({ calls: [call("Signed Up", { isTest: true })] });
    expect(tests.warnings).toEqual([
      "Only tests send tracking calls (1 call site), and tests are left out unless `includeTests` is set, so nothing in code was checked: this report is not a clean pass.",
    ]);
    expect(audit({ calls: [call("Signed Up")] }).warnings).toEqual([]);
  });

  it("adds no coverage warnings with no repo audited (a plan against data only)", () => {
    expect(audit({ calls: [], config: config({ repos: [] }) }).warnings).toEqual([]);
    expect(audit({ calls: [], coverage: [], config: config({ repos: [] }) }).warnings).toEqual([]);
  });

  it("is validated", () => {
    const bad = { ...input(), coverage: [{ ...coverage("web"), filesScanned: -1 }] };
    expect(() => runAudit(bad)).toThrow(/coverage\[0\]\.filesScanned/);
  });
});

describe("applyBaseline", () => {
  const report = runAudit(scenario());

  it("leaves out findings a baseline report has, recounting and counting them", () => {
    const result = applyBaseline(report, { ...report, findings: report.findings.slice(0, 5) });
    expect(result.findings).toEqual(report.findings.slice(5));
    expect(result.suppressed).toEqual({ ...NONE, byBaseline: 5 });
    expect(result.baseline).toEqual({ knownFindings: 5, newFindings: report.findings.length - 5 });
    for (const severity of ["error", "warning", "info"] as const) {
      expect(result.summary.findings[severity]).toBe(result.findings.filter((f) => f.severity === severity).length);
    }
    expect({ ...result.summary, findings: undefined }).toEqual({ ...report.summary, findings: undefined });
    expect(result.warnings).toEqual(report.warnings);
  });

  it("warns when the baseline report was itself filtered by a baseline, whose findings then look new", () => {
    // Saving `audit --baseline old.json --format json` as the next baseline drops what old.json knew.
    const filtered = applyBaseline(report, { ...report, findings: report.findings.slice(0, 10) });
    const result = applyBaseline(report, JSON.parse(JSON.stringify(filtered)) as AuditReport);
    expect(result.findings).toEqual(report.findings.slice(0, 10));
    expect(result.warnings).toEqual([
      ...report.warnings,
      "The baseline report was itself written with a baseline, which left out 10 findings, so those are reported as new here. " +
        "Write the baseline from a run without `--baseline`.",
    ]);
    // A baseline from an unfiltered run, or a list of fingerprints, adds no warning.
    expect(applyBaseline(report, report).warnings).toEqual(report.warnings);
  });

  it("accepts a list of fingerprints, and a baseline read back from JSON", () => {
    const list = report.findings.slice(0, 3).map((f) => f.fingerprint!);
    expect(applyBaseline(report, list).findings).toEqual(report.findings.slice(3));
    const json = JSON.parse(JSON.stringify(report)) as AuditReport;
    expect(applyBaseline(report, json).findings).toEqual([]);
  });

  it("knows findings whose code moved, and reports only what is new", () => {
    const base = scenario();
    const moved = runAudit({
      ...base,
      calls: [...base.calls.map((c) => ({ ...c, location: { ...c.location, line: c.location.line + 7 } })), call("Brand New Event", { file: "src/new.ts" })],
    });
    expect(applyBaseline(moved, report).findings.map((f) => `${f.rule} ${f.event}`)).toEqual(["unplanned_event Brand New Event"]);
  });

  it("is pure and adds up when applied again", () => {
    const frozen = deepFreeze(JSON.parse(JSON.stringify(report)) as AuditReport);
    const once = applyBaseline(frozen, [frozen.findings[0]!.fingerprint!]);
    const twice = applyBaseline(once, [frozen.findings[1]!.fingerprint!]);
    expect(twice.suppressed!.byBaseline).toBe(2);
    expect(twice.baseline).toEqual({ knownFindings: 2, newFindings: report.findings.length - 2 });
    expect(frozen.findings).toHaveLength(report.findings.length);
  });

  it("says how many findings were known and new, even when none are new or none were known", () => {
    expect(report.baseline).toBeUndefined();
    expect(applyBaseline(report, report).baseline).toEqual({ knownFindings: report.findings.length, newFindings: 0 });
    expect(applyBaseline(report, []).baseline).toEqual({ knownFindings: 0, newFindings: report.findings.length });
    // A report read back from JSON keeps it.
    const json = JSON.parse(JSON.stringify(applyBaseline(report, report))) as AuditReport;
    expect(applyBaseline(json, []).baseline).toEqual({ knownFindings: report.findings.length, newFindings: 0 });
  });

  it("keeps findings without a fingerprint, which no baseline can know", () => {
    const bare = { ...report, findings: report.findings.map(({ fingerprint: _, ...f }) => f) };
    expect(applyBaseline(bare, report).findings).toHaveLength(report.findings.length);
  });

  it.each<[string, unknown, RegExp]>([
    ["a report written before fingerprints", { ...report, findings: report.findings.map(({ fingerprint: _, ...f }) => f) }, /findings\[0\] has no fingerprint.*older version/],
    ["something that is not a report", { findings: "none" }, /^Invalid baseline: .*expected a JSON report or a list of fingerprints/],
    ["a list that is not of fingerprints", ["a", 3], /^Invalid baseline: \[1\]/],
  ])("rejects %s", (_, baseline, pattern) => {
    expect(() => applyBaseline(report, baseline as AuditReport)).toThrow(UserError);
    expect(() => applyBaseline(report, baseline as AuditReport)).toThrow(pattern);
  });
});

describe("input validation", () => {
  it.each<[string, unknown, RegExp]>([
    ["an unknown rule in rules", { ...input(), config: config({ rules: { nope: "off" } as never }) }, /config\.rules/],
    ["an unknown rule setting", { ...input(), config: config({ rules: { naming_convention: "fatal" } as never }) }, /config\.rules\.naming_convention/],
    ["an ignore entry matching everything", { ...input(), config: config({ ignore: [{ reason: "noise" }] }) }, /config\.ignore\[0\]: an ignore entry needs at least one of rule, event, property or path/],
    ["an unknown planCoverage", { ...input(), config: config({ planCoverage: "some" as never }) }, /config\.planCoverage/],
    ["an unknown repo naming", { ...input(), config: config({ repos: [{ name: "web", path: "/w", naming: "Shouty" as never }] }) }, /config\.repos\[0\]\.naming/],
    ["an unknown rule in a suppression comment", { ...input(), calls: [{ ...call("x"), suppress: ["naming"] }] }, /calls\[0\]\.suppress\[0\]/],
  ])("rejects %s", (_, bad, pattern) => {
    expect(() => runAudit(bad as AuditInput)).toThrow(UserError);
    expect(() => runAudit(bad as AuditInput)).toThrow(pattern);
  });
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

describe("naming: destinations with GA4's name rules", () => {
  const titled = ["Signed Up", "Project Created", "Invite Sent", "Report Downloaded", "Search Performed"].map((n) => call(n, { repo: "web" }));
  const naming = (destinations: string[]) =>
    ofRule(audit({ calls: [...titled, call("checkout_started", { repo: "web", destinations })] }), "naming_convention").map((f) => f.event);

  it("does not hold calls that only send to GA4 or Firebase Analytics to Title Case", () => {
    expect(naming(["ga4"])).toEqual([]);
    expect(naming(["firebase"])).toEqual([]);
    expect(naming(["ga4", "Firebase"])).toEqual([]);
  });

  it("still holds calls that also send elsewhere", () => {
    expect(naming(["firebase", "mixpanel"])).toEqual(["checkout_started"]);
    expect(naming([])).toEqual(["checkout_started"]);
  });
});
