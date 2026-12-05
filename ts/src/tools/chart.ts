import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ident, type Column } from "../engine/engine.js";
import { UserError, pathExists } from "../engine/workspace.js";
import { registerTool, sourceArg, type ToolRegistrar } from "./common.js";

const MAX_INLINE_POINTS = 1000;
const AGGREGATES = { sum: "sum", mean: "avg", count: "count", min: "min", max: "max" } as const;

type ChartType = "bar" | "line" | "area" | "scatter" | "histogram" | "box" | "pie" | "heatmap";
type Aggregation = keyof typeof AGGREGATES | "none";

export const registerChartTools: ToolRegistrar = (server, engine) => {
  registerTool(
    server,
    "create_chart",
    {
      title: "Create a chart",
      description:
        "Build a Vega-Lite chart from a dataset. Aggregation runs in SQL, so charts work on large files. " +
        "Write it to an .html file (opens in any browser) or .json spec with output_path; small charts also return the spec inline. " +
        "bar/line/area/pie aggregate y by x (and color); scatter/histogram/box use a reproducible sample of up to max_points rows; heatmap aggregates `value` (or counts rows) by x and y.",
      inputSchema: z.object({
        source: sourceArg,
        chart_type: z.enum(["bar", "line", "area", "scatter", "histogram", "box", "pie", "heatmap"]),
        x: z.string().describe("Column for the x axis (category for pie/box, the binned column for histogram)."),
        y: z.string().optional().describe("Numeric column for the y axis. Optional for count aggregations and histograms."),
        color: z.string().optional().describe("Column that splits the data into series (bar/line/area/scatter)."),
        value: z.string().optional().describe("Heatmap only: numeric column aggregated into each cell (default: row count)."),
        aggregation: z.enum(["sum", "mean", "count", "min", "max", "none"]).default("sum"),
        title: z.string().optional(),
        output_path: z.string().optional().describe("Workspace-relative .html or .json path to write the chart to."),
        overwrite: z.boolean().default(false),
        max_points: z.number().int().min(10).max(50000).default(5000),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args) =>
      engine.withSource(args.source, async (relation) => {
        const named = [args.x, args.y, args.color, args.value].filter((c): c is string => c !== undefined);
        const columns = await engine.requireColumns(relation, named);
        const typeOf = (name: string) => columns.find((c) => c.name === name)!;

        const { sql, yField, sampled } = buildQuery(args, relation);
        const data = await engine.all(sql);
        const spec = buildSpec(args, data.rows, typeOf, yField);

        const result: Record<string, unknown> = { chart_type: args.chart_type, points: data.rows.length, sampled };
        if (args.output_path) {
          const target = await engine.workspace.resolve(args.output_path, { mustExist: false });
          const ext = path.extname(target).toLowerCase();
          if (ext !== ".html" && ext !== ".json") throw new UserError("output_path must end in .html or .json");
          if (!args.overwrite && (await pathExists(target))) {
            throw new UserError(`File already exists: ${args.output_path}. Pass overwrite=true to replace it.`);
          }
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, ext === ".html" ? html(spec, args.title ?? "Chart") : JSON.stringify(spec, null, 2), "utf8");
          result.output_path = engine.workspace.relative(target);
          result.spec = { ...spec, data: { values: `(${data.rows.length} rows, see output file)` } };
        } else if (data.rows.length <= MAX_INLINE_POINTS) {
          result.spec = spec;
        } else {
          throw new UserError(
            `The chart has ${data.rows.length} data points, too many to return inline (max ${MAX_INLINE_POINTS}). Pass output_path, lower max_points, or aggregate further.`,
          );
        }
        return result;
      }),
  );
};

interface ChartArgs {
  chart_type: ChartType;
  x: string;
  y?: string;
  color?: string;
  value?: string;
  aggregation: Aggregation;
  title?: string;
  max_points: number;
}

function buildQuery(args: ChartArgs, relation: string): { sql: string; yField?: string; sampled: boolean } {
  const x = ident(args.x);
  const color = args.color ? ident(args.color) : undefined;
  const sample = `USING SAMPLE reservoir(${args.max_points} ROWS) REPEATABLE (42)`;

  switch (args.chart_type) {
    case "scatter":
    case "box": {
      if (!args.y) throw new UserError(`${args.chart_type} charts need a y column.`);
      const cols = [x, ident(args.y), color].filter(Boolean).join(", ");
      return { sql: `SELECT ${cols} FROM ${relation} ${sample}`, yField: args.y, sampled: true };
    }
    case "histogram":
      return { sql: `SELECT ${x} FROM ${relation} WHERE ${x} IS NOT NULL ${sample}`, sampled: true };
    case "heatmap": {
      if (!args.y) throw new UserError("heatmap charts need a y column.");
      const measure = aggregateExpr(args.aggregation, args.value);
      const yField = measureName(args.aggregation, args.value);
      return {
        sql: `SELECT ${x}, ${ident(args.y)}, ${measure} AS ${ident(yField)} FROM ${relation} GROUP BY ALL ORDER BY ALL LIMIT ${args.max_points}`,
        yField,
        sampled: false,
      };
    }
    default: {
      if (args.aggregation === "none") {
        if (!args.y) throw new UserError("aggregation 'none' needs a y column.");
        const cols = [x, ident(args.y), color].filter(Boolean).join(", ");
        return { sql: `SELECT ${cols} FROM ${relation} ORDER BY ${x} LIMIT ${args.max_points}`, yField: args.y, sampled: false };
      }
      const yField = measureName(args.aggregation, args.y);
      const groups = [x, color].filter(Boolean).join(", ");
      return {
        sql: `SELECT ${groups}, ${aggregateExpr(args.aggregation, args.y)} AS ${ident(yField)} FROM ${relation} GROUP BY ALL ORDER BY ${x} LIMIT ${args.max_points}`,
        yField,
        sampled: false,
      };
    }
  }
}

function aggregateExpr(aggregation: Aggregation, column?: string): string {
  if (aggregation === "count" || !column) return "count(*)";
  if (aggregation === "none") throw new UserError("Use an aggregation other than 'none' for this chart type.");
  return `${AGGREGATES[aggregation]}(${ident(column)})`;
}

function measureName(aggregation: Aggregation, column?: string): string {
  return aggregation === "count" || !column ? "count" : `${aggregation}_${column}`;
}

function buildSpec(args: ChartArgs, values: Record<string, unknown>[], typeOf: (name: string) => Column, yField?: string) {
  const field = (name: string) => name.replace(/[.[\]]/g, "\\$&");
  const kind = (name: string, categorical: boolean) => {
    const type = typeOf(name).type;
    if (/^(DATE|TIMESTAMP)/.test(type)) return "temporal";
    if (isNumeric(type)) return categorical ? "ordinal" : "quantitative";
    return "nominal";
  };
  const xCategorical = ["bar", "pie", "box", "heatmap"].includes(args.chart_type);
  const xEnc = { field: field(args.x), type: kind(args.x, xCategorical), title: args.x };
  const yEnc = yField ? { field: field(yField), type: "quantitative", title: yField } : undefined;
  const colorEnc = args.color ? { field: field(args.color), type: "nominal", title: args.color } : undefined;

  let mark: string;
  let encoding: Record<string, unknown>;
  switch (args.chart_type) {
    case "pie":
      mark = "arc";
      encoding = { theta: yEnc, color: { ...xEnc, type: "nominal" } };
      break;
    case "histogram":
      mark = "bar";
      encoding = {
        x: { ...xEnc, type: "quantitative", bin: { maxbins: 30 } },
        y: { aggregate: "count", type: "quantitative", title: "count" },
      };
      break;
    case "box":
      mark = "boxplot";
      encoding = { x: xEnc, y: yEnc };
      break;
    case "heatmap":
      mark = "rect";
      encoding = { x: xEnc, y: { field: field(args.y!), type: kind(args.y!, true), title: args.y }, color: yEnc };
      break;
    case "scatter":
      mark = "point";
      encoding = { x: xEnc, y: yEnc, ...(colorEnc ? { color: colorEnc } : {}) };
      break;
    default:
      mark = args.chart_type;
      encoding = { x: xEnc, y: yEnc, ...(colorEnc ? { color: colorEnc } : {}) };
  }

  return {
    $schema: "https://vega.github.io/schema/vega-lite/v6.json",
    ...(args.title ? { title: args.title } : {}),
    width: 640,
    height: 360,
    data: { values },
    mark: { type: mark, tooltip: true },
    encoding,
  };
}

function isNumeric(type: string): boolean {
  return /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|DECIMAL)/.test(type);
}

function html(spec: unknown, title: string): string {
  const escapedTitle = title.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const json = JSON.stringify(spec).replace(/</g, "\\u003c");
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${escapedTitle}</title>
<script src="https://cdn.jsdelivr.net/npm/vega@6"></script>
<script src="https://cdn.jsdelivr.net/npm/vega-lite@6"></script>
<script src="https://cdn.jsdelivr.net/npm/vega-embed@7"></script>
</head>
<body>
<div id="chart"></div>
<script>vegaEmbed("#chart", ${json});</script>
</body>
</html>
`;
}
