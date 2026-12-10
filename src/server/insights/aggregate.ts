import type {
  BilledCategory,
  CacheSurvivalSummary,
  InsightsCategorySessionRef,
  InsightsModelRow,
  InsightsSessionCard,
  InsightsSnapshot,
  InsightsTallyRow,
} from '../../shared/types.ts';
import { RING_ORDER } from '../../shared/categories.ts';
import type { getAllCachedConvMeta } from '../conversationService.ts';
import { type getLocalSkillCatalog, resolveProjectDisplay } from '../transcript/index.ts';
import { isUnsafeObjectKey, shortModelName } from '../transcript/index.ts';
import {
  emptyBilledSlices,
  isPlainObj,
  ownNum,
  type IndexedModelStats,
  type IndexedSessionSummary,
} from './schema.ts';
import {
  createCacheSurvivalAccumulator,
  disambiguateProjectNames,
  projectKeyOf,
  projectPathOf,
  type SubagentOwner,
} from './series.ts';

export interface InsightsAggregationResult {
  kpis: InsightsSnapshot['kpis'];
  tokenBreakdown: InsightsSnapshot['tokenBreakdown'];
  timing: InsightsSnapshot['timing'];
  projects: InsightsTallyRow[];
  skills: InsightsTallyRow[];
  tools: InsightsTallyRow[];
  commands: InsightsTallyRow[];
  toolTokenTally: InsightsTallyRow[];
  toolTokenTotal: number;
  skillTokenTally: InsightsTallyRow[];
  skillTokenTotal: number;
  cmdDurationTally: InsightsTallyRow[];
  cmdDurationTotal: number;
  models: InsightsModelRow[];
  categoryTopSessions: Partial<Record<BilledCategory, InsightsCategorySessionRef[]>>;
  cacheSurvival: CacheSurvivalSummary;
  sessions: InsightsSessionCard[];
  cacheDirty: boolean;
}

export function aggregateInsightsRange(params: {
  indexMap: ReadonlyMap<string, IndexedSessionSummary>;
  inRange: readonly IndexedSessionSummary[];
  sliceByDay: boolean;
  from: string;
  to: string;
  currentConvId?: string;
  deletedIds: ReadonlySet<string>;
  subagentIds: ReadonlySet<string>;
  subOwnerMap: ReadonlyMap<string, SubagentOwner>;
  convMetaMap: ReturnType<typeof getAllCachedConvMeta>;
  skillCatalog: ReturnType<typeof getLocalSkillCatalog>;
}): InsightsAggregationResult {
  const {
    indexMap,
    inRange,
    sliceByDay,
    from,
    to,
    currentConvId,
    deletedIds,
    subagentIds,
    subOwnerMap,
    convMetaMap,
    skillCatalog,
  } = params;
  let cacheDirty = false;
  // Aggregate KPIs, Token Donut, Timing Donut, Projects, Skills, Tools, Commands
  let billedTokens = 0;
  let subagentBilledTokens = 0;
  let deletedBilledTokens = 0;
  let unattributedSubagentBilledTokens = 0;
  let totalTurns = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalTimedOutput = 0;
  let toolCalls = 0;
  let toolBusyMs = 0;
  let activeMs = 0;
  let llmMs = 0;
  let overheadMs = 0;
  let idleCarvedMs = 0;
  let wallMs = 0;
  let llmCalls = 0;
  let compactions = 0;
  let activeSessions = 0;
  let archivedSessions = 0;
  let deletedSessions = 0;

  const sliceTotals: Record<BilledCategory, number> = {
    system: 0,
    checkpoint: 0,
    user: 0,
    inject: 0,
    skill: 0,
    toolCalls: 0,
    thinking: 0,
    answers: 0,
  };

  const projMap = new Map<string, { key: string; name: string; count: number; sessions: number; tokens: number; path?: string }>();
  const skillMap = new Map<string, { name: string; count: number; sessions: number; tokens: number }>();
  const toolMap = new Map<string, { name: string; count: number; sessions: number; tokens: number }>();
  const cmdMap = new Map<string, { name: string; count: number; sessions: number; durationMs: number }>();
  const modelMap = new Map<
    string,
    {
      model: string;
      shortName: string;
      tokens: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      timedOutputTokens: number;
      thinkingTokens: number;
      llmMs: number;
      calls: number;
    }
  >();
  const catSessionsMap = new Map<BilledCategory, InsightsCategorySessionRef[]>();
  const survivalAcc = createCacheSurvivalAccumulator();
  const mergeCacheSurvival = survivalAcc.merge;

  const sessions: InsightsSessionCard[] = [];

  const mergeModels = (
    src: Record<string, IndexedModelStats> | undefined,
    sessModels?: Set<string>,
  ): void => {
    if (!src) return;
    for (const [mKey, mVal] of Object.entries(src)) {
      if (isUnsafeObjectKey(mKey) || !isPlainObj(mVal)) continue;
      if (sessModels && (Number(mVal.calls) > 0 || Number(mVal.tokens) > 0)) {
        sessModels.add(mKey);
      }
      const normShort = mKey === 'unknown' ? 'Unknown' : shortModelName(mKey);
      const displayShort =
        normShort !== mKey
          ? normShort
          : typeof mVal.shortName === 'string' && mVal.shortName
            ? mVal.shortName
            : mKey;
      const e = modelMap.get(mKey) || {
        model: mKey,
        shortName: displayShort,
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        timedOutputTokens: 0,
        thinkingTokens: 0,
        llmMs: 0,
        calls: 0,
      };
      e.tokens += Number(mVal.tokens) || 0;
      e.inputTokens += Number(mVal.inputTokens) || 0;
      e.cacheReadTokens += Number(mVal.cacheReadTokens) || 0;
      e.outputTokens += Number(mVal.outputTokens) || 0;
      e.timedOutputTokens += Number(mVal.timedOutputTokens ?? mVal.outputTokens) || 0;
      e.thinkingTokens += Number(mVal.thinkingTokens) || 0;
      e.llmMs += Number(mVal.llmMs) || 0;
      e.calls += Number(mVal.calls) || 0;
      modelMap.set(mKey, e);
    }
  };

  interface ResolvedSessionMeta {
    s: IndexedSessionSummary;
    meta: ReturnType<typeof convMetaMap.get>;
    running: boolean;
    archived: boolean;
    proj: { id: string; name: string; path?: string };
    title: string;
  }

  interface LiveMainEntry extends ResolvedSessionMeta {
    billedTokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    turns: number;
    steps: number;
    toolCalls: number;
    compactions: number;
    activeMs: number;
    slices: Record<BilledCategory, number>;
    modelNames: Set<string>;
    skillNames: Set<string>;
    toolNames: Set<string>;
    cmdNames: Set<string>;
  }

  interface SubagentRollup {
    count: number;
    billedTokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    steps: number;
    toolCalls: number;
    compactions: number;
    activeMs: number;
    slices: Record<BilledCategory, number>;
    days: Set<string>;
    modelNames: Set<string>;
    skillNames: Set<string>;
    toolNames: Set<string>;
    cmdNames: Set<string>;
    running: boolean;
    latestUpdatedAt: number;
  }

  const resolveSessionMeta = (s: IndexedSessionSummary, isDeleted: boolean): ResolvedSessionMeta => {
    const meta = isDeleted ? undefined : convMetaMap.get(s.id);
    const running = !isDeleted && meta?.runState === 'RUN_STATE_RUNNING';
    const archived = !isDeleted && meta?.archived === true;
    // Tradeoff: re-canonicalizing `s.projectPath` lets pre-canonical cache entries upgrade in place
    // without bumping `INDEX_CALC_VERSION`; a deleted `.worktrees/<topic>` submodule may therefore
    // fall back to its parent repo via the `.worktrees` path heuristic.
    const rawProj = resolveProjectDisplay(meta?.projectId || s.projectId, s.projectPath || s.workspaceRoot);
    const proj =
      rawProj.id !== '__unlinked__'
        ? rawProj
        : s.projectName
          ? { id: s.projectId || s.projectPath || s.projectName, name: s.projectName, path: s.projectPath }
          : rawProj;
    const title = meta?.title || s.firstSnippet.slice(0, 80) || s.id.slice(0, 8);
    if (!isDeleted && rawProj.id !== '__unlinked__') {
      if (
        s.projectName !== rawProj.name ||
        (rawProj.path && s.projectPath !== rawProj.path) ||
        (meta?.projectId && s.projectId !== meta.projectId)
      ) {
        s.projectName = rawProj.name;
        if (rawProj.path) s.projectPath = rawProj.path;
        if (meta?.projectId) s.projectId = meta.projectId;
        cacheDirty = true;
      }
    }
    return { s, meta, running, archived, proj, title };
  };

  const resolvedMetaCache = new Map<string, ResolvedSessionMeta>();
  const getResolvedMeta = (s: IndexedSessionSummary, isDeleted: boolean): ResolvedSessionMeta => {
    const hit = resolvedMetaCache.get(s.id);
    if (hit) return hit;
    const info = resolveSessionMeta(s, isDeleted);
    resolvedMetaCache.set(s.id, info);
    return info;
  };

  const liveMainMap = new Map<string, LiveMainEntry>();
  const rollupByOwner = new Map<string, SubagentRollup>();

  for (const s of inRange) {
    const isDeleted = deletedIds.has(s.id);
    const isSubagent = subagentIds.has(s.id);
    const owner = isSubagent ? subOwnerMap.get(s.id) : undefined;
    const info = getResolvedMeta(s, isDeleted);

    let sessBilled = 0;
    let sessInput = 0;
    let sessCacheRead = 0;
    let sessOutput = 0;
    let sessTurns = 0;
    let sessLlmCalls = 0;
    let sessToolCalls = 0;
    let sessCompactions = 0;
    let sessActiveMs = 0;
    const sessSlices = emptyBilledSlices();
    const sessDays = new Set<string>();
    const sessModelNames = new Set<string>();
    const sessSkillNames = new Set<string>();
    const sessToolNames = new Set<string>();
    const sessCmdNames = new Set<string>();
    if (sliceByDay) {
      for (const [day, d] of Object.entries(s.daily)) {
        if (day < from || day > to) continue;
        sessDays.add(day);
        sessBilled += d.billedTokens;
        sessInput += d.inputTokens;
        sessCacheRead += d.cacheReadTokens;
        sessOutput += d.outputTokens;
        sessTurns += d.userTurns;
        sessLlmCalls += d.llmCalls;
        sessToolCalls += d.toolCalls;
        sessCompactions += d.compactions;
        sessActiveMs += d.activeMs;
        billedTokens += d.billedTokens;
        totalTurns += d.userTurns;
        totalInput += d.inputTokens;
        totalCacheRead += d.cacheReadTokens;
        totalOutput += d.outputTokens;
        totalTimedOutput += d.timedOutputTokens ?? d.outputTokens;
        toolCalls += d.toolCalls;
        toolBusyMs += d.toolBusyMs;
        activeMs += d.activeMs;
        llmMs += d.llmMs;
        overheadMs += d.overheadMs;
        idleCarvedMs += d.idleCarvedMs;
        wallMs += d.wallMs;
        llmCalls += d.llmCalls;
        compactions += d.compactions;
        for (const key of RING_ORDER) {
          const sv = d.billedSlices[key] || 0;
          sessSlices[key] += sv;
          sliceTotals[key] += sv;
        }
        mergeModels(d.models, sessModelNames);
        mergeCacheSurvival(d.cacheSurvival);
        for (const [name, cnt] of Object.entries(d.skills)) {
          if (isUnsafeObjectKey(name)) continue;
          const e = skillMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
          e.count += cnt;
          if (!sessSkillNames.has(name)) {
            sessSkillNames.add(name);
            e.sessions += 1;
          }
          e.tokens += ownNum(d.skillTokens, name);
          skillMap.set(name, e);
        }
        for (const [name, cnt] of Object.entries(d.tools)) {
          if (isUnsafeObjectKey(name)) continue;
          const e = toolMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
          e.count += cnt;
          if (!sessToolNames.has(name)) {
            sessToolNames.add(name);
            e.sessions += 1;
          }
          e.tokens += ownNum(d.toolTokens, name);
          toolMap.set(name, e);
        }
        for (const [name, cnt] of Object.entries(d.cmds)) {
          if (isUnsafeObjectKey(name)) continue;
          const e = cmdMap.get(name) || { name, count: 0, sessions: 0, durationMs: 0 };
          e.count += cnt;
          if (!sessCmdNames.has(name)) {
            sessCmdNames.add(name);
            e.sessions += 1;
          }
          e.durationMs += ownNum(d.cmdDurationMs, name);
          cmdMap.set(name, e);
        }
      }
    } else {
      for (const day of Object.keys(s.daily)) sessDays.add(day);
      sessBilled = s.billedTokens;
      sessInput = s.inputTokens;
      sessCacheRead = s.cacheReadTokens;
      sessOutput = s.outputTokens;
      sessTurns = s.turns;
      sessLlmCalls = s.llmCalls;
      sessToolCalls = s.toolCalls;
      sessCompactions = s.compactions;
      sessActiveMs = s.activeMs;
      billedTokens += s.billedTokens;
      totalTurns += s.turns;
      totalInput += s.inputTokens;
      totalCacheRead += s.cacheReadTokens;
      totalOutput += s.outputTokens;
      totalTimedOutput += s.timedOutputTokens ?? s.outputTokens;
      toolCalls += s.toolCalls;
      toolBusyMs += s.toolBusyMs;
      activeMs += s.activeMs;
      llmMs += s.llmMs;
      overheadMs += s.overheadMs;
      idleCarvedMs += s.idleCarvedMs;
      wallMs += s.wallMs;
      llmCalls += s.llmCalls;
      compactions += s.compactions;
      for (const key of RING_ORDER) {
        const sv = s.billedSlices[key] || 0;
        sessSlices[key] = sv;
        sliceTotals[key] += sv;
      }
      mergeModels(s.models, sessModelNames);
      mergeCacheSurvival(s.cacheSurvival);
      for (const [name, cnt] of Object.entries(s.skills)) {
        if (isUnsafeObjectKey(name)) continue;
        const e = skillMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
        e.count += cnt;
        e.sessions += 1;
        e.tokens += ownNum(s.skillTokens, name);
        skillMap.set(name, e);
        sessSkillNames.add(name);
      }
      for (const [name, cnt] of Object.entries(s.tools)) {
        if (isUnsafeObjectKey(name)) continue;
        const e = toolMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
        e.count += cnt;
        e.sessions += 1;
        e.tokens += ownNum(s.toolTokens, name);
        toolMap.set(name, e);
        sessToolNames.add(name);
      }
      for (const [name, cnt] of Object.entries(s.cmds)) {
        if (isUnsafeObjectKey(name)) continue;
        const e = cmdMap.get(name) || { name, count: 0, sessions: 0, durationMs: 0 };
        e.count += cnt;
        e.sessions += 1;
        e.durationMs += ownNum(s.cmdDurationMs, name);
        cmdMap.set(name, e);
        sessCmdNames.add(name);
      }
    }

    let effProj = info.proj;
    if (isSubagent && owner?.kind === 'live') {
      const ownerSummary = indexMap.get(owner.ownerId);
      if (ownerSummary) {
        effProj = getResolvedMeta(ownerSummary, false).proj;
      }
    } else if (isSubagent && owner?.kind === 'deleted' && effProj.id === '__unlinked__') {
      const ownerSummary = indexMap.get(owner.ownerId);
      if (ownerSummary) {
        const ownerProj = getResolvedMeta(ownerSummary, true).proj;
        if (ownerProj.id !== '__unlinked__') effProj = ownerProj;
      }
    }

    const effProjKey = projectKeyOf(effProj);
    const effProjPath = projectPathOf(effProj);
    const pEntry = projMap.get(effProjKey) || {
      key: effProjKey,
      name: effProj.name,
      count: 0,
      sessions: 0,
      tokens: 0,
      path: effProjPath,
    };
    if (!isSubagent) {
      pEntry.count += 1;
      pEntry.sessions += 1;
    }
    pEntry.tokens += sessBilled;
    if (!pEntry.path && effProjPath) pEntry.path = effProjPath;
    projMap.set(effProjKey, pEntry);

    const sessSteps = sliceByDay ? Math.min(s.steps, sessLlmCalls) : s.steps;

    if (isSubagent) {
      subagentBilledTokens += sessBilled;
      if (owner?.kind === 'live') {
        if (sessBilled > 0 || sessLlmCalls > 0) {
          let r = rollupByOwner.get(owner.ownerId);
          if (!r) {
            r = {
              count: 0,
              billedTokens: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              steps: 0,
              toolCalls: 0,
              compactions: 0,
              activeMs: 0,
              slices: emptyBilledSlices(),
              days: new Set(),
              modelNames: new Set(),
              skillNames: new Set(),
              toolNames: new Set(),
              cmdNames: new Set(),
              running: false,
              latestUpdatedAt: 0,
            };
            rollupByOwner.set(owner.ownerId, r);
          }
          r.count += 1;
          r.billedTokens += sessBilled;
          r.inputTokens += sessInput;
          r.cacheReadTokens += sessCacheRead;
          r.outputTokens += sessOutput;
          r.steps += sessSteps;
          r.toolCalls += sessToolCalls;
          r.compactions += sessCompactions;
          r.activeMs += sessActiveMs;
          for (const key of RING_ORDER) r.slices[key] += sessSlices[key] || 0;
          for (const day of sessDays) r.days.add(day);
          for (const name of sessModelNames) r.modelNames.add(name);
          for (const name of sessSkillNames) r.skillNames.add(name);
          for (const name of sessToolNames) r.toolNames.add(name);
          for (const name of sessCmdNames) r.cmdNames.add(name);
          if (info.running) r.running = true;
          if (s.updatedAt > r.latestUpdatedAt) r.latestUpdatedAt = s.updatedAt;
        }
      } else if (owner?.kind === 'deleted') {
        deletedBilledTokens += sessBilled;
      } else {
        unattributedSubagentBilledTokens += sessBilled;
      }
      continue;
    }

    if (isDeleted) {
      deletedSessions++;
      deletedBilledTokens += sessBilled;
      continue;
    }

    liveMainMap.set(s.id, {
      ...info,
      billedTokens: sessBilled,
      inputTokens: sessInput,
      cacheReadTokens: sessCacheRead,
      outputTokens: sessOutput,
      turns: sessTurns,
      steps: sessSteps,
      toolCalls: sessToolCalls,
      compactions: sessCompactions,
      activeMs: sessActiveMs,
      slices: sessSlices,
      modelNames: sessModelNames,
      skillNames: sessSkillNames,
      toolNames: sessToolNames,
      cmdNames: sessCmdNames,
    });
  }

  // Ensure live parent sessions whose subagents were active in [from, to] still appear in the session list
  for (const ownerId of rollupByOwner.keys()) {
    if (liveMainMap.has(ownerId)) continue;
    const ownerSummary = indexMap.get(ownerId);
    if (!ownerSummary || deletedIds.has(ownerId) || subagentIds.has(ownerId)) continue;
    const info = getResolvedMeta(ownerSummary, false);
    const ownerProjKey = projectKeyOf(info.proj);
    const ownerProjPath = projectPathOf(info.proj);
    const pEntry = projMap.get(ownerProjKey) || {
      key: ownerProjKey,
      name: info.proj.name,
      count: 0,
      sessions: 0,
      tokens: 0,
      path: ownerProjPath,
    };
    pEntry.count += 1;
    pEntry.sessions += 1;
    if (!pEntry.path && ownerProjPath) pEntry.path = ownerProjPath;
    projMap.set(ownerProjKey, pEntry);
    liveMainMap.set(ownerId, {
      ...info,
      billedTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      turns: 0,
      steps: 0,
      toolCalls: 0,
      compactions: 0,
      activeMs: 0,
      slices: emptyBilledSlices(),
      modelNames: new Set(),
      skillNames: new Set(),
      toolNames: new Set(),
      cmdNames: new Set(),
    });
  }

  const activeProjectRows = [...projMap.values()].filter((p) => p.sessions > 0);
  const projectDisplayByKey = disambiguateProjectNames(activeProjectRows);

  for (const entry of liveMainMap.values()) {
    const { s, meta, running, archived, proj, title } = entry;
    const projectKey = projectKeyOf(proj);
    const project = projectDisplayByKey.get(projectKey) || proj.name;
    if (archived) archivedSessions++;
    else activeSessions++;

    const rollup = rollupByOwner.get(s.id);
    const hasRollup = Boolean(rollup && rollup.count > 0);
    const ownBilled = entry.billedTokens;
    const subBilled = hasRollup ? rollup!.billedTokens : 0;
    const mergedBilled = ownBilled + subBilled;
    const mergedInput = entry.inputTokens + (hasRollup ? rollup!.inputTokens : 0);
    const mergedCacheRead = entry.cacheReadTokens + (hasRollup ? rollup!.cacheReadTokens : 0);
    const mergedOutput = entry.outputTokens + (hasRollup ? rollup!.outputTokens : 0);
    const mergedSteps = entry.steps + (hasRollup ? rollup!.steps : 0);
    const mergedToolCalls = entry.toolCalls + (hasRollup ? rollup!.toolCalls : 0);
    const mergedCompactions = entry.compactions + (hasRollup ? rollup!.compactions : 0);
    const mergedActiveMs = entry.activeMs + (hasRollup ? rollup!.activeMs : 0);

    for (const key of RING_ORDER) {
      const sliceVal = (entry.slices[key] || 0) + (hasRollup ? rollup!.slices[key] || 0 : 0);
      if (sliceVal > 0) {
        const list = catSessionsMap.get(key) || [];
        list.push({ id: s.id, title, project, tokens: sliceVal });
        catSessionsMap.set(key, list);
      }
    }

    const mergedPromptTotal = mergedInput + mergedCacheRead;
    const mergedCacheHitRate =
      sliceByDay || hasRollup
        ? mergedPromptTotal > 0
          ? mergedCacheRead / mergedPromptTotal
          : 0
        : s.cacheHitRate;

    const mergedDays = new Set<string>(Object.keys(s.daily));
    const mergedModels = new Set<string>(entry.modelNames);
    const mergedSkills = new Set<string>(entry.skillNames);
    const mergedTools = new Set<string>(entry.toolNames);
    const mergedCmds = new Set<string>(entry.cmdNames);
    if (hasRollup) {
      for (const day of rollup!.days) mergedDays.add(day);
      for (const name of rollup!.modelNames) mergedModels.add(name);
      for (const name of rollup!.skillNames) mergedSkills.add(name);
      for (const name of rollup!.toolNames) mergedTools.add(name);
      for (const name of rollup!.cmdNames) mergedCmds.add(name);
    }
    if (!sliceByDay && mergedModels.size === 0 && s.model) {
      mergedModels.add(s.model);
    }

    sessions.push({
      id: s.id,
      title,
      project,
      projectKey,
      projectId: meta?.projectId || s.projectId || proj.path || s.workspaceRoot || undefined,
      projectPath: proj.path,
      createdAt: s.createdAt,
      updatedAt: hasRollup ? Math.max(s.updatedAt, rollup!.latestUpdatedAt) : s.updatedAt,
      running: running || Boolean(hasRollup && rollup!.running),
      archived,
      isCurrent: s.id === currentConvId,
      model: s.model,
      shortModel: s.shortModel,
      turns: entry.turns,
      steps: mergedSteps,
      billedTokens: mergedBilled,
      ...(hasRollup ? { ownBilledTokens: ownBilled, subagentCount: rollup!.count, subagentBilledTokens: subBilled } : {}),
      inputTokens: mergedInput,
      cacheReadTokens: mergedCacheRead,
      outputTokens: mergedOutput,
      currentPromptTokens: s.currentPromptTokens,
      contextWindow: s.contextWindow,
      occupancyPct: s.contextWindow > 0 ? Math.min(100, (s.currentPromptTokens / s.contextWindow) * 100) : 0,
      cacheHitRate: mergedCacheHitRate,
      compactions: mergedCompactions,
      activeMs: mergedActiveMs,
      toolCalls: mergedToolCalls,
      breakdown: s.breakdown,
      lastUser: s.lastUser || s.firstSnippet,
      ...(s.firstSnippet ? { firstSnippet: s.firstSnippet } : {}),
      days: [...mergedDays],
      modelNames: [...mergedModels],
      skillNames: [...mergedSkills],
      toolNames: [...mergedTools],
      cmdNames: [...mergedCmds],
    });
  }

  sessions.sort((a, b) => b.updatedAt - a.updatedAt);

  const totalPrompt = totalInput + totalCacheRead;
  const cacheHitRate = totalPrompt > 0 ? totalCacheRead / totalPrompt : 0;
  const tps =
    llmMs > 0 && totalTimedOutput > 0 ? Math.round((totalTimedOutput / (llmMs / 1000)) * 10) / 10 : 0;

  const projects: InsightsTallyRow[] = activeProjectRows
    .map((p) => ({
      ...p,
      name: projectDisplayByKey.get(p.key) || p.name,
    }))
    .sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions)
    .slice(0, 30);

  const skills: InsightsTallyRow[] = [...skillMap.values()]
    .sort((a, b) => b.count - a.count || b.sessions - a.sessions)
    .slice(0, 40)
    .map((sk) => {
      const cat = skillCatalog.get(sk.name);
      return {
        ...sk,
        description: cat?.description,
        path: cat?.path,
      };
    });

  const tools: InsightsTallyRow[] = [...toolMap.values()]
    .sort((a, b) => b.count - a.count || b.sessions - a.sessions)
    .slice(0, 40);

  const commands: InsightsTallyRow[] = [...cmdMap.values()]
    .sort((a, b) => b.count - a.count || b.sessions - a.sessions)
    .slice(0, 40);

  let toolTokenTotal = 0;
  for (const t of toolMap.values()) {
    if (t.tokens > 0) toolTokenTotal += t.tokens;
  }
  const toolTokenTally: InsightsTallyRow[] = [...toolMap.values()]
    .filter((t) => t.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || b.count - a.count)
    .slice(0, 15);

  let skillTokenTotal = 0;
  for (const sk of skillMap.values()) {
    if (sk.tokens > 0) skillTokenTotal += sk.tokens;
  }
  const skillTokenTally: InsightsTallyRow[] = [...skillMap.values()]
    .filter((sk) => sk.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || b.count - a.count)
    .slice(0, 15)
    .map((sk) => {
      const cat = skillCatalog.get(sk.name);
      return { ...sk, description: cat?.description, path: cat?.path };
    });

  let cmdDurationTotal = 0;
  for (const c of cmdMap.values()) {
    if (c.durationMs > 0) cmdDurationTotal += c.durationMs;
  }
  const cmdDurationTally: InsightsTallyRow[] = [...cmdMap.values()]
    .sort((a, b) => b.durationMs - a.durationMs || b.count - a.count)
    .slice(0, 15);

  const models: InsightsModelRow[] = [...modelMap.values()]
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls)
    .slice(0, 20)
    .map((m) => {
      const { timedOutputTokens, ...row } = m;
      const mPrompt = row.inputTokens + row.cacheReadTokens;
      return {
        ...row,
        cacheHitRate: mPrompt > 0 ? row.cacheReadTokens / mPrompt : 0,
        tps: row.llmMs > 0 && timedOutputTokens > 0 ? Math.round((timedOutputTokens / (row.llmMs / 1000)) * 10) / 10 : 0,
      };
    });

  const categoryTopSessions: Partial<Record<BilledCategory, InsightsCategorySessionRef[]>> = {};
  for (const [key, list] of catSessionsMap.entries()) {
    categoryTopSessions[key] = list.sort((a, b) => b.tokens - a.tokens).slice(0, 5);
  }

  const cacheSurvival = survivalAcc.finalize();

  return {
    kpis: {
      sessions: activeSessions + archivedSessions + deletedSessions,
      activeSessions,
      archivedSessions,
      deletedSessions,
      billedTokens,
      subagentBilledTokens,
      deletedBilledTokens,
      unattributedSubagentBilledTokens,
      inputTokens: totalInput,
      cacheReadTokens: totalCacheRead,
      outputTokens: totalOutput,
      totalTurns,
      cacheHitRate,
      toolCalls,
      toolBusyMs,
      activeMs,
      llmCalls,
      compactions,
    },
    tokenBreakdown: RING_ORDER.map((key) => ({ key, value: sliceTotals[key] })),
    timing: {
      activeMs,
      llmMs,
      toolBusyMs,
      overheadMs,
      idleCarvedMs,
      wallMs,
      outputTokens: totalOutput,
      tps,
      llmCalls,
      toolCalls,
    },
    projects,
    skills,
    tools,
    commands,
    toolTokenTally,
    toolTokenTotal,
    skillTokenTally,
    skillTokenTotal,
    cmdDurationTally,
    cmdDurationTotal,
    models,
    categoryTopSessions,
    cacheSurvival,
    sessions,
    cacheDirty,
  };
}
