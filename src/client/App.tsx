import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CacheGuardSettings,
  FleetSnapshot,
  InsightsPreset,
  InsightsSnapshot,
  RecentConversationItem,
  SessionSnapshot,
  UsageSnapshot,
} from '../shared/types.ts';
import { DEFAULT_CACHE_GUARD_SETTINGS, sanitizeCacheGuardSettings } from '../shared/cacheSurvival.ts';
import type { InspectorExactFilter } from '../shared/assemble.ts';
import { fmtCompact, fmtNum } from '../shared/format.ts';
import {
  ApiError,
  currentHostConversationId,
  fetchCacheGuardSettings,
  fetchFleet,
  fetchInsights,
  fetchRecent,
  fetchSession,
  fetchUiPrefs,
  fetchUsage,
  saveCacheGuardSettings,
  saveUiPrefs,
} from './api.ts';
import { initHostThemeSync } from './settings.ts';
import { consumeReloadState, reloadIfAssetsChanged } from './hotReload.ts';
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
import { ConversationPicker } from './components/ConversationPicker.tsx';
import {
  buildQuotaBadgeSummary,
  loadSelectedQuotaIds,
  saveSelectedQuotaIds,
} from './components/UsageQuotaCard.tsx';

type ActiveTab = 'overview' | 'timeline' | 'hotspots' | 'inspector' | 'fleet' | 'insights';

const RUNNING_POLL_MS = 3000;
const IDLE_POLL_MS = 15000;
const FLEET_RUNNING_POLL_MS = 4000;
const FLEET_IDLE_POLL_MS = 15000;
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

  const [fleet, setFleet] = useState<FleetSnapshot | null>(null);
  const [fleetLoading, setFleetLoading] = useState(false);
  const [fleetResolvedConv, setFleetResolvedConv] = useState('');
  const [fleetError, setFleetError] = useState<{ convId: string; message: string } | null>(null);

  const [insights, setInsights] = useState<InsightsSnapshot | null>(null);
  const [insightsPreset, setInsightsPreset] = useState<InsightsPreset>(() => initialHotState.preset || '7d');
  const [insightsListState, setInsightsListState] = useState<InsightsListState>(DEFAULT_INSIGHTS_LIST_STATE);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [insightsError, setInsightsError] = useState<string | null>(null);

  const [usage, setUsage] = useState<UsageSnapshot | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageSyncing, setUsageSyncing] = useState(false);
  const [quotaNow, setQuotaNow] = useState(() => Date.now());
  const [selectedQuotaIds, setSelectedQuotaIds] = useState<string[]>(() => loadSelectedQuotaIds());
  const quotaPrefDirtyRef = useRef(false);
  const quotaPrefPendingRef = useRef<string[] | null>(null);
  const quotaPrefSavingRef = useRef(false);

  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number>(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2200);
  }, []);

  const [cacheGuard, setCacheGuard] = useState<CacheGuardSettings>(() => ({ ...DEFAULT_CACHE_GUARD_SETTINGS }));
  const cacheGuardRef = useRef<CacheGuardSettings>({ ...DEFAULT_CACHE_GUARD_SETTINGS });
  const cacheGuardConfirmedRef = useRef<CacheGuardSettings>({ ...DEFAULT_CACHE_GUARD_SETTINGS });
  const cacheGuardPendingPatchRef = useRef<Partial<CacheGuardSettings> | null>(null);
  const cacheGuardSavingRef = useRef(false);
  const cacheGuardSaveSeqRef = useRef(0);
  const cacheGuardFetchSeqRef = useRef(0);
  const [scrollCacheGuardNonce, setScrollCacheGuardNonce] = useState(0);

  const loadCacheGuardNow = useCallback(async () => {
    if (cacheGuardSavingRef.current || cacheGuardPendingPatchRef.current) return;
    const seq = ++cacheGuardFetchSeqRef.current;
    const saveSeqAtStart = cacheGuardSaveSeqRef.current;
    try {
      const cfg = await fetchCacheGuardSettings();
      if (
        !mountedRef.current ||
        seq !== cacheGuardFetchSeqRef.current ||
        saveSeqAtStart !== cacheGuardSaveSeqRef.current ||
        cacheGuardSavingRef.current ||
        cacheGuardPendingPatchRef.current
      ) {
        return;
      }
      const clean = sanitizeCacheGuardSettings(cfg);
      cacheGuardConfirmedRef.current = clean;
      cacheGuardRef.current = clean;
      setCacheGuard(clean);
    } catch {
      // ignore background cache guard hydration errors
    }
  }, []);

  const flushCacheGuardSave = useCallback(() => {
    if (cacheGuardSavingRef.current) return;
    const patch = cacheGuardPendingPatchRef.current;
    if (!patch) return;
    cacheGuardPendingPatchRef.current = null;
    cacheGuardSavingRef.current = true;
    const seq = ++cacheGuardSaveSeqRef.current;
    void saveCacheGuardSettings(patch)
      .then((saved) => {
        if (!mountedRef.current) return;
        const clean = sanitizeCacheGuardSettings(saved);
        cacheGuardConfirmedRef.current = clean;
        if (seq === cacheGuardSaveSeqRef.current && !cacheGuardPendingPatchRef.current) {
          cacheGuardRef.current = clean;
          setCacheGuard(clean);
        }
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        if (seq === cacheGuardSaveSeqRef.current && !cacheGuardPendingPatchRef.current) {
          cacheGuardRef.current = cacheGuardConfirmedRef.current;
          setCacheGuard(cacheGuardConfirmedRef.current);
        }
        if (err instanceof ApiError && err.status === 404) {
          showToast('保存失败：后台服务版本较旧，请重载窗口后再试');
        } else {
          showToast('缓存提醒设置保存失败，已恢复原值');
        }
      })
      .finally(() => {
        cacheGuardSavingRef.current = false;
        if (cacheGuardPendingPatchRef.current && mountedRef.current) {
          flushCacheGuardSave();
        }
      });
  }, [showToast]);

  const handleUpdateCacheGuard = useCallback(
    (patch: Partial<CacheGuardSettings>) => {
      const next = sanitizeCacheGuardSettings(patch, cacheGuardRef.current);
      cacheGuardRef.current = next;
      setCacheGuard(next);
      const cleanPatch: Partial<CacheGuardSettings> = {};
      if (patch.enabled !== undefined) cleanPatch.enabled = next.enabled;
      if (patch.coldIdleMinutes !== undefined) cleanPatch.coldIdleMinutes = next.coldIdleMinutes;
      if (patch.softReminders !== undefined) cleanPatch.softReminders = next.softReminders;
      if (Object.keys(cleanPatch).length === 0) return;
      cacheGuardPendingPatchRef.current = { ...(cacheGuardPendingPatchRef.current || {}), ...cleanPatch };
      flushCacheGuardSave();
    },
    [flushCacheGuardSave],
  );

  const flushQuotaPrefSave = useCallback(() => {
    if (quotaPrefSavingRef.current) return;
    const next = quotaPrefPendingRef.current;
    if (!next) return;
    quotaPrefPendingRef.current = null;
    quotaPrefSavingRef.current = true;
    void saveUiPrefs({ selectedQuotaBucketIds: next })
      .catch(() => {
        // keep optimistic local state if sidecar prefs write transiently fails
      })
      .finally(() => {
        quotaPrefSavingRef.current = false;
        if (quotaPrefPendingRef.current) {
          flushQuotaPrefSave();
        }
      });
  }, []);

  const handleChangeSelectedQuotaIds = useCallback(
    (next: string[]) => {
      quotaPrefDirtyRef.current = true;
      setSelectedQuotaIds(next);
      saveSelectedQuotaIds(next);
      quotaPrefPendingRef.current = next;
      flushQuotaPrefSave();
    },
    [flushQuotaPrefSave],
  );

  useEffect(() => {
    let alive = true;
    void fetchUiPrefs()
      .then((prefs) => {
        if (!alive || quotaPrefDirtyRef.current) return;
        if (prefs.persisted) {
          setSelectedQuotaIds(prefs.selectedQuotaBucketIds);
          saveSelectedQuotaIds(prefs.selectedQuotaBucketIds);
        } else {
          const localIds = loadSelectedQuotaIds();
          if (localIds.length > 0) {
            quotaPrefPendingRef.current = localIds;
            flushQuotaPrefSave();
          }
        }
      })
      .catch(() => {
        // ignore prefs hydration errors
      });
    void loadCacheGuardNow();
    return () => {
      alive = false;
    };
  }, [flushQuotaPrefSave, loadCacheGuardNow]);

  useEffect(() => {
    if (tab === 'insights') {
      void loadCacheGuardNow();
    }
  }, [tab, loadCacheGuardNow]);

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
  const fleetRef = useRef<FleetSnapshot | null>(null);
  const fleetEtagRef = useRef('');
  const fleetConvRef = useRef('');
  const fleetRunningRef = useRef(false);
  const fleetFailCountRef = useRef(0);
  const fleetSeqRef = useRef(0);
  const fleetInFlightRef = useRef(false);
  const insightsRef = useRef<InsightsSnapshot | null>(null);
  const insightsSeqRef = useRef(0);
  const insightsInFlightRef = useRef(false);
  const usageRef = useRef<UsageSnapshot | null>(null);
  const usageSeqRef = useRef(0);
  const usageInFlightRef = useRef(false);
  const usageStaleTimerRef = useRef<number>(0);
  const usageStaleAttemptsRef = useRef(0);
  const usageLastAutoRefreshRef = useRef(0);
  const warmedInsightsRef = useRef(false);
  const warmedFleetConvRef = useRef('');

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

  // Fleet fetching with ETag + adaptive cadence
  const loadFleetNow = useCallback(
    async (force = false, silent = false) => {
      const conv = targetConv() || snapConvRef.current;
      if (!conv) {
        fleetConvRef.current = '';
        fleetEtagRef.current = '';
        setFleetResolvedConv('');
        setFleetError(null);
        return;
      }
      const seq = ++fleetSeqRef.current;
      fleetInFlightRef.current = true;
      if (conv !== fleetConvRef.current || force) {
        fleetConvRef.current = conv;
        fleetEtagRef.current = '';
        setFleetError(null);
      }
      if (!silent) setFleetLoading(true);
      try {
        const data = await fetchFleet(conv, fleetEtagRef.current || undefined, force);
        if (seq !== fleetSeqRef.current || conv !== fleetConvRef.current) return;
        fleetFailCountRef.current = 0;
        setFleetResolvedConv(conv);
        setFleetError(null);
        fleetRunningRef.current = (data.stats?.running || 0) > 0;
        if (!data.unchanged) {
          fleetEtagRef.current = data.etag || '';
          fleetRef.current = data;
          setFleet(data);
        }
      } catch (err) {
        if (seq !== fleetSeqRef.current) return;
        fleetRunningRef.current = false;
        fleetEtagRef.current = '';
        fleetFailCountRef.current = Math.min(fleetFailCountRef.current + 1, 5);
        setFleetError({
          convId: conv,
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (seq === fleetSeqRef.current) {
          fleetInFlightRef.current = false;
          setFleetLoading(false);
        }
      }
    },
    [targetConv],
  );
  const loadFleetNowRef = useRef(loadFleetNow);
  loadFleetNowRef.current = loadFleetNow;

  const hostConv = currentHostConversationId();
  const activeTargetConv = manualConv || hostConv || snap?.conversationId || '';

  useEffect(() => {
    if (tab !== 'fleet') return;
    let timer = 0;
    let alive = true;
    let gen = 0;
    let lastWake = 0;
    const loop = async () => {
      const myGen = ++gen;
      window.clearTimeout(timer);
      const expectedConv = targetConv() || snapConvRef.current;
      await loadFleetNow(false, Boolean(fleetRef.current && fleetRef.current.currentId === expectedConv));
      if (!alive || myGen !== gen) return;
      const fails = fleetFailCountRef.current;
      const delay = document.hidden
        ? HIDDEN_POLL_MS
        : fails > 0
          ? Math.min(60_000, FLEET_IDLE_POLL_MS * 2 ** Math.min(fails - 1, 2))
          : fleetRunningRef.current
            ? FLEET_RUNNING_POLL_MS
            : FLEET_IDLE_POLL_MS;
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
  }, [tab, loadFleetNow, targetConv, activeTargetConv]);

  // Insights fetching with out-of-order response guard
  const loadInsightsNow = useCallback(
    async (refresh = false, silent = false) => {
      const seq = ++insightsSeqRef.current;
      insightsInFlightRef.current = true;
      if (!silent) setInsightsLoading(true);
      try {
        const data = await fetchInsights({
          preset: insightsPreset,
          conversationId: targetConv() || snapConvRef.current,
          refresh,
        });
        if (seq !== insightsSeqRef.current) return;
        setInsightsError(null);
        insightsRef.current = data;
        setInsights(data);
      } catch (err) {
        if (seq !== insightsSeqRef.current) return;
        setInsightsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === insightsSeqRef.current) {
          insightsInFlightRef.current = false;
          setInsightsLoading(false);
        }
      }
    },
    [insightsPreset, targetConv],
  );
  const loadInsightsNowRef = useRef(loadInsightsNow);
  loadInsightsNowRef.current = loadInsightsNow;

  useEffect(() => {
    if (tab !== 'insights') return;
    void loadInsightsNow(false, false);
  }, [tab, loadInsightsNow]);

  const insightsBackfillRunning = Boolean(insights?.backfill?.running);

  // Recurring poll while background Insights backfill is still indexing (resilient to hidden tab or overlapping refresh)
  useEffect(() => {
    if (tab !== 'insights' || !insightsBackfillRunning || insightsError) return;
    let alive = true;
    let timer = 0;
    const tick = async () => {
      if (!alive) return;
      if (!document.hidden && !insightsInFlightRef.current) {
        await loadInsightsNow(false, true);
      }
      if (!alive) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(tick, 2500);
    };
    timer = window.setTimeout(tick, 2500);
    const wake = () => {
      if (!alive || document.hidden || insightsInFlightRef.current) return;
      window.clearTimeout(timer);
      void tick();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
    };
  }, [tab, insightsBackfillRunning, insightsError, loadInsightsNow]);

  // Async account quota fetch (backed by server-side agy usage --json cache & SWR)
  const loadUsageNow = useCallback(async (force = false, isStaleFollowup = false, silent = false) => {
    if (!force && usageInFlightRef.current) return;
    const seq = ++usageSeqRef.current;
    usageInFlightRef.current = true;
    usageLastAutoRefreshRef.current = Date.now();
    window.clearTimeout(usageStaleTimerRef.current);
    if (!isStaleFollowup) usageStaleAttemptsRef.current = 0;
    if (!isStaleFollowup && !silent) setUsageLoading(true);
    try {
      const data = await fetchUsage(force);
      if (seq !== usageSeqRef.current) return;
      usageRef.current = data;
      setUsage(data);
      const hasIssue = Boolean(data.error || data.reason);
      if (data.available && data.stale && !hasIssue && !force && usageStaleAttemptsRef.current < 3) {
        usageStaleAttemptsRef.current += 1;
        setUsageSyncing(true);
        usageStaleTimerRef.current = window.setTimeout(() => {
          void loadUsageNow(false, true, true);
        }, 5500);
      } else {
        usageStaleAttemptsRef.current = 0;
        setUsageSyncing(false);
      }
    } catch {
      if (seq === usageSeqRef.current) {
        usageStaleAttemptsRef.current = 0;
        setUsageSyncing(false);
      }
      // quota is optional; never disrupt main context views
    } finally {
      if (seq === usageSeqRef.current) {
        usageInFlightRef.current = false;
        setUsageLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => {
      if (!usageRef.current) void loadUsageNow(false);
    }, 900);
    return () => {
      window.clearTimeout(t);
      window.clearTimeout(usageStaleTimerRef.current);
    };
  }, [loadUsageNow]);

  useEffect(() => {
    setQuotaNow(Date.now());
    const syncNow = () => {
      if (document.hidden) return;
      const now = Date.now();
      setQuotaNow(now);
      const cur = usageRef.current;
      const staleByAge = !cur || now - cur.fetchedAt >= 5 * 60_000;
      if (
        staleByAge &&
        now - usageLastAutoRefreshRef.current >= 5 * 60_000 &&
        !usageInFlightRef.current
      ) {
        void loadUsageNow(false, false, true);
      }
    };
    const timer = window.setInterval(syncNow, 60_000);
    document.addEventListener('visibilitychange', syncNow);
    window.addEventListener('focus', syncNow);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', syncNow);
      window.removeEventListener('focus', syncNow);
    };
  }, [loadUsageNow]);

  useEffect(() => {
    if (tab !== 'insights') return;
    const cur = usageRef.current;
    if (!cur || Date.now() - cur.fetchedAt > 5 * 60_000) {
      void loadUsageNow(false);
    }
  }, [tab, loadUsageNow]);

  // Silent idle prefetch for Insights after first paint
  useEffect(() => {
    if (!snap?.found || warmedInsightsRef.current) return;
    const t = window.setTimeout(() => {
      warmedInsightsRef.current = true;
      if (tabRef.current !== 'insights' && !insightsRef.current && !insightsInFlightRef.current) {
        void loadInsightsNow(false, true);
      }
    }, 1100);
    return () => window.clearTimeout(t);
  }, [snap?.found, loadInsightsNow]);

  // Silent Fleet prefetch per conversation whenever subagents/swarm are present
  useEffect(() => {
    const convId = snap?.conversationId || '';
    if (!snap?.found || !snap.summary?.hasFleet || !convId || warmedFleetConvRef.current === convId) return;
    const t = window.setTimeout(() => {
      warmedFleetConvRef.current = convId;
      if (tabRef.current !== 'fleet' && !fleetInFlightRef.current) {
        void loadFleetNow(false, true);
      }
    }, 550);
    return () => window.clearTimeout(t);
  }, [snap?.found, snap?.summary?.hasFleet, snap?.conversationId, loadFleetNow]);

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
      {/* Sticky Header with Unified Tab Bar */}
      <header ref={headerRef} className="ci-header">
        <div className="ci-header-row">
          <ConversationPicker
            value={manualConv}
            displayTitle={displayTitle}
            defaultConvLabel={defaultConvLabel}
            manualFallbackLabel={
              manualConv && !groupedRecent.hasManualInList
                ? snap?.conversationId === manualConv && snap?.title
                  ? snap.title
                  : manualConv.slice(0, 8)
                : null
            }
            sameProject={groupedRecent.sameProject}
            otherProjects={groupedRecent.otherProjects}
            projectLabel={groupedRecent.projectLabel}
            onSelect={(next) => {
              setManualConv(next);
              setReturnOrigin(null);
              setInspectorJump(null);
              setTimelineJump(null);
              etagRef.current = '';
              if (tab === 'insights') {
                setTab('overview');
                requestAnimationFrame(scrollPageToTop);
              }
            }}
          />

          <button
            type="button"
            className="ci-icon-btn"
            title="立即刷新"
            aria-label="立即刷新"
            onClick={() => {
              const reqSeq = ++refreshSeqRef.current;
              const reqConv = targetConv();
              void reloadIfAssetsChanged({ tab, preset: insightsPreset, manualConv }).then((reloading) => {
                if (reloading || reqSeq !== refreshSeqRef.current) return;
                setQuotaNow(Date.now());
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
            }}
          >
            <svg className="ci-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72M13.5 2.5v2.75h-2.75" />
            </svg>
          </button>
        </div>

        {showMetaBar ? (
          <div className="ci-meta-bar">
            {s?.model ? (
              <span className="ci-badge mono" title={s.model}>
                {s.shortModel || s.model}
              </span>
            ) : null}

            {s?.isMultiModel && displaySnap && displaySnap.models.length > 1 ? (
              <span
                className="ci-badge ci-badge-blue"
                title={displaySnap.models.map((m) => m.shortName).join(' + ')}
              >
                多模型 ({displaySnap.models.length})
              </span>
            ) : null}

            {displaySnap?.found && displaySnap.counts.compactions > 0 ? (
              tab === 'insights' ? (
                <span
                  className="ci-badge ci-badge-violet"
                  title={`当前会话共发生 ${displaySnap.counts.compactions} 次压缩`}
                >
                  {displaySnap.counts.compactions} 次压缩
                </span>
              ) : (
                <button
                  type="button"
                  className="ci-badge ci-badge-violet ci-badge-btn"
                  title="点击跳转到时间线「会话关键事件」查看压缩记录"
                  onClick={handleJumpCompactions}
                >
                  {displaySnap.counts.compactions} 次压缩
                </button>
              )
            ) : null}

            {quotaBadge ? (
              <button
                type="button"
                className={`ci-badge ci-badge-quota tone-${quotaBadge.tone} ci-badge-btn`}
                title={quotaBadge.title}
                onClick={() => (tab === 'insights' ? scrollPageToTop() : switchTab('insights'))}
              >
                <span className="ci-badge-text">{quotaBadge.text}</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Return Banner when inspecting a subagent or non-host conversation, or returning to a prior history-tab origin */}
        {manualConv || (returnOrigin && returnOrigin.tab !== tab) ? (
          (() => {
            const matchedSnap = !manualConv
              ? displaySnap
              : displaySnap?.conversationId === manualConv
                ? displaySnap
                : null;
            const ms = matchedSnap?.summary;
            const showParentBtn = Boolean(manualConv && ms?.parentConversationId && ms.parentConversationId !== hostConv);
            const showInsightsBtn = returnOrigin?.tab === 'insights' && tab !== 'insights';
            const showFleetBtn = returnOrigin?.tab === 'fleet' && tab !== 'fleet';
            const showHostBtn = Boolean(manualConv && hostConv);
            const hasActions = showParentBtn || showInsightsBtn || showFleetBtn || showHostBtn;
            if (matchedSnap && !hasActions) return null;
            return (
              <div className="ci-return-bar" role="status">
                <span className="ci-return-text">
                  {!matchedSnap ? (
                    visibleSessionError ? (
                      <>切换会话失败：{visibleSessionError.message}</>
                    ) : (
                      <>正在切换会话…</>
                    )
                  ) : !manualConv ? (
                    <>已切回当前会话</>
                  ) : ms?.parentConversationId ? (
                    <>
                      正在查看子代理
                      {ms.parentTitle ? (
                        <>
                          {' · 所属主会话 '}
                          <strong>{ms.parentTitle}</strong>
                        </>
                      ) : null}
                    </>
                  ) : (
                    <>正在查看其他会话{showHostBtn ? ' · 可随时一键回到当前对话' : ''}</>
                  )}
                </span>
                {hasActions ? (
                  <div className="ci-return-actions">
                    {showParentBtn ? (
                      <button
                        type="button"
                        className="ci-return-btn"
                        onClick={() => handleInspectSession(ms!.parentConversationId!)}
                      >
                        ← 返回上级会话
                      </button>
                    ) : null}
                    {showInsightsBtn ? (
                      <button
                        type="button"
                        className="ci-return-btn secondary"
                        onClick={handleReturnToOrigin}
                      >
                        回到洞察
                      </button>
                    ) : null}
                    {showFleetBtn ? (
                      <button
                        type="button"
                        className="ci-return-btn secondary"
                        onClick={handleReturnToOrigin}
                      >
                        回到多代理
                      </button>
                    ) : null}
                    {showHostBtn ? (
                      <button
                        type="button"
                        className="ci-return-btn"
                        onClick={() => handleReturnToHost('overview')}
                      >
                        ← {ms?.parentConversationId && ms.parentConversationId === hostConv ? '返回主会话' : '返回当前会话'}
                      </button>
                    ) : !manualConv && returnOrigin ? (
                      <button
                        type="button"
                        className="ci-return-btn secondary"
                        onClick={() => setReturnOrigin(null)}
                      >
                        关闭
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })()
        ) : null}

        {/* Unified Underline Tab Bar */}
        <nav className="ci-tabs" role="tablist" aria-label="上下文视图">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'overview'}
            className={`ci-tab ${tab === 'overview' ? 'active' : ''}`}
            onClick={() => switchTab('overview')}
          >
            总览
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'timeline'}
            className={`ci-tab ${tab === 'timeline' ? 'active' : ''}`}
            onClick={() => switchTab('timeline')}
          >
            时间线
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'hotspots'}
            className={`ci-tab ${tab === 'hotspots' ? 'active' : ''}`}
            onClick={() => switchTab('hotspots')}
          >
            热点
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'inspector'}
            className={`ci-tab ${tab === 'inspector' ? 'active' : ''}`}
            onClick={() => switchTab('inspector')}
          >
            检视
          </button>

          <span className="ci-tab-sep" aria-hidden="true" />

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'fleet'}
            className={`ci-tab ${tab === 'fleet' ? 'active' : ''}`}
            onClick={() => switchTab('fleet')}
          >
            多代理
            {fleetCount > 0 ? (
              <span className="ci-tab-count" title={`${fmtNum(fleetCount)} 个代理`}>
                {fmtCompact(fleetCount)}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'insights'}
            className={`ci-tab ${tab === 'insights' ? 'active' : ''}`}
            onClick={() => switchTab('insights')}
          >
            洞察
          </button>
        </nav>
      </header>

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
