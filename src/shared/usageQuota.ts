import type { UsageBucket, UsageGroup, UsageSnapshot } from './types.ts';

export type QuotaTone = 'ok' | 'warn' | 'danger';
export type QuotaPaceMode = 'workday' | 'linear';

export interface QuotaPace {
  expectedRemainingFraction: number;
  deltaFraction: number;
  status: 'fast' | 'steady' | 'slow';
  mode: QuotaPaceMode;
}

const WINDOW_DURATION_MS: Record<string, number> = {
  '5h': 5 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
};

export const WORKDAY_START_HOUR = 9;
export const WORKDAY_END_HOUR = 21;

function workdayMsBetween(fromMs: number, toMs: number): number {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return 0;
  let total = 0;
  const startDay = new Date(fromMs);
  const cursor = new Date(startDay.getFullYear(), startDay.getMonth(), startDay.getDate());
  while (cursor.getTime() < toMs) {
    const y = cursor.getFullYear();
    const m = cursor.getMonth();
    const day = cursor.getDate();
    const dow = cursor.getDay();
    if (dow >= 1 && dow <= 5) {
      const winStart = new Date(y, m, day, WORKDAY_START_HOUR, 0, 0, 0).getTime();
      const winEnd = new Date(y, m, day, WORKDAY_END_HOUR, 0, 0, 0).getTime();
      const lo = Math.max(fromMs, winStart);
      const hi = Math.min(toMs, winEnd);
      if (hi > lo) total += hi - lo;
    }
    cursor.setDate(day + 1);
  }
  return total;
}

export function computeQuotaPace(
  bucket: Pick<UsageBucket, 'window' | 'resetTime' | 'remainingFraction'>,
  nowMs = Date.now(),
  weeklyMode: QuotaPaceMode = 'workday',
): QuotaPace | null {
  const durationMs = WINDOW_DURATION_MS[bucket.window];
  if (!durationMs || !bucket.resetTime) return null;
  const resetMs = Date.parse(bucket.resetTime);
  if (!Number.isFinite(resetMs) || resetMs <= 0) return null;
  const rawRemainMs = resetMs - nowMs;
  if (!Number.isFinite(rawRemainMs) || rawRemainMs <= 0 || rawRemainMs >= durationMs) {
    return null;
  }

  let expectedRemainingFraction: number;
  let mode: QuotaPaceMode;
  if (bucket.window === 'weekly' && weeklyMode === 'workday') {
    const totalWorkMs = workdayMsBetween(resetMs - durationMs, resetMs);
    if (totalWorkMs <= 0) return null;
    expectedRemainingFraction = workdayMsBetween(nowMs, resetMs) / totalWorkMs;
    mode = 'workday';
  } else {
    expectedRemainingFraction = rawRemainMs / durationMs;
    mode = 'linear';
  }

  if (!Number.isFinite(expectedRemainingFraction) || expectedRemainingFraction <= 0 || expectedRemainingFraction >= 1) {
    return null;
  }
  const remaining = Math.max(0, Math.min(1, Number.isFinite(bucket.remainingFraction) ? bucket.remainingFraction : 0));
  const deltaFraction = remaining - expectedRemainingFraction;
  const status: QuotaPace['status'] =
    (remaining <= 0 && expectedRemainingFraction > 0.02) || deltaFraction <= -0.1
      ? 'fast'
      : deltaFraction >= 0.1
        ? 'slow'
        : 'steady';
  return { expectedRemainingFraction, deltaFraction, status, mode };
}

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

export function bucketCompactLabel(b: UsageBucket): string {
  if (b.window === '5h') return '5 小时';
  if (b.window === 'weekly') return '周额度';
  return b.name;
}

export function bucketFullLabel(b: UsageBucket): string {
  if (b.window === '5h') return '5 小时额度';
  if (b.window === 'weekly') return '每周额度';
  return b.name;
}

export function shortGroupLabel(groupName: string): string {
  const hasGemini = /gemini/i.test(groupName);
  const hasClaude = /claude/i.test(groupName);
  const hasGpt = /gpt/i.test(groupName);
  if (hasGemini && !hasClaude && !hasGpt) return 'Gemini';
  if (!hasGemini && hasClaude && hasGpt) return 'Claude/GPT';
  if (!hasGemini && hasClaude) return 'Claude';
  if (!hasGemini && hasGpt) return 'GPT';
  return groupName;
}

export function sortBuckets(buckets: readonly UsageBucket[]): UsageBucket[] {
  const rank = (b: UsageBucket): number => (b.window === '5h' ? 0 : b.window === 'weekly' ? 1 : 2);
  return [...buckets].sort((a, b) => rank(a) - rank(b));
}

export function collectUsageBucketIds(usage: UsageSnapshot | null): string[] {
  if (!usage?.available) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const g of usage.groups) {
    for (const b of sortBuckets(g.buckets)) {
      if (!seen.has(b.id)) {
        seen.add(b.id);
        out.push(b.id);
      }
    }
  }
  return out;
}

export function effectiveSelectedQuotaIds(
  usage: UsageSnapshot | null,
  selectedIds: readonly string[],
): Set<string> {
  const allIds = collectUsageBucketIds(usage);
  if (allIds.length === 0) return new Set();
  if (selectedIds.length === 0) return new Set(allIds);
  const available = new Set(allIds);
  const matched = selectedIds.filter((id) => available.has(id));
  return matched.length > 0 ? new Set(matched) : new Set(allIds);
}

export function fmtResetCountdown(resetTime: string, nowMs: number): string {
  if (!resetTime) return '';
  const target = Date.parse(resetTime);
  if (!Number.isFinite(target) || target <= 0) return '';
  const diffMs = target - nowMs;
  if (diffMs <= 0) return '即将重置';
  const totalMins = Math.ceil(diffMs / 60_000);
  if (totalMins < 60) return `${totalMins}分钟后重置`;
  const totalHours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (totalHours < 24) {
    return mins > 0 ? `${totalHours}小时${mins}分后重置` : `${totalHours}小时后重置`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}天${hours}小时后重置` : `${days}天后重置`;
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
  _modelName?: string,
  selectedBucketIds: readonly string[] = [],
  nowMs = Date.now(),
): QuotaBadgeSummary | null {
  if (!usage || !usage.available || usage.groups.length === 0) return null;

  const activeSet = effectiveSelectedQuotaIds(usage, selectedBucketIds);
  const selectedGroups = usage.groups
    .map((group) => ({
      group,
      buckets: sortBuckets(group.buckets).filter((b) => activeSet.has(b.id)),
    }))
    .filter((entry) => entry.buckets.length > 0);

  if (selectedGroups.length === 0) return null;

  const showGroupPrefix = usage.groups.length > 1;
  const multiGroup = selectedGroups.length > 1;

  const groupParts = selectedGroups.map(({ group, buckets }) => {
    const items = buckets.map((b) => `${bucketShortLabel(b)} ${Math.round(b.remainingFraction * 100)}%`);
    if (!showGroupPrefix) return items.join(' · ');
    return `${shortGroupLabel(group.name)} ${items.join('/')}`;
  });

  const allChosen = selectedGroups.flatMap(({ group, buckets }) => buckets.map((bucket) => ({ group, bucket })));
  const minFrac = Math.min(...allChosen.map((p) => p.bucket.remainingFraction));
  const detailLines = allChosen.map(({ group, bucket }) => {
    const pct = `${Math.round(bucket.remainingFraction * 100)}%`;
    const cd = fmtResetCountdown(bucket.resetTime, nowMs);
    const gPrefix = showGroupPrefix ? `${shortGroupLabel(group.name)} · ` : '';
    return `${gPrefix}${bucketFullLabel(bucket)}剩余 ${pct}${cd ? `（${cd}）` : ''}`;
  });
  const headerLine = multiGroup ? '已选账号额度' : selectedGroups[0].group.name;
  return {
    text: `额度 ${groupParts.join(' · ')}`,
    title: `${headerLine}\n${detailLines.join('\n')}\n点击前往「洞察」查看或自定义显示项`,
    tone: quotaToneOf(minFrac),
  };
}
