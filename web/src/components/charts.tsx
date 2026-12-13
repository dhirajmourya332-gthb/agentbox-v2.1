import { useState } from "react";

/** A tiny trend line (the Usage view's row and plan sparklines). Decorative: the text next to it carries the value. */
export function Spark({ values, w = 72, h = 20, color = "var(--muted)" }: { values: number[]; w?: number; h?: number; color?: string }) {
  if (values.length < 2 || !values.some((v) => v > 0)) return <svg className="spark" width={w} height={h} aria-hidden="true"><line x1="0" x2={w} y1={h - 1} y2={h - 1} stroke="var(--line)" /></svg>;
  const max = Math.max(...values);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * (w - 2) + 1).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`);
  return (
    <svg className="spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export type Bar = {
  /** Bucket start (ISO). */
  start: string;
  /** Value per category, bottom-up in `cats` order. */
  parts: number[];
  /** Short text for the tooltip heading and the aria-label ("Wed 9 Dec"). */
  label: string;
  /** Drawn as "no data" (hatched) instead of a bar. */
  noData?: boolean;
};

/** A "nice" top for the y axis: 1, 2, 2.5, 5 or 10 times a power of ten, at or above `max`. */
export function niceMax(max: number): number {
  if (max <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(max)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= max) return m * p;
  return 10 * p;
}

/**
 * Stacked bars as inline SVG. The plot is drawn in a stretched viewBox (bars only); the axis text and
 * the tooltip are HTML so they don't distort. Every bar is focusable and labelled for keyboard and screen readers.
 */
export function StackedBars({ bars, cats, colors, fmt, fmtAxis, xLabels, summary, hatchNote }: {
  bars: Bar[]; cats: string[]; colors: string[]; fmt: (v: number) => string; fmtAxis: (v: number) => string;
  /** Label under bar i, or null for none. */
  xLabels: (string | null)[]; summary: string; hatchNote?: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const W = 600, H = 180, gap = 0.18;
  const totals = bars.map((b) => (b.noData ? 0 : b.parts.reduce((a, c) => a + c, 0)));
  const top = niceMax(Math.max(0, ...totals));
  const slot = W / bars.length, bw = slot * (1 - gap);
  const text = (b: Bar, i: number) => b.noData ? `${b.label}: no data` : `${b.label}: ${cats.map((c, k) => (b.parts[k] > 0 ? `${c} ${fmt(b.parts[k])}` : "")).filter(Boolean).join(", ") || "nothing"}. Total ${fmt(totals[i])}`;
  const a = active === null ? null : bars[active];
  return (
    <div className="chart">
      <div className="chart-y" aria-hidden="true">
        {[1, 2 / 3, 1 / 3, 0].map((f) => <span key={f} style={{ bottom: `calc(${f * 100}% - 7px)` }}>{fmtAxis(top * f)}</span>)}
      </div>
      <div className="chart-plot">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={summary} onMouseLeave={() => setActive(null)}>
          <defs>
            <pattern id="use-hatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="8" stroke="var(--line-strong)" strokeWidth="3" />
            </pattern>
          </defs>
          {[1, 2 / 3, 1 / 3, 0].map((f) => <line key={f} x1="0" x2={W} y1={H - f * H + (f === 0 ? -0.5 : 0.5)} y2={H - f * H + (f === 0 ? -0.5 : 0.5)} stroke="var(--line)" vectorEffect="non-scaling-stroke" />)}
          {bars.map((b, i) => {
            const x = i * slot + (slot - bw) / 2;
            let y = H;
            return (
              <g key={b.start} tabIndex={0} role="img" aria-label={text(b, i)} className={`chart-bar${active === i ? " on" : ""}`}
                onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onBlur={() => setActive(null)}>
                <rect x={i * slot} y={0} width={slot} height={H} fill="transparent" />
                {b.noData
                  ? <rect x={i * slot} y={0} width={slot} height={H - 1} fill="url(#use-hatch)" opacity="0.5" />
                  : b.parts.map((v, k) => {
                    if (v <= 0) return null;
                    const h = (v / top) * H;
                    y -= h;
                    return <rect key={k} x={x} y={y} width={bw} height={Math.max(h, 0.5)} fill={colors[k]} stroke="var(--surface)" strokeWidth="1" vectorEffect="non-scaling-stroke" />;
                  })}
              </g>
            );
          })}
        </svg>
        {a && active !== null && (
          <div className="chart-tip" role="presentation" style={{ left: `${((active + 0.5) / bars.length) * 100}%` }} data-flip={active > bars.length / 2 ? "left" : "right"}>
            <strong>{a.label}</strong>
            {a.noData ? <span>{hatchNote ?? "No data"}</span> : <>
              {cats.map((c, k) => a.parts[k] > 0 && <span key={c}><i style={{ background: colors[k] }} />{c}<b>{fmt(a.parts[k])}</b></span>)}
              <span className="tot">Total<b>{fmt(totals[active])}</b></span>
            </>}
          </div>
        )}
        <div className="chart-x" aria-hidden="true">
          {xLabels.map((l, i) => <span key={i} style={{ width: `${100 / bars.length}%` }}>{l}</span>)}
        </div>
      </div>
    </div>
  );
}
