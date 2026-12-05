import { LineCounter, isMap, isScalar, isSeq, parseDocument } from "yaml";

/**
 * The 1-based line of each observed source's `destination` value in an audit
 * config, for `SarifOptions.anchorLines`: data findings without call sites are
 * annotated there. Read from the parsed YAML document's node ranges, so block
 * (`- destination: posthog`) and flow (`- { destination: posthog }`) entries,
 * quoting and comments all work. The first source of a destination wins.
 *
 * Returns {} for text that is not a YAML (or JSON) mapping with an `observed`
 * list, or that does not parse: the results then sit at line 1.
 */
export function destinationLines(configText: string): Record<string, number> {
  const lineCounter = new LineCounter();
  const doc = parseDocument(configText, { lineCounter });
  if (doc.errors.length || !isMap(doc.contents)) return {};
  const observed = doc.contents.get("observed", true);
  if (!isSeq(observed)) return {};
  const lines = new Map<string, number>();
  for (const source of observed.items) {
    if (!isMap(source)) continue;
    const node = source.get("destination", true);
    if (!isScalar(node) || typeof node.value !== "string" || !node.range || lines.has(node.value)) continue;
    lines.set(node.value, lineCounter.linePos(node.range[0]).line);
  }
  // Own properties even for names like `__proto__`, which an assignment would swallow.
  return Object.fromEntries(lines);
}
