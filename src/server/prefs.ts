import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { UiPrefs } from '../shared/types.ts';

interface DiskUiPrefs {
  version: 1;
  selectedQuotaBucketIds: string[];
}

const MAX_QUOTA_IDS = 64;
const MAX_QUOTA_ID_LEN = 200;

let cachedPrefs: UiPrefs | null = null;
let loadedDisk = false;
let diskWriteSeq = 0;
let diskWriteInFlight = false;
let diskWritePending: { path: string; payload: DiskUiPrefs } | null = null;
let diskWritePromise: Promise<void> | null = null;

function prefsFilePath(): string {
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(homedir(), '.cache', 'agy-context');
  return join(dir, 'ui-prefs.v1.json');
}

export function sanitizeQuotaBucketIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_QUOTA_ID_LEN || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_QUOTA_IDS) break;
  }
  return out;
}

function loadPrefsOnce(): UiPrefs {
  if (loadedDisk && cachedPrefs) return cachedPrefs;
  loadedDisk = true;
  const p = prefsFilePath();
  if (existsSync(p)) {
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf-8')) as Partial<DiskUiPrefs> | null;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.selectedQuotaBucketIds)) {
        cachedPrefs = {
          selectedQuotaBucketIds: sanitizeQuotaBucketIds(parsed.selectedQuotaBucketIds),
          persisted: true,
        };
        return cachedPrefs;
      }
    } catch {
      // ignore corrupted prefs file and fall back cleanly
    }
  }
  cachedPrefs = {
    selectedQuotaBucketIds: [],
    persisted: false,
  };
  return cachedPrefs;
}

async function writeDiskPrefsAtomically(path: string, payload: DiskUiPrefs): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${++diskWriteSeq}`;
  try {
    await writeFile(tmp, JSON.stringify(payload), 'utf-8');
    await rename(tmp, path);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
      // ignore tmp cleanup failure
    }
    throw err;
  }
}

function scheduleDiskWrite(payload: DiskUiPrefs): Promise<void> {
  diskWritePending = { path: prefsFilePath(), payload };
  if (diskWriteInFlight && diskWritePromise) return diskWritePromise;
  diskWriteInFlight = true;
  let run!: Promise<void>;
  run = (async () => {
    try {
      while (diskWritePending) {
        const next = diskWritePending;
        diskWritePending = null;
        try {
          await writeDiskPrefsAtomically(next.path, next.payload);
        } catch {
          // best-effort persistence; never crash sidecar
        }
      }
    } finally {
      diskWriteInFlight = false;
      if (diskWritePromise === run) diskWritePromise = null;
    }
  })();
  diskWritePromise = run;
  return run;
}

export function getUiPrefs(): UiPrefs {
  const cur = loadPrefsOnce();
  return {
    selectedQuotaBucketIds: [...cur.selectedQuotaBucketIds],
    persisted: cur.persisted,
  };
}

export async function updateUiPrefs(patch: { selectedQuotaBucketIds?: unknown }): Promise<UiPrefs> {
  const cur = loadPrefsOnce();
  const nextIds =
    patch.selectedQuotaBucketIds !== undefined
      ? sanitizeQuotaBucketIds(patch.selectedQuotaBucketIds)
      : cur.selectedQuotaBucketIds;
  cachedPrefs = {
    selectedQuotaBucketIds: nextIds,
    persisted: true,
  };
  await scheduleDiskWrite({
    version: 1,
    selectedQuotaBucketIds: nextIds,
  });
  return {
    selectedQuotaBucketIds: [...nextIds],
    persisted: true,
  };
}

export async function flushUiPrefsForTests(): Promise<void> {
  while (diskWritePromise) {
    await diskWritePromise;
  }
}

export function resetUiPrefsForTests(): void {
  cachedPrefs = null;
  loadedDisk = false;
  diskWritePending = null;
}
