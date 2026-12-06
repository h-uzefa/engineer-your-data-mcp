# Evaluation

Measures two things on real codebases, so accuracy is measured rather than assumed:

1. **Call extraction** (`run.mjs`): how well the extractor (`src/tracking/extract`) finds and resolves tracking calls, scored against hand-made golden labels for pinned checkouts of open-source repos.
2. **Finding precision** (`findings.mjs`): how many of the audit's findings on those repos are real, scored against hand labels of a sample of findings.

Nothing here ships in the npm package (`files` is `dist` and `docs`).

| File | |
|---|---|
| `golden/<repo>.json` | Golden call labels for one repo, pinned to a commit |
| `findings/labels.json` | Hand labels (real, false, debatable) for sampled audit findings on the original repos |
| `run.mjs` | Runs the extractor on the corpus, first run and with declared wrappers, and prints the scores |
| `findings.mjs` | Runs the audit on the corpus and prints per-rule precision on the labelled findings |
| `clone-corpus.sh` | Checks out every repo at its pinned commit (validates each golden file first: its `url` and `sha` are passed to git) |
| `golden.mjs`, `metrics.mjs`, `precision.mjs`, `table.mjs` | Label loading, scoring and output, unit-tested in `test/tracking/eval*.test.ts` |

## Quick start

```bash
cd ts
npm ci && npm run build                          # both scripts import dist/
eval/clone-corpus.sh ~/eyd-corpus/original appsmith chatwoot documenso hoppscotch infisical langfuse n8n
eval/clone-corpus.sh ~/eyd-corpus/heldout budibase cal.diy formbricks
eval/clone-corpus.sh ~/eyd-corpus/blind2 lobehub mattermost papermark
export EYD_CORPUS="$HOME/eyd-corpus/original:$HOME/eyd-corpus/heldout:$HOME/eyd-corpus/blind2"   # ";" between folders on Windows
node eval/run.mjs --json /tmp/eyd-eval.json      # about a minute
node eval/findings.mjs                           # about 15 seconds
```

`EYD_CORPUS` lists one or more folders, separated like `PATH`; each repo must be checked out in exactly one of them, so each corpus set can live in a folder of its own (or everything in one folder: `clone-corpus.sh ~/eyd-corpus` with no repo names clones all of them there). Shallow clones take about 6 GB.

## Headline: the first run on blind round 2

A new user runs the audit without declaring anything, so the first run (no declared wrappers) is the headline, and blind round 2 is the set to quote: the only one the extractor has not been tuned on, labelled and committed before it was ever run there. Measured with the extractor at commit 18d9598: round 3 (merged at dfa6a0f) and a CommonJS parsing fix that changed no score:

| Corpus | Repos | Labelled calls | Recall | Precision | Names | Recall with declared wrappers |
|---|---|---|---|---|---|---|
| original | 7 | 516 | 86.6% | 99.8% | 100.0% | 99.0% |
| held-out round 1, no longer blind (used for tuning in round 3) | 3 | 155 | 96.8% | 100.0% | 100.0% | 96.8% |
| **blind round 2** | 3 | 146 | **63.0%** | **100.0%** | 100.0% | 90.4% |
| all | 13 | 817 | 84.3% | 99.9% | 100.0% | 97.1% |

Declared precision is 99.8%, 99.3% and 96.4% for the three sets (99.1% in all). Round 3 changed one number: budibase's first run, 27.3% to 100.0% (held-out round 1 from 60.6% to 96.8%, all from 77.5% to 84.3%), from following its layered `publishEvent` publishers to the endpoint they post to. Every other repo reads the same in both modes as at commit 1297012, the base round 3 started from, and blind round 2 reads the same as on its first run.

The original repos are the ones the extractor was developed against, so their numbers flatter it. Held-out round 1 was labelled blind (below), but round 3 was tuned on its misses, so it flatters it too; its numbers are kept to show how much that tuning moved it. What the first run misses on blind round 2:

- **lobehub, 0.0% (71.7% declared):** every event goes through the vendor's own `@lobehub/analytics` package (a manager wrapping PostHog, GA4 and X Ads, called as `track({ name, properties })`), which nothing marks as an analytics SDK, so the first run finds no call at all. The report's coverage section lists the three entry points among its candidate wrappers (`trackProductUsageEvent`, `analytics.track`, `analyticsClient.track`). With them declared, 13 calls are still missed: 11 calls of a local `emit(name, properties)` in the onboarding metrics service, missed even with `emit` declared, and two calls inside local callbacks that the extractor reports at their callers instead (see [below](#where-the-labels-and-the-extractor-deliberately-differ)); those five caller reports are the five false positives, so declared precision is 86.8%.
- **papermark, 92.0% (99.0% declared):** its client events (`useAnalytics().capture`, a hook returning a PostHog wrapper) are all found. Missed: five server events through `trackAnalytics({ event, ... })`, which forwards to Jitsu's `analytics.track`, and two Google Tag Manager events through `sendGTMEvent` from `@next/third-parties`; both are candidate wrappers in the report and found once declared. One event posted to PostHog's `/capture/` endpoint with a plain `fetch` is missed in both modes.
- **mattermost, nothing to find:** its JavaScript sends no product analytics at this commit; what is left under telemetry names is performance measurement. Its nine labelled files are look-alikes (performance marks from a module named `telemetry_actions`, performance metrics, telemetry-named hooks, a Tag Manager snippet inside a string), and nothing is extracted from them in either mode. It contributes no recall, only the absence of false positives.

The first blind score was 63.9% (92 of 144): two `sendGTMEvent` calls were missing from the papermark labels and were added after that run (see [Blind round 2](#blind-round-2)); the extractor misses both, so the correction lowered the score.

`node eval/run.mjs` prints the current numbers: one row per repo and mode (`first-run`, then `declared`), the totals of each corpus set (original, held-out round 1, blind round 2, in the order they were labelled) and of all of them, and the headline line. Columns are defined under [Metrics](#metrics).

| Option | |
|---|---|
| `repo...` | Only these repos, e.g. `node eval/run.mjs hoppscotch budibase` |
| `--json <file>` | Also write the full report: per-repo counts for both modes, totals per corpus set, and every missed, spurious, misnamed, mis-kinded call and property difference |
| `--min-recall <0-1>` | Exit 1 when the first-run recall over all repos is below the threshold; exit 2 when the selected repos have no labelled calls (`node eval/run.mjs mattermost`), since there is no recall to compare |

Exit codes: `0` scored, `1` below `--min-recall`, `2` nothing could be scored (no build, `EYD_CORPUS` unset, `--min-recall` on repos without labelled calls, a repo missing from every corpus folder or present in two, corpus at the wrong commit, extractor not implemented, failing or returning calls that break the `TrackingCall` contract, such as absolute file paths). Before extracting anything, `run.mjs` checks that each checkout is at the labelled commit (read from its `.git`, when there is one) and that every labelled line still calls the labelled callee, so a checkout at the wrong commit fails fast instead of producing meaningless numbers.

Each repo is extracted alone, with `includeTests: true` (labels include calls in tests) and no destinations: once with no wrappers declared (first run) and once with the golden file's `wrappers`. A repo that declares none is extracted once and reported in both rows.

## Metrics

Only files listed in a golden file are scored; calls the extractor finds elsewhere are ignored. A golden call matches at most one extracted call in the same file whose line is within ±1. Pairs are chosen closest line first, then same callee, then same name, and then re-paired where that matches more calls, so an extractor that reports every call one line off still matches calls on adjacent lines.

| Metric | Definition |
|---|---|
| recall | matched golden calls / golden calls |
| precision | matched extracted calls / extracted calls in scored files (look-alike files count) |
| names (`name_accuracy`) | resolved name equals the golden name / matched calls whose golden name is known |
| resolved (`resolution_rate`) | matched calls with a resolved name / matched calls |
| bounded (`bounded_rate`) | matched calls with a resolved name, or a conditional with its complete list of `alternatives` / matched calls |
| kinds (`kind_accuracy`) | event kind (`literal`, `reference`, `template`, `dynamic`) equals the golden kind / matched calls |
| props R / props P | property keys found on both sides, over golden keys / over extracted keys, across matched calls; keys a wrapper adds (`addedBy`) are not scored |

A resolved name is `event.name` of a `literal`, or of a `reference` that resolved. Templates and dynamic names never count as resolved. The JSON report also counts `guessed`: matched calls given a name although the golden name is unknowable, which the design says must not happen. Totals are micro-averaged (counts summed across repos, then divided).

## Golden labels

Labelled by reading the code and following constants across files by hand (imports, re-exports, path aliases, workspace packages, enums, `as const` and `Object.freeze` objects).

| Repo | Corpus | Coverage | Files | Look-alike or wrapper-only files | Calls | literal / reference / template / dynamic | In tests |
|---|---|---|---|---|---|---|---|
| appsmith | original | sample | 30 | 6 | 103 | 92 / 1 / 0 / 10 | 15 |
| chatwoot | original | sample | 29 | 5 | 59 | 4 / 48 / 0 / 7 | 4 |
| documenso | original | all | 20 | 7 | 17 | 17 / 0 / 0 / 0 | 0 |
| hoppscotch | original | all | 33 | 6 | 65 | 65 / 0 / 0 / 0 | 0 |
| infisical | original | sample | 28 | 5 | 78 | 2 / 71 / 1 / 4 | 3 |
| langfuse | original | sample | 29 | 9 | 68 | 49 / 1 / 3 / 15 | 0 |
| n8n | original | sample | 28 | 5 | 126 | 55 / 64 / 6 / 1 | 18 |
| budibase | held-out | sample | 26 | 9 | 77 | 0 / 75 / 0 / 2 | 0 |
| cal.diy | held-out | all | 21 | 7 | 26 | 26 / 0 / 0 / 0 | 0 |
| formbricks | held-out | sample | 41 | 9 | 52 | 40 / 9 / 0 / 3 | 0 |
| lobehub | blind2 | all | 31 | 10 | 46 | 24 / 21 / 0 / 1 | 7 |
| mattermost | blind2 | all | 9 | 9 | 0 | 0 / 0 / 0 / 0 | 0 |
| papermark | blind2 | all | 68 | 7 | 100 | 99 / 0 / 0 / 1 | 0 |
| **total** | | | **393** | **94** | **817** | **473 / 290 / 10 / 44** | **47** |

`all` means every file with tracking calls (plus look-alikes); `sample` means files chosen to cover each repo's patterns: literals, constants imported across files and packages, object-argument names, templates, dynamic names, local and shared wrappers, Vue and Svelte single-file components, server-side SDK calls, in-house pipelines and tests. Plane is not included: its open-source edition has no tracking. mattermost, which has none in its JavaScript either, is included on purpose: it was picked blind, and a repo with nothing to find still measures false positives.

### Blind round 2

lobehub, mattermost and papermark were labelled by reading their source only, before the extractor was built or run on them and without looking at any output for them; the labels were committed before the first run. Nothing in the extractor, its tests or its history refers to them. Keep them that way: a fix motivated by a miss here makes the repo part of the training set, so label a fresh blind set when that happens, as round 3 did to held-out round 1. `test/tracking/eval.test.ts` fails when anything under `src/` or `test/` (other than the eval tests) names a `blind2` repo, which also catches support for its own packages (`@lobehub/analytics`); a change that needs one moves that repo out of `blind2` first.

One correction followed the first run: the papermark labels had missed two Google Tag Manager calls (`sendGTMEvent({ event })` from `@next/third-parties`), one of them in a labelled file, which the report's candidate wrappers pointed at. The code shows they are call sites under the rules below, so they were added in a commit of their own and `sendGTMEvent` declared; the extractor misses both on the first run, so the correction lowered its score (63.9% to 63.0%). No other label was changed after the run. One extractor change followed from blind round 2's audit output, not from its scores: lobehub's Electron entry (`apps/desktop/shell/main.js`, a CommonJS file that `return`s at the top level) could not be parsed and was skipped with an input warning. Parsing such files as CommonJS is a general fix (commit 18d9598, tested on a fixture of its own); that file holds no labelled call, and every blind score reads the same before and after it. Their samples:

- **papermark** (`all`): client events through `const analytics = useAnalytics(); analytics.capture("Name", { ... })` (a hook returning a function that calls posthog-js), including `$set` keys and a ternary of two literals; server events through `trackAnalytics({ event: "Name", ... })`, which forwards its argument to Jitsu; Google Tag Manager events through `sendGTMEvent`; and an `api_request` event posted to PostHog's `/capture/` endpoint with `fetch`, a helper with the name fixed inside it. Look-alikes: the wrapper bodies, PostHog init, identify and group calls (and a commented-out `$pageview`), a page that calls `useAnalytics()` and sends nothing, and the product's own document analytics: viewers' page views, link clicks and video playback recorded to Tinybird through the app's API (`trackPageViewSafely`, `recordClickEvent`, a private `trackEvent("played")`). Dub's `track.lead` (an affiliate conversion) is not a call site.
- **lobehub** (`all`): `@lobehub/analytics` events, `track({ name, properties })`, through the module-level `analyticsClient`, the `useAnalytics()` hook's `analytics`, the server's instance, and `trackProductUsageEvent` (which checks the user's telemetry setting); names as literals, as members of local `as const` objects and as an exported constant; helpers with the name fixed inside them; a local `emit(name, properties)` whose callers are the call sites; a name read from a member of a callback's parameter (`event.name`, labelled `dynamic`); and test calls of the client and the wrapper. Look-alikes: the wrapper bodies, callers of one-helper-per-event modules, an identify call, a boot-timing beacon, `analytics.track` inside a doc comment, an Electron screenshot `capture`, and two non-analytics `track` methods. Marketplace reports (`discoverService.reportMcpEvent({ event: "click", ... })`) feed the LobeHub market's item statistics and are treated as product data, not labelled.
- **mattermost** (`all`, no calls): see the headline. The labelled files are the places most likely to be mistaken for tracking.

### Held-out round 1: no longer blind (used for tuning in round 3)

budibase, cal.diy and formbricks were labelled by reading their source only, without running the extractor or the audit on them or looking at any output for them, and the labels were committed before the first run on these repos. Round 3 was tuned on their misses, so they are no longer blind: their numbers flatter the extractor like the original set's, and blind round 2 is the honest measure. At commit 6deecb8 budibase scored 27.3% (its backend's in-house `publishEvent` pipeline, found once declared), formbricks 90.4% (a local closure passed to helpers as a callback) and cal.diy 96.2% (a Google Tag Manager push through a helper, recognised since). Round 3 brought budibase to 100.0% on the first run (dfa6a0f); formbricks still misses the closure. Their samples:

- **cal.diy** (`all`): every PostHog call in the web app and packages, plus a Google Tag Manager event sent through a local helper. Look-alikes: a survey-trigger SDK call, an embed event bus, affiliate conversions sent through an installed app's API, a page-view collector config, a commented-out telemetry call and error reporting.
- **formbricks** (`sample`, 32 of about 60 files with calls): server events through `capturePostHogEvent` (name in the second argument, a local properties object, a ternary, a computed member of a `Record`, constants from a shared module), client events through `posthog.capture` and two client wrappers, workflow events through `trackWorkflowEvent` with `as const` constants, and a closure passed as a callback. Look-alikes: the product's own SDK `track`, identify and group calls, LLM and MCP tracing, and a method named `capture` that collects answers.
- **budibase** (`sample`): 9 of the 29 backend publisher modules (`publishEvent(Event.X, properties)`, with `Event` an enum in the shared types package), the builder's `analytics.captureEvent` calls through a class wrapping PostHog (including Svelte components and ternaries of constants), and the CLI's PostHog events (one constant re-exported from the types package whose value is an enum member). Look-alikes: the HTTP sink every event passes through, controllers calling one-helper-per-event publishers, a request type the server maps to a publisher, and feature flags.

### Format

```jsonc
{
  "repo": "hoppscotch",                 // directory name under a corpus folder
  "url": "https://github.com/hoppscotch/hoppscotch",
  "sha": "f690151d…",                   // commit the labels were made against
  "coverage": "all",                    // or "sample"
  "corpus": "heldout",                  // optional: the set it belongs to ("heldout", "blind2"); left out for the original repos
  "wrappers": [                         // what a user of this repo would declare (AuditConfig.wrappers)
    { "callee": "platform.analytics?.logEvent", "event": { "arg": 0, "property": "type" }, "properties": { "arg": 0 } }
  ],
  "files": [
    {
      "file": "packages/hoppscotch-common/src/components/http/Request.vue",
      "calls": [
        { "line": 359, "callee": "platform.analytics?.logEvent", "kind": "literal",
          "name": "HOPP_REQUEST_RUN", "properties": ["platform", "strategy", "workspaceType"] }
      ]
    },
    { "file": "packages/hoppscotch-common/src/modules/router.ts", "note": "page view, not a named event", "calls": [] }
  ]
}
```

No source code is copied into the labels; `note` fields describe a pattern in words.

### Labelling rules

- **Call site**: a call that sends a named product-analytics event, either an SDK call (PostHog `capture`, Segment, RudderStack, Amplitude, Mixpanel `track`, GA4 `gtag`, Google Tag Manager `dataLayer.push({ event })` or `sendGTMEvent({ event })`) or a call to a function that passes its argument on to one (a wrapper, including local helpers and in-house pipelines that post events to the vendor's own analytics endpoint, such as budibase's `publishEvent`). An HTTP request that posts a named event straight to an analytics API (papermark's `fetch` to PostHog's `/capture/`) is a call site too.
- **Forwarding**: when the event name inside a wrapper is exactly one of the enclosing function's parameters, and that function is called elsewhere with the name, the callers are the call sites and the forwarding call is not. A name that comes from a component prop set in JSX, a request body or a lookup stays a call site, usually `dynamic`. A template built from a parameter (`` `score:${kind}` ``) is a call site of kind `template`.
- **Not call sites**: page views without an event name (`logPageView(path)`), identify and group calls, error reporting (`captureException`), assertions and mocks in tests, event buses (`emitter.emit(...)`), survey-trigger actions of a survey SDK (`formbricks.track(action)`), affiliate conversions (`dub.track.lead`), the product's own data about its users' content (papermark's document page views and video playback, lobehub's marketplace item reports), and non-analytics methods that happen to be called `track` or `capture`. A page view sent as a named event (`track("$pageview")`) is a call site. A wrapper whose event name is fixed inside it (one helper per event) has its call site inside the helper, and calls of the helper are not call sites.
- **line**: 1-based line where the call expression starts, i.e. the first token of the callee chain (after `void`, `await` or `return`). For a chain split across lines this is the line of its first identifier. In Vue and Svelte single-file components it is the line in the component file, not in the extracted `<script>` block.
- **callee**: as written, including `?.`. Informational; matching uses it only to break ties.
- **kind**: `literal` for a string literal (or a template without interpolation); `reference` for an identifier, member chain or enum member that resolves to a constant, including n8n registry entries whose `.name` is what gets sent; `template` for a template literal with interpolation; `dynamic` for everything else: parameters, props, ternaries, `||` defaults, `let` variables, computed members such as `EVENTS[key]`, function results.
- **name**: the string actually sent when it can be determined statically, else `null` (always `null` for `template` and `dynamic`).
- **properties**: keys written in the object literal that becomes the event's properties at the call site. For object-argument calls (`logEvent({ type: "X", platform })`) every key except the one holding the event name; for shapes like `{ event, distinctId, properties: { ... } }` the keys of `properties`. Spread and computed keys are not listed, nor keys a wrapper adds (the extractor reports those with `addedBy`, and scoring leaves them out). An identifier or function result in the properties position gives `[]`.
- **Files with no calls** are look-alikes (non-analytics `track`/`capture`/`logEvent`, OpenTelemetry, error reporting, type-only files) and wrapper bodies; any call extracted there is a false positive.

### Where the labels and the extractor deliberately differ

- **Component props and hook options.** The labels keep a call whose name comes from a component prop or a hook option set by its callers as a `dynamic` call site where it is sent (`capture(trackingEventName)` inside `ActionButton`). The extractor treats such a component or hook as a wrapper and reports its callers instead (`<ActionButton trackingEventName="prompts:new_form_open">`), with their resolved names, because that is what a tracking plan can be checked against. Neither is wrong; the scores count it against the extractor. At the pinned commits this accounts for every miss and every false positive in the original repos with declared wrappers except the one-call helper below: appsmith `TemplatesLayoutWithFilters.tsx:67` and `useOnUpgrade.ts:36` (missed) and `AuthPage.tsx:108` (the `useOnUpgrade({ logEventName })` caller, a false positive because that file is sampled), and langfuse `ActionButton.tsx:99` and `JumpToPlaygroundDropdownMenuController.tsx:156` (missed). The cost of the extractor's choice: a caller it can't link, such as an `ActionButton` rendered from a configuration array (`toolbarActions: [{ trackingEventName: ... }]`), is not reported anywhere.
- **One-call helpers.** The labels put a helper per event (one helper per fixed event name) at the sink call inside it. The extractor reports such a helper at its callers when its whole body is that one call passing a parameter on as the properties, because the properties are written at the caller (in generated files any fixed-event function counts); it reports the body only when nothing calls it. At the pinned commits this is one label: langfuse `memberInviteEvents.ts:71` (in `captureInviteCreated`) is missed in both modes and reported at `inviteOrganizationMember.ts:197`, an unsampled file. Helpers that build their own object (`memberInviteEvents.ts:83`, `:98`) stay at their body, as labelled. In blind round 2 a local callback counts too: lobehub `Carousel.tsx:149` (`trackCtaClick(extra)` spreads its parameter into the properties) is missed with declared wrappers and reported at its two callers, two false positives because that file is sampled.
- **A name read from a member of a parameter.** The forwarding rule moves a call site to the callers only when the name is exactly a parameter; lobehub's `IdleCacheNotice` sends `event.name` from a local `track(event)` callback whose callers pass members of an `as const` object, so the label is one `dynamic` call where it is sent (`index.tsx:91`). The extractor reports the three callers with their resolved names instead (missed once, three false positives, with declared wrappers).
- **A local properties object.** For `const properties = { a, b }; publishEvent(X, properties)` the labels list `[]` (an identifier), while the extractor follows the local object and reports `a` and `b`, which are sent. This lowers props P wherever the pattern is common: n8n (87.3%), formbricks (`operations.ts:207`, `:209`), lobehub (`createAgentModalAnalytics.ts:73`) and above all budibase, whose every publisher builds its properties that way (26.8% with declared wrappers).

### Updating labels

Labels are pinned to a commit, so they never go stale by themselves. To move a repo to a newer commit, update `sha`, re-check every labelled file, and run `node eval/run.mjs <repo>`: the pre-flight check lists every label whose line no longer holds the callee. `npx vitest run test/tracking/eval.test.ts` validates the format of all golden files. Don't change a label to match the extractor's output; change it only when the code shows it is wrong, and say why in the commit.

## Finding precision

`node eval/findings.mjs` runs the built audit (`runTrackingAudit` from `dist/`) over the seven original repos with the config a new user would start from: code only (no plan, no event data), no declared wrappers, tests excluded, each repo its own `group` so names are never compared across products. Opt-in rules are switched on (`rules: { inconsistent_properties: info }`), so their precision is still measured; a new user's first run does not report them. The config is written to a temporary folder outside the checkouts. It then matches every finding against `findings/labels.json` and prints, per rule, how many findings fired, how many are labelled, and of those how many are real, false or debatable:

| Rule | Fired | Labelled | Real | False | Debatable | Precision | Debatable counted as real |
|---|---|---|---|---|---|---|---|
| inconsistent_properties (opt-in) | 80 | 36 | 19 | 0 | 17 | 52.8% | 100.0% |
| naming_convention | 49 | 40 | 36 | 1 | 3 | 90.0% | 97.5% |
| near_duplicate_names | 2 | 1 | 1 | 0 | 0 | 100.0% | 100.0% |
| unresolved_event_name | 24 | 24 | 19 | 2 | 3 | 79.2% | 91.7% |

Measured with the audit after round 3 was merged, with no stale labels; 54 of the 155 findings are unlabelled (44 `inconsistent_properties`, 9 `naming_convention`, 1 `near_duplicate_names`), past the 40 sampled per rule. Two findings are new in round 3, both in n8n's developer-metrics script, which the extractor now reads because it posts to an analytics endpoint: an `unresolved_event_name` (the name comes from an environment variable), labelled real, and a `naming_convention` on `dev:cli_command`, unlabelled because that rule already has 40 labels. Round 3 also made `inconsistent_properties` count the keys a wrapper adds as sent by its calls, which removed its 4 false findings (their labels were deleted as stale), and turned it off by default: about half of what it reports is intended, which is short of a default-on rule. Before round 3 it fired 85 times, 47.5% strict and 90.0% lenient on 40 labels (at be81a79 and 1297012; at 6deecb8, 46 `naming_convention` and 1 `near_duplicate_names` fired). Precision is real / labelled, and the last column (`lenient` in the output) counts debatable findings as real; the per-rule rows are the estimates (the total that `findings.mjs` also prints mixes rules sampled at different rates).

**What the labels mean.** Each sampled finding was checked against the code at its call sites (and, for property findings, at every call site of the event):

- **real**: what the finding says is true of the code, and it is the kind of problem the rule exists to surface (a name off the repo's style, the same action under two names, a property missing where it would mean something, a name nobody can check statically).
- **false**: what the finding says is not true of what is sent, or the name is known statically after all.
- **debatable**: true, but most reviewers would call it intended: error details only on the failure path, step- or kind-specific fields, a separate telemetry stream with its own convention, a name that is one of two literals.

An unresolved name is judged against what the extractor's contract promises (`EventNameRef` in `src/tracking/types.ts`): a conditional whose branches are all strings or constants must come with its `alternatives`, so `unresolved_event_name` on a ternary between two constants is **false**; a lookup in a constant map (`NOTICE_EVENT[threshold]`, `event_map[type]`) is outside it, like `dynamic` in the golden labels, so it is **real** even when the map is small.

The false findings at the pinned commits: two `unresolved_event_name` on a ternary between two n8n registry constants, whose names are known; one `naming_convention` on `1_CLICK_BINDING_SUCCESS`, upper-case words joined by underscores that the style check rejects for its leading digit. (Before round 3, also four `inconsistent_properties` where some call sites go through a wrapper that adds the very keys other sites write directly, infisical's `emitAgentVaultTelemetry`, `emitTelemetry` and `trackPaywall`; the rule now counts those keys.)

**How labels are keyed.** A label names a finding by `rule`, `event`, `property` and `path`, the `<repo>/<file>` of its first call site, never by line, so labels survive unrelated edits. Findings without an event (an unresolved name, a repo mixing styles) also carry `subject`, the code spans of their message (for an unresolved name, the expression and the callee), so two of them in one file stay apart. A label that matches no finding any more is reported as stale: the finding was fixed, or its key changed (a reworded message changes `subject`).

**Sampling.** Up to 40 findings per rule, taken round-robin across repos so no repo dominates, and within a repo in key order (`sampleFindings` in `precision.mjs`); at commit 6deecb8 the labelled findings are exactly that sample. To label after the code changes, run `node eval/findings.mjs --sample /tmp/to-label.json`: it writes the unlabelled findings that would top each rule up to 40, each with its message and call sites; read the code, set `label` (and a short `note` when it isn't obvious), drop `message` and `calls`, and add the entries to `labels.json`. `--json <file>` writes every finding with its label, or `null`.

**After a rule change.** Existing labels stay as they are unless the code shows one was wrong. Run `node eval/findings.mjs` and deal with what changed:

- **Stale labels.** Look the finding up in `--json` output from before and after the change. If the rule rightly no longer reports it, delete the label. If only its key moved (a reworded message, another first call site), move the label to the new key when the finding still says the same thing about the same code; otherwise label it afresh.
- **New findings.** `--sample` only tops each rule back up to 40 live labels, and a rule keeps at most 40 (`test/tracking/eval-findings.test.ts` checks it), so the findings a change adds to a rule that already has 40 go unmeasured; say so in the commit. Below 40, label them from `--json` (findings of that rule whose label is `null`, or a round-robin sample when there are many), and say in the commit which change produced them, since the rule's precision then mixes two samples.
- **How to judge.** From the code at the finding's call sites, by the definitions above, never by what the change was meant to do or by how the label moves the score.

Exit codes: `0` measured, `2` nothing could be measured (no build, `EYD_CORPUS` unset, a checkout missing or at another commit, invalid labels).

## What the numbers cover, and what they don't

- **Sampled files.** Extraction is scored only on labelled files; `sample` repos have more call sites than are labelled, and a miss in an unlabelled file is invisible. Finding precision is estimated from a sample of up to 40 findings per rule, and recall of findings (problems the audit should have reported but didn't) is not measured at all.
- **JS and TS only.** Every labelled repo is JavaScript or TypeScript (with Vue and Svelte components); backends in other languages (chatwoot's Ruby, for one) are not labelled, and the extractor does not read them.
- **Code-only rules.** Without a tracking plan or exported event data only the four hygiene rules fire. The plan and data rules (`unplanned_event`, `property_missing`, `observed_not_in_code`, ...) are only tested on synthetic plans and exports in the unit tests: these repos publish neither, and a plan made up for them would measure the made-up plan. Their real-world precision rests on the extraction numbers above (a wrong name becomes a wrong plan finding).
- **First-run config, original repos.** Findings are measured on the seven original repos only, without declared wrappers and without tests; hoppscotch, whose events the first run misses, contributes almost none.
- **One labeller.** Labels were made by one reader; `debatable` exists because "intended or not" is a judgement, which is why both strict and lenient precision are reported.
- **Original repos flatter the extractor**, and so does held-out round 1, since round 3 was tuned on its misses; the blind round 2 numbers are the ones to quote, and they cover three repos, one of which (mattermost) has nothing to find.
