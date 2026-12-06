import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setup, type Harness } from "./helpers.js";

let h: Harness;
beforeAll(async () => {
  h = await setup();
});
afterAll(async () => {
  await h.close();
});

describe("tool surface", () => {
  it("exposes the expected tools with annotations", async () => {
    const { tools } = await h.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "audit_tracking",
      "create_chart",
      "data_quality_report",
      "describe_data",
      "fetch_api_data",
      "find_tracking_calls",
      "list_files",
      "list_tables",
      "profile_data",
      "query",
      "read_rows",
      "validate_schema",
      "write_file",
    ]);
    expect(tools.find((t) => t.name === "describe_data")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "write_file")?.annotations?.destructiveHint).toBe(true);
  });
});

describe("sandbox", () => {
  it("rejects tool paths outside the workspace", async () => {
    expect(await h.callError("describe_data", { source: "../secret.csv" })).toMatch(/outside the workspace/);
    expect(await h.callError("write_file", { path: "../out.csv", rows: [{ a: 1 }] })).toMatch(/outside the workspace/);
  });

  it("blocks SQL access outside the workspace", async () => {
    const secret = path.join(path.dirname(h.dir), "secret.csv");
    expect(await h.callError("query", { sql: `SELECT * FROM read_csv('${secret}')` })).toMatch(/Permission Error/);
    expect(await h.callError("query", { sql: "SELECT * FROM '../secret.csv'" })).toMatch(/Permission Error/);
  });

  it("cannot loosen the sandbox from SQL", async () => {
    expect(await h.callError("query", { sql: "SET enable_external_access = true" })).toMatch(/read-only|locked/);
    expect(await h.callError("query", { sql: "SELECT 1; SELECT 2" })).toMatch(/exactly one/);
    expect(await h.callError("query", { sql: "CREATE TABLE t AS SELECT 1" })).toMatch(/read-only/);
  });
});

describe("files", () => {
  it("lists files with formats", async () => {
    const result = await h.call("list_files", { pattern: "*.csv" });
    expect(result.files).toEqual([expect.objectContaining({ path: "sales.csv", format: "csv" })]);
  });

  it("describes a CSV with types, row count and preview", async () => {
    const result = await h.call("describe_data", { source: "sales.csv", preview_rows: 2 });
    expect(result.row_count).toBe(7);
    expect(result.kind).toBe("file");
    expect(result.columns).toContainEqual({ name: "amount", type: "DOUBLE" });
    expect(result.preview).toHaveLength(2);
    expect(result.preview[0].order_id).toBe(1);
  });

  it("pages rows with column selection", async () => {
    const result = await h.call("read_rows", { source: "customers.json", columns: ["name"], limit: 2, offset: 1 });
    expect(result.rows).toEqual([{ name: "Grace" }, { name: "Linus" }]);
    expect(result).toMatchObject({ row_count: 3, returned: 2, truncated: false });
    expect(await h.callError("read_rows", { source: "customers.json", columns: ["nope"] })).toMatch(/Unknown column/);
  });

  it("writes inline rows and round-trips parquet, json and xlsx", async () => {
    await h.call("write_file", { path: "out/events.parquet", rows: [{ user: "a", n: 1 }, { user: "b", n: 2 }] });
    const parquet = await h.call("describe_data", { source: "out/events.parquet" });
    expect(parquet.row_count).toBe(2);

    await h.call("write_file", { path: "out/sales.json", source: "sales.csv" });
    const json = JSON.parse(await readFile(path.join(h.dir, "out/sales.json"), "utf8"));
    expect(json).toHaveLength(7);

    await h.call("write_file", { path: "out/sales.xlsx", source: "sales.csv" });
    const xlsx = await h.call("describe_data", { source: "out/sales.xlsx" });
    expect(xlsx.row_count).toBe(7);
  });

  it("refuses to overwrite unless asked", async () => {
    await h.call("write_file", { path: "once.csv", rows: [{ a: 1 }] });
    expect(await h.callError("write_file", { path: "once.csv", rows: [{ a: 2 }] })).toMatch(/already exists/);
    const replaced = await h.call("write_file", { path: "once.csv", rows: [{ a: 2 }, { a: 3 }], overwrite: true });
    expect(replaced.rows_written).toBe(2);
  });

  it("requires exactly one of source or rows", async () => {
    expect(await h.callError("write_file", { path: "x.csv" })).toMatch(/exactly one/);
  });
});

describe("query", () => {
  it("runs SQL over files with relative paths and caps results", async () => {
    const result = await h.call("query", {
      sql: "SELECT region, sum(amount) AS revenue FROM 'sales.csv' GROUP BY ALL ORDER BY revenue DESC NULLS LAST",
      limit: 2,
    });
    expect(result.rows[0]).toEqual({ region: "South", revenue: 375 });
    expect(result).toMatchObject({ returned: 2, truncated: true });
  });

  it("chains steps through save_as tables", async () => {
    const saved = await h.call("query", {
      sql: "SELECT * FROM 'sales.csv' WHERE status = 'completed' -- trailing comment",
      save_as: "completed",
    });
    expect(saved).toMatchObject({ saved_as: "completed", row_count: 4 });

    const joined = await h.call("query", {
      sql: "SELECT c.product, count(*) AS n FROM completed c GROUP BY ALL ORDER BY n DESC, product",
    });
    expect(joined.rows[0]).toEqual({ product: "Gadget", n: 2 });

    const { tables } = await h.call("list_tables");
    expect(tables).toContainEqual(expect.objectContaining({ name: "completed", row_count: 4 }));

    const described = await h.call("describe_data", { source: "completed" });
    expect(described.kind).toBe("table");
  });

  it("surfaces SQL errors as tool errors", async () => {
    expect(await h.callError("query", { sql: "SELECT nope FROM 'sales.csv'" })).toMatch(/nope/);
  });
});

describe("quality", () => {
  it("profiles columns with stats and top values", async () => {
    const result = await h.call("profile_data", { source: "sales.csv" });
    expect(result.row_count).toBe(7);
    const amount = result.columns.find((c: { name: string }) => c.name === "amount");
    expect(amount.null_pct).toBeCloseTo(28.57, 1);
    const status = result.columns.find((c: { name: string }) => c.name === "status");
    expect(status.top_values[0]).toEqual({ value: "completed", count: 4 });
  });

  it("reports quality issues and a score", async () => {
    const report = await h.call("data_quality_report", { source: "sales.csv", key_columns: ["order_id"] });
    expect(report.duplicate_rows).toBe(1);
    expect(report.key_duplicates).toMatchObject({ groups: 1, rows: 2 });
    const issues = report.issues.map((i: { column?: string; issue: string }) => `${i.column ?? "*"}: ${i.issue}`);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^region: 2 values are text markers/),
        expect.stringMatching(/^region: 1 values have leading\/trailing whitespace/),
        expect.stringMatching(/^amount: 2 null values/),
        expect.stringMatching(/^\*: 1 exact duplicate rows/),
      ]),
    );
    expect(report.score).toBeGreaterThan(0);
    expect(report.score).toBeLessThan(100);
  });

  it("validates a schema contract", async () => {
    const result = await h.call("validate_schema", {
      source: "sales.csv",
      columns: [
        { column: "order_id", type: "integer", unique: true, nullable: false },
        { column: "amount", nullable: false, min: 0, max: 280 },
        { column: "status", allowed_values: ["completed", "pending"] },
        { column: "region", pattern: "^[A-Z][a-z]+$" },
        { column: "customer_id" },
      ],
    });
    expect(result.valid).toBe(false);
    expect(result.missing_columns).toEqual(["customer_id"]);
    const failures = Object.fromEntries(result.failures.map((f: { column: string; rule: string; violations: number }) => [`${f.column}.${f.rule}`, f]));
    expect(failures["order_id.unique"]).toMatchObject({ violations: 1, sample_values: [5] });
    expect(failures["amount.not_null"].violations).toBe(2);
    expect(failures["amount.max:280"]).toMatchObject({ violations: 1, sample_values: [300] });
    expect(failures["status.allowed_values"]).toMatchObject({ violations: 2, sample_values: ["cancelled"] });
    expect(failures["region.pattern"].violations).toBe(3);
    expect(failures["order_id.type:integer"]).toBeUndefined();
  });

  it("passes a satisfied contract", async () => {
    const result = await h.call("validate_schema", {
      source: "customers.json",
      columns: [{ column: "id", type: "integer", unique: true }, { column: "tier", allowed_values: ["gold", "silver"] }],
      allow_extra_columns: false,
    });
    expect(result).toMatchObject({ valid: false, extra_columns: ["name"], failures: [] });
  });
});

describe("charts", () => {
  it("returns an aggregated Vega-Lite spec inline", async () => {
    const result = await h.call("create_chart", { source: "sales.csv", chart_type: "bar", x: "region", y: "amount" });
    expect(result.spec.mark.type).toBe("bar");
    expect(result.spec.encoding.y.field).toBe("sum_amount");
    expect(result.points).toBe(4);
  });

  it("writes an HTML chart file", async () => {
    const result = await h.call("create_chart", {
      source: "sales.csv",
      chart_type: "line",
      x: "order_date",
      aggregation: "count",
      output_path: "charts/orders.html",
      title: "Orders <by day>",
    });
    expect(result.output_path).toBe("charts/orders.html");
    const html = await readFile(path.join(h.dir, "charts/orders.html"), "utf8");
    expect(html).toContain("vegaEmbed");
    expect(html).toContain("Orders &lt;by day&gt;");
    expect(result.spec.encoding.x.type).toBe("temporal");
  });
});
