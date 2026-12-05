// @ts-check
/**
 * Golden labels: hand-labelled tracking calls for sampled files of real
 * repositories, pinned to a commit. See README.md for the labelling rules.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** @typedef {import("../src/tracking/types.js").AuditConfig} AuditConfig */
/** @typedef {AuditConfig["wrappers"][number]} Wrapper */
/** @typedef {"literal" | "reference" | "template" | "dynamic"} EventKind */

/**
 * @typedef {object} GoldenCall
 * @property {number} line 1-based line where the call expression starts.
 * @property {string} callee The callee as written, e.g. "telemetry.track".
 * @property {EventKind} kind
 * @property {string | null} name The event name actually sent, when it can be determined statically.
 * @property {string[]} properties Property keys written at the call site.
 * @property {string} [note]
 */

/**
 * @typedef {object} GoldenFile
 * @property {string} file Path relative to the repo root, forward slashes.
 * @property {GoldenCall[]} calls Every tracking call in the file; empty for look-alike files.
 * @property {string} [note]
 */

/**
 * @typedef {object} Golden
 * @property {string} repo Directory name of the repo inside the corpus root.
 * @property {string} url
 * @property {string} sha Commit the labels were made against.
 * @property {"all" | "sample"} coverage Whether every tracking-relevant file was labelled or a sample.
 * @property {string} [corpus] The set the repo belongs to, e.g. "heldout"; absent for the original set.
 * @property {Wrapper[]} wrappers Wrappers a user of that repo would declare in the audit config.
 * @property {GoldenFile[]} files
 */

const KINDS = ["literal", "reference", "template", "dynamic"];
export const GOLDEN_DIR = fileURLToPath(new URL("./golden", import.meta.url));
/** The set a golden file without `corpus` belongs to: the repos the extractor was developed against. */
export const ORIGINAL_CORPUS = "original";
/**
 * The corpus sets in the order they were labelled, which is the order reports
 * list them in: the original repos, held-out round 1 and blind round 2. A set
 * not listed here comes after them, by name.
 */
const CORPUS_SETS = [ORIGINAL_CORPUS, "heldout", "blind2"];

/** @param {Golden} golden */
export const corpusOf = (golden) => golden.corpus ?? ORIGINAL_CORPUS;

/**
 * Golden sets grouped by corpus set, in `CORPUS_SETS` order (unlisted sets
 * after, by name); within a set they keep their order.
 * @param {Golden[]} goldens
 * @returns {Golden[]}
 */
export function byCorpusSet(goldens) {
  /** @param {Golden} g */
  const rank = (g) => {
    const i = CORPUS_SETS.indexOf(corpusOf(g));
    return i === -1 ? CORPUS_SETS.length : i;
  };
  /** @param {string} x @param {string} y */
  const byName = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  // Array.prototype.sort is stable, so ties keep their input order.
  return [...goldens].sort((a, b) => rank(a) - rank(b) || byName(corpusOf(a), corpusOf(b)));
}

/** @param {unknown} value */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/** A name that is safe as one path segment. @param {unknown} value */
const isPlainName = (value) => typeof value === "string" && /^[\w.-]+$/.test(value) && !value.startsWith(".");
/** @param {unknown} value */
const isIndex = (value) => Number.isInteger(value) && /** @type {number} */ (value) >= 0;

/**
 * Validate parsed golden JSON. Labels are hand-written, so every field is
 * checked and errors name the exact path.
 * @param {unknown} value
 * @param {string} source Used in error messages, e.g. the file name.
 * @returns {Golden}
 */
export function parseGolden(value, source) {
  /** @param {string} where @param {string} message */
  const fail = (where, message) => {
    throw new Error(`${source}: ${where} ${message}`);
  };
  if (!isObject(value)) fail("root", "must be an object");
  const g = /** @type {Record<string, unknown>} */ (value);
  // The repo name becomes a directory under the corpus root, so keep it to a plain name.
  if (!isPlainName(g.repo)) fail("repo", "must be a plain directory name");
  // Passed to git by clone-corpus.sh: no whitespace, so it stays one argument.
  if (typeof g.url !== "string" || !/^https:\/\/\S+$/.test(g.url)) fail("url", "must be an https URL");
  if (typeof g.sha !== "string" || !/^[0-9a-f]{40}$/.test(g.sha)) fail("sha", "must be a full 40-character commit sha");
  if (g.coverage !== "all" && g.coverage !== "sample") fail("coverage", 'must be "all" or "sample"');
  if (g.corpus !== undefined && (!isPlainName(g.corpus) || g.corpus === ORIGINAL_CORPUS)) {
    fail("corpus", `must be a plain name other than "${ORIGINAL_CORPUS}" (leave it out for the original set)`);
  }
  if (!Array.isArray(g.wrappers)) fail("wrappers", "must be an array");
  /** @type {unknown[]} */ (g.wrappers).forEach((w, i) => checkWrapper(w, `wrappers[${i}]`, fail));
  if (!Array.isArray(g.files) || g.files.length === 0) fail("files", "must be a non-empty array");

  const seen = new Set();
  /** @type {unknown[]} */ (g.files).forEach((f, i) => {
    const where = `files[${i}]`;
    if (!isObject(f)) fail(where, "must be an object");
    const entry = /** @type {Record<string, unknown>} */ (f);
    const file = entry.file;
    if (
      typeof file !== "string" ||
      file === "" ||
      file.startsWith("/") ||
      file.includes("\\") ||
      file.split("/").some((part) => part === ".." || part === "." || part === "")
    ) {
      fail(`${where}.file`, "must be a relative path with forward slashes");
    }
    if (seen.has(file)) fail(`${where}.file`, `duplicates ${String(file)}`);
    seen.add(file);
    if (entry.note !== undefined && typeof entry.note !== "string") fail(`${where}.note`, "must be a string");
    if (!Array.isArray(entry.calls)) fail(`${where}.calls`, "must be an array");
    /** @type {unknown[]} */ (entry.calls).forEach((c, j) => checkCall(c, `${where}.calls[${j}]`, fail));
  });
  return /** @type {Golden} */ (value);
}

/**
 * @param {unknown} value
 * @param {string} where
 * @param {(where: string, message: string) => never} fail
 */
function checkWrapper(value, where, fail) {
  if (!isObject(value)) fail(where, "must be an object");
  const w = /** @type {Record<string, unknown>} */ (value);
  if (typeof w.callee !== "string" || w.callee === "") fail(`${where}.callee`, "must be a non-empty string");
  const event = /** @type {Record<string, unknown>} */ (w.event);
  if (!isObject(event) || !isIndex(event.arg)) fail(`${where}.event.arg`, "must be an argument index");
  if (event.property !== undefined && typeof event.property !== "string") fail(`${where}.event.property`, "must be a string");
  if (w.properties !== undefined) {
    const props = /** @type {Record<string, unknown>} */ (w.properties);
    if (!isObject(props) || !isIndex(props.arg)) fail(`${where}.properties.arg`, "must be an argument index");
    if (props.property !== undefined && typeof props.property !== "string") fail(`${where}.properties.property`, "must be a string");
  }
  if (w.destinations !== undefined && !(Array.isArray(w.destinations) && w.destinations.every((d) => typeof d === "string"))) {
    fail(`${where}.destinations`, "must be an array of strings");
  }
}

/**
 * @param {unknown} value
 * @param {string} where
 * @param {(where: string, message: string) => never} fail
 */
function checkCall(value, where, fail) {
  if (!isObject(value)) fail(where, "must be an object");
  const c = /** @type {Record<string, unknown>} */ (value);
  if (!Number.isInteger(c.line) || /** @type {number} */ (c.line) < 1) fail(`${where}.line`, "must be a positive integer");
  if (typeof c.callee !== "string" || c.callee === "") fail(`${where}.callee`, "must be a non-empty string");
  if (typeof c.kind !== "string" || !KINDS.includes(c.kind)) fail(`${where}.kind`, `must be one of ${KINDS.join(", ")}`);
  if (c.name !== null && (typeof c.name !== "string" || c.name === "")) fail(`${where}.name`, "must be a non-empty string or null");
  // A literal always has a known name; templates and dynamic names never do.
  if (c.kind === "literal" && c.name === null) fail(`${where}.name`, "is required for a literal");
  if ((c.kind === "template" || c.kind === "dynamic") && c.name !== null) fail(`${where}.name`, `must be null for kind ${c.kind}`);
  const props = c.properties;
  if (!Array.isArray(props) || !props.every((p) => typeof p === "string" && p !== "")) {
    fail(`${where}.properties`, "must be an array of property names");
  }
  if (new Set(/** @type {string[]} */ (props)).size !== /** @type {string[]} */ (props).length) {
    fail(`${where}.properties`, "contains duplicates");
  }
  if (c.note !== undefined && typeof c.note !== "string") fail(`${where}.note`, "must be a string");
}

/**
 * Load golden files from `dir`, all of them or only the named repos.
 * @param {string} dir
 * @param {string[]} [only]
 * @returns {Promise<Golden[]>}
 */
export async function loadGoldens(dir, only = []) {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  const available = names.map((name) => name.slice(0, -".json".length));
  const unknown = only.filter((repo) => !available.includes(repo));
  if (unknown.length) {
    throw new Error(`No golden labels for ${unknown.join(", ")}. Available: ${available.join(", ")}`);
  }
  const wanted = only.length ? names.filter((_, i) => only.includes(/** @type {string} */ (available[i]))) : names;
  const goldens = [];
  for (const name of wanted) {
    const text = await readFile(path.join(dir, name), "utf8");
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`${name}: invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    const golden = parseGolden(parsed, name);
    if (`${golden.repo}.json` !== name) throw new Error(`${name}: repo is "${golden.repo}", expected the file name`);
    goldens.push(golden);
  }
  return goldens;
}

/**
 * Identifier segments of a callee as written, e.g. "getServerPosthog().capture"
 * gives ["getServerPosthog", "capture"].
 * @param {string} callee
 */
const calleeSegments = (callee) =>
  callee
    .split(/\??\./)
    .map((part) => part.replace(/\(\)$/, "").trim())
    .filter(Boolean);

/** @param {string} text */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** `id` as a whole identifier. @param {string} id */
const namedPattern = (id) => new RegExp(`(?<![\\w$])${escapeRegExp(id)}(?![\\w$])`);
/** `id` being called: `(`, type arguments, or the line ends before the arguments. @param {string} id */
const calledPattern = (id) => new RegExp(`(?<![\\w$])${escapeRegExp(id)}\\s*(?:<[^>]*>\\s*)?(?:\\(|$)`);

const SHA = /^[0-9a-f]{40}$/;

/**
 * The commit checked out in `repoDir`, read from its .git files rather than by
 * running git. Only `repoDir/.git` is looked at, never a parent directory.
 * @param {string} repoDir
 * @returns {Promise<string | null>} null when it can't be told (no .git, unusual layout).
 */
export async function headSha(repoDir) {
  /** @param {string} file */
  const read = (file) => readFile(file, "utf8").then((text) => text.trim(), () => null);
  let gitDir = path.join(repoDir, ".git");
  let commonDir = gitDir;
  const info = await stat(gitDir).catch(() => null);
  if (!info) return null;
  if (info.isFile()) {
    // A linked worktree: ".git" names its git directory, which shares refs with the main one.
    const target = /^gitdir:\s*(.+)$/.exec((await read(gitDir)) ?? "")?.[1];
    if (!target) return null;
    gitDir = path.resolve(repoDir, target);
    const common = await read(path.join(gitDir, "commondir"));
    commonDir = common ? path.resolve(gitDir, common) : gitDir;
  }
  const head = await read(path.join(gitDir, "HEAD"));
  if (head === null) return null;
  if (SHA.test(head)) return head;
  const ref = /^ref:\s*(refs\/\S+)$/.exec(head)?.[1];
  if (!ref || ref.split("/").includes("..")) return null;
  for (const dir of new Set([gitDir, commonDir])) {
    const loose = await read(path.join(dir, ref));
    if (loose !== null && SHA.test(loose)) return loose;
  }
  for (const line of ((await read(path.join(commonDir, "packed-refs"))) ?? "").split("\n")) {
    const [sha, name] = line.trim().split(" ");
    if (name === ref && sha !== undefined && SHA.test(sha)) return sha;
  }
  return null;
}

/**
 * The corpus roots in EYD_CORPUS: one or more directories, separated like PATH
 * (":" on POSIX, ";" on Windows), so held-out repos can live in a folder of
 * their own.
 * @param {string | undefined} value
 * @param {string} [delimiter]
 * @returns {string[]} Absolute paths in the order given, without duplicates; empty when none is set.
 */
export function corpusRoots(value, delimiter = path.delimiter) {
  const roots = (value ?? "")
    .split(delimiter)
    .filter((entry) => entry !== "")
    .map((entry) => path.resolve(entry));
  return [...new Set(roots)];
}

/**
 * The checkout of `repo`: `<root>/<repo>` in exactly one of the roots. A repo
 * in several roots is refused rather than picking one, since the copies may
 * be at different commits.
 * @param {string} repo
 * @param {string[]} roots
 * @returns {Promise<{ dir: string } | { problem: string }>}
 */
export async function locateRepo(repo, roots) {
  const found = [];
  for (const root of roots) {
    const dir = path.join(root, repo);
    if (await stat(dir).then((info) => info.isDirectory(), () => false)) found.push(dir);
  }
  const [dir, ...more] = found;
  if (dir === undefined) return { problem: `${repo}: no checkout in ${roots.join(", ")}` };
  if (more.length) return { problem: `${repo}: checked out in more than one corpus root (${found.join(", ")}); keep one` };
  return { dir };
}

/**
 * Check that the labels still fit the checked-out code: the checkout is at
 * the labelled commit (when its .git can be read), every sampled file exists
 * and each labelled line calls the callee it names (the method name may sit
 * on the next line when a chain is split). A corpus at another commit makes
 * every metric meaningless, even when the sampled lines happen to survive:
 * constants defined elsewhere may have changed.
 * @param {Golden} golden
 * @param {string} repoDir
 * @returns {Promise<string[]>} Problems found, empty when the corpus matches.
 */
export async function verifyCorpus(golden, repoDir) {
  const isDir = await stat(repoDir).then((info) => info.isDirectory(), () => false);
  if (!isDir) return [`${golden.repo}: no checkout at ${repoDir}`];
  const problems = [];
  const sha = await headSha(repoDir);
  if (sha !== null && sha !== golden.sha) {
    problems.push(`${golden.repo}: checked out at ${sha}, but the labels are for ${golden.sha}`);
  }
  for (const { file, calls } of golden.files) {
    let text;
    try {
      text = await readFile(path.join(repoDir, file), "utf8");
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      problems.push(`${golden.repo}/${file}: ${code === "ENOENT" ? "missing" : `unreadable (${String(err)})`}`);
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (const call of calls) {
      const segments = calleeSegments(call.callee);
      const first = namedPattern(segments[0] ?? "");
      const last = calledPattern(segments.at(-1) ?? "");
      const here = lines[call.line - 1];
      const next = lines[call.line] ?? "";
      if (here === undefined || !first.test(here) || !(last.test(here) || last.test(next))) {
        problems.push(`${golden.repo}/${file}:${call.line}: expected ${call.callee}(...)`);
      }
    }
  }
  return problems;
}

/**
 * The audit config the evaluation runs with: one repo, tests included (the
 * labels cover calls in test files), and the repo's declared wrappers unless
 * wrapper discovery is being measured on its own.
 * @param {Golden} golden
 * @param {string} repoDir Absolute path of the checked-out repo.
 * @param {{ declaredWrappers: boolean }} options
 * @returns {AuditConfig}
 */
export function auditConfig(golden, repoDir, { declaredWrappers }) {
  return {
    repos: [{ name: golden.repo, path: repoDir }],
    wrappers: declaredWrappers ? golden.wrappers : [],
    destinations: {},
    includeTests: true,
  };
}
