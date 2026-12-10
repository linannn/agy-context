import { useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '../../shared/types.ts';
import { fmtCompact, fmtPct } from '../../shared/format.ts';
import { type TipSpec, useTip } from './Tooltip.tsx';

export function SessionConsumptionCard(props: {
  conversationId: string;
  summary: SessionSummary;
}) {
  const { conversationId, summary: s } = props;
  const tip = useTip();
  const [hoverIo, setHoverIo] = useState<string | null>(null);
  const [hoverSubSplit, setHoverSubSplit] = useState<'main' | 'sub' | null>(null);
  const [subUsageOpen, setSubUsageOpen] = useState(false);
  const subUsageListRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setHoverIo(null);
    setHoverSubSplit(null);
    setSubUsageOpen(false);
  }, [conversationId]);

  const ioSum = (s.sessionInputTokens || 0) + (s.sessionCacheReadTokens || 0) + (s.totalOutputTokens || 0);
  const billedTotal = Math.max(1, ioSum);
  const thinkingTokens = s.generatedReasoning || 0;
  const outputTokens = s.totalOutputTokens || 0;
  const billedIoParts = [
    { key: 'input', label: '输入', value: s.sessionInputTokens || 0, color: 'var(--color-blue-500)' },
    { key: 'cache', label: 'Cache', value: s.sessionCacheReadTokens || 0, color: 'var(--color-green-500)' },
    { key: 'output', label: '输出', value: outputTokens, color: 'var(--color-amber-500)' },
  ];
  const outputThinkingTip: TipSpec | null =
    thinkingTokens > 0 && outputTokens > 0
      ? {
          rows: [
            {
              label: '其中思考',
              value: fmtCompact(thinkingTokens),
              sub: `占输出 ${fmtPct((thinkingTokens / Math.max(1, outputTokens)) * 100, 0)}`,
              color: 'var(--color-amber-500)',
            },
          ],
        }
      : null;

  return (
    <section className="ci-card">
      <div className="ci-card-head">
        <h2 className="ci-card-title">会话累计消耗</h2>
        <div className="ci-usage-main">{fmtCompact(s.totalBilledTokens)}</div>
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
                flex: `${p.value} 1 0%`,
                background: p.color,
              }}
              {...(p.key === 'output'
                ? tip<HTMLSpanElement>(outputThinkingTip, { onMouseEnter: () => setHoverIo(p.key) })
                : { onMouseEnter: () => setHoverIo(p.key) })}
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
              {...(p.key === 'output'
                ? tip<HTMLSpanElement>(outputThinkingTip, { onMouseEnter: () => setHoverIo(p.key) })
                : { onMouseEnter: () => setHoverIo(p.key) })}
            >
              <i style={{ background: p.color }} />
              <span>{p.label}</span>
              <strong>{fmtCompact(p.value)}</strong>
              <em>{fmtPct((p.value / billedTotal) * 100, 1)}</em>
            </span>
          );
        })}
      </div>

      {!s.parentConversationId && s.subagentUsage && s.subagentUsage.count > 0 && s.subagentUsage.billedTokens > 0 ? (() => {
        const su = s.subagentUsage;
        const mainBilled = s.totalBilledTokens || 0;
        const subBilled = su.billedTokens;
        const combined = mainBilled + subBilled;
        const combinedSafe = Math.max(1, combined);
        const mainPct = (mainBilled / combinedSafe) * 100;
        const subPct = (subBilled / combinedSafe) * 100;
        const subSafe = Math.max(1, subBilled);
        const subPrompt = su.inputTokens + su.cacheReadTokens;
        const subHitPct = subPrompt > 0 ? (su.cacheReadTokens / subPrompt) * 100 : 0;
        const maxSub = Math.max(1, su.items[0]?.billedTokens || 1);
        const subSplitTip: TipSpec = {
          head: `${su.count}${su.truncated ? '+' : ''} 个子代理 · ${fmtCompact(subBilled)} (${fmtPct(subPct, 1)})`,
          rows: [
            {
              label: '新输入',
              value: fmtCompact(su.inputTokens),
              sub: fmtPct((su.inputTokens / subSafe) * 100),
              color: 'var(--color-blue-500)',
            },
            {
              label: 'Cache 读取',
              value: fmtCompact(su.cacheReadTokens),
              sub: fmtPct((su.cacheReadTokens / subSafe) * 100),
              color: 'var(--color-green-500)',
            },
            {
              label: '生成输出',
              value: fmtCompact(su.outputTokens),
              sub: fmtPct((su.outputTokens / subSafe) * 100),
              color: 'var(--color-amber-500)',
            },
          ],
          foot: `子代理缓存命中率 ${fmtPct(subHitPct)}`,
        };
        return (
          <div className="ci-subusage">
            <div className="ci-subusage-head">
              <div className="ci-subusage-title">
                <span>含子代理合计</span>
                <strong>{fmtCompact(combined)}</strong>
              </div>
              <button
                type="button"
                className="ci-subusage-btn"
                aria-expanded={subUsageOpen}
                onClick={() => {
                  const next = !subUsageOpen;
                  setSubUsageOpen(next);
                  if (next) {
                    requestAnimationFrame(() => {
                      subUsageListRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                    });
                  }
                }}
              >
                明细 {subUsageOpen ? '▴' : '▾'}
              </button>
            </div>

            <div
              className="ci-io-bar ci-subusage-bar"
              role="img"
              aria-label="主会话与子代理 Token 对比条"
              onMouseLeave={() => setHoverSubSplit(null)}
            >
              {mainBilled > 0 ? (
                <span
                  className={hoverSubSplit === 'sub' ? 'dim' : hoverSubSplit === 'main' ? 'on' : ''}
                  style={{ width: `${Math.max(0.8, mainPct).toFixed(2)}%`, background: 'var(--color-slate-500)' }}
                  onMouseEnter={() => setHoverSubSplit('main')}
                />
              ) : null}
              <span
                className={hoverSubSplit === 'main' ? 'dim' : hoverSubSplit === 'sub' ? 'on' : ''}
                style={{ width: `${Math.max(0.8, subPct).toFixed(2)}%`, background: 'var(--color-violet-500)' }}
                {...tip<HTMLSpanElement>(subSplitTip, { onMouseEnter: () => setHoverSubSplit('sub') })}
              />
            </div>

            <div className="ci-io-legend" onMouseLeave={() => setHoverSubSplit(null)}>
              <span
                className={`ci-io-item ${hoverSubSplit === 'main' ? 'on' : ''} ${hoverSubSplit === 'sub' ? 'dim' : ''}`}
                onMouseEnter={() => setHoverSubSplit('main')}
              >
                <i style={{ background: 'var(--color-slate-500)' }} />
                <span>主会话</span>
                <strong>{fmtCompact(mainBilled)}</strong>
                <em>{fmtPct(mainPct, 1)}</em>
              </span>
              <span
                className={`ci-io-item ${hoverSubSplit === 'sub' ? 'on' : ''} ${hoverSubSplit === 'main' ? 'dim' : ''}`}
                {...tip<HTMLSpanElement>(subSplitTip, { onMouseEnter: () => setHoverSubSplit('sub') })}
              >
                <i style={{ background: 'var(--color-violet-500)' }} />
                <span>
                  {su.count}
                  {su.truncated ? '+' : ''} 子代理
                </span>
                <strong>{fmtCompact(subBilled)}</strong>
                <em>{fmtPct(subPct, 1)}</em>
              </span>
            </div>

            {subUsageOpen ? (
              <div ref={subUsageListRef} className="ci-subusage-list">
                {su.items.map((it) => {
                  const barPct = Math.max(4, (it.billedTokens / maxSub) * 100);
                  const itSafe = Math.max(1, it.billedTokens);
                  const itPrompt = it.inputTokens + it.cacheReadTokens;
                  const itHitPct = itPrompt > 0 ? (it.cacheReadTokens / itPrompt) * 100 : 0;
                  const itParts = [
                    { key: 'input', value: it.inputTokens, color: 'var(--color-blue-500)' },
                    { key: 'cache', value: it.cacheReadTokens, color: 'var(--color-green-500)' },
                    { key: 'output', value: it.outputTokens, color: 'var(--color-amber-500)' },
                  ];
                  const rowTip: TipSpec = {
                    head: `${it.label}${it.shortModel ? ` · ${it.shortModel}` : ''}`,
                    rows: [
                      {
                        label: '新输入',
                        value: fmtCompact(it.inputTokens),
                        sub: fmtPct((it.inputTokens / itSafe) * 100),
                        color: 'var(--color-blue-500)',
                      },
                      {
                        label: 'Cache 读取',
                        value: fmtCompact(it.cacheReadTokens),
                        sub: fmtPct((it.cacheReadTokens / itSafe) * 100),
                        color: 'var(--color-green-500)',
                      },
                      {
                        label: '生成输出',
                        value: fmtCompact(it.outputTokens),
                        sub: fmtPct((it.outputTokens / itSafe) * 100),
                        color: 'var(--color-amber-500)',
                      },
                    ],
                    foot: it.deleted
                      ? `缓存命中率 ${fmtPct(itHitPct)} · 历史账本（transcript 已删）`
                      : `缓存命中率 ${fmtPct(itHitPct)}`,
                  };
                  return (
                    <div key={it.id} className="ci-subusage-row" {...tip<HTMLDivElement>(rowTip)}>
                      <div className="ci-subusage-row-top">
                        <span className="ci-subusage-name">{it.label}</span>
                        {it.shortModel ? <span className="ci-subusage-model">{it.shortModel}</span> : null}
                        {it.deleted ? <span className="ci-subusage-tag">已删</span> : null}
                        <span className="ci-subusage-val">{fmtCompact(it.billedTokens)}</span>
                      </div>
                      <div className="ci-subusage-meter">
                        <span className="ci-subusage-meter-fill" style={{ width: `${barPct.toFixed(1)}%` }}>
                          {itParts
                            .filter((p) => p.value > 0)
                            .map((p) => (
                              <span
                                key={p.key}
                                style={{
                                  width: `${Math.max(1, (p.value / itSafe) * 100).toFixed(2)}%`,
                                  background: p.color,
                                }}
                              />
                            ))}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })() : null}
    </section>
  );
}
