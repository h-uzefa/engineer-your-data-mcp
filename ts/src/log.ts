/**
 * Logging goes to stderr: stdout carries the MCP stdio protocol.
 */
export const log = {
  info(message: string): void {
    process.stderr.write(`[engineer-your-data] ${message}\n`);
  },
  error(message: string, err?: unknown): void {
    const detail = err instanceof Error ? (err.stack ?? err.message) : err === undefined ? "" : String(err);
    process.stderr.write(`[engineer-your-data] ERROR ${message}${detail ? `: ${detail}` : ""}\n`);
  },
};
