import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SubagentUsageItem, SubagentUsageSummary } from '../../shared/types.ts';
import {
  getAllCachedConvMeta,
  ID_RE,
  isKnownTopLevelConversation,
} from '../conversationService.ts';
import { analyzeConversation, resolveTranscriptPath } from '../transcript/index.ts';
import { isUnsafeObjectKey } from '../transcript/index.ts';
import {
  isPlainObj,
  sanitizeParentId,
  type IndexableSessionSnapshot,
  type IndexedSessionSummary,
} from './schema.ts';

export function readSwarmMembers(appData: string, convId: string): Array<{ id: string; label: string }> {
  if (!appData || !convId || !ID_RE.test(convId)) return [];
  const membersPath = join(appData, 'brain', convId, '.system_generated', 'swarm', 'members.json');
  if (!existsSync(membersPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(membersPath, 'utf-8')) as { members?: unknown };
    if (!isPlainObj(parsed) || !isPlainObj(parsed.members)) return [];
    const out: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    for (const [rosterName, m] of Object.entries(parsed.members)) {
      if (!isPlainObj(m)) continue;
      const cid = typeof m.conversation_id === 'string' ? m.conversation_id : '';
      if (!cid || cid === convId || !ID_RE.test(cid) || isUnsafeObjectKey(cid) || seen.has(cid)) continue;
      seen.add(cid);
      const role = typeof m.role === 'string' ? m.role.trim() : '';
      const cleanName = rosterName.trim();
      const label =
        cleanName && role && role.toLowerCase() !== cleanName.toLowerCase()
          ? `${cleanName} · ${role}`
          : cleanName || role || cid.slice(0, 8);
      out.push({ id: cid, label });
    }
    return out;
  } catch {
    return [];
  }
}

export function readSwarmChildIds(appData: string, convId: string): string[] {
  return readSwarmMembers(appData, convId).map((m) => m.id);
}

interface CachedSubagentUsageNode {
  sig: string;
  billed: number;
  input: number;
  cacheRead: number;
  output: number;
  shortModel: string;
  subagents: Array<{ conversationId: string; label?: string }>;
}

const SUBAGENT_USAGE_CACHE_MAX = 1024;
const subagentUsageCache = new Map<string, CachedSubagentUsageNode>();

function setSubagentUsageCache(id: string, entry: CachedSubagentUsageNode): void {
  subagentUsageCache.delete(id);
  subagentUsageCache.set(id, entry);
  if (subagentUsageCache.size > SUBAGENT_USAGE_CACHE_MAX) {
    const oldest = subagentUsageCache.keys().next().value;
    if (oldest !== undefined) subagentUsageCache.delete(oldest);
  }
}

export function clearSubagentUsageCacheForTests(): void {
  subagentUsageCache.clear();
}

/**
 * Summarize billed token usage across all descendant subagent / swarm sessions
 * belonging to a top-level conversation (reuses lightweight stat-keyed usage cache
 * to avoid thrashing transcript parseCache on sessions with 64+ subagents, and falls
 * back to Insights disk ledger for deleted child sessions).
 */
export function summarizeSessionSubagentUsageFromLedger(
  appDataDirs: readonly string[],
  rootId: string,
  rootSnap: IndexableSessionSnapshot,
  indexMap: ReadonlyMap<string, IndexedSessionSummary>,
): SubagentUsageSummary | undefined {
  const convMetaMap = getAllCachedConvMeta();
  const locatedCache = new Map<string, { appData: string; sig: string } | null>();
  const locateTranscript = (id: string): { appData: string; sig: string } | null => {
    if (locatedCache.has(id)) return locatedCache.get(id)!;
    for (const dir of appDataDirs) {
      const resolved = resolveTranscriptPath(dir, id);
      if (resolved) {
        const info = {
          appData: dir,
          sig: `${resolved.path}:${resolved.stat.mtime}:${resolved.stat.size}:${resolved.stat.ino}`,
        };
        locatedCache.set(id, info);
        return info;
      }
    }
    locatedCache.set(id, null);
    return null;
  };

  const labelMap = new Map<string, string>();
  const queued = new Set<string>([rootId]);
  const visited = new Set<string>();
  const queue: Array<{ id: string; snap?: IndexableSessionSnapshot }> = [{ id: rootId, snap: rootSnap }];

  const enqueueChild = (rawCid: string | undefined, label?: string): void => {
    const cid = sanitizeParentId(rawCid, rootId);
    if (!cid || cid === rootId) return;
    if (label && label.trim() && !labelMap.has(cid)) {
      labelMap.set(cid, label.trim());
    }
    if (!queued.has(cid)) {
      queued.add(cid);
      queue.push({ id: cid });
    }
  };

  // Index ConversationService metadata parent -> children for multi-hop traversal
  const metaChildren = new Map<string, Array<{ id: string; title: string }>>();
  for (const m of convMetaMap.values()) {
    if (m.id === rootId) continue;
    const pid = sanitizeParentId(m.parentConversationId, m.id);
    if (pid) {
      const list = metaChildren.get(pid);
      if (list) list.push({ id: m.id, title: m.title });
      else metaChildren.set(pid, [{ id: m.id, title: m.title }]);
    } else if (m.rootConversationId === rootId) {
      enqueueChild(m.id, m.title || undefined);
    }
  }

  // Build parentId -> children index from Insights ledger (captures deleted subagents too)
  const ledgerChildren = new Map<string, string[]>();
  const addLedgerEdge = (pid: string, cid: string): void => {
    const clean = sanitizeParentId(cid, pid);
    if (!clean) return;
    const list = ledgerChildren.get(pid);
    if (list) list.push(clean);
    else ledgerChildren.set(pid, [clean]);
  };
  for (const [id, s] of indexMap.entries()) {
    if (s.parentId) addLedgerEdge(s.parentId, id);
    if (s.childIds) {
      for (const cid of s.childIds) addLedgerEdge(id, cid);
    }
  }

  const items: SubagentUsageItem[] = [];
  let totalBilled = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;

  let scannedChildren = 0;
  const MAX_SCAN = 256;
  let truncated = false;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur.id)) continue;
    if (cur.id !== rootId && scannedChildren >= MAX_SCAN) {
      truncated = true;
      break;
    }
    visited.add(cur.id);
    if (cur.id !== rootId) scannedChildren++;

    const located = locateTranscript(cur.id);
    const curAppData = located?.appData ?? null;
    let curUsage: CachedSubagentUsageNode | null = null;

    if (cur.snap) {
      curUsage = {
        sig: located?.sig || '',
        billed: cur.snap.summary.totalBilledTokens,
        input: cur.snap.summary.sessionInputTokens,
        cacheRead: cur.snap.summary.sessionCacheReadTokens,
        output: cur.snap.summary.totalOutputTokens,
        shortModel: cur.snap.summary.shortModel,
        subagents: cur.snap.subagents.map((sub) => ({
          conversationId: sub.conversationId,
          label: sub.role || sub.typeName || undefined,
        })),
      };
    } else if (located) {
      const cached = subagentUsageCache.get(cur.id);
      if (cached && cached.sig === located.sig) {
        setSubagentUsageCache(cur.id, cached);
        curUsage = cached;
      } else {
        const snap = analyzeConversation(located.appData, cur.id, {
          includeLocalConfig: false,
          cacheOnMiss: false,
          isSubagent: true,
        });
        if (snap) {
          curUsage = {
            sig: located.sig,
            billed: snap.summary.totalBilledTokens,
            input: snap.summary.sessionInputTokens,
            cacheRead: snap.summary.sessionCacheReadTokens,
            output: snap.summary.totalOutputTokens,
            shortModel: snap.summary.shortModel,
            subagents: snap.subagents.map((sub) => ({
              conversationId: sub.conversationId,
              label: sub.role || sub.typeName || undefined,
            })),
          };
          setSubagentUsageCache(cur.id, curUsage);
        }
      }
    } else {
      subagentUsageCache.delete(cur.id);
    }

    if (curUsage) {
      for (const sub of curUsage.subagents) {
        enqueueChild(sub.conversationId, sub.label);
      }
    }

    // Check Swarm members.json for this node (search appDataDirs if transcript missing)
    const swarmDirs = curAppData ? [curAppData] : appDataDirs;
    for (const dir of swarmDirs) {
      const members = readSwarmMembers(dir, cur.id);
      if (members.length > 0) {
        for (const m of members) enqueueChild(m.id, m.label);
        break;
      }
    }

    const metaKids = metaChildren.get(cur.id);
    if (metaKids) {
      for (const mk of metaKids) enqueueChild(mk.id, mk.title || undefined);
    }

    // Follow persisted Insights parent/child edges (respecting known top-level safeguard)
    const cachedKids = ledgerChildren.get(cur.id);
    if (cachedKids) {
      for (const cid of cachedKids) {
        const cm = convMetaMap.get(cid);
        if (!cm?.parentConversationId && isKnownTopLevelConversation(cid)) continue;
        enqueueChild(cid);
      }
    }

    if (cur.id === rootId) continue;

    let billed = 0;
    let input = 0;
    let cacheRead = 0;
    let output = 0;
    let shortModel = '';
    let deleted = false;

    if (curUsage) {
      billed = curUsage.billed;
      input = curUsage.input;
      cacheRead = curUsage.cacheRead;
      output = curUsage.output;
      shortModel = curUsage.shortModel;
    } else {
      const ledger = indexMap.get(cur.id);
      if (ledger) {
        billed = ledger.billedTokens;
        input = ledger.inputTokens;
        cacheRead = ledger.cacheReadTokens;
        output = ledger.outputTokens;
        shortModel = ledger.shortModel;
        deleted = !curAppData || Boolean(ledger.deletedAt);
      }
    }

    if (billed <= 0) continue;

    totalBilled += billed;
    totalInput += input;
    totalCacheRead += cacheRead;
    totalOutput += output;

    const meta = deleted ? undefined : convMetaMap.get(cur.id);
    const label = labelMap.get(cur.id) || meta?.title || cur.id.slice(0, 8);
    items.push({
      id: cur.id,
      label,
      shortModel,
      billedTokens: billed,
      inputTokens: input,
      cacheReadTokens: cacheRead,
      outputTokens: output,
      ...(deleted ? { deleted: true } : {}),
    });
  }

  if (items.length === 0) return undefined;
  items.sort((a, b) => b.billedTokens - a.billedTokens || a.id.localeCompare(b.id));
  return {
    count: items.length,
    billedTokens: totalBilled,
    inputTokens: totalInput,
    cacheReadTokens: totalCacheRead,
    outputTokens: totalOutput,
    items,
    ...(truncated ? { truncated: true } : {}),
  };
}
