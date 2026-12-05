import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UserError } from "../../src/engine/workspace.js";
import { PLAN_FORMATS, detectPlanFormat, loadPlan, parsePlan, type PlanFormat } from "../../src/tracking/plan/index.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/plan/", import.meta.url));
const fixture = (name: string) => path.join(FIXTURES, name);
const read = (name: string) => readFile(fixture(name), "utf8");

const FIXTURE_FORMATS: [string, PlanFormat][] = [
  ["plan.yaml", "yaml"],
  ["avo-export.json", "avo"],
  ["segment-rules.json", "segment-protocols"],
  ["segment-config-plan.json", "segment-protocols"],
  ["amplitude-events.csv", "amplitude"],
  ["mixpanel-lexicon.csv", "mixpanel-lexicon"],
  ["mixpanel-schemas.json", "mixpanel-lexicon"],
];

/** The message of the error `fn` throws; fails the test if it doesn't throw. */
function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UserError);
    return (err as Error).message;
  }
  throw new Error("expected an error");
}

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "eyd-plan-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("YAML plan-as-code", () => {
  it("loads every field and applies defaults", async () => {
    const plan = await loadPlan(fixture("plan.yaml"));
    expect(plan).toEqual([
      {
        name: "Signup Completed",
        description: "A user finished the signup form and verified their email.",
        owner: "growth",
        status: "active",
        destinations: ["segment", "mixpanel"],
        source: "yaml",
        properties: [
          { name: "plan", type: "string", required: true, enum: ["free", "pro", "enterprise"], description: "Plan chosen at signup." },
          { name: "referrer", type: "string", required: false, description: "Where the user came from, if known." },
          { name: "invited", type: "boolean", required: true },
        ],
      },
      {
        name: "Workflow Created",
        description: "A workflow was saved for the first time.",
        owner: "editor-team",
        status: "active",
        destinations: [],
        source: "yaml",
        properties: [
          { name: "workflow_id", type: "string", required: true },
          { name: "node_count", type: "number", required: true },
          { name: "node_types", type: "array", required: false, description: "Node types used, in canvas order." },
          { name: "template", type: "object", required: false },
        ],
      },
      {
        name: "Workflow Shared",
        description: 'Replaced by "Workflow Shared With User".',
        owner: "editor-team",
        status: "deprecated",
        destinations: ["segment"],
        source: "yaml",
        properties: [
          { name: "workflow_id", type: "string", required: true },
          { name: "share_level", type: "number", required: false, enum: [1, 2, 3] },
        ],
      },
    ]);
  });

  it("keeps the documented example valid and in sync with the fixture", async () => {
    const docs = await readFile(fileURLToPath(new URL("../../docs/tracking-plan.md", import.meta.url)), "utf8");
    const example = /```yaml\n([\s\S]*?)```/.exec(docs)?.[1];
    expect(example).toBeDefined();
    expect(parsePlan(example!, { file: "tracking-plan.yaml" })).toEqual(await loadPlan(fixture("plan.yaml")));
  });

  const yamlError = (text: string) => errorOf(() => parsePlan(text, { format: "yaml", file: "plan.yaml" }));

  it("rejects unknown keys with the line, event, property and allowed keys", () => {
    const message = yamlError(`events:
  - name: Signup Completed
    properties:
      - name: plan
        requried: true
`);
    expect(message).toContain(
      'plan.yaml:5: event "Signup Completed", property "plan": unknown key "requried" (allowed: name, type, required, enum, description)',
    );
  });

  it("names the field and the bad value for invalid types", () => {
    const message = yamlError(`events:
  - name: Workflow Created
    properties:
      - name: node_count
        type: integer
`);
    expect(message).toContain(
      'plan.yaml:5: event "Workflow Created", property "node_count": type: must be one of "string", "number", "boolean", "object", "array" (got "integer")',
    );
  });

  it("reports every problem in one error", () => {
    const message = yamlError(`events:
  - name: Checkout Started
    status: retired
    ownr: payments
  - description: an event without a name
    destinations: segment
`);
    expect(message.split("\n")).toEqual([
      "plan.yaml is not a valid YAML tracking plan:",
      '  plan.yaml:3: event "Checkout Started": status: must be one of "active", "deprecated" (got "retired")',
      '  plan.yaml:4: event "Checkout Started": unknown key "ownr" (allowed: name, description, owner, status, destinations, properties)',
      "  plan.yaml:5: events[1].name: missing (expected string)",
      "  plan.yaml:6: events[1].destinations: expected array, got string",
    ]);
  });

  it("rejects duplicate event and property names", () => {
    const message = yamlError(`events:
  - name: Signup Completed
    properties:
      - name: plan
      - name: plan
  - name: Signup Completed
`);
    expect(message).toContain('plan.yaml:5: event "Signup Completed", property "plan": name: duplicate property name "plan"');
    expect(message).toContain('plan.yaml:6: event "Signup Completed": name: duplicate event name "Signup Completed"');
  });

  it("checks enum values against the property type", () => {
    const message = yamlError(`events:
  - name: Workflow Shared
    properties:
      - name: share_level
        type: number
        enum: [1, "two"]
      - name: tags
        type: array
        enum: [a]
`);
    expect(message).toContain('plan.yaml:6: event "Workflow Shared", property "share_level": enum[1]: "two" is not a number');
    expect(message).toContain('plan.yaml:9: event "Workflow Shared", property "tags": enum: enum is only allowed on string, number or boolean properties');
  });

  it("rejects empty names and empty values", () => {
    const message = yamlError(`events:
  - name: "  "
    description:
`);
    expect(message).toContain('plan.yaml:2: events[0].name: must not be empty');
    expect(message).toContain("plan.yaml:3: events[0].description: expected string, got null");
  });

  it("reports YAML syntax errors with their line", () => {
    const message = yamlError(`events:
  - name: Signup Completed
    name: Signup Done
`);
    expect(message).toContain("plan.yaml:3: Map keys must be unique");
  });

  it("explains empty files and missing events", () => {
    expect(yamlError("# nothing yet\n")).toContain("the file is empty; expected a top-level `events:` list");
    const message = yamlError("event:\n  - name: A\n");
    expect(message).toContain('plan.yaml:1: unknown key "event" (allowed: events)');
    expect(message).toContain("plan.yaml:1: events: missing (expected array)");
  });

  it("reports alias bombs as a plan error", () => {
    const lines = ["a0: &a0 [x, x, x, x, x, x, x, x, x, x]"];
    for (let i = 1; i < 8; i++) lines.push(`a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(", ")}]`);
    expect(yamlError([...lines, "events: []"].join("\n"))).toMatch(/plan\.yaml is not a valid YAML tracking plan:\n.*alias/i);
  });

  it("accepts an empty plan", () => {
    expect(parsePlan("events: []\n", { format: "yaml" })).toEqual([]);
  });

  it("accepts the same structure written as JSON", () => {
    const text = JSON.stringify({ events: [{ name: "Signup Completed", properties: [{ name: "plan", type: "string" }] }] });
    expect(detectPlanFormat(text, "plan.json")).toBe("yaml");
    expect(parsePlan(text, { file: "plan.json" })).toEqual([
      {
        name: "Signup Completed",
        status: "active",
        destinations: [],
        source: "yaml",
        properties: [{ name: "plan", type: "string", required: false }],
      },
    ]);
  });

  it("caps long error lists", () => {
    const events = Array.from({ length: 25 }, (_, i) => `  - name: E${i}\n    typo: 1\n`).join("");
    const message = yamlError(`events:\n${events}`);
    expect(message.split("\n")).toHaveLength(22);
    expect(message).toMatch(/\.\.\.and 5 more$/);
  });
});

describe("Avo export", () => {
  it("maps events, properties and destinations, and merges variants", async () => {
    const plan = await loadPlan(fixture("avo-export.json"));
    expect(plan).toEqual([
      {
        name: "workflow_created",
        description: "A workflow was saved for the first time",
        status: "active",
        destinations: ["segment", "mixpanel"],
        source: "avo",
        properties: [
          { name: "workflow_id", type: "string", required: true, description: "Identifier of the workflow" },
          { name: "node_count", type: "number", required: true, description: "Number of nodes on the canvas" },
          { name: "node_types", type: "array", required: false, description: "Node types used, in canvas order" },
          {
            name: "template_name",
            type: "string",
            required: false,
            enum: ["blank", "starter"],
            description: "Template the workflow started from",
          },
          // A system property: required in Avo, but sent globally rather than at the call site.
          { name: "app_version", type: "string", required: false, description: "Version of the application sending the event" },
        ],
      },
      {
        name: "checkout_started",
        description: "The user opened checkout",
        status: "active",
        destinations: ["segment", "mixpanel"],
        source: "avo",
        properties: [
          { name: "checkout_id", type: "string", required: true, description: "Identifier of the checkout" },
          {
            name: "payment_method",
            type: "string",
            required: true,
            enum: ["card", "paypal", "apple_pay"],
            description: "Payment method preselected",
          },
          { name: "coupon_code", type: "string", required: false },
          { name: "trial_days", type: "number", required: false, description: "Days left in the trial" },
        ],
      },
      { name: "screen_viewed", status: "active", destinations: [], source: "avo", properties: [] },
    ]);
  });

  it("points at the right payload format for Snowplow exports", () => {
    const text = JSON.stringify({ eventSchemas: [], contextSchemas: [] });
    expect(errorOf(() => parsePlan(text, { file: "avo.json" }))).toMatch(/Avo's Snowplow\/NDJSON export.*payloadFormat=jsonSchema/);
    expect(errorOf(() => parsePlan(text, { file: "avo.json", format: "avo" }))).toMatch(/payloadFormat=jsonSchema/);
  });

  it("points at the right payload format for NDJSON exports", () => {
    const line = (name: string) =>
      JSON.stringify({ schema: `iglu:app.avo/${name}/jsonschema/1-0-0`, data: { self: { vendor: "app.avo", name } } });
    const text = `${line("page_viewed")}\n${line("signup_completed")}\n`;
    for (const file of ["avo.json", "avo.ndjson"]) {
      expect(errorOf(() => parsePlan(text, { file }))).toMatch(/Avo's Snowplow\/NDJSON export.*payloadFormat=jsonSchema/);
    }
    expect(errorOf(() => parsePlan(text, { file: "avo.ndjson", format: "avo" }))).toMatch(/payloadFormat=jsonSchema/);
  });

  it("resolves destination ids that look like built-in object keys", () => {
    const text = JSON.stringify({
      events: [{ name: "e", sources: [{ destinations: [{ id: "constructor" }, { id: "toString" }] }] }],
      destinations: {},
    });
    expect(parsePlan(text, { format: "avo" })[0]!.destinations).toEqual(["constructor", "tostring"]);
  });

  it("reports shape errors with the line and path", () => {
    const text = JSON.stringify({ events: [{ name: 3 }] }, null, 2);
    expect(errorOf(() => parsePlan(text, { file: "avo.json", format: "avo" }))).toContain(
      "avo.json:4: events[0].name: expected string, got number",
    );
    expect(errorOf(() => parsePlan('{"foo": 1}', { file: "avo.json", format: "avo" }))).toContain(
      "avo.json:1: events: missing (expected array)",
    );
  });
});

describe("Segment Protocols", () => {
  const expected = [
    {
      name: "Order Completed",
      description: "A customer completed an order",
      status: "active",
      destinations: [],
      source: "segment-protocols",
      properties: [
        { name: "order_id", type: "string", required: true, description: "Order identifier" },
        { name: "revenue", type: "number", required: true, description: "Order total in USD" },
        { name: "currency", type: "string", required: true, enum: ["USD", "EUR", "GBP"], description: "ISO 4217 code" },
        { name: "products", type: "array", required: false, description: "Line items" },
        { name: "coupon", type: "string", required: false, description: "Coupon code, if any" },
      ],
    },
    {
      name: "Product Viewed",
      status: "active",
      destinations: [],
      source: "segment-protocols",
      properties: [
        // A real union (string or integer) is left unchecked rather than guessed.
        { name: "product_id", required: true, description: "Catalog id" },
        { name: "price", type: "number", required: false, description: "Unit price" },
        { name: "in_stock", type: "boolean", required: false },
        { name: "source", required: false, enum: ["search", "category", "recommendation"], description: "Where the view started" },
      ],
    },
    {
      name: "Coupon Applied",
      description: "Superseded by Order Completed.coupon",
      status: "deprecated",
      destinations: [],
      source: "segment-protocols",
      properties: [{ name: "coupon", type: "string", required: true }],
    },
  ];

  it("reads TRACK rules from the Public API response, newest version first", async () => {
    expect(await loadPlan(fixture("segment-rules.json"))).toEqual(expected);
  });

  it("accepts the rules saved as a list or under `rules`", async () => {
    const { data } = JSON.parse(await read("segment-rules.json")) as { data: { rules: unknown[] } };
    expect(parsePlan(JSON.stringify({ rules: data.rules }))).toEqual(expected);
    expect(parsePlan(JSON.stringify(data.rules))).toEqual(expected);
  });

  it("reads Config API / Typewriter plans", async () => {
    expect(await loadPlan(fixture("segment-config-plan.json"))).toEqual([
      {
        name: "Signup Completed",
        description: "A user finished signup",
        status: "active",
        destinations: [],
        source: "segment-protocols",
        properties: [
          { name: "plan", type: "string", required: true, enum: ["free", "pro"], description: "Plan chosen" },
          { name: "seats", type: "number", required: false, description: "Seats bought" },
        ],
      },
    ]);
  });

  it("prefers a live version over a newer deprecated one, and ignores zero timestamps", () => {
    const rule = (version: number, deprecatedAt: string | null, prop: string) => ({
      type: "TRACK",
      key: "Report Exported",
      version,
      deprecatedAt,
      jsonSchema: { properties: { properties: { properties: { [prop]: { type: "string" } } } } },
    });
    const plan = parsePlan(JSON.stringify({ rules: [rule(1, "0001-01-01T00:00:00Z", "v1"), rule(2, "2025-03-01T00:00:00Z", "v2")] }));
    expect(plan).toEqual([
      {
        name: "Report Exported",
        status: "active",
        destinations: [],
        source: "segment-protocols",
        properties: [{ name: "v1", type: "string", required: false }],
      },
    ]);
  });

  it("keeps properties that are required but not described", () => {
    const rules = [
      {
        type: "TRACK",
        key: "Order Refunded",
        version: 1,
        jsonSchema: { properties: { properties: { properties: { reason: { type: "string" } }, required: ["order_id", "reason"] } } },
      },
    ];
    expect(parsePlan(JSON.stringify({ rules }))[0]!.properties).toEqual([
      { name: "reason", type: "string", required: true },
      { name: "order_id", required: true },
    ]);
  });

  it("rejects TRACK rules without an event name", () => {
    const text = JSON.stringify({ data: { rules: [{ type: "TRACK", version: 1, jsonSchema: {} }] } }, null, 2);
    expect(errorOf(() => parsePlan(text, { file: "rules.json" }))).toContain(
      "rules.json:4: rules[0]: a TRACK rule has no event name (`key`)",
    );
  });

  it("explains the expected shapes when given something else", () => {
    expect(errorOf(() => parsePlan('{"trackingPlan": {}}', { file: "plan.json", format: "segment-protocols" }))).toMatch(
      /expected the Public API rules response/,
    );
  });
});

describe("Amplitude Data CSV", () => {
  it("reads events, their properties and property groups", async () => {
    // Left out: the `Remove` event, and the `Ignore` rows (unexpected in the data, so not planned):
    // the event debug_button_clicked and Signup Completed's utm_campaign.
    expect(await loadPlan(fixture("amplitude-events.csv"))).toEqual([
      {
        name: "Signup Completed",
        description: "A user finished the signup form",
        owner: "growth@example.com",
        status: "active",
        destinations: [],
        source: "amplitude",
        properties: [
          { name: "plan", required: true, enum: ["free", "pro", "enterprise"], description: "Plan chosen at signup" },
          { name: "referrer", type: "string", required: false, description: "Where the user came from" },
          { name: "invited", type: "boolean", required: true },
        ],
      },
      {
        name: "Workflow Created",
        description: "A workflow was saved for the first time",
        owner: "Editor Team",
        status: "active",
        destinations: [],
        source: "amplitude",
        properties: [
          { name: "node_count", type: "number", required: true },
          { name: "node_types", type: "array", required: false, description: "Node types, in canvas order" },
          // The event's own definition wins over the property group's.
          { name: "workflow_id", type: "string", required: false, description: "Defined on the event itself" },
          { name: "project_id", type: "string", required: false },
        ],
      },
      {
        name: "Workflow Shared",
        owner: "Editor Team",
        status: "deprecated",
        destinations: [],
        source: "amplitude",
        properties: [
          { name: "share_level", required: true, enum: ["editor"] },
          { name: "metadata", required: false },
        ],
      },
    ]);
  });

  it("matches headers regardless of case and reads rows that repeat the event name", () => {
    const csv = [
      "Object type,Object name,Event property name,Property value type,Property required",
      "Event,Page Viewed,path,string,TRUE",
      "Event,Page Viewed,title,string,",
    ].join("\n");
    expect(parsePlan(csv, { file: "events.csv" })).toEqual([
      {
        name: "Page Viewed",
        status: "active",
        destinations: [],
        source: "amplitude",
        properties: [
          { name: "path", type: "string", required: true },
          { name: "title", type: "string", required: false },
        ],
      },
    ]);
  });

  it("gives enum values the property's type", () => {
    const csv = [
      "Object Type,Object Name,Event Property Name,Property Value Type,Enum Values",
      'Event,Level Up,level,number,"1, 2, 3"',
      ",,beta,boolean,\"TRUE, false\"",
      ",,size,number,\"1, large\"",
    ].join("\n");
    expect(parsePlan(csv, { file: "events.csv" })[0]!.properties).toEqual([
      { name: "level", type: "number", required: false, enum: [1, 2, 3] },
      { name: "beta", type: "boolean", required: false, enum: [true, false] },
      // Values that don't fit the type can't be checked against it, so the enum is dropped.
      { name: "size", type: "number", required: false },
    ]);
  });

  it("reports missing columns, orphan property rows and broken quoting", () => {
    expect(errorOf(() => parsePlan("Object Name,Notes\nSignup,x\n", { file: "events.csv", format: "amplitude" }))).toContain(
      'events.csv:1: missing columns "Object Type", "Event Property Name" (found: Object Name, Notes)',
    );
    const orphan = "Object Type,Object Name,Event Property Name\n,,plan\n";
    expect(errorOf(() => parsePlan(orphan, { file: "events.csv" }))).toContain(
      'events.csv:2: property "plan" comes before any event or property group row',
    );
    const unclosed = 'Object Type,Object Name,Event Property Name\nEvent,"Signup,\n';
    expect(errorOf(() => parsePlan(unclosed, { file: "events.csv" }))).toContain("events.csv:2: a quoted field is never closed");
  });
});

describe("Mixpanel Lexicon", () => {
  it("reads the Lexicon CSV export", async () => {
    expect(await loadPlan(fixture("mixpanel-lexicon.csv"))).toEqual([
      {
        name: "Signup Completed",
        description: "A user finished signup, including email verification",
        status: "active",
        destinations: [],
        source: "mixpanel-lexicon",
        properties: [
          { name: "plan", type: "string", required: true, description: "Plan chosen at signup" },
          { name: "invited", type: "boolean", required: false, description: "Whether the user came from an invite" },
          // utm_source is dropped at ingestion, so it is not part of the plan.
          { name: "seats", type: "number", required: false, description: "Seats bought, multi-line\ndescription from the UI" },
        ],
      },
      {
        name: "Report Exported",
        description: "Old export flow",
        status: "deprecated",
        destinations: [],
        source: "mixpanel-lexicon",
        properties: [
          { name: "format", type: "string", required: true, description: "csv or xlsx" },
          { name: "columns", type: "array", required: false, description: "Columns included" },
          { name: "filters", type: "object", required: false, description: 'Filters as {"field": value}' },
          { name: "exported_at", type: "string", required: false },
          { name: "source", required: false },
        ],
      },
    ]);
  });

  const schemasExpected = [
    {
      name: "Item Purchased",
      description: "A customer bought an item",
      owner: "owner@example.com, Commerce Team",
      status: "active",
      destinations: [],
      source: "mixpanel-lexicon",
      properties: [
        { name: "item_id", type: "number", required: true, description: "Catalog id of the item" },
        { name: "price", type: "number", required: true, description: "Price paid" },
        { name: "channel", type: "string", required: false, enum: ["web", "ios", "android"] },
        { name: "purchased_at", type: "string", required: false, description: "When the order was placed" },
      ],
    },
    {
      name: "Wishlist Shared",
      status: "deprecated",
      destinations: [],
      source: "mixpanel-lexicon",
      properties: [{ name: "item_count", type: "number", required: false }],
    },
  ];

  it("reads the Lexicon Schemas API response", async () => {
    expect(await loadPlan(fixture("mixpanel-schemas.json"))).toEqual(schemasExpected);
  });

  it("accepts an upload body or a bare list of schemas", async () => {
    const { results } = JSON.parse(await read("mixpanel-schemas.json")) as { results: unknown[] };
    expect(parsePlan(JSON.stringify({ entries: results, truncate: false }))).toEqual(schemasExpected);
    expect(parsePlan(JSON.stringify(results))).toEqual(schemasExpected);
  });

  it("does not bring back a dropped property through `required`", () => {
    const entry = {
      entityType: "event",
      name: "Item Purchased",
      schemaJson: {
        required: ["sku"],
        properties: { sku: { type: "string", metadata: { "com.mixpanel": { dropped: true } } } },
      },
    };
    expect(parsePlan(JSON.stringify({ results: [entry] }))[0]!.properties).toEqual([]);
  });

  it("reports schema entries that don't match the API shape", () => {
    const text = JSON.stringify({ results: [{ entityType: "event", name: "Item Purchased" }] }, null, 2);
    expect(errorOf(() => parsePlan(text, { file: "schemas.json" }))).toContain(
      // A missing key points at the object that should hold it.
      'schemas.json:3: event "Item Purchased": schemaJson: missing (expected object)',
    );
  });
});

describe("format detection", () => {
  it.each(FIXTURE_FORMATS)("detects %s as %s from content and extension", async (name, format) => {
    const text = await read(name);
    expect(detectPlanFormat(text, name)).toBe(format);
    expect(detectPlanFormat(text)).toBe(format);
    const plan = await loadPlan(fixture(name));
    expect(plan.length).toBeGreaterThan(0);
    expect(plan.every((e) => e.source === format)).toBe(true);
  });

  it("detects from content when the extension says nothing", async () => {
    for (const [name] of FIXTURE_FORMATS) {
      const copy = path.join(tmp, `${name}.txt`);
      await writeFile(copy, await read(name));
      expect(await loadPlan(copy)).toEqual(await loadPlan(fixture(name)));
    }
  });

  it("handles a BOM and Windows line endings", async () => {
    for (const name of ["amplitude-events.csv", "mixpanel-lexicon.csv", "plan.yaml", "avo-export.json"]) {
      const copy = path.join(tmp, `crlf-${name}`);
      await writeFile(copy, "\uFEFF" + (await read(name)).replaceAll("\n", "\r\n"));
      expect(await loadPlan(copy)).toEqual(await loadPlan(fixture(name)));
    }
  });

  it("lists the supported formats when nothing matches", () => {
    const message = errorOf(() => detectPlanFormat("name,owner\nSignup,growth\n", "plan.csv"));
    expect(message).toContain("Could not detect the tracking plan format of plan.csv.");
    expect(message).toContain("CSV header: name, owner");
    for (const format of PLAN_FORMATS) expect(message).toContain(`  ${format} `);
    expect(errorOf(() => parsePlan("just some notes", { file: "notes.txt" }))).toContain("Supported formats:");
  });

  it("reports invalid JSON in a .json file", () => {
    expect(errorOf(() => parsePlan('{"events": [', { file: "plan.json" }))).toMatch(/^plan\.json is not valid JSON/);
  });

  it("explains when an explicit format doesn't match the file", async () => {
    await expect(loadPlan(fixture("amplitude-events.csv"), "avo")).rejects.toThrow(
      /is not a valid Avo tracking plan export \(JSON Schema\):\n.*not valid JSON/,
    );
    await expect(loadPlan(fixture("mixpanel-lexicon.csv"), "amplitude")).rejects.toThrow(/missing columns "Object Type", "Object Name"/);
  });

  it("rejects unknown format names", async () => {
    await expect(loadPlan(fixture("plan.yaml"), "csv" as PlanFormat)).rejects.toThrow(
      'Unknown tracking plan format "csv". Supported: yaml, avo, segment-protocols, amplitude, mixpanel-lexicon',
    );
  });
});

describe("reading plan files", () => {
  it("reports missing files, directories and empty paths", async () => {
    await expect(loadPlan(path.join(tmp, "missing.yaml"))).rejects.toThrow(/^Tracking plan not found: .*missing\.yaml$/);
    const dir = path.join(tmp, "plans");
    await mkdir(dir);
    await expect(loadPlan(dir)).rejects.toThrow(/is a directory/);
    await expect(loadPlan(" ")).rejects.toThrow(/non-empty path/);
  });

  it.skipIf(process.platform === "win32")("refuses named pipes and devices instead of waiting on them", async () => {
    const fifo = path.join(tmp, "plan.fifo");
    execFileSync("mkfifo", [fifo]);
    await expect(loadPlan(fifo)).rejects.toThrow(/not a regular file/);
    await expect(loadPlan("/dev/zero")).rejects.toThrow(/not a regular file/);
  });

  it("asks for UTF-8 instead of misreading other encodings", async () => {
    const utf16 = path.join(tmp, "utf16.csv");
    await writeFile(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Object Type,Object Name\n", "utf16le")]));
    await expect(loadPlan(utf16)).rejects.toThrow(/UTF-16 encoded; save it as UTF-8/);

    // Without a byte-order mark, UTF-16 text is valid UTF-8 full of NUL bytes.
    const noBom = path.join(tmp, "utf16-no-bom.csv");
    await writeFile(noBom, Buffer.from("Object Type,Object Name,Event Property Name\nEvent,Signup,\n", "utf16le"));
    await expect(loadPlan(noBom)).rejects.toThrow(/NUL bytes.*save it as UTF-8/);

    const latin1 = path.join(tmp, "latin1.csv");
    await writeFile(latin1, Buffer.from("Object Type,Object Name,Event Property Name\nEvent,Café Opened,\n", "latin1"));
    await expect(loadPlan(latin1)).rejects.toThrow(/not valid UTF-8/);
  });
});
