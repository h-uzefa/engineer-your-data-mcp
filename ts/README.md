# engineer-your-data

An MCP server that gives AI assistants (Claude, Cursor, VS Code, and others) a **sandboxed local DuckDB engine** for data work: profiling, data quality checks, schema contracts, SQL transformation, charts, and loading data from APIs. It also ships a **[tracking audit](#tracking-audit)** that checks product analytics calls in your code against your tracking plan and exported event data, from the command line, in CI or from your assistant.

Your data stays on your machine. The assistant works on files **by reference**: it passes a file path or table name, the engine does the heavy lifting, and only capped results come back into the conversation. It reads CSV, TSV, JSON/NDJSON, Parquet and Excel, including files far larger than a chat upload allows.

## Quick start

Requires Node.js 22+. Commands are pinned to `@0.3`, the first release with the tracking audit, until 0.3 is the `latest` release on npm.

**Claude Code**

```bash
claude mcp add engineer-your-data -- npx -y engineer-your-data@0.3 --workspace /path/to/data
```

**Claude Desktop / Cursor / any MCP client** (`claude_desktop_config.json`, `.cursor/mcp.json`, …)

```json
{
  "mcpServers": {
    "engineer-your-data": {
      "command": "npx",
      "args": ["-y", "engineer-your-data@0.3", "--workspace", "/path/to/data"]
    }
  }
}
```

The workspace is the only directory the server can read or write. Set it with `--workspace`, the `WORKSPACE_PATH` environment variable, or by starting the server in that directory. An unknown or misspelt argument (`--workspce`, `audt`) stops the server with exit code 2 and the command it probably meant, instead of starting with the argument ignored; so does an invalid value such as `--query-timeout soon`.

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
| `find_tracking_calls` | Where analytics events are sent: file and line, wrapper chain, destinations and properties ([tracking audit](#from-your-assistant-mcp)) |
| `audit_tracking` | The full tracking audit: summary, findings most severe first with evidence and fixes, and input warnings ([tracking audit](#from-your-assistant-mcp)) |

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

- **Code:** tracking calls in your repos: direct SDK calls, your own wrappers around them, and event names kept in constants such as `EVENTS.SIGNED_UP`. Files are parsed as text; nothing in your repos is executed or installed.
- **Plan** (optional): your [tracking plan](#tracking-plan) as YAML, or an Avo, Segment Protocols, Amplitude or Mixpanel Lexicon export.
- **Data** (optional): raw [events exported](#event-data) from your analytics tools, read with the sandboxed DuckDB engine.

```bash
npx engineer-your-data@0.3 audit init   # writes a commented tracking.config.yaml
npx engineer-your-data@0.3 audit        # Markdown report on stdout
```

Each finding comes from one rule. The rule ids are what [`rules`](#rules-ignores-and-inline-comments), `ignore` and inline comments refer to:

| Rule | Default severity | Needs | Reports |
|---|---|---|---|
| `property_missing` | error | plan | A call omits a property the plan marks required |
| `property_type_mismatch` | error | plan | A literal value has the wrong type, is outside the planned values, or is null for a required property |
| `unplanned_event` | warning | plan | Code sends an event the plan doesn't define |
| `deprecated_event_sent` | warning | plan | Code sends, or a destination still receives, an event the plan deprecates |
| `planned_not_in_code` | warning | plan | No call site sends an active planned event (see [`planCoverage`](#config-reference)) |
| `property_unplanned` | warning | plan | A call sends a property the plan doesn't define for that event |
| `planned_not_observed` | warning | plan, data | A planned event never arrived at a destination |
| `observed_not_in_code` | warning | data | An event arrives but no call site sends it (events SDKs collect by themselves, such as `$pageview`, Amplitude `session_start` or GA4 `page_view`, excepted) |
| `observed_property_type_drift` | warning | data | A property arrives with mixed or unexpected types, or a required one arrives missing |
| `naming_convention` | info | code | A name breaks the naming style (configured, or the style most names in its repo use) |
| `near_duplicate_names` | info | code | Names that look like one event, such as `Signup Completed` and `Sign Up Completed` |
| `inconsistent_properties` | info | code | Call sites of one event send different property sets. **Off by default**: enable it with `rules: { inconsistent_properties: info }` |
| `unresolved_event_name` | info | code | A name the audit can't determine statically (a variable, a function result) |

A conditional name whose branches are all known (`isNew ? "Item Created" : "Item Updated"`) counts as each of its names. The report also lists **input warnings**: files that could not be parsed, declared wrappers that matched nothing, export rows without a name or timestamp. They can hide findings, so the Markdown report, the JSON (`warnings`), SARIF (tool notifications) and the MCP tool all carry them.

### Supported code

The audit reads **JavaScript and TypeScript only**: `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts`, and the script and markup of Vue and Svelte components (`@click="track('Opened')"`, `{{ }}` and Svelte `{...}` expressions). A `.js` or `.cjs` file is read as an ES module, a script or CommonJS, whichever it parses as, so an entry point that `return`s at the top level, as Node allows, is read too. Files in other languages (Python, Ruby, Swift, Kotlin, ...) are not read; the [coverage](#coverage) section counts them by extension so you know what was left out. In a git checkout the files are those `git ls-files` lists (tracked, plus untracked ones `.gitignore` doesn't exclude); elsewhere the folder is walked, honouring the `.gitignore` files in it. Either way `node_modules`, `dist`, `build`, `out`, `coverage`, `generated`, `storybook-static` and hidden folders, minified bundles, `.d.ts` declarations and files over 1 MB are skipped, and so are tests unless `includeTests: true`. Vendored third-party code is not read either: files in `vendor`, `third_party`, `third-party` and `public/libraries` folders, and scripts named like a library release (`lodash@4.17.21.js`, `jquery-3.6.0.js`) or minified (`app.min.js`); the input warnings list them, so a folder of your own code that happens to be named like one is noticed. An `include` glob that names one of those folders (`src/generated/**`, `third_party/**`) scans it after all.

Calls to these SDKs are recognised without configuration, by import or by the global their browser snippet installs:

| Destination | Packages and globals | Calls |
|---|---|---|
| `posthog` | `posthog-js`, `posthog-node`, `posthog-react-native`, `@posthog/*`; global `posthog` | `capture(name, properties)`; server: `capture({ distinctId, event, properties })` |
| `segment` | `@segment/analytics-next`, `@segment/analytics-node`, `@segment/analytics-react-native`, `analytics-node`; global `analytics` | `track(name, properties)`; server: `track({ userId, event, properties })` |
| `rudderstack` | `@rudderstack/*`, `rudder-sdk-js`, `rudder-sdk-node`; global `rudderanalytics` | `track(name, properties)`; server: `track({ userId, event, properties })` |
| `mixpanel` | `mixpanel-browser`, `mixpanel`, `mixpanel-react-native`; global `mixpanel` | `track(name, properties)` |
| `amplitude` | `@amplitude/analytics-*`, `@amplitude/unified`, `amplitude-js`; global `amplitude` | `track(name, properties)`, `logEvent(name, properties)`, `track({ event_type, event_properties })` |
| `ga4` | global `gtag`; `react-ga4` | `gtag("event", name, params)`; `ReactGA.event(name, params)` |
| `heap` | `@heap/*`, `heap-api`, `reactjs-heap`; global `heap` | `track(name, properties)` |
| `gtm` | global `dataLayer` | `dataLayer.push({ event: name, ... })`: only objects with an `event` key, and not GTM's own `gtm.*` events |
| `firebase` | `firebase/analytics`, `@react-native-firebase/analytics` | `logEvent(analytics, name, params)`; React Native: `analytics().logEvent(name, params)` |
| `snowplow` | `@snowplow/*` | `trackStructEvent({ category, action, ... })`, named by its `action`; `trackSelfDescribingEvent({ event: { schema, data } })`, named by the schema's name part (`link_click` in `iglu:com.acme/link_click/jsonschema/1-0-0`), with `data` as its properties |
| `braze` | `@braze/*` | `logCustomEvent(name, properties)` |
| `vercel` | `@vercel/analytics`, `@vercel/analytics/server` | `track(name, properties)` |

**Wrappers.** Most codebases call their own function (`telemetry.track`, `AnalyticsUtil.logEvent`, a `useTrack()` hook) rather than the SDK. The audit finds these by following which functions pass their arguments on to an SDK call, across files, through classes, hooks and factories, and through layers of publishers: a registry or list of handlers declared by type (`processors: EventProcessor[]`, `Map<string, Handler>`) and an interface or base class whose implementation sends. Their callers are reported as the call sites. A helper per event (`captureInviteCreated(user, props)`, whose whole body is one call sending a fixed event and passing its parameter on as the properties) is reported at its callers too, where the properties are written; it is reported at its own body only when nothing calls it. Event names are resolved through imported constants, enums, `as const` objects and path aliases. A wrapper the audit can't discover, for example one in a package outside the scanned repos or one that posts events to an endpoint it doesn't recognise, is declared under [`wrappers`](#config-reference).

**Your own analytics endpoint.** A function that posts events to your own backend is found too: a `fetch`, `navigator.sendBeacon` or `client.post` (axios-style) request to a URL with an `analytics`, `telemetry`, `track` or `tracking` path segment (`/api/analytics/event`, `${base}/telemetry/page-hide`), whose body holds the name under `event`, `eventName`, `event_name`, `eventType` or `event_type` (or under `type`, `name` or `action` next to a `properties` key). Its call sites have no destination (`destinations: []`): where the events go is up to the backend. Endpoints without such a segment (`/collect`, `/ingest`) are not recognised; declare a wrapper for them.

**Candidate wrappers.** When calls look like tracking (an event-like name as the first argument or in a property such as `type`, a tracking-like function name) but reach no SDK the audit recognises, the [coverage](#coverage) section lists them as candidate wrappers, each with the number of call sites, an example location, the reason, and the `wrappers` entry that would include them. That entry lists the repos its calls are in (`repos`), and for a one-word callee taken from a factory or hook, the factory (`returnedBy`):

```yaml
wrappers:
  # web: 64 call sites, e.g. src/components/ImportExport.vue:314
  - { callee: platform.analytics.logEvent, event: { arg: 0, property: type }, repos: [web] }
```

Review a suggestion before adding it: a function named `track` is not always analytics. Calls that only look like tracking are not suggested: metric recorders (`recordLatencyMetric`) and functions that only hand a name to another window or a registered handler (`postMessage`, `dispatchEvent`, `handler?.(name)`).

### Configure

`npx engineer-your-data@0.3 audit init` writes a `tracking.config.yaml` whose comments explain every option. `--config <file>` writes it elsewhere, creating missing folders; an existing file is never overwritten. The smallest config scans the folder it's in:

```yaml
repos:
  - path: .
```

A fuller one:

```yaml
repos:
  - { name: web, path: apps/web, exclude: ["**/legacy/**"] }
  - { name: api, path: ../api, naming: off }             # no naming check for this repo
  - { name: docs, path: ../docs-site, group: docs }      # another product: names are compared within a group
wrappers:                      # only for functions the audit can't discover on its own
  - callee: analytics.logEvent
    event: { arg: 0 }          # argument with the event name; { arg: 0, property: type } for logEvent({ type: ... })
    properties: { arg: 1 }     # { arg: 0, property: properties } for capture({ event, properties: { ... } })
  - callee: capture            # a one-word name: only the function useCapture() returns
    returnedBy: useCapture
    event: { arg: 0 }
    repos: [web]               # only in these repos; default every repo
resolvePackages: ["@acme/analytics-events"]   # read event-name constants from this installed package
plan:
  file: tracking-plan.yaml     # format is detected; set format: avo | segment-protocols | amplitude | mixpanel-lexicon | yaml
planCoverage: full             # partial when these repos send only part of the plan
observed:
  - { destination: posthog, format: posthog, source: exports/posthog/*.json }
destinations:
  posthog:
    transforms: [{ type: drop_properties_equal_to, field: user_id }]
    ignoreEvents: [web_vitals] # sent by an SDK plugin, never by your code
naming: Title Case             # inferred from your events when omitted
includeTests: false            # the default; tests often send fake events
rules:
  near_duplicate_names: off
  unplanned_event: error
  inconsistent_properties: info  # off unless given a severity
ignore:
  - { rule: unresolved_event_name, path: "web/src/legacy/**", reason: "Legacy code, being removed" }
  - { rule: observed_not_in_code, event: "Legacy *", reason: "Sent by the old mobile app" }
thresholds:                    # the defaults
  driftMinShare: 0.01          # mixed types or missing properties are drift from 1% of events...
  driftMinEvents: 10           # ...and 10 events
  typoMinLength: 8             # names one edit apart are near duplicates from this length
```

Paths are relative to the config file; `include` and `exclude` globs are relative to their repo's `path` and can't use `..`. Observed exports must be inside the config file's folder, the only place the audit's DuckDB engine may read. Unknown or misspelt options are errors, each reported with the field it's in.

### Config reference

| Key | Default | Meaning |
|---|---|---|
| `repos` | required | The code to scan, at least one repo. |
| `repos[].path` | required | The repo's folder, relative to the config file. |
| `repos[].name` | the folder's name | Shown in findings and used in `ignore` paths (`<name>/<file>`). Must be unique. |
| `repos[].include`, `repos[].exclude` | every source file | Globs relative to the repo's `path`, without `..`. |
| `repos[].group` | one group for all repos | The product the repo belongs to. Naming, near-duplicate and property-consistency checks compare names only within a group, so give unrelated products audited together their own groups. |
| `repos[].naming` | top-level `naming` | Naming style for this repo, or `off` to skip `naming_convention` in it. |
| `wrappers[].callee` | required | The function as written at call sites, e.g. `trackEvent` or `AnalyticsUtil.logEvent`. Matches exactly or as a dot-suffix (`telemetry.track` matches `this.telemetry.track`), ignoring `?.` and `!`. |
| `wrappers[].event` | required | `{ arg }`: the argument with the event name (0 is the first), or `{ arg, property }` for a name inside an object argument. |
| `wrappers[].properties` | the object's other keys | `{ arg }` or `{ arg, property }`: where the properties object is. |
| `wrappers[].destinations` | what discovery found, else any | Destinations its events reach. |
| `wrappers[].returnedBy` | | For a one-word `callee` that unrelated code also uses: only the function this factory or hook returns (`const capture = useCapture()`). |
| `wrappers[].repos` | every repo | Repo names (`repos[].name`) the wrapper applies to; calls of the same callee in other repos are left alone. A name that is not a repo in the config is an error. |
| `resolvePackages` | `[]` | Installed packages, under each repo's `node_modules`, whose files may be read (never executed) to resolve event-name constants imported from them: their TypeScript source when they ship it, else the built `.js`/`.mjs`, else the `.d.ts` declarations. A package whose real path leads outside the repo (a symlink elsewhere) is not read, with a warning. Install dependencies before the audit runs. |
| `plan.file` | required | The tracking plan, relative to the config file. |
| `plan.format` | detected | `yaml`, `avo`, `segment-protocols`, `amplitude` or `mixpanel-lexicon`. |
| `planCoverage` | `full` | `partial` when the scanned repos are only part of what sends the planned events (for example one repo per CI run): planned events no scanned repo sends are then not reported as `planned_not_in_code`. |
| `observed[].destination` | required | The destination the export comes from, matching `destinations` keys and plan destinations (case-insensitive). |
| `observed[].format` | required | `mixpanel`, `amplitude`, `posthog`, `segment` or `generic`. |
| `observed[].source` | required | A file or glob inside the config file's folder, e.g. `exports/mixpanel/*.json`; in MCP mode, also a session table. |
| `observed[].columns` | | For `generic` (required there): `{ event, timestamp, properties? }`, the export's column names. Without `properties`, every other column is a property; with it, the other columns are not read, and a warning names them. |
| `destinations.<name>.transforms` | `[]` | Rewrites the destination applies before storing events, applied in order: `{ type: drop_properties, names }`, `{ type: drop_properties_equal_to, field: user_id }`, `{ type: rename_events, map }` (code name to stored name), `{ type: prefix_events, prefix }`. |
| `destinations.<name>.ignoreEvents` | `[]` | Events the destination's SDK sends by itself, beyond the built-in list, never reported as `observed_not_in_code`. |
| `naming` | inferred | `snake_case`, `SCREAMING_SNAKE_CASE`, `camelCase`, `PascalCase`, `kebab-case`, `Title Case`, `Sentence case` or `lower case`. When omitted, the style most names in each repo use is expected and outliers are reported. Namespace prefixes such as `area:` are ignored. |
| `includeTests` | `false` | Also scan test files (`*.test.*`, `*.spec.*`, `__tests__/`, `e2e/`, ...). |
| `thresholds.driftMinShare` | `0.01` | `observed_property_type_drift` reports a minority type, or a required property arriving missing, once it reaches this share of an event's arrivals ... |
| `thresholds.driftMinEvents` | `10` | ... and this many events. |
| `thresholds.typoMinLength` | `8` | Names one edit apart are near duplicates only when both are at least this long. |
| `rules.<rule>` | the rule's severity | `off`, `error`, `warning` or `info`. `inconsistent_properties` is off unless it is given a severity here. |
| `ignore[]` | `[]` | Known findings to leave out: `{ rule?, event?, property?, path?, reason? }`. |

### Tracking plan

The canonical plan is a YAML file kept next to the code and reviewed in pull requests:

```yaml
# tracking-plan.yaml
events:
  - name: Signup Completed
    owner: growth
    properties:
      - { name: plan, type: string, required: true, enum: [free, pro] }
      - { name: referrer, type: string }
  - name: Workflow Shared
    status: deprecated
```

Event names must match what the code sends. Property types are `string`, `number`, `boolean`, `object` and `array`; leave `type` out to skip type checks. Unknown keys are errors, so a typo such as `requried` can't silently make a property optional.

The plan can also be an export from **Avo**, **Segment Protocols**, **Amplitude Data** or **Mixpanel Lexicon** (beta: each is read from the vendor's documented export format and tested against sample exports, not yet against many real workspaces). The format is detected from the file. [Tracking plans](https://github.com/h-uzefa/engineer-your-data-mcp/blob/main/ts/docs/tracking-plan.md) documents every key and how each vendor export is mapped.

### Event data

`observed` sources are raw event exports, read with the sandboxed DuckDB engine and aggregated per event and property. The vendor layouts are **beta**: they follow each vendor's documented raw export and have been tested on synthetic exports.

| `format` | Export |
|---|---|
| `mixpanel` | Raw Event Export API: JSON lines with `event` and `properties.time` |
| `amplitude` | Export API files (unzipped): JSON lines with `event_type`, `event_time` and `event_properties` |
| `posthog` | Batch or file-download exports with `event`, `timestamp` and `properties` |
| `segment` | Raw message logs (one message per line); only `track` messages are read |
| `generic` | One row per event, with the columns named in `columns`: the event name, the timestamp and, optionally, one column holding the properties as an object. Without that column, every other column is a property (a warehouse table with one column per property) |

Files can be `.json`, `.jsonl`, `.ndjson`, `.csv`, `.tsv` or `.parquet`, optionally compressed as `.gz` or `.zst`; unzip `.zip` archives first. When columns are properties, Parquet columns and session tables keep their column types; a CSV column is typed as a whole, as a warehouse column would be: numbers, booleans or JSON when every non-empty cell is one, otherwise text (so a coupon code that is sometimes all digits stays a string). An empty cell is a property not sent. Properties the vendor adds to every event (`$`-prefixed, `mp_*`, `distinct_id`) and identify or alias calls stored as events are left out, so they aren't reported as drift.

### Run it

```bash
npx engineer-your-data@0.3 audit                                    # Markdown report on stdout
npx engineer-your-data@0.3 audit --format json --out audit.json
npx engineer-your-data@0.3 audit --out audit.sarif --out audit.md   # several formats in one run
npx engineer-your-data@0.3 audit --config ci/tracking.yaml --fail-on warning
npx engineer-your-data@0.3 audit --baseline audit-baseline.json     # only findings not in the baseline
npx engineer-your-data@0.3 audit calls --format csv --out calls.csv # inventory of every call site
npx engineer-your-data@0.3 audit init --config ci/tracking.yaml     # starter config
```

| Option | Default | |
|---|---|---|
| `--config <file>` | `./tracking.config.yaml` | The audit config |
| `--format <format>` | `markdown`, or from the `--out` extension | `markdown`, `json` or `sarif` |
| `--out <file>` | stdout | Write the report to a file; repeat for several formats |
| `--fail-on <level>` | `error` | `error`, `warning` or `never` |
| `--baseline <report.json>` | | A JSON report from an earlier run; findings already in it are left out (see [Baselines](#baselines)) |
| `--sarif-root <dir>` | the git checkout around the working directory | The folder SARIF paths are relative to: the checkout GitHub code scanning resolves them against. Files of a repo outside it are written relative to a base named after the repo, and a plan or config outside it by its file name; no absolute path is written |

Exit codes: `0` passed, `1` findings at or above `--fail-on` remain after rule settings, ignores, inline comments and the baseline, `2` the audit could not run (bad usage, an invalid config, unreadable input).

The JSON report (`--format json`) is the full `AuditReport`: `summary`, `findings` (each with a stable `fingerprint`), `warnings`, `coverage`, `suppressed` and, with `--baseline`, `baseline` (`knownFindings`, `newFindings`). SARIF is for GitHub code scanning (each result carries the fingerprint as `partialFingerprints["trackingAuditFingerprint/v1"]`, and the tool its version); Markdown is for people and pull request comments.

When no tracking call is found at all, the exit code is still `0` (there are no findings), but the report opens with a warning that nothing in code was checked, the summary line on stderr says it is not a clean pass, and the GitHub Action adds a warning annotation.

### Coverage

The report says, per repo, what the audit could and could not read, so a thin or empty result is never silent:

- source files scanned, call sites found and wrappers discovered;
- files in languages the audit doesn't read, counted by extension (`.py: 412`, `.swift: 80`);
- files that failed to parse;
- **silent analytics imports**: analytics packages the repo imports with no recognised call to them, which usually means a calling pattern or SDK the audit doesn't know;
- **candidate wrappers**: calls that look like tracking but weren't recognised, each with a suggested `wrappers` entry ([above](#supported-code)).

It is in the Markdown report and in the JSON report's `coverage` field.

### Rules, ignores and inline comments

Three ways to quiet findings, from broadest to narrowest; a [baseline](#baselines) is the fourth. Every report counts what each one left out (`suppressed` in the JSON: `byRuleConfig`, `byIgnore`, `byComment`, `byBaseline`), so a quiet report stays explainable.

**`rules`** turns a rule off or changes its severity everywhere. `--fail-on` applies to the configured severity, so `unplanned_event: error` makes unplanned events fail the default `--fail-on error`. `inconsistent_properties` is the one rule that is off by default (about half of what it finds on real code is intended, such as error details sent only on failure): give it a severity to turn it on.

```yaml
rules:
  naming_convention: off
  unplanned_event: error
  inconsistent_properties: info
```

**`ignore`** leaves out known findings. Every field given must match: `rule`, `event`, `property`, and `path`, which is matched against `<repo name>/<file>` of the finding's call sites (so an entry with `path` only matches findings that have call sites). In `event` and `property`, `*` stands for any run of characters (`Legacy *`, `experiment_*`); in `path`, `*` stays within one folder and `**` spans any number of folders (`web/src/legacy/**`). `reason` is shown in reports, so ignores stay reviewable: the Markdown report lists every entry under **Ignored by config**, with its reason and how many findings it left out, and flags an entry that left none out as **stale**, to remove once it is no longer needed. The JSON has the same list as `suppressed.ignored` (each `entry` with its `matched` count).

```yaml
ignore:
  - { rule: unresolved_event_name, path: "web/src/legacy/**", reason: "Being removed" }
  - { event: "Debug *", reason: "Internal events, never planned" }
  - { rule: property_unplanned, event: Checkout Completed, property: experiment_*, reason: "A/B test properties" }
```

**Inline comments** silence a single call site. Put `tracking-audit-ignore` in a comment on the line where the call starts or on the line above it; on its own it silences every rule, followed by rule ids (comma-separated) only those rules. Block comments work too. A comment on a line of its own applies to the next line; a comment after code applies only to its own line. Unknown rule ids are reported as input warnings, and a comment naming no known rule silences nothing. A finding about individual call sites (an unplanned event, a missing property) drops the silenced ones; a finding about an event as a whole (its naming, a near duplicate, inconsistent properties) is left out only when every call site behind it is silenced.

```ts
// tracking-audit-ignore naming_convention, unplanned_event
track("legacy_signup", { plan });

analytics.track(eventName, props); // tracking-audit-ignore

/* tracking-audit-ignore unresolved_event_name */
telemetry.track(dynamicName);
```

### Baselines

To adopt the audit in a codebase with existing findings, record them once and fail only on new ones:

```bash
npx engineer-your-data@0.3 audit --format json --out tracking-baseline.json   # commit this file
npx engineer-your-data@0.3 audit --baseline tracking-baseline.json            # in CI
```

A baseline is a JSON report from this version (or a JSON list of fingerprints). Findings are matched by `fingerprint`, a hash of the rule, the event, property and destination, and, for the naming and consistency checks, the repo or repo group they compare within; never line numbers or the call site's file. So a finding keeps its identity when code above it changes, when its call moves to another file, and when one of its several call sites is fixed; renaming the event or changing the rule makes it new. The exception is `unresolved_event_name`, which is about one call site and also hashes that call's file. Findings found in the baseline are counted in `suppressed.byBaseline` and don't affect the exit code, and the report's summary line says how many are new (`0 new since baseline (12 already known)`; `baseline` in the JSON), so "no new findings" can't be mistaken for "no baseline applied". A report written before findings carried fingerprints is rejected with exit code 2 and a request to write a new baseline, rather than silently matching nothing. Write the baseline from a run without `--baseline`: findings a baseline left out of a report are missing from it, so they would come back as new (the report warns when that happens). Regenerate the baseline as you fix findings, so fixed ones can't come back unnoticed.

### Call inventory

`audit calls` exports every call site the audit found, without running the rules: a quick way to review what it sees, to seed a tracking plan, or to diff tracking between branches.

```bash
npx engineer-your-data@0.3 audit calls --format json --out calls.json
npx engineer-your-data@0.3 audit calls --format csv --out calls.csv
```

| Option | Default | |
|---|---|---|
| `--config <file>` | `./tracking.config.yaml` | The audit config |
| `--format <format>` | `json` | `json` or `csv` |
| `--out <file>` | stdout | Write the inventory to a file |

The JSON groups call sites by event: `summary` (call sites, events, call sites without an exact name), `repos` (call sites and events per repo, with its [coverage](#coverage)), `events` (each with its name, `kind` (`exact`, `template` or `unresolved`), destinations, property names and call sites) and `warnings`. Each call site comes with its location, callee, wrapper chain (`via`), the expression when the name isn't a string literal, properties (keys a wrapper adds marked `addedBy`), destinations and whether it is in a test, as in [`TrackingCall`](https://github.com/h-uzefa/engineer-your-data-mcp/blob/main/ts/src/tracking/types.ts). A conditional name (`a ? "X" : "Y"`) is listed under each name it can send.

The CSV has one row per call site, with the columns `event`, `event_kind`, `expression`, `repo`, `file`, `line`, `column`, `callee`, `via` (`>`-separated), `destinations` and `properties` (`;`-separated, wrapper-added keys marked `(added by <wrapper>)`), `properties_open` and `is_test`. `event` is empty when the name is unknown, and lists every name of a conditional separated by ` | `. Cells starting with `=`, `+`, `-` or `@` get a leading `'` so spreadsheets don't run them as formulas.

### GitHub Action

Runs the audit on every pull request: findings appear as code scanning annotations on the changed lines, the report goes to the job summary, and a pull request comment lists the findings the pull request adds.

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
      - uses: h-uzefa/engineer-your-data-mcp@v0
        with:
          config: tracking.config.yaml   # default
          fail-on: error                 # error | warning | never
          baseline: auto                 # auto | none | path to a JSON report
          comment: true
          upload-sarif: auto             # auto | true | false
          # version: 0.3.0               # run this npm release instead of the action's own source
```

| Input | Default | |
|---|---|---|
| `config` | `tracking.config.yaml` | The audit config, relative to the repository root |
| `fail-on` | `error` | Fail when a finding is at least this severe: `error`, `warning` or `never` |
| `comment` | `true` | On pull requests, comment with the report when it has new findings. One comment per config is updated in place on each push, and turned into a short "no new findings" note once a push leaves none, so stale findings don't stay up. A comment that can't be posted (a read-only token: forks and Dependabot; a 403 from GitHub; no `gh` on the runner) is skipped with a notice and never fails the run |
| `baseline` | `auto` | `auto`: on pull requests, also audit the base commit and report and fail only on findings the pull request adds; on other events report everything. `none`: report everything. A path: a JSON report committed to the repository, as with `--baseline` |
| `upload-sarif` | `auto` | `auto`: upload to code scanning when the repository has it, otherwise skip with a notice. `true`: always upload (the job fails where code scanning is unavailable). `false`: never upload |
| `version` | empty | An npm release to run, e.g. `0.3.0`, installed into the runner's temp folder. Empty builds the audit from the action's own source at the ref in `uses:` (about a minute for `npm ci` and the build), so it never depends on what is published to npm |
| `cli-path` | empty | The `dist/cli.js` of an engineer-your-data CLI already built in the workspace (with its `node_modules` installed), relative to the working directory, to run instead of the action's source or an npm release; for testing a change to the audit itself. Can't be combined with `version` |

The action's outputs are `exit-code`, `markdown-file`, `sarif-file` and `json-file` (the JSON report, usable as a later run's `baseline`). With a baseline, the Markdown and JSON reports and the comment hold only new findings, while the SARIF upload has every finding, because code scanning compares a pull request with its base branch itself.

`baseline: auto` needs no extra checkout setup: the action fetches the pull request's base commit itself (one commit, even after a shallow `actions/checkout`), audits it in a separate worktree, and uses that report as the baseline. A multi-repo config works too: repos outside the checkout (a sibling checkout) are read where they are, and the files of `resolvePackages` packages that the head audit reads are given to the base audit, so both resolve constants alike (install dependencies in a step before the action). If the base branch has no config yet, or its audit fails, every finding is reported, with a notice or warning saying why.

The action needs Node.js 22 or later. It uses the runner's Node when that is new enough, and sets up Node 22 only when the runner has none or an older one, which then stays set up for the job's later steps; where those must keep their own Node, run the action in a job of its own.

`@v0` resolves once a `v0` tag is published on the action's repository; until then pin a commit SHA (`h-uzefa/engineer-your-data-mcp@<commit-sha>`). Pin a tag or commit in any case for reproducible runs.

Code scanning is available on public repositories and on private ones with GitHub Code Security (part of Advanced Security). Without it, `upload-sarif: auto` skips the upload; you can also set `upload-sarif: false` and drop the `security-events` permission. Pull requests from forks and from Dependabot get a read-only token, so they get the job summary but no comment. Each config gets its own comment and code scanning category, so the action can run once per config in a monorepo. With `resolvePackages`, install the repository's dependencies in a step before the action.

This repository runs its own action on every push and pull request that changes the audit or the action ([`action-dogfood.yml`](https://github.com/h-uzefa/engineer-your-data-mcp/blob/main/.github/workflows/action-dogfood.yml)): it builds the CLI of the commit, runs the action with `cli-path` against a small fixture project whose findings are known, and checks the reports, so the action's comment and baseline are exercised the way users run them. It leaves out the SARIF upload, since code scanning would list the fixture's deliberate findings as alerts on this repository; the tests check the SARIF report the upload gets.

### From your assistant (MCP)

The server exposes the same audit as two read-only tools:

| Tool | What it does |
|---|---|
| `find_tracking_calls` | Where events are sent: file and line, wrapper chain, destinations and properties. Filter by `event` (e.g. `Signed Up`, `EVENTS.SIGNED_UP`, `checkout*`) or `file`. Results come in pages: `matched` is how many calls match, and `next_offset`, present while more remain, is the `offset` of the next page (`limit` defaults to 100; fewer come back when they don't fit in one result of about 60k characters). `compact: true` lists each call as `{ event, kind, at }` only (up to 1,000 per page), so every call of a large repo fits in a few pages |
| `audit_tracking` | The full audit: summary plus findings, most severe first, each with evidence and a suggested fix; `suppressed` (what rules, ignores and comments left out, and each ignore entry with its reason and match count), per-repo `coverage`, the top 20 `candidate_wrappers` with the `wrappers` entry for each, and `warnings` |

Both take `config`, a workspace-relative path to the audit config (default `tracking.config.yaml`). Every path the config names (repos, plan, observed exports, packages in `resolvePackages`) must resolve inside the workspace, so start the server with a workspace that contains your repos. Observed sources may also be session tables created with `save_as`. The code scan is kept for the session and redone when a file in the repos or the config changes, so asking again is fast. Ask things like:

- "Where do we track `Checkout Completed`, and with which properties?"
- "Audit our tracking against the plan and fix the errors in the code."

### Network and memory

The audit makes no network calls. It reads the repos, plan and exports the config names, and writes only the reports you ask for (and, for `audit init`, the config). Its DuckDB engine runs without extensions, so reading exports never downloads one. `npx` downloads the package itself; the GitHub Action installs its build dependencies from npm (unless `version` is set, when it installs that release from npm, or `cli-path`, when it installs nothing) and talks to GitHub to upload SARIF and post its comment.

For scale: n8n (16,500 source files, 1,096 call sites) takes about 6 seconds and peaks at about 0.8 GB of memory; the seven development repos in one config take about 17 seconds and 1.1 GB (on an Apple-silicon laptop). Very large monorepos can exceed Node's default heap. Raise the limit with `NODE_OPTIONS`:

```bash
NODE_OPTIONS=--max-old-space-size=8192 npx engineer-your-data@0.3 audit
```

In the GitHub Action, set it as `env: { NODE_OPTIONS: --max-old-space-size=8192 }` on the step that uses the action.

### Accuracy

How well the audit finds and names tracking calls is measured, not assumed: the [evaluation harness](https://github.com/h-uzefa/engineer-your-data-mcp/blob/main/ts/eval/README.md) runs it over pinned commits of open-source codebases and compares the result with call sites labelled by hand.

| Repos | Labelled calls | First-run recall | Recall with wrappers declared | Precision | Name accuracy |
|---|--:|--:|--:|--:|--:|
| **Blind round 2**: papermark, lobehub, mattermost | 146 | **63.0%** | 90.4% | 100.0% | 100.0% |
| Held-out round 1, no longer blind (used for tuning in round 3): budibase, cal.diy, formbricks | 155 | 96.8% | 96.8% | 100.0% | 100.0% |
| Development: n8n, Appsmith, Hoppscotch, Langfuse, Chatwoot, Documenso, Infisical | 516 | 86.6% | 99.0% | 99.8% | 100.0% |
| All 13 | 817 | 84.3% | 97.1% | 99.9% | 100.0% |

Blind round 2 is the number to quote: those repos were labelled, and the labels committed, before the audit ever ran on them, and nothing has been tuned on them since. Held-out round 1 was labelled the same way, but its misses were then used to improve the extractor (budibase went from 27.3% to 100% once layered publishers and first-party analytics endpoints were followed), so like the development repos it now flatters the audit. Precision and name accuracy are for the first run (with wrappers declared: 99.1% and 100.0%).

First-run recall is low where a codebase sends events through its own function that reaches no SDK the audit knows, and for those the report names the function as a candidate wrapper, with the entry to add:

- **lobehub, 0.0%** (71.7% declared): every event goes through the vendor's own `@lobehub/analytics` package, which the audit doesn't recognise as an analytics SDK, so the first run finds nothing; its entry points are listed as candidate wrappers. Declared, a local `emit(name, properties)` (11 calls) is still missed.
- **papermark, 92.0%** (99.0% declared): server events through `trackAnalytics`, which forwards to Jitsu, and Google Tag Manager events through `sendGTMEvent` from `@next/third-parties`, neither of which is a recognised SDK; both are suggested. One event posted to PostHog's `/capture/` endpoint with a plain `fetch` is missed either way.
- **mattermost** sends no product analytics from its JavaScript at this commit; nothing is reported in its look-alike files (performance marks, telemetry-named hooks).
- **hoppscotch, 1.5%** (100% declared): events go through `platform.analytics.logEvent({ type, ... })` on a platform object assigned at runtime; suggested with 64 call sites.
- **formbricks, 90.4%** (90.4% declared): a closure passed to helpers as a callback typed by a function type alias is missed either way.
- **langfuse, 95.6%**: three labelled calls are reported on purpose at their callers instead, where their names and properties are written (two that take the name from a component prop or hook option, and one helper per event), which the labels count as misses.

Measured on pinned commits with the extractor at commit 18d9598; `node eval/run.mjs` reproduces it.

**First-run recall** is the headline: the share of labelled call sites the audit finds with no declared wrappers, as on a first run after `audit init` (the evaluation also scans tests, because the labels include calls in them). Recall with wrappers declared shows what a config adds. Precision is the share of reported call sites that are real ones; name accuracy is the share of found calls whose event name is resolved to the right string.

The findings built on these calls are measured too, on a hand-labelled sample of the first-run findings in the development repos: `naming_convention` 90.0% precise (97.5% counting debatable cases as real), `unresolved_event_name` 79.2% (91.7%) and `near_duplicate_names` 1 of 1. `inconsistent_properties` is off by default because it falls short: enabled, 52.8% of its labelled findings are real and none false, but the rest look intended (100.0% counting those), such as error details sent only on failure. See [finding precision](https://github.com/h-uzefa/engineer-your-data-mcp/blob/main/ts/eval/README.md#finding-precision).

What the numbers do not cover:

- **Other languages.** Only JavaScript, TypeScript, Vue and Svelte are read; calls in mobile or backend code in other languages are not found, and are not in the labels.
- **Unlabelled files.** In most repos a sample of files is labelled; calls the audit finds or misses in other files are not scored.
- **The plan and data rules.** Finding precision covers the four code-only rules; plan and data checks are covered by tests on synthetic fixtures only, because these repos publish no tracking plan or event exports. Findings the audit should have raised but didn't are not measured.
- **A small blind set.** Blind round 2's recall rests on two repos with calls (lobehub and papermark, 146 calls); mattermost has none, so it shows only that nothing is reported in its look-alike files.
- **Your codebase.** A handful of open-source repos can't represent every way of wrapping an SDK. Check the [coverage](#coverage) section of your own report: candidate wrappers and silent analytics imports point at calls the audit missed.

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
import { runTrackingAudit, toMarkdown } from "engineer-your-data";

const { report, calls } = await runTrackingAudit({ configFile: "tracking.config.yaml" });
console.log(toMarkdown(report)); // calls: every call site found
// Stages: extractCalls, loadPlan, loadObserved (needs a DataEngine), runAudit, applyBaseline, toSarif.
```

The design of the audit is in [docs/tracking-audit.md](https://github.com/h-uzefa/engineer-your-data-mcp/blob/main/ts/docs/tracking-audit.md), and the data contract in [`src/tracking/types.ts`](https://github.com/h-uzefa/engineer-your-data-mcp/blob/main/ts/src/tracking/types.ts). Both docs ship in the package under `docs/`.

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
