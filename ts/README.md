# engineer-your-data

An MCP server that gives AI assistants (Claude, Cursor, VS Code, and others) a **sandboxed local DuckDB engine** for data work: profiling, data quality checks, schema contracts, SQL transformation, charts, and loading data from APIs.

Your data stays on your machine. The assistant works on files **by reference**: it passes a file path or table name, the engine does the heavy lifting, and only capped results come back into the conversation. It reads CSV, TSV, JSON/NDJSON, Parquet and Excel, including files far larger than a chat upload allows.

## Quick start

Requires Node.js 22+.

**Claude Code**

```bash
claude mcp add engineer-your-data -- npx -y engineer-your-data --workspace /path/to/data
```

**Claude Desktop / Cursor / any MCP client** (`claude_desktop_config.json`, `.cursor/mcp.json`, …)

```json
{
  "mcpServers": {
    "engineer-your-data": {
      "command": "npx",
      "args": ["-y", "engineer-your-data", "--workspace", "/path/to/data"]
    }
  }
}
```

The workspace is the only directory the server can read or write. Set it with `--workspace`, the `WORKSPACE_PATH` environment variable, or by starting the server in that directory.

| Option | Default | |
|---|---|---|
| `--workspace <dir>` | `$WORKSPACE_PATH`, else the current directory | The only directory the server can touch |
| `--query-timeout <seconds>` | 120 | Any single query running longer is cancelled; the server keeps working |
| `--memory-limit <size>` | Half of system memory | Beyond this, DuckDB spills to a temp folder instead of exhausting RAM |

Then ask things like:

- "Profile `orders.parquet` and tell me what looks wrong."
- "Which regions grew revenue month over month? Chart it to `charts/growth.html`."
- "Check `customers.csv` against this contract: `id` unique integer, `email` matches an email pattern, `tier` in gold/silver/bronze."
- "Pull open tickets from our API into a table and join them to `accounts.xlsx`."

## Tools

| Tool | What it does |
|---|---|
| `list_files` | List workspace files, tagged with their data format |
| `describe_data` | Columns, types, row count and sample rows for a file or table |
| `read_rows` | Page through rows, optionally selecting columns |
| `query` | One read-only DuckDB SQL statement over files and tables; `save_as` keeps the result as a table |
| `list_tables` | Session tables created with `save_as` |
| `profile_data` | Per-column stats: null %, distinct values, min/max, mean, quartiles, top values |
| `data_quality_report` | A 0–100 score plus concrete issues and fixes: nulls, `'N/A'` text markers, whitespace, numbers or dates stored as text, duplicate rows or keys |
| `validate_schema` | Check a data contract: required columns, types, nullability, uniqueness, ranges, allowed values, regex, length |
| `write_file` | Export a file or table, or write inline rows, to CSV/TSV/JSON/NDJSON/Parquet/XLSX |
| `create_chart` | A Vega-Lite chart (bar, line, area, scatter, histogram, box, pie, heatmap), aggregated in SQL and written to `.html` or `.json` |
| `fetch_api_data` | Call an HTTP/JSON API and load its records into a table |

Steps chain through tables, not through the conversation: `query(..., save_as: "clean_orders")`, then `data_quality_report(source: "clean_orders")`, then `create_chart(source: "clean_orders", ...)`.

## Security model

- **Filesystem sandbox.** DuckDB runs with external access disabled except for the workspace, and its configuration is locked. SQL the model writes cannot read `/etc/passwd` or `../secrets.csv`, or turn the sandbox back off. Paths in tool arguments are resolved through symlinks and rejected if they leave the workspace.
- **Read-only SQL.** `query` accepts exactly one read-only statement. Tables are created only through `save_as`.
- **No silent overwrites.** `write_file` and `create_chart` refuse to replace an existing file unless `overwrite: true` is passed.
- **Secrets stay out of the chat.** `fetch_api_data` reads credentials from environment variables you configure, for example `"auth": {"type": "bearer", "token_env": "CRM_TOKEN"}`. Secret values are never passed as tool arguments.
- **Bounded output.** Results are capped at 1,000 rows and about 60k characters per call (very long text cells are shortened), and responses report `truncated` so the model knows to aggregate instead of paging.

## Messy files

Real exports are rarely clean. CSV files are read with options adapted to each file, and every adaptation is reported in a `warnings` field so nothing changes silently:

- Files that aren't UTF-8 are read as Latin-1.
- Rows with different numbers of fields are padded instead of collapsing into one column.
- A bad value deep in a file (past DuckDB's type-detection sample) makes types be detected from the whole file, so the quality report can flag the column instead of crashing.

`data_quality_report` also flags missing-value markers stored as text, stray whitespace, numbers or dates stored as text, and decimal commas.

Excel support uses DuckDB's `excel` extension, downloaded once in the background on first start; startup never waits on the network for more than a few seconds. Every other format works offline.

## Migrating from the Python package (0.1.x)

The Python server passed whole datasets through tool arguments. This version passes references, so it handles large files without filling the context window. Tool mapping:

| 0.1.x (Python) | 0.2 (npm) |
|---|---|
| `read_file`, `file_info`, `analyze_data_schema` | `describe_data`, `read_rows` |
| `filter_data`, `aggregate_data`, `join_data`, `pivot_data`, `clean_data`, `execute_tool_chain` | `query` (+ `save_as` to chain) |
| `data_summary`, `check_nulls` | `profile_data` |
| `data_quality_report`, `detect_duplicates` | `data_quality_report` (with `key_columns`) |
| `validate_schema` | `validate_schema` (richer rules) |
| `write_file`, `export_visualization` | `write_file` |
| `create_chart` | `create_chart` (now renders a real chart) |
| `fetch_api_data` | `fetch_api_data` (`save_as`, env-based auth) |
| `batch_api_calls`, `monitor_api`, `api_auth` | Removed: out of scope for a data server, and `api_auth` required passing secrets through the chat |

## Programmatic use

```ts
import { DataEngine, Workspace, createServer } from "engineer-your-data";

const workspace = await Workspace.open("/path/to/data");
process.chdir(workspace.root); // so relative paths in SQL resolve against the workspace
const engine = await DataEngine.create(workspace);
const server = createServer(engine); // an McpServer from @modelcontextprotocol/server
```

## Development

```bash
npm install
npm test          # vitest; drives the real server through an in-memory MCP client
npm run build     # tsc → dist/
node dist/cli.js --workspace ./some/data
```

## License

MIT
