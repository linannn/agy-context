import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { StepDetailResponse } from '../../shared/types.ts';
import { distributeInteger } from '../../shared/categories.ts';
import { ID_RE } from '../conversationService.ts';

import {
  estimateTextTokens,
  inferContextWindow,
  isUnsafeObjectKey,
  MAX_DISPLAY_BYTES,
  shortModelName,
  UUID_RE,
} from '../../shared/modelUtils.ts';

export {
  distributeInteger,
  estimateTextTokens,
  inferContextWindow,
  isUnsafeObjectKey,
  MAX_DISPLAY_BYTES,
  shortModelName,
  UUID_RE,
};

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

export interface ParseTranscriptChunkOptions {
  baseOffset?: number;
  startLineIndex?: number;
  initialMaxStepIndex?: number;
}

export interface ParseTranscriptChunkResult {
  committedSteps: RawStepRecord[];
  committedOffsets: OffsetEntry[];
  committedOffset: number;
  committedLineIndex: number;
  committedMaxStepIndex: number;
  trailingStep: RawStepRecord | null;
  trailingOffset: OffsetEntry | null;
}

export interface IncrementalTranscriptState {
  ino: number;
  size: number;
  mtime: number;
  committedOffset: number;
  committedLineIndex: number;
  committedMaxStepIndex: number;
  headSig: Buffer;
  tailSig: Buffer;
  committedSteps: RawStepRecord[];
  committedOffsets: OffsetEntry[];
}

export interface IncrementalReadResult {
  rawSteps: RawStepRecord[];
  offsets: OffsetEntry[];
  state: IncrementalTranscriptState;
  stat: { size: number; mtime: number; ino: number };
  mode: 'incremental' | 'full';
  bytesRead: number;
}

const INCREMENTAL_SIG_BYTES = 256;

export function parseTranscriptChunk(
  buf: Buffer,
  options: ParseTranscriptChunkOptions = {},
): ParseTranscriptChunkResult {
  const baseOffset = options.baseOffset ?? 0;
  let lineIndex = options.startLineIndex ?? 0;
  let maxSeenStepIndex = options.initialMaxStepIndex ?? -1;

  const committedSteps: RawStepRecord[] = [];
  const committedOffsets: OffsetEntry[] = [];
  let committedOffset = baseOffset;
  let committedLineIndex = lineIndex;
  let committedMaxStepIndex = maxSeenStepIndex;
  let trailingStep: RawStepRecord | null = null;
  let trailingOffset: OffsetEntry | null = null;

  let pos =
    baseOffset === 0 && buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
      ? 3
      : 0;

  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    const hasNewline = nl !== -1;
    const lineEndPos = hasNewline ? nl : buf.length;
    let end = lineEndPos;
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
            const offsetEntry: OffsetEntry = {
              stepIndex,
              lineIndex,
              start: baseOffset + pos,
              length: end - pos,
            };
            const stepRec: RawStepRecord = { obj: rec, offsetEntry };
            if (hasNewline) {
              committedSteps.push(stepRec);
              committedOffsets.push(offsetEntry);
            } else {
              trailingStep = stepRec;
              trailingOffset = offsetEntry;
            }
          }
        } catch {
          // Safely ignore torn/corrupt JSONL line.
        }
      }
    }

    if (hasNewline) {
      lineIndex++;
      committedLineIndex = lineIndex;
      committedMaxStepIndex = maxSeenStepIndex;
      committedOffset = baseOffset + nl + 1;
      pos = nl + 1;
    } else {
      break;
    }
  }

  return {
    committedSteps,
    committedOffsets,
    committedOffset,
    committedLineIndex,
    committedMaxStepIndex,
    trailingStep,
    trailingOffset,
  };
}

export function parseTranscriptBuffer(buf: Buffer): { rawSteps: RawStepRecord[]; offsets: OffsetEntry[] } {
  const res = parseTranscriptChunk(buf);
  const rawSteps = res.trailingStep ? [...res.committedSteps, res.trailingStep] : res.committedSteps;
  const offsets = res.trailingOffset ? [...res.committedOffsets, res.trailingOffset] : res.committedOffsets;
  return { rawSteps, offsets };
}

function readBytesAt(fd: number, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

/**
 * Incrementally read appended bytes from `transcriptPath` when `prev` matches inode,
 * monotonic size >= committedOffset, and fixed head/tail byte signatures.
 * Seamlessly falls back to a full read on truncation, rewrite, inode swap, or mismatch.
 */
export function readTranscriptIncremental(
  transcriptPath: string,
  prev?: IncrementalTranscriptState | null,
): IncrementalReadResult | null {
  if (!transcriptPath) return null;
  let fd: number | undefined;
  try {
    fd = openSync(transcriptPath, 'r');
    const fst = fstatSync(fd);
    if (!fst.isFile()) return null;
    const fileSize = fst.size;

    if (
      prev &&
      prev.committedOffset > 0 &&
      prev.ino === fst.ino &&
      fileSize >= prev.size &&
      (fileSize > prev.size || fst.mtimeMs === prev.mtime) &&
      prev.headSig.length > 0 &&
      prev.tailSig.length > 0
    ) {
      const curHead = readBytesAt(fd, 0, prev.headSig.length);
      const headOk = curHead.length === prev.headSig.length && Buffer.compare(curHead, prev.headSig) === 0;
      const tailStart = prev.committedOffset - prev.tailSig.length;
      const curTail = headOk ? readBytesAt(fd, tailStart, prev.tailSig.length) : Buffer.alloc(0);
      const tailOk = headOk && curTail.length === prev.tailSig.length && Buffer.compare(curTail, prev.tailSig) === 0;

      if (tailOk) {
        const deltaLen = fileSize - prev.committedOffset;
        if (deltaLen === 0) {
          return {
            rawSteps: prev.committedSteps,
            offsets: prev.committedOffsets,
            state: prev,
            stat: { size: fileSize, mtime: fst.mtimeMs, ino: fst.ino },
            mode: 'incremental',
            bytesRead: 0,
          };
        }

        const deltaBuf = readBytesAt(fd, prev.committedOffset, deltaLen);
        if (deltaBuf.length === deltaLen) {
          const chunk = parseTranscriptChunk(deltaBuf, {
            baseOffset: prev.committedOffset,
            startLineIndex: prev.committedLineIndex,
            initialMaxStepIndex: prev.committedMaxStepIndex,
          });
          const committedSteps =
            chunk.committedSteps.length > 0
              ? prev.committedSteps.concat(chunk.committedSteps)
              : prev.committedSteps;
          const committedOffsets =
            chunk.committedOffsets.length > 0
              ? prev.committedOffsets.concat(chunk.committedOffsets)
              : prev.committedOffsets;

          const deltaCommitted = chunk.committedOffset - prev.committedOffset;
          let nextHeadSig = prev.headSig;
          if (prev.headSig.length < INCREMENTAL_SIG_BYTES && deltaCommitted > 0) {
            const need = Math.min(INCREMENTAL_SIG_BYTES - prev.headSig.length, deltaCommitted);
            nextHeadSig = Buffer.concat([prev.headSig, deltaBuf.subarray(0, need)]);
          }
          let nextTailSig = prev.tailSig;
          if (deltaCommitted > 0) {
            if (deltaCommitted >= INCREMENTAL_SIG_BYTES) {
              nextTailSig = Buffer.from(deltaBuf.subarray(deltaCommitted - INCREMENTAL_SIG_BYTES, deltaCommitted));
            } else {
              const combined = Buffer.concat([prev.tailSig, deltaBuf.subarray(0, deltaCommitted)]);
              nextTailSig =
                combined.length > INCREMENTAL_SIG_BYTES
                  ? Buffer.from(combined.subarray(combined.length - INCREMENTAL_SIG_BYTES))
                  : combined;
            }
          }

          const state: IncrementalTranscriptState = {
            ino: fst.ino,
            size: prev.committedOffset + deltaBuf.length,
            mtime: fst.mtimeMs,
            committedOffset: chunk.committedOffset,
            committedLineIndex: chunk.committedLineIndex,
            committedMaxStepIndex: chunk.committedMaxStepIndex,
            headSig: nextHeadSig,
            tailSig: nextTailSig,
            committedSteps,
            committedOffsets,
          };
          const rawSteps = chunk.trailingStep ? [...committedSteps, chunk.trailingStep] : committedSteps;
          const offsets = chunk.trailingOffset ? [...committedOffsets, chunk.trailingOffset] : committedOffsets;
          return {
            rawSteps,
            offsets,
            state,
            stat: { size: prev.committedOffset + deltaBuf.length, mtime: fst.mtimeMs, ino: fst.ino },
            mode: 'incremental',
            bytesRead: deltaBuf.length,
          };
        }
      }
    }

    // Fallback: full file read through the already-open descriptor
    const fullBuf = readBytesAt(fd, 0, fileSize);
    const chunk = parseTranscriptChunk(fullBuf);
    const sigLen = Math.min(INCREMENTAL_SIG_BYTES, chunk.committedOffset);
    const headSig = sigLen > 0 ? Buffer.from(fullBuf.subarray(0, sigLen)) : Buffer.alloc(0);
    const tailSig =
      sigLen > 0 ? Buffer.from(fullBuf.subarray(chunk.committedOffset - sigLen, chunk.committedOffset)) : Buffer.alloc(0);

    const state: IncrementalTranscriptState = {
      ino: fst.ino,
      size: fullBuf.length,
      mtime: fst.mtimeMs,
      committedOffset: chunk.committedOffset,
      committedLineIndex: chunk.committedLineIndex,
      committedMaxStepIndex: chunk.committedMaxStepIndex,
      headSig,
      tailSig,
      committedSteps: chunk.committedSteps,
      committedOffsets: chunk.committedOffsets,
    };
    const rawSteps = chunk.trailingStep ? [...chunk.committedSteps, chunk.trailingStep] : chunk.committedSteps;
    const offsets = chunk.trailingOffset ? [...chunk.committedOffsets, chunk.trailingOffset] : chunk.committedOffsets;
    return {
      rawSteps,
      offsets,
      state,
      stat: { size: fullBuf.length, mtime: fst.mtimeMs, ino: fst.ino },
      mode: 'full',
      bytesRead: fullBuf.length,
    };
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
