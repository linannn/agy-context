import type { CSSProperties } from 'react';
import { useEffect, useMemo, useRef } from 'react';
import type { FleetAgent } from '../../shared/types.ts';
import { CATS, pressureColorOf } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtPct, fmtRelativeTime, fmtTime, initialsOf } from '../../shared/format.ts';
import { currentHostConversationId, openHostConversation } from '../api.ts';
import { makeT, type Locale } from '../i18n.ts';
import { Card, IconNetwork } from './Primitives.tsx';
import { type TipSpec, useTip } from './Tooltip.tsx';

export interface FoldedGroupInfo {
  parentId: string;
  count: number;
  latestTs: number;
  totalBilled: number;
  label: string;
  allEnded: boolean;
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
      label: string;
      allEnded: boolean;
      x: number;
      y: number;
      w: number;
      h: number;
    };

export function activityTsOf(agent: FleetAgent): number {
  return agent.updatedAt || agent.createdAt || 0;
}

export function compareAgents(a: FleetAgent, b: FleetAgent): number {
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
    | {
        kind: 'folded';
        id: '__folded__';
        parentId: string;
        count: number;
        latestTs: number;
        totalBilled: number;
        label: string;
        allEnded: boolean;
      };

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
            label: foldedGroup.label,
            allEnded: foldedGroup.allEnded,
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

export function FleetNetworkGraph(props: {
  totalAgentCount: number;
  visibleAgents: readonly FleetAgent[];
  foldedGroup: FoldedGroupInfo | null;
  dimmedIds: ReadonlySet<string>;
  hiddenCount: number;
  collapsibleCount: number;
  foldedLabel: string;
  activeAgent: FleetAgent | null;
  locale: Locale;
  onSelectAgent: (agentId: string) => void;
  onExpandHistory: () => void;
  onCollapseHistory: () => void;
  onInspectSession: (convId: string) => void;
  onToast: (msg: string) => void;
}) {
  const {
    totalAgentCount,
    visibleAgents,
    foldedGroup,
    dimmedIds,
    hiddenCount,
    collapsibleCount,
    foldedLabel,
    activeAgent,
    locale,
    onSelectAgent,
    onExpandHistory,
    onCollapseHistory,
    onInspectSession,
    onToast,
  } = props;

  const t = useMemo(() => makeT(locale), [locale]);
  const tip = useTip();
  const tree = useMemo(
    () => layoutAgentTree(visibleAgents, foldedGroup),
    [visibleAgents, foldedGroup],
  );
  const posById = useMemo(() => new Map(tree.nodes.map((n) => [n.id, n])), [tree.nodes]);
  const stageRef = useRef<HTMLDivElement>(null);
  const rootCenterX = useMemo(() => {
    const rootNode = tree.nodes.find((n) => n.kind === 'agent' && n.agent.isRoot) || tree.nodes[0];
    return rootNode ? rootNode.x + rootNode.w / 2 : tree.width / 2;
  }, [tree]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    if (tree.width <= el.clientWidth) {
      el.scrollLeft = 0;
      return;
    }
    const target = Math.max(0, Math.min(tree.width - el.clientWidth, rootCenterX - el.clientWidth / 2));
    el.scrollLeft = target;
  }, [tree.width, rootCenterX]);

  const hostConvId = currentHostConversationId();
  const isSelectedHost = Boolean(activeAgent && hostConvId && activeAgent.id === hostConvId);

  return (
    <Card
      title="智能体网络"
      icon={<IconNetwork />}
      right={
        collapsibleCount > 0 ? (
          <div className="lc-fleet-card-right">
            <span className="lc-card-sub" style={{ marginLeft: 0 }}>
              共 {totalAgentCount} 个
            </span>
            <button
              type="button"
              className="lc-pill-btn muted lc-fold-toggle-btn"
              onClick={onCollapseHistory}
            >
              收起 {collapsibleCount} 个{foldedLabel} ▴
            </button>
          </div>
        ) : (
          <span className="lc-card-sub">
            {hiddenCount > 0
              ? `已显示 ${visibleAgents.length}/${totalAgentCount} 个 · 折叠 ${hiddenCount} 个${foldedLabel}`
              : `按时间排序 · 共 ${totalAgentCount} 个`}
          </span>
        )
      }
    >
      <div ref={stageRef} className="lc-agents-stage">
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
                  title={`点击展开其余 ${node.count} 个${node.label}子代理`}
                  onClick={onExpandHistory}
                >
                  <div className="lc-agent-roles">
                    <span className="lc-role-pill folded">已折叠</span>
                    <span className="spacer" />
                    <span className="lc-agent-time">{node.allEnded ? '更早完成' : '更早记录'}</span>
                  </div>
                  <div className="lc-folded-title">+{node.count} 个{node.label}子代理</div>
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
            const isDimmed = dimmedIds.has(agent.id);
            const actTs = activityTsOf(agent);
            const tot = Math.max(1, agent.promptTokens);
            return (
              <button
                key={agent.id}
                type="button"
                aria-pressed={selected}
                className={`lc-agent-card ${agent.isRoot ? 'lc-agent-card-root' : ''} ${agent.isSelf ? 'lc-agent-card-self' : ''} ${isDimmed ? 'lc-agent-card-stale' : ''} ${selected ? 'lc-agent-card-pinned' : ''}`}
                style={{ left: x, top: y, width: w, '--lc-member-hue': agent.hue } as CSSProperties}
                onClick={() => onSelectAgent(agent.id)}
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
                  <span className="lc-avatar lc-avatar-sm" style={{ '--lc-av-hue': agent.hue } as CSSProperties}>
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
            {(() => {
              const billed = activeAgent.totalBilledTokens || 0;
              const inp = activeAgent.inputTokens || 0;
              const cac = activeAgent.cacheReadTokens || 0;
              const out = activeAgent.outputTokens || 0;
              const promptSum = inp + cac;
              const hitPct = promptSum > 0 ? (cac / promptSum) * 100 : 0;
              const safe = Math.max(1, billed);
              const ioTipSpec: TipSpec | null =
                billed > 0
                  ? {
                      head: `${activeAgent.name} · ${fmtCompact(billed)}`,
                      rows: [
                        {
                          label: '新输入',
                          value: fmtCompact(inp),
                          sub: fmtPct((inp / safe) * 100),
                          color: 'var(--color-blue-500)',
                        },
                        {
                          label: 'Cache 读取',
                          value: fmtCompact(cac),
                          sub: fmtPct((cac / safe) * 100),
                          color: 'var(--color-green-500)',
                        },
                        {
                          label: '生成输出',
                          value: fmtCompact(out),
                          sub: fmtPct((out / safe) * 100),
                          color: 'var(--color-amber-500)',
                        },
                      ],
                      foot: `缓存命中率 ${fmtPct(hitPct)}`,
                    }
                  : null;
              const parts = [
                { key: 'input', value: inp, color: 'var(--color-blue-500)' },
                { key: 'cache', value: cac, color: 'var(--color-green-500)' },
                { key: 'output', value: out, color: 'var(--color-amber-500)' },
              ];
              return (
                <div className="lc-agent-actions-stats" {...tip<HTMLDivElement>(ioTipSpec)}>
                  <div className="lc-agent-actions-sub">
                    {activeAgent.shortModel || '未知模型'} · 累计消耗 {fmtCompact(billed)} ·{' '}
                    {activeAgent.steps} 步
                    {activeAgent.activeMs > 0 ? ` · ${fmtDuration(activeAgent.activeMs)}` : ''}
                    {activityTsOf(activeAgent) > 0
                      ? ` · 活跃于 ${fmtRelativeTime(activityTsOf(activeAgent), locale)}`
                      : ''}
                  </div>
                  {billed > 0 ? (
                    <div
                      className="lc-agent-io-bar"
                      role="img"
                      aria-label="新输入、Cache 与输出 Token 占比条"
                    >
                      {parts
                        .filter((p) => p.value > 0)
                        .map((p) => (
                          <span
                            key={p.key}
                            style={{
                              width: `${Math.max(1, (p.value / safe) * 100).toFixed(2)}%`,
                              background: p.color,
                            }}
                          />
                        ))}
                    </div>
                  ) : null}
                </div>
              );
            })()}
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
  );
}
