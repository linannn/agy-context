import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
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
  isKnownTopLevelConversation,
  listChildConversationsDetailed,
  peekCachedConvMeta,
} from './conversationService.ts';
import { resolveParentIdFromLedger } from './insights.ts';
import {
  analyzeConversation,
  loadStepDetail,
  oneLine,
  peekConversationPromptSnippet,
  resolveTranscriptPath,
  shortModelName,
} from './transcript.ts';
import { peekConversationSubagentInfo } from './transcriptIO.ts';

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

interface SwarmScanBucket {
  scannedAt: number;
  brainMtimeSig: string;
  byConv: Map<string, SwarmDirRef>;
}

const swarmScanCache = new Map<string, SwarmScanBucket>();
const swarmScanInFlight = new Map<string, Promise<SwarmScanBucket>>();
const swarmScanGen = new Map<string, number>();
const SWARM_SCAN_TTL_MS = 45_000;
const SWARM_SCAN_CONCURRENCY = 12;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isConvInSwarmMembers(
  convId: string,
  coordinatorId: string,
  members: Record<string, unknown>,
): boolean {
  if (convId === coordinatorId) return true;
  for (const m of Object.values(members)) {
    if (!isPlainRecord(m)) continue;
    if (m.conversation_id === convId) return true;
  }
  return false;
}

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

async function brainDirsMtimeSigAsync(appDataDirs: readonly string[]): Promise<string> {
  const parts = await Promise.all(
    appDataDirs.map(async (appData) => {
      try {
        const st = await stat(join(appData, 'brain'));
        return `${appData}:${st.mtimeMs}`;
      } catch {
        return `${appData}:0`;
      }
    }),
  );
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

async function readJsonSafeAsync<T>(path: string): Promise<T | null> {
  try {
    const raw = await readFile(path, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function setSwarmScanBucket(dirKey: string, bucket: SwarmScanBucket): void {
  swarmScanCache.delete(dirKey);
  swarmScanCache.set(dirKey, bucket);
  if (swarmScanCache.size > 16) {
    const oldest = swarmScanCache.keys().next().value;
    if (oldest !== undefined) {
      swarmScanCache.delete(oldest);
      if (!swarmScanInFlight.has(oldest)) swarmScanGen.delete(oldest);
    }
  }
}

function registerSwarmMembers(
  byConv: Map<string, SwarmDirRef>,
  ref: SwarmDirRef,
  members: Record<string, unknown>,
): void {
  byConv.set(ref.coordinatorId, ref);
  for (const m of Object.values(members)) {
    if (!isPlainRecord(m)) continue;
    const cid = typeof m.conversation_id === 'string' ? m.conversation_id : '';
    if (cid && ID_RE.test(cid)) {
      byConv.set(cid, ref);
    }
  }
}

function findCoordinatorSwarmSync(appDataDirs: readonly string[], convId: string): DiscoveredSwarm | null {
  for (const appData of appDataDirs) {
    const swarmDir = join(appData, 'brain', convId, '.system_generated', 'swarm');
    const membersFile = readJsonSafe<SwarmMembersFile>(join(swarmDir, 'members.json'));
    if (membersFile && isPlainRecord(membersFile.members)) {
      return { coordinatorId: convId, appData, swarmDir, membersFile };
    }
  }
  return null;
}

function scanSwarmIndexSync(appDataDirs: readonly string[], dirKey: string): SwarmScanBucket {
  const gen = (swarmScanGen.get(dirKey) || 0) + 1;
  swarmScanGen.set(dirKey, gen);
  const mtimeSig = brainDirsMtimeSig(appDataDirs);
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
      if (!membersFile || !isPlainRecord(membersFile.members)) continue;
      registerSwarmMembers(byConv, { coordinatorId: id, appData, swarmDir }, membersFile.members);
    }
  }
  const bucket: SwarmScanBucket = { scannedAt: Date.now(), brainMtimeSig: mtimeSig, byConv };
  setSwarmScanBucket(dirKey, bucket);
  return bucket;
}

function triggerSwarmScanAsync(appDataDirs: readonly string[], force = false): Promise<SwarmScanBucket> {
  const dirKey = appDataDirs.join('|');
  if (!force) {
    const existing = swarmScanInFlight.get(dirKey);
    if (existing) return existing;
  }
  const gen = (swarmScanGen.get(dirKey) || 0) + 1;
  swarmScanGen.set(dirKey, gen);
  const dirsSnapshot = [...appDataDirs];
  const task = (async (): Promise<SwarmScanBucket> => {
    const mtimeSig = await brainDirsMtimeSigAsync(dirsSnapshot);
    const byConv = new Map<string, SwarmDirRef>();
    for (const appData of dirsSnapshot) {
      const brainDir = join(appData, 'brain');
      let ids: string[] = [];
      try {
        ids = (await readdir(brainDir)).filter((id) => ID_RE.test(id));
      } catch {
        continue;
      }
      let cursor = 0;
      const workerCount = Math.min(SWARM_SCAN_CONCURRENCY, ids.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < ids.length) {
            const id = ids[cursor++];
            const swarmDir = join(appData, 'brain', id, '.system_generated', 'swarm');
            const membersFile = await readJsonSafeAsync<SwarmMembersFile>(join(swarmDir, 'members.json'));
            if (!membersFile || !isPlainRecord(membersFile.members)) continue;
            registerSwarmMembers(byConv, { coordinatorId: id, appData, swarmDir }, membersFile.members);
          }
        }),
      );
    }
    const bucket: SwarmScanBucket = { scannedAt: Date.now(), brainMtimeSig: mtimeSig, byConv };
    if (swarmScanGen.get(dirKey) === gen) {
      setSwarmScanBucket(dirKey, bucket);
    }
    return swarmScanCache.get(dirKey) || bucket;
  })().finally(() => {
    if (swarmScanInFlight.get(dirKey) === task) {
      swarmScanInFlight.delete(dirKey);
    }
  });
  swarmScanInFlight.set(dirKey, task);
  return task;
}

export function warmSwarmIndex(appDataDirs: readonly string[]): void {
  if (appDataDirs.length === 0) return;
  void triggerSwarmScanAsync(appDataDirs, false).catch(() => {});
}

async function findSwarmForConversationAsync(
  appDataDirs: readonly string[],
  convId: string,
  force = false,
  scanTtlMs = SWARM_SCAN_TTL_MS,
): Promise<DiscoveredSwarm | null> {
  if (!convId || !ID_RE.test(convId)) return null;

  // Fast path: current conversation IS the coordinator
  const coord = findCoordinatorSwarmSync(appDataDirs, convId);
  if (coord) return coord;

  // Worker path: use cached index, or refresh asynchronously without blocking the event loop
  const dirKey = appDataDirs.join('|');
  const now = Date.now();
  const mtimeSig = await brainDirsMtimeSigAsync(appDataDirs);
  let bucket = swarmScanCache.get(dirKey);
  const didScan = force || !bucket || bucket.brainMtimeSig !== mtimeSig || now - bucket.scannedAt > scanTtlMs;
  if (didScan) {
    bucket = await triggerSwarmScanAsync(appDataDirs, force);
  }

  const ref = bucket!.byConv.get(convId);
  if (!ref) return null;
  const freshMembers = await readJsonSafeAsync<SwarmMembersFile>(join(ref.swarmDir, 'members.json'));
  if (
    !freshMembers ||
    !isPlainRecord(freshMembers.members) ||
    !isConvInSwarmMembers(convId, ref.coordinatorId, freshMembers.members)
  ) {
    bucket!.byConv.delete(convId);
    if (!didScan) {
      // Worker may have migrated to another Swarm; trigger one fresh scan before concluding null
      const rescanned = await triggerSwarmScanAsync(appDataDirs, true);
      const nextRef = rescanned.byConv.get(convId);
      if (nextRef) {
        const nextMembers = await readJsonSafeAsync<SwarmMembersFile>(join(nextRef.swarmDir, 'members.json'));
        if (
          nextMembers &&
          isPlainRecord(nextMembers.members) &&
          isConvInSwarmMembers(convId, nextRef.coordinatorId, nextMembers.members)
        ) {
          return { ...nextRef, membersFile: nextMembers };
        }
        rescanned.byConv.delete(convId);
      }
    }
    return null;
  }
  return { ...ref, membersFile: freshMembers };
}

export function hasSwarmForConversation(
  appDataDirs: readonly string[],
  convId: string,
  force = false,
): boolean {
  if (!convId || !ID_RE.test(convId)) return false;

  // Fast O(1) coordinator check (self or cached parent/root ancestor)
  if (findCoordinatorSwarmSync(appDataDirs, convId)) return true;
  const selfMeta = peekCachedConvMeta(convId);
  const ancestorId = selfMeta?.rootConversationId || selfMeta?.parentConversationId || '';
  if (ancestorId && ancestorId !== convId && ID_RE.test(ancestorId)) {
    if (findCoordinatorSwarmSync(appDataDirs, ancestorId)) return true;
  }

  const dirKey = appDataDirs.join('|');
  if (force) {
    const bucket = scanSwarmIndexSync(appDataDirs, dirKey);
    const ref = bucket.byConv.get(convId);
    if (!ref) return false;
    const fresh = readJsonSafe<SwarmMembersFile>(join(ref.swarmDir, 'members.json'));
    const valid = Boolean(
      fresh &&
        isPlainRecord(fresh.members) &&
        isConvInSwarmMembers(convId, ref.coordinatorId, fresh.members),
    );
    if (!valid) bucket.byConv.delete(convId);
    return valid;
  }

  // Hot path (/api/session): strictly O(1) memory lookup + async SWR background refresh
  const bucket = swarmScanCache.get(dirKey);
  const mtimeSig = brainDirsMtimeSig(appDataDirs);
  if (
    !bucket ||
    bucket.brainMtimeSig !== mtimeSig ||
    Date.now() - bucket.scannedAt > SWARM_SCAN_TTL_MS
  ) {
    void triggerSwarmScanAsync(appDataDirs, false).catch(() => {});
  }
  const ref = bucket?.byConv.get(convId);
  if (!ref) return false;
  const fresh = readJsonSafe<SwarmMembersFile>(join(ref.swarmDir, 'members.json'));
  const valid = Boolean(
    fresh &&
      isPlainRecord(fresh.members) &&
      isConvInSwarmMembers(convId, ref.coordinatorId, fresh.members),
  );
  if (!valid) {
    bucket?.byConv.delete(convId);
    if (!swarmScanInFlight.has(dirKey)) {
      void triggerSwarmScanAsync(appDataDirs, true).catch(() => {});
    }
  }
  return valid;
}

function locateAppData(appDataDirs: readonly string[], convId: string): string | null {
  for (const d of appDataDirs) {
    if (resolveTranscriptPath(d, convId)) return d;
  }
  return null;
}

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

const IN_FLIGHT_TAIL_MAX_AGE_MS = 30 * 60_000;
const TERMINAL_STEP_STATUSES = new Set(['CANCELLED', 'CANCELED', 'ABORTED', 'ERROR', 'FAILED']);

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
const NARRATOR_NAME_RE = /^narrator(?:-(\d+))?$/i;

function pickNarratorConvIds(members: Record<string, SwarmMemberRaw> | undefined): string[] {
  if (!isPlainRecord(members)) return [];
  const found: Array<{ id: string; killed: number; rank: number }> = [];
  for (const [name, m] of Object.entries(members)) {
    if (!isPlainRecord(m)) continue;
    const cid = typeof m.conversation_id === 'string' ? m.conversation_id : '';
    if (!cid || !ID_RE.test(cid)) continue;
    const role = typeof m.role === 'string' ? m.role.trim().toLowerCase() : '';
    const nameMatch = NARRATOR_NAME_RE.exec(name);
    if (role !== 'narrator' && !nameMatch) continue;
    const rankMatch = nameMatch || /-(\d+)$/.exec(name);
    const rank = rankMatch?.[1] ? Number(rankMatch[1]) : 1;
    found.push({ id: cid, killed: m.killed === true ? 1 : 0, rank });
  }
  found.sort((a, b) => a.killed - b.killed || b.rank - a.rank);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of found) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item.id);
  }
  return out;
}

function getSwarmViewCandidatePaths(
  swarm: Pick<DiscoveredSwarm, 'appData' | 'swarmDir' | 'membersFile'>,
): string[] {
  const primary = join(swarm.swarmDir, 'view.json');
  const paths = [primary];
  for (const narratorConvId of pickNarratorConvIds(swarm.membersFile.members)) {
    const narratorView = join(swarm.appData, 'brain', narratorConvId, 'swarm_view', 'view.json');
    if (narratorView !== primary) paths.push(narratorView);
  }
  return paths;
}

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
      const memBucket = swarmScanCache.get(dirKey);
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
  const events: FleetEvent[] = [];
  const tasks: FleetTask[] = [];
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
  const swarmViewPaths = swarm ? getSwarmViewCandidatePaths(swarm) : undefined;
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

    const viewCandidates = swarmViewPaths!;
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
