// SPDX-License-Identifier: AGPL-3.0-only
// Interactive data form for editing ```chart blocks (grid editor + Advanced raw JSON switch).
import { useEffect, useMemo, useState } from "react";
import {
  MAX_CHART_POINTS,
  MAX_CHART_SERIES,
  MAX_STAT_ITEMS,
  parseChartSpec,
  type ChartSpec,
  type ChartType,
  type SeriesChartSpec,
  type StatChartSpec,
  type StatItem,
} from "./chartData.ts";
import { Icon, Toggle } from "./ui.tsx";

const CHART_TYPE_OPTIONS: [ChartType, string][] = [
  ["bar", "Bar"],
  ["line", "Line"],
  ["area", "Area"],
  ["pie", "Pie"],
  ["stat", "Stat tiles"],
];

const DEFAULT_SERIES_SPEC: SeriesChartSpec = {
  type: "bar",
  title: "Weekly revenue",
  x: ["Mon", "Tue", "Wed", "Thu", "Fri"],
  series: [{ name: "Revenue", data: [1240, 1580, 1490, 1920, 2340] }],
  unit: "$",
};

const DEFAULT_STAT_SPEC: StatChartSpec = {
  type: "stat",
  items: [
    { label: "Weekly revenue", value: "$42,850", delta: "+18%", trend: "up" },
    { label: "New customers", value: "248", delta: "+14%", trend: "up" },
  ],
};

function serializeChartSpec(spec: ChartSpec): string {
  if (spec.type === "stat") {
    const out: Record<string, unknown> = { type: "stat" };
    if (spec.title?.trim()) out.title = spec.title.trim();
    out.items = spec.items.map((it) => {
      const row: Record<string, unknown> = { label: it.label || "Metric", value: it.value || "0" };
      if (it.delta?.trim()) row.delta = it.delta.trim();
      if (it.trend) row.trend = it.trend;
      return row;
    });
    return JSON.stringify(out, null, 2);
  }
  const out: Record<string, unknown> = { type: spec.type };
  if (spec.title?.trim()) out.title = spec.title.trim();
  out.x = spec.x;
  out.series = spec.type === "pie" ? [spec.series[0]] : spec.series;
  if (spec.unit?.trim()) out.unit = spec.unit.trim();
  if (spec.stacked && (spec.type === "bar" || spec.type === "area")) out.stacked = true;
  return JSON.stringify(out, null, 2);
}

function toSeriesSpec(prev: ChartSpec | null, nextType: SeriesChartSpec["type"]): SeriesChartSpec {
  if (prev && prev.type !== "stat") {
    const baseSeries = nextType === "pie" ? [prev.series[0]] : prev.series;
    const sanitizedSeries =
      nextType === "pie"
        ? baseSeries.map((s) => ({
            ...s,
            data: s.data.map((v) => (v < 0 ? Math.abs(v) : v)),
          }))
        : baseSeries;
    return {
      ...prev,
      type: nextType,
      series: sanitizedSeries,
      stacked: nextType === "bar" || nextType === "area" ? prev.stacked : undefined,
    };
  }
  if (prev && prev.type === "stat") {
    return {
      type: nextType,
      title: prev.title,
      x: prev.items.map((i) => i.label || "Item"),
      series: [
        {
          name: "Value",
          data: prev.items.map((i) => {
            const n = Number(String(i.value).replace(/[^0-9.-]/g, ""));
            return Number.isFinite(n) && (nextType !== "pie" || n > 0) ? n : 10;
          }),
        },
      ],
    };
  }
  return { ...DEFAULT_SERIES_SPEC, type: nextType };
}

function toStatSpec(prev: ChartSpec | null): StatChartSpec {
  if (prev && prev.type === "stat") return prev;
  if (prev) {
    const s0 = prev.series[0];
    return {
      type: "stat",
      title: prev.title,
      items: prev.x.slice(0, MAX_STAT_ITEMS).map((lbl, idx) => ({
        label: lbl || `Metric ${idx + 1}`,
        value: String(s0?.data[idx] ?? 0),
      })),
    };
  }
  return DEFAULT_STAT_SPEC;
}

export function ChartEditorForm({
  source,
  onChange,
  onClose,
}: {
  source: string;
  onChange: (nextSource: string) => void;
  onClose: () => void;
}) {
  const parsed = useMemo(() => parseChartSpec(source), [source]);
  const [advanced, setAdvanced] = useState(() => !parsed.ok);
  const [rawText, setRawText] = useState(source);

  useEffect(() => {
    setRawText(source);
  }, [source]);

  const spec: ChartSpec | null = parsed.ok ? parsed.spec : null;

  const commitSpec = (next: ChartSpec) => {
    const json = serializeChartSpec(next);
    setRawText(json);
    onChange(json);
  };

  const handleTypeChange = (nextType: ChartType) => {
    if (nextType === "stat") {
      commitSpec(toStatSpec(spec));
    } else {
      commitSpec(toSeriesSpec(spec, nextType));
    }
  };

  const handleRawChange = (val: string) => {
    setRawText(val);
    onChange(val);
  };

  return (
    <div
      className="pg-node-form pg-chart-form"
      contentEditable={false}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="pg-node-form-head">
        <b className="pg-node-form-title">Edit chart data</b>
        <label className="pg-adv-toggle">
          <span>Advanced</span>
          <Toggle
            on={advanced}
            label="Advanced JSON editor"
            onChange={(v) => {
              if (!v && !parsed.ok) {
                commitSpec(DEFAULT_SERIES_SPEC);
              }
              setAdvanced(v);
            }}
          />
        </label>
        <button type="button" className="btn sm primary" onClick={onClose}>
          Done
        </button>
      </div>

      {advanced || !spec ? (
        <div className="pg-chart-json-wrap">
          <textarea
            className="pg-node-code-ta"
            value={rawText}
            onChange={(e) => handleRawChange(e.target.value)}
            rows={10}
            spellCheck={false}
            aria-label="Chart JSON"
          />
          {!parsed.ok && (
            <div className="pg-node-form-err" role="alert">
              {parsed.reason}
            </div>
          )}
        </div>
      ) : (
        <div className="pg-chart-fields">
          <div className="pg-chart-meta-grid">
            <div className="pg-chart-field">
              <label className="label" htmlFor="pg-chart-type">
                Chart type
              </label>
              <select
                id="pg-chart-type"
                className="input sm"
                value={spec.type}
                onChange={(e) => handleTypeChange(e.target.value as ChartType)}
              >
                {CHART_TYPE_OPTIONS.map(([val, label]) => (
                  <option key={val} value={val}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="pg-chart-field grow">
              <label className="label" htmlFor="pg-chart-title">
                Title
              </label>
              <input
                id="pg-chart-title"
                className="input sm"
                value={spec.title ?? ""}
                placeholder="Optional chart title"
                maxLength={160}
                onChange={(e) => commitSpec({ ...spec, title: e.target.value || undefined })}
              />
            </div>
            {spec.type !== "stat" && (
              <div className="pg-chart-field pg-chart-unit">
                <label className="label" htmlFor="pg-chart-unit">
                  Unit
                </label>
                <input
                  id="pg-chart-unit"
                  className="input sm"
                  value={spec.unit ?? ""}
                  placeholder="$, %, ms"
                  maxLength={20}
                  onChange={(e) => commitSpec({ ...spec, unit: e.target.value || undefined })}
                />
              </div>
            )}
          </div>

          {(spec.type === "bar" || spec.type === "area") && spec.series.length > 1 && (
            <label className="pg-chart-stack-row">
              <Toggle on={!!spec.stacked} label="Stacked series" onChange={(v) => commitSpec({ ...spec, stacked: v || undefined })} />
              <span className="small">Stack series</span>
            </label>
          )}

          {spec.type === "stat" ? (
            <StatGrid spec={spec} onChange={commitSpec} />
          ) : (
            <SeriesGrid spec={spec} onChange={commitSpec} />
          )}
        </div>
      )}
    </div>
  );
}

function SeriesGrid({ spec, onChange }: { spec: SeriesChartSpec; onChange: (s: SeriesChartSpec) => void }) {
  const canAddSeries = spec.type !== "pie" && spec.series.length < MAX_CHART_SERIES;
  const canAddRow = spec.x.length < MAX_CHART_POINTS;

  const updateLabel = (rowIdx: number, val: string) => {
    const x = spec.x.map((l, i) => (i === rowIdx ? val : l));
    onChange({ ...spec, x });
  };

  const updateSeriesName = (si: number, val: string) => {
    const series = spec.series.map((s, i) => (i === si ? { ...s, name: val } : s));
    onChange({ ...spec, series });
  };

  const updateCell = (rowIdx: number, si: number, raw: string) => {
    const num = raw.trim() === "" || raw.trim() === "-" ? 0 : Number(raw);
    if (!Number.isFinite(num)) return;
    const safeNum = spec.type === "pie" && num < 0 ? 0 : num;
    const series = spec.series.map((s, i) =>
      i === si ? { ...s, data: s.data.map((v, j) => (j === rowIdx ? safeNum : v)) } : s,
    );
    onChange({ ...spec, series });
  };

  const addRow = () => {
    if (!canAddRow) return;
    onChange({
      ...spec,
      x: [...spec.x, `Item ${spec.x.length + 1}`],
      series: spec.series.map((s) => ({ ...s, data: [...s.data, 0] })),
    });
  };

  const removeRow = (rowIdx: number) => {
    if (spec.x.length <= 1) return;
    onChange({
      ...spec,
      x: spec.x.filter((_, i) => i !== rowIdx),
      series: spec.series.map((s) => ({ ...s, data: s.data.filter((_, j) => j !== rowIdx) })),
    });
  };

  const addSeries = () => {
    if (!canAddSeries) return;
    onChange({
      ...spec,
      series: [...spec.series, { name: `Series ${spec.series.length + 1}`, data: spec.x.map(() => 0) }],
    });
  };

  const removeSeries = (si: number) => {
    if (spec.series.length <= 1) return;
    onChange({ ...spec, series: spec.series.filter((_, i) => i !== si) });
  };

  return (
    <div className="pg-chart-grid-wrap">
      <div className="pg-chart-grid-scroll">
        <table className="pg-chart-grid">
          <thead>
            <tr>
              <th>Label</th>
              {spec.series.map((s, si) => (
                <th key={si}>
                  <div className="pg-chart-th-edit">
                    <input
                      className="input sm pg-chart-cell-input"
                      value={s.name}
                      aria-label={`Series ${si + 1} name`}
                      onChange={(e) => updateSeriesName(si, e.target.value)}
                    />
                    {spec.series.length > 1 && (
                      <button
                        type="button"
                        className="btn icon ghost sm pg-grid-rm"
                        aria-label={`Remove ${s.name}`}
                        title="Remove series"
                        onClick={() => removeSeries(si)}
                      >
                        <Icon n="x" size="sm" />
                      </button>
                    )}
                  </div>
                </th>
              ))}
              <th className="pg-chart-act-col" aria-label="Row actions" />
            </tr>
          </thead>
          <tbody>
            {spec.x.map((lbl, rowIdx) => (
              <tr key={rowIdx}>
                <td>
                  <input
                    className="input sm pg-chart-cell-input"
                    value={lbl}
                    aria-label={`Label row ${rowIdx + 1}`}
                    onChange={(e) => updateLabel(rowIdx, e.target.value)}
                  />
                </td>
                {spec.series.map((s, si) => (
                  <td key={si}>
                    <input
                      type="number"
                      step="any"
                      min={spec.type === "pie" ? 0 : undefined}
                      className="input sm num pg-chart-cell-input"
                      value={String(s.data[rowIdx] ?? 0)}
                      aria-label={`${s.name} for ${lbl || `row ${rowIdx + 1}`}`}
                      onChange={(e) => updateCell(rowIdx, si, e.target.value)}
                    />
                  </td>
                ))}
                <td className="pg-chart-act-col">
                  {spec.x.length > 1 && (
                    <button
                      type="button"
                      className="btn icon ghost sm pg-grid-rm"
                      aria-label={`Remove row ${lbl || rowIdx + 1}`}
                      title="Remove row"
                      onClick={() => removeRow(rowIdx)}
                    >
                      <Icon n="x" size="sm" />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="pg-chart-grid-foot">
        <button type="button" className="btn sm soft" disabled={!canAddRow} onClick={addRow}>
          <Icon n="plus" size="sm" />
          Add row
        </button>
        {spec.type !== "pie" && (
          <button type="button" className="btn sm soft" disabled={!canAddSeries} onClick={addSeries}>
            <Icon n="plus" size="sm" />
            Add series
          </button>
        )}
      </div>
    </div>
  );
}

function StatGrid({ spec, onChange }: { spec: StatChartSpec; onChange: (s: StatChartSpec) => void }) {
  const updateItem = (idx: number, patch: Partial<StatItem>) => {
    const items = spec.items.map((it, i) => (i === idx ? { ...it, ...patch } : it));
    onChange({ ...spec, items });
  };
  const addItem = () => {
    if (spec.items.length >= MAX_STAT_ITEMS) return;
    onChange({ ...spec, items: [...spec.items, { label: "Metric", value: "0" }] });
  };
  const removeItem = (idx: number) => {
    if (spec.items.length <= 1) return;
    onChange({ ...spec, items: spec.items.filter((_, i) => i !== idx) });
  };

  return (
    <div className="pg-chart-grid-wrap">
      <div className="pg-chart-grid-scroll">
        <table className="pg-chart-grid">
          <thead>
            <tr>
              <th>Label</th>
              <th>Value</th>
              <th>Delta</th>
              <th>Trend</th>
              <th className="pg-chart-act-col" aria-label="Row actions" />
            </tr>
          </thead>
          <tbody>
            {spec.items.map((it, idx) => (
              <tr key={idx}>
                <td>
                  <input
                    className="input sm pg-chart-cell-input"
                    value={it.label}
                    aria-label={`Stat ${idx + 1} label`}
                    onChange={(e) => updateItem(idx, { label: e.target.value })}
                  />
                </td>
                <td>
                  <input
                    className="input sm num pg-chart-cell-input"
                    value={it.value}
                    aria-label={`Stat ${idx + 1} value`}
                    onChange={(e) => updateItem(idx, { value: e.target.value })}
                  />
                </td>
                <td>
                  <input
                    className="input sm pg-chart-cell-input"
                    value={it.delta ?? ""}
                    placeholder="+12%"
                    aria-label={`Stat ${idx + 1} delta`}
                    onChange={(e) => updateItem(idx, { delta: e.target.value || undefined })}
                  />
                </td>
                <td>
                  <select
                    className="input sm pg-chart-cell-input"
                    value={it.trend ?? ""}
                    aria-label={`Stat ${idx + 1} trend`}
                    onChange={(e) =>
                      updateItem(idx, { trend: (e.target.value || undefined) as StatItem["trend"] })
                    }
                  >
                    <option value="">None</option>
                    <option value="up">Up</option>
                    <option value="down">Down</option>
                    <option value="flat">Flat</option>
                  </select>
                </td>
                <td className="pg-chart-act-col">
                  {spec.items.length > 1 && (
                    <button
                      type="button"
                      className="btn icon ghost sm pg-grid-rm"
                      aria-label={`Remove stat ${it.label || idx + 1}`}
                      onClick={() => removeItem(idx)}
                    >
                      <Icon n="x" size="sm" />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="pg-chart-grid-foot">
        <button type="button" className="btn sm soft" disabled={spec.items.length >= MAX_STAT_ITEMS} onClick={addItem}>
          <Icon n="plus" size="sm" />
          Add stat
        </button>
      </div>
    </div>
  );
}
