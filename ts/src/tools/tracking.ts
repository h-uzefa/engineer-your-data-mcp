import type { McpServer } from "@modelcontextprotocol/server";
import path from "node:path";
import { z } from "zod";
import { TABLE_NAME, type DataEngine } from "../engine/engine.js";
import { UserError } from "../engine/workspace.js";
import { DEFAULT_CONFIG_FILE, loadConfig } from "../tracking/config.js";
import { extractCalls } from "../tracking/extract/index.js";
import { runConfiguredAudit, type AuditDeps } from "../tracking/index.js";
import type { AuditConfig, EventNameRef, Finding, ObservedSource, TrackingCall } from "../tracking/types.js";
import { MAX_RESULT_CHARS, limitArg, registerTool } from "./common.js";
import { globToRegExp } from "./files.js";

const configArg = z
  .string()
  .min(1)
  .default(DEFAULT_CONFIG_FILE)
  .describe(
    "Workspace-relative path to the tracking audit config (YAML). Create one with `npx engineer-your-data audit init`; its paths are relative to the config file and must stay inside the workspace.",
  );

const SEVERITY_ORDER: Record<Finding["severity"], number> = { error: 0, warning: 1, info: 2 };

/** `deps` replaces pipeline stages in tests. */
export function registerTrackingTools(server: McpServer, engine: DataEngine, deps: Partial<AuditDeps> = {}): void {
  registerTool(
    server,
    "audit_tracking",
    {
      title: "Audit analytics tracking",
      description: [
        "Compare product analytics tracking across code, the tracking plan and exported event data, as configured in a tracking audit config.",
        "Reports events sent but not planned, planned but never sent or received, missing or mistyped properties, naming outliers, near-duplicate names and event names the checker could not resolve.",
        "Findings come most severe first, each with evidence (call sites, plan entry, observed counts) and usually a concrete fix.",
        "`warnings` lists inputs that could not be fully read (unparsable files, declared wrappers matching nothing, export rows without names), which may hide findings.",
      ].join(" "),
      inputSchema: z.object({ config: configArg }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ config }) => {
      const loaded = await loadConfined(engine, config);
      const report = await runConfiguredAudit(loaded, { engine, deps });
      const findings = report.findings
        .map((finding, i) => ({ finding, i }))
        .sort((a, b) => SEVERITY_ORDER[a.finding.severity] - SEVERITY_ORDER[b.finding.severity] || a.i - b.i)
        .map(({ finding }) => finding);
      return capList(
        { config, generated_at: report.generatedAt, summary: report.summary, warnings: report.warnings },
        "findings",
        findings,
        findings.length,
        (kept, total) =>
          `Only the ${kept} most severe of ${total} findings fit in the response. Fix these first, or run \`npx engineer-your-data audit --config ${config}\` for the full report.`,
      );
    },
  );

  registerTool(
    server,
    "find_tracking_calls",
    {
      title: "Find tracking calls",
      description: [
        "List the analytics tracking calls in the repos of a tracking audit config: where each event is sent, through which wrapper, to which destinations, with which properties.",
        "Filter by event to answer 'where is X tracked?' and by file to see what a part of the code sends.",
      ].join(" "),
      inputSchema: z.object({
        config: configArg,
        event: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Event name as sent (e.g. 'Signed Up') or as written (e.g. 'EVENTS.SIGNED_UP'). Case-insensitive; * matches any text. Template names such as `${feature} opened` match the names they can produce.",
          ),
        file: z
          .string()
          .min(1)
          .optional()
          .describe("Only calls in files whose path (relative to the repo, or 'repo/path') matches this glob, e.g. 'src/billing/*', or contains this text."),
        limit: limitArg(100),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ config, event, file, limit }) => {
      const loaded = await loadConfined(engine, config);
      const calls = await (deps.extractCalls ?? extractCalls)(loaded);
      const matchesEvent = event === undefined ? () => true : eventMatcher(event);
      const matchesFile = file === undefined ? () => true : fileMatcher(file);
      const matched = calls
        .filter((call) => matchesEvent(call.event) && matchesFile(call))
        .sort(
          (a, b) =>
            a.location.repo.localeCompare(b.location.repo) ||
            a.location.file.localeCompare(b.location.file) ||
            a.location.line - b.location.line ||
            a.location.column - b.location.column,
        );
      return capList(
        { config, total_calls: calls.length, matched: matched.length },
        "calls",
        matched.slice(0, limit),
        matched.length,
        (kept, total) => `Showing ${kept} of ${total} matching calls. Narrow the search with \`event\` or \`file\`.`,
      );
    },
  );
}

/**
 * Load a config and confine every path it names to the workspace, as tool
 * arguments are: repos and the plan are checked through symlinks, and
 * observed file sources are rebased from the config's folder onto the
 * workspace root, where the engine resolves them. Session tables stay names.
 */
async function loadConfined(engine: DataEngine, configArg: string): Promise<AuditConfig> {
  const { workspace } = engine;
  const file = await workspace.resolve(configArg, { mustExist: true });
  const config = await loadConfig(file);
  const inside = async (absolute: string, field: string, mustExist: boolean): Promise<string> => {
    try {
      return await workspace.resolve(absolute, { mustExist });
    } catch (err) {
      if (err instanceof UserError) throw new UserError(`${configArg}: ${field}: ${err.message}`);
      throw err;
    }
  };

  const repos = [];
  for (const [i, repo] of config.repos.entries()) repos.push({ ...repo, path: await inside(repo.path, `repos[${i}].path`, true) });
  const plan = config.plan && { ...config.plan, file: await inside(config.plan.file, "plan.file", true) };

  let observed: ObservedSource[] | undefined;
  if (config.observed) {
    observed = [];
    for (const [i, source] of config.observed.entries()) {
      if (TABLE_NAME.test(source.source) && (await engine.tableExists(source.source))) {
        observed.push(source);
        continue;
      }
      // A glob can't be resolved on disk, so check the directory before its
      // first wildcard. `absolute` is normalised, so any `..` escape shows up
      // in that directory too.
      const absolute = path.resolve(path.dirname(file), source.source);
      const fromRoot = path.relative(workspace.root, absolute);
      const globAt = fromRoot.search(/[*?[{]/);
      const literal = globAt === -1 ? absolute : path.dirname(path.join(workspace.root, `${fromRoot.slice(0, globAt)}x`));
      const real = await inside(literal, `observed[${i}].source`, false);
      observed.push({ ...source, source: workspace.relative(path.join(real, path.relative(literal, absolute))) });
    }
  }
  return { ...config, repos, ...(plan && { plan }), ...(observed && { observed }) };
}

/** Keep as many items as fit in a tool result (cf. fitToLimit, which only trims row lists) and say what was left out. */
function capList<T>(
  base: Record<string, unknown>,
  key: string,
  items: T[],
  total: number,
  note: (kept: number, total: number) => string,
): Record<string, unknown> {
  const build = (n: number) => ({
    ...base,
    [key]: items.slice(0, n),
    returned: n,
    truncated: n < total,
    ...(n < total && { note: note(n, total) }),
  });
  const fits = (n: number) => JSON.stringify(build(n)).length <= MAX_RESULT_CHARS;
  if (fits(items.length)) return build(items.length);
  let lo = 0;
  let hi = items.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return build(lo);
}

function eventMatcher(query: string): (event: EventNameRef) => boolean {
  const pattern = globToRegExp(query);
  const literalQuery = !/[*?]/.test(query);
  return (event) => {
    switch (event.kind) {
      case "literal":
        return pattern.test(event.name);
      case "reference":
        return pattern.test(event.expression) || (event.name !== undefined && pattern.test(event.name));
      case "template":
        return pattern.test(event.expression) || pattern.test(event.pattern) || (literalQuery && globToRegExp(event.pattern).test(query));
      case "dynamic":
        return pattern.test(event.expression) || (event.alternatives ?? []).some((name) => pattern.test(name));
    }
  };
}

function fileMatcher(query: string): (call: TrackingCall) => boolean {
  const candidates = (call: TrackingCall) => [call.location.file, `${call.location.repo}/${call.location.file}`];
  if (/[*?]/.test(query)) {
    const pattern = globToRegExp(query);
    return (call) => candidates(call).some((c) => pattern.test(c));
  }
  return (call) => candidates(call).some((c) => c.includes(query));
}
