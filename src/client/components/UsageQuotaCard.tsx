import { useEffect, useMemo, useState } from 'react';
import type { UsageSnapshot } from '../../shared/types.ts';
import { fmtRelativeTime } from '../../shared/format.ts';
import {
  bucketFullLabel,
  bucketShortLabel,
  buildQuotaBadgeSummary,
  collectUsageBucketIds,
  effectiveSelectedQuotaIds,
  fmtResetCountdown,
  pickUsageGroupForModel,
  quotaToneOf,
  shortGroupLabel,
  sortBuckets,
  type QuotaBadgeSummary,
  type QuotaTone,
} from '../../shared/usageQuota.ts';
import type { Locale } from '../i18n.ts';
import { Card } from './Primitives.tsx';

export {
  bucketFullLabel,
  bucketShortLabel,
  buildQuotaBadgeSummary,
  collectUsageBucketIds,
  effectiveSelectedQuotaIds,
  fmtResetCountdown,
  pickUsageGroupForModel,
  quotaToneOf,
  shortGroupLabel,
  sortBuckets,
  type QuotaBadgeSummary,
  type QuotaTone,
};

const QUOTA_PREF_KEY = 'agy-context:quota-buckets:v1';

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
  selectedBucketIds: readonly string[];
  onChangeSelectedBucketIds: (next: string[]) => void;
  locale: Locale;
}) {
  const { usage, loading, syncing = false, selectedBucketIds, onChangeSelectedBucketIds, locale } = props;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    setNowMs(Date.now());
  }, [usage?.fetchedAt]);

  useEffect(() => {
    if (!usage?.available) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [usage?.available]);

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
  const isFiltered = allBucketIds.length > 0 && activeSet.size < allBucketIds.length;
  const canFilter = allBucketIds.length > 1;

  const visibleGroups = useMemo(
    () =>
      allGroups
        .map((g) => ({
          ...g,
          buckets: g.buckets.filter((b) => activeSet.has(b.id)),
        }))
        .filter((g) => g.buckets.length > 0),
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
      ? `同步中 · ${fmtRelativeTime(usage.fetchedAt, locale)}`
      : usage.stale
        ? `缓存快照 · ${fmtRelativeTime(usage.fetchedAt, locale)}`
        : usage.fetchedAt > 0
          ? `更新于 ${fmtRelativeTime(usage.fetchedAt, locale)}`
          : '';

  return (
    <Card
      title="账号剩余额度"
      right={
        <div className="lc-quota-head-right">
          {statusText ? <span className="lc-card-sub">{statusText}</span> : null}
          {canFilter ? (
            <button
              type="button"
              className={`lc-quota-filter-btn ${pickerOpen || isFiltered ? 'on' : ''}`}
              aria-expanded={pickerOpen}
              onClick={() => setPickerOpen((v) => !v)}
              title="勾选需要显示的额度项（同步影响顶栏额度胶囊）"
            >
              {isFiltered ? `显示 ${activeSet.size}/${allBucketIds.length}` : '显示项'}
            </button>
          ) : null}
        </div>
      }
    >
      {pickerOpen && canFilter ? (
        <div className="lc-quota-picker" role="group" aria-label="选择要显示的额度项">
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
                  <span className="lc-quota-check" aria-hidden="true">
                    {checked ? '✓' : ''}
                  </span>
                  <span>{label}</span>
                </button>
              );
            }),
          )}
          {isFiltered ? (
            <button
              type="button"
              className="lc-quota-reset-btn"
              onClick={() => onChangeSelectedBucketIds([])}
            >
              全部显示
            </button>
          ) : null}
        </div>
      ) : null}

      <div className={`lc-quota-groups ${visibleGroups.length === 1 ? 'single' : ''}`}>
        {visibleGroups.map((group) => (
          <div key={group.name} className="lc-quota-group">
            <div className="lc-quota-group-head" title={group.description || group.name}>
              <span className="lc-quota-group-name">{group.name}</span>
            </div>
            <div className="lc-quota-buckets">
              {group.buckets.map((bucket) => {
                const pct = Math.round(bucket.remainingFraction * 100);
                const tone = quotaToneOf(bucket.remainingFraction);
                const resetText = fmtResetCountdown(bucket.resetTime, nowMs);
                return (
                  <div
                    key={bucket.id}
                    className="lc-quota-bucket"
                    title={bucket.description || `${bucketFullLabel(bucket)}剩余 ${pct}%`}
                  >
                    <div className="lc-quota-row">
                      <span className="lc-quota-label">{bucketFullLabel(bucket)}</span>
                      <span className={`lc-quota-pct tone-${tone}`}>{pct}%</span>
                      <span className="spacer" />
                      {resetText ? <span className="lc-quota-reset">{resetText}</span> : null}
                    </div>
                    <div className="lc-quota-track" aria-hidden="true">
                      <span
                        className={`lc-quota-fill tone-${tone}`}
                        style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}
