import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeConversation,
  getLocalConfigRef,
  loadRuleDetail,
  loadStepDetail,
  parseTranscriptBuffer,
  peekConversationPromptSnippet,
  peekConversationWorkspaceRoot,
  projectNameFromWorkspaceRoot,
  resolveProjectDisplay,
} from '../src/server/transcript/index.ts';
import { fmtDuration } from '../src/shared/format.ts';
import {
  collectWorkspaceDirs,
  HOST_RULE_MAX_INLINE_BYTES,
  HOST_RULES_AGGREGATE_BUDGET_TOKENS,
  inferWorkspaceRoots,
} from '../src/server/workspaceConfig.ts';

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

test('CR round-6 (#6): rule mtimeMs tracks same-length edits in getLocalConfigRef and loadRuleDetail', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cr6-rule-mtime-'));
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

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getLocalConfigRef discovers uppercase .MD rule files', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-upper-md-'));
  try {
    const wsDir = join(root, 'ws-rules');
    mkdirSync(join(wsDir, '.agent', 'rules'), { recursive: true });
    writeFileSync(join(wsDir, '.agent', 'rules', 'UPPER.MD'), '# Uppercase rule\nAlways verify.');
    const cfg = getLocalConfigRef([wsDir], true);
    assert.ok(
      cfg.rules.some((r) => r.path.endsWith('UPPER.MD')),
      'uppercase .MD rule file must be discovered',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
