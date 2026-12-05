import type { AuditInput } from "../../../../src/tracking/rules/index.js";
import { call, config, dynamic, GENERATED_AT, observed, planned, ref, template } from "./factory.js";

/**
 * A synthetic product with two repos, a plan and two destinations, built so
 * every rule fires at least once next to calls that are fine:
 *  - web: Title Case events through `analytics.track` and a `trackEvent` wrapper;
 *  - api: snake_case events through `telemetry.track`;
 *  - mixpanel stores events as sent; amplitude renames one event, drops
 *    `plan`, and drops values equal to the user id;
 *  - the opt-in inconsistent_properties rule is turned on.
 */
export function scenario(): AuditInput {
  const web = (line: number, file = "src/pages/signup.tsx") => ({ repo: "web", file, line, column: 7 });
  const api = (line: number, file = "src/services/workspace.ts") => ({ repo: "api", file, line, column: 9, callee: "telemetry.track" });

  const calls = [
    // Signed Up: one good call, one value outside the enum, one missing the required property.
    call("Signed Up", { ...web(12), props: { method: "email", plan: "free" } }),
    call("Signed Up", { ...web(48), props: { method: "sso" } }),
    call("Signed Up", { ...web(30, "src/pages/invite/accept.tsx"), props: { plan: "team" } }),
    // A spread of unknown props: never reported as missing.
    call("Signed Up", { ...web(9, "src/hooks/useOAuth.ts"), props: { method: "google" }, open: true }),
    call("Project Created", { ...web(22, "src/features/projects/create.ts"), props: { project_id: { kind: "unknown" }, projectName: { kind: "unknown" } } }),
    call("Invite Sent", { ...web(40, "src/features/team/invite.ts"), props: { role: "admin", count: "3" } }),
    call("Checkout Started", { ...web(15, "src/features/billing/checkout.ts"), props: { plan: { kind: "unknown" }, seats: { kind: "unknown" } } }),
    call("Legacy Export Clicked", { ...web(77, "src/features/export/menu.tsx") }),
    call("Signup Completed", { ...web(60) }),
    call("Sign Up Completed", { ...web(18, "src/pages/onboarding.tsx") }),
    call("settings_saved", { ...web(33, "src/features/settings/form.tsx") }),
    call(template("`${area} Opened`", "* Opened"), { ...web(8, "src/layout/router.ts"), props: { source: "nav" } }),
    call(dynamic("eventName"), { ...web(14, "src/lib/track.ts"), callee: "trackEvent" }),
    call(dynamic("eventName"), { ...web(21, "src/lib/track.ts"), callee: "trackEvent" }),
    call(ref("EVENTS.TOUR_DONE"), { ...web(5, "src/features/tour/tour.ts") }),
    call(ref("EVENTS.SEARCH", "Search Performed"), { ...web(11, "src/features/search/bar.tsx"), props: { query: { kind: "string" }, results: 4 } }),
    call("Search Performed", { ...web(31, "src/features/search/page.tsx"), props: { query: { kind: "string" }, results: 9 } }),
    call("Search Performed", { ...web(44, "src/features/search/page.tsx"), props: { query: { kind: "string" } } }),
    call("Debug Event", { ...web(3, "src/lib/track.test.ts"), isTest: true }),

    call("workspace_created", { ...api(20), props: { workspace_id: { kind: "string" } } }),
    call("workspace_deleted", { ...api(64) }),
    call("api_key_created", { ...api(12, "src/services/keys.ts") }),
    call("webhook_failed", { ...api(88, "src/jobs/webhooks.ts") }),
    call("export_finished", { ...api(41, "src/jobs/export.ts") }),
    call("Billing Updated", { ...api(17, "src/services/billing.ts") }),
  ];

  const plan = [
    planned("Signed Up", {
      method: { type: "string", required: true, enum: ["email", "google", "github"] },
      plan: "string",
    }),
    planned("Project Created", { project_id: "string!", template: "string" }),
    planned("Invite Sent", { role: "string!", count: "number" }),
    planned("Checkout Started", { plan: "string!", seats: "number!" }, { destinations: ["mixpanel"] }),
    planned("Dashboard Opened", { source: "string" }, { destinations: ["mixpanel"] }),
    planned("Editor Opened", { source: "string" }, { destinations: ["mixpanel"] }),
    planned("Report Downloaded", { format: "string!" }, { destinations: ["mixpanel"] }),
    planned("Legacy Export Clicked", {}, { status: "deprecated" }),
    planned("workspace_created", { workspace_id: "string!" }, { destinations: ["mixpanel"] }),
  ];

  const data = [
    observed("Signed Up", "mixpanel", 1200, {
      method: { types: { string: 1200 } },
      plan: { types: { string: 1040, number: 40 }, missingRate: 0.1 },
    }),
    observed("Project Created", "mixpanel", 500, { project_id: { types: { string: 400 }, missingRate: 0.2 } }),
    observed("Invite Sent", "mixpanel", 80, { role: { types: { string: 80 } }, count: { types: { number: 80 } } }),
    observed("Dashboard Opened", "mixpanel", 3000, { source: { types: { string: 3000 } } }),
    observed("Editor Opened", "mixpanel", 2500, { source: { types: { string: 2500 } } }),
    observed("workspace_created", "mixpanel", 90, { workspace_id: { types: { string: 90 } } }),
    observed("$mp_web_page_view", "mixpanel", 50000),
    observed("Old Onboarding Step", "mixpanel", 30),
    // amplitude: "Signed Up" arrives renamed; `plan` is dropped; ids equal to the user id are dropped.
    observed("sign_up", "amplitude", 1150, { method: { types: { string: 1150 } } }),
    observed("Project Created", "amplitude", 480, { project_id: { types: { string: 330 }, missingRate: 0.3 } }),
    observed("Invite Sent", "amplitude", 75, { role: { types: { string: 75 } }, count: { types: { number: 75 } } }),
  ];

  return {
    calls,
    plan,
    observed: data,
    config: config({
      rules: { inconsistent_properties: "info" },
      destinations: {
        mixpanel: { transforms: [] },
        amplitude: {
          transforms: [
            { type: "rename_events", map: { "Signed Up": "sign_up" } },
            { type: "drop_properties", names: ["plan"] },
            { type: "drop_properties_equal_to", field: "user_id" },
          ],
        },
      },
    }),
    generatedAt: GENERATED_AT,
  };
}
