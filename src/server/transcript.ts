import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AssistantKind,
  CategoryBreakdownMap,
  CheckpointRecord,
  CommandRecord,
  ContextCategory,
  ContextEventRecord,
  FileOpRecord,
  LocalConfigRef,
  LocalConfigRule,
  MilestoneRecord,
  ModelAggregate,
  RequestRecord,
  RuleDetailResponse,
  RuleScope,
  SessionCounts,
  SessionSnapshot,
  StepBrief,
  StepDetailResponse,
  SubagentRef,
  SurfaceNode,
  TallyItem,
  TimingSpan,
  TimingStatsData,
} from '../shared/types.ts';
import { defaultCompactionThreshold, emptyBreakdown } from '../shared/categories.ts';
import { extractCommandRecords, parseToolTimingFromOutput } from './commandParser.ts';
import { ID_RE } from './conversationService.ts';
import { extractFileOps } from './fileOpsParser.ts';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SKILL_PATH_RE = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/;
const MAX_DISPLAY_BYTES = 512 * 1024;
const CACHE_MAX_ENTRIES = 16;
const LOCAL_CONFIG_TTL_MS = 30_000;
const IDLE_GAP_MS = 120_000;

export interface OffsetEntry {
  stepIndex: number;
  lineIndex: number;
  start: number;
  length: number;
}

export interface RawStepRecord {
  obj: Record<string, unknown>;
  offsetEntry: OffsetEntry;
}

export interface NormalizedToolCall {
  name: string;
  args: Record<string, unknown>;
  label: string;
}

interface CacheEntry {
  key: string;
  path: string;
  sourceFile: string;
  offsets: OffsetEntry[];
  offsetMap: Map<number, OffsetEntry>;
  matchedToolByStep: Map<number, NormalizedToolCall>;
  snapshot: SessionSnapshot;
}

const parseCache = new Map<string, CacheEntry>();
const localConfigCache = new Map<string, { builtAt: number; data: LocalConfigRef }>();
const observedCompactionByModel = new Map<string, Map<string, number>>();

function recordCompactionObservation(
  model: string,
  sampleKey: string,
  beforeTokens: number,
  contextWindow: number,
): void {
  const m = String(model || '').trim().toLowerCase();
  if (!m || !Number.isFinite(beforeTokens) || beforeTokens <= 0) return;
  // Filter out manual early /compact triggers (<40% of model window) so only auto-compaction thresholds calibrate
  const minAuto = Math.floor(contextWindow * 0.4);
  if (beforeTokens < minAuto || beforeTokens > contextWindow) return;
  let bucket = observedCompactionByModel.get(m);
  if (!bucket) {
    bucket = new Map();
    observedCompactionByModel.set(m, bucket);
  }
  bucket.set(sampleKey, beforeTokens);
  if (bucket.size > 40) {
    const oldest = bucket.keys().next().value;
    if (oldest !== undefined) bucket.delete(oldest);
  }
}

export function resolveCompactionThreshold(
  model: string,
  contextWindow: number,
  maxOutputTokens: number,
): { threshold: number; source: 'observed' | 'estimated'; samples: number } {
  const m = String(model || '').trim().toLowerCase();
  const bucket = m ? observedCompactionByModel.get(m) : undefined;
  if (bucket && bucket.size > 0) {
    const vals = [...bucket.values()].sort((a, b) => a - b);
    const mid = Math.floor(vals.length / 2);
    const median = vals.length % 2 === 1 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
    return {
      threshold: Math.max(10_000, Math.round(median / 1000) * 1000),
      source: 'observed',
      samples: vals.length,
    };
  }
  return {
    threshold: defaultCompactionThreshold(contextWindow, maxOutputTokens),
    source: 'estimated',
    samples: 0,
  };
}
let skillCatalogCache: { builtAt: number; data: Map<string, { name: string; description: string; path: string }> } = {
  builtAt: 0,
  data: new Map(),
};

export function statOf(path: string): { size: number; mtime: number; ino: number } {
  try {
    const st = statSync(path);
    return { size: st.size, mtime: st.mtimeMs, ino: st.ino };
  } catch {
    return { size: -1, mtime: 0, ino: 0 };
  }
}

export function resolveTranscriptPath(
  appData: string,
  convId: string,
): { path: string; sourceFile: string; stat: { size: number; mtime: number; ino: number } } | null {
  if (!appData || !convId || !ID_RE.test(convId)) return null;
  const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const fullStat = statOf(fullPath);
  if (fullStat.size >= 0) {
    return { path: fullPath, sourceFile: 'transcript_full.jsonl', stat: fullStat };
  }
  const compactStat = statOf(compactPath);
  if (compactStat.size >= 0) {
    return { path: compactPath, sourceFile: 'transcript.jsonl', stat: compactStat };
  }
  return null;
}

export function unquote(val: unknown): string {
  if (val == null) return '';
  if (typeof val !== 'string') {
    if (typeof val === 'object') return JSON.stringify(val);
    return String(val);
  }
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      return typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

export function oneLine(s: unknown, maxLen = 110): string {
  const out = String(s || '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out;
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

export function distributeInteger(total: number, weights: readonly number[]): number[] {
  const n = weights.length;
  if (n === 0 || total <= 0) return new Array<number>(n).fill(0);
  const safeWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  let sumW = safeWeights.reduce((acc, w) => acc + w, 0);
  const effective = sumW > 0 ? safeWeights : new Array<number>(n).fill(1);
  if (sumW <= 0) sumW = n;

  const floors = new Array<number>(n);
  const remainders: Array<{ idx: number; frac: number }> = new Array(n);
  let floorSum = 0;
  for (let i = 0; i < n; i++) {
    const exact = (total * effective[i]) / sumW;
    const fl = Math.floor(exact);
    floors[i] = fl;
    floorSum += fl;
    remainders[i] = { idx: i, frac: exact - fl };
  }
  const rem = total - floorSum;
  remainders.sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let k = 0; k < rem && k < n; k++) {
    floors[remainders[k].idx] += 1;
  }
  return floors;
}

export function inferContextWindow(model: string): {
  contextWindow: number;
  maxOutputTokens: number;
  windowSource: 'mapped' | 'default';
} {
  const m = String(model || '').toLowerCase();
  if (!m) return { contextWindow: 1_000_000, maxOutputTokens: 65_536, windowSource: 'default' };
  if (m.includes('claude')) return { contextWindow: 200_000, maxOutputTokens: 32_768, windowSource: 'mapped' };
  if (m.includes('gpt-4.1') || m.includes('gpt-5')) {
    return { contextWindow: 1_000_000, maxOutputTokens: 32_768, windowSource: 'mapped' };
  }
  if (m.includes('gpt-4') || m.includes('o1') || m.includes('o3') || m.includes('o4')) {
    return { contextWindow: 200_000, maxOutputTokens: 32_768, windowSource: 'mapped' };
  }
  if (m.includes('gemini')) return { contextWindow: 1_000_000, maxOutputTokens: 65_536, windowSource: 'mapped' };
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
  const gemMatch = low.match(/^gemini-(?:\d+(?:\.\d+)?-)?([a-z]+)(?:-(xhigh|high|medium|low|lite))?$/);
  if (gemMatch) {
    const family = gemMatch[1].charAt(0).toUpperCase() + gemMatch[1].slice(1);
    return gemMatch[2] ? `${family} (${gemMatch[2]})` : family;
  }
  return raw;
}

export function parseToolCalls(raw: unknown): Array<{ name?: string; args?: unknown }> {
  if (Array.isArray(raw)) return raw as Array<{ name?: string; args?: unknown }>;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeArgs(rawArgs: unknown): Record<string, unknown> {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
        try {
          out[k] = JSON.parse(trimmed);
          continue;
        } catch {
          // fall through
        }
      }
      out[k] = unquote(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function describeToolCall(tc: { name?: string; args?: unknown }): string {
  const name = tc?.name || '';
  if (!name) return '';
  const args = normalizeArgs(tc.args);

  if (name === 'read_file' || name === 'view_file' || name === 'edit_file' || name === 'write_file') {
    const filePath = String(args.Path || args.AbsolutePath || args.TargetFile || args.path || '');
    if (filePath) return `${name} ${basename(filePath)}`;
  }
  if (name === 'run_command') {
    const summary = args.toolSummary || args.toolAction;
    if (summary) return `run_command ${oneLine(summary, 52)}`;
    if (args.CommandLine) return `run_command ${oneLine(args.CommandLine, 48)}`;
  }
  if (name === 'call_mcp_tool') {
    const srv = String(args.ServerName || '');
    const tool = String(args.ToolName || '');
    if (srv || tool) return `call_mcp_tool ${srv}${srv && tool ? '/' : ''}${tool}`;
  }
  if (name === 'invoke_subagent') {
    const label = String(args.Role || args.TypeName || '');
    if (label) return `invoke_subagent ${oneLine(label, 48)}`;
  }
  if (name === 'update_focus' && args.focus) {
    return `update_focus ${oneLine(args.focus, 52)}`;
  }
  if (name === 'search_web' && args.query) {
    return `search_web ${oneLine(args.query, 48)}`;
  }
  if (name === 'search_marketplace' && args.queries) {
    return `search_marketplace ${oneLine(Array.isArray(args.queries) ? args.queries.join(', ') : args.queries, 48)}`;
  }
  const fallbackSummary = args.toolSummary || args.toolAction;
  if (fallbackSummary) return `${name} ${oneLine(fallbackSummary, 48)}`;
  return name;
}

function extractUserPreview(content: unknown): string {
  const text = String(content || '');
  const m = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const core = m ? m[1] : text;
  return oneLine(core, 240);
}

export function parseTranscriptBuffer(buf: Buffer): { rawSteps: RawStepRecord[]; offsets: OffsetEntry[] } {
  const rawSteps: RawStepRecord[] = [];
  const offsets: OffsetEntry[] = [];
  let pos = 0;
  let lineIndex = 0;

  while (pos < buf.length) {
    let nl = buf.indexOf(0x0a, pos);
    if (nl === -1) nl = buf.length;
    let end = nl;
    if (end > pos && buf[end - 1] === 0x0d) end--;

    if (end > pos) {
      const slice = buf.subarray(pos, end).toString('utf-8');
      if (slice.trim()) {
        try {
          const obj = JSON.parse(slice);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            const rec = obj as Record<string, unknown>;
            const stepIndex = Number.isFinite(rec.step_index) ? Math.floor(Number(rec.step_index)) : lineIndex;
            const offsetEntry: OffsetEntry = { stepIndex, lineIndex, start: pos, length: end - pos };
            rawSteps.push({ obj: rec, offsetEntry });
            offsets.push(offsetEntry);
          }
        } catch {
          // Safely ignore torn/corrupt JSONL line.
        }
      }
    }
    lineIndex++;
    pos = nl + 1;
  }
  return { rawSteps, offsets };
}

export function getLocalSkillCatalog(): Map<string, { name: string; description: string; path: string }> {
  const now = Date.now();
  if (skillCatalogCache.data.size > 0 && now - skillCatalogCache.builtAt < LOCAL_CONFIG_TTL_MS) {
    return skillCatalogCache.data;
  }
  const catalog = new Map<string, { name: string; description: string; path: string }>();
  const home = homedir();
  const dirs = [
    join(home, '.gemini', 'config', 'skills'),
    join(home, '.gemini', 'antigravity', 'builtin', 'skills'),
  ];

  for (const base of dirs) {
    let names: string[] = [];
    try {
      names = readdirSync(base);
    } catch {
      continue;
    }
    for (const dir of names) {
      const p = join(base, dir, 'SKILL.md');
      try {
        const text = readFileSync(p, 'utf-8').slice(0, 2048);
        const nameMatch = /^name:\s*(.+)$/m.exec(text);
        const descMatch = /^description:\s*(?:>-\s*\n\s*)?(.+)$/m.exec(text);
        const name = (nameMatch?.[1] || dir).trim().replace(/^['"]|['"]$/g, '');
        const description = (descMatch?.[1] || '').trim().replace(/^['"]|['"]$/g, '');
        if (!catalog.has(name)) {
          catalog.set(name, { name, description, path: p });
        }
        if (!catalog.has(dir)) {
          catalog.set(dir, { name, description, path: p });
        }
      } catch {
        // ignore missing SKILL.md
      }
    }
  }
  skillCatalogCache = { builtAt: now, data: catalog };
  return catalog;
}

const PROJECT_STRONG_MARKERS = ['.git', '.agent', '.gemini', 'AGENTS.md', 'GEMINI.md'];
const PROJECT_WEAK_MARKERS = ['package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts'];
// Exclude URL path segments (e.g. https://host/home/...) and strip query/fragment tails,
// while still matching paths preceded by JSON-escaped whitespace (\n, \r, \t) in raw JSONL
const ABS_PATH_RE =
  /(?:(?<![A-Za-z0-9._:-])|(?<=(?<!\\)\\[nrt]))(?:\/Users\/|\/home\/|\/workspace\/|\/Volumes\/)[^\s"'`<>|\\\n\r\t,;:?&#)\]}]+/g;
const IS_DARWIN = process.platform === 'darwin';

const projectRegistry = new Map<string, { name: string; path: string; authoritative: boolean }>();
const convWorkspaceCache = new Map<string, { mtime: number; size: number; root: string }>();

function isUnderDir(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function isExcludedWorkspacePath(startDir: string, home: string, geminiDir: string): boolean {
  if (
    !startDir ||
    startDir === home ||
    isUnderDir(startDir, geminiDir) ||
    isUnderDir(startDir, '/tmp') ||
    isUnderDir(startDir, '/private/tmp') ||
    isUnderDir(startDir, '/var')
  ) {
    return true;
  }
  // On macOS, /home and /net are autofs mountpoints; probing non-existent entries stalls in automountd (~17ms/syscall)
  if (IS_DARWIN && !isUnderDir(home, '/home') && (isUnderDir(startDir, '/home') || isUnderDir(startDir, '/net'))) {
    return true;
  }
  return false;
}

export function projectNameFromWorkspaceRoot(rootPath: string): string {
  const clean = rootPath.replace(/\/+$/, '');
  if (!clean) return '';
  const home = homedir().replace(/\/+$/, '');
  const segs = clean.split('/');
  const wtIdx = segs.findIndex((s, idx) => idx > 1 && (s === '.worktrees' || s === 'worktrees'));
  if (wtIdx > 1) {
    const repoPath = segs.slice(0, wtIdx).join('/');
    if (repoPath && repoPath !== home) {
      const repo = segs[wtIdx - 1];
      if (repo) return repo;
    }
  }
  return basename(clean) || clean;
}

export function registerProjectName(
  projectId: string | undefined,
  workspaceRoot: string | undefined,
  authoritative = false,
): void {
  if (!projectId || !workspaceRoot) return;
  const name = projectNameFromWorkspaceRoot(workspaceRoot);
  if (!name) return;
  const prev = projectRegistry.get(projectId);
  if (!prev || (authoritative && !prev.authoritative)) {
    projectRegistry.set(projectId, { name, path: workspaceRoot, authoritative });
  }
}

export function resolveProjectDisplay(
  projectId?: string,
  workspaceRoot?: string,
  authoritative = false,
): { id: string; name: string; path?: string } {
  const pid = (projectId || '').trim();
  const root = (workspaceRoot || '').trim();
  if (root) {
    const name = projectNameFromWorkspaceRoot(root);
    if (pid) registerProjectName(pid, root, authoritative);
    if (name) return { id: pid || root, name, path: root };
  }
  if (pid) {
    const hit = projectRegistry.get(pid);
    if (hit) return { id: pid, name: hit.name, path: hit.path };
    if (!UUID_RE.test(pid)) return { id: pid, name: pid };
  }
  return { id: '__unlinked__', name: '未关联工作区' };
}

function inferWorkspaceRootsFromPaths(candidates: readonly string[]): string[] {
  const home = homedir().replace(/\/+$/, '');
  const geminiDir = join(home, '.gemini');
  const strongScore = new Map<string, number>();
  const weakScore = new Map<string, number>();
  const dirState = new Map<string, 'strong' | 'weak' | 'none' | 'missing'>();

  const probeDir = (dir: string): 'strong' | 'weak' | 'none' | 'missing' => {
    const hit = dirState.get(dir);
    if (hit !== undefined) return hit;
    if (!existsSync(dir)) {
      dirState.set(dir, 'missing');
      return 'missing';
    }
    if (PROJECT_STRONG_MARKERS.some((m) => existsSync(join(dir, m)))) {
      dirState.set(dir, 'strong');
      return 'strong';
    }
    if (PROJECT_WEAK_MARKERS.some((m) => existsSync(join(dir, m)))) {
      dirState.set(dir, 'weak');
      return 'weak';
    }
    dirState.set(dir, 'none');
    return 'none';
  };

  for (const rawDir of candidates) {
    const startDir = rawDir.replace(/\/+$/, '');
    if (isExcludedWorkspacePath(startDir, home, geminiDir)) continue;
    let cur = startDir;
    let foundStrong = false;
    let firstWeak = '';
    for (let depth = 0; depth < 10; depth++) {
      if (!cur || cur === '/' || cur === home || isExcludedWorkspacePath(cur, home, geminiDir)) break;
      const st = probeDir(cur);
      if (st === 'strong') {
        strongScore.set(cur, (strongScore.get(cur) || 0) + 1);
        foundStrong = true;
        break;
      }
      if (!firstWeak && st === 'weak') {
        firstWeak = cur;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (!foundStrong && firstWeak) {
      weakScore.set(firstWeak, (weakScore.get(firstWeak) || 0) + 1);
    }
  }

  const chosen = strongScore.size > 0 ? strongScore : weakScore;
  return [...chosen.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([root]) => root);
}

function inferWorkspaceRoots(fileOps: readonly FileOpRecord[], commands: readonly CommandRecord[]): string[] {
  const candidates: string[] = [];
  for (const op of fileOps) {
    if (op.path && isAbsolute(op.path)) candidates.push(dirname(op.path));
  }
  for (const cmd of commands) {
    if (cmd.cwd && isAbsolute(cmd.cwd)) candidates.push(cmd.cwd);
  }
  return inferWorkspaceRootsFromPaths(candidates);
}

export function peekConversationWorkspaceRoot(appData: string, convId: string): string {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return '';

  const cached = convWorkspaceCache.get(convId);
  if (cached && cached.mtime === resolved.stat.mtime && cached.size === resolved.stat.size) {
    return cached.root;
  }

  const hit = parseCache.get(resolved.path);
  if (hit && hit.snapshot.summary.workspaceRoot) {
    const root = hit.snapshot.summary.workspaceRoot;
    convWorkspaceCache.set(convId, { mtime: resolved.stat.mtime, size: resolved.stat.size, root });
    return root;
  }

  let fd: number | undefined;
  try {
    fd = openSync(resolved.path, 'r');
    const maxBytes = Math.min(resolved.stat.size, 256 * 1024);
    if (maxBytes <= 0) return '';
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    const text = buf.subarray(0, bytesRead).toString('utf-8');
    const matches = text.match(ABS_PATH_RE);
    const home = homedir().replace(/\/+$/, '');
    const geminiDir = join(home, '.gemini');
    const candidates: string[] = [];
    const seen = new Set<string>();
    if (matches) {
      for (let i = 0; i < matches.length && candidates.length < 60; i++) {
        const cleaned = matches[i].replace(/[.,;:]+$/, '');
        if (!cleaned || isExcludedWorkspacePath(cleaned, home, geminiDir) || seen.has(cleaned)) continue;
        seen.add(cleaned);
        candidates.push(cleaned);
      }
    }
    const root = inferWorkspaceRootsFromPaths(candidates)[0] || '';
    convWorkspaceCache.set(convId, { mtime: resolved.stat.mtime, size: resolved.stat.size, root });
    if (convWorkspaceCache.size > 300) {
      const first = convWorkspaceCache.keys().next().value;
      if (first !== undefined) convWorkspaceCache.delete(first);
    }
    return root;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function getLocalConfigRef(workspaceRoots: readonly string[] = []): LocalConfigRef {
  const cleanRoots = [...new Set(workspaceRoots.filter((r) => r && isAbsolute(r)))].sort();
  const cacheKey = cleanRoots.join('|');
  const now = Date.now();
  const cached = localConfigCache.get(cacheKey);
  if (cached && now - cached.builtAt < LOCAL_CONFIG_TTL_MS) {
    return cached.data;
  }

  const home = homedir();
  const ruleFiles: LocalConfigRule[] = [];
  const skillFiles: LocalConfigRule[] = [];
  const seenRealPaths = new Set<string>();

  const readStatEst = (p: string, scope: RuleScope, label?: string): LocalConfigRule | null => {
    try {
      const st = statSync(p);
      if (!st.isFile()) return null;
      let real = p;
      try {
        real = realpathSync(p);
      } catch {
        // fallback to path
      }
      if (seenRealPaths.has(real)) return null;
      seenRealPaths.add(real);
      const text = st.size <= MAX_DISPLAY_BYTES ? readFileSync(p, 'utf-8') : '';
      const estTokens = text ? estimateTextTokens(text) : Math.ceil(st.size / 4);
      let uri: string | null = null;
      try {
        uri = pathToFileURL(real).href;
      } catch {
        uri = null;
      }
      return { path: p, label: label || basename(p), bytes: st.size, estTokens, scope, uri };
    } catch {
      return null;
    }
  };

  for (const p of [join(home, '.gemini', 'GEMINI.md'), join(home, '.gemini', 'AGENTS.md')]) {
    const info = readStatEst(p, 'global', basename(p));
    if (info) ruleFiles.push(info);
  }

  const globalRulesDir = join(home, '.gemini', 'config', 'rules');
  try {
    for (const name of readdirSync(globalRulesDir)) {
      if (!name.endsWith('.md')) continue;
      const info = readStatEst(join(globalRulesDir, name), 'global', name);
      if (info) ruleFiles.push(info);
    }
  } catch {
    // ignore
  }

  const globalPluginsDir = join(home, '.gemini', 'config', 'plugins');
  try {
    for (const dir of readdirSync(globalPluginsDir)) {
      const pDir = join(globalPluginsDir, dir);
      try {
        const pj = JSON.parse(readFileSync(join(pDir, 'plugin.json'), 'utf-8')) as { disabled?: boolean };
        if (pj?.disabled === true) continue;
      } catch {
        // ignore
      }
      const rDir = join(pDir, 'rules');
      try {
        for (const name of readdirSync(rDir)) {
          if (!name.endsWith('.md')) continue;
          const info = readStatEst(join(rDir, name), 'plugin', `${dir}/rules/${name}`);
          if (info) ruleFiles.push(info);
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }

  for (const ws of cleanRoots) {
    const wsName = basename(ws) || ws;
    for (const fname of ['AGENTS.md', 'GEMINI.md']) {
      const info = readStatEst(join(ws, fname), 'workspace', `${wsName}/${fname}`);
      if (info) ruleFiles.push(info);
    }
    for (const sub of [join(ws, '.agent', 'rules'), join(ws, '.gemini', 'rules')]) {
      try {
        for (const name of readdirSync(sub)) {
          if (!name.endsWith('.md')) continue;
          const info = readStatEst(join(sub, name), 'workspace', `${wsName}/${name}`);
          if (info) ruleFiles.push(info);
        }
      } catch {
        // ignore
      }
    }
  }

  const globalSkillsDir = join(home, '.gemini', 'config', 'skills');
  try {
    for (const name of readdirSync(globalSkillsDir)) {
      const info = readStatEst(join(globalSkillsDir, name, 'SKILL.md'), 'global', name);
      if (info) skillFiles.push(info);
    }
  } catch {
    // ignore
  }

  ruleFiles.sort((a, b) => b.estTokens - a.estTokens || a.label.localeCompare(b.label));

  const data: LocalConfigRef = {
    ruleCount: ruleFiles.length,
    rulesEstTokens: ruleFiles.reduce((acc, f) => acc + f.estTokens, 0),
    skillCount: skillFiles.length,
    skillsEstTokens: skillFiles.reduce((acc, f) => acc + f.estTokens, 0),
    rules: ruleFiles.slice(0, 40),
    workspaceRoots: cleanRoots,
  };
  localConfigCache.set(cacheKey, { builtAt: now, data });
  if (localConfigCache.size > 16) {
    const first = localConfigCache.keys().next().value;
    if (first !== undefined) localConfigCache.delete(first);
  }
  return data;
}

export function loadRuleDetail(
  rulePath: string,
  workspaceRoots: readonly string[] = [],
): RuleDetailResponse | null {
  if (!rulePath || !isAbsolute(rulePath)) return null;
  let targetReal: string;
  try {
    targetReal = realpathSync(rulePath);
  } catch {
    return null;
  }

  // Strict allowlist: only read files discovered by getLocalConfigRef
  const ref = getLocalConfigRef(workspaceRoots);
  const matched = ref.rules.find((r) => {
    try {
      return realpathSync(r.path) === targetReal;
    } catch {
      return r.path === rulePath;
    }
  });
  if (!matched) return null;

  try {
    const st = statSync(targetReal);
    if (!st.isFile()) return null;
    const truncatedDisplay = st.size > MAX_DISPLAY_BYTES;
    const fd = openSync(targetReal, 'r');
    let content = '';
    try {
      const len = Math.min(st.size, MAX_DISPLAY_BYTES);
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = readSync(fd, buf, 0, len, 0);
      content = buf.toString('utf-8', 0, bytesRead);
    } finally {
      closeSync(fd);
    }
    return {
      found: true,
      path: matched.path,
      label: matched.label,
      scope: matched.scope,
      uri: matched.uri,
      bytes: st.size,
      estTokens: matched.estTokens,
      content,
      truncatedDisplay,
    };
  } catch {
    return null;
  }
}

interface InternalStep {
  idx: number;
  stepIndex: number;
  lineIndex: number;
  type: string;
  source: string;
  status: string;
  createdAt: string;
  time: number;
  turn: number;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  promptTokens: number;
  estTokens: number;
  rawThinkingTokens: number;
  rawAnswerTokens: number;
  rawCallTokens: number;
  chars: number;
  mediaCount: number;
  hasThinking: boolean;
  hasError: boolean;
  cat: ContextCategory;
  label: string;
  toolName: string;
  skillName: string;
  mcpServer: string;
  form: string;
  matchedTool: NormalizedToolCall | null;
  calls: NormalizedToolCall[];
  assistantKind?: AssistantKind;
  preview: string;
  tokens: number;
  pendingInNextPrompt: boolean;
  inActiveWindow: boolean;
  gone?: number;
  rawContent: string;
  rawError: string;
  toolTiming: { startMs: number; endMs: number; durationMs: number } | null;
}

function mergeBusyIntervals(intervals: Array<[number, number]>): number {
  if (intervals.length === 0) return 0;
  const sorted = intervals
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .sort((x, y) => x[0] - y[0]);
  if (sorted.length === 0) return 0;
  let total = 0;
  let [curS, curE] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s <= curE) {
      if (e > curE) curE = e;
    } else {
      total += curE - curS;
      curS = s;
      curE = e;
    }
  }
  total += curE - curS;
  return total;
}

export function buildContextSnapshot(
  rawStepsInput: Array<RawStepRecord | Record<string, unknown>>,
  meta: {
    conversationId?: string;
    sourceFile?: string;
    etag?: string;
    title?: string;
    running?: boolean;
    project?: string;
    includeLocalConfig?: boolean;
  } = {},
): SessionSnapshot {
  const {
    conversationId = '',
    sourceFile = 'transcript_full.jsonl',
    etag = '',
    title = '',
    running = false,
    project,
    includeLocalConfig = true,
  } = meta;

  const steps: InternalStep[] = [];
  let pendingCalls: NormalizedToolCall[] = [];
  let pendingIdx = 0;
  let currentTurn = 0;

  // Pass 1: Normalize all steps and pair GENERIC results with preceding PLANNER_RESPONSE.tool_calls
  for (let i = 0; i < rawStepsInput.length; i++) {
    const entry = rawStepsInput[i];
    const isWrapped = 'obj' in entry && entry.obj && typeof entry.obj === 'object' && 'offsetEntry' in entry;
    const raw = (isWrapped ? (entry as RawStepRecord).obj : entry) as Record<string, unknown>;
    const offsetEntry: OffsetEntry = isWrapped
      ? (entry as RawStepRecord).offsetEntry
      : {
          stepIndex: Number.isFinite(raw.step_index) ? Math.floor(Number(raw.step_index)) : i,
          lineIndex: i,
          start: 0,
          length: 0,
        };

    const type = String(raw.type || '');
    const source = String(raw.source || '');
    const status = String(raw.status || '');
    const createdAt = typeof raw.created_at === 'string' ? raw.created_at : '';
    const parsedTime = createdAt ? Date.parse(createdAt) : 0;
    const time = Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : 0;
    const stepIndex = Number.isFinite(raw.step_index) ? Math.floor(Number(raw.step_index)) : offsetEntry.stepIndex;

    if (type === 'USER_INPUT') {
      currentTurn++;
    }
    const turn = Math.max(1, currentTurn || (type === 'PLANNER_RESPONSE' ? 1 : 0));

    let calls: NormalizedToolCall[] = [];
    let matchedTool: NormalizedToolCall | null = null;
    let label = type;
    let preview = '';
    let cat: ContextCategory = 'inject';
    let skillName = '';
    let mcpServer = '';
    let form = '';
    let assistantKind: AssistantKind | undefined;

    const contentStr = typeof raw.content === 'string' ? raw.content : '';
    const thinkingStr = typeof raw.thinking === 'string' ? raw.thinking : '';
    const errorStr = typeof raw.error === 'string' ? raw.error : '';

    let rawThinkingTokens = 0;
    let rawAnswerTokens = 0;
    let rawCallTokens = 0;
    const mediaCount = Array.isArray(raw.media) ? raw.media.length : 0;
    const mediaTokens = mediaCount * 258;

    if (type === 'USER_INPUT') {
      pendingCalls = [];
      pendingIdx = 0;
      cat = 'user';
      label = 'User Message';
      preview = extractUserPreview(contentStr);
    } else if (type === 'PLANNER_RESPONSE') {
      cat = 'assistant';
      calls = parseToolCalls(raw.tool_calls).map((tc) => ({
        name: String(tc?.name || ''),
        args: normalizeArgs(tc?.args),
        label: describeToolCall(tc),
      }));
      pendingCalls = calls;
      pendingIdx = 0;
      rawThinkingTokens = estimateTextTokens(thinkingStr);
      rawAnswerTokens = estimateTextTokens(contentStr);
      rawCallTokens = calls.length > 0 ? estimateTextTokens(JSON.stringify(calls)) : 0;
      assistantKind = calls.length > 0 ? 'tool' : rawAnswerTokens > 0 ? 'answer' : 'thinking';

      const toolSummary =
        calls.length > 0
          ? `${calls.length} tool${calls.length > 1 ? 's' : ''} (${calls.slice(0, 3).map((c) => c.name).join(', ')}${calls.length > 3 ? ', …' : ''})`
          : 'Final Reply';
      label = `Model · ${toolSummary}`;
      preview = oneLine(contentStr || thinkingStr || calls.map((c) => c.label).join(' · '), 240);
    } else if (type === 'GENERIC') {
      if (pendingIdx < pendingCalls.length) {
        matchedTool = pendingCalls[pendingIdx++];
      }
      cat = 'tool';
      const tName = matchedTool?.name || '';
      const tArgs = matchedTool?.args || {};

      // Isolate skill loads into first-class 'skill' category (matching dsh-context!)
      if (tName === 'read_file' || tName === 'view_file') {
        const fPath = String(tArgs.Path || tArgs.AbsolutePath || tArgs.TargetFile || tArgs.path || '');
        const skillMatch = fPath.match(SKILL_PATH_RE);
        if (skillMatch) {
          cat = 'skill';
          skillName = skillMatch[1];
        }
      }

      if (tName === 'call_mcp_tool') {
        mcpServer = String(tArgs.ServerName || 'mcp');
      } else if (tName.startsWith('mcp_')) {
        const parts = tName.slice(4).split('_');
        mcpServer = parts[0] || 'mcp';
      }

      label = skillName ? `skill:${skillName}` : matchedTool ? matchedTool.label : 'Tool Result';
      preview = oneLine(errorStr || contentStr, 240);
    } else if (type === 'CHECKPOINT') {
      pendingCalls = [];
      pendingIdx = 0;
      cat = 'checkpoint';
      label = 'Compaction Checkpoint';
      preview = oneLine(contentStr, 240);
    } else if (type === 'EPHEMERAL_MESSAGE') {
      cat = 'inject';
      form = 'ephemeral';
      label = source ? `Injected · ${source}` : 'Ephemeral Injection';
      preview = oneLine(contentStr, 240);
    } else if (type === 'SYSTEM_MESSAGE') {
      cat = 'inject';
      form = /subagent|task id/i.test(contentStr) ? 'runtime-notice' : 'system-message';
      label = 'System Notification';
      preview = oneLine(contentStr, 240);
    } else if (type === 'ERROR_MESSAGE') {
      cat = 'inject';
      form = 'error';
      label = 'Error Message';
      preview = oneLine(errorStr || contentStr, 240);
    } else {
      cat = 'inject';
      form = type.toLowerCase() || 'context';
      preview = oneLine(contentStr || errorStr, 240);
    }

    const inputTokens = Number(raw.input_tokens) || 0;
    const cacheReadTokens = Number(raw.cache_read_tokens) || 0;
    const outputTokens = Number(raw.output_tokens) || 0;
    const promptTokens = type === 'PLANNER_RESPONSE' ? inputTokens + cacheReadTokens : 0;

    let estTokens = 0;
    if (type === 'PLANNER_RESPONSE') {
      estTokens = rawAnswerTokens + rawCallTokens + mediaTokens;
      if (estTokens === 0 && outputTokens > 0) estTokens = 1;
    } else if (type === 'ERROR_MESSAGE') {
      estTokens = estimateTextTokens(errorStr || contentStr) + mediaTokens;
    } else {
      estTokens = estimateTextTokens(contentStr) + estimateTextTokens(errorStr) + mediaTokens;
    }

    const chars = contentStr.length + errorStr.length;
    const toolTiming = type === 'GENERIC' ? parseToolTimingFromOutput(contentStr) : null;

    steps.push({
      idx: i,
      stepIndex,
      lineIndex: offsetEntry.lineIndex,
      type,
      source,
      status,
      createdAt,
      time,
      turn,
      model: typeof raw.model === 'string' ? raw.model : '',
      inputTokens,
      cacheReadTokens,
      outputTokens,
      promptTokens,
      estTokens,
      rawThinkingTokens,
      rawAnswerTokens,
      rawCallTokens,
      chars,
      mediaCount,
      hasThinking: thinkingStr.length > 0,
      hasError: status === 'ERROR' || type === 'ERROR_MESSAGE' || Boolean(errorStr),
      cat,
      label,
      toolName: matchedTool ? matchedTool.name : '',
      skillName,
      mcpServer,
      form,
      matchedTool,
      calls,
      assistantKind,
      preview,
      tokens: 0,
      pendingInNextPrompt: false,
      inActiveWindow: false,
      rawContent: type === 'CHECKPOINT' || type === 'GENERIC' ? contentStr : '',
      rawError: errorStr,
      toolTiming,
    });
  }

  // Pass 2: Partition into compaction epochs and mark `gone` seq + `inActiveWindow`
  const cpIndices: number[] = [];
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].type === 'CHECKPOINT') cpIndices.push(i);
  }
  const lastCpIdx = cpIndices.length > 0 ? cpIndices[cpIndices.length - 1] : -1;
  const activeStartIdx = lastCpIdx >= 0 ? lastCpIdx : 0;

  interface Epoch {
    startIdx: number;
    endIdx: number; // exclusive
    cpIdx: number; // -1 if first epoch without checkpoint
    goneSeq?: number;
    baselineTokens: number;
    checkpointTokens: number;
  }

  const epochs: Epoch[] = [];
  if (cpIndices.length === 0) {
    epochs.push({
      startIdx: 0,
      endIdx: steps.length,
      cpIdx: -1,
      baselineTokens: 0,
      checkpointTokens: 0,
    });
  } else {
    if (cpIndices[0] > 0) {
      epochs.push({
        startIdx: 0,
        endIdx: cpIndices[0],
        cpIdx: -1,
        goneSeq: steps[cpIndices[0]].stepIndex,
        baselineTokens: 0,
        checkpointTokens: 0,
      });
    }
    for (let c = 0; c < cpIndices.length; c++) {
      const startIdx = cpIndices[c];
      const endIdx = c + 1 < cpIndices.length ? cpIndices[c + 1] : steps.length;
      const goneSeq = c + 1 < cpIndices.length ? steps[cpIndices[c + 1]].stepIndex : undefined;
      epochs.push({
        startIdx,
        endIdx,
        cpIdx: startIdx,
        goneSeq,
        baselineTokens: 0,
        checkpointTokens: 0,
      });
    }
  }

  for (const ep of epochs) {
    const isActive = ep.startIdx === activeStartIdx;
    for (let i = ep.startIdx; i < ep.endIdx; i++) {
      steps[i].inActiveWindow = isActive;
      if (ep.goneSeq !== undefined) {
        steps[i].gone = ep.goneSeq;
      }
    }
  }

  // Build Checkpoints metadata
  const checkpoints: CheckpointRecord[] = [];
  for (const cpIdx of cpIndices) {
    const s = steps[cpIdx];
    let beforeTokens = s.inputTokens + s.cacheReadTokens;
    if (beforeTokens === 0) {
      for (let j = cpIdx - 1; j >= 0; j--) {
        if (steps[j].type === 'PLANNER_RESPONSE' && steps[j].promptTokens > 0) {
          beforeTokens = steps[j].promptTokens;
          break;
        }
      }
    }
    let nextPlanner: InternalStep | null = null;
    for (let j = cpIdx + 1; j < steps.length; j++) {
      if (steps[j].type === 'PLANNER_RESPONSE' && steps[j].promptTokens > 0) {
        nextPlanner = steps[j];
        break;
      }
    }
    const summaryTokens = s.outputTokens > 0 ? s.outputTokens : estimateTextTokens(s.rawContent);
    const afterTokens = nextPlanner ? nextPlanner.promptTokens : 0;
    const savedTokens = beforeTokens > 0 && afterTokens > 0 ? Math.max(0, beforeTokens - afterTokens) : 0;
    checkpoints.push({
      stepIndex: s.stepIndex,
      createdAt: s.createdAt,
      time: s.time,
      beforeTokens,
      summaryTokens,
      afterTokens,
      savedTokens,
      preview: oneLine(s.rawContent, 300),
      isActive: cpIdx === lastCpIdx,
    });
  }

  // Pass 3: Per-epoch interval-anchored token attribution + per-request exact breakdown
  const reqBreakdownByIdx = new Map<number, CategoryBreakdownMap>();
  let hasPendingTail = false;
  let pendingTailEstTokens = 0;
  let currentPromptTokens = 0;
  let activeCurrentBreakdown = emptyBreakdown();

  for (const ep of epochs) {
    const isActive = ep.startIdx === activeStartIdx;
    const epPlanners: InternalStep[] = [];
    for (let i = ep.startIdx; i < ep.endIdx; i++) {
      if (steps[i].type === 'PLANNER_RESPONSE' && steps[i].promptTokens > 0) {
        epPlanners.push(steps[i]);
      }
    }

    if (epPlanners.length === 0) {
      if (isActive) {
        for (let i = ep.startIdx; i < ep.endIdx; i++) {
          if (steps[i].type !== 'CHECKPOINT') {
            steps[i].pendingInNextPrompt = true;
            pendingTailEstTokens += steps[i].estTokens;
          }
        }
        hasPendingTail = pendingTailEstTokens > 0 || ep.endIdx > ep.startIdx;
      }
      continue;
    }

    const firstP = epPlanners[0];
    const latestP = epPlanners[epPlanners.length - 1];

    let preStart = ep.startIdx;
    if (ep.cpIdx >= 0) {
      const cpStep = steps[ep.cpIdx];
      const rawCpTok = cpStep.outputTokens > 0 ? cpStep.outputTokens : estimateTextTokens(cpStep.rawContent);
      ep.checkpointTokens = Math.min(rawCpTok, firstP.promptTokens);
      cpStep.tokens = ep.checkpointTokens;
      preStart = ep.cpIdx + 1;
    }

    const preSteps: InternalStep[] = [];
    for (let i = preStart; i < firstP.idx; i++) {
      if (steps[i].type !== 'CHECKPOINT') preSteps.push(steps[i]);
    }
    const preBudget = Math.max(0, firstP.promptTokens - ep.checkpointTokens);
    const preRawSum = preSteps.reduce((acc, s) => acc + s.estTokens, 0);
    if (preRawSum <= preBudget) {
      for (const s of preSteps) s.tokens = s.estTokens;
      ep.baselineTokens = preBudget - preRawSum;
    } else {
      const alloc = distributeInteger(
        preBudget,
        preSteps.map((s) => Math.max(1, s.estTokens)),
      );
      for (let k = 0; k < preSteps.length; k++) preSteps[k].tokens = alloc[k];
      ep.baselineTokens = 0;
    }

    // Interval attribution between consecutive tokenized planners within epoch
    for (let k = 0; k < epPlanners.length - 1; k++) {
      const prevP = epPlanners[k];
      const currP = epPlanners[k + 1];
      const intervalSteps = steps.slice(prevP.idx, currP.idx);
      const sameModel = (prevP.model || '') === (currP.model || '');
      if (!sameModel) {
        for (const st of intervalSteps) st.tokens = st.estTokens;
        continue;
      }
      const delta = currP.promptTokens - prevP.promptTokens;
      if (delta > 0 && intervalSteps.length > 0) {
        const alloc = distributeInteger(
          delta,
          intervalSteps.map((s) => Math.max(1, s.estTokens)),
        );
        for (let m = 0; m < intervalSteps.length; m++) {
          intervalSteps[m].tokens = alloc[m];
        }
      }
    }

    // Tail of active epoch after latest planner
    if (isActive) {
      currentPromptTokens = latestP.promptTokens;
      for (let i = latestP.idx; i < ep.endIdx; i++) {
        steps[i].tokens = 0;
        steps[i].pendingInNextPrompt = true;
        pendingTailEstTokens += steps[i].estTokens;
      }
      hasPendingTail = ep.endIdx - 1 > latestP.idx;
    } else {
      // Historical epoch tail steps before next compaction keep raw estimates
      for (let i = latestP.idx; i < ep.endIdx; i++) {
        steps[i].tokens = steps[i].estTokens;
      }
    }

    // Compute strictly conserved 7-category breakdown AT EACH planner in this epoch
    for (const p of epPlanners) {
      const rawCat = emptyBreakdown();
      let baseTok = ep.baselineTokens;
      let cpTok = ep.checkpointTokens;
      for (let i = ep.startIdx; i < p.idx; i++) {
        const s = steps[i];
        if (s.type === 'CHECKPOINT') continue;
        rawCat[s.cat] += s.tokens;
      }

      if (baseTok + cpTok > p.promptTokens) {
        const [bAdj, cAdj] = distributeInteger(p.promptTokens, [baseTok, cpTok]);
        baseTok = bAdj;
        cpTok = cAdj;
        rawCat.user = 0;
        rawCat.inject = 0;
        rawCat.skill = 0;
        rawCat.assistant = 0;
        rawCat.tool = 0;
      } else {
        const targetFive = Math.max(0, p.promptTokens - baseTok - cpTok);
        const actualFive = rawCat.user + rawCat.inject + rawCat.skill + rawCat.assistant + rawCat.tool;
        if (actualFive !== targetFive) {
          const [uA, iA, sA, aA, tA] = distributeInteger(targetFive, [
            rawCat.user,
            rawCat.inject,
            rawCat.skill,
            rawCat.assistant,
            rawCat.tool,
          ]);
          rawCat.user = uA;
          rawCat.inject = iA;
          rawCat.skill = sA;
          rawCat.assistant = aA;
          rawCat.tool = tA;
        }
      }

      const bd: CategoryBreakdownMap = {
        system: baseTok,
        checkpoint: cpTok,
        user: rawCat.user,
        inject: rawCat.inject,
        skill: rawCat.skill,
        assistant: rawCat.assistant,
        tool: rawCat.tool,
      };
      reqBreakdownByIdx.set(p.idx, bd);
      if (isActive && p === latestP) {
        activeCurrentBreakdown = bd;
      }
    }
  }

  // Pass 4: Build Requests (Timeline), Multi-Model Aggregates, Timing Spans, Events, Milestones, FileOps, Commands
  const requests: RequestRecord[] = [];
  const events: ContextEventRecord[] = [];
  const milestones: MilestoneRecord[] = [];
  const fileOps: FileOpRecord[] = [];
  const commands: CommandRecord[] = [];
  const timingSpans: TimingSpan[] = [];
  const modelAgg = new Map<string, ModelAggregate>();

  let prevPromptAny = 0;
  let prevTurnModel = '';
  const lastPromptByModel = new Map<string, number>();

  let globalStepCounter = 0;
  const turnStepCounters = new Map<number, number>();
  let postCheckpointPending = false;

  let sessionInputTokens = 0;
  let sessionCacheReadTokens = 0;
  let activeInputTokens = 0;
  let activeCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let modelSwitches = 0;
  let activeModelSwitches = 0;
  let switchColdPrefillTokensTotal = 0;
  let activeSwitchColdPrefillTokensTotal = 0;

  let generatedReasoning = 0;
  let generatedAnswerTokens = 0;
  let generatedCallTokens = 0;

  let totalLlmMs = 0;
  let totalToolBusyMs = 0;
  let totalOverheadMs = 0;
  let totalIdleCarvedMs = 0;

  // Map each step index to the turn/step number of its owning request
  const stepToTurnStep = new Map<number, { turn: number; step: number }>();

  let lastActivityMs = steps.find((s) => s.time > 0)?.time || 0;
  let lastPlannerIdx = -1;

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];

    if (s.type === 'CHECKPOINT') {
      const cp = checkpoints.find((c) => c.stepIndex === s.stepIndex);
      events.push({
        id: `ev-cp-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: s.turn,
        step: turnStepCounters.get(s.turn) || 0,
        kind: 'compaction',
        label: cp && cp.savedTokens > 0 ? `Context compacted (saved ${cp.savedTokens.toLocaleString()} tok)` : 'Context compacted',
        detail: cp?.preview,
        tokensDelta: cp && cp.savedTokens > 0 ? -cp.savedTokens : undefined,
        beforeTokens: cp?.beforeTokens,
        afterTokens: cp?.afterTokens,
        inActiveWindow: s.inActiveWindow,
      });
      milestones.push({
        id: `ms-cp-${s.stepIndex}`,
        seq: s.stepIndex,
        turn: s.turn,
        kind: 'compaction',
        anchor: 'boundary',
        label: 'Compaction',
        detail: cp && cp.savedTokens > 0 ? `Saved ${cp.savedTokens.toLocaleString()} tok` : 'Compaction checkpoint',
        value: cp?.savedTokens,
      });
      prevPromptAny = 0;
      prevTurnModel = '';
      lastPromptByModel.clear();
      postCheckpointPending = true;
      continue;
    }

    if (s.cat === 'inject') {
      events.push({
        id: `ev-inj-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: s.turn,
        step: turnStepCounters.get(s.turn) || 0,
        kind: s.type === 'ERROR_MESSAGE' ? 'error' : 'inject',
        label: s.label,
        detail: s.preview,
        tokensDelta: s.tokens || s.estTokens,
        inActiveWindow: s.inActiveWindow,
      });
    }

    if (s.type !== 'PLANNER_RESPONSE' || s.promptTokens <= 0) continue;

    globalStepCounter++;
    const stepInTurn = (turnStepCounters.get(s.turn) || 0) + 1;
    turnStepCounters.set(s.turn, stepInTurn);
    stepToTurnStep.set(s.stepIndex, { turn: s.turn, step: stepInTurn });

    totalOutputTokens += s.outputTokens;
    const rawOutSum = s.rawThinkingTokens + s.rawAnswerTokens + s.rawCallTokens;
    if (s.outputTokens > 0 && rawOutSum > 0) {
      const [tG, aG, cG] = distributeInteger(s.outputTokens, [
        s.rawThinkingTokens,
        s.rawAnswerTokens,
        s.rawCallTokens,
      ]);
      generatedReasoning += tG;
      generatedAnswerTokens += aG;
      generatedCallTokens += cG;
    } else if (s.outputTokens > 0) {
      generatedAnswerTokens += s.outputTokens;
    }

    const isPostCheckpoint = postCheckpointPending;
    postCheckpointPending = false;

    const mKey = s.model || 'unknown';
    const shortM = shortModelName(s.model);
    const deltaTokens = prevPromptAny > 0 ? s.promptTokens - prevPromptAny : s.promptTokens;
    const modelSwitched = Boolean(prevTurnModel && mKey !== prevTurnModel);
    const prevModel = modelSwitched ? prevTurnModel : '';
    const prevShortModel = modelSwitched ? shortModelName(prevTurnModel) : '';
    const prevOwnPrompt = lastPromptByModel.get(mKey) || 0;
    const sameModelDeltaTokens = prevOwnPrompt > 0 ? s.promptTokens - prevOwnPrompt : null;
    const expectedCacheBase = prevOwnPrompt > 0 ? prevOwnPrompt : modelSwitched ? prevPromptAny : 0;
    const coldPrefillTokens =
      expectedCacheBase > 0 ? Math.min(s.inputTokens, Math.max(0, expectedCacheBase - s.cacheReadTokens)) : 0;
    const switchColdPrefillTokens = modelSwitched ? coldPrefillTokens : 0;
    const turnCacheHitRate = s.promptTokens > 0 ? s.cacheReadTokens / s.promptTokens : 0;

    prevTurnModel = mKey;
    prevPromptAny = s.promptTokens;
    lastPromptByModel.set(mKey, s.promptTokens);

    sessionInputTokens += s.inputTokens;
    sessionCacheReadTokens += s.cacheReadTokens;
    if (s.inActiveWindow) {
      activeInputTokens += s.inputTokens;
      activeCacheReadTokens += s.cacheReadTokens;
    }
    if (modelSwitched) {
      modelSwitches++;
      switchColdPrefillTokensTotal += switchColdPrefillTokens;
      if (s.inActiveWindow) {
        activeModelSwitches++;
        activeSwitchColdPrefillTokensTotal += switchColdPrefillTokens;
      }
      events.push({
        id: `ev-model-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: s.turn,
        step: stepInTurn,
        kind: 'model',
        label: `Model switched: ${prevShortModel} -> ${shortM}`,
        detail:
          switchColdPrefillTokens > 0
            ? `Cold prefill ~${switchColdPrefillTokens.toLocaleString()} tok`
            : undefined,
        tokensDelta: deltaTokens,
        coldPrefill: switchColdPrefillTokens,
        inActiveWindow: s.inActiveWindow,
      });
      milestones.push({
        id: `ms-model-${s.stepIndex}`,
        seq: s.stepIndex,
        turn: s.turn,
        kind: 'model',
        anchor: 'boundary',
        label: `${prevShortModel} -> ${shortM}`,
        detail: switchColdPrefillTokens > 0 ? `Cold prefill ~${switchColdPrefillTokens.toLocaleString()} tok` : 'Model switch',
      });
    } else if (!isPostCheckpoint && globalStepCounter > 1 && deltaTokens >= 20_000) {
      events.push({
        id: `ev-spike-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: s.turn,
        step: stepInTurn,
        kind: 'spike',
        label: `Context spike +${deltaTokens.toLocaleString()} tok`,
        detail: s.preview,
        tokensDelta: deltaTokens,
        inActiveWindow: s.inActiveWindow,
      });
    }

    let agg = modelAgg.get(mKey);
    if (!agg) {
      agg = {
        model: s.model || 'unknown',
        shortName: shortM,
        turns: 0,
        activeTurns: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        totalPromptTokens: 0,
        cacheHitRate: 0,
        activeInputTokens: 0,
        activeCacheReadTokens: 0,
        activeCacheHitRate: 0,
        latestPromptTokens: 0,
        latestCacheHitRate: 0,
        outputTokens: 0,
        switchInCount: 0,
        switchColdPrefillTokens: 0,
      };
      modelAgg.set(mKey, agg);
    }
    agg.turns += 1;
    agg.inputTokens += s.inputTokens;
    agg.cacheReadTokens += s.cacheReadTokens;
    agg.totalPromptTokens += s.promptTokens;
    agg.outputTokens += s.outputTokens;
    agg.latestPromptTokens = s.promptTokens;
    agg.latestCacheHitRate = turnCacheHitRate;
    if (s.inActiveWindow) {
      agg.activeTurns += 1;
      agg.activeInputTokens += s.inputTokens;
      agg.activeCacheReadTokens += s.cacheReadTokens;
    }
    if (modelSwitched) {
      agg.switchInCount += 1;
      agg.switchColdPrefillTokens += switchColdPrefillTokens;
    }

    // Timing for this planner request + its following tool batch
    let stepStartMs = s.time;
    if (i > 0) {
      for (let j = i - 1; j >= Math.max(0, lastPlannerIdx); j--) {
        const prevT = steps[j].toolTiming?.endMs || steps[j].time;
        if (prevT > 0) {
          if (s.time > 0 && s.time - prevT >= IDLE_GAP_MS) {
            totalIdleCarvedMs += s.time - prevT;
            stepStartMs = s.time;
          } else {
            stepStartMs = prevT;
          }
          break;
        }
      }
    }

    // Collect paired GENERIC steps immediately following this planner
    const toolIntervals: Array<[number, number]> = [];
    let batchHasError = s.hasError;
    let earliestToolStart = Infinity;
    let latestToolEnd = 0;

    for (let j = i + 1; j < steps.length; j++) {
      const next = steps[j];
      if (next.type === 'PLANNER_RESPONSE' || next.type === 'USER_INPUT' || next.type === 'CHECKPOINT') break;
      stepToTurnStep.set(next.stepIndex, { turn: s.turn, step: stepInTurn });
      if (next.type === 'GENERIC') {
        if (next.hasError) batchHasError = true;
        if (next.toolTiming) {
          toolIntervals.push([next.toolTiming.startMs, next.toolTiming.endMs]);
          if (next.toolTiming.startMs < earliestToolStart) earliestToolStart = next.toolTiming.startMs;
          if (next.toolTiming.endMs > latestToolEnd) latestToolEnd = next.toolTiming.endMs;
        } else if (next.time > 0 && s.time > 0 && next.time >= s.time && next.time - s.time < IDLE_GAP_MS) {
          toolIntervals.push([s.time, next.time]);
          if (s.time < earliestToolStart) earliestToolStart = s.time;
          if (next.time > latestToolEnd) latestToolEnd = next.time;
        }
      }
    }

    // Determine LLM generation duration: from stepStartMs to earliestToolStart (if tools ran) or s.time -> next non-idle event
    let llmMs = 0;
    if (s.time > 0) {
      const llmEnd = Number.isFinite(earliestToolStart) && earliestToolStart >= s.time ? earliestToolStart : s.time;
      const rawLlm = llmEnd - stepStartMs;
      if (rawLlm > 0 && rawLlm < IDLE_GAP_MS) {
        llmMs = rawLlm;
      } else if (s.outputTokens > 0) {
        // Fallback when planner & preceding step share identical second timestamp
        llmMs = Math.max(200, Math.min(2000, Math.round(s.outputTokens * 12)));
      }
    }
    const toolBusyMs = mergeBusyIntervals(toolIntervals);
    const activeEnd = Math.max(s.time, latestToolEnd, stepStartMs + llmMs);
    const spanWall = s.time > 0 ? Math.max(0, activeEnd - stepStartMs) : llmMs + toolBusyMs;
    const overheadMs = spanWall < IDLE_GAP_MS ? Math.max(0, spanWall - llmMs - toolBusyMs) : 0;
    const activeMs = llmMs + toolBusyMs + overheadMs;
    const tps = llmMs > 0 && s.outputTokens > 0 ? Math.round((s.outputTokens / (llmMs / 1000)) * 10) / 10 : 0;

    totalLlmMs += llmMs;
    totalToolBusyMs += toolBusyMs;
    totalOverheadMs += overheadMs;
    if (activeEnd > lastActivityMs) lastActivityMs = activeEnd;

    if (llmMs > 0) {
      timingSpans.push({
        kind: 'llm',
        startMs: stepStartMs,
        durMs: llmMs,
        seq: s.stepIndex,
        label: `T${s.turn} S${stepInTurn} · ${shortM}`,
      });
    }
    if (toolBusyMs > 0) {
      timingSpans.push({
        kind: 'tools',
        startMs: Number.isFinite(earliestToolStart) ? earliestToolStart : stepStartMs + llmMs,
        durMs: toolBusyMs,
        seq: s.stepIndex,
        label: `T${s.turn} S${stepInTurn} · Tools`,
      });
    }
    if (overheadMs >= 50) {
      timingSpans.push({
        kind: 'other',
        startMs: activeEnd - overheadMs,
        durMs: overheadMs,
        seq: s.stepIndex,
        label: `T${s.turn} S${stepInTurn} · Overhead`,
      });
    }

    // Build 3-line Step Brief (Turn Opener, In inputs since previous planner, Response)
    let opener: StepBrief['opener'];
    for (let j = i - 1; j >= 0; j--) {
      if (steps[j].type === 'USER_INPUT' && steps[j].turn === s.turn) {
        opener = {
          seq: steps[j].stepIndex,
          text: steps[j].preview || steps[j].label,
          tokens: steps[j].tokens || steps[j].estTokens,
        };
        break;
      }
      if (steps[j].turn < s.turn) break;
    }

    const inputs: StepBrief['inputs'] = [];
    if (lastPlannerIdx >= 0) {
      for (let j = lastPlannerIdx + 1; j < i; j++) {
        const st = steps[j];
        if (st.type === 'USER_INPUT' && opener && st.stepIndex === opener.seq) continue;
        if (st.type === 'CHECKPOINT') continue;
        inputs.push({
          seq: st.stepIndex,
          cat: st.cat,
          label: st.label,
          tool: st.toolName || undefined,
          err: st.hasError || undefined,
          tokens: st.tokens || st.estTokens,
        });
      }
    }

    const response: StepBrief['response'] = {
      seq: s.stepIndex,
      text: s.preview || s.label,
      calls: s.calls.map((c) => c.name),
      tokens: s.outputTokens || s.tokens || s.estTokens,
      err: batchHasError || undefined,
    };

    const bd = reqBreakdownByIdx.get(s.idx) || emptyBreakdown();
    requests.push({
      seq: s.stepIndex,
      turn: s.turn,
      step: stepInTurn,
      globalStep: globalStepCounter,
      time: s.time,
      createdAt: s.createdAt,
      model: s.model,
      shortModel: shortM,
      system: bd.system,
      checkpoint: bd.checkpoint,
      user: bd.user,
      inject: bd.inject,
      skill: bd.skill,
      assistant: bd.assistant,
      tool: bd.tool,
      total: s.promptTokens,
      inputTokens: s.inputTokens,
      cacheReadTokens: s.cacheReadTokens,
      outputTokens: s.outputTokens,
      cacheHitRate: turnCacheHitRate,
      deltaTokens,
      modelSwitched,
      prevModel,
      prevShortModel,
      sameModelDeltaTokens,
      coldPrefillTokens,
      switchColdPrefillTokens,
      isPostCheckpoint,
      inActiveWindow: s.inActiveWindow,
      activeMs,
      llmMs,
      toolBusyMs,
      overheadMs,
      tps,
      hasError: batchHasError,
      brief: { opener, inputs, response },
    });

    lastPlannerIdx = i;
  }

  // Pass 5: Extract FileOps, Commands, Tallies, Subagents, Skill/Agent/Error events
  const toolGroups = new Map<string, TallyItem>();
  const cmdGroups = new Map<string, TallyItem>();
  const skillGroups = new Map<string, TallyItem>();
  const mcpGroups = new Map<string, TallyItem>();
  const subagents: SubagentRef[] = [];

  let humanInputs = 0;
  let answers = 0;
  let errorCount = 0;
  let liveReasoning = 0;
  let liveAnswerTokens = 0;
  let liveCallTokens = 0;

  for (const s of steps) {
    if (s.type === 'USER_INPUT') humanInputs++;
    if (s.type === 'PLANNER_RESPONSE') {
      if (s.assistantKind === 'answer') answers++;
      if (s.inActiveWindow && !s.pendingInNextPrompt) {
        const rawSum = s.rawThinkingTokens + s.rawAnswerTokens + s.rawCallTokens;
        if (s.tokens > 0 && rawSum > 0) {
          const [tL, aL, cL] = distributeInteger(s.tokens, [
            s.rawThinkingTokens,
            s.rawAnswerTokens,
            s.rawCallTokens,
          ]);
          liveReasoning += tL;
          liveAnswerTokens += aL;
          liveCallTokens += cL;
        } else {
          liveAnswerTokens += s.tokens;
        }
      }
    }
    if (s.hasError) errorCount++;

    if (s.type !== 'GENERIC') continue;
    const tc = s.matchedTool;
    const tName = tc?.name || 'tool';
    const ts = stepToTurnStep.get(s.stepIndex) || { turn: s.turn, step: 0 };

    // Tool tally (full session)
    const tg = toolGroups.get(tName) || {
      name: tName,
      count: 0,
      tokens: 0,
      errors: 0,
      lastTime: s.time,
      mcpServer: s.mcpServer || undefined,
    };
    tg.count += 1;
    tg.tokens += s.tokens || s.estTokens;
    if (s.hasError) tg.errors = (tg.errors || 0) + 1;
    tg.lastTime = Math.max(tg.lastTime || 0, s.time);
    toolGroups.set(tName, tg);

    if (s.skillName) {
      const sg = skillGroups.get(s.skillName) || {
        name: s.skillName,
        count: 0,
        tokens: 0,
        path: String(tc?.args?.Path || tc?.args?.AbsolutePath || ''),
        lastTime: s.time,
      };
      sg.count += 1;
      sg.tokens += s.tokens || s.estTokens;
      sg.lastTime = Math.max(sg.lastTime || 0, s.time);
      skillGroups.set(s.skillName, sg);

      events.push({
        id: `ev-skill-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: ts.turn,
        step: ts.step,
        kind: 'skill',
        label: `Skill loaded: ${s.skillName}`,
        detail: sg.path,
        tokensDelta: s.tokens || s.estTokens,
        inActiveWindow: s.inActiveWindow,
      });
      milestones.push({
        id: `ms-skill-${s.stepIndex}`,
        seq: s.stepIndex,
        turn: ts.turn,
        kind: 'skill',
        anchor: 'boundary',
        label: `Skill: ${s.skillName}`,
        detail: `Loaded ${s.skillName}`,
      });
    }

    if (s.mcpServer) {
      const mKey =
        tName === 'call_mcp_tool'
          ? `${tc?.args?.ServerName || 'mcp'}/${tc?.args?.ToolName || 'tool'}`
          : tName;
      const mg = mcpGroups.get(mKey) || { name: mKey, count: 0, tokens: 0, errors: 0, mcpServer: s.mcpServer };
      mg.count += 1;
      mg.tokens += s.tokens || s.estTokens;
      if (s.hasError) mg.errors = (mg.errors || 0) + 1;
      mcpGroups.set(mKey, mg);
    }

    if (tc) {
      // File ops
      const fOps = extractFileOps({
        seq: s.stepIndex,
        turn: ts.turn,
        step: ts.step,
        time: s.time,
        toolName: tName,
        args: tc.args,
        err: s.hasError,
        tokens: s.tokens || s.estTokens,
        inActiveWindow: s.inActiveWindow,
      });
      for (const op of fOps) fileOps.push(op);

      // Commands
      const cmds = extractCommandRecords({
        seq: s.stepIndex,
        turn: ts.turn,
        step: ts.step,
        time: s.time,
        toolName: tName,
        args: tc.args,
        output: s.rawContent,
        error: s.rawError,
        status: s.status,
        tokens: s.tokens || s.estTokens,
        chars: s.chars,
        inActiveWindow: s.inActiveWindow,
      });
      for (const c of cmds) {
        commands.push(c);
        const cg = cmdGroups.get(c.program) || { name: c.program, count: 0, tokens: 0, errors: 0, lastTime: s.time };
        cg.count += 1;
        cg.tokens += c.tokens;
        if (c.status === 'failed' || c.status === 'killed') cg.errors = (cg.errors || 0) + 1;
        cg.lastTime = Math.max(cg.lastTime || 0, s.time);
        cmdGroups.set(c.program, cg);
      }

      // Subagents
      if (tName === 'invoke_subagent') {
        const uuidMatch = (s.rawContent || s.preview || '').match(UUID_RE);
        const subId = uuidMatch ? uuidMatch[0] : '';
        const role = String(tc.args.Role || tc.args.TypeName || 'Subagent');
        const rawPromptVal = tc.args.Prompt;
        const rawPromptStr =
          typeof rawPromptVal === 'string'
            ? rawPromptVal.trim()
            : rawPromptVal && typeof rawPromptVal === 'object'
              ? JSON.stringify(rawPromptVal, null, 2)
              : '';
        const clippedPrompt =
          rawPromptStr.length > 4000 ? `${rawPromptStr.slice(0, 4000)}\n…` : rawPromptStr;
        subagents.push({
          stepIndex: s.stepIndex,
          role,
          typeName: String(tc.args.TypeName || ''),
          model: String(tc.args.Model || 'inherit'),
          conversationId: subId,
          ...(clippedPrompt ? { prompt: clippedPrompt } : {}),
          tokens: s.tokens || s.estTokens,
          status: s.status,
          time: s.time,
        });
        events.push({
          id: `ev-agent-${s.stepIndex}`,
          seq: s.stepIndex,
          time: s.time,
          createdAt: s.createdAt,
          turn: ts.turn,
          step: ts.step,
          kind: 'agent',
          label: `Spawned subagent: ${role}`,
          detail: subId || undefined,
          tokensDelta: s.tokens || s.estTokens,
          agentId: subId || undefined,
          inActiveWindow: s.inActiveWindow,
        });
        milestones.push({
          id: `ms-spawn-${s.stepIndex}`,
          seq: s.stepIndex,
          turn: ts.turn,
          kind: 'spawn',
          anchor: 'boundary',
          label: `Subagent: ${role}`,
          detail: subId || role,
        });
      }
    }

    if (s.hasError) {
      events.push({
        id: `ev-err-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: ts.turn,
        step: ts.step,
        kind: 'error',
        label: `${s.label} failed`,
        detail: s.preview,
        tokensDelta: s.tokens || s.estTokens,
        inActiveWindow: s.inActiveWindow,
      });
    }
  }

  // Bar-anchored milestones: longest step & biggest same-model growth step
  if (requests.length >= 2) {
    let longest: RequestRecord | null = null;
    let biggestGrowth: RequestRecord | null = null;
    for (const r of requests) {
      if (r.activeMs > 0 && (!longest || r.activeMs > longest.activeMs)) longest = r;
      if (
        r.globalStep > 1 &&
        !r.isPostCheckpoint &&
        !r.modelSwitched &&
        r.deltaTokens > 0 &&
        (!biggestGrowth || r.deltaTokens > biggestGrowth.deltaTokens)
      ) {
        biggestGrowth = r;
      }
    }
    if (longest && longest.activeMs >= 5000) {
      milestones.push({
        id: `ms-longest-${longest.seq}`,
        seq: longest.seq,
        turn: longest.turn,
        kind: 'longest',
        anchor: 'bar',
        label: 'Longest step',
        detail: `T${longest.turn} S${longest.step} · ${(longest.activeMs / 1000).toFixed(1)}s`,
        value: longest.activeMs,
      });
    }
    if (biggestGrowth && biggestGrowth.deltaTokens >= 5000) {
      milestones.push({
        id: `ms-growth-${biggestGrowth.seq}`,
        seq: biggestGrowth.seq,
        turn: biggestGrowth.turn,
        kind: 'growth',
        anchor: 'bar',
        label: 'Largest growth',
        detail: `T${biggestGrowth.turn} S${biggestGrowth.step} · +${biggestGrowth.deltaTokens.toLocaleString()} tok`,
        value: biggestGrowth.deltaTokens,
      });
    }
  }

  events.sort((a, b) => b.seq - a.seq);

  const models: ModelAggregate[] = [...modelAgg.values()].map((m) => {
    const activeTotal = m.activeInputTokens + m.activeCacheReadTokens;
    return {
      ...m,
      cacheHitRate: m.totalPromptTokens > 0 ? m.cacheReadTokens / m.totalPromptTokens : 0,
      activeCacheHitRate: activeTotal > 0 ? m.activeCacheReadTokens / activeTotal : 0,
    };
  });

  const latestReq = requests.length > 0 ? requests[requests.length - 1] : null;
  const latestModel = latestReq?.model || steps.find((s) => s.model)?.model || '';
  const { contextWindow, maxOutputTokens, windowSource } = inferContextWindow(latestModel);

  const firstTime = steps.find((s) => s.time > 0)?.time || 0;
  const lastTime = [...steps].reverse().find((s) => s.time > 0)?.time || firstTime;
  const wallMs = firstTime > 0 && lastTime >= firstTime ? lastTime - firstTime : totalLlmMs + totalToolBusyMs;
  const activeMs = totalLlmMs + totalToolBusyMs + totalOverheadMs;
  const overallTps = totalLlmMs > 0 && totalOutputTokens > 0 ? Math.round((totalOutputTokens / (totalLlmMs / 1000)) * 10) / 10 : 0;

  const sessionTotalPromptTokens = sessionInputTokens + sessionCacheReadTokens;
  const sessionCacheHitRate = sessionTotalPromptTokens > 0 ? sessionCacheReadTokens / sessionTotalPromptTokens : 0;
  const activeTotalPromptTokens = activeInputTokens + activeCacheReadTokens;
  const activeCacheHitRate = activeTotalPromptTokens > 0 ? activeCacheReadTokens / activeTotalPromptTokens : 0;
  const latestCacheHitRate = latestReq ? latestReq.cacheHitRate : 0;

  const nodes: SurfaceNode[] = steps.map((s) => ({
    seq: s.stepIndex,
    lineIndex: s.lineIndex,
    type: s.type,
    cat: s.cat,
    status: s.status,
    time: s.time,
    createdAt: s.createdAt,
    turn: s.turn,
    inActiveWindow: s.inActiveWindow,
    ...(s.gone !== undefined ? { gone: s.gone } : {}),
    ...(s.pendingInNextPrompt ? { pending: true } : {}),
    tokens: s.tokens,
    estTokens: s.estTokens,
    chars: s.chars,
    label: s.label,
    preview: s.preview,
    ...(s.toolName ? { tool: s.toolName } : {}),
    ...(s.skillName ? { skill: s.skillName } : {}),
    ...(s.mcpServer ? { mcpServer: s.mcpServer } : {}),
    ...(s.form ? { form: s.form } : {}),
    ...(s.calls.length > 0 ? { calls: s.calls.map((c) => c.name), callCount: s.calls.length } : {}),
    ...(s.assistantKind ? { assistantKind: s.assistantKind } : {}),
    ...(s.rawThinkingTokens > 0 ? { reasoningTokens: s.rawThinkingTokens } : {}),
    ...(s.rawAnswerTokens > 0 ? { answerTokens: s.rawAnswerTokens } : {}),
    ...(s.rawCallTokens > 0 ? { callTokens: s.rawCallTokens } : {}),
    ...(s.hasThinking ? { hasThinking: true } : {}),
    ...(s.hasError ? { hasError: true } : {}),
    ...(s.mediaCount > 0 ? { mediaCount: s.mediaCount } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.promptTokens > 0
      ? {
          promptTokens: s.promptTokens,
          inputTokens: s.inputTokens,
          cacheReadTokens: s.cacheReadTokens,
          outputTokens: s.outputTokens,
        }
      : {}),
  }));

  let fileReads = 0;
  let fileWrites = 0;
  let fileSearches = 0;
  let fileImages = 0;
  for (const op of fileOps) {
    if (op.kind === 'read') fileReads++;
    else if (op.kind === 'write') fileWrites++;
    else if (op.kind === 'search') fileSearches++;
    else if (op.kind === 'image') fileImages++;
  }

  const toolCallsCount = [...toolGroups.values()].reduce((acc, g) => acc + g.count, 0);
  const counts: SessionCounts = {
    turns: Math.max(humanInputs, requests.length > 0 ? requests[requests.length - 1].turn : 0),
    steps: requests.length,
    totalSteps: steps.length,
    activeSteps: steps.length - activeStartIdx,
    humanInputs,
    answers,
    skills: [...skillGroups.values()].reduce((acc, g) => acc + g.count, 0),
    toolCalls: toolCallsCount,
    commands: commands.length,
    events: events.length,
    injects: events.filter((e) => e.kind === 'inject').length,
    compactions: checkpoints.length,
    modelSwitches,
    errors: errorCount,
    fileReads,
    fileWrites,
    fileSearches,
    fileImages,
  };

  const timing: TimingStatsData = {
    activeMs,
    llmMs: totalLlmMs,
    toolBusyMs: totalToolBusyMs,
    overheadMs: totalOverheadMs,
    idleCarvedMs: totalIdleCarvedMs,
    wallMs,
    outputTokens: totalOutputTokens,
    tps: overallTps,
    llmCalls: requests.length,
    toolCalls: toolCallsCount,
    spans: timingSpans,
  };

  const sortTally = (m: Map<string, TallyItem>): TallyItem[] =>
    [...m.values()].sort((a, b) => b.count - a.count || b.tokens - a.tokens || a.name.localeCompare(b.name));

  const workspaceRoots = inferWorkspaceRoots(fileOps, commands);
  const primaryWorkspaceRoot = workspaceRoots[0];
  if (project && primaryWorkspaceRoot) registerProjectName(project, primaryWorkspaceRoot, true);

  for (const cp of checkpoints) {
    if (cp.beforeTokens <= 0) continue;
    let cpModel = '';
    for (let i = requests.length - 1; i >= 0; i--) {
      if (requests[i].seq < cp.stepIndex && requests[i].model) {
        cpModel = requests[i].model;
        break;
      }
    }
    if (!cpModel && models.length <= 1) cpModel = latestModel;
    if (!cpModel) continue;
    const cpWin = inferContextWindow(cpModel).contextWindow;
    recordCompactionObservation(cpModel, `${conversationId}#${cp.stepIndex}`, cp.beforeTokens, cpWin);
  }
  const compactionInfo = resolveCompactionThreshold(latestModel, contextWindow, maxOutputTokens);

  return {
    conversationId,
    found: true,
    title,
    etag,
    sourceFile,
    updatedAt: (lastTime ? new Date(lastTime).toISOString() : new Date().toISOString()),
    summary: {
      model: latestModel,
      shortModel: shortModelName(latestModel),
      contextWindow,
      maxOutputTokens,
      windowSource,
      compactionThreshold: compactionInfo.threshold,
      compactionThresholdSource: compactionInfo.source,
      compactionThresholdSamples: compactionInfo.samples,
      currentPromptTokens,
      inputTokens: latestReq ? latestReq.inputTokens : 0,
      cacheReadTokens: latestReq ? latestReq.cacheReadTokens : 0,
      sessionInputTokens,
      sessionCacheReadTokens,
      sessionTotalPromptTokens,
      sessionCacheHitRate,
      activeInputTokens,
      activeCacheReadTokens,
      activeCacheHitRate,
      latestCacheHitRate,
      latestOutputTokens: latestReq ? latestReq.outputTokens : 0,
      totalOutputTokens,
      totalBilledTokens: sessionTotalPromptTokens + totalOutputTokens,
      isMultiModel: models.length > 1,
      modelSwitches,
      activeModelSwitches,
      switchColdPrefillTokens: switchColdPrefillTokensTotal,
      activeSwitchColdPrefillTokens: activeSwitchColdPrefillTokensTotal,
      hasPendingTail,
      pendingTailEstTokens,
      firstTimestamp: firstTime ? new Date(firstTime).toISOString() : '',
      lastTimestamp: lastTime ? new Date(lastTime).toISOString() : '',
      generatedReasoning,
      generatedAnswerTokens,
      generatedCallTokens,
      liveReasoning,
      liveAnswerTokens,
      liveCallTokens,
      running,
      project,
      workspaceRoot: primaryWorkspaceRoot,
      hasFleet: subagents.length > 0,
      subagentCount: subagents.length,
    },
    counts,
    current: activeCurrentBreakdown,
    models,
    requests,
    nodes,
    events,
    milestones,
    fileOps,
    commands,
    timing,
    checkpoints,
    toolTally: sortTally(toolGroups),
    commandTally: sortTally(cmdGroups),
    skillTally: sortTally(skillGroups),
    mcpTally: sortTally(mcpGroups),
    subagents,
    localConfigRef: includeLocalConfig ? getLocalConfigRef(workspaceRoots) : null,
    recentConversations: [],
  };
}

function setParseCache(path: string, entry: CacheEntry): void {
  parseCache.delete(path);
  parseCache.set(path, entry);
  if (parseCache.size > CACHE_MAX_ENTRIES) {
    const oldest = parseCache.keys().next().value;
    if (oldest !== undefined) parseCache.delete(oldest);
  }
}

export function analyzeConversation(
  appData: string,
  convId: string,
  options: { includeLocalConfig?: boolean; title?: string; running?: boolean; project?: string } = {},
): SessionSnapshot | null {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return null;
  const { path, sourceFile, stat } = resolved;
  const key = `${path}:${stat.mtime}:${stat.size}:${stat.ino}`;

  const hit = parseCache.get(path);
  if (hit && hit.key === key) {
    const s0 = hit.snapshot.summary;
    const latestComp = resolveCompactionThreshold(s0.model, s0.contextWindow, s0.maxOutputTokens);
    const needCfg = options.includeLocalConfig !== false && !hit.snapshot.localConfigRef;
    const needComp =
      s0.compactionThreshold !== latestComp.threshold ||
      s0.compactionThresholdSource !== latestComp.source ||
      s0.compactionThresholdSamples !== latestComp.samples;
    if (needCfg || needComp) {
      hit.snapshot = {
        ...hit.snapshot,
        summary: needComp
          ? {
              ...s0,
              compactionThreshold: latestComp.threshold,
              compactionThresholdSource: latestComp.source,
              compactionThresholdSamples: latestComp.samples,
            }
          : s0,
        ...(needCfg
          ? { localConfigRef: getLocalConfigRef(inferWorkspaceRoots(hit.snapshot.fileOps, hit.snapshot.commands)) }
          : {}),
      };
    }
    setParseCache(path, hit);
    return hit.snapshot;
  }

  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch {
    return null;
  }

  const { rawSteps, offsets } = parseTranscriptBuffer(buf);
  const etag = `${convId}|${sourceFile}|${stat.mtime}:${stat.size}:${stat.ino}`;
  const snapshot = buildContextSnapshot(rawSteps, {
    conversationId: convId,
    sourceFile,
    etag,
    title: options.title,
    running: options.running,
    project: options.project,
    includeLocalConfig: options.includeLocalConfig !== false,
  });

  const offsetMap = new Map<number, OffsetEntry>();
  for (const off of offsets) offsetMap.set(off.stepIndex, off);

  const matchedToolByStep = new Map<number, NormalizedToolCall>();
  let pending: NormalizedToolCall[] = [];
  let pIdx = 0;
  for (let i = 0; i < rawSteps.length; i++) {
    const obj = rawSteps[i].obj;
    const stIdx = offsets[i].stepIndex;
    if (obj.type === 'USER_INPUT' || obj.type === 'CHECKPOINT') {
      pending = [];
      pIdx = 0;
    } else if (obj.type === 'PLANNER_RESPONSE') {
      pending = parseToolCalls(obj.tool_calls).map((tc) => ({
        name: String(tc?.name || ''),
        args: normalizeArgs(tc?.args),
        label: describeToolCall(tc),
      }));
      pIdx = 0;
    } else if (obj.type === 'GENERIC' && pIdx < pending.length) {
      matchedToolByStep.set(stIdx, pending[pIdx++]);
    }
  }

  setParseCache(path, {
    key,
    path,
    sourceFile,
    offsets,
    offsetMap,
    matchedToolByStep,
    snapshot,
  });

  return snapshot;
}

function truncateString(str: unknown, maxBytes: number): { value: unknown; truncated: boolean } {
  if (typeof str !== 'string') return { value: str, truncated: false };
  if (str.length <= maxBytes) return { value: str, truncated: false };
  return {
    value: `${str.slice(0, maxBytes)}\n\n... [Truncated at ${maxBytes} chars for display; full file on disk]`,
    truncated: true,
  };
}

export function readStepDetail(
  transcriptPath: string,
  offsetEntry: OffsetEntry,
  maxDisplayBytes = MAX_DISPLAY_BYTES,
): { step: StepDetailResponse['step']; truncatedDisplay: boolean } | null {
  if (!transcriptPath || !offsetEntry || offsetEntry.length <= 0) return null;
  let fd: number | undefined;
  try {
    fd = openSync(transcriptPath, 'r');
    const buf = Buffer.allocUnsafe(offsetEntry.length);
    const bytesRead = readSync(fd, buf, 0, offsetEntry.length, offsetEntry.start);
    const slice = buf.subarray(0, bytesRead).toString('utf-8');
    const step = JSON.parse(slice) as Record<string, unknown>;
    let truncatedDisplay = false;

    for (const field of ['content', 'thinking', 'error']) {
      if (typeof step[field] === 'string') {
        const res = truncateString(step[field], maxDisplayBytes);
        step[field] = res.value;
        if (res.truncated) truncatedDisplay = true;
      }
    }
    if (Array.isArray(step.tool_calls)) {
      step.tool_calls = step.tool_calls.map((tc) => {
        if (!tc || typeof tc !== 'object') return tc;
        const copy = { ...(tc as Record<string, unknown>) };
        if (copy.args && typeof copy.args === 'object') {
          const nextArgs: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(copy.args as Record<string, unknown>)) {
            const unq = typeof v === 'string' ? unquote(v) : v;
            if (typeof unq === 'string') {
              const res = truncateString(unq, maxDisplayBytes);
              nextArgs[k] = res.value;
              if (res.truncated) truncatedDisplay = true;
            } else {
              nextArgs[k] = unq;
            }
          }
          copy.args = nextArgs;
        }
        return copy;
      });
    }
    return { step: step as StepDetailResponse['step'], truncatedDisplay };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function loadStepDetail(appData: string, convId: string, stepIndex: number): StepDetailResponse | null {
  const snap = analyzeConversation(appData, convId, { includeLocalConfig: false });
  if (!snap) return null;
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return null;
  const cached = parseCache.get(resolved.path);
  if (!cached) return null;
  const offsetEntry = cached.offsetMap.get(stepIndex);
  if (!offsetEntry) return null;
  const detail = readStepDetail(resolved.path, offsetEntry);
  if (!detail) return null;
  return {
    found: true,
    conversationId: convId,
    stepIndex,
    sourceFile: resolved.sourceFile,
    step: detail.step,
    matchedTool: cached.matchedToolByStep.get(stepIndex) || null,
    truncatedDisplay: detail.truncatedDisplay,
  };
}

export function peekConversationPromptSnippet(appData: string, convId: string): string {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return '';
  let fd: number | undefined;
  try {
    fd = openSync(resolved.path, 'r');
    const buf = Buffer.allocUnsafe(8192);
    const bytesRead = readSync(fd, buf, 0, 8192, 0);
    const text = buf.subarray(0, bytesRead).toString('utf-8');
    const firstNl = text.indexOf('\n');
    const firstLine = firstNl >= 0 ? text.slice(0, firstNl) : text;
    const obj = JSON.parse(firstLine) as { type?: string; content?: string };
    if (obj?.type === 'USER_INPUT') {
      return extractUserPreview(obj.content);
    }
    return '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export interface DiscoveredConversation {
  id: string;
  appData: string;
  mtime: number;
  size: number;
}

const RECENT_DIR_CACHE_TTL_MS = 6_000;
let recentDirCache: { key: string; fetchedAt: number; entries: DiscoveredConversation[] } | null = null;

export function invalidateConversationDirCache(): void {
  recentDirCache = null;
}

export function listRecentConversations(appDataDirs: readonly string[], limit = 25): DiscoveredConversation[] {
  const key = appDataDirs.join('|');
  const now = Date.now();
  if (recentDirCache && recentDirCache.key === key && now - recentDirCache.fetchedAt < RECENT_DIR_CACHE_TTL_MS) {
    return limit > 0 ? recentDirCache.entries.slice(0, limit) : recentDirCache.entries;
  }

  const entries: DiscoveredConversation[] = [];
  const seen = new Set<string>();
  for (const appData of appDataDirs) {
    const brainDir = join(appData, 'brain');
    let ids: string[] = [];
    try {
      ids = readdirSync(brainDir);
    } catch {
      continue;
    }
    for (const id of ids) {
      if (seen.has(id) || !ID_RE.test(id)) continue;
      const resolved = resolveTranscriptPath(appData, id);
      if (!resolved) continue;
      seen.add(id);
      entries.push({
        id,
        appData,
        mtime: resolved.stat.mtime,
        size: resolved.stat.size,
      });
    }
  }
  entries.sort((a, b) => b.mtime - a.mtime);
  recentDirCache = { key, fetchedAt: now, entries };
  return limit > 0 ? entries.slice(0, limit) : entries;
}
