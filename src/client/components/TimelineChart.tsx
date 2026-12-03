import { useEffect, useMemo, useRef, useState } from 'react';
import type { ComposeOption, ECharts } from 'echarts/core';
import type { BarSeriesOption } from 'echarts/charts';
import type {
  DataZoomComponentOption,
  GridComponentOption,
  MarkLineComponentOption,
  TooltipComponentOption,
} from 'echarts/components';
import type { CheckpointRecord, ContextCategory, RequestRecord } from '../../shared/types.ts';
import { CATS } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtSigned } from '../../shared/format.ts';
import { echarts, probeCssColor } from '../echarts.ts';
import { CAT_ZH_LABEL } from './OverviewTab.tsx';

type ECOption = ComposeOption<
  | BarSeriesOption
  | GridComponentOption
  | TooltipComponentOption
  | DataZoomComponentOption
  | MarkLineComponentOption
>;

export type ChartMetric = 'total' | 'delta';
export type ChartColorMode = 'cache' | 'cats';
export type ChartRangePreset = 'since-compact' | 'recent30' | 'all' | 'custom';

const PLOT_LEFT = 44;
const PLOT_RIGHT = 10;
const PLOT_TOP = 14;
const PLOT_BOTTOM = 52;

export function defaultChartRangePreset(
  requests: readonly RequestRecord[],
  checkpoints: readonly CheckpointRecord[],
): Exclude<ChartRangePreset, 'custom'> {
  for (let i = checkpoints.length - 1; i >= 0; i--) {
    const firstPost = requests.findIndex((r) => r.seq > checkpoints[i].stepIndex);
    if (firstPost > 0) return 'since-compact';
  }
  return requests.length > 30 ? 'recent30' : 'all';
}

export function computeChartRange(
  preset: Exclude<ChartRangePreset, 'custom'>,
  requests: readonly RequestRecord[],
  checkpoints: readonly CheckpointRecord[],
): { start: number; end: number } {
  const n = requests.length;
  if (n <= 1 || preset === 'all') return { start: 0, end: 100 };
  if (preset === 'since-compact') {
    for (let i = checkpoints.length - 1; i >= 0; i--) {
      const firstPost = requests.findIndex((r) => r.seq > checkpoints[i].stepIndex);
      if (firstPost > 0) {
        // Include 1 step before the latest compaction so the compaction drop line is framed on the left
        const startIdx = Math.max(0, Math.min(firstPost - 1, Math.max(0, n - 6)));
        return { start: Number(((startIdx / (n - 1)) * 100).toFixed(2)), end: 100 };
      }
    }
    if (n <= 30) return { start: 0, end: 100 };
  }
  const startIdx = Math.max(0, n - 30);
  return { start: Number(((startIdx / (n - 1)) * 100).toFixed(2)), end: 100 };
}

interface ThemeColors {
  fg: string;
  fgMuted: string;
  card: string;
  field: string;
  line: string;
  border: string;
  primary: string;
  success: string;
  warning: string;
  error: string;
  blue: string;
  purple: string;
  cats: Record<ContextCategory, string>;
}

function readThemeColors(): ThemeColors {
  return {
    fg: probeCssColor('var(--ci-fg, #e5e7eb)', '#e5e7eb'),
    fgMuted: probeCssColor('var(--ci-fg-muted, #9ca3af)', '#9ca3af'),
    card: probeCssColor('var(--ci-card, #1e1f23)', '#1e1f23'),
    field: probeCssColor('var(--ci-field, rgba(128,128,128,0.1))', 'rgba(128,128,128,0.1)'),
    line: probeCssColor('var(--ci-line, rgba(128,128,128,0.15))', 'rgba(128,128,128,0.15)'),
    border: probeCssColor('var(--ci-border, rgba(128,128,128,0.2))', 'rgba(128,128,128,0.2)'),
    primary: probeCssColor('var(--ci-primary, #3b82f6)', '#3b82f6'),
    success: probeCssColor('var(--ci-success, #10b981)', '#10b981'),
    warning: probeCssColor('var(--ci-warning, #f59e0b)', '#f59e0b'),
    error: probeCssColor('var(--ci-error, #ef4444)', '#ef4444'),
    blue: probeCssColor('var(--color-blue-500, #3b82f6)', '#3b82f6'),
    purple: probeCssColor('var(--color-purple-500, #a855f7)', '#a855f7'),
    cats: {
      system: probeCssColor('var(--cat-system, #6366f1)', '#6366f1'),
      checkpoint: probeCssColor('var(--cat-checkpoint, #a855f7)', '#a855f7'),
      user: probeCssColor('var(--cat-user, #22c55e)', '#22c55e'),
      inject: probeCssColor('var(--cat-inject, #64748b)', '#64748b'),
      skill: probeCssColor('var(--cat-skill, #f97316)', '#f97316'),
      assistant: probeCssColor('var(--cat-assistant, #3b82f6)', '#3b82f6'),
      tool: probeCssColor('var(--cat-tool, #14b8a6)', '#14b8a6'),
    },
  };
}

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function TimelineChart(props: {
  conversationId: string;
  requests: readonly RequestRecord[];
  checkpoints: readonly CheckpointRecord[];
  metric: ChartMetric;
  colorMode: ChartColorMode;
  pinnedSeq: number | null;
  rangePreset: ChartRangePreset;
  rangeNonce: number;
  onRangeChange?: (preset: ChartRangePreset) => void;
  onSelectSeq: (seq: number) => void;
}) {
  const {
    conversationId,
    requests,
    checkpoints,
    metric,
    colorMode,
    pinnedSeq,
    rangePreset,
    rangeNonce,
    onRangeChange,
    onSelectSeq,
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<ECharts | null>(null);
  const zoomStateRef = useRef<{ start: number; end: number; key: string }>({
    start: 0,
    end: 100,
    key: '',
  });
  const lastPannedSeqRef = useRef<number | null>(null);
  const lastAppliedNonceRef = useRef<number>(rangeNonce);
  const suppressClickUntilRef = useRef<number>(0);
  const programmaticZoomRef = useRef<boolean>(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [brushBox, setBrushBox] = useState<{ left: number; width: number; label: string } | null>(null);
  const onSelectRef = useRef(onSelectSeq);
  onSelectRef.current = onSelectSeq;
  const onRangeChangeRef = useRef(onRangeChange);
  onRangeChangeRef.current = onRangeChange;
  const requestsRef = useRef(requests);
  requestsRef.current = requests;
  const checkpointsRef = useRef(checkpoints);
  checkpointsRef.current = checkpoints;

  const [themeRev, setThemeRev] = useState(0);

  // Watch host theme changes on <html> so canvas colors follow Light/Dark live
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => setThemeRev((v) => v + 1));
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'style'],
    });
    return () => obs.disconnect();
  }, []);

  const colors = useMemo(() => {
    void themeRev;
    return readThemeColors();
  }, [themeRev]);

  // Initialize ECharts instance + ResizeObserver + capture-phase trackpad pinch-zoom / swipe-pan + brush-to-zoom
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;

    chart.on('click', (params: { dataIndex?: number }) => {
      if (Date.now() < suppressClickUntilRef.current) return;
      if (typeof params.dataIndex !== 'number') return;
      const req = requestsRef.current[params.dataIndex];
      if (req) onSelectRef.current(req.seq);
    });

    chart.on('datazoom', () => {
      const opt = chart.getOption() as { dataZoom?: Array<{ start?: number; end?: number }> };
      const dz = opt.dataZoom?.[0];
      if (dz && typeof dz.start === 'number' && typeof dz.end === 'number') {
        zoomStateRef.current.start = dz.start;
        zoomStateRef.current.end = dz.end;
        if (!programmaticZoomRef.current) {
          onRangeChangeRef.current?.(dz.start <= 0.05 && dz.end >= 99.95 ? 'all' : 'custom');
        }
      }
    });

    const minSpanPct = () => {
      const n = requestsRef.current.length;
      return n > 4 ? Math.min(100, (4 / (n - 1)) * 100) : 100;
    };

    const applyZoom = (rawStart: number, rawEnd: number, source: 'manual' | 'reset' = 'manual') => {
      const minSpan = minSpanPct();
      let s = Math.max(0, Math.min(100, rawStart));
      let e = Math.max(0, Math.min(100, rawEnd));
      if (e - s < minSpan) {
        const mid = (s + e) / 2;
        s = Math.max(0, Math.min(100 - minSpan, mid - minSpan / 2));
        e = Math.min(100, s + minSpan);
      }
      zoomStateRef.current.start = Number(s.toFixed(3));
      zoomStateRef.current.end = Number(e.toFixed(3));
      programmaticZoomRef.current = true;
      chart.dispatchAction({
        type: 'dataZoom',
        dataZoomIndex: 0,
        start: zoomStateRef.current.start,
        end: zoomStateRef.current.end,
      });
      queueMicrotask(() => {
        programmaticZoomRef.current = false;
      });
      if (source === 'reset' || (zoomStateRef.current.start <= 0.05 && zoomStateRef.current.end >= 99.95)) {
        onRangeChangeRef.current?.('all');
      } else {
        onRangeChangeRef.current?.('custom');
      }
    };

    const onWheel = (e: globalThis.WheelEvent) => {
      const n = requestsRef.current.length;
      if (n <= 1) return;

      // Capture-phase trackpad pinch-to-zoom (macOS Electron dispatches ctrlKey wheel) or Cmd+wheel
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (Math.abs(e.deltaY) < 0.01) return;
        const rect = el.getBoundingClientRect();
        const plotW = Math.max(40, rect.width - PLOT_LEFT - PLOT_RIGHT);
        const anchor = Math.max(0, Math.min(1, (e.clientX - rect.left - PLOT_LEFT) / plotW));
        const { start, end } = zoomStateRef.current;
        const minSpan = minSpanPct();
        const span = Math.max(minSpan, end - start);
        const clampedDy = Math.max(-120, Math.min(120, e.deltaY));
        const factor = Math.exp(clampedDy * 0.0085);
        const nextSpan = Math.max(minSpan, Math.min(100, span * factor));
        const pivot = start + anchor * span;
        const nextStart = Math.max(0, Math.min(100 - nextSpan, pivot - anchor * nextSpan));
        applyZoom(nextStart, nextStart + nextSpan, 'manual');
        return;
      }

      // Horizontal trackpad swipe or Shift+wheel panning when zoomed in
      const panDelta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;
      if (Math.abs(panDelta) < 1) return;
      const { start, end } = zoomStateRef.current;
      const span = end - start;
      if (span >= 99.8) return;
      e.preventDefault();
      const plotW = Math.max(120, el.clientWidth - PLOT_LEFT - PLOT_RIGHT);
      const shift = (panDelta / plotW) * span * 1.1;
      let nextStart = start + shift;
      let nextEnd = end + shift;
      if (nextStart < 0) {
        nextEnd -= nextStart;
        nextStart = 0;
      }
      if (nextEnd > 100) {
        nextStart -= nextEnd - 100;
        nextEnd = 100;
      }
      applyZoom(nextStart, nextEnd, 'manual');
    };

    const onMouseDown = (downEv: globalThis.MouseEvent) => {
      if (downEv.button !== 0 || requestsRef.current.length <= 5) return;
      const rect = el.getBoundingClientRect();
      const localX = downEv.clientX - rect.left;
      const localY = downEv.clientY - rect.top;
      const plotMaxX = rect.width - PLOT_RIGHT;
      const plotMaxY = rect.height - PLOT_BOTTOM;
      if (localX < PLOT_LEFT || localX > plotMaxX || localY < PLOT_TOP || localY > plotMaxY) return;

      dragCleanupRef.current?.();
      const startX = localX;
      let curX = localX;
      let moved = false;

      const xToStep = (x: number): number => {
        const list = requestsRef.current;
        const plotW = Math.max(40, rect.width - PLOT_LEFT - PLOT_RIGHT);
        const frac = Math.max(0, Math.min(1, (x - PLOT_LEFT) / plotW));
        const { start, end } = zoomStateRef.current;
        const pct = start + frac * (end - start);
        const idx = Math.max(0, Math.min(list.length - 1, Math.round((pct / 100) * Math.max(0, list.length - 1))));
        return list[idx]?.globalStep ?? idx + 1;
      };

      const onMove = (moveEv: globalThis.MouseEvent) => {
        const liveRect = el.getBoundingClientRect();
        curX = Math.max(PLOT_LEFT, Math.min(liveRect.width - PLOT_RIGHT, moveEv.clientX - liveRect.left));
        if (!moved && Math.abs(curX - startX) >= 8) {
          moved = true;
        }
        if (moved) {
          moveEv.preventDefault();
          const left = Math.min(startX, curX);
          const right = Math.max(startX, curX);
          const s1 = xToStep(left);
          const s2 = xToStep(right);
          setBrushBox({
            left,
            width: Math.max(2, right - left),
            label: s1 === s2 ? `#${s1}` : `#${s1} → #${s2}`,
          });
        }
      };

      const finish = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        window.removeEventListener('blur', onCancel);
        dragCleanupRef.current = null;
        setBrushBox(null);
      };

      const onCancel = () => {
        finish();
      };

      const onUp = () => {
        const didMove = moved;
        const x0 = Math.min(startX, curX);
        const x1 = Math.max(startX, curX);
        finish();
        if (didMove) suppressClickUntilRef.current = Date.now() + 140;
        if (!didMove || x1 - x0 < 8) return;
        const liveRect = el.getBoundingClientRect();
        const plotW = Math.max(40, liveRect.width - PLOT_LEFT - PLOT_RIGHT);
        const f0 = Math.max(0, Math.min(1, (x0 - PLOT_LEFT) / plotW));
        const f1 = Math.max(0, Math.min(1, (x1 - PLOT_LEFT) / plotW));
        const { start, end } = zoomStateRef.current;
        const span = end - start;
        applyZoom(start + f0 * span, start + f1 * span, 'manual');
      };

      dragCleanupRef.current = finish;
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      window.addEventListener('blur', onCancel);
    };

    const onDblClick = (ev: globalThis.MouseEvent) => {
      const rect = el.getBoundingClientRect();
      const localX = ev.clientX - rect.left;
      const localY = ev.clientY - rect.top;
      if (localX < PLOT_LEFT || localX > rect.width - PLOT_RIGHT || localY < PLOT_TOP || localY > rect.height - PLOT_BOTTOM) {
        return;
      }
      applyZoom(0, 100, 'reset');
    };

    el.addEventListener('wheel', onWheel, { passive: false, capture: true });
    el.addEventListener('mousedown', onMouseDown);
    el.addEventListener('dblclick', onDblClick);

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => chart.resize()) : null;
    ro?.observe(el);

    return () => {
      dragCleanupRef.current?.();
      el.removeEventListener('wheel', onWheel, { capture: true });
      el.removeEventListener('mousedown', onMouseDown);
      el.removeEventListener('dblclick', onDblClick);
      ro?.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  // Build & apply ECharts option whenever data, mode, pinned step, or theme changes
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const n = requests.length;
    if (n === 0) {
      chart.clear();
      return;
    }

    // Initialize zoom window once per conversation/filter; preserve user's zoom across live polls
    if (zoomStateRef.current.key !== conversationId) {
      const initPreset = defaultChartRangePreset(requests, checkpoints);
      const initRange = computeChartRange(initPreset, requests, checkpoints);
      zoomStateRef.current = { start: initRange.start, end: initRange.end, key: conversationId };
      lastPannedSeqRef.current = null;
      onRangeChangeRef.current?.(initPreset);
    }

    // Pan zoom window to reveal newly pinned step when it lies outside the current viewport
    if (pinnedSeq === null) {
      lastPannedSeqRef.current = null;
    } else if (lastPannedSeqRef.current !== pinnedSeq) {
      const pinIdx = requests.findIndex((r) => r.seq === pinnedSeq);
      if (pinIdx >= 0) {
        lastPannedSeqRef.current = pinnedSeq;
        const pinPct = n > 1 ? (pinIdx / (n - 1)) * 100 : 50;
        const { start, end } = zoomStateRef.current;
        if (pinPct < start || pinPct > end) {
          const span = Math.max(12, end - start);
          let nextStart = pinPct - span / 2;
          let nextEnd = pinPct + span / 2;
          if (nextStart < 0) {
            nextEnd = Math.min(100, nextEnd - nextStart);
            nextStart = 0;
          }
          if (nextEnd > 100) {
            nextStart = Math.max(0, nextStart - (nextEnd - 100));
            nextEnd = 100;
          }
          zoomStateRef.current.start = Number(nextStart.toFixed(2));
          zoomStateRef.current.end = Number(nextEnd.toFixed(2));
          onRangeChangeRef.current?.(
            zoomStateRef.current.start <= 0.05 && zoomStateRef.current.end >= 99.95 ? 'all' : 'custom',
          );
        }
      }
    }

    const categories = requests.map((r) => `#${r.globalStep}`);

    // Map each compaction checkpoint to the x-axis category right after it
    const markLineData: Array<{ xAxis: number; name: string }> = [];
    for (const cp of checkpoints) {
      const idx = requests.findIndex((r) => r.seq > cp.stepIndex);
      if (idx > 0) {
        markLineData.push({
          xAxis: idx - 0.5,
          name: cp.savedTokens > 0 ? `压缩 -${fmtCompact(cp.savedTokens)}` : '压缩',
        });
      }
    }

    const markLine: MarkLineComponentOption | undefined =
      markLineData.length > 0
        ? {
            silent: true,
            symbol: ['none', 'none'],
            lineStyle: {
              color: colors.purple,
              type: 'dashed',
              width: 1.5,
            },
            label: {
              show: true,
              position: 'insideEndTop',
              formatter: '压缩',
              color: colors.purple,
              fontSize: 9,
              distance: 2,
            },
            data: markLineData.map((m) => ({ xAxis: m.xAxis, name: m.name })),
          }
        : undefined;

    const series: BarSeriesOption[] = [];

    if (metric === 'delta') {
      series.push({
        name: '净增量',
        type: 'bar',
        barMaxWidth: 26,
        markLine,
        data: requests.map((r) => {
          const isSel = pinnedSeq === r.seq;
          const color =
            r.deltaTokens < 0
              ? colors.purple
              : r.deltaTokens >= 25000
                ? colors.error
                : r.deltaTokens >= 10000
                  ? colors.warning
                  : colors.blue;
          return {
            value: r.deltaTokens,
            itemStyle: {
              color,
              opacity: isSel ? 1 : r.inActiveWindow ? 0.92 : 0.4,
              borderRadius: r.deltaTokens >= 0 ? [2, 2, 0, 0] : [0, 0, 2, 2],
              borderColor: isSel ? colors.fg : undefined,
              borderWidth: isSel ? 1.5 : 0,
            },
          };
        }),
      });
    } else if (colorMode === 'cats') {
      CATS.forEach((cat, catIdx) => {
        series.push({
          name: CAT_ZH_LABEL[cat.key].split(' ')[0],
          type: 'bar',
          stack: 'ctx',
          barMaxWidth: 26,
          markLine: catIdx === 0 ? markLine : undefined,
          data: requests.map((r) => {
            const isSel = pinnedSeq === r.seq;
            return {
              value: r[cat.key] || 0,
              itemStyle: {
                color: colors.cats[cat.key],
                opacity: isSel ? 1 : r.inActiveWindow ? 0.92 : 0.38,
                borderColor: isSel ? colors.fg : undefined,
                borderWidth: isSel ? 1 : 0,
              },
            };
          }),
        });
      });
    } else {
      // Default: Cache Hit (bottom, green) + New Input (top, blue)
      series.push({
        name: 'Cache 命中',
        type: 'bar',
        stack: 'cache',
        barMaxWidth: 26,
        markLine,
        data: requests.map((r) => {
          const isSel = pinnedSeq === r.seq;
          return {
            value: r.cacheReadTokens,
            itemStyle: {
              color: colors.success,
              opacity: isSel ? 1 : r.inActiveWindow ? 0.92 : 0.38,
              borderColor: isSel ? colors.fg : undefined,
              borderWidth: isSel ? 1 : 0,
            },
          };
        }),
      });
      series.push({
        name: '新输入',
        type: 'bar',
        stack: 'cache',
        barMaxWidth: 26,
        data: requests.map((r) => {
          const isSel = pinnedSeq === r.seq;
          const newInput = Math.max(0, r.total - r.cacheReadTokens);
          return {
            value: newInput,
            itemStyle: {
              color: colors.blue,
              opacity: isSel ? 1 : r.inActiveWindow ? 0.95 : 0.42,
              borderRadius: [2, 2, 0, 0],
              borderColor: isSel ? colors.fg : undefined,
              borderWidth: isSel ? 1 : 0,
            },
          };
        }),
      });
    }

    const option: ECOption = {
      animation: true,
      animationDuration: 220,
      animationDurationUpdate: 160,
      grid: {
        left: 44,
        right: 10,
        top: 14,
        bottom: 52,
        containLabel: false,
      },
      tooltip: {
        trigger: 'axis',
        confine: true,
        axisPointer: {
          type: 'shadow',
          shadowStyle: { color: colors.field },
        },
        backgroundColor: colors.card,
        borderColor: colors.border,
        borderWidth: 1,
        padding: [6, 9],
        textStyle: {
          color: colors.fg,
          fontSize: 11,
        },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params];
          const first = list[0] as { dataIndex?: number } | undefined;
          const idx = first?.dataIndex;
          if (typeof idx !== 'number') return '';
          const r = requests[idx];
          if (!r) return '';
          const hitPct = (r.cacheHitRate * 100).toFixed(1);
          const dur = r.activeMs > 0 ? ` · ${fmtDuration(r.activeMs)}` : '';
          const deltaStr = fmtSigned(r.deltaTokens);
          return [
            `<div style="font-weight:600;margin-bottom:3px">#${r.globalStep} (Turn ${r.turn}) · ${escHtml(r.shortModel || r.model)}</div>`,
            `<div style="font-variant-numeric:tabular-nums">总计: <b>${fmtCompact(r.total)}</b> (${deltaStr})</div>`,
            `<div style="font-variant-numeric:tabular-nums"><span style="color:${colors.success}">●</span> Cache 命中: <b>${fmtCompact(r.cacheReadTokens)}</b> (${hitPct}%)</div>`,
            `<div style="font-variant-numeric:tabular-nums"><span style="color:${colors.blue}">●</span> 新输入: <b>${fmtCompact(Math.max(0, r.total - r.cacheReadTokens))}</b> · 输出 ${fmtCompact(r.outputTokens)}${dur}</div>`,
          ].join('');
        },
      },
      xAxis: {
        type: 'category',
        data: categories,
        axisLine: { lineStyle: { color: colors.line } },
        axisTick: { show: false },
        axisLabel: {
          color: colors.fgMuted,
          fontSize: 10,
          margin: 6,
        },
      },
      yAxis: {
        type: 'value',
        splitNumber: 3,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: colors.line } },
        axisLabel: {
          color: colors.fgMuted,
          fontSize: 10,
          formatter: (v: number) => fmtCompact(v),
        },
      },
      dataZoom: [
        {
          type: 'slider',
          xAxisIndex: 0,
          filterMode: 'weakFilter',
          start: zoomStateRef.current.start,
          end: zoomStateRef.current.end,
          height: 20,
          bottom: 4,
          borderColor: colors.border,
          backgroundColor: colors.field,
          fillerColor: 'rgba(59, 130, 246, 0.16)',
          dataBackground: {
            lineStyle: { color: colors.fgMuted, opacity: 0.45, width: 1 },
            areaStyle: { color: colors.fgMuted, opacity: 0.14 },
          },
          selectedDataBackground: {
            lineStyle: { color: colors.primary, opacity: 0.85, width: 1 },
            areaStyle: { color: colors.primary, opacity: 0.24 },
          },
          handleSize: '95%',
          handleStyle: {
            color: colors.card,
            borderColor: colors.primary,
            borderWidth: 1.5,
          },
          moveHandleSize: 4,
          textStyle: {
            color: colors.fgMuted,
            fontSize: 9.5,
          },
          brushSelect: false,
          minValueSpan: 4,
        },
      ],
      series,
    };

    chart.setOption(option, { notMerge: true });
  }, [conversationId, requests, checkpoints, metric, colorMode, pinnedSeq, colors]);

  // Apply explicit range preset only when user actively triggers a new rangeNonce
  useEffect(() => {
    if (rangeNonce === 0 || rangeNonce === lastAppliedNonceRef.current || rangePreset === 'custom') return;
    lastAppliedNonceRef.current = rangeNonce;
    const target = computeChartRange(rangePreset, requestsRef.current, checkpointsRef.current);
    zoomStateRef.current.start = target.start;
    zoomStateRef.current.end = target.end;
    programmaticZoomRef.current = true;
    chartRef.current?.dispatchAction({ type: 'dataZoom', dataZoomIndex: 0, start: target.start, end: target.end });
    queueMicrotask(() => {
      programmaticZoomRef.current = false;
    });
  }, [rangeNonce, rangePreset]);

  return (
    <div className="ci-echarts-wrap">
      <div ref={containerRef} className="ci-echarts-box" />
      {brushBox ? (
        <div
          className="ci-chart-brush"
          style={{
            left: brushBox.left,
            width: brushBox.width,
            top: PLOT_TOP,
            bottom: PLOT_BOTTOM,
          }}
        >
          <span className="ci-chart-brush-tag">{brushBox.label}</span>
        </div>
      ) : null}
    </div>
  );
}
