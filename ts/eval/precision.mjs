// @ts-check
/**
 * Precision of audit findings against hand labels. Pure: no I/O.
 *
 * A label names a finding by rule, event, property and the "<repo>/<file>" of
 * its first call site, never by line, so labels survive unrelated edits.
 * Findings without an event (an unresolved name, a repo mixing styles) also
 * carry a `subject`: the code spans of their message, such as the unresolved
 * expression, so two of them in one file stay apart.
 */

/** @typedef {import("../src/tracking/types.js").Finding} Finding */
/** @typedef {"real" | "false" | "debatable"} Verdict */

/**
 * @typedef {object} FindingKey
 * @property {string} rule
 * @property {string} [event]
 * @property {string} [property]
 * @property {string} [subject] Only for findings without an event.
 * @property {string} path "<repo>/<file>" of the first call site; "" when the finding has none.
 */

/** @typedef {FindingKey & { label: Verdict, note?: string }} Label */

/**
 * @typedef {object} LabelSet
 * @property {{ repo: string, sha: string }[]} repos The checkouts the labels were made against.
 * @property {Label[]} labels
 */

/**
 * @typedef {object} RulePrecision
 * @property {string} rule
 * @property {number} fired Findings of this rule in the run.
 * @property {number} labelled Of those, how many match a label.
 * @property {number} real
 * @property {number} false
 * @property {number} debatable
 * @property {number | null} precision real / labelled: debatable findings count against it.
 * @property {number | null} lenient (real + debatable) / labelled.
 * @property {number} stale Labels of this rule that match no finding any more.
 */

export const VERDICTS = /** @type {const} */ (["real", "false", "debatable"]);
/** Findings to label per rule, spread across repos. */
export const SAMPLE_PER_RULE = 40;

const KEY_FIELDS = ["rule", "event", "property", "subject", "path"];
const LABEL_FIELDS = [...KEY_FIELDS, "label", "note"];

/**
 * The contents of the Markdown code spans in `text`, as the report writes
 * them: a run of backticks, the text, the same run (one space of padding is
 * dropped when the text itself holds backticks).
 * @param {string} text
 * @returns {string[]}
 */
export function codeSpans(text) {
  const spans = [];
  const re = /(`+)([\s\S]*?[^`])\1(?!`)/g;
  for (const match of text.matchAll(re)) {
    const inner = /** @type {string} */ (match[2]);
    spans.push(/^ [\s\S]* $/.test(inner) && inner.includes("`") ? inner.slice(1, -1) : inner);
  }
  return spans;
}

/**
 * @param {Finding} finding
 * @returns {FindingKey}
 */
export function findingKey(finding) {
  const first = finding.evidence.calls?.[0];
  /** @type {FindingKey} */
  const key = { rule: finding.rule, path: first ? `${first.repo}/${first.file}` : "" };
  if (finding.event !== undefined) key.event = finding.event;
  if (finding.property !== undefined) key.property = finding.property;
  if (finding.event === undefined) {
    const subject = codeSpans(finding.message).join(" ");
    if (subject) key.subject = subject;
  }
  return key;
}

/**
 * One string per key, for maps and comparisons.
 * @param {FindingKey} key
 */
export const keyString = (key) => JSON.stringify([key.rule, key.event ?? "", key.property ?? "", key.subject ?? "", key.path]);

/** @param {FindingKey} key */
const repoOf = (key) => key.path.split("/")[0] ?? "";

/** Code-unit order, the same on every machine (unlike localeCompare). @param {string} a @param {string} b */
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {unknown} value */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/** @param {unknown} value */
const isText = (value) => typeof value === "string" && value !== "";

/**
 * Validate parsed labels.json. Labels are hand-written, so every field is
 * checked, unknown fields are refused and errors name the exact path.
 * @param {unknown} value
 * @param {string} source Used in error messages.
 * @returns {LabelSet}
 */
export function parseLabels(value, source) {
  /** @param {string} where @param {string} message @returns {never} */
  const fail = (where, message) => {
    throw new Error(`${source}: ${where} ${message}`);
  };
  if (!isObject(value)) fail("root", "must be an object");
  const set = /** @type {Record<string, unknown>} */ (value);
  if (!Array.isArray(set.repos) || set.repos.length === 0) fail("repos", "must be a non-empty array");
  /** @type {Set<string>} */
  const repos = new Set();
  /** @type {unknown[]} */ (set.repos).forEach((r, i) => {
    const repo = /** @type {Record<string, unknown>} */ (r);
    if (!isObject(r)) fail(`repos[${i}]`, "must be an object");
    if (typeof repo.repo !== "string" || !/^[\w.-]+$/.test(repo.repo) || repo.repo.startsWith(".")) {
      fail(`repos[${i}].repo`, "must be a plain directory name");
    }
    if (typeof repo.sha !== "string" || !/^[0-9a-f]{40}$/.test(repo.sha)) fail(`repos[${i}].sha`, "must be a full 40-character commit sha");
    // Each one becomes a repo of the audit config, where names must be unique.
    const name = /** @type {string} */ (repo.repo);
    if (repos.has(name)) fail(`repos[${i}].repo`, `lists ${name} again`);
    repos.add(name);
  });
  if (!Array.isArray(set.labels)) fail("labels", "must be an array");
  const seen = new Set();
  /** @type {unknown[]} */ (set.labels).forEach((l, i) => {
    const where = `labels[${i}]`;
    if (!isObject(l)) fail(where, "must be an object");
    const label = /** @type {Record<string, unknown>} */ (l);
    for (const field of Object.keys(label)) {
      if (!LABEL_FIELDS.includes(field)) fail(`${where}.${field}`, `is not a label field (${LABEL_FIELDS.join(", ")})`);
    }
    if (typeof label.rule !== "string" || !/^[a-z_]+$/.test(label.rule)) fail(`${where}.rule`, "must be a rule name");
    for (const field of ["event", "property", "subject", "note"]) {
      if (label[field] !== undefined && !isText(label[field])) fail(`${where}.${field}`, "must be a non-empty string");
    }
    if (label.subject !== undefined && label.event !== undefined) fail(`${where}.subject`, "is only for findings without an event");
    const labelPath =
      typeof label.path === "string" ? label.path : fail(`${where}.path`, 'must be "<repo>/<file>", or "" for a finding without call sites');
    if (labelPath !== "") {
      // Shaped like the "<repo>/<file>" findingKey builds, or the label could never match a finding.
      const [repo, ...file] = labelPath.split("/");
      if (labelPath.includes("\\") || file.length === 0 || [repo, ...file].some((part) => part === "" || part === "." || part === "..")) {
        fail(`${where}.path`, 'must be "<repo>/<file>" with a relative file path in forward slashes');
      }
      if (!repos.has(repo ?? "")) fail(`${where}.path`, "must start with one of the repos listed in repos");
    }
    if (!VERDICTS.includes(/** @type {Verdict} */ (label.label))) fail(`${where}.label`, `must be one of ${VERDICTS.join(", ")}`);
    const key = keyString(/** @type {FindingKey} */ (label));
    if (seen.has(key)) fail(where, "labels the same finding as an earlier entry");
    seen.add(key);
  });
  return /** @type {LabelSet} */ (value);
}

/**
 * Up to `perRule` findings of each rule, minus those of the rule already
 * labelled, taken round-robin across repos so no repo dominates. Findings
 * whose key is in `labelled` are skipped. Deterministic: repos and findings
 * within a repo go in key order.
 * @param {Finding[]} findings
 * @param {Set<string>} labelled keyString of every label.
 * @param {number} [perRule]
 * @returns {Finding[]}
 */
export function sampleFindings(findings, labelled, perRule = SAMPLE_PER_RULE) {
  /** @type {Map<string, { finding: Finding, key: string, repo: string }[]>} */
  const byRule = new Map();
  for (const finding of findings) {
    const key = findingKey(finding);
    const entry = { finding, key: keyString(key), repo: repoOf(key) };
    const list = byRule.get(finding.rule);
    if (list) list.push(entry);
    else byRule.set(finding.rule, [entry]);
  }
  const picked = [];
  for (const rule of [...byRule.keys()].sort()) {
    const all = /** @type {{ finding: Finding, key: string, repo: string }[]} */ (byRule.get(rule));
    let want = perRule - new Set(all.filter((e) => labelled.has(e.key)).map((e) => e.key)).size;
    /** @type {Map<string, { finding: Finding, key: string }[]>} */
    const byRepo = new Map();
    const taken = new Set();
    for (const entry of all) {
      // One finding per key: two findings with one key share a label.
      if (labelled.has(entry.key) || taken.has(entry.key)) continue;
      taken.add(entry.key);
      const list = byRepo.get(entry.repo);
      if (list) list.push(entry);
      else byRepo.set(entry.repo, [entry]);
    }
    const queues = [...byRepo.keys()].sort().map((repo) => (byRepo.get(repo) ?? []).sort((a, b) => compareText(a.key, b.key)));
    while (want > 0 && queues.some((queue) => queue.length)) {
      for (const queue of queues) {
        const next = queue.shift();
        if (!next || want <= 0) continue;
        picked.push(next.finding);
        want--;
      }
    }
  }
  return picked;
}

/**
 * Per-rule precision of a run's findings against the labels. Findings without
 * a label are counted in `fired` but not scored; labels that match no finding
 * are `stale` (the finding went away, or its key changed).
 * @param {Finding[]} findings
 * @param {Label[]} labels
 * @returns {{ rules: RulePrecision[], total: Omit<RulePrecision, "rule">, matches: { finding: Finding, label: Label | null }[] }}
 */
export function scorePrecision(findings, labels) {
  const byKey = new Map(labels.map((l) => [keyString(l), l]));
  const matchedKeys = new Set();
  /** @type {Map<string, RulePrecision>} */
  const rules = new Map();
  /** @param {string} rule */
  const row = (rule) => {
    let r = rules.get(rule);
    if (!r) rules.set(rule, (r = { rule, fired: 0, labelled: 0, real: 0, false: 0, debatable: 0, precision: null, lenient: null, stale: 0 }));
    return r;
  };
  const matches = findings.map((finding) => {
    const key = keyString(findingKey(finding));
    const label = byKey.get(key) ?? null;
    const r = row(finding.rule);
    r.fired++;
    if (label) {
      matchedKeys.add(key);
      r.labelled++;
      r[label.label]++;
    }
    return { finding, label };
  });
  for (const label of labels) if (!matchedKeys.has(keyString(label))) row(label.rule).stale++;

  /** @param {Omit<RulePrecision, "rule"> } r */
  const finish = (r) => {
    r.precision = r.labelled ? r.real / r.labelled : null;
    r.lenient = r.labelled ? (r.real + r.debatable) / r.labelled : null;
  };
  /** @type {Omit<RulePrecision, "rule">} */
  const total = { fired: 0, labelled: 0, real: 0, false: 0, debatable: 0, precision: null, lenient: null, stale: 0 };
  const sorted = [...rules.values()].sort((a, b) => compareText(a.rule, b.rule));
  for (const r of sorted) {
    finish(r);
    for (const field of /** @type {const} */ (["fired", "labelled", "real", "false", "debatable", "stale"])) total[field] += r[field];
  }
  finish(total);
  return { rules: sorted, total, matches };
}
