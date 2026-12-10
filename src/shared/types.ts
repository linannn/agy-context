export type ContextCategory =
  | 'system'
  | 'checkpoint'
  | 'user'
  | 'inject'
  | 'skill'
  | 'assistant'
  | 'tool';

export type BilledCategory =
  | 'system'
  | 'checkpoint'
  | 'user'
  | 'inject'
  | 'skill'
  | 'toolCalls'
  | 'thinking'
  | 'answers';

export type AssistantKind = 'thinking' | 'tool' | 'answer';

export type CategoryBreakdownMap = Record<ContextCategory, number>;

export interface ContextReserve {
  threshold: number;
  headroom: number;
  output: number;
}

export type RuleScope = 'global' | 'plugin' | 'workspace';

export interface LocalConfigRule {
  path: string;
  label: string;
  bytes: number;
  estTokens: number;
  mtimeMs?: number;
  scope: RuleScope;
  uri: string | null;
}

export interface LocalConfigRef {
  ruleCount: number;
  rulesEstTokens: number;
  skillCount: number;
  skillsEstTokens: number;
  rules: LocalConfigRule[];
  workspaceRoots?: string[];
}

export interface RuleDetailResponse {
  found: boolean;
  path: string;
  label: string;
  scope: RuleScope;
  uri: string | null;
  bytes: number;
  estTokens: number;
  mtimeMs?: number;
  content: string;
  truncatedDisplay: boolean;
}

export interface SurfaceNode {
  seq: number;
  lineIndex: number;
  type: string;
  cat: ContextCategory;
  status: string;
  time: number;
  createdAt: string;
  turn: number;
  inActiveWindow: boolean;
  gone?: number;
  pending?: boolean;
  excludeFromPrompt?: boolean;
  tokens: number;
  estTokens: number;
  chars: number;
  label: string;
  preview: string;
  tool?: string;
  skill?: string;
  mcpServer?: string;
  form?: string;
  calls?: string[];
  callCount?: number;
  assistantKind?: AssistantKind;
  reasoningTokens?: number;
  answerTokens?: number;
  callTokens?: number;
  hasThinking?: boolean;
  hasError?: boolean;
  mediaCount?: number;
  model?: string;
  promptTokens?: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
}

export interface BriefChip {
  seq: number;
  cat: ContextCategory;
  label: string;
  tool?: string;
  err?: boolean;
  tokens: number;
}

export interface StepBrief {
  opener?: { seq: number; text: string; tokens: number };
  inputs: BriefChip[];
  response?: { seq: number; text: string; calls: string[]; tokens: number; err?: boolean };
}

export type CacheMissCause =
  | 'compacted'
  | 'model_switch'
  | 'effort_switch'
  | 'rewind'
  | 'media'
  | 'ephemeral'
  | 'self_eviction'
  | 'ttl_expired'
  | 'evicted';

export interface CacheMissInfo {
  cause: CacheMissCause;
  lostTokens: number;
  retentionRate: number;
  gapMs?: number;
}

export interface RequestRecord {
  seq: number;
  turn: number;
  step: number;
  globalStep: number;
  time: number;
  createdAt: string;
  model: string;
  shortModel: string;
  system: number;
  checkpoint: number;
  user: number;
  inject: number;
  skill: number;
  assistant: number;
  tool: number;
  total: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  deltaTokens: number;
  modelSwitched: boolean;
  prevModel: string;
  prevShortModel: string;
  sameModelDeltaTokens: number | null;
  coldPrefillTokens: number;
  switchColdPrefillTokens: number;
  isPostCheckpoint: boolean;
  inActiveWindow: boolean;
  activeMs: number;
  llmMs: number;
  toolBusyMs: number;
  overheadMs: number;
  tps: number;
  hasError: boolean;
  cacheMiss?: CacheMissInfo;
  brief: StepBrief;
}

export type ContextEventKind =
  | 'compaction'
  | 'inject'
  | 'skill'
  | 'model'
  | 'agent'
  | 'error'
  | 'spike';

export interface ContextEventRecord {
  id: string;
  seq: number;
  time: number;
  createdAt: string;
  turn: number;
  step: number;
  kind: ContextEventKind;
  label: string;
  detail?: string;
  tokensDelta?: number;
  beforeTokens?: number;
  afterTokens?: number;
  coldPrefill?: number;
  agentId?: string;
  inActiveWindow: boolean;
}

export type MilestoneKind =
  | 'compaction'
  | 'model'
  | 'skill'
  | 'spawn'
  | 'error'
  | 'longest'
  | 'growth'
  | 'inject';

export interface MilestoneRecord {
  id: string;
  seq: number;
  turn: number;
  kind: MilestoneKind;
  anchor: 'boundary' | 'bar';
  label: string;
  detail: string;
  value?: number;
}

export type FileOpKind = 'read' | 'write' | 'search' | 'image';

export interface FileOpRecord {
  seq: number;
  turn: number;
  step: number;
  time: number;
  kind: FileOpKind;
  tool: string;
  path: string;
  name: string;
  uri: string | null;
  added: number;
  removed: number;
  readRange?: string;
  detail?: string;
  err: boolean;
  tokens: number;
  inActiveWindow: boolean;
}

export type CommandStatus = 'completed' | 'failed' | 'running' | 'killed' | 'unknown';

export interface CommandRecord {
  seq: number;
  turn: number;
  step: number;
  time: number;
  tool: string;
  cmd: string;
  firstLine: string;
  program: string;
  summary?: string;
  cwd?: string;
  status: CommandStatus;
  exitCode?: number;
  durationMs: number;
  background: boolean;
  bypassSandbox: boolean;
  lineCount: number;
  tokens: number;
  chars: number;
  truncated: boolean;
  hasStderr: boolean;
  inActiveWindow: boolean;
}

export interface TimingSpan {
  kind: 'llm' | 'tools' | 'other';
  startMs: number;
  durMs: number;
  seq: number;
  label: string;
}

export interface TimingStatsData {
  activeMs: number;
  llmMs: number;
  toolBusyMs: number;
  overheadMs: number;
  idleCarvedMs: number;
  wallMs: number;
  outputTokens: number;
  /** Output tokens from timed LLM requests only (matches `llmMs` denominator for `tps`). */
  timedOutputTokens?: number;
  tps: number;
  llmCalls: number;
  toolCalls: number;
  spans: TimingSpan[];
}

export interface ModelAggregate {
  model: string;
  shortName: string;
  turns: number;
  activeTurns: number;
  inputTokens: number;
  cacheReadTokens: number;
  totalPromptTokens: number;
  cacheHitRate: number;
  activeInputTokens: number;
  activeCacheReadTokens: number;
  activeCacheHitRate: number;
  latestPromptTokens: number;
  latestCacheHitRate: number;
  outputTokens: number;
  thinkingTokens: number;
  switchInCount: number;
  switchColdPrefillTokens: number;
}

export interface TallyItem {
  name: string;
  count: number;
  tokens: number;
  errors?: number;
  lastTime?: number;
  path?: string;
  mcpServer?: string;
}

export interface CheckpointRecord {
  stepIndex: number;
  createdAt: string;
  time: number;
  beforeTokens: number;
  summaryTokens: number;
  afterTokens: number;
  savedTokens: number;
  estimatedAfterTokens?: number;
  estimatedSavedTokens?: number;
  preview: string;
  isActive: boolean;
  model?: string;
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
}

export interface SubagentRef {
  stepIndex: number;
  role: string;
  typeName: string;
  model: string;
  conversationId: string;
  prompt?: string;
  tokens: number;
  status: string;
  time: number;
}

export interface SessionCounts {
  turns: number;
  steps: number;
  totalSteps: number;
  activeSteps: number;
  humanInputs: number;
  answers: number;
  skills: number;
  toolCalls: number;
  commands: number;
  events: number;
  injects: number;
  compactions: number;
  modelSwitches: number;
  errors: number;
  fileReads: number;
  fileWrites: number;
  fileSearches: number;
  fileImages: number;
}

export interface RecentConversationItem {
  id: string;
  title: string;
  mtime: number;
  size: number;
  running?: boolean;
  project?: string;
  projectId?: string;
}

export interface SessionSummary {
  model: string;
  shortModel: string;
  contextWindow: number;
  maxOutputTokens: number;
  windowSource: 'mapped' | 'default';
  compactionThreshold?: number;
  compactionThresholdSource?: 'observed' | 'estimated';
  compactionThresholdSamples?: number;
  currentPromptTokens: number;
  currentPromptEstimated?: boolean;
  inputTokens: number;
  cacheReadTokens: number;
  sessionInputTokens: number;
  sessionCacheReadTokens: number;
  sessionTotalPromptTokens: number;
  sessionCacheHitRate: number;
  activeInputTokens: number;
  activeCacheReadTokens: number;
  activeCacheHitRate: number;
  latestCacheHitRate: number;
  latestOutputTokens: number;
  totalOutputTokens: number;
  totalBilledTokens: number;
  isMultiModel: boolean;
  modelSwitches: number;
  activeModelSwitches: number;
  switchColdPrefillTokens: number;
  activeSwitchColdPrefillTokens: number;
  hasPendingTail: boolean;
  pendingTailEstTokens: number;
  firstTimestamp: string;
  lastTimestamp: string;
  /** Epoch ms of the latest valid PLANNER_RESPONSE (or active CHECKPOINT if newer), for idle/cache status. */
  lastActivityTime?: number;
  generatedReasoning: number;
  generatedAnswerTokens: number;
  generatedCallTokens: number;
  running: boolean;
  project?: string;
  projectId?: string;
  workspaceRoot?: string;
  parentConversationId?: string;
  parentTitle?: string;
  hasFleet: boolean;
  subagentCount: number;
  subagentUsage?: SubagentUsageSummary;
}

export interface SubagentUsageItem {
  id: string;
  label: string;
  shortModel: string;
  billedTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  deleted?: boolean;
}

export interface SubagentUsageSummary {
  count: number;
  billedTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  items: SubagentUsageItem[];
  truncated?: boolean;
}

export interface SessionSnapshot {
  conversationId: string;
  found: boolean;
  unchanged?: boolean;
  title: string;
  etag: string;
  sourceFile: string;
  updatedAt: string;
  summary: SessionSummary;
  counts: SessionCounts;
  current: CategoryBreakdownMap;
  models: ModelAggregate[];
  requests: RequestRecord[];
  nodes: SurfaceNode[];
  events: ContextEventRecord[];
  milestones: MilestoneRecord[];
  fileOps: FileOpRecord[];
  commands: CommandRecord[];
  timing: TimingStatsData;
  checkpoints: CheckpointRecord[];
  toolTally: TallyItem[];
  commandTally: TallyItem[];
  skillTally: TallyItem[];
  mcpTally: TallyItem[];
  subagents: SubagentRef[];
  localConfigRef: LocalConfigRef | null;
}

export interface StepDetailResponse {
  found: boolean;
  conversationId: string;
  stepIndex: number;
  sourceFile: string;
  step: {
    step_index?: number;
    type?: string;
    status?: string;
    created_at?: string;
    model?: string;
    content?: string;
    thinking?: string;
    error?: string;
    tool_calls?: Array<{ name?: string; args?: Record<string, unknown> | string }>;
    media?: Array<{ mime_type?: string; uri?: string; name?: string; [k: string]: unknown }>;
    input_tokens?: number;
    cache_read_tokens?: number;
    output_tokens?: number;
  };
  matchedTool: {
    name: string;
    label: string;
    args: Record<string, unknown>;
  } | null;
  truncatedDisplay: boolean;
}

export interface StepDeltaCategory {
  addedCount: number;
  removedCount: number;
  addedTokens: number;
  removedTokens: number;
  netTokens: number;
}

export interface StepDeltaResponse {
  seq: number;
  baseSeq: number | null;
  byCat: Record<ContextCategory, StepDeltaCategory>;
  addedSeqs: number[];
  removedSeqs: number[];
  netTokens: number;
}

// ---------- Fleet (Multi-Agent) ----------

export type FleetAgentStatus = 'running' | 'waiting' | 'idle' | 'done' | 'failed' | 'killed';

export interface FleetAgent {
  id: string;
  parentId: string | null;
  name: string;
  role: string;
  model: string;
  shortModel: string;
  status: FleetAgentStatus;
  duty: string;
  hue: string;
  isSelf: boolean;
  isRoot: boolean;
  promptTokens: number;
  contextWindow: number;
  occupancyPct: number;
  totalBilledTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  turns: number;
  steps: number;
  activeMs: number;
  breakdown: CategoryBreakdownMap;
  createdAt: number;
  updatedAt: number;
  lastReply?: string;
  errorText?: string;
  hasTranscript: boolean;
}

export type FleetEventKind = 'delegation' | 'message' | 'report' | 'board';

export interface FleetEvent {
  id: string;
  seq: number;
  time: number;
  kind: FleetEventKind;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  preview: string;
  text: string;
  status?: string;
  convId?: string;
  stepIndex?: number;
  mentions?: string[];
}

export interface FleetTask {
  id: string;
  subject: string;
  ownerId: string;
  ownerName: string;
  status: 'in_progress' | 'pending' | 'blocked' | 'done' | 'failed';
  kind: 'subagent' | 'workstream' | 'step';
  description?: string;
  reply?: string;
  createdAt?: number;
  blockedBy?: string[];
}

export interface FleetSnapshot {
  rootId: string;
  currentId: string;
  etag?: string;
  unchanged?: boolean;
  source: 'swarm' | 'subagents' | 'hybrid' | 'none';
  swarmTitle?: string;
  agents: FleetAgent[];
  events: FleetEvent[];
  tasks: FleetTask[];
  stats: {
    agents: number;
    running: number;
    tasks: number;
    messages: number;
  };
}

// ---------- Cross-Session Insights ----------

export type InsightsPreset = 'today' | '7d' | '30d' | 'all' | 'custom';

export interface InsightsDailyPoint {
  day: string; // YYYY-MM-DD (hourly points set day=YYYY-MM-DD and label=HH:00)
  label?: string;
  billedTokens: number;
  turns: number;
  sessions: number;
  toolCalls: number;
}

export interface InsightsSessionCard {
  id: string;
  title: string;
  project: string;
  projectKey?: string;
  projectId?: string;
  projectPath?: string;
  createdAt: number;
  updatedAt: number;
  running: boolean;
  archived: boolean;
  isCurrent: boolean;
  model: string;
  shortModel: string;
  turns: number;
  steps: number;
  billedTokens: number;
  ownBilledTokens?: number;
  subagentCount?: number;
  subagentBilledTokens?: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  currentPromptTokens: number;
  contextWindow: number;
  occupancyPct: number;
  cacheHitRate: number;
  compactions: number;
  activeMs: number;
  toolCalls: number;
  breakdown: CategoryBreakdownMap;
  lastUser: string;
  firstSnippet?: string;
  days: string[];
  modelNames: string[];
  skillNames: string[];
  toolNames: string[];
  cmdNames: string[];
}

export interface InsightsTallyRow {
  key?: string;
  name: string;
  count: number;
  sessions: number;
  tokens?: number;
  durationMs?: number;
  description?: string;
  path?: string;
}

export interface InsightsModelRow {
  model: string;
  shortName: string;
  tokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheHitRate: number;
  llmMs: number;
  calls: number;
  tps: number;
}

export interface InsightsCategorySessionRef {
  id: string;
  title: string;
  project: string;
  tokens: number;
}

export interface InsightsSnapshot {
  range: {
    preset: InsightsPreset;
    from: string;
    to: string;
  };
  backfill: {
    total: number;
    indexed: number;
    running: boolean;
    lastUpdated: number;
  };
  kpis: {
    sessions: number;
    activeSessions: number;
    archivedSessions: number;
    deletedSessions: number;
    billedTokens: number;
    subagentBilledTokens?: number;
    deletedBilledTokens?: number;
    unattributedSubagentBilledTokens?: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    totalTurns: number;
    cacheHitRate: number;
    toolCalls: number;
    toolBusyMs: number;
    activeMs: number;
    llmCalls: number;
    compactions: number;
  };
  daily7: InsightsDailyPoint[];
  trend: InsightsDailyPoint[];
  trendUnit: 'hour' | 'day' | 'week';
  trendTruncated?: boolean;
  heatmap56: InsightsDailyPoint[];
  heatmap: InsightsDailyPoint[];
  tokenBreakdown: Array<{ key: BilledCategory; value: number }>;
  timing: Omit<TimingStatsData, 'spans'>;
  projects: InsightsTallyRow[];
  skills: InsightsTallyRow[];
  tools: InsightsTallyRow[];
  commands: InsightsTallyRow[];
  toolTokenTally: InsightsTallyRow[];
  toolTokenTotal?: number;
  skillTokenTally: InsightsTallyRow[];
  skillTokenTotal?: number;
  cmdDurationTally: InsightsTallyRow[];
  cmdDurationTotal?: number;
  models: InsightsModelRow[];
  categoryTopSessions: Partial<Record<BilledCategory, InsightsCategorySessionRef[]>>;
  cacheSurvival?: CacheSurvivalSummary;
  sessions: InsightsSessionCard[];
}

// ---------- Cache Guard & Cache Survival ----------

export interface CacheGuardSettings {
  /** Enable cold-cache pre-send hard block when idle exceeds coldIdleMinutes and context >= 150K. */
  enabled: boolean;
  /** Cold-cache idle threshold in minutes (clamped to 5..60, default 30). */
  coldIdleMinutes: number;
  /** Independently enable non-blocking post-reply compaction reminders (high context ratio / images). */
  softReminders: boolean;
}

export type CacheSurvivalBucketKey = '0-3m' | '3-10m' | '10-20m' | '20-30m' | '30-45m' | '45-60m' | '>60m';

export type CacheSurvivalModelFamily = 'gemini' | 'claude' | 'gpt' | 'other';

export interface CacheSurvivalBucketStat {
  key: CacheSurvivalBucketKey;
  label: string;
  minMin: number;
  maxMin: number | null;
  total: number;
  alive: number;
  zero: number;
  aliveRate: number;
}

export interface CacheSurvivalModelGroup {
  family: CacheSurvivalModelFamily;
  label: string;
  total: number;
  buckets: CacheSurvivalBucketStat[];
}

export interface CacheSurvivalSummary {
  minPrevCtxTokens: number;
  aliveThresholdPct: number;
  total: number;
  all: CacheSurvivalBucketStat[];
  byModel: CacheSurvivalModelGroup[];
}

// ---------- Account Quota Usage (agy usage --json) ----------

export type UsageWindowKind = '5h' | 'weekly' | 'other';

export interface UsageBucket {
  id: string;
  name: string;
  window: UsageWindowKind;
  remainingFraction: number;
  resetTime: string;
  description?: string;
}

export interface UsageGroup {
  name: string;
  description?: string;
  buckets: UsageBucket[];
}

export interface UiPrefs {
  selectedQuotaBucketIds: string[];
  persisted: boolean;
}

export interface UsageSnapshot {
  available: boolean;
  reason?: 'cli_not_found' | 'exec_error' | 'parse_error';
  error?: string;
  fetchedAt: number;
  stale?: boolean;
  description?: string;
  groups: UsageGroup[];
}
