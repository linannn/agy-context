import type { SyntheticEvent } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { InsightsDailyPoint, InsightsPreset } from '../../shared/types.ts';
import { fmtCompact } from '../../shared/format.ts';

export function InsightsHeatmap(props: {
  heatmapDays: InsightsDailyPoint[];
  preset: InsightsPreset;
  rangeFrom: string;
  rangeTo: string;
  selectedDay: string | null;
  heatMetric: 'tokens' | 'sessions';
  resetTick: number;
  onHeatMetricChange: (m: 'tokens' | 'sessions') => void;
  onSelectDay: (day: string | null) => void;
}) {
  const {
    heatmapDays,
    preset,
    rangeFrom,
    rangeTo,
    selectedDay,
    heatMetric,
    resetTick,
    onHeatMetricChange,
    onSelectDay,
  } = props;

  const heatBoxRef = useRef<HTMLDivElement | null>(null);
  const heatScrollRef = useRef<HTMLDivElement | null>(null);
  const [hoverHeat, setHoverHeat] = useState<{
    day: InsightsDailyPoint;
    inRange: boolean;
    left: number;
    top: number;
    below: boolean;
  } | null>(null);

  useEffect(() => {
    setHoverHeat(null);
  }, [preset, resetTick]);

  // Organize dynamic Monday-aligned history (16..52 weeks) into weekly columns with bottom month labels
  const heatCols = useMemo(() => {
    if (heatmapDays.length === 0) return [];
    const cols: Array<{ monthLabel: string; days: InsightsDailyPoint[] }> = [];
    let lastLabeledCol = -10;
    for (let i = 0; i < heatmapDays.length; i += 7) {
      const wIdx = Math.floor(i / 7);
      const slice = heatmapDays.slice(i, i + 7);
      const firstOfMonth = slice.find((d) => d.day.endsWith('-01'));
      let monthLabel = '';
      if (firstOfMonth) {
        if (wIdx - lastLabeledCol >= 3) {
          monthLabel = `${Number(firstOfMonth.day.slice(5, 7))}月`;
          lastLabeledCol = wIdx;
        }
      } else if (wIdx === 0 && slice[0]) {
        const nextSlice = heatmapDays.slice(7, 21);
        const monthChangeSoon = nextSlice.some((d) => d.day.endsWith('-01'));
        if (!monthChangeSoon) {
          monthLabel = `${Number(slice[0].day.slice(5, 7))}月`;
          lastLabeledCol = wIdx;
        }
      }
      cols.push({ monthLabel, days: slice });
    }
    return cols;
  }, [heatmapDays]);

  const activeHeatDays = useMemo(
    () => heatmapDays.filter((d) => d.billedTokens > 0 || d.sessions > 0).length,
    [heatmapDays],
  );

  const maxHeat = useMemo(() => {
    if (heatmapDays.length === 0) return 0;
    return Math.max(
      0,
      ...heatmapDays.map((d) => (heatMetric === 'tokens' ? d.billedTokens : d.sessions)),
    );
  }, [heatmapDays, heatMetric]);

  // Scroll calendar heatmap to the newest (rightmost) weeks on open/span change and stay pinned across resize
  useEffect(() => {
    const sc = heatScrollRef.current;
    if (!sc) return;
    let pinnedRight = true;
    const pinToRight = () => {
      sc.scrollLeft = sc.scrollWidth;
    };
    const raf = requestAnimationFrame(pinToRight);
    const onScroll = () => {
      pinnedRight = sc.scrollWidth - (sc.scrollLeft + sc.clientWidth) <= 12;
    };
    sc.addEventListener('scroll', onScroll, { passive: true });
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (pinnedRight) pinToRight();
          })
        : null;
    ro?.observe(sc);
    return () => {
      cancelAnimationFrame(raf);
      sc.removeEventListener('scroll', onScroll);
      ro?.disconnect();
    };
  }, [heatCols.length]);

  const heatLevel = (val: number): number => {
    if (val <= 0 || maxHeat <= 0) return 0;
    const ratio = val / maxHeat;
    if (ratio >= 0.75) return 4;
    if (ratio >= 0.45) return 3;
    if (ratio >= 0.2) return 2;
    return 1;
  };

  return (
    <div ref={heatBoxRef} className="lc-heat-wrap" onMouseLeave={() => setHoverHeat(null)}>
      <div
        ref={heatScrollRef}
        className="lc-heat-scroll"
        onScroll={() => setHoverHeat(null)}
      >
        <div className="lc-heat-inner">
          <div className="lc-heat-cols">
            {heatCols.map((col, wIdx) => (
              <div key={wIdx} className="lc-heat-col">
                {col.days.map((d) => {
                  const v = heatMetric === 'tokens' ? d.billedTokens : d.sessions;
                  const lv = heatLevel(v);
                  const on = selectedDay === d.day;
                  const inRange =
                    preset === 'all' || (d.day >= rangeFrom && d.day <= rangeTo);
                  const showTip = (ev: SyntheticEvent<HTMLElement>) => {
                    const box = heatBoxRef.current?.getBoundingClientRect();
                    const cell = ev.currentTarget.getBoundingClientRect();
                    if (!box) return;
                    const tipW = Math.min(216, Math.max(120, box.width - 16));
                    const centerX = cell.left - box.left + cell.width / 2;
                    const left = Math.max(8, Math.min(centerX - tipW / 2, box.width - tipW - 8));
                    const topY = cell.top - box.top;
                    const below = topY < 66;
                    setHoverHeat({
                      day: d,
                      inRange,
                      left,
                      top: below ? cell.bottom - box.top + 6 : topY - 6,
                      below,
                    });
                  };
                  if (!inRange) {
                    return (
                      <span
                        key={d.day}
                        aria-hidden="true"
                        className={`lc-heat-cell lc-heat-${lv} lc-heat-out`}
                        onMouseEnter={showTip}
                      />
                    );
                  }
                  const cellLabel = `${d.day}，消耗 ${fmtCompact(d.billedTokens)} tokens，${d.sessions} 个会话`;
                  return (
                    <button
                      key={d.day}
                      type="button"
                      aria-label={cellLabel}
                      aria-pressed={on}
                      className={`lc-heat-cell lc-heat-${lv} ${on ? 'lc-heat-on' : ''}`}
                      onMouseEnter={showTip}
                      onFocus={showTip}
                      onBlur={() => setHoverHeat(null)}
                      onClick={() => onSelectDay(on ? null : d.day)}
                    />
                  );
                })}
                <span className="lc-heat-mon">{col.monthLabel}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {hoverHeat ? (
        <div
          className={`lc-heat-tip ${hoverHeat.below ? 'below' : ''}`}
          style={{ left: hoverHeat.left, top: hoverHeat.top }}
        >
          <div className="lc-heat-tip-title">{hoverHeat.day.day}</div>
          <div>
            消耗 <b>{fmtCompact(hoverHeat.day.billedTokens)}</b> · {hoverHeat.day.sessions} 会话 ·{' '}
            {hoverHeat.day.turns} 次请求
          </div>
          {!hoverHeat.inRange ? (
            <div className="lc-heat-tip-note">不在当前时间范围内（切至「全部」可筛选）</div>
          ) : null}
        </div>
      ) : null}

      <div className="lc-heat-foot">
        <div className="lc-heat-foot-left">
          <div className="lc-gran">
            <button
              type="button"
              className={`lc-gran-btn ${heatMetric === 'tokens' ? 'lc-gran-on' : ''}`}
              onClick={() => onHeatMetricChange('tokens')}
            >
              Tokens
            </button>
            <button
              type="button"
              className={`lc-gran-btn ${heatMetric === 'sessions' ? 'lc-gran-on' : ''}`}
              onClick={() => onHeatMetricChange('sessions')}
            >
              会话数
            </button>
          </div>
          <span className="lc-heat-meta">
            活跃 {activeHeatDays} 天
            {maxHeat > 0 ? ` · 峰值 ${heatMetric === 'tokens' ? fmtCompact(maxHeat) : maxHeat}` : ''}
          </span>
        </div>
        <div className="lc-heat-legend">
          <span>少</span>
          {[0, 1, 2, 3, 4].map((lv) => (
            <i key={lv} className={`lc-heat-${lv}`} />
          ))}
          <span>多</span>
        </div>
      </div>
    </div>
  );
}
