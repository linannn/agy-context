import type {
  AssistantKind,
  ContextCategory,
  SurfaceNode,
} from '../../shared/types.ts';
import { CACHE_GUARD_PREFIX } from '../../shared/cacheSurvival.ts';
import { parseToolTimingFromOutput } from '../commandParser.ts';
import {
  describeToolCall,
  estimateTextTokens,
  extractUserPreview,
  normalizeArgs,
  type NormalizedToolCall,
  type OffsetEntry,
  oneLine,
  parseToolCalls,
  type RawStepRecord,
  SUBAGENT_DISPATCH_MSG_RE,
  truncateArgsForDisplay,
} from './io.ts';

const SKILL_PATH_RE = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/;
const TOOL_OUTPUT_TS_HEADER_RE = /^(?:\s*(?:Created|Completed)\s+At:\s*\d{4}-\d{2}-\d{2}[T\s][^\r\n]*(?:\r?\n|$))+/;

const ERROR_STEP_STATUSES = new Set(['ERROR', 'FAILED']);
const CANCELED_STEP_STATUSES = new Set(['CANCELED', 'CANCELLED', 'ABORTED']);

export function isErrorStatus(status: string): boolean {
  return ERROR_STEP_STATUSES.has(status.toUpperCase());
}

export function isCanceledStatus(status: string): boolean {
  return CANCELED_STEP_STATUSES.has(status.toUpperCase());
}

export function isNonSuccessStatus(status: string): boolean {
  return isErrorStatus(status) || isCanceledStatus(status);
}

export function safeNonNegInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function stripToolOutputTimestampHeader(text: string): string {
  if (!text) return '';
  const stripped = text.replace(TOOL_OUTPUT_TS_HEADER_RE, '').trimStart();
  return stripped || text;
}

export interface CachedMatchedTool extends NormalizedToolCall {
  truncated?: boolean;
}

export interface InternalStep {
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
  isSubagentDispatch?: boolean;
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

export function stepDisplayTokens(st: InternalStep): number {
  return st.pendingInNextPrompt ? st.estTokens : st.tokens;
}

export function normalizeTranscriptSteps(
  rawStepsInput: Array<RawStepRecord | Record<string, unknown>>,
  matchedToolOut?: Map<number, CachedMatchedTool>,
): InternalStep[] {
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
    let isSubagentDispatch = false;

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
      isSubagentDispatch = SUBAGENT_DISPATCH_MSG_RE.test(contentStr);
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
      ...(isSubagentDispatch ? { isSubagentDispatch: true } : {}),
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

  return steps;
}

export function buildSurfaceNodes(steps: readonly InternalStep[]): SurfaceNode[] {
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
  return nodes;
}

export function computeStepTimeBounds(steps: readonly InternalStep[]): { firstTime: number; lastTime: number } {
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
  return { firstTime, lastTime };
}
