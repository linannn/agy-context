import type {
  CategoryBreakdownMap,
  CheckpointRecord,
  SessionCounts,
  SessionSnapshot,
  StepDetailResponse,
  TimingStatsData,
} from '../../shared/types.ts';
import { emptyBreakdown } from '../../shared/categories.ts';
import {
  distributeInteger,
  estimateTextTokens,
  inferContextWindow,
  type IncrementalTranscriptState,
  type OffsetEntry,
  oneLine,
  type RawStepRecord,
  readStepDetail,
  readTranscriptIncremental,
  resolveTranscriptPath,
  shortModelName,
} from './io.ts';
import {
  compactionThresholdsPath,
  flushCompactionThresholdsForTests,
  recordCompactionObservation,
  resetCompactionThresholdsForTests,
  resolveCompactionThreshold,
} from '../compactionThresholds.ts';
import { peekCachedConvMeta } from '../conversationService.ts';
import {
  collectWorkspaceDirs,
  getLocalConfigRef,
  inferWorkspaceRoots,
  LOCAL_CONFIG_TTL_MS,
  peekWorkspaceRootFromResolved,
  registerProjectName,
} from '../workspaceConfig.ts';
import {
  buildSurfaceNodes,
  computeStepTimeBounds,
  isCanceledStatus,
  isNonSuccessStatus,
  normalizeTranscriptSteps,
  type CachedMatchedTool,
  type InternalStep,
} from './steps.ts';
import { buildTimelineAndModels } from './timeline.ts';
import { extractStepArtifacts } from './extractors.ts';

export {
  distributeInteger,
  estimateTextTokens,
  extractSubagentDispatchSender,
  inferContextWindow,
  invalidateConversationDirCache,
  isUnsafeObjectKey,
  listRecentConversations,
  oneLine,
  parseTranscriptBuffer,
  parseTranscriptChunk,
  peekConversationPromptSnippet,
  peekConversationSubagentInfo,
  readStepDetail,
  readTranscriptIncremental,
  resolveTranscriptPath,
  shortModelName,
  SUBAGENT_DISPATCH_MSG_RE,
  type IncrementalReadResult,
  type IncrementalTranscriptState,
  type ResolvedTranscriptPath,
} from './io.ts';

export {
  compactionThresholdsPath,
  flushCompactionThresholdsForTests,
  recordCompactionObservation,
  resetCompactionThresholdsForTests,
  resolveCompactionThreshold,
};

export {
  getLocalConfigRef,
  getLocalSkillCatalog,
  loadRuleDetail,
  projectNameFromWorkspaceRoot,
  registerProjectName,
  resolveProjectDisplay,
} from '../workspaceConfig.ts';

const CACHE_MAX_ENTRIES = 64;
const INCREMENTAL_MAX_ENTRIES = 8;
const INCREMENTAL_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MANUAL_COMPACT_RE = /^\/compact(?:\s|$)/i;

function isManualCompactCheckpoint(steps: readonly InternalStep[], cpIdx: number): boolean {
  for (let j = cpIdx - 1; j >= 0; j--) {
    const st = steps[j];
    if (st.type === 'EPHEMERAL_MESSAGE' || st.type === 'SYSTEM_MESSAGE' || st.type === 'ERROR_MESSAGE') {
      continue;
    }
    if (st.type === 'CHECKPOINT' && st.cat !== 'checkpoint') {
      // Skip failed/canceled checkpoint retry attempts right after the same manual /compact command
      continue;
    }
    if (st.type === 'USER_INPUT') {
      return MANUAL_COMPACT_RE.test(st.preview.trim());
    }
    return false;
  }
  return false;
}

function isSubagentTranscriptSteps(steps: readonly InternalStep[]): boolean {
  let hasSubagentDispatch = false;
  for (const st of steps) {
    if (st.type === 'USER_INPUT') return false;
    if (st.isSubagentDispatch) {
      hasSubagentDispatch = true;
    }
  }
  return hasSubagentDispatch;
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
  incremental?: IncrementalTranscriptState;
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
    isSubagent?: boolean;
    persistCompaction?: boolean;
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
    isSubagent = false,
    persistCompaction = false,
    matchedToolOut,
  } = meta;

  // Pass 1: Normalize all steps and pair GENERIC results with preceding PLANNER_RESPONSE.tool_calls
  const steps = normalizeTranscriptSteps(rawStepsInput, matchedToolOut);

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

  // Pass 4: Build Requests (Timeline), Multi-Model Aggregates, Timing Spans, Events & Milestones
  const tl = buildTimelineAndModels(steps, checkpoints, reqBreakdownByIdx);
  const { requests, events, milestones, models } = tl;

  // Pass 5: Extract FileOps, Commands, Tallies, Subagents, Skill/Agent/Error events
  const art = extractStepArtifacts({ steps, requests, stepToTurnStep: tl.stepToTurnStep, events, milestones });
  const { fileOps, commands, subagents } = art;

  const latestReq = requests.length > 0 ? requests[requests.length - 1] : null;
  const latestModel = latestReq?.model || steps.find((s) => s.model)?.model || '';
  const { contextWindow, maxOutputTokens, windowSource } = inferContextWindow(latestModel);

  const { firstTime, lastTime } = computeStepTimeBounds(steps);
  const activeMs = tl.totalLlmMs + tl.totalToolBusyMs + tl.totalOverheadMs;
  const wallMs = firstTime > 0 && lastTime >= firstTime ? Math.max(lastTime - firstTime, activeMs) : activeMs;
  const overallTps =
    tl.totalLlmMs > 0 && tl.timedOutputTokens > 0
      ? Math.round((tl.timedOutputTokens / (tl.totalLlmMs / 1000)) * 10) / 10
      : 0;

  const sessionTotalPromptTokens = tl.sessionInputTokens + tl.sessionCacheReadTokens;
  const sessionCacheHitRate = sessionTotalPromptTokens > 0 ? tl.sessionCacheReadTokens / sessionTotalPromptTokens : 0;
  const activeTotalPromptTokens = tl.activeInputTokens + tl.activeCacheReadTokens;
  const activeCacheHitRate = activeTotalPromptTokens > 0 ? tl.activeCacheReadTokens / activeTotalPromptTokens : 0;
  const latestCacheHitRate = latestReq ? latestReq.cacheHitRate : 0;

  const nodes = buildSurfaceNodes(steps);

  const counts: SessionCounts = {
    turns: Math.max(art.humanInputs, requests.length > 0 ? requests[requests.length - 1].turn : 0),
    steps: requests.length,
    totalSteps: steps.length,
    activeSteps: steps.length - activeStartIdx,
    humanInputs: art.humanInputs,
    answers: art.answers,
    skills: art.skillCallsCount,
    toolCalls: art.toolCallsCount,
    commands: commands.length,
    events: events.length,
    injects: events.filter((e) => e.kind === 'inject').length,
    compactions: checkpoints.length,
    modelSwitches: tl.modelSwitches,
    errors: art.errorCount,
    fileReads: art.fileReads,
    fileWrites: art.fileWrites,
    fileSearches: art.fileSearches,
    fileImages: art.fileImages,
  };

  const timing: TimingStatsData = {
    activeMs,
    llmMs: tl.totalLlmMs,
    toolBusyMs: tl.totalToolBusyMs,
    overheadMs: tl.totalOverheadMs,
    idleCarvedMs: tl.totalIdleCarvedMs,
    wallMs,
    outputTokens: tl.totalOutputTokens,
    timedOutputTokens: tl.timedOutputTokens,
    tps: overallTps,
    llmCalls: requests.length,
    toolCalls: art.toolCallsCount,
    spans: tl.timingSpans,
  };

  const workspaceRoots = inferWorkspaceRoots(fileOps, commands);
  const activeWorkspaceDirs = collectWorkspaceDirs(fileOps, commands);
  const primaryWorkspaceRoot = workspaceRoots[0];
  if (project && primaryWorkspaceRoot) registerProjectName(project, primaryWorkspaceRoot, true);

  const isSubagentSession = isSubagent || isSubagentTranscriptSteps(steps);
  if (!isSubagentSession) {
    for (let idx = 0; idx < checkpoints.length; idx++) {
      const cp = checkpoints[idx];
      const cpStepIdx = cpIndices[idx];
      if (cp.beforeTokens <= 0) continue;
      if (cpStepIdx !== undefined && isManualCompactCheckpoint(steps, cpStepIdx)) continue;
      let cpModel = '';
      for (let i = requests.length - 1; i >= 0; i--) {
        if (requests[i].seq < cp.stepIndex && requests[i].model) {
          cpModel = requests[i].model;
          break;
        }
      }
      if (!cpModel && cp.model) cpModel = cp.model;
      if (!cpModel && models.length <= 1) cpModel = latestModel;
      if (!cpModel) continue;
      const cpWin = inferContextWindow(cpModel).contextWindow;
      recordCompactionObservation(cpModel, conversationId, cp.stepIndex, cp.beforeTokens, cpWin, {
        persist: persistCompaction,
      });
    }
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
      sessionInputTokens: tl.sessionInputTokens,
      sessionCacheReadTokens: tl.sessionCacheReadTokens,
      sessionTotalPromptTokens,
      sessionCacheHitRate,
      activeInputTokens: tl.activeInputTokens,
      activeCacheReadTokens: tl.activeCacheReadTokens,
      activeCacheHitRate,
      latestCacheHitRate,
      latestOutputTokens: latestReq ? latestReq.outputTokens : 0,
      totalOutputTokens: tl.totalOutputTokens,
      totalBilledTokens: sessionTotalPromptTokens + tl.totalOutputTokens,
      isMultiModel: models.length > 1,
      modelSwitches: tl.modelSwitches,
      activeModelSwitches: tl.activeModelSwitches,
      switchColdPrefillTokens: tl.switchColdPrefillTokensTotal,
      activeSwitchColdPrefillTokens: tl.activeSwitchColdPrefillTokensTotal,
      hasPendingTail,
      pendingTailEstTokens,
      firstTimestamp: firstTime ? new Date(firstTime).toISOString() : '',
      lastTimestamp: lastTime ? new Date(lastTime).toISOString() : '',
      ...(lastActivityTime > 0 ? { lastActivityTime } : {}),
      generatedReasoning: tl.generatedReasoning,
      generatedAnswerTokens: tl.generatedAnswerTokens,
      generatedCallTokens: tl.generatedCallTokens,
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
    toolTally: art.toolTally,
    commandTally: art.commandTally,
    skillTally: art.skillTally,
    mcpTally: art.mcpTally,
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

function pruneIncrementalStates(keepPath?: string): void {
  let count = 0;
  let totalBytes = 0;
  for (const entry of parseCache.values()) {
    if (entry.incremental) {
      count++;
      totalBytes += entry.incremental.committedOffset;
    }
  }
  if (count <= INCREMENTAL_MAX_ENTRIES && totalBytes <= INCREMENTAL_MAX_TOTAL_BYTES) return;
  for (const [p, entry] of parseCache.entries()) {
    if (count <= INCREMENTAL_MAX_ENTRIES && totalBytes <= INCREMENTAL_MAX_TOTAL_BYTES) break;
    if (!entry.incremental || p === keepPath) continue;
    totalBytes -= entry.incremental.committedOffset;
    count--;
    entry.incremental = undefined;
  }
}

export function analyzeConversation(
  appData: string,
  convId: string,
  options: {
    includeLocalConfig?: boolean;
    forceLocalConfig?: boolean;
    cacheOnMiss?: boolean;
    retainIncremental?: boolean;
    isSubagent?: boolean;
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

  const readRes = readTranscriptIncremental(path, hit?.incremental);
  if (!readRes) return null;

  const { rawSteps, offsets, stat: actualStat } = readRes;
  const actualKey = `${path}:${actualStat.mtime}:${actualStat.size}:${actualStat.ino}`;
  const etag = `${convId}|${sourceFile}|${actualStat.mtime}:${actualStat.size}:${actualStat.ino}`;
  const includeCfg = options.includeLocalConfig !== false;
  const cachedMeta = peekCachedConvMeta(convId);
  const isSubagent =
    options.isSubagent === true ||
    Boolean(cachedMeta?.parentConversationId && cachedMeta.parentConversationId !== convId);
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
    isSubagent,
    persistCompaction: true,
    matchedToolOut: matchedToolByStep,
  });

  if (options.cacheOnMiss !== false) {
    const offsetMap = new Map<number, OffsetEntry>();
    for (const off of offsets) offsetMap.set(off.stepIndex, off);
    const keepIncremental =
      (options.retainIncremental !== false || Boolean(hit?.incremental)) &&
      readRes.state.committedOffset <= INCREMENTAL_MAX_TOTAL_BYTES;

    setParseCache(path, {
      key: actualKey,
      path,
      sourceFile,
      offsets,
      offsetMap,
      matchedToolByStep,
      localConfigBuiltAt: includeCfg ? Date.now() : 0,
      snapshot,
      ...(keepIncremental ? { incremental: readRes.state } : {}),
    });
    if (keepIncremental) pruneIncrementalStates(path);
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
