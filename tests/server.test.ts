import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeConversation,
  buildContextSnapshot,
  distributeInteger,
  estimateTextTokens,
  getLocalConfigRef,
  inferContextWindow,
  invalidateConversationDirCache,
  listRecentConversations,
  loadRuleDetail,
  loadStepDetail,
  parseTranscriptBuffer,
  peekConversationPromptSnippet,
  peekConversationWorkspaceRoot,
  projectNameFromWorkspaceRoot,
  readStepDetail,
  resolveProjectDisplay,
  shortModelName,
} from '../src/server/transcript.ts';
import {
  extractSubagentDispatchSender,
  extractUserPreview,
  normalizeArgs,
  peekConversationIsSubagent,
  peekConversationSubagentInfo,
  unquote,
} from '../src/server/transcriptIO.ts';
import { createHeatLevelScale, fmtCompact, fmtDuration, fmtNum, fmtPct, initialsOf, toLocalDateKey } from '../src/shared/format.ts';
import { extractCommandRecords, extractProgram, parseToolTimingFromOutput } from '../src/server/commandParser.ts';
import { extractFileOps } from '../src/server/fileOpsParser.ts';
import {
  assembleAt,
  computeStepDelta,
  hotspotToolGroupOf,
  matchesInspectorExactFilter,
  nodeEffectiveTokens,
} from '../src/shared/assemble.ts';
import {
  canonicalProjectPathFromWorkspaceRoot,
  collectWorkspaceDirs,
  HOST_RULE_MAX_INLINE_BYTES,
  HOST_RULES_AGGREGATE_BUDGET_TOKENS,
  inferWorkspaceRoots,
} from '../src/server/workspaceConfig.ts';
import { accumulateRequestBreakdown, anchoredParts, defaultCompactionThreshold, emptyBreakdown, reserveGeometry } from '../src/shared/categories.ts';
import { mapOf, squarify } from '../src/shared/treemap.ts';
import {
  buildQuotaBadgeSummary,
  collectUsageBucketIds,
  computeQuotaPace,
  effectiveSelectedQuotaIds,
  fmtResetCountdown,
  pickUsageGroupForModel,
  shortGroupLabel,
} from '../src/shared/usageQuota.ts';
import { buildFleetSnapshot, hasSwarmForConversation } from '../src/server/fleet.ts';
import { createStaticAssetStore } from '../src/server/staticAssets.ts';
import {
  ensureConversationMeta,
  isConversationListSettled,
  isKnownTopLevelConversation,
  isTopLevelListLoaded,
  listChildConversations,
  refreshConversationList,
  resetConversationServiceForTests,
} from '../src/server/conversationService.ts';
import {
  buildInsightsSnapshot,
  flushInsightsDiskCacheForTests,
  resetInsightsStateForTests,
  resolveParentIdFromLedger,
  summarizeSessionSubagentUsage,
  syncSessionIntoInsights,
  triggerInsightsBackfill,
} from '../src/server/insights.ts';
import {
  flushUsageDiskCacheForTests,
  getUsageSnapshot,
  parseAgyUsageJson,
  resetUsageStateForTests,
  setUsageExecForTests,
} from '../src/server/usage.ts';
import { consumeReloadState } from '../src/client/hotReload.ts';
import {
  flushUiPrefsForTests,
  getUiPrefs,
  resetUiPrefsForTests,
  sanitizeQuotaBucketIds,
  updateUiPrefs,
} from '../src/server/prefs.ts';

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

  // Treemap + reserve geometry
  const liveView = assembleAt(snap.nodes, snap.requests, snap.current, null);
  assert.ok(liveView.nodes.length >= 2);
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
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
    resetInsightsStateForTests();
    invalidateConversationDirCache();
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
    for (const ag of fleet.agents) {
      assert.equal(
        ag.inputTokens + ag.cacheReadTokens + ag.outputTokens,
        ag.totalBilledTokens,
        'FleetAgent IO breakdown must strictly conserve totalBilledTokens',
      );
    }
    const rootAg = fleet.agents.find((a) => a.id === c1);
    const subAg = fleet.agents.find((a) => a.id === c2);
    assert.equal(rootAg?.inputTokens, 31_000);
    assert.equal(rootAg?.cacheReadTokens, 10_000);
    assert.equal(rootAg?.outputTokens, 300);
    assert.equal(subAg?.inputTokens, 8_000);
    assert.equal(subAg?.cacheReadTokens, 0);
    assert.equal(subAg?.outputTokens, 120);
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
    assert.equal(insights.kpis.sessions, 1, 'swarm/subagent child c2 must roll up into parent c1');
    assert.equal(insights.sessions.length, 1);
    assert.equal(insights.sessions[0].id, c1);
    assert.equal(insights.sessions[0].subagentCount, 1);
    assert.equal(insights.sessions[0].subagentBilledTokens, 8120);
    assert.equal(insights.sessions[0].billedTokens, insights.kpis.billedTokens);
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
    resetInsightsStateForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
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
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  resetConversationServiceForTests();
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
    resetConversationServiceForTests();
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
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
    resetInsightsStateForTests();
    invalidateConversationDirCache();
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
    resetInsightsStateForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('P0-3: workspace rules reject symlink escapes outside workspace while allowing in-workspace symlinks', () => {
  const outer = mkdtempSync(join(tmpdir(), 'ctx-sec-outer-'));
  const ws = mkdtempSync(join(tmpdir(), 'ctx-sec-ws-'));
  try {
    const secretFile = join(outer, 'id_rsa');
    writeFileSync(secretFile, 'PRIVATE KEY SECRET', 'utf-8');
    mkdirSync(join(ws, '.agent', 'rules'), { recursive: true });
    const realRule = join(ws, '.agent', 'rules', 'real.md');
    writeFileSync(realRule, '# Real internal rule\nSafe content.', 'utf-8');

    const escapeAgents = join(ws, 'AGENTS.md');
    const escapeSubRule = join(ws, '.agent', 'rules', 'escape.md');
    const safeLink = join(ws, 'GEMINI.md');
    symlinkSync(secretFile, escapeAgents);
    symlinkSync(secretFile, escapeSubRule);
    symlinkSync(realRule, safeLink);

    const ref = getLocalConfigRef([ws], true);
    const wsRules = ref.rules.filter((r) => r.scope === 'workspace');
    assert.ok(!wsRules.some((r) => r.path === escapeAgents));
    assert.ok(!wsRules.some((r) => r.path === escapeSubRule));
    assert.equal(loadRuleDetail(escapeAgents, [ws]), null);
    assert.equal(loadRuleDetail(escapeSubRule, [ws]), null);
    assert.equal(loadRuleDetail(secretFile, [ws]), null);

    // Internal symlink stays within workspace root and resolves cleanly
    assert.ok(wsRules.some((r) => r.path === safeLink || r.path === realRule));
    const loaded = loadRuleDetail(realRule, [ws]);
    assert.ok(loaded && loaded.found && loaded.content.includes('Safe content.'));
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
});

test('P0-4 & P0-5: blocks prototype pollution, prototype-key collisions, and extractUserPreview ReDoS', () => {
  const norm = normalizeArgs(JSON.parse('{"__proto__":{"polluted":true},"Path":"/tmp/a.ts"}'));
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(norm.Path, '/tmp/a.ts');

  const t0 = performance.now();
  const prev = extractUserPreview(`<USER_REQUEST>${' '.repeat(12_000)}`);
  assert.ok(performance.now() - t0 < 100, 'extractUserPreview must run in linear time');
  assert.ok(prev.includes('<USER_REQUEST>'));
  assert.equal(extractUserPreview('prefix <USER_REQUEST>  hello   world  </USER_REQUEST> suffix'), 'hello world');

  const root = mkdtempSync(join(tmpdir(), 'ctx-proto-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    const convId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    const logs = join(root, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(logs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'hi' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
          model: '__proto__', input_tokens: 5000, cache_read_tokens: 0, output_tokens: 100,
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'toString --help' } }],
        }),
        JSON.stringify({
          step_index: 2, type: 'GENERIC', status: 'DONE', created_at: nowIso,
          content: `Created At: ${nowIso}\nCompleted At: ${new Date(Date.now() + 500).toISOString()}\nCommand exited with code 0`,
        }),
      ].join('\n'),
    );

    const insights = buildInsightsSnapshot([root], { preset: '7d', forceRefresh: true });
    assert.equal(({} as Record<string, unknown>).tokens, undefined);
    assert.equal(({} as Record<string, unknown>).calls, undefined);
    const toStrRow = insights.cmdDurationTally?.find((c) => c.name === 'toString');
    assert.ok(toStrRow && typeof toStrRow.durationMs === 'number' && Number.isFinite(toStrRow.durationMs) && toStrRow.durationMs >= 400);
  } finally {
    resetInsightsStateForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('P0-2, P1-1, P1-2, P1-3, P1-4 & P2-11: conservation, off-by-one delta, liveReasoning, failed checkpoint & negative tokens', () => {
  const rawSteps = [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T00:00:00Z', content: 'turn 1' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T00:00:02Z',
      model: 'gemini-2.5-pro', input_tokens: 10000, cache_read_tokens: -50, output_tokens: 400,
      thinking: 'x'.repeat(20_000), content: 'short reply',
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/foo.ts' } }],
    },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-12-01T00:00:03Z', content: 'file body '.repeat(50) },
    // Failed CHECKPOINT must NOT split epochs or mark earlier steps gone
    { step_index: 3, type: 'CHECKPOINT', status: 'ERROR', created_at: '2026-12-01T00:00:04Z', error: 'timeout', content: '' },
    {
      step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T00:00:06Z',
      model: 'gemini-2.5-pro', input_tokens: 2000, cache_read_tokens: 10000, output_tokens: 200,
      content: 'final answer',
    },
  ];
  const snap = buildContextSnapshot(rawSteps, { conversationId: 'conv-invariants', includeLocalConfig: false });

  // P0-2: buildContextSnapshot must not inject recentConversations: []
  assert.equal('recentConversations' in snap, false);
  // P2-11: failed checkpoint does not create compaction or wipe step 0
  assert.equal(snap.checkpoints.length, 0);
  assert.equal(snap.nodes.find((n) => n.seq === 0)?.gone, undefined);
  assert.equal(snap.requests[0]?.cacheReadTokens, 0);
  // P1-3: thinking is counted only in generatedReasoning (removed unused liveReasoning field)
  assert.equal('liveReasoning' in snap.summary, false);
  assert.ok(snap.summary.generatedReasoning > 0);
  // P1-1: assembleAt for request excludes request's own seq; delta between req 4 and req 1 adds [1, 2, 3], not 4
  const at1 = assembleAt(snap.nodes, snap.requests, snap.current, 1);
  assert.ok(at1.nodes.some((n) => n.seq === 0));
  assert.ok(!at1.nodes.some((n) => n.seq === 1));
  const at4 = assembleAt(snap.nodes, snap.requests, snap.current, 4);
  assert.ok(at4.nodes.some((n) => n.seq === 1));
  assert.ok(at4.nodes.some((n) => n.seq === 2));
  assert.ok(!at4.nodes.some((n) => n.seq === 4));
  const delta = computeStepDelta(snap.nodes, snap.requests, snap.current, 4, 1);
  assert.ok(delta.addedSeqs.includes(1) && delta.addedSeqs.includes(2));
  assert.ok(!delta.addedSeqs.includes(4));

  // P1-2: anchoredParts strict conservation on small target
  const sevenEqual = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((key) => ({ key, color: '#000', value: 10 }));
  const anchored = anchoredParts(sevenEqual, 4);
  assert.equal(anchored.reduce((s, p) => s + p.value, 0), 4);

  // P1-4: actualFive === 0 && targetFive > 0 attributes remainder to system without fabricating 5 buckets
  const onlyPlanner = buildContextSnapshot(
    [
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'm1', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 0 },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'm2', input_tokens: 12_000, cache_read_tokens: 0, output_tokens: 0 },
    ],
    { conversationId: 'conv-p14', includeLocalConfig: false },
  );
  assert.equal(onlyPlanner.requests[1]?.system, 12_000);
  assert.equal(onlyPlanner.requests[1]?.user, 0);
  assert.equal(onlyPlanner.requests[1]?.tool, 0);

  // P1-4: model switch shrinking prompt below baseline scales proportionally without zeroing message categories
  const shrinkSwitch = buildContextSnapshot(
    [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hello '.repeat(200) },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'high-tok-model', input_tokens: 30_000, cache_read_tokens: 0, output_tokens: 200, content: 'answer '.repeat(100) },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'low-tok-model', input_tokens: 18_000, cache_read_tokens: 0, output_tokens: 100, content: 'ok' },
    ],
    { conversationId: 'conv-p14-shrink', includeLocalConfig: false },
  );
  const reqShrink = shrinkSwitch.requests[1]!;
  assert.ok(reqShrink.user > 0 && reqShrink.system > 0);
  assert.equal(
    reqShrink.system + reqShrink.checkpoint + reqShrink.user + reqShrink.inject + reqShrink.skill + reqShrink.assistant + reqShrink.tool,
    18_000,
  );
});

test('P1-5 & P1-8: v4 Insights slices cross-day KPIs by day, clamps custom range, and recovers from malformed cache', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-v4-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    const cacheDir = join(root, 'cache');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    // Seed malformed v12 disk cache entries (null hourly, invalid date, negative deletedAt, invalid parentId/childIds, __proto__)
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'insights-cache.v12.json'),
      JSON.stringify({
        version: 12,
        sessions: {
          bad: { id: 'bad', mtime: 1 },
          badDeletedAt: {
            id: 'badDeletedAt', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', deletedAt: -5,
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {},
          },
          badDate: {
            id: 'badDate', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x',
            daily: {
              '2025-99-99': {
                billedTokens: 1, inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, turns: 1, userTurns: 1,
                toolCalls: 0, llmCalls: 1, compactions: 0, activeMs: 0, llmMs: 0, toolBusyMs: 0, overheadMs: 0,
                idleCarvedMs: 0, wallMs: 0,
                billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
                skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {},
              },
            },
            hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {},
          },
          badHourly: {
            id: 'badHourly', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x',
            daily: {},
            hourly: { '2026-12-04 12': null },
            skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {},
          },
          badIsSubagent: {
            id: 'badIsSubagent', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', isSubagent: 'yes',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          'aaaa0000-0000-4000-8000-000000000001': {
            id: 'aaaa0000-0000-4000-8000-000000000001', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', parentId: 'aaaa0000-0000-4000-8000-000000000001',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          'aaaa0000-0000-4000-8000-000000000002': {
            id: 'aaaa0000-0000-4000-8000-000000000002', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', childIds: ['__proto__'],
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          'aaaa0000-0000-4000-8000-000000000003': {
            id: 'aaaa0000-0000-4000-8000-000000000003', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', parentId: 'not-a-valid-id',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          'aaaa0000-0000-4000-8000-000000000004': {
            id: 'aaaa0000-0000-4000-8000-000000000004', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', childIds: 'not-an-array',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          'aaaa0000-0000-4000-8000-000000000005': {
            id: 'aaaa0000-0000-4000-8000-000000000005', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', childIds: ['aaaa0000-0000-4000-8000-000000000005'],
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          __proto__: { hacked: true },
        },
      }),
    );

    const convId = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const logs = join(root, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });

    const todayDate = new Date();
    const twoDaysAgo = new Date(todayDate);
    twoDaysAgo.setDate(twoDaysAgo.getDate() - 2);
    const oldIso = twoDaysAgo.toISOString();
    const nowIso = todayDate.toISOString();

    writeFileSync(
      join(logs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: oldIso, content: 'day -2' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: oldIso,
          model: 'gemini-2.5-pro', input_tokens: 90_000, cache_read_tokens: 10_000, output_tokens: 500, content: 'old reply',
        }),
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'today followup' }),
        JSON.stringify({
          step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
          model: 'gemini-2.5-flash', input_tokens: 4_000, cache_read_tokens: 1_000, output_tokens: 100, content: 'new reply',
        }),
      ].join('\n'),
    );

    const todaySnap = buildInsightsSnapshot([root], { preset: 'today', forceRefresh: true });
    // Only 1 session exists -> synchronously refreshed, so backfill.running must be false (no double-indexing)
    assert.equal(todaySnap.backfill.running, false);
    assert.equal(todaySnap.kpis.billedTokens, 5_100);
    assert.equal(todaySnap.kpis.totalTurns, 1);
    assert.equal(todaySnap.models.length, 1);
    assert.equal(todaySnap.models[0]?.model, 'gemini-2.5-flash');
    assert.equal(
      todaySnap.tokenBreakdown.reduce((a, b) => a + b.value, 0),
      todaySnap.kpis.billedTokens,
    );
    assert.equal(
      todaySnap.trend.reduce((a, b) => a + b.billedTokens, 0),
      todaySnap.kpis.billedTokens,
    );

    const allSnap = buildInsightsSnapshot([root], { preset: 'all' });
    assert.equal(allSnap.kpis.billedTokens, 105_600);
    assert.equal(allSnap.kpis.totalTurns, 2);
    assert.equal(allSnap.models.length, 2);

    // Custom 2-day range strictly clamped to [from, to]
    const yestDate = new Date(todayDate);
    yestDate.setDate(yestDate.getDate() - 1);
    const yestKey = toLocalDateKey(yestDate.getTime());
    const todayKey = toLocalDateKey(todayDate.getTime());
    const customSnap = buildInsightsSnapshot([root], { preset: 'custom', from: yestKey, to: todayKey });
    assert.equal(customSnap.trend.length, 2);
    assert.equal(customSnap.trend[0]?.day, yestKey);
    assert.equal(customSnap.trend[1]?.day, todayKey);
    assert.equal(customSnap.kpis.billedTokens, 5_100);

    // Invalid custom dates safely fall back without NaN
    const badCustom = buildInsightsSnapshot([root], { preset: 'custom', from: 'not-a-date', to: 'also-bad' });
    assert.equal(badCustom.kpis.billedTokens, 105_600);
  } finally {
    resetInsightsStateForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    rmSync(root, { recursive: true, force: true });
  }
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

test('CR P1-3, P2-1, P2-2 & P2-8: parsedRoot beats 256KB cache, rejects .env symlink, truncates nested args/media & handles BOM', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-cr-io-'));
  const ws = mkdtempSync(join(tmpdir(), 'ctx-cr-ws-'));
  try {
    // P2-1: intra-root symlink pointing to .env (non-.md) must be rejected
    mkdirSync(join(ws, '.git'), { recursive: true });
    writeFileSync(join(ws, '.env'), 'API_SECRET=super-secret-value\n', 'utf-8');
    symlinkSync(join(ws, '.env'), join(ws, 'AGENTS.md'));
    const ref = getLocalConfigRef([ws], true);
    assert.ok(!ref.rules.some((r) => r.path === join(ws, 'AGENTS.md')));
    assert.equal(loadRuleDetail(join(ws, 'AGENTS.md'), [ws]), null);

    // P1-3 + P2-2 + P2-8: BOM + line 0 SYSTEM_MESSAGE + >256KB pad before workspace file op + huge nested args & media
    const convId = 'abababab-abab-abab-abab-abababababab';
    const logs = join(root, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const huge = 'Z'.repeat(600_000);
    const pad = 'P'.repeat(270_000);
    const repoPath = process.cwd();
    const wsFile = join(repoPath, 'package.json');
    const jsonl = `\uFEFF${[
      JSON.stringify({ step_index: -5, type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'session init hook' }),
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nCheck file\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, type: 'EPHEMERAL_MESSAGE', status: 'DONE', content: pad }),
      JSON.stringify({
        step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro',
        input_tokens: 1000, cache_read_tokens: 0, output_tokens: 50,
        tool_calls: [{ name: 'edit_file', args: { Path: wsFile, Edits: [{ Target: 'a', Replacement: huge }] } }],
        media: [{ mime_type: 'image/png', data: 'B'.repeat(20_000) }],
      }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', content: 'ok' }),
    ].join('\n')}`;
    writeFileSync(join(logs, 'transcript_full.jsonl'), jsonl, 'utf-8');

    // Warmup 256KB scan sees only padded EPHEMERAL_MESSAGE -> caches empty root
    assert.equal(peekConversationWorkspaceRoot(root, convId), '');
    // Full analyze parses beyond 256KB, finds repoPath, and overrides stale 256KB cache
    const snap = analyzeConversation(root, convId, { includeLocalConfig: false });
    assert.ok(snap);
    assert.equal(snap.summary.workspaceRoot, repoPath);
    assert.equal(peekConversationWorkspaceRoot(root, convId), repoPath);
    // Line 0 negative step_index clamped to lineIndex 0; null/empty step_index must NOT coerce to 0
    const nullStepBuf = Buffer.from(
      [
        JSON.stringify({ step_index: null, type: 'USER_INPUT', status: 'DONE', content: 'a' }),
        JSON.stringify({ step_index: '', type: 'USER_INPUT', status: 'DONE', content: 'b' }),
      ].join('\n'),
      'utf-8',
    );
    const parsedNull = parseTranscriptBuffer(nullStepBuf);
    assert.deepEqual(parsedNull.offsets.map((o) => o.stepIndex), [0, 1]);
    assert.equal(snap.nodes[0]?.seq, 0);
    assert.equal(peekConversationPromptSnippet(root, convId), 'Check file');

    // Deep nested tool_calls[].args, step.media, and loadStepDetail matchedTool.args are all truncated
    const plannerDetail = loadStepDetail(root, convId, 3);
    assert.ok(plannerDetail && plannerDetail.truncatedDisplay);
    const tc0 = plannerDetail.step.tool_calls?.[0];
    const editsArr = (tc0?.args as Record<string, unknown>)?.Edits as Array<{ Replacement: string }>;
    assert.ok(editsArr[0].Replacement.length < huge.length);
    assert.ok(String(plannerDetail.step.media?.[0]?.data || '').length < 10_000);

    const genericDetail = loadStepDetail(root, convId, 4);
    assert.ok(genericDetail && genericDetail.truncatedDisplay);
    const mtEdits = (genericDetail.matchedTool?.args?.Edits as Array<{ Replacement: string }>);
    assert.ok(mtEdits[0].Replacement.length < huge.length);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
});

test('CR P1-4, P1-5, P1-6, P1-7 & P2-7: prompt shrinkage, treemap conservation, parallel tool llmMs, live assembleAt & consecutive checkpoints', () => {
  // P1-4 + P1-5 + P1-6 + P1-7
  const rawSteps = [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T00:00:00Z', content: 'start' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T00:00:02Z',
      model: 'gemini-2.5-pro', input_tokens: 20_000, cache_read_tokens: 0, output_tokens: 200,
      content: 'running two parallel tools',
      tool_calls: [
        { name: 'read_file', args: { Path: '/tmp/a.ts' } },
        { name: 'read_file', args: { Path: '/tmp/b.ts' } },
      ],
    },
    {
      step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-12-01T00:00:32Z',
      content: 'Created At: 2026-12-01T00:00:02Z\nCompleted At: 2026-12-01T00:00:32Z\n' + 'A'.repeat(4000),
    },
    {
      step_index: 3, type: 'GENERIC', status: 'DONE', created_at: '2026-12-01T00:00:03Z',
      content: 'Created At: 2026-12-01T00:00:02Z\nCompleted At: 2026-12-01T00:00:03Z\n' + 'B'.repeat(4000),
    },
    {
      step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T00:00:35Z',
      // Same-model shrinkage: 20k -> 18k
      model: 'gemini-2.5-pro', input_tokens: 18_000, cache_read_tokens: 0, output_tokens: 150,
      content: 'done after shrinkage',
    },
    // Trailing pending user input after latest planner
    { step_index: 5, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T00:00:36Z', content: 'pending followup' },
  ];
  const snap = buildContextSnapshot(rawSteps, { conversationId: 'conv-shrink', includeLocalConfig: false });

  // P1-4 & P1-5: interval nodes are non-zero and mapOf(liveView) strictly conserves 18,000
  const toolNode2 = snap.nodes.find((n) => n.seq === 2);
  assert.ok(toolNode2 && toolNode2.tokens > 0);
  const liveView = assembleAt(snap.nodes, snap.requests, snap.current, null);
  assert.equal(liveView.total, 18_000);
  const cats = mapOf(liveView, (c) => c, (n) => `+${n}`);
  assert.equal(cats.reduce((acc, c) => acc + c.tokens, 0), 18_000);

  // P1-6: parallel tool 0 finished at 00:32, tool 1 at 00:03 -> Planner 2 @ 00:35 has llmMs === 3000 (not 32000)
  assert.equal(snap.requests[1]?.llmMs, 3000);

  // P1-7: live assembleAt excludes pending tail nodes so delta vs latestReq is exact 0 / []
  assert.ok(!liveView.nodes.some((n) => n.pending));
  const deltaVsLatest = computeStepDelta(snap.nodes, snap.requests, snap.current, null, 4);
  assert.deepEqual(deltaVsLatest.addedSeqs, []);
  assert.equal(deltaVsLatest.netTokens, 0);

  // P2-7: consecutive checkpoints do not cross each other to double-count savedTokens; failed checkpoint emits 'error'
  const cpSnap = buildContextSnapshot(
    [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hi' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro', input_tokens: 500_000, cache_read_tokens: 0, output_tokens: 10 },
      { step_index: 2, type: 'CHECKPOINT', status: 'DONE', input_tokens: 0, cache_read_tokens: 0, output_tokens: 5000, content: 'cp1' },
      { step_index: 3, type: 'CHECKPOINT', status: 'DONE', input_tokens: 0, cache_read_tokens: 0, output_tokens: 4000, content: 'cp2' },
      { step_index: 4, type: 'CHECKPOINT', status: 'ERROR', error: 'compact failed', content: '' },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro', input_tokens: 30_000, cache_read_tokens: 0, output_tokens: 10 },
    ],
    { conversationId: 'conv-double-cp', includeLocalConfig: false },
  );
  assert.equal(cpSnap.checkpoints.length, 2);
  assert.equal(cpSnap.checkpoints[0]?.afterTokens, 0);
  assert.equal(cpSnap.checkpoints[0]?.savedTokens, 0);
  assert.equal(cpSnap.checkpoints[1]?.beforeTokens, 0);
  assert.equal(cpSnap.checkpoints[1]?.afterTokens, 30_000);
  const failedCpEv = cpSnap.events.find((e) => e.seq === 4);
  assert.equal(failedCpEv?.kind, 'error');
});

test('CR P1-1, P1-9, P2-3, P2-5 & P2-6: hashed Fleet ETag, rootId swarm lookup, Insights v5 per-day tools & pagination guard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-cr-srv-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw
        ? (JSON.parse(raw) as { pageToken?: string; conversationId?: string; parentConversationId?: string })
        : {};
      if (req.url?.endsWith('/ListConversations')) {
        if (body.parentConversationId) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversations:
                body.parentConversationId === '33333333-3333-3333-3333-333333333333'
                  ? [
                      {
                        id: '44444444-4444-4444-4444-444444444444',
                        annotations: { title: 'Nested Subagent' },
                        metadata: {
                          parentConversationId: '33333333-3333-3333-3333-333333333333',
                          rootConversationId: '22222222-2222-2222-2222-222222222222',
                        },
                      },
                    ]
                  : [],
            }),
          );
          return;
        }
        if (!body.pageToken) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            conversations: [
              {
                id: '11111111-1111-1111-1111-111111111111',
                annotations: { title: 'Page 1 Conv' },
                metadata: {},
              },
            ],
            nextPageToken: 'page-2',
          }));
        } else {
          // Simulate mid-pagination page-2 failure
          res.writeHead(500);
          res.end('fail');
        }
        return;
      }
      if (req.url?.endsWith('/GetConversation')) {
        if (body.conversationId === '44444444-4444-4444-4444-444444444444') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: '44444444-4444-4444-4444-444444444444',
            annotations: { title: 'Nested Subagent' },
            metadata: {
              parentConversationId: '33333333-3333-3333-3333-333333333333',
              rootConversationId: '22222222-2222-2222-2222-222222222222',
            },
          }));
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
    resetConversationServiceForTests();

    // P2-5: mid-pagination page-2 failure must NOT mark topLevelIds authoritative (loaded stays false)
    await refreshConversationList(true);
    assert.equal(isTopLevelListLoaded(), false);
    assert.equal(isKnownTopLevelConversation('11111111-1111-1111-1111-111111111111'), true);

    // P1-1 & P2-6: Fleet ETag is fixed 32-char SHA-256 hex, and subagent of swarm worker resolves Swarm via rootId
    const coord = '22222222-2222-2222-2222-222222222222';
    const worker = '33333333-3333-3333-3333-333333333333';
    const nested = '44444444-4444-4444-4444-444444444444';
    const swarmDir = join(root, 'brain', coord, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    for (const id of [coord, worker, nested]) {
      const logs = join(root, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, 'transcript_full.jsonl'), JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: `hi ${id}` }));
    }
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: '中文多智能体协作标题',
        members: { w1: { conversation_id: worker, model: 'gemini-2.5-flash', role: 'worker' } },
      }),
    );
    const fleetSnap = await buildFleetSnapshot([root], nested, { force: true });
    assert.match(fleetSnap.etag || '', /^[0-9a-f]{32}$/);
    assert.equal(fleetSnap.swarmTitle, '中文多智能体协作标题');
    assert.equal(fleetSnap.rootId, coord);
    assert.equal(fleetSnap.source, 'hybrid');
    assert.deepEqual(
      fleetSnap.agents.map((a) => a.id).sort(),
      [coord, worker, nested].sort(),
    );

    // P1-9 & P2-3: Insights v5 per-day tools/skills/commands slicing + >4 session async backfill + disk reload
    const cacheDir = join(root, 'insights-cache');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    const now = new Date();
    const oldDate = new Date(now);
    oldDate.setDate(oldDate.getDate() - 3);
    const oldIso = oldDate.toISOString();
    const nowIso = now.toISOString();

    // Multi-day session: Day -3 used read_file + run_command (5s); Today used write_file only
    const multiId = '55555555-5555-5555-5555-555555555555';
    const multiLogs = join(root, 'brain', multiId, '.system_generated', 'logs');
    mkdirSync(multiLogs, { recursive: true });
    writeFileSync(
      join(multiLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: oldIso, content: 'old work' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: oldIso,
          model: 'gemini-2.5-pro', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 200,
          tool_calls: [
            { name: 'read_file', args: { Path: '/tmp/old.ts' } },
            { name: 'run_command', args: { CommandLine: 'npm test' } },
          ],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: oldIso, content: 'old file content' }),
        JSON.stringify({
          step_index: 3, type: 'GENERIC', status: 'DONE', created_at: oldIso,
          content: `Created At: ${oldIso}\nCompleted At: ${new Date(oldDate.getTime() + 5000).toISOString()}\nCommand exited with code 0`,
        }),
        JSON.stringify({ step_index: 4, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'today work' }),
        JSON.stringify({
          step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
          model: 'gemini-2.5-flash', input_tokens: 2_000, cache_read_tokens: 0, output_tokens: 100,
          tool_calls: [{ name: 'write_file', args: { Path: '/tmp/new.ts', Content: 'hi' } }],
        }),
        JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'DONE', created_at: nowIso, content: 'written' }),
      ].join('\n'),
    );

    // Add 3 more sessions (total 7 > 4 sync cap) to exercise async backfill + forceRefresh restart
    for (let k = 6; k <= 8; k++) {
      const id = `${k}${k}${k}${k}${k}${k}${k}${k}-${k}${k}${k}${k}-${k}${k}${k}${k}-${k}${k}${k}${k}-${k}${k}${k}${k}${k}${k}${k}${k}${k}${k}${k}${k}`;
      const l = join(root, 'brain', id, '.system_generated', 'logs');
      mkdirSync(l, { recursive: true });
      writeFileSync(
        join(l, 'transcript_full.jsonl'),
        JSON.stringify({
          step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
          model: 'gemini-2.5-flash', input_tokens: 500, cache_read_tokens: 0, output_tokens: 50,
        }),
      );
    }

    const first = buildInsightsSnapshot([root], { preset: 'today', forceRefresh: false });
    assert.equal(first.backfill.running, true);
    // Trigger forceRefresh while backfill is already running -> must restart cleanly and finish indexing all 7
    buildInsightsSnapshot([root], { preset: 'today', forceRefresh: true });
    for (let wait = 0; wait < 30; wait++) {
      const check = buildInsightsSnapshot([root], { preset: 'today' });
      if (!check.backfill.running && check.backfill.indexed === check.backfill.total) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    const todaySnap = buildInsightsSnapshot([root], { preset: 'today' });
    assert.equal(todaySnap.backfill.running, false);
    assert.equal(todaySnap.backfill.indexed, todaySnap.backfill.total);
    // P1-9: Today slice contains ONLY write_file, NOT Day -3's read_file or npm command!
    assert.ok(todaySnap.tools.some((t) => t.name === 'write_file'));
    assert.ok(!todaySnap.tools.some((t) => t.name === 'read_file'));
    assert.equal(todaySnap.commands.length, 0);
    assert.equal(todaySnap.cmdDurationTally.length, 0);

    // Flush debounced disk cache deterministically, reset memory, and verify v5 cache roundtrip reload
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    const reloaded = buildInsightsSnapshot([root], { preset: 'all' });
    assert.ok(reloaded.tools.some((t) => t.name === 'read_file'));
    assert.ok(reloaded.tools.some((t) => t.name === 'write_file'));
    assert.ok(reloaded.commands.some((c) => c.name === 'npm'));
  } finally {
    await flushInsightsDiskCacheForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetInsightsStateForTests();
    resetConversationServiceForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    rmSync(root, { recursive: true, force: true });
  }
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

test('global CR v2 regressions: >300 conversation pagination, strict child filter/pagination, unreadable insights skip, failed subagent task', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr-v2-srv-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const parentId = 'aaaaaaaa-1111-2222-3333-444444444444';
  let duplicateTokenMode = false;

  const makeUuid = (prefix: string, n: number) =>
    `${prefix}-${String(n).padStart(4, '0')}-4000-8000-${String(n).padStart(12, '0')}`;

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw
        ? (JSON.parse(raw) as { pageToken?: string; parentConversationId?: string; conversationId?: string })
        : {};
      if (req.url?.endsWith('/ListConversations')) {
        if (body.parentConversationId === parentId) {
          const page = body.pageToken ? Number(body.pageToken) : 0;
          const items = [];
          // Include a mismatched unrelated conversation on page 0 that MUST be filtered out
          if (page === 0) {
            items.push({
              id: '99999999-9999-9999-9999-999999999999',
              annotations: { title: 'Unrelated Conv' },
              metadata: {},
            });
          }
          const count = page === 0 ? 100 : 10;
          for (let i = 0; i < count; i++) {
            const idx = page * 100 + i;
            items.push({
              id: makeUuid('bbbbbbbb', idx),
              annotations: { title: `Child ${idx}` },
              metadata: { parentConversationId: parentId, rootConversationId: parentId },
            });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversations: items, nextPageToken: page === 0 ? '1' : '' }));
          return;
        }
        const page = body.pageToken ? Number(body.pageToken) : 0;
        if (duplicateTokenMode) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversations: [{ id: makeUuid('cccccccc', page), annotations: { title: `Dup ${page}` }, metadata: {} }],
              nextPageToken: '1',
            }),
          );
          return;
        }
        const items = [];
        for (let i = 0; i < 100; i++) {
          const idx = page * 100 + i;
          items.push({ id: makeUuid('dddddddd', idx), annotations: { title: `Top ${idx}` }, metadata: {} });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: items, nextPageToken: page < 3 ? String(page + 1) : '' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
    resetConversationServiceForTests();

    // P1-1: 400 conversations (4 pages) completes cleanly with loaded=true and settled=true
    await refreshConversationList(true);
    assert.equal(isTopLevelListLoaded(), true);
    assert.equal(isConversationListSettled(), true);
    assert.equal(isKnownTopLevelConversation(makeUuid('dddddddd', 0)), true);
    assert.equal(isKnownTopLevelConversation(makeUuid('dddddddd', 399)), true);

    // Duplicate nextPageToken must mark loaded=false instead of treating aborted pagination as complete
    duplicateTokenMode = true;
    await refreshConversationList(true);
    assert.equal(isTopLevelListLoaded(), false);
    duplicateTokenMode = false;

    // P2-1: listChildConversations filters out unrelated items and paginates >100 children
    const children = await listChildConversations(parentId, true);
    assert.equal(children.length, 110);
    assert.equal(children.some((c) => c.id === '99999999-9999-9999-9999-999999999999'), false);

    // P2-2: Non-file transcript directory + unreadable transcript + malformed type do not crash or loop Insights backfill
    const cacheDir = join(root, 'insights-cache');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    // 1) Directory named transcript_full.jsonl -> statOf ignores it
    const dirId = 'e1111111-1111-4111-8111-111111111111';
    mkdirSync(join(root, 'brain', dirId, '.system_generated', 'logs', 'transcript_full.jsonl'), { recursive: true });
    // 2) Five unreadable transcript files (> 4 sync quickIndexed cap) to exercise async backfill + failedIndexMap skip
    const unreadableFiles: string[] = [];
    for (let k = 1; k <= 5; k++) {
      const uid = `e222222${k}-2222-4222-8222-222222222222`;
      const uLogs = join(root, 'brain', uid, '.system_generated', 'logs');
      mkdirSync(uLogs, { recursive: true });
      const uFile = join(uLogs, 'transcript_full.jsonl');
      writeFileSync(uFile, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `secret ${k}` }));
      chmodSync(uFile, 0o000);
      unreadableFiles.push(uFile);
    }
    // 3) Malformed step with object type `{ toString: null }` + valid step
    const badTypeId = 'e3333333-3333-4333-8333-333333333333';
    const badTypeLogs = join(root, 'brain', badTypeId, '.system_generated', 'logs');
    mkdirSync(badTypeLogs, { recursive: true });
    writeFileSync(
      join(badTypeLogs, 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 0, type: { toString: null }, status: { toString: null }, content: 'weird' }),
    );
    // 4) Failed invoke_subagent without child transcript -> Fleet task status must be 'failed'
    const failSubId = 'e4444444-4444-4444-8444-444444444444';
    const failSubLogs = join(root, 'brain', failSubId, '.system_generated', 'logs');
    mkdirSync(failSubLogs, { recursive: true });
    writeFileSync(
      join(failSubLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'run agent' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro',
          input_tokens: 1000, output_tokens: 40,
          tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Failed Worker', TypeName: 'research', Prompt: 'do x' } }],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'ERROR', error: 'quota exceeded', content: '' }),
      ].join('\n'),
    );

    try {
      const ins1 = buildInsightsSnapshot([root], { preset: 'all' });
      assert.equal(ins1.backfill.running, true);
      for (let wait = 0; wait < 25; wait++) {
        const poll = buildInsightsSnapshot([root], { preset: 'all' });
        if (!poll.backfill.running) break;
        await new Promise((r) => setTimeout(r, 35));
      }
      // Second call must stay idle (no infinite backfill loop on >=5 unreadable sessions)
      const ins2 = buildInsightsSnapshot([root], { preset: 'all' });
      assert.equal(ins2.backfill.running, false);
      assert.ok(ins2.sessions.some((s) => s.id === badTypeId));

      // forceRefresh preserves failedIndexMap entries recorded during top-4 sync pass; after backfill settles, non-force stays idle
      buildInsightsSnapshot([root], { preset: 'all', forceRefresh: true });
      for (let wait = 0; wait < 25; wait++) {
        const poll = buildInsightsSnapshot([root], { preset: 'all' });
        if (!poll.backfill.running) break;
        await new Promise((r) => setTimeout(r, 35));
      }
      const ins3 = buildInsightsSnapshot([root], { preset: 'all' });
      assert.equal(ins3.backfill.running, false);

      const fleetSnap = await buildFleetSnapshot([root], failSubId, { force: true });
      assert.equal(fleetSnap.tasks.length, 1);
      assert.equal(fleetSnap.tasks[0].status, 'failed');
    } finally {
      for (const f of unreadableFiles) chmodSync(f, 0o644);
    }
  } finally {
    await flushInsightsDiskCacheForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetInsightsStateForTests();
    resetConversationServiceForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Insights v6 preserves core stats for deleted sessions while excluding them from session details', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-del-ledger-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    const cacheDir = join(root, 'cache');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    const repoRoot = process.cwd();
    const expectedRepoName = projectNameFromWorkspaceRoot(repoRoot);

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const baseTs = Math.max(todayStart.getTime() + 1_000, Date.now() - 60_000);
    const iso1 = new Date(baseTs).toISOString();
    const iso2 = new Date(baseTs + 10_000).toISOString();
    const iso3 = new Date(baseTs + 20_000).toISOString();

    const c1 = '11111111-1111-4111-8111-111111111111';
    const c2 = '22222222-2222-4222-8222-222222222222';
    const c3 = '33333333-3333-4333-8333-333333333333';
    const c1Dir = join(root, 'brain', c1, '.system_generated', 'logs');
    const c2Dir = join(root, 'brain', c2, '.system_generated', 'logs');
    const c3Dir = join(root, 'brain', c3, '.system_generated', 'logs');
    mkdirSync(c1Dir, { recursive: true });
    mkdirSync(c2Dir, { recursive: true });

    const c1Lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso1, content: 'Secret alpha prompt' }),
      JSON.stringify({
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso2, model: 'gemini-2.5-pro',
        input_tokens: 12_000, cache_read_tokens: 8_000, output_tokens: 500,
        tool_calls: [
          { name: 'read_file', args: { Path: join(repoRoot, 'package.json') } },
          { name: 'read_file', args: { Path: '/Users/li/.gemini/config/skills/alpha-skill/SKILL.md' } },
          { name: 'run_command', args: { CommandLine: 'git status' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso3, content: '{"name":"agy-context"}' }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', created_at: iso3, content: '# Alpha Skill\ninstructions' }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', created_at: iso3, content: 'Command exited with code 0.\nM a.ts' }),
    ].join('\n');

    const c2Lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso1, content: 'Live beta prompt' }),
      JSON.stringify({
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso2, model: 'gemini-2.5-pro',
        input_tokens: 5_000, cache_read_tokens: 0, output_tokens: 200,
        tool_calls: [{ name: 'read_file', args: { Path: join(root, 'untracked.ts') } }],
      }),
    ].join('\n');

    const c1File = join(c1Dir, 'transcript_full.jsonl');
    writeFileSync(c1File, c1Lines);
    writeFileSync(join(c2Dir, 'transcript_full.jsonl'), c2Lines);
    const c1OrigStat = statSync(c1File);

    // Warm recentDirCache BEFORE c3 exists, then sync c3 directly as /api/session does
    listRecentConversations([root], 0);
    mkdirSync(c3Dir, { recursive: true });
    const c3Lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso1, content: 'Fresh gamma prompt' }),
      JSON.stringify({
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso2, model: 'gemini-2.5-pro',
        input_tokens: 3_000, cache_read_tokens: 0, output_tokens: 100,
      }),
    ].join('\n');
    const c3File = join(c3Dir, 'transcript_full.jsonl');
    writeFileSync(c3File, c3Lines);
    const c3Stat = statSync(c3File);
    const snap3 = analyzeConversation(root, c3, { includeLocalConfig: false });
    assert.ok(snap3);
    syncSessionIntoInsights(root, c3, snap3, c3Stat.mtimeMs, c3Stat.size);

    // Sync c1 directly as /api/session does, and index c2 via buildInsightsSnapshot
    const snap1 = analyzeConversation(root, c1, { includeLocalConfig: false });
    assert.ok(snap1);
    syncSessionIntoInsights(root, c1, snap1, c1OrigStat.mtimeMs, c1OrigStat.size);

    // Without forceRefresh (and without manual dir cache clear), c3 must NOT be misclassified as deleted
    const withFresh = buildInsightsSnapshot([root], { preset: 'today' });
    assert.equal(withFresh.kpis.deletedSessions, 0, 'newly synced session must not be marked deleted by stale dir cache');
    assert.ok(withFresh.sessions.some((s) => s.id === c3 && s.lastUser.includes('Fresh gamma')));

    // Clean up c3 before testing deletion/restoration of c1 & c2
    rmSync(join(root, 'brain', c3), { recursive: true, force: true });
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    const before = buildInsightsSnapshot([root], { preset: 'today', forceRefresh: true });
    assert.equal(before.kpis.sessions, 2);
    assert.equal(before.kpis.activeSessions, 2);
    assert.equal(before.kpis.deletedSessions, 0);
    assert.equal(before.sessions.length, 2);
    const totalBilledBefore = before.kpis.billedTokens;
    const totalToolsBefore = before.kpis.toolCalls;
    const totalActiveMsBefore = before.kpis.activeMs;
    await flushInsightsDiskCacheForTests();

    // Unreadable brain dir must NOT mark live sessions as deleted
    const brainRoot = join(root, 'brain');
    chmodSync(brainRoot, 0o000);
    try {
      invalidateConversationDirCache();
      const unreadableSnap = buildInsightsSnapshot([root], { preset: 'today' });
      assert.equal(unreadableSnap.kpis.deletedSessions, 0, 'unreadable brain dir must not misclassify live sessions');
      assert.equal(unreadableSnap.sessions.length, 2);
    } finally {
      chmodSync(brainRoot, 0o755);
    }

    // Delete c1 from disk (simulating Antigravity DeleteConversation) and simulate server restart
    rmSync(join(root, 'brain', c1), { recursive: true, force: true });
    invalidateConversationDirCache();
    resetInsightsStateForTests();

    const after = buildInsightsSnapshot([root], { preset: 'today', forceRefresh: true });
    assert.equal(after.kpis.sessions, 2);
    assert.equal(after.kpis.activeSessions, 1);
    assert.equal(after.kpis.deletedSessions, 1);
    assert.equal(after.kpis.billedTokens, totalBilledBefore);
    assert.equal(after.kpis.toolCalls, totalToolsBefore);
    assert.equal(after.kpis.activeMs, totalActiveMsBefore);
    assert.ok(after.projects.some((p) => p.name === expectedRepoName), 'deleted session project must remain in project tally');
    assert.ok(after.skills.some((sk) => sk.name === 'alpha-skill'), 'deleted session skill must remain in skill tally');
    assert.ok(after.tools.some((tl) => tl.name === 'read_file'), 'deleted session tool must remain in tool tally');
    assert.ok(after.commands.some((cm) => cm.name === 'git'), 'deleted session command must remain in command tally');
    assert.equal(after.sessions.length, 1);
    assert.equal(after.sessions[0].id, c2);
    for (const refs of Object.values(after.categoryTopSessions)) {
      assert.ok((refs || []).every((r) => r.id !== c1), 'deleted session must not appear in drilldown session refs');
    }

    // Verify persisted v12 cache marks c1 deleted and redacts prompt text
    await flushInsightsDiskCacheForTests();
    const rawCache = JSON.parse(readFileSync(join(cacheDir, 'insights-cache.v12.json'), 'utf-8'));
    assert.equal(rawCache.version, 12);
    assert.ok(rawCache.sessions[c1].deletedAt > 0);
    assert.equal(rawCache.sessions[c1].lastUser, '');
    assert.equal(rawCache.sessions[c1].firstSnippet, '');
    assert.equal(rawCache.sessions[c1].projectName, expectedRepoName);

    // Restoring c1 with IDENTICAL mtime/size via background backfill must re-index and restore prompt snippets
    mkdirSync(c1Dir, { recursive: true });
    writeFileSync(c1File, c1Lines);
    utimesSync(c1File, c1OrigStat.atime, c1OrigStat.mtime);
    invalidateConversationDirCache();
    triggerInsightsBackfill([root], false);
    for (let wait = 0; wait < 20; wait++) {
      const check = buildInsightsSnapshot([root], { preset: 'today' });
      if (!check.backfill.running && check.sessions.length === 2) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const restored = buildInsightsSnapshot([root], { preset: 'today' });
    assert.equal(restored.kpis.deletedSessions, 0);
    assert.equal(restored.kpis.activeSessions, 2);
    assert.equal(restored.sessions.length, 2);
    const restoredC1 = restored.sessions.find((s) => s.id === c1);
    assert.ok(restoredC1 && restoredC1.lastUser.includes('Secret alpha prompt'), 'revived session must restore redacted prompt text');
    assert.ok(restoredC1.title.includes('Secret alpha prompt'), 'revived session must restore title snippet');
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Account usage module parses agy usage --json, supports SWR cache, coalescing, and graceful fallback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-usage-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevAgyBin = process.env.AGY_BIN;
  try {
    const cacheDir = join(root, 'cache');
    const fakeBin = join(root, 'fake-agy');
    const nonExecBin = join(root, 'non-exec-agy');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n');
    chmodSync(fakeBin, 0o755);
    writeFileSync(nonExecBin, '#!/bin/sh\nexit 0\n');
    chmodSync(nonExecBin, 0o644);
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;

    // 1. Parser normalizes epoch reset_time, extracts JSON amid logs, rejects null/bool/empty fractions, supports TSV fallback
    const sampleJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          description: 'Shared quota',
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.27, reset_time: '2026-12-08T06:11:02Z' },
                { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1.4, reset_time: '2026-12-04T12:54:30Z' },
                { id: 'bad-null', name: 'Null Bucket', window: 'other', remaining_fraction: null },
                { id: 'bad-empty', name: 'Empty Bucket', window: 'other', remaining_fraction: '' },
                { id: 'bad-bool', name: 'Bool Bucket', window: 'other', remaining_fraction: true },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              ],
            },
          ],
        },
      },
    });
    const parsed = parseAgyUsageJson(`warn: noisy stderr\n${sampleJson}`, 12345);
    assert.ok(parsed && parsed.available);
    assert.equal(parsed.groups.length, 2);
    assert.equal(parsed.groups[0].buckets.length, 2, 'null/empty/boolean fractions must be ignored');
    assert.equal(parsed.groups[0].buckets[1].remainingFraction, 1);
    assert.equal(parsed.groups[1].buckets[0].resetTime, '');
    assert.equal(parseAgyUsageJson('not json at all'), null);

    const tsvFallback = parseAgyUsageJson(
      JSON.stringify({
        response: 'Gemini Models\tFive Hour Limit Remaining\t82%\t2026-12-04T12:54:30Z\nGemini Models\tWeekly Limit Remaining\t27%\t1970-01-01T00:00:00Z\n',
      }),
      999,
    );
    assert.ok(tsvFallback && tsvFallback.available);
    assert.equal(tsvFallback.groups[0].buckets.length, 2);
    assert.equal(tsvFallback.groups[0].buckets[0].remainingFraction, 0.82);
    assert.equal(tsvFallback.groups[0].buckets[1].resetTime, '');

    // 2. Missing or non-executable CLI degrades cleanly without throwing
    resetUsageStateForTests();
    process.env.AGY_BIN = join(root, 'does-not-exist-agy');
    const missing = await getUsageSnapshot(false);
    assert.equal(missing.available, false);
    assert.equal(missing.reason, 'cli_not_found');

    resetUsageStateForTests();
    process.env.AGY_BIN = nonExecBin;
    const nonExec = await getUsageSnapshot(false);
    assert.equal(nonExec.available, false);
    assert.equal(nonExec.reason, 'cli_not_found');

    // 2b. Malformed disk cache (remainingFraction: null / '') is rejected strictly
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'usage-cache.v1.json'),
      JSON.stringify({
        version: 1,
        snapshot: {
          available: true,
          fetchedAt: Date.now(),
          groups: [{ name: 'Gemini Models', buckets: [{ id: 'g', name: 'Bad', window: '5h', remainingFraction: null, resetTime: '' }] }],
        },
      }),
    );
    resetUsageStateForTests();
    process.env.AGY_BIN = fakeBin;
    let failCount = 0;
    setUsageExecForTests(async () => {
      failCount++;
      throw new Error('backend offline');
    });
    const failedFirst = await getUsageSnapshot(false);
    assert.equal(failedFirst.available, false, 'malformed disk cache must be discarded');
    assert.equal(failedFirst.reason, 'exec_error');
    assert.equal(failCount, 1);
    const failedBackoff = await getUsageSnapshot(false);
    assert.equal(failedBackoff.available, false);
    assert.equal(failCount, 1, 'failure backoff must suppress immediate CLI re-execution');

    // 3. Coalescing + TTL caching + disk persistence
    resetUsageStateForTests();
    process.env.AGY_BIN = fakeBin;
    let execCount = 0;
    setUsageExecForTests(async () => {
      execCount++;
      await new Promise((r) => setTimeout(r, 25));
      return { stdout: sampleJson, stderr: '' };
    });

    const [u1, u2] = await Promise.all([getUsageSnapshot(false), getUsageSnapshot(false)]);
    assert.equal(execCount, 1, 'concurrent callers must coalesce');
    assert.equal(u1.available, true);
    assert.equal(u2.groups.length, 2);

    const u3 = await getUsageSnapshot(false);
    assert.equal(execCount, 1, 'TTL cache hit must not re-execute CLI');
    assert.equal(u3.available, true);
    await flushUsageDiskCacheForTests();

    // 4. Stale disk cache triggers SWR (immediate stale return + background refresh)
    const stalePayload = JSON.parse(readFileSync(join(cacheDir, 'usage-cache.v1.json'), 'utf-8'));
    stalePayload.snapshot.fetchedAt = Date.now() - 10 * 60_000;
    stalePayload.snapshot.groups[0].buckets[0].remainingFraction = 0.11;
    writeFileSync(join(cacheDir, 'usage-cache.v1.json'), JSON.stringify(stalePayload));

    resetUsageStateForTests();
    let swrCalls = 0;
    setUsageExecForTests(async () => {
      swrCalls++;
      return { stdout: sampleJson, stderr: '' };
    });
    const swrSnap = await getUsageSnapshot(false);
    assert.equal(swrSnap.available, true);
    assert.equal(swrSnap.stale, true);
    assert.equal(swrSnap.groups[0].buckets[0].remainingFraction, 0.11);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(swrCalls, 1, 'SWR must refresh in background');
    const freshSnap = await getUsageSnapshot(false);
    assert.equal(freshSnap.stale, undefined);
    assert.equal(freshSnap.groups[0].buckets[0].remainingFraction, 0.27);

    // 5. Execution error preserves cached snapshot with stale flag
    setUsageExecForTests(async () => {
      throw new Error('network timeout');
    });
    const errSnap = await getUsageSnapshot(true);
    assert.equal(errSnap.available, true);
    assert.equal(errSnap.stale, true);
    assert.equal(errSnap.reason, 'exec_error');
  } finally {
    await flushUsageDiskCacheForTests();
    resetUsageStateForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    if (prevAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgyBin;
    rmSync(root, { recursive: true, force: true });
  }
});

test('External CR regressions: subagent error with UUID, day-sliced session cards, swarm board sentinel, fleet RPC cache guard, JSON string args, and uppercase .MD rules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-ext-cr-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;

  let failChildRpc = true;
  const rpcRootId = 'aaaa1111-1111-4111-8111-111111111111';
  const rpcChildId = 'bbbb2222-2222-4222-8222-222222222222';
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      if (req.url?.endsWith('/ListConversations') && body.parentConversationId === rpcRootId) {
        if (failChildRpc) {
          res.statusCode = 500;
          res.end('transient error');
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            conversations: [
              {
                id: rpcChildId,
                metadata: { parentConversationId: rpcRootId, rootConversationId: rpcRootId },
                annotations: { title: 'Recovered Child' },
                state: { runState: 'RUN_STATE_IDLE' },
              },
            ],
          }),
        );
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ conversations: [] }));
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
    resetInsightsStateForTests();
    resetConversationServiceForTests();
    invalidateConversationDirCache();

    // P3-7: normalizeArgs parses stringified JSON args objects
    const parsedArgs = normalizeArgs('{"Path":"/tmp/demo.ts","Limit":10}');
    assert.equal(parsedArgs.Path, '/tmp/demo.ts');
    assert.equal(parsedArgs.Limit, 10);
    assert.deepEqual({ ...normalizeArgs('[1,2,3]') }, {});
    assert.deepEqual({ ...normalizeArgs('not-json') }, {});

    // P3-8: getLocalConfigRef picks up uppercase .MD rule files
    const wsDir = join(root, 'ws-rules');
    mkdirSync(join(wsDir, '.agent', 'rules'), { recursive: true });
    writeFileSync(join(wsDir, '.agent', 'rules', 'UPPER.MD'), '# Uppercase rule\nAlways verify.');
    const cfg = getLocalConfigRef([wsDir], true);
    assert.ok(
      cfg.rules.some((r) => r.path.endsWith('UPPER.MD')),
      'uppercase .MD rule file must be discovered',
    );

    // P1-1: invoke_subagent with status === ERROR and a UUID in output must yield taskStatus === 'failed'
    const errParentId = 'cccc3333-3333-4333-8333-333333333333';
    const errChildId = 'dddd4444-4444-4444-8444-444444444444';
    const errParentLogs = join(root, 'brain', errParentId, '.system_generated', 'logs');
    const errChildLogs = join(root, 'brain', errChildId, '.system_generated', 'logs');
    mkdirSync(errParentLogs, { recursive: true });
    mkdirSync(errChildLogs, { recursive: true });
    writeFileSync(
      join(errParentLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'spawn worker' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro',
          input_tokens: 1000, output_tokens: 50,
          tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Timed Out Worker', TypeName: 'research', Prompt: 'work' } }],
        }),
        JSON.stringify({
          step_index: 2, type: 'GENERIC', status: 'ERROR', error: 'timeout',
          content: JSON.stringify({ conversationId: errChildId }),
        }),
      ].join('\n'),
    );
    writeFileSync(
      join(errChildLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'work' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro', input_tokens: 500, output_tokens: 20, content: 'partial' }),
      ].join('\n'),
    );
    const errFleet = await buildFleetSnapshot([root], errParentId, { force: true });
    assert.equal(errFleet.tasks.length, 1);
    assert.equal(errFleet.tasks[0].status, 'failed');
    assert.equal(errFleet.events.find((e) => e.kind === 'delegation')?.status, 'failed');

    // P2-3 & P2-5: Native Swarm board.jsonl broadcasts use __all__/__board__ sentinels instead of rootId
    const swarmCoordId = 'eeee5555-5555-4555-8555-555555555555';
    const swarmWorkerId = 'ffff6666-6666-4666-8666-666666666666';
    const swarmDir = join(root, 'brain', swarmCoordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Test Swarm',
        members: {
          worker1: { conversation_id: swarmWorkerId, role: 'reviewer' },
        },
      }),
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 1, agent: 'coordinator', text: 'General announcement', time: '2026-12-04T10:00:00Z' }),
        JSON.stringify({ seq: 2, agent: 'coordinator', text: '@all please sync', time: '2026-12-04T10:01:00Z' }),
      ].join('\n'),
    );
    assert.equal(hasSwarmForConversation([root], swarmCoordId, true), true);
    assert.equal(hasSwarmForConversation([root], swarmWorkerId, true), true);
    const swarmFleet = await buildFleetSnapshot([root], swarmCoordId, { force: true });
    const plainBoard = swarmFleet.events.find((e) => e.id === 'board-1');
    const allBoard = swarmFleet.events.find((e) => e.id === 'board-2');
    assert.equal(plainBoard?.toId, '__board__');
    assert.equal(plainBoard?.toName, 'Board');
    assert.equal(allBoard?.toId, '__all__');
    assert.equal(allBoard?.toName, '@all');

    // P2-4: transient listChildConversations failure must NOT poison fleetSnapCache
    const rpcRootLogs = join(root, 'brain', rpcRootId, '.system_generated', 'logs');
    mkdirSync(rpcRootLogs, { recursive: true });
    writeFileSync(
      join(rpcRootLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'root' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro', input_tokens: 1000, output_tokens: 10 }),
      ].join('\n'),
    );
    const degradedFleet = await buildFleetSnapshot([root], rpcRootId, { force: false });
    assert.equal(degradedFleet.agents.length, 1);
    failChildRpc = false;
    const recoveredFleet = await buildFleetSnapshot([root], rpcRootId, { force: false });
    assert.ok(
      recoveredFleet.agents.some((a) => a.id === rpcChildId),
      'fleet snapshot after RPC recovery must not serve stale 20s degraded cache',
    );

    // P1-2 & CR-1: cross-day session card metrics in 'today' range match today's slice (including LLM request steps, not tool calls)
    const crossId = '99997777-7777-4777-8777-777777777777';
    const crossLogs = join(root, 'brain', crossId, '.system_generated', 'logs');
    mkdirSync(crossLogs, { recursive: true });
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayIso = new Date(Math.max(todayStart.getTime() + 5_000, Date.now() - 30_000)).toISOString();
    const yestIso = new Date(todayStart.getTime() - 12 * 3_600_000).toISOString();
    writeFileSync(
      join(crossLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: yestIso, content: 'yesterday heavy work' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: yestIso, model: 'gemini-2.5-pro', input_tokens: 900_000, cache_read_tokens: 0, output_tokens: 5_000 }),
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', status: 'DONE', created_at: todayIso, content: 'today tiny follow-up' }),
        JSON.stringify({
          step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: todayIso, model: 'gemini-2.5-pro',
          input_tokens: 4_000, cache_read_tokens: 1_000, output_tokens: 100,
          tool_calls: [
            { name: 'read_file', args: { Path: '/tmp/a.ts' } },
            { name: 'read_file', args: { Path: '/tmp/b.ts' } },
            { name: 'read_file', args: { Path: '/tmp/c.ts' } },
          ],
        }),
        JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', created_at: todayIso, content: 'file a' }),
        JSON.stringify({ step_index: 5, type: 'GENERIC', status: 'DONE', created_at: todayIso, content: 'file b' }),
        JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'DONE', created_at: todayIso, content: 'file c' }),
      ].join('\n'),
    );
    resetInsightsStateForTests();
    invalidateConversationDirCache();
    const todayInsights = buildInsightsSnapshot([root], { preset: 'today', forceRefresh: true });
    const crossCardToday = todayInsights.sessions.find((s) => s.id === crossId);
    assert.ok(crossCardToday);
    assert.equal(crossCardToday.billedTokens, 5_100, 'today session card billedTokens must reflect today slice');
    assert.equal(crossCardToday.turns, 1, 'today session card turns must reflect today slice');
    assert.equal(crossCardToday.steps, 1, 'today session card steps must count LLM requests, not tool/user steps');
    assert.equal(crossCardToday.toolCalls, 3, 'today session card toolCalls must count today tools');
    const allInsights = buildInsightsSnapshot([root], { preset: 'all' });
    const crossCardAll = allInsights.sessions.find((s) => s.id === crossId);
    assert.ok(crossCardAll);
    assert.equal(crossCardAll.billedTokens, 910_100, 'all-range card keeps full lifetime billedTokens');
    assert.equal(crossCardAll.turns, 2);
    assert.equal(crossCardAll.steps, 2);
  } finally {
    await flushInsightsDiskCacheForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetInsightsStateForTests();
    resetConversationServiceForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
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

test('Insights epoch-scoped assistant attribution, async SWR swarm lookup, delegation status contract, and bad members.json guard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr-round3-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
    // CR-3: pre-compaction tool-call-only epoch must NOT be misattributed to answers when post-compaction epoch has only text answers
    const epochId = '1111aaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const epochLogs = join(root, 'brain', epochId, '.system_generated', 'logs');
    mkdirSync(epochLogs, { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(epochLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'run heavy tool calls' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, model: 'gemini-2.5-pro',
          input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 500, content: '',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'x'.repeat(2000), WaitMsBeforeAsync: 5000 } }],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: nowIso, content: 'ok' }),
        JSON.stringify({
          step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, model: 'gemini-2.5-pro',
          input_tokens: 10_000, cache_read_tokens: 20_000, output_tokens: 400, content: '',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'y'.repeat(2000), WaitMsBeforeAsync: 5000 } }],
        }),
        JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', created_at: nowIso, content: 'done' }),
        JSON.stringify({
          step_index: 5, type: 'CHECKPOINT', status: 'DONE', created_at: nowIso,
          input_tokens: 1_000, cache_read_tokens: 30_000, output_tokens: 1_000, content: 'summary',
        }),
        JSON.stringify({ step_index: 6, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'say hi' }),
        JSON.stringify({
          step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, model: 'gemini-2.5-pro',
          input_tokens: 5_000, cache_read_tokens: 0, output_tokens: 100, content: 'Hello there, all finished!',
        }),
      ].join('\n'),
    );
    const ins = buildInsightsSnapshot([root], { preset: 'all', forceRefresh: true });
    const sliceByKey = Object.fromEntries(ins.tokenBreakdown.map((b) => [b.key, b.value]));
    const sliceSum = ins.tokenBreakdown.reduce((acc, b) => acc + b.value, 0);
    assert.equal(sliceSum, ins.kpis.billedTokens, 'tokenBreakdown must strictly conserve billedTokens');
    assert.equal(
      sliceByKey.answers,
      100,
      'pre-compaction tool-call-only assistant prompt tokens must not leak into answers after compaction',
    );
    assert.ok(sliceByKey.toolCalls > 15_000, 'pre-compaction tool-call assistant prompt tokens must stay in toolCalls');

    // CR-4 & CR-6b: non-blocking SWR swarm lookup & malformed members.json guard
    const badCoordId = '2222bbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const badSwarmDir = join(root, 'brain', badCoordId, '.system_generated', 'swarm');
    mkdirSync(badSwarmDir, { recursive: true });
    writeFileSync(join(badSwarmDir, 'members.json'), JSON.stringify({ title: 'Corrupt', members: ['not', 'a', 'record'] }));
    assert.equal(hasSwarmForConversation([root], badCoordId, true), false, 'array members.json must be rejected');

    const swCoordId = '3333cccc-cccc-4ccc-8ccc-cccccccccccc';
    const swWorkerId = '4444dddd-dddd-4ddd-8ddd-dddddddddddd';
    const swDir = join(root, 'brain', swCoordId, '.system_generated', 'swarm');
    mkdirSync(swDir, { recursive: true });
    writeFileSync(
      join(swDir, 'members.json'),
      JSON.stringify({ title: 'Async Swarm', members: { w1: { conversation_id: swWorkerId, role: 'worker' } } }),
    );
    const swRoot2 = mkdtempSync(join(tmpdir(), 'agy-cr-swr-'));
    try {
      const swDir2 = join(swRoot2, 'brain', swCoordId, '.system_generated', 'swarm');
      mkdirSync(swDir2, { recursive: true });
      writeFileSync(
        join(swDir2, 'members.json'),
        JSON.stringify({ title: 'SWR Swarm', members: { w1: { conversation_id: swWorkerId, role: 'worker' } } }),
      );
      // Cold non-forced call triggers async SWR without blocking and returns false immediately
      assert.equal(hasSwarmForConversation([swRoot2], swWorkerId, false), false);
      // Coordinator fast path works synchronously even on cold cache
      assert.equal(hasSwarmForConversation([swRoot2], swCoordId, false), true);
      // After async SWR populates cache, non-forced lookup returns true from memory
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(hasSwarmForConversation([swRoot2], swWorkerId, false), true);
    } finally {
      rmSync(swRoot2, { recursive: true, force: true });
    }

    // CR-6a: delegation event status matches FleetTask status vocabulary ('pending', 'done', 'failed')
    const delParentId = '5555eeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const delMissingId = '6666ffff-ffff-4fff-8fff-ffffffffffff';
    const delParentLogs = join(root, 'brain', delParentId, '.system_generated', 'logs');
    mkdirSync(delParentLogs, { recursive: true });
    writeFileSync(
      join(delParentLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'delegate' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro',
          input_tokens: 1000, output_tokens: 50,
          tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Pending Worker', TypeName: 'research', Prompt: 'check' } }],
        }),
        JSON.stringify({
          step_index: 2, type: 'GENERIC', status: 'DONE',
          content: JSON.stringify({ conversationId: delMissingId }),
        }),
      ].join('\n'),
    );
    const delFleet = await buildFleetSnapshot([root], delParentId, { force: true });
    assert.equal(delFleet.tasks.length, 1);
    assert.equal(delFleet.tasks[0].status, 'pending');
    assert.equal(
      delFleet.events.find((e) => e.kind === 'delegation')?.status,
      'pending',
      'delegation event status must match FleetTask.status vocabulary',
    );
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Post-compact active epoch estimates context from prior baseline + checkpoint summary until next PLANNER_RESPONSE', () => {
  const baseSteps = [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T10:00:00Z', content: 'start' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T10:00:05Z',
      model: 'gemini-2.5-pro', input_tokens: 25_000, cache_read_tokens: 0, output_tokens: 300, content: 'reply',
    },
    { step_index: 2, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T10:01:00Z', content: '/compact' },
    {
      step_index: 3, type: 'CHECKPOINT', status: 'DONE', created_at: '2026-12-04T10:01:10Z',
      input_tokens: 2_000, cache_read_tokens: 398_000, output_tokens: 5_200, content: 'Compacted summary',
    },
  ];

  // 1. Immediately after /compact (no post-checkpoint PLANNER_RESPONSE yet)
  const postCp = buildContextSnapshot(baseSteps, { conversationId: 'conv-post-cp', includeLocalConfig: false });
  assert.equal(postCp.summary.currentPromptEstimated, true);
  assert.ok(postCp.current.system > 24_000 && postCp.current.system < 25_000, 'system reuses prior epoch baseline');
  assert.equal(postCp.current.checkpoint, 5_200, 'checkpoint uses CHECKPOINT.output_tokens');
  const expectedEst = postCp.current.system + postCp.current.checkpoint;
  assert.equal(postCp.summary.currentPromptTokens, expectedEst);
  assert.equal(
    Object.values(postCp.current).reduce((a, b) => a + b, 0),
    postCp.summary.currentPromptTokens,
    'estimated breakdown strictly conserves currentPromptTokens',
  );
  assert.equal(postCp.summary.hasPendingTail, false);
  const cpNode = postCp.nodes.find((n) => n.seq === 3);
  assert.equal(cpNode?.tokens, 5_200, 'active checkpoint node reflects summary tokens');
  assert.equal(cpNode?.pending, undefined);

  // Treemap assembly on estimated live view stays conserved
  const liveView = assembleAt(postCp.nodes, postCp.requests, postCp.current, null);
  assert.equal(liveView.total, expectedEst);
  const treeCats = mapOf(liveView, (c) => c, (n) => `+${n}`);
  assert.equal(treeCats.reduce((acc, c) => acc + c.tokens, 0), expectedEst);

  // Checkpoint keeps observed afterTokens/savedTokens at 0 while exposing estimated values
  const cpRec = postCp.checkpoints[0];
  assert.ok(cpRec);
  assert.equal(cpRec.afterTokens, 0);
  assert.equal(cpRec.savedTokens, 0);
  assert.equal(cpRec.estimatedAfterTokens, expectedEst);
  assert.equal(cpRec.estimatedSavedTokens, 400_000 - expectedEst);
  const cpEv = postCp.events.find((e) => e.id === 'ev-cp-3');
  assert.equal(cpEv?.afterTokens, 0);
  assert.equal(cpEv?.tokensDelta, -(400_000 - expectedEst));

  // 2. Trailing USER_INPUT after /compact before model replies stays pending tail while preserving estimate
  const withPending = buildContextSnapshot(
    [
      ...baseSteps,
      { step_index: 4, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T10:02:00Z', content: 'next task please' },
    ],
    { conversationId: 'conv-post-cp-pending', includeLocalConfig: false },
  );
  assert.equal(withPending.summary.currentPromptEstimated, true);
  assert.equal(withPending.summary.currentPromptTokens, expectedEst);
  assert.equal(withPending.summary.hasPendingTail, true);
  assert.ok(withPending.summary.pendingTailEstTokens > 0);
  const pendingLive = assembleAt(withPending.nodes, withPending.requests, withPending.current, null);
  assert.equal(pendingLive.total, expectedEst);
  assert.ok(!pendingLive.nodes.some((n) => n.pending));

  // 3. Once next PLANNER_RESPONSE arrives, switches seamlessly back to exact observed promptTokens
  const calibrated = buildContextSnapshot(
    [
      ...baseSteps,
      { step_index: 4, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T10:02:00Z', content: 'next task please' },
      {
        step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T10:02:05Z',
        model: 'gemini-2.5-pro', input_tokens: 33_000, cache_read_tokens: 0, output_tokens: 150, content: 'done',
      },
    ],
    { conversationId: 'conv-post-cp-calibrated', includeLocalConfig: false },
  );
  assert.equal(calibrated.summary.currentPromptEstimated, undefined);
  assert.equal(calibrated.summary.currentPromptTokens, 33_000);
  assert.equal(calibrated.checkpoints[0]?.afterTokens, 33_000);
  assert.equal(calibrated.checkpoints[0]?.savedTokens, 367_000);
  assert.equal(calibrated.checkpoints[0]?.estimatedAfterTokens, undefined);
  assert.equal(calibrated.checkpoints[0]?.estimatedSavedTokens, undefined);
});

test('CR round 2: Fleet taskStatus tightening, Swarm membership re-check, malformed board/view & v7 cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-cr-round2-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  resetConversationServiceForTests();
  try {
    // 1. CR-2: Subagent with USER_INPUT only -> pending; mid-tool GENERIC / tool-call PLANNER_RESPONSE -> in_progress; final answer -> done
    const parentId = '1111aaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const userOnlyId = '2222bbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const midToolId = '3333cccc-cccc-4ccc-8ccc-cccccccccccc';
    const toolCallEndId = '4444dddd-dddd-4ddd-8ddd-dddddddddddd';
    const doneSubId = '5555eeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const writeLogs = (id: string, rows: unknown[]) => {
      const dir = join(root, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
    };

    writeLogs(parentId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'spawn 4 subs' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro',
        input_tokens: 1000, output_tokens: 80,
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: 'UserOnly', TypeName: 'research', Prompt: 'p1' } },
          { name: 'invoke_subagent', args: { Role: 'MidTool', TypeName: 'research', Prompt: 'p2' } },
          { name: 'invoke_subagent', args: { Role: 'ToolCallEnd', TypeName: 'research', Prompt: 'p3' } },
          { name: 'invoke_subagent', args: { Role: 'DoneSub', TypeName: 'research', Prompt: 'p4' } },
        ],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: JSON.stringify({ conversationId: userOnlyId }) },
      { step_index: 3, type: 'GENERIC', status: 'DONE', content: JSON.stringify({ conversationId: midToolId }) },
      { step_index: 4, type: 'GENERIC', status: 'DONE', content: JSON.stringify({ conversationId: toolCallEndId }) },
      { step_index: 5, type: 'GENERIC', status: 'DONE', content: JSON.stringify({ conversationId: doneSubId }) },
    ]);
    writeLogs(userOnlyId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'p1' },
    ]);
    writeLogs(midToolId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'p2' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro',
        input_tokens: 800, output_tokens: 40,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'file body' },
    ]);
    writeLogs(toolCallEndId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'p3' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro',
        input_tokens: 800, output_tokens: 40,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/b' } }],
      },
    ]);
    writeLogs(doneSubId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'p4' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro',
        input_tokens: 800, output_tokens: 40, content: 'all done',
      },
    ]);

    const subFleet = await buildFleetSnapshot([root], parentId, { force: true });
    const statusByOwner = new Map(subFleet.tasks.map((t) => [t.ownerId, t.status]));
    const evStatusByTo = new Map(subFleet.events.filter((e) => e.kind === 'delegation').map((e) => [e.toId, e.status]));
    assert.equal(statusByOwner.get(userOnlyId), 'pending', 'USER_INPUT-only subagent must not be done');
    assert.equal(evStatusByTo.get(userOnlyId), 'pending');
    assert.equal(statusByOwner.get(midToolId), 'in_progress', 'mid-tool subagent must be in_progress');
    assert.equal(statusByOwner.get(toolCallEndId), 'in_progress', 'tool-call-tail subagent must be in_progress');
    assert.equal(statusByOwner.get(doneSubId), 'done', 'answer-tail subagent must be done');

    // 2. CR-3: Swarm re-read membership check + malformed board.jsonl / view.json robustness
    const coordId = '6666aaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const workerId = '7777bbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const swarmDir = join(root, 'brain', coordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeLogs(coordId, [{ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'coord' }]);
    writeLogs(workerId, [{ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'worker' }]);
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Robust Swarm',
        members: { worker1: { conversation_id: workerId, role: 'reviewer' } },
      }),
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      [
        'null',
        '[1,2,3]',
        JSON.stringify({ seq: 'bad-seq', agent: 123, text: 'fallback seq' }),
        JSON.stringify({ seq: 5, agent: 'worker1', text: 'first dup' }),
        JSON.stringify({ seq: 5, agent: 'worker1', text: 'second dup' }),
      ].join('\n'),
    );
    writeFileSync(
      join(swarmDir, 'view.json'),
      JSON.stringify({
        workstreams: [
          null,
          { title: 123 },
          { id: 'dup', title: 'Task A', owners: 'worker1', state: 'active', note: 99 },
          { id: 'dup', title: 'Task B', owners: ['worker1'], state: 'done', note: 'ok' },
        ],
      }),
    );

    const swSnap = await buildFleetSnapshot([root], workerId, { force: true });
    assert.equal(swSnap.source, 'swarm');
    const boardEvs = swSnap.events.filter((e) => e.kind === 'board');
    assert.equal(boardEvs.length, 3);
    assert.equal(new Set(boardEvs.map((e) => e.id)).size, 3, 'duplicate board seq must yield unique ids');
    assert.ok(boardEvs.every((e) => typeof e.seq === 'number' && Number.isFinite(e.seq)), 'board seq must be finite');
    const wsTasks = swSnap.tasks.filter((t) => t.kind === 'workstream');
    assert.equal(wsTasks.length, 2);
    assert.equal(new Set(wsTasks.map((t) => t.id)).size, 2, 'duplicate workstream ids must be deduplicated');
    assert.equal(wsTasks[0]?.ownerName, 'coordinator', 'non-array owners string must not slice single char');
    assert.equal(wsTasks[0]?.description, undefined, 'non-string note must be ignored');
    assert.equal(wsTasks[1]?.ownerId, workerId);
    assert.equal(wsTasks[1]?.description, 'ok');

    // Removing worker from members.json must immediately fail membership check even within scan TTL
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({ title: 'Robust Swarm', members: {} }),
    );
    assert.equal(hasSwarmForConversation([root], workerId, false), false, 'removed worker must not match cached swarm');
    const afterRemove = await buildFleetSnapshot([root], workerId);
    assert.equal(afterRemove.source, 'none', 'removed worker must drop swarm on cache-invalidated rebuild');

    // 3. CR-1: Stale v6 cache file is ignored and rebuilt into insights-cache.v12.json
    const cacheDir = join(root, 'cache');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
    resetInsightsStateForTests();
    invalidateConversationDirCache();
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'insights-cache.v6.json'),
      JSON.stringify({ version: 6, sessions: { [doneSubId]: { id: doneSubId, mtime: 9999999999999, size: 1 } } }),
    );
    const ins = buildInsightsSnapshot([root], { preset: 'all' });
    assert.ok(ins.kpis.sessions >= 1);
    await flushInsightsDiskCacheForTests();
    const v12Raw = JSON.parse(readFileSync(join(cacheDir, 'insights-cache.v12.json'), 'utf-8'));
    assert.equal(v12Raw.version, 12);
    assert.ok(v12Raw.sessions[doneSubId], 'v12 cache should index live sessions freshly');
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round 3: send_message completion, RUN_STATE_IDLE taskStatus, Swarm migration rescan & ancestor O(1) hasSwarm', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-cr-round3-'));
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;

  const parentId = 'aaaa0000-0000-4000-8000-000000000001';
  const sendMsgSubId = 'bbbb0000-0000-4000-8000-000000000002';
  const idleMidToolId = 'cccc0000-0000-4000-8000-000000000003';
  const runningMidToolId = 'dddd0000-0000-4000-8000-000000000004';
  const coordA = 'eeee0000-0000-4000-8000-000000000005';
  const coordB = 'ffff0000-0000-4000-8000-000000000006';
  const workerId = '11110000-0000-4000-8000-000000000007';
  const childOfCoordB = '22220000-0000-4000-8000-000000000008';

  const mockMeta: Record<string, Record<string, unknown>> = {
    [parentId]: {
      id: parentId,
      metadata: {},
      annotations: { title: 'Parent' },
      state: { runState: 'RUN_STATE_IDLE' },
    },
    [sendMsgSubId]: {
      id: sendMsgSubId,
      metadata: { parentConversationId: parentId, rootConversationId: parentId },
      annotations: { title: 'Reporter' },
      state: { runState: 'RUN_STATE_IDLE' },
    },
    [idleMidToolId]: {
      id: idleMidToolId,
      metadata: { parentConversationId: parentId, rootConversationId: parentId },
      annotations: { title: 'Stopped Mid Tool' },
      state: { runState: 'RUN_STATE_IDLE' },
    },
    [runningMidToolId]: {
      id: runningMidToolId,
      metadata: { parentConversationId: parentId, rootConversationId: parentId },
      annotations: { title: 'Running Mid Tool' },
      state: { runState: 'RUN_STATE_RUNNING' },
    },
    [childOfCoordB]: {
      id: childOfCoordB,
      metadata: { parentConversationId: coordB, rootConversationId: coordB },
      annotations: { title: 'Child of CoordB' },
      state: { runState: 'RUN_STATE_IDLE' },
    },
  };

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.endsWith('/GetConversation')) {
        const hit = mockMeta[String(body.conversationId || '')];
        if (hit) {
          res.end(JSON.stringify(hit));
          return;
        }
        res.statusCode = 404;
        res.end('{}');
        return;
      }
      if (req.url?.endsWith('/ListConversations') && body.parentConversationId === parentId) {
        res.end(
          JSON.stringify({
            conversations: [mockMeta[sendMsgSubId], mockMeta[idleMidToolId], mockMeta[runningMidToolId]],
          }),
        );
        return;
      }
      res.end(JSON.stringify({ conversations: [] }));
    });
  });

  const writeLogs = (id: string, rows: unknown[]) => {
    const dir = join(root, 'brain', id, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
  };

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
    resetConversationServiceForTests();

    writeLogs(parentId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'spawn 3 subs' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-2.5-pro',
        input_tokens: 1000,
        output_tokens: 80,
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: 'Reporter', TypeName: 'research', Prompt: 'report back' } },
          { name: 'invoke_subagent', args: { Role: 'StoppedSub', TypeName: 'research', Prompt: 'stopped mid tool' } },
          { name: 'invoke_subagent', args: { Role: 'RunningSub', TypeName: 'research', Prompt: 'still running' } },
        ],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: JSON.stringify({ conversationId: sendMsgSubId }) },
      { step_index: 3, type: 'GENERIC', status: 'DONE', content: JSON.stringify({ conversationId: idleMidToolId }) },
      { step_index: 4, type: 'GENERIC', status: 'DONE', content: JSON.stringify({ conversationId: runningMidToolId }) },
    ]);

    // Subagent finishing on send_message tool result (DONE) -> agent 'done' & task 'done'
    writeLogs(sendMsgSubId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'report back' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-2.5-pro',
        input_tokens: 600,
        output_tokens: 40,
        tool_calls: [{ name: 'send_message', args: { Recipient: parentId, Message: 'done report' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'sent' },
    ]);

    // Subagent explicitly RUN_STATE_IDLE while stopped mid-tool -> task 'pending' (not permanently in_progress)
    writeLogs(idleMidToolId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'stopped mid tool' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-2.5-pro',
        input_tokens: 600,
        output_tokens: 40,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.ts' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'contents' },
    ]);

    // Subagent explicitly RUN_STATE_RUNNING mid-tool -> task 'in_progress'
    writeLogs(runningMidToolId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'still running' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-2.5-pro',
        input_tokens: 600,
        output_tokens: 40,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/b.ts' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'contents' },
    ]);

    const subFleet = await buildFleetSnapshot([root], parentId, { force: true });
    const agentStatusById = new Map(subFleet.agents.map((a) => [a.id, a.status]));
    const taskStatusByOwner = new Map(subFleet.tasks.map((t) => [t.ownerId, t.status]));

    assert.equal(agentStatusById.get(sendMsgSubId), 'done', 'send_message DONE tail must derive agent done');
    assert.equal(taskStatusByOwner.get(sendMsgSubId), 'done', 'send_message DONE tail must mark task done');
    assert.equal(agentStatusById.get(idleMidToolId), 'idle');
    assert.equal(
      taskStatusByOwner.get(idleMidToolId),
      'pending',
      'explicitly RUN_STATE_IDLE unfinished subagent must not stick in in_progress',
    );
    assert.equal(agentStatusById.get(runningMidToolId), 'running');
    assert.equal(taskStatusByOwner.get(runningMidToolId), 'in_progress');

    // Swarm migration without changing brain/ top-level directory mtime: pre-create coordA & coordB dirs first
    writeLogs(coordA, [{ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'coord A' }]);
    writeLogs(coordB, [{ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'coord B' }]);
    writeLogs(workerId, [{ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'worker' }]);
    writeLogs(childOfCoordB, [{ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'child' }]);

    const swarmDirA = join(root, 'brain', coordA, '.system_generated', 'swarm');
    const swarmDirB = join(root, 'brain', coordB, '.system_generated', 'swarm');
    mkdirSync(swarmDirA, { recursive: true });
    writeFileSync(
      join(swarmDirA, 'members.json'),
      JSON.stringify({ title: 'Swarm A', members: { w1: { conversation_id: workerId, role: 'worker' } } }),
    );

    const beforeMigrate = await buildFleetSnapshot([root], workerId, { force: true });
    assert.equal(beforeMigrate.source, 'swarm');
    assert.equal(beforeMigrate.rootId, coordA);

    // Migrate worker from coordA -> coordB without touching brain/ top-level entries
    writeFileSync(join(swarmDirA, 'members.json'), JSON.stringify({ title: 'Swarm A', members: {} }));
    mkdirSync(swarmDirB, { recursive: true });
    writeFileSync(
      join(swarmDirB, 'members.json'),
      JSON.stringify({ title: 'Swarm B', members: { w1: { conversation_id: workerId, role: 'worker' } } }),
    );

    const afterMigrate = await buildFleetSnapshot([root], workerId);
    assert.equal(afterMigrate.source, 'swarm', 'migrated worker must detect new swarm within TTL');
    assert.equal(afterMigrate.rootId, coordB, 'migrated worker must resolve new coordinator');

    // O(1) ancestor coordinator detection in hasSwarmForConversation using cached parent meta
    const childMeta = await ensureConversationMeta(childOfCoordB, 500, true);
    assert.equal(childMeta?.parentConversationId, coordB);
    assert.equal(
      hasSwarmForConversation([root], childOfCoordB, false),
      true,
      'hasSwarmForConversation must detect parent coordinator swarm in O(1)',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetConversationServiceForTests();
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    rmSync(root, { recursive: true, force: true });
  }
});

test('UI prefs persist selectedQuotaBucketIds across sidecar restarts and sanitize invalid input', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-ui-prefs-'));
  const prevDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = root;
  resetUiPrefsForTests();
  try {
    // Initially not persisted
    const initial = getUiPrefs();
    assert.deepEqual(initial, { selectedQuotaBucketIds: [], persisted: false });

    // Save custom selection with duplicates & invalid values
    const saved = await updateUiPrefs({
      selectedQuotaBucketIds: ['Gemini Models:5h', '  ', 123, 'Gemini Models:5h', 'Claude and GPT models:weekly'],
    });
    assert.deepEqual(saved, {
      selectedQuotaBucketIds: ['Gemini Models:5h', 'Claude and GPT models:weekly'],
      persisted: true,
    });
    await flushUiPrefsForTests();

    // Simulate plugin close & reopen (fresh in-memory state)
    resetUiPrefsForTests();
    const reloaded = getUiPrefs();
    assert.deepEqual(reloaded, {
      selectedQuotaBucketIds: ['Gemini Models:5h', 'Claude and GPT models:weekly'],
      persisted: true,
    });

    // Resetting back to all-selected ([]) persists as persisted: true so stale localStorage won't resurrect old filter
    await updateUiPrefs({ selectedQuotaBucketIds: [] });
    await flushUiPrefsForTests();
    resetUiPrefsForTests();
    assert.deepEqual(getUiPrefs(), { selectedQuotaBucketIds: [], persisted: true });

    // Corrupted prefs file falls back cleanly without throwing
    writeFileSync(join(root, 'ui-prefs.v1.json'), '{bad json');
    resetUiPrefsForTests();
    assert.deepEqual(getUiPrefs(), { selectedQuotaBucketIds: [], persisted: false });

    assert.deepEqual(sanitizeQuotaBucketIds(['a', 'b', 'a', 'x'.repeat(205)]), ['a', 'b']);
  } finally {
    await flushUiPrefsForTests();
    resetUiPrefsForTests();
    if (prevDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Cache Guard notices are excluded from session error counts and token attribution; Insights v8 tracks cache survival & migrates v7 deleted sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-cache-survival-'));
  const cacheDir = join(root, 'cache');
  const prevDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
  resetInsightsStateForTests();
  invalidateConversationDirCache();
  try {
    const convId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const deletedId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const logsDir = join(root, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const now = Date.now();
    const t0 = new Date(now - 90 * 60_000).toISOString();
    const t1 = new Date(now - 88 * 60_000).toISOString(); // +2m (0-3m, alive)
    const t2 = new Date(now - 76 * 60_000).toISOString(); // +12m (10-20m, alive)
    const t3 = new Date(now - 10 * 60_000).toISOString(); // +66m (>60m, dead zero)
    const tCp = new Date(now - 9 * 60_000).toISOString(); // checkpoint resets prevCtx
    const t4 = new Date(now - 8 * 60_000).toISOString(); // after checkpoint, must NOT be counted as survival sample

    const lines = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: t0, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t0, model: 'gemini-3-pro', input_tokens: 60_000, cache_read_tokens: 0, output_tokens: 200, content: 'ok' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: t1, content: '<USER_REQUEST>\nnext\n</USER_REQUEST>' },
      { step_index: 3, type: 'ERROR_MESSAGE', source: 'SYSTEM_SDK', status: 'DONE', created_at: t1, error: '[Cache Guard] 当前缓存仍热，建议趁热 /compact' },
      { step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t1, model: 'gemini-3-pro', input_tokens: 4_000, cache_read_tokens: 58_000, output_tokens: 150, content: 'ok2' },
      { step_index: 5, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: t2, content: '<USER_REQUEST>\nnext2\n</USER_REQUEST>' },
      { step_index: 6, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t2, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 60_000, output_tokens: 100, content: 'ok3' },
      { step_index: 7, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: t3, content: '<USER_REQUEST>\nafter 1h\n</USER_REQUEST>' },
      { step_index: 8, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t3, model: 'gemini-3-pro', input_tokens: 67_000, cache_read_tokens: 0, output_tokens: 100, content: 'cold' },
      { step_index: 9, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', created_at: tCp, input_tokens: 67_000, cache_read_tokens: 0, output_tokens: 2_000, content: 'summary' },
      { step_index: 10, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: t4, content: '<USER_REQUEST>\npost cp\n</USER_REQUEST>' },
      { step_index: 11, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t4, model: 'gemini-3-pro', input_tokens: 25_000, cache_read_tokens: 0, output_tokens: 100, content: 'fresh' },
      // Trailing PostInvocation Cache Guard notice must NOT flip hasPendingTail or add pendingTailEstTokens
      { step_index: 12, type: 'ERROR_MESSAGE', source: 'SYSTEM_SDK', status: 'DONE', created_at: t4, error: '[Cache Guard] 建议 /compact（上下文 260K/500K · 52%）' },
    ];
    writeFileSync(join(logsDir, 'transcript_full.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    // 1. Verify [Cache Guard] ERROR_MESSAGE does not count as error, steal attributed tokens, or trigger false hasPendingTail
    const snap = analyzeConversation(root, convId, { includeLocalConfig: false });
    assert.ok(snap);
    assert.equal(snap.counts.errors, 0, '[Cache Guard] SYSTEM_SDK ERROR_MESSAGE must not increment session error count');
    const cgNode = snap.nodes.find((n) => n.seq === 3);
    assert.ok(cgNode);
    assert.equal(cgNode.label, 'Cache Guard');
    assert.equal(cgNode.hasError, undefined);
    assert.equal(cgNode.estTokens, 0);
    assert.equal(cgNode.tokens, 0, '[Cache Guard] notice must not steal attributed prompt tokens');
    const trailingCgNode = snap.nodes.find((n) => n.seq === 12);
    assert.ok(trailingCgNode);
    assert.equal(trailingCgNode.tokens, 0);
    assert.equal(snap.summary.hasPendingTail, false, 'trailing PostInvocation [Cache Guard] notice must not trigger false hasPendingTail');
    assert.equal(snap.summary.pendingTailEstTokens, 0);
    const curSum = Object.values(snap.current).reduce((a, b) => a + b, 0);
    assert.equal(curSum, snap.summary.currentPromptTokens);
    const cgEv = snap.events.find((e) => e.seq === 3);
    assert.equal(cgEv?.kind, 'inject');
    assert.equal(snap.summary.lastActivityTime, Date.parse(t4));

    // 2. Seed a corrupted v8 cache alongside a valid v7 cache -> v9 should fall back to v7 and migrate ONLY deleted session
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'insights-cache.v8.json'), '{broken json');
    const dayKey = new Date(now).toISOString().slice(0, 10);
    writeFileSync(
      join(cacheDir, 'insights-cache.v7.json'),
      JSON.stringify({
        version: 7,
        sessions: {
          [deletedId]: {
            id: deletedId,
            mtime: now - 10_000,
            size: 100,
            createdAt: now - 10_000,
            updatedAt: now - 10_000,
            model: 'gemini-3-pro',
            shortModel: 'Pro',
            turns: 1,
            steps: 1,
            billedTokens: 5000,
            inputTokens: 4000,
            cacheReadTokens: 0,
            outputTokens: 1000,
            currentPromptTokens: 4000,
            contextWindow: 1_000_000,
            cacheHitRate: 0,
            compactions: 0,
            activeMs: 1000,
            llmMs: 1000,
            toolBusyMs: 0,
            overheadMs: 0,
            idleCarvedMs: 0,
            wallMs: 1000,
            llmCalls: 1,
            toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 4000, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 1000 },
            lastUser: '',
            firstSnippet: '',
            deletedAt: now - 5_000,
            daily: {
              [dayKey]: {
                billedTokens: 5000, inputTokens: 4000, cacheReadTokens: 0, outputTokens: 1000,
                turns: 1, userTurns: 1, toolCalls: 0, llmCalls: 1, compactions: 0,
                activeMs: 1000, llmMs: 1000, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 1000,
                billedSlices: { system: 4000, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 1000 },
                skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {},
              },
            },
            hourly: {},
            skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {},
          },
          [convId]: {
            id: convId,
            mtime: 9999999999999,
            size: 1,
            createdAt: now,
            updatedAt: now,
            model: 'old',
            shortModel: 'old',
            turns: 0,
            steps: 0,
            billedTokens: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            currentPromptTokens: 0,
            contextWindow: 1_000_000,
            cacheHitRate: 0,
            compactions: 0,
            activeMs: 0, llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 0, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 0, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: '',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {},
          },
        },
      }),
    );

    const ins = buildInsightsSnapshot([root], { preset: 'all' });
    assert.equal(ins.kpis.deletedSessions, 1, 'v7 deleted session ledger must survive v7->v8 upgrade');
    assert.equal(ins.kpis.activeSessions, 1, 'live session must be freshly indexed in v8');
    assert.ok(ins.cacheSurvival);
    assert.equal(ins.cacheSurvival.total, 3, 'should count 3 same-model prevCtx>=50K intervals and skip post-checkpoint step');
    const b0 = ins.cacheSurvival.all.find((b) => b.key === '0-3m');
    const b10 = ins.cacheSurvival.all.find((b) => b.key === '10-20m');
    const b60 = ins.cacheSurvival.all.find((b) => b.key === '>60m');
    assert.equal(b0?.total, 1);
    assert.equal(b0?.alive, 1);
    assert.equal(b10?.total, 1);
    assert.equal(b10?.alive, 1);
    assert.equal(b60?.total, 1);
    assert.equal(b60?.alive, 0);
    assert.equal(b60?.zero, 1);
    assert.equal(ins.cacheSurvival.byModel.length, 1);
    assert.equal(ins.cacheSurvival.byModel[0].family, 'gemini');

    // Verify v12 disk cache persisted cleanly and rejects invalid tuples (negative / alive+zero > tot) on reload
    await flushInsightsDiskCacheForTests();
    const v12Path = join(cacheDir, 'insights-cache.v12.json');
    const v12Disk = JSON.parse(readFileSync(v12Path, 'utf-8'));
    assert.equal(v12Disk.version, 12);
    assert.ok(v12Disk.sessions[deletedId]?.deletedAt > 0);
    assert.ok(v12Disk.sessions[convId]?.cacheSurvival?.gemini);

    // Corrupt a cached tuple with alive + zero > total and negative value -> reload must reject & rebuild clean stats
    v12Disk.sessions[convId].cacheSurvival.gemini['0-3m'] = [5, 4, 4];
    v12Disk.sessions[deletedId].cacheSurvival = { gemini: { '0-3m': [5, -1, 0] } };
    writeFileSync(v12Path, JSON.stringify(v12Disk));
    resetInsightsStateForTests();
    const rebuilt = buildInsightsSnapshot([root], { preset: 'all' });
    assert.equal(rebuilt.kpis.deletedSessions, 0, 'corrupted deleted session tuple must be rejected');
    assert.equal(rebuilt.cacheSurvival?.total, 3, 'corrupted live session tuple must be rebuilt cleanly');
    assert.equal(rebuilt.cacheSurvival?.all.find((b) => b.key === '0-3m')?.total, 1);
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    if (prevDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('accumulateRequestBreakdown conserves totals across compaction epochs and clamps Rules per request', () => {
  // 1. Empty request list
  const empty = accumulateRequestBreakdown([], 1200);
  assert.equal(empty.total, 0);
  assert.equal(empty.requestCount, 0);
  assert.equal(empty.rules, 0);
  assert.equal(empty.systemRest, 0);

  // 2. Per-request clamping when one request has system < rulesEstTokens (must not borrow from other requests)
  const clamped = accumulateRequestBreakdown(
    [
      { system: 500, checkpoint: 0, user: 100, inject: 0, skill: 0, assistant: 200, tool: 300 },
      { system: 4000, checkpoint: 0, user: 200, inject: 0, skill: 0, assistant: 300, tool: 500 },
    ],
    2000,
  );
  assert.equal(clamped.rules, 2500, 'req1 contributes 500 (clamped) + req2 contributes 2000');
  assert.equal(clamped.systemRest, 2000, 'req1 leaves 0 + req2 leaves 2000');
  assert.equal(clamped.rules + clamped.systemRest, clamped.breakdown.system);
  assert.equal(clamped.total, 6100);
  assert.equal(
    clamped.systemRest +
      clamped.rules +
      clamped.breakdown.checkpoint +
      clamped.breakdown.user +
      clamped.breakdown.inject +
      clamped.breakdown.skill +
      clamped.breakdown.assistant +
      clamped.breakdown.tool,
    clamped.total,
  );

  // 3. End-to-end multi-epoch transcript with /compact: cumulative sum equals sessionTotalPromptTokens
  // and retains pre-compaction tool consumption that left the active window
  const rawSteps = [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-12-08T10:00:00Z', content: 'analyze repo' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-08T10:00:05Z', model: 'gemini-3-pro', input_tokens: 20_000, cache_read_tokens: 0, output_tokens: 400, tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.ts' } }], content: '' },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: '2026-12-08T10:00:06Z', content: 'x'.repeat(120_000) },
    { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-08T10:00:15Z', model: 'gemini-3-pro', input_tokens: 30_000, cache_read_tokens: 20_000, output_tokens: 500, content: 'epoch 1 done' },
    { step_index: 4, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', created_at: '2026-12-08T10:01:00Z', input_tokens: 20_000, cache_read_tokens: 30_000, output_tokens: 2_000, content: 'summary of epoch 1' },
    { step_index: 5, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-12-08T10:02:00Z', content: 'follow up question' },
    { step_index: 6, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-08T10:02:05Z', model: 'gemini-3-pro', input_tokens: 25_000, cache_read_tokens: 0, output_tokens: 300, content: 'epoch 2 answer' },
  ];
  const snap = buildContextSnapshot(rawSteps, {
    conversationId: 'conv-cum-test',
    sourceFile: 'transcript.jsonl',
    etag: 'e1',
    includeLocalConfig: false,
  });
  const cum = accumulateRequestBreakdown(snap.requests, 1_500, snap.checkpoints);
  assert.equal(cum.requestCount, 3);
  assert.equal(cum.total, snap.summary.sessionTotalPromptTokens, 'cumulative breakdown must strictly conserve sessionTotalPromptTokens');
  assert.equal(cum.rules + cum.systemRest, cum.breakdown.system);
  assert.ok(cum.breakdown.tool > snap.current.tool, 'cumulative view retains pre-compaction tool usage absent from active window');
  assert.ok(cum.breakdown.checkpoint > 0, 'cumulative view includes post-compaction checkpoint tokens');
});

test('Insights hides dispatched subagents from session list and counts while keeping their token/tool totals, and fmtResetCountdown formats compactly', async () => {
  const baseNow = Date.parse('2026-12-08T12:00:00Z');
  assert.equal(fmtResetCountdown(new Date(baseNow - 1_000).toISOString(), baseNow), '即将重置');
  assert.equal(fmtResetCountdown(new Date(baseNow + 45 * 60_000).toISOString(), baseNow), '45分钟后重置');
  assert.equal(fmtResetCountdown(new Date(baseNow + (4 * 60 + 15) * 60_000).toISOString(), baseNow), '4小时15分后重置');
  assert.equal(fmtResetCountdown(new Date(baseNow + 3 * 3_600_000).toISOString(), baseNow), '3小时后重置');
  assert.equal(fmtResetCountdown(new Date(baseNow + (3 * 24 + 14) * 3_600_000).toISOString(), baseNow), '3天14小时后重置');
  assert.equal(fmtResetCountdown(new Date(baseNow + 2 * 24 * 3_600_000).toISOString(), baseNow), '2天后重置');
  assert.equal(shortGroupLabel('Gemini Models'), 'Gemini');
  assert.equal(shortGroupLabel('Claude and GPT models'), 'Claude/GPT');
  assert.equal(shortGroupLabel('Claude Models'), 'Claude');
  assert.equal(shortGroupLabel('GPT Models'), 'GPT');
  assert.equal(shortGroupLabel('Gemini / Claude'), 'Gemini / Claude');
  assert.equal(shortGroupLabel('Gemini / GPT'), 'Gemini / GPT');
  assert.equal(shortGroupLabel('Other Group'), 'Other Group');

  const root = mkdtempSync(join(tmpdir(), 'agy-subagent-filter-'));
  const cacheDir = join(root, 'cache');
  const prevDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
  resetInsightsStateForTests();
  resetConversationServiceForTests();
  invalidateConversationDirCache();

  try {
    const mainId = '1111aaaa-1111-4111-8111-111111111111';
    const subId = '2222bbbb-2222-4222-8222-222222222222';
    const nowIso = new Date().toISOString();

    const mainLogs = join(root, 'brain', mainId, '.system_generated', 'logs');
    mkdirSync(mainLogs, { recursive: true });
    writeFileSync(
      join(mainLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: 'review release' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 20_000, cache_read_tokens: 0, output_tokens: 500, content: 'done' }),
      ].join('\n') + '\n',
    );

    const subLogs = join(root, 'brain', subId, '.system_generated', 'logs');
    mkdirSync(subLogs, { recursive: true });
    writeFileSync(
      join(subLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: nowIso,
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=${mainId} priority=MESSAGE_PRIORITY_HIGH content=Review diff\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          created_at: nowIso,
          model: 'gemini-3-pro',
          input_tokens: 15_000,
          cache_read_tokens: 0,
          output_tokens: 400,
          tool_calls: [{ name: 'read_file', args: { Path: '/tmp/foo.ts' } }],
          content: '',
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: nowIso, content: 'file body' }),
      ].join('\n') + '\n',
    );

    assert.equal(peekConversationIsSubagent(root, mainId), false);
    assert.equal(peekConversationIsSubagent(root, subId), true);

    const ins = buildInsightsSnapshot([root], { preset: 'all', forceRefresh: true });
    assert.equal(ins.sessions.length, 1, 'subagent must be hidden from Insights session list');
    assert.equal(ins.sessions[0].id, mainId);
    assert.equal(ins.sessions[0].billedTokens, 20_500 + 15_400, 'parent card must roll up child subagent billedTokens');
    assert.equal(ins.sessions[0].ownBilledTokens, 20_500, 'parent card must preserve ownBilledTokens');
    assert.equal(ins.sessions[0].subagentCount, 1);
    assert.equal(ins.sessions[0].subagentBilledTokens, 15_400);
    assert.ok(ins.sessions[0].toolNames.includes('read_file'), 'parent card must merge subagent toolNames');
    assert.equal(ins.kpis.sessions, 1, 'KPI session count must match top-level sessions');
    assert.equal(ins.kpis.activeSessions, 1);
    assert.equal(ins.kpis.billedTokens, 20_500 + 15_400, 'KPI billedTokens must retain subagent consumption');
    assert.equal(ins.kpis.subagentBilledTokens, 15_400);
    assert.equal(ins.kpis.deletedBilledTokens, 0);
    assert.equal(ins.kpis.unattributedSubagentBilledTokens, 0);
    assert.ok(ins.tools.some((t) => t.name === 'read_file' && t.count === 1), 'tool tally must retain subagent tool calls');
    for (const refs of Object.values(ins.categoryTopSessions || {})) {
      assert.ok(!(refs || []).some((r) => r.id === subId), 'category drilldown must exclude subagent');
    }
    const todayPoint = ins.daily7[ins.daily7.length - 1];
    assert.equal(todayPoint?.sessions, 1, 'daily7/heatmap session count must exclude subagent');
    assert.equal(todayPoint?.billedTokens, 20_500 + 15_400, 'daily7 billedTokens must include subagent');
    assert.ok(ins.projects.every((p) => p.sessions > 0), 'project tally must not emit 0-session subagent-only buckets');

    // Persisted v10 cache retains isSubagent + parentId across disk deletion + restart so deleted subagent stays rolled up
    await flushInsightsDiskCacheForTests();
    rmSync(join(root, 'brain', subId), { recursive: true, force: true });
    resetInsightsStateForTests();
    invalidateConversationDirCache();
    const afterSubDelete = buildInsightsSnapshot([root], { preset: 'all' });
    assert.equal(afterSubDelete.kpis.deletedSessions, 0, 'deleted subagent must not be counted as deleted top-level session');
    assert.equal(afterSubDelete.kpis.sessions, 1);
    assert.equal(afterSubDelete.kpis.billedTokens, 20_500 + 15_400, 'deleted subagent historical tokens still preserved');
    assert.equal(afterSubDelete.kpis.deletedBilledTokens, 0);
    assert.equal(afterSubDelete.sessions[0].billedTokens, 20_500 + 15_400, 'deleted subagent stays rolled up into live parent');
    assert.equal(afterSubDelete.sessions[0].subagentCount, 1);

    // Verify v9 -> v12 deleted-session migration preserves deleted top-level session ledger
    const v9DeletedId = '3333cccc-3333-4333-8333-333333333333';
    await flushInsightsDiskCacheForTests();
    rmSync(join(cacheDir, 'insights-cache.v12.json'), { force: true });
    writeFileSync(
      join(cacheDir, 'insights-cache.v9.json'),
      JSON.stringify({
        version: 9,
        sessions: {
          [v9DeletedId]: {
            id: v9DeletedId,
            mtime: baseNow - 10_000,
            size: 100,
            createdAt: baseNow - 10_000,
            updatedAt: baseNow - 10_000,
            model: 'gemini-3-pro',
            shortModel: 'Pro',
            turns: 1,
            steps: 1,
            billedTokens: 3000,
            inputTokens: 2500,
            cacheReadTokens: 0,
            outputTokens: 500,
            currentPromptTokens: 2500,
            contextWindow: 1_000_000,
            cacheHitRate: 0,
            compactions: 0,
            activeMs: 1000,
            llmMs: 1000,
            toolBusyMs: 0,
            overheadMs: 0,
            idleCarvedMs: 0,
            wallMs: 1000,
            llmCalls: 1,
            toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 2500, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 500 },
            lastUser: 'old v8 deleted',
            firstSnippet: 'old v8 deleted',
            deletedAt: baseNow - 5_000,
            daily: {},
            hourly: {},
            skills: {},
            skillTokens: {},
            tools: {},
            toolTokens: {},
            cmds: {},
            cmdDurationMs: {},
            models: {},
            cacheSurvival: {},
          },
        },
      }),
    );
    resetInsightsStateForTests();
    invalidateConversationDirCache();
    const afterV9Upgrade = buildInsightsSnapshot([root], { preset: 'all' });
    assert.equal(afterV9Upgrade.kpis.deletedSessions, 1, 'v9 deleted session must migrate cleanly to v10');
    assert.equal(afterV9Upgrade.kpis.activeSessions, 1);
    assert.equal(afterV9Upgrade.kpis.billedTokens, 20_500 + 3_000);
    assert.equal(afterV9Upgrade.kpis.deletedBilledTokens, 3_000);
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    resetConversationServiceForTests();
    invalidateConversationDirCache();
    if (prevDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('isSubagent self-healing, syncSessionIntoInsights retention, large dispatch head peek, and cache survival boundary resets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-subagent-selfheal-'));
  const cacheDir = join(root, 'cache');
  const prevDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
  resetInsightsStateForTests();
  resetConversationServiceForTests();
  invalidateConversationDirCache();

  const topSelfHealId = 'aaaa1111-1111-4111-8111-111111111111';
  const invokeSubId = 'bbbb2222-2222-4222-8222-222222222222';
  const hugeSubId = 'cccc3333-3333-4333-8333-333333333333';
  const parentReportId = 'dddd4444-4444-4444-8444-444444444444';
  const survivalEdgeId = 'eeee5555-5555-4555-8555-555555555555';

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as { conversationId?: string }) : {};
      if (req.url?.endsWith('/ListConversations')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversations: [
            { id: topSelfHealId, annotations: {}, metadata: {} },
            { id: survivalEdgeId, annotations: { title: 'Survival Edge' }, metadata: {} },
          ],
        }));
        return;
      }
      if (req.url?.endsWith('/GetConversation') && body.conversationId === invokeSubId) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: invokeSubId,
          annotations: { title: 'Child Worker' },
          metadata: { parentConversationId: topSelfHealId, rootConversationId: topSelfHealId },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
    resetConversationServiceForTests();

    const now = Date.now();
    const t0 = new Date(now - 60 * 60_000).toISOString();
    const t20 = new Date(now - 40 * 60_000).toISOString();
    const t35 = new Date(now - 25 * 60_000).toISOString();
    const t30Back = new Date(now - 30 * 60_000).toISOString();
    const t50 = new Date(now - 10 * 60_000).toISOString();

    const writeConv = (id: string, rows: Array<Record<string, unknown>>) => {
      const dir = join(root, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const p = join(dir, 'transcript_full.jsonl');
      writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      return p;
    };

    // 1. Known top-level session without title/USER_INPUT that happens to start with a matching SYSTEM_MESSAGE
    writeConv(topSelfHealId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: t0, content: `[Message] timestamp=${t0} sender=coordinator priority=HIGH content=cron trigger` },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t0, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 200, content: 'ok' },
    ]);

    // 2. invoke_subagent child (has USER_INPUT, so disk heuristic returns false; identified only via meta.parentConversationId)
    const subRows: Array<Record<string, unknown>> = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: t0, content: 'review module' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t0, model: 'gemini-3-pro', input_tokens: 12_000, cache_read_tokens: 0, output_tokens: 300, content: 'checked' },
    ];
    const subFile = writeConv(invokeSubId, subRows);

    // 3. Subagent with >128 KiB dispatch SYSTEM_MESSAGE line
    writeConv(hugeSubId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: t0, content: `[Message] timestamp=${t0} sender=${topSelfHealId} content=${'A'.repeat(150_000)}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t0, model: 'gemini-3-pro', input_tokens: 8_000, cache_read_tokens: 0, output_tokens: 100, content: 'ok' },
    ]);

    // 4. Parent transcript with USER_INPUT followed by subagent report SYSTEM_MESSAGE must NOT be misclassified
    writeConv(parentReportId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: t0, content: 'run audit' },
      { step_index: 1, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: t0, content: `[Message] timestamp=${t0} sender=${invokeSubId} content=audit done` },
    ]);

    // 5. Cache survival boundary cases: untimestamped intermediate req, same-family model switch, <50k prevCtx, negative clock skew
    writeConv(survivalEdgeId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: t0, content: 'survival edge' },
      // Prev ctx < 50k -> must NOT pair with next
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t0, model: 'gemini-3-pro', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 100, content: 'a' },
      // Valid 80k anchor at t20
      { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t20, model: 'gemini-3-pro', input_tokens: 80_000, cache_read_tokens: 0, output_tokens: 100, content: 'b' },
      // Missing created_at (r.time === 0) -> must RESET survPrev* so step 4 does NOT pair with step 2
      { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'gemini-3-pro', input_tokens: 85_000, cache_read_tokens: 0, output_tokens: 100, content: 'c' },
      // 15m after t20 (t35), but preceded by untimestamped step 3 -> must NOT produce a sample
      { step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t35, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 75_000, output_tokens: 100, content: 'd' },
      // Negative clock skew (t30Back < t35) -> must NOT produce a sample, becomes new anchor at t30Back
      { step_index: 5, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t30Back, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 75_000, output_tokens: 100, content: 'e' },
      // Same-family model switch (gemini-3-pro -> gemini-3-flash) at t50 -> must NOT produce a sample
      { step_index: 6, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t50, model: 'gemini-3-flash', input_tokens: 10_000, cache_read_tokens: 75_000, output_tokens: 100, content: 'f' },
    ]);

    assert.equal(peekConversationIsSubagent(root, hugeSubId), true, '>128 KiB dispatch SYSTEM_MESSAGE must still be detected');
    assert.equal(peekConversationIsSubagent(root, parentReportId), false, 'parent with USER_INPUT before subagent report must not be detected as subagent');

    // First snapshot BEFORE ListConversations: topSelfHealId is initially flagged by disk heuristic; invokeSubId is unflagged
    const preRpc = buildInsightsSnapshot([root], { preset: 'all', forceRefresh: true });
    assert.ok(!preRpc.sessions.some((s) => s.id === topSelfHealId), 'before top-level RPC, dispatch-only session is flagged');
    assert.ok(!preRpc.sessions.some((s) => s.id === hugeSubId), '>128 KiB subagent must be hidden');
    assert.ok(preRpc.sessions.some((s) => s.id === invokeSubId), 'before child meta, USER_INPUT subagent is visible');
    assert.equal(preRpc.cacheSurvival?.total, 0, 'untimestamped/switched/<50k/skewed transitions must yield 0 survival samples');

    // Load top-level list via RPC -> topSelfHealId must self-heal and NOT be re-flagged on the same or next pass
    await refreshConversationList(true);
    const healed1 = buildInsightsSnapshot([root], { preset: 'all' });
    assert.ok(healed1.sessions.some((s) => s.id === topSelfHealId), 'known top-level session must self-heal and appear in sessions');
    await flushInsightsDiskCacheForTests();
    const v12Path = join(cacheDir, 'insights-cache.v12.json');
    const v12Disk = JSON.parse(readFileSync(v12Path, 'utf-8')) as { sessions: Record<string, { isSubagent?: boolean; parentId?: string }> };
    assert.equal(v12Disk.sessions[topSelfHealId]?.isSubagent, undefined, 'self-healed top-level session must clear persisted isSubagent');
    assert.equal(v12Disk.sessions[topSelfHealId]?.parentId, undefined, 'self-healed top-level session must clear persisted parentId');

    // Fetch child meta for invokeSubId and call syncSessionIntoInsights on unchanged mtime/size (fast-path)
    await ensureConversationMeta(invokeSubId);
    const subSnap = analyzeConversation(root, invokeSubId, { includeLocalConfig: false });
    assert.ok(subSnap);
    const subSt = statSync(subFile);
    syncSessionIntoInsights(root, invokeSubId, subSnap, subSt.mtimeMs, subSt.size);
    await flushInsightsDiskCacheForTests();
    const v12AfterFastSync = JSON.parse(readFileSync(v12Path, 'utf-8')) as { sessions: Record<string, { isSubagent?: boolean; parentId?: string }> };
    assert.equal(v12AfterFastSync.sessions[invokeSubId]?.isSubagent, true, 'syncSessionIntoInsights fast-path must persist confirmed parentConversationId');
    assert.equal(v12AfterFastSync.sessions[invokeSubId]?.parentId, topSelfHealId, 'syncSessionIntoInsights fast-path must persist parentId');

    // Simulate sidecar restart (metaCache wiped, child meta no longer loaded) + child appends a new step (re-index slow-path)
    resetInsightsStateForTests();
    resetConversationServiceForTests();
    invalidateConversationDirCache();
    subRows.push({ step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: t20, model: 'gemini-3-pro', input_tokens: 15_000, cache_read_tokens: 0, output_tokens: 200, content: 'more work' });
    writeConv(invokeSubId, subRows);
    const afterReindex = buildInsightsSnapshot([root], { preset: 'all' });
    assert.ok(!afterReindex.sessions.some((s) => s.id === invokeSubId), 're-indexing a confirmed subagent without child meta must retain isSubagent');
  } finally {
    server.close();
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    resetConversationServiceForTests();
    invalidateConversationDirCache();
    if (prevDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDir;
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Insights subagent rollup conservation (nested, swarm, cross-day, deleted parent, orphan, cycle) & summarizeSessionSubagentUsage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-subagent-rollup-'));
  const cacheDir = join(root, 'cache');
  const prevDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
  resetInsightsStateForTests();
  resetConversationServiceForTests();
  invalidateConversationDirCache();

  const mainId = '1000aaaa-1111-4111-8111-111111111111';
  const sub1Id = '1000bbbb-2222-4222-8222-222222222222';
  const grandSubId = '1000cccc-3333-4333-8333-333333333333';
  const swarmWorkerId = '1000dddd-4444-4444-8444-444444444444';
  const crossDayParentId = '2000aaaa-1111-4111-8111-111111111111';
  const crossDaySubId = '2000bbbb-2222-4222-8222-222222222222';
  const deletedParentId = '3000aaaa-1111-4111-8111-111111111111';
  const deletedParentSubId = '3000bbbb-2222-4222-8222-222222222222';
  const orphanSubId = '4000aaaa-1111-4111-8111-111111111111';
  const cycleAId = '5000aaaa-1111-4111-8111-111111111111';
  const cycleBId = '5000bbbb-2222-4222-8222-222222222222';
  const hugeSubId = '6000aaaa-1111-4111-8111-111111111111';

  const now = Date.now();
  const todayIso = new Date(now).toISOString();
  const yesterdayIso = new Date(now - 26 * 3600 * 1000).toISOString();

  const writeConv = (id: string, rows: Array<Record<string, unknown>>) => {
    const dir = join(root, 'brain', id, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };

  try {
    // 0. Non-greedy sender extraction: never jump past first sender= or coordinator into body text
    const otherUuid = '9999aaaa-9999-4999-8999-999999999999';
    assert.equal(
      extractSubagentDispatchSender(
        `[Message] timestamp=${todayIso} sender=${mainId} content=inspect log sender=${otherUuid}`,
      ),
      mainId,
      'must extract first sender= rather than greedy match in body',
    );
    assert.equal(
      extractSubagentDispatchSender(
        `[Message] timestamp=${todayIso} sender=coordinator content=inspect log sender=${otherUuid}`,
      ),
      '',
      'coordinator dispatch mentioning sender=<uuid> in body must not capture bogus parentId',
    );

    // 1. Main session invoking sub1 + coordinating a Swarm worker (with real repo workspace to verify project rollup)
    const repoRoot = process.cwd();
    const expectedMainProj = projectNameFromWorkspaceRoot(repoRoot);
    writeConv(mainId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: todayIso, content: 'Audit project' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: todayIso,
        model: 'gemini-3-pro',
        input_tokens: 10_000,
        cache_read_tokens: 10_000,
        output_tokens: 500,
        tool_calls: [
          { name: 'read_file', args: { Path: join(repoRoot, 'package.json') } },
          { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Code Reviewer', Prompt: 'check' } },
        ],
        content: '',
      },
      { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: todayIso, content: '{"name":"agy-context"}' },
      { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: todayIso, content: `Subagent started conversationId=${sub1Id}` },
    ]);
    const swarmDir = join(root, 'brain', mainId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        members: {
          'qa-worker': { conversation_id: swarmWorkerId, role: 'QA Verifier' },
        },
      }),
    );

    // sub1 (has USER_INPUT so only parent.childIds / nested link proves it!) invokes grandSub
    writeConv(sub1Id, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: todayIso, content: 'review code' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: todayIso,
        model: 'gemini-3-pro',
        input_tokens: 8_000,
        cache_read_tokens: 2_000,
        output_tokens: 300,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Deep Dive', Prompt: 'nested' } }],
        content: '',
      },
      { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: todayIso, content: `conversationId: ${grandSubId}` },
    ]);

    // grandSub dispatched via SYSTEM_MESSAGE from sub1
    writeConv(grandSubId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: todayIso, content: `[Message] timestamp=${todayIso} sender=${sub1Id} content=nested task` },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: todayIso, model: 'gemini-3-flash', input_tokens: 4_000, cache_read_tokens: 1_000, output_tokens: 200, content: 'done' },
    ]);

    // swarmWorker dispatched via SYSTEM_MESSAGE sender=coordinator (also mentions another sender= in body!)
    writeConv(swarmWorkerId, [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: todayIso,
        content: `[Message] timestamp=${todayIso} sender=coordinator content=run qa referencing sender=${orphanSubId}`,
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: todayIso,
        model: 'gemini-3-flash',
        input_tokens: 6_000,
        cache_read_tokens: 0,
        output_tokens: 100,
        content: 'qa ok',
      },
    ]);

    // 2. Cross-day parent (active yesterday only) + subagent active today
    writeConv(crossDayParentId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: yesterdayIso, content: 'start overnight job' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: yesterdayIso, model: 'gemini-3-pro', input_tokens: 9_000, cache_read_tokens: 0, output_tokens: 100, content: 'started' },
    ]);
    writeConv(crossDaySubId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: todayIso, content: `[Message] timestamp=${todayIso} sender=${crossDayParentId} content=overnight child` },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: todayIso, model: 'gemini-3-pro', input_tokens: 7_000, cache_read_tokens: 0, output_tokens: 150, content: 'finished' },
    ]);

    // 3. Parent that will be deleted after indexing + its subagent
    writeConv(deletedParentId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: todayIso, content: 'temp task' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: todayIso, model: 'gemini-3-pro', input_tokens: 3_000, cache_read_tokens: 0, output_tokens: 50, content: 'ok' },
    ]);
    writeConv(deletedParentSubId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: todayIso, content: `[Message] timestamp=${todayIso} sender=${deletedParentId} content=temp sub` },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: todayIso, model: 'gemini-3-pro', input_tokens: 2_000, cache_read_tokens: 0, output_tokens: 50, content: 'ok' },
    ]);

    // 4. Orphan subagent (sender=coordinator with no swarm members.json anywhere)
    writeConv(orphanSubId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: todayIso, content: `[Message] timestamp=${todayIso} sender=coordinator content=orphan` },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: todayIso, model: 'gemini-3-pro', input_tokens: 1_500, cache_read_tokens: 0, output_tokens: 50, content: 'ok' },
    ]);

    // 5. Mutual cycle A <-> B (must terminate cleanly and fall back to unattributed)
    writeConv(cycleAId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: todayIso, content: `[Message] timestamp=${todayIso} sender=${cycleBId} content=ping` },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: todayIso, model: 'gemini-3-pro', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 20, content: 'ok' },
    ]);
    writeConv(cycleBId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: todayIso, content: `[Message] timestamp=${todayIso} sender=${cycleAId} content=pong` },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: todayIso, model: 'gemini-3-pro', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 30, content: 'ok' },
    ]);

    // 6. >128 KiB truncated dispatch line must still extract parentId from raw JSON line
    writeConv(hugeSubId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: todayIso, content: `[Message] timestamp=${todayIso} sender=${mainId}\n${'B'.repeat(150_000)}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: todayIso, model: 'gemini-3-pro', input_tokens: 500, cache_read_tokens: 0, output_tokens: 10, content: 'ok' },
    ]);
    const hugeInfo = peekConversationSubagentInfo(root, hugeSubId);
    assert.equal(hugeInfo.isSubagent, true);
    assert.equal(hugeInfo.parentId, mainId, '>128 KiB truncated dispatch line must extract parentId even before escaped newline');

    // Index all sessions first (drain backfill), then delete deletedParentId from disk
    buildInsightsSnapshot([root], { preset: 'all', forceRefresh: true });
    for (let wait = 0; wait < 40; wait++) {
      const st = buildInsightsSnapshot([root], { preset: 'all' });
      if (!st.backfill.running && st.backfill.indexed === st.backfill.total) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await flushInsightsDiskCacheForTests();
    rmSync(join(root, 'brain', deletedParentId), { recursive: true, force: true });
    invalidateConversationDirCache();

    const todaySnap = buildInsightsSnapshot([root], { preset: 'today' });
    const mainCard = todaySnap.sessions.find((s) => s.id === mainId);
    const crossCard = todaySnap.sessions.find((s) => s.id === crossDayParentId);
    assert.ok(mainCard, 'main session must appear in today list');
    assert.ok(crossCard, 'cross-day parent with active child today must appear in today list');
    assert.equal(todaySnap.sessions.length, 2, 'only 2 live top-level parents should appear');
    assert.equal(todaySnap.kpis.activeSessions, 2, 'activeSessions must match listed live parents');
    assert.equal(todaySnap.kpis.deletedSessions, 1, 'deleted parent counted once');

    // mainCard = own(20_500) + sub1(10_300) + grandSub(5_200) + swarmWorker(6_100) + hugeSub(510)
    assert.equal(mainCard.ownBilledTokens, 20_500);
    assert.equal(mainCard.subagentCount, 4);
    assert.equal(mainCard.subagentBilledTokens, 10_300 + 5_200 + 6_100 + 510);
    assert.equal(mainCard.billedTokens, 20_500 + 10_300 + 5_200 + 6_100 + 510);
    assert.equal(mainCard.inputTokens + mainCard.cacheReadTokens + mainCard.outputTokens, mainCard.billedTokens);
    const mainProjRow = todaySnap.projects.find((p) => p.name === expectedMainProj);
    assert.ok(mainProjRow, 'expected main project tally must exist');
    assert.equal(
      mainProjRow.tokens,
      mainCard.billedTokens,
      'all descendant subagent tokens must roll up into live owner project tally',
    );
    assert.equal(resolveParentIdFromLedger(swarmWorkerId), mainId, 'ledger fallback must resolve swarmWorker -> mainId');
    assert.equal(resolveParentIdFromLedger(sub1Id), mainId, 'ledger fallback must resolve sub1 -> mainId');

    // crossCard = own(0 today) + crossDaySub(7_150)
    assert.equal(crossCard.ownBilledTokens, 0);
    assert.equal(crossCard.subagentCount, 1);
    assert.equal(crossCard.subagentBilledTokens, 7_150);
    assert.equal(crossCard.billedTokens, 7_150);

    // deletedBilledTokens = deletedParent(3_050) + deletedParentSub(2_050)
    assert.equal(todaySnap.kpis.deletedBilledTokens, 3_050 + 2_050);
    // unattributed = orphan(1_550) + cycleA(1_020) + cycleB(1_030)
    assert.equal(todaySnap.kpis.unattributedSubagentBilledTokens, 1_550 + 1_020 + 1_030);

    // Exact global conservation law: sum(sessions.billedTokens) + deleted + unattributed === kpis.billedTokens
    const listedSum = todaySnap.sessions.reduce((acc, s) => acc + s.billedTokens, 0);
    assert.equal(
      listedSum + (todaySnap.kpis.deletedBilledTokens || 0) + (todaySnap.kpis.unattributedSubagentBilledTokens || 0),
      todaySnap.kpis.billedTokens,
      'Insights listed sessions + deleted + unattributed must strictly conserve kpis.billedTokens',
    );

    // Verify summarizeSessionSubagentUsage for Overview tab (matches all 4 descendants, sorted desc, labels populated)
    const mainSnap = analyzeConversation(root, mainId, { includeLocalConfig: false });
    assert.ok(mainSnap);
    const usage = summarizeSessionSubagentUsage([root], mainId, mainSnap);
    assert.ok(usage);
    assert.equal(usage.count, 4);
    assert.equal(usage.billedTokens, 10_300 + 5_200 + 6_100 + 510);
    assert.equal(usage.items[0].id, sub1Id);
    assert.equal(usage.items[0].label, 'Code Reviewer');
    assert.equal(usage.items[1].id, swarmWorkerId);
    assert.equal(usage.items[1].label, 'qa-worker · QA Verifier');
    assert.equal(usage.items[2].id, grandSubId);
    assert.equal(usage.items[2].label, 'Deep Dive');

    // Delete sub1 from disk -> summarizeSessionSubagentUsage must fall back to Insights ledger and flag deleted: true
    rmSync(join(root, 'brain', sub1Id), { recursive: true, force: true });
    const usageAfterDelete = summarizeSessionSubagentUsage([root], mainId, mainSnap);
    assert.ok(usageAfterDelete);
    assert.equal(usageAfterDelete.count, 4);
    assert.equal(usageAfterDelete.billedTokens, 10_300 + 5_200 + 6_100 + 510);
    const delSub1 = usageAfterDelete.items.find((it) => it.id === sub1Id);
    assert.equal(delSub1?.deleted, true);
    assert.equal(delSub1?.billedTokens, 10_300);

    // Simulate deleted sub1 migrated without isSubagent/parentId + reload: parent.childIds must still classify sub1 & roll up sub1 + grandSub
    await flushInsightsDiskCacheForTests();
    const v12File = join(cacheDir, 'insights-cache.v12.json');
    const v12Raw = JSON.parse(readFileSync(v12File, 'utf-8')) as {
      version: number;
      sessions: Record<
        string,
        { isSubagent?: boolean; parentId?: string; deletedAt?: number; childIds?: string[]; projectName?: string }
      >;
    };
    delete v12Raw.sessions[sub1Id].isSubagent;
    delete v12Raw.sessions[sub1Id].parentId;
    v12Raw.sessions[sub1Id].deletedAt = now;
    // Give swarmWorker a distinct projectName to verify cross-project subagent still credits live owner's project
    v12Raw.sessions[swarmWorkerId].projectName = 'other-repo';
    // Also inject duplicate childIds on mainId to verify sanitizer deduplicates cleanly
    v12Raw.sessions[mainId].childIds = [sub1Id, sub1Id, swarmWorkerId];
    writeFileSync(v12File, JSON.stringify(v12Raw));
    resetInsightsStateForTests();
    invalidateConversationDirCache();
    const reloadedAfterSub1Del = buildInsightsSnapshot([root], { preset: 'today' });
    assert.equal(reloadedAfterSub1Del.kpis.deletedSessions, 1, 'deleted child in parent.childIds must not inflate deletedSessions');
    const reloadedMain = reloadedAfterSub1Del.sessions.find((s) => s.id === mainId);
    assert.equal(reloadedMain?.billedTokens, 20_500 + 10_300 + 5_200 + 6_100 + 510, 'deleted child + live grandchild must both stay rolled up into live root');
    assert.equal(reloadedMain?.subagentCount, 4);
    const reloadedProj = reloadedAfterSub1Del.projects.find((p) => p.name === expectedMainProj);
    assert.equal(reloadedProj?.tokens, reloadedMain?.billedTokens, 'cross-project subagent tokens must credit live owner project rather than other-repo');
    assert.ok(!reloadedAfterSub1Del.projects.some((p) => p.name === 'other-repo'), 'subagent-only project bucket must not appear');
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    resetConversationServiceForTests();
    invalidateConversationDirCache();
    if (prevDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('GENERIC tool preview strips Created At / Completed At header while preserving tool timing', () => {
  const snap = buildContextSnapshot(
    [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-09T01:00:00Z', content: 'run tests' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-09T01:00:01Z',
        model: 'gemini-2.5-pro',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'pnpm test' } },
          { name: 'read_file', args: { Path: '/tmp/a.ts' } },
          { name: 'read_file', args: { Path: '/tmp/b.ts' } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-09T01:00:05Z',
        content: 'Created At: 2026-12-09T01:00:02Z\nCompleted At: 2026-12-09T01:00:05Z\n\nCommand exited with code 0.\nAll 42 tests passed.',
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-09T01:00:06Z',
        content: 'Created At: 2026-12-09T01:00:06Z\nCompleted At: 2026-12-09T01:00:06Z\n',
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-09T01:00:07Z',
        content: 'Created At: unknown\nactual body',
      },
    ],
    { includeLocalConfig: false },
  );

  const cmdNode = snap.nodes.find((n) => n.seq === 2);
  assert.ok(cmdNode);
  assert.ok(!cmdNode.preview.includes('Created At:'), 'host Created At header must be stripped from preview');
  assert.ok(!cmdNode.preview.includes('Completed At:'), 'host Completed At header must be stripped from preview');
  assert.ok(cmdNode.preview.startsWith('Command exited with code 0.'));
  assert.equal(snap.commands[0]?.durationMs, 3000, 'parseToolTimingFromOutput must still receive raw timestamps');

  const emptyBodyNode = snap.nodes.find((n) => n.seq === 3);
  assert.ok(emptyBodyNode);
  assert.ok(emptyBodyNode.preview.includes('Created At:'), 'empty body after headers falls back to original text');

  const nonIsoNode = snap.nodes.find((n) => n.seq === 4);
  assert.ok(nonIsoNode);
  assert.ok(nonIsoNode.preview.startsWith('Created At: unknown'), 'non-ISO Created At lines must not be stripped');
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

test('shortModelName formats effort suffixes and Insights v11 tracks per-model cache hit, thinking, and modelNames rollup', async () => {
  assert.equal(shortModelName('gemini-4-neon-xhigh'), 'Neon (xhigh)');
  assert.equal(shortModelName('gemini-4-neon-minimal'), 'Neon (minimal)');
  assert.equal(shortModelName('gemini-3.5-pro-high-1m'), 'Pro (high)');
  assert.equal(shortModelName('claude-opus-4-6-thinking-high'), 'Claude Opus 4.6 (high)');
  assert.equal(shortModelName('claude-opus-4-6-thinking'), 'Claude Opus 4.6 (thinking)');
  assert.equal(shortModelName('claude-sonnet-4-5'), 'Claude Sonnet 4.5');
  assert.equal(shortModelName('gpt-5.4-xhigh'), 'GPT-5.4 (xhigh)');
  assert.equal(shortModelName('gpt-5-codex-medium'), 'GPT-5 Codex (medium)');
  assert.equal(shortModelName('custom-reasoner-low'), 'custom-reasoner (low)');

  const root = mkdtempSync(join(tmpdir(), 'ctx-models-v11-'));
  const prevDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    const cacheDir = join(root, 'cache');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    const now = Date.now();
    const t0 = new Date(now - 60_000).toISOString();
    const t1 = new Date(now - 50_000).toISOString();
    const t2 = new Date(now - 40_000).toISOString();
    const mainId = 'aaaa1111-1111-4111-8111-111111111111';
    const subId = 'bbbb2222-2222-4222-8222-222222222222';
    const writeConv = (id: string, rows: object[]) => {
      const dir = join(root, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    };

    writeConv(mainId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: t0, content: 'analyze repo' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t1,
        model: 'gemini-4-neon-xhigh',
        input_tokens: 20_000,
        cache_read_tokens: 80_000,
        output_tokens: 2_000,
        thinking: 'Deep reasoning '.repeat(120),
        content: 'Short reply.',
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Fast Helper', TypeName: 'research' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: t2,
        content: `Created At: ${t1}\nCompleted At: ${t2}\n{"conversationId":"${subId}"}`,
      },
    ]);
    writeConv(subId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: t1, content: `Subagent dispatched from ${mainId}` },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t2,
        model: 'gemini-3-flash',
        input_tokens: 10_000,
        cache_read_tokens: 10_000,
        output_tokens: 500,
        content: 'Helper findings.',
      },
    ]);

    const snap = buildInsightsSnapshot([root], { preset: 'today', forceRefresh: true });
    assert.equal(snap.models.length, 2);
    assert.equal(snap.models[0].model, 'gemini-4-neon-xhigh');
    assert.equal(snap.models[0].shortName, 'Neon (xhigh)');
    assert.equal(snap.models[0].tokens, 102_000);
    assert.equal(snap.models[0].inputTokens, 20_000);
    assert.equal(snap.models[0].cacheReadTokens, 80_000);
    assert.equal(snap.models[0].outputTokens, 2_000);
    assert.ok(snap.models[0].thinkingTokens > 1_500 && snap.models[0].thinkingTokens <= 2_000, 'thinking tokens allocated out of output');
    assert.ok(Math.abs(snap.models[0].cacheHitRate - 0.8) < 1e-6);

    assert.equal(snap.models[1].model, 'gemini-3-flash');
    assert.equal(snap.models[1].shortName, 'Flash');
    assert.ok(Math.abs(snap.models[1].cacheHitRate - 0.5) < 1e-6);
    assert.equal(snap.models[1].thinkingTokens, 0);

    // Top-level session card rolls up both main + subagent models for filtering
    assert.equal(snap.sessions.length, 1);
    assert.ok(snap.sessions[0].modelNames.includes('gemini-4-neon-xhigh'));
    assert.ok(snap.sessions[0].modelNames.includes('gemini-3-flash'));

    // Persist v12 cache, then corrupt a model entry by stripping thinkingTokens -> strict v12 loader must reject & rebuild cleanly
    await flushInsightsDiskCacheForTests();
    const v12Path = join(cacheDir, 'insights-cache.v12.json');
    const disk = JSON.parse(readFileSync(v12Path, 'utf-8'));
    assert.equal(disk.version, 12);
    delete disk.sessions[mainId].models['gemini-4-neon-xhigh'].thinkingTokens;
    writeFileSync(v12Path, JSON.stringify(disk));
    resetInsightsStateForTests();
    const rebuilt = buildInsightsSnapshot([root], { preset: 'today' });
    assert.ok(rebuilt.models[0].thinkingTokens > 1_500, 'corrupted v12 model entry must be rejected and rebuilt');

    // Legacy v10 deleted session without new model fields still migrates cleanly into v12
    rmSync(v12Path, { force: true });
    const legacyDelId = 'cccc3333-3333-4333-8333-333333333333';
    writeFileSync(
      join(cacheDir, 'insights-cache.v10.json'),
      JSON.stringify({
        version: 10,
        sessions: {
          [legacyDelId]: {
            ...disk.sessions[subId],
            id: legacyDelId,
            isSubagent: undefined,
            parentId: undefined,
            deletedAt: now - 5_000,
            lastUser: '',
            firstSnippet: '',
            models: { 'gpt-5.4-xhigh': { shortName: 'gpt-5.4-xhigh', tokens: 5000, outputTokens: 200, llmMs: 1000, calls: 1 } },
            daily: {
              [toLocalDateKey(now)]: {
                ...(Object.values(disk.sessions[subId].daily)[0] as Record<string, unknown>),
                models: { 'gpt-5.4-xhigh': { shortName: 'gpt-5.4-xhigh', tokens: 5000, outputTokens: 200, llmMs: 1000, calls: 1 } },
              },
            },
          },
        },
      }),
    );
    resetInsightsStateForTests();
    const migrated = buildInsightsSnapshot([root], { preset: 'today' });
    assert.equal(migrated.kpis.deletedSessions, 1, 'v10 deleted session must migrate cleanly to v11');
    const migratedGpt = migrated.models.find((m) => m.model === 'gpt-5.4-xhigh');
    assert.equal(migratedGpt?.shortName, 'GPT-5.4 (xhigh)', 'migrated legacy deleted session must refresh shortName');

    // Cross-day parent (yesterday model-A) with subagent running today (model-B) must NOT leak yesterday's model into today's modelNames
    const yesterday = new Date(now - 2 * 86_400_000).toISOString();
    const crossParentId = 'dddd4444-4444-4444-8444-444444444444';
    const crossSubId = 'eeee5555-5555-4555-8555-555555555555';
    writeConv(crossParentId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: yesterday, content: 'old parent' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: yesterday,
        model: 'claude-sonnet-4-5',
        input_tokens: 5_000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Today Sub', TypeName: 'research' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: yesterday,
        content: `{"conversationId":"${crossSubId}"}`,
      },
    ]);
    writeConv(crossSubId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: t1, content: `Subagent dispatched from ${crossParentId}` },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t2,
        model: 'gemini-3-flash',
        input_tokens: 3_000,
        cache_read_tokens: 0,
        output_tokens: 100,
        content: 'done today',
      },
    ]);
    invalidateConversationDirCache();
    const todayCross = buildInsightsSnapshot([root], { preset: 'today', forceRefresh: true });
    const crossCard = todayCross.sessions.find((s) => s.id === crossParentId);
    assert.ok(crossCard);
    assert.deepEqual(crossCard.modelNames, ['gemini-3-flash'], 'sliced day must not leak out-of-range parent s.model');
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    invalidateConversationDirCache();
    if (prevDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('createStaticAssetStore invalidates cache on atomic replace and injects cache-busting meta', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-static-'));
  try {
    writeFileSync(
      join(dir, 'index.html'),
      '<!DOCTYPE html><html><head><link rel="stylesheet" href="/styles.css"></head><body><script src="/app.js"></script></body></html>',
    );
    writeFileSync(join(dir, 'styles.css'), 'body{color:red}');
    writeFileSync(join(dir, 'app.js'), 'console.log(1);');

    const store = createStaticAssetStore(dir);
    const v1 = store.version();
    assert.equal(v1.length, 12);
    assert.equal(store.read('styles.css'), 'body{color:red}');

    const html1 = store.renderIndexHtml();
    assert.ok(html1.includes(`<meta name="agy-asset-version" content="${v1}">`));
    assert.ok(html1.includes(`href="/styles.css?v=${v1}"`));
    assert.ok(html1.includes(`src="/app.js?v=${v1}"`));

    // Same-size atomic replacement via rename must still bust cache (ino changes)
    const tmpCss = join(dir, 'styles.css.tmp');
    writeFileSync(tmpCss, 'body{color:blu}');
    renameSync(tmpCss, join(dir, 'styles.css'));

    const v2 = store.version();
    assert.notEqual(v2, v1);
    assert.equal(store.read('styles.css'), 'body{color:blu}');
    assert.ok(store.renderIndexHtml().includes(`href="/styles.css?v=${v2}"`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test('workspaceConfig resolves Git repo root over nested AGENTS.md, loads both rules, and enforces host rule caps', () => {
  // Place temporary repo outside /tmp & /var so isExcludedWorkspacePath does not skip it during root inference
  const root = mkdtempSync(join(process.cwd(), '.agy-test-nested-rules-'));
  try {
    const repo = join(root, 'my-monorepo');
    const pkg = join(repo, 'packages', 'web');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(pkg, { recursive: true });
    const rootRule = join(repo, 'AGENTS.md');
    const pkgRule = join(pkg, 'AGENTS.md');
    const pkgReadme = join(pkg, 'README.md');
    const appFile = join(pkg, 'app.ts');

    writeFileSync(rootRule, '# Root rules\nAlways keep token conservation.\n');
    // 96KB ASCII rule with newlines -> disk bytes 96000, inline capped at 24000 bytes (~6000 tokens)
    const bigLine = `${'a'.repeat(99)}\n`;
    const bigContent = bigLine.repeat(960);
    assert.equal(Buffer.byteLength(bigContent, 'utf-8'), 96_000);
    writeFileSync(pkgRule, bigContent);
    writeFileSync(pkgReadme, '# Not a rule');
    writeFileSync(appFile, 'export const x = 1;\n');

    const fileOps = [
      {
        seq: 1,
        turn: 1,
        step: 1,
        time: 1,
        kind: 'read' as const,
        tool: 'read_file',
        path: appFile,
        name: 'app.ts',
        uri: null,
        added: 0,
        removed: 0,
        err: false,
        tokens: 10,
        inActiveWindow: true,
      },
    ];
    const wsRoots = inferWorkspaceRoots(fileOps, []);
    assert.deepEqual(wsRoots, [repo], 'must resolve .git repo root instead of stopping at pkg/AGENTS.md');

    const activeDirs = collectWorkspaceDirs(fileOps, []);
    const cfg = getLocalConfigRef(wsRoots, true, activeDirs);
    const wsRules = cfg.rules.filter((r) => r.scope === 'workspace');
    const rootEntry = wsRules.find((r) => r.path === rootRule);
    const pkgEntry = wsRules.find((r) => r.path === pkgRule);
    assert.ok(rootEntry, 'root AGENTS.md must be discovered');
    assert.ok(pkgEntry, 'nested pkg/AGENTS.md must also be discovered');
    assert.equal(pkgEntry.bytes, 96_000, 'disk bytes must preserve full file size');
    assert.ok(
      pkgEntry.estTokens <= Math.ceil(HOST_RULE_MAX_INLINE_BYTES / 4) + 50,
      `inline estTokens must respect 24KB cap, got ${pkgEntry.estTokens}`,
    );
    assert.ok(cfg.rulesEstTokens <= HOST_RULES_AGGREGATE_BUDGET_TOKENS, 'aggregate rules budget must not exceed 20K tokens');

    // Root & discovered nested rules load via loadRuleDetail; non-rule README.md & undiscovered sibling rules stay blocked
    const otherPkg = join(repo, 'packages', 'other');
    mkdirSync(otherPkg, { recursive: true });
    const otherPkgRule = join(otherPkg, 'AGENTS.md');
    writeFileSync(otherPkgRule, '# Undiscovered sibling package rule\n');

    const rootDetail = loadRuleDetail(rootRule, wsRoots, activeDirs);
    assert.ok(rootDetail?.found && rootDetail.content.includes('Root rules'));
    const pkgDetail = loadRuleDetail(pkgRule, wsRoots, activeDirs);
    assert.ok(pkgDetail?.found && pkgDetail.bytes === 96_000);
    assert.equal(loadRuleDetail(pkgReadme, wsRoots, activeDirs), null, 'non-rule README.md inside repo must stay rejected');
    assert.equal(
      loadRuleDetail(otherPkgRule, wsRoots, activeDirs),
      null,
      'sibling package rule outside session activeDirs must not be expanded into allowlist',
    );

    // Intra-workspace symlinked nested rule & newly created rule must load immediately without stale 30s cache 404
    const sharedDir = join(repo, 'docs');
    mkdirSync(sharedDir, { recursive: true });
    const sharedRuleTarget = join(sharedDir, 'shared-web.md');
    writeFileSync(sharedRuleTarget, '# Shared web guideline\n');
    const nestedRulesDir = join(pkg, '.agent', 'rules');
    mkdirSync(nestedRulesDir, { recursive: true });
    const symlinkedRule = join(nestedRulesDir, 'shared.md');
    symlinkSync(sharedRuleTarget, symlinkedRule);
    const symDetail = loadRuleDetail(symlinkedRule, wsRoots, activeDirs);
    assert.ok(symDetail?.found && symDetail.content.includes('Shared web guideline'), 'intra-workspace symlinked nested rule must load');

    // Editing an existing rule immediately reflects fresh bytes & estTokens in loadRuleDetail
    writeFileSync(rootRule, '# Root rules updated\n'.repeat(20));
    const refreshedRoot = loadRuleDetail(rootRule, wsRoots, activeDirs);
    assert.ok(refreshedRoot?.found && refreshedRoot.bytes > rootDetail.bytes && refreshedRoot.estTokens > rootDetail.estTokens);

    // Directory-scoped search at repo root itself and deep (13-level) Java paths both resolve repo root & rules
    const searchRootOps = [
      {
        seq: 2,
        turn: 1,
        step: 2,
        time: 2,
        kind: 'search' as const,
        tool: 'find_by_name',
        path: repo,
        name: 'repo',
        uri: null,
        added: 0,
        removed: 0,
        err: false,
        tokens: 10,
        inActiveWindow: true,
      },
    ];
    assert.deepEqual(inferWorkspaceRoots(searchRootOps, []), [repo], 'directory search on repo root must resolve repo itself');

    const deepDir = join(repo, 'src', 'main', 'java', 'com', 'acme', 'platform', 'service', 'order', 'v2', 'impl', 'detail', 'sub');
    mkdirSync(deepDir, { recursive: true });
    const deepRule = join(deepDir, 'AGENTS.md');
    const deepJavaFile = join(deepDir, 'OrderHandler.java');
    writeFileSync(deepRule, '# Deep Java rule\n');
    writeFileSync(deepJavaFile, 'class OrderHandler {}\n');
    const deepOps = [{ ...fileOps[0], path: deepJavaFile, name: 'OrderHandler.java' }];
    const deepRoots = inferWorkspaceRoots(deepOps, []);
    assert.deepEqual(deepRoots, [repo], '13-level deep Java file must still resolve .git repo root');
    const deepCfg = getLocalConfigRef(deepRoots, true, collectWorkspaceDirs(deepOps, []));
    assert.ok(deepCfg.rules.some((r) => r.path === rootRule), 'root rule must be discovered from deep Java path');
    assert.ok(deepCfg.rules.some((r) => r.path === deepRule), 'deep directory rule must be discovered from deep Java path');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('summarizeSessionSubagentUsage and buildFleetSnapshot handle 48+ sequential subagents without dropping the 48th', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-sub48-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'data');
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
    const appData = join(root, 'antigravity');
    const rootId = '11110000-0000-4000-8000-000000000000';
    const writeConv = (id: string, rows: Array<Record<string, unknown>>) => {
      const dir = join(appData, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    };

    const now = Date.parse('2026-12-09T10:00:00Z');
    const rootRows: Array<Record<string, unknown>> = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: new Date(now).toISOString(), content: 'fan out 48' },
    ];
    let stepIdx = 1;
    const subIds: string[] = [];
    for (let i = 1; i <= 48; i++) {
      const subId = `22220000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      subIds.push(subId);
      const ts = new Date(now + i * 1000).toISOString();
      rootRows.push({
        step_index: stepIdx++,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts,
        model: 'gemini-3-pro',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: `Worker ${i}`, TypeName: 'research' } }],
      });
      rootRows.push({
        step_index: stepIdx++,
        type: 'GENERIC',
        status: 'DONE',
        created_at: ts,
        content: `{"conversationId":"${subId}"}`,
      });
      writeConv(subId, [
        { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: ts, content: `Subagent from ${rootId}` },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: ts,
          model: 'gemini-3-flash',
          input_tokens: 80,
          cache_read_tokens: 10,
          output_tokens: 11,
          content: `worker ${i} done`,
        },
      ]);
    }
    writeConv(rootId, rootRows);
    invalidateConversationDirCache();

    const rootSnap = analyzeConversation(appData, rootId, { includeLocalConfig: false });
    assert.ok(rootSnap);
    assert.equal(rootSnap.subagents.length, 48);

    const summary = summarizeSessionSubagentUsage([appData], rootId, rootSnap);
    assert.ok(summary);
    assert.equal(summary.count, 48, 'all 48 subagents must be counted (root must not consume scan budget)');
    assert.equal(summary.billedTokens, 48 * 101);
    assert.equal(summary.truncated, undefined);

    const fleet = await buildFleetSnapshot([appData], rootId, { force: true });
    assert.equal(fleet.agents.length, 49);
    const missingTranscripts = fleet.agents.filter((a) => !a.hasTranscript);
    assert.equal(missingTranscripts.length, 0, 'all 48 subagents must have transcripts scanned in Fleet');
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    invalidateConversationDirCache();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildFleetSnapshot distinguishes Swarm blocked workstreams from failed and marks standby Swarm members waiting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-swarm-state-'));
  try {
    const appData = join(root, 'antigravity');
    const coordId = '33330000-0000-4000-8000-000000000001';
    const workerId = '33330000-0000-4000-8000-000000000002';
    const killedId = '33330000-0000-4000-8000-000000000003';
    const subId = '33330000-0000-4000-8000-000000000004';
    const ts = '2026-12-09T10:00:00Z';

    const writeConv = (id: string, rows: Array<Record<string, unknown>>) => {
      const dir = join(appData, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    };

    writeConv(coordId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: ts, content: '/swarm test' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts,
        model: 'gemini-3-pro',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 50,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'One-shot Sub', TypeName: 'research' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: ts, content: `{"conversationId":"${subId}"}` },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts, model: 'gemini-3-pro', input_tokens: 1200, cache_read_tokens: 0, output_tokens: 40, content: 'standing by' },
    ]);
    writeConv(workerId, [
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts, model: 'gemini-3-pro', input_tokens: 800, cache_read_tokens: 0, output_tokens: 30, content: 'finished first task, awaiting next mention' },
    ]);
    writeConv(killedId, [
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts, model: 'gemini-3-pro', input_tokens: 500, cache_read_tokens: 0, output_tokens: 20, content: 'done before kill' },
    ]);
    writeConv(subId, [
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts, model: 'gemini-3-flash', input_tokens: 400, cache_read_tokens: 0, output_tokens: 20, content: 'subagent done' },
    ]);

    const swarmDir = join(appData, 'brain', coordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Swarm State Test',
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator' },
          builder: { conversation_id: workerId, role: 'worker' },
          retired: { conversation_id: killedId, role: 'worker', killed: true },
        },
      }),
    );
    writeFileSync(
      join(swarmDir, 'view.json'),
      JSON.stringify({
        title: 'Swarm State Test',
        workstreams: [
          { id: 'w1', title: 'Wait Upstream', owners: ['builder'], state: 'blocked', note: 'waiting on API' },
          { id: 'w2', title: 'Broken Build', owners: ['builder'], state: 'failed', note: 'compile error' },
        ],
      }),
    );

    const fleet = await buildFleetSnapshot([appData], coordId, { force: true });
    const worker = fleet.agents.find((a) => a.id === workerId);
    const killed = fleet.agents.find((a) => a.id === killedId);
    const sub = fleet.agents.find((a) => a.id === subId);
    assert.equal(worker?.status, 'waiting', 'live standby Swarm member must be waiting, not done');
    assert.equal(killed?.status, 'killed', 'killed Swarm member must be killed');
    assert.equal(sub?.status, 'done', 'one-shot non-Swarm subagent must still be done');

    const blockedTask = fleet.tasks.find((t) => t.subject === 'Wait Upstream');
    const failedTask = fleet.tasks.find((t) => t.subject === 'Broken Build');
    assert.equal(blockedTask?.status, 'blocked', 'Swarm blocked workstream must map to blocked, not failed');
    assert.equal(failedTask?.status, 'failed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refreshConversationList clears loaded flag on first-page RPC 503 failure while preserving cached metadata', async () => {
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  let mode: 'ok' | 'fail' = 'ok';
  const convA = '44440000-0000-4000-8000-000000000001';

  const srv = createServer((req, res) => {
    req.resume();
    if (mode === 'fail') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unavailable' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        conversations: [{ id: convA, title: 'Session A', archived: false }],
      }),
    );
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-token';
  resetConversationServiceForTests();

  try {
    await refreshConversationList(true);
    assert.equal(isTopLevelListLoaded(), true);
    assert.equal(isKnownTopLevelConversation(convA), true);

    mode = 'fail';
    await refreshConversationList(true);
    assert.equal(isTopLevelListLoaded(), false, 'first-page 503 failure must clear loaded completeness flag');
    assert.equal(isKnownTopLevelConversation(convA), true, 'prior known top-level cache must be preserved');

    mode = 'ok';
    await refreshConversationList(true);
    assert.equal(isTopLevelListLoaded(), true, 'subsequent successful RPC must restore loaded flag');
  } finally {
    resetConversationServiceForTests();
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('summarizeSessionSubagentUsage caches 68+ subagents without thrashing parseCache or rereading unchanged files', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-sub68-cache-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'data');
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
    const appData = join(root, 'antigravity');
    const rootId = '55550000-0000-4000-8000-000000000000';
    const writeConv = (id: string, rows: Array<Record<string, unknown>>) => {
      const dir = join(appData, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'transcript.jsonl');
      writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
      return file;
    };

    const ts = '2026-12-09T11:00:00Z';
    const rootRows: Array<Record<string, unknown>> = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: ts, content: 'launch 68 subagents' },
    ];
    let stepIdx = 1;
    const childPaths: string[] = [];
    for (let i = 1; i <= 68; i++) {
      const cid = `55550000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      rootRows.push({
        step_index: stepIdx++,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts,
        model: 'gemini-3-pro',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: `W${i}`, TypeName: 'research' } }],
      });
      rootRows.push({
        step_index: stepIdx++,
        type: 'GENERIC',
        status: 'DONE',
        created_at: ts,
        content: `{"conversationId":"${cid}"}`,
      });
      const p = writeConv(cid, [
        {
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: ts,
          model: 'gemini-3-flash',
          input_tokens: 100,
          cache_read_tokens: 0,
          output_tokens: 10,
          content: `done ${i}`,
        },
      ]);
      childPaths.push(p);
    }
    writeConv(rootId, rootRows);

    const rootSnap1 = analyzeConversation(appData, rootId, { includeLocalConfig: false });
    assert.ok(rootSnap1);
    const sum1 = summarizeSessionSubagentUsage([appData], rootId, rootSnap1);
    assert.ok(sum1);
    assert.equal(sum1.count, 68);
    assert.equal(sum1.billedTokens, 68 * 110);

    // Root snapshot must remain resident in parseCache (not evicted by 68 child scans)
    const rootSnap2 = analyzeConversation(appData, rootId, { includeLocalConfig: false });
    assert.strictEqual(rootSnap2, rootSnap1, '68 child subagent scans must not evict root snapshot from parseCache');

    // Unchanged child transcripts must be served from lightweight usage cache with 0 file reads
    const lockedChild = childPaths[0];
    chmodSync(lockedChild, 0o000);
    try {
      const sum2 = summarizeSessionSubagentUsage([appData], rootId, rootSnap2);
      assert.ok(sum2);
      assert.equal(sum2.count, 68);
      assert.equal(sum2.billedTokens, 68 * 110);
    } finally {
      chmodSync(lockedChild, 0o644);
    }

    // Modifying one child transcript invalidates only that child's cache signature
    const updatedId = `55550000-0000-4000-8000-${String(1).padStart(12, '0')}`;
    writeConv(updatedId, [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts,
        model: 'gemini-3-flash',
        input_tokens: 200,
        cache_read_tokens: 0,
        output_tokens: 10,
        content: 'updated 1',
      },
    ]);
    const sum3 = summarizeSessionSubagentUsage([appData], rootId, rootSnap2);
    assert.ok(sum3);
    assert.equal(sum3.billedTokens, 67 * 110 + 210);
  } finally {
    resetInsightsStateForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Insights v11 disk cache upgrades legacy nested workspaceRoot to .git repo root without force refresh', () => {
  const root = mkdtempSync(join(process.cwd(), '.agy-test-v11-upgrade-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
    const repo = join(root, 'project');
    const nested = join(repo, 'packages', 'nestedpkg');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(nested, { recursive: true });
    const nestedFile = join(nested, 'index.ts');
    writeFileSync(nestedFile, 'export const v = 1;\n');

    const appData = join(root, 'antigravity');
    const convId = '66660000-0000-4000-8000-000000000001';
    const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const ts = new Date().toISOString();
    const transcriptFile = join(logsDir, 'transcript.jsonl');
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: ts, content: 'check nested' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: ts,
          model: 'gemini-3-pro',
          input_tokens: 500,
          cache_read_tokens: 0,
          output_tokens: 50,
          tool_calls: [{ name: 'read_file', args: { Path: nestedFile } }],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: ts, content: 'export const v = 1;' }),
      ].join('\n') + '\n',
    );
    const st = statSync(transcriptFile);
    const dayKey = toLocalDateKey(st.mtimeMs);
    const hourKey = `${dayKey} 12`;

    // Seed v12 ledger pointing workspaceRoot/projectName at nestedpkg
    writeFileSync(
      join(dataDir, 'insights-cache.v12.json'),
      JSON.stringify({
        version: 12,
        savedAt: Date.now(),
        sessions: {
          [convId]: {
            id: convId,
            mtime: st.mtimeMs,
            size: st.size,
            createdAt: st.mtimeMs,
            updatedAt: st.mtimeMs,
            model: 'gemini-3-pro',
            shortModel: 'Gemini 3 Pro',
            turns: 1,
            steps: 3,
            billedTokens: 550,
            inputTokens: 500,
            cacheReadTokens: 0,
            outputTokens: 50,
            timedOutputTokens: 50,
            currentPromptTokens: 500,
            contextWindow: 1_000_000,
            cacheHitRate: 0,
            compactions: 0,
            activeMs: 1000,
            llmMs: 500,
            toolBusyMs: 200,
            overheadMs: 300,
            idleCarvedMs: 0,
            wallMs: 1000,
            llmCalls: 1,
            toolCalls: 1,
            breakdown: emptyBreakdown(),
            billedSlices: {
              system: 500,
              checkpoint: 0,
              user: 0,
              inject: 0,
              skill: 0,
              toolCalls: 0,
              thinking: 0,
              answers: 50,
            },
            lastUser: 'check nested',
            firstSnippet: 'check nested',
            workspaceRoot: nested,
            projectName: 'nestedpkg',
            projectPath: nested,
            daily: {
              [dayKey]: {
                billedTokens: 550,
                inputTokens: 500,
                cacheReadTokens: 0,
                outputTokens: 50,
                timedOutputTokens: 50,
                turns: 1,
                userTurns: 1,
                toolCalls: 1,
                llmCalls: 1,
                compactions: 0,
                activeMs: 1000,
                llmMs: 500,
                toolBusyMs: 200,
                overheadMs: 300,
                idleCarvedMs: 0,
                wallMs: 1000,
                billedSlices: {
                  system: 500,
                  checkpoint: 0,
                  user: 0,
                  inject: 0,
                  skill: 0,
                  toolCalls: 0,
                  thinking: 0,
                  answers: 50,
                },
                skills: {},
                skillTokens: {},
                tools: {},
                toolTokens: {},
                cmds: {},
                cmdDurationMs: {},
                models: {
                  'gemini-3-pro': {
                    shortName: 'Gemini 3 Pro',
                    tokens: 550,
                    inputTokens: 500,
                    cacheReadTokens: 0,
                    outputTokens: 50,
                    timedOutputTokens: 50,
                    thinkingTokens: 0,
                    llmMs: 500,
                    calls: 1,
                  },
                },
                cacheSurvival: {},
              },
            },
            hourly: { [hourKey]: { billedTokens: 550, turns: 1, toolCalls: 1 } },
            skills: {},
            skillTokens: {},
            tools: {},
            toolTokens: {},
            cmds: {},
            cmdDurationMs: {},
            models: {
              'gemini-3-pro': {
                shortName: 'Gemini 3 Pro',
                tokens: 550,
                inputTokens: 500,
                cacheReadTokens: 0,
                outputTokens: 50,
                timedOutputTokens: 50,
                thinkingTokens: 0,
                llmMs: 500,
                calls: 1,
              },
            },
            cacheSurvival: {},
          },
        },
      }),
    );

    const snap = analyzeConversation(appData, convId, { includeLocalConfig: false });
    assert.ok(snap);
    assert.equal(snap.summary.workspaceRoot, repo);
    syncSessionIntoInsights(appData, convId, snap, st.mtimeMs, st.size);

    const insights = buildInsightsSnapshot([appData], { preset: '7d', forceRefresh: false });
    const card = insights.sessions.find((s) => s.id === convId);
    assert.ok(card);
    assert.equal(card.project, 'project', 'upgraded Insights session must report git repo root project name');
    assert.ok(
      insights.projects.some((p) => p.name === 'project') && !insights.projects.some((p) => p.name === 'nestedpkg'),
      'Insights project leaderboard must use upgraded repo root rather than legacy nestedpkg',
    );
  } finally {
    resetInsightsStateForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildFleetSnapshot treats Swarm member with in-flight tool call and no RPC state as running', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-swarm-inflight-'));
  try {
    const appData = join(root, 'antigravity');
    const coordId = '77770000-0000-4000-8000-000000000001';
    const activeWorkerId = '77770000-0000-4000-8000-000000000002';
    const standbyWorkerId = '77770000-0000-4000-8000-000000000003';
    const ts = '2026-12-09T11:30:00Z';

    const writeConv = (id: string, rows: Array<Record<string, unknown>>) => {
      const dir = join(appData, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    };

    writeConv(coordId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: ts, content: '/swarm build' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts, model: 'gemini-3-pro', input_tokens: 600, cache_read_tokens: 0, output_tokens: 30, content: 'waiting' },
    ]);
    // Last step is PLANNER_RESPONSE invoking run_command with no tool result yet
    writeConv(activeWorkerId, [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts,
        model: 'gemini-3-pro',
        input_tokens: 900,
        cache_read_tokens: 0,
        output_tokens: 40,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
      },
    ]);
    writeConv(standbyWorkerId, [
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts, model: 'gemini-3-pro', input_tokens: 500, cache_read_tokens: 0, output_tokens: 20, content: 'standing by' },
    ]);

    const staleWorkerId = '77770000-0000-4000-8000-000000000004';
    const cancelledWorkerId = '77770000-0000-4000-8000-000000000005';
    writeConv(staleWorkerId, [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts,
        model: 'gemini-3-pro',
        input_tokens: 900,
        cache_read_tokens: 0,
        output_tokens: 40,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
      },
    ]);
    const staleFile = join(appData, 'brain', staleWorkerId, '.system_generated', 'logs', 'transcript.jsonl');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(staleFile, twoHoursAgo, twoHoursAgo);

    writeConv(cancelledWorkerId, [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'CANCELLED',
        created_at: ts,
        model: 'gemini-3-pro',
        input_tokens: 900,
        cache_read_tokens: 0,
        output_tokens: 40,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
      },
    ]);

    const swarmDir = join(appData, 'brain', coordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'In-flight Swarm',
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator' },
          runner: { conversation_id: activeWorkerId, role: 'worker' },
          standby: { conversation_id: standbyWorkerId, role: 'worker' },
          stale: { conversation_id: staleWorkerId, role: 'worker' },
          cancelled: { conversation_id: cancelledWorkerId, role: 'worker' },
        },
      }),
    );

    const fleet = await buildFleetSnapshot([appData], coordId, { force: true });
    const runner = fleet.agents.find((a) => a.id === activeWorkerId);
    const standby = fleet.agents.find((a) => a.id === standbyWorkerId);
    const stale = fleet.agents.find((a) => a.id === staleWorkerId);
    const cancelled = fleet.agents.find((a) => a.id === cancelledWorkerId);
    assert.equal(runner?.status, 'running', 'Swarm member with fresh unreturned run_command must be running');
    assert.equal(standby?.status, 'waiting', 'completed standby Swarm member must remain waiting');
    assert.equal(stale?.status, 'waiting', 'stale (>30m) interrupted tool call without RPC must not stick in running');
    assert.equal(cancelled?.status, 'waiting', 'CANCELLED tool call without RPC must not be marked running');
    assert.equal(fleet.stats.running, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

test('consumeReloadState restores manualConv UUID or empty auto-follow mode and rejects malformed IDs', () => {
  const prevStorage = (globalThis as { sessionStorage?: Storage }).sessionStorage;
  const store = new Map<string, string>();
  (globalThis as { sessionStorage?: Storage }).sessionStorage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => [...store.keys()][i] ?? null,
    removeItem: (k: string) => {
      store.delete(k);
    },
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };

  try {
    const betaId = '88880000-0000-4000-8000-000000000002';
    store.set(
      'agy-context:hot-reload-state:v1',
      JSON.stringify({ tab: 'timeline', preset: '30d', manualConv: betaId }),
    );
    const restored = consumeReloadState(['overview', 'timeline'], ['today', '7d', '30d', 'all']);
    assert.equal(restored.tab, 'timeline');
    assert.equal(restored.preset, '30d');
    assert.equal(restored.manualConv, betaId);

    store.set('agy-context:hot-reload-state:v1', JSON.stringify({ tab: 'overview', preset: '7d', manualConv: '' }));
    const autoFollow = consumeReloadState(['overview', 'timeline'], ['today', '7d', '30d', 'all']);
    assert.equal(autoFollow.manualConv, '');

    store.set(
      'agy-context:hot-reload-state:v1',
      JSON.stringify({ tab: 'overview', preset: '7d', manualConv: '../not-a-uuid' }),
    );
    const bad = consumeReloadState(['overview', 'timeline'], ['today', '7d', '30d', 'all']);
    assert.equal(bad.manualConv, undefined);
  } finally {
    if (prevStorage === undefined) delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    else (globalThis as { sessionStorage?: Storage }).sessionStorage = prevStorage;
  }
});

test('successful CHECKPOINT usage is billed in session and Insights while failed CHECKPOINT/skill/subagent, dryRun edits, and Cache Guard delta are excluded', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr-round3-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    const appData = join(root, 'antigravity');
    const dataDir = join(root, 'data');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    const convId = '99990000-0000-4000-8000-000000000001';
    const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const nowIso = new Date().toISOString();

    const rawSteps = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: 'audit repo' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: nowIso,
        model: 'gemini-3-pro',
        input_tokens: 100_000,
        cache_read_tokens: 400_000,
        output_tokens: 2_000,
        tool_calls: [
          { name: 'read_file', args: { Path: '/Users/demo/.gemini/config/skills/compiler/SKILL.md' } },
          { name: 'invoke_subagent', args: { Role: 'dev', TypeName: 'research', Prompt: 'check' } },
          { name: 'mcp_agy-fast_fast_apply_edits', args: { dryRun: true, edits: [{ path: '/tmp/a.ts', hunks: [{ target: 'a', replacement: 'b' }] }] } },
        ],
      },
      { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'ERROR', created_at: nowIso, error: 'ENOENT: no such file' },
      { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'ERROR', created_at: nowIso, error: 'spawn quota exceeded' },
      { step_index: 4, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: nowIso, content: '0 files modified (dryRun)' },
      // Failed checkpoint must not split epoch or be billed
      { step_index: 5, type: 'CHECKPOINT', source: 'SYSTEM', status: 'ERROR', created_at: nowIso, input_tokens: 99_999, cache_read_tokens: 0, output_tokens: 0, error: 'compact failed' },
      // Successful checkpoint with real prompt + cache + output billing
      { step_index: 6, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', created_at: nowIso, input_tokens: 5_000, cache_read_tokens: 505_000, output_tokens: 7_500, content: 'compacted summary' },
      // Cache Guard UI-only notice must be excluded from Inspector delta added steps
      { step_index: 7, type: 'ERROR_MESSAGE', source: 'SYSTEM_SDK', status: 'DONE', created_at: nowIso, error: '[Cache Guard] 建议 /compact' },
      { step_index: 8, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: 'continue' },
      { step_index: 9, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 32_000, cache_read_tokens: 0, output_tokens: 800, content: 'done' },
    ];
    writeFileSync(join(logsDir, 'transcript.jsonl'), `${rawSteps.map((r) => JSON.stringify(r)).join('\n')}\n`);

    const snap = analyzeConversation(appData, convId, { includeLocalConfig: false });
    assert.ok(snap);

    // #01: Successful checkpoint billing (5,000 + 505,000 + 7,500 = 517,500) added to planner billing (534,800) => 1,052,300
    assert.equal(snap.summary.sessionInputTokens, 137_000);
    assert.equal(snap.summary.sessionCacheReadTokens, 905_000);
    assert.equal(snap.summary.sessionTotalPromptTokens, 1_042_000);
    assert.equal(snap.summary.totalOutputTokens, 10_300);
    assert.equal(snap.summary.totalBilledTokens, 1_052_300);
    assert.equal(
      snap.summary.generatedReasoning + snap.summary.generatedAnswerTokens + snap.summary.generatedCallTokens,
      snap.summary.totalOutputTokens,
    );
    assert.equal(snap.models.length, 1);
    assert.equal(snap.models[0].totalPromptTokens, 1_042_000);
    assert.equal(snap.models[0].outputTokens, 10_300);

    // Overview cumulative prompt breakdown strictly conserves sessionTotalPromptTokens
    const cum = accumulateRequestBreakdown(snap.requests, 0, snap.checkpoints);
    assert.equal(cum.total, snap.summary.sessionTotalPromptTokens);

    // Insights matches session billing and attributes checkpoint cost to tokenBreakdown checkpoint slice
    const ins = buildInsightsSnapshot([appData], { preset: '7d', forceRefresh: true });
    assert.equal(ins.kpis.billedTokens, 1_052_300);
    assert.equal(ins.kpis.inputTokens, 137_000);
    assert.equal(ins.kpis.cacheReadTokens, 905_000);
    assert.equal(ins.kpis.outputTokens, 10_300);
    const cpSlice = ins.tokenBreakdown.find((b) => b.key === 'checkpoint')?.value ?? 0;
    assert.ok(cpSlice >= 517_500);
    const sliceSum = ins.tokenBreakdown.reduce((a, b) => a + b.value, 0);
    assert.equal(sliceSum, ins.kpis.billedTokens);
    assert.equal(ins.models.find((m) => m.model === 'gemini-3-pro')?.tokens, 1_052_300);

    // #09: dryRun apply_edits emits zero write fileOps
    assert.equal(snap.fileOps.filter((op) => op.kind === 'write').length, 0);
    assert.deepEqual(
      extractFileOps({
        seq: 4,
        turn: 1,
        step: 1,
        time: 1,
        toolName: 'mcp_agy-fast_fast_apply_edits',
        args: { dryRun: true, edits: [{ path: '/tmp/a.ts', hunks: [{ target: 'a', replacement: 'b' }] }] },
        err: false,
        tokens: 100,
        inActiveWindow: true,
      }),
      [],
    );

    // #10: Failed SKILL.md read is not counted as a loaded skill
    assert.equal(snap.counts.skills, 0);
    assert.equal(snap.skillTally.length, 0);
    assert.equal(snap.events.some((e) => e.kind === 'skill'), false);
    assert.equal(ins.skills.length, 0);

    // #11: Failed invoke_subagent without child UUID does not emit "Spawned subagent" event or increment subagentCount
    assert.equal(snap.summary.subagentCount, 0);
    assert.equal(snap.events.some((e) => e.kind === 'agent'), false);
    assert.equal(snap.subagents.length, 1);
    assert.equal(snap.subagents[0].status, 'ERROR');

    // #33: Cache Guard UI-only ERROR_MESSAGE is omitted from computeStepDelta addedSeqs
    const delta = computeStepDelta(snap.nodes, snap.requests, snap.current, 9, 1);
    assert.equal(delta.addedSeqs.includes(7), false, 'Cache Guard notice seq=7 must not appear in delta addedSeqs');
    assert.equal(delta.addedSeqs.includes(8), true, 'genuine user input seq=8 must remain in delta addedSeqs');
  } finally {
    resetInsightsStateForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('getLocalConfigRef and loadRuleDetail honor ~/.gemini/config/config.json plugin enabled overrides over plugin.json disabled', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'agy-plugin-cfg-'));
  const prevHome = process.env.HOME;
  try {
    process.env.HOME = fakeHome;
    const cfgDir = join(fakeHome, '.gemini', 'config');
    const pluginsDir = join(cfgDir, 'plugins');
    const turnedOffDir = join(pluginsDir, 'default-on-user-off');
    const turnedOnDir = join(pluginsDir, 'default-off-user-on');
    mkdirSync(join(turnedOffDir, 'rules'), { recursive: true });
    mkdirSync(join(turnedOnDir, 'rules'), { recursive: true });

    writeFileSync(join(turnedOffDir, 'plugin.json'), JSON.stringify({ name: 'default-on-user-off' }));
    const offRulePath = join(turnedOffDir, 'rules', 'OFF.md');
    writeFileSync(offRulePath, '# Should be hidden when user disables plugin\n');

    writeFileSync(join(turnedOnDir, 'plugin.json'), JSON.stringify({ name: 'default-off-user-on', disabled: true }));
    const onRulePath = join(turnedOnDir, 'rules', 'ON.md');
    writeFileSync(onRulePath, '# Should load when user enables plugin\n');

    writeFileSync(
      join(cfgDir, 'config.json'),
      JSON.stringify({
        plugins: {
          'default-on-user-off': { enabled: false },
          'default-off-user-on': { enabled: true },
        },
      }),
    );

    const ref = getLocalConfigRef([], true, [], false);
    assert.equal(ref.rules.some((r) => r.path === offRulePath), false, 'user-disabled plugin rules must be skipped');
    assert.equal(ref.rules.some((r) => r.path === onRulePath), true, 'user-enabled plugin rules must override plugin.json disabled');

    assert.equal(loadRuleDetail(offRulePath, [], []), null, 'loadRuleDetail must refuse user-disabled plugin rule');
    const detail = loadRuleDetail(onRulePath, [], []);
    assert.ok(detail && detail.content.includes('Should load when user enables plugin'));
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('CR round 4: v11->v12 checkpoint reindex, tps excludes untimed checkpoint output, partial apply_edits status, firstSnippet & timeline excludeFromPrompt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr-r4-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const cacheDir = join(root, 'cache');
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
    const appData = join(root, 'app');
    const convId = 'aaaa4444-4444-4444-8444-444444444444';
    const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const workDir = join(root, 'repo');
    mkdirSync(workDir, { recursive: true });
    const okFile = join(workDir, 'demo.txt');
    writeFileSync(okFile, 'xyz\n');

    const t0 = Date.now() - 60_000;
    const iso = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();
    const partialOut = [
      `Created At: ${iso(10_000)}`,
      `Completed At: ${iso(10_500)}`,
      'Partial edit applied (1/2 file(s) written; 1 file(s) failed — do NOT re-send applied files):',
      '',
      'Failed (retry all intended edits for these failed files; skip applied files):',
      `- missing.txt: ENOENT: no such file or directory`,
      '',
      'Applied:',
      '- demo.txt: updated (1 match), lines +0',
      '--- diff ---',
      '- unrelated decoy line',
    ].join('\n');

    const transcriptFile = join(logsDir, 'transcript.jsonl');
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          created_at: iso(0),
          content: '<USER_REQUEST>\nFirst question keyword ALPHA_ORIGIN\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          created_at: iso(10_000),
          model: 'gemini-3-pro',
          input_tokens: 100_000,
          cache_read_tokens: 200_000,
          output_tokens: 1_000,
          content: 'Applying edits',
          tool_calls: [
            {
              name: 'mcp_agy-fast_fast_apply_edits',
              args: {
                cwd: workDir,
                bestEffort: true,
                edits: [
                  { path: 'demo.txt', hunks: [{ target: 'abc', replacement: 'xyz' }] },
                  { path: 'missing.txt', hunks: [{ target: 'a', replacement: 'b' }] },
                ],
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'ERROR',
          created_at: iso(10_500),
          content: partialOut,
          error: 'Partial edit failed for 1 file',
        }),
        // Successful CHECKPOINT with 5,000 output tokens and no LLM timing duration
        JSON.stringify({
          step_index: 3,
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: iso(15_000),
          input_tokens: 20_000,
          cache_read_tokens: 280_000,
          output_tokens: 5_000,
          content: 'Compacted summary',
        }),
        // UI-only Cache Guard notice must be excluded from next request's brief.inputs
        JSON.stringify({
          step_index: 4,
          type: 'ERROR_MESSAGE',
          source: 'SYSTEM_SDK',
          status: 'ERROR',
          created_at: iso(16_000),
          error: '[Cache Guard] 建议 /compact · 演示通知',
        }),
        JSON.stringify({
          step_index: 5,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          created_at: iso(20_000),
          content: '<USER_REQUEST>\nSecond turn follow-up OMEGA_LATEST\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 6,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          created_at: iso(30_000),
          model: 'gemini-3-pro',
          input_tokens: 5_000,
          cache_read_tokens: 15_000,
          output_tokens: 1_000,
          content: 'All done',
        }),
      ].join('\n') + '\n',
    );

    const st = statSync(transcriptFile);
    const dayKey = toLocalDateKey(t0);
    const delV11Id = 'bbbb4444-4444-4444-8444-444444444444';

    // #1: Seed a pre-upgrade v11 cache where the live convId has identical mtime/size but omits checkpoint billing,
    // plus a deleted v11 session that must survive the v11 -> v12 upgrade.
    mkdirSync(cacheDir, { recursive: true });
    const legacyV11Base = {
      mtime: st.mtimeMs,
      size: st.size,
      createdAt: t0,
      updatedAt: t0 + 30_000,
      model: 'gemini-3-pro',
      shortModel: 'Gemini 3 Pro',
      turns: 2,
      steps: 7,
      billedTokens: 322_000, // deliberately missing the 305,000 checkpoint billing
      inputTokens: 105_000,
      cacheReadTokens: 215_000,
      outputTokens: 2_000,
      currentPromptTokens: 20_000,
      contextWindow: 1_000_000,
      cacheHitRate: 0.67,
      compactions: 1,
      activeMs: 20_400,
      llmMs: 20_000,
      toolBusyMs: 400,
      overheadMs: 0,
      idleCarvedMs: 0,
      wallMs: 30_000,
      llmCalls: 2,
      toolCalls: 1,
      breakdown: emptyBreakdown(),
      billedSlices: {
        system: 320_000,
        checkpoint: 0,
        user: 0,
        inject: 0,
        skill: 0,
        toolCalls: 0,
        thinking: 0,
        answers: 2_000,
      },
      lastUser: 'Second turn follow-up OMEGA_LATEST',
      firstSnippet: 'First question keyword ALPHA_ORIGIN',
      daily: {
        [dayKey]: {
          billedTokens: 322_000,
          inputTokens: 105_000,
          cacheReadTokens: 215_000,
          outputTokens: 2_000,
          turns: 2,
          userTurns: 2,
          toolCalls: 1,
          llmCalls: 2,
          compactions: 1,
          activeMs: 20_400,
          llmMs: 20_000,
          toolBusyMs: 400,
          overheadMs: 0,
          idleCarvedMs: 0,
          wallMs: 30_000,
          billedSlices: {
            system: 320_000,
            checkpoint: 0,
            user: 0,
            inject: 0,
            skill: 0,
            toolCalls: 0,
            thinking: 0,
            answers: 2_000,
          },
          skills: {},
          skillTokens: {},
          tools: {},
          toolTokens: {},
          cmds: {},
          cmdDurationMs: {},
          models: {
            'gemini-3-pro': {
              shortName: 'Gemini 3 Pro',
              tokens: 322_000,
              inputTokens: 105_000,
              cacheReadTokens: 215_000,
              outputTokens: 2_000,
              thinkingTokens: 0,
              llmMs: 20_000,
              calls: 2,
            },
          },
          cacheSurvival: {},
        },
      },
      hourly: {},
      skills: {},
      skillTokens: {},
      tools: {},
      toolTokens: {},
      cmds: {},
      cmdDurationMs: {},
      models: {
        'gemini-3-pro': {
          shortName: 'Gemini 3 Pro',
          tokens: 322_000,
          inputTokens: 105_000,
          cacheReadTokens: 215_000,
          outputTokens: 2_000,
          thinkingTokens: 0,
          llmMs: 20_000,
          calls: 2,
        },
      },
      cacheSurvival: {},
    };
    writeFileSync(
      join(cacheDir, 'insights-cache.v11.json'),
      JSON.stringify({
        version: 11,
        sessions: {
          [convId]: { ...legacyV11Base, id: convId },
          [delV11Id]: {
            ...legacyV11Base,
            id: delV11Id,
            billedTokens: 9_000,
            inputTokens: 8_000,
            cacheReadTokens: 0,
            outputTokens: 1_000,
            llmMs: 10_000,
            lastUser: '',
            firstSnippet: '',
            deletedAt: t0 + 40_000,
            daily: {
              [dayKey]: {
                ...legacyV11Base.daily[dayKey],
                billedTokens: 9_000,
                inputTokens: 8_000,
                cacheReadTokens: 0,
                outputTokens: 1_000,
                llmMs: 10_000,
                billedSlices: {
                  system: 8_000,
                  checkpoint: 0,
                  user: 0,
                  inject: 0,
                  skill: 0,
                  toolCalls: 0,
                  thinking: 0,
                  answers: 1_000,
                },
                models: {
                  'gemini-3-pro': {
                    shortName: 'Gemini 3 Pro',
                    tokens: 9_000,
                    inputTokens: 8_000,
                    cacheReadTokens: 0,
                    outputTokens: 1_000,
                    thinkingTokens: 0,
                    llmMs: 10_000,
                    calls: 1,
                  },
                },
              },
            },
            models: {
              'gemini-3-pro': {
                shortName: 'Gemini 3 Pro',
                tokens: 9_000,
                inputTokens: 8_000,
                cacheReadTokens: 0,
                outputTokens: 1_000,
                thinkingTokens: 0,
                llmMs: 10_000,
                calls: 1,
              },
            },
          },
        },
      }),
    );

    const snap = analyzeConversation(appData, convId, { includeLocalConfig: false });
    assert.ok(snap);

    // #5: Single-session TPS uses timed request output (2,000 / 20s = 100 tok/s), NOT 7,000 / 20s = 350 tok/s
    assert.equal(snap.summary.totalOutputTokens, 7_000);
    assert.equal(snap.timing.timedOutputTokens, 2_000);
    assert.equal(snap.timing.llmMs, 20_000);
    assert.equal(snap.timing.tps, 100);

    // #3: Partial apply_edits marks demo.txt err=false and missing.txt err=true, and counts 1 successful write
    const demoOp = snap.fileOps.find((op) => op.name === 'demo.txt');
    const missingOp = snap.fileOps.find((op) => op.name === 'missing.txt');
    assert.ok(demoOp && missingOp);
    assert.equal(demoOp.err, false, 'applied file in partial bestEffort batch must not be marked err');
    assert.equal(missingOp.err, true, 'failed file in partial bestEffort batch must remain err');
    assert.equal(snap.counts.fileWrites, 1);

    // Conservative fallback: when partial output is truncated and omits a file, keep step-level err
    const truncatedOps = extractFileOps({
      seq: 2,
      turn: 1,
      step: 1,
      time: t0,
      toolName: 'mcp_agy-fast_fast_apply_edits',
      args: {
        cwd: workDir,
        bestEffort: true,
        edits: [
          { path: 'demo.txt', hunks: [{ target: 'a', replacement: 'b' }] },
          { path: 'omitted.txt', hunks: [{ target: 'a', replacement: 'b' }] },
        ],
      },
      output: 'Partial edit applied (1/2 file(s) written):\n\nApplied:\n- demo.txt: updated (1 match)',
      err: true,
      tokens: 100,
      inActiveWindow: true,
    });
    assert.equal(truncatedOps.find((o) => o.name === 'demo.txt')?.err, false);
    assert.equal(truncatedOps.find((o) => o.name === 'omitted.txt')?.err, true);

    // Partial apply with absolute/./ paths + hunk-level failure syntax (`- <rel> hunk #1:`) even when step err=false
    const absAndHunkOps = extractFileOps({
      seq: 2,
      turn: 1,
      step: 1,
      time: t0,
      toolName: 'mcp_agy-fast_fast_apply_edits',
      args: {
        cwd: workDir,
        bestEffort: true,
        edits: [
          { path: join(workDir, 'demo.txt'), hunks: [{ target: 'a', replacement: 'b' }] },
          { path: './missing.txt', hunks: [{ target: 'a', replacement: 'b' }] },
        ],
      },
      output: [
        'Encountered error in tool execution: Partial edit applied (1/2 file(s) written; 1 file(s) failed):',
        '',
        'Failed:',
        '- missing.txt hunk #1: target text not found.',
        '',
        'Applied:',
        '- demo.txt: updated (1 match), lines +0',
      ].join('\n'),
      err: false,
      tokens: 100,
      inActiveWindow: true,
    });
    assert.equal(absAndHunkOps.find((o) => o.name === 'demo.txt')?.err, false);
    assert.equal(absAndHunkOps.find((o) => o.name === 'missing.txt')?.err, true);

    // #10: StepBrief.inputs must omit excludeFromPrompt Cache Guard notice (seq=4)
    const postCpReq = snap.requests.find((r) => r.seq === 6);
    assert.ok(postCpReq);
    assert.equal(
      postCpReq.brief.inputs.some((inp) => inp.seq === 4),
      false,
      'Cache Guard UI notice seq=4 must not appear in timeline brief.inputs',
    );

    // #1 + #5 + #8: Without forceRefresh, v12 ignores stale live v11 ledger (re-indexes checkpoint billing),
    // preserves deleted v11 session, keeps TPS at 100 tok/s, and exposes firstSnippet for search.
    const ins = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: false });
    assert.equal(ins.kpis.deletedSessions, 1, 'v11 deleted session must migrate into v12');
    assert.equal(ins.kpis.deletedBilledTokens, 9_000);
    // Live session: 301k + 305k (checkpoint) + 21k = 627k; plus 9k deleted = 636k
    assert.equal(ins.kpis.billedTokens, 627_000 + 9_000, 'live session must re-index checkpoint billing on v11->v12 upgrade');
    // Timed outputs: 2,000 (live, 20s) + 1,000 (deleted v11 fallback, 10s) = 3,000 / 30s = 100 tok/s
    assert.equal(ins.timing.tps, 100, 'Insights overall TPS must exclude untimed checkpoint output');
    const proModel = ins.models.find((m) => m.model === 'gemini-3-pro');
    assert.ok(proModel);
    assert.equal(proModel.tps, 100, 'Insights per-model TPS must exclude untimed checkpoint output');
    assert.equal('timedOutputTokens' in proModel, false, 'internal timedOutputTokens must not leak onto InsightsModelRow');

    const card = ins.sessions.find((s) => s.id === convId);
    assert.ok(card);
    assert.ok(card.firstSnippet?.includes('ALPHA_ORIGIN'), 'InsightsSessionCard must carry firstSnippet for search');
    assert.ok(card.lastUser.includes('OMEGA_LATEST'));

    // Strict v12 schema check: stripping timedOutputTokens from v12 cache forces reject & rebuild
    await flushInsightsDiskCacheForTests();
    const v12Path = join(cacheDir, 'insights-cache.v12.json');
    const v12Disk = JSON.parse(readFileSync(v12Path, 'utf-8'));
    assert.equal(v12Disk.version, 12);
    delete v12Disk.sessions[convId].timedOutputTokens;
    writeFileSync(v12Path, JSON.stringify(v12Disk));
    resetInsightsStateForTests();
    const rebuilt = buildInsightsSnapshot([appData], { preset: 'all' });
    assert.equal(rebuilt.timing.tps, 100);
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-5: v11->v12 migration preserves sessions deleted before upgrade while rebuilding live sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr5-v11-del-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    const appData = join(root, 'appdata');
    const brainDir = join(appData, 'brain');
    const cacheDir = join(root, 'cache');
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
    resetInsightsStateForTests();

    const deletedId = '11111111-1111-4111-8111-111111111111';
    const liveId = '22222222-2222-4222-8222-222222222222';
    const now = Date.now();
    const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();

    const writeTx = (id: string, inputTok: number, outTok: number, prompt: string) => {
      const logDir = join(brainDir, id, '.system_generated', 'logs');
      mkdirSync(logDir, { recursive: true });
      writeFileSync(
        join(logDir, 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: iso(-20_000), content: prompt }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            created_at: iso(-10_000),
            model: 'gemini-3-pro',
            input_tokens: inputTok,
            cache_read_tokens: 0,
            output_tokens: outTok,
            content: 'done',
          }),
        ].join('\n') + '\n',
      );
    };

    // Index both sessions first, then downgrade the on-disk ledger to v11 (without deletedAt)
    // and delete deletedId's transcript between restarts while keeping brain/ readable.
    writeTx(deletedId, 800_000, 40_600, 'secret deleted prompt');
    writeTx(liveId, 10_000, 500, 'hello live');
    buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: true });
    await flushInsightsDiskCacheForTests();

    const v12Path = join(cacheDir, 'insights-cache.v12.json');
    const v11Path = join(cacheDir, 'insights-cache.v11.json');
    const disk = JSON.parse(readFileSync(v12Path, 'utf-8'));
    disk.version = 11;
    // Simulate a stale v11 live value so we prove liveId actually rebuilds under v12
    disk.sessions[liveId].billedTokens = 999_999;
    const liveDay = Object.keys(disk.sessions[liveId].daily)[0];
    disk.sessions[liveId].daily[liveDay].billedTokens = 999_999;
    delete disk.sessions[deletedId].timedOutputTokens;
    delete disk.sessions[deletedId].deletedAt;
    writeFileSync(v11Path, JSON.stringify(disk));
    rmSync(v12Path, { force: true });

    // Remove deletedId from disk before v12 boots
    rmSync(join(brainDir, deletedId), { recursive: true, force: true });
    invalidateConversationDirCache();
    resetInsightsStateForTests();

    const ins = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: false });
    assert.equal(ins.kpis.deletedSessions, 1, 'newly deleted v11 session must be preserved on v12 upgrade');
    assert.equal(ins.kpis.deletedBilledTokens, 840_600);
    // Live session rebuilt fresh from transcript (10,500), NOT stale v11 (999,999)
    assert.equal(ins.kpis.billedTokens, 840_600 + 10_500);

    await flushInsightsDiskCacheForTests();
    const migratedV12 = JSON.parse(readFileSync(v12Path, 'utf-8'));
    assert.ok(migratedV12.sessions[deletedId]?.deletedAt > 0);
    assert.equal(migratedV12.sessions[deletedId]?.lastUser, '');
    assert.equal(migratedV12.sessions[deletedId]?.firstSnippet, '');

    // Failure boundary: unreadable/missing brain dir must NOT prematurely write v12 or drop pending legacy entries
    rmSync(v12Path, { force: true });
    const v11WithAlreadyDeleted = JSON.parse(readFileSync(v11Path, 'utf-8'));
    const alreadyDelId = '99999999-9999-4999-8999-999999999999';
    v11WithAlreadyDeleted.sessions[alreadyDelId] = {
      ...v11WithAlreadyDeleted.sessions[deletedId],
      id: alreadyDelId,
      deletedAt: now - 30_000,
    };
    writeFileSync(v11Path, JSON.stringify(v11WithAlreadyDeleted));
    resetInsightsStateForTests();
    const missingBrainAppData = join(root, 'missing-appdata');
    mkdirSync(missingBrainAppData, { recursive: true });
    const insMissing = buildInsightsSnapshot([missingBrainAppData], { preset: 'all', forceRefresh: false });
    assert.equal(insMissing.kpis.deletedSessions, 1, 'only already-deleted entry is counted while brain dir is unreadable');
    await flushInsightsDiskCacheForTests();
    assert.equal(existsSync(v12Path), false, 'v12 must not be written while pendingLegacyMigration is unreconciled');

    // Once the real brain dir is readable again, both deleted sessions are reconciled and v12 is flushed
    const insRecovered = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: false });
    assert.equal(insRecovered.kpis.deletedSessions, 2);
    await flushInsightsDiskCacheForTests();
    assert.equal(existsSync(v12Path), true);
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-5: post-checkpoint timeline brief respects gone boundary and CANCELED steps are treated as non-success', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr5-tx-'));
  try {
    const appData = join(root, 'appdata');
    const convId = '33333333-3333-4333-8333-333333333333';
    const workDir = join(root, 'work');
    mkdirSync(workDir, { recursive: true });
    const logDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const t0 = Date.now() - 120_000;
    const iso = (ms: number) => new Date(t0 + ms).toISOString();

    const lines = [
      // Turn 1: user + planner + CANCELED fast_apply_edits + CANCELED run_command (no error field)
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: iso(0), content: 'edit files and run cmd' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: iso(2_000),
        model: 'gemini-3-pro',
        input_tokens: 10_000,
        cache_read_tokens: 0,
        output_tokens: 400,
        tool_calls: [
          {
            name: 'mcp_agy-fast_fast_apply_edits',
            args: {
              cwd: workDir,
              edits: [
                { path: 'a.ts', hunks: [{ target: 'old1\nold2', replacement: 'new1\nnew2\nnew3' }] },
                { path: 'b.ts', create: 'line1\nline2' },
              ],
            },
          },
          {
            name: 'run_command',
            args: { CommandLine: 'npm test' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'CANCELED',
        created_at: iso(3_000),
        content: 'Step was canceled',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        status: 'CANCELED',
        created_at: iso(4_000),
        content: 'Step was canceled',
      }),
      // CANCELED checkpoint must NOT split epoch or mark previous steps gone
      JSON.stringify({
        step_index: 4,
        type: 'CHECKPOINT',
        status: 'CANCELED',
        created_at: iso(5_000),
        content: 'Checkpoint canceled',
      }),
      // Turn 2: manual /compact user input + successful checkpoint
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: iso(10_000), content: '/compact' }),
      JSON.stringify({
        step_index: 6,
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: iso(12_000),
        input_tokens: 12_000,
        cache_read_tokens: 0,
        output_tokens: 1_000,
        content: 'Summary of turn 1',
      }),
      // Turn 3: new prompt after manual compaction -> post-checkpoint request
      JSON.stringify({ step_index: 7, type: 'USER_INPUT', created_at: iso(15_000), content: 'continue work' }),
      JSON.stringify({
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        created_at: iso(20_000),
        model: 'gemini-3-pro',
        input_tokens: 4_000,
        cache_read_tokens: 0,
        output_tokens: 300,
        tool_calls: [{ name: 'read_file', args: { Path: join(workDir, 'a.ts') } }],
      }),
      JSON.stringify({
        step_index: 9,
        type: 'GENERIC',
        status: 'DONE',
        created_at: iso(21_000),
        content: 'file contents',
      }),
      // Auto-compaction mid-turn (still Turn 3, no new USER_INPUT after checkpoint)
      JSON.stringify({
        step_index: 10,
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: iso(25_000),
        input_tokens: 5_000,
        cache_read_tokens: 0,
        output_tokens: 500,
        content: 'Summary after read_file',
      }),
      JSON.stringify({
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        created_at: iso(30_000),
        model: 'gemini-3-pro',
        input_tokens: 3_000,
        cache_read_tokens: 0,
        output_tokens: 200,
        content: 'all done',
      }),
    ];
    writeFileSync(join(logDir, 'transcript.jsonl'), lines.join('\n') + '\n');

    const snap = analyzeConversation(appData, convId, { includeLocalConfig: false });
    assert.ok(snap);

    // #4: CANCELED edits do not count as successful file writes; CANCELED command is killed, not completed; CANCELED checkpoint is ignored
    assert.equal(snap.counts.fileWrites, 0, 'CANCELED batch edit must not increment successful fileWrites');
    const canceledWrites = snap.fileOps.filter((op) => op.seq === 2);
    assert.equal(canceledWrites.length, 2);
    assert.ok(canceledWrites.every((op) => op.err === true));
    const canceledCmd = snap.commands.find((c) => c.seq === 3);
    assert.ok(canceledCmd);
    assert.equal(canceledCmd.status, 'killed');
    assert.equal(snap.checkpoints.length, 2, 'CANCELED checkpoint must not be recorded as a successful compaction');

    // Same CANCELED semantics for fast_run_checks
    const canceledChecks = extractCommandRecords({
      seq: 20,
      turn: 1,
      step: 1,
      time: t0,
      toolName: 'mcp_agy-fast_fast_run_checks',
      args: { commands: [{ name: 'unit', command: 'pnpm test' }] },
      output: 'Step was canceled',
      error: '',
      status: 'CANCELED',
      tokens: 100,
      chars: 17,
      inActiveWindow: true,
    });
    assert.equal(canceledChecks.length, 1);
    assert.equal(canceledChecks[0].status, 'killed');

    // #3: Post-checkpoint request #8 must exclude compacted steps (seq 2, 3, 4, 5) from brief.inputs
    const req8 = snap.requests.find((r) => r.seq === 8);
    assert.ok(req8);
    const assembled8 = assembleAt(snap.nodes, snap.requests, snap.current, 8);
    const visibleSeqs8 = new Set(assembled8.nodes.map((n) => n.seq));
    assert.equal(req8.brief.opener?.seq, 7);
    assert.equal(req8.brief.inputs.length, 0, 'compacted pre-checkpoint inputs must not appear in post-checkpoint brief.inputs');
    for (const inp of req8.brief.inputs) {
      assert.ok(visibleSeqs8.has(inp.seq), `brief input #${inp.seq} must exist in assembleAt(8)`);
    }

    // #3: Auto-compaction mid-turn request #11 must exclude compacted tool result #9 and compacted opener #7
    const req11 = snap.requests.find((r) => r.seq === 11);
    assert.ok(req11);
    assert.equal(req11.brief.opener, undefined, 'compacted turn opener must not appear on post-checkpoint brief');
    assert.equal(req11.brief.inputs.length, 0, 'compacted tool result #9 must not appear in brief.inputs');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-5: Fleet resolves parent root offline from transcript header and invalidates ETag across 30m tail freshness', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr5-fleet-'));
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const origNow = Date.now;
  try {
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    resetConversationServiceForTests();
    const appData = join(root, 'appdata');
    const parentId = '44444444-4444-4444-8444-444444444444';
    const childId = '55555555-5555-4555-8555-555555555555';
    const baseMs = 1_780_000_000_000;
    const iso = (ms: number) => new Date(ms).toISOString();

    const parentLog = join(appData, 'brain', parentId, '.system_generated', 'logs');
    const childLog = join(appData, 'brain', childId, '.system_generated', 'logs');
    mkdirSync(parentLog, { recursive: true });
    mkdirSync(childLog, { recursive: true });

    writeFileSync(
      join(parentLog, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: iso(baseMs), content: 'delegating task' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: iso(baseMs + 1_000),
          model: 'gemini-3-pro',
          input_tokens: 5_000,
          cache_read_tokens: 0,
          output_tokens: 200,
          tool_calls: [
            { name: 'invoke_subagent', args: { Role: 'Codebase Researcher', Prompt: 'check code' } },
            { name: 'invoke_subagent', args: { Role: 'Aborted Worker', Prompt: 'canceled task' } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          created_at: iso(baseMs + 2_000),
          content: `Spawned subagent conversationId: ${childId}`,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          status: 'CANCELED',
          created_at: iso(baseMs + 2_500),
          content: 'Step was canceled',
        }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(childLog, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          created_at: iso(baseMs + 2_000),
          content: `[Message] sender=${parentId} content=check code`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: iso(baseMs + 5_000),
          model: 'gemini-3-pro',
          input_tokens: 3_000,
          cache_read_tokens: 0,
          output_tokens: 150,
          content: 'findings ready',
        }),
      ].join('\n') + '\n',
    );

    // #6: Viewing subagent Fleet directly without RPC must still discover parentId as root
    const offlineFleet = await buildFleetSnapshot([appData], childId, { force: true });
    assert.equal(offlineFleet.rootId, parentId, 'offline fleet must resolve parent root instead of treating child as root');
    assert.ok(offlineFleet.agents.some((a) => a.id === parentId && a.isRoot));
    const childAgent = offlineFleet.agents.find((a) => a.id === childId);
    assert.ok(childAgent);
    assert.equal(childAgent.parentId, parentId);
    const canceledTask = offlineFleet.tasks.find((t) => t.subject === 'Aborted Worker');
    assert.ok(canceledTask);
    assert.equal(canceledTask.status, 'failed', 'CANCELED invoke_subagent must not stay pending');

    // #7: Swarm member transitioning running -> waiting across 30m tail freshness must change ETag & invalidate cache
    const coordId = '66666666-6666-4666-8666-666666666666';
    const workerId = '77777777-7777-4777-8777-777777777777';
    const coordDir = join(appData, 'brain', coordId, '.system_generated');
    const workerLogDir = join(appData, 'brain', workerId, '.system_generated', 'logs');
    mkdirSync(join(coordDir, 'logs'), { recursive: true });
    mkdirSync(join(coordDir, 'swarm'), { recursive: true });
    mkdirSync(workerLogDir, { recursive: true });

    const coordTx = join(coordDir, 'logs', 'transcript.jsonl');
    const workerTx = join(workerLogDir, 'transcript.jsonl');
    writeFileSync(
      coordTx,
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: iso(baseMs), content: 'coordinate swarm' }) + '\n',
    );
    writeFileSync(
      workerTx,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: iso(baseMs), content: 'work on slice' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: iso(baseMs + 1_000),
          model: 'gemini-3-pro',
          input_tokens: 4_000,
          cache_read_tokens: 0,
          output_tokens: 100,
          tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.txt' } }],
        }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(coordDir, 'swarm', 'members.json'),
      JSON.stringify({
        title: 'Test Swarm',
        members: {
          'worker-1': { conversation_id: workerId, role: 'worker' },
        },
      }),
    );

    const fixedMtime = new Date(baseMs);
    utimesSync(coordTx, fixedMtime, fixedMtime);
    utimesSync(workerTx, fixedMtime, fixedMtime);

    // At +29 minutes: worker tail is fresh -> running
    Date.now = () => baseMs + 29 * 60_000;
    const snap29 = await buildFleetSnapshot([appData], coordId);
    const w29 = snap29.agents.find((a) => a.id === workerId);
    assert.ok(w29);
    assert.equal(w29.status, 'running');

    // At +31 minutes (without touching any file, and without force=true): worker transitions to waiting & ETag changes
    Date.now = () => baseMs + 31 * 60_000;
    const snap31 = await buildFleetSnapshot([appData], coordId);
    const w31 = snap31.agents.find((a) => a.id === workerId);
    assert.ok(w31);
    assert.equal(w31.status, 'waiting');
    assert.notEqual(snap31.etag, snap29.etag, 'Fleet ETag must change when derived running->waiting status changes');

    // At +32 minutes (same stale state): ETag remains stable for caching
    Date.now = () => baseMs + 32 * 60_000;
    const snap32 = await buildFleetSnapshot([appData], coordId);
    assert.equal(snap32.etag, snap31.etag);
  } finally {
    Date.now = origNow;
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    resetConversationServiceForTests();
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-5: ui prefs report persisted=false on write failure and sync-plugin copies README screenshots', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr5-prefs-sync-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const roDir = join(root, 'ro-prefs');
  try {
    mkdirSync(roDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = roDir;
    resetUiPrefsForTests();

    const saved = await updateUiPrefs({ selectedQuotaBucketIds: ['5h'] });
    assert.deepEqual(saved, { selectedQuotaBucketIds: ['5h'], persisted: true });

    // Simulate unwritable data directory (only effective for non-root UID)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      chmodSync(roDir, 0o555);
      const failed = await updateUiPrefs({ selectedQuotaBucketIds: ['weekly'] });
      assert.deepEqual(failed, { selectedQuotaBucketIds: ['weekly'], persisted: false });
      assert.deepEqual(getUiPrefs(), { selectedQuotaBucketIds: ['weekly'], persisted: false });

      // After restart, disk still holds the old persisted choice
      resetUiPrefsForTests();
      assert.deepEqual(getUiPrefs(), { selectedQuotaBucketIds: ['5h'], persisted: true });
    }

    // #13: sync-plugin copies screenshots referenced by README.md and README.zh-CN.md and prunes stale PNGs
    const syncTarget = join(root, 'synced-plugin');
    mkdirSync(join(syncTarget, 'assets', 'screenshots'), { recursive: true });
    const staleShot = join(syncTarget, 'assets', 'screenshots', 'obsolete.png');
    writeFileSync(staleShot, 'stale');
    execFileSync(process.execPath, ['scripts/sync-plugin.mjs'], {
      cwd: process.cwd(),
      env: { ...process.env, AGY_PLUGIN_TARGET: syncTarget },
      stdio: 'pipe',
    });
    for (const rel of [
      'assets/logo.svg',
      'assets/screenshots/overview-dark.png',
      'assets/screenshots/timeline-dark.png',
      'assets/screenshots/inspector-dark.png',
    ]) {
      assert.ok(existsSync(join(syncTarget, rel)), `synced plugin must include ${rel}`);
    }
    assert.equal(existsSync(staleShot), false, 'sync-plugin must prune stale screenshots');
  } finally {
    try {
      chmodSync(roDir, 0o755);
    } catch {
      // ignore
    }
    await flushUiPrefsForTests();
    resetUiPrefsForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-6 (#1 & #8): untimed >=120s and same-second requests are excluded from tps, and failed reads do not increment fileReads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr6-tps-reads-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
    const appData = join(root, 'app');
    const convId = 'aaaa6666-6666-4666-8666-666666666661';
    const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const baseMs = Date.now() - 15 * 60_000;
    const iso = (offsetSec: number) => new Date(baseMs + offsetSec * 1000).toISOString();
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: iso(0), content: 'read files' }),
        // Normal timed request: 10s duration, 500 output tokens => 50 tok/s
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: iso(10),
          model: 'gemini-3-pro',
          input_tokens: 10_000,
          cache_read_tokens: 0,
          output_tokens: 500,
          tool_calls: [
            { name: 'read_file', args: { Path: '/tmp/missing-cr6.txt' } },
            { name: 'read_file', args: { Path: '/tmp/ok-cr6.txt' } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'ERROR',
          created_at: iso(11),
          content: `Created At: ${iso(10)}\nCompleted At: ${iso(11)}\nENOENT: no such file`,
          error: 'ENOENT: no such file',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          status: 'DONE',
          created_at: iso(12),
          content: `Created At: ${iso(11)}\nCompleted At: ${iso(12)}\nhello world`,
        }),
        // Long untimed request: starts right after step 3 (t=12), next tool only starts 384s later (t=396)
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          created_at: iso(12),
          model: 'gemini-3-pro',
          input_tokens: 12_000,
          cache_read_tokens: 8_000,
          output_tokens: 45_883,
          tool_calls: [{ name: 'read_file', args: { Path: '/tmp/after-long.txt' } }],
        }),
        JSON.stringify({
          step_index: 5,
          type: 'GENERIC',
          status: 'DONE',
          created_at: iso(398),
          content: `Created At: ${iso(396)}\nCompleted At: ${iso(398)}\nlong output`,
        }),
        // Same-second request: tool ended at t=398, planner also at t=398
        JSON.stringify({
          step_index: 6,
          type: 'PLANNER_RESPONSE',
          created_at: iso(398),
          model: 'gemini-3-pro',
          input_tokens: 15_000,
          cache_read_tokens: 10_000,
          output_tokens: 1_200,
          content: 'done',
        }),
      ].join('\n') + '\n',
    );

    const snap = analyzeConversation(appData, convId, { includeLocalConfig: false });
    assert.ok(snap);
    assert.equal(snap.requests.length, 3);
    assert.equal(snap.requests[0].llmMs, 10_000);
    assert.equal(snap.requests[0].tps, 50);
    assert.equal(snap.requests[1].llmMs, 0, '>=120s gap request must not fabricate 2s llmMs');
    assert.equal(snap.requests[1].tps, 0);
    assert.equal(snap.requests[2].llmMs, 0, 'same-second request must not fabricate fallback llmMs');
    assert.equal(snap.requests[2].tps, 0);
    assert.equal(snap.timing.llmMs, 10_000);
    assert.equal(snap.timing.timedOutputTokens, 500);
    assert.equal(snap.timing.outputTokens, 47_583);
    assert.equal(snap.timing.tps, 50);
    assert.equal(snap.summary.totalOutputTokens, 47_583);

    // #8: Failed read_file does not count toward fileReads; only the 2 succeeded reads count
    assert.equal(snap.counts.fileReads, 2);

    // Insights model & global tps also stay at 50 while billing retains all 47,583 output tokens
    const ins = buildInsightsSnapshot([appData], { preset: '7d', forceRefresh: true });
    assert.equal(ins.timing.tps, 50);
    assert.equal(ins.kpis.outputTokens, 47_583);
    const modelRow = ins.models.find((m) => m.model === 'gemini-3-pro');
    assert.ok(modelRow);
    assert.equal(modelRow.tps, 50);
    assert.equal(modelRow.outputTokens, 47_583);
  } finally {
    resetInsightsStateForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-6 (#2): Fleet reads Swarm workstreams from narrator default swarm_view/view.json and updates ETag on changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr6-narrator-view-'));
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  resetConversationServiceForTests();

  try {
    const appData = join(root, 'app');
    const coordId = 'aaaa6666-6666-4666-8666-666666666662';
    const narratorId = 'bbbb6666-6666-4666-8666-666666666662';
    const coordSys = join(appData, 'brain', coordId, '.system_generated');
    const narratorLogs = join(appData, 'brain', narratorId, '.system_generated', 'logs');
    const narratorViewDir = join(appData, 'brain', narratorId, 'swarm_view');
    mkdirSync(join(coordSys, 'logs'), { recursive: true });
    mkdirSync(join(coordSys, 'swarm'), { recursive: true });
    mkdirSync(narratorLogs, { recursive: true });

    const nowIso = new Date().toISOString();
    writeFileSync(
      join(coordSys, 'logs', 'transcript.jsonl'),
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: 'start swarm' }) + '\n',
    );
    writeFileSync(
      join(narratorLogs, 'transcript.jsonl'),
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: 'narrate swarm' }) + '\n',
    );
    writeFileSync(
      join(coordSys, 'swarm', 'members.json'),
      JSON.stringify({
        title: 'Narrator Default View Swarm',
        members: {
          narrator: { conversation_id: narratorId, role: 'narrator' },
        },
      }),
    );

    // 1. Before view.json exists: 0 tasks
    const snapEmpty = await buildFleetSnapshot([appData], coordId);
    assert.equal(snapEmpty.agents.length, 2);
    assert.equal(snapEmpty.tasks.length, 0);

    // 2. Narrator creates default <narratorConv>/swarm_view/view.json (cache must invalidate without force=true)
    mkdirSync(narratorViewDir, { recursive: true });
    const narratorViewFile = join(narratorViewDir, 'view.json');
    writeFileSync(
      narratorViewFile,
      JSON.stringify({
        workstreams: [{ id: 'ws-1', title: 'Audit server', owners: ['coordinator'], state: 'active' }],
      }),
    );
    const snapNarrator1 = await buildFleetSnapshot([appData], coordId);
    assert.notEqual(snapNarrator1.etag, snapEmpty.etag);
    assert.equal(snapNarrator1.tasks.length, 1);
    assert.equal(snapNarrator1.tasks[0].subject, 'Audit server');
    assert.equal(snapNarrator1.tasks[0].status, 'in_progress');

    // 3. Narrator updates workstream status -> ETag changes & status refreshes
    writeFileSync(
      narratorViewFile,
      JSON.stringify({
        workstreams: [{ id: 'ws-1', title: 'Audit server', owners: ['coordinator'], state: 'done', note: 'all green' }],
      }),
    );
    const future = new Date(Date.now() + 5_000);
    utimesSync(narratorViewFile, future, future);
    const snapNarrator2 = await buildFleetSnapshot([appData], coordId);
    assert.notEqual(snapNarrator2.etag, snapNarrator1.etag);
    assert.equal(snapNarrator2.tasks[0].status, 'done');

    // 4. Coordinator-dir view.json takes precedence over narrator fallback when present
    writeFileSync(
      join(coordSys, 'swarm', 'view.json'),
      JSON.stringify({
        workstreams: [{ id: 'ws-coord', title: 'Coordinator View', owners: ['coordinator'], state: 'done' }],
      }),
    );
    const snapCoord = await buildFleetSnapshot([appData], coordId);
    assert.notEqual(snapCoord.etag, snapNarrator2.etag);
    assert.equal(snapCoord.tasks.length, 1);
    assert.equal(snapCoord.tasks[0].subject, 'Coordinator View');
  } finally {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    resetConversationServiceForTests();
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-6 (#6, #10 & #11): rule mtimeMs tracks same-length edits, >16w trend sets trendTruncated, and tool/skill totals include beyond top 15', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr6-rule-insights-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
    // #6: Same-byte rule edit changes mtimeMs in both getLocalConfigRef and loadRuleDetail
    const ws = join(root, 'repo');
    mkdirSync(ws, { recursive: true });
    const rulePath = join(ws, 'AGENTS.md');
    writeFileSync(rulePath, 'Use v1');
    const t1 = new Date(Date.now() - 10_000);
    utimesSync(rulePath, t1, t1);
    const ref1 = getLocalConfigRef([ws], true, [], false);
    const rule1 = ref1.rules.find((r) => r.path === rulePath);
    const detail1 = loadRuleDetail(rulePath, [ws], []);
    assert.ok(rule1 && detail1);
    assert.equal(rule1.bytes, 6);
    assert.equal(rule1.mtimeMs, detail1.mtimeMs);

    writeFileSync(rulePath, 'Use v2');
    const t2 = new Date(Date.now() - 2_000);
    utimesSync(rulePath, t2, t2);
    const ref2 = getLocalConfigRef([ws], true, [], false);
    const rule2 = ref2.rules.find((r) => r.path === rulePath);
    const detail2 = loadRuleDetail(rulePath, [ws], []);
    assert.ok(rule2 && detail2);
    assert.equal(rule2.bytes, rule1.bytes, 'same-length edit keeps identical byte size');
    assert.equal(rule2.estTokens, rule1.estTokens);
    assert.notEqual(rule2.mtimeMs, rule1.mtimeMs, 'mtimeMs must distinguish same-length edits');
    assert.equal(detail2.content, 'Use v2');
    assert.equal(detail2.mtimeMs, rule2.mtimeMs);

    // #10 & #11: 17 consecutive weekly sessions + 16 distinct tools & 16 distinct skills
    const appData = join(root, 'app');
    const anchorMs = Date.now() - 2 * 3600_000;
    for (let w = 0; w < 17; w++) {
      const convId = `cccc6666-6666-4666-8666-${String(w + 1).padStart(12, '0')}`;
      const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const ts = anchorMs - w * 7 * 86_400_000;
      const iso0 = new Date(ts - 2_000).toISOString();
      const iso1 = new Date(ts).toISOString();
      const rows: Array<Record<string, unknown>> = [
        { step_index: 0, type: 'USER_INPUT', created_at: iso0, content: `week ${w}` },
      ];
      if (w === 0) {
        // Session 0 exercises 16 distinct tools + 16 distinct skills so top-15 truncation differs from full total
        const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
        for (let k = 0; k < 16; k++) {
          toolCalls.push({ name: `custom_tool_${String(k).padStart(2, '0')}`, args: {} });
          toolCalls.push({ name: 'read_file', args: { Path: `/skills/skill-${String(k).padStart(2, '0')}/SKILL.md` } });
        }
        rows.push({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: iso1,
          model: 'gemini-3-pro',
          input_tokens: 40_000,
          cache_read_tokens: 0,
          output_tokens: 200,
          tool_calls: toolCalls,
        });
        let stepIdx = 2;
        for (let k = 0; k < 16; k++) {
          rows.push({
            step_index: stepIdx++,
            type: 'GENERIC',
            status: 'DONE',
            created_at: iso1,
            content: 'x'.repeat(400 + k * 40),
          });
          rows.push({
            step_index: stepIdx++,
            type: 'GENERIC',
            status: 'DONE',
            created_at: iso1,
            content: 's'.repeat(400 + k * 40),
          });
        }
        rows.push({
          step_index: stepIdx,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(ts + 2_000).toISOString(),
          model: 'gemini-3-pro',
          input_tokens: 45_000,
          cache_read_tokens: 0,
          output_tokens: 100,
          content: 'done',
        });
      } else {
        rows.push({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: iso1,
          model: 'gemini-3-pro',
          input_tokens: 100,
          cache_read_tokens: 0,
          output_tokens: 20,
          content: 'ok',
        });
      }
      writeFileSync(join(logsDir, 'transcript.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    }

    let insAll = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: true });
    for (let attempt = 0; attempt < 40 && insAll.backfill.running; attempt++) {
      await new Promise((r) => setTimeout(r, 30));
      insAll = buildInsightsSnapshot([appData], { preset: 'all' });
    }
    assert.equal(insAll.backfill.running, false);
    assert.equal(insAll.trendUnit, 'week');
    assert.equal(insAll.trend.length, 16);
    assert.equal(insAll.trendTruncated, true);

    const ins7d = buildInsightsSnapshot([appData], { preset: '7d' });
    assert.equal(ins7d.trendTruncated, undefined);
    assert.equal(ins7d.toolTokenTally.length, 15);
    assert.equal(ins7d.skillTokenTally.length, 15);
    const top15Tools = ins7d.toolTokenTally.reduce((a, b) => a + (b.tokens || 0), 0);
    const top15Skills = ins7d.skillTokenTally.reduce((a, b) => a + (b.tokens || 0), 0);
    assert.ok((ins7d.toolTokenTotal || 0) > top15Tools, 'toolTokenTotal must include tools beyond top 15');
    assert.ok((ins7d.skillTokenTotal || 0) > top15Skills, 'skillTokenTotal must include skills beyond top 15');
  } finally {
    resetInsightsStateForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-7 (#6): canceled PLANNER_RESPONSE marks subagent killed/task failed, root idle, and swarm worker waiting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr7-cancel-fleet-'));
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  resetConversationServiceForTests();
  try {
    const appData = join(root, 'app');
    const parentId = 'aaaa7777-7777-4777-8777-000000000001';
    const subCanceledId = 'bbbb7777-7777-4777-8777-000000000002';
    const writeLogs = (id: string, rows: unknown[]) => {
      const dir = join(appData, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    };

    const ts = new Date().toISOString();
    writeLogs(parentId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: ts, content: 'delegate work' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts,
        model: 'gemini-3-pro',
        input_tokens: 1000,
        output_tokens: 50,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Auditor', TypeName: 'research', Prompt: 'audit' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: ts, content: JSON.stringify({ conversationId: subCanceledId }) },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'CANCELED',
        created_at: ts,
        model: 'gemini-3-pro',
        thinking: 'interrupted root thought',
      },
    ]);
    writeLogs(subCanceledId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: ts, content: 'audit' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'CANCELED',
        created_at: ts,
        model: 'gemini-3-pro',
        thinking: 'partial thought before cancel',
      },
    ]);

    const snap = await buildFleetSnapshot([appData], parentId, { force: true });
    const rootAgent = snap.agents.find((a) => a.id === parentId);
    const subAgent = snap.agents.find((a) => a.id === subCanceledId);
    const subTask = snap.tasks.find((t) => t.ownerId === subCanceledId);
    const delEvent = snap.events.find((e) => e.kind === 'delegation' && e.toId === subCanceledId);
    assert.equal(rootAgent?.status, 'idle', 'canceled root step must be idle rather than done or killed');
    assert.equal(subAgent?.status, 'killed', 'canceled subagent must not appear done');
    assert.equal(subTask?.status, 'failed', 'task for canceled subagent must be failed rather than done');
    assert.equal(delEvent?.status, 'failed');

    // Live swarm member with a canceled turn still waits on the board
    const coordId = 'cccc7777-7777-4777-8777-000000000003';
    const workerId = 'dddd7777-7777-4777-8777-000000000004';
    writeLogs(coordId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: ts, content: 'coord' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts, model: 'gemini-3-pro', input_tokens: 500, output_tokens: 20, content: 'ok' },
    ]);
    writeLogs(workerId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: ts, content: 'work' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'CANCELED', created_at: ts, model: 'gemini-3-pro', thinking: 'stopped mid turn' },
    ]);
    const swarmDir = join(appData, 'brain', coordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator' },
          'worker-1': { conversation_id: workerId, role: 'worker', killed: false },
        },
      }),
    );

    const swarmSnap = await buildFleetSnapshot([appData], coordId, { force: true });
    const swarmWorker = swarmSnap.agents.find((a) => a.id === workerId);
    assert.equal(swarmWorker?.status, 'waiting', 'live swarm worker stays waiting after canceled turn');
  } finally {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    resetConversationServiceForTests();
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-7 (#4): same-named git repos stay separate in Insights projects and only disambiguate colliding names', async () => {
  const root = mkdtempSync(join(process.cwd(), '.agy-test-cr7-projects-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
    const repoA = join(root, 'team-a', 'api');
    const repoAWorktree = join(repoA, '.worktrees', 'feat-x');
    const repoB = join(root, 'team-b', 'api');
    const repoSolo = join(root, 'solo-app');
    for (const repo of [repoA, repoB, repoSolo]) {
      mkdirSync(join(repo, '.git'), { recursive: true });
      writeFileSync(join(repo, 'index.ts'), 'export const ok = true;\n');
    }
    mkdirSync(repoAWorktree, { recursive: true });
    writeFileSync(join(repoAWorktree, '.git'), `gitdir: ${join(repoA, '.git', 'worktrees', 'feat-x')}\n`);
    writeFileSync(join(repoAWorktree, 'index.ts'), 'export const ok = true;\n');

    const appData = join(root, 'app');
    const now = Date.now();
    const writeRepoSession = (convId: string, filePath: string, inputTokens: number, outputTokens: number, offsetMs: number) => {
      const dir = join(appData, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const iso0 = new Date(now - offsetMs - 1_000).toISOString();
      const iso1 = new Date(now - offsetMs).toISOString();
      writeFileSync(
        join(dir, 'transcript.jsonl'),
        [
          { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso0, content: `check ${filePath}` },
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: iso1,
            model: 'gemini-3-pro',
            input_tokens: inputTokens,
            cache_read_tokens: 0,
            output_tokens: outputTokens,
            tool_calls: [{ name: 'read_file', args: { Path: filePath } }],
          },
          { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso1, content: 'export const ok = true;' },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
    };

    const idA1 = 'eeee7777-7777-4777-8777-000000000001';
    const idA2 = 'eeee7777-7777-4777-8777-000000000002';
    const idB1 = 'eeee7777-7777-4777-8777-000000000003';
    const idSolo = 'eeee7777-7777-4777-8777-000000000004';
    writeRepoSession(idA1, join(repoA, 'index.ts'), 100, 10, 40_000);
    writeRepoSession(idA2, join(repoAWorktree, 'index.ts'), 40, 5, 30_000);
    writeRepoSession(idB1, join(repoB, 'index.ts'), 200, 10, 20_000);
    writeRepoSession(idSolo, join(repoSolo, 'index.ts'), 50, 5, 10_000);

    let ins = buildInsightsSnapshot([appData], { preset: '7d', forceRefresh: true });
    for (let attempt = 0; attempt < 20 && ins.backfill.running; attempt++) {
      await new Promise((r) => setTimeout(r, 25));
      ins = buildInsightsSnapshot([appData], { preset: '7d' });
    }
    assert.equal(ins.backfill.running, false);
    assert.equal(ins.projects.length, 3, 'two same-named repos and one unique repo must produce 3 rows');

    const byKey = new Map(ins.projects.map((p) => [p.key, p]));
    const rowA = byKey.get(repoA);
    const rowB = byKey.get(repoB);
    const rowSolo = byKey.get(repoSolo);
    assert.ok(rowA && rowB && rowSolo);
    assert.equal(rowA.name, 'team-a/api');
    assert.equal(rowA.sessions, 2);
    assert.equal(rowA.tokens, 155);
    assert.equal(rowA.path, repoA);
    assert.equal(rowB.name, 'team-b/api');
    assert.equal(rowB.sessions, 1);
    assert.equal(rowB.tokens, 210);
    assert.equal(rowB.path, repoB);
    assert.equal(rowSolo.name, 'solo-app', 'non-colliding repo keeps concise basename');
    assert.equal(rowSolo.tokens, 55);

    const sessA1 = ins.sessions.find((s) => s.id === idA1);
    const sessA2 = ins.sessions.find((s) => s.id === idA2);
    const sessB1 = ins.sessions.find((s) => s.id === idB1);
    const sessSolo = ins.sessions.find((s) => s.id === idSolo);
    assert.equal(sessA1?.projectKey, repoA);
    assert.equal(sessA1?.project, 'team-a/api');
    assert.equal(sessA2?.projectKey, repoA, 'worktree session must share canonical parent repo projectKey');
    assert.equal(sessA2?.project, 'team-a/api');
    assert.equal(sessB1?.projectKey, repoB);
    assert.equal(sessB1?.project, 'team-b/api');
    assert.equal(sessSolo?.projectKey, repoSolo);
    assert.equal(sessSolo?.project, 'solo-app');
  } finally {
    resetInsightsStateForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-8 (#3, #7, #12): shared worktrees dir keeps independent repos separate and receiver-only Fleet parses wrapped host reports', async () => {
  const root = mkdtempSync(join(process.cwd(), '.agy-test-cr8-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  resetConversationServiceForTests();
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
    // #3 & #12: Independent git repos under a shared `pool/worktrees/...` container must NOT collapse to `pool`,
    // while a genuine nested `.worktrees/feat-x` (with `.git` file) still folds to its parent repo.
    const poolApi = join(root, 'pool', 'worktrees', 'feat', 'api');
    const poolMobile = join(root, 'pool', 'worktrees', 'feat', 'mobile');
    const nestedWt = join(poolApi, '.worktrees', 'feat-x');
    const literalWorktreesRepo = join(root, 'org', 'worktrees');
    for (const repo of [poolApi, poolMobile, literalWorktreesRepo]) {
      mkdirSync(join(repo, '.git'), { recursive: true });
      writeFileSync(join(repo, 'index.ts'), 'export const x = 1;\n');
    }
    mkdirSync(nestedWt, { recursive: true });
    writeFileSync(join(nestedWt, '.git'), `gitdir: ${join(poolApi, '.git', 'worktrees', 'feat-x')}\n`);
    writeFileSync(join(nestedWt, 'index.ts'), 'export const x = 2;\n');

    assert.equal(canonicalProjectPathFromWorkspaceRoot(poolApi), poolApi);
    assert.equal(canonicalProjectPathFromWorkspaceRoot(poolMobile), poolMobile);
    assert.equal(canonicalProjectPathFromWorkspaceRoot(nestedWt), poolApi);
    assert.equal(canonicalProjectPathFromWorkspaceRoot(literalWorktreesRepo), literalWorktreesRepo);

    const appData = join(root, 'app');
    const now = Date.now();
    const writeSession = (convId: string, rows: Record<string, unknown>[]) => {
      const dir = join(appData, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    };

    const apiConv = 'aaaa8888-8888-4888-8888-000000000001';
    const mobConv = 'aaaa8888-8888-4888-8888-000000000002';
    const iso = (offsetMs: number) => new Date(now - offsetMs).toISOString();
    writeSession(apiConv, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso(30_000), content: 'read api' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(29_000), model: 'gemini-3-pro', input_tokens: 100, output_tokens: 10, tool_calls: [{ name: 'read_file', args: { Path: join(poolApi, 'index.ts') } }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(29_000), content: 'export const x = 1;' },
    ]);
    writeSession(mobConv, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso(20_000), content: 'read mobile' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(19_000), model: 'gemini-3-pro', input_tokens: 200, output_tokens: 10, tool_calls: [{ name: 'read_file', args: { Path: join(poolMobile, 'index.ts') } }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(19_000), content: 'export const x = 1;' },
    ]);

    let ins = buildInsightsSnapshot([appData], { preset: '7d', forceRefresh: true });
    for (let attempt = 0; attempt < 20 && ins.backfill.running; attempt++) {
      await new Promise((r) => setTimeout(r, 25));
      ins = buildInsightsSnapshot([appData], { preset: '7d' });
    }
    const byKey = new Map(ins.projects.map((p) => [p.key, p]));
    assert.equal(byKey.get(poolApi)?.name, 'api');
    assert.equal(byKey.get(poolApi)?.tokens, 110);
    assert.equal(byKey.get(poolMobile)?.name, 'mobile');
    assert.equal(byKey.get(poolMobile)?.tokens, 210);
    assert.equal(byKey.has(join(root, 'pool')), false, 'shared pool container must not appear as merged project');

    // #7: Receiver-only Fleet transcript with long host <SYSTEM_MESSAGE> wrapper pushing sender=<uuid> past 240-char preview
    const parentId = 'bbbb8888-8888-4888-8888-000000000001';
    const subId = 'bbbb8888-8888-4888-8888-000000000002';
    const ts = iso(5_000);
    const hostWrappedReport = [
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
      '',
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=${ts} sender=${subId} priority=MESSAGE_PRIORITY_HIGH content=verification done`,
      '</SYSTEM_MESSAGE>',
    ].join('\r\n');
    const coordinatorNoticeWithBodySender = [
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
      '',
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=${ts} sender=system priority=MESSAGE_PRIORITY_HIGH content=inspect sender=${subId}\n[Message] sender=${subId} content=quoted`,
      '</SYSTEM_MESSAGE>',
    ].join('\r\n');
    const plainHostSystemNotice = [
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
      '',
      '<SYSTEM_MESSAGE>',
      `Background command finished; log excerpt mentions sender=${subId}`,
      '</SYSTEM_MESSAGE>',
    ].join('\r\n');

    writeSession(parentId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: ts, content: 'delegate audit' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts,
        model: 'gemini-3-pro',
        input_tokens: 1_000,
        output_tokens: 50,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Verifier', Prompt: 'verify change' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: ts, content: `Subagent started. conversationId: "${subId}"` },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: ts, content: hostWrappedReport },
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: ts, content: coordinatorNoticeWithBodySender },
      { step_index: 5, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: ts, content: plainHostSystemNotice },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts, model: 'gemini-3-pro', input_tokens: 1_200, output_tokens: 40, content: 'all verified' },
    ]);

    const fleet = await buildFleetSnapshot([appData], parentId, { force: true });
    const reports = fleet.events.filter((e) => e.kind === 'report');
    assert.equal(reports.length, 1, 'wrapped receiver-only report must be captured and coordinator body mention ignored');
    assert.equal(reports[0].fromId, subId);
    assert.equal(reports[0].toId, parentId);
    assert.equal(reports[0].text, 'verification done');
  } finally {
    resetInsightsStateForTests();
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    resetConversationServiceForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Fleet deduplicates subagent initial delegation SYSTEM_MESSAGE while preserving follow-ups and reports', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ctx-fleet-del-dedupe-'));
  const appData = join(root, 'antigravity');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'empty-exec');
  resetConversationServiceForTests();
  resetInsightsStateForTests();

  const writeSession = (convId: string, steps: Record<string, unknown>[]) => {
    const dir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'transcript.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf-8');
  };
  const wrapHostMessage = (ts: string, sender: string, content: string) =>
    [
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
      '',
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=${ts} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}`,
      '</SYSTEM_MESSAGE>',
    ].join('\n');

  try {
    const baseMs = Date.now() - 120_000;
    const iso = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString();
    const parentId = 'cccc9999-9999-4999-9999-000000000001';
    const subId = 'cccc9999-9999-4999-9999-000000000002';

    // Case 1: Single invoke_subagent with 25s dispatch-to-receive gap and receiver-only report
    writeSession(parentId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'run audit' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(1_000),
        model: 'gemini-3-pro',
        input_tokens: 1_000,
        output_tokens: 50,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Auditor', Prompt: 'Review the latest changes' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(2_000), content: `Subagent started. conversationId: "${subId}"` },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(35_000), content: wrapHostMessage(iso(35_000), subId, 'audit report done') },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(36_000), model: 'gemini-3-pro', input_tokens: 1_200, output_tokens: 40, content: 'done' },
    ]);
    writeSession(subId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(27_000), content: wrapHostMessage(iso(27_000), parentId, 'Review the latest changes') },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(34_000), model: 'gemini-3-pro', input_tokens: 500, output_tokens: 30, content: 'audit report done' },
    ]);

    const firstSnap = await buildFleetSnapshot([appData], parentId, { force: true });
    assert.equal(firstSnap.events.filter((e) => e.kind === 'delegation').length, 1, 'initial delegation should appear once');
    assert.equal(firstSnap.events.filter((e) => e.kind === 'message').length, 0, 'initial subagent SYSTEM_MESSAGE must not duplicate delegation as follow-up');
    assert.equal(firstSnap.events.filter((e) => e.kind === 'report').length, 1, 'receiver-only subagent report must remain visible');

    // Case 2: Subsequent real send_message follow-up still appears once alongside initial delegation and report
    writeSession(parentId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'run audit' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(1_000),
        model: 'gemini-3-pro',
        input_tokens: 1_000,
        output_tokens: 50,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Auditor', Prompt: 'Review the latest changes' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(2_000), content: `Subagent started. conversationId: "${subId}"` },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(35_000), content: wrapHostMessage(iso(35_000), subId, 'audit report done') },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(40_000),
        model: 'gemini-3-pro',
        input_tokens: 1_200,
        output_tokens: 40,
        tool_calls: [{ name: 'send_message', args: { Recipient: subId, Message: 'Please also check edge cases' } }],
      },
      { step_index: 5, type: 'GENERIC', status: 'DONE', created_at: iso(41_000), content: 'Message sent' },
    ]);
    writeSession(subId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(27_000), content: wrapHostMessage(iso(27_000), parentId, 'Review the latest changes') },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(34_000), model: 'gemini-3-pro', input_tokens: 500, output_tokens: 30, content: 'audit report done' },
      { step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(42_000), content: wrapHostMessage(iso(42_000), parentId, 'Please also check edge cases') },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(45_000), model: 'gemini-3-pro', input_tokens: 600, output_tokens: 30, content: 'edge cases checked' },
    ]);

    const secondSnap = await buildFleetSnapshot([appData], parentId, { force: true });
    assert.equal(secondSnap.events.filter((e) => e.kind === 'delegation').length, 1);
    const messages = secondSnap.events.filter((e) => e.kind === 'message');
    assert.equal(messages.length, 1, 'only the real follow-up send_message should appear as message');
    assert.equal(messages[0].text, 'Please also check edge cases');
    assert.equal(secondSnap.events.filter((e) => e.kind === 'report').length, 1);
  } finally {
    resetInsightsStateForTests();
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    resetConversationServiceForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Fleet deduplicates delayed send_message receipts using envelope timestamp while keeping receiver-only reports', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ctx-fleet-delayed-msg-'));
  const appData = join(root, 'antigravity');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'empty-exec');
  resetConversationServiceForTests();
  resetInsightsStateForTests();

  const writeSession = (convId: string, steps: Record<string, unknown>[]) => {
    const dir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'transcript.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf-8');
  };
  const wrapHostMessage = (ts: string, sender: string, content: string) =>
    [
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
      '',
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=${ts} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}`,
      '</SYSTEM_MESSAGE>',
    ].join('\n');

  try {
    const baseMs = Date.now() - 240_000;
    const iso = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString();
    const parentId = 'dddd9999-9999-4999-9999-000000000001';
    const subId = 'dddd9999-9999-4999-9999-000000000002';

    // Subagent calls send_message at +10s; parent is busy and records SYSTEM_MESSAGE 27s later (+37s),
    // while host envelope timestamp is +11s (1s after send_message).
    // Parent also sends a follow-up at +40s, received by subagent 22s later (+62s) with envelope timestamp +41s.
    // Finally, subagent produces a receiver-only completion report at +90s (no send_message step).
    writeSession(parentId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'run full check' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(1_000),
        model: 'gemini-3-pro',
        input_tokens: 1_000,
        output_tokens: 50,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Auditor', Prompt: 'Audit fleet dedupe' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(2_000), content: `Subagent started. conversationId: "${subId}"` },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(37_000), content: wrapHostMessage(iso(11_000), subId, 'Review complete with findings') },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(39_000),
        model: 'gemini-3-pro',
        input_tokens: 1_200,
        output_tokens: 40,
        tool_calls: [{ name: 'send_message', args: { Recipient: subId, Message: 'Double check edge cases' } }],
      },
      { step_index: 5, type: 'GENERIC', status: 'DONE', created_at: iso(40_000), content: 'Message sent' },
      { step_index: 6, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(90_000), content: wrapHostMessage(iso(89_000), subId, 'Final receiver-only summary') },
      { step_index: 7, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(100_000), content: wrapHostMessage(iso(99_000), subId, 'Review complete with findings') },
      { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(101_000), model: 'gemini-3-pro', input_tokens: 1_400, output_tokens: 40, content: 'all done' },
    ]);
    writeSession(subId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(3_000), content: wrapHostMessage(iso(2_000), parentId, 'Audit fleet dedupe') },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(9_000),
        model: 'gemini-3-pro',
        input_tokens: 500,
        output_tokens: 30,
        tool_calls: [{ name: 'send_message', args: { Recipient: parentId, Message: 'Review complete with findings' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(10_000), content: 'Message sent' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(62_000), content: wrapHostMessage(iso(41_000), parentId, 'Double check edge cases') },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(88_000), model: 'gemini-3-pro', input_tokens: 600, output_tokens: 30, content: 'Final receiver-only summary' },
    ]);

    const snap = await buildFleetSnapshot([appData], parentId, { force: true });
    assert.equal(snap.events.filter((e) => e.kind === 'delegation').length, 1);
    const messages = snap.events.filter((e) => e.kind === 'message');
    assert.equal(messages.length, 1, 'delayed parent-to-child send_message receipt must not duplicate');
    assert.equal(messages[0].text, 'Double check edge cases');
    const reports = snap.events.filter((e) => e.kind === 'report');
    assert.equal(reports.length, 3, 'delayed send_message must dedupe while receiver-only reports (including later same-text) remain');
    assert.deepEqual(
      reports.map((r) => r.text),
      ['Review complete with findings', 'Final receiver-only summary', 'Review complete with findings'],
    );
  } finally {
    resetInsightsStateForTests();
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    resetConversationServiceForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});
