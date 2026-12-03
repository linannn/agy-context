// src/server/main.ts
import { readFileSync as readFileSync5 } from "node:fs";
import { dirname as dirname4, join as join7 } from "node:path";
import { fileURLToPath } from "node:url";
import { Response, SidecarApp } from "sidecar_sdk";

// src/shared/categories.ts
var CATS = [
  { key: "system", color: "var(--color-indigo-500)" },
  { key: "checkpoint", color: "var(--color-purple-500)" },
  { key: "user", color: "var(--color-green-500)" },
  { key: "inject", color: "var(--color-slate-500)" },
  { key: "skill", color: "var(--color-orange-500)" },
  { key: "assistant", color: "var(--color-blue-500)" },
  { key: "tool", color: "var(--color-teal-500)" }
];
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
var RING_COLOR = {
  system: "var(--color-indigo-500)",
  checkpoint: "var(--color-purple-500)",
  user: "var(--color-green-500)",
  inject: "var(--color-slate-500)",
  skill: "var(--color-orange-500)",
  toolCalls: "var(--color-teal-500)",
  thinking: "var(--color-blue-500)",
  answers: "var(--color-pink-500)"
};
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
function partsOf(breakdown) {
  return CATS.map((c) => ({
    key: c.key,
    color: c.color,
    value: Math.max(0, breakdown[c.key] || 0)
  }));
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
function anchoredParts(parts, target) {
  if (target <= 0) return parts.map((p) => ({ ...p, value: 0 }));
  const total = parts.reduce((acc, p) => acc + Math.max(0, p.value), 0);
  if (total <= 0) return parts.map((p) => ({ ...p, value: 0 }));
  const scale = target / total;
  let sum = 0;
  let maxIdx = 0;
  const scaled = parts.map((p, idx) => {
    const val = Math.round(Math.max(0, p.value) * scale);
    sum += val;
    if (val > (parts[maxIdx]?.value ?? 0) * scale) maxIdx = idx;
    return { ...p, raw: p.value, value: val };
  });
  const diff = target - sum;
  if (diff !== 0 && scaled[maxIdx]) {
    scaled[maxIdx].value = Math.max(0, scaled[maxIdx].value + diff);
  }
  return scaled;
}
function billedParts(input) {
  const {
    current,
    billedInputTokens,
    outputTokens,
    liveReasoning,
    liveAnswers,
    liveCalls,
    genReasoning,
    genAnswers,
    genCalls
  } = input;
  const promptParts = anchoredParts(partsOf(current), Math.max(0, billedInputTokens));
  const liveContent = liveReasoning + liveAnswers + liveCalls;
  let promptThinking = 0;
  let promptAnswers = 0;
  let promptCalls = 0;
  let promptToolResults = 0;
  const baseMap = {};
  for (const p of promptParts) {
    if (p.key === "assistant") {
      if (liveContent > 0) {
        const nonCall = Math.round(p.value * (liveReasoning + liveAnswers) / liveContent);
        promptThinking = Math.round(p.value * liveReasoning / liveContent);
        promptAnswers = Math.max(0, nonCall - promptThinking);
        promptCalls = Math.max(0, p.value - nonCall);
      } else {
        promptAnswers = p.value;
      }
      continue;
    }
    if (p.key === "tool") {
      promptToolResults = p.value;
      continue;
    }
    baseMap[p.key] = p.value;
  }
  const outTotal = Math.max(0, outputTokens);
  const outThinking = Math.min(Math.max(0, genReasoning), outTotal);
  const nonThinking = Math.max(0, outTotal - outThinking);
  const genNonThinking = Math.max(0, genAnswers) + Math.max(0, genCalls);
  let outAnswers = 0;
  let outCalls = 0;
  if (genNonThinking > 0) {
    outAnswers = Math.round(nonThinking * Math.max(0, genAnswers) / genNonThinking);
    outCalls = Math.max(0, nonThinking - outAnswers);
  } else if (outThinking > 0) {
    outAnswers = nonThinking;
  } else {
    outAnswers = nonThinking;
  }
  const values = {
    system: baseMap.system || 0,
    checkpoint: baseMap.checkpoint || 0,
    user: baseMap.user || 0,
    inject: baseMap.inject || 0,
    skill: baseMap.skill || 0,
    toolCalls: promptToolResults + promptCalls + outCalls,
    thinking: promptThinking + outThinking,
    answers: promptAnswers + outAnswers
  };
  return RING_ORDER.map((key) => ({
    key,
    color: RING_COLOR[key],
    value: values[key]
  }));
}
function memberHueOf(index, isRoot) {
  if (isRoot) return "var(--lc-brand)";
  const deg = Math.round(index * 137.508 % 360);
  return `hsl(${deg} 58% 52%)`;
}

// src/shared/assemble.ts
function assembleAt(nodes, requests, current, seq) {
  if (seq === null) {
    const activeNodes = nodes.filter((n) => n.inActiveWindow);
    const total2 = Object.values(current).reduce((acc, v) => acc + v, 0);
    return {
      live: true,
      seq: null,
      systemTokens: current.system,
      nodes: activeNodes,
      breakdown: { ...current },
      total: total2
    };
  }
  const req = requests.find((r) => r.seq === seq) || null;
  const visible = nodes.filter((n) => {
    if (n.seq > seq) return false;
    if (n.gone !== void 0 && n.gone <= seq) return false;
    return true;
  });
  if (req) {
    const breakdown2 = {
      system: req.system,
      checkpoint: req.checkpoint,
      user: req.user,
      inject: req.inject,
      skill: req.skill,
      assistant: req.assistant,
      tool: req.tool
    };
    return {
      live: false,
      seq,
      systemTokens: req.system,
      nodes: visible,
      breakdown: breakdown2,
      total: req.total
    };
  }
  const breakdown = emptyBreakdown();
  breakdown.system = current.system;
  for (const n of visible) {
    if (!n.pending) breakdown[n.cat] += n.tokens;
  }
  const total = Object.values(breakdown).reduce((acc, v) => acc + v, 0);
  return {
    live: false,
    seq,
    systemTokens: breakdown.system,
    nodes: visible,
    breakdown,
    total
  };
}
function computeStepDelta(nodes, requests, current, seq, baseSeq) {
  const after = assembleAt(nodes, requests, current, seq);
  const before = baseSeq === null ? null : assembleAt(nodes, requests, current, baseSeq);
  const byCat = {};
  const cats = ["system", "checkpoint", "user", "inject", "skill", "assistant", "tool"];
  for (const c of cats) {
    byCat[c] = { addedCount: 0, removedCount: 0, addedTokens: 0, removedTokens: 0, netTokens: 0 };
  }
  const beforeMap = /* @__PURE__ */ new Map();
  if (before) {
    for (const n of before.nodes) beforeMap.set(n.seq, n);
  }
  const afterMap = /* @__PURE__ */ new Map();
  for (const n of after.nodes) afterMap.set(n.seq, n);
  const addedSeqs = [];
  const removedSeqs = [];
  for (const n of after.nodes) {
    const prev = beforeMap.get(n.seq);
    if (!prev) {
      addedSeqs.push(n.seq);
      const tok = n.tokens || n.estTokens;
      byCat[n.cat].addedCount += 1;
      byCat[n.cat].addedTokens += tok;
    }
  }
  if (before) {
    for (const n of before.nodes) {
      if (!afterMap.has(n.seq)) {
        removedSeqs.push(n.seq);
        const tok = n.tokens || n.estTokens;
        byCat[n.cat].removedCount += 1;
        byCat[n.cat].removedTokens += tok;
      }
    }
  }
  const sysDiff = after.breakdown.system - (before ? before.breakdown.system : 0);
  if (sysDiff > 0) {
    byCat.system.addedTokens = sysDiff;
    if (!before && after.breakdown.system > 0) byCat.system.addedCount = 1;
  } else if (sysDiff < 0) {
    byCat.system.removedTokens = -sysDiff;
  }
  for (const c of cats) {
    byCat[c].netTokens = after.breakdown[c] - (before ? before.breakdown[c] : 0);
  }
  return {
    seq: seq ?? (requests.length ? requests[requests.length - 1].seq : -1),
    baseSeq,
    byCat,
    addedSeqs,
    removedSeqs,
    netTokens: after.total - (before ? before.total : 0)
  };
}

// src/server/conversationService.ts
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
var ID_RE = /^[0-9a-f-]{8,}$/i;
var META_TTL_MS = 5e3;
var LIST_TTL_MS = 1e4;
var metaCache = /* @__PURE__ */ new Map();
var inFlightConv = /* @__PURE__ */ new Set();
var topLevelIds = /* @__PURE__ */ new Set();
var listState = {
  fetchedAt: 0,
  inFlight: null,
  loaded: false
};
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
      return existsSync(join(appData, "brain")) ? [appData] : [];
    }
    return [];
  }
  const root = join(homedir(), ".gemini");
  return safeReaddir(root).sort().map((name) => join(root, name)).filter((c) => existsSync(join(c, "brain")));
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
function refreshConversationMeta(convId) {
  if (!convId || !ID_RE.test(convId) || inFlightConv.has(convId)) return;
  inFlightConv.add(convId);
  callConversationService("GetConversation", { conversationId: convId }).then((res) => {
    const parsed = parseMeta(res);
    if (parsed) {
      const prev = metaCache.get(convId);
      metaCache.set(convId, {
        ...parsed,
        title: parsed.title || prev?.title || ""
      });
    }
  }).finally(() => {
    inFlightConv.delete(convId);
  });
}
function refreshConversationList(force = false) {
  const now = Date.now();
  if (listState.inFlight) return listState.inFlight;
  if (!force && listState.loaded && now - listState.fetchedAt < LIST_TTL_MS) return Promise.resolve();
  if (!force && !listState.loaded && now - listState.fetchedAt < 2e3) return Promise.resolve();
  const req = callConversationService("ListConversations", { pageSize: 100, includeArchived: true }).then((res) => {
    listState.fetchedAt = Date.now();
    if (!res || !Array.isArray(res.conversations)) return;
    listState.loaded = true;
    topLevelIds.clear();
    for (const item of res.conversations) {
      const parsed = parseMeta(item);
      if (!parsed) continue;
      if (!parsed.parentConversationId) topLevelIds.add(parsed.id);
      const prev = metaCache.get(parsed.id);
      metaCache.set(parsed.id, {
        ...parsed,
        title: parsed.title || prev?.title || ""
      });
    }
  }).finally(() => {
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
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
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
function isKnownTopLevelConversation(id) {
  return topLevelIds.has(id);
}
var CHILD_LIST_TTL_MS = 4e3;
var childListCache = /* @__PURE__ */ new Map();
async function listChildConversations(parentId, force = false) {
  if (!parentId || !ID_RE.test(parentId)) return [];
  const now = Date.now();
  const cached = childListCache.get(parentId);
  if (!force && cached && now - cached.fetchedAt < CHILD_LIST_TTL_MS) {
    return cached.items;
  }
  const res = await callConversationService("ListConversations", {
    parentConversationId: parentId,
    pageSize: 100,
    includeArchived: true
  });
  if (!res || !Array.isArray(res.conversations)) {
    return cached?.items || [];
  }
  const out = [];
  for (const item of res.conversations) {
    const parsed = parseMeta(item);
    if (parsed) {
      const prev = metaCache.get(parsed.id);
      const merged = {
        ...parsed,
        title: parsed.title || prev?.title || ""
      };
      metaCache.set(parsed.id, merged);
      out.push(merged);
    }
  }
  childListCache.set(parentId, { fetchedAt: Date.now(), items: out });
  if (childListCache.size > 60) {
    const first = childListCache.keys().next().value;
    if (first !== void 0) childListCache.delete(first);
  }
  return out;
}
function getCachedConvMeta(convId) {
  if (!convId || !ID_RE.test(convId)) return null;
  const hit = metaCache.get(convId) || null;
  if (!hit || Date.now() - hit.fetchedAt >= META_TTL_MS) {
    refreshConversationMeta(convId);
  }
  return hit;
}
function getAllCachedConvMeta() {
  refreshConversationList();
  return metaCache;
}

// src/server/fleet.ts
import { existsSync as existsSync3, readdirSync as readdirSync4, readFileSync as readFileSync3, statSync as statSync4 } from "node:fs";
import { join as join5 } from "node:path";

// src/server/transcript.ts
import { readFileSync as readFileSync2 } from "node:fs";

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
  time: /* @__PURE__ */ new Set(["-f", "--format", "-o", "--output"])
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
  let active = "";
  for (const l of lines) {
    const t = l.trim();
    if (!t || t.startsWith("#")) continue;
    active = t;
    break;
  }
  rest = active || rest;
  for (let guard = 0; guard < 4; guard++) {
    const cdMatch = /^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/.exec(rest);
    if (!cdMatch) break;
    rest = rest.slice(cdMatch[0].length).trim();
  }
  for (let guard = 0; guard < 4; guard++) {
    const expMatch = /^export\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/.exec(rest);
    if (!expMatch) break;
    rest = rest.slice(expMatch[0].length).trim();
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
      if (ch === '"' || ch === "'") {
        const end = rest.indexOf(ch, i + 1);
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
      if (base === "timeout" && /^\d+[smhd]?$/.test(cur)) {
        idx++;
        continue;
      }
      break;
    }
  }
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
  const head = tokens[idx] || tokens[0] || "shell";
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
    const background = args.IsDaemon === true || /running as a background task/i.test(output);
    const bypassSandbox = args.BypassSandbox === true;
    const exitMatch = /Command exited with code (\d+)/.exec(output) || /exit status (\d+)/i.exec(error || output);
    const exitCode = exitMatch ? Number(exitMatch[1]) : void 0;
    const isErr = status === "ERROR" || Boolean(error) || exitCode !== void 0 && exitCode !== 0;
    const killed = /killed by signal|terminated/i.test(output + error);
    const cmdStatus = killed ? "killed" : isErr ? "failed" : background && exitCode === void 0 && status !== "DONE" ? "running" : "completed";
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
        truncated: /truncated/i.test(output),
        hasStderr: /stderr|error:/i.test(output) || Boolean(error),
        inActiveWindow
      }
    ];
  }
  if (toolName === "mcp_agy-fast_fast_run_checks" && Array.isArray(args.commands)) {
    const list = args.commands;
    const perTok = list.length > 0 ? Math.round(tokens / list.length) : tokens;
    const out = [];
    for (const item of list) {
      const cmd = typeof item?.command === "string" ? item.command.trim() : "";
      if (!cmd) continue;
      const isErr = status === "ERROR" || Boolean(error);
      out.push({
        seq,
        turn,
        step,
        time,
        tool: "fast_run_checks",
        cmd,
        firstLine: firstLineOf(cmd),
        program: extractProgram(cmd),
        summary: typeof item.name === "string" ? item.name : void 0,
        cwd: typeof item.cwd === "string" ? item.cwd : typeof args.cwd === "string" ? args.cwd : void 0,
        status: isErr ? "failed" : "completed",
        exitCode: isErr ? 1 : 0,
        durationMs,
        background: false,
        bypassSandbox: false,
        lineCount: lineCountOf(cmd),
        tokens: perTok,
        chars: Math.round(chars / Math.max(1, list.length)),
        truncated: /truncated/i.test(output),
        hasStderr: isErr,
        inActiveWindow
      });
    }
    return out;
  }
  return [];
}

// src/server/fileOpsParser.ts
import { realpathSync, statSync } from "node:fs";
import { basename as basename2, isAbsolute, join as join2 } from "node:path";
import { pathToFileURL } from "node:url";
var IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
function linesOf(text) {
  if (typeof text !== "string" || !text) return 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") n++;
  }
  return text.endsWith("\n") ? n : n + 1;
}
function canonicalExistingFileUri(target) {
  if (!target || typeof target !== "string" || target.length > 4096 || !isAbsolute(target)) return null;
  if (/[\0\\]/.test(target)) return null;
  if (target.split("/").some((seg) => seg === "." || seg === "..")) return null;
  try {
    const real = realpathSync(target);
    return statSync(real).isFile() ? pathToFileURL(real).href : null;
  } catch {
    return null;
  }
}
function resolveMaybeRelative(p, cwd) {
  if (!p) return "";
  if (isAbsolute(p)) return p;
  return cwd && isAbsolute(cwd) ? join2(cwd, p) : p;
}
function extractFileOps(input) {
  const { seq, turn, step, time, toolName, args, err, tokens, inActiveWindow } = input;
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
      name: basename2(clean) || clean,
      uri: canonicalExistingFileUri(clean),
      added: opts.added || 0,
      removed: opts.removed || 0,
      readRange: opts.readRange,
      detail: opts.detail,
      err,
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
    const added = linesOf(args.Replacement);
    const removed = linesOf(args.Target);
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
    const cwd = typeof args.cwd === "string" ? args.cwd : void 0;
    const edits = args.edits;
    const perTok = edits.length > 0 ? Math.round(tokens / edits.length) : tokens;
    for (const e of edits) {
      if (!e?.path) continue;
      const fullPath = resolveMaybeRelative(e.path, cwd);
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
      pushOp(fullPath, "write", { added, removed, tok: perTok });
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
          items.push({ path: resolveMaybeRelative(s.path, cwd), detail: rangeStr });
        }
      }
    }
    const perTok = items.length > 0 ? Math.round(tokens / items.length) : tokens;
    for (const it of items) {
      pushOp(it.path, "read", { readRange: it.detail, tok: perTok });
    }
    return out;
  }
  if (toolName === "mcp_agy-fast_fast_batch_search" && Array.isArray(args.queries)) {
    const cwd = typeof args.cwd === "string" ? args.cwd : void 0;
    const queries = args.queries;
    const perTok = queries.length > 0 ? Math.round(tokens / queries.length) : tokens;
    for (const q of queries) {
      if (!q?.pattern || q.type === "git") continue;
      const target = q.path ? resolveMaybeRelative(q.path, cwd) : cwd || q.pattern;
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

// src/server/transcriptIO.ts
import { closeSync, openSync, readdirSync as readdirSync2, readSync, statSync as statSync2 } from "node:fs";
import { basename as basename3, join as join3 } from "node:path";
var UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
var MAX_DISPLAY_BYTES = 512 * 1024;
var observedCompactionByModel = /* @__PURE__ */ new Map();
function recordCompactionObservation(model, sampleKey, beforeTokens, contextWindow) {
  const m = String(model || "").trim().toLowerCase();
  if (!m || !Number.isFinite(beforeTokens) || beforeTokens <= 0) return;
  const minAuto = Math.floor(contextWindow * 0.4);
  if (beforeTokens < minAuto || beforeTokens > contextWindow) return;
  let bucket = observedCompactionByModel.get(m);
  if (!bucket) {
    bucket = /* @__PURE__ */ new Map();
    observedCompactionByModel.set(m, bucket);
  }
  bucket.set(sampleKey, beforeTokens);
  if (bucket.size > 40) {
    const oldest = bucket.keys().next().value;
    if (oldest !== void 0) bucket.delete(oldest);
  }
}
function resolveCompactionThreshold(model, contextWindow, maxOutputTokens) {
  const m = String(model || "").trim().toLowerCase();
  const bucket = m ? observedCompactionByModel.get(m) : void 0;
  if (bucket && bucket.size > 0) {
    const vals = [...bucket.values()].sort((a, b) => a - b);
    const mid = Math.floor(vals.length / 2);
    const median = vals.length % 2 === 1 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
    return {
      threshold: Math.max(1e4, Math.round(median / 1e3) * 1e3),
      source: "observed",
      samples: vals.length
    };
  }
  return {
    threshold: defaultCompactionThreshold(contextWindow, maxOutputTokens),
    source: "estimated",
    samples: 0
  };
}
function statOf(path) {
  try {
    const st = statSync2(path);
    return { size: st.size, mtime: st.mtimeMs, ino: st.ino };
  } catch {
    return { size: -1, mtime: 0, ino: 0 };
  }
}
function resolveTranscriptPath(appData, convId) {
  if (!appData || !convId || !ID_RE.test(convId)) return null;
  const logsDir = join3(appData, "brain", convId, ".system_generated", "logs");
  const fullPath = join3(logsDir, "transcript_full.jsonl");
  const compactPath = join3(logsDir, "transcript.jsonl");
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
      return s.slice(1, -1);
    }
  }
  return s;
}
function oneLine(s, maxLen = 110) {
  const out = String(s || "").replace(/`([^`]+)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\s+/g, " ").trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}\u2026` : out;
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
function distributeInteger(total, weights) {
  const n = weights.length;
  if (n === 0 || total <= 0) return new Array(n).fill(0);
  const safeWeights = weights.map((w) => Number.isFinite(w) && w > 0 ? w : 0);
  let sumW = safeWeights.reduce((acc, w) => acc + w, 0);
  const effective = sumW > 0 ? safeWeights : new Array(n).fill(1);
  if (sumW <= 0) sumW = n;
  const floors = new Array(n);
  const remainders = new Array(n);
  let floorSum = 0;
  for (let i = 0; i < n; i++) {
    const exact = total * effective[i] / sumW;
    const fl = Math.floor(exact);
    floors[i] = fl;
    floorSum += fl;
    remainders[i] = { idx: i, frac: exact - fl };
  }
  const rem = total - floorSum;
  remainders.sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let k = 0; k < rem && k < n; k++) {
    floors[remainders[k].idx] += 1;
  }
  return floors;
}
function inferContextWindow(model) {
  const m = String(model || "").toLowerCase();
  if (!m) return { contextWindow: 1e6, maxOutputTokens: 65536, windowSource: "default" };
  if (m.includes("claude")) return { contextWindow: 2e5, maxOutputTokens: 32768, windowSource: "mapped" };
  if (m.includes("gpt-4.1") || m.includes("gpt-5")) {
    return { contextWindow: 1e6, maxOutputTokens: 32768, windowSource: "mapped" };
  }
  if (m.includes("gpt-4") || m.includes("o1") || m.includes("o3") || m.includes("o4")) {
    return { contextWindow: 2e5, maxOutputTokens: 32768, windowSource: "mapped" };
  }
  if (m.includes("gemini")) return { contextWindow: 1e6, maxOutputTokens: 65536, windowSource: "mapped" };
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
  const gemMatch = low.match(/^gemini-(?:\d+(?:\.\d+)?-)?([a-z]+)(?:-(xhigh|high|medium|low|lite))?$/);
  if (gemMatch) {
    const family = gemMatch[1].charAt(0).toUpperCase() + gemMatch[1].slice(1);
    return gemMatch[2] ? `${family} (${gemMatch[2]})` : family;
  }
  return raw;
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
function normalizeArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return {};
  const out = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed.startsWith("[") && trimmed.endsWith("]") || trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          out[k] = JSON.parse(trimmed);
          continue;
        } catch {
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
  const m = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const core = m ? m[1] : text;
  return oneLine(core, 240);
}
function parseTranscriptBuffer(buf) {
  const rawSteps = [];
  const offsets = [];
  let pos = 0;
  let lineIndex = 0;
  while (pos < buf.length) {
    let nl = buf.indexOf(10, pos);
    if (nl === -1) nl = buf.length;
    let end = nl;
    if (end > pos && buf[end - 1] === 13) end--;
    if (end > pos) {
      const slice = buf.subarray(pos, end).toString("utf-8");
      if (slice.trim()) {
        try {
          const obj = JSON.parse(slice);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            const rec = obj;
            const stepIndex = Number.isFinite(rec.step_index) ? Math.floor(Number(rec.step_index)) : lineIndex;
            const offsetEntry = { stepIndex, lineIndex, start: pos, length: end - pos };
            rawSteps.push({ obj: rec, offsetEntry });
            offsets.push(offsetEntry);
          }
        } catch {
        }
      }
    }
    lineIndex++;
    pos = nl + 1;
  }
  return { rawSteps, offsets };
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
function readStepDetail(transcriptPath, offsetEntry, maxDisplayBytes = MAX_DISPLAY_BYTES) {
  if (!transcriptPath || !offsetEntry || offsetEntry.length <= 0) return null;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const buf = Buffer.allocUnsafe(offsetEntry.length);
    const bytesRead = readSync(fd, buf, 0, offsetEntry.length, offsetEntry.start);
    const slice = buf.subarray(0, bytesRead).toString("utf-8");
    const step = JSON.parse(slice);
    let truncatedDisplay = false;
    for (const field of ["content", "thinking", "error"]) {
      if (typeof step[field] === "string") {
        const res = truncateString(step[field], maxDisplayBytes);
        step[field] = res.value;
        if (res.truncated) truncatedDisplay = true;
      }
    }
    if (Array.isArray(step.tool_calls)) {
      step.tool_calls = step.tool_calls.map((tc) => {
        if (!tc || typeof tc !== "object") return tc;
        const copy = { ...tc };
        if (copy.args && typeof copy.args === "object") {
          const nextArgs = {};
          for (const [k, v] of Object.entries(copy.args)) {
            const unq = typeof v === "string" ? unquote(v) : v;
            if (typeof unq === "string") {
              const res = truncateString(unq, maxDisplayBytes);
              nextArgs[k] = res.value;
              if (res.truncated) truncatedDisplay = true;
            } else {
              nextArgs[k] = unq;
            }
          }
          copy.args = nextArgs;
        }
        return copy;
      });
    }
    return { step, truncatedDisplay };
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
    const buf = Buffer.allocUnsafe(8192);
    const bytesRead = readSync(fd, buf, 0, 8192, 0);
    const text = buf.subarray(0, bytesRead).toString("utf-8");
    const firstNl = text.indexOf("\n");
    const firstLine = firstNl >= 0 ? text.slice(0, firstNl) : text;
    const obj = JSON.parse(firstLine);
    if (obj?.type === "USER_INPUT") {
      return extractUserPreview(obj.content);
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
var RECENT_DIR_CACHE_TTL_MS = 6e3;
var recentDirCache = null;
function invalidateConversationDirCache() {
  recentDirCache = null;
}
function listRecentConversations(appDataDirs, limit = 25) {
  const key = appDataDirs.join("|");
  const now = Date.now();
  if (recentDirCache && recentDirCache.key === key && now - recentDirCache.fetchedAt < RECENT_DIR_CACHE_TTL_MS) {
    return limit > 0 ? recentDirCache.entries.slice(0, limit) : recentDirCache.entries;
  }
  const entries = [];
  const seen = /* @__PURE__ */ new Set();
  for (const appData of appDataDirs) {
    const brainDir = join3(appData, "brain");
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
  return limit > 0 ? entries.slice(0, limit) : entries;
}

// src/server/workspaceConfig.ts
import { closeSync as closeSync2, existsSync as existsSync2, openSync as openSync2, readdirSync as readdirSync3, readFileSync, readSync as readSync2, realpathSync as realpathSync2, statSync as statSync3 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { basename as basename4, dirname as dirname2, isAbsolute as isAbsolute2, join as join4 } from "node:path";
import { pathToFileURL as pathToFileURL2 } from "node:url";
var LOCAL_CONFIG_TTL_MS = 3e4;
var PROJECT_STRONG_MARKERS = [".git", ".agent", ".gemini", "AGENTS.md", "GEMINI.md"];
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
  if (skillCatalogCache.data.size > 0 && now - skillCatalogCache.builtAt < LOCAL_CONFIG_TTL_MS) {
    return skillCatalogCache.data;
  }
  const catalog = /* @__PURE__ */ new Map();
  const home = homedir2();
  const dirs = [
    join4(home, ".gemini", "config", "skills"),
    join4(home, ".gemini", "antigravity", "builtin", "skills")
  ];
  for (const base of dirs) {
    let names = [];
    try {
      names = readdirSync3(base);
    } catch {
      continue;
    }
    for (const dir of names) {
      const p = join4(base, dir, "SKILL.md");
      try {
        const text = readFileSync(p, "utf-8").slice(0, 2048);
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
function projectNameFromWorkspaceRoot(rootPath) {
  const clean = rootPath.replace(/\/+$/, "");
  if (!clean) return "";
  const home = homedir2().replace(/\/+$/, "");
  const segs = clean.split("/");
  const wtIdx = segs.findIndex((s, idx) => idx > 1 && (s === ".worktrees" || s === "worktrees"));
  if (wtIdx > 1) {
    const repoPath = segs.slice(0, wtIdx).join("/");
    if (repoPath && repoPath !== home) {
      const repo = segs[wtIdx - 1];
      if (repo) return repo;
    }
  }
  return basename4(clean) || clean;
}
function registerProjectName(projectId, workspaceRoot, authoritative = false) {
  if (!projectId || !workspaceRoot) return;
  const name = projectNameFromWorkspaceRoot(workspaceRoot);
  if (!name) return;
  const prev = projectRegistry.get(projectId);
  if (!prev || authoritative && !prev.authoritative) {
    projectRegistry.set(projectId, { name, path: workspaceRoot, authoritative });
  }
}
function resolveProjectDisplay(projectId, workspaceRoot, authoritative = false) {
  const pid = (projectId || "").trim();
  const root = (workspaceRoot || "").trim();
  if (root) {
    const name = projectNameFromWorkspaceRoot(root);
    if (pid) registerProjectName(pid, root, authoritative);
    if (name) return { id: pid || root, name, path: root };
  }
  if (pid) {
    const hit = projectRegistry.get(pid);
    if (hit) return { id: pid, name: hit.name, path: hit.path };
    if (!UUID_RE.test(pid)) return { id: pid, name: pid };
  }
  return { id: "__unlinked__", name: "\u672A\u5173\u8054\u5DE5\u4F5C\u533A" };
}
function inferWorkspaceRootsFromPaths(candidates) {
  const home = homedir2().replace(/\/+$/, "");
  const geminiDir = join4(home, ".gemini");
  const strongScore = /* @__PURE__ */ new Map();
  const weakScore = /* @__PURE__ */ new Map();
  const dirState = /* @__PURE__ */ new Map();
  const probeDir = (dir) => {
    const hit = dirState.get(dir);
    if (hit !== void 0) return hit;
    if (!existsSync2(dir)) {
      dirState.set(dir, "missing");
      return "missing";
    }
    if (PROJECT_STRONG_MARKERS.some((m) => existsSync2(join4(dir, m)))) {
      dirState.set(dir, "strong");
      return "strong";
    }
    if (PROJECT_WEAK_MARKERS.some((m) => existsSync2(join4(dir, m)))) {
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
    let foundStrong = false;
    let firstWeak = "";
    for (let depth = 0; depth < 10; depth++) {
      if (!cur || cur === "/" || cur === home || isExcludedWorkspacePath(cur, home, geminiDir)) break;
      const st = probeDir(cur);
      if (st === "strong") {
        strongScore.set(cur, (strongScore.get(cur) || 0) + 1);
        foundStrong = true;
        break;
      }
      if (!firstWeak && st === "weak") {
        firstWeak = cur;
      }
      const parent = dirname2(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (!foundStrong && firstWeak) {
      weakScore.set(firstWeak, (weakScore.get(firstWeak) || 0) + 1);
    }
  }
  const chosen = strongScore.size > 0 ? strongScore : weakScore;
  return [...chosen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([root]) => root);
}
function inferWorkspaceRoots(fileOps, commands) {
  const candidates = [];
  for (const op of fileOps) {
    if (op.path && isAbsolute2(op.path)) candidates.push(dirname2(op.path));
  }
  for (const cmd of commands) {
    if (cmd.cwd && isAbsolute2(cmd.cwd)) candidates.push(cmd.cwd);
  }
  return inferWorkspaceRootsFromPaths(candidates);
}
function peekWorkspaceRootFromResolved(convId, resolved, parsedRoot) {
  const cached = convWorkspaceCache.get(convId);
  if (cached && cached.mtime === resolved.stat.mtime && cached.size === resolved.stat.size) {
    return cached.root;
  }
  if (parsedRoot) {
    convWorkspaceCache.set(convId, { mtime: resolved.stat.mtime, size: resolved.stat.size, root: parsedRoot });
    return parsedRoot;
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
    const home = homedir2().replace(/\/+$/, "");
    const geminiDir = join4(home, ".gemini");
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
function getLocalConfigRef(workspaceRoots = []) {
  const cleanRoots = [...new Set(workspaceRoots.filter((r) => r && isAbsolute2(r)))].sort();
  const cacheKey = cleanRoots.join("|");
  const now = Date.now();
  const cached = localConfigCache.get(cacheKey);
  if (cached && now - cached.builtAt < LOCAL_CONFIG_TTL_MS) {
    return cached.data;
  }
  const home = homedir2();
  const ruleFiles = [];
  const skillFiles = [];
  const seenRealPaths = /* @__PURE__ */ new Set();
  const readStatEst = (p, scope, label) => {
    try {
      const st = statSync3(p);
      if (!st.isFile()) return null;
      let real = p;
      try {
        real = realpathSync2(p);
      } catch {
      }
      if (seenRealPaths.has(real)) return null;
      seenRealPaths.add(real);
      const text = st.size <= MAX_DISPLAY_BYTES ? readFileSync(p, "utf-8") : "";
      const estTokens = text ? estimateTextTokens(text) : Math.ceil(st.size / 4);
      let uri = null;
      try {
        uri = pathToFileURL2(real).href;
      } catch {
        uri = null;
      }
      return { path: p, label: label || basename4(p), bytes: st.size, estTokens, scope, uri };
    } catch {
      return null;
    }
  };
  for (const p of [join4(home, ".gemini", "GEMINI.md"), join4(home, ".gemini", "AGENTS.md")]) {
    const info = readStatEst(p, "global", basename4(p));
    if (info) ruleFiles.push(info);
  }
  const globalRulesDir = join4(home, ".gemini", "config", "rules");
  try {
    for (const name of readdirSync3(globalRulesDir)) {
      if (!name.endsWith(".md")) continue;
      const info = readStatEst(join4(globalRulesDir, name), "global", name);
      if (info) ruleFiles.push(info);
    }
  } catch {
  }
  const globalPluginsDir = join4(home, ".gemini", "config", "plugins");
  try {
    for (const dir of readdirSync3(globalPluginsDir)) {
      const pDir = join4(globalPluginsDir, dir);
      try {
        const pj = JSON.parse(readFileSync(join4(pDir, "plugin.json"), "utf-8"));
        if (pj?.disabled === true) continue;
      } catch {
      }
      const rDir = join4(pDir, "rules");
      try {
        for (const name of readdirSync3(rDir)) {
          if (!name.endsWith(".md")) continue;
          const info = readStatEst(join4(rDir, name), "plugin", `${dir}/rules/${name}`);
          if (info) ruleFiles.push(info);
        }
      } catch {
      }
    }
  } catch {
  }
  for (const ws of cleanRoots) {
    const wsName = basename4(ws) || ws;
    for (const fname of ["AGENTS.md", "GEMINI.md"]) {
      const info = readStatEst(join4(ws, fname), "workspace", `${wsName}/${fname}`);
      if (info) ruleFiles.push(info);
    }
    for (const sub of [join4(ws, ".agent", "rules"), join4(ws, ".gemini", "rules")]) {
      try {
        for (const name of readdirSync3(sub)) {
          if (!name.endsWith(".md")) continue;
          const info = readStatEst(join4(sub, name), "workspace", `${wsName}/${name}`);
          if (info) ruleFiles.push(info);
        }
      } catch {
      }
    }
  }
  const globalSkillsDir = join4(home, ".gemini", "config", "skills");
  try {
    for (const name of readdirSync3(globalSkillsDir)) {
      const info = readStatEst(join4(globalSkillsDir, name, "SKILL.md"), "global", name);
      if (info) skillFiles.push(info);
    }
  } catch {
  }
  ruleFiles.sort((a, b) => b.estTokens - a.estTokens || a.label.localeCompare(b.label));
  const data = {
    ruleCount: ruleFiles.length,
    rulesEstTokens: ruleFiles.reduce((acc, f) => acc + f.estTokens, 0),
    skillCount: skillFiles.length,
    skillsEstTokens: skillFiles.reduce((acc, f) => acc + f.estTokens, 0),
    rules: ruleFiles.slice(0, 40),
    workspaceRoots: cleanRoots
  };
  localConfigCache.set(cacheKey, { builtAt: now, data });
  if (localConfigCache.size > 16) {
    const first = localConfigCache.keys().next().value;
    if (first !== void 0) localConfigCache.delete(first);
  }
  return data;
}
function loadRuleDetail(rulePath, workspaceRoots = []) {
  if (!rulePath || !isAbsolute2(rulePath)) return null;
  let targetReal;
  try {
    targetReal = realpathSync2(rulePath);
  } catch {
    return null;
  }
  const ref = getLocalConfigRef(workspaceRoots);
  const matched = ref.rules.find((r) => {
    try {
      return realpathSync2(r.path) === targetReal;
    } catch {
      return r.path === rulePath;
    }
  });
  if (!matched) return null;
  try {
    const st = statSync3(targetReal);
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
      content,
      truncatedDisplay
    };
  } catch {
    return null;
  }
}

// src/server/transcript.ts
var SKILL_PATH_RE = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/;
var CACHE_MAX_ENTRIES = 16;
var IDLE_GAP_MS = 12e4;
var parseCache = /* @__PURE__ */ new Map();
function peekConversationWorkspaceRoot(appData, convId) {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return "";
  const parsedRoot = parseCache.get(resolved.path)?.snapshot.summary.workspaceRoot;
  return peekWorkspaceRootFromResolved(convId, resolved, parsedRoot);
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
function buildContextSnapshot(rawStepsInput, meta = {}) {
  const {
    conversationId = "",
    sourceFile = "transcript_full.jsonl",
    etag = "",
    title = "",
    running = false,
    project,
    includeLocalConfig = true
  } = meta;
  const steps = [];
  let pendingCalls = [];
  let pendingIdx = 0;
  let currentTurn = 0;
  for (let i = 0; i < rawStepsInput.length; i++) {
    const entry = rawStepsInput[i];
    const isWrapped = "obj" in entry && entry.obj && typeof entry.obj === "object" && "offsetEntry" in entry;
    const raw = isWrapped ? entry.obj : entry;
    const offsetEntry = isWrapped ? entry.offsetEntry : {
      stepIndex: Number.isFinite(raw.step_index) ? Math.floor(Number(raw.step_index)) : i,
      lineIndex: i,
      start: 0,
      length: 0
    };
    const type = String(raw.type || "");
    const source = String(raw.source || "");
    const status = String(raw.status || "");
    const createdAt = typeof raw.created_at === "string" ? raw.created_at : "";
    const parsedTime = createdAt ? Date.parse(createdAt) : 0;
    const time = Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : 0;
    const stepIndex = Number.isFinite(raw.step_index) ? Math.floor(Number(raw.step_index)) : offsetEntry.stepIndex;
    if (type === "USER_INPUT") {
      currentTurn++;
    }
    const turn = Math.max(1, currentTurn || (type === "PLANNER_RESPONSE" ? 1 : 0));
    let calls = [];
    let matchedTool = null;
    let label = type;
    let preview = "";
    let cat = "inject";
    let skillName = "";
    let mcpServer = "";
    let form = "";
    let assistantKind;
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
      }
      cat = "tool";
      const tName = matchedTool?.name || "";
      const tArgs = matchedTool?.args || {};
      if (tName === "read_file" || tName === "view_file") {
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
      preview = oneLine(errorStr || contentStr, 240);
    } else if (type === "CHECKPOINT") {
      pendingCalls = [];
      pendingIdx = 0;
      cat = "checkpoint";
      label = "Compaction Checkpoint";
      preview = oneLine(contentStr, 240);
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
    } else if (type === "ERROR_MESSAGE") {
      cat = "inject";
      form = "error";
      label = "Error Message";
      preview = oneLine(errorStr || contentStr, 240);
    } else {
      cat = "inject";
      form = type.toLowerCase() || "context";
      preview = oneLine(contentStr || errorStr, 240);
    }
    const inputTokens = Number(raw.input_tokens) || 0;
    const cacheReadTokens = Number(raw.cache_read_tokens) || 0;
    const outputTokens = Number(raw.output_tokens) || 0;
    const promptTokens = type === "PLANNER_RESPONSE" ? inputTokens + cacheReadTokens : 0;
    let estTokens = 0;
    if (type === "PLANNER_RESPONSE") {
      estTokens = rawAnswerTokens + rawCallTokens + mediaTokens;
      if (estTokens === 0 && outputTokens > 0) estTokens = 1;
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
      hasError: status === "ERROR" || type === "ERROR_MESSAGE" || Boolean(errorStr),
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
  const cpIndices = [];
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].type === "CHECKPOINT") cpIndices.push(i);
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
        if (steps[j].type === "PLANNER_RESPONSE" && steps[j].promptTokens > 0) {
          beforeTokens = steps[j].promptTokens;
          break;
        }
      }
    }
    let nextPlanner = null;
    for (let j = cpIdx + 1; j < steps.length; j++) {
      if (steps[j].type === "PLANNER_RESPONSE" && steps[j].promptTokens > 0) {
        nextPlanner = steps[j];
        break;
      }
    }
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
      isActive: cpIdx === lastCpIdx
    });
  }
  const reqBreakdownByIdx = /* @__PURE__ */ new Map();
  let hasPendingTail = false;
  let pendingTailEstTokens = 0;
  let currentPromptTokens = 0;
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
        for (let i = ep.startIdx; i < ep.endIdx; i++) {
          if (steps[i].type !== "CHECKPOINT") {
            steps[i].pendingInNextPrompt = true;
            pendingTailEstTokens += steps[i].estTokens;
          }
        }
        hasPendingTail = pendingTailEstTokens > 0 || ep.endIdx > ep.startIdx;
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
      if (steps[i].type !== "CHECKPOINT") preSteps.push(steps[i]);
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
      const intervalSteps = steps.slice(prevP.idx, currP.idx);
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
      }
    }
    if (isActive) {
      currentPromptTokens = latestP.promptTokens;
      for (let i = latestP.idx; i < ep.endIdx; i++) {
        steps[i].tokens = 0;
        steps[i].pendingInNextPrompt = true;
        pendingTailEstTokens += steps[i].estTokens;
      }
      hasPendingTail = ep.endIdx - 1 > latestP.idx;
    } else {
      for (let i = latestP.idx; i < ep.endIdx; i++) {
        steps[i].tokens = steps[i].estTokens;
      }
    }
    for (const p of epPlanners) {
      const rawCat = emptyBreakdown();
      let baseTok = ep.baselineTokens;
      let cpTok = ep.checkpointTokens;
      for (let i = ep.startIdx; i < p.idx; i++) {
        const s = steps[i];
        if (s.type === "CHECKPOINT") continue;
        rawCat[s.cat] += s.tokens;
      }
      if (baseTok + cpTok > p.promptTokens) {
        const [bAdj, cAdj] = distributeInteger(p.promptTokens, [baseTok, cpTok]);
        baseTok = bAdj;
        cpTok = cAdj;
        rawCat.user = 0;
        rawCat.inject = 0;
        rawCat.skill = 0;
        rawCat.assistant = 0;
        rawCat.tool = 0;
      } else {
        const targetFive = Math.max(0, p.promptTokens - baseTok - cpTok);
        const actualFive = rawCat.user + rawCat.inject + rawCat.skill + rawCat.assistant + rawCat.tool;
        if (actualFive !== targetFive) {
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
      if (isActive && p === latestP) {
        activeCurrentBreakdown = bd;
      }
    }
  }
  const requests = [];
  const events = [];
  const milestones = [];
  const fileOps = [];
  const commands = [];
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
  let lastActivityMs = steps.find((s) => s.time > 0)?.time || 0;
  let lastPlannerIdx = -1;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === "CHECKPOINT") {
      const cp = checkpoints.find((c) => c.stepIndex === s.stepIndex);
      events.push({
        id: `ev-cp-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: s.turn,
        step: turnStepCounters.get(s.turn) || 0,
        kind: "compaction",
        label: cp && cp.savedTokens > 0 ? `Context compacted (saved ${cp.savedTokens.toLocaleString()} tok)` : "Context compacted",
        detail: cp?.preview,
        tokensDelta: cp && cp.savedTokens > 0 ? -cp.savedTokens : void 0,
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
        detail: cp && cp.savedTokens > 0 ? `Saved ${cp.savedTokens.toLocaleString()} tok` : "Compaction checkpoint",
        value: cp?.savedTokens
      });
      prevPromptAny = 0;
      prevTurnModel = "";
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
        kind: s.type === "ERROR_MESSAGE" ? "error" : "inject",
        label: s.label,
        detail: s.preview,
        tokensDelta: s.tokens || s.estTokens,
        inActiveWindow: s.inActiveWindow
      });
    }
    if (s.type !== "PLANNER_RESPONSE" || s.promptTokens <= 0) continue;
    globalStepCounter++;
    const stepInTurn = (turnStepCounters.get(s.turn) || 0) + 1;
    turnStepCounters.set(s.turn, stepInTurn);
    stepToTurnStep.set(s.stepIndex, { turn: s.turn, step: stepInTurn });
    totalOutputTokens += s.outputTokens;
    const rawOutSum = s.rawThinkingTokens + s.rawAnswerTokens + s.rawCallTokens;
    if (s.outputTokens > 0 && rawOutSum > 0) {
      const [tG, aG, cG] = distributeInteger(s.outputTokens, [
        s.rawThinkingTokens,
        s.rawAnswerTokens,
        s.rawCallTokens
      ]);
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
    } else if (!isPostCheckpoint && globalStepCounter > 1 && deltaTokens >= 2e4) {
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
      for (let j = i - 1; j >= Math.max(0, lastPlannerIdx); j--) {
        const prevT = steps[j].toolTiming?.endMs || steps[j].time;
        if (prevT > 0) {
          if (s.time > 0 && s.time - prevT >= IDLE_GAP_MS) {
            totalIdleCarvedMs += s.time - prevT;
            stepStartMs = s.time;
          } else {
            stepStartMs = prevT;
          }
          break;
        }
      }
    }
    const toolIntervals = [];
    let batchHasError = s.hasError;
    let earliestToolStart = Infinity;
    let latestToolEnd = 0;
    for (let j = i + 1; j < steps.length; j++) {
      const next = steps[j];
      if (next.type === "PLANNER_RESPONSE" || next.type === "USER_INPUT" || next.type === "CHECKPOINT") break;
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
      } else if (s.outputTokens > 0) {
        llmMs = Math.max(200, Math.min(2e3, Math.round(s.outputTokens * 12)));
      }
    }
    const toolBusyMs = mergeBusyIntervals(toolIntervals);
    const activeEnd = Math.max(s.time, latestToolEnd, stepStartMs + llmMs);
    const spanWall = s.time > 0 ? Math.max(0, activeEnd - stepStartMs) : llmMs + toolBusyMs;
    const overheadMs = spanWall < IDLE_GAP_MS ? Math.max(0, spanWall - llmMs - toolBusyMs) : 0;
    const activeMs2 = llmMs + toolBusyMs + overheadMs;
    const tps = llmMs > 0 && s.outputTokens > 0 ? Math.round(s.outputTokens / (llmMs / 1e3) * 10) / 10 : 0;
    totalLlmMs += llmMs;
    totalToolBusyMs += toolBusyMs;
    totalOverheadMs += overheadMs;
    if (activeEnd > lastActivityMs) lastActivityMs = activeEnd;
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
        opener = {
          seq: steps[j].stepIndex,
          text: steps[j].preview || steps[j].label,
          tokens: steps[j].tokens || steps[j].estTokens
        };
        break;
      }
      if (steps[j].turn < s.turn) break;
    }
    const inputs = [];
    if (lastPlannerIdx >= 0) {
      for (let j = lastPlannerIdx + 1; j < i; j++) {
        const st = steps[j];
        if (st.type === "USER_INPUT" && opener && st.stepIndex === opener.seq) continue;
        if (st.type === "CHECKPOINT") continue;
        inputs.push({
          seq: st.stepIndex,
          cat: st.cat,
          label: st.label,
          tool: st.toolName || void 0,
          err: st.hasError || void 0,
          tokens: st.tokens || st.estTokens
        });
      }
    }
    const response = {
      seq: s.stepIndex,
      text: s.preview || s.label,
      calls: s.calls.map((c) => c.name),
      tokens: s.outputTokens || s.tokens || s.estTokens,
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
      activeMs: activeMs2,
      llmMs,
      toolBusyMs,
      overheadMs,
      tps,
      hasError: batchHasError,
      brief: { opener, inputs, response }
    });
    lastPlannerIdx = i;
  }
  const toolGroups = /* @__PURE__ */ new Map();
  const cmdGroups = /* @__PURE__ */ new Map();
  const skillGroups = /* @__PURE__ */ new Map();
  const mcpGroups = /* @__PURE__ */ new Map();
  const subagents = [];
  let humanInputs = 0;
  let answers = 0;
  let errorCount = 0;
  let liveReasoning = 0;
  let liveAnswerTokens = 0;
  let liveCallTokens = 0;
  for (const s of steps) {
    if (s.type === "USER_INPUT") humanInputs++;
    if (s.type === "PLANNER_RESPONSE") {
      if (s.assistantKind === "answer") answers++;
      if (s.inActiveWindow && !s.pendingInNextPrompt) {
        const rawSum = s.rawThinkingTokens + s.rawAnswerTokens + s.rawCallTokens;
        if (s.tokens > 0 && rawSum > 0) {
          const [tL, aL, cL] = distributeInteger(s.tokens, [
            s.rawThinkingTokens,
            s.rawAnswerTokens,
            s.rawCallTokens
          ]);
          liveReasoning += tL;
          liveAnswerTokens += aL;
          liveCallTokens += cL;
        } else {
          liveAnswerTokens += s.tokens;
        }
      }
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
    tg.count += 1;
    tg.tokens += s.tokens || s.estTokens;
    if (s.hasError) tg.errors = (tg.errors || 0) + 1;
    tg.lastTime = Math.max(tg.lastTime || 0, s.time);
    toolGroups.set(tName, tg);
    if (s.skillName) {
      const sg = skillGroups.get(s.skillName) || {
        name: s.skillName,
        count: 0,
        tokens: 0,
        path: String(tc?.args?.Path || tc?.args?.AbsolutePath || ""),
        lastTime: s.time
      };
      sg.count += 1;
      sg.tokens += s.tokens || s.estTokens;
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
        tokensDelta: s.tokens || s.estTokens,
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
      mg.tokens += s.tokens || s.estTokens;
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
        err: s.hasError,
        tokens: s.tokens || s.estTokens,
        inActiveWindow: s.inActiveWindow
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
        tokens: s.tokens || s.estTokens,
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
        const uuidMatch = (s.rawContent || s.preview || "").match(UUID_RE);
        const subId = uuidMatch ? uuidMatch[0] : "";
        const role = String(tc.args.Role || tc.args.TypeName || "Subagent");
        const rawPromptVal = tc.args.Prompt;
        const rawPromptStr = typeof rawPromptVal === "string" ? rawPromptVal.trim() : rawPromptVal && typeof rawPromptVal === "object" ? JSON.stringify(rawPromptVal, null, 2) : "";
        const clippedPrompt = rawPromptStr.length > 4e3 ? `${rawPromptStr.slice(0, 4e3)}
\u2026` : rawPromptStr;
        subagents.push({
          stepIndex: s.stepIndex,
          role,
          typeName: String(tc.args.TypeName || ""),
          model: String(tc.args.Model || "inherit"),
          conversationId: subId,
          ...clippedPrompt ? { prompt: clippedPrompt } : {},
          tokens: s.tokens || s.estTokens,
          status: s.status,
          time: s.time
        });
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
          tokensDelta: s.tokens || s.estTokens,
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
        tokensDelta: s.tokens || s.estTokens,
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
  const models = [...modelAgg.values()].map((m) => {
    const activeTotal = m.activeInputTokens + m.activeCacheReadTokens;
    return {
      ...m,
      cacheHitRate: m.totalPromptTokens > 0 ? m.cacheReadTokens / m.totalPromptTokens : 0,
      activeCacheHitRate: activeTotal > 0 ? m.activeCacheReadTokens / activeTotal : 0
    };
  });
  const latestReq = requests.length > 0 ? requests[requests.length - 1] : null;
  const latestModel = latestReq?.model || steps.find((s) => s.model)?.model || "";
  const { contextWindow, maxOutputTokens, windowSource } = inferContextWindow(latestModel);
  const firstTime = steps.find((s) => s.time > 0)?.time || 0;
  const lastTime = [...steps].reverse().find((s) => s.time > 0)?.time || firstTime;
  const wallMs = firstTime > 0 && lastTime >= firstTime ? lastTime - firstTime : totalLlmMs + totalToolBusyMs;
  const activeMs = totalLlmMs + totalToolBusyMs + totalOverheadMs;
  const overallTps = totalLlmMs > 0 && totalOutputTokens > 0 ? Math.round(totalOutputTokens / (totalLlmMs / 1e3) * 10) / 10 : 0;
  const sessionTotalPromptTokens = sessionInputTokens + sessionCacheReadTokens;
  const sessionCacheHitRate = sessionTotalPromptTokens > 0 ? sessionCacheReadTokens / sessionTotalPromptTokens : 0;
  const activeTotalPromptTokens = activeInputTokens + activeCacheReadTokens;
  const activeCacheHitRate = activeTotalPromptTokens > 0 ? activeCacheReadTokens / activeTotalPromptTokens : 0;
  const latestCacheHitRate = latestReq ? latestReq.cacheHitRate : 0;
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
  let fileReads = 0;
  let fileWrites = 0;
  let fileSearches = 0;
  let fileImages = 0;
  for (const op of fileOps) {
    if (op.kind === "read") fileReads++;
    else if (op.kind === "write") fileWrites++;
    else if (op.kind === "search") fileSearches++;
    else if (op.kind === "image") fileImages++;
  }
  const toolCallsCount = [...toolGroups.values()].reduce((acc, g) => acc + g.count, 0);
  const counts = {
    turns: Math.max(humanInputs, requests.length > 0 ? requests[requests.length - 1].turn : 0),
    steps: requests.length,
    totalSteps: steps.length,
    activeSteps: steps.length - activeStartIdx,
    humanInputs,
    answers,
    skills: [...skillGroups.values()].reduce((acc, g) => acc + g.count, 0),
    toolCalls: toolCallsCount,
    commands: commands.length,
    events: events.length,
    injects: events.filter((e) => e.kind === "inject").length,
    compactions: checkpoints.length,
    modelSwitches,
    errors: errorCount,
    fileReads,
    fileWrites,
    fileSearches,
    fileImages
  };
  const timing = {
    activeMs,
    llmMs: totalLlmMs,
    toolBusyMs: totalToolBusyMs,
    overheadMs: totalOverheadMs,
    idleCarvedMs: totalIdleCarvedMs,
    wallMs,
    outputTokens: totalOutputTokens,
    tps: overallTps,
    llmCalls: requests.length,
    toolCalls: toolCallsCount,
    spans: timingSpans
  };
  const sortTally = (m) => [...m.values()].sort((a, b) => b.count - a.count || b.tokens - a.tokens || a.name.localeCompare(b.name));
  const workspaceRoots = inferWorkspaceRoots(fileOps, commands);
  const primaryWorkspaceRoot = workspaceRoots[0];
  if (project && primaryWorkspaceRoot) registerProjectName(project, primaryWorkspaceRoot, true);
  for (const cp of checkpoints) {
    if (cp.beforeTokens <= 0) continue;
    let cpModel = "";
    for (let i = requests.length - 1; i >= 0; i--) {
      if (requests[i].seq < cp.stepIndex && requests[i].model) {
        cpModel = requests[i].model;
        break;
      }
    }
    if (!cpModel && models.length <= 1) cpModel = latestModel;
    if (!cpModel) continue;
    const cpWin = inferContextWindow(cpModel).contextWindow;
    recordCompactionObservation(cpModel, `${conversationId}#${cp.stepIndex}`, cp.beforeTokens, cpWin);
  }
  const compactionInfo = resolveCompactionThreshold(latestModel, contextWindow, maxOutputTokens);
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
      inputTokens: latestReq ? latestReq.inputTokens : 0,
      cacheReadTokens: latestReq ? latestReq.cacheReadTokens : 0,
      sessionInputTokens,
      sessionCacheReadTokens,
      sessionTotalPromptTokens,
      sessionCacheHitRate,
      activeInputTokens,
      activeCacheReadTokens,
      activeCacheHitRate,
      latestCacheHitRate,
      latestOutputTokens: latestReq ? latestReq.outputTokens : 0,
      totalOutputTokens,
      totalBilledTokens: sessionTotalPromptTokens + totalOutputTokens,
      isMultiModel: models.length > 1,
      modelSwitches,
      activeModelSwitches,
      switchColdPrefillTokens: switchColdPrefillTokensTotal,
      activeSwitchColdPrefillTokens: activeSwitchColdPrefillTokensTotal,
      hasPendingTail,
      pendingTailEstTokens,
      firstTimestamp: firstTime ? new Date(firstTime).toISOString() : "",
      lastTimestamp: lastTime ? new Date(lastTime).toISOString() : "",
      generatedReasoning,
      generatedAnswerTokens,
      generatedCallTokens,
      liveReasoning,
      liveAnswerTokens,
      liveCallTokens,
      running,
      project,
      workspaceRoot: primaryWorkspaceRoot,
      hasFleet: subagents.length > 0,
      subagentCount: subagents.length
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
    toolTally: sortTally(toolGroups),
    commandTally: sortTally(cmdGroups),
    skillTally: sortTally(skillGroups),
    mcpTally: sortTally(mcpGroups),
    subagents,
    localConfigRef: includeLocalConfig ? getLocalConfigRef(workspaceRoots) : null,
    recentConversations: []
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
function analyzeConversation(appData, convId, options = {}) {
  const resolved = resolveTranscriptPath(appData, convId);
  if (!resolved) return null;
  const { path, sourceFile, stat } = resolved;
  const key = `${path}:${stat.mtime}:${stat.size}:${stat.ino}`;
  const hit = parseCache.get(path);
  if (hit && hit.key === key) {
    const s0 = hit.snapshot.summary;
    const latestComp = resolveCompactionThreshold(s0.model, s0.contextWindow, s0.maxOutputTokens);
    const needCfg = options.includeLocalConfig !== false && !hit.snapshot.localConfigRef;
    const needComp = s0.compactionThreshold !== latestComp.threshold || s0.compactionThresholdSource !== latestComp.source || s0.compactionThresholdSamples !== latestComp.samples;
    if (needCfg || needComp) {
      hit.snapshot = {
        ...hit.snapshot,
        summary: needComp ? {
          ...s0,
          compactionThreshold: latestComp.threshold,
          compactionThresholdSource: latestComp.source,
          compactionThresholdSamples: latestComp.samples
        } : s0,
        ...needCfg ? { localConfigRef: getLocalConfigRef(inferWorkspaceRoots(hit.snapshot.fileOps, hit.snapshot.commands)) } : {}
      };
    }
    setParseCache(path, hit);
    return hit.snapshot;
  }
  let buf;
  try {
    buf = readFileSync2(path);
  } catch {
    return null;
  }
  const { rawSteps, offsets } = parseTranscriptBuffer(buf);
  const etag = `${convId}|${sourceFile}|${stat.mtime}:${stat.size}:${stat.ino}`;
  const snapshot = buildContextSnapshot(rawSteps, {
    conversationId: convId,
    sourceFile,
    etag,
    title: options.title,
    running: options.running,
    project: options.project,
    includeLocalConfig: options.includeLocalConfig !== false
  });
  const offsetMap = /* @__PURE__ */ new Map();
  for (const off of offsets) offsetMap.set(off.stepIndex, off);
  const matchedToolByStep = /* @__PURE__ */ new Map();
  let pending = [];
  let pIdx = 0;
  for (let i = 0; i < rawSteps.length; i++) {
    const obj = rawSteps[i].obj;
    const stIdx = offsets[i].stepIndex;
    if (obj.type === "USER_INPUT" || obj.type === "CHECKPOINT") {
      pending = [];
      pIdx = 0;
    } else if (obj.type === "PLANNER_RESPONSE") {
      pending = parseToolCalls(obj.tool_calls).map((tc) => ({
        name: String(tc?.name || ""),
        args: normalizeArgs(tc?.args),
        label: describeToolCall(tc)
      }));
      pIdx = 0;
    } else if (obj.type === "GENERIC" && pIdx < pending.length) {
      matchedToolByStep.set(stIdx, pending[pIdx++]);
    }
  }
  setParseCache(path, {
    key,
    path,
    sourceFile,
    offsets,
    offsetMap,
    matchedToolByStep,
    snapshot
  });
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
  return {
    found: true,
    conversationId: convId,
    stepIndex,
    sourceFile: resolved.sourceFile,
    step: detail.step,
    matchedTool: cached.matchedToolByStep.get(stepIndex) || null,
    truncatedDisplay: detail.truncatedDisplay
  };
}

// src/server/fleet.ts
var swarmScanCache = { scannedAt: 0, byConv: /* @__PURE__ */ new Map() };
var SWARM_SCAN_TTL_MS = 5e3;
function readJsonSafe(path) {
  try {
    if (!existsSync3(path)) return null;
    return JSON.parse(readFileSync3(path, "utf-8"));
  } catch {
    return null;
  }
}
function findSwarmForConversation(appDataDirs, convId) {
  if (!convId || !ID_RE.test(convId)) return null;
  for (const appData of appDataDirs) {
    const swarmDir = join5(appData, "brain", convId, ".system_generated", "swarm");
    const membersFile = readJsonSafe(join5(swarmDir, "members.json"));
    if (membersFile && membersFile.members) {
      return { coordinatorId: convId, appData, swarmDir, membersFile };
    }
  }
  const now = Date.now();
  if (now - swarmScanCache.scannedAt > SWARM_SCAN_TTL_MS) {
    swarmScanCache.byConv.clear();
    swarmScanCache.scannedAt = now;
    for (const appData of appDataDirs) {
      const brainDir = join5(appData, "brain");
      let ids = [];
      try {
        ids = readdirSync4(brainDir);
      } catch {
        continue;
      }
      for (const id of ids) {
        if (!ID_RE.test(id)) continue;
        const swarmDir = join5(appData, "brain", id, ".system_generated", "swarm");
        const mPath = join5(swarmDir, "members.json");
        if (!existsSync3(mPath)) continue;
        const membersFile = readJsonSafe(mPath);
        if (!membersFile?.members) continue;
        const disc = { coordinatorId: id, appData, swarmDir, membersFile };
        swarmScanCache.byConv.set(id, disc);
        for (const m of Object.values(membersFile.members)) {
          if (m?.conversation_id && ID_RE.test(m.conversation_id)) {
            swarmScanCache.byConv.set(m.conversation_id, disc);
          }
        }
      }
    }
  }
  return swarmScanCache.byConv.get(convId) || null;
}
function locateAppData(appDataDirs, convId) {
  for (const d of appDataDirs) {
    if (resolveTranscriptPath(d, convId)) return d;
  }
  return null;
}
function stripMessageEnvelope(raw) {
  const text = (raw || "").trim();
  if (!text) return "";
  const m = /^\[Message\][^\n]*?\bcontent=([\s\S]*)$/i.exec(text);
  if (m && m[1]) return m[1].trim();
  const idx = text.indexOf("content=");
  if (text.startsWith("[Message]") && idx > 0) return text.slice(idx + 8).trim();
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
function deriveStatus(runState, hasError, killed, lastType) {
  if (killed) return "killed";
  if (runState === "RUN_STATE_RUNNING") return "running";
  if (hasError) return "failed";
  if (lastType === "PLANNER_RESPONSE") return "done";
  return "idle";
}
var fleetSnapCache = /* @__PURE__ */ new Map();
var FLEET_CACHE_IDLE_TTL_MS = 2e4;
var FLEET_CACHE_RUNNING_TTL_MS = 5e3;
function statSig(path) {
  try {
    const st = statSync4(path);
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
function computeFleetFingerprint(appDataDirs, convId, agentIds, swarmDir) {
  const parts = [convId];
  for (const id of agentIds) {
    const resolved = resolveTranscriptAcrossDirs(appDataDirs, id);
    const meta = peekCachedConvMeta(id);
    parts.push(
      `${id}:${resolved ? `${resolved.stat.mtime}:${resolved.stat.size}` : "0"}:${meta?.runState || ""}:${meta?.title || ""}:${meta?.parentConversationId || ""}:${meta?.rootConversationId || ""}`
    );
  }
  if (swarmDir) {
    parts.push(
      `sw:${swarmDir}:${statSig(join5(swarmDir, "members.json"))}:${statSig(join5(swarmDir, "board.jsonl"))}:${statSig(join5(swarmDir, "view.json"))}`
    );
  } else {
    parts.push("sw:none");
  }
  return parts.join("|");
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
  const swarm = findSwarmForConversation(appDataDirs, convId);
  const cacheKey = `${appDataDirs.join("|")}#${convId}`;
  const existing = fleetSnapCache.get(cacheKey);
  if (!opts.force && existing && existing.swarmDir === swarm?.swarmDir) {
    const ttl = existing.snapshot.stats.running > 0 ? FLEET_CACHE_RUNNING_TTL_MS : FLEET_CACHE_IDLE_TTL_MS;
    if (Date.now() - existing.builtAt < ttl) {
      const fp = computeFleetFingerprint(appDataDirs, convId, existing.agentIds, existing.swarmDir);
      if (fp === existing.fingerprint) {
        return existing.snapshot;
      }
    }
  }
  const allMeta = getAllCachedConvMeta();
  const selfMeta = getCachedConvMeta(convId);
  const rootId = swarm?.coordinatorId || selfMeta?.rootConversationId || selfMeta?.parentConversationId || convId;
  const agentIds = /* @__PURE__ */ new Set([rootId, convId]);
  const parentMap = /* @__PURE__ */ new Map([[rootId, null]]);
  const roleMap = /* @__PURE__ */ new Map();
  const nameMap = /* @__PURE__ */ new Map();
  const killedSet = /* @__PURE__ */ new Set();
  if (swarm?.membersFile?.members) {
    nameMap.set(swarm.coordinatorId, "coordinator");
    roleMap.set(swarm.coordinatorId, "Coordinator");
    for (const [rosterName, info] of Object.entries(swarm.membersFile.members)) {
      const mid = info?.conversation_id;
      if (!mid || !ID_RE.test(mid)) continue;
      agentIds.add(mid);
      if (mid !== rootId) parentMap.set(mid, rootId);
      nameMap.set(mid, rosterName);
      roleMap.set(mid, info.role || "worker");
      if (info.killed) killedSet.add(mid);
    }
  }
  const [rootChildren, convChildren] = await Promise.all([
    listChildConversations(rootId, opts.force === true),
    convId !== rootId ? listChildConversations(convId, opts.force === true) : Promise.resolve([])
  ]);
  for (const child of [...rootChildren, ...convChildren]) {
    agentIds.add(child.id);
    if (!parentMap.has(child.id)) {
      parentMap.set(child.id, child.parentConversationId || rootId);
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
  let scanned = 0;
  while (queue.length > 0 && scanned < 32) {
    const id = queue.shift();
    if (visitedSnaps.has(id)) continue;
    scanned++;
    const appData = locateAppData(appDataDirs, id);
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
  const agents = [];
  const events = [];
  const tasks = [];
  orderedIds.forEach((id, idx) => {
    const snap = visitedSnaps.get(id) || null;
    const meta = getCachedConvMeta(id);
    const appData = locateAppData(appDataDirs, id);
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
    agents.push({
      id,
      parentId: isRoot ? null : parentMap.get(id) ?? rootId,
      name: displayName,
      role: roleMap.get(id) || (isRoot ? "Coordinator" : "Subagent"),
      model: snap?.summary.model || "",
      shortModel: snap?.summary.shortModel || shortModelName(snap?.summary.model || ""),
      status: deriveStatus(meta?.runState, Boolean(lastNode?.hasError), killedSet.has(id), lastNode?.type || ""),
      duty: oneLine(snippet || meta?.summary || displayName, 140),
      hue: memberHueOf(idx, isRoot),
      isSelf,
      isRoot,
      promptTokens,
      contextWindow,
      occupancyPct,
      totalBilledTokens: snap?.summary.totalBilledTokens || 0,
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
  let evtSeq = 1;
  const seenMessages = [];
  const pendingReports = [];
  for (const agent of agents) {
    const snap = visitedSnaps.get(agent.id);
    if (!snap) continue;
    const agentAppData = locateAppData(appDataDirs, agent.id);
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
        status: target?.status || sub.status,
        convId: agent.id,
        stepIndex: sub.stepIndex
      });
      const taskStatus = target?.status === "running" ? "in_progress" : target?.status === "failed" || target?.status === "killed" ? "failed" : target?.hasTranscript ? "done" : "pending";
      tasks.push({
        id: `task-sub-${sub.stepIndex}-${toId.slice(0, 6)}`,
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
      } else if (node.type === "SYSTEM_MESSAGE" && /sender=([0-9a-f-]{8,})/i.test(node.preview)) {
        const m = /sender=([0-9a-f-]{8,})/i.exec(node.preview);
        const senderId = m?.[1] || "";
        const sender = agentById.get(senderId);
        if (sender) {
          const detail = agentAppData ? loadStepDetail(agentAppData, agent.id, node.seq) : null;
          const rawContent = typeof detail?.step?.content === "string" && detail.step.content.trim() ? detail.step.content : node.preview;
          const cleanBody = clipText(stripMessageEnvelope(rawContent), 4e3);
          const kind = sender.parentId && sender.parentId === agent.id ? "report" : "message";
          pendingReports.push({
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
          });
        }
      }
    }
  }
  for (const rep of pendingReports) {
    const fp = messageFingerprint(rep.fromId, rep.toId, rep.text);
    const dup = seenMessages.some(
      (sm) => sm.fp === fp && (sm.time === 0 || rep.time === 0 || Math.abs(sm.time - rep.time) <= 15e3)
    );
    if (!dup) events.push(rep);
  }
  if (swarm) {
    const boardPath = join5(swarm.swarmDir, "board.jsonl");
    if (existsSync3(boardPath)) {
      try {
        const lines = readFileSync3(boardPath, "utf-8").split("\n").filter((l) => l.trim());
        for (const line of lines.slice(-200)) {
          try {
            const row = JSON.parse(line);
            const fromName = String(row.agent || "unknown");
            const fromAgent = agentByName.get(fromName.toLowerCase());
            const text = String(row.text || "");
            const mentionMatches = [...text.matchAll(/@([a-z0-9_-]+)/gi)].map((m) => m[1]);
            const firstTarget = mentionMatches.map((m) => agentByName.get(m.toLowerCase())).find(Boolean);
            const tMs = row.time ? Date.parse(row.time) : 0;
            events.push({
              id: `board-${row.seq ?? evtSeq}`,
              seq: row.seq ?? evtSeq++,
              time: Number.isFinite(tMs) ? tMs : 0,
              kind: "board",
              fromId: fromAgent?.id || fromName,
              fromName: fromAgent?.name || fromName,
              toId: firstTarget?.id || rootId,
              toName: firstTarget?.name || (mentionMatches.includes("all") ? "@all" : "Board"),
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
    const viewFile = readJsonSafe(join5(swarm.swarmDir, "view.json"));
    if (Array.isArray(viewFile?.workstreams)) {
      for (const ws of viewFile.workstreams) {
        if (!ws?.title) continue;
        const ownerName = ws.owners?.[0] || "coordinator";
        const owner = agentByName.get(ownerName.toLowerCase());
        const st = ws.state === "active" || ws.state === "review" ? "in_progress" : ws.state === "done" ? "done" : ws.state === "failed" || ws.state === "blocked" ? "failed" : "pending";
        tasks.push({
          id: `ws-${ws.id || ws.title}`,
          subject: ws.title,
          ownerId: owner?.id || ownerName,
          ownerName: owner?.name || ownerName,
          status: st,
          kind: "workstream",
          description: ws.note
        });
      }
    }
  }
  events.sort((a, b) => b.time - a.time || b.seq - a.seq);
  const hasSubagents = agents.length > 1 && !swarm;
  const source = swarm && rootChildren.length > 0 ? "hybrid" : swarm ? "swarm" : hasSubagents || agents.length > 1 ? "subagents" : "none";
  const fingerprint = computeFleetFingerprint(appDataDirs, convId, orderedIds, swarm?.swarmDir);
  const snapshot = {
    rootId,
    currentId: convId,
    etag: fingerprint,
    source,
    swarmTitle: swarm?.membersFile?.title,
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
  fleetSnapCache.set(cacheKey, {
    fingerprint,
    builtAt: Date.now(),
    agentIds: orderedIds,
    swarmDir: swarm?.swarmDir,
    snapshot
  });
  if (fleetSnapCache.size > 24) {
    const first = fleetSnapCache.keys().next().value;
    if (first !== void 0) fleetSnapCache.delete(first);
  }
  return snapshot;
}

// src/server/insights.ts
import { existsSync as existsSync4, mkdirSync, readFileSync as readFileSync4 } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname as dirname3, join as join6 } from "node:path";

// src/shared/format.ts
var timeFmt = new Intl.DateTimeFormat(void 0, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false
});
function toLocalDateKey(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// src/server/insights.ts
var MAX_CORPUS_SESSIONS = 250;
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
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join6(tmpdir(), "agy-context");
  return join6(dir, "insights-cache.v3.json");
}
function toLocalHourKey(ts) {
  const d = new Date(ts);
  const h = String(d.getHours()).padStart(2, "0");
  return `${toLocalDateKey(ts)} ${h}`;
}
function weekStartOf(dayStr) {
  const d = /* @__PURE__ */ new Date(`${dayStr}T00:00:00`);
  if (!Number.isFinite(d.getTime())) return dayStr;
  const wd = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - wd);
  return toLocalDateKey(d.getTime());
}
function loadDiskCacheOnce() {
  if (backfillState.loadedDisk) return;
  backfillState.loadedDisk = true;
  const p = cacheFilePath();
  try {
    if (!existsSync4(p)) return;
    const parsed = JSON.parse(readFileSync4(p, "utf-8"));
    if (parsed?.version === 3 && parsed.sessions && typeof parsed.sessions === "object") {
      for (const [id, entry] of Object.entries(parsed.sessions)) {
        if (entry && typeof entry.mtime === "number") indexMap.set(id, entry);
      }
    }
  } catch {
  }
}
var diskSaveTimer = null;
var diskWriteInFlight = false;
var diskWritePending = false;
function flushDiskCache() {
  if (diskWriteInFlight) {
    diskWritePending = true;
    return;
  }
  diskWriteInFlight = true;
  diskWritePending = false;
  const p = cacheFilePath();
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname3(p), { recursive: true });
    const sessions = {};
    const entries = [...indexMap.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_CORPUS_SESSIONS);
    for (const [k, v] of entries) sessions[k] = v;
    const payload = JSON.stringify({ version: 3, sessions });
    void writeFile(tmp, payload, "utf-8").then(() => rename(tmp, p)).catch(() => {
      void unlink(tmp).catch(() => {
      });
    }).finally(() => {
      diskWriteInFlight = false;
      if (diskWritePending) flushDiskCache();
    });
  } catch {
    diskWriteInFlight = false;
  }
}
function saveDiskCache() {
  if (diskSaveTimer) return;
  diskSaveTimer = setTimeout(() => {
    diskSaveTimer = null;
    flushDiskCache();
  }, 50);
  diskSaveTimer.unref?.();
}
function indexSingleSession(appData, id, mtime, size) {
  const existing = indexMap.get(id);
  if (existing && existing.mtime === mtime && existing.size === size) {
    return existing;
  }
  const snap = analyzeConversation(appData, id, { includeLocalConfig: false });
  if (!snap) return null;
  const daily = {};
  const hourly = {};
  for (const r of snap.requests) {
    const ts = r.time || mtime;
    const day = toLocalDateKey(ts);
    const cur = daily[day] || { billedTokens: 0, turns: 0, toolCalls: 0 };
    cur.billedTokens += r.total + r.outputTokens;
    cur.turns += 1;
    daily[day] = cur;
    const hr = toLocalHourKey(ts);
    const hCur = hourly[hr] || { billedTokens: 0, turns: 0, toolCalls: 0 };
    hCur.billedTokens += r.total + r.outputTokens;
    hCur.turns += 1;
    hourly[hr] = hCur;
  }
  for (const n of snap.nodes) {
    if (n.type !== "GENERIC") continue;
    const ts = n.time || mtime;
    const day = toLocalDateKey(ts);
    const cur = daily[day] || { billedTokens: 0, turns: 0, toolCalls: 0 };
    cur.toolCalls += 1;
    daily[day] = cur;
    const hr = toLocalHourKey(ts);
    const hCur = hourly[hr] || { billedTokens: 0, turns: 0, toolCalls: 0 };
    hCur.toolCalls += 1;
    hourly[hr] = hCur;
  }
  if (Object.keys(daily).length === 0) {
    daily[toLocalDateKey(mtime)] = { billedTokens: 0, turns: 0, toolCalls: 0 };
  }
  const skills = {};
  const skillTokens = {};
  for (const s of snap.skillTally) {
    skills[s.name] = s.count;
    if (s.tokens > 0) skillTokens[s.name] = s.tokens;
  }
  const tools = {};
  const toolTokens = {};
  for (const t of snap.toolTally) {
    tools[t.name] = t.count;
    if (t.tokens > 0) toolTokens[t.name] = t.tokens;
  }
  const cmds = {};
  for (const c of snap.commandTally) {
    cmds[c.name] = c.count;
  }
  const cmdDurationMs = {};
  for (const c of snap.commands) {
    if (c.durationMs > 0) {
      cmdDurationMs[c.program] = (cmdDurationMs[c.program] || 0) + c.durationMs;
    }
  }
  const models = {};
  for (const r of snap.requests) {
    const key = r.model || "unknown";
    const cur = models[key] || { shortName: r.shortModel || key, tokens: 0, outputTokens: 0, llmMs: 0, calls: 0 };
    cur.tokens += r.total + r.outputTokens;
    cur.outputTokens += r.outputTokens;
    cur.llmMs += r.llmMs;
    cur.calls += 1;
    models[key] = cur;
  }
  const slicesArr = billedParts({
    current: snap.current,
    billedInputTokens: snap.summary.sessionTotalPromptTokens,
    outputTokens: snap.summary.totalOutputTokens,
    liveReasoning: snap.summary.liveReasoning,
    liveAnswers: snap.summary.liveAnswerTokens,
    liveCalls: snap.summary.liveCallTokens,
    genReasoning: snap.summary.generatedReasoning,
    genAnswers: snap.summary.generatedAnswerTokens,
    genCalls: snap.summary.generatedCallTokens
  });
  const billedSlices = {};
  for (const s of slicesArr) billedSlices[s.key] = s.value;
  const lastUserNode = [...snap.nodes].reverse().find((n) => n.cat === "user" && n.preview);
  const createdMs = snap.summary.firstTimestamp ? Date.parse(snap.summary.firstTimestamp) : mtime;
  const updatedMs = snap.summary.lastTimestamp ? Date.parse(snap.summary.lastTimestamp) : mtime;
  const summary = {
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
    billedSlices,
    lastUser: lastUserNode?.preview || "",
    firstSnippet: peekConversationPromptSnippet(appData, id),
    workspaceRoot: snap.summary.workspaceRoot || peekConversationWorkspaceRoot(appData, id) || void 0,
    daily,
    hourly,
    skills,
    skillTokens,
    tools,
    toolTokens,
    cmds,
    cmdDurationMs,
    models
  };
  indexMap.set(id, summary);
  return summary;
}
function triggerInsightsBackfill(appDataDirs, force = false) {
  loadDiskCacheOnce();
  if (backfillState.running) return;
  const discovered = listRecentConversations(appDataDirs, MAX_CORPUS_SESSIONS);
  backfillState.total = discovered.length;
  const stale = discovered.filter((d) => {
    if (force) return true;
    const hit = indexMap.get(d.id);
    return !hit || hit.mtime !== d.mtime || hit.size !== d.size;
  });
  if (stale.length === 0) {
    backfillState.indexed = discovered.length;
    backfillState.lastUpdated = Date.now();
    return;
  }
  backfillState.running = true;
  let cursor = 0;
  const step = () => {
    const end = Math.min(cursor + SLICE_BATCH, stale.length);
    for (let i = cursor; i < end; i++) {
      const item = stale[i];
      indexSingleSession(item.appData, item.id, item.mtime, item.size);
    }
    cursor = end;
    backfillState.indexed = discovered.filter((d) => indexMap.has(d.id)).length;
    backfillState.lastUpdated = Date.now();
    if (cursor < stale.length) {
      const next = setTimeout(step, 30);
      next.unref?.();
    } else {
      backfillState.running = false;
      saveDiskCache();
    }
  };
  const first = setTimeout(step, 30);
  first.unref?.();
}
function dateDaysAgo(daysAgo) {
  const d = /* @__PURE__ */ new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return toLocalDateKey(d.getTime());
}
function resolveRange(preset, customFrom, customTo) {
  const today = dateDaysAgo(0);
  if (preset === "today") return { from: today, to: today };
  if (preset === "7d") return { from: dateDaysAgo(6), to: today };
  if (preset === "30d") return { from: dateDaysAgo(29), to: today };
  if (preset === "custom" && customFrom && customTo) {
    return customFrom <= customTo ? { from: customFrom, to: customTo } : { from: customTo, to: customFrom };
  }
  return { from: "2000-01-01", to: today };
}
function buildInsightsSnapshot(appDataDirs, opts = {}) {
  loadDiskCacheOnce();
  if (opts.forceRefresh) invalidateConversationDirCache();
  const discovered = listRecentConversations(appDataDirs, MAX_CORPUS_SESSIONS);
  backfillState.total = discovered.length;
  let quickIndexed = 0;
  for (const item of discovered) {
    const hit = indexMap.get(item.id);
    if (!hit || hit.mtime !== item.mtime || hit.size !== item.size) {
      if (quickIndexed < 4) {
        indexSingleSession(item.appData, item.id, item.mtime, item.size);
        quickIndexed++;
      }
    }
  }
  if (quickIndexed > 0) saveDiskCache();
  triggerInsightsBackfill(appDataDirs, opts.forceRefresh === true);
  const preset = opts.preset || "7d";
  const { from, to } = resolveRange(preset, opts.from, opts.to);
  const convMetaMap = getAllCachedConvMeta();
  const skillCatalog = getLocalSkillCatalog();
  const discoveredIds = new Set(discovered.map((d) => d.id));
  const inRange = [];
  for (const [id, s] of indexMap.entries()) {
    if (!discoveredIds.has(id)) continue;
    const days = Object.keys(s.daily);
    const hasOverlap = preset === "all" || days.some((d) => d >= from && d <= to) || toLocalDateKey(s.updatedAt) >= from && toLocalDateKey(s.updatedAt) <= to;
    if (hasOverlap) inRange.push(s);
  }
  for (const [id, s] of indexMap.entries()) {
    if (!discoveredIds.has(id)) continue;
    const meta = convMetaMap.get(id);
    if (meta?.projectId && s.workspaceRoot) {
      registerProjectName(meta.projectId, s.workspaceRoot, false);
    }
  }
  const dayAgg = /* @__PURE__ */ new Map();
  const hourAgg = /* @__PURE__ */ new Map();
  for (const [id, s] of indexMap.entries()) {
    if (!discoveredIds.has(id)) continue;
    for (const [day, d] of Object.entries(s.daily)) {
      let bucket = dayAgg.get(day);
      if (!bucket) {
        bucket = { billedTokens: 0, turns: 0, sessions: /* @__PURE__ */ new Set(), toolCalls: 0 };
        dayAgg.set(day, bucket);
      }
      bucket.billedTokens += d.billedTokens;
      bucket.turns += d.turns;
      bucket.toolCalls += d.toolCalls;
      bucket.sessions.add(id);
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
        hBucket.sessions.add(id);
      }
    }
  }
  const daily7 = [];
  for (let i = 6; i >= 0; i--) {
    const day = dateDaysAgo(i);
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
  let trend = [];
  if (preset === "today") {
    trendUnit = "hour";
    const today = dateDaysAgo(0);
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
      const day = dateDaysAgo(i);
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
    const earliest = activeDays[0] || dateDaysAgo(6);
    const latest = activeDays[activeDays.length - 1] || to;
    const spanDays = Math.max(
      1,
      Math.round((Date.parse(`${latest}T00:00:00`) - Date.parse(`${earliest}T00:00:00`)) / 864e5) + 1
    );
    if (spanDays <= 31) {
      trendUnit = "day";
      const totalDays = Math.max(7, spanDays);
      const startDate = /* @__PURE__ */ new Date(`${latest}T00:00:00`);
      startDate.setDate(startDate.getDate() - (totalDays - 1));
      for (let i = 0; i < totalDays; i++) {
        const cur = new Date(startDate);
        cur.setDate(startDate.getDate() + i);
        const day = toLocalDateKey(cur.getTime());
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
      const weeks = [...weekAgg.keys()].sort().slice(-16);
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
    const day = dateDaysAgo(i);
    const b = dayAgg.get(day);
    heatmap56.push({
      day,
      billedTokens: b?.billedTokens || 0,
      turns: b?.turns || 0,
      sessions: b?.sessions.size || 0,
      toolCalls: b?.toolCalls || 0
    });
  }
  const todayStr = dateDaysAgo(0);
  const todayMondayStr = weekStartOf(todayStr);
  const minStartDate = /* @__PURE__ */ new Date(`${todayMondayStr}T00:00:00`);
  minStartDate.setDate(minStartDate.getDate() - 25 * 7);
  const minStartStr = toLocalDateKey(minStartDate.getTime());
  const maxStartDate = /* @__PURE__ */ new Date(`${todayMondayStr}T00:00:00`);
  maxStartDate.setDate(maxStartDate.getDate() - 51 * 7);
  const maxStartStr = toLocalDateKey(maxStartDate.getTime());
  let earliestActiveDay = "";
  for (const [day, b] of dayAgg.entries()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > todayStr) continue;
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
  let billedTokens = 0;
  let totalTurns = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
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
  const sessions = [];
  for (const s of inRange) {
    const meta = convMetaMap.get(s.id);
    const running = meta?.runState === "RUN_STATE_RUNNING";
    const archived = meta?.archived === true;
    const proj = resolveProjectDisplay(meta?.projectId, s.workspaceRoot);
    const project = proj.name;
    const title = meta?.title || s.firstSnippet.slice(0, 80) || s.id.slice(0, 8);
    if (archived) archivedSessions++;
    else activeSessions++;
    billedTokens += s.billedTokens;
    totalTurns += s.turns;
    totalInput += s.inputTokens;
    totalCacheRead += s.cacheReadTokens;
    totalOutput += s.outputTokens;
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
      const sliceVal = s.billedSlices[key] || 0;
      sliceTotals[key] += sliceVal;
      if (sliceVal > 0) {
        const list = catSessionsMap.get(key) || [];
        list.push({ id: s.id, title, project, tokens: sliceVal });
        catSessionsMap.set(key, list);
      }
    }
    const pEntry = projMap.get(project) || { name: project, count: 0, sessions: 0, tokens: 0, path: proj.path };
    pEntry.count += 1;
    pEntry.sessions += 1;
    pEntry.tokens += s.billedTokens;
    if (!pEntry.path && proj.path) pEntry.path = proj.path;
    projMap.set(project, pEntry);
    for (const [name, cnt] of Object.entries(s.skills)) {
      const e = skillMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
      e.count += cnt;
      e.sessions += 1;
      e.tokens += s.skillTokens?.[name] || 0;
      skillMap.set(name, e);
    }
    for (const [name, cnt] of Object.entries(s.tools)) {
      const e = toolMap.get(name) || { name, count: 0, sessions: 0, tokens: 0 };
      e.count += cnt;
      e.sessions += 1;
      e.tokens += s.toolTokens?.[name] || 0;
      toolMap.set(name, e);
    }
    for (const [name, cnt] of Object.entries(s.cmds)) {
      const e = cmdMap.get(name) || { name, count: 0, sessions: 0, durationMs: 0 };
      e.count += cnt;
      e.sessions += 1;
      e.durationMs += s.cmdDurationMs?.[name] || 0;
      cmdMap.set(name, e);
    }
    if (s.models) {
      for (const [mKey, mVal] of Object.entries(s.models)) {
        const e = modelMap.get(mKey) || {
          model: mKey,
          shortName: mVal.shortName,
          tokens: 0,
          outputTokens: 0,
          llmMs: 0,
          calls: 0
        };
        e.tokens += mVal.tokens;
        e.outputTokens += mVal.outputTokens;
        e.llmMs += mVal.llmMs;
        e.calls += mVal.calls;
        modelMap.set(mKey, e);
      }
    }
    sessions.push({
      id: s.id,
      title,
      project,
      projectId: meta?.projectId || s.workspaceRoot || void 0,
      projectPath: proj.path,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      running,
      archived,
      isCurrent: s.id === opts.currentConvId,
      model: s.model,
      shortModel: s.shortModel,
      turns: s.turns,
      steps: s.steps,
      billedTokens: s.billedTokens,
      inputTokens: s.inputTokens,
      cacheReadTokens: s.cacheReadTokens,
      outputTokens: s.outputTokens,
      currentPromptTokens: s.currentPromptTokens,
      contextWindow: s.contextWindow,
      occupancyPct: s.contextWindow > 0 ? Math.min(100, s.currentPromptTokens / s.contextWindow * 100) : 0,
      cacheHitRate: s.cacheHitRate,
      compactions: s.compactions,
      activeMs: s.activeMs,
      toolCalls: s.toolCalls,
      breakdown: s.breakdown,
      lastUser: s.lastUser || s.firstSnippet,
      days: Object.keys(s.daily),
      skillNames: Object.keys(s.skills),
      toolNames: Object.keys(s.tools),
      cmdNames: Object.keys(s.cmds)
    });
  }
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  const totalPrompt = totalInput + totalCacheRead;
  const cacheHitRate = totalPrompt > 0 ? totalCacheRead / totalPrompt : 0;
  const tps = llmMs > 0 && totalOutput > 0 ? Math.round(totalOutput / (llmMs / 1e3) * 10) / 10 : 0;
  const projects = [...projMap.values()].sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions).slice(0, 30);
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
  const toolTokenTally = [...toolMap.values()].filter((t) => t.tokens > 0).sort((a, b) => b.tokens - a.tokens || b.count - a.count).slice(0, 15);
  const skillTokenTally = [...skillMap.values()].filter((sk) => sk.tokens > 0).sort((a, b) => b.tokens - a.tokens || b.count - a.count).slice(0, 15).map((sk) => {
    const cat = skillCatalog.get(sk.name);
    return { ...sk, description: cat?.description, path: cat?.path };
  });
  const cmdDurationTally = [...cmdMap.values()].sort((a, b) => b.durationMs - a.durationMs || b.count - a.count).slice(0, 15);
  const models = [...modelMap.values()].sort((a, b) => b.llmMs - a.llmMs || b.tokens - a.tokens).slice(0, 12).map((m) => ({
    ...m,
    tps: m.llmMs > 0 && m.outputTokens > 0 ? Math.round(m.outputTokens / (m.llmMs / 1e3) * 10) / 10 : 0
  }));
  const categoryTopSessions = {};
  for (const [key, list] of catSessionsMap.entries()) {
    categoryTopSessions[key] = list.sort((a, b) => b.tokens - a.tokens).slice(0, 5);
  }
  return {
    range: { preset, from, to },
    backfill: {
      total: backfillState.total,
      indexed: Math.min(backfillState.total, indexMap.size),
      running: backfillState.running,
      lastUpdated: backfillState.lastUpdated
    },
    kpis: {
      sessions: sessions.length,
      activeSessions,
      archivedSessions,
      billedTokens,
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
    daily7,
    trend,
    trendUnit,
    heatmap56,
    heatmap,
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
    skillTokenTally,
    cmdDurationTally,
    models,
    categoryTopSessions,
    sessions
  };
}

// src/server/main.ts
var __dirname = dirname4(fileURLToPath(import.meta.url));
var STATIC_ROUTES = {
  "/styles.css": ["styles.css", "text/css"],
  "/app.js": ["app.js", "application/javascript"]
};
var staticAssetCache = /* @__PURE__ */ new Map();
function readStaticAsset(file) {
  const hit = staticAssetCache.get(file);
  if (hit !== void 0) return hit;
  const content = readFileSync5(join7(__dirname, file), "utf-8");
  staticAssetCache.set(file, content);
  return content;
}
var snippetCache = /* @__PURE__ */ new Map();
function getPromptSnippet(appData, conv, mtime = 0) {
  const hit = snippetCache.get(conv);
  if (hit && hit.mtime === mtime) return hit.snippet;
  const snippet = peekConversationPromptSnippet(appData, conv);
  snippetCache.set(conv, { mtime, snippet });
  if (snippetCache.size > 120) {
    const first = snippetCache.keys().next().value;
    if (first !== void 0) snippetCache.delete(first);
  }
  return snippet;
}
function resolveDisplayTitle(appData, conv, mtime = 0, allowFetch = true) {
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
  const discovered = listRecentConversations(appDataDirs, 120);
  const filtered = [];
  for (const item of discovered) {
    const meta = peekCachedConvMeta(item.id);
    if (meta?.archived) continue;
    if (meta?.parentConversationId) continue;
    if (topReady && !isKnownTopLevelConversation(item.id) && !(meta && !meta.parentConversationId && !meta.archived)) {
      continue;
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
      projectId: entry.meta?.projectId || entry.wsRoot || void 0
    };
  });
  recentListCache = { key, fetchedAt: now, ready: topReady, items };
  return items;
}
function jsonError(status, message) {
  return new Response(JSON.stringify({ found: false, error: message }), {
    status,
    contentType: "application/json; charset=utf-8"
  });
}
var app = new SidecarApp();
app.page("/", () => readStaticAsset("index.html"));
for (const [route, [file, contentType]] of Object.entries(STATIC_ROUTES)) {
  app.api(
    route,
    () => new Response(readStaticAsset(file), { contentType }),
    "GET"
  );
}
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
  (data) => {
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
    const meta = getCachedConvMeta(conv);
    const snap = analyzeConversation(appData, conv, {
      running: meta?.runState === "RUN_STATE_RUNNING",
      project: meta?.projectId || void 0
    });
    if (!snap) {
      return {
        conversationId: conv,
        found: false,
        title: resolveDisplayTitle(appData, conv)
      };
    }
    let parentConversationId = meta?.parentConversationId || "";
    let parentTitle = "";
    let subagentRole = "";
    if (parentConversationId && ID_RE.test(parentConversationId)) {
      const parentAppData = locateConversationAppData(appDataDirs, parentConversationId);
      parentTitle = resolveDisplayTitle(parentAppData, parentConversationId);
      if (parentAppData) {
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
    const wsRoot = snap.summary.workspaceRoot || peekConversationWorkspaceRoot(appData, conv);
    const proj = resolveProjectDisplay(
      meta?.projectId || snap.summary.project,
      wsRoot,
      Boolean(snap.summary.workspaceRoot)
    );
    const projectId = meta?.projectId || wsRoot || void 0;
    const compTag = `${snap.summary.compactionThreshold || 0}:${snap.summary.compactionThresholdSource || ""}:${snap.summary.compactionThresholdSamples || 0}`;
    const etag = `${snap.etag}|${title}|${running ? "1" : "0"}|${proj.name}|${projectId || ""}|${parentConversationId}|${parentTitle}|${compTag}`;
    if (data.etag && data.etag === etag) {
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
    const stepIndex = Number(data.stepIndex);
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
    if (conv && ID_RE.test(conv)) {
      const appDataDirs = findAppDataDirs();
      const appData = locateConversationAppData(appDataDirs, conv);
      if (appData) {
        const snap = analyzeConversation(appData, conv);
        workspaceRoots = snap?.localConfigRef?.workspaceRoots || [];
      }
    }
    const detail = loadRuleDetail(rulePath, workspaceRoots);
    if (!detail) return jsonError(404, "Rule file not found or not allowed");
    return detail;
  },
  "GET"
);
app.api(
  "/api/session/delta",
  (data) => {
    const conv = String(data.conversationId || app.config.conversationId || "").trim();
    if (!conv || !ID_RE.test(conv)) return jsonError(400, "Invalid conversationId");
    const appDataDirs = findAppDataDirs();
    const appData = locateConversationAppData(appDataDirs, conv);
    if (!appData) return jsonError(404, "Conversation transcript not found");
    const snap = analyzeConversation(appData, conv);
    if (!snap) return jsonError(404, "Snapshot unavailable");
    const seq = data.seq !== void 0 && data.seq !== "" ? Number(data.seq) : null;
    const baseSeq = data.baseSeq !== void 0 && data.baseSeq !== "" ? Number(data.baseSeq) : null;
    return computeStepDelta(snap.nodes, snap.requests, snap.current, seq, baseSeq);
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
var bootDirs = findAppDataDirs();
console.log(`[context_panel] starting; appDataDirs=${bootDirs.join(", ") || "(none)"}`);
refreshConversationList();
var recentWarmup = setTimeout(() => {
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
app.run();
