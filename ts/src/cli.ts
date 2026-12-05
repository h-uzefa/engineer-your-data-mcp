#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import os from "node:os";
import path from "node:path";
import { DataEngine } from "./engine/engine.js";
import { UserError, Workspace } from "./engine/workspace.js";
import { log } from "./log.js";
import { VERSION, createServer } from "./server.js";
import { runAuditCommand } from "./tracking/index.js";

const HELP = `engineer-your-data ${VERSION}
MCP server (stdio) giving AI assistants a sandboxed DuckDB engine over a data workspace.

Usage: engineer-your-data [--workspace <dir>] [--query-timeout <seconds>] [--memory-limit <size>]
       engineer-your-data audit [--config <file>] [--format markdown|json|sarif] [--out <file>] [--fail-on error|warning|never] [--baseline <report.json>]
       engineer-your-data audit calls [--config <file>] [--format json|csv] [--out <file>]
       engineer-your-data audit init [--config <file>]

  --workspace <dir>          Directory the server may read and write (default: $WORKSPACE_PATH, else the current directory)
  --query-timeout <seconds>  Cancel any single query that runs longer than this (default: 120)
  --memory-limit <size>      Memory DuckDB may use before spilling to disk, e.g. 4GB (default: half of system memory)
  --version                  Print the version
  --help                     Show this help

  audit                      Check product analytics tracking in code against the tracking plan and exported
                             events, for local use or CI. See: engineer-your-data audit --help
`;

async function main(argv: string[]): Promise<void> {
  if (argv[0] === "audit") {
    // exitCode rather than exit() so piped stdout is flushed first.
    process.exitCode = await runAuditCommand(argv.slice(1), {
      cwd: process.cwd(),
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
      stderrIsTTY: process.stderr.isTTY === true,
    });
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  if (argv.includes("--version")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const timeout = flagValue(argv, "--query-timeout");
  const queryTimeoutMs = timeout === undefined ? undefined : Number(timeout) * 1000;
  if (queryTimeoutMs !== undefined && !(queryTimeoutMs > 0)) throw new UserError("--query-timeout must be a positive number of seconds");

  const workspace = await Workspace.open(expandHome(flagValue(argv, "--workspace") ?? process.env.WORKSPACE_PATH ?? process.cwd()));
  // Relative paths in SQL (e.g. SELECT * FROM 'sales.csv') resolve against the workspace.
  process.chdir(workspace.root);
  const engine = await DataEngine.create(workspace, { queryTimeoutMs, memoryLimit: flagValue(argv, "--memory-limit") });
  const handle = serveStdio(() => createServer(engine));
  log.info(`v${VERSION} serving workspace ${workspace.root}`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await handle.close();
      await engine.close();
    } catch (err) {
      log.error("shutdown failed", err);
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("end", shutdown);
}

function flagValue(argv: string[], flag: string): string | undefined {
  const i = argv.findIndex((a) => a === flag || a.startsWith(`${flag}=`));
  if (i === -1) return undefined;
  const value = argv[i]!.startsWith(`${flag}=`) ? argv[i]!.slice(flag.length + 1) : argv[i + 1];
  if (!value || value.startsWith("--")) throw new UserError(`${flag} needs a value`);
  return value;
}

function expandHome(dir: string): string {
  return dir === "~" || dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(1)) : dir;
}

main(process.argv.slice(2)).catch((err) => {
  log.error(err instanceof UserError ? err.message : "failed to start", err instanceof UserError ? undefined : err);
  process.exit(1);
});
