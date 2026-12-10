import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { invalidateConversationDirCache } from '../src/server/transcript/index.ts';
import { buildFleetSnapshot } from '../src/server/fleet/index.ts';
import { createStaticAssetStore } from '../src/server/staticAssets.ts';
import {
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
} from '../src/server/insights/index.ts';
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
