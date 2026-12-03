import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildContextSnapshot,
  distributeInteger,
  estimateTextTokens,
  getLocalConfigRef,
  loadRuleDetail,
  parseTranscriptBuffer,
  projectNameFromWorkspaceRoot,
  readStepDetail,
  resolveProjectDisplay,
} from '../src/server/transcript.ts';
import { fmtDuration } from '../src/shared/format.ts';
import { extractCommandRecords, extractProgram, parseToolTimingFromOutput } from '../src/server/commandParser.ts';
import { extractFileOps } from '../src/server/fileOpsParser.ts';
import { assembleAt, computeStepDelta, dnaOf, timelineBandsOf } from '../src/shared/assemble.ts';
import { billedParts, reserveGeometry } from '../src/shared/categories.ts';
import { mapOf, squarify } from '../src/shared/treemap.ts';
import { buildFleetSnapshot } from '../src/server/fleet.ts';
import { buildInsightsSnapshot } from '../src/server/insights.ts';

test('estimateTextTokens and distributeInteger invariants', () => {
  assert.equal(estimateTextTokens(''), 0);
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.ok(estimateTextTokens('你好世界') >= 4);

  const alloc = distributeInteger(1000, [13, 29, 7, 51]);
  assert.equal(alloc.reduce((a, b) => a + b, 0), 1000);
  assert.ok(alloc.every((v) => v >= 0));
});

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

test('multi-turn transcript isolates skills, tracks timing & fileOps, and preserves 7-cat conservation', () => {
  const rawSteps = [
    {
      step_index: 0, type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-11-26T07:00:00Z',
      content: '<USER_REQUEST>\nMigrate UI and check skills\n</USER_REQUEST>',
    },
    {
      step_index: 1, type: 'EPHEMERAL_MESSAGE', status: 'DONE',
      source: 'SYSTEM_SDK', created_at: '2026-11-26T07:00:00Z',
      content: 'Memory status note injected at start.',
    },
    {
      step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-11-26T07:00:03Z', model: 'gemini-2.5-pro',
      input_tokens: 22000, cache_read_tokens: 0, output_tokens: 240,
      thinking: 'Let me read the plugin skill and source file.',
      tool_calls: [
        { name: 'read_file', args: { Path: '/workspace/.gemini/skills/plugin/SKILL.md' } },
        { name: 'read_file', args: { Path: '/tmp/foo.ts', StartLine: 1, EndLine: 100 } },
      ],
    },
    {
      step_index: 3, type: 'GENERIC', status: 'DONE',
      created_at: '2026-11-26T07:00:04Z',
      content: 'Created At: 2026-11-26T07:00:03Z\nCompleted At: 2026-11-26T07:00:04Z\n# Plugin Skill\n'.repeat(20),
    },
    {
      step_index: 4, type: 'GENERIC', status: 'DONE',
      created_at: '2026-11-26T07:00:05Z',
      content: 'Created At: 2026-11-26T07:00:03Z\nCompleted At: 2026-11-26T07:00:05Z\nexport const x = 1;\n'.repeat(40),
    },
    {
      step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-11-26T07:00:08Z', model: 'gemini-2.5-pro',
      input_tokens: 2500, cache_read_tokens: 22000, output_tokens: 180,
      content: 'Finished reviewing skill and foo.ts.',
      tool_calls: [],
    },
  ];

  const snap = buildContextSnapshot(rawSteps, { conversationId: 'conv-1', includeLocalConfig: false });
  assert.equal(snap.summary.currentPromptTokens, 24500);
  assert.equal(snap.requests.length, 2);

  // Strict 7-cat conservation on live current & every request
  const curSum = Object.values(snap.current).reduce((a, b) => a + b, 0);
  assert.equal(curSum, 24500);
  for (const r of snap.requests) {
    const rSum = r.system + r.checkpoint + r.user + r.inject + r.skill + r.assistant + r.tool;
    assert.equal(rSum, r.total);
  }

  // Skill isolation
  const skillNode = snap.nodes.find((n) => n.seq === 3);
  assert.equal(skillNode?.cat, 'skill');
  assert.equal(skillNode?.skill, 'plugin');
  assert.equal(snap.counts.skills, 1);
  assert.ok(snap.current.skill > 0);

  // Parallel tool busy union: [03..04] U [03..05] = 2000ms (NOT 3000ms!)
  assert.equal(snap.timing.toolBusyMs, 2000);
  assert.ok(snap.timing.activeMs > 0);

  // 3-line Step Brief on request 2
  const req2 = snap.requests[1];
  assert.equal(req2.brief.opener?.seq, 0);
  assert.equal(req2.brief.inputs.length, 2);
  assert.equal(req2.brief.response?.seq, 5);

  // Billed 8-slice conservation
  const slices = billedParts({
    current: snap.current,
    billedInputTokens: snap.summary.sessionTotalPromptTokens,
    outputTokens: snap.summary.totalOutputTokens,
    liveReasoning: snap.summary.liveReasoning,
    liveAnswers: snap.summary.liveAnswerTokens,
    liveCalls: snap.summary.liveCallTokens,
    genReasoning: snap.summary.generatedReasoning,
    genAnswers: snap.summary.generatedAnswerTokens,
    genCalls: snap.summary.generatedCallTokens,
  });
  const billedSum = slices.reduce((a, s) => a + s.value, 0);
  assert.equal(billedSum, snap.summary.totalBilledTokens);

  // Treemap + DNA + reserve geometry
  const liveView = assembleAt(snap.nodes, snap.requests, snap.current, null);
  const dna = dnaOf(liveView);
  assert.ok(dna.length >= 3);
  const bands = timelineBandsOf(liveView);
  assert.ok(bands.length >= 3);
  const cats = mapOf(liveView, (c) => c, (n) => `+${n}`);
  const laid = squarify(cats, { x: 0, y: 0, w: 400, h: 240 });
  assert.ok(laid.length > 0);
  const reserve = reserveGeometry(1_000_000, 65_536);
  assert.ok(reserve && reserve.threshold === 800_000);
});

test('checkpoint sets gone seq for pre-compaction assembly and exact cross-compaction delta', () => {
  const rawSteps = [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-26T07:00:00Z', content: 'old question' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-26T07:00:02Z',
      model: 'gemini-2.5-pro', input_tokens: 400000, cache_read_tokens: 100000, output_tokens: 500,
      content: 'old reply', tool_calls: [],
    },
    {
      step_index: 2, type: 'CHECKPOINT', status: 'DONE', created_at: '2026-11-26T07:00:10Z',
      input_tokens: 5000, cache_read_tokens: 505000, output_tokens: 7500,
      content: '# Resuming from compaction',
    },
    { step_index: 3, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-26T07:00:12Z', content: 'continue work' },
    {
      step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-26T07:00:15Z',
      model: 'gemini-2.5-pro', input_tokens: 34000, cache_read_tokens: 0, output_tokens: 300,
      content: 'continuing now',
    },
  ];

  const snap = buildContextSnapshot(rawSteps, { conversationId: 'conv-cp', includeLocalConfig: false });
  assert.equal(snap.checkpoints.length, 1);
  assert.equal(snap.checkpoints[0].savedTokens, 476000);
  assert.equal(snap.current.checkpoint, 7500);
  assert.equal(Object.values(snap.current).reduce((a, b) => a + b, 0), 34000);

  // Pre-compaction node has gone === 2
  const oldUser = snap.nodes.find((n) => n.seq === 0);
  assert.equal(oldUser?.gone, 2);

  // Time-travel assemble at seq 1 sees oldUser; at seq 4 excludes oldUser and includes checkpoint
  const beforeView = assembleAt(snap.nodes, snap.requests, snap.current, 1);
  assert.ok(beforeView.nodes.some((n) => n.seq === 0));
  assert.equal(beforeView.total, 500000);

  const afterView = assembleAt(snap.nodes, snap.requests, snap.current, 4);
  assert.ok(!afterView.nodes.some((n) => n.seq === 0));
  assert.ok(afterView.nodes.some((n) => n.seq === 2));
  assert.equal(afterView.total, 34000);

  // Cross-compaction delta
  const delta = computeStepDelta(snap.nodes, snap.requests, snap.current, 4, 1);
  assert.equal(delta.netTokens, 34000 - 500000);
  assert.ok(delta.removedSeqs.includes(0));
  assert.ok(delta.addedSeqs.includes(2));
});

test('multi-model orchestrator tracks switches and cold prefill without distortion', () => {
  const rawSteps = [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Plan and build' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
      model: 'gemini-2.5-pro', input_tokens: 25000, cache_read_tokens: 0, output_tokens: 400,
      tool_calls: [{ name: 'write_file', args: { Path: '/tmp/a.js', Content: 'x=1\n' } }],
    },
    { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Wrote file.' },
    {
      step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE',
      model: 'gemini-2.5-flash', input_tokens: 27000, cache_read_tokens: 0, output_tokens: 300,
      content: 'Done.',
    },
  ];
  const snap = buildContextSnapshot(rawSteps, { conversationId: 'conv-mm', includeLocalConfig: false });
  assert.equal(snap.summary.isMultiModel, true);
  assert.equal(snap.summary.modelSwitches, 1);
  assert.equal(snap.summary.switchColdPrefillTokens, 25000);
  assert.equal(Object.values(snap.current).reduce((a, b) => a + b, 0), 27000);
  assert.ok(snap.events.some((e) => e.kind === 'model'));
});

test('parseTranscriptBuffer skips torn final line and readStepDetail truncates oversized payload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-test-'));
  try {
    const file = join(dir, 'transcript_full.jsonl');
    const big = 'A'.repeat(2048);
    const lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hi' }),
      JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'DONE', content: big }),
      '{"step_index": 2, "broken',
    ].join('\n');
    writeFileSync(file, lines, 'utf-8');
    const parsed = parseTranscriptBuffer(Buffer.from(lines, 'utf-8'));
    assert.equal(parsed.rawSteps.length, 2);
    const detail = readStepDetail(file, parsed.offsets[1], 512);
    assert.ok(detail);
    assert.equal(detail.truncatedDisplay, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Fleet and Insights work against synthetic brain + swarm directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-brain-'));
  try {
    const c1 = '11111111-1111-1111-1111-111111111111';
    const c2 = '22222222-2222-2222-2222-222222222222';
    const logs1 = join(root, 'brain', c1, '.system_generated', 'logs');
    const swarmDir = join(root, 'brain', c1, '.system_generated', 'swarm');
    const logs2 = join(root, 'brain', c2, '.system_generated', 'logs');
    mkdirSync(logs1, { recursive: true });
    mkdirSync(swarmDir, { recursive: true });
    mkdirSync(logs2, { recursive: true });

    const nowIso = new Date().toISOString();
    writeFileSync(
      join(logs1, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Lead task' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
          model: 'gemini-2.5-pro', input_tokens: 15000, cache_read_tokens: 5000, output_tokens: 200,
          tool_calls: [
            {
              name: 'invoke_subagent',
              args: { Role: 'Worker A', TypeName: 'research', Prompt: 'Inspect module X thoroughly and report findings.' },
            },
          ],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: nowIso, content: `conversationId: ${c2}` }),
        JSON.stringify({
          step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
          model: 'gemini-2.5-pro', input_tokens: 16000, cache_read_tokens: 5000, output_tokens: 100,
          tool_calls: [
            { name: 'send_message', args: { Recipient: c2, Message: 'Please also verify edge case Y.' } },
          ],
        }),
        JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', created_at: nowIso, content: `Created At: ${nowIso}\nCompleted At: ${nowIso}\nMessage sent to "${c2}".` }),
        JSON.stringify({
          step_index: 5, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: nowIso,
          content: `[Message] timestamp=${nowIso} sender=${c2} priority=MESSAGE_PRIORITY_HIGH content=Verified edge case Y: all checks pass.`,
        }),
      ].join('\n'),
    );
    writeFileSync(
      join(logs2, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Research x' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
          model: 'gemini-2.5-flash', input_tokens: 8000, cache_read_tokens: 0, output_tokens: 120,
          content: 'Research complete',
        }),
        JSON.stringify({
          step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: nowIso,
          content: `[Message] timestamp=${nowIso} sender=${c1} priority=MESSAGE_PRIORITY_HIGH content=Please also verify edge case Y.`,
        }),
      ].join('\n'),
    );
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Test Swarm',
        members: {
          coordinator: { conversation_id: c1, role: 'coordinator' },
          worker1: { conversation_id: c2, role: 'worker' },
        },
      }),
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      JSON.stringify({ seq: 1, agent: 'coordinator', text: '@worker1 please check module', time: nowIso }) + '\n',
    );

    const fleet = await buildFleetSnapshot([root], c1);
    assert.equal(fleet.source, 'swarm');
    assert.equal(fleet.swarmTitle, 'Test Swarm');
    assert.equal(fleet.agents.length, 2);
    assert.ok(fleet.events.some((e) => e.kind === 'board'));
    assert.ok(fleet.events.some((e) => e.kind === 'delegation'));
    const delTask = fleet.tasks.find((t) => t.kind === 'subagent');
    assert.ok(delTask?.description?.includes('Inspect module X thoroughly'));
    assert.equal(delTask?.reply, 'Research complete');
    const msgEvs = fleet.events.filter((e) => e.kind === 'message');
    assert.equal(msgEvs.length, 1); // deduped against receiver SYSTEM_MESSAGE
    assert.equal(msgEvs[0]?.text, 'Please also verify edge case Y.');
    assert.equal(msgEvs[0]?.toId, c2);
    const repEvs = fleet.events.filter((e) => e.kind === 'report');
    assert.equal(repEvs.length, 1); // parent->child SYSTEM_MESSAGE is NOT mislabeled as report
    assert.equal(repEvs[0]?.text, 'Verified edge case Y: all checks pass.');

    const insights = buildInsightsSnapshot([root], { preset: '7d', currentConvId: c1 });
    assert.equal(insights.kpis.sessions, 2);
    assert.equal(insights.daily7.length, 7);
    assert.equal(insights.trend.length, 7);
    assert.equal(insights.trendUnit, 'day');
    assert.equal(insights.heatmap56.length, 56);
    assert.ok(insights.kpis.billedTokens >= 28000);
    assert.equal(
      insights.kpis.inputTokens + insights.kpis.cacheReadTokens + insights.kpis.outputTokens,
      insights.kpis.billedTokens,
    );
    assert.ok(insights.models.length >= 2);
    assert.ok((insights.toolTokenTally || []).length >= 1);

    const todayInsights = buildInsightsSnapshot([root], { preset: 'today', currentConvId: c1 });
    assert.equal(todayInsights.trendUnit, 'hour');
    assert.equal(todayInsights.trend.length, 24);

    const monthInsights = buildInsightsSnapshot([root], { preset: '30d', currentConvId: c1 });
    assert.equal(monthInsights.trendUnit, 'day');
    assert.equal(monthInsights.trend.length, 30);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fmtDuration rounds >= 1m cleanly and project display resolves workspace & worktree names without raw UUIDs', () => {
  assert.equal(fmtDuration(500), '500ms');
  assert.equal(fmtDuration(9_400), '9.4s');
  assert.equal(fmtDuration(59_600), '1m');
  assert.equal(fmtDuration(239_000), '4m'); // 3m 59s -> 4m
  assert.equal(fmtDuration(3_600_000), '1h');
  assert.equal(fmtDuration(3_900_000), '1h 5m');

  assert.equal(projectNameFromWorkspaceRoot('/Users/li/code/ai/agy-context'), 'agy-context');
  assert.equal(projectNameFromWorkspaceRoot('/Users/li/code/ai/agy-context/.worktrees/feat-x'), 'agy-context');

  const uuid = '7b69421c-7bd3-4e38-966a-b018e2bc6010';
  const resolvedWithWs = resolveProjectDisplay(uuid, '/Users/li/code/ai/agy-context');
  assert.equal(resolvedWithWs.name, 'agy-context');
  // Sibling conversation sharing the same projectId reuses the resolved workspace name
  const sibling = resolveProjectDisplay(uuid, '');
  assert.equal(sibling.name, 'agy-context');
  // Unseen UUID falls back cleanly without exposing raw UUID
  const unknown = resolveProjectDisplay('99999999-8888-7777-6666-555555555555', '');
  assert.equal(unknown.name, '未关联工作区');
});

test('getLocalConfigRef discovers workspace rules and loadRuleDetail enforces strict allowlist', () => {
  const ws = mkdtempSync(join(tmpdir(), 'ctx-ws-'));
  try {
    mkdirSync(join(ws, '.agent', 'rules'), { recursive: true });
    const agentsFile = join(ws, 'AGENTS.md');
    const customRule = join(ws, '.agent', 'rules', 'style.md');
    const secretFile = join(ws, '.env');
    writeFileSync(agentsFile, '# Workspace Rules\nAlways write tests.', 'utf-8');
    writeFileSync(customRule, '# Style Guide\nPrefer concise code.', 'utf-8');
    writeFileSync(secretFile, 'SECRET=12345', 'utf-8');

    const ref = getLocalConfigRef([ws]);
    const wsRules = ref.rules.filter((r) => r.scope === 'workspace');
    assert.equal(wsRules.length, 2);
    assert.ok(wsRules.some((r) => r.path === agentsFile));
    assert.ok(wsRules.some((r) => r.path === customRule));

    const loaded = loadRuleDetail(customRule, [ws]);
    assert.ok(loaded && loaded.found);
    assert.equal(loaded.scope, 'workspace');
    assert.ok(loaded.content.includes('Prefer concise code.'));

    // Arbitrary file not in discovered rules must be rejected
    assert.equal(loadRuleDetail(secretFile, [ws]), null);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
