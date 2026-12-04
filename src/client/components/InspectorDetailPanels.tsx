import type { RuleDetailResponse, StepDetailResponse } from '../../shared/types.ts';
import { fmtCompact } from '../../shared/format.ts';

export interface LoadedDetail {
  loading: boolean;
  data?: StepDetailResponse;
  error?: string;
  renderMode: 'raw' | 'md';
}

export interface LoadedRuleDetail {
  loading: boolean;
  data?: RuleDetailResponse;
  error?: string;
  renderMode: 'raw' | 'md';
}

export function renderSimpleMarkdown(text: string): string {
  const esc = (s: string) =>
    s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  const lines = text.split('\n');
  const out: string[] = [];
  let inCode = false;
  for (const rawLine of lines) {
    if (rawLine.startsWith('```')) {
      if (!inCode) {
        out.push('<pre class="ci-md-code"><code>');
        inCode = true;
      } else {
        out.push('</code></pre>');
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      out.push(`${esc(rawLine)}\n`);
      continue;
    }
    let line = esc(rawLine);
    const codeTokens: string[] = [];
    line = line.replace(/`([^`]+)`/g, (_m, code: string) => {
      const token = `\u0000CODE${codeTokens.length}\u0000`;
      codeTokens.push(`<code class="ci-md-inline">${code}</code>`);
      return token;
    });
    line = line.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    if (codeTokens.length > 0) {
      line = line.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeTokens[Number(idx)] ?? '');
    }
    if (/^###\s+/.test(rawLine)) out.push(`<h4>${line.replace(/^###\s+/, '')}</h4>`);
    else if (/^##\s+/.test(rawLine)) out.push(`<h3>${line.replace(/^##\s+/, '')}</h3>`);
    else if (/^#\s+/.test(rawLine)) out.push(`<h2>${line.replace(/^#\s+/, '')}</h2>`);
    else if (/^\s*[-*]\s+/.test(rawLine)) out.push(`<div class="ci-md-li">• ${line.replace(/^\s*[-*]\s+/, '')}</div>`);
    else if (line.trim() === '') out.push('<div class="ci-md-gap"></div>');
    else out.push(`<p>${line}</p>`);
  }
  if (inCode) out.push('</code></pre>');
  return out.join('');
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

export function RuleDetailPanel(props: {
  detail: LoadedRuleDetail;
  onToggleMode: () => void;
  onOpenIde: (uri: string) => void;
  onCopy: (text: string) => void;
}) {
  const { detail, onToggleMode, onOpenIde, onCopy } = props;
  if (detail.loading) {
    return (
      <div className="ci-step-detail">
        <span className="ci-card-sub">正在读取规则文件…</span>
      </div>
    );
  }
  if (detail.error) {
    return (
      <div className="ci-step-detail">
        <span className="ci-card-sub" style={{ color: 'var(--ci-error)' }}>
          读取失败：{detail.error}
        </span>
      </div>
    );
  }
  const d = detail.data;
  if (!d) return null;

  return (
    <div className="ci-step-detail">
      <div className="ci-detail-actions">
        <span className="ci-card-sub">
          {fmtCompact(d.content.length)} chars{d.truncatedDisplay ? ' · 已按 512KB 截断' : ''}
        </span>
        <div className="ci-seg-row">
          {d.uri ? (
            <button type="button" className="ci-ghost-btn" onClick={() => onOpenIde(d.uri!)}>
              在 IDE 打开
            </button>
          ) : null}
          <button type="button" className="ci-ghost-btn" onClick={onToggleMode}>
            {detail.renderMode === 'raw' ? 'Markdown 视图' : '原文视图'}
          </button>
          <button type="button" className="ci-ghost-btn" onClick={() => onCopy(d.content)}>
            复制内容
          </button>
        </div>
      </div>

      {detail.renderMode === 'md' ? (
        <div className="ci-detail-md" dangerouslySetInnerHTML={{ __html: renderSimpleMarkdown(d.content) }} />
      ) : (
        <pre className="ci-detail-pre">{d.content}</pre>
      )}
    </div>
  );
}

function toDisplayText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v, null, 2);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

export function StepDetailPanel(props: {
  detail: LoadedDetail;
  onToggleMode: () => void;
  onCopy: (text: string) => void;
}) {
  const { detail, onToggleMode, onCopy } = props;
  if (detail.loading) {
    return (
      <div className="ci-step-detail">
        <span className="ci-card-sub">正在加载完整步骤内容…</span>
      </div>
    );
  }
  if (detail.error) {
    return (
      <div className="ci-step-detail">
        <span className="ci-card-sub" style={{ color: 'var(--ci-error)' }}>
          加载失败：{detail.error}
        </span>
      </div>
    );
  }
  const d = detail.data;
  if (!d) return null;
  const raw = d.step || {};
  const contentText = toDisplayText(raw.content);
  const thinkingText = toDisplayText(raw.thinking);
  const errorText = toDisplayText(raw.error);
  const copyPayload = contentText || errorText || JSON.stringify(raw, null, 2);

  return (
    <div className="ci-step-detail">
      <div className="ci-detail-actions">
        <span className="ci-card-sub">{d.truncatedDisplay ? '已按 512KB 截断显示' : ''}</span>
        <div className="ci-seg-row">
          {contentText ? (
            <button type="button" className="ci-ghost-btn" onClick={onToggleMode}>
              {detail.renderMode === 'raw' ? 'Markdown 视图' : '原文视图'}
            </button>
          ) : null}
          <button type="button" className="ci-ghost-btn" onClick={() => onCopy(copyPayload)}>
            复制内容
          </button>
        </div>
      </div>

      {d.matchedTool ? (
        <div>
          <div className="ci-label-sm">调用参数 ({d.matchedTool.name})</div>
          <pre className="ci-detail-pre">{JSON.stringify(d.matchedTool.args || {}, null, 2)}</pre>
        </div>
      ) : null}

      {raw.tool_calls && raw.tool_calls.length > 0 ? (
        <div>
          <div className="ci-label-sm">发起的工具调用 ({raw.tool_calls.length})</div>
          <pre className="ci-detail-pre">{JSON.stringify(raw.tool_calls, null, 2)}</pre>
        </div>
      ) : null}

      {thinkingText ? (
        <details className="ci-res-details">
          <summary>展开 Thinking 过程 ({fmtCompact(thinkingText.length)} chars)</summary>
          <pre className="ci-detail-pre" style={{ marginTop: 6 }}>
            {thinkingText}
          </pre>
        </details>
      ) : null}

      {errorText ? (
        <div>
          <div className="ci-label-sm" style={{ color: 'var(--ci-error)' }}>
            Error
          </div>
          <pre className="ci-detail-pre">{errorText}</pre>
        </div>
      ) : null}

      {contentText ? (
        <div>
          <div className="ci-label-sm">原文 Content ({fmtCompact(contentText.length)} chars)</div>
          {detail.renderMode === 'md' ? (
            <div
              className="ci-detail-md"
              dangerouslySetInnerHTML={{ __html: renderSimpleMarkdown(contentText) }}
            />
          ) : (
            <pre className="ci-detail-pre">{contentText}</pre>
          )}
        </div>
      ) : null}
    </div>
  );
}
