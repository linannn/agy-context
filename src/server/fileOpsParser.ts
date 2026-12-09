import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, normalize, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FileOpKind, FileOpRecord } from '../shared/types.ts';

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const IS_DARWIN = process.platform === 'darwin';
const HOME_IS_UNDER_HOME = homedir().startsWith('/home/');

function linesOf(text: unknown): number {
  if (typeof text !== 'string' || !text) return 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') n++;
  }
  return text.endsWith('\n') ? n : n + 1;
}

function canonicalExistingFileUri(target: string, uriCache?: Map<string, string | null>): string | null {
  if (!target || typeof target !== 'string' || target.length > 4096 || !isAbsolute(target)) return null;
  if (/[\0\\]/.test(target)) return null;
  if (target.split('/').some((seg) => seg === '.' || seg === '..')) return null;
  if (IS_DARWIN && !HOME_IS_UNDER_HOME && (target === '/home' || target.startsWith('/home/') || target === '/net' || target.startsWith('/net/'))) {
    return null;
  }
  if (uriCache && uriCache.has(target)) return uriCache.get(target)!;
  let result: string | null = null;
  try {
    const real = realpathSync(target);
    result = statSync(real).isFile() ? pathToFileURL(real).href : null;
  } catch {
    result = null;
  }
  uriCache?.set(target, result);
  return result;
}

function resolveMaybeRelative(p: string, cwd?: string): string {
  if (!p) return '';
  if (isAbsolute(p)) return p;
  return cwd && isAbsolute(cwd) ? join(cwd, p) : p;
}

function resolveLazyMcpFastTool(
  toolName: string,
  args: Record<string, unknown>,
): { effToolName: string; effArgs: Record<string, unknown> } {
  if (toolName === 'call_mcp_tool' && typeof args.ToolName === 'string') {
    const tn = args.ToolName;
    const mapped =
      tn === 'fast_apply_edits' || tn === 'apply_edits'
        ? 'mcp_agy-fast_fast_apply_edits'
        : tn === 'fast_quick_outline' || tn === 'quick_outline'
          ? 'mcp_agy-fast_fast_quick_outline'
          : tn === 'fast_read_slices' || tn === 'read_slices'
            ? 'mcp_agy-fast_fast_read_slices'
            : tn === 'fast_batch_search' || tn === 'batch_search'
              ? 'mcp_agy-fast_fast_batch_search'
              : '';
    if (mapped) {
      let inner = args.Arguments;
      if (typeof inner === 'string') {
        try {
          inner = JSON.parse(inner);
        } catch {
          inner = undefined;
        }
      }
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        return { effToolName: mapped, effArgs: inner as Record<string, unknown> };
      }
    }
  }
  return { effToolName: toolName, effArgs: args };
}

function parsePartialApplyStatus(
  output: string | undefined,
  candidates: ReadonlyArray<{ token: string; fullPath: string }>,
): { applied: Set<string>; failed: Set<string> } | null {
  if (!output || !output.slice(0, 320).includes('Partial edit applied')) return null;
  const sorted = [...candidates].sort((a, b) => b.token.length - a.token.length);
  const applied = new Set<string>();
  const failed = new Set<string>();
  let section: '' | 'applied' | 'failed' = '';
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^Failed(?:\s*\(|:)/i.test(line)) {
      section = 'failed';
      continue;
    }
    if (/^Applied(?:\s*\(|:)/i.test(line)) {
      section = 'applied';
      continue;
    }
    if (/^(?:Verify|Checks|```)/i.test(line)) {
      section = '';
      continue;
    }
    if (!section || !line.startsWith('- ')) continue;
    const body = line.slice(2);
    for (const cand of sorted) {
      if (
        body.startsWith(`${cand.token}:`) ||
        (section === 'failed' && body.startsWith(`${cand.token} hunk #`))
      ) {
        if (section === 'failed') failed.add(cand.fullPath);
        else applied.add(cand.fullPath);
        break;
      }
    }
  }
  return applied.size > 0 || failed.size > 0 ? { applied, failed } : null;
}

export function extractFileOps(input: {
  seq: number;
  turn: number;
  step: number;
  time: number;
  toolName: string;
  args: Record<string, unknown>;
  output?: string;
  err: boolean;
  tokens: number;
  inActiveWindow: boolean;
  uriCache?: Map<string, string | null>;
}): FileOpRecord[] {
  const { seq, turn, step, time, output, err, tokens, inActiveWindow, uriCache } = input;
  const { effToolName: toolName, effArgs: args } = resolveLazyMcpFastTool(input.toolName, input.args);
  const out: FileOpRecord[] = [];

  const pushOp = (
    path: string,
    kind: FileOpKind,
    opts: { added?: number; removed?: number; readRange?: string; detail?: string; tok?: number; err?: boolean } = {},
  ) => {
    const clean = path.trim();
    if (!clean) return;
    const effKind: FileOpKind = kind === 'read' && IMAGE_EXT_RE.test(clean) ? 'image' : kind;
    out.push({
      seq,
      turn,
      step,
      time,
      kind: effKind,
      tool: toolName,
      path: clean,
      name: basename(clean) || clean,
      uri: effKind === 'search' ? null : canonicalExistingFileUri(clean, uriCache),
      added: opts.added || 0,
      removed: opts.removed || 0,
      readRange: opts.readRange,
      detail: opts.detail,
      err: opts.err ?? err,
      tokens: opts.tok ?? tokens,
      inActiveWindow,
    });
  };

  if (toolName === 'read_file' || toolName === 'view_file') {
    const fPath = String(args.Path || args.AbsolutePath || args.TargetFile || args.path || '');
    const start = Number(args.StartLine);
    const end = Number(args.EndLine);
    const readRange =
      Number.isFinite(start) && start > 0
        ? Number.isFinite(end) && end >= start
          ? `L${start}-L${end}`
          : `L${start}+`
        : undefined;
    pushOp(fPath, 'read', { readRange });
    return out;
  }

  if (toolName === 'edit_file') {
    const fPath = String(args.Path || args.AbsolutePath || args.TargetFile || args.path || '');
    let added = linesOf(args.Replacement);
    let removed = linesOf(args.Target);
    if (Array.isArray(args.Edits)) {
      for (const e of args.Edits as Array<{ Target?: unknown; Replacement?: unknown }>) {
        if (!e || typeof e !== 'object') continue;
        added += linesOf(e.Replacement);
        removed += linesOf(e.Target);
      }
    }
    pushOp(fPath, 'write', { added, removed });
    return out;
  }

  if (toolName === 'write_file') {
    const fPath = String(args.Path || args.AbsolutePath || args.TargetFile || args.path || '');
    const added = linesOf(args.Content);
    pushOp(fPath, 'write', { added, removed: 0 });
    return out;
  }

  if (toolName === 'mcp_agy-fast_fast_apply_edits' && Array.isArray(args.edits)) {
    if (args.dryRun === true) return out;
    const cwd = typeof args.cwd === 'string' ? args.cwd : undefined;
    const edits = args.edits as Array<{
      path?: string;
      create?: string;
      hunks?: Array<{ target?: string; replacement?: string }>;
    }>;
    const candidates: Array<{ token: string; fullPath: string }> = [];
    const seenTokens = new Set<string>();
    const addCandidate = (token: string, fullPath: string) => {
      const clean = token.trim();
      if (!clean) return;
      const key = `${clean}\0${fullPath}`;
      if (seenTokens.has(key)) return;
      seenTokens.add(key);
      candidates.push({ token: clean, fullPath });
    };
    const normCwd = cwd && isAbsolute(cwd) ? normalize(cwd) : undefined;
    for (const e of edits) {
      if (typeof e?.path !== 'string' || !e.path.trim()) continue;
      const rawPath = e.path.trim();
      const fullPath = normalize(resolveMaybeRelative(rawPath, normCwd));
      addCandidate(rawPath, fullPath);
      const cleanRel = normalize(rawPath).replace(/^\.\//, '');
      if (cleanRel) addCandidate(cleanRel, fullPath);
      addCandidate(fullPath, fullPath);
      if (normCwd && isAbsolute(fullPath)) {
        const rel = relative(normCwd, fullPath).replace(/\\/g, '/');
        addCandidate(rel || basename(fullPath), fullPath);
      }
    }
    const partialStatus = parsePartialApplyStatus(output, candidates);
    const perTok = edits.length > 0 ? Math.round(tokens / edits.length) : tokens;
    for (const e of edits) {
      if (typeof e?.path !== 'string' || !e.path.trim()) continue;
      const fullPath = normalize(resolveMaybeRelative(e.path.trim(), normCwd));
      let added = 0;
      let removed = 0;
      if (typeof e.create === 'string') {
        added += linesOf(e.create);
      } else if (Array.isArray(e.hunks)) {
        // Tradeoff: estimate line counts from hunk templates without disk reads or multi-hunk
        // `replaceAll` match reconstruction, keeping file-op parsing pure and low-complexity.
        for (const h of e.hunks) {
          added += linesOf(h?.replacement);
          removed += linesOf(h?.target);
        }
      }
      const fileErr = partialStatus
        ? partialStatus.failed.has(fullPath)
          ? true
          : partialStatus.applied.has(fullPath)
            ? false
            : err
        : err;
      pushOp(fullPath, 'write', { added, removed, tok: perTok, err: fileErr });
    }
    return out;
  }

  if (toolName === 'mcp_agy-fast_fast_quick_outline' && Array.isArray(args.paths)) {
    const cwd = typeof args.cwd === 'string' ? args.cwd : undefined;
    const paths = args.paths as string[];
    const perTok = paths.length > 0 ? Math.round(tokens / paths.length) : tokens;
    for (const p of paths) {
      if (typeof p === 'string') pushOp(resolveMaybeRelative(p, cwd), 'read', { detail: 'outline', tok: perTok });
    }
    return out;
  }

  if (toolName === 'mcp_agy-fast_fast_read_slices') {
    const cwd = typeof args.cwd === 'string' ? args.cwd : undefined;
    const items: Array<{ path: string; readRange?: string; detail?: string }> = [];
    if (Array.isArray(args.outlines)) {
      for (const p of args.outlines) {
        if (typeof p === 'string') items.push({ path: resolveMaybeRelative(p, cwd), detail: 'outline' });
      }
    }
    if (Array.isArray(args.slices)) {
      for (const s of args.slices as Array<{ path?: string; ranges?: number[][] }>) {
        if (typeof s?.path === 'string') {
          const rangeStr = Array.isArray(s.ranges)
            ? s.ranges.map((r) => (Array.isArray(r) && r.length >= 2 ? `L${r[0]}-L${r[1]}` : '')).filter(Boolean).join(',')
            : undefined;
          items.push({ path: resolveMaybeRelative(s.path, cwd), readRange: rangeStr });
        }
      }
    }
    if (Array.isArray(args.lineRanges)) {
      for (const spec of args.lineRanges) {
        if (typeof spec !== 'string') continue;
        const m = /^(.+):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/.exec(spec.trim());
        if (m) {
          const rangeStr = m[2]
            .split(',')
            .map((seg) => {
              const [a, b] = seg.split('-');
              return b ? `L${a}-L${b}` : `L${a}`;
            })
            .join(',');
          items.push({ path: resolveMaybeRelative(m[1], cwd), readRange: rangeStr });
        } else if (spec.trim()) {
          items.push({ path: resolveMaybeRelative(spec.trim(), cwd) });
        }
      }
    }
    const perTok = items.length > 0 ? Math.round(tokens / items.length) : tokens;
    for (const it of items) {
      pushOp(it.path, 'read', { readRange: it.readRange, detail: it.detail, tok: perTok });
    }
    return out;
  }

  if (toolName === 'mcp_agy-fast_fast_batch_search' && Array.isArray(args.queries)) {
    const cwd = typeof args.cwd === 'string' ? args.cwd : undefined;
    const queries = args.queries as Array<{ type?: string; pattern?: string; path?: string }>;
    const perTok = queries.length > 0 ? Math.round(tokens / queries.length) : tokens;
    for (const q of queries) {
      if (typeof q?.pattern !== 'string' || !q.pattern.trim() || q.type === 'git') continue;
      const target = typeof q.path === 'string' && q.path.trim() ? resolveMaybeRelative(q.path, cwd) : cwd || q.pattern;
      pushOp(target, 'search', { detail: `${q.type || 'search'}: ${q.pattern}`, tok: perTok });
    }
    return out;
  }

  if (toolName === 'grep_search' || toolName === 'find_by_name' || toolName === 'code_search' || toolName === 'list_dir') {
    const target = String(args.SearchPath || args.DirectoryPath || args.Path || args.Query || args.Pattern || '');
    const detail = String(args.Query || args.Pattern || '');
    pushOp(target, 'search', { detail: detail && detail !== target ? detail : undefined });
    return out;
  }

  return out;
}
