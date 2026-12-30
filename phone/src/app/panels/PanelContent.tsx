/**
 * 统一面板内容渲染器（单一数据源）：
 * - 收口全部 13 个内置懒加载面板 + AI 热部署插件面板（PluginPanelView）+ HTML 应用架（AppsShelfPanel）；
 * - 被 PanelHub（工作台）、EmbeddedPanelCard（AI 对话内嵌）、StageDock（主屏停靠）三端共用，
 *   消除“内置面板在对话里无法内嵌”的割裂问题，并共享同一份状态与数据。
 */
import { Component, Suspense, lazy, useEffect, useMemo, useState, type ReactNode } from 'react';
import { PHONE_FULL } from '../../core/build-flags.ts';
import { app } from '../controller.ts';
import { SettingsPanelBody } from '../settings/Settings.tsx';
import { useStore } from '../store.ts';
import { HtmlPreviewCard } from '../HtmlPreviewCard.tsx';
import { SandboxedAppFrame } from '../SandboxedAppFrame.tsx';
import { StudyPacksView } from '../StudyPacksView.tsx';
import type { PluginManifest } from '../../core/plugins.ts';
import type { ArtifactDoc } from '../../core/types.ts';
import {
  ALL_BUILTIN_TEMPLATES,
  BUILTIN_PANEL_TEMPLATES,
  type UnifiedBuiltinTemplateMeta,
} from '../../core/panel-templates.ts';
import type { StudyTemplate } from '../../core/study.ts';
import { Button, Icon, IconButton, relativeTime } from '../ui.tsx';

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
const LazyWebBrowserDock = lazy(() => import('./BrowserPanel.tsx').then((m) => ({ default: m.WebBrowserDock })));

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

/** HTML 应用架、共享模板与学习主题包面板（默认悬浮打开，支持一键进入演播室） */
export function AppsShelfPanel(): React.JSX.Element {
  const artifacts = useStore(app.store, (s) => s.artifacts);
  const [tab, setTab] = useState<'apps' | 'templates' | 'packs'>('apps');
  const [q, setQ] = useState('');
  const [activeApp, setActiveApp] = useState<ArtifactDoc | null>(null);
  const [customTemplates, setCustomTemplates] = useState<StudyTemplate[]>([]);
  const [previewTpl, setPreviewTpl] = useState<{
    templateId: string;
    title: string;
    html: string;
    initialData: Record<string, unknown>;
    challenge?: string;
  } | null>(null);

  useEffect(() => {
    if (tab !== 'templates') return;
    let alive = true;
    void app.listStudyTemplates().then((list) => {
      if (alive) setCustomTemplates(list);
    });
    return () => {
      alive = false;
    };
  }, [tab]);

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s
      ? artifacts.filter((a) => a.title.toLowerCase().includes(s) || (a.templateId ?? '').toLowerCase().includes(s))
      : artifacts;
  }, [artifacts, q]);

  const filteredBuiltins = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return ALL_BUILTIN_TEMPLATES;
    return ALL_BUILTIN_TEMPLATES.filter(
      (t) => t.name.toLowerCase().includes(s) || t.id.toLowerCase().includes(s) || t.desc.toLowerCase().includes(s),
    );
  }, [q]);

  const filteredCustoms = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return customTemplates;
    return customTemplates.filter(
      (t) => t.name.toLowerCase().includes(s) || t.id.toLowerCase().includes(s) || (t.desc || '').toLowerCase().includes(s),
    );
  }, [customTemplates, q]);

  const tryTemplate = async (
    templateId: string,
    title: string,
    sampleData: Record<string, unknown>,
    challenge?: string,
  ): Promise<void> => {
    try {
      const res = await app.instantiatePanelTemplate(templateId, title, sampleData, { challenge, saveToShelf: false });
      setPreviewTpl({ templateId: res.templateId, title, html: res.html, initialData: res.initialData, challenge });
    } catch (e) {
      app.toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  if (activeApp) {
    return (
      <div className="pp-stack">
        <div className="pp-row pp-wrap-row">
          <Button small variant="soft" onClick={() => setActiveApp(null)}>
            <Icon name="back" size={14} /> 返回列表
          </Button>
          <span className="pp-grow pp-card-title pp-ellipsis">{activeApp.title}</span>
          <Button small variant="soft" onClick={() => void app.upgradeArtifactToPlugin(activeApp.id)}>
            升为插件
          </Button>
          <Button
            small
            variant="primary"
            onClick={() => {
              app.closePanelHub();
              void app.openFloatingInteractivePanel({
                title: activeApp.title,
                html: activeApp.html,
                appId: activeApp.id,
                templateId: activeApp.templateId,
                initialData: activeApp.templateData,
              });
            }}
          >
            悬浮打开
          </Button>
        </div>
        <HtmlPreviewCard
          title={activeApp.title}
          html={activeApp.html}
          height={420}
          appId={activeApp.id}
          templateId={activeApp.templateId}
          initialData={activeApp.templateData}
          forceInline
        />
      </div>
    );
  }

  if (previewTpl) {
    return (
      <div className="pp-stack">
        <div className="pp-row pp-wrap-row">
          <Button small variant="soft" onClick={() => setPreviewTpl(null)}>
            <Icon name="back" size={14} /> 返回模板库
          </Button>
          <span className="pp-grow pp-card-title pp-ellipsis">{previewTpl.title}</span>
          <Button
            small
            variant="soft"
            onClick={async () => {
              const saved = await app.instantiatePanelTemplate(
                previewTpl.templateId,
                previewTpl.title,
                previewTpl.initialData,
                { challenge: previewTpl.challenge, saveToShelf: true },
              );
              if (saved.artifact) {
                setPreviewTpl(null);
                setTab('apps');
                setActiveApp(saved.artifact);
              }
            }}
          >
            存到应用架
          </Button>
          <Button
            small
            variant="primary"
            onClick={() => {
              const tid = previewTpl.templateId;
              app.closePanelHub();
              window.dispatchEvent(
                new CustomEvent('polaris:ask', {
                  detail: `请用 render_html 的模板 templateId="${tid}" 帮我生成一个交互面板：`,
                }),
              );
            }}
          >
            让 AI 套用
          </Button>
        </div>
        <HtmlPreviewCard
          title={previewTpl.title}
          html={previewTpl.html}
          height={420}
          templateId={previewTpl.templateId}
          initialData={previewTpl.initialData}
          forceInline
        />
      </div>
    );
  }

  const panelBuiltins = filteredBuiltins.filter((t) => t.category === 'panel');
  const studyBuiltins = filteredBuiltins.filter((t) => t.category === 'study');

  const renderBuiltinRow = (t: UnifiedBuiltinTemplateMeta): React.JSX.Element => (
    <div key={t.id} className="pp-card pp-row">
      <div className="pp-grow">
        <div className="pp-small">
          <strong>{t.name}</strong> <span className="pp-muted pp-mono">({t.id})</span>
        </div>
        <div className="pp-muted pp-small">{t.desc}</div>
        {t.capabilities.length > 0 && (
          <div className="pp-row" style={{ marginTop: 4, gap: 4 }}>
            {t.capabilities.map((c) => (
              <span key={c} className="pp-chip">
                <span className="pp-chip-text pp-mono">{c}</span>
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="pp-row" style={{ gap: 4, flexShrink: 0 }}>
        <button
          type="button"
          className="pp-mini-btn on"
          data-testid={`apps-tpl-float-${t.id}`}
          onClick={async () => {
            app.closePanelHub();
            await app.previewStudyTemplate(t.id, t.sampleTitle, t.sampleChallenge, t.sampleData, { target: 'floating' });
          }}
        >
          悬浮开
        </button>
        <button
          type="button"
          className="pp-mini-btn"
          data-testid={`apps-tpl-try-${t.id}`}
          onClick={() => void tryTemplate(t.id, t.sampleTitle, t.sampleData, t.sampleChallenge)}
        >
          预览
        </button>
      </div>
    </div>
  );

  return (
    <div className="pp-stack">
      <div className="pp-row">
        <button
          type="button"
          className={`pp-mini-btn${tab === 'apps' ? ' on' : ''}`}
          onClick={() => setTab('apps')}
        >
          应用（{artifacts.length}）
        </button>
        <button
          type="button"
          className={`pp-mini-btn${tab === 'templates' ? ' on' : ''}`}
          data-testid="apps-templates-tab"
          onClick={() => setTab('templates')}
        >
          模板与仿真（{ALL_BUILTIN_TEMPLATES.length + customTemplates.length}）
        </button>
        <button
          type="button"
          className={`pp-mini-btn${tab === 'packs' ? ' on' : ''}`}
          data-testid="apps-packs-tab"
          onClick={() => setTab('packs')}
        >
          学习主题包
        </button>
        <span className="pp-grow" />
        <button
          type="button"
          className="pp-mini-btn on"
          data-testid="apps-open-studio-btn"
          onClick={() => {
            app.closePanelHub();
            app.toggleStudyMode(true);
          }}
        >
          打开演播室
        </button>
      </div>
      {tab !== 'packs' && (
        <div className="pp-row">
          <input
            className="pp-input pp-input-block pp-grow"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={tab === 'apps' ? '搜索已保存的交互应用…' : '搜索内置或自定义模板…'}
          />
          <Button
            small
            variant="primary"
            onClick={() => {
              app.closePanelHub();
              window.dispatchEvent(new CustomEvent('polaris:ask', { detail: '请帮我用 render_html 做一个实用的手机交互面板：' }));
            }}
          >
            让 AI 做
          </Button>
        </div>
      )}

      {tab === 'packs' ? (
        <StudyPacksView launchTarget="floating" onCloseHost={() => app.closePanelHub()} />
      ) : tab === 'apps' ? (
        filtered.length === 0 ? (
          <div className="pp-card pp-muted">
            应用架目前为空。对 AI 说「帮我做一个表格/清单/看板/计算器交互面板」，或切到「模板库」一键秒开体验。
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
                    v{a.version}
                    {a.templateId ? ` · 模板:${a.templateId}` : ''} · {relativeTime(a.updatedAt)} · {(a.html.length / 1024).toFixed(1)} KB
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
        )
      ) : (
        <div className="pp-stack" data-testid="apps-templates-list">
          <div className="pp-muted pp-small">
            与演播台完全互通：AI 传纯 JSON 数据即可毫秒级渲染，且交互面板享有与插件相同的全部内置能力（存储/文件/表格/网络/地图/AI/硬件）。
          </div>

          {panelBuiltins.length > 0 && (
            <>
              <div className="pp-ss-label">内置日常交互模板（{BUILTIN_PANEL_TEMPLATES.length} 套 · 原生内置能力）</div>
              <div className="pp-stack">{panelBuiltins.map(renderBuiltinRow)}</div>
            </>
          )}

          {studyBuiltins.length > 0 && (
            <>
              <div className="pp-ss-label">内置可视化可玩模板（与演播台互通）</div>
              <div className="pp-stack">{studyBuiltins.map(renderBuiltinRow)}</div>
            </>
          )}

          <div className="pp-ss-label">共享自定义模板（{filteredCustoms.length}）</div>
          {filteredCustoms.length === 0 ? (
            <div className="pp-card pp-muted pp-small">
              暂无自定义模板。在任意对话交互卡片的「更多」菜单点「存为模板」，或让 AI 调 panel_template 注册新模板即可反复秒用。
            </div>
          ) : (
            <div className="pp-stack">
              {filteredCustoms.map((t) => (
                <div key={t.id} className="pp-card pp-row">
                  <div className="pp-grow">
                    <div className="pp-small">
                      <strong>{t.name}</strong> <span className="pp-muted pp-mono">({t.id})</span>
                    </div>
                    <div className="pp-muted pp-small">{t.desc || t.dataHint}</div>
                  </div>
                  <button
                    type="button"
                    className="pp-mini-btn on"
                    onClick={() => void tryTemplate(t.id, t.name, t.sampleData ?? {})}
                  >
                    试玩
                  </button>
                  <button
                    type="button"
                    className="pp-mini-btn danger"
                    onClick={async () => {
                      await app.deleteStudyTemplate(t.id);
                      setCustomTemplates(await app.listStudyTemplates());
                    }}
                  >
                    删
                  </button>
                </div>
              ))}
            </div>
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
  onSetFullscreen,
  pluginMode,
  onPluginModeChange,
  initialData,
  fallbackHtml,
  onClose,
}: PanelContentProps): React.JSX.Element {
  const plugins = useStore(app.store, (s) => s.plugins);
  const webBrowserVisible = useStore(app.store, (s) => s.webBrowser.visible && !!s.webBrowser.url);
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
        {panelId === 'settings' && <SettingsPanelBody />}
        {panelId === 'pet' && <LazyPetStudioPanel />}
        {panelId === 'browser' && !webBrowserVisible && <LazyBrowserPanel />}
        {panelId === 'browser' && webBrowserVisible && <LazyWebBrowserDock />}
        {panelId === 'recorder' && <LazyRecorderPanel />}
        {panelId === 'files' && <LazyTempFilesPanel />}
        {PHONE_FULL && panelId === 'terminal' && LazyTerminalPanel ? <LazyTerminalPanel initialData={initRecord} /> : null}
        {panelId === 'phone' && <LazyPhoneControlPanel initialData={initRecord} />}
        {panelId === 'ledger' && <LazyLedgerPanel />}
        {panelId === 'map' && <LazyMapTransitPanel />}
        {panelId === 'gallery' && <LazyGalleryPanel />}
        {panelId === 'translate' && <LazyTranslatePanel initialData={initRecord} />}
        {panelId === 'token-ledger' && <LazyTokenLedgerPanel />}
        {panelId === 'suggestions' && <LazySuggestionsPanel />}
        {panelId === 'personal-hub' && <LazyPersonalHubPanel />}
        {panelId === 'memory' && <LazyMemoryCenterPanel />}
        {panelId === 'apps' && <AppsShelfPanel />}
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
