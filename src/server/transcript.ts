import { readFileSync } from 'node:fs';
import type {
  AssistantKind,
  CategoryBreakdownMap,
  CheckpointRecord,
  CommandRecord,
  ContextCategory,
  ContextEventRecord,
  FileOpRecord,
  MilestoneRecord,
  ModelAggregate,
  RequestRecord,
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
import { CACHE_GUARD_PREFIX } from '../shared/cacheSurvival.ts';
import { CONTEXT_SPIKE_THRESHOLD, emptyBreakdown } from '../shared/categories.ts';
import { extractCommandRecords, parseToolTimingFromOutput } from './commandParser.ts';
import { extractFileOps } from './fileOpsParser.ts';
import {
  describeToolCall,
  distributeInteger,
  estimateTextTokens,
  extractUserPreview,
  inferContextWindow,
  normalizeArgs,
  type NormalizedToolCall,
  type OffsetEntry,
  oneLine,
  parseToolCalls,
  parseTranscriptBuffer,
  type RawStepRecord,
  readStepDetail,
  recordCompactionObservation,
  resolveCompactionThreshold,
  resolveTranscriptPath,
  shortModelName,
  truncateArgsForDisplay,
  UUID_RE,
} from './transcriptIO.ts';
import {
  collectWorkspaceDirs,
  getLocalConfigRef,
  inferWorkspaceRoots,
  LOCAL_CONFIG_TTL_MS,
  peekWorkspaceRootFromResolved,
  registerProjectName,
} from './workspaceConfig.ts';

export {
  distributeInteger,
  estimateTextTokens,
  inferContextWindow,
  invalidateConversationDirCache,
  listRecentConversations,
  oneLine,
  parseTranscriptBuffer,
  peekConversationPromptSnippet,
  readStepDetail,
  resolveTranscriptPath,
  shortModelName,
} from './transcriptIO.ts';

export {
  getLocalConfigRef,
  getLocalSkillCatalog,
  loadRuleDetail,
  projectNameFromWorkspaceRoot,
  registerProjectName,
  resolveProjectDisplay,
} from './workspaceConfig.ts';

const SKILL_PATH_RE = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/;
const TOOL_OUTPUT_TS_HEADER_RE = /^(?:\s*(?:Created|Completed)\s+At:\s*\d{4}-\d{2}-\d{2}[T\s][^\r\n]*(?:\r?\n|$))+/;
const SUBAGENT_CONV_ID_RE =
  /(?:"conversationId"|conversationId)\s*[:=]\s*"?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"?/i;
const CACHE_MAX_ENTRIES = 64;
const IDLE_GAP_MS = 120_000;
const ERROR_STEP_STATUSES = new Set(['ERROR', 'FAILED']);
const CANCELED_STEP_STATUSES = new Set(['CANCELED', 'CANCELLED', 'ABORTED']);

function isErrorStatus(status: string): boolean {
  return ERROR_STEP_STATUSES.has(status.toUpperCase());
}

function isCanceledStatus(status: string): boolean {
  return CANCELED_STEP_STATUSES.has(status.toUpperCase());
}

function isNonSuccessStatus(status: string): boolean {
  return isErrorStatus(status) || isCanceledStatus(status);
}

function safeNonNegInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function stripToolOutputTimestampHeader(text: string): string {
  if (!text) return '';
  const stripped = text.replace(TOOL_OUTPUT_TS_HEADER_RE, '').trimStart();
  return stripped || text;
}

interface CachedMatchedTool extends NormalizedToolCall {
  truncated?: boolean;
}

interface CacheEntry {
  key: string;
  path: string;
  sourceFile: string;
  offsets: OffsetEntry[];
  offsetMap: Map<number, OffsetEntry>;
  matchedToolByStep: Map<number, CachedMatchedTool>;
  localConfigBuiltAt: number;
  snapshot: SessionSnapshot;
}

const parseCache = new Map<string, CacheEntry>();

export function peekConversationWorkspaceRoot(appData: string, convId: string): string {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return '';
  const key = `${resolved.path}:${resolved.stat.mtime}:${resolved.stat.size}:${resolved.stat.ino}`;
  const hit = parseCache.get(resolved.path);
  const parsedRoot = hit && hit.key === key ? hit.snapshot.summary.workspaceRoot : undefined;
  return peekWorkspaceRootFromResolved(convId, resolved, parsedRoot);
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
  excludeFromPrompt?: boolean;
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
    forceLocalConfig?: boolean;
    matchedToolOut?: Map<number, CachedMatchedTool>;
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
    forceLocalConfig = false,
    matchedToolOut,
  } = meta;

  const steps: InternalStep[] = [];
  let pendingCalls: NormalizedToolCall[] = [];
  let pendingIdx = 0;
  let currentTurn = 0;
  let maxSeenStepIndex = -1;

  // Pass 1: Normalize all steps and pair GENERIC results with preceding PLANNER_RESPONSE.tool_calls
  for (let i = 0; i < rawStepsInput.length; i++) {
    const entry = rawStepsInput[i];
    const isWrapped = 'obj' in entry && entry.obj && typeof entry.obj === 'object' && 'offsetEntry' in entry;
    const raw = (isWrapped ? (entry as RawStepRecord).obj : entry) as Record<string, unknown>;
    const validStepIdx =
      typeof raw.step_index === 'number' && Number.isFinite(raw.step_index) && raw.step_index >= 0
        ? Math.floor(raw.step_index)
        : null;
    const offsetEntry: OffsetEntry = isWrapped
      ? (entry as RawStepRecord).offsetEntry
      : {
          stepIndex: validStepIdx ?? Math.max(i, maxSeenStepIndex + 1),
          lineIndex: i,
          start: 0,
          length: 0,
        };

    const type = typeof raw.type === 'string' ? raw.type : '';
    const source = typeof raw.source === 'string' ? raw.source : '';
    const status = typeof raw.status === 'string' ? raw.status : '';
    const createdAt = typeof raw.created_at === 'string' ? raw.created_at : '';
    const parsedTime = createdAt ? Date.parse(createdAt) : 0;
    const time = Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : 0;
    const stepIndex = validStepIdx ?? offsetEntry.stepIndex;
    if (stepIndex > maxSeenStepIndex) maxSeenStepIndex = stepIndex;

    if (type === 'USER_INPUT') {
      currentTurn++;
    }
    const turn = Math.max(1, currentTurn);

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
        if (matchedToolOut) {
          const { args: dispArgs, truncated } = truncateArgsForDisplay(matchedTool.args);
          matchedToolOut.set(stepIndex, {
            name: matchedTool.name,
            label: matchedTool.label,
            args: dispArgs,
            truncated,
          });
        }
      }
      cat = 'tool';
      const tName = matchedTool?.name || '';
      const tArgs = matchedTool?.args || {};

      // Isolate skill loads into first-class 'skill' category (matching dsh-context!)
      const stepFailed = isNonSuccessStatus(status) || Boolean(errorStr);
      if (!stepFailed && (tName === 'read_file' || tName === 'view_file')) {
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
      preview = oneLine(stripToolOutputTimestampHeader(errorStr || contentStr), 240);
    } else if (type === 'CHECKPOINT') {
      if (!isNonSuccessStatus(status) && !errorStr) {
        pendingCalls = [];
        pendingIdx = 0;
        cat = 'checkpoint';
        label = 'Compaction Checkpoint';
        preview = oneLine(contentStr, 240);
      } else {
        cat = 'inject';
        form = 'error';
        label = 'Failed Checkpoint';
        preview = oneLine(errorStr || contentStr, 240);
      }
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
      const isCacheGuardNotice =
        source === 'SYSTEM_SDK' && (errorStr || contentStr).trimStart().startsWith(CACHE_GUARD_PREFIX);
      cat = 'inject';
      form = isCacheGuardNotice ? 'runtime-notice' : 'error';
      label = isCacheGuardNotice ? 'Cache Guard' : 'Error Message';
      preview = oneLine(errorStr || contentStr, 240);
    } else {
      cat = 'inject';
      form = type.toLowerCase() || 'context';
      preview = oneLine(contentStr || errorStr, 240);
    }

    const inputTokens = safeNonNegInt(raw.input_tokens);
    const cacheReadTokens = safeNonNegInt(raw.cache_read_tokens);
    const outputTokens = safeNonNegInt(raw.output_tokens);
    const promptTokens = type === 'PLANNER_RESPONSE' ? inputTokens + cacheReadTokens : 0;

    let estTokens = 0;
    const isCacheGuardNotice =
      type === 'ERROR_MESSAGE' &&
      source === 'SYSTEM_SDK' &&
      (errorStr || contentStr).trimStart().startsWith(CACHE_GUARD_PREFIX);
    if (type === 'PLANNER_RESPONSE') {
      estTokens = rawAnswerTokens + rawCallTokens + mediaTokens;
      if (estTokens === 0 && outputTokens > 0) estTokens = 1;
    } else if (isCacheGuardNotice) {
      // Cache Guard errorMessage notices are never sent to the model (0 prompt tokens)
      estTokens = 0;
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
      hasError: isCacheGuardNotice ? false : isErrorStatus(status) || type === 'ERROR_MESSAGE' || Boolean(errorStr),
      ...(isCacheGuardNotice ? { excludeFromPrompt: true } : {}),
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
    if (steps[i].type === 'CHECKPOINT' && !steps[i].hasError && !isCanceledStatus(steps[i].status)) cpIndices.push(i);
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
        if (steps[j].cat === 'checkpoint') break;
        if (steps[j].type === 'PLANNER_RESPONSE' && steps[j].promptTokens > 0) {
          beforeTokens = steps[j].promptTokens;
          break;
        }
      }
    }
    let nextPlanner: InternalStep | null = null;
    for (let j = cpIdx + 1; j < steps.length; j++) {
      if (steps[j].cat === 'checkpoint') break;
      if (steps[j].type === 'PLANNER_RESPONSE' && steps[j].promptTokens > 0) {
        nextPlanner = steps[j];
        break;
      }
    }
    let cpModel = s.model;
    if (!cpModel) {
      for (let j = cpIdx - 1; j >= 0; j--) {
        if (steps[j].type === 'PLANNER_RESPONSE' && steps[j].model) {
          cpModel = steps[j].model;
          break;
        }
      }
    }
    if (!cpModel && nextPlanner?.model) cpModel = nextPlanner.model;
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
      ...(cpModel ? { model: cpModel } : {}),
      ...(s.inputTokens > 0 ? { inputTokens: s.inputTokens } : {}),
      ...(s.cacheReadTokens > 0 ? { cacheReadTokens: s.cacheReadTokens } : {}),
      ...(s.outputTokens > 0 ? { outputTokens: s.outputTokens } : {}),
    });
  }

  // Pass 3: Per-epoch interval-anchored token attribution + per-request exact breakdown
  const reqBreakdownByIdx = new Map<number, CategoryBreakdownMap>();
  let hasPendingTail = false;
  let pendingTailEstTokens = 0;
  let currentPromptTokens = 0;
  let currentPromptEstimated = false;
  let lastObservedBaselineTokens = 0;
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
        if (ep.cpIdx >= 0) {
          // Immediately after /compact (before the next PLANNER_RESPONSE):
          // estimate active context from prior epoch system baseline + checkpoint summary tokens
          const cpStep = steps[ep.cpIdx];
          const cpTok = cpStep.outputTokens > 0 ? cpStep.outputTokens : estimateTextTokens(cpStep.rawContent);
          ep.checkpointTokens = cpTok;
          ep.baselineTokens = lastObservedBaselineTokens;
          cpStep.tokens = cpTok;
          activeCurrentBreakdown = {
            ...emptyBreakdown(),
            system: ep.baselineTokens,
            checkpoint: cpTok,
          };
          currentPromptTokens = ep.baselineTokens + cpTok;
          currentPromptEstimated = currentPromptTokens > 0;
        }
        let pendingCount = 0;
        for (let i = ep.startIdx; i < ep.endIdx; i++) {
          if (steps[i].cat !== 'checkpoint' && !steps[i].excludeFromPrompt) {
            steps[i].pendingInNextPrompt = true;
            pendingTailEstTokens += steps[i].estTokens;
            pendingCount++;
          }
        }
        hasPendingTail = pendingCount > 0;
      } else {
        for (let i = ep.startIdx; i < ep.endIdx; i++) {
          steps[i].tokens = steps[i].estTokens;
        }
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
      if (steps[i].cat !== 'checkpoint' && !steps[i].excludeFromPrompt) preSteps.push(steps[i]);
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
      const intervalSteps = steps.slice(prevP.idx, currP.idx).filter((s) => !s.excludeFromPrompt);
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
      } else if (intervalSteps.length > 0) {
        // Prompt shrunk (e.g. ephemeral injection evicted): keep relative estimates for Pass 3 conservation scaling
        for (const st of intervalSteps) st.tokens = st.estTokens;
      }
    }

    // Tail of active epoch after latest planner
    if (isActive) {
      currentPromptTokens = latestP.promptTokens;
      hasPendingTail = false;
      for (let i = latestP.idx + 1; i < ep.endIdx; i++) {
        if (!steps[i].excludeFromPrompt) {
          hasPendingTail = true;
          break;
        }
      }
      for (let i = latestP.idx; i < ep.endIdx; i++) {
        steps[i].tokens = 0;
        if (steps[i].excludeFromPrompt) {
          steps[i].pendingInNextPrompt = false;
          continue;
        }
        steps[i].pendingInNextPrompt = true;
        if (hasPendingTail) pendingTailEstTokens += steps[i].estTokens;
      }
    } else {
      // Historical epoch tail steps before next compaction keep raw estimates
      for (let i = latestP.idx; i < ep.endIdx; i++) {
        steps[i].tokens = steps[i].excludeFromPrompt ? 0 : steps[i].estTokens;
      }
    }

    // Compute strictly conserved 7-category breakdown AT EACH planner in this epoch
    for (const p of epPlanners) {
      const rawCat = emptyBreakdown();
      let baseTok = ep.baselineTokens;
      let cpTok = ep.checkpointTokens;
      for (let i = ep.startIdx; i < p.idx; i++) {
        const s = steps[i];
        if (s.cat === 'checkpoint') continue;
        rawCat[s.cat] += s.tokens;
      }

      if (baseTok + cpTok > p.promptTokens) {
        const actualFive = rawCat.user + rawCat.inject + rawCat.skill + rawCat.assistant + rawCat.tool;
        if (actualFive > 0) {
          const [bAdj, cAdj, uA, iA, sA, aA, tA] = distributeInteger(p.promptTokens, [
            baseTok,
            cpTok,
            rawCat.user,
            rawCat.inject,
            rawCat.skill,
            rawCat.assistant,
            rawCat.tool,
          ]);
          baseTok = bAdj;
          cpTok = cAdj;
          rawCat.user = uA;
          rawCat.inject = iA;
          rawCat.skill = sA;
          rawCat.assistant = aA;
          rawCat.tool = tA;
        } else {
          const [bAdj, cAdj] = distributeInteger(p.promptTokens, [baseTok, cpTok]);
          baseTok = bAdj;
          cpTok = cAdj;
          rawCat.user = 0;
          rawCat.inject = 0;
          rawCat.skill = 0;
          rawCat.assistant = 0;
          rawCat.tool = 0;
        }
      } else {
        const targetFive = Math.max(0, p.promptTokens - baseTok - cpTok);
        const actualFive = rawCat.user + rawCat.inject + rawCat.skill + rawCat.assistant + rawCat.tool;
        if (actualFive === 0 && targetFive > 0) {
          baseTok += targetFive;
        } else if (actualFive !== targetFive) {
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
      if (p === latestP && bd.system > 0) {
        lastObservedBaselineTokens = bd.system;
      }
      if (isActive && p === latestP) {
        activeCurrentBreakdown = bd;
      }
    }

    // Reconcile active-window non-pending step tokens with conserved activeCurrentBreakdown so Hotspots/Treemap/live stats match strictly
    if (isActive) {
      if (ep.cpIdx >= 0) {
        steps[ep.cpIdx].tokens = activeCurrentBreakdown.checkpoint;
      }
      for (const cat of ['user', 'inject', 'skill', 'assistant', 'tool'] as const) {
        const target = activeCurrentBreakdown[cat];
        const catSteps: InternalStep[] = [];
        let curSum = 0;
        for (let i = ep.startIdx; i < latestP.idx; i++) {
          const st = steps[i];
          if (st.cat === cat && !st.pendingInNextPrompt && !st.excludeFromPrompt) {
            catSteps.push(st);
            curSum += st.tokens;
          }
        }
        if (catSteps.length > 0 && curSum !== target) {
          const scaled = distributeInteger(
            target,
            catSteps.map((st) => Math.max(1, st.tokens || st.estTokens)),
          );
          for (let m = 0; m < catSteps.length; m++) {
            catSteps[m].tokens = scaled[m];
          }
        }
      }
    }
  }

  // Populate estimated post-compaction footprint on the active checkpoint while awaiting next PLANNER_RESPONSE
  if (currentPromptEstimated && currentPromptTokens > 0) {
    const activeCp = checkpoints.find((c) => c.isActive);
    if (activeCp && activeCp.afterTokens === 0) {
      activeCp.estimatedAfterTokens = currentPromptTokens;
      if (activeCp.beforeTokens > 0) {
        activeCp.estimatedSavedTokens = Math.max(0, activeCp.beforeTokens - currentPromptTokens);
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
  let timedOutputTokens = 0;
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
  const stepDisplayTokens = (st: InternalStep): number => (st.pendingInNextPrompt ? st.estTokens : st.tokens);

  let lastPlannerIdx = -1;
  let prevActiveEnd = 0;

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];

    if (s.type === 'CHECKPOINT' && !s.hasError && !isCanceledStatus(s.status)) {
      const cp = checkpoints.find((c) => c.stepIndex === s.stepIndex);
      const observedSaved = cp && cp.savedTokens > 0 ? cp.savedTokens : 0;
      const estSaved = observedSaved === 0 && cp?.estimatedSavedTokens && cp.estimatedSavedTokens > 0 ? cp.estimatedSavedTokens : 0;
      const displaySaved = observedSaved || estSaved;
      events.push({
        id: `ev-cp-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: s.turn,
        step: turnStepCounters.get(s.turn) || 0,
        kind: 'compaction',
        label:
          observedSaved > 0
            ? `Context compacted (saved ${observedSaved.toLocaleString()} tok)`
            : estSaved > 0
              ? `Context compacted (est. saved ~${estSaved.toLocaleString()} tok)`
              : 'Context compacted',
        detail: cp?.preview,
        tokensDelta: displaySaved > 0 ? -displaySaved : undefined,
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
        detail:
          observedSaved > 0
            ? `Saved ${observedSaved.toLocaleString()} tok`
            : estSaved > 0
              ? `Est. saved ~${estSaved.toLocaleString()} tok`
              : 'Compaction checkpoint',
        value: displaySaved || undefined,
      });
      const cpPrompt = s.inputTokens + s.cacheReadTokens;
      const cpBilled = cpPrompt + s.outputTokens;
      if (cpBilled > 0) {
        sessionInputTokens += s.inputTokens;
        sessionCacheReadTokens += s.cacheReadTokens;
        totalOutputTokens += s.outputTokens;
        generatedAnswerTokens += s.outputTokens;
        const cpModelKey = cp?.model || prevTurnModel || 'unknown';
        let cpAgg = modelAgg.get(cpModelKey);
        if (!cpAgg) {
          cpAgg = {
            model: cpModelKey,
            shortName: shortModelName(cpModelKey),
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
          modelAgg.set(cpModelKey, cpAgg);
        }
        cpAgg.inputTokens += s.inputTokens;
        cpAgg.cacheReadTokens += s.cacheReadTokens;
        cpAgg.totalPromptTokens += cpPrompt;
        cpAgg.outputTokens += s.outputTokens;
      }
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
        kind: s.hasError || s.form === 'error' ? 'error' : 'inject',
        label: s.label,
        detail: s.preview,
        tokensDelta: stepDisplayTokens(s),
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
    } else if (!isPostCheckpoint && globalStepCounter > 1 && deltaTokens >= CONTEXT_SPIKE_THRESHOLD) {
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
      let latestPrevT = 0;
      let earliestPrevT = 0;
      for (let j = Math.max(0, lastPlannerIdx); j < i; j++) {
        const prevT = steps[j].toolTiming?.endMs || steps[j].time;
        if (prevT > 0) {
          if (earliestPrevT === 0 || prevT < earliestPrevT) earliestPrevT = prevT;
          if ((s.time <= 0 || prevT <= s.time) && prevT > latestPrevT) {
            latestPrevT = prevT;
          }
        }
      }
      const prevT = latestPrevT || earliestPrevT;
      if (prevT > 0) {
        if (prevActiveEnd > 0 && prevT > prevActiveEnd && prevT - prevActiveEnd >= IDLE_GAP_MS) {
          totalIdleCarvedMs += prevT - prevActiveEnd;
        }
        if (s.time > 0 && s.time - prevT >= IDLE_GAP_MS) {
          totalIdleCarvedMs += s.time - prevT;
          stepStartMs = s.time;
        } else if (s.time <= 0 || prevT <= s.time) {
          stepStartMs = prevT;
        }
      } else if (prevActiveEnd > 0 && s.time > prevActiveEnd && s.time - prevActiveEnd >= IDLE_GAP_MS) {
        totalIdleCarvedMs += s.time - prevActiveEnd;
      }
    }

    // Collect paired GENERIC steps immediately following this planner
    const toolIntervals: Array<[number, number]> = [];
    let batchHasError = s.hasError;
    let earliestToolStart = Infinity;
    let latestToolEnd = 0;

    for (let j = i + 1; j < steps.length; j++) {
      const next = steps[j];
      if (next.type === 'PLANNER_RESPONSE' || next.type === 'USER_INPUT' || next.cat === 'checkpoint') break;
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

    // Determine LLM generation duration: from stepStartMs to earliestToolStart (if tools ran) or s.time.
    // Requests without a reliable sub-idle interval (same-second timestamps or >= IDLE_GAP_MS gaps)
    // keep llmMs = 0 so both numerator (timedOutputTokens) and denominator exclude them from tps,
    // while full outputTokens still count toward billing ledgers.
    let llmMs = 0;
    if (s.time > 0) {
      const llmEnd = Number.isFinite(earliestToolStart) && earliestToolStart >= s.time ? earliestToolStart : s.time;
      const rawLlm = llmEnd - stepStartMs;
      if (rawLlm > 0 && rawLlm < IDLE_GAP_MS) {
        llmMs = rawLlm;
      }
    }
    const toolBusyMs = mergeBusyIntervals(toolIntervals);
    const activeEnd = Math.max(s.time, latestToolEnd, stepStartMs + llmMs);
    const spanWall = s.time > 0 ? Math.max(0, activeEnd - stepStartMs) : llmMs + toolBusyMs;
    const overheadMs = spanWall < IDLE_GAP_MS ? Math.max(0, spanWall - llmMs - toolBusyMs) : 0;
    const activeMs = llmMs + toolBusyMs + overheadMs;
    const tps = llmMs > 0 && s.outputTokens > 0 ? Math.round((s.outputTokens / (llmMs / 1000)) * 10) / 10 : 0;

    totalLlmMs += llmMs;
    if (llmMs > 0) timedOutputTokens += s.outputTokens;
    totalToolBusyMs += toolBusyMs;
    totalOverheadMs += overheadMs;
    if (activeEnd > prevActiveEnd) prevActiveEnd = activeEnd;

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
        if (steps[j].gone === undefined || steps[j].gone! > s.stepIndex) {
          opener = {
            seq: steps[j].stepIndex,
            text: steps[j].preview || steps[j].label,
            tokens: stepDisplayTokens(steps[j]),
          };
        }
        break;
      }
      if (steps[j].turn < s.turn) break;
    }

    const inputs: StepBrief['inputs'] = [];
    for (let j = lastPlannerIdx + 1; j < i; j++) {
      const st = steps[j];
      if (st.type === 'USER_INPUT' && opener && st.stepIndex === opener.seq) continue;
      if (st.cat === 'checkpoint' || st.excludeFromPrompt) continue;
      if (st.gone !== undefined && st.gone <= s.stepIndex) continue;
      inputs.push({
        seq: st.stepIndex,
        cat: st.cat,
        label: st.label,
        tool: st.toolName || undefined,
        err: st.hasError || undefined,
        tokens: stepDisplayTokens(st),
      });
    }

    const response: StepBrief['response'] = {
      seq: s.stepIndex,
      text: s.preview || s.label,
      calls: s.calls.map((c) => c.name),
      tokens: s.outputTokens || stepDisplayTokens(s),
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
  const fileUriCache = new Map<string, string | null>();

  for (const s of steps) {
    if (s.type === 'USER_INPUT') humanInputs++;
    if (s.type === 'PLANNER_RESPONSE' && s.assistantKind === 'answer') {
      answers++;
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
    const stepTok = stepDisplayTokens(s);
    tg.count += 1;
    tg.tokens += stepTok;
    if (s.hasError) tg.errors = (tg.errors || 0) + 1;
    tg.lastTime = Math.max(tg.lastTime || 0, s.time);
    toolGroups.set(tName, tg);

    if (s.skillName) {
      const sg = skillGroups.get(s.skillName) || {
        name: s.skillName,
        count: 0,
        tokens: 0,
        path: String(tc?.args?.Path || tc?.args?.AbsolutePath || tc?.args?.TargetFile || tc?.args?.path || ''),
        lastTime: s.time,
      };
      sg.count += 1;
      sg.tokens += stepTok;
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
        tokensDelta: stepTok,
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
      mg.tokens += stepTok;
      if (s.hasError) mg.errors = (mg.errors || 0) + 1;
      mcpGroups.set(mKey, mg);
    }

    if (tc) {
      // File ops (treat canceled tool calls as non-success so unapplied edits do not count as writes)
      const fOps = extractFileOps({
        seq: s.stepIndex,
        turn: ts.turn,
        step: ts.step,
        time: s.time,
        toolName: tName,
        args: tc.args,
        output: s.rawContent || s.rawError,
        err: s.hasError || isCanceledStatus(s.status),
        tokens: stepTok,
        inActiveWindow: s.inActiveWindow,
        uriCache: fileUriCache,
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
        tokens: stepTok,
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

      // Subagents (keep failed attempts in snap.subagents so Fleet records failed tasks,
      // but only emit "Spawned subagent" timeline events/milestones on non-error invocations)
      if (tName === 'invoke_subagent') {
        const rawText = s.rawContent || s.preview || '';
        const explicitMatch = rawText.match(SUBAGENT_CONV_ID_RE);
        const uuidMatch = explicitMatch || rawText.match(UUID_RE);
        const subId = explicitMatch ? explicitMatch[1] : uuidMatch ? uuidMatch[0] : '';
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
        const subFailed = s.hasError || isCanceledStatus(s.status);
        subagents.push({
          stepIndex: s.stepIndex,
          role,
          typeName: String(tc.args.TypeName || ''),
          model: String(tc.args.Model || 'inherit'),
          conversationId: subId,
          ...(clippedPrompt ? { prompt: clippedPrompt } : {}),
          tokens: stepTok,
          status: s.hasError ? 'ERROR' : s.status,
          time: s.time,
        });
        if (!subFailed) {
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
            tokensDelta: stepTok,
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
        tokensDelta: stepTok,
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

  let minTime = Infinity;
  let maxTime = 0;
  for (const s of steps) {
    if (s.time > 0) {
      if (s.time < minTime) minTime = s.time;
      if (s.time > maxTime) maxTime = s.time;
    }
    if (s.toolTiming) {
      if (s.toolTiming.startMs > 0 && s.toolTiming.startMs < minTime) minTime = s.toolTiming.startMs;
      if (s.toolTiming.endMs > maxTime) maxTime = s.toolTiming.endMs;
    }
  }
  const firstTime = Number.isFinite(minTime) ? minTime : 0;
  const lastTime = maxTime > 0 ? maxTime : firstTime;
  const activeMs = totalLlmMs + totalToolBusyMs + totalOverheadMs;
  const wallMs = firstTime > 0 && lastTime >= firstTime ? Math.max(lastTime - firstTime, activeMs) : activeMs;
  const overallTps =
    totalLlmMs > 0 && timedOutputTokens > 0
      ? Math.round((timedOutputTokens / (totalLlmMs / 1000)) * 10) / 10
      : 0;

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
    ...(s.excludeFromPrompt ? { excludeFromPrompt: true } : {}),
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
    if (op.err) continue;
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
    timedOutputTokens,
    tps: overallTps,
    llmCalls: requests.length,
    toolCalls: toolCallsCount,
    spans: timingSpans,
  };

  const sortTally = (m: Map<string, TallyItem>): TallyItem[] =>
    [...m.values()].sort((a, b) => b.count - a.count || b.tokens - a.tokens || a.name.localeCompare(b.name));

  const workspaceRoots = inferWorkspaceRoots(fileOps, commands);
  const activeWorkspaceDirs = collectWorkspaceDirs(fileOps, commands);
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

  const latestCpTime = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1].time : 0;
  const lastActivityTime = Math.max(latestReq ? latestReq.time : 0, latestCpTime);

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
      ...(currentPromptEstimated ? { currentPromptEstimated: true } : {}),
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
      ...(lastActivityTime > 0 ? { lastActivityTime } : {}),
      generatedReasoning,
      generatedAnswerTokens,
      generatedCallTokens,
      running,
      project,
      workspaceRoot: primaryWorkspaceRoot,
      hasFleet: subagents.length > 0,
      subagentCount: subagents.filter((sub) => !isNonSuccessStatus(sub.status) || Boolean(sub.conversationId)).length,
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
    localConfigRef: includeLocalConfig ? getLocalConfigRef(workspaceRoots, forceLocalConfig, activeWorkspaceDirs) : null,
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
  options: {
    includeLocalConfig?: boolean;
    forceLocalConfig?: boolean;
    cacheOnMiss?: boolean;
    title?: string;
    running?: boolean;
    project?: string;
  } = {},
): SessionSnapshot | null {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return null;
  const { path, sourceFile, stat } = resolved;
  const key = `${path}:${stat.mtime}:${stat.size}:${stat.ino}`;

  const hit = parseCache.get(path);
  if (hit && hit.key === key) {
    const s0 = hit.snapshot.summary;
    const now = Date.now();
    const latestComp = resolveCompactionThreshold(s0.model, s0.contextWindow, s0.maxOutputTokens);
    const wantCfg = options.includeLocalConfig !== false;
    const cfgStale =
      wantCfg &&
      (!hit.snapshot.localConfigRef ||
        options.forceLocalConfig === true ||
        now - hit.localConfigBuiltAt >= LOCAL_CONFIG_TTL_MS);
    const needComp =
      s0.compactionThreshold !== latestComp.threshold ||
      s0.compactionThresholdSource !== latestComp.source ||
      s0.compactionThresholdSamples !== latestComp.samples;
    if (cfgStale || needComp) {
      if (cfgStale) hit.localConfigBuiltAt = now;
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
        ...(cfgStale
          ? {
              localConfigRef: getLocalConfigRef(
                inferWorkspaceRoots(hit.snapshot.fileOps, hit.snapshot.commands),
                options.forceLocalConfig === true,
                collectWorkspaceDirs(hit.snapshot.fileOps, hit.snapshot.commands),
              ),
            }
          : {}),
      };
    }
    setParseCache(path, hit);
    const snap = hit.snapshot;
    const needTitle = options.title !== undefined && options.title !== snap.title;
    const needRunning = options.running !== undefined && options.running !== snap.summary.running;
    const needProject = options.project !== undefined && options.project !== snap.summary.project;
    if (needTitle || needRunning || needProject) {
      return {
        ...snap,
        title: options.title !== undefined ? options.title : snap.title,
        summary: {
          ...snap.summary,
          running: options.running !== undefined ? options.running : snap.summary.running,
          project: options.project !== undefined ? options.project : snap.summary.project,
        },
      };
    }
    return snap;
  }

  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch {
    return null;
  }

  const { rawSteps, offsets } = parseTranscriptBuffer(buf);
  const etag = `${convId}|${sourceFile}|${stat.mtime}:${stat.size}:${stat.ino}`;
  const includeCfg = options.includeLocalConfig !== false;
  const matchedToolByStep = new Map<number, CachedMatchedTool>();
  const snapshot = buildContextSnapshot(rawSteps, {
    conversationId: convId,
    sourceFile,
    etag,
    title: options.title,
    running: options.running,
    project: options.project,
    includeLocalConfig: includeCfg,
    forceLocalConfig: options.forceLocalConfig === true,
    matchedToolOut: matchedToolByStep,
  });

  if (options.cacheOnMiss !== false) {
    const offsetMap = new Map<number, OffsetEntry>();
    for (const off of offsets) offsetMap.set(off.stepIndex, off);

    setParseCache(path, {
      key,
      path,
      sourceFile,
      offsets,
      offsetMap,
      matchedToolByStep,
      localConfigBuiltAt: includeCfg ? Date.now() : 0,
      snapshot,
    });
  }

  return snapshot;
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
  const cachedTool = cached.matchedToolByStep.get(stepIndex);
  return {
    found: true,
    conversationId: convId,
    stepIndex,
    sourceFile: resolved.sourceFile,
    step: detail.step,
    matchedTool: cachedTool
      ? { name: cachedTool.name, label: cachedTool.label, args: cachedTool.args }
      : null,
    truncatedDisplay: detail.truncatedDisplay || Boolean(cachedTool?.truncated),
  };
}
