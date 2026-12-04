import type { UsageBucket, UsageGroup, UsageSnapshot } from './types.ts';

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

export function shortGroupLabel(groupName: string): string {
  if (/gemini/i.test(groupName)) return 'Gemini';
  if (/claude|gpt/i.test(groupName)) return 'Claude/GPT';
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
  selectedBucketIds: readonly string[] = [],
  nowMs = Date.now(),
): QuotaBadgeSummary | null {
  if (!usage || !usage.available || usage.groups.length === 0) return null;

  const allIds = collectUsageBucketIds(usage);
  const activeSet = effectiveSelectedQuotaIds(usage, selectedBucketIds);
  const isCustomFilter = activeSet.size > 0 && activeSet.size < allIds.length;
  const modelGroup = pickUsageGroupForModel(usage, modelName);

  let chosenPairs: Array<{ group: UsageGroup; bucket: UsageBucket }> = [];
  if (isCustomFilter) {
    for (const g of usage.groups) {
      for (const b of sortBuckets(g.buckets)) {
        if (activeSet.has(b.id)) chosenPairs.push({ group: g, bucket: b });
      }
    }
  } else {
    if (!modelGroup || modelGroup.buckets.length === 0) return null;
    chosenPairs = sortBuckets(modelGroup.buckets).map((bucket) => ({ group: modelGroup, bucket }));
  }

  if (chosenPairs.length === 0) return null;

  const distinctGroups = new Set(chosenPairs.map((p) => p.group.name));
  const multiGroup = distinctGroups.size > 1;
  const mismatchesModel =
    isCustomFilter && Boolean(modelGroup && chosenPairs[0].group.name !== modelGroup.name);
  const showGroupPrefix = multiGroup || mismatchesModel;

  const parts = chosenPairs.map(({ group, bucket }) => {
    const prefix = showGroupPrefix ? `${shortGroupLabel(group.name)} ` : '';
    return `${prefix}${bucketShortLabel(bucket)} ${Math.round(bucket.remainingFraction * 100)}%`;
  });
  const minFrac = Math.min(...chosenPairs.map((p) => p.bucket.remainingFraction));
  const detailLines = chosenPairs.map(({ group, bucket }) => {
    const pct = `${Math.round(bucket.remainingFraction * 100)}%`;
    const cd = fmtResetCountdown(bucket.resetTime, nowMs);
    const gPrefix = showGroupPrefix ? `${shortGroupLabel(group.name)} · ` : '';
    return `${gPrefix}${bucketFullLabel(bucket)}剩余 ${pct}${cd ? `（${cd}）` : ''}`;
  });
  const headerLine = multiGroup ? '已选账号额度' : chosenPairs[0].group.name;
  return {
    text: `额度 ${parts.join(' · ')}`,
    title: `${headerLine}\n${detailLines.join('\n')}\n点击前往「洞察」查看或自定义显示项`,
    tone: quotaToneOf(minFrac),
  };
}
