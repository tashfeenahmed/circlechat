// SPDX-License-Identifier: AGPL-3.0-only
// Pure validation, formatting and axis tick helpers for ```chart blocks (shared with unit tests).

export const MAX_CHART_JSON_LEN = 100_000;
export const MAX_CHART_SERIES = 12;
export const MAX_CHART_POINTS = 200;
export const MAX_STAT_ITEMS = 24;

/** At most 6 series colours, chosen for contrast in light and dark themes. */
export const CHART_COLOURS = ["#2F57F5", "#178A4C", "#EA6A20", "#7C4DFF", "#D6336C", "#0D8A99"] as const;

export type ChartType = "bar" | "line" | "area" | "pie" | "stat";

export interface ChartSeries {
  name: string;
  data: number[];
}

export interface SeriesChartSpec {
  type: "bar" | "line" | "area" | "pie";
  title?: string;
  x: string[];
  series: ChartSeries[];
  unit?: string;
  stacked?: boolean;
}

export interface StatItem {
  label: string;
  value: string;
  delta?: string;
  trend?: "up" | "down" | "flat";
}

export interface StatChartSpec {
  type: "stat";
  title?: string;
  items: StatItem[];
}

export type ChartSpec = SeriesChartSpec | StatChartSpec;

export type ParseChartResult = { ok: true; spec: ChartSpec } | { ok: false; reason: string };

const SERIES_TYPES = new Set(["bar", "line", "area", "pie"]);
const TRENDS = new Set(["up", "down", "flat"]);
const PREFIX_UNITS = new Set(["$", "€", "£", "¥"]);

export function parseChartSpec(raw: string): ParseChartResult {
  const src = String(raw ?? "").trim();
  if (!src) return { ok: false, reason: "Chart data is empty." };
  if (src.length > MAX_CHART_JSON_LEN) {
    return { ok: false, reason: `Chart data is too large (max ${MAX_CHART_JSON_LEN.toLocaleString()} characters).` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(src);
  } catch (e) {
    return { ok: false, reason: `Invalid JSON: ${(e as Error).message}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "Chart data must be a JSON object." };
  }
  const obj = parsed as Record<string, unknown>;
  const type = obj.type;
  if (typeof type !== "string") return { ok: false, reason: 'Missing "type" (use bar, line, area, pie or stat).' };

  let title: string | undefined;
  if (obj.title !== undefined) {
    if (typeof obj.title !== "string") return { ok: false, reason: '"title" must be text.' };
    const t = obj.title.trim().slice(0, 160);
    if (t) title = t;
  }

  if (type === "stat") {
    if (!Array.isArray(obj.items) || obj.items.length === 0) {
      return { ok: false, reason: 'A stat block needs a non-empty "items" list.' };
    }
    if (obj.items.length > MAX_STAT_ITEMS) {
      return { ok: false, reason: `Too many stat tiles (max ${MAX_STAT_ITEMS}).` };
    }
    const items: StatItem[] = [];
    for (let i = 0; i < obj.items.length; i++) {
      const it = obj.items[i];
      if (!it || typeof it !== "object" || Array.isArray(it)) {
        return { ok: false, reason: `Stat item ${i + 1} must be an object.` };
      }
      const r = it as Record<string, unknown>;
      if (typeof r.label !== "string" || !r.label.trim()) {
        return { ok: false, reason: `Stat item ${i + 1} is missing a label.` };
      }
      let value = "";
      if (typeof r.value === "string") value = r.value.trim();
      else if (typeof r.value === "number" && Number.isFinite(r.value)) value = formatNumber(r.value);
      else return { ok: false, reason: `Stat item ${i + 1} needs a string or number value.` };
      if (!value) return { ok: false, reason: `Stat item ${i + 1} value is empty.` };

      let delta: string | undefined;
      if (r.delta !== undefined) {
        if (typeof r.delta !== "string") return { ok: false, reason: `Stat item ${i + 1} delta must be text.` };
        const d = r.delta.trim().slice(0, 40);
        if (d) delta = d;
      }
      let trend: StatItem["trend"];
      if (r.trend !== undefined) {
        if (typeof r.trend !== "string" || !TRENDS.has(r.trend)) {
          return { ok: false, reason: `Stat item ${i + 1} trend must be up, down or flat.` };
        }
        trend = r.trend as StatItem["trend"];
      }
      items.push({ label: r.label.trim().slice(0, 80), value: value.slice(0, 60), ...(delta ? { delta } : {}), ...(trend ? { trend } : {}) });
    }
    return { ok: true, spec: { type: "stat", ...(title ? { title } : {}), items } };
  }

  if (!SERIES_TYPES.has(type)) {
    return { ok: false, reason: `Unsupported chart type "${type}". Use bar, line, area, pie or stat.` };
  }
  if (!Array.isArray(obj.x) || obj.x.length === 0) {
    return { ok: false, reason: 'Chart needs a non-empty "x" list of labels.' };
  }
  if (obj.x.length > MAX_CHART_POINTS) {
    return { ok: false, reason: `Too many data points (${obj.x.length}, max ${MAX_CHART_POINTS}).` };
  }
  const x: string[] = [];
  for (let i = 0; i < obj.x.length; i++) {
    const lbl = obj.x[i];
    if (typeof lbl !== "string" && (typeof lbl !== "number" || !Number.isFinite(lbl))) {
      return { ok: false, reason: `Label ${i + 1} in "x" must be text or a number.` };
    }
    x.push(String(lbl).trim().slice(0, 80));
  }

  if (!Array.isArray(obj.series) || obj.series.length === 0) {
    return { ok: false, reason: 'Chart needs a non-empty "series" list.' };
  }
  if (obj.series.length > MAX_CHART_SERIES) {
    return { ok: false, reason: `Too many series (${obj.series.length}, max ${MAX_CHART_SERIES}).` };
  }
  const series: ChartSeries[] = [];
  for (let i = 0; i < obj.series.length; i++) {
    const s = obj.series[i];
    if (!s || typeof s !== "object" || Array.isArray(s)) {
      return { ok: false, reason: `Series ${i + 1} must be an object.` };
    }
    const r = s as Record<string, unknown>;
    const name = typeof r.name === "string" && r.name.trim() ? r.name.trim().slice(0, 80) : `Series ${i + 1}`;
    if (!Array.isArray(r.data)) {
      return { ok: false, reason: `Series "${name}" needs a "data" list of numbers.` };
    }
    if (r.data.length > MAX_CHART_POINTS) {
      return { ok: false, reason: `Series "${name}" has too many points (${r.data.length}, max ${MAX_CHART_POINTS}).` };
    }
    if (r.data.length !== x.length) {
      return { ok: false, reason: `Series "${name}" has ${r.data.length} points, expected ${x.length} to match "x".` };
    }
    const data: number[] = [];
    for (let j = 0; j < r.data.length; j++) {
      const v = r.data[j];
      if (typeof v !== "number" || !Number.isFinite(v)) {
        return { ok: false, reason: `Series "${name}" point ${j + 1} must be a finite number.` };
      }
      data.push(v);
    }
    series.push({ name, data });
  }

  if (type === "pie") {
    const vals = series[0].data;
    if (vals.some((v) => v < 0)) {
      return { ok: false, reason: "Pie chart values cannot be negative." };
    }
    const total = vals.reduce((a, b) => a + b, 0);
    if (total <= 0) {
      return { ok: false, reason: "Pie chart values must add up to more than zero." };
    }
  }

  let unit: string | undefined;
  if (obj.unit !== undefined) {
    if (typeof obj.unit !== "string") return { ok: false, reason: '"unit" must be text.' };
    const u = obj.unit.trim().slice(0, 20);
    if (u) unit = u;
  }

  let stacked: boolean | undefined;
  if (obj.stacked !== undefined) {
    if (typeof obj.stacked !== "boolean") return { ok: false, reason: '"stacked" must be true or false.' };
    stacked = obj.stacked;
  }

  return {
    ok: true,
    spec: {
      type: type as SeriesChartSpec["type"],
      ...(title ? { title } : {}),
      x,
      series,
      ...(unit ? { unit } : {}),
      ...(stacked ? { stacked } : {}),
    },
  };
}

export function formatNumber(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${trimZeros((v / 1_000_000_000).toFixed(2))}B`;
  if (abs >= 1_000_000) return `${trimZeros((v / 1_000_000).toFixed(2))}M`;
  if (Number.isInteger(v)) return v.toLocaleString("en-US");
  return Number(v.toFixed(2)).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function formatAxisNumber(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${trimZeros((v / 1_000_000_000).toFixed(1))}B`;
  if (abs >= 1_000_000) return `${trimZeros((v / 1_000_000).toFixed(1))}M`;
  if (abs >= 10_000) return `${trimZeros((v / 1_000).toFixed(1))}k`;
  if (Number.isInteger(v)) return v.toLocaleString("en-US");
  return trimZeros(v.toFixed(2));
}

function trimZeros(s: string): string {
  return s.replace(/\.0+$/, "").replace(/(\.\d*?[1-9])0+$/, "$1");
}

export function formatChartValue(v: number, unit?: string, compact = false): string {
  const num = compact ? formatAxisNumber(Math.abs(v)) : formatNumber(Math.abs(v));
  const sign = v < 0 ? "-" : "";
  if (!unit) return sign + num;
  if (PREFIX_UNITS.has(unit)) return `${sign}${unit}${num}`;
  if (unit === "%") return `${sign}${num}%`;
  return `${sign}${num} ${unit}`;
}

/** Generate clean, readable axis ticks covering [minVal, maxVal]. */
export function niceTicks(minVal: number, maxVal: number, targetCount = 5): number[] {
  let lo = Math.min(minVal, 0);
  let hi = Math.max(maxVal, 0);
  if (lo === hi) {
    hi = lo === 0 ? 10 : lo + Math.abs(lo) * 0.5;
  }
  const range = hi - lo;
  const roughStep = range / Math.max(2, targetCount - 1);
  const mag = 10 ** Math.floor(Math.log10(roughStep));
  const norm = roughStep / mag;
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  const step = niceNorm * mag;
  const start = Math.floor(lo / step) * step;
  const end = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= end + step * 0.001 && ticks.length < 10; v += step) {
    ticks.push(Math.abs(v) < 1e-12 ? 0 : Number(v.toPrecision(12)));
  }
  return ticks;
}

/** Parse a ```callout fenced block: first word may be info, good or warn. */
export function parseCallout(raw: string): { tone: "info" | "good" | "warn"; body: string } {
  const trimmed = String(raw ?? "").trim();
  const m = /^(info|good|warn)(?:\s+([\s\S]*)|$)/i.exec(trimmed);
  if (m) {
    return { tone: m[1].toLowerCase() as "info" | "good" | "warn", body: (m[2] ?? "").trim() };
  }
  return { tone: "info", body: trimmed };
}
