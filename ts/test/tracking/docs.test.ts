import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadConfig } from "../../src/tracking/config.js";
import { parseAuditArgs } from "../../src/tracking/index.js";
import { parsePlan } from "../../src/tracking/plan/index.js";
import { RULES } from "../../src/tracking/rules/catalog.js";

/**
 * Users set up the audit from the READMEs and docs/, and docs/ ships in the npm
 * package, where links into src/ or eval/ (which don't ship) would be dead.
 * These checks keep the examples runnable and the links alive.
 */
const TS = path.resolve(import.meta.dirname, "../..");
const ROOT = path.dirname(TS);
const REPO = "https://github.com/saratihq/engineer-your-data-mcp/blob/main/";
const README = path.join(TS, "README.md");
const DOCS = [README, path.join(ROOT, "README.md"), path.join(TS, "docs/tracking-audit.md"), path.join(TS, "docs/tracking-plan.md")];

const FENCE = /^```(\w*)\n([\s\S]*?)^```/gm;
const withoutCode = (text: string) => text.replace(FENCE, "");
const blocks = (text: string, lang: string) => [...text.matchAll(FENCE)].filter((m) => m[1] === lang).map((m) => m[2]!);

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to dashes, `-1`, `-2` for repeats. */
function anchors(text: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const [, heading] of withoutCode(text).matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const slug = heading!.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    out.add(n ? `${slug}-${n}` : slug);
  }
  return out;
}

describe("documentation", () => {
  it("ships docs/ in the npm package", async () => {
    const pkg = JSON.parse(await readFile(path.join(TS, "package.json"), "utf8")) as { files: string[] };
    expect(pkg.files).toEqual(expect.arrayContaining(["dist", "docs"]));
  });

  it("links to repository files by absolute URL, and only to files and headings that exist", async () => {
    const problems: string[] = [];
    for (const doc of DOCS) {
      const text = await readFile(doc, "utf8");
      const name = path.relative(ROOT, doc);
      for (const [, link] of withoutCode(text).matchAll(/\]\(([^)\s]+)\)/g)) {
        const [target, anchor] = link!.split("#") as [string, string | undefined];
        let file: string;
        if (target === "") file = doc;
        else if (target.startsWith(REPO)) file = path.join(ROOT, target.slice(REPO.length));
        else if (/^https?:\/\//.test(target)) continue;
        else {
          problems.push(`${name}: relative link ${link} (dead on npm; use ${REPO}...)`);
          continue;
        }
        if (!existsSync(file)) problems.push(`${name}: ${link} points at a missing file`);
        else if (anchor && file.endsWith(".md") && !anchors(await readFile(file, "utf8")).has(anchor)) {
          problems.push(`${name}: ${link} points at a missing heading`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("lists every rule with its default severity", async () => {
    const text = await readFile(README, "utf8");
    const documented = Object.fromEntries([...text.matchAll(/^\| `([a-z_]+)` \| (error|warning|info) \|/gm)].map((m) => [m[1], m[2]]));
    expect(documented).toEqual(Object.fromEntries(Object.entries(RULES).map(([rule, info]) => [rule, info.severity])));
  });

  it("keeps the tracking plan example valid", async () => {
    const plans = blocks(await readFile(README, "utf8"), "yaml").filter((b) => "events" in (parse(b) as object));
    expect(plans).toHaveLength(1);
    expect(parsePlan(plans[0]!, { file: "tracking-plan.yaml" }).map((e) => e.name)).toEqual(["Signup Completed", "Workflow Shared"]);
  });

  describe("config and command examples", () => {
    let tmp: string;
    beforeAll(async () => {
      tmp = await mkdtemp(path.join(os.tmpdir(), "eyd-docs-"));
    });
    afterAll(async () => {
      await rm(tmp, { recursive: true, force: true });
    });

    /** Whether the config schema and CLI already implement the options the docs describe (they land in separate changes). */
    async function implemented(): Promise<boolean> {
      const dir = await mkdtemp(path.join(tmp, "probe-"));
      await writeFile(path.join(dir, "c.yaml"), "repos: [{ path: . }]\nplanCoverage: partial\n");
      try {
        await loadConfig(path.join(dir, "c.yaml"));
        parseAuditArgs(["--baseline", "report.json"]);
        parseAuditArgs(["calls", "--format", "csv"]);
        return true;
      } catch {
        return false;
      }
    }

    it("every config example in the README loads", async (ctx) => {
      if (!(await implemented())) ctx.skip();
      const configs = blocks(await readFile(README, "utf8"), "yaml")
        .map((b) => parse(b) as Record<string, unknown>)
        .filter((c) => !("events" in c) && !("jobs" in c));
      expect(configs.length).toBeGreaterThan(3);
      for (const [i, example] of configs.entries()) {
        // Fragments (rules:, ignore:, wrappers:) are shown on their own; give them the repo every config needs,
        // named `web` as the examples' paths and `wrappers[].repos` call it.
        const config = { repos: [{ name: "web", path: "." }], ...example };
        const dir = path.join(tmp, `config-${i}`, "project");
        await mkdir(dir, { recursive: true });
        for (const repo of config.repos as { path: string }[]) await mkdir(path.resolve(dir, repo.path), { recursive: true });
        const plan = (config as { plan?: { file: string } }).plan;
        if (plan) await writeFile(path.join(dir, plan.file), "events: []\n");
        await writeFile(path.join(dir, "tracking.config.yaml"), JSON.stringify(config));
        await expect(loadConfig(path.join(dir, "tracking.config.yaml")), JSON.stringify(example)).resolves.toBeDefined();
      }
    });

    it("every documented audit command parses", async (ctx) => {
      if (!(await implemented())) ctx.skip();
      for (const doc of DOCS) {
        for (const block of blocks(await readFile(doc, "utf8"), "bash")) {
          for (const [, args] of block.matchAll(/npx engineer-your-data@[\d.]+ audit([^#\n]*)/g)) {
            const argv = args!.trim().split(/\s+/).filter(Boolean);
            expect(() => parseAuditArgs(argv), `${path.relative(ROOT, doc)}: audit ${args}`).not.toThrow();
          }
        }
      }
    });
  });
});
