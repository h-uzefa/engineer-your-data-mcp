import { telemetry } from "./telemetry";

// Deliberately invalid syntax: the extractor must skip and report this file.
export function broken( {
  telemetry.track("Never Seen");
