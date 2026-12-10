import type { CSSProperties } from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ContextCategory,
  LocalConfigRule,
  SessionSnapshot,
  SurfaceNode,
} from '../../shared/types.ts';
import {
  computeStepDelta,
  matchesInspectorExactFilter,
  nodeEffectiveTokens,
  type InspectorExactFilter,
} from '../../shared/assemble.ts';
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
const EMPTY_STEP_MAP = new Map<number, LoadedDetail>();
const EMPTY_RULE_MAP = new Map<string, LoadedRuleDetail>();

export type InspectorFilterType = 'all' | 'rules' | ContextCategory | 'error';

export interface InspectorJump {
  seq?: number;
  deltaSeq?: number;
  deltaBase?: 'step' | 'turn';
  sort?: 'order-desc' | 'order-asc' | 'tokens-desc';
  rulePath?: string;
  filter?: InspectorFilterType;
  exactFilter?: InspectorExactFilter | null;
  search?: string;
  scope?: 'active' | 'all';
  nonce: number;
}

const CAT_COLOR_MAP = Object.fromEntries(CATS.map((c) => [c.key, c.color])) as Record<ContextCategory, string>;

function isPathLikeLabel(text: string): boolean {
  return !/\s/.test(text) && (text.startsWith('/') || text.startsWith('~/') || text.startsWith('./') || text.startsWith('../'));
}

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
  refreshNonce?: number;
  onConsumeJump?: () => void;
  onToast: (msg: string) => void;
}) {
  const { snap, jump, refreshNonce = 0, onConsumeJump, onToast } = props;

  const [scope, setScope] = useState<'active' | 'all'>('active');
  const [sort, setSort] = useState<'order-desc' | 'order-asc' | 'tokens-desc'>('order-desc');
  const [filterType, setFilterType] = useState<InspectorFilterType>('all');
  const [exactFilter, setExactFilter] = useState<InspectorExactFilter | null>(null);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [expandedState, setExpandedState] = useState<{ convId: string; map: Map<number, LoadedDetail> }>(() => ({
    convId: snap.conversationId,
    map: new Map(),
  }));
  const [expandedRulesState, setExpandedRulesState] = useState<{
    convId: string;
    map: Map<string, LoadedRuleDetail>;
  }>(() => ({
    convId: snap.conversationId,
    map: new Map(),
  }));
  const activeExpanded = expandedState.convId === snap.conversationId ? expandedState.map : EMPTY_STEP_MAP;
  const activeExpandedRules =
    expandedRulesState.convId === snap.conversationId ? expandedRulesState.map : EMPTY_RULE_MAP;

  // DSH highlight: Step/Turn Delta comparison mode
  const [deltaMode, setDeltaMode] = useState(false);
  const [deltaTargetSeq, setDeltaTargetSeq] = useState<number | null>(null);
  const [deltaBaseKind, setDeltaBaseKind] = useState<'step' | 'turn'>('step');
  const [focusedTarget, setFocusedTarget] = useState<
    { kind: 'step'; seq: number } | { kind: 'rule'; path: string } | null
  >(null);
  const [pendingScrollNonce, setPendingScrollNonce] = useState<number | null>(null);
  const [flashActive, setFlashActive] = useState(false);
  const focusedCardRef = useRef<HTMLDivElement | null>(null);
  const pendingAnchorRef = useRef<{ el: HTMLElement; prevTop: number } | null>(null);
  const flashTimerRef = useRef<number>(0);
  const scrollRafRef = useRef<number>(0);
  const lastScrolledNonceRef = useRef<number>(0);
  const lastJumpNonceRef = useRef<number>(0);

  const clearJumpFocus = useCallback(() => {
    setFocusedTarget(null);
    setPendingScrollNonce(null);
    setFlashActive(false);
    window.clearTimeout(flashTimerRef.current);
    window.cancelAnimationFrame(scrollRafRef.current);
  }, []);

  useEffect(() => {
    return () => {
      window.clearTimeout(flashTimerRef.current);
      window.cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  const convIdRef = useRef(snap.conversationId);
  convIdRef.current = snap.conversationId;
  const expandedRef = useRef(activeExpanded);
  expandedRef.current = activeExpanded;
  const expandedRulesRef = useRef(activeExpandedRules);
  expandedRulesRef.current = activeExpandedRules;
  const stepReqSeqRef = useRef<Map<number, number>>(new Map());
  const ruleReqSeqRef = useRef<Map<string, number>>(new Map());
  const nextReqSeqRef = useRef(0);

  const rulesList = snap.localConfigRef?.rules || [];

  useEffect(() => {
    const emptySteps = new Map<number, LoadedDetail>();
    const emptyRules = new Map<string, LoadedRuleDetail>();
    expandedRef.current = emptySteps;
    expandedRulesRef.current = emptyRules;
    pendingAnchorRef.current = null;
    stepReqSeqRef.current.clear();
    ruleReqSeqRef.current.clear();
    setExpandedState({ convId: snap.conversationId, map: emptySteps });
    setExpandedRulesState({ convId: snap.conversationId, map: emptyRules });
    setScope('active');
    setSort('order-desc');
    setFilterType('all');
    setExactFilter(null);
    setSearch('');
    setLimit(PAGE_SIZE);
    setDeltaMode(false);
    setDeltaTargetSeq(null);
    clearJumpFocus();
  }, [snap.conversationId, clearJumpFocus]);

  const collapseAllRules = useCallback((convId: string) => {
    ruleReqSeqRef.current.clear();
    if (expandedRulesRef.current.size === 0) return;
    const empty = new Map<string, LoadedRuleDetail>();
    expandedRulesRef.current = empty;
    setExpandedRulesState({ convId, map: empty });
  }, []);

  const collapseAllSteps = useCallback((convId: string) => {
    stepReqSeqRef.current.clear();
    if (expandedRef.current.size === 0) return;
    const empty = new Map<number, LoadedDetail>();
    expandedRef.current = empty;
    setExpandedState({ convId, map: empty });
  }, []);

  const loadStep = useCallback(
    async (stepIndex: number, forceOpen = false) => {
      const convId = snap.conversationId;
      const existing = expandedRef.current.get(stepIndex);
      if (!forceOpen && existing) {
        collapseAllSteps(convId);
        return;
      }
      collapseAllRules(convId);
      if (existing?.data && !existing.loading) {
        if (expandedRef.current.size > 1) {
          stepReqSeqRef.current.clear();
          const only = new Map<number, LoadedDetail>([[stepIndex, existing]]);
          expandedRef.current = only;
          setExpandedState({ convId, map: only });
        }
        return;
      }
      const reqSeq = ++nextReqSeqRef.current;
      stepReqSeqRef.current.clear();
      stepReqSeqRef.current.set(stepIndex, reqSeq);
      const loadingEntry: LoadedDetail = { loading: true, renderMode: 'raw' };
      const nextSnap = new Map<number, LoadedDetail>([[stepIndex, loadingEntry]]);
      expandedRef.current = nextSnap;
      setExpandedState({ convId, map: nextSnap });
      try {
        const data = await fetchStepDetail(convId, stepIndex);
        if (convIdRef.current !== convId || stepReqSeqRef.current.get(stepIndex) !== reqSeq) return;
        const doneEntry: LoadedDetail = { loading: false, data, renderMode: 'raw' };
        if (expandedRef.current.has(stepIndex)) {
          const updated = new Map(expandedRef.current);
          updated.set(stepIndex, doneEntry);
          expandedRef.current = updated;
        }
        setExpandedState((prev) => {
          if (prev.convId !== convId || !prev.map.has(stepIndex)) return prev;
          const next = new Map(prev.map);
          next.set(stepIndex, doneEntry);
          return { convId, map: next };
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
        setExpandedState((prev) => {
          if (prev.convId !== convId || !prev.map.has(stepIndex)) return prev;
          const next = new Map(prev.map);
          next.set(stepIndex, errEntry);
          return { convId, map: next };
        });
      }
    },
    [snap.conversationId, collapseAllRules, collapseAllSteps],
  );

  const loadRule = useCallback(
    async (rulePath: string, forceOpen = false, forceReload = false) => {
      const convId = snap.conversationId;
      const existing = expandedRulesRef.current.get(rulePath);
      if (!forceOpen && !forceReload && existing) {
        collapseAllRules(convId);
        return;
      }
      collapseAllSteps(convId);
      if (!forceReload && existing?.data && !existing.loading) {
        if (expandedRulesRef.current.size > 1) {
          ruleReqSeqRef.current.clear();
          const only = new Map<string, LoadedRuleDetail>([[rulePath, existing]]);
          expandedRulesRef.current = only;
          setExpandedRulesState({ convId, map: only });
        }
        return;
      }
      const keepMode = existing?.renderMode || 'md';
      const reqSeq = ++nextReqSeqRef.current;
      ruleReqSeqRef.current.clear();
      ruleReqSeqRef.current.set(rulePath, reqSeq);
      const loadingEntry: LoadedRuleDetail = {
        loading: true,
        ...(existing?.data ? { data: existing.data } : {}),
        renderMode: keepMode,
      };
      const nextSnap = new Map<string, LoadedRuleDetail>([[rulePath, loadingEntry]]);
      expandedRulesRef.current = nextSnap;
      setExpandedRulesState({ convId, map: nextSnap });
      try {
        const data = await fetchRuleDetail(convId, rulePath);
        if (convIdRef.current !== convId || ruleReqSeqRef.current.get(rulePath) !== reqSeq) return;
        const doneEntry: LoadedRuleDetail = { loading: false, data, renderMode: keepMode };
        if (expandedRulesRef.current.has(rulePath)) {
          const updated = new Map(expandedRulesRef.current);
          updated.set(rulePath, doneEntry);
          expandedRulesRef.current = updated;
        }
        setExpandedRulesState((prev) => {
          if (prev.convId !== convId || !prev.map.has(rulePath)) return prev;
          const next = new Map(prev.map);
          next.set(rulePath, doneEntry);
          return { convId, map: next };
        });
      } catch (err) {
        if (convIdRef.current !== convId || ruleReqSeqRef.current.get(rulePath) !== reqSeq) return;
        const errEntry: LoadedRuleDetail = {
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          renderMode: keepMode,
        };
        if (expandedRulesRef.current.has(rulePath)) {
          const updated = new Map(expandedRulesRef.current);
          updated.set(rulePath, errEntry);
          expandedRulesRef.current = updated;
        }
        setExpandedRulesState((prev) => {
          if (prev.convId !== convId || !prev.map.has(rulePath)) return prev;
          const next = new Map(prev.map);
          next.set(rulePath, errEntry);
          return { convId, map: next };
        });
      }
    },
    [snap.conversationId, collapseAllRules, collapseAllSteps],
  );

  // Reload already-expanded rules whenever rule metadata changes on disk or the user triggers a manual refresh
  const lastRuleRefreshNonceRef = useRef(refreshNonce);
  useEffect(() => {
    const manualRefreshed = refreshNonce !== lastRuleRefreshNonceRef.current;
    lastRuleRefreshNonceRef.current = refreshNonce;
    const expanded = expandedRulesRef.current;
    if (expanded.size === 0) return;

    const byPath = new Map(rulesList.map((r) => [r.path, r]));
    const removedPaths: string[] = [];
    for (const [rulePath, entry] of expanded.entries()) {
      const latest = byPath.get(rulePath);
      if (!latest) {
        removedPaths.push(rulePath);
        continue;
      }
      const changed =
        !entry.loading &&
        Boolean(entry.data) &&
        (latest.bytes !== entry.data!.bytes ||
          latest.estTokens !== entry.data!.estTokens ||
          (latest.mtimeMs !== undefined && latest.mtimeMs !== entry.data!.mtimeMs));
      if (manualRefreshed || changed) {
        void loadRule(rulePath, true, true);
      }
    }
    if (removedPaths.length > 0) {
      const convId = snap.conversationId;
      const nextSnap = new Map(expandedRulesRef.current);
      for (const p of removedPaths) {
        ruleReqSeqRef.current.delete(p);
        nextSnap.delete(p);
      }
      expandedRulesRef.current = nextSnap;
      setExpandedRulesState((prev) => {
        if (prev.convId !== convId) return prev;
        const next = new Map(prev.map);
        for (const p of removedPaths) next.delete(p);
        return { convId, map: next };
      });
    }
  }, [rulesList, refreshNonce, snap.conversationId, loadRule]);

  // Handle cross-tab jump requests once per jump nonce (avoid re-triggering on live polls or tab revisits)
  useEffect(() => {
    if (!jump || jump.nonce === lastJumpNonceRef.current) return;
    lastJumpNonceRef.current = jump.nonce;
    onConsumeJump?.();
    if (jump.rulePath) {
      setFilterType('rules');
      setExactFilter(null);
      setSearch('');
      setDeltaMode(false);
      loadRule(jump.rulePath, true);
      if (rulesList.some((r) => r.path === jump.rulePath)) {
        setFocusedTarget({ kind: 'rule', path: jump.rulePath });
        setPendingScrollNonce(jump.nonce);
      } else {
        clearJumpFocus();
      }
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
        const addedSet = new Set(delta.addedSeqs);
        const removedSet = new Set(delta.removedSeqs);
        const pickTopNode = (seqSet: Set<number>): SurfaceNode | null => {
          let best: SurfaceNode | null = null;
          for (const n of snap.nodes) {
            if (!seqSet.has(n.seq)) continue;
            if (!best || nodeEffectiveTokens(n) > nodeEffectiveTokens(best)) best = n;
          }
          return best;
        };
        const focusNode = pickTopNode(addedSet) ?? pickTopNode(removedSet);
        setScope('all');
        setFilterType('all');
        setExactFilter(null);
        setSearch('');
        setSort(jump.sort || 'tokens-desc');
        setDeltaBaseKind(baseKind);
        setDeltaTargetSeq(jump.deltaSeq);
        setDeltaMode(true);
        setLimit((prev) => Math.max(prev, Math.max(PAGE_SIZE, delta.addedSeqs.length + delta.removedSeqs.length)));
        if (focusNode) {
          loadStep(focusNode.seq, true);
          setFocusedTarget({ kind: 'step', seq: focusNode.seq });
          setPendingScrollNonce(jump.nonce);
        } else {
          clearJumpFocus();
        }
        return;
      }
      // Fallback if deltaSeq is not a request step
      setScope('all');
      setFilterType('all');
      setExactFilter(null);
      setSearch('');
      if (jump.sort) setSort(jump.sort);
      setDeltaMode(false);
      const fallbackSort = jump.sort ?? sort;
      const fallbackList = [...snap.nodes];
      if (fallbackSort === 'order-desc') fallbackList.sort((a, b) => b.seq - a.seq);
      else if (fallbackSort === 'tokens-desc') {
        fallbackList.sort((a, b) => nodeEffectiveTokens(b) - nodeEffectiveTokens(a) || b.seq - a.seq);
      }
      const fallbackIdx = fallbackList.findIndex((n) => n.seq === jump.deltaSeq);
      const fallbackNeeded = fallbackIdx >= 0 ? fallbackIdx + 20 : PAGE_SIZE;
      setLimit((prev) => Math.max(prev, Math.min(fallbackList.length, fallbackNeeded)));
      loadStep(jump.deltaSeq, true);
      if (fallbackIdx >= 0) {
        setFocusedTarget({ kind: 'step', seq: jump.deltaSeq });
        setPendingScrollNonce(jump.nonce);
      } else {
        clearJumpFocus();
      }
      return;
    }
    if (jump.scope) setScope(jump.scope);
    if (jump.sort) setSort(jump.sort);
    if (jump.exactFilter !== undefined) {
      setExactFilter(jump.exactFilter);
      setDeltaMode(false);
      setLimit(PAGE_SIZE);
    } else if (jump.filter !== undefined || jump.search !== undefined || jump.seq !== undefined) {
      setExactFilter(null);
    }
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
      const nextScope = targetNode && !targetNode.inActiveWindow ? 'all' : (jump.scope ?? scope);
      if (nextScope === 'all') setScope('all');
      setFilterType('all');
      setExactFilter(null);
      setSearch('');
      setDeltaMode(false);
      const nextSort = jump.sort ?? sort;
      const nextList = snap.nodes.filter((n) => nextScope === 'all' || n.inActiveWindow);
      if (nextSort === 'order-desc') nextList.sort((a, b) => b.seq - a.seq);
      else if (nextSort === 'tokens-desc') {
        nextList.sort((a, b) => nodeEffectiveTokens(b) - nodeEffectiveTokens(a) || b.seq - a.seq);
      }
      const targetIdx = nextList.findIndex((n) => n.seq === jump.seq);
      const needed = targetIdx >= 0 ? targetIdx + 20 : PAGE_SIZE;
      setLimit((prev) => Math.max(prev, Math.min(nextList.length, needed)));
      loadStep(jump.seq, true);
      if (targetIdx >= 0) {
        setFocusedTarget({ kind: 'step', seq: jump.seq });
        setPendingScrollNonce(jump.nonce);
      } else {
        clearJumpFocus();
      }
    } else {
      clearJumpFocus();
    }
  }, [jump, snap.nodes, snap.requests, snap.current, rulesList, loadStep, loadRule, clearJumpFocus, onConsumeJump]);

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
    const showInAll = filterType === 'all' && q.length > 0;
    if (filterType !== 'rules' && !showInAll) return [];
    return rulesList.filter((r) => {
      if (!q) return true;
      return `${r.label} ${r.path} ${SCOPE_LABEL[r.scope]} rule`.toLowerCase().includes(q);
    });
  }, [rulesList, filterType, search, deltaMode]);

  const matchingNodes = useMemo(() => {
    if (filterType === 'rules') return [];
    const q = search.trim().toLowerCase();
    let list: SurfaceNode[] = snap.nodes.filter((n) => {
      if (deltaInfo) {
        if (!deltaInfo.addedSet.has(n.seq) && !deltaInfo.removedSet.has(n.seq)) return false;
      } else if (scope === 'active' && !n.inActiveWindow) {
        return false;
      }
      if (exactFilter) {
        if (!matchesInspectorExactFilter(n, exactFilter)) return false;
      } else if (filterType === 'error') {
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
      list = [...list].sort((a, b) => nodeEffectiveTokens(b) - nodeEffectiveTokens(a) || b.seq - a.seq);
    }
    return list;
  }, [snap.nodes, scope, filterType, exactFilter, search, sort, deltaInfo]);

  const visible = useMemo(() => matchingNodes.slice(0, limit), [matchingNodes, limit]);

  // Keep a clicked card anchored in viewport when accordion-closing an expanded card above it
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor) return;
    pendingAnchorRef.current = null;
    if (!anchor.el.isConnected) return;
    const delta = anchor.el.getBoundingClientRect().top - anchor.prevTop;
    if (Math.abs(delta) >= 1) {
      window.scrollBy(0, delta);
    }
  }, [expandedState, expandedRulesState]);

  // Dock the jumped step/rule cleanly below the sticky header once its card node is mounted
  useEffect(() => {
    if (pendingScrollNonce === null || pendingScrollNonce === lastScrolledNonceRef.current) return;
    const el = focusedCardRef.current;
    if (!el) return;
    lastScrolledNonceRef.current = pendingScrollNonce;
    setPendingScrollNonce(null);
    setFlashActive(false);
    window.clearTimeout(flashTimerRef.current);
    window.cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = window.requestAnimationFrame(() => {
      if (!el.isConnected) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setFlashActive(true);
      flashTimerRef.current = window.setTimeout(() => setFlashActive(false), 1550);
    });
  }, [pendingScrollNonce, focusedTarget, visible, matchingRules]);
  const showRulesBanner =
    filterType === 'all' && !deltaMode && !search.trim() && rulesList.length > 0;
  const rulesEstSum = useMemo(() => matchingRules.reduce((a, r) => a + r.estTokens, 0), [matchingRules]);
  const statusShort =
    filterType === 'rules'
      ? `${matchingRules.length} 规则 · ~${fmtCompact(rulesEstSum)}`
      : visible.length < matchingNodes.length
        ? `${visible.length}/${matchingNodes.length} 步`
        : `${matchingNodes.length} 步${matchingRules.length > 0 ? ` + ${matchingRules.length} 规则` : ''}`;
  const statusTitle =
    filterType === 'rules'
      ? `本地静态规则 ${matchingRules.length} 个（估算合计 ~${fmtCompact(rulesEstSum)}）`
      : `匹配 ${matchingNodes.length} 步（当前显示 ${visible.length} 步）${matchingRules.length > 0 ? ` · 含 ${matchingRules.length} 个规则` : ''}`;

  return (
    <div className="ci-tab-stack ci-insp-stack">
      {/* Controls */}
      <div className="ci-insp-controls">
        <div className="ci-insp-row ci-insp-search-row">
          <label className="ci-search">
            <svg className="ci-icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="7" cy="7" r="4.25" />
              <path d="m10.25 10.25 3.25 3.25" />
            </svg>
            <input
              type="search"
              placeholder="搜索内容、规则名、工具名、Step…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                clearJumpFocus();
                setLimit(PAGE_SIZE);
              }}
            />
            {search ? (
              <button
                type="button"
                className="ci-search-x"
                onClick={() => {
                  setSearch('');
                  clearJumpFocus();
                }}
                aria-label="清除搜索"
              >
                ×
              </button>
            ) : null}
          </label>

          <button
            type="button"
            className={`ci-pill ci-delta-toggle ${deltaMode ? 'on' : ''}`}
            disabled={snap.requests.length === 0}
            title="对比某次模型请求相对上次请求或上轮结束的新增与释放内容"
            onClick={() => {
              const next = !deltaMode;
              setDeltaMode(next);
              clearJumpFocus();
              if (!next) setLimit(PAGE_SIZE);
              if (next && filterType === 'rules') setFilterType('all');
            }}
          >
            Δ 增量对比
          </button>
        </div>

        <div className="ci-insp-row ci-insp-filter-row">
          <span className={`ci-select-wrap ${deltaMode || filterType === 'rules' ? 'disabled' : ''}`}>
            <select
              aria-label="检视范围"
              disabled={deltaMode || filterType === 'rules'}
              value={scope}
              onChange={(e) => {
                setScope(e.target.value as 'active' | 'all');
                clearJumpFocus();
                setLimit(PAGE_SIZE);
              }}
            >
              <option value="active">活跃窗口</option>
              <option value="all">完整历史</option>
            </select>
          </span>

          <span className={`ci-select-wrap ${filterType === 'rules' ? 'disabled' : ''}`}>
            <select
              aria-label="排序方式"
              disabled={filterType === 'rules'}
              value={sort}
              onChange={(e) => {
                setSort(e.target.value as 'order-desc' | 'order-asc' | 'tokens-desc');
                clearJumpFocus();
                setLimit(PAGE_SIZE);
              }}
            >
              <option value="order-desc">最新在前</option>
              <option value="order-asc">最早在前</option>
              <option value="tokens-desc">Token 降序</option>
            </select>
          </span>

          <span className="ci-insp-status" title={statusTitle}>
            {statusShort}
          </span>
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
            onSelectTarget={(seq) => {
              clearJumpFocus();
              setDeltaTargetSeq(seq);
            }}
            onSelectBaseKind={(kind) => {
              clearJumpFocus();
              setDeltaBaseKind(kind);
            }}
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
                setExactFilter(null);
                clearJumpFocus();
                if (p.key === 'rules') setDeltaMode(false);
                setLimit(PAGE_SIZE);
              }}
            >
              {p.label}
              {p.key === 'rules' && rulesList.length > 0 ? ` (${rulesList.length})` : ''}
            </button>
          ))}
          {exactFilter ? (
            <button
              type="button"
              className="ci-pill on mono"
              title="点击清除精准工具/Skill 筛选"
              onClick={() => {
                setExactFilter(null);
                clearJumpFocus();
                setLimit(PAGE_SIZE);
              }}
            >
              {exactFilter.kind === 'skill' ? 'Skill' : exactFilter.kind === 'inject' ? '注入' : '工具'}：{exactFilter.name}
              {exactFilter.excludePending ? '（已入窗）' : ''} ×
            </button>
          ) : null}
        </div>
      </div>

      {/* Quick one-line entry to Rules when browsing chronological All view */}
      {showRulesBanner ? (
        <button
          type="button"
          className="ci-rules-banner"
          onClick={() => {
            clearJumpFocus();
            setFilterType('rules');
          }}
        >
          <span className="ci-step-cat" style={{ '--cat-c': 'var(--cat-rules)' } as CSSProperties}>
            RULE
          </span>
          <span>
            本地常驻规则 {rulesList.length} 个（估算 ~{fmtCompact(snap.localConfigRef?.rulesEstTokens)}）
          </span>
          <span className="spacer" />
          <span className="ci-link-btn">查看规则列表 →</span>
        </button>
      ) : null}

      {/* Rules Cards */}
      {matchingRules.length > 0 ? (
        <div className="ci-insp-list">
          {matchingRules.map((rule) => {
            const detail = activeExpandedRules.get(rule.path);
            const isFocusedRule = focusedTarget?.kind === 'rule' && focusedTarget.path === rule.path;
            return (
              <div
                key={rule.path}
                ref={isFocusedRule ? focusedCardRef : undefined}
                className={`ci-step-card ${isFocusedRule ? 'focused' : ''} ${isFocusedRule && flashActive ? 'flash' : ''}`}
              >
                <button
                  type="button"
                  className="ci-step-summary"
                  aria-expanded={Boolean(detail)}
                  onClick={(e) => {
                    clearJumpFocus();
                    if (!detail && (activeExpanded.size > 0 || activeExpandedRules.size > 0)) {
                      const cardEl = e.currentTarget.closest<HTMLElement>('.ci-step-card');
                      if (cardEl) pendingAnchorRef.current = { el: cardEl, prevTop: cardEl.getBoundingClientRect().top };
                    }
                    loadRule(rule.path);
                  }}
                >
                  <div className="ci-step-left">
                    <div className="ci-step-top">
                      <span className="ci-step-cat" style={{ '--cat-c': 'var(--cat-rules)' } as CSSProperties}>
                        RULE
                      </span>
                      <span className={`ci-scope-tag ${rule.scope}`}>{SCOPE_LABEL[rule.scope]}</span>
                      <span className="ci-step-label" title={rule.label}>{rule.label}</span>
                    </div>
                    <div className="ci-step-preview mono ci-path-tail" title={rule.path}>
                      <bdi dir="ltr">{rule.path}</bdi>
                    </div>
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
                      setExpandedRulesState((prev) => {
                        if (prev.convId !== snap.conversationId) return prev;
                        const cur = prev.map.get(rule.path);
                        if (!cur) return prev;
                        const next = new Map(prev.map);
                        next.set(rule.path, { ...cur, renderMode: cur.renderMode === 'raw' ? 'md' : 'raw' });
                        return { convId: prev.convId, map: next };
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
                  const rawDetail = activeExpanded.get(n.seq);
                  const detail =
                    rawDetail && (!rawDetail.data || rawDetail.data.conversationId === snap.conversationId)
                      ? rawDetail
                      : undefined;
                  const isAdded = deltaInfo?.addedSet.has(n.seq);
                  const isRemoved = deltaInfo?.removedSet.has(n.seq);
                  const exactTok = nodeEffectiveTokens(n);
                  const tokText = n.pending ? `~${fmtCompact(n.estTokens)} (待发)` : fmtCompact(n.tokens);
                  const showHistTag = !n.inActiveWindow && (!isChrono || deltaMode);
                  const isFocusedStep = focusedTarget?.kind === 'step' && focusedTarget.seq === n.seq;
                  return (
                    <div
                      key={n.seq}
                      ref={isFocusedStep ? focusedCardRef : undefined}
                      className={`ci-step-card ${isAdded ? 'delta-add' : ''} ${isRemoved ? 'delta-del' : ''} ${isFocusedStep ? 'focused' : ''} ${isFocusedStep && flashActive ? 'flash' : ''}`}
                    >
                      <button
                        type="button"
                        className="ci-step-summary"
                        aria-expanded={Boolean(detail)}
                        onClick={(e) => {
                          clearJumpFocus();
                          if (!detail && (activeExpanded.size > 0 || activeExpandedRules.size > 0)) {
                            const cardEl = e.currentTarget.closest<HTMLElement>('.ci-step-card');
                            if (cardEl) pendingAnchorRef.current = { el: cardEl, prevTop: cardEl.getBoundingClientRect().top };
                          }
                          loadStep(n.seq);
                        }}
                      >
                        <div className="ci-step-left">
                          <div className="ci-step-top">
                            <span className="ci-step-idx">#{n.seq}</span>
                            {isAdded ? <span className="ci-delta-badge add">+新增</span> : null}
                            {isRemoved ? <span className="ci-delta-badge del">-释放</span> : null}
                            <span
                              className="ci-step-cat"
                              style={{ '--cat-c': CAT_COLOR_MAP[n.cat] || 'var(--cat-system)' } as CSSProperties}
                            >
                              {n.cat === 'skill' ? 'SKILL' : n.type}
                            </span>
                            <span
                              className={`ci-step-label ${isPathLikeLabel(n.label) ? 'ci-path-tail' : ''}`}
                              title={n.label}
                            >
                              {isPathLikeLabel(n.label) ? <bdi dir="ltr">{n.label}</bdi> : n.label}
                            </span>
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
                            setExpandedState((prev) => {
                              if (prev.convId !== snap.conversationId) return prev;
                              const cur = prev.map.get(n.seq);
                              if (!cur) return prev;
                              const next = new Map(prev.map);
                              next.set(n.seq, { ...cur, renderMode: cur.renderMode === 'raw' ? 'md' : 'raw' });
                              return { convId: prev.convId, map: next };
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
