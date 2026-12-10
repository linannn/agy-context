import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  CommandRecord,
  FileOpRecord,
  LocalConfigRef,
  LocalConfigRule,
  RuleDetailResponse,
  RuleScope,
} from '../shared/types.ts';
import { estimateTextTokens, MAX_DISPLAY_BYTES, UUID_RE } from '../shared/modelUtils.ts';
import type { ResolvedTranscriptPath } from './transcript/index.ts';

export const LOCAL_CONFIG_TTL_MS = 30_000;
export const HOST_RULE_MAX_INLINE_BYTES = 24_000;
export const HOST_RULES_AGGREGATE_BUDGET_TOKENS = 20_000;
const PROJECT_REGISTRY_MAX = 500;
const REPO_ROOT_MARKERS = ['.git'];
const CONFIG_ROOT_MARKERS = ['.agent', '.gemini', 'AGENTS.md', 'GEMINI.md'];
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

function isDirectorySafe(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

const MAX_GIT_POINTER_BYTES = 4096;

function readSmallTextFile(p: string): string | null {
  try {
    const st = statSync(p);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_GIT_POINTER_BYTES) return null;
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

function resolveGitFileProjectRoot(root: string, home: string): string | null {
  const dotGitText = readSmallTextFile(join(root, '.git'));
  if (!dotGitText) return null;
  const match = dotGitText.match(/^\s*gitdir:\s*(.+?)\s*$/m);
  if (!match?.[1]) return null;
  const gitDir = resolve(root, match[1]);
  // Linked git worktrees always record `commondir` (submodules do not), preventing false merges.
  const commonRaw = readSmallTextFile(join(gitDir, 'commondir'))?.trim();
  if (commonRaw) {
    const commonDir = resolve(gitDir, commonRaw).replace(/\/+$/, '');
    if (basename(commonDir) === '.git' && isDirectorySafe(commonDir)) {
      const mainRepo = dirname(commonDir).replace(/\/+$/, '');
      if (mainRepo && mainRepo !== home && isDirectorySafe(mainRepo)) return mainRepo;
    }
  }
  // An existing gitdir without a main-repo `.git` commondir (e.g. a submodule inside `.worktrees`)
  // owns independent Git metadata and must not fall through to ancestor `.worktrees` path folding.
  return isDirectorySafe(gitDir) ? root : null;
}

export function canonicalProjectPathFromWorkspaceRoot(rootPath: string): string {
  const clean = rootPath.replace(/\/+$/, '');
  if (!clean) return '';
  // An existing standalone git repo has a `.git` directory; real git worktrees use a `.git` file.
  if (isDirectorySafe(join(clean, '.git'))) return clean;
  const home = homedir().replace(/\/+$/, '');
  const gitFileRoot = resolveGitFileProjectRoot(clean, home);
  if (gitFileRoot) return gitFileRoot;
  const segs = clean.split('/');
  for (let wtIdx = segs.length - 2; wtIdx > 1; wtIdx--) {
    const seg = segs[wtIdx];
    if (seg !== '.worktrees' && seg !== 'worktrees') continue;
    const repoPath = segs.slice(0, wtIdx).join('/');
    if (!repoPath || repoPath === home || !segs[wtIdx - 1]) continue;
    if (existsSync(repoPath)) {
      if (!existsSync(join(repoPath, '.git'))) continue;
    } else if (seg !== '.worktrees') {
      continue;
    }
    return repoPath;
  }
  return clean;
}

export function projectNameFromWorkspaceRoot(rootPath: string): string {
  const canon = canonicalProjectPathFromWorkspaceRoot(rootPath);
  if (!canon) return '';
  return basename(canon) || canon;
}

const MAX_DIR_ASCEND_DEPTH = 24;

export function registerProjectName(
  projectId: string | undefined,
  workspaceRoot: string | undefined,
  authoritative = false,
): void {
  if (!projectId || !workspaceRoot) return;
  const canon = canonicalProjectPathFromWorkspaceRoot(workspaceRoot);
  const name = canon ? basename(canon) || canon : '';
  if (!name) return;
  const prev = projectRegistry.get(projectId);
  const promotesToAncestorRoot =
    Boolean(prev?.path) && prev!.path !== canon && isUnderDir(prev!.path, canon);
  if (!prev || promotesToAncestorRoot || (authoritative && !prev.authoritative)) {
    projectRegistry.delete(projectId);
    projectRegistry.set(projectId, { name, path: canon, authoritative: authoritative || Boolean(prev?.authoritative) });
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
    const canon = canonicalProjectPathFromWorkspaceRoot(root);
    const name = canon ? basename(canon) || canon : '';
    if (pid) registerProjectName(pid, canon || root, authoritative);
    if (name) return { id: pid || canon || root, name, path: canon || root };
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
  const repoScore = new Map<string, number>();
  const configScore = new Map<string, number>();
  const weakScore = new Map<string, number>();
  const dirState = new Map<string, 'repo' | 'config' | 'weak' | 'none' | 'missing'>();

  const probeDir = (dir: string): 'repo' | 'config' | 'weak' | 'none' | 'missing' => {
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
    if (REPO_ROOT_MARKERS.some((m) => existsSync(join(dir, m)))) {
      dirState.set(dir, 'repo');
      return 'repo';
    }
    if (CONFIG_ROOT_MARKERS.some((m) => existsSync(join(dir, m)))) {
      dirState.set(dir, 'config');
      return 'config';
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
    let foundRepo = false;
    let firstConfig = '';
    let firstWeak = '';
    for (let depth = 0; depth < MAX_DIR_ASCEND_DEPTH; depth++) {
      if (!cur || cur === '/' || cur === home || isExcludedWorkspacePath(cur, home, geminiDir)) break;
      const st = probeDir(cur);
      if (st === 'repo') {
        repoScore.set(cur, (repoScore.get(cur) || 0) + 1);
        foundRepo = true;
        break;
      }
      if (!firstConfig && st === 'config') {
        firstConfig = cur;
      }
      if (!firstWeak && st === 'weak') {
        firstWeak = cur;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (!foundRepo) {
      if (firstConfig) {
        configScore.set(firstConfig, (configScore.get(firstConfig) || 0) + 1);
      } else if (firstWeak) {
        weakScore.set(firstWeak, (weakScore.get(firstWeak) || 0) + 1);
      }
    }
  }

  const chosen = repoScore.size > 0 ? repoScore : configScore.size > 0 ? configScore : weakScore;
  return [...chosen.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([root]) => root);
}

function resolveFileOpDir(op: FileOpRecord, home: string, geminiDir: string): string {
  if (op.kind === 'search') {
    const norm = op.path.replace(/\/+$/, '');
    if (!isExcludedWorkspacePath(norm, home, geminiDir)) {
      try {
        if (statSync(op.path).isDirectory()) return op.path;
      } catch {
        // fall through to dirname
      }
    }
  }
  return dirname(op.path);
}

export function collectWorkspaceDirs(fileOps: readonly FileOpRecord[], commands: readonly CommandRecord[]): string[] {
  const home = homedir().replace(/\/+$/, '');
  const geminiDir = join(home, '.gemini');
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (dir: string | undefined): void => {
    if (!dir || !isAbsolute(dir)) return;
    const norm = dir.replace(/\/+$/, '') || '/';
    if (isExcludedWorkspacePath(norm, home, geminiDir)) return;
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  // Prioritize active-window newest ops first so long sessions never drop recent monorepo subdirs
  for (const activeOnly of [true, false]) {
    for (let i = fileOps.length - 1; i >= 0 && out.length < 60; i--) {
      const op = fileOps[i];
      if (Boolean(op.inActiveWindow) !== activeOnly) continue;
      if (op.path && isAbsolute(op.path)) push(resolveFileOpDir(op, home, geminiDir));
    }
    for (let i = commands.length - 1; i >= 0 && out.length < 60; i--) {
      const cmd = commands[i];
      if (Boolean(cmd.inActiveWindow) !== activeOnly) continue;
      if (cmd.cwd && isAbsolute(cmd.cwd)) push(cmd.cwd);
    }
  }
  return out;
}

export function inferWorkspaceRoots(fileOps: readonly FileOpRecord[], commands: readonly CommandRecord[]): string[] {
  const home = homedir().replace(/\/+$/, '');
  const geminiDir = join(home, '.gemini');
  const candidates: string[] = [];
  for (const op of fileOps) {
    if (op.path && isAbsolute(op.path)) candidates.push(resolveFileOpDir(op, home, geminiDir));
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

function readCappedInlineText(realPath: string, fileSize: number, maxBytes: number): string {
  if (fileSize <= 0 || maxBytes <= 0) return '';
  const readLen = Math.min(fileSize, maxBytes);
  let fd: number | undefined;
  try {
    fd = openSync(realPath, 'r');
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = readSync(fd, buf, 0, readLen, 0);
    let slice = buf.subarray(0, bytesRead);
    if (fileSize > maxBytes) {
      // Match Antigravity host rule truncation: cap at maxBytes and trim to last newline boundary
      const lastNl = slice.lastIndexOf(0x0a);
      if (lastNl > 0) slice = slice.subarray(0, lastNl + 1);
    }
    return slice.toString('utf-8');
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

function readUserPluginEnabledMap(home: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  try {
    const raw = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'config.json'), 'utf-8')) as {
      plugins?: unknown;
    };
    if (!raw?.plugins || typeof raw.plugins !== 'object' || Array.isArray(raw.plugins)) return out;
    for (const [dirName, entry] of Object.entries(raw.plugins as Record<string, unknown>)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const enabled = (entry as { enabled?: unknown }).enabled;
        if (typeof enabled === 'boolean') out.set(dirName, enabled);
      }
    }
  } catch {
    // missing or malformed config.json -> fall back to plugin.json defaults
  }
  return out;
}

function isPluginEnabled(
  dirName: string,
  pDirReal: string,
  userPluginEnabled: ReadonlyMap<string, boolean>,
): boolean {
  const override = userPluginEnabled.get(dirName);
  if (override !== undefined) return override;
  try {
    const pj = JSON.parse(readFileSync(join(pDirReal, 'plugin.json'), 'utf-8')) as { disabled?: boolean };
    return pj?.disabled !== true;
  } catch {
    return true;
  }
}

export function getLocalConfigRef(
  workspaceRoots: readonly string[] = [],
  force = false,
  activeDirs: readonly string[] = [],
  cacheResult = true,
): LocalConfigRef {
  const cleanRoots = [...new Set(workspaceRoots.filter((r) => r && isAbsolute(r)).map((r) => r.replace(/\/+$/, '') || '/'))].sort();
  const cleanActiveDirs = [...new Set(activeDirs.filter((d) => d && isAbsolute(d)).map((d) => d.replace(/\/+$/, '') || '/'))].sort();
  const cacheKey = `${cleanRoots.join('|')}::${cleanActiveDirs.join('|')}`;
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
    capInlineBytes?: number,
  ): LocalConfigRule | null => {
    if (!allowedRootReal) return null;
    try {
      const real = realpathSync(p);
      if (!isPathWithinRoot(real, allowedRootReal) || !real.toLowerCase().endsWith('.md')) return null;
      const st = statSync(real);
      if (!st.isFile()) return null;
      if (seenRealPaths.has(real)) return null;
      seenRealPaths.add(real);
      let estTokens: number;
      if (capInlineBytes && capInlineBytes > 0) {
        const text = readCappedInlineText(real, st.size, capInlineBytes);
        estTokens = text ? estimateTextTokens(text) : Math.ceil(Math.min(st.size, capInlineBytes) / 4);
      } else {
        const text = st.size <= MAX_DISPLAY_BYTES ? readFileSync(real, 'utf-8') : '';
        estTokens = text ? estimateTextTokens(text) : Math.ceil(st.size / 4);
      }
      let uri: string | null = null;
      try {
        uri = pathToFileURL(real).href;
      } catch {
        uri = null;
      }
      return { path: p, label: label || basename(p), bytes: st.size, estTokens, mtimeMs: st.mtimeMs, scope, uri };
    } catch {
      return null;
    }
  };

  for (const p of [join(home, '.gemini', 'GEMINI.md'), join(home, '.gemini', 'AGENTS.md')]) {
    const info = readStatEst(p, 'global', geminiReal, basename(p), HOST_RULE_MAX_INLINE_BYTES);
    if (info) ruleFiles.push(info);
  }

  const globalRulesDir = join(home, '.gemini', 'config', 'rules');
  try {
    for (const name of readdirSync(globalRulesDir)) {
      if (!name.toLowerCase().endsWith('.md')) continue;
      const info = readStatEst(join(globalRulesDir, name), 'global', geminiReal, name, HOST_RULE_MAX_INLINE_BYTES);
      if (info) ruleFiles.push(info);
    }
  } catch {
    // ignore
  }

  const globalPluginsDir = join(home, '.gemini', 'config', 'plugins');
  const userPluginEnabled = readUserPluginEnabledMap(home);
  try {
    for (const dir of readdirSync(globalPluginsDir)) {
      const pDir = join(globalPluginsDir, dir);
      const pDirReal = resolveRealDir(pDir);
      if (!pDirReal) continue;
      if (!isPluginEnabled(dir, pDirReal, userPluginEnabled)) continue;
      const rDir = join(pDir, 'rules');
      try {
        for (const name of readdirSync(rDir)) {
          if (!name.toLowerCase().endsWith('.md')) continue;
          const info = readStatEst(join(rDir, name), 'plugin', pDirReal, `${dir}/rules/${name}`, HOST_RULE_MAX_INLINE_BYTES);
          if (info) ruleFiles.push(info);
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }

  const scanWorkspaceRuleDir = (dirPath: string, wsReal: string, labelPrefix: string): void => {
    for (const fname of ['AGENTS.md', 'GEMINI.md']) {
      const info = readStatEst(join(dirPath, fname), 'workspace', wsReal, `${labelPrefix}/${fname}`, HOST_RULE_MAX_INLINE_BYTES);
      if (info) ruleFiles.push(info);
    }
    for (const sub of [join(dirPath, '.agent', 'rules'), join(dirPath, '.gemini', 'rules')]) {
      try {
        for (const name of readdirSync(sub)) {
          if (!name.toLowerCase().endsWith('.md')) continue;
          const info = readStatEst(join(sub, name), 'workspace', wsReal, `${labelPrefix}/${name}`, HOST_RULE_MAX_INLINE_BYTES);
          if (info) ruleFiles.push(info);
        }
      } catch {
        // ignore
      }
    }
  };

  for (const ws of cleanRoots) {
    const wsReal = resolveRealDir(ws);
    if (!wsReal) continue;
    const wsName = basename(ws) || ws;
    scanWorkspaceRuleDir(ws, wsReal, wsName);

    // Also discover directory-scoped rules along activeDirs -> workspace root (matching host hierarchical rule loading)
    const scannedSubDirs = new Set<string>([wsReal]);
    for (const activeDir of cleanActiveDirs) {
      let curReal = resolveRealDir(activeDir);
      let depth = 0;
      while (curReal && depth < MAX_DIR_ASCEND_DEPTH && curReal !== wsReal && isPathWithinRoot(curReal, wsReal)) {
        if (!scannedSubDirs.has(curReal)) {
          scannedSubDirs.add(curReal);
          const relDir = relative(wsReal, curReal).replace(/\\/g, '/');
          const labelPrefix = relDir ? `${wsName}/${relDir}` : wsName;
          scanWorkspaceRuleDir(curReal, wsReal, labelPrefix);
        }
        const parent = dirname(curReal);
        if (parent === curReal) break;
        curReal = parent;
        depth++;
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

  const rawRulesEstTokens = ruleFiles.reduce((acc, f) => acc + f.estTokens, 0);
  const data: LocalConfigRef = {
    ruleCount: ruleFiles.length,
    rulesEstTokens: Math.min(rawRulesEstTokens, HOST_RULES_AGGREGATE_BUDGET_TOKENS),
    skillCount: skillFiles.length,
    skillsEstTokens: skillFiles.reduce((acc, f) => acc + f.estTokens, 0),
    rules: ruleFiles.slice(0, 40),
    workspaceRoots: cleanRoots,
  };
  if (cacheResult) {
    localConfigCache.set(cacheKey, { builtAt: now, data });
    if (localConfigCache.size > 16) {
      const first = localConfigCache.keys().next().value;
      if (first !== undefined) localConfigCache.delete(first);
    }
  }
  return data;
}

export function loadRuleDetail(
  rulePath: string,
  workspaceRoots: readonly string[] = [],
  activeDirs: readonly string[] = [],
): RuleDetailResponse | null {
  if (!rulePath || !isAbsolute(rulePath)) return null;
  let targetReal: string;
  try {
    targetReal = realpathSync(rulePath);
  } catch {
    return null;
  }
  if (!targetReal.toLowerCase().endsWith('.md')) return null;

  // Strict allowlist + realpath containment: only read files discovered for this session's
  // (workspaceRoots, activeDirs) scope — never expand discovery using the untrusted rulePath input.
  const ref = getLocalConfigRef(workspaceRoots, true, activeDirs, false);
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
        if (pReal && isPluginEnabled(ownerDirName, pReal, readUserPluginEnabledMap(home))) {
          allowedRoots.push(pReal);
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
      mtimeMs: st.mtimeMs,
      content,
      truncatedDisplay,
    };
  } catch {
    return null;
  }
}
