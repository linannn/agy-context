import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CACHE_GUARD_PREFIX,
  type CacheGuardConfig,
  formatIdleDuration,
  formatTokensCompact,
  isCliTranscriptPath,
  isSlashCommand,
  loadCacheGuardConfig,
} from './config.ts';
import { inferCacheSurvivalFamily } from '../shared/cacheSurvival.ts';
import { inferContextWindow } from '../shared/modelUtils.ts';
import { readCompactionThresholdFromDiskSync } from '../server/compactionThresholds.ts';
import { buildAndWriteHandoff, type HandoffBuildResult } from './handoff.ts';
import {
  type CheckpointScanCache,
  DEFAULT_HANDOFFS_DIR,
  loadSessionState,
  resolveGuardRootDir,
  SAFE_CONV_ID_RE,
  saveSessionState,
} from './state.ts';
import { readTranscriptTail } from './tailReader.ts';

export interface PreInvocationInput {
  conversationId?: string;
  rootConversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  hookEventName?: string;
  cwd?: string;
  invocationNum?: number;
  initialNumSteps?: number;
}

export interface PreInvocationOutput {
  injectSteps?: Array<{
    errorMessage?: { userMessage: string };
  }>;
  terminationBehavior?: 'terminate' | '';
}

export interface EvaluateDeps {
  now?: number;
  env?: NodeJS.ProcessEnv;
  pluginDataDir?: string;
  handoffsDir?: string;
  configFilePath?: string;
  configOverrides?: Partial<CacheGuardConfig>;
  claudeMemSettingsPath?: string;
  fetchImpl?: typeof fetch;
}

function checkpointScanEquals(
  a: CheckpointScanCache | undefined,
  b: CheckpointScanCache | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.sourcePath !== b.sourcePath ||
    a.ino !== b.ino ||
    a.headSig !== b.headSig ||
    a.tailSig !== b.tailSig ||
    a.scannedUpTo !== b.scannedUpTo
  ) {
    return false;
  }
  if (a.checkpoint === null || b.checkpoint === null) return a.checkpoint === b.checkpoint;
  return (
    a.checkpoint.stepIndex === b.checkpoint.stepIndex &&
    a.checkpoint.createdAtMs === b.checkpoint.createdAtMs &&
    a.checkpoint.summaryTokens === b.checkpoint.summaryTokens &&
    a.checkpoint.byteOffset === b.checkpoint.byteOffset
  );
}

function resolveCompactionBudget(
  model: string,
  env: NodeJS.ProcessEnv,
  pluginDataDir?: string,
): number {
  const { contextWindow, maxOutputTokens } = inferContextWindow(model);
  const resolved = readCompactionThresholdFromDiskSync(model, contextWindow, maxOutputTokens, {
    env,
    pluginDataDir,
  });
  return Math.max(1, resolved.threshold);
}

function formatCtxUsage(ctxTokens: number, budgetTokens: number): string {
  const ctxText = formatTokensCompact(ctxTokens);
  const budgetText = formatTokensCompact(budgetTokens);
  const pct = ctxTokens > 0 ? Math.max(1, Math.round((ctxTokens / Math.max(1, budgetTokens)) * 100)) : 0;
  return `${ctxText}/${budgetText} · ${pct}%`;
}

function buildColdBlockMessage(opts: {
  idleMs: number;
  ctxTokens: number;
  budgetTokens: number;
  coldHighTokens: number;
  passWindowMs: number;
  handoff: HandoffBuildResult;
}): string {
  const { idleMs, ctxTokens, budgetTokens, coldHighTokens, passWindowMs, handoff } = opts;
  const idleText = formatIdleDuration(idleMs);
  const ctxUsage = formatCtxUsage(ctxTokens, budgetTokens);
  const passMin = Math.max(1, Math.round(passWindowMs / 60_000));
  const isVeryHigh = ctxTokens > coldHighTokens;
  const copyPrompt = `请先阅读 ${handoff.filePath} 了解此前进展，然后继续处理当前任务。`;

  if (handoff.written) {
    if (isVeryHigh) {
      return [
        `${CACHE_GUARD_PREFIX} 建议用交接稿开新会话（上下文 ${ctxUsage}，空闲 ${idleText}）`,
        '已拦截未发送：缓存可能已失效，直接继续会全量重读上下文。',
        '',
        '[推荐] 开新会话直接复制：',
        copyPrompt,
        '',
        '其他操作：',
        `- 继续当前会话：${passMin} 分钟内重发本消息即可`,
        '- 任务已结束：直接新开空白会话',
      ].join('\n');
    }
    return [
      `${CACHE_GUARD_PREFIX} 空闲已久，请确认继续或用交接稿开新会话（上下文 ${ctxUsage}，空闲 ${idleText}）`,
      '已拦截未发送：缓存可能已失效，直接继续会全量重读上下文。',
      '',
      `- [推荐] 继续当前会话：${passMin} 分钟内重发本消息即可`,
      '- 任务已结束：直接新开空白会话',
      '- 开新会话交接，直接复制：',
      copyPrompt,
    ].join('\n');
  }

  if (isVeryHigh) {
    return [
      `${CACHE_GUARD_PREFIX} 建议新开会话或先 /compact（上下文 ${ctxUsage}，空闲 ${idleText}）`,
      '已拦截未发送：缓存可能已失效，直接继续会全量重读上下文。',
      '',
      '- [推荐] 任务已结束直接新开空白会话；仍需保留背景继续，可先执行 /compact',
      `- 继续当前会话：${passMin} 分钟内重发本消息即可`,
    ].join('\n');
  }

  return [
    `${CACHE_GUARD_PREFIX} 空闲已久，请确认继续或新开会话（上下文 ${ctxUsage}，空闲 ${idleText}）`,
    '已拦截未发送：缓存可能已失效，直接继续会全量重读上下文。',
    '',
    `- [推荐] 继续当前会话：${passMin} 分钟内重发本消息即可`,
    '- 任务已结束：直接新开空白会话',
    '- 先压缩再继续：执行 /compact',
  ].join('\n');
}

type HotReminderLevel = 'none' | 'warn' | 'urgent';

function buildSoftReminderText(opts: {
  hotLevel: HotReminderLevel;
  currentMediaCount: number;
  triggeredPriorMedia: boolean;
  ctxTokens: number;
  budgetTokens: number;
  mediaCtxThreshold: number;
}): string {
  const { hotLevel, currentMediaCount, triggeredPriorMedia, ctxTokens, budgetTokens, mediaCtxThreshold } = opts;
  const ctxUsage = formatCtxUsage(ctxTokens, budgetTokens);

  if (hotLevel === 'urgent') {
    if (currentMediaCount > 0) {
      return `${CACHE_GUARD_PREFIX} 上下文已达 ${ctxUsage}，且含图会大幅缩减 Gemini 缓存保存时间，建议尽快 /compact`;
    }
    if (triggeredPriorMedia) {
      return `${CACHE_GUARD_PREFIX} 上下文已达 ${ctxUsage}，且历史含图会大幅缩减 Gemini 缓存保存时间，建议尽快 /compact`;
    }
    return `${CACHE_GUARD_PREFIX} 上下文已达 ${ctxUsage}，建议尽快 /compact 或新开会话`;
  }
  if (hotLevel === 'warn') {
    if (currentMediaCount > 0) {
      return `${CACHE_GUARD_PREFIX} 建议 /compact：上下文已达 ${ctxUsage}，且含图会大幅缩减 Gemini 缓存保存时间`;
    }
    if (triggeredPriorMedia) {
      return `${CACHE_GUARD_PREFIX} 建议 /compact：上下文已达 ${ctxUsage}，且历史含图会大幅缩减 Gemini 缓存保存时间`;
    }
    return `${CACHE_GUARD_PREFIX} 建议 /compact（上下文已达 ${ctxUsage}）；如任务已收尾，可直接新开会话`;
  }
  if (currentMediaCount > 0) {
    if (ctxTokens >= mediaCtxThreshold) {
      return `${CACHE_GUARD_PREFIX} 建议 /compact：含图会大幅缩减 Gemini 缓存保存时间（本轮 ${currentMediaCount} 张，上下文 ${ctxUsage}）`;
    }
    return `${CACHE_GUARD_PREFIX} 含图会大幅缩减 Gemini 缓存保存时间，图片用完建议 /compact（本轮 ${currentMediaCount} 张，当前 ${ctxUsage}）`;
  }
  if (triggeredPriorMedia) {
    return `${CACHE_GUARD_PREFIX} 建议 /compact：历史含图会大幅缩减 Gemini 缓存保存时间（上下文 ${ctxUsage}）`;
  }
  return '';
}

/**
 * PostInvocation handler: emits non-blocking soft reminders (warm high-context & image uploads)
 * right after the final assistant reply completes so the notice stays visible instead of being
 * collapsed into intermediate tool steps.
 */
export async function evaluatePostInvocation(
  payload: PreInvocationInput,
  deps: EvaluateDeps = {},
): Promise<PreInvocationOutput> {
  const env = deps.env || process.env;
  const now = deps.now ?? Date.now();

  const convId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  const rootConvId = typeof payload.rootConversationId === 'string' ? payload.rootConversationId.trim() : '';
  if (!convId || !SAFE_CONV_ID_RE.test(convId)) return {};
  if (rootConvId && rootConvId !== convId) return {};

  const transcriptPath = typeof payload.transcriptPath === 'string' ? payload.transcriptPath.trim() : '';
  if (!transcriptPath || isCliTranscriptPath(transcriptPath)) return {};

  const lastUserInput = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : '';
  if (isSlashCommand(lastUserInput)) return {};

  const config = loadCacheGuardConfig(env, deps.configFilePath, deps.configOverrides);
  if (!config.softReminders) return {};

  const guardRootDir = resolveGuardRootDir(env, deps.pluginDataDir);
  const state = loadSessionState(guardRootDir, convId, now);
  const tail = readTranscriptTail(transcriptPath, { checkpointScan: state.checkpointScan });
  if (!tail || !tail.isFinalReplyTurn || tail.postCompactPending || !tail.lastPlanner) {
    return {};
  }

  const model = tail.lastPlanner.model || (typeof payload.modelName === 'string' ? payload.modelName : '');
  const budgetTokens = resolveCompactionBudget(model, env, deps.pluginDataDir);
  const effectiveMediaThreshold = Math.min(config.mediaCtxThreshold, Math.round(budgetTokens * 0.4));

  let stateDirty = false;
  if (tail.checkpointScan === null) {
    if (state.checkpointScan !== undefined) {
      delete state.checkpointScan;
      stateDirty = true;
    }
  } else if (tail.checkpointScan && !checkpointScanEquals(state.checkpointScan, tail.checkpointScan)) {
    state.checkpointScan = tail.checkpointScan;
    stateDirty = true;
  }

  let hotLevel: HotReminderLevel = 'none';
  let currentMediaCount = 0;
  let triggeredPriorMedia = false;

  // Scenario 2: High context ratio reminder
  // - [50%, 75%): fire on first crossing, then repeat every `hotWarnRepeatTurns` explicit turns
  // - >= 75%: fire at the end of every new explicit turn until /compact or a new session
  if (state.hotNotifiedEpoch !== tail.epochId) {
    state.hotNotifiedEpoch = tail.epochId;
    state.hotNotifiedThresholds = [];
    delete state.hotLastSeenPlannerStep;
    delete state.hotLastSeenUserStep;
    delete state.hotTurnsSinceNotify;
    stateDirty = true;
  }
  const sortedRatios = [...config.hotRatios].filter((r) => Number.isFinite(r) && r > 0).sort((a, b) => a - b);
  const warnRatio = sortedRatios[0];
  const urgentRatio = sortedRatios[sortedRatios.length - 1];

  const notifiedSet = new Set<number>();
  let migratedLegacy = false;
  for (const rawVal of state.hotNotifiedThresholds || []) {
    if (rawVal > 100) {
      migratedLegacy = true;
      const legacyRatio = rawVal / budgetTokens;
      for (const ratio of sortedRatios) {
        if (legacyRatio >= ratio) notifiedSet.add(Math.round(ratio * 100));
      }
    } else if (rawVal > 0) {
      notifiedSet.add(rawVal);
    }
  }
  if (migratedLegacy) {
    state.hotNotifiedThresholds = [...notifiedSet].sort((a, b) => a - b);
    stateDirty = true;
  }

  const ctxRatio = tail.currentCtxTokens / budgetTokens;
  if (warnRatio !== undefined && urgentRatio !== undefined && ctxRatio >= warnRatio) {
    const plannerStep = tail.lastPlanner.stepIndex;
    const isNewStep = state.hotLastSeenPlannerStep !== plannerStep;
    if (isNewStep) {
      const userStep = tail.currentUserStepIndex;
      const isNewExplicitUserTurn = userStep >= 0 && state.hotLastSeenUserStep !== userStep;
      state.hotLastSeenPlannerStep = plannerStep;
      if (userStep >= 0) state.hotLastSeenUserStep = userStep;
      stateDirty = true;

      const newlyCrossed = sortedRatios
        .map((ratio) => ({ ratio, pctKey: Math.round(ratio * 100) }))
        .filter((item) => ctxRatio >= item.ratio && !notifiedSet.has(item.pctKey));
      if (newlyCrossed.length > 0) {
        for (const item of newlyCrossed) notifiedSet.add(item.pctKey);
        state.hotNotifiedThresholds = [...notifiedSet].sort((a, b) => a - b);
      }

      if (ctxRatio >= urgentRatio) {
        // Trigger immediately on first threshold crossing or on each new explicit user turn;
        // avoid repeating on mid-turn system/subagent wakeups within the same user turn.
        if (newlyCrossed.length > 0 || isNewExplicitUserTurn) {
          hotLevel = 'urgent';
          state.hotTurnsSinceNotify = 0;
        }
      } else if (newlyCrossed.length > 0) {
        hotLevel = 'warn';
        state.hotTurnsSinceNotify = 0;
      } else if (isNewExplicitUserTurn) {
        const repeatTurns = Math.max(1, Math.floor(config.hotWarnRepeatTurns));
        const nextTurns = (state.hotTurnsSinceNotify ?? 0) + 1;
        if (nextTurns >= repeatTurns) {
          hotLevel = 'warn';
          state.hotTurnsSinceNotify = 0;
        } else {
          state.hotTurnsSinceNotify = nextTurns;
        }
      }
    }
  } else if (warnRatio !== undefined && ctxRatio < warnRatio) {
    if (
      (state.hotNotifiedThresholds && state.hotNotifiedThresholds.length > 0) ||
      state.hotTurnsSinceNotify !== undefined ||
      state.hotLastSeenUserStep !== undefined
    ) {
      state.hotNotifiedThresholds = [];
      delete state.hotTurnsSinceNotify;
      delete state.hotLastSeenUserStep;
      stateDirty = true;
    }
  }

  const isGeminiModel = inferCacheSurvivalFamily(model) === 'gemini';

  // Scenario 3: Image upload lightweight reminder (Gemini only: images sharply shorten KV cache TTL)
  if (tail.currentUserMediaCount > 0 && tail.currentUserStepIndex >= 0) {
    if (state.mediaEpoch !== tail.epochId) {
      state.mediaEpoch = tail.epochId;
      stateDirty = true;
    }
    if (isGeminiModel && state.imageNotifiedUserStep !== tail.currentUserStepIndex) {
      state.imageNotifiedUserStep = tail.currentUserStepIndex;
      currentMediaCount = tail.currentUserMediaCount;
      stateDirty = true;
      if (tail.currentCtxTokens >= effectiveMediaThreshold && state.mediaCtxNotifiedEpoch !== tail.epochId) {
        state.mediaCtxNotifiedEpoch = tail.epochId;
      }
    }
  } else if (isGeminiModel) {
    const hadPriorMedia = tail.priorMediaInWindow || state.mediaEpoch === tail.epochId;
    if (
      hadPriorMedia &&
      tail.currentCtxTokens >= effectiveMediaThreshold &&
      state.mediaCtxNotifiedEpoch !== tail.epochId
    ) {
      state.mediaCtxNotifiedEpoch = tail.epochId;
      stateDirty = true;
      triggeredPriorMedia = true;
    }
  }

  // If a Gemini image reminder already reminded the user to /compact this turn while in the warn band,
  // reset the periodic turn counter so the user isn't nudged again right on the next turn.
  if (
    hotLevel === 'none' &&
    warnRatio !== undefined &&
    ctxRatio >= warnRatio &&
    (currentMediaCount > 0 || triggeredPriorMedia) &&
    (state.hotTurnsSinceNotify ?? 0) > 0
  ) {
    state.hotTurnsSinceNotify = 0;
    stateDirty = true;
  }

  if (stateDirty) {
    saveSessionState(
      guardRootDir,
      convId,
      state,
      now,
      config.stateTtlMs,
      config.gcIntervalMs,
      deps.handoffsDir || DEFAULT_HANDOFFS_DIR,
    );
  }

  const userMessage = buildSoftReminderText({
    hotLevel,
    currentMediaCount,
    triggeredPriorMedia,
    ctxTokens: tail.currentCtxTokens,
    budgetTokens,
    mediaCtxThreshold: effectiveMediaThreshold,
  });

  if (!userMessage) return {};
  return {
    injectSteps: [{ errorMessage: { userMessage } }],
  };
}

/**
 * PreInvocation handler: gates cold-cache high-context sends with 0-token termination,
 * claude-mem handoff generation, and one-shot resend pass-through.
 * Soft reminders run in PostInvocation so they stay visible after the reply finishes.
 */
export async function evaluatePreInvocation(
  payload: PreInvocationInput,
  deps: EvaluateDeps = {},
): Promise<PreInvocationOutput> {
  if (payload.hookEventName === 'PostInvocation') {
    return evaluatePostInvocation(payload, deps);
  }

  const env = deps.env || process.env;
  const now = deps.now ?? Date.now();

  // Fast 0-I/O guards first
  if (typeof payload.invocationNum === 'number' && payload.invocationNum > 0) {
    return {};
  }

  const convId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  const rootConvId = typeof payload.rootConversationId === 'string' ? payload.rootConversationId.trim() : '';
  if (!convId || !SAFE_CONV_ID_RE.test(convId)) {
    return {};
  }
  // Subagent / child session guard
  if (rootConvId && rootConvId !== convId) {
    return {};
  }

  const transcriptPath = typeof payload.transcriptPath === 'string' ? payload.transcriptPath.trim() : '';
  if (!transcriptPath) {
    return {};
  }

  const lastUserInput = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : '';
  if (isSlashCommand(lastUserInput)) {
    return {};
  }

  const config = loadCacheGuardConfig(env, deps.configFilePath, deps.configOverrides);
  if (!config.enabled && !config.softReminders) {
    return {};
  }

  const guardRootDir = resolveGuardRootDir(env, deps.pluginDataDir);
  const handoffsDir = deps.handoffsDir || DEFAULT_HANDOFFS_DIR;
  const state = loadSessionState(guardRootDir, convId, now);
  const tail = readTranscriptTail(transcriptPath, { checkpointScan: state.checkpointScan });
  if (!tail || !tail.isNewUserTurn) {
    return {};
  }

  let stateDirty = false;
  if (tail.checkpointScan === null) {
    if (state.checkpointScan !== undefined) {
      delete state.checkpointScan;
      stateDirty = true;
    }
  } else if (tail.checkpointScan && !checkpointScanEquals(state.checkpointScan, tail.checkpointScan)) {
    state.checkpointScan = tail.checkpointScan;
    stateDirty = true;
  }

  const hasRefActivity = !tail.postCompactPending && tail.lastPlanner !== null && tail.referenceActivityMs > 0;
  const idleMs = hasRefActivity ? Math.max(0, now - tail.referenceActivityMs) : 0;

  // Scenario 1: Cold cache + high context -> hard block with one-shot resend pass-through
  if (
    config.enabled &&
    hasRefActivity &&
    tail.lastPlanner !== null &&
    idleMs > config.coldIdleMs &&
    tail.currentCtxTokens >= config.coldMinTokens
  ) {
    const pp = state.pendingPass;
    const passValid =
      pp !== undefined &&
      pp.lastPlannerStep === tail.lastPlanner.stepIndex &&
      now - pp.blockedAt >= 0 &&
      now - pp.blockedAt <= config.passWindowMs;

    if (passValid) {
      delete state.pendingPass;
      if (tail.currentUserMediaCount > 0) {
        state.mediaEpoch = tail.epochId;
      }
      saveSessionState(guardRootDir, convId, state, now, config.stateTtlMs, config.gcIntervalMs, handoffsDir);
      return {};
    }

    state.pendingPass = {
      lastPlannerStep: tail.lastPlanner.stepIndex,
      blockedAt: now,
    };
    const passPersisted = saveSessionState(
      guardRootDir,
      convId,
      state,
      now,
      config.stateTtlMs,
      config.gcIntervalMs,
      handoffsDir,
    );
    if (!passPersisted) {
      // Fail open if resend pass ticket cannot be persisted, avoiding a permanent send loop
      return {};
    }

    const handoff = await buildAndWriteHandoff({
      handoffsDir,
      conversationId: convId,
      workspacePaths: payload.workspacePaths,
      cwd: payload.cwd,
      lastUserInput,
      mediaCount: tail.currentUserMediaCount,
      now,
      claudeMemTimeoutMs: config.claudeMemTimeoutMs,
      claudeMemSettingsPath: deps.claudeMemSettingsPath,
      fetchImpl: deps.fetchImpl,
    });

    const model = tail.lastPlanner.model || (typeof payload.modelName === 'string' ? payload.modelName : '');
    const budgetTokens = resolveCompactionBudget(model, env, deps.pluginDataDir);
    const userMessage = buildColdBlockMessage({
      idleMs,
      ctxTokens: tail.currentCtxTokens,
      budgetTokens,
      coldHighTokens: config.coldHighTokens,
      passWindowMs: config.passWindowMs,
      handoff,
    });

    return {
      injectSteps: [{ errorMessage: { userMessage } }],
      terminationBehavior: 'terminate',
    };
  }

  // Track media epoch early so long turns keep prior-image awareness even if tail scrolls
  if (config.softReminders && tail.currentUserMediaCount > 0 && state.mediaEpoch !== tail.epochId) {
    state.mediaEpoch = tail.epochId;
    stateDirty = true;
  }
  if (stateDirty) {
    saveSessionState(guardRootDir, convId, state, now, config.stateTtlMs, config.gcIntervalMs, handoffsDir);
  }

  return {};
}

export async function evaluateHookEvent(
  payload: PreInvocationInput,
  deps: EvaluateDeps = {},
): Promise<PreInvocationOutput> {
  if (payload.hookEventName === 'PostInvocation') {
    return evaluatePostInvocation(payload, deps);
  }
  return evaluatePreInvocation(payload, deps);
}

function readStdinSync(): string {
  try {
    return readFileSync(0, 'utf-8');
  } catch {
    return '';
  }
}

async function runCli(): Promise<void> {
  try {
    const raw = readStdinSync();
    if (!raw.trim()) {
      process.stdout.write('{}');
      return;
    }
    const parsed = JSON.parse(raw) as PreInvocationInput;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      process.stdout.write('{}');
      return;
    }
    const out = await evaluateHookEvent(parsed);
    process.stdout.write(JSON.stringify(out));
  } catch {
    // Strictly fail-open: never break the conversation loop
    process.stdout.write('{}');
  }
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isMainModule =
  typeof process !== 'undefined' &&
  typeof process.argv?.[1] === 'string' &&
  canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url));

if (isMainModule) {
  void runCli();
}
