import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  FleetSnapshot,
  InsightsPreset,
  InsightsSnapshot,
  RecentConversationItem,
  SessionSnapshot,
} from '../shared/types.ts';
import {
  ApiError,
  currentHostConversationId,
  fetchFleet,
  fetchInsights,
  fetchSession,
} from './api.ts';
import { initHostThemeSync } from './settings.ts';
import { OverviewTab, type OverviewBucketKey } from './components/OverviewTab.tsx';
import { TimelineTab } from './components/TimelineTab.tsx';
import { HotspotsTab } from './components/HotspotsTab.tsx';
import { InspectorTab, type InspectorJump } from './components/InspectorTab.tsx';
import { FleetView } from './components/FleetView.tsx';
import { InsightsView } from './components/InsightsView.tsx';

type ActiveTab = 'overview' | 'timeline' | 'hotspots' | 'inspector' | 'fleet' | 'insights';

const ACTIVE_POLL_MS = 2000;
const HIDDEN_POLL_MS = 30000;

export function App() {
  const [tab, setTab] = useState<ActiveTab>('overview');
  const [manualConv, setManualConv] = useState<string>(() => {
    const param = new URLSearchParams(location.search).get('conversationId') || '';
    const host = currentHostConversationId();
    return param && host && param === host ? '' : param;
  });
  const [returnFromTab, setReturnFromTab] = useState<ActiveTab | null>(null);

  const [snap, setSnap] = useState<SessionSnapshot | null>(null);
  const [recent, setRecent] = useState<RecentConversationItem[]>([]);
  const [live, setLive] = useState(true);
  const [initialLoading, setInitialLoading] = useState(true);
  const [sessionError, setSessionError] = useState<{ status?: number; message: string } | null>(null);

  const [inspectorJump, setInspectorJump] = useState<InspectorJump | null>(null);

  const [fleet, setFleet] = useState<FleetSnapshot | null>(null);
  const [fleetLoading, setFleetLoading] = useState(false);

  const [insights, setInsights] = useState<InsightsSnapshot | null>(null);
  const [insightsPreset, setInsightsPreset] = useState<InsightsPreset>('7d');
  const [insightsLoading, setInsightsLoading] = useState(false);

  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number>(0);

  const etagRef = useRef('');
  const activeConvRef = useRef('');
  const pollSeqRef = useRef(0);

  useEffect(() => initHostThemeSync(), []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2200);
  }, []);

  const targetConv = useCallback(() => manualConv || currentHostConversationId(), [manualConv]);

  const pollSession = useCallback(
    async (force = false) => {
      const seq = ++pollSeqRef.current;
      const conv = targetConv();
      if (conv !== activeConvRef.current || force) {
        activeConvRef.current = conv;
        etagRef.current = '';
      }
      try {
        const res = await fetchSession(conv, etagRef.current || undefined, force);
        if (seq !== pollSeqRef.current || conv !== activeConvRef.current) return;
        setLive(true);
        setSessionError(null);
        setInitialLoading(false);
        if (Array.isArray(res.recentConversations)) setRecent(res.recentConversations);
        if (!res.unchanged) {
          etagRef.current = res.etag || '';
          setSnap(res);
        }
      } catch (err) {
        if (seq !== pollSeqRef.current) return;
        setLive(false);
        setInitialLoading(false);
        setSessionError({
          status: err instanceof ApiError ? err.status : undefined,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [targetConv],
  );

  // Continuous live polling
  useEffect(() => {
    let timer = 0;
    let alive = true;
    const loop = async () => {
      await pollSession(false);
      if (!alive) return;
      const delay = document.hidden ? HIDDEN_POLL_MS : ACTIVE_POLL_MS;
      timer = window.setTimeout(loop, delay);
    };
    loop();

    const onVis = () => {
      if (!document.hidden) {
        window.clearTimeout(timer);
        loop();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [pollSession]);

  // Fleet polling when Fleet tab is active
  const loadFleetNow = useCallback(async () => {
    const conv = targetConv();
    if (!conv) return;
    setFleetLoading(true);
    try {
      const data = await fetchFleet(conv);
      setFleet(data);
    } catch {
      // keep previous state
    } finally {
      setFleetLoading(false);
    }
  }, [targetConv]);

  useEffect(() => {
    if (tab !== 'fleet') return;
    loadFleetNow();
    const timer = window.setInterval(loadFleetNow, 4000);
    return () => window.clearInterval(timer);
  }, [tab, loadFleetNow]);

  // Insights fetching when Insights tab is active
  const loadInsightsNow = useCallback(
    async (refresh = false) => {
      setInsightsLoading(true);
      try {
        const data = await fetchInsights({
          preset: insightsPreset,
          conversationId: targetConv(),
          refresh,
        });
        setInsights(data);
      } catch {
        // keep previous state
      } finally {
        setInsightsLoading(false);
      }
    },
    [insightsPreset, targetConv],
  );

  useEffect(() => {
    if (tab !== 'insights') return;
    loadInsightsNow(false);
  }, [tab, loadInsightsNow]);

  const handleJumpStep = useCallback((stepIndex: number) => {
    setTab('inspector');
    setInspectorJump({ seq: stepIndex, nonce: Date.now() });
  }, []);

  const handleJumpCategory = useCallback((cat: OverviewBucketKey) => {
    setTab('inspector');
    setInspectorJump({ filter: cat, search: '', scope: 'active', nonce: Date.now() });
  }, []);

  const handleJumpRule = useCallback((rulePath: string) => {
    setTab('inspector');
    setInspectorJump({ rulePath, nonce: Date.now() });
  }, []);

  const handleFilterTool = useCallback((toolName: string) => {
    setTab('inspector');
    setInspectorJump({ filter: 'all', search: toolName, scope: 'active', nonce: Date.now() });
  }, []);

  const handleInspectSession = useCallback(
    (convId: string, fromTab?: ActiveTab) => {
      const host = currentHostConversationId();
      const isHost = Boolean(host && convId === host);
      setManualConv(isHost ? '' : convId);
      setReturnFromTab(isHost ? null : fromTab || null);
      etagRef.current = '';
      setTab('overview');
    },
    [],
  );

  const handleReturnToHost = useCallback((targetTab?: ActiveTab) => {
    setManualConv('');
    setReturnFromTab(null);
    etagRef.current = '';
    if (targetTab) setTab(targetTab);
  }, []);

  const s = snap?.summary;
  const effectiveWindow = s?.contextWindow || 1_000_000;

  const hotspotCount = useMemo(() => {
    if (!snap?.found) return 0;
    return Math.min(
      30,
      snap.nodes.filter((n) => n.inActiveWindow && (n.type === 'GENERIC' || n.cat === 'tool' || n.cat === 'skill'))
        .length,
    );
  }, [snap]);

  const hostConv = currentHostConversationId();
  const defaultConvLabel = hostConv
    ? snap?.conversationId === hostConv && snap?.title
      ? `当前会话: ${snap.title}`
      : `跟随当前会话 (${hostConv.slice(0, 8)})`
    : '自动跟随当前会话';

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
    for (const item of list) {
      let isSame = false;
      const itemProjId = item.projectId || '';
      const bothUuidIds =
        Boolean(curProjId && itemProjId) && !curProjId.startsWith('/') && !itemProjId.startsWith('/');
      if (bothUuidIds) {
        isSame = itemProjId === curProjId;
      } else if (curProjId && itemProjId && curProjId === itemProjId) {
        isSame = true;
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

  const displayTitle =
    snap?.title || (snap?.conversationId ? `会话 ${snap.conversationId.slice(0, 8)}` : 'Agy Context');

  const fleetCount = s?.subagentCount ? s.subagentCount + 1 : 0;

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
    <div className="ci-shell">
      {/* Sticky Header with Unified Tab Bar */}
      <header className="ci-header">
        <div className="ci-header-row">
          <h1 className="ci-conv-title" title={displayTitle}>
            {displayTitle}
          </h1>

          <span className={`ci-live ${live ? '' : 'stale'}`} role="status" title="每 2 秒自动轮询">
            <span className="ci-live-dot" aria-hidden="true" />
            <span>{live ? 'Live' : 'Offline'}</span>
          </span>

          <button
            type="button"
            className="ci-icon-btn"
            title="立即刷新"
            aria-label="立即刷新"
            onClick={() => {
              if (tab === 'fleet') loadFleetNow();
              else if (tab === 'insights') loadInsightsNow(true);
              else pollSession(true);
            }}
          >
            <svg className="ci-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72M13.5 2.5v2.75h-2.75" />
            </svg>
          </button>
        </div>

        <div className="ci-meta-bar">
          <span className="ci-select-wrap" title="切换要查看的本地会话（按当前项目优先分组）">
            <select
              aria-label="选择会话"
              value={manualConv}
              onChange={(e) => {
                setManualConv(e.target.value);
                setReturnFromTab(null);
                etagRef.current = '';
              }}
            >
              <option value="">{defaultConvLabel}</option>
              {manualConv && !groupedRecent.hasManualInList ? (
                <option value={manualConv}>
                  查看中: {snap?.conversationId === manualConv && snap?.title ? snap.title : manualConv.slice(0, 8)}
                </option>
              ) : null}
              {groupedRecent.sameProject.length > 0 ? (
                <optgroup label={groupedRecent.projectLabel ? `当前项目 · ${groupedRecent.projectLabel}` : '当前项目'}>
                  {groupedRecent.sameProject.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.running ? '● ' : ''}
                      {c.title || c.id.slice(0, 8)}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              {groupedRecent.otherProjects.length > 0 ? (
                groupedRecent.sameProject.length > 0 ? (
                  <optgroup label="其他项目">
                    {groupedRecent.otherProjects.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.running ? '● ' : ''}
                        {c.title || c.id.slice(0, 8)}
                        {c.project ? ` [${c.project}]` : ''}
                      </option>
                    ))}
                  </optgroup>
                ) : (
                  groupedRecent.otherProjects.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.running ? '● ' : ''}
                      {c.title || c.id.slice(0, 8)}
                      {c.project ? ` [${c.project}]` : ''}
                    </option>
                  ))
                )
              ) : null}
            </select>
          </span>

          {s?.model ? (
            <span className="ci-badge mono" title={s.model}>
              {s.shortModel || s.model}
            </span>
          ) : null}

          {s?.isMultiModel && snap && snap.models.length > 1 ? (
            <span
              className="ci-badge ci-badge-blue"
              title={snap.models.map((m) => m.shortName).join(' + ')}
            >
              多模型 ({snap.models.length})
            </span>
          ) : null}

          {snap?.found && snap.counts.compactions > 0 ? (
            <span className="ci-badge ci-badge-violet">{snap.counts.compactions} 次压缩</span>
          ) : null}
        </div>

        {/* Return Banner when inspecting a subagent or non-host conversation */}
        {manualConv ? (
          (() => {
            const matchedSnap = snap?.conversationId === manualConv ? snap : null;
            const ms = matchedSnap?.summary;
            return (
              <div className="ci-return-bar" role="status">
                <span className="ci-return-text">
                  {!matchedSnap ? (
                    <>正在切换会话…</>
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
                    <>正在查看其他会话 · 可随时一键回到当前对话</>
                  )}
                </span>
                <div className="ci-return-actions">
                  {ms?.parentConversationId && ms.parentConversationId !== hostConv ? (
                    <button
                      type="button"
                      className="ci-return-btn"
                      onClick={() => handleInspectSession(ms.parentConversationId!)}
                    >
                      ← 返回上级会话
                    </button>
                  ) : null}
                  {returnFromTab === 'insights' ? (
                    <button
                      type="button"
                      className="ci-return-btn secondary"
                      onClick={() => handleReturnToHost('insights')}
                    >
                      回到洞察
                    </button>
                  ) : null}
                  {returnFromTab === 'fleet' && (!ms?.parentConversationId || ms.parentConversationId === hostConv) ? (
                    <button
                      type="button"
                      className="ci-return-btn secondary"
                      onClick={() => handleReturnToHost('fleet')}
                    >
                      回到多代理
                    </button>
                  ) : null}
                  {hostConv ? (
                    <button
                      type="button"
                      className="ci-return-btn"
                      onClick={() => handleReturnToHost('overview')}
                    >
                      ← {ms?.parentConversationId && ms.parentConversationId === hostConv ? '返回主会话' : '返回当前会话'}
                    </button>
                  ) : null}
                </div>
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
            onClick={() => setTab('overview')}
          >
            总览
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'timeline'}
            className={`ci-tab ${tab === 'timeline' ? 'active' : ''}`}
            onClick={() => setTab('timeline')}
          >
            时间线
            {snap?.found && snap.requests.length > 0 ? (
              <span className="ci-tab-count">{snap.requests.length}</span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'hotspots'}
            className={`ci-tab ${tab === 'hotspots' ? 'active' : ''}`}
            onClick={() => setTab('hotspots')}
          >
            热点
            {hotspotCount > 0 ? <span className="ci-tab-count">{hotspotCount}</span> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'inspector'}
            className={`ci-tab ${tab === 'inspector' ? 'active' : ''}`}
            onClick={() => setTab('inspector')}
          >
            检视
            {snap?.found && snap.counts.totalSteps > 0 ? (
              <span className="ci-tab-count">{snap.counts.totalSteps}</span>
            ) : null}
          </button>

          <span className="ci-tab-sep" aria-hidden="true" />

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'fleet'}
            className={`ci-tab ${tab === 'fleet' ? 'active' : ''}`}
            onClick={() => setTab('fleet')}
          >
            多代理
            {fleetCount > 0 ? <span className="ci-tab-count">{fleetCount}</span> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'insights'}
            className={`ci-tab ${tab === 'insights' ? 'active' : ''}`}
            onClick={() => setTab('insights')}
          >
            洞察
          </button>
        </nav>
      </header>

      {/* Main Content */}
      <main className="ci-main">
        {tab === 'fleet' ? (
          <div className="ci-secondary-wrap">
            <FleetView
              fleet={fleet}
              loading={fleetLoading}
              locale="zh"
              onInspectSession={(id) => handleInspectSession(id, 'fleet')}
              onToast={showToast}
            />
          </div>
        ) : tab === 'insights' ? (
          <div className="ci-secondary-wrap">
            <InsightsView
              data={insights}
              loading={insightsLoading}
              preset={insightsPreset}
              onPresetChange={setInsightsPreset}
              onRefresh={() => loadInsightsNow(true)}
              locale="zh"
              onInspectSession={(id) => handleInspectSession(id, 'insights')}
              onToast={showToast}
            />
          </div>
        ) : snap && snap.found ? (
          tab === 'overview' ? (
            <OverviewTab
              snap={snap}
              windowCap={effectiveWindow}
              onJumpStep={handleJumpStep}
              onJumpCategory={handleJumpCategory}
              onJumpRule={handleJumpRule}
              onOpenFleet={() => setTab('fleet')}
              onToast={showToast}
            />
          ) : tab === 'timeline' ? (
            <TimelineTab snap={snap} onJumpStep={handleJumpStep} />
          ) : tab === 'hotspots' ? (
            <HotspotsTab
              snap={snap}
              onJumpStep={handleJumpStep}
              onFilterTool={handleFilterTool}
            />
          ) : (
            <InspectorTab snap={snap} jump={inspectorJump} onToast={showToast} />
          )
        ) : (
          <div className="ci-empty-inline">
            {sessionError?.status === 404 ? (
              <>
                <div style={{ fontWeight: 600, color: 'var(--ci-warning)', marginBottom: 6 }}>
                  检测到旧版 Sidecar 后端进程仍在运行 (HTTP 404)
                </div>
                <div>请在 Customizations 页面关闭再重新启用 Agy Context 插件（或重启 Antigravity）。</div>
              </>
            ) : sessionError ? (
              <>
                <div style={{ fontWeight: 600, color: 'var(--ci-error)', marginBottom: 6 }}>
                  无法连接 Agy Context 后端
                </div>
                <div className="mono" style={{ fontSize: 11 }}>
                  {sessionError.message}
                </div>
              </>
            ) : snap?.conversationId ? (
              <>
                未找到会话 <code>{snap.conversationId.slice(0, 8)}</code> 的本地上下文日志（新会话发送首条消息后会自动出现）。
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
    </div>
  );
}
