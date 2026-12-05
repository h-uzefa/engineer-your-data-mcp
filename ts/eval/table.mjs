// @ts-check
/** Plain-text tables for the evaluation scripts' console output. */

/** @param {number | null} value A ratio, or null when its denominator was zero. */
export const percent = (value) => (value === null ? "-" : `${(value * 100).toFixed(1)}%`);

/**
 * Align `rows` under `titles`. The first `left` columns are left-aligned and
 * the rest (numbers) right-aligned; a `null` row draws a separator.
 * @param {string[]} titles
 * @param {(string[] | null)[]} rows
 * @param {{ left?: number }} [options]
 * @returns {string}
 */
export function formatTable(titles, rows, { left = 1 } = {}) {
  const cells = [titles, ...rows.filter((row) => row !== null)];
  const widths = titles.map((_, i) => Math.max(...cells.map((line) => (line[i] ?? "").length)));
  const format = (/** @type {string[]} */ line) =>
    widths
      .map((width, i) => {
        const cell = line[i] ?? "";
        return i < left ? cell.padEnd(width) : cell.padStart(width);
      })
      .join("  ")
      .trimEnd();
  const rule = widths.map((w) => "-".repeat(w)).join("  ");
  return [format(titles), rule, ...rows.map((row) => (row === null ? rule : format(row)))].join("\n");
}
