import type {
  CacheSurvivalBucketKey,
  CacheSurvivalModelFamily,
  CacheSurvivalModelGroup,
  CacheSurvivalSummary,
  InsightsDailyPoint,
  InsightsPreset,
} from '../../shared/types.ts';
import {
  buildSurvivalBucketStats,
  CACHE_SURVIVAL_ALIVE_RATIO,
  CACHE_SURVIVAL_BUCKET_KEY_SET,
  CACHE_SURVIVAL_FAMILIES,
  CACHE_SURVIVAL_FAMILY_LABEL,
  CACHE_SURVIVAL_MIN_PREV_CTX,
} from '../../shared/cacheSurvival.ts';
import { toLocalDateKey } from '../../shared/format.ts';
import {
  type getAllCachedConvMeta,
  isKnownTopLevelConversation,
} from '../conversationService.ts';
import { registerProjectName } from '../transcript/index.ts';
import { isUnsafeObjectKey } from '../transcript/index.ts';
import { canonicalProjectPathFromWorkspaceRoot } from '../workspaceConfig.ts';
import {
  addSurvivalTuple,
  CACHE_SURVIVAL_FAMILY_SET,
  dateDaysAgo,
  isPlainObj,
  isValidDateKey,
  sanitizeParentId,
  weekStartOf,
  type IndexedCacheSurvivalMap,
  type IndexedSessionSummary,
} from './schema.ts';

export type SubagentOwner =
  | { kind: 'live'; ownerId: string }
  | { kind: 'deleted'; ownerId: string }
  | { kind: 'unattributed' };

export interface OwnershipResolution {
  deletedIds: Set<string>;
  knownTopLevelIds: Set<string>;
  subagentIds: Set<string>;
  directParentMap: Map<string, string>;
  subOwnerMap: Map<string, SubagentOwner>;
  cacheDirty: boolean;
}

export function resolveSubagentOwnership(params: {
  indexMap: ReadonlyMap<string, IndexedSessionSummary>;
  allDiskIds: ReadonlySet<string>;
  hasReadableBrain: boolean;
  convMetaMap: ReturnType<typeof getAllCachedConvMeta>;
  topReady: boolean;
  detectSubagent: (id: string, mtime: number) => { isSubagent: boolean; parentId: string };
}): OwnershipResolution {
  const { indexMap, allDiskIds, hasReadableBrain, convMetaMap, topReady, detectSubagent } = params;
  let cacheDirty = false;
  const deletedIds = new Set<string>();
  const knownTopLevelIds = new Set<string>();
  const subagentIds = new Set<string>();
  const directParentMap = new Map<string, string>();
  for (const [id, s] of indexMap.entries()) {
    const isDeleted = Boolean(s.deletedAt) || (hasReadableBrain && !allDiskIds.has(id));
    if (isDeleted) deletedIds.add(id);
    const meta = isDeleted ? undefined : convMetaMap.get(id);
    const pid = meta?.projectId || s.projectId;
    const projSeed = s.projectPath || s.workspaceRoot;
    if (!isDeleted && pid && projSeed) {
      registerProjectName(pid, projSeed, false);
    }
    const metaParentId = sanitizeParentId(meta?.parentConversationId, id);
    const isKnownTopLevel = !isDeleted && !metaParentId && isKnownTopLevelConversation(id);
    if (isKnownTopLevel) knownTopLevelIds.add(id);
    if (isKnownTopLevel && (s.isSubagent || s.parentId)) {
      delete s.isSubagent;
      delete s.parentId;
      cacheDirty = true;
    }
    if (s.isSubagent) {
      subagentIds.add(id);
      if (metaParentId && s.parentId !== metaParentId) {
        s.parentId = metaParentId;
        cacheDirty = true;
      } else if (!isDeleted && !s.parentId) {
        const diskInfo = detectSubagent(id, s.mtime);
        const diskParent = sanitizeParentId(diskInfo.parentId, id);
        if (diskParent) {
          s.parentId = diskParent;
          cacheDirty = true;
        }
      }
    } else if (!isDeleted) {
      const diskInfo =
        !metaParentId && !isKnownTopLevel && !meta?.title && !s.firstSnippet && !s.lastUser
          ? detectSubagent(id, s.mtime)
          : { isSubagent: false, parentId: '' };
      const confirmedSubagent = Boolean(metaParentId) || diskInfo.isSubagent;
      if (confirmedSubagent) {
        s.isSubagent = true;
        const resolvedParent = metaParentId || sanitizeParentId(diskInfo.parentId, id);
        if (resolvedParent && s.parentId !== resolvedParent) {
          s.parentId = resolvedParent;
        }
        cacheDirty = true;
        subagentIds.add(id);
      } else if (!isKnownTopLevel && !meta?.title && !s.firstSnippet && !s.lastUser && topReady) {
        // Soft fallback while RPC/topLevelIds is settled; do not persist to avoid sticky misdetection on fresh sessions
        subagentIds.add(id);
      }
    }
    const directParent = metaParentId || sanitizeParentId(s.parentId, id);
    if (directParent) {
      directParentMap.set(id, directParent);
    }
  }

  // Backfill parent links from indexed parent.childIds (invoke_subagent + swarm members.json)
  for (const [pid, ps] of indexMap.entries()) {
    if (!ps.childIds || ps.childIds.length === 0) continue;
    for (const rawCid of ps.childIds) {
      const cid = sanitizeParentId(rawCid, pid);
      if (!cid || knownTopLevelIds.has(cid) || directParentMap.get(pid) === cid) continue;
      if (!directParentMap.has(cid)) {
        directParentMap.set(cid, pid);
      }
      const child = indexMap.get(cid);
      if (child) {
        if (!subagentIds.has(cid)) {
          subagentIds.add(cid);
          if (!child.isSubagent) {
            child.isSubagent = true;
            cacheDirty = true;
          }
        }
        if (!child.parentId) {
          child.parentId = pid;
          cacheDirty = true;
        }
      }
    }
  }

    const resolveSubagentOwner = (subId: string): SubagentOwner => {
    const visited = new Set<string>([subId]);
    let cur = subId;
    for (let depth = 0; depth < 16; depth++) {
      let next = directParentMap.get(cur) || '';
      if (!next) {
        const metaRoot = sanitizeParentId(convMetaMap.get(cur)?.rootConversationId, cur);
        if (metaRoot) next = metaRoot;
      }
      if (!next || visited.has(next)) break;
      visited.add(next);
      if (indexMap.has(next) && !subagentIds.has(next)) {
        return deletedIds.has(next) ? { kind: 'deleted', ownerId: next } : { kind: 'live', ownerId: next };
      }
      if (!indexMap.has(next)) {
        const metaRoot = sanitizeParentId(convMetaMap.get(cur)?.rootConversationId, cur);
        if (metaRoot && metaRoot !== next && !visited.has(metaRoot) && indexMap.has(metaRoot) && !subagentIds.has(metaRoot)) {
          return deletedIds.has(metaRoot) ? { kind: 'deleted', ownerId: metaRoot } : { kind: 'live', ownerId: metaRoot };
        }
      }
      cur = next;
    }
    return { kind: 'unattributed' };
  };

  const subOwnerMap = new Map<string, SubagentOwner>();
  for (const subId of subagentIds) {
    subOwnerMap.set(subId, resolveSubagentOwner(subId));
  }

  return {
    deletedIds,
    knownTopLevelIds,
    subagentIds,
    directParentMap,
    subOwnerMap,
    cacheDirty,
  };
}

export interface InsightsTimeSeries {
  daily7: InsightsDailyPoint[];
  trend: InsightsDailyPoint[];
  trendUnit: 'hour' | 'day' | 'week';
  trendTruncated: boolean;
  heatmap56: InsightsDailyPoint[];
  heatmap: InsightsDailyPoint[];
}

export function buildInsightsTimeSeries(params: {
  indexMap: ReadonlyMap<string, IndexedSessionSummary>;
  subagentIds: ReadonlySet<string>;
  subOwnerMap: ReadonlyMap<string, SubagentOwner>;
  preset: InsightsPreset;
  from: string;
  to: string;
  isCustomValid: boolean;
  now: Date;
}): InsightsTimeSeries {
  const { indexMap, subagentIds, subOwnerMap, preset, from, to, isCustomValid, now } = params;
  // Build 56-day heatmap (aligned to 8 full weeks ending today), 7-day chart & range-aware trend
  const dayAgg = new Map<string, { billedTokens: number; turns: number; sessions: Set<string>; toolCalls: number }>();
  const hourAgg = new Map<string, { billedTokens: number; turns: number; sessions: Set<string>; toolCalls: number }>();
  for (const [id, s] of indexMap.entries()) {
    const isSub = subagentIds.has(id);
    const owner = isSub ? subOwnerMap.get(id) : undefined;
    for (const [day, d] of Object.entries(s.daily)) {
      let bucket = dayAgg.get(day);
      if (!bucket) {
        bucket = { billedTokens: 0, turns: 0, sessions: new Set(), toolCalls: 0 };
        dayAgg.set(day, bucket);
      }
      bucket.billedTokens += d.billedTokens;
      bucket.turns += d.turns;
      bucket.toolCalls += d.toolCalls;
      if (!isSub) bucket.sessions.add(id);
      else if (owner?.kind === 'live' && (d.billedTokens > 0 || d.turns > 0)) bucket.sessions.add(owner.ownerId);
    }
    if (s.hourly) {
      for (const [hr, d] of Object.entries(s.hourly)) {
        let hBucket = hourAgg.get(hr);
        if (!hBucket) {
          hBucket = { billedTokens: 0, turns: 0, sessions: new Set(), toolCalls: 0 };
          hourAgg.set(hr, hBucket);
        }
        hBucket.billedTokens += d.billedTokens;
        hBucket.turns += d.turns;
        hBucket.toolCalls += d.toolCalls;
        if (!isSub) hBucket.sessions.add(id);
        else if (owner?.kind === 'live' && (d.billedTokens > 0 || d.turns > 0)) hBucket.sessions.add(owner.ownerId);
      }
    }
  }

  const daily7: InsightsDailyPoint[] = [];
  for (let i = 6; i >= 0; i--) {
    const day = dateDaysAgo(i, now);
    const b = dayAgg.get(day);
    daily7.push({
      day,
      label: day.slice(5),
      billedTokens: b?.billedTokens || 0,
      turns: b?.turns || 0,
      sessions: b?.sessions.size || 0,
      toolCalls: b?.toolCalls || 0,
    });
  }

  let trendUnit: 'hour' | 'day' | 'week' = 'day';
  let trendTruncated = false;
  let trend: InsightsDailyPoint[] = [];
  if (preset === 'today') {
    trendUnit = 'hour';
    const today = dateDaysAgo(0, now);
    for (let h = 0; h < 24; h++) {
      const hh = String(h).padStart(2, '0');
      const key = `${today} ${hh}`;
      const b = hourAgg.get(key);
      trend.push({
        day: today,
        label: `${hh}:00`,
        billedTokens: b?.billedTokens || 0,
        turns: b?.turns || 0,
        sessions: b?.sessions.size || 0,
        toolCalls: b?.toolCalls || 0,
      });
    }
  } else if (preset === '7d') {
    trendUnit = 'day';
    trend = daily7;
  } else if (preset === '30d') {
    trendUnit = 'day';
    for (let i = 29; i >= 0; i--) {
      const day = dateDaysAgo(i, now);
      const b = dayAgg.get(day);
      trend.push({
        day,
        label: day.slice(5),
        billedTokens: b?.billedTokens || 0,
        turns: b?.turns || 0,
        sessions: b?.sessions.size || 0,
        toolCalls: b?.toolCalls || 0,
      });
    }
  } else {
    // 'all' or 'custom': use daily if <= 31 days span, otherwise aggregate by week
    const activeDays = [...dayAgg.keys()].filter((d) => d >= from && d <= to).sort();
    const earliest = isCustomValid ? from : activeDays[0] || dateDaysAgo(6, now);
    const latest = isCustomValid ? to : activeDays[activeDays.length - 1] || to;
    const spanDays = Math.max(
      1,
      Math.round((Date.parse(`${latest}T00:00:00`) - Date.parse(`${earliest}T00:00:00`)) / 86_400_000) + 1,
    );
    if (spanDays <= 31) {
      trendUnit = 'day';
      const totalDays = isCustomValid ? spanDays : Math.max(7, spanDays);
      const startDate = new Date(`${latest}T00:00:00`);
      startDate.setDate(startDate.getDate() - (totalDays - 1));
      for (let i = 0; i < totalDays; i++) {
        const cur = new Date(startDate);
        cur.setDate(startDate.getDate() + i);
        const day = toLocalDateKey(cur.getTime());
        if (day < from || day > to) continue;
        const b = dayAgg.get(day);
        trend.push({
          day,
          label: day.slice(5),
          billedTokens: b?.billedTokens || 0,
          turns: b?.turns || 0,
          sessions: b?.sessions.size || 0,
          toolCalls: b?.toolCalls || 0,
        });
      }
    } else {
      trendUnit = 'week';
      const weekAgg = new Map<string, { billedTokens: number; turns: number; sessions: Set<string>; toolCalls: number }>();
      for (const [day, b] of dayAgg.entries()) {
        if (day < from || day > to) continue;
        const wk = weekStartOf(day);
        let wb = weekAgg.get(wk);
        if (!wb) {
          wb = { billedTokens: 0, turns: 0, sessions: new Set(), toolCalls: 0 };
          weekAgg.set(wk, wb);
        }
        wb.billedTokens += b.billedTokens;
        wb.turns += b.turns;
        wb.toolCalls += b.toolCalls;
        for (const sid of b.sessions) wb.sessions.add(sid);
      }
      const allWeeks = [...weekAgg.keys()].sort();
      if (allWeeks.length > 16) trendTruncated = true;
      const weeks = allWeeks.slice(-16);
      for (const wk of weeks) {
        const wb = weekAgg.get(wk)!;
        trend.push({
          day: wk,
          label: wk.slice(5),
          billedTokens: wb.billedTokens,
          turns: wb.turns,
          sessions: wb.sessions.size,
          toolCalls: wb.toolCalls,
        });
      }
    }
  }

  const heatmap56: InsightsDailyPoint[] = [];
  for (let i = 55; i >= 0; i--) {
    const day = dateDaysAgo(i, now);
    const b = dayAgg.get(day);
    heatmap56.push({
      day,
      billedTokens: b?.billedTokens || 0,
      turns: b?.turns || 0,
      sessions: b?.sessions.size || 0,
      toolCalls: b?.toolCalls || 0,
    });
  }

  // Dynamic Monday-aligned calendar heatmap: earliest active week to today, clamped to [26, 52] weeks
  const todayStr = dateDaysAgo(0, now);
  const todayMondayStr = weekStartOf(todayStr);
  const minStartDate = new Date(`${todayMondayStr}T00:00:00`);
  minStartDate.setDate(minStartDate.getDate() - 25 * 7);
  const minStartStr = toLocalDateKey(minStartDate.getTime());
  const maxStartDate = new Date(`${todayMondayStr}T00:00:00`);
  maxStartDate.setDate(maxStartDate.getDate() - 51 * 7);
  const maxStartStr = toLocalDateKey(maxStartDate.getTime());

  let earliestActiveDay = '';
  for (const [day, b] of dayAgg.entries()) {
    if (!isValidDateKey(day) || day > todayStr) continue;
    if (b.billedTokens <= 0 && b.sessions.size <= 0) continue;
    if (!earliestActiveDay || day < earliestActiveDay) earliestActiveDay = day;
  }
  let heatmapStartStr = minStartStr;
  if (earliestActiveDay) {
    const earliestMonday = weekStartOf(earliestActiveDay);
    if (earliestMonday < maxStartStr) heatmapStartStr = maxStartStr;
    else if (earliestMonday < minStartStr) heatmapStartStr = earliestMonday;
  }

  const heatmap: InsightsDailyPoint[] = [];
  const hmCur = new Date(`${heatmapStartStr}T00:00:00`);
  for (let guard = 0; guard < 371; guard++) {
    const day = toLocalDateKey(hmCur.getTime());
    if (day > todayStr) break;
    const b = dayAgg.get(day);
    heatmap.push({
      day,
      billedTokens: b?.billedTokens || 0,
      turns: b?.turns || 0,
      sessions: b?.sessions.size || 0,
      toolCalls: b?.toolCalls || 0,
    });
    hmCur.setDate(hmCur.getDate() + 1);
  }

  return {
    daily7,
    trend,
    trendUnit,
    trendTruncated,
    heatmap56,
    heatmap,
  };
}

export function projectPathOf(proj: { path?: string }): string | undefined {
  if (!proj.path) return undefined;
  return canonicalProjectPathFromWorkspaceRoot(proj.path) || proj.path;
}

export function projectKeyOf(proj: { id: string; name: string; path?: string }): string {
  return projectPathOf(proj) || proj.id || proj.name;
}

export function disambiguateProjectNames(
  entries: ReadonlyArray<{ key: string; name: string; path?: string }>,
): Map<string, string> {
  const byName = new Map<string, Array<{ key: string; name: string; path?: string }>>();
  for (const e of entries) {
    const list = byName.get(e.name) || [];
    list.push(e);
    byName.set(e.name, list);
  }
  const out = new Map<string, string>();
  for (const [baseName, group] of byName.entries()) {
    if (group.length <= 1) {
      if (group[0]) out.set(group[0].key, baseName);
      continue;
    }
    const segs = group.map((e) => (e.path ? e.path.replace(/\/+$/, '').split('/').filter(Boolean) : []));
    for (let i = 0; i < group.length; i++) {
      const e = group[i];
      const s = segs[i];
      if (s.length < 2) {
        out.set(e.key, `${baseName} (${e.key.slice(0, 6)})`);
        continue;
      }
      let depth = 2;
      while (depth < s.length) {
        const cand = s.slice(-depth).join('/');
        const dup = segs.some(
          (other, j) => j !== i && other.length >= depth && other.slice(-depth).join('/') === cand,
        );
        if (!dup) break;
        depth++;
      }
      out.set(e.key, s.slice(-depth).join('/'));
    }
  }
  return out;
}

export function createCacheSurvivalAccumulator(): {
  merge: (src: IndexedCacheSurvivalMap | undefined) => void;
  finalize: () => CacheSurvivalSummary;
} {
  const survivalByFamily = Object.create(null) as IndexedCacheSurvivalMap;
  const survivalAll = Object.create(null) as Record<string, [number, number, number]>;
  let survivalTotal = 0;

  const merge = (src: IndexedCacheSurvivalMap | undefined): void => {
    if (!src) return;
    for (const [fam, bMap] of Object.entries(src)) {
      if (isUnsafeObjectKey(fam) || !CACHE_SURVIVAL_FAMILY_SET.has(fam) || !isPlainObj(bMap)) continue;
      for (const [bKey, tuple] of Object.entries(bMap)) {
        if (
          isUnsafeObjectKey(bKey) ||
          !CACHE_SURVIVAL_BUCKET_KEY_SET.has(bKey) ||
          !Array.isArray(tuple) ||
          tuple.length !== 3
        ) {
          continue;
        }
        const tot = Number(tuple[0]) || 0;
        const alive = Number(tuple[1]) || 0;
        const zero = Number(tuple[2]) || 0;
        if (tot <= 0) continue;
        survivalTotal += tot;
        addSurvivalTuple(
          survivalByFamily,
          fam as CacheSurvivalModelFamily,
          bKey as CacheSurvivalBucketKey,
          tot,
          alive,
          zero,
        );
        const curAll = Object.prototype.hasOwnProperty.call(survivalAll, bKey) ? survivalAll[bKey] : undefined;
        if (curAll) {
          curAll[0] += tot;
          curAll[1] += alive;
          curAll[2] += zero;
        } else {
          survivalAll[bKey] = [tot, alive, zero];
        }
      }
    }
  };

  const finalize = (): CacheSurvivalSummary => {
    const survivalByModel: CacheSurvivalModelGroup[] = [];
    for (const fam of CACHE_SURVIVAL_FAMILIES) {
      const famMap = Object.prototype.hasOwnProperty.call(survivalByFamily, fam) ? survivalByFamily[fam] : undefined;
      if (!famMap) continue;
      let famTotal = 0;
      for (const tuple of Object.values(famMap)) famTotal += tuple[0];
      if (famTotal <= 0) continue;
      survivalByModel.push({
        family: fam,
        label: CACHE_SURVIVAL_FAMILY_LABEL[fam],
        total: famTotal,
        buckets: buildSurvivalBucketStats(famMap),
      });
    }
    survivalByModel.sort((a, b) => b.total - a.total);
    return {
      minPrevCtxTokens: CACHE_SURVIVAL_MIN_PREV_CTX,
      aliveThresholdPct: Math.round(CACHE_SURVIVAL_ALIVE_RATIO * 100),
      total: survivalTotal,
      all: buildSurvivalBucketStats(survivalAll),
      byModel: survivalByModel,
    };
  };

  return { merge, finalize };
}
