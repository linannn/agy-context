import type { CSSProperties } from 'react';
import { useEffect, useMemo, useState } from 'react';
import type { FleetAgent, FleetSnapshot } from '../../shared/types.ts';
import { fmtCompact, fmtPct, fmtTime } from '../../shared/format.ts';
import { makeT, type Locale } from '../i18n.ts';
import {
  activityTsOf,
  compareAgents,
  FleetNetworkGraph,
  type FoldedGroupInfo,
} from './FleetNetworkGraph.tsx';
import { Card, IconList, IconNetwork } from './Primitives.tsx';
import { type TipSpec, useTip } from './Tooltip.tsx';

const MAX_VISIBLE_FINISHED_SUBS = 2; // Default visible cap for non-running subagents
const MIN_FOLD_GROUP = 2; // Collapse into a summary node only when >= 2 agents fold

const TASK_STATUS_LABEL: Record<'in_progress' | 'pending' | 'blocked' | 'done' | 'failed', string> = {
  in_progress: '进行中',
  pending: '等待中',
  blocked: '已阻塞',
  done: '已完成',
  failed: '失败',
};

const BRIEF_LIMIT = 140;

function makeBrief(text: string): { brief: string; expandable: boolean } {
  const trimmed = text.trim();
  const flat = trimmed.replace(/\s+/g, ' ');
  const hasMultiline = trimmed.includes('\n') && trimmed.length > 60;
  if (flat.length <= BRIEF_LIMIT && !hasMultiline) {
    return { brief: flat, expandable: false };
  }
  return {
    brief: flat.length > BRIEF_LIMIT ? `${flat.slice(0, BRIEF_LIMIT)}…` : flat,
    expandable: true,
  };
}

export function FleetView(props: {
  fleet: FleetSnapshot | null;
  loading: boolean;
  error?: string | null;
  onRetry?: () => void;
  locale: Locale;
  onInspectSession: (convId: string) => void;
  onToast: (msg: string) => void;
}) {
  const { fleet, loading, error, onRetry, locale, onInspectSession, onToast } = props;
  const t = useMemo(() => makeT(locale), [locale]);
  const tip = useTip();

  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedAgentId(null);
    setShowAllHistory(false);
    setExpandedTaskId(null);
    setExpandedEventId(null);
  }, [fleet?.rootId, fleet?.currentId]);

  const agents = fleet?.agents || [];
  const events = fleet?.events || [];
  const tasks = fleet?.tasks || [];

  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const activeAgent = useMemo(() => {
    if (selectedAgentId && agentById.has(selectedAgentId)) return agentById.get(selectedAgentId)!;
    if (fleet?.currentId && agentById.has(fleet.currentId)) return agentById.get(fleet.currentId)!;
    return agents[0] || null;
  }, [selectedAgentId, agentById, fleet?.currentId, agents]);

  const {
    totalFleetBilled,
    rootFleetBilled,
    subFleetBilled,
    subFleetCount,
    totalFleetInput,
    totalFleetCache,
    totalFleetOutput,
    subFleetInput,
    subFleetCache,
  } = useMemo(() => {
    let total = 0;
    let root = 0;
    let sub = 0;
    let subCnt = 0;
    let totIn = 0;
    let totCa = 0;
    let totOut = 0;
    let subIn = 0;
    let subCa = 0;
    for (const a of agents) {
      const tok = a.totalBilledTokens || 0;
      const inp = a.inputTokens || 0;
      const cac = a.cacheReadTokens || 0;
      const out = a.outputTokens || 0;
      total += tok;
      totIn += inp;
      totCa += cac;
      totOut += out;
      if (a.isRoot) root += tok;
      else {
        sub += tok;
        subIn += inp;
        subCa += cac;
        subCnt += 1;
      }
    }
    return {
      totalFleetBilled: total,
      rootFleetBilled: root,
      subFleetBilled: sub,
      subFleetCount: subCnt,
      totalFleetInput: totIn,
      totalFleetCache: totCa,
      totalFleetOutput: totOut,
      subFleetInput: subIn,
      subFleetCache: subCa,
    };
  }, [agents]);

  // Keep root, running, self, selected node, and at most the 2 most recent non-running subagents by default
  const foldState = useMemo(() => {
    const computeVisible = (protectSelectedId: string | null): { visible: FleetAgent[]; hidden: FleetAgent[] } => {
      const protectedIds = new Set<string>();
      const nonRunningSubs: FleetAgent[] = [];
      for (const a of agents) {
        if (a.isRoot || a.isSelf || a.status === 'running' || a.status === 'waiting' || a.id === protectSelectedId) {
          protectedIds.add(a.id);
        } else {
          nonRunningSubs.push(a);
        }
      }
      const sortedRest = [...nonRunningSubs].sort(compareAgents);
      for (const recentSub of sortedRest.slice(0, MAX_VISIBLE_FINISHED_SUBS)) {
        protectedIds.add(recentSub.id);
      }
      // Protect ancestors of every visible node so the tree never disconnects
      for (const id of [...protectedIds]) {
        let cur = agentById.get(id);
        const seen = new Set<string>([id]);
        while (cur?.parentId && agentById.has(cur.parentId) && !seen.has(cur.parentId)) {
          seen.add(cur.parentId);
          protectedIds.add(cur.parentId);
          cur = agentById.get(cur.parentId);
        }
      }
      const visible = agents.filter((a) => protectedIds.has(a.id));
      const hidden = agents.filter((a) => !protectedIds.has(a.id)).sort(compareAgents);
      return { visible, hidden };
    };

    const currentSplit = computeVisible(selectedAgentId);
    const collapseSplit = computeVisible(null);
    const shouldFold = !showAllHistory && currentSplit.hidden.length >= MIN_FOLD_GROUP;
    const canCollapse = showAllHistory && collapseSplit.hidden.length >= MIN_FOLD_GROUP;
    const collapsibleIds = new Set(collapseSplit.hidden.map((a) => a.id));
    const dimmedIds = collapseSplit.hidden.length >= MIN_FOLD_GROUP ? collapsibleIds : new Set<string>();
    const foldedCandidates = shouldFold ? currentSplit.hidden : collapseSplit.hidden;
    const allFoldedEnded =
      foldedCandidates.length > 0 &&
      foldedCandidates.every((a) => a.status === 'done' || a.status === 'failed' || a.status === 'killed');
    const foldedLabel = allFoldedEnded ? '已结束' : '历史';

    if (!shouldFold) {
      return {
        dimmedIds,
        collapsibleIds,
        hiddenIds: new Set<string>(),
        visibleAgents: agents,
        foldedGroup: null as FoldedGroupInfo | null,
        hiddenCount: 0,
        collapsibleCount: canCollapse ? collapseSplit.hidden.length : 0,
        foldedLabel,
      };
    }

    const hiddenIds = new Set(currentSplit.hidden.map((a) => a.id));
    const visibleSet = new Set(currentSplit.visible.map((a) => a.id));
    const uniqueParents = new Set<string>();
    for (const h of currentSplit.hidden) {
      if (h.parentId && visibleSet.has(h.parentId)) uniqueParents.add(h.parentId);
    }
    const attachParentId =
      uniqueParents.size === 1
        ? [...uniqueParents][0]
        : fleet?.rootId && visibleSet.has(fleet.rootId)
          ? fleet.rootId
          : currentSplit.visible[0]?.id || '';

    const foldedGroup: FoldedGroupInfo | null = attachParentId
      ? {
          parentId: attachParentId,
          count: currentSplit.hidden.length,
          latestTs: Math.max(...currentSplit.hidden.map(activityTsOf)),
          totalBilled: currentSplit.hidden.reduce((sum, a) => sum + (a.totalBilledTokens || 0), 0),
          label: foldedLabel,
          allEnded: allFoldedEnded,
        }
      : null;

    return {
      dimmedIds,
      collapsibleIds,
      hiddenIds,
      visibleAgents: currentSplit.visible,
      foldedGroup,
      hiddenCount: currentSplit.hidden.length,
      collapsibleCount: 0,
      foldedLabel,
    };
  }, [agents, agentById, selectedAgentId, showAllHistory, fleet?.rootId]);

  // Direct linkage: Root shows delegated tasks (linked with folded inactive subagents); clicking a subagent filters to it
  const { visibleTasks, foldedTasksCount } = useMemo(() => {
    const isRootScope = !activeAgent || activeAgent.isRoot;
    const base = isRootScope ? tasks : tasks.filter((tk) => tk.ownerId === activeAgent.id);
    const sorted = [...base].sort((a, b) => {
      const aRun = a.status === 'in_progress';
      const bRun = b.status === 'in_progress';
      if (aRun !== bRun) return aRun ? -1 : 1;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
    if (isRootScope && foldState.hiddenIds.size > 0) {
      const shown = sorted.filter((tk) => !foldState.hiddenIds.has(tk.ownerId));
      return { visibleTasks: shown, foldedTasksCount: sorted.length - shown.length };
    }
    return { visibleTasks: sorted, foldedTasksCount: 0 };
  }, [tasks, activeAgent, foldState.hiddenIds]);

  // Chronological interaction timeline linked to active node & network fold state
  const { timelineEvents, foldedEventsCount } = useMemo(() => {
    const isRootScope = !activeAgent || activeAgent.isRoot;
    const base = isRootScope
      ? events
      : events.filter((ev) => ev.fromId === activeAgent.id || ev.toId === activeAgent.id);
    const sorted = [...base].sort((a, b) => (a.time - b.time) || (a.seq - b.seq));
    if (isRootScope && foldState.hiddenIds.size > 0) {
      const shown = sorted.filter(
        (ev) => !foldState.hiddenIds.has(ev.fromId) && !foldState.hiddenIds.has(ev.toId),
      );
      return { timelineEvents: shown, foldedEventsCount: sorted.length - shown.length };
    }
    return { timelineEvents: sorted, foldedEventsCount: 0 };
  }, [events, activeAgent, foldState.hiddenIds]);

  const allSubagentTasks = useMemo(
    () => tasks.length > 0 && tasks.every((tk) => tk.kind === 'subagent'),
    [tasks],
  );

  if (loading && !fleet) {
    return (
      <div className="lc-pulse">
        <div className="lc-card" style={{ height: 110 }}>
          <div className="lc-skel" style={{ width: '40%', height: 16, marginBottom: 10 }} />
          <div className="lc-skel" style={{ width: '65%', height: 12 }} />
        </div>
      </div>
    );
  }

  if (!fleet || fleet.agents.length === 0) {
    return (
      <div className="lc-pulse">
        <Card title={t('fleet.title')} icon={<IconNetwork />}>
          {error ? (
            <div className="ci-alert danger" role="alert">
              <span className="ci-alert-text">多代理数据加载失败：{error}</span>
              {onRetry ? (
                <div className="ci-alert-actions">
                  <button type="button" className="ci-ghost-btn" onClick={onRetry}>
                    重试
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="lc-empty">{t('fleet.empty')}</div>
          )}
        </Card>
      </div>
    );
  }

  return (
    <div className="lc-pulse">
      {error ? (
        <div className="ci-alert danger" role="alert">
          <span className="ci-alert-text">刷新失败（当前展示上次结果）：{error}</span>
          {onRetry ? (
            <div className="ci-alert-actions">
              <button type="button" className="ci-ghost-btn" onClick={onRetry}>
                重试
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Compact Header */}
      {(() => {
        const allPrompt = totalFleetInput + totalFleetCache;
        const allHit = allPrompt > 0 ? fmtPct((totalFleetCache / allPrompt) * 100) : '';
        const allSafe = Math.max(1, totalFleetBilled);
        const subPrompt = subFleetInput + subFleetCache;
        const subHit = subPrompt > 0 ? fmtPct((subFleetCache / subPrompt) * 100) : '0%';
        const headerTitle =
          fleet.swarmTitle ||
          (fleet.source === 'swarm'
            ? 'Swarm 协作'
            : fleet.source === 'hybrid'
              ? 'Swarm · 子代理'
              : '子代理协作');
        const billedTip: TipSpec = {
          head: `全队总消耗 · ${fmtCompact(totalFleetBilled)}`,
          rows: [
            ...(subFleetCount > 0
              ? [
                  {
                    label: '主会话',
                    value: fmtCompact(rootFleetBilled),
                    sub: fmtPct((rootFleetBilled / allSafe) * 100, 0),
                    color: 'var(--color-slate-500)',
                  },
                  {
                    label: `${subFleetCount} 子代理`,
                    value: fmtCompact(subFleetBilled),
                    sub: fmtPct((subFleetBilled / allSafe) * 100, 0),
                    color: 'var(--color-violet-500)',
                  },
                ]
              : []),
            {
              label: '全队新输入',
              value: fmtCompact(totalFleetInput),
              sub: fmtPct((totalFleetInput / allSafe) * 100),
              color: 'var(--color-blue-500)',
            },
            {
              label: '全队 Cache',
              value: fmtCompact(totalFleetCache),
              sub: fmtPct((totalFleetCache / allSafe) * 100),
              color: 'var(--color-green-500)',
            },
            {
              label: '全队输出',
              value: fmtCompact(totalFleetOutput),
              sub: fmtPct((totalFleetOutput / allSafe) * 100),
              color: 'var(--color-amber-500)',
            },
          ],
          foot:
            subFleetCount > 0
              ? `全队命中 ${allHit || '0%'} · 子代理命中 ${subHit}`
              : `缓存命中率 ${allHit || '0%'}`,
        };
        const waitingCount = fleet.agents.filter((a) => a.status === 'waiting').length;
        const blockedTaskCount = fleet.tasks.filter((t) => t.status === 'blocked').length;
        const activeTaskCount = fleet.tasks.filter((t) => t.status === 'in_progress').length;
        const headerStateClass =
          fleet.stats.running > 0
            ? 'running'
            : blockedTaskCount > 0
              ? 'blocked'
              : waitingCount > 0 || activeTaskCount > 0
                ? 'waiting'
                : '';
        return (
          <header className="lc-pulse-header">
            <div className="lc-pulse-head-row">
              <h2 className="lc-pulse-title" title={headerTitle}>
                {headerTitle}
              </h2>
              <span className={`lc-pulse-state ${headerStateClass}`}>
                {fleet.stats.running > 0 ? (
                  <>
                    <i className="lc-live-dot" aria-hidden="true" />
                    {fleet.stats.running} 运行中
                  </>
                ) : waitingCount > 0 ? (
                  blockedTaskCount > 0 ? `${waitingCount} 待命 · ${blockedTaskCount} 阻塞` : `${waitingCount} 待命`
                ) : blockedTaskCount > 0 ? (
                  `${blockedTaskCount} 已阻塞`
                ) : activeTaskCount > 0 ? (
                  '进行中'
                ) : (
                  '已结束'
                )}
              </span>
            </div>
            <div className="lc-pulse-metrics">
              <span className="lc-pulse-metric">
                <b>{fleet.stats.agents}</b> 代理
              </span>
              <span className="lc-pulse-metric">
                <b>{fleet.stats.tasks}</b> 任务
              </span>
              <span className="lc-pulse-metric lc-pulse-metric-billed" {...tip<HTMLSpanElement>(billedTip)}>
                消耗 <b>{fmtCompact(totalFleetBilled)}</b>
                {subFleetCount > 0 ? (
                  <em>（主 {fmtCompact(rootFleetBilled)} · 子 {fmtCompact(subFleetBilled)}）</em>
                ) : null}
              </span>
              {allHit ? (
                <span className="lc-pulse-metric">
                  命中 <b>{allHit}</b>
                </span>
              ) : null}
            </div>
          </header>
        );
      })()}

      {/* 1. Agent Network Tree */}
      <FleetNetworkGraph
        totalAgentCount={agents.length}
        visibleAgents={foldState.visibleAgents}
        foldedGroup={foldState.foldedGroup}
        dimmedIds={foldState.dimmedIds}
        hiddenCount={foldState.hiddenCount}
        collapsibleCount={foldState.collapsibleCount}
        foldedLabel={foldState.foldedLabel}
        activeAgent={activeAgent}
        locale={locale}
        onSelectAgent={setSelectedAgentId}
        onExpandHistory={() => setShowAllHistory(true)}
        onCollapseHistory={() => {
          setShowAllHistory(false);
          if (selectedAgentId && foldState.collapsibleIds.has(selectedAgentId)) {
            setSelectedAgentId(null);
          }
        }}
        onInspectSession={onInspectSession}
        onToast={onToast}
      />

      {/* 2. Linked Delegations & Subagent Results */}
      <Card
        title={allSubagentTasks || fleet.source === 'subagents' ? '子代理委派任务 (Subagent)' : '委派与协作任务'}
        icon={<IconList />}
        right={
          <span className="lc-card-sub">
            {activeAgent && !activeAgent.isRoot
              ? `仅看 ${activeAgent.name} · ${visibleTasks.length} 项`
              : foldedTasksCount > 0
                ? `显示 ${visibleTasks.length} 项 · 已折叠 ${foldedTasksCount} 项`
                : `全部委派 · ${visibleTasks.length} 项`}
          </span>
        }
      >
        {visibleTasks.length === 0 && foldedTasksCount === 0 ? (
          <div className="lc-empty">当前节点暂无委派任务记录</div>
        ) : (
          <div className="lc-task-list">
            {visibleTasks.map((tk) => {
              const owner = agentById.get(tk.ownerId);
              const isOpen = expandedTaskId === tk.id;
              const desc = tk.description ? makeBrief(tk.description) : null;
              const rep = tk.reply ? makeBrief(tk.reply) : null;
              const canExpand = Boolean(desc?.expandable || rep?.expandable);
              const ownerText = `执行者：${tk.ownerName}${owner ? `${owner.shortModel ? ` · ${owner.shortModel}` : ''} · 消耗 ${fmtCompact(owner.totalBilledTokens)}` : ''}`;
              return (
                <div
                  key={tk.id}
                  className="lc-task-item"
                  style={{ '--lc-task-hue': owner?.hue || 'var(--lc-brand)' } as CSSProperties}
                >
                  <div className="lc-task-head">
                    {!allSubagentTasks ? (
                      <span className={`lc-role-pill ${tk.kind === 'workstream' ? 'root' : 'sub'}`}>
                        {tk.kind === 'workstream' ? 'Swarm' : 'Subagent'}
                      </span>
                    ) : null}
                    <span className="lc-task-subject" title={tk.subject}>
                      {tk.subject}
                    </span>
                    <span className="lc-br-tag">{TASK_STATUS_LABEL[tk.status] || tk.status}</span>
                    {tk.createdAt ? (
                      <span className="lc-card-sub" style={{ marginLeft: 0 }}>
                        {fmtTime(tk.createdAt)}
                      </span>
                    ) : null}
                  </div>

                  {desc ? (
                    <div className="lc-task-body">
                      <span className="lc-task-label">指令</span>
                      <span className={isOpen ? 'lc-task-full' : ''}>{isOpen ? tk.description : desc.brief}</span>
                    </div>
                  ) : null}

                  {rep ? (
                    <div className="lc-task-body reply">
                      <span className="lc-task-label">结论</span>
                      <span className={isOpen ? 'lc-task-full' : ''}>{isOpen ? tk.reply : rep.brief}</span>
                    </div>
                  ) : null}

                  <div className="lc-task-foot">
                    <span className="lc-task-owner" title={ownerText}>
                      {ownerText}
                    </span>
                    <div className="lc-task-actions">
                      {canExpand ? (
                        <button
                          type="button"
                          className="lc-pill-btn muted"
                          onClick={() => setExpandedTaskId(isOpen ? null : tk.id)}
                        >
                          {isOpen ? '收起全文' : '展开全文'}
                        </button>
                      ) : null}
                      {owner?.hasTranscript ? (
                        <button
                          type="button"
                          className="lc-pill-btn"
                          onClick={() => onInspectSession(owner.id)}
                        >
                          查看上下文
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}

            {foldedTasksCount > 0 ? (
              <button
                type="button"
                className="lc-fleet-fold-bar"
                onClick={() => setShowAllHistory(true)}
              >
                <span>已随网络图折叠 {foldedTasksCount} 项{foldState.foldedLabel}子代理任务</span>
                <span className="lc-fleet-fold-cta">展开全部 ▾</span>
              </button>
            ) : null}
          </div>
        )}
      </Card>

      {/* 3. Chronological Main <-> Subagent Interaction Timeline (with real Prompt/Message/Reply bodies) */}
      {timelineEvents.length > 0 || foldedEventsCount > 0 ? (
        <Card
          title="主从交互时间线"
          icon={<IconList />}
          right={
            <span className="lc-card-sub">
              {activeAgent && !activeAgent.isRoot ? `${activeAgent.name} · ` : ''}
              {foldedEventsCount > 0
                ? `显示 ${timelineEvents.length} 条 · 已折叠 ${foldedEventsCount} 条`
                : `${timelineEvents.length} 条 · 点击展开全文`}
            </span>
          }
        >
          <div className="lc-ft-list">
            {timelineEvents.map((ev) => {
              const fromAgent = agentById.get(ev.fromId);
              const toAgent = agentById.get(ev.toId);
              const subjectAgent =
                fromAgent && !fromAgent.isRoot
                  ? fromAgent
                  : toAgent && !toAgent.isRoot
                    ? toAgent
                    : fromAgent || toAgent;
              const railHue = subjectAgent?.hue || 'var(--lc-brand)';
              const isOpen = expandedEventId === ev.id;
              const body = makeBrief(ev.text || ev.preview);

              const kindText =
                ev.kind === 'delegation'
                  ? '↘ 发起委派'
                  : ev.kind === 'report'
                    ? '↗ 返回汇报'
                    : ev.kind === 'board'
                      ? '◈ 协作板'
                      : fromAgent?.isRoot || (toAgent && toAgent.parentId === ev.fromId)
                        ? '↘ 追问'
                        : '⇄ 协作';

              const renderParty = (agent: FleetAgent | undefined, fallbackName: string) => {
                if (agent?.isRoot) {
                  return (
                    <span className="lc-ft-party root" title={`主会话：${agent.name}`}>
                      主会话
                    </span>
                  );
                }
                const display = agent?.name || fallbackName;
                return (
                  <span className="lc-ft-party sub" title={display}>
                    <i className="lc-ft-party-dot" style={{ background: agent?.hue || 'var(--lc-brand)' }} />
                    <span>{display}</span>
                  </span>
                );
              };

              return (
                <div
                  key={ev.id}
                  className="lc-ft-row"
                  style={{ '--lc-ch-a': railHue } as CSSProperties}
                >
                  <div className="lc-ft-axis" aria-hidden="true">
                    <span className="lc-ft-dot" />
                    <span className="lc-ft-line" />
                  </div>
                  <div className={`lc-ft-card kind-${ev.kind}`}>
                    {body.expandable ? (
                      <button
                        type="button"
                        className="lc-ft-head"
                        aria-expanded={isOpen}
                        onClick={() => setExpandedEventId(isOpen ? null : ev.id)}
                      >
                        <span className={`lc-ft-kind kind-${ev.kind}`}>{kindText}</span>
                        <span className="lc-ft-route">
                          {renderParty(fromAgent, ev.fromName)}
                          <span className="lc-ft-arrow" aria-hidden="true">
                            →
                          </span>
                          {renderParty(toAgent, ev.toName)}
                        </span>
                        <span className="lc-ft-toggle">{isOpen ? '收起 ▴' : '展开 ▾'}</span>
                        <span className="lc-event-at">{fmtTime(ev.time)}</span>
                      </button>
                    ) : (
                      <div className="lc-ft-head static">
                        <span className={`lc-ft-kind kind-${ev.kind}`}>{kindText}</span>
                        <span className="lc-ft-route">
                          {renderParty(fromAgent, ev.fromName)}
                          <span className="lc-ft-arrow" aria-hidden="true">
                            →
                          </span>
                          {renderParty(toAgent, ev.toName)}
                        </span>
                        <span className="lc-event-at">{fmtTime(ev.time)}</span>
                      </div>
                    )}
                    <div
                      className={`lc-ft-content ${body.expandable && !isOpen ? 'clickable' : ''} ${isOpen ? 'open' : ''}`}
                      onClick={() => {
                        if (body.expandable && !isOpen) setExpandedEventId(ev.id);
                      }}
                    >
                      {isOpen ? ev.text : body.brief}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {foldedEventsCount > 0 ? (
            <button
              type="button"
              className="lc-fleet-fold-bar"
              style={{ marginTop: timelineEvents.length > 0 ? 8 : 0 }}
              onClick={() => setShowAllHistory(true)}
            >
              <span>已随网络图折叠 {foldedEventsCount} 条{foldState.foldedLabel}子代理交互</span>
              <span className="lc-fleet-fold-cta">展开全部 ▾</span>
            </button>
          ) : null}
        </Card>
      ) : null}
    </div>
  );
}
