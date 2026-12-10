export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
export const MAX_DISPLAY_BYTES = 512 * 1024;

export function isUnsafeObjectKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

const COMPACTION_WINDOW_SUFFIX_RE = /-(1m|2m|128k|200k|256k|512k)$/;
const COMPACTION_EFFORT_SUFFIX_RE = /-(?:xhigh|high|medium|low|minimal)$/;
const EFFORT_OR_THINKING_SUFFIX_RE = /-(?:xhigh|high|medium|low|minimal|thinking)$/;

function stripEffortAndWindowKey(model: string): string {
  const raw = String(model || '').trim().toLowerCase();
  if (!raw) return '';
  let base = raw;
  let windowSuffix = '';
  while (EFFORT_OR_THINKING_SUFFIX_RE.test(base)) {
    const stripped = base.replace(EFFORT_OR_THINKING_SUFFIX_RE, '');
    if (!stripped || stripped === base) break;
    base = stripped;
  }
  const winMatch = COMPACTION_WINDOW_SUFFIX_RE.exec(base);
  if (winMatch && base.length > winMatch[0].length) {
    windowSuffix = winMatch[0];
    base = base.slice(0, -windowSuffix.length);
  }
  while (EFFORT_OR_THINKING_SUFFIX_RE.test(base)) {
    const stripped = base.replace(EFFORT_OR_THINKING_SUFFIX_RE, '');
    if (!stripped || stripped === base) break;
    base = stripped;
  }
  return `${base}${windowSuffix}`;
}

/**
 * Returns true when two distinct model IDs represent the same underlying model and context window,
 * differing only by reasoning-effort or `-thinking` tier suffixes (e.g. `opus-4-6-thinking-high` vs `opus-4-6-thinking-low`).
 */
export function isSameModelEffortSwitch(prevModel: string, currModel: string): boolean {
  const a = String(prevModel || '').trim().toLowerCase();
  const b = String(currModel || '').trim().toLowerCase();
  if (!a || !b || a === b) return false;
  const ka = stripEffortAndWindowKey(a);
  const kb = stripEffortAndWindowKey(b);
  return Boolean(ka) && ka === kb;
}

/**
 * Normalize a model identifier for compaction-threshold bucketing:
 * strips trailing reasoning-effort suffixes (`-xhigh`, `-high`, `-medium`, `-low`, `-minimal`)
 * while preserving context-window capability tags (e.g. `-1m`, `-200k`) so effort tiers share samples
 * without mixing distinct window sizes.
 */
export function normalizeCompactionModelKey(model: string): string {
  const raw = String(model || '').trim().toLowerCase();
  if (!raw) return '';
  let base = raw;
  let windowSuffix = '';
  if (COMPACTION_EFFORT_SUFFIX_RE.test(base)) {
    const stripped = base.replace(COMPACTION_EFFORT_SUFFIX_RE, '');
    if (stripped) base = stripped;
  }
  const winMatch = COMPACTION_WINDOW_SUFFIX_RE.exec(base);
  if (winMatch && base.length > winMatch[0].length) {
    windowSuffix = winMatch[0];
    base = base.slice(0, -windowSuffix.length);
  }
  if (COMPACTION_EFFORT_SUFFIX_RE.test(base)) {
    const stripped = base.replace(COMPACTION_EFFORT_SUFFIX_RE, '');
    if (stripped) base = stripped;
  }
  return `${base}${windowSuffix}`;
}

export function estimateTextTokens(text: unknown): number {
  if (!text || typeof text !== 'string') return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 4 + nonAscii * 1.1);
}

const EXPLICIT_WINDOW_TOKENS: Record<string, number> = {
  '1m': 1_000_000,
  '2m': 2_000_000,
  '512k': 512_000,
  '256k': 256_000,
  '200k': 200_000,
  '128k': 128_000,
};

export function inferContextWindow(model: string): {
  contextWindow: number;
  maxOutputTokens: number;
  windowSource: 'mapped' | 'default';
} {
  const m = String(model || '').trim().toLowerCase();
  if (!m) return { contextWindow: 1_000_000, maxOutputTokens: 65_536, windowSource: 'default' };

  const normalized = normalizeCompactionModelKey(m);
  const explicitWinMatch = COMPACTION_WINDOW_SUFFIX_RE.exec(normalized);
  const explicitWindow = explicitWinMatch ? EXPLICIT_WINDOW_TOKENS[explicitWinMatch[1]] : undefined;
  const maxOutputTokens =
    m.includes('claude') || m.includes('gpt-4') || m.includes('gpt-5') || /(?:^|[-_/])o[134](?:$|[-_.])/.test(m)
      ? 32_768
      : 65_536;

  if (explicitWindow !== undefined) {
    return { contextWindow: explicitWindow, maxOutputTokens, windowSource: 'mapped' };
  }
  if (m.includes('claude')) return { contextWindow: 200_000, maxOutputTokens: 32_768, windowSource: 'mapped' };
  if (m.includes('gpt-4.1') || m.includes('gpt-5')) {
    return { contextWindow: 1_000_000, maxOutputTokens: 32_768, windowSource: 'mapped' };
  }
  if (m.includes('gemini')) return { contextWindow: 1_000_000, maxOutputTokens: 65_536, windowSource: 'mapped' };
  if (m.includes('gpt-4') || /(?:^|[-_/])o[134](?:$|[-_.])/.test(m)) {
    return { contextWindow: 200_000, maxOutputTokens: 32_768, windowSource: 'mapped' };
  }
  return { contextWindow: 1_000_000, maxOutputTokens: 65_536, windowSource: 'default' };
}

export function shortModelName(model: string): string {
  const raw = String(model || '').trim();
  if (!raw) return 'Unknown';
  const low = raw.toLowerCase();
  if (low === 'gemini-flash-worker-agy') return 'Flash Worker';
  const orchMatch = low.match(/^gemini-pro-orchestrator(?:-([a-z0-9]+))?$/);
  if (orchMatch) {
    return orchMatch[1]
      ? `Pro ${orchMatch[1].charAt(0).toUpperCase() + orchMatch[1].slice(1)}`
      : 'Pro Orchestrator';
  }
  const gemMatch = low.match(
    /^gemini-(?:\d+(?:\.\d+)?-)?([a-z]+)(?:-(xhigh|high|medium|low|minimal|lite))?(?:-1m)?$/,
  );
  if (gemMatch) {
    const family = gemMatch[1].charAt(0).toUpperCase() + gemMatch[1].slice(1);
    return gemMatch[2] ? `${family} (${gemMatch[2]})` : family;
  }
  const claudeMatch = low.match(
    /^claude-(opus|sonnet|haiku)(?:-(\d+)(?:[.-](\d+))?)?(-thinking)?(?:-(xhigh|high|medium|low|minimal))?(?:-1m)?$/,
  );
  if (claudeMatch) {
    const fam = claudeMatch[1].charAt(0).toUpperCase() + claudeMatch[1].slice(1);
    const ver = claudeMatch[2] ? ` ${claudeMatch[2]}${claudeMatch[3] ? `.${claudeMatch[3]}` : ''}` : '';
    const effort = claudeMatch[5] ? ` (${claudeMatch[5]})` : claudeMatch[4] ? ' (thinking)' : '';
    return `Claude ${fam}${ver}${effort}`;
  }
  const gptMatch = low.match(
    /^gpt-(\d+(?:\.\d+)?)(?:-(codex|mini|nano|pro))?(?:-(xhigh|high|medium|low|minimal))?$/,
  );
  if (gptMatch) {
    const sub = gptMatch[2] ? ` ${gptMatch[2].charAt(0).toUpperCase() + gptMatch[2].slice(1)}` : '';
    const effort = gptMatch[3] ? ` (${gptMatch[3]})` : '';
    return `GPT-${gptMatch[1]}${sub}${effort}`;
  }
  const genericEffort = raw.match(/^(.+?)-(xhigh|high|medium|low|minimal)$/i);
  if (genericEffort) {
    return `${genericEffort[1]} (${genericEffort[2].toLowerCase()})`;
  }
  return raw;
}
