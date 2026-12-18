/**
 * 工作台 / 交互面板中心（PanelHub）：
 * - 统一承载：地图·地铁（map）、画廊（gallery，纯本地直连画图模型）、HTML 应用架（apps）与所有热部署插件面板（plugin:<id>）；
 * - PluginPanelView 统一走 SandboxedAppFrame，100% 自动注入 window.polaris SDK 与亮暗色主题变量，确保 AI 插件真实可交互。
 */
import { Component, Suspense, lazy, useEffect, useMemo, useState, type ReactNode } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { HtmlPreviewCard } from './HtmlPreviewCard.tsx';
import { SandboxedAppFrame } from './SandboxedAppFrame.tsx';
import type { PluginManifest } from '../core/plugins.ts';
import type { ArtifactDoc } from '../core/types.ts';
import { Button, Icon, IconButton, relativeTime } from './ui.tsx';

const LazyGalleryPanel = lazy(() => import('./panels/GalleryPanel.tsx').then((m) => ({ default: m.GalleryPanel })));
const LazyMapTransitPanel = lazy(() => import('./panels/MapTransitPanel.tsx').then((m) => ({ default: m.MapTransitPanel })));
const LazyLedgerPanel = lazy(() => import('./panels/LedgerPanel.tsx').then((m) => ({ default: m.LedgerPanel })));
const LazyTranslatePanel = lazy(() => import('./panels/TranslatePanel.tsx').then((m) => ({ default: m.TranslatePanel })));
const LazyTokenLedgerPanel = lazy(() => import('./panels/TokenLedgerPanel.tsx').then((m) => ({ default: m.TokenLedgerPanel })));
const LazySuggestionsPanel = lazy(() => import('./panels/SuggestionsPanel.tsx').then((m) => ({ default: m.SuggestionsPanel })));
const LazyPersonalHubPanel = lazy(() => import('./panels/PersonalHubPanel.tsx').then((m) => ({ default: m.PersonalHubPanel })));
const LazyPhoneControlPanel = lazy(() => import('./panels/PhoneControlPanel.tsx').then((m) => ({ default: m.PhoneControlPanel })));
const LazyBrowserPanel = lazy(() => import('./panels/BrowserPanel.tsx').then((m) => ({ default: m.BrowserPanel })));
const LazyRecorderPanel = lazy(() => import('./panels/RecorderPanel.tsx').then((m) => ({ default: m.RecorderPanel })));
const LazyTempFilesPanel = lazy(() => import('./panels/TempFilesPanel.tsx').then((m) => ({ default: m.TempFilesPanel })));
const LazyPetStudioPanel = lazy(() => import('./panels/PetStudioPanel.tsx').then((m) => ({ default: m.PetStudioPanel })));

class PanelBoundary extends Component<{ children: ReactNode }, { err: string | null }> {
  state = { err: null as string | null };
  static getDerivedStateFromError(e: Error) {
    return { err: e.message || '面板加载失败' };
  }
  render() {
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

/** 渲染已安装/AI 热部署的插件面板：支持实时运行 + 源码在线编辑热更新 + 私有 KV 存储检视 */
export function PluginPanelView({ plugin, height = 440 }: { plugin: PluginManifest; height?: number }): React.JSX.Element {
  const [frameH, setFrameH] = useState<number>(plugin.uiHeight ?? height);
  const [mode, setMode] = useState<'run' | 'code' | 'kv'>('run');
  const [codeDraft, setCodeDraft] = useState('');
  const [kvEntries, setKvEntries] = useState<Array<{ key: string; value: unknown }>>([]);
  const [rev, setRev] = useState(0);

  const openCode = async (): Promise<void> => {
    setMode('code');
    const files = await app.getPluginFiles(plugin.id);
    if (files['index.html']) {
      setCodeDraft(files['index.html']);
      return;
    }
    if (plugin.uiPath) {
      const r = await fetch(plugin.uiPath, { cache: 'no-store' }).catch(() => null);
      if (r?.ok) setCodeDraft(await r.text());
    }
  };

  const openKv = async (): Promise<void> => {
    setMode('kv');
    const keys = await app.pluginKvKeys(plugin.id);
    const entries = await Promise.all(keys.map(async (key) => ({ key, value: await app.pluginKvGet(plugin.id, key) })));
    setKvEntries(entries);
  };

  const saveCode = async (): Promise<void> => {
    await app.updatePluginFile(plugin.id, 'index.html', codeDraft);
    setRev((n) => n + 1);
    setMode('run');
    app.toast('插件源码已热保存并刷新', 'info');
  };

  return (
    <div className="pp-stack">
      <div className="pp-row pp-wrap-row">
        <div className="pp-seg">
          <button type="button" className={mode === 'run' ? 'is-on' : ''} onClick={() => setMode('run')}>
            运行
          </button>
          <button type="button" className={mode === 'code' ? 'is-on' : ''} onClick={() => void openCode()}>
            源码
          </button>
          <button type="button" className={mode === 'kv' ? 'is-on' : ''} onClick={() => void openKv()}>
            存储
          </button>
        </div>
        <span className="pp-grow" />
        <button
          type="button"
          className="pp-mini-btn"
          onClick={async () => {
            const bundle = await app.exportPluginBundle(plugin.id);
            if (!bundle) return app.toast('未找到该插件', 'error');
            const text = typeof bundle === 'string' ? bundle : JSON.stringify(bundle, null, 2);
            const blob = new Blob([text], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${plugin.id}.polaris-plugin.json`;
            a.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            app.toast('已导出插件包', 'info');
          }}
        >
          导出包
        </button>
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

      {mode === 'run' && (
        <SandboxedAppFrame
          key={`${plugin.id}-${rev}`}
          title={plugin.name}
          src={plugin.uiPath}
          pluginId={plugin.id}
          height={frameH}
          className="pp-plugin-iframe pp-panel-iframe"
          onResize={(h) => setFrameH(Math.max(220, Math.min(900, h)))}
          onClose={() => app.closePanelHub()}
        />
      )}

      {mode === 'code' && (
        <div className="pp-stack">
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
        <div className="pp-stack">
          {kvEntries.length === 0 ? (
            <div className="pp-card pp-muted pp-small">该插件暂未写入本地 KV 数据（通过 window.polaris.kv.set 持久化）。</div>
          ) : (
            kvEntries.map((e) => (
              <div key={e.key} className="pp-card pp-row">
                <div className="pp-grow">
                  <div className="pp-mono pp-small"><strong>{e.key}</strong></div>
                  <div className="pp-muted pp-mono pp-small">{JSON.stringify(e.value)}</div>
                </div>
                <button
                  type="button"
                  className="pp-mini-btn danger"
                  onClick={async () => {
                    await app.pluginKvDel(plugin.id, e.key);
                    void openKv();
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

/** HTML 应用架面板 */
function AppsShelfPanel(): React.JSX.Element {
  const artifacts = useStore(app.store, (s) => s.artifacts);
  const [q, setQ] = useState('');
  const [activeApp, setActiveApp] = useState<ArtifactDoc | null>(null);

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? artifacts.filter((a) => a.title.toLowerCase().includes(s)) : artifacts;
  }, [artifacts, q]);

  if (activeApp) {
    return (
      <div className="pp-stack">
        <div className="pp-row pp-wrap-row">
          <Button small variant="soft" onClick={() => setActiveApp(null)}>
            <Icon name="back" size={14} /> 返回
          </Button>
          <span className="pp-grow pp-card-title pp-ellipsis">{activeApp.title}</span>
          <Button
            small
            variant="soft"
            onClick={() => void app.upgradeArtifactToPlugin(activeApp.id)}
          >
            升为插件
          </Button>
          <Button
            small
            variant="soft"
            onClick={() => {
              app.updateSettings({
                ui: { ...app.state.settings.ui, dockPanelId: `app:${activeApp.id}` },
                galleryDock: {
                  ...app.state.settings.galleryDock,
                  position: app.state.settings.galleryDock.position === 'hidden' ? 'floating' : app.state.settings.galleryDock.position,
                  collapsed: false,
                },
              });
              app.toast('已停靠到主屏悬浮/停靠区', 'info');
            }}
          >
            停靠
          </Button>
        </div>
        <HtmlPreviewCard title={activeApp.title} html={activeApp.html} height={420} appId={activeApp.id} />
      </div>
    );
  }

  return (
    <div className="pp-stack">
      <div className="pp-row">
        <input className="pp-input pp-grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索已保存的 HTML 交互应用…" />
        <Button
          small
          variant="primary"
          onClick={() => {
            app.closePanelHub();
            window.dispatchEvent(new CustomEvent('polaris:ask', { detail: '请帮我用 render_html 做一个实用的手机交互小工具：' }));
          }}
        >
          让 AI 做一个
        </Button>
      </div>
      {filtered.length === 0 ? (
        <div className="pp-card pp-muted">
          应用架目前为空。对 AI 说「帮我做一个番茄钟/计算器/待办看板交互页面」，AI 调用 render_html 后会自动保存到这里。
        </div>
      ) : (
        <div className="pp-stack">
          {filtered.map((a) => (
            <div key={a.id} className="pp-card pp-row">
              <button type="button" className="pp-app-main pp-grow" onClick={() => setActiveApp(a)}>
                <div className="pp-card-title">
                  {a.pinned ? '📌 ' : ''}
                  {a.title}
                </div>
                <div className="pp-muted pp-small">
                  v{a.version} · {relativeTime(a.updatedAt)} · {(a.html.length / 1024).toFixed(1)} KB
                </div>
              </button>
              <IconButton label={a.pinned ? '取消置顶' : '置顶'} onClick={() => void app.togglePinArtifact(a.id)}>
                <Icon name="pin" size={16} />
              </IconButton>
              <IconButton label="删除应用" onClick={() => void app.deleteArtifact(a.id)}>
                <Icon name="trash" size={16} />
              </IconButton>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function PanelHub(): React.JSX.Element | null {
  const open = useStore(app.store, (s) => s.panelHubOpen);
  const activePanelId = useStore(app.store, (s) => s.activePanelId);
  const plugins = useStore(app.store, (s) => s.plugins);
  const visiblePanels = useStore(app.store, (s) => s.settings.ui.visiblePanels);
  const artifactsCount = useStore(app.store, (s) => s.artifacts.length);
  const galleryCount = useStore(app.store, (s) => s.galleryItems.length);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [moreToolsOpen, setMoreToolsOpen] = useState(false);

  const uiPlugins = useMemo(() => plugins.filter((p) => !!p.uiPath), [plugins]);
  const allBuiltinTabs = useMemo(
    () => [
      { id: 'pet', label: '桌宠工坊' },
      { id: 'browser', label: '轻浏览器' },
      { id: 'recorder', label: '录屏演播' },
      { id: 'files', label: '临时文件' },
      { id: 'phone', label: '手机中枢' },
      { id: 'map', label: '地图·地铁' },
      { id: 'gallery', label: `画廊${galleryCount ? `(${galleryCount})` : ''}` },
      { id: 'apps', label: `应用架${artifactsCount ? `(${artifactsCount})` : ''}` },
      { id: 'ledger', label: '记账' },
      { id: 'translate', label: '翻译' },
      { id: 'token-ledger', label: '台账' },
      { id: 'suggestions', label: '开场白' },
      { id: 'personal-hub', label: '空间' },
    ],
    [artifactsCount, galleryCount],
  );
  const visibleSet = useMemo(() => new Set(['pet', ...visiblePanels]), [visiblePanels]);
  const tabs = useMemo(() => {
    const byId = new Map(allBuiltinTabs.map((t) => [t.id, t]));
    const ordered: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    for (const id of ['pet', ...visiblePanels]) {
      if (seen.has(id)) continue;
      const t = byId.get(id);
      if (t) {
        seen.add(id);
        ordered.push(t);
      }
    }
    // 若通过直达命令打开了收在「更多」里的面板，也临时展示在顶栏方便识别
    if (!visibleSet.has(activePanelId) && byId.has(activePanelId)) {
      ordered.push(byId.get(activePanelId)!);
    }
    return [...ordered, ...uiPlugins.map((p) => ({ id: `plugin:${p.id}`, label: p.name }))];
  }, [allBuiltinTabs, visiblePanels, visibleSet, activePanelId, uiPlugins]);
  const hiddenBuiltinTabs = useMemo(
    () => allBuiltinTabs.filter((t) => !visibleSet.has(t.id)),
    [allBuiltinTabs, visibleSet],
  );

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') app.closePanelHub();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (!open) return null;

  const activePlugin = activePanelId.startsWith('plugin:')
    ? uiPlugins.find((p) => p.id === activePanelId.slice('plugin:'.length)) ?? null
    : null;

  return (
    <div className="pp-sheet-backdrop" onClick={() => app.closePanelHub()} role="presentation">
      <div className="pp-sheet pp-panelhub" role="dialog" aria-modal="true" aria-label="工作台面板中心" onClick={(e) => e.stopPropagation()}>
        <div className="pp-sheet-head">
          <span className="pp-sheet-title">工作台</span>
          <div className="pp-row">
            {hiddenBuiltinTabs.length > 0 && (
              <button
                type="button"
                className={`pp-mini-btn${moreToolsOpen ? ' on' : ''}`}
                aria-label="更多内置工具"
                onClick={() => setMoreToolsOpen((v) => !v)}
              >
                更多({hiddenBuiltinTabs.length})
              </button>
            )}
            <IconButton label="刷新当前面板" onClick={() => setReloadSeq((n) => n + 1)}>
              <Icon name="refresh" size={17} />
            </IconButton>
            <IconButton label="关闭工作台" onClick={() => app.closePanelHub()}>
              <Icon name="x" />
            </IconButton>
          </div>
        </div>

        {moreToolsOpen && hiddenBuiltinTabs.length > 0 && (
          <div className="pp-dock-more-bar">
            <div className="pp-dock-pos-row">
              {hiddenBuiltinTabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`pp-mini-btn${activePanelId === t.id ? ' on' : ''}`}
                  onClick={() => {
                    app.setActivePanel(t.id);
                    setMoreToolsOpen(false);
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="pp-tabs pp-panelhub-tabs" role="tablist">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={activePanelId === t.id}
              className={`pp-tab${activePanelId === t.id ? ' is-active' : ''}`}
              onClick={() => app.setActivePanel(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="pp-sheet-body pp-panelhub-body">
          <PanelBoundary key={`${activePanelId}-${reloadSeq}`}>
            <Suspense fallback={<div className="pp-card pp-muted">正在加载面板…</div>}>
              {activePanelId === 'pet' && <LazyPetStudioPanel />}
              {activePanelId === 'browser' && <LazyBrowserPanel />}
              {activePanelId === 'recorder' && <LazyRecorderPanel />}
              {activePanelId === 'files' && <LazyTempFilesPanel />}
              {activePanelId === 'phone' && <LazyPhoneControlPanel />}
              {activePanelId === 'ledger' && <LazyLedgerPanel />}
              {activePanelId === 'map' && <LazyMapTransitPanel />}
              {activePanelId === 'gallery' && <LazyGalleryPanel />}
              {activePanelId === 'translate' && <LazyTranslatePanel />}
              {activePanelId === 'token-ledger' && <LazyTokenLedgerPanel />}
              {activePanelId === 'suggestions' && <LazySuggestionsPanel />}
              {activePanelId === 'personal-hub' && <LazyPersonalHubPanel />}
              {activePanelId === 'apps' && <AppsShelfPanel />}
              {activePlugin && <PluginPanelView plugin={activePlugin} />}
              {activePanelId.startsWith('plugin:') && !activePlugin && (
                <div className="pp-card pp-muted">该插件面板不存在或已卸载。</div>
              )}
            </Suspense>
          </PanelBoundary>
        </div>
      </div>
    </div>
  );
}
