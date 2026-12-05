# Extractor evaluation

Measures how well the tracking-call extractor (`src/tracking/extract`) finds and resolves calls in real codebases, so accuracy is measured rather than assumed. It runs the built extractor over pinned checkouts of open-source repos and compares the result with hand-made golden labels.

Nothing here ships in the npm package (`files` is `dist` only).

| File | |
|---|---|
| `golden/<repo>.json` | Golden labels for one repo, pinned to a commit |
| `run.mjs` | Runs the extractor on the corpus and prints the scores |
| `clone-corpus.sh` | Checks out every repo at its pinned commit (validates each golden file first: its `url` and `sha` are passed to git) |
| `golden.mjs`, `metrics.mjs` | Label loading and scoring, unit-tested in `test/tracking/eval.test.ts` |

## Quick start

```bash
cd ts
npm ci && npm run build                 # run.mjs imports dist/tracking/extract
eval/clone-corpus.sh ~/eyd-corpus       # once; shallow clones, about 4 GB
EYD_CORPUS=~/eyd-corpus node eval/run.mjs --json /tmp/eyd-eval.json
```

It prints one row per repo and a `TOTAL` row with these columns (defined under [Metrics](#metrics)):

```
repo  files  golden  extracted  matched  recall  precision  names  resolved  bounded  kinds  props R  props P  seconds
```

| Option | |
|---|---|
| `repo...` | Only these repos, e.g. `node eval/run.mjs hoppscotch langfuse` |
| `--json <file>` | Also write the full report: per-repo counts and every missed, spurious, misnamed, mis-kinded call and property difference |
| `--min-recall <0-1>` | Exit 1 when total recall is below the threshold (for CI) |
| `--no-wrappers` | Run without the wrappers declared in the golden files, to measure wrapper discovery on its own |

Exit codes: `0` scored, `1` below `--min-recall`, `2` nothing could be scored (no build, `EYD_CORPUS` unset, corpus at the wrong commit, extractor not implemented, failing or returning calls that break the `TrackingCall` contract, such as absolute file paths). Before extracting anything, `run.mjs` checks that each checkout is at the labelled commit (read from its `.git`, when there is one) and that every labelled line still calls the labelled callee, so a checkout at the wrong commit fails fast instead of producing meaningless numbers.

Each repo is extracted with this config: the repo alone, `includeTests: true` (labels include calls in tests), no destinations, and the golden file's `wrappers` unless `--no-wrappers` is given.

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

Labelled by reading the code and following constants across files by hand (imports, re-exports, path aliases, enums, `as const` and `Object.freeze` objects).

| Repo | Coverage | Files | Look-alike or wrapper-only files | Calls | literal / reference / template / dynamic | In tests |
|---|---|---|---|---|---|---|
| appsmith | sample | 30 | 6 | 103 | 92 / 1 / 0 / 10 | 15 |
| chatwoot | sample | 29 | 5 | 59 | 4 / 48 / 0 / 7 | 4 |
| documenso | all | 20 | 7 | 17 | 17 / 0 / 0 / 0 | 0 |
| hoppscotch | all | 33 | 6 | 65 | 65 / 0 / 0 / 0 | 0 |
| infisical | sample | 28 | 5 | 78 | 2 / 71 / 1 / 4 | 3 |
| langfuse | sample | 29 | 9 | 68 | 49 / 1 / 3 / 15 | 0 |
| n8n | sample | 28 | 5 | 126 | 55 / 64 / 6 / 1 | 18 |
| **total** | | **197** | **43** | **516** | **284 / 185 / 10 / 37** | **40** |

`all` means every file with tracking calls (plus look-alikes); `sample` means files chosen to cover each repo's patterns: literals, constants imported across files, object-argument names, templates, dynamic names, local and shared wrappers, Vue single-file components, server-side SDK calls and tests. Plane is not included: its open-source edition has no tracking.

### Format

```jsonc
{
  "repo": "hoppscotch",                 // directory name under EYD_CORPUS
  "url": "https://github.com/hoppscotch/hoppscotch",
  "sha": "f690151d…",                   // commit the labels were made against
  "coverage": "all",                    // or "sample"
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

- **Call site**: a call that sends a named product-analytics event, either an SDK call (PostHog `capture`, Segment, RudderStack, Amplitude, Mixpanel `track`) or a call to a function that passes its argument on to one (a wrapper, including local helpers).
- **Forwarding**: when the event name inside a wrapper is exactly one of the enclosing function's parameters, and that function is called elsewhere with the name, the callers are the call sites and the forwarding call is not. A name that comes from a component prop set in JSX, a request body or a lookup stays a call site, usually `dynamic`. A template built from a parameter (`` `score:${kind}` ``) is a call site of kind `template`.
- **Not call sites**: page views without an event name (`logPageView(path)`), identify and group calls, error reporting (`captureException`), assertions and mocks in tests, event buses (`emitter.emit(...)`), and non-analytics methods that happen to be called `track` or `capture`. A page view sent as a named event (`track("$pageview")`) is a call site. A wrapper whose event name is fixed inside it (one helper per event) has its call site inside the helper.
- **line**: 1-based line where the call expression starts, i.e. the first token of the callee chain (after `void` or `await`). For a chain split across lines this is the line of its first identifier. In Vue single-file components it is the line in the `.vue` file, not in the extracted `<script>` block.
- **callee**: as written, including `?.`. Informational; matching uses it only to break ties.
- **kind**: `literal` for a string literal (or a template without interpolation); `reference` for an identifier, member chain or enum member that resolves to a constant, including n8n registry entries whose `.name` is what gets sent; `template` for a template literal with interpolation; `dynamic` for everything else: parameters, props, ternaries, `||` defaults, `let` variables, computed members such as `EVENTS[key]`, function results.
- **name**: the string actually sent when it can be determined statically, else `null` (always `null` for `template` and `dynamic`).
- **properties**: keys written in the object literal that becomes the event's properties at the call site. For object-argument calls (`logEvent({ type: "X", platform })`) every key except the one holding the event name; for shapes like `{ event, distinctId, properties: { ... } }` the keys of `properties`. Spread and computed keys are not listed, nor keys a wrapper adds (the extractor reports those with `addedBy`, and scoring leaves them out). An identifier or function result in the properties position gives `[]`.
- **Files with no calls** are look-alikes (non-analytics `track`/`capture`/`logEvent`, OpenTelemetry, error reporting, type-only files) and wrapper bodies; any call extracted there is a false positive.

### Where the labels and the extractor deliberately differ

The labels keep a call whose name comes from a component prop or a hook option set by its callers as a `dynamic` call site where it is sent (`capture(trackingEventName)` inside `ActionButton`). The extractor treats such a component or hook as a wrapper and reports its callers instead (`<ActionButton trackingEventName="prompts:new_form_open">`), with their resolved names, because that is what a tracking plan can be checked against. Neither is wrong; the scores count it against the extractor. At the pinned commits this accounts for every miss and every false positive: appsmith `TemplatesLayoutWithFilters.tsx:67` and `useOnUpgrade.ts:36` (missed) and `AuthPage.tsx:108` (the `useOnUpgrade({ logEventName })` caller, a false positive because that file is sampled), and langfuse `ActionButton.tsx:99` and `JumpToPlaygroundDropdownMenuController.tsx:156` (missed). The cost of the extractor's choice: a caller it can't link, such as an `ActionButton` rendered from a configuration array (`toolbarActions: [{ trackingEventName: ... }]`), is not reported anywhere.

### Updating labels

Labels are pinned to a commit, so they never go stale by themselves. To move a repo to a newer commit, update `sha`, re-check every labelled file, and run `node eval/run.mjs <repo>`: the pre-flight check lists every label whose line no longer holds the callee. `npx vitest run test/tracking/eval.test.ts` validates the format of all golden files.
