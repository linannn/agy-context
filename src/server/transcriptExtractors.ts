import type {
  CommandRecord,
  ContextEventRecord,
  FileOpRecord,
  MilestoneRecord,
  RequestRecord,
  SubagentRef,
  TallyItem,
} from '../shared/types.ts';
import { extractCommandRecords } from './commandParser.ts';
import { extractFileOps } from './fileOpsParser.ts';
import { UUID_RE } from './transcriptIO.ts';
import {
  isCanceledStatus,
  stepDisplayTokens,
  type InternalStep,
} from './transcriptSteps.ts';

const SUBAGENT_CONV_ID_RE =
  /(?:"conversationId"|conversationId)\s*[:=]\s*"?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"?/i;

export interface StepArtifactsResult {
  fileOps: FileOpRecord[];
  commands: CommandRecord[];
  toolTally: TallyItem[];
  commandTally: TallyItem[];
  skillTally: TallyItem[];
  mcpTally: TallyItem[];
  toolCallsCount: number;
  skillCallsCount: number;
  fileReads: number;
  fileWrites: number;
  fileSearches: number;
  fileImages: number;
  subagents: SubagentRef[];
  humanInputs: number;
  answers: number;
  errorCount: number;
}

export function extractStepArtifacts(params: {
  steps: readonly InternalStep[];
  requests: readonly RequestRecord[];
  stepToTurnStep: ReadonlyMap<number, { turn: number; step: number }>;
  events: ContextEventRecord[];
  milestones: MilestoneRecord[];
}): StepArtifactsResult {
  const { steps, requests, stepToTurnStep, events, milestones } = params;
  const fileOps: FileOpRecord[] = [];
  const commands: CommandRecord[] = [];

  // Pass 5: Extract FileOps, Commands, Tallies, Subagents, Skill/Agent/Error events
  const toolGroups = new Map<string, TallyItem>();
  const cmdGroups = new Map<string, TallyItem>();
  const skillGroups = new Map<string, TallyItem>();
  const mcpGroups = new Map<string, TallyItem>();
  const subagents: SubagentRef[] = [];

  let humanInputs = 0;
  let answers = 0;
  let errorCount = 0;
  const fileUriCache = new Map<string, string | null>();

  for (const s of steps) {
    if (s.type === 'USER_INPUT') humanInputs++;
    if (s.type === 'PLANNER_RESPONSE' && s.assistantKind === 'answer') {
      answers++;
    }
    if (s.hasError) errorCount++;

    if (s.type !== 'GENERIC') continue;
    const tc = s.matchedTool;
    const tName = tc?.name || 'tool';
    const ts = stepToTurnStep.get(s.stepIndex) || { turn: s.turn, step: 0 };

    // Tool tally (full session)
    const tg = toolGroups.get(tName) || {
      name: tName,
      count: 0,
      tokens: 0,
      errors: 0,
      lastTime: s.time,
      mcpServer: s.mcpServer || undefined,
    };
    const stepTok = stepDisplayTokens(s);
    tg.count += 1;
    tg.tokens += stepTok;
    if (s.hasError) tg.errors = (tg.errors || 0) + 1;
    tg.lastTime = Math.max(tg.lastTime || 0, s.time);
    toolGroups.set(tName, tg);

    if (s.skillName) {
      const sg = skillGroups.get(s.skillName) || {
        name: s.skillName,
        count: 0,
        tokens: 0,
        path: String(tc?.args?.Path || tc?.args?.AbsolutePath || tc?.args?.TargetFile || tc?.args?.path || ''),
        lastTime: s.time,
      };
      sg.count += 1;
      sg.tokens += stepTok;
      sg.lastTime = Math.max(sg.lastTime || 0, s.time);
      skillGroups.set(s.skillName, sg);

      events.push({
        id: `ev-skill-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: ts.turn,
        step: ts.step,
        kind: 'skill',
        label: `Skill loaded: ${s.skillName}`,
        detail: sg.path,
        tokensDelta: stepTok,
        inActiveWindow: s.inActiveWindow,
      });
      milestones.push({
        id: `ms-skill-${s.stepIndex}`,
        seq: s.stepIndex,
        turn: ts.turn,
        kind: 'skill',
        anchor: 'boundary',
        label: `Skill: ${s.skillName}`,
        detail: `Loaded ${s.skillName}`,
      });
    }

    if (s.mcpServer) {
      const mKey =
        tName === 'call_mcp_tool'
          ? `${tc?.args?.ServerName || 'mcp'}/${tc?.args?.ToolName || 'tool'}`
          : tName;
      const mg = mcpGroups.get(mKey) || { name: mKey, count: 0, tokens: 0, errors: 0, mcpServer: s.mcpServer };
      mg.count += 1;
      mg.tokens += stepTok;
      if (s.hasError) mg.errors = (mg.errors || 0) + 1;
      mcpGroups.set(mKey, mg);
    }

    if (tc) {
      // File ops (treat canceled tool calls as non-success so unapplied edits do not count as writes)
      const fOps = extractFileOps({
        seq: s.stepIndex,
        turn: ts.turn,
        step: ts.step,
        time: s.time,
        toolName: tName,
        args: tc.args,
        output: s.rawContent || s.rawError,
        err: s.hasError || isCanceledStatus(s.status),
        tokens: stepTok,
        inActiveWindow: s.inActiveWindow,
        uriCache: fileUriCache,
      });
      for (const op of fOps) fileOps.push(op);

      // Commands
      const cmds = extractCommandRecords({
        seq: s.stepIndex,
        turn: ts.turn,
        step: ts.step,
        time: s.time,
        toolName: tName,
        args: tc.args,
        output: s.rawContent,
        error: s.rawError,
        status: s.status,
        tokens: stepTok,
        chars: s.chars,
        inActiveWindow: s.inActiveWindow,
      });
      for (const c of cmds) {
        commands.push(c);
        const cg = cmdGroups.get(c.program) || { name: c.program, count: 0, tokens: 0, errors: 0, lastTime: s.time };
        cg.count += 1;
        cg.tokens += c.tokens;
        if (c.status === 'failed' || c.status === 'killed') cg.errors = (cg.errors || 0) + 1;
        cg.lastTime = Math.max(cg.lastTime || 0, s.time);
        cmdGroups.set(c.program, cg);
      }

      // Subagents (keep failed attempts in snap.subagents so Fleet records failed tasks,
      // but only emit "Spawned subagent" timeline events/milestones on non-error invocations)
      if (tName === 'invoke_subagent') {
        const rawText = s.rawContent || s.preview || '';
        const explicitMatch = rawText.match(SUBAGENT_CONV_ID_RE);
        const uuidMatch = explicitMatch || rawText.match(UUID_RE);
        const subId = explicitMatch ? explicitMatch[1] : uuidMatch ? uuidMatch[0] : '';
        const role = String(tc.args.Role || tc.args.TypeName || 'Subagent');
        const rawPromptVal = tc.args.Prompt;
        const rawPromptStr =
          typeof rawPromptVal === 'string'
            ? rawPromptVal.trim()
            : rawPromptVal && typeof rawPromptVal === 'object'
              ? JSON.stringify(rawPromptVal, null, 2)
              : '';
        const clippedPrompt =
          rawPromptStr.length > 4000 ? `${rawPromptStr.slice(0, 4000)}\n…` : rawPromptStr;
        const subFailed = s.hasError || isCanceledStatus(s.status);
        subagents.push({
          stepIndex: s.stepIndex,
          role,
          typeName: String(tc.args.TypeName || ''),
          model: String(tc.args.Model || 'inherit'),
          conversationId: subId,
          ...(clippedPrompt ? { prompt: clippedPrompt } : {}),
          tokens: stepTok,
          status: s.hasError ? 'ERROR' : s.status,
          time: s.time,
        });
        if (!subFailed) {
          events.push({
            id: `ev-agent-${s.stepIndex}`,
            seq: s.stepIndex,
            time: s.time,
            createdAt: s.createdAt,
            turn: ts.turn,
            step: ts.step,
            kind: 'agent',
            label: `Spawned subagent: ${role}`,
            detail: subId || undefined,
            tokensDelta: stepTok,
            agentId: subId || undefined,
            inActiveWindow: s.inActiveWindow,
          });
          milestones.push({
            id: `ms-spawn-${s.stepIndex}`,
            seq: s.stepIndex,
            turn: ts.turn,
            kind: 'spawn',
            anchor: 'boundary',
            label: `Subagent: ${role}`,
            detail: subId || role,
          });
        }
      }
    }

    if (s.hasError) {
      events.push({
        id: `ev-err-${s.stepIndex}`,
        seq: s.stepIndex,
        time: s.time,
        createdAt: s.createdAt,
        turn: ts.turn,
        step: ts.step,
        kind: 'error',
        label: `${s.label} failed`,
        detail: s.preview,
        tokensDelta: stepTok,
        inActiveWindow: s.inActiveWindow,
      });
    }
  }

  // Bar-anchored milestones: longest step & biggest same-model growth step
  if (requests.length >= 2) {
    let longest: RequestRecord | null = null;
    let biggestGrowth: RequestRecord | null = null;
    for (const r of requests) {
      if (r.activeMs > 0 && (!longest || r.activeMs > longest.activeMs)) longest = r;
      if (
        r.globalStep > 1 &&
        !r.isPostCheckpoint &&
        !r.modelSwitched &&
        r.deltaTokens > 0 &&
        (!biggestGrowth || r.deltaTokens > biggestGrowth.deltaTokens)
      ) {
        biggestGrowth = r;
      }
    }
    if (longest && longest.activeMs >= 5000) {
      milestones.push({
        id: `ms-longest-${longest.seq}`,
        seq: longest.seq,
        turn: longest.turn,
        kind: 'longest',
        anchor: 'bar',
        label: 'Longest step',
        detail: `T${longest.turn} S${longest.step} · ${(longest.activeMs / 1000).toFixed(1)}s`,
        value: longest.activeMs,
      });
    }
    if (biggestGrowth && biggestGrowth.deltaTokens >= 5000) {
      milestones.push({
        id: `ms-growth-${biggestGrowth.seq}`,
        seq: biggestGrowth.seq,
        turn: biggestGrowth.turn,
        kind: 'growth',
        anchor: 'bar',
        label: 'Largest growth',
        detail: `T${biggestGrowth.turn} S${biggestGrowth.step} · +${biggestGrowth.deltaTokens.toLocaleString()} tok`,
        value: biggestGrowth.deltaTokens,
      });
    }
  }

  events.sort((a, b) => b.seq - a.seq);

  let fileReads = 0;
  let fileWrites = 0;
  let fileSearches = 0;
  let fileImages = 0;
  for (const op of fileOps) {
    if (op.err) continue;
    if (op.kind === 'read') fileReads++;
    else if (op.kind === 'write') fileWrites++;
    else if (op.kind === 'search') fileSearches++;
    else if (op.kind === 'image') fileImages++;
  }

  const sortTally = (m: Map<string, TallyItem>): TallyItem[] =>
    [...m.values()].sort((a, b) => b.count - a.count || b.tokens - a.tokens || a.name.localeCompare(b.name));
  const toolTally = sortTally(toolGroups);
  const commandTally = sortTally(cmdGroups);
  const skillTally = sortTally(skillGroups);
  const mcpTally = sortTally(mcpGroups);
  const toolCallsCount = toolTally.reduce((acc, g) => acc + g.count, 0);
  const skillCallsCount = skillTally.reduce((acc, g) => acc + g.count, 0);

  return {
    fileOps,
    commands,
    toolTally,
    commandTally,
    skillTally,
    mcpTally,
    toolCallsCount,
    skillCallsCount,
    fileReads,
    fileWrites,
    fileSearches,
    fileImages,
    subagents,
    humanInputs,
    answers,
    errorCount,
  };
}
