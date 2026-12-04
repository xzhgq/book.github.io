import React, { Component, type ErrorInfo, type ReactNode } from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './app/App';
import './styles/tokens.css';

type BoundaryState = { error: string | null };

class AppErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[Cloud Manuscript] App render failed:', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <main style={{ minHeight: '100dvh', padding: '32px 22px', background: '#171f1c', color: '#e7e9e4', fontFamily: 'system-ui,sans-serif' }}>
          <div style={{ maxWidth: 620, margin: '12vh auto' }}>
            <p style={{ color: '#9bb8a7', letterSpacing: '.12em', fontSize: 12 }}>CLOUD MANUSCRIPT</p>
            <h1 style={{ fontSize: 28 }}>頁面載入遇到錯誤</h1>
            <p style={{ lineHeight: 1.8, color: '#c1ccc4' }}>你的本機作品資料沒有因此被刪除。請把下方錯誤訊息截圖傳給我，我可以直接定位修復。</p>
            <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', padding: 16, borderRadius: 12, background: '#26342d', color: '#f0c7bd' }}>{this.state.error}</pre>
            <button onClick={() => window.location.reload()} style={{ marginTop: 12, padding: '12px 18px', border: 0, borderRadius: 10, background: '#82a997', color: '#132019', fontSize: 15 }}>重新載入</button>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

const rootElement = document.getElementById('root');
if (rootElement) {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <AppErrorBoundary><App /></AppErrorBoundary>
    </React.StrictMode>,
  );
}
