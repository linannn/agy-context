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
    const root = document.documentElement;
    const rawBg = getComputedStyle(root).getPropertyValue('--background').trim();
    if (!rawBg) {
      if (root.dataset.theme === 'dark' || root.dataset.theme === 'light') return;
      const prefersDark =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches;
      root.dataset.theme = prefersDark ? 'dark' : 'light';
      return;
    }
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background)';
    root.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const rgb = resolveRgb255(c);
    if (!rgb) return;
    const [r, g, b] = rgb.map((v) => v / 255);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (root.dataset.theme !== theme) {
      root.dataset.theme = theme;
    }
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  return () => observer.disconnect();
}
