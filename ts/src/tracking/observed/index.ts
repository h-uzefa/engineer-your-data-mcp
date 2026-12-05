import type { DataEngine } from "../../engine/engine.js";
import type { ObservedEvent, ObservedSource } from "../types.js";

/** Aggregate raw exported events into per-event, per-destination summaries using the DuckDB engine. */
export async function loadObserved(engine: DataEngine, sources: ObservedSource[]): Promise<ObservedEvent[]> {
  void engine;
  void sources;
  throw new Error("loadObserved: not implemented");
}
