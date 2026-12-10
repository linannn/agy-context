import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import type {
  CacheGuardSettings,
  InsightsPreset,
  InsightsSnapshot,
  InsightsTallyRow,
  UsageSnapshot,
} from '../../shared/types.ts';
import { nameColor } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtPct } from '../../shared/format.ts';
import { makeT, type Locale } from '../i18n.ts';
import { CacheSurvivalCard } from './CacheSurvivalCard.tsx';
import { InsightsHeatmap } from './InsightsHeatmap.tsx';
import {
  DEFAULT_INSIGHTS_LIST_STATE,
  InsightsSessionList,
  type InsightsListState,
} from './InsightsSessionList.tsx';
import { InsightsStatsBand } from './InsightsStatsBand.tsx';
import { InsightsTrendChart } from './InsightsTrendChart.tsx';
import { Card } from './Primitives.tsx';
import { type TipSpec, useTip } from './Tooltip.tsx';
import { UsageQuotaCard } from './UsageQuotaCard.tsx';

export { DEFAULT_INSIGHTS_LIST_STATE, type InsightsListState };

export function InsightsView(props: {
  data: InsightsSnapshot | null;
  loading: boolean;
  error?: string | null;
  usage?: UsageSnapshot | null;
  usageLoading?: boolean;
  usageSyncing?: boolean;
  quotaNow?: number;
  selectedQuotaIds?: readonly string[];
  onChangeSelectedQuotaIds?: (next: string[]) => void;
  cacheGuard: CacheGuardSettings;
  onUpdateCacheGuard: (patch: Partial<CacheGuardSettings>) => void;
  autoExpandCacheGuard?: boolean;
  preset: InsightsPreset;
  onPresetChange: (p: InsightsPreset) => void;
  listState?: InsightsListState;
  onListStateChange?: Dispatch<SetStateAction<InsightsListState>>;
  onRefresh: () => void;
  locale: Locale;
  onInspectSession: (convId: string) => void;
  onToast: (msg: string) => void;
}) {
  const {
    data,
    loading,
    error,
    usage = null,
    usageLoading = false,
    usageSyncing = false,
    quotaNow,
    selectedQuotaIds = [],
    onChangeSelectedQuotaIds = () => {},
    cacheGuard,
    onUpdateCacheGuard,
    autoExpandCacheGuard = false,
    preset,
    onPresetChange,
    onRefresh,
    locale,
    onInspectSession,
    onToast,
  } = props;
  const t = useMemo(() => makeT(locale), [locale]);
  const tip = useTip();

  const [chartTab, setChartTab] = useState<'trend' | 'heatmap'>('trend');
  const [heatMetric, setHeatMetric] = useState<'tokens' | 'sessions'>('tokens');
  const [resetTick, setResetTick] = useState(0);

  const [localListState, setLocalListState] = useState<InsightsListState>(DEFAULT_INSIGHTS_LIST_STATE);
  const listState = props.listState ?? localListState;
  const setListState = props.onListStateChange ?? setLocalListState;
  const { selectedDay, selectedProject, selectedPick } = listState;
  const [sessionsOpen, setSessionsOpen] = useState(true);

  const rangeKey = data ? `${data.range.preset}:${data.range.from}:${data.range.to}` : '';
  const updateListState = useCallback(
    (updater: Partial<InsightsListState> | ((prev: InsightsListState) => Partial<InsightsListState>)) => {
      setListState((prev) => {
        const base: InsightsListState =
          rangeKey && prev.rangeKey && prev.rangeKey !== rangeKey
            ? {
                ...prev,
                rangeKey,
                page: 1,
                selectedDay: null,
                selectedProject: null,
                selectedPick: null,
              }
            : prev;
        const patch = typeof updater === 'function' ? updater(base) : updater;
        return {
          ...base,
          ...patch,
          rangeKey: patch.rangeKey !== undefined ? patch.rangeKey : rangeKey || base.rangeKey,
        };
      });
    },
    [setListState, rangeKey],
  );

  useEffect(() => {
    if (!rangeKey) return;
    setListState((prev) => {
      if (prev.rangeKey === rangeKey) return prev;
      if (!prev.rangeKey) return { ...prev, rangeKey };
      return {
        ...prev,
        rangeKey,
        selectedDay: null,
        selectedProject: null,
        selectedPick: null,
        page: 1,
      };
    });
  }, [rangeKey, setListState]);

  const heatmapDays = useMemo(() => {
    if (!data) return [];
    return data.heatmap && data.heatmap.length > 0 ? data.heatmap : data.heatmap56 || [];
  }, [data]);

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

  if (!data) {
    if (error) {
      return (
        <div className="lc-ov">
          <div className="ci-alert danger" role="alert">
            <span className="ci-alert-text">跨会话洞察加载失败：{error}</span>
            <div className="ci-alert-actions">
              <button type="button" className="ci-ghost-btn" onClick={onRefresh}>
                重试
              </button>
            </div>
          </div>
        </div>
      );
    }
    return <div className="lc-empty">暂无跨会话洞察数据</div>;
  }

  const k = data.kpis;
  const trendPoints = data.trend && data.trend.length > 0 ? data.trend : data.daily7;
  const trendUnit = data.trendUnit || 'day';

  const trendTitle =
    chartTab === 'heatmap'
      ? '活跃热力图'
      : trendUnit === 'week' && data.trendTruncated
        ? '消耗趋势 · 近 16 活跃周'
        : '消耗趋势';
  const presetMismatch = data.range.preset !== preset;

  const rangeText =
    data.range.preset === 'all' || data.range.from === '2000-01-01'
      ? '全部时间'
      : data.range.from === data.range.to
        ? data.range.from
        : `${data.range.from} → ${data.range.to}`;

  return (
    <div className="lc-ov">
      {error ? (
        <div className="ci-alert danger" role="alert">
          <span className="ci-alert-text">洞察刷新失败（当前展示上次结果）：{error}</span>
          <div className="ci-alert-actions">
            <button type="button" className="ci-ghost-btn" onClick={onRefresh}>
              重试
            </button>
          </div>
        </div>
      ) : null}

      {/* Aligned 2-row Header */}
      <div className="lc-ov-head">
        <div className="lc-ov-head-top">
          <h2 className="lc-ov-title">{t('insights.title')}</h2>
          {(error && presetMismatch) || loading || presetMismatch || data.backfill.running ? (
            <div className="lc-ov-head-right">
              <span className="lc-ov-pill">
                {error && presetMismatch
                  ? '加载失败'
                  : loading || presetMismatch
                    ? '加载中…'
                    : `索引中… ${data.backfill.indexed}/${data.backfill.total}`}
              </span>
            </div>
          ) : null}
        </div>

        <div className="lc-ov-head-bar">
          <div className="lc-gran lc-gran-inline">
            {(['today', '7d', '30d', 'all'] as const).map((p) => (
              <button
                key={p}
                type="button"
                className={`lc-gran-btn ${preset === p ? 'lc-gran-on' : ''}`}
                onClick={() => {
                  updateListState({ selectedDay: null, selectedProject: null, selectedPick: null, page: 1 });
                  setResetTick((n) => n + 1);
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

      {/* Optional Account Quota Card (renders silently only when agy usage CLI data is available) */}
      <UsageQuotaCard
        usage={usage}
        loading={usageLoading}
        syncing={usageSyncing}
        nowMs={quotaNow}
        selectedBucketIds={selectedQuotaIds}
        onChangeSelectedBucketIds={onChangeSelectedQuotaIds}
        locale={locale}
      />

      {/* Band 1: Left-aligned 6 KPIs | Merged Dual-Axis Trend & 8-Week Heatmap Card */}
      <div className="lc-ov-first">
        <div className="lc-ov-kpis">
          <div className="lc-ov-kpi" title={k.sessions >= 1000 ? `共 ${fmtNum(k.sessions)} 个会话` : undefined}>
            <span className="lc-ov-kpi-label">{t('insights.sessions')}</span>
            <span className="lc-ov-kpi-val">{fmtCompact(k.sessions)}</span>
            <span className="lc-ov-kpi-sub">
              活跃 {fmtCompact(k.activeSessions)} · 归档 {fmtCompact(k.archivedSessions)}
              {k.deletedSessions > 0 ? ` · 已删 ${fmtCompact(k.deletedSessions)}` : ''}
            </span>
          </div>
          {(() => {
            const subBilled = k.subagentBilledTokens || 0;
            const delBilled = k.deletedBilledTokens || 0;
            const unattrBilled = k.unattributedSubagentBilledTokens || 0;
            const billedSafe = Math.max(1, k.billedTokens);
            const thinkingTotal = data.tokenBreakdown.find((b) => b.key === 'thinking')?.value || 0;
            const hiddenParts = [
              delBilled > 0 ? `已删会话 ${fmtCompact(delBilled)}` : '',
              unattrBilled > 0 ? `未归属子代理 ${fmtCompact(unattrBilled)}` : '',
            ].filter(Boolean);
            const billedTip: TipSpec = {
              head: `累计消耗 · ${fmtCompact(k.billedTokens)}`,
              rows: [
                {
                  label: '新输入',
                  value: fmtCompact(k.inputTokens),
                  sub: fmtPct((k.inputTokens / billedSafe) * 100),
                  color: 'var(--color-blue-500)',
                },
                {
                  label: 'Cache 读取',
                  value: fmtCompact(k.cacheReadTokens),
                  sub: fmtPct((k.cacheReadTokens / billedSafe) * 100),
                  color: 'var(--color-green-500)',
                },
                {
                  label: thinkingTotal > 0 ? `生成输出 (含思考 ${fmtCompact(thinkingTotal)})` : '生成输出',
                  value: fmtCompact(k.outputTokens),
                  sub: fmtPct((k.outputTokens / billedSafe) * 100),
                  color: 'var(--color-amber-500)',
                },
                ...(subBilled > 0
                  ? [
                      {
                        label: '其中子代理',
                        value: fmtCompact(subBilled),
                        sub: fmtPct((subBilled / billedSafe) * 100),
                        color: 'var(--color-violet-500)',
                      },
                    ]
                  : []),
              ],
              foot:
                hiddenParts.length > 0
                  ? `未列于下方：${hiddenParts.join(' + ')}`
                  : `共 ${fmtCompact(k.totalTurns)} 轮对话`,
            };
            return (
              <div className="lc-ov-kpi" {...tip<HTMLDivElement>(billedTip)}>
                <span className="lc-ov-kpi-label">{t('insights.billed')}</span>
                <span className="lc-ov-kpi-val">{fmtCompact(k.billedTokens)}</span>
                <span className="lc-ov-kpi-sub">
                  {subBilled > 0
                    ? `${fmtCompact(k.totalTurns)} 轮 · 子代理 ${fmtCompact(subBilled)}`
                    : `${fmtCompact(k.totalTurns)} 轮对话`}
                </span>
              </div>
            );
          })()}
          <div
            className="lc-ov-kpi"
            {...tip<HTMLDivElement>({
              head: `累计缓存命中率 · ${fmtPct(k.cacheHitRate * 100)}`,
              rows: [
                { label: 'Cache 读取', value: fmtCompact(k.cacheReadTokens), color: 'var(--color-green-500)' },
                { label: '新输入', value: fmtCompact(k.inputTokens), color: 'var(--color-blue-500)' },
                { label: '累计总输入', value: fmtCompact(k.inputTokens + k.cacheReadTokens) },
              ],
              foot: `共 ${fmtCompact(k.llmCalls)} 次模型请求`,
            })}
          >
            <span className="lc-ov-kpi-label">{t('insights.cacheHit')}</span>
            <span
              className="lc-ov-kpi-val"
              style={{
                color:
                  k.cacheHitRate >= 0.6
                    ? 'var(--lc-success-fg)'
                    : k.cacheHitRate >= 0.3
                      ? 'var(--lc-fg)'
                      : 'var(--lc-warn-fg)',
              }}
            >
              {fmtPct(k.cacheHitRate * 100)}
            </span>
            <span className="lc-ov-kpi-sub">{fmtCompact(k.llmCalls)} 次请求</span>
          </div>
          <div className="lc-ov-kpi" title={k.toolCalls >= 1000 ? `共 ${fmtNum(k.toolCalls)} 次工具调用` : undefined}>
            <span className="lc-ov-kpi-label">{t('insights.toolCalls')}</span>
            <span className="lc-ov-kpi-val">{fmtCompact(k.toolCalls)}</span>
            <span className="lc-ov-kpi-sub">{fmtDuration(k.toolBusyMs)}</span>
          </div>
          <div className="lc-ov-kpi">
            <span className="lc-ov-kpi-label">{t('insights.activeTime')}</span>
            <span className="lc-ov-kpi-val">{fmtDuration(k.activeMs)}</span>
            <span className="lc-ov-kpi-sub">{data.timing.tps > 0 ? `${data.timing.tps} tok/s` : '—'}</span>
          </div>
          <div className="lc-ov-kpi" title={k.compactions >= 1000 ? `共 ${fmtNum(k.compactions)} 次压缩` : undefined}>
            <span className="lc-ov-kpi-label">{t('insights.compactions')}</span>
            <span className="lc-ov-kpi-val">{fmtCompact(k.compactions)}</span>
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
                  onClick={() => setChartTab('heatmap')}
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
                  updateListState((prev) => ({ selectedDay: prev.selectedDay === day ? null : day, page: 1 }));
                  setSessionsOpen(true);
                }}
              />
            ) : (
              <InsightsHeatmap
                heatmapDays={heatmapDays}
                preset={data.range.preset}
                rangeFrom={data.range.from}
                rangeTo={data.range.to}
                selectedDay={selectedDay}
                heatMetric={heatMetric}
                resetTick={resetTick}
                onHeatMetricChange={setHeatMetric}
                onSelectDay={(day) => {
                  updateListState({ selectedDay: day, page: 1 });
                  setSessionsOpen(true);
                }}
              />
            )}
          </div>
        </Card>
      </div>

      {/* Cache Guard Settings & Cross-Session Cache Survival Card */}
      <CacheSurvivalCard
        survival={data.cacheSurvival}
        settings={cacheGuard}
        onUpdateSettings={onUpdateCacheGuard}
        autoExpand={autoExpandCacheGuard}
      />

      {/* Band 2: Balanced 2-Column Stats — Left: Billing Split + Model Distribution | Right: Token Sources + Timing */}
      <InsightsStatsBand
        data={data}
        locale={locale}
        preset={preset}
        resetTick={resetTick}
        onSelectPick={(pick) => {
          updateListState((prev) => ({
            selectedPick:
              prev.selectedPick && prev.selectedPick.kind === pick.kind && prev.selectedPick.name === pick.name
                ? null
                : pick,
            page: 1,
          }));
          setSessionsOpen(true);
        }}
        onInspectSession={onInspectSession}
      />

      {/* Band 3: 4 Collapsible Tally Tiles (collapsed by default to keep Insights compact) */}
      <div className="lc-ov-tiles">
        <TallyTile
          title={t('insights.projects')}
          rows={data.projects}
          selected={selectedProject}
          keyOf={(r) => r.key || r.name}
          onPick={(projKey) => {
            updateListState((prev) => ({ selectedProject: prev.selectedProject === projKey ? null : projKey, page: 1 }));
            setSessionsOpen(true);
          }}
          valueOf={(r) => r.tokens || 0}
          formatRight={(r) => `${fmtCompact(r.tokens || 0)} · ${fmtCompact(r.sessions)} 会话`}
        />
        <TallyTile
          title={t('insights.skills')}
          rows={data.skills}
          selected={selectedPick?.kind === 'skill' ? selectedPick.name : null}
          onPick={(name) => {
            updateListState((prev) => ({
              selectedPick:
                prev.selectedPick?.kind === 'skill' && prev.selectedPick.name === name ? null : { kind: 'skill', name },
              page: 1,
            }));
            setSessionsOpen(true);
          }}
          valueOf={(r) => r.count}
          formatRight={(r) => `${fmtCompact(r.count)} 次`}
        />
        <TallyTile
          title={t('insights.tools')}
          rows={data.tools}
          selected={selectedPick?.kind === 'tool' ? selectedPick.name : null}
          onPick={(name) => {
            updateListState((prev) => ({
              selectedPick:
                prev.selectedPick?.kind === 'tool' && prev.selectedPick.name === name ? null : { kind: 'tool', name },
              page: 1,
            }));
            setSessionsOpen(true);
          }}
          valueOf={(r) => r.count}
          formatRight={(r) => `${fmtCompact(r.count)} 次`}
        />
        <TallyTile
          title={t('insights.commands')}
          rows={data.commands}
          selected={selectedPick?.kind === 'cmd' ? selectedPick.name : null}
          onPick={(name) => {
            updateListState((prev) => ({
              selectedPick:
                prev.selectedPick?.kind === 'cmd' && prev.selectedPick.name === name ? null : { kind: 'cmd', name },
              page: 1,
            }));
            setSessionsOpen(true);
          }}
          valueOf={(r) => r.count}
          formatRight={(r) => `${fmtCompact(r.count)} 次`}
        />
      </div>

      {/* Band 4: Collapsible Stable-Header Session List (expanded by default, top-level sessions only) */}
      <InsightsSessionList
        data={data}
        listState={listState}
        updateListState={updateListState}
        sessionsOpen={sessionsOpen}
        onToggleOpen={setSessionsOpen}
        locale={locale}
        onInspectSession={onInspectSession}
        onToast={onToast}
      />
    </div>
  );
}

function TallyTile(props: {
  title: string;
  rows: InsightsTallyRow[];
  selected: string | null;
  keyOf?: (r: InsightsTallyRow) => string;
  onPick: (key: string) => void;
  valueOf: (r: InsightsTallyRow) => number;
  formatRight: (r: InsightsTallyRow) => string;
}) {
  const { title, rows, selected, keyOf, onPick, valueOf, formatRight } = props;
  const [open, setOpen] = useState(false);
  const maxVal = Math.max(1, ...rows.map((r) => valueOf(r)));
  const getKey = (r: InsightsTallyRow) => (keyOf ? keyOf(r) : r.name);
  const selectedRow = selected ? rows.find((r) => getKey(r) === selected) : undefined;
  const hasSelectedTop = Boolean(selectedRow || (selected && !keyOf));
  const topLabel = selectedRow?.name || (selected && !keyOf ? selected : '') || rows[0]?.name || '';

  return (
    <Card className={`lc-ov-tile ${open ? '' : 'collapsed'}`}>
      <button
        type="button"
        className="lc-ov-tile-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={open ? `收起${title}` : `展开${title}（共 ${rows.length} 项）`}
      >
        <span className={`ci-chevron ${open ? 'open' : ''}`}>▸</span>
        <span className="lc-ov-tile-title">{title}</span>
        <span className="lc-ov-tile-summary">
          {!open && topLabel ? (
            <span className={`lc-ov-tile-top ${hasSelectedTop ? 'selected' : ''}`}>{topLabel}</span>
          ) : null}
          <span className="lc-ov-tile-cnt">{rows.length}</span>
        </span>
      </button>
      {open ? (
        <div className="lc-ov-tile-body">
          {rows.length === 0 ? (
            <div className="lc-empty">—</div>
          ) : (
            rows.map((r) => {
              const rowKey = getKey(r);
              const on = selected === rowKey;
              const col = nameColor(r.name);
              const pct = Math.max(3, Math.round((valueOf(r) / maxVal) * 100));
              return (
                <button
                  key={rowKey}
                  type="button"
                  className={`lc-ov-tally ${on ? 'lc-ov-tally-on' : ''}`}
                  title={r.path ? `${r.name}\n${r.path}` : r.description || r.name}
                  onClick={() => onPick(rowKey)}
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
      ) : null}
    </Card>
  );
}
