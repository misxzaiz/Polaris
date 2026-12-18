/** 应用外壳：对话 / 设置 / 抽屉 / 工作台面板中心 / 提示条，以及系统返回键处理。 */
import { Component, Suspense, lazy, useEffect, type ErrorInfo, type ReactNode } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { ChatScreen } from './ChatScreen.tsx';
import { DesktopPetLayer } from './DesktopPetLayer.tsx';
import { Drawer } from './Drawer.tsx';
import { FloatingOrbs } from './FloatingOrbs.tsx';
import { Icon } from './ui.tsx';

const LazyPanelHub = lazy(() => import('./PanelHub.tsx').then((m) => ({ default: m.PanelHub })));
const LazySettingsPage = lazy(() => import('./settings/Settings.tsx').then((m) => ({ default: m.SettingsPage })));
const LazyChatRoomScreen = lazy(() => import('./ChatRoomScreen.tsx').then((m) => ({ default: m.ChatRoomScreen })));

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error | null } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[polaris-phone] 界面出错', error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="pp-fatal" role="alert">
        <Icon name="alert" size={28} />
        <h2>界面出了点问题</h2>
        <pre className="pp-pre">{this.state.error.message}</pre>
        <div className="pp-row">
          <button type="button" className="pp-btn pp-btn-soft" onClick={() => this.setState({ error: null })}>
            重试
          </button>
          <button type="button" className="pp-btn pp-btn-primary" onClick={() => window.location.reload()}>
            重新加载
          </button>
        </div>
      </div>
    );
  }
}

function Splash({ error }: { error: string | null }): React.JSX.Element {
  return (
    <div className="pp-splash" role="status">
      <div className="pp-splash-logo">
        <Icon name="spark" size={34} />
      </div>
      <div className="pp-splash-name">Polaris</div>
      <div className="pp-muted">{error ? `启动失败：${error}` : '正在启动…'}</div>
    </div>
  );
}

function Toast(): React.JSX.Element | null {
  const toast = useStore(app.store, (s) => s.toast);
  if (!toast) return null;
  return (
    <div key={toast.id} className={`pp-toast${toast.kind === 'error' ? ' is-error' : ''}`} role={toast.kind === 'error' ? 'alert' : 'status'}>
      {toast.text}
    </div>
  );
}

export function App(): React.JSX.Element {
  const ready = useStore(app.store, (s) => s.ready);
  const initError = useStore(app.store, (s) => s.initError);
  const page = useStore(app.store, (s) => s.page);
  const drawerOpen = useStore(app.store, (s) => s.drawerOpen);
  const panelHubOpen = useStore(app.store, (s) => s.panelHubOpen);
  const studyActive = useStore(app.store, (s) => s.studyActive);
  const appearance = useStore(app.store, (s) => s.settings.appearance);
  const chrome = useStore(app.store, (s) => s.settings.ui.chrome);
  const customCss = useStore(app.store, (s) => s.settings.ui.customCss);

  // 同步主题 / 明暗 / 字号 / 极简降噪属性与 AI 热注入自定义 CSS 到根节点
  useEffect(() => {
    const el = document.documentElement;
    el.dataset.theme = appearance.theme;
    el.dataset.scheme = appearance.scheme;
    el.dataset.font = appearance.fontSize;
    el.dataset.preset = chrome.preset;
    el.dataset.density = chrome.density;
    el.dataset.motion = chrome.reduceMotion ? 'reduced' : 'full';
    el.dataset.fullscreen = chrome.fullscreen ? 'on' : 'off';
  }, [appearance.theme, appearance.scheme, appearance.fontSize, chrome.preset, chrome.density, chrome.reduceMotion, chrome.fullscreen]);

  // 同步原生粘性沉浸全屏（隐藏状态栏与导航栏，下拉临时显示）
  useEffect(() => {
    if (!ready) return;
    void app.syncWindowFullscreen(chrome.fullscreen);
  }, [ready, chrome.fullscreen]);

  useEffect(() => {
    let styleEl = document.getElementById('pp-custom-css') as HTMLStyleElement | null;
    if (!customCss.trim()) {
      styleEl?.remove();
      return;
    }
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'pp-custom-css';
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = customCss;
  }, [customCss]);

  useEffect(() => {
    const onPop = (): void => {
      if (app.state.chatroomConfigOpen) {
        app.setChatroomConfigOpen(false);
        return;
      }
      if (app.state.panelHubOpen) {
        app.closePanelHub();
        return;
      }
      if (app.state.drawerOpen) app.setDrawer(false);
      if (app.state.page === 'settings') app.closeSettings();
      if (app.state.page === 'chatroom') app.closeChatRoom();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    const overlay = drawerOpen || panelHubOpen || page === 'settings' || page === 'chatroom';
    const pushed = !!history.state?.ppOverlay;
    if (overlay && !pushed) history.pushState({ ppOverlay: true }, '');
    else if (!overlay && pushed) history.back();
  }, [drawerOpen, panelHubOpen, page]);

  return (
    <ErrorBoundary>
      {!ready ? (
        <Splash error={initError} />
      ) : (
        <>
          {page === 'settings' ? (
            <Suspense fallback={<div className="pp-splash"><div className="pp-muted">正在加载设置…</div></div>}>
              <LazySettingsPage />
            </Suspense>
          ) : page === 'chatroom' ? (
            <Suspense fallback={<div className="pp-splash"><div className="pp-muted">正在打开聊天室…</div></div>}>
              <LazyChatRoomScreen />
            </Suspense>
          ) : (
            <ChatScreen />
          )}
          <Drawer />
          {panelHubOpen && (
            <Suspense fallback={null}>
              <LazyPanelHub />
            </Suspense>
          )}
          <DesktopPetLayer />
          {!studyActive && <FloatingOrbs />}
        </>
      )}
      <Toast />
    </ErrorBoundary>
  );
}
