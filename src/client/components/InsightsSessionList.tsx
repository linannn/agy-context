import { useMemo } from 'react';
import type { InsightsSnapshot } from '../../shared/types.ts';
import { partsOf } from '../../shared/categories.ts';
import { fmtCompact, fmtPct, fmtRelativeTime } from '../../shared/format.ts';
import { currentHostConversationId, openHostConversation } from '../api.ts';
import { catLabelOf, makeT, type Locale } from '../i18n.ts';
import { Card, Donut, SearchBox } from './Primitives.tsx';
import { type TipSpec, useTip } from './Tooltip.tsx';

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

function sessionProjectKey(s: InsightsSnapshot['sessions'][number]): string {
  return s.projectKey || s.project;
}

export function InsightsSessionList(props: {
  data: InsightsSnapshot;
  listState: InsightsListState;
  updateListState: (
    updater: Partial<InsightsListState> | ((prev: InsightsListState) => Partial<InsightsListState>),
  ) => void;
  sessionsOpen: boolean;
  onToggleOpen: (open: boolean) => void;
  locale: Locale;
  onInspectSession: (convId: string) => void;
  onToast: (msg: string) => void;
}) {
  const { data, listState, updateListState, sessionsOpen, onToggleOpen, locale, onInspectSession, onToast } = props;
  const { selectedDay, selectedProject, selectedPick, search, coverage, sort, page } = listState;
  const t = useMemo(() => makeT(locale), [locale]);
  const tip = useTip();

  const filteredSessions = useMemo(() => {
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

  const liveProjectChips = useMemo(() => {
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

  const k = data.kpis;
  const hostConvId = currentHostConversationId();

  return (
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
              onClick={() => onToggleOpen(false)}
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
            onClick={() => onToggleOpen(true)}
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
  );
}
