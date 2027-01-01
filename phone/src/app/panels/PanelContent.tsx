/**
 * 统一面板内容渲染器（单一数据源）：
 * - 收口全部 13 个内置懒加载面板 + AI 热部署插件面板（PluginPanelView）+ HTML 应用架（AppsShelfPanel）；
 * - 被 PanelHub（工作台）、EmbeddedPanelCard（AI 对话内嵌）、StageDock（主屏停靠）三端共用，
 *   消除“内置面板在对话里无法内嵌”的割裂问题，并共享同一份状态与数据。
 */
import { Component, Suspense, lazy, useEffect, useState, type ReactNode } from 'react';
import { PHONE_FULL } from '../../core/build-flags.ts';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { SandboxedAppFrame } from '../SandboxedAppFrame.tsx';
import type { PluginManifest } from '../../core/plugins.ts';
import { Button } from '../ui.tsx';

// P3：设置面板体按需加载——整页 Settings 已是 App 级懒加载，这里不再静态回引
// 把全部设置页（模型/服务/行为/外观等 12 页实现）拉回首屏分块
const LazySettingsPanelBody = lazy(() => import('../settings/Settings.tsx').then((m) => ({ default: m.SettingsPanelBody })));

// P3：应用架面板按需加载——它静态依赖模板注册表（panel-templates → study-presets →
// study-sim-presets 约 160KB 重渲染引擎），不能留在 PanelContent 里被工作区宿主拉进首屏
const LazyAppsShelfPanel = lazy(() => import('./AppsShelfPanel.tsx').then((m) => ({ default: m.AppsShelfPanel })));

const LazyGalleryPanel = lazy(() => import('./GalleryPanel.tsx').then((m) => ({ default: m.GalleryPanel })));
const LazyMapTransitPanel = lazy(() => import('./MapTransitPanel.tsx').then((m) => ({ default: m.MapTransitPanel })));
const LazyLedgerPanel = lazy(() => import('./LedgerPanel.tsx').then((m) => ({ default: m.LedgerPanel })));
const LazyTranslatePanel = lazy(() => import('./TranslatePanel.tsx').then((m) => ({ default: m.TranslatePanel })));
const LazyTokenLedgerPanel = lazy(() => import('./TokenLedgerPanel.tsx').then((m) => ({ default: m.TokenLedgerPanel })));
const LazySuggestionsPanel = lazy(() => import('./SuggestionsPanel.tsx').then((m) => ({ default: m.SuggestionsPanel })));
const LazyPersonalHubPanel = lazy(() => import('./PersonalHubPanel.tsx').then((m) => ({ default: m.PersonalHubPanel })));
const LazyMemoryCenterPanel = lazy(() => import('./MemoryCenterPanel.tsx').then((m) => ({ default: m.MemoryCenterPanel })));
const LazyPhoneControlPanel = lazy(() => import('./PhoneControlPanel.tsx').then((m) => ({ default: m.PhoneControlPanel })));
const LazyBrowserPanel = lazy(() => import('./BrowserPanel.tsx').then((m) => ({ default: m.BrowserPanel })));
const LazyRecorderPanel = lazy(() => import('./RecorderPanel.tsx').then((m) => ({ default: m.RecorderPanel })));
const LazyTempFilesPanel = lazy(() => import('./TempFilesPanel.tsx').then((m) => ({ default: m.TempFilesPanel })));
const LazyPetStudioPanel = lazy(() => import('./PetStudioPanel.tsx').then((m) => ({ default: m.PetStudioPanel })));
// 轻量版构建时整块摇掉：终端面板不会出现在懒加载表里，chunk 也不会产出
const LazyTerminalPanel = PHONE_FULL ? lazy(() => import('./TerminalPanel.tsx').then((m) => ({ default: m.TerminalPanel }))) : null;

export type PanelSurface = 'hub' | 'inline' | 'dock';
export type PluginViewMode = 'run' | 'code' | 'kv';

export class PanelBoundary extends Component<{ children: ReactNode }, { err: string | null }> {
  state = { err: null as string | null };
  static getDerivedStateFromError(e: Error): { err: string } {
    return { err: e.message || '面板加载失败' };
  }
  render(): ReactNode {
    if (this.state.err) {
      return (
        <div className="pp-note pp-note-error">
          面板出错：{this.state.err}
          <button type="button" className="pp-mini-btn" onClick={() => this.setState({ err: null })}>
            重试
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export interface PluginPanelViewProps {
  plugin: PluginManifest;
  height?: number;
  maxHeight?: number;
  surface?: PanelSurface;
  fullscreen?: boolean;
  onSetFullscreen?: (on: boolean) => void;
  mode?: PluginViewMode;
  onModeChange?: (mode: PluginViewMode) => void;
  hideToolbar?: boolean;
  initialData?: unknown;
  fallbackHtml?: string;
  onClose?: () => void;
}

/** 渲染已安装/AI 热部署的插件面板：fill 填满（工作台/全屏）与 auto 测高（对话内嵌/停靠）双模式 */
export function PluginPanelView({
  plugin,
  height,
  maxHeight,
  surface = 'hub',
  fullscreen = false,
  onSetFullscreen,
  mode: controlledMode,
  onModeChange,
  hideToolbar,
  initialData,
  fallbackHtml,
  onClose,
}: PluginPanelViewProps): React.JSX.Element {
  const isFill = surface === 'hub' || fullscreen;
  const maxH = maxHeight ?? (surface === 'dock' ? 320 : 480);
  const initAutoH = Math.max(140, Math.min(maxH, height ?? plugin.uiHeight ?? (surface === 'dock' ? 220 : 280)));

  const [frameH, setFrameH] = useState<number>(initAutoH);
  const [innerMode, setInnerMode] = useState<PluginViewMode>('run');
  const [codeDraft, setCodeDraft] = useState('');
  const [kvEntries, setKvEntries] = useState<Array<{ key: string; value: unknown }>>([]);
  const [rev, setRev] = useState(0);

  const mode = controlledMode ?? innerMode;
  const setMode = (m: PluginViewMode): void => {
    if (onModeChange) onModeChange(m);
    else setInnerMode(m);
  };

  // 非 hub 或工作台外部接管工具栏时，默认隐藏第二层重型工具栏，把全部空间留给插件画布
  const toolbarHidden = hideToolbar ?? (surface !== 'hub' || Boolean(onModeChange));

  useEffect(() => {
    setFrameH(initAutoH);
  }, [plugin.id, initAutoH]);

  useEffect(() => {
    if (mode !== 'code') return;
    let alive = true;
    void (async () => {
      const files = await app.getPluginFiles(plugin.id);
      if (!alive) return;
      if (files['index.html']) {
        setCodeDraft(files['index.html']);
        return;
      }
      if (plugin.uiPath) {
        const r = await fetch(plugin.uiPath, { cache: 'no-store' }).catch(() => null);
        if (r?.ok && alive) setCodeDraft(await r.text());
      }
    })();
    return () => {
      alive = false;
    };
  }, [mode, plugin.id, plugin.uiPath]);

  const reloadKv = async (): Promise<void> => {
    const keys = await app.pluginKvKeys(plugin.id);
    const entries = await Promise.all(keys.map(async (key) => ({ key, value: await app.pluginKvGet(plugin.id, key) })));
    setKvEntries(entries);
  };

  useEffect(() => {
    if (mode !== 'kv') return;
    void reloadKv();
  }, [mode, plugin.id]);

  const saveCode = async (): Promise<void> => {
    await app.updatePluginFile(plugin.id, 'index.html', codeDraft);
    setRev((n) => n + 1);
    setMode('run');
    app.toast('插件源码已热保存并刷新', 'info');
  };

  return (
    <div className={`pp-plugin-stage${isFill && mode === 'run' ? ' is-fill' : ''}`}>
      {!toolbarHidden && (
        <div className="pp-row pp-wrap-row pp-plugin-subbar">
          <div className="pp-seg">
            <button type="button" className={mode === 'run' ? 'is-on' : ''} onClick={() => setMode('run')}>
              运行
            </button>
            <button type="button" className={mode === 'code' ? 'is-on' : ''} onClick={() => setMode('code')}>
              源码
            </button>
            <button type="button" className={mode === 'kv' ? 'is-on' : ''} onClick={() => setMode('kv')}>
              存储
            </button>
          </div>
          <span className="pp-grow" />
          <button
            type="button"
            className="pp-mini-btn"
            onClick={() => {
              app.closePanelHub();
              window.dispatchEvent(new CustomEvent('polaris:ask', { detail: `请帮我升级优化插件「${plugin.name}」（id: ${plugin.id}）：` }));
            }}
          >
            AI 升级
          </button>
        </div>
      )}

      {mode === 'run' && (
        <SandboxedAppFrame
          key={`${plugin.id}-${rev}`}
          title={plugin.name}
          html={plugin.uiPath ? undefined : fallbackHtml}
          src={plugin.uiPath}
          pluginId={plugin.id}
          initialData={initialData}
          layoutMode={isFill ? 'fill' : 'auto'}
          fullscreen={fullscreen}
          height={isFill ? '100%' : frameH}
          minHeight={140}
          maxHeight={maxH}
          className={`pp-plugin-iframe${isFill ? ' pp-panel-iframe-fill' : ' pp-panel-iframe'}`}
          onResize={(h) => {
            if (!isFill) setFrameH(h);
          }}
          onSetFullscreen={onSetFullscreen}
          onClose={onClose ?? (() => app.closePanelHub())}
        />
      )}

      {mode === 'code' && (
        <div className="pp-stack pp-plugin-devpane">
          <div className="pp-row">
            <span className="pp-small pp-muted pp-grow">编辑 index.html 源码（保存前自动保留历史快照可回滚）</span>
            <button type="button" className="pp-mini-btn" onClick={() => setMode('run')}>
              返回运行
            </button>
          </div>
          <textarea
            className="pp-input pp-input-block pp-mono"
            rows={16}
            value={codeDraft}
            onChange={(e) => setCodeDraft(e.target.value)}
            placeholder="编辑插件 index.html 源码…"
          />
          <div className="pp-row">
            <Button small variant="primary" onClick={() => void saveCode()}>
              热保存并运行
            </Button>
            <Button small variant="soft" onClick={() => setMode('run')}>
              取消
            </Button>
          </div>
        </div>
      )}

      {mode === 'kv' && (
        <div className="pp-stack pp-plugin-devpane">
          <div className="pp-row">
            <span className="pp-small pp-muted pp-grow">插件私有持久化数据（{kvEntries.length} 项）</span>
            <button type="button" className="pp-mini-btn" onClick={() => setMode('run')}>
              返回运行
            </button>
          </div>
          {kvEntries.length === 0 ? (
            <div className="pp-card pp-muted pp-small">该插件暂未写入本地 KV / Collection 数据。</div>
          ) : (
            kvEntries.map((e) => (
              <div key={e.key} className="pp-card pp-row">
                <div className="pp-grow pp-min0">
                  <div className="pp-mono pp-small pp-ellipsis"><strong>{e.key}</strong></div>
                  <div className="pp-muted pp-mono pp-small" style={{ wordBreak: 'break-all' }}>
                    {JSON.stringify(e.value)?.slice(0, 240)}
                  </div>
                </div>
                <button
                  type="button"
                  className="pp-mini-btn danger"
                  onClick={async () => {
                    await app.pluginKvDel(plugin.id, e.key);
                    void reloadKv();
                  }}
                >
                  删
                </button>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}


export interface PanelContentProps {
  panelId: string;
  surface?: PanelSurface;
  reloadKey?: string | number;
  height?: number;
  maxHeight?: number;
  fullscreen?: boolean;
  /** 宿主可见性（收起/隐藏时 false）：面板暂停展示轮询，实例保留不卸载（第 2 批可见性契约） */
  visible?: boolean;
  onSetFullscreen?: (on: boolean) => void;
  pluginMode?: PluginViewMode;
  onPluginModeChange?: (mode: PluginViewMode) => void;
  initialData?: unknown;
  fallbackHtml?: string;
  onClose?: () => void;
}

/** 统一面板内容分发器：支持全部 13 个内置面板 + 所有已装 plugin:<id> */
export function PanelContent({
  panelId,
  surface = 'hub',
  reloadKey = 0,
  height,
  maxHeight,
  fullscreen = false,
  visible = true,
  onSetFullscreen,
  pluginMode,
  onPluginModeChange,
  initialData,
  fallbackHtml,
  onClose,
}: PanelContentProps): React.JSX.Element {
  const plugins = useStore(app.store, (s) => s.plugins);
  const plugin = panelId.startsWith('plugin:')
    ? plugins.find((p) => p.id === panelId.slice('plugin:'.length)) ?? null
    : null;
  const initRecord =
    initialData && typeof initialData === 'object' && !Array.isArray(initialData)
      ? (initialData as Record<string, unknown>)
      : undefined;

  return (
    <PanelBoundary key={`${panelId}-${reloadKey}`}>
      <Suspense fallback={<div className="pp-card pp-muted">正在加载面板…</div>}>
        {panelId === 'settings' && <LazySettingsPanelBody />}
        {panelId === 'pet' && <LazyPetStudioPanel visible={visible} />}
        {panelId === 'browser' && <LazyBrowserPanel />}
        {panelId === 'recorder' && <LazyRecorderPanel />}
        {panelId === 'files' && <LazyTempFilesPanel />}
        {PHONE_FULL && panelId === 'terminal' && LazyTerminalPanel ? <LazyTerminalPanel initialData={initRecord} visible={visible} /> : null}
        {panelId === 'phone' && <LazyPhoneControlPanel initialData={initRecord} visible={visible} />}
        {panelId === 'ledger' && <LazyLedgerPanel />}
        {panelId === 'map' && <LazyMapTransitPanel />}
        {panelId === 'gallery' && <LazyGalleryPanel />}
        {panelId === 'translate' && <LazyTranslatePanel initialData={initRecord} />}
        {panelId === 'token-ledger' && <LazyTokenLedgerPanel />}
        {panelId === 'suggestions' && <LazySuggestionsPanel />}
        {panelId === 'personal-hub' && <LazyPersonalHubPanel />}
        {panelId === 'memory' && <LazyMemoryCenterPanel />}
        {panelId === 'apps' && <LazyAppsShelfPanel />}
        {plugin && (
          <PluginPanelView
            plugin={plugin}
            surface={surface}
            height={height}
            maxHeight={maxHeight}
            fullscreen={fullscreen}
            onSetFullscreen={onSetFullscreen}
            mode={pluginMode}
            onModeChange={onPluginModeChange}
            hideToolbar={surface !== 'hub' || Boolean(onPluginModeChange)}
            initialData={initialData}
            fallbackHtml={fallbackHtml}
            onClose={onClose}
          />
        )}
        {panelId.startsWith('plugin:') && !plugin && (
          <div className="pp-card pp-muted">该插件面板不存在或已卸载。</div>
        )}
      {panelId !== 'settings' && !panelId.startsWith('plugin:') && ![
        'pet', 'browser', 'recorder', 'files', 'terminal', 'phone', 'ledger', 'map', 'gallery',
        'translate', 'token-ledger', 'suggestions', 'personal-hub', 'memory', 'apps',
      ].includes(panelId) && (
        <div className="pp-card pp-muted">未支持的面板：{panelId}</div>
      )}
      </Suspense>
    </PanelBoundary>
  );
}
