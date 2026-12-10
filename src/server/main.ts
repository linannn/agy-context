/**
 * Agy Context Sidecar Server (DSH-aligned architecture).
 *
 * Zero external runtime dependencies: runs on Antigravity's bundled Node + sidecar_sdk.
 */
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { createStaticAssetStore } from './staticAssets.ts';
import type { InsightsPreset, RecentConversationItem } from '../shared/types.ts';
import {
  ensureConversationList,
  ensureConversationMeta,
  findAppDataDirs,
  getCachedConvMeta,
  ID_RE,
  isConversationListSettled,
  isKnownTopLevelConversation,
  isTopLevelListLoaded,
  peekCachedConvMeta,
  refreshConversationList,
} from './conversationService.ts';
import { buildFleetSnapshot, hasSwarmForConversation, warmSwarmIndex } from './fleet.ts';
import {
  buildInsightsSnapshot,
  resolveParentIdFromLedger,
  summarizeSessionSubagentUsage,
  syncSessionIntoInsights,
  triggerInsightsBackfill,
} from './insights.ts';
import { getCacheGuardSettings, updateCacheGuardSettings } from './cacheGuardConfig.ts';
import { getUiPrefs, updateUiPrefs } from './prefs.ts';
import { getUsageSnapshot, warmUsageCache } from './usage.ts';
import {
  analyzeConversation,
  invalidateConversationDirCache,
  listRecentConversations,
  loadRuleDetail,
  loadStepDetail,
  peekConversationPromptSnippet,
  peekConversationWorkspaceRoot,
  registerProjectName,
  resolveProjectDisplay,
  resolveTranscriptPath,
} from './transcript.ts';
import { canonicalProjectPathFromWorkspaceRoot, collectWorkspaceDirs } from './workspaceConfig.ts';
import { peekConversationSubagentInfo } from './transcriptIO.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

const STATIC_ROUTES: Record<string, [string, string]> = {
  '/styles.css': ['styles.css', 'text/css'],
  '/app.js': ['app.js', 'application/javascript'],
};

const staticAssets = createStaticAssetStore(__dirname);

const snippetCache = new Map<string, { mtime: number; snippet: string }>();

function getPromptSnippet(appData: string, conv: string, mtime?: number): string {
  const effectiveMtime = mtime ?? resolveTranscriptPath(appData, conv)?.stat.mtime ?? 0;
  const hit = snippetCache.get(conv);
  if (hit && hit.mtime === effectiveMtime) return hit.snippet;
  const snippet = peekConversationPromptSnippet(appData, conv);
  snippetCache.set(conv, { mtime: effectiveMtime, snippet });
  if (snippetCache.size > 120) {
    const first = snippetCache.keys().next().value;
    if (first !== undefined) snippetCache.delete(first);
  }
  return snippet;
}

function resolveDisplayTitle(appData: string | null, conv: string, mtime?: number, allowFetch = true): string {
  const meta = allowFetch ? getCachedConvMeta(conv) : peekCachedConvMeta(conv);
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

const RECENT_LIST_TTL_MS = 30_000;
const RECENT_LIST_UNREADY_TTL_MS = 3_000;
let recentListCache: {
  key: string;
  fetchedAt: number;
  ready: boolean;
  items: RecentConversationItem[];
} | null = null;

async function buildRecentList(
  appDataDirs: readonly string[],
  forceRefresh = false,
): Promise<RecentConversationItem[]> {
  const now = Date.now();
  const key = appDataDirs.join('|');
  if (
    !forceRefresh &&
    recentListCache &&
    recentListCache.key === key &&
    now - recentListCache.fetchedAt < (recentListCache.ready ? RECENT_LIST_TTL_MS : RECENT_LIST_UNREADY_TTL_MS)
  ) {
    return recentListCache.items;
  }
  if (forceRefresh) invalidateConversationDirCache();
  await ensureConversationList(forceRefresh);
  const topReady = isTopLevelListLoaded();

  const discovered = listRecentConversations(appDataDirs, 0);
  const filtered: Array<{
    id: string;
    appData: string;
    mtime: number;
    size: number;
    meta: ReturnType<typeof peekCachedConvMeta>;
    wsRoot: string;
  }> = [];

  for (const item of discovered) {
    // Use non-fetching cache peek to avoid spawning GetConversation RPC storms for discarded subagents
    const meta = peekCachedConvMeta(item.id);
    if (meta?.archived) continue;
    if (meta?.parentConversationId) continue;
    if (topReady) {
      if (!isKnownTopLevelConversation(item.id) && !(meta && !meta.parentConversationId && !meta.archived)) {
        continue;
      }
    } else if (!isKnownTopLevelConversation(item.id) && !(meta && !meta.parentConversationId && !meta.archived)) {
      // RPC list unavailable or incomplete: reuse transcript header + ledger parent links to exclude subagents
      const diskSub = peekConversationSubagentInfo(item.appData, item.id);
      if (diskSub.isSubagent || resolveParentIdFromLedger(item.id, appDataDirs)) continue;
    }
    const wsRoot = peekConversationWorkspaceRoot(item.appData, item.id);
    if (meta?.projectId && wsRoot) registerProjectName(meta.projectId, wsRoot, false);
    filtered.push({ ...item, meta, wsRoot });
    if (filtered.length >= 30) break;
  }

  const items: RecentConversationItem[] = filtered.map((entry) => {
    const proj = resolveProjectDisplay(entry.meta?.projectId, entry.wsRoot, false);
    return {
      id: entry.id,
      title: resolveDisplayTitle(entry.appData, entry.id, entry.mtime, false),
      mtime: entry.mtime,
      size: entry.size,
      running: entry.meta?.runState === 'RUN_STATE_RUNNING',
      project: proj.id !== '__unlinked__' ? proj.name : undefined,
      projectId: entry.meta?.projectId || (entry.wsRoot ? canonicalProjectPathFromWorkspaceRoot(entry.wsRoot) : undefined),
    };
  });
  recentListCache = { key, fetchedAt: now, ready: topReady || isConversationListSettled(), items };
  return items;
}

function jsonError(status: number, message: string) {
  return new Response(JSON.stringify({ found: false, error: message }), {
    status,
    contentType: 'application/json; charset=utf-8',
  });
}

const app = new SidecarApp();

app.page('/', () => staticAssets.renderIndexHtml());

for (const [route, [file, contentType]] of Object.entries(STATIC_ROUTES)) {
  app.api(
    route,
    () =>
      new Response(staticAssets.read(file), {
        contentType,
        headers: { 'Cache-Control': 'no-store' },
      }),
    'GET',
  );
}

app.api('/api/asset-version', () => ({ version: staticAssets.version() }), 'GET');

app.api(
  '/api/recent',
  async (data: Record<string, unknown>) => {
    const appDataDirs = findAppDataDirs();
    const forceRefresh = data.refresh === '1' || data.refresh === 'true';
    const recentConversations = await buildRecentList(appDataDirs, forceRefresh);
    return { recentConversations };
  },
  'GET',
);

app.api(
  '/api/session',
  async (data: Record<string, unknown>) => {
    const conv = String(data.conversationId || app.config.conversationId || '').trim();
    const appDataDirs = findAppDataDirs();

    if (!conv || !ID_RE.test(conv)) {
      return {
        conversationId: conv || '',
        found: false,
        title: '',
      };
    }

    const appData = locateConversationAppData(appDataDirs, conv);
    if (!appData) {
      return {
        conversationId: conv,
        found: false,
        title: resolveDisplayTitle(null, conv),
      };
    }

    const forceRefresh = data.refresh === '1' || data.refresh === 'true';
    let meta = forceRefresh
      ? await ensureConversationMeta(conv, 800, true)
      : getCachedConvMeta(conv, false);
    if (!forceRefresh && !meta) {
      meta = await ensureConversationMeta(conv, 250, false);
    }
    const snap = analyzeConversation(appData, conv, {
      running: meta?.runState === 'RUN_STATE_RUNNING',
      project: meta?.projectId || undefined,
      forceLocalConfig: forceRefresh,
    });
    if (!snap) {
      return {
        conversationId: conv,
        found: false,
        title: resolveDisplayTitle(appData, conv),
      };
    }

    const transcriptMeta = resolveTranscriptPath(appData, conv);
    if (transcriptMeta) {
      try {
        syncSessionIntoInsights(appData, conv, snap, transcriptMeta.stat.mtime, transcriptMeta.stat.size, appDataDirs);
      } catch {
        // never block /api/session on insights ledger sync
      }
    }

    let parentConversationId = meta?.parentConversationId || '';
    if (!parentConversationId && !isKnownTopLevelConversation(conv)) {
      const diskSub = peekConversationSubagentInfo(appData, conv);
      parentConversationId = diskSub.parentId || resolveParentIdFromLedger(conv, appDataDirs);
    }
    let parentTitle = '';
    let subagentRole = '';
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
      title = subagentRole ? `子代理 · ${subagentRole}` : `子代理 · ${conv.slice(0, 8)}`;
    }
    const running = meta?.runState === 'RUN_STATE_RUNNING';
    const subagentUsage = !parentConversationId
      ? summarizeSessionSubagentUsage(appDataDirs, conv, snap)
      : undefined;
    const hasLiveSubagent = Boolean(subagentUsage?.items.some((it) => !it.deleted));
    const hasFleet = Boolean(
      snap.summary.hasFleet ||
        parentConversationId ||
        hasLiveSubagent ||
        hasSwarmForConversation(appDataDirs, conv, false),
    );
    const wsRoot = snap.summary.workspaceRoot || peekConversationWorkspaceRoot(appData, conv);
    const proj = resolveProjectDisplay(
      meta?.projectId || snap.summary.project,
      wsRoot,
      Boolean(snap.summary.workspaceRoot),
    );
    const projectId = meta?.projectId || (wsRoot ? canonicalProjectPathFromWorkspaceRoot(wsRoot) : undefined);
    const compTag = `${snap.summary.compactionThreshold || 0}:${snap.summary.compactionThresholdSource || ''}:${snap.summary.compactionThresholdSamples || 0}`;
    const cfgRef = snap.localConfigRef;
    const cfgTag = cfgRef
      ? `${cfgRef.ruleCount}:${cfgRef.rulesEstTokens}:${cfgRef.rules.map((r) => `${r.path}:${r.bytes}:${r.estTokens}:${r.mtimeMs || 0}`).join(',')}`
      : '';
    const subTag = subagentUsage
      ? `${subagentUsage.count}:${subagentUsage.truncated ? 1 : 0}:${subagentUsage.billedTokens}:${subagentUsage.inputTokens}:${subagentUsage.cacheReadTokens}:${subagentUsage.outputTokens}:${subagentUsage.items.map((it) => `${it.id}:${it.billedTokens}:${it.inputTokens}:${it.cacheReadTokens}:${it.outputTokens}:${it.shortModel}:${it.label}:${it.deleted ? 1 : 0}`).join(',')}`
      : '';
    const rawEtag = `${snap.etag}|${title}|${running ? '1' : '0'}|${hasFleet ? '1' : '0'}|${proj.name}|${projectId || ''}|${parentConversationId}|${parentTitle}|${compTag}|${cfgTag}|${subTag}`;
    const etag = createHash('sha256').update(rawEtag).digest('hex').slice(0, 32);
    if (!forceRefresh && data.etag && data.etag === etag) {
      return {
        conversationId: conv,
        found: true,
        unchanged: true,
        etag,
        title,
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
        ...(subagentUsage ? { subagentUsage } : {}),
        project: proj.id !== '__unlinked__' ? proj.name : undefined,
        projectId,
        ...(parentConversationId ? { parentConversationId } : {}),
        ...(parentTitle ? { parentTitle } : {}),
      },
    };
  },
  'GET',
);

app.api(
  '/api/session/step',
  (data: Record<string, unknown>) => {
    const conv = String(data.conversationId || app.config.conversationId || '').trim();
    const rawStep = data.stepIndex;
    const hasStep =
      (typeof rawStep === 'number' && Number.isInteger(rawStep)) ||
      (typeof rawStep === 'string' && /^\d+$/.test(rawStep.trim()));
    const stepIndex = hasStep ? Number(rawStep) : NaN;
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
    let activeWorkspaceDirs: string[] = [];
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
    if (!detail) return jsonError(404, 'Rule file not found or not allowed');
    return detail;
  },
  'GET',
);

app.api(
  '/api/fleet',
  async (data: Record<string, unknown>) => {
    const conv = String(data.conversationId || app.config.conversationId || '').trim();
    const appDataDirs = findAppDataDirs();
    const force = data.refresh === '1' || data.refresh === 'true';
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
        stats: snap.stats,
      };
    }
    return snap;
  },
  'GET',
);

app.api(
  '/api/insights',
  async (data: Record<string, unknown>) => {
    const appDataDirs = findAppDataDirs();
    const rawPreset = String(data.preset || '7d');
    const preset: InsightsPreset =
      rawPreset === 'today' || rawPreset === '7d' || rawPreset === '30d' || rawPreset === 'all' || rawPreset === 'custom'
        ? rawPreset
        : '7d';
    const currentConvId = String(data.conversationId || app.config.conversationId || '').trim();
    const forceRefresh = data.refresh === '1' || data.refresh === 'true';
    await ensureConversationList(forceRefresh);
    return buildInsightsSnapshot(appDataDirs, {
      preset,
      from: typeof data.from === 'string' ? data.from : undefined,
      to: typeof data.to === 'string' ? data.to : undefined,
      currentConvId,
      forceRefresh,
    });
  },
  'GET',
);

app.api(
  '/api/usage',
  async (data: Record<string, unknown>) => {
    const force = data.refresh === '1' || data.refresh === 'true';
    return getUsageSnapshot(force);
  },
  'GET',
);

app.api(
  '/api/prefs',
  () => getUiPrefs(),
  'GET',
);

app.api(
  '/api/prefs/save',
  async (data: Record<string, unknown>) => {
    if (data.selectedQuotaBucketIds !== undefined && !Array.isArray(data.selectedQuotaBucketIds)) {
      return jsonError(400, 'selectedQuotaBucketIds must be an array');
    }
    return updateUiPrefs({
      selectedQuotaBucketIds: Array.isArray(data.selectedQuotaBucketIds)
        ? data.selectedQuotaBucketIds
        : [],
    });
  },
  'POST',
);

app.api(
  '/api/cache-guard',
  () => getCacheGuardSettings(),
  'GET',
);

app.api(
  '/api/cache-guard/save',
  async (data: Record<string, unknown>) => {
    if (data.enabled !== undefined && typeof data.enabled !== 'boolean') {
      return jsonError(400, 'enabled must be a boolean');
    }
    if (data.softReminders !== undefined && typeof data.softReminders !== 'boolean') {
      return jsonError(400, 'softReminders must be a boolean');
    }
    if (data.coldIdleMinutes !== undefined) {
      const raw = data.coldIdleMinutes;
      const valid =
        (typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '')) &&
        Number.isFinite(Number(raw));
      if (!valid) {
        return jsonError(400, 'coldIdleMinutes must be a finite number');
      }
    }
    try {
      return await updateCacheGuardSettings(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save cache guard settings';
      return jsonError(500, `Failed to save cache guard settings: ${msg}`);
    }
  },
  'POST',
);

const bootDirs = findAppDataDirs();
console.log(`[context_panel] starting; appDataDirs=${bootDirs.join(', ') || '(none)'}`);
refreshConversationList();
// Background warmup so recent list & insights are already hot without competing with initial /api/session paint
const recentWarmup = setTimeout(() => {
  warmSwarmIndex(bootDirs);
  void buildRecentList(bootDirs, false).catch(() => {});
}, 400);
recentWarmup.unref?.();
const insightsWarmup = setTimeout(() => {
  try {
    triggerInsightsBackfill(bootDirs, false);
  } catch {
    // ignore warmup error
  }
}, 1500);
insightsWarmup.unref?.();
const usageWarmup = setTimeout(() => {
  try {
    warmUsageCache();
  } catch {
    // ignore usage warmup error
  }
}, 2500);
usageWarmup.unref?.();
// Low-frequency background ledger scan (every 2m) captures active sessions even when the panel is closed
const insightsPeriodic = setInterval(() => {
  try {
    const dirs = findAppDataDirs();
    invalidateConversationDirCache();
    void ensureConversationList(false).finally(() => {
      try {
        triggerInsightsBackfill(dirs, false);
      } catch {
        // ignore periodic scan error
      }
    });
  } catch {
    // ignore periodic scan error
  }
}, 120_000);
insightsPeriodic.unref?.();
app.run();
