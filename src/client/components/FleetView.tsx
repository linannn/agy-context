import { useEffect, useMemo, useState } from 'react';
import type { FleetAgent, FleetEvent, FleetSnapshot } from '../../shared/types.ts';
import { CATS, pressureColorOf } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtPct, fmtTime, initialsOf } from '../../shared/format.ts';
import { currentHostConversationId, openHostConversation } from '../api.ts';
import { makeT, type Locale } from '../i18n.ts';
import { Card, IconList, IconNetwork } from './Primitives.tsx';

interface LaidAgent {
  agent: FleetAgent;
  x: number;
  y: number;
  w: number;
  h: number;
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

const EVENT_KIND_LABEL: Record<FleetEvent['kind'], string> = {
  delegation: '发起委派',
  message: '追问消息',
  report: '返回汇报',
  board: '协作板',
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

function layoutAgentTree(agents: readonly FleetAgent[]): { nodes: LaidAgent[]; width: number; height: number } {
  if (agents.length === 0) return { nodes: [], width: 0, height: 0 };
  const CARD_W = 212;
  const CARD_H = 122;
  const GAP_X = 18;
  const GAP_Y = 40;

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

  const levels: FleetAgent[][] = [];
  const visited = new Set<string>();
  let frontier = roots;
  while (frontier.length > 0) {
    const cur: FleetAgent[] = [];
    const next: FleetAgent[] = [];
    for (const a of frontier) {
      if (visited.has(a.id)) continue;
      visited.add(a.id);
      cur.push(a);
      for (const ch of children.get(a.id) || []) {
        if (!visited.has(ch.id)) next.push(ch);
      }
    }
    if (cur.length > 0) levels.push(cur);
    frontier = next;
  }
  const orphans = agents.filter((a) => !visited.has(a.id));
  if (orphans.length > 0) levels.push(orphans);

  const maxCols = Math.max(1, ...levels.map((l) => l.length));
  const width = maxCols * CARD_W + (maxCols - 1) * GAP_X + 12;
  const height = levels.length * CARD_H + (levels.length - 1) * GAP_Y + 12;

  const nodes: LaidAgent[] = [];
  levels.forEach((lvl, depth) => {
    const rowW = lvl.length * CARD_W + (lvl.length - 1) * GAP_X;
    const startX = Math.max(6, (width - rowW) / 2);
    const y = 6 + depth * (CARD_H + GAP_Y);
    lvl.forEach((agent, idx) => {
      nodes.push({
        agent,
        x: startX + idx * (CARD_W + GAP_X),
        y,
        w: CARD_W,
        h: CARD_H,
      });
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
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedAgentId(null);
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

  const totalFleetBilled = useMemo(
    () => agents.reduce((acc, a) => acc + (a.totalBilledTokens || 0), 0),
    [agents],
  );

  const tree = useMemo(() => layoutAgentTree(agents), [agents]);
  const posById = useMemo(() => new Map(tree.nodes.map((n) => [n.agent.id, n])), [tree.nodes]);

  // Direct linkage: Root shows all delegated tasks; clicking a specific subagent filters to that subagent
  const visibleTasks = useMemo(() => {
    if (!activeAgent || activeAgent.isRoot) return tasks;
    return tasks.filter((tk) => tk.ownerId === activeAgent.id);
  }, [tasks, activeAgent]);

  // Chronological interaction timeline (delegations, messages, reports, board posts) linked to active node
  const timelineEvents = useMemo(() => {
    const base =
      !activeAgent || activeAgent.isRoot
        ? events
        : events.filter((ev) => ev.fromId === activeAgent.id || ev.toId === activeAgent.id);
    return [...base].sort((a, b) => (a.time - b.time) || (a.seq - b.seq));
  }, [events, activeAgent]);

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
        right={<span className="lc-card-sub">点击节点联动筛选 · 共 {agents.length} 个</span>}
      >
        <div className="lc-agents-stage">
          <div className="lc-agents-canvas" style={{ width: tree.width, height: tree.height }}>
            <svg className="lc-agents-svg" width={tree.width} height={tree.height}>
              <defs>
                {tree.nodes.map((node, idx) => (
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
                    <path d="M 1 1 L 9 5 L 1 9 z" fill={node.agent.hue} fillOpacity="0.8" />
                  </marker>
                ))}
              </defs>
              {tree.nodes.map((node, idx) => {
                const pid = node.agent.parentId;
                if (!pid) return null;
                const parent = posById.get(pid);
                if (!parent) return null;
                const x1 = parent.x + parent.w / 2;
                const y1 = parent.y + parent.h;
                const x2 = node.x + node.w / 2;
                const y2 = node.y - 2;
                const midY = (y1 + y2) / 2;
                const d = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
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

            {tree.nodes.map(({ agent, x, y, w }) => {
              const selected = activeAgent?.id === agent.id;
              const tot = Math.max(1, agent.promptTokens);
              return (
                <button
                  key={agent.id}
                  type="button"
                  aria-pressed={selected}
                  className={`lc-agent-card ${agent.isRoot ? 'lc-agent-card-root' : ''} ${agent.isSelf ? 'lc-agent-card-self' : ''} ${selected ? 'lc-agent-card-pinned' : ''}`}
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
        title="委派任务与结果"
        icon={<IconList />}
        right={
          <span className="lc-card-sub">
            {activeAgent && !activeAgent.isRoot
              ? `仅看 ${activeAgent.name} · ${visibleTasks.length} 项`
              : `全部委派 · ${visibleTasks.length} 项`}
          </span>
        }
      >
        {visibleTasks.length === 0 ? (
          <div className="lc-empty">当前节点暂无委派任务记录</div>
        ) : (
          <div className="lc-task-list">
            {visibleTasks.map((tk) => {
              const owner = agentById.get(tk.ownerId);
              const isOpen = expandedTaskId === tk.id;
              const desc = tk.description ? makeBrief(tk.description) : null;
              const rep = tk.reply ? makeBrief(tk.reply) : null;
              const canExpand = Boolean(desc?.expandable || rep?.expandable);
              return (
                <div
                  key={tk.id}
                  className="lc-task-item"
                  style={{ '--lc-task-hue': owner?.hue || 'var(--lc-brand)' } as React.CSSProperties}
                >
                  <div className="lc-task-head">
                    <span className="lc-task-subject">{tk.subject}</span>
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
                    <span className="lc-card-sub" style={{ marginLeft: 0 }}>
                      执行者：{tk.ownerName}
                      {owner ? ` · ${owner.shortModel} · 消耗 ${fmtCompact(owner.totalBilledTokens)}` : ''}
                    </span>
                    <span className="spacer" />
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
              );
            })}
          </div>
        )}
      </Card>

      {/* 3. Chronological Main <-> Subagent Interaction Timeline (with real Prompt/Message/Reply bodies) */}
      {timelineEvents.length > 0 ? (
        <Card
          title="主从交互时间线"
          icon={<IconList />}
          right={
            <span className="lc-card-sub">
              {activeAgent && !activeAgent.isRoot ? `${activeAgent.name} · ` : ''}
              {timelineEvents.length} 条 · 点击展开全文
            </span>
          }
        >
          <div className="lc-ft-list">
            {timelineEvents.map((ev) => {
              const aHue = agentById.get(ev.fromId)?.hue || 'var(--lc-brand)';
              const isOpen = expandedEventId === ev.id;
              const body = makeBrief(ev.text || ev.preview);
              return (
                <div
                  key={ev.id}
                  className="lc-ft-row"
                  style={{ '--lc-ch-a': aHue } as React.CSSProperties}
                >
                  <div className="lc-ft-axis" aria-hidden="true">
                    <span className="lc-ft-dot" />
                    <span className="lc-ft-line" />
                  </div>
                  <div className="lc-ft-card">
                    <button
                      type="button"
                      className={`lc-ft-head ${body.expandable ? '' : 'static'}`}
                      aria-expanded={body.expandable ? isOpen : undefined}
                      onClick={() => body.expandable && setExpandedEventId(isOpen ? null : ev.id)}
                    >
                      <span className={`lc-ft-kind kind-${ev.kind}`}>
                        {EVENT_KIND_LABEL[ev.kind] || ev.kind}
                      </span>
                      <span className="lc-ft-route">
                        {ev.fromName} → {ev.toName}
                      </span>
                      <span className="spacer" />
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
        </Card>
      ) : null}
    </div>
  );
}
