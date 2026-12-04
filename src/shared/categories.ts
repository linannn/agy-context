import type { BilledCategory, CategoryBreakdownMap, ContextCategory, ContextReserve } from './types.ts';

export const CONTEXT_SPIKE_THRESHOLD = 25_000;
export const CONTEXT_WARN_THRESHOLD = 10_000;

export interface PartsPart {
  key: string;
  color: string;
  value: number;
  raw?: number;
  label?: string;
  group?: string;
}

export const CATS: readonly { key: ContextCategory; color: string }[] = [
  { key: 'system', color: 'var(--color-indigo-500)' },
  { key: 'checkpoint', color: 'var(--color-purple-500)' },
  { key: 'user', color: 'var(--color-green-500)' },
  { key: 'inject', color: 'var(--color-slate-500)' },
  { key: 'skill', color: 'var(--color-orange-500)' },
  { key: 'assistant', color: 'var(--color-blue-500)' },
  { key: 'tool', color: 'var(--color-teal-500)' },
];

export const CAT_COLOR: Record<ContextCategory, string> = {
  system: 'var(--color-indigo-500)',
  checkpoint: 'var(--color-purple-500)',
  user: 'var(--color-green-500)',
  inject: 'var(--color-slate-500)',
  skill: 'var(--color-orange-500)',
  assistant: 'var(--color-blue-500)',
  tool: 'var(--color-teal-500)',
};

export const MESSAGE_CATS: readonly ContextCategory[] = [
  'checkpoint',
  'user',
  'inject',
  'skill',
  'assistant',
  'tool',
];

export const RING_ORDER: readonly BilledCategory[] = [
  'system',
  'checkpoint',
  'user',
  'inject',
  'skill',
  'toolCalls',
  'thinking',
  'answers',
];

export const RING_COLOR: Record<BilledCategory, string> = {
  system: 'var(--color-indigo-500)',
  checkpoint: 'var(--color-purple-500)',
  user: 'var(--color-green-500)',
  inject: 'var(--color-slate-500)',
  skill: 'var(--color-orange-500)',
  toolCalls: 'var(--color-teal-500)',
  thinking: 'var(--color-blue-500)',
  answers: 'var(--color-pink-500)',
};

export const TIMING_COLOR = {
  llm: 'var(--color-blue-500)',
  tools: 'var(--color-teal-500)',
  other: 'var(--color-slate-400)',
} as const;

export const COMPACT_THRESHOLD_RATIO = 0.8;
export const COMPACT_HEADROOM_TOKENS = 65_536;

export function emptyBreakdown(): CategoryBreakdownMap {
  return {
    system: 0,
    checkpoint: 0,
    user: 0,
    inject: 0,
    skill: 0,
    assistant: 0,
    tool: 0,
  };
}

export function partsOf(breakdown: CategoryBreakdownMap): PartsPart[] {
  return CATS.map((c) => ({
    key: c.key,
    color: c.color,
    value: Math.max(0, breakdown[c.key] || 0),
  }));
}

export function reserveGeometry(
  window: number | undefined,
  maxOutputTokens: number | undefined,
): ContextReserve | undefined {
  if (window === undefined || !Number.isFinite(window) || window <= 0) return undefined;
  const output = Math.min(
    maxOutputTokens !== undefined && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
      ? maxOutputTokens
      : 0,
    window,
  );
  const headroom = Math.min(COMPACT_HEADROOM_TOKENS, Math.floor(window * 0.12));
  const pressureBudget = window - output - headroom;
  if (pressureBudget <= 0) return undefined;
  const threshold = Math.min(Math.floor(window * COMPACT_THRESHOLD_RATIO), pressureBudget);
  return { threshold, headroom, output };
}

/**
 * Default pre-compaction context budget when no real checkpoint has been observed for a model yet.
 * Antigravity auto-compacts 1M-class models around ~500k tokens (empirical ~515k).
 */
export function defaultCompactionThreshold(
  window: number | undefined,
  maxOutputTokens?: number,
): number {
  if (window === undefined || !Number.isFinite(window) || window <= 0) return 500_000;
  if (window >= 800_000) return 500_000;
  return reserveGeometry(window, maxOutputTokens)?.threshold ?? Math.floor(window * COMPACT_THRESHOLD_RATIO);
}

function safeNonNeg(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

export function distributeInteger(total: number, weights: readonly number[]): number[] {
  const n = weights.length;
  const intTotal = Number.isFinite(total) && total > 0 ? Math.round(total) : 0;
  if (n === 0 || intTotal <= 0) return new Array<number>(n).fill(0);
  const safeWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  let sumW = safeWeights.reduce((acc, w) => acc + w, 0);
  let effective: number[];
  if (!Number.isFinite(sumW)) {
    const maxW = safeWeights.reduce((m, w) => (w > m ? w : m), 0);
    effective = maxW > 0 ? safeWeights.map((w) => w / maxW) : new Array<number>(n).fill(1);
    sumW = effective.reduce((acc, w) => acc + w, 0);
  } else if (sumW > 0) {
    effective = safeWeights;
  } else {
    effective = new Array<number>(n).fill(1);
    sumW = n;
  }

  const floors = new Array<number>(n);
  const remainders: Array<{ idx: number; frac: number }> = new Array(n);
  let floorSum = 0;
  for (let i = 0; i < n; i++) {
    const exact = intTotal * (effective[i] / sumW);
    const fl = Math.floor(exact);
    floors[i] = fl;
    floorSum += fl;
    remainders[i] = { idx: i, frac: exact - fl };
  }
  const rem = intTotal - floorSum;
  remainders.sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let k = 0; k < rem && k < n; k++) {
    floors[remainders[k].idx] += 1;
  }
  return floors;
}

export function anchoredParts(parts: PartsPart[], target: number): PartsPart[] {
  const safeTarget = Number.isFinite(target) && target > 0 ? Math.round(target) : 0;
  if (safeTarget <= 0) return parts.map((p) => ({ ...p, value: 0 }));
  const weights = parts.map((p) => safeNonNeg(p.value));
  const total = weights.reduce((acc, w) => acc + w, 0);
  if (total <= 0) return parts.map((p) => ({ ...p, value: 0 }));
  const alloc = distributeInteger(safeTarget, weights);
  return parts.map((p, idx) => ({ ...p, raw: p.value, value: alloc[idx] }));
}

export function billedParts(input: {
  current: CategoryBreakdownMap;
  promptBreakdown?: CategoryBreakdownMap;
  billedInputTokens: number;
  outputTokens: number;
  liveReasoning: number;
  liveAnswers: number;
  liveCalls: number;
  genReasoning: number;
  genAnswers: number;
  genCalls: number;
}): Array<{ key: BilledCategory; color: string; value: number }> {
  const {
    current,
    promptBreakdown,
    billedInputTokens,
    outputTokens,
    liveReasoning,
    liveAnswers,
    liveCalls,
    genReasoning,
    genAnswers,
    genCalls,
  } = input;

  const safeBilledIn = Math.round(safeNonNeg(billedInputTokens));
  const safeOut = Math.round(safeNonNeg(outputTokens));
  const srcParts = partsOf(promptBreakdown ?? current);
  const srcTotal = srcParts.reduce((acc, p) => acc + safeNonNeg(p.value), 0);
  const promptParts =
    srcTotal > 0
      ? anchoredParts(srcParts, safeBilledIn)
      : srcParts.map((p) => ({ ...p, value: p.key === 'system' ? safeBilledIn : 0 }));

  const lr = safeNonNeg(liveReasoning);
  const la = safeNonNeg(liveAnswers);
  const lc = safeNonNeg(liveCalls);
  const liveContent = lr + la + lc;

  let promptThinking = 0;
  let promptAnswers = 0;
  let promptCalls = 0;
  let promptToolResults = 0;

  const baseMap: Record<string, number> = {};
  for (const p of promptParts) {
    if (p.key === 'assistant') {
      if (liveContent > 0) {
        [promptThinking, promptAnswers, promptCalls] = distributeInteger(p.value, [lr, la, lc]);
      } else {
        promptAnswers = p.value;
      }
      continue;
    }
    if (p.key === 'tool') {
      promptToolResults = p.value;
      continue;
    }
    baseMap[p.key] = p.value;
  }

  const gr = safeNonNeg(genReasoning);
  const ga = safeNonNeg(genAnswers);
  const gc = safeNonNeg(genCalls);
  const outThinking = Math.min(Math.round(gr), safeOut);
  const nonThinking = Math.max(0, safeOut - outThinking);
  const genNonThinking = ga + gc;
  let outAnswers = 0;
  let outCalls = 0;
  if (genNonThinking > 0) {
    [outAnswers, outCalls] = distributeInteger(nonThinking, [ga, gc]);
  } else {
    outAnswers = nonThinking;
  }

  const values: Record<BilledCategory, number> = {
    system: baseMap.system || 0,
    checkpoint: baseMap.checkpoint || 0,
    user: baseMap.user || 0,
    inject: baseMap.inject || 0,
    skill: baseMap.skill || 0,
    toolCalls: promptToolResults + promptCalls + outCalls,
    thinking: promptThinking + outThinking,
    answers: promptAnswers + outAnswers,
  };

  return RING_ORDER.map((key) => ({
    key,
    color: RING_COLOR[key],
    value: values[key],
  }));
}

const NAME_PALETTE = [
  'var(--color-blue-500)',
  'var(--color-green-500)',
  'var(--color-purple-500)',
  'var(--color-orange-500)',
  'var(--color-teal-500)',
  'var(--color-pink-500)',
  'var(--color-indigo-500)',
  'var(--color-amber-500)',
] as const;

export function nameColor(name: string): string {
  let h = 5381;
  for (let i = 0; i < name.length; i++) {
    h = ((h << 5) + h + name.charCodeAt(i)) >>> 0;
  }
  return NAME_PALETTE[h % NAME_PALETTE.length];
}

export function pressureColorOf(pct: number): string {
  if (pct >= 90) return 'var(--color-red-500)';
  if (pct >= 70) return 'var(--color-amber-500)';
  return 'var(--color-green-500)';
}

export function memberHueOf(index: number, isRoot: boolean): string {
  if (isRoot) return 'var(--lc-brand)';
  const deg = Math.round((index * 137.508) % 360);
  return `hsl(${deg} 58% 52%)`;
}
