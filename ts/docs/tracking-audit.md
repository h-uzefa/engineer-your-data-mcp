# Tracking audit (drift checker): design

Status: implemented. The data contract is in [`src/tracking/types.ts`](https://github.com/h-uzefa/engineer-your-data-mcp/blob/main/ts/src/tracking/types.ts); usage and the config reference are in the [README](https://github.com/h-uzefa/engineer-your-data-mcp/blob/main/ts/README.md#tracking-audit), plan formats in [tracking-plan.md](https://github.com/h-uzefa/engineer-your-data-mcp/blob/main/ts/docs/tracking-plan.md), and extractor accuracy is measured by [`eval/`](https://github.com/h-uzefa/engineer-your-data-mcp/blob/main/ts/eval/README.md).

## Problem

Product teams decide what to track, write it into a tracking plan, and instrument it in code. Over time the three drift apart: events get renamed in code but not in the plan, properties change type, coding agents add calls nobody planned, and dashboards silently break. Vendor tools only validate the data they receive (and only for 7–14 days of history); none of them read the code, and none compare across destinations.

The audit compares **plan ↔ code ↔ data** and reports where they disagree, locally or in CI.

## Pipeline

```
code repos ──extract──▶ TrackingCall[] + RepoCoverage[] ─┐
tracking plan ─import─▶ PlannedEvent[] ──────────────────┼─▶ rules ─▶ Finding[] ─▶ suppress ─▶ report (Markdown / JSON / SARIF / MCP)
event exports ─DuckDB─▶ ObservedEvent[] ─────────────────┘            rules config, ignore,
                                                                      inline comments, baseline
```

Each input is optional. Code alone already yields hygiene findings (naming, near-duplicates, inconsistent properties, unresolved names). Adding a plan enables plan checks; adding exported event data enables data checks. Every finding gets a `fingerprint`; findings left out afterwards are counted in `AuditReport.suppressed` per mechanism, and per-repo coverage travels with the report, so a quiet report is always explainable.

## What real codebases taught us

Scanned with a throwaway inventory script over open-source SaaS repos (n8n, Appsmith, Hoppscotch, Langfuse, Chatwoot, Documenso, Infisical):

| Pattern | Example | Consequence for the extractor |
|---|---|---|
| Custom wrappers dominate | Appsmith: 427 calls to `AnalyticsUtil.logEvent`; n8n: ~1,000 calls to `telemetry.track` | Discover wrappers automatically (functions that call an SDK, transitively) and allow declaring them in config |
| Event names behind constants | n8n: a third of names are constant references; Chatwoot: all of them | Resolve `EVENTS.X` / `events.x` / enums to string values across files |
| Event name inside an object argument | Hoppscotch: `logEvent({ type: "HOPP_SAVE_REQUEST", ... })` | Support `event: { arg, property }` |
| One call, several destinations | n8n: RudderStack and PostHog | Calls carry `destinations`; destinations can declare transforms |
| Destinations rewrite properties | e.g. dropping values equal to the user id before one destination | `DestinationTransform`, so expected differences aren't reported as drift |
| Naming styles vary per codebase | n8n "Sentence case", Appsmith `SCREAMING_SNAKE_CASE`, Langfuse `namespaced:names` | Infer the dominant style and flag outliers; don't impose one |
| Computed names exist | template strings, variables | Report as `unresolved_event_name`; never guess |
| Tracking calls in tests | asserted in unit tests | Exclude tests by default |
| Some open-source editions strip tracking | Plane | An empty result is a valid result, so coverage must say what was read |
| Unrecognised wrappers fail silently | a wrapper over an SDK the audit doesn't know, or over `fetch` | Report candidate wrappers and analytics imports with no recognised call |

## Technical decisions

- **Parsing:** `oxc-parser` for JS/TS/JSX/TSX (fast, prebuilt binaries for all major platforms; the AST comes over raw transfer, a shared buffer, where the platform supports it). Vue/Svelte single-file components are handled by extracting their `<script>` blocks first; markup expressions that mention a tracking function are kept in place, so they are analysed in the component's scope at their real line: event handlers (`@click`, `v-on:`, Svelte `on:`) as block statements, and Vue bindings and directives (`:prop`, `v-bind:`, `v-if`, `v-show`...), Vue `{{ }}` interpolations and Svelte `{...}` expressions as expression statements. Other languages (Python, Ruby, Swift, Kotlin, C#...) are not read; their files are counted in coverage rather than ignored silently. They can come later behind the same `TrackingCall` contract.
- **SDKs:** sink calls are recognised by import (or by the global a browser snippet installs) for PostHog, Segment, RudderStack, Mixpanel, Amplitude, GA4 (`gtag("event", ...)`, `react-ga4`), Heap, Google Tag Manager (`dataLayer.push({ event, ... })`), Firebase (`logEvent(analytics, name, params)` from `firebase/analytics`, `analytics().logEvent(name, params)` from `@react-native-firebase/analytics`), Snowplow (`trackStructEvent` and `trackSelfDescribingEvent` from `@snowplow/*`), Braze (`logCustomEvent` from `@braze/*`) and Vercel Analytics (`track` from `@vercel/analytics`, including `/server`). Each reports its destination name (`posthog`, `segment`, `rudderstack`, `mixpanel`, `amplitude`, `ga4`, `heap`, `gtm`, `firebase`, `snowplow`, `braze`, `vercel`), which config, plan and observed sources match case-insensitively. A method name alone is never enough: `x.track(...)` is a sink only when `x` is bound to one of these SDKs. GTM counts only `dataLayer.push` objects with an `event` key and leaves out GTM's own `gtm.*` events (the snippet's `gtm.js`). Snowplow structured events have no name, so they are named by their `action`; self-describing events are named by the name part of their schema (`iglu:vendor/NAME/format/version`), with `data` as the properties.
- **Resolution:** build a per-repo symbol table of exported `const` objects, enums and string constants, then resolve member expressions at call sites. No full type-check, which would be too slow across dozens of repos. Declared types are read where they name the callee: a parameter typed `ReturnType<typeof useCapture>` (directly, through a local alias, or as a member of a destructured object type) is what that factory returns, and `capture: Client["capture"]` is that class's method. An untyped callback takes the parameter types its context declares, from the props type of a component in the same file (`captureOpen={(capture) => capture("x")}`) or the parameter type of a local function it is passed to. Receivers made by a factory are typed by what it returns, read in its own module even when it is imported: an SDK client (`getPostHog().capture`), an instance of a class (`const c = getClient(); c.track(...)`), including a module-level instance it hands out. Generic type arguments and inferred return types (a function returning another function's result) are not followed.
- **Constants from installed packages:** `node_modules` is never scanned, so a name imported from a shared package (`import { EVENTS } from "@acme/analytics-events"`) is unresolved by default. `resolvePackages` names the packages whose files may be read under each repo's `node_modules` to resolve such constants: the package's TypeScript source when it ships one (`src/`, or `.ts` next to the built file), else its built `.js`/`.mjs`, else its `.d.ts` declarations, which still hold `declare const` values and enums. They are read as text like any other source and never executed, only the named packages are read, which keeps scans fast and third-party code out, and a package whose real path leads outside the repo is not read (with a warning). The dependencies must be installed before the audit runs.
- **Conditional names:** `cond ? "A" : "B"` stays `dynamic` (it is not one name), but lists `alternatives` when every branch is known, and the rules treat the call as a call site of each. A conditional between event objects (`saved ? { event: SET } : { event: DELETED }`) lists each branch's name the same way.
- **Keys a wrapper adds:** a wrapper sending `{ ...props, source }` adds `source` to every event it sends; its call sites list it with `addedBy` (and the caller's value when the wrapper reads it from an argument). It counts as sent for required properties and its value is type-checked, but a plan that doesn't list it for each event is not told so per event, and call sites are compared for consistency on the keys they write themselves.
- **Defaults and relays:** a caller that leaves a wrapper's event argument out sends the wrapper's default (`{ eventName = "X" }` or `eventName || "X"`), reported as a reference to it. Calls that pass on events they did not build are not call sites: a whole event object made by a callback the caller supplies (`capture(transform(row))`, as in a job exporting customers' data to their own analytics project) or an event replayed from a wrapper's own queue (`this.queue.shift()`).
- **Wrapper discovery:** find SDK sink calls, take the enclosing function or method, record which parameter feeds the event name, and repeat outward until a fixed point. Declared wrappers in config override discovery.
- **Per-event helpers:** a function that sends one fixed event (`captureInviteCreated(user, props)`) is reported at its callers, where the properties are written, and at its own body only when nothing calls it. In application code this applies only when the helper's whole body is that one call and it passes a parameter on as the properties; a helper that builds its own object from its parameters stays reported at its body. In generated files any fixed-event function counts. Helpers are never matched by name alone, and a helper passed by reference (`onClick={trackX}`) is reported only at its explicit callers.
- **Files read:** in a git checkout, what `git ls-files` lists (tracked files plus untracked ones `.gitignore` doesn't exclude), so ignored build output and copies of the source are never scanned; outside git, or when git fails (with a warning), the folder is walked, honouring the `.gitignore` files in it (common syntax; global excludes and `.git/info/exclude` apply only through git). Dependency, build and generated folders (`node_modules`, `dist`, `build`, `out`, `vendor`, `coverage`, `generated`, `storybook-static`) and hidden folders are skipped unless an `include` glob names them.
- **Coverage:** extraction returns a `RepoCoverage` per repo alongside the calls: files scanned, files in unsupported languages by extension, parse failures, call sites, wrappers discovered, analytics packages imported with no recognised call (`silentAnalyticsImports`), and candidate wrappers. A candidate wrapper is a callee whose calls look like tracking (an event-like name as the first argument or in an object property such as `type`, a tracking-like function name) but reach no recognised SDK; it comes with a reason, an example location and a `suggestedWrapper` entry for the config. Candidates are suggestions, never findings: a function named `track` is not always analytics, so a person decides.
- **Observed events:** loaded into the existing DuckDB engine from vendor exports (Mixpanel, Amplitude, PostHog, Segment raw logs) or any table with named columns, and aggregated in SQL into `ObservedEvent[]`.
- **Same package:** ships inside `engineer-your-data` as MCP tools and an `audit` CLI subcommand, reusing the sandboxed engine.
- **No network:** the audit reads only the files the config names and writes only the reports asked for. It sends nothing anywhere, so it can run on proprietary code and event data. Its DuckDB engine is opened without extensions (`excel: false`, extension autoinstall off), so reading exports never downloads one.

## Partial plans

One tracking plan often covers several apps (web, mobile, backend), while a CI run audits one repo. With `planCoverage: full` (the default) every active plan entry no scanned repo sends is reported as `planned_not_in_code`, which is noise in that setup. `planCoverage: partial` turns that check off; every other plan check still runs, and `planned_not_observed` still compares the plan with exported data.

## Suppression and baselines

Four mechanisms leave findings out. Each is counted in `AuditReport.suppressed` (`byRuleConfig`, `byIgnore`, `byComment`, `byBaseline`), so a quiet report stays explainable, and the exit code only counts the findings that remain.

| Mechanism | Scope | Where |
|---|---|---|
| `rules` | A rule everywhere: `off`, or a different severity (`error`, `warning`, `info`) | Config |
| `ignore` | Findings matching every field given: `rule`, `event` and `property` (`*` for any characters), and `path`, matched against `<repo>/<file>` of the finding's call sites (`*` within a folder, `**` across folders); `reason` is shown in reports | Config |
| Inline comment | The call site the comment is on or above (the line the call starts on): `// tracking-audit-ignore` (every rule) or `// tracking-audit-ignore naming_convention, unplanned_event`; also inside `/* */` block comments | Code |
| Baseline | Findings whose `fingerprint` is in an earlier JSON report (`--baseline <report.json>`) | CLI, Action |

Inline comments are read by the extractor and carried on the call as `TrackingCall.suppress` (the rule ids, or `"*"` for all), so suppression needs no second pass over the source. A comment on a line of its own applies to the next line; a comment after code applies only to its own line. Unknown rule ids are reported as input warnings and dropped, so a comment naming no known rule silences nothing. Comments and path-scoped ignores act on call sites: a finding about individual call sites drops the silenced ones, and a finding about an event as a whole (naming, near duplicates, inconsistent properties) is left out only when every call site behind it is silenced.

A fingerprint is a hash of the rule, event, property, destination and the repo/file of the first call site (plus, where findings would otherwise share it, what tells them apart: an unresolved name's expression and callee, the repo of a mixed-styles finding, or which kind of type drift). Line numbers are deliberately left out, so a finding keeps its identity when unrelated code above it changes; moving the call to another file, renaming the event or changing the rule makes it a new finding. The first call site is taken before suppression, so silencing a call site doesn't turn a known finding into a new one. The same value is SARIF's `partialFingerprints` (key `trackingAuditFingerprint/v1`), so code scanning tracks alerts across commits the same way. A baseline report whose findings lack fingerprints (written before they existed) is rejected rather than silently matching nothing.

The JSON report is the baseline format, so adopting the audit needs no extra tooling: write a report once, commit it, and pass it with `--baseline`. The Action's `baseline: auto` does this per pull request instead: it audits the pull request's base commit, uses that report as the baseline, and reports and fails only on findings the pull request adds.

## How the drift checker ships in the npm package

The audit is not a separate tool: it is part of the `engineer-your-data` npm package and reuses its sandboxed DuckDB engine to read event exports. One pipeline (`runTrackingAudit` in `src/tracking/index.ts`) backs every surface:

| Surface | Entry point | Notes |
|---|---|---|
| CLI | `npx engineer-your-data@0.3 audit` (`src/cli.ts` dispatches to `runAuditCommand`) | Markdown, JSON or SARIF; `--baseline`; exit code 1 on findings at or above `--fail-on`, 2 on usage or config errors. `audit calls` exports the call inventory as JSON or CSV; `audit init` writes a commented starter config, creating missing folders and never overwriting |
| GitHub Action | `action.yml` at the repo root | Builds and runs the CLI from the action's own source (or a pinned npm `version`), uploads SARIF (`upload-sarif: auto` skips with a notice where code scanning is unavailable), comments on pull requests, and with `baseline: auto` reports only new findings on pull requests |
| MCP tools | `audit_tracking`, `find_tracking_calls` (`src/tools/tracking.ts`) | Paths confined to the server's workspace; session tables can be observed sources |
| Library | `import { runTrackingAudit, extractCalls, loadPlan, loadObserved, runAudit, toMarkdown, toSarif } from "engineer-your-data"` | The contract types are exported too |

The audit command first ships in the npm package at 0.3.0; 0.2.0 on npm predates it, which is why the Action builds from its own source by default instead of depending on a release, and why the docs pin commands to `@0.3` until 0.3 is the `latest` release.

In CLI mode the engine's workspace is the config file's folder, so observed exports must live below it. SARIF paths are written relative to `--sarif-root`, by default the git checkout around the working directory (the checkout, in the Action), compared through symlinks. Files of repos outside it are written relative to a base named after the repo, and a plan or config outside it by its file name, so no absolute path of the machine that ran the audit ends up in the upload. Results without call sites point at the planned event's line in the plan, or else at the config file (at the destination's line for data findings), because code scanning rejects an upload with any unlocated result. Input warnings become the run's tool execution notifications.

Very large monorepos can exceed Node's default heap; `NODE_OPTIONS=--max-old-space-size=8192` raises it, in the Action too (as `env` on the step).

## Non-goals (for now)

- Generating a tracking plan from code: vendors already give this away. (`audit calls` exports the inventory for people who want to start one.)
- Instrumenting code automatically. The audit proposes fixes; it doesn't edit application code.
- Hosting event data. Everything runs where the data already is.
