import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ContextCategory,
  LocalConfigRule,
  SessionSnapshot,
  SurfaceNode,
} from '../../shared/types.ts';
import { computeStepDelta } from '../../shared/assemble.ts';
import { CATS } from '../../shared/categories.ts';
import { fmtCompact, fmtNum, fmtTime } from '../../shared/format.ts';
import { fetchRuleDetail, fetchStepDetail, openWorkspaceFile } from '../api.ts';
import { InspectorDeltaPicker } from './InspectorDeltaPicker.tsx';
import {
  copyToClipboard,
  RuleDetailPanel,
  StepDetailPanel,
  type LoadedDetail,
  type LoadedRuleDetail,
} from './InspectorDetailPanels.tsx';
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
  const lastJumpNonceRef = useRef<number>(0);

  const convIdRef = useRef(snap.conversationId);
  convIdRef.current = snap.conversationId;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const expandedRulesRef = useRef(expandedRules);
  expandedRulesRef.current = expandedRules;
  const stepReqSeqRef = useRef<Map<number, number>>(new Map());
  const ruleReqSeqRef = useRef<Map<string, number>>(new Map());
  const nextReqSeqRef = useRef(0);

  const rulesList = snap.localConfigRef?.rules || [];

  useEffect(() => {
    const emptySteps = new Map<number, LoadedDetail>();
    const emptyRules = new Map<string, LoadedRuleDetail>();
    expandedRef.current = emptySteps;
    expandedRulesRef.current = emptyRules;
    stepReqSeqRef.current.clear();
    ruleReqSeqRef.current.clear();
    setExpanded(emptySteps);
    setExpandedRules(emptyRules);
    setScope('active');
    setSort('order-desc');
    setFilterType('all');
    setSearch('');
    setLimit(PAGE_SIZE);
    setDeltaMode(false);
    setDeltaTargetSeq(null);
  }, [snap.conversationId]);

  const loadStep = useCallback(
    async (stepIndex: number, forceOpen = false) => {
      const convId = snap.conversationId;
      const existing = expandedRef.current.get(stepIndex);
      if (!forceOpen && existing) {
        stepReqSeqRef.current.delete(stepIndex);
        const nextSnap = new Map(expandedRef.current);
        nextSnap.delete(stepIndex);
        expandedRef.current = nextSnap;
        setExpanded((prev) => {
          if (!prev.has(stepIndex)) return prev;
          const next = new Map(prev);
          next.delete(stepIndex);
          return next;
        });
        return;
      }
      if (existing?.data && !existing.loading) {
        return;
      }
      const reqSeq = ++nextReqSeqRef.current;
      stepReqSeqRef.current.set(stepIndex, reqSeq);
      const loadingEntry: LoadedDetail = { loading: true, renderMode: 'raw' };
      const nextSnap = new Map(expandedRef.current);
      nextSnap.set(stepIndex, loadingEntry);
      expandedRef.current = nextSnap;
      setExpanded((prev) => {
        const next = new Map(prev);
        next.set(stepIndex, loadingEntry);
        return next;
      });
      try {
        const data = await fetchStepDetail(convId, stepIndex);
        if (convIdRef.current !== convId || stepReqSeqRef.current.get(stepIndex) !== reqSeq) return;
        const doneEntry: LoadedDetail = { loading: false, data, renderMode: 'raw' };
        if (expandedRef.current.has(stepIndex)) {
          const updated = new Map(expandedRef.current);
          updated.set(stepIndex, doneEntry);
          expandedRef.current = updated;
        }
        setExpanded((prev) => {
          if (!prev.has(stepIndex)) return prev;
          const next = new Map(prev);
          next.set(stepIndex, doneEntry);
          return next;
        });
      } catch (err) {
        if (convIdRef.current !== convId || stepReqSeqRef.current.get(stepIndex) !== reqSeq) return;
        const errEntry: LoadedDetail = {
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          renderMode: 'raw',
        };
        if (expandedRef.current.has(stepIndex)) {
          const updated = new Map(expandedRef.current);
          updated.set(stepIndex, errEntry);
          expandedRef.current = updated;
        }
        setExpanded((prev) => {
          if (!prev.has(stepIndex)) return prev;
          const next = new Map(prev);
          next.set(stepIndex, errEntry);
          return next;
        });
      }
    },
    [snap.conversationId],
  );

  const loadRule = useCallback(
    async (rulePath: string, forceOpen = false) => {
      const convId = snap.conversationId;
      const existing = expandedRulesRef.current.get(rulePath);
      if (!forceOpen && existing) {
        ruleReqSeqRef.current.delete(rulePath);
        const nextSnap = new Map(expandedRulesRef.current);
        nextSnap.delete(rulePath);
        expandedRulesRef.current = nextSnap;
        setExpandedRules((prev) => {
          if (!prev.has(rulePath)) return prev;
          const next = new Map(prev);
          next.delete(rulePath);
          return next;
        });
        return;
      }
      if (existing?.data && !existing.loading) {
        return;
      }
      const reqSeq = ++nextReqSeqRef.current;
      ruleReqSeqRef.current.set(rulePath, reqSeq);
      const loadingEntry: LoadedRuleDetail = { loading: true, renderMode: 'md' };
      const nextSnap = new Map(expandedRulesRef.current);
      nextSnap.set(rulePath, loadingEntry);
      expandedRulesRef.current = nextSnap;
      setExpandedRules((prev) => {
        const next = new Map(prev);
        next.set(rulePath, loadingEntry);
        return next;
      });
      try {
        const data = await fetchRuleDetail(convId, rulePath);
        if (convIdRef.current !== convId || ruleReqSeqRef.current.get(rulePath) !== reqSeq) return;
        const doneEntry: LoadedRuleDetail = { loading: false, data, renderMode: 'md' };
        if (expandedRulesRef.current.has(rulePath)) {
          const updated = new Map(expandedRulesRef.current);
          updated.set(rulePath, doneEntry);
          expandedRulesRef.current = updated;
        }
        setExpandedRules((prev) => {
          if (!prev.has(rulePath)) return prev;
          const next = new Map(prev);
          next.set(rulePath, doneEntry);
          return next;
        });
      } catch (err) {
        if (convIdRef.current !== convId || ruleReqSeqRef.current.get(rulePath) !== reqSeq) return;
        const errEntry: LoadedRuleDetail = {
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          renderMode: 'md',
        };
        if (expandedRulesRef.current.has(rulePath)) {
          const updated = new Map(expandedRulesRef.current);
          updated.set(rulePath, errEntry);
          expandedRulesRef.current = updated;
        }
        setExpandedRules((prev) => {
          if (!prev.has(rulePath)) return prev;
          const next = new Map(prev);
          next.set(rulePath, errEntry);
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
        const hay = `${n.seq} ${n.type} ${n.form || ''} ${n.label} ${n.tool || ''} ${n.skill || ''} ${n.preview}`.toLowerCase();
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
              const next = !deltaMode;
              setDeltaMode(next);
              if (next && filterType === 'rules') setFilterType('all');
            }}
          >
            Δ 增量对比
          </button>
        </div>

        {deltaMode && deltaInfo ? (
          <InspectorDeltaPicker
            conversationId={snap.conversationId}
            requests={snap.requests}
            targetIdx={deltaInfo.targetIdx}
            target={deltaInfo.target}
            baseReq={deltaInfo.baseReq}
            addedCount={deltaInfo.delta.addedSeqs.length}
            removedCount={deltaInfo.delta.removedSeqs.length}
            netTokens={deltaInfo.delta.netTokens}
            deltaBaseKind={deltaBaseKind}
            onSelectTarget={setDeltaTargetSeq}
            onSelectBaseKind={setDeltaBaseKind}
          />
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
