import type { AuditConfig } from "./types.js";

/** Read a YAML audit config; relative paths are resolved against the config file's directory. */
export async function loadConfig(file: string): Promise<AuditConfig> {
  void file;
  throw new Error("loadConfig: not implemented");
}
