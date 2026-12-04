import { useEffect, useMemo, useState } from 'react';
import type { UsageBucket, UsageGroup, UsageSnapshot } from '../../shared/types.ts';
import { fmtRelativeTime } from '../../shared/format.ts';
import type { Locale } from '../i18n.ts';
import { Card } from './Primitives.tsx';

export type QuotaTone = 'ok' | 'warn' | 'danger';

export function quotaToneOf(remainingFraction: number): QuotaTone {
  if (remainingFraction <= 0.15) return 'danger';
  if (remainingFraction <= 0.35) return 'warn';
  return 'ok';
}

export function bucketShortLabel(b: UsageBucket): string {
  if (b.window === '5h') return '5h';
  if (b.window === 'weekly') return '周';
  return b.name;
}

export function bucketFullLabel(b: UsageBucket): string {
  if (b.window === '5h') return '5 小时额度';
  if (b.window === 'weekly') return '每周额度';
  return b.name;
}

export function sortBuckets(buckets: readonly UsageBucket[]): UsageBucket[] {
  const rank = (b: UsageBucket): number => (b.window === '5h' ? 0 : b.window === 'weekly' ? 1 : 2);
  return [...buckets].sort((a, b) => rank(a) - rank(b));
}

export function fmtResetCountdown(resetTime: string, nowMs: number): string {
  if (!resetTime) return '';
  const target = Date.parse(resetTime);
  if (!Number.isFinite(target) || target <= 0) return '';
  const diffMs = target - nowMs;
  if (diffMs <= 0) return '即将重置';
  const totalMins = Math.ceil(diffMs / 60_000);
  if (totalMins < 60) return `${totalMins} 分钟后重置`;
  const totalHours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (totalHours < 24) {
    return mins > 0 ? `${totalHours} 小时 ${mins} 分后重置` : `${totalHours} 小时后重置`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days} 天 ${hours} 小时后重置` : `${days} 天后重置`;
}

export function pickUsageGroupForModel(usage: UsageSnapshot | null, modelName?: string): UsageGroup | null {
  if (!usage || !usage.available || usage.groups.length === 0) return null;
  const hay = (modelName || '').toLowerCase();
  const isThirdParty = /(?:^|[^a-z0-9])(claude|gpt|opus|sonnet|haiku|o1|o3|o4|codex)(?:$|[^a-z0-9])/.test(hay);
  if (isThirdParty) {
    const match = usage.groups.find((g) => /claude|gpt|3p/i.test(g.name));
    if (match) return match;
  } else {
    const match = usage.groups.find((g) => /gemini/i.test(g.name));
    if (match) return match;
  }
  return usage.groups[0];
}

export interface QuotaBadgeSummary {
  text: string;
  title: string;
  tone: QuotaTone;
}

export function buildQuotaBadgeSummary(
  usage: UsageSnapshot | null,
  modelName?: string,
  nowMs = Date.now(),
): QuotaBadgeSummary | null {
  const group = pickUsageGroupForModel(usage, modelName);
  if (!group || group.buckets.length === 0) return null;
  const ordered = sortBuckets(group.buckets);
  const parts = ordered.map((b) => `${bucketShortLabel(b)} ${Math.round(b.remainingFraction * 100)}%`);
  const minFrac = Math.min(...ordered.map((b) => b.remainingFraction));
  const detailLines = ordered.map((b) => {
    const pct = `${Math.round(b.remainingFraction * 100)}%`;
    const cd = fmtResetCountdown(b.resetTime, nowMs);
    return `${bucketFullLabel(b)}剩余 ${pct}${cd ? `（${cd}）` : ''}`;
  });
  return {
    text: `额度 ${parts.join(' · ')}`,
    title: `${group.name}\n${detailLines.join('\n')}\n点击前往「洞察」查看全部账号额度`,
    tone: quotaToneOf(minFrac),
  };
}

export function UsageQuotaCard(props: {
  usage: UsageSnapshot | null;
  loading?: boolean;
  syncing?: boolean;
  locale: Locale;
}) {
  const { usage, loading, syncing = false, locale } = props;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
  }, [usage?.fetchedAt]);

  useEffect(() => {
    if (!usage?.available) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [usage?.available]);

  const groups = useMemo(
    () =>
      usage?.available
        ? usage.groups.map((g) => ({
            ...g,
            buckets: sortBuckets(g.buckets),
          }))
        : [],
    [usage],
  );

  if (!usage?.available || groups.length === 0) return null;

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
      right={statusText ? <span className="lc-card-sub">{statusText}</span> : undefined}
    >
      <div className="lc-quota-groups">
        {groups.map((group) => (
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
