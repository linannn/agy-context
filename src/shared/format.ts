export function fmtNum(n: number | undefined | null): string {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return '0';
  const r = Math.round(v);
  return (r === 0 ? 0 : r).toLocaleString('en-US');
}

function trimZeros(s: string): string {
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
}

export function fmtCompact(n: number | undefined | null): string {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return '0';
  const abs = Math.abs(v);
  if (abs < 0.5) return '0';
  const sign = v < 0 ? '-' : '';
  if (abs >= 999_500_000) return `${sign}${trimZeros((abs / 1_000_000_000).toFixed(1))}B`;
  if (abs >= 100_000_000) return `${sign}${Math.round(abs / 1_000_000)}M`;
  if (abs >= 999_500) return `${sign}${trimZeros((abs / 1_000_000).toFixed(1))}M`;
  if (abs >= 100_000) return `${sign}${Math.round(abs / 1_000)}k`;
  if (abs >= 999.5) return `${sign}${trimZeros((abs / 1_000).toFixed(1))}k`;
  return `${sign}${Math.round(abs)}`;
}

export function fmtSigned(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const out = fmtCompact(n);
  if (out === '0') return '0';
  return n > 0 ? `+${out}` : out;
}

export function fmtPct(p: number | undefined | null, digits = 1): string {
  const v = Number(p ?? 0);
  if (!Number.isFinite(v)) return '0%';
  const d = Math.max(0, Math.floor(digits));
  const threshold = d === 0 ? 1 : Number((10 ** -d).toFixed(d));
  if (v > 0 && v < threshold) return `<${threshold}%`;
  return `${v.toFixed(d)}%`;
}

export function fmtDuration(ms: number | undefined | null): string {
  const raw = Number(ms ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return '0ms';
  const v = Math.round(raw);
  if (v < 1000) return `${v}ms`;
  const s = v / 1000;
  if (s < 60) {
    const rounded = Math.round(s);
    if (rounded >= 60) return '1m';
    return s < 9.95 ? `${s.toFixed(1)}s` : `${rounded}s`;
  }
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

const timeFmt = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function fmtTime(ts: number | string | undefined | null): string {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  return Number.isFinite(ms) && ms > 0 ? timeFmt.format(new Date(ms)) : '';
}

export function fmtRelativeTime(ts: number, locale: 'zh' | 'en' = 'zh', nowMs = Date.now()): string {
  if (!ts) return '';
  const diff = Math.max(0, nowMs - ts);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return locale === 'zh' ? '刚刚' : 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return locale === 'zh' ? `${min}分钟前` : `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return locale === 'zh' ? `${hr}小时前` : `${hr}h ago`;
  const days = Math.floor(hr / 24);
  if (days < 30) return locale === 'zh' ? `${days}天前` : `${days}d ago`;
  return toLocalDateKey(ts);
}

export function toLocalDateKey(ts: number): string {
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function initialsOf(name: string): string {
  const clean = (name || '?').trim();
  const parts = clean.split(/[\s\-_/]+/).filter(Boolean);
  if (parts.length >= 2) {
    const a = Array.from(parts[0])[0] || '';
    const b = Array.from(parts[1])[0] || '';
    return `${a}${b}`.toUpperCase();
  }
  return Array.from(clean).slice(0, 2).join('').toUpperCase();
}

function sortedQuantile(sorted: readonly number[], p: number): number {
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Map positive daily activity values into 4 visual buckets using active-day quartiles (q1/q2/q3),
 * avoiding single outlier days washing out normal days. Gracefully falls back for <4 active days.
 */
export function createHeatLevelScale(values: readonly number[]): (val: number) => 0 | 1 | 2 | 3 | 4 {
  const active = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (active.length === 0) return () => 0;

  const min = active[0];
  const max = active[active.length - 1];
  if (min === max) {
    return (val: number) => (Number.isFinite(val) && val > 0 ? 2 : 0);
  }
  if (active.length < 4) {
    return (val: number) => {
      if (!Number.isFinite(val) || val <= 0) return 0;
      const ratio = val / max;
      if (ratio >= 0.75) return 4;
      if (ratio >= 0.45) return 3;
      if (ratio >= 0.2) return 2;
      return 1;
    };
  }

  const q1 = sortedQuantile(active, 0.25);
  const q2 = sortedQuantile(active, 0.5);
  const q3 = sortedQuantile(active, 0.75);
  if (q1 >= max) {
    return (val: number) => {
      if (!Number.isFinite(val) || val <= 0) return 0;
      const ratio = val / max;
      if (ratio >= 0.75) return 4;
      if (ratio >= 0.45) return 3;
      if (ratio >= 0.2) return 2;
      return 1;
    };
  }
  return (val: number) => {
    if (!Number.isFinite(val) || val <= 0) return 0;
    if (val <= q1) return 1;
    if (val <= q2) return 2;
    if (val <= q3) return 3;
    return 4;
  };
}
