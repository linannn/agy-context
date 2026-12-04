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

let themeProbeCtx: CanvasRenderingContext2D | null | undefined;

function resolveRgb255(cssColor: string): [number, number, number] | null {
  // Prefer 1x1 canvas pixel readback so color(display-p3 ...), oklch(...), color-mix(...), etc. convert accurately to sRGB
  if (typeof document !== 'undefined') {
    if (themeProbeCtx === undefined) {
      try {
        const c = document.createElement('canvas');
        c.width = 1;
        c.height = 1;
        themeProbeCtx = c.getContext('2d', { willReadFrequently: true });
      } catch {
        themeProbeCtx = null;
      }
    }
    if (themeProbeCtx) {
      try {
        themeProbeCtx.clearRect(0, 0, 1, 1);
        themeProbeCtx.fillStyle = '#010203';
        themeProbeCtx.fillStyle = cssColor;
        const a = themeProbeCtx.fillStyle;
        themeProbeCtx.fillStyle = '#fdfefd';
        themeProbeCtx.fillStyle = cssColor;
        const b = themeProbeCtx.fillStyle;
        if (a === b) {
          themeProbeCtx.fillRect(0, 0, 1, 1);
          const [r, g, bl] = themeProbeCtx.getImageData(0, 0, 1, 1).data;
          return [r, g, bl];
        }
      } catch {
        // fall through to rgb() regex fallback
      }
    }
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(cssColor);
  if (rgbMatch) {
    return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
  }
  return null;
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
    const rgb = resolveRgb255(c);
    if (!rgb) return;
    const [r, g, b] = rgb.map((v) => v / 255);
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
