# Tracking audit (drift checker): design

Status: implemented. The data contract is in [`src/tracking/types.ts`](../src/tracking/types.ts); usage is in the [README](../README.md#tracking-audit), plan formats in [tracking-plan.md](tracking-plan.md), and extractor accuracy is measured by [`eval/`](../eval/README.md).

## Problem

Product teams decide what to track, write it into a tracking plan, and instrument it in code. Over time the three drift apart: events get renamed in code but not in the plan, properties change type, coding agents add calls nobody planned, and dashboards silently break. Vendor tools only validate the data they receive (and only for 7–14 days of history); none of them read the code, and none compare across destinations.

The audit compares **plan ↔ code ↔ data** and reports where they disagree, locally or in CI.

## Pipeline

```
code repos ──extract──▶ TrackingCall[] ─┐
tracking plan ─import─▶ PlannedEvent[] ─┼─▶ rules ─▶ Finding[] ─▶ report (Markdown / JSON / SARIF / MCP)
event exports ─DuckDB─▶ ObservedEvent[] ┘
```

Each input is optional. Code alone already yields hygiene findings (naming, near-duplicates, inconsistent properties, unresolved names). Adding a plan enables plan checks; adding exported event data enables data checks.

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
| Some open-source editions strip tracking | Plane | An empty result is a valid result |

## Technical decisions

- **Parsing:** `oxc-parser` for JS/TS/JSX/TSX (fast, prebuilt binaries for all major platforms; the AST comes over raw transfer, a shared buffer, where the platform supports it). Vue/Svelte single-file components are handled by extracting their `<script>` blocks first; markup expressions that mention a tracking function are kept in place, so they are analysed in the component's scope at their real line: event handlers (`@click`, `v-on:`, Svelte `on:`) as block statements, and Vue bindings and directives (`:prop`, `v-bind:`, `v-if`, `v-show`...), Vue `{{ }}` interpolations and Svelte `{...}` expressions as expression statements. Other languages (Ruby, Python, C#) come later, behind the same `TrackingCall` contract.
- **Resolution:** build a per-repo symbol table of exported `const` objects, enums and string constants, then resolve member expressions at call sites. No full type-check, which would be too slow across dozens of repos. Declared types are read where they name the callee: a parameter typed `ReturnType<typeof useCapture>` (directly, through a local alias, or as a member of a destructured object type) is what that factory returns, and `capture: Client["capture"]` is that class's method. An untyped callback takes the parameter types its context declares, from the props type of a component in the same file (`captureOpen={(capture) => capture("x")}`) or the parameter type of a local function it is passed to. Receivers made by a factory are typed by what it returns, read in its own module even when it is imported: an SDK client (`getPostHog().capture`), an instance of a class (`const c = getClient(); c.track(...)`), including a module-level instance it hands out. Generic type arguments and inferred return types (a function returning another function's result) are not followed.
- **Conditional names:** `cond ? "A" : "B"` stays `dynamic` (it is not one name), but lists `alternatives` when every branch is known, and the rules treat the call as a call site of each. A conditional between event objects (`saved ? { event: SET } : { event: DELETED }`) lists each branch's name the same way.
- **Keys a wrapper adds:** a wrapper sending `{ ...props, source }` adds `source` to every event it sends; its call sites list it with `addedBy` (and the caller's value when the wrapper reads it from an argument). It counts as sent for required properties and its value is type-checked, but a plan that doesn't list it for each event is not told so per event, and call sites are compared for consistency on the keys they write themselves.
- **Defaults and relays:** a caller that leaves a wrapper's event argument out sends the wrapper's default (`{ eventName = "X" }` or `eventName || "X"`), reported as a reference to it. Calls that pass on events they did not build are not call sites: a whole event object made by a callback the caller supplies (`capture(transform(row))`, as in a job exporting customers' data to their own analytics project) or an event replayed from a wrapper's own queue (`this.queue.shift()`).
- **Wrapper discovery:** find SDK sink calls (PostHog, Segment/RudderStack, Mixpanel, Amplitude, GA4 `gtag`), take the enclosing function or method, record which parameter feeds the event name, and repeat outward until a fixed point. Declared wrappers in config override discovery.
- **Observed events:** loaded into the existing DuckDB engine from vendor exports (Mixpanel, Amplitude, PostHog, Segment/RudderStack warehouse tables) and aggregated in SQL into `ObservedEvent[]`.
- **Same package:** ships inside `engineer-your-data` as MCP tools and an `audit` CLI subcommand, reusing the sandboxed engine.

## How the drift checker ships in the npm package

The audit is not a separate tool: it is part of the `engineer-your-data` npm package and reuses its sandboxed DuckDB engine to read event exports. One pipeline (`runTrackingAudit` in `src/tracking/index.ts`) backs every surface:

| Surface | Entry point | Notes |
|---|---|---|
| CLI | `npx engineer-your-data audit` (`src/cli.ts` dispatches to `runAuditCommand`) | Markdown, JSON or SARIF; exit code 1 on findings at or above `--fail-on` |
| GitHub Action | `action.yml` at the repo root | Builds and runs the CLI from the action's own source (or a pinned npm `version`), uploads SARIF, comments on pull requests |
| MCP tools | `audit_tracking`, `find_tracking_calls` (`src/tools/tracking.ts`) | Paths confined to the server's workspace; session tables can be observed sources |
| Library | `import { runTrackingAudit, extractCalls, loadPlan, loadObserved, runAudit, toMarkdown, toSarif } from "engineer-your-data"` | The contract types are exported too |

The audit command first ships in the npm package at 0.3.0; 0.2.0 on npm predates it, which is why the Action builds from its own source by default instead of depending on a release.

In CLI mode the engine's workspace is the config file's folder, so observed exports must live below it. SARIF paths are written relative to `--sarif-root`, by default the git checkout around the working directory (the checkout, in the Action), compared through symlinks. Repos, plans and configs outside it get absolute `file:` URIs. Results without call sites point at the planned event's line in the plan, or else at the config file (at the destination's line for data findings), because code scanning rejects an upload with any unlocated result. Input warnings become the run's tool execution notifications.

## Work breakdown

Independent once this contract is fixed:

1. **JS/TS extractor:** parse, wrapper discovery, constant resolution → `TrackingCall[]`.
2. **Plan importers:** YAML plan-as-code (the canonical format) plus Avo, Segment Protocols, Amplitude and Mixpanel Lexicon exports → `PlannedEvent[]`.
3. **Observed events:** export loaders and SQL aggregation → `ObservedEvent[]`.
4. **Rules engine and reports:** `Finding[]` → Markdown, JSON and SARIF (for GitHub code scanning annotations).
5. **Surfaces:** CLI (`engineer-your-data audit`), GitHub Action with PR comments, MCP tools.
6. **Evaluation harness:** run on the open-source corpus with golden expectations per repo, so accuracy (recall on call sites, resolution rate, false findings) is measured, not assumed.

## Non-goals (for now)

- Generating a tracking plan from code: vendors already give this away.
- Instrumenting code automatically. The audit proposes fixes; it doesn't edit application code.
- Hosting event data. Everything runs where the data already is.
