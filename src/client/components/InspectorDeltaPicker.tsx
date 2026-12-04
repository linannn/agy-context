import { useEffect, useMemo, useRef, useState } from 'react';
import type { RequestRecord } from '../../shared/types.ts';
import { CONTEXT_SPIKE_THRESHOLD } from '../../shared/categories.ts';
import { fmtCompact, fmtSigned } from '../../shared/format.ts';

export function InspectorDeltaPicker(props: {
  conversationId: string;
  requests: readonly RequestRecord[];
  targetIdx: number;
  target: RequestRecord;
  baseReq: RequestRecord | null;
  addedCount: number;
  removedCount: number;
  netTokens: number;
  deltaBaseKind: 'step' | 'turn';
  onSelectTarget: (seq: number) => void;
  onSelectBaseKind: (kind: 'step' | 'turn') => void;
}) {
  const {
    conversationId,
    requests,
    targetIdx,
    target,
    baseReq,
    addedCount,
    removedCount,
    netTokens,
    deltaBaseKind,
    onSelectTarget,
    onSelectBaseKind,
  } = props;

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [pickerScope, setPickerScope] = useState<'active' | 'all'>('active');
  const pickerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setPickerOpen(false);
    setPickerQuery('');
    setPickerScope('active');
  }, [conversationId]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(ev.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setPickerOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [pickerOpen]);

  const hasHistoricalReqs = useMemo(
    () => requests.some((r) => !r.inActiveWindow),
    [requests],
  );

  const prevTotalBySeq = useMemo(() => {
    const map = new Map<number, number>();
    for (let i = 1; i < requests.length; i++) {
      map.set(requests[i].seq, requests[i - 1].total);
    }
    return map;
  }, [requests]);

  const pickerRequests = useMemo(() => {
    if (!pickerOpen) return [];
    const q = pickerQuery.trim().toLowerCase().replace(/^#/, '');
    const list = [...requests].reverse();
    return list.filter((r) => {
      if (pickerScope === 'active' && hasHistoricalReqs && !r.inActiveWindow) return false;
      if (!q) return true;
      const hay = `${r.globalStep} turn ${r.turn} ${r.shortModel} ${r.model}`.toLowerCase();
      return hay.includes(q);
    });
  }, [pickerOpen, pickerQuery, pickerScope, hasHistoricalReqs, requests]);

  return (
    <div className="ci-delta-bar">
      <div ref={pickerRef} className="ci-stepper">
        <button
          type="button"
          className="ci-step-nav"
          aria-label="上一次模型请求"
          title="切换到上一次模型请求"
          disabled={targetIdx <= 0}
          onClick={() => {
            const prev = requests[targetIdx - 1];
            if (prev) onSelectTarget(prev.seq);
          }}
        >
          ‹
        </button>
        <button
          type="button"
          className={`ci-step-pick-btn ${pickerOpen ? 'open' : ''}`}
          aria-expanded={pickerOpen}
          title="点击搜索或选择要对比的模型请求步"
          onClick={() => {
            const next = !pickerOpen;
            setPickerOpen(next);
            if (next) {
              setPickerQuery('');
              setPickerScope(target.inActiveWindow ? 'active' : 'all');
            }
          }}
        >
          <span>
            #{target.globalStep} · Turn {target.turn} · {fmtCompact(target.total)}
          </span>
          <span aria-hidden="true">{pickerOpen ? '▴' : '▾'}</span>
        </button>
        <button
          type="button"
          className="ci-step-nav"
          aria-label="下一次模型请求"
          title="切换到下一次模型请求"
          disabled={targetIdx >= requests.length - 1}
          onClick={() => {
            const nextReq = requests[targetIdx + 1];
            if (nextReq) onSelectTarget(nextReq.seq);
          }}
        >
          ›
        </button>

        {pickerOpen ? (
          <div className="ci-step-pop" role="dialog" aria-label="选择目标请求步">
            <div className="ci-step-pop-head">
              <input
                type="search"
                className="ci-step-pop-input"
                placeholder="搜索 #步号、Turn、模型…"
                value={pickerQuery}
                onChange={(e) => setPickerQuery(e.target.value)}
                autoFocus
              />
              {hasHistoricalReqs ? (
                <div className="ci-seg">
                  <button
                    type="button"
                    className={`ci-seg-btn ${pickerScope === 'active' ? 'on' : ''}`}
                    onClick={() => setPickerScope('active')}
                  >
                    活跃
                  </button>
                  <button
                    type="button"
                    className={`ci-seg-btn ${pickerScope === 'all' ? 'on' : ''}`}
                    onClick={() => setPickerScope('all')}
                  >
                    全部
                  </button>
                </div>
              ) : null}
            </div>
            <div className="ci-step-pop-list">
              {pickerRequests.length === 0 ? (
                <div className="ci-step-pop-empty">无匹配的请求步</div>
              ) : (
                pickerRequests.map((r) => {
                  const isCur = r.seq === target.seq;
                  const prevTot = prevTotalBySeq.get(r.seq);
                  const effDelta = r.isPostCheckpoint && prevTot !== undefined ? r.total - prevTot : r.deltaTokens;
                  const isSpike =
                    !r.isPostCheckpoint && r.globalStep > 1 && !r.modelSwitched && effDelta >= CONTEXT_SPIKE_THRESHOLD;
                  return (
                    <button
                      key={r.seq}
                      type="button"
                      className={`ci-step-pop-row ${isCur ? 'on' : ''}`}
                      onClick={() => {
                        onSelectTarget(r.seq);
                        setPickerOpen(false);
                      }}
                    >
                      <span className="ci-step-pop-id">#{r.globalStep}</span>
                      <span className="ci-step-pop-turn">Turn {r.turn}</span>
                      {r.isPostCheckpoint ? <span className="ci-ev-tag violet">压缩后</span> : null}
                      {isSpike ? <span className="ci-ev-tag warn">暴涨</span> : null}
                      {!r.inActiveWindow ? <span className="ci-ev-hist">历史</span> : null}
                      <span className="spacer" />
                      <span className="ci-step-pop-delta">{fmtSigned(effDelta)}</span>
                      <span className="ci-step-pop-tot">{fmtCompact(r.total)}</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        ) : null}
      </div>

      <div className="ci-seg">
        <button
          type="button"
          className={`ci-seg-btn ${deltaBaseKind === 'step' ? 'on' : ''}`}
          title="对比紧邻的前一次模型请求，定位单次工具调用新增"
          onClick={() => onSelectBaseKind('step')}
        >
          较上次请求
        </button>
        <button
          type="button"
          className={`ci-seg-btn ${deltaBaseKind === 'turn' ? 'on' : ''}`}
          title="对比上一轮用户对话末尾，查看本轮累计增量"
          onClick={() => onSelectBaseKind('turn')}
        >
          较上轮结束
        </button>
      </div>

      <span className="ci-card-sub">
        {baseReq
          ? `较 #${baseReq.globalStep}`
          : deltaBaseKind === 'turn' && targetIdx > 0
            ? '首轮累计'
            : '首次请求'}{' '}
        · +{addedCount} / -{removedCount} 步 · 净变{' '}
        <strong>{fmtSigned(netTokens)}</strong>
      </span>
    </div>
  );
}
