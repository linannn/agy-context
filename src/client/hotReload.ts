import type { InsightsPreset } from '../shared/types.ts';
import { fetchAssetVersion } from './api.ts';

const RELOAD_STATE_KEY = 'agy-context:hot-reload-state:v1';
const RELOAD_THEME_KEY = 'agy-context:hot-reload-theme:v1';
const CONV_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function saveReloadTheme(): void {
  if (typeof document === 'undefined') return;
  try {
    const root = document.documentElement;
    const vars: Record<string, string> = {};
    for (let i = 0; i < root.style.length; i++) {
      const prop = root.style[i];
      if (prop.startsWith('--')) {
        const val = root.style.getPropertyValue(prop).trim();
        if (val) vars[prop] = val;
      }
    }
    const theme = root.dataset.theme === 'dark' || root.dataset.theme === 'light' ? root.dataset.theme : '';
    if (theme || Object.keys(vars).length > 0) {
      sessionStorage.setItem(RELOAD_THEME_KEY, JSON.stringify({ theme, vars }));
    }
  } catch {
    // ignore storage errors
  }
}

/** Restores host-injected theme CSS vars across frontend hot-reload before host re-pushes them. */
export function restoreReloadTheme(): void {
  if (typeof document === 'undefined') return;
  try {
    const raw = sessionStorage.getItem(RELOAD_THEME_KEY);
    if (!raw) return;
    sessionStorage.removeItem(RELOAD_THEME_KEY);
    const root = document.documentElement;
    if (getComputedStyle(root).getPropertyValue('--background').trim()) return;
    const parsed = JSON.parse(raw) as { theme?: unknown; vars?: unknown };
    if (parsed.vars && typeof parsed.vars === 'object' && !Array.isArray(parsed.vars)) {
      for (const [prop, val] of Object.entries(parsed.vars as Record<string, unknown>)) {
        if (prop.startsWith('--') && typeof val === 'string' && val && !root.style.getPropertyValue(prop)) {
          root.style.setProperty(prop, val);
        }
      }
    }
    if ((parsed.theme === 'dark' || parsed.theme === 'light') && !root.dataset.theme) {
      root.dataset.theme = parsed.theme;
    }
  } catch {
    // ignore storage/parse errors
  }
}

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
    saveReloadTheme();
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}
