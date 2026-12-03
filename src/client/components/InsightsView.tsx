import { useMemo, useState } from 'react';
import type { InsightsDailyPoint, InsightsPreset, InsightsSnapshot, InsightsTallyRow } from '../../shared/types.ts';
import { nameColor, partsOf, RING_COLOR, TIMING_COLOR } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtPct, fmtRelativeTime } from '../../shared/format.ts';
import { openHostConversation } from '../api.ts';
import { catLabelOf, makeT, ringLabelOf, type Locale } from '../i18n.ts';
import { Card, Donut, IconClock, IconPie, IconRefresh, SearchBox, SliceList } from './Primitives.tsx';

const PAGE_SIZE = 12;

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

  const [trendMetric, setTrendMetric] = useState<'tokens' | 'turns'>('tokens');
  const [hoverTrend, setHoverTrend] = useState<InsightsDailyPoint | null>(null);
  const [heatMetric, setHeatMetric] = useState<'tokens' | 'sessions'>('tokens');
  const [hoverHeat, setHoverHeat] = useState<InsightsDailyPoint | null>(null);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [selectedPick, setSelectedPick] = useState<{ kind: 'skill' | 'tool' | 'cmd'; name: string } | null>(null);
  const [search, setSearch] = useState('');
  const [coverage, setCoverage] = useState<'all' | 'active' | 'archived'>('all');
  const [sort, setSort] = useState<'recent' | 'tokens' | 'context'>('recent');
  const [page, setPage] = useState(1);
  const [tokenHover, setTokenHover] = useState<string | null>(null);
  const [timeHover, setTimeHover] = useState<string | null>(null);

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

  // Organize 56 days into 8 columns x 7 rows
  const heatCols = useMemo(() => {
    if (!data) return [];
    const cols: Array<{ monthLabel: string; days: typeof data.heatmap56 }> = [];
    for (let w = 0; w < 8; w++) {
      const slice = data.heatmap56.slice(w * 7, w * 7 + 7);
      const first = slice[0]?.day || '';
      const prevFirst = w > 0 ? data.heatmap56[(w - 1) * 7]?.day || '' : '';
      const mon = first.slice(5, 7);
      const prevMon = prevFirst.slice(5, 7);
      cols.push({
        monthLabel: w === 0 || mon !== prevMon ? first.slice(5, 10) : '',
        days: slice,
      });
    }
    return cols;
  }, [data]);

  const maxHeat = useMemo(() => {
    if (!data) return 0;
    return Math.max(
      0,
      ...data.heatmap56.map((d) => (heatMetric === 'tokens' ? d.billedTokens : d.sessions)),
    );
  }, [data, heatMetric]);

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
  const trendPoints = data.trend && data.trend.length > 0 ? data.trend : data.daily7;
  const trendUnit = data.trendUnit || 'day';
  const rawMaxTrendVal = Math.max(
    0,
    ...trendPoints.map((d) => (trendMetric === 'tokens' ? d.billedTokens : d.turns)),
  );
  const maxTrendVal = Math.max(1, rawMaxTrendVal);
  const showBarVals = trendPoints.length <= 8;
  const xStep = trendUnit === 'hour' ? 4 : trendPoints.length > 10 ? Math.ceil(trendPoints.length / 6) : 1;
  const lastXIdx = trendPoints.length - 1;
  const lastStepGap = xStep > 1 ? lastXIdx % xStep : xStep;

  const trendTitle =
    preset === 'today'
      ? '今日分时消耗趋势'
      : preset === '7d'
        ? '近 7 日消耗趋势'
        : preset === '30d'
          ? '近 30 日消耗趋势'
          : trendUnit === 'week'
            ? '历史消耗趋势 (按周)'
            : '历史消耗趋势 (按日)';

  // Sorted non-zero slices for Donut + compact SliceList
  const sortedTokenSlices = [...data.tokenBreakdown]
    .filter((b) => b.value > 0)
    .sort((a, b) => b.value - a.value);
  const tokenTotal = sortedTokenSlices.reduce((a, b) => a + b.value, 0);

  const ioTotal = Math.max(1, (k.inputTokens || 0) + (k.cacheReadTokens || 0) + (k.outputTokens || 0));
  const ioParts = [
    {
      key: 'input',
      label: '新输入',
      value: k.inputTokens || 0,
      color: 'var(--color-blue-500)',
    },
    {
      key: 'cache',
      label: 'Cache 读取',
      value: k.cacheReadTokens || 0,
      color: 'var(--color-green-500)',
    },
    {
      key: 'output',
      label: '输出',
      value: k.outputTokens || 0,
      color: 'var(--color-amber-500)',
    },
  ];

  const sortedTimingSlices = [
    { key: 'llm', label: t('timing.llm'), color: TIMING_COLOR.llm, value: data.timing.llmMs },
    { key: 'tools', label: t('timing.tools'), color: TIMING_COLOR.tools, value: data.timing.toolBusyMs },
    { key: 'other', label: t('timing.other'), color: TIMING_COLOR.other, value: data.timing.overheadMs },
  ]
    .filter((s) => s.value > 0)
    .sort((a, b) => b.value - a.value);

  const rangeText =
    preset === 'all' || data.range.from === '2000-01-01'
      ? '全部时间'
      : data.range.from === data.range.to
        ? data.range.from
        : `${data.range.from} → ${data.range.to}`;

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
                  setHoverTrend(null);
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

      {/* Band 1: 6 KPIs | Range-Aware Single-Metric Trend | 8-Week Heatmap */}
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
            <span className="lc-ov-kpi-val" style={{ color: 'var(--lc-success)' }}>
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

        {/* Range-Aware Single-Metric Trend Chart */}
        <Card
          title={trendTitle}
          right={
            <div className="lc-gran">
              <button
                type="button"
                className={`lc-gran-btn ${trendMetric === 'tokens' ? 'lc-gran-on' : ''}`}
                onClick={() => setTrendMetric('tokens')}
              >
                Tokens
              </button>
              <button
                type="button"
                className={`lc-gran-btn ${trendMetric === 'turns' ? 'lc-gran-on' : ''}`}
                onClick={() => setTrendMetric('turns')}
              >
                请求数
              </button>
            </div>
          }
        >
          <div className="lc-u7-plot" onMouseLeave={() => setHoverTrend(null)}>
            <div className="lc-u7-rail">
              <span style={{ top: '12%' }}>
                {rawMaxTrendVal === 0
                  ? ''
                  : trendMetric === 'tokens'
                    ? fmtCompact(rawMaxTrendVal)
                    : fmtNum(rawMaxTrendVal)}
              </span>
              <span style={{ top: '55%' }}>
                {rawMaxTrendVal >= 2
                  ? trendMetric === 'tokens'
                    ? fmtCompact(rawMaxTrendVal / 2)
                    : fmtNum(Math.round(rawMaxTrendVal / 2))
                  : ''}
              </span>
              <span style={{ top: '98%' }}>0</span>
            </div>
            <div className={`lc-u7-grid ${trendPoints.length > 14 ? 'dense' : ''}`}>
              {trendPoints.map((d, idx) => {
                const rawVal = trendMetric === 'tokens' ? d.billedTokens : d.turns;
                const h = rawVal > 0 ? Math.max(4, Math.round((rawVal / maxTrendVal) * 96)) : 2;
                const isSelected = trendUnit === 'day' && selectedDay === d.day;
                const isHovered = hoverTrend === d;
                const clickable = trendUnit === 'day';
                const lbl = d.label || d.day.slice(5);
                return (
                  <button
                    key={`${d.day}-${lbl}-${idx}`}
                    type="button"
                    className={`lc-u7-col ${clickable ? '' : 'static'} ${isSelected ? 'on' : ''} ${isHovered ? 'hover' : ''}`}
                    title={`${lbl}: ${fmtNum(d.billedTokens)} tok · ${d.turns} 次请求 · ${d.sessions} 会话`}
                    onMouseEnter={() => setHoverTrend(d)}
                    onClick={() => {
                      if (clickable) {
                        setSelectedDay(selectedDay === d.day ? null : d.day);
                        setPage(1);
                      }
                    }}
                  >
                    <div
                      className={`lc-u7-bar ${trendMetric === 'tokens' ? 'lc-u7-bar-tok' : 'lc-u7-bar-turns'} ${rawVal === 0 ? 'zero' : ''}`}
                      style={{ height: h }}
                    >
                      {showBarVals && rawVal > 0 ? (
                        <span className="lc-u7-val">
                          {trendMetric === 'tokens' ? fmtCompact(rawVal) : rawVal}
                        </span>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
            <div className={`lc-u7-days ${trendPoints.length > 14 ? 'dense' : ''}`}>
              {trendPoints.map((d, idx) => {
                const lbl = d.label || d.day.slice(5);
                const isLast = idx === lastXIdx;
                const suppressBeforeLast =
                  xStep > 1 && !isLast && lastStepGap > 0 && lastStepGap < Math.max(2, Math.ceil(xStep * 0.6)) && lastXIdx - idx === lastStepGap;
                const show =
                  xStep === 1 || idx === 0 || isLast || (idx % xStep === 0 && !suppressBeforeLast);
                return (
                  <span
                    key={`${d.day}-${lbl}-${idx}`}
                    className={`lc-u7-day ${isLast && xStep > 1 ? 'last' : ''}`}
                  >
                    {show ? (trendUnit === 'hour' ? lbl.slice(0, 2) : lbl) : ''}
                  </span>
                );
              })}
            </div>
          </div>
          <div className="lc-chart-hover">
            {hoverTrend ? (
              <>
                <strong>{hoverTrend.label || hoverTrend.day}</strong>
                <span>
                  {fmtCompact(hoverTrend.billedTokens)} tok · {hoverTrend.turns} 次请求 · {hoverTrend.sessions} 会话
                </span>
              </>
            ) : (
              <span>
                {trendUnit === 'day' ? '悬停查看数值，点击柱子按日筛选会话' : '悬停柱子查看对应时段消耗'}
              </span>
            )}
          </div>
        </Card>

        {/* 8-Week Activity Heatmap with Range Highlight & Live Hover Readout */}
        <Card
          title={t('insights.heatmap')}
          right={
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
          }
        >
          <div className="lc-heat" onMouseLeave={() => setHoverHeat(null)}>
            <div className="lc-heat-cols">
              {heatCols.map((col, wIdx) => (
                <div key={wIdx} className="lc-heat-col">
                  {col.monthLabel ? <span className="lc-heat-mon">{col.monthLabel}</span> : null}
                  {col.days.map((d) => {
                    const v = heatMetric === 'tokens' ? d.billedTokens : d.sessions;
                    const lv = heatLevel(v);
                    const on = selectedDay === d.day;
                    const inSelectedRange =
                      preset === 'all' || (d.day >= data.range.from && d.day <= data.range.to);
                    return (
                      <button
                        key={d.day}
                        type="button"
                        className={`lc-heat-cell lc-heat-${lv} ${on ? 'lc-heat-on' : ''} ${inSelectedRange ? '' : 'lc-heat-out'}`}
                        title={
                          inSelectedRange
                            ? `${d.day}: ${fmtNum(d.billedTokens)} tok · ${d.sessions} 会话 · ${d.turns} 次请求`
                            : `${d.day}: ${fmtNum(d.billedTokens)} tok · ${d.sessions} 会话（不在当前所选时间范围内，切至「全部」可筛选）`
                        }
                        onMouseEnter={() => setHoverHeat(d)}
                        onClick={() => {
                          if (!inSelectedRange) return;
                          setSelectedDay(on ? null : d.day);
                          setPage(1);
                        }}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
          <div className="lc-heat-foot">
            <div className="lc-chart-hover inline">
              {hoverHeat ? (
                <>
                  <strong>{hoverHeat.day}</strong>
                  <span>
                    {fmtCompact(hoverHeat.billedTokens)} tok · {hoverHeat.sessions} 会话 · {hoverHeat.turns} 次请求
                  </span>
                </>
              ) : (
                <span>
                  色深 = 单日{heatMetric === 'tokens' ? '消耗' : '会话数'}
                  {maxHeat > 0
                    ? `（峰值 ${heatMetric === 'tokens' ? fmtCompact(maxHeat) : maxHeat}）`
                    : ''}
                </span>
              )}
            </div>
            <div className="lc-heat-legend">
              <span>少</span>
              {[0, 1, 2, 3, 4].map((lv) => (
                <i key={lv} className={`lc-heat-${lv}`} />
              ))}
              <span>多</span>
            </div>
          </div>
        </Card>
      </div>

      {/* Band 2: Token Breakdown (with I/O Billing Split) & Timing Stats (sorted, compact legend) */}
      <div className="lc-ov-stats">
        <Card title={t('tokens.title')} icon={<IconPie />}>
          {/* Input / Cache / Output Billing Split Strip */}
          <div className="lc-io-strip">
            <div className="lc-io-bar" role="img" aria-label="输入与输出 Token 计费构成">
              {ioParts
                .filter((p) => p.value > 0)
                .map((p) => (
                  <span
                    key={p.key}
                    style={{
                      width: `${Math.max(1, (p.value / ioTotal) * 100).toFixed(2)}%`,
                      background: p.color,
                    }}
                    title={`${p.label}: ${fmtNum(p.value)} tokens (${fmtPct((p.value / ioTotal) * 100)})`}
                  />
                ))}
            </div>
            <div className="lc-io-legend">
              {ioParts.map((p) => (
                <span key={p.key} className="lc-io-item" title={`${p.label}: ${fmtNum(p.value)} tokens`}>
                  <i style={{ background: p.color }} />
                  <span>{p.label}</span>
                  <b>{fmtCompact(p.value)}</b>
                  <em>{fmtPct((p.value / ioTotal) * 100, 1)}</em>
                </span>
              ))}
            </div>
          </div>

          <div className="lc-donut-subhead">按内容来源分布</div>
          <div className="lc-donut-row">
            <Donut
              slices={sortedTokenSlices.map((b) => ({
                key: b.key,
                color: RING_COLOR[b.key],
                value: b.value,
                label: ringLabelOf(locale, b.key),
              }))}
              size={92}
              centerBold={fmtCompact(tokenTotal)}
              centerSub={t('tokens.billed')}
              hoverKey={tokenHover}
              onHoverKey={setTokenHover}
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
            />
          </div>
        </Card>

        <Card title={t('time.title')} icon={<IconClock />}>
          <div className="lc-donut-row">
            <Donut
              slices={sortedTimingSlices}
              size={92}
              centerBold={fmtDuration(data.timing.activeMs)}
              centerSub={t('time.active')}
              hoverKey={timeHover}
              onHoverKey={setTimeHover}
            />
            <SliceList
              items={sortedTimingSlices.map((s) => ({ ...s, formatted: fmtDuration(s.value) }))}
              total={data.timing.activeMs}
              hoverKey={timeHover}
              onHoverKey={setTimeHover}
            />
          </div>
        </Card>
      </div>

      {/* Band 3: 4 Equal-Height Tally Tiles */}
      <div className="lc-ov-tiles">
        <TallyTile
          title={t('insights.projects')}
          rows={data.projects}
          selected={selectedProject}
          onPick={(name) => {
            setSelectedProject(selectedProject === name ? null : name);
            setPage(1);
          }}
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
          formatRight={(r) => `${r.count} 次`}
        />
      </div>

      {/* Band 4: Searchable & Paginated Session Card Grid */}
      <Card>
        <div className="lc-ov-list-head">
          <b style={{ fontSize: 13 }}>{t('insights.sessionList')}</b>
          <span className="lc-ov-pill">{filteredSessions.length}</span>
          {selectedDay ? (
            <button type="button" className="lc-ov-day-chip" onClick={() => setSelectedDay(null)}>
              {selectedDay} ×
            </button>
          ) : null}
          {selectedProject ? (
            <button type="button" className="lc-ov-day-chip" onClick={() => setSelectedProject(null)}>
              项目: {selectedProject} ×
            </button>
          ) : null}
          {selectedPick ? (
            <button type="button" className="lc-ov-day-chip" onClick={() => setSelectedPick(null)}>
              {selectedPick.kind}: {selectedPick.name} ×
            </button>
          ) : null}
          <SearchBox
            value={search}
            onChange={(v) => {
              setSearch(v);
              setPage(1);
            }}
            placeholder={t('insights.searchPlaceholder')}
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

        {/* Project Filter Chips (real workspace names, never raw UUIDs) */}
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
            {pageSessions.map((s) => (
              <div
                key={s.id}
                className={`lc-ov-session ${s.isCurrent ? 'lc-ov-session-cur' : ''}`}
                onClick={() => onInspectSession(s.id)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') onInspectSession(s.id);
                }}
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
                      <button
                        type="button"
                        className="lc-pill-btn"
                        style={{ padding: '1px 7px', fontSize: 10 }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          if (!openHostConversation(s.id)) {
                            onToast('打开会话需在 Antigravity 桌面端中运行');
                          }
                        }}
                      >
                        {t('fleet.openConv')}
                      </button>
                    </div>
                  </div>
                </div>

                {s.lastUser ? <div className="lc-ov-session-last">{s.lastUser}</div> : null}
              </div>
            ))}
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
  formatRight: (r: InsightsTallyRow) => string;
}) {
  const { title, rows, selected, onPick, formatRight } = props;
  const maxVal = Math.max(1, ...rows.map((r) => r.tokens ?? r.count));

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
            const pct = Math.max(3, Math.round(((r.tokens ?? r.count) / maxVal) * 100));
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
                <span className="lc-ov-tally-bar" style={{ width: `${pct}%`, background: col }} />
              </button>
            );
          })
        )}
      </div>
    </Card>
  );
}
