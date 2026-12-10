import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeConversation,
  getLocalConfigRef,
  invalidateConversationDirCache,
  listRecentConversations,
} from '../src/server/transcript/index.ts';
import { normalizeArgs } from '../src/server/transcript/io.ts';
import { buildFleetSnapshot, hasSwarmForConversation } from '../src/server/fleet/index.ts';
import {
  ensureConversationMeta,
  isKnownTopLevelConversation,
  isTopLevelListLoaded,
  refreshConversationList,
  resetConversationServiceForTests,
} from '../src/server/conversationService.ts';
import {
  buildInsightsSnapshot,
  flushInsightsDiskCacheForTests,
  resetInsightsStateForTests,
  summarizeSessionSubagentUsage,
} from '../src/server/insights/index.ts';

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

test('CR round-8 (#7): receiver-only Fleet parses wrapped host SYSTEM_MESSAGE reports and ignores body mentions', async () => {
  const root = mkdtempSync(join(process.cwd(), '.agy-test-cr8-fleet-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  resetConversationServiceForTests();
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
    const appData = join(root, 'app');
    const now = Date.now();
    const writeSession = (convId: string, rows: Record<string, unknown>[]) => {
      const dir = join(appData, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    };

    const iso = (offsetMs: number) => new Date(now - offsetMs).toISOString();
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
