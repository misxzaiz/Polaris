/** 应用外壳：对话 / 设置 / 抽屉 / 工作台面板中心 / 提示条，以及系统返回键处理。 */
import { Component, Suspense, lazy, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { formatBytes } from '../core/temp-files.ts';
import type { InitErrorDetail, StorageAnomalyInfo } from '../core/backup.ts';
import { ChatScreen } from './ChatScreen.tsx';
import { DesktopPetLayer } from './DesktopPetLayer.tsx';
import { Drawer } from './Drawer.tsx';
import { FloatingOrbs } from './FloatingOrbs.tsx';
import { VoiceFlowOrb } from './VoiceFlowOrb.tsx';
import { TranslateOverlay } from './TranslateOverlay.tsx';
import { handleFullscreenPopstate } from './useFullscreenLayer.ts';
import { consumeTopOverlayOnBack, useOverlay } from './useOverlay.ts';
import { Button, Icon, relativeTime, Sheet } from './ui.tsx';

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

function Splash({ error, detail }: { error: string | null; detail: InitErrorDetail | null }): React.JSX.Element {
  const [showDiag, setShowDiag] = useState(false);
  const [copied, setCopied] = useState(false);
  if (!error) {
    return (
      <div className="pp-splash" role="status">
        <div className="pp-splash-logo">
          <Icon name="spark" size={34} />
        </div>
        <div className="pp-splash-name">Polaris</div>
        <div className="pp-muted">正在启动…</div>
      </div>
    );
  }
  const diagText = JSON.stringify(
    detail ?? { stage: 'unknown', message: error, origin: typeof location !== 'undefined' ? location.origin : '' },
    null,
    2,
  );
  const copyDiag = async (): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(diagText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* ignore */
    }
  };
  return (
    <div className="pp-fatal pp-recovery" role="alert" data-testid="storage-init-error">
      <Icon name="alert" size={32} />
      <h2>本地存储暂时无法打开</h2>
      <p className="pp-muted pp-small">
        为防止误写入空白空间导致旧数据被覆盖，应用已暂停进入对话页。请勿卸载应用，尝试重试或关闭后台进程后重新打开。
      </p>
      <pre className="pp-pre pp-recovery-pre">{error}</pre>
      <div className="pp-row pp-wrap-row">
        <Button variant="primary" onClick={() => window.location.reload()}>
          重试启动
        </Button>
        <Button variant="soft" onClick={() => setShowDiag((v) => !v)}>
          {showDiag ? '收起诊断信息' : '查看诊断信息'}
        </Button>
      </div>
      {showDiag && (
        <div className="pp-recovery-diag">
          <pre className="pp-pre pp-recovery-pre">{diagText}</pre>
          <Button small variant="soft" onClick={() => void copyDiag()}>
            {copied ? '已复制诊断信息' : '复制诊断信息'}
          </Button>
        </div>
      )}
    </div>
  );
}

function StorageAnomalyScreen({ anomaly }: { anomaly: StorageAnomalyInfo }): React.JSX.Element {
  const backups = useStore(app.store, (s) => s.autoBackups);
  const busy = useStore(app.store, (s) => s.autoBackupBusy);
  const [confirmBlank, setConfirmBlank] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const restoreLatest = async (id?: string): Promise<void> => {
    setStatusMsg(null);
    const res = await app.restoreFromNativeBackup(id);
    if (!res.ok) setStatusMsg(res.error || '恢复失败');
  };

  const importExternal = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setStatusMsg(null);
    try {
      const json = await file.text();
      app.store.set({ storageAnomaly: null });
      const n = await app.importData(json, { preserveExistingSettings: true });
      app.toast(`已从外部备份恢复 ${n} 个会话`, 'info');
    } catch (e) {
      app.store.set({ storageAnomaly: anomaly });
      setStatusMsg(`导入失败：${app.errorText(e)}`);
    }
  };

  return (
    <div className="pp-recovery-page" role="alert" data-testid="storage-anomaly-screen">
      <div className="pp-recovery-card pp-stack">
        <div className="pp-row">
          <Icon name="alert" size={26} />
          <h2 className="pp-recovery-title">检测到本地数据异常丢失</h2>
        </div>
        <p className="pp-muted pp-small">{anomaly.reason}</p>
        <p className="pp-muted pp-small">
          系统已自动锁定写入以保护本机私有目录的历史快照。你可以一键从最近快照恢复，或手动导入备份文件。
        </p>

        {backups.length > 0 ? (
          <div className="pp-stack">
            <div className="pp-card-title">可用本机自动快照（最近 {backups.length} 份）</div>
            {backups.map((b, idx) => (
              <div key={b.id} className="pp-row pp-recovery-item">
                <div className="pp-grow">
                  <div className="pp-small">
                    <strong>{idx === 0 ? '最新快照' : '历史快照'}</strong> · {relativeTime(b.at)}
                  </div>
                  <div className="pp-muted pp-small">
                    {b.sessionsCount} 个会话 · {b.memoryCount} 条记忆 · {formatBytes(b.bytes)}
                  </div>
                </div>
                <Button small variant={idx === 0 ? 'primary' : 'soft'} disabled={busy} onClick={() => void restoreLatest(b.id)}>
                  {busy ? '恢复中…' : '恢复'}
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <div className="pp-note pp-small">
            未检测到本机自动快照（可能是首次升级到此版本，或运行在浏览器预览环境）。如果你有手动导出的 JSON 备份，可在下方导入。
          </div>
        )}

        {statusMsg && <div className="pp-note pp-small">{statusMsg}</div>}

        <div className="pp-stack">
          <Button variant="soft" disabled={busy} onClick={() => fileRef.current?.click()}>
            <Icon name="upload" size={16} />
            从外部备份文件导入 (.json)
          </Button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => void importExternal(e.target.files?.[0])} />
          <Button variant="soft" disabled={busy} onClick={() => window.location.reload()}>
            重新检测本地数据库
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => setConfirmBlank(true)}>
            忽略异常，以空白状态进入
          </Button>
        </div>
      </div>

      {confirmBlank && (
        <Sheet
          title="确认以空白状态进入？"
          onClose={() => setConfirmBlank(false)}
          footer={
            <>
              <Button variant="soft" onClick={() => setConfirmBlank(false)}>
                取消
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  app.dismissStorageAnomalyResetSentinel();
                  setConfirmBlank(false);
                }}
              >
                确认进入
              </Button>
            </>
          }
        >
          <p className="pp-muted pp-small">
            进入后将重置异常检测基线；如果你后续仍想恢复历史数据，本机快照文件仍保留在「设置 → 数据」中。
          </p>
        </Sheet>
      )}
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
  const initErrorDetail = useStore(app.store, (s) => s.initErrorDetail);
  const storageAnomaly = useStore(app.store, (s) => s.storageAnomaly);
  const page = useStore(app.store, (s) => s.page);
  const drawerOpen = useStore(app.store, (s) => s.drawerOpen);
  const panelHubOpen = useStore(app.store, (s) => s.panelHubOpen);
  const sessionSettingsOpen = useStore(app.store, (s) => s.sessionSettingsOpen);
  const quickTranslateOpen = useStore(app.store, (s) => s.quickTranslate !== null);
  const studyActive = useStore(app.store, (s) => s.studyActive);
  const appearance = useStore(app.store, (s) => s.settings.appearance);
  const chrome = useStore(app.store, (s) => s.settings.ui.chrome);
  const customCss = useStore(app.store, (s) => s.settings.ui.customCss);
  const bridgeKind = useStore(app.store, (s) => s.bridgeKind);

  // 桥类型标到 body 上：端到端测试等它从「半成品 web」变成 shell 再开跑，避免读到未就绪状态
  useEffect(() => {
    document.body.setAttribute('data-bridge', bridgeKind);
  }, [bridgeKind]);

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
      if (handleFullscreenPopstate()) return;
      // 2C：返回键优先关闭统一浮层登记栈顶（工作区菜单/上下文详情/确认框等局部浮层），
      // 只消费顶层一层；没有登记浮层时走下面的整页路由链。
      if (consumeTopOverlayOnBack()) return;
      if (app.state.quickTranslate) {
        app.closeQuickTranslate();
        return;
      }
      if (app.state.chatroomConfigOpen) {
        app.setChatroomConfigOpen(false);
        return;
      }
      if (app.state.sessionSettingsOpen) {
        app.closeSessionSettings();
        return;
      }
      if (app.state.panelHubOpen) {
        if (app.state.panelHubView === 'panel' && !app.state.panelHubDirect) {
          app.showPanelHubHome();
          history.pushState({ ppOverlay: true }, '');
          return;
        }
        app.closePanelHub();
        return;
      }
      if (app.state.drawerOpen) {
        app.setDrawer(false);
        return;
      }
      if (app.state.page === 'settings') {
        if (app.state.section !== 'home' && !app.state.settingsDirect) {
          app.setSection('home');
          history.pushState({ ppOverlay: true }, '');
          return;
        }
        app.closeSettings();
        return;
      }
      if (app.state.page === 'chatroom') app.closeChatRoom();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    const overlay = drawerOpen || panelHubOpen || sessionSettingsOpen || quickTranslateOpen || page === 'settings' || page === 'chatroom';
    const pushed = !!history.state?.ppOverlay;
    if (overlay && !pushed) history.pushState({ ppOverlay: true }, '');
    else if (!overlay && pushed) history.back();
  }, [drawerOpen, panelHubOpen, sessionSettingsOpen, quickTranslateOpen, page]);

  return (
    <ErrorBoundary>
      {!ready ? (
        <Splash error={initError} detail={initErrorDetail} />
      ) : storageAnomaly ? (
        <StorageAnomalyScreen anomaly={storageAnomaly} />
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
          <VoiceFlowOrb />
          <TranslateOverlay />
        </>
      )}
      <SandboxDialog />
      <Toast />
    </ErrorBoundary>
  );
}

function SandboxDialog(): React.JSX.Element | null {
  const dlg = useStore(app.store, (s) => s.sandboxDialog);
  const [val, setVal] = useState('');
  // 2C：确认/输入对话框纳入统一浮层登记——Esc/返回只关栈顶，关闭恢复焦点
  const overlay = useOverlay(Boolean(dlg), () => app.resolveSandboxDialog(dlg?.kind === 'confirm' ? false : null), 'dialog');

  useEffect(() => {
    setVal('');
  }, [dlg?.id]);

  if (!dlg) return null;
  const cancel = (): void => app.resolveSandboxDialog(dlg.kind === 'confirm' ? false : null);
  const confirm = (): void => app.resolveSandboxDialog(dlg.kind === 'confirm' ? true : val);

  return (
    <div className="pp-dialog-backdrop" role="presentation" onClick={overlay.requestClose}>
      <div className="pp-dialog-card" role="dialog" aria-modal="true" aria-label={dlg.title} onClick={(e) => e.stopPropagation()}>
        <div className="pp-dialog-title">{dlg.title}</div>
        {dlg.message && <div className="pp-dialog-msg">{dlg.message}</div>}
        {dlg.kind === 'prompt' && (
          <input
            className="pp-input pp-input-block"
            autoFocus
            value={val}
            onChange={(e) => setVal(e.target.value)}
            placeholder={dlg.placeholder || '请输入…'}
            onKeyDown={(e) => {
              if (e.key === 'Enter') confirm();
              if (e.key === 'Escape') cancel();
            }}
          />
        )}
        <div className="pp-dialog-actions">
          <button type="button" className="pp-mini-btn" onClick={cancel}>
            {dlg.cancelLabel ?? '取消'}
          </button>
          <button type="button" className="pp-mini-btn on" onClick={confirm}>
            {dlg.confirmLabel ?? '确认'}
          </button>
        </div>
      </div>
    </div>
  );
}
