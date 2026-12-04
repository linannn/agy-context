import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  FleetAgent,
  FleetAgentStatus,
  FleetEvent,
  FleetSnapshot,
  FleetTask,
} from '../shared/types.ts';
import { emptyBreakdown, memberHueOf } from '../shared/categories.ts';
import {
  ensureConversationMeta,
  getAllCachedConvMeta,
  getCachedConvMeta,
  ID_RE,
  listChildConversationsDetailed,
  peekCachedConvMeta,
} from './conversationService.ts';
import {
  analyzeConversation,
  loadStepDetail,
  oneLine,
  peekConversationPromptSnippet,
  resolveTranscriptPath,
  shortModelName,
} from './transcript.ts';

interface SwarmMemberRaw {
  conversation_id?: string;
  model?: string;
  role?: string;
  killed?: boolean;
  wake_mode?: string;
  wait_since?: string;
}

interface SwarmMembersFile {
  title?: string;
  members?: Record<string, SwarmMemberRaw>;
}

interface SwarmBoardLine {
  seq?: number;
  agent?: string;
  text?: string;
  time?: string;
}

interface SwarmViewFile {
  workstreams?: Array<{
    id?: string;
    title?: string;
    owners?: string[];
    state?: string;
    note?: string;
  }>;
}

interface SwarmDirRef {
  coordinatorId: string;
  appData: string;
  swarmDir: string;
}

interface DiscoveredSwarm extends SwarmDirRef {
  membersFile: SwarmMembersFile;
}

const swarmScanCache = new Map<
  string,
  { scannedAt: number; brainMtimeSig: string; byConv: Map<string, SwarmDirRef> }
>();
const SWARM_SCAN_TTL_MS = 5000;
const SESSION_SWARM_SCAN_TTL_MS = 45_000;

function brainDirsMtimeSig(appDataDirs: readonly string[]): string {
  const parts: string[] = [];
  for (const appData of appDataDirs) {
    try {
      const st = statSync(join(appData, 'brain'));
      parts.push(`${appData}:${st.mtimeMs}`);
    } catch {
      parts.push(`${appData}:0`);
    }
  }
  return parts.join('|');
}

function readJsonSafe<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function findSwarmForConversation(
  appDataDirs: readonly string[],
  convId: string,
  force = false,
  scanTtlMs = SWARM_SCAN_TTL_MS,
): DiscoveredSwarm | null {
  if (!convId || !ID_RE.test(convId)) return null;

  // Fast path: current conversation IS the coordinator
  for (const appData of appDataDirs) {
    const swarmDir = join(appData, 'brain', convId, '.system_generated', 'swarm');
    const membersFile = readJsonSafe<SwarmMembersFile>(join(swarmDir, 'members.json'));
    if (membersFile && membersFile.members) {
      return { coordinatorId: convId, appData, swarmDir, membersFile };
    }
  }

  // Worker path: cache directory index per appDataDirs key; rescan only on TTL expiry or brain dir mtime change
  const dirKey = appDataDirs.join('|');
  const now = Date.now();
  const mtimeSig = brainDirsMtimeSig(appDataDirs);
  let bucket = swarmScanCache.get(dirKey);
  if (force || !bucket || bucket.brainMtimeSig !== mtimeSig || now - bucket.scannedAt > scanTtlMs) {
    const byConv = new Map<string, SwarmDirRef>();
    for (const appData of appDataDirs) {
      const brainDir = join(appData, 'brain');
      let ids: string[] = [];
      try {
        ids = readdirSync(brainDir);
      } catch {
        continue;
      }
      for (const id of ids) {
        if (!ID_RE.test(id)) continue;
        const swarmDir = join(appData, 'brain', id, '.system_generated', 'swarm');
        const mPath = join(swarmDir, 'members.json');
        if (!existsSync(mPath)) continue;
        const membersFile = readJsonSafe<SwarmMembersFile>(mPath);
        if (!membersFile?.members) continue;
        const ref: SwarmDirRef = { coordinatorId: id, appData, swarmDir };
        byConv.set(id, ref);
        for (const m of Object.values(membersFile.members)) {
          if (m?.conversation_id && ID_RE.test(m.conversation_id)) {
            byConv.set(m.conversation_id, ref);
          }
        }
      }
    }
    bucket = { scannedAt: now, brainMtimeSig: mtimeSig, byConv };
    swarmScanCache.set(dirKey, bucket);
    if (swarmScanCache.size > 16) {
      const oldest = swarmScanCache.keys().next().value;
      if (oldest !== undefined) swarmScanCache.delete(oldest);
    }
  }

  const ref = bucket.byConv.get(convId);
  if (!ref) return null;
  const freshMembers = readJsonSafe<SwarmMembersFile>(join(ref.swarmDir, 'members.json'));
  if (!freshMembers?.members) return null;
  return { ...ref, membersFile: freshMembers };
}

export function hasSwarmForConversation(
  appDataDirs: readonly string[],
  convId: string,
  force = false,
): boolean {
  return Boolean(findSwarmForConversation(appDataDirs, convId, force, SESSION_SWARM_SCAN_TTL_MS));
}

function locateAppData(appDataDirs: readonly string[], convId: string): string | null {
  for (const d of appDataDirs) {
    if (resolveTranscriptPath(d, convId)) return d;
  }
  return null;
}

function stripMessageEnvelope(raw: string): string {
  const text = (raw || '').trim();
  if (!text) return '';
  const m = /^\[Message\][^\n]*?\bcontent=([\s\S]*)$/i.exec(text);
  if (m && m[1]) return m[1].trim();
  const idx = text.indexOf('content=');
  if (text.startsWith('[Message]') && idx > 0) return text.slice(idx + 8).trim();
  return text;
}

function clipText(raw: string, maxLen = 4000): string {
  const clean = (raw || '').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}\n…`;
}

function stringifyArg(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (val && typeof val === 'object') {
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return '';
    }
  }
  return '';
}

function messageFingerprint(fromId: string, toId: string, text: string): string {
  const norm = text.replace(/\s+/g, ' ').trim().slice(0, 72);
  return `${fromId}->${toId}:${norm}`;
}

function deriveStatus(runState: string | undefined, hasError: boolean, killed: boolean, lastType: string): FleetAgentStatus {
  if (killed) return 'killed';
  if (runState === 'RUN_STATE_RUNNING') return 'running';
  if (hasError) return 'failed';
  if (lastType === 'PLANNER_RESPONSE') return 'done';
  return 'idle';
}

interface FleetCacheEntry {
  fingerprint: string;
  builtAt: number;
  agentIds: string[];
  swarmDir?: string;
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
): string {
  const parts: string[] = [convId];
  for (const id of agentIds) {
    const resolved = resolveTranscriptAcrossDirs(appDataDirs, id);
    const meta = peekCachedConvMeta(id);
    parts.push(
      `${id}:${resolved ? `${resolved.stat.mtime}:${resolved.stat.size}` : '0'}:${meta?.runState || ''}:${meta?.title || ''}:${meta?.parentConversationId || ''}:${meta?.rootConversationId || ''}`,
    );
  }
  if (swarmDir) {
    parts.push(
      `sw:${swarmDir}:${statSig(join(swarmDir, 'members.json'))}:${statSig(join(swarmDir, 'board.jsonl'))}:${statSig(join(swarmDir, 'view.json'))}`,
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

  let swarm = findSwarmForConversation(appDataDirs, convId, opts.force === true);
  const cacheKey = `${appDataDirs.join('|')}#${convId}`;
  const existing = fleetSnapCache.get(cacheKey);
  if (!swarm && existing?.snapshot.rootId && existing.snapshot.rootId !== convId) {
    swarm = findSwarmForConversation(appDataDirs, existing.snapshot.rootId, opts.force === true);
  }
  if (!opts.force && existing && existing.swarmDir === swarm?.swarmDir) {
    const ttl = existing.snapshot.stats.running > 0 ? FLEET_CACHE_RUNNING_TTL_MS : FLEET_CACHE_IDLE_TTL_MS;
    if (Date.now() - existing.builtAt < ttl) {
      const fp = computeFleetFingerprint(appDataDirs, convId, existing.agentIds, existing.swarmDir);
      if (fp === existing.fingerprint) {
        return existing.snapshot;
      }
    }
  }

  const allMeta = getAllCachedConvMeta();
  let selfMeta = getCachedConvMeta(convId);
  if (opts.force === true || (!swarm && !selfMeta)) {
    selfMeta = await ensureConversationMeta(convId, 800, opts.force === true);
  }

  let rootId = swarm?.coordinatorId || selfMeta?.rootConversationId || selfMeta?.parentConversationId || convId;
  if (!swarm && rootId !== convId) {
    swarm = findSwarmForConversation(appDataDirs, rootId, opts.force === true);
    if (swarm?.coordinatorId) rootId = swarm.coordinatorId;
  }

  const agentIds = new Set<string>([rootId, convId]);
  const parentMap = new Map<string, string | null>([[rootId, null]]);
  const roleMap = new Map<string, string>();
  const nameMap = new Map<string, string>();
  const killedSet = new Set<string>();
  const swarmMemberIds = new Set<string>();

  if (swarm?.membersFile?.members) {
    swarmMemberIds.add(swarm.coordinatorId);
    nameMap.set(swarm.coordinatorId, 'coordinator');
    roleMap.set(swarm.coordinatorId, 'Coordinator');
    for (const [rosterName, info] of Object.entries(swarm.membersFile.members)) {
      const mid = info?.conversation_id;
      if (!mid || !ID_RE.test(mid)) continue;
      swarmMemberIds.add(mid);
      agentIds.add(mid);
      if (mid !== rootId) parentMap.set(mid, rootId);
      nameMap.set(mid, rosterName);
      roleMap.set(mid, info.role || 'worker');
      if (info.killed) killedSet.add(mid);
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
  let scanned = 0;
  while (queue.length > 0 && scanned < 48) {
    const id = queue.shift()!;
    if (visitedSnaps.has(id)) continue;
    scanned++;
    const appData = getAppData(id);
    const snap = appData ? analyzeConversation(appData, id, { includeLocalConfig: false }) : null;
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
  const agents: FleetAgent[] = [];
  const events: FleetEvent[] = [];
  const tasks: FleetTask[] = [];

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

    agents.push({
      id,
      parentId: isRoot ? null : parentMap.get(id) ?? rootId,
      name: displayName,
      role: roleMap.get(id) || (isRoot ? 'Coordinator' : 'Subagent'),
      model: snap?.summary.model || '',
      shortModel: snap?.summary.shortModel || shortModelName(snap?.summary.model || ''),
      status: deriveStatus(meta?.runState, Boolean(lastNode?.hasError), killedSet.has(id), lastNode?.type || ''),
      duty: oneLine(snippet || meta?.summary || displayName, 140),
      hue: memberHueOf(idx, isRoot),
      isSelf,
      isRoot,
      promptTokens,
      contextWindow,
      occupancyPct,
      totalBilledTokens: snap?.summary.totalBilledTokens || 0,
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

  // Derive Delegation, Relay & Report events + Subagent Tasks with real Prompt / Message / Reply content
  let evtSeq = 1;
  const seenMessages: Array<{ fp: string; time: number }> = [];
  const pendingReports: FleetEvent[] = [];

  for (const agent of agents) {
    const snap = visitedSnaps.get(agent.id);
    if (!snap) continue;
    const agentAppData = getAppData(agent.id);

    for (const sub of snap.subagents) {
      const target = sub.conversationId ? agentById.get(sub.conversationId) : undefined;
      const toId = target?.id || sub.conversationId || `pending-${sub.stepIndex}`;
      const toName = target?.name || sub.role;
      let fullPrompt = sub.prompt || '';
      if (!fullPrompt && agentAppData) {
        const stepDet = loadStepDetail(agentAppData, agent.id, sub.stepIndex);
        const argPrompt = stringifyArg(stepDet?.matchedTool?.args?.Prompt);
        if (argPrompt) fullPrompt = clipText(argPrompt, 4000);
      }
      const descText = fullPrompt || target?.duty || '';

      const delegationStatus =
        sub.status === 'ERROR' && target?.status !== 'running'
          ? 'failed'
          : target?.status || sub.status;

      events.push({
        id: `del-${agent.id}-${sub.stepIndex}`,
        seq: evtSeq++,
        time: sub.time,
        kind: 'delegation',
        fromId: agent.id,
        fromName: agent.name,
        toId,
        toName,
        preview: oneLine(descText || `委派任务给 ${sub.role}`, 180),
        text: descText || `委派 ${sub.role} (${sub.typeName || 'subagent'}, model: ${sub.model})`,
        status: delegationStatus,
        convId: agent.id,
        stepIndex: sub.stepIndex,
      });

      const taskStatus: FleetTask['status'] =
        target?.status === 'running'
          ? 'in_progress'
          : target?.status === 'failed' || target?.status === 'killed' || sub.status === 'ERROR'
            ? 'failed'
            : target?.hasTranscript
              ? 'done'
              : 'pending';

      tasks.push({
        id: `task-sub-${agent.id.slice(0, 8)}-${sub.stepIndex}-${toId.slice(0, 6)}`,
        subject: sub.role,
        ownerId: toId,
        ownerName: toName,
        status: taskStatus,
        kind: 'subagent',
        description: descText || undefined,
        reply: target?.lastReply,
        createdAt: sub.time,
      });
    }

    // Track send_message calls (authoritative sender side) and collect SYSTEM_MESSAGE reports for dedupe
    for (const node of snap.nodes) {
      if (node.tool === 'send_message') {
        const detail = agentAppData ? loadStepDetail(agentAppData, agent.id, node.seq) : null;
        const rawMsg = stringifyArg(detail?.matchedTool?.args?.Message);
        const msgText = rawMsg ? clipText(rawMsg, 4000) : node.preview || node.label;
        const rawRecipient = stringifyArg(detail?.matchedTool?.args?.Recipient);
        const resolvedByRaw = rawRecipient
          ? agentById.get(rawRecipient) || agentByName.get(rawRecipient.toLowerCase())
          : undefined;
        const fallbackParent = !rawRecipient ? agentById.get(agent.parentId || rootId) : undefined;
        const recipient = resolvedByRaw || fallbackParent;
        const toId = recipient?.id || rawRecipient || agent.parentId || rootId;
        const toName = recipient?.name || (rawRecipient ? `Subagent ${rawRecipient.slice(0, 6)}` : 'Peer');
        // Direction semantics: child -> parent is a report; parent -> child or peer is a message
        const kind: FleetEvent['kind'] = agent.parentId && agent.parentId === toId ? 'report' : 'message';
        const fp = messageFingerprint(agent.id, toId, msgText);
        seenMessages.push({ fp, time: node.time });
        events.push({
          id: `msg-${agent.id}-${node.seq}`,
          seq: evtSeq++,
          time: node.time,
          kind,
          fromId: agent.id,
          fromName: agent.name,
          toId,
          toName,
          preview: oneLine(msgText, 180),
          text: msgText,
          convId: agent.id,
          stepIndex: node.seq,
        });
      } else if (node.type === 'SYSTEM_MESSAGE' && /sender=([0-9a-f-]{8,})/i.test(node.preview)) {
        const m = /sender=([0-9a-f-]{8,})/i.exec(node.preview);
        const senderId = m?.[1] || '';
        const sender = agentById.get(senderId);
        if (sender) {
          const detail = agentAppData ? loadStepDetail(agentAppData, agent.id, node.seq) : null;
          const rawContent =
            typeof detail?.step?.content === 'string' && detail.step.content.trim()
              ? detail.step.content
              : node.preview;
          const cleanBody = clipText(stripMessageEnvelope(rawContent), 4000);
          // Direction semantics: child -> parent is report, parent -> child is message
          const kind: FleetEvent['kind'] = sender.parentId && sender.parentId === agent.id ? 'report' : 'message';
          pendingReports.push({
            id: `rep-${agent.id}-${node.seq}`,
            seq: evtSeq++,
            time: node.time,
            kind,
            fromId: sender.id,
            fromName: sender.name,
            toId: agent.id,
            toName: agent.name,
            preview: oneLine(cleanBody, 180),
            text: cleanBody,
            convId: agent.id,
            stepIndex: node.seq,
          });
        }
      }
    }
  }

  // Only keep receiver-side SYSTEM_MESSAGE events that were not already captured via sender's send_message
  for (const rep of pendingReports) {
    const fp = messageFingerprint(rep.fromId, rep.toId, rep.text);
    const dup = seenMessages.some(
      (sm) => sm.fp === fp && (sm.time === 0 || rep.time === 0 || Math.abs(sm.time - rep.time) <= 15_000),
    );
    if (!dup) events.push(rep);
  }

  // Merge Native Swarm board.jsonl & view.json workstreams if present
  if (swarm) {
    const boardPath = join(swarm.swarmDir, 'board.jsonl');
    if (existsSync(boardPath)) {
      try {
        const lines = readFileSync(boardPath, 'utf-8').split('\n').filter((l) => l.trim());
        for (const line of lines.slice(-200)) {
          try {
            const row = JSON.parse(line) as SwarmBoardLine;
            const fromName = String(row.agent || 'unknown');
            const fromAgent = agentByName.get(fromName.toLowerCase());
            const text = String(row.text || '');
            const mentionMatches = [...text.matchAll(/@([a-z0-9_-]+)/gi)].map((m) => m[1]);
            const firstTarget = mentionMatches
              .map((m) => agentByName.get(m.toLowerCase()))
              .find(Boolean);
            const isAllMention = mentionMatches.some((m) => m.toLowerCase() === 'all');
            const tMs = row.time ? Date.parse(row.time) : 0;
            events.push({
              id: `board-${row.seq ?? evtSeq}`,
              seq: row.seq ?? evtSeq++,
              time: Number.isFinite(tMs) ? tMs : 0,
              kind: 'board',
              fromId: fromAgent?.id || fromName,
              fromName: fromAgent?.name || fromName,
              toId: firstTarget?.id || (isAllMention ? '__all__' : '__board__'),
              toName: firstTarget?.name || (isAllMention ? '@all' : 'Board'),
              preview: oneLine(text, 160),
              text,
              mentions: mentionMatches,
            });
          } catch {
            // ignore bad board line
          }
        }
      } catch {
        // ignore read error
      }
    }

    const viewFile = readJsonSafe<SwarmViewFile>(join(swarm.swarmDir, 'view.json'));
    if (Array.isArray(viewFile?.workstreams)) {
      for (const ws of viewFile.workstreams) {
        if (!ws?.title) continue;
        const ownerName = ws.owners?.[0] || 'coordinator';
        const owner = agentByName.get(ownerName.toLowerCase());
        const st =
          ws.state === 'active' || ws.state === 'review'
            ? 'in_progress'
            : ws.state === 'done'
              ? 'done'
              : ws.state === 'failed' || ws.state === 'blocked'
                ? 'failed'
                : 'pending';
        tasks.push({
          id: `ws-${ws.id || ws.title}`,
          subject: ws.title,
          ownerId: owner?.id || ownerName,
          ownerName: owner?.name || ownerName,
          status: st,
          kind: 'workstream',
          description: ws.note,
        });
      }
    }
  }

  events.sort((a, b) => (b.time - a.time) || (b.seq - a.seq));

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

  const fingerprint = computeFleetFingerprint(appDataDirs, convId, orderedIds, swarm?.swarmDir);
  const snapshot: FleetSnapshot = {
    rootId,
    currentId: convId,
    etag: fingerprint,
    source,
    swarmTitle: swarm?.membersFile?.title,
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
      builtAt: Date.now(),
      agentIds: orderedIds,
      swarmDir: swarm?.swarmDir,
      snapshot,
    });
    if (fleetSnapCache.size > 24) {
      const first = fleetSnapCache.keys().next().value;
      if (first !== undefined) fleetSnapCache.delete(first);
    }
  }
  return snapshot;
}
