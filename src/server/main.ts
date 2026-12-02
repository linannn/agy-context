/**
 * Agy Context Sidecar Server (DSH-aligned architecture).
 *
 * Zero external runtime dependencies: runs on Antigravity's bundled Node + sidecar_sdk.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import type { InsightsPreset, RecentConversationItem } from '../shared/types.ts';
import { computeStepDelta } from '../shared/assemble.ts';
import {
  findAppDataDirs,
  getCachedConvMeta,
  ID_RE,
  refreshConversationList,
} from './conversationService.ts';
import { buildFleetSnapshot } from './fleet.ts';
import { buildInsightsSnapshot } from './insights.ts';
import {
  analyzeConversation,
  listRecentConversations,
  loadRuleDetail,
  loadStepDetail,
  peekConversationPromptSnippet,
  resolveTranscriptPath,
} from './transcript.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

const STATIC_ROUTES: Record<string, [string, string]> = {
  '/styles.css': ['styles.css', 'text/css'],
  '/app.js': ['app.js', 'application/javascript'],
};

const snippetCache = new Map<string, { mtime: number; snippet: string }>();

function getPromptSnippet(appData: string, conv: string, mtime = 0): string {
  const hit = snippetCache.get(conv);
  if (hit && hit.mtime === mtime) return hit.snippet;
  const snippet = peekConversationPromptSnippet(appData, conv);
  snippetCache.set(conv, { mtime, snippet });
  if (snippetCache.size > 120) {
    const first = snippetCache.keys().next().value;
    if (first !== undefined) snippetCache.delete(first);
  }
  return snippet;
}

function resolveDisplayTitle(appData: string | null, conv: string, mtime = 0): string {
  const meta = getCachedConvMeta(conv);
  if (meta?.title) return meta.title;
  if (appData) {
    const snippet = getPromptSnippet(appData, conv, mtime);
    if (snippet) return snippet.slice(0, 80);
  }
  return conv ? conv.slice(0, 8) : '';
}

function locateConversationAppData(appDataDirs: readonly string[], conv: string): string | null {
  if (!conv || !ID_RE.test(conv)) return null;
  for (const appData of appDataDirs) {
    if (resolveTranscriptPath(appData, conv)) return appData;
  }
  return null;
}

const RECENT_LIST_TTL_MS = 60_000;
let recentListCache: { key: string; fetchedAt: number; items: RecentConversationItem[] } | null = null;

function buildRecentList(appDataDirs: readonly string[], forceRefresh = false): RecentConversationItem[] {
  const now = Date.now();
  const key = appDataDirs.join('|');
  if (
    !forceRefresh &&
    recentListCache &&
    recentListCache.key === key &&
    now - recentListCache.fetchedAt < RECENT_LIST_TTL_MS
  ) {
    return recentListCache.items;
  }
  refreshConversationList();
  const items = listRecentConversations(appDataDirs, 20).map((item) => {
    const meta = getCachedConvMeta(item.id);
    return {
      id: item.id,
      title: resolveDisplayTitle(item.appData, item.id, item.mtime),
      mtime: item.mtime,
      size: item.size,
      running: meta?.runState === 'RUN_STATE_RUNNING',
      project: meta?.projectId || undefined,
    };
  });
  recentListCache = { key, fetchedAt: now, items };
  return items;
}

function jsonError(status: number, message: string) {
  return new Response(JSON.stringify({ found: false, error: message }), {
    status,
    contentType: 'application/json; charset=utf-8',
  });
}

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

for (const [route, [file, contentType]] of Object.entries(STATIC_ROUTES)) {
  app.api(
    route,
    () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType }),
    'GET',
  );
}

app.api(
  '/api/session',
  (data: Record<string, unknown>) => {
    const conv = String(data.conversationId || app.config.conversationId || '').trim();
    const appDataDirs = findAppDataDirs();
    const forceRefresh = data.refresh === '1' || data.refresh === 'true';
    const recentConversations = buildRecentList(appDataDirs, forceRefresh);

    if (!conv || !ID_RE.test(conv)) {
      return {
        conversationId: conv || '',
        found: false,
        title: '',
        recentConversations,
      };
    }

    const appData = locateConversationAppData(appDataDirs, conv);
    if (!appData) {
      return {
        conversationId: conv,
        found: false,
        title: resolveDisplayTitle(null, conv),
        recentConversations,
      };
    }

    const meta = getCachedConvMeta(conv);
    const snap = analyzeConversation(appData, conv, {
      running: meta?.runState === 'RUN_STATE_RUNNING',
      project: meta?.projectId || undefined,
    });
    if (!snap) {
      return {
        conversationId: conv,
        found: false,
        title: resolveDisplayTitle(appData, conv),
        recentConversations,
      };
    }

    const title = resolveDisplayTitle(appData, conv);
    const running = meta?.runState === 'RUN_STATE_RUNNING';
    const etag = `${snap.etag}|${title}|${running ? '1' : '0'}`;
    if (data.etag && data.etag === etag) {
      return {
        conversationId: conv,
        found: true,
        unchanged: true,
        etag,
        title,
        recentConversations,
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
        project: meta?.projectId || snap.summary.project,
      },
      recentConversations,
    };
  },
  'GET',
);

app.api(
  '/api/session/step',
  (data: Record<string, unknown>) => {
    const conv = String(data.conversationId || app.config.conversationId || '').trim();
    const stepIndex = Number(data.stepIndex);
    if (!conv || !ID_RE.test(conv) || !Number.isInteger(stepIndex) || stepIndex < 0) {
      return jsonError(400, 'Invalid conversationId or stepIndex');
    }
    const appDataDirs = findAppDataDirs();
    const appData = locateConversationAppData(appDataDirs, conv);
    if (!appData) return jsonError(404, 'Conversation transcript not found');

    const detail = loadStepDetail(appData, conv, stepIndex);
    if (!detail) return jsonError(404, 'Step not found');
    return detail;
  },
  'GET',
);

app.api(
  '/api/session/rule',
  (data: Record<string, unknown>) => {
    const rulePath = typeof data.path === 'string' ? data.path.trim() : '';
    if (!rulePath) return jsonError(400, 'Missing rule path');
    const conv = String(data.conversationId || app.config.conversationId || '').trim();
    let workspaceRoots: string[] = [];
    if (conv && ID_RE.test(conv)) {
      const appDataDirs = findAppDataDirs();
      const appData = locateConversationAppData(appDataDirs, conv);
      if (appData) {
        const snap = analyzeConversation(appData, conv);
        workspaceRoots = snap?.localConfigRef?.workspaceRoots || [];
      }
    }
    const detail = loadRuleDetail(rulePath, workspaceRoots);
    if (!detail) return jsonError(404, 'Rule file not found or not allowed');
    return detail;
  },
  'GET',
);

app.api(
  '/api/session/delta',
  (data: Record<string, unknown>) => {
    const conv = String(data.conversationId || app.config.conversationId || '').trim();
    if (!conv || !ID_RE.test(conv)) return jsonError(400, 'Invalid conversationId');
    const appDataDirs = findAppDataDirs();
    const appData = locateConversationAppData(appDataDirs, conv);
    if (!appData) return jsonError(404, 'Conversation transcript not found');
    const snap = analyzeConversation(appData, conv);
    if (!snap) return jsonError(404, 'Snapshot unavailable');

    const seq = data.seq !== undefined && data.seq !== '' ? Number(data.seq) : null;
    const baseSeq = data.baseSeq !== undefined && data.baseSeq !== '' ? Number(data.baseSeq) : null;
    return computeStepDelta(snap.nodes, snap.requests, snap.current, seq, baseSeq);
  },
  'GET',
);

app.api(
  '/api/fleet',
  async (data: Record<string, unknown>) => {
    const conv = String(data.conversationId || app.config.conversationId || '').trim();
    const appDataDirs = findAppDataDirs();
    return buildFleetSnapshot(appDataDirs, conv);
  },
  'GET',
);

app.api(
  '/api/insights',
  (data: Record<string, unknown>) => {
    const appDataDirs = findAppDataDirs();
    const rawPreset = String(data.preset || '7d');
    const preset: InsightsPreset =
      rawPreset === 'today' || rawPreset === '7d' || rawPreset === '30d' || rawPreset === 'all' || rawPreset === 'custom'
        ? rawPreset
        : '7d';
    const currentConvId = String(data.conversationId || app.config.conversationId || '').trim();
    return buildInsightsSnapshot(appDataDirs, {
      preset,
      from: typeof data.from === 'string' ? data.from : undefined,
      to: typeof data.to === 'string' ? data.to : undefined,
      currentConvId,
      forceRefresh: data.refresh === '1' || data.refresh === 'true',
    });
  },
  'GET',
);

console.log(`[context_panel] starting; appDataDirs=${findAppDataDirs().join(', ') || '(none)'}`);
refreshConversationList();
app.run();
