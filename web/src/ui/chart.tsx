// SPDX-License-Identifier: AGPL-3.0-only
// Dependency-free responsive SVG chart renderer for ```chart fenced blocks.
import { memo, useMemo, useState } from "react";
import {
  CHART_COLOURS,
  formatChartValue,
  niceTicks,
  parseChartSpec,
  type SeriesChartSpec,
  type StatChartSpec,
} from "./chartData.ts";

export { parseChartSpec, parseCallout } from "./chartData.ts";

const colourAt = (i: number) => CHART_COLOURS[i % CHART_COLOURS.length];

function shortLabel(s: string, max = 14): string {
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
}

export const ChartBlock = memo(function ChartBlock({ source }: { source: string }) {
  const parsed = useMemo(() => parseChartSpec(source), [source]);

  if (!parsed.ok) {
    return (
      <div className="chart-error" role="alert">
        <div className="chart-error-title">This chart could not be drawn</div>
        <div className="chart-error-reason">{parsed.reason}</div>
      </div>
    );
  }

  const spec = parsed.spec;
  if (spec.type === "stat") return <StatTiles spec={spec} />;
  if (spec.type === "pie") return <PieChart spec={spec} />;
  return <CartesianChart spec={spec} />;
});

// ---------------------------------------------------------------- stat tiles
function StatTiles({ spec }: { spec: StatChartSpec }) {
  return (
    <div className="chart-card chart-stat-card">
      {spec.title && <div className="chart-title">{spec.title}</div>}
      <div className="stat-grid">
        {spec.items.map((it, idx) => (
          <div key={idx} className="stat-tile">
            <div className="stat-label">{it.label}</div>
            <div className="stat-value num">{it.value}</div>
            {it.delta && (
              <div className={"stat-delta" + (it.trend ? ` trend-${it.trend}` : "")}>
                {it.trend === "up" && <span aria-hidden="true">↑</span>}
                {it.trend === "down" && <span aria-hidden="true">↓</span>}
                {it.trend === "flat" && <span aria-hidden="true">→</span>}
                <span>{it.delta}</span>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- cartesian charts (bar, line, area)
function CartesianChart({ spec }: { spec: SeriesChartSpec }) {
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const { x, series, unit, stacked, type } = spec;
  const n = x.length;
  const sCount = series.length;

  const W = 640;
  const H = 268;
  const padL = 62;
  const padR = 20;
  const padT = 18;
  const padB = 38;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  // Compute value bounds
  const { minVal, maxVal } = useMemo(() => {
    let min = 0;
    let max = 0;
    if (stacked && (type === "bar" || type === "area")) {
      for (let i = 0; i < n; i++) {
        let pos = 0;
        let neg = 0;
        for (const s of series) {
          const v = s.data[i];
          if (v >= 0) pos += v;
          else neg += v;
        }
        if (pos > max) max = pos;
        if (neg < min) min = neg;
      }
    } else {
      for (const s of series) {
        for (const v of s.data) {
          if (v > max) max = v;
          if (v < min) min = v;
        }
      }
    }
    return { minVal: min, maxVal: max };
  }, [n, series, stacked, type]);

  const ticks = useMemo(() => niceTicks(minVal, maxVal, 5), [minVal, maxVal]);
  const yMin = ticks[0];
  const yMax = ticks[ticks.length - 1];
  const ySpan = yMax - yMin || 1;
  const yPos = (v: number) => padT + plotH - ((v - yMin) / ySpan) * plotH;
  const zeroY = yPos(0);

  const slotW = plotW / Math.max(1, n);
  const xCenter = (i: number) => (type === "bar" ? padL + i * slotW + slotW / 2 : n === 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW);

  // Choose readable x-axis label stride so labels never overlap
  const maxLabels = Math.max(2, Math.floor(plotW / 68));
  const labelStride = Math.max(1, Math.ceil(n / maxLabels));
  const showPointDots = n <= 36;

  // Build stacked cumulative values for stacked area
  const areaStacks = useMemo(() => {
    if (type !== "area" || !stacked) return null;
    const bottoms: number[][] = [];
    const tops: number[][] = [];
    const running = new Array<number>(n).fill(0);
    for (let si = 0; si < sCount; si++) {
      const b: number[] = [];
      const t: number[] = [];
      for (let i = 0; i < n; i++) {
        b.push(running[i]);
        running[i] += Math.max(0, series[si].data[i]);
        t.push(running[i]);
      }
      bottoms.push(b);
      tops.push(t);
    }
    return { bottoms, tops };
  }, [n, sCount, series, stacked, type]);

  return (
    <div className="chart-card">
      {spec.title && <div className="chart-title">{spec.title}</div>}
      <div className="chart-stage" onMouseLeave={() => setActiveIdx(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label={spec.title || `${type} chart`}>
          {/* Horizontal grid lines + y-axis labels */}
          {ticks.map((tk) => {
            const y = yPos(tk);
            const isZero = tk === 0;
            return (
              <g key={tk}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} className={isZero ? "chart-axis-line" : "chart-grid-line"} />
                <text x={padL - 8} y={y + 4} textAnchor="end" className="chart-axis-text">
                  {formatChartValue(tk, unit, true)}
                </text>
              </g>
            );
          })}

          {/* Vertical highlight line when hovering/focusing an index */}
          {activeIdx !== null && (
            <line
              x1={xCenter(activeIdx)}
              y1={padT}
              x2={xCenter(activeIdx)}
              y2={padT + plotH}
              className="chart-cursor-line"
            />
          )}

          {/* Bars */}
          {type === "bar" &&
            x.map((_, i) => {
              const groupW = Math.min(slotW * 0.72, stacked ? 44 : Math.max(16, sCount * 24));
              const gx = padL + i * slotW + (slotW - groupW) / 2;
              if (stacked) {
                let posTop = 0;
                let negBot = 0;
                return (
                  <g key={i}>
                    {series.map((s, si) => {
                      const v = s.data[i];
                      const base = v >= 0 ? posTop : negBot;
                      const next = base + v;
                      if (v >= 0) posTop = next;
                      else negBot = next;
                      const y1 = yPos(Math.max(base, next));
                      const y2 = yPos(Math.min(base, next));
                      const h = Math.max(0, y2 - y1);
                      return (
                        <rect
                          key={si}
                          x={gx}
                          y={y1}
                          width={groupW}
                          height={h}
                          rx={si === sCount - 1 ? 4 : 1}
                          fill={colourAt(si)}
                          opacity={activeIdx === null || activeIdx === i ? 1 : 0.55}
                        />
                      );
                    })}
                  </g>
                );
              }
              const gap = sCount > 1 ? Math.min(4, groupW * 0.12) : 0;
              const barW = Math.max(2, (groupW - gap * (sCount - 1)) / sCount);
              return (
                <g key={i}>
                  {series.map((s, si) => {
                    const v = s.data[i];
                    const y1 = v >= 0 ? yPos(v) : zeroY;
                    const y2 = v >= 0 ? zeroY : yPos(v);
                    const h = Math.max(1, y2 - y1);
                    return (
                      <rect
                        key={si}
                        x={gx + si * (barW + gap)}
                        y={y1}
                        width={barW}
                        height={h}
                        rx={Math.min(4, barW / 2)}
                        fill={colourAt(si)}
                        opacity={activeIdx === null || activeIdx === i ? 1 : 0.55}
                      />
                    );
                  })}
                </g>
              );
            })}

          {/* Area fills */}
          {type === "area" &&
            series.map((s, si) => {
              const col = colourAt(si);
              const topPts = s.data.map((v, i) => `${xCenter(i)},${yPos(areaStacks ? areaStacks.tops[si][i] : v)}`);
              const botPts = s.data
                .map((_, i) => `${xCenter(i)},${areaStacks ? yPos(areaStacks.bottoms[si][i]) : zeroY}`)
                .reverse();
              const d = `M ${topPts.join(" L ")} L ${botPts.join(" L ")} Z`;
              return <path key={si} d={d} fill={col} fillOpacity={stacked ? 0.35 : 0.16} />;
            })}

          {/* Line / Area strokes and points */}
          {(type === "line" || type === "area") &&
            series.map((s, si) => {
              const col = colourAt(si);
              const pts = s.data.map((v, i) => ({
                cx: xCenter(i),
                cy: yPos(areaStacks ? areaStacks.tops[si][i] : v),
              }));
              const d = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.cx} ${p.cy}`).join(" ");
              return (
                <g key={si}>
                  <path
                    d={d}
                    fill="none"
                    stroke={col}
                    strokeWidth={2.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeDasharray={si >= CHART_COLOURS.length ? "6 4" : undefined}
                  />
                  {showPointDots &&
                    pts.map((p, i) => (
                      <circle
                        key={i}
                        cx={p.cx}
                        cy={p.cy}
                        r={activeIdx === i ? 5 : 3.2}
                        fill={activeIdx === i ? col : "#FFFFFF"}
                        stroke={col}
                        strokeWidth={2}
                      />
                    ))}
                </g>
              );
            })}

          {/* X-axis labels */}
          {x.map((lbl, i) => {
            if (i % labelStride !== 0 && i !== n - 1) return null;
            if (i === n - 1 && n > 2 && (n - 1) % labelStride !== 0 && n - 1 - Math.floor((n - 1) / labelStride) * labelStride < labelStride * 0.5) {
              return null;
            }
            return (
              <text key={i} x={xCenter(i)} y={H - 12} textAnchor="middle" className="chart-axis-text">
                {shortLabel(lbl, n > 10 ? 10 : 14)}
              </text>
            );
          })}

          {/* Invisible keyboard-focusable / hoverable hit columns for every point */}
          {x.map((lbl, i) => {
            const hx = type === "bar" ? padL + i * slotW : n === 1 ? padL : xCenter(i) - plotW / (2 * (n - 1));
            const hw = type === "bar" ? slotW : n === 1 ? plotW : plotW / (n - 1);
            const summary = series.map((s) => `${s.name}: ${formatChartValue(s.data[i], unit)}`).join(", ");
            return (
              <rect
                key={i}
                x={Math.max(padL, hx)}
                y={padT}
                width={Math.max(4, hw)}
                height={plotH}
                fill="transparent"
                tabIndex={0}
                role="graphics-symbol"
                aria-label={`${lbl}: ${summary}`}
                className="chart-hit"
                onMouseEnter={() => setActiveIdx(i)}
                onFocus={() => setActiveIdx(i)}
                onBlur={() => setActiveIdx((cur) => (cur === i ? null : cur))}
              />
            );
          })}
        </svg>

        {activeIdx !== null && (
          <div className="chart-tooltip" role="status" aria-live="polite">
            <div className="chart-tt-x">{x[activeIdx]}</div>
            {series.map((s, si) => (
              <div key={si} className="chart-tt-row">
                <i style={{ background: colourAt(si) }} />
                <span className="chart-tt-name">{s.name}</span>
                <b className="num">{formatChartValue(s.data[activeIdx], unit)}</b>
              </div>
            ))}
          </div>
        )}
      </div>

      {sCount > 1 && (
        <div className="chart-legend" aria-label="Legend">
          {series.map((s, si) => (
            <span key={si} className="chart-legend-item">
              <i style={{ background: colourAt(si) }} />
              {s.name}
            </span>
          ))}
        </div>
      )}

      <ChartDataTable spec={spec} />
    </div>
  );
}

// ---------------------------------------------------------------- pie chart
function PieChart({ spec }: { spec: SeriesChartSpec }) {
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const vals = spec.series[0].data;
  const total = vals.reduce((a, b) => a + b, 0);
  const cx = 110;
  const cy = 110;
  const r = 92;
  const innerR = 46;

  const slices = useMemo(() => {
    let angle = -Math.PI / 2;
    return vals.map((v, i) => {
      const frac = total > 0 ? v / total : 0;
      const sweep = frac * Math.PI * 2;
      const start = angle;
      const end = angle + sweep;
      angle = end;
      return { i, label: spec.x[i], value: v, frac, start, end };
    });
  }, [vals, total, spec.x]);

  const arcPath = (start: number, end: number, outer: number, inner: number) => {
    // Full circle single-slice fallback
    if (end - start >= Math.PI * 2 - 0.0001) {
      return `M ${cx} ${cy - outer} A ${outer} ${outer} 0 1 1 ${cx - 0.01} ${cy - outer} Z M ${cx} ${cy - inner} A ${inner} ${inner} 0 1 0 ${cx - 0.01} ${cy - inner} Z`;
    }
    const large = end - start > Math.PI ? 1 : 0;
    const x1 = cx + outer * Math.cos(start);
    const y1 = cy + outer * Math.sin(start);
    const x2 = cx + outer * Math.cos(end);
    const y2 = cy + outer * Math.sin(end);
    const x3 = cx + inner * Math.cos(end);
    const y3 = cy + inner * Math.sin(end);
    const x4 = cx + inner * Math.cos(start);
    const y4 = cy + inner * Math.sin(start);
    return `M ${x1} ${y1} A ${outer} ${outer} 0 ${large} 1 ${x2} ${y2} L ${x3} ${y3} A ${inner} ${inner} 0 ${large} 0 ${x4} ${y4} Z`;
  };

  const active = activeIdx !== null ? slices[activeIdx] : null;

  return (
    <div className="chart-card">
      {spec.title && <div className="chart-title">{spec.title}</div>}
      <div className="chart-pie-wrap" onMouseLeave={() => setActiveIdx(null)}>
        <svg viewBox="0 0 220 220" className="chart-pie-svg" role="img" aria-label={spec.title || "Pie chart"}>
          {slices.map((sl) => {
            if (sl.value <= 0) return null;
            const isOn = activeIdx === sl.i;
            return (
              <path
                key={sl.i}
                d={arcPath(sl.start, sl.end, isOn ? r + 4 : r, innerR)}
                fill={colourAt(sl.i)}
                fillRule="evenodd"
                stroke="var(--surface)"
                strokeWidth={2}
                opacity={activeIdx === null || isOn ? 1 : 0.65}
                tabIndex={0}
                role="graphics-symbol"
                aria-label={`${sl.label}: ${formatChartValue(sl.value, spec.unit)} (${Math.round(sl.frac * 100)}%)`}
                className="chart-hit"
                onMouseEnter={() => setActiveIdx(sl.i)}
                onFocus={() => setActiveIdx(sl.i)}
                onBlur={() => setActiveIdx((cur) => (cur === sl.i ? null : cur))}
              />
            );
          })}
          <text x={cx} y={cy - 4} textAnchor="middle" className="chart-pie-center-val num">
            {active ? `${Math.round(active.frac * 100)}%` : formatChartValue(total, spec.unit, true)}
          </text>
          <text x={cx} y={cy + 15} textAnchor="middle" className="chart-pie-center-lbl">
            {active ? shortLabel(active.label, 12) : "Total"}
          </text>
        </svg>
        <div className="chart-pie-legend">
          {slices.map((sl) => (
            <button
              key={sl.i}
              type="button"
              className={"chart-pie-row" + (activeIdx === sl.i ? " on" : "")}
              onMouseEnter={() => setActiveIdx(sl.i)}
              onFocus={() => setActiveIdx(sl.i)}
              onMouseLeave={() => setActiveIdx(null)}
              onBlur={() => setActiveIdx((cur) => (cur === sl.i ? null : cur))}
            >
              <i style={{ background: colourAt(sl.i) }} />
              <span className="chart-pie-name">{sl.label}</span>
              <span className="chart-pie-val num">{formatChartValue(sl.value, spec.unit)}</span>
              <span className="chart-pie-pct num">{Math.round(sl.frac * 100)}%</span>
            </button>
          ))}
        </div>
      </div>
      <ChartDataTable spec={spec} />
    </div>
  );
}

// ---------------------------------------------------------------- accessible table fallback
function ChartDataTable({ spec }: { spec: SeriesChartSpec }) {
  return (
    <details className="chart-data">
      <summary>Show data</summary>
      <div className="md-table">
        <table>
          <thead>
            <tr>
              <th>Label</th>
              {spec.series.map((s, i) => (
                <th key={i}>{s.name}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {spec.x.map((lbl, i) => (
              <tr key={i}>
                <td>{lbl}</td>
                {spec.series.map((s, si) => (
                  <td key={si} className="num">
                    {formatChartValue(s.data[i], spec.unit)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
