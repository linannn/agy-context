import { useEffect, useMemo, useRef, useState } from 'react';
import type { CheckpointRecord, ContextEventRecord, RequestRecord, SessionSnapshot } from '../../shared/types.ts';
import { CATS, CONTEXT_SPIKE_THRESHOLD, CONTEXT_WARN_THRESHOLD } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtSigned, fmtTime } from '../../shared/format.ts';
import { isSameModelEffortSwitch } from '../../shared/modelUtils.ts';
import { CAT_ZH_LABEL } from './OverviewTab.tsx';
import {
  CACHE_MISS_CAUSE_DESC,
  defaultChartRangePreset,
  formatCacheMissTitle,
  TimelineChart,
  type ChartColorMode,
  type ChartMetric,
  type ChartRangePreset,
} from './TimelineChart.tsx';

const EVENTS_DEFAULT_LIMIT = 10;

const EVENT_TAG_META: Record<ContextEventRecord['kind'], { label: string; cls: string }> = {
  spike: { label: '暴涨', cls: 'warn' },
  compaction: { label: '压缩', cls: 'violet' },
  model: { label: '切模型', cls: 'blue' },
  error: { label: '报错', cls: 'err' },
  inject: { label: '注入', cls: 'muted' },
  skill: { label: 'Skill', cls: 'orange' },
  agent: { label: '子代理', cls: 'green' },
};

function isNotableEvent(ev: ContextEventRecord): boolean {
  return ev.kind === 'spike' || ev.kind === 'compaction' || ev.kind === 'model' || ev.kind === 'error';
}

function formatEventTitle(ev: ContextEventRecord): string {
  if (ev.kind === 'spike') {
    return `单步暴涨 +${fmtCompact(ev.tokensDelta || 0)}`;
  }
  if (ev.kind === 'compaction') {
    const saved = ev.tokensDelta && ev.tokensDelta < 0 ? Math.abs(ev.tokensDelta) : 0;
    if (saved > 0) {
      return ev.afterTokens
        ? `上下文压缩（释放 ${fmtCompact(saved)}）`
        : `上下文压缩（预计释放 ~${fmtCompact(saved)}）`;
    }
    return '上下文压缩';
  }
  if (ev.kind === 'model') {
    const pair = ev.label.replace(/^Model switched:\s*/i, '');
    const cold = ev.coldPrefill && ev.coldPrefill > 0 ? ` · 冷启动 ~${fmtCompact(ev.coldPrefill)}` : '';
    return `模型切换 ${pair}${cold}`;
  }
  if (ev.kind === 'error') {
    return ev.label.replace(/\s+failed$/i, ' 执行失败').replace(/^Error Message$/i, '错误消息');
  }
  if (ev.kind === 'skill') {
    return `加载 Skill：${ev.label.replace(/^Skill loaded:\s*/i, '')}`;
  }
  if (ev.kind === 'agent') {
    return `启动子代理：${ev.label.replace(/^Spawned subagent:\s*/i, '')}`;
  }
  if (ev.kind === 'inject') {
    return ev.label
      .replace(/^Ephemeral Injection$/i, '系统注入消息')
      .replace(/^Injected\s*·\s*/i, '系统注入 · ')
      .replace(/^System Notification$/i, '系统通知');
  }
  return ev.label;
}

const MODEL_PALETTE = ['#3b82f6', '#f59e0b', '#10b981', '#8b5cf6', '#ec4899'];

const CACHE_HIT_COLOR = 'var(--ci-success)';
const NEW_INPUT_COLOR = 'var(--color-blue-500)';
const COMPACT_LINE_COLOR = 'var(--color-purple-500)';

export interface TimelineJump {
  target: 'events';
  nonce: number;
}

type TimelineItem =
  | { kind: 'turn'; req: RequestRecord }
  | { kind: 'checkpoint'; cp: CheckpointRecord };

export function TimelineTab(props: {
  snap: SessionSnapshot;
  jump?: TimelineJump | null;
  onConsumeJump?: () => void;
  onJumpStep: (stepIndex: number) => void;
  onJumpSpike: (stepIndex: number) => void;
}) {
  const { snap, jump, onConsumeJump, onJumpStep, onJumpSpike } = props;
  const s = snap.summary;

  const [metric, setMetric] = useState<ChartMetric>('total');
  const [colorMode, setColorMode] = useState<ChartColorMode>('cache');
  const [modelFilter, setModelFilter] = useState('all');
  const [newestFirst, setNewestFirst] = useState(true);
  const [activeOnly, setActiveOnly] = useState(false);
  const [pinnedSeq, setPinnedSeq] = useState<number | null>(null);
  const [pinNonce, setPinNonce] = useState(0);
  const [eventsOpen, setEventsOpen] = useState(true);
  const [eventsScope, setEventsScope] = useState<'notable' | 'all'>('notable');
  const [eventsShowAll, setEventsShowAll] = useState(false);
  const [eventsFlash, setEventsFlash] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const chartCardRef = useRef<HTMLElement | null>(null);
  const eventsCardRef = useRef<HTMLElement | null>(null);
  const eventsFlashTimerRef = useRef<number>(0);
  const eventsScrollRafRef = useRef<number>(0);
  const lastJumpNonceRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      window.clearTimeout(eventsFlashTimerRef.current);
      window.cancelAnimationFrame(eventsScrollRafRef.current);
    };
  }, []);

  const filteredRequests = useMemo(
    () => (modelFilter === 'all' ? snap.requests : snap.requests.filter((r) => r.model === modelFilter)),
    [snap.requests, modelFilter],
  );

  const hasCompactSplit = useMemo(() => {
    for (let i = snap.checkpoints.length - 1; i >= 0; i--) {
      const idx = filteredRequests.findIndex((r) => r.seq > snap.checkpoints[i].stepIndex);
      if (idx > 0) return true;
    }
    return false;
  }, [filteredRequests, snap.checkpoints]);

  const [rangePreset, setRangePreset] = useState<ChartRangePreset>(() =>
    defaultChartRangePreset(filteredRequests, snap.checkpoints),
  );
  const [rangeNonce, setRangeNonce] = useState(0);

  useEffect(() => {
    setModelFilter('all');
    setPinnedSeq(null);
    setEventsOpen(true);
    setEventsScope('notable');
    setEventsShowAll(false);
    setEventsFlash(false);
    window.clearTimeout(eventsFlashTimerRef.current);
    window.cancelAnimationFrame(eventsScrollRafRef.current);
  }, [snap.conversationId]);

  const selectRangePreset = (next: Exclude<ChartRangePreset, 'custom'>) => {
    setRangePreset(next);
    setRangeNonce((v) => v + 1);
  };

  useEffect(() => {
    if (!jump || jump.nonce === lastJumpNonceRef.current) return;
    lastJumpNonceRef.current = jump.nonce;
    onConsumeJump?.();
    if (jump.target === 'events') {
      setEventsOpen(true);
      setEventsScope('notable');
      setEventsFlash(false);
      window.clearTimeout(eventsFlashTimerRef.current);
      window.cancelAnimationFrame(eventsScrollRafRef.current);
      eventsScrollRafRef.current = window.requestAnimationFrame(() => {
        eventsCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setEventsFlash(true);
        eventsFlashTimerRef.current = window.setTimeout(() => setEventsFlash(false), 1550);
      });
    }
  }, [jump, onConsumeJump]);

  const focusStepOnChart = (seq: number) => {
    const req = snap.requests.find((r) => r.seq === seq);
    if (req && modelFilter !== 'all' && req.model !== modelFilter) {
      setModelFilter('all');
    }
    setPinnedSeq(seq);
    setPinNonce((n) => n + 1);
    chartCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  const requestSeqSet = useMemo(() => new Set(snap.requests.map((r) => r.seq)), [snap.requests]);

  const eventSummary = useMemo(() => {
    // Server already returns snap.events newest-first; sort explicitly by seq desc to guarantee latest on top
    const all = [...snap.events].sort((a, b) => b.seq - a.seq);
    const notable = all.filter(isNotableEvent);
    let spikes = 0;
    let compactions = 0;
    let models = 0;
    let errors = 0;
    for (const ev of notable) {
      if (ev.kind === 'spike') spikes += 1;
      else if (ev.kind === 'compaction') compactions += 1;
      else if (ev.kind === 'model') models += 1;
      else if (ev.kind === 'error') errors += 1;
    }
    const parts: string[] = [];
    if (spikes > 0) parts.push(`${spikes} 暴涨`);
    if (compactions > 0) parts.push(`${compactions} 压缩`);
    if (models > 0) parts.push(`${models} 切模型`);
    if (errors > 0) parts.push(`${errors} 报错`);
    return {
      all,
      notable,
      label: parts.length > 0 ? parts.join(' · ') : all.length > 0 ? `共 ${all.length} 条记录` : '暂无异常事件',
    };
  }, [snap.events]);

  const shownEvents = eventsScope === 'all' || eventSummary.notable.length === 0 ? eventSummary.all : eventSummary.notable;
  const visibleEvents = eventsShowAll ? shownEvents : shownEvents.slice(0, EVENTS_DEFAULT_LIMIT);
  const hiddenEventsCount = Math.max(0, shownEvents.length - visibleEvents.length);

  const modelColors = useMemo(() => {
    const map = new Map<string, string>();
    snap.models.forEach((m, idx) => map.set(m.model, MODEL_PALETTE[idx % MODEL_PALETTE.length]));
    return map;
  }, [snap.models]);

  const allItems = useMemo<TimelineItem[]>(() => {
    const list: Array<{ seq: number; item: TimelineItem }> = [];
    for (const req of filteredRequests) {
      list.push({ seq: req.seq, item: { kind: 'turn', req } });
    }
    for (const cp of snap.checkpoints) {
      list.push({ seq: cp.stepIndex, item: { kind: 'checkpoint', cp } });
    }
    list.sort((a, b) => a.seq - b.seq);
    return list.map((x) => x.item);
  }, [filteredRequests, snap.checkpoints]);

  const prevTotalBySeq = useMemo(() => {
    const map = new Map<number, number>();
    for (let i = 1; i < snap.requests.length; i++) {
      map.set(snap.requests[i].seq, snap.requests[i - 1].total);
    }
    return map;
  }, [snap.requests]);

  const focusedReq = useMemo(
    () => (pinnedSeq !== null ? filteredRequests.find((r) => r.seq === pinnedSeq) || null : null),
    [filteredRequests, pinnedSeq],
  );
  useEffect(() => {
    if (pinnedSeq !== null && !filteredRequests.some((r) => r.seq === pinnedSeq)) {
      setPinnedSeq(null);
    }
  }, [filteredRequests, pinnedSeq]);
  const focusedEffDelta = useMemo(() => {
    if (!focusedReq) return 0;
    const prevTot = prevTotalBySeq.get(focusedReq.seq);
    return focusedReq.isPostCheckpoint && prevTot !== undefined ? focusedReq.total - prevTot : focusedReq.deltaTokens;
  }, [focusedReq, prevTotalBySeq]);

  const listItems = useMemo(() => {
    const filtered = allItems.filter((it) => {
      if (!activeOnly) return true;
      return it.kind === 'turn' ? it.req.inActiveWindow : it.cp.isActive;
    });
    return newestFirst ? [...filtered].reverse() : filtered;
  }, [allItems, activeOnly, newestFirst]);

  return (
    <div className="ci-tab-stack">
      {/* 1. Interactive ECharts Context Growth Curve */}
      <section ref={chartCardRef} className="ci-card">
        <div className="ci-card-head">
          <h2 className="ci-card-title">逐轮上下文增长曲线</h2>
          <div className="ci-seg-row">
            <div className="ci-seg" role="group" aria-label="指标模式">
              <button
                type="button"
                className={`ci-seg-btn ${metric === 'total' ? 'on' : ''}`}
                onClick={() => setMetric('total')}
              >
                总量
              </button>
              <button
                type="button"
                className={`ci-seg-btn ${metric === 'delta' ? 'on' : ''}`}
                onClick={() => setMetric('delta')}
              >
                增量
              </button>
            </div>
            <div className={`ci-seg ${metric !== 'total' ? 'disabled' : ''}`} role="group" aria-label="着色方式">
              <button
                type="button"
                className={`ci-seg-btn ${colorMode === 'cache' ? 'on' : ''}`}
                disabled={metric !== 'total'}
                onClick={() => setColorMode('cache')}
              >
                缓存
              </button>
              <button
                type="button"
                className={`ci-seg-btn ${colorMode === 'cats' ? 'on' : ''}`}
                disabled={metric !== 'total'}
                onClick={() => setColorMode('cats')}
              >
                分类
              </button>
            </div>
            {s.isMultiModel && snap.models.length > 1 ? (
              <span className="ci-select-wrap">
                <select aria-label="按模型筛选" value={modelFilter} onChange={(e) => setModelFilter(e.target.value)}>
                  <option value="all">全部模型</option>
                  {snap.models.map((m) => (
                    <option key={m.model} value={m.model}>
                      {m.shortName} ({m.turns})
                    </option>
                  ))}
                </select>
              </span>
            ) : null}
            <div className="ci-seg" role="group" aria-label="曲线范围">
              {hasCompactSplit ? (
                <button
                  type="button"
                  className={`ci-seg-btn ${rangePreset === 'since-compact' ? 'on' : ''}`}
                  title="聚焦最近一次压缩至今的活跃窗口"
                  onClick={() => selectRangePreset('since-compact')}
                >
                  上次压缩起
                </button>
              ) : null}
              {filteredRequests.length > 30 ? (
                <button
                  type="button"
                  className={`ci-seg-btn ${rangePreset === 'recent30' ? 'on' : ''}`}
                  title="查看最近 30 次模型请求"
                  onClick={() => selectRangePreset('recent30')}
                >
                  近 30 步
                </button>
              ) : null}
              <button
                type="button"
                className={`ci-seg-btn ${rangePreset === 'all' ? 'on' : ''}`}
                title="查看完整会话历程"
                onClick={() => selectRangePreset('all')}
              >
                全景
              </button>
            </div>
          </div>
        </div>

        {filteredRequests.length === 0 ? (
          <div className="ci-card-sub">暂无模型请求记录</div>
        ) : (
          <TimelineChart
            conversationId={`${snap.conversationId}:${modelFilter}`}
            requests={filteredRequests}
            prevTotalBySeq={prevTotalBySeq}
            checkpoints={snap.checkpoints}
            metric={metric}
            colorMode={colorMode}
            pinnedSeq={pinnedSeq}
            pinNonce={pinNonce}
            rangePreset={rangePreset}
            rangeNonce={rangeNonce}
            onRangeChange={setRangePreset}
            onSelectSeq={(seq) => {
              setPinnedSeq((prev) => (prev === seq ? null : seq));
            }}
          />
        )}

        {/* Chart Legend (always present across total/delta modes so card height never jumps) */}
        {metric === 'delta' ? (
          <div className="ci-legend-row">
            <span className="ci-legend-item static">
              <span className="ci-dot" style={{ background: NEW_INPUT_COLOR }} />
              <span>常规增量</span>
            </span>
            <span className="ci-legend-item static">
              <span className="ci-dot" style={{ background: 'var(--ci-warning)' }} />
              <span>增长 ≥10k</span>
            </span>
            <span className="ci-legend-item static">
              <span className="ci-dot" style={{ background: 'var(--ci-error)' }} />
              <span>暴涨 ≥25k</span>
            </span>
            <span className="ci-legend-item static">
              <span className="ci-dot" style={{ background: COMPACT_LINE_COLOR }} />
              <span>压缩释放</span>
            </span>
          </div>
        ) : colorMode === 'cats' ? (
          <div className="ci-legend-row">
            {CATS.map((cat) => (
              <span key={cat.key} className="ci-legend-item static">
                <span className="ci-dot" style={{ background: cat.color }} />
                <span>{CAT_ZH_LABEL[cat.key].split(' ')[0]}</span>
              </span>
            ))}
          </div>
        ) : (
          <div className="ci-legend-row">
            <span className="ci-legend-item static">
              <span className="ci-dot" style={{ background: CACHE_HIT_COLOR }} />
              <span>缓存命中</span>
            </span>
            <span className="ci-legend-item static">
              <span className="ci-dot" style={{ background: NEW_INPUT_COLOR }} />
              <span>新输入</span>
            </span>
            {snap.checkpoints.length > 0 ? (
              <span className="ci-legend-item static">
                <span className="ci-dot" style={{ background: COMPACT_LINE_COLOR }} />
                <span>压缩点</span>
              </span>
            ) : null}
          </div>
        )}

        {/* Pinned Step Time-Travel Detail & Brief (appears on click) */}
        {focusedReq ? (
          <div className="ci-tl-detail">
            <div className="ci-tl-detail-head">
              <strong>
                Step #{focusedReq.globalStep} (Turn {focusedReq.turn})
              </strong>
              <span className="ci-card-sub">{focusedReq.shortModel}</span>
              <span className="ci-card-sub" title={`本步输入 ${fmtNum(focusedReq.total)} tokens · 输出 ${fmtNum(focusedReq.outputTokens)} tokens`}>
                输入 {fmtCompact(focusedReq.total)} · 输出 {fmtCompact(focusedReq.outputTokens)}
              </span>
              <span className="ci-card-sub">
                增量 {fmtSigned(focusedEffDelta)} · 缓存命中 {(focusedReq.cacheHitRate * 100).toFixed(1)}%
                {focusedReq.activeMs > 0 ? ` · ${fmtDuration(focusedReq.activeMs)}` : ''}
              </span>
              <span className="spacer" />
              <button type="button" className="ci-link-btn" onClick={() => onJumpStep(focusedReq.seq)}>
                在检视中查看 →
              </button>
              <button type="button" className="ci-link-btn muted" onClick={() => setPinnedSeq(null)}>
                关闭
              </button>
            </div>

            {focusedReq.cacheMiss ? (
              <div className="ci-tl-miss-row" title={CACHE_MISS_CAUSE_DESC[focusedReq.cacheMiss.cause]}>
                <span className="ci-miss-pill">{formatCacheMissTitle(focusedReq.cacheMiss)}</span>
                <span className="ci-tl-miss-meta">
                  前缀保留 {(focusedReq.cacheMiss.retentionRate * 100).toFixed(0)}% · 重算{' '}
                  {fmtCompact(focusedReq.cacheMiss.lostTokens)}
                </span>
              </div>
            ) : null}

            <div className="ci-mini-bar">
              {CATS.map((cat) => {
                const v = focusedReq[cat.key] || 0;
                if (v <= 0 || focusedReq.total <= 0) return null;
                return (
                  <span
                    key={cat.key}
                    style={{ width: `${((v / focusedReq.total) * 100).toFixed(2)}%`, background: cat.color }}
                    title={`${CAT_ZH_LABEL[cat.key]}: ${fmtNum(v)}`}
                  />
                );
              })}
            </div>

            <div className="ci-brief">
              {focusedReq.brief.opener ? (
                <button
                  type="button"
                  className="ci-brief-line"
                  onClick={() => onJumpStep(focusedReq.brief.opener!.seq)}
                >
                  <span className="ci-brief-tag" style={{ color: 'var(--cat-user)' }}>
                    输入
                  </span>
                  <span className="ci-brief-text">{focusedReq.brief.opener.text}</span>
                </button>
              ) : null}
              {focusedReq.brief.inputs.length > 0 ? (
                <div className="ci-chip-row">
                  {focusedReq.brief.inputs.slice(0, 6).map((inp) => (
                    <button
                      key={inp.seq}
                      type="button"
                      className={`ci-tool-chip ${inp.err ? 'err' : ''}`}
                      title={inp.label}
                      onClick={() => onJumpStep(inp.seq)}
                    >
                      <span className="ci-tool-chip-label">{inp.label}</span>
                      <span className="ci-tool-chip-tok">{fmtCompact(inp.tokens)}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              {focusedReq.brief.response ? (
                <button
                  type="button"
                  className="ci-brief-line"
                  onClick={() => onJumpStep(focusedReq.brief.response!.seq)}
                >
                  <span className="ci-brief-tag" style={{ color: 'var(--cat-assistant)' }}>
                    回复
                  </span>
                  <span className="ci-brief-text">{focusedReq.brief.response.text}</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </section>

      {/* 2. Session Key Events (expanded by default, natural flow with load-more) */}
      {eventSummary.all.length > 0 ? (
        <section ref={eventsCardRef} className={`ci-card ci-events-card ${eventsFlash ? 'flash' : ''}`}>
          <button
            type="button"
            className="ci-fold-head"
            aria-expanded={eventsOpen}
            onClick={() => setEventsOpen((v) => !v)}
          >
            <span className={`ci-chevron ${eventsOpen ? 'open' : ''}`}>▸</span>
            <h2 className="ci-card-title">会话关键事件</h2>
            <span className="spacer" />
            <span className="ci-card-sub">
              {eventSummary.label}
              {eventsOpen ? '' : ' · 点击展开'}
            </span>
          </button>

          {eventsOpen ? (
            <>
              {eventSummary.notable.length > 0 && eventSummary.all.length > eventSummary.notable.length ? (
                <div className="ci-toolbar-inline">
                  <div className="ci-seg" role="group" aria-label="事件范围">
                    <button
                      type="button"
                      className={`ci-seg-btn ${eventsScope === 'notable' ? 'on' : ''}`}
                      onClick={() => {
                        setEventsScope('notable');
                        setEventsShowAll(false);
                      }}
                    >
                      关键 ({eventSummary.notable.length})
                    </button>
                    <button
                      type="button"
                      className={`ci-seg-btn ${eventsScope === 'all' ? 'on' : ''}`}
                      onClick={() => {
                        setEventsScope('all');
                        setEventsShowAll(false);
                      }}
                    >
                      全部 ({eventSummary.all.length})
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="ci-ev-list">
                {(() => {
                  const activeEvs = visibleEvents.filter((e) => e.inActiveWindow);
                  const archivedEvs = visibleEvents.filter((e) => !e.inActiveWindow);
                  const renderEventRow = (ev: ContextEventRecord) => {
                    const meta = EVENT_TAG_META[ev.kind] || { label: ev.kind, cls: 'muted' };
                    const isReqStep = requestSeqSet.has(ev.seq);
                    const canDeltaJump = isReqStep && ev.kind !== 'error';
                    const showDetail = Boolean(ev.detail && ev.kind !== 'model');
                    return (
                      <div key={ev.id} className="ci-ev-row">
                        <div className="ci-ev-main">
                          <div className="ci-ev-head">
                            <span className={`ci-ev-tag ${meta.cls}`}>{meta.label}</span>
                            <span className="ci-ev-title">{formatEventTitle(ev)}</span>
                          </div>
                          {showDetail ? (
                            <div className="ci-ev-detail" title={ev.detail}>
                              {ev.detail}
                            </div>
                          ) : null}
                          <div className="ci-ev-meta">
                            <span>Turn #{ev.turn}</span>
                            {ev.time ? <span>{fmtTime(ev.time)}</span> : null}
                          </div>
                        </div>
                        <div className="ci-ev-actions">
                          {isReqStep ? (
                            <button
                              type="button"
                              className="ci-pill-xs"
                              onClick={() => focusStepOnChart(ev.seq)}
                            >
                              定位曲线
                            </button>
                          ) : null}
                          {canDeltaJump ? (
                            <button
                              type="button"
                              className="ci-link-btn"
                              title="跳转到检视并查看该步新增 Token 明细"
                              onClick={() => onJumpSpike(ev.seq)}
                            >
                              查增量 →
                            </button>
                          ) : (
                            <button type="button" className="ci-link-btn" onClick={() => onJumpStep(ev.seq)}>
                              看详情 →
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  };

                  return (
                    <>
                      {activeEvs.map(renderEventRow)}
                      {archivedEvs.length > 0 ? (
                        <div className="ci-archive-group">
                          <div className="ci-archive-sep sticky" role="separator">
                            <span>压缩前历史（已归档，不在当前活跃窗口）</span>
                          </div>
                          {archivedEvs.map(renderEventRow)}
                        </div>
                      ) : null}
                    </>
                  );
                })()}
              </div>

              {shownEvents.length > EVENTS_DEFAULT_LIMIT ? (
                <div className="ci-ev-more-wrap">
                  <button
                    type="button"
                    className="ci-ghost-btn"
                    onClick={() => setEventsShowAll((v) => !v)}
                  >
                    {eventsShowAll ? '收起部分事件 ▴' : `展开其余 ${hiddenEventsCount} 条 ▾`}
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}

      {/* 3. Collapsible Model Request Detail List (collapsed by default since chart card shows step details) */}
      <section className="ci-card">
        <button
          type="button"
          className="ci-fold-head"
          aria-expanded={listOpen}
          onClick={() => setListOpen((v) => !v)}
        >
          <span className={`ci-chevron ${listOpen ? 'open' : ''}`}>▸</span>
          <h2 className="ci-card-title">模型请求明细</h2>
          <span className="spacer" />
          <span className="ci-card-sub">
            {modelFilter === 'all' ? `共 ${filteredRequests.length} 次` : `已筛选 ${filteredRequests.length} 次`}
            {listOpen ? '' : ' · 点击展开'}
          </span>
        </button>

        {listOpen ? (
          <>
            <div className="ci-toolbar-inline">
              <label className="ci-switch">
                <input type="checkbox" checked={newestFirst} onChange={(e) => setNewestFirst(e.target.checked)} />
                <span>最新请求在前</span>
              </label>
              <label className="ci-switch">
                <input type="checkbox" checked={activeOnly} onChange={(e) => setActiveOnly(e.target.checked)} />
                <span>仅看当前活跃窗口</span>
              </label>
            </div>

            <div className="ci-tl-list">
              {(() => {
                const renderTlItem = (item: TimelineItem) => {
                  if (item.kind === 'checkpoint') {
                    const cp = item.cp;
                    return (
                      <div key={`cp-${cp.stepIndex}`} className="ci-tl-item checkpoint">
                        <div className="ci-tl-head">
                          <span className="ci-tl-turn" style={{ color: COMPACT_LINE_COLOR }}>
                            触发上下文压缩 (Step #{cp.stepIndex})
                          </span>
                          <span className="ci-tl-time">{fmtTime(cp.createdAt)}</span>
                          {cp.savedTokens > 0 ? (
                            <span className="ci-delta-pill">释放 {fmtCompact(cp.savedTokens)}</span>
                          ) : cp.estimatedSavedTokens && cp.estimatedSavedTokens > 0 ? (
                            <span
                              className="ci-delta-pill"
                              title="基于上轮系统底座与压缩摘要预估，下次模型请求后自动校准"
                            >
                              预计释放 ~{fmtCompact(cp.estimatedSavedTokens)}
                            </span>
                          ) : null}
                          <span className="spacer" />
                          <button type="button" className="ci-ghost-btn" onClick={() => onJumpStep(cp.stepIndex)}>
                            查看摘要
                          </button>
                        </div>
                      </div>
                    );
                  }

                  const r = item.req;
                  const mColor = modelColors.get(r.model) || 'var(--ci-primary)';
                  const prevTot = prevTotalBySeq.get(r.seq);
                  const effDelta = r.isPostCheckpoint && prevTot !== undefined ? r.total - prevTot : r.deltaTokens;
                  const isNormalStep = !r.isPostCheckpoint && r.globalStep > 1 && !r.modelSwitched;
                  const deltaSign = fmtSigned(effDelta);
                  const deltaCls =
                    isNormalStep && effDelta >= CONTEXT_SPIKE_THRESHOLD
                      ? 'spike'
                      : isNormalStep && effDelta >= CONTEXT_WARN_THRESHOLD
                        ? 'warn'
                        : '';

                  return (
                    <div
                      key={r.seq}
                      role="button"
                      tabIndex={0}
                      className={`ci-tl-item ${pinnedSeq === r.seq ? 'highlight' : ''}`}
                      onClick={() => {
                        setPinnedSeq(r.seq);
                        setPinNonce((n) => n + 1);
                      }}
                      onKeyDown={(e) => {
                        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault();
                          setPinnedSeq(r.seq);
                          setPinNonce((n) => n + 1);
                        }
                      }}
                    >
                      <div className="ci-tl-head">
                        <span className="ci-tl-turn">#{r.globalStep}</span>
                        {s.isMultiModel ? (
                          <span className="ci-model-pill" style={{ ['--mc' as string]: mColor }} title={r.model}>
                            {r.shortModel || r.model}
                          </span>
                        ) : null}
                        <span className="ci-tl-time">{fmtTime(r.createdAt)}</span>

                        {r.modelSwitched ? (
                          <>
                            <span className="ci-switch-pill">
                              {isSameModelEffortSwitch(r.prevModel, r.model) ? '切档位' : '切换'} {r.prevShortModel} →{' '}
                              {r.shortModel}
                            </span>
                            {r.sameModelDeltaTokens !== null ? (
                              <span className="ci-delta-pill" title="对比上一次调用同一模型的上下文增量">
                                同模型 {fmtSigned(r.sameModelDeltaTokens)}
                              </span>
                            ) : null}
                            {r.cacheMiss ? (
                              <span
                                className="ci-miss-pill"
                                title={`${CACHE_MISS_CAUSE_DESC[r.cacheMiss.cause]} · 前缀保留 ${(r.cacheMiss.retentionRate * 100).toFixed(0)}%`}
                              >
                                冷启动 {fmtCompact(r.cacheMiss.lostTokens)}
                              </span>
                            ) : r.switchColdPrefillTokens >= 10000 ? (
                              <span className="ci-delta-pill warn" title="跨模型切换导致的缓存冷启动重算估算">
                                冷启动 ~{fmtCompact(r.switchColdPrefillTokens)}
                              </span>
                            ) : null}
                          </>
                        ) : (
                          <>
                            <span className={`ci-delta-pill ${deltaCls}`}>
                              {r.isPostCheckpoint ? '压缩后首步 ' : ''}
                              {deltaSign}
                            </span>
                            {r.cacheMiss ? (
                              <span
                                className="ci-miss-pill"
                                title={`${CACHE_MISS_CAUSE_DESC[r.cacheMiss.cause]} · 前缀保留 ${(r.cacheMiss.retentionRate * 100).toFixed(0)}%`}
                              >
                                {r.isPostCheckpoint && r.cacheMiss.cause === 'compacted'
                                  ? `冷启动 ${fmtCompact(r.cacheMiss.lostTokens)}`
                                  : `${formatCacheMissTitle(r.cacheMiss)} · 重算 ${fmtCompact(r.cacheMiss.lostTokens)}`}
                              </span>
                            ) : null}
                          </>
                        )}

                        <span className="spacer" />
                        <span className="ci-tl-stats">
                          输入 <strong>{fmtCompact(r.total)}</strong> · 缓存命中 {(r.cacheHitRate * 100).toFixed(0)}% · 输出{' '}
                          {fmtCompact(r.outputTokens)}
                        </span>
                      </div>

                      {r.brief.inputs.length > 0 ? (
                        <div className="ci-chip-row" onClick={(e) => e.stopPropagation()}>
                          {r.brief.inputs.map((t) => (
                            <button
                              key={t.seq}
                              type="button"
                              className={`ci-tool-chip ${t.err ? 'err' : ''}`}
                              title={`${t.label} · 点击查看 Step #${t.seq}`}
                              onClick={() => onJumpStep(t.seq)}
                            >
                              <span className="ci-tool-chip-label">{t.label}</span>
                              <span className="ci-tool-chip-tok">{fmtCompact(t.tokens)}</span>
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                };

                const isActiveOf = (it: TimelineItem) => (it.kind === 'turn' ? it.req.inActiveWindow : it.cp.isActive);
                const activeList = listItems.filter(isActiveOf);
                const archivedList = listItems.filter((it) => !isActiveOf(it));
                const archiveBlock =
                  !activeOnly && archivedList.length > 0 ? (
                    <div className="ci-archive-group">
                      <div className="ci-archive-sep sticky" role="separator">
                        <span>压缩前历史（已归档，不在当前活跃窗口）</span>
                      </div>
                      {archivedList.map(renderTlItem)}
                    </div>
                  ) : null;

                if (newestFirst) {
                  return (
                    <>
                      {activeList.map(renderTlItem)}
                      {archiveBlock}
                    </>
                  );
                }
                return (
                  <>
                    {archiveBlock}
                    {archiveBlock && activeList.length > 0 ? (
                      <div className="ci-archive-sep" role="separator">
                        <span>以下为当前活跃窗口</span>
                      </div>
                    ) : null}
                    {activeList.map(renderTlItem)}
                  </>
                );
              })()}
            </div>
          </>
        ) : null}
      </section>
    </div>
  );
}
