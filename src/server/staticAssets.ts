import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const WATCHED_STATIC_FILES = ['index.html', 'styles.css', 'app.js'] as const;

export interface StaticAssetStore {
  read(file: string): string;
  version(): string;
  renderIndexHtml(): string;
}

export function createStaticAssetStore(dir: string): StaticAssetStore {
  const cache = new Map<string, { sig: string; content: string }>();

  const statSig = (file: string): string => {
    try {
      const st = statSync(join(dir, file), { bigint: true });
      return `${st.ino}:${st.mtimeNs}:${st.size}`;
    } catch {
      return '';
    }
  };

  const read = (file: string): string => {
    const sig = statSig(file);
    const hit = cache.get(file);
    if (hit && hit.sig === sig && sig !== '') return hit.content;
    const content = readFileSync(join(dir, file), 'utf-8');
    if (sig !== '') cache.set(file, { sig, content });
    return content;
  };

  const version = (): string => {
    const raw = WATCHED_STATIC_FILES.map((f) => statSig(f)).join('|');
    if (raw === '||') return '';
    return createHash('sha1').update(raw).digest('hex').slice(0, 12);
  };

  const renderIndexHtml = (): string => {
    const html = read('index.html');
    const ver = version();
    if (!ver) return html;
    const metaTag = `<meta name="agy-asset-version" content="${ver}">`;
    let out = html
      .replace('href="/styles.css"', `href="/styles.css?v=${ver}"`)
      .replace('src="/app.js"', `src="/app.js?v=${ver}"`);
    if (out.includes('</head>')) {
      out = out.replace('</head>', `  ${metaTag}\n</head>`);
    }
    return out;
  };

  return { read, version, renderIndexHtml };
}
