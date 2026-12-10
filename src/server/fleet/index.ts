import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  FleetAgent,
  FleetAgentStatus,
  FleetSnapshot,
} from '../../shared/types.ts';
import { emptyBreakdown, memberHueOf } from '../../shared/categories.ts';
import {
  ensureConversationMeta,
  getAllCachedConvMeta,
  getCachedConvMeta,
  ID_RE,
  isKnownTopLevelConversation,
  listChildConversationsDetailed,
  peekCachedConvMeta,
} from '../conversationService.ts';
import { resolveParentIdFromLedger } from '../insights/index.ts';
import {
  analyzeConversation,
  loadStepDetail,
  oneLine,
  peekConversationPromptSnippet,
  resolveTranscriptPath,
  shortModelName,
} from '../transcript/index.ts';
import { peekConversationSubagentInfo } from '../transcript/index.ts';
import {
  findCoordinatorSwarmSync,
  findSwarmForConversationAsync,
  getSwarmViewCandidatePaths,
  hasSwarmForConversation,
  isPlainRecord,
  peekSwarmScanBucket,
  warmSwarmIndex,
} from './swarmIndex.ts';
import {
  clipText,
  collectFleetEventsAndTasks,
  TERMINAL_STEP_STATUSES,
} from './events.ts';

export { hasSwarmForConversation, warmSwarmIndex };

function locateAppData(appDataDirs: readonly string[], convId: string): string | null {
  for (const d of appDataDirs) {
    if (resolveTranscriptPath(d, convId)) return d;
  }
  return null;
}

const IN_FLIGHT_TAIL_MAX_AGE_MS = 30 * 60_000;

function deriveStatus(
  runState: string | undefined,
  hasError: boolean,
  killed: boolean,
  lastType: string,
  lastAssistantKind?: string,
  lastTool?: string,
  lastStatus?: string,
  isSwarmMember = false,
  tailIsFresh = false,
  isRoot = false,
): FleetAgentStatus {
  if (killed) return 'killed';
  if (runState === 'RUN_STATE_RUNNING') return 'running';
  if (hasError) return 'failed';
  const isTerminalStep = TERMINAL_STEP_STATUSES.has((lastStatus || '').toUpperCase());
  const explicitlyIdle = Boolean(runState) && runState !== 'RUN_STATE_UNSPECIFIED';
  const hasInFlightTail =
    tailIsFresh &&
    !isTerminalStep &&
    (lastStatus === 'RUNNING' ||
      lastStatus === 'PENDING' ||
      (lastType === 'PLANNER_RESPONSE' && lastAssistantKind === 'tool'));
  if (!explicitlyIdle && hasInFlightTail) return 'running';
  if (isSwarmMember) return 'waiting';
  if (isTerminalStep) return isRoot ? 'idle' : 'killed';
  if (lastType === 'PLANNER_RESPONSE' && lastAssistantKind !== 'tool') return 'done';
  if (lastType === 'GENERIC' && lastTool === 'send_message' && lastStatus === 'DONE') return 'done';
  return 'idle';
}

interface FleetCacheEntry {
  fingerprint: string;
  builtAt: number;
  agentIds: string[];
  swarmDir?: string;
  swarmViewPaths?: string[];
  snapshot: FleetSnapshot;
}

const fleetSnapCache = new Map<string, FleetCacheEntry>();
const FLEET_CACHE_IDLE_TTL_MS = 20_000;
const FLEET_CACHE_RUNNING_TTL_MS = 5_000;

function statSig(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '0';
  }
}

function resolveTranscriptAcrossDirs(appDataDirs: readonly string[], convId: string) {
  for (const d of appDataDirs) {
    const resolved = resolveTranscriptPath(d, convId);
    if (resolved) return resolved;
  }
  return null;
}

function computeFleetFingerprint(
  appDataDirs: readonly string[],
  convId: string,
  agentIds: readonly string[],
  swarmDir?: string,
  nowMs = Date.now(),
  swarmViewPaths?: readonly string[],
): string {
  const parts: string[] = [convId];
  for (const id of agentIds) {
    const resolved = resolveTranscriptAcrossDirs(appDataDirs, id);
    const meta = peekCachedConvMeta(id);
    const tailFresh =
      resolved && resolved.stat.mtime > 0 && nowMs - resolved.stat.mtime <= IN_FLIGHT_TAIL_MAX_AGE_MS ? 1 : 0;
    parts.push(
      `${id}:${resolved ? `${resolved.stat.mtime}:${resolved.stat.size}:${tailFresh}` : '0'}:${meta?.runState || ''}:${meta?.title || ''}:${meta?.parentConversationId || ''}:${meta?.rootConversationId || ''}`,
    );
  }
  if (swarmDir) {
    const viewPaths = swarmViewPaths && swarmViewPaths.length > 0 ? swarmViewPaths : [join(swarmDir, 'view.json')];
    const viewSig = viewPaths.map((p) => `${p}=${statSig(p)}`).join(',');
    parts.push(
      `sw:${swarmDir}:${statSig(join(swarmDir, 'members.json'))}:${statSig(join(swarmDir, 'board.jsonl'))}:${viewSig}`,
    );
  } else {
    parts.push('sw:none');
  }
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32);
}

export async function buildFleetSnapshot(
  appDataDirs: readonly string[],
  convId: string,
  opts: { force?: boolean } = {},
): Promise<FleetSnapshot> {
  if (!convId || !ID_RE.test(convId)) {
    return {
      rootId: '',
      currentId: '',
      etag: 'empty',
      source: 'none',
      agents: [],
      events: [],
      tasks: [],
      stats: { agents: 0, running: 0, tasks: 0, messages: 0 },
    };
  }

  const dirKey = appDataDirs.join('|');
  const cacheKey = `${dirKey}#${convId}`;
  const existing = fleetSnapCache.get(cacheKey);
  const coordSwarm = findCoordinatorSwarmSync(appDataDirs, convId);
  const rootCoordSwarm =
    !coordSwarm && existing?.snapshot.rootId && existing.snapshot.rootId !== convId
      ? findCoordinatorSwarmSync(appDataDirs, existing.snapshot.rootId)
      : null;

  // Fast cache check before any brain/ directory scan: O(1) coordinator/memory checks + fingerprint
  const checkNowMs = Date.now();
  if (!opts.force && existing) {
    const ttl = existing.snapshot.stats.running > 0 ? FLEET_CACHE_RUNNING_TTL_MS : FLEET_CACHE_IDLE_TTL_MS;
    if (checkNowMs - existing.builtAt < ttl) {
      const memBucket = peekSwarmScanBucket(dirKey);
      const memRef =
        memBucket?.byConv.get(convId) ||
        (existing.snapshot.rootId && existing.snapshot.rootId !== convId
          ? memBucket?.byConv.get(existing.snapshot.rootId)
          : undefined);
      const quickSwarmDir = coordSwarm?.swarmDir || rootCoordSwarm?.swarmDir || memRef?.swarmDir;
      const swarmAligned = existing.swarmDir
        ? !coordSwarm || existing.swarmDir === coordSwarm.swarmDir
        : !quickSwarmDir;
      if (swarmAligned) {
        const fp = computeFleetFingerprint(
          appDataDirs,
          convId,
          existing.agentIds,
          existing.swarmDir,
          checkNowMs,
          existing.swarmViewPaths,
        );
        if (fp === existing.fingerprint) {
          return existing.snapshot;
        }
      }
    }
  }

  let swarm =
    coordSwarm || (await findSwarmForConversationAsync(appDataDirs, convId, opts.force === true));

  const allMeta = getAllCachedConvMeta();
  let selfMeta = getCachedConvMeta(convId);
  if (opts.force === true || (!swarm && !selfMeta)) {
    selfMeta = await ensureConversationMeta(convId, 800, opts.force === true);
  }

  const discoveredParents = new Map<string, string>();
  const validMetaRoot =
    selfMeta?.rootConversationId && ID_RE.test(selfMeta.rootConversationId) ? selfMeta.rootConversationId : '';
  let rootId = swarm?.coordinatorId || validMetaRoot || convId;
  if (!swarm && rootId === convId && (Boolean(selfMeta?.parentConversationId) || !isKnownTopLevelConversation(convId))) {
    // RPC metadata unavailable or partial: walk parent links via metadata, local transcript headers & ledger
    let cur = convId;
    const seen = new Set<string>([cur]);
    for (let depth = 0; depth < 8; depth++) {
      const curMeta = cur === convId ? selfMeta : peekCachedConvMeta(cur);
      if (curMeta?.rootConversationId && ID_RE.test(curMeta.rootConversationId)) {
        if (
          curMeta.parentConversationId &&
          ID_RE.test(curMeta.parentConversationId) &&
          curMeta.parentConversationId !== cur &&
          !seen.has(curMeta.parentConversationId)
        ) {
          discoveredParents.set(cur, curMeta.parentConversationId);
        }
        rootId = curMeta.rootConversationId;
        break;
      }
      let parentId = curMeta?.parentConversationId || '';
      if (!parentId && !isKnownTopLevelConversation(cur)) {
        const curAppData = locateAppData(appDataDirs, cur);
        if (curAppData) parentId = peekConversationSubagentInfo(curAppData, cur).parentId;
        if (!parentId) parentId = resolveParentIdFromLedger(cur, appDataDirs);
      }
      if (!parentId || !ID_RE.test(parentId) || seen.has(parentId)) break;
      discoveredParents.set(cur, parentId);
      seen.add(parentId);
      cur = parentId;
      rootId = parentId;
    }
  }
  if (!swarm && rootId !== convId) {
    swarm = await findSwarmForConversationAsync(appDataDirs, rootId, opts.force === true);
    if (swarm?.coordinatorId) rootId = swarm.coordinatorId;
  }

  const agentIds = new Set<string>([rootId, convId]);
  const parentMap = new Map<string, string | null>([[rootId, null]]);
  for (const [childId, parentId] of discoveredParents.entries()) {
    agentIds.add(childId);
    agentIds.add(parentId);
    if (childId !== rootId) parentMap.set(childId, parentId);
  }
  const roleMap = new Map<string, string>();
  const nameMap = new Map<string, string>();
  const killedSet = new Set<string>();
  const swarmMemberIds = new Set<string>();

  if (swarm && isPlainRecord(swarm.membersFile.members)) {
    swarmMemberIds.add(swarm.coordinatorId);
    nameMap.set(swarm.coordinatorId, 'coordinator');
    roleMap.set(swarm.coordinatorId, 'Coordinator');
    for (const [rosterName, info] of Object.entries(swarm.membersFile.members)) {
      if (!isPlainRecord(info)) continue;
      const mid = typeof info.conversation_id === 'string' ? info.conversation_id : '';
      if (!mid || !ID_RE.test(mid)) continue;
      swarmMemberIds.add(mid);
      agentIds.add(mid);
      if (mid !== rootId) parentMap.set(mid, rootId);
      nameMap.set(mid, rosterName);
      roleMap.set(mid, typeof info.role === 'string' && info.role ? info.role : 'worker');
      if (info.killed === true) killedSet.add(mid);
    }
  }

  // Pull ConversationService children of rootId (and convId if different)
  const [rootChildrenRes, convChildrenRes] = await Promise.all([
    listChildConversationsDetailed(rootId, opts.force === true),
    convId !== rootId
      ? listChildConversationsDetailed(convId, opts.force === true)
      : Promise.resolve({ items: [], failed: false }),
  ]);
  const childRpcFailed = rootChildrenRes.failed || convChildrenRes.failed;
  const rootChildren = rootChildrenRes.items;
  const convChildren = convChildrenRes.items;
  for (const child of rootChildren) {
    agentIds.add(child.id);
    if (!parentMap.has(child.id)) {
      parentMap.set(child.id, child.parentConversationId || rootId);
    }
  }
  for (const child of convChildren) {
    agentIds.add(child.id);
    if (!parentMap.has(child.id)) {
      parentMap.set(child.id, child.parentConversationId || convId);
    }
  }

  // Also scan cached ConversationService entries matching rootConversationId
  for (const m of allMeta.values()) {
    if (m.rootConversationId === rootId || m.parentConversationId === rootId || m.parentConversationId === convId) {
      agentIds.add(m.id);
      if (!parentMap.has(m.id)) {
        parentMap.set(m.id, m.parentConversationId || rootId);
      }
    }
  }

  // Inspect root & current transcripts for invoke_subagent references (captures subagents even if ConversationService didn't list them)
  const queue = [...agentIds];
  const visitedSnaps = new Map<string, ReturnType<typeof analyzeConversation>>();
  const appDataById = new Map<string, string | null>();
  const getAppData = (id: string): string | null => {
    if (appDataById.has(id)) return appDataById.get(id)!;
    const found = locateAppData(appDataDirs, id);
    appDataById.set(id, found);
    return found;
  };
  let scannedChildren = 0;
  const MAX_FLEET_SCAN = 256;
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visitedSnaps.has(id)) continue;
    if (id !== rootId && scannedChildren >= MAX_FLEET_SCAN) break;
    if (id !== rootId) scannedChildren++;
    const appData = getAppData(id);
    const snap = appData
      ? analyzeConversation(appData, id, {
          includeLocalConfig: false,
          isSubagent: id !== rootId,
          retainIncremental: id === rootId || id === convId,
        })
      : null;
    visitedSnaps.set(id, snap);
    if (snap) {
      for (const sub of snap.subagents) {
        if (sub.conversationId && ID_RE.test(sub.conversationId)) {
          if (!agentIds.has(sub.conversationId)) {
            agentIds.add(sub.conversationId);
            queue.push(sub.conversationId);
          }
          if (!parentMap.has(sub.conversationId)) parentMap.set(sub.conversationId, id);
          if (!roleMap.has(sub.conversationId) && sub.role) roleMap.set(sub.conversationId, sub.role);
        }
      }
    }
  }

  const orderedIds = [rootId, ...[...agentIds].filter((id) => id !== rootId)];
  const justRefreshed = new Set<string>([
    ...(opts.force === true ? [convId] : []),
    ...rootChildren.map((c) => c.id),
    ...convChildren.map((c) => c.id),
  ]);
  if (process.env.ANTIGRAVITY_LS_ADDRESS) {
    const missingMetaIds = orderedIds
      .filter((id) => !peekCachedConvMeta(id) && !justRefreshed.has(id))
      .slice(0, 8);
    if (missingMetaIds.length > 0) {
      let cursor = 0;
      const workerCount = Math.min(4, missingMetaIds.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < missingMetaIds.length) {
            const mid = missingMetaIds[cursor++];
            await ensureConversationMeta(mid, 250, false);
            justRefreshed.add(mid);
          }
        }),
      );
    }
  }
  const agents: FleetAgent[] = [];
  const buildNowMs = Date.now();

  orderedIds.forEach((id, idx) => {
    const snap = visitedSnaps.get(id) || null;
    const meta = getCachedConvMeta(id, opts.force === true && !justRefreshed.has(id));
    const appData = getAppData(id);
    const snippet = appData ? peekConversationPromptSnippet(appData, id) : '';
    const isRoot = id === rootId;
    const isSelf = id === convId;

    const displayName =
      nameMap.get(id) ||
      roleMap.get(id) ||
      meta?.title ||
      (isRoot ? 'Root Agent' : `Subagent ${id.slice(0, 6)}`);

    const lastNode = snap && snap.nodes.length > 0 ? snap.nodes[snap.nodes.length - 1] : null;
    const assistantNodes = snap ? [...snap.nodes].reverse().filter((n) => n.cat === 'assistant' && n.preview) : [];
    const lastAnswer = assistantNodes.find((n) => n.assistantKind === 'answer') || assistantNodes[0] || null;

    let fullLastReply = '';
    if (appData && lastAnswer) {
      const detail = loadStepDetail(appData, id, lastAnswer.seq);
      const fullContent = typeof detail?.step?.content === 'string' ? detail.step.content.trim() : '';
      if (fullContent) fullLastReply = clipText(fullContent, 4000);
    }
    if (!fullLastReply && lastAnswer?.assistantKind === 'answer') {
      fullLastReply = lastAnswer.preview;
    }

    const promptTokens = snap?.summary.currentPromptTokens || 0;
    const contextWindow = snap?.summary.contextWindow || 1_000_000;
    const occupancyPct = contextWindow > 0 ? Math.min(100, (promptTokens / contextWindow) * 100) : 0;

    const transcriptMtime = appData ? resolveTranscriptPath(appData, id)?.stat.mtime || 0 : 0;
    const tailIsFresh = transcriptMtime > 0 && buildNowMs - transcriptMtime <= IN_FLIGHT_TAIL_MAX_AGE_MS;

    agents.push({
      id,
      parentId: isRoot ? null : parentMap.get(id) ?? rootId,
      name: displayName,
      role: roleMap.get(id) || (isRoot ? 'Coordinator' : 'Subagent'),
      model: snap?.summary.model || '',
      shortModel: snap?.summary.shortModel || shortModelName(snap?.summary.model || ''),
      status: deriveStatus(
        meta?.runState,
        Boolean(lastNode?.hasError),
        killedSet.has(id),
        lastNode?.type || '',
        lastNode?.assistantKind,
        lastNode?.tool,
        lastNode?.status,
        swarmMemberIds.has(id),
        tailIsFresh,
        isRoot,
      ),
      duty: oneLine(snippet || meta?.summary || displayName, 140),
      hue: memberHueOf(idx, isRoot),
      isSelf,
      isRoot,
      promptTokens,
      contextWindow,
      occupancyPct,
      totalBilledTokens: snap?.summary.totalBilledTokens || 0,
      inputTokens: snap?.summary.sessionInputTokens || 0,
      cacheReadTokens: snap?.summary.sessionCacheReadTokens || 0,
      outputTokens: snap?.summary.totalOutputTokens || 0,
      turns: snap?.counts.turns || 0,
      steps: snap?.counts.steps || 0,
      activeMs: snap?.timing.activeMs || 0,
      breakdown: snap?.current || emptyBreakdown(),
      createdAt: meta?.createTime || (snap?.summary.firstTimestamp ? Date.parse(snap.summary.firstTimestamp) : 0),
      updatedAt: meta?.updateTime || (snap?.summary.lastTimestamp ? Date.parse(snap.summary.lastTimestamp) : 0),
      lastReply: fullLastReply || undefined,
      errorText: lastNode?.hasError ? lastNode.preview : undefined,
      hasTranscript: Boolean(snap),
    });
  });

  const agentById = new Map(agents.map((a) => [a.id, a]));
  const agentByName = new Map(agents.map((a) => [a.name.toLowerCase(), a]));

  const swarmViewPaths = swarm ? getSwarmViewCandidatePaths(swarm) : undefined;
  const { events, tasks } = collectFleetEventsAndTasks({
    agents,
    agentById,
    agentByName,
    visitedSnaps,
    getAppData,
    rootId,
    swarm,
    swarmViewPaths,
  });

  const hasSubagents = agents.length > 1 && !swarm;
  const hasNonSwarmSubagents = Boolean(swarm && orderedIds.some((id) => !swarmMemberIds.has(id)));
  const source: FleetSnapshot['source'] =
    hasNonSwarmSubagents
      ? 'hybrid'
      : swarm
        ? 'swarm'
        : hasSubagents || agents.length > 1
          ? 'subagents'
          : 'none';

  const fingerprint = computeFleetFingerprint(
    appDataDirs,
    convId,
    orderedIds,
    swarm?.swarmDir,
    buildNowMs,
    swarmViewPaths,
  );
  const snapshot: FleetSnapshot = {
    rootId,
    currentId: convId,
    etag: fingerprint,
    source,
    swarmTitle: typeof swarm?.membersFile?.title === 'string' ? swarm.membersFile.title : undefined,
    agents,
    events,
    tasks,
    stats: {
      agents: agents.length,
      running: agents.filter((a) => a.status === 'running').length,
      tasks: tasks.length,
      messages: events.length,
    },
  };
  if (!childRpcFailed) {
    fleetSnapCache.set(cacheKey, {
      fingerprint,
      builtAt: buildNowMs,
      agentIds: orderedIds,
      swarmDir: swarm?.swarmDir,
      swarmViewPaths,
      snapshot,
    });
    if (fleetSnapCache.size > 24) {
      const first = fleetSnapCache.keys().next().value;
      if (first !== undefined) fleetSnapCache.delete(first);
    }
  }
  return snapshot;
}
