import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { parseSync } from "oxc-parser";

/** Directories that never hold first-party source worth scanning (hidden ones like .git, .next are skipped too). */
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "vendor", "coverage"]);
export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte"];
const SOURCE_EXT = new Set(SOURCE_EXTENSIONS);
export const MAX_FILE_BYTES = 1_000_000;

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
}

/**
 * List the source files of one repo. Symlinked files are followed only when
 * they resolve inside the repo; symlinked directories are never followed,
 * which also rules out cycles.
 */
export async function listRepoFiles(root: string, include?: string[], exclude?: string[]): Promise<RepoFiles> {
  const realRoot = await realpath(root);
  const includes = include?.length ? include.map(globToRegExp) : undefined;
  const excludes = (exclude ?? []).map(globToRegExp);
  const out: RepoFiles = { scanned: [], all: new Map(), packageJsons: [], tsconfigs: [], skipped: [] };

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      out.skipped.push({ file: toRel(root, dir) || ".", reason: `unreadable directory: ${(err as Error).message}` });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith(".")) await walk(abs);
        continue;
      }
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const target = await realpath(abs);
          if (!isInside(realRoot, target)) {
            out.skipped.push({ file: toRel(root, abs), reason: "symlink leaves the repo" });
            continue;
          }
          isFile = (await stat(target)).isFile();
        } catch {
          out.skipped.push({ file: toRel(root, abs), reason: "broken symlink" });
          continue;
        }
      }
      if (!isFile) continue;
      if (entry.name === "package.json") out.packageJsons.push(abs);
      else if (/^[tj]sconfig(\.[\w-]+)?\.json$/.test(entry.name)) out.tsconfigs.push(abs);
      if (!isSourceName(entry.name)) continue;
      const rel = toRel(root, abs);
      let size: number;
      try {
        size = (await stat(abs)).size;
      } catch (err) {
        out.skipped.push({ file: rel, reason: `unreadable: ${(err as Error).message}` });
        continue;
      }
      if (size > MAX_FILE_BYTES) {
        out.skipped.push({ file: rel, reason: "larger than 1 MB" });
        continue;
      }
      const file = { abs, rel, size };
      out.all.set(abs, file);
      if (includes && !includes.some((re) => re.test(rel))) continue;
      if (excludes.some((re) => re.test(rel))) continue;
      out.scanned.push(file);
    }
  };
  await walk(root);
  return out;
}

function isSourceName(name: string): boolean {
  if (name.endsWith(".d.ts") || name.endsWith(".d.mts") || name.endsWith(".d.cts")) return false;
  if (/[.-]min\.[cm]?js$/.test(name)) return false;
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
 * With `handlers`, event handlers in the markup it accepts are kept as well,
 * each as a block statement in place (`@click="track('x')"` becomes
 * `;{track('x')}` at the same offsets), so calls made from the template are
 * analysed in the scope of the component's script. Handlers that do not parse
 * on their own are left out rather than breaking the file.
 */
export function extractScripts(
  text: string,
  handlers?: (expression: string) => boolean,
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
    for (const h of markupHandlers(text)) {
      if (inside(h.eq)) continue;
      const expression = text.slice(h.start, h.end);
      if (!handlers(expression) || !parsesAsBlock(expression, lang)) continue;
      chars[h.eq] = ";";
      chars[h.start - 1] = "{";
      for (let i = h.start; i < h.end; i++) chars[i] = text[i]!;
      chars[h.end] = "}";
      injected++;
    }
    // A statement that follows the last handler must not continue it: `{...}` then `(x)` is fine, but be safe.
    if (injected) for (const block of blocks) if (block.start > 0 && chars[block.start - 1] === " ") chars[block.start - 1] = ";";
  }
  if (!blocks.length && !injected) return undefined;
  return { code: chars.join(""), lang };
}

/**
 * Event handlers in Vue (`@click="..."`, `v-on:click="..."`) and Svelte
 * (`on:click={...}`) markup: the offset of the `=`, and of the expression,
 * whose delimiters sit at `start - 1` and `end`.
 */
function markupHandlers(text: string): { eq: number; start: number; end: number }[] {
  const out: { eq: number; start: number; end: number }[] = [];
  for (const m of text.matchAll(/(?<=\s)(?:@|v-on:)[\w\-:.[\]]+\s*(=)\s*(["'])/g)) {
    const start = m.index + m[0].length;
    const end = text.indexOf(m[2]!, start);
    if (end === -1) continue;
    out.push({ eq: m.index + m[0].lastIndexOf("="), start, end });
  }
  for (const m of text.matchAll(/(?<=\s)on:[\w|]+\s*(=)\s*\{/g)) {
    const start = m.index + m[0].length;
    const end = closingBrace(text, start);
    if (end !== undefined) out.push({ eq: m.index + m[0].lastIndexOf("="), start, end });
  }
  return out.sort((a, b) => a.eq - b.eq);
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

function parsesAsBlock(expression: string, lang: string): boolean {
  try {
    const result = parseSync(lang === "ts" || lang === "tsx" ? "handler.ts" : "handler.js", `{${expression}\n}`);
    return !result.errors.some((e) => e.severity === "Error");
  } catch {
    return false;
  }
}
