import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  clampColdIdleMinutes,
  DEFAULT_CACHE_GUARD_SETTINGS,
  sanitizeCacheGuardSettings,
} from '../src/shared/cacheSurvival.ts';
import {
  cacheGuardConfigPath,
  flushCacheGuardSettingsForTests,
  getCacheGuardSettings,
  resetCacheGuardSettingsForTests,
  resolveSharedPluginDataDir,
  updateCacheGuardSettings,
} from '../src/server/cacheGuardConfig.ts';
import {
  analyzeConversation,
  compactionThresholdsPath,
  flushCompactionThresholdsForTests,
  resetCompactionThresholdsForTests,
} from '../src/server/transcript/index.ts';
import { evaluateHookEvent, evaluatePostInvocation, evaluatePreInvocation } from '../src/hook/cacheGuard.ts';
import { isCliTranscriptPath, isSlashCommand } from '../src/hook/config.ts';
import { buildAndWriteHandoff, fetchClaudeMemSessionData, readClaudeMemEndpoint } from '../src/hook/handoff.ts';
import { detectActiveWorktreesInTranscript, parseGitStatusPorcelainV2, parseWorktreeListPorcelain } from '../src/hook/gitContext.ts';
import { ensureSecureHandoffsDir, loadSessionState, maybePruneGuardDir, resolveGuardRootDir, saveSessionState } from '../src/hook/state.ts';
import { readTranscriptTail } from '../src/hook/tailReader.ts';

function writeJsonl(path: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
}

function makeConversationFixture(
  root: string,
  convId: string,
  rows: Array<Record<string, unknown>>,
  opts: { cli?: boolean; compactRows?: Array<Record<string, unknown>> } = {},
): string {
  const appDir = opts.cli ? 'antigravity-cli' : 'antigravity';
  const logsDir = join(root, '.gemini', appDir, 'brain', convId, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const compactPath = join(logsDir, 'transcript.jsonl');
  writeJsonl(fullPath, rows);
  if (opts.compactRows) {
    writeJsonl(compactPath, opts.compactRows);
  }
  return compactPath;
}

test('Cache Guard shared config resolves identical file for hook PLUGIN_DATA and sidecar sidecar_data, clamps 5..60', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-config-'));
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevPlugin = process.env.PLUGIN_DATA;
  try {
    const appData = join(root, '.gemini', 'antigravity');
    const hookDir = join(appData, 'plugin_data', 'agy-context');
    const sidecarDir = join(appData, 'sidecar_data', 'agy-context');
    assert.equal(resolveSharedPluginDataDir({ PLUGIN_DATA: hookDir }), hookDir);
    assert.equal(resolveSharedPluginDataDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: sidecarDir }), hookDir);
    assert.equal(
      cacheGuardConfigPath({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: sidecarDir }),
      cacheGuardConfigPath({ PLUGIN_DATA: hookDir }),
    );

    // Clamping bounds 5..60
    assert.equal(clampColdIdleMinutes(1), 5);
    assert.equal(clampColdIdleMinutes(4.2), 5);
    assert.equal(clampColdIdleMinutes(35.4), 35);
    assert.equal(clampColdIdleMinutes(60), 60);
    assert.equal(clampColdIdleMinutes(240), 60);
    assert.equal(clampColdIdleMinutes('bad', 30), 30);

    // Roundtrip persistence via sidecar API helpers
    delete process.env.PLUGIN_DATA;
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = sidecarDir;
    resetCacheGuardSettingsForTests();
    assert.deepEqual(getCacheGuardSettings(), DEFAULT_CACHE_GUARD_SETTINGS);

    const updated = await updateCacheGuardSettings({ enabled: true, coldIdleMinutes: 42, softReminders: false });
    assert.deepEqual(updated, { enabled: true, coldIdleMinutes: 42, softReminders: false });
    await flushCacheGuardSettingsForTests();

    assert.ok(existsSync(join(hookDir, 'cache-guard.json')));
    resetCacheGuardSettingsForTests();
    assert.deepEqual(getCacheGuardSettings(), { enabled: true, coldIdleMinutes: 42, softReminders: false });

    // Corrupted config falls back to defaults
    writeFileSync(join(hookDir, 'cache-guard.json'), '{broken');
    resetCacheGuardSettingsForTests();
    assert.deepEqual(getCacheGuardSettings(), DEFAULT_CACHE_GUARD_SETTINGS);
    assert.deepEqual(sanitizeCacheGuardSettings({ coldIdleMinutes: 999, enabled: 'no' }), {
      enabled: false,
      coldIdleMinutes: 60,
      softReminders: true,
    });
  } finally {
    await flushCacheGuardSettingsForTests();
    resetCacheGuardSettingsForTests();
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    if (prevPlugin === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPlugin;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Cache Guard slash command & CLI path helpers distinguish commands from Unix paths', () => {
  assert.equal(isSlashCommand('/compact'), true);
  assert.equal(isSlashCommand('  /compact keep summary'), true);
  assert.equal(isSlashCommand('/plan'), true);
  assert.equal(isSlashCommand('/grill-me'), true);
  assert.equal(isSlashCommand('/tmp/agy-context-cache-guard-spec.md 读一下这个'), false);
  assert.equal(isSlashCommand('/Users/li/code/app.ts fix bug'), false);
  assert.equal(isSlashCommand(''), false);

  assert.equal(isCliTranscriptPath('/Users/li/.gemini/antigravity-cli/brain/abc/transcript.jsonl'), true);
  assert.equal(isCliTranscriptPath('/Users/li/.gemini/antigravity/brain/abc/transcript.jsonl'), false);
});

test('PreInvocation guards skip tool loops, subagents, slash commands, disabled config, and post-compact low context', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-guards-'));
  try {
    const convId = '11111111-1111-4111-8111-111111111111';
    const rootId = '22222222-2222-4222-8222-222222222222';
    const pluginDataDir = join(root, 'plugin_data');
    const now = Date.parse('2026-12-08T12:00:00Z');
    const staleAt = new Date(now - 90 * 60_000).toISOString();
    const nowIso = new Date(now).toISOString();

    const transcriptPath = makeConversationFixture(root, convId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: staleAt, content: '<USER_REQUEST>\ninit\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: staleAt, model: 'gemini-3-pro', input_tokens: 20_000, cache_read_tokens: 260_000, output_tokens: 500, content: 'done' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\n/tmp/foo.md read\n</USER_REQUEST>' },
    ]);

    // Default config (cold intercept off by default, soft reminders on) -> pass without blocking
    assert.deepEqual(
      await evaluatePreInvocation(
        { conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'next', invocationNum: 0 },
        { now, pluginDataDir, handoffsDir: join(root, 'handoffs'), configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );

    // Tool loop (invocationNum > 0) -> pass even when cold intercept is enabled
    assert.deepEqual(
      await evaluatePreInvocation(
        { conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'next', invocationNum: 1 },
        { now, pluginDataDir, configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { enabled: true } },
      ),
      {},
    );

    // Subagent (rootConversationId !== conversationId) -> pass even when cold intercept is enabled
    assert.deepEqual(
      await evaluatePreInvocation(
        { conversationId: convId, rootConversationId: rootId, transcriptPath, lastUserInput: 'next', invocationNum: 0 },
        { now, pluginDataDir, configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { enabled: true } },
      ),
      {},
    );

    // Slash command /compact -> pass even when cold intercept is enabled
    assert.deepEqual(
      await evaluatePreInvocation(
        { conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: '/compact', invocationNum: 0 },
        { now, pluginDataDir, configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { enabled: true } },
      ),
      {},
    );

    // Disabled config (both switches off) -> pass
    assert.deepEqual(
      await evaluatePreInvocation(
        { conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'hi', invocationNum: 0 },
        {
          now,
          pluginDataDir,
          handoffsDir: join(root, 'handoffs'),
          configFilePath: join(pluginDataDir, 'cache-guard.json'),
          configOverrides: { enabled: false, softReminders: false },
        },
      ),
      {},
    );

    // Unix path starting with `/` MUST NOT be misclassified as slash command -> should trigger cold block
    const mockFetch: typeof fetch = async () => new Response(JSON.stringify({ items: [] }), { status: 200 });
    const pathRes = await evaluatePreInvocation(
      { conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: '/tmp/foo.md read', invocationNum: 0 },
      {
        now,
        pluginDataDir,
        handoffsDir: join(root, 'handoffs'),
        claudeMemSettingsPath: join(root, 'missing-claude-mem.json'),
        configFilePath: join(pluginDataDir, 'cache-guard.json'),
        configOverrides: { enabled: true },
        fetchImpl: mockFetch,
      },
    );
    assert.equal(pathRes.terminationBehavior, 'terminate');

    // Immediately after /compact (CHECKPOINT after last PLANNER_RESPONSE) must NOT treat pre-compact 280K as current ctx
    const cpConvId = '33333333-3333-4333-8333-333333333333';
    const cpTranscript = makeConversationFixture(root, cpConvId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: staleAt, content: '<USER_REQUEST>\ninit\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: staleAt, model: 'gemini-3-pro', input_tokens: 20_000, cache_read_tokens: 280_000, output_tokens: 500, content: 'big' },
      { step_index: 2, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', created_at: staleAt, input_tokens: 20_000, cache_read_tokens: 280_000, output_tokens: 4_000, content: 'compact summary' },
      { step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\ncontinue\n</USER_REQUEST>' },
    ]);
    const cpTail = readTranscriptTail(cpTranscript);
    assert.equal(cpTail?.postCompactPending, true);
    assert.ok((cpTail?.currentCtxTokens || 0) < 50_000);
    assert.deepEqual(
      await evaluatePreInvocation(
        { conversationId: cpConvId, rootConversationId: cpConvId, transcriptPath: cpTranscript, lastUserInput: 'continue', invocationNum: 0 },
        { now, pluginDataDir, configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { enabled: true } },
      ),
      {},
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Scenario 1: Cold cache hard block uses claude-mem handoff in /tmp-style dir, skips handoff cleanly when claude-mem missing/unmatched, and honors 10m one-shot pass', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-cold-'));
  try {
    const convId = '44444444-4444-4444-8444-444444444444';
    const pluginDataDir = join(root, 'plugin_data');
    const handoffsDir = join(root, 'agy-handoffs');
    const memSettings = join(root, 'claude-mem-settings.json');
    writeFileSync(memSettings, JSON.stringify({ CLAUDE_MEM_WORKER_HOST: '127.0.0.1', CLAUDE_MEM_WORKER_PORT: 37701 }));

    const now = Date.parse('2026-12-08T12:00:00Z');
    const oldAt = new Date(now - 45 * 60_000).toISOString(); // 45m > default 30m
    const nowIso = new Date(now).toISOString();

    const transcriptPath = makeConversationFixture(root, convId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: oldAt, content: '<USER_REQUEST>\n实现缓存保护\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: oldAt, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 270_000, output_tokens: 600, content: '已完成方案设计' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\n继续写单元测试\n</USER_REQUEST>' },
    ]);

    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('/api/summaries')) {
        return new Response(
          JSON.stringify({
            items: [
              // Foreign session item must be filtered out client-side
              { id: 1, session_id: 'other-session-id', request: 'WRONG SESSION' },
              {
                id: 2,
                session_id: convId,
                project: 'agy-context',
                request: '实现 Cache Guard 缓存保护',
                completed: '完成 hook 与洞察卡片',
                next_steps: '补充单元测试',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 10,
              content_session_id: convId,
              project: 'agy-context',
              type: 'change',
              title: '新增 CacheSurvivalCard',
              subtitle: '支持 5-60 分钟手动阈值',
              files_modified: ['src/client/components/CacheSurvivalCard.tsx'],
            },
          ],
        }),
        { status: 200 },
      );
    };

    // First send -> hard block (>250K tier recommends new session handoff)
    const first = await evaluatePreInvocation(
      {
        conversationId: convId,
        rootConversationId: convId,
        transcriptPath,
        workspacePaths: ['/Users/li/code/ai/agy-context'],
        lastUserInput: '继续写单元测试',
        invocationNum: 0,
      },
      {
        now,
        pluginDataDir,
        handoffsDir,
        configFilePath: join(pluginDataDir, 'cache-guard.json'),
        configOverrides: { enabled: true },
        claudeMemSettingsPath: memSettings,
        fetchImpl: mockFetch,
      },
    );
    assert.equal(first.terminationBehavior, 'terminate');
    const msg = first.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(msg.startsWith('[Cache Guard] 已拦截（上下文 280K/500K · 56%，空闲 45 分钟，缓存可能已冷）'), `got: ${msg}`);
    assert.ok(!msg.includes('\n'), 'cold block banner must stay single-line');
    assert.ok(!msg.includes('0 token') && !msg.includes('已暂缓'));
    assert.ok(msg.includes('推荐开新会话复制：'));
    assert.ok(msg.includes(`「请先阅读 ${join(handoffsDir, '44444444.md')} 了解此前进展，然后继续处理当前任务。」`));
    assert.ok(msg.includes('10 分钟内重发即可'));
    assert.ok(seenUrls.some((u) => u.includes(`/api/summaries?contentSessionId=${convId}`)));

    const handoffPath = join(handoffsDir, '44444444.md');
    assert.ok(existsSync(handoffPath));
    assert.equal(statSync(handoffsDir).mode & 0o777, 0o700, 'handoffs dir must be 0700');
    assert.equal(statSync(handoffPath).mode & 0o777, 0o600, 'handoff file must be 0600');
    const handoffText = readFileSync(handoffPath, 'utf-8');
    assert.ok(handoffText.includes('实现 Cache Guard 缓存保护'));
    assert.ok(handoffText.includes('新增 CacheSurvivalCard'));
    assert.ok(handoffText.includes('claude-mem-search'));
    assert.ok(!handoffText.includes('transcript.jsonl'), 'handoff must not leak transcript.jsonl path');
    assert.ok(!handoffText.includes('WRONG SESSION'), 'foreign session summary must be excluded');
    assert.ok(handoffText.includes('继续写单元测试'));

    // Second send within 10 minutes (even with slightly edited text) -> auto pass-through & consume ticket
    const second = await evaluatePreInvocation(
      {
        conversationId: convId,
        rootConversationId: convId,
        transcriptPath,
        lastUserInput: '继续写单元测试吧',
        invocationNum: 0,
      },
      {
        now: now + 2 * 60_000,
        pluginDataDir,
        handoffsDir,
        configFilePath: join(pluginDataDir, 'cache-guard.json'),
        configOverrides: { enabled: true },
        claudeMemSettingsPath: memSettings,
        fetchImpl: mockFetch,
      },
    );
    assert.deepEqual(second, {});

    // When claude-mem is NOT installed: zero HTTP calls, no handoff written, clean copy with no claude-mem mention
    const convNoMem = '55555555-5555-4555-8555-555555555555';
    const noMemTranscript = makeConversationFixture(root, convNoMem, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: oldAt, content: '<USER_REQUEST>\n排查构建问题\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: oldAt, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 170_000, output_tokens: 300, content: '已定位 esbuild 入口配置' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\n改一下脚本\n</USER_REQUEST>' },
    ]);
    let fetchCalled = 0;
    const guardFetch: typeof fetch = async () => {
      fetchCalled++;
      throw new Error('should not be called when claude-mem is not installed');
    };
    const midRes = await evaluatePreInvocation(
      {
        conversationId: convNoMem,
        rootConversationId: convNoMem,
        transcriptPath: noMemTranscript,
        cwd: '/Users/li/code/ai/agy-context',
        lastUserInput: '改一下脚本',
        invocationNum: 0,
      },
      {
        now,
        pluginDataDir,
        handoffsDir,
        configFilePath: join(pluginDataDir, 'cache-guard.json'),
        configOverrides: { enabled: true },
        claudeMemSettingsPath: join(root, 'nonexistent-claude-mem.json'),
        fetchImpl: guardFetch,
      },
    );
    assert.equal(fetchCalled, 0, 'must not probe localhost when claude-mem settings.json does not exist');
    assert.equal(midRes.terminationBehavior, 'terminate');
    const midMsg = midRes.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(midMsg.startsWith('[Cache Guard] 已拦截（上下文 180K/500K · 36%，空闲 45 分钟，缓存可能已冷）'), `got: ${midMsg}`);
    assert.ok(!midMsg.includes('\n'), 'cold block banner must stay single-line');
    assert.ok(midMsg.includes('推荐：10 分钟内重发继续当前会话'));
    assert.ok(midMsg.includes('/compact'));
    assert.ok(!midMsg.includes('claude-mem'), 'must not mention claude-mem when not installed');
    assert.equal(existsSync(join(handoffsDir, '55555555.md')), false, 'must not write fallback handoff file');

    // High context (>250K) when claude-mem is down -> no fallback file, recommends new session or /compact
    const convHighNoMem = '55555556-5555-4555-8555-555555555556';
    const highNoMemTranscript = makeConversationFixture(root, convHighNoMem, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: oldAt, content: '<USER_REQUEST>\nbig\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: oldAt, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 270_000, output_tokens: 300, content: 'done' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nnext\n</USER_REQUEST>' },
    ]);
    const failFetch: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const highNoMemRes = await evaluatePreInvocation(
      {
        conversationId: convHighNoMem,
        rootConversationId: convHighNoMem,
        transcriptPath: highNoMemTranscript,
        lastUserInput: 'next',
        invocationNum: 0,
      },
      {
        now,
        pluginDataDir,
        handoffsDir,
        configFilePath: join(pluginDataDir, 'cache-guard.json'),
        configOverrides: { enabled: true },
        claudeMemSettingsPath: memSettings,
        fetchImpl: failFetch,
      },
    );
    const highNoMemMsg = highNoMemRes.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(highNoMemMsg.startsWith('[Cache Guard] 已拦截（上下文 280K/500K · 56%，空闲 45 分钟，缓存可能已冷）'), `got: ${highNoMemMsg}`);
    assert.ok(!highNoMemMsg.includes('\n'));
    assert.ok(highNoMemMsg.includes('推荐新开会话或先 /compact'));
    assert.ok(highNoMemMsg.includes('10 分钟内重发即可'));
    assert.equal(existsSync(join(handoffsDir, '55555556.md')), false);

    // Mid-context (150K..250K) WITH claude-mem handoff -> compact single-line resend-first + copyable handoff
    const convMidMem = '55555557-5555-4555-8555-555555555557';
    const midMemTranscript = makeConversationFixture(root, convMidMem, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: oldAt, content: '<USER_REQUEST>\nmid\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: oldAt, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 170_000, output_tokens: 200, content: 'done' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\ncontinue\n</USER_REQUEST>' },
    ]);
    const midMemRes = await evaluatePreInvocation(
      {
        conversationId: convMidMem,
        rootConversationId: convMidMem,
        transcriptPath: midMemTranscript,
        lastUserInput: 'continue',
        invocationNum: 0,
      },
      {
        now,
        pluginDataDir,
        handoffsDir,
        configFilePath: join(pluginDataDir, 'cache-guard.json'),
        configOverrides: { enabled: true },
        claudeMemSettingsPath: memSettings,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('/api/summaries')) {
            return new Response(
              JSON.stringify({ items: [{ id: 3, session_id: convMidMem, request: '中档交接测试', completed: '进展 A' }] }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        },
      },
    );
    const midMemMsg = midMemRes.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(midMemMsg.startsWith('[Cache Guard] 已拦截（上下文 180K/500K · 36%，空闲 45 分钟，缓存可能已冷）'), `got: ${midMemMsg}`);
    assert.ok(!midMemMsg.includes('\n'));
    assert.ok(midMemMsg.includes('推荐：10 分钟内重发继续当前会话'));
    assert.ok(midMemMsg.includes(`或开新会话复制：「请先阅读 ${join(handoffsDir, '55555557.md')} 了解此前进展，然后继续处理当前任务。」`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Scenarios 2 & 3 (PostInvocation): skips intermediate tool loops, fires action-first notices after final reply, deduplicates per epoch/step, and respects softReminders=false & CLI guard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-soft-'));
  try {
    const convId = '66666666-6666-4666-8666-666666666666';
    const pluginDataDir = join(root, 'plugin_data');
    const handoffsDir = join(root, 'agy-handoffs');
    const now = Date.parse('2026-12-08T12:00:00Z');
    const warmAt = new Date(now - 5 * 60_000).toISOString();
    const nowIso = new Date(now).toISOString();

    // 0. Intermediate tool step (trailing GENERIC after tool-calling PLANNER_RESPONSE) -> PostInvocation must skip
    const transcriptPath = makeConversationFixture(root, convId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 255_000, output_tokens: 200, tool_calls: [{ name: 'read_file' }], content: '' },
      { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: nowIso, content: 'file content' },
    ]);
    assert.deepEqual(
      await evaluateHookEvent(
        { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'hi', invocationNum: 0 },
        { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );

    // 0b. Below 50% compaction budget on 1M model (e.g. 192K / 500K = 38%) -> must NOT fire early
    makeConversationFixture(root, convId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 187_000, output_tokens: 300, content: 'answer' },
    ]);
    assert.deepEqual(
      await evaluateHookEvent(
        { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'hi', invocationNum: 0 },
        { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );

    // 1. Final reply completes crossing 50% of 500K budget (260K / 500K = 52%) -> fires once with concise ratio copy
    makeConversationFixture(root, convId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 255_000, output_tokens: 200, tool_calls: [{ name: 'read_file' }], content: '' },
      { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: nowIso, content: 'file content' },
      { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 255_000, output_tokens: 300, content: 'final answer' },
    ]);

    const r1 = await evaluateHookEvent(
      { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'hi', invocationNum: 1 },
      { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
    );
    assert.equal(r1.terminationBehavior, undefined);
    const m1 = r1.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(m1.startsWith('[Cache Guard] 建议 /compact'), `expected concise action-first notice, got: ${m1}`);
    assert.ok(m1.includes('260K/500K · 52%'), `expected budget ratio in notice, got: ${m1}`);
    assert.ok(m1.includes('可直接新开会话'));

    // Same epoch still below 75% (300K / 500K = 60%) on next turn -> must NOT remind again
    makeConversationFixture(root, convId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 255_000, output_tokens: 300, content: 'final answer' },
      { step_index: 4, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nnext\n</USER_REQUEST>' },
      { step_index: 5, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 295_000, output_tokens: 100, content: 'ok' },
    ]);
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'next', invocationNum: 0 },
        { now: now + 60_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );

    // Same epoch crosses 75% (380K / 500K = 76%) AND user uploaded an image -> single merged notice
    makeConversationFixture(root, convId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      {
        step_index: 6,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: nowIso,
        media: [{ mime_type: 'image/png', uri: '/tmp/a.png' }],
        content: '<USER_REQUEST>\nlook\n</USER_REQUEST>',
      },
      { step_index: 7, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 8_000, cache_read_tokens: 372_000, output_tokens: 200, content: 'looked' },
    ]);
    const r3 = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'look', invocationNum: 0 },
      { now: now + 120_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
    );
    assert.equal(r3.terminationBehavior, undefined);
    assert.equal(r3.injectSteps?.length, 1);
    const m3 = r3.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(m3.startsWith('[Cache Guard] 上下文已达 380K/500K · 76%'), `expected urgent merged notice, got: ${m3}`);
    assert.ok(m3.includes('大幅缩减 Gemini 缓存保存时间'));
    assert.ok(m3.includes('建议尽快 /compact'));

    // Re-evaluating same user step does not repeat image notice
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'look', invocationNum: 0 },
        { now: now + 125_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );

    // Independent switches: enabled = false (cold intercept off) with softReminders = true still fires reminder
    const convIndep = '66666666-6666-4666-8666-666666666668';
    const indepTranscript = makeConversationFixture(root, convIndep, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, content: '<USER_REQUEST>\nclaude check\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'claude-sonnet-4-5', input_tokens: 5_000, cache_read_tokens: 75_000, output_tokens: 200, content: 'ok' },
    ]);
    // 200K model budget is ~143K -> 80K is ~56% (>= 50%), fires even when cold intercept is off
    const rIndep = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: convIndep, rootConversationId: convIndep, transcriptPath: indepTranscript, lastUserInput: 'claude check', invocationNum: 0 },
      {
        now: now + 150_000,
        pluginDataDir,
        handoffsDir,
        configFilePath: join(pluginDataDir, 'cache-guard.json'),
        configOverrides: { enabled: false, softReminders: true },
      },
    );
    const mIndep = rIndep.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(mIndep.startsWith('[Cache Guard] 建议 /compact'), `expected independent reminder on 200K model, got: ${mIndep}`);
    assert.ok(mIndep.includes('80K/143K · 56%'), `expected 200K model budget ratio, got: ${mIndep}`);

    // softReminders = false skips soft reminders
    const convOff = '66666666-6666-4666-8666-666666666667';
    const offTranscript = makeConversationFixture(root, convOff, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, media: [{ mime_type: 'image/png' }], content: '<USER_REQUEST>\nlook\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 8_000, cache_read_tokens: 280_000, output_tokens: 200, content: 'ok' },
    ]);
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: convOff, rootConversationId: convOff, transcriptPath: offTranscript, lastUserInput: 'look', invocationNum: 0 },
        {
          now: now + 180_000,
          pluginDataDir,
          handoffsDir,
          configFilePath: join(pluginDataDir, 'cache-guard.json'),
          configOverrides: { softReminders: false },
        },
      ),
      {},
    );

    // Non-interactive CLI path skips soft reminders
    const cliConv = '77777777-7777-4777-8777-777777777777';
    const cliTranscript = makeConversationFixture(
      root,
      cliConv,
      [
        { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, media: [{ mime_type: 'image/png' }], content: '<USER_REQUEST>\nimg\n</USER_REQUEST>' },
        { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 265_000, output_tokens: 200, content: 'ok' },
      ],
      { cli: true },
    );
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: cliConv, rootConversationId: cliConv, transcriptPath: cliTranscript, lastUserInput: 'img', invocationNum: 0 },
        { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );

    // Prior image in epoch triggers once when context later crosses 120K
    const imgConv = '88888888-8888-4888-8888-888888888888';
    const imgTranscript = makeConversationFixture(root, imgConv, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, media: [{ mime_type: 'image/png' }], content: '<USER_REQUEST>\nimg\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: warmAt, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 40_000, output_tokens: 200, content: 'ok' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nfollow up\n</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 125_000, output_tokens: 200, content: 'done' },
    ]);
    const rImg1 = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: imgConv, rootConversationId: imgConv, transcriptPath: imgTranscript, lastUserInput: 'follow up', invocationNum: 0 },
      { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
    );
    const imgMsg = rImg1.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(imgMsg.startsWith('[Cache Guard] 建议 /compact'));
    assert.ok(imgMsg.includes('130K/500K · 26%'));
    assert.ok(imgMsg.includes('历史含图会大幅缩减 Gemini 缓存保存时间'));
    // Second turn in same epoch does not repeat
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: imgConv, rootConversationId: imgConv, transcriptPath: imgTranscript, lastUserInput: 'follow up 2', invocationNum: 0 },
        { now: now + 60_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );

    // Low-context Gemini image upload emits plain-language Gemini cache TTL reminder
    const lowImgConv = '88888888-8888-4888-8888-888888888881';
    const lowImgTranscript = makeConversationFixture(root, lowImgConv, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: warmAt,
        media: [{ mime_type: 'image/png' }, { mime_type: 'image/png' }],
        content: '<USER_REQUEST>\nlook\n</USER_REQUEST>',
      },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 4_000, cache_read_tokens: 60_000, output_tokens: 200, content: 'ok' },
    ]);
    const rLowImg = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: lowImgConv, rootConversationId: lowImgConv, transcriptPath: lowImgTranscript, lastUserInput: 'look', invocationNum: 0 },
      { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
    );
    const lowImgMsg = rLowImg.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.equal(
      lowImgMsg,
      '[Cache Guard] 含图会大幅缩减 Gemini 缓存保存时间，图片用完建议 /compact（本轮 2 张，当前 64K/500K · 13%）',
    );

    // Non-Gemini model (Claude) uploading images must NOT fire Gemini image reminder; switching to Gemini later still catches prior image at >=120K
    const claudeImgConv = '88888888-8888-4888-8888-888888888882';
    const claudeImgTranscript = makeConversationFixture(root, claudeImgConv, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, media: [{ mime_type: 'image/png' }], content: '<USER_REQUEST>\nimg\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'claude-sonnet-4-5', input_tokens: 4_000, cache_read_tokens: 60_000, output_tokens: 200, content: 'ok' },
    ]);
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: claudeImgConv, rootConversationId: claudeImgConv, transcriptPath: claudeImgTranscript, lastUserInput: 'img', invocationNum: 0 },
        { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );
    // Later turn switched to Gemini at 130K -> catches prior image from same epoch
    makeConversationFixture(root, claudeImgConv, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, media: [{ mime_type: 'image/png' }], content: '<USER_REQUEST>\nimg\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: warmAt, model: 'claude-sonnet-4-5', input_tokens: 4_000, cache_read_tokens: 60_000, output_tokens: 200, content: 'ok' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nswitch\n</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 125_000, output_tokens: 200, content: 'done' },
    ]);
    const rSwitch = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: claudeImgConv, rootConversationId: claudeImgConv, transcriptPath: claudeImgTranscript, lastUserInput: 'switch', invocationNum: 0 },
      { now: now + 60_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
    );
    assert.ok((rSwitch.injectSteps?.[0]?.errorMessage?.userMessage || '').includes('历史含图会大幅缩减 Gemini 缓存保存时间'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Review regressions: symlink handoff dir guard, GC safety, claude-mem host/ID matching, straddling checkpoint, BOM, pendingPass expiry, mediaEpoch when enabled=false, and legacy hotNotifiedThresholds migration', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-reg-'));
  try {
    const pluginDataDir = join(root, 'plugin_data');
    const guardRootDir = join(pluginDataDir, 'cache-guard');
    const handoffsDir = join(root, 'handoffs');
    const now = Date.parse('2026-12-08T12:00:00Z');

    // 1. Symlink handoffsDir must be rejected
    const realTarget = join(root, 'real-target');
    mkdirSync(realTarget, { recursive: true });
    const symlinkDir = join(root, 'symlink-handoffs');
    symlinkSync(realTarget, symlinkDir);
    assert.equal(ensureSecureHandoffsDir(symlinkDir), null);
    assert.equal(ensureSecureHandoffsDir(handoffsDir), handoffsDir);
    assert.equal(statSync(handoffsDir).mode & 0o777, 0o700);

    // 2. GC prunes >14d files, keeps fresh files, and ignores symlinks
    const staleFile = join(handoffsDir, 'old12345.md');
    const freshFile = join(handoffsDir, 'new12345.md');
    const symInside = join(handoffsDir, 'sym12345.md');
    const outsideVictim = join(root, 'victim.txt');
    writeFileSync(staleFile, 'old');
    writeFileSync(freshFile, 'fresh');
    writeFileSync(outsideVictim, 'keep');
    symlinkSync(outsideVictim, symInside);
    const twentyDaysAgo = new Date(now - 20 * 24 * 60 * 60_000);
    utimesSync(staleFile, twentyDaysAgo, twentyDaysAgo);
    utimesSync(outsideVictim, twentyDaysAgo, twentyDaysAgo);
    maybePruneGuardDir(guardRootDir, now, 14 * 24 * 60 * 60_000, 24 * 60 * 60_000, handoffsDir);
    assert.equal(existsSync(staleFile), false);
    assert.equal(existsSync(freshFile), true);
    assert.equal(existsSync(outsideVictim), true);

    // 3. readClaudeMemEndpoint rejects non-loopback hosts and formats IPv6 ::1 cleanly; session filter checks both ID fields
    const nonLoopSettings = join(root, 'non-loop.json');
    writeFileSync(nonLoopSettings, JSON.stringify({ CLAUDE_MEM_WORKER_HOST: 'evil.example.com', CLAUDE_MEM_WORKER_PORT: 37777 }));
    assert.deepEqual(readClaudeMemEndpoint(nonLoopSettings), { host: '127.0.0.1', port: 37777 });

    const ipv6Settings = join(root, 'ipv6.json');
    writeFileSync(ipv6Settings, JSON.stringify({ CLAUDE_MEM_WORKER_HOST: '::1', CLAUDE_MEM_WORKER_PORT: 38888 }));
    assert.deepEqual(readClaudeMemEndpoint(ipv6Settings), { host: '::1', port: 38888 });
    const convDual = '99999999-9999-4999-8999-999999999999';
    const seenIpv6: string[] = [];
    const dualData = await fetchClaudeMemSessionData(convDual, { host: '::1', port: 38888 }, 1000, async (input) => {
      const url = String(input);
      seenIpv6.push(url);
      if (url.includes('/api/summaries')) {
        return new Response(
          JSON.stringify({
            items: [{ id: 1, session_id: 'internal-mem-id', content_session_id: convDual, request: 'matched via content_session_id' }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    });
    assert.ok(seenIpv6.every((u) => u.startsWith('http://[::1]:38888/')));
    assert.equal(dualData?.summaries.length, 1);

    // 4. tailReader: CHECKPOINT straddling 256KB boundary is still discovered (no blind spot) + UTF-8 BOM at offset 0
    const convStraddle = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const logsDir = join(root, '.gemini', 'antigravity', 'brain', convStraddle, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const fullPath = join(logsDir, 'transcript_full.jsonl');
    const fillerLine = JSON.stringify({
      step_index: 50,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: '2026-12-08T10:05:00Z',
      content: 'y'.repeat(16_000),
    });
    const endPlanner = JSON.stringify({
      step_index: 70,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: '2026-12-08T11:00:00Z',
      model: 'gemini-3-pro',
      input_tokens: 10_000,
      cache_read_tokens: 60_000,
      output_tokens: 100,
      content: 'ok',
    });
    const endUser = JSON.stringify({
      step_index: 71,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      status: 'DONE',
      created_at: '2026-12-08T11:59:00Z',
      content: '<USER_REQUEST>\nhi\n</USER_REQUEST>',
    });
    // Place cpLine so that `tailStartOffset = st.size - 262144` falls right inside cpLine before `"CHECKPOINT"`
    const tailBody = `${Array.from({ length: 16 }, () => fillerLine).join('\n')}\n${endPlanner}\n${endUser}\n`;
    const tailBodyBytes = Buffer.byteLength(tailBody, 'utf-8');
    // Pad prefix so tailStartOffset cuts into the start of cpLine before its `"CHECKPOINT"` token
    const padNeed = Math.max(0, 262_144 - tailBodyBytes);
    const prefix = ' '.repeat(Math.max(10, 4096)) + '\n';
    const adjustedCp = JSON.stringify({
      step_index: 42,
      pad: 'p'.repeat(Math.max(0, padNeed > 20 ? 12 : 0)),
      type: 'CHECKPOINT',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: '2026-12-08T10:00:00Z',
      output_tokens: 3000,
      content: 'x'.repeat(200),
    });
    // Guarantee `tailStartOffset` lands strictly inside `adjustedCp` BEFORE `"CHECKPOINT"`
    const cpStart = Buffer.byteLength(prefix, 'utf-8');
    const afterCpBytes = Buffer.byteLength(`\n${tailBody}`, 'utf-8');
    const cpBuf = Buffer.from(adjustedCp, 'utf-8');
    const needleIdx = cpBuf.indexOf('"CHECKPOINT"');
    assert.ok(needleIdx > 4, 'fixture CHECKPOINT needle must sit past line start');
    const cutInsideCp = Math.floor(needleIdx / 2);
    const desiredAfterCp = 262_144 - (cpBuf.length - cutInsideCp);
    const padNeedForExact = desiredAfterCp - afterCpBytes;
    assert.ok(padNeedForExact > 100, 'fixture must need filler bytes after CHECKPOINT');
    const padShell = JSON.stringify({ step_index: 69, type: 'GENERIC', status: 'DONE', content: '' }) + '\n';
    const zCount = Math.max(0, padNeedForExact - Buffer.byteLength(padShell, 'utf-8'));
    const padFiller = JSON.stringify({ step_index: 69, type: 'GENERIC', status: 'DONE', content: 'z'.repeat(zCount) }) + '\n';
    const fullContent = `${prefix}${adjustedCp}\n${padFiller}${tailBody}`;
    const fullBytes = Buffer.byteLength(fullContent, 'utf-8');
    const tailStartOffset = fullBytes - 262_144;
    assert.ok(
      tailStartOffset > cpStart && tailStartOffset < cpStart + needleIdx,
      `tailStartOffset (${tailStartOffset}) must cut inside CHECKPOINT line (${cpStart}..${cpStart + needleIdx}) before "CHECKPOINT"`,
    );
    writeFileSync(fullPath, fullContent, 'utf-8');
    const straddleTail = readTranscriptTail(join(logsDir, 'transcript.jsonl'));
    assert.equal(straddleTail?.epochId, 42, 'CHECKPOINT straddling tailStartOffset must still be found');

    // UTF-8 BOM on step 0 does not break single-step transcript parsing
    const bomConv = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const bomDir = join(root, '.gemini', 'antigravity', 'brain', bomConv, '.system_generated', 'logs');
    mkdirSync(bomDir, { recursive: true });
    writeFileSync(
      join(bomDir, 'transcript_full.jsonl'),
      '\uFEFF' + JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-12-08T12:00:00Z', content: '<USER_REQUEST>\nbom\n</USER_REQUEST>' }) + '\n',
      'utf-8',
    );
    const bomTail = readTranscriptTail(join(bomDir, 'transcript.jsonl'));
    assert.equal(bomTail?.isNewUserTurn, true);

    // 5. PreInvocation still records mediaEpoch when enabled=false & softReminders=true; pendingPass expires after 10m
    const mediaConv = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const oldAt = new Date(now - 50 * 60_000).toISOString();
    const nowIso = new Date(now).toISOString();
    const mediaTranscript = makeConversationFixture(root, mediaConv, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: oldAt, content: '<USER_REQUEST>\ninit\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: oldAt, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 200_000, output_tokens: 100, content: 'ok' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, media: [{ mime_type: 'image/png' }], content: '<USER_REQUEST>\nimg\n</USER_REQUEST>' },
    ]);
    await evaluatePreInvocation(
      { conversationId: mediaConv, rootConversationId: mediaConv, transcriptPath: mediaTranscript, lastUserInput: 'img', invocationNum: 0 },
      { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { enabled: false, softReminders: true } },
    );
    assert.equal(loadSessionState(guardRootDir, mediaConv, now).mediaEpoch, 0);

    // pendingPass > 10m expires and blocks again
    const expConv = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const expTranscript = makeConversationFixture(root, expConv, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: oldAt, content: '<USER_REQUEST>\ninit\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: oldAt, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 200_000, output_tokens: 100, content: 'ok' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\ngo\n</USER_REQUEST>' },
    ]);
    const expBlock1 = await evaluatePreInvocation(
      { conversationId: expConv, rootConversationId: expConv, transcriptPath: expTranscript, lastUserInput: 'go', invocationNum: 0 },
      { now, pluginDataDir, handoffsDir, claudeMemSettingsPath: join(root, 'none.json'), configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { enabled: true } },
    );
    assert.equal(expBlock1.terminationBehavior, 'terminate');
    const expBlock2 = await evaluatePreInvocation(
      { conversationId: expConv, rootConversationId: expConv, transcriptPath: expTranscript, lastUserInput: 'go', invocationNum: 0 },
      { now: now + 11 * 60_000, pluginDataDir, handoffsDir, claudeMemSettingsPath: join(root, 'none.json'), configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { enabled: true } },
    );
    assert.equal(expBlock2.terminationBehavior, 'terminate', 'pass ticket must expire after 10m');

    // 6. Legacy token-value hotNotifiedThresholds ([180000, 280000]) migrates to ratio keys without re-firing 50%
    const legConv = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const legTranscript = makeConversationFixture(root, legConv, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 270_000, output_tokens: 100, content: 'ok' },
    ]);
    saveSessionState(
      guardRootDir,
      legConv,
      { version: 1, updatedAt: now, hotNotifiedEpoch: 0, hotNotifiedThresholds: [180_000, 280_000] },
      now,
      14 * 24 * 60 * 60_000,
      24 * 60 * 60_000,
      handoffsDir,
    );
    const legRes = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: legConv, rootConversationId: legConv, transcriptPath: legTranscript, lastUserInput: 'hi', invocationNum: 0 },
      { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
    );
    assert.deepEqual(legRes, {}, 'legacy 280K >= 50% of 500K must not re-fire 50% reminder');
    assert.deepEqual(loadSessionState(guardRootDir, legConv, now).hotNotifiedThresholds, [50]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Scenario 2 cadence: repeats every 4 turns in [50%, 75%), fires every turn at >=75% (idempotent per step), resets on /compact and warn-band Gemini image notice', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-cadence-'));
  try {
    const convId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const pluginDataDir = join(root, 'plugin_data');
    const handoffsDir = join(root, 'agy-handoffs');
    const now = Date.parse('2026-12-08T14:00:00Z');
    const nowIso = new Date(now).toISOString();
    const rows: Array<Record<string, unknown>> = [];

    const runTurn = async (
      stepBase: number,
      promptTokens: number,
      opts: { model?: string; media?: Array<Record<string, unknown>>; turnOffsetMin?: number } = {},
    ) => {
      const model = opts.model || 'gemini-3-pro';
      const userRow: Record<string, unknown> = {
        step_index: stepBase,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: nowIso,
        content: `<USER_REQUEST>\nturn ${stepBase}\n</USER_REQUEST>`,
      };
      if (opts.media) userRow.media = opts.media;
      rows.push(userRow, {
        step_index: stepBase + 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: nowIso,
        model,
        input_tokens: 5_000,
        cache_read_tokens: promptTokens - 5_000,
        output_tokens: 150,
        content: `reply ${stepBase}`,
      });
      const transcriptPath = makeConversationFixture(root, convId, rows);
      return evaluatePostInvocation(
        {
          hookEventName: 'PostInvocation',
          conversationId: convId,
          rootConversationId: convId,
          transcriptPath,
          lastUserInput: `turn ${stepBase}`,
          invocationNum: 0,
        },
        {
          now: now + (opts.turnOffsetMin ?? stepBase) * 60_000,
          pluginDataDir,
          handoffsDir,
          configFilePath: join(pluginDataDir, 'cache-guard.json'),
        },
      );
    };

    // Turn 1: crosses 50% (260K / 500K = 52%) -> fires warn
    const t1 = await runTurn(0, 260_000);
    assert.ok((t1.injectSteps?.[0]?.errorMessage?.userMessage || '').startsWith('[Cache Guard] 建议 /compact（上下文已达 260K/500K · 52%）'));

    // Re-evaluating same step must be idempotent and NOT advance the 4-turn counter
    const transcriptPath = join(root, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'turn 0', invocationNum: 0 },
        { now: now + 10_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );

    // Turns 2, 3, 4 stay in [50%, 75%) -> quiet (counts 1, 2, 3)
    assert.deepEqual(await runTurn(2, 275_000), {});
    assert.deepEqual(await runTurn(4, 290_000), {});
    assert.deepEqual(await runTurn(6, 310_000), {});

    // Turn 5 (4th turn after last notice) -> repeats warn
    const t5 = await runTurn(8, 325_000);
    assert.ok((t5.injectSteps?.[0]?.errorMessage?.userMessage || '').startsWith('[Cache Guard] 建议 /compact（上下文已达 325K/500K · 65%）'));

    // Turn 6 -> quiet again after counter reset
    assert.deepEqual(await runTurn(10, 340_000), {});

    // Turn 7 crosses 75% (380K / 500K = 76%) -> urgent
    const t7 = await runTurn(12, 380_000);
    assert.equal(
      t7.injectSteps?.[0]?.errorMessage?.userMessage,
      '[Cache Guard] 上下文已达 380K/500K · 76%，建议尽快 /compact 或新开会话',
    );

    // Same step replay at >=75% must stay idempotent
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'turn 12', invocationNum: 0 },
        { now: now + 12 * 60_000 + 5_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );

    // Turns 8 & 9 stay >=75% -> fire urgent on EVERY new turn
    const t8 = await runTurn(14, 390_000);
    assert.equal(
      t8.injectSteps?.[0]?.errorMessage?.userMessage,
      '[Cache Guard] 上下文已达 390K/500K · 78%，建议尽快 /compact 或新开会话',
    );
    const t9 = await runTurn(16, 420_000);
    assert.equal(
      t9.injectSteps?.[0]?.errorMessage?.userMessage,
      '[Cache Guard] 上下文已达 420K/500K · 84%，建议尽快 /compact 或新开会话',
    );

    // Successful /compact starts a new epoch -> resets cadence and thresholds
    rows.push({
      step_index: 18,
      type: 'CHECKPOINT',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: nowIso,
      output_tokens: 4_000,
      content: 'compacted summary',
    });
    assert.deepEqual(await runTurn(20, 150_000), {});
    const postCpWarn = await runTurn(22, 260_000);
    assert.ok((postCpWarn.injectSteps?.[0]?.errorMessage?.userMessage || '').startsWith('[Cache Guard] 建议 /compact（上下文已达 260K/500K · 52%）'));
    assert.deepEqual(await runTurn(24, 270_000), {});

    // Gemini image notice emitted mid-warn-band resets the 4-turn periodic timer
    const imgResetConv = 'ffffffff-ffff-4fff-8fff-ffffffffff01';
    const imgRows: Array<Record<string, unknown>> = [];
    const runImgTurn = async (stepBase: number, promptTokens: number, withImg = false) => {
      const userRow: Record<string, unknown> = {
        step_index: stepBase,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: nowIso,
        content: `<USER_REQUEST>\nstep ${stepBase}\n</USER_REQUEST>`,
      };
      if (withImg) userRow.media = [{ mime_type: 'image/png', uri: '/tmp/shot.png' }];
      imgRows.push(userRow, {
        step_index: stepBase + 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: nowIso,
        model: 'gemini-3-pro',
        input_tokens: 5_000,
        cache_read_tokens: promptTokens - 5_000,
        output_tokens: 100,
        content: 'ok',
      });
      const tp = makeConversationFixture(root, imgResetConv, imgRows);
      return evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: imgResetConv, rootConversationId: imgResetConv, transcriptPath: tp, lastUserInput: `step ${stepBase}`, invocationNum: 0 },
        { now: now + stepBase * 60_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      );
    };

    assert.ok((await runImgTurn(0, 260_000)).injectSteps?.length === 1); // initial 50% warn
    assert.deepEqual(await runImgTurn(2, 275_000), {}); // quiet #1
    const midImg = await runImgTurn(4, 290_000, true); // Gemini image notice resets warn counter to 0
    assert.ok((midImg.injectSteps?.[0]?.errorMessage?.userMessage || '').includes('含图会大幅缩减 Gemini 缓存保存时间'));
    assert.deepEqual(await runImgTurn(6, 300_000), {}); // quiet #1 after image
    assert.deepEqual(await runImgTurn(8, 310_000), {}); // quiet #2 after image
    assert.deepEqual(await runImgTurn(10, 320_000), {}); // quiet #3 after image
    const after4 = await runImgTurn(12, 330_000); // 4th turn after image -> fires periodic warn
    assert.ok((after4.injectSteps?.[0]?.errorMessage?.userMessage || '').startsWith('[Cache Guard] 建议 /compact（上下文已达 330K/500K · 66%）'));

    // Switching from a 200K model (>=50%) to a 1M model (<50%) clears stale hot state so first 50% crossing on 1M fires immediately
    const switchConv = 'ffffffff-ffff-4fff-8fff-ffffffffff02';
    const swRows: Array<Record<string, unknown>> = [];
    const runSwitchTurn = async (stepBase: number, model: string, promptTokens: number) => {
      swRows.push(
        { step_index: stepBase, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: `<USER_REQUEST>\ns ${stepBase}\n</USER_REQUEST>` },
        { step_index: stepBase + 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model, input_tokens: 5_000, cache_read_tokens: promptTokens - 5_000, output_tokens: 100, content: 'ok' },
      );
      const tp = makeConversationFixture(root, switchConv, swRows);
      return evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: switchConv, rootConversationId: switchConv, transcriptPath: tp, lastUserInput: `s ${stepBase}`, invocationNum: 0 },
        { now: now + stepBase * 60_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      );
    };
    assert.ok((await runSwitchTurn(0, 'claude-sonnet-4-5', 80_000)).injectSteps?.length === 1); // 80K / 143K = 56% -> warn
    assert.deepEqual(await runSwitchTurn(2, 'gemini-3-pro', 90_000), {}); // 90K / 500K = 18% -> clears stale hot state
    const first50On1M = await runSwitchTurn(4, 'gemini-3-pro', 260_000); // 260K / 500K = 52% -> fires immediately
    assert.ok((first50On1M.injectSteps?.[0]?.errorMessage?.userMessage || '').startsWith('[Cache Guard] 建议 /compact（上下文已达 260K/500K · 52%）'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('PostInvocation handles mid-turn CHECKPOINT, non-explicit USER_INPUT boundary, reactive SYSTEM_MESSAGE wakeup, and failed CHECKPOINT', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cg-post-edge-'));
  const pluginDataDir = join(root, 'plugin_data', 'agy-context');
  const handoffsDir = join(root, 'handoffs');
  mkdirSync(pluginDataDir, { recursive: true });
  writeFileSync(
    join(pluginDataDir, 'cache-guard.json'),
    JSON.stringify({ version: 1, enabled: false, coldIdleMinutes: 30, softReminders: true }),
  );
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  const nowIso = new Date(now).toISOString();

  try {
    // 1. Mid-turn auto-compaction (CHECKPOINT) still emits PostInvocation urgent reminder and does not re-fire pre-checkpoint media
    const midCpConv = '1111aaaa-2222-4333-8444-555555555501';
    const midCpPath = makeConversationFixture(root, midCpConv, [
      {
        step_index: 10,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: nowIso,
        media: [{ mime_type: 'image/png', uri: '/tmp/pre-compact.png' }],
        content: '<USER_REQUEST>\nlong task\n</USER_REQUEST>',
      },
      {
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: nowIso,
        model: 'gemini-3-pro',
        input_tokens: 5_000,
        cache_read_tokens: 490_000,
        output_tokens: 200,
        tool_calls: [{ name: 'run_command', args: {} }],
        content: '',
      },
      {
        step_index: 13,
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: nowIso,
        output_tokens: 3_000,
        content: 'mid-turn auto compact summary',
      },
      {
        step_index: 36,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: nowIso,
        model: 'gemini-3-pro',
        input_tokens: 10_000,
        cache_read_tokens: 370_000,
        output_tokens: 300,
        content: 'all done after mid-turn compaction',
      },
    ]);
    const midCpTail = readTranscriptTail(midCpPath);
    assert.equal(midCpTail?.isFinalReplyTurn, true);
    assert.equal(midCpTail?.postCompactPending, false);
    assert.equal(midCpTail?.epochId, 13);
    assert.equal(midCpTail?.currentUserMediaCount, 0);

    const midCpOut = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: midCpConv, rootConversationId: midCpConv, transcriptPath: midCpPath, lastUserInput: 'long task', invocationNum: 0 },
      { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
    );
    const midCpMsg = midCpOut.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.equal(midCpMsg, '[Cache Guard] 上下文已达 380K/500K · 76%，建议尽快 /compact 或新开会话');
    // Same-step replay stays idempotent
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: midCpConv, rootConversationId: midCpConv, transcriptPath: midCpPath, lastUserInput: 'long task', invocationNum: 0 },
        { now: now + 5_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );

    // 2. Failed CHECKPOINT must be ignored and must not split epoch
    const errCpConv = '1111aaaa-2222-4333-8444-555555555502';
    const errCpPath = makeConversationFixture(root, errCpConv, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 1, type: 'CHECKPOINT', source: 'SYSTEM', status: 'ERROR', error: 'timeout', created_at: nowIso, content: '' },
      { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 260_000, output_tokens: 100, content: 'ok' },
    ]);
    const errCpTail = readTranscriptTail(errCpPath);
    assert.equal(errCpTail?.epochId, 0);
    assert.equal(errCpTail?.isFinalReplyTurn, true);

    // 3. Non-explicit USER_INPUT must not bridge PostInvocation back to an older explicit turn or steal its media
    const nonExpConv = '1111aaaa-2222-4333-8444-555555555503';
    const nonExpPath = makeConversationFixture(root, nonExpConv, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, media: [{ mime_type: 'image/png', uri: '/tmp/old.png' }], content: '<USER_REQUEST>\nfirst\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 100_000, output_tokens: 100, content: 'reply 1' },
      { step_index: 2, type: 'USER_INPUT', source: 'SYSTEM', status: 'DONE', created_at: nowIso, content: 'auto-injected non-explicit input' },
      { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 390_000, output_tokens: 100, content: 'reply 2' },
    ]);
    const nonExpTail = readTranscriptTail(nonExpPath);
    assert.equal(nonExpTail?.isFinalReplyTurn, false);
    assert.equal(nonExpTail?.currentUserMediaCount, 0);
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: nonExpConv, rootConversationId: nonExpConv, transcriptPath: nonExpPath, lastUserInput: '', invocationNum: 0 },
        { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      ),
      {},
    );

    // 4. Reactive SYSTEM_MESSAGE wakeup reply after an earlier completed turn emits urgent reminder without re-attributing earlier media
    const wakeConv = '1111aaaa-2222-4333-8444-555555555504';
    const wakeRows: Array<Record<string, unknown>> = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, media: [{ mime_type: 'image/png', uri: '/tmp/a.png' }], content: '<USER_REQUEST>\nstart subagent\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 255_000, output_tokens: 100, content: 'launched subagent' },
    ];
    let wakePath = makeConversationFixture(root, wakeConv, wakeRows);
    const wakeFirst = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: wakeConv, rootConversationId: wakeConv, transcriptPath: wakePath, lastUserInput: 'start subagent', invocationNum: 0 },
      { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
    );
    const wakeFirstMsg = wakeFirst.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(wakeFirstMsg.includes('52%'), 'initial turn should warn at 52%');
    assert.ok(wakeFirstMsg.includes('含图会大幅缩减 Gemini 缓存保存时间'), 'initial turn should note image upload');

    wakeRows.push(
      { step_index: 2, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: nowIso, content: '[Message] sender=subagent done' },
      { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 340_000, output_tokens: 100, tool_calls: [{ name: 'read_file', args: {} }], content: '' },
      { step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 390_000, output_tokens: 150, content: 'subagent summary ready' },
    );
    wakePath = makeConversationFixture(root, wakeConv, wakeRows);
    const wakeTail = readTranscriptTail(wakePath);
    assert.equal(wakeTail?.isFinalReplyTurn, true);
    assert.equal(wakeTail?.currentUserMediaCount, 0, 'reactive wakeup must not re-attribute earlier turn media');
    assert.equal(wakeTail?.priorMediaInWindow, true);
    const wakeSecond = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: wakeConv, rootConversationId: wakeConv, transcriptPath: wakePath, lastUserInput: 'start subagent', invocationNum: 0 },
      { now: now + 30_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
    );
    assert.equal(
      wakeSecond.injectSteps?.[0]?.errorMessage?.userMessage,
      '[Cache Guard] 上下文已达 395K/500K · 79%，建议尽快 /compact 或新开会话',
    );

    // 5. At 54% tier, 4 reactive subagent SYSTEM_MESSAGE wakeups on the SAME explicit user turn must NOT consume repeat-turn interval
    const repeatConv = '1111aaaa-2222-4333-8444-555555555505';
    const repeatRows: Array<Record<string, unknown>> = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\ndelegate work\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 260_000, output_tokens: 100, content: 'dispatched' },
    ];
    let repeatPath = makeConversationFixture(root, repeatConv, repeatRows);
    const firstWarn = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: repeatConv, rootConversationId: repeatConv, transcriptPath: repeatPath, lastUserInput: 'delegate work', invocationNum: 0 },
      { now, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
    );
    assert.ok(firstWarn.injectSteps?.[0]?.errorMessage?.userMessage?.includes('54%'), 'first 54% explicit turn should warn');

    let nextIdx = 2;
    for (let w = 1; w <= 4; w++) {
      repeatRows.push(
        { step_index: nextIdx++, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: nowIso, content: `[Message] subagent ${w} finished` },
        { step_index: nextIdx++, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 260_000, output_tokens: 100, content: `noted subagent ${w}` },
      );
      repeatPath = makeConversationFixture(root, repeatConv, repeatRows);
      const res = await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: repeatConv, rootConversationId: repeatConv, transcriptPath: repeatPath, lastUserInput: 'delegate work', invocationNum: 0 },
        { now: now + w * 10_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      );
      assert.deepEqual(res, {}, `reactive wakeup #${w} on same explicit user turn must stay silent`);
    }

    // 4 genuinely new explicit user turns at 54% -> silent on turns 1..3, warns on turn 4
    for (let u = 1; u <= 4; u++) {
      repeatRows.push(
        { step_index: nextIdx++, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: `<USER_REQUEST>\nexplicit turn ${u}\n</USER_REQUEST>` },
        { step_index: nextIdx++, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 260_000, output_tokens: 100, content: `reply ${u}` },
      );
      repeatPath = makeConversationFixture(root, repeatConv, repeatRows);
      const res = await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: repeatConv, rootConversationId: repeatConv, transcriptPath: repeatPath, lastUserInput: `explicit turn ${u}`, invocationNum: 0 },
        { now: now + 60_000 + u * 10_000, pluginDataDir, handoffsDir, configFilePath: join(pluginDataDir, 'cache-guard.json') },
      );
      if (u < 4) {
        assert.deepEqual(res, {}, `explicit user turn #${u} before repeat interval must stay silent`);
      } else {
        assert.ok(res.injectSteps?.[0]?.errorMessage?.userMessage?.includes('54%'), '4th explicit user turn must re-warn');
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cacheGuardConfig detects external disk edits and propagates write failures without mutating cached state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cg-cfg-sync-'));
  const prevData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = root;
  resetCacheGuardSettingsForTests();

  try {
    const cfgPath = join(root, 'cache-guard.json');
    await updateCacheGuardSettings({ enabled: true, coldIdleMinutes: 25, softReminders: true });
    assert.deepEqual(getCacheGuardSettings(), { enabled: true, coldIdleMinutes: 25, softReminders: true });

    // Same-size pretty-printed atomic rename (e.g. another sidecar window saving 25 -> 15) must invalidate cache via inode/ctimeNs
    const extTmp = join(root, 'cache-guard.json.ext.tmp');
    writeFileSync(
      extTmp,
      JSON.stringify({ version: 1, enabled: true, coldIdleMinutes: 15, softReminders: true }, null, 2),
      'utf-8',
    );
    renameSync(extTmp, cfgPath);
    assert.deepEqual(getCacheGuardSettings(), { enabled: true, coldIdleMinutes: 15, softReminders: true });

    // Partial update merges onto latest disk state rather than clobbering coldIdleMinutes back to 25
    const merged = await updateCacheGuardSettings({ softReminders: false });
    assert.deepEqual(merged, { enabled: true, coldIdleMinutes: 15, softReminders: false });

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      // Read-only parent dir leaves cfgPath untouched on disk while writeFile(tmp) fails with EACCES
      chmodSync(root, 0o500);
      try {
        await assert.rejects(() => updateCacheGuardSettings({ enabled: false }), 'read-only dir write must reject');
        assert.deepEqual(
          getCacheGuardSettings(),
          { enabled: true, coldIdleMinutes: 15, softReminders: false },
          'failed write must not mutate in-memory cache while cfgPath is unchanged',
        );
      } finally {
        chmodSync(root, 0o700);
      }
    }

    // Queue recovers cleanly after a rejected write (also covers EISDIR target conflict)
    rmSync(cfgPath, { force: true });
    mkdirSync(cfgPath);
    await assert.rejects(() => updateCacheGuardSettings({ enabled: false }), 'directory conflict must reject');
    rmSync(cfgPath, { recursive: true, force: true });
    writeFileSync(cfgPath, JSON.stringify({ version: 1, enabled: true, coldIdleMinutes: 15, softReminders: false }, null, 2), 'utf-8');
    const recovered = await updateCacheGuardSettings({ enabled: false });
    assert.deepEqual(recovered, { enabled: false, coldIdleMinutes: 15, softReminders: false });
  } finally {
    try {
      chmodSync(root, 0o700);
    } catch {
      // ignore
    }
    await flushCacheGuardSettingsForTests();
    resetCacheGuardSettingsForTests();
    if (prevData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Cache Guard fails open when state ticket write fails and preserves long pending user requests in handoff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cg-failopen-'));
  try {
    const convId = '99991111-1111-4111-8111-111111111111';
    const now = Date.parse('2026-12-09T12:00:00Z');
    const coldAt = new Date(now - 35 * 60_000).toISOString();
    const transcriptPath = makeConversationFixture(root, convId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: coldAt, content: 'start' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: coldAt,
        model: 'gemini-3-pro',
        input_tokens: 10_000,
        cache_read_tokens: 180_000,
        output_tokens: 300,
        content: 'done',
      },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: new Date(now).toISOString(), content: 'continue' },
    ]);

    // #27: Occupy pluginDataDir with a regular file so saveSessionState fails deterministically -> must fail open
    const blockedStatePath = join(root, 'blocked-as-file');
    writeFileSync(blockedStatePath, 'not-a-directory');
    const resFailOpen = await evaluatePreInvocation(
      {
        hookEventName: 'PreInvocation',
        conversationId: convId,
        rootConversationId: convId,
        transcriptPath,
        lastUserInput: 'continue',
        invocationNum: 0,
      },
      {
        now,
        pluginDataDir: blockedStatePath,
        handoffsDir: join(root, 'handoffs'),
        configFilePath: join(root, 'missing-config.json'),
        configOverrides: { enabled: true },
      },
    );
    assert.deepEqual(resFailOpen, {}, 'cold-cache guard must fail open when pendingPass cannot be persisted');

    // #7 / #28: Long pending request (>8000 chars) + media re-attach hint are preserved in handoff
    const settingsPath = join(root, 'claude-mem-settings.json');
    writeFileSync(settingsPath, JSON.stringify({ CLAUDE_MEM_WORKER_HOST: '127.0.0.1', CLAUDE_MEM_WORKER_PORT: 37777 }));
    const tailMarker = 'FINAL_ACCEPTANCE_CRITERIA_BEYOND_8K';
    const longPrompt = `${'A'.repeat(8500)}\n验收条件: ${tailMarker}`;
    const mockMemFetch = (async () =>
      new Response(
        JSON.stringify({
          items: [{ content_session_id: convId, request: 'init task', completed: 'step 1' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    const handoff = await buildAndWriteHandoff({
      handoffsDir: join(root, 'handoffs-ok'),
      conversationId: convId,
      cwd: '/tmp/demo-repo',
      lastUserInput: longPrompt,
      mediaCount: 2,
      now,
      claudeMemTimeoutMs: 500,
      claudeMemSettingsPath: settingsPath,
      fetchImpl: mockMemFetch,
    });
    assert.equal(handoff.written, true);
    const md = readFileSync(handoff.filePath, 'utf-8');
    assert.ok(md.includes(tailMarker), 'handoff must retain full unexecuted prompt beyond 8000 chars');
    assert.ok(md.includes('附带 2 个图片/附件'), 'handoff must remind user to re-attach images/attachments');
    assert.ok(
      md.includes('> 注意：原消息附带 2 个图片/附件，复制到新会话时请重新添加。\n\nAAAA'),
      'attachment blockquote must be separated from pending request by a blank line',
    );

    // Pure-media prompt with empty text still emits pending request section with attachment notice
    const mediaOnlyHandoff = await buildAndWriteHandoff({
      handoffsDir: join(root, 'handoffs-media-only'),
      conversationId: convId,
      cwd: '/tmp/demo-repo',
      lastUserInput: '',
      mediaCount: 1,
      now,
      claudeMemTimeoutMs: 500,
      claudeMemSettingsPath: settingsPath,
      fetchImpl: mockMemFetch,
    });
    assert.equal(mediaOnlyHandoff.written, true);
    const mdMediaOnly = readFileSync(mediaOnlyHandoff.filePath, 'utf-8');
    assert.ok(mdMediaOnly.includes('## 本次待继续的新请求'));
    assert.ok(mdMediaOnly.includes('附带 1 个图片/附件'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Cache Guard deduplicates >=75% urgent reminders within the same explicit user turn across subagent wakeups', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cg-urgent-dedup-'));
  try {
    const convId = '99992222-2222-4222-8222-222222222222';
    const pluginDataDir = join(root, 'plugin-data');
    const handoffsDir = join(root, 'handoffs');
    const now = Date.parse('2026-12-09T12:00:00Z');
    const warmAt = new Date(now - 60_000).toISOString();
    const nowIso = new Date(now).toISOString();
    const depsBase = {
      pluginDataDir,
      handoffsDir,
      configFilePath: join(pluginDataDir, 'cache-guard.json'),
      configOverrides: { enabled: false, softReminders: true },
    };

    // Turn 1 starts at 54% (270K / 500K) -> fires warn, records userStep=0
    const rows: Array<Record<string, unknown>> = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: warmAt, content: '<USER_REQUEST>\ndispatch workers\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 265_000, output_tokens: 150, content: 'started workers' },
    ];
    const transcriptPath = makeConversationFixture(root, convId, rows);
    const rWarn = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'dispatch workers', invocationNum: 0 },
      { ...depsBase, now },
    );
    assert.ok(rWarn.injectSteps?.[0]?.errorMessage?.userMessage?.includes('54%'));

    // Same user turn receives subagent report and first crosses 75% (390K / 500K = 78%) -> fires urgent immediately
    rows.push(
      { step_index: 2, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: nowIso, content: '[Message] sender=sub1 done' },
      { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 385_000, output_tokens: 150, content: 'processed sub1' },
    );
    makeConversationFixture(root, convId, rows);
    const rUrgent1 = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'dispatch workers', invocationNum: 0 },
      { ...depsBase, now: now + 10_000 },
    );
    assert.ok(rUrgent1.injectSteps?.[0]?.errorMessage?.userMessage?.includes('78%'), 'first crossing of 75% in same turn must fire urgent');

    // Two more subagent wakeups in the SAME explicit user turn (79%, 80%) -> must NOT repeat urgent reminder
    rows.push(
      { step_index: 4, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: nowIso, content: '[Message] sender=sub2 done' },
      { step_index: 5, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 390_000, output_tokens: 150, content: 'processed sub2' },
    );
    makeConversationFixture(root, convId, rows);
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'dispatch workers', invocationNum: 0 },
        { ...depsBase, now: now + 20_000 },
      ),
      {},
      'mid-turn subagent wakeup #2 must not repeat urgent reminder',
    );

    rows.push(
      { step_index: 6, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', created_at: nowIso, content: '[Message] sender=sub3 done' },
      { step_index: 7, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 395_000, output_tokens: 150, content: 'processed sub3' },
    );
    makeConversationFixture(root, convId, rows);
    assert.deepEqual(
      await evaluatePostInvocation(
        { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'dispatch workers', invocationNum: 0 },
        { ...depsBase, now: now + 30_000 },
      ),
      {},
      'mid-turn subagent wakeup #3 must not repeat urgent reminder',
    );

    // Explicit user turn 2 at 81% (405K / 500K) -> fires urgent reminder once for the new turn
    rows.push(
      { step_index: 8, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nnext task\n</USER_REQUEST>' },
      { step_index: 9, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 400_000, output_tokens: 150, content: 'working on next' },
    );
    makeConversationFixture(root, convId, rows);
    const rUrgent2 = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'next task', invocationNum: 0 },
      { ...depsBase, now: now + 40_000 },
    );
    assert.ok(rUrgent2.injectSteps?.[0]?.errorMessage?.userMessage?.includes('81%'), 'new explicit user turn at >=75% must fire urgent again');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-6 (#13): top-level directory paths like "/tmp ..." do not bypass cold-cache interception as slash commands', async () => {
  assert.equal(isSlashCommand('/tmp 里的日志帮我看看'), false);
  assert.equal(isSlashCommand('/var log check'), false);
  assert.equal(isSlashCommand('/Users demo project'), false);
  assert.equal(isSlashCommand('/etc hosts check'), false);
  assert.equal(isSlashCommand('/tmp/spec.md read this'), false);
  assert.equal(isSlashCommand('/compact'), true);
  assert.equal(isSlashCommand('/compact keep decisions'), true);
  assert.equal(isSlashCommand('/plan'), true);
  assert.equal(isSlashCommand('/run build'), true);

  const root = mkdtempSync(join(tmpdir(), 'agy-cg-topdir-'));
  try {
    const convId = '99993333-3333-4333-8333-333333333333';
    const pluginDataDir = join(root, 'plugin-data');
    const handoffsDir = join(root, 'handoffs');
    const now = Date.parse('2026-12-09T12:00:00Z');
    const oldAt = new Date(now - 45 * 60_000).toISOString();
    const nowIso = new Date(now).toISOString();
    const transcriptPath = makeConversationFixture(root, convId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: oldAt, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: oldAt, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 200_000, output_tokens: 200, content: 'done' },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\n/tmp 里的日志帮我看看\n</USER_REQUEST>' },
    ]);
    const mockFetch: typeof fetch = async () => new Response(JSON.stringify({ items: [] }), { status: 200 });
    const deps = {
      now,
      pluginDataDir,
      handoffsDir,
      claudeMemSettingsPath: join(root, 'missing-claude-mem.json'),
      configFilePath: join(pluginDataDir, 'cache-guard.json'),
      configOverrides: { enabled: true, coldIdleMinutes: 30, softReminders: false },
      fetchImpl: mockFetch,
    };

    const blocked = await evaluatePreInvocation(
      { hookEventName: 'PreInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: '/tmp 里的日志帮我看看', invocationNum: 0 },
      deps,
    );
    assert.equal(blocked.terminationBehavior, 'terminate', 'message starting with /tmp must still trigger cold-cache block');

    const slashBypass = await evaluatePreInvocation(
      { hookEventName: 'PreInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: '/compact', invocationNum: 0 },
      deps,
    );
    assert.deepEqual(slashBypass, {}, 'genuine /compact command must still pass through');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-8 (#2): canceled or failed CHECKPOINT without error text does not reset Cache Guard context', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cg-canceled-cp-'));
  try {
    const now = Date.parse('2026-12-10T10:00:00Z');
    const oldAt = new Date(now - 60 * 60_000).toISOString();
    const cancelAt = new Date(now - 59 * 60_000).toISOString();
    const nowIso = new Date(now).toISOString();
    const mockFetch: typeof fetch = async () => new Response(JSON.stringify({ items: [] }), { status: 200 });

    for (const [idx, status] of ['CANCELED', 'CANCELLED', 'ABORTED', 'FAILED'].entries()) {
      const convId = `99998888-8888-4888-8888-00000000000${idx + 1}`;
      const pluginDataDir = join(root, `plugin-data-${idx}`);
      const handoffsDir = join(root, `handoffs-${idx}`);
      const transcriptPath = makeConversationFixture(root, convId, [
        { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: oldAt, content: '<USER_REQUEST>\nstart\n</USER_REQUEST>' },
        { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: oldAt, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 150_000, output_tokens: 300, content: 'reply' },
        { step_index: 2, type: 'CHECKPOINT', source: 'SYSTEM', status, created_at: cancelAt, content: '' },
        { step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\ncontinue work\n</USER_REQUEST>' },
      ]);

      const tail = readTranscriptTail(transcriptPath);
      assert.ok(tail);
      assert.equal(tail.lastCheckpoint, null, `${status} CHECKPOINT must not count as successful compaction`);
      assert.equal(tail.postCompactPending, false);
      assert.equal(tail.currentCtxTokens, 160_000, `${status} CHECKPOINT must preserve prior 160K context`);

      const res = await evaluatePreInvocation(
        { hookEventName: 'PreInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'continue work', invocationNum: 0 },
        {
          now,
          pluginDataDir,
          handoffsDir,
          claudeMemSettingsPath: join(root, 'missing-claude-mem.json'),
          configFilePath: join(pluginDataDir, 'cache-guard.json'),
          configOverrides: { enabled: true, coldIdleMinutes: 30, softReminders: false },
          fetchImpl: mockFetch,
        },
      );
      assert.equal(res.terminationBehavior, 'terminate', `${status} CHECKPOINT must still trigger cold-cache interception`);
    }

    // Canceled trailing PLANNER_RESPONSE without tool_calls must not count as a completed final reply
    const cancelReplyId = '99998888-8888-4888-8888-000000000009';
    const cancelReplyPath = makeConversationFixture(root, cancelReplyId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nhello\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'CANCELED', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 260_000, output_tokens: 10, content: '' },
    ]);
    const cancelReplyTail = readTranscriptTail(cancelReplyPath);
    assert.equal(cancelReplyTail?.isFinalReplyTurn, false, 'canceled PLANNER_RESPONSE must not trigger PostInvocation final reply');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2.1: Cache Guard hook reads shared persisted compaction thresholds across effort tiers and falls back on corrupt store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-p21-shared-thresh-'));
  const pluginDataDir = join(root, 'plugin_data');
  const appData = join(root, 'appdata');
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = pluginDataDir;
  resetCompactionThresholdsForTests();

  try {
    // 1. Sidecar observes a 600K auto-compaction for gemini-3.1-pro-high and persists it
    const obsConvId = 'cccccccc-1111-4000-8000-000000000001';
    const obsLogs = join(appData, 'brain', obsConvId, '.system_generated', 'logs');
    mkdirSync(obsLogs, { recursive: true });
    writeFileSync(
      join(obsLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'long task' }),
        JSON.stringify({
          step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
          model: 'gemini-3.1-pro-high', input_tokens: 600_000, cache_read_tokens: 0, output_tokens: 200, content: 'big',
        }),
        JSON.stringify({
          step_index: 2, type: 'CHECKPOINT', status: 'DONE',
          input_tokens: 600_000, cache_read_tokens: 0, output_tokens: 4_000, content: 'auto compact',
        }),
      ].join('\n') + '\n',
      'utf-8',
    );
    analyzeConversation(appData, obsConvId, { includeLocalConfig: false });
    await flushCompactionThresholdsForTests();

    const now = Date.parse('2026-12-10T10:00:00Z');
    const nowIso = new Date(now).toISOString();
    const convId = 'cccccccc-1111-4000-8000-000000000002';

    // 2. At 280K tokens on gemini-3.1-pro-low: 280K/600K = 46.7% < 50% (would be 56% under default 500K) -> no reminder
    const t280 = makeConversationFixture(root, convId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso,
        model: 'gemini-3.1-pro-low', input_tokens: 280_000, cache_read_tokens: 0, output_tokens: 200, content: 'reply',
      },
    ]);
    const resBelow = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath: t280, lastUserInput: 'hi' },
      { now, pluginDataDir, configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { softReminders: true } },
    );
    assert.deepEqual(resBelow, {}, '280K must remain below 50% of observed 600K budget');

    // 3. At 310K tokens -> 310K/600K = 51.7% >= 50% -> warns with 600K budget
    const t310 = makeConversationFixture(root, convId, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso,
        model: 'gemini-3.1-pro-low', input_tokens: 310_000, cache_read_tokens: 0, output_tokens: 200, content: 'reply',
      },
    ]);
    const resAbove = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: convId, rootConversationId: convId, transcriptPath: t310, lastUserInput: 'hi' },
      { now: now + 1000, pluginDataDir, configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { softReminders: true } },
    );
    const msg = resAbove.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(msg.includes('310K/600K'), `expected observed 600K budget in reminder, got: ${msg}`);

    // 4. Corrupt the persisted threshold store -> Hook must fall back cleanly to estimated 500K without throwing
    writeFileSync(compactionThresholdsPath(process.env, pluginDataDir), '{corrupt-json', 'utf-8');
    const convFallback = 'cccccccc-1111-4000-8000-000000000003';
    const tFallback = makeConversationFixture(root, convFallback, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso,
        model: 'gemini-3.1-pro-low', input_tokens: 280_000, cache_read_tokens: 0, output_tokens: 200, content: 'reply',
      },
    ]);
    const resFallback = await evaluatePostInvocation(
      { hookEventName: 'PostInvocation', conversationId: convFallback, rootConversationId: convFallback, transcriptPath: tFallback, lastUserInput: 'hi' },
      { now: now + 2000, pluginDataDir, configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { softReminders: true } },
    );
    const fallbackMsg = resFallback.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(fallbackMsg.includes('280K/500K'), `expected default 500K fallback on corrupt store, got: ${fallbackMsg}`);
  } finally {
    resetCompactionThresholdsForTests();
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2.2: Hook checkpoint prefix scan cache avoids full backward rescan, tracks newly scrolled checkpoints, and falls back on rewrite', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-p22-scan-cache-'));
  const pluginDataDir = join(root, 'plugin_data');
  const guardRootDir = resolveGuardRootDir(process.env, pluginDataDir);
  const convId = 'dddddddd-2222-4000-8000-000000000001';
  const now = Date.parse('2026-12-10T11:00:00Z');
  const nowIso = new Date(now).toISOString();

  try {
    // Build a >1.2 MB checkpoint-free transcript so tail window (256 KB) leaves ~1 MB prefix before tail
    const filler = 'x'.repeat(20_000);
    const lines: Record<string, unknown>[] = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\ninit\n</USER_REQUEST>' },
    ];
    let idx = 1;
    for (let i = 0; i < 60; i++) {
      lines.push({ step_index: idx++, type: 'GENERIC', status: 'DONE', created_at: nowIso, content: filler });
    }
    lines.push({
      step_index: idx++, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso,
      model: 'gemini-3-pro', input_tokens: 80_000, cache_read_tokens: 0, output_tokens: 100, content: 'ok',
    });
    lines.push({
      step_index: idx++, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso,
      content: '<USER_REQUEST>\nnext turn\n</USER_REQUEST>',
    });
    const transcriptPath = makeConversationFixture(root, convId, lines);

    // 1. First read performs full prefix scan (~1 MB) and emits checkpointScan cache
    const firstTail = readTranscriptTail(transcriptPath);
    assert.ok(firstTail);
    const fullTranscriptPath = firstTail.sourcePath;
    assert.equal(firstTail.epochId, 0);
    assert.ok((firstTail.checkpointScanBytes || 0) > 500_000, 'first read should scan prefix');
    assert.ok(firstTail.checkpointScan);
    assert.equal(firstTail.checkpointScan.checkpoint, null);

    // 2. Second read with persisted cache scans 0 bytes
    const secondTail = readTranscriptTail(transcriptPath, { checkpointScan: firstTail.checkpointScan });
    assert.ok(secondTail);
    assert.equal(secondTail.epochId, 0);
    assert.equal(secondTail.checkpointScanBytes, 0, 'cached prefix hit must scan 0 bytes');

    // 3. End-to-end PreInvocation persists checkpointScan into SessionGuardState
    await evaluatePreInvocation(
      { hookEventName: 'PreInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'next turn', invocationNum: 0 },
      { now, pluginDataDir, configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { enabled: true, softReminders: true } },
    );
    const savedState = loadSessionState(guardRootDir, convId, now);
    assert.ok(savedState.checkpointScan, 'PreInvocation should persist checkpointScan progress');
    assert.equal(savedState.checkpointScan.checkpoint, null);

    // 4. Append a small 20 KB turn -> incremental gap scan reads only the small delta, never the earlier 1 MB
    const smallExtra = [
      JSON.stringify({ step_index: idx++, type: 'GENERIC', status: 'DONE', created_at: nowIso, content: 'y'.repeat(18_000) }),
      JSON.stringify({ step_index: idx++, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 85_000, cache_read_tokens: 0, output_tokens: 100, content: 'ok2' }),
      JSON.stringify({ step_index: idx++, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nturn 3\n</USER_REQUEST>' }),
    ].join('\n') + '\n';
    appendFileSync(fullTranscriptPath, smallExtra, 'utf-8');

    const gapTail = readTranscriptTail(transcriptPath, { checkpointScan: savedState.checkpointScan });
    assert.ok(gapTail);
    assert.equal(gapTail.epochId, 0);
    assert.ok((gapTail.checkpointScanBytes || 0) < 64_000, `gap scan should be bounded to delta, got ${gapTail.checkpointScanBytes}`);
    assert.ok(
      (gapTail.checkpointScan?.scannedUpTo || 0) > savedState.checkpointScan.scannedUpTo,
      'gap scan should advance scannedUpTo',
    );

    // 5. Append a real CHECKPOINT and push it beyond the 256 KB tail window -> gap scan discovers it accurately
    const cpStep = idx++;
    const postCpLines: string[] = [
      JSON.stringify({ step_index: cpStep, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', created_at: nowIso, output_tokens: 3_000, content: 'compacted summary' }),
    ];
    for (let i = 0; i < 16; i++) {
      postCpLines.push(JSON.stringify({ step_index: idx++, type: 'GENERIC', status: 'DONE', created_at: nowIso, content: filler }));
    }
    postCpLines.push(
      JSON.stringify({ step_index: idx++, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 100, content: 'post cp' }),
      JSON.stringify({ step_index: idx++, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nafter cp\n</USER_REQUEST>' }),
    );
    appendFileSync(fullTranscriptPath, postCpLines.join('\n') + '\n', 'utf-8');

    const cpDiscovered = readTranscriptTail(transcriptPath, { checkpointScan: gapTail.checkpointScan });
    assert.ok(cpDiscovered);
    assert.equal(cpDiscovered.epochId, cpStep, 'gap scan must discover newly scrolled CHECKPOINT');
    assert.ok((cpDiscovered.checkpointScanBytes || 0) < 512_000, 'should only scan newly scrolled gap, not full 1.5 MB');
    assert.equal(cpDiscovered.checkpointScan?.checkpoint?.stepIndex, cpStep);

    // Further append without new checkpoint reuses discovered checkpoint with small gap scan
    appendFileSync(
      fullTranscriptPath,
      [
        JSON.stringify({ step_index: idx++, type: 'GENERIC', status: 'DONE', created_at: nowIso, content: 'z'.repeat(10_000) }),
        JSON.stringify({ step_index: idx++, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 45_000, cache_read_tokens: 0, output_tokens: 100, content: 'ok3' }),
        JSON.stringify({ step_index: idx++, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nstill post cp\n</USER_REQUEST>' }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const cpReused = readTranscriptTail(transcriptPath, { checkpointScan: cpDiscovered.checkpointScan });
    assert.ok(cpReused);
    assert.equal(cpReused.epochId, cpStep);
    assert.ok((cpReused.checkpointScanBytes || 0) < 64_000);

    // 6. In-place rewrite keeping size >= prevScan.scannedUpTo (same inode, same JSON key prefix)
    // must still invalidate cache via 256B head/boundary-tail signatures and perform a full rescan
    const rewrittenLines: Record<string, unknown>[] = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nREWRITTEN_HEAD_CONTENT\n</USER_REQUEST>' },
    ];
    const altFiller = 'w'.repeat(20_000);
    for (let i = 1; i <= 82; i++) {
      rewrittenLines.push({ step_index: i, type: 'GENERIC', status: 'DONE', created_at: nowIso, content: altFiller });
    }
    rewrittenLines.push(
      { step_index: 83, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 100, content: 'fresh' },
      { step_index: 84, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nfresh turn\n</USER_REQUEST>' },
    );
    writeFileSync(fullTranscriptPath, rewrittenLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf-8');
    assert.ok(
      statSync(fullTranscriptPath).size >= (cpReused.checkpointScan?.scannedUpTo || 0),
      'rewritten fixture must be >= previous scannedUpTo to test signature invalidation',
    );
    const afterRewrite = readTranscriptTail(transcriptPath, { checkpointScan: cpReused.checkpointScan });
    assert.ok(afterRewrite);
    assert.equal(afterRewrite.epochId, 0, 'in-place rewritten file must invalidate stale checkpointScan cache');
    assert.ok((afterRewrite.checkpointScanBytes || 0) > 1_000_000, 'rewritten file must trigger full prefix rescan');

    // 7. Shrinking transcript below tail window clears persisted checkpointScan in SessionGuardState
    const tinyLines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\ntiny\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: nowIso, model: 'gemini-3-pro', input_tokens: 20_000, cache_read_tokens: 0, output_tokens: 50, content: 'ok' }),
      JSON.stringify({ step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>\nnext\n</USER_REQUEST>' }),
    ];
    writeFileSync(fullTranscriptPath, tinyLines.join('\n') + '\n', 'utf-8');
    await evaluatePreInvocation(
      { hookEventName: 'PreInvocation', conversationId: convId, rootConversationId: convId, transcriptPath, lastUserInput: 'next', invocationNum: 0 },
      { now: now + 5000, pluginDataDir, configFilePath: join(pluginDataDir, 'cache-guard.json'), configOverrides: { enabled: true, softReminders: true } },
    );
    assert.equal(loadSessionState(guardRootDir, convId, now + 5000).checkpointScan, undefined, 'shrunk transcript must clear stale checkpointScan');

    // 8. Malformed fractional scannedUpTo (< 1) in persisted session state is strictly rejected on load
    const badConvId = 'dddddddd-2222-4000-8000-000000000009';
    const badStateDir = join(guardRootDir, 'sessions');
    mkdirSync(badStateDir, { recursive: true });
    writeFileSync(
      join(badStateDir, `${badConvId}.json`),
      JSON.stringify({
        version: 1,
        updatedAt: now,
        checkpointScan: { sourcePath: fullTranscriptPath, ino: 1, headSig: 'abc', tailSig: 'def', scannedUpTo: 0.5, checkpoint: null },
      }),
      'utf-8',
    );
    assert.equal(loadSessionState(guardRootDir, badConvId, now).checkpointScan, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function gitExec(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      LC_ALL: 'C',
    },
  });
}

test('Handoff enrichment: detects session-active worktree & feature commits via transcript, filters unrelated worktrees/artifacts, and includes unfinished steps & uncaptured turn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-handoff-git-'));
  try {
    const repoDir = join(root, 'demo-repo');
    mkdirSync(repoDir, { recursive: true });
    gitExec(repoDir, ['init', '-b', 'main']);
    writeFileSync(join(repoDir, 'README.md'), '# demo\n', 'utf-8');
    gitExec(repoDir, ['add', 'README.md']);
    gitExec(repoDir, ['commit', '-m', 'chore: initial commit']);

    // Active linked worktree used earlier in this session
    const activeWt = join(repoDir, '.worktrees', 'feature_active_task');
    gitExec(repoDir, ['worktree', 'add', '-b', 'feature_active_task', activeWt, 'main']);
    mkdirSync(join(activeWt, 'src'), { recursive: true });
    writeFileSync(join(activeWt, 'src', 'a.ts'), 'export const a = 1;\n', 'utf-8');
    gitExec(activeWt, ['add', 'src/a.ts']);
    gitExec(activeWt, ['commit', '-m', 'feat: add minute grounding logic']);
    writeFileSync(join(activeWt, 'src', 'b.ts'), 'export const b = 2;\n', 'utf-8');
    gitExec(activeWt, ['add', 'src/b.ts']);
    gitExec(activeWt, ['commit', '-m', 'fix: handle edge clock rounding']);
    writeFileSync(join(activeWt, 'notes.tmp'), 'untracked draft\n', 'utf-8');

    // Unrelated linked worktree that only appears once in `git worktree list` output
    const unrelatedWt = join(repoDir, '.worktrees', 'feature_unrelated_other');
    gitExec(repoDir, ['worktree', 'add', '-b', 'feature_unrelated_other', unrelatedWt, 'main']);
    writeFileSync(join(unrelatedWt, 'other.txt'), 'other feature\n', 'utf-8');
    gitExec(unrelatedWt, ['add', 'other.txt']);
    gitExec(unrelatedWt, ['commit', '-m', 'feat: unrelated drama feature']);

    const convId = 'eeeeeeee-1111-4000-8000-000000000001';
    const pluginDataDir = join(root, 'plugin_data');
    const handoffsDir = join(root, 'agy-handoffs');
    const memSettings = join(root, 'claude-mem-settings.json');
    writeFileSync(memSettings, JSON.stringify({ CLAUDE_MEM_WORKER_HOST: '127.0.0.1', CLAUDE_MEM_WORKER_PORT: 37709 }));

    const artifactDir = join(root, 'artifacts');
    mkdirSync(join(artifactDir, 'scratch'), { recursive: true });
    mkdirSync(join(artifactDir, '.system_generated'), { recursive: true });
    writeFileSync(join(artifactDir, 'implementation_plan.md'), '# Plan\n', 'utf-8');
    writeFileSync(join(artifactDir, 'report.html'), '<h1>Report</h1>\n', 'utf-8');
    writeFileSync(join(artifactDir, 'implementation_plan.md.metadata.json'), '{}', 'utf-8');
    writeFileSync(join(artifactDir, 'task.md.resolved.0'), 'old snapshot', 'utf-8');
    writeFileSync(join(artifactDir, '.hidden.md'), 'secret', 'utf-8');
    writeFileSync(join(artifactDir, 'transcript_backup.txt'), 'must skip', 'utf-8');
    writeFileSync(join(artifactDir, 'preview.png'), 'png', 'utf-8');
    writeFileSync(join(artifactDir, 'scratch', 'debug.md'), 'temp scratch', 'utf-8');

    const now = Date.parse('2026-12-11T04:00:00Z');
    const earlierSummaryAt = new Date(now - 90 * 60_000).toISOString();
    const lastTurnAt = new Date(now - 50 * 60_000).toISOString(); // Newer than latest summary -> triggers uncaptured turn section
    const nowIso = new Date(now).toISOString();

    const transcriptRows: Array<Record<string, unknown>> = [
      {
        step_index: 0,
        type: 'GENERIC',
        status: 'DONE',
        created_at: earlierSummaryAt,
        // Use realpathSync so this tests real non-symlink absolute paths (catches absolute+relative double-hit regression)
        content: `Command output:\n${realpathSync(repoDir)} abc1234 [main]\n${realpathSync(unrelatedWt)} def5678 [feature_unrelated_other]\n`,
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: earlierSummaryAt,
        model: 'gemini-4-neon-high',
        input_tokens: 10_000,
        cache_read_tokens: 100_000,
        output_tokens: 300,
        tool_calls: [{ name: 'edit_file', args: { Path: '.worktrees/feature_active_task/src/a.ts' } }],
      },
      {
        step_index: 2,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: lastTurnAt,
        content: '<USER_REQUEST>\n先验证下边界条件，不要创建定时任务\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nfoo\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: lastTurnAt,
        model: 'gemini-4-neon-high',
        input_tokens: 10_000,
        cache_read_tokens: 260_000,
        output_tokens: 400,
        tool_calls: [
          {
            name: 'update_steps',
            // Stringified args payload matches real host transcript serialization
            args: JSON.stringify({
              steps: [
                ...Array.from({ length: 12 }, (_, idx) => ({ title: `已完成准备步骤 ${idx + 1}`, status: 'DONE' })),
                { title: '补充端到端回归验证', status: 'in_progress' },
                { title: '提交分支并创建 MR', status: 'pending' },
              ],
            }),
          },
        ],
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: lastTurnAt,
        model: 'gemini-4-neon-high',
        input_tokens: 10_000,
        cache_read_tokens: 265_000,
        output_tokens: 250,
        content: '边界条件已核实通过，未创建任何定时任务，随时可以提交 MR。\n```ts\nconst longFence = "' + 'x'.repeat(500) + '";\n```',
      },
      {
        step_index: 5,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: nowIso,
        content: '<USER_REQUEST>\n帮我创建mr吧\n</USER_REQUEST>',
      },
    ];
    const transcriptPath = makeConversationFixture(root, convId, transcriptRows, { compactRows: transcriptRows });

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/summaries')) {
        return new Response(
          JSON.stringify({
            items: [
              { id: 1, session_id: convId, project: 'demo-repo', created_at: earlierSummaryAt, request: '最近摘要1', completed: '完成脚本检查' },
              { id: 2, session_id: convId, project: 'demo-repo', created_at: earlierSummaryAt, request: '最近摘要2', completed: '完成赛事配置' },
              { id: 3, session_id: convId, project: 'demo-repo', created_at: '2026-12-09T10:00:00Z', request: '早期主线开发', completed: '实现分钟级高光定位' },
              { id: 4, session_id: convId, project: 'demo-repo', created_at: '2026-12-09T08:00:00Z', request: '需求调研', learned: 'ESPN 分钟级缺少 wallclock' },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 10,
              content_session_id: convId,
              project: 'demo-repo',
              type: 'change',
              title: '更新仓外脚本',
              files_modified: ['/tmp/ops-script.py'],
            },
          ],
        }),
        { status: 200 },
      );
    };

    const res = await evaluatePreInvocation(
      {
        conversationId: convId,
        rootConversationId: convId,
        transcriptPath,
        workspacePaths: [repoDir],
        artifactDirectoryPath: artifactDir,
        lastUserInput: '帮我创建mr吧',
        invocationNum: 0,
      },
      {
        now,
        pluginDataDir,
        handoffsDir,
        configFilePath: join(pluginDataDir, 'cache-guard.json'),
        configOverrides: { enabled: true },
        claudeMemSettingsPath: memSettings,
        fetchImpl: mockFetch,
        gitTimeoutMs: 2000,
      },
    );
    assert.equal(res.terminationBehavior, 'terminate');

    const handoffText = readFileSync(join(handoffsDir, 'eeeeeeee.md'), 'utf-8');
    // Git & worktree: active linked worktree highlighted with commits & dirty state; unrelated excluded
    assert.ok(handoffText.includes('## Git 与工作树状态'));
    assert.ok(handoffText.includes('[本会话活跃 worktree]'));
    assert.ok(handoffText.includes('feature_active_task'));
    assert.ok(handoffText.includes('untracked 1'));
    assert.ok(handoffText.includes('feat: add minute grounding logic'));
    assert.ok(handoffText.includes('fix: handle edge clock rounding'));
    assert.ok(handoffText.includes('[工作区主仓]'));
    assert.ok(!handoffText.includes('feature_unrelated_other'), 'unrelated linked worktree must not pollute handoff');
    assert.ok(!handoffText.includes('unrelated drama feature'), 'unrelated worktree commits must not appear');

    // Model & activity metadata
    assert.ok(handoffText.includes('- 原会话模型: `gemini-4-neon-high`'));
    assert.ok(handoffText.includes('- 最近活动: '));

    // Unfinished steps
    assert.ok(handoffText.includes('## 未完成步骤'));
    assert.ok(handoffText.includes('- [进行中] 补充端到端回归验证'));
    assert.ok(handoffText.includes('- [待办] 提交分支并创建 MR'));

    // Uncaptured latest turn (because lastTurnAt > earlierSummaryAt + 5s)
    assert.ok(handoffText.includes('## 未入摘要的最近对话'));
    assert.ok(handoffText.includes('先验证下边界条件，不要创建定时任务'));
    assert.ok(handoffText.includes('边界条件已核实通过，未创建任何定时任务'));
    assert.ok(!handoffText.includes('```'), 'truncated assistant reply must not leave unclosed markdown code fence');
    assert.ok(!handoffText.includes('<USER_REQUEST>'), 'raw XML wrapper tags must be stripped');

    // Compact earlier summaries preserve main storyline
    assert.ok(handoffText.includes('### 更早阶段摘要'));
    assert.ok(handoffText.includes('早期主线开发 -> 实现分钟级高光定位'));
    assert.ok(handoffText.includes('需求调研 -> ESPN 分钟级缺少 wallclock'));

    // Artifacts filtered cleanly without internal metadata/scratch/transcripts
    assert.ok(handoffText.includes('## 会话产物'));
    const planIdx = handoffText.indexOf('implementation_plan.md');
    const reportIdx = handoffText.indexOf('report.html');
    assert.ok(planIdx > 0 && reportIdx > planIdx, 'implementation_plan.md must be listed before generic html artifacts');
    assert.ok(!handoffText.includes('.metadata.json'));
    assert.ok(!handoffText.includes('.resolved'));
    assert.ok(!handoffText.includes('.hidden.md'));
    assert.ok(!handoffText.includes('transcript_backup.txt'));
    assert.ok(!handoffText.includes('preview.png'));
    assert.ok(!handoffText.includes('scratch/debug.md'));
    assert.ok(!handoffText.includes('transcript.jsonl'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Handoff noise guards: omits redundant sections when caught up/done/non-git, handles linked-worktree workspace, and guards prefix worktree names', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-handoff-clean-'));
  try {
    // 1. Prefix-similar worktree names must not falsely match in transcript scan
    const repoDir = join(root, 'prefix-repo');
    mkdirSync(repoDir, { recursive: true });
    gitExec(repoDir, ['init', '-b', 'main']);
    writeFileSync(join(repoDir, 'a.txt'), 'init\n', 'utf-8');
    gitExec(repoDir, ['add', 'a.txt']);
    gitExec(repoDir, ['commit', '-m', 'init']);

    const wtShort = join(repoDir, '.worktrees', 'feat_x');
    const wtLong = join(repoDir, '.worktrees', 'feat_x_extra');
    const wtUtfShort = join(repoDir, '.worktrees', '功能');
    const wtUtfLong = join(repoDir, '.worktrees', '功能二');
    const wtExternalShort = join(root, 'wt'); // intentionally shorter path than repoDir
    gitExec(repoDir, ['worktree', 'add', '-b', 'feat_x', wtShort, 'main']);
    gitExec(repoDir, ['worktree', 'add', '-b', 'feat_x_extra', wtLong, 'main']);
    gitExec(repoDir, ['worktree', 'add', '-b', 'feat_utf_short', wtUtfShort, 'main']);
    gitExec(repoDir, ['worktree', 'add', '-b', 'feat_utf_long', wtUtfLong, 'main']);
    gitExec(repoDir, ['worktree', 'add', '-b', 'feat_ext_short', wtExternalShort, 'main']);

    const scanLog = join(root, 'logs', 'transcript.jsonl');
    writeJsonl(scanLog, [
      // One-off realpath listing (without trailing slash) must not falsely match
      { step_index: 0, type: 'GENERIC', content: `listed ${realpathSync(wtShort)} [feat_x]\n` },
      // Suffix inside a longer ASCII path must not falsely match wtExternalShort
      { step_index: 1, type: 'GENERIC', content: `read /prefix${realpathSync(wtExternalShort)}/fake.ts` },
      { step_index: 2, type: 'GENERIC', content: `edited ${realpathSync(wtLong)}/src/index.ts and .worktrees/功能二/main.ts` },
    ]);
    const parsedList = parseWorktreeListPorcelain(gitExec(repoDir, ['worktree', 'list', '--porcelain']));
    const detected = detectActiveWorktreesInTranscript(scanLog, parsedList.repoRoot, parsedList.entries.slice(1));
    const shortEntry = parsedList.entries.find((e) => e.branch === 'feat_x')!;
    const longEntry = parsedList.entries.find((e) => e.branch === 'feat_x_extra')!;
    const utfShortEntry = parsedList.entries.find((e) => e.branch === 'feat_utf_short')!;
    const utfLongEntry = parsedList.entries.find((e) => e.branch === 'feat_utf_long')!;
    const extShortEntry = parsedList.entries.find((e) => e.branch === 'feat_ext_short')!;
    assert.equal(detected.has(longEntry.realPath), true);
    assert.equal(detected.has(shortEntry.realPath), false, 'feat_x must not prefix-match feat_x_extra or realpath listing');
    assert.equal(detected.has(utfLongEntry.realPath), true);
    assert.equal(detected.has(utfShortEntry.realPath), false, 'UTF-8 worktree prefix must not false-match');
    assert.equal(detected.has(extShortEntry.realPath), false, 'absolute path suffix inside longer ASCII path must not false-match');

    // 2. Parser unit check for porcelain v2 status (including unmerged conflicts) & bare worktree parsing
    const st = parseGitStatusPorcelainV2(
      [
        '# branch.oid 1234567890abcdef',
        '# branch.head feature_abc',
        '# branch.upstream origin/feature_abc',
        '# branch.ab +3 -1',
        '1 M. N... 100644 100644 100644 a b src/a.ts',
        '1 .M N... 100644 100644 100644 a b src/b.ts',
        '1 MM N... 100644 100644 100644 a b src/c.ts',
        'u UU N... 100644 100644 100644 100644 a b c src/conflict.ts',
        '? untracked.txt',
      ].join('\n'),
    );
    assert.equal(st.branch, 'feature_abc');
    assert.equal(st.headSha, '12345678');
    assert.equal(st.upstream, 'origin/feature_abc');
    assert.equal(st.ahead, 3);
    assert.equal(st.behind, 1);
    assert.equal(st.staged, 2);
    assert.equal(st.unstaged, 2);
    assert.equal(st.conflicted, 1);
    assert.equal(st.untracked, 1);
    assert.equal(st.statusKnown, true);

    const bareParsed = parseWorktreeListPorcelain(
      [
        `worktree ${join(root, 'bare.git')}`,
        'bare',
        '',
        `worktree ${wtExternalShort}`,
        'HEAD 0000000000000000000000000000000000000000',
        'branch refs/heads/feat_ext_short',
      ].join('\n'),
    );
    assert.equal(bareParsed.hasBareRoot, true);
    assert.equal(bareParsed.repoRoot, join(root, 'bare.git'));
    assert.equal(bareParsed.entries.length, 1);
    assert.equal(bareParsed.entries[0].isMain, false, 'linked worktree under bare repo must not be marked isMain');
    assert.equal(bareParsed.entries[0].headSha, '', 'unborn all-zero HEAD OID must be treated as empty');

    // Empty-text/image-only previous USER_EXPLICIT must not cross-pair with N-2 user prompt; empty update_steps clears earlier list
    const emptyTurnLog = makeConversationFixture(root, 'eeeeeeee-3333-4000-8000-000000000003', [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-12-11T04:00:00Z', content: '<USER_REQUEST>\n更早一轮提问\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-11T04:00:05Z', model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 50_000, output_tokens: 50, tool_calls: [{ name: 'update_steps', args: { steps: [{ title: '旧未完成步骤', status: 'in_progress' }] } }] },
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-12-11T04:01:00Z', content: '', media: [{ mime_type: 'image/png' }] },
      { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-11T04:01:05Z', model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 100_000, output_tokens: 100, tool_calls: [{ name: 'update_steps', args: { steps: [] } }] },
      { step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-11T04:01:10Z', model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 100_000, output_tokens: 100, content: '已看完截图' },
      { step_index: 5, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-12-11T04:50:00Z', content: '<USER_REQUEST>\n新问题\n</USER_REQUEST>' },
    ]);
    const emptyTurnTail = readTranscriptTail(emptyTurnLog);
    assert.equal(emptyTurnTail?.lastCompletedTurn?.assistantText, '已看完截图');
    assert.equal(emptyTurnTail?.lastCompletedTurn?.userText, '', 'empty-text previous explicit turn must not pull N-2 prompt');
    assert.equal(emptyTurnTail?.pendingSteps, undefined, 'explicit empty update_steps must clear earlier unfinished checklist');

    // Non-explicit USER_INPUT between previous explicit turn and current turn must block cross-turn pairing
    const nonExplicitLog = makeConversationFixture(root, 'eeeeeeee-2222-4000-8000-000000000002', [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-12-11T04:00:00Z', content: '<USER_REQUEST>\n早期提问\n</USER_REQUEST>' },
      { step_index: 1, type: 'USER_INPUT', source: 'SYSTEM_WAKEUP', status: 'DONE', created_at: '2026-12-11T04:01:00Z', content: 'wakeup' },
      { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-11T04:01:05Z', model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 100_000, output_tokens: 100, content: '唤醒回复' },
      { step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-12-11T04:50:00Z', content: '<USER_REQUEST>\n新问题\n</USER_REQUEST>' },
    ]);
    const nonExplicitTail = readTranscriptTail(nonExplicitLog);
    assert.equal(nonExplicitTail?.lastCompletedTurn?.assistantText, '唤醒回复');
    assert.equal(nonExplicitTail?.lastCompletedTurn?.userText, '', 'must not bridge explicit user text across non-explicit input');

    // 3. Non-git dir + caught-up summary + all-done steps + scratch-only artifacts -> zero noise sections
    const nonGitDir = join(root, 'plain-folder');
    const noisyArtifactDir = join(root, 'noisy-artifacts');
    mkdirSync(nonGitDir, { recursive: true });
    mkdirSync(join(noisyArtifactDir, 'scratch'), { recursive: true });
    writeFileSync(join(noisyArtifactDir, 'img.png'), 'png', 'utf-8');
    writeFileSync(join(noisyArtifactDir, 'x.metadata.json'), '{}', 'utf-8');
    writeFileSync(join(noisyArtifactDir, 'scratch', 'a.md'), 'tmp', 'utf-8');

    const memSettings = join(root, 'mem.json');
    writeFileSync(memSettings, JSON.stringify({ CLAUDE_MEM_WORKER_HOST: '127.0.0.1', CLAUDE_MEM_WORKER_PORT: 37710 }));
    const handoffsDir = join(root, 'handoffs');
    const now = Date.parse('2026-12-11T05:00:00Z');
    const convClean = 'ffffffff-1111-4000-8000-000000000002';

    const cleanRes = await buildAndWriteHandoff({
      handoffsDir,
      conversationId: convClean,
      workspacePaths: [nonGitDir],
      artifactDirectoryPath: noisyArtifactDir,
      lastCompletedTurn: {
        userText: '已总结过的提问',
        assistantText: '已总结过的回复',
        completedAtMs: Date.parse('2026-12-11T04:00:00Z'),
      },
      pendingSteps: [{ title: '全部完成步骤', status: 'done' }],
      lastUserInput: '继续',
      now,
      claudeMemTimeoutMs: 1000,
      claudeMemSettingsPath: memSettings,
      fetchImpl: async (input) => {
        if (String(input).includes('/api/summaries')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: 1,
                  session_id: convClean,
                  project: 'plain-folder',
                  created_at: '2026-12-11T04:00:10Z', // newer than lastCompletedTurn -> already covered
                  request: '总结任务',
                  completed: '已完成',
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      },
    });
    assert.equal(cleanRes.written, true);
    const cleanText = readFileSync(cleanRes.filePath, 'utf-8');
    assert.ok(!cleanText.includes('## Git 与工作树状态'), 'non-git workspace must omit Git section');
    assert.ok(!cleanText.includes('## 未完成步骤'), 'all-done checklist must be omitted');
    assert.ok(!cleanText.includes('## 未入摘要的最近对话'), 'caught-up summary must not duplicate last turn');
    assert.ok(!cleanText.includes('## 会话产物'), 'scratch/png/metadata-only artifact dir must omit artifact section');

    // 4. Opening workspace directly inside a 4th active linked worktree (shorter path) must still prioritize and keep it
    const convLinked = 'ffffffff-1111-4000-8000-000000000003';
    const manyActiveLog = join(root, 'logs-many', 'transcript.jsonl');
    writeJsonl(manyActiveLog, [
      {
        step_index: 0,
        type: 'GENERIC',
        content: [
          `edited ${realpathSync(wtShort)}/a.ts`,
          `edited ${realpathSync(wtLong)}/b.ts`,
          `edited ${realpathSync(wtUtfShort)}/c.ts`,
          `edited ${realpathSync(wtUtfLong)}/d.ts`,
        ].join('\n'),
      },
    ]);
    const linkedRes = await buildAndWriteHandoff({
      handoffsDir,
      conversationId: convLinked,
      workspacePaths: [wtExternalShort],
      transcriptPath: manyActiveLog,
      pendingSteps: [
        ...Array.from({ length: 12 }, (_, idx) => ({ title: `待办项 ${idx + 1}`, status: 'pending' as const })),
        { title: '正在执行的关键步骤', status: 'in_progress' as const },
      ],
      lastUserInput: '提 MR',
      now,
      claudeMemTimeoutMs: 1000,
      claudeMemSettingsPath: memSettings,
      gitTimeoutMs: 2000,
      fetchImpl: async (input) => {
        if (String(input).includes('/api/summaries')) {
          return new Response(
            JSON.stringify({ items: [{ id: 2, session_id: convLinked, project: 'prefix-repo', request: 'worktree 开发' }] }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      },
    });
    assert.equal(linkedRes.written, true);
    const linkedText = readFileSync(linkedRes.filePath, 'utf-8');
    assert.ok(linkedText.includes('主仓库:'));
    assert.ok(linkedText.includes('[当前 worktree]'), 'current workspace worktree must survive active worktree cap');
    assert.ok(linkedText.includes('feat_ext_short'));
    assert.ok(linkedText.includes('- [进行中] 正在执行的关键步骤'), 'in_progress step beyond index 12 must be prioritized over pending');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
