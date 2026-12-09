import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { StepDetailResponse } from '../shared/types.ts';
import { defaultCompactionThreshold, distributeInteger } from '../shared/categories.ts';
import { ID_RE } from './conversationService.ts';

export { distributeInteger };

export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
export const MAX_DISPLAY_BYTES = 512 * 1024;

export function isUnsafeObjectKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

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

export interface DiscoveredConversation {
  id: string;
  appData: string;
  mtime: number;
  size: number;
}

export interface ResolvedTranscriptPath {
  path: string;
  sourceFile: string;
  stat: { size: number; mtime: number; ino: number };
}

const observedCompactionByModel = new Map<string, Map<string, number>>();

export function recordCompactionObservation(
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
    if (observedCompactionByModel.size > 64) {
      const oldestModel = observedCompactionByModel.keys().next().value;
      if (oldestModel !== undefined) observedCompactionByModel.delete(oldestModel);
    }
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

export function statOf(path: string): { size: number; mtime: number; ino: number } {
  try {
    const st = statSync(path);
    if (!st.isFile()) return { size: -1, mtime: 0, ino: 0 };
    return { size: st.size, mtime: st.mtimeMs, ino: st.ino };
  } catch {
    return { size: -1, mtime: 0, ino: 0 };
  }
}

export function resolveTranscriptPath(appData: string, convId: string): ResolvedTranscriptPath | null {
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
      return val;
    }
  }
  return val;
}

export function oneLine(s: unknown, maxLen = 110): string {
  const raw = String(s || '');
  const cap = Math.max(maxLen * 8, 2048);
  const head = raw.length > cap ? raw.slice(0, cap) : raw;
  const out = head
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

const RAW_TEXT_ARG_KEYS = new Set([
  'Content',
  'CodeContent',
  'ReplacementContent',
  'TargetContent',
  'Target',
  'Replacement',
  'target',
  'replacement',
  'create',
  'CommandLine',
  'command',
  'Prompt',
  'Message',
  'Query',
  'Pattern',
  'pattern',
  'Script',
  'Input',
  'Summary',
  'Description',
  'SystemPrompt',
]);

export function normalizeArgs(rawArgs: unknown): Record<string, unknown> {
  let obj: unknown = rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        obj = JSON.parse(trimmed);
      } catch {
        obj = null;
      }
    } else {
      obj = null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return Object.create(null) as Record<string, unknown>;
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (isUnsafeObjectKey(k)) continue;
    if (typeof v === 'string') {
      if (!RAW_TEXT_ARG_KEYS.has(k)) {
        const trimmed = v.trim();
        if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
          try {
            out[k] = JSON.parse(trimmed);
            continue;
          } catch {
            // fall through
          }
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

export function extractUserPreview(content: unknown): string {
  const text = String(content || '');
  const openMatch = /<USER_REQUEST>/i.exec(text);
  if (openMatch) {
    const start = openMatch.index + openMatch[0].length;
    const closeRe = /<\/USER_REQUEST>/gi;
    closeRe.lastIndex = start;
    const closeMatch = closeRe.exec(text);
    if (closeMatch) {
      return oneLine(text.slice(start, closeMatch.index), 240);
    }
  }
  return oneLine(text, 240);
}

export function parseTranscriptBuffer(buf: Buffer): { rawSteps: RawStepRecord[]; offsets: OffsetEntry[] } {
  const rawSteps: RawStepRecord[] = [];
  const offsets: OffsetEntry[] = [];
  let pos = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  let lineIndex = 0;
  let maxSeenStepIndex = -1;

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
            const stepIndex =
              typeof rec.step_index === 'number' && Number.isFinite(rec.step_index) && rec.step_index >= 0
                ? Math.floor(rec.step_index)
                : Math.max(lineIndex, maxSeenStepIndex + 1);
            if (stepIndex > maxSeenStepIndex) maxSeenStepIndex = stepIndex;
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

function truncateString(str: unknown, maxBytes: number): { value: unknown; truncated: boolean } {
  if (typeof str !== 'string') return { value: str, truncated: false };
  if (str.length <= maxBytes) return { value: str, truncated: false };
  return {
    value: `${str.slice(0, maxBytes)}\n\n... [Truncated at ${maxBytes} chars for display; full file on disk]`,
    truncated: true,
  };
}

function truncateValue(
  val: unknown,
  maxBytes: number,
  state: { truncated: boolean },
  unquoteStrings: boolean,
  depth = 0,
): unknown {
  if (typeof val === 'string') {
    const s = unquoteStrings ? unquote(val) : val;
    const res = truncateString(s, maxBytes);
    if (res.truncated) state.truncated = true;
    return res.value;
  }
  if (Array.isArray(val)) {
    if (depth >= 8) {
      state.truncated = true;
      return '[Truncated nested array]';
    }
    return val.map((item) => truncateValue(item, maxBytes, state, false, depth + 1));
  }
  if (val && typeof val === 'object') {
    if (depth >= 8) {
      state.truncated = true;
      return '[Truncated nested object]';
    }
    const out = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (isUnsafeObjectKey(k)) continue;
      out[k] = truncateValue(v, maxBytes, state, unquoteStrings && depth === 0, depth + 1);
    }
    return out;
  }
  return val;
}

export function truncateArgsForDisplay(
  args: Record<string, unknown>,
  maxBytes = MAX_DISPLAY_BYTES,
): { args: Record<string, unknown>; truncated: boolean } {
  const state = { truncated: false };
  const truncatedArgs = truncateValue(args, maxBytes, state, false, 0) as Record<string, unknown>;
  return { args: truncatedArgs, truncated: state.truncated };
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
    let bytesRead = 0;
    while (bytesRead < offsetEntry.length) {
      const n = readSync(fd, buf, bytesRead, offsetEntry.length - bytesRead, offsetEntry.start + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
    const slice = buf.subarray(0, bytesRead).toString('utf-8');
    const parsed = JSON.parse(slice);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const step = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isUnsafeObjectKey(k)) step[k] = v;
    }
    const truncState = { truncated: false };

    for (const field of ['content', 'thinking', 'error']) {
      if (typeof step[field] === 'string') {
        const res = truncateString(step[field], maxDisplayBytes);
        step[field] = res.value;
        if (res.truncated) truncState.truncated = true;
      } else if (step[field] && typeof step[field] === 'object') {
        step[field] = truncateValue(step[field], maxDisplayBytes, truncState, false, 0);
      }
    }
    const rawToolCalls = typeof step.tool_calls === 'string' ? parseToolCalls(step.tool_calls) : step.tool_calls;
    if (Array.isArray(rawToolCalls)) {
      step.tool_calls = rawToolCalls.map((tc) => {
        if (!tc || typeof tc !== 'object') return tc;
        const copy = { ...(tc as Record<string, unknown>) };
        if (copy.args && typeof copy.args === 'object') {
          copy.args = truncateValue(copy.args, maxDisplayBytes, truncState, !Array.isArray(copy.args), 0);
        } else if (typeof copy.args === 'string') {
          const res = truncateString(copy.args, maxDisplayBytes);
          copy.args = res.value;
          if (res.truncated) truncState.truncated = true;
        }
        return copy;
      });
    }
    if (Array.isArray(step.media)) {
      const mediaMax = Math.min(maxDisplayBytes, 4096);
      step.media = truncateValue(step.media, mediaMax, truncState, false, 0);
    }
    const handledKeys = new Set(['content', 'thinking', 'error', 'tool_calls', 'media']);
    for (const [k, v] of Object.entries(step)) {
      if (handledKeys.has(k)) continue;
      if (typeof v === 'string' || (v && typeof v === 'object')) {
        step[k] = truncateValue(v, maxDisplayBytes, truncState, false, 0);
      }
    }
    return { step: step as StepDetailResponse['step'], truncatedDisplay: truncState.truncated };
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

export function peekConversationPromptSnippet(appData: string, convId: string): string {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return '';
  let fd: number | undefined;
  try {
    fd = openSync(resolved.path, 'r');
    const maxBytes = Math.min(resolved.stat.size, 65536);
    if (maxBytes <= 0) return '';
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    const text = buf.subarray(0, bytesRead).toString('utf-8').replace(/^\uFEFF/, '');
    const lines = text.split('\n');
    let scanned = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      scanned++;
      if (scanned > 32) break;
      try {
        const obj = JSON.parse(trimmed) as { type?: string; content?: string };
        if (obj?.type === 'USER_INPUT') {
          return extractUserPreview(obj.content);
        }
      } catch {
        // ignore truncated final line or corrupt entry
      }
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

export const SUBAGENT_DISPATCH_MSG_RE = /\[Message\][^\n]*\bsender=(?:[0-9a-f-]{8,}|coordinator|swarm)/i;
export const SUBAGENT_DISPATCH_SENDER_RE = /\[Message\][^\n]*?\bsender=(coordinator|swarm|[0-9a-f-]{8,})(?=[\s\]"'\\]|$)/i;
const TRUNCATED_USER_INPUT_RE = /"type"\s*:\s*"USER_INPUT"/;
const TRUNCATED_SYSTEM_MSG_RE = /"type"\s*:\s*"SYSTEM_MESSAGE"/;

export function extractSubagentDispatchSender(text: string, selfId?: string): string {
  const m = SUBAGENT_DISPATCH_SENDER_RE.exec(text);
  if (!m) return '';
  const sender = m[1];
  if (!sender || /^(?:coordinator|swarm)$/i.test(sender) || !ID_RE.test(sender) || isUnsafeObjectKey(sender)) {
    return '';
  }
  if (selfId && sender === selfId) return '';
  return sender;
}

/**
 * Inspect the head of a transcript to detect subagent / swarm worker sessions
 * (dispatched via SYSTEM_MESSAGE `[Message] ... sender=...` without an explicit USER_INPUT)
 * and extract the dispatching parent conversation ID when present.
 */
export function peekConversationSubagentInfo(
  appData: string,
  convId: string,
): { isSubagent: boolean; parentId: string } {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return { isSubagent: false, parentId: '' };
  let fd: number | undefined;
  try {
    fd = openSync(resolved.path, 'r');
    const maxBytes = Math.min(resolved.stat.size, 131072);
    if (maxBytes <= 0) return { isSubagent: false, parentId: '' };
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    const truncated = bytesRead < resolved.stat.size;
    const text = buf.subarray(0, bytesRead).toString('utf-8').replace(/^\uFEFF/, '');
    const lines = text.split('\n');
    let scanned = 0;
    let sawSubagentDispatch = false;
    let parentId = '';
    for (let idx = 0; idx < lines.length; idx++) {
      const trimmed = lines[idx].trim();
      if (!trimmed) continue;
      scanned++;
      if (scanned > 32) break;
      try {
        const obj = JSON.parse(trimmed) as { type?: string; content?: unknown };
        if (obj?.type === 'USER_INPUT') {
          return { isSubagent: false, parentId: '' };
        }
        if (
          obj?.type === 'SYSTEM_MESSAGE' &&
          typeof obj.content === 'string' &&
          SUBAGENT_DISPATCH_MSG_RE.test(obj.content)
        ) {
          sawSubagentDispatch = true;
          if (!parentId) parentId = extractSubagentDispatchSender(obj.content, convId);
        }
      } catch {
        // Handle a single line > 128 KiB truncated at the end of our head read
        if (truncated && idx === lines.length - 1 && trimmed.startsWith('{')) {
          const headProbe = trimmed.slice(0, 512);
          if (TRUNCATED_USER_INPUT_RE.test(headProbe)) return { isSubagent: false, parentId: '' };
          if (TRUNCATED_SYSTEM_MSG_RE.test(headProbe) && SUBAGENT_DISPATCH_MSG_RE.test(trimmed)) {
            sawSubagentDispatch = true;
            if (!parentId) parentId = extractSubagentDispatchSender(trimmed, convId);
          }
        }
      }
    }
    return { isSubagent: sawSubagentDispatch, parentId: sawSubagentDispatch ? parentId : '' };
  } catch {
    return { isSubagent: false, parentId: '' };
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

export function peekConversationIsSubagent(appData: string, convId: string): boolean {
  return peekConversationSubagentInfo(appData, convId).isSubagent;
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
    return limit > 0 ? recentDirCache.entries.slice(0, limit) : recentDirCache.entries.slice();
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
  return limit > 0 ? entries.slice(0, limit) : entries.slice();
}
