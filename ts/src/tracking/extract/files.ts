import { execFile } from "node:child_process";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { parseSync } from "oxc-parser";

/**
 * Directories that never hold first-party source worth scanning: dependencies, build and export output,
 * generated code. Hidden ones (.git, .next, .output, .turbo) are skipped too. An `include` glob naming one
 * of them as a path segment (`src/generated/**`) has it walked after all.
 */
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "coverage", "out", "storybook-static", "generated"]);
/**
 * Third-party code checked into a repo: folders of vendored libraries (`static/vendor`, `third_party`,
 * `public/libraries`), and script files named like a release of a library (`lodash@4.17.21.js`,
 * `jquery-3.6.0.js`) or minified (`app.min.js`). Their source files are skipped as {@link VENDORED}, so
 * what was left out is counted rather than silent. An `include` glob naming such a folder has it read.
 */
const VENDORED_DIRS = ["vendor", "third_party", "third-party", "public/libraries"];
// Each suffix after the version (`.slim`, `-beta`, `.1`) is a separator and word characters only, so a name splits one
// way: `[\w-]+` would let every `-a` of `x-1.2.3-a-a-a...` end a suffix or not, and testing a name take exponential time.
const VENDORED_NAME = /(?:@v?\d+(?:\.\d+)+|-v?\d+\.\d+\.\d+)(?:[.-]\w+)*\.[cm]?js$|[.-]min\.[cm]?js$/;
/** The `skipped` reason of a vendored file. */
export const VENDORED = "vendored bundle";
export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte"];
const SOURCE_EXT = new Set(SOURCE_EXTENSIONS);
/** Languages that commonly hold tracking code the extractor doesn't read, counted so a thin result is explained. */
const UNSUPPORTED_EXT = new Set([".py", ".rb", ".go", ".java", ".kt", ".swift", ".m", ".cs", ".php", ".dart", ".rs", ".scala", ".ex", ".exs"]);
export const MAX_FILE_BYTES = 1_000_000;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const STAT_BATCH = 256;

export interface SourceFile {
  /** Absolute path. */
  abs: string;
  /** Repo-relative, forward slashes. */
  rel: string;
  size: number;
}

export interface RepoFiles {
  /** Files matching the repo's include/exclude globs: call sites are reported from these. */
  scanned: SourceFile[];
  /** Every source file in the repo, for resolving imports into files outside the globs. */
  all: Map<string, SourceFile>;
  /** package.json files, for resolving imports of workspace packages. */
  packageJsons: string[];
  /** tsconfig*.json / jsconfig*.json files, for path aliases. */
  tsconfigs: string[];
  skipped: { file: string; reason: string }[];
  /** Files in languages the extractor doesn't read, by extension, within the include/exclude globs. */
  unsupported: Record<string, number>;
  /** How the files were listed: `git ls-files` in a git checkout, else a walk honouring .gitignore files. */
  lister: "git" | "walk";
  /** Problems listing the repo that may change what was scanned, e.g. git failing in a checkout. */
  warnings: string[];
}

/** A listed file, before the size and symlink checks. */
interface Entry {
  abs: string;
  rel: string;
  name: string;
}

/**
 * List the source files of one repo. In a git checkout the files are what `git ls-files` lists (tracked plus
 * untracked, without what .gitignore excludes), so ignored build output and copies are skipped; elsewhere, and for a
 * folder the checkout around it ignores, the directory is walked, honouring the .gitignore files in it. Either way
 * dependency, build and hidden folders are skipped, symlinked files are followed only when they resolve inside the
 * repo, and symlinked directories are never followed, which also rules out cycles.
 */
export async function listRepoFiles(root: string, include?: string[], exclude?: string[]): Promise<RepoFiles> {
  const realRoot = await realpath(root);
  const includes = include?.length ? include.map(globToRegExp) : undefined;
  const excludes = (exclude ?? []).map(globToRegExp);
  // Default-skipped folders an include glob names explicitly, e.g. `src/generated/**`.
  const segments = new Set((include ?? []).flatMap((g) => g.split("/")));
  const forced = new Set([...segments].filter((s) => SKIPPED_DIRS.has(s) || /^\.[^.*]/.test(s)));
  const skipDir = (name: string) => (SKIPPED_DIRS.has(name) || name.startsWith(".")) && !forced.has(name);
  const vendoredDirs = VENDORED_DIRS.filter((d) => !segments.has(d.split("/").pop()!));
  const vendored = (e: Entry) => VENDORED_NAME.test(e.name) || vendoredDirs.some((d) => `/${e.rel}`.includes(`/${d}/`));
  const out: RepoFiles = { scanned: [], all: new Map(), packageJsons: [], tsconfigs: [], skipped: [], unsupported: {}, lister: "walk", warnings: [] };

  let entries: Entry[] | undefined;
  const checkout = await gitCheckoutOf(realRoot);
  // A folder the checkout around it ignores (a copy kept in an ignored folder) is listed by nothing in git: walk it.
  if (checkout !== undefined && (checkout === realRoot || !(await ignoredByCheckout(root)))) {
    try {
      entries = await gitEntries(root, skipDir, out);
      out.lister = "git";
    } catch (err) {
      out.warnings.push(`${root}: \`git ls-files\` failed (${(err as Error).message}); listed the folder instead, honouring .gitignore files`);
    }
  }
  entries ??= await walkEntries(root, skipDir, out);

  const inGlobs = (rel: string) => (!includes || includes.some((re) => re.test(rel))) && !excludes.some((re) => re.test(rel));
  // Vendored files are never read, so not checked on disk either; nor are other files below a vendored folder counted.
  const listed: Entry[] = [];
  for (const e of entries) {
    if (!vendored(e)) listed.push(e);
    else if ((isSourceName(e.name) || MINIFIED_NAME.test(e.name)) && inGlobs(e.rel)) out.skipped.push({ file: e.rel, reason: VENDORED });
  }
  for (let i = 0; i < listed.length; i += STAT_BATCH) {
    const batch = listed.slice(i, i + STAT_BATCH);
    const checked = await Promise.all(batch.map((e) => checkEntry(e, realRoot)));
    checked.forEach((result, j) => {
      const e = batch[j]!;
      if (typeof result === "string") {
        out.skipped.push({ file: e.rel, reason: result });
        return;
      }
      if (result === undefined) return;
      if (e.name === "package.json") out.packageJsons.push(e.abs);
      else if (/^[tj]sconfig(\.[\w-]+)?\.json$/.test(e.name)) out.tsconfigs.push(e.abs);
      if (!isSourceName(e.name)) {
        const ext = path.extname(e.name).toLowerCase();
        if (UNSUPPORTED_EXT.has(ext) && inGlobs(e.rel)) out.unsupported[ext] = (out.unsupported[ext] ?? 0) + 1;
        return;
      }
      if (result.size > MAX_FILE_BYTES) {
        out.skipped.push({ file: e.rel, reason: "larger than 1 MB" });
        return;
      }
      const file = { abs: e.abs, rel: e.rel, size: result.size };
      out.all.set(e.abs, file);
      if (inGlobs(e.rel)) out.scanned.push(file);
    });
  }
  return out;
}

/** Only files the extractor reads or counts are checked on disk. */
async function checkEntry(e: Entry, realRoot: string): Promise<{ size: number } | string | undefined> {
  const wanted =
    isSourceName(e.name) || e.name === "package.json" || /^[tj]sconfig(\.[\w-]+)?\.json$/.test(e.name) || UNSUPPORTED_EXT.has(path.extname(e.name).toLowerCase());
  return wanted ? fileInfo(e.abs, realRoot) : undefined;
}

/**
 * Size of a regular file (following a symlink only when it stays inside `realRoot`), a reason to skip it,
 * or undefined for anything else.
 */
async function fileInfo(abs: string, realRoot: string): Promise<{ size: number } | string | undefined> {
  try {
    const info = await lstat(abs);
    if (info.isSymbolicLink()) {
      let target: string;
      try {
        target = await realpath(abs);
      } catch {
        return "broken symlink";
      }
      if (!isInside(realRoot, target)) return "symlink leaves the repo";
      const t = await stat(target);
      return t.isFile() ? { size: t.size } : undefined;
    }
    return info.isFile() ? { size: info.size } : undefined;
  } catch (err) {
    // Listed by git but deleted in the working tree: nothing to read.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return `unreadable: ${(err as Error).message}`;
  }
}

/** The git working tree `dir` is in: the nearest folder, `dir` or a parent, with a `.git` folder or file. */
async function gitCheckoutOf(dir: string): Promise<string | undefined> {
  for (let d = dir; ; d = path.dirname(d)) {
    if (await lstat(path.join(d, ".git")).then(() => true, () => false)) return d;
    if (path.dirname(d) === d) return undefined;
  }
}

/**
 * Variables that point git at another repository, index or work tree (git sets some of them for hooks): left out,
 * so git finds the repo from the folder it runs in, as {@link gitCheckoutOf} does.
 */
const GIT_LOCATION_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_GRAFT_FILE",
];

/** Run git in `cwd` without a shell, with fsmonitor off so no configured command runs; stdout, or the first line of stderr as the error. */
function git(cwd: string, args: string[]): Promise<Buffer> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  for (const name of GIT_LOCATION_VARS) delete env[name];
  return new Promise<Buffer>((resolve, reject) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", ...args],
      { cwd, encoding: "buffer", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true, env },
      (err, data, stderr) => {
        if (err) reject(new Error(stderr.toString("utf8").trim().split("\n")[0] || err.message));
        else resolve(data);
      },
    );
  });
}

/** Whether the checkout `root` is in ignores `root` itself (or a folder above it): exit 0 says so, 1 says not. */
async function ignoredByCheckout(root: string): Promise<boolean> {
  return git(root, ["check-ignore", "-q", "--", "."]).then(
    () => true,
    () => false,
  );
}

/**
 * Files git lists below `root`: tracked ones and untracked ones .gitignore doesn't exclude, with the default
 * skipped folders left out. Run without a shell, with fsmonitor off so no configured command runs.
 * Submodules (listed as folders) are walked.
 */
async function gitEntries(root: string, skipDir: (name: string) => boolean, out: RepoFiles): Promise<Entry[]> {
  const stdout = await git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
  const seen = new Set<string>();
  const entries: Entry[] = [];
  const submodules: string[] = [];
  for (const raw of stdout.toString("utf8").split("\0")) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    const parts = raw.split("/");
    if (parts.slice(0, -1).some(skipDir)) continue;
    const abs = path.join(root, ...parts);
    entries.push({ abs, rel: raw, name: parts.at(-1)! });
  }
  // A submodule is listed as one entry that is a folder (never a symlink to one): walk it like a plain folder.
  const dirs = await Promise.all(entries.map((e) => (path.extname(e.name) ? false : lstat(e.abs).then((s) => s.isDirectory(), () => false))));
  const files = entries.filter((e, i) => {
    if (dirs[i] && !skipDir(e.name)) submodules.push(e.abs);
    return !dirs[i];
  });
  for (const dir of submodules) files.push(...(await walkEntries(root, skipDir, out, dir)));
  return files.sort((a, b) => comparePaths(a.rel, b.rel));
}

/**
 * Files below `start` (default `root`), walked in name order, skipping what the .gitignore files on the way
 * (root and nested) exclude, as far as their common patterns go: globs, `**`, `/` anchors, trailing-slash folders
 * and `!` negation.
 */
async function walkEntries(root: string, skipDir: (name: string) => boolean, out: RepoFiles, start = root): Promise<Entry[]> {
  const entries: Entry[] = [];
  const walk = async (dir: string, rules: IgnoreRules[]): Promise<void> => {
    let list;
    try {
      list = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      out.skipped.push({ file: toRel(root, dir) || ".", reason: `unreadable directory: ${(err as Error).message}` });
      return;
    }
    const here = list.some((e) => e.name === ".gitignore" && e.isFile()) ? await readIgnore(path.join(dir, ".gitignore"), toRel(root, dir), out) : undefined;
    const active = here ? [...rules, here] : rules;
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of list) {
      const abs = path.join(dir, entry.name);
      const rel = toRel(root, abs);
      if (entry.isDirectory()) {
        if (!skipDir(entry.name) && !ignored(active, rel, true)) await walk(abs, active);
        continue;
      }
      if (ignored(active, rel, false)) continue;
      if (entry.isFile() || entry.isSymbolicLink()) entries.push({ abs, rel, name: entry.name });
    }
  };
  await walk(start, []);
  return entries;
}

interface IgnoreRule {
  re: RegExp;
  negate: boolean;
  dirOnly: boolean;
}

/** The rules of one .gitignore, matched against paths relative to its folder (`base`, repo-relative). */
interface IgnoreRules {
  base: string;
  rules: IgnoreRule[];
}

async function readIgnore(file: string, base: string, out: RepoFiles): Promise<IgnoreRules | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    out.warnings.push(`${file}: unreadable .gitignore (${(err as Error).message})`);
    return undefined;
  }
  const rules = parseGitignore(text);
  return rules.length ? { base, rules } : undefined;
}

/** The common subset of .gitignore syntax: comments, `!` negation, `\` escapes of a leading `#`/`!`, trailing-slash folders. */
export function parseGitignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    const negate = line.startsWith("!");
    if (negate) line = line.slice(1);
    line = line.replace(/^\\([#!])/, "$1");
    const dirOnly = line.endsWith("/");
    if (!line.replace(/\/+$/, "")) continue;
    rules.push({ re: globToRegExp(line), negate, dirOnly });
  }
  return rules;
}

/** Whether the last rule matching `rel` (repo-relative) excludes it; deeper .gitignore files come later and win. */
function ignored(sets: readonly IgnoreRules[], rel: string, isDir: boolean): boolean {
  let result = false;
  for (const set of sets) {
    if (set.base && !rel.startsWith(`${set.base}/`)) continue;
    const sub = set.base ? rel.slice(set.base.length + 1) : rel;
    for (const rule of set.rules) if ((!rule.dirOnly || isDir) && rule.re.test(sub)) result = !rule.negate;
  }
  return result;
}

/** Order of a directory walk that sorts each folder's entries by name: by path segment, not by whole string. */
function comparePaths(a: string, b: string): number {
  const pa = a.split("/");
  const pb = b.split("/");
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] !== pb[i]) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return pa.length - pb.length;
}

const MAX_PACKAGE_FILES = 5000;

/**
 * Source and declaration files of an installed package (`resolvePackages`), read for constants and never executed:
 * `dir` is the package's folder under the repo's node_modules, `root` the repo (paths are relative to it). Its own
 * node_modules and hidden folders are left out, and so is anything a symlink leads to outside `dir`.
 */
export async function listPackageFiles(root: string, dir: string): Promise<{ files: SourceFile[]; truncated: boolean; unreadable: string[] }> {
  const realDir = await realpath(dir);
  const files: SourceFile[] = [];
  const unreadable: string[] = [];
  let truncated = false;
  const walk = async (d: string): Promise<void> => {
    let list;
    try {
      list = await readdir(d, { withFileTypes: true });
    } catch (err) {
      unreadable.push(`${toRel(root, d)} (${(err as Error).message})`);
      return;
    }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of list) {
      if (files.length >= MAX_PACKAGE_FILES) {
        truncated = true;
        return;
      }
      const abs = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !entry.name.startsWith(".")) await walk(abs);
        continue;
      }
      const declaration = /\.d\.[cm]?ts$/.test(entry.name);
      if (!declaration && !isSourceName(entry.name)) continue;
      const info = await fileInfo(abs, realDir);
      if (typeof info === "object" && info.size <= MAX_FILE_BYTES) files.push({ abs, rel: toRel(root, abs), size: info.size });
    }
  };
  await walk(dir);
  return { files, truncated, unreadable };
}

const MINIFIED_NAME = /[.-]min\.[cm]?js$/;

function isSourceName(name: string): boolean {
  if (name.endsWith(".d.ts") || name.endsWith(".d.mts") || name.endsWith(".d.cts")) return false;
  if (MINIFIED_NAME.test(name)) return false;
  return SOURCE_EXT.has(path.extname(name));
}

/** Bundled or minified output that slipped past the name checks: very long lines. */
export function looksMinified(text: string): boolean {
  if (text.length < 5000) return false;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return text.length / lines > 500;
}

function toRel(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

/** Whether `target` is `root` or below it. */
export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const TEST_DIR = /(^|\/)(__tests__|__mocks__|__fixtures__|tests?|specs?|e2e|cypress|playwright|testing|test-utils|mocks)\//;
const TEST_FILE = /(\.|-|_)(test|spec|e2e|cy)\.[cm]?[jt]sx?$|(^|\/)(setupTests|jest\.setup|vitest\.setup|test-setup)\.[cm]?[jt]sx?$/;

/** Tests, test helpers and mocks, judged by path. */
export function isTestPath(rel: string): boolean {
  return TEST_DIR.test(rel) || TEST_FILE.test(rel);
}

/**
 * Glob to RegExp for repo-relative paths: `**` crosses directories, `*` and
 * `?` don't, `{a,b}` alternates, `[...]` is a character class. As in
 * .gitignore, a pattern without a slash (a trailing one aside) matches at any
 * depth, and a leading slash anchors it to the repo root.
 */
export function globToRegExp(glob: string): RegExp {
  let pattern = glob.replace(/^\.\//, "").replace(/\/+$/, "");
  const anchored = pattern.startsWith("/");
  pattern = pattern.replace(/^\/+/, "");
  if (!anchored && !pattern.includes("/")) pattern = `**/${pattern}`;
  let re = "";
  let inGroup = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        const slash = pattern[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      inGroup++;
      re += "(?:";
    } else if (c === "}" && inGroup) {
      inGroup--;
      re += ")";
    } else if (c === "," && inGroup) re += "|";
    else if (c === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close === -1) re += "\\[";
      else {
        re += `[${pattern.slice(i + 1, close).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
        i = close;
      }
    } else re += /[.+^$()|\\]/.test(c) ? `\\${c}` : c;
  }
  // A directory pattern also matches everything below it.
  return new RegExp(`^${re}(?:/.*)?$`);
}

/**
 * Blank out everything outside `<script>` blocks of a Vue or Svelte file,
 * keeping newlines and offsets, so positions in the parsed code are
 * positions in the original file.
 *
 * With `handlers`, the markup expressions it accepts are kept as well, so calls
 * made from the template are analysed in the scope of the component's script:
 * event handlers as a block statement in place (`@click="track('x')"` becomes
 * `;{track('x')}` at the same offsets), and bindings and interpolations as an
 * expression statement (`:on-save="() => track('x')"` becomes
 * `;(() => track('x'))`, `{{ label(track('x')) }}` becomes `;( label(track('x')) ) `,
 * and Svelte's `{expr}` becomes `;expr;`). Expressions that do not parse on
 * their own are left out rather than breaking the file.
 */
export function extractScripts(
  text: string,
  handlers?: (expression: string) => boolean,
  flavor?: "vue" | "svelte",
): { code: string; lang: "ts" | "tsx" | "js" | "jsx" } | undefined {
  const blocks: { start: number; end: number; lang: string }[] = [];
  /** Whole `<script>` and `<style>` elements: markup handlers are only looked for outside them. */
  const elements: [number, number][] = [];
  // Attribute values may contain ">", e.g. `generic="T extends Map<K, V>"`.
  const re = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    elements.push([m.index, m.index + m[0].length]);
    const attrs = m[1] ?? "";
    if (/\bsrc\s*=/.test(attrs)) continue;
    const type = /\btype\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
    if (type && !/javascript|typescript|module/.test(type)) continue;
    const start = m.index + "<script".length + attrs.length + 1;
    blocks.push({ start, end: start + (m[2] ?? "").length, lang: /\blang\s*=\s*["']?(\w+)/.exec(attrs)?.[1] ?? "js" });
  }
  const langs = new Set(blocks.map((b) => b.lang));
  const lang = langs.has("tsx") ? "tsx" : langs.has("ts") ? "ts" : langs.has("jsx") ? "jsx" : "js";
  const chars = text.split("");
  let cursor = 0;
  for (const block of [...blocks, { start: text.length, end: text.length, lang: "" }]) {
    for (let i = cursor; i < block.start; i++) if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
    cursor = block.end;
  }
  let injected = 0;
  if (handlers) {
    for (const m of text.matchAll(/<style\b[\s\S]*?<\/style\s*>/gi)) elements.push([m.index, m.index + m[0].length]);
    const inside = (offset: number) => elements.some(([a, b]) => offset >= a && offset < b);
    let taken = -1;
    for (const h of markupExpressions(text, flavor)) {
      // Svelte's `on:click={...}` is also a `{...}` expression: the first (the handler) wins.
      if (h.open[0]! <= taken || inside(h.start)) continue;
      const expression = text.slice(h.start, h.end);
      if (!handlers(expression) || !parses(expression, h.form, lang)) continue;
      if (h.form === "block") {
        chars[h.open[0]!] = ";";
        chars[h.open[1]!] = "{";
        chars[h.close[0]!] = "}";
      } else if (h.form === "expression") {
        chars[h.open[0]!] = ";";
        chars[h.open[1]!] = "(";
        chars[h.close[0]!] = ")";
        if (h.close[1] !== undefined) chars[h.close[1]] = " ";
      } else {
        chars[h.open[0]!] = ";";
        chars[h.close[0]!] = ";";
      }
      for (let i = h.start; i < h.end; i++) chars[i] = text[i]!;
      taken = h.close.at(-1)!;
      injected++;
    }
    // A statement that follows the last handler must not continue it: `{...}` then `(x)` is fine, but be safe.
    if (injected) for (const block of blocks) if (block.start > 0 && chars[block.start - 1] === " ") chars[block.start - 1] = ";";
  }
  if (!blocks.length && !injected) return undefined;
  return { code: chars.join(""), lang };
}

/**
 * An expression in Vue or Svelte markup, at `start`-`end`. `open` and `close` are the offsets of the characters
 * around it that become the statement's delimiters: for a `block` (event handlers, which may hold several
 * statements) and an `expression`, the `=` and the quote or brace before it, and the quote, brace or `}}` after
 * it; for a `bare` Svelte `{expr}` in text, its braces.
 */
interface MarkupExpression {
  form: "block" | "expression" | "bare";
  open: number[];
  close: number[];
  start: number;
  end: number;
}

/**
 * Expressions in Vue and Svelte markup, in file order: event handlers (`@click="..."`, `v-on:click="..."`,
 * `on:click={...}`), Vue bindings and directives (`:prop="..."`, `v-bind:prop`, `v-if`, `v-show`, `v-model`...),
 * Vue interpolations (`{{ ... }}`) and Svelte expressions (`prop={...}`, `{...}` in text, but not `{#if}` blocks).
 */
function markupExpressions(text: string, flavor: "vue" | "svelte" | undefined): MarkupExpression[] {
  const out: MarkupExpression[] = [];
  const quoted = (re: RegExp, form: MarkupExpression["form"]) => {
    for (const m of text.matchAll(re)) {
      const start = m.index + m[0].length;
      const end = text.indexOf(m[2]!, start);
      if (end !== -1) out.push({ form, open: [m.index + m[0].lastIndexOf("="), start - 1], close: [end], start, end });
    }
  };
  quoted(/(?<=\s)(?:@|v-on:)[\w\-:.[\]]+\s*(=)\s*(["'])/g, "block");
  for (const m of text.matchAll(/(?<=\s)on:[\w|]+\s*(=)\s*\{/g)) {
    const start = m.index + m[0].length;
    const end = closingBrace(text, start);
    if (end !== undefined) out.push({ form: "block", open: [m.index + m[0].lastIndexOf("="), start - 1], close: [end], start, end });
  }
  if (flavor !== "svelte") vueExpressions(text, out, quoted);
  if (flavor !== "vue") svelteExpressions(text, out);
  // Earliest first; for the same `{`, a handler (block) before the generic expression.
  const rank = { block: 0, expression: 1, bare: 2 };
  return out.sort((a, b) => a.open[0]! - b.open[0]! || rank[a.form] - rank[b.form]);
}

function vueExpressions(text: string, out: MarkupExpression[], quoted: (re: RegExp, form: MarkupExpression["form"]) => void): void {
  quoted(/(?<=\s)(?::|v-bind:)[\w\-:.[\]]+\s*(=)\s*(["'])/g, "expression");
  quoted(/(?<=\s)v-(?:if|else-if|show|model|html|text)(?::[\w\-.[\]]+)?(?:\.[\w-]+)*\s*(=)\s*(["'])/g, "expression");
  for (const m of text.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const start = m.index + 2;
    const end = start + m[1]!.length;
    out.push({ form: "expression", open: [m.index, m.index + 1], close: [end, end + 1], start, end });
  }
}

function svelteExpressions(text: string, out: MarkupExpression[]): void {
  // `prop={...}` and `{...}` in text; not `{#if}`, `{:else}`, `{/if}` or `{@html}` blocks, nor a `{` next to another.
  for (const m of text.matchAll(/(?<![{$])\{(?![{#:/@])/g)) {
    const start = m.index + 1;
    const end = closingBrace(text, start);
    if (end === undefined || text[end + 1] === "}") continue;
    const eq = /=\s*$/.exec(text.slice(Math.max(0, m.index - 8), m.index));
    if (eq) out.push({ form: "expression", open: [m.index - eq[0].length, m.index], close: [end], start, end });
    else out.push({ form: "bare", open: [m.index], close: [end], start, end });
  }
}

/** Offset of the `}` closing a `{` just before `start`, skipping strings and nested braces. */
function closingBrace(text: string, start: number): number | undefined {
  let depth = 0;
  let quote: string | undefined;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return undefined;
}

function parses(expression: string, form: MarkupExpression["form"], lang: string): boolean {
  const code = form === "block" ? `{${expression}\n}` : form === "expression" ? `;(${expression}\n)` : `;${expression}\n;`;
  try {
    const result = parseSync(lang === "ts" || lang === "tsx" ? "handler.ts" : "handler.js", code);
    return !result.errors.some((e) => e.severity === "Error");
  } catch {
    return false;
  }
}
