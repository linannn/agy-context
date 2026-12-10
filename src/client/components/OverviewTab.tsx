import { useEffect, useMemo, useState } from 'react';
import type { CacheGuardSettings, ContextCategory, SessionSnapshot } from '../../shared/types.ts';
import type { InspectorExactFilter } from '../../shared/assemble.ts';
import {
  accumulateRequestBreakdown,
  CATS,
  CONTEXT_SPIKE_THRESHOLD,
  defaultCompactionThreshold,
} from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtPct } from '../../shared/format.ts';
import { OverviewHeroCard } from './OverviewHeroCard.tsx';
import { OverviewResourcesCard, SCOPE_LABEL } from './OverviewResourcesCard.tsx';
import { Donut, SliceList } from './Primitives.tsx';
import { SessionConsumptionCard } from './SessionConsumptionCard.tsx';
import { type TipSpec, useTip } from './Tooltip.tsx';

export { SCOPE_LABEL };

const DISMISSED_ALERTS_KEY = 'agy-context-dismissed-alerts-v1';

function loadDismissedAlerts(): Set<string> {
  try {
    const raw = sessionStorage.getItem(DISMISSED_ALERTS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function saveDismissedAlerts(set: Set<string>): void {
  try {
    const items = [...set].slice(-80);
    sessionStorage.setItem(DISMISSED_ALERTS_KEY, JSON.stringify(items));
  } catch {
    // ignore storage restrictions inside sandboxed webviews
  }
}

export type OverviewBucketKey = ContextCategory | 'rules';

export const CAT_ZH_LABEL: Record<ContextCategory, string> = {
  system: '系统提示 & 工具定义',
  checkpoint: '压缩摘要 Checkpoint',
  user: '用户消息',
  inject: '系统注入 & 通知',
  skill: 'Skill 注入',
  assistant: '模型回复 & 思考',
  tool: '工具调用 & 结果',
};

const BUCKET_LABEL: Record<OverviewBucketKey, string> = {
  ...CAT_ZH_LABEL,
  rules: '本地 Rules 规则',
};

const BUCKET_SHORT: Record<OverviewBucketKey, string> = {
  system: '系统底座',
  rules: 'Rules',
  checkpoint: '压缩摘要',
  user: '用户消息',
  inject: '系统注入',
  skill: 'Skill',
  assistant: '模型回复',
  tool: '工具调用',
};

const RULES_COLOR = 'var(--cat-rules)';

export function OverviewTab(props: {
  snap: SessionSnapshot;
  windowCap: number;
  cacheGuard: CacheGuardSettings;
  nowMs: number;
  onJumpStep: (stepIndex: number) => void;
  onJumpSpike: (stepIndex: number) => void;
  onJumpCategory: (cat: OverviewBucketKey, scope?: 'active' | 'all') => void;
  onJumpRule: (rulePath: string) => void;
  onFilterTool: (filter: InspectorExactFilter) => void;
  onOpenFleet: () => void;
  onOpenCacheGuard: () => void;
  onToast: (msg: string) => void;
}) {
  const {
    snap,
    windowCap,
    cacheGuard,
    nowMs,
    onJumpStep,
    onJumpSpike,
    onJumpCategory,
    onJumpRule,
    onFilterTool,
    onOpenFleet,
    onOpenCacheGuard,
    onToast,
  } = props;
  const tip = useTip();
  const [hoverCat, setHoverCat] = useState<OverviewBucketKey | null>(null);
  const [hoverCumCat, setHoverCumCat] = useState<OverviewBucketKey | null>(null);
  const [breakdownScope, setBreakdownScope] = useState<'active' | 'cumulative'>('active');
  const [hoverFree, setHoverFree] = useState(false);
  const [hoverBase, setHoverBase] = useState<'line' | 'stat' | null>(null);
  const [dismissedAlerts, setDismissedAlerts] = useState<Set<string>>(() => loadDismissedAlerts());

  useEffect(() => {
    setBreakdownScope('active');
    setHoverCat(null);
    setHoverCumCat(null);
    setHoverFree(false);
    setHoverBase(null);
  }, [snap.conversationId]);

  const switchBreakdownScope = (next: 'active' | 'cumulative') => {
    if (next === breakdownScope) return;
    setBreakdownScope(next);
    setHoverCat(null);
    setHoverCumCat(null);
    setHoverFree(false);
    setHoverBase(null);
  };

  const s = snap.summary;
  const c = snap.counts;
  const cap = Math.max(1, windowCap);
  const used = s.currentPromptTokens || 0;
  const isEstimated = Boolean(s.currentPromptEstimated);
  const effectiveBudget = Math.max(
    1,
    s.compactionThreshold || defaultCompactionThreshold(cap, s.maxOutputTokens),
  );
  const compactSource = s.compactionThresholdSource || 'estimated';
  const compactSamples = s.compactionThresholdSamples || 0;
  const rawPct = (used / effectiveBudget) * 100;

  const localRef = snap.localConfigRef;
  const rulesList = localRef?.rules || [];

  // Split local static rules estimate out of system baseline while keeping strict conservation
  const parts = useMemo(() => {
    const sysTotal = Math.max(0, snap.current.system || 0);
    const rulesEstRaw = Math.max(0, localRef?.rulesEstTokens || 0);
    const rulesVal = Math.min(sysTotal, rulesEstRaw);
    const sysRest = Math.max(0, sysTotal - rulesVal);

    const out: Array<{ key: OverviewBucketKey; color: string; value: number }> = [
      { key: 'system', color: CATS[0].color, value: sysRest },
    ];
    if (rulesVal > 0 || rulesList.length > 0) {
      out.push({ key: 'rules', color: RULES_COLOR, value: rulesVal });
    }
    for (const cat of CATS) {
      if (cat.key === 'system') continue;
      out.push({ key: cat.key, color: cat.color, value: Math.max(0, snap.current[cat.key] || 0) });
    }
    return out;
  }, [snap.current, localRef?.rulesEstTokens, rulesList.length]);

  const alertInfo = useMemo(() => {
    const activeSameModel = snap.requests.filter(
      (r) => r.inActiveWindow && r.globalStep > 1 && !r.isPostCheckpoint && !r.modelSwitched,
    );
    const maxSpike = activeSameModel.reduce<(typeof activeSameModel)[number] | null>(
      (best, r) => (r.deltaTokens > (best?.deltaTokens || 0) ? r : best),
      null,
    );
    const majorSpikeThreshold = Math.max(CONTEXT_SPIKE_THRESHOLD, Math.round(effectiveBudget * 0.15));
    const isMajorSpike = Boolean(maxSpike && maxSpike.deltaTokens >= majorSpikeThreshold);
    const isNotableSpike = Boolean(maxSpike && maxSpike.deltaTokens >= CONTEXT_SPIKE_THRESHOLD);
    const hasCold = (s.activeSwitchColdPrefillTokens || 0) >= 50_000;
    const reasons: string[] = [];

    const pctInt = Math.round(rawPct);
    const nearLabel = rawPct >= 100 ? '已达压缩阈值' : '接近压缩';
    if (!isEstimated && rawPct >= 85) {
      if ((isMajorSpike || isNotableSpike) && maxSpike) {
        reasons.push(`${nearLabel} (${pctInt}%)`);
        reasons.push(`峰值 Turn #${maxSpike.turn} +${fmtCompact(maxSpike.deltaTokens)}`);
      } else {
        reasons.push(`${nearLabel} (${pctInt}%)，建议 /compact`);
      }
    } else if (isMajorSpike && maxSpike) {
      reasons.push(`Turn #${maxSpike.turn} 单步暴涨 +${fmtCompact(maxSpike.deltaTokens)}`);
    }
    if (hasCold) {
      reasons.push(`切模型 ${s.activeModelSwitches} 次，冷启动 ~${fmtCompact(s.activeSwitchColdPrefillTokens)}`);
    }
    if (reasons.length === 0) return null;

    const spikeSeq = (isMajorSpike || (rawPct >= 85 && isNotableSpike)) && maxSpike ? maxSpike.seq : null;
    const severityBand = rawPct >= 95 ? 'crit' : rawPct >= 85 ? 'warn' : 'ok';
    const spikeSig = spikeSeq !== null && maxSpike ? `${spikeSeq}:${maxSpike.deltaTokens}` : '';
    const coldSig = hasCold ? `${s.activeModelSwitches}` : '';
    const key = `${snap.conversationId}|${severityBand}|${spikeSig}|${coldSig}`;

    return {
      key,
      danger: rawPct >= 95,
      text: reasons.join(' · '),
      spikeSeq,
    };
  }, [snap.conversationId, snap.requests, rawPct, isEstimated, effectiveBudget, s.activeSwitchColdPrefillTokens, s.activeModelSwitches]);

  const showAlert = Boolean(alertInfo && !dismissedAlerts.has(alertInfo.key));

  const dismissCurrentAlert = () => {
    if (!alertInfo) return;
    const next = new Set(dismissedAlerts);
    next.add(alertInfo.key);
    saveDismissedAlerts(next);
    setDismissedAlerts(next);
  };

  const usedSortedParts = useMemo(
    () => parts.filter((p) => p.value > 0).sort((a, b) => b.value - a.value),
    [parts],
  );
  const usedBreakdownTotal = useMemo(
    () => usedSortedParts.reduce((acc, p) => acc + p.value, 0),
    [usedSortedParts],
  );

  const cumulativeBreakdown = useMemo(
    () => accumulateRequestBreakdown(snap.requests, localRef?.rulesEstTokens || 0, snap.checkpoints),
    [snap.requests, localRef?.rulesEstTokens, snap.checkpoints],
  );
  const cumulativeSortedParts = useMemo(() => {
    const out: Array<{ key: OverviewBucketKey; color: string; value: number }> = [
      { key: 'system', color: CATS[0].color, value: cumulativeBreakdown.systemRest },
    ];
    if (cumulativeBreakdown.rules > 0 || rulesList.length > 0) {
      out.push({ key: 'rules', color: RULES_COLOR, value: cumulativeBreakdown.rules });
    }
    for (const cat of CATS) {
      if (cat.key === 'system') continue;
      out.push({ key: cat.key, color: cat.color, value: cumulativeBreakdown.breakdown[cat.key] });
    }
    return out.filter((p) => p.value > 0).sort((a, b) => b.value - a.value);
  }, [cumulativeBreakdown, rulesList.length]);

  const isCumulativeBreakdown = breakdownScope === 'cumulative';
  const bucketLabelOf = (key: OverviewBucketKey): string =>
    isCumulativeBreakdown && key === 'checkpoint' ? '压缩调用与摘要' : BUCKET_LABEL[key];
  const bucketShortOf = (key: OverviewBucketKey): string =>
    isCumulativeBreakdown && key === 'checkpoint' ? '压缩与摘要' : BUCKET_SHORT[key];
  const shownBreakdownParts = isCumulativeBreakdown ? cumulativeSortedParts : usedSortedParts;
  const shownBreakdownTotal = isCumulativeBreakdown ? cumulativeBreakdown.total : usedBreakdownTotal;
  const shownBreakdownHover = isCumulativeBreakdown ? hoverCumCat : hoverCat;
  const breakdownMinRows = Math.max(usedSortedParts.length, cumulativeSortedParts.length);
  const handleBreakdownHover = (k: string | null) => {
    const bucket = k as OverviewBucketKey | null;
    if (isCumulativeBreakdown) {
      setHoverCumCat(bucket);
      return;
    }
    if (bucket !== null) setHoverBase(null);
    setHoverFree(false);
    setHoverCat(bucket);
  };

  const sortedModels = useMemo(
    () =>
      [...snap.models].sort((a, b) => {
        const aBilled = a.inputTokens + a.cacheReadTokens + a.outputTokens;
        const bBilled = b.inputTokens + b.cacheReadTokens + b.outputTokens;
        return bBilled - aBilled || b.turns - a.turns;
      }),
    [snap.models],
  );
  const modelShortNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of snap.models) {
      counts.set(m.shortName, (counts.get(m.shortName) || 0) + 1);
    }
    return counts;
  }, [snap.models]);

  const cumHitRate = s.sessionCacheHitRate ?? 0;
  const cumHit = (cumHitRate * 100).toFixed(1);
  const lastHit = ((s.latestCacheHitRate ?? 0) * 100).toFixed(1);
  const hitValueColor =
    cumHitRate >= 0.6 ? 'var(--ci-success-fg)' : cumHitRate >= 0.3 ? 'var(--ci-fg)' : 'var(--ci-warning-fg)';
  const coldNote = s.switchColdPrefillTokens > 0 ? ` · 冷启动 ~${fmtCompact(s.switchColdPrefillTokens)}` : '';
  const llmTimeShare =
    snap.timing.activeMs > 0 ? Math.round((snap.timing.llmMs / snap.timing.activeMs) * 100) : 0;

  return (
    <div className="ci-tab-stack">
      {showAlert && alertInfo ? (
        <div className={`ci-alert ${alertInfo.danger ? 'danger' : ''}`}>
          <span className="ci-alert-text">{alertInfo.text}</span>
          <div className="ci-alert-actions">
            {alertInfo.spikeSeq !== null ? (
              <button
                type="button"
                className="ci-ghost-btn"
                title="跳转到检视并自动筛选该步新增消耗明细"
                onClick={() => onJumpSpike(alertInfo.spikeSeq!)}
              >
                定位峰值
              </button>
            ) : null}
            <button
              type="button"
              className="ci-alert-close"
              title="忽略当前提醒（仍可在时间线「关键事件」中查看）"
              aria-label="忽略提醒"
              onClick={dismissCurrentAlert}
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      {/* 1. Hero: Active Context Progress Card + Embedded Collapsible 20x5 Distribution Grid */}
      <OverviewHeroCard
        conversationId={snap.conversationId}
        summary={s}
        currentSystemTokens={snap.current.system || 0}
        effectiveBudget={effectiveBudget}
        compactSource={compactSource}
        compactSamples={compactSamples}
        parts={parts}
        usedBreakdownTotal={usedBreakdownTotal}
        cacheGuard={cacheGuard}
        nowMs={nowMs}
        hoverCat={hoverCat}
        hoverFree={hoverFree}
        hoverBase={hoverBase}
        onHoverCat={setHoverCat}
        onHoverFree={setHoverFree}
        onHoverBase={setHoverBase}
        onJumpCategory={onJumpCategory}
        onOpenCacheGuard={onOpenCacheGuard}
        bucketLabel={BUCKET_LABEL}
        bucketShort={BUCKET_SHORT}
      />

      {/* 2. Concise 4-Tile KPI Scorecard */}
      <section className="ci-kpi-grid">
        <div
          className="ci-kpi-card"
          {...tip({
            head: `累计缓存命中率 · ${cumHit}%`,
            rows: [
              { label: '缓存命中读取', value: fmtCompact(s.sessionCacheReadTokens), color: 'var(--color-green-500)' },
              { label: '新输入', value: fmtCompact(s.sessionInputTokens), color: 'var(--color-blue-500)' },
              { label: '累计总输入', value: fmtCompact(s.sessionTotalPromptTokens) },
            ],
            foot: `最近一次请求命中 ${lastHit}%`,
          })}
        >
          <span className="ci-label-sm">累计缓存命中率</span>
          <span className="ci-kpi-val" style={{ color: hitValueColor }}>
            {cumHit}%
          </span>
          <span className="ci-kpi-sub">
            最近 {lastHit}%{coldNote}
          </span>
        </div>
        <div
          className="ci-kpi-card"
          {...tip({
            head: `活跃耗时 · ${snap.timing.activeMs > 0 ? fmtDuration(snap.timing.activeMs) : '0s'}`,
            rows: [
              { label: '模型推理', value: fmtDuration(snap.timing.llmMs), color: 'var(--color-blue-500)' },
              { label: '工具执行', value: fmtDuration(snap.timing.toolBusyMs), color: 'var(--color-teal-500)' },
              ...(snap.timing.overheadMs > 0
                ? [{ label: '调度开销', value: fmtDuration(snap.timing.overheadMs) }]
                : []),
            ],
            foot: snap.timing.tps > 0 ? `平均生成速度 ${snap.timing.tps.toFixed(0)} tok/s` : undefined,
          })}
        >
          <span className="ci-label-sm">活跃耗时</span>
          <span className="ci-kpi-val">
            {snap.timing.activeMs > 0 ? fmtDuration(snap.timing.activeMs) : '—'}
          </span>
          <span className="ci-kpi-sub">
            {snap.timing.tps > 0 ? `${snap.timing.tps.toFixed(0)} tok/s` : `共 ${fmtCompact(c.steps)} 次调用`}
            {llmTimeShare > 0 ? ` · 推理占 ${llmTimeShare}%` : ''}
          </span>
        </div>
        <div className="ci-kpi-card">
          <span className="ci-label-sm">请求 / 压缩</span>
          <span className="ci-kpi-val">
            {fmtCompact(c.steps)} / {fmtCompact(c.compactions)}
          </span>
          <span className="ci-kpi-sub">
            活跃 {fmtCompact(c.activeSteps)} 步 · {fmtCompact(c.turns)} 轮
          </span>
        </div>
        <div className="ci-kpi-card">
          <span className="ci-label-sm">工具调用</span>
          <span className="ci-kpi-val">
            {fmtCompact(c.toolCalls)}
            <span className="ci-kpi-unit">次</span>
          </span>
          <span className="ci-kpi-sub">
            读 {fmtCompact(c.fileReads)} · 写 {fmtCompact(c.fileWrites)} · 命令 {fmtCompact(c.commands)}
          </span>
        </div>
      </section>

      {/* 3. Session Cumulative Token Consumption Card (Input / Cache / Output breakdown) */}
      <SessionConsumptionCard conversationId={snap.conversationId} summary={s} />

      {/* 4. Multi-Model Breakdown (static card, unified 3-color composition bar) */}
      {s.isMultiModel && sortedModels.length > 1 ? (
        <section className="ci-card">
          <div className="ci-card-head">
            <h2 className="ci-card-title">多模型开销</h2>
            <span className="ci-card-sub">
              切换 {s.modelSwitches} 次
              {s.switchColdPrefillTokens > 0 ? ` · 冷启动 ~${fmtCompact(s.switchColdPrefillTokens)}` : ''}
            </span>
          </div>
          <div className="ci-models-body">
            {sortedModels.map((m) => {
              const billed = m.inputTokens + m.cacheReadTokens + m.outputTokens;
              const safeBilled = Math.max(1, billed);
              const hasPrompt = m.totalPromptTokens > 0;
              const hitText = hasPrompt ? fmtPct(m.cacheHitRate * 100) : '-';
              const isCur = m.model === s.model;
              const hasCollision = (modelShortNameCounts.get(m.shortName) || 0) > 1;
              const displayName = hasCollision && m.model !== m.shortName ? m.model : m.shortName;
              const thinking = m.thinkingTokens || 0;
              const safeOut = Math.max(1, m.outputTokens);
              const ioParts = [
                { key: 'input', label: '输入', value: m.inputTokens, color: 'var(--color-blue-500)' },
                { key: 'cache', label: 'Cache', value: m.cacheReadTokens, color: 'var(--color-green-500)' },
                { key: 'output', label: '输出', value: m.outputTokens, color: 'var(--color-amber-500)' },
              ];
              const modelTip: TipSpec = {
                head: displayName,
                rows: [
                  { label: '缓存命中率', value: hitText },
                  { label: '请求次数', value: m.turns > 0 ? `${fmtCompact(m.turns)} 次` : '压缩调用' },
                  ...(m.switchInCount > 0
                    ? [
                        {
                          label: '切入次数',
                          value: `${m.switchInCount} 次`,
                          ...(m.switchColdPrefillTokens > 0
                            ? { sub: `冷启动 ~${fmtCompact(m.switchColdPrefillTokens)}` }
                            : {}),
                        },
                      ]
                    : []),
                  ...(thinking > 0
                    ? [
                        {
                          label: '其中思考',
                          value: fmtCompact(thinking),
                          sub: `占输出 ${fmtPct((thinking / safeOut) * 100, 0)}`,
                        },
                      ]
                    : []),
                ],
              };
              return (
                <div key={m.model} className="ci-model-row" {...tip<HTMLDivElement>(modelTip)}>
                  <div className="ci-model-head">
                    <span className="ci-model-name">
                      <span className="ci-model-name-txt">{displayName}</span>
                      {isCur ? <span className="ci-tag-primary">当前</span> : null}
                    </span>
                    <strong className="ci-model-total">{fmtCompact(billed)}</strong>
                  </div>
                  <div className="ci-model-bar" role="img" aria-label={`${displayName} 输入、Cache 与输出占比条`}>
                    {ioParts
                      .filter((p) => p.value > 0)
                      .map((p) => (
                        <span
                          key={p.key}
                          style={{
                            flex: `${p.value} 1 0%`,
                            background: p.color,
                          }}
                        />
                      ))}
                  </div>
                  <div className="ci-io-legend">
                    {ioParts.map((p) => (
                      <span key={p.key} className="ci-io-item">
                        <i style={{ background: p.color }} />
                        <span>{p.label}</span>
                        <strong>{fmtCompact(p.value)}</strong>
                        <em>{fmtPct((p.value / safeBilled) * 100, 1)}</em>
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* 5. Context Category Breakdown Donut + Sorted Share List (Active Window / Session Cumulative Prompt) */}
      <section className="ci-card">
        <div className="ci-card-head ci-card-head-center">
          <h2 className="ci-card-title">上下文分类占比</h2>
          <div className="ci-seg" role="group" aria-label="上下文分类统计范围">
            <button
              type="button"
              className={`ci-seg-btn ${!isCumulativeBreakdown ? 'on' : ''}`}
              aria-pressed={!isCumulativeBreakdown}
              title="当前活跃窗口各分类占比（最近一次压缩至今）"
              onClick={() => switchBreakdownScope('active')}
            >
              当前
            </button>
            <button
              type="button"
              className={`ci-seg-btn ${isCumulativeBreakdown ? 'on' : ''}`}
              aria-pressed={isCumulativeBreakdown}
              title="全会话模型请求与压缩调用累计消耗的输入分类占比（输入 + Cache）"
              onClick={() => switchBreakdownScope('cumulative')}
            >
              累计
            </button>
          </div>
        </div>
        {shownBreakdownParts.length === 0 ? (
          <div
            className="ci-card-sub ci-donut-empty"
            style={
              breakdownMinRows > 0
                ? { minHeight: `${Math.max(104, breakdownMinRows * 21 - 2)}px` }
                : undefined
            }
          >
            {isCumulativeBreakdown ? '暂无历史请求累计分类数据' : '暂无活跃上下文分类数据'}
          </div>
        ) : (
          <div className="ci-donut-wrap">
            <div className="lc-donut-row">
              <Donut
                size={104}
                centerBold={
                  isCumulativeBreakdown
                    ? fmtCompact(cumulativeBreakdown.total)
                    : isEstimated
                      ? `~${fmtCompact(used)}`
                      : fmtCompact(used)
                }
                centerSub={
                  isCumulativeBreakdown
                    ? cumulativeBreakdown.requestCount > 0
                      ? `累计 · ${fmtCompact(cumulativeBreakdown.requestCount)} 次`
                      : '累计输入'
                    : isEstimated
                      ? '压缩后预估'
                      : '已用上下文'
                }
                slices={shownBreakdownParts.map((p) => ({
                  key: p.key,
                  color: p.color,
                  value: p.value,
                  label: bucketLabelOf(p.key),
                  shortLabel: bucketShortOf(p.key),
                  formatted: fmtCompact(p.value),
                }))}
                hoverKey={shownBreakdownHover}
                onHoverKey={handleBreakdownHover}
                onSelectKey={(k) => onJumpCategory(k as OverviewBucketKey, isCumulativeBreakdown ? 'all' : 'active')}
              />
              <SliceList
                total={shownBreakdownTotal}
                minRows={breakdownMinRows}
                hoverKey={shownBreakdownHover}
                onHoverKey={handleBreakdownHover}
                onSelectKey={(k) => onJumpCategory(k as OverviewBucketKey, isCumulativeBreakdown ? 'all' : 'active')}
                items={shownBreakdownParts.map((p) => ({
                  key: p.key,
                  label: bucketLabelOf(p.key),
                  color: p.color,
                  value: p.value,
                  formatted: fmtCompact(p.value),
                }))}
              />
            </div>
          </div>
        )}
      </section>

      {/* 6. Active Window Tracked Resources (Reordered: Rules -> Skills -> Checkpoints -> MCP -> Subagents -> Commands -> Files) */}
      <OverviewResourcesCard
        snap={snap}
        onJumpStep={onJumpStep}
        onJumpRule={onJumpRule}
        onFilterTool={onFilterTool}
        onOpenFleet={onOpenFleet}
        onToast={onToast}
      />
    </div>
  );
}
