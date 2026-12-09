import type { CSSProperties } from 'react';
import { useEffect, useMemo, useState } from 'react';
import type { CacheGuardSettings, ContextCategory, SessionSnapshot } from '../../shared/types.ts';
import { CACHE_GUARD_COLD_MIN_TOKENS } from '../../shared/cacheSurvival.ts';
import {
  accumulateRequestBreakdown,
  CATS,
  CONTEXT_SPIKE_THRESHOLD,
  defaultCompactionThreshold,
  distributeInteger,
  pressureColorOf,
} from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtPct } from '../../shared/format.ts';
import { OverviewResourcesCard, SCOPE_LABEL } from './OverviewResourcesCard.tsx';
import { Donut, SliceList } from './Primitives.tsx';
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

const GRID_COLS = 20;
const GRID_ROWS = 5;
const TOTAL_CELLS = GRID_COLS * GRID_ROWS;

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

const BUCKET_TAG: Record<OverviewBucketKey, string> = {
  system: '反推',
  rules: '估算',
  checkpoint: '精确',
  user: '归因',
  inject: '归因',
  skill: '归因',
  assistant: '归因',
  tool: '归因',
};

const RULES_COLOR = 'var(--cat-rules)';
const MODEL_PALETTE = ['#3b82f6', '#f59e0b', '#10b981', '#8b5cf6', '#ec4899'];

export function OverviewTab(props: {
  snap: SessionSnapshot;
  windowCap: number;
  cacheGuard: CacheGuardSettings;
  nowMs: number;
  onJumpStep: (stepIndex: number) => void;
  onJumpSpike: (stepIndex: number) => void;
  onJumpCategory: (cat: OverviewBucketKey, scope?: 'active' | 'all') => void;
  onJumpRule: (rulePath: string) => void;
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
  const [hoverIo, setHoverIo] = useState<string | null>(null);
  const [hoverSubSplit, setHoverSubSplit] = useState<'main' | 'sub' | null>(null);
  const [subUsageOpen, setSubUsageOpen] = useState(false);
  const [gridOpenConvId, setGridOpenConvId] = useState<string | null>(null);
  const [dismissedAlerts, setDismissedAlerts] = useState<Set<string>>(() => loadDismissedAlerts());
  const [modelsOpen, setModelsOpen] = useState(true);

  useEffect(() => {
    setGridOpenConvId((prev) => (prev === snap.conversationId ? prev : null));
    setBreakdownScope('active');
    setHoverCat(null);
    setHoverCumCat(null);
    setHoverFree(false);
    setHoverBase(null);
    setHoverIo(null);
    setHoverSubSplit(null);
    setSubUsageOpen(false);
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
  const remainToCompact = Math.max(0, effectiveBudget - used);
  const rawPct = (used / effectiveBudget) * 100;
  const barDenom = Math.max(used, effectiveBudget);

  const cacheGuardPill = useMemo(() => {
    const thresholdMin = cacheGuard.coldIdleMinutes;
    const thresholdMs = thresholdMin * 60_000;
    const coldMinLabel = fmtCompact(CACHE_GUARD_COLD_MIN_TOKENS);
    const lastAct = s.lastActivityTime || 0;
    const idleMs = lastAct > 0 ? Math.max(0, nowMs - lastAct) : 0;
    const idleMin = Math.floor(idleMs / 60_000);
    const idleLabel =
      idleMin < 60
        ? `${idleMin}m`
        : idleMin % 60 > 0
          ? `${Math.floor(idleMin / 60)}h${idleMin % 60}m`
          : `${Math.floor(idleMin / 60)}h`;

    if (s.parentConversationId) {
      return {
        tone: 'off' as const,
        label: '子代理不拦截',
        tipHead: '当前正在查看子代理会话',
        tipBody: '缓存提醒与冷缓存拦截仅作用于主会话，不会拦截子代理执行',
        tipFoot: '点击前往「洞察」查看缓存统计与配置 →',
      };
    }
    if (!cacheGuard.enabled) {
      return {
        tone: 'off' as const,
        label: cacheGuard.softReminders ? '冷拦截关' : '缓存提醒关',
        tipHead: cacheGuard.softReminders ? '冷缓存拦截已关闭（压缩提醒已开）' : '缓存提醒已关闭',
        tipBody: `开启冷缓存拦截后，空闲超 ${thresholdMin}m 且上下文 ≥ ${coldMinLabel} 时发前暂缓`,
        tipFoot: '点击前往「洞察」开启与配置 →',
      };
    }
    if (s.running) {
      return {
        tone: 'warm' as const,
        label: '缓存活跃',
        tipHead: `冷缓存拦截已开启（${thresholdMin}m）`,
        tipBody: '当前会话执行中，缓存保持活跃',
        tipFoot: '点击前往「洞察」配置与查看统计 →',
      };
    }
    if (isEstimated) {
      return {
        tone: 'warm' as const,
        label: '已压缩 · 可续聊',
        tipHead: '刚完成 /compact，适合继续对话',
        tipBody: `当前预估 ~${fmtCompact(used)}，旧上下文已清理，下轮将重建缓存且不拦截`,
        tipFoot: '点击前往「洞察」配置与查看统计 →',
      };
    }
    if (lastAct <= 0) {
      return {
        tone: 'warm' as const,
        label: '缓存提醒就绪',
        tipHead: `冷缓存拦截已开启（${thresholdMin}m）`,
        tipBody: '发送首条消息后开始计算空闲时长',
        tipFoot: '点击前往「洞察」配置与查看统计 →',
      };
    }
    if (idleMs > thresholdMs) {
      if (used >= CACHE_GUARD_COLD_MIN_TOKENS) {
        return {
          tone: 'cold' as const,
          label: `缓存已冷 ${idleLabel}`,
          tipHead: `缓存可能已失效（空闲 ${idleLabel} / 拦截线 ${thresholdMin}m）`,
          tipBody: `当前上下文 ${fmtCompact(used)} ≥ ${coldMinLabel}，下次发送将先暂缓并提示开新会话`,
          tipFoot: '点击前往「洞察」调整拦截线或查看统计 →',
        };
      }
      return {
        tone: 'idle' as const,
        label: `低占用 · 空闲 ${idleLabel}`,
        tipHead: `空闲已超拦截线（${idleLabel} / ${thresholdMin}m）`,
        tipBody: `当前上下文 ${fmtCompact(used)} < ${coldMinLabel}，重读开销低，可直接继续不拦截`,
        tipFoot: '点击前往「洞察」查看各时长有效存活 →',
      };
    }
    return {
      tone: 'warm' as const,
      label: `缓存热 ${idleLabel}`,
      tipHead: `缓存预计仍热（空闲 ${idleLabel} / 拦截线 ${thresholdMin}m）`,
      tipBody: '空闲未超拦截线，发送新消息可直接复用缓存',
      tipFoot: '点击前往「洞察」配置与查看统计 →',
    };
  }, [
    cacheGuard.enabled,
    cacheGuard.softReminders,
    cacheGuard.coldIdleMinutes,
    s.parentConversationId,
    s.lastActivityTime,
    s.running,
    nowMs,
    isEstimated,
    used,
  ]);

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
    () => accumulateRequestBreakdown(snap.requests, localRef?.rulesEstTokens || 0),
    [snap.requests, localRef?.rulesEstTokens],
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

  const gridCells = useMemo(() => {
    const filledCells = Math.min(TOTAL_CELLS, Math.round((used / effectiveBudget) * TOTAL_CELLS));
    const nonZero = parts.filter((p) => p.value > 0);
    const counts = distributeInteger(
      filledCells,
      nonZero.map((p) => p.value),
    );
    const cells: Array<{ key: OverviewBucketKey | 'free'; color: string; tipSpec: TipSpec }> = [];
    for (let i = 0; i < nonZero.length; i++) {
      const p = nonZero[i];
      const tipSpec: TipSpec = {
        head: BUCKET_LABEL[p.key],
        rows: [
          {
            label: '当前占用',
            value: fmtCompact(p.value),
            sub: fmtPct((p.value / effectiveBudget) * 100),
            color: p.color,
          },
        ],
        foot: '点击跳检视筛选该分类',
      };
      for (let k = 0; k < counts[i]; k++) {
        cells.push({ key: p.key, color: p.color, tipSpec });
      }
    }
    const freeTipSpec: TipSpec = {
      head: '距自动压缩余量',
      rows: [
        {
          label: '剩余空间',
          value: fmtCompact(remainToCompact),
          sub: fmtPct((remainToCompact / effectiveBudget) * 100),
        },
      ],
    };
    while (cells.length < TOTAL_CELLS) {
      cells.push({ key: 'free', color: '', tipSpec: freeTipSpec });
    }
    return cells;
  }, [parts, used, effectiveBudget, remainToCompact]);

  const gridOpen = gridOpenConvId === snap.conversationId;
  const hoveredPart = hoverCat ? parts.find((p) => p.key === hoverCat && p.value > 0) || null : null;

  const baseTokens = Math.max(0, snap.current.system || 0);
  const reclaimableTokens = Math.max(0, used - baseTokens);
  const barSegments = useMemo(
    () =>
      parts
        .filter((p) => p.value > 0)
        .map((p) => ({
          ...p,
          widthPct: Math.max(0.4, (p.value / barDenom) * 100),
        })),
    [parts, barDenom],
  );
  const baseLinePct = useMemo(() => {
    if (baseTokens <= 0) return 0;
    const sum = barSegments
      .filter((p) => p.key === 'system' || p.key === 'rules')
      .reduce((acc, p) => acc + p.widthPct, 0);
    const totalPct = barSegments.reduce((acc, p) => acc + p.widthPct, 0);
    return Math.min(100, totalPct > 100 ? (sum / totalPct) * 100 : sum);
  }, [barSegments, baseTokens]);
  const baseThresholdPct = (baseTokens / effectiveBudget) * 100;
  const isHoverBase = hoverBase !== null;
  const baseTipSpec: TipSpec | null =
    baseTokens > 0
      ? {
          head: `新会话起步 ~${fmtCompact(baseTokens)}`,
          note: `由系统底座与 Rules 构成，占压缩线 ${fmtPct(baseThresholdPct)}`,
          foot:
            reclaimableTokens > 0
              ? `现在换新会话预计可省 ~${fmtCompact(reclaimableTokens)}（不含交接稿）`
              : '当前基本只占固定底座',
        }
      : null;

  const cumHitRate = s.sessionCacheHitRate ?? 0;
  const cumHit = (cumHitRate * 100).toFixed(1);
  const lastHit = ((s.latestCacheHitRate ?? 0) * 100).toFixed(1);
  const hitValueColor =
    cumHitRate >= 0.6 ? 'var(--ci-success)' : cumHitRate >= 0.3 ? 'var(--ci-fg)' : 'var(--ci-warning)';
  const heroAccent = pressureColorOf(rawPct);
  const coldNote = s.switchColdPrefillTokens > 0 ? ` · 冷启动 ~${fmtCompact(s.switchColdPrefillTokens)}` : '';
  const thresholdTipSpec: TipSpec = {
    head: `压缩参考阈值 ~${fmtCompact(effectiveBudget)}`,
    note:
      compactSource === 'observed'
        ? `基于本机同模型 ${compactSamples} 次自动压缩实测中位数`
        : '基于当前模型默认自动压缩阈值估算',
  };

  const billedTotal = Math.max(1, s.totalBilledTokens || 0);
  const billedIoParts = [
    { key: 'input', label: '输入', detail: '新输入（未命中 Cache）', value: s.sessionInputTokens || 0, color: 'var(--color-blue-500)' },
    { key: 'cache', label: 'Cache', detail: 'Cache 命中读取', value: s.sessionCacheReadTokens || 0, color: 'var(--color-green-500)' },
    { key: 'output', label: '输出', detail: '模型生成输出', value: s.totalOutputTokens || 0, color: 'var(--color-amber-500)' },
  ];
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
      <section className="ci-card ci-card-hero" style={{ '--ci-hero-accent': heroAccent } as CSSProperties}>
        <div className="ci-progress-head">
          <div>
            <div className="ci-label-sm ci-label-row">
              <span>活跃上下文占用</span>
              {isEstimated ? (
                <span
                  className="ci-tag-est"
                  {...tip({
                    head: '压缩后预估',
                    note: '刚完成 /compact，尚未有下一次模型请求；当前按上轮系统底座 + 压缩摘要预估，下条消息后自动校准。',
                  })}
                >
                  压缩后预估
                </span>
              ) : null}
              {s.hasPendingTail && s.pendingTailEstTokens > 0 ? (
                <span
                  className="ci-tag-pending"
                  {...tip({
                    head: `待发送步骤 ~${fmtCompact(s.pendingTailEstTokens)}`,
                    note: '本地已有未送入模型的尾部步骤，将在下次模型请求时计入上下文。',
                  })}
                >
                  待发 ~{fmtCompact(s.pendingTailEstTokens)}
                </span>
              ) : null}
            </div>
            <div className="ci-usage-main">
              {isEstimated ? `~${fmtCompact(used)}` : fmtCompact(used)}{' '}
              <span className="ci-usage-cap ci-tip-dotted" {...tip(thresholdTipSpec)}>
                / ~{fmtCompact(effectiveBudget)}
              </span>
            </div>
          </div>
          <div className="ci-progress-right">
            <div className="ci-label-sm">压缩前已用</div>
            <div className="ci-usage-pct" style={{ color: heroAccent }}>
              {isEstimated ? `~${fmtPct(rawPct)}` : fmtPct(rawPct)}
            </div>
          </div>
        </div>

        <div className="ci-bar-wrap">
          <div
            className="ci-stacked-bar"
            role="group"
            aria-label="上下文分类占用条"
            onMouseLeave={() => {
              setHoverCat(null);
              setHoverFree(false);
            }}
          >
            {barSegments.map((p) => {
              const isBaseSeg = p.key === 'system' || p.key === 'rules';
              const dimmed =
                (hoverCat !== null && hoverCat !== p.key) ||
                hoverFree ||
                (isHoverBase && !isBaseSeg);
              const active = hoverCat === p.key || (isHoverBase && isBaseSeg);
              const segPct = (p.value / effectiveBudget) * 100;
              const segLabel = `${BUCKET_LABEL[p.key]}: ${fmtCompact(p.value)}（占压缩阈值 ${fmtPct(segPct)}）`;
              const segTip: TipSpec = {
                head: BUCKET_LABEL[p.key],
                rows: [
                  { label: '当前占用', value: fmtCompact(p.value), sub: fmtPct(segPct), color: p.color },
                  {
                    label: '占已用比例',
                    value: fmtPct(usedBreakdownTotal > 0 ? (p.value / usedBreakdownTotal) * 100 : 0),
                  },
                ],
                foot: '点击跳检视筛选该分类',
              };
              return (
                <button
                  key={p.key}
                  type="button"
                  className={`ci-bar-seg ${dimmed ? 'dim' : ''} ${active ? 'on' : ''}`}
                  style={{ width: `${p.widthPct.toFixed(3)}%`, background: p.color }}
                  aria-label={segLabel}
                  {...tip<HTMLButtonElement>(segTip, {
                    onMouseEnter: () => {
                      setHoverFree(false);
                      setHoverBase(null);
                      setHoverCat(p.key);
                    },
                  })}
                  onClick={() => onJumpCategory(p.key)}
                />
              );
            })}
            {remainToCompact > 0 ? (
              <span
                className={`ci-bar-free ${hoverFree ? 'on' : ''}`}
                {...tip<HTMLSpanElement>(
                  {
                    head: '距自动压缩余量',
                    rows: [
                      {
                        label: '剩余空间',
                        value: fmtCompact(remainToCompact),
                        sub: fmtPct((remainToCompact / effectiveBudget) * 100),
                      },
                    ],
                  },
                  {
                    onMouseEnter: () => {
                      setHoverCat(null);
                      setHoverBase(null);
                      setHoverFree(true);
                    },
                  },
                )}
              />
            ) : null}
          </div>
          {baseTokens > 0 ? (
            <button
              type="button"
              className={`ci-base-marker ${isHoverBase ? 'on' : ''}`}
              style={{ left: `${baseLinePct.toFixed(3)}%` }}
              aria-label={`新会话起步约 ${fmtCompact(baseTokens)}，换新会话预计可省约 ${fmtCompact(reclaimableTokens)}`}
              {...tip<HTMLButtonElement>(baseTipSpec, {
                onMouseEnter: () => {
                  setHoverCat(null);
                  setHoverFree(false);
                  setHoverBase('line');
                },
                onMouseLeave: () => setHoverBase((prev) => (prev === 'line' ? null : prev)),
                onFocus: (e) => {
                  if (!e.currentTarget.matches(':focus-visible')) return;
                  setHoverCat(null);
                  setHoverFree(false);
                  setHoverBase('line');
                },
                onBlur: () => setHoverBase((prev) => (prev === 'line' ? null : prev)),
              })}
              onClick={() => onJumpCategory('system')}
            />
          ) : null}
        </div>

        <div className="ci-progress-sub">
          {hoveredPart ? (
            <>
              <span className="ci-hover-readout" title={BUCKET_LABEL[hoveredPart.key]}>
                <span className="ci-dot" style={{ background: hoveredPart.color }} />
                <strong>{BUCKET_SHORT[hoveredPart.key]}</strong>
                <span className="ci-hover-val">{fmtCompact(hoveredPart.value)}</span>
              </span>
              <span>
                占阈值 {fmtPct((hoveredPart.value / effectiveBudget) * 100)} · 已用{' '}
                {fmtPct(usedBreakdownTotal > 0 ? (hoveredPart.value / usedBreakdownTotal) * 100 : 0)}
              </span>
            </>
          ) : hoverFree && remainToCompact > 0 ? (
            <>
              <span className="ci-hover-readout">
                <span className="ci-dot free" />
                <strong>压缩余量</strong>
                <span className="ci-hover-val">{fmtCompact(remainToCompact)}</span>
              </span>
              <span>占阈值 {fmtPct((remainToCompact / effectiveBudget) * 100)}</span>
            </>
          ) : (
            <>
              {hoverBase === 'line' && baseTokens > 0 ? (
                <span className="ci-hover-readout">
                  <span className="ci-dot" style={{ background: CATS[0].color }} />
                  <strong>{reclaimableTokens > 0 ? `换新可省 ~${fmtCompact(reclaimableTokens)}` : '仅占固定底座'}</strong>
                  <span className="ci-hover-val">({fmtPct(baseThresholdPct)})</span>
                </span>
              ) : remainToCompact > 0 ? (
                <span className="ci-progress-status">
                  距自动压缩约 <strong>{isEstimated ? '~' : ''}{fmtCompact(remainToCompact)}</strong>
                </span>
              ) : isEstimated ? (
                <span
                  className="ci-progress-status"
                  style={{ color: 'var(--ci-fg-2)', fontWeight: 500 }}
                  {...tip({
                    head: '压缩后预估已近阈值',
                    note: `参考阈值约 ~${fmtCompact(effectiveBudget)}，待下次模型请求返回后校准。`,
                  })}
                >
                  压缩后预估已近阈值 · 下次请求后校准
                </span>
              ) : (
                <span
                  className="ci-progress-status"
                  style={{ color: 'var(--ci-warning)', fontWeight: 500 }}
                  {...tip({
                    head: '已达参考压缩阈值',
                    note: `参考阈值约 ~${fmtCompact(effectiveBudget)}，建议提前 /compact 释放上下文。`,
                  })}
                >
                  已达压缩阈值 · 建议 /compact
                </span>
              )}
              {baseTokens > 0 ? (
                <div className="ci-base-stat-wrap">
                  <button
                    type="button"
                    className={`ci-base-stat ${isHoverBase ? 'on' : ''}`}
                    aria-describedby="ci-base-tip"
                    onMouseEnter={() => {
                      setHoverCat(null);
                      setHoverFree(false);
                      setHoverBase('stat');
                    }}
                    onMouseLeave={() => setHoverBase((prev) => (prev === 'stat' ? null : prev))}
                    onFocus={(e) => {
                      if (!e.currentTarget.matches(':focus-visible')) return;
                      setHoverCat(null);
                      setHoverFree(false);
                      setHoverBase('stat');
                    }}
                    onBlur={() => setHoverBase((prev) => (prev === 'stat' ? null : prev))}
                    onClick={() => onJumpCategory('system')}
                  >
                    <span className="ci-base-tri" aria-hidden="true" />
                    <span>新会话起步</span>
                    <strong>~{fmtCompact(baseTokens)}</strong>
                  </button>
                  <div id="ci-base-tip" className="ci-base-popover" role="tooltip">
                    <div className="ci-cg-pop-head">
                      新会话起步约 {fmtCompact(baseTokens)}（占压缩线 {fmtPct(baseThresholdPct)}）
                    </div>
                    <div className="ci-cg-pop-body">
                      游标左侧由系统提示、工具定义与本地 Rules 构成，新开会话也会固定占用这部分窗口。
                    </div>
                    <div className="ci-cg-pop-foot">
                      {reclaimableTokens > 0
                        ? `现在换新会话预计可省 ~${fmtCompact(reclaimableTokens)}（不含交接稿）`
                        : '当前基本只占固定底座，暂无需换新会话'}
                    </div>
                  </div>
                </div>
              ) : (
                <span className="ci-tip-dotted" {...tip(thresholdTipSpec)}>
                  压缩阈值 ~{fmtCompact(effectiveBudget)}
                </span>
              )}
            </>
          )}
        </div>

        <div className="ci-hero-foot">
          <button
            type="button"
            className={`ci-hero-toggle ${gridOpen ? 'open' : ''}`}
            aria-expanded={gridOpen}
            onClick={() => setGridOpenConvId(gridOpen ? null : snap.conversationId)}
          >
            <span>{gridOpen ? '收起网格' : '分布网格'}</span>
            <span className="ci-hero-toggle-caret" aria-hidden="true">
              {gridOpen ? '▴' : '▾'}
            </span>
          </button>

          <div className="ci-cg-pill-wrap">
            <button
              type="button"
              className={`ci-cg-pill tone-${cacheGuardPill.tone}`}
              aria-describedby="ci-cg-tip"
              onClick={onOpenCacheGuard}
            >
              <span className={`ci-cg-dot tone-${cacheGuardPill.tone}`} aria-hidden="true" />
              <span>{cacheGuardPill.label}</span>
              <span className="ci-cg-arrow" aria-hidden="true">›</span>
            </button>
            <div id="ci-cg-tip" className="ci-cg-popover" role="tooltip">
              <div className="ci-cg-pop-head">{cacheGuardPill.tipHead}</div>
              <div className="ci-cg-pop-body">{cacheGuardPill.tipBody}</div>
              <div className="ci-cg-pop-foot">{cacheGuardPill.tipFoot}</div>
            </div>
          </div>
        </div>

        {gridOpen ? (
          <div className="ci-hero-grid-drawer">
            <div className="ci-hero-grid-meta">
              <span className="ci-card-sub">
                20×5 · 每格 ≈ {fmtCompact(Math.round(effectiveBudget / TOTAL_CELLS))} (1%)
              </span>
            </div>
            <div
              className="ci-ctx-grid"
              role="img"
              aria-label="20x5 上下文分类分布网格"
              onMouseLeave={() => {
                setHoverCat(null);
                setHoverFree(false);
              }}
            >
              {gridCells.map((cell, idx) => {
                const isFilled = cell.key !== 'free';
                const isDim = isFilled
                  ? (hoverCat !== null && cell.key !== hoverCat) || hoverFree
                  : hoverCat !== null;
                const isOn = isFilled ? hoverCat === cell.key : hoverFree;
                return (
                    <span
                      key={idx}
                      className={`ci-grid-cell ${isFilled ? 'filled' : ''} ${isDim ? 'dim' : ''} ${isOn ? 'on' : ''}`}
                      style={isFilled ? { background: cell.color } : undefined}
                      {...tip<HTMLSpanElement>(cell.tipSpec, {
                        onMouseEnter: () => {
                          setHoverBase(null);
                          if (isFilled) {
                            setHoverFree(false);
                            setHoverCat(cell.key as OverviewBucketKey);
                          } else {
                            setHoverCat(null);
                            setHoverFree(true);
                          }
                        },
                      })}
                      onClick={() => isFilled && onJumpCategory(cell.key as OverviewBucketKey)}
                    />
                );
              })}
            </div>
            <div
              className="ci-legend-row"
              onMouseLeave={() => {
                setHoverCat(null);
                setHoverFree(false);
              }}
            >
              {parts
                .filter((p) => p.value > 0)
                .map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    className={`ci-legend-item ${hoverCat === p.key ? 'on' : ''}`}
                    {...tip<HTMLButtonElement>(
                      {
                        head: BUCKET_LABEL[p.key],
                        rows: [
                          {
                            label: '当前占用',
                            value: fmtCompact(p.value),
                            sub: fmtPct((p.value / effectiveBudget) * 100),
                            color: p.color,
                          },
                        ],
                        foot: '点击跳检视筛选该分类',
                      },
                      {
                        onMouseEnter: () => {
                          setHoverBase(null);
                          setHoverFree(false);
                          setHoverCat(p.key);
                        },
                      },
                    )}
                    onClick={() => onJumpCategory(p.key)}
                  >
                    <span className="ci-dot" style={{ background: p.color }} />
                    <span>
                      {BUCKET_SHORT[p.key]} ({fmtCompact(p.value)})
                    </span>
                  </button>
                ))}
              {remainToCompact > 0 ? (
                <span
                  className={`ci-legend-item ${hoverFree ? 'on' : ''}`}
                  {...tip<HTMLSpanElement>(
                    {
                      head: '距自动压缩余量',
                      rows: [
                        {
                          label: '剩余空间',
                          value: fmtCompact(remainToCompact),
                          sub: fmtPct((remainToCompact / effectiveBudget) * 100),
                        },
                      ],
                    },
                    {
                      onMouseEnter: () => {
                        setHoverBase(null);
                        setHoverCat(null);
                        setHoverFree(true);
                      },
                    },
                  )}
                >
                  <span className="ci-dot free" />
                  <span>距压缩余量 ({fmtCompact(remainToCompact)})</span>
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
      </section>

      {/* 2. Concise 4-Tile KPI Scorecard */}
      <section className="ci-kpi-grid">
        <div
          className="ci-kpi-card"
          {...tip({
            head: `累计 Cache 命中率 · ${cumHit}%`,
            rows: [
              { label: 'Cache 命中读取', value: fmtCompact(s.sessionCacheReadTokens), color: 'var(--color-green-500)' },
              { label: '未命中新输入', value: fmtCompact(s.sessionInputTokens), color: 'var(--color-blue-500)' },
              { label: '累计总输入', value: fmtCompact(s.sessionTotalPromptTokens) },
            ],
            foot: `最近一次请求命中 ${lastHit}%`,
          })}
        >
          <span className="ci-label-sm">累计 Cache 命中率</span>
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
        <div
          className="ci-kpi-card"
          {...tip({
            head: '请求与步骤统计',
            rows: [
              { label: '模型请求', value: `${fmtCompact(c.steps)} 次` },
              { label: '自动压缩', value: `${c.compactions} 次` },
              { label: '活跃 / 总步骤', value: `${fmtCompact(c.activeSteps)} / ${fmtCompact(c.totalSteps)}` },
              { label: '用户轮数', value: `${fmtCompact(c.turns)} 轮` },
            ],
          })}
        >
          <span className="ci-label-sm">请求 / 压缩</span>
          <span className="ci-kpi-val">
            {fmtCompact(c.steps)} / {fmtCompact(c.compactions)}
          </span>
          <span className="ci-kpi-sub">
            活跃 {fmtCompact(c.activeSteps)} 步 · {fmtCompact(c.turns)} 轮
          </span>
        </div>
        <div
          className="ci-kpi-card"
          {...tip({
            head: `工具调用 · ${fmtCompact(c.toolCalls)} 次`,
            rows: [
              { label: '读文件', value: `${fmtCompact(c.fileReads)} 次` },
              { label: '写文件', value: `${fmtCompact(c.fileWrites)} 次` },
              { label: '搜索', value: `${fmtCompact(c.fileSearches)} 次` },
              { label: '终端命令', value: `${fmtCompact(c.commands)} 次` },
            ],
          })}
        >
          <span className="ci-label-sm">工具调用</span>
          <span className="ci-kpi-val">{fmtCompact(c.toolCalls)} 次</span>
          <span className="ci-kpi-sub">
            读 {fmtCompact(c.fileReads)} · 写 {fmtCompact(c.fileWrites)} · 命令 {fmtCompact(c.commands)}
          </span>
        </div>
      </section>

      {/* 3. Context Category Breakdown Donut + Sorted Share List (Active Window / Session Cumulative Prompt) */}
      <section className="ci-card">
        <div className="ci-card-head ci-card-head-center">
          <div className="ci-card-head-stack">
            <h2 className="ci-card-title">上下文分类占比</h2>
            <span
              className="ci-card-sub ci-card-sub-ellipsis"
              {...tip({
                head: isCumulativeBreakdown ? '全会话累计输入分类' : '当前活跃窗口分类',
                note: isCumulativeBreakdown
                  ? `统计全会话 ${fmtCompact(cumulativeBreakdown.requestCount)} 次请求的输入累加（共 ${fmtCompact(cumulativeBreakdown.total)}${c.compactions > 0 ? `，含 ${c.compactions} 次压缩前历史` : ''}；不含生成输出）。`
                  : isEstimated
                    ? `当前窗口压缩后预估合计约 ${fmtCompact(used)}。`
                    : `当前活跃窗口已用合计 ${fmtCompact(used)}。`,
                foot: '点击扇区或条目跳检视',
              })}
            >
              {isCumulativeBreakdown
                ? cumulativeBreakdown.requestCount > 0
                  ? `累计输入 · ${fmtCompact(cumulativeBreakdown.total)} · ${fmtCompact(cumulativeBreakdown.requestCount)} 次`
                  : '累计输入 · 暂无请求'
                : `当前窗口 · ${isEstimated ? `预估 ~${fmtCompact(used)}` : `合计 ${fmtCompact(used)}`}`}
            </span>
          </div>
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
              title="全会话每次模型请求累计消耗的输入分类占比（输入 + Cache）"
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
                centerSub={isCumulativeBreakdown ? '累计输入' : isEstimated ? '压缩后预估' : '已用上下文'}
                slices={shownBreakdownParts.map((p) => ({
                  key: p.key,
                  color: p.color,
                  value: p.value,
                  label: BUCKET_LABEL[p.key],
                  shortLabel: BUCKET_SHORT[p.key],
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
                items={shownBreakdownParts.map((p) => {
                  const aPct = shownBreakdownTotal > 0 ? (p.value / shownBreakdownTotal) * 100 : 0;
                  const bPct = (p.value / effectiveBudget) * 100;
                  const actionHint =
                    p.key === 'system'
                      ? rulesList.length > 0
                        ? '点击查看本地 Rules'
                        : '反推估算基线'
                      : isCumulativeBreakdown
                        ? '点击跳检视（全会话）'
                        : '点击跳检视';
                  return {
                    key: p.key,
                    label: BUCKET_LABEL[p.key],
                    color: p.color,
                    value: p.value,
                    formatted: fmtCompact(p.value),
                    tip: {
                      head: `${BUCKET_LABEL[p.key]} · ${BUCKET_TAG[p.key]}`,
                      rows: [
                        {
                          label: isCumulativeBreakdown ? '累计输入' : '当前占用',
                          value: fmtCompact(p.value),
                          sub: fmtPct(aPct),
                          color: p.color,
                        },
                        ...(!isCumulativeBreakdown
                          ? [{ label: '占压缩阈值', value: fmtPct(bPct) }]
                          : [{ label: '累计请求数', value: `${fmtCompact(cumulativeBreakdown.requestCount)} 次` }]),
                      ],
                      foot: actionHint,
                    },
                  };
                })}
              />
            </div>
          </div>
        )}
      </section>

      {/* 4. Session Cumulative Token Consumption Card (Input / Cache / Output breakdown) */}
      <section className="ci-card">
        <div className="ci-card-head">
          <h2 className="ci-card-title">会话累计消耗</h2>
          <div
            className="ci-usage-main"
            {...tip({
              head: `主会话累计消耗 · ${fmtCompact(s.totalBilledTokens)}`,
              rows: billedIoParts.map((p) => ({
                label: p.detail,
                value: fmtCompact(p.value),
                sub: fmtPct((p.value / billedTotal) * 100),
                color: p.color,
              })),
              foot: `缓存命中率 ${cumHit}%`,
            })}
          >
            {fmtCompact(s.totalBilledTokens)}
          </div>
        </div>

        <div
          className="ci-io-bar"
          role="img"
          aria-label="会话输入输出 Token 占比条"
          onMouseLeave={() => setHoverIo(null)}
        >
          {billedIoParts
            .filter((p) => p.value > 0)
            .map((p) => (
              <span
                key={p.key}
                className={hoverIo !== null && hoverIo !== p.key ? 'dim' : hoverIo === p.key ? 'on' : ''}
                style={{
                  width: `${Math.max(0.8, (p.value / billedTotal) * 100).toFixed(2)}%`,
                  background: p.color,
                }}
                {...tip<HTMLSpanElement>(
                  {
                    head: p.detail,
                    rows: [
                      {
                        label: '主会话消耗',
                        value: fmtCompact(p.value),
                        sub: fmtPct((p.value / billedTotal) * 100),
                        color: p.color,
                      },
                    ],
                  },
                  { onMouseEnter: () => setHoverIo(p.key) },
                )}
              />
            ))}
        </div>

        <div className="ci-io-legend" onMouseLeave={() => setHoverIo(null)}>
          {billedIoParts.map((p) => {
            const on = hoverIo === p.key;
            const dim = hoverIo !== null && hoverIo !== p.key;
            return (
              <span
                key={p.key}
                className={`ci-io-item ${on ? 'on' : ''} ${dim ? 'dim' : ''}`}
                {...tip<HTMLSpanElement>(
                  {
                    head: p.detail,
                    rows: [
                      {
                        label: '主会话消耗',
                        value: fmtCompact(p.value),
                        sub: fmtPct((p.value / billedTotal) * 100),
                        color: p.color,
                      },
                    ],
                  },
                  { onMouseEnter: () => setHoverIo(p.key) },
                )}
              >
                <i style={{ background: p.color }} />
                <span>{p.label}</span>
                <strong>{fmtCompact(p.value)}</strong>
                <em>{fmtPct((p.value / billedTotal) * 100, 1)}</em>
              </span>
            );
          })}
        </div>

        {!s.parentConversationId && s.subagentUsage && s.subagentUsage.count > 0 && s.subagentUsage.billedTokens > 0 ? (() => {
          const su = s.subagentUsage;
          const mainBilled = s.totalBilledTokens || 0;
          const subBilled = su.billedTokens;
          const combined = mainBilled + subBilled;
          const combinedSafe = Math.max(1, combined);
          const mainPct = (mainBilled / combinedSafe) * 100;
          const subPct = (subBilled / combinedSafe) * 100;
          const subSafe = Math.max(1, subBilled);
          const subPrompt = su.inputTokens + su.cacheReadTokens;
          const subHitPct = subPrompt > 0 ? (su.cacheReadTokens / subPrompt) * 100 : 0;
          const maxSub = Math.max(1, su.items[0]?.billedTokens || 1);
          const mainSplitTip: TipSpec = {
            head: `主会话 · ${fmtCompact(mainBilled)} (${fmtPct(mainPct, 1)})`,
            rows: billedIoParts.map((p) => ({
              label: p.label,
              value: fmtCompact(p.value),
              sub: fmtPct((p.value / billedTotal) * 100),
              color: p.color,
            })),
            foot: `缓存命中率 ${cumHit}%`,
          };
          const subSplitTip: TipSpec = {
            head: `${su.count} 个子代理 · ${fmtCompact(subBilled)} (${fmtPct(subPct, 1)})`,
            rows: [
              {
                label: '新输入',
                value: fmtCompact(su.inputTokens),
                sub: fmtPct((su.inputTokens / subSafe) * 100),
                color: 'var(--color-blue-500)',
              },
              {
                label: 'Cache 读取',
                value: fmtCompact(su.cacheReadTokens),
                sub: fmtPct((su.cacheReadTokens / subSafe) * 100),
                color: 'var(--color-green-500)',
              },
              {
                label: '生成输出',
                value: fmtCompact(su.outputTokens),
                sub: fmtPct((su.outputTokens / subSafe) * 100),
                color: 'var(--color-amber-500)',
              },
            ],
            foot: `子代理缓存命中率 ${fmtPct(subHitPct)}`,
          };
          return (
            <div className="ci-subusage">
              <div className="ci-subusage-head">
                <div
                  className="ci-subusage-title"
                  {...tip({
                    head: `含子代理合计 · ${fmtCompact(combined)}`,
                    rows: [
                      {
                        label: '主会话',
                        value: fmtCompact(mainBilled),
                        sub: fmtPct(mainPct, 1),
                        color: 'var(--color-slate-500)',
                      },
                      {
                        label: `${su.count} 个子代理`,
                        value: fmtCompact(subBilled),
                        sub: fmtPct(subPct, 1),
                        color: 'var(--color-violet-500)',
                      },
                    ],
                  })}
                >
                  <span>含子代理合计</span>
                  <strong>{fmtCompact(combined)}</strong>
                </div>
                <button
                  type="button"
                  className="ci-subusage-btn"
                  aria-expanded={subUsageOpen}
                  onClick={() => setSubUsageOpen((v) => !v)}
                >
                  明细 {subUsageOpen ? '▴' : '▾'}
                </button>
              </div>

              <div
                className="ci-io-bar ci-subusage-bar"
                role="img"
                aria-label="主会话与子代理 Token 对比条"
                onMouseLeave={() => setHoverSubSplit(null)}
              >
                {mainBilled > 0 ? (
                  <span
                    className={hoverSubSplit === 'sub' ? 'dim' : hoverSubSplit === 'main' ? 'on' : ''}
                    style={{ width: `${Math.max(0.8, mainPct).toFixed(2)}%`, background: 'var(--color-slate-500)' }}
                    {...tip<HTMLSpanElement>(mainSplitTip, { onMouseEnter: () => setHoverSubSplit('main') })}
                  />
                ) : null}
                <span
                  className={hoverSubSplit === 'main' ? 'dim' : hoverSubSplit === 'sub' ? 'on' : ''}
                  style={{ width: `${Math.max(0.8, subPct).toFixed(2)}%`, background: 'var(--color-violet-500)' }}
                  {...tip<HTMLSpanElement>(subSplitTip, { onMouseEnter: () => setHoverSubSplit('sub') })}
                />
              </div>

              <div className="ci-io-legend" onMouseLeave={() => setHoverSubSplit(null)}>
                <span
                  className={`ci-io-item ${hoverSubSplit === 'main' ? 'on' : ''} ${hoverSubSplit === 'sub' ? 'dim' : ''}`}
                  {...tip<HTMLSpanElement>(mainSplitTip, { onMouseEnter: () => setHoverSubSplit('main') })}
                >
                  <i style={{ background: 'var(--color-slate-500)' }} />
                  <span>主会话</span>
                  <strong>{fmtCompact(mainBilled)}</strong>
                  <em>{fmtPct(mainPct, 1)}</em>
                </span>
                <span
                  className={`ci-io-item ${hoverSubSplit === 'sub' ? 'on' : ''} ${hoverSubSplit === 'main' ? 'dim' : ''}`}
                  {...tip<HTMLSpanElement>(subSplitTip, { onMouseEnter: () => setHoverSubSplit('sub') })}
                >
                  <i style={{ background: 'var(--color-violet-500)' }} />
                  <span>{su.count} 子代理</span>
                  <strong>{fmtCompact(subBilled)}</strong>
                  <em>{fmtPct(subPct, 1)}</em>
                </span>
              </div>

              {subUsageOpen ? (
                <div className="ci-subusage-list">
                  {su.items.map((it) => {
                    const barPct = Math.max(4, (it.billedTokens / maxSub) * 100);
                    const itSafe = Math.max(1, it.billedTokens);
                    const itPrompt = it.inputTokens + it.cacheReadTokens;
                    const itHitPct = itPrompt > 0 ? (it.cacheReadTokens / itPrompt) * 100 : 0;
                    const itParts = [
                      { key: 'input', value: it.inputTokens, color: 'var(--color-blue-500)' },
                      { key: 'cache', value: it.cacheReadTokens, color: 'var(--color-green-500)' },
                      { key: 'output', value: it.outputTokens, color: 'var(--color-amber-500)' },
                    ];
                    const rowTip: TipSpec = {
                      head: `${it.label}${it.shortModel ? ` · ${it.shortModel}` : ''}`,
                      rows: [
                        {
                          label: '新输入',
                          value: fmtCompact(it.inputTokens),
                          sub: fmtPct((it.inputTokens / itSafe) * 100),
                          color: 'var(--color-blue-500)',
                        },
                        {
                          label: 'Cache 读取',
                          value: fmtCompact(it.cacheReadTokens),
                          sub: fmtPct((it.cacheReadTokens / itSafe) * 100),
                          color: 'var(--color-green-500)',
                        },
                        {
                          label: '生成输出',
                          value: fmtCompact(it.outputTokens),
                          sub: fmtPct((it.outputTokens / itSafe) * 100),
                          color: 'var(--color-amber-500)',
                        },
                      ],
                      foot: it.deleted
                        ? `缓存命中率 ${fmtPct(itHitPct)} · 历史账本（transcript 已删）`
                        : `缓存命中率 ${fmtPct(itHitPct)}`,
                    };
                    return (
                      <div key={it.id} className="ci-subusage-row" {...tip<HTMLDivElement>(rowTip)}>
                        <div className="ci-subusage-row-top">
                          <span className="ci-subusage-name">{it.label}</span>
                          {it.shortModel ? <span className="ci-subusage-model">{it.shortModel}</span> : null}
                          {it.deleted ? <span className="ci-subusage-tag">已删</span> : null}
                          <span className="ci-subusage-val">{fmtCompact(it.billedTokens)}</span>
                        </div>
                        <div className="ci-subusage-meter">
                          <span className="ci-subusage-meter-fill" style={{ width: `${barPct.toFixed(1)}%` }}>
                            {itParts
                              .filter((p) => p.value > 0)
                              .map((p) => (
                                <span
                                  key={p.key}
                                  style={{
                                    width: `${Math.max(1, (p.value / itSafe) * 100).toFixed(2)}%`,
                                    background: p.color,
                                  }}
                                />
                              ))}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })() : null}
      </section>

      {/* 5. Multi-Model Orchestrator Comparison (collapsible) */}
      {s.isMultiModel && snap.models.length > 1 ? (
        <section className="ci-card">
          <button
            type="button"
            className="ci-fold-head"
            aria-expanded={modelsOpen}
            onClick={() => setModelsOpen((v) => !v)}
          >
            <span className={`ci-chevron ${modelsOpen ? 'open' : ''}`}>▸</span>
            <h2 className="ci-card-title">多模型开销对比 (Orchestrator)</h2>
            <span className="spacer" />
            <span className="ci-card-sub">
              切换 {s.modelSwitches} 次 · 冷启动 ~{fmtCompact(s.switchColdPrefillTokens)}
            </span>
          </button>
          {modelsOpen ? (
            <div className="ci-models-body">
              {snap.models.map((m, idx) => {
                const color = MODEL_PALETTE[idx % MODEL_PALETTE.length];
                const hitPct = (m.cacheHitRate * 100).toFixed(1);
                const isCur = m.model === s.model;
                return (
                  <div key={m.model} className="ci-model-row">
                    <div className="ci-model-head">
                      <span className="ci-model-name" title={m.model}>
                        <span className="ci-dot round" style={{ background: color }} />
                        <span>{m.shortName}</span>
                        {isCur ? <span className="ci-tag-primary">当前</span> : null}
                      </span>
                      <span>
                        缓存命中 <strong>{hitPct}%</strong> · {m.turns} 次请求
                      </span>
                    </div>
                    <div className="ci-model-hit-row">
                      <div className="ci-model-hit-bar">
                        <div
                          className="ci-model-hit-fill"
                          style={{ width: `${Math.min(100, m.cacheHitRate * 100).toFixed(1)}%`, background: color }}
                        />
                      </div>
                      <span className="ci-card-sub">
                        {fmtCompact(m.cacheReadTokens)} / {fmtCompact(m.totalPromptTokens)}
                      </span>
                    </div>
                    <div className="ci-model-stats">
                      <span>
                        最新上下文: <strong>{fmtCompact(m.latestPromptTokens)}</strong>
                      </span>
                      <span>
                        未命中缓存: <strong>{fmtCompact(m.inputTokens)}</strong>
                      </span>
                      <span>
                        输出: <strong>{fmtCompact(m.outputTokens)}</strong>
                      </span>
                      {m.switchInCount > 0 ? (
                        <span>
                          切入 {m.switchInCount} 次 · 冷启动 ~<strong>{fmtCompact(m.switchColdPrefillTokens)}</strong>
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* 6. Active Window Tracked Resources (Reordered: Rules -> Skills -> Checkpoints -> MCP -> Subagents -> Commands -> Files) */}
      <OverviewResourcesCard
        snap={snap}
        onJumpStep={onJumpStep}
        onJumpCategory={onJumpCategory}
        onJumpRule={onJumpRule}
        onOpenFleet={onOpenFleet}
        onToast={onToast}
      />
    </div>
  );
}
