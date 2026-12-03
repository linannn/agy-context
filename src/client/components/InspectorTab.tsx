import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ContextCategory,
  LocalConfigRule,
  RuleDetailResponse,
  SessionSnapshot,
  StepDetailResponse,
  SurfaceNode,
} from '../../shared/types.ts';
import { computeStepDelta } from '../../shared/assemble.ts';
import { CATS } from '../../shared/categories.ts';
import { fmtCompact, fmtNum, fmtSigned, fmtTime } from '../../shared/format.ts';
import { fetchRuleDetail, fetchStepDetail, openWorkspaceFile } from '../api.ts';
import { SCOPE_LABEL } from './OverviewTab.tsx';

const PAGE_SIZE = 100;

export type InspectorFilterType = 'all' | 'rules' | ContextCategory | 'error';

export interface InspectorJump {
  seq?: number;
  deltaSeq?: number;
  deltaBase?: 'step' | 'turn';
  sort?: 'order-desc' | 'order-asc' | 'tokens-desc';
  rulePath?: string;
  filter?: InspectorFilterType;
  search?: string;
  scope?: 'active' | 'all';
  nonce: number;
}

const CAT_COLOR_MAP = Object.fromEntries(CATS.map((c) => [c.key, c.color])) as Record<ContextCategory, string>;

const PILLS: Array<{ key: InspectorFilterType; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'rules', label: 'Rules' },
  { key: 'user', label: '用户' },
  { key: 'assistant', label: '模型' },
  { key: 'tool', label: '工具' },
  { key: 'skill', label: 'Skill' },
  { key: 'inject', label: '系统' },
  { key: 'checkpoint', label: '压缩' },
  { key: 'error', label: '错误' },
];

interface LoadedDetail {
  loading: boolean;
  data?: StepDetailResponse;
  error?: string;
  renderMode: 'raw' | 'md';
}

interface LoadedRuleDetail {
  loading: boolean;
  data?: RuleDetailResponse;
  error?: string;
  renderMode: 'raw' | 'md';
}

function renderSimpleMarkdown(text: string): string {
  const esc = (s: string) =>
    s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  const lines = text.split('\n');
  const out: string[] = [];
  let inCode = false;
  for (const rawLine of lines) {
    if (rawLine.startsWith('```')) {
      if (!inCode) {
        out.push('<pre class="ci-md-code"><code>');
        inCode = true;
      } else {
        out.push('</code></pre>');
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      out.push(`${esc(rawLine)}\n`);
      continue;
    }
    let line = esc(rawLine);
    line = line.replace(/`([^`]+)`/g, '<code class="ci-md-inline">$1</code>');
    line = line.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    if (/^###\s+/.test(rawLine)) out.push(`<h4>${line.replace(/^###\s+/, '')}</h4>`);
    else if (/^##\s+/.test(rawLine)) out.push(`<h3>${line.replace(/^##\s+/, '')}</h3>`);
    else if (/^#\s+/.test(rawLine)) out.push(`<h2>${line.replace(/^#\s+/, '')}</h2>`);
    else if (/^\s*[-*]\s+/.test(rawLine)) out.push(`<div class="ci-md-li">• ${line.replace(/^\s*[-*]\s+/, '')}</div>`);
    else if (line.trim() === '') out.push('<div class="ci-md-gap"></div>');
    else out.push(`<p>${line}</p>`);
  }
  if (inCode) out.push('</code></pre>');
  return out.join('');
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

export function InspectorTab(props: {
  snap: SessionSnapshot;
  jump: InspectorJump | null;
  onConsumeJump?: () => void;
  onToast: (msg: string) => void;
}) {
  const { snap, jump, onConsumeJump, onToast } = props;

  const [scope, setScope] = useState<'active' | 'all'>('active');
  const [sort, setSort] = useState<'order-desc' | 'order-asc' | 'tokens-desc'>('order-desc');
  const [filterType, setFilterType] = useState<InspectorFilterType>('all');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [expanded, setExpanded] = useState<Map<number, LoadedDetail>>(() => new Map());
  const [expandedRules, setExpandedRules] = useState<Map<string, LoadedRuleDetail>>(() => new Map());

  // DSH highlight: Step/Turn Delta comparison mode
  const [deltaMode, setDeltaMode] = useState(false);
  const [deltaTargetSeq, setDeltaTargetSeq] = useState<number | null>(null);
  const [deltaBaseKind, setDeltaBaseKind] = useState<'step' | 'turn'>('step');
  const [deltaPickerOpen, setDeltaPickerOpen] = useState(false);
  const [deltaPickerQuery, setDeltaPickerQuery] = useState('');
  const [deltaPickerScope, setDeltaPickerScope] = useState<'active' | 'all'>('active');
  const deltaPickerRef = useRef<HTMLDivElement | null>(null);
  const lastJumpNonceRef = useRef<number>(0);

  const rulesList = snap.localConfigRef?.rules || [];

  useEffect(() => {
    setExpanded(new Map());
    setExpandedRules(new Map());
    setLimit(PAGE_SIZE);
    setDeltaMode(false);
    setDeltaTargetSeq(null);
    setDeltaPickerOpen(false);
    setDeltaPickerQuery('');
    setDeltaPickerScope('active');
  }, [snap.conversationId]);

  useEffect(() => {
    if (!deltaPickerOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (deltaPickerRef.current && !deltaPickerRef.current.contains(ev.target as Node)) {
        setDeltaPickerOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setDeltaPickerOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [deltaPickerOpen]);

  const loadStep = useCallback(
    async (stepIndex: number, forceOpen = false) => {
      let shouldFetch = false;
      setExpanded((prev) => {
        const next = new Map(prev);
        if (!forceOpen && next.has(stepIndex)) {
          next.delete(stepIndex);
          return next;
        }
        const existing = next.get(stepIndex);
        if (existing?.data && !existing.loading) {
          return prev;
        }
        shouldFetch = true;
        next.set(stepIndex, { loading: true, renderMode: 'raw' });
        return next;
      });
      if (!shouldFetch) return;
      try {
        const data = await fetchStepDetail(snap.conversationId, stepIndex);
        setExpanded((prev) => {
          if (!prev.has(stepIndex)) return prev;
          const next = new Map(prev);
          next.set(stepIndex, { loading: false, data, renderMode: 'raw' });
          return next;
        });
      } catch (err) {
        setExpanded((prev) => {
          if (!prev.has(stepIndex)) return prev;
          const next = new Map(prev);
          next.set(stepIndex, {
            loading: false,
            error: err instanceof Error ? err.message : String(err),
            renderMode: 'raw',
          });
          return next;
        });
      }
    },
    [snap.conversationId],
  );

  const loadRule = useCallback(
    async (rulePath: string, forceOpen = false) => {
      let shouldFetch = false;
      setExpandedRules((prev) => {
        const next = new Map(prev);
        if (!forceOpen && next.has(rulePath)) {
          next.delete(rulePath);
          return next;
        }
        const existing = next.get(rulePath);
        if (existing?.data && !existing.loading) {
          return prev;
        }
        shouldFetch = true;
        next.set(rulePath, { loading: true, renderMode: 'md' });
        return next;
      });
      if (!shouldFetch) return;
      try {
        const data = await fetchRuleDetail(snap.conversationId, rulePath);
        setExpandedRules((prev) => {
          if (!prev.has(rulePath)) return prev;
          const next = new Map(prev);
          next.set(rulePath, { loading: false, data, renderMode: 'md' });
          return next;
        });
      } catch (err) {
        setExpandedRules((prev) => {
          if (!prev.has(rulePath)) return prev;
          const next = new Map(prev);
          next.set(rulePath, {
            loading: false,
            error: err instanceof Error ? err.message : String(err),
            renderMode: 'md',
          });
          return next;
        });
      }
    },
    [snap.conversationId],
  );

  // Handle cross-tab jump requests once per jump nonce (avoid re-triggering on live polls or tab revisits)
  useEffect(() => {
    if (!jump || jump.nonce === lastJumpNonceRef.current) return;
    lastJumpNonceRef.current = jump.nonce;
    onConsumeJump?.();
    if (jump.rulePath) {
      setFilterType('rules');
      setSearch('');
      setDeltaMode(false);
      loadRule(jump.rulePath, true);
      requestAnimationFrame(() => {
        const idx = rulesList.findIndex((r) => r.path === jump.rulePath);
        if (idx >= 0) {
          document.getElementById(`insp-rule-${idx}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });
      return;
    }
    if (jump.deltaSeq !== undefined) {
      const baseKind = jump.deltaBase || 'step';
      const reqs = snap.requests;
      const idx = reqs.findIndex((r) => r.seq === jump.deltaSeq);
      if (idx >= 0) {
        let baseSeq: number | null = null;
        if (baseKind === 'step') {
          baseSeq = idx > 0 ? reqs[idx - 1].seq : null;
        } else {
          for (let i = idx - 1; i >= 0; i--) {
            if (reqs[i].turn < reqs[idx].turn) {
              baseSeq = reqs[i].seq;
              break;
            }
          }
        }
        const delta = computeStepDelta(snap.nodes, reqs, snap.current, jump.deltaSeq, baseSeq);
        const addedNodes = snap.nodes.filter((n) => delta.addedSeqs.includes(n.seq));
        const topAdded = addedNodes.reduce<SurfaceNode | null>(
          (best, n) => ((n.tokens || n.estTokens) > (best ? best.tokens || best.estTokens : -1) ? n : best),
          null,
        );
        setScope('all');
        setFilterType('all');
        setSearch('');
        setSort(jump.sort || 'tokens-desc');
        setDeltaBaseKind(baseKind);
        setDeltaTargetSeq(jump.deltaSeq);
        setDeltaMode(true);
        setLimit((prev) => Math.max(prev, snap.nodes.length));
        const focusSeq = topAdded?.seq ?? jump.deltaSeq;
        loadStep(focusSeq, true);
        requestAnimationFrame(() => {
          document.getElementById(`insp-step-${focusSeq}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
        return;
      }
      // Fallback if deltaSeq is not a request step
      setScope('all');
      setFilterType('all');
      setSearch('');
      setDeltaMode(false);
      setLimit((prev) => Math.max(prev, snap.nodes.length));
      loadStep(jump.deltaSeq, true);
      requestAnimationFrame(() => {
        document.getElementById(`insp-step-${jump.deltaSeq}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
      return;
    }
    if (jump.scope) setScope(jump.scope);
    if (jump.sort) setSort(jump.sort);
    if (jump.filter !== undefined) {
      setFilterType(jump.filter);
      setDeltaMode(false);
      setLimit(PAGE_SIZE);
    }
    if (jump.search !== undefined) {
      setSearch(jump.search);
      setDeltaMode(false);
      setLimit(PAGE_SIZE);
    }
    if (jump.seq !== undefined) {
      const targetNode = snap.nodes.find((n) => n.seq === jump.seq);
      if (targetNode && !targetNode.inActiveWindow) setScope('all');
      setFilterType('all');
      setSearch('');
      setDeltaMode(false);
      setLimit((prev) => Math.max(prev, snap.nodes.length));
      loadStep(jump.seq, true);
      requestAnimationFrame(() => {
        document.getElementById(`insp-step-${jump.seq}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    }
  }, [jump, snap.nodes, snap.requests, snap.current, rulesList, loadStep, loadRule, onConsumeJump]);

  const deltaInfo = useMemo(() => {
    if (!deltaMode || snap.requests.length === 0) return null;
    const reqs = snap.requests;
    const targetIdx =
      deltaTargetSeq !== null ? reqs.findIndex((r) => r.seq === deltaTargetSeq) : reqs.length - 1;
    const idx = targetIdx >= 0 ? targetIdx : reqs.length - 1;
    const target = reqs[idx];
    let baseReq: (typeof reqs)[number] | null = null;
    if (deltaBaseKind === 'step') {
      baseReq = idx > 0 ? reqs[idx - 1] : null;
    } else {
      for (let i = idx - 1; i >= 0; i--) {
        if (reqs[i].turn < target.turn) {
          baseReq = reqs[i];
          break;
        }
      }
    }
    const baseSeq = baseReq ? baseReq.seq : null;
    const delta = computeStepDelta(snap.nodes, snap.requests, snap.current, target.seq, baseSeq);
    return {
      targetIdx: idx,
      target,
      baseReq,
      baseSeq,
      delta,
      addedSet: new Set(delta.addedSeqs),
      removedSet: new Set(delta.removedSeqs),
    };
  }, [deltaMode, deltaTargetSeq, deltaBaseKind, snap.nodes, snap.requests, snap.current]);

  const hasHistoricalReqs = useMemo(
    () => snap.requests.some((r) => !r.inActiveWindow),
    [snap.requests],
  );

  const pickerRequests = useMemo(() => {
    if (!deltaPickerOpen) return [];
    const q = deltaPickerQuery.trim().toLowerCase().replace(/^#/, '');
    const list = [...snap.requests].reverse();
    return list.filter((r) => {
      if (deltaPickerScope === 'active' && hasHistoricalReqs && !r.inActiveWindow) return false;
      if (!q) return true;
      const hay = `${r.globalStep} turn ${r.turn} ${r.shortModel} ${r.model}`.toLowerCase();
      return hay.includes(q);
    });
  }, [deltaPickerOpen, deltaPickerQuery, deltaPickerScope, hasHistoricalReqs, snap.requests]);

  const matchingRules = useMemo<LocalConfigRule[]>(() => {
    if (deltaMode) return [];
    const q = search.trim().toLowerCase();
    const showInAll = filterType === 'all' && (q.length > 0 || sort === 'tokens-desc');
    if (filterType !== 'rules' && !showInAll) return [];
    return rulesList.filter((r) => {
      if (!q) return true;
      return `${r.label} ${r.path} ${SCOPE_LABEL[r.scope]} rule`.toLowerCase().includes(q);
    });
  }, [rulesList, filterType, search, sort, deltaMode]);

  const matchingNodes = useMemo(() => {
    if (filterType === 'rules') return [];
    const q = search.trim().toLowerCase();
    let list: SurfaceNode[] = snap.nodes.filter((n) => {
      if (deltaInfo) {
        if (!deltaInfo.addedSet.has(n.seq) && !deltaInfo.removedSet.has(n.seq)) return false;
      } else if (scope === 'active' && !n.inActiveWindow) {
        return false;
      }
      if (filterType === 'error') {
        if (!n.hasError) return false;
      } else if (filterType !== 'all') {
        if (n.cat !== filterType) return false;
      }
      if (q) {
        const hay = `${n.seq} ${n.label} ${n.tool || ''} ${n.skill || ''} ${n.preview}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (sort === 'order-desc') {
      list = [...list].sort((a, b) => b.seq - a.seq);
    } else if (sort === 'tokens-desc') {
      list = [...list].sort((a, b) => (b.tokens || b.estTokens) - (a.tokens || a.estTokens) || b.seq - a.seq);
    }
    return list;
  }, [snap.nodes, scope, filterType, search, sort, deltaInfo]);

  const visible = matchingNodes.slice(0, limit);
  const showRulesBanner =
    filterType === 'all' && !deltaMode && !search.trim() && sort !== 'tokens-desc' && rulesList.length > 0;

  return (
    <div className="ci-tab-stack">
      {/* Controls */}
      <div className="ci-insp-controls">
        <div className="ci-insp-row">
          <label className="ci-search">
            <svg className="ci-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="7" cy="7" r="4.25" />
              <path d="m10.25 10.25 3.25 3.25" />
            </svg>
            <input
              type="search"
              placeholder="搜索内容、规则名、工具名、Step…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setLimit(PAGE_SIZE);
              }}
            />
            {search ? (
              <button type="button" className="ci-search-x" onClick={() => setSearch('')} aria-label="清除搜索">
                ×
              </button>
            ) : null}
          </label>

          <span className={`ci-select-wrap ${deltaMode || filterType === 'rules' ? 'disabled' : ''}`}>
            <select
              aria-label="检视范围"
              disabled={deltaMode || filterType === 'rules'}
              value={scope}
              onChange={(e) => {
                setScope(e.target.value as 'active' | 'all');
                setLimit(PAGE_SIZE);
              }}
            >
              <option value="active">范围: 活跃窗口</option>
              <option value="all">范围: 完整历史</option>
            </select>
          </span>

          <span className={`ci-select-wrap ${filterType === 'rules' ? 'disabled' : ''}`}>
            <select
              aria-label="排序方式"
              disabled={filterType === 'rules'}
              value={sort}
              onChange={(e) => {
                setSort(e.target.value as 'order-desc' | 'order-asc' | 'tokens-desc');
                setLimit(PAGE_SIZE);
              }}
            >
              <option value="order-desc">最新在前</option>
              <option value="order-asc">最早在前</option>
              <option value="tokens-desc">耗 Token 降序</option>
            </select>
          </span>

          <button
            type="button"
            className={`ci-pill ${deltaMode ? 'on' : ''}`}
            disabled={snap.requests.length === 0}
            title="对比某次模型请求相对上次请求或上轮结束的新增与释放内容"
            onClick={() => {
              setDeltaMode((v) => {
                const next = !v;
                if (next && filterType === 'rules') setFilterType('all');
                if (!next) setDeltaPickerOpen(false);
                return next;
              });
            }}
          >
            Δ 增量对比
          </button>
        </div>

        {deltaMode && deltaInfo ? (
          <div className="ci-delta-bar">
            <div ref={deltaPickerRef} className="ci-stepper">
              <button
                type="button"
                className="ci-step-nav"
                aria-label="上一次模型请求"
                title="切换到上一次模型请求"
                disabled={deltaInfo.targetIdx <= 0}
                onClick={() => {
                  const prev = snap.requests[deltaInfo.targetIdx - 1];
                  if (prev) setDeltaTargetSeq(prev.seq);
                }}
              >
                ‹
              </button>
              <button
                type="button"
                className={`ci-step-pick-btn ${deltaPickerOpen ? 'open' : ''}`}
                aria-expanded={deltaPickerOpen}
                title="点击搜索或选择要对比的模型请求步"
                onClick={() => {
                  setDeltaPickerOpen((open) => {
                    const next = !open;
                    if (next) {
                      setDeltaPickerQuery('');
                      setDeltaPickerScope(deltaInfo.target.inActiveWindow ? 'active' : 'all');
                    }
                    return next;
                  });
                }}
              >
                <span>
                  #{deltaInfo.target.globalStep} · Turn {deltaInfo.target.turn} · {fmtCompact(deltaInfo.target.total)}
                </span>
                <span aria-hidden="true">{deltaPickerOpen ? '▴' : '▾'}</span>
              </button>
              <button
                type="button"
                className="ci-step-nav"
                aria-label="下一次模型请求"
                title="切换到下一次模型请求"
                disabled={deltaInfo.targetIdx >= snap.requests.length - 1}
                onClick={() => {
                  const nextReq = snap.requests[deltaInfo.targetIdx + 1];
                  if (nextReq) setDeltaTargetSeq(nextReq.seq);
                }}
              >
                ›
              </button>

              {deltaPickerOpen ? (
                <div className="ci-step-pop" role="dialog" aria-label="选择目标请求步">
                  <div className="ci-step-pop-head">
                    <input
                      type="search"
                      className="ci-step-pop-input"
                      placeholder="搜索 #步号、Turn、模型…"
                      value={deltaPickerQuery}
                      onChange={(e) => setDeltaPickerQuery(e.target.value)}
                      autoFocus
                    />
                    {hasHistoricalReqs ? (
                      <div className="ci-seg">
                        <button
                          type="button"
                          className={`ci-seg-btn ${deltaPickerScope === 'active' ? 'on' : ''}`}
                          onClick={() => setDeltaPickerScope('active')}
                        >
                          活跃
                        </button>
                        <button
                          type="button"
                          className={`ci-seg-btn ${deltaPickerScope === 'all' ? 'on' : ''}`}
                          onClick={() => setDeltaPickerScope('all')}
                        >
                          全部
                        </button>
                      </div>
                    ) : null}
                  </div>
                  <div className="ci-step-pop-list">
                    {pickerRequests.length === 0 ? (
                      <div className="ci-step-pop-empty">无匹配的请求步</div>
                    ) : (
                      pickerRequests.map((r) => {
                        const isCur = r.seq === deltaInfo.target.seq;
                        const isSpike = r.deltaTokens >= 25_000;
                        return (
                          <button
                            key={r.seq}
                            type="button"
                            className={`ci-step-pop-row ${isCur ? 'on' : ''}`}
                            onClick={() => {
                              setDeltaTargetSeq(r.seq);
                              setDeltaPickerOpen(false);
                            }}
                          >
                            <span className="ci-step-pop-id">#{r.globalStep}</span>
                            <span className="ci-step-pop-turn">Turn {r.turn}</span>
                            {r.isPostCheckpoint ? <span className="ci-ev-tag violet">压缩后</span> : null}
                            {isSpike ? <span className="ci-ev-tag warn">暴涨</span> : null}
                            {!r.inActiveWindow ? <span className="ci-ev-hist">历史</span> : null}
                            <span className="spacer" />
                            <span className="ci-step-pop-delta">{fmtSigned(r.deltaTokens)}</span>
                            <span className="ci-step-pop-tot">{fmtCompact(r.total)}</span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              ) : null}
            </div>

            <div className="ci-seg">
              <button
                type="button"
                className={`ci-seg-btn ${deltaBaseKind === 'step' ? 'on' : ''}`}
                title="对比紧邻的前一次模型请求，定位单次工具调用新增"
                onClick={() => setDeltaBaseKind('step')}
              >
                较上次请求
              </button>
              <button
                type="button"
                className={`ci-seg-btn ${deltaBaseKind === 'turn' ? 'on' : ''}`}
                title="对比上一轮用户对话末尾，查看本轮累计增量"
                onClick={() => setDeltaBaseKind('turn')}
              >
                较上轮结束
              </button>
            </div>

            <span className="ci-card-sub">
              {deltaInfo.baseReq
                ? `较 #${deltaInfo.baseReq.globalStep}`
                : deltaBaseKind === 'turn' && deltaInfo.targetIdx > 0
                  ? '首轮累计'
                  : '首次请求'}{' '}
              · +{deltaInfo.delta.addedSeqs.length} / -{deltaInfo.delta.removedSeqs.length} 步 · 净变{' '}
              <strong>{fmtSigned(deltaInfo.delta.netTokens)}</strong>
            </span>
          </div>
        ) : null}

        <div className="ci-pill-group" role="group" aria-label="按类别过滤">
          {PILLS.map((p) => (
            <button
              key={p.key}
              type="button"
              className={`ci-pill ${filterType === p.key ? 'on' : ''}`}
              onClick={() => {
                setFilterType(p.key);
                if (p.key === 'rules') setDeltaMode(false);
                setLimit(PAGE_SIZE);
              }}
            >
              {p.label}
              {p.key === 'rules' && rulesList.length > 0 ? ` (${rulesList.length})` : ''}
            </button>
          ))}
        </div>
      </div>

      {/* Quick one-line entry to Rules when browsing chronological All view */}
      {showRulesBanner ? (
        <button
          type="button"
          className="ci-rules-banner"
          onClick={() => setFilterType('rules')}
        >
          <span className="ci-step-cat" style={{ background: 'var(--cat-rules)' }}>
            RULE
          </span>
          <span>
            本地常驻规则 {rulesList.length} 个（估算 ~{fmtCompact(snap.localConfigRef?.rulesEstTokens)}）
          </span>
          <span className="spacer" />
          <span className="ci-link-btn">查看规则列表 →</span>
        </button>
      ) : null}

      <div className="ci-insp-status">
        {filterType === 'rules'
          ? `本地静态规则 ${matchingRules.length} 个（估算合计 ~${fmtCompact(matchingRules.reduce((a, r) => a + r.estTokens, 0))}）`
          : `匹配 ${matchingNodes.length} 步（当前显示 ${visible.length} 步）${matchingRules.length > 0 ? ` · 含 ${matchingRules.length} 个规则` : ''}`}
      </div>

      {/* Rules Cards */}
      {matchingRules.length > 0 ? (
        <div className="ci-insp-list">
          {matchingRules.map((rule, idx) => {
            const detail = expandedRules.get(rule.path);
            return (
              <div key={rule.path} id={`insp-rule-${idx}`} className="ci-step-card">
                <button type="button" className="ci-step-summary" onClick={() => loadRule(rule.path)}>
                  <div className="ci-step-left">
                    <div className="ci-step-top">
                      <span className="ci-step-cat" style={{ background: 'var(--cat-rules)' }}>
                        RULE
                      </span>
                      <span className={`ci-scope-tag ${rule.scope}`}>{SCOPE_LABEL[rule.scope]}</span>
                      <span className="ci-step-label">{rule.label}</span>
                    </div>
                    <div className="ci-step-preview mono">{rule.path}</div>
                  </div>
                  <div className="ci-step-right" title={`估算 ${fmtNum(rule.estTokens)} tokens · ${fmtNum(rule.bytes)} B`}>
                    <div>
                      <strong>~{fmtCompact(rule.estTokens)}</strong>
                    </div>
                    <div>{fmtCompact(rule.bytes)} B</div>
                  </div>
                </button>

                {detail ? (
                  <RuleDetailPanel
                    detail={detail}
                    onToggleMode={() => {
                      setExpandedRules((prev) => {
                        const cur = prev.get(rule.path);
                        if (!cur) return prev;
                        const next = new Map(prev);
                        next.set(rule.path, { ...cur, renderMode: cur.renderMode === 'raw' ? 'md' : 'raw' });
                        return next;
                      });
                    }}
                    onOpenIde={(uri) => {
                      if (!openWorkspaceFile(uri)) {
                        onToast('打开文件需在 Antigravity 桌面端中运行');
                      }
                    }}
                    onCopy={async (text) => {
                      const ok = await copyToClipboard(text);
                      onToast(ok ? '已复制到剪贴板' : '复制失败');
                    }}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      ) : filterType === 'rules' ? (
        <div className="ci-empty-inline">未扫描到匹配的本地规则文件（全局/插件/工作区）。</div>
      ) : null}

      {/* Step Cards */}
      {filterType !== 'rules' ? (
        <>
          <div className="ci-insp-list">
            {visible.length === 0 && matchingRules.length === 0 ? (
              <div className="ci-empty-inline">没有符合筛选条件的步骤</div>
            ) : (
              (() => {
                const isChrono = sort === 'order-desc' || sort === 'order-asc';
                const renderStepCard = (n: SurfaceNode) => {
                  const detail = expanded.get(n.seq);
                  const isAdded = deltaInfo?.addedSet.has(n.seq);
                  const isRemoved = deltaInfo?.removedSet.has(n.seq);
                  const exactTok = n.pending ? n.estTokens : n.tokens || n.estTokens;
                  const tokText = n.pending
                    ? `~${fmtCompact(n.estTokens)} (待发)`
                    : n.tokens > 0
                      ? fmtCompact(n.tokens)
                      : n.estTokens > 0
                        ? `~${fmtCompact(n.estTokens)}`
                        : '0';
                  const showHistTag = !n.inActiveWindow && (!isChrono || deltaMode);
                  return (
                    <div
                      key={n.seq}
                      id={`insp-step-${n.seq}`}
                      className={`ci-step-card ${isAdded ? 'delta-add' : ''} ${isRemoved ? 'delta-del' : ''}`}
                    >
                      <button type="button" className="ci-step-summary" onClick={() => loadStep(n.seq)}>
                        <div className="ci-step-left">
                          <div className="ci-step-top">
                            <span className="ci-step-idx">#{n.seq}</span>
                            {isAdded ? <span className="ci-delta-badge add">+新增</span> : null}
                            {isRemoved ? <span className="ci-delta-badge del">-释放</span> : null}
                            <span className="ci-step-cat" style={{ background: CAT_COLOR_MAP[n.cat] || 'var(--cat-system)' }}>
                              {n.cat === 'skill' ? 'SKILL' : n.type}
                            </span>
                            <span className="ci-step-label">{n.label}</span>
                            {showHistTag ? <span className="ci-ev-hist">压缩前</span> : null}
                            {n.hasError ? <span className="ci-ev-tag err">ERROR</span> : null}
                          </div>
                          <div className="ci-step-preview">{n.preview || '—'}</div>
                        </div>
                        <div className="ci-step-right" title={`${fmtNum(exactTok)} tokens`}>
                          <div>
                            <strong>{tokText}</strong>
                          </div>
                          <div>{fmtTime(n.createdAt)}</div>
                        </div>
                      </button>

                      {detail ? (
                        <StepDetailPanel
                          detail={detail}
                          onToggleMode={() => {
                            setExpanded((prev) => {
                              const cur = prev.get(n.seq);
                              if (!cur) return prev;
                              const next = new Map(prev);
                              next.set(n.seq, { ...cur, renderMode: cur.renderMode === 'raw' ? 'md' : 'raw' });
                              return next;
                            });
                          }}
                          onCopy={async (text) => {
                            const ok = await copyToClipboard(text);
                            onToast(ok ? '已复制到剪贴板' : '复制失败');
                          }}
                        />
                      ) : null}
                    </div>
                  );
                };

                if (scope === 'all' && !deltaMode && isChrono) {
                  const activeNodes = visible.filter((n) => n.inActiveWindow);
                  const archivedNodes = visible.filter((n) => !n.inActiveWindow);
                  const archiveBlock =
                    archivedNodes.length > 0 ? (
                      <div className="ci-archive-group">
                        <div className="ci-archive-sep sticky" role="separator">
                          <span>压缩前历史（已归档，不在当前活跃窗口）</span>
                        </div>
                        {archivedNodes.map(renderStepCard)}
                      </div>
                    ) : null;
                  if (sort === 'order-desc') {
                    return (
                      <>
                        {activeNodes.map(renderStepCard)}
                        {archiveBlock}
                      </>
                    );
                  }
                  return (
                    <>
                      {archiveBlock}
                      {archiveBlock && activeNodes.length > 0 ? (
                        <div className="ci-archive-sep" role="separator">
                          <span>以下为当前活跃窗口</span>
                        </div>
                      ) : null}
                      {activeNodes.map(renderStepCard)}
                    </>
                  );
                }

                return visible.map(renderStepCard);
              })()
            )}
          </div>

          {matchingNodes.length > visible.length ? (
            <div className="ci-insp-more-wrap">
              <button type="button" className="ci-ghost-btn" onClick={() => setLimit((l) => l + PAGE_SIZE)}>
                加载更多（剩余 {matchingNodes.length - visible.length} 步）
              </button>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function RuleDetailPanel(props: {
  detail: LoadedRuleDetail;
  onToggleMode: () => void;
  onOpenIde: (uri: string) => void;
  onCopy: (text: string) => void;
}) {
  const { detail, onToggleMode, onOpenIde, onCopy } = props;
  if (detail.loading) {
    return (
      <div className="ci-step-detail">
        <span className="ci-card-sub">正在读取规则文件…</span>
      </div>
    );
  }
  if (detail.error) {
    return (
      <div className="ci-step-detail">
        <span className="ci-card-sub" style={{ color: 'var(--ci-error)' }}>
          读取失败：{detail.error}
        </span>
      </div>
    );
  }
  const d = detail.data;
  if (!d) return null;

  return (
    <div className="ci-step-detail">
      <div className="ci-detail-actions">
        <span className="ci-card-sub">
          {fmtCompact(d.content.length)} chars{d.truncatedDisplay ? ' · 已按 512KB 截断' : ''}
        </span>
        <div className="ci-seg-row">
          {d.uri ? (
            <button type="button" className="ci-ghost-btn" onClick={() => onOpenIde(d.uri!)}>
              在 IDE 打开
            </button>
          ) : null}
          <button type="button" className="ci-ghost-btn" onClick={onToggleMode}>
            {detail.renderMode === 'raw' ? 'Markdown 视图' : '原文视图'}
          </button>
          <button type="button" className="ci-ghost-btn" onClick={() => onCopy(d.content)}>
            复制内容
          </button>
        </div>
      </div>

      {detail.renderMode === 'md' ? (
        <div className="ci-detail-md" dangerouslySetInnerHTML={{ __html: renderSimpleMarkdown(d.content) }} />
      ) : (
        <pre className="ci-detail-pre">{d.content}</pre>
      )}
    </div>
  );
}

function StepDetailPanel(props: {
  detail: LoadedDetail;
  onToggleMode: () => void;
  onCopy: (text: string) => void;
}) {
  const { detail, onToggleMode, onCopy } = props;
  if (detail.loading) {
    return (
      <div className="ci-step-detail">
        <span className="ci-card-sub">正在加载完整步骤内容…</span>
      </div>
    );
  }
  if (detail.error) {
    return (
      <div className="ci-step-detail">
        <span className="ci-card-sub" style={{ color: 'var(--ci-error)' }}>
          加载失败：{detail.error}
        </span>
      </div>
    );
  }
  const d = detail.data;
  if (!d) return null;
  const raw = d.step || {};
  const copyPayload = raw.content || raw.error || JSON.stringify(raw, null, 2);

  return (
    <div className="ci-step-detail">
      <div className="ci-detail-actions">
        <span className="ci-card-sub">{d.truncatedDisplay ? '已按 512KB 截断显示' : ''}</span>
        <div className="ci-seg-row">
          {raw.content ? (
            <button type="button" className="ci-ghost-btn" onClick={onToggleMode}>
              {detail.renderMode === 'raw' ? 'Markdown 视图' : '原文视图'}
            </button>
          ) : null}
          <button type="button" className="ci-ghost-btn" onClick={() => onCopy(copyPayload)}>
            复制内容
          </button>
        </div>
      </div>

      {d.matchedTool ? (
        <div>
          <div className="ci-label-sm">调用参数 ({d.matchedTool.name})</div>
          <pre className="ci-detail-pre">{JSON.stringify(d.matchedTool.args || {}, null, 2)}</pre>
        </div>
      ) : null}

      {raw.tool_calls && raw.tool_calls.length > 0 ? (
        <div>
          <div className="ci-label-sm">发起的工具调用 ({raw.tool_calls.length})</div>
          <pre className="ci-detail-pre">{JSON.stringify(raw.tool_calls, null, 2)}</pre>
        </div>
      ) : null}

      {raw.thinking ? (
        <details className="ci-res-details">
          <summary>展开 Thinking 过程 ({fmtCompact(raw.thinking.length)} chars)</summary>
          <pre className="ci-detail-pre" style={{ marginTop: 6 }}>
            {raw.thinking}
          </pre>
        </details>
      ) : null}

      {raw.error ? (
        <div>
          <div className="ci-label-sm" style={{ color: 'var(--ci-error)' }}>
            Error
          </div>
          <pre className="ci-detail-pre">{raw.error}</pre>
        </div>
      ) : null}

      {raw.content ? (
        <div>
          <div className="ci-label-sm">原文 Content ({fmtCompact(raw.content.length)} chars)</div>
          {detail.renderMode === 'md' ? (
            <div
              className="ci-detail-md"
              dangerouslySetInnerHTML={{ __html: renderSimpleMarkdown(raw.content) }}
            />
          ) : (
            <pre className="ci-detail-pre">{raw.content}</pre>
          )}
        </div>
      ) : null}
    </div>
  );
}
