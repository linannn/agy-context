import type {
  CacheGuardSettings,
  FleetSnapshot,
  InsightsPreset,
  InsightsSnapshot,
  RecentConversationItem,
  RuleDetailResponse,
  SessionSnapshot,
  StepDetailResponse,
  UiPrefs,
  UsageSnapshot,
} from '../shared/types.ts';

declare global {
  interface Window {
    sidecar?: {
      conversationId?: string;
      fetch?: typeof fetch;
      ui?: {
        toggleAuxPane?: (opts: { tabType: string; uri: string }) => void;
        toggleConversation?: (conversationId: string) => void;
      };
    };
  }
}

export function currentHostConversationId(): string {
  return window.sidecar?.conversationId || '';
}

export function openWorkspaceFile(uri: string): boolean {
  if (window.sidecar?.ui?.toggleAuxPane) {
    window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
    return true;
  }
  return false;
}

export function openHostConversation(convId: string): boolean {
  if (window.sidecar?.ui?.toggleConversation) {
    window.sidecar.ui.toggleConversation(convId);
    return true;
  }
  return false;
}

export class ApiError extends Error {
  status: number;
  path: string;
  constructor(path: string, status: number) {
    super(`${path}: HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.path = path;
  }
}

async function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  let res: Response;
  if (window.sidecar?.fetch) {
    res = await window.sidecar.fetch(path, { method: 'GET' });
  } else {
    res = await fetch(path, signal ? { method: 'GET', signal } : { method: 'GET' });
  }
  if (!res.ok) {
    throw new ApiError(path, res.status);
  }
  return (await res.json()) as T;
}

async function apiPost<T>(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const init: RequestInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
  let res: Response;
  if (window.sidecar?.fetch) {
    res = await window.sidecar.fetch(path, init);
  } else {
    res = await fetch(path, signal ? { ...init, signal } : init);
  }
  if (!res.ok) {
    throw new ApiError(path, res.status);
  }
  return (await res.json()) as T;
}

export function fetchSession(
  conversationId: string,
  etag?: string,
  refresh = false,
  signal?: AbortSignal,
): Promise<SessionSnapshot> {
  const q = new URLSearchParams();
  if (conversationId) q.set('conversationId', conversationId);
  if (etag) q.set('etag', etag);
  if (refresh) q.set('refresh', '1');
  return apiGet<SessionSnapshot>(`/api/session?${q.toString()}`, signal);
}

export function fetchStepDetail(
  conversationId: string,
  stepIndex: number,
  signal?: AbortSignal,
): Promise<StepDetailResponse> {
  const q = new URLSearchParams({
    conversationId,
    stepIndex: String(stepIndex),
  });
  return apiGet<StepDetailResponse>(`/api/session/step?${q.toString()}`, signal);
}

export function fetchRuleDetail(
  conversationId: string,
  rulePath: string,
  signal?: AbortSignal,
): Promise<RuleDetailResponse> {
  const q = new URLSearchParams({ path: rulePath });
  if (conversationId) q.set('conversationId', conversationId);
  return apiGet<RuleDetailResponse>(`/api/session/rule?${q.toString()}`, signal);
}

export function fetchRecent(
  refresh = false,
  signal?: AbortSignal,
): Promise<{ recentConversations: RecentConversationItem[] }> {
  const q = new URLSearchParams();
  if (refresh) q.set('refresh', '1');
  const qs = q.toString();
  return apiGet<{ recentConversations: RecentConversationItem[] }>(
    qs ? `/api/recent?${qs}` : '/api/recent',
    signal,
  );
}

export function fetchFleet(
  conversationId: string,
  etag?: string,
  refresh = false,
  signal?: AbortSignal,
): Promise<FleetSnapshot> {
  const q = new URLSearchParams();
  if (conversationId) q.set('conversationId', conversationId);
  if (etag) q.set('etag', etag);
  if (refresh) q.set('refresh', '1');
  return apiGet<FleetSnapshot>(`/api/fleet?${q.toString()}`, signal);
}

export function fetchInsights(
  opts: { preset: InsightsPreset; from?: string; to?: string; conversationId?: string; refresh?: boolean },
  signal?: AbortSignal,
): Promise<InsightsSnapshot> {
  const q = new URLSearchParams({ preset: opts.preset });
  if (opts.from) q.set('from', opts.from);
  if (opts.to) q.set('to', opts.to);
  if (opts.conversationId) q.set('conversationId', opts.conversationId);
  if (opts.refresh) q.set('refresh', '1');
  return apiGet<InsightsSnapshot>(`/api/insights?${q.toString()}`, signal);
}

export function fetchUsage(refresh = false, signal?: AbortSignal): Promise<UsageSnapshot> {
  return apiGet<UsageSnapshot>(refresh ? '/api/usage?refresh=1' : '/api/usage', signal);
}

export function fetchUiPrefs(signal?: AbortSignal): Promise<UiPrefs> {
  return apiGet<UiPrefs>('/api/prefs', signal);
}

export function saveUiPrefs(patch: { selectedQuotaBucketIds: readonly string[] }, signal?: AbortSignal): Promise<UiPrefs> {
  return apiPost<UiPrefs>('/api/prefs/save', { selectedQuotaBucketIds: [...patch.selectedQuotaBucketIds] }, signal);
}

export function fetchCacheGuardSettings(signal?: AbortSignal): Promise<CacheGuardSettings> {
  return apiGet<CacheGuardSettings>('/api/cache-guard', signal);
}

export function saveCacheGuardSettings(
  patch: Partial<CacheGuardSettings>,
  signal?: AbortSignal,
): Promise<CacheGuardSettings> {
  return apiPost<CacheGuardSettings>('/api/cache-guard/save', { ...patch }, signal);
}

export function fetchAssetVersion(signal?: AbortSignal): Promise<{ version: string }> {
  return apiGet<{ version: string }>('/api/asset-version', signal);
}
