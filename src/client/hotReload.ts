import type { InsightsPreset } from '../shared/types.ts';
import { fetchAssetVersion } from './api.ts';

const RELOAD_STATE_KEY = 'agy-context:hot-reload-state:v1';

export function consumeReloadState<T extends string>(
  validTabs: readonly T[],
  validPresets: readonly InsightsPreset[],
): { tab?: T; preset?: InsightsPreset } {
  try {
    const raw = sessionStorage.getItem(RELOAD_STATE_KEY);
    if (!raw) return {};
    sessionStorage.removeItem(RELOAD_STATE_KEY);
    const parsed = JSON.parse(raw) as { tab?: unknown; preset?: unknown };
    return {
      tab: validTabs.includes(parsed.tab as T) ? (parsed.tab as T) : undefined,
      preset: validPresets.includes(parsed.preset as InsightsPreset)
        ? (parsed.preset as InsightsPreset)
        : undefined,
    };
  } catch {
    return {};
  }
}

const bootedVersion =
  typeof document !== 'undefined'
    ? document.querySelector('meta[name="agy-asset-version"]')?.getAttribute('content') || ''
    : '';

/** Checks if frontend bundle changed on disk; reloads while preserving active tab/preset if so. */
export async function reloadIfAssetsChanged(state: { tab: string; preset: InsightsPreset }): Promise<boolean> {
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
