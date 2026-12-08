import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { CacheGuardSettings } from '../shared/types.ts';
import { DEFAULT_CACHE_GUARD_SETTINGS, sanitizeCacheGuardSettings } from '../shared/cacheSurvival.ts';

interface DiskCacheGuardConfig extends CacheGuardSettings {
  version: 1;
}

const CONFIG_FILENAME = 'cache-guard.json';

let cachedSettings: CacheGuardSettings | null = null;
let loadedFromPath: string | null = null;
let writeSeq = 0;
let writeInFlight = false;
let writePending: { path: string; payload: DiskCacheGuardConfig } | null = null;
let writePromise: Promise<void> | null = null;

/**
 * Resolve the shared plugin data directory visible to both the PreInvocation hook (`PLUGIN_DATA`)
 * and the Sidecar server (`ANTIGRAVITY_EXECUTABLE_DATA_DIR`, mapped from sibling `sidecar_data/<plugin>`
 * to `plugin_data/<plugin>`).
 */
export function resolveSharedPluginDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PLUGIN_DATA) return env.PLUGIN_DATA;
  const execDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDir) {
    let cur = execDir;
    const tail: string[] = [];
    while (cur !== dirname(cur)) {
      const base = basename(cur);
      if (base === 'sidecar_data') {
        const appData = dirname(cur);
        const pluginName = tail[tail.length - 1] || 'agy-context';
        return join(appData, 'plugin_data', pluginName);
      }
      tail.push(base);
      cur = dirname(cur);
    }
    return execDir;
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-context');
}

export function cacheGuardConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveSharedPluginDataDir(env), CONFIG_FILENAME);
}

export function readCacheGuardSettingsSync(configFilePath?: string): CacheGuardSettings {
  const p = configFilePath || cacheGuardConfigPath();
  if (!existsSync(p)) return { ...DEFAULT_CACHE_GUARD_SETTINGS };
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf-8')) as Partial<DiskCacheGuardConfig> | null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return sanitizeCacheGuardSettings(parsed, DEFAULT_CACHE_GUARD_SETTINGS);
    }
  } catch {
    // ignore corrupted config and fall back to defaults
  }
  return { ...DEFAULT_CACHE_GUARD_SETTINGS };
}

function loadSettingsOnce(): CacheGuardSettings {
  const p = cacheGuardConfigPath();
  if (cachedSettings && loadedFromPath === p) return cachedSettings;
  loadedFromPath = p;
  cachedSettings = readCacheGuardSettingsSync(p);
  return cachedSettings;
}

async function writeConfigAtomically(path: string, payload: DiskCacheGuardConfig): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${++writeSeq}`;
  try {
    await writeFile(tmp, JSON.stringify(payload, null, 2), 'utf-8');
    await rename(tmp, path);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function scheduleWrite(path: string, payload: DiskCacheGuardConfig): Promise<void> {
  writePending = { path, payload };
  if (writeInFlight && writePromise) return writePromise;
  writeInFlight = true;
  let run!: Promise<void>;
  run = (async () => {
    try {
      while (writePending) {
        const next = writePending;
        writePending = null;
        try {
          await writeConfigAtomically(next.path, next.payload);
        } catch {
          // best-effort persistence; never crash sidecar
        }
      }
    } finally {
      writeInFlight = false;
      if (writePromise === run) writePromise = null;
    }
  })();
  writePromise = run;
  return run;
}

export function getCacheGuardSettings(): CacheGuardSettings {
  return { ...loadSettingsOnce() };
}

export async function updateCacheGuardSettings(patch: Record<string, unknown>): Promise<CacheGuardSettings> {
  const cur = loadSettingsOnce();
  const next = sanitizeCacheGuardSettings(patch, cur);
  const p = cacheGuardConfigPath();
  cachedSettings = next;
  loadedFromPath = p;
  await scheduleWrite(p, { version: 1, ...next });
  return { ...next };
}

export async function flushCacheGuardSettingsForTests(): Promise<void> {
  while (writePromise) {
    await writePromise;
  }
}

export function resetCacheGuardSettingsForTests(): void {
  cachedSettings = null;
  loadedFromPath = null;
  writePending = null;
}
