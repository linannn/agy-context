import { useMemo, useState } from 'react';
import type { SessionSnapshot } from '../../shared/types.ts';
import { assembleAt } from '../../shared/assemble.ts';
import { CATS } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtPct } from '../../shared/format.ts';
import { mapOf, squarify } from '../../shared/treemap.ts';
import { CAT_ZH_LABEL } from './OverviewTab.tsx';

export function HotspotsTab(props: {
  snap: SessionSnapshot;
  onJumpStep: (stepIndex: number) => void;
  onFilterTool: (toolName: string) => void;
}) {
  const { snap, onJumpStep, onFilterTool } = props;
  const [viewMode, setViewMode] = useState<'list' | 'treemap'>('list');
  const [groupsOpen, setGroupsOpen] = useState(true);
  const [topOpen, setTopOpen] = useState(true);
  const [cmdsOpen, setCmdsOpen] = useState(false);

  // Active-window tool groups (matching original Hotspots: grouped by tool name)
  const { toolGroups, totalToolTokens, topCalls } = useMemo(() => {
    const activeToolNodes = snap.nodes.filter(
      (n) => n.inActiveWindow && (n.type === 'GENERIC' || n.cat === 'tool' || n.cat === 'skill'),
    );
    const groupMap = new Map<
      string,
      { name: string; count: number; errors: number; tokens: number; estTokens: number }
    >();
    let totalTok = 0;

    for (const n of activeToolNodes) {
      const name = n.skill ? `skill:${n.skill}` : n.tool || n.label || 'Tool';
      const cur = groupMap.get(name) || { name, count: 0, errors: 0, tokens: 0, estTokens: 0 };
      cur.count += 1;
      if (n.hasError) cur.errors += 1;
      cur.tokens += n.tokens;
      cur.estTokens += n.estTokens;
      totalTok += n.tokens > 0 ? n.tokens : n.estTokens;
      groupMap.set(name, cur);
    }

    const groups = [...groupMap.values()].sort(
      (a, b) => (b.tokens || b.estTokens) - (a.tokens || a.estTokens) || b.count - a.count,
    );

    const tops = [...activeToolNodes]
      .sort((a, b) => (b.tokens || b.estTokens) - (a.tokens || a.estTokens) || b.seq - a.seq)
      .slice(0, 30);

    return { toolGroups: groups, totalToolTokens: Math.max(1, totalTok), topCalls: tops };
  }, [snap.nodes]);

  const maxGrpVal = useMemo(
    () => Math.max(1, ...toolGroups.map((g) => (g.tokens > 0 ? g.tokens : g.estTokens))),
    [toolGroups],
  );

  // DSH Highlight: Two-level Squarify Treemap of active context
  const treemapLayout = useMemo(() => {
    if (viewMode !== 'treemap') return [];
    const view = assembleAt(snap.nodes, snap.requests, snap.current, null);
    const cats = mapOf(
      view,
      (cat) => CAT_ZH_LABEL[cat].split(' ')[0],
      (n) => `其他 ${n} 项`,
    );
    return squarify(cats, { x: 0, y: 0, w: 100, h: 100 });
  }, [viewMode, snap.nodes, snap.requests, snap.current]);

  const activeCommands = useMemo(
    () =>
      snap.commands
        .filter((c) => c.inActiveWindow)
        .sort((a, b) => (b.status === 'failed' ? 1 : 0) - (a.status === 'failed' ? 1 : 0) || b.tokens - a.tokens)
        .slice(0, 12),
    [snap.commands],
  );

  return (
    <div className="ci-tab-stack">
      {/* Header mode switch: List (Original) vs Treemap (DSH Highlight) */}
      <div className="ci-toolbar-inline">
        <span className="ci-card-sub">
          活跃窗口共 {toolGroups.length} 类工具 · Top {topCalls.length} 单次调用
        </span>
        <span className="spacer" />
        <div className="ci-seg" role="group" aria-label="热点展示模式">
          <button
            type="button"
            className={`ci-seg-btn ${viewMode === 'list' ? 'on' : ''}`}
            onClick={() => setViewMode('list')}
          >
            排行列表
          </button>
          <button
            type="button"
            className={`ci-seg-btn ${viewMode === 'treemap' ? 'on' : ''}`}
            onClick={() => setViewMode('treemap')}
          >
            矩形树图
          </button>
        </div>
      </div>

      {viewMode === 'treemap' ? (
        <section className="ci-card">
          <div className="ci-card-head">
            <h2 className="ci-card-title">活跃上下文矩形树图 (Treemap)</h2>
            <span className="ci-card-sub">面积 = 占当前上下文比例 · 点击方块跳转检视</span>
          </div>
          {treemapLayout.length === 0 ? (
            <div className="ci-card-sub">暂无活跃上下文分布数据</div>
          ) : (
            <div className="ci-treemap">
              {treemapLayout.map(({ item: catItem, rect }) => {
                const catMeta = CATS.find((c) => c.key === catItem.cat);
                const bg = catMeta?.color || 'var(--cat-system)';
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
                    title={`${CAT_ZH_LABEL[catItem.cat]}: ${fmtNum(catItem.tokens)} tokens`}
                  >
                    {rect.w > 12 && rect.h > 10 ? (
                      <div className="ci-tm-head">
                        <span>{CAT_ZH_LABEL[catItem.cat].split(' ')[0]}</span>
                        <span>{fmtCompact(catItem.tokens)}</span>
                      </div>
                    ) : null}
                    <div className="ci-tm-body">
                      {childRects.map(({ item: leaf, rect: lr }) => {
                        const seqMatch = leaf.elem?.match(/^n(\d+)$/);
                        const seqNum = seqMatch ? Number(seqMatch[1]) : null;
                        const bigEnough = (rect.w * lr.w) / 100 > 12 && (rect.h * lr.h) / 100 > 9;
                        const clickable = seqNum !== null || Boolean(leaf.query);
                        return (
                          <button
                            key={leaf.key}
                            type="button"
                            className={`ci-tm-leaf ${clickable ? '' : 'static'}`}
                            style={{
                              left: `${lr.x.toFixed(2)}%`,
                              top: `${lr.y.toFixed(2)}%`,
                              width: `${lr.w.toFixed(2)}%`,
                              height: `${lr.h.toFixed(2)}%`,
                            }}
                            title={`${leaf.label}${leaf.count > 1 ? ` ×${leaf.count}` : ''}: ${fmtNum(leaf.tokens)} tokens`}
                            onClick={() => {
                              if (seqNum !== null) onJumpStep(seqNum);
                              else if (leaf.query) onFilterTool(leaf.query);
                            }}
                          >
                            {bigEnough ? (
                              <span className="ci-tm-leaf-txt">
                                {leaf.label} ({fmtCompact(leaf.tokens)})
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : (
        <>
          {/* 1. Original: Tool Type Cumulative Consumption */}
          <section className="ci-card">
            <button
              type="button"
              className="ci-fold-head"
              aria-expanded={groupsOpen}
              onClick={() => setGroupsOpen((v) => !v)}
            >
              <span className={`ci-chevron ${groupsOpen ? 'open' : ''}`}>▸</span>
              <h2 className="ci-card-title">工具类型累计消耗</h2>
              <span className="spacer" />
              <span className="ci-card-sub">{toolGroups.length} 类 · 点击可筛选检视</span>
            </button>
            {groupsOpen ? (
              <div className="ci-hs-groups">
                {toolGroups.length === 0 ? (
                  <div className="ci-card-sub">活跃窗口内暂无工具调用</div>
                ) : (
                  toolGroups.map((g) => {
                    const val = g.tokens > 0 ? g.tokens : g.estTokens;
                    const w = Math.max(2, (val / maxGrpVal) * 100);
                    const share = (val / totalToolTokens) * 100;
                    return (
                      <button
                        key={g.name}
                        type="button"
                        className="ci-hs-group-row"
                        onClick={() => onFilterTool(g.name.replace(/^skill:/, ''))}
                      >
                        <div className="ci-hs-group-head">
                          <span className="mono">
                            {g.name} ({g.count} 次{g.errors ? ` · ${g.errors} 错` : ''})
                          </span>
                          <span title={`${fmtNum(val)} tokens`}>
                            {g.tokens > 0 ? fmtCompact(g.tokens) : `~${fmtCompact(g.estTokens)}`} ({fmtPct(share)})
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
            ) : null}
          </section>

          {/* 2. Original: Top 30 Single Heaviest Calls */}
          <section className="ci-card">
            <button
              type="button"
              className="ci-fold-head"
              aria-expanded={topOpen}
              onClick={() => setTopOpen((v) => !v)}
            >
              <span className={`ci-chevron ${topOpen ? 'open' : ''}`}>▸</span>
              <h2 className="ci-card-title">单次最耗上下文调用 Top 30</h2>
              <span className="spacer" />
              <span className="ci-card-sub">点击跳检视查看完整输出</span>
            </button>
            {topOpen ? (
              <div className="ci-hs-top">
                {topCalls.length === 0 ? (
                  <div className="ci-card-sub">活跃窗口内暂无工具调用</div>
                ) : (
                  topCalls.map((n, idx) => (
                    <button
                      key={n.seq}
                      type="button"
                      className="ci-hs-top-row"
                      onClick={() => onJumpStep(n.seq)}
                    >
                      <span className="ci-hs-rank">#{idx + 1}</span>
                      <div className="ci-hs-info">
                        <span className="ci-hs-title">
                          {n.label} {n.hasError ? '· ERROR' : ''}
                        </span>
                        <span className="ci-hs-prev">
                          Step #{n.seq} · {n.preview || '—'}
                        </span>
                      </div>
                      <div className="ci-hs-nums" title={`${fmtNum(n.tokens || n.estTokens)} tokens`}>
                        <div>
                          <strong>
                            {n.pending ? `~${fmtCompact(n.estTokens)} (待发)` : fmtCompact(n.tokens || n.estTokens)}
                          </strong>
                        </div>
                        <div className="ci-card-sub">{fmtCompact(n.chars)} chars</div>
                      </div>
                    </button>
                  ))
                )}
              </div>
            ) : null}
          </section>

          {/* 3. Compact Command Hotspots (collapsed by default to keep Hotspots crisp) */}
          {activeCommands.length > 0 ? (
            <section className="ci-card">
              <button
                type="button"
                className="ci-fold-head"
                aria-expanded={cmdsOpen}
                onClick={() => setCmdsOpen((v) => !v)}
              >
                <span className={`ci-chevron ${cmdsOpen ? 'open' : ''}`}>▸</span>
                <h2 className="ci-card-title">命令执行消耗 ({activeCommands.length})</h2>
                <span className="spacer" />
                {activeCommands.some((c) => c.status === 'failed') ? (
                  <span className="ci-delta-badge del">
                    {activeCommands.filter((c) => c.status === 'failed').length} 失败
                  </span>
                ) : (
                  <span className="ci-card-sub">点击展开明细</span>
                )}
              </button>
              {cmdsOpen ? (
                <div className="ci-hs-top">
                  {activeCommands.map((cmd) => (
                    <button
                      key={`${cmd.seq}-${cmd.firstLine}`}
                      type="button"
                      className={`ci-hs-top-row ${cmd.status === 'failed' ? 'err' : ''}`}
                      onClick={() => onJumpStep(cmd.seq)}
                    >
                      <span className="ci-hs-rank mono">{cmd.program.slice(0, 6)}</span>
                      <div className="ci-hs-info">
                        <span className="ci-hs-title mono">{cmd.firstLine}</span>
                        <span className="ci-hs-prev">
                          Step #{cmd.seq}
                          {cmd.status === 'failed' ? ` · 退出码 ${cmd.exitCode ?? '?'}` : ''}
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
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
