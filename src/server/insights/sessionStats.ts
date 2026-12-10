import { existsSync } from 'node:fs';
import type { BilledCategory } from '../../shared/types.ts';
import {
  CACHE_SURVIVAL_ALIVE_RATIO,
  CACHE_SURVIVAL_MIN_PREV_CTX,
  cacheSurvivalBucketForGapMs,
  inferCacheSurvivalFamily,
  isPromptRewind,
  isRasterImagePath,
} from '../../shared/cacheSurvival.ts';
import { distributeInteger, RING_ORDER } from '../../shared/categories.ts';
import { toLocalDateKey } from '../../shared/format.ts';
import { isKnownTopLevelConversation, peekCachedConvMeta } from '../conversationService.ts';
import {
  peekConversationPromptSnippet,
  peekConversationWorkspaceRoot,
  registerProjectName,
  resolveProjectDisplay,
} from '../transcript/index.ts';
import {
  extractSubagentDispatchSender,
  isUnsafeObjectKey,
  peekConversationSubagentInfo,
  shortModelName,
  SUBAGENT_DISPATCH_MSG_RE,
} from '../transcript/index.ts';
import {
  addSurvivalTuple,
  emptyBilledSlices,
  emptyDayData,
  INDEX_CALC_VERSION,
  ownNum,
  sanitizeParentId,
  toLocalHourKey,
  type IndexableSessionSnapshot,
  type IndexedCacheSurvivalMap,
  type IndexedDayData,
  type IndexedHourData,
  type IndexedModelStats,
  type IndexedSessionSummary,
} from './schema.ts';
import { readSwarmChildIds } from './subagentUsage.ts';

export interface IndexedSessionStats {
  daily: Record<string, IndexedDayData>;
  hourly: Record<string, IndexedHourData>;
  skills: Record<string, number>;
  skillTokens: Record<string, number>;
  tools: Record<string, number>;
  toolTokens: Record<string, number>;
  cmds: Record<string, number>;
  cmdDurationMs: Record<string, number>;
  models: Record<string, IndexedModelStats>;
  billedSlices: Record<BilledCategory, number>;
  cacheSurvival: IndexedCacheSurvivalMap;
  sessionTimedOutput: number;
}

export function computeIndexedSessionStats(
  snap: IndexableSessionSnapshot,
  mtime: number,
): IndexedSessionStats {
  const daily = Object.create(null) as Record<string, IndexedDayData>;
  const hourly = Object.create(null) as Record<string, IndexedHourData>;
  const getDay = (day: string): IndexedDayData => {
    if (!Object.prototype.hasOwnProperty.call(daily, day)) {
      daily[day] = emptyDayData();
    }
    return daily[day];
  };
  const getHour = (hr: string): IndexedHourData => {
    if (!Object.prototype.hasOwnProperty.call(hourly, hr)) {
      hourly[hr] = { billedTokens: 0, turns: 0, toolCalls: 0 };
    }
    return hourly[hr];
  };

  const nodeBySeq = new Map<number, (typeof snap.nodes)[number]>();
  const nodeIdxBySeq = new Map<number, number>();
  for (let i = 0; i < snap.nodes.length; i++) {
    const n = snap.nodes[i];
    nodeBySeq.set(n.seq, n);
    nodeIdxBySeq.set(n.seq, i);
  }
  const genAnsW = Math.max(0, snap.summary.generatedAnswerTokens || 0);
  const genCallW = Math.max(0, snap.summary.generatedCallTokens || 0);
  let nodeCursor = 0;
  let epochAnsW = 0;
  let epochCallW = 0;
  const sessionSlices = emptyBilledSlices();
  const sessionSurvival = Object.create(null) as IndexedCacheSurvivalMap;
  const models = Object.create(null) as Record<string, IndexedModelStats>;
  const daySpan = new Map<string, { min: number; max: number }>();
  const trackDayTs = (day: string, ts: number): void => {
    if (!day || !Number.isFinite(ts) || ts <= 0) return;
    const prev = daySpan.get(day);
    if (!prev) daySpan.set(day, { min: ts, max: ts });
    else {
      if (ts < prev.min) prev.min = ts;
      if (ts > prev.max) prev.max = ts;
    }
  };

  const rasterMediaFileSeqs = new Set<number>();
  for (const op of snap.fileOps) {
    if (!op.err && (op.tool === 'read_file' || op.tool === 'view_file') && isRasterImagePath(op.path)) {
      rasterMediaFileSeqs.add(op.seq);
    }
  }

  let cpCursor = 0;
  let sessionTimedOutput = 0;
  let survPrevTime = 0;
  let survPrevCtx = 0;
  let survPrevModel = '';
  let survPrevSeq = -1;
  const resetSurvPrev = (): void => {
    survPrevTime = 0;
    survPrevCtx = 0;
    survPrevModel = '';
    survPrevSeq = -1;
  };

  for (const r of snap.requests) {
    while (cpCursor < snap.checkpoints.length && snap.checkpoints[cpCursor].stepIndex < r.seq) {
      survPrevTime = snap.checkpoints[cpCursor].time || 0;
      survPrevCtx = 0;
      survPrevModel = '';
      survPrevSeq = -1;
      cpCursor++;
    }
    if (r.isPostCheckpoint) {
      resetSurvPrev();
    }

    const ts = r.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day) {
      resetSurvPrev();
      continue;
    }
    trackDayTs(day, ts);
    const cur = getDay(day);

    // Advance nodeCursor once per request for both epoch-local assistant weights and pre-outcome cache-survival filters
    const rNodeIdx = nodeIdxBySeq.get(r.seq);
    let intervalHasEphemeral = false;
    let intervalHasRasterMedia = false;
    if (rNodeIdx !== undefined) {
      if (rNodeIdx < nodeCursor) {
        nodeCursor = 0;
        epochAnsW = 0;
        epochCallW = 0;
      }
      while (nodeCursor < rNodeIdx) {
        const n = snap.nodes[nodeCursor++];
        if (n.cat === 'checkpoint') {
          epochAnsW = 0;
          epochCallW = 0;
        } else if (n.cat === 'assistant') {
          const rawA = Math.max(0, n.answerTokens || 0);
          const rawC = Math.max(0, n.callTokens || 0);
          const weight = n.tokens > 0 ? n.tokens : n.estTokens;
          if (weight > 0 && rawA + rawC > 0) {
            const [aW, cW] = distributeInteger(weight, [rawA, rawC]);
            epochAnsW += aW;
            epochCallW += cW;
          } else if (rawA + rawC > 0) {
            epochAnsW += rawA;
            epochCallW += rawC;
          } else if (weight > 0) {
            epochAnsW += weight;
          }
        }
        if (survPrevSeq >= 0 && n.seq > survPrevSeq && !n.excludeFromPrompt) {
          if (n.type === 'EPHEMERAL_MESSAGE') intervalHasEphemeral = true;
          if ((n.mediaCount || 0) > 0 || rasterMediaFileSeqs.has(n.seq)) {
            intervalHasRasterMedia = true;
          }
        }
      }
    }

    if (
      r.total > 0 &&
      r.time > 0 &&
      survPrevTime > 0 &&
      survPrevCtx >= CACHE_SURVIVAL_MIN_PREV_CTX &&
      r.model &&
      r.model === survPrevModel &&
      r.time >= survPrevTime
    ) {
      const fam = inferCacheSurvivalFamily(r.model);
      const excludedNonIdle =
        isPromptRewind(survPrevCtx, r.total) ||
        intervalHasEphemeral ||
        (fam === 'gemini' && intervalHasRasterMedia);
      if (!excludedNonIdle) {
        const bKey = cacheSurvivalBucketForGapMs(r.time - survPrevTime);
        if (bKey) {
          const expectedBase = Math.min(survPrevCtx, r.total);
          const alive = expectedBase > 0 && r.cacheReadTokens / expectedBase >= CACHE_SURVIVAL_ALIVE_RATIO ? 1 : 0;
          const zero = r.cacheReadTokens === 0 ? 1 : 0;
          if (!cur.cacheSurvival) cur.cacheSurvival = Object.create(null) as IndexedCacheSurvivalMap;
          addSurvivalTuple(cur.cacheSurvival, fam, bKey, 1, alive, zero);
          addSurvivalTuple(sessionSurvival, fam, bKey, 1, alive, zero);
        }
      }
    }
    if (r.total > 0 && r.time > 0) {
      survPrevTime = r.time;
      survPrevCtx = r.total;
      survPrevModel = r.model || '';
      survPrevSeq = r.seq;
    } else {
      resetSurvPrev();
    }
    const reqBilled = r.total + r.outputTokens;
    const reqTimedOut = r.llmMs > 0 ? r.outputTokens : 0;
    sessionTimedOutput += reqTimedOut;
    cur.billedTokens += reqBilled;
    cur.inputTokens += r.inputTokens;
    cur.cacheReadTokens += r.cacheReadTokens;
    cur.outputTokens += r.outputTokens;
    cur.timedOutputTokens = (cur.timedOutputTokens || 0) + reqTimedOut;
    cur.turns += 1;
    cur.llmCalls += 1;
    cur.activeMs += r.activeMs;
    cur.llmMs += r.llmMs;
    cur.toolBusyMs += r.toolBusyMs;
    cur.overheadMs += r.overheadMs;

    let pAns = r.assistant;
    let pCall = 0;
    if (r.assistant > 0) {
      if (epochAnsW + epochCallW > 0) {
        [pAns, pCall] = distributeInteger(r.assistant, [epochAnsW, epochCallW]);
      } else if (genAnsW + genCallW > 0) {
        [pAns, pCall] = distributeInteger(r.assistant, [genAnsW, genCallW]);
      }
    }
    const rNode = nodeBySeq.get(r.seq);
    const rThinkW = Math.max(0, rNode?.reasoningTokens || 0);
    const rAnsW = Math.max(0, rNode?.answerTokens || 0);
    const rCallW = Math.max(0, rNode?.callTokens || 0);
    let outThink = 0;
    let outAns = r.outputTokens;
    let outCall = 0;
    if (r.outputTokens > 0 && rThinkW + rAnsW + rCallW > 0) {
      [outThink, outAns, outCall] = distributeInteger(r.outputTokens, [rThinkW, rAnsW, rCallW]);
    }

    const addSlices: Record<BilledCategory, number> = {
      system: r.system,
      checkpoint: r.checkpoint,
      user: r.user,
      inject: r.inject,
      skill: r.skill,
      toolCalls: r.tool + pCall + outCall,
      thinking: outThink,
      answers: pAns + outAns,
    };
    for (const key of RING_ORDER) {
      cur.billedSlices[key] += addSlices[key];
      sessionSlices[key] += addSlices[key];
    }

    const mKey = r.model || 'unknown';
    if (!isUnsafeObjectKey(mKey)) {
      const shortName = r.shortModel || mKey;
      if (!cur.models) cur.models = Object.create(null) as Record<string, IndexedModelStats>;
      const dm = Object.prototype.hasOwnProperty.call(cur.models, mKey)
        ? cur.models[mKey]
        : {
            shortName,
            tokens: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            timedOutputTokens: 0,
            thinkingTokens: 0,
            llmMs: 0,
            calls: 0,
          };
      dm.tokens += reqBilled;
      dm.inputTokens += r.inputTokens;
      dm.cacheReadTokens += r.cacheReadTokens;
      dm.outputTokens += r.outputTokens;
      dm.timedOutputTokens = (dm.timedOutputTokens || 0) + reqTimedOut;
      dm.thinkingTokens += outThink;
      dm.llmMs += r.llmMs;
      dm.calls += 1;
      cur.models[mKey] = dm;

      const sm = Object.prototype.hasOwnProperty.call(models, mKey)
        ? models[mKey]
        : {
            shortName,
            tokens: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            timedOutputTokens: 0,
            thinkingTokens: 0,
            llmMs: 0,
            calls: 0,
          };
      sm.tokens += reqBilled;
      sm.inputTokens += r.inputTokens;
      sm.cacheReadTokens += r.cacheReadTokens;
      sm.outputTokens += r.outputTokens;
      sm.timedOutputTokens = (sm.timedOutputTokens || 0) + reqTimedOut;
      sm.thinkingTokens += outThink;
      sm.llmMs += r.llmMs;
      sm.calls += 1;
      models[mKey] = sm;
    }

    const hr = toLocalHourKey(ts);
    if (hr) {
      const hCur = getHour(hr);
      hCur.billedTokens += reqBilled;
      hCur.turns += 1;
    }
  }
  for (const n of snap.nodes) {
    const ts = n.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day) continue;
    trackDayTs(day, ts);
    const d = getDay(day);
    if (n.type === 'USER_INPUT') {
      d.userTurns += 1;
    } else if (n.type === 'GENERIC') {
      d.toolCalls += 1;
      // Tradeoff: tally per-call result size (not re-sent cumulative prompt multiples) to keep
      // the disk ledger compact; Insights drilldown labels explicitly state single-result size.
      const tok = n.pending ? n.estTokens : n.tokens;
      const tName = n.tool || 'tool';
      if (!isUnsafeObjectKey(tName)) {
        d.tools[tName] = ownNum(d.tools, tName) + 1;
        if (tok > 0) d.toolTokens[tName] = ownNum(d.toolTokens, tName) + tok;
      }
      if (n.skill && !isUnsafeObjectKey(n.skill)) {
        d.skills[n.skill] = ownNum(d.skills, n.skill) + 1;
        if (tok > 0) d.skillTokens[n.skill] = ownNum(d.skillTokens, n.skill) + tok;
      }
      const hr = toLocalHourKey(ts);
      if (hr) getHour(hr).toolCalls += 1;
    }
  }
  for (const c of snap.commands) {
    const ts = c.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day || !c.program || isUnsafeObjectKey(c.program)) continue;
    trackDayTs(day, ts);
    const d = getDay(day);
    d.cmds[c.program] = ownNum(d.cmds, c.program) + 1;
    if (c.durationMs > 0) {
      d.cmdDurationMs[c.program] = ownNum(d.cmdDurationMs, c.program) + c.durationMs;
    }
  }
  for (const cp of snap.checkpoints) {
    const ts = cp.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day) continue;
    trackDayTs(day, ts);
    const cur = getDay(day);
    cur.compactions += 1;

    const cpIn = cp.inputTokens || 0;
    const cpCache = cp.cacheReadTokens || 0;
    const cpOut = cp.outputTokens || 0;
    const cpBilled = cpIn + cpCache + cpOut;
    if (cpBilled > 0) {
      cur.billedTokens += cpBilled;
      cur.inputTokens += cpIn;
      cur.cacheReadTokens += cpCache;
      cur.outputTokens += cpOut;
      cur.billedSlices.checkpoint += cpBilled;
      sessionSlices.checkpoint += cpBilled;

      const mKey = cp.model || snap.summary.model || 'unknown';
      if (!isUnsafeObjectKey(mKey)) {
        const shortName = shortModelName(mKey);
        if (!cur.models) cur.models = Object.create(null) as Record<string, IndexedModelStats>;
        const dm = Object.prototype.hasOwnProperty.call(cur.models, mKey)
          ? cur.models[mKey]
          : {
              shortName,
              tokens: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              timedOutputTokens: 0,
              thinkingTokens: 0,
              llmMs: 0,
              calls: 0,
            };
        dm.tokens += cpBilled;
        dm.inputTokens += cpIn;
        dm.cacheReadTokens += cpCache;
        dm.outputTokens += cpOut;
        cur.models[mKey] = dm;

        const sm = Object.prototype.hasOwnProperty.call(models, mKey)
          ? models[mKey]
          : {
              shortName,
              tokens: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              timedOutputTokens: 0,
              thinkingTokens: 0,
              llmMs: 0,
              calls: 0,
            };
        sm.tokens += cpBilled;
        sm.inputTokens += cpIn;
        sm.cacheReadTokens += cpCache;
        sm.outputTokens += cpOut;
        models[mKey] = sm;
      }

      const hr = toLocalHourKey(ts);
      if (hr) {
        getHour(hr).billedTokens += cpBilled;
      }
    }
  }

  const activeDayKeys = Object.keys(daily).sort();
  if (activeDayKeys.length === 0) {
    const fallbackDay = toLocalDateKey(mtime);
    if (fallbackDay) {
      const fd = getDay(fallbackDay);
      fd.wallMs = snap.timing.wallMs;
      fd.userTurns = snap.counts.turns;
    }
  } else {
    if (snap.timing.idleCarvedMs > 0) {
      const idleAlloc = distributeInteger(
        snap.timing.idleCarvedMs,
        activeDayKeys.map((dk) => Math.max(1, daily[dk].llmCalls)),
      );
      for (let i = 0; i < activeDayKeys.length; i++) {
        daily[activeDayKeys[i]].idleCarvedMs += idleAlloc[i];
      }
    }
    if (activeDayKeys.length === 1) {
      daily[activeDayKeys[0]].wallMs = snap.timing.wallMs;
    } else {
      for (const dk of activeDayKeys) {
        const sp = daySpan.get(dk);
        const spanWall = sp && sp.max >= sp.min ? sp.max - sp.min : 0;
        daily[dk].wallMs = Math.max(daily[dk].activeMs, spanWall);
      }
    }
    // Keep sum(d.userTurns) aligned with snap.counts.turns when a session has requests but zero USER_INPUT steps
    const totalDayUserTurns = activeDayKeys.reduce((acc, dk) => acc + daily[dk].userTurns, 0);
    if (totalDayUserTurns === 0 && snap.counts.turns > 0) {
      daily[activeDayKeys[0]].userTurns = snap.counts.turns;
    }
  }

  const skills = Object.create(null) as Record<string, number>;
  const skillTokens = Object.create(null) as Record<string, number>;
  for (const s of snap.skillTally) {
    if (isUnsafeObjectKey(s.name)) continue;
    skills[s.name] = s.count;
    if (s.tokens > 0) skillTokens[s.name] = s.tokens;
  }
  const tools = Object.create(null) as Record<string, number>;
  const toolTokens = Object.create(null) as Record<string, number>;
  for (const t of snap.toolTally) {
    if (isUnsafeObjectKey(t.name)) continue;
    tools[t.name] = t.count;
    if (t.tokens > 0) toolTokens[t.name] = t.tokens;
  }
  const cmds = Object.create(null) as Record<string, number>;
  for (const c of snap.commandTally) {
    if (isUnsafeObjectKey(c.name)) continue;
    cmds[c.name] = c.count;
  }
  const cmdDurationMs = Object.create(null) as Record<string, number>;
  for (const c of snap.commands) {
    if (c.durationMs > 0 && !isUnsafeObjectKey(c.program)) {
      cmdDurationMs[c.program] = ownNum(cmdDurationMs, c.program) + c.durationMs;
    }
  }

  const billedSlices = sessionSlices;

  return {
    daily,
    hourly,
    skills,
    skillTokens,
    tools,
    toolTokens,
    cmds,
    cmdDurationMs,
    models,
    billedSlices,
    cacheSurvival: sessionSurvival,
    sessionTimedOutput,
  };
}

export function buildIndexedSummaryFromSnap(
  appData: string,
  id: string,
  snap: IndexableSessionSnapshot,
  mtime: number,
  size: number,
  existing?: Pick<
    IndexedSessionSummary,
    'isSubagent' | 'parentId' | 'workspaceRoot' | 'projectId' | 'projectName' | 'projectPath'
  >,
): IndexedSessionSummary {
  const stats = computeIndexedSessionStats(snap, mtime);

  const lastUserNode = [...snap.nodes].reverse().find((n) => n.cat === 'user' && n.preview);
  const firstSnippet = peekConversationPromptSnippet(appData, id);
  const createdMs = snap.summary.firstTimestamp ? Date.parse(snap.summary.firstTimestamp) : mtime;
  const updatedMs = snap.summary.lastTimestamp ? Date.parse(snap.summary.lastTimestamp) : mtime;

  const meta = peekCachedConvMeta(id);
  const metaParentId = sanitizeParentId(meta?.parentConversationId, id);
  const isKnownTopLevel = !metaParentId && isKnownTopLevelConversation(id);
  const hasUserInputNode = snap.nodes.some((n) => n.type === 'USER_INPUT');
  let hasSubagentDispatchNode = false;
  let dispatchParentId = '';
  if (!hasUserInputNode) {
    for (const n of snap.nodes) {
      if (n.type === 'SYSTEM_MESSAGE' && SUBAGENT_DISPATCH_MSG_RE.test(n.preview)) {
        hasSubagentDispatchNode = true;
        if (!dispatchParentId) dispatchParentId = extractSubagentDispatchSender(n.preview, id);
      }
    }
    if (hasSubagentDispatchNode && !dispatchParentId) {
      dispatchParentId = sanitizeParentId(peekConversationSubagentInfo(appData, id).parentId, id);
    }
  }
  const existingParentId = sanitizeParentId(existing?.parentId, id);
  const isSubagent =
    Boolean(metaParentId) ||
    (!isKnownTopLevel &&
      (Boolean(existing?.isSubagent) ||
        (!meta?.title && !lastUserNode?.preview && !firstSnippet && hasSubagentDispatchNode)));
  const parentId = isKnownTopLevel
    ? ''
    : metaParentId ||
      existingParentId ||
      (!meta?.title && !lastUserNode?.preview && !firstSnippet && hasSubagentDispatchNode ? dispatchParentId : '');

  const childIdSet = new Set<string>();
  for (const sub of snap.subagents) {
    const cid = sanitizeParentId(sub.conversationId, id);
    if (cid) childIdSet.add(cid);
  }
  for (const cid of readSwarmChildIds(appData, id)) {
    childIdSet.add(cid);
  }
  const childIds = [...childIdSet];

  const freshWsRoot = snap.summary.workspaceRoot || peekConversationWorkspaceRoot(appData, id) || undefined;
  const existingWsGone = Boolean(existing?.workspaceRoot && !existsSync(existing.workspaceRoot));
  const staleFallbackWs =
    existingWsGone &&
    (!freshWsRoot ||
      freshWsRoot === existing!.workspaceRoot ||
      existing!.workspaceRoot!.startsWith(`${freshWsRoot.replace(/\/+$/, '')}/`));
  const wsRoot = staleFallbackWs ? existing!.workspaceRoot : freshWsRoot || existing?.workspaceRoot || undefined;
  const preserveExistingProj =
    Boolean(existing?.projectPath) && (!freshWsRoot || freshWsRoot === existing?.workspaceRoot || staleFallbackWs);
  const projSeed = preserveExistingProj ? existing!.projectPath : wsRoot;
  const effectivePid = meta?.projectId || existing?.projectId;
  if (effectivePid && projSeed) {
    registerProjectName(effectivePid, projSeed, false);
  }
  const proj = resolveProjectDisplay(effectivePid, projSeed, false);
  const projectId = effectivePid || undefined;
  const projectName = proj.id !== '__unlinked__' ? proj.name : existing?.projectName;
  const projectPath = proj.path || existing?.projectPath || wsRoot || undefined;

  return {
    v: INDEX_CALC_VERSION,
    id,
    mtime,
    size,
    createdAt: Number.isFinite(createdMs) && createdMs > 0 ? createdMs : mtime,
    updatedAt: Number.isFinite(updatedMs) && updatedMs > 0 ? updatedMs : mtime,
    model: snap.summary.model,
    shortModel: snap.summary.shortModel,
    turns: snap.counts.turns,
    steps: snap.counts.steps,
    billedTokens: snap.summary.totalBilledTokens,
    inputTokens: snap.summary.sessionInputTokens,
    cacheReadTokens: snap.summary.sessionCacheReadTokens,
    outputTokens: snap.summary.totalOutputTokens,
    timedOutputTokens: snap.timing.timedOutputTokens ?? stats.sessionTimedOutput,
    currentPromptTokens: snap.summary.currentPromptTokens,
    contextWindow: snap.summary.contextWindow,
    cacheHitRate: snap.summary.sessionCacheHitRate,
    compactions: snap.counts.compactions,
    activeMs: snap.timing.activeMs,
    llmMs: snap.timing.llmMs,
    toolBusyMs: snap.timing.toolBusyMs,
    overheadMs: snap.timing.overheadMs,
    idleCarvedMs: snap.timing.idleCarvedMs,
    wallMs: snap.timing.wallMs,
    llmCalls: snap.timing.llmCalls,
    toolCalls: snap.counts.toolCalls,
    breakdown: snap.current,
    billedSlices: stats.billedSlices,
    lastUser: lastUserNode?.preview || '',
    firstSnippet,
    workspaceRoot: wsRoot,
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(isSubagent ? { isSubagent: true } : {}),
    ...(parentId ? { parentId } : {}),
    ...(childIds.length > 0 ? { childIds } : {}),
    daily: stats.daily,
    hourly: stats.hourly,
    skills: stats.skills,
    skillTokens: stats.skillTokens,
    tools: stats.tools,
    toolTokens: stats.toolTokens,
    cmds: stats.cmds,
    cmdDurationMs: stats.cmdDurationMs,
    models: stats.models,
    cacheSurvival: stats.cacheSurvival,
  };
}
