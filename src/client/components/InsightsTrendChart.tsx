import { useEffect, useRef, useState } from 'react';
import type { ComposeOption, ECharts } from 'echarts/core';
import type { BarSeriesOption, LineSeriesOption } from 'echarts/charts';
import type {
  GridComponentOption,
  LegendComponentOption,
  TooltipComponentOption,
} from 'echarts/components';
import type { InsightsDailyPoint } from '../../shared/types.ts';
import { fmtCompact, fmtNum } from '../../shared/format.ts';
import { echarts, probeCssColor } from '../echarts.ts';

type DualOption = ComposeOption<
  BarSeriesOption | LineSeriesOption | GridComponentOption | TooltipComponentOption | LegendComponentOption
>;

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function InsightsTrendChart(props: {
  points: readonly InsightsDailyPoint[];
  unit: 'hour' | 'day' | 'week';
  selectedDay: string | null;
  onSelectDay: (day: string) => void;
}) {
  const { points, unit, selectedDay, onSelectDay } = props;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<ECharts | null>(null);
  const pointsRef = useRef(points);
  pointsRef.current = points;
  const unitRef = useRef(unit);
  unitRef.current = unit;
  const onSelectRef = useRef(onSelectDay);
  onSelectRef.current = onSelectDay;

  const [themeRev, setThemeRev] = useState(0);

  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => setThemeRev((v) => v + 1));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;

    const handleZrClick = (event: { offsetX: number; offsetY: number }) => {
      if (unitRef.current !== 'day') return;
      const pt = [event.offsetX, event.offsetY];
      if (!chart.containPixel('grid', pt)) return;
      const coord = chart.convertFromPixel({ seriesIndex: 0 }, pt) as number[] | undefined;
      const idx = Array.isArray(coord) && typeof coord[0] === 'number' ? Math.round(coord[0]) : -1;
      const ptItem = idx >= 0 ? pointsRef.current[idx] : null;
      if (ptItem) onSelectRef.current(ptItem.day);
    };
    chart.getZr().on('click', handleZrClick);

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => chart.resize()) : null;
    ro?.observe(el);

    return () => {
      ro?.disconnect();
      chart.getZr().off('click', handleZrClick);
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const fg = probeCssColor('var(--lc-fg, #e5e7eb)', '#e5e7eb');
    const fg2 = probeCssColor('var(--lc-fg-2, #9ca3af)', '#9ca3af');
    const card = probeCssColor('var(--lc-layer-1, #1e1f23)', '#1e1f23');
    const border = probeCssColor('var(--lc-border-2, rgba(128,128,128,0.2))', 'rgba(128,128,128,0.2)');
    const blue = probeCssColor('var(--color-blue-500, #3b82f6)', '#3b82f6');
    const green = probeCssColor('var(--color-green-500, #22c55e)', '#22c55e');

    const labels = points.map((p) => {
      const raw = p.label || p.day.slice(5);
      return unit === 'hour' ? raw.slice(0, 2) : raw;
    });

    const tokData = points.map((p) => ({
      value: p.billedTokens,
      itemStyle:
        unit === 'day' && selectedDay === p.day
          ? { color: blue, borderColor: fg, borderWidth: 1.5, borderRadius: [3, 3, 0, 0] }
          : { color: blue, opacity: selectedDay && unit === 'day' ? 0.45 : 0.85, borderRadius: [3, 3, 0, 0] },
    }));
    const turnData = points.map((p) => p.turns);

    const option: DualOption = {
      animation: true,
      animationDuration: 220,
      grid: { left: 8, right: 8, top: 28, bottom: 4, containLabel: true },
      legend: {
        top: 0,
        left: 0,
        itemWidth: 10,
        itemHeight: 6,
        itemGap: 12,
        textStyle: { color: fg2, fontSize: 10.5 },
        data: ['消耗 Tokens', '请求数'],
      },
      tooltip: {
        trigger: 'axis',
        confine: true,
        backgroundColor: card,
        borderColor: border,
        borderWidth: 1,
        padding: [6, 9],
        textStyle: { color: fg, fontSize: 11 },
        axisPointer: { type: 'shadow' },
        formatter: (params: unknown) => {
          const arr = Array.isArray(params) ? params : [params];
          const first = arr[0] as { dataIndex?: number } | undefined;
          const idx = typeof first?.dataIndex === 'number' ? first.dataIndex : -1;
          const pt = idx >= 0 ? points[idx] : null;
          if (!pt) return '';
          const title = unit === 'hour' ? `${pt.day} ${pt.label || ''}` : pt.day;
          const hint =
            unit === 'day'
              ? `<div style="margin-top:3px;font-size:10px;color:${fg2}">点击按该日筛选会话</div>`
              : '';
          return [
            `<div style="font-weight:600;margin-bottom:3px">${escHtml(title)}</div>`,
            `<div style="font-variant-numeric:tabular-nums"><span style="display:inline-block;width:7px;height:7px;border-radius:2px;background:${blue};margin-right:5px"></span>消耗: <b>${fmtCompact(pt.billedTokens)}</b> (${fmtNum(pt.billedTokens)})</div>`,
            `<div style="font-variant-numeric:tabular-nums"><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${green};margin-right:5px"></span>请求数: <b>${fmtNum(pt.turns)}</b> · 会话: <b>${pt.sessions}</b></div>`,
            hint,
          ].join('');
        },
      },
      xAxis: {
        type: 'category',
        data: labels,
        axisLine: { lineStyle: { color: border } },
        axisTick: { show: false },
        axisLabel: { color: fg2, fontSize: 10, hideOverlap: true },
      },
      yAxis: [
        {
          type: 'value',
          min: 0,
          splitNumber: 3,
          axisLabel: {
            color: fg2,
            fontSize: 10,
            formatter: (v: number) => (v === 0 ? '0' : fmtCompact(v)),
          },
          splitLine: { lineStyle: { color: border, type: 'dashed' } },
        },
        {
          type: 'value',
          min: 0,
          minInterval: 1,
          splitNumber: 3,
          axisLabel: {
            color: fg2,
            fontSize: 10,
            formatter: (v: number) => (v === 0 ? '0' : fmtCompact(Math.round(v))),
          },
          splitLine: { show: false },
        },
      ],
      series: [
        {
          name: '消耗 Tokens',
          type: 'bar',
          yAxisIndex: 0,
          barMaxWidth: 22,
          data: tokData,
        },
        {
          name: '请求数',
          type: 'line',
          yAxisIndex: 1,
          smooth: 0.3,
          symbol: points.length <= 16 ? 'circle' : 'none',
          symbolSize: 5,
          lineStyle: { color: green, width: 2 },
          itemStyle: { color: green },
          data: turnData,
        },
      ],
    };

    chart.setOption(option, true);
  }, [points, unit, selectedDay, themeRev]);

  return <div ref={hostRef} className="lc-trend-echart" aria-label="消耗与请求双轴趋势图" />;
}
