import type { CacheGuardSettings } from '../shared/types.ts';
import {
  CACHE_GUARD_COLD_HIGH_TOKENS,
  CACHE_GUARD_COLD_MIN_TOKENS,
  CACHE_GUARD_HOT_RATIOS,
  CACHE_GUARD_HOT_WARN_REPEAT_TURNS,
  CACHE_GUARD_MEDIA_CTX_THRESHOLD,
  CACHE_GUARD_PREFIX,
  DEFAULT_CACHE_GUARD_SETTINGS,
  sanitizeCacheGuardSettings,
} from '../shared/cacheSurvival.ts';
import {
  cacheGuardConfigPath,
  readCacheGuardSettingsSync,
  resolveSharedPluginDataDir,
} from '../server/cacheGuardConfig.ts';

export { CACHE_GUARD_PREFIX, cacheGuardConfigPath, resolveSharedPluginDataDir };

export interface CacheGuardConfig {
  enabled: boolean;
  /** Idle duration after last PLANNER_RESPONSE before treating KV cache as cold (ms). */
  coldIdleMs: number;
  /** Configured idle threshold in minutes (5..60). */
  coldIdleMinutes: number;
  /** Enable non-blocking soft reminders (warm high-context + image uploads). */
  softReminders: boolean;
  /** Minimum context tokens for cold-cache hard block. */
  coldMinTokens: number;
  /** Context tokens above which cold-cache strongly recommends handoff new session over resend. */
  coldHighTokens: number;
  /** Time window for one-shot pass-through after a cold-cache hard block (ms). */
  passWindowMs: number;
  /** Compaction-budget ratios for post-reply reminders (ascending: lowest starts periodic warn, highest triggers every turn). */
  hotRatios: readonly number[];
  /** Number of explicit user turns between repeated soft reminders while staying in the warn band ([50%, 75%)). */
  hotWarnRepeatTurns: number;
  /** Context threshold for reminding once per epoch when prior turns included images. */
  mediaCtxThreshold: number;
  /** Timeout for local claude-mem HTTP API calls (ms). */
  claudeMemTimeoutMs: number;
  /** TTL for lazily pruning stale session state & handoff files (ms). */
  stateTtlMs: number;
  /** Minimum interval between lazy GC passes (ms). */
  gcIntervalMs: number;
}

export function buildCacheGuardConfig(
  settings: CacheGuardSettings = DEFAULT_CACHE_GUARD_SETTINGS,
  overrides?: Partial<CacheGuardConfig>,
): CacheGuardConfig {
  const clean = sanitizeCacheGuardSettings(settings, DEFAULT_CACHE_GUARD_SETTINGS);
  const base: CacheGuardConfig = {
    enabled: clean.enabled,
    coldIdleMinutes: clean.coldIdleMinutes,
    coldIdleMs: clean.coldIdleMinutes * 60_000,
    softReminders: clean.softReminders,
    coldMinTokens: CACHE_GUARD_COLD_MIN_TOKENS,
    coldHighTokens: CACHE_GUARD_COLD_HIGH_TOKENS,
    passWindowMs: 10 * 60_000,
    hotRatios: [...CACHE_GUARD_HOT_RATIOS],
    hotWarnRepeatTurns: CACHE_GUARD_HOT_WARN_REPEAT_TURNS,
    mediaCtxThreshold: CACHE_GUARD_MEDIA_CTX_THRESHOLD,
    claudeMemTimeoutMs: 1_000,
    stateTtlMs: 14 * 24 * 60 * 60_000,
    gcIntervalMs: 24 * 60 * 60_000,
  };
  if (!overrides) return base;
  const merged = { ...base, ...overrides };
  if (overrides.coldIdleMinutes !== undefined && overrides.coldIdleMs === undefined) {
    merged.coldIdleMs = overrides.coldIdleMinutes * 60_000;
  } else if (overrides.coldIdleMs !== undefined && overrides.coldIdleMinutes === undefined) {
    merged.coldIdleMinutes = Math.max(1, Math.round(overrides.coldIdleMs / 60_000));
  }
  return merged;
}

export function loadCacheGuardConfig(
  env: NodeJS.ProcessEnv = process.env,
  configFilePath?: string,
  overrides?: Partial<CacheGuardConfig>,
): CacheGuardConfig {
  const p = configFilePath || cacheGuardConfigPath(env);
  const settings = readCacheGuardSettingsSync(p);
  return buildCacheGuardConfig(settings, overrides);
}

/**
 * Match genuine slash commands such as `/compact`, `/compact keep X`, `/plan`, `/clear`,
 * without misclassifying Unix paths like `/tmp/spec.md read this` (second `/`)
 * or single-segment top-level system paths like `/tmp check logs`.
 */
const SLASH_COMMAND_RE = /^\/([a-zA-Z][\w-]*)(?:\s|$)/;
const TOP_LEVEL_PATH_SEGMENTS = new Set([
  'tmp',
  'var',
  'etc',
  'usr',
  'opt',
  'bin',
  'sbin',
  'dev',
  'proc',
  'sys',
  'home',
  'mnt',
  'media',
  'srv',
  'private',
  'users',
  'volumes',
  'library',
  'applications',
  'system',
]);

export function isSlashCommand(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return false;
  const match = SLASH_COMMAND_RE.exec(trimmed);
  if (!match) return false;
  return !TOP_LEVEL_PATH_SEGMENTS.has(match[1].toLowerCase());
}

/**
 * Non-interactive `agy -p` / CLI runs store transcripts under `antigravity-cli/`.
 * Injecting `errorMessage` (even without `terminate`) marks `-p` turns as errored with non-zero exit code,
 * so soft reminders are skipped on CLI transcript paths.
 */
export function isCliTranscriptPath(transcriptPath: string): boolean {
  if (!transcriptPath) return false;
  return /(?:^|[\\/])antigravity-cli(?:[\\/]|$)/.test(transcriptPath);
}

export function formatTokensCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(Math.round(tokens));
}

export function formatIdleDuration(idleMs: number): string {
  const totalMin = Math.max(0, Math.round(idleMs / 60_000));
  if (totalMin < 60) return `${totalMin} 分钟`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
}
