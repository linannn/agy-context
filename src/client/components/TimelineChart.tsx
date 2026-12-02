import { useEffect, useMemo, useRef, useState } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, type BarSeriesOption } from 'echarts/charts';
import {
  DataZoomComponent,
  GridComponent,
  MarkLineComponent,
  TooltipComponent,
  type DataZoomComponentOption,
  type GridComponentOption,
  type MarkLineComponentOption,
  type TooltipComponentOption,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { CheckpointRecord, ContextCategory, RequestRecord } from '../../shared/types.ts';
import { CATS } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtSigned } from '../../shared/format.ts';
import { CAT_ZH_LABEL } from './OverviewTab.tsx';

echarts.use([
  BarChart,
  GridComponent,
  TooltipComponent,
  DataZoomComponent,
  MarkLineComponent,
  CanvasRenderer,
]);

type ECOption = echarts.ComposeOption<
  | BarSeriesOption
  | GridComponentOption
  | TooltipComponentOption
  | DataZoomComponentOption
  | MarkLineComponentOption
>;

export type ChartMetric = 'total' | 'delta';
export type ChartColorMode = 'cache' | 'cats';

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

function probeColor(cssExpr: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const el = document.createElement('span');
  el.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;color:${cssExpr}`;
  document.documentElement.appendChild(el);
  const resolved = getComputedStyle(el).color;
  el.remove();
  return resolved || fallback;
}

function readThemeColors(): ThemeColors {
  return {
    fg: probeColor('var(--ci-fg, #e5e7eb)', '#e5e7eb'),
    fgMuted: probeColor('var(--ci-fg-muted, #9ca3af)', '#9ca3af'),
    card: probeColor('var(--ci-card, #1e1f23)', '#1e1f23'),
    field: probeColor('var(--ci-field, rgba(128,128,128,0.1))', 'rgba(128,128,128,0.1)'),
    line: probeColor('var(--ci-line, rgba(128,128,128,0.15))', 'rgba(128,128,128,0.15)'),
    border: probeColor('var(--ci-border, rgba(128,128,128,0.2))', 'rgba(128,128,128,0.2)'),
    primary: probeColor('var(--ci-primary, #3b82f6)', '#3b82f6'),
    success: probeColor('var(--ci-success, #10b981)', '#10b981'),
    warning: probeColor('var(--ci-warning, #f59e0b)', '#f59e0b'),
    error: probeColor('var(--ci-error, #ef4444)', '#ef4444'),
    blue: probeColor('var(--color-blue-500, #3b82f6)', '#3b82f6'),
    purple: probeColor('var(--color-purple-500, #a855f7)', '#a855f7'),
    cats: {
      system: probeColor('var(--color-indigo-500, #6366f1)', '#6366f1'),
      checkpoint: probeColor('var(--color-amber-500, #f59e0b)', '#f59e0b'),
      user: probeColor('var(--color-green-500, #22c55e)', '#22c55e'),
      inject: probeColor('var(--color-purple-500, #a855f7)', '#a855f7'),
      skill: probeColor('var(--color-orange-500, #f97316)', '#f97316'),
      assistant: probeColor('var(--color-blue-500, #3b82f6)', '#3b82f6'),
      tool: probeColor('var(--color-teal-500, #14b8a6)', '#14b8a6'),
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
  resetNonce: number;
  onSelectSeq: (seq: number) => void;
}) {
  const { conversationId, requests, checkpoints, metric, colorMode, pinnedSeq, resetNonce, onSelectSeq } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const zoomStateRef = useRef<{ start: number; end: number; key: string }>({
    start: 0,
    end: 100,
    key: '',
  });
  const onSelectRef = useRef(onSelectSeq);
  onSelectRef.current = onSelectSeq;
  const requestsRef = useRef(requests);
  requestsRef.current = requests;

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

  // Reset zoom window when user clicks "全景" button
  useEffect(() => {
    if (resetNonce === 0) return;
    zoomStateRef.current.start = 0;
    zoomStateRef.current.end = 100;
    chartRef.current?.dispatchAction({ type: 'dataZoom', start: 0, end: 100 });
  }, [resetNonce]);

  // Initialize ECharts instance + ResizeObserver + horizontal trackpad swipe panning
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;

    chart.on('click', (params: { dataIndex?: number }) => {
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
      }
    });

    // MacBook two-finger horizontal swipe pans zoomed chart smoothly without blocking vertical page scroll
    const onWheel = (e: globalThis.WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || Math.abs(e.deltaX) < 1) return;
      const { start, end } = zoomStateRef.current;
      const span = end - start;
      if (span >= 99.8) return;
      e.preventDefault();
      const width = Math.max(120, el.clientWidth);
      const shift = (e.deltaX / width) * span * 1.1;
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
      nextStart = Math.max(0, nextStart);
      nextEnd = Math.min(100, nextEnd);
      zoomStateRef.current.start = nextStart;
      zoomStateRef.current.end = nextEnd;
      chart.dispatchAction({ type: 'dataZoom', start: nextStart, end: nextEnd });
    };
    el.addEventListener('wheel', onWheel, { passive: false });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        chart.resize();
      });
      ro.observe(el);
    }

    return () => {
      el.removeEventListener('wheel', onWheel);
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

    // Initialize zoom window once per conversation; preserve user's zoom across 2s live polls
    if (zoomStateRef.current.key !== conversationId) {
      const defaultStart = n > 36 ? Math.max(0, Number(((1 - 32 / n) * 100).toFixed(2))) : 0;
      zoomStateRef.current = { start: defaultStart, end: 100, key: conversationId };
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
            `<div style="opacity:0.65;font-size:10px;margin-top:2px">点击柱子固定下方详情 · 捏合/拖底条缩放</div>`,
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
          type: 'inside',
          xAxisIndex: 0,
          filterMode: 'weakFilter',
          start: zoomStateRef.current.start,
          end: zoomStateRef.current.end,
          zoomOnMouseWheel: 'ctrl',
          moveOnMouseMove: true,
          moveOnMouseWheel: 'shift',
          preventDefaultMouseMove: false,
          minValueSpan: 4,
        },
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

  return <div ref={containerRef} className="ci-echarts-box" />;
}
