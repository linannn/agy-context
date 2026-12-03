import type { CSSProperties, ReactNode } from 'react';
import type { ContextReserve, TimingSpan } from '../../shared/types.ts';
import type { PartsPart } from '../../shared/categories.ts';
import { TIMING_COLOR } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtPct } from '../../shared/format.ts';

/* ---------- Icons (crisp 14px line SVGs matching DSH) ---------- */
export function IconLayers() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2 14 5.5 8 9 2 5.5 8 2Z" />
      <path d="M2 8.5 8 12 14 8.5" />
      <path d="M2 11.5 8 15 14 11.5" />
    </svg>
  );
}

export function IconTimeline() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 13h12" />
      <rect x="3" y="8" width="2.2" height="5" rx="0.6" />
      <rect x="6.9" y="5" width="2.2" height="8" rx="0.6" />
      <rect x="10.8" y="3" width="2.2" height="10" rx="0.6" />
    </svg>
  );
}

export function IconTree() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="3" rx="1" />
      <rect x="2" y="7" width="8" height="2.6" rx="1" />
      <rect x="2" y="11.2" width="10" height="2.6" rx="1" />
    </svg>
  );
}

export function IconTreemap() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="2" width="6.5" height="12" rx="1" />
      <rect x="10" y="2" width="4" height="6" rx="1" />
      <rect x="10" y="9.5" width="4" height="4.5" rx="1" />
    </svg>
  );
}

export function IconClock() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 4.8V8l2.2 1.5" />
    </svg>
  );
}

export function IconPie() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 2.2V8h5.8" />
    </svg>
  );
}

export function IconList() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.5 4h8M5.5 8h8M5.5 12h8" />
      <circle cx="2.7" cy="4" r="0.8" fill="currentColor" />
      <circle cx="2.7" cy="8" r="0.8" fill="currentColor" />
      <circle cx="2.7" cy="12" r="0.8" fill="currentColor" />
    </svg>
  );
}

export function IconFile() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 2h5.5L13 5.5V14H4V2Z" />
      <path d="M9.5 2v3.5H13" />
    </svg>
  );
}

export function IconTerminal() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="1.6" />
      <path d="m4.8 6.5 2 1.8-2 1.8M8.5 10.2h2.7" />
    </svg>
  );
}

export function IconNetwork() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="3.5" r="1.8" />
      <circle cx="3.5" cy="12.5" r="1.8" />
      <circle cx="12.5" cy="12.5" r="1.8" />
      <path d="M8 5.3v2.5M8 7.8 3.5 10.7M8 7.8l4.5 2.9" />
    </svg>
  );
}

export function IconRefresh() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72M13.5 2.5v2.75h-2.75" />
    </svg>
  );
}

export function IconGear() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.7 3.7l1.1 1.1M11.2 11.2l1.1 1.1M12.3 3.7l-1.1 1.1M4.8 11.2l-1.1 1.1" />
    </svg>
  );
}

/* ---------- Clearable SearchBox ---------- */
export function SearchBox(props: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  className?: string;
}) {
  return (
    <span className={`lc-searchbox ${props.className || ''}`}>
      <input
        type="search"
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder}
        autoComplete="off"
      />
      {props.value ? (
        <button
          type="button"
          className="lc-searchbox-x"
          aria-label="Clear"
          onClick={() => props.onChange('')}
        >
          ×
        </button>
      ) : null}
    </span>
  );
}

/* ---------- SVG Donut (100-circumference r=15.9155 matching DSH) ---------- */
export interface DonutSlice {
  key: string;
  color: string;
  value: number;
  label?: string;
}

export function Donut(props: {
  slices: readonly DonutSlice[];
  size?: number;
  centerBold: string;
  centerSub?: string;
  hoverKey?: string | null;
  onHoverKey?: (key: string | null) => void;
  activeKey?: string | null;
  onSelectKey?: (key: string) => void;
}) {
  const size = props.size ?? 96;
  const nonZero = props.slices.filter((s) => s.value > 0);
  const total = nonZero.reduce((acc, s) => acc + s.value, 0);
  const SEG_GAP = nonZero.length > 1 ? 0.6 : 0;

  let offset = 25; // start at 12 o'clock
  const arcs = nonZero.map((s, idx) => {
    const rawPct = total > 0 ? (s.value / total) * 100 : 0;
    const len = Math.max(0.4, rawPct - SEG_GAP);
    const arc = { ...s, len, offset, idx };
    offset -= rawPct;
    return arc;
  });

  const boldPx = Math.max(11, Math.round(size * 0.145));
  const subPx = Math.max(9.5, Math.round(size * 0.11));

  return (
    <div
      className={`lc-donut ${props.hoverKey ? 'lc-donut-dim' : ''}`}
      style={{ width: size, height: size }}
      onMouseLeave={() => props.onHoverKey?.(null)}
    >
      <svg width={size} height={size} viewBox="0 0 42 42" role="img" aria-label={props.centerBold}>
        <circle className="lc-donut-track" cx="21" cy="21" r="15.9155" fill="transparent" strokeWidth="4" />
        {arcs.map((a) => (
          <circle
            key={a.key}
            className={`lc-donut-seg ${props.hoverKey === a.key || props.activeKey === a.key ? 'lc-donut-seg-on' : ''}`}
            cx="21"
            cy="21"
            r="15.9155"
            fill="transparent"
            stroke={a.color}
            strokeWidth={props.activeKey === a.key ? '4.8' : '4'}
            strokeDasharray={`${a.len.toFixed(3)} ${(100 - a.len).toFixed(3)}`}
            strokeDashoffset={a.offset.toFixed(3)}
            style={{ '--lc-i': a.idx } as CSSProperties}
            onMouseEnter={() => props.onHoverKey?.(a.key)}
            onClick={() => props.onSelectKey?.(a.key)}
          >
            <title>{`${a.label || a.key}: ${fmtNum(a.value)}`}</title>
          </circle>
        ))}
      </svg>
      <div className="lc-donut-center">
        <b style={{ fontSize: boldPx }}>{props.centerBold}</b>
        {props.centerSub ? <span style={{ fontSize: subPx }}>{props.centerSub}</span> : null}
      </div>
    </div>
  );
}

/* ---------- Linked SliceList (compact single-line rows) ---------- */
export function SliceList(props: {
  items: Array<{ key: string; label: string; color: string; value: number; formatted: string }>;
  total: number;
  hoverKey: string | null;
  onHoverKey: (key: string | null) => void;
  activeKey?: string | null;
  onSelectKey?: (key: string) => void;
}) {
  return (
    <div className="lc-sl" onMouseLeave={() => props.onHoverKey(null)}>
      {props.items.map((it) => {
        const pct = props.total > 0 ? (it.value / props.total) * 100 : 0;
        const on = props.hoverKey === it.key || props.activeKey === it.key;
        const dim = (props.hoverKey !== null && props.hoverKey !== it.key) || it.value <= 0;
        return (
          <button
            key={it.key}
            type="button"
            className={`lc-sl-row ${on ? 'lc-sl-row-on' : ''} ${props.activeKey === it.key ? 'lc-sl-row-active' : ''} ${dim ? 'lc-sl-row-dim' : ''}`}
            title={`${it.label}: ${it.formatted} (${fmtPct(pct)})`}
            onMouseEnter={() => props.onHoverKey(it.key)}
            onClick={() => props.onSelectKey?.(it.key)}
          >
            <span className="lc-sl-dot" style={{ background: it.color }} />
            <span className="lc-sl-label">{it.label}</span>
            <span className="lc-sl-val">{it.formatted}</span>
            <span className="lc-sl-pct">{fmtPct(pct, 0)}</span>
          </button>
        );
      })}
    </div>
  );
}

/* ---------- Stacked Composition Bar with Reserve Zones & Trigger ---------- */
export function StackedBar(props: {
  parts: readonly PartsPart[];
  total: number;
  height?: number;
  reserve?: ContextReserve;
  dna?: boolean;
  hoverKey?: string | null;
  onHoverKey?: (key: string | null) => void;
  onPickKey?: (key: string) => void;
  labels?: { trigger?: string; headroom?: string; output?: string };
}) {
  const height = props.height ?? 16;
  const total = Math.max(1, props.total);
  const reserve = props.reserve;

  const headroomWidth = reserve ? Math.min(100, (reserve.headroom / total) * 100) : 0;
  const outputWidth = reserve ? Math.min(100, (reserve.output / total) * 100) : 0;
  const triggerLeft = reserve ? Math.min(100, (reserve.threshold / total) * 100) : 0;

  return (
    <div className="lc-stacked-wrap" onMouseLeave={() => props.onHoverKey?.(null)}>
      <div
        className={`lc-stacked ${props.hoverKey ? 'lc-stacked-dim' : ''} ${props.dna ? 'lc-stacked-dna' : ''}`}
        style={{ height }}
      >
        {props.parts
          .filter((p) => p.value > 0)
          .map((p) => {
            const w = Math.max(props.dna ? 0.5 : 0.35, (p.value / total) * 100);
            const matchKey = p.group || p.key;
            const on = props.hoverKey === matchKey || props.hoverKey === p.key;
            return (
              <div
                key={p.key}
                className={`lc-stacked-seg ${on ? 'lc-stacked-seg-on' : ''}`}
                style={{ width: `${w.toFixed(3)}%`, backgroundColor: p.color }}
                title={`${p.label || p.key}: ${fmtNum(p.value)} tokens (${fmtPct((p.value / total) * 100)})`}
                onMouseEnter={() => props.onHoverKey?.(matchKey)}
                onClick={() => props.onPickKey?.(p.key)}
              />
            );
          })}

        {reserve && outputWidth > 0 ? (
          <div
            className="lc-reserve lc-reserve-output"
            style={{ right: 0, width: `${outputWidth.toFixed(2)}%` }}
            title={`${props.labels?.output || 'Output Reserve'}: ${fmtCompact(reserve.output)}`}
          />
        ) : null}
        {reserve && headroomWidth > 0 ? (
          <div
            className="lc-reserve lc-reserve-headroom"
            style={{ right: `${outputWidth.toFixed(2)}%`, width: `${headroomWidth.toFixed(2)}%` }}
            title={`${props.labels?.headroom || 'Compaction Headroom'}: ${fmtCompact(reserve.headroom)}`}
          />
        ) : null}
        {reserve && triggerLeft > 0 && triggerLeft < 99 ? (
          <div
            className="lc-trigger"
            style={{ left: `${triggerLeft.toFixed(2)}%` }}
            title={`${props.labels?.trigger || 'Compaction Trigger'}: ${fmtCompact(reserve.threshold)}`}
          />
        ) : null}
      </div>
    </div>
  );
}

/* ---------- Interactive Legend ---------- */
export function Legend(props: {
  parts: readonly PartsPart[];
  total: number;
  hoverKey: string | null;
  onHoverKey: (key: string | null) => void;
  onPickKey?: (key: string) => void;
  showFree?: { label: string; value: number };
}) {
  return (
    <div className="lc-legend" onMouseLeave={() => props.onHoverKey(null)}>
      {props.parts
        .filter((p) => p.value > 0)
        .map((p) => {
          const on = props.hoverKey === p.key;
          const dim = props.hoverKey !== null && !on;
          return (
            <div
              key={p.key}
              className={`lc-chip ${on ? 'lc-chip-on' : ''} ${dim ? 'lc-chip-dim' : ''}`}
              onMouseEnter={() => props.onHoverKey(p.key)}
              onClick={() => props.onPickKey?.(p.key)}
            >
              <i style={{ background: p.color }} />
              <span className="lc-chip-label">{p.label || p.key}</span>
              <span className="lc-chip-nums">
                <b>{fmtCompact(p.value)}</b>
                <em>{fmtPct(props.total > 0 ? (p.value / props.total) * 100 : 0, 0)}</em>
              </span>
            </div>
          );
        })}
      {props.showFree && props.showFree.value > 0 ? (
        <div
          className={`lc-chip ${props.hoverKey === 'free' ? 'lc-chip-on' : ''}`}
          onMouseEnter={() => props.onHoverKey('free')}
        >
          <i style={{ background: 'color-mix(in srgb, var(--color-neutral-500) 24%, transparent)' }} />
          <span className="lc-chip-label">{props.showFree.label}</span>
          <span className="lc-chip-nums">
            <b>{fmtCompact(props.showFree.value)}</b>
            <em>{fmtPct(props.total > 0 ? (props.showFree.value / props.total) * 100 : 0, 0)}</em>
          </span>
        </div>
      ) : null}
    </div>
  );
}

/* ---------- Chronological Timing Strip ---------- */
export function TimingStrip(props: {
  spans: readonly TimingSpan[];
  activeMs: number;
  hoverKind: string | null;
  onHoverKind: (k: string | null) => void;
}) {
  if (!props.spans.length || props.activeMs <= 0) return null;
  const totalDur = props.spans.reduce((acc, s) => acc + s.durMs, 0) || props.activeMs;
  let cursor = 0;

  // Cap DOM bands to 300 by merging tiny adjacent spans of same kind
  const compact: TimingSpan[] = [];
  for (const sp of props.spans) {
    const prev = compact[compact.length - 1];
    if (compact.length > 260 && prev && prev.kind === sp.kind) {
      prev.durMs += sp.durMs;
    } else {
      compact.push({ ...sp });
    }
  }

  return (
    <div className="lc-tstrip" onMouseLeave={() => props.onHoverKind(null)}>
      <div className={`lc-tstrip-bar ${props.hoverKind ? 'lc-tstrip-dim' : ''}`}>
        {compact.map((sp, i) => {
          const left = (cursor / totalDur) * 100;
          const width = Math.max(0.3, (sp.durMs / totalDur) * 100);
          cursor += sp.durMs;
          const on = props.hoverKind === sp.kind;
          return (
            <div
              key={`${sp.seq}-${sp.kind}-${i}`}
              className={`lc-tstrip-seg ${on ? 'lc-tstrip-seg-on' : ''}`}
              style={{ left: `${left.toFixed(2)}%`, width: `${width.toFixed(2)}%`, background: TIMING_COLOR[sp.kind] }}
              title={`${sp.label} (${fmtDuration(sp.durMs)})`}
              onMouseEnter={() => props.onHoverKind(sp.kind)}
            />
          );
        })}
      </div>
      <div className="lc-tstrip-axis">
        {[0, 0.25, 0.5, 0.75, 1].map((frac) => (
          <span key={frac} className="lc-tstrip-tick" style={{ left: `${frac * 100}%` }}>
            {fmtDuration(totalDur * frac)}
          </span>
        ))}
      </div>
    </div>
  );
}

/* ---------- Card Wrapper ---------- */
export function Card(props: {
  id?: string;
  className?: string;
  title?: ReactNode;
  icon?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={props.id} className={`lc-card ${props.className || ''}`}>
      {props.title !== undefined ? (
        <div className="lc-card-title">
          <span className="lc-card-title-text">
            {props.icon}
            {props.title}
          </span>
          {props.right}
        </div>
      ) : null}
      {props.children}
    </section>
  );
}
