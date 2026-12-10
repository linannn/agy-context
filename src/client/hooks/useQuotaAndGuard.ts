import { useCallback, useEffect, useRef, useState } from 'react';
import type { CacheGuardSettings, UsageSnapshot } from '../../shared/types.ts';
import { DEFAULT_CACHE_GUARD_SETTINGS, sanitizeCacheGuardSettings } from '../../shared/cacheSurvival.ts';
import {
  ApiError,
  fetchCacheGuardSettings,
  fetchUiPrefs,
  fetchUsage,
  saveCacheGuardSettings,
  saveUiPrefs,
} from '../api.ts';
import { loadSelectedQuotaIds, saveSelectedQuotaIds } from '../components/UsageQuotaCard.tsx';
import type { ActiveTab } from '../components/AppHeader.tsx';

export function useQuotaAndGuard(params: {
  tab: ActiveTab;
  showToast: (msg: string) => void;
}) {
  const { tab, showToast } = params;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [usage, setUsage] = useState<UsageSnapshot | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageSyncing, setUsageSyncing] = useState(false);
  const [quotaNow, setQuotaNow] = useState(() => Date.now());
  const [selectedQuotaIds, setSelectedQuotaIds] = useState<string[]>(() => loadSelectedQuotaIds());
  const quotaPrefDirtyRef = useRef(false);
  const quotaPrefPendingRef = useRef<string[] | null>(null);
  const quotaPrefSavingRef = useRef(false);

  const [cacheGuard, setCacheGuard] = useState<CacheGuardSettings>(() => ({ ...DEFAULT_CACHE_GUARD_SETTINGS }));
  const cacheGuardRef = useRef<CacheGuardSettings>({ ...DEFAULT_CACHE_GUARD_SETTINGS });
  const cacheGuardConfirmedRef = useRef<CacheGuardSettings>({ ...DEFAULT_CACHE_GUARD_SETTINGS });
  const cacheGuardPendingPatchRef = useRef<Partial<CacheGuardSettings> | null>(null);
  const cacheGuardSavingRef = useRef(false);
  const cacheGuardSaveSeqRef = useRef(0);
  const cacheGuardFetchSeqRef = useRef(0);

  const usageRef = useRef<UsageSnapshot | null>(null);
  const usageSeqRef = useRef(0);
  const usageInFlightRef = useRef(false);
  const usageStaleTimerRef = useRef<number>(0);
  const usageStaleAttemptsRef = useRef(0);
  const usageLastAutoRefreshRef = useRef(0);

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

  const bumpQuotaNow = useCallback(() => setQuotaNow(Date.now()), []);

  return {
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
  };
}
