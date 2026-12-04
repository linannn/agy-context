import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { UsageBucket, UsageGroup, UsageSnapshot, UsageWindowKind } from '../shared/types.ts';

const USAGE_TTL_MS = 5 * 60_000;
const USAGE_FAIL_BACKOFF_MS = 60_000;
const USAGE_CLI_MISS_BACKOFF_MS = 5 * 60_000;
const USAGE_EXEC_TIMEOUT_MS = 15_000;

export type UsageExecFn = (
  bin: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

interface DiskUsageCache {
  version: 1;
  snapshot: UsageSnapshot;
}

let cachedUsage: UsageSnapshot | null = null;
let loadedDisk = false;
let lastFailure: { at: number; reason: 'cli_not_found' | 'exec_error' | 'parse_error'; error?: string } | null = null;
let inFlight: Promise<UsageSnapshot> | null = null;
let diskWriteSeq = 0;
let diskWriteInFlight = false;
let diskWritePending: { path: string; snapshot: UsageSnapshot } | null = null;
let diskWritePromise: Promise<void> | null = null;

function defaultExec(bin: string, args: readonly string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          NO_COLOR: '1',
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

let execFn: UsageExecFn = defaultExec;

function usageCachePath(): string {
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(homedir(), '.cache', 'agy-context');
  return join(dir, 'usage-cache.v1.json');
}

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinary(): string | null {
  const envBin = process.env.AGY_BIN?.trim();
  if (envBin) {
    return isExecutableFile(envBin) ? envBin : null;
  }
  const home = homedir();
  const candidates = [
    join(home, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    '/usr/bin/agy',
  ];
  for (const cand of candidates) {
    if (isExecutableFile(cand)) return cand;
  }
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(':')) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const full = join(trimmed, 'agy');
    if (isExecutableFile(full)) return full;
  }
  return null;
}

function normalizeResetTime(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  return trimmed;
}

function normalizeWindow(raw: unknown, id: string, name: string): UsageWindowKind {
  if (raw === '5h' || raw === 'weekly') return raw;
  const hay = `${id} ${name}`.toLowerCase();
  if (hay.includes('5h') || hay.includes('five hour') || hay.includes('5-hour')) return '5h';
  if (hay.includes('week')) return 'weekly';
  return 'other';
}

function clampFraction(v: unknown, allowNumericString = false): number | null {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    return Math.max(0, Math.min(1, v));
  }
  if (allowNumericString && typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(1, n));
  }
  return null;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through to line/brace extraction
  }
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    const s = line.trim();
    if (!s.startsWith('{') || !s.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // try next line
    }
  }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(trimmed.slice(first, last + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

interface RawUsageBucketDraft {
  rawId: string;
  name: string;
  window: UsageWindowKind;
  remainingFraction: number;
  resetTime: string;
  description?: string;
}

interface RawUsageGroupDraft {
  name: string;
  description?: string;
  buckets: RawUsageBucketDraft[];
}

function finalizeUsageGroups(drafts: readonly RawUsageGroupDraft[]): UsageGroup[] {
  // Count raw IDs upfront so any cross-group collision prefixes ALL colliding groups consistently regardless of order
  const rawIdCounts = new Map<string, number>();
  for (const g of drafts) {
    for (const b of g.buckets) {
      if (b.rawId) {
        rawIdCounts.set(b.rawId, (rawIdCounts.get(b.rawId) || 0) + 1);
      }
    }
  }

  const seenBucketIds = new Set<string>();
  const groups: UsageGroup[] = [];
  for (const g of drafts) {
    const buckets: UsageBucket[] = [];
    for (const b of g.buckets) {
      const conflicts = Boolean(b.rawId) && (rawIdCounts.get(b.rawId) || 0) > 1;
      const scopedBase = `${g.name}:${b.rawId || b.name}`;
      const preferred = b.rawId && !conflicts ? b.rawId : scopedBase;
      let candidate = seenBucketIds.has(preferred) ? scopedBase : preferred;
      let suffix = 2;
      while (seenBucketIds.has(candidate)) {
        candidate = `${scopedBase}#${suffix++}`;
      }
      seenBucketIds.add(candidate);
      buckets.push({
        id: candidate,
        name: b.name,
        window: b.window,
        remainingFraction: b.remainingFraction,
        resetTime: b.resetTime,
        ...(b.description ? { description: b.description } : {}),
      });
    }
    if (buckets.length > 0) {
      groups.push({
        name: g.name,
        ...(g.description ? { description: g.description } : {}),
        buckets,
      });
    }
  }
  return groups;
}

export function parseAgyUsageJson(stdout: string, fetchedAt = Date.now()): UsageSnapshot | null {
  const obj = extractJsonObject(stdout);
  if (!obj) return null;

  const cmd = obj.command && typeof obj.command === 'object' ? (obj.command as Record<string, unknown>) : null;
  const data = cmd?.data && typeof cmd.data === 'object' ? (cmd.data as Record<string, unknown>) : null;
  const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
  const description = typeof data?.description === 'string' ? data.description.trim() : undefined;

  const drafts: RawUsageGroupDraft[] = [];
  for (const rg of rawGroups) {
    if (!rg || typeof rg !== 'object') continue;
    const gObj = rg as Record<string, unknown>;
    const gName = typeof gObj.name === 'string' ? gObj.name.trim() : '';
    if (!gName) continue;
    const gDesc = typeof gObj.description === 'string' ? gObj.description.trim() : undefined;
    const rawBuckets = Array.isArray(gObj.buckets) ? gObj.buckets : [];
    const buckets: RawUsageBucketDraft[] = [];
    for (const rb of rawBuckets) {
      if (!rb || typeof rb !== 'object') continue;
      const bObj = rb as Record<string, unknown>;
      const frac = clampFraction(bObj.remaining_fraction ?? bObj.remainingFraction, true);
      if (frac === null) continue;
      const id = typeof bObj.id === 'string' ? bObj.id.trim() : '';
      const name = typeof bObj.name === 'string' ? bObj.name.trim() : id;
      if (!name) continue;
      buckets.push({
        rawId: id,
        name,
        window: normalizeWindow(bObj.window, id, name),
        remainingFraction: frac,
        resetTime: normalizeResetTime(bObj.reset_time ?? bObj.resetTime),
        ...(typeof bObj.description === 'string' && bObj.description.trim()
          ? { description: bObj.description.trim() }
          : {}),
      });
    }
    if (buckets.length > 0) {
      drafts.push({
        name: gName,
        ...(gDesc ? { description: gDesc } : {}),
        buckets,
      });
    }
  }

  // Fallback: parse TSV lines in `response` if structured `command.data.groups` is absent
  if (drafts.length === 0 && typeof obj.response === 'string' && obj.response.trim()) {
    const byGroup = new Map<string, RawUsageBucketDraft[]>();
    for (const line of obj.response.split(/\r?\n/)) {
      const parts = line.split('\t').map((s) => s.trim());
      if (parts.length < 3) continue;
      const [gName, bName, pctStr, resetStr = ''] = parts;
      if (!gName || !bName) continue;
      const m = pctStr.match(/^(\d+(?:\.\d+)?)%$/);
      if (!m) continue;
      const frac = clampFraction(Number(m[1]) / 100);
      if (frac === null) continue;
      const list = byGroup.get(gName) || [];
      list.push({
        rawId: '',
        name: bName,
        window: normalizeWindow(undefined, '', bName),
        remainingFraction: frac,
        resetTime: normalizeResetTime(resetStr),
      });
      byGroup.set(gName, list);
    }
    for (const [gName, buckets] of byGroup.entries()) {
      if (buckets.length > 0) drafts.push({ name: gName, buckets });
    }
  }

  const groups = finalizeUsageGroups(drafts);
  if (groups.length === 0) return null;
  return {
    available: true,
    fetchedAt,
    ...(description ? { description } : {}),
    groups,
  };
}

function sanitizeCachedUsage(raw: unknown): UsageSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.available !== true || typeof obj.fetchedAt !== 'number' || !Number.isFinite(obj.fetchedAt) || obj.fetchedAt <= 0) {
    return null;
  }
  if (!Array.isArray(obj.groups) || obj.groups.length === 0) return null;
  const drafts: RawUsageGroupDraft[] = [];
  for (const rg of obj.groups) {
    if (!rg || typeof rg !== 'object') return null;
    const g = rg as Record<string, unknown>;
    if (typeof g.name !== 'string' || !g.name.trim() || !Array.isArray(g.buckets)) return null;
    const buckets: RawUsageBucketDraft[] = [];
    for (const rb of g.buckets) {
      if (!rb || typeof rb !== 'object') return null;
      const b = rb as Record<string, unknown>;
      const frac = clampFraction(b.remainingFraction);
      if (typeof b.id !== 'string' || !b.id.trim() || typeof b.name !== 'string' || frac === null) return null;
      const win: UsageWindowKind = b.window === '5h' || b.window === 'weekly' || b.window === 'other' ? b.window : 'other';
      buckets.push({
        rawId: b.id.trim(),
        name: b.name,
        window: win,
        remainingFraction: frac,
        resetTime: normalizeResetTime(b.resetTime),
        ...(typeof b.description === 'string' && b.description ? { description: b.description } : {}),
      });
    }
    if (buckets.length === 0) return null;
    drafts.push({
      name: g.name.trim(),
      ...(typeof g.description === 'string' && g.description ? { description: g.description } : {}),
      buckets,
    });
  }
  const groups = finalizeUsageGroups(drafts);
  if (groups.length === 0) return null;
  return {
    available: true,
    fetchedAt: obj.fetchedAt,
    ...(typeof obj.description === 'string' && obj.description ? { description: obj.description } : {}),
    groups,
  };
}

function loadUsageCacheOnce(): void {
  if (loadedDisk) return;
  loadedDisk = true;
  const p = usageCachePath();
  try {
    if (!existsSync(p)) return;
    const parsed = JSON.parse(readFileSync(p, 'utf-8')) as DiskUsageCache;
    if (parsed?.version === 1) {
      const clean = sanitizeCachedUsage(parsed.snapshot);
      if (clean) cachedUsage = clean;
    }
  } catch {
    // ignore corrupted cache
  }
}

function flushUsageCache(p: string, snap: UsageSnapshot): void {
  if (diskWriteInFlight) {
    diskWritePending = { path: p, snapshot: snap };
    return;
  }
  diskWriteInFlight = true;
  diskWritePending = null;
  const tmp = `${p}.${process.pid}.${Date.now()}.${++diskWriteSeq}.tmp`;
  try {
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    const payload = JSON.stringify({ version: 1, snapshot: snap });
    const run = writeFile(tmp, payload, { encoding: 'utf-8', mode: 0o600 })
      .then(() => rename(tmp, p))
      .catch(() => unlink(tmp).catch(() => {}))
      .finally(() => {
        diskWriteInFlight = false;
        if (diskWritePromise === run) diskWritePromise = null;
        const next = diskWritePending;
        diskWritePending = null;
        if (next) flushUsageCache(next.path, next.snapshot);
      });
    diskWritePromise = run;
  } catch {
    diskWriteInFlight = false;
  }
}

function saveUsageCache(snap: UsageSnapshot): void {
  flushUsageCache(usageCachePath(), snap);
}

async function fetchUsageFromCli(): Promise<UsageSnapshot> {
  const bin = resolveAgyBinary();
  if (!bin) {
    lastFailure = { at: Date.now(), reason: 'cli_not_found' };
    if (cachedUsage) {
      return { ...cachedUsage, stale: true, reason: 'cli_not_found' };
    }
    return {
      available: false,
      reason: 'cli_not_found',
      fetchedAt: Date.now(),
      groups: [],
    };
  }

  try {
    const { stdout } = await execFn(bin, ['usage', '--json'], USAGE_EXEC_TIMEOUT_MS);
    const parsed = parseAgyUsageJson(stdout, Date.now());
    if (!parsed) {
      lastFailure = { at: Date.now(), reason: 'parse_error', error: 'Unexpected agy usage output' };
      if (cachedUsage) {
        return { ...cachedUsage, stale: true, reason: 'parse_error', error: lastFailure.error };
      }
      return {
        available: false,
        reason: 'parse_error',
        error: lastFailure.error,
        fetchedAt: Date.now(),
        groups: [],
      };
    }
    cachedUsage = parsed;
    lastFailure = null;
    saveUsageCache(parsed);
    return parsed;
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code || '') : '';
    const reason: 'cli_not_found' | 'exec_error' = code === 'ENOENT' ? 'cli_not_found' : 'exec_error';
    const message = err instanceof Error ? err.message : String(err);
    lastFailure = { at: Date.now(), reason, error: message };
    if (cachedUsage) {
      return { ...cachedUsage, stale: true, reason, error: message };
    }
    return {
      available: false,
      reason,
      error: message,
      fetchedAt: Date.now(),
      groups: [],
    };
  }
}

function triggerUsageRefresh(): Promise<UsageSnapshot> {
  if (inFlight) return inFlight;
  const req = fetchUsageFromCli().finally(() => {
    if (inFlight === req) inFlight = null;
  });
  inFlight = req;
  return req;
}

export async function getUsageSnapshot(force = false): Promise<UsageSnapshot> {
  loadUsageCacheOnce();
  const now = Date.now();

  if (!force) {
    if (cachedUsage && now - cachedUsage.fetchedAt < USAGE_TTL_MS) {
      return cachedUsage;
    }
    if (lastFailure) {
      const backoff = lastFailure.reason === 'cli_not_found' ? USAGE_CLI_MISS_BACKOFF_MS : USAGE_FAIL_BACKOFF_MS;
      if (now - lastFailure.at < backoff) {
        if (cachedUsage) {
          return { ...cachedUsage, stale: true, reason: lastFailure.reason, error: lastFailure.error };
        }
        return {
          available: false,
          reason: lastFailure.reason,
          ...(lastFailure.error ? { error: lastFailure.error } : {}),
          fetchedAt: lastFailure.at,
          groups: [],
        };
      }
    }
    // Stale-while-revalidate: return cached snapshot immediately while refreshing in background
    if (cachedUsage) {
      void triggerUsageRefresh().catch(() => {});
      return { ...cachedUsage, stale: true };
    }
  }

  return triggerUsageRefresh();
}

export function warmUsageCache(): void {
  loadUsageCacheOnce();
  const now = Date.now();
  if (cachedUsage && now - cachedUsage.fetchedAt < USAGE_TTL_MS) return;
  if (lastFailure) {
    const backoff = lastFailure.reason === 'cli_not_found' ? USAGE_CLI_MISS_BACKOFF_MS : USAGE_FAIL_BACKOFF_MS;
    if (now - lastFailure.at < backoff) return;
  }
  void triggerUsageRefresh().catch(() => {});
}

export async function flushUsageDiskCacheForTests(): Promise<void> {
  while (diskWritePromise) {
    await diskWritePromise;
  }
}

export function setUsageExecForTests(fn: UsageExecFn | null): void {
  execFn = fn || defaultExec;
}

export function resetUsageStateForTests(): void {
  cachedUsage = null;
  loadedDisk = false;
  lastFailure = null;
  inFlight = null;
  diskWritePending = null;
  execFn = defaultExec;
}
