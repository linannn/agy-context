import { useMemo, useState } from 'react';
import type { FleetAgent, FleetEvent, FleetEventKind, FleetSnapshot } from '../../shared/types.ts';
import { CATS, pressureColorOf } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtPct, fmtTime, initialsOf } from '../../shared/format.ts';
import { openHostConversation } from '../api.ts';
import { makeT, type Locale } from '../i18n.ts';
import { Card, IconList, IconNetwork, SearchBox } from './Primitives.tsx';

interface LaidAgent {
  agent: FleetAgent;
  x: number;
  y: number;
  w: number;
  h: number;
}

function layoutAgentTree(agents: readonly FleetAgent[]): { nodes: LaidAgent[]; width: number; height: number } {
  if (agents.length === 0) return { nodes: [], width: 0, height: 0 };
  const CARD_W = 204;
  const CARD_H = 110;
  const GAP_X = 18;
  const GAP_Y = 38;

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

  // Group into levels via BFS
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
  // Attach any unvisited orphan agents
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
  const [taskPhase, setTaskPhase] = useState<'all' | 'in_progress' | 'pending' | 'done' | 'failed'>('all');
  const [eventKind, setEventKind] = useState<'all' | FleetEventKind>('all');
  const [eventSearch, setEventSearch] = useState('');
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);

  const agents = fleet?.agents || [];
  const events = fleet?.events || [];
  const tasks = fleet?.tasks || [];

  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const selectedAgent = selectedAgentId ? agentById.get(selectedAgentId) || null : null;

  const tree = useMemo(() => layoutAgentTree(agents), [agents]);
  const posById = useMemo(() => new Map(tree.nodes.map((n) => [n.agent.id, n])), [tree.nodes]);

  const filteredTasks = useMemo(
    () =>
      tasks.filter((tk) => {
        if (selectedAgentId && tk.ownerId !== selectedAgentId) return false;
        if (taskPhase !== 'all' && tk.status !== taskPhase) return false;
        return true;
      }),
    [tasks, selectedAgentId, taskPhase],
  );

  const filteredEvents = useMemo(() => {
    const q = eventSearch.trim().toLowerCase();
    return events.filter((ev) => {
      if (selectedAgentId && ev.fromId !== selectedAgentId && ev.toId !== selectedAgentId) return false;
      if (eventKind !== 'all' && ev.kind !== eventKind) return false;
      if (q && !ev.preview.toLowerCase().includes(q) && !ev.text.toLowerCase().includes(q) && !ev.fromName.toLowerCase().includes(q) && !ev.toName.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [events, selectedAgentId, eventKind, eventSearch]);

  const activeEvent: FleetEvent | null = useMemo(() => {
    if (selectedEventId) {
      const hit = filteredEvents.find((e) => e.id === selectedEventId);
      if (hit) return hit;
    }
    return filteredEvents[0] || null;
  }, [filteredEvents, selectedEventId]);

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

  return (
    <div className="lc-pulse">
      {/* Pulse Hero Header */}
      <header className="lc-pulse-header">
        <div>
          <div className="lc-pulse-eyebrow">
            {t('fleet.eyebrow')} · {fleet.source.toUpperCase()}
          </div>
          <div className="lc-pulse-title-row">
            <span className="lc-pulse-beacon" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <h2>{fleet.swarmTitle || t('fleet.title')}</h2>
            {selectedAgent ? (
              <button
                type="button"
                className="lc-pulse-selection"
                onClick={() => setSelectedAgentId(null)}
              >
                <span>{selectedAgent.name}</span>
                <b>×</b>
              </button>
            ) : null}
          </div>
          <p className="lc-pulse-sub">{t('fleet.sub')}</p>
        </div>

        <div className="lc-pulse-stats">
          <div className="lc-pulse-stat">
            <span>{t('fleet.agents')}</span>
            <b>{fleet.stats.agents}</b>
          </div>
          <div className="lc-pulse-stat lc-pulse-stat-run">
            <span>{t('fleet.running')}</span>
            <b>{fleet.stats.running}</b>
          </div>
          <div className="lc-pulse-stat">
            <span>{t('fleet.tasks')}</span>
            <b>{fleet.stats.tasks}</b>
          </div>
          <div className="lc-pulse-stat lc-pulse-stat-msg">
            <span>{t('fleet.messages')}</span>
            <b>{fleet.stats.messages}</b>
          </div>
        </div>
      </header>

      {/* Main Split: Agent Network | Collaboration Swimlanes + Tasks */}
      <div className="lc-pulse-main">
        {/* Left: Agent Network Tree */}
        <Card
          title={t('fleet.network')}
          icon={<IconNetwork />}
          right={<span className="lc-card-sub">{agents.length} agents</span>}
        >
          <div className="lc-agents-stage">
            <div className="lc-agents-canvas" style={{ width: tree.width, height: tree.height }}>
              <svg className="lc-agents-svg" width={tree.width} height={tree.height}>
                {tree.nodes.map((node) => {
                  const pid = node.agent.parentId;
                  if (!pid) return null;
                  const parent = posById.get(pid);
                  if (!parent) return null;
                  const x1 = parent.x + parent.w / 2;
                  const y1 = parent.y + parent.h;
                  const x2 = node.x + node.w / 2;
                  const y2 = node.y;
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
                        strokeOpacity={live ? 0.85 : 0.45}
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
                const pinned = selectedAgentId === agent.id;
                const tot = Math.max(1, agent.promptTokens);
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className={`lc-agent-card ${pinned ? 'lc-agent-card-pinned' : ''}`}
                    style={{ left: x, top: y, width: w, '--lc-member-hue': agent.hue } as React.CSSProperties}
                    onClick={() => setSelectedAgentId(pinned ? null : agent.id)}
                  >
                    <div className="lc-agent-head">
                      <span className="lc-avatar lc-avatar-sm" style={{ '--lc-av-hue': agent.hue } as React.CSSProperties}>
                        {initialsOf(agent.name)}
                      </span>
                      <span className="lc-agent-name" title={agent.name}>{agent.name}</span>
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
                        {agent.status}
                      </span>
                    </div>
                    <div className="lc-agent-duty">{agent.duty}</div>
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
                        {fmtCompact(agent.promptTokens)} · {agent.steps}s · {fmtDuration(agent.activeMs)}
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

          {selectedAgent ? (
            <div className="lc-agent-actions">
              <span style={{ fontSize: 11.5, fontWeight: 600 }}>{selectedAgent.name}</span>
              <span className="lc-card-sub" style={{ marginLeft: 0 }}>
                {selectedAgent.shortModel} · Billed {fmtCompact(selectedAgent.totalBilledTokens)}
              </span>
              <span className="spacer" />
              {selectedAgent.hasTranscript ? (
                <button
                  type="button"
                  className="lc-pill-btn"
                  onClick={() => onInspectSession(selectedAgent.id)}
                >
                  {t('fleet.inspectHere')}
                </button>
              ) : null}
              <button
                type="button"
                className="lc-pill-btn"
                onClick={() => {
                  if (!openHostConversation(selectedAgent.id)) {
                    onToast('Jump to conversation works inside Antigravity desktop');
                  }
                }}
              >
                {t('fleet.openConv')}
              </button>
            </div>
          ) : null}
        </Card>

        {/* Right Boards: Swimlanes + Delegations/Tasks */}
        <div className="lc-pulse-boards">
          <Card title={t('fleet.collab')} icon={<IconList />} right={<span className="lc-card-sub">{events.length}</span>}>
            {events.length === 0 ? (
              <div className="lc-empty">—</div>
            ) : (
              <div className="lc-swim">
                {agents.map((a) => {
                  const laneEvents = events.filter((e) => e.fromId === a.id || e.toId === a.id).slice(0, 20);
                  const on = selectedAgentId === a.id;
                  return (
                    <div key={a.id} className="lc-swim-row">
                      <div
                        className={`lc-swim-label ${on ? 'lc-swim-label-on' : ''}`}
                        onClick={() => setSelectedAgentId(on ? null : a.id)}
                      >
                        <span className="lc-avatar lc-avatar-sm" style={{ '--lc-av-hue': a.hue } as React.CSSProperties}>
                          {initialsOf(a.name)}
                        </span>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 11, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {a.name}
                          </div>
                          <div style={{ fontSize: 9.5, color: 'var(--lc-fg-2)' }}>
                            {fmtCompact(a.totalBilledTokens)} · {laneEvents.length} ev
                          </div>
                        </div>
                      </div>
                      <div className="lc-swim-track">
                        {laneEvents.length === 0 ? (
                          <span style={{ fontSize: 10.5, color: 'var(--lc-fg-3)' }}>—</span>
                        ) : (
                          laneEvents.map((ev) => {
                            const fromHue = agentById.get(ev.fromId)?.hue || 'var(--lc-brand)';
                            const outgoing = ev.fromId === a.id;
                            return (
                              <button
                                key={ev.id}
                                type="button"
                                className={`lc-swim-node ${activeEvent?.id === ev.id ? 'lc-swim-node-on' : ''}`}
                                style={{ '--lc-ch-a': fromHue } as React.CSSProperties}
                                onClick={() => setSelectedEventId(ev.id)}
                                title={ev.preview}
                              >
                                <span>{outgoing ? '→' : '←'}</span>
                                <span>{outgoing ? ev.toName : ev.fromName}</span>
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>

          <Card
            title={t('fleet.work')}
            icon={<IconList />}
            right={
              <div className="lc-gran">
                {(['all', 'in_progress', 'pending', 'done', 'failed'] as const).map((ph) => (
                  <button
                    key={ph}
                    type="button"
                    className={`lc-gran-btn ${taskPhase === ph ? 'lc-gran-on' : ''}`}
                    onClick={() => setTaskPhase(ph)}
                  >
                    {ph === 'in_progress' ? 'Active' : ph}
                  </button>
                ))}
              </div>
            }
          >
            <div className="lc-task-list">
              {filteredTasks.length === 0 ? (
                <div className="lc-empty">—</div>
              ) : (
                filteredTasks.map((tk) => {
                  const owner = agentById.get(tk.ownerId);
                  return (
                    <div
                      key={tk.id}
                      className="lc-task-item"
                      style={{ '--lc-task-hue': owner?.hue || 'var(--lc-brand)' } as React.CSSProperties}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontWeight: 600, fontSize: 12, flex: 1 }}>{tk.subject}</span>
                        <span className="lc-br-tag">{tk.ownerName}</span>
                        <span className="lc-br-tag">{tk.status}</span>
                      </div>
                      {tk.description ? (
                        <div style={{ marginTop: 4, fontSize: 11, color: 'var(--lc-fg-2)' }}>{tk.description}</div>
                      ) : null}
                      {tk.reply ? (
                        <div style={{ marginTop: 4, fontSize: 11, color: 'var(--lc-fg)', borderTop: 'var(--lc-line-dashed)', paddingTop: 4 }}>
                          {tk.reply}
                        </div>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          </Card>
        </div>
      </div>

      {/* Bottom Full-Width: Dual-Hue Event Inspection */}
      <Card
        title={t('fleet.inspector')}
        icon={<IconList />}
        right={
          <div style={{ marginLeft: 'auto', display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
            <div className="lc-gran lc-gran-inline">
              {(['all', 'delegation', 'message', 'report', 'board'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`lc-gran-btn ${eventKind === k ? 'lc-gran-on' : ''}`}
                  onClick={() => setEventKind(k)}
                >
                  {k}
                </button>
              ))}
            </div>
            <SearchBox value={eventSearch} onChange={setEventSearch} placeholder="Filter events…" />
          </div>
        }
      >
        <div className="lc-pulse-ev-layout">
          <div className="lc-comms-list">
            {filteredEvents.length === 0 ? (
              <div className="lc-empty">—</div>
            ) : (
              filteredEvents.map((ev) => {
                const aHue = agentById.get(ev.fromId)?.hue || 'var(--lc-brand)';
                const bHue = agentById.get(ev.toId)?.hue || 'var(--color-teal-500)';
                const on = activeEvent?.id === ev.id;
                return (
                  <button
                    key={ev.id}
                    type="button"
                    className={`lc-comms-card ${on ? 'lc-comms-card-on' : ''}`}
                    style={{ '--lc-ch-a': aHue, '--lc-ch-b': bHue } as React.CSSProperties}
                    onClick={() => setSelectedEventId(ev.id)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                      <b>{ev.fromName}</b>
                      <span style={{ color: 'var(--lc-fg-2)' }}>→</span>
                      <b>{ev.toName}</b>
                      <span className="lc-br-tag" style={{ marginLeft: 'auto' }}>{ev.kind}</span>
                      <span className="lc-event-at">{fmtTime(ev.time)}</span>
                    </div>
                    <div style={{ marginTop: 3, fontSize: 11, color: 'var(--lc-fg-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {ev.preview}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          <div className="lc-comms-inspector">
            {!activeEvent ? (
              <div className="lc-empty">Select an event to inspect details</div>
            ) : (
              <>
                <div className="lc-comms-people">
                  <div
                    className="lc-comms-person"
                    style={{ '--lc-p-hue': agentById.get(activeEvent.fromId)?.hue || 'var(--lc-brand)' } as React.CSSProperties}
                  >
                    <div style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--lc-fg-2)', letterSpacing: '0.08em' }}>SENDER</div>
                    <div style={{ fontWeight: 600, fontSize: 12, marginTop: 2 }}>{activeEvent.fromName}</div>
                  </div>
                  <div
                    className="lc-comms-person"
                    style={{ '--lc-p-hue': agentById.get(activeEvent.toId)?.hue || 'var(--color-teal-500)' } as React.CSSProperties}
                  >
                    <div style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--lc-fg-2)', letterSpacing: '0.08em' }}>RECIPIENT</div>
                    <div style={{ fontWeight: 600, fontSize: 12, marginTop: 2 }}>{activeEvent.toName}</div>
                  </div>
                </div>
                <div className="lc-ts-card">
                  <div className="lc-ts-card-head">
                    <span>{activeEvent.kind.toUpperCase()}</span>
                    <span className="spacer" />
                    <span>{fmtTime(activeEvent.time)}</span>
                  </div>
                  <pre className="lc-ts-pre">{activeEvent.text}</pre>
                </div>
              </>
            )}
          </div>
        </div>
      </Card>
    </div>
  );
}
