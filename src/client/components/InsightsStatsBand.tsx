import { useEffect, useMemo, useState } from 'react';
import type { BilledCategory, InsightsPreset, InsightsSnapshot } from '../../shared/types.ts';
import { RING_COLOR, TIMING_COLOR } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtPct } from '../../shared/format.ts';
import { makeT, ringLabelOf, type Locale } from '../i18n.ts';
import { Card, Donut, IconClock, IconPie, SliceList } from './Primitives.tsx';
import { type TipSpec, useTip } from './Tooltip.tsx';

const RING_SHORT_ZH: Record<BilledCategory, string> = {
  system: '系统底座',
  checkpoint: '压缩与摘要',
  user: '用户消息',
  inject: '系统注入',
  skill: 'Skill',
  toolCalls: '工具调用',
  thinking: '推理思考',
  answers: '文本回复',
};

const TIMING_SHORT_ZH = {
  llm: '模型推理',
  tools: '工具执行',
  other: '调度开销',
} as const;

const MODEL_RANK_COLORS = [
  'var(--color-blue-500)',
  'var(--color-purple-500)',
  'var(--color-teal-500)',
  'var(--color-amber-500)',
  'var(--color-pink-500)',
  'var(--color-indigo-500)',
  'var(--color-orange-500)',
  'var(--color-green-500)',
] as const;

export function InsightsStatsBand(props: {
  data: InsightsSnapshot;
  locale: Locale;
  preset: InsightsPreset;
  resetTick: number;
  selectedModel?: string | null;
  onSelectPick: (pick: { kind: 'model' | 'skill' | 'tool' | 'cmd'; name: string; label?: string }) => void;
  onInspectSession: (convId: string) => void;
}) {
  const { data, locale, preset, resetTick, selectedModel = null, onSelectPick, onInspectSession } = props;
  const t = useMemo(() => makeT(locale), [locale]);
  const tip = useTip();

  const [tokenHover, setTokenHover] = useState<string | null>(null);
  const [tokenDrill, setTokenDrill] = useState<BilledCategory | null>(null);
  const [ioHover, setIoHover] = useState<string | null>(null);
  const [modelsExpanded, setModelsExpanded] = useState(false);
  const [timeHover, setTimeHover] = useState<string | null>(null);
  const [timeDrill, setTimeDrill] = useState<'llm' | 'tools' | 'other' | null>(null);

  useEffect(() => {
    setTokenDrill(null);
    setTimeDrill(null);
    setModelsExpanded(false);
  }, [preset, resetTick]);

  const k = data.kpis;
  const sortedTokenSlices = [...data.tokenBreakdown]
    .filter((b) => b.value > 0)
    .sort((a, b) => b.value - a.value);
  const tokenTotal = sortedTokenSlices.reduce((a, b) => a + b.value, 0);

  const ioTotal = Math.max(1, (k.inputTokens || 0) + (k.cacheReadTokens || 0) + (k.outputTokens || 0));
  const ioParts = [
    { key: 'input', label: '输入', detail: '新输入（未命中缓存）', value: k.inputTokens || 0, color: 'var(--color-blue-500)' },
    { key: 'cache', label: 'Cache', detail: '缓存命中读取', value: k.cacheReadTokens || 0, color: 'var(--color-green-500)' },
    { key: 'output', label: '输出', detail: '模型生成输出', value: k.outputTokens || 0, color: 'var(--color-amber-500)' },
  ];

  const sortedTimingSlices = [
    { key: 'llm' as const, label: t('timing.llm'), shortLabel: locale === 'zh' ? TIMING_SHORT_ZH.llm : 'Model', color: TIMING_COLOR.llm, value: data.timing.llmMs },
    { key: 'tools' as const, label: t('timing.tools'), shortLabel: locale === 'zh' ? TIMING_SHORT_ZH.tools : 'Tools', color: TIMING_COLOR.tools, value: data.timing.toolBusyMs },
    { key: 'other' as const, label: t('timing.other'), shortLabel: locale === 'zh' ? TIMING_SHORT_ZH.other : 'Overhead', color: TIMING_COLOR.other, value: data.timing.overheadMs },
  ]
    .filter((s) => s.value > 0)
    .sort((a, b) => b.value - a.value);

  const toolTokenTotal = Math.max(
    1,
    data.toolTokenTotal || (data.toolTokenTally || []).reduce((a, b) => a + (b.tokens || 0), 0),
  );
  const skillTokenTotal = Math.max(
    1,
    data.skillTokenTotal || (data.skillTokenTally || []).reduce((a, b) => a + (b.tokens || 0), 0),
  );
  const modelList = data.models || [];
  const modelTokenTotal = Math.max(1, modelList.reduce((a, b) => a + b.tokens, 0));
  const anyModelHasThinking = modelList.some((m) => m.thinkingTokens > 0);
  const shortNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of modelList) {
      counts.set(m.shortName, (counts.get(m.shortName) || 0) + 1);
    }
    return counts;
  }, [modelList]);
  const modelsByTime = useMemo(
    () => [...modelList].sort((a, b) => b.llmMs - a.llmMs || b.tokens - a.tokens),
    [modelList],
  );
  const modelTimeTotal = Math.max(1, modelList.reduce((a, b) => a + b.llmMs, 0));
  const cmdDurTotal = Math.max(
    1,
    data.cmdDurationTotal || (data.cmdDurationTally || []).reduce((a, b) => a + (b.durationMs || 0), 0),
  );

  const tokenSourcesCard = (
      <Card
        title={t('tokens.sources')}
        icon={<IconPie />}
      >
        <div className="lc-donut-row">
          <Donut
            slices={sortedTokenSlices.map((b) => ({
              key: b.key,
              color: RING_COLOR[b.key],
              value: b.value,
              label: ringLabelOf(locale, b.key),
              shortLabel: locale === 'zh' ? RING_SHORT_ZH[b.key] : ringLabelOf(locale, b.key),
              formatted: fmtCompact(b.value),
            }))}
            size={104}
            centerBold={fmtCompact(tokenTotal)}
            centerSub={t('tokens.billed')}
            hoverKey={tokenHover}
            onHoverKey={setTokenHover}
            activeKey={tokenDrill}
            onSelectKey={(kSel) => {
              const cat = kSel as BilledCategory;
              setTokenDrill((prev) => (prev === cat ? null : cat));
            }}
          />
          <SliceList
            items={sortedTokenSlices.map((b) => ({
              key: b.key,
              label: ringLabelOf(locale, b.key),
              color: RING_COLOR[b.key],
              value: b.value,
              formatted: fmtCompact(b.value),
            }))}
            total={tokenTotal}
            hoverKey={tokenHover}
            onHoverKey={setTokenHover}
            activeKey={tokenDrill}
            onSelectKey={(kSel) => {
              const cat = kSel as BilledCategory;
              setTokenDrill((prev) => (prev === cat ? null : cat));
            }}
          />
        </div>

        {/* Interactive Token Drilldown Drawer */}
        {tokenDrill ? (() => {
          // Tradeoff: tool/skill drilldowns rank cumulative raw result/load size across calls (excluding
          // per-turn prompt re-send multiples) to keep the ledger compact; show the exact metric in the header.
          const drillIsToolSize = tokenDrill === 'toolCalls' && (data.toolTokenTally || []).length > 0;
          const drillIsSkillSize = tokenDrill === 'skill' && (data.skillTokenTally || []).length > 0;
          const drillHead = drillIsToolSize
            ? '工具结果 · 累计产出体积'
            : drillIsSkillSize
              ? 'Skill 注入 · 累计加载体积'
              : `${ringLabelOf(locale, tokenDrill)} · 细项占比`;
          return (
          <div className="lc-drill-panel">
            <div className="lc-drill-head">
              <span className="lc-sl-dot" style={{ background: RING_COLOR[tokenDrill] }} />
              <strong>{drillHead}</strong>
              <button type="button" className="lc-drill-close" onClick={() => setTokenDrill(null)}>
                收起 ×
              </button>
            </div>
            {drillIsToolSize ? (
              <div className="lc-drill-list">
                {data.toolTokenTally.slice(0, 8).map((item) => {
                  const pct = ((item.tokens || 0) / toolTokenTotal) * 100;
                  return (
                    <button
                      key={item.name}
                      type="button"
                      className="lc-drill-row"
                      title="点击按此工具筛选下方会话"
                      onClick={() => onSelectPick({ kind: 'tool', name: item.name })}
                    >
                      <span className="lc-drill-name mono">{item.name}</span>
                      <span className="lc-drill-bar-wrap">
                        <span
                          className="lc-drill-bar"
                          style={{ width: `${Math.max(3, pct).toFixed(1)}%`, background: RING_COLOR.toolCalls }}
                        />
                      </span>
                      <span className="lc-drill-val">
                        {fmtCompact(item.tokens || 0)} · {fmtPct(pct, 0)}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : drillIsSkillSize ? (
              <div className="lc-drill-list">
                {data.skillTokenTally.slice(0, 8).map((item) => {
                  const pct = ((item.tokens || 0) / skillTokenTotal) * 100;
                  return (
                    <button
                      key={item.name}
                      type="button"
                      className="lc-drill-row"
                      title="点击按此 Skill 筛选下方会话"
                      onClick={() => onSelectPick({ kind: 'skill', name: item.name })}
                    >
                      <span className="lc-drill-name mono">{item.name}</span>
                      <span className="lc-drill-bar-wrap">
                        <span
                          className="lc-drill-bar"
                          style={{ width: `${Math.max(3, pct).toFixed(1)}%`, background: RING_COLOR.skill }}
                        />
                      </span>
                      <span className="lc-drill-val">
                        {fmtCompact(item.tokens || 0)} · {fmtPct(pct, 0)}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (data.categoryTopSessions?.[tokenDrill] || []).length > 0 ? (
              <div className="lc-drill-list">
                {data.categoryTopSessions[tokenDrill]!.map((sess) => {
                  const catVal = Math.max(1, sortedTokenSlices.find((x) => x.key === tokenDrill)?.value || 1);
                  const pct = (sess.tokens / catVal) * 100;
                  return (
                    <button
                      key={sess.id}
                      type="button"
                      className="lc-drill-row"
                      title={`点击查看「${sess.title}」上下文`}
                      onClick={() => onInspectSession(sess.id)}
                    >
                      <span className="lc-drill-name">{sess.title}</span>
                      <span className="lc-drill-bar-wrap">
                        <span
                          className="lc-drill-bar"
                          style={{ width: `${Math.max(3, pct).toFixed(1)}%`, background: RING_COLOR[tokenDrill] }}
                        />
                      </span>
                      <span className="lc-drill-val">
                        {fmtCompact(sess.tokens)} · {fmtPct(pct, 0)}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="lc-card-sub">当前时间范围内暂无更细粒度的下钻数据</div>
            )}
          </div>
          );
        })() : null}
      </Card>
  );

  return (
    <div className="lc-ov-stats">
      <div className="lc-ov-stats-col">
        <Card title={t('tokens.billing')}>
          <div className="lc-io-strip">
            <div
              className="lc-io-bar"
              role="img"
              aria-label="输入与输出 Token 累计消耗构成"
              onMouseLeave={() => setIoHover(null)}
            >
              {ioParts
                .filter((p) => p.value > 0)
                .map((p) => (
                  <span
                    key={p.key}
                    className={ioHover !== null && ioHover !== p.key ? 'dim' : ioHover === p.key ? 'on' : ''}
                    style={{
                      width: `${Math.max(1, (p.value / ioTotal) * 100).toFixed(2)}%`,
                      background: p.color,
                    }}
                    title={`${p.detail}: ${fmtNum(p.value)} tokens (${fmtPct((p.value / ioTotal) * 100)})`}
                    onMouseEnter={() => setIoHover(p.key)}
                  />
                ))}
            </div>
            <div className="lc-io-legend" onMouseLeave={() => setIoHover(null)}>
              {ioParts.map((p) => {
                const on = ioHover === p.key;
                const dim = ioHover !== null && ioHover !== p.key;
                return (
                  <span
                    key={p.key}
                    className={`lc-io-item ${on ? 'on' : ''} ${dim ? 'dim' : ''}`}
                    title={`${p.detail}: ${fmtNum(p.value)} tokens (${fmtPct((p.value / ioTotal) * 100)})`}
                    onMouseEnter={() => setIoHover(p.key)}
                  >
                    <i style={{ background: p.color }} />
                    <span>{p.label}</span>
                    <b>{fmtCompact(p.value)}</b>
                    <em>{fmtPct((p.value / ioTotal) * 100, 1)}</em>
                  </span>
                );
              })}
            </div>
          </div>
        </Card>

        {modelList.length > 0 ? (
          <Card title="模型分布">
            <div className="lc-model-list">
              {(modelsExpanded ? modelList : modelList.slice(0, 5)).map((m, idx) => {
                const share = (m.tokens / modelTokenTotal) * 100;
                const barW = Math.max(2, share);
                const color = MODEL_RANK_COLORS[idx % MODEL_RANK_COLORS.length];
                const safeTok = Math.max(1, m.tokens);
                const safeOut = Math.max(1, m.outputTokens);
                const hasPrompt = m.inputTokens + m.cacheReadTokens > 0;
                const active = selectedModel === m.model;
                const hasCollision = (shortNameCounts.get(m.shortName) || 0) > 1;
                const displayName = hasCollision && m.model !== m.shortName ? m.model : m.shortName;
                const modelTip: TipSpec = {
                  head: `${displayName} · ${fmtCompact(m.tokens)} (${fmtPct(share)})`,
                  rows: [
                    {
                      label: '新输入',
                      value: fmtCompact(m.inputTokens),
                      sub: fmtPct((m.inputTokens / safeTok) * 100),
                      color: 'var(--color-blue-500)',
                    },
                    {
                      label: 'Cache 读取',
                      value: fmtCompact(m.cacheReadTokens),
                      sub: fmtPct((m.cacheReadTokens / safeTok) * 100),
                      color: 'var(--color-green-500)',
                    },
                    {
                      label: '生成输出',
                      value: fmtCompact(m.outputTokens),
                      sub: fmtPct((m.outputTokens / safeTok) * 100),
                      color: 'var(--color-amber-500)',
                    },
                    ...(m.thinkingTokens > 0
                      ? [
                          {
                            label: '其中思考',
                            value: fmtCompact(m.thinkingTokens),
                            sub: `占输出 ${fmtPct((m.thinkingTokens / safeOut) * 100, 0)}`,
                            color: 'var(--color-violet-500)',
                          },
                        ]
                      : []),
                    {
                      label: '缓存命中率',
                      value: fmtPct(m.cacheHitRate * 100),
                    },
                  ],
                  ...(m.model !== displayName ? { note: m.model } : {}),
                  foot: `${fmtCompact(m.calls)} 次请求 · ${fmtDuration(m.llmMs)}${m.tps > 0 ? ` · ${m.tps} tok/s` : ''}`,
                };
                return (
                  <button
                    key={m.model}
                    type="button"
                    className={`lc-model-row ${active ? 'on' : ''}`}
                    aria-pressed={active}
                    {...tip<HTMLButtonElement>(modelTip)}
                    onClick={() => onSelectPick({ kind: 'model', name: m.model, label: displayName })}
                  >
                    <div className="lc-model-top">
                      <span className="lc-model-name">
                        <i className="lc-model-dot" style={{ background: color }} aria-hidden="true" />
                        <span>{displayName}</span>
                      </span>
                      <span className="lc-model-val">
                        <b>{fmtCompact(m.tokens)}</b>
                        <span className="lc-model-pct">{fmtPct(share, 0)}</span>
                      </span>
                    </div>
                    <div className="lc-model-track" aria-hidden="true">
                      <span className="lc-model-fill" style={{ width: `${barW.toFixed(1)}%`, background: color }} />
                    </div>
                    <div className={`lc-model-stats ${anyModelHasThinking ? '' : 'cols-3'}`}>
                      <div className="lc-model-stat">
                        <span className="lc-model-stat-lbl">请求次数</span>
                        <span className="lc-model-stat-val">{fmtCompact(m.calls)}</span>
                      </div>
                      <div className="lc-model-stat">
                        <span className="lc-model-stat-lbl">缓存命中</span>
                        <span className={`lc-model-stat-val ${hasPrompt ? '' : 'empty'}`}>
                          {hasPrompt ? fmtPct(m.cacheHitRate * 100) : '-'}
                        </span>
                      </div>
                      {anyModelHasThinking ? (
                        <div className="lc-model-stat">
                          <span className="lc-model-stat-lbl">思考消耗</span>
                          <span className={`lc-model-stat-val ${m.thinkingTokens > 0 ? '' : 'empty'}`}>
                            {m.thinkingTokens > 0 ? fmtCompact(m.thinkingTokens) : '-'}
                          </span>
                        </div>
                      ) : null}
                      <div className="lc-model-stat">
                        <span className="lc-model-stat-lbl">输出速率</span>
                        <span className={`lc-model-stat-val ${m.tps > 0 ? '' : 'empty'}`}>
                          {m.tps > 0 ? (
                            <>
                              {m.tps}
                              <span className="lc-model-unit">tok/s</span>
                            </>
                          ) : (
                            '-'
                          )}
                        </span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
            {modelList.length > 5 ? (
              <button
                type="button"
                className="lc-model-more"
                onClick={() => setModelsExpanded((v) => !v)}
              >
                {modelsExpanded ? '收起 ▴' : `展开其余 ${modelList.length - 5} 个 ▾`}
              </button>
            ) : null}
          </Card>
        ) : null}
      </div>

      <div className="lc-ov-stats-col">
        {tokenSourcesCard}

        <Card
          title={t('time.title')}
          icon={<IconClock />}
        >
          <div className="lc-donut-row">
            <Donut
              slices={sortedTimingSlices.map((s) => ({
                ...s,
                formatted: fmtDuration(s.value),
              }))}
              size={100}
              centerBold={fmtDuration(data.timing.activeMs)}
              centerSub={t('time.active')}
              hoverKey={timeHover}
              onHoverKey={setTimeHover}
              activeKey={timeDrill}
              onSelectKey={(kSel) => {
                const tk = kSel as 'llm' | 'tools' | 'other';
                setTimeDrill((prev) => (prev === tk ? null : tk));
              }}
            />
            <SliceList
              items={sortedTimingSlices.map((s) => ({ ...s, formatted: fmtDuration(s.value) }))}
              total={data.timing.activeMs}
              hoverKey={timeHover}
              onHoverKey={setTimeHover}
              activeKey={timeDrill}
              onSelectKey={(kSel) => {
                const tk = kSel as 'llm' | 'tools' | 'other';
                setTimeDrill((prev) => (prev === tk ? null : tk));
              }}
            />
          </div>

          {/* Interactive Timing Drilldown Drawer */}
          {timeDrill ? (
            <div className="lc-drill-panel">
              <div className="lc-drill-head">
                <span className="lc-sl-dot" style={{ background: TIMING_COLOR[timeDrill] }} />
                <strong>
                  {timeDrill === 'llm'
                    ? '各模型推理耗时与速率'
                    : timeDrill === 'tools'
                      ? '命令与工具执行分布'
                      : '调度与等待开销说明'}
                </strong>
                <button type="button" className="lc-drill-close" onClick={() => setTimeDrill(null)}>
                  收起 ×
                </button>
              </div>
              {timeDrill === 'llm' && modelsByTime.length > 0 ? (
                <div className="lc-drill-list">
                  {modelsByTime.slice(0, 8).map((m) => {
                    const pct = (m.llmMs / modelTimeTotal) * 100;
                    return (
                      <div key={m.model} className="lc-drill-row static" title={m.model}>
                        <span className="lc-drill-name mono">{m.shortName}</span>
                        <span className="lc-drill-bar-wrap">
                          <span
                            className="lc-drill-bar"
                            style={{ width: `${Math.max(3, pct).toFixed(1)}%`, background: TIMING_COLOR.llm }}
                          />
                        </span>
                        <span className="lc-drill-val">
                          {fmtDuration(m.llmMs)}
                          {m.tps > 0 ? ` · ${m.tps} tok/s` : ` · ${fmtCompact(m.calls)} 次`}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : timeDrill === 'tools' ? (
                (data.cmdDurationTally || []).some((c) => (c.durationMs || 0) > 0) ? (
                  <div className="lc-drill-list">
                    {data.cmdDurationTally
                      .filter((c) => (c.durationMs || 0) > 0)
                      .slice(0, 8)
                      .map((c) => {
                        const pct = ((c.durationMs || 0) / cmdDurTotal) * 100;
                        return (
                          <button
                            key={c.name}
                            type="button"
                            className="lc-drill-row"
                            title="点击按此命令筛选下方会话"
                            onClick={() => onSelectPick({ kind: 'cmd', name: c.name })}
                          >
                            <span className="lc-drill-name mono">{c.name}</span>
                            <span className="lc-drill-bar-wrap">
                              <span
                                className="lc-drill-bar"
                                style={{ width: `${Math.max(3, pct).toFixed(1)}%`, background: TIMING_COLOR.tools }}
                              />
                            </span>
                            <span className="lc-drill-val">
                              {fmtDuration(c.durationMs || 0)} · {fmtCompact(c.count)} 次
                            </span>
                          </button>
                        );
                      })}
                  </div>
                ) : data.tools.length > 0 ? (
                  <div className="lc-drill-list">
                    {data.tools.slice(0, 6).map((tl) => {
                      const maxC = Math.max(1, data.tools[0]?.count || 1);
                      return (
                        <button
                          key={tl.name}
                          type="button"
                          className="lc-drill-row"
                          onClick={() => onSelectPick({ kind: 'tool', name: tl.name })}
                        >
                          <span className="lc-drill-name mono">{tl.name}</span>
                          <span className="lc-drill-bar-wrap">
                            <span
                              className="lc-drill-bar"
                              style={{ width: `${Math.max(4, (tl.count / maxC) * 100).toFixed(1)}%`, background: TIMING_COLOR.tools }}
                            />
                          </span>
                          <span className="lc-drill-val">{fmtCompact(tl.count)} 次</span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="lc-card-sub">当前时间范围内暂无工具执行记录</div>
                )
              ) : (
                <div className="lc-card-sub">
                  活跃总耗时 {fmtDuration(data.timing.activeMs)} · 已剔除空闲等待 {fmtDuration(data.timing.idleCarvedMs)} ·
                  共 {fmtCompact(data.timing.llmCalls)} 次模型调用、{fmtCompact(data.timing.toolCalls)} 次工具调用
                </div>
              )}
            </div>
          ) : null}
        </Card>
      </div>
    </div>
  );
}
