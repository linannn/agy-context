import type { FocusEvent, MouseEvent } from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface TipRow {
  label: string;
  value: string;
  sub?: string;
  color?: string;
}

export interface TipSpec {
  head?: string;
  rows?: TipRow[];
  note?: string;
  foot?: string;
}

interface ActiveTip {
  scopeId: number;
  anchor: HTMLElement;
  spec: TipSpec;
  animate: boolean;
}

const OPEN_DELAY_MS = 120;
const CLOSE_DELAY_MS = 60;
const WARM_WINDOW_MS = 320;

let nextScopeId = 1;
let currentTip: ActiveTip | null = null;
let lastClosedAt = 0;
let openTimer: number | null = null;
let closeTimer: number | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) fn();
}

function clearTimers(): void {
  if (openTimer !== null) {
    window.clearTimeout(openTimer);
    openTimer = null;
  }
  if (closeTimer !== null) {
    window.clearTimeout(closeTimer);
    closeTimer = null;
  }
}

function showTipNow(scopeId: number, anchor: HTMLElement, spec: TipSpec, animate: boolean): void {
  clearTimers();
  currentTip = { scopeId, anchor, spec, animate };
  notify();
}

function scheduleOpenTip(scopeId: number, anchor: HTMLElement, spec: TipSpec): void {
  if (closeTimer !== null) {
    window.clearTimeout(closeTimer);
    closeTimer = null;
  }
  const alreadyOpen = currentTip !== null;
  const warm = alreadyOpen || Date.now() - lastClosedAt <= WARM_WINDOW_MS;
  if (warm) {
    showTipNow(scopeId, anchor, spec, !alreadyOpen);
    return;
  }
  if (openTimer !== null) {
    window.clearTimeout(openTimer);
    openTimer = null;
  }
  openTimer = window.setTimeout(() => {
    openTimer = null;
    if (!anchor.isConnected) return;
    currentTip = { scopeId, anchor, spec, animate: true };
    notify();
  }, OPEN_DELAY_MS);
}

function hideTipForAnchor(anchor: HTMLElement, immediate = false): void {
  if (openTimer !== null) {
    window.clearTimeout(openTimer);
    openTimer = null;
  }
  if (!currentTip || currentTip.anchor !== anchor) return;
  if (immediate) {
    clearTimers();
    currentTip = null;
    lastClosedAt = Date.now();
    notify();
    return;
  }
  if (closeTimer !== null) window.clearTimeout(closeTimer);
  closeTimer = window.setTimeout(() => {
    closeTimer = null;
    if (currentTip && currentTip.anchor === anchor) {
      currentTip = null;
      lastClosedAt = Date.now();
      notify();
    }
  }, CLOSE_DELAY_MS);
}

function dismissTipImmediate(): void {
  clearTimers();
  if (!currentTip) return;
  currentTip = null;
  notify();
}

function releaseTipScope(scopeId: number): void {
  if (currentTip && currentTip.scopeId === scopeId) {
    clearTimers();
    currentTip = null;
    notify();
  }
}

export interface TipExtraHandlers<T extends HTMLElement> {
  onMouseEnter?: (e: MouseEvent<T>) => void;
  onMouseLeave?: (e: MouseEvent<T>) => void;
  onFocus?: (e: FocusEvent<T>) => void;
  onBlur?: (e: FocusEvent<T>) => void;
}

export function useTip() {
  const scopeRef = useRef<number>(0);
  if (scopeRef.current === 0) {
    scopeRef.current = nextScopeId++;
  }
  const scopeId = scopeRef.current;

  useEffect(() => () => releaseTipScope(scopeId), [scopeId]);

  return function tip<T extends HTMLElement = HTMLElement>(
    spec: TipSpec | null | undefined,
    extra?: TipExtraHandlers<T>,
  ): TipExtraHandlers<T> {
    if (!spec) return extra || {};
    return {
      onMouseEnter: (e) => {
        scheduleOpenTip(scopeId, e.currentTarget, spec);
        extra?.onMouseEnter?.(e);
      },
      onMouseLeave: (e) => {
        hideTipForAnchor(e.currentTarget, false);
        extra?.onMouseLeave?.(e);
      },
      onFocus: (e) => {
        if (e.currentTarget.matches(':focus-visible')) {
          showTipNow(scopeId, e.currentTarget, spec, currentTip === null);
        }
        extra?.onFocus?.(e);
      },
      onBlur: (e) => {
        hideTipForAnchor(e.currentTarget, true);
        extra?.onBlur?.(e);
      },
    };
  };
}

export function TooltipHost() {
  const [tip, setTip] = useState<ActiveTip | null>(currentTip);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; side: 'top' | 'bottom'; ready: boolean }>({
    left: 0,
    top: 0,
    side: 'top',
    ready: false,
  });

  useEffect(() => {
    const sync = () => setTip(currentTip);
    listeners.add(sync);
    const onDismiss = () => dismissTipImmediate();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismissTipImmediate();
    };
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('wheel', onDismiss, { passive: true });
    window.addEventListener('pointerdown', onDismiss, true);
    window.addEventListener('blur', onDismiss);
    window.addEventListener('keydown', onKey);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('wheel', onDismiss);
      window.removeEventListener('pointerdown', onDismiss, true);
      window.removeEventListener('blur', onDismiss);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tip || !popRef.current) {
      setPos((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    if (!tip.anchor.isConnected) {
      dismissTipImmediate();
      return;
    }
    const anchorRect = tip.anchor.getBoundingClientRect();
    const popRect = popRef.current.getBoundingClientRect();
    const pad = 8;
    const gap = 7;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let side: 'top' | 'bottom' = 'top';
    let top = anchorRect.top - popRect.height - gap;
    if (top < pad) {
      const below = anchorRect.bottom + gap;
      if (below + popRect.height <= vh - pad || below < vh - anchorRect.top) {
        side = 'bottom';
        top = Math.min(below, Math.max(pad, vh - popRect.height - pad));
      } else {
        top = pad;
      }
    }

    let left = anchorRect.left + anchorRect.width / 2 - popRect.width / 2;
    left = Math.max(pad, Math.min(left, vw - popRect.width - pad));

    setPos({ left: Math.round(left), top: Math.round(top), side, ready: true });
  }, [tip]);

  if (!tip) return null;
  const { spec } = tip;

  return createPortal(
    <div
      ref={popRef}
      role="tooltip"
      className={`ci-tip-pop ${pos.ready ? 'ready' : ''} ${pos.ready && tip.animate ? 'anim' : ''}`}
      data-side={pos.side}
      style={{ left: pos.left, top: pos.top }}
    >
      {spec.head ? <div className="ci-tip-head">{spec.head}</div> : null}
      {spec.rows && spec.rows.length > 0 ? (
        <div className="ci-tip-rows">
          {spec.rows.map((r, i) => (
            <div key={i} className="ci-tip-row">
              <span className="ci-tip-lbl">
                {r.color ? <i className="ci-tip-dot" style={{ background: r.color }} aria-hidden="true" /> : null}
                <span>{r.label}</span>
              </span>
              <span className="ci-tip-val">
                <strong>{r.value}</strong>
                {r.sub ? <em>{r.sub}</em> : null}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {spec.note ? <div className="ci-tip-note">{spec.note}</div> : null}
      {spec.foot ? <div className="ci-tip-foot">{spec.foot}</div> : null}
    </div>,
    document.body,
  );
}
