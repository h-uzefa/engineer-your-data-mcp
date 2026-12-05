#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import os from "node:os";
import path from "node:path";
import { DataEngine } from "./engine/engine.js";
import { UserError, Workspace } from "./engine/workspace.js";
import { log } from "./log.js";
import { VERSION, createServer } from "./server.js";
import { didYouMean } from "./tracking/config.js";
import { runAuditCommand } from "./tracking/index.js";

const USAGE = `Usage: engineer-your-data [--workspace <dir>] [--query-timeout <seconds>] [--memory-limit <size>]
       engineer-your-data audit [--config <file>] [--format markdown|json|sarif] [--out <file>] [--fail-on error|warning|never] [--baseline <report.json>]
       engineer-your-data audit calls [--config <file>] [--format json|csv] [--out <file>]
       engineer-your-data audit init [--config <file>]
`;

const HELP = `engineer-your-data ${VERSION}
MCP server (stdio) giving AI assistants a sandboxed DuckDB engine over a data workspace.

${USAGE}
  --workspace <dir>          Directory the server may read and write (default: $WORKSPACE_PATH, else the current directory)
  --query-timeout <seconds>  Cancel any single query that runs longer than this (default: 120)
  --memory-limit <size>      Memory DuckDB may use before spilling to disk, e.g. 4GB (default: half of system memory)
  --version                  Print the version
  --help                     Show this help

  audit                      Check product analytics tracking in code against the tracking plan and exported
                             events, for local use or CI. See: engineer-your-data audit --help
`;

/** Options of the server; each takes a value. */
const SERVER_OPTIONS = ["--workspace", "--query-timeout", "--memory-limit"] as const;
const SERVER_FLAGS = ["--help", "-h", "--version"];
/** What only `audit` takes, so a missing `audit` can be pointed out. */
const AUDIT_OPTIONS = ["--config", "--format", "--out", "--fail-on", "--baseline", "--sarif-root"];
const AUDIT_SUBCOMMANDS = ["calls", "init"];

type ServerOption = (typeof SERVER_OPTIONS)[number];

type ServerArgs = { command: "help" } | { command: "version" } | { command: "serve"; options: Partial<Record<ServerOption, string>> };

/** Bad usage: exit code 2, with the usage and, when the intent is clear, the command line meant. */
class UsageError extends Error {
  constructor(
    message: string,
    /** The arguments the user probably meant, shown as a command to run. */
    readonly meant?: string[],
  ) {
    super(message);
  }
}

/**
 * Parse the server's arguments (anything but `audit ...`). Every argument must be one of the server's options:
 * an unknown one would otherwise start the server with it ignored, e.g. `engineer-your-data audt` or
 * `engineer-your-data --config x` waiting on stdin instead of auditing.
 */
function parseServerArgs(argv: string[]): ServerArgs {
  const options: Partial<Record<ServerOption, string>> = {};
  let command: "help" | "version" | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (isServerOption(flag)) {
      const value = inline ?? argv[i + 1];
      if (inline === undefined) i++;
      if (!value || value.startsWith("--")) throw new UsageError(`${flag} needs a value`);
      options[flag] = value;
      continue;
    }
    if (SERVER_FLAGS.includes(arg)) {
      command ??= arg === "--version" ? "version" : "help";
      continue;
    }
    throw unknownArgument(argv, i);
  }
  if (command) return { command };
  return { command: "serve", options };
}

function isServerOption(flag: string): flag is ServerOption {
  return (SERVER_OPTIONS as readonly string[]).includes(flag);
}

/** Say what is wrong with `argv[i]`, and which command was probably meant. */
function unknownArgument(argv: string[], i: number): UsageError {
  const arg = argv[i]!;
  const rest = (replacement: string[]) => [...argv.slice(0, i), ...replacement, ...argv.slice(i + 1)];
  const flagOf = (a: string) => a.split("=")[0]!;

  // One argument holding a whole command line, e.g. a quoted "audit --help" or a script's "$ARGS".
  const words = arg.trim().split(/\s+/);
  if (words.length > 1) {
    const split = rest(words);
    let meant: string[] | undefined;
    if (split[0] === "audit") meant = split;
    else {
      try {
        parseServerArgs(split);
        meant = split;
      } catch (err) {
        if (!(err instanceof UsageError)) throw err;
        meant = err.meant;
      }
    }
    if (meant) return new UsageError(`'${arg}' is one argument; its words must be separate arguments`, meant);
  }
  if (!arg.startsWith("-")) {
    if (arg === "audit") return new UsageError("audit must be the first argument", auditCommand(argv));
    if (AUDIT_SUBCOMMANDS.includes(arg)) return new UsageError(`unknown command '${arg}'`, auditCommand(argv));
    if (didYouMean(arg, ["audit"])) return new UsageError(`unknown command '${arg}'`, auditCommand(rest([])));
    // `help` or `version` for the flags.
    const flag = didYouMean(arg, ["help", "version"]);
    if (flag) return new UsageError(`unknown command '${arg}'`, rest([`--${flag}`]));
    return new UsageError(`unexpected argument '${arg}'`);
  }
  const flag = flagOf(arg);
  if (AUDIT_OPTIONS.includes(flag)) return new UsageError(`${flag} is an option of the audit command`, auditCommand(argv));
  // `--audit` for the command.
  if (didYouMean(flag.replace(/^-+/, ""), ["audit"])) return new UsageError(`unknown option ${flag}`, auditCommand(rest([])));
  // Not `-h`: a one-letter name is one edit away from any other.
  const options = [...SERVER_OPTIONS, "--help", "--version", ...AUDIT_OPTIONS];
  const known = didYouMean(flag.replace(/^-+/, ""), options.map((f) => f.slice(2)));
  if (known) {
    const fixed = `--${known}`;
    const replaced = rest([`${fixed}${arg.slice(flag.length)}`]);
    return new UsageError(`unknown option ${flag}`, AUDIT_OPTIONS.includes(fixed) ? auditCommand(replaced) : replaced);
  }
  return new UsageError(`unknown option ${flag}`);
}

/** `args` as an audit command: `audit` first, without the server's options, which the audit doesn't take. */
function auditCommand(args: string[]): string[] {
  const out = ["audit"];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "audit" || arg === "--version") continue;
    if (isServerOption(arg)) i++;
    else if (!isServerOption(arg.split("=")[0]!)) out.push(arg);
  }
  return out;
}

/** An argument as a POSIX shell reads it back. */
function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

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
  let args: ServerArgs;
  try {
    args = parseServerArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    const meant = err.meant ? `Did you mean: engineer-your-data ${err.meant.map(shellQuote).join(" ")}?\n` : "";
    process.stderr.write(`engineer-your-data: ${err.message}.\n${meant}${USAGE}Run \`engineer-your-data --help\` for details.\n`);
    process.exitCode = 2;
    return;
  }
  if (args.command === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (args.command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const { options } = args;
  const timeout = options["--query-timeout"];
  const queryTimeoutMs = timeout === undefined ? undefined : Number(timeout) * 1000;
  if (queryTimeoutMs !== undefined && !(queryTimeoutMs > 0)) {
    process.stderr.write(`engineer-your-data: --query-timeout must be a positive number of seconds (got '${timeout}').\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  const workspace = await Workspace.open(expandHome(options["--workspace"] ?? process.env.WORKSPACE_PATH ?? process.cwd()));
  // Relative paths in SQL (e.g. SELECT * FROM 'sales.csv') resolve against the workspace.
  process.chdir(workspace.root);
  const engine = await DataEngine.create(workspace, { queryTimeoutMs, memoryLimit: options["--memory-limit"] });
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

function expandHome(dir: string): string {
  return dir === "~" || dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(1)) : dir;
}

main(process.argv.slice(2)).catch((err) => {
  log.error(err instanceof UserError ? err.message : "failed to start", err instanceof UserError ? undefined : err);
  process.exit(1);
});
