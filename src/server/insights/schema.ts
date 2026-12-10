import type {
  BilledCategory,
  CacheSurvivalBucketKey,
  CacheSurvivalModelFamily,
  CategoryBreakdownMap,
  InsightsPreset,
} from '../../shared/types.ts';
import {
  CACHE_SURVIVAL_BUCKET_KEY_SET,
  CACHE_SURVIVAL_FAMILIES,
} from '../../shared/cacheSurvival.ts';
import { RING_ORDER } from '../../shared/categories.ts';
import { toLocalDateKey } from '../../shared/format.ts';
import { ID_RE } from '../conversationService.ts';
import type { analyzeConversation } from '../transcript/index.ts';
import { isUnsafeObjectKey } from '../transcript/index.ts';

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type IndexableSessionSnapshot = NonNullable<ReturnType<typeof analyzeConversation>>;

export interface IndexedHourData {
  billedTokens: number;
  /** LLM request count in this hour (preserved field name for chart compatibility). */
  turns: number;
  toolCalls: number;
}

export interface IndexedModelStats {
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
export type IndexedCacheSurvivalMap = Record<string, Record<string, [number, number, number]>>;

export interface IndexedDayData extends IndexedHourData {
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

export interface IndexedSessionSummary {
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

export interface DiskCachePayload {
  version: 12;
  sessions: Record<string, IndexedSessionSummary>;
}

export function emptyBilledSlices(): Record<BilledCategory, number> {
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

export function emptyDayData(): IndexedDayData {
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

export function ownNum(rec: Record<string, number> | undefined, key: string): number {
  if (!rec || !Object.prototype.hasOwnProperty.call(rec, key)) return 0;
  const v = Number(rec[key]);
  return Number.isFinite(v) ? v : 0;
}

export function sanitizeNumMapStrict(raw: unknown): Record<string, number> | null {
  if (!isPlainObj(raw)) return null;
  const out = Object.create(null) as Record<string, number>;
  for (const [k, v] of Object.entries(raw)) {
    if (isUnsafeObjectKey(k)) continue;
    if (!isFiniteNum(v)) return null;
    out[k] = v;
  }
  return out;
}

export function isPlainObj(v: unknown): v is Record<string, unknown> {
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

export function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function sanitizeModelsMap(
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

export function sanitizeBilledSlices(raw: unknown): Record<BilledCategory, number> | null {
  if (!isPlainObj(raw)) return null;
  const out = emptyBilledSlices();
  for (const key of RING_ORDER) {
    const val = raw[key];
    if (!isFiniteNum(val)) return null;
    out[key] = val;
  }
  return out;
}

export const CACHE_SURVIVAL_FAMILY_SET = new Set<string>(CACHE_SURVIVAL_FAMILIES);

export function sanitizeCacheSurvivalMap(raw: unknown, allowMissing = false): IndexedCacheSurvivalMap | null {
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

export function addSurvivalTuple(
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

export function sanitizeBreakdown(raw: unknown): CategoryBreakdownMap | null {
  if (!isPlainObj(raw)) return null;
  const out = {} as CategoryBreakdownMap;
  for (const key of BREAKDOWN_KEYS) {
    const val = raw[key];
    if (!isFiniteNum(val)) return null;
    out[key] = val;
  }
  return out;
}

export function sanitizeLoadedSession(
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

export function toLocalHourKey(ts: number): string {
  const dateKey = toLocalDateKey(ts);
  if (!dateKey) return '';
  const d = new Date(ts);
  const h = String(d.getHours()).padStart(2, '0');
  return `${dateKey} ${h}`;
}

export function weekStartOf(dayStr: string): string {
  const d = new Date(`${dayStr}T00:00:00`);
  if (!Number.isFinite(d.getTime())) return dayStr;
  const wd = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - wd);
  return toLocalDateKey(d.getTime());
}

export function sanitizeParentId(raw: string | undefined, selfId: string): string {
  if (!raw || raw === selfId || !ID_RE.test(raw) || isUnsafeObjectKey(raw)) return '';
  return raw;
}

export function dateDaysAgo(daysAgo: number, now = new Date()): string {
  const d = new Date(now.getTime());
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return toLocalDateKey(d.getTime());
}

export function isValidDateKey(s: string | undefined): s is string {
  if (!s || !DATE_KEY_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00`);
  return Number.isFinite(d.getTime()) && toLocalDateKey(d.getTime()) === s;
}

export function resolveRange(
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
