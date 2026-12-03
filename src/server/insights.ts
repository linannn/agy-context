import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  BilledCategory,
  CategoryBreakdownMap,
  InsightsCategorySessionRef,
  InsightsDailyPoint,
  InsightsModelRow,
  InsightsPreset,
  InsightsSessionCard,
  InsightsSnapshot,
  InsightsTallyRow,
} from '../shared/types.ts';
import { billedParts, RING_ORDER } from '../shared/categories.ts';
import { toLocalDateKey } from '../shared/format.ts';
import { getAllCachedConvMeta } from './conversationService.ts';
import {
  analyzeConversation,
  getLocalSkillCatalog,
  invalidateConversationDirCache,
  listRecentConversations,
  peekConversationPromptSnippet,
  peekConversationWorkspaceRoot,
  registerProjectName,
  resolveProjectDisplay,
} from './transcript.ts';

interface IndexedDayData {
  billedTokens: number;
  turns: number;
  toolCalls: number;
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
  daily: Record<string, IndexedDayData>;
  hourly?: Record<string, IndexedDayData>;
  skills: Record<string, number>;
  skillTokens?: Record<string, number>;
  tools: Record<string, number>;
  toolTokens?: Record<string, number>;
  cmds: Record<string, number>;
  cmdDurationMs?: Record<string, number>;
  models?: Record<string, { shortName: string; tokens: number; outputTokens: number; llmMs: number; calls: number }>;
}

interface DiskCachePayload {
  version: 3;
  sessions: Record<string, IndexedSessionSummary>;
}

const MAX_CORPUS_SESSIONS = 250;
const SLICE_BATCH = 2;

const indexMap = new Map<string, IndexedSessionSummary>();
const backfillState = {
  total: 0,
  indexed: 0,
  running: false,
  lastUpdated: 0,
  loadedDisk: false,
};

function cacheFilePath(): string {
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(tmpdir(), 'agy-context');
  return join(dir, 'insights-cache.v3.json');
}

function toLocalHourKey(ts: number): string {
  const d = new Date(ts);
  const h = String(d.getHours()).padStart(2, '0');
  return `${toLocalDateKey(ts)} ${h}`;
}

function weekStartOf(dayStr: string): string {
  const d = new Date(`${dayStr}T00:00:00`);
  if (!Number.isFinite(d.getTime())) return dayStr;
  const wd = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - wd);
  return toLocalDateKey(d.getTime());
}

function loadDiskCacheOnce(): void {
  if (backfillState.loadedDisk) return;
  backfillState.loadedDisk = true;
  const p = cacheFilePath();
  try {
    if (!existsSync(p)) return;
    const parsed = JSON.parse(readFileSync(p, 'utf-8')) as DiskCachePayload;
    if (parsed?.version === 3 && parsed.sessions && typeof parsed.sessions === 'object') {
      for (const [id, entry] of Object.entries(parsed.sessions)) {
        if (entry && typeof entry.mtime === 'number') indexMap.set(id, entry);
      }
    }
  } catch {
    // ignore corrupted cache
  }
}

let diskSaveTimer: ReturnType<typeof setTimeout> | null = null;
let diskWriteInFlight = false;
let diskWritePending = false;

function flushDiskCache(): void {
  if (diskWriteInFlight) {
    diskWritePending = true;
    return;
  }
  diskWriteInFlight = true;
  diskWritePending = false;
  const p = cacheFilePath();
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(p), { recursive: true });
    const sessions: Record<string, IndexedSessionSummary> = {};
    const entries = [...indexMap.entries()]
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, MAX_CORPUS_SESSIONS);
    for (const [k, v] of entries) sessions[k] = v;
    const payload = JSON.stringify({ version: 3, sessions });
    void writeFile(tmp, payload, 'utf-8')
      .then(() => rename(tmp, p))
      .catch(() => {
        void unlink(tmp).catch(() => {});
      })
      .finally(() => {
        diskWriteInFlight = false;
        if (diskWritePending) flushDiskCache();
      });
  } catch {
    diskWriteInFlight = false;
  }
}

function saveDiskCache(): void {
  if (diskSaveTimer) return;
  diskSaveTimer = setTimeout(() => {
    diskSaveTimer = null;
    flushDiskCache();
  }, 50);
  diskSaveTimer.unref?.();
}

function indexSingleSession(appData: string, id: string, mtime: number, size: number): IndexedSessionSummary | null {
  const existing = indexMap.get(id);
  if (existing && existing.mtime === mtime && existing.size === size) {
    return existing;
  }

  const snap = analyzeConversation(appData, id, { includeLocalConfig: false });
  if (!snap) return null;

  const daily: Record<string, IndexedDayData> = {};
  const hourly: Record<string, IndexedDayData> = {};
  for (const r of snap.requests) {
    const ts = r.time || mtime;
    const day = toLocalDateKey(ts);
    const cur = daily[day] || { billedTokens: 0, turns: 0, toolCalls: 0 };
    cur.billedTokens += r.total + r.outputTokens;
    cur.turns += 1;
    daily[day] = cur;

    const hr = toLocalHourKey(ts);
    const hCur = hourly[hr] || { billedTokens: 0, turns: 0, toolCalls: 0 };
    hCur.billedTokens += r.total + r.outputTokens;
    hCur.turns += 1;
    hourly[hr] = hCur;
  }
  for (const n of snap.nodes) {
    if (n.type !== 'GENERIC') continue;
    const ts = n.time || mtime;
    const day = toLocalDateKey(ts);
    const cur = daily[day] || { billedTokens: 0, turns: 0, toolCalls: 0 };
    cur.toolCalls += 1;
    daily[day] = cur;

    const hr = toLocalHourKey(ts);
    const hCur = hourly[hr] || { billedTokens: 0, turns: 0, toolCalls: 0 };
    hCur.toolCalls += 1;
    hourly[hr] = hCur;
  }
  if (Object.keys(daily).length === 0) {
    daily[toLocalDateKey(mtime)] = { billedTokens: 0, turns: 0, toolCalls: 0 };
  }

  const skills: Record<string, number> = {};
  const skillTokens: Record<string, number> = {};
  for (const s of snap.skillTally) {
    skills[s.name] = s.count;
    if (s.tokens > 0) skillTokens[s.name] = s.tokens;
  }
  const tools: Record<string, number> = {};
  const toolTokens: Record<string, number> = {};
  for (const t of snap.toolTally) {
    tools[t.name] = t.count;
    if (t.tokens > 0) toolTokens[t.name] = t.tokens;
  }
  const cmds: Record<string, number> = {};
  for (const c of snap.commandTally) {
    cmds[c.name] = c.count;
  }
  const cmdDurationMs: Record<string, number> = {};
  for (const c of snap.commands) {
    if (c.durationMs > 0) {
      cmdDurationMs[c.program] = (cmdDurationMs[c.program] || 0) + c.durationMs;
    }
  }
  const models: Record<string, { shortName: string; tokens: number; outputTokens: number; llmMs: number; calls: number }> = {};
  for (const r of snap.requests) {
    const key = r.model || 'unknown';
    const cur = models[key] || { shortName: r.shortModel || key, tokens: 0, outputTokens: 0, llmMs: 0, calls: 0 };
    cur.tokens += r.total + r.outputTokens;
    cur.outputTokens += r.outputTokens;
    cur.llmMs += r.llmMs;
    cur.calls += 1;
    models[key] = cur;
  }

  const slicesArr = billedParts({
    current: snap.current,
    billedInputTokens: snap.summary.sessionTotalPromptTokens,
    outputTokens: snap.summary.totalOutputTokens,
    liveReasoning: snap.summary.liveReasoning,
    liveAnswers: snap.summary.liveAnswerTokens,
    liveCalls: snap.summary.liveCallTokens,
    genReasoning: snap.summary.generatedReasoning,
    genAnswers: snap.summary.generatedAnswerTokens,
    genCalls: snap.summary.generatedCallTokens,
  });
  const billedSlices = {} as Record<BilledCategory, number>;
  for (const s of slicesArr) billedSlices[s.key] = s.value;

  const lastUserNode = [...snap.nodes].reverse().find((n) => n.cat === 'user' && n.preview);
  const createdMs = snap.summary.firstTimestamp ? Date.parse(snap.summary.firstTimestamp) : mtime;
  const updatedMs = snap.summary.lastTimestamp ? Date.parse(snap.summary.lastTimestamp) : mtime;

  const summary: IndexedSessionSummary = {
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
    firstSnippet: peekConversationPromptSnippet(appData, id),
    workspaceRoot: snap.summary.workspaceRoot || peekConversationWorkspaceRoot(appData, id) || undefined,
    daily,
    hourly,
    skills,
    skillTokens,
    tools,
    toolTokens,
    cmds,
    cmdDurationMs,
    models,
  };
  indexMap.set(id, summary);
  return summary;
}

export function triggerInsightsBackfill(appDataDirs: readonly string[], force = false): void {
  loadDiskCacheOnce();
  if (backfillState.running) return;
  const discovered = listRecentConversations(appDataDirs, MAX_CORPUS_SESSIONS);
  backfillState.total = discovered.length;

  const stale = discovered.filter((d) => {
    if (force) return true;
    const hit = indexMap.get(d.id);
    return !hit || hit.mtime !== d.mtime || hit.size !== d.size;
  });

  if (stale.length === 0) {
    backfillState.indexed = discovered.length;
    backfillState.lastUpdated = Date.now();
    return;
  }

  backfillState.running = true;
  let cursor = 0;

  const step = () => {
    const end = Math.min(cursor + SLICE_BATCH, stale.length);
    for (let i = cursor; i < end; i++) {
      const item = stale[i];
      indexSingleSession(item.appData, item.id, item.mtime, item.size);
    }
    cursor = end;
    backfillState.indexed = discovered.filter((d) => indexMap.has(d.id)).length;
    backfillState.lastUpdated = Date.now();

    if (cursor < stale.length) {
      const next = setTimeout(step, 30);
      next.unref?.();
    } else {
      backfillState.running = false;
      saveDiskCache();
    }
  };

  const first = setTimeout(step, 30);
  first.unref?.();
}

function dateDaysAgo(daysAgo: number): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return toLocalDateKey(d.getTime());
}

function resolveRange(preset: InsightsPreset, customFrom?: string, customTo?: string): { from: string; to: string } {
  const today = dateDaysAgo(0);
  if (preset === 'today') return { from: today, to: today };
  if (preset === '7d') return { from: dateDaysAgo(6), to: today };
  if (preset === '30d') return { from: dateDaysAgo(29), to: today };
  if (preset === 'custom' && customFrom && customTo) {
    return customFrom <= customTo ? { from: customFrom, to: customTo } : { from: customTo, to: customFrom };
  }
  return { from: '2000-01-01', to: today };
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
  loadDiskCacheOnce();
  if (opts.forceRefresh) invalidateConversationDirCache();
  const discovered = listRecentConversations(appDataDirs, MAX_CORPUS_SESSIONS);
  backfillState.total = discovered.length;

  // Synchronously index only up to 4 newest unindexed sessions so first render stays snappy;
  // background backfill fills the rest in 30ms slices.
  let quickIndexed = 0;
  for (const item of discovered) {
    const hit = indexMap.get(item.id);
    if (!hit || hit.mtime !== item.mtime || hit.size !== item.size) {
      if (quickIndexed < 4) {
        indexSingleSession(item.appData, item.id, item.mtime, item.size);
        quickIndexed++;
      }
    }
  }
  if (quickIndexed > 0) saveDiskCache();
  triggerInsightsBackfill(appDataDirs, opts.forceRefresh === true);

  const preset: InsightsPreset = opts.preset || '7d';
  const { from, to } = resolveRange(preset, opts.from, opts.to);
  const convMetaMap = getAllCachedConvMeta();
  const skillCatalog = getLocalSkillCatalog();

  const discoveredIds = new Set(discovered.map((d) => d.id));
  const inRange: IndexedSessionSummary[] = [];

  for (const [id, s] of indexMap.entries()) {
    if (!discoveredIds.has(id)) continue;
    const days = Object.keys(s.daily);
    const hasOverlap =
      preset === 'all' || days.some((d) => d >= from && d <= to) || (toLocalDateKey(s.updatedAt) >= from && toLocalDateKey(s.updatedAt) <= to);
    if (hasOverlap) inRange.push(s);
  }

  // Pre-register workspace roots for every indexed session so siblings sharing a projectId resolve cleanly
  for (const [id, s] of indexMap.entries()) {
    if (!discoveredIds.has(id)) continue;
    const meta = convMetaMap.get(id);
    if (meta?.projectId && s.workspaceRoot) {
      registerProjectName(meta.projectId, s.workspaceRoot, false);
    }
  }

  // Build 56-day heatmap (aligned to 8 full weeks ending today), 7-day chart & range-aware trend
  const dayAgg = new Map<string, { billedTokens: number; turns: number; sessions: Set<string>; toolCalls: number }>();
  const hourAgg = new Map<string, { billedTokens: number; turns: number; sessions: Set<string>; toolCalls: number }>();
  for (const [id, s] of indexMap.entries()) {
    if (!discoveredIds.has(id)) continue;
    for (const [day, d] of Object.entries(s.daily)) {
      let bucket = dayAgg.get(day);
      if (!bucket) {
        bucket = { billedTokens: 0, turns: 0, sessions: new Set(), toolCalls: 0 };
        dayAgg.set(day, bucket);
      }
      bucket.billedTokens += d.billedTokens;
      bucket.turns += d.turns;
      bucket.toolCalls += d.toolCalls;
      bucket.sessions.add(id);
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
        hBucket.sessions.add(id);
      }
    }
  }

  const daily7: InsightsDailyPoint[] = [];
  for (let i = 6; i >= 0; i--) {
    const day = dateDaysAgo(i);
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
  let trend: InsightsDailyPoint[] = [];
  if (preset === 'today') {
    trendUnit = 'hour';
    const today = dateDaysAgo(0);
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
      const day = dateDaysAgo(i);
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
    const earliest = activeDays[0] || dateDaysAgo(6);
    const latest = activeDays[activeDays.length - 1] || to;
    const spanDays = Math.max(
      1,
      Math.round((Date.parse(`${latest}T00:00:00`) - Date.parse(`${earliest}T00:00:00`)) / 86_400_000) + 1,
    );
    if (spanDays <= 31) {
      trendUnit = 'day';
      const totalDays = Math.max(7, spanDays);
      const startDate = new Date(`${latest}T00:00:00`);
      startDate.setDate(startDate.getDate() - (totalDays - 1));
      for (let i = 0; i < totalDays; i++) {
        const cur = new Date(startDate);
        cur.setDate(startDate.getDate() + i);
        const day = toLocalDateKey(cur.getTime());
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
      const weeks = [...weekAgg.keys()].sort().slice(-16);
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
    const day = dateDaysAgo(i);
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
  const todayStr = dateDaysAgo(0);
  const todayMondayStr = weekStartOf(todayStr);
  const minStartDate = new Date(`${todayMondayStr}T00:00:00`);
  minStartDate.setDate(minStartDate.getDate() - 25 * 7);
  const minStartStr = toLocalDateKey(minStartDate.getTime());
  const maxStartDate = new Date(`${todayMondayStr}T00:00:00`);
  maxStartDate.setDate(maxStartDate.getDate() - 51 * 7);
  const maxStartStr = toLocalDateKey(maxStartDate.getTime());

  let earliestActiveDay = '';
  for (const [day, b] of dayAgg.entries()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > todayStr) continue;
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
  let totalTurns = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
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

  const projMap = new Map<string, { name: string; count: number; sessions: number; tokens: number; path?: string }>();
  const skillMap = new Map<string, { name: string; count: number; sessions: number; tokens: number }>();
  const toolMap = new Map<string, { name: string; count: number; sessions: number; tokens: number }>();
  const cmdMap = new Map<string, { name: string; count: number; sessions: number; durationMs: number }>();
  const modelMap = new Map<string, { model: string; shortName: string; tokens: number; outputTokens: number; llmMs: number; calls: number }>();
  const catSessionsMap = new Map<BilledCategory, InsightsCategorySessionRef[]>();

  const sessions: InsightsSessionCard[] = [];

  for (const s of inRange) {
    const meta = convMetaMap.get(s.id);
    const running = meta?.runState === 'RUN_STATE_RUNNING';
    const archived = meta?.archived === true;
    const proj = resolveProjectDisplay(meta?.projectId, s.workspaceRoot);
    const project = proj.name;
    const title = meta?.title || s.firstSnippet.slice(0, 80) || s.id.slice(0, 8);

    if (archived) archivedSessions++;
    else activeSessions++;

    billedTokens += s.billedTokens;
    totalTurns += s.turns;
    totalInput += s.inputTokens;
    totalCacheRead += s.cacheReadTokens;
    totalOutput += s.outputTokens;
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
      const sliceVal = s.billedSlices[key] || 0;
      sliceTotals[key] += sliceVal;
      if (sliceVal > 0) {
        const list = catSessionsMap.get(key) || [];
        list.push({ id: s.id, title, project, tokens: sliceVal });
        catSessionsMap.set(key, list);
      }
    }

    const pEntry = projMap.get(project) || { name: project, count: 0, sessions: 0, tokens: 0, path: proj.path };
    pEntry.count += 1;
    pEntry.sessions += 1;
    pEntry.tokens += s.billedTokens;
    if (!pEntry.path && proj.path) pEntry.path = proj.path;
    projMap.set(project, pEntry);

    for (const [name, cnt] of Object.entries(s.skills)) {
      const e = skillMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
      e.count += cnt;
      e.sessions += 1;
      e.tokens += s.skillTokens?.[name] || 0;
      skillMap.set(name, e);
    }
    for (const [name, cnt] of Object.entries(s.tools)) {
      const e = toolMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
      e.count += cnt;
      e.sessions += 1;
      e.tokens += s.toolTokens?.[name] || 0;
      toolMap.set(name, e);
    }
    for (const [name, cnt] of Object.entries(s.cmds)) {
      const e = cmdMap.get(name) || { name, count: 0, sessions: 0, durationMs: 0 };
      e.count += cnt;
      e.sessions += 1;
      e.durationMs += s.cmdDurationMs?.[name] || 0;
      cmdMap.set(name, e);
    }
    if (s.models) {
      for (const [mKey, mVal] of Object.entries(s.models)) {
        const e = modelMap.get(mKey) || {
          model: mKey,
          shortName: mVal.shortName,
          tokens: 0,
          outputTokens: 0,
          llmMs: 0,
          calls: 0,
        };
        e.tokens += mVal.tokens;
        e.outputTokens += mVal.outputTokens;
        e.llmMs += mVal.llmMs;
        e.calls += mVal.calls;
        modelMap.set(mKey, e);
      }
    }

    sessions.push({
      id: s.id,
      title,
      project,
      projectId: meta?.projectId || s.workspaceRoot || undefined,
      projectPath: proj.path,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      running,
      archived,
      isCurrent: s.id === opts.currentConvId,
      model: s.model,
      shortModel: s.shortModel,
      turns: s.turns,
      steps: s.steps,
      billedTokens: s.billedTokens,
      inputTokens: s.inputTokens,
      cacheReadTokens: s.cacheReadTokens,
      outputTokens: s.outputTokens,
      currentPromptTokens: s.currentPromptTokens,
      contextWindow: s.contextWindow,
      occupancyPct: s.contextWindow > 0 ? Math.min(100, (s.currentPromptTokens / s.contextWindow) * 100) : 0,
      cacheHitRate: s.cacheHitRate,
      compactions: s.compactions,
      activeMs: s.activeMs,
      toolCalls: s.toolCalls,
      breakdown: s.breakdown,
      lastUser: s.lastUser || s.firstSnippet,
      days: Object.keys(s.daily),
      skillNames: Object.keys(s.skills),
      toolNames: Object.keys(s.tools),
      cmdNames: Object.keys(s.cmds),
    });
  }

  sessions.sort((a, b) => b.updatedAt - a.updatedAt);

  const totalPrompt = totalInput + totalCacheRead;
  const cacheHitRate = totalPrompt > 0 ? totalCacheRead / totalPrompt : 0;
  const tps = llmMs > 0 && totalOutput > 0 ? Math.round((totalOutput / (llmMs / 1000)) * 10) / 10 : 0;

  const projects: InsightsTallyRow[] = [...projMap.values()]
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

  const toolTokenTally: InsightsTallyRow[] = [...toolMap.values()]
    .filter((t) => t.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || b.count - a.count)
    .slice(0, 15);

  const skillTokenTally: InsightsTallyRow[] = [...skillMap.values()]
    .filter((sk) => sk.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || b.count - a.count)
    .slice(0, 15)
    .map((sk) => {
      const cat = skillCatalog.get(sk.name);
      return { ...sk, description: cat?.description, path: cat?.path };
    });

  const cmdDurationTally: InsightsTallyRow[] = [...cmdMap.values()]
    .sort((a, b) => b.durationMs - a.durationMs || b.count - a.count)
    .slice(0, 15);

  const models: InsightsModelRow[] = [...modelMap.values()]
    .sort((a, b) => b.llmMs - a.llmMs || b.tokens - a.tokens)
    .slice(0, 12)
    .map((m) => ({
      ...m,
      tps: m.llmMs > 0 && m.outputTokens > 0 ? Math.round((m.outputTokens / (m.llmMs / 1000)) * 10) / 10 : 0,
    }));

  const categoryTopSessions: Partial<Record<BilledCategory, InsightsCategorySessionRef[]>> = {};
  for (const [key, list] of catSessionsMap.entries()) {
    categoryTopSessions[key] = list.sort((a, b) => b.tokens - a.tokens).slice(0, 5);
  }

  return {
    range: { preset, from, to },
    backfill: {
      total: backfillState.total,
      indexed: Math.min(backfillState.total, indexMap.size),
      running: backfillState.running,
      lastUpdated: backfillState.lastUpdated,
    },
    kpis: {
      sessions: sessions.length,
      activeSessions,
      archivedSessions,
      billedTokens,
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
    skillTokenTally,
    cmdDurationTally,
    models,
    categoryTopSessions,
    sessions,
  };
}
