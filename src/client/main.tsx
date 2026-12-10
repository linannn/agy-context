import { Component, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { restoreReloadTheme } from './hotReload.ts';

restoreReloadTheme();

interface BoundaryState {
  error: Error | null;
}

class RootErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[agy-context] Render error:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 16, fontFamily: 'system-ui, sans-serif', fontSize: 13 }}>
          <div style={{ fontWeight: 600, marginBottom: 8, color: 'var(--lc-error, #ef4444)' }}>
            Agy Context UI Error
          </div>
          <pre
            style={{
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontSize: 11.5,
              padding: 10,
              borderRadius: 8,
              background: 'var(--lc-layer-2, rgba(128,128,128,0.12))',
              border: '1px solid var(--lc-border-2, rgba(128,128,128,0.25))',
            }}
          >
            {this.state.error.stack || this.state.error.message}
          </pre>
          <button
            type="button"
            style={{ marginTop: 10, padding: '5px 12px', borderRadius: 6 }}
            onClick={() => this.setState({ error: null })}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function showFatalOverlay(label: string, detail: string) {
  const root = document.getElementById('root');
  if (!root || root.dataset.mounted === '1') return;
  root.innerHTML = '';
  const box = document.createElement('div');
  box.style.cssText = 'padding:16px;font-family:system-ui,sans-serif;font-size:12.5px;color:#f87171;';
  const title = document.createElement('div');
  title.style.cssText = 'font-weight:600;margin-bottom:6px;';
  title.textContent = label;
  const pre = document.createElement('pre');
  pre.style.cssText = 'white-space:pre-wrap;word-break:break-word;font-size:11px;opacity:0.9;';
  pre.textContent = detail;
  box.append(title, pre);
  root.appendChild(box);
}

window.addEventListener('error', (ev) => {
  showFatalOverlay('Agy Context Boot Error', ev.error?.stack || ev.message || 'Unknown error');
});
window.addEventListener('unhandledrejection', (ev) => {
  const reason = ev.reason instanceof Error ? ev.reason.stack || ev.reason.message : String(ev.reason);
  showFatalOverlay('Agy Context Unhandled Rejection', reason);
});

function mount() {
  const container = document.getElementById('root');
  if (!container) return;
  container.dataset.mounted = '1';
  createRoot(container).render(
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>,
  );
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mount, { once: true });
} else {
  mount();
}
