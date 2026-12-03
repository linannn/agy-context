import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  BilledCategory,
  InsightsDailyPoint,
  InsightsPreset,
  InsightsSnapshot,
  InsightsTallyRow,
} from '../../shared/types.ts';
import { nameColor, partsOf, RING_COLOR, TIMING_COLOR } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtPct, fmtRelativeTime } from '../../shared/format.ts';
import { currentHostConversationId, openHostConversation } from '../api.ts';
import { catLabelOf, makeT, ringLabelOf, type Locale } from '../i18n.ts';
import { InsightsTrendChart } from './InsightsTrendChart.tsx';
import { Card, Donut, IconClock, IconPie, IconRefresh, SearchBox, SliceList } from './Primitives.tsx';

const PAGE_SIZE = 12;

const RING_SHORT_ZH: Record<BilledCategory, string> = {
  system: '系统底座',
  checkpoint: '压缩摘要',
  user: '用户消息',
  inject: '系统注入',
  skill: 'Skill',
  toolCalls: '工具调用',
  thinking: '推理思考',
  answers: '文本回复',
};

const TIMING_SHORT_ZH = {
  llm: '模型推理',
  tools: '工具执行',
  other: '调度开销',
} as const;

export function InsightsView(props: {
  data: InsightsSnapshot | null;
  loading: boolean;
  preset: InsightsPreset;
  onPresetChange: (p: InsightsPreset) => void;
  onRefresh: () => void;
  locale: Locale;
  onInspectSession: (convId: string) => void;
  onToast: (msg: string) => void;
}) {
  const { data, loading, preset, onPresetChange, onRefresh, locale, onInspectSession, onToast } = props;
  const t = useMemo(() => makeT(locale), [locale]);

  const [chartTab, setChartTab] = useState<'trend' | 'heatmap'>('trend');
  const [heatMetric, setHeatMetric] = useState<'tokens' | 'sessions'>('tokens');
  const heatBoxRef = useRef<HTMLDivElement | null>(null);
  const heatScrollRef = useRef<HTMLDivElement | null>(null);
  const [hoverHeat, setHoverHeat] = useState<{
    day: InsightsDailyPoint;
    inRange: boolean;
    left: number;
    top: number;
    below: boolean;
  } | null>(null);

  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [selectedPick, setSelectedPick] = useState<{ kind: 'skill' | 'tool' | 'cmd'; name: string } | null>(null);
  const [search, setSearch] = useState('');
  const [coverage, setCoverage] = useState<'all' | 'active' | 'archived'>('all');
  const [sort, setSort] = useState<'recent' | 'tokens' | 'context'>('recent');
  const [page, setPage] = useState(1);

  const [tokenHover, setTokenHover] = useState<string | null>(null);
  const [tokenDrill, setTokenDrill] = useState<BilledCategory | null>(null);
  const [ioHover, setIoHover] = useState<string | null>(null);
  const [timeHover, setTimeHover] = useState<string | null>(null);
  const [timeDrill, setTimeDrill] = useState<'llm' | 'tools' | 'other' | null>(null);

  const filteredSessions = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    const list = data.sessions.filter((s) => {
      if (coverage === 'active' && s.archived) return false;
      if (coverage === 'archived' && !s.archived) return false;
      if (selectedDay && !s.days.includes(selectedDay)) return false;
      if (selectedProject && s.project !== selectedProject) return false;
      if (selectedPick) {
        if (selectedPick.kind === 'skill' && !s.skillNames.includes(selectedPick.name)) return false;
        if (selectedPick.kind === 'tool' && !s.toolNames.includes(selectedPick.name)) return false;
        if (selectedPick.kind === 'cmd' && !s.cmdNames.includes(selectedPick.name)) return false;
      }
      if (
        q &&
        !s.title.toLowerCase().includes(q) &&
        !s.lastUser.toLowerCase().includes(q) &&
        !s.project.toLowerCase().includes(q) &&
        !s.id.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });

    if (sort === 'tokens') return [...list].sort((a, b) => b.billedTokens - a.billedTokens);
    if (sort === 'context') return [...list].sort((a, b) => b.currentPromptTokens - a.currentPromptTokens);
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
  }, [data, search, coverage, selectedDay, selectedProject, selectedPick, sort]);

  const totalPages = Math.max(1, Math.ceil(filteredSessions.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageSessions = filteredSessions.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const heatmapDays = useMemo(() => {
    if (!data) return [];
    return data.heatmap && data.heatmap.length > 0 ? data.heatmap : data.heatmap56 || [];
  }, [data]);

  // Organize dynamic Monday-aligned history (16..52 weeks) into weekly columns with bottom month labels
  const heatCols = useMemo(() => {
    if (heatmapDays.length === 0) return [];
    const cols: Array<{ monthLabel: string; days: InsightsDailyPoint[] }> = [];
    let lastLabeledCol = -10;
    for (let i = 0; i < heatmapDays.length; i += 7) {
      const wIdx = Math.floor(i / 7);
      const slice = heatmapDays.slice(i, i + 7);
      const firstOfMonth = slice.find((d) => d.day.endsWith('-01'));
      let monthLabel = '';
      if (firstOfMonth) {
        if (wIdx - lastLabeledCol >= 3) {
          monthLabel = `${Number(firstOfMonth.day.slice(5, 7))}月`;
          lastLabeledCol = wIdx;
        }
      } else if (wIdx === 0 && slice[0]) {
        const nextSlice = heatmapDays.slice(7, 21);
        const monthChangeSoon = nextSlice.some((d) => d.day.endsWith('-01'));
        if (!monthChangeSoon) {
          monthLabel = `${Number(slice[0].day.slice(5, 7))}月`;
          lastLabeledCol = wIdx;
        }
      }
      cols.push({ monthLabel, days: slice });
    }
    return cols;
  }, [heatmapDays]);

  const activeHeatDays = useMemo(
    () => heatmapDays.filter((d) => d.billedTokens > 0 || d.sessions > 0).length,
    [heatmapDays],
  );

  const maxHeat = useMemo(() => {
    if (heatmapDays.length === 0) return 0;
    return Math.max(
      0,
      ...heatmapDays.map((d) => (heatMetric === 'tokens' ? d.billedTokens : d.sessions)),
    );
  }, [heatmapDays, heatMetric]);

  // Scroll calendar heatmap to the newest (rightmost) weeks on open/span change and stay pinned across resize
  useEffect(() => {
    if (chartTab !== 'heatmap') return;
    const sc = heatScrollRef.current;
    if (!sc) return;
    let pinnedRight = true;
    const pinToRight = () => {
      sc.scrollLeft = sc.scrollWidth;
    };
    const raf = requestAnimationFrame(pinToRight);
    const onScroll = () => {
      pinnedRight = sc.scrollWidth - (sc.scrollLeft + sc.clientWidth) <= 12;
    };
    sc.addEventListener('scroll', onScroll, { passive: true });
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (pinnedRight) pinToRight();
          })
        : null;
    ro?.observe(sc);
    return () => {
      cancelAnimationFrame(raf);
      sc.removeEventListener('scroll', onScroll);
      ro?.disconnect();
    };
  }, [chartTab, heatCols.length]);

  const heatLevel = (val: number): number => {
    if (val <= 0 || maxHeat <= 0) return 0;
    const ratio = val / maxHeat;
    if (ratio >= 0.75) return 4;
    if (ratio >= 0.45) return 3;
    if (ratio >= 0.2) return 2;
    return 1;
  };

  if (loading && !data) {
    return (
      <div className="lc-ov">
        <div className="lc-ov-kpis">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="lc-ov-kpi" style={{ height: 68 }}>
              <div className="lc-skel" style={{ width: '50%', height: 10 }} />
              <div className="lc-skel" style={{ width: '40%', height: 18, marginTop: 6 }} />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (!data) return <div className="lc-empty">暂无跨会话洞察数据</div>;

  const k = data.kpis;
  const hostConvId = currentHostConversationId();
  const trendPoints = data.trend && data.trend.length > 0 ? data.trend : data.daily7;
  const trendUnit = data.trendUnit || 'day';

  const trendTitle = chartTab === 'heatmap' ? '活跃热力图' : '消耗趋势';

  const sortedTokenSlices = [...data.tokenBreakdown]
    .filter((b) => b.value > 0)
    .sort((a, b) => b.value - a.value);
  const tokenTotal = sortedTokenSlices.reduce((a, b) => a + b.value, 0);

  const ioRawTotal = (k.inputTokens || 0) + (k.cacheReadTokens || 0) + (k.outputTokens || 0);
  const ioTotal = Math.max(1, ioRawTotal);
  const ioParts = [
    { key: 'input', label: '输入', detail: '新输入（未命中 Cache）', value: k.inputTokens || 0, color: 'var(--color-blue-500)' },
    { key: 'cache', label: 'Cache', detail: 'Cache 命中读取', value: k.cacheReadTokens || 0, color: 'var(--color-green-500)' },
    { key: 'output', label: '输出', detail: '模型生成输出', value: k.outputTokens || 0, color: 'var(--color-amber-500)' },
  ];

  const sortedTimingSlices = [
    { key: 'llm' as const, label: t('timing.llm'), shortLabel: locale === 'zh' ? TIMING_SHORT_ZH.llm : 'Model', color: TIMING_COLOR.llm, value: data.timing.llmMs },
    { key: 'tools' as const, label: t('timing.tools'), shortLabel: locale === 'zh' ? TIMING_SHORT_ZH.tools : 'Tools', color: TIMING_COLOR.tools, value: data.timing.toolBusyMs },
    { key: 'other' as const, label: t('timing.other'), shortLabel: locale === 'zh' ? TIMING_SHORT_ZH.other : 'Overhead', color: TIMING_COLOR.other, value: data.timing.overheadMs },
  ]
    .filter((s) => s.value > 0)
    .sort((a, b) => b.value - a.value);

  const rangeText =
    preset === 'all' || data.range.from === '2000-01-01'
      ? '全部时间'
      : data.range.from === data.range.to
        ? data.range.from
        : `${data.range.from} → ${data.range.to}`;

  const toolTokenTotal = Math.max(1, (data.toolTokenTally || []).reduce((a, b) => a + (b.tokens || 0), 0));
  const skillTokenTotal = Math.max(1, (data.skillTokenTally || []).reduce((a, b) => a + (b.tokens || 0), 0));
  const modelTimeTotal = Math.max(1, (data.models || []).reduce((a, b) => a + b.llmMs, 0));
  const cmdDurTotal = Math.max(1, (data.cmdDurationTally || []).reduce((a, b) => a + (b.durationMs || 0), 0));

  return (
    <div className="lc-ov">
      {/* Aligned 2-row Header */}
      <div className="lc-ov-head">
        <div className="lc-ov-head-top">
          <h2 className="lc-ov-title">{t('insights.title')}</h2>
          <div className="lc-ov-head-right">
            <span className="lc-ov-pill">
              {data.backfill.running ? '索引中…' : '已索引'} {data.backfill.indexed}/{data.backfill.total}
            </span>
            <button type="button" className="lc-icon-btn" onClick={onRefresh} title={t('nav.refresh')}>
              <IconRefresh />
            </button>
          </div>
        </div>

        <div className="lc-ov-head-bar">
          <div className="lc-gran lc-gran-inline">
            {(['today', '7d', '30d', 'all'] as const).map((p) => (
              <button
                key={p}
                type="button"
                className={`lc-gran-btn ${preset === p ? 'lc-gran-on' : ''}`}
                onClick={() => {
                  setSelectedDay(null);
                  setSelectedProject(null);
                  setSelectedPick(null);
                  setTokenDrill(null);
                  setTimeDrill(null);
                  setHoverHeat(null);
                  setPage(1);
                  onPresetChange(p);
                }}
              >
                {t(`insights.${p}` as Parameters<typeof t>[0])}
              </button>
            ))}
          </div>
          <span className="lc-ov-pill">{rangeText}</span>
        </div>
      </div>

      {/* Band 1: Left-aligned 6 KPIs | Merged Dual-Axis Trend & 8-Week Heatmap Card */}
      <div className="lc-ov-first">
        <div className="lc-ov-kpis">
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.sessions')}</span>
            <span className="lc-ov-kpi-val">{fmtNum(k.sessions)}</span>
            <span className="lc-ov-kpi-sub">
              活跃 {k.activeSessions} · 归档 {k.archivedSessions}
            </span>
          </div>
          <div
            className="lc-ov-kpi"
            title={`总消耗 ${fmtNum(k.billedTokens)} tok（新输入 ${fmtNum(k.inputTokens)} + Cache ${fmtNum(k.cacheReadTokens)} + 输出 ${fmtNum(k.outputTokens)}）`}
          >
            <span className="lc-ov-kpi-label">{t('insights.billed')}</span>
            <span className="lc-ov-kpi-val">{fmtCompact(k.billedTokens)}</span>
            <span className="lc-ov-kpi-sub">{fmtNum(k.totalTurns)} 轮对话</span>
          </div>
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.cacheHit')}</span>
            <span
              className="lc-ov-kpi-val"
              style={{
                color:
                  k.cacheHitRate >= 0.6
                    ? 'var(--lc-success)'
                    : k.cacheHitRate >= 0.3
                      ? 'var(--lc-fg)'
                      : 'var(--lc-warn)',
              }}
            >
              {fmtPct(k.cacheHitRate * 100)}
            </span>
            <span className="lc-ov-kpi-sub">{fmtNum(k.llmCalls)} 次请求</span>
          </div>
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.toolCalls')}</span>
            <span className="lc-ov-kpi-val">{fmtCompact(k.toolCalls)}</span>
            <span className="lc-ov-kpi-sub">{fmtDuration(k.toolBusyMs)}</span>
          </div>
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.activeTime')}</span>
            <span className="lc-ov-kpi-val">{fmtDuration(k.activeMs)}</span>
            <span className="lc-ov-kpi-sub">{data.timing.tps > 0 ? `${data.timing.tps} tok/s` : '—'}</span>
          </div>
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.compactions')}</span>
            <span className="lc-ov-kpi-val">{fmtNum(k.compactions)}</span>
            <span className="lc-ov-kpi-sub">次压缩</span>
          </div>
        </div>

        {/* Unified Trend (ECharts Dual-Axis) & Dynamic Calendar Heatmap Card (fixed 204px body, zero height jump) */}
        <Card
          title={trendTitle}
          right={
            <div className="lc-ov-chart-ctl">
              <div className="lc-gran">
                <button
                  type="button"
                  className={`lc-gran-btn ${chartTab === 'trend' ? 'lc-gran-on' : ''}`}
                  onClick={() => setChartTab('trend')}
                >
                  消耗趋势
                </button>
                <button
                  type="button"
                  className={`lc-gran-btn ${chartTab === 'heatmap' ? 'lc-gran-on' : ''}`}
                  onClick={() => {
                    setChartTab('heatmap');
                    setHoverHeat(null);
                  }}
                >
                  热力图
                </button>
              </div>
            </div>
          }
        >
          <div className="lc-ov-chart-body">
            {chartTab === 'trend' ? (
              <InsightsTrendChart
                points={trendPoints}
                unit={trendUnit}
                selectedDay={selectedDay}
                onSelectDay={(day) => {
                  setSelectedDay((prev) => (prev === day ? null : day));
                  setPage(1);
                }}
              />
            ) : (
              <div ref={heatBoxRef} className="lc-heat-wrap" onMouseLeave={() => setHoverHeat(null)}>
                <div
                  ref={heatScrollRef}
                  className="lc-heat-scroll"
                  onScroll={() => setHoverHeat(null)}
                >
                  <div className="lc-heat-inner">
                    <div className="lc-heat-cols">
                      {heatCols.map((col, wIdx) => (
                        <div key={wIdx} className="lc-heat-col">
                          {col.days.map((d) => {
                            const v = heatMetric === 'tokens' ? d.billedTokens : d.sessions;
                            const lv = heatLevel(v);
                            const on = selectedDay === d.day;
                            const inRange =
                              preset === 'all' || (d.day >= data.range.from && d.day <= data.range.to);
                            const showTip = (ev: React.MouseEvent<HTMLButtonElement>) => {
                              const box = heatBoxRef.current?.getBoundingClientRect();
                              const cell = ev.currentTarget.getBoundingClientRect();
                              if (!box) return;
                              const tipW = Math.min(216, Math.max(120, box.width - 16));
                              const centerX = cell.left - box.left + cell.width / 2;
                              const left = Math.max(8, Math.min(centerX - tipW / 2, box.width - tipW - 8));
                              const topY = cell.top - box.top;
                              const below = topY < 66;
                              setHoverHeat({
                                day: d,
                                inRange,
                                left,
                                top: below ? cell.bottom - box.top + 6 : topY - 6,
                                below,
                              });
                            };
                            return (
                              <button
                                key={d.day}
                                type="button"
                                className={`lc-heat-cell lc-heat-${lv} ${on ? 'lc-heat-on' : ''} ${inRange ? '' : 'lc-heat-out'}`}
                                onMouseEnter={showTip}
                                onClick={() => {
                                  if (!inRange) return;
                                  setSelectedDay(on ? null : d.day);
                                  setPage(1);
                                }}
                              />
                            );
                          })}
                          <span className="lc-heat-mon">{col.monthLabel}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {hoverHeat ? (
                  <div
                    className={`lc-heat-tip ${hoverHeat.below ? 'below' : ''}`}
                    style={{ left: hoverHeat.left, top: hoverHeat.top }}
                  >
                    <div className="lc-heat-tip-title">{hoverHeat.day.day}</div>
                    <div>
                      消耗 <b>{fmtCompact(hoverHeat.day.billedTokens)}</b> · {hoverHeat.day.sessions} 会话 ·{' '}
                      {hoverHeat.day.turns} 次请求
                    </div>
                    {!hoverHeat.inRange ? (
                      <div className="lc-heat-tip-note">不在当前时间范围内（切至「全部」可筛选）</div>
                    ) : null}
                  </div>
                ) : null}

                <div className="lc-heat-foot">
                  <div className="lc-heat-foot-left">
                    <div className="lc-gran">
                      <button
                        type="button"
                        className={`lc-gran-btn ${heatMetric === 'tokens' ? 'lc-gran-on' : ''}`}
                        onClick={() => setHeatMetric('tokens')}
                      >
                        Tokens
                      </button>
                      <button
                        type="button"
                        className={`lc-gran-btn ${heatMetric === 'sessions' ? 'lc-gran-on' : ''}`}
                        onClick={() => setHeatMetric('sessions')}
                      >
                        会话数
                      </button>
                    </div>
                    <span className="lc-heat-meta">
                      活跃 {activeHeatDays} 天
                      {maxHeat > 0 ? ` · 峰值 ${heatMetric === 'tokens' ? fmtCompact(maxHeat) : maxHeat}` : ''}
                    </span>
                  </div>
                  <div className="lc-heat-legend">
                    <span>少</span>
                    {[0, 1, 2, 3, 4].map((lv) => (
                      <i key={lv} className={`lc-heat-${lv}`} />
                    ))}
                    <span>多</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </Card>
      </div>

      {/* Band 2: Balanced 2-Column Stats — Left: Token Sources Donut | Right: Billing Split + Timing Stats */}
      <div className="lc-ov-stats">
        <Card
          title={t('tokens.sources')}
          icon={<IconPie />}
          right={<span className="lc-card-sub">点击分类下钻明细</span>}
        >
          <div className="lc-donut-row">
            <Donut
              slices={sortedTokenSlices.map((b) => ({
                key: b.key,
                color: RING_COLOR[b.key],
                value: b.value,
                label: ringLabelOf(locale, b.key),
                shortLabel: locale === 'zh' ? RING_SHORT_ZH[b.key] : ringLabelOf(locale, b.key),
                formatted: fmtCompact(b.value),
              }))}
              size={104}
              centerBold={fmtCompact(tokenTotal)}
              centerSub={t('tokens.billed')}
              hoverKey={tokenHover}
              onHoverKey={setTokenHover}
              activeKey={tokenDrill}
              onSelectKey={(kSel) => {
                const cat = kSel as BilledCategory;
                setTokenDrill((prev) => (prev === cat ? null : cat));
              }}
            />
            <SliceList
              items={sortedTokenSlices.map((b) => ({
                key: b.key,
                label: ringLabelOf(locale, b.key),
                color: RING_COLOR[b.key],
                value: b.value,
                formatted: fmtCompact(b.value),
              }))}
              total={tokenTotal}
              hoverKey={tokenHover}
              onHoverKey={setTokenHover}
              activeKey={tokenDrill}
              onSelectKey={(kSel) => {
                const cat = kSel as BilledCategory;
                setTokenDrill((prev) => (prev === cat ? null : cat));
              }}
            />
          </div>

          {/* Interactive Token Drilldown Drawer */}
          {tokenDrill ? (
            <div className="lc-drill-panel">
              <div className="lc-drill-head">
                <span className="lc-sl-dot" style={{ background: RING_COLOR[tokenDrill] }} />
                <strong>{ringLabelOf(locale, tokenDrill)} · 细项占比</strong>
                <button type="button" className="lc-drill-close" onClick={() => setTokenDrill(null)}>
                  收起 ×
                </button>
              </div>
              {tokenDrill === 'toolCalls' && (data.toolTokenTally || []).length > 0 ? (
                <div className="lc-drill-list">
                  {data.toolTokenTally.slice(0, 8).map((item) => {
                    const pct = ((item.tokens || 0) / toolTokenTotal) * 100;
                    return (
                      <button
                        key={item.name}
                        type="button"
                        className="lc-drill-row"
                        title="点击按此工具筛选下方会话"
                        onClick={() => {
                          setSelectedPick({ kind: 'tool', name: item.name });
                          setPage(1);
                        }}
                      >
                        <span className="lc-drill-name mono">{item.name}</span>
                        <span className="lc-drill-bar-wrap">
                          <span
                            className="lc-drill-bar"
                            style={{ width: `${Math.max(3, pct).toFixed(1)}%`, background: RING_COLOR.toolCalls }}
                          />
                        </span>
                        <span className="lc-drill-val">
                          {fmtCompact(item.tokens || 0)} · {fmtPct(pct, 0)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : tokenDrill === 'skill' && (data.skillTokenTally || []).length > 0 ? (
                <div className="lc-drill-list">
                  {data.skillTokenTally.slice(0, 8).map((item) => {
                    const pct = ((item.tokens || 0) / skillTokenTotal) * 100;
                    return (
                      <button
                        key={item.name}
                        type="button"
                        className="lc-drill-row"
                        title="点击按此 Skill 筛选下方会话"
                        onClick={() => {
                          setSelectedPick({ kind: 'skill', name: item.name });
                          setPage(1);
                        }}
                      >
                        <span className="lc-drill-name mono">{item.name}</span>
                        <span className="lc-drill-bar-wrap">
                          <span
                            className="lc-drill-bar"
                            style={{ width: `${Math.max(3, pct).toFixed(1)}%`, background: RING_COLOR.skill }}
                          />
                        </span>
                        <span className="lc-drill-val">
                          {fmtCompact(item.tokens || 0)} · {fmtPct(pct, 0)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (data.categoryTopSessions?.[tokenDrill] || []).length > 0 ? (
                <div className="lc-drill-list">
                  {data.categoryTopSessions[tokenDrill]!.map((sess) => {
                    const catVal = Math.max(1, sortedTokenSlices.find((x) => x.key === tokenDrill)?.value || 1);
                    const pct = (sess.tokens / catVal) * 100;
                    return (
                      <button
                        key={sess.id}
                        type="button"
                        className="lc-drill-row"
                        title={`点击查看「${sess.title}」上下文`}
                        onClick={() => onInspectSession(sess.id)}
                      >
                        <span className="lc-drill-name">{sess.title}</span>
                        <span className="lc-drill-bar-wrap">
                          <span
                            className="lc-drill-bar"
                            style={{ width: `${Math.max(3, pct).toFixed(1)}%`, background: RING_COLOR[tokenDrill] }}
                          />
                        </span>
                        <span className="lc-drill-val">
                          {fmtCompact(sess.tokens)} · {fmtPct(pct, 0)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="lc-card-sub">当前时间范围内暂无更细粒度的下钻数据</div>
              )}
            </div>
          ) : null}
        </Card>

        <div className="lc-ov-stats-col">
          <Card
            title={t('tokens.billing')}
            right={<span className="lc-card-sub">合计 {fmtCompact(ioRawTotal)}</span>}
          >
            <div className="lc-io-strip">
              <div
                className="lc-io-bar"
                role="img"
                aria-label="输入与输出 Token 计费构成"
                onMouseLeave={() => setIoHover(null)}
              >
                {ioParts
                  .filter((p) => p.value > 0)
                  .map((p) => (
                    <span
                      key={p.key}
                      className={ioHover !== null && ioHover !== p.key ? 'dim' : ioHover === p.key ? 'on' : ''}
                      style={{
                        width: `${Math.max(1, (p.value / ioTotal) * 100).toFixed(2)}%`,
                        background: p.color,
                      }}
                      title={`${p.detail}: ${fmtNum(p.value)} tokens (${fmtPct((p.value / ioTotal) * 100)})`}
                      onMouseEnter={() => setIoHover(p.key)}
                    />
                  ))}
              </div>
              <div className="lc-io-legend" onMouseLeave={() => setIoHover(null)}>
                {ioParts.map((p) => {
                  const on = ioHover === p.key;
                  const dim = ioHover !== null && ioHover !== p.key;
                  return (
                    <span
                      key={p.key}
                      className={`lc-io-item ${on ? 'on' : ''} ${dim ? 'dim' : ''}`}
                      title={`${p.detail}: ${fmtNum(p.value)} tokens (${fmtPct((p.value / ioTotal) * 100)})`}
                      onMouseEnter={() => setIoHover(p.key)}
                    >
                      <i style={{ background: p.color }} />
                      <span>{p.label}</span>
                      <b>{fmtCompact(p.value)}</b>
                      <em>{fmtPct((p.value / ioTotal) * 100, 1)}</em>
                    </span>
                  );
                })}
              </div>
            </div>
          </Card>

          <Card
            title={t('time.title')}
            icon={<IconClock />}
            right={<span className="lc-card-sub">点击分类下钻明细</span>}
          >
            <div className="lc-donut-row">
              <Donut
                slices={sortedTimingSlices.map((s) => ({
                  ...s,
                  formatted: fmtDuration(s.value),
                }))}
                size={100}
                centerBold={fmtDuration(data.timing.activeMs)}
                centerSub={t('time.active')}
                hoverKey={timeHover}
                onHoverKey={setTimeHover}
                activeKey={timeDrill}
                onSelectKey={(kSel) => {
                  const tk = kSel as 'llm' | 'tools' | 'other';
                  setTimeDrill((prev) => (prev === tk ? null : tk));
                }}
              />
              <SliceList
                items={sortedTimingSlices.map((s) => ({ ...s, formatted: fmtDuration(s.value) }))}
                total={data.timing.activeMs}
                hoverKey={timeHover}
                onHoverKey={setTimeHover}
                activeKey={timeDrill}
                onSelectKey={(kSel) => {
                  const tk = kSel as 'llm' | 'tools' | 'other';
                  setTimeDrill((prev) => (prev === tk ? null : tk));
                }}
              />
            </div>

          {/* Interactive Timing Drilldown Drawer */}
          {timeDrill ? (
            <div className="lc-drill-panel">
              <div className="lc-drill-head">
                <span className="lc-sl-dot" style={{ background: TIMING_COLOR[timeDrill] }} />
                <strong>
                  {timeDrill === 'llm'
                    ? '各模型推理耗时与速率'
                    : timeDrill === 'tools'
                      ? '命令与工具执行分布'
                      : '调度与等待开销说明'}
                </strong>
                <button type="button" className="lc-drill-close" onClick={() => setTimeDrill(null)}>
                  收起 ×
                </button>
              </div>
              {timeDrill === 'llm' && (data.models || []).length > 0 ? (
                <div className="lc-drill-list">
                  {data.models.slice(0, 8).map((m) => {
                    const pct = (m.llmMs / modelTimeTotal) * 100;
                    return (
                      <div key={m.model} className="lc-drill-row static" title={m.model}>
                        <span className="lc-drill-name mono">{m.shortName}</span>
                        <span className="lc-drill-bar-wrap">
                          <span
                            className="lc-drill-bar"
                            style={{ width: `${Math.max(3, pct).toFixed(1)}%`, background: TIMING_COLOR.llm }}
                          />
                        </span>
                        <span className="lc-drill-val">
                          {fmtDuration(m.llmMs)}
                          {m.tps > 0 ? ` · ${m.tps} tok/s` : ` · ${m.calls} 次`}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : timeDrill === 'tools' ? (
                (data.cmdDurationTally || []).some((c) => (c.durationMs || 0) > 0) ? (
                  <div className="lc-drill-list">
                    {data.cmdDurationTally
                      .filter((c) => (c.durationMs || 0) > 0)
                      .slice(0, 8)
                      .map((c) => {
                        const pct = ((c.durationMs || 0) / cmdDurTotal) * 100;
                        return (
                          <button
                            key={c.name}
                            type="button"
                            className="lc-drill-row"
                            title="点击按此命令筛选下方会话"
                            onClick={() => {
                              setSelectedPick({ kind: 'cmd', name: c.name });
                              setPage(1);
                            }}
                          >
                            <span className="lc-drill-name mono">{c.name}</span>
                            <span className="lc-drill-bar-wrap">
                              <span
                                className="lc-drill-bar"
                                style={{ width: `${Math.max(3, pct).toFixed(1)}%`, background: TIMING_COLOR.tools }}
                              />
                            </span>
                            <span className="lc-drill-val">
                              {fmtDuration(c.durationMs || 0)} · {c.count} 次
                            </span>
                          </button>
                        );
                      })}
                  </div>
                ) : data.tools.length > 0 ? (
                  <div className="lc-drill-list">
                    {data.tools.slice(0, 6).map((tl) => {
                      const maxC = Math.max(1, data.tools[0]?.count || 1);
                      return (
                        <button
                          key={tl.name}
                          type="button"
                          className="lc-drill-row"
                          onClick={() => {
                            setSelectedPick({ kind: 'tool', name: tl.name });
                            setPage(1);
                          }}
                        >
                          <span className="lc-drill-name mono">{tl.name}</span>
                          <span className="lc-drill-bar-wrap">
                            <span
                              className="lc-drill-bar"
                              style={{ width: `${Math.max(4, (tl.count / maxC) * 100).toFixed(1)}%`, background: TIMING_COLOR.tools }}
                            />
                          </span>
                          <span className="lc-drill-val">{tl.count} 次</span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="lc-card-sub">当前时间范围内暂无工具执行记录</div>
                )
              ) : (
                <div className="lc-card-sub">
                  活跃总耗时 {fmtDuration(data.timing.activeMs)} · 已剔除空闲等待 {fmtDuration(data.timing.idleCarvedMs)} ·
                  共 {fmtNum(data.timing.llmCalls)} 次模型调用、{fmtNum(data.timing.toolCalls)} 次工具调用
                </div>
              )}
            </div>
          ) : null}
          </Card>
        </div>
      </div>

      {/* Band 3: 4 Auto-Sizing Tally Tiles (shrink cleanly to content, scroll only past max-height) */}
      <div className="lc-ov-tiles">
        <TallyTile
          title={t('insights.projects')}
          rows={data.projects}
          selected={selectedProject}
          onPick={(name) => {
            setSelectedProject(selectedProject === name ? null : name);
            setPage(1);
          }}
          valueOf={(r) => r.tokens || 0}
          formatRight={(r) => `${fmtCompact(r.tokens || 0)} · ${r.sessions} 会话`}
        />
        <TallyTile
          title={t('insights.skills')}
          rows={data.skills}
          selected={selectedPick?.kind === 'skill' ? selectedPick.name : null}
          onPick={(name) => {
            setSelectedPick(selectedPick?.kind === 'skill' && selectedPick.name === name ? null : { kind: 'skill', name });
            setPage(1);
          }}
          valueOf={(r) => r.count}
          formatRight={(r) => `${r.count} 次`}
        />
        <TallyTile
          title={t('insights.tools')}
          rows={data.tools}
          selected={selectedPick?.kind === 'tool' ? selectedPick.name : null}
          onPick={(name) => {
            setSelectedPick(selectedPick?.kind === 'tool' && selectedPick.name === name ? null : { kind: 'tool', name });
            setPage(1);
          }}
          valueOf={(r) => r.count}
          formatRight={(r) => `${r.count} 次`}
        />
        <TallyTile
          title={t('insights.commands')}
          rows={data.commands}
          selected={selectedPick?.kind === 'cmd' ? selectedPick.name : null}
          onPick={(name) => {
            setSelectedPick(selectedPick?.kind === 'cmd' && selectedPick.name === name ? null : { kind: 'cmd', name });
            setPage(1);
          }}
          valueOf={(r) => r.count}
          formatRight={(r) => `${r.count} 次`}
        />
      </div>

      {/* Band 4: Stable-Header Session List (button-triggered navigation, zero header layout shift) */}
      <Card>
        <div className="lc-ov-list-head">
          <div className="lc-ov-list-row1">
            <div className="lc-ov-list-title-wrap">
              <b style={{ fontSize: 13 }}>{t('insights.sessionList')}</b>
              <span className="lc-ov-pill">{filteredSessions.length}</span>
            </div>
            <div className="lc-gran lc-gran-inline">
              {([
                ['recent', t('insights.sortRecent')],
                ['tokens', t('insights.sortTokens')],
                ['context', t('insights.sortContext')],
              ] as const).map(([kSort, lbl]) => (
                <button
                  key={kSort}
                  type="button"
                  className={`lc-gran-btn ${sort === kSort ? 'lc-gran-on' : ''}`}
                  onClick={() => setSort(kSort)}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="lc-ov-list-row2">
            <SearchBox
              value={search}
              onChange={(v) => {
                setSearch(v);
                setPage(1);
              }}
              placeholder={t('insights.searchPlaceholder')}
              className="lc-ov-search"
            />
            <select
              className="lc-br-pick"
              value={coverage}
              onChange={(e) => {
                setCoverage(e.target.value as 'all' | 'active' | 'archived');
                setPage(1);
              }}
            >
              <option value="all">{t('insights.allSessions')}</option>
              <option value="active">{t('insights.activeOnly')}</option>
              <option value="archived">{t('insights.archivedOnly')}</option>
            </select>
          </div>
        </div>

        {/* Dedicated active cross-chart filter row (never pushes header controls around) */}
        {(() => {
          const projectHiddenFromPills =
            Boolean(selectedProject) &&
            (data.projects.length <= 1 || !data.projects.slice(0, 10).some((p) => p.name === selectedProject));
          if (!selectedDay && !selectedPick && !projectHiddenFromPills) return null;
          return (
            <div className="lc-ov-active-filters">
              <span className="lc-card-sub" style={{ marginLeft: 0 }}>已筛选：</span>
              {selectedDay ? (
                <button type="button" className="lc-ov-day-chip" onClick={() => setSelectedDay(null)}>
                  日期 {selectedDay} ×
                </button>
              ) : null}
              {projectHiddenFromPills ? (
                <button type="button" className="lc-ov-day-chip" onClick={() => setSelectedProject(null)}>
                  项目 {selectedProject} ×
                </button>
              ) : null}
              {selectedPick ? (
                <button type="button" className="lc-ov-day-chip" onClick={() => setSelectedPick(null)}>
                  {selectedPick.kind === 'skill' ? 'Skill' : selectedPick.kind === 'tool' ? '工具' : '命令'}{' '}
                  {selectedPick.name} ×
                </button>
              ) : null}
            </div>
          );
        })()}

        {/* Project Filter Chips (click highlights in place without altering header layout) */}
        {data.projects.length > 1 ? (
          <div className="lc-ov-groups">
            <button
              type="button"
              className={`lc-ov-chip ${selectedProject === null ? 'lc-ov-chip-on' : ''}`}
              onClick={() => {
                setSelectedProject(null);
                setPage(1);
              }}
            >
              全部 <span>{data.sessions.length}</span>
            </button>
            {data.projects.slice(0, 10).map((p) => (
              <button
                key={p.name}
                type="button"
                className={`lc-ov-chip ${selectedProject === p.name ? 'lc-ov-chip-on' : ''}`}
                title={p.path || p.name}
                onClick={() => {
                  setSelectedProject(selectedProject === p.name ? null : p.name);
                  setPage(1);
                }}
              >
                {p.name} <span>{p.sessions}</span>
              </button>
            ))}
          </div>
        ) : null}

        {pageSessions.length === 0 ? (
          <div className="lc-empty">—</div>
        ) : (
          <div className="lc-ov-grid">
            {pageSessions.map((s) => {
              const isHost = Boolean(hostConvId && s.id === hostConvId);
              return (
                <div
                  key={s.id}
                  className={`lc-ov-session ${s.isCurrent ? 'lc-ov-session-cur' : ''}`}
                >
                  <div className="lc-ov-session-head">
                    {s.running ? <span className="lc-live-dot" style={{ marginTop: 5 }} /> : null}
                    <span className="lc-ov-session-title">{s.title}</span>
                    {s.isCurrent ? (
                      <span className="lc-br-tag" style={{ color: 'var(--color-blue-500)' }}>
                        当前
                      </span>
                    ) : null}
                    {s.archived ? <span className="lc-br-tag">已归档</span> : null}
                  </div>

                  <div className="lc-ov-session-body">
                    <Donut
                      slices={partsOf(s.breakdown).map((p) => ({
                        key: p.key,
                        color: p.color,
                        value: p.value,
                        label: catLabelOf(locale, p.key as Parameters<typeof catLabelOf>[1]),
                      }))}
                      size={62}
                      centerBold={fmtCompact(s.currentPromptTokens)}
                      centerSub={fmtPct(s.occupancyPct, 0)}
                    />
                    <div className="lc-ov-session-meta">
                      <div>
                        <b style={{ color: 'var(--lc-fg)' }}>{s.shortModel}</b> · {fmtRelativeTime(s.updatedAt, locale)}
                      </div>
                      <div>
                        {s.turns} 轮 · {s.steps} 步 · 命中 {fmtPct(s.cacheHitRate * 100)}
                      </div>
                      <div
                        title={`新输入 ${fmtNum(s.inputTokens)} + Cache ${fmtNum(s.cacheReadTokens)} + 输出 ${fmtNum(s.outputTokens)}`}
                      >
                        消耗 <b style={{ color: 'var(--lc-fg)' }}>{fmtCompact(s.billedTokens)}</b>（入{' '}
                        {fmtCompact(s.inputTokens + s.cacheReadTokens)} / 出 {fmtCompact(s.outputTokens)}）
                      </div>
                      <div className="lc-ov-session-tags">
                        <span className="lc-proj-tag" title={s.projectPath || s.project}>
                          {s.project}
                        </span>
                        <span className="spacer" />
                        <button
                          type="button"
                          className="lc-pill-btn"
                          style={{ padding: '1px 7px', fontSize: 10 }}
                          onClick={() => onInspectSession(s.id)}
                        >
                          {s.isCurrent ? '查看总览' : '查看上下文'}
                        </button>
                        {!isHost ? (
                          <button
                            type="button"
                            className="lc-pill-btn muted"
                            style={{ padding: '1px 7px', fontSize: 10 }}
                            onClick={() => {
                              if (!openHostConversation(s.id)) {
                                onToast('打开会话需在 Antigravity 桌面端中运行');
                              }
                            }}
                          >
                            {t('fleet.openConv')}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  {s.lastUser ? <div className="lc-ov-session-last">{s.lastUser}</div> : null}
                </div>
              );
            })}
          </div>
        )}

        {totalPages > 1 ? (
          <div className="lc-ov-pager">
            <button
              type="button"
              className="lc-gran-btn"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              ‹ 上一页
            </button>
            <span>
              第 {safePage} / {totalPages} 页
            </span>
            <button
              type="button"
              className="lc-gran-btn"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              下一页 ›
            </button>
          </div>
        ) : null}
      </Card>
    </div>
  );
}

function TallyTile(props: {
  title: string;
  rows: InsightsTallyRow[];
  selected: string | null;
  onPick: (name: string) => void;
  valueOf: (r: InsightsTallyRow) => number;
  formatRight: (r: InsightsTallyRow) => string;
}) {
  const { title, rows, selected, onPick, valueOf, formatRight } = props;
  const maxVal = Math.max(1, ...rows.map((r) => valueOf(r)));

  return (
    <Card
      title={title}
      right={<span className="lc-card-sub">{rows.length}</span>}
      className="lc-ov-tile"
    >
      <div className="lc-ov-tile-body">
        {rows.length === 0 ? (
          <div className="lc-empty">—</div>
        ) : (
          rows.map((r) => {
            const on = selected === r.name;
            const col = nameColor(r.name);
            const pct = Math.max(3, Math.round((valueOf(r) / maxVal) * 100));
            return (
              <button
                key={r.name}
                type="button"
                className={`lc-ov-tally ${on ? 'lc-ov-tally-on' : ''}`}
                title={r.path ? `${r.name}\n${r.path}` : r.description || r.name}
                onClick={() => onPick(r.name)}
              >
                <span className="lc-ov-tally-dot" style={{ background: col }} />
                <span className="lc-ov-tally-name">{r.name}</span>
                <span className="lc-ov-tally-n">{formatRight(r)}</span>
                <span
                  className="lc-ov-tally-bar"
                  style={{ width: `calc((100% - 12px) * ${(pct / 100).toFixed(3)})`, background: col }}
                />
              </button>
            );
          })
        )}
      </div>
    </Card>
  );
}
