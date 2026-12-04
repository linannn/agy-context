import type { CSSProperties } from 'react';
import { useEffect, useMemo, useState } from 'react';
import type { FleetAgent, FleetSnapshot } from '../../shared/types.ts';
import { fmtCompact, fmtTime } from '../../shared/format.ts';
import { makeT, type Locale } from '../i18n.ts';
import {
  activityTsOf,
  compareAgents,
  FleetNetworkGraph,
  type FoldedGroupInfo,
} from './FleetNetworkGraph.tsx';
import { Card, IconList, IconNetwork } from './Primitives.tsx';

const INACTIVE_FOLD_MS = 2 * 60 * 60 * 1000; // 2 hours
const FOLD_MIN_TOTAL_SUBS = 4; // Only fold when total non-root subagents > 3
const KEEP_MIN_VISIBLE_SUBS = 2; // Always keep at least the 2 most recently active subagents visible
const MIN_FOLD_GROUP = 2; // Collapse into a summary node only when >= 2 agents fold

const TASK_STATUS_LABEL: Record<'in_progress' | 'pending' | 'done' | 'failed', string> = {
  in_progress: '进行中',
  pending: '等待中',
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

  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setSelectedAgentId(null);
    setShowInactive(false);
    setExpandedTaskId(null);
    setExpandedEventId(null);
  }, [fleet?.rootId, fleet?.currentId]);

  useEffect(() => {
    setNowMs(Date.now());
  }, [fleet]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const agents = fleet?.agents || [];
  const events = fleet?.events || [];
  const tasks = fleet?.tasks || [];

  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const activeAgent = useMemo(() => {
    if (selectedAgentId && agentById.has(selectedAgentId)) return agentById.get(selectedAgentId)!;
    if (fleet?.currentId && agentById.has(fleet.currentId)) return agentById.get(fleet.currentId)!;
    return agents[0] || null;
  }, [selectedAgentId, agentById, fleet?.currentId, agents]);

  const totalFleetBilled = useMemo(
    () => agents.reduce((acc, a) => acc + (a.totalBilledTokens || 0), 0),
    [agents],
  );

  // Identify stale (>2h inactive) one-off subagents and fold when total subagents > 3
  const foldState = useMemo(() => {
    const staleIds = new Set<string>();
    const isStale = (a: FleetAgent): boolean => {
      const ts = activityTsOf(a);
      return !a.isRoot && !a.isSelf && a.status !== 'running' && ts > 0 && nowMs - ts > INACTIVE_FOLD_MS;
    };
    for (const a of agents) {
      if (isStale(a)) staleIds.add(a.id);
    }

    const computeVisible = (protectSelectedId: string | null): { visible: FleetAgent[]; hidden: FleetAgent[] } => {
      const nonRoot = agents.filter((a) => !a.isRoot);
      if (nonRoot.length < FOLD_MIN_TOTAL_SUBS) {
        return { visible: agents, hidden: [] };
      }
      const protectedIds = new Set<string>();
      const sortedSubs = [...nonRoot].sort(compareAgents);
      for (const recentSub of sortedSubs.slice(0, KEEP_MIN_VISIBLE_SUBS)) {
        protectedIds.add(recentSub.id);
      }
      for (const a of agents) {
        if (a.isRoot || a.isSelf || a.status === 'running' || !staleIds.has(a.id) || a.id === protectSelectedId) {
          protectedIds.add(a.id);
        }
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
    const shouldFold = !showInactive && currentSplit.hidden.length >= MIN_FOLD_GROUP;
    const canCollapse = showInactive && collapseSplit.hidden.length >= MIN_FOLD_GROUP;
    const collapsibleIds = new Set(collapseSplit.hidden.map((a) => a.id));

    if (!shouldFold) {
      return {
        staleIds,
        collapsibleIds,
        hiddenIds: new Set<string>(),
        visibleAgents: agents,
        foldedGroup: null as FoldedGroupInfo | null,
        hiddenCount: 0,
        collapsibleCount: canCollapse ? collapseSplit.hidden.length : 0,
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
        }
      : null;

    return {
      staleIds,
      collapsibleIds,
      hiddenIds,
      visibleAgents: currentSplit.visible,
      foldedGroup,
      hiddenCount: currentSplit.hidden.length,
      collapsibleCount: 0,
    };
  }, [agents, agentById, selectedAgentId, showInactive, nowMs, fleet?.rootId]);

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
      <header className="lc-pulse-header">
        <div>
          <div className="lc-pulse-eyebrow">
            {fleet.source === 'swarm'
              ? 'SWARM 协作'
              : fleet.source === 'hybrid'
                ? 'SWARM · 子代理协作'
                : '主会话 · 子代理拓扑'}
          </div>
          <div className="lc-pulse-title-row">
            <span className="lc-pulse-beacon" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <h2>{fleet.swarmTitle || '多代理拓扑'}</h2>
          </div>
          <p className="lc-pulse-sub">点击节点联动下方任务与时间线：选主会话看全局，选子代理看其明细</p>
        </div>

        <div className="lc-pulse-stats">
          <div className="lc-pulse-stat">
            <span>智能体</span>
            <b>{fleet.stats.agents}</b>
          </div>
          <div className="lc-pulse-stat lc-pulse-stat-run">
            <span>运行中</span>
            <b>{fleet.stats.running}</b>
          </div>
          <div className="lc-pulse-stat">
            <span>委派任务</span>
            <b>{fleet.stats.tasks}</b>
          </div>
          <div className="lc-pulse-stat lc-pulse-stat-msg">
            <span>总消耗</span>
            <b>{fmtCompact(totalFleetBilled)}</b>
          </div>
        </div>
      </header>

      {/* 1. Agent Network Tree */}
      <FleetNetworkGraph
        totalAgentCount={agents.length}
        visibleAgents={foldState.visibleAgents}
        foldedGroup={foldState.foldedGroup}
        staleIds={foldState.staleIds}
        hiddenCount={foldState.hiddenCount}
        collapsibleCount={foldState.collapsibleCount}
        activeAgent={activeAgent}
        locale={locale}
        onSelectAgent={setSelectedAgentId}
        onExpandInactive={() => setShowInactive(true)}
        onCollapseInactive={() => {
          setShowInactive(false);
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
                onClick={() => setShowInactive(true)}
              >
                <span>已随网络图折叠 {foldedTasksCount} 项不活跃子代理任务</span>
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
              onClick={() => setShowInactive(true)}
            >
              <span>已随网络图折叠 {foldedEventsCount} 条不活跃子代理交互</span>
              <span className="lc-fleet-fold-cta">展开全部 ▾</span>
            </button>
          ) : null}
        </Card>
      ) : null}
    </div>
  );
}
