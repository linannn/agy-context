import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  BilledCategory,
  CacheSurvivalBucketKey,
  CacheSurvivalModelFamily,
  CacheSurvivalModelGroup,
  CacheSurvivalSummary,
  CategoryBreakdownMap,
  InsightsCategorySessionRef,
  InsightsDailyPoint,
  InsightsModelRow,
  InsightsPreset,
  InsightsSessionCard,
  InsightsSnapshot,
  InsightsTallyRow,
  SubagentUsageItem,
  SubagentUsageSummary,
} from '../shared/types.ts';
import {
  buildSurvivalBucketStats,
  CACHE_SURVIVAL_ALIVE_RATIO,
  CACHE_SURVIVAL_BUCKET_KEY_SET,
  CACHE_SURVIVAL_FAMILIES,
  CACHE_SURVIVAL_FAMILY_LABEL,
  CACHE_SURVIVAL_MIN_PREV_CTX,
  cacheSurvivalBucketForGapMs,
  inferCacheSurvivalFamily,
} from '../shared/cacheSurvival.ts';
import { distributeInteger, RING_ORDER } from '../shared/categories.ts';
import { toLocalDateKey } from '../shared/format.ts';
import {
  getAllCachedConvMeta,
  ID_RE,
  isKnownTopLevelConversation,
  isTopLevelListLoaded,
  peekCachedConvMeta,
} from './conversationService.ts';
import {
  analyzeConversation,
  getLocalSkillCatalog,
  invalidateConversationDirCache,
  listRecentConversations,
  peekConversationPromptSnippet,
  peekConversationWorkspaceRoot,
  registerProjectName,
  resolveProjectDisplay,
  resolveTranscriptPath,
} from './transcript.ts';
import {
  extractSubagentDispatchSender,
  isUnsafeObjectKey,
  peekConversationSubagentInfo,
  shortModelName,
  SUBAGENT_DISPATCH_MSG_RE,
} from './transcriptIO.ts';
import { canonicalProjectPathFromWorkspaceRoot } from './workspaceConfig.ts';

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

interface IndexedHourData {
  billedTokens: number;
  /** LLM request count in this hour (preserved field name for chart compatibility). */
  turns: number;
  toolCalls: number;
}

interface IndexedModelStats {
  shortName: string;
  tokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  timedOutputTokens?: number;
  thinkingTokens: number;
  llmMs: number;
  calls: number;
}

/** Sparse map: modelFamily -> bucketKey -> [total, alive(>=20%), zero(==0)]. */
type IndexedCacheSurvivalMap = Record<string, Record<string, [number, number, number]>>;

interface IndexedDayData extends IndexedHourData {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  timedOutputTokens?: number;
  userTurns: number;
  llmCalls: number;
  compactions: number;
  activeMs: number;
  llmMs: number;
  toolBusyMs: number;
  overheadMs: number;
  idleCarvedMs: number;
  wallMs: number;
  billedSlices: Record<BilledCategory, number>;
  skills: Record<string, number>;
  skillTokens: Record<string, number>;
  tools: Record<string, number>;
  toolTokens: Record<string, number>;
  cmds: Record<string, number>;
  cmdDurationMs: Record<string, number>;
  models: Record<string, IndexedModelStats>;
  cacheSurvival?: IndexedCacheSurvivalMap;
}

interface IndexedSessionSummary {
  id: string;
  mtime: number;
  size: number;
  createdAt: number;
  updatedAt: number;
  model: string;
  shortModel: string;
  turns: number;
  steps: number;
  billedTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  timedOutputTokens?: number;
  currentPromptTokens: number;
  contextWindow: number;
  cacheHitRate: number;
  compactions: number;
  activeMs: number;
  llmMs: number;
  toolBusyMs: number;
  overheadMs: number;
  idleCarvedMs: number;
  wallMs: number;
  llmCalls: number;
  toolCalls: number;
  breakdown: CategoryBreakdownMap;
  billedSlices: Record<BilledCategory, number>;
  lastUser: string;
  firstSnippet: string;
  workspaceRoot?: string;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  deletedAt?: number;
  isSubagent?: boolean;
  parentId?: string;
  childIds?: string[];
  daily: Record<string, IndexedDayData>;
  hourly?: Record<string, IndexedHourData>;
  skills: Record<string, number>;
  skillTokens?: Record<string, number>;
  tools: Record<string, number>;
  toolTokens?: Record<string, number>;
  cmds: Record<string, number>;
  cmdDurationMs?: Record<string, number>;
  models?: Record<string, IndexedModelStats>;
  cacheSurvival?: IndexedCacheSurvivalMap;
}

interface DiskCachePayload {
  version: 12;
  sessions: Record<string, IndexedSessionSummary>;
}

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

function emptyBilledSlices(): Record<BilledCategory, number> {
  return {
    system: 0,
    checkpoint: 0,
    user: 0,
    inject: 0,
    skill: 0,
    toolCalls: 0,
    thinking: 0,
    answers: 0,
  };
}

function emptyDayData(): IndexedDayData {
  return {
    billedTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    timedOutputTokens: 0,
    turns: 0,
    userTurns: 0,
    toolCalls: 0,
    llmCalls: 0,
    compactions: 0,
    activeMs: 0,
    llmMs: 0,
    toolBusyMs: 0,
    overheadMs: 0,
    idleCarvedMs: 0,
    wallMs: 0,
    billedSlices: emptyBilledSlices(),
    skills: Object.create(null) as Record<string, number>,
    skillTokens: Object.create(null) as Record<string, number>,
    tools: Object.create(null) as Record<string, number>,
    toolTokens: Object.create(null) as Record<string, number>,
    cmds: Object.create(null) as Record<string, number>,
    cmdDurationMs: Object.create(null) as Record<string, number>,
    models: Object.create(null) as Record<string, IndexedModelStats>,
    cacheSurvival: Object.create(null) as IndexedCacheSurvivalMap,
  };
}

function ownNum(rec: Record<string, number> | undefined, key: string): number {
  if (!rec || !Object.prototype.hasOwnProperty.call(rec, key)) return 0;
  const v = Number(rec[key]);
  return Number.isFinite(v) ? v : 0;
}

function sanitizeNumMapStrict(raw: unknown): Record<string, number> | null {
  if (!isPlainObj(raw)) return null;
  const out = Object.create(null) as Record<string, number>;
  for (const [k, v] of Object.entries(raw)) {
    if (isUnsafeObjectKey(k)) continue;
    if (!isFiniteNum(v)) return null;
    out[k] = v;
  }
  return out;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

const BREAKDOWN_KEYS: readonly (keyof CategoryBreakdownMap)[] = [
  'system',
  'checkpoint',
  'user',
  'inject',
  'skill',
  'assistant',
  'tool',
];

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function sanitizeModelsMap(
  raw: unknown,
  allowLegacyFields = false,
  allowLegacyTimedOutput = false,
): Record<string, IndexedModelStats> | null {
  if (!isPlainObj(raw)) return null;
  const out = Object.create(null) as Record<string, IndexedModelStats>;
  for (const [k, v] of Object.entries(raw)) {
    if (isUnsafeObjectKey(k)) continue;
    if (!isPlainObj(v)) return null;
    if (
      typeof v.shortName !== 'string' ||
      !isFiniteNum(v.tokens) ||
      !isFiniteNum(v.outputTokens) ||
      !isFiniteNum(v.llmMs) ||
      !isFiniteNum(v.calls)
    ) {
      return null;
    }
    const inputTokens =
      v.inputTokens === undefined && allowLegacyFields ? 0 : isFiniteNum(v.inputTokens) ? v.inputTokens : NaN;
    const cacheReadTokens =
      v.cacheReadTokens === undefined && allowLegacyFields ? 0 : isFiniteNum(v.cacheReadTokens) ? v.cacheReadTokens : NaN;
    const thinkingTokens =
      v.thinkingTokens === undefined && allowLegacyFields ? 0 : isFiniteNum(v.thinkingTokens) ? v.thinkingTokens : NaN;
    const timedOutputTokens =
      v.timedOutputTokens === undefined && allowLegacyTimedOutput
        ? v.outputTokens
        : isFiniteNum(v.timedOutputTokens)
          ? v.timedOutputTokens
          : NaN;
    if (
      !isFiniteNum(inputTokens) ||
      !isFiniteNum(cacheReadTokens) ||
      !isFiniteNum(thinkingTokens) ||
      !isFiniteNum(timedOutputTokens)
    ) {
      return null;
    }
    out[k] = {
      shortName: v.shortName,
      tokens: v.tokens,
      inputTokens,
      cacheReadTokens,
      outputTokens: v.outputTokens,
      timedOutputTokens,
      thinkingTokens,
      llmMs: v.llmMs,
      calls: v.calls,
    };
  }
  return out;
}

function sanitizeBilledSlices(raw: unknown): Record<BilledCategory, number> | null {
  if (!isPlainObj(raw)) return null;
  const out = emptyBilledSlices();
  for (const key of RING_ORDER) {
    const val = raw[key];
    if (!isFiniteNum(val)) return null;
    out[key] = val;
  }
  return out;
}

const CACHE_SURVIVAL_FAMILY_SET = new Set<string>(CACHE_SURVIVAL_FAMILIES);

function sanitizeCacheSurvivalMap(raw: unknown, allowMissing = false): IndexedCacheSurvivalMap | null {
  if (raw === undefined) return allowMissing ? (Object.create(null) as IndexedCacheSurvivalMap) : null;
  if (!isPlainObj(raw)) return null;
  const out = Object.create(null) as IndexedCacheSurvivalMap;
  for (const [fam, bucketsRaw] of Object.entries(raw)) {
    if (isUnsafeObjectKey(fam) || !CACHE_SURVIVAL_FAMILY_SET.has(fam) || !isPlainObj(bucketsRaw)) {
      return null;
    }
    const famMap = Object.create(null) as Record<string, [number, number, number]>;
    for (const [bKey, tuple] of Object.entries(bucketsRaw)) {
      if (isUnsafeObjectKey(bKey) || !CACHE_SURVIVAL_BUCKET_KEY_SET.has(bKey) || !Array.isArray(tuple) || tuple.length !== 3) {
        return null;
      }
      const [tot, alive, zero] = tuple;
      if (
        !isFiniteNum(tot) ||
        !isFiniteNum(alive) ||
        !isFiniteNum(zero) ||
        !Number.isInteger(tot) ||
        !Number.isInteger(alive) ||
        !Number.isInteger(zero) ||
        tot < 0 ||
        alive < 0 ||
        zero < 0 ||
        alive > tot ||
        zero > tot ||
        alive + zero > tot
      ) {
        return null;
      }
      if (tot > 0) {
        famMap[bKey] = [tot, alive, zero];
      }
    }
    if (Object.keys(famMap).length > 0) {
      out[fam] = famMap;
    }
  }
  return out;
}

function addSurvivalTuple(
  target: IndexedCacheSurvivalMap,
  family: CacheSurvivalModelFamily,
  bucket: CacheSurvivalBucketKey,
  totalDelta: number,
  aliveDelta: number,
  zeroDelta: number,
): void {
  if (totalDelta <= 0) return;
  let famMap = Object.prototype.hasOwnProperty.call(target, family) ? target[family] : undefined;
  if (!famMap) {
    famMap = Object.create(null) as Record<string, [number, number, number]>;
    target[family] = famMap;
  }
  const cur = Object.prototype.hasOwnProperty.call(famMap, bucket) ? famMap[bucket] : undefined;
  if (cur) {
    cur[0] += totalDelta;
    cur[1] += aliveDelta;
    cur[2] += zeroDelta;
  } else {
    famMap[bucket] = [totalDelta, aliveDelta, zeroDelta];
  }
}

function sanitizeBreakdown(raw: unknown): CategoryBreakdownMap | null {
  if (!isPlainObj(raw)) return null;
  const out = {} as CategoryBreakdownMap;
  for (const key of BREAKDOWN_KEYS) {
    const val = raw[key];
    if (!isFiniteNum(val)) return null;
    out[key] = val;
  }
  return out;
}

function sanitizeLoadedSession(
  expectedId: string,
  raw: unknown,
  allowMissingSurvival = false,
  allowLegacyModelFields = false,
  allowLegacyTimedOutput = false,
): IndexedSessionSummary | null {
  if (!isPlainObj(raw)) return null;
  if (raw.id !== expectedId || !raw.id || isUnsafeObjectKey(raw.id)) return null;
  if (
    !isFiniteNum(raw.mtime) ||
    !isFiniteNum(raw.size) ||
    !isFiniteNum(raw.createdAt) ||
    !isFiniteNum(raw.updatedAt) ||
    !isFiniteNum(raw.turns) ||
    !isFiniteNum(raw.steps) ||
    !isFiniteNum(raw.billedTokens) ||
    !isFiniteNum(raw.inputTokens) ||
    !isFiniteNum(raw.cacheReadTokens) ||
    !isFiniteNum(raw.outputTokens) ||
    !isFiniteNum(raw.currentPromptTokens) ||
    !isFiniteNum(raw.contextWindow) ||
    !isFiniteNum(raw.cacheHitRate) ||
    !isFiniteNum(raw.compactions) ||
    !isFiniteNum(raw.activeMs) ||
    !isFiniteNum(raw.llmMs) ||
    !isFiniteNum(raw.toolBusyMs) ||
    !isFiniteNum(raw.overheadMs) ||
    !isFiniteNum(raw.idleCarvedMs) ||
    !isFiniteNum(raw.wallMs) ||
    !isFiniteNum(raw.llmCalls) ||
    !isFiniteNum(raw.toolCalls)
  ) {
    return null;
  }
  const sessionTimedOutput =
    raw.timedOutputTokens === undefined && allowLegacyTimedOutput
      ? raw.outputTokens
      : isFiniteNum(raw.timedOutputTokens)
        ? raw.timedOutputTokens
        : NaN;
  if (!isFiniteNum(sessionTimedOutput)) return null;
  if (
    typeof raw.model !== 'string' ||
    typeof raw.shortModel !== 'string' ||
    typeof raw.lastUser !== 'string' ||
    typeof raw.firstSnippet !== 'string'
  ) {
    return null;
  }
  if (raw.workspaceRoot !== undefined && typeof raw.workspaceRoot !== 'string') return null;
  if (raw.projectId !== undefined && typeof raw.projectId !== 'string') return null;
  if (raw.projectName !== undefined && typeof raw.projectName !== 'string') return null;
  if (raw.projectPath !== undefined && typeof raw.projectPath !== 'string') return null;
  if (raw.deletedAt !== undefined && (!isFiniteNum(raw.deletedAt) || raw.deletedAt < 0)) return null;
  if (raw.isSubagent !== undefined && typeof raw.isSubagent !== 'boolean') return null;
  let parentId: string | undefined;
  if (raw.parentId !== undefined) {
    if (
      typeof raw.parentId !== 'string' ||
      !ID_RE.test(raw.parentId) ||
      raw.parentId === raw.id ||
      isUnsafeObjectKey(raw.parentId)
    ) {
      return null;
    }
    parentId = raw.parentId;
  }
  let childIds: string[] | undefined;
  if (raw.childIds !== undefined) {
    if (!Array.isArray(raw.childIds)) return null;
    const seen = new Set<string>();
    const cleanChildren: string[] = [];
    for (const item of raw.childIds) {
      if (typeof item !== 'string' || !ID_RE.test(item) || item === raw.id || isUnsafeObjectKey(item)) {
        return null;
      }
      if (!seen.has(item)) {
        seen.add(item);
        cleanChildren.push(item);
      }
    }
    if (cleanChildren.length > 0) childIds = cleanChildren;
  }

  const breakdown = sanitizeBreakdown(raw.breakdown);
  const billedSlices = sanitizeBilledSlices(raw.billedSlices);
  if (!breakdown || !billedSlices) return null;
  const skills = sanitizeNumMapStrict(raw.skills);
  const skillTokens = sanitizeNumMapStrict(raw.skillTokens);
  const tools = sanitizeNumMapStrict(raw.tools);
  const toolTokens = sanitizeNumMapStrict(raw.toolTokens);
  const cmds = sanitizeNumMapStrict(raw.cmds);
  const cmdDurationMs = sanitizeNumMapStrict(raw.cmdDurationMs);
  if (!isPlainObj(raw.daily) || !skills || !skillTokens || !tools || !toolTokens || !cmds || !cmdDurationMs) {
    return null;
  }

  const daily = Object.create(null) as Record<string, IndexedDayData>;
  for (const [day, d] of Object.entries(raw.daily)) {
    if (!isValidDateKey(day) || !isPlainObj(d)) return null;
    if (
      !isFiniteNum(d.billedTokens) ||
      !isFiniteNum(d.inputTokens) ||
      !isFiniteNum(d.cacheReadTokens) ||
      !isFiniteNum(d.outputTokens) ||
      !isFiniteNum(d.turns) ||
      !isFiniteNum(d.userTurns) ||
      !isFiniteNum(d.toolCalls) ||
      !isFiniteNum(d.llmCalls) ||
      !isFiniteNum(d.compactions) ||
      !isFiniteNum(d.activeMs) ||
      !isFiniteNum(d.llmMs) ||
      !isFiniteNum(d.toolBusyMs) ||
      !isFiniteNum(d.overheadMs) ||
      !isFiniteNum(d.idleCarvedMs) ||
      !isFiniteNum(d.wallMs)
    ) {
      return null;
    }
    const dayTimedOutput =
      d.timedOutputTokens === undefined && allowLegacyTimedOutput
        ? d.outputTokens
        : isFiniteNum(d.timedOutputTokens)
          ? d.timedOutputTokens
          : NaN;
    if (!isFiniteNum(dayTimedOutput)) return null;
    const daySlices = sanitizeBilledSlices(d.billedSlices);
    const daySkills = sanitizeNumMapStrict(d.skills);
    const daySkillTokens = sanitizeNumMapStrict(d.skillTokens);
    const dayTools = sanitizeNumMapStrict(d.tools);
    const dayToolTokens = sanitizeNumMapStrict(d.toolTokens);
    const dayCmds = sanitizeNumMapStrict(d.cmds);
    const dayCmdDurationMs = sanitizeNumMapStrict(d.cmdDurationMs);
    const dayModels = sanitizeModelsMap(d.models, allowLegacyModelFields, allowLegacyTimedOutput);
    const daySurvival = sanitizeCacheSurvivalMap(d.cacheSurvival, allowMissingSurvival);
    if (
      !daySlices ||
      !daySkills ||
      !daySkillTokens ||
      !dayTools ||
      !dayToolTokens ||
      !dayCmds ||
      !dayCmdDurationMs ||
      !dayModels ||
      !daySurvival
    ) {
      return null;
    }
    daily[day] = {
      billedTokens: d.billedTokens,
      inputTokens: d.inputTokens,
      cacheReadTokens: d.cacheReadTokens,
      outputTokens: d.outputTokens,
      timedOutputTokens: dayTimedOutput,
      turns: d.turns,
      userTurns: d.userTurns,
      toolCalls: d.toolCalls,
      llmCalls: d.llmCalls,
      compactions: d.compactions,
      activeMs: d.activeMs,
      llmMs: d.llmMs,
      toolBusyMs: d.toolBusyMs,
      overheadMs: d.overheadMs,
      idleCarvedMs: d.idleCarvedMs,
      wallMs: d.wallMs,
      billedSlices: daySlices,
      skills: daySkills,
      skillTokens: daySkillTokens,
      tools: dayTools,
      toolTokens: dayToolTokens,
      cmds: dayCmds,
      cmdDurationMs: dayCmdDurationMs,
      models: dayModels,
      cacheSurvival: daySurvival,
    };
  }

  if (!isPlainObj(raw.hourly)) return null;
  const hourly = Object.create(null) as Record<string, IndexedHourData>;
  for (const [hr, h] of Object.entries(raw.hourly)) {
    if (isUnsafeObjectKey(hr) || !isPlainObj(h)) return null;
    if (!isFiniteNum(h.billedTokens) || !isFiniteNum(h.turns) || !isFiniteNum(h.toolCalls)) return null;
    hourly[hr] = { billedTokens: h.billedTokens, turns: h.turns, toolCalls: h.toolCalls };
  }

  const models = sanitizeModelsMap(raw.models, allowLegacyModelFields, allowLegacyTimedOutput);
  const cacheSurvival = sanitizeCacheSurvivalMap(raw.cacheSurvival, allowMissingSurvival);
  if (!models || !cacheSurvival) return null;

  const deletedAt = typeof raw.deletedAt === 'number' && raw.deletedAt > 0 ? raw.deletedAt : undefined;

  return {
    id: raw.id,
    mtime: raw.mtime,
    size: raw.size,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    model: raw.model,
    shortModel: raw.shortModel,
    turns: raw.turns,
    steps: raw.steps,
    billedTokens: raw.billedTokens,
    inputTokens: raw.inputTokens,
    cacheReadTokens: raw.cacheReadTokens,
    outputTokens: raw.outputTokens,
    timedOutputTokens: sessionTimedOutput,
    currentPromptTokens: raw.currentPromptTokens,
    contextWindow: raw.contextWindow,
    cacheHitRate: raw.cacheHitRate,
    compactions: raw.compactions,
    activeMs: raw.activeMs,
    llmMs: raw.llmMs,
    toolBusyMs: raw.toolBusyMs,
    overheadMs: raw.overheadMs,
    idleCarvedMs: raw.idleCarvedMs,
    wallMs: raw.wallMs,
    llmCalls: raw.llmCalls,
    toolCalls: raw.toolCalls,
    breakdown,
    billedSlices,
    lastUser: deletedAt ? '' : raw.lastUser,
    firstSnippet: deletedAt ? '' : raw.firstSnippet,
    workspaceRoot: raw.workspaceRoot,
    ...(raw.projectId ? { projectId: raw.projectId } : {}),
    ...(raw.projectName ? { projectName: raw.projectName } : {}),
    ...(raw.projectPath ? { projectPath: raw.projectPath } : {}),
    ...(deletedAt ? { deletedAt } : {}),
    ...(raw.isSubagent ? { isSubagent: true } : {}),
    ...(parentId ? { parentId } : {}),
    ...(childIds ? { childIds } : {}),
    daily,
    hourly,
    skills,
    skillTokens,
    tools,
    toolTokens,
    cmds,
    cmdDurationMs,
    models,
    cacheSurvival,
  };
}

function cacheFilePath(version: 7 | 8 | 9 | 10 | 11 | 12 = 12): string {
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(homedir(), '.cache', 'agy-context');
  return join(dir, `insights-cache.v${version}.json`);
}

function toLocalHourKey(ts: number): string {
  const dateKey = toLocalDateKey(ts);
  if (!dateKey) return '';
  const d = new Date(ts);
  const h = String(d.getHours()).padStart(2, '0');
  return `${dateKey} ${h}`;
}

function weekStartOf(dayStr: string): string {
  const d = new Date(`${dayStr}T00:00:00`);
  if (!Number.isFinite(d.getTime())) return dayStr;
  const wd = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - wd);
  return toLocalDateKey(d.getTime());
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

function readSwarmMembers(appData: string, convId: string): Array<{ id: string; label: string }> {
  if (!appData || !convId || !ID_RE.test(convId)) return [];
  const membersPath = join(appData, 'brain', convId, '.system_generated', 'swarm', 'members.json');
  if (!existsSync(membersPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(membersPath, 'utf-8')) as { members?: unknown };
    if (!isPlainObj(parsed) || !isPlainObj(parsed.members)) return [];
    const out: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    for (const [rosterName, m] of Object.entries(parsed.members)) {
      if (!isPlainObj(m)) continue;
      const cid = typeof m.conversation_id === 'string' ? m.conversation_id : '';
      if (!cid || cid === convId || !ID_RE.test(cid) || isUnsafeObjectKey(cid) || seen.has(cid)) continue;
      seen.add(cid);
      const role = typeof m.role === 'string' ? m.role.trim() : '';
      const cleanName = rosterName.trim();
      const label =
        cleanName && role && role.toLowerCase() !== cleanName.toLowerCase()
          ? `${cleanName} · ${role}`
          : cleanName || role || cid.slice(0, 8);
      out.push({ id: cid, label });
    }
    return out;
  } catch {
    return [];
  }
}

function readSwarmChildIds(appData: string, convId: string): string[] {
  return readSwarmMembers(appData, convId).map((m) => m.id);
}

interface CachedSubagentUsageNode {
  sig: string;
  billed: number;
  input: number;
  cacheRead: number;
  output: number;
  shortModel: string;
  subagents: Array<{ conversationId: string; label?: string }>;
}

const SUBAGENT_USAGE_CACHE_MAX = 1024;
const subagentUsageCache = new Map<string, CachedSubagentUsageNode>();

function setSubagentUsageCache(id: string, entry: CachedSubagentUsageNode): void {
  subagentUsageCache.delete(id);
  subagentUsageCache.set(id, entry);
  if (subagentUsageCache.size > SUBAGENT_USAGE_CACHE_MAX) {
    const oldest = subagentUsageCache.keys().next().value;
    if (oldest !== undefined) subagentUsageCache.delete(oldest);
  }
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

  const convMetaMap = getAllCachedConvMeta();
  const locatedCache = new Map<string, { appData: string; sig: string } | null>();
  const locateTranscript = (id: string): { appData: string; sig: string } | null => {
    if (locatedCache.has(id)) return locatedCache.get(id)!;
    for (const dir of appDataDirs) {
      const resolved = resolveTranscriptPath(dir, id);
      if (resolved) {
        const info = {
          appData: dir,
          sig: `${resolved.path}:${resolved.stat.mtime}:${resolved.stat.size}:${resolved.stat.ino}`,
        };
        locatedCache.set(id, info);
        return info;
      }
    }
    locatedCache.set(id, null);
    return null;
  };

  const labelMap = new Map<string, string>();
  const queued = new Set<string>([rootId]);
  const visited = new Set<string>();
  const queue: Array<{ id: string; snap?: IndexableSessionSnapshot }> = [{ id: rootId, snap: rootSnap }];

  const enqueueChild = (rawCid: string | undefined, label?: string): void => {
    const cid = sanitizeParentId(rawCid, rootId);
    if (!cid || cid === rootId) return;
    if (label && label.trim() && !labelMap.has(cid)) {
      labelMap.set(cid, label.trim());
    }
    if (!queued.has(cid)) {
      queued.add(cid);
      queue.push({ id: cid });
    }
  };

  // Index ConversationService metadata parent -> children for multi-hop traversal
  const metaChildren = new Map<string, Array<{ id: string; title: string }>>();
  for (const m of convMetaMap.values()) {
    if (m.id === rootId) continue;
    const pid = sanitizeParentId(m.parentConversationId, m.id);
    if (pid) {
      const list = metaChildren.get(pid);
      if (list) list.push({ id: m.id, title: m.title });
      else metaChildren.set(pid, [{ id: m.id, title: m.title }]);
    } else if (m.rootConversationId === rootId) {
      enqueueChild(m.id, m.title || undefined);
    }
  }

  // Build parentId -> children index from Insights ledger (captures deleted subagents too)
  const ledgerChildren = new Map<string, string[]>();
  const addLedgerEdge = (pid: string, cid: string): void => {
    const clean = sanitizeParentId(cid, pid);
    if (!clean) return;
    const list = ledgerChildren.get(pid);
    if (list) list.push(clean);
    else ledgerChildren.set(pid, [clean]);
  };
  for (const [id, s] of indexMap.entries()) {
    if (s.parentId) addLedgerEdge(s.parentId, id);
    if (s.childIds) {
      for (const cid of s.childIds) addLedgerEdge(id, cid);
    }
  }

  const items: SubagentUsageItem[] = [];
  let totalBilled = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;

  let scannedChildren = 0;
  const MAX_SCAN = 256;
  let truncated = false;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur.id)) continue;
    if (cur.id !== rootId && scannedChildren >= MAX_SCAN) {
      truncated = true;
      break;
    }
    visited.add(cur.id);
    if (cur.id !== rootId) scannedChildren++;

    const located = locateTranscript(cur.id);
    const curAppData = located?.appData ?? null;
    let curUsage: CachedSubagentUsageNode | null = null;

    if (cur.snap) {
      curUsage = {
        sig: located?.sig || '',
        billed: cur.snap.summary.totalBilledTokens,
        input: cur.snap.summary.sessionInputTokens,
        cacheRead: cur.snap.summary.sessionCacheReadTokens,
        output: cur.snap.summary.totalOutputTokens,
        shortModel: cur.snap.summary.shortModel,
        subagents: cur.snap.subagents.map((sub) => ({
          conversationId: sub.conversationId,
          label: sub.role || sub.typeName || undefined,
        })),
      };
    } else if (located) {
      const cached = subagentUsageCache.get(cur.id);
      if (cached && cached.sig === located.sig) {
        setSubagentUsageCache(cur.id, cached);
        curUsage = cached;
      } else {
        const snap = analyzeConversation(located.appData, cur.id, {
          includeLocalConfig: false,
          cacheOnMiss: false,
        });
        if (snap) {
          curUsage = {
            sig: located.sig,
            billed: snap.summary.totalBilledTokens,
            input: snap.summary.sessionInputTokens,
            cacheRead: snap.summary.sessionCacheReadTokens,
            output: snap.summary.totalOutputTokens,
            shortModel: snap.summary.shortModel,
            subagents: snap.subagents.map((sub) => ({
              conversationId: sub.conversationId,
              label: sub.role || sub.typeName || undefined,
            })),
          };
          setSubagentUsageCache(cur.id, curUsage);
        }
      }
    } else {
      subagentUsageCache.delete(cur.id);
    }

    if (curUsage) {
      for (const sub of curUsage.subagents) {
        enqueueChild(sub.conversationId, sub.label);
      }
    }

    // Check Swarm members.json for this node (search appDataDirs if transcript missing)
    const swarmDirs = curAppData ? [curAppData] : appDataDirs;
    for (const dir of swarmDirs) {
      const members = readSwarmMembers(dir, cur.id);
      if (members.length > 0) {
        for (const m of members) enqueueChild(m.id, m.label);
        break;
      }
    }

    const metaKids = metaChildren.get(cur.id);
    if (metaKids) {
      for (const mk of metaKids) enqueueChild(mk.id, mk.title || undefined);
    }

    // Follow persisted Insights parent/child edges (respecting known top-level safeguard)
    const cachedKids = ledgerChildren.get(cur.id);
    if (cachedKids) {
      for (const cid of cachedKids) {
        const cm = convMetaMap.get(cid);
        if (!cm?.parentConversationId && isKnownTopLevelConversation(cid)) continue;
        enqueueChild(cid);
      }
    }

    if (cur.id === rootId) continue;

    let billed = 0;
    let input = 0;
    let cacheRead = 0;
    let output = 0;
    let shortModel = '';
    let deleted = false;

    if (curUsage) {
      billed = curUsage.billed;
      input = curUsage.input;
      cacheRead = curUsage.cacheRead;
      output = curUsage.output;
      shortModel = curUsage.shortModel;
    } else {
      const ledger = indexMap.get(cur.id);
      if (ledger) {
        billed = ledger.billedTokens;
        input = ledger.inputTokens;
        cacheRead = ledger.cacheReadTokens;
        output = ledger.outputTokens;
        shortModel = ledger.shortModel;
        deleted = !curAppData || Boolean(ledger.deletedAt);
      }
    }

    if (billed <= 0) continue;

    totalBilled += billed;
    totalInput += input;
    totalCacheRead += cacheRead;
    totalOutput += output;

    const meta = deleted ? undefined : convMetaMap.get(cur.id);
    const label = labelMap.get(cur.id) || meta?.title || cur.id.slice(0, 8);
    items.push({
      id: cur.id,
      label,
      shortModel,
      billedTokens: billed,
      inputTokens: input,
      cacheReadTokens: cacheRead,
      outputTokens: output,
      ...(deleted ? { deleted: true } : {}),
    });
  }

  if (items.length === 0) return undefined;
  items.sort((a, b) => b.billedTokens - a.billedTokens || a.id.localeCompare(b.id));
  return {
    count: items.length,
    billedTokens: totalBilled,
    inputTokens: totalInput,
    cacheReadTokens: totalCacheRead,
    outputTokens: totalOutput,
    items,
    ...(truncated ? { truncated: true } : {}),
  };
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
  subagentUsageCache.clear();
  backfillState.total = 0;
  backfillState.indexed = 0;
  backfillState.running = false;
  backfillState.lastUpdated = 0;
  backfillState.loadedDisk = false;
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

type IndexableSessionSnapshot = NonNullable<ReturnType<typeof analyzeConversation>>;

function sanitizeParentId(raw: string | undefined, selfId: string): string {
  if (!raw || raw === selfId || !ID_RE.test(raw) || isUnsafeObjectKey(raw)) return '';
  return raw;
}

function buildIndexedSummaryFromSnap(
  appData: string,
  id: string,
  snap: IndexableSessionSnapshot,
  mtime: number,
  size: number,
  existing?: { isSubagent?: boolean; parentId?: string },
): IndexedSessionSummary {

  const daily = Object.create(null) as Record<string, IndexedDayData>;
  const hourly = Object.create(null) as Record<string, IndexedHourData>;
  const getDay = (day: string): IndexedDayData => {
    if (!Object.prototype.hasOwnProperty.call(daily, day)) {
      daily[day] = emptyDayData();
    }
    return daily[day];
  };
  const getHour = (hr: string): IndexedHourData => {
    if (!Object.prototype.hasOwnProperty.call(hourly, hr)) {
      hourly[hr] = { billedTokens: 0, turns: 0, toolCalls: 0 };
    }
    return hourly[hr];
  };

  const nodeBySeq = new Map<number, (typeof snap.nodes)[number]>();
  const nodeIdxBySeq = new Map<number, number>();
  for (let i = 0; i < snap.nodes.length; i++) {
    const n = snap.nodes[i];
    nodeBySeq.set(n.seq, n);
    nodeIdxBySeq.set(n.seq, i);
  }
  const genAnsW = Math.max(0, snap.summary.generatedAnswerTokens || 0);
  const genCallW = Math.max(0, snap.summary.generatedCallTokens || 0);
  let nodeCursor = 0;
  let epochAnsW = 0;
  let epochCallW = 0;
  const sessionSlices = emptyBilledSlices();
  const sessionSurvival = Object.create(null) as IndexedCacheSurvivalMap;
  const models = Object.create(null) as Record<string, IndexedModelStats>;
  const daySpan = new Map<string, { min: number; max: number }>();
  const trackDayTs = (day: string, ts: number): void => {
    if (!day || !Number.isFinite(ts) || ts <= 0) return;
    const prev = daySpan.get(day);
    if (!prev) daySpan.set(day, { min: ts, max: ts });
    else {
      if (ts < prev.min) prev.min = ts;
      if (ts > prev.max) prev.max = ts;
    }
  };

  let cpCursor = 0;
  let sessionTimedOutput = 0;
  let survPrevTime = 0;
  let survPrevCtx = 0;
  let survPrevModel = '';
  const resetSurvPrev = (): void => {
    survPrevTime = 0;
    survPrevCtx = 0;
    survPrevModel = '';
  };

  for (const r of snap.requests) {
    while (cpCursor < snap.checkpoints.length && snap.checkpoints[cpCursor].stepIndex < r.seq) {
      survPrevTime = snap.checkpoints[cpCursor].time || 0;
      survPrevCtx = 0;
      survPrevModel = '';
      cpCursor++;
    }
    if (r.isPostCheckpoint) {
      resetSurvPrev();
    }

    const ts = r.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day) {
      resetSurvPrev();
      continue;
    }
    trackDayTs(day, ts);
    const cur = getDay(day);

    if (
      r.total > 0 &&
      r.time > 0 &&
      survPrevTime > 0 &&
      survPrevCtx >= CACHE_SURVIVAL_MIN_PREV_CTX &&
      r.model &&
      r.model === survPrevModel &&
      r.time >= survPrevTime
    ) {
      const bKey = cacheSurvivalBucketForGapMs(r.time - survPrevTime);
      if (bKey) {
        const fam = inferCacheSurvivalFamily(r.model);
        const alive = r.cacheReadTokens / r.total >= CACHE_SURVIVAL_ALIVE_RATIO ? 1 : 0;
        const zero = r.cacheReadTokens === 0 ? 1 : 0;
        if (!cur.cacheSurvival) cur.cacheSurvival = Object.create(null) as IndexedCacheSurvivalMap;
        addSurvivalTuple(cur.cacheSurvival, fam, bKey, 1, alive, zero);
        addSurvivalTuple(sessionSurvival, fam, bKey, 1, alive, zero);
      }
    }
    if (r.total > 0 && r.time > 0) {
      survPrevTime = r.time;
      survPrevCtx = r.total;
      survPrevModel = r.model || '';
    } else {
      resetSurvPrev();
    }
    const reqBilled = r.total + r.outputTokens;
    const reqTimedOut = r.llmMs > 0 ? r.outputTokens : 0;
    sessionTimedOutput += reqTimedOut;
    cur.billedTokens += reqBilled;
    cur.inputTokens += r.inputTokens;
    cur.cacheReadTokens += r.cacheReadTokens;
    cur.outputTokens += r.outputTokens;
    cur.timedOutputTokens = (cur.timedOutputTokens || 0) + reqTimedOut;
    cur.turns += 1;
    cur.llmCalls += 1;
    cur.activeMs += r.activeMs;
    cur.llmMs += r.llmMs;
    cur.toolBusyMs += r.toolBusyMs;
    cur.overheadMs += r.overheadMs;

    // Exact per-request 8-slice attribution using epoch-local assistant weights up to this request
    const rNodeIdx = nodeIdxBySeq.get(r.seq);
    if (rNodeIdx !== undefined) {
      if (rNodeIdx < nodeCursor) {
        nodeCursor = 0;
        epochAnsW = 0;
        epochCallW = 0;
      }
      while (nodeCursor < rNodeIdx) {
        const n = snap.nodes[nodeCursor++];
        if (n.cat === 'checkpoint') {
          epochAnsW = 0;
          epochCallW = 0;
        } else if (n.cat === 'assistant') {
          const rawA = Math.max(0, n.answerTokens || 0);
          const rawC = Math.max(0, n.callTokens || 0);
          const weight = n.tokens > 0 ? n.tokens : n.estTokens;
          if (weight > 0 && rawA + rawC > 0) {
            const [aW, cW] = distributeInteger(weight, [rawA, rawC]);
            epochAnsW += aW;
            epochCallW += cW;
          } else if (rawA + rawC > 0) {
            epochAnsW += rawA;
            epochCallW += rawC;
          } else if (weight > 0) {
            epochAnsW += weight;
          }
        }
      }
    }
    let pAns = r.assistant;
    let pCall = 0;
    if (r.assistant > 0) {
      if (epochAnsW + epochCallW > 0) {
        [pAns, pCall] = distributeInteger(r.assistant, [epochAnsW, epochCallW]);
      } else if (genAnsW + genCallW > 0) {
        [pAns, pCall] = distributeInteger(r.assistant, [genAnsW, genCallW]);
      }
    }
    const rNode = nodeBySeq.get(r.seq);
    const rThinkW = Math.max(0, rNode?.reasoningTokens || 0);
    const rAnsW = Math.max(0, rNode?.answerTokens || 0);
    const rCallW = Math.max(0, rNode?.callTokens || 0);
    let outThink = 0;
    let outAns = r.outputTokens;
    let outCall = 0;
    if (r.outputTokens > 0 && rThinkW + rAnsW + rCallW > 0) {
      [outThink, outAns, outCall] = distributeInteger(r.outputTokens, [rThinkW, rAnsW, rCallW]);
    }

    const addSlices: Record<BilledCategory, number> = {
      system: r.system,
      checkpoint: r.checkpoint,
      user: r.user,
      inject: r.inject,
      skill: r.skill,
      toolCalls: r.tool + pCall + outCall,
      thinking: outThink,
      answers: pAns + outAns,
    };
    for (const key of RING_ORDER) {
      cur.billedSlices[key] += addSlices[key];
      sessionSlices[key] += addSlices[key];
    }

    const mKey = r.model || 'unknown';
    if (!isUnsafeObjectKey(mKey)) {
      const shortName = r.shortModel || mKey;
      if (!cur.models) cur.models = Object.create(null) as Record<string, IndexedModelStats>;
      const dm = Object.prototype.hasOwnProperty.call(cur.models, mKey)
        ? cur.models[mKey]
        : {
            shortName,
            tokens: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            timedOutputTokens: 0,
            thinkingTokens: 0,
            llmMs: 0,
            calls: 0,
          };
      dm.tokens += reqBilled;
      dm.inputTokens += r.inputTokens;
      dm.cacheReadTokens += r.cacheReadTokens;
      dm.outputTokens += r.outputTokens;
      dm.timedOutputTokens = (dm.timedOutputTokens || 0) + reqTimedOut;
      dm.thinkingTokens += outThink;
      dm.llmMs += r.llmMs;
      dm.calls += 1;
      cur.models[mKey] = dm;

      const sm = Object.prototype.hasOwnProperty.call(models, mKey)
        ? models[mKey]
        : {
            shortName,
            tokens: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            timedOutputTokens: 0,
            thinkingTokens: 0,
            llmMs: 0,
            calls: 0,
          };
      sm.tokens += reqBilled;
      sm.inputTokens += r.inputTokens;
      sm.cacheReadTokens += r.cacheReadTokens;
      sm.outputTokens += r.outputTokens;
      sm.timedOutputTokens = (sm.timedOutputTokens || 0) + reqTimedOut;
      sm.thinkingTokens += outThink;
      sm.llmMs += r.llmMs;
      sm.calls += 1;
      models[mKey] = sm;
    }

    const hr = toLocalHourKey(ts);
    if (hr) {
      const hCur = getHour(hr);
      hCur.billedTokens += reqBilled;
      hCur.turns += 1;
    }
  }
  for (const n of snap.nodes) {
    const ts = n.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day) continue;
    trackDayTs(day, ts);
    const d = getDay(day);
    if (n.type === 'USER_INPUT') {
      d.userTurns += 1;
    } else if (n.type === 'GENERIC') {
      d.toolCalls += 1;
      // Tradeoff: tally per-call result size (not re-sent cumulative prompt multiples) to keep
      // the disk ledger compact; Insights drilldown labels explicitly state single-result size.
      const tok = n.pending ? n.estTokens : n.tokens;
      const tName = n.tool || 'tool';
      if (!isUnsafeObjectKey(tName)) {
        d.tools[tName] = ownNum(d.tools, tName) + 1;
        if (tok > 0) d.toolTokens[tName] = ownNum(d.toolTokens, tName) + tok;
      }
      if (n.skill && !isUnsafeObjectKey(n.skill)) {
        d.skills[n.skill] = ownNum(d.skills, n.skill) + 1;
        if (tok > 0) d.skillTokens[n.skill] = ownNum(d.skillTokens, n.skill) + tok;
      }
      const hr = toLocalHourKey(ts);
      if (hr) getHour(hr).toolCalls += 1;
    }
  }
  for (const c of snap.commands) {
    const ts = c.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day || !c.program || isUnsafeObjectKey(c.program)) continue;
    trackDayTs(day, ts);
    const d = getDay(day);
    d.cmds[c.program] = ownNum(d.cmds, c.program) + 1;
    if (c.durationMs > 0) {
      d.cmdDurationMs[c.program] = ownNum(d.cmdDurationMs, c.program) + c.durationMs;
    }
  }
  for (const cp of snap.checkpoints) {
    const ts = cp.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day) continue;
    trackDayTs(day, ts);
    const cur = getDay(day);
    cur.compactions += 1;

    const cpIn = cp.inputTokens || 0;
    const cpCache = cp.cacheReadTokens || 0;
    const cpOut = cp.outputTokens || 0;
    const cpBilled = cpIn + cpCache + cpOut;
    if (cpBilled > 0) {
      cur.billedTokens += cpBilled;
      cur.inputTokens += cpIn;
      cur.cacheReadTokens += cpCache;
      cur.outputTokens += cpOut;
      cur.billedSlices.checkpoint += cpBilled;
      sessionSlices.checkpoint += cpBilled;

      const mKey = cp.model || snap.summary.model || 'unknown';
      if (!isUnsafeObjectKey(mKey)) {
        const shortName = shortModelName(mKey);
        if (!cur.models) cur.models = Object.create(null) as Record<string, IndexedModelStats>;
        const dm = Object.prototype.hasOwnProperty.call(cur.models, mKey)
          ? cur.models[mKey]
          : {
              shortName,
              tokens: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              timedOutputTokens: 0,
              thinkingTokens: 0,
              llmMs: 0,
              calls: 0,
            };
        dm.tokens += cpBilled;
        dm.inputTokens += cpIn;
        dm.cacheReadTokens += cpCache;
        dm.outputTokens += cpOut;
        cur.models[mKey] = dm;

        const sm = Object.prototype.hasOwnProperty.call(models, mKey)
          ? models[mKey]
          : {
              shortName,
              tokens: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              timedOutputTokens: 0,
              thinkingTokens: 0,
              llmMs: 0,
              calls: 0,
            };
        sm.tokens += cpBilled;
        sm.inputTokens += cpIn;
        sm.cacheReadTokens += cpCache;
        sm.outputTokens += cpOut;
        models[mKey] = sm;
      }

      const hr = toLocalHourKey(ts);
      if (hr) {
        getHour(hr).billedTokens += cpBilled;
      }
    }
  }

  const activeDayKeys = Object.keys(daily).sort();
  if (activeDayKeys.length === 0) {
    const fallbackDay = toLocalDateKey(mtime);
    if (fallbackDay) {
      const fd = getDay(fallbackDay);
      fd.wallMs = snap.timing.wallMs;
      fd.userTurns = snap.counts.turns;
    }
  } else {
    if (snap.timing.idleCarvedMs > 0) {
      const idleAlloc = distributeInteger(
        snap.timing.idleCarvedMs,
        activeDayKeys.map((dk) => Math.max(1, daily[dk].llmCalls)),
      );
      for (let i = 0; i < activeDayKeys.length; i++) {
        daily[activeDayKeys[i]].idleCarvedMs += idleAlloc[i];
      }
    }
    if (activeDayKeys.length === 1) {
      daily[activeDayKeys[0]].wallMs = snap.timing.wallMs;
    } else {
      for (const dk of activeDayKeys) {
        const sp = daySpan.get(dk);
        const spanWall = sp && sp.max >= sp.min ? sp.max - sp.min : 0;
        daily[dk].wallMs = Math.max(daily[dk].activeMs, spanWall);
      }
    }
    // Keep sum(d.userTurns) aligned with snap.counts.turns when a session has requests but zero USER_INPUT steps
    const totalDayUserTurns = activeDayKeys.reduce((acc, dk) => acc + daily[dk].userTurns, 0);
    if (totalDayUserTurns === 0 && snap.counts.turns > 0) {
      daily[activeDayKeys[0]].userTurns = snap.counts.turns;
    }
  }

  const skills = Object.create(null) as Record<string, number>;
  const skillTokens = Object.create(null) as Record<string, number>;
  for (const s of snap.skillTally) {
    if (isUnsafeObjectKey(s.name)) continue;
    skills[s.name] = s.count;
    if (s.tokens > 0) skillTokens[s.name] = s.tokens;
  }
  const tools = Object.create(null) as Record<string, number>;
  const toolTokens = Object.create(null) as Record<string, number>;
  for (const t of snap.toolTally) {
    if (isUnsafeObjectKey(t.name)) continue;
    tools[t.name] = t.count;
    if (t.tokens > 0) toolTokens[t.name] = t.tokens;
  }
  const cmds = Object.create(null) as Record<string, number>;
  for (const c of snap.commandTally) {
    if (isUnsafeObjectKey(c.name)) continue;
    cmds[c.name] = c.count;
  }
  const cmdDurationMs = Object.create(null) as Record<string, number>;
  for (const c of snap.commands) {
    if (c.durationMs > 0 && !isUnsafeObjectKey(c.program)) {
      cmdDurationMs[c.program] = ownNum(cmdDurationMs, c.program) + c.durationMs;
    }
  }

  const billedSlices = sessionSlices;

  const lastUserNode = [...snap.nodes].reverse().find((n) => n.cat === 'user' && n.preview);
  const firstSnippet = peekConversationPromptSnippet(appData, id);
  const createdMs = snap.summary.firstTimestamp ? Date.parse(snap.summary.firstTimestamp) : mtime;
  const updatedMs = snap.summary.lastTimestamp ? Date.parse(snap.summary.lastTimestamp) : mtime;

  const meta = peekCachedConvMeta(id);
  const metaParentId = sanitizeParentId(meta?.parentConversationId, id);
  const isKnownTopLevel = !metaParentId && isKnownTopLevelConversation(id);
  const hasUserInputNode = snap.nodes.some((n) => n.type === 'USER_INPUT');
  let hasSubagentDispatchNode = false;
  let dispatchParentId = '';
  if (!hasUserInputNode) {
    for (const n of snap.nodes) {
      if (n.type === 'SYSTEM_MESSAGE' && SUBAGENT_DISPATCH_MSG_RE.test(n.preview)) {
        hasSubagentDispatchNode = true;
        if (!dispatchParentId) dispatchParentId = extractSubagentDispatchSender(n.preview, id);
      }
    }
    if (hasSubagentDispatchNode && !dispatchParentId) {
      dispatchParentId = sanitizeParentId(peekConversationSubagentInfo(appData, id).parentId, id);
    }
  }
  const existingParentId = sanitizeParentId(existing?.parentId, id);
  const isSubagent =
    Boolean(metaParentId) ||
    (!isKnownTopLevel &&
      (Boolean(existing?.isSubagent) ||
        (!meta?.title && !lastUserNode?.preview && !firstSnippet && hasSubagentDispatchNode)));
  const parentId = isKnownTopLevel
    ? ''
    : metaParentId ||
      existingParentId ||
      (!meta?.title && !lastUserNode?.preview && !firstSnippet && hasSubagentDispatchNode ? dispatchParentId : '');

  const childIdSet = new Set<string>();
  for (const sub of snap.subagents) {
    const cid = sanitizeParentId(sub.conversationId, id);
    if (cid) childIdSet.add(cid);
  }
  for (const cid of readSwarmChildIds(appData, id)) {
    childIdSet.add(cid);
  }
  const childIds = [...childIdSet];

  const wsRoot = snap.summary.workspaceRoot || peekConversationWorkspaceRoot(appData, id) || undefined;
  if (meta?.projectId && wsRoot) {
    registerProjectName(meta.projectId, wsRoot, false);
  }
  const proj = resolveProjectDisplay(meta?.projectId, wsRoot, false);
  const projectId = meta?.projectId || undefined;
  const projectName = proj.id !== '__unlinked__' ? proj.name : undefined;
  const projectPath = proj.path || wsRoot || undefined;

  return {
    id,
    mtime,
    size,
    createdAt: Number.isFinite(createdMs) && createdMs > 0 ? createdMs : mtime,
    updatedAt: Number.isFinite(updatedMs) && updatedMs > 0 ? updatedMs : mtime,
    model: snap.summary.model,
    shortModel: snap.summary.shortModel,
    turns: snap.counts.turns,
    steps: snap.counts.steps,
    billedTokens: snap.summary.totalBilledTokens,
    inputTokens: snap.summary.sessionInputTokens,
    cacheReadTokens: snap.summary.sessionCacheReadTokens,
    outputTokens: snap.summary.totalOutputTokens,
    timedOutputTokens: snap.timing.timedOutputTokens ?? sessionTimedOutput,
    currentPromptTokens: snap.summary.currentPromptTokens,
    contextWindow: snap.summary.contextWindow,
    cacheHitRate: snap.summary.sessionCacheHitRate,
    compactions: snap.counts.compactions,
    activeMs: snap.timing.activeMs,
    llmMs: snap.timing.llmMs,
    toolBusyMs: snap.timing.toolBusyMs,
    overheadMs: snap.timing.overheadMs,
    idleCarvedMs: snap.timing.idleCarvedMs,
    wallMs: snap.timing.wallMs,
    llmCalls: snap.timing.llmCalls,
    toolCalls: snap.counts.toolCalls,
    breakdown: snap.current,
    billedSlices,
    lastUser: lastUserNode?.preview || '',
    firstSnippet,
    workspaceRoot: wsRoot,
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(isSubagent ? { isSubagent: true } : {}),
    ...(parentId ? { parentId } : {}),
    ...(childIds.length > 0 ? { childIds } : {}),
    daily,
    hourly,
    skills,
    skillTokens,
    tools,
    toolTokens,
    cmds,
    cmdDurationMs,
    models,
    cacheSurvival: sessionSurvival,
  };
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

  const snap = analyzeConversation(appData, id, { includeLocalConfig: false });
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
    const wsRoot = snap.summary.workspaceRoot || existing.workspaceRoot || undefined;
    let dirty = false;
    if (wsRoot && existing.workspaceRoot !== wsRoot) {
      existing.workspaceRoot = wsRoot;
      dirty = true;
    }
    if (meta?.projectId && wsRoot) registerProjectName(meta.projectId, wsRoot, false);
    const proj = resolveProjectDisplay(meta?.projectId || existing.projectId, wsRoot, false);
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

  const stale = discovered.filter((d) => {
    if (skipIds?.has(d.id)) return false;
    if (force) return true;
    if (isKnownFailedIndex(d.id, d.mtime, d.size)) return false;
    const hit = indexMap.get(d.id);
    return !hit || Boolean(hit.deletedAt) || hit.mtime !== d.mtime || hit.size !== d.size;
  });

  if (stale.length === 0) {
    backfillState.indexed = discovered.filter((d) => indexMap.has(d.id)).length;
    backfillState.lastUpdated = Date.now();
    if (deletedChanged) saveDiskCache();
    return;
  }

  backfillState.running = true;
  const myGen = ++backfillGen;
  if (backfillTimer) {
    clearTimeout(backfillTimer);
    backfillTimer = null;
  }
  let cursor = 0;

  const step = () => {
    backfillTimer = null;
    if (myGen !== backfillGen) return;
    try {
      const end = Math.min(cursor + SLICE_BATCH, stale.length);
      for (let i = cursor; i < end; i++) {
        if (myGen !== backfillGen) return;
        const item = stale[i];
        try {
          const indexed = indexSingleSession(item.appData, item.id, item.mtime, item.size, force);
          if (!indexed) recordFailedIndex(item.id, item.mtime, item.size);
        } catch {
          // skip corrupt session instead of wedging backfill
          recordFailedIndex(item.id, item.mtime, item.size);
        }
      }
      if (myGen !== backfillGen) return;
      cursor = end;
      backfillState.indexed = discovered.filter((d) => indexMap.has(d.id)).length;
      backfillState.lastUpdated = Date.now();

      if (cursor < stale.length) {
        backfillTimer = setTimeout(step, 30);
        backfillTimer.unref?.();
      } else {
        backfillState.running = false;
        saveDiskCache();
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

function dateDaysAgo(daysAgo: number, now = new Date()): string {
  const d = new Date(now.getTime());
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return toLocalDateKey(d.getTime());
}

function isValidDateKey(s: string | undefined): s is string {
  if (!s || !DATE_KEY_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00`);
  return Number.isFinite(d.getTime()) && toLocalDateKey(d.getTime()) === s;
}

function resolveRange(
  preset: InsightsPreset,
  customFrom?: string,
  customTo?: string,
  now = new Date(),
): { from: string; to: string; sliceByDay: boolean; isCustomValid: boolean } {
  const today = dateDaysAgo(0, now);
  if (preset === 'today') return { from: today, to: today, sliceByDay: true, isCustomValid: false };
  if (preset === '7d') return { from: dateDaysAgo(6, now), to: today, sliceByDay: true, isCustomValid: false };
  if (preset === '30d') return { from: dateDaysAgo(29, now), to: today, sliceByDay: true, isCustomValid: false };
  if (preset === 'custom' && isValidDateKey(customFrom) && isValidDateKey(customTo)) {
    const [from, to] = customFrom <= customTo ? [customFrom, customTo] : [customTo, customFrom];
    return { from, to, sliceByDay: true, isCustomValid: true };
  }
  return { from: '2000-01-01', to: today, sliceByDay: false, isCustomValid: false };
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

  // Pre-register workspace roots for every indexed session so siblings sharing a projectId resolve cleanly,
  // and resolve subagent flags + parent ownership once so charts, KPIs, and session rollups stay consistent.
  const deletedIds = new Set<string>();
  const knownTopLevelIds = new Set<string>();
  const subagentIds = new Set<string>();
  const directParentMap = new Map<string, string>();
  for (const [id, s] of indexMap.entries()) {
    const isDeleted = Boolean(s.deletedAt) || (hasReadableBrain && !allDiskIds.has(id));
    if (isDeleted) deletedIds.add(id);
    const meta = isDeleted ? undefined : convMetaMap.get(id);
    const pid = meta?.projectId || s.projectId;
    if (!isDeleted && pid && s.workspaceRoot) {
      registerProjectName(pid, s.workspaceRoot, false);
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
        const diskInfo = detectSubagentFromDisk(appDataDirs, id, s.mtime);
        const diskParent = sanitizeParentId(diskInfo.parentId, id);
        if (diskParent) {
          s.parentId = diskParent;
          cacheDirty = true;
        }
      }
    } else if (!isDeleted) {
      const diskInfo =
        !metaParentId && !isKnownTopLevel && !meta?.title && !s.firstSnippet && !s.lastUser
          ? detectSubagentFromDisk(appDataDirs, id, s.mtime)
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

  type SubagentOwner =
    | { kind: 'live'; ownerId: string }
    | { kind: 'deleted'; ownerId: string }
    | { kind: 'unattributed' };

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

  // Aggregate KPIs, Token Donut, Timing Donut, Projects, Skills, Tools, Commands
  let billedTokens = 0;
  let subagentBilledTokens = 0;
  let deletedBilledTokens = 0;
  let unattributedSubagentBilledTokens = 0;
  let totalTurns = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalTimedOutput = 0;
  let toolCalls = 0;
  let toolBusyMs = 0;
  let activeMs = 0;
  let llmMs = 0;
  let overheadMs = 0;
  let idleCarvedMs = 0;
  let wallMs = 0;
  let llmCalls = 0;
  let compactions = 0;
  let activeSessions = 0;
  let archivedSessions = 0;
  let deletedSessions = 0;

  const sliceTotals: Record<BilledCategory, number> = {
    system: 0,
    checkpoint: 0,
    user: 0,
    inject: 0,
    skill: 0,
    toolCalls: 0,
    thinking: 0,
    answers: 0,
  };

  const projMap = new Map<string, { key: string; name: string; count: number; sessions: number; tokens: number; path?: string }>();
  const projectPathOf = (proj: { path?: string }): string | undefined => {
    if (!proj.path) return undefined;
    return canonicalProjectPathFromWorkspaceRoot(proj.path) || proj.path;
  };
  const projectKeyOf = (proj: { id: string; name: string; path?: string }): string => {
    return projectPathOf(proj) || proj.id || proj.name;
  };
  const disambiguateProjectNames = (
    entries: ReadonlyArray<{ key: string; name: string; path?: string }>,
  ): Map<string, string> => {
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
  };
  const skillMap = new Map<string, { name: string; count: number; sessions: number; tokens: number }>();
  const toolMap = new Map<string, { name: string; count: number; sessions: number; tokens: number }>();
  const cmdMap = new Map<string, { name: string; count: number; sessions: number; durationMs: number }>();
  const modelMap = new Map<
    string,
    {
      model: string;
      shortName: string;
      tokens: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      timedOutputTokens: number;
      thinkingTokens: number;
      llmMs: number;
      calls: number;
    }
  >();
  const catSessionsMap = new Map<BilledCategory, InsightsCategorySessionRef[]>();
  const survivalByFamily = Object.create(null) as IndexedCacheSurvivalMap;
  const survivalAll = Object.create(null) as Record<string, [number, number, number]>;
  let survivalTotal = 0;

  const mergeCacheSurvival = (src: IndexedCacheSurvivalMap | undefined): void => {
    if (!src) return;
    for (const [fam, bMap] of Object.entries(src)) {
      if (isUnsafeObjectKey(fam) || !CACHE_SURVIVAL_FAMILY_SET.has(fam) || !isPlainObj(bMap)) continue;
      for (const [bKey, tuple] of Object.entries(bMap)) {
        if (isUnsafeObjectKey(bKey) || !CACHE_SURVIVAL_BUCKET_KEY_SET.has(bKey) || !Array.isArray(tuple) || tuple.length !== 3) {
          continue;
        }
        const tot = Number(tuple[0]) || 0;
        const alive = Number(tuple[1]) || 0;
        const zero = Number(tuple[2]) || 0;
        if (tot <= 0) continue;
        survivalTotal += tot;
        addSurvivalTuple(survivalByFamily, fam as CacheSurvivalModelFamily, bKey as CacheSurvivalBucketKey, tot, alive, zero);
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

  const sessions: InsightsSessionCard[] = [];

  const mergeModels = (
    src: Record<string, IndexedModelStats> | undefined,
    sessModels?: Set<string>,
  ): void => {
    if (!src) return;
    for (const [mKey, mVal] of Object.entries(src)) {
      if (isUnsafeObjectKey(mKey) || !isPlainObj(mVal)) continue;
      if (sessModels && (Number(mVal.calls) > 0 || Number(mVal.tokens) > 0)) {
        sessModels.add(mKey);
      }
      const normShort = mKey === 'unknown' ? 'Unknown' : shortModelName(mKey);
      const displayShort =
        normShort !== mKey
          ? normShort
          : typeof mVal.shortName === 'string' && mVal.shortName
            ? mVal.shortName
            : mKey;
      const e = modelMap.get(mKey) || {
        model: mKey,
        shortName: displayShort,
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        timedOutputTokens: 0,
        thinkingTokens: 0,
        llmMs: 0,
        calls: 0,
      };
      e.tokens += Number(mVal.tokens) || 0;
      e.inputTokens += Number(mVal.inputTokens) || 0;
      e.cacheReadTokens += Number(mVal.cacheReadTokens) || 0;
      e.outputTokens += Number(mVal.outputTokens) || 0;
      e.timedOutputTokens += Number(mVal.timedOutputTokens ?? mVal.outputTokens) || 0;
      e.thinkingTokens += Number(mVal.thinkingTokens) || 0;
      e.llmMs += Number(mVal.llmMs) || 0;
      e.calls += Number(mVal.calls) || 0;
      modelMap.set(mKey, e);
    }
  };

  interface ResolvedSessionMeta {
    s: IndexedSessionSummary;
    meta: ReturnType<typeof convMetaMap.get>;
    running: boolean;
    archived: boolean;
    proj: { id: string; name: string; path?: string };
    title: string;
  }

  interface LiveMainEntry extends ResolvedSessionMeta {
    billedTokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    turns: number;
    steps: number;
    toolCalls: number;
    compactions: number;
    activeMs: number;
    slices: Record<BilledCategory, number>;
    modelNames: Set<string>;
    skillNames: Set<string>;
    toolNames: Set<string>;
    cmdNames: Set<string>;
  }

  interface SubagentRollup {
    count: number;
    billedTokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    steps: number;
    toolCalls: number;
    compactions: number;
    activeMs: number;
    slices: Record<BilledCategory, number>;
    days: Set<string>;
    modelNames: Set<string>;
    skillNames: Set<string>;
    toolNames: Set<string>;
    cmdNames: Set<string>;
    running: boolean;
    latestUpdatedAt: number;
  }

  const resolveSessionMeta = (s: IndexedSessionSummary, isDeleted: boolean): ResolvedSessionMeta => {
    const meta = isDeleted ? undefined : convMetaMap.get(s.id);
    const running = !isDeleted && meta?.runState === 'RUN_STATE_RUNNING';
    const archived = !isDeleted && meta?.archived === true;
    const rawProj = resolveProjectDisplay(meta?.projectId || s.projectId, s.workspaceRoot);
    const proj =
      rawProj.id !== '__unlinked__'
        ? rawProj
        : s.projectName
          ? { id: s.projectId || s.projectPath || s.projectName, name: s.projectName, path: s.projectPath }
          : rawProj;
    const title = meta?.title || s.firstSnippet.slice(0, 80) || s.id.slice(0, 8);
    if (!isDeleted && rawProj.id !== '__unlinked__') {
      if (
        s.projectName !== rawProj.name ||
        (rawProj.path && s.projectPath !== rawProj.path) ||
        (meta?.projectId && s.projectId !== meta.projectId)
      ) {
        s.projectName = rawProj.name;
        if (rawProj.path) s.projectPath = rawProj.path;
        if (meta?.projectId) s.projectId = meta.projectId;
        cacheDirty = true;
      }
    }
    return { s, meta, running, archived, proj, title };
  };

  const resolvedMetaCache = new Map<string, ResolvedSessionMeta>();
  const getResolvedMeta = (s: IndexedSessionSummary, isDeleted: boolean): ResolvedSessionMeta => {
    const hit = resolvedMetaCache.get(s.id);
    if (hit) return hit;
    const info = resolveSessionMeta(s, isDeleted);
    resolvedMetaCache.set(s.id, info);
    return info;
  };

  const liveMainMap = new Map<string, LiveMainEntry>();
  const rollupByOwner = new Map<string, SubagentRollup>();

  for (const s of inRange) {
    const isDeleted = deletedIds.has(s.id);
    const isSubagent = subagentIds.has(s.id);
    const owner = isSubagent ? subOwnerMap.get(s.id) : undefined;
    const info = getResolvedMeta(s, isDeleted);

    let sessBilled = 0;
    let sessInput = 0;
    let sessCacheRead = 0;
    let sessOutput = 0;
    let sessTurns = 0;
    let sessLlmCalls = 0;
    let sessToolCalls = 0;
    let sessCompactions = 0;
    let sessActiveMs = 0;
    const sessSlices = emptyBilledSlices();
    const sessDays = new Set<string>();
    const sessModelNames = new Set<string>();
    const sessSkillNames = new Set<string>();
    const sessToolNames = new Set<string>();
    const sessCmdNames = new Set<string>();
    if (sliceByDay) {
      for (const [day, d] of Object.entries(s.daily)) {
        if (day < from || day > to) continue;
        sessDays.add(day);
        sessBilled += d.billedTokens;
        sessInput += d.inputTokens;
        sessCacheRead += d.cacheReadTokens;
        sessOutput += d.outputTokens;
        sessTurns += d.userTurns;
        sessLlmCalls += d.llmCalls;
        sessToolCalls += d.toolCalls;
        sessCompactions += d.compactions;
        sessActiveMs += d.activeMs;
        billedTokens += d.billedTokens;
        totalTurns += d.userTurns;
        totalInput += d.inputTokens;
        totalCacheRead += d.cacheReadTokens;
        totalOutput += d.outputTokens;
        totalTimedOutput += d.timedOutputTokens ?? d.outputTokens;
        toolCalls += d.toolCalls;
        toolBusyMs += d.toolBusyMs;
        activeMs += d.activeMs;
        llmMs += d.llmMs;
        overheadMs += d.overheadMs;
        idleCarvedMs += d.idleCarvedMs;
        wallMs += d.wallMs;
        llmCalls += d.llmCalls;
        compactions += d.compactions;
        for (const key of RING_ORDER) {
          const sv = d.billedSlices[key] || 0;
          sessSlices[key] += sv;
          sliceTotals[key] += sv;
        }
        mergeModels(d.models, sessModelNames);
        mergeCacheSurvival(d.cacheSurvival);
        for (const [name, cnt] of Object.entries(d.skills)) {
          if (isUnsafeObjectKey(name)) continue;
          const e = skillMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
          e.count += cnt;
          if (!sessSkillNames.has(name)) {
            sessSkillNames.add(name);
            e.sessions += 1;
          }
          e.tokens += ownNum(d.skillTokens, name);
          skillMap.set(name, e);
        }
        for (const [name, cnt] of Object.entries(d.tools)) {
          if (isUnsafeObjectKey(name)) continue;
          const e = toolMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
          e.count += cnt;
          if (!sessToolNames.has(name)) {
            sessToolNames.add(name);
            e.sessions += 1;
          }
          e.tokens += ownNum(d.toolTokens, name);
          toolMap.set(name, e);
        }
        for (const [name, cnt] of Object.entries(d.cmds)) {
          if (isUnsafeObjectKey(name)) continue;
          const e = cmdMap.get(name) || { name, count: 0, sessions: 0, durationMs: 0 };
          e.count += cnt;
          if (!sessCmdNames.has(name)) {
            sessCmdNames.add(name);
            e.sessions += 1;
          }
          e.durationMs += ownNum(d.cmdDurationMs, name);
          cmdMap.set(name, e);
        }
      }
    } else {
      for (const day of Object.keys(s.daily)) sessDays.add(day);
      sessBilled = s.billedTokens;
      sessInput = s.inputTokens;
      sessCacheRead = s.cacheReadTokens;
      sessOutput = s.outputTokens;
      sessTurns = s.turns;
      sessLlmCalls = s.llmCalls;
      sessToolCalls = s.toolCalls;
      sessCompactions = s.compactions;
      sessActiveMs = s.activeMs;
      billedTokens += s.billedTokens;
      totalTurns += s.turns;
      totalInput += s.inputTokens;
      totalCacheRead += s.cacheReadTokens;
      totalOutput += s.outputTokens;
      totalTimedOutput += s.timedOutputTokens ?? s.outputTokens;
      toolCalls += s.toolCalls;
      toolBusyMs += s.toolBusyMs;
      activeMs += s.activeMs;
      llmMs += s.llmMs;
      overheadMs += s.overheadMs;
      idleCarvedMs += s.idleCarvedMs;
      wallMs += s.wallMs;
      llmCalls += s.llmCalls;
      compactions += s.compactions;
      for (const key of RING_ORDER) {
        const sv = s.billedSlices[key] || 0;
        sessSlices[key] = sv;
        sliceTotals[key] += sv;
      }
      mergeModels(s.models, sessModelNames);
      mergeCacheSurvival(s.cacheSurvival);
      for (const [name, cnt] of Object.entries(s.skills)) {
        if (isUnsafeObjectKey(name)) continue;
        const e = skillMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
        e.count += cnt;
        e.sessions += 1;
        e.tokens += ownNum(s.skillTokens, name);
        skillMap.set(name, e);
        sessSkillNames.add(name);
      }
      for (const [name, cnt] of Object.entries(s.tools)) {
        if (isUnsafeObjectKey(name)) continue;
        const e = toolMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
        e.count += cnt;
        e.sessions += 1;
        e.tokens += ownNum(s.toolTokens, name);
        toolMap.set(name, e);
        sessToolNames.add(name);
      }
      for (const [name, cnt] of Object.entries(s.cmds)) {
        if (isUnsafeObjectKey(name)) continue;
        const e = cmdMap.get(name) || { name, count: 0, sessions: 0, durationMs: 0 };
        e.count += cnt;
        e.sessions += 1;
        e.durationMs += ownNum(s.cmdDurationMs, name);
        cmdMap.set(name, e);
        sessCmdNames.add(name);
      }
    }

    let effProj = info.proj;
    if (isSubagent && owner?.kind === 'live') {
      const ownerSummary = indexMap.get(owner.ownerId);
      if (ownerSummary) {
        effProj = getResolvedMeta(ownerSummary, false).proj;
      }
    } else if (isSubagent && owner?.kind === 'deleted' && effProj.id === '__unlinked__') {
      const ownerSummary = indexMap.get(owner.ownerId);
      if (ownerSummary) {
        const ownerProj = getResolvedMeta(ownerSummary, true).proj;
        if (ownerProj.id !== '__unlinked__') effProj = ownerProj;
      }
    }

    const effProjKey = projectKeyOf(effProj);
    const effProjPath = projectPathOf(effProj);
    const pEntry = projMap.get(effProjKey) || {
      key: effProjKey,
      name: effProj.name,
      count: 0,
      sessions: 0,
      tokens: 0,
      path: effProjPath,
    };
    if (!isSubagent) {
      pEntry.count += 1;
      pEntry.sessions += 1;
    }
    pEntry.tokens += sessBilled;
    if (!pEntry.path && effProjPath) pEntry.path = effProjPath;
    projMap.set(effProjKey, pEntry);

    const sessSteps = sliceByDay ? Math.min(s.steps, sessLlmCalls) : s.steps;

    if (isSubagent) {
      subagentBilledTokens += sessBilled;
      if (owner?.kind === 'live') {
        if (sessBilled > 0 || sessLlmCalls > 0) {
          let r = rollupByOwner.get(owner.ownerId);
          if (!r) {
            r = {
              count: 0,
              billedTokens: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              steps: 0,
              toolCalls: 0,
              compactions: 0,
              activeMs: 0,
              slices: emptyBilledSlices(),
              days: new Set(),
              modelNames: new Set(),
              skillNames: new Set(),
              toolNames: new Set(),
              cmdNames: new Set(),
              running: false,
              latestUpdatedAt: 0,
            };
            rollupByOwner.set(owner.ownerId, r);
          }
          r.count += 1;
          r.billedTokens += sessBilled;
          r.inputTokens += sessInput;
          r.cacheReadTokens += sessCacheRead;
          r.outputTokens += sessOutput;
          r.steps += sessSteps;
          r.toolCalls += sessToolCalls;
          r.compactions += sessCompactions;
          r.activeMs += sessActiveMs;
          for (const key of RING_ORDER) r.slices[key] += sessSlices[key] || 0;
          for (const day of sessDays) r.days.add(day);
          for (const name of sessModelNames) r.modelNames.add(name);
          for (const name of sessSkillNames) r.skillNames.add(name);
          for (const name of sessToolNames) r.toolNames.add(name);
          for (const name of sessCmdNames) r.cmdNames.add(name);
          if (info.running) r.running = true;
          if (s.updatedAt > r.latestUpdatedAt) r.latestUpdatedAt = s.updatedAt;
        }
      } else if (owner?.kind === 'deleted') {
        deletedBilledTokens += sessBilled;
      } else {
        unattributedSubagentBilledTokens += sessBilled;
      }
      continue;
    }

    if (isDeleted) {
      deletedSessions++;
      deletedBilledTokens += sessBilled;
      continue;
    }

    liveMainMap.set(s.id, {
      ...info,
      billedTokens: sessBilled,
      inputTokens: sessInput,
      cacheReadTokens: sessCacheRead,
      outputTokens: sessOutput,
      turns: sessTurns,
      steps: sessSteps,
      toolCalls: sessToolCalls,
      compactions: sessCompactions,
      activeMs: sessActiveMs,
      slices: sessSlices,
      modelNames: sessModelNames,
      skillNames: sessSkillNames,
      toolNames: sessToolNames,
      cmdNames: sessCmdNames,
    });
  }

  // Ensure live parent sessions whose subagents were active in [from, to] still appear in the session list
  for (const ownerId of rollupByOwner.keys()) {
    if (liveMainMap.has(ownerId)) continue;
    const ownerSummary = indexMap.get(ownerId);
    if (!ownerSummary || deletedIds.has(ownerId) || subagentIds.has(ownerId)) continue;
    const info = getResolvedMeta(ownerSummary, false);
    const ownerProjKey = projectKeyOf(info.proj);
    const ownerProjPath = projectPathOf(info.proj);
    const pEntry = projMap.get(ownerProjKey) || {
      key: ownerProjKey,
      name: info.proj.name,
      count: 0,
      sessions: 0,
      tokens: 0,
      path: ownerProjPath,
    };
    pEntry.count += 1;
    pEntry.sessions += 1;
    if (!pEntry.path && ownerProjPath) pEntry.path = ownerProjPath;
    projMap.set(ownerProjKey, pEntry);
    liveMainMap.set(ownerId, {
      ...info,
      billedTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      turns: 0,
      steps: 0,
      toolCalls: 0,
      compactions: 0,
      activeMs: 0,
      slices: emptyBilledSlices(),
      modelNames: new Set(),
      skillNames: new Set(),
      toolNames: new Set(),
      cmdNames: new Set(),
    });
  }

  const activeProjectRows = [...projMap.values()].filter((p) => p.sessions > 0);
  const projectDisplayByKey = disambiguateProjectNames(activeProjectRows);

  for (const entry of liveMainMap.values()) {
    const { s, meta, running, archived, proj, title } = entry;
    const projectKey = projectKeyOf(proj);
    const project = projectDisplayByKey.get(projectKey) || proj.name;
    if (archived) archivedSessions++;
    else activeSessions++;

    const rollup = rollupByOwner.get(s.id);
    const hasRollup = Boolean(rollup && rollup.count > 0);
    const ownBilled = entry.billedTokens;
    const subBilled = hasRollup ? rollup!.billedTokens : 0;
    const mergedBilled = ownBilled + subBilled;
    const mergedInput = entry.inputTokens + (hasRollup ? rollup!.inputTokens : 0);
    const mergedCacheRead = entry.cacheReadTokens + (hasRollup ? rollup!.cacheReadTokens : 0);
    const mergedOutput = entry.outputTokens + (hasRollup ? rollup!.outputTokens : 0);
    const mergedSteps = entry.steps + (hasRollup ? rollup!.steps : 0);
    const mergedToolCalls = entry.toolCalls + (hasRollup ? rollup!.toolCalls : 0);
    const mergedCompactions = entry.compactions + (hasRollup ? rollup!.compactions : 0);
    const mergedActiveMs = entry.activeMs + (hasRollup ? rollup!.activeMs : 0);

    for (const key of RING_ORDER) {
      const sliceVal = (entry.slices[key] || 0) + (hasRollup ? rollup!.slices[key] || 0 : 0);
      if (sliceVal > 0) {
        const list = catSessionsMap.get(key) || [];
        list.push({ id: s.id, title, project, tokens: sliceVal });
        catSessionsMap.set(key, list);
      }
    }

    const mergedPromptTotal = mergedInput + mergedCacheRead;
    const mergedCacheHitRate =
      sliceByDay || hasRollup
        ? mergedPromptTotal > 0
          ? mergedCacheRead / mergedPromptTotal
          : 0
        : s.cacheHitRate;

    const mergedDays = new Set<string>(Object.keys(s.daily));
    const mergedModels = new Set<string>(entry.modelNames);
    const mergedSkills = new Set<string>(entry.skillNames);
    const mergedTools = new Set<string>(entry.toolNames);
    const mergedCmds = new Set<string>(entry.cmdNames);
    if (hasRollup) {
      for (const day of rollup!.days) mergedDays.add(day);
      for (const name of rollup!.modelNames) mergedModels.add(name);
      for (const name of rollup!.skillNames) mergedSkills.add(name);
      for (const name of rollup!.toolNames) mergedTools.add(name);
      for (const name of rollup!.cmdNames) mergedCmds.add(name);
    }
    if (!sliceByDay && mergedModels.size === 0 && s.model) {
      mergedModels.add(s.model);
    }

    sessions.push({
      id: s.id,
      title,
      project,
      projectKey,
      projectId: meta?.projectId || s.workspaceRoot || undefined,
      projectPath: proj.path,
      createdAt: s.createdAt,
      updatedAt: hasRollup ? Math.max(s.updatedAt, rollup!.latestUpdatedAt) : s.updatedAt,
      running: running || Boolean(hasRollup && rollup!.running),
      archived,
      isCurrent: s.id === opts.currentConvId,
      model: s.model,
      shortModel: s.shortModel,
      turns: entry.turns,
      steps: mergedSteps,
      billedTokens: mergedBilled,
      ...(hasRollup ? { ownBilledTokens: ownBilled, subagentCount: rollup!.count, subagentBilledTokens: subBilled } : {}),
      inputTokens: mergedInput,
      cacheReadTokens: mergedCacheRead,
      outputTokens: mergedOutput,
      currentPromptTokens: s.currentPromptTokens,
      contextWindow: s.contextWindow,
      occupancyPct: s.contextWindow > 0 ? Math.min(100, (s.currentPromptTokens / s.contextWindow) * 100) : 0,
      cacheHitRate: mergedCacheHitRate,
      compactions: mergedCompactions,
      activeMs: mergedActiveMs,
      toolCalls: mergedToolCalls,
      breakdown: s.breakdown,
      lastUser: s.lastUser || s.firstSnippet,
      ...(s.firstSnippet ? { firstSnippet: s.firstSnippet } : {}),
      days: [...mergedDays],
      modelNames: [...mergedModels],
      skillNames: [...mergedSkills],
      toolNames: [...mergedTools],
      cmdNames: [...mergedCmds],
    });
  }

  sessions.sort((a, b) => b.updatedAt - a.updatedAt);

  const totalPrompt = totalInput + totalCacheRead;
  const cacheHitRate = totalPrompt > 0 ? totalCacheRead / totalPrompt : 0;
  const tps =
    llmMs > 0 && totalTimedOutput > 0 ? Math.round((totalTimedOutput / (llmMs / 1000)) * 10) / 10 : 0;

  const projects: InsightsTallyRow[] = activeProjectRows
    .map((p) => ({
      ...p,
      name: projectDisplayByKey.get(p.key) || p.name,
    }))
    .sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions)
    .slice(0, 30);

  const skills: InsightsTallyRow[] = [...skillMap.values()]
    .sort((a, b) => b.count - a.count || b.sessions - a.sessions)
    .slice(0, 40)
    .map((sk) => {
      const cat = skillCatalog.get(sk.name);
      return {
        ...sk,
        description: cat?.description,
        path: cat?.path,
      };
    });

  const tools: InsightsTallyRow[] = [...toolMap.values()]
    .sort((a, b) => b.count - a.count || b.sessions - a.sessions)
    .slice(0, 40);

  const commands: InsightsTallyRow[] = [...cmdMap.values()]
    .sort((a, b) => b.count - a.count || b.sessions - a.sessions)
    .slice(0, 40);

  let toolTokenTotal = 0;
  for (const t of toolMap.values()) {
    if (t.tokens > 0) toolTokenTotal += t.tokens;
  }
  const toolTokenTally: InsightsTallyRow[] = [...toolMap.values()]
    .filter((t) => t.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || b.count - a.count)
    .slice(0, 15);

  let skillTokenTotal = 0;
  for (const sk of skillMap.values()) {
    if (sk.tokens > 0) skillTokenTotal += sk.tokens;
  }
  const skillTokenTally: InsightsTallyRow[] = [...skillMap.values()]
    .filter((sk) => sk.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || b.count - a.count)
    .slice(0, 15)
    .map((sk) => {
      const cat = skillCatalog.get(sk.name);
      return { ...sk, description: cat?.description, path: cat?.path };
    });

  let cmdDurationTotal = 0;
  for (const c of cmdMap.values()) {
    if (c.durationMs > 0) cmdDurationTotal += c.durationMs;
  }
  const cmdDurationTally: InsightsTallyRow[] = [...cmdMap.values()]
    .sort((a, b) => b.durationMs - a.durationMs || b.count - a.count)
    .slice(0, 15);

  const models: InsightsModelRow[] = [...modelMap.values()]
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls)
    .slice(0, 20)
    .map((m) => {
      const { timedOutputTokens, ...row } = m;
      const mPrompt = row.inputTokens + row.cacheReadTokens;
      return {
        ...row,
        cacheHitRate: mPrompt > 0 ? row.cacheReadTokens / mPrompt : 0,
        tps: row.llmMs > 0 && timedOutputTokens > 0 ? Math.round((timedOutputTokens / (row.llmMs / 1000)) * 10) / 10 : 0,
      };
    });

  const categoryTopSessions: Partial<Record<BilledCategory, InsightsCategorySessionRef[]>> = {};
  for (const [key, list] of catSessionsMap.entries()) {
    categoryTopSessions[key] = list.sort((a, b) => b.tokens - a.tokens).slice(0, 5);
  }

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
  const cacheSurvival: CacheSurvivalSummary = {
    minPrevCtxTokens: CACHE_SURVIVAL_MIN_PREV_CTX,
    aliveThresholdPct: Math.round(CACHE_SURVIVAL_ALIVE_RATIO * 100),
    total: survivalTotal,
    all: buildSurvivalBucketStats(survivalAll),
    byModel: survivalByModel,
  };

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
    kpis: {
      sessions: activeSessions + archivedSessions + deletedSessions,
      activeSessions,
      archivedSessions,
      deletedSessions,
      billedTokens,
      subagentBilledTokens,
      deletedBilledTokens,
      unattributedSubagentBilledTokens,
      inputTokens: totalInput,
      cacheReadTokens: totalCacheRead,
      outputTokens: totalOutput,
      totalTurns,
      cacheHitRate,
      toolCalls,
      toolBusyMs,
      activeMs,
      llmCalls,
      compactions,
    },
    daily7,
    trend,
    trendUnit,
    ...(trendTruncated ? { trendTruncated: true } : {}),
    heatmap56,
    heatmap,
    tokenBreakdown: RING_ORDER.map((key) => ({ key, value: sliceTotals[key] })),
    timing: {
      activeMs,
      llmMs,
      toolBusyMs,
      overheadMs,
      idleCarvedMs,
      wallMs,
      outputTokens: totalOutput,
      tps,
      llmCalls,
      toolCalls,
    },
    projects,
    skills,
    tools,
    commands,
    toolTokenTally,
    toolTokenTotal,
    skillTokenTally,
    skillTokenTotal,
    cmdDurationTally,
    cmdDurationTotal,
    models,
    categoryTopSessions,
    cacheSurvival,
    sessions,
  };
}
