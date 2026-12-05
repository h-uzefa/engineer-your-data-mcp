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

## Tracking audit

Product analytics drifts. Events get renamed in code but not in the tracking plan, properties change type, calls ship that nobody planned, and dashboards break without anyone noticing. `engineer-your-data audit` compares three things and reports where they disagree:

- **Code:** tracking calls in your repos. Direct SDK calls (PostHog, Segment, RudderStack, Mixpanel, Amplitude, GA4 `gtag`) are found automatically, along with your own wrappers around them and event names kept in constants such as `EVENTS.SIGNED_UP`. Files are parsed as text; nothing in your repos is executed or installed.
- **Plan** (optional): your tracking plan as YAML, or an Avo, Segment Protocols, Amplitude or Mixpanel Lexicon export.
- **Data** (optional): raw events exported from your analytics tools, read with the sandboxed DuckDB engine.

| Compares | Finds |
|---|---|
| Code alone | Names that break the naming style (configured, or inferred from most of your events); near-duplicate names such as `Signup Completed` and `Sign Up Completed`; call sites of one event sending different properties; event names that can't be resolved statically |
| Code and plan | Events sent but not planned; deprecated events still sent; planned events no code sends; properties not in the plan, required properties missing, literal values of the wrong type |
| Plan, code and data | Planned events that never arrived; events that arrive but no code sends (events SDKs collect by themselves, such as `$pageview`, Amplitude `session_start` or GA4 `page_view`, excepted); deprecated events still arriving; properties arriving with mixed or unexpected types |

A conditional name whose branches are all known (`isNew ? "Item Created" : "Item Updated"`) counts as each of its names. Markup in Vue and Svelte components (`@click="track('Opened')"`, `:on-select="() => track('Selected')"`, `{{ }}` and Svelte `{...}` expressions) is read along with the component's script. The report also lists **input warnings**: files that could not be parsed, declared wrappers that matched nothing, export rows without a name or timestamp. They can hide findings, so the Markdown report, the JSON (`warnings`), SARIF (tool notifications) and the MCP tool all carry them.

### Configure

`npx engineer-your-data audit init` writes a `tracking.config.yaml` whose comments explain every option. The smallest config scans the current folder:

```yaml
repos:
  - path: .
```

A fuller one:

```yaml
repos:
  - { name: web, path: apps/web, exclude: ["**/legacy/**"] }
  - { name: api, path: ../api }
  - { name: docs, path: ../docs-site, group: docs }   # another product: names are compared within a group
wrappers:                      # only for functions the audit can't discover on its own
  - callee: analytics.logEvent
    event: { arg: 0 }          # argument with the event name; { arg: 0, property: type } for logEvent({ type: ... })
    properties: { arg: 1 }     # { arg: 0, property: properties } for capture({ event, properties: { ... } })
  - callee: capture            # a one-word name: only the function useCapture() returns
    returnedBy: useCapture
    event: { arg: 0 }
plan:
  file: tracking-plan.yaml     # format is detected; set format: avo | segment-protocols | amplitude | mixpanel-lexicon | yaml
observed:
  - { destination: posthog, format: posthog, source: exports/posthog/*.json }
destinations:
  posthog:
    transforms: [{ type: drop_properties_equal_to, field: user_id }]
    ignoreEvents: [web_vitals] # sent by an SDK plugin, never by your code
naming: Title Case             # inferred from your events when omitted
includeTests: false            # the default; tests often send fake events
thresholds:                    # the defaults
  driftMinShare: 0.01          # mixed types or missing properties are drift from 1% of events...
  driftMinEvents: 10           # ...and 10 events
  typoMinLength: 8             # names one edit apart are near duplicates from this length
```

Repos without a `group` form one group, as for one product split over several repos; give unrelated products audited together their own groups, so their names are not reported as near duplicates of each other. Paths are relative to the config file; `include` and `exclude` globs are relative to their repo's `path` and can't use `..`. Observed exports must be inside the config file's folder, the only place the audit's DuckDB engine may read. Unknown or misspelt options are errors, each reported with the field it's in.

### Run it

```bash
npx engineer-your-data audit                                    # Markdown report on stdout
npx engineer-your-data audit --format json --out audit.json
npx engineer-your-data audit --out audit.sarif --out audit.md   # several formats in one run
npx engineer-your-data audit --config ci/tracking.yaml --fail-on warning
```

| Option | Default | |
|---|---|---|
| `--config <file>` | `./tracking.config.yaml` | The audit config |
| `--format <format>` | `markdown`, or from the `--out` extension | `markdown`, `json` or `sarif` |
| `--out <file>` | stdout | Write the report to a file; repeat for several formats |
| `--fail-on <level>` | `error` | `error`, `warning` or `never` |
| `--sarif-root <dir>` | the git checkout around the working directory | The folder SARIF paths are relative to: the checkout GitHub code scanning resolves them against. Repos and files outside it get absolute `file:` URIs |

Exit codes: `0` passed, `1` findings at or above `--fail-on`, `2` the audit could not run (bad usage, an invalid config, unreadable input).

### GitHub Action

Runs the audit on every pull request: findings appear as code scanning annotations on the changed lines, the report goes to the job summary, and one pull request comment is created and then updated on each push.

```yaml
name: Tracking audit
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  security-events: write   # upload findings to code scanning
  pull-requests: write     # comment on pull requests

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: h-uzefa/engineer-your-data-mcp@main   # pin a release tag or commit SHA
        with:
          config: tracking.config.yaml   # default
          fail-on: error                 # error | warning | never
          comment: true                  # pull request comment
          upload-sarif: true             # code scanning annotations; false on private repos without GitHub Code Security
          # version: 0.3.0               # run this npm release instead of the action's own source
```

Code scanning is available on public repositories and on private ones with GitHub Code Security (part of Advanced Security); elsewhere set `upload-sarif: false` and drop the `security-events` permission. Pull requests from forks get a read-only token, so they get the job summary but no comment. Each config gets its own comment and code scanning category, so the action can run once per config in a monorepo. The action's outputs are `exit-code`, `markdown-file` and `sarif-file`.

By default the action builds the audit from its own source at the ref in `uses:` (about a minute for `npm ci` and the build), so it never depends on what is published to npm; pin that ref to a tag or commit for reproducible runs. Set `version` to run a published npm release instead (the audit command ships from 0.3.0).

### From your assistant (MCP)

The server exposes the same audit as two read-only tools:

| Tool | What it does |
|---|---|
| `find_tracking_calls` | Where events are sent: file and line, wrapper chain, destinations and properties. Filter by `event` (e.g. `Signed Up`, `EVENTS.SIGNED_UP`, `checkout*`) or `file` |
| `audit_tracking` | The full audit: summary plus findings, most severe first, each with evidence and a suggested fix |

Both take `config`, a workspace-relative path to the audit config (default `tracking.config.yaml`). Every path the config names (repos, plan, observed exports) must resolve inside the workspace, and observed sources may also be session tables created with `save_as`. Ask things like:

- "Where do we track `Checkout Completed`, and with which properties?"
- "Audit our tracking against the plan and fix the errors in the code."

## Migrating from the Python package (0.1.x)

The Python server passed whole datasets through tool arguments. This version passes references, so it handles large files without filling the context window. Tool mapping:

| 0.1.x (Python) | 0.2+ (npm) |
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

The tracking audit is exported too, as the whole pipeline or stage by stage:

```ts
import { runTrackingAudit, toMarkdown, type AuditReport } from "engineer-your-data";

const report: AuditReport = await runTrackingAudit({ configFile: "tracking.config.yaml" });
console.log(toMarkdown(report));
// Stages: extractCalls, loadPlan, loadObserved (needs a DataEngine), runAudit, toSarif.
```

## Development

```bash
npm install
npm run typecheck # tsc over src, tests and eval scripts (tsconfig.json)
npm run build     # tsc → dist/ (tsconfig.build.json)
npm test          # vitest; drives the real server through an in-memory MCP client, and the built CLI
node dist/cli.js --workspace ./some/data
```

## License

MIT
