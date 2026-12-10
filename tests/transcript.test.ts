import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeConversation,
  buildContextSnapshot,
  compactionThresholdsPath,
  distributeInteger,
  estimateTextTokens,
  flushCompactionThresholdsForTests,
  invalidateConversationDirCache,
  loadStepDetail,
  parseTranscriptBuffer,
  readStepDetail,
  readTranscriptIncremental,
  resetCompactionThresholdsForTests,
  resolveCompactionThreshold,
} from '../src/server/transcript/index.ts';
import { inferContextWindow, isSameModelEffortSwitch, normalizeCompactionModelKey } from '../src/shared/modelUtils.ts';
import { cacheTtlMsForFamily, isPromptRewind, isRasterImagePath } from '../src/shared/cacheSurvival.ts';
import { extractUserPreview, normalizeArgs } from '../src/server/transcript/io.ts';
import { extractCommandRecords } from '../src/server/commandParser.ts';
import { extractFileOps } from '../src/server/fileOpsParser.ts';
import { assembleAt, computeStepDelta } from '../src/shared/assemble.ts';
import {
  accumulateRequestBreakdown,
  anchoredParts,
  defaultCompactionThreshold,
  reserveGeometry,
} from '../src/shared/categories.ts';
import { mapOf, squarify } from '../src/shared/treemap.ts';
import { buildInsightsSnapshot, resetInsightsStateForTests } from '../src/server/insights/index.ts';

test('estimateTextTokens and distributeInteger invariants', () => {
  assert.equal(estimateTextTokens(''), 0);
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.ok(estimateTextTokens('你好世界') >= 4);

  const alloc = distributeInteger(1000, [13, 29, 7, 51]);
  assert.equal(alloc.reduce((a, b) => a + b, 0), 1000);
  assert.ok(alloc.every((v) => v >= 0));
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

test('ModelAggregate tracks per-model thinkingTokens conservatively with generatedReasoning', () => {
  const rawSteps = [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Analyze' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'claude-opus-4-6-thinking',
      input_tokens: 20_000,
      cache_read_tokens: 0,
      output_tokens: 1_000,
      thinking: 'T'.repeat(3000),
      content: 'A'.repeat(1000),
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-2.5-flash',
      input_tokens: 21_000,
      cache_read_tokens: 0,
      output_tokens: 500,
      content: 'Fast reply without thinking.',
    },
  ];
  const snap = buildContextSnapshot(rawSteps, { conversationId: 'conv-mm-think', includeLocalConfig: false });
  const opus = snap.models.find((m) => m.model === 'claude-opus-4-6-thinking');
  const flash = snap.models.find((m) => m.model === 'gemini-2.5-flash');
  assert.ok(opus && flash);
  assert.ok(opus.thinkingTokens > 600 && opus.thinkingTokens < 1_000);
  assert.equal(flash.thinkingTokens, 0);
  assert.equal(
    snap.models.reduce((sum, m) => sum + m.thinkingTokens, 0),
    snap.summary.generatedReasoning,
  );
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

test('compactionThreshold calibrates from real auto-compaction checkpoints and ignores manual early compactions', async () => {
  const prevPluginData = process.env.PLUGIN_DATA;
  const isoDir = mkdtempSync(join(tmpdir(), 'ctx-cal-iso-'));
  process.env.PLUGIN_DATA = isoDir;
  resetCompactionThresholdsForTests();
  try {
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
      await flushCompactionThresholdsForTests();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  } finally {
    resetCompactionThresholdsForTests();
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    rmSync(isoDir, { recursive: true, force: true });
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

test('Phase 2.1: compaction threshold merges effort tiers, preserves window tags, filters manual/failed/subagent, uses two-level median, and persists atomically', async () => {
  // 1. Model key normalization: strip effort suffixes, preserve window capability tags and non-effort variants
  assert.equal(normalizeCompactionModelKey('gemini-3.1-pro-xhigh'), 'gemini-3.1-pro');
  assert.equal(normalizeCompactionModelKey('gemini-3.1-pro-high'), 'gemini-3.1-pro');
  assert.equal(normalizeCompactionModelKey('gemini-3.1-pro-medium'), 'gemini-3.1-pro');
  assert.equal(normalizeCompactionModelKey('gemini-3.1-pro-low'), 'gemini-3.1-pro');
  assert.equal(normalizeCompactionModelKey('gemini-3.1-pro-minimal'), 'gemini-3.1-pro');
  assert.equal(normalizeCompactionModelKey('claude-sonnet-4-6-xhigh-1m'), 'claude-sonnet-4-6-1m');
  assert.equal(normalizeCompactionModelKey('claude-sonnet-4-6-1m-low'), 'claude-sonnet-4-6-1m');
  assert.equal(normalizeCompactionModelKey('claude-sonnet-4-6-high'), 'claude-sonnet-4-6');
  assert.equal(normalizeCompactionModelKey('gemini-2.5-flash-lite'), 'gemini-2.5-flash-lite');
  assert.equal(normalizeCompactionModelKey('gpt-5.4-codex-xhigh'), 'gpt-5.4-codex');
  assert.equal(inferContextWindow('claude-sonnet-4-6-xhigh-1m').contextWindow, 1_000_000);
  assert.equal(inferContextWindow('claude-sonnet-4-6-high').contextWindow, 200_000);
  assert.equal(inferContextWindow('gemini-2.5-pro-low-200k').contextWindow, 200_000);

  const root = mkdtempSync(join(tmpdir(), 'ctx-p21-comp-'));
  const pluginData = join(root, 'plugin_data');
  const appData = join(root, 'appdata');
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevExecDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.PLUGIN_DATA = pluginData;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'insights_cache');
  resetCompactionThresholdsForTests();
  resetInsightsStateForTests();

  try {
    // 2. Manual /compact at high token count (>=40% window), even with intervening error / failed retry, must be excluded
    const manualHighSteps = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'work' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
        model: 'gemini-3.1-pro-high', input_tokens: 460_000, cache_read_tokens: 0, output_tokens: 200, content: 'done',
      },
      {
        step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
        content: '<USER_REQUEST>\n/compact \n</USER_REQUEST>\n<ADDITIONAL_METADATA>now</ADDITIONAL_METADATA>',
      },
      { step_index: 3, type: 'ERROR_MESSAGE', source: 'SYSTEM_SDK', status: 'DONE', content: 'transient notice' },
      { step_index: 4, type: 'CHECKPOINT', status: 'FAILED', error: 'timeout', content: '' },
      { step_index: 5, type: 'CHECKPOINT', status: 'DONE', input_tokens: 460_000, cache_read_tokens: 0, output_tokens: 3_000, content: 'manual summary' },
    ];
    const snapManualHigh = buildContextSnapshot(manualHighSteps, {
      conversationId: 'aaaaaaaa-0000-4000-8000-000000000001',
      includeLocalConfig: false,
    });
    assert.equal(snapManualHigh.summary.compactionThresholdSource, 'estimated', 'manual /compact >=40% must be excluded');

    // 3. Subagent sessions (including >240-char SYSTEM_MESSAGE wrapper before sender=, or explicit isSubagent) must be excluded
    const subagentSteps = [
      {
        step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE',
        content: `<SYSTEM_MESSAGE>${'preamble '.repeat(30)}\n[Message] sender=bbbbbbbb-0000-4000-8000-000000000000 inspect repo</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
        model: 'gemini-3.1-pro-high', input_tokens: 470_000, cache_read_tokens: 0, output_tokens: 200, content: 'working',
      },
      { step_index: 2, type: 'CHECKPOINT', status: 'DONE', input_tokens: 470_000, cache_read_tokens: 0, output_tokens: 3_000, content: 'subagent summary' },
    ];
    const snapSub = buildContextSnapshot(subagentSteps, {
      conversationId: 'aaaaaaaa-0000-4000-8000-000000000002',
      includeLocalConfig: false,
    });
    assert.equal(snapSub.summary.compactionThresholdSource, 'estimated', 'subagent auto-compaction must be excluded');

    const explicitSubSnap = buildContextSnapshot(
      [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'forked task' },
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-3.1-pro-high', input_tokens: 470_000, cache_read_tokens: 0, output_tokens: 200, content: 'ok' },
        { step_index: 2, type: 'CHECKPOINT', status: 'DONE', input_tokens: 470_000, cache_read_tokens: 0, output_tokens: 3_000, content: 'summary' },
      ],
      { conversationId: 'aaaaaaaa-0000-4000-8000-000000000003', isSubagent: true, includeLocalConfig: false },
    );
    assert.equal(explicitSubSnap.summary.compactionThresholdSource, 'estimated');

    // 4. Failed/canceled CHECKPOINT must be excluded
    const failedCpSnap = buildContextSnapshot(
      [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'task' },
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-3.1-pro-high', input_tokens: 550_000, cache_read_tokens: 0, output_tokens: 100, content: 'ok' },
        { step_index: 2, type: 'CHECKPOINT', status: 'CANCELED', input_tokens: 550_000, cache_read_tokens: 0, output_tokens: 0, content: '' },
      ],
      { conversationId: 'aaaaaaaa-0000-4000-8000-000000000004', includeLocalConfig: false },
    );
    assert.equal(failedCpSnap.summary.compactionThresholdSource, 'estimated');

    // 5. Two-level median + effort merging + disk persistence + Insights scan supplementation
    // Conv A compacts 5 times around 450k (different effort tiers of gemini-3.1-pro)
    // Conv B compacts once at 520k (gemini-3.1-pro-low)
    // Conv C compacts once at 530k (gemini-3.1-pro-xhigh)
    // Per-conversation medians: [450k, 520k, 530k] -> global median = 520k (NOT flat median 450k!)
    const writeConv = (convId: string, lines: Record<string, unknown>[]) => {
      const dir = join(appData, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript_full.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    };

    const convA = 'aaaaaaaa-1111-4000-8000-000000000001';
    const convALines: Record<string, unknown>[] = [{ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'very long session' }];
    let stepNo = 1;
    for (const tok of [448_000, 449_000, 450_000, 451_000, 452_000]) {
      convALines.push({
        step_index: stepNo++, type: 'PLANNER_RESPONSE', status: 'DONE',
        model: 'gemini-3.1-pro-high', input_tokens: tok, cache_read_tokens: 0, output_tokens: 100, content: 'step',
      });
      convALines.push({
        step_index: stepNo++, type: 'CHECKPOINT', status: 'DONE',
        input_tokens: tok, cache_read_tokens: 0, output_tokens: 2_000, content: 'auto summary',
      });
    }
    writeConv(convA, convALines);

    const convB = 'aaaaaaaa-1111-4000-8000-000000000002';
    writeConv(convB, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'session B' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-3.1-pro-low', input_tokens: 520_000, cache_read_tokens: 0, output_tokens: 100, content: 'big' },
      { step_index: 2, type: 'CHECKPOINT', status: 'DONE', input_tokens: 520_000, cache_read_tokens: 0, output_tokens: 2_000, content: 'auto summary B' },
    ]);

    const convC = 'aaaaaaaa-1111-4000-8000-000000000003';
    writeConv(convC, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'session C' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-3.1-pro-xhigh', input_tokens: 530_000, cache_read_tokens: 0, output_tokens: 100, content: 'big' },
      { step_index: 2, type: 'CHECKPOINT', status: 'DONE', input_tokens: 530_000, cache_read_tokens: 0, output_tokens: 2_000, content: 'auto summary C' },
    ]);

    // Trigger Insights scan to index all 3 conversations and supplement compaction observations
    buildInsightsSnapshot([appData], { preset: '7d', forceRefresh: true });
    await flushCompactionThresholdsForTests();

    const merged = resolveCompactionThreshold('gemini-3.1-pro-minimal', 1_000_000, 65_536);
    assert.equal(merged.source, 'observed');
    assert.equal(merged.samples, 3, 'two-level median must count 3 distinct conversations');
    assert.equal(merged.threshold, 520_000, 'single conversation with 5 compactions must not skew global median');

    // Window capability tag isolation: claude-sonnet-4-6-xhigh-1m (1M window, >200K tokens) must NOT pollute claude-sonnet-4-6-high
    const convD = 'aaaaaaaa-1111-4000-8000-000000000004';
    writeConv(convD, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'claude 1m' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'claude-sonnet-4-6-xhigh-1m', input_tokens: 510_000, cache_read_tokens: 0, output_tokens: 100, content: 'ok' },
      { step_index: 2, type: 'CHECKPOINT', status: 'DONE', input_tokens: 510_000, cache_read_tokens: 0, output_tokens: 2_000, content: 'summary' },
    ]);
    analyzeConversation(appData, convD, { includeLocalConfig: false });
    await flushCompactionThresholdsForTests();

    assert.equal(resolveCompactionThreshold('claude-sonnet-4-6-low-1m', 1_000_000, 32_768).threshold, 510_000);
    assert.equal(resolveCompactionThreshold('claude-sonnet-4-6-high', 200_000, 32_768).source, 'estimated');

    // 6. Simulate Sidecar restart -> reload from persisted disk store
    resetCompactionThresholdsForTests();
    const afterRestart = resolveCompactionThreshold('gemini-3.1-pro-medium', 1_000_000, 65_536);
    assert.equal(afterRestart.source, 'observed');
    assert.equal(afterRestart.samples, 3);
    assert.equal(afterRestart.threshold, 520_000);

    // 7. Corrupt / invalid-schema / prototype-pollution files must be strictly discarded with fallback
    const storeFile = compactionThresholdsPath();
    writeFileSync(storeFile, '{"version": 1, "updatedAt": 1, "models": {broken', 'utf-8');
    resetCompactionThresholdsForTests();
    assert.equal(resolveCompactionThreshold('gemini-3.1-pro-high', 1_000_000, 65_536).source, 'estimated');

    writeFileSync(storeFile, JSON.stringify({ version: 99, updatedAt: 1, models: {} }), 'utf-8');
    resetCompactionThresholdsForTests();
    assert.equal(resolveCompactionThreshold('gemini-3.1-pro-high', 1_000_000, 65_536).source, 'estimated');

    writeFileSync(
      storeFile,
      '{"version":1,"updatedAt":1,"models":{"__proto__":{"polluted":{"0":500000}},"gemini-3.1-pro":{" __proto__ ":{"0":500000},"c1":{"bad":500000}}}}',
      'utf-8',
    );
    resetCompactionThresholdsForTests();
    assert.equal(resolveCompactionThreshold('gemini-3.1-pro', 1_000_000, 65_536).source, 'estimated');
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    // Whitespace-padded unsafe convId key must be skipped even when payload is otherwise valid
    writeFileSync(
      storeFile,
      JSON.stringify({ version: 1, updatedAt: 1, models: { 'gemini-3.1-pro': { ' __proto__ ': { '0': 510_000 } } } }),
      'utf-8',
    );
    resetCompactionThresholdsForTests();
    assert.equal(resolveCompactionThreshold('gemini-3.1-pro', 1_000_000, 65_536).source, 'estimated');
  } finally {
    resetCompactionThresholdsForTests();
    resetInsightsStateForTests();
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    if (prevExecDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExecDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2.2: incremental transcript reader appends by byte offset, handles partial lines/CRLF, falls back on rewrite/truncate/inode swap, and preserves exact loadStepDetail offsets', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-p22-inc-'));
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = join(root, 'plugin_data');
  resetCompactionThresholdsForTests();

  try {
    const convId = 'bbbbbbbb-2222-4000-8000-000000000001';
    const logsDir = join(root, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const filePath = join(logsDir, 'transcript_full.jsonl');

    // Seed initial transcript with multi-byte UTF-8 text (> 512 bytes so head & tail sigs are distinct)
    const initialLines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: `中文测试开头 ${'A'.repeat(240)}` }),
      JSON.stringify({
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
        model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 5_000, output_tokens: 150,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/foo.ts' } }],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: `工具返回中文内容 ${'B'.repeat(240)}` }),
    ];
    const initialText = initialLines.join('\n') + '\n';
    writeFileSync(filePath, initialText, 'utf-8');

    const r1 = readTranscriptIncremental(filePath, null);
    assert.ok(r1);
    assert.equal(r1.mode, 'full');
    assert.equal(r1.rawSteps.length, 3);
    assert.equal(r1.state.committedOffset, Buffer.byteLength(initialText, 'utf-8'));

    // Append a torn partial line (no trailing newline yet) -> incremental mode, must NOT advance committedOffset
    const step3Full = JSON.stringify({
      step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE',
      model: 'gemini-3-pro', input_tokens: 1_000, cache_read_tokens: 15_000, output_tokens: 200,
      content: '增量续读中文回复校验',
    });
    const splitAt = Math.floor(step3Full.length / 2);
    appendFileSync(filePath, step3Full.slice(0, splitAt), 'utf-8');

    const r2 = readTranscriptIncremental(filePath, r1.state);
    assert.ok(r2);
    assert.equal(r2.mode, 'incremental');
    assert.equal(r2.bytesRead, Buffer.byteLength(step3Full.slice(0, splitAt), 'utf-8'));
    assert.equal(r2.rawSteps.length, 3, 'torn trailing line must be ignored without corrupting committed state');
    assert.equal(r2.state.committedOffset, r1.state.committedOffset, 'committedOffset must not advance on unterminated line');

    // Complete step 3 with CRLF split across two appends (first write ends with '\r', next adds '\n' + step 4)
    appendFileSync(filePath, step3Full.slice(splitAt) + '\r', 'utf-8');
    const r3 = readTranscriptIncremental(filePath, r2.state);
    assert.ok(r3);
    assert.equal(r3.mode, 'incremental');
    assert.equal(r3.rawSteps.length, 4, 'complete unterminated JSON line should be visible via trailingStep');
    assert.equal(r3.state.committedOffset, r1.state.committedOffset, 'still uncommitted until LF arrives');

    const step4Line = JSON.stringify({
      step_index: 4, type: 'USER_INPUT', status: 'DONE', content: '第五步后续指令',
    });
    appendFileSync(filePath, '\n' + step4Line + '\n', 'utf-8');
    const r4 = readTranscriptIncremental(filePath, r3.state);
    assert.ok(r4);
    assert.equal(r4.mode, 'incremental');
    assert.ok(r4.bytesRead < Buffer.byteLength(initialText, 'utf-8'), 'incremental read must only read newly appended tail');
    assert.equal(r4.rawSteps.length, 5);
    assert.deepEqual(
      r4.offsets,
      parseTranscriptBuffer(Buffer.from(initialText + step3Full + '\r\n' + step4Line + '\n', 'utf-8')).offsets,
      'incremental offsets must match full parse byte-for-byte',
    );

    // End-to-end analyzeConversation + loadStepDetail after incremental append
    const snapBefore = analyzeConversation(root, convId, { includeLocalConfig: false });
    assert.equal(snapBefore?.counts.totalSteps, 5);
    const step5Line = JSON.stringify({
      step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE',
      model: 'gemini-3-pro', input_tokens: 500, cache_read_tokens: 16_000, output_tokens: 90,
      content: '精确定位详情内容-UTF8',
    });
    appendFileSync(filePath, step5Line + '\n', 'utf-8');
    const snapAfter = analyzeConversation(root, convId, { includeLocalConfig: false });
    assert.equal(snapAfter?.counts.totalSteps, 6);
    assert.equal(snapAfter?.summary.currentPromptTokens, 16_500);
    const detail5 = loadStepDetail(root, convId, 5);
    assert.ok(detail5);
    assert.equal(detail5.step.content, '精确定位详情内容-UTF8');

    // Fallback 0: unchanged file stays on 0-byte fast path, while equal-length in-place middle rewrite
    // (same inode, same size, same 256B head/tail, newer mtime) falls back to full read so snapshot & detail agree.
    const eqConvId = '55555555-5555-4555-8555-555555555555';
    const eqLogsDir = join(root, 'brain', eqConvId, '.system_generated', 'logs');
    mkdirSync(eqLogsDir, { recursive: true });
    const eqFile = join(eqLogsDir, 'transcript_full.jsonl');
    const eqLinesBefore = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: `HEAD ${'H'.repeat(300)}` }),
      JSON.stringify({
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
        model: 'gemini-3-pro', input_tokens: 60000, cache_read_tokens: 0, output_tokens: 100,
        content: 'middle payload',
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: `TAIL ${'T'.repeat(300)}` }),
    ];
    const eqTextBefore = eqLinesBefore.join('\n') + '\n';
    const eqTextAfter = eqTextBefore.replace('"input_tokens":60000', '"input_tokens":80000');
    assert.equal(Buffer.byteLength(eqTextAfter, 'utf-8'), Buffer.byteLength(eqTextBefore, 'utf-8'));
    writeFileSync(eqFile, eqTextBefore, 'utf-8');

    const eqSnapBefore = analyzeConversation(root, eqConvId, { includeLocalConfig: false });
    assert.equal(eqSnapBefore?.summary.currentPromptTokens, 60_000);
    const eqReadBefore = readTranscriptIncremental(eqFile, null);
    assert.ok(eqReadBefore);

    const eqReadSame = readTranscriptIncremental(eqFile, eqReadBefore.state);
    assert.ok(eqReadSame);
    assert.equal(eqReadSame.mode, 'incremental');
    assert.equal(eqReadSame.bytesRead, 0);

    const oldMtimeSec = Math.floor(statSync(eqFile).mtimeMs / 1000);
    writeFileSync(eqFile, eqTextAfter, 'utf-8');
    utimesSync(eqFile, oldMtimeSec + 5, oldMtimeSec + 5);

    const eqReadAfter = readTranscriptIncremental(eqFile, eqReadBefore.state);
    assert.ok(eqReadAfter);
    assert.equal(eqReadAfter.mode, 'full', 'same-size mtime change must fall back to full read');

    const eqSnapAfter = analyzeConversation(root, eqConvId, { includeLocalConfig: false });
    const eqDetailAfter = loadStepDetail(root, eqConvId, 1);
    assert.equal(eqSnapAfter?.summary.currentPromptTokens, 80_000);
    assert.equal(eqDetailAfter?.step.input_tokens, 80_000);
    assert.notEqual(eqSnapAfter?.etag, eqSnapBefore?.etag);

    // Fallback 1: in-place head rewrite with >= size (same inode) -> head signature mismatch forces full read
    const rewrittenText =
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: `REWRITTEN ${'Z'.repeat(900)}` }) + '\n';
    writeFileSync(filePath, rewrittenText, 'utf-8');
    const rRewrite = readTranscriptIncremental(filePath, r4.state);
    assert.ok(rRewrite);
    assert.equal(rRewrite.mode, 'full');
    assert.equal(rRewrite.rawSteps.length, 1);

    // Fallback 2: file truncation -> forces full read
    const truncated = JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'short' }) + '\n';
    writeFileSync(filePath, truncated, 'utf-8');
    const rTrunc = readTranscriptIncremental(filePath, rRewrite.state);
    assert.ok(rTrunc);
    assert.equal(rTrunc.mode, 'full');
    assert.equal(rTrunc.rawSteps.length, 1);

    // Fallback 3: inode swap via atomic rename -> forces full read even if larger
    const swapTmp = join(logsDir, 'swap.tmp');
    writeFileSync(swapTmp, truncated + step4Line + '\n', 'utf-8');
    renameSync(swapTmp, filePath);
    const rSwap = readTranscriptIncremental(filePath, rTrunc.state);
    assert.ok(rSwap);
    assert.equal(rSwap.mode, 'full');
    assert.equal(rSwap.rawSteps.length, 2);
  } finally {
    resetCompactionThresholdsForTests();
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    rmSync(root, { recursive: true, force: true });
  }
});

test('isSameModelEffortSwitch, isPromptRewind, isRasterImagePath, and cacheTtlMsForFamily handle edge cases', () => {
  assert.equal(isSameModelEffortSwitch('claude-opus-4-6-thinking-high', 'claude-opus-4-6-thinking-low'), true);
  assert.equal(isSameModelEffortSwitch('claude-opus-4-6-thinking-1m', 'claude-opus-4-6-1m'), true);
  assert.equal(isSameModelEffortSwitch('claude-opus-4-6-thinking-1m', 'claude-opus-4-6-thinking'), false);
  assert.equal(isSameModelEffortSwitch('gemini-3-pro-high', 'gemini-3-pro-low'), true);
  assert.equal(isSameModelEffortSwitch('gemini-3-pro-high', 'gemini-3-flash-high'), false);
  assert.equal(isSameModelEffortSwitch('gpt-5.4-xhigh', 'gpt-5.4-medium'), true);
  assert.equal(isSameModelEffortSwitch('gemini-3-pro-high', 'gemini-3-pro-high'), false);

  assert.equal(isPromptRewind(100_000, 89_000), true);
  assert.equal(isPromptRewind(100_000, 92_000), false);
  assert.equal(isPromptRewind(20_000, 14_000), true);
  assert.equal(isPromptRewind(20_000, 16_000), false);

  assert.equal(isRasterImagePath('/tmp/shot.png'), true);
  assert.equal(isRasterImagePath('/tmp/photo.JPEG'), true);
  assert.equal(isRasterImagePath('/tmp/img.webp'), true);
  assert.equal(isRasterImagePath('/tmp/scan.tiff'), true);
  assert.equal(isRasterImagePath('/tmp/icon.svg'), false);
  assert.equal(isRasterImagePath('/tmp/app.ts'), false);

  assert.equal(cacheTtlMsForFamily('gemini'), 15 * 60_000);
  assert.equal(cacheTtlMsForFamily('claude'), 5 * 60_000);
  assert.equal(cacheTtlMsForFamily('gpt'), 5 * 60_000);
  assert.equal(cacheTtlMsForFamily('other'), 5 * 60_000);
});

test('cacheMiss attributes all 9 causes and avoids false positives on large reads, svg, warm compaction, and non-caching sessions', () => {
  const baseMs = Date.parse('2026-12-10T10:00:00Z');
  const atMin = (m: number) => new Date(baseMs + m * 60_000).toISOString();

  const rawSteps = [
    // #1: baseline 40k
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: atMin(0), content: 'start' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(0),
      model: 'claude-opus-4-6-thinking-high', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 200,
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/huge.ts' } }],
    },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: atMin(1), content: 'huge file' },
    // #2: large file read (+100k new input), raw hit rate 28.6% but prefix retention 100% -> NOT a cache miss
    {
      step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(1),
      model: 'claude-opus-4-6-thinking-high', input_tokens: 100_000, cache_read_tokens: 40_000, output_tokens: 200,
      content: 'read complete',
    },
    // #3: effort_switch (same base+window, high -> low)
    { step_index: 4, type: 'USER_INPUT', status: 'DONE', created_at: atMin(2), content: 'lower effort' },
    {
      step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(2),
      model: 'claude-opus-4-6-thinking-low', input_tokens: 142_000, cache_read_tokens: 0, output_tokens: 150,
      content: 'effort switched',
    },
    // #4: model_switch (claude -> gemini)
    { step_index: 6, type: 'USER_INPUT', status: 'DONE', created_at: atMin(3), content: 'use gemini' },
    {
      step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(3),
      model: 'gemini-3-pro-high', input_tokens: 145_000, cache_read_tokens: 0, output_tokens: 150,
      content: 'gemini switched',
    },
    // #5: rewind (145k -> 80k without checkpoint)
    { step_index: 8, type: 'USER_INPUT', status: 'DONE', created_at: atMin(4), content: 'edited earlier turn' },
    {
      step_index: 9, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(4),
      model: 'gemini-3-pro-high', input_tokens: 60_000, cache_read_tokens: 20_000, output_tokens: 150,
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/shot.png' } }],
    },
    // #6: Gemini raster media via read_file (.png)
    { step_index: 10, type: 'GENERIC', status: 'DONE', created_at: atMin(5), content: '[image]' },
    {
      step_index: 11, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(5),
      model: 'gemini-3-pro-high', input_tokens: 82_000, cache_read_tokens: 0, output_tokens: 150,
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/logo.svg' } }],
    },
    // #7: Gemini .svg (text, NOT raster) + 2m gap (<15m) -> evicted (not media)
    { step_index: 12, type: 'GENERIC', status: 'DONE', created_at: atMin(7), content: '<svg></svg>' },
    {
      step_index: 13, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(7),
      model: 'gemini-3-pro-high', input_tokens: 84_000, cache_read_tokens: 0, output_tokens: 150,
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/missing.png' } }],
    },
    // #8: failed raster read_file + failed CHECKPOINT + 1m gap -> neither media nor compacted (falls through to evicted)
    { step_index: 14, type: 'GENERIC', status: 'ERROR', created_at: atMin(8), error: 'ENOENT' },
    { step_index: 15, type: 'CHECKPOINT', status: 'FAILED', created_at: atMin(8), error: 'checkpoint failed' },
    {
      step_index: 16, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(8),
      model: 'gemini-3-pro-high', input_tokens: 85_000, cache_read_tokens: 0, output_tokens: 150,
      content: 'recovered',
    },
    // #9: ephemeral injection
    { step_index: 17, type: 'EPHEMERAL_MESSAGE', status: 'DONE', source: 'SYSTEM_SDK', created_at: atMin(9), content: 'injected' },
    {
      step_index: 18, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(9),
      model: 'gemini-3-pro-high', input_tokens: 86_000, cache_read_tokens: 0, output_tokens: 150,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'long-build' } }],
    },
    // #10: self_eviction (no USER_INPUT, 16m >= 15m Gemini TTL)
    { step_index: 19, type: 'GENERIC', status: 'DONE', created_at: atMin(25), content: 'build done' },
    {
      step_index: 20, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(25),
      model: 'gemini-3-pro-high', input_tokens: 88_000, cache_read_tokens: 0, output_tokens: 150,
      content: 'tool finished',
    },
    // #11: ttl_expired (has USER_INPUT, 16m >= 15m Gemini TTL)
    { step_index: 21, type: 'USER_INPUT', status: 'DONE', created_at: atMin(41), content: 'back after break' },
    {
      step_index: 22, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(41),
      model: 'gemini-3-pro-high', input_tokens: 90_000, cache_read_tokens: 0, output_tokens: 150,
      content: 'resumed',
    },
    // #12: compacted cold start
    {
      step_index: 23, type: 'CHECKPOINT', status: 'DONE', created_at: atMin(42),
      input_tokens: 90_000, cache_read_tokens: 0, output_tokens: 3_000, content: 'summary 1',
    },
    { step_index: 24, type: 'USER_INPUT', status: 'DONE', created_at: atMin(43), content: 'after compact 1' },
    {
      step_index: 25, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(43),
      model: 'gemini-3-pro-high', input_tokens: 35_000, cache_read_tokens: 0, output_tokens: 150,
      content: 'cold post-compact',
    },
    // #13: compacted warm hit -> NOT a cache miss
    {
      step_index: 26, type: 'CHECKPOINT', status: 'DONE', created_at: atMin(44),
      input_tokens: 35_000, cache_read_tokens: 0, output_tokens: 2_000, content: 'summary 2',
    },
    { step_index: 27, type: 'USER_INPUT', status: 'DONE', created_at: atMin(45), content: 'after compact 2' },
    {
      step_index: 28, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(45),
      model: 'gemini-3-pro-high', input_tokens: 8_000, cache_read_tokens: 27_000, output_tokens: 150,
      content: 'warm post-compact',
    },
  ];

  const snap = buildContextSnapshot(rawSteps, { conversationId: 'conv-miss-9', includeLocalConfig: false });
  assert.equal(snap.requests.length, 13);
  assert.equal(snap.requests[0].cacheMiss, undefined);
  assert.equal(snap.requests[1].cacheMiss, undefined, 'large file read with 100% prefix retention must not trigger cacheMiss');
  assert.deepEqual(snap.requests[2].cacheMiss, {
    cause: 'effort_switch',
    lostTokens: 140_000,
    retentionRate: 0,
    gapMs: 60_000,
  });
  assert.deepEqual(snap.requests[3].cacheMiss, {
    cause: 'model_switch',
    lostTokens: 142_000,
    retentionRate: 0,
    gapMs: 60_000,
  });
  assert.equal(snap.requests[4].cacheMiss?.cause, 'rewind');
  assert.equal(snap.requests[4].cacheMiss?.lostTokens, 60_000);
  assert.equal(snap.requests[4].cacheMiss?.retentionRate, 0.25);
  assert.equal(snap.requests[5].cacheMiss?.cause, 'media');
  assert.equal(snap.requests[5].cacheMiss?.lostTokens, 80_000);
  assert.equal(snap.requests[6].cacheMiss?.cause, 'evicted', 'svg must not be treated as raster media');
  assert.equal(snap.requests[6].cacheMiss?.gapMs, 2 * 60_000);
  assert.equal(
    snap.requests[7].cacheMiss?.cause,
    'evicted',
    'failed raster read_file and failed CHECKPOINT must fall through to evicted',
  );
  assert.equal(snap.requests[8].cacheMiss?.cause, 'ephemeral');
  assert.equal(snap.requests[9].cacheMiss?.cause, 'self_eviction');
  assert.equal(snap.requests[9].cacheMiss?.gapMs, 16 * 60_000);
  assert.equal(snap.requests[10].cacheMiss?.cause, 'ttl_expired');
  assert.equal(snap.requests[10].cacheMiss?.gapMs, 16 * 60_000);
  assert.deepEqual(snap.requests[11].cacheMiss, {
    cause: 'compacted',
    lostTokens: 35_000,
    retentionRate: 0,
  });
  assert.equal(snap.requests[12].cacheMiss, undefined, 'warm post-compaction request must not trigger cacheMiss');

  // Claude 5m TTL + non-Gemini raster image falls through to evicted
  const claudeSteps = [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: atMin(0), content: 'hi' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(0),
      model: 'claude-opus-4-6', input_tokens: 10_000, cache_read_tokens: 50_000, output_tokens: 100,
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/shot.png' } }],
    },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: atMin(2), content: '[image]' },
    {
      step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(2),
      model: 'claude-opus-4-6', input_tokens: 62_000, cache_read_tokens: 0, output_tokens: 100,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'test' } }],
    },
    { step_index: 4, type: 'GENERIC', status: 'DONE', created_at: atMin(8), content: 'done' },
    {
      step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(8),
      model: 'claude-opus-4-6', input_tokens: 64_000, cache_read_tokens: 0, output_tokens: 100,
      content: 'ok',
    },
  ];
  const claudeSnap = buildContextSnapshot(claudeSteps, { conversationId: 'conv-claude-ttl', includeLocalConfig: false });
  assert.equal(claudeSnap.requests[1].cacheMiss?.cause, 'evicted', 'raster image on Claude must not map to Gemini media');
  assert.equal(claudeSnap.requests[2].cacheMiss?.cause, 'self_eviction', 'Claude 6m tool wait exceeds 5m family TTL');

  // Non-caching session (sessionCacheReadTokens === 0) must never attach cacheMiss
  const noCacheSteps = [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: atMin(0), content: 'a' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(0),
      model: 'gemini-3-pro', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 100, content: 'r1',
    },
    { step_index: 2, type: 'USER_INPUT', status: 'DONE', created_at: atMin(30), content: 'b' },
    {
      step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(30),
      model: 'gemini-3-flash', input_tokens: 55_000, cache_read_tokens: 0, output_tokens: 100, content: 'r2',
    },
  ];
  const noCacheSnap = buildContextSnapshot(noCacheSteps, { conversationId: 'conv-no-cache', includeLocalConfig: false });
  assert.equal(noCacheSnap.summary.sessionCacheReadTokens, 0);
  assert.ok(noCacheSnap.requests.every((r) => r.cacheMiss === undefined));
});
