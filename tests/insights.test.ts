import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeConversation,
  compactionThresholdsPath,
  invalidateConversationDirCache,
  listRecentConversations,
  projectNameFromWorkspaceRoot,
  resolveCompactionThreshold,
  shortModelName,
} from '../src/server/transcript/index.ts';
import {
  extractSubagentDispatchSender,
  peekConversationIsSubagent,
  peekConversationSubagentInfo,
} from '../src/server/transcript/io.ts';
import { toLocalDateKey } from '../src/shared/format.ts';
import { extractFileOps } from '../src/server/fileOpsParser.ts';
import { canonicalProjectPathFromWorkspaceRoot } from '../src/server/workspaceConfig.ts';
import { emptyBreakdown } from '../src/shared/categories.ts';
import { fmtResetCountdown, shortGroupLabel } from '../src/shared/usageQuota.ts';
import { buildFleetSnapshot, hasSwarmForConversation } from '../src/server/fleet/index.ts';
import {
  ensureConversationMeta,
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
} from '../src/server/insights/index.ts';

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

test('P1-5 & P1-8: v4 Insights slices cross-day KPIs by day, clamps custom range, and recovers from malformed cache', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-v4-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    const cacheDir = join(root, 'cache');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    // Seed malformed disk cache entries (bad v, null hourly, invalid date, negative deletedAt, invalid parentId/childIds, __proto__)
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'insights-cache.json'),
      JSON.stringify({
        format: 1,
        sessions: {
          bad: { v: 1, id: 'bad', mtime: 1 },
          badMissingV: {
            id: 'badMissingV', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          badNegV: {
            v: -1, id: 'badNegV', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          badFloatV: {
            v: 1.5, id: 'badFloatV', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          badDeletedAt: {
            v: 1, id: 'badDeletedAt', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', deletedAt: -5,
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          badDate: {
            v: 1, id: 'badDate', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x',
            daily: {
              '2025-99-99': {
                billedTokens: 1, inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, turns: 1, userTurns: 1,
                toolCalls: 0, llmCalls: 1, compactions: 0, activeMs: 0, llmMs: 0, toolBusyMs: 0, overheadMs: 0,
                idleCarvedMs: 0, wallMs: 0,
                billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
                skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
              },
            },
            hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          badHourly: {
            v: 1, id: 'badHourly', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x',
            daily: {},
            hourly: { '2026-12-04 12': null },
            skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          badIsSubagent: {
            v: 1, id: 'badIsSubagent', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', isSubagent: 'yes',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          'aaaa0000-0000-4000-8000-000000000001': {
            v: 1, id: 'aaaa0000-0000-4000-8000-000000000001', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', parentId: 'aaaa0000-0000-4000-8000-000000000001',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          'aaaa0000-0000-4000-8000-000000000002': {
            v: 1, id: 'aaaa0000-0000-4000-8000-000000000002', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', childIds: ['__proto__'],
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          'aaaa0000-0000-4000-8000-000000000003': {
            v: 1, id: 'aaaa0000-0000-4000-8000-000000000003', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', parentId: 'not-a-valid-id',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          'aaaa0000-0000-4000-8000-000000000004': {
            v: 1, id: 'aaaa0000-0000-4000-8000-000000000004', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
            contextWindow: 1000, cacheHitRate: 0, compactions: 0, activeMs: 0,
            llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 1, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 1, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: 'x', childIds: 'not-an-array',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          'aaaa0000-0000-4000-8000-000000000005': {
            v: 1, id: 'aaaa0000-0000-4000-8000-000000000005', mtime: 1, size: 1, createdAt: 1, updatedAt: 1,
            model: 'm', shortModel: 'm', turns: 1, steps: 1, billedTokens: 1,
            inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, timedOutputTokens: 0, currentPromptTokens: 1,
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

    // Verify persisted insights-cache.json marks c1 deleted and redacts prompt text
    await flushInsightsDiskCacheForTests();
    const rawCache = JSON.parse(readFileSync(join(cacheDir, 'insights-cache.json'), 'utf-8'));
    assert.equal(rawCache.format, 1);
    assert.equal(rawCache.sessions[c1].v, 1);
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

test('Cache Guard notices are excluded from session error counts and token attribution; Insights tracks cache survival & rejects corrupted tuples', async () => {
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

    // 2. Seed insights-cache.json with a frozen deleted session (older calc v=0) + stale live session (v=0),
    // alongside an ignored legacy insights-cache.v7.json -> live rebuilds to v=1, deleted stays frozen
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'insights-cache.v7.json'), '{broken json');
    const dayKey = new Date(now).toISOString().slice(0, 10);
    const cachePath = join(cacheDir, 'insights-cache.json');
    writeFileSync(
      cachePath,
      JSON.stringify({
        format: 1,
        sessions: {
          [deletedId]: {
            v: 0,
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
            timedOutputTokens: 1000,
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
                billedTokens: 5000, inputTokens: 4000, cacheReadTokens: 0, outputTokens: 1000, timedOutputTokens: 1000,
                turns: 1, userTurns: 1, toolCalls: 0, llmCalls: 1, compactions: 0,
                activeMs: 1000, llmMs: 1000, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 1000,
                billedSlices: { system: 4000, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 1000 },
                skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
              },
            },
            hourly: {},
            skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
          [convId]: {
            v: 0,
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
            timedOutputTokens: 0,
            currentPromptTokens: 0,
            contextWindow: 1_000_000,
            cacheHitRate: 0,
            compactions: 0,
            activeMs: 0, llmMs: 0, toolBusyMs: 0, overheadMs: 0, idleCarvedMs: 0, wallMs: 0,
            llmCalls: 0, toolCalls: 0,
            breakdown: emptyBreakdown(),
            billedSlices: { system: 0, checkpoint: 0, user: 0, inject: 0, skill: 0, toolCalls: 0, thinking: 0, answers: 0 },
            lastUser: '', firstSnippet: '',
            daily: {}, hourly: {}, skills: {}, skillTokens: {}, tools: {}, toolTokens: {}, cmds: {}, cmdDurationMs: {}, models: {}, cacheSurvival: {},
          },
        },
      }),
    );

    const ins = buildInsightsSnapshot([root], { preset: 'all' });
    assert.equal(ins.kpis.deletedSessions, 1, 'frozen deleted session ledger must survive calc version upgrade');
    assert.equal(ins.kpis.activeSessions, 1, 'live session must be freshly re-indexed in place');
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

    // Verify single-file disk cache persisted cleanly and rejects invalid tuples (negative / alive+zero > tot) on reload
    await flushInsightsDiskCacheForTests();
    const cacheDisk = JSON.parse(readFileSync(cachePath, 'utf-8'));
    assert.equal(cacheDisk.format, 1);
    assert.equal(cacheDisk.sessions[convId]?.v, 1);
    assert.equal(cacheDisk.sessions[deletedId]?.v, 0);
    assert.ok(cacheDisk.sessions[deletedId]?.deletedAt > 0);
    assert.ok(cacheDisk.sessions[convId]?.cacheSurvival?.gemini);

    // Corrupt a cached tuple with alive + zero > total and negative value -> reload must reject & rebuild clean stats
    cacheDisk.sessions[convId].cacheSurvival.gemini['0-3m'] = [5, 4, 4];
    cacheDisk.sessions[deletedId].cacheSurvival = { gemini: { '0-3m': [5, -1, 0] } };
    writeFileSync(cachePath, JSON.stringify(cacheDisk));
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

    // Verify deleted top-level session with older calc version (v=0) stays frozen and redacted in insights-cache.json
    const frozenDeletedId = '3333cccc-3333-4333-8333-333333333333';
    await flushInsightsDiskCacheForTests();
    writeFileSync(
      join(cacheDir, 'insights-cache.json'),
      JSON.stringify({
        format: 1,
        sessions: {
          [frozenDeletedId]: {
            v: 0,
            id: frozenDeletedId,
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
            timedOutputTokens: 500,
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
            lastUser: 'old deleted',
            firstSnippet: 'old deleted',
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
    const afterCalcUpgrade = buildInsightsSnapshot([root], { preset: 'all' });
    assert.equal(afterCalcUpgrade.kpis.deletedSessions, 1, 'frozen deleted session must stay preserved across calc version bump');
    assert.equal(afterCalcUpgrade.kpis.activeSessions, 1);
    assert.equal(afterCalcUpgrade.kpis.billedTokens, 20_500 + 3_000);
    assert.equal(afterCalcUpgrade.kpis.deletedBilledTokens, 3_000);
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
    const cachePath = join(cacheDir, 'insights-cache.json');
    const cacheDisk = JSON.parse(readFileSync(cachePath, 'utf-8')) as { sessions: Record<string, { isSubagent?: boolean; parentId?: string }> };
    assert.equal(cacheDisk.sessions[topSelfHealId]?.isSubagent, undefined, 'self-healed top-level session must clear persisted isSubagent');
    assert.equal(cacheDisk.sessions[topSelfHealId]?.parentId, undefined, 'self-healed top-level session must clear persisted parentId');

    // Fetch child meta for invokeSubId and call syncSessionIntoInsights on unchanged mtime/size (fast-path)
    await ensureConversationMeta(invokeSubId);
    const subSnap = analyzeConversation(root, invokeSubId, { includeLocalConfig: false });
    assert.ok(subSnap);
    const subSt = statSync(subFile);
    syncSessionIntoInsights(root, invokeSubId, subSnap, subSt.mtimeMs, subSt.size);
    await flushInsightsDiskCacheForTests();
    const cacheAfterFastSync = JSON.parse(readFileSync(cachePath, 'utf-8')) as { sessions: Record<string, { isSubagent?: boolean; parentId?: string }> };
    assert.equal(cacheAfterFastSync.sessions[invokeSubId]?.isSubagent, true, 'syncSessionIntoInsights fast-path must persist confirmed parentConversationId');
    assert.equal(cacheAfterFastSync.sessions[invokeSubId]?.parentId, topSelfHealId, 'syncSessionIntoInsights fast-path must persist parentId');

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
    const cacheFile = join(cacheDir, 'insights-cache.json');
    const cacheRaw = JSON.parse(readFileSync(cacheFile, 'utf-8')) as {
      format: number;
      sessions: Record<
        string,
        { isSubagent?: boolean; parentId?: string; deletedAt?: number; childIds?: string[]; projectName?: string }
      >;
    };
    delete cacheRaw.sessions[sub1Id].isSubagent;
    delete cacheRaw.sessions[sub1Id].parentId;
    cacheRaw.sessions[sub1Id].deletedAt = now;
    // Give swarmWorker a distinct projectName to verify cross-project subagent still credits live owner's project
    cacheRaw.sessions[swarmWorkerId].projectName = 'other-repo';
    // Also inject duplicate childIds on mainId to verify sanitizer deduplicates cleanly
    cacheRaw.sessions[mainId].childIds = [sub1Id, sub1Id, swarmWorkerId];
    writeFileSync(cacheFile, JSON.stringify(cacheRaw));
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

    // Persist cache, then corrupt a model entry by stripping thinkingTokens -> strict loader must reject & rebuild cleanly
    await flushInsightsDiskCacheForTests();
    const cachePath = join(cacheDir, 'insights-cache.json');
    const disk = JSON.parse(readFileSync(cachePath, 'utf-8'));
    assert.equal(disk.format, 1);
    delete disk.sessions[mainId].models['gemini-4-neon-xhigh'].thinkingTokens;
    writeFileSync(cachePath, JSON.stringify(disk));
    resetInsightsStateForTests();
    const rebuilt = buildInsightsSnapshot([root], { preset: 'today' });
    assert.ok(rebuilt.models[0].thinkingTokens > 1_500, 'corrupted model entry must be rejected and rebuilt');

    // Frozen deleted session with older calc version (v=0) stays preserved and refreshes display shortName
    const frozenDelId = 'cccc3333-3333-4333-8333-333333333333';
    writeFileSync(
      cachePath,
      JSON.stringify({
        format: 1,
        sessions: {
          [frozenDelId]: {
            ...disk.sessions[subId],
            v: 0,
            id: frozenDelId,
            isSubagent: undefined,
            parentId: undefined,
            deletedAt: now - 5_000,
            lastUser: '',
            firstSnippet: '',
            models: {
              'gpt-5.4-xhigh': {
                shortName: 'gpt-5.4-xhigh',
                tokens: 5000,
                inputTokens: 4800,
                cacheReadTokens: 0,
                outputTokens: 200,
                timedOutputTokens: 200,
                thinkingTokens: 0,
                llmMs: 1000,
                calls: 1,
              },
            },
            daily: {
              [toLocalDateKey(now)]: {
                ...(Object.values(disk.sessions[subId].daily)[0] as Record<string, unknown>),
                models: {
                  'gpt-5.4-xhigh': {
                    shortName: 'gpt-5.4-xhigh',
                    tokens: 5000,
                    inputTokens: 4800,
                    cacheReadTokens: 0,
                    outputTokens: 200,
                    timedOutputTokens: 200,
                    thinkingTokens: 0,
                    llmMs: 1000,
                    calls: 1,
                  },
                },
              },
            },
          },
        },
      }),
    );
    resetInsightsStateForTests();
    const migrated = buildInsightsSnapshot([root], { preset: 'today' });
    assert.equal(migrated.kpis.deletedSessions, 1, 'frozen deleted session must stay preserved across calc upgrade');
    const migratedGpt = migrated.models.find((m) => m.model === 'gpt-5.4-xhigh');
    assert.equal(migratedGpt?.shortName, 'GPT-5.4 (xhigh)', 'deleted session must refresh display shortName');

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

    // Seed single-file ledger pointing workspaceRoot/projectName at nestedpkg
    writeFileSync(
      join(dataDir, 'insights-cache.json'),
      JSON.stringify({
        format: 1,
        sessions: {
          [convId]: {
            v: 1,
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

    // #1: Seed a pre-calc-upgrade cache (v=0) where the live convId has identical mtime/size but omits checkpoint billing,
    // plus a frozen deleted session (v=0) that must survive the in-place calc upgrade.
    mkdirSync(cacheDir, { recursive: true });
    const staleEntryBase = {
      v: 0,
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
      timedOutputTokens: 2_000,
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
          timedOutputTokens: 2_000,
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
              timedOutputTokens: 2_000,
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
          timedOutputTokens: 2_000,
          thinkingTokens: 0,
          llmMs: 20_000,
          calls: 2,
        },
      },
      cacheSurvival: {},
    };
    writeFileSync(
      join(cacheDir, 'insights-cache.json'),
      JSON.stringify({
        format: 1,
        sessions: {
          [convId]: { ...staleEntryBase, id: convId },
          [delV11Id]: {
            ...staleEntryBase,
            id: delV11Id,
            billedTokens: 9_000,
            inputTokens: 8_000,
            cacheReadTokens: 0,
            outputTokens: 1_000,
            timedOutputTokens: 1_000,
            llmMs: 10_000,
            lastUser: '',
            firstSnippet: '',
            deletedAt: t0 + 40_000,
            daily: {
              [dayKey]: {
                ...staleEntryBase.daily[dayKey],
                billedTokens: 9_000,
                inputTokens: 8_000,
                cacheReadTokens: 0,
                outputTokens: 1_000,
                timedOutputTokens: 1_000,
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
                    timedOutputTokens: 1_000,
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
                timedOutputTokens: 1_000,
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

    // #1 + #5 + #8: Without forceRefresh, stale live entry (v=0) recomputes checkpoint billing in place,
    // frozen deleted entry stays preserved, TPS stays at 100 tok/s, and firstSnippet is exposed for search.
    const ins = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: false });
    assert.equal(ins.kpis.deletedSessions, 1, 'frozen deleted session must stay preserved during calc upgrade');
    assert.equal(ins.kpis.deletedBilledTokens, 9_000);
    // Live session: 301k + 305k (checkpoint) + 21k = 627k; plus 9k deleted = 636k
    assert.equal(ins.kpis.billedTokens, 627_000 + 9_000, 'live session must re-index checkpoint billing on calc upgrade');
    // Timed outputs: 2,000 (live, 20s) + 1,000 (deleted session, 10s) = 3,000 / 30s = 100 tok/s
    assert.equal(ins.timing.tps, 100, 'Insights overall TPS must exclude untimed checkpoint output');
    const proModel = ins.models.find((m) => m.model === 'gemini-3-pro');
    assert.ok(proModel);
    assert.equal(proModel.tps, 100, 'Insights per-model TPS must exclude untimed checkpoint output');
    assert.equal('timedOutputTokens' in proModel, false, 'internal timedOutputTokens must not leak onto InsightsModelRow');

    const card = ins.sessions.find((s) => s.id === convId);
    assert.ok(card);
    assert.ok(card.firstSnippet?.includes('ALPHA_ORIGIN'), 'InsightsSessionCard must carry firstSnippet for search');
    assert.ok(card.lastUser.includes('OMEGA_LATEST'));

    // Strict schema check: stripping timedOutputTokens from insights-cache.json forces reject & rebuild
    await flushInsightsDiskCacheForTests();
    const cachePath = join(cacheDir, 'insights-cache.json');
    const cacheDisk = JSON.parse(readFileSync(cachePath, 'utf-8'));
    assert.equal(cacheDisk.format, 1);
    assert.equal(cacheDisk.sessions[convId]?.v, 1);
    assert.equal(cacheDisk.sessions[delV11Id]?.v, 0);
    delete cacheDisk.sessions[convId].timedOutputTokens;
    writeFileSync(cachePath, JSON.stringify(cacheDisk));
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

test('Single-file cache in-place calc upgrade: rebuilds stale live entries, preserves deleted sessions, and guards unreadable brain dir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-single-cache-upgrade-'));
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

    // Index both sessions first, then mark both entries as an older calc version (v=0) in insights-cache.json
    // and delete deletedId's transcript between restarts while keeping brain/ readable.
    writeTx(deletedId, 800_000, 40_600, 'secret deleted prompt');
    writeTx(liveId, 10_000, 500, 'hello live');
    buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: true });
    await flushInsightsDiskCacheForTests();

    const cachePath = join(cacheDir, 'insights-cache.json');
    const disk = JSON.parse(readFileSync(cachePath, 'utf-8'));
    assert.equal(disk.format, 1);
    disk.sessions[deletedId].v = 0;
    disk.sessions[liveId].v = 0;
    // Simulate a stale v=0 live value with identical mtime/size so we prove liveId actually rebuilds to v=1
    disk.sessions[liveId].billedTokens = 999_999;
    const liveDay = Object.keys(disk.sessions[liveId].daily)[0];
    disk.sessions[liveId].daily[liveDay].billedTokens = 999_999;
    delete disk.sessions[deletedId].deletedAt;
    writeFileSync(cachePath, JSON.stringify(disk));

    // Remove deletedId from disk before next boot
    rmSync(join(brainDir, deletedId), { recursive: true, force: true });
    invalidateConversationDirCache();

    // Failure boundary: unreadable/missing brain dir must NOT mark sessions deleted or overwrite cache
    resetInsightsStateForTests();
    const missingBrainAppData = join(root, 'missing-appdata');
    mkdirSync(missingBrainAppData, { recursive: true });
    const insMissing = buildInsightsSnapshot([missingBrainAppData], { preset: 'all', forceRefresh: false });
    assert.equal(insMissing.kpis.deletedSessions, 0, 'unreadable brain dir must not prematurely mark sessions deleted');
    await flushInsightsDiskCacheForTests();
    const afterMissingDisk = JSON.parse(readFileSync(cachePath, 'utf-8'));
    assert.equal(afterMissingDisk.sessions[deletedId]?.deletedAt, undefined, 'unreadable brain dir must keep disk cache untouched');
    assert.equal(afterMissingDisk.sessions[liveId]?.v, 0);

    // Once the real brain dir is readable, deletedId reconciles to deletedAt (frozen v=0) and liveId recomputes to v=1
    resetInsightsStateForTests();
    const ins = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: false });
    assert.equal(ins.kpis.deletedSessions, 1, 'session deleted between restarts must be preserved as frozen deleted ledger');
    assert.equal(ins.kpis.deletedBilledTokens, 840_600);
    // Live session rebuilt fresh from transcript (10,500), NOT stale v=0 (999,999)
    assert.equal(ins.kpis.billedTokens, 840_600 + 10_500);
    assert.equal(ins.backfill.indexed, 1);

    await flushInsightsDiskCacheForTests();
    const upgraded = JSON.parse(readFileSync(cachePath, 'utf-8'));
    assert.equal(upgraded.format, 1);
    assert.equal(upgraded.sessions[liveId]?.v, 1);
    assert.equal(upgraded.sessions[liveId]?.billedTokens, 10_500);
    assert.equal(upgraded.sessions[deletedId]?.v, 0);
    assert.ok(upgraded.sessions[deletedId]?.deletedAt > 0);
    assert.equal(upgraded.sessions[deletedId]?.lastUser, '');
    assert.equal(upgraded.sessions[deletedId]?.firstSnippet, '');

    // Verify syncSessionIntoInsights also upgrades stale v=0 live entries even when mtime/size are unchanged
    upgraded.sessions[liveId].v = 0;
    upgraded.sessions[liveId].billedTokens = 777_777;
    writeFileSync(cachePath, JSON.stringify(upgraded));
    resetInsightsStateForTests();
    const liveFile = join(brainDir, liveId, '.system_generated', 'logs', 'transcript.jsonl');
    const liveSt = statSync(liveFile);
    const liveSnap = analyzeConversation(appData, liveId, { includeLocalConfig: false });
    assert.ok(liveSnap);
    syncSessionIntoInsights(appData, liveId, liveSnap, liveSt.mtimeMs, liveSt.size);
    await flushInsightsDiskCacheForTests();
    const afterSync = JSON.parse(readFileSync(cachePath, 'utf-8'));
    assert.equal(afterSync.sessions[liveId]?.v, 1);
    assert.equal(afterSync.sessions[liveId]?.billedTokens, 10_500);

    // Async stale-v backfill (>4 live sessions): first 4 upgrade synchronously, remaining upgrade in background slices
    const extraIds = [
      '33333333-3333-4333-8333-333333333331',
      '33333333-3333-4333-8333-333333333332',
      '33333333-3333-4333-8333-333333333333',
      '33333333-3333-4333-8333-333333333334',
      '33333333-3333-4333-8333-333333333335',
    ];
    for (const eid of extraIds) writeTx(eid, 2_000, 100, `extra ${eid}`);
    invalidateConversationDirCache();
    let seededAll = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: true });
    for (let i = 0; i < 30 && seededAll.backfill.running; i++) {
      await new Promise((r) => setTimeout(r, 25));
      seededAll = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: false });
    }
    await flushInsightsDiskCacheForTests();
    const allSixDisk = JSON.parse(readFileSync(cachePath, 'utf-8'));
    for (const sid of [liveId, ...extraIds]) {
      allSixDisk.sessions[sid].v = 0;
      allSixDisk.sessions[sid].billedTokens = 888_888;
    }
    writeFileSync(cachePath, JSON.stringify(allSixDisk));
    resetInsightsStateForTests();
    const midUpgrade = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: false });
    assert.equal(midUpgrade.backfill.total, 6);
    assert.equal(midUpgrade.backfill.indexed, 4, 'only the 4 synchronously upgraded v=1 entries count as indexed before async backfill completes');
    assert.equal(midUpgrade.backfill.running, true);
    let doneUpgrade = midUpgrade;
    for (let i = 0; i < 30 && doneUpgrade.backfill.running; i++) {
      await new Promise((r) => setTimeout(r, 25));
      doneUpgrade = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: false });
    }
    assert.equal(doneUpgrade.backfill.running, false);
    assert.equal(doneUpgrade.backfill.indexed, 6, 'all 6 live entries must finish upgrading to v=1');
    await flushInsightsDiskCacheForTests();
    const afterAsync = JSON.parse(readFileSync(cachePath, 'utf-8'));
    for (const sid of [liveId, ...extraIds]) {
      assert.equal(afterAsync.sessions[sid]?.v, 1);
      assert.notEqual(afterAsync.sessions[sid]?.billedTokens, 888_888);
    }

    // Breaking format change: wrong outer format discards old cache cleanly and overwrites insights-cache.json in place
    writeFileSync(
      cachePath,
      JSON.stringify({
        format: 999,
        sessions: upgraded.sessions,
      }),
    );
    resetInsightsStateForTests();
    let afterFormatReset = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: false });
    for (let i = 0; i < 30 && afterFormatReset.backfill.running; i++) {
      await new Promise((r) => setTimeout(r, 25));
      afterFormatReset = buildInsightsSnapshot([appData], { preset: 'all', forceRefresh: false });
    }
    assert.equal(afterFormatReset.kpis.deletedSessions, 0, 'incompatible format must discard old file cleanly');
    assert.equal(afterFormatReset.kpis.activeSessions, 6);
    assert.equal(afterFormatReset.kpis.billedTokens, 10_500 + extraIds.length * 2_100);
    await flushInsightsDiskCacheForTests();
    const rewritten = JSON.parse(readFileSync(cachePath, 'utf-8'));
    assert.equal(rewritten.format, 1);
    assert.equal(rewritten.sessions[liveId]?.v, 1);
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR round-6 (#10 & #11): >16w trend sets trendTruncated and tool/skill totals include beyond top 15', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr6-rule-insights-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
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

test('CR round-8 (#3 & #12): shared worktrees dir keeps independent repos separate in Insights projects', async () => {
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

test('buildInsightsSnapshot slices cross-day session card metrics in today range while preserving lifetime all range', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-crossday-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  resetConversationServiceForTests();
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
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
    resetInsightsStateForTests();
    resetConversationServiceForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    rmSync(root, { recursive: true, force: true });
  }
});

test('sibling Git worktree merges into main repo project and survives removal while nested submodules stay separate', async () => {
  const root = mkdtempSync(join(process.cwd(), '.agy-test-wt-sibling-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  resetConversationServiceForTests();
  resetInsightsStateForTests();
  invalidateConversationDirCache();

  try {
    const mainRepo = join(root, 'my-repo');
    const siblingWt = join(root, 'my-repo-feat');
    const relWt = join(root, 'my-repo-rel');
    const nestedWt = join(mainRepo, '.worktrees', 'topic');
    const subMod = join(mainRepo, 'vendor', 'lib-a');
    const nestedSubMod = join(nestedWt, 'vendor', 'lib-b');

    mkdirSync(join(mainRepo, '.git', 'worktrees', 'my-repo-feat'), { recursive: true });
    mkdirSync(join(mainRepo, '.git', 'worktrees', 'my-repo-rel'), { recursive: true });
    mkdirSync(join(mainRepo, '.git', 'worktrees', 'topic', 'modules', 'vendor', 'lib-b'), { recursive: true });
    mkdirSync(join(mainRepo, '.git', 'modules', 'lib-a'), { recursive: true });
    writeFileSync(join(mainRepo, '.git', 'worktrees', 'my-repo-feat', 'commondir'), '../..\n');
    writeFileSync(join(mainRepo, '.git', 'worktrees', 'my-repo-rel', 'commondir'), '../..\n');
    writeFileSync(join(mainRepo, '.git', 'worktrees', 'topic', 'commondir'), '../..\n');
    writeFileSync(join(mainRepo, 'index.ts'), 'export const main = 1;\n');

    mkdirSync(siblingWt, { recursive: true });
    writeFileSync(join(siblingWt, '.git'), `gitdir: ${join(mainRepo, '.git', 'worktrees', 'my-repo-feat')}\n`);
    writeFileSync(join(siblingWt, 'index.ts'), 'export const wt = 2;\n');

    mkdirSync(relWt, { recursive: true });
    writeFileSync(join(relWt, '.git'), 'gitdir: ../my-repo/.git/worktrees/my-repo-rel\n');
    writeFileSync(join(relWt, 'index.ts'), 'export const rel = 3;\n');

    mkdirSync(nestedWt, { recursive: true });
    writeFileSync(join(nestedWt, '.git'), 'gitdir: ../../.git/worktrees/topic\n');
    writeFileSync(join(nestedWt, 'index.ts'), 'export const nested = 4;\n');

    // Submodules use `.git` files without `commondir` and must NOT collapse into parent repo,
    // even when nested inside `.worktrees/<topic>/...`.
    mkdirSync(subMod, { recursive: true });
    writeFileSync(join(subMod, '.git'), 'gitdir: ../../.git/modules/lib-a\n');
    writeFileSync(join(subMod, 'index.ts'), 'export const sub = 5;\n');

    mkdirSync(nestedSubMod, { recursive: true });
    writeFileSync(join(nestedSubMod, '.git'), 'gitdir: ../../../../.git/worktrees/topic/modules/vendor/lib-b\n');
    writeFileSync(join(nestedSubMod, 'index.ts'), 'export const nestedSub = 6;\n');

    assert.equal(canonicalProjectPathFromWorkspaceRoot(mainRepo), mainRepo);
    assert.equal(canonicalProjectPathFromWorkspaceRoot(siblingWt), mainRepo);
    assert.equal(canonicalProjectPathFromWorkspaceRoot(relWt), mainRepo);
    assert.equal(canonicalProjectPathFromWorkspaceRoot(nestedWt), mainRepo);
    assert.equal(canonicalProjectPathFromWorkspaceRoot(subMod), subMod);
    assert.equal(canonicalProjectPathFromWorkspaceRoot(nestedSubMod), nestedSubMod);

    const appData = join(root, 'app');
    const now = Date.now();
    const iso = (offsetMs: number) => new Date(now - offsetMs).toISOString();
    const writeSession = (convId: string, filePath: string, inputTokens: number) => {
      const dir = join(appData, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'transcript.jsonl');
      writeFileSync(
        file,
        [
          { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: iso(30_000), content: 'read file' },
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: iso(29_000),
            model: 'gemini-3-pro',
            input_tokens: inputTokens,
            output_tokens: 10,
            tool_calls: [{ name: 'read_file', args: { Path: filePath } }],
          },
          { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(29_000), content: 'ok' },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
      return file;
    };

    const mainConv = 'bbbb9999-9999-4999-8999-000000000001';
    const wtConv = 'bbbb9999-9999-4999-8999-000000000002';
    const nestedWtConv = 'bbbb9999-9999-4999-8999-000000000003';
    const nestedSubConv = 'bbbb9999-9999-4999-8999-000000000004';
    writeSession(mainConv, join(mainRepo, 'index.ts'), 100);
    const wtTranscript = writeSession(wtConv, join(siblingWt, 'index.ts'), 200);
    writeSession(nestedWtConv, join(nestedWt, 'index.ts'), 150);
    writeSession(nestedSubConv, join(nestedSubMod, 'index.ts'), 300);

    let ins = buildInsightsSnapshot([appData], { preset: '7d', forceRefresh: true });
    for (let attempt = 0; attempt < 20 && ins.backfill.running; attempt++) {
      await new Promise((r) => setTimeout(r, 25));
      ins = buildInsightsSnapshot([appData], { preset: '7d' });
    }

    assert.equal(ins.projects.length, 2, 'worktrees merge into main repo while nested submodule stays separate');
    const mainProj = ins.projects.find((p) => p.key === mainRepo);
    const subProj = ins.projects.find((p) => p.key === nestedSubMod);
    assert.ok(mainProj && subProj);
    assert.equal(mainProj.name, 'my-repo');
    assert.equal(mainProj.sessions, 3);
    assert.equal(mainProj.tokens, 480);
    assert.equal(subProj.name, 'lib-b');
    assert.equal(subProj.sessions, 1);
    assert.equal(subProj.tokens, 310);

    const wtSess = ins.sessions.find((s) => s.id === wtConv);
    const nestedWtSess = ins.sessions.find((s) => s.id === nestedWtConv);
    const nestedSubSess = ins.sessions.find((s) => s.id === nestedSubConv);
    assert.ok(wtSess && nestedWtSess && nestedSubSess);
    assert.equal(wtSess.projectKey, mainRepo);
    assert.equal(wtSess.projectPath, mainRepo);
    assert.equal(nestedWtSess.projectKey, mainRepo);
    assert.equal(nestedSubSess.projectKey, nestedSubMod);
    assert.equal(nestedSubSess.project, 'lib-b');

    // Remove the sibling worktree on disk, then verify in-memory refresh, syncSessionIntoInsights,
    // and full disk-cache reload all keep the historical worktree session grouped with mainRepo.
    await flushInsightsDiskCacheForTests();
    rmSync(siblingWt, { recursive: true, force: true });

    const afterRemove = buildInsightsSnapshot([appData], { preset: '7d' });
    const mainAfterRemove = afterRemove.projects.find((p) => p.key === mainRepo);
    assert.equal(afterRemove.projects.length, 2);
    assert.equal(mainAfterRemove?.sessions, 3);
    assert.equal(mainAfterRemove?.tokens, 480);

    const wtSnap = analyzeConversation(appData, wtConv, { includeLocalConfig: false });
    assert.ok(wtSnap);
    const wtStat = statSync(wtTranscript);
    syncSessionIntoInsights(appData, wtConv, wtSnap, wtStat.mtimeMs, wtStat.size);

    // Manual forceRefresh re-indexes all sessions; removed sibling worktree must keep its mainRepo attribution.
    let afterForce = buildInsightsSnapshot([appData], { preset: '7d', forceRefresh: true });
    for (let attempt = 0; attempt < 20 && afterForce.backfill.running; attempt++) {
      await new Promise((r) => setTimeout(r, 25));
      afterForce = buildInsightsSnapshot([appData], { preset: '7d' });
    }
    const mainAfterForce = afterForce.projects.find((p) => p.key === mainRepo);
    const forcedWtSess = afterForce.sessions.find((s) => s.id === wtConv);
    assert.equal(afterForce.projects.length, 2, 'forceRefresh must not split removed sibling worktree out');
    assert.equal(mainAfterForce?.sessions, 3);
    assert.equal(mainAfterForce?.tokens, 480);
    assert.equal(forcedWtSess?.projectKey, mainRepo);
    assert.equal(forcedWtSess?.project, 'my-repo');
    assert.equal(forcedWtSess?.projectPath, mainRepo);
    await flushInsightsDiskCacheForTests();

    resetInsightsStateForTests();
    resetConversationServiceForTests();
    invalidateConversationDirCache();

    const afterReload = buildInsightsSnapshot([appData], { preset: '7d' });
    const mainAfterReload = afterReload.projects.find((p) => p.key === mainRepo);
    const reloadedWtSess = afterReload.sessions.find((s) => s.id === wtConv);
    assert.equal(afterReload.projects.length, 2, 'reloaded disk cache must not split removed sibling worktree out');
    assert.equal(mainAfterReload?.sessions, 3);
    assert.equal(mainAfterReload?.tokens, 480);
    assert.equal(reloadedWtSess?.projectKey, mainRepo);
    assert.equal(reloadedWtSess?.project, 'my-repo');
    assert.equal(reloadedWtSess?.projectPath, mainRepo);
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    resetConversationServiceForTests();
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('upgrading with existing v12 index seeds historical auto-compaction thresholds once in background', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-upgrade-seed-'));
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  try {
    const appData1 = join(root, 'app1');
    const appData2 = join(root, 'app2');
    const cacheDir = join(root, 'cache');
    const pluginDataDir = join(root, 'plugin-data');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = cacheDir;
    process.env.PLUGIN_DATA = pluginDataDir;
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    const nowIso = new Date().toISOString();
    const convAuto = '11111111-1111-4111-8111-111111111111';
    const convManual = '22222222-2222-4222-8222-222222222222';
    const convPlain = '33333333-3333-4333-8333-333333333333';
    const convActive = '44444444-4444-4444-8444-444444444444';

    const writeConv = (base: string, id: string, lines: string[], mtimeSec: number) => {
      const dir = join(base, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'transcript_full.jsonl');
      writeFileSync(file, lines.join('\n') + '\n', 'utf-8');
      utimesSync(file, mtimeSec, mtimeSec);
    };

    const autoLines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Auto compact session' }),
      JSON.stringify({
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
        model: 'gemini-4-neon-high', input_tokens: 16_000, cache_read_tokens: 500_000, output_tokens: 400, content: 'working',
      }),
      JSON.stringify({
        step_index: 2, type: 'CHECKPOINT', status: 'DONE', created_at: nowIso,
        model: 'gemini-4-neon-high', input_tokens: 516_000, output_tokens: 300, content: 'summary',
      }),
      JSON.stringify({
        step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
        model: 'gemini-4-neon-high', input_tokens: 4_000, cache_read_tokens: 80_000, output_tokens: 200, content: 'after',
      }),
    ];
    const manualLines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Manual compact session' }),
      JSON.stringify({
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
        model: 'gemini-4-neon', input_tokens: 10_000, cache_read_tokens: 440_000, output_tokens: 300, content: 'working',
      }),
      JSON.stringify({
        step_index: 2, type: 'USER_INPUT', status: 'DONE', created_at: nowIso,
        content: '<USER_REQUEST>\n/compact \n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 3, type: 'CHECKPOINT', status: 'DONE', created_at: nowIso,
        model: 'gemini-4-neon', input_tokens: 450_000, output_tokens: 200, content: 'manual summary',
      }),
    ];
    const plainLines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Plain session' }),
      JSON.stringify({
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
        model: 'gemini-4-neon', input_tokens: 2_000, cache_read_tokens: 20_000, output_tokens: 100, content: 'done',
      }),
    ];
    const activeLines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Active other model' }),
      JSON.stringify({
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso,
        model: 'gemini-4-carbon', input_tokens: 15_000, cache_read_tokens: 500_000, output_tokens: 300, content: 'working',
      }),
      JSON.stringify({
        step_index: 2, type: 'CHECKPOINT', status: 'DONE', created_at: nowIso,
        model: 'gemini-4-carbon', input_tokens: 515_000, output_tokens: 200, content: 'summary',
      }),
    ];

    const t0 = Math.floor(Date.now() / 1000) - 60;
    for (const base of [appData1, appData2]) {
      writeConv(base, convAuto, autoLines, t0);
      writeConv(base, convManual, manualLines, t0 + 1);
      writeConv(base, convPlain, plainLines, t0 + 2);
      writeConv(base, convActive, activeLines, t0 + 3);
    }

    // Step 1: Build a complete v12 disk index (simulating pre-Phase-2 version)
    let prep = buildInsightsSnapshot([appData1], { preset: '7d' });
    for (let i = 0; i < 30 && prep.backfill.running; i++) {
      await new Promise((r) => setTimeout(r, 25));
      prep = buildInsightsSnapshot([appData1], { preset: '7d' });
    }
    await flushInsightsDiskCacheForTests();

    // Step 2: Simulate upgrade restart (cold parseCache via appData2 with identical mtime/size),
    // and also simulate an active session writing 1 unseeded observation before Insights warmup runs.
    const storePath = compactionThresholdsPath();
    if (existsSync(storePath)) rmSync(storePath, { force: true });
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    // Active session writes one model without historySeeded=true
    const activeSnap = analyzeConversation(appData2, convActive, { includeLocalConfig: false });
    assert.ok(activeSnap);
    await flushInsightsDiskCacheForTests();
    assert.equal(resolveCompactionThreshold('gemini-4-carbon', 1_000_000, 65_536).source, 'observed');
    assert.equal(resolveCompactionThreshold('gemini-4-neon', 1_000_000, 65_536).source, 'estimated');

    // Reload from disk (still unseeded) and open Insights WITHOUT forceRefresh
    resetInsightsStateForTests();
    invalidateConversationDirCache();
    let snap = buildInsightsSnapshot([appData2], { preset: '7d', forceRefresh: false });
    for (let i = 0; i < 30 && snap.backfill.running; i++) {
      await new Promise((r) => setTimeout(r, 25));
      snap = buildInsightsSnapshot([appData2], { preset: '7d', forceRefresh: false });
    }
    await flushInsightsDiskCacheForTests();

    const neon = resolveCompactionThreshold('gemini-4-neon', 1_000_000, 65_536);
    assert.equal(neon.source, 'observed', 'background upgrade seed must calibrate indexed compaction sessions');
    assert.equal(neon.threshold, 516_000);
    assert.equal(neon.samples, 1, 'manual /compact session must still be excluded');

    const carbon = resolveCompactionThreshold('gemini-4-carbon', 1_000_000, 65_536);
    assert.equal(carbon.source, 'observed');
    assert.equal(carbon.threshold, 515_000);

    const diskPayload = JSON.parse(readFileSync(storePath, 'utf-8')) as { historySeeded?: boolean };
    assert.equal(diskPayload.historySeeded, true, 'completed upgrade seed must persist historySeeded marker');

    // Step 3: Next restart must NOT re-trigger background seeding when files are unchanged
    resetInsightsStateForTests();
    invalidateConversationDirCache();
    const afterRestart = buildInsightsSnapshot([appData2], { preset: '7d', forceRefresh: false });
    assert.equal(afterRestart.backfill.running, false, 'subsequent restart must skip already-seeded history');
    assert.equal(resolveCompactionThreshold('gemini-4-neon', 1_000_000, 65_536).threshold, 516_000);
  } finally {
    await flushInsightsDiskCacheForTests();
    resetInsightsStateForTests();
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    rmSync(root, { recursive: true, force: true });
  }
});

test('cacheSurvival uses min(prev, curr) prefix retention and excludes pre-outcome rewind, ephemeral, and Gemini raster media', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctx-surv-clean-'));
  const prevCacheDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(root, 'cache');
    resetInsightsStateForTests();
    invalidateConversationDirCache();

    const baseMs = Date.now() - 240 * 60_000;
    const atMin = (m: number) => new Date(baseMs + m * 60_000).toISOString();

    const geminiId = 'dddddddd-1111-4111-8111-111111111111';
    const geminiDir = join(root, 'brain', geminiId, '.system_generated', 'logs');
    mkdirSync(geminiDir, { recursive: true });
    const geminiLines = [
      // #1: baseline 60k
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: atMin(0), content: 'start' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(0),
        model: 'gemini-3-pro', input_tokens: 60_000, cache_read_tokens: 0, output_tokens: 100,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/giant.log' } }],
      },
      // #2 (+1m, 0-3m): huge file read -> total 358k, cache 58k (58/358=16% < 20%, but 58/min(60,358)=96.7% >= 20% => ALIVE)
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: atMin(1), content: 'giant file' },
      {
        step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(1),
        model: 'gemini-3-pro', input_tokens: 300_000, cache_read_tokens: 58_000, output_tokens: 100,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
      },
      // #3 (+1m, 0-3m): normal mid-turn tool step with cache=0 -> MUST stay counted as dead+zero (unbiased)
      { step_index: 4, type: 'GENERIC', status: 'DONE', created_at: atMin(2), content: 'ok' },
      {
        step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(2),
        model: 'gemini-3-pro', input_tokens: 360_000, cache_read_tokens: 0, output_tokens: 100,
        content: 'evicted mid-turn',
      },
      // #4 (+4m, 3-10m): rewind 360k -> 100k -> EXCLUDED
      { step_index: 6, type: 'USER_INPUT', status: 'DONE', created_at: atMin(6), content: 'rewound' },
      {
        step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(6),
        model: 'gemini-3-pro', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 100,
        content: 'after rewind',
      },
      // #5 (+12m, 10-20m): ephemeral injection with WARM cache hit -> STILL EXCLUDED (proves pre-outcome symmetry)
      { step_index: 8, type: 'EPHEMERAL_MESSAGE', status: 'DONE', source: 'SYSTEM_SDK', created_at: atMin(18), content: 'sys' },
      {
        step_index: 9, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(18),
        model: 'gemini-3-pro', input_tokens: 5_000, cache_read_tokens: 100_000, output_tokens: 100,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/screen.png' } }],
      },
      // #6 (+25m, 20-30m): Gemini raster image via read_file -> EXCLUDED
      { step_index: 10, type: 'GENERIC', status: 'DONE', created_at: atMin(43), content: '[image]' },
      {
        step_index: 11, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(43),
        model: 'gemini-3-pro', input_tokens: 110_000, cache_read_tokens: 0, output_tokens: 100,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/icon.svg' } }],
      },
      // #7 (+35m, 30-45m): Gemini .svg (text, not raster) -> RETAINED (alive=1)
      { step_index: 12, type: 'GENERIC', status: 'DONE', created_at: atMin(78), content: '<svg/>' },
      {
        step_index: 13, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(78),
        model: 'gemini-3-pro', input_tokens: 10_000, cache_read_tokens: 105_000, output_tokens: 100,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/missing.png' } }],
      },
      // #8 (+65m, >60m): failed Gemini raster read_file -> NOT excluded (retained as alive=0, zero=1)
      { step_index: 14, type: 'GENERIC', status: 'ERROR', created_at: atMin(143), error: 'ENOENT' },
      {
        step_index: 15, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(143),
        model: 'gemini-3-pro', input_tokens: 118_000, cache_read_tokens: 0, output_tokens: 100,
        content: 'read error handled',
      },
      // #9 (+50m, 45-60m): Gemini USER_INPUT with media attachment -> EXCLUDED
      {
        step_index: 16, type: 'USER_INPUT', status: 'DONE', created_at: atMin(193),
        content: 'see image', media: [{ mime_type: 'image/png', name: 'a.png' }],
      },
      {
        step_index: 17, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(193),
        model: 'gemini-3-pro', input_tokens: 120_000, cache_read_tokens: 0, output_tokens: 100,
        content: 'saw image',
      },
    ];
    writeFileSync(join(geminiDir, 'transcript_full.jsonl'), geminiLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    // Non-Gemini session reading raster image must NOT be excluded
    const claudeId = 'eeeeeeee-2222-4222-8222-222222222222';
    const claudeDir = join(root, 'brain', claudeId, '.system_generated', 'logs');
    mkdirSync(claudeDir, { recursive: true });
    const claudeLines = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: atMin(0), content: 'start' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(0),
        model: 'claude-opus-4-6', input_tokens: 60_000, cache_read_tokens: 0, output_tokens: 100,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/screen.png' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: atMin(2), content: '[image]' },
      {
        step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: atMin(2),
        model: 'claude-opus-4-6', input_tokens: 5_000, cache_read_tokens: 60_000, output_tokens: 100,
        content: 'claude ok',
      },
    ];
    writeFileSync(join(claudeDir, 'transcript_full.jsonl'), claudeLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const ins = buildInsightsSnapshot([root], { preset: 'all', forceRefresh: true });
    assert.ok(ins.cacheSurvival);
    assert.equal(ins.cacheSurvival.total, 5);

    const gemGroup = ins.cacheSurvival.byModel.find((g) => g.family === 'gemini');
    assert.ok(gemGroup);
    assert.equal(gemGroup.total, 4);
    const gemB = (key: string) => gemGroup.buckets.find((b) => b.key === key);
    assert.equal(gemB('0-3m')?.total, 2, 'large file read + mid-turn miss must both be retained');
    assert.equal(gemB('0-3m')?.alive, 1, 'large file read must count as alive via min(prev, curr)');
    assert.equal(gemB('0-3m')?.zero, 1, 'mid-turn cache=0 must remain unbiased in survival curve');
    assert.equal(gemB('3-10m')?.total, 0, 'rewind must be excluded');
    assert.equal(gemB('10-20m')?.total, 0, 'ephemeral must be excluded even on a warm cache hit');
    assert.equal(gemB('20-30m')?.total, 0, 'Gemini raster read_file must be excluded');
    assert.equal(gemB('30-45m')?.total, 1, 'Gemini svg read_file must be retained');
    assert.equal(gemB('30-45m')?.alive, 1);
    assert.equal(gemB('45-60m')?.total, 0, 'Gemini user media attachment must be excluded');
    assert.equal(gemB('>60m')?.total, 1, 'failed Gemini raster read_file must NOT be excluded');
    assert.equal(gemB('>60m')?.zero, 1);

    const claudeGroup = ins.cacheSurvival.byModel.find((g) => g.family === 'claude');
    assert.ok(claudeGroup);
    assert.equal(claudeGroup.total, 1);
    assert.equal(claudeGroup.buckets.find((b) => b.key === '0-3m')?.alive, 1);
  } finally {
    resetInsightsStateForTests();
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevCacheDir;
    rmSync(root, { recursive: true, force: true });
  }
});
