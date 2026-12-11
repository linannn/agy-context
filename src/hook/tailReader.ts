import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { estimateTextTokens } from '../shared/modelUtils.ts';
import type { CachedCheckpointAnchor, CheckpointScanCache } from './state.ts';

export interface PlannerAnchor {
  stepIndex: number;
  createdAtMs: number;
  promptTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  model: string;
}

export interface CheckpointAnchor {
  stepIndex: number;
  createdAtMs: number;
  summaryTokens: number;
}

export interface LastCompletedTurnSummary {
  userText: string;
  assistantText: string;
  completedAtMs: number;
}

export interface PendingStepItem {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';
}

export interface TranscriptTailSummary {
  sourcePath: string;
  /** True when the latest turn-defining step is USER_INPUT(USER_EXPLICIT) (PreInvocation new turn). */
  isNewUserTurn: boolean;
  /** True when the trailing step is a completed final PLANNER_RESPONSE without tool_calls (PostInvocation final reply). */
  isFinalReplyTurn: boolean;
  currentUserStepIndex: number;
  currentUserMediaCount: number;
  currentUserCreatedAtMs: number;
  lastPlanner: PlannerAnchor | null;
  lastCheckpoint: CheckpointAnchor | null;
  epochId: number;
  postCompactPending: boolean;
  currentCtxTokens: number;
  referenceActivityMs: number;
  priorMediaInWindow: boolean;
  /** Latest completed user+assistant turn before the current user turn (only populated on new-user-turn tails). */
  lastCompletedTurn?: LastCompletedTurnSummary;
  /** Latest `update_steps` checklist in the current epoch when at least one step is still unfinished. */
  pendingSteps?: PendingStepItem[];
  /** Updated prefix-scan cache; `null` when the full file fits inside the tail window (clear stale cache). */
  checkpointScan?: CheckpointScanCache | null;
  /** Bytes scanned by the preceding-checkpoint backward scanner (0 on cache hit). */
  checkpointScanBytes?: number;
}

export interface ReadTranscriptTailOptions {
  checkpointScan?: CheckpointScanCache | null;
}

const POST_COMPACT_BASE_TOKENS = 25_000;
const INITIAL_TAIL_BYTES = 262_144; // 256 KB
const MAX_TAIL_BYTES = 4 * 1024 * 1024; // 4 MB
const CHECKPOINT_SCAN_CHUNK = 1024 * 1024; // 1 MB
const CHECKPOINT_SIG_BYTES = 256;
const CHECKPOINT_NEEDLE = Buffer.from('"CHECKPOINT"', 'utf-8');

function safeNonNegInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw !== 'string' || !raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function hasNonEmptyToolCalls(raw: unknown): boolean {
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '[]') return false;
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) && parsed.length > 0;
    } catch {
      return true;
    }
  }
  return false;
}

const VALID_STEP_STATUSES = new Set<PendingStepItem['status']>([
  'pending',
  'in_progress',
  'done',
  'skipped',
  'failed',
]);

function parseToolCallsArray(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('[')) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)));
      }
    } catch {
      return [];
    }
  }
  return [];
}

function extractUpdateStepsFromToolCalls(raw: unknown): PendingStepItem[] | null {
  if (typeof raw === 'string' && !raw.includes('update_steps')) return null;
  const calls = parseToolCallsArray(raw);
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i];
    if (call.name !== 'update_steps') continue;
    let args: unknown = call.args;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        continue;
      }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) continue;
    let rawSteps: unknown = (args as Record<string, unknown>).steps;
    if (typeof rawSteps === 'string') {
      try {
        rawSteps = JSON.parse(rawSteps);
      } catch {
        continue;
      }
    }
    if (!Array.isArray(rawSteps)) continue;
    if (rawSteps.length === 0) return [];
    const parsed: PendingStepItem[] = [];
    for (const item of rawSteps) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      const status = typeof rec.status === 'string'
        ? (rec.status.trim().toLowerCase() as PendingStepItem['status'])
        : ('' as PendingStepItem['status']);
      if (!title || !VALID_STEP_STATUSES.has(status)) continue;
      parsed.push({ title, status });
    }
    if (parsed.length > 0) return parsed;
  }
  return null;
}

function extractUserRequestText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(trimmed);
  const body = reqMatch ? reqMatch[1] : trimmed.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '');
  return body.replace(/\r\n/g, '\n').trim();
}

function clipTailSnippet(text: string, maxLen = 800): string {
  const clean = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
}

const NON_SUCCESS_STATUSES = new Set(['ERROR', 'FAILED', 'CANCELED', 'CANCELLED', 'ABORTED']);

function isNonSuccessStatus(status: unknown): boolean {
  return typeof status === 'string' && NON_SUCCESS_STATUSES.has(status.toUpperCase());
}

function isSuccessfulCheckpoint(obj: Record<string, unknown>): boolean {
  if (obj.type !== 'CHECKPOINT') return false;
  if (isNonSuccessStatus(obj.status)) return false;
  if (typeof obj.error === 'string' && obj.error.trim().length > 0) return false;
  if (obj.error && typeof obj.error === 'object') return false;
  return true;
}

function parseCheckpointAnchor(obj: Record<string, unknown>, fallbackIdx: number): CheckpointAnchor {
  const stepIndex =
    typeof obj.step_index === 'number' && Number.isFinite(obj.step_index) && obj.step_index >= 0
      ? Math.floor(obj.step_index)
      : fallbackIdx;
  const outTok = safeNonNegInt(obj.output_tokens);
  const content = typeof obj.content === 'string' ? obj.content : '';
  return {
    stepIndex,
    createdAtMs: parseTimestampMs(obj.created_at),
    summaryTokens: outTok > 0 ? outTok : estimateTextTokens(content),
  };
}

export function resolveFullTranscriptPath(transcriptPath: string): string {
  if (!transcriptPath) return '';
  const dir = dirname(transcriptPath);
  const fullPath = join(dir, 'transcript_full.jsonl');
  if (existsSync(fullPath)) return fullPath;
  if (existsSync(transcriptPath)) return transcriptPath;
  return '';
}

/**
 * Extract the full JSONL line containing `hitOffset` inside a file using a bounded read.
 */
function readJsonLineAt(
  fd: number,
  fileSize: number,
  hitOffset: number,
): { obj: Record<string, unknown>; lineStart: number } | null {
  const backWindow = Math.min(hitOffset, 16_384);
  const startRead = hitOffset - backWindow;
  const forwardWindow = Math.min(fileSize - hitOffset, 131_072);
  const totalLen = backWindow + forwardWindow;
  if (totalLen <= 0) return null;

  const buf = Buffer.allocUnsafe(totalLen);
  const n = readSync(fd, buf, 0, totalLen, startRead);
  if (n <= 0) return null;
  const relHit = hitOffset - startRead;
  if (relHit >= n) return null;

  let lineStart = 0;
  for (let i = relHit; i >= 0; i--) {
    if (buf[i] === 0x0a) {
      lineStart = i + 1;
      break;
    }
  }
  let lineEnd = n;
  for (let i = relHit; i < n; i++) {
    if (buf[i] === 0x0a) {
      lineEnd = i;
      break;
    }
  }
  const line = buf.subarray(lineStart, lineEnd).toString('utf-8').replace(/^\uFEFF/, '').trim();
  if (!line || !line.startsWith('{') || !line.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return { obj: parsed as Record<string, unknown>, lineStart: startRead + lineStart };
  } catch {
    return null;
  }
}

function hashSliceAt(fd: number, offset: number, length: number): string {
  if (length <= 0 || offset < 0) return '';
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  if (total !== length) return '';
  return createHash('sha256').update(buf).digest('hex').slice(0, 32);
}

/**
 * Fast backward scan for the latest successful CHECKPOINT in `[minByteOffset, beforeByteOffset)`.
 * Uses Buffer.lastIndexOf so even a 10MB+ transcript scans in ~2-4ms without JSON.parsing unrelated lines,
 * and supports bounded incremental gap scanning when paired with `CheckpointScanCache`.
 */
function findLatestCheckpointBefore(
  fd: number,
  fileSize: number,
  beforeByteOffset: number,
  minByteOffset = 0,
): { hit: CachedCheckpointAnchor | null; bytesScanned: number } {
  const overlap = CHECKPOINT_NEEDLE.length;
  const floorOffset = minByteOffset > 0 ? Math.max(0, minByteOffset - overlap) : 0;
  let end = Math.min(fileSize, beforeByteOffset);
  let bytesScanned = 0;
  while (end > floorOffset) {
    const start = Math.max(floorOffset, end - CHECKPOINT_SCAN_CHUNK);
    const len = Math.min(fileSize, end + overlap) - start;
    if (len <= 0) break;
    const buf = Buffer.allocUnsafe(len);
    const n = readSync(fd, buf, 0, len, start);
    if (n <= 0) break;
    bytesScanned += n;
    const slice = buf.subarray(0, n);

    let searchFrom = Math.min(n - 1, end - start);
    while (searchFrom >= 0) {
      const idx = slice.lastIndexOf(CHECKPOINT_NEEDLE, searchFrom);
      if (idx === -1) break;
      const absPos = start + idx;
      if (absPos < beforeByteOffset) {
        const found = readJsonLineAt(fd, fileSize, absPos);
        if (found && isSuccessfulCheckpoint(found.obj)) {
          const parsed = parseCheckpointAnchor(found.obj, 0);
          return {
            hit: { ...parsed, byteOffset: found.lineStart },
            bytesScanned,
          };
        }
      }
      searchFrom = idx - 1;
    }

    if (start <= floorOffset) break;
    end = start;
  }
  return { hit: null, bytesScanned };
}

export function readTranscriptTail(
  transcriptPath: string,
  options: ReadTranscriptTailOptions = {},
): TranscriptTailSummary | null {
  const sourcePath = resolveFullTranscriptPath(transcriptPath);
  if (!sourcePath) return null;

  let fd: number | undefined;
  try {
    fd = openSync(sourcePath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;

    let windowBytes = Math.min(st.size, INITIAL_TAIL_BYTES);
    let isNewUserTurn = false;
    let isFinalReplyTurn = false;
    let trailingNonMetaType = '';
    let trailingPlannerNoTools = false;
    let hitNonExplicitUser = false;
    let currentUserStepIndex = -1;
    let currentUserMediaCount = 0;
    let currentUserCreatedAtMs = 0;
    let lastPlanner: PlannerAnchor | null = null;
    let lastCheckpoint: CheckpointAnchor | null = null;
    let priorMediaInWindow = false;
    let lastTurnAssistantText = '';
    let lastTurnAssistantAtMs = 0;
    let lastTurnUserText = '';
    let blockedLastTurnUser = false;
    let latestUpdateSteps: PendingStepItem[] | null = null;
    let tailStartOffset = st.size;
    let checkpointScanEndOffset = st.size;

    while (true) {
      tailStartOffset = Math.max(0, st.size - windowBytes);
      const readLen = st.size - tailStartOffset;
      const buf = Buffer.allocUnsafe(readLen);
      const n = readSync(fd, buf, 0, readLen, tailStartOffset);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);

      const rawText = slice.toString('utf-8');
      const text = tailStartOffset === 0 ? rawText.replace(/^\uFEFF/, '') : rawText;
      const lines = text.split('\n');
      // Drop potentially truncated leading line when reading from mid-file; record its exact end offset
      // so findLatestCheckpointBefore covers any CHECKPOINT straddling tailStartOffset without a blind spot.
      const startLineIdx = tailStartOffset > 0 ? 1 : 0;
      if (tailStartOffset > 0) {
        const firstNl = slice.indexOf(0x0a);
        checkpointScanEndOffset = firstNl >= 0 ? tailStartOffset + firstNl + 1 : tailStartOffset + n;
      } else {
        checkpointScanEndOffset = 0;
      }

      let seenTurnDecision = false;
      trailingNonMetaType = '';
      trailingPlannerNoTools = false;
      hitNonExplicitUser = false;
      let crossedPriorFinalReply = false;
      isNewUserTurn = false;
      isFinalReplyTurn = false;
      currentUserStepIndex = -1;
      currentUserMediaCount = 0;
      currentUserCreatedAtMs = 0;
      lastPlanner = null;
      lastCheckpoint = null;
      priorMediaInWindow = false;
      lastTurnAssistantText = '';
      lastTurnAssistantAtMs = 0;
      lastTurnUserText = '';
      blockedLastTurnUser = false;
      latestUpdateSteps = null;

      for (let i = lines.length - 1; i >= startLineIdx; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let obj: Record<string, unknown>;
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          obj = parsed as Record<string, unknown>;
        } catch {
          continue;
        }

        const type = typeof obj.type === 'string' ? obj.type : '';
        const source = typeof obj.source === 'string' ? obj.source : '';
        const status = typeof obj.status === 'string' ? obj.status : '';
        const stepIdx =
          typeof obj.step_index === 'number' && Number.isFinite(obj.step_index) && obj.step_index >= 0
            ? Math.floor(obj.step_index)
            : i;

        if (!trailingNonMetaType && type !== 'SYSTEM_MESSAGE' && type !== 'ERROR_MESSAGE' && type !== 'EPHEMERAL_MESSAGE') {
          trailingNonMetaType = type;
          if (type === 'PLANNER_RESPONSE' && !isNonSuccessStatus(status) && !hasNonEmptyToolCalls(obj.tool_calls)) {
            trailingPlannerNoTools = true;
          }
        }

        if (!seenTurnDecision && (type === 'USER_INPUT' || type === 'PLANNER_RESPONSE')) {
          seenTurnDecision = true;
          if (type === 'USER_INPUT' && source === 'USER_EXPLICIT') {
            isNewUserTurn = true;
            currentUserStepIndex = stepIdx;
            currentUserMediaCount = Array.isArray(obj.media) ? obj.media.length : 0;
            currentUserCreatedAtMs = parseTimestampMs(obj.created_at);
            continue;
          }
          if (type === 'PLANNER_RESPONSE') {
            // Capture the trailing PLANNER_RESPONSE metrics and keep scanning backward to find this turn's USER_EXPLICIT
            const inTok = safeNonNegInt(obj.input_tokens);
            const cacheTok = safeNonNegInt(obj.cache_read_tokens);
            const promptTokens = inTok + cacheTok;
            if (promptTokens > 0) {
              lastPlanner = {
                stepIndex: stepIdx,
                createdAtMs: parseTimestampMs(obj.created_at),
                promptTokens,
                inputTokens: inTok,
                cacheReadTokens: cacheTok,
                model: typeof obj.model === 'string' ? obj.model : '',
              };
            }
            if (!trailingPlannerNoTools) {
              // Intermediate tool-calling PLANNER_RESPONSE or non-final step; no need to scan further
              break;
            }
            continue;
          }
          // Non-explicit USER_INPUT: neither a new user turn nor a final reply to an explicit user turn
          break;
        }

        if (!lastCheckpoint && isSuccessfulCheckpoint(obj)) {
          lastCheckpoint = parseCheckpointAnchor(obj, stepIdx);
          continue;
        }

        if (isNewUserTurn && !lastCheckpoint && type === 'USER_INPUT' && source !== 'USER_EXPLICIT') {
          // Do not bridge an earlier explicit user request across a non-explicit system/subagent turn
          blockedLastTurnUser = true;
          continue;
        }

        if (isNewUserTurn && !lastCheckpoint && type === 'PLANNER_RESPONSE') {
          if (!latestUpdateSteps) {
            const steps = extractUpdateStepsFromToolCalls(obj.tool_calls);
            if (steps) latestUpdateSteps = steps;
          }
          if (!lastTurnAssistantText && !lastTurnUserText && !blockedLastTurnUser && !isNonSuccessStatus(status)) {
            const content = typeof obj.content === 'string' ? clipTailSnippet(obj.content, 800) : '';
            if (content && !hasNonEmptyToolCalls(obj.tool_calls)) {
              lastTurnAssistantText = content;
              lastTurnAssistantAtMs = parseTimestampMs(obj.created_at);
            }
          }
        }

        if (
          trailingPlannerNoTools &&
          currentUserStepIndex < 0 &&
          !lastCheckpoint &&
          type === 'USER_INPUT' &&
          source !== 'USER_EXPLICIT'
        ) {
          // Do not bridge a PostInvocation reply across a non-explicit USER_INPUT into an older explicit turn
          hitNonExplicitUser = true;
          break;
        }

        if (
          trailingPlannerNoTools &&
          currentUserStepIndex < 0 &&
          !lastCheckpoint &&
          type === 'PLANNER_RESPONSE' &&
          !isNonSuccessStatus(status) &&
          !hasNonEmptyToolCalls(obj.tool_calls)
        ) {
          crossedPriorFinalReply = true;
        }

        if (!lastPlanner && type === 'PLANNER_RESPONSE') {
          const inTok = safeNonNegInt(obj.input_tokens);
          const cacheTok = safeNonNegInt(obj.cache_read_tokens);
          const promptTokens = inTok + cacheTok;
          if (promptTokens > 0) {
            lastPlanner = {
              stepIndex: stepIdx,
              createdAtMs: parseTimestampMs(obj.created_at),
              promptTokens,
              inputTokens: inTok,
              cacheReadTokens: cacheTok,
              model: typeof obj.model === 'string' ? obj.model : '',
            };
          }
          continue;
        }

        if (type === 'USER_INPUT' && source === 'USER_EXPLICIT') {
          const mediaLen = Array.isArray(obj.media) ? obj.media.length : 0;
          if (currentUserStepIndex < 0 && !lastCheckpoint) {
            currentUserStepIndex = stepIdx;
            currentUserCreatedAtMs = parseTimestampMs(obj.created_at);
            if (crossedPriorFinalReply) {
              // Reactive wakeup reply (e.g. SYSTEM_MESSAGE after an earlier completed reply):
              // do not re-attribute the earlier explicit turn's media as current-turn media.
              currentUserMediaCount = 0;
              if (mediaLen > 0) priorMediaInWindow = true;
            } else {
              currentUserMediaCount = mediaLen;
            }
            continue;
          }
          if (!lastCheckpoint && stepIdx !== currentUserStepIndex) {
            if (mediaLen > 0) {
              priorMediaInWindow = true;
            }
            if (isNewUserTurn && !lastTurnUserText && !blockedLastTurnUser) {
              lastTurnUserText = clipTailSnippet(extractUserRequestText(obj.content), 400);
              blockedLastTurnUser = true;
            }
          }
          continue;
        }
      }

      const postCheckpointFinalReply =
        !hitNonExplicitUser &&
        Boolean(lastCheckpoint && lastPlanner && lastPlanner.stepIndex > lastCheckpoint.stepIndex);
      isFinalReplyTurn =
        trailingNonMetaType === 'PLANNER_RESPONSE' &&
        trailingPlannerNoTools &&
        lastPlanner !== null &&
        !hitNonExplicitUser &&
        (currentUserStepIndex >= 0 || postCheckpointFinalReply);

      if (hitNonExplicitUser) break;
      if (seenTurnDecision && !isNewUserTurn && !trailingPlannerNoTools) break;
      if (tailStartOffset === 0) break;
      if (isNewUserTurn && (lastPlanner || lastCheckpoint)) break;
      if (isFinalReplyTurn) break;
      if (trailingPlannerNoTools && lastCheckpoint) break;
      if (windowBytes >= MAX_TAIL_BYTES) break;
      windowBytes = Math.min(st.size, Math.min(MAX_TAIL_BYTES, windowBytes * 4));
    }

    // Keep epochId stable even when the latest CHECKPOINT scrolled beyond (or straddled) the tail window.
    // Reuse persisted prefix-scan progress when inode + 256B head/boundary-tail signatures match so long
    // checkpoint-free sessions avoid re-scanning back to byte 0 on every turn.
    let nextCheckpointScan: CheckpointScanCache | null | undefined =
      checkpointScanEndOffset === 0 ? null : undefined;
    let checkpointScanBytes: number | undefined;
    if (
      (isNewUserTurn || isFinalReplyTurn || (trailingPlannerNoTools && !hitNonExplicitUser && lastPlanner !== null)) &&
      !lastCheckpoint &&
      checkpointScanEndOffset > 0
    ) {
      const prevScan = options.checkpointScan;
      let prevValid = false;
      let verifiedHeadSig = '';
      let verifiedHeadLen = 0;

      if (
        prevScan &&
        prevScan.sourcePath === sourcePath &&
        prevScan.ino === st.ino &&
        prevScan.headSig.length > 0 &&
        prevScan.tailSig.length > 0 &&
        prevScan.scannedUpTo > 0 &&
        prevScan.scannedUpTo <= st.size &&
        (prevScan.checkpoint === null || prevScan.checkpoint.byteOffset < checkpointScanEndOffset)
      ) {
        const prevSigLen = Math.min(prevScan.scannedUpTo, CHECKPOINT_SIG_BYTES);
        const curHead = hashSliceAt(fd, 0, prevSigLen);
        if (curHead && curHead === prevScan.headSig) {
          verifiedHeadSig = curHead;
          verifiedHeadLen = prevSigLen;
          const curTail = hashSliceAt(fd, prevScan.scannedUpTo - prevSigLen, prevSigLen);
          if (curTail && curTail === prevScan.tailSig) {
            prevValid = true;
          }
        }
      }

      let resolvedHit: CachedCheckpointAnchor | null = null;
      if (prevValid && prevScan && checkpointScanEndOffset <= prevScan.scannedUpTo) {
        resolvedHit = prevScan.checkpoint;
        nextCheckpointScan = prevScan;
        checkpointScanBytes = 0;
      } else if (prevValid && prevScan) {
        const gapScan = findLatestCheckpointBefore(fd, st.size, checkpointScanEndOffset, prevScan.scannedUpTo);
        checkpointScanBytes = gapScan.bytesScanned;
        resolvedHit = gapScan.hit ?? prevScan.checkpoint;
        const newSigLen = Math.min(checkpointScanEndOffset, CHECKPOINT_SIG_BYTES);
        const newHeadSig = newSigLen === verifiedHeadLen ? verifiedHeadSig : hashSliceAt(fd, 0, newSigLen);
        const newTailSig = hashSliceAt(fd, checkpointScanEndOffset - newSigLen, newSigLen);
        if (newHeadSig && newTailSig) {
          nextCheckpointScan = {
            sourcePath,
            ino: st.ino,
            headSig: newHeadSig,
            tailSig: newTailSig,
            scannedUpTo: checkpointScanEndOffset,
            checkpoint: resolvedHit,
          };
        }
      } else {
        const fullScan = findLatestCheckpointBefore(fd, st.size, checkpointScanEndOffset, 0);
        checkpointScanBytes = fullScan.bytesScanned;
        resolvedHit = fullScan.hit;
        const newSigLen = Math.min(checkpointScanEndOffset, CHECKPOINT_SIG_BYTES);
        const newHeadSig = hashSliceAt(fd, 0, newSigLen);
        const newTailSig = hashSliceAt(fd, checkpointScanEndOffset - newSigLen, newSigLen);
        if (newHeadSig && newTailSig) {
          nextCheckpointScan = {
            sourcePath,
            ino: st.ino,
            headSig: newHeadSig,
            tailSig: newTailSig,
            scannedUpTo: checkpointScanEndOffset,
            checkpoint: resolvedHit,
          };
        }
      }

      if (resolvedHit) {
        lastCheckpoint = {
          stepIndex: resolvedHit.stepIndex,
          createdAtMs: resolvedHit.createdAtMs,
          summaryTokens: resolvedHit.summaryTokens,
        };
      }
      if (
        !isFinalReplyTurn &&
        trailingNonMetaType === 'PLANNER_RESPONSE' &&
        trailingPlannerNoTools &&
        !hitNonExplicitUser &&
        lastPlanner !== null &&
        lastCheckpoint !== null &&
        lastPlanner.stepIndex > lastCheckpoint.stepIndex
      ) {
        isFinalReplyTurn = true;
      }
    }

    const epochId = lastCheckpoint ? lastCheckpoint.stepIndex : 0;
    const postCompactPending = Boolean(
      lastCheckpoint && (!lastPlanner || lastCheckpoint.stepIndex > lastPlanner.stepIndex),
    );
    const currentCtxTokens = postCompactPending
      ? (lastCheckpoint?.summaryTokens ?? 0) + POST_COMPACT_BASE_TOKENS
      : lastPlanner?.promptTokens ?? 0;
    const referenceActivityMs = postCompactPending
      ? lastCheckpoint?.createdAtMs || lastPlanner?.createdAtMs || 0
      : lastPlanner?.createdAtMs || 0;

    const lastCompletedTurn: LastCompletedTurnSummary | undefined =
      isNewUserTurn && !postCompactPending && (lastTurnAssistantText || lastTurnUserText)
        ? {
            userText: lastTurnUserText,
            assistantText: lastTurnAssistantText,
            completedAtMs: lastTurnAssistantAtMs || lastPlanner?.createdAtMs || 0,
          }
        : undefined;
    const hasUnfinishedSteps = Boolean(
      latestUpdateSteps?.some((s) => s.status === 'in_progress' || s.status === 'pending' || s.status === 'failed'),
    );
    const pendingSteps = hasUnfinishedSteps && latestUpdateSteps ? latestUpdateSteps : undefined;

    return {
      sourcePath,
      isNewUserTurn,
      isFinalReplyTurn,
      currentUserStepIndex,
      currentUserMediaCount,
      currentUserCreatedAtMs,
      lastPlanner,
      lastCheckpoint,
      epochId,
      postCompactPending,
      currentCtxTokens,
      referenceActivityMs,
      priorMediaInWindow,
      ...(lastCompletedTurn ? { lastCompletedTurn } : {}),
      ...(pendingSteps ? { pendingSteps } : {}),
      ...(nextCheckpointScan !== undefined ? { checkpointScan: nextCheckpointScan } : {}),
      ...(checkpointScanBytes !== undefined ? { checkpointScanBytes } : {}),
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
