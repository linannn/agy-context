import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CacheGuardSettings,
  CacheSurvivalBucketStat,
  CacheSurvivalModelFamily,
  CacheSurvivalSummary,
} from '../../shared/types.ts';
import {
  CACHE_GUARD_COLD_MIN_TOKENS,
  CACHE_GUARD_HOT_WARN_REPEAT_TURNS,
  CACHE_GUARD_MAX_IDLE_MINUTES,
  CACHE_GUARD_MIN_IDLE_MINUTES,
  clampColdIdleMinutes,
} from '../../shared/cacheSurvival.ts';
import { fmtCompact, fmtNum } from '../../shared/format.ts';
import { Card } from './Primitives.tsx';

const QUICK_IDLE_MINUTES = [15, 30, 45, 60] as const;
const COLLAPSE_PREF_KEY = 'agy-context:cache-survival-collapsed:v2';

function loadCollapsed(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    const raw = localStorage.getItem(COLLAPSE_PREF_KEY);
    if (raw === '0') return false;
    if (raw === '1') return true;
    return true;
  } catch {
    return true;
  }
}

function saveCollapsed(collapsed: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(COLLAPSE_PREF_KEY, collapsed ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

function survivalTone(pct: number | null): 'ok' | 'warn' | 'danger' | 'empty' {
  if (pct === null) return 'empty';
  if (pct >= 80) return 'ok';
  if (pct >= 50) return 'warn';
  return 'danger';
}

export function CacheSurvivalCard(props: {
  survival?: CacheSurvivalSummary;
  settings: CacheGuardSettings;
  onUpdateSettings: (patch: Partial<CacheGuardSettings>) => void;
  autoExpand?: boolean;
}) {
  const { survival, settings, onUpdateSettings, autoExpand = false } = props;
  const [collapsed, setCollapsed] = useState<boolean>(() => (autoExpand ? false : loadCollapsed()));
  const [cardFlash, setCardFlash] = useState(false);
  const flashTimerRef = useRef<number>(0);
  const [selectedFamily, setSelectedFamily] = useState<'all' | CacheSurvivalModelFamily>('all');
  const [minutesDraft, setMinutesDraft] = useState<string>(() => String(settings.coldIdleMinutes));

  useEffect(() => {
    return () => {
      window.clearTimeout(flashTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (autoExpand) {
      setCollapsed(false);
      setCardFlash(true);
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => setCardFlash(false), 1550);
    }
  }, [autoExpand]);

  useEffect(() => {
    setMinutesDraft(String(settings.coldIdleMinutes));
  }, [settings.coldIdleMinutes]);

  const modelGroups = survival?.byModel || [];
  const effectiveFamily = useMemo<'all' | CacheSurvivalModelFamily>(() => {
    if (selectedFamily === 'all') return 'all';
    return modelGroups.some((g) => g.family === selectedFamily) ? selectedFamily : 'all';
  }, [selectedFamily, modelGroups]);

  const activeGroup = useMemo(() => {
    if (effectiveFamily === 'all') return null;
    return modelGroups.find((g) => g.family === effectiveFamily) || null;
  }, [effectiveFamily, modelGroups]);

  const allBuckets = survival?.all || [];
  const allTotalSamples = survival?.total || 0;
  const buckets = activeGroup ? activeGroup.buckets : allBuckets;
  const totalSamples = activeGroup ? activeGroup.total : allTotalSamples;

  const commitMinutesDraft = () => {
    const clamped = clampColdIdleMinutes(minutesDraft, settings.coldIdleMinutes);
    setMinutesDraft(String(clamped));
    if (clamped !== settings.coldIdleMinutes) {
      onUpdateSettings({ coldIdleMinutes: clamped });
    }
  };

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      saveCollapsed(next);
      return next;
    });
  };

  const threshold = settings.coldIdleMinutes;
  const coldMinLabel = fmtCompact(CACHE_GUARD_COLD_MIN_TOKENS);

  // Dynamic 3-metric KPI summary for collapsed state split around the current cutoff threshold
  // Always aggregates all-model stats because model-family filter pills are hidden while collapsed.
  const collapsedStats = useMemo(() => {
    const safeList: CacheSurvivalBucketStat[] = [];
    const coldList: CacheSurvivalBucketStat[] = [];
    for (const b of allBuckets) {
      if (b.maxMin !== null && b.maxMin <= threshold) {
        safeList.push(b);
      } else if (b.minMin >= threshold) {
        coldList.push(b);
      } else {
        // Bucket straddles threshold (e.g. 15m inside 10-20m): include in safe side if midpoint <= threshold
        const mid = b.maxMin !== null ? (b.minMin + b.maxMin) / 2 : b.minMin;
        if (mid <= threshold) safeList.push(b);
        else coldList.push(b);
      }
    }
    const sumOf = (list: CacheSurvivalBucketStat[]) => {
      let tot = 0;
      let alive = 0;
      for (const b of list) {
        tot += b.total;
        alive += b.alive;
      }
      return { tot, alive, pct: tot > 0 ? Math.round((alive / tot) * 100) : null };
    };
    const safeEnd = safeList.length > 0 ? safeList[safeList.length - 1].maxMin ?? threshold : threshold;
    const coldStart = coldList.length > 0 ? coldList[0].minMin : threshold;
    return {
      safeLabel: `≤${safeEnd}m 有效存活`,
      safe: sumOf(safeList),
      coldLabel: `>${coldStart}m 有效存活`,
      cold: sumOf(coldList),
    };
  }, [allBuckets, threshold]);

  const anyProtectionOn = settings.enabled || settings.softReminders;
  const headerStatusLabel = settings.enabled
    ? '拦截已开'
    : settings.softReminders
      ? '仅压缩提醒'
      : '已关闭';
  const headerStatusTip = `冷拦截：${settings.enabled ? `>${threshold}m 且 ≥${coldMinLabel}` : '关'} · 压缩提醒：${settings.softReminders ? '开' : '关'}`;

  return (
    <div id="ci-cache-guard-card" className={`lc-cg-wrap ${cardFlash ? 'flash' : ''}`}>
      <Card
        title="缓存存活与提醒"
        right={
          <div className="lc-cg-head-right">
            <span className={`lc-cg-status-text ${anyProtectionOn ? 'on' : ''}`} title={headerStatusTip}>
              {anyProtectionOn ? <span className="lc-cg-dot on" aria-hidden="true" /> : null}
              <span className="lc-cg-status-label">{headerStatusLabel}</span>
            </span>
            <button
              type="button"
              className="lc-cg-collapse-btn"
              aria-expanded={!collapsed}
              onClick={toggleCollapsed}
              title={collapsed ? '查看各时长明细与配置' : '收起为摘要视图'}
            >
              {collapsed ? '详情 ▾' : '收起 ▴'}
            </button>
          </div>
        }
      >
        {collapsed ? (
          <div className="lc-cg-summary-grid">
            <div
              className="lc-cg-summary-cell"
              title={
                collapsedStats.safe.tot > 0
                  ? `${collapsedStats.safeLabel}：${fmtNum(collapsedStats.safe.alive)} / ${fmtNum(collapsedStats.safe.tot)} 次请求命中有效缓存`
                  : '当前范围内该区间暂无样本'
              }
            >
              <span className="lc-cg-summary-label">{collapsedStats.safeLabel}</span>
              <span className={`lc-cg-summary-val tone-${survivalTone(collapsedStats.safe.pct)}`}>
                {collapsedStats.safe.pct !== null ? `${collapsedStats.safe.pct}%` : '—'}
              </span>
            </div>
            <div
              className="lc-cg-summary-cell"
              title={
                collapsedStats.cold.tot > 0
                  ? `${collapsedStats.coldLabel}：${fmtNum(collapsedStats.cold.alive)} / ${fmtNum(collapsedStats.cold.tot)} 次请求命中有效缓存`
                  : '当前范围内该区间暂无样本'
              }
            >
              <span className="lc-cg-summary-label">{collapsedStats.coldLabel}</span>
              <span className={`lc-cg-summary-val tone-${survivalTone(collapsedStats.cold.pct)}`}>
                {collapsedStats.cold.pct !== null ? `${collapsedStats.cold.pct}%` : '—'}
              </span>
            </div>
            <div
              className="lc-cg-summary-cell"
              title={`当前范围内上下文 ≥${fmtCompact(survival?.minPrevCtxTokens || 50_000)} 的同模型续聊样本共 ${fmtNum(allTotalSamples)} 次`}
            >
              <span className="lc-cg-summary-label">统计样本</span>
              <span className="lc-cg-summary-val">{allTotalSamples > 0 ? fmtCompact(allTotalSamples) : '0'}</span>
            </div>
          </div>
        ) : (
          <div className="lc-cg-body">
            {/* Clean native Setting Rows with Toggle Switches */}
            <div className="lc-cg-settings">
              <div className="lc-cg-set-item">
                <div className="lc-cg-set-head">
                  <div className="lc-cg-set-copy">
                    <span className="lc-cg-set-title">冷缓存拦截</span>
                    <span
                      className="lc-cg-set-desc"
                      title={`空闲 >${threshold}m 且 ≥${coldMinLabel} 时拦截，10 分钟内重发放行`}
                    >
                      空闲 &gt;{threshold}分 且 ≥{coldMinLabel} 时拦截
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.enabled}
                    aria-label="冷缓存拦截"
                    className={`lc-toggle ${settings.enabled ? 'on' : ''}`}
                    onClick={() => onUpdateSettings({ enabled: !settings.enabled })}
                  >
                    <span className="lc-toggle-thumb" aria-hidden="true" />
                  </button>
                </div>
                {settings.enabled ? (
                  <div className="lc-cg-set-sub">
                    <span className="lc-cg-set-sub-label">空闲阈值</span>
                    <div className="lc-cg-threshold-group">
                      <div className="lc-gran lc-gran-inline" role="group" aria-label="快捷空闲时长">
                        {QUICK_IDLE_MINUTES.map((m) => (
                          <button
                            key={m}
                            type="button"
                            className={`lc-gran-btn ${threshold === m ? 'lc-gran-on' : ''}`}
                            onClick={() => onUpdateSettings({ coldIdleMinutes: m })}
                          >
                            {m}分
                          </button>
                        ))}
                      </div>
                      <label className="lc-cg-num-wrap" title={`可手动输入 ${CACHE_GUARD_MIN_IDLE_MINUTES}–${CACHE_GUARD_MAX_IDLE_MINUTES} 分钟`}>
                        <input
                          type="number"
                          className="lc-cg-num-input"
                          min={CACHE_GUARD_MIN_IDLE_MINUTES}
                          max={CACHE_GUARD_MAX_IDLE_MINUTES}
                          step={1}
                          value={minutesDraft}
                          aria-label="自定义空闲分钟数"
                          onChange={(e) => setMinutesDraft(e.target.value)}
                          onBlur={commitMinutesDraft}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.currentTarget.blur();
                            }
                          }}
                        />
                        <span className="lc-cg-num-unit">分</span>
                      </label>
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="lc-cg-set-item">
                <div className="lc-cg-set-head">
                  <div className="lc-cg-set-copy">
                    <span className="lc-cg-set-title">压缩提醒</span>
                    <span
                      className="lc-cg-set-desc"
                      title={`达压缩线 50% 每 ${CACHE_GUARD_HOT_WARN_REPEAT_TURNS} 轮、75% 每轮或 Gemini 含图轻提示，不拦截`}
                    >
                      50% 每{CACHE_GUARD_HOT_WARN_REPEAT_TURNS}轮、75% 每轮，或 Gemini 含图提示
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.softReminders}
                    aria-label="压缩提醒"
                    className={`lc-toggle ${settings.softReminders ? 'on' : ''}`}
                    onClick={() => onUpdateSettings({ softReminders: !settings.softReminders })}
                  >
                    <span className="lc-toggle-thumb" aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>

            {/* Optional Model Family Filter (only when >= 2 families have samples) */}
            {modelGroups.length > 1 ? (
              <div className="lc-cg-models" role="group" aria-label="按模型族筛选缓存存活统计">
                <button
                  type="button"
                  className={`lc-cg-model-btn ${effectiveFamily === 'all' ? 'on' : ''}`}
                  title={`全部模型共 ${fmtNum(survival?.total || 0)} 次样本`}
                  onClick={() => setSelectedFamily('all')}
                >
                  全部 ({fmtCompact(survival?.total || 0)})
                </button>
                {modelGroups.map((g) => (
                  <button
                    key={g.family}
                    type="button"
                    className={`lc-cg-model-btn ${effectiveFamily === g.family ? 'on' : ''}`}
                    title={`${g.label} 共 ${fmtNum(g.total)} 次样本`}
                    onClick={() => setSelectedFamily(g.family)}
                  >
                    {g.label} ({fmtCompact(g.total)})
                  </button>
                ))}
              </div>
            ) : null}

            {/* Survival Rate Table with Column Headers + Dynamic Cutoff Line */}
            {buckets.length > 0 ? (
              <div className="lc-cg-bars">
                <div className="lc-cg-bar-head" aria-hidden="true">
                  <span>请求间隔</span>
                  <span>有效存活率</span>
                  <span className="lc-cg-head-pct">比例</span>
                  <span className="lc-cg-head-cnt">存活 / 样本</span>
                </div>
                {buckets.map((b) => {
                  const pct = b.total > 0 ? Math.round(b.aliveRate * 100) : null;
                  const tone = survivalTone(pct);
                  const lowSample = b.total > 0 && b.total < 5;
                  const cutBefore = threshold === b.minMin;
                  const cutInside = b.maxMin !== null && threshold > b.minMin && threshold < b.maxMin;
                  const tip =
                    b.total > 0
                      ? `${b.label} 间隔：${fmtNum(b.total)} 次请求中 ${fmtNum(b.alive)} 次缓存仍有效（${pct}%），${fmtNum(b.zero)} 次彻底失效 (cache=0)${lowSample ? '（样本偏少）' : ''}`
                      : `${b.label} 间隔：当前范围内暂无样本`;

                  return (
                    <Fragment key={b.key}>
                      {cutBefore ? (
                        <div className={`lc-cg-cutoff ${settings.enabled ? '' : 'off'}`}>
                          <span>
                            {settings.enabled
                              ? `拦截线 · ${threshold}m（≥${coldMinLabel}）`
                              : `冷拦截已关（${threshold}m）`}
                          </span>
                        </div>
                      ) : null}

                      <div className={`lc-cg-bar-row ${lowSample ? 'low-sample' : ''} ${b.total === 0 ? 'empty' : ''}`} title={tip}>
                        <span className="lc-cg-bucket-label">{b.label}</span>
                        <div className="lc-cg-track" aria-hidden="true">
                          {pct !== null ? (
                            <span className={`lc-cg-fill tone-${tone}`} style={{ width: `${Math.max(pct, 2)}%` }} />
                          ) : null}
                        </div>
                        <span className={`lc-cg-pct tone-${tone}`}>{pct !== null ? `${pct}%` : '—'}</span>
                        <span className="lc-cg-cnt">
                          {b.total > 0 ? `${fmtCompact(b.alive)} / ${fmtCompact(b.total)}` : '0'}
                        </span>
                      </div>

                      {cutInside ? (
                        <div className={`lc-cg-cutoff ${settings.enabled ? '' : 'off'}`}>
                          <span>
                            {settings.enabled
                              ? `拦截线 · ${threshold}m（位于 ${b.label} 内 · ≥${coldMinLabel}）`
                              : `冷拦截已关（${threshold}m）`}
                          </span>
                        </div>
                      ) : null}
                    </Fragment>
                  );
                })}
              </div>
            ) : null}

            <div className="lc-cg-foot">
              {totalSamples > 0
                ? `统计上下文 ≥${fmtCompact(survival?.minPrevCtxTokens || 50_000)} 的同模型续聊（已排除压缩、回退、注入与 Gemini 图片），前缀保留 ≥${survival?.aliveThresholdPct || 20}% 计有效`
                : `当前范围内暂无上下文 ≥${fmtCompact(survival?.minPrevCtxTokens || 50_000)} 的样本，可切换上方时间范围查看`}
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
