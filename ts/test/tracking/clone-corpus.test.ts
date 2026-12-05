import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Runs eval/clone-corpus.sh against local repositories instead of GitHub:
 * git's `url.<base>.insteadOf` (set through GIT_CONFIG_* variables) points
 * the golden file's https://github.com/... URL at a bare repo on disk, so the
 * script's own fetch-by-sha, checkout and checks run unchanged, offline.
 */
const EVAL = path.resolve(import.meta.dirname, "../../eval");
const hasGit = spawnSync("git", ["--version"]).status === 0;
const runnable = process.platform !== "win32" && hasGit;

let tmp: string;
let sha: string;
let evalDir: string;
let mirror: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" },
  }).trim();

const golden = (repo: string, commit: string, url = `https://github.com/acme/${repo}`) =>
  JSON.stringify({ repo, url, sha: commit, coverage: "all", wrappers: [], files: [{ file: "src/a.ts", calls: [] }] });

beforeAll(async () => {
  if (!runnable) return;
  tmp = await mkdtemp(path.join(os.tmpdir(), "eyd-clone-"));
  // A copy of the eval folder with its own golden files, as the script reads ./golden next to itself.
  evalDir = path.join(tmp, "eval");
  await mkdir(path.join(evalDir, "golden"), { recursive: true });
  for (const f of ["clone-corpus.sh", "golden.mjs"]) await copyFile(path.join(EVAL, f), path.join(evalDir, f));
  // The "remote": a repo with two commits, so the labelled one is not the branch tip.
  const work = path.join(tmp, "work");
  await mkdir(path.join(work, "src"), { recursive: true });
  git(tmp, "init", "-q", work);
  await writeFile(path.join(work, "src", "a.ts"), "export const a = 1;\n");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "labelled");
  sha = git(work, "rev-parse", "HEAD");
  await writeFile(path.join(work, "src", "a.ts"), "export const a = 2;\n");
  git(work, "commit", "-q", "-am", "later");
  mirror = path.join(tmp, "mirror");
  await mkdir(path.join(mirror, "acme"), { recursive: true });
  git(tmp, "clone", "-q", "--bare", work, path.join(mirror, "acme", "demo"));
  git(path.join(mirror, "acme", "demo"), "config", "uploadpack.allowAnySHA1InWant", "true");
  await writeFile(path.join(evalDir, "golden", "demo.json"), golden("demo", sha));
  await writeFile(path.join(evalDir, "golden", "evil.json"), golden("evil", "--upload-pack=touch-pwned"));
});
afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

function clone(target: string, ...repos: string[]) {
  const result = spawnSync("bash", [path.join(evalDir, "clone-corpus.sh"), target, ...repos], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `url.file://${mirror}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
      GIT_CONFIG_KEY_1: "protocol.file.allow",
      GIT_CONFIG_VALUE_1: "always",
    },
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

describe.runIf(runnable)("eval/clone-corpus.sh", () => {
  it("checks out each repo at its labelled commit, then keeps it on a second run", async () => {
    const target = path.join(tmp, "corpus");
    const first = clone(target, "demo");
    expect(first, first.err).toMatchObject({ code: 0 });
    expect(first.out).toContain(`demo: fetching ${sha} from https://github.com/acme/demo`);
    expect(git(path.join(target, "demo"), "rev-parse", "HEAD")).toBe(sha);
    const second = clone(target, "demo");
    expect(second).toMatchObject({ code: 0, out: `demo: already at ${sha}\n` });
  });

  it("leaves a checkout at another commit alone and fails", async () => {
    const target = path.join(tmp, "moved");
    expect(clone(target, "demo").code).toBe(0);
    git(path.join(target, "demo"), "commit", "-q", "--allow-empty", "-m", "local change");
    const result = clone(target, "demo");
    expect(result.code).toBe(1);
    expect(result.err).toContain(`demo: ${path.join(target, "demo")} exists but is not a checkout of ${sha}`);
  });

  it("refuses invalid golden files and names before reaching git", async () => {
    const target = path.join(tmp, "refused");
    const result = clone(target, "evil", "../escape", "missing");
    expect(result.code).toBe(1);
    expect(result.err).toContain("evil: invalid golden file, skipped");
    expect(result.err).toContain("sha must be a full 40-character commit sha");
    expect(result.err).toContain("../escape: not a plain repo name");
    expect(result.err).toContain("missing: no golden file");
    expect(spawnSync("ls", [path.join(tmp, "touch-pwned")]).status).not.toBe(0);
  });

  it("removes a partial checkout when the commit can't be fetched", async () => {
    await writeFile(path.join(evalDir, "golden", "gone.json"), golden("gone", "0".repeat(40), "https://github.com/acme/demo"));
    const target = path.join(tmp, "gone");
    const result = clone(target, "gone");
    expect(result.code).toBe(1);
    expect(result.err).toContain("gone: could not fetch");
    expect(spawnSync("ls", [path.join(target, "gone")]).status).not.toBe(0);
  });
});
