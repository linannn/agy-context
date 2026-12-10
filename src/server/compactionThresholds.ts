import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defaultCompactionThreshold } from '../shared/categories.ts';
import {
  inferContextWindow,
  isUnsafeObjectKey,
  normalizeCompactionModelKey,
} from '../shared/modelUtils.ts';
import { resolveSharedPluginDataDir } from './cacheGuardConfig.ts';

export interface CompactionThresholdResult {
  threshold: number;
  source: 'observed' | 'estimated';
  samples: number;
}

interface DiskCompactionStoreV1 {
  version: 1;
  updatedAt: number;
  historySeeded?: boolean;
  models: Record<string, Record<string, Record<string, number>>>;
}

const STORE_FILENAME = 'compaction-thresholds.v1.json';
const MAX_MODELS = 64;
const MAX_CONVS_PER_MODEL = 40;
const MAX_STEPS_PER_CONV = 20;
const SAVE_DEBOUNCE_MS = 150;
const STEP_KEY_RE = /^\d+$/;
const ANON_CONV_KEY = '__anon__';

/** modelKey -> (conversationId -> (stepIndexKey -> beforeTokens)) */
type ObservationStore = Map<string, Map<string, Map<string, number>>>;

const observedByModel: ObservationStore = new Map();
let loadedPath: string | null = null;
let historySeeded = false;

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSavePath: string | null = null;
let writeInFlight = false;
let writePendingPath: string | null = null;
let writeSeq = 0;
let writePromise: Promise<void> | null = null;

/** Dedicated read-only disk cache for Hook invocations (isolated from in-memory Sidecar map). */
let diskReadCache: { path: string; statKey: string; store: ObservationStore } | null = null;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function medianOf(nums: readonly number[]): number {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function isValidAutoTokens(beforeTokens: number, contextWindow: number): boolean {
  if (!Number.isFinite(beforeTokens) || beforeTokens <= 0) return false;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return false;
  const minAuto = Math.floor(contextWindow * 0.4);
  return beforeTokens >= minAuto && beforeTokens <= contextWindow;
}

function addObservationToStore(
  store: ObservationStore,
  modelKey: string,
  convKey: string,
  stepKey: string,
  beforeTokens: number,
): boolean {
  let convMap = store.get(modelKey);
  let changed = false;
  if (!convMap) {
    convMap = new Map();
    store.set(modelKey, convMap);
    changed = true;
    if (store.size > MAX_MODELS) {
      const oldestModel = store.keys().next().value;
      if (oldestModel !== undefined) store.delete(oldestModel);
    }
  } else {
    store.delete(modelKey);
    store.set(modelKey, convMap);
  }

  let stepMap = convMap.get(convKey);
  if (!stepMap) {
    stepMap = new Map();
    convMap.set(convKey, stepMap);
    changed = true;
    if (convMap.size > MAX_CONVS_PER_MODEL) {
      const oldestConv = convMap.keys().next().value;
      if (oldestConv !== undefined) convMap.delete(oldestConv);
    }
  } else {
    convMap.delete(convKey);
    convMap.set(convKey, stepMap);
  }

  const rounded = Math.round(beforeTokens);
  const prev = stepMap.get(stepKey);
  if (prev !== rounded) {
    stepMap.delete(stepKey);
    stepMap.set(stepKey, rounded);
    changed = true;
    if (stepMap.size > MAX_STEPS_PER_CONV) {
      const oldestStep = stepMap.keys().next().value;
      if (oldestStep !== undefined) stepMap.delete(oldestStep);
    }
  }
  return changed;
}

function resolveFromStore(
  store: ObservationStore,
  model: string,
  contextWindow: number,
  maxOutputTokens: number,
): CompactionThresholdResult {
  const key = normalizeCompactionModelKey(model);
  const convMap = key ? store.get(key) : undefined;
  if (convMap && convMap.size > 0) {
    const convMedians: number[] = [];
    for (const stepMap of convMap.values()) {
      if (stepMap.size === 0) continue;
      const validVals: number[] = [];
      for (const tok of stepMap.values()) {
        if (isValidAutoTokens(tok, contextWindow)) validVals.push(tok);
      }
      if (validVals.length > 0) {
        convMedians.push(medianOf(validVals));
      }
    }
    if (convMedians.length > 0) {
      const globalMedian = medianOf(convMedians);
      return {
        threshold: Math.max(10_000, Math.round(globalMedian / 1000) * 1000),
        source: 'observed',
        samples: convMedians.length,
      };
    }
  }
  return {
    threshold: defaultCompactionThreshold(contextWindow, maxOutputTokens),
    source: 'estimated',
    samples: 0,
  };
}

function parseDiskStoreStrict(rawText: string): { store: ObservationStore; historySeeded: boolean } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.version !== 1) return null;
  if (typeof parsed.updatedAt !== 'number' || !Number.isFinite(parsed.updatedAt) || parsed.updatedAt < 0) {
    return null;
  }
  if (parsed.historySeeded !== undefined && typeof parsed.historySeeded !== 'boolean') {
    return null;
  }
  if (!isPlainObject(parsed.models)) return null;

  const store: ObservationStore = new Map();
  for (const [rawModel, rawConvs] of Object.entries(parsed.models)) {
    if (isUnsafeObjectKey(rawModel)) continue;
    if (!isPlainObject(rawConvs)) return null;
    const modelKey = normalizeCompactionModelKey(rawModel);
    if (!modelKey || isUnsafeObjectKey(modelKey)) continue;
    const { contextWindow } = inferContextWindow(modelKey);

    for (const [convId, rawSteps] of Object.entries(rawConvs)) {
      if (isUnsafeObjectKey(convId)) continue;
      if (!isPlainObject(rawSteps)) return null;
      const trimmedConv = convId.trim();
      if (!trimmedConv || trimmedConv === ANON_CONV_KEY || trimmedConv.length > 128 || isUnsafeObjectKey(trimmedConv)) {
        continue;
      }

      for (const [stepKey, rawTok] of Object.entries(rawSteps)) {
        if (isUnsafeObjectKey(stepKey)) continue;
        if (!STEP_KEY_RE.test(stepKey)) return null;
        if (typeof rawTok !== 'number' || !Number.isFinite(rawTok) || rawTok <= 0) return null;
        if (!isValidAutoTokens(rawTok, contextWindow)) continue;
        addObservationToStore(store, modelKey, trimmedConv, stepKey, rawTok);
      }
    }
  }
  return { store, historySeeded: parsed.historySeeded === true };
}

function serializeStore(store: ObservationStore, seeded: boolean): DiskCompactionStoreV1 {
  const models = Object.create(null) as Record<string, Record<string, Record<string, number>>>;
  for (const [modelKey, convMap] of store.entries()) {
    if (!modelKey || isUnsafeObjectKey(modelKey)) continue;
    const convObj = Object.create(null) as Record<string, Record<string, number>>;
    let convCount = 0;
    for (const [convId, stepMap] of convMap.entries()) {
      if (!convId || convId === ANON_CONV_KEY || isUnsafeObjectKey(convId)) continue;
      const stepObj = Object.create(null) as Record<string, number>;
      let stepCount = 0;
      for (const [stepKey, tok] of stepMap.entries()) {
        if (!STEP_KEY_RE.test(stepKey) || isUnsafeObjectKey(stepKey)) continue;
        stepObj[stepKey] = tok;
        stepCount++;
      }
      if (stepCount > 0) {
        convObj[convId] = stepObj;
        convCount++;
      }
    }
    if (convCount > 0) {
      models[modelKey] = convObj;
    }
  }
  return {
    version: 1,
    updatedAt: Date.now(),
    ...(seeded ? { historySeeded: true } : {}),
    models,
  };
}

function statSignature(p: string): string {
  try {
    const st = statSync(p, { bigint: true });
    return `${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

export function compactionThresholdsPath(
  env: NodeJS.ProcessEnv = process.env,
  explicitPluginDataDir?: string,
): string {
  const baseDir = explicitPluginDataDir || resolveSharedPluginDataDir(env);
  return join(baseDir, STORE_FILENAME);
}

function ensureSidecarStoreLoaded(env: NodeJS.ProcessEnv = process.env): void {
  const p = compactionThresholdsPath(env);
  if (loadedPath === p) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  pendingSavePath = null;
  writePendingPath = null;
  loadedPath = p;
  observedByModel.clear();
  historySeeded = false;
  if (!existsSync(p)) return;
  try {
    const loaded = parseDiskStoreStrict(readFileSync(p, 'utf-8'));
    if (!loaded) return;
    historySeeded = loaded.historySeeded;
    for (const [mk, cm] of loaded.store.entries()) {
      observedByModel.set(mk, cm);
    }
  } catch {
    // Discard unreadable/corrupted cache and fall back to defaults
  }
}

function flushStoreNow(targetPath?: string): void {
  const p = targetPath || compactionThresholdsPath();
  if (loadedPath && p !== loadedPath) return;
  if (writeInFlight) {
    writePendingPath = p;
    return;
  }
  writeInFlight = true;
  writePendingPath = null;
  const tmp = `${p}.${process.pid}.${Date.now()}.${++writeSeq}.tmp`;
  try {
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    const payload = JSON.stringify(serializeStore(observedByModel, historySeeded));
    const run = writeFile(tmp, payload, { encoding: 'utf-8', mode: 0o600 })
      .then(() => rename(tmp, p))
      .catch(() => unlink(tmp).catch(() => {}))
      .finally(() => {
        writeInFlight = false;
        if (writePromise === run) writePromise = null;
        const nextPath = writePendingPath;
        writePendingPath = null;
        if (nextPath && nextPath === loadedPath) flushStoreNow(nextPath);
      });
    writePromise = run;
  } catch {
    writeInFlight = false;
  }
}

function schedulePersistStore(delayMs = SAVE_DEBOUNCE_MS): void {
  pendingSavePath = compactionThresholdsPath();
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    const p = pendingSavePath || compactionThresholdsPath();
    saveTimer = null;
    pendingSavePath = null;
    flushStoreNow(p);
  }, delayMs);
  saveTimer.unref?.();
}

export function recordCompactionObservation(
  model: string,
  conversationId: string,
  stepIndex: number,
  beforeTokens: number,
  contextWindow: number,
  options: { persist?: boolean } = {},
): boolean {
  const modelKey = normalizeCompactionModelKey(model);
  if (!modelKey || isUnsafeObjectKey(modelKey)) return false;
  if (!isValidAutoTokens(beforeTokens, contextWindow)) return false;
  if (!Number.isFinite(stepIndex) || stepIndex < 0) return false;

  ensureSidecarStoreLoaded();
  const trimmedConv = String(conversationId || '').trim();
  const convKey = trimmedConv && !isUnsafeObjectKey(trimmedConv) && trimmedConv.length <= 128
    ? trimmedConv
    : ANON_CONV_KEY;
  const stepKey = String(Math.floor(stepIndex));

  const changed = addObservationToStore(observedByModel, modelKey, convKey, stepKey, beforeTokens);
  if (changed && options.persist && convKey !== ANON_CONV_KEY) {
    schedulePersistStore();
  }
  return changed;
}

export function isCompactionHistorySeeded(): boolean {
  ensureSidecarStoreLoaded();
  return historySeeded;
}

export function markCompactionHistorySeeded(): void {
  ensureSidecarStoreLoaded();
  if (historySeeded) return;
  historySeeded = true;
  schedulePersistStore();
}

export function resolveCompactionThreshold(
  model: string,
  contextWindow: number,
  maxOutputTokens: number,
): CompactionThresholdResult {
  ensureSidecarStoreLoaded();
  return resolveFromStore(observedByModel, model, contextWindow, maxOutputTokens);
}

/**
 * Read-only lookup directly from the persisted compaction-threshold store on disk.
 * Used by the Cache Guard Hook so it shares the Sidecar's calibrated thresholds while
 * remaining strictly isolated from in-memory Sidecar state and falling back cleanly on any error.
 */
export function readCompactionThresholdFromDiskSync(
  model: string,
  contextWindow: number,
  maxOutputTokens: number,
  options: { env?: NodeJS.ProcessEnv; pluginDataDir?: string } = {},
): CompactionThresholdResult {
  const p = compactionThresholdsPath(options.env, options.pluginDataDir);
  const sig = statSignature(p);
  if (!diskReadCache || diskReadCache.path !== p || diskReadCache.statKey !== sig) {
    let store: ObservationStore = new Map();
    if (sig !== 'missing') {
      try {
        const parsed = parseDiskStoreStrict(readFileSync(p, 'utf-8'));
        if (parsed) store = parsed.store;
      } catch {
        // Ignore unreadable/corrupt file and fall back to defaults
      }
    }
    diskReadCache = { path: p, statKey: sig, store };
  }
  return resolveFromStore(diskReadCache.store, model, contextWindow, maxOutputTokens);
}

export async function flushCompactionThresholdsForTests(): Promise<void> {
  if (saveTimer) {
    const p = pendingSavePath || compactionThresholdsPath();
    clearTimeout(saveTimer);
    saveTimer = null;
    pendingSavePath = null;
    flushStoreNow(p);
  }
  while (writePromise) {
    await writePromise;
  }
}

export function resetCompactionThresholdsForTests(): void {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  pendingSavePath = null;
  writePendingPath = null;
  observedByModel.clear();
  loadedPath = null;
  historySeeded = false;
  diskReadCache = null;
}
