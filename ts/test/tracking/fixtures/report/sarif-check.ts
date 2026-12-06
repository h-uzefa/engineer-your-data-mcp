/**
 * Structural checks for the SARIF 2.1.0 logs the audit writes: the parts of
 * the OASIS schema those logs use (required properties, enums, 1-based
 * regions, URI references, declared bases, rule indexes) plus what GitHub
 * code scanning requires to accept an upload (a located result, a driver
 * name, at most 25,000 results per run, and so on).
 *
 * Not the official JSON schema: this checks what the reporter can get wrong.
 */
const LEVELS = new Set(["none", "note", "warning", "error"]);
const MAX_RESULTS = 25_000;

type Json = Record<string, unknown>;

export function sarifProblems(log: unknown, options: { requireLocations?: boolean } = {}): string[] {
  const problems: string[] = [];
  const fail = (where: string, what: string) => problems.push(`${where}: ${what}`);
  const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
  const text = (v: unknown, where: string) => {
    if (!isObject(v) || typeof v.text !== "string" || !v.text) fail(where, "needs a non-empty message object with text");
  };
  if (!isObject(log)) return ["log: not an object"];
  if (log.version !== "2.1.0") fail("version", `must be "2.1.0", got ${JSON.stringify(log.version)}`);
  if (typeof log.$schema !== "string" || !/^https:\/\//.test(log.$schema)) fail("$schema", "should be an https URI");
  if (!Array.isArray(log.runs) || !log.runs.length) return [...problems, "runs: needs at least one run"];
  log.runs.forEach((run: unknown, r) => {
    const at = `runs[${r}]`;
    if (!isObject(run)) return fail(at, "not an object");
    const driver = isObject(run.tool) && isObject(run.tool.driver) ? run.tool.driver : undefined;
    if (!driver || typeof driver.name !== "string" || !driver.name) return fail(`${at}.tool.driver`, "needs a name");
    const rules = Array.isArray(driver.rules) ? driver.rules : [];
    const ids = new Set<string>();
    rules.forEach((rule: unknown, i) => {
      const where = `${at}.tool.driver.rules[${i}]`;
      if (!isObject(rule) || typeof rule.id !== "string") return fail(where, "needs an id");
      if (ids.has(rule.id)) fail(where, `duplicate id ${rule.id}`);
      ids.add(rule.id);
      text(rule.shortDescription, `${where}.shortDescription`);
      const level = isObject(rule.defaultConfiguration) ? rule.defaultConfiguration.level : undefined;
      if (level !== undefined && !LEVELS.has(String(level))) fail(`${where}.defaultConfiguration.level`, `invalid level ${String(level)}`);
    });
    const bases = isObject(run.originalUriBaseIds) ? run.originalUriBaseIds : {};
    if (Array.isArray(run.invocations))
      run.invocations.forEach((inv: unknown, i) => {
        const where = `${at}.invocations[${i}]`;
        if (!isObject(inv) || typeof inv.executionSuccessful !== "boolean") return fail(where, "needs executionSuccessful");
        if (inv.endTimeUtc !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(String(inv.endTimeUtc)))
          fail(`${where}.endTimeUtc`, "must be a UTC date-time");
        const notes = inv.toolExecutionNotifications;
        if (notes !== undefined) {
          if (!Array.isArray(notes)) return fail(`${where}.toolExecutionNotifications`, "must be an array");
          notes.forEach((n: unknown, j) => {
            const nw = `${where}.toolExecutionNotifications[${j}]`;
            if (!isObject(n)) return fail(nw, "not an object");
            text(n.message, `${nw}.message`);
            if (n.level !== undefined && !LEVELS.has(String(n.level))) fail(`${nw}.level`, `invalid level ${String(n.level)}`);
          });
        }
      });
    const results = Array.isArray(run.results) ? run.results : undefined;
    if (!results) return fail(`${at}.results`, "must be an array");
    if (results.length > MAX_RESULTS) fail(`${at}.results`, `GitHub accepts at most ${MAX_RESULTS} results per run`);
    results.forEach((result: unknown, i) => {
      const where = `${at}.results[${i}]`;
      if (!isObject(result)) return fail(where, "not an object");
      text(result.message, `${where}.message`);
      if (typeof result.ruleId !== "string") fail(where, "needs a ruleId");
      if (result.ruleIndex !== undefined) {
        const rule = rules[Number(result.ruleIndex)];
        if (!isObject(rule) || rule.id !== result.ruleId) fail(`${where}.ruleIndex`, "does not point at the result's rule");
      }
      if (result.level !== undefined && !LEVELS.has(String(result.level))) fail(`${where}.level`, `invalid level ${String(result.level)}`);
      const locations = Array.isArray(result.locations) ? result.locations : [];
      if (options.requireLocations && !locations.length) fail(where, "has no location; GitHub code scanning rejects the upload");
      if (locations.length > 10) fail(`${where}.locations`, "GitHub shows at most 10 locations per result");
      locations.forEach((loc: unknown, j) => {
        const lw = `${where}.locations[${j}].physicalLocation`;
        const physical = isObject(loc) && isObject(loc.physicalLocation) ? loc.physicalLocation : undefined;
        if (!physical) return fail(lw, "missing");
        const artifact = isObject(physical.artifactLocation) ? physical.artifactLocation : undefined;
        if (!artifact || typeof artifact.uri !== "string" || !artifact.uri) return fail(`${lw}.artifactLocation`, "needs a uri");
        const uri = artifact.uri;
        const absolute = /^[a-z][a-z0-9+.-]*:/i.test(uri);
        if (/[\s\\]/.test(uri) || /%(?![0-9A-F]{2})/i.test(uri)) fail(`${lw}.artifactLocation.uri`, `not a valid URI reference: ${uri}`);
        if (artifact.uriBaseId !== undefined) {
          if (absolute) fail(`${lw}.artifactLocation`, "an absolute uri must not have a uriBaseId");
          if (!(String(artifact.uriBaseId) in bases)) fail(`${lw}.artifactLocation.uriBaseId`, `${String(artifact.uriBaseId)} is not declared in originalUriBaseIds`);
        } else if (!absolute) fail(`${lw}.artifactLocation`, `relative uri ${uri} needs a uriBaseId`);
        if (uri.startsWith("/") && !absolute) fail(`${lw}.artifactLocation.uri`, "relative uris must not start with /");
        const region = isObject(physical.region) ? physical.region : undefined;
        if (!region) return fail(`${lw}.region`, "missing");
        if (!Number.isInteger(region.startLine) || Number(region.startLine) < 1) fail(`${lw}.region.startLine`, "must be an integer >= 1");
        if (region.startColumn !== undefined && (!Number.isInteger(region.startColumn) || Number(region.startColumn) < 1))
          fail(`${lw}.region.startColumn`, "must be an integer >= 1");
      });
    });
  });
  return problems;
}
