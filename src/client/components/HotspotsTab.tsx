import { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionSnapshot } from '../../shared/types.ts';
import {
  assembleAt,
  hotspotToolGroupOf,
  nodeEffectiveTokens,
  type InspectorExactFilter,
} from '../../shared/assemble.ts';
import { CATS } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtPct } from '../../shared/format.ts';
import { mapOf, squarify } from '../../shared/treemap.ts';
import { CAT_ZH_LABEL } from './OverviewTab.tsx';

function isPathLikeLabel(text: string): boolean {
  return !/\s/.test(text) && (text.startsWith('/') || text.startsWith('~/') || text.startsWith('./') || text.startsWith('../'));
}

export function HotspotsTab(props: {
  snap: SessionSnapshot;
  onJumpStep: (stepIndex: number) => void;
  onFilterTool: (filter: InspectorExactFilter) => void;
}) {
  const { snap, onJumpStep, onFilterTool } = props;
  const [viewMode, setViewMode] = useState<'list' | 'treemap'>('list');
  const [groupsOpen, setGroupsOpen] = useState(true);
  const [topOpen, setTopOpen] = useState(true);
  const [cmdsOpen, setCmdsOpen] = useState(false);
  const treemapRef = useRef<HTMLDivElement | null>(null);
  const [hoverLeaf, setHoverLeaf] = useState<{
    catLabel: string;
    color: string;
    label: string;
    count: number;
    tokens: number;
    pct: number;
    clickable: boolean;
    left: number;
    top: number;
    above: boolean;
  } | null>(null);

  useEffect(() => {
    setHoverLeaf(null);
  }, [snap.conversationId, viewMode]);

  // Active-window tool groups (matching original Hotspots: grouped by tool name)
  const { toolGroups, totalToolTokens, topCalls } = useMemo(() => {
    const activeToolNodes = snap.nodes.filter(
      (n) => n.inActiveWindow && (n.type === 'GENERIC' || n.cat === 'tool' || n.cat === 'skill'),
    );
    const groupMap = new Map<
      string,
      {
        name: string;
        filter: InspectorExactFilter;
        count: number;
        errors: number;
        tokens: number;
        estTokens: number;
        effTokens: number;
        allEstimated: boolean;
      }
    >();
    let totalTok = 0;

    for (const n of activeToolNodes) {
      const filter = hotspotToolGroupOf(n);
      const name = filter.kind === 'skill' ? `skill:${filter.name}` : filter.name;
      const cur = groupMap.get(name) || {
        name,
        filter,
        count: 0,
        errors: 0,
        tokens: 0,
        estTokens: 0,
        effTokens: 0,
        allEstimated: true,
      };
      const eff = nodeEffectiveTokens(n);
      cur.count += 1;
      if (n.hasError) cur.errors += 1;
      cur.tokens += n.tokens;
      cur.estTokens += n.estTokens;
      cur.effTokens += eff;
      if (!n.pending) cur.allEstimated = false;
      totalTok += eff;
      groupMap.set(name, cur);
    }

    const groups = [...groupMap.values()].sort(
      (a, b) => b.effTokens - a.effTokens || b.count - a.count,
    );

    const tops = [...activeToolNodes]
      .sort((a, b) => nodeEffectiveTokens(b) - nodeEffectiveTokens(a) || b.seq - a.seq)
      .slice(0, 30);

    return { toolGroups: groups, totalToolTokens: Math.max(1, totalTok), topCalls: tops };
  }, [snap.nodes]);

  const maxGrpVal = useMemo(
    () => Math.max(1, ...toolGroups.map((g) => g.effTokens)),
    [toolGroups],
  );

  // Two-level Squarify Treemap of active context
  const { treemapLayout, treemapTotal } = useMemo(() => {
    if (viewMode !== 'treemap') return { treemapLayout: [], treemapTotal: 0 };
    const view = assembleAt(snap.nodes, snap.requests, snap.current, null);
    const cats = mapOf(
      view,
      (cat) => CAT_ZH_LABEL[cat].split(' ')[0],
      (n) => `其他 ${n} 项`,
    );
    const total = cats.reduce((acc, c) => acc + c.tokens, 0);
    return {
      treemapLayout: squarify(cats, { x: 0, y: 0, w: 100, h: 100 }),
      treemapTotal: Math.max(1, total),
    };
  }, [viewMode, snap.nodes, snap.requests, snap.current]);

  const filePathBySeq = useMemo(() => {
    const map = new Map<number, string>();
    for (const op of snap.fileOps) {
      if (op.path && !map.has(op.seq)) map.set(op.seq, op.path);
    }
    return map;
  }, [snap.fileOps]);

  const activeCommands = useMemo(() => {
    const isCmdError = (st: string) => st === 'failed' || st === 'killed';
    const list = snap.commands.filter((c) => c.inActiveWindow);
    const failedCount = list.filter((c) => isCmdError(c.status)).length;
    const items = [...list]
      .sort((a, b) => (isCmdError(b.status) ? 1 : 0) - (isCmdError(a.status) ? 1 : 0) || b.tokens - a.tokens)
      .slice(0, 12);
    return { items, totalCount: list.length, failedCount };
  }, [snap.commands]);

  return (
    <div className="ci-tab-stack">
      {/* 1. Primary Distribution Card: switches between Tool Ranking and Context Treemap without hiding cards below */}
      <section className="ci-card">
        <div className="ci-card-head">
          <button
            type="button"
            className="ci-fold-head ci-fold-head-inline"
            aria-expanded={groupsOpen}
            onClick={() => setGroupsOpen((v) => !v)}
          >
            <span className={`ci-chevron ${groupsOpen ? 'open' : ''}`}>▸</span>
            <h2 className="ci-card-title">
              {viewMode === 'treemap' ? '活跃上下文矩形树图' : '按工具上下文占用'}
            </h2>
          </button>
          <div className="ci-seg" role="group" aria-label="分布视图切换">
            <button
              type="button"
              className={`ci-seg-btn ${viewMode === 'list' ? 'on' : ''}`}
              onClick={() => {
                setViewMode('list');
                setGroupsOpen(true);
              }}
            >
              工具排行
            </button>
            <button
              type="button"
              className={`ci-seg-btn ${viewMode === 'treemap' ? 'on' : ''}`}
              onClick={() => {
                setViewMode('treemap');
                setGroupsOpen(true);
              }}
            >
              矩形树图
            </button>
          </div>
        </div>

        {groupsOpen ? (
          viewMode === 'treemap' ? (
            treemapLayout.length === 0 ? (
              <div className="ci-card-sub">暂无活跃上下文分布数据</div>
            ) : (
              <div
                ref={treemapRef}
                className="ci-treemap"
                onMouseLeave={() => setHoverLeaf(null)}
              >
                {treemapLayout.map(({ item: catItem, rect }) => {
                  const catMeta = CATS.find((c) => c.key === catItem.cat);
                  const bg = catMeta?.color || 'var(--cat-system)';
                  const catShort = CAT_ZH_LABEL[catItem.cat].split(' ')[0];
                  const childRects =
                    catItem.blocks.length > 0
                      ? squarify(catItem.blocks, { x: 0, y: 0, w: 100, h: 100 })
                      : [];
                  return (
                    <div
                      key={catItem.cat}
                      className="ci-tm-group"
                      style={{
                        left: `${rect.x.toFixed(2)}%`,
                        top: `${rect.y.toFixed(2)}%`,
                        width: `${rect.w.toFixed(2)}%`,
                        height: `${rect.h.toFixed(2)}%`,
                        ['--tm-col' as string]: bg,
                      }}
                    >
                      {rect.w > 9 && rect.h > 8 ? (
                        <div className="ci-tm-head" onMouseEnter={() => setHoverLeaf(null)}>
                          <span>{catShort}</span>
                          {rect.w > 16 ? <span>{fmtCompact(catItem.tokens)}</span> : null}
                        </div>
                      ) : null}
                      <div className="ci-tm-body">
                        {childRects.map(({ item: leaf, rect: lr }) => {
                          const seqMatch = leaf.elem?.match(/^n(\d+)$/);
                          const seqNum = seqMatch ? Number(seqMatch[1]) : null;
                          const absW = (rect.w * lr.w) / 100;
                          const absH = (rect.h * lr.h) / 100;
                          const showFull = absW > 11 && absH > 7;
                          const showCompact = !showFull && absW > 5.5 && absH > 5.5;
                          const clickable = seqNum !== null || Boolean(leaf.query);
                          const pct = (leaf.tokens / treemapTotal) * 100;
                          const positionTooltip = (anchorX: number, anchorY: number, box: DOMRect) => {
                            const tipW = Math.min(220, Math.max(130, box.width - 16));
                            const rawLeft = anchorX + 12 + tipW <= box.width - 8 ? anchorX + 12 : anchorX - tipW - 12;
                            const left = Math.max(8, Math.min(rawLeft, box.width - tipW - 8));
                            const above = anchorY > box.height * 0.58;
                            const top = above
                              ? Math.max(72, anchorY - 10)
                              : Math.min(box.height - 72, anchorY + 12);
                            setHoverLeaf({
                              catLabel: catShort,
                              color: bg,
                              label: leaf.label,
                              count: leaf.count,
                              tokens: leaf.tokens,
                              pct,
                              clickable,
                              left,
                              top,
                              above,
                            });
                          };
                          const updateHoverPos = (ev: React.MouseEvent<HTMLElement>) => {
                            const box = treemapRef.current?.getBoundingClientRect();
                            if (!box) return;
                            positionTooltip(ev.clientX - box.left, ev.clientY - box.top, box);
                          };
                          const showFocusTip = (ev: React.FocusEvent<HTMLButtonElement>) => {
                            const box = treemapRef.current?.getBoundingClientRect();
                            if (!box) return;
                            const r = ev.currentTarget.getBoundingClientRect();
                            positionTooltip(r.left - box.left + r.width / 2, r.top - box.top + r.height / 2, box);
                          };
                          const leafAria = `${leaf.label} (${fmtCompact(leaf.tokens)})`;
                          const leafStyle = {
                            left: `${lr.x.toFixed(2)}%`,
                            top: `${lr.y.toFixed(2)}%`,
                            width: `${lr.w.toFixed(2)}%`,
                            height: `${lr.h.toFixed(2)}%`,
                          };
                          const leafContent = showFull ? (
                            <span className="ci-tm-leaf-txt">
                              {leaf.label} ({fmtCompact(leaf.tokens)})
                            </span>
                          ) : showCompact ? (
                            <span className="ci-tm-leaf-txt">{fmtCompact(leaf.tokens)}</span>
                          ) : null;
                          if (!clickable) {
                            return (
                              <div
                                key={leaf.key}
                                className="ci-tm-leaf static"
                                role="note"
                                aria-label={leafAria}
                                style={leafStyle}
                                onMouseEnter={updateHoverPos}
                                onMouseMove={updateHoverPos}
                              >
                                {leafContent}
                              </div>
                            );
                          }
                          return (
                            <button
                              key={leaf.key}
                              type="button"
                              className="ci-tm-leaf"
                              aria-label={leafAria}
                              style={leafStyle}
                              onMouseEnter={updateHoverPos}
                              onMouseMove={updateHoverPos}
                              onFocus={showFocusTip}
                              onBlur={() => setHoverLeaf(null)}
                              onClick={() => {
                                if (seqNum !== null) onJumpStep(seqNum);
                                else if (leaf.query) {
                                  const kind: InspectorExactFilter['kind'] =
                                    catItem.cat === 'skill'
                                      ? 'skill'
                                      : catItem.cat === 'inject'
                                        ? 'inject'
                                        : 'tool';
                                  onFilterTool({ kind, name: leaf.query, excludePending: true });
                                }
                              }}
                            >
                              {leafContent}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
                {hoverLeaf ? (
                  <div
                    className={`ci-float-tip ${hoverLeaf.above ? 'above' : ''}`}
                    style={{ left: hoverLeaf.left, top: hoverLeaf.top }}
                  >
                    <div className="ci-float-tip-head">
                      <span className="ci-dot" style={{ background: hoverLeaf.color }} />
                      <strong>{hoverLeaf.catLabel}</strong>
                      <span className="ci-float-tip-val">
                        {fmtCompact(hoverLeaf.tokens)} ({fmtPct(hoverLeaf.pct)})
                      </span>
                    </div>
                    <div className="ci-float-tip-sub">
                      {hoverLeaf.label}
                      {hoverLeaf.count > 1 ? ` ×${hoverLeaf.count}` : ''} · {fmtNum(hoverLeaf.tokens)} tok
                    </div>
                    {hoverLeaf.clickable ? (
                      <div className="ci-float-tip-hint">点击跳转检视</div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )
          ) : (
            <div className="ci-hs-list-box">
              <div className="ci-hs-groups">
                {toolGroups.length === 0 ? (
                  <div className="ci-card-sub">活跃窗口内暂无工具调用</div>
                ) : (
                  toolGroups.map((g) => {
                    const val = g.effTokens;
                    const w = Math.max(2, (val / maxGrpVal) * 100);
                    const share = (val / totalToolTokens) * 100;
                    return (
                      <button
                        key={g.name}
                        type="button"
                        className="ci-hs-group-row"
                        onClick={() => onFilterTool(g.filter)}
                      >
                        <div className="ci-hs-group-head">
                          <span className="mono">
                            {g.name} ({g.count} 次{g.errors ? ` · ${g.errors} 错` : ''})
                          </span>
                          <span title={`${fmtNum(val)} tokens`}>
                            {g.allEstimated ? `~${fmtCompact(val)}` : fmtCompact(val)} ({fmtPct(share)})
                          </span>
                        </div>
                        <div className="ci-hs-bar-bg">
                          <div
                            className="ci-hs-bar-fill"
                            style={{
                              width: `${w.toFixed(1)}%`,
                              background: g.name.startsWith('skill:') ? 'var(--cat-skill)' : 'var(--cat-tool)',
                            }}
                          />
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )
        ) : null}
      </section>

      {/* 2. Top 30 Single Heaviest Context Calls (always visible) */}
      <section className="ci-card">
        <button
          type="button"
          className="ci-fold-head"
          aria-expanded={topOpen}
          onClick={() => setTopOpen((v) => !v)}
        >
          <span className={`ci-chevron ${topOpen ? 'open' : ''}`}>▸</span>
          <h2 className="ci-card-title">单次高占用调用 (Top 30)</h2>
          <span className="spacer" />
          <span className="ci-card-sub">{topCalls.length} 条</span>
        </button>
        {topOpen ? (
          <div className="ci-hs-top">
            {topCalls.length === 0 ? (
              <div className="ci-card-sub">活跃窗口内暂无工具调用</div>
            ) : (
              topCalls.map((n, idx) => {
                const filePath = filePathBySeq.get(n.seq);
                const pathLabel = isPathLikeLabel(n.label);
                return (
                  <button
                    key={n.seq}
                    type="button"
                    className="ci-hs-top-row"
                    title={filePath ? `${n.label}\n${filePath}` : n.label}
                    onClick={() => onJumpStep(n.seq)}
                  >
                    <span className="ci-hs-rank">#{idx + 1}</span>
                    <div className="ci-hs-info">
                      <span className={`ci-hs-title ${pathLabel ? 'ci-path-tail' : ''}`}>
                        {pathLabel ? (
                          <bdi dir="ltr">
                            {n.label}
                            {n.hasError ? ' · ERROR' : ''}
                          </bdi>
                        ) : (
                          <>
                            {n.label}
                            {n.hasError ? ' · ERROR' : ''}
                          </>
                        )}
                      </span>
                      <span className="ci-hs-prev">
                        Step #{n.seq} · {n.preview || '—'}
                      </span>
                    </div>
                    <div className="ci-hs-nums" title={`${fmtNum(nodeEffectiveTokens(n))} tokens`}>
                      <div>
                        <strong>
                          {n.pending ? `~${fmtCompact(n.estTokens)} (待发)` : fmtCompact(n.tokens)}
                        </strong>
                      </div>
                      <div className="ci-card-sub">{fmtCompact(n.chars)} chars</div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        ) : null}
      </section>

      {/* 3. Command Output Occupancy (always visible) */}
      {activeCommands.totalCount > 0 ? (
        <section className="ci-card">
          <button
            type="button"
            className="ci-fold-head"
            aria-expanded={cmdsOpen}
            onClick={() => setCmdsOpen((v) => !v)}
          >
            <span className={`ci-chevron ${cmdsOpen ? 'open' : ''}`}>▸</span>
            <h2 className="ci-card-title">
              命令输出占用 ({activeCommands.totalCount}
              {activeCommands.totalCount > activeCommands.items.length ? ` · Top ${activeCommands.items.length}` : ''})
            </h2>
            <span className="spacer" />
            {activeCommands.failedCount > 0 ? (
              <span className="ci-delta-badge del">{activeCommands.failedCount} 失败</span>
            ) : null}
          </button>
          {cmdsOpen ? (
            <div className="ci-hs-top">
              {activeCommands.items.map((cmd, idx) => {
                const isErr = cmd.status === 'failed' || cmd.status === 'killed';
                return (
                  <button
                    key={`${cmd.seq}-${idx}`}
                    type="button"
                    className={`ci-hs-top-row ${isErr ? 'err' : ''}`}
                    title={cmd.firstLine}
                    onClick={() => onJumpStep(cmd.seq)}
                  >
                    <span className="ci-hs-rank ci-hs-prog mono">{cmd.program.slice(0, 6)}</span>
                    <div className="ci-hs-info">
                      <span className="ci-hs-title mono">{cmd.firstLine}</span>
                      <span className="ci-hs-prev">
                        Step #{cmd.seq}
                        {cmd.status === 'killed'
                          ? ' · 已终止'
                          : cmd.status === 'failed'
                            ? ` · 退出码 ${cmd.exitCode ?? '?'}`
                            : cmd.status === 'unknown'
                              ? ' · 状态未知'
                              : ''}
                        {cmd.durationMs > 0 ? ` · ${fmtDuration(cmd.durationMs)}` : ''}
                      </span>
                    </div>
                    <div className="ci-hs-nums" title={`${fmtNum(cmd.tokens)} tokens`}>
                      <div>
                        <strong>{fmtCompact(cmd.tokens)}</strong>
                      </div>
                      <div className="ci-card-sub">{cmd.lineCount} 行</div>
                    </div>
                  </button>
                );
              })}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
