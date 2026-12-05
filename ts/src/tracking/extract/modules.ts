import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { isInside, SOURCE_EXTENSIONS } from "./files.js";

interface PathAlias {
  prefix: string;
  suffix: string;
  wildcard: boolean;
  targets: string[];
}

interface CompilerPaths {
  baseUrl?: string;
  aliases: PathAlias[];
}

interface Package {
  dir: string;
  entries: string[];
  subpaths: Map<string, string>;
}

export interface ResolverInput {
  /** Repo roots, absolute. */
  roots: string[];
  /** Every known source file, absolute. */
  files: Iterable<string>;
  packageJsons: string[];
  tsconfigs: string[];
}

const JS_EXT = /\.(js|jsx|mjs|cjs)$/;
const DIST_DIR = /^(\.\/)?(dist|build|lib|out|esm|cjs)\//;

/**
 * Resolves import specifiers to files the way bundlers and TypeScript do,
 * closely enough for symbol lookup: relative paths, `paths`/`baseUrl` from
 * the nearest tsconfig/jsconfig (following relative `extends`), workspace
 * packages by their package.json name (mapping built output back to src),
 * and, for bundler aliases we can't see, a unique match on the path suffix.
 */
export class ModuleResolver {
  private readonly files: Set<string>;
  /** Files by base name without extension, each with its path minus the extension (compared by suffix). */
  private readonly byBasename = new Map<string, { file: string; stem: string }[]>();
  /** `index` files by the name of their folder: `a/b` can only be `.../a/b/index.*`. */
  private readonly indexByDir = new Map<string, { file: string; stem: string }[]>();
  /** `bySuffix` results per repo root and cleaned specifier: they don't depend on the importing folder. */
  private readonly suffixCache = new Map<string, string | null>();
  private readonly packages = new Map<string, Package>();
  private readonly configs = new Map<string, CompilerPaths>();
  private readonly nearestConfig = new Map<string, CompilerPaths | null>();
  private readonly cache = new Map<string, string | null>();
  /** Repo roots with symlinks resolved: config files are only read inside them. */
  private realRoots: string[] = [];
  readonly warnings: string[] = [];

  private constructor(private readonly roots: string[], files: Iterable<string>) {
    this.files = new Set(files);
    for (const f of this.files) {
      const base = path.basename(f).replace(/\.[^.]+$/, "");
      const entry = { file: f, stem: f.replace(/\.[^./\\]+$/, "") };
      const list = this.byBasename.get(base);
      if (list) list.push(entry);
      else this.byBasename.set(base, [entry]);
      if (base === "index") {
        const dir = path.basename(path.dirname(f));
        const inDir = this.indexByDir.get(dir);
        if (inDir) inDir.push(entry);
        else this.indexByDir.set(dir, [entry]);
      }
    }
  }

  static async create(input: ResolverInput): Promise<ModuleResolver> {
    const resolver = new ModuleResolver(input.roots, input.files);
    resolver.realRoots = await Promise.all(input.roots.map((r) => realpath(r).catch(() => r)));
    for (const file of input.packageJsons) await resolver.loadPackage(file);
    // tsconfig.json first; siblings like tsconfig.app.json (Vite) or tsconfig.base.json add their aliases.
    const ordered = [...input.tsconfigs].sort((a, b) => Number(!/[tj]sconfig\.json$/.test(a)) - Number(!/[tj]sconfig\.json$/.test(b)) || (a < b ? -1 : 1));
    for (const file of ordered) {
      const paths = await resolver.loadTsconfig(file, new Set());
      if (!paths) continue;
      const dir = path.dirname(file);
      const prev = resolver.configs.get(dir);
      if (!prev) {
        resolver.configs.set(dir, paths);
        continue;
      }
      const added = paths.aliases.filter((a) => !prev.aliases.some((p) => p.prefix === a.prefix && p.suffix === a.suffix));
      const aliases = [...prev.aliases, ...added].sort((a, b) => b.prefix.length - a.prefix.length);
      resolver.configs.set(dir, { baseUrl: prev.baseUrl ?? paths.baseUrl, aliases });
    }
    return resolver;
  }

  /** Absolute path of the file `spec` refers to from `fromFile`, if it is one of ours. */
  resolve(fromFile: string, spec: string): string | undefined {
    const dir = path.dirname(fromFile);
    const key = `${dir}\0${spec}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached ?? undefined;
    const result = this.compute(fromFile, dir, spec);
    this.cache.set(key, result ?? null);
    return result;
  }

  private compute(fromFile: string, dir: string, spec: string): string | undefined {
    if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") return this.probe(path.resolve(dir, spec));
    if (spec.startsWith("/") || /^[a-z]+:/.test(spec)) return undefined;
    const config = this.configFor(dir);
    if (config) {
      for (const alias of config.aliases) {
        let rest: string | undefined;
        if (!alias.wildcard) rest = spec === alias.prefix ? "" : undefined;
        else if (spec.startsWith(alias.prefix) && spec.endsWith(alias.suffix) && spec.length >= alias.prefix.length + alias.suffix.length)
          rest = spec.slice(alias.prefix.length, spec.length - alias.suffix.length);
        if (rest === undefined) continue;
        for (const target of alias.targets) {
          const found = this.probe(alias.wildcard ? target.replace("*", rest) : target);
          if (found) return found;
        }
      }
      if (config.baseUrl) {
        const found = this.probe(path.join(config.baseUrl, spec));
        if (found) return found;
      }
    }
    const pkg = this.resolvePackage(spec);
    if (pkg) return pkg;
    return this.bySuffix(fromFile, spec);
  }

  private resolvePackage(spec: string): string | undefined {
    const parts = spec.split("/");
    const nameLength = spec.startsWith("@") ? 2 : 1;
    const pkg = this.packages.get(parts.slice(0, nameLength).join("/"));
    if (!pkg) return undefined;
    const sub = parts.slice(nameLength).join("/");
    if (!sub) {
      for (const entry of pkg.entries) {
        const found = this.probe(path.join(pkg.dir, entry)) ?? this.probe(path.join(pkg.dir, entry.replace(DIST_DIR, "src/").replace(/\.d\.[cm]?ts$|\.[cm]?js$/, "")));
        if (found) return found;
      }
      return this.probe(path.join(pkg.dir, "src", "index")) ?? this.probe(path.join(pkg.dir, "index"));
    }
    const mapped = pkg.subpaths.get(`./${sub}`);
    if (mapped) {
      const found = this.probe(path.join(pkg.dir, mapped)) ?? this.probe(path.join(pkg.dir, mapped.replace(DIST_DIR, "src/")));
      if (found) return found;
    }
    return this.probe(path.join(pkg.dir, sub)) ?? this.probe(path.join(pkg.dir, "src", sub));
  }

  /** Bundler aliases (Vite, webpack) we can't read: accept a unique file whose path ends with the specifier. */
  private bySuffix(fromFile: string, spec: string): string | undefined {
    let clean = spec.replace(/^[@~#]\//, "");
    if (clean.split("/").length < 2 || clean.includes("..")) return undefined;
    const ext = path.extname(clean);
    if (SOURCE_EXTENSIONS.includes(ext)) clean = clean.slice(0, -ext.length);
    const root = this.roots.find((r) => fromFile.startsWith(r + path.sep));
    const key = `${root ?? ""}\0${clean}`;
    const cached = this.suffixCache.get(key);
    if (cached !== undefined) return cached ?? undefined;
    const tail = `${path.sep}${clean.split("/").join(path.sep)}`;
    const matches = new Set<string>();
    const consider = (list: { file: string; stem: string }[] | undefined, suffix: string) => {
      for (const { file, stem } of list ?? []) {
        if (root && !file.startsWith(root + path.sep)) continue;
        if (stem.endsWith(suffix)) matches.add(file);
      }
    };
    consider(this.byBasename.get(path.basename(clean)), tail);
    if (!matches.size) consider(this.indexByDir.get(path.basename(clean)), `${tail}${path.sep}index`);
    const found = matches.size === 1 ? [...matches][0]! : undefined;
    this.suffixCache.set(key, found ?? null);
    return found;
  }

  private probe(base: string): string | undefined {
    if (this.files.has(base)) return base;
    const js = JS_EXT.exec(base);
    if (js) {
      const stem = base.slice(0, -js[0].length);
      for (const ext of [".ts", ".tsx", ".mts", ".cts"]) if (this.files.has(stem + ext)) return stem + ext;
    }
    for (const ext of SOURCE_EXTENSIONS) if (this.files.has(base + ext)) return base + ext;
    for (const ext of SOURCE_EXTENSIONS) {
      const index = path.join(base, `index${ext}`);
      if (this.files.has(index)) return index;
    }
    return undefined;
  }

  private configFor(dir: string): CompilerPaths | undefined {
    const chain: string[] = [];
    let found: CompilerPaths | null | undefined;
    for (let d = dir; ; d = path.dirname(d)) {
      const cached = this.nearestConfig.get(d);
      if (cached !== undefined) {
        found = cached;
        break;
      }
      chain.push(d);
      const own = this.configs.get(d);
      if (own) {
        found = own;
        break;
      }
      if (this.roots.includes(d) || path.dirname(d) === d) {
        found = null;
        break;
      }
    }
    for (const d of chain) this.nearestConfig.set(d, found ?? null);
    return found ?? undefined;
  }

  private async loadPackage(file: string): Promise<void> {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    } catch (err) {
      this.warnings.push(`${file}: unreadable package.json (${(err as Error).message})`);
      return;
    }
    if (typeof json.name !== "string" || this.packages.has(json.name)) return;
    const entries: string[] = [];
    const subpaths = new Map<string, string>();
    for (const field of ["source", "module", "types", "typings", "main"]) if (typeof json[field] === "string") entries.push(json[field] as string);
    const exp = json.exports;
    const pick = (v: unknown): string | undefined => {
      if (typeof v === "string") return v;
      if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        for (const k of ["source", "types", "import", "default", "require", "node"]) {
          const r = pick(o[k]);
          if (r) return r;
        }
      }
      return undefined;
    };
    if (typeof exp === "string") entries.unshift(exp);
    else if (exp && typeof exp === "object")
      for (const [k, v] of Object.entries(exp as Record<string, unknown>)) {
        const target = pick(v);
        if (!target) continue;
        if (k === ".") entries.unshift(target);
        else if (k.startsWith("./")) subpaths.set(k, target);
      }
    this.packages.set(json.name, { dir: path.dirname(file), entries, subpaths });
  }

  private async loadTsconfig(file: string, seen: Set<string>): Promise<CompilerPaths | undefined> {
    if (seen.has(file)) return undefined;
    seen.add(file);
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(stripJsonComments(await readFile(file, "utf8"))) as Record<string, unknown>;
    } catch (err) {
      this.warnings.push(`${file}: unreadable config (${(err as Error).message})`);
      return undefined;
    }
    const dir = path.dirname(file);
    let inherited: CompilerPaths | undefined;
    const ext = json.extends;
    for (const parent of typeof ext === "string" ? [ext] : Array.isArray(ext) ? ext : []) {
      if (typeof parent !== "string" || !parent.startsWith(".")) continue;
      const resolved = path.resolve(dir, parent);
      const target = resolved.endsWith(".json") ? resolved : `${resolved}.json`;
      // Only files inside the repos are read: `extends` must not reach elsewhere on disk.
      const real = await realpath(target).catch(() => undefined);
      if (!real || !this.realRoots.some((root) => isInside(root, real))) {
        this.warnings.push(`${file}: ignored "extends" ${JSON.stringify(parent)}, which is missing or outside the configured repos`);
        continue;
      }
      const loaded = await this.loadTsconfig(target, seen);
      if (loaded) inherited = { baseUrl: loaded.baseUrl ?? inherited?.baseUrl, aliases: loaded.aliases.length ? loaded.aliases : (inherited?.aliases ?? []) };
    }
    const options = (json.compilerOptions ?? {}) as Record<string, unknown>;
    const baseUrl = typeof options.baseUrl === "string" ? path.resolve(dir, options.baseUrl) : inherited?.baseUrl;
    let aliases = inherited?.aliases ?? [];
    if (options.paths && typeof options.paths === "object") {
      const base = baseUrl ?? dir;
      aliases = Object.entries(options.paths as Record<string, unknown>).flatMap(([pattern, targets]) => {
        if (!Array.isArray(targets)) return [];
        const star = pattern.indexOf("*");
        return [
          {
            prefix: star === -1 ? pattern : pattern.slice(0, star),
            suffix: star === -1 ? "" : pattern.slice(star + 1),
            wildcard: star !== -1,
            targets: targets.filter((t): t is string => typeof t === "string").map((t) => path.resolve(base, t)),
          },
        ];
      });
      // Longest prefix first, as TypeScript does.
      aliases.sort((a, b) => b.prefix.length - a.prefix.length);
    }
    return { baseUrl, aliases };
  }
}

/** JSON with comments and trailing commas (tsconfig style) to plain JSON. */
export function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i === -1) break;
      i++;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}
