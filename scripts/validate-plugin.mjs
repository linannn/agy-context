import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2);
const extraFlags = [];
let target = '.';
for (const arg of rawArgs) {
  if (arg === '--' || arg === '--json' || arg === '--strict') continue;
  if (arg.startsWith('-')) extraFlags.push(arg);
  else if (target === '.') target = arg;
}
const isRepoRoot = resolve(root, target) === root;

const res = spawnSync('agy', ['plugin', 'validate', '--json', ...extraFlags, target], {
  cwd: root,
  encoding: 'utf-8',
});

if (res.error) {
  console.error(`[validate-plugin] Failed to execute agy CLI: ${res.error.message}`);
  process.exit(1);
}

const raw = (res.stdout || '').trim();
let report;
try {
  report = JSON.parse(raw);
} catch {
  console.error('[validate-plugin] Unexpected non-JSON output from `agy plugin validate --json`:');
  if (raw) console.error(raw);
  if (res.stderr) console.error(res.stderr.trim());
  process.exit(res.status || 1);
}

const findings = Array.isArray(report?.findings) ? report.findings : [];
const isExpectedRootAgentsWarning = (f) =>
  isRepoRoot &&
  f?.severity === 'warning' &&
  f?.file === 'AGENTS.md' &&
  typeof f?.message === 'string' &&
  f.message.includes('plugins load rules only from rules/');

const blocking = [];
let ignoredRootAgents = false;
for (const f of findings) {
  if (isExpectedRootAgentsWarning(f)) {
    ignoredRootAgents = true;
    continue;
  }
  if (f?.severity === 'error' || f?.severity === 'warning') {
    blocking.push(f);
  }
}

if (blocking.length > 0 || res.status !== 0 || Boolean(res.signal)) {
  for (const f of blocking) {
    console.error(`[${f.severity}] ${f.file || '(plugin)'}: ${f.message}`);
  }
  if (blocking.length === 0 && res.signal) {
    console.error(`[validate-plugin] agy CLI terminated by signal ${res.signal}`);
  } else if (blocking.length === 0 && res.stderr) {
    console.error(res.stderr.trim());
  }
  process.exit(1);
}

const note = ignoredRootAgents ? ' (ignored repo-dev root AGENTS.md warning)' : '';
console.log(`[agy-context] Plugin validation passed${note}`);
