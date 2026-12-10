import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ID_RE, peekCachedConvMeta } from '../conversationService.ts';

export interface SwarmMemberRaw {
  conversation_id?: string;
  model?: string;
  role?: string;
  killed?: boolean;
  wake_mode?: string;
  wait_since?: string;
}

export interface SwarmMembersFile {
  title?: string;
  members?: Record<string, SwarmMemberRaw>;
}

export interface SwarmBoardLine {
  seq?: number;
  agent?: string;
  text?: string;
  time?: string;
}

export interface SwarmViewFile {
  workstreams?: Array<{
    id?: string;
    title?: string;
    owners?: string[];
    state?: string;
    note?: string;
  }>;
}

export interface SwarmDirRef {
  coordinatorId: string;
  appData: string;
  swarmDir: string;
}

export interface DiscoveredSwarm extends SwarmDirRef {
  membersFile: SwarmMembersFile;
}

export interface SwarmScanBucket {
  scannedAt: number;
  brainMtimeSig: string;
  byConv: Map<string, SwarmDirRef>;
}

const swarmScanCache = new Map<string, SwarmScanBucket>();
const swarmScanInFlight = new Map<string, Promise<SwarmScanBucket>>();
const swarmScanGen = new Map<string, number>();
const SWARM_SCAN_TTL_MS = 45_000;
const SWARM_SCAN_CONCURRENCY = 12;

export function isPlainRecord(v: unknown): v is Record<string, unknown> {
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

export function readJsonSafe<T>(path: string): T | null {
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

export function findCoordinatorSwarmSync(appDataDirs: readonly string[], convId: string): DiscoveredSwarm | null {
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

export async function findSwarmForConversationAsync(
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

export function peekSwarmScanBucket(dirKey: string): SwarmScanBucket | undefined {
  return swarmScanCache.get(dirKey);
}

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

export function getSwarmViewCandidatePaths(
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
