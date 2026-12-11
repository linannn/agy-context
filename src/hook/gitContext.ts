import { execFile } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export interface RawWorktreeEntry {
  path: string;
  realPath: string;
  headSha: string;
  branch: string;
  detached: boolean;
  isMain: boolean;
}

export interface ParsedWorktreeList {
  repoRoot: string;
  hasBareRoot: boolean;
  entries: RawWorktreeEntry[];
}

export interface GitBranchStatus {
  branch: string;
  detached: boolean;
  headSha: string;
  upstream?: string;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  statusKnown: boolean;
}

export interface GitWorktreeContext {
  path: string;
  isMain: boolean;
  isWorkspace: boolean;
  sessionActive: boolean;
  status: GitBranchStatus;
  recentCommitsBase?: string;
  recentCommits?: string[];
}

export interface GitRepoHandoffContext {
  repoRoot: string;
  primaryWorktreePath: string;
  primaryIsLinkedWorktree: boolean;
  worktrees: GitWorktreeContext[];
}

const DEFAULT_GIT_TIMEOUT_MS = 450;
const DEFAULT_TOTAL_BUDGET_MS = 1200;
const MIN_REMAINING_MS = 50;
const MAX_REPOS = 3;
const MAX_ACTIVE_WORKTREES_PER_REPO = 3;
const MAX_RECENT_COMMITS = 6;
const TRANSCRIPT_SCAN_CHUNK_BYTES = 1024 * 1024;
const TRANSCRIPT_SCAN_MAX_BYTES = 16 * 1024 * 1024;

function stripTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

function safeRealpath(p: string): string {
  const clean = stripTrailingSlash(resolve(p));
  try {
    return stripTrailingSlash(realpathSync(clean));
  } catch {
    return clean;
  }
}

function isDirectorySafe(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isPathUnder(childPath: string, parentPath: string): boolean {
  const child = stripTrailingSlash(childPath);
  const parent = stripTrailingSlash(parentPath);
  return Boolean(child && parent && (child === parent || child.startsWith(`${parent}/`)));
}

function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  deadlineMs: number,
): Promise<string | null> {
  const effectiveTimeout = Math.min(timeoutMs, deadlineMs - Date.now());
  if (effectiveTimeout < MIN_REMAINING_MS) return Promise.resolve(null);
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        timeout: effectiveTimeout,
        maxBuffer: 256 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
      },
      (err, stdout) => {
        resolvePromise(err ? null : typeof stdout === 'string' ? stdout : '');
      },
    );
  });
}

export function parseWorktreeListPorcelain(output: string): ParsedWorktreeList {
  const entries: RawWorktreeEntry[] = [];
  let bareRoot = '';

  for (const block of output.replace(/\r\n/g, '\n').split(/\n\n+/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;

    let wtPath = '';
    let headSha = '';
    let branch = '';
    let detached = false;
    let bare = false;
    let prunable = false;

    for (const line of lines) {
      if (line.startsWith('worktree ')) wtPath = stripTrailingSlash(line.slice(9).trim());
      else if (line.startsWith('HEAD ')) {
        const rawSha = line.slice(5).trim();
        headSha = /^0+$/.test(rawSha) ? '' : rawSha.slice(0, 8);
      } else if (line.startsWith('branch ')) {
        const ref = line.slice(7).trim();
        branch = ref.startsWith('refs/heads/') ? ref.slice(11) : ref;
      } else if (line === 'detached') detached = true;
      else if (line === 'bare') bare = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) prunable = true;
    }

    if (!wtPath || prunable) continue;
    if (bare) {
      if (!bareRoot) bareRoot = wtPath;
      continue;
    }
    if (!existsSync(wtPath)) continue;

    entries.push({
      path: wtPath,
      realPath: safeRealpath(wtPath),
      headSha,
      branch: detached ? 'HEAD (detached)' : branch || 'HEAD',
      detached,
      isMain: !bareRoot && entries.length === 0,
    });
  }

  return {
    repoRoot: bareRoot || entries[0]?.path || '',
    hasBareRoot: Boolean(bareRoot),
    entries,
  };
}

export function parseGitStatusPorcelainV2(output: string): GitBranchStatus {
  let headSha = '';
  let branch = 'HEAD';
  let detached = false;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicted = 0;

  for (const line of output.replace(/\r\n/g, '\n').split('\n')) {
    if (!line) continue;
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice(13).trim();
      if (oid && oid !== '(initial)') headSha = oid.slice(0, 8);
    } else if (line.startsWith('# branch.head ')) {
      const head = line.slice(14).trim();
      if (head === '(detached)') {
        detached = true;
        branch = 'HEAD (detached)';
      } else if (head) {
        branch = head;
      }
    } else if (line.startsWith('# branch.upstream ')) {
      const up = line.slice(18).trim();
      if (up) upstream = up;
    } else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+)\s+-(\d+)/.exec(line);
      if (m) {
        ahead = Number(m[1]) || 0;
        behind = Number(m[2]) || 0;
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      if (line[2] && line[2] !== '.') staged++;
      if (line[3] && line[3] !== '.') unstaged++;
    } else if (line.startsWith('u ')) {
      conflicted++;
    } else if (line.startsWith('? ')) {
      untracked++;
    }
  }

  return {
    branch,
    detached,
    headSha,
    ...(upstream ? { upstream } : {}),
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    conflicted,
    statusKnown: true,
  };
}

function isAsciiPathWordByte(byte: number | undefined): boolean {
  if (byte === undefined) return false;
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    byte === 0x2d ||
    byte === 0x2e ||
    byte === 0x5f
  );
}

function isPathWordByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte >= 0x80 || isAsciiPathWordByte(byte));
}

/**
 * Lightweight backward byte scan of compact `transcript.jsonl` to identify linked worktrees
 * whose files were actually accessed (`<worktreePath>/` or `<relPath>/`), avoiding false positives
 * from one-off `git worktree list` output or prefix-similar worktree names.
 */
export function detectActiveWorktreesInTranscript(
  transcriptPath: string,
  repoRoot: string,
  linkedWorktrees: readonly RawWorktreeEntry[],
  deadlineMs?: number,
): Set<string> {
  const matched = new Set<string>();
  if (!transcriptPath || linkedWorktrees.length === 0) return matched;

  const compactPath = join(dirname(transcriptPath), 'transcript.jsonl');
  const scanPath = existsSync(compactPath) ? compactPath : existsSync(transcriptPath) ? transcriptPath : '';
  if (!scanPath) return matched;

  const repoRealRoot = safeRealpath(repoRoot);
  const candidates: Array<{ key: string; needles: Buffer[] }> = [];
  let maxNeedleLen = 0;

  for (const wt of linkedWorktrees) {
    const rawSet = new Set<string>();
    if (wt.path) rawSet.add(`${wt.path}/`);
    if (wt.realPath && wt.realPath !== wt.path) rawSet.add(`${wt.realPath}/`);
    if (isPathUnder(wt.realPath, repoRealRoot) && wt.realPath !== repoRealRoot) {
      const rel = relative(repoRealRoot, wt.realPath).replace(/\\/g, '/');
      if (rel.includes('/') && rel.length >= 6) rawSet.add(`${rel}/`);
    }
    const needles = [...rawSet].map((s) => Buffer.from(s, 'utf-8'));
    if (needles.length === 0) continue;
    for (const n of needles) maxNeedleLen = Math.max(maxNeedleLen, n.length);
    candidates.push({ key: wt.realPath, needles });
  }
  if (candidates.length === 0) return matched;

  let fd: number | undefined;
  try {
    fd = openSync(scanPath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return matched;

    let end = st.size;
    let scannedBytes = 0;
    while (end > 0 && scannedBytes < TRANSCRIPT_SCAN_MAX_BYTES && matched.size < candidates.length) {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) break;
      const start = Math.max(0, end - TRANSCRIPT_SCAN_CHUNK_BYTES);
      const readStart = Math.max(0, start - 1); // keep 1 leading byte for prevByte boundary check
      const readEnd = Math.min(st.size, end + maxNeedleLen);
      const buf = Buffer.allocUnsafe(readEnd - readStart);
      const n = readSync(fd, buf, 0, buf.length, readStart);
      if (n <= 0) break;
      scannedBytes += end - start;
      const slice = buf.subarray(0, n);
      const contentOffset = start - readStart;
      const validEnd = contentOffset + (end - start);

      for (const cand of candidates) {
        if (matched.has(cand.key)) continue;
        for (const needle of cand.needles) {
          let pos = contentOffset;
          while (pos < validEnd) {
            const idx = slice.indexOf(needle, pos);
            if (idx === -1 || idx >= validEnd) break;
            pos = idx + 1;
            const prevByte = idx > 0 ? slice[idx - 1] : undefined;
            if (needle[0] === 0x2f) {
              if (isAsciiPathWordByte(prevByte)) continue;
            } else if (isPathWordByte(prevByte)) {
              continue;
            }
            matched.add(cand.key);
            break;
          }
          if (matched.has(cand.key)) break;
        }
      }
      end = start;
    }
  } catch {
    // Fail open on unreadable transcript
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  return matched;
}

interface DefaultBaseRefs {
  primary: string | null;
  fallback: string | null;
}

async function resolveDefaultBaseRefs(
  repoDir: string,
  timeoutMs: number,
  deadlineMs: number,
): Promise<DefaultBaseRefs> {
  const out = await runGit(
    repoDir,
    [
      'for-each-ref',
      '--format=%(refname)%09%(symref)',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/main',
      'refs/remotes/origin/master',
      'refs/heads/main',
      'refs/heads/master',
    ],
    timeoutMs,
    deadlineMs,
  );
  if (!out) return { primary: null, fallback: null };
  const present = new Set<string>();
  let originHeadTarget: string | null = null;
  for (const line of out.replace(/\r\n/g, '\n').split('\n')) {
    if (!line) continue;
    const [ref, symref] = line.split('\t');
    if (ref === 'refs/remotes/origin/HEAD' && symref?.trim()) {
      const target = symref.trim();
      originHeadTarget = target.startsWith('refs/remotes/')
        ? target.slice('refs/remotes/'.length)
        : target.startsWith('refs/heads/')
          ? target.slice('refs/heads/'.length)
          : target;
    }
    if (ref) present.add(ref);
  }
  const priority: Array<[string, string]> = [
    ['refs/remotes/origin/main', 'origin/main'],
    ['refs/remotes/origin/master', 'origin/master'],
    ['refs/heads/main', 'main'],
    ['refs/heads/master', 'master'],
  ];
  let fallback: string | null = null;
  for (const [fullRef, shortRef] of priority) {
    if (present.has(fullRef)) {
      fallback = shortRef;
      break;
    }
  }
  if (originHeadTarget) {
    return { primary: originHeadTarget, fallback: fallback !== originHeadTarget ? fallback : null };
  }
  return { primary: fallback, fallback: null };
}

async function fetchRecentCommitsForWorktree(
  wtPath: string,
  status: GitBranchStatus,
  baseRefs: DefaultBaseRefs,
  timeoutMs: number,
  deadlineMs: number,
): Promise<{ baseRef: string; commits: string[] } | null> {
  const candidates: string[] = [];
  const pushBaseIfBranchDiffers = (ref: string | null) => {
    if (!ref || status.detached) return;
    const short = ref.slice(ref.indexOf('/') + 1);
    if (status.branch !== short && !candidates.includes(ref)) candidates.push(ref);
  };
  pushBaseIfBranchDiffers(baseRefs.primary);
  pushBaseIfBranchDiffers(baseRefs.fallback);
  if (status.upstream && status.ahead > 0 && !candidates.includes(status.upstream)) {
    candidates.push(status.upstream);
  }

  for (const compareBase of candidates) {
    const out = await runGit(
      wtPath,
      ['log', '--format=%h %s', '--no-decorate', '-n', String(MAX_RECENT_COMMITS), `${compareBase}..HEAD`],
      timeoutMs,
      deadlineMs,
    );
    if (out === null) continue; // e.g. dangling origin/HEAD symref -> try fallback
    const commits = out
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => {
        const t = l.trim();
        return t.length > 96 ? `${t.slice(0, 95).trimEnd()}…` : t;
      })
      .filter(Boolean);
    return commits.length > 0 ? { baseRef: compareBase, commits } : null;
  }
  return null;
}

export async function collectGitHandoffContexts(opts: {
  workspacePaths?: readonly string[];
  cwd?: string;
  modifiedFiles?: readonly string[];
  transcriptPath?: string;
  timeoutMs?: number;
  totalBudgetMs?: number;
}): Promise<GitRepoHandoffContext[]> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const totalBudgetMs =
    opts.totalBudgetMs ?? (opts.timeoutMs !== undefined ? Math.max(DEFAULT_TOTAL_BUDGET_MS, opts.timeoutMs * 3) : DEFAULT_TOTAL_BUDGET_MS);
  const deadlineMs = Date.now() + totalBudgetMs;

  const rawDirs = [...(opts.workspacePaths || []), opts.cwd || ''];
  const uniqueDirs: Array<{ raw: string; real: string }> = [];
  const seenReal = new Set<string>();
  for (const d of rawDirs) {
    if (typeof d !== 'string' || !d.trim()) continue;
    const clean = stripTrailingSlash(d.trim());
    if (!isDirectorySafe(clean)) continue;
    const real = safeRealpath(clean);
    if (seenReal.has(real)) continue;
    seenReal.add(real);
    uniqueDirs.push({ raw: clean, real });
    if (uniqueDirs.length >= MAX_REPOS) break;
  }
  if (uniqueDirs.length === 0) return [];

  const probes = await Promise.all(
    uniqueDirs.map(async (dir) => {
      const raw = await runGit(dir.raw, ['worktree', 'list', '--porcelain'], timeoutMs, deadlineMs);
      return raw ? { dir, parsed: parseWorktreeListPorcelain(raw) } : null;
    }),
  );

  const reposByKey = new Map<
    string,
    {
      parsed: ParsedWorktreeList;
      primaryReal: string;
      workspaceReals: Set<string>;
    }
  >();

  for (const probe of probes) {
    if (!probe || probe.parsed.entries.length === 0) continue;
    const { dir, parsed } = probe;
    const repoKey = safeRealpath(parsed.repoRoot);
    let matchedWt: RawWorktreeEntry | null = null;
    for (const entry of parsed.entries) {
      if (isPathUnder(dir.real, entry.realPath) && (!matchedWt || entry.realPath.length > matchedWt.realPath.length)) {
        matchedWt = entry;
      }
    }
    const target = matchedWt || parsed.entries[0];
    const existing = reposByKey.get(repoKey);
    if (existing) {
      existing.workspaceReals.add(target.realPath);
    } else {
      reposByKey.set(repoKey, {
        parsed,
        primaryReal: target.realPath,
        workspaceReals: new Set([target.realPath]),
      });
    }
  }
  if (reposByKey.size === 0) return [];

  const rawModified = (opts.modifiedFiles || []).filter(
    (f): f is string => typeof f === 'string' && f.trim().length > 0,
  );

  return Promise.all(
    [...reposByKey.values()].map(async (repo): Promise<GitRepoHandoffContext> => {
      const { parsed, primaryReal, workspaceReals } = repo;
      const mainEntry = parsed.entries.find((e) => e.isMain) || null;
      const linkedEntries = parsed.entries.filter((e) => !e.isMain);
      const primaryEntry = parsed.entries.find((e) => e.realPath === primaryReal) || parsed.entries[0];
      const relativeBaseDir = parsed.hasBareRoot ? primaryEntry.path : parsed.repoRoot;

      const resolvedModified = rawModified.map((f) => {
        const clean = stripTrailingSlash(f.trim());
        const abs = isAbsolute(clean) ? clean : resolve(relativeBaseDir, clean);
        return { raw: abs, real: existsSync(abs) ? safeRealpath(abs) : abs };
      });

      const activeLinkedReals = new Set<string>();
      const remainingForTranscript: RawWorktreeEntry[] = [];
      for (const wt of linkedEntries) {
        const hitWorkspace = workspaceReals.has(wt.realPath);
        const hitModified = resolvedModified.some(
          (f) => isPathUnder(f.raw, wt.path) || isPathUnder(f.real, wt.realPath),
        );
        if (hitWorkspace || hitModified) activeLinkedReals.add(wt.realPath);
        else remainingForTranscript.push(wt);
      }

      if (remainingForTranscript.length > 0 && opts.transcriptPath && Date.now() < deadlineMs) {
        for (const real of detectActiveWorktreesInTranscript(
          opts.transcriptPath,
          parsed.repoRoot,
          remainingForTranscript,
          deadlineMs,
        )) {
          activeLinkedReals.add(real);
        }
      }

      // Only keep workspace worktrees and session-active linked worktrees (prioritize workspace worktrees before cap)
      const selectedEntries: RawWorktreeEntry[] = [];
      for (const wt of linkedEntries) {
        if (workspaceReals.has(wt.realPath)) {
          selectedEntries.push(wt);
          if (selectedEntries.length >= MAX_ACTIVE_WORKTREES_PER_REPO) break;
        }
      }
      for (const wt of linkedEntries) {
        if (selectedEntries.length >= MAX_ACTIVE_WORKTREES_PER_REPO) break;
        if (!workspaceReals.has(wt.realPath) && activeLinkedReals.has(wt.realPath)) {
          selectedEntries.push(wt);
        }
      }
      if (mainEntry && (workspaceReals.has(mainEntry.realPath) || selectedEntries.length === 0)) {
        selectedEntries.push(mainEntry);
      }
      if (selectedEntries.length === 0) {
        selectedEntries.push(primaryEntry);
      }

      const [defaultBaseRefs, rawStatuses] = await Promise.all([
        resolveDefaultBaseRefs(selectedEntries[0].path, timeoutMs, deadlineMs),
        Promise.all(
          selectedEntries.map((wt) => runGit(wt.path, ['status', '--porcelain=v2', '--branch'], timeoutMs, deadlineMs)),
        ),
      ]);

      const worktrees = await Promise.all(
        selectedEntries.map(async (wt, idx): Promise<GitWorktreeContext> => {
          const statusRaw = rawStatuses[idx];
          const status: GitBranchStatus = statusRaw
            ? parseGitStatusPorcelainV2(statusRaw)
            : {
                branch: wt.branch,
                detached: wt.detached,
                headSha: wt.headSha,
                ahead: 0,
                behind: 0,
                staged: 0,
                unstaged: 0,
                untracked: 0,
                conflicted: 0,
                statusKnown: false,
              };
          if (!status.headSha && wt.headSha) status.headSha = wt.headSha;
          const recent = await fetchRecentCommitsForWorktree(wt.path, status, defaultBaseRefs, timeoutMs, deadlineMs);
          return {
            path: wt.path,
            isMain: wt.isMain,
            isWorkspace: workspaceReals.has(wt.realPath),
            sessionActive: !wt.isMain && activeLinkedReals.has(wt.realPath),
            status,
            ...(recent ? { recentCommitsBase: recent.baseRef, recentCommits: recent.commits } : {}),
          };
        }),
      );

      return {
        repoRoot: parsed.repoRoot,
        primaryWorktreePath: primaryEntry.path,
        primaryIsLinkedWorktree: !primaryEntry.isMain,
        worktrees,
      };
    }),
  );
}
