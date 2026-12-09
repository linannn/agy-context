import type { CSSProperties, ReactNode } from 'react';
import { fmtNum, fmtPct } from '../../shared/format.ts';
import { type TipSpec, useTip } from './Tooltip.tsx';

/* ---------- Icons (crisp 14px line SVGs matching DSH) ---------- */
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

/* ---------- Clearable SearchBox ---------- */
export function SearchBox(props: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  className?: string;
  clearLabel?: string;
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
          aria-label={props.clearLabel || '清除'}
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
  shortLabel?: string;
  formatted?: string;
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
    const arc = { ...s, rawPct, len, offset, idx };
    offset -= rawPct;
    return arc;
  });

  const hoveredArc = props.hoverKey ? arcs.find((a) => a.key === props.hoverKey) : undefined;
  const clickable = Boolean(props.onSelectKey);
  const boldPx = Math.max(11, Math.round(size * 0.145));
  const subPx = Math.max(9.5, Math.round(size * 0.105));
  const hoverBoldPx = Math.max(10.5, Math.round(size * 0.135));
  const hoverSubPx = Math.max(8.5, Math.round(size * 0.092));

  return (
    <div
      className={`lc-donut ${hoveredArc ? 'lc-donut-dim' : ''}`}
      style={{ width: size, height: size }}
      onMouseLeave={() => props.onHoverKey?.(null)}
    >
      <svg width={size} height={size} viewBox="0 0 42 42" role="img" aria-label={props.centerBold}>
        <circle className="lc-donut-track" cx="21" cy="21" r="15.9155" fill="transparent" strokeWidth="4" />
        {arcs.map((a) => {
          const isEmph = props.hoverKey === a.key || props.activeKey === a.key;
          return (
            <circle
              key={a.key}
              className={`lc-donut-seg ${clickable ? 'lc-donut-seg-clickable' : ''} ${isEmph ? 'lc-donut-seg-on' : ''}`}
              cx="21"
              cy="21"
              r="15.9155"
              fill="transparent"
              stroke={a.color}
              strokeWidth={isEmph ? '4.9' : '4'}
              strokeDasharray={`${a.len.toFixed(3)} ${(100 - a.len).toFixed(3)}`}
              strokeDashoffset={a.offset.toFixed(3)}
              style={{ '--lc-i': a.idx } as CSSProperties}
              onMouseEnter={() => props.onHoverKey?.(a.key)}
              onClick={clickable ? () => props.onSelectKey?.(a.key) : undefined}
            >
              <title>{`${a.label || a.key}: ${a.formatted || fmtNum(a.value)} (${fmtPct(a.rawPct)})`}</title>
            </circle>
          );
        })}
      </svg>
      <div className="lc-donut-center">
        {hoveredArc ? (
          <>
            <span className="lc-donut-hover-name" style={{ fontSize: hoverSubPx }}>
              <i className="lc-donut-dot" style={{ background: hoveredArc.color }} />
              <span>{hoveredArc.shortLabel || hoveredArc.label || hoveredArc.key}</span>
            </span>
            <b style={{ fontSize: hoverBoldPx }}>{hoveredArc.formatted || fmtNum(hoveredArc.value)}</b>
            <span className="lc-donut-hover-pct" style={{ fontSize: hoverSubPx }}>
              {fmtPct(hoveredArc.rawPct, hoveredArc.rawPct > 0 && hoveredArc.rawPct < 1 ? 1 : 0)}
            </span>
          </>
        ) : (
          <>
            <b style={{ fontSize: boldPx }}>{props.centerBold}</b>
            {props.centerSub ? <span style={{ fontSize: subPx }}>{props.centerSub}</span> : null}
          </>
        )}
      </div>
    </div>
  );
}

/* ---------- Linked SliceList (compact single-line rows) ---------- */
export function SliceList(props: {
  items: Array<{
    key: string;
    label: string;
    color: string;
    value: number;
    formatted: string;
    title?: string;
    tip?: TipSpec;
  }>;
  total: number;
  hoverKey: string | null;
  onHoverKey: (key: string | null) => void;
  activeKey?: string | null;
  onSelectKey?: (key: string) => void;
  minRows?: number;
}) {
  const tip = useTip();
  const hasMinRows = Boolean(props.minRows && props.minRows > 0);
  const listStyle: CSSProperties | undefined = hasMinRows
    ? { minHeight: `${props.minRows! * 21 - 2}px` }
    : undefined;
  return (
    <div className={`lc-sl ${hasMinRows ? 'lc-sl-centered' : ''}`} style={listStyle} onMouseLeave={() => props.onHoverKey(null)}>
      {props.items.map((it) => {
        const pct = props.total > 0 ? (it.value / props.total) * 100 : 0;
        const on = props.hoverKey === it.key || props.activeKey === it.key;
        const dim = (props.hoverKey !== null && props.hoverKey !== it.key) || it.value <= 0;
        const tipHandlers = it.tip
          ? tip<HTMLButtonElement>(it.tip, { onMouseEnter: () => props.onHoverKey(it.key) })
          : { onMouseEnter: () => props.onHoverKey(it.key) };
        return (
          <button
            key={it.key}
            type="button"
            className={`lc-sl-row ${on ? 'lc-sl-row-on' : ''} ${props.activeKey === it.key ? 'lc-sl-row-active' : ''} ${dim ? 'lc-sl-row-dim' : ''}`}
            title={it.tip ? undefined : it.title || `${it.label}: ${it.formatted} (${fmtPct(pct)})`}
            {...tipHandlers}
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
