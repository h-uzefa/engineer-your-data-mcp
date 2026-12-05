import { z } from "zod";
import { ident } from "../engine/engine.js";
import { UserError } from "../engine/workspace.js";
import { limitArg, registerTool, saveAsArg, type ToolRegistrar } from "./common.js";

const MAX_RESPONSE_BYTES = 50 * 1024 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const envName = z.string().regex(ENV_NAME, "Must be an environment variable name");

const auth = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("bearer"), token_env: envName }),
    z.object({ type: z.literal("basic"), username_env: envName, password_env: envName }),
    z.object({ type: z.literal("api_key"), key_env: envName, header: z.string().default("X-API-Key") }),
  ])
  .optional()
  .describe(
    "Credentials are read from environment variables configured on the server, never passed as values, so secrets stay out of the conversation.",
  );

export const registerApiTools: ToolRegistrar = (server, engine) => {
  registerTool(
    server,
    "fetch_api_data",
    {
      title: "Fetch data from an HTTP API",
      description:
        "Call an HTTP/JSON API. Use records_path to pick the array of records (e.g. 'data.items') and save_as to load them into a session table for SQL, profiling and charts.",
      inputSchema: z.object({
        url: z.url({ protocol: /^https?$/ }).describe("http(s) URL."),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
        query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("Query-string parameters."),
        headers: z.record(z.string(), z.string()).optional().describe("Non-secret headers. Use `auth` for credentials."),
        body: z.unknown().optional().describe("JSON request body."),
        auth,
        records_path: z.string().optional().describe("Dot path to the records array in the response, e.g. 'data.items'."),
        timeout_ms: z.number().int().min(100).max(120000).default(30000),
        limit: limitArg(20),
        save_as: saveAsArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      const url = new URL(args.url);
      for (const [k, v] of Object.entries(args.query ?? {})) url.searchParams.set(k, String(v));
      const headers = new Headers(args.headers);
      applyAuth(headers, args.auth);
      if (args.body !== undefined) headers.set("Content-Type", "application/json");

      const response = await fetch(url, {
        method: args.method,
        headers,
        body: args.body === undefined ? undefined : JSON.stringify(args.body),
        signal: AbortSignal.timeout(args.timeout_ms),
      }).catch((err: Error) => {
        throw new UserError(`Request to ${url.origin} failed: ${err.name === "TimeoutError" ? `timed out after ${args.timeout_ms} ms` : err.message}`);
      });

      const declaredLength = Number(response.headers.get("content-length") ?? 0);
      if (declaredLength > MAX_RESPONSE_BYTES) throw new UserError(`Response is too large (${declaredLength} bytes).`);
      const text = await response.text();
      if (text.length > MAX_RESPONSE_BYTES) throw new UserError(`Response is too large (${text.length} characters).`);
      if (!response.ok) {
        throw new UserError(`HTTP ${response.status} ${response.statusText}: ${text.slice(0, 500)}`);
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        if (args.save_as) throw new UserError("The response is not JSON, so it can't be saved as a table.");
        return { status: response.status, content_type: response.headers.get("content-type"), text: text.slice(0, 4000), truncated: text.length > 4000 };
      }

      const selected = args.records_path ? pick(json, args.records_path) : json;
      const records = Array.isArray(selected) ? selected : [selected];

      if (args.save_as) {
        if (!records.length) throw new UserError("The response contains no records to save.");
        if (!records.every((r) => r !== null && typeof r === "object" && !Array.isArray(r))) {
          throw new UserError("Records must be JSON objects to be saved as a table. Use records_path to select an array of objects.");
        }
        const staged = await engine.stageRecords(records);
        try {
          await engine.saveAs(args.save_as, `SELECT * FROM ${engine.reader(staged, "json")}`);
        } finally {
          await engine.unstage(staged);
        }
        return { status: response.status, saved_as: args.save_as, ...(await engine.page(`SELECT * FROM ${ident(args.save_as)}`, [], args.limit)) };
      }

      return {
        status: response.status,
        record_count: records.length,
        records: records.slice(0, args.limit),
        truncated: records.length > args.limit,
      };
    },
  );
};

function applyAuth(headers: Headers, config: z.output<typeof auth>): void {
  if (!config) return;
  switch (config.type) {
    case "bearer":
      headers.set("Authorization", `Bearer ${secret(config.token_env)}`);
      break;
    case "basic":
      headers.set("Authorization", `Basic ${Buffer.from(`${secret(config.username_env)}:${secret(config.password_env)}`).toString("base64")}`);
      break;
    case "api_key":
      headers.set(config.header, secret(config.key_env));
      break;
  }
}

function secret(name: string): string {
  const value = process.env[name];
  if (!value) throw new UserError(`Environment variable ${name} is not set on the server.`);
  return value;
}

function pick(value: unknown, dotPath: string): unknown {
  let current = value;
  for (const key of dotPath.split(".")) {
    if (current === null || typeof current !== "object" || !(key in current)) {
      throw new UserError(`records_path '${dotPath}' not found in the response (failed at '${key}').`);
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}
