import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const ID_RE = /^[0-9a-f-]{8,}$/i;

export interface ConvMeta {
  id: string;
  title: string;
  summary: string;
  projectId: string;
  parentConversationId: string;
  rootConversationId: string;
  runState: string;
  archived: boolean;
  createTime: number;
  updateTime: number;
  fetchedAt: number;
}

const META_TTL_MS = 5000;
const META_FAIL_BACKOFF_MS = 15_000;
const META_CACHE_MAX = 2000;
const LIST_TTL_MS = 10_000;
const MAX_LIST_PAGES = 15;
const MAX_CHILD_PAGES = 10;

const metaCache = new Map<string, ConvMeta>();
const inFlightConv = new Map<string, Promise<ConvMeta | null>>();
const failedMetaAt = new Map<string, number>();
const topLevelIds = new Set<string>();
const listState: { fetchedAt: number; inFlight: Promise<void> | null; loaded: boolean; rpcFailed: boolean } = {
  fetchedAt: 0,
  inFlight: null,
  loaded: false,
  rpcFailed: false,
};

function setMetaCache(id: string, meta: ConvMeta): void {
  metaCache.delete(id);
  metaCache.set(id, meta);
  if (metaCache.size > META_CACHE_MAX) {
    const oldest = metaCache.keys().next().value;
    if (oldest !== undefined) metaCache.delete(oldest);
  }
}

function safeReaddir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

export function findAppDataDirs(): string[] {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
    return [];
  }
  const root = join(homedir(), '.gemini');
  return safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((c) => existsSync(join(c, 'brain')));
}

function parseMeta(raw: unknown): ConvMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id : '';
  if (!id || !ID_RE.test(id)) return null;
  const ann = (obj.annotations && typeof obj.annotations === 'object' ? obj.annotations : {}) as Record<string, unknown>;
  const st = (obj.state && typeof obj.state === 'object' ? obj.state : {}) as Record<string, unknown>;
  const md = (obj.metadata && typeof obj.metadata === 'object' ? obj.metadata : {}) as Record<string, unknown>;

  const renamed = typeof ann.title === 'string' ? ann.title.trim() : '';
  const summary = typeof st.summary === 'string' ? st.summary.trim() : '';
  const createMs = typeof md.createTime === 'string' ? Date.parse(md.createTime) : 0;
  const updateMs = typeof st.updateTime === 'string' ? Date.parse(st.updateTime) : 0;

  return {
    id,
    title: renamed || summary,
    summary,
    projectId: typeof md.projectId === 'string' ? md.projectId : '',
    parentConversationId: typeof md.parentConversationId === 'string' ? md.parentConversationId : '',
    rootConversationId: typeof md.rootConversationId === 'string' ? md.rootConversationId : '',
    runState: typeof st.runState === 'string' ? st.runState : 'RUN_STATE_IDLE',
    archived: ann.archived === true,
    createTime: Number.isFinite(createMs) ? createMs : 0,
    updateTime: Number.isFinite(updateMs) ? updateMs : 0,
    fetchedAt: Date.now(),
  };
}

export async function callConversationService(
  method: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  if (!addr) return null;
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function refreshConversationMeta(convId: string, force = false): Promise<ConvMeta | null> {
  if (!convId || !ID_RE.test(convId)) return Promise.resolve(null);
  const running = inFlightConv.get(convId);
  if (running) return running;
  if (!force) {
    const lastFail = failedMetaAt.get(convId);
    if (lastFail && Date.now() - lastFail < META_FAIL_BACKOFF_MS) {
      return Promise.resolve(metaCache.get(convId) || null);
    }
  }
  const req = callConversationService('GetConversation', { conversationId: convId })
    .then((res) => {
      const parsed = parseMeta(res);
      if (parsed) {
        failedMetaAt.delete(convId);
        const prev = metaCache.get(convId);
        const merged: ConvMeta = {
          ...parsed,
          title: parsed.title || prev?.title || '',
        };
        setMetaCache(convId, merged);
        return merged;
      }
      failedMetaAt.set(convId, Date.now());
      if (failedMetaAt.size > META_CACHE_MAX) {
        const oldest = failedMetaAt.keys().next().value;
        if (oldest !== undefined) failedMetaAt.delete(oldest);
      }
      return metaCache.get(convId) || null;
    })
    .finally(() => {
      inFlightConv.delete(convId);
    });
  inFlightConv.set(convId, req);
  return req;
}

export async function ensureConversationMeta(convId: string, timeoutMs = 800, force = false): Promise<ConvMeta | null> {
  if (!convId || !ID_RE.test(convId)) return null;
  const hit = metaCache.get(convId);
  if (!force && hit && Date.now() - hit.fetchedAt < META_TTL_MS) return hit;
  const p = refreshConversationMeta(convId, force);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<ConvMeta | null>((resolve) => {
        timer = setTimeout(() => resolve(metaCache.get(convId) || null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function refreshConversationList(force = false): Promise<void> {
  const now = Date.now();
  if (listState.inFlight) return listState.inFlight;
  const settled = listState.fetchedAt > 0 && !listState.rpcFailed;
  if (!force && settled && now - listState.fetchedAt < LIST_TTL_MS) return Promise.resolve();
  if (!force && !settled && now - listState.fetchedAt < 2000) return Promise.resolve();
  const req = (async () => {
    let pageToken = '';
    const seenTokens = new Set<string>();
    const nextTopLevel = new Set<string>();
    const collectedMetas: ConvMeta[] = [];
    let gotAnyPage = false;
    let completed = true;
    let rpcFailed = false;

    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const body: Record<string, unknown> = { pageSize: 100, includeArchived: true };
      if (pageToken) body.pageToken = pageToken;
      const res = await callConversationService('ListConversations', body);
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
      const nextTok = typeof res.nextPageToken === 'string' ? res.nextPageToken.trim() : '';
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

    // Insert oldest-to-newest so page 0's freshest conversations remain newest in LRU
    for (let idx = collectedMetas.length - 1; idx >= 0; idx--) {
      const parsed = collectedMetas[idx];
      const prev = metaCache.get(parsed.id);
      setMetaCache(parsed.id, {
        ...parsed,
        title: parsed.title || prev?.title || '',
      });
    }

    listState.fetchedAt = Date.now();
    listState.rpcFailed = rpcFailed;
    if (gotAnyPage) {
      if (completed) {
        listState.loaded = true;
        topLevelIds.clear();
      } else {
        // Incomplete/truncated pagination must not mark topLevelIds authoritative or drop existing entries
        listState.loaded = false;
      }
      for (const id of nextTopLevel) topLevelIds.add(id);
    } else if (rpcFailed) {
      // First-page RPC failure means cached topLevelIds may miss newly created local conversations
      listState.loaded = false;
    }
  })().finally(() => {
    listState.inFlight = null;
  });
  listState.inFlight = req;
  return req;
}

export async function ensureConversationList(force = false, timeoutMs = 800): Promise<void> {
  const p = refreshConversationList(force);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      p,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function peekCachedConvMeta(convId: string): ConvMeta | null {
  if (!convId || !ID_RE.test(convId)) return null;
  return metaCache.get(convId) || null;
}

export function isTopLevelListLoaded(): boolean {
  return listState.loaded;
}

export function isConversationListSettled(): boolean {
  return listState.fetchedAt > 0 && !listState.rpcFailed;
}

export function isKnownTopLevelConversation(id: string): boolean {
  return topLevelIds.has(id);
}

const CHILD_LIST_TTL_MS = 4_000;
const childListCache = new Map<string, { fetchedAt: number; items: ConvMeta[] }>();
const inFlightChildList = new Map<string, Promise<{ items: ConvMeta[]; failed: boolean }>>();

export function listChildConversationsDetailed(
  parentId: string,
  force = false,
): Promise<{ items: ConvMeta[]; failed: boolean }> {
  if (!parentId || !ID_RE.test(parentId)) return Promise.resolve({ items: [], failed: false });
  if (!process.env.ANTIGRAVITY_LS_ADDRESS) return Promise.resolve({ items: [], failed: false });
  const now = Date.now();
  const cached = childListCache.get(parentId);
  if (!force && cached && now - cached.fetchedAt < CHILD_LIST_TTL_MS) {
    return Promise.resolve({ items: cached.items, failed: false });
  }
  const pending = inFlightChildList.get(parentId);
  if (pending && !force) return pending;

  let req!: Promise<{ items: ConvMeta[]; failed: boolean }>;
  req = (async (): Promise<{ items: ConvMeta[]; failed: boolean }> => {
    let pageToken = '';
    const seenTokens = new Set<string>();
    const out: ConvMeta[] = [];
    const seenIds = new Set<string>();
    let failed = false;

    for (let page = 0; page < MAX_CHILD_PAGES; page++) {
      const body: Record<string, unknown> = {
        parentConversationId: parentId,
        pageSize: 100,
        includeArchived: true,
      };
      if (pageToken) body.pageToken = pageToken;
      const res = await callConversationService('ListConversations', body);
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
        const merged: ConvMeta = {
          ...parsed,
          title: parsed.title || prev?.title || '',
        };
        setMetaCache(parsed.id, merged);
        out.push(merged);
      }
      const nextTok = typeof res.nextPageToken === 'string' ? res.nextPageToken.trim() : '';
      if (!nextTok || seenTokens.has(nextTok) || res.conversations.length === 0) break;
      seenTokens.add(nextTok);
      pageToken = nextTok;
    }

    if (failed) {
      // Do not poison cache with partial/empty list on transient RPC error/timeout
      return { items: cached?.items || out, failed: true };
    }
    if (inFlightChildList.get(parentId) === req) {
      childListCache.set(parentId, { fetchedAt: Date.now(), items: out });
      if (childListCache.size > 60) {
        const first = childListCache.keys().next().value;
        if (first !== undefined) childListCache.delete(first);
      }
    }
    return { items: out, failed: false };
  })().finally(() => {
    if (inFlightChildList.get(parentId) === req) inFlightChildList.delete(parentId);
  });
  inFlightChildList.set(parentId, req);
  return req;
}

export async function listChildConversations(parentId: string, force = false): Promise<ConvMeta[]> {
  const res = await listChildConversationsDetailed(parentId, force);
  return res.items;
}

export function getCachedConvMeta(convId: string, force = false): ConvMeta | null {
  if (!convId || !ID_RE.test(convId)) return null;
  const hit = metaCache.get(convId) || null;
  if (force || !hit || Date.now() - hit.fetchedAt >= META_TTL_MS) {
    void refreshConversationMeta(convId, force);
  }
  return hit;
}

export function getAllCachedConvMeta(): Map<string, ConvMeta> {
  refreshConversationList();
  return metaCache;
}

export function resetConversationServiceForTests(): void {
  metaCache.clear();
  inFlightConv.clear();
  failedMetaAt.clear();
  topLevelIds.clear();
  childListCache.clear();
  inFlightChildList.clear();
  listState.fetchedAt = 0;
  listState.inFlight = null;
  listState.loaded = false;
  listState.rpcFailed = false;
}
