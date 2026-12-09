import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = resolve(process.env.AGY_PLUGIN_TARGET || join(homedir(), '.gemini', 'config', 'plugins', 'agy-context'));
if (target === root) {
  console.error('[sync-plugin] Refusing to sync onto the repository root itself.');
  process.exit(1);
}

const required = [
  'plugin.json',
  'hooks.json',
  'hooks/cache-guard.mjs',
  'assets/logo.svg',
  'sidecars/context_panel/sidecar.json',
  'sidecars/context_panel/package.json',
  'sidecars/context_panel/index.html',
  'sidecars/context_panel/main.mjs',
  'sidecars/context_panel/app.js',
  'sidecars/context_panel/styles.css',
];

for (const rel of required) {
  if (!existsSync(resolve(root, rel))) {
    console.error(`[sync-plugin] Missing required build artifact: ${rel}. Run "pnpm run build" first.`);
    process.exit(1);
  }
}

mkdirSync(join(target, 'assets'), { recursive: true });
mkdirSync(join(target, 'hooks'), { recursive: true });
mkdirSync(join(target, 'sidecars', 'context_panel'), { recursive: true });

// Remove legacy files / obsolete dist folder, charts.js, or temporary probe hook from target if present
for (const legacy of ['dist', 'parser.mjs', 'parser.test.mjs', 'charts.js']) {
  const lp = join(target, 'sidecars', 'context_panel', legacy);
  if (existsSync(lp)) rmSync(lp, { recursive: true, force: true });
}
const probeHook = join(target, 'hooks', 'probe.mjs');
if (existsSync(probeHook)) rmSync(probeHook, { force: true });

function atomicCopyFile(src, dest) {
  const tmp = `${dest}.tmp-${process.pid}`;
  cpSync(src, tmp);
  renameSync(tmp, dest);
}

for (const rel of required) {
  atomicCopyFile(resolve(root, rel), join(target, rel));
}
for (const doc of ['README.md', 'README.zh-CN.md', 'LICENSE']) {
  if (existsSync(resolve(root, doc))) {
    atomicCopyFile(resolve(root, doc), join(target, doc));
  }
}
const screenshotsDir = resolve(root, 'assets', 'screenshots');
if (existsSync(screenshotsDir)) {
  const targetShotsDir = join(target, 'assets', 'screenshots');
  mkdirSync(targetShotsDir, { recursive: true });
  const copiedShots = new Set();
  for (const file of readdirSync(screenshotsDir)) {
    if (file.endsWith('.png')) {
      copiedShots.add(file);
      atomicCopyFile(join(screenshotsDir, file), join(targetShotsDir, file));
    }
  }
  for (const existing of readdirSync(targetShotsDir)) {
    if (existing.endsWith('.png') && !copiedShots.has(existing)) {
      rmSync(join(targetShotsDir, existing), { force: true });
    }
  }
}

console.log(`[agy-context] Synced plugin bundle -> ${target}`);
