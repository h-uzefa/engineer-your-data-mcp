import { describe, expect, it } from "vitest";
import { UserError } from "../../src/engine/workspace.js";
import { storedName } from "../../src/tracking/rules/data.js";
import { MAX_NEAR_DUPLICATE_GROUPS } from "../../src/tracking/rules/hygiene.js";
import { MAX_EVIDENCE_CALLS, RULES, runAudit, type AuditInput } from "../../src/tracking/rules/index.js";
import { MAX_LENGTH_FOR_TYPO, NameIndex, patternMatcher, similarity, stylesOf, toStyle } from "../../src/tracking/rules/names.js";
import type { Finding, FindingRule, NamingStyle, ObservedEvent } from "../../src/tracking/types.js";
import { call, config, dynamic, input, observed, planned, ref, template, type CallOptions } from "./fixtures/rules/factory.js";
import { scenario } from "./fixtures/rules/scenario.js";

const findingsOf = (parts: Partial<AuditInput>, rule: FindingRule): Finding[] =>
  runAudit(input(parts)).findings.filter((f) => f.rule === rule);

/** Table rows: a name, the input, and what the rule should report (subjects as `event` or `event.property`). */
interface Case {
  name: string;
  parts: Partial<AuditInput>;
  expected: string[];
}

const subject = (f: Finding) => (f.property ? `${f.event}.${f.property}` : (f.event ?? "*"));

function table(rule: FindingRule, cases: Case[]) {
  it.each(cases)("$name", ({ parts, expected }) => {
    expect(findingsOf(parts, rule).map(subject)).toEqual(expected);
  });
}

describe("unplanned_event", () => {
  const plan = [planned("Signed Up"), planned("Legacy Clicked", {}, { status: "deprecated" }), planned("Dashboard Opened")];
  table("unplanned_event", [
    { name: "reports a literal missing from the plan", parts: { plan, calls: [call("Signed Up"), call("Logged In")] }, expected: ["Logged In"] },
    { name: "accepts a resolved constant that is planned", parts: { plan, calls: [call(ref("EVENTS.SIGNED_UP", "Signed Up"))] }, expected: [] },
    { name: "leaves deprecated events to deprecated_event_sent", parts: { plan, calls: [call("Legacy Clicked")] }, expected: [] },
    { name: "accepts a template matching a planned name", parts: { plan, calls: [call(template("`${x} Opened`", "* Opened"))] }, expected: [] },
    { name: "reports a template matching nothing", parts: { plan, calls: [call(template("`${x} Closed`", "* Closed"))] }, expected: ["* Closed"] },
    { name: "needs a plan", parts: { calls: [call("Logged In")] }, expected: [] },
    { name: "ignores vendor events sent by hand, e.g. SPA page views", parts: { plan, calls: [call("$pageview"), call("$identify")] }, expected: [] },
  ]);

  it("still checks vendor events the plan defines", () => {
    const found = findingsOf({ plan: [planned("$pageview", { path: "string!" })], calls: [call("$pageview")] }, "property_missing");
    expect(found.map(subject)).toEqual(["$pageview.path"]);
  });

  it("groups call sites and suggests the planned lookalike", () => {
    const [f] = findingsOf({ plan, calls: [call("Signed up", { line: 3 }), call("Signed up", { line: 1 })] }, "unplanned_event");
    expect(f).toMatchObject({ severity: "warning", event: "Signed up" });
    expect(f!.message).toContain("2 call sites");
    expect(f!.fix).toContain("`Signed Up`");
    expect(f!.evidence.calls!.map((c) => c.line)).toEqual([1, 3]);
  });

  it("counts a conditional name as each of its names", () => {
    const either = call({ kind: "dynamic", expression: 'isNew ? "Signed Up" : "Signed Upp"', alternatives: ["Signed Up", "Signed Upp"] });
    expect(findingsOf({ plan, calls: [either] }, "unplanned_event").map(subject)).toEqual(["Signed Upp"]);
    expect(findingsOf({ plan, calls: [either] }, "unresolved_event_name")).toEqual([]);
    // It also sends the planned name, so that is not "planned but never sent".
    expect(findingsOf({ plan, calls: [either] }, "planned_not_in_code").map(subject)).toEqual(["Dashboard Opened"]);
  });
});

describe("deprecated_event_sent", () => {
  const plan = [planned("Signed Up"), planned("Legacy Clicked", {}, { status: "deprecated" })];
  table("deprecated_event_sent", [
    { name: "reports a deprecated event code still sends", parts: { plan, calls: [call("Legacy Clicked")] }, expected: ["Legacy Clicked"] },
    { name: "reports a template that only matches deprecated events", parts: { plan, calls: [call(template("`Legacy ${x}`", "Legacy *"))] }, expected: ["Legacy *"] },
    { name: "accepts active events", parts: { plan, calls: [call("Signed Up")] }, expected: [] },
    {
      name: "reports a deprecated event still arriving that no call site sends",
      parts: { plan, calls: [call("Signed Up")], observed: [observed("Legacy Clicked", "mixpanel", 30)] },
      expected: ["Legacy Clicked"],
    },
  ]);

  it("marks deprecated events with their plan entry", () => {
    const [f] = findingsOf({ plan, calls: [call("Legacy Clicked")] }, "deprecated_event_sent");
    expect(f).toMatchObject({ severity: "warning", event: "Legacy Clicked" });
    expect(f!.message).toMatch(/deprecated in the tracking plan but still sent from 1 call site/);
    expect(f!.evidence.plan).toEqual({ name: "Legacy Clicked", source: "yaml" });
  });

  it("names the destination for arrivals, instead of reporting them as not in code", () => {
    const parts = { plan, calls: [call("Signed Up")], observed: [observed("Legacy Clicked", "mixpanel", 30)] };
    const [f] = findingsOf(parts, "deprecated_event_sent");
    expect(f).toMatchObject({ destination: "mixpanel", evidence: { observed: { name: "Legacy Clicked", destination: "mixpanel", count: 30 } } });
    expect(f!.message).toContain("still arrives at `mixpanel`");
    expect(findingsOf(parts, "observed_not_in_code")).toEqual([]);
  });
});

describe("planned_not_in_code", () => {
  const plan = [planned("Signed Up"), planned("Report Downloaded"), planned("Old Event", {}, { status: "deprecated" })];
  table("planned_not_in_code", [
    { name: "reports an active event nobody sends", parts: { plan, calls: [call("Signed Up")] }, expected: ["Report Downloaded"] },
    { name: "ignores deprecated events", parts: { plan: [plan[2]!], calls: [call("Signed Up")] }, expected: [] },
    { name: "counts template matches", parts: { plan: [planned("Report Downloaded")], calls: [call(template("`Report ${x}`", "Report *"))] }, expected: [] },
    { name: "ignores test calls unless includeTests", parts: { plan: [planned("Signed Up")], calls: [call("Signed Up", { isTest: true })] }, expected: ["Signed Up"] },
    {
      name: "counts test calls with includeTests",
      parts: { plan: [planned("Signed Up")], calls: [call("Signed Up", { isTest: true })], config: config({ includeTests: true }) },
      expected: [],
    },
    { name: "needs code: no repos and no calls", parts: { plan, config: config({ repos: [] }) }, expected: [] },
  ]);

  it("points at a lookalike name in code and at unresolved calls", () => {
    const [f] = findingsOf({ plan: [planned("Signup Completed")], calls: [call("Sign Up Completed"), call(dynamic("name"))] }, "planned_not_in_code");
    expect(f!.fix).toContain("`Sign Up Completed`");
    expect(f!.message).toContain("1 call site with unresolved event names may send it");
  });
});

describe("property rules", () => {
  const plan = [
    planned("Signed Up", {
      method: { type: "string", required: true, enum: ["email", "google"] },
      plan: "string",
      user_id: "string",
      seats: "number",
      meta: "any",
    }),
  ];
  const signedUp = (props: CallOptions["props"], open = false) => call("Signed Up", { props, open });

  describe("property_unplanned", () => {
    table("property_unplanned", [
      { name: "reports an unknown property", parts: { plan, calls: [signedUp({ method: "email", referrer: "x" })] }, expected: ["Signed Up.referrer"] },
      { name: "accepts planned properties", parts: { plan, calls: [signedUp({ method: "email", plan: "free" })] }, expected: [] },
      { name: "ignores $-prefixed vendor properties", parts: { plan, calls: [signedUp({ method: "email", $set: { kind: "object" } })] }, expected: [] },
      { name: "still checks the known part of an open list", parts: { plan, calls: [signedUp({ method: "email", extra: 1 }, true)] }, expected: ["Signed Up.extra"] },
    ]);

    it("suggests the planned spelling", () => {
      const [f] = findingsOf({ plan, calls: [signedUp({ method: "email", userId: { kind: "unknown" } })] }, "property_unplanned");
      expect(f!.fix).toContain("`user_id`");
    });
  });

  describe("property_missing", () => {
    table("property_missing", [
      { name: "reports a missing required property", parts: { plan, calls: [signedUp({ plan: "free" })] }, expected: ["Signed Up.method"] },
      { name: "ignores missing optional properties", parts: { plan, calls: [signedUp({ method: "email" })] }, expected: [] },
      { name: "never reports open property lists", parts: { plan, calls: [signedUp({ plan: "free" }, true)] }, expected: [] },
      {
        name: "templates: required by every matched event",
        parts: { plan: [planned("A Opened", { id: "string!" }), planned("B Opened", { id: "string!" })], calls: [call(template("t", "* Opened"))] },
        expected: ["* Opened.id"],
      },
      {
        name: "templates: not required when one matched event has it optional",
        parts: { plan: [planned("A Opened", { id: "string!" }), planned("B Opened", { id: "string" })], calls: [call(template("t", "* Opened"))] },
        expected: [],
      },
      {
        name: "templates matching one event are reported under its name",
        parts: { plan: [planned("A Opened", { id: "string!" })], calls: [call(template("t", "* Opened"))] },
        expected: ["A Opened.id"],
      },
    ]);

    it("counts keys a wrapper adds as sent, and leaves their planning to the wrapper", () => {
      // `track(name, props)` sending `{ ...props, method: "email", source }`: neither key is written at the call site.
      const viaWrapper = signedUp({ plan: "free" });
      viaWrapper.properties.push(
        { name: "method", valueKind: "string", literal: "email", addedBy: "track" },
        { name: "source", valueKind: "unknown", addedBy: "track" },
      );
      expect(findingsOf({ plan, calls: [viaWrapper] }, "property_missing")).toEqual([]);
      expect(findingsOf({ plan, calls: [viaWrapper] }, "property_unplanned")).toEqual([]);
      // Its value is still checked against the plan.
      viaWrapper.properties[1] = { name: "method", valueKind: "string", literal: "sms", addedBy: "track" };
      viaWrapper.properties.splice(2);
      expect(findingsOf({ plan, calls: [viaWrapper] }, "property_type_mismatch").map(subject)).toEqual(["Signed Up.method"]);
    });

    it("is an error grouping every call site", () => {
      const found = findingsOf({ plan, calls: [signedUp({}), signedUp({ plan: "x" })] }, "property_missing");
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ severity: "error", event: "Signed Up", property: "method" });
      expect(found[0]!.evidence.calls).toHaveLength(2);
      expect(found[0]!.fix).toBe("Add `method` (string) to these calls.");
    });
  });

  describe("property_type_mismatch", () => {
    table("property_type_mismatch", [
      { name: "reports a literal of the wrong type", parts: { plan, calls: [signedUp({ method: "email", seats: "3" })] }, expected: ["Signed Up.seats"] },
      { name: "accepts the planned type", parts: { plan, calls: [signedUp({ method: "email", seats: 3 })] }, expected: [] },
      { name: "skips values of unknown type", parts: { plan, calls: [signedUp({ method: { kind: "unknown" }, seats: { kind: "unknown" } })] }, expected: [] },
      { name: "reports null for a required property", parts: { plan, calls: [signedUp({ method: null })] }, expected: ["Signed Up.method"] },
      { name: "accepts null for an optional property", parts: { plan, calls: [signedUp({ method: "email", plan: null })] }, expected: [] },
      { name: "reports a value outside the enum", parts: { plan, calls: [signedUp({ method: "sso" })] }, expected: ["Signed Up.method"] },
      { name: "accepts any type when the plan has none", parts: { plan, calls: [signedUp({ method: "email", meta: 1 })] }, expected: [] },
    ]);

    it("describes type and value problems", () => {
      const [type] = findingsOf({ plan, calls: [signedUp({ method: "email", seats: "3" })] }, "property_type_mismatch");
      expect(type).toMatchObject({ severity: "error" });
      expect(type!.message).toBe("`seats` on `Signed Up` is sent as string (1 call site), but the plan expects a number.");
      const [value] = findingsOf({ plan, calls: [signedUp({ method: "sso" }), signedUp({ method: "sso" })] }, "property_type_mismatch");
      expect(value!.message).toContain('`"sso"` (2 call sites)');
      expect(value!.message).toContain('Allowed: `"email"` and `"google"`');
    });
  });

  it("skips property checks for deprecated events", () => {
    const report = runAudit(input({ plan: [planned("Old", { a: "string!" }, { status: "deprecated" })], calls: [call("Old", { props: { b: 1 } })] }));
    expect(report.findings.map((f) => f.rule)).toEqual(["deprecated_event_sent"]);
  });
});

describe("planned_not_observed", () => {
  const data = [observed("Signed Up", "mixpanel", 100), observed("Other", "amplitude", 5)];
  table("planned_not_observed", [
    { name: "reports a planned event missing at a destination", parts: { plan: [planned("Report Downloaded")], observed: data }, expected: ["Report Downloaded", "Report Downloaded"] },
    { name: "accepts an event that arrived", parts: { plan: [planned("Signed Up", {}, { destinations: ["mixpanel"] })], observed: data }, expected: [] },
    { name: "only checks the planned destinations", parts: { plan: [planned("Report Downloaded", {}, { destinations: ["amplitude"] })], observed: data }, expected: ["Report Downloaded"] },
    { name: "skips destinations without data", parts: { plan: [planned("Report Downloaded", {}, { destinations: ["segment"] })], observed: data }, expected: [] },
    { name: "skips deprecated events", parts: { plan: [planned("Report Downloaded", {}, { status: "deprecated" })], observed: data }, expected: [] },
    { name: "needs observed data", parts: { plan: [planned("Report Downloaded")] }, expected: [] },
    {
      name: "compares destination names regardless of case, in the plan and in transforms",
      parts: {
        plan: [planned("Signed Up", {}, { destinations: ["Amplitude"] }), planned("Report Downloaded", {}, { destinations: ["MIXPANEL"] })],
        observed: [observed("web: Signed Up", "amplitude", 3), ...data],
        config: config({ destinations: { Amplitude: { transforms: [{ type: "prefix_events", prefix: "web: " }] } } }),
      },
      expected: ["Report Downloaded"],
    },
    {
      name: "applies prefix_events",
      parts: {
        plan: [planned("Signed Up", {}, { destinations: ["amplitude"] })],
        observed: [observed("web: Signed Up", "amplitude", 3)],
        config: config({ destinations: { amplitude: { transforms: [{ type: "prefix_events", prefix: "web: " }] } } }),
      },
      expected: [],
    },
  ]);

  it("names the destination, the export window and whether code sends it", () => {
    const [f] = findingsOf(
      { plan: [planned("Checkout Started", {}, { destinations: ["mixpanel"] })], observed: data, calls: [call("Checkout Started")] },
      "planned_not_observed",
    );
    expect(f!.message).toBe(
      "`Checkout Started` is planned for `mixpanel` but did not arrive in its exported data (2026-11-01 to 2026-11-30). It is sent from 1 call site.",
    );
    // Nothing arrived: the destination is named on the finding, with no observed evidence to invent.
    expect(f!.destination).toBe("mixpanel");
    expect(f!.evidence.observed).toBeUndefined();
    expect(f!.evidence.calls).toHaveLength(1);
  });

  it("says when the calls that send it are wired to other destinations only", () => {
    const plan = [planned("Checkout Started", {}, { destinations: ["mixpanel"] })];
    const elsewhere = (destinations: string[][]) =>
      findingsOf({ plan, observed: data, calls: destinations.map((d) => call("Checkout Started", { destinations: d })) }, "planned_not_observed")[0]!;

    const f = elsewhere([["segment"], ["segment", "amplitude"]]);
    expect(f.message).toContain("It is sent from 2 call sites, but only to `amplitude` and `segment`.");
    expect(f.fix).toBe("Send `Checkout Started` to `mixpanel` from these calls as well, or remove `mixpanel` from its planned destinations.");
    // None can reach it, so the calls to change are listed.
    expect(f.evidence.calls).toHaveLength(2);
    // A call with no known destinations may reach any of them; only it is listed.
    const mixed = elsewhere([["segment"], []]);
    expect(mixed.message).toContain("It is sent from 1 call site that can reach `mixpanel` (and from 1 more that only sends it to `segment`).");
    expect(mixed.evidence.calls).toHaveLength(1);
    expect(elsewhere([["segment", "mixpanel"]]).message).toContain("It is sent from 1 call site.");
  });

  it("asks to check other repos instead of instrumenting when plan coverage is partial", () => {
    const plan = [planned("Checkout Started", {}, { destinations: ["mixpanel"] })];
    const [f] = findingsOf({ plan, observed: data, calls: [call("Signed Up")], config: config({ planCoverage: "partial" }) }, "planned_not_observed");
    expect(f!.fix).toBe("If a repo outside this audit sends `Checkout Started`, check that it reaches `mixpanel`; otherwise instrument it, or mark it deprecated in the plan.");
  });
});

describe("observed_not_in_code", () => {
  const renamed = config({ destinations: { mixpanel: { transforms: [{ type: "rename_events", map: { "Signed Up": "sign_up" } }] } } });
  table("observed_not_in_code", [
    { name: "reports an event no call site sends", parts: { calls: [call("Signed Up")], observed: [observed("Old Step", "mixpanel", 30)] }, expected: ["Old Step"] },
    { name: "accepts an event sent in code", parts: { calls: [call("Signed Up")], observed: [observed("Signed Up", "mixpanel", 30)] }, expected: [] },
    { name: "ignores vendor events", parts: { calls: [call("Signed Up")], observed: [observed("$pageview", "posthog", 9), observed("[Amplitude] Page Viewed", "amplitude", 9)] }, expected: [] },
    { name: "applies rename_events", parts: { calls: [call("Signed Up")], observed: [observed("sign_up", "mixpanel", 30)], config: renamed }, expected: [] },
    { name: "matches templates", parts: { calls: [call(template("t", "* Opened"))], observed: [observed("Editor Opened", "mixpanel", 30)] }, expected: [] },
    { name: "needs code", parts: { observed: [observed("Old Step", "mixpanel", 30)], config: config({ repos: [] }) }, expected: [] },
  ]);

  it("suggests a rename transform for a lookalike and notes planned events", () => {
    const [f] = findingsOf(
      { calls: [call("Signed Up")], plan: [planned("signed_up")], observed: [observed("signed_up", "mixpanel", 30)] },
      "observed_not_in_code",
    );
    expect(f!.message).toContain("It is in the tracking plan, so a client outside this audit may send it.");
    expect(f!.fix).toContain("rename_events");
    expect(f!.evidence.observed).toMatchObject({ name: "signed_up", destination: "mixpanel", count: 30 });
  });

  it("ignores events SDKs collect by themselves, and the destination's ignoreEvents", () => {
    const auto = ["session_start", "Application Opened", "page_view", "first_visit"].map((n) => observed(n, "amplitude", 50));
    expect(findingsOf({ calls: [call("Signed Up")], observed: auto }, "observed_not_in_code")).toEqual([]);
    const ignoring = config({ destinations: { Mixpanel: { transforms: [], ignoreEvents: ["mp_page_view"] } } });
    const parts = { calls: [call("Signed Up")], observed: [observed("mp_page_view", "mixpanel", 50), observed("Old Step", "mixpanel", 5)], config: ignoring };
    expect(findingsOf(parts, "observed_not_in_code").map(subject)).toEqual(["Old Step"]);
  });

  it("still reports an automatic name the plan defines as the team's own event", () => {
    const parts = { calls: [call("Signed Up")], plan: [planned("page_view")], observed: [observed("page_view", "ga4", 5)] };
    expect(findingsOf(parts, "observed_not_in_code").map(subject)).toEqual(["page_view"]);
  });

  it("leaves out the last-seen date when the export had no readable timestamps", () => {
    const undated: ObservedEvent = { name: "Old Step", destination: "mixpanel", count: 3, properties: [] };
    const [f] = findingsOf({ calls: [call("Signed Up")], observed: [undated] }, "observed_not_in_code");
    expect(f!.message).toBe("`Old Step` arrived at `mixpanel` (3 events) but no audited call site sends it.");
    expect(f!.evidence.observed).toEqual({ name: "Old Step", destination: "mixpanel", count: 3 });
    expect(f!.destination).toBe("mixpanel");
  });
});

describe("observed_property_type_drift", () => {
  const plan = [planned("Signed Up", { plan: "string!", seats: "number", active: "boolean!", note: "string" })];
  const signedUp = (properties: Parameters<typeof observed>[3], count = 1000) => [observed("Signed Up", "mixpanel", count, properties)];
  const transforms = (t: NonNullable<AuditInput["config"]["destinations"][string]>["transforms"]) =>
    config({ destinations: { mixpanel: { transforms: t } } });
  table("observed_property_type_drift", [
    { name: "reports a minority type above both thresholds", parts: { observed: signedUp({ x: { types: { string: 980, number: 20 } } }) }, expected: ["Signed Up.x"] },
    { name: "ignores fewer than 10 events", parts: { observed: signedUp({ x: { types: { string: 991, number: 9 } } }) }, expected: [] },
    { name: "ignores less than 1%", parts: { observed: signedUp({ x: { types: { string: 99_000, number: 50 } } }, 99_050) }, expected: [] },
    {
      name: "uses the configured thresholds",
      parts: { observed: signedUp({ x: { types: { string: 995, number: 5 } } }), config: config({ thresholds: { driftMinShare: 0.005, driftMinEvents: 5 } }) },
      expected: ["Signed Up.x"],
    },
    { name: "ignores null and unknown", parts: { observed: signedUp({ x: { types: { string: 500, null: 400, unknown: 100 } } }) }, expected: [] },
    { name: "reports a type differing from the plan", parts: { plan, observed: signedUp({ plan: { types: { string: 1000 } }, seats: { types: { string: 1000 } }, active: { types: { boolean: 1000 } } }) }, expected: ["Signed Up.seats"] },
    {
      name: "reports a required property missing too often",
      parts: { plan, observed: signedUp({ plan: { types: { string: 800 }, missingRate: 0.2 }, active: { types: { boolean: 1000 } } }) },
      expected: ["Signed Up.plan"],
    },
    { name: "reports a required property absent from the data", parts: { plan, observed: signedUp({ plan: { types: { string: 1000 } } }) }, expected: ["Signed Up.active"] },
    {
      name: "drop_properties suppresses both checks",
      parts: { plan, observed: signedUp({ seats: { types: { string: 1000 } } }), config: transforms([{ type: "drop_properties", names: ["plan", "seats", "active"] }]) },
      expected: [],
    },
    {
      name: "drop_properties_equal_to suppresses missing string/number/untyped properties only",
      parts: {
        plan,
        observed: signedUp({ plan: { types: { string: 500 }, missingRate: 0.5 }, active: { types: { boolean: 500 }, missingRate: 0.5 } }),
        config: transforms([{ type: "drop_properties_equal_to", field: "user_id" }]),
      },
      expected: ["Signed Up.active"],
    },
    {
      name: "drop_properties_equal_to keeps type checks",
      parts: { plan, observed: signedUp({ plan: { types: { string: 1000 } }, active: { types: { boolean: 1000 } }, seats: { types: { string: 1000 } } }), config: transforms([{ type: "drop_properties_equal_to", field: "user_id" }]) },
      expected: ["Signed Up.seats"],
    },
    { name: "ignores $-prefixed properties", parts: { observed: signedUp({ $browser: { types: { string: 500, number: 500 } } }) }, expected: [] },
  ]);

  it("describes the distribution and the plan's type", () => {
    const [f] = findingsOf({ plan, observed: signedUp({ plan: { types: { string: 960, number: 40 } }, active: { types: { boolean: 1000 } } }) }, "observed_property_type_drift");
    expect(f!.message).toBe("`plan` on `Signed Up` arrives at `mixpanel` as string in 960 events (96%) and number in 40 events (4%); the plan says string.");
    expect(f!.severity).toBe("warning");
  });

  it("points only at calls that can send to the destination", () => {
    const calls = [
      call("Signed Up", { line: 1, props: { x: "a" }, destinations: ["mixpanel"] }),
      call("Signed Up", { line: 2, props: { x: 1 }, destinations: ["segment"] }),
      call("Signed Up", { line: 3, props: { x: 2 } }),
    ];
    const lines = (found: Finding[]) => found.map((f) => f.evidence.calls?.map((c) => c.line) ?? []);
    expect(lines(findingsOf({ calls, observed: signedUp({ x: { types: { string: 980, number: 20 } } }) }, "observed_property_type_drift"))).toEqual([[1, 3]]);
    const required = { calls, plan: [planned("Signed Up", { y: "string!" })], observed: signedUp({ x: { types: { string: 1000 } } }) };
    expect(lines(findingsOf(required, "observed_property_type_drift"))).toEqual([[1, 3]]);
  });

  it("matches renamed events back to the plan", () => {
    const found = findingsOf(
      {
        plan,
        observed: [observed("sign_up", "amplitude", 100, { plan: { types: { string: 100 } } })],
        config: config({ destinations: { amplitude: { transforms: [{ type: "rename_events", map: { "Signed Up": "sign_up" } }] } } }),
      },
      "observed_property_type_drift",
    );
    expect(found.map(subject)).toEqual(["sign_up.active"]);
    expect(found[0]!.evidence.plan?.name).toBe("Signed Up");
  });
});

describe("observed rows for one event and destination", () => {
  // Several export files of one destination (e.g. web and server) can each report the same event.
  const rows = [
    observed("Old Step", "mixpanel", 30),
    observed("Old Step", "mixpanel", 40),
    observed("Signed Up", "mixpanel", 600, { plan: { types: { string: 600 } }, x: { types: { string: 990 } } }),
    observed("Signed Up", "mixpanel", 400, { x: { types: { number: 20 } } }),
  ];
  const report = () => runAudit(input({ calls: [call("Signed Up")], plan: [planned("Signed Up", { plan: "string!", x: "any" })], observed: rows }));

  it("are reported once, with their counts added up", () => {
    const found = report().findings.filter((f) => f.rule === "observed_not_in_code");
    expect(found.map((f) => f.message)).toEqual([
      "`Old Step` arrived at `mixpanel` (70 events, last seen 2026-11-30) but no audited call site sends it.",
    ]);
    expect(found[0]!.evidence.observed).toMatchObject({ count: 70 });
  });

  it("are checked for drift and missing properties together", () => {
    const found = report().findings.filter((f) => f.rule === "observed_property_type_drift");
    expect(found.map((f) => f.message)).toEqual([
      "`plan` is required on `Signed Up` but is missing or null in 40% of its events at `mixpanel` (400 of 1,000).",
      "`x` on `Signed Up` arrives at `mixpanel` as string in 990 events (98%) and number in 20 events (2%).",
    ]);
  });
});

describe("storedName", () => {
  it.each([
    [[], "Signed Up"],
    [[{ type: "rename_events", map: { "Signed Up": "sign_up" } }], "sign_up"],
    [[{ type: "prefix_events", prefix: "web: " }], "web: Signed Up"],
    [[{ type: "rename_events", map: { "Signed Up": "sign_up" } }, { type: "prefix_events", prefix: "web." }], "web.sign_up"],
    [[{ type: "prefix_events", prefix: "web." }, { type: "rename_events", map: { "Signed Up": "x" } }], "web.Signed Up"],
    [[{ type: "rename_events", map: {} }], "Signed Up"],
  ] as const)("applies %j in order", (transforms, expected) => {
    expect(storedName("Signed Up", transforms)).toBe(expected);
  });

  it("ignores inherited object keys", () => {
    expect(storedName("constructor", [{ type: "rename_events", map: {} }])).toBe("constructor");
  });
});

describe("naming styles", () => {
  it.each<[string, NamingStyle[]]>([
    ["signed_up", ["snake_case"]],
    ["signup", ["snake_case", "camelCase", "kebab-case", "lower case"]],
    ["SIGNED_UP", ["SCREAMING_SNAKE_CASE"]],
    ["signedUp", ["camelCase"]],
    ["SignedUp", ["PascalCase"]],
    ["signed-up", ["kebab-case", "lower case"]],
    ["Signed Up", ["Title Case"]],
    ["Product Added to Cart", ["Title Case"]],
    ["Signed up", ["Sentence case"]],
    ["User opened Credential modal", ["Sentence case"]],
    ["Sign in", ["Title Case", "Sentence case"]],
    ["AI assistant opened", ["Sentence case"]],
    ["User Login V2", ["Title Case"]],
    ["Event", ["PascalCase", "Title Case", "Sentence case"]],
    ["secrets pushed", ["lower case"]],
    ["ai_gateway:api_key_created", ["snake_case"]],
    ["App: User Sign Up", ["Title Case"]],
    ["ai.focusedNodes.removed", []],
    ["SIGNED UP", []],
    ["Signed  Up", []],
  ])("%s", (name, styles) => {
    expect(stylesOf(name)).toEqual(styles);
  });

  it.each<[string, NamingStyle, string]>([
    ["settings_saved", "Title Case", "Settings Saved"],
    ["Billing Updated", "snake_case", "billing_updated"],
    ["queryClickhouseStream", "snake_case", "query_clickhouse_stream"],
    ["user_clicks_compare_workflows", "Sentence case", "User clicks compare workflows"],
    ["USER_SIGNED_UP", "Sentence case", "User signed up"],
    ["Opened AI chat", "SCREAMING_SNAKE_CASE", "OPENED_AI_CHAT"],
    ["opened AI chat", "Sentence case", "Opened AI chat"],
    ["product added to cart", "Title Case", "Product Added to Cart"],
    ["signed up", "camelCase", "signedUp"],
    ["signed up", "PascalCase", "SignedUp"],
    ["Signed Up", "kebab-case", "signed-up"],
    ["Signed Up", "lower case", "signed up"],
    ["billing:PlanChanged", "snake_case", "billing:plan_changed"],
  ])("%s as %s is %s", (name, style, expected) => {
    expect(toStyle(name, style)).toBe(expected);
  });
});

describe("name matching", () => {
  it.each<[string, string, 0 | 1 | undefined]>([
    ["Sign Up Completed", "signup_completed", 0],
    ["Order Completed", "Order Complete", 1],
    ["Checkout Started", "Checkout Startde", undefined],
    ["Checkout Started", "Checkout Startex", 1],
    ["Checkout Started", "Checkout Stared", 1],
    ["Sign Up", "Sign In", undefined],
    ["Step 1 Completed", "Step 2 Completed", undefined],
    ["Signed In Today", "Signed Up Today", undefined],
    ["Project Imported", "Project Exported", undefined],
    ["Same", "Same", undefined],
  ])("%s ~ %s is %s", (a, b, expected) => {
    expect(similarity(a, b)).toBe(expected);
    expect(similarity(b, a)).toBe(expected);
  });

  it("indexes names so lookalikes are found without comparing every pair", () => {
    const index = new NameIndex(["Signup Completed", "Order Completed", "Checkout Started", "sign_up_completed"]);
    expect(index.similar("Sign Up Completed")).toEqual([
      { name: "Signup Completed", distance: 0 },
      { name: "sign_up_completed", distance: 0 },
    ]);
    expect(index.closest("Order Complete")).toBe("Order Completed");
    expect(index.closest("Checkout Startex")).toBe("Checkout Started");
    expect(index.closest("Invite Sent")).toBeUndefined();
  });

  it.each<[string, string, boolean]>([
    ["* Opened", "Editor Opened", true],
    ["* Opened", " Opened", true],
    ["* Opened", "Opened", false],
    ["Report *", "Report Downloaded", true],
    ["a*a", "a", false],
    ["a*a", "aa", true],
    ["x*y*z", "xzyz", true],
    ["*_x_*", "a_x_b", true],
    ["*_x_*", "a_y_b", false],
    ["a.*", "abc", false],
    ["Opened (*)", "Opened (x)", true],
    ["Opened [*]+", "Opened [x]+", true],
    ["Opened [*]+", "Opened [x]", false],
    ["*x*", "x", true],
  ])("pattern %s on %s is %s", (pattern, name, expected) => {
    expect(patternMatcher(pattern)!.test(name)).toBe(expected);
  });

  it("has no catch-all matcher for patterns without letters or digits", () => {
    expect(patternMatcher("*")).toBeUndefined();
    expect(patternMatcher("*_*")).toBeUndefined();
  });

  it("matches patterns in linear time, even on long names that do not match", () => {
    // A `.*` regular expression backtracks for seconds here, once per template and observed event.
    const matcher = patternMatcher("* * * * * * * clicked")!;
    const start = performance.now();
    expect(matcher.test(`${"a ".repeat(60)}b`)).toBe(false);
    expect(matcher.test(`${"a ".repeat(2000)}clicked`)).toBe(true);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it(`matches names over ${MAX_LENGTH_FOR_TYPO} characters only up to case and punctuation, so huge names stay fast`, () => {
    const long = "x".repeat(MAX_LENGTH_FOR_TYPO);
    expect(similarity(`${long}a`, `${long}b`)).toBeUndefined();
    expect(similarity(`${long} a`, `${long}_A`)).toBe(0);
    expect(similarity(`${long.slice(1)}a`, `${long.slice(1)}b`)).toBe(1);
    const huge = "y".repeat(100_000);
    const start = performance.now();
    runAudit(input({ calls: Array.from({ length: 50 }, (_, i) => call(`${huge}${i}`)), plan: [planned("Signed Up")] }));
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe("naming_convention", () => {
  const snake = ["user_signed_in", "workspace_created", "api_key_created", "webhook_failed", "export_finished"];
  const calls = (names: string[], repo = "api") => names.map((n) => call(n, { repo }));
  table("naming_convention", [
    { name: "reports outliers from the dominant style", parts: { calls: calls([...snake, "Billing Updated"]) }, expected: ["Billing Updated"] },
    { name: "needs five names to infer a style", parts: { calls: calls(["a_b", "c_d", "Billing Updated"]) }, expected: [] },
    { name: "ignores namespace prefixes", parts: { calls: calls([...snake, "billing:plan_changed", "App: settings_saved"]) }, expected: [] },
    { name: "ignores vendor event names", parts: { calls: calls([...snake, "$pageview"]) }, expected: [] },
    { name: "infers a style per repo", parts: { calls: [...calls(snake, "api"), ...calls(["Signed Up", "Project Created", "Invite Sent", "Report Downloaded", "Checkout Started"], "web")] }, expected: [] },
    {
      name: "uses the configured style",
      parts: { calls: calls(["user_signed_in", "Billing Updated"]), config: config({ naming: "Title Case" }) },
      expected: ["user_signed_in"],
    },
    {
      name: "reports one finding when no style has a majority",
      parts: { calls: calls(["a_b", "c_d", "e_f", "Gh Ij", "Kl Mn", "Op Qr"]) },
      expected: ["*"],
    },
  ]);

  it("explains the basis and proposes a name for new events without a blind rename", () => {
    const [f] = findingsOf({ calls: calls([...snake, "Billing Updated"]) }, "naming_convention");
    expect(f).toMatchObject({
      severity: "info",
      message: "`Billing Updated` does not follow snake_case, the style of 5 of 6 event names in `api`.",
      fix: "Use `billing_updated` for new events; to rename an existing event, add an alias or a rename in the destination so its history is kept.",
    });
  });

  const title = ["Signed Up", "Project Created", "Invite Sent", "Report Downloaded", "Checkout Started"];
  const repos = (web: { group?: string; naming?: NamingStyle | "off" }, api: { naming?: NamingStyle | "off" } = {}) =>
    config({ repos: [{ name: "web", path: "/repos/web", ...web }, { name: "api", path: "/repos/api", ...api }] });
  table("naming_convention", [
    {
      name: "exempts GA4 recommended events from the team's style",
      parts: { calls: calls([...title, "purchase", "add_to_cart", "sign_up", "login", "view_item"], "web") },
      expected: [],
    },
    {
      name: "exempts GA4 recommended events from a configured style too",
      parts: { calls: calls(["Signed Up", "purchase", "begin_checkout"], "web"), config: config({ naming: "Title Case" }) },
      expected: [],
    },
    {
      name: "does not hold calls that only send to GA4 to a style GA4 cannot store",
      parts: { calls: [...calls(title, "web"), call("checkout_step_viewed", { repo: "web", destinations: ["GA4"] })] },
      expected: [],
    },
    {
      name: "still checks a GA4-only call against a style GA4 can store",
      parts: { calls: [call("checkout_step_viewed", { repo: "web", destinations: ["ga4"] })], config: config({ naming: "camelCase" }) },
      expected: ["checkout_step_viewed"],
    },
    {
      name: "checks a name GA4 and another destination share",
      parts: { calls: [...calls(title, "web"), call("checkout_step_viewed", { repo: "web", destinations: ["ga4", "segment"] })] },
      expected: ["checkout_step_viewed"],
    },
    {
      name: "prefers a repo's own naming over the configured one",
      parts: { calls: [...calls(snake, "api"), ...calls(title, "web")], config: { ...repos({ naming: "Title Case" }, { naming: "snake_case" }), naming: "camelCase" } },
      expected: [],
    },
    {
      name: "skips a repo whose naming is off",
      parts: { calls: [...calls([...snake, "Billing Updated"], "api"), call("Signed Up", { repo: "web" })], config: { ...repos({}, { naming: "off" }), naming: "snake_case" } },
      expected: ["Signed Up"],
    },
  ]);

  it("lists only the calls held to the style when some of a name's calls only send to GA4", () => {
    const shared = [call("checkout_step_viewed", { repo: "web", line: 1, destinations: ["ga4"] }), call("checkout_step_viewed", { repo: "web", line: 2, destinations: ["segment"] })];
    const [f] = findingsOf({ calls: [...calls(title, "web"), ...shared] }, "naming_convention");
    expect(f!.evidence.calls!.map((c) => c.line)).toEqual([2]);
  });

  it("names the repo's own style as the basis", () => {
    const [f] = findingsOf({ calls: calls(["Billing Updated"]), config: repos({}, { naming: "snake_case" }) }, "naming_convention");
    expect(f!.message).toBe("`Billing Updated` does not follow snake_case, the naming style configured for `api`.");
  });
});

describe("near_duplicate_names", () => {
  table("near_duplicate_names", [
    { name: "groups names equal up to case, spacing and punctuation", parts: { calls: [call("Sign Up Completed"), call("Signup Completed"), call("signup_completed")] }, expected: ["Sign Up Completed"] },
    { name: "groups a one-letter typo", parts: { calls: [call("Order Completed"), call("Order Complete")] }, expected: ["Order Complete"] },
    { name: "keeps numbered variants apart", parts: { calls: [call("Step 1 Completed"), call("Step 2 Completed")] }, expected: [] },
    { name: "keeps short distinct words apart", parts: { calls: [call("User Signed In"), call("User Signed Up"), call("Turned On Sync"), call("Turned Off Sync")] }, expected: [] },
    { name: "keeps opposite actions apart", parts: { calls: [call("Project Imported"), call("Project Exported"), call("Item Archived"), call("Item Unarchived")] }, expected: [] },
    { name: "keeps short names apart", parts: { calls: [call("Sign Up"), call("Sign In")] }, expected: [] },
    { name: "groups across repos", parts: { calls: [call("Test event", { repo: "web" }), call("Test Event", { repo: "api" })] }, expected: ["Test Event"] },
    {
      name: "keeps repos of different groups apart",
      parts: {
        calls: [call("User signed up", { repo: "web" }), call("User Signed Up", { repo: "api" })],
        config: config({ repos: [{ name: "web", path: "/repos/web", group: "shop" }, { name: "api", path: "/repos/api", group: "vault" }] }),
      },
      expected: [],
    },
    {
      name: "compares repos that share a group",
      parts: {
        calls: [call("User signed up", { repo: "web" }), call("User Signed Up", { repo: "api" })],
        config: config({ repos: [{ name: "web", path: "/repos/web", group: "shop" }, { name: "api", path: "/repos/api", group: "shop" }] }),
      },
      expected: ["User Signed Up"],
    },
    { name: "keeps typos in names shorter than 8 apart by default", parts: { calls: [call("Logged In"), call("Loged In")] }, expected: [] },
    {
      name: "lowers the typo length with thresholds.typoMinLength",
      parts: { calls: [call("Logged In"), call("Loged In")], config: config({ thresholds: { typoMinLength: 7 } }) },
      expected: ["Loged In"],
    },
    {
      // "Widgel Saver" and "Widget Saved" are two edits apart, so only one pair groups.
      name: "does not chain typos into one group",
      parts: { calls: [call("Widget Saved"), call("Widget Saver"), call("Widgel Saver")] },
      expected: ["Widgel Saver"],
    },
  ]);

  it("prefers the planned name, then the most used one, and points at the calls to rename", () => {
    const calls = [call("signup_completed", { line: 1 }), call("Signup Completed", { line: 2 }), call("Signup Completed", { line: 3 })];
    const [byUse] = findingsOf({ calls }, "near_duplicate_names");
    expect(byUse!.event).toBe("Signup Completed");
    expect(byUse!.fix).toContain("(the name with the most call sites)");
    expect(byUse!.evidence.calls!.map((c) => c.line)).toEqual([1]);

    const [byPlan] = findingsOf({ calls, plan: [planned("signup_completed")] }, "near_duplicate_names");
    expect(byPlan!.event).toBe("signup_completed");
    expect(byPlan!.fix).toContain("(the planned name)");
  });

  it(`caps the list at ${MAX_NEAR_DUPLICATE_GROUPS} groups and counts the rest`, () => {
    // Numbered names never match each other, so each pair is its own group.
    const calls = Array.from({ length: MAX_NEAR_DUPLICATE_GROUPS + 7 }, (_, i) => [call(`Report ${i} Saved`), call(`report_${i}_saved`)]).flat();
    const found = findingsOf({ calls }, "near_duplicate_names");
    expect(found).toHaveLength(MAX_NEAR_DUPLICATE_GROUPS + 1);
    expect(found.filter((f) => !f.event).map((f) => f.message)).toEqual([
      `7 more groups of near-duplicate names are not listed; only the ${MAX_NEAR_DUPLICATE_GROUPS} groups with the most call sites are.`,
    ]);
  });
});

describe("inconsistent_properties", () => {
  /** The rule is opt-in: these cases turn it on. */
  const on = (parts: Partial<AuditInput>): Partial<AuditInput> => ({
    ...parts,
    config: { ...(parts.config ?? config()), rules: { inconsistent_properties: "info", ...parts.config?.rules } },
  });
  const inconsistent = (parts: Partial<AuditInput>) => findingsOf(on(parts), "inconsistent_properties");

  it.each<Case>([
    {
      name: "reports call sites with different property sets",
      parts: { calls: [call("Search", { props: { q: "a", n: 1 } }), call("Search", { props: { q: "a", n: 2 } }), call("Search", { props: { q: "b" } })] },
      expected: ["Search.n"],
    },
    { name: "accepts identical sets in any order", parts: { calls: [call("Search", { props: { q: "a", n: 1 } }), call("Search", { props: { n: 1, q: "a" } })] }, expected: [] },
    { name: "ignores open property lists", parts: { calls: [call("Search", { props: { q: "a" } }), call("Search", { props: {}, open: true })] }, expected: [] },
    { name: "needs two call sites", parts: { calls: [call("Search", { props: { q: "a" } })] }, expected: [] },
    {
      name: "compares call sites within a repo group only",
      parts: {
        calls: [call("Search", { repo: "web", props: { q: "a" } }), call("Search", { repo: "api", props: { n: 1 } })],
        config: config({ repos: [{ name: "web", path: "/repos/web", group: "a" }, { name: "api", path: "/repos/api", group: "b" }] }),
      },
      expected: [],
    },
    {
      name: "leaves planned events to the plan rules",
      parts: { plan: [planned("Search", { q: "string", n: "number" })], calls: [call("Search", { props: { q: "a", n: 1 } }), call("Search", { props: { q: "b" } })] },
      expected: [],
    },
    {
      name: "omits the property when several differ",
      parts: { calls: [call("Search", { props: { q: "a", n: 1 } }), call("Search", { props: { page: 1 } })] },
      expected: ["Search"],
    },
  ])("$name", ({ parts, expected }) => {
    expect(inconsistent(parts).map(subject)).toEqual(expected);
  });

  it("is off unless the config names it, and then counts like any other rule", () => {
    const calls = [call("Search", { props: { q: "a", n: 1 } }), call("Search", { props: { q: "b" } })];
    const quiet = runAudit(input({ calls }));
    expect(quiet.findings.filter((f) => f.rule === "inconsistent_properties")).toEqual([]);
    // Not run at all: nothing is counted as left out by the config.
    expect(quiet.suppressed!.byRuleConfig).toBe(0);
    expect(inconsistent({ calls }).map((f) => f.severity)).toEqual(["info"]);
    expect(inconsistent({ calls, config: config({ rules: { inconsistent_properties: "warning" } }) }).map((f) => f.severity)).toEqual(["warning"]);
    const off = runAudit(input({ calls, config: config({ rules: { inconsistent_properties: "off" } }) }));
    expect(off.findings).toEqual([]);
    expect(off.suppressed!.byRuleConfig).toBe(1);
  });

  it("does not name ignore entries for it as unmatched while it is off", () => {
    const ignore = [{ rule: "inconsistent_properties" as const, event: "Search" }];
    expect(runAudit(input({ calls: [call("Search")], config: config({ ignore }) })).warnings).toEqual([]);
    expect(runAudit(input({ calls: [call("Search")], config: config({ ignore, rules: { inconsistent_properties: "info" } }) })).warnings).toEqual([
      'An `ignore` entry matched no finding: ignore[0] (rule "inconsistent_properties", event "Search"). Remove it if no longer needed.',
    ]);
  });

  it("compares only the keys written at the call sites, not those only a wrapper adds", () => {
    const direct = call("Search", { props: { q: "a" } });
    const wrapped = call("Search", { props: { q: "b" } });
    wrapped.properties.push({ name: "source", valueKind: "string", literal: "header", addedBy: "trackSearch" });
    // Two wrappers adding different keys of their own: a difference between wrappers, not between call sites.
    const other = call("Search", { props: { q: "c" } });
    other.properties.push({ name: "session", valueKind: "unknown", addedBy: "serverTrack" });
    expect(inconsistent({ calls: [direct, wrapped, other] })).toEqual([]);
  });

  it("counts a key a wrapper adds as sent, so a direct call writing it agrees with calls through the wrapper", () => {
    const viaWrapper = (line: number) => {
      const c = call("Paywall Viewed", { line, callee: "trackPaywall", props: { plan: { kind: "unknown" } } });
      c.properties.push({ name: "route", valueKind: "unknown", addedBy: "trackPaywall" }, { name: "orgId", valueKind: "unknown", addedBy: "trackPaywall" });
      return c;
    };
    const direct = call("Paywall Viewed", { line: 9, props: { plan: { kind: "unknown" }, route: { kind: "unknown" }, orgId: { kind: "unknown" } } });
    expect(inconsistent({ calls: [viaWrapper(1), viaWrapper(2), direct] })).toEqual([]);
    // A direct call that leaves out a key the wrapper adds for the others still differs.
    const partial = call("Paywall Viewed", { line: 10, props: { plan: { kind: "unknown" }, route: { kind: "unknown" } } });
    const [f] = inconsistent({ calls: [viaWrapper(1), viaWrapper(2), direct, partial] });
    expect(subject(f!)).toBe("Paywall Viewed.orgId");
    expect(f!.evidence.calls!.map((c) => c.line)).toEqual([10]);
  });

  it("names the keys a wrapper adds instead of calling its calls' properties none", () => {
    const direct = call("Template Selected", { line: 1, props: { templateId: "a", templateName: "b" } });
    const viaWrapper = call("Template Selected", { line: 2, callee: "TemplatesList" });
    viaWrapper.properties.push({ name: "id", valueKind: "unknown", addedBy: "TemplatesLayout" }, { name: "title", valueKind: "unknown", addedBy: "TemplatesLayout" });
    // A key the SDK wrapper adds to every call site is no difference between them, so it is not named.
    for (const c of [direct, viaWrapper]) c.properties.push({ name: "version", valueKind: "string", addedBy: "Telemetry.track" });
    const [f] = inconsistent({ calls: [direct, viaWrapper] });
    expect(f!.message).toBe(
      "`Template Selected` is sent with 2 different property sets across 2 call sites: " +
        "no properties written at the call, plus `id` and `title` added by `TemplatesLayout` (1 call site); `templateId` and `templateName` (1 call site).",
    );
  });

  it("lists the variants and points at the minority call sites", () => {
    const [f] = inconsistent({ calls: [call("Search", { line: 1, props: { q: "a", n: 1 } }), call("Search", { line: 2, props: { q: "a", n: 2 } }), call("Search", { line: 3, props: {} })] });
    expect(f!.message).toBe("`Search` is sent with 2 different property sets across 3 call sites: `n` and `q` (2 call sites); no properties (1 call site).");
    expect(f!.evidence.calls!.map((c) => c.line)).toEqual([3]);
  });
});

describe("unresolved_event_name", () => {
  const plan = [planned("Editor Opened")];
  table("unresolved_event_name", [
    { name: "groups dynamic names by callee and expression", parts: { calls: [call(dynamic("name"), { callee: "track" }), call(dynamic("name"), { callee: "track" }), call(dynamic("name"), { callee: "log" })] }, expected: ["*", "*"] },
    { name: "reports unresolved constants", parts: { calls: [call(ref("EVENTS.X"))] }, expected: ["*"] },
    { name: "accepts resolved constants", parts: { calls: [call(ref("EVENTS.X", "X"))] }, expected: [] },
    { name: "reports templates when there is no plan", parts: { calls: [call(template("t", "* Opened"))] }, expected: ["*"] },
    { name: "leaves templates to the plan when there is one", parts: { plan, calls: [call(template("t", "* Opened"))] }, expected: [] },
    { name: "treats catch-all templates as dynamic, even with a plan", parts: { plan, calls: [call(template("`${name}`", "*"))] }, expected: ["*"] },
  ]);

  it("explains each kind", () => {
    const messages = runAudit(
      input({ calls: [call(dynamic("name"), { callee: "track" }), call(ref("EVENTS.X")), call(template("`${a} Opened`", "* Opened"))] }),
    ).findings.map((f) => f.message);
    expect(messages).toEqual([
      "The event name `name` passed to `track` could not be resolved at 1 call site, so it is not checked.",
      "`EVENTS.X` passed to `analytics.track` did not resolve to a string at 1 call site, so it is not checked.",
      "`analytics.track` builds its event name from the template `` `${a} Opened` `` (pattern `* Opened`) at 1 call site; without a tracking plan it is only matched against exported data.",
    ]);
  });
});

describe("runAudit", () => {
  it("assigns every rule its fixed severity", () => {
    const report = runAudit(scenario());
    for (const f of report.findings) expect(f.severity).toBe(RULES[f.rule].severity);
    expect(new Set(report.findings.map((f) => f.rule))).toEqual(new Set(Object.keys(RULES)));
  });

  it("gives every finding a message and a fix", () => {
    for (const f of runAudit(scenario()).findings) {
      expect(f.message.length).toBeGreaterThan(20);
      expect(f.fix?.length).toBeGreaterThan(10);
    }
  });

  it("summarises the input and counts findings consistently", () => {
    const report = runAudit(scenario());
    expect(report.generatedAt).toBe("2026-12-01T12:00:00Z");
    expect(report.summary).toEqual({
      callSites: 24,
      distinctEvents: 16,
      unresolvedCallSites: 4,
      plannedEvents: 9,
      observedEvents: 9,
      findings: {
        error: report.findings.filter((f) => f.severity === "error").length,
        warning: report.findings.filter((f) => f.severity === "warning").length,
        info: report.findings.filter((f) => f.severity === "info").length,
      },
    });
  });

  it("returns the same report whatever the input order", () => {
    const base = scenario();
    const shuffled: AuditInput = {
      ...scenario(),
      calls: shuffle(base.calls),
      plan: shuffle(base.plan!),
      observed: shuffle(base.observed!),
    };
    expect(JSON.stringify(runAudit(shuffled))).toBe(JSON.stringify(runAudit(base)));
  });

  it("sorts by severity, rule, event and location", () => {
    const findings = runAudit(scenario()).findings;
    const order = Object.keys(RULES);
    const rank = { error: 0, warning: 1, info: 2 };
    for (let i = 1; i < findings.length; i++) {
      const [a, b] = [findings[i - 1]!, findings[i]!];
      expect(rank[a.severity] * 100 + order.indexOf(a.rule)).toBeLessThanOrEqual(rank[b.severity] * 100 + order.indexOf(b.rule));
    }
  });

  it("does not modify its input", () => {
    const frozen = deepFreeze(scenario());
    expect(() => runAudit(frozen)).not.toThrow();
  });

  it("works on code alone, and on an empty input", () => {
    expect(runAudit(input()).findings).toEqual([]);
    expect(runAudit(input({ calls: [call("Signed Up")] })).summary).toMatchObject({ callSites: 1, distinctEvents: 1, plannedEvents: 0, observedEvents: 0 });
  });

  it(`caps evidence at ${MAX_EVIDENCE_CALLS} call sites and states the full count`, () => {
    const calls = Array.from({ length: 30 }, (_, i) => call("Logged In", { line: i + 1 }));
    const [f] = findingsOf({ calls, plan: [planned("Signed Up")] }, "unplanned_event");
    expect(f!.evidence.calls).toHaveLength(MAX_EVIDENCE_CALLS);
    expect(f!.message).toContain("30 call sites");
  });

  it.each<[string, unknown, RegExp]>([
    ["a missing calls array", { ...input(), calls: undefined }, /calls: /],
    ["a bad timestamp", { ...input(), generatedAt: "yesterday" }, /generatedAt/],
    ["an unknown name kind", { ...input(), calls: [{ ...call("x"), event: { kind: "guess" } }] }, /calls\[0\]\.event/],
    ["a zero line", { ...input(), calls: [call("x", { line: 0 })] }, /calls\[0\]\.location\.line/],
    ["an unknown transform", { ...input(), config: config({ destinations: { mp: { transforms: [{ type: "lowercase" }] as never } } }) }, /config\.destinations\.mp\.transforms\[0\]/],
    ["an unknown naming style", { ...input(), config: { ...config(), naming: "Shouty" } }, /config\.naming/],
  ])("rejects %s with a readable error", (_, bad, pattern) => {
    expect(() => runAudit(bad as AuditInput)).toThrow(UserError);
    expect(() => runAudit(bad as AuditInput)).toThrow(pattern);
  });
});

function shuffle<T>(items: readonly T[]): T[] {
  // Deterministic reversal plus interleave: enough to change every relative order the rules could depend on.
  const reversed = [...items].reverse();
  return [...reversed.filter((_, i) => i % 2 === 1), ...reversed.filter((_, i) => i % 2 === 0)];
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}
