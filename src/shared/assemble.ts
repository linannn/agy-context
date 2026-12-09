import type { CategoryBreakdownMap, ContextCategory, RequestRecord, StepDeltaCategory, StepDeltaResponse, SurfaceNode } from './types.ts';
import { emptyBreakdown } from './categories.ts';

export interface InspectorExactFilter {
  kind: 'tool' | 'skill' | 'inject';
  name: string;
  excludePending?: boolean;
}

/**
 * Single source of truth for a SurfaceNode's display/ranking tokens:
 * pending steps (not yet sent to an LLM request) use their text estimate;
 * already-sent steps use their conserved attribution (including legitimate 0).
 */
export function nodeEffectiveTokens(n: Pick<SurfaceNode, 'pending' | 'tokens' | 'estTokens'>): number {
  return n.pending ? n.estTokens : n.tokens;
}

export function hotspotToolGroupOf(n: Pick<SurfaceNode, 'skill' | 'tool' | 'label'>): InspectorExactFilter {
  if (n.skill) return { kind: 'skill', name: n.skill };
  return { kind: 'tool', name: n.tool || n.label || 'Tool' };
}

export function matchesInspectorExactFilter(
  n: Pick<SurfaceNode, 'type' | 'cat' | 'form' | 'skill' | 'tool' | 'label' | 'pending'>,
  filter: InspectorExactFilter,
): boolean {
  if (filter.excludePending && n.pending) return false;
  if (filter.kind === 'skill') {
    return n.skill === filter.name;
  }
  if (filter.kind === 'inject') {
    return n.cat === 'inject' && (n.form || n.label) === filter.name;
  }
  if (n.skill) return false;
  if (n.type !== 'GENERIC' && n.cat !== 'tool') return false;
  return (n.tool || n.label || 'Tool') === filter.name;
}

export interface AssembledView {
  live: boolean;
  seq: number | null;
  systemTokens: number;
  nodes: SurfaceNode[];
  breakdown: CategoryBreakdownMap;
  total: number;
}

/**
 * Reconstruct the exact context window state at a given request `seq` (or live when `seq === null`).
 * Nodes with `gone !== undefined && gone <= seq` were compacted away before `seq`.
 */
export function assembleAt(
  nodes: readonly SurfaceNode[],
  requests: readonly RequestRecord[],
  current: CategoryBreakdownMap,
  seq: number | null,
): AssembledView {
  if (seq === null) {
    const activeNodes = nodes.filter((n) => n.inActiveWindow && !n.pending && !n.excludeFromPrompt);
    const total = Object.values(current).reduce((acc, v) => acc + v, 0);
    return {
      live: true,
      seq: null,
      systemTokens: current.system,
      nodes: activeNodes,
      breakdown: { ...current },
      total,
    };
  }

  const req = requests.find((r) => r.seq === seq) || null;
  const visible = nodes.filter((n) => {
    if (n.excludeFromPrompt) return false;
    if (req ? n.seq >= seq : n.seq > seq) return false;
    if (!req && n.pending) return false;
    if (n.gone !== undefined && n.gone <= seq) return false;
    return true;
  });

  if (req) {
    const breakdown: CategoryBreakdownMap = {
      system: req.system,
      checkpoint: req.checkpoint,
      user: req.user,
      inject: req.inject,
      skill: req.skill,
      assistant: req.assistant,
      tool: req.tool,
    };
    return {
      live: false,
      seq,
      systemTokens: req.system,
      nodes: visible,
      breakdown,
      total: req.total,
    };
  }

  const breakdown = emptyBreakdown();
  let prevCpSeq = -1;
  let nextCpSeq = Infinity;
  for (const n of nodes) {
    if (n.cat !== 'checkpoint') continue;
    if (n.seq <= seq && n.seq > prevCpSeq) prevCpSeq = n.seq;
    if (n.seq > seq && n.seq < nextCpSeq) nextCpSeq = n.seq;
  }
  if (nextCpSeq === Infinity) {
    breakdown.system = current.system;
  } else {
    let epochReq: RequestRecord | null = null;
    for (const r of requests) {
      if (r.seq > prevCpSeq && r.seq < nextCpSeq) {
        if (r.seq <= seq) epochReq = r;
        else if (!epochReq) epochReq = r;
      }
    }
    breakdown.system = epochReq ? epochReq.system : 0;
  }
  for (const n of visible) {
    if (!n.pending) breakdown[n.cat] += n.tokens;
  }
  const total = Object.values(breakdown).reduce((acc, v) => acc + v, 0);
  return {
    live: false,
    seq,
    systemTokens: breakdown.system,
    nodes: visible,
    breakdown,
    total,
  };
}

export function computeStepDelta(
  nodes: readonly SurfaceNode[],
  requests: readonly RequestRecord[],
  current: CategoryBreakdownMap,
  seq: number | null,
  baseSeq: number | null,
): StepDeltaResponse {
  const after = assembleAt(nodes, requests, current, seq);
  const before = baseSeq === null ? null : assembleAt(nodes, requests, current, baseSeq);

  const byCat = {} as Record<ContextCategory, StepDeltaCategory>;
  const cats: ContextCategory[] = ['system', 'checkpoint', 'user', 'inject', 'skill', 'assistant', 'tool'];
  for (const c of cats) {
    byCat[c] = { addedCount: 0, removedCount: 0, addedTokens: 0, removedTokens: 0, netTokens: 0 };
  }

  const beforeMap = new Map<number, SurfaceNode>();
  if (before) {
    for (const n of before.nodes) beforeMap.set(n.seq, n);
  }
  const afterMap = new Map<number, SurfaceNode>();
  for (const n of after.nodes) afterMap.set(n.seq, n);

  const addedSeqs: number[] = [];
  const removedSeqs: number[] = [];

  for (const n of after.nodes) {
    const prev = beforeMap.get(n.seq);
    if (!prev) {
      addedSeqs.push(n.seq);
      const tok = n.pending ? n.estTokens : n.tokens;
      byCat[n.cat].addedCount += 1;
      byCat[n.cat].addedTokens += tok;
    }
  }
  if (before) {
    for (const n of before.nodes) {
      if (!afterMap.has(n.seq)) {
        removedSeqs.push(n.seq);
        const tok = n.pending ? n.estTokens : n.tokens;
        byCat[n.cat].removedCount += 1;
        byCat[n.cat].removedTokens += tok;
      }
    }
  }

  const sysDiff = after.breakdown.system - (before ? before.breakdown.system : 0);
  if (sysDiff > 0) {
    byCat.system.addedTokens = sysDiff;
    if (!before && after.breakdown.system > 0) byCat.system.addedCount = 1;
  } else if (sysDiff < 0) {
    byCat.system.removedTokens = -sysDiff;
  }

  for (const c of cats) {
    byCat[c].netTokens = after.breakdown[c] - (before ? before.breakdown[c] : 0);
  }

  return {
    seq: seq ?? (requests.length ? requests[requests.length - 1].seq : -1),
    baseSeq,
    byCat,
    addedSeqs,
    removedSeqs,
    netTokens: after.total - (before ? before.total : 0),
  };
}
