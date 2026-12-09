import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import type {
  CacheGuardSettings,
  InsightsPreset,
  InsightsSnapshot,
  InsightsTallyRow,
  UsageSnapshot,
} from '../../shared/types.ts';
import { nameColor, partsOf } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtPct, fmtRelativeTime } from '../../shared/format.ts';
import { currentHostConversationId, openHostConversation } from '../api.ts';
import { catLabelOf, makeT, type Locale } from '../i18n.ts';
import { CacheSurvivalCard } from './CacheSurvivalCard.tsx';
import { InsightsHeatmap } from './InsightsHeatmap.tsx';
import { InsightsStatsBand } from './InsightsStatsBand.tsx';
import { InsightsTrendChart } from './InsightsTrendChart.tsx';
import { Card, Donut, SearchBox } from './Primitives.tsx';
import { type TipSpec, useTip } from './Tooltip.tsx';
import { UsageQuotaCard } from './UsageQuotaCard.tsx';

const PAGE_SIZE = 12;

export interface InsightsListState {
  rangeKey: string;
  page: number;
  sort: 'recent' | 'tokens' | 'context';
  coverage: 'all' | 'active' | 'archived';
  search: string;
  selectedDay: string | null;
  selectedProject: string | null;
  selectedPick: { kind: 'model' | 'skill' | 'tool' | 'cmd'; name: string; label?: string } | null;
}

export const DEFAULT_INSIGHTS_LIST_STATE: InsightsListState = {
  rangeKey: '',
  page: 1,
  sort: 'recent',
  coverage: 'all',
  search: '',
  selectedDay: null,
  selectedProject: null,
  selectedPick: null,
};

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
  const { selectedDay, selectedProject, selectedPick, search, coverage, sort, page } = listState;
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

  const sessionProjectKey = (s: InsightsSnapshot['sessions'][number]) => s.projectKey || s.project;

  const filteredSessions = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    const list = data.sessions.filter((s) => {
      if (coverage === 'active' && s.archived) return false;
      if (coverage === 'archived' && !s.archived) return false;
      if (selectedDay && !s.days.includes(selectedDay)) return false;
      if (selectedProject && sessionProjectKey(s) !== selectedProject) return false;
      if (selectedPick) {
        if (selectedPick.kind === 'model') {
          const matched = Array.isArray(s.modelNames)
            ? s.modelNames.includes(selectedPick.name)
            : s.model === selectedPick.name;
          if (!matched) return false;
        }
        if (selectedPick.kind === 'skill' && !s.skillNames.includes(selectedPick.name)) return false;
        if (selectedPick.kind === 'tool' && !s.toolNames.includes(selectedPick.name)) return false;
        if (selectedPick.kind === 'cmd' && !s.cmdNames.includes(selectedPick.name)) return false;
      }
      if (
        q &&
        !s.title.toLowerCase().includes(q) &&
        !(s.firstSnippet || '').toLowerCase().includes(q) &&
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

  const liveProjectChips = useMemo(() => {
    if (!data) return [] as Array<{ key: string; name: string; count: number; path?: string }>;
    const counts = new Map<string, { name: string; count: number; path?: string }>();
    for (const s of data.sessions) {
      const key = sessionProjectKey(s);
      const prev = counts.get(key);
      if (prev) prev.count += 1;
      else counts.set(key, { name: s.project, count: 1, path: s.projectPath });
    }
    const ordered: Array<{ key: string; name: string; count: number; path?: string }> = [];
    for (const p of data.projects) {
      const pKey = p.key || p.name;
      const hit = counts.get(pKey);
      if (hit && hit.count > 0) {
        ordered.push({ key: pKey, name: p.name, count: hit.count, path: p.path || hit.path });
        counts.delete(pKey);
      }
    }
    for (const [key, info] of counts.entries()) {
      ordered.push({ key, name: info.name, count: info.count, path: info.path });
    }
    return ordered;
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
  const hostConvId = currentHostConversationId();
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
                  label: '生成输出',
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
        selectedModel={selectedPick?.kind === 'model' ? selectedPick.name : null}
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
      <Card>
        <div className={`lc-ov-list-head ${sessionsOpen ? '' : 'collapsed'}`}>
          {sessionsOpen ? (
            <div className="lc-ov-list-row1">
              <button
                type="button"
                className="ci-fold-head ci-fold-head-inline"
                aria-expanded={true}
                title={(() => {
                  const delBilled = k.deletedBilledTokens || 0;
                  const unattrBilled = k.unattributedSubagentBilledTokens || 0;
                  const notes = [
                    k.deletedSessions > 0
                      ? `${k.deletedSessions} 个已删会话${delBilled > 0 ? `（${fmtCompact(delBilled)}）` : ''}`
                      : delBilled > 0
                        ? `已删会话 ${fmtCompact(delBilled)}`
                        : '',
                    unattrBilled > 0 ? `未归属子代理 ${fmtCompact(unattrBilled)}` : '',
                  ].filter(Boolean);
                  return notes.length > 0
                    ? `仅列出现存主会话（子代理消耗已归并入所属主会话；另有 ${notes.join(' + ')} 计入上方汇总）`
                    : '仅列出现存主会话（子代理消耗已归并入所属主会话）';
                })()}
                onClick={() => setSessionsOpen(false)}
              >
                <span className="ci-chevron open">▸</span>
                <span className="ci-card-title">{t('insights.sessionList')}</span>
              </button>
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
                    onClick={() => {
                      updateListState({ sort: kSort, page: 1 });
                    }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="ci-fold-head"
              aria-expanded={false}
              onClick={() => setSessionsOpen(true)}
            >
              <span className="ci-chevron">▸</span>
              <span className="ci-card-title">{t('insights.sessionList')}</span>
              <span className="spacer" />
              <span className="lc-card-sub">{fmtCompact(filteredSessions.length)} 个会话</span>
            </button>
          )}

          {sessionsOpen ? (
            <div className="lc-ov-list-row2">
              <SearchBox
                value={search}
                onChange={(v) => {
                  updateListState({ search: v, page: 1 });
                }}
                placeholder={t('insights.searchPlaceholder')}
                className="lc-ov-search"
              />
              <select
                className="lc-br-pick"
                value={coverage}
                onChange={(e) => {
                  updateListState({ coverage: e.target.value as 'all' | 'active' | 'archived', page: 1 });
                }}
              >
                <option value="all">{t('insights.allSessions')}</option>
                <option value="active">{t('insights.activeOnly')}</option>
                <option value="archived">{t('insights.archivedOnly')}</option>
              </select>
            </div>
          ) : null}
        </div>

        {sessionsOpen ? (
          <>
            {/* Dedicated active cross-chart filter row (never pushes header controls around) */}
            {(() => {
              const selectedProjEntry = selectedProject
                ? liveProjectChips.find((p) => p.key === selectedProject) ||
                  data.projects.find((p) => (p.key || p.name) === selectedProject)
                : null;
              const selectedProjectLabel = selectedProjEntry?.name || selectedProject || '';
              const selectedProjectTitle = selectedProjEntry?.path
                ? `项目 ${selectedProjectLabel}\n${selectedProjEntry.path}`
                : `项目 ${selectedProjectLabel}`;
              const projectHiddenFromPills =
                Boolean(selectedProject) &&
                (liveProjectChips.length <= 1 || !liveProjectChips.slice(0, 10).some((p) => p.key === selectedProject));
              if (!selectedDay && !selectedPick && !projectHiddenFromPills) return null;
              return (
                <div className="lc-ov-active-filters">
                  <span className="lc-card-sub" style={{ marginLeft: 0 }}>已筛选：</span>
                  {selectedDay ? (
                    <button
                      type="button"
                      className="lc-ov-day-chip"
                      title={`日期 ${selectedDay}`}
                      onClick={() => {
                        updateListState({ selectedDay: null, page: 1 });
                      }}
                    >
                      <span className="lc-chip-text">日期 {selectedDay}</span>
                      <span className="lc-chip-tail" aria-hidden="true">×</span>
                    </button>
                  ) : null}
                  {projectHiddenFromPills ? (
                    <button
                      type="button"
                      className="lc-ov-day-chip"
                      title={selectedProjectTitle}
                      onClick={() => {
                        updateListState({ selectedProject: null, page: 1 });
                      }}
                    >
                      <span className="lc-chip-text">项目 {selectedProjectLabel}</span>
                      <span className="lc-chip-tail" aria-hidden="true">×</span>
                    </button>
                  ) : null}
                  {selectedPick ? (
                    <button
                      type="button"
                      className="lc-ov-day-chip"
                      title={`${selectedPick.kind === 'model' ? '模型' : selectedPick.kind === 'skill' ? 'Skill' : selectedPick.kind === 'tool' ? '工具' : '命令'} ${selectedPick.name}`}
                      onClick={() => {
                        updateListState({ selectedPick: null, page: 1 });
                      }}
                    >
                      <span className="lc-chip-text">
                        {selectedPick.kind === 'model'
                          ? '模型'
                          : selectedPick.kind === 'skill'
                            ? 'Skill'
                            : selectedPick.kind === 'tool'
                              ? '工具'
                              : '命令'}{' '}
                        {selectedPick.label || selectedPick.name}
                      </span>
                      <span className="lc-chip-tail" aria-hidden="true">×</span>
                    </button>
                  ) : null}
                </div>
              );
            })()}

            {/* Project Filter Chips (live session counts so chips always match filter results below) */}
            {liveProjectChips.length > 1 ? (
              <div className="lc-ov-groups">
                <button
                  type="button"
                  className={`lc-ov-chip ${selectedProject === null ? 'lc-ov-chip-on' : ''}`}
                  onClick={() => {
                    updateListState({ selectedProject: null, page: 1 });
                  }}
                >
                  <span className="lc-chip-text">全部</span>
                  <span className="lc-chip-tail">{fmtCompact(data.sessions.length)}</span>
                </button>
                {liveProjectChips.slice(0, 10).map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    className={`lc-ov-chip ${selectedProject === p.key ? 'lc-ov-chip-on' : ''}`}
                    title={p.path || p.name}
                    onClick={() => {
                      updateListState((prev) => ({
                        selectedProject: prev.selectedProject === p.key ? null : p.key,
                        page: 1,
                      }));
                    }}
                  >
                    <span className="lc-chip-text">{p.name}</span>
                    <span className="lc-chip-tail">{fmtCompact(p.count)}</span>
                  </button>
                ))}
              </div>
            ) : null}

            {pageSessions.length === 0 ? (
              <div className="lc-empty">
                {selectedProject &&
                k.deletedSessions > 0 &&
                data.projects.some((p) => (p.key || p.name) === selectedProject) &&
                !liveProjectChips.some((p) => p.key === selectedProject)
                  ? '该项目下的会话已删除，上方统计仍保留其历史汇总'
                  : '—'}
              </div>
            ) : (
              <div className="lc-ov-grid">
                {pageSessions.map((s) => {
                  const isHost = Boolean(hostConvId && s.id === hostConvId);
                  const normTitle = s.title.trim().replace(/\s+/g, ' ');
                  const normLast = (s.lastUser || '').trim().replace(/\s+/g, ' ');
                  const showLastUser =
                    Boolean(normLast) &&
                    normLast !== normTitle &&
                    !(normTitle.length >= 60 && normLast.startsWith(normTitle));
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

                      <div className="lc-ov-session-sub">
                        <span className="lc-ov-session-proj" title={s.projectPath || s.project}>
                          {s.project}
                        </span>
                        <span className="lc-ov-session-model" title={s.model || s.shortModel}>
                          {s.shortModel}
                        </span>
                        <span className="lc-ov-session-time">{fmtRelativeTime(s.updatedAt, locale)}</span>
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
                            {fmtCompact(s.turns)} 轮 · 缓存命中 {fmtPct(s.cacheHitRate * 100)}
                          </div>
                          {(() => {
                            const hasSub = Boolean(s.subagentCount && s.subagentCount > 0);
                            const ownBilled = s.ownBilledTokens ?? Math.max(0, s.billedTokens - (s.subagentBilledTokens || 0));
                            const subBilled = s.subagentBilledTokens || 0;
                            const sSafe = Math.max(1, s.billedTokens);
                            const sessTip: TipSpec = {
                              head: `消耗明细 · ${fmtCompact(s.billedTokens)}`,
                              rows: [
                                ...(hasSub
                                  ? [
                                      {
                                        label: '主会话',
                                        value: fmtCompact(ownBilled),
                                        sub: fmtPct((ownBilled / sSafe) * 100, 0),
                                        color: 'var(--color-slate-500)',
                                      },
                                      {
                                        label: `${s.subagentCount} 子代理`,
                                        value: fmtCompact(subBilled),
                                        sub: fmtPct((subBilled / sSafe) * 100, 0),
                                        color: 'var(--color-violet-500)',
                                      },
                                    ]
                                  : []),
                                {
                                  label: '新输入',
                                  value: fmtCompact(s.inputTokens),
                                  sub: fmtPct((s.inputTokens / sSafe) * 100),
                                  color: 'var(--color-blue-500)',
                                },
                                {
                                  label: 'Cache 读取',
                                  value: fmtCompact(s.cacheReadTokens),
                                  sub: fmtPct((s.cacheReadTokens / sSafe) * 100),
                                  color: 'var(--color-green-500)',
                                },
                                {
                                  label: '生成输出',
                                  value: fmtCompact(s.outputTokens),
                                  sub: fmtPct((s.outputTokens / sSafe) * 100),
                                  color: 'var(--color-amber-500)',
                                },
                              ],
                              foot: `共 ${fmtCompact(s.steps)} 次请求 · 缓存命中 ${fmtPct(s.cacheHitRate * 100)}`,
                            };
                            return (
                              <div className="lc-ov-session-billing" {...tip<HTMLDivElement>(sessTip)}>
                                <div>
                                  消耗 <b style={{ color: 'var(--lc-fg)' }}>{fmtCompact(s.billedTokens)}</b>（输入{' '}
                                  {fmtCompact(s.inputTokens + s.cacheReadTokens)} · 输出 {fmtCompact(s.outputTokens)}）
                                </div>
                                {hasSub ? (
                                  <div className="lc-ov-session-subagents">
                                    <i className="lc-ov-sub-dot" aria-hidden="true" />
                                    <span>
                                      主会话 {fmtCompact(ownBilled)} · {s.subagentCount} 子代理{' '}
                                      <b>{fmtCompact(subBilled)}</b>
                                    </span>
                                  </div>
                                ) : null}
                              </div>
                            );
                          })()}
                          <div className="lc-ov-session-actions">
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

                      {showLastUser ? (
                        <div className="lc-ov-session-last" title={`最近用户输入：${s.lastUser}`}>
                          <span className="lc-ov-session-last-tag">最近：</span>
                          <span className="lc-ov-session-last-txt">{s.lastUser}</span>
                        </div>
                      ) : null}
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
                  onClick={() => updateListState({ page: Math.max(1, safePage - 1) })}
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
                  onClick={() => updateListState({ page: Math.min(totalPages, safePage + 1) })}
                >
                  下一页 ›
                </button>
              </div>
            ) : null}
          </>
        ) : null}
      </Card>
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
