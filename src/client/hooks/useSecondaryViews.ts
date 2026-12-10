import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { FleetSnapshot, InsightsPreset, InsightsSnapshot, SessionSnapshot } from '../../shared/types.ts';
import { fetchFleet, fetchInsights } from '../api.ts';
import type { ActiveTab } from '../components/AppHeader.tsx';

const FLEET_RUNNING_POLL_MS = 4000;
const FLEET_IDLE_POLL_MS = 15000;
const HIDDEN_POLL_MS = 30000;

export function useSecondaryViews(params: {
  tab: ActiveTab;
  targetConv: () => string;
  activeTargetConv: string;
  snap: SessionSnapshot | null;
  snapConvRef: MutableRefObject<string>;
  insightsPreset: InsightsPreset;
}) {
  const { tab, targetConv, activeTargetConv, snap, snapConvRef, insightsPreset } = params;

  const [fleet, setFleet] = useState<FleetSnapshot | null>(null);
  const [fleetLoading, setFleetLoading] = useState(false);
  const [fleetResolvedConv, setFleetResolvedConv] = useState('');
  const [fleetError, setFleetError] = useState<{ convId: string; message: string } | null>(null);

  const [insights, setInsights] = useState<InsightsSnapshot | null>(null);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [insightsError, setInsightsError] = useState<string | null>(null);

  const tabRef = useRef<ActiveTab>(tab);
  tabRef.current = tab;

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

  const warmedInsightsRef = useRef(false);
  const warmedFleetConvRef = useRef('');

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
    [targetConv, snapConvRef],
  );
  const loadFleetNowRef = useRef(loadFleetNow);
  loadFleetNowRef.current = loadFleetNow;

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
  }, [tab, loadFleetNow, targetConv, activeTargetConv, snapConvRef]);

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
    [insightsPreset, targetConv, snapConvRef],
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

  return {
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
  };
}
