import { wildcardMatch } from "./names.js";

export type Glob = (text: string) => boolean;

/**
 * Matcher for an event or property name in an `ignore` entry: `*` (or `**`)
 * stands for any run of characters, everything else is literal. The whole
 * name must match, case-sensitively.
 */
export function nameGlob(pattern: string): Glob {
  const parts = pattern.split("*");
  return (name) => wildcardMatch(parts, name);
}

/**
 * Matcher for a `"<repo>/<file>"` path in an `ignore` entry. `*` matches within
 * one path segment, a `**` segment matches any number of whole segments
 * (`web/src/legacy/**`, `**\/generated/**`), and a trailing `/` stands for
 * everything below that folder. Backslashes count as `/`; a leading `./` or
 * `/` is dropped (paths start at the repo name, so `/web/src/**` means
 * `web/src/**`). The whole path must match, case-sensitively.
 *
 * Segments are matched one by one rather than through a regular expression, so
 * a pattern with many wildcards cannot make matching slow.
 */
export function pathGlob(pattern: string): Glob {
  let clean = pattern.replace(/\\/g, "/").replace(/^(?:\.?\/)+/, "");
  if (clean.endsWith("/")) clean += "**";
  // `null` is a `**` segment; consecutive ones mean the same as one.
  const segments = clean.split("/").map((s) => (s === "**" ? null : s.split("*"))).filter((s, i, all) => s !== null || all[i - 1] !== null);
  return (path) => matchSegments(segments, path.split("/"));
}

function matchSegments(pattern: readonly (string[] | null)[], path: readonly string[]): boolean {
  const width = path.length + 1;
  // 0: not computed, 1: matches, 2: does not; indexed by pattern and path position.
  const memo = new Uint8Array((pattern.length + 1) * width);
  const match = (i: number, j: number): boolean => {
    const cached = memo[i * width + j]!;
    if (cached) return cached === 1;
    let result: boolean;
    if (i === pattern.length) result = j === path.length;
    else {
      const segment = pattern[i]!;
      result =
        segment === null
          ? match(i + 1, j) || (j < path.length && match(i, j + 1))
          : j < path.length && wildcardMatch(segment, path[j]!) && match(i + 1, j + 1);
    }
    memo[i * width + j] = result ? 1 : 2;
    return result;
  };
  return match(0, 0);
}
