import type { InspectorSettings } from '../shared/types.ts';

const STORAGE_KEY = 'agy-context-settings-v1';
const LEGACY_STORAGE_KEY = 'agy-context-inspector-settings-v1';

export const DEFAULT_SETTINGS: InspectorSettings = {
  locale: 'zh',
  defaultGranularity: 'step',
  defaultTimelineMode: 'total',
  defaultDeltaBase: 'step',
  defaultDurationCurve: false,
  overviewAutoSteps: 100,
  windowOverride: 'auto',
  defaultFileSort: 'count',
};

export function loadSettings(): InspectorSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<InspectorSettings>;
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(next: InspectorSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage blocked inside sandboxed frames
  }
}

/**
 * Sync `data-theme="dark" | "light"` from Antigravity's `preload.js` injected `--background` CSS var.
 */
export function initHostThemeSync(): () => void {
  const sync = () => {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  return () => observer.disconnect();
}
