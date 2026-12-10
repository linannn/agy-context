import type { RefObject } from 'react';
import type { RecentConversationItem, SessionSnapshot } from '../../shared/types.ts';
import { fmtCompact, fmtNum } from '../../shared/format.ts';
import type { QuotaBadgeSummary } from '../../shared/usageQuota.ts';
import { ConversationPicker } from './ConversationPicker.tsx';

export type ActiveTab = 'overview' | 'timeline' | 'hotspots' | 'inspector' | 'fleet' | 'insights';

export interface AppHeaderProps {
  headerRef: RefObject<HTMLElement>;
  tab: ActiveTab;
  manualConv: string;
  hostConv: string;
  snap: SessionSnapshot | null;
  displaySnap: SessionSnapshot | null;
  displayTitle: string;
  defaultConvLabel: string;
  groupedRecent: {
    sameProject: RecentConversationItem[];
    otherProjects: RecentConversationItem[];
    projectLabel: string;
    hasManualInList: boolean;
  };
  showMetaBar: boolean;
  quotaBadge: QuotaBadgeSummary | null;
  returnOrigin: { tab: ActiveTab; convId: string } | null;
  visibleSessionError: { convId: string; status?: number; message: string } | null;
  fleetCount: number;
  onSelectConversation: (next: string) => void;
  onRefresh: () => void;
  onSwitchTab: (next: ActiveTab) => void;
  onScrollTop: () => void;
  onJumpCompactions: () => void;
  onInspectParent: (parentId: string) => void;
  onReturnToOrigin: () => void;
  onReturnToHost: () => void;
  onDismissReturnOrigin: () => void;
}

export function AppHeader(props: AppHeaderProps) {
  const {
    headerRef,
    tab,
    manualConv,
    hostConv,
    snap,
    displaySnap,
    displayTitle,
    defaultConvLabel,
    groupedRecent,
    showMetaBar,
    quotaBadge,
    returnOrigin,
    visibleSessionError,
    fleetCount,
    onSelectConversation,
    onRefresh,
    onSwitchTab,
    onScrollTop,
    onJumpCompactions,
    onInspectParent,
    onReturnToOrigin,
    onReturnToHost,
    onDismissReturnOrigin,
  } = props;
  const s = displaySnap?.summary;

  return (
    <header ref={headerRef} className="ci-header">
      <div className="ci-header-row">
        <ConversationPicker
          value={manualConv}
          displayTitle={displayTitle}
          defaultConvLabel={defaultConvLabel}
          manualFallbackLabel={
            manualConv && !groupedRecent.hasManualInList
              ? snap?.conversationId === manualConv && snap?.title
                ? snap.title
                : manualConv.slice(0, 8)
              : null
          }
          sameProject={groupedRecent.sameProject}
          otherProjects={groupedRecent.otherProjects}
          projectLabel={groupedRecent.projectLabel}
          onSelect={onSelectConversation}
        />

        <button
          type="button"
          className="ci-icon-btn"
          title="立即刷新"
          aria-label="立即刷新"
          onClick={onRefresh}
        >
          <svg className="ci-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72M13.5 2.5v2.75h-2.75" />
          </svg>
        </button>
      </div>

      {showMetaBar ? (
        <div className="ci-meta-bar">
          {s?.model ? (
            <span className="ci-badge mono" title={s.model}>
              {s.shortModel || s.model}
            </span>
          ) : null}

          {s?.isMultiModel && displaySnap && displaySnap.models.length > 1 ? (
            <span
              className="ci-badge ci-badge-blue"
              title={displaySnap.models.map((m) => m.shortName).join(' + ')}
            >
              多模型 ({displaySnap.models.length})
            </span>
          ) : null}

          {displaySnap?.found && displaySnap.counts.compactions > 0 ? (
            tab === 'insights' ? (
              <span
                className="ci-badge ci-badge-violet"
                title={`当前会话共发生 ${displaySnap.counts.compactions} 次压缩`}
              >
                {displaySnap.counts.compactions} 次压缩
              </span>
            ) : (
              <button
                type="button"
                className="ci-badge ci-badge-violet ci-badge-btn"
                title="点击跳转到时间线「会话关键事件」查看压缩记录"
                onClick={onJumpCompactions}
              >
                {displaySnap.counts.compactions} 次压缩
              </button>
            )
          ) : null}

          {quotaBadge ? (
            <button
              type="button"
              className={`ci-badge ci-badge-quota tone-${quotaBadge.tone} ci-badge-btn`}
              title={quotaBadge.title}
              onClick={() => (tab === 'insights' ? onScrollTop() : onSwitchTab('insights'))}
            >
              <span className="ci-badge-text">{quotaBadge.text}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Return Banner when inspecting a subagent or non-host conversation, or returning to a prior history-tab origin */}
      {manualConv || (returnOrigin && returnOrigin.tab !== tab) ? (
        (() => {
          const matchedSnap = !manualConv
            ? displaySnap
            : displaySnap?.conversationId === manualConv
              ? displaySnap
              : null;
          const ms = matchedSnap?.summary;
          const showParentBtn = Boolean(manualConv && ms?.parentConversationId && ms.parentConversationId !== hostConv);
          const showInsightsBtn = returnOrigin?.tab === 'insights' && tab !== 'insights';
          const showFleetBtn = returnOrigin?.tab === 'fleet' && tab !== 'fleet';
          const showHostBtn = Boolean(manualConv && hostConv);
          const hasActions = showParentBtn || showInsightsBtn || showFleetBtn || showHostBtn;
          if (matchedSnap && !hasActions) return null;
          return (
            <div className="ci-return-bar" role="status">
              <span className="ci-return-text">
                {!matchedSnap ? (
                  visibleSessionError ? (
                    <>切换会话失败：{visibleSessionError.message}</>
                  ) : (
                    <>正在切换会话…</>
                  )
                ) : !manualConv ? (
                  <>已切回当前会话</>
                ) : ms?.parentConversationId ? (
                  <>
                    正在查看子代理
                    {ms.parentTitle ? (
                      <>
                        {' · 所属主会话 '}
                        <strong>{ms.parentTitle}</strong>
                      </>
                    ) : null}
                  </>
                ) : (
                  <>正在查看其他会话{showHostBtn ? ' · 可随时一键回到当前对话' : ''}</>
                )}
              </span>
              {hasActions ? (
                <div className="ci-return-actions">
                  {showParentBtn ? (
                    <button
                      type="button"
                      className="ci-return-btn"
                      onClick={() => onInspectParent(ms!.parentConversationId!)}
                    >
                      ← 返回上级会话
                    </button>
                  ) : null}
                  {showInsightsBtn ? (
                    <button
                      type="button"
                      className="ci-return-btn secondary"
                      onClick={onReturnToOrigin}
                    >
                      回到洞察
                    </button>
                  ) : null}
                  {showFleetBtn ? (
                    <button
                      type="button"
                      className="ci-return-btn secondary"
                      onClick={onReturnToOrigin}
                    >
                      回到多代理
                    </button>
                  ) : null}
                  {showHostBtn ? (
                    <button
                      type="button"
                      className="ci-return-btn"
                      onClick={onReturnToHost}
                    >
                      ← {ms?.parentConversationId && ms.parentConversationId === hostConv ? '返回主会话' : '返回当前会话'}
                    </button>
                  ) : !manualConv && returnOrigin ? (
                    <button
                      type="button"
                      className="ci-return-btn secondary"
                      onClick={onDismissReturnOrigin}
                    >
                      关闭
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })()
      ) : null}

      {/* Unified Underline Tab Bar */}
      <nav className="ci-tabs" role="tablist" aria-label="上下文视图">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'overview'}
          className={`ci-tab ${tab === 'overview' ? 'active' : ''}`}
          onClick={() => onSwitchTab('overview')}
        >
          总览
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'timeline'}
          className={`ci-tab ${tab === 'timeline' ? 'active' : ''}`}
          onClick={() => onSwitchTab('timeline')}
        >
          时间线
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'hotspots'}
          className={`ci-tab ${tab === 'hotspots' ? 'active' : ''}`}
          onClick={() => onSwitchTab('hotspots')}
        >
          热点
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'inspector'}
          className={`ci-tab ${tab === 'inspector' ? 'active' : ''}`}
          onClick={() => onSwitchTab('inspector')}
        >
          检视
        </button>

        <span className="ci-tab-sep" aria-hidden="true" />

        <button
          type="button"
          role="tab"
          aria-selected={tab === 'fleet'}
          className={`ci-tab ${tab === 'fleet' ? 'active' : ''}`}
          onClick={() => onSwitchTab('fleet')}
        >
          多代理
          {fleetCount > 0 ? (
            <span className="ci-tab-count" title={`${fmtNum(fleetCount)} 个代理`}>
              {fmtCompact(fleetCount)}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'insights'}
          className={`ci-tab ${tab === 'insights' ? 'active' : ''}`}
          onClick={() => onSwitchTab('insights')}
        >
          洞察
        </button>
      </nav>
    </header>
  );
}
