import * as echarts from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TooltipComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';

echarts.use([
  BarChart,
  LineChart,
  GridComponent,
  TooltipComponent,
  DataZoomComponent,
  MarkLineComponent,
  LegendComponent,
  CanvasRenderer,
]);

export { echarts };

let colorCtx: CanvasRenderingContext2D | null | undefined;

function toRgba(cssColor: string): string | null {
  if (typeof document === 'undefined') return null;
  if (colorCtx === undefined) {
    try {
      const c = document.createElement('canvas');
      c.width = 1;
      c.height = 1;
      colorCtx = c.getContext('2d', { willReadFrequently: true });
    } catch {
      colorCtx = null;
    }
  }
  if (!colorCtx) return null;
  try {
    colorCtx.fillStyle = '#010203';
    colorCtx.fillStyle = cssColor;
    const afterA = colorCtx.fillStyle;
    colorCtx.fillStyle = '#fdfefd';
    colorCtx.fillStyle = cssColor;
    const afterB = colorCtx.fillStyle;
    if (afterA !== afterB) return null;
    colorCtx.clearRect(0, 0, 1, 1);
    colorCtx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = colorCtx.getImageData(0, 0, 1, 1).data;
    const alpha = Math.round((a / 255) * 1000) / 1000;
    return alpha >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha})`;
  } catch {
    return null;
  }
}

/**
 * Resolve a CSS variable/expression into a zrender-safe `#hex` or `rgb/rgba(...)` string.
 * Avoids `oklch(...)` / `color(srgb ...)` which zrender@6 cannot parse on hover emphasis.
 */
export function probeCssColor(cssExpr: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const el = document.createElement('span');
  el.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;color:${cssExpr}`;
  document.documentElement.appendChild(el);
  const resolved = getComputedStyle(el).color;
  el.remove();
  if (!resolved) return fallback;
  if (resolved.startsWith('#') || resolved.startsWith('rgb(') || resolved.startsWith('rgba(')) {
    return resolved;
  }
  return toRgba(resolved) || fallback;
}
