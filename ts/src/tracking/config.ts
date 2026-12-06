import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { UserError } from "../engine/workspace.js";
import { RULE_ORDER } from "./rules/catalog.js";
import type { AuditConfig, FindingRule, NamingStyle } from "./types.js";

export const DEFAULT_CONFIG_FILE = "tracking.config.yaml";

const NAMING_STYLES = [
  "snake_case",
  "SCREAMING_SNAKE_CASE",
  "camelCase",
  "PascalCase",
  "kebab-case",
  "Title Case",
  "Sentence case",
  "lower case",
] as const satisfies readonly NamingStyle[];

const PLAN_FORMATS = ["yaml", "avo", "segment-protocols", "amplitude", "mixpanel-lexicon"] as const;
const EXPORT_FORMATS = ["mixpanel", "amplitude", "posthog", "segment", "generic"] as const;
const TRANSFORM_TYPES = ["drop_properties", "drop_properties_equal_to", "rename_events", "prefix_events"] as const;
const RULE_SETTINGS = ["off", "error", "warning", "info"] as const;

const name = z.string().min(1);
const argIndex = z.number().int().min(0);
const ruleName = z.enum(RULE_ORDER as [FindingRule, ...FindingRule[]]);
const isAbsolute = (p: string) => path.posix.isAbsolute(p) || path.win32.isAbsolute(p);

// Globs are matched below the repo's path. An absolute pattern or a `..`
// segment would reach outside it, and in MCP mode outside the workspace.
const repoGlob = name.refine(
  (glob) => !isAbsolute(glob) && !/(^|[\\/])\.\.([\\/]|$)/.test(glob),
  "must be a glob relative to the repo's path, without '..'; to scan another folder, add it as a repo",
);

// Read from <repo>/node_modules/<name>, so a name must not be able to point anywhere else.
const packageName = z
  .string()
  .regex(/^(@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/i, "must be an npm package name, e.g. analytics-events or @acme/analytics-events");

const transform = z.discriminatedUnion(
  "type",
  [
    z.strictObject({ type: z.literal("drop_properties"), names: z.array(name).min(1) }),
    z.strictObject({ type: z.literal("drop_properties_equal_to"), field: z.literal("user_id") }),
    z.strictObject({ type: z.literal("rename_events"), map: z.record(name, name) }),
    z.strictObject({ type: z.literal("prefix_events"), prefix: name }),
  ],
  { error: `expected type to be one of ${TRANSFORM_TYPES.join(", ")}` },
);

const ruleSetting = z.enum(RULE_SETTINGS);
const ruleSettings = z.strictObject(
  Object.fromEntries(RULE_ORDER.map((rule) => [rule, ruleSetting.optional()])) as Record<FindingRule, z.ZodOptional<typeof ruleSetting>>,
);

const ignoreEntry = z
  .strictObject({
    rule: ruleName.optional(),
    event: name.optional(),
    property: name.optional(),
    path: name
      .refine((p) => !isAbsolute(p), "is matched against '<repo>/<file>' (e.g. web/src/legacy/**), so it can't be an absolute path")
      .optional(),
    reason: name.optional(),
  })
  .refine((entry) => entry.rule || entry.event || entry.property || entry.path, {
    message: "give at least one of rule, event, property or path; an entry without any would leave out every finding",
  });

// Strict objects so a misspelt option is reported instead of silently ignored.
const configSchema = z.strictObject({
  repos: z
    .array(
      z.strictObject({
        name: name.optional(),
        path: name,
        include: z.array(repoGlob).optional(),
        exclude: z.array(repoGlob).optional(),
        group: name.optional(),
        naming: z.enum([...NAMING_STYLES, "off"]).optional(),
      }),
    )
    .min(1, "list at least one repo to scan"),
  plan: z.strictObject({ file: name, format: z.enum(PLAN_FORMATS).optional() }).optional(),
  observed: z
    .array(
      z
        .strictObject({
          destination: name,
          format: z.enum(EXPORT_FORMATS),
          source: name,
          columns: z.strictObject({ event: name, timestamp: name, properties: name.optional() }).optional(),
        })
        .refine((source) => source.format !== "generic" || source.columns, {
          message: "format generic needs columns: { event, timestamp } naming the export's columns",
          path: ["columns"],
        }),
    )
    .optional(),
  wrappers: z
    .array(
      z.strictObject({
        callee: name,
        event: z.strictObject({ arg: argIndex, property: name.optional() }),
        properties: z.strictObject({ arg: argIndex, property: name.optional() }).optional(),
        destinations: z.array(name).optional(),
        returnedBy: name.optional(),
        repos: z.array(name).min(1, "list at least one repo name, or leave repos out to apply the wrapper to every repo").optional(),
      }),
    )
    .default([]),
  destinations: z
    .record(name, z.strictObject({ transforms: z.array(transform).default([]), ignoreEvents: z.array(name).optional() }))
    .default({}),
  naming: z.enum(NAMING_STYLES).optional(),
  includeTests: z.boolean().default(false),
  thresholds: z
    .strictObject({
      driftMinShare: z.number().min(0).max(1).optional(),
      driftMinEvents: z.number().int().min(1).optional(),
      typoMinLength: z.number().int().min(1).optional(),
    })
    .optional(),
  rules: ruleSettings.optional(),
  ignore: z.array(ignoreEntry).optional(),
  planCoverage: z.enum(["full", "partial"]).optional(),
  resolvePackages: z.array(packageName).optional(),
});

export interface LoadConfigOptions {
  /**
   * Called with the absolute path of each repo and of the plan before anything reads or even stats
   * it; returns the path to use instead, or throws a UserError saying why it may not be read. The
   * MCP tools confine paths to the server's workspace with it.
   */
  confine?: (absolute: string) => Promise<string>;
}

/**
 * Read a YAML audit config, apply defaults and resolve repo and plan paths
 * against the config file's directory. Every problem is reported at once,
 * each naming the field, so a broken config takes one edit to fix.
 */
export async function loadConfig(file: string, options: LoadConfigOptions = {}): Promise<AuditConfig> {
  const configPath = path.resolve(file);
  const label = displayPath(configPath);
  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new UserError(code === "ENOENT" ? `Config file not found: ${label}` : `Cannot read config file ${label}: ${(err as Error).message}`);
  }

  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new UserError(`${label} is not valid YAML: ${(err as Error).message}`);
  }
  if (raw === null || raw === undefined) throw new UserError(`${label} is empty. It needs at least a \`repos\` list.`);

  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw invalidConfig(label, parsed.error.issues.flatMap((issue) => describeIssue(issue, raw)));
  const input = parsed.data;
  const dir = path.dirname(configPath);
  const problems: string[] = [];

  /** The path to read for a field, after confinement and an existence check; undefined when it's unusable. */
  const usable = async (field: string, written: string, kind: "file" | "directory"): Promise<string | undefined> => {
    let absolute = path.resolve(dir, written);
    if (options.confine) {
      try {
        absolute = await options.confine(absolute);
      } catch (err) {
        if (!(err instanceof UserError)) throw err;
        problems.push(`${field}: ${err.message}`);
        return undefined;
      }
    }
    const problem = await checkPath(absolute, kind);
    if (problem) problems.push(`${field}: ${problem}: ${written} (resolved to ${displayPath(absolute)})`);
    return absolute;
  };

  const repos: AuditConfig["repos"] = [];
  for (const [i, repo] of input.repos.entries()) {
    const absolute = (await usable(`repos[${i}].path`, repo.path, "directory")) ?? path.resolve(dir, repo.path);
    const repoName = repo.name ?? path.basename(path.resolve(dir, repo.path));
    if (repos.some((r) => r.name === repoName)) {
      problems.push(`repos[${i}].name: '${repoName}' is used by another repo; give each repo a unique name`);
    }
    repos.push({
      name: repoName,
      path: absolute,
      ...(repo.include && { include: repo.include }),
      ...(repo.exclude && { exclude: repo.exclude }),
      ...(repo.group && { group: repo.group }),
      ...(repo.naming && { naming: repo.naming }),
    });
  }

  // By the names repos end up with, given or taken from their folder, as findings show them.
  const repoNames = repos.map((r) => r.name);
  for (const [i, wrapper] of input.wrappers.entries()) {
    for (const [j, repoName] of (wrapper.repos ?? []).entries()) {
      if (repoNames.includes(repoName)) continue;
      const suggestion = didYouMean(repoName, repoNames);
      problems.push(
        `wrappers[${i}].repos[${j}]: '${repoName}' is not the name of a repo in this config (${repoNames.join(", ")})` +
          `${suggestion ? `; did you mean '${suggestion}'?` : ""}`,
      );
    }
  }

  let plan: AuditConfig["plan"];
  if (input.plan) {
    const absolute = (await usable("plan.file", input.plan.file, "file")) ?? path.resolve(dir, input.plan.file);
    plan = { file: absolute, ...(input.plan.format && { format: input.plan.format }) };
  }
  if (problems.length) throw invalidConfig(label, problems);

  return {
    repos,
    ...(plan && { plan }),
    ...(input.observed && { observed: input.observed }),
    wrappers: input.wrappers,
    destinations: input.destinations,
    ...(input.naming && { naming: input.naming }),
    includeTests: input.includeTests,
    ...(input.thresholds && { thresholds: input.thresholds }),
    ...(input.rules && { rules: input.rules }),
    ...(input.ignore && { ignore: input.ignore }),
    ...(input.planCoverage && { planCoverage: input.planCoverage }),
    ...(input.resolvePackages && { resolvePackages: input.resolvePackages }),
  };
}

/**
 * Write the commented starter config, creating missing parent folders. Uses an
 * exclusive create so an existing config is never replaced, even if one
 * appears concurrently. `repoPath` is the code to scan, relative to the file.
 */
export async function writeStarterConfig(file: string, repoPath = "."): Promise<void> {
  const label = displayPath(path.resolve(file));
  try {
    await mkdir(path.dirname(path.resolve(file)), { recursive: true });
  } catch (err) {
    throw new UserError(`Cannot create the folder for ${label}: ${(err as Error).message}`);
  }
  try {
    await writeFile(file, starterConfig(repoPath), { encoding: "utf8", flag: "wx" });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new UserError(`${label} already exists. Edit it, or remove it first to start over.`);
    throw new UserError(`Cannot write ${label}: ${(err as Error).message}`);
  }
}

async function checkPath(absolute: string, kind: "file" | "directory"): Promise<string | undefined> {
  try {
    const info = await stat(absolute);
    if (kind === "directory" ? !info.isDirectory() : !info.isFile()) return `not a ${kind}`;
    return undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return `${kind} not found`;
    return `cannot read (${(err as Error).message})`;
  }
}

/** One error listing every problem in a config, each naming its field. */
export function invalidConfig(file: string, problems: string[]): UserError {
  return new UserError(`Invalid config ${file}:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
}

/**
 * A path as messages show it: relative to the working directory (forward slashes) when it is
 * inside it, else absolute, so messages stay short where they can and unambiguous where not.
 */
export function displayPath(absolute: string): string {
  const rel = path.relative(process.cwd(), absolute);
  if (rel === "") return ".";
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return absolute;
  return rel.split(path.sep).join("/");
}

function describeIssue(issue: z.core.$ZodIssue, raw: unknown): string[] {
  if (issue.code === "unrecognized_keys") {
    const known = keysAt(configSchema, issue.path);
    const noun = issue.path.length === 1 && issue.path[0] === "rules" ? "rule" : "option";
    return issue.keys.map((key) => {
      const suggestion = didYouMean(key, known);
      return `${fieldName([...issue.path, key])}: unknown ${noun}${suggestion ? ` (did you mean '${suggestion}'?)` : ""}`;
    });
  }
  if (issue.code === "invalid_value") {
    const given = valueAt(raw, issue.path);
    const options = issue.values.filter((v): v is string => typeof v === "string");
    const suggestion = typeof given === "string" ? didYouMean(given, options) : undefined;
    return [`${fieldName(issue.path)}: ${issue.message}${suggestion ? ` (did you mean '${suggestion}'?)` : ""}`];
  }
  const message =
    issue.code === "invalid_type" && issue.message.endsWith("received undefined") ? `missing (expected ${issue.expected})` : issue.message;
  return [`${fieldName(issue.path)}: ${message}`];
}

/** `["repos", 0, "path"]` → `repos[0].path`, the way users read their YAML. */
function fieldName(segments: PropertyKey[]): string {
  if (!segments.length) return "(top level)";
  return segments.map((s, i) => (typeof s === "number" ? `[${s}]` : i === 0 ? String(s) : `.${String(s)}`)).join("");
}

function valueAt(raw: unknown, segments: PropertyKey[]): unknown {
  let current = raw;
  for (const segment of segments) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<PropertyKey, unknown>)[segment];
  }
  return current;
}

/** The option names the schema accepts for the object at `segments`, to suggest the right spelling of an unknown one. */
function keysAt(schema: z.ZodType, segments: PropertyKey[]): string[] {
  let current = [schema];
  for (const segment of segments) current = current.flatMap(unwrap).flatMap((s) => childOf(s, segment));
  return [...new Set(current.flatMap(unwrap).flatMap((s) => (s instanceof z.ZodObject ? Object.keys(s.shape) : [])))];
}

function unwrap(schema: z.ZodType): z.ZodType[] {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault || schema instanceof z.ZodNullable) {
    return unwrap(schema.unwrap() as z.ZodType);
  }
  if (schema instanceof z.ZodUnion) return (schema.options as readonly z.ZodType[]).flatMap(unwrap);
  return [schema];
}

function childOf(schema: z.ZodType, segment: PropertyKey): z.ZodType[] {
  if (schema instanceof z.ZodObject && typeof segment === "string") {
    const child = (schema.shape as Record<string, z.ZodType>)[segment];
    return child ? [child] : [];
  }
  if (schema instanceof z.ZodArray && typeof segment === "number") return [schema.element as z.ZodType];
  if (schema instanceof z.ZodRecord && typeof segment === "string") return [schema.valueType as z.ZodType];
  return [];
}

const normalise = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The candidate `input` most likely meant: the same letters ignoring case and punctuation
 * (include_tests → includeTests), a small typo (exlude → exclude, wrapers → wrappers), or the
 * only candidate it is the start of (naming → naming_convention). Undefined when none is close.
 */
export function didYouMean(input: string, candidates: readonly string[]): string | undefined {
  const key = normalise(input);
  if (!key) return undefined;
  const normalised = candidates.map((candidate) => ({ candidate, key: normalise(candidate) }));
  const same = normalised.find((c) => c.key === key);
  if (same) return same.candidate;
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const c of normalised) {
    const distance = editDistance(key, c.key);
    if (distance < bestDistance) {
      best = c.candidate;
      bestDistance = distance;
    }
  }
  const allowed = key.length <= 4 ? 1 : key.length <= 8 ? 2 : 3;
  if (best !== undefined && bestDistance <= allowed) return best;
  if (key.length < 4) return undefined;
  const prefixed = normalised.filter((c) => c.key.length >= 4 && (c.key.startsWith(key) || key.startsWith(c.key)));
  return prefixed.length === 1 ? prefixed[0]!.candidate : undefined;
}

/** Edits (insert, delete, substitute, swap two neighbours) turning `a` into `b`. */
function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, rows[i - 2]![j - 2]! + 1);
      rows[i]![j] = d;
    }
  }
  return rows[a.length]![b.length]!;
}

/**
 * The config `engineer-your-data audit init` writes, scanning `repoPath` (relative to the config file).
 * Every option is explained so the first run needs no docs.
 */
export function starterConfig(repoPath = "."): string {
  // Plain only when YAML reads it back as this string: not a number (2024), boolean or null.
  const repo = /^[\w./-]+$/.test(repoPath) && parse(repoPath) === repoPath ? repoPath : JSON.stringify(repoPath);
  return `# Tracking audit config for engineer-your-data.
#
# The audit reads your code (and optionally your tracking plan and exported
# event data) and reports where they disagree: events nobody planned, planned
# events no code sends, properties with the wrong type, inconsistent naming.
#
# Run it with:   npx engineer-your-data audit
# (add --config <this file> when it isn't ./${DEFAULT_CONFIG_FILE})
# Paths below are relative to this file.

# Code to scan. Files are read as text; nothing is executed or installed.
repos:
  - path: ${repo}
    # name: web                  # Shown in findings. Default: the folder name.
    # include: ["src/**"]        # Only scan files matching these globs (relative to path).
    # exclude: ["**/legacy/**"]  # Skip files matching these globs.
    # group: shop                # Repos of one product share a group (the default: all repos);
    #                            # naming and duplicate checks only compare names within a group.
    # naming: snake_case         # This repo's naming style, instead of \`naming\` below; off skips the check.

# Direct SDK calls (PostHog, Segment, RudderStack, Mixpanel, Amplitude, gtag,
# Google Tag Manager's dataLayer, Firebase, Snowplow, Braze, Vercel Analytics)
# are found automatically, and so are your own functions that call an SDK.
# Declare a wrapper when it can't be discovered, e.g. it lives in a package
# outside the scanned repos or sends events over HTTP.
# wrappers:
#   - callee: analytics.logEvent   # As written at call sites.
#     event: { arg: 0 }            # Argument holding the event name (0 = first).
#     properties: { arg: 1 }       # Argument holding the properties object.
#   - callee: trackEvent           # trackEvent({ type: "Signed Up", plan: "pro" })
#     event: { arg: 0, property: type }
#     destinations: [posthog]      # Where its events go, if not every destination.
#     repos: [web]                 # Only in these repos (by name), if not every repo.
#   - callee: captureServerEvent   # captureServerEvent({ event: "Signed Up", properties: { plan } })
#     event: { arg: 0, property: event }
#     properties: { arg: 0, property: properties }
#   - callee: capture              # Only the capture a hook returns: const capture = useCapture()
#     returnedBy: useCapture       # (other functions called capture are left alone)
#     event: { arg: 0 }

# Packages under node_modules whose event-name constants should be read
# (as text, never executed), when call sites import names from them.
# resolvePackages: ["@acme/analytics-events"]

# Your tracking plan, to check code against what the team intended.
# format is detected from the content; set it to override:
# yaml | avo | segment-protocols | amplitude | mixpanel-lexicon
# plan:
#   file: tracking-plan.yaml

# full (the default): these repos send every planned event. partial: they send
# only part of the plan (one repo per CI run), so planned events none of them
# sends are not reported.
# planCoverage: partial

# Raw events exported from your analytics tools, to check what actually
# arrived. Read with DuckDB; files must be inside this file's folder.
# observed:
#   - destination: mixpanel
#     format: mixpanel             # mixpanel | amplitude | posthog | segment | generic
#     source: exports/mixpanel/*.json
#   - destination: warehouse
#     format: generic              # One row per event; name the columns:
#     source: exports/events.parquet
#     columns: { event: event_name, timestamp: sent_at, properties: props }
#     # Leave properties out when each property is a column of its own:
#     # every column besides the event and timestamp is then a property.

# Rewrites a destination applies before storing events, so the differences
# they cause aren't reported as drift.
# destinations:
#   mixpanel:
#     transforms:
#       - { type: prefix_events, prefix: "web_" }
#       - { type: rename_events, map: { "Sign Up": "Signed Up" } }
#       - { type: drop_properties, names: [ip, user_agent] }
#       - { type: drop_properties_equal_to, field: user_id }
#     # Events its SDK sends by itself, beyond the built-in list ($-prefixed,
#     # session_start, Application Opened, page_view, ...):
#     ignoreEvents: [mp_page_view]

# Expected event naming style. Default: the style most of your events use,
# with the others reported as outliers.
# snake_case | SCREAMING_SNAKE_CASE | camelCase | PascalCase | kebab-case |
# Title Case | Sentence case | lower case
# naming: Title Case

# Tests often call tracking functions with fake events, so they're skipped.
# includeTests: false

# Turn rules off or change their severity: off | error | warning | info.
# inconsistent_properties runs only when given a severity here.
# rules:
#   naming_convention: off
#   unplanned_event: error
#   inconsistent_properties: info

# Known findings to leave out. Every field given must match; event, property
# and path take * and ** globs, and path is matched against "<repo>/<file>".
# ignore:
#   - { rule: unplanned_event, event: "debug_*", reason: Internal debugging events }
#   - { path: "web/src/legacy/**", reason: Being rewritten }
# A single call can also be left out in code, with a comment on its line or the line above:
#   // tracking-audit-ignore                                     (every rule)
#   // tracking-audit-ignore naming_convention, unplanned_event  (only these)

# Limits the rules use, shown with their defaults.
# thresholds:
#   driftMinShare: 0.01   # Report a mixed type or missing property from 1% of events...
#   driftMinEvents: 10    # ...and at least 10 events.
#   typoMinLength: 8      # Names one edit apart are near duplicates from this length.
`;
}

/** The starter config for the current folder, as `audit init` writes it by default. */
export const STARTER_CONFIG = starterConfig();

