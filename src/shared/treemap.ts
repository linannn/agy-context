import type { AssembledView } from './assemble.ts';
import type { ContextCategory } from './types.ts';
import { distributeInteger, MESSAGE_CATS } from './categories.ts';

const MAX_BLOCKS = 8;
const TOP_BLOCKS = MAX_BLOCKS - 1;
const MIN_BLOCK_SHARE = 0.035;

export interface MapBlock {
  key: string;
  label: string;
  tokens: number;
  count: number;
  elem?: string;
  query?: string;
}

export interface MapCat {
  cat: ContextCategory;
  tokens: number;
  blocks: MapBlock[];
}

export interface MapBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Laid<T> {
  item: T;
  rect: MapBox;
}

function pushCat(cats: MapCat[], cat: ContextCategory, blocks: MapBlock[], othersLabel: (n: number) => string): void {
  if (blocks.length === 0) return;
  blocks.sort((a, b) => b.tokens - a.tokens);
  const catTotal = blocks.reduce((acc, b) => acc + b.tokens, 0);
  if (catTotal <= 0) return;

  // Fold tiny slivers (< 3.5% of category) or overflow beyond MAX_BLOCKS into a single "others" block
  let cutIdx = Math.min(blocks.length, TOP_BLOCKS);
  for (let i = 1; i < cutIdx; i++) {
    if (blocks[i].tokens / catTotal < MIN_BLOCK_SHARE) {
      cutIdx = i;
      break;
    }
  }

  let folded = blocks;
  if (blocks.length - cutIdx >= 2) {
    const rest = blocks.slice(cutIdx);
    const tokens = rest.reduce((acc, b) => acc + b.tokens, 0);
    folded = [
      ...blocks.slice(0, cutIdx),
      { key: `~${cat}`, label: othersLabel(rest.length), tokens, count: rest.length },
    ];
  }
  const tokens = folded.reduce((acc, b) => acc + b.tokens, 0);
  if (tokens > 0) cats.push({ cat, tokens, blocks: folded });
}

export function mapOf(
  view: AssembledView,
  catLabel: (cat: ContextCategory) => string,
  othersLabel: (n: number) => string,
): MapCat[] {
  const cats: MapCat[] = [];
  if (view.systemTokens > 0) {
    cats.push({
      cat: 'system',
      tokens: view.systemTokens,
      blocks: [{ key: 'sys', label: catLabel('system'), tokens: view.systemTokens, count: 1, elem: 'sys' }],
    });
  }

  for (const cat of MESSAGE_CATS) {
    const targetCat = Math.max(0, Math.round(view.breakdown[cat] || 0));
    if (targetCat <= 0) continue;

    const catNodes = view.nodes.filter((n) => !n.pending && n.cat === cat);
    const hasPositiveTokens = catNodes.some((n) => n.tokens > 0);
    let blocks: MapBlock[] = [];
    const groups = new Map<string, MapBlock & { seq: number }>();

    for (const n of catNodes) {
      const tok = hasPositiveTokens ? n.tokens : Math.max(1, n.estTokens);
      if (tok <= 0) continue;
      if (cat === 'user' || cat === 'assistant' || cat === 'checkpoint') {
        const label =
          cat === 'assistant' && n.calls && n.calls.length > 0
            ? n.calls.slice(0, 3).join(' › ')
            : `#${n.seq}`;
        blocks.push({ key: `n${n.seq}`, label, tokens: tok, count: 1, elem: `n${n.seq}` });
        continue;
      }

      const toolName = n.tool || n.label || 'Tool';
      const gkey =
        cat === 'skill'
          ? `skill:${n.skill || 'skill'}`
          : cat === 'tool'
            ? `tool:${toolName}`
            : `inject:${n.form || n.type}`;
      const label =
        cat === 'skill'
          ? n.skill || 'Skill'
          : cat === 'tool'
            ? toolName
            : n.form || n.label;

      const acc = groups.get(gkey);
      if (acc) {
        acc.tokens += tok;
        acc.count += 1;
      } else {
        groups.set(gkey, { key: gkey, label, tokens: tok, count: 1, seq: n.seq });
      }
    }

    for (const g of groups.values()) {
      blocks.push(
        g.count === 1
          ? { key: g.key, label: g.label, tokens: g.tokens, count: 1, elem: `n${g.seq}` }
          : { key: g.key, label: g.label, tokens: g.tokens, count: g.count, query: g.label },
      );
    }

    if (blocks.length === 0) {
      blocks = [{ key: `cat:${cat}`, label: catLabel(cat), tokens: targetCat, count: 1 }];
    } else {
      const rawSum = blocks.reduce((acc, b) => acc + b.tokens, 0);
      if (rawSum !== targetCat) {
        const scaled = distributeInteger(
          targetCat,
          blocks.map((b) => Math.max(1, b.tokens)),
        );
        blocks = blocks
          .map((b, i) => ({ ...b, tokens: scaled[i] }))
          .filter((b) => b.tokens > 0);
      }
    }

    pushCat(cats, cat, blocks, othersLabel);
  }
  return cats;
}

export function squarify<T extends { tokens: number }>(items: readonly T[], box: MapBox): Laid<T>[] {
  const sized = items.filter((it) => Number.isFinite(it.tokens) && it.tokens > 0).sort((a, b) => b.tokens - a.tokens);
  const total = sized.reduce((acc, it) => acc + it.tokens, 0);
  if (
    !Number.isFinite(total) ||
    total <= 0 ||
    !Number.isFinite(box.w) ||
    !Number.isFinite(box.h) ||
    box.w <= 0 ||
    box.h <= 0
  ) {
    return [];
  }

  const scale = (box.w * box.h) / total;
  const entries = sized.map((it) => ({ it, a: it.tokens * scale }));
  const out: Laid<T>[] = [];
  let rem: MapBox = { ...box };
  let row: typeof entries = [];

  const worst = (areas: number[], side: number): number => {
    const sum = areas.reduce((acc, a) => acc + a, 0);
    if (sum <= 0 || side <= 0) return Infinity;
    const thick = sum / side;
    let bad = 0;
    for (const a of areas) {
      const len = a / thick;
      const ratio = len > thick ? len / thick : thick / len;
      if (ratio > bad) bad = ratio;
    }
    return bad;
  };

  const flush = (): void => {
    if (row.length === 0) return;
    const sum = row.reduce((acc, r) => acc + r.a, 0);
    if (rem.w >= rem.h) {
      const thick = rem.h > 0 ? Math.max(0, Math.min(rem.w, sum / rem.h)) : 0;
      let y = rem.y;
      const yEnd = rem.y + rem.h;
      for (const r of row) {
        const rawLen = thick > 0 ? r.a / thick : 0;
        const len = Math.max(0, Math.min(yEnd - y, rawLen));
        out.push({ item: r.it, rect: { x: rem.x, y, w: thick, h: len } });
        y += len;
      }
      rem = { x: rem.x + thick, y: rem.y, w: Math.max(0, rem.w - thick), h: rem.h };
    } else {
      const thick = rem.w > 0 ? Math.max(0, Math.min(rem.h, sum / rem.w)) : 0;
      let x = rem.x;
      const xEnd = rem.x + rem.w;
      for (const r of row) {
        const rawLen = thick > 0 ? r.a / thick : 0;
        const len = Math.max(0, Math.min(xEnd - x, rawLen));
        out.push({ item: r.it, rect: { x, y: rem.y, w: len, h: thick } });
        x += len;
      }
      rem = { x: rem.x, y: rem.y + thick, w: rem.w, h: Math.max(0, rem.h - thick) };
    }
    row = [];
  };

  for (const entry of entries) {
    if (row.length > 0) {
      const side = Math.min(rem.w, rem.h);
      const without = worst(
        row.map((r) => r.a),
        side,
      );
      if (worst([...row.map((r) => r.a), entry.a], side) > without) flush();
    }
    row.push(entry);
  }
  flush();
  return out;
}
