import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import type { DataEngine } from "../../../../src/engine/engine.js";
import { runAuditCommand, type CommandDeps, type CommandIO, type Extraction } from "../../../../src/tracking/index.js";
import type { PlanFormat } from "../../../../src/tracking/plan/index.js";
import type { AuditInput } from "../../../../src/tracking/rules/index.js";
import type {
  AuditConfig,
  AuditReport,
  EventNameRef,
  Finding,
  ObservedEvent,
  ObservedSource,
  PlannedEvent,
  RepoCoverage,
  TrackingCall,
} from "../../../../src/tracking/types.js";

/** Fresh project folders under one temp root, removed by `cleanup`. */
export async function projects(prefix: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  let n = 0;
  return {
    root,
    /** A new folder with the given files and an empty `app/` repo folder. */
    async create(files: Record<string, string> = {}): Promise<string> {
      const dir = path.join(root, `p${++n}`);
      await mkdir(path.join(dir, "app"), { recursive: true });
      await writeFiles(dir, files);
      return dir;
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
}

export const call = (file: string, line: number, event: EventNameRef, extra: Partial<TrackingCall> = {}): TrackingCall => ({
  id: `${extra.location?.repo ?? "app"}:${file}:${line}`,
  location: { repo: "app", file, line, column: 3 },
  callee: "analytics.track",
  via: [],
  destinations: ["posthog"],
  event,
  properties: [{ name: "plan", valueKind: "string", literal: "pro" }],
  propertiesOpen: false,
  isTest: false,
  ...extra,
});

/** A finding as runAudit returns it; its fingerprint, like the real one, ignores lines. */
export const finding = (severity: Finding["severity"], event: string, extra: Partial<Finding> = {}): Finding => ({
  fingerprint: `fp-${event}`,
  rule: "unplanned_event",
  severity,
  event,
  message: `${event} is not in the plan`,
  evidence: { calls: [{ repo: "app", file: "src/a.ts", line: 1, column: 1 }] },
  ...extra,
});

export function reportOf(findings: Finding[], extra: Partial<AuditReport> = {}): AuditReport {
  const count = (s: Finding["severity"]) => findings.filter((f) => f.severity === s).length;
  return {
    generatedAt: "2026-01-02T03:04:05.000Z",
    summary: {
      callSites: 3,
      distinctEvents: 2,
      unresolvedCallSites: 0,
      plannedEvents: 0,
      observedEvents: 0,
      findings: { error: count("error"), warning: count("warning"), info: count("info") },
    },
    findings,
    warnings: [],
    ...extra,
  };
}

export const coverage = (repo: string, extra: Partial<RepoCoverage> = {}): RepoCoverage => ({
  repo,
  filesScanned: 12,
  unsupportedFiles: {},
  parseFailures: 0,
  callSites: 1,
  wrappersDiscovered: 0,
  silentAnalyticsImports: [],
  candidateWrappers: [],
  ...extra,
});

/** Pipeline stages that record their inputs; no extractor, plan importer or DuckDB involved. The baseline step is the real one. */
export function fakeDeps(findings: Finding[] = [], extraction: Extraction = { calls: [] }) {
  const engine = { close: vi.fn(async () => undefined) };
  const deps = {
    extractCalls: vi.fn(async (_config: AuditConfig, _warnings?: string[]): Promise<Extraction> => extraction),
    loadPlan: vi.fn(async (_file: string, _format?: PlanFormat): Promise<PlannedEvent[]> => []),
    loadObserved: vi.fn(async (_engine: DataEngine, _sources: ObservedSource[], _warnings?: string[]): Promise<ObservedEvent[]> => []),
    runAudit: vi.fn((_input: AuditInput) => reportOf(findings)),
    openEngine: vi.fn(async (_dir: string) => engine as unknown as DataEngine),
    toMarkdown: vi.fn((report: AuditReport) => `# Tracking audit\n${report.findings.map((f) => `- ${f.severity} ${f.event}`).join("\n")}`),
    toSarif: vi.fn(() => ({ $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0" as const, runs: [] })),
  } satisfies Omit<CommandDeps, "applyBaseline">;
  return { deps, engine };
}

/** Run the audit command in `cwd`, collecting its output. */
export async function run(argv: string[], deps: Partial<CommandDeps>, cwd: string, io: Partial<CommandIO> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await runAuditCommand(argv, { cwd, stdout: (t) => (stdout += t), stderr: (t) => (stderr += t), ...io }, deps);
  return { code, stdout, stderr };
}
