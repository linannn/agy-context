export function fmtNum(n: number | undefined | null): string {
  return Math.round(Number(n || 0)).toLocaleString('en-US');
}

function trimZeros(s: string): string {
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
}

export function fmtCompact(n: number | undefined | null): string {
  const v = Number(n || 0);
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}${trimZeros((abs / 1_000_000).toFixed(2))}M`;
  if (abs >= 100_000) return `${sign}${Math.round(abs / 1_000)}k`;
  if (abs >= 1_000) return `${sign}${trimZeros((abs / 1_000).toFixed(1))}k`;
  return `${sign}${Math.round(abs)}`;
}

export function fmtSigned(n: number): string {
  if (n > 0) return `+${fmtCompact(n)}`;
  if (n < 0) return fmtCompact(n);
  return '0';
}

export function fmtPct(p: number | undefined | null, digits = 1): string {
  const v = Number(p || 0);
  if (!Number.isFinite(v)) return '0%';
  if (v > 0 && v < 0.1) return '<0.1%';
  return `${v.toFixed(digits)}%`;
}

export function fmtDuration(ms: number | undefined | null): string {
  const v = Math.max(0, Math.round(Number(ms || 0)));
  if (v < 1000) return `${v}ms`;
  const s = v / 1000;
  if (s < 60) {
    const rounded = Math.round(s);
    if (rounded >= 60) return '1m';
    return s < 10 ? `${s.toFixed(1)}s` : `${rounded}s`;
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

export function fmtRelativeTime(ts: number, locale: 'zh' | 'en' = 'zh'): string {
  if (!ts) return '';
  const diff = Math.max(0, Date.now() - ts);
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
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function initialsOf(name: string): string {
  const clean = (name || '?').trim();
  const parts = clean.split(/[\s\-_/]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}
