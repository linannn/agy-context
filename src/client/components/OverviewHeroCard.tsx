import type { CSSProperties, Dispatch, SetStateAction } from 'react';
import { useEffect, useMemo, useState } from 'react';
import type { CacheGuardSettings, SessionSummary } from '../../shared/types.ts';
import { CACHE_GUARD_COLD_MIN_TOKENS } from '../../shared/cacheSurvival.ts';
import { CATS, distributeInteger, pressureColorOf } from '../../shared/categories.ts';
import { fmtCompact, fmtPct } from '../../shared/format.ts';
import type { OverviewBucketKey } from './OverviewTab.tsx';
import { type TipSpec, useTip } from './Tooltip.tsx';

const GRID_COLS = 20;
const GRID_ROWS = 5;
const TOTAL_CELLS = GRID_COLS * GRID_ROWS;

export interface OverviewHeroPart {
  key: OverviewBucketKey;
  color: string;
  value: number;
}

export function OverviewHeroCard(props: {
  conversationId: string;
  summary: SessionSummary;
  currentSystemTokens: number;
  effectiveBudget: number;
  compactSource: string;
  compactSamples: number;
  parts: readonly OverviewHeroPart[];
  usedBreakdownTotal: number;
  cacheGuard: CacheGuardSettings;
  nowMs: number;
  hoverCat: OverviewBucketKey | null;
  hoverFree: boolean;
  hoverBase: 'line' | 'stat' | null;
  onHoverCat: (cat: OverviewBucketKey | null) => void;
  onHoverFree: (free: boolean) => void;
  onHoverBase: Dispatch<SetStateAction<'line' | 'stat' | null>>;
  onJumpCategory: (cat: OverviewBucketKey, scope?: 'active' | 'all') => void;
  onOpenCacheGuard: () => void;
  bucketLabel: Record<OverviewBucketKey, string>;
  bucketShort: Record<OverviewBucketKey, string>;
}) {
  const {
    conversationId,
    summary: s,
    currentSystemTokens,
    effectiveBudget,
    compactSource,
    compactSamples,
    parts,
    usedBreakdownTotal,
    cacheGuard,
    nowMs,
    hoverCat,
    hoverFree,
    hoverBase,
    onHoverCat,
    onHoverFree,
    onHoverBase,
    onJumpCategory,
    onOpenCacheGuard,
    bucketLabel,
    bucketShort,
  } = props;

  const tip = useTip();
  const [gridOpenConvId, setGridOpenConvId] = useState<string | null>(null);

  useEffect(() => {
    setGridOpenConvId((prev) => (prev === conversationId ? prev : null));
  }, [conversationId]);

  const used = s.currentPromptTokens || 0;
  const isEstimated = Boolean(s.currentPromptEstimated);
  const remainToCompact = Math.max(0, effectiveBudget - used);
  const rawPct = (used / effectiveBudget) * 100;
  const barDenom = Math.max(used, effectiveBudget);

  const cacheGuardPill = useMemo(() => {
    if (s.parentConversationId) return null;
    if (s.running) {
      return { tone: 'warm' as const, label: '缓存活跃' };
    }
    if (isEstimated) {
      return { tone: 'warm' as const, label: '已压缩' };
    }
    const lastAct = s.lastActivityTime || 0;
    if (lastAct <= 0) return null;

    const thresholdMin = cacheGuard.coldIdleMinutes;
    const thresholdMs = thresholdMin * 60_000;
    const idleMs = Math.max(0, nowMs - lastAct);
    const idleMin = Math.floor(idleMs / 60_000);
    const idleLabel =
      idleMin < 60
        ? `${idleMin}m`
        : idleMin % 60 > 0
          ? `${Math.floor(idleMin / 60)}h${idleMin % 60}m`
          : `${Math.floor(idleMin / 60)}h`;

    if (idleMs > thresholdMs) {
      if (used >= CACHE_GUARD_COLD_MIN_TOKENS) {
        return { tone: 'cold' as const, label: `缓存已冷 ${idleLabel}` };
      }
      return { tone: 'idle' as const, label: `空闲 ${idleLabel}` };
    }
    return { tone: 'warm' as const, label: idleMin > 0 ? `缓存热 ${idleLabel}` : '缓存热' };
  }, [cacheGuard.coldIdleMinutes, s.parentConversationId, s.lastActivityTime, s.running, nowMs, isEstimated, used]);

  const gridCells = useMemo(() => {
    const filledCells = Math.min(TOTAL_CELLS, Math.round((used / effectiveBudget) * TOTAL_CELLS));
    const nonZero = parts.filter((p) => p.value > 0);
    const counts = distributeInteger(
      filledCells,
      nonZero.map((p) => p.value),
    );
    const cells: Array<{ key: OverviewBucketKey | 'free'; color: string }> = [];
    for (let i = 0; i < nonZero.length; i++) {
      const p = nonZero[i];
      for (let k = 0; k < counts[i]; k++) {
        cells.push({ key: p.key, color: p.color });
      }
    }
    while (cells.length < TOTAL_CELLS) {
      cells.push({ key: 'free', color: '' });
    }
    return cells;
  }, [parts, used, effectiveBudget]);

  const gridOpen = gridOpenConvId === conversationId;
  const hoveredPart = hoverCat ? parts.find((p) => p.key === hoverCat && p.value > 0) || null : null;

  const baseTokens = Math.max(0, currentSystemTokens || 0);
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

  const heroAccent = pressureColorOf(rawPct);
  const heroPctColor =
    rawPct >= 90 ? 'var(--ci-error-fg)' : rawPct >= 70 ? 'var(--ci-warning-fg)' : 'var(--ci-success-fg)';
  const thresholdTipSpec: TipSpec = {
    head: `参考压缩线 ~${fmtCompact(effectiveBudget)}`,
    note:
      compactSource === 'observed'
        ? `本机同模型 ${compactSamples} 个会话自动压缩中位数`
        : '当前模型默认估算',
  };

  return (
    <section className="ci-card ci-card-hero" style={{ '--ci-hero-accent': heroAccent } as CSSProperties}>
      <div className="ci-progress-head">
        <div>
          <div className="ci-label-sm ci-label-row">
            <span>活跃上下文占用</span>
            {isEstimated ? (
              <span className="ci-tag-est" title="按固定占用 + 压缩摘要估算，下轮请求自动校准">
                压缩后预估
              </span>
            ) : null}
            {s.hasPendingTail && s.pendingTailEstTokens > 0 ? (
              <span className="ci-tag-pending" title="未送入模型的尾部步骤，将在下次请求计入上下文">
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
          <div className="ci-usage-pct" style={{ color: heroPctColor }}>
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
            onHoverCat(null);
            onHoverFree(false);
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
            const segLabel = `${bucketLabel[p.key]}: ${fmtCompact(p.value)}（占压缩阈值 ${fmtPct(segPct)}）`;
            return (
              <button
                key={p.key}
                type="button"
                className={`ci-bar-seg ${dimmed ? 'dim' : ''} ${active ? 'on' : ''}`}
                style={{ width: `${p.widthPct.toFixed(3)}%`, background: p.color }}
                aria-label={segLabel}
                onMouseEnter={() => {
                  onHoverFree(false);
                  onHoverBase(null);
                  onHoverCat(p.key);
                }}
                onClick={() => onJumpCategory(p.key)}
              />
            );
          })}
          {remainToCompact > 0 ? (
            <span
              className={`ci-bar-free ${hoverFree ? 'on' : ''}`}
              onMouseEnter={() => {
                onHoverCat(null);
                onHoverBase(null);
                onHoverFree(true);
              }}
            />
          ) : null}
        </div>
        {baseTokens > 0 ? (
          <button
            type="button"
            className={`ci-base-marker ${isHoverBase ? 'on' : ''}`}
            style={{ left: `${baseLinePct.toFixed(3)}%` }}
            aria-label={`固定占用约 ${fmtCompact(baseTokens)}，可释放约 ${fmtCompact(reclaimableTokens)}`}
            onMouseEnter={() => {
              onHoverCat(null);
              onHoverFree(false);
              onHoverBase('line');
            }}
            onMouseLeave={() => onHoverBase((prev) => (prev === 'line' ? null : prev))}
            onFocus={(e) => {
              if (!e.currentTarget.matches(':focus-visible')) return;
              onHoverCat(null);
              onHoverFree(false);
              onHoverBase('line');
            }}
            onBlur={() => onHoverBase((prev) => (prev === 'line' ? null : prev))}
            onClick={() => onJumpCategory('system')}
          />
        ) : null}
      </div>

      <div className="ci-progress-sub">
        {hoveredPart ? (
          <>
            <span className="ci-hover-readout" title={bucketLabel[hoveredPart.key]}>
              <span className="ci-dot" style={{ background: hoveredPart.color }} />
              <strong>{bucketShort[hoveredPart.key]}</strong>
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
            {isHoverBase && baseTokens > 0 ? (
              <span className="ci-hover-readout">
                <span className="ci-dot" style={{ background: CATS[0].color }} />
                <strong>
                  {reclaimableTokens > 0 ? `可释放 ~${fmtCompact(reclaimableTokens)}` : '仅固定占用'}
                </strong>
                <span className="ci-hover-val">(固定占 {fmtPct(baseThresholdPct)})</span>
              </span>
            ) : remainToCompact > 0 ? (
              <span className="ci-progress-status">
                距自动压缩约 <strong>{isEstimated ? '~' : ''}{fmtCompact(remainToCompact)}</strong>
              </span>
            ) : isEstimated ? (
              <span className="ci-progress-status" style={{ color: 'var(--ci-fg-2)', fontWeight: 500 }}>
                压缩后预估已近阈值 · 下次请求后校准
              </span>
            ) : (
              <span className="ci-progress-status" style={{ color: 'var(--ci-warning-fg)', fontWeight: 500 }}>
                已达压缩阈值 · 建议 /compact
              </span>
            )}
            {baseTokens > 0 ? (
              <button
                type="button"
                className={`ci-base-stat ${isHoverBase ? 'on' : ''}`}
                onMouseEnter={() => {
                  onHoverCat(null);
                  onHoverFree(false);
                  onHoverBase('stat');
                }}
                onMouseLeave={() => onHoverBase((prev) => (prev === 'stat' ? null : prev))}
                onFocus={(e) => {
                  if (!e.currentTarget.matches(':focus-visible')) return;
                  onHoverCat(null);
                  onHoverFree(false);
                  onHoverBase('stat');
                }}
                onBlur={() => onHoverBase((prev) => (prev === 'stat' ? null : prev))}
                onClick={() => onJumpCategory('system')}
              >
                <span className="ci-base-tri" aria-hidden="true" />
                <span>固定占用</span>
                <strong>~{fmtCompact(baseTokens)}</strong>
              </button>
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
          onClick={() => setGridOpenConvId(gridOpen ? null : conversationId)}
        >
          <span>{gridOpen ? '收起网格' : '分布网格'}</span>
          <span className="ci-hero-toggle-caret" aria-hidden="true">
            {gridOpen ? '▴' : '▾'}
          </span>
        </button>

        {cacheGuardPill ? (
          <button
            type="button"
            className={`ci-cg-pill tone-${cacheGuardPill.tone}`}
            onClick={onOpenCacheGuard}
          >
            <span className={`ci-cg-dot tone-${cacheGuardPill.tone}`} aria-hidden="true" />
            <span>{cacheGuardPill.label}</span>
            <span className="ci-cg-arrow" aria-hidden="true">›</span>
          </button>
        ) : null}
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
              onHoverCat(null);
              onHoverFree(false);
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
                  onMouseEnter={() => {
                    onHoverBase(null);
                    if (isFilled) {
                      onHoverFree(false);
                      onHoverCat(cell.key as OverviewBucketKey);
                    } else {
                      onHoverCat(null);
                      onHoverFree(true);
                    }
                  }}
                  onClick={() => isFilled && onJumpCategory(cell.key as OverviewBucketKey)}
                />
              );
            })}
          </div>
          <div
            className="ci-legend-row"
            onMouseLeave={() => {
              onHoverCat(null);
              onHoverFree(false);
            }}
          >
            {parts
              .filter((p) => p.value > 0)
              .map((p) => (
                <button
                  key={p.key}
                  type="button"
                  className={`ci-legend-item ${hoverCat === p.key ? 'on' : ''}`}
                  onMouseEnter={() => {
                    onHoverBase(null);
                    onHoverFree(false);
                    onHoverCat(p.key);
                  }}
                  onClick={() => onJumpCategory(p.key)}
                >
                  <span className="ci-dot" style={{ background: p.color }} />
                  <span>
                    {bucketShort[p.key]} ({fmtCompact(p.value)})
                  </span>
                </button>
              ))}
            {remainToCompact > 0 ? (
              <span
                className={`ci-legend-item ${hoverFree ? 'on' : ''}`}
                onMouseEnter={() => {
                  onHoverBase(null);
                  onHoverCat(null);
                  onHoverFree(true);
                }}
              >
                <span className="ci-dot free" />
                <span>距压缩余量 ({fmtCompact(remainToCompact)})</span>
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
