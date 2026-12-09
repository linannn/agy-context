import type { InsightsPreset } from '../shared/types.ts';
import { fetchAssetVersion } from './api.ts';

const RELOAD_STATE_KEY = 'agy-context:hot-reload-state:v1';
const CONV_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function consumeReloadState<T extends string>(
  validTabs: readonly T[],
  validPresets: readonly InsightsPreset[],
): { tab?: T; preset?: InsightsPreset; manualConv?: string } {
  try {
    const raw = sessionStorage.getItem(RELOAD_STATE_KEY);
    if (!raw) return {};
    sessionStorage.removeItem(RELOAD_STATE_KEY);
    const parsed = JSON.parse(raw) as { tab?: unknown; preset?: unknown; manualConv?: unknown };
    const manualConv =
      typeof parsed.manualConv === 'string' && (parsed.manualConv === '' || CONV_ID_RE.test(parsed.manualConv))
        ? parsed.manualConv
        : undefined;
    return {
      tab: validTabs.includes(parsed.tab as T) ? (parsed.tab as T) : undefined,
      preset: validPresets.includes(parsed.preset as InsightsPreset)
        ? (parsed.preset as InsightsPreset)
        : undefined,
      manualConv,
    };
  } catch {
    return {};
  }
}

const bootedVersion =
  typeof document !== 'undefined'
    ? document.querySelector('meta[name="agy-asset-version"]')?.getAttribute('content') || ''
    : '';

/** Checks if frontend bundle changed on disk; reloads while preserving active tab/preset/session if so. */
export async function reloadIfAssetsChanged(state: {
  tab: string;
  preset: InsightsPreset;
  manualConv: string;
}): Promise<boolean> {
  if (!bootedVersion) return false;
  try {
    const { version } = await fetchAssetVersion();
    if (!version || version === bootedVersion) return false;
    try {
      sessionStorage.setItem(RELOAD_STATE_KEY, JSON.stringify(state));
    } catch {
      // ignore storage errors
    }
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}
