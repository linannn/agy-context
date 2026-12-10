import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  FleetAgent,
  FleetEvent,
  FleetTask,
} from '../../shared/types.ts';
import { ID_RE, peekCachedConvMeta } from '../conversationService.ts';
import {
  type analyzeConversation,
  loadStepDetail,
  oneLine,
} from '../transcript/index.ts';
import {
  isPlainRecord,
  readJsonSafe,
  type DiscoveredSwarm,
  type SwarmBoardLine,
  type SwarmViewFile,
} from './swarmIndex.ts';

export const TERMINAL_STEP_STATUSES = new Set(['CANCELLED', 'CANCELED', 'ABORTED', 'ERROR', 'FAILED']);

const MESSAGE_HEADER_RE = /(?:^\s*|<SYSTEM_MESSAGE>\s*)\[Message\]([^\r\n]*)/i;

function extractMessageSenderId(raw: string): string {
  const text = raw || '';
  const headerMatch = MESSAGE_HEADER_RE.exec(text);
  if (headerMatch) {
    const headerPart = headerMatch[1].split(/\bcontent=/i, 1)[0];
    const m = /\bsender=([^\s\]"'\\]+)/i.exec(headerPart);
    const s = m?.[1] || '';
    return s && ID_RE.test(s) ? s : '';
  }
  if (/<SYSTEM_MESSAGE>/i.test(text)) return '';
  const plain = /\bsender=([0-9a-f-]{8,})(?=[\s\]"'\\]|$)/i.exec(text);
  return plain?.[1] || '';
}

function extractMessageTimestamp(raw: string): number {
  const headerMatch = MESSAGE_HEADER_RE.exec(raw || '');
  if (!headerMatch) return 0;
  const headerPart = headerMatch[1].split(/\bcontent=/i, 1)[0];
  const m = /\btimestamp=([^\s\]"'\\]+)/i.exec(headerPart);
  if (!m?.[1]) return 0;
  const ms = Date.parse(m[1]);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function stripMessageEnvelope(raw: string): string {
  const text = (raw || '').trim();
  if (!text) return '';
  const m = /(?:^|<SYSTEM_MESSAGE>\s*)\[Message\][^\r\n]*?\bcontent=([\s\S]*)$/i.exec(text);
  if (m && m[1]) {
    return m[1].replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, '').trim();
  }
  return text;
}

export function clipText(raw: string, maxLen = 4000): string {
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

export function collectFleetEventsAndTasks(params: {
  agents: readonly FleetAgent[];
  agentById: ReadonlyMap<string, FleetAgent>;
  agentByName: ReadonlyMap<string, FleetAgent>;
  visitedSnaps: ReadonlyMap<string, ReturnType<typeof analyzeConversation>>;
  getAppData: (id: string) => string | null;
  rootId: string;
  swarm: DiscoveredSwarm | null;
  swarmViewPaths?: readonly string[];
}): { events: FleetEvent[]; tasks: FleetTask[] } {
  const { agents, agentById, agentByName, visitedSnaps, getAppData, rootId, swarm, swarmViewPaths } = params;
  const events: FleetEvent[] = [];
  const tasks: FleetTask[] = [];

  // Derive Delegation, Relay & Report events + Subagent Tasks with real Prompt / Message / Reply content
  let evtSeq = 1;
  const seenMessages: Array<{ fp: string; time: number }> = [];
  const seenDelegations = new Map<string, number>();
  const pendingReports: Array<{ event: FleetEvent; matchTime: number }> = [];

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

      const targetMeta = target ? peekCachedConvMeta(target.id) : null;
      const explicitlyIdle =
        Boolean(targetMeta?.runState) &&
        targetMeta!.runState !== 'RUN_STATE_RUNNING' &&
        targetMeta!.runState !== 'RUN_STATE_UNSPECIFIED';
      const taskStatus: FleetTask['status'] =
        target?.status === 'running'
          ? 'in_progress'
          : target?.status === 'failed' ||
              target?.status === 'killed' ||
              TERMINAL_STEP_STATUSES.has((sub.status || '').toUpperCase())
            ? 'failed'
            : target?.status === 'done'
              ? 'done'
              : !explicitlyIdle && target?.hasTranscript && target.steps > 0
                ? 'in_progress'
                : 'pending';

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
        status: taskStatus,
        convId: agent.id,
        stepIndex: sub.stepIndex,
      });
      if (descText) {
        const delFp = messageFingerprint(agent.id, toId, descText);
        seenDelegations.set(delFp, (seenDelegations.get(delFp) || 0) + 1);
      }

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
      } else if (
        node.type === 'SYSTEM_MESSAGE' &&
        agentById.size > 1 &&
        /(?:<SYSTEM_MESSAGE>|\[Message\]|\bsender=)/i.test(node.preview)
      ) {
        const detail = agentAppData ? loadStepDetail(agentAppData, agent.id, node.seq) : null;
        const rawContent =
          typeof detail?.step?.content === 'string' && detail.step.content.trim()
            ? detail.step.content
            : node.preview;
        const senderId = extractMessageSenderId(rawContent);
        const sender = senderId && senderId !== agent.id ? agentById.get(senderId) : undefined;
        if (sender) {
          const cleanBody = clipText(stripMessageEnvelope(rawContent), 4000);
          const envelopeTime = extractMessageTimestamp(rawContent);
          // Direction semantics: child -> parent is report, parent -> child is message
          const kind: FleetEvent['kind'] = sender.parentId && sender.parentId === agent.id ? 'report' : 'message';
          pendingReports.push({
            matchTime: envelopeTime || node.time,
            event: {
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
            },
          });
        }
      }
    }
  }

  // Only keep receiver-side SYSTEM_MESSAGE events that were not already captured via
  // sender's send_message or initial invoke_subagent delegation
  for (const { event: rep, matchTime } of pendingReports) {
    const fp = messageFingerprint(rep.fromId, rep.toId, rep.text);
    const dup = seenMessages.some(
      (sm) => sm.fp === fp && (sm.time === 0 || matchTime === 0 || Math.abs(sm.time - matchTime) <= 15_000),
    );
    if (dup) continue;
    if (rep.kind === 'message') {
      const remaining = seenDelegations.get(fp) || 0;
      if (remaining > 0) {
        seenDelegations.set(fp, remaining - 1);
        continue;
      }
    }
    events.push(rep);
  }

  // Merge Native Swarm board.jsonl & view.json workstreams if present
  if (swarm) {
    const boardPath = join(swarm.swarmDir, 'board.jsonl');
    if (existsSync(boardPath)) {
      try {
        const lines = readFileSync(boardPath, 'utf-8').split('\n').filter((l) => l.trim());
        const seenBoardIds = new Set<string>();
        for (const line of lines.slice(-200)) {
          try {
            const rawRow: unknown = JSON.parse(line);
            if (!isPlainRecord(rawRow)) continue;
            const row = rawRow as SwarmBoardLine;
            const fromName = typeof row.agent === 'string' && row.agent.trim() ? row.agent.trim() : 'unknown';
            const fromAgent = agentByName.get(fromName.toLowerCase());
            const text = typeof row.text === 'string' ? row.text : '';
            const mentionMatches = [...text.matchAll(/@([a-z0-9_-]+)/gi)].map((m) => m[1]);
            const firstTarget = mentionMatches
              .map((m) => agentByName.get(m.toLowerCase()))
              .find(Boolean);
            const isAllMention = mentionMatches.some((m) => m.toLowerCase() === 'all');
            const tMs = typeof row.time === 'string' && row.time ? Date.parse(row.time) : 0;
            const seq = typeof row.seq === 'number' && Number.isFinite(row.seq) ? row.seq : evtSeq++;
            let boardId = `board-${seq}`;
            if (seenBoardIds.has(boardId)) {
              let suffix = 2;
              while (seenBoardIds.has(`${boardId}-${suffix}`)) suffix++;
              boardId = `${boardId}-${suffix}`;
            }
            seenBoardIds.add(boardId);
            events.push({
              id: boardId,
              seq,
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

    const viewCandidates = swarmViewPaths && swarmViewPaths.length > 0 ? swarmViewPaths : [join(swarm.swarmDir, 'view.json')];
    const chosenViewPath = viewCandidates.find((p) => existsSync(p)) || viewCandidates[0];
    const viewFile = readJsonSafe<SwarmViewFile>(chosenViewPath);
    if (isPlainRecord(viewFile) && Array.isArray(viewFile.workstreams)) {
      const seenWsIds = new Set<string>();
      for (const rawWs of viewFile.workstreams) {
        if (!isPlainRecord(rawWs)) continue;
        const title = typeof rawWs.title === 'string' ? rawWs.title.trim() : '';
        if (!title) continue;
        const owners = Array.isArray(rawWs.owners) ? rawWs.owners : [];
        const firstOwner = owners.find((o): o is string => typeof o === 'string' && o.trim().length > 0)?.trim();
        const ownerName = firstOwner || 'coordinator';
        const owner = agentByName.get(ownerName.toLowerCase());
        const rawState = typeof rawWs.state === 'string' ? rawWs.state : '';
        const st: FleetTask['status'] =
          rawState === 'active' || rawState === 'review'
            ? 'in_progress'
            : rawState === 'done'
              ? 'done'
              : rawState === 'blocked'
                ? 'blocked'
                : rawState === 'failed'
                  ? 'failed'
                  : 'pending';
        const rawId =
          typeof rawWs.id === 'string' && rawWs.id.trim()
            ? rawWs.id.trim()
            : typeof rawWs.id === 'number' && Number.isFinite(rawWs.id)
              ? String(rawWs.id)
              : title;
        let wsId = `ws-${rawId}`;
        if (seenWsIds.has(wsId)) {
          let suffix = 2;
          while (seenWsIds.has(`${wsId}-${suffix}`)) suffix++;
          wsId = `${wsId}-${suffix}`;
        }
        seenWsIds.add(wsId);
        tasks.push({
          id: wsId,
          subject: title,
          ownerId: owner?.id || ownerName,
          ownerName: owner?.name || ownerName,
          status: st,
          kind: 'workstream',
          description: typeof rawWs.note === 'string' ? rawWs.note : undefined,
        });
      }
    }
  }

  events.sort((a, b) => (b.time - a.time) || (b.seq - a.seq));

  return { events, tasks };
}
