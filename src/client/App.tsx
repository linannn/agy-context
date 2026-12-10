import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  InsightsPreset,
  RecentConversationItem,
  SessionSnapshot,
} from '../shared/types.ts';
import type { InspectorExactFilter } from '../shared/assemble.ts';
import {
  ApiError,
  currentHostConversationId,
  fetchRecent,
  fetchSession,
} from './api.ts';
import { initHostThemeSync } from './settings.ts';
import { consumeReloadState, reloadIfAssetsChanged } from './hotReload.ts';
import { AppHeader, type ActiveTab } from './components/AppHeader.tsx';
import { OverviewTab, type OverviewBucketKey } from './components/OverviewTab.tsx';
import { TimelineTab, type TimelineJump } from './components/TimelineTab.tsx';
import { TooltipHost } from './components/Tooltip.tsx';
import { HotspotsTab } from './components/HotspotsTab.tsx';
import { InspectorTab, type InspectorJump } from './components/InspectorTab.tsx';
import { FleetView } from './components/FleetView.tsx';
import {
  DEFAULT_INSIGHTS_LIST_STATE,
  InsightsView,
  type InsightsListState,
} from './components/InsightsView.tsx';
import { buildQuotaBadgeSummary } from './components/UsageQuotaCard.tsx';
import { useQuotaAndGuard } from './hooks/useQuotaAndGuard.ts';
import { useSecondaryViews } from './hooks/useSecondaryViews.ts';

const RUNNING_POLL_MS = 3000;
const IDLE_POLL_MS = 15000;
const HIDDEN_POLL_MS = 30000;
const VALID_TABS: readonly ActiveTab[] = ['overview', 'timeline', 'hotspots', 'inspector', 'fleet', 'insights'];
const VALID_PRESETS: readonly InsightsPreset[] = ['today', '7d', '30d', 'all'];

function scrollPageToTop(): void {
  window.scrollTo(0, 0);
  if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
  document.documentElement.scrollTop = 0;
  if (document.body) document.body.scrollTop = 0;
  const root = document.getElementById('root');
  if (root) root.scrollTop = 0;
}

export function App() {
  const [initialHotState] = useState(() => consumeReloadState(VALID_TABS, VALID_PRESETS));
  const [tab, setTab] = useState<ActiveTab>(() => initialHotState.tab || 'overview');
  const [manualConv, setManualConv] = useState<string>(() => {
    if (initialHotState.manualConv !== undefined) return initialHotState.manualConv;
    const param = new URLSearchParams(location.search).get('conversationId') || '';
    const host = currentHostConversationId();
    return param && host && param === host ? '' : param;
  });
  const [returnOrigin, setReturnOrigin] = useState<{ tab: ActiveTab; convId: string } | null>(null);

  const [snap, setSnap] = useState<SessionSnapshot | null>(null);
  const [recent, setRecent] = useState<RecentConversationItem[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [sessionError, setSessionError] = useState<{ convId: string; status?: number; message: string } | null>(null);

  const [inspectorJump, setInspectorJump] = useState<InspectorJump | null>(null);
  const [inspectorRefreshNonce, setInspectorRefreshNonce] = useState(0);
  const [timelineJump, setTimelineJump] = useState<TimelineJump | null>(null);
  const jumpNonceRef = useRef(0);

  const [insightsPreset, setInsightsPreset] = useState<InsightsPreset>(() => initialHotState.preset || '7d');
  const [insightsListState, setInsightsListState] = useState<InsightsListState>(DEFAULT_INSIGHTS_LIST_STATE);
  const [scrollCacheGuardNonce, setScrollCacheGuardNonce] = useState(0);

  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number>(0);
  useEffect(() => {
    return () => {
      window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2200);
  }, []);

  const {
    cacheGuard,
    loadCacheGuardNow,
    handleUpdateCacheGuard,
    usage,
    usageLoading,
    usageSyncing,
    quotaNow,
    bumpQuotaNow,
    selectedQuotaIds,
    handleChangeSelectedQuotaIds,
    loadUsageNow,
  } = useQuotaAndGuard({ tab, showToast });

  const shellRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);

  const etagRef = useRef('');
  const activeConvRef = useRef('');
  const snapConvRef = useRef('');
  const refreshSeqRef = useRef(0);
  const tabRef = useRef<ActiveTab>(tab);
  tabRef.current = tab;
  const pollSeqRef = useRef(0);
  const recentSeqRef = useRef(0);
  const runningRef = useRef(false);
  const sessionFailCountRef = useRef(0);

  useEffect(() => initHostThemeSync(), []);

  useEffect(() => {
    const shell = shellRef.current;
    const hdr = headerRef.current;
    if (!shell || !hdr) return;
    const sync = () => {
      shell.style.setProperty('--ci-header-h', `${Math.ceil(hdr.getBoundingClientRect().height)}px`);
    };
    sync();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    ro?.observe(hdr);
    return () => ro?.disconnect();
  }, [initialLoading]);

  const targetConv = useCallback(() => manualConv || currentHostConversationId(), [manualConv]);
  const targetConvRef = useRef(targetConv);
  targetConvRef.current = targetConv;

  const hostConv = currentHostConversationId();
  const activeTargetConv = manualConv || hostConv || snap?.conversationId || '';

  const {
    fleet,
    fleetLoading,
    fleetResolvedConv,
    fleetError,
    loadFleetNow,
    loadFleetNowRef,
    insights,
    insightsLoading,
    insightsError,
    loadInsightsNow,
    loadInsightsNowRef,
  } = useSecondaryViews({
    tab,
    targetConv,
    activeTargetConv,
    snap,
    snapConvRef,
    insightsPreset,
  });

  useEffect(() => {
    if (tab !== 'insights') {
      if (scrollCacheGuardNonce !== 0) setScrollCacheGuardNonce(0);
      return;
    }
    if (scrollCacheGuardNonce === 0 || !insights) return;
    const raf = requestAnimationFrame(() => {
      const el = document.getElementById('ci-cache-guard-card');
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setScrollCacheGuardNonce(0);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [tab, insights, scrollCacheGuardNonce]);

  const loadRecent = useCallback(async (force = false) => {
    const seq = ++recentSeqRef.current;
    try {
      const res = await fetchRecent(force);
      if (seq !== recentSeqRef.current) return;
      if (Array.isArray(res.recentConversations)) setRecent(res.recentConversations);
    } catch {
      // ignore background recent list errors
    }
  }, []);

  const pollSession = useCallback(
    async (force = false) => {
      const seq = ++pollSeqRef.current;
      const conv = targetConv();
      if (conv !== activeConvRef.current || force) {
        if (conv !== activeConvRef.current) setSessionError(null);
        activeConvRef.current = conv;
        etagRef.current = '';
      }
      try {
        const res = await fetchSession(conv, etagRef.current || undefined, force);
        if (seq !== pollSeqRef.current || conv !== activeConvRef.current) return;
        sessionFailCountRef.current = 0;
        setSessionError(null);
        setInitialLoading(false);
        if (!res.unchanged) {
          etagRef.current = res.etag || '';
          runningRef.current = Boolean(res.summary?.running);
          snapConvRef.current = res.conversationId || '';
          setSnap(res);
        }
      } catch (err) {
        if (seq !== pollSeqRef.current) return;
        runningRef.current = false;
        etagRef.current = '';
        sessionFailCountRef.current = Math.min(sessionFailCountRef.current + 1, 5);
        setInitialLoading(false);
        setSessionError({
          convId: conv,
          status: err instanceof ApiError ? err.status : undefined,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [targetConv],
  );
  const pollSessionRef = useRef(pollSession);
  pollSessionRef.current = pollSession;

  // Adaptive live polling: 3s while running, 15s while idle, 30s when hidden, exponential backoff on failure
  useEffect(() => {
    let timer = 0;
    let alive = true;
    let gen = 0;
    let lastWake = 0;
    const loop = async () => {
      const myGen = ++gen;
      window.clearTimeout(timer);
      await pollSession(false);
      if (!alive || myGen !== gen) return;
      const fails = sessionFailCountRef.current;
      const delay = document.hidden
        ? HIDDEN_POLL_MS
        : fails > 0
          ? Math.min(60_000, IDLE_POLL_MS * 2 ** Math.min(fails - 1, 2))
          : runningRef.current
            ? RUNNING_POLL_MS
            : IDLE_POLL_MS;
      window.clearTimeout(timer);
      timer = window.setTimeout(loop, delay);
    };
    void loop();

    const wakeNow = () => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - lastWake < 500) return;
      lastWake = now;
      void loop();
    };
    document.addEventListener('visibilitychange', wakeNow);
    window.addEventListener('focus', wakeNow);
    return () => {
      alive = false;
      gen++;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', wakeNow);
      window.removeEventListener('focus', wakeNow);
    };
  }, [pollSession]);

  // Independent non-blocking recent sessions list (does not block initial session paint)
  useEffect(() => {
    void loadRecent(false);
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadRecent(false);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [loadRecent]);

  const switchTab = useCallback(
    (next: ActiveTab) => {
      if (next === 'inspector') setInspectorJump(null);
      if (next === 'timeline') setTimelineJump(null);
      if (next !== 'insights') setScrollCacheGuardNonce(0);
      if (!manualConv) {
        setReturnOrigin((prev) => (prev && prev.tab === next ? null : prev));
      }
      setTab(next);
      requestAnimationFrame(scrollPageToTop);
    },
    [manualConv],
  );

  const handleOpenCacheGuard = useCallback(() => {
    setTab('insights');
    setScrollCacheGuardNonce((n) => n + 1);
  }, []);

  const handleJumpCompactions = useCallback(() => {
    setTab('timeline');
    setTimelineJump({ target: 'events', nonce: ++jumpNonceRef.current });
  }, []);

  const handleConsumeTimelineJump = useCallback(() => setTimelineJump(null), []);

  const handleJumpStep = useCallback((stepIndex: number) => {
    setTab('inspector');
    setInspectorJump({ seq: stepIndex, nonce: ++jumpNonceRef.current });
  }, []);

  const handleJumpSpike = useCallback((stepIndex: number) => {
    setTab('inspector');
    setInspectorJump({ deltaSeq: stepIndex, deltaBase: 'step', sort: 'tokens-desc', nonce: ++jumpNonceRef.current });
  }, []);

  const handleJumpCategory = useCallback(
    (cat: OverviewBucketKey, scope: 'active' | 'all' = 'active') => {
      if (cat === 'system') {
        if (snap?.localConfigRef && snap.localConfigRef.rules.length > 0) {
          setTab('inspector');
          setInspectorJump({ filter: 'rules', search: '', scope, nonce: ++jumpNonceRef.current });
          requestAnimationFrame(scrollPageToTop);
          showToast('系统底座为反推估算，已定位到本地 Rules 规则');
        } else {
          showToast('系统提示与工具定义为反推估算值，不含独立对话步骤');
        }
        return;
      }
      setTab('inspector');
      setInspectorJump({ filter: cat, search: '', scope, nonce: ++jumpNonceRef.current });
      requestAnimationFrame(scrollPageToTop);
    },
    [snap?.localConfigRef, showToast],
  );

  const handleJumpRule = useCallback((rulePath: string) => {
    setTab('inspector');
    setInspectorJump({ rulePath, nonce: ++jumpNonceRef.current });
  }, []);

  const handleFilterTool = useCallback((filter: InspectorExactFilter) => {
    setTab('inspector');
    setInspectorJump({
      filter: filter.kind,
      exactFilter: filter,
      search: '',
      scope: 'active',
      nonce: ++jumpNonceRef.current,
    });
    requestAnimationFrame(scrollPageToTop);
  }, []);

  const handleConsumeInspectorJump = useCallback(() => setInspectorJump(null), []);

  const handleInspectSession = useCallback(
    (convId: string, fromTab?: ActiveTab) => {
      const host = currentHostConversationId();
      const isHost = Boolean(host && convId === host);
      const nextManual = isHost ? '' : convId;
      if (nextManual !== manualConv) {
        setManualConv(nextManual);
        etagRef.current = '';
      }
      const keepReturn = Boolean(fromTab) && (!isHost || Boolean(manualConv));
      setReturnOrigin(keepReturn && fromTab ? { tab: fromTab, convId: manualConv } : null);
      setInspectorJump(null);
      setTimelineJump(null);
      setTab('overview');
      requestAnimationFrame(scrollPageToTop);
    },
    [manualConv],
  );

  const handleReturnToOrigin = useCallback(() => {
    if (!returnOrigin) return;
    const host = currentHostConversationId();
    const nextManual = returnOrigin.convId && returnOrigin.convId !== host ? returnOrigin.convId : '';
    if (nextManual !== manualConv) {
      setManualConv(nextManual);
      etagRef.current = '';
    }
    const targetTab = returnOrigin.tab;
    setReturnOrigin(null);
    setInspectorJump(null);
    setTimelineJump(null);
    setTab(targetTab);
    requestAnimationFrame(scrollPageToTop);
  }, [returnOrigin, manualConv]);

  const handleReturnToHost = useCallback((targetTab?: ActiveTab) => {
    if (currentHostConversationId()) {
      setManualConv('');
      etagRef.current = '';
    }
    setReturnOrigin(null);
    setInspectorJump(null);
    setTimelineJump(null);
    if (targetTab) {
      setTab(targetTab);
      requestAnimationFrame(scrollPageToTop);
    }
  }, []);

  const handleSelectConversation = useCallback(
    (next: string) => {
      setManualConv(next);
      setReturnOrigin(null);
      setInspectorJump(null);
      setTimelineJump(null);
      etagRef.current = '';
      if (tab === 'insights') {
        setTab('overview');
        requestAnimationFrame(scrollPageToTop);
      }
    },
    [tab],
  );

  const handleManualRefresh = useCallback(() => {
    const reqSeq = ++refreshSeqRef.current;
    const reqConv = targetConv();
    void reloadIfAssetsChanged({ tab, preset: insightsPreset, manualConv }).then((reloading) => {
      if (reloading || reqSeq !== refreshSeqRef.current) return;
      bumpQuotaNow();
      void loadRecent(true);
      void loadCacheGuardNow();
      if (targetConvRef.current() !== reqConv) return;
      const curTab = tabRef.current;
      if (curTab === 'fleet') {
        void loadFleetNowRef.current(true);
        void loadUsageNow(false);
      } else if (curTab === 'insights') {
        void loadInsightsNowRef.current(true);
        void loadUsageNow(true);
      } else {
        setInspectorRefreshNonce((n) => n + 1);
        void pollSessionRef.current(true);
        void loadUsageNow(false);
      }
    });
  }, [
    tab,
    insightsPreset,
    manualConv,
    targetConv,
    bumpQuotaNow,
    loadRecent,
    loadCacheGuardNow,
    loadFleetNowRef,
    loadInsightsNowRef,
    loadUsageNow,
  ]);

  const insightsRangeKey = insights ? `${insights.range.preset}:${insights.range.from}:${insights.range.to}` : '';
  const effectiveInsightsListState = useMemo<InsightsListState>(() => {
    if (!insightsRangeKey || !insightsListState.rangeKey || insightsListState.rangeKey === insightsRangeKey) {
      return insightsListState;
    }
    return {
      ...insightsListState,
      rangeKey: insightsRangeKey,
      page: 1,
      selectedDay: null,
      selectedProject: null,
      selectedPick: null,
    };
  }, [insightsListState, insightsRangeKey]);

  const visibleSessionError =
    sessionError && (!activeTargetConv || !sessionError.convId || sessionError.convId === activeTargetConv)
      ? sessionError
      : null;
  const switchingSession = Boolean(activeTargetConv && snap && snap.conversationId !== activeTargetConv);
  const switchFailed = Boolean(switchingSession && visibleSessionError);
  const displaySnap = switchingSession ? null : snap;
  const s = displaySnap?.summary;
  const effectiveWindow = s?.contextWindow || 1_000_000;

  const displayTitle =
    displaySnap?.title ||
    (displaySnap?.conversationId
      ? `会话 ${displaySnap.conversationId.slice(0, 8)}`
      : activeTargetConv
        ? `会话 ${activeTargetConv.slice(0, 8)}`
        : 'Agy Context');

  const defaultConvLabel = !manualConv
    ? displayTitle
    : hostConv
      ? snap?.conversationId === hostConv && snap?.title
        ? `回到当前会话: ${snap.title}`
        : `回到当前会话 (${hostConv.slice(0, 8)})`
      : '自动跟随当前会话';

  const quotaBadge = useMemo(
    () => buildQuotaBadgeSummary(usage, s?.model || s?.shortModel, selectedQuotaIds, quotaNow),
    [usage, s?.model, s?.shortModel, selectedQuotaIds, quotaNow],
  );
  const showMetaBar = Boolean(
    s?.model ||
      (s?.isMultiModel && displaySnap && displaySnap.models.length > 1) ||
      (displaySnap?.found && displaySnap.counts.compactions > 0) ||
      quotaBadge,
  );

  const groupedRecent = useMemo(() => {
    const curProjId = s?.projectId || '';
    const curProjName = s?.project || '';
    const list = recent.filter((c) => !hostConv || c.id !== hostConv);
    const hasManualInList = Boolean(manualConv && list.some((c) => c.id === manualConv));
    if (!curProjId && !curProjName) {
      return {
        sameProject: [] as RecentConversationItem[],
        otherProjects: list,
        projectLabel: '',
        hasManualInList,
      };
    }
    const sameProject: RecentConversationItem[] = [];
    const otherProjects: RecentConversationItem[] = [];
    const normPath = (p: string) => p.replace(/\/+$/, '');
    // Preserve worktree-to-parent grouping during frontend hot-reload before a resident main.mjs restarts
    const canonPath = (p: string, projName: string) => {
      const clean = normPath(p);
      if (!projName) return clean;
      const m = /^(.+)\/\.?worktrees\/[^/]+(?:\/.*)?$/.exec(clean);
      return m && m[1].split('/').pop() === projName ? m[1] : clean;
    };
    const curIsPath = curProjId.startsWith('/');
    const curCanonPath = curIsPath ? canonPath(curProjId, curProjName) : '';
    for (const item of list) {
      let isSame = false;
      const itemProjId = item.projectId || '';
      const itemIsPath = itemProjId.startsWith('/');
      if (curProjId && itemProjId && curIsPath === itemIsPath) {
        isSame = curIsPath ? canonPath(itemProjId, item.project || '') === curCanonPath : itemProjId === curProjId;
      } else if (curProjName && item.project) {
        isSame = item.project === curProjName;
      }
      if (isSame) sameProject.push(item);
      else otherProjects.push(item);
    }
    return {
      sameProject,
      otherProjects,
      projectLabel: curProjName,
      hasManualInList,
    };
  }, [recent, hostConv, manualConv, s?.projectId, s?.project]);

  const visibleFleet =
    fleet && activeTargetConv && fleet.currentId === activeTargetConv ? fleet : null;
  const visibleFleetError =
    fleetError && activeTargetConv && fleetError.convId === activeTargetConv ? fleetError.message : null;
  const effectiveFleetLoading =
    fleetLoading ||
    (Boolean(activeTargetConv) && fleetResolvedConv !== activeTargetConv && !visibleFleet && !visibleFleetError);

  const fleetCount =
    visibleFleet && visibleFleet.stats.agents > 1
      ? visibleFleet.stats.agents
      : s?.subagentCount
        ? s.subagentCount + 1
        : 0;

  if (initialLoading) {
    return (
      <div className="ci-loading" aria-live="polite">
        <div className="ci-skel-stack">
          <div className="ci-skel ci-skel-line" style={{ width: '52%', height: 14 }} />
          <div className="ci-skel ci-skel-line" style={{ width: '34%' }} />
        </div>
        <div className="ci-skel-tabs">
          <span className="ci-skel ci-skel-tab" />
          <span className="ci-skel ci-skel-tab" />
          <span className="ci-skel ci-skel-tab" />
          <span className="ci-skel ci-skel-tab" />
        </div>
        <div className="ci-skel-stack">
          <div className="ci-skel ci-skel-box" />
          <div className="ci-skel ci-skel-box" style={{ height: 120 }} />
        </div>
        <p className="ci-loading-caption">正在读取当前会话上下文…</p>
      </div>
    );
  }

  return (
    <div ref={shellRef} className="ci-shell">
      <AppHeader
        headerRef={headerRef}
        tab={tab}
        manualConv={manualConv}
        hostConv={hostConv}
        snap={snap}
        displaySnap={displaySnap}
        displayTitle={displayTitle}
        defaultConvLabel={defaultConvLabel}
        groupedRecent={groupedRecent}
        showMetaBar={showMetaBar}
        quotaBadge={quotaBadge}
        returnOrigin={returnOrigin}
        visibleSessionError={visibleSessionError}
        fleetCount={fleetCount}
        onSelectConversation={handleSelectConversation}
        onRefresh={handleManualRefresh}
        onSwitchTab={switchTab}
        onScrollTop={scrollPageToTop}
        onJumpCompactions={handleJumpCompactions}
        onInspectParent={(parentId) => handleInspectSession(parentId)}
        onReturnToOrigin={handleReturnToOrigin}
        onReturnToHost={() => handleReturnToHost('overview')}
        onDismissReturnOrigin={() => setReturnOrigin(null)}
      />

      {/* Main Content */}
      <main className="ci-main">
        {visibleSessionError && tab !== 'fleet' && tab !== 'insights' && displaySnap && displaySnap.found ? (
          <div className="ci-alert danger" role="alert" style={{ marginBottom: 10 }}>
            <span className="ci-alert-text">
              {visibleSessionError.status === 404
                ? '检测到旧版 Sidecar 后端进程仍在运行 (HTTP 404)，请重载插件或重启 Antigravity。'
                : `后端连接异常（当前展示缓存快照）：${visibleSessionError.message}`}
            </span>
            <div className="ci-alert-actions">
              <button type="button" className="ci-ghost-btn" onClick={() => void pollSession(true)}>
                重试
              </button>
            </div>
          </div>
        ) : null}

        {tab === 'fleet' ? (
          <FleetView
            fleet={visibleFleet}
            loading={effectiveFleetLoading}
            error={visibleFleetError}
            onRetry={() => void loadFleetNow(true, false)}
            locale="zh"
            onInspectSession={(id) => handleInspectSession(id, 'fleet')}
            onToast={showToast}
          />
        ) : tab === 'insights' ? (
          <InsightsView
            data={insights}
            loading={insightsLoading}
            error={insightsError}
            usage={usage}
            usageLoading={usageLoading}
            usageSyncing={usageSyncing}
            quotaNow={quotaNow}
            selectedQuotaIds={selectedQuotaIds}
            onChangeSelectedQuotaIds={handleChangeSelectedQuotaIds}
            cacheGuard={cacheGuard}
            onUpdateCacheGuard={handleUpdateCacheGuard}
            autoExpandCacheGuard={scrollCacheGuardNonce > 0}
            preset={insightsPreset}
            onPresetChange={setInsightsPreset}
            listState={effectiveInsightsListState}
            onListStateChange={setInsightsListState}
            onRefresh={() => {
              void loadInsightsNow(true);
              void loadUsageNow(true);
            }}
            locale="zh"
            onInspectSession={(id) => handleInspectSession(id, 'insights')}
            onToast={showToast}
          />
        ) : displaySnap && displaySnap.found ? (
          tab === 'overview' ? (
            <OverviewTab
              snap={displaySnap}
              windowCap={effectiveWindow}
              cacheGuard={cacheGuard}
              nowMs={quotaNow}
              onJumpStep={handleJumpStep}
              onJumpSpike={handleJumpSpike}
              onJumpCategory={handleJumpCategory}
              onJumpRule={handleJumpRule}
              onFilterTool={handleFilterTool}
              onOpenFleet={() => switchTab('fleet')}
              onOpenCacheGuard={handleOpenCacheGuard}
              onToast={showToast}
            />
          ) : tab === 'timeline' ? (
            <TimelineTab
              snap={displaySnap}
              jump={timelineJump}
              onConsumeJump={handleConsumeTimelineJump}
              onJumpStep={handleJumpStep}
              onJumpSpike={handleJumpSpike}
            />
          ) : tab === 'hotspots' ? (
            <HotspotsTab
              snap={displaySnap}
              onJumpStep={handleJumpStep}
              onFilterTool={handleFilterTool}
            />
          ) : (
            <InspectorTab
              snap={displaySnap}
              jump={inspectorJump}
              refreshNonce={inspectorRefreshNonce}
              onConsumeJump={handleConsumeInspectorJump}
              onToast={showToast}
            />
          )
        ) : (
          <div className="ci-empty-inline">
            {visibleSessionError?.status === 404 ? (
              <>
                <div style={{ fontWeight: 600, color: 'var(--ci-warning)', marginBottom: 6 }}>
                  检测到旧版 Sidecar 后端进程仍在运行 (HTTP 404)
                </div>
                <div>请在 Customizations 页面关闭再重新启用 Agy Context 插件（或重启 Antigravity）。</div>
              </>
            ) : visibleSessionError ? (
              <>
                <div style={{ fontWeight: 600, color: 'var(--ci-error)', marginBottom: 6 }}>
                  {switchFailed ? '切换会话失败' : '无法连接 Agy Context 后端'}
                </div>
                <div className="mono" style={{ fontSize: 11 }}>
                  {visibleSessionError.message}
                </div>
              </>
            ) : switchingSession ? (
              '正在切换会话…'
            ) : displaySnap?.conversationId ? (
              <>
                未找到会话 <code>{displaySnap.conversationId.slice(0, 8)}</code> 的本地上下文日志（新会话发送首条消息后会自动出现）。
              </>
            ) : (
              '暂未检测到活跃会话，请在桌面端打开一个对话或从上方下拉框选择历史会话。'
            )}
          </div>
        )}
      </main>

      {toast ? (
        <div className="ci-toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
      <TooltipHost />
    </div>
  );
}
