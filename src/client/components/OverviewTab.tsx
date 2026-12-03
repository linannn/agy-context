import type { CSSProperties } from 'react';
import { useEffect, useMemo, useState } from 'react';
import type { ContextCategory, RuleScope, SessionSnapshot } from '../../shared/types.ts';
import { CATS, defaultCompactionThreshold, pressureColorOf } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtPct } from '../../shared/format.ts';
import { openHostConversation, openWorkspaceFile } from '../api.ts';
import { Donut, SliceList } from './Primitives.tsx';

const DISMISSED_ALERTS_KEY = 'agy-context-dismissed-alerts-v1';

function loadDismissedAlerts(): Set<string> {
  try {
    const raw = sessionStorage.getItem(DISMISSED_ALERTS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function saveDismissedAlerts(set: Set<string>): void {
  try {
    const items = [...set].slice(-80);
    sessionStorage.setItem(DISMISSED_ALERTS_KEY, JSON.stringify(items));
  } catch {
    // ignore storage restrictions inside sandboxed webviews
  }
}

const GRID_COLS = 20;
const GRID_ROWS = 5;
const TOTAL_CELLS = GRID_COLS * GRID_ROWS;

export type OverviewBucketKey = ContextCategory | 'rules';

export const CAT_ZH_LABEL: Record<ContextCategory, string> = {
  system: '系统提示 & 工具定义',
  checkpoint: '压缩摘要 Checkpoint',
  user: '用户消息',
  inject: '系统注入 & 通知',
  skill: 'Skill 注入',
  assistant: '模型回复 & 思考',
  tool: '工具调用 & 结果',
};

const BUCKET_LABEL: Record<OverviewBucketKey, string> = {
  ...CAT_ZH_LABEL,
  rules: '本地 Rules 规则',
};

const BUCKET_SHORT: Record<OverviewBucketKey, string> = {
  system: '系统底座',
  rules: 'Rules',
  checkpoint: '压缩摘要',
  user: '用户消息',
  inject: '系统注入',
  skill: 'Skill',
  assistant: '模型回复',
  tool: '工具调用',
};

const BUCKET_TAG: Record<OverviewBucketKey, string> = {
  system: '反推',
  rules: '估算',
  checkpoint: '精确',
  user: '归因',
  inject: '归因',
  skill: '归因',
  assistant: '归因',
  tool: '归因',
};

export const SCOPE_LABEL: Record<RuleScope, string> = {
  global: '全局',
  plugin: '插件',
  workspace: '项目',
};

const RULES_COLOR = 'var(--cat-rules)';
const MODEL_PALETTE = ['#3b82f6', '#f59e0b', '#10b981', '#8b5cf6', '#ec4899'];

function distributeCells(totalCells: number, tokensArr: number[]): number[] {
  const sum = tokensArr.reduce((a, b) => a + b, 0);
  if (sum <= 0 || totalCells <= 0) return tokensArr.map(() => 0);
  const floors = tokensArr.map((t) => Math.floor((t * totalCells) / sum));
  const rems = tokensArr.map((t, idx) => ({ idx, frac: (t * totalCells) / sum - floors[idx] }));
  const left = totalCells - floors.reduce((a, b) => a + b, 0);
  rems.sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let i = 0; i < left && i < rems.length; i++) {
    floors[rems[i].idx] += 1;
  }
  return floors;
}

export function OverviewTab(props: {
  snap: SessionSnapshot;
  windowCap: number;
  onJumpStep: (stepIndex: number) => void;
  onJumpSpike: (stepIndex: number) => void;
  onJumpCategory: (cat: OverviewBucketKey) => void;
  onJumpRule: (rulePath: string) => void;
  onOpenFleet: () => void;
  onToast: (msg: string) => void;
}) {
  const {
    snap,
    windowCap,
    onJumpStep,
    onJumpSpike,
    onJumpCategory,
    onJumpRule,
    onOpenFleet,
    onToast,
  } = props;
  const [hoverCat, setHoverCat] = useState<OverviewBucketKey | null>(null);
  const [hoverFree, setHoverFree] = useState(false);
  const [hoverIo, setHoverIo] = useState<string | null>(null);
  const [gridOpenConvId, setGridOpenConvId] = useState<string | null>(null);
  const [dismissedAlerts, setDismissedAlerts] = useState<Set<string>>(() => loadDismissedAlerts());
  const [breakdownOpen, setBreakdownOpen] = useState(true);
  const [modelsOpen, setModelsOpen] = useState(true);
  const [resourcesOpen, setResourcesOpen] = useState(false);

  useEffect(() => {
    setGridOpenConvId((prev) => (prev === snap.conversationId ? prev : null));
    setHoverCat(null);
    setHoverFree(false);
    setHoverIo(null);
  }, [snap.conversationId]);

  const s = snap.summary;
  const c = snap.counts;
  const cap = Math.max(1, windowCap);
  const used = s.currentPromptTokens || 0;
  const effectiveBudget = Math.max(
    1,
    s.compactionThreshold || defaultCompactionThreshold(cap, s.maxOutputTokens),
  );
  const compactSource = s.compactionThresholdSource || 'estimated';
  const compactSamples = s.compactionThresholdSamples || 0;
  const remainToCompact = Math.max(0, effectiveBudget - used);
  const rawPct = (used / effectiveBudget) * 100;
  const barDenom = Math.max(used, effectiveBudget);

  const localRef = snap.localConfigRef;
  const rulesList = localRef?.rules || [];

  // Split local static rules estimate out of system baseline while keeping strict conservation
  const parts = useMemo(() => {
    const sysTotal = Math.max(0, snap.current.system || 0);
    const rulesEstRaw = Math.max(0, localRef?.rulesEstTokens || 0);
    const rulesVal = Math.min(sysTotal, rulesEstRaw);
    const sysRest = Math.max(0, sysTotal - rulesVal);

    const out: Array<{ key: OverviewBucketKey; color: string; value: number }> = [
      { key: 'system', color: CATS[0].color, value: sysRest },
    ];
    if (rulesVal > 0 || rulesList.length > 0) {
      out.push({ key: 'rules', color: RULES_COLOR, value: rulesVal });
    }
    for (const cat of CATS) {
      if (cat.key === 'system') continue;
      out.push({ key: cat.key, color: cat.color, value: Math.max(0, snap.current[cat.key] || 0) });
    }
    return out;
  }, [snap.current, localRef?.rulesEstTokens, rulesList.length]);

  const alertInfo = useMemo(() => {
    const activeSameModel = snap.requests.filter(
      (r) => r.inActiveWindow && r.globalStep > 1 && !r.isPostCheckpoint && !r.modelSwitched,
    );
    const maxSpike = activeSameModel.reduce<(typeof activeSameModel)[number] | null>(
      (best, r) => (r.deltaTokens > (best?.deltaTokens || 0) ? r : best),
      null,
    );
    const majorSpikeThreshold = Math.max(20_000, Math.round(effectiveBudget * 0.15));
    const isMajorSpike = Boolean(maxSpike && maxSpike.deltaTokens >= majorSpikeThreshold);
    const isNotableSpike = Boolean(maxSpike && maxSpike.deltaTokens >= 25_000);
    const hasCold = (s.activeSwitchColdPrefillTokens || 0) >= 50_000;
    const reasons: string[] = [];

    const pctInt = Math.round(rawPct);
    const nearLabel = rawPct >= 100 ? '已达压缩阈值' : '接近压缩';
    if (rawPct >= 85) {
      if ((isMajorSpike || isNotableSpike) && maxSpike) {
        reasons.push(`${nearLabel} (${pctInt}%)`);
        reasons.push(`峰值 Turn #${maxSpike.turn} +${fmtCompact(maxSpike.deltaTokens)}`);
      } else {
        reasons.push(`${nearLabel} (${pctInt}%)，建议 /compact`);
      }
    } else if (isMajorSpike && maxSpike) {
      reasons.push(`Turn #${maxSpike.turn} 单步暴涨 +${fmtCompact(maxSpike.deltaTokens)}`);
    }
    if (hasCold) {
      reasons.push(`切模型 ${s.activeModelSwitches} 次，冷启动 ~${fmtCompact(s.activeSwitchColdPrefillTokens)}`);
    }
    if (reasons.length === 0) return null;

    const spikeSeq = (isMajorSpike || (rawPct >= 85 && isNotableSpike)) && maxSpike ? maxSpike.seq : null;
    const severityBand = rawPct >= 95 ? 'crit' : rawPct >= 85 ? 'warn' : 'ok';
    const spikeSig = spikeSeq !== null && maxSpike ? `${spikeSeq}:${maxSpike.deltaTokens}` : '';
    const coldSig = hasCold ? `${s.activeModelSwitches}` : '';
    const key = `${snap.conversationId}|${severityBand}|${spikeSig}|${coldSig}`;

    return {
      key,
      danger: rawPct >= 95,
      text: reasons.join(' · '),
      spikeSeq,
    };
  }, [snap.conversationId, snap.requests, rawPct, effectiveBudget, s.activeSwitchColdPrefillTokens, s.activeModelSwitches]);

  const showAlert = Boolean(alertInfo && !dismissedAlerts.has(alertInfo.key));

  const dismissCurrentAlert = () => {
    if (!alertInfo) return;
    setDismissedAlerts((prev) => {
      const next = new Set(prev);
      next.add(alertInfo.key);
      saveDismissedAlerts(next);
      return next;
    });
  };

  const usedSortedParts = useMemo(
    () => parts.filter((p) => p.value > 0).sort((a, b) => b.value - a.value),
    [parts],
  );
  const usedBreakdownTotal = useMemo(
    () => usedSortedParts.reduce((acc, p) => acc + p.value, 0),
    [usedSortedParts],
  );

  const gridCells = useMemo(() => {
    const filledCells = Math.min(TOTAL_CELLS, Math.round((used / effectiveBudget) * TOTAL_CELLS));
    const nonZero = parts.filter((p) => p.value > 0);
    const counts = distributeCells(
      filledCells,
      nonZero.map((p) => p.value),
    );
    const cells: Array<{ key: OverviewBucketKey | 'free'; color: string; tip: string }> = [];
    for (let i = 0; i < nonZero.length; i++) {
      const p = nonZero[i];
      const tip = `${BUCKET_LABEL[p.key]}: ${fmtCompact(p.value)} (${fmtNum(p.value)} tok · 占压缩阈值 ${fmtPct((p.value / effectiveBudget) * 100)})`;
      for (let k = 0; k < counts[i]; k++) {
        cells.push({ key: p.key, color: p.color, tip });
      }
    }
    const freeTip = `距自动压缩余量: ${fmtCompact(remainToCompact)} (${fmtNum(remainToCompact)} tok · ${fmtPct((remainToCompact / effectiveBudget) * 100)})`;
    while (cells.length < TOTAL_CELLS) {
      cells.push({ key: 'free', color: '', tip: freeTip });
    }
    return cells;
  }, [parts, used, effectiveBudget, remainToCompact]);

  const gridOpen = gridOpenConvId === snap.conversationId;
  const hoveredPart = hoverCat ? parts.find((p) => p.key === hoverCat && p.value > 0) || null : null;

  const activeFiles = useMemo(() => {
    const map = new Map<
      string,
      {
        path: string;
        name: string;
        uri: string | null;
        reads: number;
        writes: number;
        searches: number;
        added: number;
        removed: number;
        tokens: number;
        lastSeq: number;
      }
    >();
    for (const op of snap.fileOps) {
      if (!op.inActiveWindow) continue;
      const key = op.path || op.name;
      const cur = map.get(key) || {
        path: op.path,
        name: op.name,
        uri: op.uri,
        reads: 0,
        writes: 0,
        searches: 0,
        added: 0,
        removed: 0,
        tokens: 0,
        lastSeq: op.seq,
      };
      if (op.kind === 'read' || op.kind === 'image') cur.reads += 1;
      else if (op.kind === 'write') cur.writes += 1;
      else if (op.kind === 'search') cur.searches += 1;
      cur.added += op.added;
      cur.removed += op.removed;
      cur.tokens += op.tokens;
      cur.lastSeq = Math.max(cur.lastSeq, op.seq);
      if (!cur.uri && op.uri) cur.uri = op.uri;
      map.set(key, cur);
    }
    return [...map.values()].sort((a, b) => b.tokens - a.tokens || b.reads + b.writes - (a.reads + a.writes));
  }, [snap.fileOps]);

  const activeCommands = useMemo(() => {
    const list = snap.commands.filter((cmd) => cmd.inActiveWindow);
    const failed = list.filter((cmd) => cmd.status === 'failed');
    return { total: list.length, failedCount: failed.length, failed, recent: [...list].reverse().slice(0, 6) };
  }, [snap.commands]);

  const cumHitRate = s.sessionCacheHitRate ?? 0;
  const cumHit = (cumHitRate * 100).toFixed(1);
  const lastHit = ((s.latestCacheHitRate ?? 0) * 100).toFixed(1);
  const hitValueColor =
    cumHitRate >= 0.6 ? 'var(--ci-success)' : cumHitRate >= 0.3 ? 'var(--ci-fg)' : 'var(--ci-warning)';
  const heroAccent = pressureColorOf(rawPct);
  const coldNote = s.switchColdPrefillTokens > 0 ? ` · 冷启动 ~${fmtCompact(s.switchColdPrefillTokens)}` : '';
  const thresholdHint =
    compactSource === 'observed'
      ? `基于本机同模型 ${compactSamples} 次自动压缩实测中位数（${fmtNum(effectiveBudget)} tokens）`
      : `基于当前模型默认自动压缩阈值估算（约 ${fmtNum(effectiveBudget)} tokens）`;

  const billedTotal = Math.max(1, s.totalBilledTokens || 0);
  const billedIoParts = [
    { key: 'input', label: '输入', detail: '新输入（未命中 Cache）', value: s.sessionInputTokens || 0, color: 'var(--color-blue-500)' },
    { key: 'cache', label: 'Cache', detail: 'Cache 命中读取', value: s.sessionCacheReadTokens || 0, color: 'var(--color-green-500)' },
    { key: 'output', label: '输出', detail: '模型生成输出', value: s.totalOutputTokens || 0, color: 'var(--color-amber-500)' },
  ];
  const llmTimeShare =
    snap.timing.activeMs > 0 ? Math.round((snap.timing.llmMs / snap.timing.activeMs) * 100) : 0;

  return (
    <div className="ci-tab-stack">
      {showAlert && alertInfo ? (
        <div className={`ci-alert ${alertInfo.danger ? 'danger' : ''}`}>
          <span className="ci-alert-text">{alertInfo.text}</span>
          <div className="ci-alert-actions">
            {alertInfo.spikeSeq !== null ? (
              <button
                type="button"
                className="ci-ghost-btn"
                title="跳转到检视并自动筛选该步新增消耗明细"
                onClick={() => onJumpSpike(alertInfo.spikeSeq!)}
              >
                定位峰值
              </button>
            ) : null}
            <button
              type="button"
              className="ci-alert-close"
              title="忽略当前提醒（仍可在时间线「关键事件」中查看）"
              aria-label="忽略提醒"
              onClick={dismissCurrentAlert}
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      {/* 1. Hero: Active Context Progress Card + Embedded Collapsible 20x5 Distribution Grid */}
      <section className="ci-card ci-card-hero" style={{ '--ci-hero-accent': heroAccent } as CSSProperties}>
        <div className="ci-progress-head">
          <div>
            <div className="ci-label-sm">活跃上下文占用</div>
            <div className="ci-usage-main" title={`${fmtNum(used)} / ~${fmtNum(effectiveBudget)} tokens`}>
              {fmtCompact(used)} <span className="ci-usage-cap">/ ~{fmtCompact(effectiveBudget)}</span>
            </div>
          </div>
          <div className="ci-progress-right">
            <div className="ci-label-sm">压缩前已用</div>
            <div className="ci-usage-pct" style={{ color: heroAccent }}>
              {fmtPct(rawPct)}
            </div>
          </div>
        </div>

        <div className="ci-bar-wrap">
          <div
            className="ci-stacked-bar"
            role="img"
            aria-label="上下文分类占用条"
            onMouseLeave={() => {
              setHoverCat(null);
              setHoverFree(false);
            }}
          >
            {parts
              .filter((p) => p.value > 0)
              .map((p) => {
                const w = Math.max(0.4, (p.value / barDenom) * 100);
                const dimmed = (hoverCat !== null && hoverCat !== p.key) || hoverFree;
                const active = hoverCat === p.key;
                return (
                  <button
                    key={p.key}
                    type="button"
                    className={`ci-bar-seg ${dimmed ? 'dim' : ''} ${active ? 'on' : ''}`}
                    style={{ width: `${w.toFixed(3)}%`, background: p.color }}
                    title={`${BUCKET_LABEL[p.key]}: ${fmtCompact(p.value)} (${fmtNum(p.value)} tok · 占压缩阈值 ${fmtPct((p.value / effectiveBudget) * 100)})`}
                    onMouseEnter={() => {
                      setHoverFree(false);
                      setHoverCat(p.key);
                    }}
                    onClick={() => onJumpCategory(p.key)}
                  />
                );
              })}
            {remainToCompact > 0 ? (
              <span
                className={`ci-bar-free ${hoverFree ? 'on' : ''}`}
                title={`距自动压缩余量: ${fmtCompact(remainToCompact)} (${fmtNum(remainToCompact)} tok · ${fmtPct((remainToCompact / effectiveBudget) * 100)})`}
                onMouseEnter={() => {
                  setHoverCat(null);
                  setHoverFree(true);
                }}
              />
            ) : null}
          </div>
        </div>

        <div className="ci-progress-sub">
          {hoveredPart ? (
            <>
              <span className="ci-hover-readout" title={BUCKET_LABEL[hoveredPart.key]}>
                <span className="ci-dot" style={{ background: hoveredPart.color }} />
                <strong>{BUCKET_SHORT[hoveredPart.key]}</strong>
                <span className="ci-hover-val">{fmtCompact(hoveredPart.value)}</span>
              </span>
              <span>
                占阈值 {fmtPct((hoveredPart.value / effectiveBudget) * 100)} · 已用{' '}
                {fmtPct(usedBreakdownTotal > 0 ? (hoveredPart.value / usedBreakdownTotal) * 100 : 0)}
              </span>
            </>
          ) : hoverFree && remainToCompact > 0 ? (
            <>
              <span className="ci-hover-readout">
                <span className="ci-dot free" />
                <strong>压缩余量</strong>
                <span className="ci-hover-val">{fmtCompact(remainToCompact)}</span>
              </span>
              <span>占阈值 {fmtPct((remainToCompact / effectiveBudget) * 100)}</span>
            </>
          ) : (
            <>
              {remainToCompact > 0 ? (
                <span className="ci-progress-status" title={`距自动压缩余量约 ${fmtNum(remainToCompact)} tokens`}>
                  距自动压缩约 <strong>{fmtCompact(remainToCompact)}</strong>
                </span>
              ) : (
                <span
                  className="ci-progress-status"
                  style={{ color: 'var(--ci-warning)', fontWeight: 500 }}
                  title={`已达到或超过自动压缩参考阈值 ${fmtNum(effectiveBudget)} tokens`}
                >
                  已达压缩阈值 · 建议 /compact
                </span>
              )}
              <span title={thresholdHint}>压缩阈值 ~{fmtCompact(effectiveBudget)}</span>
            </>
          )}
        </div>

        <div className="ci-hero-foot">
          <button
            type="button"
            className={`ci-hero-toggle ${gridOpen ? 'open' : ''}`}
            aria-expanded={gridOpen}
            onClick={() => setGridOpenConvId(gridOpen ? null : snap.conversationId)}
          >
            <span>{gridOpen ? '收起网格' : '分布网格'}</span>
            <span className="ci-hero-toggle-caret" aria-hidden="true">
              {gridOpen ? '▴' : '▾'}
            </span>
          </button>
          <span className="ci-card-sub">
            20×5 · 每格 ≈ {fmtCompact(Math.round(effectiveBudget / TOTAL_CELLS))} (1%)
          </span>
        </div>

        {gridOpen ? (
          <div className="ci-hero-grid-drawer">
            <div
              className="ci-ctx-grid"
              role="img"
              aria-label="20x5 上下文分类分布网格"
              onMouseLeave={() => {
                setHoverCat(null);
                setHoverFree(false);
              }}
            >
              {gridCells.map((cell, idx) => {
                const isFilled = cell.key !== 'free';
                const isDim = isFilled
                  ? (hoverCat !== null && cell.key !== hoverCat) || hoverFree
                  : hoverCat !== null;
                const isOn = isFilled ? hoverCat === cell.key : hoverFree;
                return (
                  <span
                    key={idx}
                    className={`ci-grid-cell ${isFilled ? 'filled' : ''} ${isDim ? 'dim' : ''} ${isOn ? 'on' : ''}`}
                    style={isFilled ? { background: cell.color } : undefined}
                    title={cell.tip}
                    onMouseEnter={() => {
                      if (isFilled) {
                        setHoverFree(false);
                        setHoverCat(cell.key as OverviewBucketKey);
                      } else {
                        setHoverCat(null);
                        setHoverFree(true);
                      }
                    }}
                    onClick={() => isFilled && onJumpCategory(cell.key as OverviewBucketKey)}
                  />
                );
              })}
            </div>
            <div
              className="ci-legend-row"
              onMouseLeave={() => {
                setHoverCat(null);
                setHoverFree(false);
              }}
            >
              {parts
                .filter((p) => p.value > 0)
                .map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    className={`ci-legend-item ${hoverCat === p.key ? 'on' : ''}`}
                    title={`${BUCKET_LABEL[p.key]}: ${fmtNum(p.value)} tokens`}
                    onMouseEnter={() => {
                      setHoverFree(false);
                      setHoverCat(p.key);
                    }}
                    onClick={() => onJumpCategory(p.key)}
                  >
                    <span className="ci-dot" style={{ background: p.color }} />
                    <span>
                      {BUCKET_SHORT[p.key]} ({fmtCompact(p.value)})
                    </span>
                  </button>
                ))}
              {remainToCompact > 0 ? (
                <span
                  className={`ci-legend-item ${hoverFree ? 'on' : ''}`}
                  title={`距自动压缩约 ${fmtNum(remainToCompact)} tokens`}
                  onMouseEnter={() => {
                    setHoverCat(null);
                    setHoverFree(true);
                  }}
                >
                  <span className="ci-dot free" />
                  <span>距压缩余量 ({fmtCompact(remainToCompact)})</span>
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
      </section>

      {/* 2. Concise 4-Tile KPI Scorecard */}
      <section className="ci-kpi-grid">
        <div
          className="ci-kpi-card"
          title={`累计 Cache ${fmtNum(s.sessionCacheReadTokens)} / ${fmtNum(s.sessionTotalPromptTokens)}`}
        >
          <span className="ci-label-sm">累计 Cache 命中率</span>
          <span className="ci-kpi-val" style={{ color: hitValueColor }}>
            {cumHit}%
          </span>
          <span className="ci-kpi-sub">
            最近 {lastHit}%{coldNote}
          </span>
        </div>
        <div
          className="ci-kpi-card"
          title={`活跃耗时 ${fmtDuration(snap.timing.activeMs)}（模型推理 ${fmtDuration(snap.timing.llmMs)} · 工具执行 ${fmtDuration(snap.timing.toolBusyMs)}）`}
        >
          <span className="ci-label-sm">活跃耗时</span>
          <span className="ci-kpi-val">
            {snap.timing.activeMs > 0 ? fmtDuration(snap.timing.activeMs) : '—'}
          </span>
          <span className="ci-kpi-sub">
            {snap.timing.tps > 0 ? `${snap.timing.tps.toFixed(0)} tok/s` : `共 ${c.steps} 次调用`}
            {llmTimeShare > 0 ? ` · 推理占 ${llmTimeShare}%` : ''}
          </span>
        </div>
        <div className="ci-kpi-card" title={`共 ${c.totalSteps} 步 · 活跃 ${c.activeSteps} 步 · ${c.turns} 轮用户对话`}>
          <span className="ci-label-sm">请求 / 压缩</span>
          <span className="ci-kpi-val">
            {c.steps} / {c.compactions}
          </span>
          <span className="ci-kpi-sub">
            活跃 {c.activeSteps} 步 · {c.turns} 轮
          </span>
        </div>
        <div
          className="ci-kpi-card"
          title={`工具调用 ${c.toolCalls} 次 · 读文件 ${c.fileReads} · 写文件 ${c.fileWrites} · 搜索 ${c.fileSearches} · 终端命令 ${c.commands}`}
        >
          <span className="ci-label-sm">工具调用</span>
          <span className="ci-kpi-val">{c.toolCalls} 次</span>
          <span className="ci-kpi-sub">
            读 {c.fileReads} · 写 {c.fileWrites} · 终端命令 {c.commands}
          </span>
        </div>
      </section>

      {/* 3. Active Context Category Breakdown Donut + Sorted Share List (100% of used context) */}
      <section className="ci-card">
        <button
          type="button"
          className="ci-fold-head"
          aria-expanded={breakdownOpen}
          onClick={() => setBreakdownOpen((v) => !v)}
        >
          <span className={`ci-chevron ${breakdownOpen ? 'open' : ''}`}>▸</span>
          <h2 className="ci-card-title">上下文分类占比</h2>
          <span className="spacer" />
          <span className="ci-card-sub" title={`当前已用合计 ${fmtNum(used)} tokens（点击扇区或条目跳检视）`}>
            按占比排序 · 合计 {fmtCompact(used)}
          </span>
        </button>
        {breakdownOpen ? (
          <>
            {usedSortedParts.length === 0 ? (
              <div className="ci-card-sub">暂无活跃上下文分类数据</div>
            ) : (
              <div className="ci-donut-wrap">
                <div className="lc-donut-row">
                  <Donut
                    size={104}
                    centerBold={fmtCompact(used)}
                    centerSub="已用上下文"
                    slices={usedSortedParts.map((p) => ({
                      key: p.key,
                      color: p.color,
                      value: p.value,
                      label: BUCKET_LABEL[p.key],
                      shortLabel: BUCKET_SHORT[p.key],
                      formatted: fmtCompact(p.value),
                    }))}
                    hoverKey={hoverCat}
                    onHoverKey={(k) => {
                      setHoverFree(false);
                      setHoverCat(k as OverviewBucketKey | null);
                    }}
                    onSelectKey={(k) => onJumpCategory(k as OverviewBucketKey)}
                  />
                  <SliceList
                    total={usedBreakdownTotal}
                    hoverKey={hoverCat}
                    onHoverKey={(k) => {
                      setHoverFree(false);
                      setHoverCat(k as OverviewBucketKey | null);
                    }}
                    onSelectKey={(k) => onJumpCategory(k as OverviewBucketKey)}
                    items={usedSortedParts.map((p) => {
                      const aPct = usedBreakdownTotal > 0 ? (p.value / usedBreakdownTotal) * 100 : 0;
                      const bPct = (p.value / effectiveBudget) * 100;
                      const actionHint =
                        p.key === 'system'
                          ? rulesList.length > 0
                            ? '点击查看本地 Rules'
                            : '反推估算基线'
                          : '点击跳检视';
                      return {
                        key: p.key,
                        label: BUCKET_LABEL[p.key],
                        color: p.color,
                        value: p.value,
                        formatted: fmtCompact(p.value),
                        title: `${BUCKET_LABEL[p.key]} [${BUCKET_TAG[p.key]}]: ${fmtNum(p.value)} tokens（占已用 ${fmtPct(aPct)} · 占压缩阈值 ${fmtPct(bPct)}，${actionHint}）`,
                      };
                    })}
                  />
                </div>
              </div>
            )}
            {s.hasPendingTail && s.pendingTailEstTokens > 0 ? (
              <div className="ci-pending-note" title={`约 ${fmtNum(s.pendingTailEstTokens)} tokens`}>
                另有未发送尾部步骤约 ~{fmtCompact(s.pendingTailEstTokens)}（将在下次模型调用时计入）。
              </div>
            ) : null}
          </>
        ) : null}
      </section>

      {/* 4. Session Cumulative Token Consumption Card (Input / Cache / Output breakdown) */}
      <section className="ci-card">
        <div className="ci-card-head">
          <h2 className="ci-card-title">会话累计消耗</h2>
          <div
            className="ci-usage-main"
            title={`总计 ${fmtNum(s.totalBilledTokens)} tokens（输入 ${fmtNum(s.sessionInputTokens)} + Cache ${fmtNum(s.sessionCacheReadTokens)} + 输出 ${fmtNum(s.totalOutputTokens)}）`}
          >
            {fmtCompact(s.totalBilledTokens)}
          </div>
        </div>

        <div
          className="ci-io-bar"
          role="img"
          aria-label="会话输入输出 Token 占比条"
          onMouseLeave={() => setHoverIo(null)}
        >
          {billedIoParts
            .filter((p) => p.value > 0)
            .map((p) => (
              <span
                key={p.key}
                className={hoverIo !== null && hoverIo !== p.key ? 'dim' : hoverIo === p.key ? 'on' : ''}
                style={{
                  width: `${Math.max(0.8, (p.value / billedTotal) * 100).toFixed(2)}%`,
                  background: p.color,
                }}
                title={`${p.detail}: ${fmtNum(p.value)} tokens (${fmtPct((p.value / billedTotal) * 100)})`}
                onMouseEnter={() => setHoverIo(p.key)}
              />
            ))}
        </div>

        <div className="ci-io-legend" onMouseLeave={() => setHoverIo(null)}>
          {billedIoParts.map((p) => {
            const on = hoverIo === p.key;
            const dim = hoverIo !== null && hoverIo !== p.key;
            return (
              <span
                key={p.key}
                className={`ci-io-item ${on ? 'on' : ''} ${dim ? 'dim' : ''}`}
                title={`${p.detail}: ${fmtNum(p.value)} tokens (${fmtPct((p.value / billedTotal) * 100)})`}
                onMouseEnter={() => setHoverIo(p.key)}
              >
                <i style={{ background: p.color }} />
                <span>{p.label}</span>
                <strong>{fmtCompact(p.value)}</strong>
                <em>{fmtPct((p.value / billedTotal) * 100, 1)}</em>
              </span>
            );
          })}
        </div>
      </section>

      {/* 5. Multi-Model Orchestrator Comparison (collapsible) */}
      {s.isMultiModel && snap.models.length > 1 ? (
        <section className="ci-card">
          <button
            type="button"
            className="ci-fold-head"
            aria-expanded={modelsOpen}
            onClick={() => setModelsOpen((v) => !v)}
          >
            <span className={`ci-chevron ${modelsOpen ? 'open' : ''}`}>▸</span>
            <h2 className="ci-card-title">多模型开销对比 (Orchestrator)</h2>
            <span className="spacer" />
            <span className="ci-card-sub">
              切换 {s.modelSwitches} 次 · 冷启动 ~{fmtCompact(s.switchColdPrefillTokens)}
            </span>
          </button>
          {modelsOpen ? (
            <div className="ci-models-body">
              {snap.models.map((m, idx) => {
                const color = MODEL_PALETTE[idx % MODEL_PALETTE.length];
                const hitPct = (m.cacheHitRate * 100).toFixed(1);
                const isCur = m.model === s.model;
                return (
                  <div key={m.model} className="ci-model-row">
                    <div className="ci-model-head">
                      <span className="ci-model-name" title={m.model}>
                        <span className="ci-dot round" style={{ background: color }} />
                        <span>{m.shortName}</span>
                        {isCur ? <span className="ci-tag-primary">当前</span> : null}
                      </span>
                      <span>
                        累计命中 <strong>{hitPct}%</strong> · {m.turns} 步
                      </span>
                    </div>
                    <div className="ci-model-hit-row">
                      <div className="ci-model-hit-bar">
                        <div
                          className="ci-model-hit-fill"
                          style={{ width: `${Math.min(100, m.cacheHitRate * 100).toFixed(1)}%`, background: color }}
                        />
                      </div>
                      <span className="ci-card-sub">
                        {fmtCompact(m.cacheReadTokens)} / {fmtCompact(m.totalPromptTokens)}
                      </span>
                    </div>
                    <div className="ci-model-stats">
                      <span>
                        最新上下文: <strong>{fmtCompact(m.latestPromptTokens)}</strong>
                      </span>
                      <span>
                        未命中: <strong>{fmtCompact(m.inputTokens)}</strong>
                      </span>
                      <span>
                        输出: <strong>{fmtCompact(m.outputTokens)}</strong>
                      </span>
                      {m.switchInCount > 0 ? (
                        <span>
                          切入 {m.switchInCount} 次 · 冷启动 ~<strong>{fmtCompact(m.switchColdPrefillTokens)}</strong>
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* 6. Active Window Tracked Resources (Reordered: Rules -> Skills -> Checkpoints -> MCP -> Subagents -> Commands -> Files) */}
      <section className="ci-card">
        <button
          type="button"
          className="ci-fold-head"
          aria-expanded={resourcesOpen}
          onClick={() => setResourcesOpen((v) => !v)}
        >
          <span className={`ci-chevron ${resourcesOpen ? 'open' : ''}`}>▸</span>
          <h2 className="ci-card-title">活跃窗口资源追踪</h2>
          <span className="spacer" />
          <span className="ci-card-sub">
            {rulesList.length} 规则 · {snap.skillTally.length} Skills · {activeCommands.total} 命令 · {activeFiles.length} 文件
          </span>
        </button>

        {resourcesOpen ? (
          <div className="ci-resources-body">
            {/* 1. Rules (highest structural impact) */}
            {rulesList.length > 0 ? (
              <details className="ci-sub-details" open>
                <summary>
                  <span>本地规则 Rules ({rulesList.length})</span>
                  <span className="ci-card-sub" title={`估算合计 ${fmtNum(localRef?.rulesEstTokens)} tokens`}>
                    ~{fmtCompact(localRef?.rulesEstTokens)}
                  </span>
                </summary>
                <div className="ci-res-list">
                  {rulesList.map((r) => (
                    <button
                      key={r.path}
                      type="button"
                      className="ci-res-item clickable"
                      title={`点击在「检视」中查看规则全文 (${fmtNum(r.estTokens)} tok)`}
                      onClick={() => onJumpRule(r.path)}
                    >
                      <div className="ci-res-main">
                        <span className="ci-res-title">
                          <span className={`ci-scope-tag ${r.scope}`}>{SCOPE_LABEL[r.scope]}</span> {r.label}
                        </span>
                        <span className="ci-res-path">{r.path}</span>
                      </div>
                      <div className="ci-res-meta">~{fmtCompact(r.estTokens)}</div>
                    </button>
                  ))}
                </div>
              </details>
            ) : null}

            {/* 2. Loaded Skills */}
            {snap.skillTally.length > 0 ? (
              <details className="ci-sub-details">
                <summary>
                  <span>已加载 Skills ({snap.skillTally.length})</span>
                  <span className="ci-card-sub">
                    {fmtCompact(snap.skillTally.reduce((a, b) => a + b.tokens, 0))}
                  </span>
                </summary>
                <div className="ci-res-list">
                  {snap.skillTally.map((sk) => (
                    <button
                      key={sk.name}
                      type="button"
                      className="ci-res-item clickable"
                      onClick={() => onJumpCategory('skill')}
                    >
                      <div className="ci-res-main">
                        <span className="ci-res-title">{sk.name}</span>
                        {sk.path ? <span className="ci-res-path">{sk.path}</span> : null}
                      </div>
                      <div className="ci-res-meta">
                        {sk.count} 次 · {fmtCompact(sk.tokens)}
                      </div>
                    </button>
                  ))}
                </div>
              </details>
            ) : null}

            {/* 3. Compaction Checkpoints */}
            {snap.checkpoints.length > 0 ? (
              <details className="ci-sub-details">
                <summary>
                  <span>压缩记录 Checkpoints ({snap.checkpoints.length})</span>
                  <span className="ci-card-sub">点击查看摘要</span>
                </summary>
                <div className="ci-res-list">
                  {snap.checkpoints.map((cp) => (
                    <button
                      key={cp.stepIndex}
                      type="button"
                      className="ci-res-item clickable"
                      onClick={() => onJumpStep(cp.stepIndex)}
                    >
                      <div className="ci-res-main">
                        <span className="ci-res-title">
                          Step #{cp.stepIndex} · {fmtCompact(cp.beforeTokens)} →{' '}
                          {cp.afterTokens ? fmtCompact(cp.afterTokens) : '—'}
                        </span>
                        <span className="ci-res-path">{cp.preview}</span>
                      </div>
                      <div className="ci-res-meta">{cp.savedTokens ? `省 ${fmtCompact(cp.savedTokens)}` : ''}</div>
                    </button>
                  ))}
                </div>
              </details>
            ) : null}

            {/* 4. MCP Tools */}
            {snap.mcpTally.length > 0 ? (
              <details className="ci-sub-details">
                <summary>
                  <span>MCP 调用 ({snap.mcpTally.length})</span>
                  <span className="ci-card-sub">
                    {fmtCompact(snap.mcpTally.reduce((a, b) => a + b.tokens, 0))}
                  </span>
                </summary>
                <div className="ci-res-list">
                  {snap.mcpTally.map((m) => (
                    <div key={m.name} className="ci-res-item">
                      <div className="ci-res-main">
                        <span className="ci-res-title mono">{m.name}</span>
                      </div>
                      <div className="ci-res-meta">
                        {m.count} 次{m.errors ? ` (${m.errors} 错)` : ''} · {fmtCompact(m.tokens)}
                      </div>
                    </div>
                  ))}
                </div>
              </details>
            ) : null}

            {/* 5. Subagents */}
            {snap.subagents.length > 0 ? (
              <details className="ci-sub-details">
                <summary>
                  <span>Subagents ({snap.subagents.length})</span>
                  <span
                    className="ci-link-btn"
                    onClick={(e) => {
                      e.preventDefault();
                      onOpenFleet();
                    }}
                  >
                    多代理拓扑 →
                  </span>
                </summary>
                <div className="ci-res-list">
                  {snap.subagents.map((sub) => (
                    <button
                      key={`${sub.stepIndex}-${sub.conversationId}`}
                      type="button"
                      className={`ci-res-item ${sub.conversationId ? 'clickable' : ''}`}
                      onClick={() => {
                        if (sub.conversationId && !openHostConversation(sub.conversationId)) {
                          onToast('跳转会话需在 Antigravity 桌面端中运行');
                        }
                      }}
                    >
                      <div className="ci-res-main">
                        <span className="ci-res-title">
                          {sub.role} ({sub.model})
                        </span>
                        <span className="ci-res-path">{sub.conversationId || '未解析到 ID'}</span>
                      </div>
                      <div className="ci-res-meta">{fmtCompact(sub.tokens)}</div>
                    </button>
                  ))}
                </div>
              </details>
            ) : null}

            {/* 6. Commands */}
            {activeCommands.total > 0 ? (
              <details className="ci-sub-details" open={activeCommands.failedCount > 0}>
                <summary>
                  <span>
                    命令执行 ({activeCommands.total}
                    {activeCommands.failedCount > 0 ? ` · ${activeCommands.failedCount} 失败` : ''})
                  </span>
                  <span className="ci-card-sub">状态 / 耗时 / 归因</span>
                </summary>
                <div className="ci-res-list">
                  {(activeCommands.failed.length > 0
                    ? activeCommands.failed.slice(0, 3)
                    : activeCommands.recent.slice(0, 5)
                  ).map((cmd) => (
                    <button
                      key={`${cmd.seq}-${cmd.firstLine}`}
                      type="button"
                      className={`ci-res-item clickable ${cmd.status === 'failed' ? 'err' : ''}`}
                      onClick={() => onJumpStep(cmd.seq)}
                    >
                      <div className="ci-res-main">
                        <span className="ci-res-title mono">{cmd.firstLine}</span>
                        <span className="ci-res-path">
                          Step #{cmd.seq} · {cmd.program}
                          {cmd.summary ? ` · ${cmd.summary}` : ''}
                        </span>
                      </div>
                      <div className="ci-res-meta">
                        {cmd.status === 'failed' ? (
                          <span className="ci-diff-del">exit {cmd.exitCode ?? '?'}</span>
                        ) : null}
                        <span>
                          {cmd.durationMs > 0 ? `${fmtDuration(cmd.durationMs)} · ` : ''}
                          {fmtCompact(cmd.tokens)}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              </details>
            ) : null}

            {/* 7. Read/Write Files (least structural -> placed at the bottom & collapsed by default) */}
            {activeFiles.length > 0 ? (
              <details className="ci-sub-details">
                <summary>
                  <span>读写文件 ({activeFiles.length})</span>
                  <span className="ci-card-sub">操作 / Diff / 归因</span>
                </summary>
                <div className="ci-res-list">
                  {activeFiles.slice(0, 12).map((f) => (
                    <button
                      key={f.path || f.name}
                      type="button"
                      className="ci-res-item clickable"
                      title={f.uri ? `点击在 Antigravity 打开 ${f.path}` : `点击定位 Step #${f.lastSeq}`}
                      onClick={() => {
                        if (f.uri && openWorkspaceFile(f.uri)) return;
                        if (f.uri) onToast('打开文件需在 Antigravity 桌面端中运行');
                        onJumpStep(f.lastSeq);
                      }}
                    >
                      <div className="ci-res-main">
                        <span className="ci-res-title">{f.name}</span>
                        <span className="ci-res-path">{f.path}</span>
                      </div>
                      <div className="ci-res-meta">
                        {f.added > 0 ? <span className="ci-diff-add">+{f.added}</span> : null}
                        {f.removed > 0 ? <span className="ci-diff-del">-{f.removed}</span> : null}
                        <span>
                          {f.reads ? `读${f.reads}` : ''}
                          {f.writes ? ` 改${f.writes}` : ''}
                          {f.searches ? ` 搜${f.searches}` : ''} · {fmtCompact(f.tokens)}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              </details>
            ) : null}

            {rulesList.length === 0 &&
            activeFiles.length === 0 &&
            snap.skillTally.length === 0 &&
            activeCommands.total === 0 &&
            snap.mcpTally.length === 0 &&
            snap.subagents.length === 0 &&
            snap.checkpoints.length === 0 ? (
              <div className="ci-card-sub">当前活跃窗口内尚未记录规则、Skill、命令、MCP 或文件调用。</div>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}
