import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  CommandRecord,
  FileOpRecord,
  LocalConfigRef,
  LocalConfigRule,
  RuleDetailResponse,
  RuleScope,
} from '../shared/types.ts';
import {
  estimateTextTokens,
  MAX_DISPLAY_BYTES,
  type ResolvedTranscriptPath,
  UUID_RE,
} from './transcriptIO.ts';

export const LOCAL_CONFIG_TTL_MS = 30_000;
const PROJECT_REGISTRY_MAX = 500;
const PROJECT_STRONG_MARKERS = ['.git', '.agent', '.gemini', 'AGENTS.md', 'GEMINI.md'];
const PROJECT_WEAK_MARKERS = [
  'package.json',
  'pyproject.toml',
  'go.mod',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
];
// Exclude URL path segments (e.g. https://host/home/...) and strip query/fragment tails,
// while still matching paths preceded by JSON-escaped whitespace (\n, \r, \t) in raw JSONL
const ABS_PATH_RE =
  /(?:(?<![A-Za-z0-9._:-])|(?<=(?<!\\)\\[nrt]))(?:\/Users\/|\/home\/|\/workspace\/|\/Volumes\/)[^\s"'`<>|\\\n\r\t,;:?&#)\]}]+/g;
const IS_DARWIN = process.platform === 'darwin';

const localConfigCache = new Map<string, { builtAt: number; data: LocalConfigRef }>();
const projectRegistry = new Map<string, { name: string; path: string; authoritative: boolean }>();
const convWorkspaceCache = new Map<string, { mtime: number; size: number; root: string }>();
let skillCatalogCache: { builtAt: number; data: Map<string, { name: string; description: string; path: string }> } = {
  builtAt: 0,
  data: new Map(),
};

export function getLocalSkillCatalog(): Map<string, { name: string; description: string; path: string }> {
  const now = Date.now();
  if (skillCatalogCache.builtAt > 0 && now - skillCatalogCache.builtAt < LOCAL_CONFIG_TTL_MS) {
    return skillCatalogCache.data;
  }
  const catalog = new Map<string, { name: string; description: string; path: string }>();
  const home = homedir();
  const dirs = [
    join(home, '.gemini', 'config', 'skills'),
    join(home, '.gemini', 'antigravity', 'builtin', 'skills'),
  ];

  for (const base of dirs) {
    const baseReal = resolveRealDir(base);
    if (!baseReal) continue;
    let names: string[] = [];
    try {
      names = readdirSync(baseReal);
    } catch {
      continue;
    }
    for (const dir of names) {
      const p = join(base, dir, 'SKILL.md');
      let fd: number | undefined;
      try {
        const real = realpathSync(p);
        if (!isPathWithinRoot(real, baseReal) || !real.toLowerCase().endsWith('.md')) continue;
        const st = statSync(real);
        if (!st.isFile() || st.size <= 0) continue;
        const readLen = Math.min(st.size, 4096);
        fd = openSync(real, 'r');
        const buf = Buffer.allocUnsafe(readLen);
        const bytesRead = readSync(fd, buf, 0, readLen, 0);
        const text = buf.subarray(0, bytesRead).toString('utf-8').slice(0, 2048);
        const nameMatch = /^name:\s*(.+)$/m.exec(text);
        const descMatch = /^description:\s*(?:>-\s*\n\s*)?(.+)$/m.exec(text);
        const name = (nameMatch?.[1] || dir).trim().replace(/^['"]|['"]$/g, '');
        const description = (descMatch?.[1] || '').trim().replace(/^['"]|['"]$/g, '');
        if (!catalog.has(name)) {
          catalog.set(name, { name, description, path: p });
        }
        if (!catalog.has(dir)) {
          catalog.set(dir, { name, description, path: p });
        }
      } catch {
        // ignore missing SKILL.md
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            // ignore
          }
        }
      }
    }
  }
  skillCatalogCache = { builtAt: now, data: catalog };
  return catalog;
}

function isUnderDir(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function isExcludedWorkspacePath(startDir: string, home: string, geminiDir: string): boolean {
  if (
    !startDir ||
    startDir === home ||
    isUnderDir(startDir, geminiDir) ||
    isUnderDir(startDir, '/tmp') ||
    isUnderDir(startDir, '/private/tmp') ||
    isUnderDir(startDir, '/var')
  ) {
    return true;
  }
  // On macOS, /home and /net are autofs mountpoints; probing non-existent entries stalls in automountd (~17ms/syscall)
  if (IS_DARWIN && !isUnderDir(home, '/home') && (isUnderDir(startDir, '/home') || isUnderDir(startDir, '/net'))) {
    return true;
  }
  return false;
}

export function projectNameFromWorkspaceRoot(rootPath: string): string {
  const clean = rootPath.replace(/\/+$/, '');
  if (!clean) return '';
  const home = homedir().replace(/\/+$/, '');
  const segs = clean.split('/');
  const wtIdx = segs.findIndex((s, idx) => idx > 1 && (s === '.worktrees' || s === 'worktrees'));
  if (wtIdx > 1) {
    const repoPath = segs.slice(0, wtIdx).join('/');
    if (repoPath && repoPath !== home) {
      const repo = segs[wtIdx - 1];
      if (repo) return repo;
    }
  }
  return basename(clean) || clean;
}

export function registerProjectName(
  projectId: string | undefined,
  workspaceRoot: string | undefined,
  authoritative = false,
): void {
  if (!projectId || !workspaceRoot) return;
  const name = projectNameFromWorkspaceRoot(workspaceRoot);
  if (!name) return;
  const prev = projectRegistry.get(projectId);
  if (!prev || (authoritative && !prev.authoritative)) {
    projectRegistry.delete(projectId);
    projectRegistry.set(projectId, { name, path: workspaceRoot, authoritative });
    if (projectRegistry.size > PROJECT_REGISTRY_MAX) {
      const oldest = projectRegistry.keys().next().value;
      if (oldest !== undefined) projectRegistry.delete(oldest);
    }
  }
}

export function resolveProjectDisplay(
  projectId?: string,
  workspaceRoot?: string,
  authoritative = false,
): { id: string; name: string; path?: string } {
  const pid = (projectId || '').trim();
  const root = (workspaceRoot || '').trim();
  if (root) {
    const name = projectNameFromWorkspaceRoot(root);
    if (pid) registerProjectName(pid, root, authoritative);
    if (name) return { id: pid || root, name, path: root };
  }
  if (pid) {
    const hit = projectRegistry.get(pid);
    if (hit) return { id: pid, name: hit.name, path: hit.path };
    if (!UUID_RE.test(pid)) return { id: pid, name: pid };
  }
  return { id: '__unlinked__', name: '未关联工作区' };
}

function inferWorkspaceRootsFromPaths(candidates: readonly string[]): string[] {
  const home = homedir().replace(/\/+$/, '');
  const geminiDir = join(home, '.gemini');
  const strongScore = new Map<string, number>();
  const weakScore = new Map<string, number>();
  const dirState = new Map<string, 'strong' | 'weak' | 'none' | 'missing'>();

  const probeDir = (dir: string): 'strong' | 'weak' | 'none' | 'missing' => {
    const hit = dirState.get(dir);
    if (hit !== undefined) return hit;
    try {
      if (!statSync(dir).isDirectory()) {
        dirState.set(dir, 'none');
        return 'none';
      }
    } catch {
      dirState.set(dir, 'missing');
      return 'missing';
    }
    if (PROJECT_STRONG_MARKERS.some((m) => existsSync(join(dir, m)))) {
      dirState.set(dir, 'strong');
      return 'strong';
    }
    if (PROJECT_WEAK_MARKERS.some((m) => existsSync(join(dir, m)))) {
      dirState.set(dir, 'weak');
      return 'weak';
    }
    dirState.set(dir, 'none');
    return 'none';
  };

  for (const rawDir of candidates) {
    const startDir = rawDir.replace(/\/+$/, '');
    if (isExcludedWorkspacePath(startDir, home, geminiDir)) continue;
    let cur = startDir;
    let foundStrong = false;
    let firstWeak = '';
    for (let depth = 0; depth < 10; depth++) {
      if (!cur || cur === '/' || cur === home || isExcludedWorkspacePath(cur, home, geminiDir)) break;
      const st = probeDir(cur);
      if (st === 'strong') {
        strongScore.set(cur, (strongScore.get(cur) || 0) + 1);
        foundStrong = true;
        break;
      }
      if (!firstWeak && st === 'weak') {
        firstWeak = cur;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (!foundStrong && firstWeak) {
      weakScore.set(firstWeak, (weakScore.get(firstWeak) || 0) + 1);
    }
  }

  const chosen = strongScore.size > 0 ? strongScore : weakScore;
  return [...chosen.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([root]) => root);
}

export function inferWorkspaceRoots(fileOps: readonly FileOpRecord[], commands: readonly CommandRecord[]): string[] {
  const candidates: string[] = [];
  for (const op of fileOps) {
    if (op.path && isAbsolute(op.path)) candidates.push(dirname(op.path));
  }
  for (const cmd of commands) {
    if (cmd.cwd && isAbsolute(cmd.cwd)) candidates.push(cmd.cwd);
  }
  return inferWorkspaceRootsFromPaths(candidates);
}

export function peekWorkspaceRootFromResolved(
  convId: string,
  resolved: ResolvedTranscriptPath,
  parsedRoot?: string,
): string {
  if (parsedRoot) {
    convWorkspaceCache.set(convId, { mtime: resolved.stat.mtime, size: resolved.stat.size, root: parsedRoot });
    if (convWorkspaceCache.size > 300) {
      const first = convWorkspaceCache.keys().next().value;
      if (first !== undefined) convWorkspaceCache.delete(first);
    }
    return parsedRoot;
  }

  const cached = convWorkspaceCache.get(convId);
  if (cached && cached.mtime === resolved.stat.mtime && cached.size === resolved.stat.size) {
    return cached.root;
  }

  let fd: number | undefined;
  try {
    fd = openSync(resolved.path, 'r');
    const maxBytes = Math.min(resolved.stat.size, 256 * 1024);
    if (maxBytes <= 0) return '';
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    const text = buf.subarray(0, bytesRead).toString('utf-8');
    const matches = text.match(ABS_PATH_RE);
    const home = homedir().replace(/\/+$/, '');
    const geminiDir = join(home, '.gemini');
    const candidates: string[] = [];
    const seen = new Set<string>();
    if (matches) {
      for (let i = 0; i < matches.length && candidates.length < 60; i++) {
        const cleaned = matches[i].replace(/[.,;:]+$/, '');
        if (!cleaned || isExcludedWorkspacePath(cleaned, home, geminiDir) || seen.has(cleaned)) continue;
        seen.add(cleaned);
        candidates.push(cleaned);
      }
    }
    const root = inferWorkspaceRootsFromPaths(candidates)[0] || '';
    convWorkspaceCache.set(convId, { mtime: resolved.stat.mtime, size: resolved.stat.size, root });
    if (convWorkspaceCache.size > 300) {
      const first = convWorkspaceCache.keys().next().value;
      if (first !== undefined) convWorkspaceCache.delete(first);
    }
    return root;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function resolveRealDir(dir: string): string | null {
  try {
    const real = realpathSync(dir);
    return statSync(real).isDirectory() ? real.replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

function isPathWithinRoot(realTarget: string, allowedRootReal: string | null): boolean {
  if (!allowedRootReal) return false;
  return realTarget === allowedRootReal || realTarget.startsWith(`${allowedRootReal}/`);
}

export function getLocalConfigRef(workspaceRoots: readonly string[] = [], force = false): LocalConfigRef {
  const cleanRoots = [...new Set(workspaceRoots.filter((r) => r && isAbsolute(r)))].sort();
  const cacheKey = cleanRoots.join('|');
  const now = Date.now();
  const cached = localConfigCache.get(cacheKey);
  if (!force && cached && now - cached.builtAt < LOCAL_CONFIG_TTL_MS) {
    return cached.data;
  }

  const home = homedir();
  const geminiReal = resolveRealDir(join(home, '.gemini'));
  const ruleFiles: LocalConfigRule[] = [];
  const skillFiles: LocalConfigRule[] = [];
  const seenRealPaths = new Set<string>();

  const readStatEst = (
    p: string,
    scope: RuleScope,
    allowedRootReal: string | null,
    label?: string,
  ): LocalConfigRule | null => {
    if (!allowedRootReal) return null;
    try {
      const real = realpathSync(p);
      if (!isPathWithinRoot(real, allowedRootReal) || !real.toLowerCase().endsWith('.md')) return null;
      const st = statSync(real);
      if (!st.isFile()) return null;
      if (seenRealPaths.has(real)) return null;
      seenRealPaths.add(real);
      const text = st.size <= MAX_DISPLAY_BYTES ? readFileSync(real, 'utf-8') : '';
      const estTokens = text ? estimateTextTokens(text) : Math.ceil(st.size / 4);
      let uri: string | null = null;
      try {
        uri = pathToFileURL(real).href;
      } catch {
        uri = null;
      }
      return { path: p, label: label || basename(p), bytes: st.size, estTokens, scope, uri };
    } catch {
      return null;
    }
  };

  for (const p of [join(home, '.gemini', 'GEMINI.md'), join(home, '.gemini', 'AGENTS.md')]) {
    const info = readStatEst(p, 'global', geminiReal, basename(p));
    if (info) ruleFiles.push(info);
  }

  const globalRulesDir = join(home, '.gemini', 'config', 'rules');
  try {
    for (const name of readdirSync(globalRulesDir)) {
      if (!name.toLowerCase().endsWith('.md')) continue;
      const info = readStatEst(join(globalRulesDir, name), 'global', geminiReal, name);
      if (info) ruleFiles.push(info);
    }
  } catch {
    // ignore
  }

  const globalPluginsDir = join(home, '.gemini', 'config', 'plugins');
  try {
    for (const dir of readdirSync(globalPluginsDir)) {
      const pDir = join(globalPluginsDir, dir);
      const pDirReal = resolveRealDir(pDir);
      if (!pDirReal) continue;
      try {
        const pj = JSON.parse(readFileSync(join(pDirReal, 'plugin.json'), 'utf-8')) as { disabled?: boolean };
        if (pj?.disabled === true) continue;
      } catch {
        // ignore
      }
      const rDir = join(pDir, 'rules');
      try {
        for (const name of readdirSync(rDir)) {
          if (!name.toLowerCase().endsWith('.md')) continue;
          const info = readStatEst(join(rDir, name), 'plugin', pDirReal, `${dir}/rules/${name}`);
          if (info) ruleFiles.push(info);
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }

  for (const ws of cleanRoots) {
    const wsReal = resolveRealDir(ws);
    if (!wsReal) continue;
    const wsName = basename(ws) || ws;
    for (const fname of ['AGENTS.md', 'GEMINI.md']) {
      const info = readStatEst(join(ws, fname), 'workspace', wsReal, `${wsName}/${fname}`);
      if (info) ruleFiles.push(info);
    }
    for (const sub of [join(ws, '.agent', 'rules'), join(ws, '.gemini', 'rules')]) {
      try {
        for (const name of readdirSync(sub)) {
          if (!name.toLowerCase().endsWith('.md')) continue;
          const info = readStatEst(join(sub, name), 'workspace', wsReal, `${wsName}/${name}`);
          if (info) ruleFiles.push(info);
        }
      } catch {
        // ignore
      }
    }
  }

  const globalSkillsDir = join(home, '.gemini', 'config', 'skills');
  try {
    for (const name of readdirSync(globalSkillsDir)) {
      const info = readStatEst(join(globalSkillsDir, name, 'SKILL.md'), 'global', geminiReal, name);
      if (info) skillFiles.push(info);
    }
  } catch {
    // ignore
  }

  ruleFiles.sort((a, b) => b.estTokens - a.estTokens || a.label.localeCompare(b.label));

  const data: LocalConfigRef = {
    ruleCount: ruleFiles.length,
    rulesEstTokens: ruleFiles.reduce((acc, f) => acc + f.estTokens, 0),
    skillCount: skillFiles.length,
    skillsEstTokens: skillFiles.reduce((acc, f) => acc + f.estTokens, 0),
    rules: ruleFiles.slice(0, 40),
    workspaceRoots: cleanRoots,
  };
  localConfigCache.set(cacheKey, { builtAt: now, data });
  if (localConfigCache.size > 16) {
    const first = localConfigCache.keys().next().value;
    if (first !== undefined) localConfigCache.delete(first);
  }
  return data;
}

export function loadRuleDetail(
  rulePath: string,
  workspaceRoots: readonly string[] = [],
): RuleDetailResponse | null {
  if (!rulePath || !isAbsolute(rulePath)) return null;
  let targetReal: string;
  try {
    targetReal = realpathSync(rulePath);
  } catch {
    return null;
  }
  if (!targetReal.toLowerCase().endsWith('.md')) return null;

  // Strict allowlist + realpath containment: only read files discovered by getLocalConfigRef within allowed roots
  const ref = getLocalConfigRef(workspaceRoots);
  const matched = ref.rules.find((r) => {
    try {
      return realpathSync(r.path) === targetReal;
    } catch {
      return false;
    }
  });
  if (!matched) return null;

  // Defense-in-depth containment check scoped strictly to matched.scope (prevents cross-scope/cross-plugin symlink swaps)
  const home = homedir();
  const allowedRoots: string[] = [];
  if (matched.scope === 'global') {
    const geminiReal = resolveRealDir(join(home, '.gemini'));
    if (geminiReal) allowedRoots.push(geminiReal);
  } else if (matched.scope === 'plugin') {
    const globalPluginsDir = join(home, '.gemini', 'config', 'plugins');
    const ownerDirName = matched.label.split('/')[0];
    if (ownerDirName && ownerDirName !== '.' && ownerDirName !== '..' && !ownerDirName.includes('/')) {
      const ownerPath = join(globalPluginsDir, ownerDirName);
      if (isUnderDir(matched.path, ownerPath)) {
        const pReal = resolveRealDir(ownerPath);
        if (pReal) {
          let disabled = false;
          try {
            const pj = JSON.parse(readFileSync(join(pReal, 'plugin.json'), 'utf-8')) as { disabled?: boolean };
            disabled = pj?.disabled === true;
          } catch {
            // ignore missing/malformed plugin.json
          }
          if (!disabled) allowedRoots.push(pReal);
        }
      }
    }
  } else {
    for (const ws of workspaceRoots) {
      if (ws && isAbsolute(ws)) {
        const wsReal = resolveRealDir(ws);
        if (wsReal) allowedRoots.push(wsReal);
      }
    }
  }
  if (!allowedRoots.some((root) => isPathWithinRoot(targetReal, root))) {
    return null;
  }

  try {
    const st = statSync(targetReal);
    if (!st.isFile()) return null;
    const truncatedDisplay = st.size > MAX_DISPLAY_BYTES;
    const fd = openSync(targetReal, 'r');
    let content = '';
    try {
      const len = Math.min(st.size, MAX_DISPLAY_BYTES);
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = readSync(fd, buf, 0, len, 0);
      content = buf.toString('utf-8', 0, bytesRead);
    } finally {
      closeSync(fd);
    }
    return {
      found: true,
      path: matched.path,
      label: matched.label,
      scope: matched.scope,
      uri: matched.uri,
      bytes: st.size,
      estTokens: matched.estTokens,
      content,
      truncatedDisplay,
    };
  } catch {
    return null;
  }
}
