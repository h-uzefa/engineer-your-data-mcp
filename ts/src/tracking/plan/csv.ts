import { planError, type PlanFormat, type PlanText } from "./common.js";

/** Malformed CSV; `line` is where the problem starts. */
export class CsvError extends Error {
  override name = "CsvError";
  constructor(
    readonly line: number,
    message: string,
  ) {
    super(message);
  }
}

export interface CsvRow {
  /** 1-based line where the row starts, for error messages. */
  line: number;
  cells: string[];
}

/**
 * Parse RFC 4180 CSV: quoted fields may hold commas, doubled quotes and line
 * breaks; rows end in CRLF, LF or CR. Vendor exports are usually opened and
 * re-saved in a spreadsheet app, so Windows line endings are the norm, not
 * the exception. A BOM must already be stripped. Blank rows are dropped.
 */
export function parseCsv(text: string): CsvRow[] {
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let cell = "";
  let line = 1;
  let rowLine = 1;
  let quoted = false;
  let quoteLine = 0;

  const endRow = () => {
    cells.push(cell);
    rows.push({ line: rowLine, cells });
    cells = [];
    cell = "";
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else if (ch === "\r" || ch === "\n") {
        // Line breaks inside a cell become \n, so a description reads the same whichever OS saved the file.
        if (ch === "\r" && text[i + 1] === "\n") i++;
        line++;
        cell += "\n";
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell === "") {
      quoted = true;
      quoteLine = line;
    } else if (ch === ",") {
      cells.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRow();
      line++;
      rowLine = line;
    } else {
      cell += ch;
    }
  }
  if (quoted) throw new CsvError(quoteLine, "a quoted field is never closed");
  if (cell !== "" || cells.length > 0) endRow();
  return rows.filter((row) => row.cells.some((c) => c.trim() !== ""));
}

/** A CSV with a header row, addressed by column name (case- and spacing-insensitive). */
export interface CsvTable {
  /** Header names as written in the file. */
  headers: string[];
  rows: CsvRow[];
  has(column: string): boolean;
  /** The cell under `column`, or "" when the column or cell is missing. */
  get(row: CsvRow, column: string): string;
}

export function readCsvTable(text: string): CsvTable {
  const [header, ...rows] = parseCsv(text);
  const headers = header?.cells ?? [];
  const index = new Map<string, number>();
  headers.forEach((h, i) => {
    const key = columnKey(h);
    if (!index.has(key)) index.set(key, i);
  });
  return {
    headers,
    rows,
    has: (column) => index.has(columnKey(column)),
    get: (row, column) => {
      const i = index.get(columnKey(column));
      return i === undefined ? "" : (row.cells[i] ?? "");
    },
  };
}

/** Header names normalised for lookup; vendors' docs and exports differ in capitalisation. */
export function columnKey(header: string): string {
  return header.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Read the header row only, for format detection. */
export function csvHeaderKeys(text: string): Set<string> {
  const end = text.search(/\r|\n/);
  const firstLine = end === -1 ? text : text.slice(0, end);
  try {
    return new Set((parseCsv(firstLine)[0]?.cells ?? []).map(columnKey));
  } catch (err) {
    // An unclosed quote on the first line means it is not a CSV header we recognise.
    if (err instanceof CsvError) return new Set();
    throw err;
  }
}

/** Spreadsheet booleans: TRUE/True/true (also yes and 1). Blank means false. */
export function isTrue(value: string): boolean {
  return /^(true|yes|1)$/i.test(value.trim());
}

/** A comma-separated list cell, e.g. enum values or tags. */
export function splitList(value: string): string[] {
  return value
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

/** Read a vendor CSV export, failing with a plan error on malformed CSV or missing columns. */
export function readPlanCsv(source: PlanText, format: PlanFormat, requiredColumns: readonly string[]): CsvTable {
  let table: CsvTable;
  try {
    table = readCsvTable(source.text);
  } catch (err) {
    if (err instanceof CsvError) throw planError(source.file, format, [{ line: err.line, message: err.message }]);
    throw err;
  }
  const missing = requiredColumns.filter((c) => !table.has(c));
  if (missing.length > 0) {
    const names = missing.map((c) => `"${c}"`).join(", ");
    const found = table.headers.join(", ") || "no header";
    throw planError(source.file, format, [
      { line: 1, message: `missing column${missing.length > 1 ? "s" : ""} ${names} (found: ${found})` },
    ]);
  }
  return table;
}
