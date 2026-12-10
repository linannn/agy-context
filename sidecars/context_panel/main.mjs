// src/server/main.ts
import { createHash as createHash3 } from "node:crypto";
import { dirname as dirname8 } from "node:path";
import { fileURLToPath } from "node:url";
import { Response, SidecarApp } from "sidecar_sdk";

// src/server/staticAssets.ts
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
var WATCHED_STATIC_FILES = ["index.html", "styles.css", "app.js"];
function createStaticAssetStore(dir) {
  const cache = /* @__PURE__ */ new Map();
  const statSig2 = (file) => {
    try {
      const st = statSync(join(dir, file), { bigint: true });
      return `${st.ino}:${st.mtimeNs}:${st.size}`;
    } catch {
      return "";
    }
  };
  const read = (file) => {
    const sig = statSig2(file);
    const hit = cache.get(file);
    if (hit && hit.sig === sig && sig !== "") return hit.content;
    const content = readFileSync(join(dir, file), "utf-8");
    if (sig !== "") cache.set(file, { sig, content });
    return content;
  };
  const version = () => {
    const raw = WATCHED_STATIC_FILES.map((f) => statSig2(f)).join("|");
    if (raw === "||") return "";
    return createHash("sha1").update(raw).digest("hex").slice(0, 12);
  };
  const renderIndexHtml = () => {
    const html = read("index.html");
    const ver = version();
    if (!ver) return html;
    const metaTag = `<meta name="agy-asset-version" content="${ver}">`;
    let out = html.replace('href="/styles.css"', `href="/styles.css?v=${ver}"`).replace('src="/app.js"', `src="/app.js?v=${ver}"`);
    if (out.includes("</head>")) {
      out = out.replace("</head>", `  ${metaTag}
</head>`);
    }
    return out;
  };
  return { read, version, renderIndexHtml };
}

// src/server/conversationService.ts
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join as join2 } from "node:path";
var ID_RE = /^[0-9a-f-]{8,}$/i;
var META_TTL_MS = 5e3;
var META_FAIL_BACKOFF_MS = 15e3;
var META_CACHE_MAX = 2e3;
var LIST_TTL_MS = 1e4;
var MAX_LIST_PAGES = 15;
var MAX_CHILD_PAGES = 10;
var metaCache = /* @__PURE__ */ new Map();
var inFlightConv = /* @__PURE__ */ new Map();
var failedMetaAt = /* @__PURE__ */ new Map();
var topLevelIds = /* @__PURE__ */ new Set();
var listState = {
  fetchedAt: 0,
  inFlight: null,
  loaded: false,
  rpcFailed: false
};
function setMetaCache(id, meta) {
  metaCache.delete(id);
  metaCache.set(id, meta);
  if (metaCache.size > META_CACHE_MAX) {
    const oldest = metaCache.keys().next().value;
    if (oldest !== void 0) metaCache.delete(oldest);
  }
}
function safeReaddir(path) {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}
function findAppDataDirs() {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== "sidecar_data") continue;
      const appData = dirname(d);
      return existsSync(join2(appData, "brain")) ? [appData] : [];
    }
    return [];
  }
  const root = join2(homedir(), ".gemini");
  return safeReaddir(root).sort().map((name) => join2(root, name)).filter((c) => existsSync(join2(c, "brain")));
}
function parseMeta(raw) {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw;
  const id = typeof obj.id === "string" ? obj.id : "";
  if (!id || !ID_RE.test(id)) return null;
  const ann = obj.annotations && typeof obj.annotations === "object" ? obj.annotations : {};
  const st = obj.state && typeof obj.state === "object" ? obj.state : {};
  const md = obj.metadata && typeof obj.metadata === "object" ? obj.metadata : {};
  const renamed = typeof ann.title === "string" ? ann.title.trim() : "";
  const summary = typeof st.summary === "string" ? st.summary.trim() : "";
  const createMs = typeof md.createTime === "string" ? Date.parse(md.createTime) : 0;
  const updateMs = typeof st.updateTime === "string" ? Date.parse(st.updateTime) : 0;
  return {
    id,
    title: renamed || summary,
    summary,
    projectId: typeof md.projectId === "string" ? md.projectId : "",
    parentConversationId: typeof md.parentConversationId === "string" ? md.parentConversationId : "",
    rootConversationId: typeof md.rootConversationId === "string" ? md.rootConversationId : "",
    runState: typeof st.runState === "string" ? st.runState : "RUN_STATE_IDLE",
    archived: ann.archived === true,
    createTime: Number.isFinite(createMs) ? createMs : 0,
    updateTime: Number.isFinite(updateMs) ? updateMs : 0,
    fetchedAt: Date.now()
  };
}
async function callConversationService(method, body) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
  if (!addr) return null;
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3e3)
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json && typeof json === "object" ? json : null;
  } catch {
    return null;
  }
}
function refreshConversationMeta(convId, force = false) {
  if (!convId || !ID_RE.test(convId)) return Promise.resolve(null);
  const running = inFlightConv.get(convId);
  if (running) return running;
  if (!force) {
    const lastFail = failedMetaAt.get(convId);
    if (lastFail && Date.now() - lastFail < META_FAIL_BACKOFF_MS) {
      return Promise.resolve(metaCache.get(convId) || null);
    }
  }
  const req = callConversationService("GetConversation", { conversationId: convId }).then((res) => {
    const parsed = parseMeta(res);
    if (parsed) {
      failedMetaAt.delete(convId);
      const prev = metaCache.get(convId);
      const merged = {
        ...parsed,
        title: parsed.title || prev?.title || ""
      };
      setMetaCache(convId, merged);
      return merged;
    }
    failedMetaAt.set(convId, Date.now());
    if (failedMetaAt.size > META_CACHE_MAX) {
      const oldest = failedMetaAt.keys().next().value;
      if (oldest !== void 0) failedMetaAt.delete(oldest);
    }
    return metaCache.get(convId) || null;
  }).finally(() => {
    inFlightConv.delete(convId);
  });
  inFlightConv.set(convId, req);
  return req;
}
async function ensureConversationMeta(convId, timeoutMs = 800, force = false) {
  if (!convId || !ID_RE.test(convId)) return null;
  const hit = metaCache.get(convId);
  if (!force && hit && Date.now() - hit.fetchedAt < META_TTL_MS) return hit;
  const p = refreshConversationMeta(convId, force);
  let timer;
  try {
    return await Promise.race([
      p,
      new Promise((resolve2) => {
        timer = setTimeout(() => resolve2(metaCache.get(convId) || null), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== void 0) clearTimeout(timer);
  }
}
function refreshConversationList(force = false) {
  const now = Date.now();
  if (listState.inFlight) return listState.inFlight;
  const settled = listState.fetchedAt > 0 && !listState.rpcFailed;
  if (!force && settled && now - listState.fetchedAt < LIST_TTL_MS) return Promise.resolve();
  if (!force && !settled && now - listState.fetchedAt < 2e3) return Promise.resolve();
  const req = (async () => {
    let pageToken = "";
    const seenTokens = /* @__PURE__ */ new Set();
    const nextTopLevel = /* @__PURE__ */ new Set();
    const collectedMetas = [];
    let gotAnyPage = false;
    let completed = true;
    let rpcFailed = false;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const body = { pageSize: 100, includeArchived: true };
      if (pageToken) body.pageToken = pageToken;
      const res = await callConversationService("ListConversations", body);
      if (!res || !Array.isArray(res.conversations)) {
        completed = false;
        rpcFailed = true;
        break;
      }
      gotAnyPage = true;
      for (const item of res.conversations) {
        const parsed = parseMeta(item);
        if (!parsed) continue;
        if (!parsed.parentConversationId) nextTopLevel.add(parsed.id);
        collectedMetas.push(parsed);
      }
      const nextTok = typeof res.nextPageToken === "string" ? res.nextPageToken.trim() : "";
      if (!nextTok || res.conversations.length === 0) break;
      if (seenTokens.has(nextTok)) {
        completed = false;
        break;
      }
      if (page === MAX_LIST_PAGES - 1) {
        completed = false;
        break;
      }
      seenTokens.add(nextTok);
      pageToken = nextTok;
    }
    for (let idx = collectedMetas.length - 1; idx >= 0; idx--) {
      const parsed = collectedMetas[idx];
      const prev = metaCache.get(parsed.id);
      setMetaCache(parsed.id, {
        ...parsed,
        title: parsed.title || prev?.title || ""
      });
    }
    listState.fetchedAt = Date.now();
    listState.rpcFailed = rpcFailed;
    if (gotAnyPage) {
      if (completed) {
        listState.loaded = true;
        topLevelIds.clear();
      } else {
        listState.loaded = false;
      }
      for (const id of nextTopLevel) topLevelIds.add(id);
    } else if (rpcFailed) {
      listState.loaded = false;
    }
  })().finally(() => {
    listState.inFlight = null;
  });
  listState.inFlight = req;
  return req;
}
async function ensureConversationList(force = false, timeoutMs = 800) {
  const p = refreshConversationList(force);
  let timer;
  try {
    await Promise.race([
      p,
      new Promise((resolve2) => {
        timer = setTimeout(resolve2, timeoutMs);
      })
    ]);
  } finally {
    if (timer !== void 0) clearTimeout(timer);
  }
}
function peekCachedConvMeta(convId) {
  if (!convId || !ID_RE.test(convId)) return null;
  return metaCache.get(convId) || null;
}
function isTopLevelListLoaded() {
  return listState.loaded;
}
function isConversationListSettled() {
  return listState.fetchedAt > 0 && !listState.rpcFailed;
}
function isKnownTopLevelConversation(id) {
  return topLevelIds.has(id);
}
var CHILD_LIST_TTL_MS = 4e3;
var childListCache = /* @__PURE__ */ new Map();
var inFlightChildList = /* @__PURE__ */ new Map();
function listChildConversationsDetailed(parentId, force = false) {
  if (!parentId || !ID_RE.test(parentId)) return Promise.resolve({ items: [], failed: false });
  if (!process.env.ANTIGRAVITY_LS_ADDRESS) return Promise.resolve({ items: [], failed: false });
  const now = Date.now();
  const cached = childListCache.get(parentId);
  if (!force && cached && now - cached.fetchedAt < CHILD_LIST_TTL_MS) {
    return Promise.resolve({ items: cached.items, failed: false });
  }
  const pending = inFlightChildList.get(parentId);
  if (pending && !force) return pending;
  let req;
  req = (async () => {
    let pageToken = "";
    const seenTokens = /* @__PURE__ */ new Set();
    const out = [];
    const seenIds = /* @__PURE__ */ new Set();
    let failed = false;
    for (let page = 0; page < MAX_CHILD_PAGES; page++) {
      const body = {
        parentConversationId: parentId,
        pageSize: 100,
        includeArchived: true
      };
      if (pageToken) body.pageToken = pageToken;
      const res = await callConversationService("ListConversations", body);
      if (!res || !Array.isArray(res.conversations)) {
        failed = true;
        break;
      }
      for (const item of res.conversations) {
        const parsed = parseMeta(item);
        if (!parsed || parsed.id === parentId || parsed.parentConversationId !== parentId) continue;
        if (seenIds.has(parsed.id)) continue;
        seenIds.add(parsed.id);
        const prev = metaCache.get(parsed.id);
        const merged = {
          ...parsed,
          title: parsed.title || prev?.title || ""
        };
        setMetaCache(parsed.id, merged);
        out.push(merged);
      }
      const nextTok = typeof res.nextPageToken === "string" ? res.nextPageToken.trim() : "";
      if (!nextTok || seenTokens.has(nextTok) || res.conversations.length === 0) break;
      seenTokens.add(nextTok);
      pageToken = nextTok;
    }
    if (failed) {
      return { items: cached?.items || out, failed: true };
    }
    if (inFlightChildList.get(parentId) === req) {
      childListCache.set(parentId, { fetchedAt: Date.now(), items: out });
      if (childListCache.size > 60) {
        const first = childListCache.keys().next().value;
        if (first !== void 0) childListCache.delete(first);
      }
    }
    return { items: out, failed: false };
  })().finally(() => {
    if (inFlightChildList.get(parentId) === req) inFlightChildList.delete(parentId);
  });
  inFlightChildList.set(parentId, req);
  return req;
}
function getCachedConvMeta(convId, force = false) {
  if (!convId || !ID_RE.test(convId)) return null;
  const hit = metaCache.get(convId) || null;
  if (force || !hit || Date.now() - hit.fetchedAt >= META_TTL_MS) {
    void refreshConversationMeta(convId, force);
  }
  return hit;
}
function getAllCachedConvMeta() {
  refreshConversationList();
  return metaCache;
}

// src/server/fleet/index.ts
import { createHash as createHash2 } from "node:crypto";
import { statSync as statSync9 } from "node:fs";
import { join as join12 } from "node:path";

// src/shared/categories.ts
var CONTEXT_SPIKE_THRESHOLD = 25e3;
var RING_ORDER = [
  "system",
  "checkpoint",
  "user",
  "inject",
  "skill",
  "toolCalls",
  "thinking",
  "answers"
];
var COMPACT_THRESHOLD_RATIO = 0.8;
var COMPACT_HEADROOM_TOKENS = 65536;
function emptyBreakdown() {
  return {
    system: 0,
    checkpoint: 0,
    user: 0,
    inject: 0,
    skill: 0,
    assistant: 0,
    tool: 0
  };
}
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
function distributeInteger(total, weights) {
  const n = weights.length;
  const intTotal = Number.isFinite(total) && total > 0 ? Math.round(total) : 0;
  if (n === 0 || intTotal <= 0) return new Array(n).fill(0);
  const safeWeights = weights.map((w) => Number.isFinite(w) && w > 0 ? w : 0);
  let sumW = safeWeights.reduce((acc, w) => acc + w, 0);
  let effective;
  if (!Number.isFinite(sumW)) {
    const maxW = safeWeights.reduce((m, w) => w > m ? w : m, 0);
    effective = maxW > 0 ? safeWeights.map((w) => w / maxW) : new Array(n).fill(1);
    sumW = effective.reduce((acc, w) => acc + w, 0);
  } else if (sumW > 0) {
    effective = safeWeights;
  } else {
    effective = new Array(n).fill(1);
    sumW = n;
  }
  const floors = new Array(n);
  const remainders = new Array(n);
  let floorSum = 0;
  for (let i = 0; i < n; i++) {
    const exact = intTotal * (effective[i] / sumW);
    const fl = Math.floor(exact);
    floors[i] = fl;
    floorSum += fl;
    remainders[i] = { idx: i, frac: exact - fl };
  }
  const rem = intTotal - floorSum;
  remainders.sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let k = 0; k < rem && k < n; k++) {
    floors[remainders[k].idx] += 1;
  }
  return floors;
}
function memberHueOf(index, isRoot) {
  if (isRoot) return "var(--lc-brand)";
  const deg = Math.round(index * 137.508 % 360);
  return `hsl(${deg} 58% 52%)`;
}

// src/server/insights/index.ts
import { accessSync, constants, existsSync as existsSync7, mkdirSync as mkdirSync3, readFileSync as readFileSync6, statSync as statSync7 } from "node:fs";
import { rename as rename3, unlink as unlink3, writeFile as writeFile3 } from "node:fs/promises";
import { homedir as homedir5 } from "node:os";
import { dirname as dirname5, join as join9 } from "node:path";

// src/shared/format.ts
var timeFmt = new Intl.DateTimeFormat(void 0, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false
});
function toLocalDateKey(ts) {
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// src/server/compactionThresholds.ts
import { existsSync as existsSync3, mkdirSync as mkdirSync2, readFileSync as readFileSync3, statSync as statSync3 } from "node:fs";
import { rename as rename2, unlink as unlink2, writeFile as writeFile2 } from "node:fs/promises";
import { dirname as dirname3, join as join4 } from "node:path";

// src/shared/modelUtils.ts
var UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
var MAX_DISPLAY_BYTES = 512 * 1024;
function isUnsafeObjectKey(key) {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}
var COMPACTION_WINDOW_SUFFIX_RE = /-(1m|2m|128k|200k|256k|512k)$/;
var COMPACTION_EFFORT_SUFFIX_RE = /-(?:xhigh|high|medium|low|minimal)$/;
var EFFORT_OR_THINKING_SUFFIX_RE = /-(?:xhigh|high|medium|low|minimal|thinking)$/;
function stripEffortAndWindowKey(model) {
  const raw = String(model || "").trim().toLowerCase();
  if (!raw) return "";
  let base = raw;
  let windowSuffix = "";
  while (EFFORT_OR_THINKING_SUFFIX_RE.test(base)) {
    const stripped = base.replace(EFFORT_OR_THINKING_SUFFIX_RE, "");
    if (!stripped || stripped === base) break;
    base = stripped;
  }
  const winMatch = COMPACTION_WINDOW_SUFFIX_RE.exec(base);
  if (winMatch && base.length > winMatch[0].length) {
    windowSuffix = winMatch[0];
    base = base.slice(0, -windowSuffix.length);
  }
  while (EFFORT_OR_THINKING_SUFFIX_RE.test(base)) {
    const stripped = base.replace(EFFORT_OR_THINKING_SUFFIX_RE, "");
    if (!stripped || stripped === base) break;
    base = stripped;
  }
  return `${base}${windowSuffix}`;
}
function isSameModelEffortSwitch(prevModel, currModel) {
  const a = String(prevModel || "").trim().toLowerCase();
  const b = String(currModel || "").trim().toLowerCase();
  if (!a || !b || a === b) return false;
  const ka = stripEffortAndWindowKey(a);
  const kb = stripEffortAndWindowKey(b);
  return Boolean(ka) && ka === kb;
}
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
function shortModelName(model) {
  const raw = String(model || "").trim();
  if (!raw) return "Unknown";
  const low = raw.toLowerCase();
  if (low === "gemini-flash-worker-agy") return "Flash Worker";
  const orchMatch = low.match(/^gemini-pro-orchestrator(?:-([a-z0-9]+))?$/);
  if (orchMatch) {
    return orchMatch[1] ? `Pro ${orchMatch[1].charAt(0).toUpperCase() + orchMatch[1].slice(1)}` : "Pro Orchestrator";
  }
  const gemMatch = low.match(
    /^gemini-(?:\d+(?:\.\d+)?-)?([a-z]+)(?:-(xhigh|high|medium|low|minimal|lite))?(?:-1m)?$/
  );
  if (gemMatch) {
    const family = gemMatch[1].charAt(0).toUpperCase() + gemMatch[1].slice(1);
    return gemMatch[2] ? `${family} (${gemMatch[2]})` : family;
  }
  const claudeMatch = low.match(
    /^claude-(opus|sonnet|haiku)(?:-(\d+)(?:[.-](\d+))?)?(-thinking)?(?:-(xhigh|high|medium|low|minimal))?(?:-1m)?$/
  );
  if (claudeMatch) {
    const fam = claudeMatch[1].charAt(0).toUpperCase() + claudeMatch[1].slice(1);
    const ver = claudeMatch[2] ? ` ${claudeMatch[2]}${claudeMatch[3] ? `.${claudeMatch[3]}` : ""}` : "";
    const effort = claudeMatch[5] ? ` (${claudeMatch[5]})` : claudeMatch[4] ? " (thinking)" : "";
    return `Claude ${fam}${ver}${effort}`;
  }
  const gptMatch = low.match(
    /^gpt-(\d+(?:\.\d+)?)(?:-(codex|mini|nano|pro))?(?:-(xhigh|high|medium|low|minimal))?$/
  );
  if (gptMatch) {
    const sub = gptMatch[2] ? ` ${gptMatch[2].charAt(0).toUpperCase() + gptMatch[2].slice(1)}` : "";
    const effort = gptMatch[3] ? ` (${gptMatch[3]})` : "";
    return `GPT-${gptMatch[1]}${sub}${effort}`;
  }
  const genericEffort = raw.match(/^(.+?)-(xhigh|high|medium|low|minimal)$/i);
  if (genericEffort) {
    return `${genericEffort[1]} (${genericEffort[2].toLowerCase()})`;
  }
  return raw;
}

// src/server/cacheGuardConfig.ts
import { existsSync as existsSync2, mkdirSync, readFileSync as readFileSync2, statSync as statSync2 } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { homedir as homedir2 } from "node:os";
import { basename as basename2, dirname as dirname2, join as join3 } from "node:path";

// src/shared/cacheSurvival.ts
var CACHE_GUARD_PREFIX = "[Cache Guard]";
var CACHE_GUARD_MIN_IDLE_MINUTES = 5;
var CACHE_GUARD_MAX_IDLE_MINUTES = 60;
var CACHE_GUARD_DEFAULT_IDLE_MINUTES = 30;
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
var CACHE_SURVIVAL_MIN_PREV_CTX = 5e4;
var CACHE_SURVIVAL_ALIVE_RATIO = 0.2;
var CACHE_MISS_MIN_BASE_TOKENS = 1e4;
var CACHE_MISS_MIN_LOST_TOKENS = 1e4;
var CACHE_MISS_MAX_RETENTION = 0.6;
var CACHE_MISS_TTL_MS_GEMINI = 15 * 6e4;
var CACHE_MISS_TTL_MS_DEFAULT = 5 * 6e4;
var RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|ico|avif|tiff?)$/i;
function cacheTtlMsForFamily(family) {
  return family === "gemini" ? CACHE_MISS_TTL_MS_GEMINI : CACHE_MISS_TTL_MS_DEFAULT;
}
function isPromptRewind(prevTokens, currTokens) {
  return prevTokens > 0 && currTokens > 0 && currTokens < prevTokens - Math.max(5e3, prevTokens * 0.1);
}
function isRasterImagePath(filePath) {
  return typeof filePath === "string" && RASTER_IMAGE_EXT_RE.test(filePath.trim());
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
var CACHE_SURVIVAL_FAMILIES = ["gemini", "claude", "gpt", "other"];
var CACHE_SURVIVAL_FAMILY_LABEL = {
  gemini: "Gemini",
  claude: "Claude",
  gpt: "GPT",
  other: "\u5176\u4ED6"
};
function inferCacheSurvivalFamily(model) {
  const m = String(model || "").toLowerCase();
  if (m.includes("gemini")) return "gemini";
  if (m.includes("claude")) return "claude";
  if (m.includes("gpt") || /(?:^|[-_/])o[134](?:$|[-_.])/.test(m)) return "gpt";
  return "other";
}
function cacheSurvivalBucketForGapMs(gapMs) {
  if (!Number.isFinite(gapMs) || gapMs < 0) return null;
  const mins = gapMs / 6e4;
  for (const b of CACHE_SURVIVAL_BUCKETS) {
    if (b.maxMin === null || mins < b.maxMin) return b.key;
  }
  return ">60m";
}
function buildSurvivalBucketStats(countsByKey) {
  return CACHE_SURVIVAL_BUCKETS.map((def) => {
    const tuple = countsByKey && Object.prototype.hasOwnProperty.call(countsByKey, def.key) ? countsByKey[def.key] : void 0;
    const total = tuple ? tuple[0] : 0;
    const alive = tuple ? tuple[1] : 0;
    const zero = tuple ? tuple[2] : 0;
    return {
      key: def.key,
      label: def.label,
      minMin: def.minMin,
      maxMin: def.maxMin,
      total,
      alive,
      zero,
      aliveRate: total > 0 ? alive / total : 0
    };
  });
}

// src/server/cacheGuardConfig.ts
var CONFIG_FILENAME = "cache-guard.json";
var cachedSettings = null;
var loadedFromPath = null;
var loadedStatKey = null;
var writeSeq = 0;
var writeChain = Promise.resolve();
function resolveSharedPluginDataDir(env = process.env) {
  if (env.PLUGIN_DATA) return env.PLUGIN_DATA;
  const execDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDir) {
    let cur = execDir;
    const tail = [];
    while (cur !== dirname2(cur)) {
      const base = basename2(cur);
      if (base === "sidecar_data") {
        const appData = dirname2(cur);
        const pluginName = tail[tail.length - 1] || "agy-context";
        return join3(appData, "plugin_data", pluginName);
      }
      tail.push(base);
      cur = dirname2(cur);
    }
    return execDir;
  }
  return join3(homedir2(), ".gemini", "antigravity", "plugin_data", "agy-context");
}
function cacheGuardConfigPath(env = process.env) {
  return join3(resolveSharedPluginDataDir(env), CONFIG_FILENAME);
}
function readCacheGuardSettingsSync(configFilePath) {
  const p = configFilePath || cacheGuardConfigPath();
  if (!existsSync2(p)) return { ...DEFAULT_CACHE_GUARD_SETTINGS };
  try {
    const parsed = JSON.parse(readFileSync2(p, "utf-8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return sanitizeCacheGuardSettings(parsed, DEFAULT_CACHE_GUARD_SETTINGS);
    }
  } catch {
  }
  return { ...DEFAULT_CACHE_GUARD_SETTINGS };
}
function statSignature(p) {
  try {
    const st = statSync2(p, { bigint: true });
    return `${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
  } catch {
    return "missing";
  }
}
function loadSettings() {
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
async function writeConfigAtomically(path, payload) {
  mkdirSync(dirname2(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${++writeSeq}`;
  try {
    await writeFile(tmp, JSON.stringify(payload, null, 2), "utf-8");
    await rename(tmp, path);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
    }
    throw err;
  }
}
function getCacheGuardSettings() {
  return { ...loadSettings() };
}
function updateCacheGuardSettings(patch) {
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
    () => void 0,
    () => void 0
  );
  return run;
}

// src/server/compactionThresholds.ts
var STORE_FILENAME = "compaction-thresholds.v1.json";
var MAX_MODELS = 64;
var MAX_CONVS_PER_MODEL = 40;
var MAX_STEPS_PER_CONV = 20;
var SAVE_DEBOUNCE_MS = 150;
var STEP_KEY_RE = /^\d+$/;
var ANON_CONV_KEY = "__anon__";
var observedByModel = /* @__PURE__ */ new Map();
var loadedPath = null;
var historySeeded = false;
var saveTimer = null;
var pendingSavePath = null;
var writeInFlight = false;
var writePendingPath = null;
var writeSeq2 = 0;
var writePromise = null;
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
function serializeStore(store, seeded) {
  const models = /* @__PURE__ */ Object.create(null);
  for (const [modelKey, convMap] of store.entries()) {
    if (!modelKey || isUnsafeObjectKey(modelKey)) continue;
    const convObj = /* @__PURE__ */ Object.create(null);
    let convCount = 0;
    for (const [convId, stepMap] of convMap.entries()) {
      if (!convId || convId === ANON_CONV_KEY || isUnsafeObjectKey(convId)) continue;
      const stepObj = /* @__PURE__ */ Object.create(null);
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
    ...seeded ? { historySeeded: true } : {},
    models
  };
}
function compactionThresholdsPath(env = process.env, explicitPluginDataDir) {
  const baseDir = explicitPluginDataDir || resolveSharedPluginDataDir(env);
  return join4(baseDir, STORE_FILENAME);
}
function ensureSidecarStoreLoaded(env = process.env) {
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
  if (!existsSync3(p)) return;
  try {
    const loaded = parseDiskStoreStrict(readFileSync3(p, "utf-8"));
    if (!loaded) return;
    historySeeded = loaded.historySeeded;
    for (const [mk, cm] of loaded.store.entries()) {
      observedByModel.set(mk, cm);
    }
  } catch {
  }
}
function flushStoreNow(targetPath) {
  const p = targetPath || compactionThresholdsPath();
  if (loadedPath && p !== loadedPath) return;
  if (writeInFlight) {
    writePendingPath = p;
    return;
  }
  writeInFlight = true;
  writePendingPath = null;
  const tmp = `${p}.${process.pid}.${Date.now()}.${++writeSeq2}.tmp`;
  try {
    mkdirSync2(dirname3(p), { recursive: true, mode: 448 });
    const payload = JSON.stringify(serializeStore(observedByModel, historySeeded));
    const run = writeFile2(tmp, payload, { encoding: "utf-8", mode: 384 }).then(() => rename2(tmp, p)).catch(() => unlink2(tmp).catch(() => {
    })).finally(() => {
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
function schedulePersistStore(delayMs = SAVE_DEBOUNCE_MS) {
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
function recordCompactionObservation(model, conversationId, stepIndex, beforeTokens, contextWindow, options = {}) {
  const modelKey = normalizeCompactionModelKey(model);
  if (!modelKey || isUnsafeObjectKey(modelKey)) return false;
  if (!isValidAutoTokens(beforeTokens, contextWindow)) return false;
  if (!Number.isFinite(stepIndex) || stepIndex < 0) return false;
  ensureSidecarStoreLoaded();
  const trimmedConv = String(conversationId || "").trim();
  const convKey = trimmedConv && !isUnsafeObjectKey(trimmedConv) && trimmedConv.length <= 128 ? trimmedConv : ANON_CONV_KEY;
  const stepKey = String(Math.floor(stepIndex));
  const changed = addObservationToStore(observedByModel, modelKey, convKey, stepKey, beforeTokens);
  if (changed && options.persist && convKey !== ANON_CONV_KEY) {
    schedulePersistStore();
  }
  return changed;
}
function isCompactionHistorySeeded() {
  ensureSidecarStoreLoaded();
  return historySeeded;
}
function markCompactionHistorySeeded() {
  ensureSidecarStoreLoaded();
  if (historySeeded) return;
  historySeeded = true;
  schedulePersistStore();
}
function resolveCompactionThreshold(model, contextWindow, maxOutputTokens) {
  ensureSidecarStoreLoaded();
  return resolveFromStore(observedByModel, model, contextWindow, maxOutputTokens);
}

// src/server/transcript/io.ts
import { closeSync, fstatSync, openSync, readdirSync as readdirSync2, readSync, statSync as statSync4 } from "node:fs";
import { basename as basename3, join as join5 } from "node:path";
function statOf(path) {
  try {
    const st = statSync4(path);
    if (!st.isFile()) return { size: -1, mtime: 0, ino: 0 };
    return { size: st.size, mtime: st.mtimeMs, ino: st.ino };
  } catch {
    return { size: -1, mtime: 0, ino: 0 };
  }
}
function resolveTranscriptPath(appData, convId) {
  if (!appData || !convId || !ID_RE.test(convId)) return null;
  const logsDir = join5(appData, "brain", convId, ".system_generated", "logs");
  const fullPath = join5(logsDir, "transcript_full.jsonl");
  const compactPath = join5(logsDir, "transcript.jsonl");
  const fullStat = statOf(fullPath);
  if (fullStat.size >= 0) {
    return { path: fullPath, sourceFile: "transcript_full.jsonl", stat: fullStat };
  }
  const compactStat = statOf(compactPath);
  if (compactStat.size >= 0) {
    return { path: compactPath, sourceFile: "transcript.jsonl", stat: compactStat };
  }
  return null;
}
function unquote(val) {
  if (val == null) return "";
  if (typeof val !== "string") {
    if (typeof val === "object") return JSON.stringify(val);
    return String(val);
  }
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      return typeof parsed === "string" ? parsed : JSON.stringify(parsed);
    } catch {
      return val;
    }
  }
  return val;
}
function oneLine(s, maxLen = 110) {
  const raw = String(s || "");
  const cap = Math.max(maxLen * 8, 2048);
  const head = raw.length > cap ? raw.slice(0, cap) : raw;
  const out = head.replace(/`([^`]+)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\s+/g, " ").trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}\u2026` : out;
}
function parseToolCalls(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}
var RAW_TEXT_ARG_KEYS = /* @__PURE__ */ new Set([
  "Content",
  "CodeContent",
  "ReplacementContent",
  "TargetContent",
  "Target",
  "Replacement",
  "target",
  "replacement",
  "create",
  "CommandLine",
  "command",
  "Prompt",
  "Message",
  "Query",
  "Pattern",
  "pattern",
  "Script",
  "Input",
  "Summary",
  "Description",
  "SystemPrompt"
]);
function normalizeArgs(rawArgs) {
  let obj = rawArgs;
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        obj = JSON.parse(trimmed);
      } catch {
        obj = null;
      }
    } else {
      obj = null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return /* @__PURE__ */ Object.create(null);
  const out = /* @__PURE__ */ Object.create(null);
  for (const [k, v] of Object.entries(obj)) {
    if (isUnsafeObjectKey(k)) continue;
    if (typeof v === "string") {
      if (!RAW_TEXT_ARG_KEYS.has(k)) {
        const trimmed = v.trim();
        if (trimmed.startsWith("[") && trimmed.endsWith("]") || trimmed.startsWith("{") && trimmed.endsWith("}")) {
          try {
            out[k] = JSON.parse(trimmed);
            continue;
          } catch {
          }
        }
      }
      out[k] = unquote(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}
function describeToolCall(tc) {
  const name = tc?.name || "";
  if (!name) return "";
  const args = normalizeArgs(tc.args);
  if (name === "read_file" || name === "view_file" || name === "edit_file" || name === "write_file") {
    const filePath = String(args.Path || args.AbsolutePath || args.TargetFile || args.path || "");
    if (filePath) return `${name} ${basename3(filePath)}`;
  }
  if (name === "run_command") {
    const summary = args.toolSummary || args.toolAction;
    if (summary) return `run_command ${oneLine(summary, 52)}`;
    if (args.CommandLine) return `run_command ${oneLine(args.CommandLine, 48)}`;
  }
  if (name === "call_mcp_tool") {
    const srv = String(args.ServerName || "");
    const tool = String(args.ToolName || "");
    if (srv || tool) return `call_mcp_tool ${srv}${srv && tool ? "/" : ""}${tool}`;
  }
  if (name === "invoke_subagent") {
    const label = String(args.Role || args.TypeName || "");
    if (label) return `invoke_subagent ${oneLine(label, 48)}`;
  }
  if (name === "update_focus" && args.focus) {
    return `update_focus ${oneLine(args.focus, 52)}`;
  }
  if (name === "search_web" && args.query) {
    return `search_web ${oneLine(args.query, 48)}`;
  }
  if (name === "search_marketplace" && args.queries) {
    return `search_marketplace ${oneLine(Array.isArray(args.queries) ? args.queries.join(", ") : args.queries, 48)}`;
  }
  const fallbackSummary = args.toolSummary || args.toolAction;
  if (fallbackSummary) return `${name} ${oneLine(fallbackSummary, 48)}`;
  return name;
}
function extractUserPreview(content) {
  const text = String(content || "");
  const openMatch = /<USER_REQUEST>/i.exec(text);
  if (openMatch) {
    const start = openMatch.index + openMatch[0].length;
    const closeRe = /<\/USER_REQUEST>/gi;
    closeRe.lastIndex = start;
    const closeMatch = closeRe.exec(text);
    if (closeMatch) {
      return oneLine(text.slice(start, closeMatch.index), 240);
    }
  }
  return oneLine(text, 240);
}
var INCREMENTAL_SIG_BYTES = 256;
function parseTranscriptChunk(buf, options = {}) {
  const baseOffset = options.baseOffset ?? 0;
  let lineIndex = options.startLineIndex ?? 0;
  let maxSeenStepIndex = options.initialMaxStepIndex ?? -1;
  const committedSteps = [];
  const committedOffsets = [];
  let committedOffset = baseOffset;
  let committedLineIndex = lineIndex;
  let committedMaxStepIndex = maxSeenStepIndex;
  let trailingStep = null;
  let trailingOffset = null;
  let pos = baseOffset === 0 && buf.length >= 3 && buf[0] === 239 && buf[1] === 187 && buf[2] === 191 ? 3 : 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos);
    const hasNewline = nl !== -1;
    const lineEndPos = hasNewline ? nl : buf.length;
    let end = lineEndPos;
    if (end > pos && buf[end - 1] === 13) end--;
    if (end > pos) {
      const slice = buf.subarray(pos, end).toString("utf-8");
      if (slice.trim()) {
        try {
          const obj = JSON.parse(slice);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            const rec = obj;
            const stepIndex = typeof rec.step_index === "number" && Number.isFinite(rec.step_index) && rec.step_index >= 0 ? Math.floor(rec.step_index) : Math.max(lineIndex, maxSeenStepIndex + 1);
            if (stepIndex > maxSeenStepIndex) maxSeenStepIndex = stepIndex;
            const offsetEntry = {
              stepIndex,
              lineIndex,
              start: baseOffset + pos,
              length: end - pos
            };
            const stepRec = { obj: rec, offsetEntry };
            if (hasNewline) {
              committedSteps.push(stepRec);
              committedOffsets.push(offsetEntry);
            } else {
              trailingStep = stepRec;
              trailingOffset = offsetEntry;
            }
          }
        } catch {
        }
      }
    }
    if (hasNewline) {
      lineIndex++;
      committedLineIndex = lineIndex;
      committedMaxStepIndex = maxSeenStepIndex;
      committedOffset = baseOffset + nl + 1;
      pos = nl + 1;
    } else {
      break;
    }
  }
  return {
    committedSteps,
    committedOffsets,
    committedOffset,
    committedLineIndex,
    committedMaxStepIndex,
    trailingStep,
    trailingOffset
  };
}
function readBytesAt(fd, offset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}
function readTranscriptIncremental(transcriptPath, prev) {
  if (!transcriptPath) return null;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const fst = fstatSync(fd);
    if (!fst.isFile()) return null;
    const fileSize = fst.size;
    if (prev && prev.committedOffset > 0 && prev.ino === fst.ino && fileSize >= prev.size && (fileSize > prev.size || fst.mtimeMs === prev.mtime) && prev.headSig.length > 0 && prev.tailSig.length > 0) {
      const curHead = readBytesAt(fd, 0, prev.headSig.length);
      const headOk = curHead.length === prev.headSig.length && Buffer.compare(curHead, prev.headSig) === 0;
      const tailStart = prev.committedOffset - prev.tailSig.length;
      const curTail = headOk ? readBytesAt(fd, tailStart, prev.tailSig.length) : Buffer.alloc(0);
      const tailOk = headOk && curTail.length === prev.tailSig.length && Buffer.compare(curTail, prev.tailSig) === 0;
      if (tailOk) {
        const deltaLen = fileSize - prev.committedOffset;
        if (deltaLen === 0) {
          return {
            rawSteps: prev.committedSteps,
            offsets: prev.committedOffsets,
            state: prev,
            stat: { size: fileSize, mtime: fst.mtimeMs, ino: fst.ino },
            mode: "incremental",
            bytesRead: 0
          };
        }
        const deltaBuf = readBytesAt(fd, prev.committedOffset, deltaLen);
        if (deltaBuf.length === deltaLen) {
          const chunk2 = parseTranscriptChunk(deltaBuf, {
            baseOffset: prev.committedOffset,
            startLineIndex: prev.committedLineIndex,
            initialMaxStepIndex: prev.committedMaxStepIndex
          });
          const committedSteps = chunk2.committedSteps.length > 0 ? prev.committedSteps.concat(chunk2.committedSteps) : prev.committedSteps;
          const committedOffsets = chunk2.committedOffsets.length > 0 ? prev.committedOffsets.concat(chunk2.committedOffsets) : prev.committedOffsets;
          const deltaCommitted = chunk2.committedOffset - prev.committedOffset;
          let nextHeadSig = prev.headSig;
          if (prev.headSig.length < INCREMENTAL_SIG_BYTES && deltaCommitted > 0) {
            const need = Math.min(INCREMENTAL_SIG_BYTES - prev.headSig.length, deltaCommitted);
            nextHeadSig = Buffer.concat([prev.headSig, deltaBuf.subarray(0, need)]);
          }
          let nextTailSig = prev.tailSig;
          if (deltaCommitted > 0) {
            if (deltaCommitted >= INCREMENTAL_SIG_BYTES) {
              nextTailSig = Buffer.from(deltaBuf.subarray(deltaCommitted - INCREMENTAL_SIG_BYTES, deltaCommitted));
            } else {
              const combined = Buffer.concat([prev.tailSig, deltaBuf.subarray(0, deltaCommitted)]);
              nextTailSig = combined.length > INCREMENTAL_SIG_BYTES ? Buffer.from(combined.subarray(combined.length - INCREMENTAL_SIG_BYTES)) : combined;
            }
          }
          const state2 = {
            ino: fst.ino,
            size: prev.committedOffset + deltaBuf.length,
            mtime: fst.mtimeMs,
            committedOffset: chunk2.committedOffset,
            committedLineIndex: chunk2.committedLineIndex,
            committedMaxStepIndex: chunk2.committedMaxStepIndex,
            headSig: nextHeadSig,
            tailSig: nextTailSig,
            committedSteps,
            committedOffsets
          };
          const rawSteps2 = chunk2.trailingStep ? [...committedSteps, chunk2.trailingStep] : committedSteps;
          const offsets2 = chunk2.trailingOffset ? [...committedOffsets, chunk2.trailingOffset] : committedOffsets;
          return {
            rawSteps: rawSteps2,
            offsets: offsets2,
            state: state2,
            stat: { size: prev.committedOffset + deltaBuf.length, mtime: fst.mtimeMs, ino: fst.ino },
            mode: "incremental",
            bytesRead: deltaBuf.length
          };
        }
      }
    }
    const fullBuf = readBytesAt(fd, 0, fileSize);
    const chunk = parseTranscriptChunk(fullBuf);
    const sigLen = Math.min(INCREMENTAL_SIG_BYTES, chunk.committedOffset);
    const headSig = sigLen > 0 ? Buffer.from(fullBuf.subarray(0, sigLen)) : Buffer.alloc(0);
    const tailSig = sigLen > 0 ? Buffer.from(fullBuf.subarray(chunk.committedOffset - sigLen, chunk.committedOffset)) : Buffer.alloc(0);
    const state = {
      ino: fst.ino,
      size: fullBuf.length,
      mtime: fst.mtimeMs,
      committedOffset: chunk.committedOffset,
      committedLineIndex: chunk.committedLineIndex,
      committedMaxStepIndex: chunk.committedMaxStepIndex,
      headSig,
      tailSig,
      committedSteps: chunk.committedSteps,
      committedOffsets: chunk.committedOffsets
    };
    const rawSteps = chunk.trailingStep ? [...chunk.committedSteps, chunk.trailingStep] : chunk.committedSteps;
    const offsets = chunk.trailingOffset ? [...chunk.committedOffsets, chunk.trailingOffset] : chunk.committedOffsets;
    return {
      rawSteps,
      offsets,
      state,
      stat: { size: fullBuf.length, mtime: fst.mtimeMs, ino: fst.ino },
      mode: "full",
      bytesRead: fullBuf.length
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
function truncateString(str, maxBytes) {
  if (typeof str !== "string") return { value: str, truncated: false };
  if (str.length <= maxBytes) return { value: str, truncated: false };
  return {
    value: `${str.slice(0, maxBytes)}

... [Truncated at ${maxBytes} chars for display; full file on disk]`,
    truncated: true
  };
}
function truncateValue(val, maxBytes, state, unquoteStrings, depth = 0) {
  if (typeof val === "string") {
    const s = unquoteStrings ? unquote(val) : val;
    const res = truncateString(s, maxBytes);
    if (res.truncated) state.truncated = true;
    return res.value;
  }
  if (Array.isArray(val)) {
    if (depth >= 8) {
      state.truncated = true;
      return "[Truncated nested array]";
    }
    return val.map((item) => truncateValue(item, maxBytes, state, false, depth + 1));
  }
  if (val && typeof val === "object") {
    if (depth >= 8) {
      state.truncated = true;
      return "[Truncated nested object]";
    }
    const out = /* @__PURE__ */ Object.create(null);
    for (const [k, v] of Object.entries(val)) {
      if (isUnsafeObjectKey(k)) continue;
      out[k] = truncateValue(v, maxBytes, state, unquoteStrings && depth === 0, depth + 1);
    }
    return out;
  }
  return val;
}
function truncateArgsForDisplay(args, maxBytes = MAX_DISPLAY_BYTES) {
  const state = { truncated: false };
  const truncatedArgs = truncateValue(args, maxBytes, state, false, 0);
  return { args: truncatedArgs, truncated: state.truncated };
}
function readStepDetail(transcriptPath, offsetEntry, maxDisplayBytes = MAX_DISPLAY_BYTES) {
  if (!transcriptPath || !offsetEntry || offsetEntry.length <= 0) return null;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const buf = Buffer.allocUnsafe(offsetEntry.length);
    let bytesRead = 0;
    while (bytesRead < offsetEntry.length) {
      const n = readSync(fd, buf, bytesRead, offsetEntry.length - bytesRead, offsetEntry.start + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
    const slice = buf.subarray(0, bytesRead).toString("utf-8");
    const parsed = JSON.parse(slice);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const step = /* @__PURE__ */ Object.create(null);
    for (const [k, v] of Object.entries(parsed)) {
      if (!isUnsafeObjectKey(k)) step[k] = v;
    }
    const truncState = { truncated: false };
    for (const field of ["content", "thinking", "error"]) {
      if (typeof step[field] === "string") {
        const res = truncateString(step[field], maxDisplayBytes);
        step[field] = res.value;
        if (res.truncated) truncState.truncated = true;
      } else if (step[field] && typeof step[field] === "object") {
        step[field] = truncateValue(step[field], maxDisplayBytes, truncState, false, 0);
      }
    }
    const rawToolCalls = typeof step.tool_calls === "string" ? parseToolCalls(step.tool_calls) : step.tool_calls;
    if (Array.isArray(rawToolCalls)) {
      step.tool_calls = rawToolCalls.map((tc) => {
        if (!tc || typeof tc !== "object") return tc;
        const copy = { ...tc };
        if (copy.args && typeof copy.args === "object") {
          copy.args = truncateValue(copy.args, maxDisplayBytes, truncState, !Array.isArray(copy.args), 0);
        } else if (typeof copy.args === "string") {
          const res = truncateString(copy.args, maxDisplayBytes);
          copy.args = res.value;
          if (res.truncated) truncState.truncated = true;
        }
        return copy;
      });
    }
    if (Array.isArray(step.media)) {
      const mediaMax = Math.min(maxDisplayBytes, 4096);
      step.media = truncateValue(step.media, mediaMax, truncState, false, 0);
    }
    const handledKeys = /* @__PURE__ */ new Set(["content", "thinking", "error", "tool_calls", "media"]);
    for (const [k, v] of Object.entries(step)) {
      if (handledKeys.has(k)) continue;
      if (typeof v === "string" || v && typeof v === "object") {
        step[k] = truncateValue(v, maxDisplayBytes, truncState, false, 0);
      }
    }
    return { step, truncatedDisplay: truncState.truncated };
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
function peekConversationPromptSnippet(appData, convId) {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return "";
  let fd;
  try {
    fd = openSync(resolved.path, "r");
    const maxBytes = Math.min(resolved.stat.size, 65536);
    if (maxBytes <= 0) return "";
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    const text = buf.subarray(0, bytesRead).toString("utf-8").replace(/^\uFEFF/, "");
    const lines = text.split("\n");
    let scanned = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      scanned++;
      if (scanned > 32) break;
      try {
        const obj = JSON.parse(trimmed);
        if (obj?.type === "USER_INPUT") {
          return extractUserPreview(obj.content);
        }
      } catch {
      }
    }
    return "";
  } catch {
    return "";
  } finally {
    if (fd !== void 0) {
      try {
        closeSync(fd);
      } catch {
      }
    }
  }
}
var SUBAGENT_DISPATCH_MSG_RE = /\[Message\][^\n]*\bsender=(?:[0-9a-f-]{8,}|coordinator|swarm)/i;
var SUBAGENT_DISPATCH_SENDER_RE = /\[Message\][^\n]*?\bsender=(coordinator|swarm|[0-9a-f-]{8,})(?=[\s\]"'\\]|$)/i;
var TRUNCATED_USER_INPUT_RE = /"type"\s*:\s*"USER_INPUT"/;
var TRUNCATED_SYSTEM_MSG_RE = /"type"\s*:\s*"SYSTEM_MESSAGE"/;
function extractSubagentDispatchSender(text, selfId) {
  const m = SUBAGENT_DISPATCH_SENDER_RE.exec(text);
  if (!m) return "";
  const sender = m[1];
  if (!sender || /^(?:coordinator|swarm)$/i.test(sender) || !ID_RE.test(sender) || isUnsafeObjectKey(sender)) {
    return "";
  }
  if (selfId && sender === selfId) return "";
  return sender;
}
function peekConversationSubagentInfo(appData, convId) {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return { isSubagent: false, parentId: "" };
  let fd;
  try {
    fd = openSync(resolved.path, "r");
    const maxBytes = Math.min(resolved.stat.size, 131072);
    if (maxBytes <= 0) return { isSubagent: false, parentId: "" };
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    const truncated = bytesRead < resolved.stat.size;
    const text = buf.subarray(0, bytesRead).toString("utf-8").replace(/^\uFEFF/, "");
    const lines = text.split("\n");
    let scanned = 0;
    let sawSubagentDispatch = false;
    let parentId = "";
    for (let idx = 0; idx < lines.length; idx++) {
      const trimmed = lines[idx].trim();
      if (!trimmed) continue;
      scanned++;
      if (scanned > 32) break;
      try {
        const obj = JSON.parse(trimmed);
        if (obj?.type === "USER_INPUT") {
          return { isSubagent: false, parentId: "" };
        }
        if (obj?.type === "SYSTEM_MESSAGE" && typeof obj.content === "string" && SUBAGENT_DISPATCH_MSG_RE.test(obj.content)) {
          sawSubagentDispatch = true;
          if (!parentId) parentId = extractSubagentDispatchSender(obj.content, convId);
        }
      } catch {
        if (truncated && idx === lines.length - 1 && trimmed.startsWith("{")) {
          const headProbe = trimmed.slice(0, 512);
          if (TRUNCATED_USER_INPUT_RE.test(headProbe)) return { isSubagent: false, parentId: "" };
          if (TRUNCATED_SYSTEM_MSG_RE.test(headProbe) && SUBAGENT_DISPATCH_MSG_RE.test(trimmed)) {
            sawSubagentDispatch = true;
            if (!parentId) parentId = extractSubagentDispatchSender(trimmed, convId);
          }
        }
      }
    }
    return { isSubagent: sawSubagentDispatch, parentId: sawSubagentDispatch ? parentId : "" };
  } catch {
    return { isSubagent: false, parentId: "" };
  } finally {
    if (fd !== void 0) {
      try {
        closeSync(fd);
      } catch {
      }
    }
  }
}
var RECENT_DIR_CACHE_TTL_MS = 6e3;
var recentDirCache = null;
function invalidateConversationDirCache() {
  recentDirCache = null;
}
function listRecentConversations(appDataDirs, limit = 25) {
  const key = appDataDirs.join("|");
  const now = Date.now();
  if (recentDirCache && recentDirCache.key === key && now - recentDirCache.fetchedAt < RECENT_DIR_CACHE_TTL_MS) {
    return limit > 0 ? recentDirCache.entries.slice(0, limit) : recentDirCache.entries.slice();
  }
  const entries = [];
  const seen = /* @__PURE__ */ new Set();
  for (const appData of appDataDirs) {
    const brainDir = join5(appData, "brain");
    let ids = [];
    try {
      ids = readdirSync2(brainDir);
    } catch {
      continue;
    }
    for (const id of ids) {
      if (seen.has(id) || !ID_RE.test(id)) continue;
      const resolved = resolveTranscriptPath(appData, id);
      if (!resolved) continue;
      seen.add(id);
      entries.push({
        id,
        appData,
        mtime: resolved.stat.mtime,
        size: resolved.stat.size
      });
    }
  }
  entries.sort((a, b) => b.mtime - a.mtime);
  recentDirCache = { key, fetchedAt: now, entries };
  return limit > 0 ? entries.slice(0, limit) : entries.slice();
}

// src/server/workspaceConfig.ts
import { closeSync as closeSync2, existsSync as existsSync4, openSync as openSync2, readdirSync as readdirSync3, readFileSync as readFileSync4, readSync as readSync2, realpathSync, statSync as statSync5 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { basename as basename4, dirname as dirname4, isAbsolute, join as join6, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
var LOCAL_CONFIG_TTL_MS = 3e4;
var HOST_RULE_MAX_INLINE_BYTES = 24e3;
var HOST_RULES_AGGREGATE_BUDGET_TOKENS = 2e4;
var PROJECT_REGISTRY_MAX = 500;
var REPO_ROOT_MARKERS = [".git"];
var CONFIG_ROOT_MARKERS = [".agent", ".gemini", "AGENTS.md", "GEMINI.md"];
var PROJECT_WEAK_MARKERS = [
  "package.json",
  "pyproject.toml",
  "go.mod",
  "Cargo.toml",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts"
];
var ABS_PATH_RE = /(?:(?<![A-Za-z0-9._:-])|(?<=(?<!\\)\\[nrt]))(?:\/Users\/|\/home\/|\/workspace\/|\/Volumes\/)[^\s"'`<>|\\\n\r\t,;:?&#)\]}]+/g;
var IS_DARWIN = process.platform === "darwin";
var localConfigCache = /* @__PURE__ */ new Map();
var projectRegistry = /* @__PURE__ */ new Map();
var convWorkspaceCache = /* @__PURE__ */ new Map();
var skillCatalogCache = {
  builtAt: 0,
  data: /* @__PURE__ */ new Map()
};
function getLocalSkillCatalog() {
  const now = Date.now();
  if (skillCatalogCache.builtAt > 0 && now - skillCatalogCache.builtAt < LOCAL_CONFIG_TTL_MS) {
    return skillCatalogCache.data;
  }
  const catalog = /* @__PURE__ */ new Map();
  const home = homedir3();
  const dirs = [
    join6(home, ".gemini", "config", "skills"),
    join6(home, ".gemini", "antigravity", "builtin", "skills")
  ];
  for (const base of dirs) {
    const baseReal = resolveRealDir(base);
    if (!baseReal) continue;
    let names = [];
    try {
      names = readdirSync3(baseReal);
    } catch {
      continue;
    }
    for (const dir of names) {
      const p = join6(base, dir, "SKILL.md");
      let fd;
      try {
        const real = realpathSync(p);
        if (!isPathWithinRoot(real, baseReal) || !real.toLowerCase().endsWith(".md")) continue;
        const st = statSync5(real);
        if (!st.isFile() || st.size <= 0) continue;
        const readLen = Math.min(st.size, 4096);
        fd = openSync2(real, "r");
        const buf = Buffer.allocUnsafe(readLen);
        const bytesRead = readSync2(fd, buf, 0, readLen, 0);
        const text = buf.subarray(0, bytesRead).toString("utf-8").slice(0, 2048);
        const nameMatch = /^name:\s*(.+)$/m.exec(text);
        const descMatch = /^description:\s*(?:>-\s*\n\s*)?(.+)$/m.exec(text);
        const name = (nameMatch?.[1] || dir).trim().replace(/^['"]|['"]$/g, "");
        const description = (descMatch?.[1] || "").trim().replace(/^['"]|['"]$/g, "");
        if (!catalog.has(name)) {
          catalog.set(name, { name, description, path: p });
        }
        if (!catalog.has(dir)) {
          catalog.set(dir, { name, description, path: p });
        }
      } catch {
      } finally {
        if (fd !== void 0) {
          try {
            closeSync2(fd);
          } catch {
          }
        }
      }
    }
  }
  skillCatalogCache = { builtAt: now, data: catalog };
  return catalog;
}
function isUnderDir(path, prefix) {
  return path === prefix || path.startsWith(`${prefix}/`);
}
function isExcludedWorkspacePath(startDir, home, geminiDir) {
  if (!startDir || startDir === home || isUnderDir(startDir, geminiDir) || isUnderDir(startDir, "/tmp") || isUnderDir(startDir, "/private/tmp") || isUnderDir(startDir, "/var")) {
    return true;
  }
  if (IS_DARWIN && !isUnderDir(home, "/home") && (isUnderDir(startDir, "/home") || isUnderDir(startDir, "/net"))) {
    return true;
  }
  return false;
}
function isDirectorySafe(p) {
  try {
    return statSync5(p).isDirectory();
  } catch {
    return false;
  }
}
var MAX_GIT_POINTER_BYTES = 4096;
function readSmallTextFile(p) {
  try {
    const st = statSync5(p);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_GIT_POINTER_BYTES) return null;
    return readFileSync4(p, "utf8");
  } catch {
    return null;
  }
}
function resolveGitFileProjectRoot(root, home) {
  const dotGitText = readSmallTextFile(join6(root, ".git"));
  if (!dotGitText) return null;
  const match = dotGitText.match(/^\s*gitdir:\s*(.+?)\s*$/m);
  if (!match?.[1]) return null;
  const gitDir = resolve(root, match[1]);
  const commonRaw = readSmallTextFile(join6(gitDir, "commondir"))?.trim();
  if (commonRaw) {
    const commonDir = resolve(gitDir, commonRaw).replace(/\/+$/, "");
    if (basename4(commonDir) === ".git" && isDirectorySafe(commonDir)) {
      const mainRepo = dirname4(commonDir).replace(/\/+$/, "");
      if (mainRepo && mainRepo !== home && isDirectorySafe(mainRepo)) return mainRepo;
    }
  }
  return isDirectorySafe(gitDir) ? root : null;
}
function canonicalProjectPathFromWorkspaceRoot(rootPath) {
  const clean = rootPath.replace(/\/+$/, "");
  if (!clean) return "";
  if (isDirectorySafe(join6(clean, ".git"))) return clean;
  const home = homedir3().replace(/\/+$/, "");
  const gitFileRoot = resolveGitFileProjectRoot(clean, home);
  if (gitFileRoot) return gitFileRoot;
  const segs = clean.split("/");
  for (let wtIdx = segs.length - 2; wtIdx > 1; wtIdx--) {
    const seg = segs[wtIdx];
    if (seg !== ".worktrees" && seg !== "worktrees") continue;
    const repoPath = segs.slice(0, wtIdx).join("/");
    if (!repoPath || repoPath === home || !segs[wtIdx - 1]) continue;
    if (existsSync4(repoPath)) {
      if (!existsSync4(join6(repoPath, ".git"))) continue;
    } else if (seg !== ".worktrees") {
      continue;
    }
    return repoPath;
  }
  return clean;
}
var MAX_DIR_ASCEND_DEPTH = 24;
function registerProjectName(projectId, workspaceRoot, authoritative = false) {
  if (!projectId || !workspaceRoot) return;
  const canon = canonicalProjectPathFromWorkspaceRoot(workspaceRoot);
  const name = canon ? basename4(canon) || canon : "";
  if (!name) return;
  const prev = projectRegistry.get(projectId);
  const promotesToAncestorRoot = Boolean(prev?.path) && prev.path !== canon && isUnderDir(prev.path, canon);
  if (!prev || promotesToAncestorRoot || authoritative && !prev.authoritative) {
    projectRegistry.delete(projectId);
    projectRegistry.set(projectId, { name, path: canon, authoritative: authoritative || Boolean(prev?.authoritative) });
    if (projectRegistry.size > PROJECT_REGISTRY_MAX) {
      const oldest = projectRegistry.keys().next().value;
      if (oldest !== void 0) projectRegistry.delete(oldest);
    }
  }
}
function resolveProjectDisplay(projectId, workspaceRoot, authoritative = false) {
  const pid = (projectId || "").trim();
  const root = (workspaceRoot || "").trim();
  if (root) {
    const canon = canonicalProjectPathFromWorkspaceRoot(root);
    const name = canon ? basename4(canon) || canon : "";
    if (pid) registerProjectName(pid, canon || root, authoritative);
    if (name) return { id: pid || canon || root, name, path: canon || root };
  }
  if (pid) {
    const hit = projectRegistry.get(pid);
    if (hit) return { id: pid, name: hit.name, path: hit.path };
    if (!UUID_RE.test(pid)) return { id: pid, name: pid };
  }
  return { id: "__unlinked__", name: "\u672A\u5173\u8054\u5DE5\u4F5C\u533A" };
}
function inferWorkspaceRootsFromPaths(candidates) {
  const home = homedir3().replace(/\/+$/, "");
  const geminiDir = join6(home, ".gemini");
  const repoScore = /* @__PURE__ */ new Map();
  const configScore = /* @__PURE__ */ new Map();
  const weakScore = /* @__PURE__ */ new Map();
  const dirState = /* @__PURE__ */ new Map();
  const probeDir = (dir) => {
    const hit = dirState.get(dir);
    if (hit !== void 0) return hit;
    try {
      if (!statSync5(dir).isDirectory()) {
        dirState.set(dir, "none");
        return "none";
      }
    } catch {
      dirState.set(dir, "missing");
      return "missing";
    }
    if (REPO_ROOT_MARKERS.some((m) => existsSync4(join6(dir, m)))) {
      dirState.set(dir, "repo");
      return "repo";
    }
    if (CONFIG_ROOT_MARKERS.some((m) => existsSync4(join6(dir, m)))) {
      dirState.set(dir, "config");
      return "config";
    }
    if (PROJECT_WEAK_MARKERS.some((m) => existsSync4(join6(dir, m)))) {
      dirState.set(dir, "weak");
      return "weak";
    }
    dirState.set(dir, "none");
    return "none";
  };
  for (const rawDir of candidates) {
    const startDir = rawDir.replace(/\/+$/, "");
    if (isExcludedWorkspacePath(startDir, home, geminiDir)) continue;
    let cur = startDir;
    let foundRepo = false;
    let firstConfig = "";
    let firstWeak = "";
    for (let depth = 0; depth < MAX_DIR_ASCEND_DEPTH; depth++) {
      if (!cur || cur === "/" || cur === home || isExcludedWorkspacePath(cur, home, geminiDir)) break;
      const st = probeDir(cur);
      if (st === "repo") {
        repoScore.set(cur, (repoScore.get(cur) || 0) + 1);
        foundRepo = true;
        break;
      }
      if (!firstConfig && st === "config") {
        firstConfig = cur;
      }
      if (!firstWeak && st === "weak") {
        firstWeak = cur;
      }
      const parent = dirname4(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (!foundRepo) {
      if (firstConfig) {
        configScore.set(firstConfig, (configScore.get(firstConfig) || 0) + 1);
      } else if (firstWeak) {
        weakScore.set(firstWeak, (weakScore.get(firstWeak) || 0) + 1);
      }
    }
  }
  const chosen = repoScore.size > 0 ? repoScore : configScore.size > 0 ? configScore : weakScore;
  return [...chosen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([root]) => root);
}
function resolveFileOpDir(op, home, geminiDir) {
  if (op.kind === "search") {
    const norm = op.path.replace(/\/+$/, "");
    if (!isExcludedWorkspacePath(norm, home, geminiDir)) {
      try {
        if (statSync5(op.path).isDirectory()) return op.path;
      } catch {
      }
    }
  }
  return dirname4(op.path);
}
function collectWorkspaceDirs(fileOps, commands) {
  const home = homedir3().replace(/\/+$/, "");
  const geminiDir = join6(home, ".gemini");
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  const push = (dir) => {
    if (!dir || !isAbsolute(dir)) return;
    const norm = dir.replace(/\/+$/, "") || "/";
    if (isExcludedWorkspacePath(norm, home, geminiDir)) return;
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  for (const activeOnly of [true, false]) {
    for (let i = fileOps.length - 1; i >= 0 && out.length < 60; i--) {
      const op = fileOps[i];
      if (Boolean(op.inActiveWindow) !== activeOnly) continue;
      if (op.path && isAbsolute(op.path)) push(resolveFileOpDir(op, home, geminiDir));
    }
    for (let i = commands.length - 1; i >= 0 && out.length < 60; i--) {
      const cmd = commands[i];
      if (Boolean(cmd.inActiveWindow) !== activeOnly) continue;
      if (cmd.cwd && isAbsolute(cmd.cwd)) push(cmd.cwd);
    }
  }
  return out;
}
function inferWorkspaceRoots(fileOps, commands) {
  const home = homedir3().replace(/\/+$/, "");
  const geminiDir = join6(home, ".gemini");
  const candidates = [];
  for (const op of fileOps) {
    if (op.path && isAbsolute(op.path)) candidates.push(resolveFileOpDir(op, home, geminiDir));
  }
  for (const cmd of commands) {
    if (cmd.cwd && isAbsolute(cmd.cwd)) candidates.push(cmd.cwd);
  }
  return inferWorkspaceRootsFromPaths(candidates);
}
function peekWorkspaceRootFromResolved(convId, resolved, parsedRoot) {
  if (parsedRoot) {
    convWorkspaceCache.set(convId, { mtime: resolved.stat.mtime, size: resolved.stat.size, root: parsedRoot });
    if (convWorkspaceCache.size > 300) {
      const first = convWorkspaceCache.keys().next().value;
      if (first !== void 0) convWorkspaceCache.delete(first);
    }
    return parsedRoot;
  }
  const cached = convWorkspaceCache.get(convId);
  if (cached && cached.mtime === resolved.stat.mtime && cached.size === resolved.stat.size) {
    return cached.root;
  }
  let fd;
  try {
    fd = openSync2(resolved.path, "r");
    const maxBytes = Math.min(resolved.stat.size, 256 * 1024);
    if (maxBytes <= 0) return "";
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync2(fd, buf, 0, maxBytes, 0);
    const text = buf.subarray(0, bytesRead).toString("utf-8");
    const matches = text.match(ABS_PATH_RE);
    const home = homedir3().replace(/\/+$/, "");
    const geminiDir = join6(home, ".gemini");
    const candidates = [];
    const seen = /* @__PURE__ */ new Set();
    if (matches) {
      for (let i = 0; i < matches.length && candidates.length < 60; i++) {
        const cleaned = matches[i].replace(/[.,;:]+$/, "");
        if (!cleaned || isExcludedWorkspacePath(cleaned, home, geminiDir) || seen.has(cleaned)) continue;
        seen.add(cleaned);
        candidates.push(cleaned);
      }
    }
    const root = inferWorkspaceRootsFromPaths(candidates)[0] || "";
    convWorkspaceCache.set(convId, { mtime: resolved.stat.mtime, size: resolved.stat.size, root });
    if (convWorkspaceCache.size > 300) {
      const first = convWorkspaceCache.keys().next().value;
      if (first !== void 0) convWorkspaceCache.delete(first);
    }
    return root;
  } catch {
    return "";
  } finally {
    if (fd !== void 0) {
      try {
        closeSync2(fd);
      } catch {
      }
    }
  }
}
function resolveRealDir(dir) {
  try {
    const real = realpathSync(dir);
    return statSync5(real).isDirectory() ? real.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}
function isPathWithinRoot(realTarget, allowedRootReal) {
  if (!allowedRootReal) return false;
  return realTarget === allowedRootReal || realTarget.startsWith(`${allowedRootReal}/`);
}
function readCappedInlineText(realPath, fileSize, maxBytes) {
  if (fileSize <= 0 || maxBytes <= 0) return "";
  const readLen = Math.min(fileSize, maxBytes);
  let fd;
  try {
    fd = openSync2(realPath, "r");
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = readSync2(fd, buf, 0, readLen, 0);
    let slice = buf.subarray(0, bytesRead);
    if (fileSize > maxBytes) {
      const lastNl = slice.lastIndexOf(10);
      if (lastNl > 0) slice = slice.subarray(0, lastNl + 1);
    }
    return slice.toString("utf-8");
  } finally {
    if (fd !== void 0) {
      try {
        closeSync2(fd);
      } catch {
      }
    }
  }
}
function readUserPluginEnabledMap(home) {
  const out = /* @__PURE__ */ new Map();
  try {
    const raw = JSON.parse(readFileSync4(join6(home, ".gemini", "config", "config.json"), "utf-8"));
    if (!raw?.plugins || typeof raw.plugins !== "object" || Array.isArray(raw.plugins)) return out;
    for (const [dirName, entry] of Object.entries(raw.plugins)) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const enabled = entry.enabled;
        if (typeof enabled === "boolean") out.set(dirName, enabled);
      }
    }
  } catch {
  }
  return out;
}
function isPluginEnabled(dirName, pDirReal, userPluginEnabled) {
  const override = userPluginEnabled.get(dirName);
  if (override !== void 0) return override;
  try {
    const pj = JSON.parse(readFileSync4(join6(pDirReal, "plugin.json"), "utf-8"));
    return pj?.disabled !== true;
  } catch {
    return true;
  }
}
function getLocalConfigRef(workspaceRoots = [], force = false, activeDirs = [], cacheResult = true) {
  const cleanRoots = [...new Set(workspaceRoots.filter((r) => r && isAbsolute(r)).map((r) => r.replace(/\/+$/, "") || "/"))].sort();
  const cleanActiveDirs = [...new Set(activeDirs.filter((d) => d && isAbsolute(d)).map((d) => d.replace(/\/+$/, "") || "/"))].sort();
  const cacheKey = `${cleanRoots.join("|")}::${cleanActiveDirs.join("|")}`;
  const now = Date.now();
  const cached = localConfigCache.get(cacheKey);
  if (!force && cached && now - cached.builtAt < LOCAL_CONFIG_TTL_MS) {
    return cached.data;
  }
  const home = homedir3();
  const geminiReal = resolveRealDir(join6(home, ".gemini"));
  const ruleFiles = [];
  const skillFiles = [];
  const seenRealPaths = /* @__PURE__ */ new Set();
  const readStatEst = (p, scope, allowedRootReal, label, capInlineBytes) => {
    if (!allowedRootReal) return null;
    try {
      const real = realpathSync(p);
      if (!isPathWithinRoot(real, allowedRootReal) || !real.toLowerCase().endsWith(".md")) return null;
      const st = statSync5(real);
      if (!st.isFile()) return null;
      if (seenRealPaths.has(real)) return null;
      seenRealPaths.add(real);
      let estTokens;
      if (capInlineBytes && capInlineBytes > 0) {
        const text = readCappedInlineText(real, st.size, capInlineBytes);
        estTokens = text ? estimateTextTokens(text) : Math.ceil(Math.min(st.size, capInlineBytes) / 4);
      } else {
        const text = st.size <= MAX_DISPLAY_BYTES ? readFileSync4(real, "utf-8") : "";
        estTokens = text ? estimateTextTokens(text) : Math.ceil(st.size / 4);
      }
      let uri = null;
      try {
        uri = pathToFileURL(real).href;
      } catch {
        uri = null;
      }
      return { path: p, label: label || basename4(p), bytes: st.size, estTokens, mtimeMs: st.mtimeMs, scope, uri };
    } catch {
      return null;
    }
  };
  for (const p of [join6(home, ".gemini", "GEMINI.md"), join6(home, ".gemini", "AGENTS.md")]) {
    const info = readStatEst(p, "global", geminiReal, basename4(p), HOST_RULE_MAX_INLINE_BYTES);
    if (info) ruleFiles.push(info);
  }
  const globalRulesDir = join6(home, ".gemini", "config", "rules");
  try {
    for (const name of readdirSync3(globalRulesDir)) {
      if (!name.toLowerCase().endsWith(".md")) continue;
      const info = readStatEst(join6(globalRulesDir, name), "global", geminiReal, name, HOST_RULE_MAX_INLINE_BYTES);
      if (info) ruleFiles.push(info);
    }
  } catch {
  }
  const globalPluginsDir = join6(home, ".gemini", "config", "plugins");
  const userPluginEnabled = readUserPluginEnabledMap(home);
  try {
    for (const dir of readdirSync3(globalPluginsDir)) {
      const pDir = join6(globalPluginsDir, dir);
      const pDirReal = resolveRealDir(pDir);
      if (!pDirReal) continue;
      if (!isPluginEnabled(dir, pDirReal, userPluginEnabled)) continue;
      const rDir = join6(pDir, "rules");
      try {
        for (const name of readdirSync3(rDir)) {
          if (!name.toLowerCase().endsWith(".md")) continue;
          const info = readStatEst(join6(rDir, name), "plugin", pDirReal, `${dir}/rules/${name}`, HOST_RULE_MAX_INLINE_BYTES);
          if (info) ruleFiles.push(info);
        }
      } catch {
      }
    }
  } catch {
  }
  const scanWorkspaceRuleDir = (dirPath, wsReal, labelPrefix) => {
    for (const fname of ["AGENTS.md", "GEMINI.md"]) {
      const info = readStatEst(join6(dirPath, fname), "workspace", wsReal, `${labelPrefix}/${fname}`, HOST_RULE_MAX_INLINE_BYTES);
      if (info) ruleFiles.push(info);
    }
    for (const sub of [join6(dirPath, ".agent", "rules"), join6(dirPath, ".gemini", "rules")]) {
      try {
        for (const name of readdirSync3(sub)) {
          if (!name.toLowerCase().endsWith(".md")) continue;
          const info = readStatEst(join6(sub, name), "workspace", wsReal, `${labelPrefix}/${name}`, HOST_RULE_MAX_INLINE_BYTES);
          if (info) ruleFiles.push(info);
        }
      } catch {
      }
    }
  };
  for (const ws of cleanRoots) {
    const wsReal = resolveRealDir(ws);
    if (!wsReal) continue;
    const wsName = basename4(ws) || ws;
    scanWorkspaceRuleDir(ws, wsReal, wsName);
    const scannedSubDirs = /* @__PURE__ */ new Set([wsReal]);
    for (const activeDir of cleanActiveDirs) {
      let curReal = resolveRealDir(activeDir);
      let depth = 0;
      while (curReal && depth < MAX_DIR_ASCEND_DEPTH && curReal !== wsReal && isPathWithinRoot(curReal, wsReal)) {
        if (!scannedSubDirs.has(curReal)) {
          scannedSubDirs.add(curReal);
          const relDir = relative(wsReal, curReal).replace(/\\/g, "/");
          const labelPrefix = relDir ? `${wsName}/${relDir}` : wsName;
          scanWorkspaceRuleDir(curReal, wsReal, labelPrefix);
        }
        const parent = dirname4(curReal);
        if (parent === curReal) break;
        curReal = parent;
        depth++;
      }
    }
  }
  const globalSkillsDir = join6(home, ".gemini", "config", "skills");
  try {
    for (const name of readdirSync3(globalSkillsDir)) {
      const info = readStatEst(join6(globalSkillsDir, name, "SKILL.md"), "global", geminiReal, name);
      if (info) skillFiles.push(info);
    }
  } catch {
  }
  ruleFiles.sort((a, b) => b.estTokens - a.estTokens || a.label.localeCompare(b.label));
  const rawRulesEstTokens = ruleFiles.reduce((acc, f) => acc + f.estTokens, 0);
  const data = {
    ruleCount: ruleFiles.length,
    rulesEstTokens: Math.min(rawRulesEstTokens, HOST_RULES_AGGREGATE_BUDGET_TOKENS),
    skillCount: skillFiles.length,
    skillsEstTokens: skillFiles.reduce((acc, f) => acc + f.estTokens, 0),
    rules: ruleFiles.slice(0, 40),
    workspaceRoots: cleanRoots
  };
  if (cacheResult) {
    localConfigCache.set(cacheKey, { builtAt: now, data });
    if (localConfigCache.size > 16) {
      const first = localConfigCache.keys().next().value;
      if (first !== void 0) localConfigCache.delete(first);
    }
  }
  return data;
}
function loadRuleDetail(rulePath, workspaceRoots = [], activeDirs = []) {
  if (!rulePath || !isAbsolute(rulePath)) return null;
  let targetReal;
  try {
    targetReal = realpathSync(rulePath);
  } catch {
    return null;
  }
  if (!targetReal.toLowerCase().endsWith(".md")) return null;
  const ref = getLocalConfigRef(workspaceRoots, true, activeDirs, false);
  const matched = ref.rules.find((r) => {
    try {
      return realpathSync(r.path) === targetReal;
    } catch {
      return false;
    }
  });
  if (!matched) return null;
  const home = homedir3();
  const allowedRoots = [];
  if (matched.scope === "global") {
    const geminiReal = resolveRealDir(join6(home, ".gemini"));
    if (geminiReal) allowedRoots.push(geminiReal);
  } else if (matched.scope === "plugin") {
    const globalPluginsDir = join6(home, ".gemini", "config", "plugins");
    const ownerDirName = matched.label.split("/")[0];
    if (ownerDirName && ownerDirName !== "." && ownerDirName !== ".." && !ownerDirName.includes("/")) {
      const ownerPath = join6(globalPluginsDir, ownerDirName);
      if (isUnderDir(matched.path, ownerPath)) {
        const pReal = resolveRealDir(ownerPath);
        if (pReal && isPluginEnabled(ownerDirName, pReal, readUserPluginEnabledMap(home))) {
          allowedRoots.push(pReal);
        }
      }
    }
  } else {
    for (const ws of workspaceRoots) {
      if (ws && isAbsolute(ws)) {
        const wsReal = resolveRealDir(ws);
        if (wsReal) allowedRoots.push(wsReal);
      }
    }
  }
  if (!allowedRoots.some((root) => isPathWithinRoot(targetReal, root))) {
    return null;
  }
  try {
    const st = statSync5(targetReal);
    if (!st.isFile()) return null;
    const truncatedDisplay = st.size > MAX_DISPLAY_BYTES;
    const fd = openSync2(targetReal, "r");
    let content = "";
    try {
      const len = Math.min(st.size, MAX_DISPLAY_BYTES);
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = readSync2(fd, buf, 0, len, 0);
      content = buf.toString("utf-8", 0, bytesRead);
    } finally {
      closeSync2(fd);
    }
    return {
      found: true,
      path: matched.path,
      label: matched.label,
      scope: matched.scope,
      uri: matched.uri,
      bytes: st.size,
      estTokens: matched.estTokens,
      mtimeMs: st.mtimeMs,
      content,
      truncatedDisplay
    };
  } catch {
    return null;
  }
}

// src/server/commandParser.ts
var BASH_WRAPPERS = /* @__PURE__ */ new Set([
  "env",
  "sudo",
  "doas",
  "command",
  "exec",
  "time",
  "nohup",
  "nice",
  "stdbuf",
  "timeout",
  "caffeinate",
  "noglob",
  "nocorrect",
  "xargs"
]);
var WRAPPER_VALUE_FLAGS = {
  env: /* @__PURE__ */ new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  sudo: /* @__PURE__ */ new Set(["-u", "--user", "-g", "--group", "-p", "--prompt", "-C", "-D", "-h", "-r", "-t", "-U"]),
  timeout: /* @__PURE__ */ new Set(["-s", "--signal", "-k", "--kill-after"]),
  nice: /* @__PURE__ */ new Set(["-n", "--adjustment"]),
  time: /* @__PURE__ */ new Set(["-f", "--format", "-o", "--output"]),
  xargs: /* @__PURE__ */ new Set(["-a", "--arg-file", "-d", "--delimiter", "-E", "-I", "-L", "--max-lines", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars"]),
  stdbuf: /* @__PURE__ */ new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  exec: /* @__PURE__ */ new Set(["-a"])
};
var SHELL_KEYWORDS = /* @__PURE__ */ new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "in",
  "function",
  "select",
  "export",
  "local",
  "declare",
  "readonly",
  "set",
  "unset"
]);
function firstLineOf(cmd) {
  const trimmed = cmd.trim();
  const nl = trimmed.indexOf("\n");
  return (nl < 0 ? trimmed : trimmed.slice(0, nl)).trim();
}
function lineCountOf(text) {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") n++;
  }
  return text.endsWith("\n") ? Math.max(1, n - 1) : n;
}
function extractProgram(cmd) {
  let rest = cmd.trim();
  if (!rest) return "shell";
  const lines = rest.split("\n");
  let firstNonComment = "";
  let active = "";
  for (const l of lines) {
    const t = l.trim();
    if (!t || t.startsWith("#")) continue;
    if (!firstNonComment) firstNonComment = t;
    if (/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;|&]*)\s*(?:#.*)?$/.test(t) || /^(?:cd|export|set|unset|local|declare|readonly)\b(?![^;|&]*(?:&&|;|\|))/.test(t)) {
      continue;
    }
    active = t;
    break;
  }
  rest = (active || firstNonComment || rest).replace(/^[({]+\s*/, "");
  for (let guard = 0; guard < 8; guard++) {
    const cdMatch = /^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/.exec(rest);
    if (cdMatch) {
      rest = rest.slice(cdMatch[0].length).trim().replace(/^[({]+\s*/, "");
      continue;
    }
    const expMatch = /^export\s+[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|\S+)\s*(?:&&|;)\s*/.exec(rest);
    if (expMatch) {
      rest = rest.slice(expMatch[0].length).trim().replace(/^[({]+\s*/, "");
      continue;
    }
    break;
  }
  const tokens = [];
  let i = 0;
  while (i < rest.length && tokens.length < 16) {
    while (i < rest.length && /\s/.test(rest[i])) i++;
    if (i >= rest.length) break;
    if (rest[i] === "|" || rest[i] === ";" || rest[i] === "&" || rest[i] === "#") break;
    let tok = "";
    while (i < rest.length && !/[\s|;&]/.test(rest[i])) {
      const ch = rest[i];
      if (ch === '"') {
        i++;
        while (i < rest.length && rest[i] !== '"') {
          if (rest[i] === "\\" && i + 1 < rest.length) {
            tok += rest[i + 1];
            i += 2;
          } else {
            tok += rest[i];
            i++;
          }
        }
        if (i < rest.length && rest[i] === '"') i++;
      } else if (ch === "'") {
        const end = rest.indexOf("'", i + 1);
        if (end === -1) {
          tok += rest.slice(i + 1);
          i = rest.length;
        } else {
          tok += rest.slice(i + 1, end);
          i = end + 1;
        }
      } else {
        tok += ch;
        i++;
      }
    }
    if (tok) tokens.push(tok);
  }
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
  for (let guard = 0; guard < 5 && idx < tokens.length; guard++) {
    const raw = tokens[idx];
    const base = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
    if (!BASH_WRAPPERS.has(base)) break;
    idx++;
    const valFlags = WRAPPER_VALUE_FLAGS[base];
    while (idx < tokens.length) {
      const cur = tokens[idx];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cur)) {
        idx++;
        continue;
      }
      if (cur === "--") {
        idx++;
        break;
      }
      if (cur.startsWith("-")) {
        idx++;
        if (valFlags?.has(cur) && idx < tokens.length) idx++;
        continue;
      }
      if (base === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(cur)) {
        idx++;
        continue;
      }
      break;
    }
  }
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
  const head = idx < tokens.length ? tokens[idx] : "shell";
  let name = head.includes("/") ? head.slice(head.lastIndexOf("/") + 1) : head;
  name = name.replace(/^[({]+|[)}]+$/g, "");
  if (!name || SHELL_KEYWORDS.has(name)) return "shell";
  return name.slice(0, 36);
}
function parseToolTimingFromOutput(output) {
  if (!output) return null;
  const head = output.slice(0, 320);
  const cMatch = /Created At:\s*([^\r\n]+)/.exec(head);
  const eMatch = /Completed At:\s*([^\r\n]+)/.exec(head);
  if (!cMatch || !eMatch) return null;
  const startMs = Date.parse(cMatch[1].trim());
  const endMs = Date.parse(eMatch[1].trim());
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return { startMs, endMs, durationMs: Math.max(0, endMs - startMs) };
}
function extractCommandMetaHeader(output) {
  const outIdx = output.indexOf("\nCommand output:");
  return outIdx >= 0 ? output.slice(0, outIdx) : output;
}
function extractRunCommandExitCode(output, error) {
  const outIdx = output.indexOf("\nCommand output:");
  const header = outIdx >= 0 ? output.slice(0, outIdx) : output.split("\n", 6).join("\n");
  const hdrMatch = /^Command exited with code (\d+)\.?$/m.exec(header);
  if (hdrMatch) return Number(hdrMatch[1]);
  if (outIdx < 0) {
    let lastCode;
    const re = /^Command exited with code (\d+)\.?$/gm;
    let m;
    while ((m = re.exec(output)) !== null) {
      lastCode = Number(m[1]);
    }
    if (lastCode !== void 0) return lastCode;
  }
  const errMatch = /exit status (\d+)/i.exec(error);
  if (errMatch) return Number(errMatch[1]);
  const outErrMatch = /^exit status (\d+)\.?$/im.exec(header);
  return outErrMatch ? Number(outErrMatch[1]) : void 0;
}
function unwrapMcpFastArgs(toolName, args) {
  if (toolName === "call_mcp_tool" && typeof args.ToolName === "string") {
    const tn = args.ToolName;
    if (tn === "fast_run_checks" || tn === "run_checks") {
      let inner = args.Arguments;
      if (typeof inner === "string") {
        try {
          inner = JSON.parse(inner);
        } catch {
          inner = void 0;
        }
      }
      if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        return { effTool: "mcp_agy-fast_fast_run_checks", effArgs: inner };
      }
    }
  }
  return { effTool: toolName, effArgs: args };
}
function parseFastFailBadge(badge) {
  const upper = badge.trim().toUpperCase();
  if (upper === "PASS") return { status: "completed", exitCode: 0 };
  if (upper === "TIMEOUT") return { status: "killed", exitCode: void 0 };
  if (upper === "ERROR") return { status: "failed", exitCode: void 0 };
  if (upper.startsWith("FAIL")) {
    const exitM = /\bexit\s+(-?\d+)\b/i.exec(badge);
    if (exitM) {
      const code = Number.parseInt(exitM[1], 10);
      return { status: "failed", exitCode: Number.isFinite(code) ? code : void 0 };
    }
    if (/\bsignal\b/i.test(badge) || /\bSIG[A-Z0-9]+\b/.test(badge)) {
      return { status: "killed", exitCode: void 0 };
    }
    return { status: "failed", exitCode: void 0 };
  }
  return { status: "unknown", exitCode: void 0 };
}
function parseFastRunChecksOutput(output, expectedNames = []) {
  const byName = /* @__PURE__ */ new Map();
  const ordered = [];
  if (!output) return { byName, ordered, allPassedSummary: false };
  const expectedByLen = [...new Set(expectedNames.filter(Boolean))].sort((a, b) => b.length - a.length);
  const push = (entry) => {
    ordered.push(entry);
    const list = byName.get(entry.name);
    if (list) list.push(entry);
    else byName.set(entry.name, [entry]);
  };
  let allPassedSummary = false;
  let seenSummary = false;
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!seenSummary && ordered.length === 0 && line.startsWith("Checks:")) {
      seenSummary = true;
      const sumM = /^Checks:\s*(\d+)\/(\d+)\s+passed\b/i.exec(line);
      if (sumM && sumM[1] === sumM[2] && !/\bfailed\b|\bnot run\b/i.test(line)) {
        allPassedSummary = true;
      }
      continue;
    }
    const compactPassHead = /^- \[PASS\s+(\d+)ms\]\s+(.+)$/.exec(line);
    if (compactPassHead) {
      const dur = Number.parseInt(compactPassHead[1], 10);
      const rest = compactPassHead[2].trim();
      let name = "";
      for (const exp of expectedByLen) {
        if (rest === exp || rest.startsWith(`${exp} (\``) || rest.startsWith(`${exp}: `)) {
          name = exp;
          break;
        }
      }
      if (!name) {
        const cmdIdx = rest.indexOf(" (`");
        if (cmdIdx > 0) {
          name = rest.slice(0, cmdIdx).trim();
        } else {
          const colonIdx = rest.indexOf(": ");
          name = (colonIdx > 0 ? rest.slice(0, colonIdx) : rest).trim();
        }
      }
      if (name) {
        push({
          name,
          status: "completed",
          exitCode: 0,
          durationMs: Number.isFinite(dur) ? dur : void 0,
          hasStderr: false
        });
      }
      continue;
    }
    const compactFail = /^## \[(FAIL(?:\s*\([^)]*\))?|TIMEOUT|ERROR)\s+(\d+)ms\]\s+(.+)$/.exec(line);
    if (compactFail) {
      const parsed = parseFastFailBadge(compactFail[1]);
      const dur = Number.parseInt(compactFail[2], 10);
      push({
        name: compactFail[3].trim(),
        status: parsed.status,
        exitCode: parsed.exitCode,
        durationMs: Number.isFinite(dur) ? dur : void 0,
        hasStderr: parsed.status === "failed" || parsed.status === "killed"
      });
      continue;
    }
    const fullHeader = /^## \[(PASS|FAIL(?:\s*\([^)]*\))?|TIMEOUT|ERROR)\]\s+(.+?)\s+\((\d+)ms\)$/.exec(line);
    if (fullHeader) {
      const parsed = parseFastFailBadge(fullHeader[1]);
      const dur = Number.parseInt(fullHeader[3], 10);
      push({
        name: fullHeader[2].trim(),
        status: parsed.status,
        exitCode: parsed.exitCode,
        durationMs: Number.isFinite(dur) ? dur : void 0,
        hasStderr: parsed.status === "failed" || parsed.status === "killed"
      });
      continue;
    }
    const notRun = /^## \[NOT RUN\]\s+(.+)$/.exec(line);
    if (notRun) {
      push({
        name: notRun[1].trim(),
        status: "unknown",
        exitCode: void 0,
        durationMs: 0,
        hasStderr: false
      });
    }
  }
  return { byName, ordered, allPassedSummary };
}
function extractCommandRecords(input) {
  const {
    seq,
    turn,
    step,
    time,
    toolName,
    args,
    output,
    error,
    status,
    tokens,
    chars,
    inActiveWindow
  } = input;
  const timing = parseToolTimingFromOutput(output);
  const durationMs = timing ? timing.durationMs : 0;
  if (toolName === "run_command") {
    const cmd = String(args.CommandLine || args.command || "").trim();
    if (!cmd) return [];
    const summary = typeof args.toolSummary === "string" ? args.toolSummary.trim() : void 0;
    const metaHeader = extractCommandMetaHeader(output);
    const background = args.IsDaemon === true || /running (?:in the background|as a background task)/i.test(metaHeader);
    const bypassSandbox = args.BypassSandbox === true;
    const exitCode = extractRunCommandExitCode(output, error);
    const upperStatus = status.toUpperCase();
    const isCanceled = upperStatus === "CANCELED" || upperStatus === "CANCELLED" || upperStatus === "ABORTED";
    const isErr = upperStatus === "ERROR" || upperStatus === "FAILED" || isCanceled || Boolean(error) || exitCode !== void 0 && exitCode !== 0;
    const killed = isCanceled || (isErr || status !== "DONE") && (/\bkilled by signal\b|\bterminated by signal\b|\bsigkill\b|\bsigterm\b/i.test(`${metaHeader}
${error}`) || /\bterminated\b/i.test(error));
    const cmdStatus = killed ? "killed" : isErr ? "failed" : background && exitCode === void 0 ? "running" : "completed";
    return [
      {
        seq,
        turn,
        step,
        time,
        tool: toolName,
        cmd,
        firstLine: firstLineOf(cmd),
        program: extractProgram(cmd),
        summary,
        cwd: typeof args.Cwd === "string" ? args.Cwd : void 0,
        status: cmdStatus,
        exitCode: cmdStatus === "completed" && exitCode === void 0 ? 0 : exitCode,
        durationMs,
        background,
        bypassSandbox,
        lineCount: lineCountOf(cmd),
        tokens,
        chars,
        truncated: /\[\s*truncated|output truncated|truncated at \d+/i.test(output),
        hasStderr: /^[ \t]*(?:stderr:|error:)/im.test(output) || Boolean(error),
        inActiveWindow
      }
    ];
  }
  const { effTool, effArgs } = unwrapMcpFastArgs(toolName, args);
  if (effTool === "mcp_agy-fast_fast_run_checks" && Array.isArray(effArgs.commands)) {
    const list = effArgs.commands;
    const validCount = Math.max(1, list.filter((it) => typeof it?.command === "string" && it.command.trim()).length);
    const perTok = Math.round(tokens / validCount);
    const perDur = Math.round(durationMs / validCount);
    const upperStatus = status.toUpperCase();
    const isCanceled = upperStatus === "CANCELED" || upperStatus === "CANCELLED" || upperStatus === "ABORTED";
    const outerErr = upperStatus === "ERROR" || upperStatus === "FAILED" || isCanceled || Boolean(error);
    const expectedNames = list.map((item, idx) => {
      const cmd = typeof item?.command === "string" ? item.command.trim() : "";
      if (!cmd) return "";
      const explicitName = typeof item.name === "string" ? item.name.trim() : "";
      return explicitName || `check-${idx + 1}`;
    }).filter(Boolean);
    const parsedBatch = parseFastRunChecksOutput(output, expectedNames);
    const consumed = /* @__PURE__ */ new Set();
    const takeOutcome = (expectedName) => {
      const bucket = parsedBatch.byName.get(expectedName);
      if (bucket) {
        while (bucket.length > 0) {
          const cand = bucket.shift();
          if (!consumed.has(cand)) {
            consumed.add(cand);
            return cand;
          }
        }
      }
      for (const cand of parsedBatch.ordered) {
        if (consumed.has(cand)) continue;
        if (cand.name.length > 3 && cand.name.endsWith("...") && expectedName.startsWith(cand.name.slice(0, -3))) {
          consumed.add(cand);
          return cand;
        }
      }
      return void 0;
    };
    const out = [];
    for (let idx = 0; idx < list.length; idx++) {
      const item = list[idx];
      const cmd = typeof item?.command === "string" ? item.command.trim() : "";
      if (!cmd) continue;
      const explicitName = typeof item.name === "string" ? item.name.trim() : "";
      const expectedName = explicitName || `check-${idx + 1}`;
      const matched = takeOutcome(expectedName);
      let cmdStatus;
      let cmdExitCode;
      let cmdDur;
      let cmdHasStderr;
      if (matched) {
        cmdStatus = matched.status;
        cmdExitCode = matched.exitCode;
        cmdDur = matched.durationMs !== void 0 ? matched.durationMs : perDur;
        cmdHasStderr = matched.hasStderr;
      } else if (outerErr) {
        cmdStatus = isCanceled ? "killed" : "failed";
        cmdExitCode = void 0;
        cmdDur = perDur;
        cmdHasStderr = !isCanceled || Boolean(error);
      } else if (parsedBatch.allPassedSummary) {
        cmdStatus = "completed";
        cmdExitCode = 0;
        cmdDur = perDur;
        cmdHasStderr = false;
      } else {
        cmdStatus = "unknown";
        cmdExitCode = void 0;
        cmdDur = perDur;
        cmdHasStderr = false;
      }
      out.push({
        seq,
        turn,
        step,
        time,
        tool: "fast_run_checks",
        cmd,
        firstLine: firstLineOf(cmd),
        program: extractProgram(cmd),
        summary: explicitName || void 0,
        cwd: typeof item.cwd === "string" ? item.cwd : typeof effArgs.cwd === "string" ? effArgs.cwd : void 0,
        status: cmdStatus,
        exitCode: cmdExitCode,
        durationMs: cmdDur,
        background: false,
        bypassSandbox: false,
        lineCount: lineCountOf(cmd),
        tokens: perTok,
        chars: Math.round(chars / validCount),
        truncated: /\[\s*truncated|output truncated|truncated at \d+/i.test(output),
        hasStderr: cmdHasStderr,
        inActiveWindow
      });
    }
    return out;
  }
  return [];
}

// src/server/transcript/steps.ts
var SKILL_PATH_RE = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/;
var TOOL_OUTPUT_TS_HEADER_RE = /^(?:\s*(?:Created|Completed)\s+At:\s*\d{4}-\d{2}-\d{2}[T\s][^\r\n]*(?:\r?\n|$))+/;
var ERROR_STEP_STATUSES = /* @__PURE__ */ new Set(["ERROR", "FAILED"]);
var CANCELED_STEP_STATUSES = /* @__PURE__ */ new Set(["CANCELED", "CANCELLED", "ABORTED"]);
function isErrorStatus(status) {
  return ERROR_STEP_STATUSES.has(status.toUpperCase());
}
function isCanceledStatus(status) {
  return CANCELED_STEP_STATUSES.has(status.toUpperCase());
}
function isNonSuccessStatus(status) {
  return isErrorStatus(status) || isCanceledStatus(status);
}
function safeNonNegInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
function stripToolOutputTimestampHeader(text) {
  if (!text) return "";
  const stripped = text.replace(TOOL_OUTPUT_TS_HEADER_RE, "").trimStart();
  return stripped || text;
}
function stepDisplayTokens(st) {
  return st.pendingInNextPrompt ? st.estTokens : st.tokens;
}
function normalizeTranscriptSteps(rawStepsInput, matchedToolOut) {
  const steps = [];
  let pendingCalls = [];
  let pendingIdx = 0;
  let currentTurn = 0;
  let maxSeenStepIndex = -1;
  for (let i = 0; i < rawStepsInput.length; i++) {
    const entry = rawStepsInput[i];
    const isWrapped = "obj" in entry && entry.obj && typeof entry.obj === "object" && "offsetEntry" in entry;
    const raw = isWrapped ? entry.obj : entry;
    const validStepIdx = typeof raw.step_index === "number" && Number.isFinite(raw.step_index) && raw.step_index >= 0 ? Math.floor(raw.step_index) : null;
    const offsetEntry = isWrapped ? entry.offsetEntry : {
      stepIndex: validStepIdx ?? Math.max(i, maxSeenStepIndex + 1),
      lineIndex: i,
      start: 0,
      length: 0
    };
    const type = typeof raw.type === "string" ? raw.type : "";
    const source = typeof raw.source === "string" ? raw.source : "";
    const status = typeof raw.status === "string" ? raw.status : "";
    const createdAt = typeof raw.created_at === "string" ? raw.created_at : "";
    const parsedTime = createdAt ? Date.parse(createdAt) : 0;
    const time = Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : 0;
    const stepIndex = validStepIdx ?? offsetEntry.stepIndex;
    if (stepIndex > maxSeenStepIndex) maxSeenStepIndex = stepIndex;
    if (type === "USER_INPUT") {
      currentTurn++;
    }
    const turn = Math.max(1, currentTurn);
    let calls = [];
    let matchedTool = null;
    let label = type;
    let preview = "";
    let cat = "inject";
    let skillName = "";
    let mcpServer = "";
    let form = "";
    let assistantKind;
    let isSubagentDispatch = false;
    const contentStr = typeof raw.content === "string" ? raw.content : "";
    const thinkingStr = typeof raw.thinking === "string" ? raw.thinking : "";
    const errorStr = typeof raw.error === "string" ? raw.error : "";
    let rawThinkingTokens = 0;
    let rawAnswerTokens = 0;
    let rawCallTokens = 0;
    const mediaCount = Array.isArray(raw.media) ? raw.media.length : 0;
    const mediaTokens = mediaCount * 258;
    if (type === "USER_INPUT") {
      pendingCalls = [];
      pendingIdx = 0;
      cat = "user";
      label = "User Message";
      preview = extractUserPreview(contentStr);
    } else if (type === "PLANNER_RESPONSE") {
      cat = "assistant";
      calls = parseToolCalls(raw.tool_calls).map((tc) => ({
        name: String(tc?.name || ""),
        args: normalizeArgs(tc?.args),
        label: describeToolCall(tc)
      }));
      pendingCalls = calls;
      pendingIdx = 0;
      rawThinkingTokens = estimateTextTokens(thinkingStr);
      rawAnswerTokens = estimateTextTokens(contentStr);
      rawCallTokens = calls.length > 0 ? estimateTextTokens(JSON.stringify(calls)) : 0;
      assistantKind = calls.length > 0 ? "tool" : rawAnswerTokens > 0 ? "answer" : "thinking";
      const toolSummary = calls.length > 0 ? `${calls.length} tool${calls.length > 1 ? "s" : ""} (${calls.slice(0, 3).map((c) => c.name).join(", ")}${calls.length > 3 ? ", \u2026" : ""})` : "Final Reply";
      label = `Model \xB7 ${toolSummary}`;
      preview = oneLine(contentStr || thinkingStr || calls.map((c) => c.label).join(" \xB7 "), 240);
    } else if (type === "GENERIC") {
      if (pendingIdx < pendingCalls.length) {
        matchedTool = pendingCalls[pendingIdx++];
        if (matchedToolOut) {
          const { args: dispArgs, truncated } = truncateArgsForDisplay(matchedTool.args);
          matchedToolOut.set(stepIndex, {
            name: matchedTool.name,
            label: matchedTool.label,
            args: dispArgs,
            truncated
          });
        }
      }
      cat = "tool";
      const tName = matchedTool?.name || "";
      const tArgs = matchedTool?.args || {};
      const stepFailed = isNonSuccessStatus(status) || Boolean(errorStr);
      if (!stepFailed && (tName === "read_file" || tName === "view_file")) {
        const fPath = String(tArgs.Path || tArgs.AbsolutePath || tArgs.TargetFile || tArgs.path || "");
        const skillMatch = fPath.match(SKILL_PATH_RE);
        if (skillMatch) {
          cat = "skill";
          skillName = skillMatch[1];
        }
      }
      if (tName === "call_mcp_tool") {
        mcpServer = String(tArgs.ServerName || "mcp");
      } else if (tName.startsWith("mcp_")) {
        const parts = tName.slice(4).split("_");
        mcpServer = parts[0] || "mcp";
      }
      label = skillName ? `skill:${skillName}` : matchedTool ? matchedTool.label : "Tool Result";
      preview = oneLine(stripToolOutputTimestampHeader(errorStr || contentStr), 240);
    } else if (type === "CHECKPOINT") {
      if (!isNonSuccessStatus(status) && !errorStr) {
        pendingCalls = [];
        pendingIdx = 0;
        cat = "checkpoint";
        label = "Compaction Checkpoint";
        preview = oneLine(contentStr, 240);
      } else {
        cat = "inject";
        form = "error";
        label = "Failed Checkpoint";
        preview = oneLine(errorStr || contentStr, 240);
      }
    } else if (type === "EPHEMERAL_MESSAGE") {
      cat = "inject";
      form = "ephemeral";
      label = source ? `Injected \xB7 ${source}` : "Ephemeral Injection";
      preview = oneLine(contentStr, 240);
    } else if (type === "SYSTEM_MESSAGE") {
      cat = "inject";
      form = /subagent|task id/i.test(contentStr) ? "runtime-notice" : "system-message";
      label = "System Notification";
      preview = oneLine(contentStr, 240);
      isSubagentDispatch = SUBAGENT_DISPATCH_MSG_RE.test(contentStr);
    } else if (type === "ERROR_MESSAGE") {
      const isCacheGuardNotice2 = source === "SYSTEM_SDK" && (errorStr || contentStr).trimStart().startsWith(CACHE_GUARD_PREFIX);
      cat = "inject";
      form = isCacheGuardNotice2 ? "runtime-notice" : "error";
      label = isCacheGuardNotice2 ? "Cache Guard" : "Error Message";
      preview = oneLine(errorStr || contentStr, 240);
    } else {
      cat = "inject";
      form = type.toLowerCase() || "context";
      preview = oneLine(contentStr || errorStr, 240);
    }
    const inputTokens = safeNonNegInt(raw.input_tokens);
    const cacheReadTokens = safeNonNegInt(raw.cache_read_tokens);
    const outputTokens = safeNonNegInt(raw.output_tokens);
    const promptTokens = type === "PLANNER_RESPONSE" ? inputTokens + cacheReadTokens : 0;
    let estTokens = 0;
    const isCacheGuardNotice = type === "ERROR_MESSAGE" && source === "SYSTEM_SDK" && (errorStr || contentStr).trimStart().startsWith(CACHE_GUARD_PREFIX);
    if (type === "PLANNER_RESPONSE") {
      estTokens = rawAnswerTokens + rawCallTokens + mediaTokens;
      if (estTokens === 0 && outputTokens > 0) estTokens = 1;
    } else if (isCacheGuardNotice) {
      estTokens = 0;
    } else if (type === "ERROR_MESSAGE") {
      estTokens = estimateTextTokens(errorStr || contentStr) + mediaTokens;
    } else {
      estTokens = estimateTextTokens(contentStr) + estimateTextTokens(errorStr) + mediaTokens;
    }
    const chars = contentStr.length + errorStr.length;
    const toolTiming = type === "GENERIC" ? parseToolTimingFromOutput(contentStr) : null;
    steps.push({
      idx: i,
      stepIndex,
      lineIndex: offsetEntry.lineIndex,
      type,
      source,
      status,
      createdAt,
      time,
      turn,
      model: typeof raw.model === "string" ? raw.model : "",
      inputTokens,
      cacheReadTokens,
      outputTokens,
      promptTokens,
      estTokens,
      rawThinkingTokens,
      rawAnswerTokens,
      rawCallTokens,
      chars,
      mediaCount,
      hasThinking: thinkingStr.length > 0,
      hasError: isCacheGuardNotice ? false : isErrorStatus(status) || type === "ERROR_MESSAGE" || Boolean(errorStr),
      ...isCacheGuardNotice ? { excludeFromPrompt: true } : {},
      ...isSubagentDispatch ? { isSubagentDispatch: true } : {},
      cat,
      label,
      toolName: matchedTool ? matchedTool.name : "",
      skillName,
      mcpServer,
      form,
      matchedTool,
      calls,
      assistantKind,
      preview,
      tokens: 0,
      pendingInNextPrompt: false,
      inActiveWindow: false,
      rawContent: type === "CHECKPOINT" || type === "GENERIC" ? contentStr : "",
      rawError: errorStr,
      toolTiming
    });
  }
  return steps;
}
function buildSurfaceNodes(steps) {
  const nodes = steps.map((s) => ({
    seq: s.stepIndex,
    lineIndex: s.lineIndex,
    type: s.type,
    cat: s.cat,
    status: s.status,
    time: s.time,
    createdAt: s.createdAt,
    turn: s.turn,
    inActiveWindow: s.inActiveWindow,
    ...s.gone !== void 0 ? { gone: s.gone } : {},
    ...s.pendingInNextPrompt ? { pending: true } : {},
    ...s.excludeFromPrompt ? { excludeFromPrompt: true } : {},
    tokens: s.tokens,
    estTokens: s.estTokens,
    chars: s.chars,
    label: s.label,
    preview: s.preview,
    ...s.toolName ? { tool: s.toolName } : {},
    ...s.skillName ? { skill: s.skillName } : {},
    ...s.mcpServer ? { mcpServer: s.mcpServer } : {},
    ...s.form ? { form: s.form } : {},
    ...s.calls.length > 0 ? { calls: s.calls.map((c) => c.name), callCount: s.calls.length } : {},
    ...s.assistantKind ? { assistantKind: s.assistantKind } : {},
    ...s.rawThinkingTokens > 0 ? { reasoningTokens: s.rawThinkingTokens } : {},
    ...s.rawAnswerTokens > 0 ? { answerTokens: s.rawAnswerTokens } : {},
    ...s.rawCallTokens > 0 ? { callTokens: s.rawCallTokens } : {},
    ...s.hasThinking ? { hasThinking: true } : {},
    ...s.hasError ? { hasError: true } : {},
    ...s.mediaCount > 0 ? { mediaCount: s.mediaCount } : {},
    ...s.model ? { model: s.model } : {},
    ...s.promptTokens > 0 ? {
      promptTokens: s.promptTokens,
      inputTokens: s.inputTokens,
      cacheReadTokens: s.cacheReadTokens,
      outputTokens: s.outputTokens
    } : {}
  }));
  return nodes;
}
function computeStepTimeBounds(steps) {
  let minTime = Infinity;
  let maxTime = 0;
  for (const s of steps) {
    if (s.time > 0) {
      if (s.time < minTime) minTime = s.time;
      if (s.time > maxTime) maxTime = s.time;
    }
    if (s.toolTiming) {
      if (s.toolTiming.startMs > 0 && s.toolTiming.startMs < minTime) minTime = s.toolTiming.startMs;
      if (s.toolTiming.endMs > maxTime) maxTime = s.toolTiming.endMs;
    }
  }
  const firstTime = Number.isFinite(minTime) ? minTime : 0;
  const lastTime = maxTime > 0 ? maxTime : firstTime;
  return { firstTime, lastTime };
}

// src/server/transcript/timeline.ts
var IDLE_GAP_MS = 12e4;
function isStepRasterMedia(st) {
  if (st.excludeFromPrompt) return false;
  if (st.mediaCount > 0) return true;
  if (st.type === "GENERIC" && !st.hasError && !isCanceledStatus(st.status) && (st.toolName === "read_file" || st.toolName === "view_file") && st.matchedTool) {
    const args = st.matchedTool.args;
    const fPath = args.Path || args.AbsolutePath || args.TargetFile || args.path;
    return isRasterImagePath(fPath);
  }
  return false;
}
function mergeBusyIntervals(intervals) {
  if (intervals.length === 0) return 0;
  const sorted = intervals.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a).sort((x, y) => x[0] - y[0]);
  if (sorted.length === 0) return 0;
  let total = 0;
  let [curS, curE] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s <= curE) {
      if (e > curE) curE = e;
    } else {
      total += curE - curS;
      curS = s;
      curE = e;
    }
  }
  total += curE - curS;
  return total;
}
function buildTimelineAndModels(steps, checkpoints, reqBreakdownByIdx) {
  const requests = [];
  const events = [];
  const milestones = [];
  const timingSpans = [];
  const modelAgg = /* @__PURE__ */ new Map();
  let prevPromptAny = 0;
  let prevTurnModel = "";
  const lastPromptByModel = /* @__PURE__ */ new Map();
  let globalStepCounter = 0;
  const turnStepCounters = /* @__PURE__ */ new Map();
  let postCheckpointPending = false;
  let sessionInputTokens = 0;
  let sessionCacheReadTokens = 0;
  let activeInputTokens = 0;
  let activeCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let timedOutputTokens = 0;
  let modelSwitches = 0;
  let activeModelSwitches = 0;
  let switchColdPrefillTokensTotal = 0;
  let activeSwitchColdPrefillTokensTotal = 0;
  let generatedReasoning = 0;
  let generatedAnswerTokens = 0;
  let generatedCallTokens = 0;
  let totalLlmMs = 0;
  let totalToolBusyMs = 0;
  let totalOverheadMs = 0;
  let totalIdleCarvedMs = 0;
  const stepToTurnStep = /* @__PURE__ */ new Map();
  const pendingCacheMisses = [];
  let lastPlannerIdx = -1;
  let prevPlannerTime = 0;
  let prevActiveEnd = 0;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === "CHECKPOINT" && !s.hasError && !isCanceledStatus(s.status)) {
      const cp = checkpoints.find((c) => c.stepIndex === s.stepIndex);
      const observedSaved = cp && cp.savedTokens > 0 ? cp.savedTokens : 0;
      const estSaved = observedSaved === 0 && cp?.estimatedSavedTokens && cp.estimatedSavedTokens > 0 ? cp.estimatedSavedTokens : 0;
      const displaySaved = observedSaved || estSaved;
      events.push({
        id: `ev-cp-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: s.turn,
        step: turnStepCounters.get(s.turn) || 0,
        kind: "compaction",
        label: observedSaved > 0 ? `Context compacted (saved ${observedSaved.toLocaleString()} tok)` : estSaved > 0 ? `Context compacted (est. saved ~${estSaved.toLocaleString()} tok)` : "Context compacted",
        detail: cp?.preview,
        tokensDelta: displaySaved > 0 ? -displaySaved : void 0,
        beforeTokens: cp?.beforeTokens,
        afterTokens: cp?.afterTokens,
        inActiveWindow: s.inActiveWindow
      });
      milestones.push({
        id: `ms-cp-${s.stepIndex}`,
        seq: s.stepIndex,
        turn: s.turn,
        kind: "compaction",
        anchor: "boundary",
        label: "Compaction",
        detail: observedSaved > 0 ? `Saved ${observedSaved.toLocaleString()} tok` : estSaved > 0 ? `Est. saved ~${estSaved.toLocaleString()} tok` : "Compaction checkpoint",
        value: displaySaved || void 0
      });
      const cpPrompt = s.inputTokens + s.cacheReadTokens;
      const cpBilled = cpPrompt + s.outputTokens;
      if (cpBilled > 0) {
        sessionInputTokens += s.inputTokens;
        sessionCacheReadTokens += s.cacheReadTokens;
        totalOutputTokens += s.outputTokens;
        generatedAnswerTokens += s.outputTokens;
        const cpModelKey = cp?.model || prevTurnModel || "unknown";
        let cpAgg = modelAgg.get(cpModelKey);
        if (!cpAgg) {
          cpAgg = {
            model: cpModelKey,
            shortName: shortModelName(cpModelKey),
            turns: 0,
            activeTurns: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            totalPromptTokens: 0,
            cacheHitRate: 0,
            activeInputTokens: 0,
            activeCacheReadTokens: 0,
            activeCacheHitRate: 0,
            latestPromptTokens: 0,
            latestCacheHitRate: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            switchInCount: 0,
            switchColdPrefillTokens: 0
          };
          modelAgg.set(cpModelKey, cpAgg);
        }
        cpAgg.inputTokens += s.inputTokens;
        cpAgg.cacheReadTokens += s.cacheReadTokens;
        cpAgg.totalPromptTokens += cpPrompt;
        cpAgg.outputTokens += s.outputTokens;
      }
      prevPromptAny = 0;
      prevTurnModel = "";
      prevPlannerTime = 0;
      lastPromptByModel.clear();
      postCheckpointPending = true;
      continue;
    }
    if (s.cat === "inject") {
      events.push({
        id: `ev-inj-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: s.turn,
        step: turnStepCounters.get(s.turn) || 0,
        kind: s.hasError || s.form === "error" ? "error" : "inject",
        label: s.label,
        detail: s.preview,
        tokensDelta: stepDisplayTokens(s),
        inActiveWindow: s.inActiveWindow
      });
    }
    if (s.type !== "PLANNER_RESPONSE" || s.promptTokens <= 0) continue;
    globalStepCounter++;
    const stepInTurn = (turnStepCounters.get(s.turn) || 0) + 1;
    turnStepCounters.set(s.turn, stepInTurn);
    stepToTurnStep.set(s.stepIndex, { turn: s.turn, step: stepInTurn });
    totalOutputTokens += s.outputTokens;
    let stepThinkingTokens = 0;
    const rawOutSum = s.rawThinkingTokens + s.rawAnswerTokens + s.rawCallTokens;
    if (s.outputTokens > 0 && rawOutSum > 0) {
      const [tG, aG, cG] = distributeInteger(s.outputTokens, [
        s.rawThinkingTokens,
        s.rawAnswerTokens,
        s.rawCallTokens
      ]);
      stepThinkingTokens = tG;
      generatedReasoning += tG;
      generatedAnswerTokens += aG;
      generatedCallTokens += cG;
    } else if (s.outputTokens > 0) {
      generatedAnswerTokens += s.outputTokens;
    }
    const isPostCheckpoint = postCheckpointPending;
    postCheckpointPending = false;
    const mKey = s.model || "unknown";
    const shortM = shortModelName(s.model);
    const prevPromptBeforeUpdate = prevPromptAny;
    const prevModelBeforeUpdate = prevTurnModel;
    const deltaTokens = prevPromptAny > 0 ? s.promptTokens - prevPromptAny : s.promptTokens;
    const modelSwitched = Boolean(prevTurnModel && mKey !== prevTurnModel);
    const prevModel = modelSwitched ? prevTurnModel : "";
    const prevShortModel = modelSwitched ? shortModelName(prevTurnModel) : "";
    const prevOwnPrompt = lastPromptByModel.get(mKey) || 0;
    const sameModelDeltaTokens = prevOwnPrompt > 0 ? s.promptTokens - prevOwnPrompt : null;
    const expectedCacheBase = prevOwnPrompt > 0 ? prevOwnPrompt : modelSwitched ? prevPromptAny : 0;
    const coldPrefillTokens = expectedCacheBase > 0 ? Math.min(s.inputTokens, Math.max(0, expectedCacheBase - s.cacheReadTokens)) : 0;
    const switchColdPrefillTokens = modelSwitched ? coldPrefillTokens : 0;
    const turnCacheHitRate = s.promptTokens > 0 ? s.cacheReadTokens / s.promptTokens : 0;
    if (isPostCheckpoint) {
      if (s.promptTokens >= CACHE_MISS_MIN_BASE_TOKENS && s.inputTokens >= CACHE_MISS_MIN_LOST_TOKENS && turnCacheHitRate < CACHE_MISS_MAX_RETENTION) {
        pendingCacheMisses.push({
          reqIdx: requests.length,
          info: {
            cause: "compacted",
            lostTokens: s.inputTokens,
            retentionRate: turnCacheHitRate
          }
        });
      }
    } else if (prevPromptBeforeUpdate > 0 && lastPlannerIdx >= 0) {
      const expectedBase = Math.min(prevPromptBeforeUpdate, s.promptTokens);
      const lostTokens = Math.min(s.inputTokens, Math.max(0, expectedBase - s.cacheReadTokens));
      const retentionRate = expectedBase > 0 ? Math.min(1, s.cacheReadTokens / expectedBase) : 0;
      if (expectedBase >= CACHE_MISS_MIN_BASE_TOKENS && lostTokens >= CACHE_MISS_MIN_LOST_TOKENS && retentionRate < CACHE_MISS_MAX_RETENTION) {
        let hasUserInput = false;
        let hasEphemeral = false;
        let hasRasterMedia = false;
        for (let j = lastPlannerIdx + 1; j < i; j++) {
          const st = steps[j];
          if (st.type === "USER_INPUT") hasUserInput = true;
          if (st.type === "EPHEMERAL_MESSAGE" && !st.excludeFromPrompt) hasEphemeral = true;
          if (isStepRasterMedia(st)) hasRasterMedia = true;
        }
        const gapMs = prevPlannerTime > 0 && s.time > 0 && s.time >= prevPlannerTime ? s.time - prevPlannerTime : void 0;
        const fam = inferCacheSurvivalFamily(mKey);
        const familyTtlMs = cacheTtlMsForFamily(fam);
        let cause;
        if (modelSwitched) {
          cause = isSameModelEffortSwitch(prevModelBeforeUpdate, mKey) ? "effort_switch" : "model_switch";
        } else if (isPromptRewind(prevPromptBeforeUpdate, s.promptTokens)) {
          cause = "rewind";
        } else if (fam === "gemini" && hasRasterMedia) {
          cause = "media";
        } else if (hasEphemeral) {
          cause = "ephemeral";
        } else if (gapMs !== void 0 && gapMs >= familyTtlMs) {
          cause = hasUserInput ? "ttl_expired" : "self_eviction";
        } else {
          cause = "evicted";
        }
        pendingCacheMisses.push({
          reqIdx: requests.length,
          info: {
            cause,
            lostTokens,
            retentionRate,
            ...gapMs !== void 0 ? { gapMs } : {}
          }
        });
      }
    }
    prevTurnModel = mKey;
    prevPromptAny = s.promptTokens;
    lastPromptByModel.set(mKey, s.promptTokens);
    sessionInputTokens += s.inputTokens;
    sessionCacheReadTokens += s.cacheReadTokens;
    if (s.inActiveWindow) {
      activeInputTokens += s.inputTokens;
      activeCacheReadTokens += s.cacheReadTokens;
    }
    if (modelSwitched) {
      modelSwitches++;
      switchColdPrefillTokensTotal += switchColdPrefillTokens;
      if (s.inActiveWindow) {
        activeModelSwitches++;
        activeSwitchColdPrefillTokensTotal += switchColdPrefillTokens;
      }
      events.push({
        id: `ev-model-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: s.turn,
        step: stepInTurn,
        kind: "model",
        label: `Model switched: ${prevShortModel} -> ${shortM}`,
        detail: switchColdPrefillTokens > 0 ? `Cold prefill ~${switchColdPrefillTokens.toLocaleString()} tok` : void 0,
        tokensDelta: deltaTokens,
        coldPrefill: switchColdPrefillTokens,
        inActiveWindow: s.inActiveWindow
      });
      milestones.push({
        id: `ms-model-${s.stepIndex}`,
        seq: s.stepIndex,
        turn: s.turn,
        kind: "model",
        anchor: "boundary",
        label: `${prevShortModel} -> ${shortM}`,
        detail: switchColdPrefillTokens > 0 ? `Cold prefill ~${switchColdPrefillTokens.toLocaleString()} tok` : "Model switch"
      });
    } else if (!isPostCheckpoint && globalStepCounter > 1 && deltaTokens >= CONTEXT_SPIKE_THRESHOLD) {
      events.push({
        id: `ev-spike-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: s.turn,
        step: stepInTurn,
        kind: "spike",
        label: `Context spike +${deltaTokens.toLocaleString()} tok`,
        detail: s.preview,
        tokensDelta: deltaTokens,
        inActiveWindow: s.inActiveWindow
      });
    }
    let agg = modelAgg.get(mKey);
    if (!agg) {
      agg = {
        model: s.model || "unknown",
        shortName: shortM,
        turns: 0,
        activeTurns: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        totalPromptTokens: 0,
        cacheHitRate: 0,
        activeInputTokens: 0,
        activeCacheReadTokens: 0,
        activeCacheHitRate: 0,
        latestPromptTokens: 0,
        latestCacheHitRate: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        switchInCount: 0,
        switchColdPrefillTokens: 0
      };
      modelAgg.set(mKey, agg);
    }
    agg.turns += 1;
    agg.inputTokens += s.inputTokens;
    agg.cacheReadTokens += s.cacheReadTokens;
    agg.totalPromptTokens += s.promptTokens;
    agg.outputTokens += s.outputTokens;
    agg.thinkingTokens += stepThinkingTokens;
    agg.latestPromptTokens = s.promptTokens;
    agg.latestCacheHitRate = turnCacheHitRate;
    if (s.inActiveWindow) {
      agg.activeTurns += 1;
      agg.activeInputTokens += s.inputTokens;
      agg.activeCacheReadTokens += s.cacheReadTokens;
    }
    if (modelSwitched) {
      agg.switchInCount += 1;
      agg.switchColdPrefillTokens += switchColdPrefillTokens;
    }
    let stepStartMs = s.time;
    if (i > 0) {
      let latestPrevT = 0;
      let earliestPrevT = 0;
      for (let j = Math.max(0, lastPlannerIdx); j < i; j++) {
        const prevT2 = steps[j].toolTiming?.endMs || steps[j].time;
        if (prevT2 > 0) {
          if (earliestPrevT === 0 || prevT2 < earliestPrevT) earliestPrevT = prevT2;
          if ((s.time <= 0 || prevT2 <= s.time) && prevT2 > latestPrevT) {
            latestPrevT = prevT2;
          }
        }
      }
      const prevT = latestPrevT || earliestPrevT;
      if (prevT > 0) {
        if (prevActiveEnd > 0 && prevT > prevActiveEnd && prevT - prevActiveEnd >= IDLE_GAP_MS) {
          totalIdleCarvedMs += prevT - prevActiveEnd;
        }
        if (s.time > 0 && s.time - prevT >= IDLE_GAP_MS) {
          totalIdleCarvedMs += s.time - prevT;
          stepStartMs = s.time;
        } else if (s.time <= 0 || prevT <= s.time) {
          stepStartMs = prevT;
        }
      } else if (prevActiveEnd > 0 && s.time > prevActiveEnd && s.time - prevActiveEnd >= IDLE_GAP_MS) {
        totalIdleCarvedMs += s.time - prevActiveEnd;
      }
    }
    const toolIntervals = [];
    let batchHasError = s.hasError;
    let earliestToolStart = Infinity;
    let latestToolEnd = 0;
    for (let j = i + 1; j < steps.length; j++) {
      const next = steps[j];
      if (next.type === "PLANNER_RESPONSE" || next.type === "USER_INPUT" || next.cat === "checkpoint") break;
      stepToTurnStep.set(next.stepIndex, { turn: s.turn, step: stepInTurn });
      if (next.type === "GENERIC") {
        if (next.hasError) batchHasError = true;
        if (next.toolTiming) {
          toolIntervals.push([next.toolTiming.startMs, next.toolTiming.endMs]);
          if (next.toolTiming.startMs < earliestToolStart) earliestToolStart = next.toolTiming.startMs;
          if (next.toolTiming.endMs > latestToolEnd) latestToolEnd = next.toolTiming.endMs;
        } else if (next.time > 0 && s.time > 0 && next.time >= s.time && next.time - s.time < IDLE_GAP_MS) {
          toolIntervals.push([s.time, next.time]);
          if (s.time < earliestToolStart) earliestToolStart = s.time;
          if (next.time > latestToolEnd) latestToolEnd = next.time;
        }
      }
    }
    let llmMs = 0;
    if (s.time > 0) {
      const llmEnd = Number.isFinite(earliestToolStart) && earliestToolStart >= s.time ? earliestToolStart : s.time;
      const rawLlm = llmEnd - stepStartMs;
      if (rawLlm > 0 && rawLlm < IDLE_GAP_MS) {
        llmMs = rawLlm;
      }
    }
    const toolBusyMs = mergeBusyIntervals(toolIntervals);
    const activeEnd = Math.max(s.time, latestToolEnd, stepStartMs + llmMs);
    const spanWall = s.time > 0 ? Math.max(0, activeEnd - stepStartMs) : llmMs + toolBusyMs;
    const overheadMs = spanWall < IDLE_GAP_MS ? Math.max(0, spanWall - llmMs - toolBusyMs) : 0;
    const activeMs = llmMs + toolBusyMs + overheadMs;
    const tps = llmMs > 0 && s.outputTokens > 0 ? Math.round(s.outputTokens / (llmMs / 1e3) * 10) / 10 : 0;
    totalLlmMs += llmMs;
    if (llmMs > 0) timedOutputTokens += s.outputTokens;
    totalToolBusyMs += toolBusyMs;
    totalOverheadMs += overheadMs;
    if (activeEnd > prevActiveEnd) prevActiveEnd = activeEnd;
    if (llmMs > 0) {
      timingSpans.push({
        kind: "llm",
        startMs: stepStartMs,
        durMs: llmMs,
        seq: s.stepIndex,
        label: `T${s.turn} S${stepInTurn} \xB7 ${shortM}`
      });
    }
    if (toolBusyMs > 0) {
      timingSpans.push({
        kind: "tools",
        startMs: Number.isFinite(earliestToolStart) ? earliestToolStart : stepStartMs + llmMs,
        durMs: toolBusyMs,
        seq: s.stepIndex,
        label: `T${s.turn} S${stepInTurn} \xB7 Tools`
      });
    }
    if (overheadMs >= 50) {
      timingSpans.push({
        kind: "other",
        startMs: activeEnd - overheadMs,
        durMs: overheadMs,
        seq: s.stepIndex,
        label: `T${s.turn} S${stepInTurn} \xB7 Overhead`
      });
    }
    let opener;
    for (let j = i - 1; j >= 0; j--) {
      if (steps[j].type === "USER_INPUT" && steps[j].turn === s.turn) {
        if (steps[j].gone === void 0 || steps[j].gone > s.stepIndex) {
          opener = {
            seq: steps[j].stepIndex,
            text: steps[j].preview || steps[j].label,
            tokens: stepDisplayTokens(steps[j])
          };
        }
        break;
      }
      if (steps[j].turn < s.turn) break;
    }
    const inputs = [];
    for (let j = lastPlannerIdx + 1; j < i; j++) {
      const st = steps[j];
      if (st.type === "USER_INPUT" && opener && st.stepIndex === opener.seq) continue;
      if (st.cat === "checkpoint" || st.excludeFromPrompt) continue;
      if (st.gone !== void 0 && st.gone <= s.stepIndex) continue;
      inputs.push({
        seq: st.stepIndex,
        cat: st.cat,
        label: st.label,
        tool: st.toolName || void 0,
        err: st.hasError || void 0,
        tokens: stepDisplayTokens(st)
      });
    }
    const response = {
      seq: s.stepIndex,
      text: s.preview || s.label,
      calls: s.calls.map((c) => c.name),
      tokens: s.outputTokens || stepDisplayTokens(s),
      err: batchHasError || void 0
    };
    const bd = reqBreakdownByIdx.get(s.idx) || emptyBreakdown();
    requests.push({
      seq: s.stepIndex,
      turn: s.turn,
      step: stepInTurn,
      globalStep: globalStepCounter,
      time: s.time,
      createdAt: s.createdAt,
      model: s.model,
      shortModel: shortM,
      system: bd.system,
      checkpoint: bd.checkpoint,
      user: bd.user,
      inject: bd.inject,
      skill: bd.skill,
      assistant: bd.assistant,
      tool: bd.tool,
      total: s.promptTokens,
      inputTokens: s.inputTokens,
      cacheReadTokens: s.cacheReadTokens,
      outputTokens: s.outputTokens,
      cacheHitRate: turnCacheHitRate,
      deltaTokens,
      modelSwitched,
      prevModel,
      prevShortModel,
      sameModelDeltaTokens,
      coldPrefillTokens,
      switchColdPrefillTokens,
      isPostCheckpoint,
      inActiveWindow: s.inActiveWindow,
      activeMs,
      llmMs,
      toolBusyMs,
      overheadMs,
      tps,
      hasError: batchHasError,
      brief: { opener, inputs, response }
    });
    lastPlannerIdx = i;
    prevPlannerTime = s.time;
  }
  if (sessionCacheReadTokens > 0) {
    for (const { reqIdx, info } of pendingCacheMisses) {
      requests[reqIdx].cacheMiss = info;
    }
  }
  const models = [...modelAgg.values()].map((m) => {
    const activeTotal = m.activeInputTokens + m.activeCacheReadTokens;
    return {
      ...m,
      cacheHitRate: m.totalPromptTokens > 0 ? m.cacheReadTokens / m.totalPromptTokens : 0,
      activeCacheHitRate: activeTotal > 0 ? m.activeCacheReadTokens / activeTotal : 0
    };
  });
  return {
    requests,
    events,
    milestones,
    timingSpans,
    models,
    stepToTurnStep,
    sessionInputTokens,
    sessionCacheReadTokens,
    activeInputTokens,
    activeCacheReadTokens,
    totalOutputTokens,
    timedOutputTokens,
    modelSwitches,
    activeModelSwitches,
    switchColdPrefillTokensTotal,
    activeSwitchColdPrefillTokensTotal,
    generatedReasoning,
    generatedAnswerTokens,
    generatedCallTokens,
    totalLlmMs,
    totalToolBusyMs,
    totalOverheadMs,
    totalIdleCarvedMs
  };
}

// src/server/fileOpsParser.ts
import { realpathSync as realpathSync2, statSync as statSync6 } from "node:fs";
import { homedir as homedir4 } from "node:os";
import { basename as basename5, isAbsolute as isAbsolute2, join as join7, normalize, relative as relative2 } from "node:path";
import { pathToFileURL as pathToFileURL2 } from "node:url";
var IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
var IS_DARWIN2 = process.platform === "darwin";
var HOME_IS_UNDER_HOME = homedir4().startsWith("/home/");
function linesOf(text) {
  if (typeof text !== "string" || !text) return 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") n++;
  }
  return text.endsWith("\n") ? n : n + 1;
}
function canonicalExistingFileUri(target, uriCache) {
  if (!target || typeof target !== "string" || target.length > 4096 || !isAbsolute2(target)) return null;
  if (/[\0\\]/.test(target)) return null;
  if (target.split("/").some((seg) => seg === "." || seg === "..")) return null;
  if (IS_DARWIN2 && !HOME_IS_UNDER_HOME && (target === "/home" || target.startsWith("/home/") || target === "/net" || target.startsWith("/net/"))) {
    return null;
  }
  if (uriCache && uriCache.has(target)) return uriCache.get(target);
  let result = null;
  try {
    const real = realpathSync2(target);
    result = statSync6(real).isFile() ? pathToFileURL2(real).href : null;
  } catch {
    result = null;
  }
  uriCache?.set(target, result);
  return result;
}
function resolveMaybeRelative(p, cwd) {
  if (!p) return "";
  if (isAbsolute2(p)) return p;
  return cwd && isAbsolute2(cwd) ? join7(cwd, p) : p;
}
function resolveLazyMcpFastTool(toolName, args) {
  if (toolName === "call_mcp_tool" && typeof args.ToolName === "string") {
    const tn = args.ToolName;
    const mapped = tn === "fast_apply_edits" || tn === "apply_edits" ? "mcp_agy-fast_fast_apply_edits" : tn === "fast_quick_outline" || tn === "quick_outline" ? "mcp_agy-fast_fast_quick_outline" : tn === "fast_read_slices" || tn === "read_slices" ? "mcp_agy-fast_fast_read_slices" : tn === "fast_batch_search" || tn === "batch_search" ? "mcp_agy-fast_fast_batch_search" : "";
    if (mapped) {
      let inner = args.Arguments;
      if (typeof inner === "string") {
        try {
          inner = JSON.parse(inner);
        } catch {
          inner = void 0;
        }
      }
      if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        return { effToolName: mapped, effArgs: inner };
      }
    }
  }
  return { effToolName: toolName, effArgs: args };
}
function parsePartialApplyStatus(output, candidates) {
  if (!output || !output.slice(0, 320).includes("Partial edit applied")) return null;
  const sorted = [...candidates].sort((a, b) => b.token.length - a.token.length);
  const applied = /* @__PURE__ */ new Set();
  const failed = /* @__PURE__ */ new Set();
  let section = "";
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^Failed(?:\s*\(|:)/i.test(line)) {
      section = "failed";
      continue;
    }
    if (/^Applied(?:\s*\(|:)/i.test(line)) {
      section = "applied";
      continue;
    }
    if (/^(?:Verify|Checks|```)/i.test(line)) {
      section = "";
      continue;
    }
    if (!section || !line.startsWith("- ")) continue;
    const body = line.slice(2);
    for (const cand of sorted) {
      if (body.startsWith(`${cand.token}:`) || section === "failed" && body.startsWith(`${cand.token} hunk #`)) {
        if (section === "failed") failed.add(cand.fullPath);
        else applied.add(cand.fullPath);
        break;
      }
    }
  }
  return applied.size > 0 || failed.size > 0 ? { applied, failed } : null;
}
function extractFileOps(input) {
  const { seq, turn, step, time, output, err, tokens, inActiveWindow, uriCache } = input;
  const { effToolName: toolName, effArgs: args } = resolveLazyMcpFastTool(input.toolName, input.args);
  const out = [];
  const pushOp = (path, kind, opts = {}) => {
    const clean = path.trim();
    if (!clean) return;
    const effKind = kind === "read" && IMAGE_EXT_RE.test(clean) ? "image" : kind;
    out.push({
      seq,
      turn,
      step,
      time,
      kind: effKind,
      tool: toolName,
      path: clean,
      name: basename5(clean) || clean,
      uri: effKind === "search" ? null : canonicalExistingFileUri(clean, uriCache),
      added: opts.added || 0,
      removed: opts.removed || 0,
      readRange: opts.readRange,
      detail: opts.detail,
      err: opts.err ?? err,
      tokens: opts.tok ?? tokens,
      inActiveWindow
    });
  };
  if (toolName === "read_file" || toolName === "view_file") {
    const fPath = String(args.Path || args.AbsolutePath || args.TargetFile || args.path || "");
    const start = Number(args.StartLine);
    const end = Number(args.EndLine);
    const readRange = Number.isFinite(start) && start > 0 ? Number.isFinite(end) && end >= start ? `L${start}-L${end}` : `L${start}+` : void 0;
    pushOp(fPath, "read", { readRange });
    return out;
  }
  if (toolName === "edit_file") {
    const fPath = String(args.Path || args.AbsolutePath || args.TargetFile || args.path || "");
    let added = linesOf(args.Replacement);
    let removed = linesOf(args.Target);
    if (Array.isArray(args.Edits)) {
      for (const e of args.Edits) {
        if (!e || typeof e !== "object") continue;
        added += linesOf(e.Replacement);
        removed += linesOf(e.Target);
      }
    }
    pushOp(fPath, "write", { added, removed });
    return out;
  }
  if (toolName === "write_file") {
    const fPath = String(args.Path || args.AbsolutePath || args.TargetFile || args.path || "");
    const added = linesOf(args.Content);
    pushOp(fPath, "write", { added, removed: 0 });
    return out;
  }
  if (toolName === "mcp_agy-fast_fast_apply_edits" && Array.isArray(args.edits)) {
    if (args.dryRun === true) return out;
    const cwd = typeof args.cwd === "string" ? args.cwd : void 0;
    const edits = args.edits;
    const candidates = [];
    const seenTokens = /* @__PURE__ */ new Set();
    const addCandidate = (token, fullPath) => {
      const clean = token.trim();
      if (!clean) return;
      const key = `${clean}\0${fullPath}`;
      if (seenTokens.has(key)) return;
      seenTokens.add(key);
      candidates.push({ token: clean, fullPath });
    };
    const normCwd = cwd && isAbsolute2(cwd) ? normalize(cwd) : void 0;
    for (const e of edits) {
      if (typeof e?.path !== "string" || !e.path.trim()) continue;
      const rawPath = e.path.trim();
      const fullPath = normalize(resolveMaybeRelative(rawPath, normCwd));
      addCandidate(rawPath, fullPath);
      const cleanRel = normalize(rawPath).replace(/^\.\//, "");
      if (cleanRel) addCandidate(cleanRel, fullPath);
      addCandidate(fullPath, fullPath);
      if (normCwd && isAbsolute2(fullPath)) {
        const rel = relative2(normCwd, fullPath).replace(/\\/g, "/");
        addCandidate(rel || basename5(fullPath), fullPath);
      }
    }
    const partialStatus = parsePartialApplyStatus(output, candidates);
    const perTok = edits.length > 0 ? Math.round(tokens / edits.length) : tokens;
    for (const e of edits) {
      if (typeof e?.path !== "string" || !e.path.trim()) continue;
      const fullPath = normalize(resolveMaybeRelative(e.path.trim(), normCwd));
      let added = 0;
      let removed = 0;
      if (typeof e.create === "string") {
        added += linesOf(e.create);
      } else if (Array.isArray(e.hunks)) {
        for (const h of e.hunks) {
          added += linesOf(h?.replacement);
          removed += linesOf(h?.target);
        }
      }
      const fileErr = partialStatus ? partialStatus.failed.has(fullPath) ? true : partialStatus.applied.has(fullPath) ? false : err : err;
      pushOp(fullPath, "write", { added, removed, tok: perTok, err: fileErr });
    }
    return out;
  }
  if (toolName === "mcp_agy-fast_fast_quick_outline" && Array.isArray(args.paths)) {
    const cwd = typeof args.cwd === "string" ? args.cwd : void 0;
    const paths = args.paths;
    const perTok = paths.length > 0 ? Math.round(tokens / paths.length) : tokens;
    for (const p of paths) {
      if (typeof p === "string") pushOp(resolveMaybeRelative(p, cwd), "read", { detail: "outline", tok: perTok });
    }
    return out;
  }
  if (toolName === "mcp_agy-fast_fast_read_slices") {
    const cwd = typeof args.cwd === "string" ? args.cwd : void 0;
    const items = [];
    if (Array.isArray(args.outlines)) {
      for (const p of args.outlines) {
        if (typeof p === "string") items.push({ path: resolveMaybeRelative(p, cwd), detail: "outline" });
      }
    }
    if (Array.isArray(args.slices)) {
      for (const s of args.slices) {
        if (typeof s?.path === "string") {
          const rangeStr = Array.isArray(s.ranges) ? s.ranges.map((r) => Array.isArray(r) && r.length >= 2 ? `L${r[0]}-L${r[1]}` : "").filter(Boolean).join(",") : void 0;
          items.push({ path: resolveMaybeRelative(s.path, cwd), readRange: rangeStr });
        }
      }
    }
    if (Array.isArray(args.lineRanges)) {
      for (const spec of args.lineRanges) {
        if (typeof spec !== "string") continue;
        const m = /^(.+):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/.exec(spec.trim());
        if (m) {
          const rangeStr = m[2].split(",").map((seg) => {
            const [a, b] = seg.split("-");
            return b ? `L${a}-L${b}` : `L${a}`;
          }).join(",");
          items.push({ path: resolveMaybeRelative(m[1], cwd), readRange: rangeStr });
        } else if (spec.trim()) {
          items.push({ path: resolveMaybeRelative(spec.trim(), cwd) });
        }
      }
    }
    const perTok = items.length > 0 ? Math.round(tokens / items.length) : tokens;
    for (const it of items) {
      pushOp(it.path, "read", { readRange: it.readRange, detail: it.detail, tok: perTok });
    }
    return out;
  }
  if (toolName === "mcp_agy-fast_fast_batch_search" && Array.isArray(args.queries)) {
    const cwd = typeof args.cwd === "string" ? args.cwd : void 0;
    const queries = args.queries;
    const perTok = queries.length > 0 ? Math.round(tokens / queries.length) : tokens;
    for (const q of queries) {
      if (typeof q?.pattern !== "string" || !q.pattern.trim() || q.type === "git") continue;
      const target = typeof q.path === "string" && q.path.trim() ? resolveMaybeRelative(q.path, cwd) : cwd || q.pattern;
      pushOp(target, "search", { detail: `${q.type || "search"}: ${q.pattern}`, tok: perTok });
    }
    return out;
  }
  if (toolName === "grep_search" || toolName === "find_by_name" || toolName === "code_search" || toolName === "list_dir") {
    const target = String(args.SearchPath || args.DirectoryPath || args.Path || args.Query || args.Pattern || "");
    const detail = String(args.Query || args.Pattern || "");
    pushOp(target, "search", { detail: detail && detail !== target ? detail : void 0 });
    return out;
  }
  return out;
}

// src/server/transcript/extractors.ts
var SUBAGENT_CONV_ID_RE = /(?:"conversationId"|conversationId)\s*[:=]\s*"?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"?/i;
function extractStepArtifacts(params) {
  const { steps, requests, stepToTurnStep, events, milestones } = params;
  const fileOps = [];
  const commands = [];
  const toolGroups = /* @__PURE__ */ new Map();
  const cmdGroups = /* @__PURE__ */ new Map();
  const skillGroups = /* @__PURE__ */ new Map();
  const mcpGroups = /* @__PURE__ */ new Map();
  const subagents = [];
  let humanInputs = 0;
  let answers = 0;
  let errorCount = 0;
  const fileUriCache = /* @__PURE__ */ new Map();
  for (const s of steps) {
    if (s.type === "USER_INPUT") humanInputs++;
    if (s.type === "PLANNER_RESPONSE" && s.assistantKind === "answer") {
      answers++;
    }
    if (s.hasError) errorCount++;
    if (s.type !== "GENERIC") continue;
    const tc = s.matchedTool;
    const tName = tc?.name || "tool";
    const ts = stepToTurnStep.get(s.stepIndex) || { turn: s.turn, step: 0 };
    const tg = toolGroups.get(tName) || {
      name: tName,
      count: 0,
      tokens: 0,
      errors: 0,
      lastTime: s.time,
      mcpServer: s.mcpServer || void 0
    };
    const stepTok = stepDisplayTokens(s);
    tg.count += 1;
    tg.tokens += stepTok;
    if (s.hasError) tg.errors = (tg.errors || 0) + 1;
    tg.lastTime = Math.max(tg.lastTime || 0, s.time);
    toolGroups.set(tName, tg);
    if (s.skillName) {
      const sg = skillGroups.get(s.skillName) || {
        name: s.skillName,
        count: 0,
        tokens: 0,
        path: String(tc?.args?.Path || tc?.args?.AbsolutePath || tc?.args?.TargetFile || tc?.args?.path || ""),
        lastTime: s.time
      };
      sg.count += 1;
      sg.tokens += stepTok;
      sg.lastTime = Math.max(sg.lastTime || 0, s.time);
      skillGroups.set(s.skillName, sg);
      events.push({
        id: `ev-skill-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: ts.turn,
        step: ts.step,
        kind: "skill",
        label: `Skill loaded: ${s.skillName}`,
        detail: sg.path,
        tokensDelta: stepTok,
        inActiveWindow: s.inActiveWindow
      });
      milestones.push({
        id: `ms-skill-${s.stepIndex}`,
        seq: s.stepIndex,
        turn: ts.turn,
        kind: "skill",
        anchor: "boundary",
        label: `Skill: ${s.skillName}`,
        detail: `Loaded ${s.skillName}`
      });
    }
    if (s.mcpServer) {
      const mKey = tName === "call_mcp_tool" ? `${tc?.args?.ServerName || "mcp"}/${tc?.args?.ToolName || "tool"}` : tName;
      const mg = mcpGroups.get(mKey) || { name: mKey, count: 0, tokens: 0, errors: 0, mcpServer: s.mcpServer };
      mg.count += 1;
      mg.tokens += stepTok;
      if (s.hasError) mg.errors = (mg.errors || 0) + 1;
      mcpGroups.set(mKey, mg);
    }
    if (tc) {
      const fOps = extractFileOps({
        seq: s.stepIndex,
        turn: ts.turn,
        step: ts.step,
        time: s.time,
        toolName: tName,
        args: tc.args,
        output: s.rawContent || s.rawError,
        err: s.hasError || isCanceledStatus(s.status),
        tokens: stepTok,
        inActiveWindow: s.inActiveWindow,
        uriCache: fileUriCache
      });
      for (const op of fOps) fileOps.push(op);
      const cmds = extractCommandRecords({
        seq: s.stepIndex,
        turn: ts.turn,
        step: ts.step,
        time: s.time,
        toolName: tName,
        args: tc.args,
        output: s.rawContent,
        error: s.rawError,
        status: s.status,
        tokens: stepTok,
        chars: s.chars,
        inActiveWindow: s.inActiveWindow
      });
      for (const c of cmds) {
        commands.push(c);
        const cg = cmdGroups.get(c.program) || { name: c.program, count: 0, tokens: 0, errors: 0, lastTime: s.time };
        cg.count += 1;
        cg.tokens += c.tokens;
        if (c.status === "failed" || c.status === "killed") cg.errors = (cg.errors || 0) + 1;
        cg.lastTime = Math.max(cg.lastTime || 0, s.time);
        cmdGroups.set(c.program, cg);
      }
      if (tName === "invoke_subagent") {
        const rawText = s.rawContent || s.preview || "";
        const explicitMatch = rawText.match(SUBAGENT_CONV_ID_RE);
        const uuidMatch = explicitMatch || rawText.match(UUID_RE);
        const subId = explicitMatch ? explicitMatch[1] : uuidMatch ? uuidMatch[0] : "";
        const role = String(tc.args.Role || tc.args.TypeName || "Subagent");
        const rawPromptVal = tc.args.Prompt;
        const rawPromptStr = typeof rawPromptVal === "string" ? rawPromptVal.trim() : rawPromptVal && typeof rawPromptVal === "object" ? JSON.stringify(rawPromptVal, null, 2) : "";
        const clippedPrompt = rawPromptStr.length > 4e3 ? `${rawPromptStr.slice(0, 4e3)}
\u2026` : rawPromptStr;
        const subFailed = s.hasError || isCanceledStatus(s.status);
        subagents.push({
          stepIndex: s.stepIndex,
          role,
          typeName: String(tc.args.TypeName || ""),
          model: String(tc.args.Model || "inherit"),
          conversationId: subId,
          ...clippedPrompt ? { prompt: clippedPrompt } : {},
          tokens: stepTok,
          status: s.hasError ? "ERROR" : s.status,
          time: s.time
        });
        if (!subFailed) {
          events.push({
            id: `ev-agent-${s.stepIndex}`,
            seq: s.stepIndex,
            time: s.time,
            createdAt: s.createdAt,
            turn: ts.turn,
            step: ts.step,
            kind: "agent",
            label: `Spawned subagent: ${role}`,
            detail: subId || void 0,
            tokensDelta: stepTok,
            agentId: subId || void 0,
            inActiveWindow: s.inActiveWindow
          });
          milestones.push({
            id: `ms-spawn-${s.stepIndex}`,
            seq: s.stepIndex,
            turn: ts.turn,
            kind: "spawn",
            anchor: "boundary",
            label: `Subagent: ${role}`,
            detail: subId || role
          });
        }
      }
    }
    if (s.hasError) {
      events.push({
        id: `ev-err-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: ts.turn,
        step: ts.step,
        kind: "error",
        label: `${s.label} failed`,
        detail: s.preview,
        tokensDelta: stepTok,
        inActiveWindow: s.inActiveWindow
      });
    }
  }
  if (requests.length >= 2) {
    let longest = null;
    let biggestGrowth = null;
    for (const r of requests) {
      if (r.activeMs > 0 && (!longest || r.activeMs > longest.activeMs)) longest = r;
      if (r.globalStep > 1 && !r.isPostCheckpoint && !r.modelSwitched && r.deltaTokens > 0 && (!biggestGrowth || r.deltaTokens > biggestGrowth.deltaTokens)) {
        biggestGrowth = r;
      }
    }
    if (longest && longest.activeMs >= 5e3) {
      milestones.push({
        id: `ms-longest-${longest.seq}`,
        seq: longest.seq,
        turn: longest.turn,
        kind: "longest",
        anchor: "bar",
        label: "Longest step",
        detail: `T${longest.turn} S${longest.step} \xB7 ${(longest.activeMs / 1e3).toFixed(1)}s`,
        value: longest.activeMs
      });
    }
    if (biggestGrowth && biggestGrowth.deltaTokens >= 5e3) {
      milestones.push({
        id: `ms-growth-${biggestGrowth.seq}`,
        seq: biggestGrowth.seq,
        turn: biggestGrowth.turn,
        kind: "growth",
        anchor: "bar",
        label: "Largest growth",
        detail: `T${biggestGrowth.turn} S${biggestGrowth.step} \xB7 +${biggestGrowth.deltaTokens.toLocaleString()} tok`,
        value: biggestGrowth.deltaTokens
      });
    }
  }
  events.sort((a, b) => b.seq - a.seq);
  let fileReads = 0;
  let fileWrites = 0;
  let fileSearches = 0;
  let fileImages = 0;
  for (const op of fileOps) {
    if (op.err) continue;
    if (op.kind === "read") fileReads++;
    else if (op.kind === "write") fileWrites++;
    else if (op.kind === "search") fileSearches++;
    else if (op.kind === "image") fileImages++;
  }
  const sortTally = (m) => [...m.values()].sort((a, b) => b.count - a.count || b.tokens - a.tokens || a.name.localeCompare(b.name));
  const toolTally = sortTally(toolGroups);
  const commandTally = sortTally(cmdGroups);
  const skillTally = sortTally(skillGroups);
  const mcpTally = sortTally(mcpGroups);
  const toolCallsCount = toolTally.reduce((acc, g) => acc + g.count, 0);
  const skillCallsCount = skillTally.reduce((acc, g) => acc + g.count, 0);
  return {
    fileOps,
    commands,
    toolTally,
    commandTally,
    skillTally,
    mcpTally,
    toolCallsCount,
    skillCallsCount,
    fileReads,
    fileWrites,
    fileSearches,
    fileImages,
    subagents,
    humanInputs,
    answers,
    errorCount
  };
}

// src/server/transcript/index.ts
var CACHE_MAX_ENTRIES = 64;
var INCREMENTAL_MAX_ENTRIES = 8;
var INCREMENTAL_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
var MANUAL_COMPACT_RE = /^\/compact(?:\s|$)/i;
function isManualCompactCheckpoint(steps, cpIdx) {
  for (let j = cpIdx - 1; j >= 0; j--) {
    const st = steps[j];
    if (st.type === "EPHEMERAL_MESSAGE" || st.type === "SYSTEM_MESSAGE" || st.type === "ERROR_MESSAGE") {
      continue;
    }
    if (st.type === "CHECKPOINT" && st.cat !== "checkpoint") {
      continue;
    }
    if (st.type === "USER_INPUT") {
      return MANUAL_COMPACT_RE.test(st.preview.trim());
    }
    return false;
  }
  return false;
}
function isSubagentTranscriptSteps(steps) {
  let hasSubagentDispatch = false;
  for (const st of steps) {
    if (st.type === "USER_INPUT") return false;
    if (st.isSubagentDispatch) {
      hasSubagentDispatch = true;
    }
  }
  return hasSubagentDispatch;
}
var parseCache = /* @__PURE__ */ new Map();
function peekConversationWorkspaceRoot(appData, convId) {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return "";
  const key = `${resolved.path}:${resolved.stat.mtime}:${resolved.stat.size}:${resolved.stat.ino}`;
  const hit = parseCache.get(resolved.path);
  const parsedRoot = hit && hit.key === key ? hit.snapshot.summary.workspaceRoot : void 0;
  return peekWorkspaceRootFromResolved(convId, resolved, parsedRoot);
}
function buildContextSnapshot(rawStepsInput, meta = {}) {
  const {
    conversationId = "",
    sourceFile = "transcript_full.jsonl",
    etag = "",
    title = "",
    running = false,
    project,
    includeLocalConfig = true,
    forceLocalConfig = false,
    isSubagent = false,
    persistCompaction = false,
    matchedToolOut
  } = meta;
  const steps = normalizeTranscriptSteps(rawStepsInput, matchedToolOut);
  const cpIndices = [];
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].type === "CHECKPOINT" && !steps[i].hasError && !isCanceledStatus(steps[i].status)) cpIndices.push(i);
  }
  const lastCpIdx = cpIndices.length > 0 ? cpIndices[cpIndices.length - 1] : -1;
  const activeStartIdx = lastCpIdx >= 0 ? lastCpIdx : 0;
  const epochs = [];
  if (cpIndices.length === 0) {
    epochs.push({
      startIdx: 0,
      endIdx: steps.length,
      cpIdx: -1,
      baselineTokens: 0,
      checkpointTokens: 0
    });
  } else {
    if (cpIndices[0] > 0) {
      epochs.push({
        startIdx: 0,
        endIdx: cpIndices[0],
        cpIdx: -1,
        goneSeq: steps[cpIndices[0]].stepIndex,
        baselineTokens: 0,
        checkpointTokens: 0
      });
    }
    for (let c = 0; c < cpIndices.length; c++) {
      const startIdx = cpIndices[c];
      const endIdx = c + 1 < cpIndices.length ? cpIndices[c + 1] : steps.length;
      const goneSeq = c + 1 < cpIndices.length ? steps[cpIndices[c + 1]].stepIndex : void 0;
      epochs.push({
        startIdx,
        endIdx,
        cpIdx: startIdx,
        goneSeq,
        baselineTokens: 0,
        checkpointTokens: 0
      });
    }
  }
  for (const ep of epochs) {
    const isActive = ep.startIdx === activeStartIdx;
    for (let i = ep.startIdx; i < ep.endIdx; i++) {
      steps[i].inActiveWindow = isActive;
      if (ep.goneSeq !== void 0) {
        steps[i].gone = ep.goneSeq;
      }
    }
  }
  const checkpoints = [];
  for (const cpIdx of cpIndices) {
    const s = steps[cpIdx];
    let beforeTokens = s.inputTokens + s.cacheReadTokens;
    if (beforeTokens === 0) {
      for (let j = cpIdx - 1; j >= 0; j--) {
        if (steps[j].cat === "checkpoint") break;
        if (steps[j].type === "PLANNER_RESPONSE" && steps[j].promptTokens > 0) {
          beforeTokens = steps[j].promptTokens;
          break;
        }
      }
    }
    let nextPlanner = null;
    for (let j = cpIdx + 1; j < steps.length; j++) {
      if (steps[j].cat === "checkpoint") break;
      if (steps[j].type === "PLANNER_RESPONSE" && steps[j].promptTokens > 0) {
        nextPlanner = steps[j];
        break;
      }
    }
    let cpModel = s.model;
    if (!cpModel) {
      for (let j = cpIdx - 1; j >= 0; j--) {
        if (steps[j].type === "PLANNER_RESPONSE" && steps[j].model) {
          cpModel = steps[j].model;
          break;
        }
      }
    }
    if (!cpModel && nextPlanner?.model) cpModel = nextPlanner.model;
    const summaryTokens = s.outputTokens > 0 ? s.outputTokens : estimateTextTokens(s.rawContent);
    const afterTokens = nextPlanner ? nextPlanner.promptTokens : 0;
    const savedTokens = beforeTokens > 0 && afterTokens > 0 ? Math.max(0, beforeTokens - afterTokens) : 0;
    checkpoints.push({
      stepIndex: s.stepIndex,
      createdAt: s.createdAt,
      time: s.time,
      beforeTokens,
      summaryTokens,
      afterTokens,
      savedTokens,
      preview: oneLine(s.rawContent, 300),
      isActive: cpIdx === lastCpIdx,
      ...cpModel ? { model: cpModel } : {},
      ...s.inputTokens > 0 ? { inputTokens: s.inputTokens } : {},
      ...s.cacheReadTokens > 0 ? { cacheReadTokens: s.cacheReadTokens } : {},
      ...s.outputTokens > 0 ? { outputTokens: s.outputTokens } : {}
    });
  }
  const reqBreakdownByIdx = /* @__PURE__ */ new Map();
  let hasPendingTail = false;
  let pendingTailEstTokens = 0;
  let currentPromptTokens = 0;
  let currentPromptEstimated = false;
  let lastObservedBaselineTokens = 0;
  let activeCurrentBreakdown = emptyBreakdown();
  for (const ep of epochs) {
    const isActive = ep.startIdx === activeStartIdx;
    const epPlanners = [];
    for (let i = ep.startIdx; i < ep.endIdx; i++) {
      if (steps[i].type === "PLANNER_RESPONSE" && steps[i].promptTokens > 0) {
        epPlanners.push(steps[i]);
      }
    }
    if (epPlanners.length === 0) {
      if (isActive) {
        if (ep.cpIdx >= 0) {
          const cpStep = steps[ep.cpIdx];
          const cpTok = cpStep.outputTokens > 0 ? cpStep.outputTokens : estimateTextTokens(cpStep.rawContent);
          ep.checkpointTokens = cpTok;
          ep.baselineTokens = lastObservedBaselineTokens;
          cpStep.tokens = cpTok;
          activeCurrentBreakdown = {
            ...emptyBreakdown(),
            system: ep.baselineTokens,
            checkpoint: cpTok
          };
          currentPromptTokens = ep.baselineTokens + cpTok;
          currentPromptEstimated = currentPromptTokens > 0;
        }
        let pendingCount = 0;
        for (let i = ep.startIdx; i < ep.endIdx; i++) {
          if (steps[i].cat !== "checkpoint" && !steps[i].excludeFromPrompt) {
            steps[i].pendingInNextPrompt = true;
            pendingTailEstTokens += steps[i].estTokens;
            pendingCount++;
          }
        }
        hasPendingTail = pendingCount > 0;
      } else {
        for (let i = ep.startIdx; i < ep.endIdx; i++) {
          steps[i].tokens = steps[i].estTokens;
        }
      }
      continue;
    }
    const firstP = epPlanners[0];
    const latestP = epPlanners[epPlanners.length - 1];
    let preStart = ep.startIdx;
    if (ep.cpIdx >= 0) {
      const cpStep = steps[ep.cpIdx];
      const rawCpTok = cpStep.outputTokens > 0 ? cpStep.outputTokens : estimateTextTokens(cpStep.rawContent);
      ep.checkpointTokens = Math.min(rawCpTok, firstP.promptTokens);
      cpStep.tokens = ep.checkpointTokens;
      preStart = ep.cpIdx + 1;
    }
    const preSteps = [];
    for (let i = preStart; i < firstP.idx; i++) {
      if (steps[i].cat !== "checkpoint" && !steps[i].excludeFromPrompt) preSteps.push(steps[i]);
    }
    const preBudget = Math.max(0, firstP.promptTokens - ep.checkpointTokens);
    const preRawSum = preSteps.reduce((acc, s) => acc + s.estTokens, 0);
    if (preRawSum <= preBudget) {
      for (const s of preSteps) s.tokens = s.estTokens;
      ep.baselineTokens = preBudget - preRawSum;
    } else {
      const alloc = distributeInteger(
        preBudget,
        preSteps.map((s) => Math.max(1, s.estTokens))
      );
      for (let k = 0; k < preSteps.length; k++) preSteps[k].tokens = alloc[k];
      ep.baselineTokens = 0;
    }
    for (let k = 0; k < epPlanners.length - 1; k++) {
      const prevP = epPlanners[k];
      const currP = epPlanners[k + 1];
      const intervalSteps = steps.slice(prevP.idx, currP.idx).filter((s) => !s.excludeFromPrompt);
      const sameModel = (prevP.model || "") === (currP.model || "");
      if (!sameModel) {
        for (const st of intervalSteps) st.tokens = st.estTokens;
        continue;
      }
      const delta = currP.promptTokens - prevP.promptTokens;
      if (delta > 0 && intervalSteps.length > 0) {
        const alloc = distributeInteger(
          delta,
          intervalSteps.map((s) => Math.max(1, s.estTokens))
        );
        for (let m = 0; m < intervalSteps.length; m++) {
          intervalSteps[m].tokens = alloc[m];
        }
      } else if (intervalSteps.length > 0) {
        for (const st of intervalSteps) st.tokens = st.estTokens;
      }
    }
    if (isActive) {
      currentPromptTokens = latestP.promptTokens;
      hasPendingTail = false;
      for (let i = latestP.idx + 1; i < ep.endIdx; i++) {
        if (!steps[i].excludeFromPrompt) {
          hasPendingTail = true;
          break;
        }
      }
      for (let i = latestP.idx; i < ep.endIdx; i++) {
        steps[i].tokens = 0;
        if (steps[i].excludeFromPrompt) {
          steps[i].pendingInNextPrompt = false;
          continue;
        }
        steps[i].pendingInNextPrompt = true;
        if (hasPendingTail) pendingTailEstTokens += steps[i].estTokens;
      }
    } else {
      for (let i = latestP.idx; i < ep.endIdx; i++) {
        steps[i].tokens = steps[i].excludeFromPrompt ? 0 : steps[i].estTokens;
      }
    }
    for (const p of epPlanners) {
      const rawCat = emptyBreakdown();
      let baseTok = ep.baselineTokens;
      let cpTok = ep.checkpointTokens;
      for (let i = ep.startIdx; i < p.idx; i++) {
        const s = steps[i];
        if (s.cat === "checkpoint") continue;
        rawCat[s.cat] += s.tokens;
      }
      if (baseTok + cpTok > p.promptTokens) {
        const actualFive = rawCat.user + rawCat.inject + rawCat.skill + rawCat.assistant + rawCat.tool;
        if (actualFive > 0) {
          const [bAdj, cAdj, uA, iA, sA, aA, tA] = distributeInteger(p.promptTokens, [
            baseTok,
            cpTok,
            rawCat.user,
            rawCat.inject,
            rawCat.skill,
            rawCat.assistant,
            rawCat.tool
          ]);
          baseTok = bAdj;
          cpTok = cAdj;
          rawCat.user = uA;
          rawCat.inject = iA;
          rawCat.skill = sA;
          rawCat.assistant = aA;
          rawCat.tool = tA;
        } else {
          const [bAdj, cAdj] = distributeInteger(p.promptTokens, [baseTok, cpTok]);
          baseTok = bAdj;
          cpTok = cAdj;
          rawCat.user = 0;
          rawCat.inject = 0;
          rawCat.skill = 0;
          rawCat.assistant = 0;
          rawCat.tool = 0;
        }
      } else {
        const targetFive = Math.max(0, p.promptTokens - baseTok - cpTok);
        const actualFive = rawCat.user + rawCat.inject + rawCat.skill + rawCat.assistant + rawCat.tool;
        if (actualFive === 0 && targetFive > 0) {
          baseTok += targetFive;
        } else if (actualFive !== targetFive) {
          const [uA, iA, sA, aA, tA] = distributeInteger(targetFive, [
            rawCat.user,
            rawCat.inject,
            rawCat.skill,
            rawCat.assistant,
            rawCat.tool
          ]);
          rawCat.user = uA;
          rawCat.inject = iA;
          rawCat.skill = sA;
          rawCat.assistant = aA;
          rawCat.tool = tA;
        }
      }
      const bd = {
        system: baseTok,
        checkpoint: cpTok,
        user: rawCat.user,
        inject: rawCat.inject,
        skill: rawCat.skill,
        assistant: rawCat.assistant,
        tool: rawCat.tool
      };
      reqBreakdownByIdx.set(p.idx, bd);
      if (p === latestP && bd.system > 0) {
        lastObservedBaselineTokens = bd.system;
      }
      if (isActive && p === latestP) {
        activeCurrentBreakdown = bd;
      }
    }
    if (isActive) {
      if (ep.cpIdx >= 0) {
        steps[ep.cpIdx].tokens = activeCurrentBreakdown.checkpoint;
      }
      for (const cat of ["user", "inject", "skill", "assistant", "tool"]) {
        const target = activeCurrentBreakdown[cat];
        const catSteps = [];
        let curSum = 0;
        for (let i = ep.startIdx; i < latestP.idx; i++) {
          const st = steps[i];
          if (st.cat === cat && !st.pendingInNextPrompt && !st.excludeFromPrompt) {
            catSteps.push(st);
            curSum += st.tokens;
          }
        }
        if (catSteps.length > 0 && curSum !== target) {
          const scaled = distributeInteger(
            target,
            catSteps.map((st) => Math.max(1, st.tokens || st.estTokens))
          );
          for (let m = 0; m < catSteps.length; m++) {
            catSteps[m].tokens = scaled[m];
          }
        }
      }
    }
  }
  if (currentPromptEstimated && currentPromptTokens > 0) {
    const activeCp = checkpoints.find((c) => c.isActive);
    if (activeCp && activeCp.afterTokens === 0) {
      activeCp.estimatedAfterTokens = currentPromptTokens;
      if (activeCp.beforeTokens > 0) {
        activeCp.estimatedSavedTokens = Math.max(0, activeCp.beforeTokens - currentPromptTokens);
      }
    }
  }
  const tl = buildTimelineAndModels(steps, checkpoints, reqBreakdownByIdx);
  const { requests, events, milestones, models } = tl;
  const art = extractStepArtifacts({ steps, requests, stepToTurnStep: tl.stepToTurnStep, events, milestones });
  const { fileOps, commands, subagents } = art;
  const latestReq = requests.length > 0 ? requests[requests.length - 1] : null;
  const latestModel = latestReq?.model || steps.find((s) => s.model)?.model || "";
  const { contextWindow, maxOutputTokens, windowSource } = inferContextWindow(latestModel);
  const { firstTime, lastTime } = computeStepTimeBounds(steps);
  const activeMs = tl.totalLlmMs + tl.totalToolBusyMs + tl.totalOverheadMs;
  const wallMs = firstTime > 0 && lastTime >= firstTime ? Math.max(lastTime - firstTime, activeMs) : activeMs;
  const overallTps = tl.totalLlmMs > 0 && tl.timedOutputTokens > 0 ? Math.round(tl.timedOutputTokens / (tl.totalLlmMs / 1e3) * 10) / 10 : 0;
  const sessionTotalPromptTokens = tl.sessionInputTokens + tl.sessionCacheReadTokens;
  const sessionCacheHitRate = sessionTotalPromptTokens > 0 ? tl.sessionCacheReadTokens / sessionTotalPromptTokens : 0;
  const activeTotalPromptTokens = tl.activeInputTokens + tl.activeCacheReadTokens;
  const activeCacheHitRate = activeTotalPromptTokens > 0 ? tl.activeCacheReadTokens / activeTotalPromptTokens : 0;
  const latestCacheHitRate = latestReq ? latestReq.cacheHitRate : 0;
  const nodes = buildSurfaceNodes(steps);
  const counts = {
    turns: Math.max(art.humanInputs, requests.length > 0 ? requests[requests.length - 1].turn : 0),
    steps: requests.length,
    totalSteps: steps.length,
    activeSteps: steps.length - activeStartIdx,
    humanInputs: art.humanInputs,
    answers: art.answers,
    skills: art.skillCallsCount,
    toolCalls: art.toolCallsCount,
    commands: commands.length,
    events: events.length,
    injects: events.filter((e) => e.kind === "inject").length,
    compactions: checkpoints.length,
    modelSwitches: tl.modelSwitches,
    errors: art.errorCount,
    fileReads: art.fileReads,
    fileWrites: art.fileWrites,
    fileSearches: art.fileSearches,
    fileImages: art.fileImages
  };
  const timing = {
    activeMs,
    llmMs: tl.totalLlmMs,
    toolBusyMs: tl.totalToolBusyMs,
    overheadMs: tl.totalOverheadMs,
    idleCarvedMs: tl.totalIdleCarvedMs,
    wallMs,
    outputTokens: tl.totalOutputTokens,
    timedOutputTokens: tl.timedOutputTokens,
    tps: overallTps,
    llmCalls: requests.length,
    toolCalls: art.toolCallsCount,
    spans: tl.timingSpans
  };
  const workspaceRoots = inferWorkspaceRoots(fileOps, commands);
  const activeWorkspaceDirs = collectWorkspaceDirs(fileOps, commands);
  const primaryWorkspaceRoot = workspaceRoots[0];
  if (project && primaryWorkspaceRoot) registerProjectName(project, primaryWorkspaceRoot, true);
  const isSubagentSession = isSubagent || isSubagentTranscriptSteps(steps);
  if (!isSubagentSession) {
    for (let idx = 0; idx < checkpoints.length; idx++) {
      const cp = checkpoints[idx];
      const cpStepIdx = cpIndices[idx];
      if (cp.beforeTokens <= 0) continue;
      if (cpStepIdx !== void 0 && isManualCompactCheckpoint(steps, cpStepIdx)) continue;
      let cpModel = "";
      for (let i = requests.length - 1; i >= 0; i--) {
        if (requests[i].seq < cp.stepIndex && requests[i].model) {
          cpModel = requests[i].model;
          break;
        }
      }
      if (!cpModel && cp.model) cpModel = cp.model;
      if (!cpModel && models.length <= 1) cpModel = latestModel;
      if (!cpModel) continue;
      const cpWin = inferContextWindow(cpModel).contextWindow;
      recordCompactionObservation(cpModel, conversationId, cp.stepIndex, cp.beforeTokens, cpWin, {
        persist: persistCompaction
      });
    }
  }
  const compactionInfo = resolveCompactionThreshold(latestModel, contextWindow, maxOutputTokens);
  const latestCpTime = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1].time : 0;
  const lastActivityTime = Math.max(latestReq ? latestReq.time : 0, latestCpTime);
  return {
    conversationId,
    found: true,
    title,
    etag,
    sourceFile,
    updatedAt: lastTime ? new Date(lastTime).toISOString() : (/* @__PURE__ */ new Date()).toISOString(),
    summary: {
      model: latestModel,
      shortModel: shortModelName(latestModel),
      contextWindow,
      maxOutputTokens,
      windowSource,
      compactionThreshold: compactionInfo.threshold,
      compactionThresholdSource: compactionInfo.source,
      compactionThresholdSamples: compactionInfo.samples,
      currentPromptTokens,
      ...currentPromptEstimated ? { currentPromptEstimated: true } : {},
      inputTokens: latestReq ? latestReq.inputTokens : 0,
      cacheReadTokens: latestReq ? latestReq.cacheReadTokens : 0,
      sessionInputTokens: tl.sessionInputTokens,
      sessionCacheReadTokens: tl.sessionCacheReadTokens,
      sessionTotalPromptTokens,
      sessionCacheHitRate,
      activeInputTokens: tl.activeInputTokens,
      activeCacheReadTokens: tl.activeCacheReadTokens,
      activeCacheHitRate,
      latestCacheHitRate,
      latestOutputTokens: latestReq ? latestReq.outputTokens : 0,
      totalOutputTokens: tl.totalOutputTokens,
      totalBilledTokens: sessionTotalPromptTokens + tl.totalOutputTokens,
      isMultiModel: models.length > 1,
      modelSwitches: tl.modelSwitches,
      activeModelSwitches: tl.activeModelSwitches,
      switchColdPrefillTokens: tl.switchColdPrefillTokensTotal,
      activeSwitchColdPrefillTokens: tl.activeSwitchColdPrefillTokensTotal,
      hasPendingTail,
      pendingTailEstTokens,
      firstTimestamp: firstTime ? new Date(firstTime).toISOString() : "",
      lastTimestamp: lastTime ? new Date(lastTime).toISOString() : "",
      ...lastActivityTime > 0 ? { lastActivityTime } : {},
      generatedReasoning: tl.generatedReasoning,
      generatedAnswerTokens: tl.generatedAnswerTokens,
      generatedCallTokens: tl.generatedCallTokens,
      running,
      project,
      workspaceRoot: primaryWorkspaceRoot,
      hasFleet: subagents.length > 0,
      subagentCount: subagents.filter((sub) => !isNonSuccessStatus(sub.status) || Boolean(sub.conversationId)).length
    },
    counts,
    current: activeCurrentBreakdown,
    models,
    requests,
    nodes,
    events,
    milestones,
    fileOps,
    commands,
    timing,
    checkpoints,
    toolTally: art.toolTally,
    commandTally: art.commandTally,
    skillTally: art.skillTally,
    mcpTally: art.mcpTally,
    subagents,
    localConfigRef: includeLocalConfig ? getLocalConfigRef(workspaceRoots, forceLocalConfig, activeWorkspaceDirs) : null
  };
}
function setParseCache(path, entry) {
  parseCache.delete(path);
  parseCache.set(path, entry);
  if (parseCache.size > CACHE_MAX_ENTRIES) {
    const oldest = parseCache.keys().next().value;
    if (oldest !== void 0) parseCache.delete(oldest);
  }
}
function pruneIncrementalStates(keepPath) {
  let count = 0;
  let totalBytes = 0;
  for (const entry of parseCache.values()) {
    if (entry.incremental) {
      count++;
      totalBytes += entry.incremental.committedOffset;
    }
  }
  if (count <= INCREMENTAL_MAX_ENTRIES && totalBytes <= INCREMENTAL_MAX_TOTAL_BYTES) return;
  for (const [p, entry] of parseCache.entries()) {
    if (count <= INCREMENTAL_MAX_ENTRIES && totalBytes <= INCREMENTAL_MAX_TOTAL_BYTES) break;
    if (!entry.incremental || p === keepPath) continue;
    totalBytes -= entry.incremental.committedOffset;
    count--;
    entry.incremental = void 0;
  }
}
function analyzeConversation(appData, convId, options = {}) {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return null;
  const { path, sourceFile, stat: stat2 } = resolved;
  const key = `${path}:${stat2.mtime}:${stat2.size}:${stat2.ino}`;
  const hit = parseCache.get(path);
  if (hit && hit.key === key) {
    const s0 = hit.snapshot.summary;
    const now = Date.now();
    const latestComp = resolveCompactionThreshold(s0.model, s0.contextWindow, s0.maxOutputTokens);
    const wantCfg = options.includeLocalConfig !== false;
    const cfgStale = wantCfg && (!hit.snapshot.localConfigRef || options.forceLocalConfig === true || now - hit.localConfigBuiltAt >= LOCAL_CONFIG_TTL_MS);
    const needComp = s0.compactionThreshold !== latestComp.threshold || s0.compactionThresholdSource !== latestComp.source || s0.compactionThresholdSamples !== latestComp.samples;
    if (cfgStale || needComp) {
      if (cfgStale) hit.localConfigBuiltAt = now;
      hit.snapshot = {
        ...hit.snapshot,
        summary: needComp ? {
          ...s0,
          compactionThreshold: latestComp.threshold,
          compactionThresholdSource: latestComp.source,
          compactionThresholdSamples: latestComp.samples
        } : s0,
        ...cfgStale ? {
          localConfigRef: getLocalConfigRef(
            inferWorkspaceRoots(hit.snapshot.fileOps, hit.snapshot.commands),
            options.forceLocalConfig === true,
            collectWorkspaceDirs(hit.snapshot.fileOps, hit.snapshot.commands)
          )
        } : {}
      };
    }
    setParseCache(path, hit);
    const snap = hit.snapshot;
    const needTitle = options.title !== void 0 && options.title !== snap.title;
    const needRunning = options.running !== void 0 && options.running !== snap.summary.running;
    const needProject = options.project !== void 0 && options.project !== snap.summary.project;
    if (needTitle || needRunning || needProject) {
      return {
        ...snap,
        title: options.title !== void 0 ? options.title : snap.title,
        summary: {
          ...snap.summary,
          running: options.running !== void 0 ? options.running : snap.summary.running,
          project: options.project !== void 0 ? options.project : snap.summary.project
        }
      };
    }
    return snap;
  }
  const readRes = readTranscriptIncremental(path, hit?.incremental);
  if (!readRes) return null;
  const { rawSteps, offsets, stat: actualStat } = readRes;
  const actualKey = `${path}:${actualStat.mtime}:${actualStat.size}:${actualStat.ino}`;
  const etag = `${convId}|${sourceFile}|${actualStat.mtime}:${actualStat.size}:${actualStat.ino}`;
  const includeCfg = options.includeLocalConfig !== false;
  const cachedMeta = peekCachedConvMeta(convId);
  const isSubagent = options.isSubagent === true || Boolean(cachedMeta?.parentConversationId && cachedMeta.parentConversationId !== convId);
  const matchedToolByStep = /* @__PURE__ */ new Map();
  const snapshot = buildContextSnapshot(rawSteps, {
    conversationId: convId,
    sourceFile,
    etag,
    title: options.title,
    running: options.running,
    project: options.project,
    includeLocalConfig: includeCfg,
    forceLocalConfig: options.forceLocalConfig === true,
    isSubagent,
    persistCompaction: true,
    matchedToolOut: matchedToolByStep
  });
  if (options.cacheOnMiss !== false) {
    const offsetMap = /* @__PURE__ */ new Map();
    for (const off of offsets) offsetMap.set(off.stepIndex, off);
    const keepIncremental = (options.retainIncremental !== false || Boolean(hit?.incremental)) && readRes.state.committedOffset <= INCREMENTAL_MAX_TOTAL_BYTES;
    setParseCache(path, {
      key: actualKey,
      path,
      sourceFile,
      offsets,
      offsetMap,
      matchedToolByStep,
      localConfigBuiltAt: includeCfg ? Date.now() : 0,
      snapshot,
      ...keepIncremental ? { incremental: readRes.state } : {}
    });
    if (keepIncremental) pruneIncrementalStates(path);
  }
  return snapshot;
}
function loadStepDetail(appData, convId, stepIndex) {
  const snap = analyzeConversation(appData, convId, { includeLocalConfig: false });
  if (!snap) return null;
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return null;
  const cached = parseCache.get(resolved.path);
  if (!cached) return null;
  const offsetEntry = cached.offsetMap.get(stepIndex);
  if (!offsetEntry) return null;
  const detail = readStepDetail(resolved.path, offsetEntry);
  if (!detail) return null;
  const cachedTool = cached.matchedToolByStep.get(stepIndex);
  return {
    found: true,
    conversationId: convId,
    stepIndex,
    sourceFile: resolved.sourceFile,
    step: detail.step,
    matchedTool: cachedTool ? { name: cachedTool.name, label: cachedTool.label, args: cachedTool.args } : null,
    truncatedDisplay: detail.truncatedDisplay || Boolean(cachedTool?.truncated)
  };
}

// src/server/insights/schema.ts
var DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
var CACHE_FORMAT_VERSION = 1;
var INDEX_CALC_VERSION = 1;
function emptyBilledSlices() {
  return {
    system: 0,
    checkpoint: 0,
    user: 0,
    inject: 0,
    skill: 0,
    toolCalls: 0,
    thinking: 0,
    answers: 0
  };
}
function emptyDayData() {
  return {
    billedTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    timedOutputTokens: 0,
    turns: 0,
    userTurns: 0,
    toolCalls: 0,
    llmCalls: 0,
    compactions: 0,
    activeMs: 0,
    llmMs: 0,
    toolBusyMs: 0,
    overheadMs: 0,
    idleCarvedMs: 0,
    wallMs: 0,
    billedSlices: emptyBilledSlices(),
    skills: /* @__PURE__ */ Object.create(null),
    skillTokens: /* @__PURE__ */ Object.create(null),
    tools: /* @__PURE__ */ Object.create(null),
    toolTokens: /* @__PURE__ */ Object.create(null),
    cmds: /* @__PURE__ */ Object.create(null),
    cmdDurationMs: /* @__PURE__ */ Object.create(null),
    models: /* @__PURE__ */ Object.create(null),
    cacheSurvival: /* @__PURE__ */ Object.create(null)
  };
}
function ownNum(rec, key) {
  if (!rec || !Object.prototype.hasOwnProperty.call(rec, key)) return 0;
  const v = Number(rec[key]);
  return Number.isFinite(v) ? v : 0;
}
function sanitizeNumMapStrict(raw) {
  if (!isPlainObj(raw)) return null;
  const out = /* @__PURE__ */ Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    if (isUnsafeObjectKey(k)) continue;
    if (!isFiniteNum(v)) return null;
    out[k] = v;
  }
  return out;
}
function isPlainObj(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}
var BREAKDOWN_KEYS = [
  "system",
  "checkpoint",
  "user",
  "inject",
  "skill",
  "assistant",
  "tool"
];
function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}
function sanitizeModelsMap(raw) {
  if (!isPlainObj(raw)) return null;
  const out = /* @__PURE__ */ Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    if (isUnsafeObjectKey(k)) continue;
    if (!isPlainObj(v)) return null;
    if (typeof v.shortName !== "string" || !isFiniteNum(v.tokens) || !isFiniteNum(v.inputTokens) || !isFiniteNum(v.cacheReadTokens) || !isFiniteNum(v.outputTokens) || !isFiniteNum(v.timedOutputTokens) || !isFiniteNum(v.thinkingTokens) || !isFiniteNum(v.llmMs) || !isFiniteNum(v.calls)) {
      return null;
    }
    out[k] = {
      shortName: v.shortName,
      tokens: v.tokens,
      inputTokens: v.inputTokens,
      cacheReadTokens: v.cacheReadTokens,
      outputTokens: v.outputTokens,
      timedOutputTokens: v.timedOutputTokens,
      thinkingTokens: v.thinkingTokens,
      llmMs: v.llmMs,
      calls: v.calls
    };
  }
  return out;
}
function sanitizeBilledSlices(raw) {
  if (!isPlainObj(raw)) return null;
  const out = emptyBilledSlices();
  for (const key of RING_ORDER) {
    const val = raw[key];
    if (!isFiniteNum(val)) return null;
    out[key] = val;
  }
  return out;
}
var CACHE_SURVIVAL_FAMILY_SET = new Set(CACHE_SURVIVAL_FAMILIES);
function sanitizeCacheSurvivalMap(raw) {
  if (!isPlainObj(raw)) return null;
  const out = /* @__PURE__ */ Object.create(null);
  for (const [fam, bucketsRaw] of Object.entries(raw)) {
    if (isUnsafeObjectKey(fam) || !CACHE_SURVIVAL_FAMILY_SET.has(fam) || !isPlainObj(bucketsRaw)) {
      return null;
    }
    const famMap = /* @__PURE__ */ Object.create(null);
    for (const [bKey, tuple] of Object.entries(bucketsRaw)) {
      if (isUnsafeObjectKey(bKey) || !CACHE_SURVIVAL_BUCKET_KEY_SET.has(bKey) || !Array.isArray(tuple) || tuple.length !== 3) {
        return null;
      }
      const [tot, alive, zero] = tuple;
      if (!isFiniteNum(tot) || !isFiniteNum(alive) || !isFiniteNum(zero) || !Number.isInteger(tot) || !Number.isInteger(alive) || !Number.isInteger(zero) || tot < 0 || alive < 0 || zero < 0 || alive > tot || zero > tot || alive + zero > tot) {
        return null;
      }
      if (tot > 0) {
        famMap[bKey] = [tot, alive, zero];
      }
    }
    if (Object.keys(famMap).length > 0) {
      out[fam] = famMap;
    }
  }
  return out;
}
function addSurvivalTuple(target, family, bucket, totalDelta, aliveDelta, zeroDelta) {
  if (totalDelta <= 0) return;
  let famMap = Object.prototype.hasOwnProperty.call(target, family) ? target[family] : void 0;
  if (!famMap) {
    famMap = /* @__PURE__ */ Object.create(null);
    target[family] = famMap;
  }
  const cur = Object.prototype.hasOwnProperty.call(famMap, bucket) ? famMap[bucket] : void 0;
  if (cur) {
    cur[0] += totalDelta;
    cur[1] += aliveDelta;
    cur[2] += zeroDelta;
  } else {
    famMap[bucket] = [totalDelta, aliveDelta, zeroDelta];
  }
}
function sanitizeBreakdown(raw) {
  if (!isPlainObj(raw)) return null;
  const out = {};
  for (const key of BREAKDOWN_KEYS) {
    const val = raw[key];
    if (!isFiniteNum(val)) return null;
    out[key] = val;
  }
  return out;
}
function sanitizeLoadedSession(expectedId, raw) {
  if (!isPlainObj(raw)) return null;
  if (raw.id !== expectedId || !raw.id || isUnsafeObjectKey(raw.id)) return null;
  if (!isFiniteNum(raw.v) || !Number.isInteger(raw.v) || raw.v < 0) return null;
  if (!isFiniteNum(raw.mtime) || !isFiniteNum(raw.size) || !isFiniteNum(raw.createdAt) || !isFiniteNum(raw.updatedAt) || !isFiniteNum(raw.turns) || !isFiniteNum(raw.steps) || !isFiniteNum(raw.billedTokens) || !isFiniteNum(raw.inputTokens) || !isFiniteNum(raw.cacheReadTokens) || !isFiniteNum(raw.outputTokens) || !isFiniteNum(raw.timedOutputTokens) || !isFiniteNum(raw.currentPromptTokens) || !isFiniteNum(raw.contextWindow) || !isFiniteNum(raw.cacheHitRate) || !isFiniteNum(raw.compactions) || !isFiniteNum(raw.activeMs) || !isFiniteNum(raw.llmMs) || !isFiniteNum(raw.toolBusyMs) || !isFiniteNum(raw.overheadMs) || !isFiniteNum(raw.idleCarvedMs) || !isFiniteNum(raw.wallMs) || !isFiniteNum(raw.llmCalls) || !isFiniteNum(raw.toolCalls)) {
    return null;
  }
  if (typeof raw.model !== "string" || typeof raw.shortModel !== "string" || typeof raw.lastUser !== "string" || typeof raw.firstSnippet !== "string") {
    return null;
  }
  if (raw.workspaceRoot !== void 0 && typeof raw.workspaceRoot !== "string") return null;
  if (raw.projectId !== void 0 && typeof raw.projectId !== "string") return null;
  if (raw.projectName !== void 0 && typeof raw.projectName !== "string") return null;
  if (raw.projectPath !== void 0 && typeof raw.projectPath !== "string") return null;
  if (raw.deletedAt !== void 0 && (!isFiniteNum(raw.deletedAt) || raw.deletedAt < 0)) return null;
  if (raw.isSubagent !== void 0 && typeof raw.isSubagent !== "boolean") return null;
  let parentId;
  if (raw.parentId !== void 0) {
    if (typeof raw.parentId !== "string" || !ID_RE.test(raw.parentId) || raw.parentId === raw.id || isUnsafeObjectKey(raw.parentId)) {
      return null;
    }
    parentId = raw.parentId;
  }
  let childIds;
  if (raw.childIds !== void 0) {
    if (!Array.isArray(raw.childIds)) return null;
    const seen = /* @__PURE__ */ new Set();
    const cleanChildren = [];
    for (const item of raw.childIds) {
      if (typeof item !== "string" || !ID_RE.test(item) || item === raw.id || isUnsafeObjectKey(item)) {
        return null;
      }
      if (!seen.has(item)) {
        seen.add(item);
        cleanChildren.push(item);
      }
    }
    if (cleanChildren.length > 0) childIds = cleanChildren;
  }
  const breakdown = sanitizeBreakdown(raw.breakdown);
  const billedSlices = sanitizeBilledSlices(raw.billedSlices);
  if (!breakdown || !billedSlices) return null;
  const skills = sanitizeNumMapStrict(raw.skills);
  const skillTokens = sanitizeNumMapStrict(raw.skillTokens);
  const tools = sanitizeNumMapStrict(raw.tools);
  const toolTokens = sanitizeNumMapStrict(raw.toolTokens);
  const cmds = sanitizeNumMapStrict(raw.cmds);
  const cmdDurationMs = sanitizeNumMapStrict(raw.cmdDurationMs);
  if (!isPlainObj(raw.daily) || !skills || !skillTokens || !tools || !toolTokens || !cmds || !cmdDurationMs) {
    return null;
  }
  const daily = /* @__PURE__ */ Object.create(null);
  for (const [day, d] of Object.entries(raw.daily)) {
    if (!isValidDateKey(day) || !isPlainObj(d)) return null;
    if (!isFiniteNum(d.billedTokens) || !isFiniteNum(d.inputTokens) || !isFiniteNum(d.cacheReadTokens) || !isFiniteNum(d.outputTokens) || !isFiniteNum(d.timedOutputTokens) || !isFiniteNum(d.turns) || !isFiniteNum(d.userTurns) || !isFiniteNum(d.toolCalls) || !isFiniteNum(d.llmCalls) || !isFiniteNum(d.compactions) || !isFiniteNum(d.activeMs) || !isFiniteNum(d.llmMs) || !isFiniteNum(d.toolBusyMs) || !isFiniteNum(d.overheadMs) || !isFiniteNum(d.idleCarvedMs) || !isFiniteNum(d.wallMs)) {
      return null;
    }
    const daySlices = sanitizeBilledSlices(d.billedSlices);
    const daySkills = sanitizeNumMapStrict(d.skills);
    const daySkillTokens = sanitizeNumMapStrict(d.skillTokens);
    const dayTools = sanitizeNumMapStrict(d.tools);
    const dayToolTokens = sanitizeNumMapStrict(d.toolTokens);
    const dayCmds = sanitizeNumMapStrict(d.cmds);
    const dayCmdDurationMs = sanitizeNumMapStrict(d.cmdDurationMs);
    const dayModels = sanitizeModelsMap(d.models);
    const daySurvival = sanitizeCacheSurvivalMap(d.cacheSurvival);
    if (!daySlices || !daySkills || !daySkillTokens || !dayTools || !dayToolTokens || !dayCmds || !dayCmdDurationMs || !dayModels || !daySurvival) {
      return null;
    }
    daily[day] = {
      billedTokens: d.billedTokens,
      inputTokens: d.inputTokens,
      cacheReadTokens: d.cacheReadTokens,
      outputTokens: d.outputTokens,
      timedOutputTokens: d.timedOutputTokens,
      turns: d.turns,
      userTurns: d.userTurns,
      toolCalls: d.toolCalls,
      llmCalls: d.llmCalls,
      compactions: d.compactions,
      activeMs: d.activeMs,
      llmMs: d.llmMs,
      toolBusyMs: d.toolBusyMs,
      overheadMs: d.overheadMs,
      idleCarvedMs: d.idleCarvedMs,
      wallMs: d.wallMs,
      billedSlices: daySlices,
      skills: daySkills,
      skillTokens: daySkillTokens,
      tools: dayTools,
      toolTokens: dayToolTokens,
      cmds: dayCmds,
      cmdDurationMs: dayCmdDurationMs,
      models: dayModels,
      cacheSurvival: daySurvival
    };
  }
  if (!isPlainObj(raw.hourly)) return null;
  const hourly = /* @__PURE__ */ Object.create(null);
  for (const [hr, h] of Object.entries(raw.hourly)) {
    if (isUnsafeObjectKey(hr) || !isPlainObj(h)) return null;
    if (!isFiniteNum(h.billedTokens) || !isFiniteNum(h.turns) || !isFiniteNum(h.toolCalls)) return null;
    hourly[hr] = { billedTokens: h.billedTokens, turns: h.turns, toolCalls: h.toolCalls };
  }
  const models = sanitizeModelsMap(raw.models);
  const cacheSurvival = sanitizeCacheSurvivalMap(raw.cacheSurvival);
  if (!models || !cacheSurvival) return null;
  const deletedAt = typeof raw.deletedAt === "number" && raw.deletedAt > 0 ? raw.deletedAt : void 0;
  return {
    v: raw.v,
    id: raw.id,
    mtime: raw.mtime,
    size: raw.size,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    model: raw.model,
    shortModel: raw.shortModel,
    turns: raw.turns,
    steps: raw.steps,
    billedTokens: raw.billedTokens,
    inputTokens: raw.inputTokens,
    cacheReadTokens: raw.cacheReadTokens,
    outputTokens: raw.outputTokens,
    timedOutputTokens: raw.timedOutputTokens,
    currentPromptTokens: raw.currentPromptTokens,
    contextWindow: raw.contextWindow,
    cacheHitRate: raw.cacheHitRate,
    compactions: raw.compactions,
    activeMs: raw.activeMs,
    llmMs: raw.llmMs,
    toolBusyMs: raw.toolBusyMs,
    overheadMs: raw.overheadMs,
    idleCarvedMs: raw.idleCarvedMs,
    wallMs: raw.wallMs,
    llmCalls: raw.llmCalls,
    toolCalls: raw.toolCalls,
    breakdown,
    billedSlices,
    lastUser: deletedAt ? "" : raw.lastUser,
    firstSnippet: deletedAt ? "" : raw.firstSnippet,
    workspaceRoot: raw.workspaceRoot,
    ...raw.projectId ? { projectId: raw.projectId } : {},
    ...raw.projectName ? { projectName: raw.projectName } : {},
    ...raw.projectPath ? { projectPath: raw.projectPath } : {},
    ...deletedAt ? { deletedAt } : {},
    ...raw.isSubagent ? { isSubagent: true } : {},
    ...parentId ? { parentId } : {},
    ...childIds ? { childIds } : {},
    daily,
    hourly,
    skills,
    skillTokens,
    tools,
    toolTokens,
    cmds,
    cmdDurationMs,
    models,
    cacheSurvival
  };
}
function toLocalHourKey(ts) {
  const dateKey = toLocalDateKey(ts);
  if (!dateKey) return "";
  const d = new Date(ts);
  const h = String(d.getHours()).padStart(2, "0");
  return `${dateKey} ${h}`;
}
function weekStartOf(dayStr) {
  const d = /* @__PURE__ */ new Date(`${dayStr}T00:00:00`);
  if (!Number.isFinite(d.getTime())) return dayStr;
  const wd = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - wd);
  return toLocalDateKey(d.getTime());
}
function sanitizeParentId(raw, selfId) {
  if (!raw || raw === selfId || !ID_RE.test(raw) || isUnsafeObjectKey(raw)) return "";
  return raw;
}
function dateDaysAgo(daysAgo, now = /* @__PURE__ */ new Date()) {
  const d = new Date(now.getTime());
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return toLocalDateKey(d.getTime());
}
function isValidDateKey(s) {
  if (!s || !DATE_KEY_RE.test(s)) return false;
  const d = /* @__PURE__ */ new Date(`${s}T00:00:00`);
  return Number.isFinite(d.getTime()) && toLocalDateKey(d.getTime()) === s;
}
function resolveRange(preset, customFrom, customTo, now = /* @__PURE__ */ new Date()) {
  const today = dateDaysAgo(0, now);
  if (preset === "today") return { from: today, to: today, sliceByDay: true, isCustomValid: false };
  if (preset === "7d") return { from: dateDaysAgo(6, now), to: today, sliceByDay: true, isCustomValid: false };
  if (preset === "30d") return { from: dateDaysAgo(29, now), to: today, sliceByDay: true, isCustomValid: false };
  if (preset === "custom" && isValidDateKey(customFrom) && isValidDateKey(customTo)) {
    const [from, to] = customFrom <= customTo ? [customFrom, customTo] : [customTo, customFrom];
    return { from, to, sliceByDay: true, isCustomValid: true };
  }
  return { from: "2000-01-01", to: today, sliceByDay: false, isCustomValid: false };
}

// src/server/insights/sessionStats.ts
import { existsSync as existsSync6 } from "node:fs";

// src/server/insights/subagentUsage.ts
import { existsSync as existsSync5, readFileSync as readFileSync5 } from "node:fs";
import { join as join8 } from "node:path";
function readSwarmMembers(appData, convId) {
  if (!appData || !convId || !ID_RE.test(convId)) return [];
  const membersPath = join8(appData, "brain", convId, ".system_generated", "swarm", "members.json");
  if (!existsSync5(membersPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync5(membersPath, "utf-8"));
    if (!isPlainObj(parsed) || !isPlainObj(parsed.members)) return [];
    const out = [];
    const seen = /* @__PURE__ */ new Set();
    for (const [rosterName, m] of Object.entries(parsed.members)) {
      if (!isPlainObj(m)) continue;
      const cid = typeof m.conversation_id === "string" ? m.conversation_id : "";
      if (!cid || cid === convId || !ID_RE.test(cid) || isUnsafeObjectKey(cid) || seen.has(cid)) continue;
      seen.add(cid);
      const role = typeof m.role === "string" ? m.role.trim() : "";
      const cleanName = rosterName.trim();
      const label = cleanName && role && role.toLowerCase() !== cleanName.toLowerCase() ? `${cleanName} \xB7 ${role}` : cleanName || role || cid.slice(0, 8);
      out.push({ id: cid, label });
    }
    return out;
  } catch {
    return [];
  }
}
function readSwarmChildIds(appData, convId) {
  return readSwarmMembers(appData, convId).map((m) => m.id);
}
var SUBAGENT_USAGE_CACHE_MAX = 1024;
var subagentUsageCache = /* @__PURE__ */ new Map();
function setSubagentUsageCache(id, entry) {
  subagentUsageCache.delete(id);
  subagentUsageCache.set(id, entry);
  if (subagentUsageCache.size > SUBAGENT_USAGE_CACHE_MAX) {
    const oldest = subagentUsageCache.keys().next().value;
    if (oldest !== void 0) subagentUsageCache.delete(oldest);
  }
}
function summarizeSessionSubagentUsageFromLedger(appDataDirs, rootId, rootSnap, indexMap2) {
  const convMetaMap = getAllCachedConvMeta();
  const locatedCache = /* @__PURE__ */ new Map();
  const locateTranscript = (id) => {
    if (locatedCache.has(id)) return locatedCache.get(id);
    for (const dir of appDataDirs) {
      const resolved = resolveTranscriptPath(dir, id);
      if (resolved) {
        const info = {
          appData: dir,
          sig: `${resolved.path}:${resolved.stat.mtime}:${resolved.stat.size}:${resolved.stat.ino}`
        };
        locatedCache.set(id, info);
        return info;
      }
    }
    locatedCache.set(id, null);
    return null;
  };
  const labelMap = /* @__PURE__ */ new Map();
  const queued = /* @__PURE__ */ new Set([rootId]);
  const visited = /* @__PURE__ */ new Set();
  const queue = [{ id: rootId, snap: rootSnap }];
  const enqueueChild = (rawCid, label) => {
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
  const metaChildren = /* @__PURE__ */ new Map();
  for (const m of convMetaMap.values()) {
    if (m.id === rootId) continue;
    const pid = sanitizeParentId(m.parentConversationId, m.id);
    if (pid) {
      const list = metaChildren.get(pid);
      if (list) list.push({ id: m.id, title: m.title });
      else metaChildren.set(pid, [{ id: m.id, title: m.title }]);
    } else if (m.rootConversationId === rootId) {
      enqueueChild(m.id, m.title || void 0);
    }
  }
  const ledgerChildren = /* @__PURE__ */ new Map();
  const addLedgerEdge = (pid, cid) => {
    const clean = sanitizeParentId(cid, pid);
    if (!clean) return;
    const list = ledgerChildren.get(pid);
    if (list) list.push(clean);
    else ledgerChildren.set(pid, [clean]);
  };
  for (const [id, s] of indexMap2.entries()) {
    if (s.parentId) addLedgerEdge(s.parentId, id);
    if (s.childIds) {
      for (const cid of s.childIds) addLedgerEdge(id, cid);
    }
  }
  const items = [];
  let totalBilled = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let scannedChildren = 0;
  const MAX_SCAN = 256;
  let truncated = false;
  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur.id)) continue;
    if (cur.id !== rootId && scannedChildren >= MAX_SCAN) {
      truncated = true;
      break;
    }
    visited.add(cur.id);
    if (cur.id !== rootId) scannedChildren++;
    const located = locateTranscript(cur.id);
    const curAppData = located?.appData ?? null;
    let curUsage = null;
    if (cur.snap) {
      curUsage = {
        sig: located?.sig || "",
        billed: cur.snap.summary.totalBilledTokens,
        input: cur.snap.summary.sessionInputTokens,
        cacheRead: cur.snap.summary.sessionCacheReadTokens,
        output: cur.snap.summary.totalOutputTokens,
        shortModel: cur.snap.summary.shortModel,
        subagents: cur.snap.subagents.map((sub) => ({
          conversationId: sub.conversationId,
          label: sub.role || sub.typeName || void 0
        }))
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
          isSubagent: true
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
              label: sub.role || sub.typeName || void 0
            }))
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
      for (const mk of metaKids) enqueueChild(mk.id, mk.title || void 0);
    }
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
    let shortModel = "";
    let deleted = false;
    if (curUsage) {
      billed = curUsage.billed;
      input = curUsage.input;
      cacheRead = curUsage.cacheRead;
      output = curUsage.output;
      shortModel = curUsage.shortModel;
    } else {
      const ledger = indexMap2.get(cur.id);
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
    const meta = deleted ? void 0 : convMetaMap.get(cur.id);
    const label = labelMap.get(cur.id) || meta?.title || cur.id.slice(0, 8);
    items.push({
      id: cur.id,
      label,
      shortModel,
      billedTokens: billed,
      inputTokens: input,
      cacheReadTokens: cacheRead,
      outputTokens: output,
      ...deleted ? { deleted: true } : {}
    });
  }
  if (items.length === 0) return void 0;
  items.sort((a, b) => b.billedTokens - a.billedTokens || a.id.localeCompare(b.id));
  return {
    count: items.length,
    billedTokens: totalBilled,
    inputTokens: totalInput,
    cacheReadTokens: totalCacheRead,
    outputTokens: totalOutput,
    items,
    ...truncated ? { truncated: true } : {}
  };
}

// src/server/insights/sessionStats.ts
function computeIndexedSessionStats(snap, mtime) {
  const daily = /* @__PURE__ */ Object.create(null);
  const hourly = /* @__PURE__ */ Object.create(null);
  const getDay = (day) => {
    if (!Object.prototype.hasOwnProperty.call(daily, day)) {
      daily[day] = emptyDayData();
    }
    return daily[day];
  };
  const getHour = (hr) => {
    if (!Object.prototype.hasOwnProperty.call(hourly, hr)) {
      hourly[hr] = { billedTokens: 0, turns: 0, toolCalls: 0 };
    }
    return hourly[hr];
  };
  const nodeBySeq = /* @__PURE__ */ new Map();
  const nodeIdxBySeq = /* @__PURE__ */ new Map();
  for (let i = 0; i < snap.nodes.length; i++) {
    const n = snap.nodes[i];
    nodeBySeq.set(n.seq, n);
    nodeIdxBySeq.set(n.seq, i);
  }
  const genAnsW = Math.max(0, snap.summary.generatedAnswerTokens || 0);
  const genCallW = Math.max(0, snap.summary.generatedCallTokens || 0);
  let nodeCursor = 0;
  let epochAnsW = 0;
  let epochCallW = 0;
  const sessionSlices = emptyBilledSlices();
  const sessionSurvival = /* @__PURE__ */ Object.create(null);
  const models = /* @__PURE__ */ Object.create(null);
  const daySpan = /* @__PURE__ */ new Map();
  const trackDayTs = (day, ts) => {
    if (!day || !Number.isFinite(ts) || ts <= 0) return;
    const prev = daySpan.get(day);
    if (!prev) daySpan.set(day, { min: ts, max: ts });
    else {
      if (ts < prev.min) prev.min = ts;
      if (ts > prev.max) prev.max = ts;
    }
  };
  const rasterMediaFileSeqs = /* @__PURE__ */ new Set();
  for (const op of snap.fileOps) {
    if (!op.err && (op.tool === "read_file" || op.tool === "view_file") && isRasterImagePath(op.path)) {
      rasterMediaFileSeqs.add(op.seq);
    }
  }
  let cpCursor = 0;
  let sessionTimedOutput = 0;
  let survPrevTime = 0;
  let survPrevCtx = 0;
  let survPrevModel = "";
  let survPrevSeq = -1;
  const resetSurvPrev = () => {
    survPrevTime = 0;
    survPrevCtx = 0;
    survPrevModel = "";
    survPrevSeq = -1;
  };
  for (const r of snap.requests) {
    while (cpCursor < snap.checkpoints.length && snap.checkpoints[cpCursor].stepIndex < r.seq) {
      survPrevTime = snap.checkpoints[cpCursor].time || 0;
      survPrevCtx = 0;
      survPrevModel = "";
      survPrevSeq = -1;
      cpCursor++;
    }
    if (r.isPostCheckpoint) {
      resetSurvPrev();
    }
    const ts = r.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day) {
      resetSurvPrev();
      continue;
    }
    trackDayTs(day, ts);
    const cur = getDay(day);
    const rNodeIdx = nodeIdxBySeq.get(r.seq);
    let intervalHasEphemeral = false;
    let intervalHasRasterMedia = false;
    if (rNodeIdx !== void 0) {
      if (rNodeIdx < nodeCursor) {
        nodeCursor = 0;
        epochAnsW = 0;
        epochCallW = 0;
      }
      while (nodeCursor < rNodeIdx) {
        const n = snap.nodes[nodeCursor++];
        if (n.cat === "checkpoint") {
          epochAnsW = 0;
          epochCallW = 0;
        } else if (n.cat === "assistant") {
          const rawA = Math.max(0, n.answerTokens || 0);
          const rawC = Math.max(0, n.callTokens || 0);
          const weight = n.tokens > 0 ? n.tokens : n.estTokens;
          if (weight > 0 && rawA + rawC > 0) {
            const [aW, cW] = distributeInteger(weight, [rawA, rawC]);
            epochAnsW += aW;
            epochCallW += cW;
          } else if (rawA + rawC > 0) {
            epochAnsW += rawA;
            epochCallW += rawC;
          } else if (weight > 0) {
            epochAnsW += weight;
          }
        }
        if (survPrevSeq >= 0 && n.seq > survPrevSeq && !n.excludeFromPrompt) {
          if (n.type === "EPHEMERAL_MESSAGE") intervalHasEphemeral = true;
          if ((n.mediaCount || 0) > 0 || rasterMediaFileSeqs.has(n.seq)) {
            intervalHasRasterMedia = true;
          }
        }
      }
    }
    if (r.total > 0 && r.time > 0 && survPrevTime > 0 && survPrevCtx >= CACHE_SURVIVAL_MIN_PREV_CTX && r.model && r.model === survPrevModel && r.time >= survPrevTime) {
      const fam = inferCacheSurvivalFamily(r.model);
      const excludedNonIdle = isPromptRewind(survPrevCtx, r.total) || intervalHasEphemeral || fam === "gemini" && intervalHasRasterMedia;
      if (!excludedNonIdle) {
        const bKey = cacheSurvivalBucketForGapMs(r.time - survPrevTime);
        if (bKey) {
          const expectedBase = Math.min(survPrevCtx, r.total);
          const alive = expectedBase > 0 && r.cacheReadTokens / expectedBase >= CACHE_SURVIVAL_ALIVE_RATIO ? 1 : 0;
          const zero = r.cacheReadTokens === 0 ? 1 : 0;
          if (!cur.cacheSurvival) cur.cacheSurvival = /* @__PURE__ */ Object.create(null);
          addSurvivalTuple(cur.cacheSurvival, fam, bKey, 1, alive, zero);
          addSurvivalTuple(sessionSurvival, fam, bKey, 1, alive, zero);
        }
      }
    }
    if (r.total > 0 && r.time > 0) {
      survPrevTime = r.time;
      survPrevCtx = r.total;
      survPrevModel = r.model || "";
      survPrevSeq = r.seq;
    } else {
      resetSurvPrev();
    }
    const reqBilled = r.total + r.outputTokens;
    const reqTimedOut = r.llmMs > 0 ? r.outputTokens : 0;
    sessionTimedOutput += reqTimedOut;
    cur.billedTokens += reqBilled;
    cur.inputTokens += r.inputTokens;
    cur.cacheReadTokens += r.cacheReadTokens;
    cur.outputTokens += r.outputTokens;
    cur.timedOutputTokens = (cur.timedOutputTokens || 0) + reqTimedOut;
    cur.turns += 1;
    cur.llmCalls += 1;
    cur.activeMs += r.activeMs;
    cur.llmMs += r.llmMs;
    cur.toolBusyMs += r.toolBusyMs;
    cur.overheadMs += r.overheadMs;
    let pAns = r.assistant;
    let pCall = 0;
    if (r.assistant > 0) {
      if (epochAnsW + epochCallW > 0) {
        [pAns, pCall] = distributeInteger(r.assistant, [epochAnsW, epochCallW]);
      } else if (genAnsW + genCallW > 0) {
        [pAns, pCall] = distributeInteger(r.assistant, [genAnsW, genCallW]);
      }
    }
    const rNode = nodeBySeq.get(r.seq);
    const rThinkW = Math.max(0, rNode?.reasoningTokens || 0);
    const rAnsW = Math.max(0, rNode?.answerTokens || 0);
    const rCallW = Math.max(0, rNode?.callTokens || 0);
    let outThink = 0;
    let outAns = r.outputTokens;
    let outCall = 0;
    if (r.outputTokens > 0 && rThinkW + rAnsW + rCallW > 0) {
      [outThink, outAns, outCall] = distributeInteger(r.outputTokens, [rThinkW, rAnsW, rCallW]);
    }
    const addSlices = {
      system: r.system,
      checkpoint: r.checkpoint,
      user: r.user,
      inject: r.inject,
      skill: r.skill,
      toolCalls: r.tool + pCall + outCall,
      thinking: outThink,
      answers: pAns + outAns
    };
    for (const key of RING_ORDER) {
      cur.billedSlices[key] += addSlices[key];
      sessionSlices[key] += addSlices[key];
    }
    const mKey = r.model || "unknown";
    if (!isUnsafeObjectKey(mKey)) {
      const shortName = r.shortModel || mKey;
      if (!cur.models) cur.models = /* @__PURE__ */ Object.create(null);
      const dm = Object.prototype.hasOwnProperty.call(cur.models, mKey) ? cur.models[mKey] : {
        shortName,
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        timedOutputTokens: 0,
        thinkingTokens: 0,
        llmMs: 0,
        calls: 0
      };
      dm.tokens += reqBilled;
      dm.inputTokens += r.inputTokens;
      dm.cacheReadTokens += r.cacheReadTokens;
      dm.outputTokens += r.outputTokens;
      dm.timedOutputTokens = (dm.timedOutputTokens || 0) + reqTimedOut;
      dm.thinkingTokens += outThink;
      dm.llmMs += r.llmMs;
      dm.calls += 1;
      cur.models[mKey] = dm;
      const sm = Object.prototype.hasOwnProperty.call(models, mKey) ? models[mKey] : {
        shortName,
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        timedOutputTokens: 0,
        thinkingTokens: 0,
        llmMs: 0,
        calls: 0
      };
      sm.tokens += reqBilled;
      sm.inputTokens += r.inputTokens;
      sm.cacheReadTokens += r.cacheReadTokens;
      sm.outputTokens += r.outputTokens;
      sm.timedOutputTokens = (sm.timedOutputTokens || 0) + reqTimedOut;
      sm.thinkingTokens += outThink;
      sm.llmMs += r.llmMs;
      sm.calls += 1;
      models[mKey] = sm;
    }
    const hr = toLocalHourKey(ts);
    if (hr) {
      const hCur = getHour(hr);
      hCur.billedTokens += reqBilled;
      hCur.turns += 1;
    }
  }
  for (const n of snap.nodes) {
    const ts = n.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day) continue;
    trackDayTs(day, ts);
    const d = getDay(day);
    if (n.type === "USER_INPUT") {
      d.userTurns += 1;
    } else if (n.type === "GENERIC") {
      d.toolCalls += 1;
      const tok = n.pending ? n.estTokens : n.tokens;
      const tName = n.tool || "tool";
      if (!isUnsafeObjectKey(tName)) {
        d.tools[tName] = ownNum(d.tools, tName) + 1;
        if (tok > 0) d.toolTokens[tName] = ownNum(d.toolTokens, tName) + tok;
      }
      if (n.skill && !isUnsafeObjectKey(n.skill)) {
        d.skills[n.skill] = ownNum(d.skills, n.skill) + 1;
        if (tok > 0) d.skillTokens[n.skill] = ownNum(d.skillTokens, n.skill) + tok;
      }
      const hr = toLocalHourKey(ts);
      if (hr) getHour(hr).toolCalls += 1;
    }
  }
  for (const c of snap.commands) {
    const ts = c.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day || !c.program || isUnsafeObjectKey(c.program)) continue;
    trackDayTs(day, ts);
    const d = getDay(day);
    d.cmds[c.program] = ownNum(d.cmds, c.program) + 1;
    if (c.durationMs > 0) {
      d.cmdDurationMs[c.program] = ownNum(d.cmdDurationMs, c.program) + c.durationMs;
    }
  }
  for (const cp of snap.checkpoints) {
    const ts = cp.time || mtime;
    const day = toLocalDateKey(ts) || toLocalDateKey(mtime);
    if (!day) continue;
    trackDayTs(day, ts);
    const cur = getDay(day);
    cur.compactions += 1;
    const cpIn = cp.inputTokens || 0;
    const cpCache = cp.cacheReadTokens || 0;
    const cpOut = cp.outputTokens || 0;
    const cpBilled = cpIn + cpCache + cpOut;
    if (cpBilled > 0) {
      cur.billedTokens += cpBilled;
      cur.inputTokens += cpIn;
      cur.cacheReadTokens += cpCache;
      cur.outputTokens += cpOut;
      cur.billedSlices.checkpoint += cpBilled;
      sessionSlices.checkpoint += cpBilled;
      const mKey = cp.model || snap.summary.model || "unknown";
      if (!isUnsafeObjectKey(mKey)) {
        const shortName = shortModelName(mKey);
        if (!cur.models) cur.models = /* @__PURE__ */ Object.create(null);
        const dm = Object.prototype.hasOwnProperty.call(cur.models, mKey) ? cur.models[mKey] : {
          shortName,
          tokens: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          timedOutputTokens: 0,
          thinkingTokens: 0,
          llmMs: 0,
          calls: 0
        };
        dm.tokens += cpBilled;
        dm.inputTokens += cpIn;
        dm.cacheReadTokens += cpCache;
        dm.outputTokens += cpOut;
        cur.models[mKey] = dm;
        const sm = Object.prototype.hasOwnProperty.call(models, mKey) ? models[mKey] : {
          shortName,
          tokens: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          timedOutputTokens: 0,
          thinkingTokens: 0,
          llmMs: 0,
          calls: 0
        };
        sm.tokens += cpBilled;
        sm.inputTokens += cpIn;
        sm.cacheReadTokens += cpCache;
        sm.outputTokens += cpOut;
        models[mKey] = sm;
      }
      const hr = toLocalHourKey(ts);
      if (hr) {
        getHour(hr).billedTokens += cpBilled;
      }
    }
  }
  const activeDayKeys = Object.keys(daily).sort();
  if (activeDayKeys.length === 0) {
    const fallbackDay = toLocalDateKey(mtime);
    if (fallbackDay) {
      const fd = getDay(fallbackDay);
      fd.wallMs = snap.timing.wallMs;
      fd.userTurns = snap.counts.turns;
    }
  } else {
    if (snap.timing.idleCarvedMs > 0) {
      const idleAlloc = distributeInteger(
        snap.timing.idleCarvedMs,
        activeDayKeys.map((dk) => Math.max(1, daily[dk].llmCalls))
      );
      for (let i = 0; i < activeDayKeys.length; i++) {
        daily[activeDayKeys[i]].idleCarvedMs += idleAlloc[i];
      }
    }
    if (activeDayKeys.length === 1) {
      daily[activeDayKeys[0]].wallMs = snap.timing.wallMs;
    } else {
      for (const dk of activeDayKeys) {
        const sp = daySpan.get(dk);
        const spanWall = sp && sp.max >= sp.min ? sp.max - sp.min : 0;
        daily[dk].wallMs = Math.max(daily[dk].activeMs, spanWall);
      }
    }
    const totalDayUserTurns = activeDayKeys.reduce((acc, dk) => acc + daily[dk].userTurns, 0);
    if (totalDayUserTurns === 0 && snap.counts.turns > 0) {
      daily[activeDayKeys[0]].userTurns = snap.counts.turns;
    }
  }
  const skills = /* @__PURE__ */ Object.create(null);
  const skillTokens = /* @__PURE__ */ Object.create(null);
  for (const s of snap.skillTally) {
    if (isUnsafeObjectKey(s.name)) continue;
    skills[s.name] = s.count;
    if (s.tokens > 0) skillTokens[s.name] = s.tokens;
  }
  const tools = /* @__PURE__ */ Object.create(null);
  const toolTokens = /* @__PURE__ */ Object.create(null);
  for (const t of snap.toolTally) {
    if (isUnsafeObjectKey(t.name)) continue;
    tools[t.name] = t.count;
    if (t.tokens > 0) toolTokens[t.name] = t.tokens;
  }
  const cmds = /* @__PURE__ */ Object.create(null);
  for (const c of snap.commandTally) {
    if (isUnsafeObjectKey(c.name)) continue;
    cmds[c.name] = c.count;
  }
  const cmdDurationMs = /* @__PURE__ */ Object.create(null);
  for (const c of snap.commands) {
    if (c.durationMs > 0 && !isUnsafeObjectKey(c.program)) {
      cmdDurationMs[c.program] = ownNum(cmdDurationMs, c.program) + c.durationMs;
    }
  }
  const billedSlices = sessionSlices;
  return {
    daily,
    hourly,
    skills,
    skillTokens,
    tools,
    toolTokens,
    cmds,
    cmdDurationMs,
    models,
    billedSlices,
    cacheSurvival: sessionSurvival,
    sessionTimedOutput
  };
}
function buildIndexedSummaryFromSnap(appData, id, snap, mtime, size, existing) {
  const stats = computeIndexedSessionStats(snap, mtime);
  const lastUserNode = [...snap.nodes].reverse().find((n) => n.cat === "user" && n.preview);
  const firstSnippet = peekConversationPromptSnippet(appData, id);
  const createdMs = snap.summary.firstTimestamp ? Date.parse(snap.summary.firstTimestamp) : mtime;
  const updatedMs = snap.summary.lastTimestamp ? Date.parse(snap.summary.lastTimestamp) : mtime;
  const meta = peekCachedConvMeta(id);
  const metaParentId = sanitizeParentId(meta?.parentConversationId, id);
  const isKnownTopLevel = !metaParentId && isKnownTopLevelConversation(id);
  const hasUserInputNode = snap.nodes.some((n) => n.type === "USER_INPUT");
  let hasSubagentDispatchNode = false;
  let dispatchParentId = "";
  if (!hasUserInputNode) {
    for (const n of snap.nodes) {
      if (n.type === "SYSTEM_MESSAGE" && SUBAGENT_DISPATCH_MSG_RE.test(n.preview)) {
        hasSubagentDispatchNode = true;
        if (!dispatchParentId) dispatchParentId = extractSubagentDispatchSender(n.preview, id);
      }
    }
    if (hasSubagentDispatchNode && !dispatchParentId) {
      dispatchParentId = sanitizeParentId(peekConversationSubagentInfo(appData, id).parentId, id);
    }
  }
  const existingParentId = sanitizeParentId(existing?.parentId, id);
  const isSubagent = Boolean(metaParentId) || !isKnownTopLevel && (Boolean(existing?.isSubagent) || !meta?.title && !lastUserNode?.preview && !firstSnippet && hasSubagentDispatchNode);
  const parentId = isKnownTopLevel ? "" : metaParentId || existingParentId || (!meta?.title && !lastUserNode?.preview && !firstSnippet && hasSubagentDispatchNode ? dispatchParentId : "");
  const childIdSet = /* @__PURE__ */ new Set();
  for (const sub of snap.subagents) {
    const cid = sanitizeParentId(sub.conversationId, id);
    if (cid) childIdSet.add(cid);
  }
  for (const cid of readSwarmChildIds(appData, id)) {
    childIdSet.add(cid);
  }
  const childIds = [...childIdSet];
  const freshWsRoot = snap.summary.workspaceRoot || peekConversationWorkspaceRoot(appData, id) || void 0;
  const existingWsGone = Boolean(existing?.workspaceRoot && !existsSync6(existing.workspaceRoot));
  const staleFallbackWs = existingWsGone && (!freshWsRoot || freshWsRoot === existing.workspaceRoot || existing.workspaceRoot.startsWith(`${freshWsRoot.replace(/\/+$/, "")}/`));
  const wsRoot = staleFallbackWs ? existing.workspaceRoot : freshWsRoot || existing?.workspaceRoot || void 0;
  const preserveExistingProj = Boolean(existing?.projectPath) && (!freshWsRoot || freshWsRoot === existing?.workspaceRoot || staleFallbackWs);
  const projSeed = preserveExistingProj ? existing.projectPath : wsRoot;
  const effectivePid = meta?.projectId || existing?.projectId;
  if (effectivePid && projSeed) {
    registerProjectName(effectivePid, projSeed, false);
  }
  const proj = resolveProjectDisplay(effectivePid, projSeed, false);
  const projectId = effectivePid || void 0;
  const projectName = proj.id !== "__unlinked__" ? proj.name : existing?.projectName;
  const projectPath = proj.path || existing?.projectPath || wsRoot || void 0;
  return {
    v: INDEX_CALC_VERSION,
    id,
    mtime,
    size,
    createdAt: Number.isFinite(createdMs) && createdMs > 0 ? createdMs : mtime,
    updatedAt: Number.isFinite(updatedMs) && updatedMs > 0 ? updatedMs : mtime,
    model: snap.summary.model,
    shortModel: snap.summary.shortModel,
    turns: snap.counts.turns,
    steps: snap.counts.steps,
    billedTokens: snap.summary.totalBilledTokens,
    inputTokens: snap.summary.sessionInputTokens,
    cacheReadTokens: snap.summary.sessionCacheReadTokens,
    outputTokens: snap.summary.totalOutputTokens,
    timedOutputTokens: snap.timing.timedOutputTokens ?? stats.sessionTimedOutput,
    currentPromptTokens: snap.summary.currentPromptTokens,
    contextWindow: snap.summary.contextWindow,
    cacheHitRate: snap.summary.sessionCacheHitRate,
    compactions: snap.counts.compactions,
    activeMs: snap.timing.activeMs,
    llmMs: snap.timing.llmMs,
    toolBusyMs: snap.timing.toolBusyMs,
    overheadMs: snap.timing.overheadMs,
    idleCarvedMs: snap.timing.idleCarvedMs,
    wallMs: snap.timing.wallMs,
    llmCalls: snap.timing.llmCalls,
    toolCalls: snap.counts.toolCalls,
    breakdown: snap.current,
    billedSlices: stats.billedSlices,
    lastUser: lastUserNode?.preview || "",
    firstSnippet,
    workspaceRoot: wsRoot,
    ...projectId ? { projectId } : {},
    ...projectName ? { projectName } : {},
    ...projectPath ? { projectPath } : {},
    ...isSubagent ? { isSubagent: true } : {},
    ...parentId ? { parentId } : {},
    ...childIds.length > 0 ? { childIds } : {},
    daily: stats.daily,
    hourly: stats.hourly,
    skills: stats.skills,
    skillTokens: stats.skillTokens,
    tools: stats.tools,
    toolTokens: stats.toolTokens,
    cmds: stats.cmds,
    cmdDurationMs: stats.cmdDurationMs,
    models: stats.models,
    cacheSurvival: stats.cacheSurvival
  };
}

// src/server/insights/series.ts
function resolveSubagentOwnership(params) {
  const { indexMap: indexMap2, allDiskIds, hasReadableBrain, convMetaMap, topReady, detectSubagent } = params;
  let cacheDirty = false;
  const deletedIds = /* @__PURE__ */ new Set();
  const knownTopLevelIds = /* @__PURE__ */ new Set();
  const subagentIds = /* @__PURE__ */ new Set();
  const directParentMap = /* @__PURE__ */ new Map();
  for (const [id, s] of indexMap2.entries()) {
    const isDeleted = Boolean(s.deletedAt) || hasReadableBrain && !allDiskIds.has(id);
    if (isDeleted) deletedIds.add(id);
    const meta = isDeleted ? void 0 : convMetaMap.get(id);
    const pid = meta?.projectId || s.projectId;
    const projSeed = s.projectPath || s.workspaceRoot;
    if (!isDeleted && pid && projSeed) {
      registerProjectName(pid, projSeed, false);
    }
    const metaParentId = sanitizeParentId(meta?.parentConversationId, id);
    const isKnownTopLevel = !isDeleted && !metaParentId && isKnownTopLevelConversation(id);
    if (isKnownTopLevel) knownTopLevelIds.add(id);
    if (isKnownTopLevel && (s.isSubagent || s.parentId)) {
      delete s.isSubagent;
      delete s.parentId;
      cacheDirty = true;
    }
    if (s.isSubagent) {
      subagentIds.add(id);
      if (metaParentId && s.parentId !== metaParentId) {
        s.parentId = metaParentId;
        cacheDirty = true;
      } else if (!isDeleted && !s.parentId) {
        const diskInfo = detectSubagent(id, s.mtime);
        const diskParent = sanitizeParentId(diskInfo.parentId, id);
        if (diskParent) {
          s.parentId = diskParent;
          cacheDirty = true;
        }
      }
    } else if (!isDeleted) {
      const diskInfo = !metaParentId && !isKnownTopLevel && !meta?.title && !s.firstSnippet && !s.lastUser ? detectSubagent(id, s.mtime) : { isSubagent: false, parentId: "" };
      const confirmedSubagent = Boolean(metaParentId) || diskInfo.isSubagent;
      if (confirmedSubagent) {
        s.isSubagent = true;
        const resolvedParent = metaParentId || sanitizeParentId(diskInfo.parentId, id);
        if (resolvedParent && s.parentId !== resolvedParent) {
          s.parentId = resolvedParent;
        }
        cacheDirty = true;
        subagentIds.add(id);
      } else if (!isKnownTopLevel && !meta?.title && !s.firstSnippet && !s.lastUser && topReady) {
        subagentIds.add(id);
      }
    }
    const directParent = metaParentId || sanitizeParentId(s.parentId, id);
    if (directParent) {
      directParentMap.set(id, directParent);
    }
  }
  for (const [pid, ps] of indexMap2.entries()) {
    if (!ps.childIds || ps.childIds.length === 0) continue;
    for (const rawCid of ps.childIds) {
      const cid = sanitizeParentId(rawCid, pid);
      if (!cid || knownTopLevelIds.has(cid) || directParentMap.get(pid) === cid) continue;
      if (!directParentMap.has(cid)) {
        directParentMap.set(cid, pid);
      }
      const child = indexMap2.get(cid);
      if (child) {
        if (!subagentIds.has(cid)) {
          subagentIds.add(cid);
          if (!child.isSubagent) {
            child.isSubagent = true;
            cacheDirty = true;
          }
        }
        if (!child.parentId) {
          child.parentId = pid;
          cacheDirty = true;
        }
      }
    }
  }
  const resolveSubagentOwner = (subId) => {
    const visited = /* @__PURE__ */ new Set([subId]);
    let cur = subId;
    for (let depth = 0; depth < 16; depth++) {
      let next = directParentMap.get(cur) || "";
      if (!next) {
        const metaRoot = sanitizeParentId(convMetaMap.get(cur)?.rootConversationId, cur);
        if (metaRoot) next = metaRoot;
      }
      if (!next || visited.has(next)) break;
      visited.add(next);
      if (indexMap2.has(next) && !subagentIds.has(next)) {
        return deletedIds.has(next) ? { kind: "deleted", ownerId: next } : { kind: "live", ownerId: next };
      }
      if (!indexMap2.has(next)) {
        const metaRoot = sanitizeParentId(convMetaMap.get(cur)?.rootConversationId, cur);
        if (metaRoot && metaRoot !== next && !visited.has(metaRoot) && indexMap2.has(metaRoot) && !subagentIds.has(metaRoot)) {
          return deletedIds.has(metaRoot) ? { kind: "deleted", ownerId: metaRoot } : { kind: "live", ownerId: metaRoot };
        }
      }
      cur = next;
    }
    return { kind: "unattributed" };
  };
  const subOwnerMap = /* @__PURE__ */ new Map();
  for (const subId of subagentIds) {
    subOwnerMap.set(subId, resolveSubagentOwner(subId));
  }
  return {
    deletedIds,
    knownTopLevelIds,
    subagentIds,
    directParentMap,
    subOwnerMap,
    cacheDirty
  };
}
function buildInsightsTimeSeries(params) {
  const { indexMap: indexMap2, subagentIds, subOwnerMap, preset, from, to, isCustomValid, now } = params;
  const dayAgg = /* @__PURE__ */ new Map();
  const hourAgg = /* @__PURE__ */ new Map();
  for (const [id, s] of indexMap2.entries()) {
    const isSub = subagentIds.has(id);
    const owner = isSub ? subOwnerMap.get(id) : void 0;
    for (const [day, d] of Object.entries(s.daily)) {
      let bucket = dayAgg.get(day);
      if (!bucket) {
        bucket = { billedTokens: 0, turns: 0, sessions: /* @__PURE__ */ new Set(), toolCalls: 0 };
        dayAgg.set(day, bucket);
      }
      bucket.billedTokens += d.billedTokens;
      bucket.turns += d.turns;
      bucket.toolCalls += d.toolCalls;
      if (!isSub) bucket.sessions.add(id);
      else if (owner?.kind === "live" && (d.billedTokens > 0 || d.turns > 0)) bucket.sessions.add(owner.ownerId);
    }
    if (s.hourly) {
      for (const [hr, d] of Object.entries(s.hourly)) {
        let hBucket = hourAgg.get(hr);
        if (!hBucket) {
          hBucket = { billedTokens: 0, turns: 0, sessions: /* @__PURE__ */ new Set(), toolCalls: 0 };
          hourAgg.set(hr, hBucket);
        }
        hBucket.billedTokens += d.billedTokens;
        hBucket.turns += d.turns;
        hBucket.toolCalls += d.toolCalls;
        if (!isSub) hBucket.sessions.add(id);
        else if (owner?.kind === "live" && (d.billedTokens > 0 || d.turns > 0)) hBucket.sessions.add(owner.ownerId);
      }
    }
  }
  const daily7 = [];
  for (let i = 6; i >= 0; i--) {
    const day = dateDaysAgo(i, now);
    const b = dayAgg.get(day);
    daily7.push({
      day,
      label: day.slice(5),
      billedTokens: b?.billedTokens || 0,
      turns: b?.turns || 0,
      sessions: b?.sessions.size || 0,
      toolCalls: b?.toolCalls || 0
    });
  }
  let trendUnit = "day";
  let trendTruncated = false;
  let trend = [];
  if (preset === "today") {
    trendUnit = "hour";
    const today = dateDaysAgo(0, now);
    for (let h = 0; h < 24; h++) {
      const hh = String(h).padStart(2, "0");
      const key = `${today} ${hh}`;
      const b = hourAgg.get(key);
      trend.push({
        day: today,
        label: `${hh}:00`,
        billedTokens: b?.billedTokens || 0,
        turns: b?.turns || 0,
        sessions: b?.sessions.size || 0,
        toolCalls: b?.toolCalls || 0
      });
    }
  } else if (preset === "7d") {
    trendUnit = "day";
    trend = daily7;
  } else if (preset === "30d") {
    trendUnit = "day";
    for (let i = 29; i >= 0; i--) {
      const day = dateDaysAgo(i, now);
      const b = dayAgg.get(day);
      trend.push({
        day,
        label: day.slice(5),
        billedTokens: b?.billedTokens || 0,
        turns: b?.turns || 0,
        sessions: b?.sessions.size || 0,
        toolCalls: b?.toolCalls || 0
      });
    }
  } else {
    const activeDays = [...dayAgg.keys()].filter((d) => d >= from && d <= to).sort();
    const earliest = isCustomValid ? from : activeDays[0] || dateDaysAgo(6, now);
    const latest = isCustomValid ? to : activeDays[activeDays.length - 1] || to;
    const spanDays = Math.max(
      1,
      Math.round((Date.parse(`${latest}T00:00:00`) - Date.parse(`${earliest}T00:00:00`)) / 864e5) + 1
    );
    if (spanDays <= 31) {
      trendUnit = "day";
      const totalDays = isCustomValid ? spanDays : Math.max(7, spanDays);
      const startDate = /* @__PURE__ */ new Date(`${latest}T00:00:00`);
      startDate.setDate(startDate.getDate() - (totalDays - 1));
      for (let i = 0; i < totalDays; i++) {
        const cur = new Date(startDate);
        cur.setDate(startDate.getDate() + i);
        const day = toLocalDateKey(cur.getTime());
        if (day < from || day > to) continue;
        const b = dayAgg.get(day);
        trend.push({
          day,
          label: day.slice(5),
          billedTokens: b?.billedTokens || 0,
          turns: b?.turns || 0,
          sessions: b?.sessions.size || 0,
          toolCalls: b?.toolCalls || 0
        });
      }
    } else {
      trendUnit = "week";
      const weekAgg = /* @__PURE__ */ new Map();
      for (const [day, b] of dayAgg.entries()) {
        if (day < from || day > to) continue;
        const wk = weekStartOf(day);
        let wb = weekAgg.get(wk);
        if (!wb) {
          wb = { billedTokens: 0, turns: 0, sessions: /* @__PURE__ */ new Set(), toolCalls: 0 };
          weekAgg.set(wk, wb);
        }
        wb.billedTokens += b.billedTokens;
        wb.turns += b.turns;
        wb.toolCalls += b.toolCalls;
        for (const sid of b.sessions) wb.sessions.add(sid);
      }
      const allWeeks = [...weekAgg.keys()].sort();
      if (allWeeks.length > 16) trendTruncated = true;
      const weeks = allWeeks.slice(-16);
      for (const wk of weeks) {
        const wb = weekAgg.get(wk);
        trend.push({
          day: wk,
          label: wk.slice(5),
          billedTokens: wb.billedTokens,
          turns: wb.turns,
          sessions: wb.sessions.size,
          toolCalls: wb.toolCalls
        });
      }
    }
  }
  const heatmap56 = [];
  for (let i = 55; i >= 0; i--) {
    const day = dateDaysAgo(i, now);
    const b = dayAgg.get(day);
    heatmap56.push({
      day,
      billedTokens: b?.billedTokens || 0,
      turns: b?.turns || 0,
      sessions: b?.sessions.size || 0,
      toolCalls: b?.toolCalls || 0
    });
  }
  const todayStr = dateDaysAgo(0, now);
  const todayMondayStr = weekStartOf(todayStr);
  const minStartDate = /* @__PURE__ */ new Date(`${todayMondayStr}T00:00:00`);
  minStartDate.setDate(minStartDate.getDate() - 25 * 7);
  const minStartStr = toLocalDateKey(minStartDate.getTime());
  const maxStartDate = /* @__PURE__ */ new Date(`${todayMondayStr}T00:00:00`);
  maxStartDate.setDate(maxStartDate.getDate() - 51 * 7);
  const maxStartStr = toLocalDateKey(maxStartDate.getTime());
  let earliestActiveDay = "";
  for (const [day, b] of dayAgg.entries()) {
    if (!isValidDateKey(day) || day > todayStr) continue;
    if (b.billedTokens <= 0 && b.sessions.size <= 0) continue;
    if (!earliestActiveDay || day < earliestActiveDay) earliestActiveDay = day;
  }
  let heatmapStartStr = minStartStr;
  if (earliestActiveDay) {
    const earliestMonday = weekStartOf(earliestActiveDay);
    if (earliestMonday < maxStartStr) heatmapStartStr = maxStartStr;
    else if (earliestMonday < minStartStr) heatmapStartStr = earliestMonday;
  }
  const heatmap = [];
  const hmCur = /* @__PURE__ */ new Date(`${heatmapStartStr}T00:00:00`);
  for (let guard = 0; guard < 371; guard++) {
    const day = toLocalDateKey(hmCur.getTime());
    if (day > todayStr) break;
    const b = dayAgg.get(day);
    heatmap.push({
      day,
      billedTokens: b?.billedTokens || 0,
      turns: b?.turns || 0,
      sessions: b?.sessions.size || 0,
      toolCalls: b?.toolCalls || 0
    });
    hmCur.setDate(hmCur.getDate() + 1);
  }
  return {
    daily7,
    trend,
    trendUnit,
    trendTruncated,
    heatmap56,
    heatmap
  };
}
function projectPathOf(proj) {
  if (!proj.path) return void 0;
  return canonicalProjectPathFromWorkspaceRoot(proj.path) || proj.path;
}
function projectKeyOf(proj) {
  return projectPathOf(proj) || proj.id || proj.name;
}
function disambiguateProjectNames(entries) {
  const byName = /* @__PURE__ */ new Map();
  for (const e of entries) {
    const list = byName.get(e.name) || [];
    list.push(e);
    byName.set(e.name, list);
  }
  const out = /* @__PURE__ */ new Map();
  for (const [baseName, group] of byName.entries()) {
    if (group.length <= 1) {
      if (group[0]) out.set(group[0].key, baseName);
      continue;
    }
    const segs = group.map((e) => e.path ? e.path.replace(/\/+$/, "").split("/").filter(Boolean) : []);
    for (let i = 0; i < group.length; i++) {
      const e = group[i];
      const s = segs[i];
      if (s.length < 2) {
        out.set(e.key, `${baseName} (${e.key.slice(0, 6)})`);
        continue;
      }
      let depth = 2;
      while (depth < s.length) {
        const cand = s.slice(-depth).join("/");
        const dup = segs.some(
          (other, j) => j !== i && other.length >= depth && other.slice(-depth).join("/") === cand
        );
        if (!dup) break;
        depth++;
      }
      out.set(e.key, s.slice(-depth).join("/"));
    }
  }
  return out;
}
function createCacheSurvivalAccumulator() {
  const survivalByFamily = /* @__PURE__ */ Object.create(null);
  const survivalAll = /* @__PURE__ */ Object.create(null);
  let survivalTotal = 0;
  const merge = (src) => {
    if (!src) return;
    for (const [fam, bMap] of Object.entries(src)) {
      if (isUnsafeObjectKey(fam) || !CACHE_SURVIVAL_FAMILY_SET.has(fam) || !isPlainObj(bMap)) continue;
      for (const [bKey, tuple] of Object.entries(bMap)) {
        if (isUnsafeObjectKey(bKey) || !CACHE_SURVIVAL_BUCKET_KEY_SET.has(bKey) || !Array.isArray(tuple) || tuple.length !== 3) {
          continue;
        }
        const tot = Number(tuple[0]) || 0;
        const alive = Number(tuple[1]) || 0;
        const zero = Number(tuple[2]) || 0;
        if (tot <= 0) continue;
        survivalTotal += tot;
        addSurvivalTuple(
          survivalByFamily,
          fam,
          bKey,
          tot,
          alive,
          zero
        );
        const curAll = Object.prototype.hasOwnProperty.call(survivalAll, bKey) ? survivalAll[bKey] : void 0;
        if (curAll) {
          curAll[0] += tot;
          curAll[1] += alive;
          curAll[2] += zero;
        } else {
          survivalAll[bKey] = [tot, alive, zero];
        }
      }
    }
  };
  const finalize = () => {
    const survivalByModel = [];
    for (const fam of CACHE_SURVIVAL_FAMILIES) {
      const famMap = Object.prototype.hasOwnProperty.call(survivalByFamily, fam) ? survivalByFamily[fam] : void 0;
      if (!famMap) continue;
      let famTotal = 0;
      for (const tuple of Object.values(famMap)) famTotal += tuple[0];
      if (famTotal <= 0) continue;
      survivalByModel.push({
        family: fam,
        label: CACHE_SURVIVAL_FAMILY_LABEL[fam],
        total: famTotal,
        buckets: buildSurvivalBucketStats(famMap)
      });
    }
    survivalByModel.sort((a, b) => b.total - a.total);
    return {
      minPrevCtxTokens: CACHE_SURVIVAL_MIN_PREV_CTX,
      aliveThresholdPct: Math.round(CACHE_SURVIVAL_ALIVE_RATIO * 100),
      total: survivalTotal,
      all: buildSurvivalBucketStats(survivalAll),
      byModel: survivalByModel
    };
  };
  return { merge, finalize };
}

// src/server/insights/aggregate.ts
function aggregateInsightsRange(params) {
  const {
    indexMap: indexMap2,
    inRange,
    sliceByDay,
    from,
    to,
    currentConvId,
    deletedIds,
    subagentIds,
    subOwnerMap,
    convMetaMap,
    skillCatalog
  } = params;
  let cacheDirty = false;
  let billedTokens = 0;
  let subagentBilledTokens = 0;
  let deletedBilledTokens = 0;
  let unattributedSubagentBilledTokens = 0;
  let totalTurns = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalTimedOutput = 0;
  let toolCalls = 0;
  let toolBusyMs = 0;
  let activeMs = 0;
  let llmMs = 0;
  let overheadMs = 0;
  let idleCarvedMs = 0;
  let wallMs = 0;
  let llmCalls = 0;
  let compactions = 0;
  let activeSessions = 0;
  let archivedSessions = 0;
  let deletedSessions = 0;
  const sliceTotals = {
    system: 0,
    checkpoint: 0,
    user: 0,
    inject: 0,
    skill: 0,
    toolCalls: 0,
    thinking: 0,
    answers: 0
  };
  const projMap = /* @__PURE__ */ new Map();
  const skillMap = /* @__PURE__ */ new Map();
  const toolMap = /* @__PURE__ */ new Map();
  const cmdMap = /* @__PURE__ */ new Map();
  const modelMap = /* @__PURE__ */ new Map();
  const catSessionsMap = /* @__PURE__ */ new Map();
  const survivalAcc = createCacheSurvivalAccumulator();
  const mergeCacheSurvival = survivalAcc.merge;
  const sessions = [];
  const mergeModels = (src, sessModels) => {
    if (!src) return;
    for (const [mKey, mVal] of Object.entries(src)) {
      if (isUnsafeObjectKey(mKey) || !isPlainObj(mVal)) continue;
      if (sessModels && (Number(mVal.calls) > 0 || Number(mVal.tokens) > 0)) {
        sessModels.add(mKey);
      }
      const normShort = mKey === "unknown" ? "Unknown" : shortModelName(mKey);
      const displayShort = normShort !== mKey ? normShort : typeof mVal.shortName === "string" && mVal.shortName ? mVal.shortName : mKey;
      const e = modelMap.get(mKey) || {
        model: mKey,
        shortName: displayShort,
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        timedOutputTokens: 0,
        thinkingTokens: 0,
        llmMs: 0,
        calls: 0
      };
      e.tokens += Number(mVal.tokens) || 0;
      e.inputTokens += Number(mVal.inputTokens) || 0;
      e.cacheReadTokens += Number(mVal.cacheReadTokens) || 0;
      e.outputTokens += Number(mVal.outputTokens) || 0;
      e.timedOutputTokens += Number(mVal.timedOutputTokens ?? mVal.outputTokens) || 0;
      e.thinkingTokens += Number(mVal.thinkingTokens) || 0;
      e.llmMs += Number(mVal.llmMs) || 0;
      e.calls += Number(mVal.calls) || 0;
      modelMap.set(mKey, e);
    }
  };
  const resolveSessionMeta = (s, isDeleted) => {
    const meta = isDeleted ? void 0 : convMetaMap.get(s.id);
    const running = !isDeleted && meta?.runState === "RUN_STATE_RUNNING";
    const archived = !isDeleted && meta?.archived === true;
    const rawProj = resolveProjectDisplay(meta?.projectId || s.projectId, s.projectPath || s.workspaceRoot);
    const proj = rawProj.id !== "__unlinked__" ? rawProj : s.projectName ? { id: s.projectId || s.projectPath || s.projectName, name: s.projectName, path: s.projectPath } : rawProj;
    const title = meta?.title || s.firstSnippet.slice(0, 80) || s.id.slice(0, 8);
    if (!isDeleted && rawProj.id !== "__unlinked__") {
      if (s.projectName !== rawProj.name || rawProj.path && s.projectPath !== rawProj.path || meta?.projectId && s.projectId !== meta.projectId) {
        s.projectName = rawProj.name;
        if (rawProj.path) s.projectPath = rawProj.path;
        if (meta?.projectId) s.projectId = meta.projectId;
        cacheDirty = true;
      }
    }
    return { s, meta, running, archived, proj, title };
  };
  const resolvedMetaCache = /* @__PURE__ */ new Map();
  const getResolvedMeta = (s, isDeleted) => {
    const hit = resolvedMetaCache.get(s.id);
    if (hit) return hit;
    const info = resolveSessionMeta(s, isDeleted);
    resolvedMetaCache.set(s.id, info);
    return info;
  };
  const liveMainMap = /* @__PURE__ */ new Map();
  const rollupByOwner = /* @__PURE__ */ new Map();
  for (const s of inRange) {
    const isDeleted = deletedIds.has(s.id);
    const isSubagent = subagentIds.has(s.id);
    const owner = isSubagent ? subOwnerMap.get(s.id) : void 0;
    const info = getResolvedMeta(s, isDeleted);
    let sessBilled = 0;
    let sessInput = 0;
    let sessCacheRead = 0;
    let sessOutput = 0;
    let sessTurns = 0;
    let sessLlmCalls = 0;
    let sessToolCalls = 0;
    let sessCompactions = 0;
    let sessActiveMs = 0;
    const sessSlices = emptyBilledSlices();
    const sessDays = /* @__PURE__ */ new Set();
    const sessModelNames = /* @__PURE__ */ new Set();
    const sessSkillNames = /* @__PURE__ */ new Set();
    const sessToolNames = /* @__PURE__ */ new Set();
    const sessCmdNames = /* @__PURE__ */ new Set();
    if (sliceByDay) {
      for (const [day, d] of Object.entries(s.daily)) {
        if (day < from || day > to) continue;
        sessDays.add(day);
        sessBilled += d.billedTokens;
        sessInput += d.inputTokens;
        sessCacheRead += d.cacheReadTokens;
        sessOutput += d.outputTokens;
        sessTurns += d.userTurns;
        sessLlmCalls += d.llmCalls;
        sessToolCalls += d.toolCalls;
        sessCompactions += d.compactions;
        sessActiveMs += d.activeMs;
        billedTokens += d.billedTokens;
        totalTurns += d.userTurns;
        totalInput += d.inputTokens;
        totalCacheRead += d.cacheReadTokens;
        totalOutput += d.outputTokens;
        totalTimedOutput += d.timedOutputTokens ?? d.outputTokens;
        toolCalls += d.toolCalls;
        toolBusyMs += d.toolBusyMs;
        activeMs += d.activeMs;
        llmMs += d.llmMs;
        overheadMs += d.overheadMs;
        idleCarvedMs += d.idleCarvedMs;
        wallMs += d.wallMs;
        llmCalls += d.llmCalls;
        compactions += d.compactions;
        for (const key of RING_ORDER) {
          const sv = d.billedSlices[key] || 0;
          sessSlices[key] += sv;
          sliceTotals[key] += sv;
        }
        mergeModels(d.models, sessModelNames);
        mergeCacheSurvival(d.cacheSurvival);
        for (const [name, cnt] of Object.entries(d.skills)) {
          if (isUnsafeObjectKey(name)) continue;
          const e = skillMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
          e.count += cnt;
          if (!sessSkillNames.has(name)) {
            sessSkillNames.add(name);
            e.sessions += 1;
          }
          e.tokens += ownNum(d.skillTokens, name);
          skillMap.set(name, e);
        }
        for (const [name, cnt] of Object.entries(d.tools)) {
          if (isUnsafeObjectKey(name)) continue;
          const e = toolMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
          e.count += cnt;
          if (!sessToolNames.has(name)) {
            sessToolNames.add(name);
            e.sessions += 1;
          }
          e.tokens += ownNum(d.toolTokens, name);
          toolMap.set(name, e);
        }
        for (const [name, cnt] of Object.entries(d.cmds)) {
          if (isUnsafeObjectKey(name)) continue;
          const e = cmdMap.get(name) || { name, count: 0, sessions: 0, durationMs: 0 };
          e.count += cnt;
          if (!sessCmdNames.has(name)) {
            sessCmdNames.add(name);
            e.sessions += 1;
          }
          e.durationMs += ownNum(d.cmdDurationMs, name);
          cmdMap.set(name, e);
        }
      }
    } else {
      for (const day of Object.keys(s.daily)) sessDays.add(day);
      sessBilled = s.billedTokens;
      sessInput = s.inputTokens;
      sessCacheRead = s.cacheReadTokens;
      sessOutput = s.outputTokens;
      sessTurns = s.turns;
      sessLlmCalls = s.llmCalls;
      sessToolCalls = s.toolCalls;
      sessCompactions = s.compactions;
      sessActiveMs = s.activeMs;
      billedTokens += s.billedTokens;
      totalTurns += s.turns;
      totalInput += s.inputTokens;
      totalCacheRead += s.cacheReadTokens;
      totalOutput += s.outputTokens;
      totalTimedOutput += s.timedOutputTokens ?? s.outputTokens;
      toolCalls += s.toolCalls;
      toolBusyMs += s.toolBusyMs;
      activeMs += s.activeMs;
      llmMs += s.llmMs;
      overheadMs += s.overheadMs;
      idleCarvedMs += s.idleCarvedMs;
      wallMs += s.wallMs;
      llmCalls += s.llmCalls;
      compactions += s.compactions;
      for (const key of RING_ORDER) {
        const sv = s.billedSlices[key] || 0;
        sessSlices[key] = sv;
        sliceTotals[key] += sv;
      }
      mergeModels(s.models, sessModelNames);
      mergeCacheSurvival(s.cacheSurvival);
      for (const [name, cnt] of Object.entries(s.skills)) {
        if (isUnsafeObjectKey(name)) continue;
        const e = skillMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
        e.count += cnt;
        e.sessions += 1;
        e.tokens += ownNum(s.skillTokens, name);
        skillMap.set(name, e);
        sessSkillNames.add(name);
      }
      for (const [name, cnt] of Object.entries(s.tools)) {
        if (isUnsafeObjectKey(name)) continue;
        const e = toolMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
        e.count += cnt;
        e.sessions += 1;
        e.tokens += ownNum(s.toolTokens, name);
        toolMap.set(name, e);
        sessToolNames.add(name);
      }
      for (const [name, cnt] of Object.entries(s.cmds)) {
        if (isUnsafeObjectKey(name)) continue;
        const e = cmdMap.get(name) || { name, count: 0, sessions: 0, durationMs: 0 };
        e.count += cnt;
        e.sessions += 1;
        e.durationMs += ownNum(s.cmdDurationMs, name);
        cmdMap.set(name, e);
        sessCmdNames.add(name);
      }
    }
    let effProj = info.proj;
    if (isSubagent && owner?.kind === "live") {
      const ownerSummary = indexMap2.get(owner.ownerId);
      if (ownerSummary) {
        effProj = getResolvedMeta(ownerSummary, false).proj;
      }
    } else if (isSubagent && owner?.kind === "deleted" && effProj.id === "__unlinked__") {
      const ownerSummary = indexMap2.get(owner.ownerId);
      if (ownerSummary) {
        const ownerProj = getResolvedMeta(ownerSummary, true).proj;
        if (ownerProj.id !== "__unlinked__") effProj = ownerProj;
      }
    }
    const effProjKey = projectKeyOf(effProj);
    const effProjPath = projectPathOf(effProj);
    const pEntry = projMap.get(effProjKey) || {
      key: effProjKey,
      name: effProj.name,
      count: 0,
      sessions: 0,
      tokens: 0,
      path: effProjPath
    };
    if (!isSubagent) {
      pEntry.count += 1;
      pEntry.sessions += 1;
    }
    pEntry.tokens += sessBilled;
    if (!pEntry.path && effProjPath) pEntry.path = effProjPath;
    projMap.set(effProjKey, pEntry);
    const sessSteps = sliceByDay ? Math.min(s.steps, sessLlmCalls) : s.steps;
    if (isSubagent) {
      subagentBilledTokens += sessBilled;
      if (owner?.kind === "live") {
        if (sessBilled > 0 || sessLlmCalls > 0) {
          let r = rollupByOwner.get(owner.ownerId);
          if (!r) {
            r = {
              count: 0,
              billedTokens: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              steps: 0,
              toolCalls: 0,
              compactions: 0,
              activeMs: 0,
              slices: emptyBilledSlices(),
              days: /* @__PURE__ */ new Set(),
              modelNames: /* @__PURE__ */ new Set(),
              skillNames: /* @__PURE__ */ new Set(),
              toolNames: /* @__PURE__ */ new Set(),
              cmdNames: /* @__PURE__ */ new Set(),
              running: false,
              latestUpdatedAt: 0
            };
            rollupByOwner.set(owner.ownerId, r);
          }
          r.count += 1;
          r.billedTokens += sessBilled;
          r.inputTokens += sessInput;
          r.cacheReadTokens += sessCacheRead;
          r.outputTokens += sessOutput;
          r.steps += sessSteps;
          r.toolCalls += sessToolCalls;
          r.compactions += sessCompactions;
          r.activeMs += sessActiveMs;
          for (const key of RING_ORDER) r.slices[key] += sessSlices[key] || 0;
          for (const day of sessDays) r.days.add(day);
          for (const name of sessModelNames) r.modelNames.add(name);
          for (const name of sessSkillNames) r.skillNames.add(name);
          for (const name of sessToolNames) r.toolNames.add(name);
          for (const name of sessCmdNames) r.cmdNames.add(name);
          if (info.running) r.running = true;
          if (s.updatedAt > r.latestUpdatedAt) r.latestUpdatedAt = s.updatedAt;
        }
      } else if (owner?.kind === "deleted") {
        deletedBilledTokens += sessBilled;
      } else {
        unattributedSubagentBilledTokens += sessBilled;
      }
      continue;
    }
    if (isDeleted) {
      deletedSessions++;
      deletedBilledTokens += sessBilled;
      continue;
    }
    liveMainMap.set(s.id, {
      ...info,
      billedTokens: sessBilled,
      inputTokens: sessInput,
      cacheReadTokens: sessCacheRead,
      outputTokens: sessOutput,
      turns: sessTurns,
      steps: sessSteps,
      toolCalls: sessToolCalls,
      compactions: sessCompactions,
      activeMs: sessActiveMs,
      slices: sessSlices,
      modelNames: sessModelNames,
      skillNames: sessSkillNames,
      toolNames: sessToolNames,
      cmdNames: sessCmdNames
    });
  }
  for (const ownerId of rollupByOwner.keys()) {
    if (liveMainMap.has(ownerId)) continue;
    const ownerSummary = indexMap2.get(ownerId);
    if (!ownerSummary || deletedIds.has(ownerId) || subagentIds.has(ownerId)) continue;
    const info = getResolvedMeta(ownerSummary, false);
    const ownerProjKey = projectKeyOf(info.proj);
    const ownerProjPath = projectPathOf(info.proj);
    const pEntry = projMap.get(ownerProjKey) || {
      key: ownerProjKey,
      name: info.proj.name,
      count: 0,
      sessions: 0,
      tokens: 0,
      path: ownerProjPath
    };
    pEntry.count += 1;
    pEntry.sessions += 1;
    if (!pEntry.path && ownerProjPath) pEntry.path = ownerProjPath;
    projMap.set(ownerProjKey, pEntry);
    liveMainMap.set(ownerId, {
      ...info,
      billedTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      turns: 0,
      steps: 0,
      toolCalls: 0,
      compactions: 0,
      activeMs: 0,
      slices: emptyBilledSlices(),
      modelNames: /* @__PURE__ */ new Set(),
      skillNames: /* @__PURE__ */ new Set(),
      toolNames: /* @__PURE__ */ new Set(),
      cmdNames: /* @__PURE__ */ new Set()
    });
  }
  const activeProjectRows = [...projMap.values()].filter((p) => p.sessions > 0);
  const projectDisplayByKey = disambiguateProjectNames(activeProjectRows);
  for (const entry of liveMainMap.values()) {
    const { s, meta, running, archived, proj, title } = entry;
    const projectKey = projectKeyOf(proj);
    const project = projectDisplayByKey.get(projectKey) || proj.name;
    if (archived) archivedSessions++;
    else activeSessions++;
    const rollup = rollupByOwner.get(s.id);
    const hasRollup = Boolean(rollup && rollup.count > 0);
    const ownBilled = entry.billedTokens;
    const subBilled = hasRollup ? rollup.billedTokens : 0;
    const mergedBilled = ownBilled + subBilled;
    const mergedInput = entry.inputTokens + (hasRollup ? rollup.inputTokens : 0);
    const mergedCacheRead = entry.cacheReadTokens + (hasRollup ? rollup.cacheReadTokens : 0);
    const mergedOutput = entry.outputTokens + (hasRollup ? rollup.outputTokens : 0);
    const mergedSteps = entry.steps + (hasRollup ? rollup.steps : 0);
    const mergedToolCalls = entry.toolCalls + (hasRollup ? rollup.toolCalls : 0);
    const mergedCompactions = entry.compactions + (hasRollup ? rollup.compactions : 0);
    const mergedActiveMs = entry.activeMs + (hasRollup ? rollup.activeMs : 0);
    for (const key of RING_ORDER) {
      const sliceVal = (entry.slices[key] || 0) + (hasRollup ? rollup.slices[key] || 0 : 0);
      if (sliceVal > 0) {
        const list = catSessionsMap.get(key) || [];
        list.push({ id: s.id, title, project, tokens: sliceVal });
        catSessionsMap.set(key, list);
      }
    }
    const mergedPromptTotal = mergedInput + mergedCacheRead;
    const mergedCacheHitRate = sliceByDay || hasRollup ? mergedPromptTotal > 0 ? mergedCacheRead / mergedPromptTotal : 0 : s.cacheHitRate;
    const mergedDays = new Set(Object.keys(s.daily));
    const mergedModels = new Set(entry.modelNames);
    const mergedSkills = new Set(entry.skillNames);
    const mergedTools = new Set(entry.toolNames);
    const mergedCmds = new Set(entry.cmdNames);
    if (hasRollup) {
      for (const day of rollup.days) mergedDays.add(day);
      for (const name of rollup.modelNames) mergedModels.add(name);
      for (const name of rollup.skillNames) mergedSkills.add(name);
      for (const name of rollup.toolNames) mergedTools.add(name);
      for (const name of rollup.cmdNames) mergedCmds.add(name);
    }
    if (!sliceByDay && mergedModels.size === 0 && s.model) {
      mergedModels.add(s.model);
    }
    sessions.push({
      id: s.id,
      title,
      project,
      projectKey,
      projectId: meta?.projectId || s.projectId || proj.path || s.workspaceRoot || void 0,
      projectPath: proj.path,
      createdAt: s.createdAt,
      updatedAt: hasRollup ? Math.max(s.updatedAt, rollup.latestUpdatedAt) : s.updatedAt,
      running: running || Boolean(hasRollup && rollup.running),
      archived,
      isCurrent: s.id === currentConvId,
      model: s.model,
      shortModel: s.shortModel,
      turns: entry.turns,
      steps: mergedSteps,
      billedTokens: mergedBilled,
      ...hasRollup ? { ownBilledTokens: ownBilled, subagentCount: rollup.count, subagentBilledTokens: subBilled } : {},
      inputTokens: mergedInput,
      cacheReadTokens: mergedCacheRead,
      outputTokens: mergedOutput,
      currentPromptTokens: s.currentPromptTokens,
      contextWindow: s.contextWindow,
      occupancyPct: s.contextWindow > 0 ? Math.min(100, s.currentPromptTokens / s.contextWindow * 100) : 0,
      cacheHitRate: mergedCacheHitRate,
      compactions: mergedCompactions,
      activeMs: mergedActiveMs,
      toolCalls: mergedToolCalls,
      breakdown: s.breakdown,
      lastUser: s.lastUser || s.firstSnippet,
      ...s.firstSnippet ? { firstSnippet: s.firstSnippet } : {},
      days: [...mergedDays],
      modelNames: [...mergedModels],
      skillNames: [...mergedSkills],
      toolNames: [...mergedTools],
      cmdNames: [...mergedCmds]
    });
  }
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  const totalPrompt = totalInput + totalCacheRead;
  const cacheHitRate = totalPrompt > 0 ? totalCacheRead / totalPrompt : 0;
  const tps = llmMs > 0 && totalTimedOutput > 0 ? Math.round(totalTimedOutput / (llmMs / 1e3) * 10) / 10 : 0;
  const projects = activeProjectRows.map((p) => ({
    ...p,
    name: projectDisplayByKey.get(p.key) || p.name
  })).sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions).slice(0, 30);
  const skills = [...skillMap.values()].sort((a, b) => b.count - a.count || b.sessions - a.sessions).slice(0, 40).map((sk) => {
    const cat = skillCatalog.get(sk.name);
    return {
      ...sk,
      description: cat?.description,
      path: cat?.path
    };
  });
  const tools = [...toolMap.values()].sort((a, b) => b.count - a.count || b.sessions - a.sessions).slice(0, 40);
  const commands = [...cmdMap.values()].sort((a, b) => b.count - a.count || b.sessions - a.sessions).slice(0, 40);
  let toolTokenTotal = 0;
  for (const t of toolMap.values()) {
    if (t.tokens > 0) toolTokenTotal += t.tokens;
  }
  const toolTokenTally = [...toolMap.values()].filter((t) => t.tokens > 0).sort((a, b) => b.tokens - a.tokens || b.count - a.count).slice(0, 15);
  let skillTokenTotal = 0;
  for (const sk of skillMap.values()) {
    if (sk.tokens > 0) skillTokenTotal += sk.tokens;
  }
  const skillTokenTally = [...skillMap.values()].filter((sk) => sk.tokens > 0).sort((a, b) => b.tokens - a.tokens || b.count - a.count).slice(0, 15).map((sk) => {
    const cat = skillCatalog.get(sk.name);
    return { ...sk, description: cat?.description, path: cat?.path };
  });
  let cmdDurationTotal = 0;
  for (const c of cmdMap.values()) {
    if (c.durationMs > 0) cmdDurationTotal += c.durationMs;
  }
  const cmdDurationTally = [...cmdMap.values()].sort((a, b) => b.durationMs - a.durationMs || b.count - a.count).slice(0, 15);
  const models = [...modelMap.values()].sort((a, b) => b.tokens - a.tokens || b.calls - a.calls).slice(0, 20).map((m) => {
    const { timedOutputTokens, ...row } = m;
    const mPrompt = row.inputTokens + row.cacheReadTokens;
    return {
      ...row,
      cacheHitRate: mPrompt > 0 ? row.cacheReadTokens / mPrompt : 0,
      tps: row.llmMs > 0 && timedOutputTokens > 0 ? Math.round(timedOutputTokens / (row.llmMs / 1e3) * 10) / 10 : 0
    };
  });
  const categoryTopSessions = {};
  for (const [key, list] of catSessionsMap.entries()) {
    categoryTopSessions[key] = list.sort((a, b) => b.tokens - a.tokens).slice(0, 5);
  }
  const cacheSurvival = survivalAcc.finalize();
  return {
    kpis: {
      sessions: activeSessions + archivedSessions + deletedSessions,
      activeSessions,
      archivedSessions,
      deletedSessions,
      billedTokens,
      subagentBilledTokens,
      deletedBilledTokens,
      unattributedSubagentBilledTokens,
      inputTokens: totalInput,
      cacheReadTokens: totalCacheRead,
      outputTokens: totalOutput,
      totalTurns,
      cacheHitRate,
      toolCalls,
      toolBusyMs,
      activeMs,
      llmCalls,
      compactions
    },
    tokenBreakdown: RING_ORDER.map((key) => ({ key, value: sliceTotals[key] })),
    timing: {
      activeMs,
      llmMs,
      toolBusyMs,
      overheadMs,
      idleCarvedMs,
      wallMs,
      outputTokens: totalOutput,
      tps,
      llmCalls,
      toolCalls
    },
    projects,
    skills,
    tools,
    commands,
    toolTokenTally,
    toolTokenTotal,
    skillTokenTally,
    skillTokenTotal,
    cmdDurationTally,
    cmdDurationTotal,
    models,
    categoryTopSessions,
    cacheSurvival,
    sessions,
    cacheDirty
  };
}

// src/server/insights/index.ts
var MAX_CORPUS_SESSIONS = 250;
var MAX_DELETED_SESSIONS = 500;
var INDEX_MAP_MAX = MAX_CORPUS_SESSIONS + MAX_DELETED_SESSIONS;
var SLICE_BATCH = 2;
var indexMap = /* @__PURE__ */ new Map();
var backfillState = {
  total: 0,
  indexed: 0,
  running: false,
  lastUpdated: 0,
  loadedDisk: false
};
function cacheFilePath() {
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join9(homedir5(), ".cache", "agy-context");
  return join9(dir, "insights-cache.json");
}
function isFreshLiveEntry(entry, mtime, size) {
  return Boolean(
    entry && !entry.deletedAt && entry.v === INDEX_CALC_VERSION && entry.mtime === mtime && entry.size === size
  );
}
function countIndexedSessions(discovered) {
  let count = 0;
  for (const d of discovered) {
    const h = indexMap.get(d.id);
    if (h && !h.deletedAt && h.v === INDEX_CALC_VERSION) count++;
  }
  return count;
}
function loadDiskCacheOnce() {
  if (backfillState.loadedDisk) return;
  backfillState.loadedDisk = true;
  const p = cacheFilePath();
  try {
    if (!existsSync7(p)) return;
    const parsed = JSON.parse(readFileSync6(p, "utf-8"));
    if (parsed?.format !== CACHE_FORMAT_VERSION || !isPlainObj(parsed.sessions)) return;
    for (const [id, entry] of Object.entries(parsed.sessions)) {
      if (isUnsafeObjectKey(id)) continue;
      const clean = sanitizeLoadedSession(id, entry);
      if (clean) indexMap.set(id, clean);
    }
  } catch {
  }
}
var diskSaveTimer = null;
var diskSaveDueAt = 0;
var pendingSavePath2 = null;
var diskWriteInFlight = false;
var diskWritePendingPath = null;
var diskWriteSeq = 0;
var diskWritePromise = null;
var backfillTimer = null;
var backfillGen = 0;
var backfillPendingRecheck = null;
var failedIndexMap = /* @__PURE__ */ new Map();
var subagentHintCache = /* @__PURE__ */ new Map();
function detectSubagentFromDisk(appDataDirs, id, mtime) {
  const cached = subagentHintCache.get(id);
  if (cached && cached.mtime === mtime) return { isSubagent: cached.isSubagent, parentId: cached.parentId };
  let detected = false;
  let parentId = "";
  for (const dir of appDataDirs) {
    const info = peekConversationSubagentInfo(dir, id);
    if (info.isSubagent) {
      detected = true;
      parentId = info.parentId;
      break;
    }
  }
  subagentHintCache.delete(id);
  subagentHintCache.set(id, { mtime, isSubagent: detected, parentId });
  if (subagentHintCache.size > MAX_CORPUS_SESSIONS * 2) {
    const oldest = subagentHintCache.keys().next().value;
    if (oldest !== void 0) subagentHintCache.delete(oldest);
  }
  return { isSubagent: detected, parentId };
}
function summarizeSessionSubagentUsage(appDataDirs, rootId, rootSnap) {
  if (!rootId || !ID_RE.test(rootId) || isUnsafeObjectKey(rootId)) return void 0;
  loadDiskCacheOnce();
  return summarizeSessionSubagentUsageFromLedger(appDataDirs, rootId, rootSnap, indexMap);
}
function resolveParentIdFromLedger(convId) {
  if (!convId || !ID_RE.test(convId) || isUnsafeObjectKey(convId)) return "";
  loadDiskCacheOnce();
  const self = indexMap.get(convId);
  const direct = sanitizeParentId(self?.parentId, convId);
  if (direct) return direct;
  for (const [pid, s] of indexMap.entries()) {
    if (pid !== convId && s.childIds?.includes(convId)) return pid;
  }
  return "";
}
function recordFailedIndex(id, mtime, size) {
  failedIndexMap.delete(id);
  failedIndexMap.set(id, { mtime, size });
  if (failedIndexMap.size > MAX_CORPUS_SESSIONS) {
    const oldest = failedIndexMap.keys().next().value;
    if (oldest !== void 0) failedIndexMap.delete(oldest);
  }
}
function isKnownFailedIndex(id, mtime, size) {
  const prev = failedIndexMap.get(id);
  return Boolean(prev && prev.mtime === mtime && prev.size === size);
}
function flushDiskCache(targetPath) {
  const p = targetPath || cacheFilePath();
  if (diskWriteInFlight) {
    diskWritePendingPath = p;
    return;
  }
  diskWriteInFlight = true;
  diskWritePendingPath = null;
  const tmp = `${p}.${process.pid}.${Date.now()}.${++diskWriteSeq}.tmp`;
  try {
    mkdirSync3(dirname5(p), { recursive: true, mode: 448 });
    const sessions = /* @__PURE__ */ Object.create(null);
    const liveEntries = [];
    const deletedEntries = [];
    for (const entry of indexMap.entries()) {
      if (entry[1].deletedAt) deletedEntries.push(entry);
      else liveEntries.push(entry);
    }
    liveEntries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    deletedEntries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    for (const [k, v] of liveEntries.slice(0, MAX_CORPUS_SESSIONS)) {
      if (!isUnsafeObjectKey(k)) sessions[k] = v;
    }
    for (const [k, v] of deletedEntries.slice(0, MAX_DELETED_SESSIONS)) {
      if (!isUnsafeObjectKey(k)) sessions[k] = v;
    }
    const payload = JSON.stringify({ format: CACHE_FORMAT_VERSION, sessions });
    const run = writeFile3(tmp, payload, { encoding: "utf-8", mode: 384 }).then(() => rename3(tmp, p)).catch(() => unlink3(tmp).catch(() => {
    })).finally(() => {
      diskWriteInFlight = false;
      if (diskWritePromise === run) diskWritePromise = null;
      const nextPath = diskWritePendingPath;
      diskWritePendingPath = null;
      if (nextPath) flushDiskCache(nextPath);
    });
    diskWritePromise = run;
  } catch {
    diskWriteInFlight = false;
  }
}
function saveDiskCache(delayMs = 50) {
  pendingSavePath2 = cacheFilePath();
  const nextDue = Date.now() + delayMs;
  if (diskSaveTimer) {
    if (nextDue >= diskSaveDueAt) return;
    clearTimeout(diskSaveTimer);
    diskSaveTimer = null;
  }
  diskSaveDueAt = nextDue;
  diskSaveTimer = setTimeout(() => {
    const p = pendingSavePath2 || cacheFilePath();
    diskSaveTimer = null;
    diskSaveDueAt = 0;
    pendingSavePath2 = null;
    flushDiskCache(p);
  }, delayMs);
  diskSaveTimer.unref?.();
}
function setIndexMapEntry(id, summary) {
  indexMap.delete(id);
  indexMap.set(id, summary);
  if (indexMap.size > INDEX_MAP_MAX) {
    let oldestDelKey;
    let oldestDelTs = Infinity;
    let oldestKey;
    let oldestTs = Infinity;
    for (const [k, v] of indexMap.entries()) {
      if (v.deletedAt && v.updatedAt < oldestDelTs) {
        oldestDelTs = v.updatedAt;
        oldestDelKey = k;
      }
      if (v.updatedAt < oldestTs) {
        oldestTs = v.updatedAt;
        oldestKey = k;
      }
    }
    const victim = oldestDelKey ?? oldestKey;
    if (victim !== void 0) indexMap.delete(victim);
  }
}
function indexSingleSession(appData, id, mtime, size, force = false) {
  const existing = indexMap.get(id);
  if (!force && existing && isFreshLiveEntry(existing, mtime, size)) {
    return existing;
  }
  const snap = analyzeConversation(appData, id, { includeLocalConfig: false, retainIncremental: false });
  if (!snap) return null;
  const summary = buildIndexedSummaryFromSnap(appData, id, snap, mtime, size, existing);
  failedIndexMap.delete(id);
  setIndexMapEntry(id, summary);
  return summary;
}
var SYNC_DISK_DEBOUNCE_MS = 6e3;
function syncSessionIntoInsights(appData, id, snap, mtime, size) {
  if (!id || isUnsafeObjectKey(id) || !Number.isFinite(mtime) || mtime <= 0) return;
  loadDiskCacheOnce();
  const existing = indexMap.get(id);
  if (existing && isFreshLiveEntry(existing, mtime, size)) {
    const meta = peekCachedConvMeta(id);
    const freshWsRoot = snap.summary.workspaceRoot || void 0;
    const existingWsGone = Boolean(existing.workspaceRoot && !existsSync7(existing.workspaceRoot));
    const staleFallbackWs = existingWsGone && (!freshWsRoot || freshWsRoot === existing.workspaceRoot || existing.workspaceRoot.startsWith(`${freshWsRoot.replace(/\/+$/, "")}/`));
    const wsRoot = staleFallbackWs ? existing.workspaceRoot : freshWsRoot || existing.workspaceRoot || void 0;
    let dirty = false;
    let wsRootChanged = false;
    if (wsRoot && existing.workspaceRoot !== wsRoot) {
      existing.workspaceRoot = wsRoot;
      wsRootChanged = true;
      dirty = true;
    }
    const projSeed = wsRootChanged ? wsRoot : existing.projectPath || wsRoot;
    if (meta?.projectId && projSeed) registerProjectName(meta.projectId, projSeed, false);
    const proj = resolveProjectDisplay(meta?.projectId || existing.projectId, projSeed, false);
    if (proj.id !== "__unlinked__" && (!existing.projectName || existing.projectName !== proj.name || proj.path && existing.projectPath !== proj.path || meta?.projectId && existing.projectId !== meta.projectId)) {
      existing.projectName = proj.name;
      if (proj.path) existing.projectPath = proj.path;
      if (meta?.projectId) existing.projectId = meta.projectId;
      dirty = true;
    }
    const metaParentId = sanitizeParentId(meta?.parentConversationId, id);
    if (metaParentId) {
      if (!existing.isSubagent) {
        existing.isSubagent = true;
        dirty = true;
      }
      if (existing.parentId !== metaParentId) {
        existing.parentId = metaParentId;
        dirty = true;
      }
    } else if (isKnownTopLevelConversation(id)) {
      if (existing.isSubagent) {
        delete existing.isSubagent;
        dirty = true;
      }
      if (existing.parentId) {
        delete existing.parentId;
        dirty = true;
      }
    }
    if (dirty) saveDiskCache(SYNC_DISK_DEBOUNCE_MS);
    return;
  }
  const summary = buildIndexedSummaryFromSnap(appData, id, snap, mtime, size, existing);
  failedIndexMap.delete(id);
  setIndexMapEntry(id, summary);
  if (!existing || existing.deletedAt) {
    invalidateConversationDirCache();
  }
  saveDiskCache(SYNC_DISK_DEBOUNCE_MS);
}
function areBrainsReadable(appDataDirs) {
  let foundAny = false;
  for (const d of appDataDirs) {
    const brainDir = join9(d, "brain");
    if (!existsSync7(brainDir)) continue;
    try {
      if (!statSync7(brainDir).isDirectory()) return false;
      accessSync(brainDir, constants.R_OK);
      foundAny = true;
    } catch {
      return false;
    }
  }
  return foundAny;
}
function reconcileDeletedSessions(appDataDirs, allDiskIds, nowMs = Date.now()) {
  if (!areBrainsReadable(appDataDirs)) return false;
  let changed = false;
  for (const [id, s] of indexMap.entries()) {
    if (!allDiskIds.has(id)) {
      if (appDataDirs.some((d) => Boolean(resolveTranscriptPath(d, id)))) {
        allDiskIds.add(id);
        if (s.deletedAt) {
          delete s.deletedAt;
          s.mtime = 0;
          s.size = 0;
          changed = true;
        }
        continue;
      }
      if (!s.deletedAt || s.lastUser || s.firstSnippet) {
        s.deletedAt = s.deletedAt || nowMs;
        s.lastUser = "";
        s.firstSnippet = "";
        changed = true;
      }
    } else if (s.deletedAt) {
      delete s.deletedAt;
      s.mtime = 0;
      s.size = 0;
      changed = true;
    }
  }
  return changed;
}
function triggerInsightsBackfill(appDataDirs, force = false, skipIds) {
  loadDiskCacheOnce();
  if (force) {
    if (!skipIds?.size) {
      failedIndexMap.clear();
    } else {
      for (const id of [...failedIndexMap.keys()]) {
        if (!skipIds.has(id)) failedIndexMap.delete(id);
      }
    }
  }
  if (backfillState.running) {
    if (force) {
      backfillGen++;
      backfillPendingRecheck = null;
      if (backfillTimer) {
        clearTimeout(backfillTimer);
        backfillTimer = null;
      }
      backfillState.running = false;
    } else {
      backfillPendingRecheck = { dirs: [...appDataDirs], force: false };
      return;
    }
  }
  const allDiscovered = listRecentConversations(appDataDirs, 0);
  const allDiskIds = new Set(allDiscovered.map((d) => d.id));
  const discovered = allDiscovered.slice(0, MAX_CORPUS_SESSIONS);
  backfillState.total = discovered.length;
  const deletedChanged = reconcileDeletedSessions(appDataDirs, allDiskIds);
  const needCompactionSeed = !isCompactionHistorySeeded() && discovered.length > 0 && areBrainsReadable(appDataDirs);
  const workItems = [];
  for (const d of discovered) {
    if (skipIds?.has(d.id)) continue;
    if (!force && isKnownFailedIndex(d.id, d.mtime, d.size)) continue;
    const hit = indexMap.get(d.id);
    const isStale = force || !isFreshLiveEntry(hit, d.mtime, d.size);
    if (isStale) {
      workItems.push({ item: d, seedOnly: false });
    } else if (needCompactionSeed && hit && !hit.deletedAt && !hit.isSubagent && hit.compactions > 0) {
      workItems.push({ item: d, seedOnly: true });
    }
  }
  if (workItems.length === 0) {
    backfillState.indexed = countIndexedSessions(discovered);
    backfillState.lastUpdated = Date.now();
    if (deletedChanged) saveDiskCache();
    if (needCompactionSeed) markCompactionHistorySeeded();
    return;
  }
  backfillState.running = true;
  const myGen = ++backfillGen;
  if (backfillTimer) {
    clearTimeout(backfillTimer);
    backfillTimer = null;
  }
  let cursor = 0;
  let didMutateIndex = false;
  const step = () => {
    backfillTimer = null;
    if (myGen !== backfillGen) return;
    try {
      const end = Math.min(cursor + SLICE_BATCH, workItems.length);
      for (let i = cursor; i < end; i++) {
        if (myGen !== backfillGen) return;
        const { item, seedOnly } = workItems[i];
        if (seedOnly) {
          try {
            analyzeConversation(item.appData, item.id, { includeLocalConfig: false, retainIncremental: false });
          } catch {
          }
        } else {
          try {
            const indexed = indexSingleSession(item.appData, item.id, item.mtime, item.size, force);
            if (indexed) didMutateIndex = true;
            else recordFailedIndex(item.id, item.mtime, item.size);
          } catch {
            recordFailedIndex(item.id, item.mtime, item.size);
          }
        }
      }
      if (myGen !== backfillGen) return;
      cursor = end;
      backfillState.indexed = countIndexedSessions(discovered);
      backfillState.lastUpdated = Date.now();
      if (cursor < workItems.length) {
        backfillTimer = setTimeout(step, 30);
        backfillTimer.unref?.();
      } else {
        backfillState.running = false;
        if (didMutateIndex || deletedChanged) saveDiskCache();
        if (needCompactionSeed) markCompactionHistorySeeded();
        const recheck = backfillPendingRecheck;
        backfillPendingRecheck = null;
        if (recheck) {
          triggerInsightsBackfill(recheck.dirs, recheck.force);
        }
      }
    } catch {
      if (myGen === backfillGen) backfillState.running = false;
    }
  };
  backfillTimer = setTimeout(step, 30);
  backfillTimer.unref?.();
}
function buildInsightsSnapshot(appDataDirs, opts = {}) {
  const now = /* @__PURE__ */ new Date();
  loadDiskCacheOnce();
  const force = opts.forceRefresh === true;
  if (force) {
    invalidateConversationDirCache();
    failedIndexMap.clear();
  }
  const allDiscovered = listRecentConversations(appDataDirs, 0);
  const allDiskIds = new Set(allDiscovered.map((d) => d.id));
  const discovered = allDiscovered.slice(0, MAX_CORPUS_SESSIONS);
  backfillState.total = discovered.length;
  let quickIndexed = 0;
  let quickSucceeded = 0;
  const freshlyIndexed = /* @__PURE__ */ new Set();
  for (const item of discovered) {
    if (!force && isKnownFailedIndex(item.id, item.mtime, item.size)) continue;
    const hit = indexMap.get(item.id);
    if (force || !isFreshLiveEntry(hit, item.mtime, item.size)) {
      if (quickIndexed < 4) {
        try {
          const indexed = indexSingleSession(item.appData, item.id, item.mtime, item.size, force);
          if (indexed) quickSucceeded++;
          else recordFailedIndex(item.id, item.mtime, item.size);
        } catch {
          recordFailedIndex(item.id, item.mtime, item.size);
        }
        freshlyIndexed.add(item.id);
        quickIndexed++;
      }
    }
  }
  let cacheDirty = quickSucceeded > 0;
  const hasReadableBrain = areBrainsReadable(appDataDirs);
  if (reconcileDeletedSessions(appDataDirs, allDiskIds, now.getTime())) {
    cacheDirty = true;
  }
  triggerInsightsBackfill(appDataDirs, force, freshlyIndexed);
  const preset = opts.preset || "7d";
  const { from, to, sliceByDay, isCustomValid } = resolveRange(preset, opts.from, opts.to, now);
  const convMetaMap = getAllCachedConvMeta();
  const topReady = isTopLevelListLoaded();
  const skillCatalog = getLocalSkillCatalog();
  const inRange = [];
  for (const s of indexMap.values()) {
    const days = Object.keys(s.daily);
    const hasOverlap = !sliceByDay ? true : days.length > 0 ? days.some((d) => d >= from && d <= to) : toLocalDateKey(s.updatedAt) >= from && toLocalDateKey(s.updatedAt) <= to;
    if (hasOverlap) inRange.push(s);
  }
  const ownership = resolveSubagentOwnership({
    indexMap,
    allDiskIds,
    hasReadableBrain,
    convMetaMap,
    topReady,
    detectSubagent: (id, mtime) => detectSubagentFromDisk(appDataDirs, id, mtime)
  });
  if (ownership.cacheDirty) cacheDirty = true;
  const series = buildInsightsTimeSeries({
    indexMap,
    subagentIds: ownership.subagentIds,
    subOwnerMap: ownership.subOwnerMap,
    preset,
    from,
    to,
    isCustomValid,
    now
  });
  const agg = aggregateInsightsRange({
    indexMap,
    inRange,
    sliceByDay,
    from,
    to,
    currentConvId: opts.currentConvId,
    deletedIds: ownership.deletedIds,
    subagentIds: ownership.subagentIds,
    subOwnerMap: ownership.subOwnerMap,
    convMetaMap,
    skillCatalog
  });
  if (agg.cacheDirty) cacheDirty = true;
  if (cacheDirty) saveDiskCache();
  const indexedCount = countIndexedSessions(discovered);
  backfillState.indexed = indexedCount;
  return {
    range: { preset, from, to },
    backfill: {
      total: backfillState.total,
      indexed: indexedCount,
      running: backfillState.running,
      lastUpdated: backfillState.lastUpdated
    },
    kpis: agg.kpis,
    daily7: series.daily7,
    trend: series.trend,
    trendUnit: series.trendUnit,
    ...series.trendTruncated ? { trendTruncated: true } : {},
    heatmap56: series.heatmap56,
    heatmap: series.heatmap,
    tokenBreakdown: agg.tokenBreakdown,
    timing: agg.timing,
    projects: agg.projects,
    skills: agg.skills,
    tools: agg.tools,
    commands: agg.commands,
    toolTokenTally: agg.toolTokenTally,
    toolTokenTotal: agg.toolTokenTotal,
    skillTokenTally: agg.skillTokenTally,
    skillTokenTotal: agg.skillTokenTotal,
    cmdDurationTally: agg.cmdDurationTally,
    cmdDurationTotal: agg.cmdDurationTotal,
    models: agg.models,
    categoryTopSessions: agg.categoryTopSessions,
    cacheSurvival: agg.cacheSurvival,
    sessions: agg.sessions
  };
}

// src/server/fleet/swarmIndex.ts
import { existsSync as existsSync8, readdirSync as readdirSync4, readFileSync as readFileSync7, statSync as statSync8 } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join as join10 } from "node:path";
var swarmScanCache = /* @__PURE__ */ new Map();
var swarmScanInFlight = /* @__PURE__ */ new Map();
var swarmScanGen = /* @__PURE__ */ new Map();
var SWARM_SCAN_TTL_MS = 45e3;
var SWARM_SCAN_CONCURRENCY = 12;
function isPlainRecord(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}
function isConvInSwarmMembers(convId, coordinatorId, members) {
  if (convId === coordinatorId) return true;
  for (const m of Object.values(members)) {
    if (!isPlainRecord(m)) continue;
    if (m.conversation_id === convId) return true;
  }
  return false;
}
function brainDirsMtimeSig(appDataDirs) {
  const parts = [];
  for (const appData of appDataDirs) {
    try {
      const st = statSync8(join10(appData, "brain"));
      parts.push(`${appData}:${st.mtimeMs}`);
    } catch {
      parts.push(`${appData}:0`);
    }
  }
  return parts.join("|");
}
async function brainDirsMtimeSigAsync(appDataDirs) {
  const parts = await Promise.all(
    appDataDirs.map(async (appData) => {
      try {
        const st = await stat(join10(appData, "brain"));
        return `${appData}:${st.mtimeMs}`;
      } catch {
        return `${appData}:0`;
      }
    })
  );
  return parts.join("|");
}
function readJsonSafe(path) {
  try {
    if (!existsSync8(path)) return null;
    return JSON.parse(readFileSync7(path, "utf-8"));
  } catch {
    return null;
  }
}
async function readJsonSafeAsync(path) {
  try {
    const raw = await readFile(path, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function setSwarmScanBucket(dirKey, bucket) {
  swarmScanCache.delete(dirKey);
  swarmScanCache.set(dirKey, bucket);
  if (swarmScanCache.size > 16) {
    const oldest = swarmScanCache.keys().next().value;
    if (oldest !== void 0) {
      swarmScanCache.delete(oldest);
      if (!swarmScanInFlight.has(oldest)) swarmScanGen.delete(oldest);
    }
  }
}
function registerSwarmMembers(byConv, ref, members) {
  byConv.set(ref.coordinatorId, ref);
  for (const m of Object.values(members)) {
    if (!isPlainRecord(m)) continue;
    const cid = typeof m.conversation_id === "string" ? m.conversation_id : "";
    if (cid && ID_RE.test(cid)) {
      byConv.set(cid, ref);
    }
  }
}
function findCoordinatorSwarmSync(appDataDirs, convId) {
  for (const appData of appDataDirs) {
    const swarmDir = join10(appData, "brain", convId, ".system_generated", "swarm");
    const membersFile = readJsonSafe(join10(swarmDir, "members.json"));
    if (membersFile && isPlainRecord(membersFile.members)) {
      return { coordinatorId: convId, appData, swarmDir, membersFile };
    }
  }
  return null;
}
function scanSwarmIndexSync(appDataDirs, dirKey) {
  const gen = (swarmScanGen.get(dirKey) || 0) + 1;
  swarmScanGen.set(dirKey, gen);
  const mtimeSig = brainDirsMtimeSig(appDataDirs);
  const byConv = /* @__PURE__ */ new Map();
  for (const appData of appDataDirs) {
    const brainDir = join10(appData, "brain");
    let ids = [];
    try {
      ids = readdirSync4(brainDir);
    } catch {
      continue;
    }
    for (const id of ids) {
      if (!ID_RE.test(id)) continue;
      const swarmDir = join10(appData, "brain", id, ".system_generated", "swarm");
      const mPath = join10(swarmDir, "members.json");
      if (!existsSync8(mPath)) continue;
      const membersFile = readJsonSafe(mPath);
      if (!membersFile || !isPlainRecord(membersFile.members)) continue;
      registerSwarmMembers(byConv, { coordinatorId: id, appData, swarmDir }, membersFile.members);
    }
  }
  const bucket = { scannedAt: Date.now(), brainMtimeSig: mtimeSig, byConv };
  setSwarmScanBucket(dirKey, bucket);
  return bucket;
}
function triggerSwarmScanAsync(appDataDirs, force = false) {
  const dirKey = appDataDirs.join("|");
  if (!force) {
    const existing = swarmScanInFlight.get(dirKey);
    if (existing) return existing;
  }
  const gen = (swarmScanGen.get(dirKey) || 0) + 1;
  swarmScanGen.set(dirKey, gen);
  const dirsSnapshot = [...appDataDirs];
  const task = (async () => {
    const mtimeSig = await brainDirsMtimeSigAsync(dirsSnapshot);
    const byConv = /* @__PURE__ */ new Map();
    for (const appData of dirsSnapshot) {
      const brainDir = join10(appData, "brain");
      let ids = [];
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
            const swarmDir = join10(appData, "brain", id, ".system_generated", "swarm");
            const membersFile = await readJsonSafeAsync(join10(swarmDir, "members.json"));
            if (!membersFile || !isPlainRecord(membersFile.members)) continue;
            registerSwarmMembers(byConv, { coordinatorId: id, appData, swarmDir }, membersFile.members);
          }
        })
      );
    }
    const bucket = { scannedAt: Date.now(), brainMtimeSig: mtimeSig, byConv };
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
function warmSwarmIndex(appDataDirs) {
  if (appDataDirs.length === 0) return;
  void triggerSwarmScanAsync(appDataDirs, false).catch(() => {
  });
}
async function findSwarmForConversationAsync(appDataDirs, convId, force = false, scanTtlMs = SWARM_SCAN_TTL_MS) {
  if (!convId || !ID_RE.test(convId)) return null;
  const coord = findCoordinatorSwarmSync(appDataDirs, convId);
  if (coord) return coord;
  const dirKey = appDataDirs.join("|");
  const now = Date.now();
  const mtimeSig = await brainDirsMtimeSigAsync(appDataDirs);
  let bucket = swarmScanCache.get(dirKey);
  const didScan = force || !bucket || bucket.brainMtimeSig !== mtimeSig || now - bucket.scannedAt > scanTtlMs;
  if (didScan) {
    bucket = await triggerSwarmScanAsync(appDataDirs, force);
  }
  const ref = bucket.byConv.get(convId);
  if (!ref) return null;
  const freshMembers = await readJsonSafeAsync(join10(ref.swarmDir, "members.json"));
  if (!freshMembers || !isPlainRecord(freshMembers.members) || !isConvInSwarmMembers(convId, ref.coordinatorId, freshMembers.members)) {
    bucket.byConv.delete(convId);
    if (!didScan) {
      const rescanned = await triggerSwarmScanAsync(appDataDirs, true);
      const nextRef = rescanned.byConv.get(convId);
      if (nextRef) {
        const nextMembers = await readJsonSafeAsync(join10(nextRef.swarmDir, "members.json"));
        if (nextMembers && isPlainRecord(nextMembers.members) && isConvInSwarmMembers(convId, nextRef.coordinatorId, nextMembers.members)) {
          return { ...nextRef, membersFile: nextMembers };
        }
        rescanned.byConv.delete(convId);
      }
    }
    return null;
  }
  return { ...ref, membersFile: freshMembers };
}
function hasSwarmForConversation(appDataDirs, convId, force = false) {
  if (!convId || !ID_RE.test(convId)) return false;
  if (findCoordinatorSwarmSync(appDataDirs, convId)) return true;
  const selfMeta = peekCachedConvMeta(convId);
  const ancestorId = selfMeta?.rootConversationId || selfMeta?.parentConversationId || "";
  if (ancestorId && ancestorId !== convId && ID_RE.test(ancestorId)) {
    if (findCoordinatorSwarmSync(appDataDirs, ancestorId)) return true;
  }
  const dirKey = appDataDirs.join("|");
  if (force) {
    const bucket2 = scanSwarmIndexSync(appDataDirs, dirKey);
    const ref2 = bucket2.byConv.get(convId);
    if (!ref2) return false;
    const fresh2 = readJsonSafe(join10(ref2.swarmDir, "members.json"));
    const valid2 = Boolean(
      fresh2 && isPlainRecord(fresh2.members) && isConvInSwarmMembers(convId, ref2.coordinatorId, fresh2.members)
    );
    if (!valid2) bucket2.byConv.delete(convId);
    return valid2;
  }
  const bucket = swarmScanCache.get(dirKey);
  const mtimeSig = brainDirsMtimeSig(appDataDirs);
  if (!bucket || bucket.brainMtimeSig !== mtimeSig || Date.now() - bucket.scannedAt > SWARM_SCAN_TTL_MS) {
    void triggerSwarmScanAsync(appDataDirs, false).catch(() => {
    });
  }
  const ref = bucket?.byConv.get(convId);
  if (!ref) return false;
  const fresh = readJsonSafe(join10(ref.swarmDir, "members.json"));
  const valid = Boolean(
    fresh && isPlainRecord(fresh.members) && isConvInSwarmMembers(convId, ref.coordinatorId, fresh.members)
  );
  if (!valid) {
    bucket?.byConv.delete(convId);
    if (!swarmScanInFlight.has(dirKey)) {
      void triggerSwarmScanAsync(appDataDirs, true).catch(() => {
      });
    }
  }
  return valid;
}
function peekSwarmScanBucket(dirKey) {
  return swarmScanCache.get(dirKey);
}
var NARRATOR_NAME_RE = /^narrator(?:-(\d+))?$/i;
function pickNarratorConvIds(members) {
  if (!isPlainRecord(members)) return [];
  const found = [];
  for (const [name, m] of Object.entries(members)) {
    if (!isPlainRecord(m)) continue;
    const cid = typeof m.conversation_id === "string" ? m.conversation_id : "";
    if (!cid || !ID_RE.test(cid)) continue;
    const role = typeof m.role === "string" ? m.role.trim().toLowerCase() : "";
    const nameMatch = NARRATOR_NAME_RE.exec(name);
    if (role !== "narrator" && !nameMatch) continue;
    const rankMatch = nameMatch || /-(\d+)$/.exec(name);
    const rank = rankMatch?.[1] ? Number(rankMatch[1]) : 1;
    found.push({ id: cid, killed: m.killed === true ? 1 : 0, rank });
  }
  found.sort((a, b) => a.killed - b.killed || b.rank - a.rank);
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of found) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item.id);
  }
  return out;
}
function getSwarmViewCandidatePaths(swarm) {
  const primary = join10(swarm.swarmDir, "view.json");
  const paths = [primary];
  for (const narratorConvId of pickNarratorConvIds(swarm.membersFile.members)) {
    const narratorView = join10(swarm.appData, "brain", narratorConvId, "swarm_view", "view.json");
    if (narratorView !== primary) paths.push(narratorView);
  }
  return paths;
}

// src/server/fleet/events.ts
import { existsSync as existsSync9, readFileSync as readFileSync8 } from "node:fs";
import { join as join11 } from "node:path";
var TERMINAL_STEP_STATUSES = /* @__PURE__ */ new Set(["CANCELLED", "CANCELED", "ABORTED", "ERROR", "FAILED"]);
var MESSAGE_HEADER_RE = /(?:^\s*|<SYSTEM_MESSAGE>\s*)\[Message\]([^\r\n]*)/i;
function extractMessageSenderId(raw) {
  const text = raw || "";
  const headerMatch = MESSAGE_HEADER_RE.exec(text);
  if (headerMatch) {
    const headerPart = headerMatch[1].split(/\bcontent=/i, 1)[0];
    const m = /\bsender=([^\s\]"'\\]+)/i.exec(headerPart);
    const s = m?.[1] || "";
    return s && ID_RE.test(s) ? s : "";
  }
  if (/<SYSTEM_MESSAGE>/i.test(text)) return "";
  const plain = /\bsender=([0-9a-f-]{8,})(?=[\s\]"'\\]|$)/i.exec(text);
  return plain?.[1] || "";
}
function extractMessageTimestamp(raw) {
  const headerMatch = MESSAGE_HEADER_RE.exec(raw || "");
  if (!headerMatch) return 0;
  const headerPart = headerMatch[1].split(/\bcontent=/i, 1)[0];
  const m = /\btimestamp=([^\s\]"'\\]+)/i.exec(headerPart);
  if (!m?.[1]) return 0;
  const ms = Date.parse(m[1]);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}
function stripMessageEnvelope(raw) {
  const text = (raw || "").trim();
  if (!text) return "";
  const m = /(?:^|<SYSTEM_MESSAGE>\s*)\[Message\][^\r\n]*?\bcontent=([\s\S]*)$/i.exec(text);
  if (m && m[1]) {
    return m[1].replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, "").trim();
  }
  return text;
}
function clipText(raw, maxLen = 4e3) {
  const clean = (raw || "").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}
\u2026`;
}
function stringifyArg(val) {
  if (typeof val === "string") return val.trim();
  if (val && typeof val === "object") {
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return "";
    }
  }
  return "";
}
function messageFingerprint(fromId, toId, text) {
  const norm = text.replace(/\s+/g, " ").trim().slice(0, 72);
  return `${fromId}->${toId}:${norm}`;
}
function collectFleetEventsAndTasks(params) {
  const { agents, agentById, agentByName, visitedSnaps, getAppData, rootId, swarm, swarmViewPaths } = params;
  const events = [];
  const tasks = [];
  let evtSeq = 1;
  const seenMessages = [];
  const seenDelegations = /* @__PURE__ */ new Map();
  const pendingReports = [];
  for (const agent of agents) {
    const snap = visitedSnaps.get(agent.id);
    if (!snap) continue;
    const agentAppData = getAppData(agent.id);
    for (const sub of snap.subagents) {
      const target = sub.conversationId ? agentById.get(sub.conversationId) : void 0;
      const toId = target?.id || sub.conversationId || `pending-${sub.stepIndex}`;
      const toName = target?.name || sub.role;
      let fullPrompt = sub.prompt || "";
      if (!fullPrompt && agentAppData) {
        const stepDet = loadStepDetail(agentAppData, agent.id, sub.stepIndex);
        const argPrompt = stringifyArg(stepDet?.matchedTool?.args?.Prompt);
        if (argPrompt) fullPrompt = clipText(argPrompt, 4e3);
      }
      const descText = fullPrompt || target?.duty || "";
      const targetMeta = target ? peekCachedConvMeta(target.id) : null;
      const explicitlyIdle = Boolean(targetMeta?.runState) && targetMeta.runState !== "RUN_STATE_RUNNING" && targetMeta.runState !== "RUN_STATE_UNSPECIFIED";
      const taskStatus = target?.status === "running" ? "in_progress" : target?.status === "failed" || target?.status === "killed" || TERMINAL_STEP_STATUSES.has((sub.status || "").toUpperCase()) ? "failed" : target?.status === "done" ? "done" : !explicitlyIdle && target?.hasTranscript && target.steps > 0 ? "in_progress" : "pending";
      events.push({
        id: `del-${agent.id}-${sub.stepIndex}`,
        seq: evtSeq++,
        time: sub.time,
        kind: "delegation",
        fromId: agent.id,
        fromName: agent.name,
        toId,
        toName,
        preview: oneLine(descText || `\u59D4\u6D3E\u4EFB\u52A1\u7ED9 ${sub.role}`, 180),
        text: descText || `\u59D4\u6D3E ${sub.role} (${sub.typeName || "subagent"}, model: ${sub.model})`,
        status: taskStatus,
        convId: agent.id,
        stepIndex: sub.stepIndex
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
        kind: "subagent",
        description: descText || void 0,
        reply: target?.lastReply,
        createdAt: sub.time
      });
    }
    for (const node of snap.nodes) {
      if (node.tool === "send_message") {
        const detail = agentAppData ? loadStepDetail(agentAppData, agent.id, node.seq) : null;
        const rawMsg = stringifyArg(detail?.matchedTool?.args?.Message);
        const msgText = rawMsg ? clipText(rawMsg, 4e3) : node.preview || node.label;
        const rawRecipient = stringifyArg(detail?.matchedTool?.args?.Recipient);
        const resolvedByRaw = rawRecipient ? agentById.get(rawRecipient) || agentByName.get(rawRecipient.toLowerCase()) : void 0;
        const fallbackParent = !rawRecipient ? agentById.get(agent.parentId || rootId) : void 0;
        const recipient = resolvedByRaw || fallbackParent;
        const toId = recipient?.id || rawRecipient || agent.parentId || rootId;
        const toName = recipient?.name || (rawRecipient ? `Subagent ${rawRecipient.slice(0, 6)}` : "Peer");
        const kind = agent.parentId && agent.parentId === toId ? "report" : "message";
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
          stepIndex: node.seq
        });
      } else if (node.type === "SYSTEM_MESSAGE" && agentById.size > 1 && /(?:<SYSTEM_MESSAGE>|\[Message\]|\bsender=)/i.test(node.preview)) {
        const detail = agentAppData ? loadStepDetail(agentAppData, agent.id, node.seq) : null;
        const rawContent = typeof detail?.step?.content === "string" && detail.step.content.trim() ? detail.step.content : node.preview;
        const senderId = extractMessageSenderId(rawContent);
        const sender = senderId && senderId !== agent.id ? agentById.get(senderId) : void 0;
        if (sender) {
          const cleanBody = clipText(stripMessageEnvelope(rawContent), 4e3);
          const envelopeTime = extractMessageTimestamp(rawContent);
          const kind = sender.parentId && sender.parentId === agent.id ? "report" : "message";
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
              stepIndex: node.seq
            }
          });
        }
      }
    }
  }
  for (const { event: rep, matchTime } of pendingReports) {
    const fp = messageFingerprint(rep.fromId, rep.toId, rep.text);
    const dup = seenMessages.some(
      (sm) => sm.fp === fp && (sm.time === 0 || matchTime === 0 || Math.abs(sm.time - matchTime) <= 15e3)
    );
    if (dup) continue;
    if (rep.kind === "message") {
      const remaining = seenDelegations.get(fp) || 0;
      if (remaining > 0) {
        seenDelegations.set(fp, remaining - 1);
        continue;
      }
    }
    events.push(rep);
  }
  if (swarm) {
    const boardPath = join11(swarm.swarmDir, "board.jsonl");
    if (existsSync9(boardPath)) {
      try {
        const lines = readFileSync8(boardPath, "utf-8").split("\n").filter((l) => l.trim());
        const seenBoardIds = /* @__PURE__ */ new Set();
        for (const line of lines.slice(-200)) {
          try {
            const rawRow = JSON.parse(line);
            if (!isPlainRecord(rawRow)) continue;
            const row = rawRow;
            const fromName = typeof row.agent === "string" && row.agent.trim() ? row.agent.trim() : "unknown";
            const fromAgent = agentByName.get(fromName.toLowerCase());
            const text = typeof row.text === "string" ? row.text : "";
            const mentionMatches = [...text.matchAll(/@([a-z0-9_-]+)/gi)].map((m) => m[1]);
            const firstTarget = mentionMatches.map((m) => agentByName.get(m.toLowerCase())).find(Boolean);
            const isAllMention = mentionMatches.some((m) => m.toLowerCase() === "all");
            const tMs = typeof row.time === "string" && row.time ? Date.parse(row.time) : 0;
            const seq = typeof row.seq === "number" && Number.isFinite(row.seq) ? row.seq : evtSeq++;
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
              kind: "board",
              fromId: fromAgent?.id || fromName,
              fromName: fromAgent?.name || fromName,
              toId: firstTarget?.id || (isAllMention ? "__all__" : "__board__"),
              toName: firstTarget?.name || (isAllMention ? "@all" : "Board"),
              preview: oneLine(text, 160),
              text,
              mentions: mentionMatches
            });
          } catch {
          }
        }
      } catch {
      }
    }
    const viewCandidates = swarmViewPaths && swarmViewPaths.length > 0 ? swarmViewPaths : [join11(swarm.swarmDir, "view.json")];
    const chosenViewPath = viewCandidates.find((p) => existsSync9(p)) || viewCandidates[0];
    const viewFile = readJsonSafe(chosenViewPath);
    if (isPlainRecord(viewFile) && Array.isArray(viewFile.workstreams)) {
      const seenWsIds = /* @__PURE__ */ new Set();
      for (const rawWs of viewFile.workstreams) {
        if (!isPlainRecord(rawWs)) continue;
        const title = typeof rawWs.title === "string" ? rawWs.title.trim() : "";
        if (!title) continue;
        const owners = Array.isArray(rawWs.owners) ? rawWs.owners : [];
        const firstOwner = owners.find((o) => typeof o === "string" && o.trim().length > 0)?.trim();
        const ownerName = firstOwner || "coordinator";
        const owner = agentByName.get(ownerName.toLowerCase());
        const rawState = typeof rawWs.state === "string" ? rawWs.state : "";
        const st = rawState === "active" || rawState === "review" ? "in_progress" : rawState === "done" ? "done" : rawState === "blocked" ? "blocked" : rawState === "failed" ? "failed" : "pending";
        const rawId = typeof rawWs.id === "string" && rawWs.id.trim() ? rawWs.id.trim() : typeof rawWs.id === "number" && Number.isFinite(rawWs.id) ? String(rawWs.id) : title;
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
          kind: "workstream",
          description: typeof rawWs.note === "string" ? rawWs.note : void 0
        });
      }
    }
  }
  events.sort((a, b) => b.time - a.time || b.seq - a.seq);
  return { events, tasks };
}

// src/server/fleet/index.ts
function locateAppData(appDataDirs, convId) {
  for (const d of appDataDirs) {
    if (resolveTranscriptPath(d, convId)) return d;
  }
  return null;
}
var IN_FLIGHT_TAIL_MAX_AGE_MS = 30 * 6e4;
function deriveStatus(runState, hasError, killed, lastType, lastAssistantKind, lastTool, lastStatus, isSwarmMember = false, tailIsFresh = false, isRoot = false) {
  if (killed) return "killed";
  if (runState === "RUN_STATE_RUNNING") return "running";
  if (hasError) return "failed";
  const isTerminalStep = TERMINAL_STEP_STATUSES.has((lastStatus || "").toUpperCase());
  const explicitlyIdle = Boolean(runState) && runState !== "RUN_STATE_UNSPECIFIED";
  const hasInFlightTail = tailIsFresh && !isTerminalStep && (lastStatus === "RUNNING" || lastStatus === "PENDING" || lastType === "PLANNER_RESPONSE" && lastAssistantKind === "tool");
  if (!explicitlyIdle && hasInFlightTail) return "running";
  if (isSwarmMember) return "waiting";
  if (isTerminalStep) return isRoot ? "idle" : "killed";
  if (lastType === "PLANNER_RESPONSE" && lastAssistantKind !== "tool") return "done";
  if (lastType === "GENERIC" && lastTool === "send_message" && lastStatus === "DONE") return "done";
  return "idle";
}
var fleetSnapCache = /* @__PURE__ */ new Map();
var FLEET_CACHE_IDLE_TTL_MS = 2e4;
var FLEET_CACHE_RUNNING_TTL_MS = 5e3;
function statSig(path) {
  try {
    const st = statSync9(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "0";
  }
}
function resolveTranscriptAcrossDirs(appDataDirs, convId) {
  for (const d of appDataDirs) {
    const resolved = resolveTranscriptPath(d, convId);
    if (resolved) return resolved;
  }
  return null;
}
function computeFleetFingerprint(appDataDirs, convId, agentIds, swarmDir, nowMs = Date.now(), swarmViewPaths) {
  const parts = [convId];
  for (const id of agentIds) {
    const resolved = resolveTranscriptAcrossDirs(appDataDirs, id);
    const meta = peekCachedConvMeta(id);
    const tailFresh = resolved && resolved.stat.mtime > 0 && nowMs - resolved.stat.mtime <= IN_FLIGHT_TAIL_MAX_AGE_MS ? 1 : 0;
    parts.push(
      `${id}:${resolved ? `${resolved.stat.mtime}:${resolved.stat.size}:${tailFresh}` : "0"}:${meta?.runState || ""}:${meta?.title || ""}:${meta?.parentConversationId || ""}:${meta?.rootConversationId || ""}`
    );
  }
  if (swarmDir) {
    const viewPaths = swarmViewPaths && swarmViewPaths.length > 0 ? swarmViewPaths : [join12(swarmDir, "view.json")];
    const viewSig = viewPaths.map((p) => `${p}=${statSig(p)}`).join(",");
    parts.push(
      `sw:${swarmDir}:${statSig(join12(swarmDir, "members.json"))}:${statSig(join12(swarmDir, "board.jsonl"))}:${viewSig}`
    );
  } else {
    parts.push("sw:none");
  }
  return createHash2("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
}
async function buildFleetSnapshot(appDataDirs, convId, opts = {}) {
  if (!convId || !ID_RE.test(convId)) {
    return {
      rootId: "",
      currentId: "",
      etag: "empty",
      source: "none",
      agents: [],
      events: [],
      tasks: [],
      stats: { agents: 0, running: 0, tasks: 0, messages: 0 }
    };
  }
  const dirKey = appDataDirs.join("|");
  const cacheKey = `${dirKey}#${convId}`;
  const existing = fleetSnapCache.get(cacheKey);
  const coordSwarm = findCoordinatorSwarmSync(appDataDirs, convId);
  const rootCoordSwarm = !coordSwarm && existing?.snapshot.rootId && existing.snapshot.rootId !== convId ? findCoordinatorSwarmSync(appDataDirs, existing.snapshot.rootId) : null;
  const checkNowMs = Date.now();
  if (!opts.force && existing) {
    const ttl = existing.snapshot.stats.running > 0 ? FLEET_CACHE_RUNNING_TTL_MS : FLEET_CACHE_IDLE_TTL_MS;
    if (checkNowMs - existing.builtAt < ttl) {
      const memBucket = peekSwarmScanBucket(dirKey);
      const memRef = memBucket?.byConv.get(convId) || (existing.snapshot.rootId && existing.snapshot.rootId !== convId ? memBucket?.byConv.get(existing.snapshot.rootId) : void 0);
      const quickSwarmDir = coordSwarm?.swarmDir || rootCoordSwarm?.swarmDir || memRef?.swarmDir;
      const swarmAligned = existing.swarmDir ? !coordSwarm || existing.swarmDir === coordSwarm.swarmDir : !quickSwarmDir;
      if (swarmAligned) {
        const fp = computeFleetFingerprint(
          appDataDirs,
          convId,
          existing.agentIds,
          existing.swarmDir,
          checkNowMs,
          existing.swarmViewPaths
        );
        if (fp === existing.fingerprint) {
          return existing.snapshot;
        }
      }
    }
  }
  let swarm = coordSwarm || await findSwarmForConversationAsync(appDataDirs, convId, opts.force === true);
  const allMeta = getAllCachedConvMeta();
  let selfMeta = getCachedConvMeta(convId);
  if (opts.force === true || !swarm && !selfMeta) {
    selfMeta = await ensureConversationMeta(convId, 800, opts.force === true);
  }
  const discoveredParents = /* @__PURE__ */ new Map();
  const validMetaRoot = selfMeta?.rootConversationId && ID_RE.test(selfMeta.rootConversationId) ? selfMeta.rootConversationId : "";
  let rootId = swarm?.coordinatorId || validMetaRoot || convId;
  if (!swarm && rootId === convId && (Boolean(selfMeta?.parentConversationId) || !isKnownTopLevelConversation(convId))) {
    let cur = convId;
    const seen = /* @__PURE__ */ new Set([cur]);
    for (let depth = 0; depth < 8; depth++) {
      const curMeta = cur === convId ? selfMeta : peekCachedConvMeta(cur);
      if (curMeta?.rootConversationId && ID_RE.test(curMeta.rootConversationId)) {
        if (curMeta.parentConversationId && ID_RE.test(curMeta.parentConversationId) && curMeta.parentConversationId !== cur && !seen.has(curMeta.parentConversationId)) {
          discoveredParents.set(cur, curMeta.parentConversationId);
        }
        rootId = curMeta.rootConversationId;
        break;
      }
      let parentId = curMeta?.parentConversationId || "";
      if (!parentId && !isKnownTopLevelConversation(cur)) {
        const curAppData = locateAppData(appDataDirs, cur);
        if (curAppData) parentId = peekConversationSubagentInfo(curAppData, cur).parentId;
        if (!parentId) parentId = resolveParentIdFromLedger(cur);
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
  const agentIds = /* @__PURE__ */ new Set([rootId, convId]);
  const parentMap = /* @__PURE__ */ new Map([[rootId, null]]);
  for (const [childId, parentId] of discoveredParents.entries()) {
    agentIds.add(childId);
    agentIds.add(parentId);
    if (childId !== rootId) parentMap.set(childId, parentId);
  }
  const roleMap = /* @__PURE__ */ new Map();
  const nameMap = /* @__PURE__ */ new Map();
  const killedSet = /* @__PURE__ */ new Set();
  const swarmMemberIds = /* @__PURE__ */ new Set();
  if (swarm && isPlainRecord(swarm.membersFile.members)) {
    swarmMemberIds.add(swarm.coordinatorId);
    nameMap.set(swarm.coordinatorId, "coordinator");
    roleMap.set(swarm.coordinatorId, "Coordinator");
    for (const [rosterName, info] of Object.entries(swarm.membersFile.members)) {
      if (!isPlainRecord(info)) continue;
      const mid = typeof info.conversation_id === "string" ? info.conversation_id : "";
      if (!mid || !ID_RE.test(mid)) continue;
      swarmMemberIds.add(mid);
      agentIds.add(mid);
      if (mid !== rootId) parentMap.set(mid, rootId);
      nameMap.set(mid, rosterName);
      roleMap.set(mid, typeof info.role === "string" && info.role ? info.role : "worker");
      if (info.killed === true) killedSet.add(mid);
    }
  }
  const [rootChildrenRes, convChildrenRes] = await Promise.all([
    listChildConversationsDetailed(rootId, opts.force === true),
    convId !== rootId ? listChildConversationsDetailed(convId, opts.force === true) : Promise.resolve({ items: [], failed: false })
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
  for (const m of allMeta.values()) {
    if (m.rootConversationId === rootId || m.parentConversationId === rootId || m.parentConversationId === convId) {
      agentIds.add(m.id);
      if (!parentMap.has(m.id)) {
        parentMap.set(m.id, m.parentConversationId || rootId);
      }
    }
  }
  const queue = [...agentIds];
  const visitedSnaps = /* @__PURE__ */ new Map();
  const appDataById = /* @__PURE__ */ new Map();
  const getAppData = (id) => {
    if (appDataById.has(id)) return appDataById.get(id);
    const found = locateAppData(appDataDirs, id);
    appDataById.set(id, found);
    return found;
  };
  let scannedChildren = 0;
  const MAX_FLEET_SCAN = 256;
  while (queue.length > 0) {
    const id = queue.shift();
    if (visitedSnaps.has(id)) continue;
    if (id !== rootId && scannedChildren >= MAX_FLEET_SCAN) break;
    if (id !== rootId) scannedChildren++;
    const appData = getAppData(id);
    const snap = appData ? analyzeConversation(appData, id, {
      includeLocalConfig: false,
      isSubagent: id !== rootId,
      retainIncremental: id === rootId || id === convId
    }) : null;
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
  const justRefreshed = /* @__PURE__ */ new Set([
    ...opts.force === true ? [convId] : [],
    ...rootChildren.map((c) => c.id),
    ...convChildren.map((c) => c.id)
  ]);
  if (process.env.ANTIGRAVITY_LS_ADDRESS) {
    const missingMetaIds = orderedIds.filter((id) => !peekCachedConvMeta(id) && !justRefreshed.has(id)).slice(0, 8);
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
        })
      );
    }
  }
  const agents = [];
  const buildNowMs = Date.now();
  orderedIds.forEach((id, idx) => {
    const snap = visitedSnaps.get(id) || null;
    const meta = getCachedConvMeta(id, opts.force === true && !justRefreshed.has(id));
    const appData = getAppData(id);
    const snippet = appData ? peekConversationPromptSnippet(appData, id) : "";
    const isRoot = id === rootId;
    const isSelf = id === convId;
    const displayName = nameMap.get(id) || roleMap.get(id) || meta?.title || (isRoot ? "Root Agent" : `Subagent ${id.slice(0, 6)}`);
    const lastNode = snap && snap.nodes.length > 0 ? snap.nodes[snap.nodes.length - 1] : null;
    const assistantNodes = snap ? [...snap.nodes].reverse().filter((n) => n.cat === "assistant" && n.preview) : [];
    const lastAnswer = assistantNodes.find((n) => n.assistantKind === "answer") || assistantNodes[0] || null;
    let fullLastReply = "";
    if (appData && lastAnswer) {
      const detail = loadStepDetail(appData, id, lastAnswer.seq);
      const fullContent = typeof detail?.step?.content === "string" ? detail.step.content.trim() : "";
      if (fullContent) fullLastReply = clipText(fullContent, 4e3);
    }
    if (!fullLastReply && lastAnswer?.assistantKind === "answer") {
      fullLastReply = lastAnswer.preview;
    }
    const promptTokens = snap?.summary.currentPromptTokens || 0;
    const contextWindow = snap?.summary.contextWindow || 1e6;
    const occupancyPct = contextWindow > 0 ? Math.min(100, promptTokens / contextWindow * 100) : 0;
    const transcriptMtime = appData ? resolveTranscriptPath(appData, id)?.stat.mtime || 0 : 0;
    const tailIsFresh = transcriptMtime > 0 && buildNowMs - transcriptMtime <= IN_FLIGHT_TAIL_MAX_AGE_MS;
    agents.push({
      id,
      parentId: isRoot ? null : parentMap.get(id) ?? rootId,
      name: displayName,
      role: roleMap.get(id) || (isRoot ? "Coordinator" : "Subagent"),
      model: snap?.summary.model || "",
      shortModel: snap?.summary.shortModel || shortModelName(snap?.summary.model || ""),
      status: deriveStatus(
        meta?.runState,
        Boolean(lastNode?.hasError),
        killedSet.has(id),
        lastNode?.type || "",
        lastNode?.assistantKind,
        lastNode?.tool,
        lastNode?.status,
        swarmMemberIds.has(id),
        tailIsFresh,
        isRoot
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
      lastReply: fullLastReply || void 0,
      errorText: lastNode?.hasError ? lastNode.preview : void 0,
      hasTranscript: Boolean(snap)
    });
  });
  const agentById = new Map(agents.map((a) => [a.id, a]));
  const agentByName = new Map(agents.map((a) => [a.name.toLowerCase(), a]));
  const swarmViewPaths = swarm ? getSwarmViewCandidatePaths(swarm) : void 0;
  const { events, tasks } = collectFleetEventsAndTasks({
    agents,
    agentById,
    agentByName,
    visitedSnaps,
    getAppData,
    rootId,
    swarm,
    swarmViewPaths
  });
  const hasSubagents = agents.length > 1 && !swarm;
  const hasNonSwarmSubagents = Boolean(swarm && orderedIds.some((id) => !swarmMemberIds.has(id)));
  const source = hasNonSwarmSubagents ? "hybrid" : swarm ? "swarm" : hasSubagents || agents.length > 1 ? "subagents" : "none";
  const fingerprint = computeFleetFingerprint(
    appDataDirs,
    convId,
    orderedIds,
    swarm?.swarmDir,
    buildNowMs,
    swarmViewPaths
  );
  const snapshot = {
    rootId,
    currentId: convId,
    etag: fingerprint,
    source,
    swarmTitle: typeof swarm?.membersFile?.title === "string" ? swarm.membersFile.title : void 0,
    agents,
    events,
    tasks,
    stats: {
      agents: agents.length,
      running: agents.filter((a) => a.status === "running").length,
      tasks: tasks.length,
      messages: events.length
    }
  };
  if (!childRpcFailed) {
    fleetSnapCache.set(cacheKey, {
      fingerprint,
      builtAt: buildNowMs,
      agentIds: orderedIds,
      swarmDir: swarm?.swarmDir,
      swarmViewPaths,
      snapshot
    });
    if (fleetSnapCache.size > 24) {
      const first = fleetSnapCache.keys().next().value;
      if (first !== void 0) fleetSnapCache.delete(first);
    }
  }
  return snapshot;
}

// src/server/prefs.ts
import { existsSync as existsSync10, mkdirSync as mkdirSync4, readFileSync as readFileSync9 } from "node:fs";
import { rename as rename4, unlink as unlink4, writeFile as writeFile4 } from "node:fs/promises";
import { homedir as homedir6 } from "node:os";
import { dirname as dirname6, join as join13 } from "node:path";
var MAX_QUOTA_IDS = 64;
var MAX_QUOTA_ID_LEN = 200;
var cachedPrefs = null;
var loadedDisk = false;
var prefsRev = 0;
var diskWriteSeq2 = 0;
var diskWriteInFlight2 = false;
var diskWritePending = null;
var diskWritePromise2 = null;
function prefsFilePath() {
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join13(homedir6(), ".cache", "agy-context");
  return join13(dir, "ui-prefs.v1.json");
}
function sanitizeQuotaBucketIds(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_QUOTA_ID_LEN || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_QUOTA_IDS) break;
  }
  return out;
}
function loadPrefsOnce() {
  if (loadedDisk && cachedPrefs) return cachedPrefs;
  loadedDisk = true;
  const p = prefsFilePath();
  if (existsSync10(p)) {
    try {
      const parsed = JSON.parse(readFileSync9(p, "utf-8"));
      if (parsed && parsed.version === 1 && Array.isArray(parsed.selectedQuotaBucketIds)) {
        cachedPrefs = {
          selectedQuotaBucketIds: sanitizeQuotaBucketIds(parsed.selectedQuotaBucketIds),
          persisted: true
        };
        return cachedPrefs;
      }
    } catch {
    }
  }
  cachedPrefs = {
    selectedQuotaBucketIds: [],
    persisted: false
  };
  return cachedPrefs;
}
async function writeDiskPrefsAtomically(path, payload) {
  mkdirSync4(dirname6(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${++diskWriteSeq2}`;
  try {
    await writeFile4(tmp, JSON.stringify(payload), "utf-8");
    await rename4(tmp, path);
  } catch (err) {
    try {
      await unlink4(tmp);
    } catch {
    }
    throw err;
  }
}
function scheduleDiskWrite(payload) {
  return new Promise((resolve2) => {
    if (diskWritePending) {
      diskWritePending.resolve(false);
    }
    diskWritePending = { path: prefsFilePath(), payload, resolve: resolve2 };
    if (diskWriteInFlight2) return;
    diskWriteInFlight2 = true;
    let run;
    run = (async () => {
      try {
        while (diskWritePending) {
          const next = diskWritePending;
          diskWritePending = null;
          try {
            await writeDiskPrefsAtomically(next.path, next.payload);
            next.resolve(true);
          } catch {
            next.resolve(false);
          }
        }
      } finally {
        diskWriteInFlight2 = false;
        if (diskWritePromise2 === run) diskWritePromise2 = null;
      }
    })();
    diskWritePromise2 = run;
  });
}
function getUiPrefs() {
  const cur = loadPrefsOnce();
  return {
    selectedQuotaBucketIds: [...cur.selectedQuotaBucketIds],
    persisted: cur.persisted
  };
}
async function updateUiPrefs(patch) {
  const cur = loadPrefsOnce();
  const nextIds = patch.selectedQuotaBucketIds !== void 0 ? sanitizeQuotaBucketIds(patch.selectedQuotaBucketIds) : [...cur.selectedQuotaBucketIds];
  const rev = ++prefsRev;
  cachedPrefs = {
    selectedQuotaBucketIds: nextIds,
    persisted: false
  };
  const persisted = await scheduleDiskWrite({
    version: 1,
    selectedQuotaBucketIds: nextIds
  });
  if (prefsRev === rev && cachedPrefs) {
    cachedPrefs.persisted = persisted;
  }
  return {
    selectedQuotaBucketIds: [...nextIds],
    persisted
  };
}

// src/server/usage.ts
import { execFile } from "node:child_process";
import { accessSync as accessSync2, constants as constants2, existsSync as existsSync11, mkdirSync as mkdirSync5, readFileSync as readFileSync10, statSync as statSync10 } from "node:fs";
import { rename as rename5, unlink as unlink5, writeFile as writeFile5 } from "node:fs/promises";
import { homedir as homedir7 } from "node:os";
import { dirname as dirname7, join as join14 } from "node:path";
var USAGE_TTL_MS = 5 * 6e4;
var USAGE_FAIL_BACKOFF_MS = 6e4;
var USAGE_CLI_MISS_BACKOFF_MS = 5 * 6e4;
var USAGE_EXEC_TIMEOUT_MS = 15e3;
var cachedUsage = null;
var loadedDisk2 = false;
var lastFailure = null;
var inFlight = null;
var diskWriteSeq3 = 0;
var diskWriteInFlight3 = false;
var diskWritePending2 = null;
var diskWritePromise3 = null;
function defaultExec(bin, args, timeoutMs) {
  return new Promise((resolve2, reject) => {
    execFile(
      bin,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          NO_COLOR: "1"
        }
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve2({ stdout: String(stdout || ""), stderr: String(stderr || "") });
      }
    );
  });
}
var execFn = defaultExec;
function usageCachePath() {
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join14(homedir7(), ".cache", "agy-context");
  return join14(dir, "usage-cache.v1.json");
}
function isExecutableFile(p) {
  try {
    if (!statSync10(p).isFile()) return false;
    accessSync2(p, constants2.X_OK);
    return true;
  } catch {
    return false;
  }
}
function resolveAgyBinary() {
  const envBin = process.env.AGY_BIN?.trim();
  if (envBin) {
    return isExecutableFile(envBin) ? envBin : null;
  }
  const home = homedir7();
  const candidates = [
    join14(home, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    "/usr/bin/agy"
  ];
  for (const cand of candidates) {
    if (isExecutableFile(cand)) return cand;
  }
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(":")) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const full = join14(trimmed, "agy");
    if (isExecutableFile(full)) return full;
  }
  return null;
}
function normalizeResetTime(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return trimmed;
}
function normalizeWindow(raw, id, name) {
  if (raw === "5h" || raw === "weekly") return raw;
  const hay = `${id} ${name}`.toLowerCase();
  if (hay.includes("5h") || hay.includes("five hour") || hay.includes("5-hour")) return "5h";
  if (hay.includes("week")) return "weekly";
  return "other";
}
function clampFraction(v, allowNumericString = false) {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    return Math.max(0, Math.min(1, v));
  }
  if (allowNumericString && typeof v === "string") {
    const trimmed = v.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(1, n));
  }
  return null;
}
function extractJsonObject(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
  }
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    const s = line.trim();
    if (!s.startsWith("{") || !s.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
    }
  }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(trimmed.slice(first, last + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  return null;
}
function finalizeUsageGroups(drafts) {
  const rawIdCounts = /* @__PURE__ */ new Map();
  for (const g of drafts) {
    for (const b of g.buckets) {
      if (b.rawId) {
        rawIdCounts.set(b.rawId, (rawIdCounts.get(b.rawId) || 0) + 1);
      }
    }
  }
  const seenBucketIds = /* @__PURE__ */ new Set();
  const groups = [];
  for (const g of drafts) {
    const buckets = [];
    for (const b of g.buckets) {
      const conflicts = Boolean(b.rawId) && (rawIdCounts.get(b.rawId) || 0) > 1;
      const scopedBase = `${g.name}:${b.rawId || b.name}`;
      const preferred = b.rawId && !conflicts ? b.rawId : scopedBase;
      let candidate = seenBucketIds.has(preferred) ? scopedBase : preferred;
      let suffix = 2;
      while (seenBucketIds.has(candidate)) {
        candidate = `${scopedBase}#${suffix++}`;
      }
      seenBucketIds.add(candidate);
      buckets.push({
        id: candidate,
        name: b.name,
        window: b.window,
        remainingFraction: b.remainingFraction,
        resetTime: b.resetTime,
        ...b.description ? { description: b.description } : {}
      });
    }
    if (buckets.length > 0) {
      groups.push({
        name: g.name,
        ...g.description ? { description: g.description } : {},
        buckets
      });
    }
  }
  return groups;
}
function parseAgyUsageJson(stdout, fetchedAt = Date.now()) {
  const obj = extractJsonObject(stdout);
  if (!obj) return null;
  const cmd = obj.command && typeof obj.command === "object" ? obj.command : null;
  const data = cmd?.data && typeof cmd.data === "object" ? cmd.data : null;
  const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
  const description = typeof data?.description === "string" ? data.description.trim() : void 0;
  const drafts = [];
  for (const rg of rawGroups) {
    if (!rg || typeof rg !== "object") continue;
    const gObj = rg;
    const gName = typeof gObj.name === "string" ? gObj.name.trim() : "";
    if (!gName) continue;
    const gDesc = typeof gObj.description === "string" ? gObj.description.trim() : void 0;
    const rawBuckets = Array.isArray(gObj.buckets) ? gObj.buckets : [];
    const buckets = [];
    for (const rb of rawBuckets) {
      if (!rb || typeof rb !== "object") continue;
      const bObj = rb;
      const frac = clampFraction(bObj.remaining_fraction ?? bObj.remainingFraction, true);
      if (frac === null) continue;
      const id = typeof bObj.id === "string" ? bObj.id.trim() : "";
      const name = typeof bObj.name === "string" ? bObj.name.trim() : id;
      if (!name) continue;
      buckets.push({
        rawId: id,
        name,
        window: normalizeWindow(bObj.window, id, name),
        remainingFraction: frac,
        resetTime: normalizeResetTime(bObj.reset_time ?? bObj.resetTime),
        ...typeof bObj.description === "string" && bObj.description.trim() ? { description: bObj.description.trim() } : {}
      });
    }
    if (buckets.length > 0) {
      drafts.push({
        name: gName,
        ...gDesc ? { description: gDesc } : {},
        buckets
      });
    }
  }
  if (drafts.length === 0 && typeof obj.response === "string" && obj.response.trim()) {
    const byGroup = /* @__PURE__ */ new Map();
    for (const line of obj.response.split(/\r?\n/)) {
      const parts = line.split("	").map((s) => s.trim());
      if (parts.length < 3) continue;
      const [gName, bName, pctStr, resetStr = ""] = parts;
      if (!gName || !bName) continue;
      const m = pctStr.match(/^(\d+(?:\.\d+)?)%$/);
      if (!m) continue;
      const frac = clampFraction(Number(m[1]) / 100);
      if (frac === null) continue;
      const list = byGroup.get(gName) || [];
      list.push({
        rawId: "",
        name: bName,
        window: normalizeWindow(void 0, "", bName),
        remainingFraction: frac,
        resetTime: normalizeResetTime(resetStr)
      });
      byGroup.set(gName, list);
    }
    for (const [gName, buckets] of byGroup.entries()) {
      if (buckets.length > 0) drafts.push({ name: gName, buckets });
    }
  }
  const groups = finalizeUsageGroups(drafts);
  if (groups.length === 0) return null;
  return {
    available: true,
    fetchedAt,
    ...description ? { description } : {},
    groups
  };
}
function sanitizeCachedUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw;
  if (obj.available !== true || typeof obj.fetchedAt !== "number" || !Number.isFinite(obj.fetchedAt) || obj.fetchedAt <= 0) {
    return null;
  }
  if (!Array.isArray(obj.groups) || obj.groups.length === 0) return null;
  const drafts = [];
  for (const rg of obj.groups) {
    if (!rg || typeof rg !== "object") return null;
    const g = rg;
    if (typeof g.name !== "string" || !g.name.trim() || !Array.isArray(g.buckets)) return null;
    const buckets = [];
    for (const rb of g.buckets) {
      if (!rb || typeof rb !== "object") return null;
      const b = rb;
      const frac = clampFraction(b.remainingFraction);
      if (typeof b.id !== "string" || !b.id.trim() || typeof b.name !== "string" || frac === null) return null;
      const win = b.window === "5h" || b.window === "weekly" || b.window === "other" ? b.window : "other";
      buckets.push({
        rawId: b.id.trim(),
        name: b.name,
        window: win,
        remainingFraction: frac,
        resetTime: normalizeResetTime(b.resetTime),
        ...typeof b.description === "string" && b.description ? { description: b.description } : {}
      });
    }
    if (buckets.length === 0) return null;
    drafts.push({
      name: g.name.trim(),
      ...typeof g.description === "string" && g.description ? { description: g.description } : {},
      buckets
    });
  }
  const groups = finalizeUsageGroups(drafts);
  if (groups.length === 0) return null;
  return {
    available: true,
    fetchedAt: obj.fetchedAt,
    ...typeof obj.description === "string" && obj.description ? { description: obj.description } : {},
    groups
  };
}
function loadUsageCacheOnce() {
  if (loadedDisk2) return;
  loadedDisk2 = true;
  const p = usageCachePath();
  try {
    if (!existsSync11(p)) return;
    const parsed = JSON.parse(readFileSync10(p, "utf-8"));
    if (parsed?.version === 1) {
      const clean = sanitizeCachedUsage(parsed.snapshot);
      if (clean) cachedUsage = clean;
    }
  } catch {
  }
}
function flushUsageCache(p, snap) {
  if (diskWriteInFlight3) {
    diskWritePending2 = { path: p, snapshot: snap };
    return;
  }
  diskWriteInFlight3 = true;
  diskWritePending2 = null;
  const tmp = `${p}.${process.pid}.${Date.now()}.${++diskWriteSeq3}.tmp`;
  try {
    mkdirSync5(dirname7(p), { recursive: true, mode: 448 });
    const payload = JSON.stringify({ version: 1, snapshot: snap });
    const run = writeFile5(tmp, payload, { encoding: "utf-8", mode: 384 }).then(() => rename5(tmp, p)).catch(() => unlink5(tmp).catch(() => {
    })).finally(() => {
      diskWriteInFlight3 = false;
      if (diskWritePromise3 === run) diskWritePromise3 = null;
      const next = diskWritePending2;
      diskWritePending2 = null;
      if (next) flushUsageCache(next.path, next.snapshot);
    });
    diskWritePromise3 = run;
  } catch {
    diskWriteInFlight3 = false;
  }
}
function saveUsageCache(snap) {
  flushUsageCache(usageCachePath(), snap);
}
async function fetchUsageFromCli() {
  const bin = resolveAgyBinary();
  if (!bin) {
    lastFailure = { at: Date.now(), reason: "cli_not_found" };
    if (cachedUsage) {
      return { ...cachedUsage, stale: true, reason: "cli_not_found" };
    }
    return {
      available: false,
      reason: "cli_not_found",
      fetchedAt: Date.now(),
      groups: []
    };
  }
  try {
    const { stdout } = await execFn(bin, ["usage", "--json"], USAGE_EXEC_TIMEOUT_MS);
    const parsed = parseAgyUsageJson(stdout, Date.now());
    if (!parsed) {
      lastFailure = { at: Date.now(), reason: "parse_error", error: "Unexpected agy usage output" };
      if (cachedUsage) {
        return { ...cachedUsage, stale: true, reason: "parse_error", error: lastFailure.error };
      }
      return {
        available: false,
        reason: "parse_error",
        error: lastFailure.error,
        fetchedAt: Date.now(),
        groups: []
      };
    }
    cachedUsage = parsed;
    lastFailure = null;
    saveUsageCache(parsed);
    return parsed;
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code || "") : "";
    const reason = code === "ENOENT" ? "cli_not_found" : "exec_error";
    const message = err instanceof Error ? err.message : String(err);
    lastFailure = { at: Date.now(), reason, error: message };
    if (cachedUsage) {
      return { ...cachedUsage, stale: true, reason, error: message };
    }
    return {
      available: false,
      reason,
      error: message,
      fetchedAt: Date.now(),
      groups: []
    };
  }
}
function triggerUsageRefresh() {
  if (inFlight) return inFlight;
  const req = fetchUsageFromCli().finally(() => {
    if (inFlight === req) inFlight = null;
  });
  inFlight = req;
  return req;
}
async function getUsageSnapshot(force = false) {
  loadUsageCacheOnce();
  const now = Date.now();
  if (!force) {
    if (cachedUsage && now - cachedUsage.fetchedAt < USAGE_TTL_MS) {
      return cachedUsage;
    }
    if (lastFailure) {
      const backoff = lastFailure.reason === "cli_not_found" ? USAGE_CLI_MISS_BACKOFF_MS : USAGE_FAIL_BACKOFF_MS;
      if (now - lastFailure.at < backoff) {
        if (cachedUsage) {
          return { ...cachedUsage, stale: true, reason: lastFailure.reason, error: lastFailure.error };
        }
        return {
          available: false,
          reason: lastFailure.reason,
          ...lastFailure.error ? { error: lastFailure.error } : {},
          fetchedAt: lastFailure.at,
          groups: []
        };
      }
    }
    if (cachedUsage) {
      void triggerUsageRefresh().catch(() => {
      });
      return { ...cachedUsage, stale: true };
    }
  }
  return triggerUsageRefresh();
}
function warmUsageCache() {
  loadUsageCacheOnce();
  const now = Date.now();
  if (cachedUsage && now - cachedUsage.fetchedAt < USAGE_TTL_MS) return;
  if (lastFailure) {
    const backoff = lastFailure.reason === "cli_not_found" ? USAGE_CLI_MISS_BACKOFF_MS : USAGE_FAIL_BACKOFF_MS;
    if (now - lastFailure.at < backoff) return;
  }
  void triggerUsageRefresh().catch(() => {
  });
}

// src/server/main.ts
var __dirname = dirname8(fileURLToPath(import.meta.url));
var STATIC_ROUTES = {
  "/styles.css": ["styles.css", "text/css"],
  "/app.js": ["app.js", "application/javascript"]
};
var staticAssets = createStaticAssetStore(__dirname);
var snippetCache = /* @__PURE__ */ new Map();
function getPromptSnippet(appData, conv, mtime) {
  const effectiveMtime = mtime ?? resolveTranscriptPath(appData, conv)?.stat.mtime ?? 0;
  const hit = snippetCache.get(conv);
  if (hit && hit.mtime === effectiveMtime) return hit.snippet;
  const snippet = peekConversationPromptSnippet(appData, conv);
  snippetCache.set(conv, { mtime: effectiveMtime, snippet });
  if (snippetCache.size > 120) {
    const first = snippetCache.keys().next().value;
    if (first !== void 0) snippetCache.delete(first);
  }
  return snippet;
}
function resolveDisplayTitle(appData, conv, mtime, allowFetch = true) {
  const meta = allowFetch ? getCachedConvMeta(conv) : peekCachedConvMeta(conv);
  if (meta?.title) return meta.title;
  if (appData) {
    const snippet = getPromptSnippet(appData, conv, mtime);
    if (snippet) return snippet.slice(0, 80);
  }
  return conv ? conv.slice(0, 8) : "";
}
function locateConversationAppData(appDataDirs, conv) {
  if (!conv || !ID_RE.test(conv)) return null;
  for (const appData of appDataDirs) {
    if (resolveTranscriptPath(appData, conv)) return appData;
  }
  return null;
}
var RECENT_LIST_TTL_MS = 3e4;
var RECENT_LIST_UNREADY_TTL_MS = 3e3;
var recentListCache = null;
async function buildRecentList(appDataDirs, forceRefresh = false) {
  const now = Date.now();
  const key = appDataDirs.join("|");
  if (!forceRefresh && recentListCache && recentListCache.key === key && now - recentListCache.fetchedAt < (recentListCache.ready ? RECENT_LIST_TTL_MS : RECENT_LIST_UNREADY_TTL_MS)) {
    return recentListCache.items;
  }
  if (forceRefresh) invalidateConversationDirCache();
  await ensureConversationList(forceRefresh);
  const topReady = isTopLevelListLoaded();
  const discovered = listRecentConversations(appDataDirs, 0);
  const filtered = [];
  for (const item of discovered) {
    const meta = peekCachedConvMeta(item.id);
    if (meta?.archived) continue;
    if (meta?.parentConversationId) continue;
    if (topReady) {
      if (!isKnownTopLevelConversation(item.id) && !(meta && !meta.parentConversationId && !meta.archived)) {
        continue;
      }
    } else if (!isKnownTopLevelConversation(item.id) && !(meta && !meta.parentConversationId && !meta.archived)) {
      const diskSub = peekConversationSubagentInfo(item.appData, item.id);
      if (diskSub.isSubagent || resolveParentIdFromLedger(item.id)) continue;
    }
    const wsRoot = peekConversationWorkspaceRoot(item.appData, item.id);
    if (meta?.projectId && wsRoot) registerProjectName(meta.projectId, wsRoot, false);
    filtered.push({ ...item, meta, wsRoot });
    if (filtered.length >= 30) break;
  }
  const items = filtered.map((entry) => {
    const proj = resolveProjectDisplay(entry.meta?.projectId, entry.wsRoot, false);
    return {
      id: entry.id,
      title: resolveDisplayTitle(entry.appData, entry.id, entry.mtime, false),
      mtime: entry.mtime,
      size: entry.size,
      running: entry.meta?.runState === "RUN_STATE_RUNNING",
      project: proj.id !== "__unlinked__" ? proj.name : void 0,
      projectId: entry.meta?.projectId || (entry.wsRoot ? canonicalProjectPathFromWorkspaceRoot(entry.wsRoot) : void 0)
    };
  });
  recentListCache = { key, fetchedAt: now, ready: topReady || isConversationListSettled(), items };
  return items;
}
function jsonError(status, message) {
  return new Response(JSON.stringify({ found: false, error: message }), {
    status,
    contentType: "application/json; charset=utf-8"
  });
}
var app = new SidecarApp();
app.page("/", () => staticAssets.renderIndexHtml());
for (const [route, [file, contentType]] of Object.entries(STATIC_ROUTES)) {
  app.api(
    route,
    () => new Response(staticAssets.read(file), {
      contentType,
      headers: { "Cache-Control": "no-store" }
    }),
    "GET"
  );
}
app.api("/api/asset-version", () => ({ version: staticAssets.version() }), "GET");
app.api(
  "/api/recent",
  async (data) => {
    const appDataDirs = findAppDataDirs();
    const forceRefresh = data.refresh === "1" || data.refresh === "true";
    const recentConversations = await buildRecentList(appDataDirs, forceRefresh);
    return { recentConversations };
  },
  "GET"
);
app.api(
  "/api/session",
  async (data) => {
    const conv = String(data.conversationId || app.config.conversationId || "").trim();
    const appDataDirs = findAppDataDirs();
    if (!conv || !ID_RE.test(conv)) {
      return {
        conversationId: conv || "",
        found: false,
        title: ""
      };
    }
    const appData = locateConversationAppData(appDataDirs, conv);
    if (!appData) {
      return {
        conversationId: conv,
        found: false,
        title: resolveDisplayTitle(null, conv)
      };
    }
    const forceRefresh = data.refresh === "1" || data.refresh === "true";
    let meta = forceRefresh ? await ensureConversationMeta(conv, 800, true) : getCachedConvMeta(conv, false);
    if (!forceRefresh && !meta) {
      meta = await ensureConversationMeta(conv, 250, false);
    }
    const snap = analyzeConversation(appData, conv, {
      running: meta?.runState === "RUN_STATE_RUNNING",
      project: meta?.projectId || void 0,
      forceLocalConfig: forceRefresh
    });
    if (!snap) {
      return {
        conversationId: conv,
        found: false,
        title: resolveDisplayTitle(appData, conv)
      };
    }
    const transcriptMeta = resolveTranscriptPath(appData, conv);
    if (transcriptMeta) {
      try {
        syncSessionIntoInsights(appData, conv, snap, transcriptMeta.stat.mtime, transcriptMeta.stat.size);
      } catch {
      }
    }
    let parentConversationId = meta?.parentConversationId || "";
    if (!parentConversationId && !isKnownTopLevelConversation(conv)) {
      const diskSub = peekConversationSubagentInfo(appData, conv);
      parentConversationId = diskSub.parentId || resolveParentIdFromLedger(conv);
    }
    let parentTitle = "";
    let subagentRole = "";
    if (parentConversationId && ID_RE.test(parentConversationId)) {
      const parentAppData = locateConversationAppData(appDataDirs, parentConversationId);
      parentTitle = resolveDisplayTitle(parentAppData, parentConversationId);
      if (parentAppData && !meta?.title) {
        const parentSnap = analyzeConversation(parentAppData, parentConversationId, { includeLocalConfig: false });
        const matchedSub = parentSnap?.subagents.find((sub) => sub.conversationId === conv);
        if (matchedSub?.role) subagentRole = matchedSub.role;
      }
    }
    let title = resolveDisplayTitle(appData, conv);
    if (parentConversationId && (!meta?.title || title === conv.slice(0, 8))) {
      title = subagentRole ? `\u5B50\u4EE3\u7406 \xB7 ${subagentRole}` : `\u5B50\u4EE3\u7406 \xB7 ${conv.slice(0, 8)}`;
    }
    const running = meta?.runState === "RUN_STATE_RUNNING";
    const subagentUsage = !parentConversationId ? summarizeSessionSubagentUsage(appDataDirs, conv, snap) : void 0;
    const hasLiveSubagent = Boolean(subagentUsage?.items.some((it) => !it.deleted));
    const hasFleet = Boolean(
      snap.summary.hasFleet || parentConversationId || hasLiveSubagent || hasSwarmForConversation(appDataDirs, conv, false)
    );
    const wsRoot = snap.summary.workspaceRoot || peekConversationWorkspaceRoot(appData, conv);
    const proj = resolveProjectDisplay(
      meta?.projectId || snap.summary.project,
      wsRoot,
      Boolean(snap.summary.workspaceRoot)
    );
    const projectId = meta?.projectId || (wsRoot ? canonicalProjectPathFromWorkspaceRoot(wsRoot) : void 0);
    const compTag = `${snap.summary.compactionThreshold || 0}:${snap.summary.compactionThresholdSource || ""}:${snap.summary.compactionThresholdSamples || 0}`;
    const cfgRef = snap.localConfigRef;
    const cfgTag = cfgRef ? `${cfgRef.ruleCount}:${cfgRef.rulesEstTokens}:${cfgRef.rules.map((r) => `${r.path}:${r.bytes}:${r.estTokens}:${r.mtimeMs || 0}`).join(",")}` : "";
    const subTag = subagentUsage ? `${subagentUsage.count}:${subagentUsage.truncated ? 1 : 0}:${subagentUsage.billedTokens}:${subagentUsage.inputTokens}:${subagentUsage.cacheReadTokens}:${subagentUsage.outputTokens}:${subagentUsage.items.map((it) => `${it.id}:${it.billedTokens}:${it.inputTokens}:${it.cacheReadTokens}:${it.outputTokens}:${it.shortModel}:${it.label}:${it.deleted ? 1 : 0}`).join(",")}` : "";
    const rawEtag = `${snap.etag}|${title}|${running ? "1" : "0"}|${hasFleet ? "1" : "0"}|${proj.name}|${projectId || ""}|${parentConversationId}|${parentTitle}|${compTag}|${cfgTag}|${subTag}`;
    const etag = createHash3("sha256").update(rawEtag).digest("hex").slice(0, 32);
    if (!forceRefresh && data.etag && data.etag === etag) {
      return {
        conversationId: conv,
        found: true,
        unchanged: true,
        etag,
        title
      };
    }
    return {
      ...snap,
      found: true,
      title,
      etag,
      summary: {
        ...snap.summary,
        running,
        hasFleet,
        ...subagentUsage ? { subagentUsage } : {},
        project: proj.id !== "__unlinked__" ? proj.name : void 0,
        projectId,
        ...parentConversationId ? { parentConversationId } : {},
        ...parentTitle ? { parentTitle } : {}
      }
    };
  },
  "GET"
);
app.api(
  "/api/session/step",
  (data) => {
    const conv = String(data.conversationId || app.config.conversationId || "").trim();
    const rawStep = data.stepIndex;
    const hasStep = typeof rawStep === "number" && Number.isInteger(rawStep) || typeof rawStep === "string" && /^\d+$/.test(rawStep.trim());
    const stepIndex = hasStep ? Number(rawStep) : NaN;
    if (!conv || !ID_RE.test(conv) || !Number.isInteger(stepIndex) || stepIndex < 0) {
      return jsonError(400, "Invalid conversationId or stepIndex");
    }
    const appDataDirs = findAppDataDirs();
    const appData = locateConversationAppData(appDataDirs, conv);
    if (!appData) return jsonError(404, "Conversation transcript not found");
    const detail = loadStepDetail(appData, conv, stepIndex);
    if (!detail) return jsonError(404, "Step not found");
    return detail;
  },
  "GET"
);
app.api(
  "/api/session/rule",
  (data) => {
    const rulePath = typeof data.path === "string" ? data.path.trim() : "";
    if (!rulePath) return jsonError(400, "Missing rule path");
    const conv = String(data.conversationId || app.config.conversationId || "").trim();
    let workspaceRoots = [];
    let activeWorkspaceDirs = [];
    if (conv && ID_RE.test(conv)) {
      const appDataDirs = findAppDataDirs();
      const appData = locateConversationAppData(appDataDirs, conv);
      if (appData) {
        const snap = analyzeConversation(appData, conv);
        workspaceRoots = snap?.localConfigRef?.workspaceRoots || [];
        if (snap) activeWorkspaceDirs = collectWorkspaceDirs(snap.fileOps, snap.commands);
      }
    }
    const detail = loadRuleDetail(rulePath, workspaceRoots, activeWorkspaceDirs);
    if (!detail) return jsonError(404, "Rule file not found or not allowed");
    return detail;
  },
  "GET"
);
app.api(
  "/api/fleet",
  async (data) => {
    const conv = String(data.conversationId || app.config.conversationId || "").trim();
    const appDataDirs = findAppDataDirs();
    const force = data.refresh === "1" || data.refresh === "true";
    const snap = await buildFleetSnapshot(appDataDirs, conv, { force });
    if (!force && data.etag && snap.etag && data.etag === snap.etag) {
      return {
        rootId: snap.rootId,
        currentId: snap.currentId,
        etag: snap.etag,
        unchanged: true,
        source: snap.source,
        agents: [],
        events: [],
        tasks: [],
        stats: snap.stats
      };
    }
    return snap;
  },
  "GET"
);
app.api(
  "/api/insights",
  async (data) => {
    const appDataDirs = findAppDataDirs();
    const rawPreset = String(data.preset || "7d");
    const preset = rawPreset === "today" || rawPreset === "7d" || rawPreset === "30d" || rawPreset === "all" || rawPreset === "custom" ? rawPreset : "7d";
    const currentConvId = String(data.conversationId || app.config.conversationId || "").trim();
    const forceRefresh = data.refresh === "1" || data.refresh === "true";
    await ensureConversationList(forceRefresh);
    return buildInsightsSnapshot(appDataDirs, {
      preset,
      from: typeof data.from === "string" ? data.from : void 0,
      to: typeof data.to === "string" ? data.to : void 0,
      currentConvId,
      forceRefresh
    });
  },
  "GET"
);
app.api(
  "/api/usage",
  async (data) => {
    const force = data.refresh === "1" || data.refresh === "true";
    return getUsageSnapshot(force);
  },
  "GET"
);
app.api(
  "/api/prefs",
  () => getUiPrefs(),
  "GET"
);
app.api(
  "/api/prefs/save",
  async (data) => {
    if (data.selectedQuotaBucketIds !== void 0 && !Array.isArray(data.selectedQuotaBucketIds)) {
      return jsonError(400, "selectedQuotaBucketIds must be an array");
    }
    return updateUiPrefs({
      selectedQuotaBucketIds: Array.isArray(data.selectedQuotaBucketIds) ? data.selectedQuotaBucketIds : []
    });
  },
  "POST"
);
app.api(
  "/api/cache-guard",
  () => getCacheGuardSettings(),
  "GET"
);
app.api(
  "/api/cache-guard/save",
  async (data) => {
    if (data.enabled !== void 0 && typeof data.enabled !== "boolean") {
      return jsonError(400, "enabled must be a boolean");
    }
    if (data.softReminders !== void 0 && typeof data.softReminders !== "boolean") {
      return jsonError(400, "softReminders must be a boolean");
    }
    if (data.coldIdleMinutes !== void 0) {
      const raw = data.coldIdleMinutes;
      const valid = (typeof raw === "number" || typeof raw === "string" && raw.trim() !== "") && Number.isFinite(Number(raw));
      if (!valid) {
        return jsonError(400, "coldIdleMinutes must be a finite number");
      }
    }
    try {
      return await updateCacheGuardSettings(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to save cache guard settings";
      return jsonError(500, `Failed to save cache guard settings: ${msg}`);
    }
  },
  "POST"
);
var bootDirs = findAppDataDirs();
console.log(`[context_panel] starting; appDataDirs=${bootDirs.join(", ") || "(none)"}`);
refreshConversationList();
var recentWarmup = setTimeout(() => {
  warmSwarmIndex(bootDirs);
  void buildRecentList(bootDirs, false).catch(() => {
  });
}, 400);
recentWarmup.unref?.();
var insightsWarmup = setTimeout(() => {
  try {
    triggerInsightsBackfill(bootDirs, false);
  } catch {
  }
}, 1500);
insightsWarmup.unref?.();
var usageWarmup = setTimeout(() => {
  try {
    warmUsageCache();
  } catch {
  }
}, 2500);
usageWarmup.unref?.();
var insightsPeriodic = setInterval(() => {
  try {
    const dirs = findAppDataDirs();
    invalidateConversationDirCache();
    void ensureConversationList(false).finally(() => {
      try {
        triggerInsightsBackfill(dirs, false);
      } catch {
      }
    });
  } catch {
  }
}, 12e4);
insightsPeriodic.unref?.();
app.run();
