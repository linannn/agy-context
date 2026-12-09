import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { RecentConversationItem } from '../../shared/types.ts';

interface ConversationPickerProps {
  value: string;
  displayTitle: string;
  defaultConvLabel: string;
  manualFallbackLabel: string | null;
  sameProject: readonly RecentConversationItem[];
  otherProjects: readonly RecentConversationItem[];
  projectLabel: string;
  onSelect: (convId: string) => void;
}

export function ConversationPicker(props: ConversationPickerProps) {
  const {
    value,
    displayTitle,
    defaultConvLabel,
    manualFallbackLabel,
    sameProject,
    otherProjects,
    projectLabel,
    onSelect,
  } = props;

  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedItem = useMemo(() => {
    if (!value) return null;
    return (
      sameProject.find((c) => c.id === value) ||
      otherProjects.find((c) => c.id === value) ||
      null
    );
  }, [value, sameProject, otherProjects]);

  const triggerLabel = !value
    ? displayTitle
    : selectedItem
      ? selectedItem.title || selectedItem.id.slice(0, 8)
      : manualFallbackLabel || displayTitle;

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onWindowBlur = () => setOpen(false);
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => {
      const selectedBtn = menuRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
      selectedBtn?.scrollIntoView({ block: 'nearest' });
    });
  }, [open]);

  const handleChoose = useCallback(
    (nextId: string, restoreFocus = false) => {
      closeMenu(restoreFocus);
      if (nextId !== value) onSelect(nextId);
    },
    [closeMenu, onSelect, value],
  );

  const handleTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const focusOption = () => {
        const opts = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
        if (!opts || opts.length === 0) return;
        const target = e.key === 'ArrowUp' ? opts[opts.length - 1] : opts[0];
        target?.focus();
      };
      if (!open) {
        setOpen(true);
        requestAnimationFrame(focusOption);
      } else {
        focusOption();
      }
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      closeMenu(true);
    }
  };

  const handleMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMenu(true);
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    const opts = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
    if (!opts || opts.length === 0) return;
    e.preventDefault();
    const list = Array.from(opts);
    const activeIdx = list.indexOf(document.activeElement as HTMLButtonElement);
    let nextIdx = 0;
    if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = list.length - 1;
    else if (e.key === 'ArrowDown') nextIdx = activeIdx >= 0 ? (activeIdx + 1) % list.length : 0;
    else nextIdx = activeIdx > 0 ? activeIdx - 1 : list.length - 1;
    list[nextIdx]?.focus();
  };

  const renderCheck = (selected: boolean) =>
    selected ? (
      <svg className="ci-title-opt-check" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3.2 8.4 6.5 11.7 12.8 4.8" />
      </svg>
    ) : null;

  const renderConversationOption = (c: RecentConversationItem, showProject: boolean) => {
    const selected = value === c.id;
    const label = c.title || c.id.slice(0, 8);
    const fullTitle = showProject && c.project ? `${label} [${c.project}]` : label;
    return (
      <button
        key={c.id}
        type="button"
        role="option"
        aria-selected={selected}
        className={`ci-title-opt${selected ? ' selected' : ''}`}
        title={fullTitle}
        onClick={() => handleChoose(c.id)}
      >
        {c.running ? <span className="ci-title-opt-dot" aria-label="运行中" /> : null}
        <span className="ci-title-opt-label">{label}</span>
        {showProject && c.project ? <span className="ci-title-opt-proj">{c.project}</span> : null}
        {renderCheck(selected)}
      </button>
    );
  };

  return (
    <div ref={wrapRef} className={`ci-title-select-wrap${open ? ' open' : ''}`}>
      <button
        ref={triggerRef}
        type="button"
        className="ci-title-trigger"
        aria-label="选择会话"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={`${displayTitle}（点击切换本地会话）`}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
      >
        {selectedItem?.running ? <span className="ci-title-opt-dot" aria-label="运行中" /> : null}
        <span className="ci-title-trigger-text">{triggerLabel}</span>
        <svg className="ci-title-caret" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M5 6.2 8 3.2 11 6.2M5 9.8 8 12.8 11 9.8" />
        </svg>
      </button>

      {open ? (
        <div
          ref={menuRef}
          className="ci-title-menu"
          role="listbox"
          aria-label="本地会话列表"
          onKeyDown={handleMenuKeyDown}
        >
          <button
            type="button"
            role="option"
            aria-selected={!value}
            className={`ci-title-opt${!value ? ' selected' : ''}`}
            title={defaultConvLabel}
            onClick={() => handleChoose('')}
          >
            <span className="ci-title-opt-label">{defaultConvLabel}</span>
            {renderCheck(!value)}
          </button>

          {manualFallbackLabel ? (
            <button
              type="button"
              role="option"
              aria-selected={true}
              className="ci-title-opt selected"
              title={manualFallbackLabel}
              onClick={() => handleChoose(value)}
            >
              <span className="ci-title-opt-label">{manualFallbackLabel}</span>
              {renderCheck(true)}
            </button>
          ) : null}

          {sameProject.length > 0 ? (
            <div className="ci-title-group">
              <div
                className="ci-title-group-label"
                title={projectLabel ? `当前项目 · ${projectLabel}` : '当前项目'}
              >
                {projectLabel ? `当前项目 · ${projectLabel}` : '当前项目'}
              </div>
              {sameProject.map((c) => renderConversationOption(c, false))}
            </div>
          ) : null}

          {otherProjects.length > 0 ? (
            <div className="ci-title-group">
              {sameProject.length > 0 ? <div className="ci-title-group-label">其他项目</div> : null}
              {otherProjects.map((c) => renderConversationOption(c, true))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
