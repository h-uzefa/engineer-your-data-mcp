import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_RESULT_CHARS } from "../src/tools/common.js";
import { setup, type Harness } from "./helpers.js";
import { writeMessyFixtures } from "./messy-fixtures.js";

let h: Harness;
beforeAll(async () => {
  h = await setup();
  await writeMessyFixtures(h.dir);
});
afterAll(async () => {
  await h.close();
});

const issuesOf = (report: { issues: { column?: string; issue: string }[] }) =>
  report.issues.map((i) => `${i.column ?? "*"}: ${i.issue}`);

describe("messy CSV files", () => {
  it("reads non-UTF-8 files as Latin-1 and says so", async () => {
    const result = await h.call("describe_data", { source: "latin1.csv" });
    expect(result.preview[0]).toEqual({ name: "José", city: "Málaga" });
    expect(result.warnings.join(" ")).toMatch(/Latin-1/);
  });

  it("splits ragged rows into columns instead of one silent blob", async () => {
    const result = await h.call("describe_data", { source: "ragged.csv" });
    expect(result.columns.map((c: { name: string }) => c.name)).toEqual(["a", "b", "c", "column3"]);
    expect(result.row_count).toBe(4);
    expect(result.warnings.join(" ")).toMatch(/different numbers of fields/);
  });

  it("reports a bad value past the type-detection sample instead of crashing", async () => {
    const report = await h.call("data_quality_report", { source: "late_type.csv" });
    expect(report.row_count).toBe(30001);
    expect(report.warnings.join(" ")).toMatch(/whole file/);
    expect(issuesOf(report)).toContainEqual(expect.stringMatching(/^val: Numbers stored as text/));

    const profile = await h.call("profile_data", { source: "late_type.csv", columns: ["val"] });
    expect(profile.columns[0].type).toBe("VARCHAR");
  });

  it("handles BOM, semicolons and quoted newlines, and flags decimal commas", async () => {
    const rows = await h.call("read_rows", { source: "semicolon_bom.csv" });
    expect(rows.columns.map((c: { name: string }) => c.name)).toEqual(["id", "amount", "note"]);
    expect(rows.rows[1].note).toBe("multi\nline");
    const report = await h.call("data_quality_report", { source: "semicolon_bom.csv" });
    expect(issuesOf(report)).toContainEqual(expect.stringMatching(/^amount: Numbers stored as text with commas/));
  });

  it("scores empty files 0", async () => {
    for (const source of ["empty.csv", "header_only.csv"]) {
      const report = await h.call("data_quality_report", { source });
      expect(report.score).toBe(0);
      expect(issuesOf(report)).toContain("*: Dataset is empty.");
    }
  });
});

describe("messy JSON files", () => {
  it("reads nested and inconsistent records", async () => {
    const nested = await h.call("read_rows", { source: "nested.json" });
    expect(nested.rows[0].user).toEqual({ name: "a", tags: ["x", "y"] });
    const ndjson = await h.call("describe_data", { source: "inconsistent.ndjson" });
    expect(ndjson.columns.map((c: { name: string }) => c.name)).toEqual(["a", "b", "c"]);
  });
});

describe("output limits", () => {
  it("keeps wide results under the response cap and says what was cut", async () => {
    for (const [tool, args] of [
      ["describe_data", { source: "wide.csv" }],
      ["read_rows", { source: "wide.csv", limit: 1000 }],
      ["profile_data", { source: "wide.csv" }],
    ] as const) {
      const result = await h.client.callTool({ name: tool, arguments: args });
      const text = (result.content as { text: string }[])[0]!.text;
      expect(result.isError, `${tool}: ${text.slice(0, 200)}`).toBeFalsy();
      expect(text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
    }
    const rows = await h.call("read_rows", { source: "wide.csv", limit: 1000 });
    expect(rows.truncated).toBe(true);
    expect(rows.note).toMatch(/fit in the response/);
    // Four passes over a 400-column CSV: ~1.3 s locally, but shared CI runners have exceeded the 5 s default.
  }, 30_000);

  it("shortens huge text cells", async () => {
    const rows = await h.call("read_rows", { source: "long_text.csv" });
    expect(rows.rows[0].body.length).toBeLessThan(2100);
    expect(rows.rows[0].body).toMatch(/more characters\]$/);
    expect(rows.rows[1].body).toBe("short");
  });
});

describe("runaway queries", () => {
  it("cancels a query past the time limit and keeps working", async () => {
    const strict = await setup({ queryTimeoutMs: 1500 });
    try {
      const message = await strict.callError("query", {
        sql: "SELECT sum(a.range * b.range) FROM range(300000) a, range(300000) b",
      });
      expect(message).toMatch(/cancelled after the 2 s time limit/);
      const ok = await strict.call("query", { sql: "SELECT 42 AS answer" });
      expect(ok.rows).toEqual([{ answer: 42 }]);
    } finally {
      await strict.close();
    }
  });
});
