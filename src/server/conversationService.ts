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
const LIST_TTL_MS = 10000;

const metaCache = new Map<string, ConvMeta>();
const inFlightConv = new Set<string>();
const topLevelIds = new Set<string>();
const listState: { fetchedAt: number; inFlight: Promise<void> | null; loaded: boolean } = {
  fetchedAt: 0,
  inFlight: null,
  loaded: false,
};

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

export function refreshConversationMeta(convId: string): void {
  if (!convId || !ID_RE.test(convId) || inFlightConv.has(convId)) return;
  inFlightConv.add(convId);
  callConversationService('GetConversation', { conversationId: convId })
    .then((res) => {
      const parsed = parseMeta(res);
      if (parsed) {
        const prev = metaCache.get(convId);
        metaCache.set(convId, {
          ...parsed,
          title: parsed.title || prev?.title || '',
        });
      }
    })
    .finally(() => {
      inFlightConv.delete(convId);
    });
}

export function refreshConversationList(force = false): Promise<void> {
  const now = Date.now();
  if (listState.inFlight) return listState.inFlight;
  if (!force && listState.loaded && now - listState.fetchedAt < LIST_TTL_MS) return Promise.resolve();
  if (!force && !listState.loaded && now - listState.fetchedAt < 2000) return Promise.resolve();
  const req = callConversationService('ListConversations', { pageSize: 100, includeArchived: true })
    .then((res) => {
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
          title: parsed.title || prev?.title || '',
        });
      }
    })
    .finally(() => {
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

export function isKnownTopLevelConversation(id: string): boolean {
  return topLevelIds.has(id);
}

const CHILD_LIST_TTL_MS = 4_000;
const childListCache = new Map<string, { fetchedAt: number; items: ConvMeta[] }>();

export async function listChildConversations(parentId: string, force = false): Promise<ConvMeta[]> {
  if (!parentId || !ID_RE.test(parentId)) return [];
  const now = Date.now();
  const cached = childListCache.get(parentId);
  if (!force && cached && now - cached.fetchedAt < CHILD_LIST_TTL_MS) {
    return cached.items;
  }
  const res = await callConversationService('ListConversations', {
    parentConversationId: parentId,
    pageSize: 100,
    includeArchived: true,
  });
  if (!res || !Array.isArray(res.conversations)) {
    // Do not poison cache with empty list on transient RPC error/timeout
    return cached?.items || [];
  }
  const out: ConvMeta[] = [];
  for (const item of res.conversations) {
    const parsed = parseMeta(item);
    if (parsed) {
      const prev = metaCache.get(parsed.id);
      const merged: ConvMeta = {
        ...parsed,
        title: parsed.title || prev?.title || '',
      };
      metaCache.set(parsed.id, merged);
      out.push(merged);
    }
  }
  childListCache.set(parentId, { fetchedAt: Date.now(), items: out });
  if (childListCache.size > 60) {
    const first = childListCache.keys().next().value;
    if (first !== undefined) childListCache.delete(first);
  }
  return out;
}

export function getCachedConvMeta(convId: string): ConvMeta | null {
  if (!convId || !ID_RE.test(convId)) return null;
  const hit = metaCache.get(convId) || null;
  if (!hit || Date.now() - hit.fetchedAt >= META_TTL_MS) {
    refreshConversationMeta(convId);
  }
  return hit;
}

export function getAllCachedConvMeta(): Map<string, ConvMeta> {
  refreshConversationList();
  return metaCache;
}
