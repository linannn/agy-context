import { useEffect, useMemo, useState } from 'react';
import type { FleetAgent, FleetSnapshot } from '../../shared/types.ts';
import { CATS, pressureColorOf } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtPct, fmtRelativeTime, fmtTime, initialsOf } from '../../shared/format.ts';
import { currentHostConversationId, openHostConversation } from '../api.ts';
import { makeT, type Locale } from '../i18n.ts';
import { Card, IconList, IconNetwork } from './Primitives.tsx';

const INACTIVE_FOLD_MS = 2 * 60 * 60 * 1000; // 2 hours
const FOLD_MIN_TOTAL_SUBS = 4; // Only fold when total non-root subagents > 3
const KEEP_MIN_VISIBLE_SUBS = 2; // Always keep at least the 2 most recently active subagents visible
const MIN_FOLD_GROUP = 2; // Collapse into a summary node only when >= 2 agents fold

interface FoldedGroupInfo {
  parentId: string;
  count: number;
  latestTs: number;
  totalBilled: number;
}

type LaidNode =
  | {
      kind: 'agent';
      id: string;
      parentId: string | null;
      agent: FleetAgent;
      x: number;
      y: number;
      w: number;
      h: number;
    }
  | {
      kind: 'folded';
      id: '__folded__';
      parentId: string;
      count: number;
      latestTs: number;
      totalBilled: number;
      x: number;
      y: number;
      w: number;
      h: number;
    };

function activityTsOf(agent: FleetAgent): number {
  return agent.updatedAt || agent.createdAt || 0;
}

function compareAgents(a: FleetAgent, b: FleetAgent): number {
  if (a.isRoot !== b.isRoot) return a.isRoot ? -1 : 1;
  const aRun = a.status === 'running';
  const bRun = b.status === 'running';
  if (aRun !== bRun) return aRun ? -1 : 1;
  const diffAct = activityTsOf(b) - activityTsOf(a);
  if (diffAct !== 0) return diffAct;
  const diffCreate = (b.createdAt || 0) - (a.createdAt || 0);
  if (diffCreate !== 0) return diffCreate;
  return a.name.localeCompare(b.name);
}

const STATUS_LABEL: Record<FleetAgent['status'], string> = {
  running: '运行中',
  waiting: '等待中',
  idle: '空闲',
  done: '已完成',
  failed: '失败',
  killed: '已终止',
};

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

function layoutAgentTree(
  agents: readonly FleetAgent[],
  foldedGroup: FoldedGroupInfo | null,
): { nodes: LaidNode[]; width: number; height: number } {
  if (agents.length === 0) return { nodes: [], width: 0, height: 0 };
  const CARD_W = 224;
  const CARD_H = 128;
  const GAP_X = 18;
  const GAP_Y = 40;

  type TreeEntry =
    | { kind: 'agent'; id: string; parentId: string | null; agent: FleetAgent }
    | { kind: 'folded'; id: '__folded__'; parentId: string; count: number; latestTs: number; totalBilled: number };

  const byId = new Map(agents.map((a) => [a.id, a]));
  const children = new Map<string, FleetAgent[]>();
  const roots: FleetAgent[] = [];

  for (const a of agents) {
    if (!a.parentId || !byId.has(a.parentId) || a.parentId === a.id) {
      roots.push(a);
    } else {
      const list = children.get(a.parentId) || [];
      list.push(a);
      children.set(a.parentId, list);
    }
  }
  if (roots.length === 0) roots.push(agents[0]);
  roots.sort(compareAgents);
  for (const list of children.values()) {
    list.sort(compareAgents);
  }

  const foldedAttachId = foldedGroup && byId.has(foldedGroup.parentId) ? foldedGroup.parentId : null;
  let foldedPlaced = false;

  const levels: TreeEntry[][] = [];
  const visited = new Set<string>();
  let frontier: TreeEntry[] = roots.map((agent) => ({
    kind: 'agent',
    id: agent.id,
    parentId: null,
    agent,
  }));

  while (frontier.length > 0) {
    const cur: TreeEntry[] = [];
    const next: TreeEntry[] = [];
    for (const entry of frontier) {
      if (visited.has(entry.id)) continue;
      visited.add(entry.id);
      cur.push(entry);
      if (entry.kind === 'agent') {
        for (const ch of children.get(entry.id) || []) {
          if (!visited.has(ch.id)) {
            next.push({ kind: 'agent', id: ch.id, parentId: entry.id, agent: ch });
          }
        }
        if (foldedGroup && foldedAttachId === entry.id && !foldedPlaced) {
          foldedPlaced = true;
          next.push({
            kind: 'folded',
            id: '__folded__',
            parentId: entry.id,
            count: foldedGroup.count,
            latestTs: foldedGroup.latestTs,
            totalBilled: foldedGroup.totalBilled,
          });
        }
      }
    }
    if (cur.length > 0) levels.push(cur);
    frontier = next;
  }
  const orphans = agents.filter((a) => !visited.has(a.id)).sort(compareAgents);
  if (orphans.length > 0) {
    levels.push(orphans.map((agent) => ({ kind: 'agent', id: agent.id, parentId: null, agent })));
  }

  const maxCols = Math.max(1, ...levels.map((l) => l.length));
  const width = maxCols * CARD_W + (maxCols - 1) * GAP_X + 12;
  const height = levels.length * CARD_H + (levels.length - 1) * GAP_Y + 12;

  const nodes: LaidNode[] = [];
  levels.forEach((lvl, depth) => {
    const rowW = lvl.length * CARD_W + (lvl.length - 1) * GAP_X;
    const startX = Math.max(6, (width - rowW) / 2);
    const y = 6 + depth * (CARD_H + GAP_Y);
    lvl.forEach((entry, idx) => {
      const box = { x: startX + idx * (CARD_W + GAP_X), y, w: CARD_W, h: CARD_H };
      if (entry.kind === 'agent') {
        nodes.push({ ...entry, ...box });
      } else {
        nodes.push({ ...entry, ...box });
      }
    });
  });

  return { nodes, width, height };
}

export function FleetView(props: {
  fleet: FleetSnapshot | null;
  loading: boolean;
  locale: Locale;
  onInspectSession: (convId: string) => void;
  onToast: (msg: string) => void;
}) {
  const { fleet, loading, locale, onInspectSession, onToast } = props;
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

  const tree = useMemo(
    () => layoutAgentTree(foldState.visibleAgents, foldState.foldedGroup),
    [foldState.visibleAgents, foldState.foldedGroup],
  );
  const posById = useMemo(() => new Map(tree.nodes.map((n) => [n.id, n])), [tree.nodes]);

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

  const hostConvId = currentHostConversationId();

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
          <div className="lc-empty">{t('fleet.empty')}</div>
        </Card>
      </div>
    );
  }

  const isSelectedHost = Boolean(activeAgent && hostConvId && activeAgent.id === hostConvId);

  return (
    <div className="lc-pulse">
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
      <Card
        title="智能体网络"
        icon={<IconNetwork />}
        right={
          foldState.collapsibleCount > 0 ? (
            <div className="lc-fleet-card-right">
              <span className="lc-card-sub" style={{ marginLeft: 0 }}>
                共 {agents.length} 个
              </span>
              <button
                type="button"
                className="lc-pill-btn muted lc-fold-toggle-btn"
                onClick={() => {
                  setShowInactive(false);
                  if (selectedAgentId && foldState.collapsibleIds.has(selectedAgentId)) {
                    setSelectedAgentId(null);
                  }
                }}
              >
                收起 {foldState.collapsibleCount} 个不活跃 ▴
              </button>
            </div>
          ) : (
            <span className="lc-card-sub">
              {foldState.hiddenCount > 0
                ? `已显示 ${foldState.visibleAgents.length}/${agents.length} 个 · 折叠 ${foldState.hiddenCount} 个不活跃`
                : `按活跃排序 · 共 ${agents.length} 个`}
            </span>
          )
        }
      >
        <div className="lc-agents-stage">
          <div className="lc-agents-canvas" style={{ width: tree.width, height: tree.height }}>
            <svg className="lc-agents-svg" width={tree.width} height={tree.height}>
              <defs>
                {tree.nodes.map((node, idx) => {
                  const fill = node.kind === 'agent' ? node.agent.hue : 'var(--lc-fg-3)';
                  return (
                    <marker
                      key={`mk-${idx}`}
                      id={`lc-arrow-${idx}`}
                      viewBox="0 0 10 10"
                      refX="7"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 1 1 L 9 5 L 1 9 z" fill={fill} fillOpacity={node.kind === 'agent' ? '0.8' : '0.65'} />
                    </marker>
                  );
                })}
              </defs>
              {tree.nodes.map((node, idx) => {
                const pid = node.parentId;
                if (!pid) return null;
                const parent = posById.get(pid);
                if (!parent) return null;
                const x1 = parent.x + parent.w / 2;
                const y1 = parent.y + parent.h;
                const x2 = node.x + node.w / 2;
                const y2 = node.y - 2;
                const midY = (y1 + y2) / 2;
                const d = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
                if (node.kind === 'folded') {
                  return (
                    <path
                      key={`${pid}-folded`}
                      d={d}
                      fill="none"
                      stroke="var(--lc-border-4)"
                      strokeWidth={1.5}
                      strokeDasharray="4 4"
                      markerEnd={`url(#lc-arrow-${idx})`}
                    />
                  );
                }
                const live = node.agent.status === 'running';
                return (
                  <g key={`${pid}-${node.agent.id}`}>
                    <path
                      d={d}
                      fill="none"
                      stroke={node.agent.hue}
                      strokeWidth={live ? 2 : 1.5}
                      strokeOpacity={live ? 0.9 : 0.55}
                      markerEnd={`url(#lc-arrow-${idx})`}
                    />
                    {live ? (
                      <path
                        d={d}
                        fill="none"
                        stroke="var(--lc-layer-1)"
                        strokeWidth="2"
                        strokeDasharray="2 7"
                        style={{ animation: 'lc-agent-flow 0.9s linear infinite' }}
                      />
                    ) : null}
                  </g>
                );
              })}
            </svg>

            {tree.nodes.map((node) => {
              if (node.kind === 'folded') {
                return (
                  <button
                    key={node.id}
                    type="button"
                    className="lc-agent-card lc-agent-card-folded"
                    style={{ left: node.x, top: node.y, width: node.w }}
                    title={`点击展开 ${node.count} 个超过 2 小时未活跃的子代理`}
                    onClick={() => setShowInactive(true)}
                  >
                    <div className="lc-agent-roles">
                      <span className="lc-role-pill folded">已折叠</span>
                      <span className="spacer" />
                      <span className="lc-agent-time">超过 2 小时未活跃</span>
                    </div>
                    <div className="lc-folded-title">+{node.count} 个不活跃子代理</div>
                    <div className="lc-folded-sub">
                      {node.latestTs > 0 ? `最近 ${fmtRelativeTime(node.latestTs, locale)} · ` : ''}
                      累计消耗 {fmtCompact(node.totalBilled)}
                    </div>
                    <div className="lc-folded-cta">点击展开全部 ▾</div>
                  </button>
                );
              }

              const { agent, x, y, w } = node;
              const selected = activeAgent?.id === agent.id;
              const isStale = foldState.staleIds.has(agent.id);
              const actTs = activityTsOf(agent);
              const tot = Math.max(1, agent.promptTokens);
              return (
                <button
                  key={agent.id}
                  type="button"
                  aria-pressed={selected}
                  className={`lc-agent-card ${agent.isRoot ? 'lc-agent-card-root' : ''} ${agent.isSelf ? 'lc-agent-card-self' : ''} ${isStale ? 'lc-agent-card-stale' : ''} ${selected ? 'lc-agent-card-pinned' : ''}`}
                  style={{ left: x, top: y, width: w, '--lc-member-hue': agent.hue } as React.CSSProperties}
                  onClick={() => setSelectedAgentId(agent.id)}
                >
                  <div className="lc-agent-roles">
                    <span className={`lc-role-pill ${agent.isRoot ? 'root' : 'sub'}`}>
                      {agent.isRoot ? '主会话' : '子代理'}
                    </span>
                    {agent.isSelf ? (
                      <span className="lc-role-pill self">
                        <i className="lc-self-dot" aria-hidden="true" />
                        当前
                      </span>
                    ) : null}
                    <span className="spacer" />
                    {actTs > 0 ? (
                      <span className="lc-agent-time" title={`最后活跃 ${fmtTime(actTs)}`}>
                        {fmtRelativeTime(actTs, locale)}
                      </span>
                    ) : null}
                    <span
                      className="lc-br-tag"
                      style={{
                        color:
                          agent.status === 'running'
                            ? 'var(--lc-success)'
                            : agent.status === 'failed'
                              ? 'var(--lc-error)'
                              : 'var(--lc-fg-2)',
                      }}
                    >
                      {STATUS_LABEL[agent.status] || agent.status}
                    </span>
                  </div>

                  <div className="lc-agent-head">
                    <span className="lc-avatar lc-avatar-sm" style={{ '--lc-av-hue': agent.hue } as React.CSSProperties}>
                      {initialsOf(agent.name)}
                    </span>
                    <span className="lc-agent-name" title={agent.name}>
                      {agent.name}
                    </span>
                  </div>

                  <div className="lc-agent-duty" title={agent.duty}>
                    {agent.duty}
                  </div>

                  <div className="lc-agent-bar">
                    {CATS.map((c) => {
                      const v = agent.breakdown[c.key] || 0;
                      if (v <= 0) return null;
                      return (
                        <span
                          key={c.key}
                          style={{ width: `${(v / tot) * 100}%`, background: c.color, height: '100%' }}
                        />
                      );
                    })}
                  </div>
                  <div className="lc-agent-meta">
                    <span>
                      上下文 {fmtCompact(agent.promptTokens)} · 消耗 {fmtCompact(agent.totalBilledTokens)}
                    </span>
                    <b style={{ color: pressureColorOf(agent.occupancyPct) }}>
                      {fmtPct(agent.occupancyPct, 0)}
                    </b>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Single-row stable action bar; hides no-op "打开会话" when already on host conversation */}
        {activeAgent ? (
          <div className="lc-agent-actions">
            <div className="lc-agent-actions-info">
              <div className="lc-agent-actions-title">
                <span className={`lc-role-pill ${activeAgent.isRoot ? 'root' : 'sub'}`}>
                  {activeAgent.isRoot ? '主会话' : '子代理'}
                </span>
                <strong title={activeAgent.name}>{activeAgent.name}</strong>
              </div>
              <div className="lc-agent-actions-sub">
                {activeAgent.shortModel || '未知模型'} · 累计消耗 {fmtCompact(activeAgent.totalBilledTokens)} ·{' '}
                {activeAgent.steps} 步
                {activeAgent.activeMs > 0 ? ` · ${fmtDuration(activeAgent.activeMs)}` : ''}
                {activityTsOf(activeAgent) > 0
                  ? ` · 活跃于 ${fmtRelativeTime(activityTsOf(activeAgent), locale)}`
                  : ''}
              </div>
            </div>
            <div className="lc-agent-actions-btns">
              {activeAgent.hasTranscript ? (
                <button
                  type="button"
                  className="lc-pill-btn"
                  onClick={() => onInspectSession(activeAgent.id)}
                >
                  {activeAgent.isSelf ? '查看总览' : t('fleet.inspectHere')}
                </button>
              ) : null}
              {!isSelectedHost ? (
                <button
                  type="button"
                  className="lc-pill-btn"
                  onClick={() => {
                    if (!openHostConversation(activeAgent.id)) {
                      onToast('打开会话需在 Antigravity 桌面端中运行');
                    }
                  }}
                >
                  {t('fleet.openConv')}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </Card>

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
              const ownerText = `执行者：${tk.ownerName}${owner ? ` · ${owner.shortModel} · 消耗 ${fmtCompact(owner.totalBilledTokens)}` : ''}`;
              return (
                <div
                  key={tk.id}
                  className="lc-task-item"
                  style={{ '--lc-task-hue': owner?.hue || 'var(--lc-brand)' } as React.CSSProperties}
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
                  style={{ '--lc-ch-a': railHue } as React.CSSProperties}
                >
                  <div className="lc-ft-axis" aria-hidden="true">
                    <span className="lc-ft-dot" />
                    <span className="lc-ft-line" />
                  </div>
                  <div className={`lc-ft-card kind-${ev.kind}`}>
                    <button
                      type="button"
                      className={`lc-ft-head ${body.expandable ? '' : 'static'}`}
                      aria-expanded={body.expandable ? isOpen : undefined}
                      onClick={() => body.expandable && setExpandedEventId(isOpen ? null : ev.id)}
                    >
                      <span className={`lc-ft-kind kind-${ev.kind}`}>{kindText}</span>
                      <span className="lc-ft-route">
                        {renderParty(fromAgent, ev.fromName)}
                        <span className="lc-ft-arrow" aria-hidden="true">
                          →
                        </span>
                        {renderParty(toAgent, ev.toName)}
                      </span>
                      {body.expandable ? (
                        <span className="lc-ft-toggle">{isOpen ? '收起 ▴' : '展开 ▾'}</span>
                      ) : null}
                      <span className="lc-event-at">{fmtTime(ev.time)}</span>
                    </button>
                    <div
                      className={`lc-ft-content ${body.expandable ? 'clickable' : ''} ${isOpen ? 'open' : ''}`}
                      onClick={() => body.expandable && setExpandedEventId(isOpen ? null : ev.id)}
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
