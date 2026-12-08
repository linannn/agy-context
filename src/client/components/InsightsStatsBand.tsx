import { useEffect, useMemo, useState } from 'react';
import type { BilledCategory, InsightsPreset, InsightsSnapshot } from '../../shared/types.ts';
import { RING_COLOR, TIMING_COLOR } from '../../shared/categories.ts';
import { fmtCompact, fmtDuration, fmtNum, fmtPct } from '../../shared/format.ts';
import { makeT, ringLabelOf, type Locale } from '../i18n.ts';
import { Card, Donut, IconClock, IconPie, SliceList } from './Primitives.tsx';

const RING_SHORT_ZH: Record<BilledCategory, string> = {
  system: '系统底座',
  checkpoint: '压缩摘要',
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

export function InsightsStatsBand(props: {
  data: InsightsSnapshot;
  locale: Locale;
  preset: InsightsPreset;
  resetTick: number;
  onSelectPick: (pick: { kind: 'skill' | 'tool' | 'cmd'; name: string }) => void;
  onInspectSession: (convId: string) => void;
}) {
  const { data, locale, preset, resetTick, onSelectPick, onInspectSession } = props;
  const t = useMemo(() => makeT(locale), [locale]);

  const [tokenHover, setTokenHover] = useState<string | null>(null);
  const [tokenDrill, setTokenDrill] = useState<BilledCategory | null>(null);
  const [ioHover, setIoHover] = useState<string | null>(null);
  const [timeHover, setTimeHover] = useState<string | null>(null);
  const [timeDrill, setTimeDrill] = useState<'llm' | 'tools' | 'other' | null>(null);

  useEffect(() => {
    setTokenDrill(null);
    setTimeDrill(null);
  }, [preset, resetTick]);

  const k = data.kpis;
  const sortedTokenSlices = [...data.tokenBreakdown]
    .filter((b) => b.value > 0)
    .sort((a, b) => b.value - a.value);
  const tokenTotal = sortedTokenSlices.reduce((a, b) => a + b.value, 0);

  const ioRawTotal = (k.inputTokens || 0) + (k.cacheReadTokens || 0) + (k.outputTokens || 0);
  const ioTotal = Math.max(1, ioRawTotal);
  const ioParts = [
    { key: 'input', label: '输入', detail: '新输入（未命中 Cache）', value: k.inputTokens || 0, color: 'var(--color-blue-500)' },
    { key: 'cache', label: 'Cache', detail: 'Cache 命中读取', value: k.cacheReadTokens || 0, color: 'var(--color-green-500)' },
    { key: 'output', label: '输出', detail: '模型生成输出', value: k.outputTokens || 0, color: 'var(--color-amber-500)' },
  ];

  const sortedTimingSlices = [
    { key: 'llm' as const, label: t('timing.llm'), shortLabel: locale === 'zh' ? TIMING_SHORT_ZH.llm : 'Model', color: TIMING_COLOR.llm, value: data.timing.llmMs },
    { key: 'tools' as const, label: t('timing.tools'), shortLabel: locale === 'zh' ? TIMING_SHORT_ZH.tools : 'Tools', color: TIMING_COLOR.tools, value: data.timing.toolBusyMs },
    { key: 'other' as const, label: t('timing.other'), shortLabel: locale === 'zh' ? TIMING_SHORT_ZH.other : 'Overhead', color: TIMING_COLOR.other, value: data.timing.overheadMs },
  ]
    .filter((s) => s.value > 0)
    .sort((a, b) => b.value - a.value);

  const toolTokenTotal = Math.max(1, (data.toolTokenTally || []).reduce((a, b) => a + (b.tokens || 0), 0));
  const skillTokenTotal = Math.max(1, (data.skillTokenTally || []).reduce((a, b) => a + (b.tokens || 0), 0));
  const modelTimeTotal = Math.max(1, (data.models || []).reduce((a, b) => a + b.llmMs, 0));
  const cmdDurTotal = Math.max(1, (data.cmdDurationTally || []).reduce((a, b) => a + (b.durationMs || 0), 0));

  return (
    <div className="lc-ov-stats">
      <Card
        title={t('tokens.sources')}
        icon={<IconPie />}
        right={<span className="lc-card-sub">点击分类下钻明细</span>}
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
        {tokenDrill ? (
          <div className="lc-drill-panel">
            <div className="lc-drill-head">
              <span className="lc-sl-dot" style={{ background: RING_COLOR[tokenDrill] }} />
              <strong>{ringLabelOf(locale, tokenDrill)} · 细项占比</strong>
              <button type="button" className="lc-drill-close" onClick={() => setTokenDrill(null)}>
                收起 ×
              </button>
            </div>
            {tokenDrill === 'toolCalls' && (data.toolTokenTally || []).length > 0 ? (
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
            ) : tokenDrill === 'skill' && (data.skillTokenTally || []).length > 0 ? (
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
        ) : null}
      </Card>

      <div className="lc-ov-stats-col">
        <Card
          title={t('tokens.billing')}
          right={<span className="lc-card-sub">合计 {fmtCompact(ioRawTotal)}</span>}
        >
          <div className="lc-io-strip">
            <div
              className="lc-io-bar"
              role="img"
              aria-label="输入与输出 Token 计费构成"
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

        <Card
          title={t('time.title')}
          icon={<IconClock />}
          right={<span className="lc-card-sub">点击分类下钻明细</span>}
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
              {timeDrill === 'llm' && (data.models || []).length > 0 ? (
                <div className="lc-drill-list">
                  {data.models.slice(0, 8).map((m) => {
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
