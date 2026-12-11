import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import {
  collectGitHandoffContexts,
  type GitBranchStatus,
  type GitRepoHandoffContext,
} from './gitContext.ts';
import {
  DEFAULT_HANDOFFS_DIR,
  ensureSecureHandoffsDir,
  handoffFilePath,
  SAFE_CONV_ID_RE,
  writeFileAtomicallySync,
} from './state.ts';
import type { LastCompletedTurnSummary, PendingStepItem } from './tailReader.ts';

export interface ClaudeMemEndpoint {
  host: string;
  port: number;
}

export interface ClaudeMemSummaryItem {
  id?: number;
  session_id?: string;
  content_session_id?: string;
  project?: string;
  request?: string;
  investigated?: string;
  learned?: string;
  completed?: string;
  next_steps?: string;
  notes?: string;
  created_at?: string;
}

export interface ClaudeMemObservationItem {
  id?: number;
  content_session_id?: string;
  session_id?: string;
  project?: string;
  type?: string;
  title?: string;
  subtitle?: string;
  files_modified?: string[] | string;
  created_at?: string;
}

export interface HandoffBuildResult {
  filePath: string;
  projectName: string;
  written: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * Resolve local claude-mem worker endpoint only when claude-mem is installed
 * (`~/.claude-mem/settings.json` exists). Returns null when not installed so
 * users without claude-mem incur zero HTTP probing.
 */
export function readClaudeMemEndpoint(settingsPath?: string): ClaudeMemEndpoint | null {
  const p = settingsPath || join(homedir(), '.claude-mem', 'settings.json');
  if (!existsSync(p)) return null;
  const fallback: ClaudeMemEndpoint = { host: '127.0.0.1', port: 37777 };
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rawHost = typeof parsed.CLAUDE_MEM_WORKER_HOST === 'string' ? parsed.CLAUDE_MEM_WORKER_HOST.trim() : '';
    const host = LOOPBACK_HOSTS.has(rawHost) ? rawHost : fallback.host;
    const rawPort = Number(parsed.CLAUDE_MEM_WORKER_PORT);
    const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : fallback.port;
    return { host, port };
  } catch {
    return null;
  }
}

function normalizeHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json && typeof json === 'object' && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function fetchClaudeMemSessionData(
  convId: string,
  endpoint: ClaudeMemEndpoint,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ summaries: ClaudeMemSummaryItem[]; observations: ClaudeMemObservationItem[] } | null> {
  const base = `http://${normalizeHostForUrl(endpoint.host)}:${endpoint.port}`;
  const encoded = encodeURIComponent(convId);
  const [sumRes, obsRes] = await Promise.allSettled([
    fetchJsonWithTimeout(`${base}/api/summaries?contentSessionId=${encoded}&limit=6`, timeoutMs, fetchImpl),
    fetchJsonWithTimeout(`${base}/api/observations?contentSessionId=${encoded}&limit=8`, timeoutMs, fetchImpl),
  ]);

  const rawSummaries =
    sumRes.status === 'fulfilled' && sumRes.value && Array.isArray(sumRes.value.items)
      ? (sumRes.value.items as unknown[])
      : [];
  const rawObservations =
    obsRes.status === 'fulfilled' && obsRes.value && Array.isArray(obsRes.value.items)
      ? (obsRes.value.items as unknown[])
      : [];

  // Guard against API parameter mismatch by strictly verifying conversationId match client-side
  const summaries: ClaudeMemSummaryItem[] = [];
  for (const item of rawSummaries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as ClaudeMemSummaryItem;
    if (rec.content_session_id !== convId && rec.session_id !== convId) continue;
    summaries.push(rec);
  }

  const observations: ClaudeMemObservationItem[] = [];
  for (const item of rawObservations) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as ClaudeMemObservationItem;
    if (rec.content_session_id !== convId && rec.session_id !== convId) continue;
    observations.push(rec);
  }

  if (summaries.length === 0 && observations.length === 0) return null;
  return { summaries, observations };
}

function parseFilesModified(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  }
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      }
    } catch {
      return [];
    }
  }
  return [];
}

function cleanBlock(raw: unknown, maxLen = 600): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!trimmed) return '';
  return Number.isFinite(maxLen) && trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1).trimEnd()}…` : trimmed;
}

function cleanSingleLine(raw: unknown, maxLen = 140): string {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/`{3,}/g, "'''").replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1).trimEnd()}…` : collapsed;
}

function parseIsoMs(raw: unknown): number {
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function stripTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

const ARTIFACT_ALLOWED_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.html',
  '.htm',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
]);
const PRIORITY_ARTIFACTS = new Map<string, number>([
  ['implementation_plan.md', 0],
  ['task.md', 1],
  ['walkthrough.md', 2],
]);

function collectArtifactFiles(artifactDir?: string): string[] {
  if (!artifactDir || !artifactDir.trim()) return [];
  const root = stripTrailingSlash(artifactDir.trim());
  try {
    if (!statSync(root).isDirectory()) return [];
    const entries = readdirSync(root, { withFileTypes: true });
    const items: Array<{ path: string; priority: number; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (!name || name.startsWith('.')) continue;
      const lower = name.toLowerCase();
      if (lower.endsWith('.metadata.json') || lower.includes('.resolved') || lower.includes('transcript')) continue;
      if (!ARTIFACT_ALLOWED_EXTS.has(extname(lower))) continue;
      const fullPath = join(root, name);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(fullPath).mtimeMs;
      } catch {
        continue;
      }
      items.push({
        path: fullPath,
        priority: PRIORITY_ARTIFACTS.get(lower) ?? 10,
        mtimeMs,
      });
    }
    items.sort((a, b) => a.priority - b.priority || b.mtimeMs - a.mtimeMs);
    return items.slice(0, 8).map((i) => i.path);
  } catch {
    return [];
  }
}

function formatGitDirtySummary(st: GitBranchStatus): string {
  if (!st.statusKnown) return '';
  const parts: string[] = [];
  if (st.conflicted > 0) parts.push(`conflicted ${st.conflicted}`);
  if (st.staged > 0) parts.push(`staged ${st.staged}`);
  if (st.unstaged > 0) parts.push(`unstaged ${st.unstaged}`);
  if (st.untracked > 0) parts.push(`untracked ${st.untracked}`);
  return parts.length > 0 ? `未提交: ${parts.join(', ')}` : '工作区干净';
}

function formatGitUpstreamSummary(st: GitBranchStatus): string {
  if (!st.upstream) return '';
  if (st.ahead === 0 && st.behind === 0) return `upstream \`${st.upstream}\` (已同步)`;
  return `upstream \`${st.upstream}\` (+${st.ahead}/-${st.behind})`;
}

function appendGitSection(lines: string[], repos: readonly GitRepoHandoffContext[]): void {
  if (repos.length === 0) return;
  lines.push('');
  lines.push('## Git 与工作树状态');
  const multiRepo = repos.length > 1;
  for (const repo of repos) {
    if (multiRepo) {
      lines.push(`- **仓库**: \`${repo.repoRoot}\``);
    } else if (repo.primaryIsLinkedWorktree) {
      lines.push(`- 主仓库: \`${repo.repoRoot}\``);
    }
    const indent = multiRepo ? '  ' : '';
    for (const wt of repo.worktrees) {
      const tag = !wt.isMain
        ? wt.isWorkspace
          ? '[当前 worktree]'
          : '[本会话活跃 worktree]'
        : repo.worktrees.length > 1
          ? '[工作区主仓]'
          : '[工作区]';
      const shaText = wt.status.headSha ? ` (${wt.status.headSha})` : '';
      const metaParts = [`分支 \`${wt.status.branch}\`${shaText}`];
      const upText = formatGitUpstreamSummary(wt.status);
      if (upText) metaParts.push(upText);
      const dirtyText = formatGitDirtySummary(wt.status);
      if (dirtyText) metaParts.push(dirtyText);
      lines.push(`${indent}- **${tag}** \`${wt.path}\` | ${metaParts.join(' | ')}`);
      if (wt.recentCommits && wt.recentCommits.length > 0) {
        const baseLabel = wt.recentCommitsBase ? `（相对 \`${wt.recentCommitsBase}\`）` : '';
        lines.push(`${indent}  - 近期提交${baseLabel}:`);
        for (const c of wt.recentCommits) {
          const sp = c.indexOf(' ');
          if (sp > 0) {
            lines.push(`${indent}    - \`${c.slice(0, sp)}\` ${c.slice(sp + 1)}`);
          } else {
            lines.push(`${indent}    - ${c}`);
          }
        }
      }
    }
  }
}

const STEP_STATUS_LABELS: Record<PendingStepItem['status'], string> = {
  in_progress: '进行中',
  pending: '待办',
  failed: '失败',
  done: '已完成',
  skipped: '已跳过',
};

export async function buildAndWriteHandoff(opts: {
  handoffsDir?: string;
  conversationId: string;
  workspacePaths?: readonly string[];
  cwd?: string;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  model?: string;
  referenceActivityMs?: number;
  lastCompletedTurn?: LastCompletedTurnSummary;
  pendingSteps?: readonly PendingStepItem[];
  lastUserInput: string;
  mediaCount?: number;
  now: number;
  claudeMemTimeoutMs: number;
  claudeMemSettingsPath?: string;
  fetchImpl?: typeof fetch;
  gitTimeoutMs?: number;
}): Promise<HandoffBuildResult> {
  const {
    handoffsDir = DEFAULT_HANDOFFS_DIR,
    conversationId,
    workspacePaths,
    cwd,
    transcriptPath,
    artifactDirectoryPath,
    model,
    referenceActivityMs,
    lastCompletedTurn,
    pendingSteps,
    lastUserInput,
    mediaCount = 0,
    now,
    claudeMemTimeoutMs,
    claudeMemSettingsPath,
    fetchImpl = fetch,
    gitTimeoutMs,
  } = opts;

  const uniqueWorkspaces: string[] = [];
  for (const raw of workspacePaths || []) {
    if (typeof raw !== 'string') continue;
    const clean = stripTrailingSlash(raw.trim());
    if (clean && !uniqueWorkspaces.includes(clean)) uniqueWorkspaces.push(clean);
  }
  const cleanCwd = typeof cwd === 'string' && cwd.trim() ? stripTrailingSlash(cwd.trim()) : '';
  const workspace = uniqueWorkspaces[0] || cleanCwd;
  let projectName = workspace ? basename(workspace) : '';

  if (!SAFE_CONV_ID_RE.test(conversationId)) {
    return { filePath: '', projectName, written: false };
  }

  const endpoint = readClaudeMemEndpoint(claudeMemSettingsPath);
  if (!endpoint) {
    return { filePath: '', projectName, written: false };
  }

  const memData = await fetchClaudeMemSessionData(conversationId, endpoint, claudeMemTimeoutMs, fetchImpl);
  if (!memData) {
    return { filePath: '', projectName, written: false };
  }

  const secureDir = ensureSecureHandoffsDir(handoffsDir);
  if (!secureDir) {
    return { filePath: '', projectName, written: false };
  }

  const firstProj = memData.summaries[0]?.project || memData.observations[0]?.project || '';
  if (firstProj) projectName = firstProj;

  const allModifiedFiles = new Set<string>();
  for (const obs of memData.observations) {
    for (const f of parseFilesModified(obs.files_modified)) {
      allModifiedFiles.add(f);
    }
  }

  const gitContexts = await collectGitHandoffContexts({
    workspacePaths: uniqueWorkspaces,
    cwd: cleanCwd,
    modifiedFiles: [...allModifiedFiles],
    transcriptPath,
    timeoutMs: gitTimeoutMs,
  });

  const artifactFiles = collectArtifactFiles(artifactDirectoryPath);

  const lines: string[] = [
    '# 会话交接摘要',
    '',
    `- 原会话 ID: \`${conversationId}\``,
  ];
  if (projectName) lines.push(`- 项目: ${projectName}`);
  if (uniqueWorkspaces.length > 0) {
    lines.push(`- 工作区: ${uniqueWorkspaces.map((w) => `\`${w}\``).join(', ')}`);
  } else if (cleanCwd) {
    lines.push(`- 工作区: \`${cleanCwd}\``);
  }
  if (cleanCwd && uniqueWorkspaces.length > 0 && !uniqueWorkspaces.includes(cleanCwd)) {
    lines.push(`- 当前目录: \`${cleanCwd}\``);
  }
  if (model && model.trim()) lines.push(`- 原会话模型: \`${model.trim()}\``);
  if (typeof referenceActivityMs === 'number' && Number.isFinite(referenceActivityMs) && referenceActivityMs > 0) {
    lines.push(`- 最近活动: ${new Date(referenceActivityMs).toISOString()}`);
  }
  lines.push(`- 生成时间: ${new Date(now).toISOString()}`);

  appendGitSection(lines, gitContexts);

  if (pendingSteps && pendingSteps.length > 0) {
    const isUnfinished = (s: PendingStepItem) =>
      s.status === 'in_progress' || s.status === 'pending' || s.status === 'failed';
    const unfinishedCount = pendingSteps.filter(isUnfinished).length;
    if (unfinishedCount > 0) {
      // Prioritize in_progress/failed, then pending, then recent completed context up to 12 items
      let displaySteps: PendingStepItem[];
      if (pendingSteps.length <= 12) {
        displaySteps = [...pendingSteps];
      } else {
        const keepIndices = new Set<number>();
        for (let i = 0; i < pendingSteps.length && keepIndices.size < 12; i++) {
          if (pendingSteps[i].status === 'in_progress' || pendingSteps[i].status === 'failed') keepIndices.add(i);
        }
        for (let i = 0; i < pendingSteps.length && keepIndices.size < 12; i++) {
          if (pendingSteps[i].status === 'pending') keepIndices.add(i);
        }
        for (let i = pendingSteps.length - 1; i >= 0 && keepIndices.size < 12; i--) {
          keepIndices.add(i);
        }
        displaySteps = [...keepIndices].sort((a, b) => a - b).map((idx) => pendingSteps[idx]);
      }
      lines.push('');
      lines.push('## 未完成步骤');
      for (const step of displaySteps) {
        const title = cleanSingleLine(step.title, 120);
        if (!title) continue;
        lines.push(`- [${STEP_STATUS_LABELS[step.status]}] ${title}`);
      }
    }
  }

  // Only include raw latest turn snippet when claude-mem summary has not yet caught up with it
  const latestSummaryMs = parseIsoMs(memData.summaries[0]?.created_at);
  const turnNewerThanSummary =
    Boolean(lastCompletedTurn) &&
    (memData.summaries.length === 0 ||
      (lastCompletedTurn!.completedAtMs > 0 &&
        latestSummaryMs > 0 &&
        lastCompletedTurn!.completedAtMs > latestSummaryMs + 5_000));
  if (turnNewerThanSummary && lastCompletedTurn) {
    const prevUser = cleanSingleLine(lastCompletedTurn.userText, 240);
    const prevAssistant = cleanSingleLine(lastCompletedTurn.assistantText, 420);
    if (prevUser || prevAssistant) {
      lines.push('');
      lines.push('## 未入摘要的最近对话');
      if (prevUser) lines.push(`- **上一轮请求**: ${prevUser}`);
      if (prevAssistant) lines.push(`- **上一轮回复要点**: ${prevAssistant}`);
    }
  }

  const latestSummaries = memData.summaries.slice(0, 2);
  const earlierSummaries = memData.summaries.slice(2, 5);
  if (latestSummaries.length > 0) {
    lines.push('');
    lines.push('## 最近阶段进展');
    for (let i = 0; i < latestSummaries.length; i++) {
      const s = latestSummaries[i];
      if (latestSummaries.length > 1) {
        lines.push('');
        lines.push(`### 摘要 ${i + 1}${s.created_at ? ` (${s.created_at})` : ''}`);
      }
      const fields: Array<[string, unknown]> = [
        ['目标', s.request],
        ['已完成', s.completed],
        ['已排查', s.investigated],
        ['关键结论', s.learned],
        ['下一步', s.next_steps],
        ['备注', s.notes],
      ];
      for (const [label, val] of fields) {
        const text = cleanBlock(val, 520);
        if (text) lines.push(`- **${label}**: ${text}`);
      }
    }
    if (earlierSummaries.length > 0) {
      const compactLines: string[] = [];
      for (const s of earlierSummaries) {
        const req = cleanSingleLine(s.request, 80);
        const outcome = cleanSingleLine(s.completed || s.learned, 110);
        if (!req && !outcome) continue;
        const ts = typeof s.created_at === 'string' && s.created_at.trim() ? `(${s.created_at.trim()}) ` : '';
        const body = req && outcome ? `${req} -> ${outcome}` : req || outcome;
        compactLines.push(`- ${ts}${body}`);
      }
      if (compactLines.length > 0) {
        lines.push('');
        lines.push('### 更早阶段摘要');
        lines.push(...compactLines);
      }
    }
  }

  const obsList = memData.observations.slice(0, 6);
  if (obsList.length > 0) {
    lines.push('');
    lines.push('## 近期关键记录');
    for (const obs of obsList) {
      const title = cleanBlock(obs.title, 140);
      const sub = cleanBlock(obs.subtitle, 220);
      if (title) {
        lines.push(`- ${obs.type ? `[${obs.type}] ` : ''}${title}${sub ? `: ${sub}` : ''}`);
      }
    }
  }

  if (allModifiedFiles.size > 0) {
    lines.push('');
    lines.push('## 近期修改文件');
    for (const f of [...allModifiedFiles].slice(0, 15)) {
      lines.push(`- \`${f}\``);
    }
  }

  if (artifactFiles.length > 0) {
    lines.push('');
    lines.push('## 会话产物');
    for (const f of artifactFiles) {
      lines.push(`- \`${f}\``);
    }
  }

  lines.push('');
  lines.push('## 补充检索');
  lines.push(
    projectName
      ? `如需更早期背景，可调用 \`claude-mem-search\` 按项目 \`${projectName}\` 与上述关键词检索历史记忆。`
      : '如需更早期背景，可调用 `claude-mem-search` 按上述关键词检索历史记忆。',
  );

  const pendingReq = cleanBlock(lastUserInput, Number.POSITIVE_INFINITY);
  const safeMediaCount =
    typeof mediaCount === 'number' && Number.isFinite(mediaCount) && mediaCount > 0 ? Math.floor(mediaCount) : 0;
  if (pendingReq || safeMediaCount > 0) {
    lines.push('');
    lines.push('## 本次待继续的新请求');
    if (safeMediaCount > 0) {
      lines.push(`> 注意：原消息附带 ${safeMediaCount} 个图片/附件，复制到新会话时请重新添加。`);
      if (pendingReq) lines.push('');
    }
    if (pendingReq) lines.push(pendingReq);
  }
  lines.push('');

  const outPath = handoffFilePath(secureDir, conversationId);
  let written = false;
  try {
    writeFileAtomicallySync(outPath, lines.join('\n'), 0o600);
    written = true;
  } catch {
    written = false;
  }

  return { filePath: written ? outPath : '', projectName, written };
}
