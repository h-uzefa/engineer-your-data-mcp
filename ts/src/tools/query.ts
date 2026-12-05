import { z } from "zod";
import { ident } from "../engine/engine.js";
import { limitArg, registerTool, saveAsArg, type ToolRegistrar } from "./common.js";

export const registerQueryTools: ToolRegistrar = (server, engine) => {
  registerTool(
    server,
    "query",
    {
      title: "Run a SQL query",
      description: [
        "Run one read-only DuckDB SQL statement (SELECT, WITH, DESCRIBE, SUMMARIZE, PIVOT) over workspace files and session tables.",
        `File paths are relative to the workspace root (${engine.workspace.root}); nothing outside it is readable.`,
        "Examples: SELECT * FROM 'sales.csv' · read_csv('data.txt', delim='|') · read_xlsx('book.xlsx', sheet='Q2') · read_parquet('events/*.parquet') · read_json_auto('api.json').",
        "Filtering, joins, group-bys, pivots, window functions and cleaning (trim, lower, coalesce, regexp_replace) all belong here.",
        "Results are capped by `limit`; pass save_as to keep the full result as a table for later steps instead of copying rows around.",
      ].join(" "),
      inputSchema: z.object({
        sql: z.string().min(1).describe("A single DuckDB SQL statement."),
        limit: limitArg(50),
        save_as: saveAsArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ sql, limit, save_as }) => {
      const statement = sql.trim().replace(/[\s;]+$/, "");
      await engine.assertReadOnlyQuery(statement);
      if (save_as) {
        await engine.saveAs(save_as, statement);
        return { saved_as: save_as, ...(await engine.page(`SELECT * FROM ${ident(save_as)}`, [], limit)) };
      }
      const result = await engine.head(statement, limit);
      return { columns: result.columns, rows: result.rows, returned: result.rows.length, truncated: result.more };
    },
  );

  registerTool(
    server,
    "list_tables",
    {
      title: "List session tables",
      description: "List the session tables created with save_as, with their row and column counts. Tables live in memory until the server stops.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => ({ tables: await engine.listTables() }),
  );
};
