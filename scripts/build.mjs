import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sidecarDir = resolve(root, 'sidecars/context_panel');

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
    minify: process.env.NODE_ENV !== 'development',
    sourcemap: false,
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV || 'production'),
    },
  }),
  build({
    entryPoints: [resolve(root, 'src/client/styles/index.css')],
    outfile: resolve(sidecarDir, 'styles.css'),
    bundle: true,
    minify: process.env.NODE_ENV !== 'development',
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
]);

console.log('[agy-context] Build succeeded -> sidecars/context_panel/{main.mjs,app.js,styles.css}');
