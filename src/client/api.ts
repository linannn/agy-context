import type {
  FleetSnapshot,
  InsightsPreset,
  InsightsSnapshot,
  RecentConversationItem,
  RuleDetailResponse,
  SessionSnapshot,
  StepDeltaResponse,
  StepDetailResponse,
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

export function fetchStepDelta(
  conversationId: string,
  seq: number | null,
  baseSeq: number | null,
  signal?: AbortSignal,
): Promise<StepDeltaResponse> {
  const q = new URLSearchParams({ conversationId });
  if (seq !== null) q.set('seq', String(seq));
  if (baseSeq !== null) q.set('baseSeq', String(baseSeq));
  return apiGet<StepDeltaResponse>(`/api/session/delta?${q.toString()}`, signal);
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
