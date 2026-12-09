import { useMemo, useState } from 'react';
import type { ContextCategory, RuleScope, SessionSnapshot } from '../../shared/types.ts';
import { nodeEffectiveTokens } from '../../shared/assemble.ts';
import { fmtCompact, fmtDuration, fmtNum } from '../../shared/format.ts';
import { openHostConversation, openWorkspaceFile } from '../api.ts';

export const SCOPE_LABEL: Record<RuleScope, string> = {
  global: '全局',
  plugin: '插件',
  workspace: '项目',
};

export function OverviewResourcesCard(props: {
  snap: SessionSnapshot;
  onJumpStep: (stepIndex: number) => void;
  onJumpCategory: (cat: ContextCategory) => void;
  onJumpRule: (rulePath: string) => void;
  onOpenFleet: () => void;
  onToast: (msg: string) => void;
}) {
  const { snap, onJumpStep, onJumpCategory, onJumpRule, onOpenFleet, onToast } = props;
  const [resourcesOpen, setResourcesOpen] = useState(false);

  const localRef = snap.localConfigRef;
  const rulesList = localRef?.rules || [];

  const activeFiles = useMemo(() => {
    const map = new Map<
      string,
      {
        path: string;
        name: string;
        uri: string | null;
        reads: number;
        writes: number;
        searches: number;
        added: number;
        removed: number;
        tokens: number;
        lastSeq: number;
      }
    >();
    for (const op of snap.fileOps) {
      if (!op.inActiveWindow) continue;
      if (op.kind === 'write' && op.err) continue;
      const key = op.path || op.name;
      const cur = map.get(key) || {
        path: op.path,
        name: op.name,
        uri: op.uri,
        reads: 0,
        writes: 0,
        searches: 0,
        added: 0,
        removed: 0,
        tokens: 0,
        lastSeq: op.seq,
      };
      if (op.kind === 'read' || op.kind === 'image') cur.reads += 1;
      else if (op.kind === 'write' && !op.err) cur.writes += 1;
      else if (op.kind === 'search') cur.searches += 1;
      if (!op.err) {
        cur.added += op.added;
        cur.removed += op.removed;
      }
      cur.tokens += op.tokens;
      cur.lastSeq = Math.max(cur.lastSeq, op.seq);
      if (!cur.uri && op.uri) cur.uri = op.uri;
      map.set(key, cur);
    }
    return [...map.values()].sort((a, b) => b.tokens - a.tokens || b.reads + b.writes - (a.reads + a.writes));
  }, [snap.fileOps]);

  const activeSkills = useMemo(() => {
    const pathByName = new Map(snap.skillTally.map((sk) => [sk.name, sk.path]));
    const map = new Map<string, { name: string; count: number; tokens: number; path?: string }>();
    for (const n of snap.nodes) {
      if (!n.inActiveWindow || n.cat !== 'skill' || !n.skill) continue;
      const cur = map.get(n.skill) || { name: n.skill, count: 0, tokens: 0, path: pathByName.get(n.skill) };
      cur.count += 1;
      cur.tokens += nodeEffectiveTokens(n);
      map.set(n.skill, cur);
    }
    return [...map.values()].sort((a, b) => b.tokens - a.tokens || b.count - a.count);
  }, [snap.nodes, snap.skillTally]);

  const activeMcp = useMemo(() => {
    const map = new Map<string, { name: string; count: number; tokens: number; errors: number }>();
    for (const n of snap.nodes) {
      if (!n.inActiveWindow || !n.mcpServer) continue;
      const name =
        n.tool === 'call_mcp_tool'
          ? n.label.replace(/^call_mcp_tool\s+/, '') || n.mcpServer
          : n.tool || n.mcpServer;
      const cur = map.get(name) || { name, count: 0, tokens: 0, errors: 0 };
      cur.count += 1;
      cur.tokens += nodeEffectiveTokens(n);
      if (n.hasError) cur.errors += 1;
      map.set(name, cur);
    }
    return [...map.values()].sort((a, b) => b.tokens - a.tokens || b.count - a.count);
  }, [snap.nodes]);

  const activeCommands = useMemo(() => {
    const isCmdError = (st: string) => st === 'failed' || st === 'killed';
    const list = snap.commands.filter((cmd) => cmd.inActiveWindow);
    const recent = [...list].reverse();
    const failed = recent.filter((cmd) => isCmdError(cmd.status));
    const visible =
      failed.length > 0
        ? [...failed.slice(0, 3), ...recent.filter((cmd) => !isCmdError(cmd.status)).slice(0, 2)].slice(0, 5)
        : recent.slice(0, 5);
    return { total: list.length, failedCount: failed.length, visible };
  }, [snap.commands]);

  return (
    <section className="ci-card">
      <button
        type="button"
        className="ci-fold-head"
        aria-expanded={resourcesOpen}
        onClick={() => setResourcesOpen((v) => !v)}
      >
        <span className={`ci-chevron ${resourcesOpen ? 'open' : ''}`}>▸</span>
        <h2 className="ci-card-title">活跃窗口资源追踪</h2>
        <span className="spacer" />
        <span className="ci-card-sub">
          {rulesList.length} 规则 · {activeSkills.length} Skills · {activeCommands.total} 命令 · {activeFiles.length} 文件
        </span>
      </button>

      {resourcesOpen ? (
        <div className="ci-resources-body">
          {/* 1. Rules (highest structural impact) */}
          {rulesList.length > 0 ? (
            <details className="ci-sub-details" open>
              <summary>
                <span>本地规则 Rules ({rulesList.length})</span>
                <span className="ci-card-sub" title={`估算合计 ${fmtNum(localRef?.rulesEstTokens)} tokens`}>
                  ~{fmtCompact(localRef?.rulesEstTokens)}
                </span>
              </summary>
              <div className="ci-res-list">
                {rulesList.map((r) => (
                  <button
                    key={r.path}
                    type="button"
                    className="ci-res-item clickable"
                    title={`点击在「检视」中查看规则全文 (${fmtNum(r.estTokens)} tok)\n${r.path}`}
                    onClick={() => onJumpRule(r.path)}
                  >
                    <div className="ci-res-main">
                      <span className="ci-res-title">
                        <span className={`ci-scope-tag ${r.scope}`}>{SCOPE_LABEL[r.scope]}</span> {r.label}
                      </span>
                      <span className="ci-res-path ci-path-tail">
                        <bdi dir="ltr">{r.path}</bdi>
                      </span>
                    </div>
                    <div className="ci-res-meta">~{fmtCompact(r.estTokens)}</div>
                  </button>
                ))}
              </div>
            </details>
          ) : null}

          {/* 2. Loaded Skills (active window) */}
          {activeSkills.length > 0 ? (
            <details className="ci-sub-details">
              <summary>
                <span>已加载 Skills ({activeSkills.length})</span>
                <span className="ci-card-sub">
                  {fmtCompact(activeSkills.reduce((a, b) => a + b.tokens, 0))}
                </span>
              </summary>
              <div className="ci-res-list">
                {activeSkills.map((sk) => (
                  <button
                    key={sk.name}
                    type="button"
                    className="ci-res-item clickable"
                    title={sk.path ? `${sk.name}\n${sk.path}` : sk.name}
                    onClick={() => onJumpCategory('skill')}
                  >
                    <div className="ci-res-main">
                      <span className="ci-res-title">{sk.name}</span>
                      {sk.path ? (
                        <span className="ci-res-path ci-path-tail">
                          <bdi dir="ltr">{sk.path}</bdi>
                        </span>
                      ) : null}
                    </div>
                    <div className="ci-res-meta">
                      {sk.count} 次 · {fmtCompact(sk.tokens)}
                    </div>
                  </button>
                ))}
              </div>
            </details>
          ) : null}

          {/* 3. Compaction Checkpoints (full session history) */}
          {snap.checkpoints.length > 0 ? (
            <details className="ci-sub-details">
              <summary>
                <span>压缩记录 Checkpoints (全会话 · {snap.checkpoints.length})</span>
              </summary>
              <div className="ci-res-list">
                {snap.checkpoints.map((cp) => (
                  <button
                    key={cp.stepIndex}
                    type="button"
                    className="ci-res-item clickable"
                    onClick={() => onJumpStep(cp.stepIndex)}
                  >
                    <div className="ci-res-main">
                      <span className="ci-res-title">
                        Step #{cp.stepIndex} · {fmtCompact(cp.beforeTokens)} →{' '}
                        {cp.afterTokens
                          ? fmtCompact(cp.afterTokens)
                          : cp.estimatedAfterTokens
                            ? `~${fmtCompact(cp.estimatedAfterTokens)}`
                            : '—'}
                      </span>
                      <span className="ci-res-path">{cp.preview}</span>
                    </div>
                    <div className="ci-res-meta">
                      {cp.savedTokens
                        ? `省 ${fmtCompact(cp.savedTokens)}`
                        : cp.estimatedSavedTokens
                          ? `预计省 ~${fmtCompact(cp.estimatedSavedTokens)}`
                          : ''}
                    </div>
                  </button>
                ))}
              </div>
            </details>
          ) : null}

          {/* 4. MCP Tools (active window) */}
          {activeMcp.length > 0 ? (
            <details className="ci-sub-details">
              <summary>
                <span>MCP 调用 ({activeMcp.length})</span>
                <span className="ci-card-sub">
                  {fmtCompact(activeMcp.reduce((a, b) => a + b.tokens, 0))}
                </span>
              </summary>
              <div className="ci-res-list">
                {activeMcp.map((m) => (
                  <div key={m.name} className="ci-res-item">
                    <div className="ci-res-main">
                      <span className="ci-res-title mono">{m.name}</span>
                    </div>
                    <div className="ci-res-meta">
                      {m.count} 次{m.errors ? ` (${m.errors} 错)` : ''} · {fmtCompact(m.tokens)}
                    </div>
                  </div>
                ))}
              </div>
            </details>
          ) : null}

          {/* 5. Subagents (full session) */}
          {snap.subagents.length > 0 ? (
            <details className="ci-sub-details">
              <summary>
                <span>Subagents (全会话 · {snap.subagents.length})</span>
                <button
                  type="button"
                  className="ci-link-btn"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onOpenFleet();
                  }}
                >
                  多代理拓扑 →
                </button>
              </summary>
              <div className="ci-res-list">
                {snap.subagents.map((sub) => (
                  <button
                    key={`${sub.stepIndex}-${sub.conversationId}`}
                    type="button"
                    className={`ci-res-item ${sub.conversationId ? 'clickable' : ''}`}
                    onClick={() => {
                      if (sub.conversationId && !openHostConversation(sub.conversationId)) {
                        onToast('跳转会话需在 Antigravity 桌面端中运行');
                      }
                    }}
                  >
                    <div className="ci-res-main">
                      <span className="ci-res-title">
                        {sub.role} ({sub.model})
                      </span>
                      <span className="ci-res-path">{sub.conversationId || '未解析到 ID'}</span>
                    </div>
                    <div className="ci-res-meta">{fmtCompact(sub.tokens)}</div>
                  </button>
                ))}
              </div>
            </details>
          ) : null}

          {/* 6. Commands */}
          {activeCommands.total > 0 ? (
            <details className="ci-sub-details" open={activeCommands.failedCount > 0}>
              <summary>
                <span>
                  命令执行 ({activeCommands.total}
                  {activeCommands.failedCount > 0 ? ` · ${activeCommands.failedCount} 失败` : ''})
                </span>
                <span className="ci-card-sub">
                  {activeCommands.failedCount > 0 ? '失败优先 · 状态 / 耗时' : '状态 / 耗时 / 归因'}
                </span>
              </summary>
              <div className="ci-res-list">
                {activeCommands.visible.map((cmd, idx) => {
                  const isErr = cmd.status === 'failed' || cmd.status === 'killed';
                  return (
                    <button
                      key={`${cmd.seq}-${idx}`}
                      type="button"
                      className={`ci-res-item clickable ${isErr ? 'err' : ''}`}
                      onClick={() => onJumpStep(cmd.seq)}
                    >
                      <div className="ci-res-main">
                        <span className="ci-res-title mono">{cmd.firstLine}</span>
                        <span className="ci-res-path">
                          Step #{cmd.seq} · {cmd.program}
                          {cmd.summary ? ` · ${cmd.summary}` : ''}
                        </span>
                      </div>
                      <div className="ci-res-meta">
                        {isErr ? (
                          <span className="ci-diff-del">
                            {cmd.status === 'killed' ? '已终止' : `exit ${cmd.exitCode ?? '?'}`}
                          </span>
                        ) : cmd.status === 'unknown' ? (
                          <span className="ci-card-sub">状态未知</span>
                        ) : null}
                        <span>
                          {cmd.durationMs > 0 ? `${fmtDuration(cmd.durationMs)} · ` : ''}
                          {fmtCompact(cmd.tokens)}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </details>
          ) : null}

          {/* 7. Read/Write Files (least structural -> placed at the bottom & collapsed by default) */}
          {activeFiles.length > 0 ? (
            <details className="ci-sub-details">
              <summary>
                <span>读写文件 ({activeFiles.length})</span>
              </summary>
              <div className="ci-res-list">
                {activeFiles.slice(0, 12).map((f) => (
                  <button
                    key={f.path || f.name}
                    type="button"
                    className="ci-res-item clickable"
                    title={f.uri ? `点击在 Antigravity 打开\n${f.path}` : `点击定位 Step #${f.lastSeq}\n${f.path}`}
                    onClick={() => {
                      if (f.uri && openWorkspaceFile(f.uri)) return;
                      if (f.uri) onToast('打开文件需在 Antigravity 桌面端中运行');
                      onJumpStep(f.lastSeq);
                    }}
                  >
                    <div className="ci-res-main">
                      <span className="ci-res-title">{f.name}</span>
                      <span className="ci-res-path ci-path-tail">
                        <bdi dir="ltr">{f.path}</bdi>
                      </span>
                    </div>
                    <div className="ci-res-meta">
                      {f.added > 0 ? <span className="ci-diff-add">+{f.added}</span> : null}
                      {f.removed > 0 ? <span className="ci-diff-del">-{f.removed}</span> : null}
                      <span>
                        {[
                          f.reads ? `读${f.reads}` : '',
                          f.writes ? `改${f.writes}` : '',
                          f.searches ? `搜${f.searches}` : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        {f.reads || f.writes || f.searches ? ' · ' : ''}
                        {fmtCompact(f.tokens)}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            </details>
          ) : null}

          {rulesList.length === 0 &&
          activeFiles.length === 0 &&
          activeSkills.length === 0 &&
          activeCommands.total === 0 &&
          activeMcp.length === 0 &&
          snap.subagents.length === 0 &&
          snap.checkpoints.length === 0 ? (
            <div className="ci-card-sub">当前活跃窗口内尚未记录规则、Skill、命令、MCP 或文件调用。</div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
