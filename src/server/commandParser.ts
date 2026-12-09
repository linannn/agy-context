import type { CommandRecord, CommandStatus } from '../shared/types.ts';

const BASH_WRAPPERS = new Set([
  'env',
  'sudo',
  'doas',
  'command',
  'exec',
  'time',
  'nohup',
  'nice',
  'stdbuf',
  'timeout',
  'caffeinate',
  'noglob',
  'nocorrect',
  'xargs',
]);

const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  sudo: new Set(['-u', '--user', '-g', '--group', '-p', '--prompt', '-C', '-D', '-h', '-r', '-t', '-U']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  nice: new Set(['-n', '--adjustment']),
  time: new Set(['-f', '--format', '-o', '--output']),
  xargs: new Set(['-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-L', '--max-lines', '-n', '--max-args', '-P', '--max-procs', '-s', '--max-chars']),
  stdbuf: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
  exec: new Set(['-a']),
};

const SHELL_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done',
  'case', 'esac', 'in', 'function', 'select', 'export', 'local', 'declare', 'readonly', 'set', 'unset',
]);

function firstLineOf(cmd: string): string {
  const trimmed = cmd.trim();
  const nl = trimmed.indexOf('\n');
  return (nl < 0 ? trimmed : trimmed.slice(0, nl)).trim();
}

function lineCountOf(text: string): number {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') n++;
  }
  return text.endsWith('\n') ? Math.max(1, n - 1) : n;
}

/**
 * Extract the primary executable program name from a shell command string,
 * skipping `cd ... &&`, leading env assignments (`FOO=1`), and wrapper binaries.
 */
export function extractProgram(cmd: string): string {
  let rest = cmd.trim();
  if (!rest) return 'shell';

  // Skip leading comments, blank lines, and standalone preamble lines (env assignment, bare cd/export/set)
  const lines = rest.split('\n');
  let firstNonComment = '';
  let active = '';
  for (const l of lines) {
    const t = l.trim();
    if (!t || t.startsWith('#')) continue;
    if (!firstNonComment) firstNonComment = t;
    if (
      /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;|&]*)\s*(?:#.*)?$/.test(t) ||
      /^(?:cd|export|set|unset|local|declare|readonly)\b(?![^;|&]*(?:&&|;|\|))/.test(t)
    ) {
      continue;
    }
    active = t;
    break;
  }
  rest = (active || firstNonComment || rest).replace(/^[({]+\s*/, '');

  // Strip leading `cd <dir> &&` / `export X=Y &&` prefixes in any order
  for (let guard = 0; guard < 8; guard++) {
    const cdMatch = /^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/.exec(rest);
    if (cdMatch) {
      rest = rest.slice(cdMatch[0].length).trim().replace(/^[({]+\s*/, '');
      continue;
    }
    const expMatch = /^export\s+[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|\S+)\s*(?:&&|;)\s*/.exec(rest);
    if (expMatch) {
      rest = rest.slice(expMatch[0].length).trim().replace(/^[({]+\s*/, '');
      continue;
    }
    break;
  }

  // Tokenize first pipeline segment
  const tokens: string[] = [];
  let i = 0;
  while (i < rest.length && tokens.length < 16) {
    while (i < rest.length && /\s/.test(rest[i])) i++;
    if (i >= rest.length) break;
    if (rest[i] === '|' || rest[i] === ';' || rest[i] === '&' || rest[i] === '#') break;
    let tok = '';
    while (i < rest.length && !/[\s|;&]/.test(rest[i])) {
      const ch = rest[i];
      if (ch === '"') {
        i++;
        while (i < rest.length && rest[i] !== '"') {
          if (rest[i] === '\\' && i + 1 < rest.length) {
            tok += rest[i + 1];
            i += 2;
          } else {
            tok += rest[i];
            i++;
          }
        }
        if (i < rest.length && rest[i] === '"') i++;
      } else if (ch === "'") {
        const end = rest.indexOf("'", i + 1);
        if (end === -1) {
          tok += rest.slice(i + 1);
          i = rest.length;
        } else {
          tok += rest.slice(i + 1, end);
          i = end + 1;
        }
      } else {
        tok += ch;
        i++;
      }
    }
    if (tok) tokens.push(tok);
  }

  let idx = 0;
  // Skip env assignments FOO=bar
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;

  // Skip wrappers like env, sudo, timeout, time, nohup
  for (let guard = 0; guard < 5 && idx < tokens.length; guard++) {
    const raw = tokens[idx];
    const base = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
    if (!BASH_WRAPPERS.has(base)) break;
    idx++;
    const valFlags = WRAPPER_VALUE_FLAGS[base];
    while (idx < tokens.length) {
      const cur = tokens[idx];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cur)) {
        idx++;
        continue;
      }
      if (cur === '--') {
        idx++;
        break;
      }
      if (cur.startsWith('-')) {
        idx++;
        if (valFlags?.has(cur) && idx < tokens.length) idx++;
        continue;
      }
      if (base === 'timeout' && /^\d+(?:\.\d+)?[smhd]?$/.test(cur)) {
        idx++;
        continue;
      }
      break;
    }
  }

  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;

  const head = idx < tokens.length ? tokens[idx] : 'shell';
  let name = head.includes('/') ? head.slice(head.lastIndexOf('/') + 1) : head;
  name = name.replace(/^[({]+|[)}]+$/g, '');
  if (!name || SHELL_KEYWORDS.has(name)) return 'shell';
  return name.slice(0, 36);
}

/**
 * Parse Created At / Completed At timestamps emitted by Antigravity tool outputs.
 */
export function parseToolTimingFromOutput(output: string): { startMs: number; endMs: number; durationMs: number } | null {
  if (!output) return null;
  const head = output.slice(0, 320);
  const cMatch = /Created At:\s*([^\r\n]+)/.exec(head);
  const eMatch = /Completed At:\s*([^\r\n]+)/.exec(head);
  if (!cMatch || !eMatch) return null;
  const startMs = Date.parse(cMatch[1].trim());
  const endMs = Date.parse(eMatch[1].trim());
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return { startMs, endMs, durationMs: Math.max(0, endMs - startMs) };
}

function extractCommandMetaHeader(output: string): string {
  const outIdx = output.indexOf('\nCommand output:');
  return outIdx >= 0 ? output.slice(0, outIdx) : output;
}

function extractRunCommandExitCode(output: string, error: string): number | undefined {
  // Prefer Antigravity metadata header before `Command output:` so stdout lines cannot spoof exit codes
  const outIdx = output.indexOf('\nCommand output:');
  const header = outIdx >= 0 ? output.slice(0, outIdx) : output.split('\n', 6).join('\n');
  const hdrMatch = /^Command exited with code (\d+)\.?$/m.exec(header);
  if (hdrMatch) return Number(hdrMatch[1]);

  if (outIdx < 0) {
    // Fallback for footer-style output without `Command output:` marker: take the last standalone exit line
    let lastCode: number | undefined;
    const re = /^Command exited with code (\d+)\.?$/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(output)) !== null) {
      lastCode = Number(m[1]);
    }
    if (lastCode !== undefined) return lastCode;
  }

  const errMatch = /exit status (\d+)/i.exec(error);
  if (errMatch) return Number(errMatch[1]);
  const outErrMatch = /^exit status (\d+)\.?$/im.exec(header);
  return outErrMatch ? Number(outErrMatch[1]) : undefined;
}

function unwrapMcpFastArgs(
  toolName: string,
  args: Record<string, unknown>,
): { effTool: string; effArgs: Record<string, unknown> } {
  if (toolName === 'call_mcp_tool' && typeof args.ToolName === 'string') {
    const tn = args.ToolName;
    if (tn === 'fast_run_checks' || tn === 'run_checks') {
      let inner = args.Arguments;
      if (typeof inner === 'string') {
        try {
          inner = JSON.parse(inner);
        } catch {
          inner = undefined;
        }
      }
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        return { effTool: 'mcp_agy-fast_fast_run_checks', effArgs: inner as Record<string, unknown> };
      }
    }
  }
  return { effTool: toolName, effArgs: args };
}

interface ParsedFastCheckOutcome {
  name: string;
  status: CommandStatus;
  exitCode?: number;
  durationMs?: number;
  hasStderr: boolean;
}

function parseFastFailBadge(badge: string): { status: CommandStatus; exitCode?: number } {
  const upper = badge.trim().toUpperCase();
  if (upper === 'PASS') return { status: 'completed', exitCode: 0 };
  if (upper === 'TIMEOUT') return { status: 'killed', exitCode: undefined };
  if (upper === 'ERROR') return { status: 'failed', exitCode: undefined };
  if (upper.startsWith('FAIL')) {
    const exitM = /\bexit\s+(-?\d+)\b/i.exec(badge);
    if (exitM) {
      const code = Number.parseInt(exitM[1], 10);
      return { status: 'failed', exitCode: Number.isFinite(code) ? code : undefined };
    }
    if (/\bsignal\b/i.test(badge) || /\bSIG[A-Z0-9]+\b/.test(badge)) {
      return { status: 'killed', exitCode: undefined };
    }
    return { status: 'failed', exitCode: undefined };
  }
  return { status: 'unknown', exitCode: undefined };
}

function parseFastRunChecksOutput(
  output: string,
  expectedNames: readonly string[] = [],
): {
  byName: Map<string, ParsedFastCheckOutcome[]>;
  ordered: ParsedFastCheckOutcome[];
  allPassedSummary: boolean;
} {
  const byName = new Map<string, ParsedFastCheckOutcome[]>();
  const ordered: ParsedFastCheckOutcome[] = [];
  if (!output) return { byName, ordered, allPassedSummary: false };
  const expectedByLen = [...new Set(expectedNames.filter(Boolean))].sort((a, b) => b.length - a.length);

  const push = (entry: ParsedFastCheckOutcome): void => {
    ordered.push(entry);
    const list = byName.get(entry.name);
    if (list) list.push(entry);
    else byName.set(entry.name, [entry]);
  };

  let allPassedSummary = false;
  let seenSummary = false;
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    // Summary line (only honor the leading Checks: header before any check block, never spoofed stdout)
    if (!seenSummary && ordered.length === 0 && line.startsWith('Checks:')) {
      seenSummary = true;
      const sumM = /^Checks:\s*(\d+)\/(\d+)\s+passed\b/i.exec(line);
      if (sumM && sumM[1] === sumM[2] && !/\bfailed\b|\bnot run\b/i.test(line)) {
        allPassedSummary = true;
      }
      continue;
    }

    // Compact PASS: "- [PASS 123ms] name (`cmd`): ...", shrunk "- [PASS 123ms] name: ...", or bare "- [PASS 123ms] name"
    const compactPassHead = /^- \[PASS\s+(\d+)ms\]\s+(.+)$/.exec(line);
    if (compactPassHead) {
      const dur = Number.parseInt(compactPassHead[1], 10);
      const rest = compactPassHead[2].trim();
      let name = '';
      for (const exp of expectedByLen) {
        if (rest === exp || rest.startsWith(`${exp} (\``) || rest.startsWith(`${exp}: `)) {
          name = exp;
          break;
        }
      }
      if (!name) {
        const cmdIdx = rest.indexOf(' (`');
        if (cmdIdx > 0) {
          name = rest.slice(0, cmdIdx).trim();
        } else {
          const colonIdx = rest.indexOf(': ');
          name = (colonIdx > 0 ? rest.slice(0, colonIdx) : rest).trim();
        }
      }
      if (name) {
        push({
          name,
          status: 'completed',
          exitCode: 0,
          durationMs: Number.isFinite(dur) ? dur : undefined,
          hasStderr: false,
        });
      }
      continue;
    }

    // Compact FAIL/TIMEOUT/ERROR: "## [FAIL (exit 7) 123ms] name" or "## [TIMEOUT 5000ms] name"
    const compactFail = /^## \[(FAIL(?:\s*\([^)]*\))?|TIMEOUT|ERROR)\s+(\d+)ms\]\s+(.+)$/.exec(line);
    if (compactFail) {
      const parsed = parseFastFailBadge(compactFail[1]);
      const dur = Number.parseInt(compactFail[2], 10);
      push({
        name: compactFail[3].trim(),
        status: parsed.status,
        exitCode: parsed.exitCode,
        durationMs: Number.isFinite(dur) ? dur : undefined,
        hasStderr: parsed.status === 'failed' || parsed.status === 'killed',
      });
      continue;
    }

    // Full mode: "## [PASS] name (123ms)" or "## [FAIL (exit 7)] name (123ms)"
    const fullHeader = /^## \[(PASS|FAIL(?:\s*\([^)]*\))?|TIMEOUT|ERROR)\]\s+(.+?)\s+\((\d+)ms\)$/.exec(line);
    if (fullHeader) {
      const parsed = parseFastFailBadge(fullHeader[1]);
      const dur = Number.parseInt(fullHeader[3], 10);
      push({
        name: fullHeader[2].trim(),
        status: parsed.status,
        exitCode: parsed.exitCode,
        durationMs: Number.isFinite(dur) ? dur : undefined,
        hasStderr: parsed.status === 'failed' || parsed.status === 'killed',
      });
      continue;
    }

    // Not run: "## [NOT RUN] name"
    const notRun = /^## \[NOT RUN\]\s+(.+)$/.exec(line);
    if (notRun) {
      push({
        name: notRun[1].trim(),
        status: 'unknown',
        exitCode: undefined,
        durationMs: 0,
        hasStderr: false,
      });
    }
  }

  return { byName, ordered, allPassedSummary };
}

export function extractCommandRecords(input: {
  seq: number;
  turn: number;
  step: number;
  time: number;
  toolName: string;
  args: Record<string, unknown>;
  output: string;
  error: string;
  status: string;
  tokens: number;
  chars: number;
  inActiveWindow: boolean;
}): CommandRecord[] {
  const {
    seq,
    turn,
    step,
    time,
    toolName,
    args,
    output,
    error,
    status,
    tokens,
    chars,
    inActiveWindow,
  } = input;

  const timing = parseToolTimingFromOutput(output);
  const durationMs = timing ? timing.durationMs : 0;

  if (toolName === 'run_command') {
    const cmd = String(args.CommandLine || args.command || '').trim();
    if (!cmd) return [];
    const summary = typeof args.toolSummary === 'string' ? args.toolSummary.trim() : undefined;
    const metaHeader = extractCommandMetaHeader(output);
    const background =
      args.IsDaemon === true ||
      /running (?:in the background|as a background task)/i.test(metaHeader);
    const bypassSandbox = args.BypassSandbox === true;
    const exitCode = extractRunCommandExitCode(output, error);
    const upperStatus = status.toUpperCase();
    const isCanceled = upperStatus === 'CANCELED' || upperStatus === 'CANCELLED' || upperStatus === 'ABORTED';
    const isErr =
      upperStatus === 'ERROR' || upperStatus === 'FAILED' || isCanceled || Boolean(error) || (exitCode !== undefined && exitCode !== 0);
    const killed =
      isCanceled ||
      ((isErr || status !== 'DONE') &&
        (/\bkilled by signal\b|\bterminated by signal\b|\bsigkill\b|\bsigterm\b/i.test(`${metaHeader}\n${error}`) ||
          /\bterminated\b/i.test(error)));
    // Tradeoff: status reflects only the tool-call receipt itself. Host exit codes for background tasks
    // arrive later in unstructured SYSTEM_MESSAGE notifications; we intentionally avoid cross-step regex
    // backfilling here to stay decoupled from host notification wording.
    const cmdStatus: CommandStatus = killed
      ? 'killed'
      : isErr
        ? 'failed'
        : background && exitCode === undefined
          ? 'running'
          : 'completed';

    return [
      {
        seq,
        turn,
        step,
        time,
        tool: toolName,
        cmd,
        firstLine: firstLineOf(cmd),
        program: extractProgram(cmd),
        summary,
        cwd: typeof args.Cwd === 'string' ? args.Cwd : undefined,
        status: cmdStatus,
        exitCode: cmdStatus === 'completed' && exitCode === undefined ? 0 : exitCode,
        durationMs,
        background,
        bypassSandbox,
        lineCount: lineCountOf(cmd),
        tokens,
        chars,
        truncated: /\[\s*truncated|output truncated|truncated at \d+/i.test(output),
        hasStderr: /^[ \t]*(?:stderr:|error:)/im.test(output) || Boolean(error),
        inActiveWindow,
      },
    ];
  }

  const { effTool, effArgs } = unwrapMcpFastArgs(toolName, args);
  if (effTool === 'mcp_agy-fast_fast_run_checks' && Array.isArray(effArgs.commands)) {
    const list = effArgs.commands as Array<{ command?: string; name?: string; cwd?: string }>;
    const validCount = Math.max(1, list.filter((it) => typeof it?.command === 'string' && it.command.trim()).length);
    const perTok = Math.round(tokens / validCount);
    const perDur = Math.round(durationMs / validCount);
    const upperStatus = status.toUpperCase();
    const isCanceled = upperStatus === 'CANCELED' || upperStatus === 'CANCELLED' || upperStatus === 'ABORTED';
    const outerErr = upperStatus === 'ERROR' || upperStatus === 'FAILED' || isCanceled || Boolean(error);
    const expectedNames = list
      .map((item, idx) => {
        const cmd = typeof item?.command === 'string' ? item.command.trim() : '';
        if (!cmd) return '';
        const explicitName = typeof item.name === 'string' ? item.name.trim() : '';
        return explicitName || `check-${idx + 1}`;
      })
      .filter(Boolean);
    const parsedBatch = parseFastRunChecksOutput(output, expectedNames);
    const consumed = new Set<ParsedFastCheckOutcome>();
    const takeOutcome = (expectedName: string): ParsedFastCheckOutcome | undefined => {
      const bucket = parsedBatch.byName.get(expectedName);
      if (bucket) {
        while (bucket.length > 0) {
          const cand = bucket.shift()!;
          if (!consumed.has(cand)) {
            consumed.add(cand);
            return cand;
          }
        }
      }
      // Fallback for truncated long header names ending with "..."
      for (const cand of parsedBatch.ordered) {
        if (consumed.has(cand)) continue;
        if (cand.name.length > 3 && cand.name.endsWith('...') && expectedName.startsWith(cand.name.slice(0, -3))) {
          consumed.add(cand);
          return cand;
        }
      }
      return undefined;
    };

    const out: CommandRecord[] = [];
    for (let idx = 0; idx < list.length; idx++) {
      const item = list[idx];
      const cmd = typeof item?.command === 'string' ? item.command.trim() : '';
      if (!cmd) continue;
      const explicitName = typeof item.name === 'string' ? item.name.trim() : '';
      const expectedName = explicitName || `check-${idx + 1}`;
      const matched = takeOutcome(expectedName);
      let cmdStatus: CommandStatus;
      let cmdExitCode: number | undefined;
      let cmdDur: number;
      let cmdHasStderr: boolean;
      if (matched) {
        cmdStatus = matched.status;
        cmdExitCode = matched.exitCode;
        cmdDur = matched.durationMs !== undefined ? matched.durationMs : perDur;
        cmdHasStderr = matched.hasStderr;
      } else if (outerErr) {
        cmdStatus = isCanceled ? 'killed' : 'failed';
        cmdExitCode = undefined;
        cmdDur = perDur;
        cmdHasStderr = !isCanceled || Boolean(error);
      } else if (parsedBatch.allPassedSummary) {
        cmdStatus = 'completed';
        cmdExitCode = 0;
        cmdDur = perDur;
        cmdHasStderr = false;
      } else {
        cmdStatus = 'unknown';
        cmdExitCode = undefined;
        cmdDur = perDur;
        cmdHasStderr = false;
      }
      out.push({
        seq,
        turn,
        step,
        time,
        tool: 'fast_run_checks',
        cmd,
        firstLine: firstLineOf(cmd),
        program: extractProgram(cmd),
        summary: explicitName || undefined,
        cwd: typeof item.cwd === 'string' ? item.cwd : typeof effArgs.cwd === 'string' ? effArgs.cwd : undefined,
        status: cmdStatus,
        exitCode: cmdExitCode,
        durationMs: cmdDur,
        background: false,
        bypassSandbox: false,
        lineCount: lineCountOf(cmd),
        tokens: perTok,
        chars: Math.round(chars / validCount),
        truncated: /\[\s*truncated|output truncated|truncated at \d+/i.test(output),
        hasStderr: cmdHasStderr,
        inActiveWindow,
      });
    }
    return out;
  }

  return [];
}
