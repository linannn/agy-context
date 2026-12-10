import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { resolveSharedPluginDataDir } from './config.ts';

export const SAFE_CONV_ID_RE = /^[0-9a-zA-Z_-]{6,128}$/;
export const DEFAULT_HANDOFFS_DIR = '/tmp/agy-handoffs';

export interface PendingPassTicket {
  lastPlannerStep: number;
  blockedAt: number;
}

export interface CachedCheckpointAnchor {
  stepIndex: number;
  createdAtMs: number;
  summaryTokens: number;
  byteOffset: number;
}

export interface CheckpointScanCache {
  sourcePath: string;
  ino: number;
  headSig: string;
  tailSig: string;
  scannedUpTo: number;
  checkpoint: CachedCheckpointAnchor | null;
}

export interface SessionGuardState {
  version: 1;
  updatedAt: number;
  pendingPass?: PendingPassTicket;
  hotNotifiedEpoch?: number;
  hotNotifiedThresholds?: number[];
  hotLastSeenPlannerStep?: number;
  hotLastSeenUserStep?: number;
  hotTurnsSinceNotify?: number;
  mediaEpoch?: number;
  mediaCtxNotifiedEpoch?: number;
  imageNotifiedUserStep?: number;
  checkpointScan?: CheckpointScanCache;
}

export function resolveGuardRootDir(env: NodeJS.ProcessEnv = process.env, explicitDir?: string): string {
  if (explicitDir) return join(explicitDir, 'cache-guard');
  return join(resolveSharedPluginDataDir(env), 'cache-guard');
}

export function sessionStatePath(guardRootDir: string, convId: string): string {
  return join(guardRootDir, 'sessions', `${convId}.json`);
}

export function shortConversationId(convId: string): string {
  return convId.slice(0, 8);
}

export function isOwnedPrivateDir(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

export function ensureSecureHandoffsDir(handoffsDir = DEFAULT_HANDOFFS_DIR): string | null {
  try {
    if (!existsSync(handoffsDir)) {
      mkdirSync(handoffsDir, { recursive: true, mode: 0o700 });
    }
    if (!isOwnedPrivateDir(handoffsDir)) return null;
    chmodSync(handoffsDir, 0o700);
    return handoffsDir;
  } catch {
    return null;
  }
}

export function handoffFilePath(handoffsDir: string, convId: string): string {
  return join(handoffsDir, `${shortConversationId(convId)}.md`);
}

function emptyState(now: number): SessionGuardState {
  return { version: 1, updatedAt: now };
}

export function loadSessionState(guardRootDir: string, convId: string, now = Date.now()): SessionGuardState {
  if (!SAFE_CONV_ID_RE.test(convId)) return emptyState(now);
  const p = sessionStatePath(guardRootDir, convId);
  if (!existsSync(p)) return emptyState(now);
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) {
      return emptyState(now);
    }
    const state: SessionGuardState = {
      version: 1,
      updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now,
    };
    if (raw.pendingPass && typeof raw.pendingPass === 'object' && !Array.isArray(raw.pendingPass)) {
      const pp = raw.pendingPass as Record<string, unknown>;
      if (
        typeof pp.lastPlannerStep === 'number' &&
        Number.isFinite(pp.lastPlannerStep) &&
        pp.lastPlannerStep >= 0 &&
        typeof pp.blockedAt === 'number' &&
        Number.isFinite(pp.blockedAt) &&
        pp.blockedAt > 0
      ) {
        state.pendingPass = {
          lastPlannerStep: Math.floor(pp.lastPlannerStep),
          blockedAt: pp.blockedAt,
        };
      }
    }
    if (typeof raw.hotNotifiedEpoch === 'number' && Number.isFinite(raw.hotNotifiedEpoch) && raw.hotNotifiedEpoch >= 0) {
      state.hotNotifiedEpoch = Math.floor(raw.hotNotifiedEpoch);
    }
    if (Array.isArray(raw.hotNotifiedThresholds)) {
      const vals: number[] = [];
      for (const item of raw.hotNotifiedThresholds) {
        if (typeof item === 'number' && Number.isFinite(item) && item > 0) {
          vals.push(Math.floor(item));
        }
      }
      if (vals.length > 0) state.hotNotifiedThresholds = vals;
    }
    if (
      typeof raw.hotLastSeenPlannerStep === 'number' &&
      Number.isFinite(raw.hotLastSeenPlannerStep) &&
      raw.hotLastSeenPlannerStep >= 0
    ) {
      state.hotLastSeenPlannerStep = Math.floor(raw.hotLastSeenPlannerStep);
    }
    if (
      typeof raw.hotLastSeenUserStep === 'number' &&
      Number.isFinite(raw.hotLastSeenUserStep) &&
      raw.hotLastSeenUserStep >= 0
    ) {
      state.hotLastSeenUserStep = Math.floor(raw.hotLastSeenUserStep);
    }
    if (
      typeof raw.hotTurnsSinceNotify === 'number' &&
      Number.isFinite(raw.hotTurnsSinceNotify) &&
      raw.hotTurnsSinceNotify >= 0
    ) {
      state.hotTurnsSinceNotify = Math.floor(raw.hotTurnsSinceNotify);
    }
    if (typeof raw.mediaEpoch === 'number' && Number.isFinite(raw.mediaEpoch) && raw.mediaEpoch >= 0) {
      state.mediaEpoch = Math.floor(raw.mediaEpoch);
    }
    if (
      typeof raw.mediaCtxNotifiedEpoch === 'number' &&
      Number.isFinite(raw.mediaCtxNotifiedEpoch) &&
      raw.mediaCtxNotifiedEpoch >= 0
    ) {
      state.mediaCtxNotifiedEpoch = Math.floor(raw.mediaCtxNotifiedEpoch);
    }
    if (
      typeof raw.imageNotifiedUserStep === 'number' &&
      Number.isFinite(raw.imageNotifiedUserStep) &&
      raw.imageNotifiedUserStep >= 0
    ) {
      state.imageNotifiedUserStep = Math.floor(raw.imageNotifiedUserStep);
    }
    if (raw.checkpointScan && typeof raw.checkpointScan === 'object' && !Array.isArray(raw.checkpointScan)) {
      const cs = raw.checkpointScan as Record<string, unknown>;
      const scannedUpTo =
        typeof cs.scannedUpTo === 'number' && Number.isFinite(cs.scannedUpTo) ? Math.floor(cs.scannedUpTo) : 0;
      const validMeta =
        typeof cs.sourcePath === 'string' &&
        cs.sourcePath.length > 0 &&
        cs.sourcePath.length <= 2048 &&
        typeof cs.ino === 'number' &&
        Number.isFinite(cs.ino) &&
        cs.ino >= 0 &&
        typeof cs.headSig === 'string' &&
        cs.headSig.length > 0 &&
        cs.headSig.length <= 256 &&
        typeof cs.tailSig === 'string' &&
        cs.tailSig.length > 0 &&
        cs.tailSig.length <= 256 &&
        scannedUpTo > 0;
      if (validMeta) {
        if (cs.checkpoint === null) {
          state.checkpointScan = {
            sourcePath: cs.sourcePath as string,
            ino: cs.ino as number,
            headSig: cs.headSig as string,
            tailSig: cs.tailSig as string,
            scannedUpTo,
            checkpoint: null,
          };
        } else if (cs.checkpoint && typeof cs.checkpoint === 'object' && !Array.isArray(cs.checkpoint)) {
          const cp = cs.checkpoint as Record<string, unknown>;
          if (
            typeof cp.stepIndex === 'number' &&
            Number.isFinite(cp.stepIndex) &&
            cp.stepIndex >= 0 &&
            typeof cp.createdAtMs === 'number' &&
            Number.isFinite(cp.createdAtMs) &&
            cp.createdAtMs >= 0 &&
            typeof cp.summaryTokens === 'number' &&
            Number.isFinite(cp.summaryTokens) &&
            cp.summaryTokens >= 0 &&
            typeof cp.byteOffset === 'number' &&
            Number.isFinite(cp.byteOffset) &&
            cp.byteOffset >= 0 &&
            cp.byteOffset < scannedUpTo
          ) {
            state.checkpointScan = {
              sourcePath: cs.sourcePath as string,
              ino: cs.ino as number,
              headSig: cs.headSig as string,
              tailSig: cs.tailSig as string,
              scannedUpTo,
              checkpoint: {
                stepIndex: Math.floor(cp.stepIndex),
                createdAtMs: cp.createdAtMs,
                summaryTokens: Math.floor(cp.summaryTokens),
                byteOffset: Math.floor(cp.byteOffset),
              },
            };
          }
        }
      }
    }
    return state;
  } catch {
    return emptyState(now);
  }
}

export function writeFileAtomicallySync(filePath: string, content: string, mode?: number): void {
  const dir = join(filePath, '..');
  mkdirSync(dir, { recursive: true, ...(mode !== undefined ? { mode: 0o700 } : {}) });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, content, mode !== undefined ? { encoding: 'utf-8', mode } : 'utf-8');
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function pruneOldFilesInDir(dirPath: string, cutoffMs: number): void {
  if (!existsSync(dirPath)) return;
  let names: string[];
  try {
    names = readdirSync(dirPath);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const full = join(dirPath, name);
    try {
      const st = lstatSync(full);
      if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs < cutoffMs) {
        unlinkSync(full);
      }
    } catch {
      // ignore concurrent unlink or permission error
    }
  }
}

export function maybePruneGuardDir(
  guardRootDir: string,
  now: number,
  stateTtlMs: number,
  gcIntervalMs: number,
  handoffsDir = DEFAULT_HANDOFFS_DIR,
): void {
  const marker = join(guardRootDir, '.last-gc');
  try {
    if (existsSync(marker)) {
      const st = statSync(marker);
      if (now - st.mtimeMs < gcIntervalMs) return;
    }
    mkdirSync(guardRootDir, { recursive: true });
    writeFileSync(marker, String(now), 'utf-8');
    const cutoff = now - stateTtlMs;
    pruneOldFilesInDir(join(guardRootDir, 'sessions'), cutoff);
    pruneOldFilesInDir(join(guardRootDir, 'handoffs'), cutoff);
    if (isOwnedPrivateDir(handoffsDir)) {
      pruneOldFilesInDir(handoffsDir, cutoff);
    }
  } catch {
    // best-effort GC only
  }
}

export function saveSessionState(
  guardRootDir: string,
  convId: string,
  state: SessionGuardState,
  now = Date.now(),
  stateTtlMs = 14 * 24 * 60 * 60_000,
  gcIntervalMs = 24 * 60 * 60_000,
  handoffsDir = DEFAULT_HANDOFFS_DIR,
): boolean {
  if (!SAFE_CONV_ID_RE.test(convId)) return false;
  try {
    const next: SessionGuardState = { ...state, version: 1, updatedAt: now };
    writeFileAtomicallySync(sessionStatePath(guardRootDir, convId), JSON.stringify(next));
    maybePruneGuardDir(guardRootDir, now, stateTtlMs, gcIntervalMs, handoffsDir);
    return true;
  } catch {
    // best-effort state persistence; never break PreInvocation
    return false;
  }
}
