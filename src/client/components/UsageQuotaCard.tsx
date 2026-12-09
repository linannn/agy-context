import { useMemo, useState } from 'react';
import type { UsageSnapshot } from '../../shared/types.ts';
import { fmtRelativeTime } from '../../shared/format.ts';
import {
  bucketCompactLabel,
  bucketFullLabel,
  bucketShortLabel,
  buildQuotaBadgeSummary,
  collectUsageBucketIds,
  computeQuotaPace,
  effectiveSelectedQuotaIds,
  fmtResetCountdown,
  pickUsageGroupForModel,
  quotaToneOf,
  shortGroupLabel,
  sortBuckets,
  WORKDAY_END_HOUR,
  WORKDAY_START_HOUR,
  type QuotaBadgeSummary,
  type QuotaPace,
  type QuotaPaceMode,
  type QuotaTone,
} from '../../shared/usageQuota.ts';
import type { Locale } from '../i18n.ts';
import { Card } from './Primitives.tsx';

export {
  bucketCompactLabel,
  bucketFullLabel,
  bucketShortLabel,
  buildQuotaBadgeSummary,
  collectUsageBucketIds,
  computeQuotaPace,
  effectiveSelectedQuotaIds,
  fmtResetCountdown,
  pickUsageGroupForModel,
  quotaToneOf,
  shortGroupLabel,
  sortBuckets,
  type QuotaBadgeSummary,
  type QuotaPace,
  type QuotaPaceMode,
  type QuotaTone,
};

const QUOTA_PREF_KEY = 'agy-context:quota-buckets:v1';
const QUOTA_PACE_KEY = 'agy-context:quota-pace-mode:v1';

function loadQuotaPaceMode(): QuotaPaceMode {
  try {
    if (typeof localStorage === 'undefined') return 'workday';
    return localStorage.getItem(QUOTA_PACE_KEY) === 'linear' ? 'linear' : 'workday';
  } catch {
    return 'workday';
  }
}

function saveQuotaPaceMode(mode: QuotaPaceMode): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(QUOTA_PACE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

export function loadSelectedQuotaIds(): string[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(QUOTA_PREF_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim() && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function saveSelectedQuotaIds(ids: readonly string[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (ids.length === 0) {
      localStorage.removeItem(QUOTA_PREF_KEY);
    } else {
      localStorage.setItem(QUOTA_PREF_KEY, JSON.stringify([...ids]));
    }
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function UsageQuotaCard(props: {
  usage: UsageSnapshot | null;
  loading?: boolean;
  syncing?: boolean;
  nowMs?: number;
  selectedBucketIds: readonly string[];
  onChangeSelectedBucketIds: (next: string[]) => void;
  locale: Locale;
}) {
  const { usage, loading, syncing = false, nowMs, selectedBucketIds, onChangeSelectedBucketIds, locale } = props;
  const effectiveNowMs = nowMs ?? Date.now();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [paceMode, setPaceMode] = useState<QuotaPaceMode>(() => loadQuotaPaceMode());

  const allGroups = useMemo(
    () =>
      usage?.available
        ? usage.groups.map((g) => ({
            ...g,
            buckets: sortBuckets(g.buckets),
          }))
        : [],
    [usage],
  );

  const allBucketIds = useMemo(() => collectUsageBucketIds(usage), [usage]);
  const activeSet = useMemo(
    () => effectiveSelectedQuotaIds(usage, selectedBucketIds),
    [usage, selectedBucketIds],
  );
  const canFilter = allBucketIds.length > 1;
  const hasWeeklyBucket = useMemo(
    () => allGroups.some((g) => g.buckets.some((b) => b.window === 'weekly')),
    [allGroups],
  );
  const canConfigure = canFilter || hasWeeklyBucket;

  const setAndSavePaceMode = (next: QuotaPaceMode) => {
    setPaceMode(next);
    saveQuotaPaceMode(next);
  };

  const visibleRows = useMemo(
    () =>
      allGroups.flatMap((group) =>
        group.buckets
          .filter((b) => activeSet.has(b.id))
          .map((bucket) => ({ group, bucket })),
      ),
    [allGroups, activeSet],
  );

  if (!usage?.available || allGroups.length === 0) return null;

  const toggleBucket = (bucketId: string) => {
    const next = new Set(activeSet);
    if (next.has(bucketId)) {
      if (next.size <= 1) return; // Keep at least 1 bucket visible
      next.delete(bucketId);
    } else {
      next.add(bucketId);
    }
    const ordered = allBucketIds.filter((id) => next.has(id));
    onChangeSelectedBucketIds(ordered.length >= allBucketIds.length ? [] : ordered);
  };

  const hasIssue = Boolean(usage.error || usage.reason);
  const statusText = loading
    ? '更新中…'
    : usage.stale && !hasIssue && syncing
      ? `同步中 · ${fmtRelativeTime(usage.fetchedAt, locale, effectiveNowMs)}`
      : usage.stale
        ? `缓存快照 · ${fmtRelativeTime(usage.fetchedAt, locale, effectiveNowMs)}`
        : usage.fetchedAt > 0
          ? `更新于 ${fmtRelativeTime(usage.fetchedAt, locale, effectiveNowMs)}`
          : '';

  return (
    <Card
      title="账号剩余额度"
      right={
        <div className="lc-quota-head-right">
          {statusText ? <span className="lc-card-sub">{statusText}</span> : null}
          {canConfigure ? (
            <button
              type="button"
              className={`lc-quota-filter-btn ${pickerOpen ? 'on' : ''}`}
              aria-expanded={pickerOpen}
              aria-label="额度显示与参考线设置"
              onClick={() => setPickerOpen((v) => !v)}
              title="设置显示项与周参考线"
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M2.5 4.5h11M4.5 8h7M6.5 11.5h3" />
              </svg>
            </button>
          ) : null}
        </div>
      }
    >
      {pickerOpen && canConfigure ? (
        <div className="lc-quota-picker">
          {canFilter ? (
            <div className="lc-quota-picker-opts" role="group" aria-label="选择要显示的额度项">
              {allGroups.flatMap((g) =>
                g.buckets.map((b) => {
                  const checked = activeSet.has(b.id);
                  const isLastChecked = checked && activeSet.size <= 1;
                  const label = `${shortGroupLabel(g.name)} · ${bucketShortLabel(b)}`;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      aria-pressed={checked}
                      aria-disabled={isLastChecked || undefined}
                      className={`lc-quota-opt ${checked ? 'on' : ''} ${isLastChecked ? 'locked' : ''}`}
                      onClick={() => toggleBucket(b.id)}
                      title={isLastChecked ? '至少保留 1 项显示' : `${g.name} - ${bucketFullLabel(b)}`}
                    >
                      {checked ? (
                        <span className="lc-quota-check" aria-hidden="true">
                          ✓
                        </span>
                      ) : null}
                      <span>{label}</span>
                    </button>
                  );
                }),
              )}
            </div>
          ) : null}
          {hasWeeklyBucket ? (
            <div className="lc-quota-picker-pace">
              <span className="lc-quota-pace-lbl">周参考线</span>
              <div className="lc-gran lc-gran-inline" role="group" aria-label="周额度参考线计算方式">
                <button
                  type="button"
                  className={`lc-gran-btn ${paceMode === 'workday' ? 'lc-gran-on' : ''}`}
                  title={`周一至周五 ${String(WORKDAY_START_HOUR).padStart(2, '0')}:00-${String(WORKDAY_END_HOUR).padStart(2, '0')}:00 推进，夜间与周末暂停`}
                  onClick={() => setAndSavePaceMode('workday')}
                >
                  5 天工作日
                </button>
                <button
                  type="button"
                  className={`lc-gran-btn ${paceMode === 'linear' ? 'lc-gran-on' : ''}`}
                  title="按 7 天 24 小时线性均分"
                  onClick={() => setAndSavePaceMode('linear')}
                >
                  7 天均分
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="lc-quota-buckets">
        {visibleRows.map(({ group, bucket }) => {
          const pct = Math.round(bucket.remainingFraction * 100);
          const tone = quotaToneOf(bucket.remainingFraction);
          const resetText = fmtResetCountdown(bucket.resetTime, effectiveNowMs);
          const pace = computeQuotaPace(bucket, effectiveNowMs, paceMode);
          const pacePct = pace ? Math.round(pace.expectedRemainingFraction * 100) : null;
          const paceLeft = pace ? Math.max(1, Math.min(99, pace.expectedRemainingFraction * 100)) : null;
          const rowLabel = `${shortGroupLabel(group.name)} · ${bucketCompactLabel(bucket)}`;
          const baseTitle =
            bucket.description ||
            `${group.name} · ${bucketFullLabel(bucket)}剩余 ${pct}%${resetText ? `（${resetText}）` : ''}`;
          const pacePrefix =
            bucket.window === 'weekly'
              ? pace?.mode === 'workday'
                ? `工作日 ${String(WORKDAY_START_HOUR).padStart(2, '0')}:00-${String(WORKDAY_END_HOUR).padStart(2, '0')}:00 参考剩余`
                : '7 天参考剩余'
              : '时间参考剩余';
          const paceNote =
            pace && pacePct !== null
              ? `${pacePrefix} ${pacePct}%${pace.status === 'fast' ? '（消耗偏快）' : ''}`
              : '';
          const rowTitle = paceNote ? `${baseTitle}\n${paceNote}` : baseTitle;
          return (
            <div key={bucket.id} className="lc-quota-row" title={rowTitle}>
              <div className="lc-quota-top">
                <span className="lc-quota-label">{rowLabel}</span>
                <span className="lc-quota-right">
                  {resetText ? <span className="lc-quota-reset">{resetText}</span> : null}
                  <span className={`lc-quota-pct tone-${tone}`}>{pct}%</span>
                </span>
              </div>
              <div className="lc-quota-track" aria-hidden="true">
                <div className="lc-quota-fill-clip">
                  <span
                    className={`lc-quota-fill tone-${tone}`}
                    style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
                  />
                </div>
                {paceLeft !== null ? (
                  <span className="lc-quota-pace" style={{ left: `${paceLeft.toFixed(2)}%` }} />
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
