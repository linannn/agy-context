import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeConversation,
  buildContextSnapshot,
  distributeInteger,
  estimateTextTokens,
  getLocalConfigRef,
  invalidateConversationDirCache,
  listRecentConversations,
  loadRuleDetail,
  parseTranscriptBuffer,
  peekConversationWorkspaceRoot,
  projectNameFromWorkspaceRoot,
  readStepDetail,
  resolveProjectDisplay,
} from '../src/server/transcript.ts';
import { fmtDuration } from '../src/shared/format.ts';
import { extractCommandRecords, extractProgram, parseToolTimingFromOutput } from '../src/server/commandParser.ts';
import { extractFileOps } from '../src/server/fileOpsParser.ts';
import { assembleAt, computeStepDelta, dnaOf, timelineBandsOf } from '../src/shared/assemble.ts';
import { billedParts, defaultCompactionThreshold, reserveGeometry } from '../src/shared/categories.ts';
import { mapOf, squarify } from '../src/shared/treemap.ts';
import { buildFleetSnapshot } from '../src/server/fleet.ts';
import { listChildConversations } from '../src/server/conversationService.ts';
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

test('Fleet snapshot cache hits on unchanged transcripts, invalidates on write/force, and dir scan cache invalidates cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-cache-'));
  try {
    const c1 = '33333333-3333-3333-3333-333333333333';
    const c2 = '44444444-4444-4444-4444-444444444444';
    const logs1 = join(root, 'brain', c1, '.system_generated', 'logs');
    mkdirSync(logs1, { recursive: true });
    const nowIso = new Date().toISOString();
    const t1Path = join(logs1, 'transcript_full.jsonl');
    const baseLines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Start' }),
      JSON.stringify({
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
        model: 'gemini-2.5-pro', input_tokens: 10000, cache_read_tokens: 0, output_tokens: 100, content: 'OK',
      }),
    ];
    writeFileSync(t1Path, baseLines.join('\n'));

    // Directory scan cache + explicit invalidation
    invalidateConversationDirCache();
    const list1 = listRecentConversations([root], 10);
    assert.equal(list1.length, 1);

    const logs2 = join(root, 'brain', c2, '.system_generated', 'logs');
    mkdirSync(logs2, { recursive: true });
    writeFileSync(
      join(logs2, 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Second' }),
    );
    // Still served from 6s dir cache before invalidation
    assert.equal(listRecentConversations([root], 10).length, 1);
    invalidateConversationDirCache();
    assert.equal(listRecentConversations([root], 10).length, 2);

    // Fleet snapshot cache hit, force bypass, and automatic mtime/size invalidation
    const f1 = await buildFleetSnapshot([root], c1);
    assert.ok(f1.etag && f1.etag.length > 0);
    const f2 = await buildFleetSnapshot([root], c1);
    assert.equal(f2, f1); // exact cached object reference
    const fForced = await buildFleetSnapshot([root], c1, { force: true });
    assert.notEqual(fForced, f1);
    assert.equal(fForced.etag, f1.etag);

    // Appending a new step changes file size -> fingerprint mismatch -> cache rebuilds
    writeFileSync(
      t1Path,
      [
        ...baseLines,
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Follow-up' }),
      ].join('\n'),
    );
    const f3 = await buildFleetSnapshot([root], c1);
    assert.notEqual(f3, fForced);
    assert.notEqual(f3.etag, f1.etag);

    // Newly created swarm directory invalidates cached non-swarm Fleet snapshot immediately
    assert.equal(f3.source, 'none');
    const swarmDir = join(root, 'brain', c1, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Late Swarm',
        members: {
          coordinator: { conversation_id: c1, role: 'coordinator' },
          helper: { conversation_id: c2, role: 'worker' },
        },
      }),
    );
    const f4 = await buildFleetSnapshot([root], c1);
    assert.equal(f4.source, 'swarm');
    assert.equal(f4.swarmTitle, 'Late Swarm');
    assert.equal(f4.agents.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('listChildConversations does not cache empty list on transient RPC failure', async () => {
  const parentId = '55555555-5555-5555-5555-555555555555';
  const childId = '66666666-6666-6666-6666-666666666666';
  let hits = 0;
  const srv = createServer((_req, res) => {
    hits += 1;
    if (hits === 1) {
      res.writeHead(500);
      res.end('boom');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        conversations: [
          {
            id: childId,
            annotations: { title: 'Child Reviewer' },
            metadata: { parentConversationId: parentId, rootConversationId: parentId },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        ],
      }),
    );
  });

  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  try {
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test';

    const first = await listChildConversations(parentId);
    assert.equal(first.length, 0);

    // Attempt 2 must NOT be served from a poisoned empty cache
    const second = await listChildConversations(parentId);
    assert.equal(second.length, 1);
    assert.equal(second[0]?.id, childId);
    assert.equal(second[0]?.title, 'Child Reviewer');
    assert.equal(hits, 2);

    // Attempt 3 within TTL hits cache without another RPC
    const third = await listChildConversations(parentId);
    assert.equal(third.length, 1);
    assert.equal(hits, 2);
  } finally {
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('peekConversationWorkspaceRoot ignores URL /home segments and probes real workspace cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-peek-'));
  try {
    const convId = '77777777-7777-7777-7777-777777777777';
    const logs = join(root, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const fakeDocs = Array.from(
      { length: 40 },
      (_, i) => `https://docs.corp.example.com/home/fcDocId_${i}?ro=false /home/web_server/app_${i}/logs`,
    ).join('\n');
    const repoPath = process.cwd();
    writeFileSync(
      join(logs, 'transcript_full.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        // Place the real path right after a newline (serialized as literal \n in JSONL)
        content: `${fakeDocs}\n${join(repoPath, 'package.json')}\n`,
      }),
    );

    const t0 = performance.now();
    const detected = peekConversationWorkspaceRoot(root, convId);
    const elapsed = performance.now() - t0;
    assert.equal(detected, repoPath);
    assert.ok(elapsed < 500, `Expected fast workspace peek without autofs stall, got ${elapsed.toFixed(1)}ms`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('compactionThreshold calibrates from real auto-compaction checkpoints and ignores manual early compactions', () => {
  assert.equal(defaultCompactionThreshold(1_000_000, 65_536), 500_000);
  assert.equal(defaultCompactionThreshold(200_000, 32_768), 143_232);

  // Manual early /compact at 120k on a 1M model must NOT lower the estimated 500k threshold
  const manualSteps = [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'start' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
      model: 'gemini-test-cal-a', input_tokens: 120_000, cache_read_tokens: 0, output_tokens: 200, content: 'ok',
    },
    { step_index: 2, type: 'CHECKPOINT', status: 'DONE', input_tokens: 2_000, cache_read_tokens: 118_000, output_tokens: 4_000, content: 'summary' },
    {
      step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE',
      model: 'gemini-test-cal-a', input_tokens: 30_000, cache_read_tokens: 0, output_tokens: 100, content: 'after',
    },
  ];
  const sManual = buildContextSnapshot(manualSteps, { conversationId: 'conv-manual-cp', includeLocalConfig: false });
  assert.equal(sManual.summary.compactionThreshold, 500_000);
  assert.equal(sManual.summary.compactionThresholdSource, 'estimated');

  // Auto-compaction at 515k on a 1M model calibrates to observed ~515k, dedupes re-parses, and computes multi-sample median
  const makeCpSteps = (model: string, beforeTokens: number) => [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'long session' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
      model, input_tokens: beforeTokens, cache_read_tokens: 0, output_tokens: 200, content: 'big',
    },
    { step_index: 2, type: 'CHECKPOINT', status: 'DONE', input_tokens: 2_000, cache_read_tokens: Math.max(0, beforeTokens - 2_000), output_tokens: 6_000, content: 'summary' },
    {
      step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE',
      model, input_tokens: 32_000, cache_read_tokens: 0, output_tokens: 100, content: 'resumed',
    },
  ];

  const sAuto1 = buildContextSnapshot(makeCpSteps('gemini-test-cal-b', 515_200), {
    conversationId: 'conv-auto-cp-1',
    includeLocalConfig: false,
  });
  assert.equal(sAuto1.summary.compactionThreshold, 515_000);
  assert.equal(sAuto1.summary.compactionThresholdSource, 'observed');
  assert.equal(sAuto1.summary.compactionThresholdSamples, 1);

  // Re-analyzing the exact same conversation+step must dedupe sampleKey
  const sAuto1Dup = buildContextSnapshot(makeCpSteps('gemini-test-cal-b', 515_200), {
    conversationId: 'conv-auto-cp-1',
    includeLocalConfig: false,
  });
  assert.equal(sAuto1Dup.summary.compactionThresholdSamples, 1);

  // Out-of-range (> contextWindow) checkpoint must be ignored
  const sOver = buildContextSnapshot(makeCpSteps('gemini-test-cal-b', 1_200_000), {
    conversationId: 'conv-auto-cp-over',
    includeLocalConfig: false,
  });
  assert.equal(sOver.summary.compactionThresholdSamples, 1);

  // Second sample -> even median: (515_200 + 521_200) / 2 = 518_200 -> rounds to 518_000
  const sAuto2 = buildContextSnapshot(makeCpSteps('gemini-test-cal-b', 521_200), {
    conversationId: 'conv-auto-cp-2',
    includeLocalConfig: false,
  });
  assert.equal(sAuto2.summary.compactionThreshold, 518_000);
  assert.equal(sAuto2.summary.compactionThresholdSamples, 2);

  // Third sample -> odd median of [511_000, 515_200, 521_200] = 515_200 -> 515_000
  const sAuto3 = buildContextSnapshot(makeCpSteps('gemini-test-cal-b', 511_000), {
    conversationId: 'conv-auto-cp-3',
    includeLocalConfig: false,
  });
  assert.equal(sAuto3.summary.compactionThreshold, 515_000);
  assert.equal(sAuto3.summary.compactionThresholdSamples, 3);

  // Cross-model isolation + parseCache hit refresh when another conversation later observes a checkpoint
  const root = mkdtempSync(join(tmpdir(), 'ctx-cal-cache-'));
  try {
    const cIdle = '88888888-8888-8888-8888-888888888888';
    const cComp = '99999999-9999-9999-9999-999999999999';
    mkdirSync(join(root, 'brain', cIdle, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(root, 'brain', cComp, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      join(root, 'brain', cIdle, '.system_generated', 'logs', 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hi' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
          model: 'gemini-test-cal-c', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 100, content: 'ok',
        }),
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'brain', cComp, '.system_generated', 'logs', 'transcript_full.jsonl'),
      makeCpSteps('gemini-test-cal-c', 514_000).map((x) => JSON.stringify(x)).join('\n'),
    );

    const beforeHit = analyzeConversation(root, cIdle, { includeLocalConfig: false });
    assert.equal(beforeHit?.summary.compactionThreshold, 500_000);
    assert.equal(beforeHit?.summary.compactionThresholdSource, 'estimated');

    // Parsing sibling conversation observes 514k for gemini-test-cal-c
    const sibling = analyzeConversation(root, cComp, { includeLocalConfig: false });
    assert.equal(sibling?.summary.compactionThreshold, 514_000);

    // parseCache hit on cIdle must automatically pick up the newly observed 514k threshold
    const afterHit = analyzeConversation(root, cIdle, { includeLocalConfig: false });
    assert.equal(afterHit?.summary.compactionThreshold, 514_000);
    assert.equal(afterHit?.summary.compactionThresholdSource, 'observed');
    assert.equal(afterHit?.summary.compactionThresholdSamples, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildInsightsSnapshot builds Monday-aligned dynamic heatmap clamped to [26, 52] weeks', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-hm-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
    const cRecent = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const recentDir = join(root, 'brain', cRecent, '.system_generated', 'logs');
    mkdirSync(recentDir, { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(recentDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Recent' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
          model: 'gemini-2.5-pro', input_tokens: 5000, cache_read_tokens: 0, output_tokens: 100, content: 'OK',
        }),
      ].join('\n'),
    );

    const snapMin = buildInsightsSnapshot([root], { preset: 'all', forceRefresh: true });
    assert.ok(snapMin.heatmap.length >= 25 * 7 + 1 && snapMin.heatmap.length <= 26 * 7);
    const firstDate = new Date(`${snapMin.heatmap[0].day}T00:00:00`);
    assert.equal(firstDate.getDay(), 1, 'heatmap must start on Monday');

    // Add a session 240 days ago -> expands between 26 and 52 weeks
    const cMid = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const midDir = join(root, 'brain', cMid, '.system_generated', 'logs');
    mkdirSync(midDir, { recursive: true });
    const d240 = new Date();
    d240.setDate(d240.getDate() - 240);
    const iso240 = d240.toISOString();
    writeFileSync(
      join(midDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso240, content: 'Old' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso240,
          model: 'gemini-2.5-pro', input_tokens: 8000, cache_read_tokens: 0, output_tokens: 100, content: 'OK',
        }),
      ].join('\n'),
    );
    const snapMid = buildInsightsSnapshot([root], { preset: 'all', forceRefresh: true });
    assert.ok(snapMid.heatmap.length >= 240 && snapMid.heatmap.length <= 52 * 7);
    assert.equal(new Date(`${snapMid.heatmap[0].day}T00:00:00`).getDay(), 1);

    // Add a session 500 days ago -> clamped to max 52 weeks
    const cAncient = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const ancDir = join(root, 'brain', cAncient, '.system_generated', 'logs');
    mkdirSync(ancDir, { recursive: true });
    const d500 = new Date();
    d500.setDate(d500.getDate() - 500);
    const iso500 = d500.toISOString();
    writeFileSync(
      join(ancDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso500, content: 'Ancient' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso500,
          model: 'gemini-2.5-pro', input_tokens: 9000, cache_read_tokens: 0, output_tokens: 100, content: 'OK',
        }),
      ].join('\n'),
    );
    const snapMax = buildInsightsSnapshot([root], { preset: 'all', forceRefresh: true });
    assert.ok(snapMax.heatmap.length >= 51 * 7 + 1 && snapMax.heatmap.length <= 52 * 7);
    assert.equal(new Date(`${snapMax.heatmap[0].day}T00:00:00`).getDay(), 1);
  } finally {
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    rmSync(root, { recursive: true, force: true });
  }
});
