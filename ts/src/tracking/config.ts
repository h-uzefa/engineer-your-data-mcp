import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { UserError } from "../engine/workspace.js";
import type { AuditConfig, NamingStyle } from "./types.js";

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

const name = z.string().min(1);
const argIndex = z.number().int().min(0);

// Globs are matched below the repo's path. An absolute pattern or a `..`
// segment would reach outside it, and in MCP mode outside the workspace.
const repoGlob = name.refine(
  (glob) => !path.posix.isAbsolute(glob) && !path.win32.isAbsolute(glob) && !/(^|[\\/])\.\.([\\/]|$)/.test(glob),
  "must be a glob relative to the repo's path, without '..'; to scan another folder, add it as a repo",
);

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
});

/**
 * Read a YAML audit config, apply defaults and resolve repo and plan paths
 * against the config file's directory. Every problem is reported at once,
 * each naming the field, so a broken config takes one edit to fix.
 */
export async function loadConfig(file: string): Promise<AuditConfig> {
  const configPath = path.resolve(file);
  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new UserError(code === "ENOENT" ? `Config file not found: ${file}` : `Cannot read config file ${file}: ${(err as Error).message}`);
  }

  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new UserError(`${file} is not valid YAML: ${(err as Error).message}`);
  }
  if (raw === null || raw === undefined) throw new UserError(`${file} is empty. It needs at least a \`repos\` list.`);

  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw invalidConfig(file, parsed.error.issues.flatMap(describeIssue));
  const input = parsed.data;
  const dir = path.dirname(configPath);
  const problems: string[] = [];

  const repos: AuditConfig["repos"] = [];
  for (const [i, repo] of input.repos.entries()) {
    const absolute = path.resolve(dir, repo.path);
    const problem = await checkPath(absolute, "directory");
    if (problem) problems.push(`repos[${i}].path: ${problem}: ${repo.path} (resolved to ${absolute})`);
    const repoName = repo.name ?? path.basename(absolute);
    if (repos.some((r) => r.name === repoName)) {
      problems.push(`repos[${i}].name: '${repoName}' is used by another repo; give each repo a unique name`);
    }
    repos.push({
      name: repoName,
      path: absolute,
      ...(repo.include && { include: repo.include }),
      ...(repo.exclude && { exclude: repo.exclude }),
      ...(repo.group && { group: repo.group }),
    });
  }

  let plan: AuditConfig["plan"];
  if (input.plan) {
    const absolute = path.resolve(dir, input.plan.file);
    const problem = await checkPath(absolute, "file");
    if (problem) problems.push(`plan.file: ${problem}: ${input.plan.file} (resolved to ${absolute})`);
    plan = { file: absolute, ...(input.plan.format && { format: input.plan.format }) };
  }
  if (problems.length) throw invalidConfig(file, problems);

  return {
    repos,
    ...(plan && { plan }),
    ...(input.observed && { observed: input.observed }),
    wrappers: input.wrappers,
    destinations: input.destinations,
    ...(input.naming && { naming: input.naming }),
    includeTests: input.includeTests,
    ...(input.thresholds && { thresholds: input.thresholds }),
  };
}

/**
 * Write the commented starter config. Uses an exclusive create so an
 * existing config is never replaced, even if one appears concurrently.
 */
export async function writeStarterConfig(file: string): Promise<void> {
  try {
    await writeFile(file, STARTER_CONFIG, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new UserError(`${file} already exists. Edit it, or remove it first to start over.`);
    throw new UserError(`Cannot write ${file}: ${(err as Error).message}`);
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

/** Every option name the schema accepts, to suggest the right spelling for an unknown one. */
const KNOWN_KEYS = [
  ...["repos", "name", "path", "include", "exclude", "plan", "file", "format", "observed", "destination", "source"],
  ...["columns", "event", "timestamp", "properties", "wrappers", "callee", "arg", "property", "destinations"],
  ...["transforms", "type", "names", "field", "map", "prefix", "naming", "includeTests", "group", "returnedBy"],
  ...["ignoreEvents", "thresholds", "driftMinShare", "driftMinEvents", "typoMinLength"],
];
const normalise = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "");

function describeIssue(issue: z.core.$ZodIssue): string[] {
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((key) => {
      const known = KNOWN_KEYS.find((k) => normalise(k) === normalise(key));
      return `${fieldName([...issue.path, key])}: unknown option${known ? ` (did you mean '${known}'?)` : ""}`;
    });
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

/** Written by `engineer-your-data audit init`. Every option is explained so the first run needs no docs. */
export const STARTER_CONFIG = `# Tracking audit config for engineer-your-data.
#
# The audit reads your code (and optionally your tracking plan and exported
# event data) and reports where they disagree: events nobody planned, planned
# events no code sends, properties with the wrong type, inconsistent naming.
#
# Run it from this folder:   npx engineer-your-data audit
# Paths below are relative to this file.

# Code to scan. Files are read as text; nothing is executed or installed.
repos:
  - path: .
    # name: web                  # Shown in findings. Default: the folder name.
    # include: ["src/**"]        # Only scan files matching these globs (relative to path).
    # exclude: ["**/legacy/**"]  # Skip files matching these globs.
    # group: shop                # Repos of one product share a group (the default: all repos);
    #                            # naming and duplicate checks only compare names within a group.

# Direct SDK calls (PostHog, Segment, RudderStack, Mixpanel, Amplitude, gtag)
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
#   - callee: captureServerEvent   # captureServerEvent({ event: "Signed Up", properties: { plan } })
#     event: { arg: 0, property: event }
#     properties: { arg: 0, property: properties }
#   - callee: capture              # Only the capture a hook returns: const capture = useCapture()
#     returnedBy: useCapture       # (other functions called capture are left alone)
#     event: { arg: 0 }

# Your tracking plan, to check code against what the team intended.
# format is detected from the content; set it to override:
# yaml | avo | segment-protocols | amplitude | mixpanel-lexicon
# plan:
#   file: tracking-plan.yaml

# Raw events exported from your analytics tools, to check what actually
# arrived. Read with DuckDB; files must be inside this folder.
# observed:
#   - destination: mixpanel
#     format: mixpanel             # mixpanel | amplitude | posthog | segment | generic
#     source: exports/mixpanel/*.json
#   - destination: warehouse
#     format: generic              # One row per event; name the columns:
#     source: exports/events.parquet
#     columns: { event: event_name, timestamp: sent_at, properties: props }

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

# Limits the rules use, shown with their defaults.
# thresholds:
#   driftMinShare: 0.01   # Report a mixed type or missing property from 1% of events...
#   driftMinEvents: 10    # ...and at least 10 events.
#   typoMinLength: 8      # Names one edit apart are near duplicates from this length.
`;
