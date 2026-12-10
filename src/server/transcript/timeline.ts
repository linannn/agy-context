import type {
  CacheMissCause,
  CacheMissInfo,
  CategoryBreakdownMap,
  CheckpointRecord,
  ContextEventRecord,
  MilestoneRecord,
  ModelAggregate,
  RequestRecord,
  StepBrief,
  TimingSpan,
} from '../../shared/types.ts';
import {
  CACHE_MISS_MAX_RETENTION,
  CACHE_MISS_MIN_BASE_TOKENS,
  CACHE_MISS_MIN_LOST_TOKENS,
  cacheTtlMsForFamily,
  inferCacheSurvivalFamily,
  isPromptRewind,
  isRasterImagePath,
} from '../../shared/cacheSurvival.ts';
import { CONTEXT_SPIKE_THRESHOLD, emptyBreakdown } from '../../shared/categories.ts';
import { isSameModelEffortSwitch } from '../../shared/modelUtils.ts';
import { distributeInteger, shortModelName } from './io.ts';
import {
  isCanceledStatus,
  stepDisplayTokens,
  type InternalStep,
} from './steps.ts';

const IDLE_GAP_MS = 120_000;

function isStepRasterMedia(st: InternalStep): boolean {
  if (st.excludeFromPrompt) return false;
  if (st.mediaCount > 0) return true;
  if (
    st.type === 'GENERIC' &&
    !st.hasError &&
    !isCanceledStatus(st.status) &&
    (st.toolName === 'read_file' || st.toolName === 'view_file') &&
    st.matchedTool
  ) {
    const args = st.matchedTool.args;
    const fPath = args.Path || args.AbsolutePath || args.TargetFile || args.path;
    return isRasterImagePath(fPath);
  }
  return false;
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

export interface TimelinePassResult {
  requests: RequestRecord[];
  events: ContextEventRecord[];
  milestones: MilestoneRecord[];
  timingSpans: TimingSpan[];
  models: ModelAggregate[];
  stepToTurnStep: Map<number, { turn: number; step: number }>;
  sessionInputTokens: number;
  sessionCacheReadTokens: number;
  activeInputTokens: number;
  activeCacheReadTokens: number;
  totalOutputTokens: number;
  timedOutputTokens: number;
  modelSwitches: number;
  activeModelSwitches: number;
  switchColdPrefillTokensTotal: number;
  activeSwitchColdPrefillTokensTotal: number;
  generatedReasoning: number;
  generatedAnswerTokens: number;
  generatedCallTokens: number;
  totalLlmMs: number;
  totalToolBusyMs: number;
  totalOverheadMs: number;
  totalIdleCarvedMs: number;
}

export function buildTimelineAndModels(
  steps: readonly InternalStep[],
  checkpoints: readonly CheckpointRecord[],
  reqBreakdownByIdx: ReadonlyMap<number, CategoryBreakdownMap>,
): TimelinePassResult {
  // Pass 4: Build Requests (Timeline), Multi-Model Aggregates, Timing Spans, Events, Milestones, FileOps, Commands
  const requests: RequestRecord[] = [];
  const events: ContextEventRecord[] = [];
  const milestones: MilestoneRecord[] = [];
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
  const pendingCacheMisses: Array<{ reqIdx: number; info: CacheMissInfo }> = [];

  let lastPlannerIdx = -1;
  let prevPlannerTime = 0;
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
            thinkingTokens: 0,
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
      prevPlannerTime = 0;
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
    let stepThinkingTokens = 0;
    const rawOutSum = s.rawThinkingTokens + s.rawAnswerTokens + s.rawCallTokens;
    if (s.outputTokens > 0 && rawOutSum > 0) {
      const [tG, aG, cG] = distributeInteger(s.outputTokens, [
        s.rawThinkingTokens,
        s.rawAnswerTokens,
        s.rawCallTokens,
      ]);
      stepThinkingTokens = tG;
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
    const prevPromptBeforeUpdate = prevPromptAny;
    const prevModelBeforeUpdate = prevTurnModel;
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

    // Cache-miss causal attribution (attached post-loop only when sessionCacheReadTokens > 0)
    if (isPostCheckpoint) {
      if (
        s.promptTokens >= CACHE_MISS_MIN_BASE_TOKENS &&
        s.inputTokens >= CACHE_MISS_MIN_LOST_TOKENS &&
        turnCacheHitRate < CACHE_MISS_MAX_RETENTION
      ) {
        pendingCacheMisses.push({
          reqIdx: requests.length,
          info: {
            cause: 'compacted',
            lostTokens: s.inputTokens,
            retentionRate: turnCacheHitRate,
          },
        });
      }
    } else if (prevPromptBeforeUpdate > 0 && lastPlannerIdx >= 0) {
      const expectedBase = Math.min(prevPromptBeforeUpdate, s.promptTokens);
      const lostTokens = Math.min(s.inputTokens, Math.max(0, expectedBase - s.cacheReadTokens));
      const retentionRate = expectedBase > 0 ? Math.min(1, s.cacheReadTokens / expectedBase) : 0;
      if (
        expectedBase >= CACHE_MISS_MIN_BASE_TOKENS &&
        lostTokens >= CACHE_MISS_MIN_LOST_TOKENS &&
        retentionRate < CACHE_MISS_MAX_RETENTION
      ) {
        let hasUserInput = false;
        let hasEphemeral = false;
        let hasRasterMedia = false;
        for (let j = lastPlannerIdx + 1; j < i; j++) {
          const st = steps[j];
          if (st.type === 'USER_INPUT') hasUserInput = true;
          if (st.type === 'EPHEMERAL_MESSAGE' && !st.excludeFromPrompt) hasEphemeral = true;
          if (isStepRasterMedia(st)) hasRasterMedia = true;
        }
        const gapMs =
          prevPlannerTime > 0 && s.time > 0 && s.time >= prevPlannerTime ? s.time - prevPlannerTime : undefined;
        const fam = inferCacheSurvivalFamily(mKey);
        const familyTtlMs = cacheTtlMsForFamily(fam);

        let cause: CacheMissCause;
        if (modelSwitched) {
          cause = isSameModelEffortSwitch(prevModelBeforeUpdate, mKey) ? 'effort_switch' : 'model_switch';
        } else if (isPromptRewind(prevPromptBeforeUpdate, s.promptTokens)) {
          cause = 'rewind';
        } else if (fam === 'gemini' && hasRasterMedia) {
          cause = 'media';
        } else if (hasEphemeral) {
          cause = 'ephemeral';
        } else if (gapMs !== undefined && gapMs >= familyTtlMs) {
          cause = hasUserInput ? 'ttl_expired' : 'self_eviction';
        } else {
          cause = 'evicted';
        }

        pendingCacheMisses.push({
          reqIdx: requests.length,
          info: {
            cause,
            lostTokens,
            retentionRate,
            ...(gapMs !== undefined ? { gapMs } : {}),
          },
        });
      }
    }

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
        thinkingTokens: 0,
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
    agg.thinkingTokens += stepThinkingTokens;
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
    prevPlannerTime = s.time;
  }

  if (sessionCacheReadTokens > 0) {
    for (const { reqIdx, info } of pendingCacheMisses) {
      requests[reqIdx].cacheMiss = info;
    }
  }

  const models: ModelAggregate[] = [...modelAgg.values()].map((m) => {
    const activeTotal = m.activeInputTokens + m.activeCacheReadTokens;
    return {
      ...m,
      cacheHitRate: m.totalPromptTokens > 0 ? m.cacheReadTokens / m.totalPromptTokens : 0,
      activeCacheHitRate: activeTotal > 0 ? m.activeCacheReadTokens / activeTotal : 0,
    };
  });

  return {
    requests,
    events,
    milestones,
    timingSpans,
    models,
    stepToTurnStep,
    sessionInputTokens,
    sessionCacheReadTokens,
    activeInputTokens,
    activeCacheReadTokens,
    totalOutputTokens,
    timedOutputTokens,
    modelSwitches,
    activeModelSwitches,
    switchColdPrefillTokensTotal,
    activeSwitchColdPrefillTokensTotal,
    generatedReasoning,
    generatedAnswerTokens,
    generatedCallTokens,
    totalLlmMs,
    totalToolBusyMs,
    totalOverheadMs,
    totalIdleCarvedMs,
  };
}
