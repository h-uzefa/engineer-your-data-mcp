import { z } from "zod";
import { ident, literal, type Column, type DataEngine, type Row } from "../engine/engine.js";
import { registerTool, sourceArg, type ToolRegistrar } from "./common.js";

const MAX_TOP_VALUE_COLUMNS = 30;
const MISSING_MARKERS = ["", "na", "n/a", "null", "none", "nan"];
const TYPE_LIKE_THRESHOLD = 0.95;

const columnRule = z.object({
  column: z.string(),
  type: z.enum(["string", "integer", "number", "boolean", "date", "timestamp"]).optional()
    .describe("Every non-null value must be convertible to this type."),
  required: z.boolean().default(true).describe("The column must exist."),
  nullable: z.boolean().default(true).describe("Set false to forbid NULLs."),
  unique: z.boolean().default(false).describe("Non-null values must be unique."),
  min: z.union([z.number(), z.string()]).optional().describe("Inclusive lower bound (number, or a date/string compared in the column's type)."),
  max: z.union([z.number(), z.string()]).optional().describe("Inclusive upper bound."),
  allowed_values: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1).optional(),
  pattern: z.string().optional().describe("Regular expression each value must match (use ^...$ to anchor)."),
  min_length: z.number().int().min(0).optional(),
  max_length: z.number().int().min(0).optional(),
});

type ColumnRule = z.output<typeof columnRule>;

export const registerQualityTools: ToolRegistrar = (server, engine) => {
  registerTool(
    server,
    "profile_data",
    {
      title: "Profile a dataset",
      description:
        "Statistical profile per column: type, null %, approximate distinct count, min/max, mean, std, quartiles, and the most frequent values for text and low-cardinality columns.",
      inputSchema: z.object({
        source: sourceArg,
        columns: z.array(z.string()).optional().describe("Columns to profile (default: all)."),
        top_values: z.number().int().min(0).max(20).default(5).describe("Most frequent values to list per categorical column."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ source, columns, top_values }) =>
      engine.withSource(source, async (relation) => {
        const all = columns?.length ? await engine.requireColumns(relation, columns) : await engine.columns(relation);
        const selected = columns?.length ? all.filter((c) => columns.includes(c.name)) : all;
        const summary = await engine.all(`SUMMARIZE SELECT ${selected.map((c) => ident(c.name)).join(", ")} FROM ${relation}`);

        const profiles = summary.rows.map((r) => ({
          name: String(r.column_name),
          type: String(r.column_type),
          null_pct: Number(r.null_percentage),
          distinct_approx: Number(r.approx_unique),
          min: r.min,
          max: r.max,
          mean: r.avg ?? undefined,
          std: r.std ?? undefined,
          q25: r.q25 ?? undefined,
          median: r.q50 ?? undefined,
          q75: r.q75 ?? undefined,
        }));

        const categorical = profiles
          .filter((p) => /^(VARCHAR|BOOLEAN|ENUM)/.test(p.type) || p.distinct_approx <= 20)
          .slice(0, MAX_TOP_VALUE_COLUMNS);
        const topValues = top_values > 0 ? await mostFrequent(engine, relation, categorical.map((p) => p.name), top_values) : {};

        return {
          source,
          row_count: Number(summary.rows[0]?.count ?? 0),
          columns: profiles.map((p) => (topValues[p.name] ? { ...p, top_values: topValues[p.name] } : p)),
        };
      }),
  );

  registerTool(
    server,
    "data_quality_report",
    {
      title: "Data quality report",
      description:
        "Score a dataset 0-100 on completeness, uniqueness and validity, and list concrete issues with fixes: missing values, " +
        "missing-value markers stored as text ('N/A', ''), stray whitespace, numbers or dates stored as text, constant columns, duplicate rows and duplicate keys.",
      inputSchema: z.object({
        source: sourceArg,
        key_columns: z.array(z.string()).optional().describe("Columns that should uniquely identify a row (e.g. ['order_id'])."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ source, key_columns }) =>
      engine.withSource(source, (relation) => qualityReport(engine, relation, source, key_columns)),
  );

  registerTool(
    server,
    "validate_schema",
    {
      title: "Validate against a schema",
      description:
        "Check a dataset against an expected schema / data contract: required columns, types, nullability, uniqueness, ranges, allowed values, regex patterns and lengths. " +
        "Returns valid=true/false with violation counts and sample offending values.",
      inputSchema: z.object({
        source: sourceArg,
        columns: z.array(columnRule).min(1).describe("One rule set per expected column."),
        allow_extra_columns: z.boolean().default(true).describe("Set false to fail on columns not listed in `columns`."),
        sample_size: z.number().int().min(0).max(20).default(5),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ source, columns: rules, allow_extra_columns, sample_size }) =>
      engine.withSource(source, async (relation) => {
        const actual = await engine.columns(relation);
        const byName = new Map(actual.map((c) => [c.name, c]));
        const expected = new Set(rules.map((r) => r.column));

        const missing = rules.filter((r) => r.required && !byName.has(r.column)).map((r) => r.column);
        const extra = allow_extra_columns ? [] : actual.filter((c) => !expected.has(c.name)).map((c) => c.name);
        const checks = rules.flatMap((r) => {
          const column = byName.get(r.column);
          return column ? checksFor(r, column) : [];
        });

        const counts = checks.length
          ? (await engine.all(`SELECT count(*) AS total, ${checks.map((c, i) => `${c.countExpr} AS v${i}`).join(", ")} FROM ${relation}`)).rows[0]!
          : (await engine.all(`SELECT count(*) AS total FROM ${relation}`)).rows[0]!;

        const failures = [];
        for (const [i, check] of checks.entries()) {
          const violations = Number(counts[`v${i}`] ?? 0);
          if (violations === 0) continue;
          const sample = sample_size > 0 && check.sampleSql
            ? (await engine.all(`${check.sampleSql(relation)} LIMIT ${sample_size}`)).rows.map((r) => r.value)
            : undefined;
          failures.push({ column: check.column, rule: check.rule, violations, ...(sample ? { sample_values: sample } : {}) });
        }

        return {
          source,
          valid: missing.length === 0 && extra.length === 0 && failures.length === 0,
          row_count: Number(counts.total),
          missing_columns: missing,
          extra_columns: extra,
          checks_run: checks.length,
          failures,
        };
      }),
  );
};

async function mostFrequent(
  engine: DataEngine,
  relation: string,
  columns: string[],
  k: number,
): Promise<Record<string, { value: unknown; count: number }[]>> {
  if (!columns.length) return {};
  // One scan for all columns: unpivot to (column index, value) pairs, then keep the top k per column.
  // Columns are aliased by index so arbitrary column names can't collide with the unpivot outputs.
  const casts = columns.map((name, i) => `CAST(${ident(name)} AS VARCHAR) AS "${i}"`).join(", ");
  const result = await engine.all(`
    SELECT col, value, n FROM (
      SELECT col, value, count(*) AS n
      FROM (UNPIVOT (SELECT ${casts} FROM ${relation}) ON COLUMNS(*) INTO NAME col VALUE value)
      GROUP BY ALL
    )
    QUALIFY row_number() OVER (PARTITION BY col ORDER BY n DESC, value) <= ${k}
    ORDER BY col, n DESC, value`);
  const out: Record<string, { value: unknown; count: number }[]> = {};
  for (const r of result.rows) {
    const name = columns[Number(r.col)]!;
    (out[name] ??= []).push({ value: r.value, count: Number(r.n) });
  }
  return out;
}

interface Issue {
  severity: "high" | "medium" | "low";
  column?: string;
  issue: string;
  fix: string;
}

async function qualityReport(engine: DataEngine, relation: string, source: string, keyColumns?: string[]) {
  const columns = keyColumns?.length ? await engine.requireColumns(relation, keyColumns) : await engine.columns(relation);
  const markers = MISSING_MARKERS.map(literal).join(", ");

  // count(CASE WHEN ...) rather than count(*) FILTER (WHERE ...): with hundreds of
  // columns the FILTER form is ~20x slower in DuckDB.
  const exprs = columns.flatMap((c, i) => {
    const col = ident(c.name);
    const base = [`count(${col}) AS nn${i}`, `approx_count_distinct(${col}) AS d${i}`];
    if (!isText(c)) return base;
    return [
      ...base,
      `count(CASE WHEN lower(trim(${col})) IN (${markers}) THEN 1 END) AS m${i}`,
      `count(CASE WHEN ${col} <> trim(${col}) THEN 1 END) AS w${i}`,
      `count(TRY_CAST(${col} AS DOUBLE)) AS num${i}`,
      `count(TRY_CAST(replace(trim(${col}), ',', '.') AS DOUBLE)) AS numc${i}`,
      `count(coalesce(TRY_CAST(${col} AS TIMESTAMP), TRY_CAST(${col} AS DATE))) AS dt${i}`,
    ];
  });
  const stats = (await engine.all(`SELECT count(*) AS total${exprs.length ? ", " + exprs.join(", ") : ""} FROM ${relation}`)).rows[0]!;
  const total = Number(stats.total);
  const distinctRows = Number((await engine.all(`SELECT count(*) AS n FROM (SELECT DISTINCT * FROM ${relation})`)).rows[0]!.n);
  const duplicateRows = total - distinctRows;

  const issues: Issue[] = [];
  let missingCells = 0;
  let invalidColumns = 0;

  const columnReports = columns.map((c, i) => {
    const nonNull = Number(stats[`nn${i}`]);
    const nulls = total - nonNull;
    const markersFound = Number(stats[`m${i}`] ?? 0);
    const whitespace = Number(stats[`w${i}`] ?? 0);
    const distinct = Number(stats[`d${i}`]);
    missingCells += nulls + markersFound;
    const nullPct = total ? round((nulls / total) * 100) : 0;
    let invalid = false;

    if (total > 0 && nonNull === 0) {
      issues.push({ severity: "high", column: c.name, issue: "Column is entirely null.", fix: "Drop the column or fix the upstream extract." });
    } else if (nulls > 0) {
      issues.push({
        severity: nullPct >= 50 ? "medium" : "low",
        column: c.name,
        issue: `${nulls} null values (${nullPct}%).`,
        fix: "Decide whether to fill (COALESCE), drop rows, or treat as unknown.",
      });
    }
    if (markersFound > 0) {
      invalid = true;
      issues.push({
        severity: "medium",
        column: c.name,
        issue: `${markersFound} values are text markers for missing data ('', 'N/A', 'null', ...) rather than NULL.`,
        fix: `Convert them: NULLIF(lower(trim(${ident(c.name)})), 'n/a') or a CASE expression.`,
      });
    }
    if (whitespace > 0) {
      invalid = true;
      issues.push({ severity: "low", column: c.name, issue: `${whitespace} values have leading/trailing whitespace.`, fix: `trim(${ident(c.name)})` });
    }
    const present = nonNull - markersFound;
    if (isText(c) && present > 0) {
      if (Number(stats[`num${i}`]) / present >= TYPE_LIKE_THRESHOLD) {
        invalid = true;
        issues.push({ severity: "medium", column: c.name, issue: "Numbers stored as text.", fix: `TRY_CAST(${ident(c.name)} AS DOUBLE)` });
      } else if (Number(stats[`numc${i}`]) / present >= TYPE_LIKE_THRESHOLD) {
        invalid = true;
        issues.push({
          severity: "medium",
          column: c.name,
          issue: "Numbers stored as text with commas (decimal commas like 1,5 or thousands separators like 1,000).",
          fix: "For decimal commas re-read with read_csv(..., decimal_separator=','); for thousands separators use TRY_CAST(replace(col, ',', '') AS DOUBLE).",
        });
      } else if (Number(stats[`dt${i}`]) / present >= TYPE_LIKE_THRESHOLD) {
        invalid = true;
        issues.push({ severity: "medium", column: c.name, issue: "Dates/timestamps stored as text.", fix: `TRY_CAST(${ident(c.name)} AS TIMESTAMP)` });
      }
    }
    if (total > 1 && distinct === 1 && nonNull === total) {
      issues.push({ severity: "low", column: c.name, issue: "Constant column (one distinct value).", fix: "Drop it unless it is needed downstream." });
    }
    if (invalid) invalidColumns++;
    return { name: c.name, type: c.type, null_count: nulls, null_pct: nullPct, missing_markers: markersFound, whitespace, distinct_approx: distinct };
  });

  if (total === 0) issues.push({ severity: "high", issue: "Dataset is empty.", fix: "Check the source file or filter." });
  if (duplicateRows > 0) {
    issues.push({
      severity: duplicateRows / total >= 0.05 ? "high" : "medium",
      issue: `${duplicateRows} exact duplicate rows (${round((duplicateRows / total) * 100)}%).`,
      fix: "SELECT DISTINCT * or dedupe on a key with QUALIFY row_number() OVER (PARTITION BY key) = 1.",
    });
  }

  let keyDuplicates: { groups: number; rows: number; sample: Row[] } | undefined;
  if (keyColumns?.length) {
    const keys = keyColumns.map(ident).join(", ");
    const groups = `SELECT ${keys}, count(*) AS occurrences FROM ${relation} GROUP BY ALL HAVING count(*) > 1`;
    const agg = (await engine.all(`SELECT count(*) AS g, coalesce(sum(occurrences), 0) AS r FROM (${groups})`)).rows[0]!;
    const sample = (await engine.all(`${groups} ORDER BY occurrences DESC LIMIT 5`)).rows;
    keyDuplicates = { groups: Number(agg.g), rows: Number(agg.r), sample };
    if (keyDuplicates.groups > 0) {
      issues.push({
        severity: "high",
        issue: `${keyDuplicates.groups} key values in (${keyColumns.join(", ")}) appear more than once (${keyDuplicates.rows} rows).`,
        fix: "Investigate the sample; dedupe with QUALIFY row_number() OVER (PARTITION BY key ORDER BY <recency>) = 1.",
      });
    }
  }

  const cells = total * columns.length;
  const completeness = cells ? 1 - missingCells / cells : 1;
  const keyDupRatio = keyDuplicates && total ? keyDuplicates.rows / total : 0;
  const uniqueness = total ? 1 - Math.max(duplicateRows / total, keyDupRatio) : 1;
  const validity = columns.length ? 1 - invalidColumns / columns.length : 1;
  const score = total === 0 ? 0 : Math.round(100 * (0.4 * completeness + 0.35 * uniqueness + 0.25 * validity));
  const severityOrder = { high: 0, medium: 1, low: 2 };
  issues.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);

  return {
    source,
    score,
    score_breakdown: {
      completeness: round(completeness * 100),
      uniqueness: round(uniqueness * 100),
      validity: round(validity * 100),
      weights: "40% completeness, 35% uniqueness, 25% validity",
    },
    row_count: total,
    duplicate_rows: duplicateRows,
    ...(keyDuplicates ? { key_duplicates: keyDuplicates } : {}),
    issues,
    columns: columnReports,
  };
}

interface Check {
  column: string;
  rule: string;
  countExpr: string;
  sampleSql?: (relation: string) => string;
}

function checksFor(rule: ColumnRule, column: Column): Check[] {
  const col = ident(column.name);
  const checks: Check[] = [];
  const predicate = (name: string, where: string, sample = true) =>
    checks.push({
      column: column.name,
      rule: name,
      countExpr: `count(CASE WHEN ${where} THEN 1 END)`,
      sampleSql: sample ? (rel) => `SELECT DISTINCT ${col} AS value FROM ${rel} WHERE ${where}` : undefined,
    });
  const bound = (value: number | string) =>
    typeof value === "number" ? { lhs: `TRY_CAST(${col} AS DOUBLE)`, rhs: String(value) } : { lhs: col, rhs: `TRY_CAST(${literal(value)} AS ${column.type})` };

  if (!rule.nullable) predicate("not_null", `${col} IS NULL`, false);
  if (rule.type) predicate(`type:${rule.type}`, `${col} IS NOT NULL AND (${typeViolation(col, rule.type)})`);
  if (rule.min !== undefined) {
    const { lhs, rhs } = bound(rule.min);
    predicate(`min:${rule.min}`, `${lhs} < ${rhs}`);
  }
  if (rule.max !== undefined) {
    const { lhs, rhs } = bound(rule.max);
    predicate(`max:${rule.max}`, `${lhs} > ${rhs}`);
  }
  if (rule.allowed_values) {
    const values = rule.allowed_values.map((v) => `TRY_CAST(${literal(String(v))} AS ${column.type})`).join(", ");
    predicate("allowed_values", `${col} IS NOT NULL AND NOT list_contains(list_filter([${values}], lambda x: x IS NOT NULL), ${col})`);
  }
  if (rule.pattern !== undefined) {
    predicate("pattern", `${col} IS NOT NULL AND NOT regexp_matches(CAST(${col} AS VARCHAR), ${literal(rule.pattern)})`);
  }
  if (rule.min_length !== undefined) predicate(`min_length:${rule.min_length}`, `length(CAST(${col} AS VARCHAR)) < ${rule.min_length}`);
  if (rule.max_length !== undefined) predicate(`max_length:${rule.max_length}`, `length(CAST(${col} AS VARCHAR)) > ${rule.max_length}`);
  if (rule.unique) {
    checks.push({
      column: column.name,
      rule: "unique",
      countExpr: `count(${col}) - count(DISTINCT ${col})`,
      sampleSql: (rel) => `SELECT ${col} AS value FROM ${rel} WHERE ${col} IS NOT NULL GROUP BY ${col} HAVING count(*) > 1`,
    });
  }
  return checks;
}

function typeViolation(col: string, type: NonNullable<ColumnRule["type"]>): string {
  switch (type) {
    case "string":
      return "false";
    case "integer":
      return `TRY_CAST(${col} AS BIGINT) IS NULL OR TRY_CAST(${col} AS DOUBLE) <> TRY_CAST(${col} AS BIGINT)`;
    case "number":
      return `TRY_CAST(${col} AS DOUBLE) IS NULL`;
    case "boolean":
      return `TRY_CAST(${col} AS BOOLEAN) IS NULL`;
    case "date":
      return `TRY_CAST(${col} AS DATE) IS NULL`;
    case "timestamp":
      return `TRY_CAST(${col} AS TIMESTAMP) IS NULL`;
  }
}

function isText(column: Column): boolean {
  return column.type === "VARCHAR";
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
