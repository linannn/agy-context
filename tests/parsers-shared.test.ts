import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeConversation,
  buildContextSnapshot,
  distributeInteger,
  inferContextWindow,
  parseTranscriptBuffer,
  readStepDetail,
} from '../src/server/transcript/index.ts';
import { normalizeArgs, unquote } from '../src/server/transcript/io.ts';
import {
  createHeatLevelScale,
  fmtCompact,
  fmtDuration,
  fmtNum,
  fmtPct,
  initialsOf,
  toLocalDateKey,
} from '../src/shared/format.ts';
import { extractCommandRecords, extractProgram, parseToolTimingFromOutput } from '../src/server/commandParser.ts';
import { extractFileOps } from '../src/server/fileOpsParser.ts';
import {
  assembleAt,
  computeStepDelta,
  hotspotToolGroupOf,
  matchesInspectorExactFilter,
  nodeEffectiveTokens,
} from '../src/shared/assemble.ts';
import { squarify } from '../src/shared/treemap.ts';
import {
  buildQuotaBadgeSummary,
  collectUsageBucketIds,
  computeQuotaPace,
  effectiveSelectedQuotaIds,
  pickUsageGroupForModel,
} from '../src/shared/usageQuota.ts';
import { buildFleetSnapshot } from '../src/server/fleet/index.ts';
import { parseAgyUsageJson } from '../src/server/usage.ts';

test('extractProgram strips cd, env assignments, and wrappers', () => {
  assert.equal(extractProgram('cd /tmp/repo && FOO=1 git status --short'), 'git');
  assert.equal(extractProgram('env NODE_ENV=test timeout 30 pnpm test'), 'pnpm');
  assert.equal(extractProgram('sudo -u root /usr/bin/python3 script.py | head'), 'python3');
  assert.equal(extractProgram('# comment\nnpm run build'), 'npm');
});

test('parseToolTimingFromOutput parses Created At and Completed At', () => {
  const out = 'Created At: 2026-11-26T15:16:21+08:00\nCompleted At: 2026-11-26T15:16:24+08:00\nOK';
  const t = parseToolTimingFromOutput(out);
  assert.ok(t);
  assert.equal(t.durationMs, 3000);
});

test('extractFileOps handles read, image, edit line delta, write, and fast_apply_edits', () => {
  const ops1 = extractFileOps({
    seq: 1, turn: 1, step: 1, time: 1000,
    toolName: 'read_file',
    args: { Path: '/tmp/shot.png', StartLine: 1, EndLine: 50 },
    err: false, tokens: 120, inActiveWindow: true,
  });
  assert.equal(ops1.length, 1);
  assert.equal(ops1[0].kind, 'image');
  assert.equal(ops1[0].readRange, 'L1-L50');

  const ops2 = extractFileOps({
    seq: 2, turn: 1, step: 1, time: 1000,
    toolName: 'edit_file',
    args: { Path: '/tmp/a.ts', Target: 'a\nb', Replacement: 'a\nb\nc\nd' },
    err: false, tokens: 80, inActiveWindow: true,
  });
  assert.equal(ops2[0].kind, 'write');
  assert.equal(ops2[0].added, 4);
  assert.equal(ops2[0].removed, 2);

  const ops3 = extractFileOps({
    seq: 3, turn: 1, step: 1, time: 1000,
    toolName: 'mcp_agy-fast_fast_apply_edits',
    args: { cwd: '/tmp/proj', edits: [{ path: 'x.ts', create: '1\n2\n3' }] },
    err: false, tokens: 90, inActiveWindow: true,
  });
  assert.equal(ops3.length, 1);
  assert.equal(ops3[0].path, join('/tmp/proj', 'x.ts'));
  assert.equal(ops3[0].added, 3);
});

test('extractCommandRecords extracts run_command metadata and exit code', () => {
  const cmds = extractCommandRecords({
    seq: 5, turn: 1, step: 1, time: 2000,
    toolName: 'run_command',
    args: { CommandLine: 'cd /tmp && npm test', toolSummary: 'Run tests', BypassSandbox: true },
    output: 'Created At: 2026-11-26T07:00:00Z\nCompleted At: 2026-11-26T07:00:02Z\nCommand exited with code 1\nError: boom',
    error: '',
    status: 'ERROR',
    tokens: 300,
    chars: 120,
    inActiveWindow: true,
  });
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].program, 'npm');
  assert.equal(cmds[0].status, 'failed');
  assert.equal(cmds[0].exitCode, 1);
  assert.equal(cmds[0].durationMs, 2000);
  assert.equal(cmds[0].bypassSandbox, true);
});

test('P1-7, P2-2, P2-3 & P3-2: worker swarm refresh, commandParser, fileOpsParser, formatters & treemap bounds', async () => {
  // P1-7: worker view immediately picks up members.json updates within 5s scan cache window
  const root = mkdtempSync(join(tmpdir(), 'ctx-sw-'));
  try {
    const coord = '12121212-1212-1212-1212-121212121212';
    const w1 = '34343434-3434-3434-3434-343434343434';
    const w2 = '56565656-5656-5656-5656-565656565656';
    const swarmDir = join(root, 'brain', coord, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    for (const id of [coord, w1, w2]) {
      const logs = join(root, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      writeFileSync(
        join(logs, 'transcript_full.jsonl'),
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: `agent ${id}` }),
      );
    }
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Swarm 1',
        members: { coordinator: { conversation_id: coord, role: 'coordinator' }, a: { conversation_id: w1, role: 'worker' } },
      }),
    );
    const snap1 = await buildFleetSnapshot([root], w1);
    assert.equal(snap1.agents.length, 2);

    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Swarm 1',
        members: {
          coordinator: { conversation_id: coord, role: 'coordinator' },
          a: { conversation_id: w1, role: 'worker' },
          b: { conversation_id: w2, role: 'worker' },
        },
      }),
    );
    const snap2 = await buildFleetSnapshot([root], w1);
    assert.equal(snap2.agents.length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // P2-2: stdout mentioning "unterminated" or "sigterm" on DONE exit-0 / omitted-exitCode must NOT be marked killed
  const okCmd = extractCommandRecords({
    seq: 1, turn: 1, step: 1, time: 1, toolName: 'run_command',
    args: { CommandLine: 'rg unterminated src/' },
    output: 'Created At: 2026-12-01T00:00:00Z\nCompleted At: 2026-12-01T00:00:02Z\nCommand exited with code 0\nmatch: unterminated string',
    error: '', status: 'DONE', tokens: 50, chars: 100, inActiveWindow: true,
  });
  assert.equal(okCmd[0]?.status, 'completed');

  const okSigtermStdout = extractCommandRecords({
    seq: 1, turn: 1, step: 1, time: 1, toolName: 'run_command',
    args: { CommandLine: 'rg sigterm src/' },
    output: 'src/server/commandParser.ts:211: sigterm match',
    error: '', status: 'DONE', tokens: 50, chars: 100, inActiveWindow: true,
  });
  assert.equal(okSigtermStdout[0]?.status, 'completed');

  const batchCmds = extractCommandRecords({
    seq: 2, turn: 1, step: 1, time: 1, toolName: 'mcp_agy-fast_fast_run_checks',
    args: { commands: [{ command: 'echo a' }, { command: 'echo b' }, { command: 'echo c' }, { command: 'echo d' }] },
    output: 'Created At: 2026-12-01T00:00:00Z\nCompleted At: 2026-12-01T00:00:04Z\nOK',
    error: '', status: 'DONE', tokens: 100, chars: 100, inActiveWindow: true,
  });
  assert.equal(batchCmds.length, 4);
  assert.equal(batchCmds.reduce((s, c) => s + c.durationMs, 0), 4000);

  // P2-3: edit_file Edits array & fast_read_slices lineRanges
  const editOps = extractFileOps({
    seq: 3, turn: 1, step: 1, time: 1, toolName: 'edit_file',
    args: { Path: '/tmp/a.ts', Edits: [{ Target: 'a\nb', Replacement: 'a\nb\nc' }, { Target: 'x', Replacement: 'y\nz' }] },
    err: false, tokens: 40, inActiveWindow: true,
  });
  assert.equal(editOps[0]?.added, 5);
  assert.equal(editOps[0]?.removed, 3);

  const sliceOps = extractFileOps({
    seq: 4, turn: 1, step: 1, time: 1, toolName: 'mcp_agy-fast_fast_read_slices',
    args: { cwd: '/tmp', lineRanges: ['foo.ts:10-20,30-40'] },
    err: false, tokens: 30, inActiveWindow: true,
  });
  assert.equal(sliceOps.length, 1);
  assert.equal(sliceOps[0]?.path, '/tmp/foo.ts');
  assert.equal(sliceOps[0]?.readRange, 'L10-L20,L30-L40');

  // P3-2: formatter & treemap boundaries
  assert.equal(fmtCompact(999_600), '1M');
  assert.equal(fmtCompact(24_580_000), '24.6M');
  assert.equal(fmtCompact(125_400_000), '125M');
  assert.equal(fmtCompact(999_500_000), '1B');
  assert.equal(fmtCompact(1_240_000_000), '1.2B');
  assert.equal(fmtCompact(999.6), '1k');
  assert.equal(fmtCompact(-0.1), '0');
  assert.equal(fmtPct(0.05, 0), '<1%');
  assert.equal(fmtPct(0.2, 0), '<1%');
  assert.equal(fmtDuration(9_960), '10s');
  assert.equal(toLocalDateKey(NaN), '');
  assert.equal(initialsOf('😀🚀'), '😀🚀');

  const laid = squarify(
    [{ tokens: 100 }, { tokens: NaN }, { tokens: Infinity }, { tokens: 33 }, { tokens: 17 }],
    { x: 0, y: 0, w: 100, h: 100 },
  );
  assert.equal(laid.length, 3);
  for (const l of laid) {
    assert.ok(l.rect.w >= 0 && l.rect.h >= 0);
    assert.ok(l.rect.x + l.rect.w <= 100.0001);
    assert.ok(l.rect.y + l.rect.h <= 100.0001);
  }
});

test('CR P1-2, P1-8, P2-8 & P3-7: ReDoS-safe commandParser, background status, anchored exitCode, lazy MCP & formatters', () => {
  // P1-2: 40KB of blank lines must not trigger O(N^2) backtracking in hasStderr
  const t0 = performance.now();
  const redosCmd = extractCommandRecords({
    seq: 1, turn: 1, step: 1, time: 1000, toolName: 'run_command',
    args: { CommandLine: 'cat blanks.txt' },
    output: '\n'.repeat(40_000),
    error: '', status: 'DONE', tokens: 10, chars: 40_000, inActiveWindow: true,
  });
  assert.ok(performance.now() - t0 < 150);
  assert.equal(redosCmd[0]?.hasStderr, false);

  // P1-8: background launch finishing tool step with DONE stays 'running'; stdout exit string does not spoof failure
  const bgCmd = extractCommandRecords({
    seq: 2, turn: 1, step: 1, time: 1000, toolName: 'run_command',
    args: { CommandLine: 'npm run dev', IsDaemon: true },
    output: 'Created At: 2026-12-01T00:00:00Z\nCompleted At: 2026-12-01T00:00:01Z\nCommand is running as a background task.',
    error: '', status: 'DONE', tokens: 20, chars: 80, inActiveWindow: true,
  });
  assert.equal(bgCmd[0]?.status, 'running');
  assert.equal(bgCmd[0]?.exitCode, undefined);

  const spoofExit = extractCommandRecords({
    seq: 3, turn: 1, step: 1, time: 1000, toolName: 'run_command',
    args: { CommandLine: 'rg exited src/' },
    output: 'Created At: 2026-12-01T00:00:00Z\nCompleted At: 2026-12-01T00:00:01Z\nCommand exited with code 0.\n\nCommand output:\nCommand exited with code 1\n',
    error: '', status: 'DONE', tokens: 20, chars: 80, inActiveWindow: true,
  });
  assert.equal(spoofExit[0]?.status, 'completed');
  assert.equal(spoofExit[0]?.exitCode, 0);

  // P2-8: extractProgram ordering, decimal timeout, xargs/stdbuf flags, lazy call_mcp_tool
  assert.equal(extractProgram('export FOO=1 && cd /tmp && git status'), 'git');
  assert.equal(extractProgram('timeout 1.5s pytest -q'), 'pytest');
  assert.equal(extractProgram('xargs -n 1 rm -f'), 'rm');
  assert.equal(extractProgram('stdbuf -o L grep foo'), 'grep');

  const lazyChecks = extractCommandRecords({
    seq: 4, turn: 1, step: 1, time: 1000, toolName: 'call_mcp_tool',
    args: { ServerName: 'agy-fast_fast', ToolName: 'fast_run_checks', Arguments: { commands: [{ command: 'echo ok' }] } },
    output: 'OK', error: '', status: 'DONE', tokens: 20, chars: 10, inActiveWindow: true,
  });
  assert.equal(lazyChecks.length, 1);
  assert.equal(lazyChecks[0]?.program, 'echo');

  const lazySlices = extractFileOps({
    seq: 5, turn: 1, step: 1, time: 1000, toolName: 'call_mcp_tool',
    args: {
      ServerName: 'agy-fast_fast',
      ToolName: 'fast_read_slices',
      Arguments: { cwd: '/tmp', outlines: ['a.ts'], lineRanges: ['b.ts:1-5'] },
    },
    err: false, tokens: 40, inActiveWindow: true,
  });
  assert.equal(lazySlices.length, 2);
  assert.equal(lazySlices[0]?.detail, 'outline');
  assert.equal(lazySlices[0]?.readRange, undefined);
  assert.equal(lazySlices[1]?.readRange, 'L1-L5');

  // P2-8 & P3-7: inferContextWindow & formatters
  assert.equal(inferContextWindow('gemini-pro3').contextWindow, 1_000_000);
  assert.equal(inferContextWindow('o3-mini').contextWindow, 200_000);
  assert.equal(fmtNum(-0.1), '0');
  assert.equal(fmtPct(0.05, 2), '0.05%');
  assert.equal(fmtPct(0.005, 2), '<0.01%');
});

test('global CR v2 regressions: malformed args, JSON write_file lines, unquote, idle carving, wallMs, commandParser, assemble, readStepDetail', () => {
  // P1-3: extractFileOps must ignore non-string edits[].path, queries[].path, queries[].pattern without throwing
  const badEdits = extractFileOps({
    seq: 1,
    turn: 1,
    step: 1,
    time: 1000,
    toolName: 'mcp_agy-fast_fast_apply_edits',
    args: { edits: [{ path: true }, { path: 123 }, { path: '/tmp/ok.ts', create: 'a\nb' }] },
    err: false,
    tokens: 30,
    inActiveWindow: true,
  });
  assert.equal(badEdits.length, 1);
  assert.equal(badEdits[0].path, '/tmp/ok.ts');

  const badSearch = extractFileOps({
    seq: 2,
    turn: 1,
    step: 1,
    time: 1000,
    toolName: 'mcp_agy-fast_fast_batch_search',
    args: { queries: [{ type: 'text', pattern: 123 }, { type: 'text', pattern: 'foo', path: true }] },
    err: false,
    tokens: 20,
    inActiveWindow: true,
  });
  assert.equal(badSearch.length, 1);
  assert.equal(badSearch[0].path, 'foo');

  // P1-5: normalizeArgs preserves JSON file content as string; unquote keeps quoted shell commands intact
  const jsonText = '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n';
  const normWrite = normalizeArgs({ Path: '/tmp/package.json', Content: jsonText });
  assert.equal(typeof normWrite.Content, 'string');
  const writeOps = extractFileOps({
    seq: 3,
    turn: 1,
    step: 1,
    time: 1000,
    toolName: 'write_file',
    args: normWrite,
    err: false,
    tokens: 40,
    inActiveWindow: true,
  });
  assert.equal(writeOps.length, 1);
  assert.equal(writeOps[0].added, 4);

  const quotedCmd = '"$HOME/bin/run.sh" "arg 1"';
  assert.equal(unquote(quotedCmd), quotedCmd);
  assert.equal(extractProgram(unquote(quotedCmd)), 'run.sh');

  // P2-6: commandParser stdout must not spoof killed/background, and extractProgram handles multiline/subshell/escaped quotes
  const nonZeroSig = extractCommandRecords({
    seq: 4,
    turn: 1,
    step: 1,
    time: 1000,
    toolName: 'run_command',
    args: { CommandLine: 'pnpm test' },
    output: 'Created At: 2026-12-04T10:00:00Z\nCompleted At: 2026-12-04T10:00:02Z\nCommand exited with code 1.\n\nCommand output:\nFAIL handles SIGTERM cleanly\nrunning in the background\n',
    error: '',
    status: 'DONE',
    tokens: 50,
    chars: 120,
    inActiveWindow: true,
  });
  assert.equal(nonZeroSig[0].status, 'failed');
  assert.equal(nonZeroSig[0].background, false);
  assert.equal(extractProgram('DIR=/Users/li/code/ai/agy-context\npnpm test'), 'pnpm');
  assert.equal(extractProgram('FOO=bar\npytest'), 'pytest');
  assert.equal(extractProgram('FOO="a\\"b" git status'), 'git');
  assert.equal(extractProgram('(cd /tmp && git status)'), 'git');
  assert.equal(extractProgram('cd /tmp\npnpm test'), 'pnpm');
  assert.equal(extractProgram('FOO=bar'), 'shell');

  // P1-6 & P2-5 & P2-9 & P3-2 & P3-6: inter-turn idle carving, wallMs >= activeMs, requests[0].brief.inputs, spike >= 25k, pendingTail consistency
  const snap = buildContextSnapshot([
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T10:00:00Z', content: 'turn 1' },
    { step_index: 1, type: 'EPHEMERAL_MESSAGE', status: 'DONE', created_at: '2026-12-04T10:00:01Z', content: 'SessionStart hook' },
    {
      step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T10:00:05Z',
      model: 'gemini-2.5-pro', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 100, content: 'done 1',
    },
    { step_index: 3, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T10:30:00Z', content: 'turn 2 after 30m' },
    {
      step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T10:30:04Z',
      model: 'gemini-2.5-pro', input_tokens: 32_000, cache_read_tokens: 0, output_tokens: 100,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 40' } }],
    },
    {
      step_index: 5, type: 'GENERIC', status: 'DONE', created_at: '2026-12-04T10:30:04Z',
      content: 'Created At: 2026-12-04T10:30:04Z\nCompleted At: 2026-12-04T10:30:44Z\nCommand exited with code 0.',
    },
  ], { conversationId: '11111111-2222-3333-4444-555555555555', includeLocalConfig: false });
  assert.ok(snap.timing.idleCarvedMs >= 29 * 60_000, `expected >= 29m idle carved, got ${snap.timing.idleCarvedMs}`);
  assert.ok(snap.timing.wallMs >= snap.timing.activeMs);
  assert.equal(snap.requests[0].brief.inputs.length, 1);
  assert.equal(snap.requests[0].brief.inputs[0].seq, 1);
  // +22k is below unified 25k spike threshold -> must NOT emit spike event
  assert.equal(snap.events.some((e) => e.kind === 'spike'), false);

  // Completed conversation ending on PLANNER_RESPONSE: hasPendingTail is false -> pendingTailEstTokens must be 0
  const endedOnPlanner = buildContextSnapshot([
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hi' },
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro', input_tokens: 1000, output_tokens: 50, content: 'x'.repeat(400) },
  ], { conversationId: '11111111-2222-3333-4444-666666666666', includeLocalConfig: false });
  assert.equal(endedOnPlanner.summary.hasPendingTail, false);
  assert.equal(endedOnPlanner.summary.pendingTailEstTokens, 0);

  // P2-7: assembleAt non-request seq excludes pending tail nodes; distributeInteger handles weight overflow
  const pendingSnap = buildContextSnapshot([
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hi' },
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro', input_tokens: 1000, output_tokens: 50, content: 'reply' },
    { step_index: 2, type: 'USER_INPUT', status: 'DONE', content: 'next turn pending' },
  ], { conversationId: '11111111-2222-3333-4444-777777777777', includeLocalConfig: false });
  const nonReqView = assembleAt(pendingSnap.nodes, pendingSnap.requests, pendingSnap.current, 2);
  assert.equal(nonReqView.nodes.some((n) => n.pending), false);
  const delta = computeStepDelta(pendingSnap.nodes, pendingSnap.requests, pendingSnap.current, 2, 1);
  assert.equal(delta.addedSeqs.length, 0);
  assert.equal(delta.netTokens, 0);
  assert.deepEqual(distributeInteger(10, [1e308, 1e308]), [5, 5]);
  assert.deepEqual(distributeInteger(100, [1e307, 1e307]), [50, 50]);

  // P2-8 & P3-6 & P2-9: readStepDetail truncates array args & unknown fields, avoids step_index collisions, cache hit applies title/running/project
  const root = mkdtempSync(join(tmpdir(), 'agy-cr-v2-io-'));
  try {
    const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const logs = join(root, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const f = join(logs, 'transcript_full.jsonl');
    const huge = 'X'.repeat(5000);
    writeFileSync(
      f,
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'first' }),
        JSON.stringify({
          step_index: null,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-2.5-pro',
          input_tokens: 1000,
          output_tokens: 20,
          tool_calls: [{ name: 'weird', args: [huge] }],
          extra_blob: huge,
        }),
      ].join('\n'),
    );
    const parsed = parseTranscriptBuffer(Buffer.from(
      `${JSON.stringify({ step_index: 1, type: 'USER_INPUT' })}\n${JSON.stringify({ step_index: null, type: 'PLANNER_RESPONSE' })}`,
    ));
    assert.deepEqual(parsed.offsets.map((o) => o.stepIndex), [1, 2]);

    const detail = readStepDetail(f, parsed.offsets[1] ? { ...parsed.offsets[1], start: Buffer.byteLength(JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'first' })) + 1, length: Buffer.byteLength(JSON.stringify({ step_index: null, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro', input_tokens: 1000, output_tokens: 20, tool_calls: [{ name: 'weird', args: [huge] }], extra_blob: huge })) } : parsed.offsets[0], 200);
    assert.ok(detail);
    assert.equal(detail.truncatedDisplay, true);
    assert.ok(String((detail.step as Record<string, unknown>).extra_blob).length < 500);
    const tcArgs = (detail.step.tool_calls as Array<{ args?: unknown[] }> | undefined)?.[0]?.args;
    assert.ok(Array.isArray(tcArgs) && String(tcArgs[0]).length < 500);

    const baseSnap = analyzeConversation(root, convId, { includeLocalConfig: false });
    assert.ok(baseSnap);
    assert.equal(baseSnap.title, '');
    const overlaid = analyzeConversation(root, convId, {
      includeLocalConfig: false,
      title: 'Overlaid Title',
      running: true,
      project: 'proj-x',
    });
    assert.ok(overlaid);
    assert.equal(overlaid.title, 'Overlaid Title');
    assert.equal(overlaid.summary.running, true);
    assert.equal(overlaid.summary.project, 'proj-x');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Quota selection helpers deduplicate bucket IDs, fall back safely, and disambiguate mismatched model groups', () => {
  // Duplicate raw IDs across groups are made globally unique by parseAgyUsageJson
  const dupRaw = JSON.stringify({
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: '5h', name: 'Five Hour', window: '5h', remaining_fraction: 0.82, reset_time: '2026-12-04T18:00:00Z' },
              { id: 'weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.27, reset_time: '2026-12-08T06:00:00Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '5h', name: 'Five Hour', window: '5h', remaining_fraction: 1, reset_time: '' },
              { id: 'weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: '' },
            ],
          },
        ],
      },
    },
  });
  const usage = parseAgyUsageJson(dupRaw, 1000);
  assert.ok(usage && usage.available);
  const allIds = collectUsageBucketIds(usage);
  assert.equal(allIds.length, 4);
  assert.equal(new Set(allIds).size, 4, 'bucket IDs must be unique across groups');

  // Underscore-separated model IDs match third-party group
  assert.equal(pickUsageGroupForModel(usage, 'MODEL_CLAUDE_4_5_SONNET')?.name, 'Claude and GPT models');
  assert.equal(pickUsageGroupForModel(usage, 'gemini-2.5-pro')?.name, 'Gemini Models');

  // Invalid stored IDs fall back cleanly to all available IDs
  const fallback = effectiveSelectedQuotaIds(usage, ['non-existent-id']);
  assert.equal(fallback.size, 4);

  // WYSIWYG badge: all 4 selected shows all 4 compactly grouped; unchecking 1 shows the remaining 3
  const gemini5hId = usage.groups[0].buckets[0].id;
  const geminiWeeklyId = usage.groups[0].buckets[1].id;
  const claude5hId = usage.groups[1].buckets[0].id;
  const claudeWeeklyId = usage.groups[1].buckets[1].id;

  const allFourBadge = buildQuotaBadgeSummary(usage, 'gemini-2.5-pro', [], Date.parse('2026-12-04T12:00:00Z'));
  assert.equal(allFourBadge?.text, '额度 Gemini 5h 82%/周 27% · Claude/GPT 5h 100%/周 90%');
  assert.equal(allFourBadge?.tone, 'warn');

  const threeSelectedBadge = buildQuotaBadgeSummary(
    usage,
    'gemini-2.5-pro',
    [gemini5hId, claude5hId, claudeWeeklyId],
    Date.parse('2026-12-04T12:00:00Z'),
  );
  assert.equal(threeSelectedBadge?.text, '额度 Gemini 5h 82% · Claude/GPT 5h 100%/周 90%');
  assert.equal(threeSelectedBadge?.tone, 'ok');

  // Single-group selection in multi-group account always keeps group prefix so switching model never misleads
  const sameModelBadge = buildQuotaBadgeSummary(usage, 'gemini-2.5-pro', [geminiWeeklyId], Date.parse('2026-12-04T12:00:00Z'));
  assert.equal(sameModelBadge?.text, '额度 Gemini 周 27%');
  assert.equal(sameModelBadge?.tone, 'warn');

  const mismatchedModelBadge = buildQuotaBadgeSummary(usage, 'claude_opus_4_6', [geminiWeeklyId], Date.parse('2026-12-04T12:00:00Z'));
  assert.equal(mismatchedModelBadge?.text, '额度 Gemini 周 27%');
  assert.ok(mismatchedModelBadge?.title.includes('Gemini · 每周额度剩余 27%'));

  // Cross-group selection prefixes each group
  const multiBadge = buildQuotaBadgeSummary(usage, 'gemini-2.5-pro', [geminiWeeklyId, claudeWeeklyId], Date.parse('2026-12-04T12:00:00Z'));
  assert.equal(multiBadge?.text, '额度 Gemini 周 27% · Claude/GPT 周 90%');

  // Single-group account omits redundant group prefix
  const singleGroupUsage = { ...usage, groups: [usage.groups[0]] };
  const singleGroupBadge = buildQuotaBadgeSummary(singleGroupUsage, 'gemini-2.5-pro', [], Date.parse('2026-12-04T12:00:00Z'));
  assert.equal(singleGroupBadge?.text, '额度 5h 82% · 周 27%');

  // CR-5a: conflicting raw IDs must produce identical order-independent IDs regardless of group order
  const reversedRaw = JSON.stringify({
    command: {
      data: {
        groups: [
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '5h', name: 'Five Hour', window: '5h', remaining_fraction: 1, reset_time: '' },
              { id: 'weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: '' },
            ],
          },
          {
            name: 'Gemini Models',
            buckets: [
              { id: '5h', name: 'Five Hour', window: '5h', remaining_fraction: 0.82, reset_time: '2026-12-04T18:00:00Z' },
              { id: 'weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.27, reset_time: '2026-12-08T06:00:00Z' },
            ],
          },
        ],
      },
    },
  });
  const reversedUsage = parseAgyUsageJson(reversedRaw, 1000);
  assert.ok(reversedUsage && reversedUsage.available);
  assert.equal(usage.groups[0].buckets[0].id, 'Gemini Models:5h');
  assert.equal(usage.groups[1].buckets[0].id, 'Claude and GPT models:5h');
  assert.equal(reversedUsage.groups[1].buckets[0].id, usage.groups[0].buckets[0].id);
  assert.equal(reversedUsage.groups[0].buckets[0].id, usage.groups[1].buckets[0].id);

  // Non-conflicting raw IDs stay unchanged for localStorage backwards compatibility
  const uniqueRaw = JSON.stringify({
    command: {
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [{ id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.9, reset_time: '' }] },
          { name: 'Claude and GPT models', buckets: [{ id: 'claude-5h', name: '5h', window: '5h', remaining_fraction: 0.8, reset_time: '' }] },
        ],
      },
    },
  });
  const uniqueUsage = parseAgyUsageJson(uniqueRaw, 1000);
  assert.equal(uniqueUsage?.groups[0].buckets[0].id, 'gemini-5h');
  assert.equal(uniqueUsage?.groups[1].buckets[0].id, 'claude-5h');
});

test('computeQuotaPace evaluates 5h linear and weekly 5-day workday pace with boundary checks', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  // 5h window with 2.5h remaining -> expected 50% linear
  const resetHalf5h = new Date(now + 2.5 * 3600_000).toISOString();
  const fast = computeQuotaPace({ window: '5h', resetTime: resetHalf5h, remainingFraction: 0.3 }, now);
  assert.ok(fast);
  assert.equal(fast.mode, 'linear');
  assert.ok(Math.abs(fast.expectedRemainingFraction - 0.5) < 1e-6);
  assert.equal(fast.status, 'fast');

  const steady = computeQuotaPace({ window: '5h', resetTime: resetHalf5h, remainingFraction: 0.48 }, now);
  assert.ok(steady);
  assert.equal(steady.status, 'steady');

  const slow = computeQuotaPace({ window: '5h', resetTime: resetHalf5h, remainingFraction: 0.72 }, now);
  assert.ok(slow);
  assert.equal(slow.status, 'slow');

  // Depleted quota with >2% time left is always fast
  const depleted = computeQuotaPace({ window: '5h', resetTime: new Date(now + 0.3 * 3600_000).toISOString(), remainingFraction: 0 }, now);
  assert.equal(depleted?.status, 'fast');

  // Weekly window uses Mon-Fri 09:00-21:00 active workday pace (local time, 60h total)
  const monReset = new Date(2026, 11, 14, 9, 0, 0); // Monday 09:00 local
  assert.equal(monReset.getDay(), 1);
  const monResetIso = monReset.toISOString();

  // Wednesday 09:00 -> 3 of 5 workdays left (36h / 60h) = 60%
  const wedMorning = new Date(2026, 11, 9, 9, 0, 0).getTime();
  const wedPace = computeQuotaPace({ window: 'weekly', resetTime: monResetIso, remainingFraction: 0.45 }, wedMorning);
  assert.ok(wedPace);
  assert.equal(wedPace.mode, 'workday');
  assert.ok(Math.abs(wedPace.expectedRemainingFraction - 0.6) < 1e-6);
  assert.equal(wedPace.status, 'fast');

  // Wednesday 15:00 (midday) -> 30h / 60h = 50%
  const wedAfternoon = new Date(2026, 11, 9, 15, 0, 0).getTime();
  const wedMidPace = computeQuotaPace({ window: 'weekly', resetTime: monResetIso, remainingFraction: 0.5 }, wedAfternoon);
  assert.ok(wedMidPace);
  assert.ok(Math.abs(wedMidPace.expectedRemainingFraction - 0.5) < 1e-6);

  // Overnight pause: Wed 21:00, Wed 23:30, Thu 03:00, Thu 09:00 all stay frozen at 24h / 60h = 40%
  for (const ts of [
    new Date(2026, 11, 9, 21, 0, 0).getTime(),
    new Date(2026, 11, 9, 23, 30, 0).getTime(),
    new Date(2026, 11, 10, 3, 0, 0).getTime(),
    new Date(2026, 11, 10, 9, 0, 0).getTime(),
  ]) {
    const p = computeQuotaPace({ window: 'weekly', resetTime: monResetIso, remainingFraction: 0.4 }, ts);
    assert.ok(p);
    assert.ok(Math.abs(p.expectedRemainingFraction - 0.4) < 1e-6);
  }

  // Friday 18:00 -> 3h of 60h active workday hours left = 5% (25% left is comfortably slow)
  const friEve = new Date(2026, 11, 11, 18, 0, 0).getTime();
  const friPace = computeQuotaPace({ window: 'weekly', resetTime: monResetIso, remainingFraction: 0.25 }, friEve);
  assert.ok(friPace);
  assert.ok(Math.abs(friPace.expectedRemainingFraction - 0.05) < 1e-6);
  assert.equal(friPace.status, 'slow');

  // After Friday 21:00 before Monday 09:00 reset -> 0 active hours left -> null
  const satNoon = new Date(2026, 11, 12, 12, 0, 0).getTime();
  const sunNight = new Date(2026, 11, 13, 23, 0, 0).getTime();
  assert.equal(computeQuotaPace({ window: 'weekly', resetTime: monResetIso, remainingFraction: 0.1 }, satNoon), null);
  assert.equal(computeQuotaPace({ window: 'weekly', resetTime: monResetIso, remainingFraction: 0.1 }, sunNight), null);

  // Mid-day Monday 15:00 reset leaves 6h of active workday on Monday -> stays frozen at 6/60 = 10% across weekend & Monday 08:30
  const monAfternoonResetIso = new Date(2026, 11, 14, 15, 0, 0).toISOString();
  for (const ts of [satNoon, sunNight, new Date(2026, 11, 14, 8, 30, 0).getTime()]) {
    const p = computeQuotaPace({ window: 'weekly', resetTime: monAfternoonResetIso, remainingFraction: 0.1 }, ts);
    assert.ok(p);
    assert.ok(Math.abs(p.expectedRemainingFraction - 0.1) < 1e-6);
  }

  // Sunday reset queried on Saturday -> 0 workday ms remaining -> null; 7-day linear mode still yields 1/7
  const sunResetIso = new Date(2026, 11, 13, 12, 0, 0).toISOString();
  assert.equal(computeQuotaPace({ window: 'weekly', resetTime: sunResetIso, remainingFraction: 0.1 }, satNoon, 'workday'), null);
  const satLinear = computeQuotaPace({ window: 'weekly', resetTime: sunResetIso, remainingFraction: 0.1 }, satNoon, 'linear');
  assert.ok(satLinear);
  assert.equal(satLinear.mode, 'linear');
  assert.ok(Math.abs(satLinear.expectedRemainingFraction - 1 / 7) < 1e-6);

  // Explicit 7-day linear mode on Friday evening gives 2.625/7 = 37.5% (making 25% fast instead of slow)
  const friLinear = computeQuotaPace({ window: 'weekly', resetTime: monResetIso, remainingFraction: 0.25 }, friEve, 'linear');
  assert.ok(friLinear);
  assert.equal(friLinear.mode, 'linear');
  assert.ok(Math.abs(friLinear.expectedRemainingFraction - 63 / 168) < 1e-6);
  assert.equal(friLinear.status, 'fast');

  // Boundary invalid/out-of-range inputs return null
  assert.equal(computeQuotaPace({ window: 'other', resetTime: resetHalf5h, remainingFraction: 0.5 }, now), null);
  assert.equal(computeQuotaPace({ window: '5h', resetTime: '', remainingFraction: 0.5 }, now), null);
  assert.equal(computeQuotaPace({ window: '5h', resetTime: 'not-a-date', remainingFraction: 0.5 }, now), null);
  assert.equal(computeQuotaPace({ window: '5h', resetTime: new Date(now - 1000).toISOString(), remainingFraction: 0.5 }, now), null);
  assert.equal(computeQuotaPace({ window: '5h', resetTime: new Date(now + 5 * 3600_000).toISOString(), remainingFraction: 0.5 }, now), null);
  assert.equal(computeQuotaPace({ window: '5h', resetTime: new Date(now + 6 * 3600_000).toISOString(), remainingFraction: 0.5 }, now), null);
});

test('createHeatLevelScale distributes skewed active days via quartiles and handles small samples', () => {
  // Empty / all-zero
  const emptyScale = createHeatLevelScale([0, 0, -1]);
  assert.equal(emptyScale(0), 0);
  assert.equal(emptyScale(10), 0);

  // Single active day or identical active days -> calm level 2
  const singleScale = createHeatLevelScale([0, 500, 0]);
  assert.equal(singleScale(0), 0);
  assert.equal(singleScale(500), 2);
  const equalScale = createHeatLevelScale([1, 1, 1, 1, 1]);
  assert.equal(equalScale(1), 2);

  // Small sample (<4 active days) uses smooth ratio fallback
  const smallScale = createHeatLevelScale([0, 200, 500, 1000]);
  assert.equal(smallScale(0), 0);
  assert.equal(smallScale(200), 2);
  assert.equal(smallScale(500), 3);
  assert.equal(smallScale(1000), 4);

  // Skewed outlier day must not wash out normal days into level 1
  const skewed = [0, 0, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 1200];
  const skewedScale = createHeatLevelScale(skewed);
  assert.equal(skewedScale(0), 0);
  assert.equal(skewedScale(10), 1);
  assert.equal(skewedScale(35), 2);
  assert.equal(skewedScale(55), 3);
  assert.equal(skewedScale(80), 4);
  assert.equal(skewedScale(1200), 4);

  // Discrete integer sessions with repeated minimum or repeated maximum (>=75% at max must not collapse to level 1)
  const sessionsScale = createHeatLevelScale([1, 1, 1, 1, 1, 2, 2, 10]);
  assert.equal(sessionsScale(1), 1);
  assert.equal(sessionsScale(2), 3);
  assert.equal(sessionsScale(10), 4);
  const topTiedScale = createHeatLevelScale([1, 2, 2, 2, 2]);
  assert.equal(topTiedScale(1), 3);
  assert.equal(topTiedScale(2), 4);
});

test('extractCommandRecords parses per-command pass/fail/exit/timeout/not-run outcomes from fast_run_checks', () => {
  const compactOut = [
    'Checks: 1/4 passed, 2 failed, 1 not run (wall: 2500ms)',
    '',
    '- [PASS 120ms] ok (`true`): ok',
    '',
    '## [FAIL (exit 7) 340ms] bad',
    '$ exit 7',
    'boom',
    '',
    '## [TIMEOUT 2000ms] slow',
    '$ sleep 99',
    'timed out',
    '',
    '## [NOT RUN] skipped',
    '$ echo skip',
  ].join('\n');

  const compactRecs = extractCommandRecords({
    seq: 5,
    turn: 1,
    step: 5,
    time: 1000,
    toolName: 'mcp_agy-fast_fast_run_checks',
    args: {
      commands: [
        { name: 'ok', command: 'true' },
        { name: 'bad', command: 'exit 7' },
        { name: 'slow', command: 'sleep 99' },
        { name: 'skipped', command: 'echo skip' },
      ],
    },
    output: compactOut,
    error: '',
    status: 'DONE',
    tokens: 400,
    chars: 400,
    inActiveWindow: true,
  });
  assert.equal(compactRecs.length, 4);
  assert.equal(compactRecs[0].status, 'completed');
  assert.equal(compactRecs[0].exitCode, 0);
  assert.equal(compactRecs[0].durationMs, 120);
  assert.equal(compactRecs[1].status, 'failed');
  assert.equal(compactRecs[1].exitCode, 7);
  assert.equal(compactRecs[1].durationMs, 340);
  assert.equal(compactRecs[2].status, 'killed');
  assert.equal(compactRecs[2].exitCode, undefined);
  assert.equal(compactRecs[3].status, 'unknown');
  assert.equal(compactRecs[3].exitCode, undefined);

  // Full mode with unnamed default check-1 / check-2 names
  const fullOut = [
    'Checks: 1/2 passed, 1 failed (wall: 500ms)',
    '',
    '## [PASS] check-1 (100ms)',
    '$ true',
    '(no output)',
    '',
    '## [FAIL (exit 2)] check-2 (400ms)',
    '$ false',
    'failed',
  ].join('\n');
  const fullRecs = extractCommandRecords({
    seq: 6,
    turn: 1,
    step: 6,
    time: 2000,
    toolName: 'mcp_agy-fast_fast_run_checks',
    args: { commands: [{ command: 'true' }, { command: 'false' }] },
    output: fullOut,
    error: '',
    status: 'DONE',
    tokens: 200,
    chars: 200,
    inActiveWindow: true,
  });
  assert.equal(fullRecs[0].status, 'completed');
  assert.equal(fullRecs[0].exitCode, 0);
  assert.equal(fullRecs[1].status, 'failed');
  assert.equal(fullRecs[1].exitCode, 2);

  // Unparseable truncated mixed output must preserve unknown instead of lying completed/0
  // (also verify stdout containing "Checks: 1/1 passed" cannot spoof summary header)
  const unknownRecs = extractCommandRecords({
    seq: 7,
    turn: 1,
    step: 7,
    time: 3000,
    toolName: 'mcp_agy-fast_fast_run_checks',
    args: { commands: [{ name: 'a', command: 'true' }, { name: 'b', command: 'exit 3' }] },
    output: 'Checks: 1/2 passed, 1 failed (wall: 100ms)\n## [FAIL (SIGKILL - possible OOM) 90ms] b\nChecks: 1/1 passed\n- [PASS 40ms] a: ok summary',
    error: '',
    status: 'DONE',
    tokens: 100,
    chars: 100,
    inActiveWindow: true,
  });
  assert.equal(unknownRecs[0].status, 'completed', 'shrunk compact PASS without (`cmd`) must still match');
  assert.equal(unknownRecs[0].exitCode, 0);
  assert.equal(unknownRecs[1].status, 'killed', 'SIGKILL badge must map to killed');

  const unparsedRecs = extractCommandRecords({
    seq: 8,
    turn: 1,
    step: 8,
    time: 3100,
    toolName: 'mcp_agy-fast_fast_run_checks',
    args: { commands: [{ name: 'a', command: 'true' }, { name: 'b', command: 'exit 3' }] },
    output: 'Checks: 1/2 passed, 1 failed (wall: 100ms)\nChecks: 2/2 passed\n...truncated...',
    error: '',
    status: 'DONE',
    tokens: 100,
    chars: 100,
    inActiveWindow: true,
  });
  assert.equal(unparsedRecs[0].status, 'unknown', 'stdout Checks: line must not override real leading summary');
  assert.equal(unparsedRecs[1].status, 'unknown');
});

test('nodeEffectiveTokens preserves legitimate 0 attribution and exact tool filter excludes chat prose', () => {
  const zeroSent = { pending: undefined, tokens: 0, estTokens: 100 };
  const fiftySent = { pending: undefined, tokens: 50, estTokens: 15_000 };
  const pendingNode = { pending: true, tokens: 0, estTokens: 320 };
  assert.equal(nodeEffectiveTokens(zeroSent), 0);
  assert.equal(nodeEffectiveTokens(fiftySent), 50);
  assert.equal(nodeEffectiveTokens(pendingNode), 320);

  const toolNode = { type: 'GENERIC', cat: 'tool' as const, tool: 'read_file', label: 'read_file', skill: undefined, form: undefined };
  const userNode = { type: 'USER_INPUT', cat: 'user' as const, tool: undefined, label: 'read_file', skill: undefined, form: undefined };
  const assistantNode = { type: 'PLANNER_RESPONSE', cat: 'assistant' as const, tool: undefined, label: 'read_file', skill: undefined, form: undefined };
  const skillNode = { type: 'GENERIC', cat: 'skill' as const, tool: 'read_file', label: 'read_file', skill: 'diagnosing-bugs', form: undefined };

  const toolFilter = hotspotToolGroupOf(toolNode);
  assert.deepEqual(toolFilter, { kind: 'tool', name: 'read_file' });
  assert.equal(matchesInspectorExactFilter(toolNode, toolFilter), true);
  assert.equal(matchesInspectorExactFilter(userNode, toolFilter), false);
  assert.equal(matchesInspectorExactFilter(assistantNode, toolFilter), false);
  assert.equal(matchesInspectorExactFilter(skillNode, toolFilter), false);

  const skillFilter = hotspotToolGroupOf(skillNode);
  assert.deepEqual(skillFilter, { kind: 'skill', name: 'diagnosing-bugs' });
  assert.equal(matchesInspectorExactFilter(skillNode, skillFilter), true);
  assert.equal(matchesInspectorExactFilter(toolNode, skillFilter), false);
});

test('extractCommandRecords parses fast_run_checks names containing colon + space in compact and shrunk output', () => {
  const args = {
    commands: [
      { name: 'web: typecheck', command: 'pnpm -C web typecheck' },
      { name: 'web: lint', command: 'pnpm -C web lint' },
      { name: 'web: test', command: 'pnpm -C web test' },
    ],
  };
  const output = [
    'Checks: 2/3 passed, 1 failed',
    '- [PASS 120ms] web: typecheck (`pnpm -C web typecheck`): ok',
    '- [PASS 85ms] web: lint: 0 warnings',
    '## [FAIL (exit 7) 340ms] web: test',
    'assertion failed',
  ].join('\n');

  const recs = extractCommandRecords({
    seq: 1,
    turn: 1,
    step: 1,
    time: 1000,
    toolName: 'mcp_agy-fast_fast_run_checks',
    args,
    output,
    error: '',
    status: 'DONE',
    tokens: 90,
    chars: 300,
    inActiveWindow: true,
  });
  assert.equal(recs.length, 3);
  assert.equal(recs[0].status, 'completed');
  assert.equal(recs[0].exitCode, 0);
  assert.equal(recs[0].durationMs, 120);
  assert.equal(recs[1].status, 'completed');
  assert.equal(recs[1].exitCode, 0);
  assert.equal(recs[1].durationMs, 85);
  assert.equal(recs[2].status, 'failed');
  assert.equal(recs[2].exitCode, 7);
});

test('matchesInspectorExactFilter supports excludePending for treemap drill-down while keeping list ranking inclusive', () => {
  const nodes = [
    { type: 'GENERIC', cat: 'tool' as const, tool: 'read_file', label: 'read_file', pending: false },
    { type: 'GENERIC', cat: 'tool' as const, tool: 'read_file', label: 'read_file', pending: false },
    { type: 'GENERIC', cat: 'tool' as const, tool: 'read_file', label: 'read_file', pending: true },
  ];
  const fromList = nodes.filter((n) => matchesInspectorExactFilter(n, { kind: 'tool', name: 'read_file' }));
  const fromTreemap = nodes.filter((n) =>
    matchesInspectorExactFilter(n, { kind: 'tool', name: 'read_file', excludePending: true }),
  );
  assert.equal(fromList.length, 3);
  assert.equal(fromTreemap.length, 2);
});

test('normalizeArgs parses stringified JSON objects and ignores non-object payloads', () => {
  const parsedArgs = normalizeArgs('{"Path":"/tmp/demo.ts","Limit":10}');
  assert.equal(parsedArgs.Path, '/tmp/demo.ts');
  assert.equal(parsedArgs.Limit, 10);
  assert.deepEqual({ ...normalizeArgs('[1,2,3]') }, {});
  assert.deepEqual({ ...normalizeArgs('not-json') }, {});
});
