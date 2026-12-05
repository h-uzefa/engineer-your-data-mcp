import type { AuditConfig, TrackingCall } from "../types.js";

/**
 * Find every tracking call in the configured repos: direct SDK calls,
 * calls through discovered or configured wrappers, with event names
 * resolved through constants where possible.
 *
 * Reads files as text only; never executes or imports repo code.
 */
export async function extractCalls(config: AuditConfig): Promise<TrackingCall[]> {
  void config;
  throw new Error("extractCalls: not implemented");
}
