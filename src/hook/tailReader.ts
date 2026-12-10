import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { estimateTextTokens } from '../server/transcriptIO.ts';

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
}

const POST_COMPACT_BASE_TOKENS = 25_000;
const INITIAL_TAIL_BYTES = 262_144; // 256 KB
const MAX_TAIL_BYTES = 4 * 1024 * 1024; // 4 MB
const CHECKPOINT_SCAN_CHUNK = 1024 * 1024; // 1 MB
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
function readJsonLineAt(fd: number, fileSize: number, hitOffset: number): Record<string, unknown> | null {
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
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Fast backward scan for the latest successful CHECKPOINT preceding `beforeByteOffset`.
 * Uses Buffer.lastIndexOf so even a 10MB+ transcript scans in ~2-4ms without JSON.parsing unrelated lines.
 */
function findLatestCheckpointBefore(fd: number, fileSize: number, beforeByteOffset: number): CheckpointAnchor | null {
  const overlap = CHECKPOINT_NEEDLE.length;
  let end = Math.min(fileSize, beforeByteOffset);
  while (end > 0) {
    const start = Math.max(0, end - CHECKPOINT_SCAN_CHUNK);
    const len = Math.min(fileSize, end + overlap) - start;
    if (len <= 0) break;
    const buf = Buffer.allocUnsafe(len);
    const n = readSync(fd, buf, 0, len, start);
    if (n <= 0) break;
    const slice = buf.subarray(0, n);

    let searchFrom = Math.min(n - 1, end - start);
    while (searchFrom >= 0) {
      const idx = slice.lastIndexOf(CHECKPOINT_NEEDLE, searchFrom);
      if (idx === -1) break;
      const absPos = start + idx;
      if (absPos < beforeByteOffset) {
        const obj = readJsonLineAt(fd, fileSize, absPos);
        if (obj && isSuccessfulCheckpoint(obj)) {
          return parseCheckpointAnchor(obj, 0);
        }
      }
      searchFrom = idx - 1;
    }

    if (start === 0) break;
    end = start;
  }
  return null;
}

export function readTranscriptTail(transcriptPath: string): TranscriptTailSummary | null {
  const sourcePath = resolveFullTranscriptPath(transcriptPath);
  if (!sourcePath) return null;

  let fd: number | undefined;
  try {
    const st = statSync(sourcePath);
    if (!st.isFile() || st.size <= 0) return null;
    fd = openSync(sourcePath, 'r');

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

    // Keep epochId stable even when the latest CHECKPOINT scrolled beyond (or straddled) the tail window
    if (
      (isNewUserTurn || isFinalReplyTurn || (trailingPlannerNoTools && !hitNonExplicitUser && lastPlanner !== null)) &&
      !lastCheckpoint &&
      checkpointScanEndOffset > 0
    ) {
      lastCheckpoint = findLatestCheckpointBefore(fd, st.size, checkpointScanEndOffset);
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
