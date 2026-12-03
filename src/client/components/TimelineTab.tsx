import { useEffect, useMemo, useState } from 'react';
import type { CheckpointRecord, RequestRecord, SessionSnapshot } from '../../shared/types.ts';
import { CATS } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtSigned, fmtTime } from '../../shared/format.ts';
import { CAT_ZH_LABEL } from './OverviewTab.tsx';
import { TimelineChart, type ChartColorMode, type ChartMetric } from './TimelineChart.tsx';

const MODEL_PALETTE = ['#3b82f6', '#f59e0b', '#10b981', '#8b5cf6', '#ec4899'];

const CACHE_HIT_COLOR = 'var(--ci-success)';
const NEW_INPUT_COLOR = 'var(--color-blue-500)';
const COMPACT_LINE_COLOR = 'var(--color-purple-500)';

type TimelineItem =
  | { kind: 'turn'; req: RequestRecord }
  | { kind: 'checkpoint'; cp: CheckpointRecord };

export function TimelineTab(props: {
  snap: SessionSnapshot;
  onJumpStep: (stepIndex: number) => void;
}) {
  const { snap, onJumpStep } = props;
  const s = snap.summary;

  const [metric, setMetric] = useState<ChartMetric>('total');
  const [colorMode, setColorMode] = useState<ChartColorMode>('cache');
  const [resetNonce, setResetNonce] = useState(0);
  const [newestFirst, setNewestFirst] = useState(true);
  const [activeOnly, setActiveOnly] = useState(false);
  const [modelFilter, setModelFilter] = useState('all');
  const [pinnedSeq, setPinnedSeq] = useState<number | null>(null);
  const [listOpen, setListOpen] = useState(false);

  useEffect(() => {
    setModelFilter('all');
    setPinnedSeq(null);
  }, [snap.conversationId]);

  const modelColors = useMemo(() => {
    const map = new Map<string, string>();
    snap.models.forEach((m, idx) => map.set(m.model, MODEL_PALETTE[idx % MODEL_PALETTE.length]));
    return map;
  }, [snap.models]);

  const filteredRequests = useMemo(
    () => (modelFilter === 'all' ? snap.requests : snap.requests.filter((r) => r.model === modelFilter)),
    [snap.requests, modelFilter],
  );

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

  const focusedReq = useMemo(
    () => (pinnedSeq !== null ? snap.requests.find((r) => r.seq === pinnedSeq) || null : null),
    [snap.requests, pinnedSeq],
  );

  const listItems = useMemo(() => {
    const filtered = allItems.filter((it) => {
      if (!activeOnly) return true;
      return it.kind === 'turn' ? it.req.inActiveWindow : it.cp.isActive;
    });
    return newestFirst ? [...filtered].reverse() : filtered;
  }, [allItems, activeOnly, newestFirst]);

  return (
    <div className="ci-tab-stack">
      {/* 1. Smooth ECharts DataZoom (Pinch / Drag / Overview Slider) */}
      <section className="ci-card">
        <div className="ci-card-head">
          <div>
            <h2 className="ci-card-title">逐轮上下文增长曲线</h2>
            <span className="ci-card-sub">
              {metric === 'delta'
                ? '蓝/橙/红=正向增量 · 紫=压缩释放 · 捏合或拖底条缩放'
                : colorMode === 'cache'
                  ? '绿=Cache 命中 · 蓝=新输入 · 紫虚线=压缩点'
                  : '7 分类堆叠 · 捏合或拖底条缩放 · 点击柱子固定详情'}
            </span>
          </div>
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
            {metric === 'total' ? (
              <div className="ci-seg" role="group" aria-label="着色方式">
                <button
                  type="button"
                  className={`ci-seg-btn ${colorMode === 'cache' ? 'on' : ''}`}
                  onClick={() => setColorMode('cache')}
                >
                  缓存
                </button>
                <button
                  type="button"
                  className={`ci-seg-btn ${colorMode === 'cats' ? 'on' : ''}`}
                  onClick={() => setColorMode('cats')}
                >
                  分类
                </button>
              </div>
            ) : null}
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
            <button
              type="button"
              className="ci-pill-xs"
              title="重置缩放显示全部轮次"
              onClick={() => setResetNonce((v) => v + 1)}
            >
              全景
            </button>
          </div>
        </div>

        {filteredRequests.length === 0 ? (
          <div className="ci-card-sub">暂无模型请求记录</div>
        ) : (
          <TimelineChart
            conversationId={`${snap.conversationId}:${modelFilter}`}
            requests={filteredRequests}
            checkpoints={snap.checkpoints}
            metric={metric}
            colorMode={colorMode}
            pinnedSeq={pinnedSeq}
            resetNonce={resetNonce}
            onSelectSeq={(seq) => {
              setPinnedSeq((prev) => (prev === seq ? null : seq));
            }}
          />
        )}

        {/* Chart Legend */}
        {colorMode === 'cats' && metric === 'total' ? (
          <div className="ci-legend-row">
            {CATS.map((cat) => (
              <span key={cat.key} className="ci-legend-item static">
                <span className="ci-dot" style={{ background: cat.color }} />
                <span>{CAT_ZH_LABEL[cat.key].split(' ')[0]}</span>
              </span>
            ))}
          </div>
        ) : metric === 'total' ? (
          <div className="ci-legend-row">
            <span className="ci-legend-item static">
              <span className="ci-dot" style={{ background: CACHE_HIT_COLOR }} />
              <span>Cache 命中</span>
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
        ) : null}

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
                增量 {fmtSigned(focusedReq.deltaTokens)} · Cache 命中 {(focusedReq.cacheHitRate * 100).toFixed(1)}%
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
                      onClick={() => onJumpStep(inp.seq)}
                    >
                      <span>{inp.label}</span>
                      <span>{fmtCompact(inp.tokens)}</span>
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

      {/* 2. Collapsible Model Request Detail List (collapsed by default since chart card shows step details) */}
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
              {listItems.map((item) => {
                if (item.kind === 'checkpoint') {
                  const cp = item.cp;
                  return (
                    <div
                      key={`cp-${cp.stepIndex}`}
                      className={`ci-tl-item checkpoint ${cp.isActive ? '' : 'inactive'}`}
                    >
                      <div className="ci-tl-head">
                        <span className="ci-tl-turn" style={{ color: COMPACT_LINE_COLOR }}>
                          触发上下文压缩 (Step #{cp.stepIndex})
                        </span>
                        <span className="ci-tl-time">{fmtTime(cp.createdAt)}</span>
                        {cp.savedTokens > 0 ? <span className="ci-delta-pill">释放 {fmtCompact(cp.savedTokens)}</span> : null}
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
                const deltaSign = fmtSigned(r.deltaTokens);
                const deltaCls = r.deltaTokens >= 25000 ? 'spike' : r.deltaTokens >= 10000 ? 'warn' : '';

                return (
                  <div
                    key={r.seq}
                    className={`ci-tl-item ${r.inActiveWindow ? '' : 'inactive'} ${pinnedSeq === r.seq ? 'highlight' : ''}`}
                    onClick={() => setPinnedSeq(r.seq)}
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
                            切换 {r.prevShortModel} → {r.shortModel}
                          </span>
                          {r.sameModelDeltaTokens !== null ? (
                            <span className="ci-delta-pill" title="对比上一次调用同一模型的上下文增量">
                              同模型 {fmtSigned(r.sameModelDeltaTokens)}
                            </span>
                          ) : null}
                          {r.switchColdPrefillTokens >= 10000 ? (
                            <span className="ci-delta-pill warn" title="跨模型切换导致的缓存冷启动重算估算">
                              冷启动 ~{fmtCompact(r.switchColdPrefillTokens)}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <span className={`ci-delta-pill ${deltaCls}`}>
                          {r.isPostCheckpoint ? '压缩后首步 ' : ''}
                          {deltaSign}
                        </span>
                      )}

                      <span className="spacer" />
                      <span className="ci-tl-stats">
                        输入 <strong>{fmtCompact(r.total)}</strong> · Cache 命中 {(r.cacheHitRate * 100).toFixed(0)}% · 输出{' '}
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
                            title={`点击查看 Step #${t.seq}`}
                            onClick={() => onJumpStep(t.seq)}
                          >
                            <span>{t.label}</span>
                            <span>{fmtCompact(t.tokens)}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </>
        ) : null}
      </section>
    </div>
  );
}
