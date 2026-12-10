import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  InsightsPreset,
  InsightsSnapshot,
  SubagentUsageSummary,
} from '../../shared/types.ts';
import { toLocalDateKey } from '../../shared/format.ts';
import {
  flushCompactionThresholdsForTests,
  isCompactionHistorySeeded,
  markCompactionHistorySeeded,
  resetCompactionThresholdsForTests,
} from '../compactionThresholds.ts';
import {
  getAllCachedConvMeta,
  ID_RE,
  isKnownTopLevelConversation,
  isTopLevelListLoaded,
  peekCachedConvMeta,
} from '../conversationService.ts';
import {
  analyzeConversation,
  getLocalSkillCatalog,
  invalidateConversationDirCache,
  listRecentConversations,
  registerProjectName,
  resolveProjectDisplay,
  resolveTranscriptPath,
} from '../transcript/index.ts';
import {
  isUnsafeObjectKey,
  peekConversationSubagentInfo,
} from '../transcript/index.ts';
import {
  isPlainObj,
  resolveRange,
  sanitizeLoadedSession,
  sanitizeParentId,
  type DiskCachePayload,
  type IndexableSessionSnapshot,
  type IndexedSessionSummary,
} from './schema.ts';
import { buildIndexedSummaryFromSnap } from './sessionStats.ts';
import {
  clearSubagentUsageCacheForTests,
  summarizeSessionSubagentUsageFromLedger,
} from './subagentUsage.ts';
import { buildInsightsTimeSeries, resolveSubagentOwnership } from './series.ts';
import { aggregateInsightsRange } from './aggregate.ts';

const MAX_CORPUS_SESSIONS = 250;
const MAX_DELETED_SESSIONS = 500;
const INDEX_MAP_MAX = MAX_CORPUS_SESSIONS + MAX_DELETED_SESSIONS;
const SLICE_BATCH = 2;

const indexMap = new Map<string, IndexedSessionSummary>();
const backfillState = {
  total: 0,
  indexed: 0,
  running: false,
  lastUpdated: 0,
  loadedDisk: false,
};

function cacheFilePath(version: 7 | 8 | 9 | 10 | 11 | 12 = 12): string {
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(homedir(), '.cache', 'agy-context');
  return join(dir, `insights-cache.v${version}.json`);
}

const pendingLegacyMigration = new Map<string, IndexedSessionSummary>();
let diskSaveDeferredForLegacy = false;

function reconcilePendingLegacyMigration(
  appDataDirs: readonly string[],
  allDiskIds?: ReadonlySet<string>,
  nowMs = Date.now(),
): boolean {
  if (pendingLegacyMigration.size === 0 || !areBrainsReadable(appDataDirs)) return false;
  let changed = false;
  for (const [id, clean] of pendingLegacyMigration.entries()) {
    if (indexMap.has(id)) continue;
    if (allDiskIds?.has(id) || appDataDirs.some((d) => Boolean(resolveTranscriptPath(d, id)))) continue;
    clean.deletedAt = nowMs;
    clean.lastUser = '';
    clean.firstSnippet = '';
    setIndexMapEntry(id, clean);
    changed = true;
  }
  pendingLegacyMigration.clear();
  const wasDeferred = diskSaveDeferredForLegacy;
  diskSaveDeferredForLegacy = false;
  return changed || wasDeferred;
}

function loadDiskCacheOnce(appDataDirs?: readonly string[]): void {
  if (backfillState.loadedDisk) {
    if (appDataDirs && appDataDirs.length > 0 && reconcilePendingLegacyMigration(appDataDirs)) {
      saveDiskCache();
    }
    return;
  }
  backfillState.loadedDisk = true;
  const p = cacheFilePath(12);
  try {
    if (existsSync(p)) {
      const parsed = JSON.parse(readFileSync(p, 'utf-8')) as DiskCachePayload;
      if (parsed?.version === 12 && isPlainObj(parsed.sessions)) {
        for (const [id, entry] of Object.entries(parsed.sessions)) {
          if (isUnsafeObjectKey(id)) continue;
          const clean = sanitizeLoadedSession(id, entry);
          if (clean) indexMap.set(id, clean);
        }
      }
      return;
    }
    // Preserve deleted-session ledger when upgrading from v11..v7 -> v12 (including sessions deleted
    // between restarts before the old version marked deletedAt); live sessions rebuild via backfill
    // so checkpoint billing and timed-output speed metrics are recomputed consistently.
    for (const legacyVer of [11, 10, 9, 8, 7] as const) {
      const legacyPath = cacheFilePath(legacyVer);
      if (!existsSync(legacyPath)) continue;
      try {
        const legacy = JSON.parse(readFileSync(legacyPath, 'utf-8')) as { version?: number; sessions?: unknown };
        if (legacy?.version !== legacyVer || !isPlainObj(legacy.sessions)) continue;
        let migrated = 0;
        for (const [id, entry] of Object.entries(legacy.sessions)) {
          if (isUnsafeObjectKey(id)) continue;
          const clean = sanitizeLoadedSession(id, entry, legacyVer === 7, legacyVer <= 10, true);
          if (!clean) continue;
          if (clean.deletedAt && clean.deletedAt > 0) {
            indexMap.set(id, clean);
            migrated++;
          } else {
            pendingLegacyMigration.set(id, clean);
          }
        }
        if (appDataDirs && appDataDirs.length > 0 && reconcilePendingLegacyMigration(appDataDirs)) {
          migrated++;
        }
        if (migrated > 0) saveDiskCache();
        return;
      } catch {
        // corrupted newer legacy cache -> fall through to older legacy version if present
      }
    }
  } catch {
    // ignore corrupted cache
  }
}

let diskSaveTimer: ReturnType<typeof setTimeout> | null = null;
let diskSaveDueAt = 0;
let pendingSavePath: string | null = null;
let diskWriteInFlight = false;
let diskWritePendingPath: string | null = null;
let diskWriteSeq = 0;
let diskWritePromise: Promise<void> | null = null;
let backfillTimer: ReturnType<typeof setTimeout> | null = null;
let backfillGen = 0;
let backfillPendingRecheck: { dirs: string[]; force: boolean } | null = null;
const failedIndexMap = new Map<string, { mtime: number; size: number }>();
const subagentHintCache = new Map<string, { mtime: number; isSubagent: boolean; parentId: string }>();

function detectSubagentFromDisk(
  appDataDirs: readonly string[],
  id: string,
  mtime: number,
): { isSubagent: boolean; parentId: string } {
  const cached = subagentHintCache.get(id);
  if (cached && cached.mtime === mtime) return { isSubagent: cached.isSubagent, parentId: cached.parentId };
  let detected = false;
  let parentId = '';
  for (const dir of appDataDirs) {
    const info = peekConversationSubagentInfo(dir, id);
    if (info.isSubagent) {
      detected = true;
      parentId = info.parentId;
      break;
    }
  }
  subagentHintCache.delete(id);
  subagentHintCache.set(id, { mtime, isSubagent: detected, parentId });
  if (subagentHintCache.size > MAX_CORPUS_SESSIONS * 2) {
    const oldest = subagentHintCache.keys().next().value;
    if (oldest !== undefined) subagentHintCache.delete(oldest);
  }
  return { isSubagent: detected, parentId };
}

/**
 * Summarize billed token usage across all descendant subagent / swarm sessions
 * belonging to a top-level conversation (reuses lightweight stat-keyed usage cache
 * to avoid thrashing transcript parseCache on sessions with 64+ subagents, and falls
 * back to Insights disk ledger for deleted child sessions).
 */
export function summarizeSessionSubagentUsage(
  appDataDirs: readonly string[],
  rootId: string,
  rootSnap: IndexableSessionSnapshot,
): SubagentUsageSummary | undefined {
  if (!rootId || !ID_RE.test(rootId) || isUnsafeObjectKey(rootId)) return undefined;
  loadDiskCacheOnce(appDataDirs);
  return summarizeSessionSubagentUsageFromLedger(appDataDirs, rootId, rootSnap, indexMap);
}

/**
 * Look up a session's parent conversation ID from the persisted Insights ledger
 * (used as offline fallback when ConversationService metadata lacks parentConversationId).
 */
export function resolveParentIdFromLedger(convId: string, appDataDirs?: readonly string[]): string {
  if (!convId || !ID_RE.test(convId) || isUnsafeObjectKey(convId)) return '';
  loadDiskCacheOnce(appDataDirs);
  const self = indexMap.get(convId);
  const direct = sanitizeParentId(self?.parentId, convId);
  if (direct) return direct;
  for (const [pid, s] of indexMap.entries()) {
    if (pid !== convId && s.childIds?.includes(convId)) return pid;
  }
  return '';
}

function recordFailedIndex(id: string, mtime: number, size: number): void {
  failedIndexMap.delete(id);
  failedIndexMap.set(id, { mtime, size });
  if (failedIndexMap.size > MAX_CORPUS_SESSIONS) {
    const oldest = failedIndexMap.keys().next().value;
    if (oldest !== undefined) failedIndexMap.delete(oldest);
  }
}

function isKnownFailedIndex(id: string, mtime: number, size: number): boolean {
  const prev = failedIndexMap.get(id);
  return Boolean(prev && prev.mtime === mtime && prev.size === size);
}

function flushDiskCache(targetPath?: string): void {
  if (pendingLegacyMigration.size > 0) {
    // Do not write a partial v12 file before unreconciled legacy entries are checked against readable brain dirs
    diskSaveDeferredForLegacy = true;
    return;
  }
  const p = targetPath || cacheFilePath();
  if (diskWriteInFlight) {
    diskWritePendingPath = p;
    return;
  }
  diskWriteInFlight = true;
  diskWritePendingPath = null;
  const tmp = `${p}.${process.pid}.${Date.now()}.${++diskWriteSeq}.tmp`;
  try {
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    const sessions = Object.create(null) as Record<string, IndexedSessionSummary>;
    const liveEntries: Array<[string, IndexedSessionSummary]> = [];
    const deletedEntries: Array<[string, IndexedSessionSummary]> = [];
    for (const entry of indexMap.entries()) {
      if (entry[1].deletedAt) deletedEntries.push(entry);
      else liveEntries.push(entry);
    }
    liveEntries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    deletedEntries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    for (const [k, v] of liveEntries.slice(0, MAX_CORPUS_SESSIONS)) {
      if (!isUnsafeObjectKey(k)) sessions[k] = v;
    }
    for (const [k, v] of deletedEntries.slice(0, MAX_DELETED_SESSIONS)) {
      if (!isUnsafeObjectKey(k)) sessions[k] = v;
    }
    const payload = JSON.stringify({ version: 12, sessions });
    const run = writeFile(tmp, payload, { encoding: 'utf-8', mode: 0o600 })
      .then(() => rename(tmp, p))
      .catch(() => unlink(tmp).catch(() => {}))
      .finally(() => {
        diskWriteInFlight = false;
        if (diskWritePromise === run) diskWritePromise = null;
        const nextPath = diskWritePendingPath;
        diskWritePendingPath = null;
        if (nextPath) flushDiskCache(nextPath);
      });
    diskWritePromise = run;
  } catch {
    diskWriteInFlight = false;
  }
}

export async function flushInsightsDiskCacheForTests(): Promise<void> {
  if (diskSaveTimer) {
    const p = pendingSavePath || cacheFilePath();
    clearTimeout(diskSaveTimer);
    diskSaveTimer = null;
    diskSaveDueAt = 0;
    pendingSavePath = null;
    flushDiskCache(p);
  }
  while (diskWritePromise) {
    await diskWritePromise;
  }
  await flushCompactionThresholdsForTests();
}

function saveDiskCache(delayMs = 50): void {
  if (pendingLegacyMigration.size > 0) {
    diskSaveDeferredForLegacy = true;
    return;
  }
  // Capture target cache path synchronously so tests restoring env vars cannot redirect a delayed write onto host cache
  pendingSavePath = cacheFilePath();
  const nextDue = Date.now() + delayMs;
  if (diskSaveTimer) {
    if (nextDue >= diskSaveDueAt) return;
    clearTimeout(diskSaveTimer);
    diskSaveTimer = null;
  }
  diskSaveDueAt = nextDue;
  diskSaveTimer = setTimeout(() => {
    const p = pendingSavePath || cacheFilePath();
    diskSaveTimer = null;
    diskSaveDueAt = 0;
    pendingSavePath = null;
    flushDiskCache(p);
  }, delayMs);
  diskSaveTimer.unref?.();
}

export function resetInsightsStateForTests(): void {
  backfillGen++;
  backfillPendingRecheck = null;
  if (backfillTimer) {
    clearTimeout(backfillTimer);
    backfillTimer = null;
  }
  if (diskSaveTimer) {
    clearTimeout(diskSaveTimer);
    diskSaveTimer = null;
  }
  diskSaveDueAt = 0;
  pendingSavePath = null;
  diskWritePendingPath = null;
  indexMap.clear();
  pendingLegacyMigration.clear();
  diskSaveDeferredForLegacy = false;
  failedIndexMap.clear();
  subagentHintCache.clear();
  clearSubagentUsageCacheForTests();
  backfillState.total = 0;
  backfillState.indexed = 0;
  backfillState.running = false;
  backfillState.lastUpdated = 0;
  backfillState.loadedDisk = false;
  resetCompactionThresholdsForTests();
}

function setIndexMapEntry(id: string, summary: IndexedSessionSummary): void {
  indexMap.delete(id);
  indexMap.set(id, summary);
  if (indexMap.size > INDEX_MAP_MAX) {
    // Prefer evicting oldest deleted archive entry before live sessions
    let oldestDelKey: string | undefined;
    let oldestDelTs = Infinity;
    let oldestKey: string | undefined;
    let oldestTs = Infinity;
    for (const [k, v] of indexMap.entries()) {
      if (v.deletedAt && v.updatedAt < oldestDelTs) {
        oldestDelTs = v.updatedAt;
        oldestDelKey = k;
      }
      if (v.updatedAt < oldestTs) {
        oldestTs = v.updatedAt;
        oldestKey = k;
      }
    }
    const victim = oldestDelKey ?? oldestKey;
    if (victim !== undefined) indexMap.delete(victim);
  }
}

function indexSingleSession(
  appData: string,
  id: string,
  mtime: number,
  size: number,
  force = false,
): IndexedSessionSummary | null {
  const existing = indexMap.get(id);
  if (!force && existing && !existing.deletedAt && existing.mtime === mtime && existing.size === size) {
    return existing;
  }

  const snap = analyzeConversation(appData, id, { includeLocalConfig: false, retainIncremental: false });
  if (!snap) return null;

  const summary = buildIndexedSummaryFromSnap(appData, id, snap, mtime, size, existing);
  failedIndexMap.delete(id);
  setIndexMapEntry(id, summary);
  return summary;
}

const SYNC_DISK_DEBOUNCE_MS = 6_000;

/**
 * Sync an already-analyzed session snapshot into the insights ledger so viewed sessions
 * are captured immediately without extra transcript parsing.
 */
export function syncSessionIntoInsights(
  appData: string,
  id: string,
  snap: IndexableSessionSnapshot,
  mtime: number,
  size: number,
  appDataDirs?: readonly string[],
): void {
  if (!id || isUnsafeObjectKey(id) || !Number.isFinite(mtime) || mtime <= 0) return;
  loadDiskCacheOnce(appDataDirs);
  const existing = indexMap.get(id);
  if (existing && !existing.deletedAt && existing.mtime === mtime && existing.size === size) {
    const meta = peekCachedConvMeta(id);
    const freshWsRoot = snap.summary.workspaceRoot || undefined;
    const existingWsGone = Boolean(existing.workspaceRoot && !existsSync(existing.workspaceRoot));
    const staleFallbackWs =
      existingWsGone &&
      (!freshWsRoot ||
        freshWsRoot === existing.workspaceRoot ||
        existing.workspaceRoot!.startsWith(`${freshWsRoot.replace(/\/+$/, '')}/`));
    const wsRoot = staleFallbackWs ? existing.workspaceRoot : freshWsRoot || existing.workspaceRoot || undefined;
    let dirty = false;
    let wsRootChanged = false;
    if (wsRoot && existing.workspaceRoot !== wsRoot) {
      existing.workspaceRoot = wsRoot;
      wsRootChanged = true;
      dirty = true;
    }
    const projSeed = wsRootChanged ? wsRoot : existing.projectPath || wsRoot;
    if (meta?.projectId && projSeed) registerProjectName(meta.projectId, projSeed, false);
    const proj = resolveProjectDisplay(meta?.projectId || existing.projectId, projSeed, false);
    if (
      proj.id !== '__unlinked__' &&
      (!existing.projectName ||
        existing.projectName !== proj.name ||
        (proj.path && existing.projectPath !== proj.path) ||
        (meta?.projectId && existing.projectId !== meta.projectId))
    ) {
      existing.projectName = proj.name;
      if (proj.path) existing.projectPath = proj.path;
      if (meta?.projectId) existing.projectId = meta.projectId;
      dirty = true;
    }
    const metaParentId = sanitizeParentId(meta?.parentConversationId, id);
    if (metaParentId) {
      if (!existing.isSubagent) {
        existing.isSubagent = true;
        dirty = true;
      }
      if (existing.parentId !== metaParentId) {
        existing.parentId = metaParentId;
        dirty = true;
      }
    } else if (isKnownTopLevelConversation(id)) {
      if (existing.isSubagent) {
        delete existing.isSubagent;
        dirty = true;
      }
      if (existing.parentId) {
        delete existing.parentId;
        dirty = true;
      }
    }
    if (dirty) saveDiskCache(SYNC_DISK_DEBOUNCE_MS);
    return;
  }
  const summary = buildIndexedSummaryFromSnap(appData, id, snap, mtime, size, existing);
  failedIndexMap.delete(id);
  setIndexMapEntry(id, summary);
  if (!existing || existing.deletedAt) {
    invalidateConversationDirCache();
  }
  saveDiskCache(SYNC_DISK_DEBOUNCE_MS);
}

function areBrainsReadable(appDataDirs: readonly string[]): boolean {
  let foundAny = false;
  for (const d of appDataDirs) {
    const brainDir = join(d, 'brain');
    if (!existsSync(brainDir)) continue;
    try {
      if (!statSync(brainDir).isDirectory()) return false;
      accessSync(brainDir, constants.R_OK);
      foundAny = true;
    } catch {
      return false;
    }
  }
  return foundAny;
}

function reconcileDeletedSessions(
  appDataDirs: readonly string[],
  allDiskIds: Set<string>,
  nowMs = Date.now(),
): boolean {
  if (!areBrainsReadable(appDataDirs)) return false;
  let changed = reconcilePendingLegacyMigration(appDataDirs, allDiskIds, nowMs);
  for (const [id, s] of indexMap.entries()) {
    if (!allDiskIds.has(id)) {
      // Double-check live transcript on disk in case recentDirCache is momentarily stale
      if (appDataDirs.some((d) => Boolean(resolveTranscriptPath(d, id)))) {
        allDiskIds.add(id);
        if (s.deletedAt) {
          delete s.deletedAt;
          s.mtime = 0;
          s.size = 0;
          changed = true;
        }
        continue;
      }
      if (!s.deletedAt || s.lastUser || s.firstSnippet) {
        s.deletedAt = s.deletedAt || nowMs;
        s.lastUser = '';
        s.firstSnippet = '';
        changed = true;
      }
    } else if (s.deletedAt) {
      // Zero mtime/size on revival so subsequent stale checks re-index prompt snippets even if stat matches
      delete s.deletedAt;
      s.mtime = 0;
      s.size = 0;
      changed = true;
    }
  }
  return changed;
}

export function triggerInsightsBackfill(
  appDataDirs: readonly string[],
  force = false,
  skipIds?: ReadonlySet<string>,
): void {
  loadDiskCacheOnce(appDataDirs);
  if (force) {
    if (!skipIds?.size) {
      failedIndexMap.clear();
    } else {
      for (const id of [...failedIndexMap.keys()]) {
        if (!skipIds.has(id)) failedIndexMap.delete(id);
      }
    }
  }
  if (backfillState.running) {
    if (force) {
      // Cancel superseded background pass so manual forceRefresh re-indexes all stale sessions
      backfillGen++;
      backfillPendingRecheck = null;
      if (backfillTimer) {
        clearTimeout(backfillTimer);
        backfillTimer = null;
      }
      backfillState.running = false;
    } else {
      backfillPendingRecheck = { dirs: [...appDataDirs], force: false };
      return;
    }
  }
  const allDiscovered = listRecentConversations(appDataDirs, 0);
  const allDiskIds = new Set(allDiscovered.map((d) => d.id));
  const discovered = allDiscovered.slice(0, MAX_CORPUS_SESSIONS);
  backfillState.total = discovered.length;

  const deletedChanged = reconcileDeletedSessions(appDataDirs, allDiskIds);
  const needCompactionSeed =
    !isCompactionHistorySeeded() && discovered.length > 0 && areBrainsReadable(appDataDirs);

  const workItems: Array<{ item: (typeof discovered)[number]; seedOnly: boolean }> = [];
  for (const d of discovered) {
    if (skipIds?.has(d.id)) continue;
    if (!force && isKnownFailedIndex(d.id, d.mtime, d.size)) continue;
    const hit = indexMap.get(d.id);
    const isStale = force || !hit || Boolean(hit.deletedAt) || hit.mtime !== d.mtime || hit.size !== d.size;
    if (isStale) {
      workItems.push({ item: d, seedOnly: false });
    } else if (needCompactionSeed && hit && !hit.deletedAt && !hit.isSubagent && hit.compactions > 0) {
      workItems.push({ item: d, seedOnly: true });
    }
  }

  if (workItems.length === 0) {
    backfillState.indexed = discovered.filter((d) => indexMap.has(d.id)).length;
    backfillState.lastUpdated = Date.now();
    if (deletedChanged) saveDiskCache();
    if (needCompactionSeed) markCompactionHistorySeeded();
    return;
  }

  backfillState.running = true;
  const myGen = ++backfillGen;
  if (backfillTimer) {
    clearTimeout(backfillTimer);
    backfillTimer = null;
  }
  let cursor = 0;
  let didMutateIndex = false;

  const step = () => {
    backfillTimer = null;
    if (myGen !== backfillGen) return;
    try {
      const end = Math.min(cursor + SLICE_BATCH, workItems.length);
      for (let i = cursor; i < end; i++) {
        if (myGen !== backfillGen) return;
        const { item, seedOnly } = workItems[i];
        if (seedOnly) {
          try {
            analyzeConversation(item.appData, item.id, { includeLocalConfig: false, retainIncremental: false });
          } catch {
            // skip unreadable session during one-time compaction calibration
          }
        } else {
          try {
            const indexed = indexSingleSession(item.appData, item.id, item.mtime, item.size, force);
            if (indexed) didMutateIndex = true;
            else recordFailedIndex(item.id, item.mtime, item.size);
          } catch {
            // skip corrupt session instead of wedging backfill
            recordFailedIndex(item.id, item.mtime, item.size);
          }
        }
      }
      if (myGen !== backfillGen) return;
      cursor = end;
      backfillState.indexed = discovered.filter((d) => indexMap.has(d.id)).length;
      backfillState.lastUpdated = Date.now();

      if (cursor < workItems.length) {
        backfillTimer = setTimeout(step, 30);
        backfillTimer.unref?.();
      } else {
        backfillState.running = false;
        if (didMutateIndex || deletedChanged) saveDiskCache();
        if (needCompactionSeed) markCompactionHistorySeeded();
        const recheck = backfillPendingRecheck;
        backfillPendingRecheck = null;
        if (recheck) {
          triggerInsightsBackfill(recheck.dirs, recheck.force);
        }
      }
    } catch {
      if (myGen === backfillGen) backfillState.running = false;
    }
  };

  backfillTimer = setTimeout(step, 30);
  backfillTimer.unref?.();
}

export function buildInsightsSnapshot(
  appDataDirs: readonly string[],
  opts: {
    preset?: InsightsPreset;
    from?: string;
    to?: string;
    currentConvId?: string;
    forceRefresh?: boolean;
  } = {},
): InsightsSnapshot {
  const now = new Date();
  loadDiskCacheOnce(appDataDirs);
  const force = opts.forceRefresh === true;
  if (force) {
    invalidateConversationDirCache();
    failedIndexMap.clear();
  }
  const allDiscovered = listRecentConversations(appDataDirs, 0);
  const allDiskIds = new Set(allDiscovered.map((d) => d.id));
  const discovered = allDiscovered.slice(0, MAX_CORPUS_SESSIONS);
  backfillState.total = discovered.length;

  // Synchronously index only up to 4 newest stale sessions so first render stays snappy;
  // background backfill fills the remaining sessions in 30ms slices.
  let quickIndexed = 0;
  let quickSucceeded = 0;
  const freshlyIndexed = new Set<string>();
  for (const item of discovered) {
    if (!force && isKnownFailedIndex(item.id, item.mtime, item.size)) continue;
    const hit = indexMap.get(item.id);
    if (force || !hit || Boolean(hit.deletedAt) || hit.mtime !== item.mtime || hit.size !== item.size) {
      if (quickIndexed < 4) {
        try {
          const indexed = indexSingleSession(item.appData, item.id, item.mtime, item.size, force);
          if (indexed) quickSucceeded++;
          else recordFailedIndex(item.id, item.mtime, item.size);
        } catch {
          recordFailedIndex(item.id, item.mtime, item.size);
        }
        freshlyIndexed.add(item.id);
        quickIndexed++;
      }
    }
  }
  let cacheDirty = quickSucceeded > 0;
  const hasReadableBrain = areBrainsReadable(appDataDirs);
  if (reconcileDeletedSessions(appDataDirs, allDiskIds, now.getTime())) {
    cacheDirty = true;
  }
  triggerInsightsBackfill(appDataDirs, force, freshlyIndexed);

  const preset: InsightsPreset = opts.preset || '7d';
  const { from, to, sliceByDay, isCustomValid } = resolveRange(preset, opts.from, opts.to, now);
  const convMetaMap = getAllCachedConvMeta();
  const topReady = isTopLevelListLoaded();
  const skillCatalog = getLocalSkillCatalog();

  const inRange: IndexedSessionSummary[] = [];

  for (const s of indexMap.values()) {
    const days = Object.keys(s.daily);
    const hasOverlap = !sliceByDay
      ? true
      : days.length > 0
        ? days.some((d) => d >= from && d <= to)
        : toLocalDateKey(s.updatedAt) >= from && toLocalDateKey(s.updatedAt) <= to;
    if (hasOverlap) inRange.push(s);
  }

  const ownership = resolveSubagentOwnership({
    indexMap,
    allDiskIds,
    hasReadableBrain,
    convMetaMap,
    topReady,
    detectSubagent: (id, mtime) => detectSubagentFromDisk(appDataDirs, id, mtime),
  });
  if (ownership.cacheDirty) cacheDirty = true;

  const series = buildInsightsTimeSeries({
    indexMap,
    subagentIds: ownership.subagentIds,
    subOwnerMap: ownership.subOwnerMap,
    preset,
    from,
    to,
    isCustomValid,
    now,
  });

  const agg = aggregateInsightsRange({
    indexMap,
    inRange,
    sliceByDay,
    from,
    to,
    currentConvId: opts.currentConvId,
    deletedIds: ownership.deletedIds,
    subagentIds: ownership.subagentIds,
    subOwnerMap: ownership.subOwnerMap,
    convMetaMap,
    skillCatalog,
  });
  if (agg.cacheDirty) cacheDirty = true;

  if (cacheDirty) saveDiskCache();

  const indexedCount = discovered.filter((d) => indexMap.has(d.id)).length;
  backfillState.indexed = indexedCount;

  return {
    range: { preset, from, to },
    backfill: {
      total: backfillState.total,
      indexed: indexedCount,
      running: backfillState.running,
      lastUpdated: backfillState.lastUpdated,
    },
    kpis: agg.kpis,
    daily7: series.daily7,
    trend: series.trend,
    trendUnit: series.trendUnit,
    ...(series.trendTruncated ? { trendTruncated: true } : {}),
    heatmap56: series.heatmap56,
    heatmap: series.heatmap,
    tokenBreakdown: agg.tokenBreakdown,
    timing: agg.timing,
    projects: agg.projects,
    skills: agg.skills,
    tools: agg.tools,
    commands: agg.commands,
    toolTokenTally: agg.toolTokenTally,
    toolTokenTotal: agg.toolTokenTotal,
    skillTokenTally: agg.skillTokenTally,
    skillTokenTotal: agg.skillTokenTotal,
    cmdDurationTally: agg.cmdDurationTally,
    cmdDurationTotal: agg.cmdDurationTotal,
    models: agg.models,
    categoryTopSessions: agg.categoryTopSessions,
    cacheSurvival: agg.cacheSurvival,
    sessions: agg.sessions,
  };
}
