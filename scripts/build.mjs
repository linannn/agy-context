import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sidecarDir = resolve(root, 'sidecars/context_panel');
const hooksDir = resolve(root, 'hooks');
const isDev = process.argv.includes('--dev');

// Clean legacy dist/ dir & obsolete charts.js inside sidecar folder so assets stay tidy
rmSync(resolve(sidecarDir, 'dist'), { recursive: true, force: true });
rmSync(resolve(sidecarDir, 'charts.js'), { force: true });

await Promise.all([
  build({
    entryPoints: [resolve(root, 'src/client/main.tsx')],
    outfile: resolve(sidecarDir, 'app.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['chrome114', 'safari16'],
    jsx: 'automatic',
    minify: !isDev,
    sourcemap: false,
    define: {
      'process.env.NODE_ENV': JSON.stringify(isDev ? 'development' : 'production'),
    },
  }),
  build({
    entryPoints: [resolve(root, 'src/client/styles/index.css')],
    outfile: resolve(sidecarDir, 'styles.css'),
    bundle: true,
    minify: !isDev,
    sourcemap: false,
  }),
  build({
    entryPoints: [resolve(root, 'src/server/main.ts')],
    outfile: resolve(sidecarDir, 'main.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    external: ['sidecar_sdk', 'node:*'],
    minify: false,
    sourcemap: false,
  }),
  build({
    entryPoints: [resolve(root, 'src/hook/cacheGuard.ts')],
    outfile: resolve(hooksDir, 'cache-guard.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    external: ['node:*'],
    minify: false,
    sourcemap: false,
  }),
]);

console.log('[agy-context] Build succeeded -> sidecars/context_panel/{main.mjs,app.js,styles.css}, hooks/cache-guard.mjs');
