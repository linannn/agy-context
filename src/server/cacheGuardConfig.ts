import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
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
let loadedStatKey: string | null = null;
let writeSeq = 0;
let writeChain: Promise<void> = Promise.resolve();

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

function statSignature(p: string): string {
  try {
    const st = statSync(p, { bigint: true });
    return `${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function loadSettings(): CacheGuardSettings {
  const p = cacheGuardConfigPath();
  const sig = statSignature(p);
  if (cachedSettings && loadedFromPath === p && loadedStatKey === sig) {
    return cachedSettings;
  }
  loadedFromPath = p;
  loadedStatKey = sig;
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

export function getCacheGuardSettings(): CacheGuardSettings {
  return { ...loadSettings() };
}

export function updateCacheGuardSettings(patch: Record<string, unknown>): Promise<CacheGuardSettings> {
  const run = writeChain.then(async () => {
    const cur = loadSettings();
    const next = sanitizeCacheGuardSettings(patch, cur);
    const p = cacheGuardConfigPath();
    await writeConfigAtomically(p, { version: 1, ...next });
    cachedSettings = next;
    loadedFromPath = p;
    loadedStatKey = statSignature(p);
    return { ...next };
  });
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function flushCacheGuardSettingsForTests(): Promise<void> {
  await writeChain;
}

export function resetCacheGuardSettingsForTests(): void {
  cachedSettings = null;
  loadedFromPath = null;
  loadedStatKey = null;
  writeChain = Promise.resolve();
}
