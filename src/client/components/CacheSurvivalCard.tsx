import { Fragment, useEffect, useMemo, useState } from 'react';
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
  const [selectedFamily, setSelectedFamily] = useState<'all' | CacheSurvivalModelFamily>('all');
  const [minutesDraft, setMinutesDraft] = useState<string>(() => String(settings.coldIdleMinutes));

  useEffect(() => {
    if (autoExpand) {
      setCollapsed(false);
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

  const buckets = activeGroup ? activeGroup.buckets : survival?.all || [];
  const totalSamples = activeGroup ? activeGroup.total : survival?.total || 0;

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
  const collapsedStats = useMemo(() => {
    const safeList: CacheSurvivalBucketStat[] = [];
    const coldList: CacheSurvivalBucketStat[] = [];
    for (const b of buckets) {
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
  }, [buckets, threshold]);

  const anyProtectionOn = settings.enabled || settings.softReminders;
  const headerStatusLabel = settings.enabled
    ? settings.softReminders
      ? `拦截 ${threshold}m · 提醒开`
      : `拦截 ${threshold}m`
    : settings.softReminders
      ? '仅压缩提醒'
      : '均已关';
  const headerStatusTip = `冷缓存拦截：${settings.enabled ? `已开（>${threshold}m 且 ≥${coldMinLabel}）` : '已关'} · 压缩提醒：${settings.softReminders ? `已开（≥50% 每 ${CACHE_GUARD_HOT_WARN_REPEAT_TURNS} 轮、≥75% 每轮或 Gemini 含图）` : '已关'}`;

  return (
    <div id="ci-cache-guard-card" className="lc-cg-wrap">
      <Card
        title="缓存存活与提醒"
        right={
          <div className="lc-cg-head-right">
            <span className={`lc-cg-status-badge ${anyProtectionOn ? 'on' : ''}`} title={headerStatusTip}>
              <span className={`lc-cg-dot ${anyProtectionOn ? 'on' : ''}`} aria-hidden="true" />
              {headerStatusLabel}
            </span>
            <button
              type="button"
              className="lc-cg-collapse-btn"
              aria-expanded={!collapsed}
              onClick={toggleCollapsed}
              title={collapsed ? '展开配置与各时长明细' : '收起卡片'}
            >
              {collapsed ? '展开 ▾' : '收起 ▴'}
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
              title={`当前范围内上下文 ≥${fmtCompact(survival?.minPrevCtxTokens || 50_000)} 的同模型续聊样本共 ${fmtNum(totalSamples)} 次`}
            >
              <span className="lc-cg-summary-label">统计样本</span>
              <span className="lc-cg-summary-val">{totalSamples > 0 ? fmtCompact(totalSamples) : '0'}</span>
            </div>
          </div>
        ) : (
          <div className="lc-cg-body">
            {/* Two independent flat controls: Cold-Cache Intercept + Compaction Reminder */}
            <div className="lc-cg-controls">
              <div className="lc-cg-ctrl-row">
                <span className="lc-cg-switch-wrap">
                  <button
                    type="button"
                    className={`lc-cg-switch-btn ${settings.enabled ? 'on' : ''}`}
                    aria-pressed={settings.enabled}
                    aria-describedby="lc-cg-tip-cold"
                    onClick={() => onUpdateSettings({ enabled: !settings.enabled })}
                  >
                    <span className={`lc-cg-dot ${settings.enabled ? 'on' : ''}`} aria-hidden="true" />
                    <span>冷缓存拦截</span>
                  </button>
                  <div id="lc-cg-tip-cold" className="lc-cg-tip-popover" role="tooltip">
                    <div className="lc-cg-tip-head">冷缓存拦截（发前暂缓）</div>
                    <div className="lc-cg-tip-body">
                      空闲超 {threshold} 分钟且上下文 ≥ {coldMinLabel} 时，发送前先暂缓并提示开新会话（已装 claude-mem 时附交接稿），不消耗额外 token。
                    </div>
                    <div className="lc-cg-tip-foot">
                      10 分钟内重发自动放行 · 当前：{settings.enabled ? '已开启' : '已关闭'}
                    </div>
                  </div>
                </span>
                <div className={`lc-cg-threshold-group ${settings.enabled ? '' : 'muted'}`}>
                  <div className="lc-cg-quick-pills" role="group" aria-label="快捷空闲时长">
                    {QUICK_IDLE_MINUTES.map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`lc-cg-pill ${threshold === m ? 'on' : ''}`}
                        disabled={!settings.enabled}
                        onClick={() => onUpdateSettings({ coldIdleMinutes: m })}
                      >
                        {m}m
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
                      disabled={!settings.enabled}
                      value={minutesDraft}
                      aria-label="冷缓存空闲分钟数"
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
              <div className="lc-cg-ctrl-row">
                <span className="lc-cg-switch-wrap">
                  <button
                    type="button"
                    className={`lc-cg-switch-btn ${settings.softReminders ? 'on' : ''}`}
                    aria-pressed={settings.softReminders}
                    aria-describedby="lc-cg-tip-soft"
                    onClick={() => onUpdateSettings({ softReminders: !settings.softReminders })}
                  >
                    <span className={`lc-cg-dot ${settings.softReminders ? 'on' : ''}`} aria-hidden="true" />
                    <span>压缩提醒</span>
                  </button>
                  <div id="lc-cg-tip-soft" className="lc-cg-tip-popover" role="tooltip">
                    <div className="lc-cg-tip-head">压缩提醒（回复后轻提示）</div>
                    <div className="lc-cg-tip-body">
                      上下文达压缩线 50% 后每 {CACHE_GUARD_HOT_WARN_REPEAT_TURNS} 轮轻提示，达 75% 后每轮提示；Gemini 会话含图（会大幅缩减缓存保存时间）时也会在回复末尾提示执行 /compact。
                    </div>
                    <div className="lc-cg-tip-foot">
                      不拦截、不打断发送 · 当前：{settings.softReminders ? '已开启' : '已关闭'}
                    </div>
                  </div>
                </span>
                <span className="lc-cg-ctrl-hint">50% 每{CACHE_GUARD_HOT_WARN_REPEAT_TURNS}轮 · 75% 每轮 · Gemini 含图</span>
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
                  <span>空闲间隔</span>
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
                      ? `${b.label} 空闲：${fmtNum(b.total)} 次请求中 ${fmtNum(b.alive)} 次缓存仍有效（${pct}%），${fmtNum(b.zero)} 次彻底失效 (cache=0)${lowSample ? '（样本偏少）' : ''}`
                      : `${b.label} 空闲：当前范围内暂无样本`;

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
                ? `统计上下文 ≥${fmtCompact(survival?.minPrevCtxTokens || 50_000)} 的同模型续聊，缓存命中 ≥${survival?.aliveThresholdPct || 20}% 计有效`
                : `当前范围内暂无上下文 ≥${fmtCompact(survival?.minPrevCtxTokens || 50_000)} 的样本，可切换上方时间范围查看`}
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
