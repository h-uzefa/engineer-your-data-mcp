// @ts-check
/**
 * Accuracy of extracted tracking calls against golden labels. Pure: no I/O.
 *
 * Only files listed in the golden set are scored. A golden call matches at
 * most one extracted call in the same file whose line is within
 * LINE_TOLERANCE; closer lines win, then an equal callee, then an equal name.
 */

/** @typedef {import("../src/tracking/types.js").TrackingCall} TrackingCall */
/** @typedef {import("../src/tracking/types.js").EventNameRef} EventNameRef */
/** @typedef {import("./golden.mjs").Golden} Golden */
/** @typedef {import("./golden.mjs").GoldenCall} GoldenCall */

/** Extractors may report the line of the callee or of a wrapped first argument. */
export const LINE_TOLERANCE = 1;

/**
 * @typedef {object} Counts
 * @property {number} files Sampled files.
 * @property {number} golden Golden calls.
 * @property {number} extracted Extracted calls located in sampled files.
 * @property {number} matched
 * @property {number} named Matched calls whose golden name is known.
 * @property {number} namesCorrect Of those, how many resolved to that exact name.
 * @property {number} resolved Matched calls the extractor gave a name.
 * @property {number} bounded Matched calls with a name or, for a conditional, the full list of names it can send.
 * @property {number} guessed Matched calls with a name although the golden name is unknowable.
 * @property {number} kindsCorrect Matched calls with the golden event kind.
 * @property {number} goldenProperties Property keys on matched golden calls.
 * @property {number} extractedProperties Property keys on matched extracted calls.
 * @property {number} propertiesCorrect Keys present on both.
 */

/**
 * @typedef {object} Metrics Ratios; null when the denominator is zero.
 * @property {number | null} recall Golden calls found.
 * @property {number | null} precision Extracted calls in sampled files that match a golden call.
 * @property {number | null} name_accuracy Resolved name equals the golden name, among matched calls with a known name.
 * @property {number | null} resolution_rate Matched calls with a resolved name.
 * @property {number | null} bounded_rate Matched calls with a resolved name or a complete list of alternatives.
 * @property {number | null} kind_accuracy Matched calls with the golden event kind.
 * @property {number | null} property_recall
 * @property {number | null} property_precision
 */

/**
 * @typedef {object} RepoResult
 * @property {string} repo
 * @property {Counts} counts
 * @property {Metrics} metrics
 * @property {{ file: string, line: number, callee: string, kind: string, name: string | null }[]} missed
 * @property {{ file: string, line: number, callee: string, event: EventNameRef }[]} spurious
 * @property {{ file: string, line: number, expected: string, actual: string | null }[]} wrongNames
 * @property {{ file: string, line: number, expected: string, actual: string }[]} wrongKinds
 * @property {{ file: string, line: number, missing: string[], extra: string[] }[]} wrongProperties
 */

/**
 * The name an extracted call resolved to, if any. Templates and dynamic names
 * never count as resolved, even when a pattern is known.
 * @param {EventNameRef} event
 * @returns {string | null}
 */
export function resolvedName(event) {
  if (event.kind === "literal") return event.name;
  if (event.kind === "reference") return event.name ?? null;
  return null;
}

/** @param {string} file */
const normalizePath = (file) => file.replaceAll("\\", "/").replace(/^\.\//, "");

/** @param {unknown} value */
const isOptionalString = (value) => value === undefined || typeof value === "string";

/**
 * Check extractor output before scoring. The extractor is a separate module,
 * and a contract break would otherwise score silently wrong: absolute paths
 * match no golden file (recall 0 for no visible reason), and a literal
 * without a name would count as resolved.
 * @param {unknown} value What extractCalls returned.
 * @param {string} repo Used in error messages.
 * @returns {TrackingCall[]}
 */
export function checkExtracted(value, repo) {
  if (!Array.isArray(value)) throw new Error(`${repo}: extractCalls returned ${typeof value}, expected an array`);
  for (const [i, call] of value.entries()) {
    const file = call?.location?.file;
    if (typeof file === "string") {
      const parts = normalizePath(file).split("/");
      if (file.startsWith("/") || /^[A-Za-z]:/.test(file) || parts.includes("..")) {
        throw new Error(`${repo}: call ${i} has file "${file}"; locations must be relative to the repo root`);
      }
    }
    const event = call?.event;
    const eventOk =
      (event?.kind === "literal" && typeof event.name === "string") ||
      (event?.kind === "reference" && typeof event.expression === "string" && isOptionalString(event.name)) ||
      (event?.kind === "template" && typeof event.expression === "string") ||
      (event?.kind === "dynamic" && typeof event.expression === "string");
    const ok =
      typeof file === "string" &&
      Number.isInteger(call.location.line) &&
      typeof call.callee === "string" &&
      eventOk &&
      Array.isArray(call.properties) &&
      call.properties.every((/** @type {{ name?: unknown }} */ p) => typeof p?.name === "string");
    if (!ok) {
      throw new Error(`${repo}: call ${i} does not fit the TrackingCall contract: ${JSON.stringify(call)?.slice(0, 300)}`);
    }
  }
  return value;
}
/** @param {string} callee */
const normalizeCallee = (callee) => callee.replace(/\s+/g, "").replaceAll("?.", ".");

/** @returns {Counts} */
const zeroCounts = () => ({
  files: 0,
  golden: 0,
  extracted: 0,
  matched: 0,
  named: 0,
  namesCorrect: 0,
  resolved: 0,
  bounded: 0,
  guessed: 0,
  kindsCorrect: 0,
  goldenProperties: 0,
  extractedProperties: 0,
  propertiesCorrect: 0,
});

/**
 * Pair golden and extracted calls of one file, one-to-one. Pairs are taken
 * greedily in order of preference, then augmenting paths re-pair calls so no
 * golden call is left unmatched while a re-pairing could match it: an
 * extractor that reports every line one off still matches calls on adjacent
 * lines.
 * @param {GoldenCall[]} expected
 * @param {TrackingCall[]} actual
 * @returns {[number, number][]} Index pairs [golden, extracted].
 */
function matchFile(expected, actual) {
  const candidates = [];
  for (const [gi, g] of expected.entries()) {
    for (const [ai, a] of actual.entries()) {
      const distance = Math.abs(a.location.line - g.line);
      if (distance > LINE_TOLERANCE) continue;
      const calleeDiffers = normalizeCallee(a.callee) === normalizeCallee(g.callee) ? 0 : 1;
      const nameDiffers = resolvedName(a.event) === g.name ? 0 : 1;
      candidates.push({ gi, ai, distance, calleeDiffers, nameDiffers });
    }
  }
  candidates.sort(
    (x, y) =>
      x.distance - y.distance ||
      x.calleeDiffers - y.calleeDiffers ||
      x.nameDiffers - y.nameDiffers ||
      x.gi - y.gi ||
      x.ai - y.ai,
  );
  /** @type {Map<number, number>} golden index → extracted index */
  const goldenTo = new Map();
  /** @type {Map<number, number>} extracted index → golden index */
  const actualTo = new Map();
  /** @type {Map<number, number[]>} each golden call's candidates, best first */
  const options = new Map();
  for (const { gi, ai } of candidates) {
    const list = options.get(gi);
    if (list) list.push(ai);
    else options.set(gi, [ai]);
    if (goldenTo.has(gi) || actualTo.has(ai)) continue;
    goldenTo.set(gi, ai);
    actualTo.set(ai, gi);
  }

  /**
   * Kuhn's augmenting path: give `gi` an extracted call, moving the current
   * owner of a taken call to another of its candidates if it has one.
   * @param {number} gi
   * @param {Set<number>} visited
   * @returns {boolean}
   */
  const augment = (gi, visited) => {
    for (const ai of options.get(gi) ?? []) {
      if (visited.has(ai)) continue;
      visited.add(ai);
      const owner = actualTo.get(ai);
      if (owner === undefined || augment(owner, visited)) {
        goldenTo.set(gi, ai);
        actualTo.set(ai, gi);
        return true;
      }
    }
    return false;
  };
  for (const gi of options.keys()) {
    if (!goldenTo.has(gi)) augment(gi, new Set());
  }

  // Golden order keeps the per-call details readable.
  return [...goldenTo.entries()].sort((x, y) => x[0] - y[0]);
}

/**
 * Score one repo's extracted calls against its golden labels.
 * @param {Golden} golden
 * @param {TrackingCall[]} calls Everything the extractor returned for the repo; calls outside sampled files are ignored.
 * @returns {RepoResult}
 */
export function evaluateRepo(golden, calls) {
  /** @type {Map<string, TrackingCall[]>} */
  const byFile = new Map(golden.files.map((f) => [f.file, []]));
  for (const call of calls) {
    byFile.get(normalizePath(call.location.file))?.push(call);
  }

  const counts = zeroCounts();
  /** @type {Omit<RepoResult, "metrics">} */
  const result = {
    repo: golden.repo,
    counts,
    missed: [],
    spurious: [],
    wrongNames: [],
    wrongKinds: [],
    wrongProperties: [],
  };

  for (const { file, calls: expected } of golden.files) {
    const actual = byFile.get(file) ?? [];
    counts.files++;
    counts.golden += expected.length;
    counts.extracted += actual.length;
    const pairs = matchFile(expected, actual);
    const matchedGolden = new Set(pairs.map(([gi]) => gi));
    const matchedActual = new Set(pairs.map(([, ai]) => ai));

    for (const [gi, ai] of pairs) {
      const g = /** @type {GoldenCall} */ (expected[gi]);
      const a = /** @type {TrackingCall} */ (actual[ai]);
      const line = g.line;
      const name = resolvedName(a.event);
      counts.matched++;
      if (name !== null) counts.resolved++;
      if (name !== null || (a.event.kind === "dynamic" && a.event.alternatives?.length)) counts.bounded++;
      if (g.name !== null) {
        counts.named++;
        if (name === g.name) counts.namesCorrect++;
        else result.wrongNames.push({ file, line, expected: g.name, actual: name });
      } else if (name !== null) {
        counts.guessed++;
      }
      if (a.event.kind === g.kind) counts.kindsCorrect++;
      else result.wrongKinds.push({ file, line, expected: g.kind, actual: a.event.kind });

      const goldenProps = new Set(g.properties);
      // Labels list the keys written at the call site, not those a wrapper adds (`addedBy`).
      const actualProps = new Set(a.properties.filter((p) => !p.addedBy).map((p) => p.name));
      const missing = [...goldenProps].filter((p) => !actualProps.has(p));
      const extra = [...actualProps].filter((p) => !goldenProps.has(p));
      counts.goldenProperties += goldenProps.size;
      counts.extractedProperties += actualProps.size;
      counts.propertiesCorrect += goldenProps.size - missing.length;
      if (missing.length || extra.length) result.wrongProperties.push({ file, line, missing, extra });
    }

    for (const [gi, g] of expected.entries()) {
      if (!matchedGolden.has(gi)) {
        result.missed.push({ file, line: g.line, callee: g.callee, kind: g.kind, name: g.name });
      }
    }
    for (const [ai, a] of actual.entries()) {
      if (!matchedActual.has(ai)) {
        result.spurious.push({ file, line: a.location.line, callee: a.callee, event: a.event });
      }
    }
  }

  return { ...result, metrics: ratios(counts) };
}

/**
 * @param {number} numerator
 * @param {number} denominator
 */
const ratio = (numerator, denominator) => (denominator === 0 ? null : numerator / denominator);

/**
 * @param {Counts} c
 * @returns {Metrics}
 */
export function ratios(c) {
  return {
    recall: ratio(c.matched, c.golden),
    precision: ratio(c.matched, c.extracted),
    name_accuracy: ratio(c.namesCorrect, c.named),
    resolution_rate: ratio(c.resolved, c.matched),
    bounded_rate: ratio(c.bounded, c.matched),
    kind_accuracy: ratio(c.kindsCorrect, c.matched),
    property_recall: ratio(c.propertiesCorrect, c.goldenProperties),
    property_precision: ratio(c.propertiesCorrect, c.extractedProperties),
  };
}

/**
 * Micro-averaged totals: counts are summed before dividing, so repos with
 * more labelled calls weigh more.
 * @param {Pick<RepoResult, "counts">[]} results
 * @returns {{ counts: Counts, metrics: Metrics }}
 */
export function total(results) {
  const counts = zeroCounts();
  for (const { counts: c } of results) {
    for (const key of /** @type {(keyof Counts)[]} */ (Object.keys(counts))) counts[key] += c[key];
  }
  return { counts, metrics: ratios(counts) };
}

/**
 * Totals for each corpus set (the original repos, the held-out ones) and over
 * all of them. Sets keep the order they first appear in.
 * @param {(Pick<RepoResult, "counts"> & { corpus: string })[]} results
 * @returns {{ sets: { corpus: string, counts: Counts, metrics: Metrics }[], all: { counts: Counts, metrics: Metrics } }}
 */
export function totalsByCorpus(results) {
  const names = [...new Set(results.map((r) => r.corpus))];
  return {
    sets: names.map((corpus) => ({ corpus, ...total(results.filter((r) => r.corpus === corpus)) })),
    all: total(results),
  };
}
