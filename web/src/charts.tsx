import { useState, type ReactNode } from 'react';

/** Two validated series colors (light surface #F7F9F9): ΔE 26.7 normal, 7.8 protan, so legends + gaps always accompany them. */
export const SERIES = ['#1A8AAA', '#D64B93'];

export interface Bucket { label: string; title: string; values: number[] }

function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v)!;
}
// Rounded top corners only, so the bar stays anchored to its baseline.
const bar = (x: number, y: number, w: number, h: number) => {
  w = Math.max(1, w);
  const r = Math.max(0, Math.min(4, w / 2, h));
  const f = (n: number) => +n.toFixed(2);
  return `M${f(x)} ${f(y + h)}V${f(y + r)}q0 ${f(-r)} ${f(r)} ${f(-r)}h${f(w - 2 * r)}q${f(r)} 0 ${f(r)} ${f(r)}V${f(y + h)}z`;
};

export function Legend({ names }: { names: string[] }) {
  return <div className="legend">{names.map((n, i) => <span key={n}><i style={{ background: SERIES[i] }} />{n}</span>)}</div>;
}

const W = 640, H = 220, L = 56, B = 28, T = 12;

function Frame({ max, format, children, labels }: { max: number; format: (n: number) => string; children: ReactNode; labels: ReactNode }) {
  const ticks = [0, 0.5, 1].map((t) => t * max);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="plot">
      {ticks.map((t) => {
        const y = H - B - (t / max) * (H - B - T);
        return <g key={t}><line x1={L} x2={W} y1={y} y2={y} className="grid" /><text x={L - 8} y={y + 4} textAnchor="end" className="axis">{format(t)}</text></g>;
      })}
      {children}
      {labels}
    </svg>
  );
}

/** Vertical bars, grouped or stacked, with a per-bucket hover/focus tooltip. */
export function BarChart({ buckets, series, format, tipFormat = format, stacked = false }: {
  buckets: Bucket[]; series: string[]; format: (n: number) => string; tipFormat?: (n: number) => string; stacked?: boolean;
}) {
  const [active, setActive] = useState<number>();
  const max = niceMax(Math.max(0, ...buckets.map((b) => (stacked ? b.values.reduce((a, c) => a + c, 0) : Math.max(...b.values)))));
  const step = (W - L) / Math.max(1, buckets.length);
  const groupW = Math.min(48, step * 0.7);
  const y = (v: number) => ((H - B - T) * v) / max;
  const every = Math.ceil(buckets.length / 10);
  const a = active === undefined ? undefined : buckets[active];
  return (
    <div className="chart-box">
      {series.length > 1 && <Legend names={series} />}
      <Frame max={max} format={format} labels={buckets.map((b, i) => i % every === 0 &&
        <text key={i} x={L + step * i + step / 2} y={H - 8} textAnchor="middle" className="axis">{b.label}</text>)}>
        {buckets.map((b, i) => {
          const x0 = L + step * i + (step - groupW) / 2;
          let base = H - B;
          const w = stacked ? groupW : (groupW - 2 * (b.values.length - 1)) / b.values.length;
          return (
            <g key={i} className={active === i ? 'on' : ''} tabIndex={0} onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)}
              onMouseLeave={() => setActive(undefined)} onBlur={() => setActive(undefined)} aria-label={`${b.title}: ${b.values.map(tipFormat).join(', ')}`}>
              <rect x={L + step * i} y={T} width={step} height={H - B - T} className="hit" />
              {b.values.map((v, s) => {
                const h = y(v);
                if (h <= 0) return null;
                const d = stacked ? bar(x0, base - h, w, h) : bar(x0 + s * (w + 2), H - B - h, w, h);
                if (stacked) base -= h + 2; // 2px surface gap between stacked segments
                return <path key={s} d={d} fill={SERIES[s]} />;
              })}
            </g>
          );
        })}
      </Frame>
      {a && <div className="chart-tip" style={{ left: `${((L + step * active! + step / 2) / W) * 100}%` }}>
        <strong>{a.title}</strong>
        {a.values.map((v, s) => <span key={s}>{series.length > 1 && <i style={{ background: SERIES[s] }} />}{series[s]} {tipFormat(v)}</span>)}
      </div>}
    </div>
  );
}

/** Single-series line with crosshair. Null = no data for that bucket (gap). */
export function LineChart({ points, format, max: fixedMax }: { points: { label: string; title: string; value: number | null }[]; format: (n: number) => string; max?: number }) {
  const [active, setActive] = useState<number>();
  const max = fixedMax ?? niceMax(Math.max(0, ...points.map((p) => p.value ?? 0)));
  const step = (W - L) / Math.max(1, points.length - 1);
  const x = (i: number) => (points.length === 1 ? L + (W - L) / 2 : L + step * i);
  const y = (v: number) => H - B - ((H - B - T) * v) / max;
  const path = points.map((p, i) => (p.value === null ? '' : `${i && points[i - 1].value !== null ? 'L' : 'M'}${x(i)} ${y(p.value)}`)).join('');
  const every = Math.ceil(points.length / 10);
  const a = active === undefined ? undefined : points[active];
  return (
    <div className="chart-box">
      <Frame max={max} format={format} labels={points.map((p, i) => i % every === 0 &&
        <text key={i} x={x(i)} y={H - 8} textAnchor="middle" className="axis">{p.label}</text>)}>
        <path d={`${path}`} fill="none" stroke={SERIES[0]} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        {a && a.value !== null && <><line x1={x(active!)} x2={x(active!)} y1={T} y2={H - B} className="cross" />
          <circle cx={x(active!)} cy={y(a.value)} r="5" fill={SERIES[0]} stroke="#F7F9F9" strokeWidth="2" /></>}
        {points.map((p, i) => <rect key={i} x={x(i) - Math.max(step, 8) / 2} y={T} width={Math.max(step, 8)} height={H - B - T} className="hit"
          tabIndex={0} aria-label={`${p.title}: ${p.value === null ? 'ไม่มีข้อมูล' : format(p.value)}`}
          onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onMouseLeave={() => setActive(undefined)} onBlur={() => setActive(undefined)} />)}
      </Frame>
      {a && <div className="chart-tip" style={{ left: `${(x(active!) / W) * 100}%` }}><strong>{a.title}</strong><span>{a.value === null ? 'ไม่มีข้อมูล' : format(a.value)}</span></div>}
    </div>
  );
}

/** Ranked horizontal bars, every value labeled, so no tooltip is needed. */
export function HBars({ rows, format, empty = 'ไม่มีข้อมูลในช่วงนี้' }: { rows: { label: string; value: number; note?: string }[]; format: (n: number) => string; empty?: string }) {
  if (!rows.length) return <p className="muted">{empty}</p>;
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <div className="hbars">
      {rows.map((r) => (
        <div key={r.label} className="hbar">
          <span>{r.label}{r.note && <small>{r.note}</small>}</span>
          <div><i style={{ width: `${Math.max(0, (r.value / max) * 100)}%` }} /></div>
          <strong>{format(r.value)}</strong>
        </div>
      ))}
    </div>
  );
}
