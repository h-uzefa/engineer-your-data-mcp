import { readFile } from "node:fs/promises";
import path from "node:path";
import { UserError } from "../../engine/workspace.js";
import type { PlannedEvent } from "../types.js";
import { importAmplitude } from "./amplitude.js";
import { importAvo } from "./avo.js";
import { FORMAT_LABELS, PLAN_FORMATS, isPlanFormat, isRecord, parseJson, type PlanFormat, type PlanText } from "./common.js";
import { csvHeaderKeys } from "./csv.js";
import { importMixpanelCsv, importMixpanelSchemas } from "./mixpanel.js";
import { importSegment } from "./segment.js";
import { parseYamlPlan } from "./yaml.js";

export { PLAN_FORMATS, type PlanFormat };

/** Load a tracking plan file. The format is detected from the content when omitted. */
export async function loadPlan(file: string, format?: PlanFormat): Promise<PlannedEvent[]> {
  if (typeof file !== "string" || file.trim() === "") throw new UserError("loadPlan: `file` must be a non-empty path");
  checkFormat(format);
  return parsePlan(await readText(file), { format, file });
}

/**
 * Parse tracking plan text. `file` is used in error messages and, when
 * `format` is omitted, its extension helps detection.
 */
export function parsePlan(text: string, options: { format?: PlanFormat; file?: string } = {}): PlannedEvent[] {
  if (typeof text !== "string") throw new UserError("parsePlan: `text` must be a string");
  checkFormat(options.format);
  const source: PlanText = { file: options.file ?? "<plan>", text: text.replace(/^\uFEFF/, "") };
  const detected = options.format ? { format: options.format } : detect(source);
  const json = () => ("json" in detected ? detected.json : parseJson(source, detected.format));

  switch (detected.format) {
    case "yaml":
      return parseYamlPlan(source);
    case "avo":
      return importAvo(json(), source);
    case "segment-protocols":
      return importSegment(json(), source);
    case "amplitude":
      return importAmplitude(source);
    case "mixpanel-lexicon":
      return looksLikeJson(source.text) ? importMixpanelSchemas(json(), source) : importMixpanelCsv(source);
  }
}

/** Which format a plan is in, judged from its content (and the file extension). */
export function detectPlanFormat(text: string, file = "<plan>"): PlanFormat {
  return detect({ file, text: text.replace(/^\uFEFF/, "") }).format;
}

type Detected = { format: PlanFormat } | { format: PlanFormat; json: unknown };

function detect(source: PlanText): Detected {
  const ext = path.extname(source.file).toLowerCase();
  if (ext === ".yaml" || ext === ".yml") return { format: "yaml" };

  if (looksLikeJson(source.text)) {
    let json: unknown;
    try {
      json = JSON.parse(source.text);
    } catch (err) {
      // `{` can also open a YAML flow mapping; only a .json file must be JSON.
      if (ext === ".json") throw new UserError(`${source.file} is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
    }
    if (json !== undefined) {
      const format = jsonFormat(json);
      if (format) return { format, json };
      throw detectionError(source.file, jsonHint(json));
    }
  }

  const headers = csvHeaderKeys(source.text);
  if (headers.has("entity type") && headers.has("entity name")) return { format: "mixpanel-lexicon" };
  if (headers.has("object type") || headers.has("object name")) return { format: "amplitude" };

  if (ext !== ".csv" && ext !== ".json" && /^events[ \t]*:/m.test(source.text)) return { format: "yaml" };
  throw detectionError(source.file, ext === ".csv" ? `CSV header: ${[...headers].join(", ") || "(none)"}` : undefined);
}

function jsonFormat(json: unknown): PlanFormat | undefined {
  const first = (list: unknown) => (Array.isArray(list) ? list[0] : undefined);
  const isMixpanelEntry = (v: unknown) => isRecord(v) && "entityType" in v;
  const isSegmentRule = (v: unknown) => isRecord(v) && "jsonSchema" in v;

  if (Array.isArray(json)) {
    if (isMixpanelEntry(json[0])) return "mixpanel-lexicon";
    if (isSegmentRule(json[0])) return "segment-protocols";
    return undefined;
  }
  if (!isRecord(json)) return undefined;
  for (const key of ["results", "entries"]) {
    const list = json[key];
    if (Array.isArray(list) && (list.length === 0 || isMixpanelEntry(list[0]))) return "mixpanel-lexicon";
  }
  if (isRecord(json.data) && Array.isArray(json.data.rules)) return "segment-protocols";
  if (Array.isArray(json.rules) && (json.rules.length === 0 || isSegmentRule(json.rules[0]))) return "segment-protocols";
  if (isRecord(json.rules) && Array.isArray(json.rules.events)) return "segment-protocols";
  if (Array.isArray(json.events)) {
    const avoKeys = ["sources", "destinations", "categories", "propertyGroups", "metrics"];
    const firstEvent = first(json.events);
    if (avoKeys.some((k) => k in json) || (isRecord(firstEvent) && "rules" in firstEvent)) return "avo";
    // The canonical plan written as JSON (JSON is YAML).
    return "yaml";
  }
  return undefined;
}

function jsonHint(json: unknown): string | undefined {
  if (isRecord(json) && ("eventSchemas" in json || "schema" in json)) {
    return "This looks like Avo's Snowplow/NDJSON export; export with the default payloadFormat=jsonSchema instead.";
  }
  return undefined;
}

function detectionError(file: string, hint?: string): UserError {
  const width = Math.max(...PLAN_FORMATS.map((f) => f.length));
  const lines = PLAN_FORMATS.map((f) => `  ${f.padEnd(width)}  ${FORMAT_DETAILS[f]}`);
  return new UserError(
    [
      `Could not detect the tracking plan format of ${file}.`,
      ...(hint ? [hint] : []),
      "Supported formats:",
      ...lines,
      "Pass the format explicitly if the file is one of these.",
    ].join("\n"),
  );
}

const FORMAT_DETAILS: Record<PlanFormat, string> = {
  yaml: "plan-as-code YAML with a top-level `events:` list (.yaml/.yml)",
  avo: `${FORMAT_LABELS.avo}, from Avo's export API (.json)`,
  "segment-protocols": `${FORMAT_LABELS["segment-protocols"]} rules from the Public API (.json)`,
  amplitude: `${FORMAT_LABELS.amplitude} export (.csv)`,
  "mixpanel-lexicon": "Mixpanel Lexicon CSV export (.csv) or Lexicon Schemas API response (.json)",
};

function looksLikeJson(text: string): boolean {
  return /^\s*[[{]/.test(text);
}

function checkFormat(format: unknown): asserts format is PlanFormat | undefined {
  if (format !== undefined && !isPlanFormat(format)) {
    throw new UserError(`Unknown tracking plan format ${JSON.stringify(format)}. Supported: ${PLAN_FORMATS.join(", ")}`);
  }
}

async function readText(file: string): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new UserError(`Tracking plan not found: ${file}`);
    if (code === "EISDIR") throw new UserError(`Tracking plan path is a directory: ${file}`);
    if (code === "EACCES" || code === "EPERM") throw new UserError(`Permission denied reading tracking plan: ${file}`);
    throw new Error(`Cannot read tracking plan ${file}`, { cause: err });
  }
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    throw new UserError(`${file} is UTF-16 encoded; save it as UTF-8 and try again.`);
  }
  try {
    // Strips a UTF-8 BOM, which spreadsheet apps add when saving CSV.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new UserError(`${file} is not valid UTF-8; save it as UTF-8 (spreadsheet apps call this "CSV UTF-8") and try again.`);
  }
}
