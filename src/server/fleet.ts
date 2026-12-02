import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
  getAllCachedConvMeta,
  getCachedConvMeta,
  ID_RE,
  listChildConversations,
} from './conversationService.ts';
import {
  analyzeConversation,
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

interface DiscoveredSwarm {
  coordinatorId: string;
  appData: string;
  swarmDir: string;
  membersFile: SwarmMembersFile;
}

const swarmScanCache = { scannedAt: 0, byConv: new Map<string, DiscoveredSwarm>() };
const SWARM_SCAN_TTL_MS = 5000;

function readJsonSafe<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function findSwarmForConversation(appDataDirs: readonly string[], convId: string): DiscoveredSwarm | null {
  if (!convId || !ID_RE.test(convId)) return null;

  // Fast path: current conversation IS the coordinator
  for (const appData of appDataDirs) {
    const swarmDir = join(appData, 'brain', convId, '.system_generated', 'swarm');
    const membersFile = readJsonSafe<SwarmMembersFile>(join(swarmDir, 'members.json'));
    if (membersFile && membersFile.members) {
      return { coordinatorId: convId, appData, swarmDir, membersFile };
    }
  }

  // Worker path: check cached scan of recent swarm directories
  const now = Date.now();
  if (now - swarmScanCache.scannedAt > SWARM_SCAN_TTL_MS) {
    swarmScanCache.byConv.clear();
    swarmScanCache.scannedAt = now;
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
        const disc: DiscoveredSwarm = { coordinatorId: id, appData, swarmDir, membersFile };
        swarmScanCache.byConv.set(id, disc);
        for (const m of Object.values(membersFile.members)) {
          if (m?.conversation_id && ID_RE.test(m.conversation_id)) {
            swarmScanCache.byConv.set(m.conversation_id, disc);
          }
        }
      }
    }
  }

  return swarmScanCache.byConv.get(convId) || null;
}

function locateAppData(appDataDirs: readonly string[], convId: string): string | null {
  for (const d of appDataDirs) {
    if (resolveTranscriptPath(d, convId)) return d;
  }
  return null;
}

function deriveStatus(runState: string | undefined, hasError: boolean, killed: boolean, lastType: string): FleetAgentStatus {
  if (killed) return 'killed';
  if (runState === 'RUN_STATE_RUNNING') return 'running';
  if (hasError) return 'failed';
  if (lastType === 'PLANNER_RESPONSE') return 'done';
  return 'idle';
}

export async function buildFleetSnapshot(
  appDataDirs: readonly string[],
  convId: string,
): Promise<FleetSnapshot> {
  if (!convId || !ID_RE.test(convId)) {
    return {
      rootId: '',
      currentId: '',
      source: 'none',
      agents: [],
      events: [],
      tasks: [],
      stats: { agents: 0, running: 0, tasks: 0, messages: 0 },
    };
  }

  const allMeta = getAllCachedConvMeta();
  const selfMeta = getCachedConvMeta(convId);
  const swarm = findSwarmForConversation(appDataDirs, convId);

  const rootId = swarm?.coordinatorId || selfMeta?.rootConversationId || selfMeta?.parentConversationId || convId;

  const agentIds = new Set<string>([rootId, convId]);
  const parentMap = new Map<string, string | null>([[rootId, null]]);
  const roleMap = new Map<string, string>();
  const nameMap = new Map<string, string>();
  const killedSet = new Set<string>();

  if (swarm?.membersFile?.members) {
    nameMap.set(swarm.coordinatorId, 'coordinator');
    roleMap.set(swarm.coordinatorId, 'Coordinator');
    for (const [rosterName, info] of Object.entries(swarm.membersFile.members)) {
      const mid = info?.conversation_id;
      if (!mid || !ID_RE.test(mid)) continue;
      agentIds.add(mid);
      if (mid !== rootId) parentMap.set(mid, rootId);
      nameMap.set(mid, rosterName);
      roleMap.set(mid, info.role || 'worker');
      if (info.killed) killedSet.add(mid);
    }
  }

  // Pull ConversationService children of rootId (and convId if different)
  const [rootChildren, convChildren] = await Promise.all([
    listChildConversations(rootId),
    convId !== rootId ? listChildConversations(convId) : Promise.resolve([]),
  ]);
  for (const child of [...rootChildren, ...convChildren]) {
    agentIds.add(child.id);
    if (!parentMap.has(child.id)) {
      parentMap.set(child.id, child.parentConversationId || rootId);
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
  let scanned = 0;
  while (queue.length > 0 && scanned < 32) {
    const id = queue.shift()!;
    if (visitedSnaps.has(id)) continue;
    scanned++;
    const appData = locateAppData(appDataDirs, id);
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
  const agents: FleetAgent[] = [];
  const events: FleetEvent[] = [];
  const tasks: FleetTask[] = [];

  orderedIds.forEach((id, idx) => {
    const snap = visitedSnaps.get(id) || null;
    const meta = getCachedConvMeta(id);
    const appData = locateAppData(appDataDirs, id);
    const snippet = appData ? peekConversationPromptSnippet(appData, id) : '';
    const isRoot = id === rootId;
    const isSelf = id === convId;

    const displayName =
      nameMap.get(id) ||
      roleMap.get(id) ||
      meta?.title ||
      (isRoot ? 'Root Agent' : `Subagent ${id.slice(0, 6)}`);

    const lastNode = snap && snap.nodes.length > 0 ? snap.nodes[snap.nodes.length - 1] : null;
    const lastAnswer = snap
      ? [...snap.nodes].reverse().find((n) => n.cat === 'assistant' && n.preview)
      : null;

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
      lastReply: lastAnswer?.preview,
      errorText: lastNode?.hasError ? lastNode.preview : undefined,
      hasTranscript: Boolean(snap),
    });
  });

  const agentById = new Map(agents.map((a) => [a.id, a]));
  const agentByName = new Map(agents.map((a) => [a.name.toLowerCase(), a]));

  // Derive Delegation, Relay & Report events + Subagent Tasks from transcripts
  let evtSeq = 1;
  for (const agent of agents) {
    const snap = visitedSnaps.get(agent.id);
    if (!snap) continue;

    for (const sub of snap.subagents) {
      const target = sub.conversationId ? agentById.get(sub.conversationId) : undefined;
      const toId = target?.id || sub.conversationId || `pending-${sub.stepIndex}`;
      const toName = target?.name || sub.role;
      events.push({
        id: `del-${agent.id}-${sub.stepIndex}`,
        seq: evtSeq++,
        time: sub.time,
        kind: 'delegation',
        fromId: agent.id,
        fromName: agent.name,
        toId,
        toName,
        preview: `Delegated ${sub.role} (${sub.typeName || sub.model})`,
        text: target?.duty || `Invoked ${sub.role} (${sub.typeName || 'subagent'}, model: ${sub.model})`,
        status: target?.status || sub.status,
        convId: agent.id,
        stepIndex: sub.stepIndex,
      });

      const taskStatus: FleetTask['status'] =
        target?.status === 'running'
          ? 'in_progress'
          : target?.status === 'failed' || target?.status === 'killed'
            ? 'failed'
            : target?.hasTranscript
              ? 'done'
              : 'pending';

      tasks.push({
        id: `task-sub-${sub.stepIndex}-${toId.slice(0, 6)}`,
        subject: sub.role,
        ownerId: toId,
        ownerName: toName,
        status: taskStatus,
        kind: 'subagent',
        description: target?.duty,
        reply: target?.lastReply,
        createdAt: sub.time,
      });
    }

    // Track send_message calls and subagent completion SYSTEM_MESSAGE reports
    for (const node of snap.nodes) {
      if (node.tool === 'send_message') {
        events.push({
          id: `msg-${agent.id}-${node.seq}`,
          seq: evtSeq++,
          time: node.time,
          kind: 'message',
          fromId: agent.id,
          fromName: agent.name,
          toId: agent.parentId || rootId,
          toName: agentById.get(agent.parentId || rootId)?.name || 'Peer',
          preview: node.preview || node.label,
          text: node.preview || node.label,
          convId: agent.id,
          stepIndex: node.seq,
        });
      } else if (node.type === 'SYSTEM_MESSAGE' && /sender=([0-9a-f-]{8,})/i.test(node.preview)) {
        const m = /sender=([0-9a-f-]{8,})/i.exec(node.preview);
        const senderId = m?.[1] || '';
        const sender = agentById.get(senderId);
        if (sender) {
          events.push({
            id: `rep-${agent.id}-${node.seq}`,
            seq: evtSeq++,
            time: node.time,
            kind: 'report',
            fromId: sender.id,
            fromName: sender.name,
            toId: agent.id,
            toName: agent.name,
            preview: node.preview,
            text: node.preview,
            convId: agent.id,
            stepIndex: node.seq,
          });
        }
      }
    }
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
            const tMs = row.time ? Date.parse(row.time) : 0;
            events.push({
              id: `board-${row.seq ?? evtSeq}`,
              seq: row.seq ?? evtSeq++,
              time: Number.isFinite(tMs) ? tMs : 0,
              kind: 'board',
              fromId: fromAgent?.id || fromName,
              fromName: fromAgent?.name || fromName,
              toId: firstTarget?.id || rootId,
              toName: firstTarget?.name || (mentionMatches.includes('all') ? '@all' : 'Board'),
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
  const source: FleetSnapshot['source'] =
    swarm && rootChildren.length > 0
      ? 'hybrid'
      : swarm
        ? 'swarm'
        : hasSubagents || agents.length > 1
          ? 'subagents'
          : 'none';

  return {
    rootId,
    currentId: convId,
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
}
