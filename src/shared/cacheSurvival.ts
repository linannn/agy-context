import type {
  CacheGuardSettings,
  CacheSurvivalBucketKey,
  CacheSurvivalBucketStat,
  CacheSurvivalModelFamily,
} from './types.ts';

export const CACHE_GUARD_PREFIX = '[Cache Guard]';
export const CACHE_GUARD_MIN_IDLE_MINUTES = 5;
export const CACHE_GUARD_MAX_IDLE_MINUTES = 60;
export const CACHE_GUARD_DEFAULT_IDLE_MINUTES = 30;
export const CACHE_GUARD_COLD_MIN_TOKENS = 150_000;
export const CACHE_GUARD_COLD_HIGH_TOKENS = 250_000;
export const CACHE_GUARD_HOT_RATIOS = [0.5, 0.75] as const;
export const CACHE_GUARD_HOT_WARN_REPEAT_TURNS = 4;
export const CACHE_GUARD_MEDIA_CTX_THRESHOLD = 120_000;

export const DEFAULT_CACHE_GUARD_SETTINGS: CacheGuardSettings = {
  enabled: false,
  coldIdleMinutes: CACHE_GUARD_DEFAULT_IDLE_MINUTES,
  softReminders: true,
};

export function clampColdIdleMinutes(raw: unknown, fallback = CACHE_GUARD_DEFAULT_IDLE_MINUTES): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded < CACHE_GUARD_MIN_IDLE_MINUTES) return CACHE_GUARD_MIN_IDLE_MINUTES;
  if (rounded > CACHE_GUARD_MAX_IDLE_MINUTES) return CACHE_GUARD_MAX_IDLE_MINUTES;
  return rounded;
}

export function sanitizeCacheGuardSettings(
  raw: unknown,
  base: CacheGuardSettings = DEFAULT_CACHE_GUARD_SETTINGS,
): CacheGuardSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...base };
  }
  const obj = raw as Record<string, unknown>;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled,
    coldIdleMinutes:
      obj.coldIdleMinutes !== undefined
        ? clampColdIdleMinutes(obj.coldIdleMinutes, base.coldIdleMinutes)
        : base.coldIdleMinutes,
    softReminders: typeof obj.softReminders === 'boolean' ? obj.softReminders : base.softReminders,
  };
}

export const CACHE_SURVIVAL_MIN_PREV_CTX = 50_000;
export const CACHE_SURVIVAL_ALIVE_RATIO = 0.2;

export const CACHE_MISS_MIN_BASE_TOKENS = 10_000;
export const CACHE_MISS_MIN_LOST_TOKENS = 10_000;
export const CACHE_MISS_MAX_RETENTION = 0.6;
export const CACHE_MISS_TTL_MS_GEMINI = 15 * 60_000;
export const CACHE_MISS_TTL_MS_DEFAULT = 5 * 60_000;
export const RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|ico|avif|tiff?)$/i;

export function cacheTtlMsForFamily(family: CacheSurvivalModelFamily): number {
  return family === 'gemini' ? CACHE_MISS_TTL_MS_GEMINI : CACHE_MISS_TTL_MS_DEFAULT;
}

export function isPromptRewind(prevTokens: number, currTokens: number): boolean {
  return prevTokens > 0 && currTokens > 0 && currTokens < prevTokens - Math.max(5_000, prevTokens * 0.1);
}

/** Matches binary/raster image paths while excluding text-based `.svg`. */
export function isRasterImagePath(filePath: unknown): boolean {
  return typeof filePath === 'string' && RASTER_IMAGE_EXT_RE.test(filePath.trim());
}

export interface CacheSurvivalBucketDef {
  key: CacheSurvivalBucketKey;
  label: string;
  minMin: number;
  maxMin: number | null;
}

export const CACHE_SURVIVAL_BUCKETS: readonly CacheSurvivalBucketDef[] = [
  { key: '0-3m', label: '0–3m', minMin: 0, maxMin: 3 },
  { key: '3-10m', label: '3–10m', minMin: 3, maxMin: 10 },
  { key: '10-20m', label: '10–20m', minMin: 10, maxMin: 20 },
  { key: '20-30m', label: '20–30m', minMin: 20, maxMin: 30 },
  { key: '30-45m', label: '30–45m', minMin: 30, maxMin: 45 },
  { key: '45-60m', label: '45–60m', minMin: 45, maxMin: 60 },
  { key: '>60m', label: '>60m', minMin: 60, maxMin: null },
];

export const CACHE_SURVIVAL_BUCKET_KEY_SET = new Set<string>(CACHE_SURVIVAL_BUCKETS.map((b) => b.key));

export const CACHE_SURVIVAL_FAMILIES: readonly CacheSurvivalModelFamily[] = ['gemini', 'claude', 'gpt', 'other'];

export const CACHE_SURVIVAL_FAMILY_LABEL: Record<CacheSurvivalModelFamily, string> = {
  gemini: 'Gemini',
  claude: 'Claude',
  gpt: 'GPT',
  other: '其他',
};

export function inferCacheSurvivalFamily(model: string): CacheSurvivalModelFamily {
  const m = String(model || '').toLowerCase();
  if (m.includes('gemini')) return 'gemini';
  if (m.includes('claude')) return 'claude';
  if (m.includes('gpt') || /(?:^|[-_/])o[134](?:$|[-_.])/.test(m)) return 'gpt';
  return 'other';
}

export function cacheSurvivalBucketForGapMs(gapMs: number): CacheSurvivalBucketKey | null {
  if (!Number.isFinite(gapMs) || gapMs < 0) return null;
  const mins = gapMs / 60_000;
  for (const b of CACHE_SURVIVAL_BUCKETS) {
    if (b.maxMin === null || mins < b.maxMin) return b.key;
  }
  return '>60m';
}

export function buildSurvivalBucketStats(
  countsByKey: Record<string, [number, number, number]> | undefined,
): CacheSurvivalBucketStat[] {
  return CACHE_SURVIVAL_BUCKETS.map((def) => {
    const tuple = countsByKey && Object.prototype.hasOwnProperty.call(countsByKey, def.key) ? countsByKey[def.key] : undefined;
    const total = tuple ? tuple[0] : 0;
    const alive = tuple ? tuple[1] : 0;
    const zero = tuple ? tuple[2] : 0;
    return {
      key: def.key,
      label: def.label,
      minMin: def.minMin,
      maxMin: def.maxMin,
      total,
      alive,
      zero,
      aliveRate: total > 0 ? alive / total : 0,
    };
  });
}
