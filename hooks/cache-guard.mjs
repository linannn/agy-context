// src/hook/cacheGuard.ts
import { readFileSync as readFileSync5, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// src/shared/cacheSurvival.ts
var CACHE_GUARD_PREFIX = "[Cache Guard]";
var CACHE_GUARD_MIN_IDLE_MINUTES = 5;
var CACHE_GUARD_MAX_IDLE_MINUTES = 60;
var CACHE_GUARD_DEFAULT_IDLE_MINUTES = 30;
var CACHE_GUARD_COLD_MIN_TOKENS = 15e4;
var CACHE_GUARD_COLD_HIGH_TOKENS = 25e4;
var CACHE_GUARD_HOT_RATIOS = [0.5, 0.75];
var CACHE_GUARD_HOT_WARN_REPEAT_TURNS = 4;
var CACHE_GUARD_MEDIA_CTX_THRESHOLD = 12e4;
var DEFAULT_CACHE_GUARD_SETTINGS = {
  enabled: false,
  coldIdleMinutes: CACHE_GUARD_DEFAULT_IDLE_MINUTES,
  softReminders: true
};
function clampColdIdleMinutes(raw, fallback = CACHE_GUARD_DEFAULT_IDLE_MINUTES) {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded < CACHE_GUARD_MIN_IDLE_MINUTES) return CACHE_GUARD_MIN_IDLE_MINUTES;
  if (rounded > CACHE_GUARD_MAX_IDLE_MINUTES) return CACHE_GUARD_MAX_IDLE_MINUTES;
  return rounded;
}
function sanitizeCacheGuardSettings(raw, base = DEFAULT_CACHE_GUARD_SETTINGS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...base };
  }
  const obj = raw;
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : base.enabled,
    coldIdleMinutes: obj.coldIdleMinutes !== void 0 ? clampColdIdleMinutes(obj.coldIdleMinutes, base.coldIdleMinutes) : base.coldIdleMinutes,
    softReminders: typeof obj.softReminders === "boolean" ? obj.softReminders : base.softReminders
  };
}
var CACHE_SURVIVAL_BUCKETS = [
  { key: "0-3m", label: "0\u20133m", minMin: 0, maxMin: 3 },
  { key: "3-10m", label: "3\u201310m", minMin: 3, maxMin: 10 },
  { key: "10-20m", label: "10\u201320m", minMin: 10, maxMin: 20 },
  { key: "20-30m", label: "20\u201330m", minMin: 20, maxMin: 30 },
  { key: "30-45m", label: "30\u201345m", minMin: 30, maxMin: 45 },
  { key: "45-60m", label: "45\u201360m", minMin: 45, maxMin: 60 },
  { key: ">60m", label: ">60m", minMin: 60, maxMin: null }
];
var CACHE_SURVIVAL_BUCKET_KEY_SET = new Set(CACHE_SURVIVAL_BUCKETS.map((b) => b.key));
function inferCacheSurvivalFamily(model) {
  const m = String(model || "").toLowerCase();
  if (m.includes("gemini")) return "gemini";
  if (m.includes("claude")) return "claude";
  if (m.includes("gpt") || /(?:^|[-_/])o[134](?:$|[-_.])/.test(m)) return "gpt";
  return "other";
}

// src/server/cacheGuardConfig.ts
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
var CONFIG_FILENAME = "cache-guard.json";
var writeChain = Promise.resolve();
function resolveSharedPluginDataDir(env = process.env) {
  if (env.PLUGIN_DATA) return env.PLUGIN_DATA;
  const execDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDir) {
    let cur = execDir;
    const tail = [];
    while (cur !== dirname(cur)) {
      const base = basename(cur);
      if (base === "sidecar_data") {
        const appData = dirname(cur);
        const pluginName = tail[tail.length - 1] || "agy-context";
        return join(appData, "plugin_data", pluginName);
      }
      tail.push(base);
      cur = dirname(cur);
    }
    return execDir;
  }
  return join(homedir(), ".gemini", "antigravity", "plugin_data", "agy-context");
}
function cacheGuardConfigPath(env = process.env) {
  return join(resolveSharedPluginDataDir(env), CONFIG_FILENAME);
}
function readCacheGuardSettingsSync(configFilePath) {
  const p = configFilePath || cacheGuardConfigPath();
  if (!existsSync(p)) return { ...DEFAULT_CACHE_GUARD_SETTINGS };
  try {
    const parsed = JSON.parse(readFileSync(p, "utf-8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return sanitizeCacheGuardSettings(parsed, DEFAULT_CACHE_GUARD_SETTINGS);
    }
  } catch {
  }
  return { ...DEFAULT_CACHE_GUARD_SETTINGS };
}

// src/hook/config.ts
function buildCacheGuardConfig(settings = DEFAULT_CACHE_GUARD_SETTINGS, overrides) {
  const clean = sanitizeCacheGuardSettings(settings, DEFAULT_CACHE_GUARD_SETTINGS);
  const base = {
    enabled: clean.enabled,
    coldIdleMinutes: clean.coldIdleMinutes,
    coldIdleMs: clean.coldIdleMinutes * 6e4,
    softReminders: clean.softReminders,
    coldMinTokens: CACHE_GUARD_COLD_MIN_TOKENS,
    coldHighTokens: CACHE_GUARD_COLD_HIGH_TOKENS,
    passWindowMs: 10 * 6e4,
    hotRatios: [...CACHE_GUARD_HOT_RATIOS],
    hotWarnRepeatTurns: CACHE_GUARD_HOT_WARN_REPEAT_TURNS,
    mediaCtxThreshold: CACHE_GUARD_MEDIA_CTX_THRESHOLD,
    claudeMemTimeoutMs: 1e3,
    stateTtlMs: 14 * 24 * 60 * 6e4,
    gcIntervalMs: 24 * 60 * 6e4
  };
  if (!overrides) return base;
  const merged = { ...base, ...overrides };
  if (overrides.coldIdleMinutes !== void 0 && overrides.coldIdleMs === void 0) {
    merged.coldIdleMs = overrides.coldIdleMinutes * 6e4;
  } else if (overrides.coldIdleMs !== void 0 && overrides.coldIdleMinutes === void 0) {
    merged.coldIdleMinutes = Math.max(1, Math.round(overrides.coldIdleMs / 6e4));
  }
  return merged;
}
function loadCacheGuardConfig(env = process.env, configFilePath, overrides) {
  const p = configFilePath || cacheGuardConfigPath(env);
  const settings = readCacheGuardSettingsSync(p);
  return buildCacheGuardConfig(settings, overrides);
}
var SLASH_COMMAND_RE = /^\/([a-zA-Z][\w-]*)(?:\s|$)/;
var TOP_LEVEL_PATH_SEGMENTS = /* @__PURE__ */ new Set([
  "tmp",
  "var",
  "etc",
  "usr",
  "opt",
  "bin",
  "sbin",
  "dev",
  "proc",
  "sys",
  "home",
  "mnt",
  "media",
  "srv",
  "private",
  "users",
  "volumes",
  "library",
  "applications",
  "system"
]);
function isSlashCommand(input) {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return false;
  const match = SLASH_COMMAND_RE.exec(trimmed);
  if (!match) return false;
  return !TOP_LEVEL_PATH_SEGMENTS.has(match[1].toLowerCase());
}
function isCliTranscriptPath(transcriptPath) {
  if (!transcriptPath) return false;
  return /(?:^|[\\/])antigravity-cli(?:[\\/]|$)/.test(transcriptPath);
}
function formatTokensCompact(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1e6) return `${(tokens / 1e6).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (tokens >= 1e3) return `${Math.round(tokens / 1e3)}K`;
  return String(Math.round(tokens));
}
function formatIdleDuration(idleMs) {
  const totalMin = Math.max(0, Math.round(idleMs / 6e4));
  if (totalMin < 60) return `${totalMin} \u5206\u949F`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours} \u5C0F\u65F6 ${mins} \u5206\u949F` : `${hours} \u5C0F\u65F6`;
}

// src/shared/modelUtils.ts
var MAX_DISPLAY_BYTES = 512 * 1024;
function isUnsafeObjectKey(key) {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}
var COMPACTION_WINDOW_SUFFIX_RE = /-(1m|2m|128k|200k|256k|512k)$/;
var COMPACTION_EFFORT_SUFFIX_RE = /-(?:xhigh|high|medium|low|minimal)$/;
function normalizeCompactionModelKey(model) {
  const raw = String(model || "").trim().toLowerCase();
  if (!raw) return "";
  let base = raw;
  let windowSuffix = "";
  if (COMPACTION_EFFORT_SUFFIX_RE.test(base)) {
    const stripped = base.replace(COMPACTION_EFFORT_SUFFIX_RE, "");
    if (stripped) base = stripped;
  }
  const winMatch = COMPACTION_WINDOW_SUFFIX_RE.exec(base);
  if (winMatch && base.length > winMatch[0].length) {
    windowSuffix = winMatch[0];
    base = base.slice(0, -windowSuffix.length);
  }
  if (COMPACTION_EFFORT_SUFFIX_RE.test(base)) {
    const stripped = base.replace(COMPACTION_EFFORT_SUFFIX_RE, "");
    if (stripped) base = stripped;
  }
  return `${base}${windowSuffix}`;
}
function estimateTextTokens(text) {
  if (!text || typeof text !== "string") return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 127) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 4 + nonAscii * 1.1);
}
var EXPLICIT_WINDOW_TOKENS = {
  "1m": 1e6,
  "2m": 2e6,
  "512k": 512e3,
  "256k": 256e3,
  "200k": 2e5,
  "128k": 128e3
};
function inferContextWindow(model) {
  const m = String(model || "").trim().toLowerCase();
  if (!m) return { contextWindow: 1e6, maxOutputTokens: 65536, windowSource: "default" };
  const normalized = normalizeCompactionModelKey(m);
  const explicitWinMatch = COMPACTION_WINDOW_SUFFIX_RE.exec(normalized);
  const explicitWindow = explicitWinMatch ? EXPLICIT_WINDOW_TOKENS[explicitWinMatch[1]] : void 0;
  const maxOutputTokens = m.includes("claude") || m.includes("gpt-4") || m.includes("gpt-5") || /(?:^|[-_/])o[134](?:$|[-_.])/.test(m) ? 32768 : 65536;
  if (explicitWindow !== void 0) {
    return { contextWindow: explicitWindow, maxOutputTokens, windowSource: "mapped" };
  }
  if (m.includes("claude")) return { contextWindow: 2e5, maxOutputTokens: 32768, windowSource: "mapped" };
  if (m.includes("gpt-4.1") || m.includes("gpt-5")) {
    return { contextWindow: 1e6, maxOutputTokens: 32768, windowSource: "mapped" };
  }
  if (m.includes("gemini")) return { contextWindow: 1e6, maxOutputTokens: 65536, windowSource: "mapped" };
  if (m.includes("gpt-4") || /(?:^|[-_/])o[134](?:$|[-_.])/.test(m)) {
    return { contextWindow: 2e5, maxOutputTokens: 32768, windowSource: "mapped" };
  }
  return { contextWindow: 1e6, maxOutputTokens: 65536, windowSource: "default" };
}

// src/server/compactionThresholds.ts
import { existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync2, statSync as statSync2 } from "node:fs";
import { rename as rename2, unlink as unlink2, writeFile as writeFile2 } from "node:fs/promises";
import { dirname as dirname2, join as join2 } from "node:path";

// src/shared/categories.ts
var COMPACT_THRESHOLD_RATIO = 0.8;
var COMPACT_HEADROOM_TOKENS = 65536;
function reserveGeometry(window, maxOutputTokens) {
  if (window === void 0 || !Number.isFinite(window) || window <= 0) return void 0;
  const output = Math.min(
    maxOutputTokens !== void 0 && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? maxOutputTokens : 0,
    window
  );
  const headroom = Math.min(COMPACT_HEADROOM_TOKENS, Math.floor(window * 0.12));
  const pressureBudget = window - output - headroom;
  if (pressureBudget <= 0) return void 0;
  const threshold = Math.min(Math.floor(window * COMPACT_THRESHOLD_RATIO), pressureBudget);
  return { threshold, headroom, output };
}
function defaultCompactionThreshold(window, maxOutputTokens) {
  if (window === void 0 || !Number.isFinite(window) || window <= 0) return 5e5;
  if (window >= 8e5) return 5e5;
  return reserveGeometry(window, maxOutputTokens)?.threshold ?? Math.floor(window * COMPACT_THRESHOLD_RATIO);
}

// src/server/compactionThresholds.ts
var STORE_FILENAME = "compaction-thresholds.v1.json";
var MAX_MODELS = 64;
var MAX_CONVS_PER_MODEL = 40;
var MAX_STEPS_PER_CONV = 20;
var STEP_KEY_RE = /^\d+$/;
var ANON_CONV_KEY = "__anon__";
var diskReadCache = null;
function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}
function medianOf(nums) {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function isValidAutoTokens(beforeTokens, contextWindow) {
  if (!Number.isFinite(beforeTokens) || beforeTokens <= 0) return false;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return false;
  const minAuto = Math.floor(contextWindow * 0.4);
  return beforeTokens >= minAuto && beforeTokens <= contextWindow;
}
function addObservationToStore(store, modelKey, convKey, stepKey, beforeTokens) {
  let convMap = store.get(modelKey);
  let changed = false;
  if (!convMap) {
    convMap = /* @__PURE__ */ new Map();
    store.set(modelKey, convMap);
    changed = true;
    if (store.size > MAX_MODELS) {
      const oldestModel = store.keys().next().value;
      if (oldestModel !== void 0) store.delete(oldestModel);
    }
  } else {
    store.delete(modelKey);
    store.set(modelKey, convMap);
  }
  let stepMap = convMap.get(convKey);
  if (!stepMap) {
    stepMap = /* @__PURE__ */ new Map();
    convMap.set(convKey, stepMap);
    changed = true;
    if (convMap.size > MAX_CONVS_PER_MODEL) {
      const oldestConv = convMap.keys().next().value;
      if (oldestConv !== void 0) convMap.delete(oldestConv);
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
      if (oldestStep !== void 0) stepMap.delete(oldestStep);
    }
  }
  return changed;
}
function resolveFromStore(store, model, contextWindow, maxOutputTokens) {
  const key = normalizeCompactionModelKey(model);
  const convMap = key ? store.get(key) : void 0;
  if (convMap && convMap.size > 0) {
    const convMedians = [];
    for (const stepMap of convMap.values()) {
      if (stepMap.size === 0) continue;
      const validVals = [];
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
        threshold: Math.max(1e4, Math.round(globalMedian / 1e3) * 1e3),
        source: "observed",
        samples: convMedians.length
      };
    }
  }
  return {
    threshold: defaultCompactionThreshold(contextWindow, maxOutputTokens),
    source: "estimated",
    samples: 0
  };
}
function parseDiskStoreStrict(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.version !== 1) return null;
  if (typeof parsed.updatedAt !== "number" || !Number.isFinite(parsed.updatedAt) || parsed.updatedAt < 0) {
    return null;
  }
  if (parsed.historySeeded !== void 0 && typeof parsed.historySeeded !== "boolean") {
    return null;
  }
  if (!isPlainObject(parsed.models)) return null;
  const store = /* @__PURE__ */ new Map();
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
        if (typeof rawTok !== "number" || !Number.isFinite(rawTok) || rawTok <= 0) return null;
        if (!isValidAutoTokens(rawTok, contextWindow)) continue;
        addObservationToStore(store, modelKey, trimmedConv, stepKey, rawTok);
      }
    }
  }
  return { store, historySeeded: parsed.historySeeded === true };
}
function statSignature(p) {
  try {
    const st = statSync2(p, { bigint: true });
    return `${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
  } catch {
    return "missing";
  }
}
function compactionThresholdsPath(env = process.env, explicitPluginDataDir) {
  const baseDir = explicitPluginDataDir || resolveSharedPluginDataDir(env);
  return join2(baseDir, STORE_FILENAME);
}
function readCompactionThresholdFromDiskSync(model, contextWindow, maxOutputTokens, options = {}) {
  const p = compactionThresholdsPath(options.env, options.pluginDataDir);
  const sig = statSignature(p);
  if (!diskReadCache || diskReadCache.path !== p || diskReadCache.statKey !== sig) {
    let store = /* @__PURE__ */ new Map();
    if (sig !== "missing") {
      try {
        const parsed = parseDiskStoreStrict(readFileSync2(p, "utf-8"));
        if (parsed) store = parsed.store;
      } catch {
      }
    }
    diskReadCache = { path: p, statKey: sig, store };
  }
  return resolveFromStore(diskReadCache.store, model, contextWindow, maxOutputTokens);
}

// src/hook/handoff.ts
import { existsSync as existsSync4, readFileSync as readFileSync4 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { basename as basename2, join as join4 } from "node:path";

// src/hook/state.ts
import {
  chmodSync,
  existsSync as existsSync3,
  lstatSync,
  mkdirSync as mkdirSync3,
  readdirSync,
  readFileSync as readFileSync3,
  renameSync,
  statSync as statSync3,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join as join3 } from "node:path";
var SAFE_CONV_ID_RE = /^[0-9a-zA-Z_-]{6,128}$/;
var DEFAULT_HANDOFFS_DIR = "/tmp/agy-handoffs";
function resolveGuardRootDir(env = process.env, explicitDir) {
  if (explicitDir) return join3(explicitDir, "cache-guard");
  return join3(resolveSharedPluginDataDir(env), "cache-guard");
}
function sessionStatePath(guardRootDir, convId) {
  return join3(guardRootDir, "sessions", `${convId}.json`);
}
function shortConversationId(convId) {
  return convId.slice(0, 8);
}
function isOwnedPrivateDir(dirPath) {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}
function ensureSecureHandoffsDir(handoffsDir = DEFAULT_HANDOFFS_DIR) {
  try {
    if (!existsSync3(handoffsDir)) {
      mkdirSync3(handoffsDir, { recursive: true, mode: 448 });
    }
    if (!isOwnedPrivateDir(handoffsDir)) return null;
    chmodSync(handoffsDir, 448);
    return handoffsDir;
  } catch {
    return null;
  }
}
function handoffFilePath(handoffsDir, convId) {
  return join3(handoffsDir, `${shortConversationId(convId)}.md`);
}
function emptyState(now) {
  return { version: 1, updatedAt: now };
}
function loadSessionState(guardRootDir, convId, now = Date.now()) {
  if (!SAFE_CONV_ID_RE.test(convId)) return emptyState(now);
  const p = sessionStatePath(guardRootDir, convId);
  if (!existsSync3(p)) return emptyState(now);
  try {
    const raw = JSON.parse(readFileSync3(p, "utf-8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.version !== 1) {
      return emptyState(now);
    }
    const state = {
      version: 1,
      updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now
    };
    if (raw.pendingPass && typeof raw.pendingPass === "object" && !Array.isArray(raw.pendingPass)) {
      const pp = raw.pendingPass;
      if (typeof pp.lastPlannerStep === "number" && Number.isFinite(pp.lastPlannerStep) && pp.lastPlannerStep >= 0 && typeof pp.blockedAt === "number" && Number.isFinite(pp.blockedAt) && pp.blockedAt > 0) {
        state.pendingPass = {
          lastPlannerStep: Math.floor(pp.lastPlannerStep),
          blockedAt: pp.blockedAt
        };
      }
    }
    if (typeof raw.hotNotifiedEpoch === "number" && Number.isFinite(raw.hotNotifiedEpoch) && raw.hotNotifiedEpoch >= 0) {
      state.hotNotifiedEpoch = Math.floor(raw.hotNotifiedEpoch);
    }
    if (Array.isArray(raw.hotNotifiedThresholds)) {
      const vals = [];
      for (const item of raw.hotNotifiedThresholds) {
        if (typeof item === "number" && Number.isFinite(item) && item > 0) {
          vals.push(Math.floor(item));
        }
      }
      if (vals.length > 0) state.hotNotifiedThresholds = vals;
    }
    if (typeof raw.hotLastSeenPlannerStep === "number" && Number.isFinite(raw.hotLastSeenPlannerStep) && raw.hotLastSeenPlannerStep >= 0) {
      state.hotLastSeenPlannerStep = Math.floor(raw.hotLastSeenPlannerStep);
    }
    if (typeof raw.hotLastSeenUserStep === "number" && Number.isFinite(raw.hotLastSeenUserStep) && raw.hotLastSeenUserStep >= 0) {
      state.hotLastSeenUserStep = Math.floor(raw.hotLastSeenUserStep);
    }
    if (typeof raw.hotTurnsSinceNotify === "number" && Number.isFinite(raw.hotTurnsSinceNotify) && raw.hotTurnsSinceNotify >= 0) {
      state.hotTurnsSinceNotify = Math.floor(raw.hotTurnsSinceNotify);
    }
    if (typeof raw.mediaEpoch === "number" && Number.isFinite(raw.mediaEpoch) && raw.mediaEpoch >= 0) {
      state.mediaEpoch = Math.floor(raw.mediaEpoch);
    }
    if (typeof raw.mediaCtxNotifiedEpoch === "number" && Number.isFinite(raw.mediaCtxNotifiedEpoch) && raw.mediaCtxNotifiedEpoch >= 0) {
      state.mediaCtxNotifiedEpoch = Math.floor(raw.mediaCtxNotifiedEpoch);
    }
    if (typeof raw.imageNotifiedUserStep === "number" && Number.isFinite(raw.imageNotifiedUserStep) && raw.imageNotifiedUserStep >= 0) {
      state.imageNotifiedUserStep = Math.floor(raw.imageNotifiedUserStep);
    }
    if (raw.checkpointScan && typeof raw.checkpointScan === "object" && !Array.isArray(raw.checkpointScan)) {
      const cs = raw.checkpointScan;
      const scannedUpTo = typeof cs.scannedUpTo === "number" && Number.isFinite(cs.scannedUpTo) ? Math.floor(cs.scannedUpTo) : 0;
      const validMeta = typeof cs.sourcePath === "string" && cs.sourcePath.length > 0 && cs.sourcePath.length <= 2048 && typeof cs.ino === "number" && Number.isFinite(cs.ino) && cs.ino >= 0 && typeof cs.headSig === "string" && cs.headSig.length > 0 && cs.headSig.length <= 256 && typeof cs.tailSig === "string" && cs.tailSig.length > 0 && cs.tailSig.length <= 256 && scannedUpTo > 0;
      if (validMeta) {
        if (cs.checkpoint === null) {
          state.checkpointScan = {
            sourcePath: cs.sourcePath,
            ino: cs.ino,
            headSig: cs.headSig,
            tailSig: cs.tailSig,
            scannedUpTo,
            checkpoint: null
          };
        } else if (cs.checkpoint && typeof cs.checkpoint === "object" && !Array.isArray(cs.checkpoint)) {
          const cp = cs.checkpoint;
          if (typeof cp.stepIndex === "number" && Number.isFinite(cp.stepIndex) && cp.stepIndex >= 0 && typeof cp.createdAtMs === "number" && Number.isFinite(cp.createdAtMs) && cp.createdAtMs >= 0 && typeof cp.summaryTokens === "number" && Number.isFinite(cp.summaryTokens) && cp.summaryTokens >= 0 && typeof cp.byteOffset === "number" && Number.isFinite(cp.byteOffset) && cp.byteOffset >= 0 && cp.byteOffset < scannedUpTo) {
            state.checkpointScan = {
              sourcePath: cs.sourcePath,
              ino: cs.ino,
              headSig: cs.headSig,
              tailSig: cs.tailSig,
              scannedUpTo,
              checkpoint: {
                stepIndex: Math.floor(cp.stepIndex),
                createdAtMs: cp.createdAtMs,
                summaryTokens: Math.floor(cp.summaryTokens),
                byteOffset: Math.floor(cp.byteOffset)
              }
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
function writeFileAtomicallySync(filePath, content, mode) {
  const dir = join3(filePath, "..");
  mkdirSync3(dir, { recursive: true, ...mode !== void 0 ? { mode: 448 } : {} });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, content, mode !== void 0 ? { encoding: "utf-8", mode } : "utf-8");
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
    }
    throw err;
  }
}
function pruneOldFilesInDir(dirPath, cutoffMs) {
  if (!existsSync3(dirPath)) return;
  let names;
  try {
    names = readdirSync(dirPath);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const full = join3(dirPath, name);
    try {
      const st = lstatSync(full);
      if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs < cutoffMs) {
        unlinkSync(full);
      }
    } catch {
    }
  }
}
function maybePruneGuardDir(guardRootDir, now, stateTtlMs, gcIntervalMs, handoffsDir = DEFAULT_HANDOFFS_DIR) {
  const marker = join3(guardRootDir, ".last-gc");
  try {
    if (existsSync3(marker)) {
      const st = statSync3(marker);
      if (now - st.mtimeMs < gcIntervalMs) return;
    }
    mkdirSync3(guardRootDir, { recursive: true });
    writeFileSync(marker, String(now), "utf-8");
    const cutoff = now - stateTtlMs;
    pruneOldFilesInDir(join3(guardRootDir, "sessions"), cutoff);
    pruneOldFilesInDir(join3(guardRootDir, "handoffs"), cutoff);
    if (isOwnedPrivateDir(handoffsDir)) {
      pruneOldFilesInDir(handoffsDir, cutoff);
    }
  } catch {
  }
}
function saveSessionState(guardRootDir, convId, state, now = Date.now(), stateTtlMs = 14 * 24 * 60 * 6e4, gcIntervalMs = 24 * 60 * 6e4, handoffsDir = DEFAULT_HANDOFFS_DIR) {
  if (!SAFE_CONV_ID_RE.test(convId)) return false;
  try {
    const next = { ...state, version: 1, updatedAt: now };
    writeFileAtomicallySync(sessionStatePath(guardRootDir, convId), JSON.stringify(next));
    maybePruneGuardDir(guardRootDir, now, stateTtlMs, gcIntervalMs, handoffsDir);
    return true;
  } catch {
    return false;
  }
}

// src/hook/handoff.ts
var LOOPBACK_HOSTS = /* @__PURE__ */ new Set(["127.0.0.1", "localhost", "::1"]);
function readClaudeMemEndpoint(settingsPath) {
  const p = settingsPath || join4(homedir2(), ".claude-mem", "settings.json");
  if (!existsSync4(p)) return null;
  const fallback = { host: "127.0.0.1", port: 37777 };
  try {
    const parsed = JSON.parse(readFileSync4(p, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rawHost = typeof parsed.CLAUDE_MEM_WORKER_HOST === "string" ? parsed.CLAUDE_MEM_WORKER_HOST.trim() : "";
    const host = LOOPBACK_HOSTS.has(rawHost) ? rawHost : fallback.host;
    const rawPort = Number(parsed.CLAUDE_MEM_WORKER_PORT);
    const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : fallback.port;
    return { host, port };
  } catch {
    return null;
  }
}
function normalizeHostForUrl(host) {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
async function fetchJsonWithTimeout(url, timeoutMs, fetchImpl) {
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json && typeof json === "object" && !Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}
async function fetchClaudeMemSessionData(convId, endpoint, timeoutMs, fetchImpl = fetch) {
  const base = `http://${normalizeHostForUrl(endpoint.host)}:${endpoint.port}`;
  const encoded = encodeURIComponent(convId);
  const [sumRes, obsRes] = await Promise.allSettled([
    fetchJsonWithTimeout(`${base}/api/summaries?contentSessionId=${encoded}&limit=3`, timeoutMs, fetchImpl),
    fetchJsonWithTimeout(`${base}/api/observations?contentSessionId=${encoded}&limit=8`, timeoutMs, fetchImpl)
  ]);
  const rawSummaries = sumRes.status === "fulfilled" && sumRes.value && Array.isArray(sumRes.value.items) ? sumRes.value.items : [];
  const rawObservations = obsRes.status === "fulfilled" && obsRes.value && Array.isArray(obsRes.value.items) ? obsRes.value.items : [];
  const summaries = [];
  for (const item of rawSummaries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item;
    if (rec.content_session_id !== convId && rec.session_id !== convId) continue;
    summaries.push(rec);
  }
  const observations = [];
  for (const item of rawObservations) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item;
    if (rec.content_session_id !== convId && rec.session_id !== convId) continue;
    observations.push(rec);
  }
  if (summaries.length === 0 && observations.length === 0) return null;
  return { summaries, observations };
}
function parseFilesModified(raw) {
  if (Array.isArray(raw)) {
    return raw.filter((x) => typeof x === "string" && x.trim().length > 0);
  }
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((x) => typeof x === "string" && x.trim().length > 0);
      }
    } catch {
      return [];
    }
  }
  return [];
}
function cleanBlock(raw, maxLen = 600) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!trimmed) return "";
  return Number.isFinite(maxLen) && trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1).trimEnd()}\u2026` : trimmed;
}
async function buildAndWriteHandoff(opts) {
  const {
    handoffsDir = DEFAULT_HANDOFFS_DIR,
    conversationId,
    workspacePaths,
    cwd,
    lastUserInput,
    mediaCount = 0,
    now,
    claudeMemTimeoutMs,
    claudeMemSettingsPath,
    fetchImpl = fetch
  } = opts;
  const workspace = workspacePaths && workspacePaths[0] || cwd || "";
  let projectName = workspace ? basename2(workspace) : "";
  if (!SAFE_CONV_ID_RE.test(conversationId)) {
    return { filePath: "", projectName, written: false };
  }
  const endpoint = readClaudeMemEndpoint(claudeMemSettingsPath);
  if (!endpoint) {
    return { filePath: "", projectName, written: false };
  }
  const memData = await fetchClaudeMemSessionData(conversationId, endpoint, claudeMemTimeoutMs, fetchImpl);
  if (!memData) {
    return { filePath: "", projectName, written: false };
  }
  const secureDir = ensureSecureHandoffsDir(handoffsDir);
  if (!secureDir) {
    return { filePath: "", projectName, written: false };
  }
  const firstProj = memData.summaries[0]?.project || memData.observations[0]?.project || "";
  if (firstProj) projectName = firstProj;
  const lines = [
    "# \u4F1A\u8BDD\u4EA4\u63A5\u6458\u8981",
    "",
    `- \u539F\u4F1A\u8BDD ID: \`${conversationId}\``
  ];
  if (projectName) lines.push(`- \u9879\u76EE: ${projectName}`);
  if (workspace) lines.push(`- \u5DE5\u4F5C\u533A: \`${workspace}\``);
  lines.push(`- \u751F\u6210\u65F6\u95F4: ${new Date(now).toISOString()}`);
  const latestSummaries = memData.summaries.slice(0, 2);
  if (latestSummaries.length > 0) {
    lines.push("");
    lines.push("## \u6700\u8FD1\u9636\u6BB5\u8FDB\u5C55");
    for (let i = 0; i < latestSummaries.length; i++) {
      const s = latestSummaries[i];
      if (latestSummaries.length > 1) {
        lines.push("");
        lines.push(`### \u6458\u8981 ${i + 1}${s.created_at ? ` (${s.created_at})` : ""}`);
      }
      const fields = [
        ["\u76EE\u6807", s.request],
        ["\u5DF2\u5B8C\u6210", s.completed],
        ["\u5DF2\u6392\u67E5", s.investigated],
        ["\u5173\u952E\u7ED3\u8BBA", s.learned],
        ["\u4E0B\u4E00\u6B65", s.next_steps],
        ["\u5907\u6CE8", s.notes]
      ];
      for (const [label, val] of fields) {
        const text = cleanBlock(val, 520);
        if (text) lines.push(`- **${label}**: ${text}`);
      }
    }
  }
  const obsList = memData.observations.slice(0, 6);
  if (obsList.length > 0) {
    lines.push("");
    lines.push("## \u8FD1\u671F\u5173\u952E\u8BB0\u5F55");
    const modifiedFiles = /* @__PURE__ */ new Set();
    for (const obs of obsList) {
      const title = cleanBlock(obs.title, 140);
      const sub = cleanBlock(obs.subtitle, 220);
      if (title) {
        lines.push(`- ${obs.type ? `[${obs.type}] ` : ""}${title}${sub ? `: ${sub}` : ""}`);
      }
      for (const f of parseFilesModified(obs.files_modified)) {
        modifiedFiles.add(f);
      }
    }
    if (modifiedFiles.size > 0) {
      lines.push("");
      lines.push("## \u8FD1\u671F\u4FEE\u6539\u6587\u4EF6");
      for (const f of [...modifiedFiles].slice(0, 15)) {
        lines.push(`- \`${f}\``);
      }
    }
  }
  lines.push("");
  lines.push("## \u8865\u5145\u68C0\u7D22");
  lines.push(
    projectName ? `\u5982\u9700\u66F4\u65E9\u671F\u80CC\u666F\uFF0C\u53EF\u8C03\u7528 \`claude-mem-search\` \u6309\u9879\u76EE \`${projectName}\` \u4E0E\u4E0A\u8FF0\u5173\u952E\u8BCD\u68C0\u7D22\u5386\u53F2\u8BB0\u5FC6\u3002` : "\u5982\u9700\u66F4\u65E9\u671F\u80CC\u666F\uFF0C\u53EF\u8C03\u7528 `claude-mem-search` \u6309\u4E0A\u8FF0\u5173\u952E\u8BCD\u68C0\u7D22\u5386\u53F2\u8BB0\u5FC6\u3002"
  );
  const pendingReq = cleanBlock(lastUserInput, Number.POSITIVE_INFINITY);
  const safeMediaCount = typeof mediaCount === "number" && Number.isFinite(mediaCount) && mediaCount > 0 ? Math.floor(mediaCount) : 0;
  if (pendingReq || safeMediaCount > 0) {
    lines.push("");
    lines.push("## \u672C\u6B21\u5F85\u7EE7\u7EED\u7684\u65B0\u8BF7\u6C42");
    if (safeMediaCount > 0) {
      lines.push(`> \u6CE8\u610F\uFF1A\u539F\u6D88\u606F\u9644\u5E26 ${safeMediaCount} \u4E2A\u56FE\u7247/\u9644\u4EF6\uFF0C\u590D\u5236\u5230\u65B0\u4F1A\u8BDD\u65F6\u8BF7\u91CD\u65B0\u6DFB\u52A0\u3002`);
      if (pendingReq) lines.push("");
    }
    if (pendingReq) lines.push(pendingReq);
  }
  lines.push("");
  const outPath = handoffFilePath(secureDir, conversationId);
  let written = false;
  try {
    writeFileAtomicallySync(outPath, lines.join("\n"), 384);
    written = true;
  } catch {
    written = false;
  }
  return { filePath: written ? outPath : "", projectName, written };
}

// src/hook/tailReader.ts
import { createHash } from "node:crypto";
import { closeSync, existsSync as existsSync5, fstatSync, openSync, readSync } from "node:fs";
import { dirname as dirname3, join as join5 } from "node:path";
var POST_COMPACT_BASE_TOKENS = 25e3;
var INITIAL_TAIL_BYTES = 262144;
var MAX_TAIL_BYTES = 4 * 1024 * 1024;
var CHECKPOINT_SCAN_CHUNK = 1024 * 1024;
var CHECKPOINT_SIG_BYTES = 256;
var CHECKPOINT_NEEDLE = Buffer.from('"CHECKPOINT"', "utf-8");
function safeNonNegInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
function parseTimestampMs(raw) {
  if (typeof raw !== "string" || !raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}
function hasNonEmptyToolCalls(raw) {
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "[]") return false;
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) && parsed.length > 0;
    } catch {
      return true;
    }
  }
  return false;
}
var NON_SUCCESS_STATUSES = /* @__PURE__ */ new Set(["ERROR", "FAILED", "CANCELED", "CANCELLED", "ABORTED"]);
function isNonSuccessStatus(status) {
  return typeof status === "string" && NON_SUCCESS_STATUSES.has(status.toUpperCase());
}
function isSuccessfulCheckpoint(obj) {
  if (obj.type !== "CHECKPOINT") return false;
  if (isNonSuccessStatus(obj.status)) return false;
  if (typeof obj.error === "string" && obj.error.trim().length > 0) return false;
  if (obj.error && typeof obj.error === "object") return false;
  return true;
}
function parseCheckpointAnchor(obj, fallbackIdx) {
  const stepIndex = typeof obj.step_index === "number" && Number.isFinite(obj.step_index) && obj.step_index >= 0 ? Math.floor(obj.step_index) : fallbackIdx;
  const outTok = safeNonNegInt(obj.output_tokens);
  const content = typeof obj.content === "string" ? obj.content : "";
  return {
    stepIndex,
    createdAtMs: parseTimestampMs(obj.created_at),
    summaryTokens: outTok > 0 ? outTok : estimateTextTokens(content)
  };
}
function resolveFullTranscriptPath(transcriptPath) {
  if (!transcriptPath) return "";
  const dir = dirname3(transcriptPath);
  const fullPath = join5(dir, "transcript_full.jsonl");
  if (existsSync5(fullPath)) return fullPath;
  if (existsSync5(transcriptPath)) return transcriptPath;
  return "";
}
function readJsonLineAt(fd, fileSize, hitOffset) {
  const backWindow = Math.min(hitOffset, 16384);
  const startRead = hitOffset - backWindow;
  const forwardWindow = Math.min(fileSize - hitOffset, 131072);
  const totalLen = backWindow + forwardWindow;
  if (totalLen <= 0) return null;
  const buf = Buffer.allocUnsafe(totalLen);
  const n = readSync(fd, buf, 0, totalLen, startRead);
  if (n <= 0) return null;
  const relHit = hitOffset - startRead;
  if (relHit >= n) return null;
  let lineStart = 0;
  for (let i = relHit; i >= 0; i--) {
    if (buf[i] === 10) {
      lineStart = i + 1;
      break;
    }
  }
  let lineEnd = n;
  for (let i = relHit; i < n; i++) {
    if (buf[i] === 10) {
      lineEnd = i;
      break;
    }
  }
  const line = buf.subarray(lineStart, lineEnd).toString("utf-8").replace(/^\uFEFF/, "").trim();
  if (!line || !line.startsWith("{") || !line.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return { obj: parsed, lineStart: startRead + lineStart };
  } catch {
    return null;
  }
}
function hashSliceAt(fd, offset, length) {
  if (length <= 0 || offset < 0) return "";
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  if (total !== length) return "";
  return createHash("sha256").update(buf).digest("hex").slice(0, 32);
}
function findLatestCheckpointBefore(fd, fileSize, beforeByteOffset, minByteOffset = 0) {
  const overlap = CHECKPOINT_NEEDLE.length;
  const floorOffset = minByteOffset > 0 ? Math.max(0, minByteOffset - overlap) : 0;
  let end = Math.min(fileSize, beforeByteOffset);
  let bytesScanned = 0;
  while (end > floorOffset) {
    const start = Math.max(floorOffset, end - CHECKPOINT_SCAN_CHUNK);
    const len = Math.min(fileSize, end + overlap) - start;
    if (len <= 0) break;
    const buf = Buffer.allocUnsafe(len);
    const n = readSync(fd, buf, 0, len, start);
    if (n <= 0) break;
    bytesScanned += n;
    const slice = buf.subarray(0, n);
    let searchFrom = Math.min(n - 1, end - start);
    while (searchFrom >= 0) {
      const idx = slice.lastIndexOf(CHECKPOINT_NEEDLE, searchFrom);
      if (idx === -1) break;
      const absPos = start + idx;
      if (absPos < beforeByteOffset) {
        const found = readJsonLineAt(fd, fileSize, absPos);
        if (found && isSuccessfulCheckpoint(found.obj)) {
          const parsed = parseCheckpointAnchor(found.obj, 0);
          return {
            hit: { ...parsed, byteOffset: found.lineStart },
            bytesScanned
          };
        }
      }
      searchFrom = idx - 1;
    }
    if (start <= floorOffset) break;
    end = start;
  }
  return { hit: null, bytesScanned };
}
function readTranscriptTail(transcriptPath, options = {}) {
  const sourcePath = resolveFullTranscriptPath(transcriptPath);
  if (!sourcePath) return null;
  let fd;
  try {
    fd = openSync(sourcePath, "r");
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;
    let windowBytes = Math.min(st.size, INITIAL_TAIL_BYTES);
    let isNewUserTurn = false;
    let isFinalReplyTurn = false;
    let trailingNonMetaType = "";
    let trailingPlannerNoTools = false;
    let hitNonExplicitUser = false;
    let currentUserStepIndex = -1;
    let currentUserMediaCount = 0;
    let currentUserCreatedAtMs = 0;
    let lastPlanner = null;
    let lastCheckpoint = null;
    let priorMediaInWindow = false;
    let tailStartOffset = st.size;
    let checkpointScanEndOffset = st.size;
    while (true) {
      tailStartOffset = Math.max(0, st.size - windowBytes);
      const readLen = st.size - tailStartOffset;
      const buf = Buffer.allocUnsafe(readLen);
      const n = readSync(fd, buf, 0, readLen, tailStartOffset);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      const rawText = slice.toString("utf-8");
      const text = tailStartOffset === 0 ? rawText.replace(/^\uFEFF/, "") : rawText;
      const lines = text.split("\n");
      const startLineIdx = tailStartOffset > 0 ? 1 : 0;
      if (tailStartOffset > 0) {
        const firstNl = slice.indexOf(10);
        checkpointScanEndOffset = firstNl >= 0 ? tailStartOffset + firstNl + 1 : tailStartOffset + n;
      } else {
        checkpointScanEndOffset = 0;
      }
      let seenTurnDecision = false;
      trailingNonMetaType = "";
      trailingPlannerNoTools = false;
      hitNonExplicitUser = false;
      let crossedPriorFinalReply = false;
      isNewUserTurn = false;
      isFinalReplyTurn = false;
      currentUserStepIndex = -1;
      currentUserMediaCount = 0;
      currentUserCreatedAtMs = 0;
      lastPlanner = null;
      lastCheckpoint = null;
      priorMediaInWindow = false;
      for (let i = lines.length - 1; i >= startLineIdx; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let obj;
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          obj = parsed;
        } catch {
          continue;
        }
        const type = typeof obj.type === "string" ? obj.type : "";
        const source = typeof obj.source === "string" ? obj.source : "";
        const status = typeof obj.status === "string" ? obj.status : "";
        const stepIdx = typeof obj.step_index === "number" && Number.isFinite(obj.step_index) && obj.step_index >= 0 ? Math.floor(obj.step_index) : i;
        if (!trailingNonMetaType && type !== "SYSTEM_MESSAGE" && type !== "ERROR_MESSAGE" && type !== "EPHEMERAL_MESSAGE") {
          trailingNonMetaType = type;
          if (type === "PLANNER_RESPONSE" && !isNonSuccessStatus(status) && !hasNonEmptyToolCalls(obj.tool_calls)) {
            trailingPlannerNoTools = true;
          }
        }
        if (!seenTurnDecision && (type === "USER_INPUT" || type === "PLANNER_RESPONSE")) {
          seenTurnDecision = true;
          if (type === "USER_INPUT" && source === "USER_EXPLICIT") {
            isNewUserTurn = true;
            currentUserStepIndex = stepIdx;
            currentUserMediaCount = Array.isArray(obj.media) ? obj.media.length : 0;
            currentUserCreatedAtMs = parseTimestampMs(obj.created_at);
            continue;
          }
          if (type === "PLANNER_RESPONSE") {
            const inTok = safeNonNegInt(obj.input_tokens);
            const cacheTok = safeNonNegInt(obj.cache_read_tokens);
            const promptTokens = inTok + cacheTok;
            if (promptTokens > 0) {
              lastPlanner = {
                stepIndex: stepIdx,
                createdAtMs: parseTimestampMs(obj.created_at),
                promptTokens,
                inputTokens: inTok,
                cacheReadTokens: cacheTok,
                model: typeof obj.model === "string" ? obj.model : ""
              };
            }
            if (!trailingPlannerNoTools) {
              break;
            }
            continue;
          }
          break;
        }
        if (!lastCheckpoint && isSuccessfulCheckpoint(obj)) {
          lastCheckpoint = parseCheckpointAnchor(obj, stepIdx);
          continue;
        }
        if (trailingPlannerNoTools && currentUserStepIndex < 0 && !lastCheckpoint && type === "USER_INPUT" && source !== "USER_EXPLICIT") {
          hitNonExplicitUser = true;
          break;
        }
        if (trailingPlannerNoTools && currentUserStepIndex < 0 && !lastCheckpoint && type === "PLANNER_RESPONSE" && !isNonSuccessStatus(status) && !hasNonEmptyToolCalls(obj.tool_calls)) {
          crossedPriorFinalReply = true;
        }
        if (!lastPlanner && type === "PLANNER_RESPONSE") {
          const inTok = safeNonNegInt(obj.input_tokens);
          const cacheTok = safeNonNegInt(obj.cache_read_tokens);
          const promptTokens = inTok + cacheTok;
          if (promptTokens > 0) {
            lastPlanner = {
              stepIndex: stepIdx,
              createdAtMs: parseTimestampMs(obj.created_at),
              promptTokens,
              inputTokens: inTok,
              cacheReadTokens: cacheTok,
              model: typeof obj.model === "string" ? obj.model : ""
            };
          }
          continue;
        }
        if (type === "USER_INPUT" && source === "USER_EXPLICIT") {
          const mediaLen = Array.isArray(obj.media) ? obj.media.length : 0;
          if (currentUserStepIndex < 0 && !lastCheckpoint) {
            currentUserStepIndex = stepIdx;
            currentUserCreatedAtMs = parseTimestampMs(obj.created_at);
            if (crossedPriorFinalReply) {
              currentUserMediaCount = 0;
              if (mediaLen > 0) priorMediaInWindow = true;
            } else {
              currentUserMediaCount = mediaLen;
            }
            continue;
          }
          if (!lastCheckpoint && stepIdx !== currentUserStepIndex) {
            if (mediaLen > 0) {
              priorMediaInWindow = true;
            }
          }
          continue;
        }
      }
      const postCheckpointFinalReply = !hitNonExplicitUser && Boolean(lastCheckpoint && lastPlanner && lastPlanner.stepIndex > lastCheckpoint.stepIndex);
      isFinalReplyTurn = trailingNonMetaType === "PLANNER_RESPONSE" && trailingPlannerNoTools && lastPlanner !== null && !hitNonExplicitUser && (currentUserStepIndex >= 0 || postCheckpointFinalReply);
      if (hitNonExplicitUser) break;
      if (seenTurnDecision && !isNewUserTurn && !trailingPlannerNoTools) break;
      if (tailStartOffset === 0) break;
      if (isNewUserTurn && (lastPlanner || lastCheckpoint)) break;
      if (isFinalReplyTurn) break;
      if (trailingPlannerNoTools && lastCheckpoint) break;
      if (windowBytes >= MAX_TAIL_BYTES) break;
      windowBytes = Math.min(st.size, Math.min(MAX_TAIL_BYTES, windowBytes * 4));
    }
    let nextCheckpointScan = checkpointScanEndOffset === 0 ? null : void 0;
    let checkpointScanBytes;
    if ((isNewUserTurn || isFinalReplyTurn || trailingPlannerNoTools && !hitNonExplicitUser && lastPlanner !== null) && !lastCheckpoint && checkpointScanEndOffset > 0) {
      const prevScan = options.checkpointScan;
      let prevValid = false;
      let verifiedHeadSig = "";
      let verifiedHeadLen = 0;
      if (prevScan && prevScan.sourcePath === sourcePath && prevScan.ino === st.ino && prevScan.headSig.length > 0 && prevScan.tailSig.length > 0 && prevScan.scannedUpTo > 0 && prevScan.scannedUpTo <= st.size && (prevScan.checkpoint === null || prevScan.checkpoint.byteOffset < checkpointScanEndOffset)) {
        const prevSigLen = Math.min(prevScan.scannedUpTo, CHECKPOINT_SIG_BYTES);
        const curHead = hashSliceAt(fd, 0, prevSigLen);
        if (curHead && curHead === prevScan.headSig) {
          verifiedHeadSig = curHead;
          verifiedHeadLen = prevSigLen;
          const curTail = hashSliceAt(fd, prevScan.scannedUpTo - prevSigLen, prevSigLen);
          if (curTail && curTail === prevScan.tailSig) {
            prevValid = true;
          }
        }
      }
      let resolvedHit = null;
      if (prevValid && prevScan && checkpointScanEndOffset <= prevScan.scannedUpTo) {
        resolvedHit = prevScan.checkpoint;
        nextCheckpointScan = prevScan;
        checkpointScanBytes = 0;
      } else if (prevValid && prevScan) {
        const gapScan = findLatestCheckpointBefore(fd, st.size, checkpointScanEndOffset, prevScan.scannedUpTo);
        checkpointScanBytes = gapScan.bytesScanned;
        resolvedHit = gapScan.hit ?? prevScan.checkpoint;
        const newSigLen = Math.min(checkpointScanEndOffset, CHECKPOINT_SIG_BYTES);
        const newHeadSig = newSigLen === verifiedHeadLen ? verifiedHeadSig : hashSliceAt(fd, 0, newSigLen);
        const newTailSig = hashSliceAt(fd, checkpointScanEndOffset - newSigLen, newSigLen);
        if (newHeadSig && newTailSig) {
          nextCheckpointScan = {
            sourcePath,
            ino: st.ino,
            headSig: newHeadSig,
            tailSig: newTailSig,
            scannedUpTo: checkpointScanEndOffset,
            checkpoint: resolvedHit
          };
        }
      } else {
        const fullScan = findLatestCheckpointBefore(fd, st.size, checkpointScanEndOffset, 0);
        checkpointScanBytes = fullScan.bytesScanned;
        resolvedHit = fullScan.hit;
        const newSigLen = Math.min(checkpointScanEndOffset, CHECKPOINT_SIG_BYTES);
        const newHeadSig = hashSliceAt(fd, 0, newSigLen);
        const newTailSig = hashSliceAt(fd, checkpointScanEndOffset - newSigLen, newSigLen);
        if (newHeadSig && newTailSig) {
          nextCheckpointScan = {
            sourcePath,
            ino: st.ino,
            headSig: newHeadSig,
            tailSig: newTailSig,
            scannedUpTo: checkpointScanEndOffset,
            checkpoint: resolvedHit
          };
        }
      }
      if (resolvedHit) {
        lastCheckpoint = {
          stepIndex: resolvedHit.stepIndex,
          createdAtMs: resolvedHit.createdAtMs,
          summaryTokens: resolvedHit.summaryTokens
        };
      }
      if (!isFinalReplyTurn && trailingNonMetaType === "PLANNER_RESPONSE" && trailingPlannerNoTools && !hitNonExplicitUser && lastPlanner !== null && lastCheckpoint !== null && lastPlanner.stepIndex > lastCheckpoint.stepIndex) {
        isFinalReplyTurn = true;
      }
    }
    const epochId = lastCheckpoint ? lastCheckpoint.stepIndex : 0;
    const postCompactPending = Boolean(
      lastCheckpoint && (!lastPlanner || lastCheckpoint.stepIndex > lastPlanner.stepIndex)
    );
    const currentCtxTokens = postCompactPending ? (lastCheckpoint?.summaryTokens ?? 0) + POST_COMPACT_BASE_TOKENS : lastPlanner?.promptTokens ?? 0;
    const referenceActivityMs = postCompactPending ? lastCheckpoint?.createdAtMs || lastPlanner?.createdAtMs || 0 : lastPlanner?.createdAtMs || 0;
    return {
      sourcePath,
      isNewUserTurn,
      isFinalReplyTurn,
      currentUserStepIndex,
      currentUserMediaCount,
      currentUserCreatedAtMs,
      lastPlanner,
      lastCheckpoint,
      epochId,
      postCompactPending,
      currentCtxTokens,
      referenceActivityMs,
      priorMediaInWindow,
      ...nextCheckpointScan !== void 0 ? { checkpointScan: nextCheckpointScan } : {},
      ...checkpointScanBytes !== void 0 ? { checkpointScanBytes } : {}
    };
  } catch {
    return null;
  } finally {
    if (fd !== void 0) {
      try {
        closeSync(fd);
      } catch {
      }
    }
  }
}

// src/hook/cacheGuard.ts
function checkpointScanEquals(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.sourcePath !== b.sourcePath || a.ino !== b.ino || a.headSig !== b.headSig || a.tailSig !== b.tailSig || a.scannedUpTo !== b.scannedUpTo) {
    return false;
  }
  if (a.checkpoint === null || b.checkpoint === null) return a.checkpoint === b.checkpoint;
  return a.checkpoint.stepIndex === b.checkpoint.stepIndex && a.checkpoint.createdAtMs === b.checkpoint.createdAtMs && a.checkpoint.summaryTokens === b.checkpoint.summaryTokens && a.checkpoint.byteOffset === b.checkpoint.byteOffset;
}
function resolveCompactionBudget(model, env, pluginDataDir) {
  const { contextWindow, maxOutputTokens } = inferContextWindow(model);
  const resolved = readCompactionThresholdFromDiskSync(model, contextWindow, maxOutputTokens, {
    env,
    pluginDataDir
  });
  return Math.max(1, resolved.threshold);
}
function formatCtxUsage(ctxTokens, budgetTokens) {
  const ctxText = formatTokensCompact(ctxTokens);
  const budgetText = formatTokensCompact(budgetTokens);
  const pct = ctxTokens > 0 ? Math.max(1, Math.round(ctxTokens / Math.max(1, budgetTokens) * 100)) : 0;
  return `${ctxText}/${budgetText} \xB7 ${pct}%`;
}
function buildColdBlockMessage(opts) {
  const { idleMs, ctxTokens, budgetTokens, coldHighTokens, passWindowMs, handoff } = opts;
  const idleText = formatIdleDuration(idleMs);
  const ctxUsage = formatCtxUsage(ctxTokens, budgetTokens);
  const passMin = Math.max(1, Math.round(passWindowMs / 6e4));
  const isVeryHigh = ctxTokens > coldHighTokens;
  const copyPrompt = `\u8BF7\u5148\u9605\u8BFB ${handoff.filePath} \u4E86\u89E3\u6B64\u524D\u8FDB\u5C55\uFF0C\u7136\u540E\u7EE7\u7EED\u5904\u7406\u5F53\u524D\u4EFB\u52A1\u3002`;
  if (handoff.written) {
    if (isVeryHigh) {
      return [
        `${CACHE_GUARD_PREFIX} \u5EFA\u8BAE\u7528\u4EA4\u63A5\u7A3F\u5F00\u65B0\u4F1A\u8BDD\uFF08\u4E0A\u4E0B\u6587 ${ctxUsage}\uFF0C\u7A7A\u95F2 ${idleText}\uFF09`,
        "\u5DF2\u62E6\u622A\u672A\u53D1\u9001\uFF1A\u7F13\u5B58\u53EF\u80FD\u5DF2\u5931\u6548\uFF0C\u76F4\u63A5\u7EE7\u7EED\u4F1A\u5168\u91CF\u91CD\u8BFB\u4E0A\u4E0B\u6587\u3002",
        "",
        "[\u63A8\u8350] \u5F00\u65B0\u4F1A\u8BDD\u76F4\u63A5\u590D\u5236\uFF1A",
        copyPrompt,
        "",
        "\u5176\u4ED6\u64CD\u4F5C\uFF1A",
        `- \u7EE7\u7EED\u5F53\u524D\u4F1A\u8BDD\uFF1A${passMin} \u5206\u949F\u5185\u91CD\u53D1\u672C\u6D88\u606F\u5373\u53EF`,
        "- \u4EFB\u52A1\u5DF2\u7ED3\u675F\uFF1A\u76F4\u63A5\u65B0\u5F00\u7A7A\u767D\u4F1A\u8BDD"
      ].join("\n");
    }
    return [
      `${CACHE_GUARD_PREFIX} \u7A7A\u95F2\u5DF2\u4E45\uFF0C\u8BF7\u786E\u8BA4\u7EE7\u7EED\u6216\u7528\u4EA4\u63A5\u7A3F\u5F00\u65B0\u4F1A\u8BDD\uFF08\u4E0A\u4E0B\u6587 ${ctxUsage}\uFF0C\u7A7A\u95F2 ${idleText}\uFF09`,
      "\u5DF2\u62E6\u622A\u672A\u53D1\u9001\uFF1A\u7F13\u5B58\u53EF\u80FD\u5DF2\u5931\u6548\uFF0C\u76F4\u63A5\u7EE7\u7EED\u4F1A\u5168\u91CF\u91CD\u8BFB\u4E0A\u4E0B\u6587\u3002",
      "",
      `- [\u63A8\u8350] \u7EE7\u7EED\u5F53\u524D\u4F1A\u8BDD\uFF1A${passMin} \u5206\u949F\u5185\u91CD\u53D1\u672C\u6D88\u606F\u5373\u53EF`,
      "- \u4EFB\u52A1\u5DF2\u7ED3\u675F\uFF1A\u76F4\u63A5\u65B0\u5F00\u7A7A\u767D\u4F1A\u8BDD",
      "- \u5F00\u65B0\u4F1A\u8BDD\u4EA4\u63A5\uFF0C\u76F4\u63A5\u590D\u5236\uFF1A",
      copyPrompt
    ].join("\n");
  }
  if (isVeryHigh) {
    return [
      `${CACHE_GUARD_PREFIX} \u5EFA\u8BAE\u65B0\u5F00\u4F1A\u8BDD\u6216\u5148 /compact\uFF08\u4E0A\u4E0B\u6587 ${ctxUsage}\uFF0C\u7A7A\u95F2 ${idleText}\uFF09`,
      "\u5DF2\u62E6\u622A\u672A\u53D1\u9001\uFF1A\u7F13\u5B58\u53EF\u80FD\u5DF2\u5931\u6548\uFF0C\u76F4\u63A5\u7EE7\u7EED\u4F1A\u5168\u91CF\u91CD\u8BFB\u4E0A\u4E0B\u6587\u3002",
      "",
      "- [\u63A8\u8350] \u4EFB\u52A1\u5DF2\u7ED3\u675F\u76F4\u63A5\u65B0\u5F00\u7A7A\u767D\u4F1A\u8BDD\uFF1B\u4ECD\u9700\u4FDD\u7559\u80CC\u666F\u7EE7\u7EED\uFF0C\u53EF\u5148\u6267\u884C /compact",
      `- \u7EE7\u7EED\u5F53\u524D\u4F1A\u8BDD\uFF1A${passMin} \u5206\u949F\u5185\u91CD\u53D1\u672C\u6D88\u606F\u5373\u53EF`
    ].join("\n");
  }
  return [
    `${CACHE_GUARD_PREFIX} \u7A7A\u95F2\u5DF2\u4E45\uFF0C\u8BF7\u786E\u8BA4\u7EE7\u7EED\u6216\u65B0\u5F00\u4F1A\u8BDD\uFF08\u4E0A\u4E0B\u6587 ${ctxUsage}\uFF0C\u7A7A\u95F2 ${idleText}\uFF09`,
    "\u5DF2\u62E6\u622A\u672A\u53D1\u9001\uFF1A\u7F13\u5B58\u53EF\u80FD\u5DF2\u5931\u6548\uFF0C\u76F4\u63A5\u7EE7\u7EED\u4F1A\u5168\u91CF\u91CD\u8BFB\u4E0A\u4E0B\u6587\u3002",
    "",
    `- [\u63A8\u8350] \u7EE7\u7EED\u5F53\u524D\u4F1A\u8BDD\uFF1A${passMin} \u5206\u949F\u5185\u91CD\u53D1\u672C\u6D88\u606F\u5373\u53EF`,
    "- \u4EFB\u52A1\u5DF2\u7ED3\u675F\uFF1A\u76F4\u63A5\u65B0\u5F00\u7A7A\u767D\u4F1A\u8BDD",
    "- \u5148\u538B\u7F29\u518D\u7EE7\u7EED\uFF1A\u6267\u884C /compact"
  ].join("\n");
}
function buildSoftReminderText(opts) {
  const { hotLevel, currentMediaCount, triggeredPriorMedia, ctxTokens, budgetTokens, mediaCtxThreshold } = opts;
  const ctxUsage = formatCtxUsage(ctxTokens, budgetTokens);
  if (hotLevel === "urgent") {
    if (currentMediaCount > 0) {
      return `${CACHE_GUARD_PREFIX} \u4E0A\u4E0B\u6587\u5DF2\u8FBE ${ctxUsage}\uFF0C\u4E14\u542B\u56FE\u4F1A\u5927\u5E45\u7F29\u51CF Gemini \u7F13\u5B58\u4FDD\u5B58\u65F6\u95F4\uFF0C\u5EFA\u8BAE\u5C3D\u5FEB /compact`;
    }
    if (triggeredPriorMedia) {
      return `${CACHE_GUARD_PREFIX} \u4E0A\u4E0B\u6587\u5DF2\u8FBE ${ctxUsage}\uFF0C\u4E14\u5386\u53F2\u542B\u56FE\u4F1A\u5927\u5E45\u7F29\u51CF Gemini \u7F13\u5B58\u4FDD\u5B58\u65F6\u95F4\uFF0C\u5EFA\u8BAE\u5C3D\u5FEB /compact`;
    }
    return `${CACHE_GUARD_PREFIX} \u4E0A\u4E0B\u6587\u5DF2\u8FBE ${ctxUsage}\uFF0C\u5EFA\u8BAE\u5C3D\u5FEB /compact \u6216\u65B0\u5F00\u4F1A\u8BDD`;
  }
  if (hotLevel === "warn") {
    if (currentMediaCount > 0) {
      return `${CACHE_GUARD_PREFIX} \u5EFA\u8BAE /compact\uFF1A\u4E0A\u4E0B\u6587\u5DF2\u8FBE ${ctxUsage}\uFF0C\u4E14\u542B\u56FE\u4F1A\u5927\u5E45\u7F29\u51CF Gemini \u7F13\u5B58\u4FDD\u5B58\u65F6\u95F4`;
    }
    if (triggeredPriorMedia) {
      return `${CACHE_GUARD_PREFIX} \u5EFA\u8BAE /compact\uFF1A\u4E0A\u4E0B\u6587\u5DF2\u8FBE ${ctxUsage}\uFF0C\u4E14\u5386\u53F2\u542B\u56FE\u4F1A\u5927\u5E45\u7F29\u51CF Gemini \u7F13\u5B58\u4FDD\u5B58\u65F6\u95F4`;
    }
    return `${CACHE_GUARD_PREFIX} \u5EFA\u8BAE /compact\uFF08\u4E0A\u4E0B\u6587\u5DF2\u8FBE ${ctxUsage}\uFF09\uFF1B\u5982\u4EFB\u52A1\u5DF2\u6536\u5C3E\uFF0C\u53EF\u76F4\u63A5\u65B0\u5F00\u4F1A\u8BDD`;
  }
  if (currentMediaCount > 0) {
    if (ctxTokens >= mediaCtxThreshold) {
      return `${CACHE_GUARD_PREFIX} \u5EFA\u8BAE /compact\uFF1A\u542B\u56FE\u4F1A\u5927\u5E45\u7F29\u51CF Gemini \u7F13\u5B58\u4FDD\u5B58\u65F6\u95F4\uFF08\u672C\u8F6E ${currentMediaCount} \u5F20\uFF0C\u4E0A\u4E0B\u6587 ${ctxUsage}\uFF09`;
    }
    return `${CACHE_GUARD_PREFIX} \u542B\u56FE\u4F1A\u5927\u5E45\u7F29\u51CF Gemini \u7F13\u5B58\u4FDD\u5B58\u65F6\u95F4\uFF0C\u56FE\u7247\u7528\u5B8C\u5EFA\u8BAE /compact\uFF08\u672C\u8F6E ${currentMediaCount} \u5F20\uFF0C\u5F53\u524D ${ctxUsage}\uFF09`;
  }
  if (triggeredPriorMedia) {
    return `${CACHE_GUARD_PREFIX} \u5EFA\u8BAE /compact\uFF1A\u5386\u53F2\u542B\u56FE\u4F1A\u5927\u5E45\u7F29\u51CF Gemini \u7F13\u5B58\u4FDD\u5B58\u65F6\u95F4\uFF08\u4E0A\u4E0B\u6587 ${ctxUsage}\uFF09`;
  }
  return "";
}
async function evaluatePostInvocation(payload, deps = {}) {
  const env = deps.env || process.env;
  const now = deps.now ?? Date.now();
  const convId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
  const rootConvId = typeof payload.rootConversationId === "string" ? payload.rootConversationId.trim() : "";
  if (!convId || !SAFE_CONV_ID_RE.test(convId)) return {};
  if (rootConvId && rootConvId !== convId) return {};
  const transcriptPath = typeof payload.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
  if (!transcriptPath || isCliTranscriptPath(transcriptPath)) return {};
  const lastUserInput = typeof payload.lastUserInput === "string" ? payload.lastUserInput : "";
  if (isSlashCommand(lastUserInput)) return {};
  const config = loadCacheGuardConfig(env, deps.configFilePath, deps.configOverrides);
  if (!config.softReminders) return {};
  const guardRootDir = resolveGuardRootDir(env, deps.pluginDataDir);
  const state = loadSessionState(guardRootDir, convId, now);
  const tail = readTranscriptTail(transcriptPath, { checkpointScan: state.checkpointScan });
  if (!tail || !tail.isFinalReplyTurn || tail.postCompactPending || !tail.lastPlanner) {
    return {};
  }
  const model = tail.lastPlanner.model || (typeof payload.modelName === "string" ? payload.modelName : "");
  const budgetTokens = resolveCompactionBudget(model, env, deps.pluginDataDir);
  const effectiveMediaThreshold = Math.min(config.mediaCtxThreshold, Math.round(budgetTokens * 0.4));
  let stateDirty = false;
  if (tail.checkpointScan === null) {
    if (state.checkpointScan !== void 0) {
      delete state.checkpointScan;
      stateDirty = true;
    }
  } else if (tail.checkpointScan && !checkpointScanEquals(state.checkpointScan, tail.checkpointScan)) {
    state.checkpointScan = tail.checkpointScan;
    stateDirty = true;
  }
  let hotLevel = "none";
  let currentMediaCount = 0;
  let triggeredPriorMedia = false;
  if (state.hotNotifiedEpoch !== tail.epochId) {
    state.hotNotifiedEpoch = tail.epochId;
    state.hotNotifiedThresholds = [];
    delete state.hotLastSeenPlannerStep;
    delete state.hotLastSeenUserStep;
    delete state.hotTurnsSinceNotify;
    stateDirty = true;
  }
  const sortedRatios = [...config.hotRatios].filter((r) => Number.isFinite(r) && r > 0).sort((a, b) => a - b);
  const warnRatio = sortedRatios[0];
  const urgentRatio = sortedRatios[sortedRatios.length - 1];
  const notifiedSet = /* @__PURE__ */ new Set();
  let migratedLegacy = false;
  for (const rawVal of state.hotNotifiedThresholds || []) {
    if (rawVal > 100) {
      migratedLegacy = true;
      const legacyRatio = rawVal / budgetTokens;
      for (const ratio of sortedRatios) {
        if (legacyRatio >= ratio) notifiedSet.add(Math.round(ratio * 100));
      }
    } else if (rawVal > 0) {
      notifiedSet.add(rawVal);
    }
  }
  if (migratedLegacy) {
    state.hotNotifiedThresholds = [...notifiedSet].sort((a, b) => a - b);
    stateDirty = true;
  }
  const ctxRatio = tail.currentCtxTokens / budgetTokens;
  if (warnRatio !== void 0 && urgentRatio !== void 0 && ctxRatio >= warnRatio) {
    const plannerStep = tail.lastPlanner.stepIndex;
    const isNewStep = state.hotLastSeenPlannerStep !== plannerStep;
    if (isNewStep) {
      const userStep = tail.currentUserStepIndex;
      const isNewExplicitUserTurn = userStep >= 0 && state.hotLastSeenUserStep !== userStep;
      state.hotLastSeenPlannerStep = plannerStep;
      if (userStep >= 0) state.hotLastSeenUserStep = userStep;
      stateDirty = true;
      const newlyCrossed = sortedRatios.map((ratio) => ({ ratio, pctKey: Math.round(ratio * 100) })).filter((item) => ctxRatio >= item.ratio && !notifiedSet.has(item.pctKey));
      if (newlyCrossed.length > 0) {
        for (const item of newlyCrossed) notifiedSet.add(item.pctKey);
        state.hotNotifiedThresholds = [...notifiedSet].sort((a, b) => a - b);
      }
      if (ctxRatio >= urgentRatio) {
        if (newlyCrossed.length > 0 || isNewExplicitUserTurn) {
          hotLevel = "urgent";
          state.hotTurnsSinceNotify = 0;
        }
      } else if (newlyCrossed.length > 0) {
        hotLevel = "warn";
        state.hotTurnsSinceNotify = 0;
      } else if (isNewExplicitUserTurn) {
        const repeatTurns = Math.max(1, Math.floor(config.hotWarnRepeatTurns));
        const nextTurns = (state.hotTurnsSinceNotify ?? 0) + 1;
        if (nextTurns >= repeatTurns) {
          hotLevel = "warn";
          state.hotTurnsSinceNotify = 0;
        } else {
          state.hotTurnsSinceNotify = nextTurns;
        }
      }
    }
  } else if (warnRatio !== void 0 && ctxRatio < warnRatio) {
    if (state.hotNotifiedThresholds && state.hotNotifiedThresholds.length > 0 || state.hotTurnsSinceNotify !== void 0 || state.hotLastSeenUserStep !== void 0) {
      state.hotNotifiedThresholds = [];
      delete state.hotTurnsSinceNotify;
      delete state.hotLastSeenUserStep;
      stateDirty = true;
    }
  }
  const isGeminiModel = inferCacheSurvivalFamily(model) === "gemini";
  if (tail.currentUserMediaCount > 0 && tail.currentUserStepIndex >= 0) {
    if (state.mediaEpoch !== tail.epochId) {
      state.mediaEpoch = tail.epochId;
      stateDirty = true;
    }
    if (isGeminiModel && state.imageNotifiedUserStep !== tail.currentUserStepIndex) {
      state.imageNotifiedUserStep = tail.currentUserStepIndex;
      currentMediaCount = tail.currentUserMediaCount;
      stateDirty = true;
      if (tail.currentCtxTokens >= effectiveMediaThreshold && state.mediaCtxNotifiedEpoch !== tail.epochId) {
        state.mediaCtxNotifiedEpoch = tail.epochId;
      }
    }
  } else if (isGeminiModel) {
    const hadPriorMedia = tail.priorMediaInWindow || state.mediaEpoch === tail.epochId;
    if (hadPriorMedia && tail.currentCtxTokens >= effectiveMediaThreshold && state.mediaCtxNotifiedEpoch !== tail.epochId) {
      state.mediaCtxNotifiedEpoch = tail.epochId;
      stateDirty = true;
      triggeredPriorMedia = true;
    }
  }
  if (hotLevel === "none" && warnRatio !== void 0 && ctxRatio >= warnRatio && (currentMediaCount > 0 || triggeredPriorMedia) && (state.hotTurnsSinceNotify ?? 0) > 0) {
    state.hotTurnsSinceNotify = 0;
    stateDirty = true;
  }
  if (stateDirty) {
    saveSessionState(
      guardRootDir,
      convId,
      state,
      now,
      config.stateTtlMs,
      config.gcIntervalMs,
      deps.handoffsDir || DEFAULT_HANDOFFS_DIR
    );
  }
  const userMessage = buildSoftReminderText({
    hotLevel,
    currentMediaCount,
    triggeredPriorMedia,
    ctxTokens: tail.currentCtxTokens,
    budgetTokens,
    mediaCtxThreshold: effectiveMediaThreshold
  });
  if (!userMessage) return {};
  return {
    injectSteps: [{ errorMessage: { userMessage } }]
  };
}
async function evaluatePreInvocation(payload, deps = {}) {
  if (payload.hookEventName === "PostInvocation") {
    return evaluatePostInvocation(payload, deps);
  }
  const env = deps.env || process.env;
  const now = deps.now ?? Date.now();
  if (typeof payload.invocationNum === "number" && payload.invocationNum > 0) {
    return {};
  }
  const convId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
  const rootConvId = typeof payload.rootConversationId === "string" ? payload.rootConversationId.trim() : "";
  if (!convId || !SAFE_CONV_ID_RE.test(convId)) {
    return {};
  }
  if (rootConvId && rootConvId !== convId) {
    return {};
  }
  const transcriptPath = typeof payload.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
  if (!transcriptPath) {
    return {};
  }
  const lastUserInput = typeof payload.lastUserInput === "string" ? payload.lastUserInput : "";
  if (isSlashCommand(lastUserInput)) {
    return {};
  }
  const config = loadCacheGuardConfig(env, deps.configFilePath, deps.configOverrides);
  if (!config.enabled && !config.softReminders) {
    return {};
  }
  const guardRootDir = resolveGuardRootDir(env, deps.pluginDataDir);
  const handoffsDir = deps.handoffsDir || DEFAULT_HANDOFFS_DIR;
  const state = loadSessionState(guardRootDir, convId, now);
  const tail = readTranscriptTail(transcriptPath, { checkpointScan: state.checkpointScan });
  if (!tail || !tail.isNewUserTurn) {
    return {};
  }
  let stateDirty = false;
  if (tail.checkpointScan === null) {
    if (state.checkpointScan !== void 0) {
      delete state.checkpointScan;
      stateDirty = true;
    }
  } else if (tail.checkpointScan && !checkpointScanEquals(state.checkpointScan, tail.checkpointScan)) {
    state.checkpointScan = tail.checkpointScan;
    stateDirty = true;
  }
  const hasRefActivity = !tail.postCompactPending && tail.lastPlanner !== null && tail.referenceActivityMs > 0;
  const idleMs = hasRefActivity ? Math.max(0, now - tail.referenceActivityMs) : 0;
  if (config.enabled && hasRefActivity && tail.lastPlanner !== null && idleMs > config.coldIdleMs && tail.currentCtxTokens >= config.coldMinTokens) {
    const pp = state.pendingPass;
    const passValid = pp !== void 0 && pp.lastPlannerStep === tail.lastPlanner.stepIndex && now - pp.blockedAt >= 0 && now - pp.blockedAt <= config.passWindowMs;
    if (passValid) {
      delete state.pendingPass;
      if (tail.currentUserMediaCount > 0) {
        state.mediaEpoch = tail.epochId;
      }
      saveSessionState(guardRootDir, convId, state, now, config.stateTtlMs, config.gcIntervalMs, handoffsDir);
      return {};
    }
    state.pendingPass = {
      lastPlannerStep: tail.lastPlanner.stepIndex,
      blockedAt: now
    };
    const passPersisted = saveSessionState(
      guardRootDir,
      convId,
      state,
      now,
      config.stateTtlMs,
      config.gcIntervalMs,
      handoffsDir
    );
    if (!passPersisted) {
      return {};
    }
    const handoff = await buildAndWriteHandoff({
      handoffsDir,
      conversationId: convId,
      workspacePaths: payload.workspacePaths,
      cwd: payload.cwd,
      lastUserInput,
      mediaCount: tail.currentUserMediaCount,
      now,
      claudeMemTimeoutMs: config.claudeMemTimeoutMs,
      claudeMemSettingsPath: deps.claudeMemSettingsPath,
      fetchImpl: deps.fetchImpl
    });
    const model = tail.lastPlanner.model || (typeof payload.modelName === "string" ? payload.modelName : "");
    const budgetTokens = resolveCompactionBudget(model, env, deps.pluginDataDir);
    const userMessage = buildColdBlockMessage({
      idleMs,
      ctxTokens: tail.currentCtxTokens,
      budgetTokens,
      coldHighTokens: config.coldHighTokens,
      passWindowMs: config.passWindowMs,
      handoff
    });
    return {
      injectSteps: [{ errorMessage: { userMessage } }],
      terminationBehavior: "terminate"
    };
  }
  if (config.softReminders && tail.currentUserMediaCount > 0 && state.mediaEpoch !== tail.epochId) {
    state.mediaEpoch = tail.epochId;
    stateDirty = true;
  }
  if (stateDirty) {
    saveSessionState(guardRootDir, convId, state, now, config.stateTtlMs, config.gcIntervalMs, handoffsDir);
  }
  return {};
}
async function evaluateHookEvent(payload, deps = {}) {
  if (payload.hookEventName === "PostInvocation") {
    return evaluatePostInvocation(payload, deps);
  }
  return evaluatePreInvocation(payload, deps);
}
function readStdinSync() {
  try {
    return readFileSync5(0, "utf-8");
  } catch {
    return "";
  }
}
async function runCli() {
  try {
    const raw = readStdinSync();
    if (!raw.trim()) {
      process.stdout.write("{}");
      return;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      process.stdout.write("{}");
      return;
    }
    const out = await evaluateHookEvent(parsed);
    process.stdout.write(JSON.stringify(out));
  } catch {
    process.stdout.write("{}");
  }
}
function canonicalPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}
var isMainModule = typeof process !== "undefined" && typeof process.argv?.[1] === "string" && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url));
if (isMainModule) {
  void runCli();
}
export {
  evaluateHookEvent,
  evaluatePostInvocation,
  evaluatePreInvocation
};
