import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DataEngine } from "../../src/engine/engine.js";
import { Workspace } from "../../src/engine/workspace.js";
import { runTrackingAudit } from "../../src/tracking/index.js";
import { projects } from "./fixtures/surfaces/harness.js";

const OBSERVED = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "observed");

let p: Awaited<ReturnType<typeof projects>>;
beforeAll(async () => {
  p = await projects("eyd-network-");
});
afterAll(async () => {
  await p.cleanup();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("no network during an audit", () => {
  it("reads observed exports without installing or loading any DuckDB extension", async () => {
    const dir = await p.create({
      "tracking.config.yaml": "repos: [{ path: app }]\nobserved: [{ destination: posthog, format: posthog, source: exports/*.jsonl }]\n",
      "app/src/project.ts": 'import posthog from "posthog-js";\nexport const created = () => posthog.capture("project created", { template: "blank" });\n',
      "exports/events.jsonl": await readFile(path.join(OBSERVED, "posthog.jsonl"), "utf8"),
    });
    // Every way the engine hands SQL to DuckDB, and every DuckDB instance (installing the excel extension opens a second one).
    const methods = ["run", "stream", "start", "prepare", "extractStatements"] as const;
    const spies = methods.map((method) => vi.spyOn(DuckDBConnection.prototype, method));
    const instances = vi.spyOn(DuckDBInstance, "create");

    const { report } = await runTrackingAudit({ configFile: path.join(dir, "tracking.config.yaml") });

    expect(report.summary.observedEvents).toBeGreaterThan(0);
    expect(report.summary.callSites).toBe(1);
    const statements = spies.flatMap((spy) => spy.mock.calls.map((args) => String(args[0])));
    // The spies see the engine's statements: its sandbox settings and the read of the export.
    expect(statements).toContain("SET lock_configuration = true");
    expect(statements.some((sql) => sql.includes("events.jsonl"))).toBe(true);
    expect(statements.filter((sql) => /\b(INSTALL|LOAD)\b/i.test(sql))).toEqual([]);
    expect(instances).toHaveBeenCalledTimes(1);
  });

  it("opens an engine without the excel extension when asked, and explains why spreadsheets can't be read", async () => {
    const dir = await p.create({ "sheet.xlsx": "not really a spreadsheet" });
    const run = vi.spyOn(DuckDBConnection.prototype, "run");
    const engine = await DataEngine.create(await Workspace.open(dir), { excel: false });
    try {
      expect(run.mock.calls.map((args) => String(args[0])).filter((sql) => /excel/i.test(sql))).toEqual([]);
      // The extension's table function is absent (duckdb_extensions() itself is off limits: it lists a folder outside the sandbox).
      const excel = await engine.all("SELECT function_name FROM duckdb_functions() WHERE function_name = 'read_xlsx'");
      expect(excel.rows).toEqual([]);
      await expect(engine.withSource("sheet.xlsx", async (relation) => ({ relation }))).rejects.toThrow(
        /Excel files are not read here: this engine runs without DuckDB's excel extension, so it never downloads anything/,
      );
    } finally {
      await engine.close();
    }
  });
});
