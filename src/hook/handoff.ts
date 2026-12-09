import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  DEFAULT_HANDOFFS_DIR,
  ensureSecureHandoffsDir,
  handoffFilePath,
  SAFE_CONV_ID_RE,
  writeFileAtomicallySync,
} from './state.ts';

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
    fetchJsonWithTimeout(`${base}/api/summaries?contentSessionId=${encoded}&limit=3`, timeoutMs, fetchImpl),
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

export async function buildAndWriteHandoff(opts: {
  handoffsDir?: string;
  conversationId: string;
  workspacePaths?: readonly string[];
  cwd?: string;
  lastUserInput: string;
  mediaCount?: number;
  now: number;
  claudeMemTimeoutMs: number;
  claudeMemSettingsPath?: string;
  fetchImpl?: typeof fetch;
}): Promise<HandoffBuildResult> {
  const {
    handoffsDir = DEFAULT_HANDOFFS_DIR,
    conversationId,
    workspacePaths,
    cwd,
    lastUserInput,
    mediaCount = 0,
    now,
    claudeMemTimeoutMs,
    claudeMemSettingsPath,
    fetchImpl = fetch,
  } = opts;

  const workspace = (workspacePaths && workspacePaths[0]) || cwd || '';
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

  const lines: string[] = [
    '# 会话交接摘要',
    '',
    `- 原会话 ID: \`${conversationId}\``,
  ];
  if (projectName) lines.push(`- 项目: ${projectName}`);
  if (workspace) lines.push(`- 工作区: \`${workspace}\``);
  lines.push(`- 生成时间: ${new Date(now).toISOString()}`);

  const latestSummaries = memData.summaries.slice(0, 2);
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
  }

  const obsList = memData.observations.slice(0, 6);
  if (obsList.length > 0) {
    lines.push('');
    lines.push('## 近期关键记录');
    const modifiedFiles = new Set<string>();
    for (const obs of obsList) {
      const title = cleanBlock(obs.title, 140);
      const sub = cleanBlock(obs.subtitle, 220);
      if (title) {
        lines.push(`- ${obs.type ? `[${obs.type}] ` : ''}${title}${sub ? `: ${sub}` : ''}`);
      }
      for (const f of parseFilesModified(obs.files_modified)) {
        modifiedFiles.add(f);
      }
    }
    if (modifiedFiles.size > 0) {
      lines.push('');
      lines.push('## 近期修改文件');
      for (const f of [...modifiedFiles].slice(0, 15)) {
        lines.push(`- \`${f}\``);
      }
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
