/**
 * 工作台 / 交互面板中心（PanelHub）：
 * - 两态极简设计：
 *   1) 分类宫格首页（home）：常用置顶（内置 + 自建插件平权）+ 日常工具 / 创作与互动 / 设备与文件 + 已装插件；
 *   2) 单面板沉浸视图（panel）：顶栏单行「← 全部 | 标题 | 全屏 | 停靠 | ⋯管理 | 刷新 | 关闭」，
 *      插件画布以 fill 模式 100% 撑满容器彻底消除底部空白，支持零重载 Popover Top-Layer 全屏与沉浸退出。
 * - 单一数据源消费 panels/registry.ts 与 panels/PanelContent.tsx。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { PanelContent, PluginPanelView, type PluginViewMode } from './panels/PanelContent.tsx';
import { BUILTIN_PANELS, HUB_BUILTIN_PANELS, PANEL_CATEGORIES, type BuiltinPanelMeta } from './panels/registry.ts';
import type { StageDockPos } from '../core/settings.ts';
import { useFullscreenLayer } from './useFullscreenLayer.ts';
import { useOverlay } from './useOverlay.ts';
import { Icon, IconButton } from './ui.tsx';

export { PluginPanelView };

const DOCK_POS_ITEMS: Array<{ pos: StageDockPos; label: string; galleryOnly?: boolean }> = [
  { pos: 'top', label: '顶部' },
  { pos: 'aboveInput', label: '底栏' },
  { pos: 'floating', label: '悬浮' },
  { pos: 'background', label: '壁纸', galleryOnly: true },
  { pos: 'hidden', label: '取消停靠' },
];

export function PanelHub(): React.JSX.Element | null {
  const open = useStore(app.store, (s) => s.panelHubOpen);
  const view = useStore(app.store, (s) => s.panelHubView);
  const direct = useStore(app.store, (s) => s.panelHubDirect);
  const activePanelId = useStore(app.store, (s) => s.activePanelId);
  const panelProps = useStore(app.store, (s) => s.panelProps);
  const plugins = useStore(app.store, (s) => s.plugins);
  const settings = useStore(app.store, (s) => s.settings);
  const visiblePanels = settings.ui.visiblePanels;
  const artifactsCount = useStore(app.store, (s) => s.artifacts.length);
  const galleryCount = useStore(app.store, (s) => s.galleryItems.length);

  const [reloadSeq, setReloadSeq] = useState(0);
  const [search, setSearch] = useState('');
  const [editingPins, setEditingPins] = useState(false);
  const [dockBarOpen, setDockBarOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [pluginMode, setPluginMode] = useState<PluginViewMode>('run');
  const [hasBackup, setHasBackup] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const fs = useFullscreenLayer(stageRef);
  // 2C：工作台上拉面板与停靠/管理菜单纳入统一浮层登记——Esc/遮罩只关栈顶
  // onBack（P4 返回键越级修复）：详情视图且非直达入口时，返回键先回工具列表主页而非整关工作台，
  // 与 App.tsx 旧对账链的 panelHub 分支同语义（showPanelHubHome + 补一个历史位防下次返回直接退出 App）。
  const hubOverlay = useOverlay(
    open,
    () => app.closePanelHub(),
    'sheet',
    () => {
      if (view === 'panel' && !direct) {
        app.showPanelHubHome();
        history.pushState({ ppOverlay: true }, '');
        return true;
      }
      return false;
    },
  );
  const dockBarOverlay = useOverlay(dockBarOpen, () => setDockBarOpen(false), 'popover');
  const manageOverlay = useOverlay(manageOpen, () => setManageOpen(false), 'popover');

  const uiPlugins = useMemo(() => plugins.filter((p) => !!p.uiPath), [plugins]);
  const byId = useMemo(() => new Map(BUILTIN_PANELS.map((p) => [p.id, p])), []);
  const pluginById = useMemo(() => new Map(uiPlugins.map((p) => [p.id, p])), [uiPlugins]);

  useEffect(() => {
    setDockBarOpen(false);
    setManageOpen(false);
    setPluginMode('run');
    if (fs.fullscreen) fs.exit();
  }, [activePanelId, view, open]);

  // 打开管理栏时查询该插件是否有历史快照可回滚
  useEffect(() => {
    if (!manageOpen || !activePanelId.startsWith('plugin:')) {
      setHasBackup(false);
      return;
    }
    const pid = activePanelId.slice('plugin:'.length);
    let alive = true;
    void app.listPluginBackups(pid).then((list) => {
      if (alive) setHasBackup(list.length > 0);
    }).catch(() => {
      if (alive) setHasBackup(false);
    });
    return () => {
      alive = false;
    };
  }, [manageOpen, activePanelId]);

  useEffect(() => {
    if (!open) {
      setSearch('');
      setEditingPins(false);
      return;
    }
  }, [open]);

  if (!open) return null;

  const activeMeta: BuiltinPanelMeta | null = byId.get(activePanelId) ?? null;
  const activePlugin = activePanelId.startsWith('plugin:')
    ? pluginById.get(activePanelId.slice('plugin:'.length)) ?? null
    : null;

  const badgeOf = (id: string): string => {
    if (id === 'gallery' && galleryCount > 0) return String(galleryCount);
    if (id === 'apps' && artifactsCount > 0) return String(artifactsCount);
    return '';
  };

  // 支持内置面板与自建插件平权置顶到「常用置顶」
  const pinnedIds = visiblePanels.filter((id) => {
    if (id.startsWith('plugin:')) return pluginById.has(id.slice('plugin:'.length));
    const m = byId.get(id);
    return m && !m.hiddenInHub;
  });
  const pinnedSet = new Set(pinnedIds);

  const togglePin = (id: string): void => {
    const next = pinnedSet.has(id) ? visiblePanels.filter((x) => x !== id) : [...visiblePanels, id];
    app.updateSettings({ ui: { ...settings.ui, visiblePanels: next } });
  };

  const openPanelItem = (id: string): void => {
    if (editingPins) {
      togglePin(id);
      return;
    }
    if (app.state.page === 'chat' && (id === 'browser' || window.innerWidth > window.innerHeight)) {
      // 2A：工具选择器直达工作区宿主；打不开的面板给出原因，不静默成功
      const opened = app.openWorkspacePanel(id);
      if (opened.ok) {
        app.closePanelHub();
        return;
      }
      app.toast(opened.reason ?? '面板不可用', 'error');
      return;
    }
    app.setActivePanel(id);
  };

  const q = search.trim().toLowerCase();
  const matchBuiltin = (p: BuiltinPanelMeta): boolean =>
    !q || p.title.toLowerCase().includes(q) || p.shortTitle.toLowerCase().includes(q) || p.desc.toLowerCase().includes(q);
  const filteredPlugins = q
    ? uiPlugins.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.id.toLowerCase().includes(q) ||
          (p.description ?? '').toLowerCase().includes(q),
      )
    : uiPlugins;

  const canDock = view === 'panel' && (activeMeta?.dockable === true || Boolean(activePlugin));
  const isDockedHere =
    canDock &&
    settings.galleryDock.position !== 'hidden' &&
    (settings.ui.dockPanelId === activePanelId || (!settings.ui.dockPanelId && activePanelId === 'gallery'));

  const applyDock = (pos: StageDockPos): void => {
    app.updateSettings({
      ui: { ...settings.ui, dockPanelId: activePanelId },
      galleryDock: {
        ...settings.galleryDock,
        position: pos,
        pinned: pos === 'top' || pos === 'floating',
        collapsed: false,
      },
    });
    setDockBarOpen(false);
    app.toast(pos === 'hidden' ? '已取消主屏停靠' : `已停靠到主屏「${DOCK_POS_ITEMS.find((x) => x.pos === pos)?.label ?? pos}」`, 'info');
  };

  const exportPlugin = async (includeData: boolean): Promise<void> => {
    if (!activePlugin) return;
    const bundle = await app.exportPluginBundle(activePlugin.id, { includeData });
    if (!bundle) return app.toast('未找到该插件', 'error');
    const text = typeof bundle === 'string' ? bundle : JSON.stringify(bundle, null, 2);
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activePlugin.id}${includeData ? '-with-data' : ''}.polaris-plugin.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setManageOpen(false);
    app.toast(includeData ? '已导出插件包（含数据）' : '已导出插件包', 'info');
  };

  const rollbackPlugin = async (): Promise<void> => {
    if (!activePlugin) return;
    const ok = await app.openSandboxConfirm({
      title: `回退插件「${activePlugin.name}」到上一版？`,
      message: '将恢复上一次热部署或源码修改前的代码与清单，不影响已保存的插件数据。',
      confirmLabel: '确认回退',
    });
    if (!ok) return;
    const res = await app.rollbackPlugin(activePlugin.id);
    setManageOpen(false);
    if (res.ok) {
      setPluginMode('run');
      setReloadSeq((n) => n + 1);
      app.toast(`已回退插件「${activePlugin.name}」`, 'info');
    } else {
      app.toast(res.error || '回退失败', 'error');
    }
  };

  const uninstallPlugin = async (): Promise<void> => {
    if (!activePlugin) return;
    const ok = await app.openSandboxConfirm({
      title: `卸载插件「${activePlugin.name}」？`,
      message: '卸载会移除插件界面与工具，私有数据默认保留在本地（重新安装同 ID 插件仍可恢复）。',
      confirmLabel: '卸载',
    });
    if (!ok) return;
    const pid = activePlugin.id;
    const name = activePlugin.name;
    setManageOpen(false);
    if (fs.fullscreen) fs.exit();
    await app.removePlugin(pid);
    app.showPanelHubHome();
    app.toast(`已卸载插件「${name}」`, 'info');
  };

  const panelTitle = activeMeta?.title ?? activePlugin?.name ?? '工作台';
  const isPluginFill = Boolean(activePlugin && pluginMode === 'run');

  return (
    <div className="pp-sheet-backdrop" onClick={() => (fs.fullscreen ? undefined : hubOverlay.requestClose())} role="presentation">
      <div
        className="pp-sheet pp-panelhub"
        role="dialog"
        aria-modal="true"
        aria-label="工作台面板中心"
        data-testid="panel-hub"
        onClick={(e) => e.stopPropagation()}
      >
        {view === 'home' ? (
          <>
            <div className="pp-sheet-head">
              <span className="pp-sheet-title">工作台</span>
              <div className="pp-row">
                <button
                  type="button"
                  className={`pp-mini-btn${editingPins ? ' on' : ''}`}
                  onClick={() => setEditingPins((v) => !v)}
                >
                  {editingPins ? '完成置顶' : '编辑置顶'}
                </button>
                <IconButton label="关闭工作台" onClick={() => app.closePanelHub()}>
                  <Icon name="x" />
                </IconButton>
              </div>
            </div>

            <div className="pp-sheet-body pp-panelhub-body pp-stack" data-testid="panel-hub-home">
              <div className="pp-hub-search">
                <Icon name="search" size={16} />
                <input
                  className="pp-input pp-grow"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索面板或插件…"
                  aria-label="搜索面板"
                />
                {search && (
                  <button type="button" className="pp-mini-btn" onClick={() => setSearch('')}>
                    清空
                  </button>
                )}
              </div>

              {editingPins && (
                <div className="pp-note pp-small">轻点下方任意内置面板或自建插件卡片，即可置顶或取消置顶到「常用」。</div>
              )}

              {/* 常用置顶（内置 + 自建插件平权） */}
              {!q && pinnedIds.length > 0 && (
                <section className="pp-hub-sec">
                  <div className="pp-hub-sec-title">常用置顶</div>
                  <div className="pp-hub-pins">
                    {pinnedIds.map((id) => {
                      if (id.startsWith('plugin:')) {
                        const pl = pluginById.get(id.slice('plugin:'.length));
                        if (!pl) return null;
                        return (
                          <button
                            key={id}
                            type="button"
                            className={`pp-hub-pin${editingPins ? ' is-editing' : ''}`}
                            data-testid={`hub-pin-plugin-${pl.id}`}
                            onClick={() => openPanelItem(id)}
                          >
                            {pl.emoji ? <span className="pp-hub-emoji">{pl.emoji}</span> : <Icon name="code" size={16} />}
                            <span className="pp-ellipsis">{pl.name}</span>
                          </button>
                        );
                      }
                      const m = byId.get(id);
                      if (!m) return null;
                      const badge = badgeOf(m.id);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className={`pp-hub-pin${editingPins ? ' is-editing' : ''}`}
                          data-testid={`hub-pin-${m.id}`}
                          onClick={() => openPanelItem(m.id)}
                        >
                          <Icon name={m.icon} size={16} />
                          <span className="pp-ellipsis">{m.shortTitle}</span>
                          {badge && <span className="pp-hub-badge">{badge}</span>}
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* 3 个内置分类宫格 */}
              {PANEL_CATEGORIES.map((cat) => {
                const list = HUB_BUILTIN_PANELS.filter((p) => p.category === cat.id && matchBuiltin(p));
                if (!list.length) return null;
                return (
                  <section key={cat.id} className="pp-hub-sec">
                    <div className="pp-hub-sec-title">{cat.label}</div>
                    <div className="pp-hub-grid">
                      {list.map((p) => {
                        const badge = badgeOf(p.id);
                        const isPinned = pinnedSet.has(p.id);
                        return (
                          <button
                            key={p.id}
                            type="button"
                            className={`pp-hub-card${editingPins && isPinned ? ' is-pinned' : ''}`}
                            data-testid={`hub-card-${p.id}`}
                            onClick={() => openPanelItem(p.id)}
                          >
                            <div className="pp-hub-card-top">
                              <span className="pp-hub-ic">
                                <Icon name={p.icon} size={18} />
                              </span>
                              {editingPins ? (
                                <span className={`pp-hub-pin-tag${isPinned ? ' on' : ''}`}>
                                  {isPinned ? '已置顶' : '+ 置顶'}
                                </span>
                              ) : badge ? (
                                <span className="pp-hub-badge">{badge}</span>
                              ) : null}
                            </div>
                            <strong className="pp-hub-card-title">{p.title}</strong>
                            <span className="pp-hub-card-desc">{p.desc}</span>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                );
              })}

              {/* 扩展插件 */}
              <section className="pp-hub-sec">
                <div className="pp-row">
                  <div className="pp-hub-sec-title pp-grow">扩展插件（{filteredPlugins.length}）</div>
                  <button
                    type="button"
                    className="pp-mini-btn"
                    onClick={() => {
                      app.closePanelHub();
                      window.dispatchEvent(
                        new CustomEvent('polaris:ask', {
                          detail: '请帮我用 plugin_deploy 热部署一个带独立交互面板的插件：',
                        }),
                      );
                    }}
                  >
                    + AI 开发插件
                  </button>
                </div>
                {filteredPlugins.length === 0 ? (
                  <div className="pp-card pp-muted pp-small">
                    {q ? '没有匹配的插件' : '暂无已安装的 UI 插件，可点右上角让 AI 现场热部署。'}
                  </div>
                ) : (
                  <div className="pp-hub-grid">
                    {filteredPlugins.map((p) => {
                      const pidKey = `plugin:${p.id}`;
                      const isPinned = pinnedSet.has(pidKey);
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className={`pp-hub-card${editingPins && isPinned ? ' is-pinned' : ''}${p.enabled === false ? ' is-disabled' : ''}`}
                          data-testid={`hub-card-plugin-${p.id}`}
                          onClick={() => openPanelItem(pidKey)}
                        >
                          <div className="pp-hub-card-top">
                            <span
                              className="pp-hub-ic"
                              style={p.color ? { background: `color-mix(in srgb, ${p.color} 18%, transparent)`, color: p.color } : undefined}
                            >
                              {p.emoji ? <span className="pp-hub-emoji-lg">{p.emoji}</span> : <Icon name="code" size={18} />}
                            </span>
                            {editingPins ? (
                              <span className={`pp-hub-pin-tag${isPinned ? ' on' : ''}`}>
                                {isPinned ? '已置顶' : '+ 置顶'}
                              </span>
                            ) : (
                              <span className="pp-hub-badge">
                                {p.enabled === false ? '已停用' : p.tools?.length ? `${p.tools.length}工具` : '插件'}
                              </span>
                            )}
                          </div>
                          <strong className="pp-hub-card-title">{p.name}</strong>
                          <span className="pp-hub-card-desc">
                            {p.description ? p.description : `v${p.version} · ${p.id}`}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          </>
        ) : (
          <div
            ref={stageRef}
            className={`pp-panelhub-stage pp-fs-layer${fs.fullscreen ? ' is-fullscreen' : ''}`}
            data-testid="panel-hub-stage"
          >
            {(!fs.fullscreen || !fs.chromeHidden) && (
              <div className={`pp-sheet-head${fs.fullscreen ? ' pp-fs-bar' : ''}`}>
                <div className="pp-row pp-min0 pp-grow" style={{ gap: 6 }}>
                  {!fs.fullscreen && (
                    <button
                      type="button"
                      className="pp-mini-btn"
                      data-testid="panel-hub-back"
                      onClick={() => app.showPanelHubHome()}
                    >
                      ← 全部
                    </button>
                  )}
                  {activePlugin?.emoji && <span className="pp-hub-emoji">{activePlugin.emoji}</span>}
                  <span className="pp-sheet-title pp-ellipsis">{panelTitle}</span>
                  {activePlugin && pluginMode !== 'run' && (
                    <button type="button" className="pp-mini-btn on" onClick={() => setPluginMode('run')}>
                      返回运行
                    </button>
                  )}
                </div>
                <div className="pp-row" style={{ gap: 4 }}>
                  {fs.fullscreen && (
                    <button
                      type="button"
                      className="pp-mini-btn"
                      title="隐藏顶栏，沉浸查看"
                      onClick={() => fs.setChromeHidden(true)}
                    >
                      沉浸
                    </button>
                  )}
                  <button
                    type="button"
                    className={`pp-mini-btn${fs.fullscreen ? ' on pp-fs-exit-btn' : ''}`}
                    data-testid="panel-hub-fullscreen-btn"
                    aria-label={fs.fullscreen ? '退出全屏' : '全屏'}
                    onClick={() => fs.toggle()}
                  >
                    <Icon name={fs.fullscreen ? 'minimize' : 'maximize'} size={13} />
                    {fs.fullscreen ? ' 退出全屏' : ''}
                  </button>
                  {!fs.fullscreen && canDock && (
                    <button
                      type="button"
                      className={`pp-mini-btn${isDockedHere || dockBarOpen ? ' on' : ''}`}
                      data-testid="panel-hub-dock-btn"
                      onClick={() => {
                        dockBarOverlay.open ? dockBarOverlay.requestClose() : setDockBarOpen(true);
                        setManageOpen(false);
                      }}
                    >
                      停靠
                    </button>
                  )}
                  {!fs.fullscreen && (
                    <button
                      type="button"
                      className="pp-mini-btn"
                      data-testid="panel-hub-workspace-btn"
                      onClick={() => {
                        app.closePanelHub();
                        const opened = app.openWorkspacePanel(activePanelId, panelProps ?? undefined);
                        if (!opened.ok) app.toast(opened.reason ?? '面板不可用', 'error');
                      }}
                    >
                      悬浮
                    </button>
                  )}
                  {!fs.fullscreen && activePlugin && (
                    <button
                      type="button"
                      className={`pp-mini-btn${manageOpen ? ' on' : ''}`}
                      data-testid="panel-hub-manage-btn"
                      aria-label="管理插件"
                      onClick={() => {
                        manageOverlay.open ? manageOverlay.requestClose() : setManageOpen(true);
                        setDockBarOpen(false);
                      }}
                    >
                      <Icon name="more" size={14} />
                    </button>
                  )}
                  <IconButton label="刷新当前面板" onClick={() => setReloadSeq((n) => n + 1)}>
                    <Icon name="refresh" size={16} />
                  </IconButton>
                  {!fs.fullscreen && (
                    <IconButton label="关闭工作台" onClick={() => app.closePanelHub()}>
                      <Icon name="x" />
                    </IconButton>
                  )}
                </div>
              </div>
            )}

            {fs.fullscreen && fs.chromeHidden && (
              <div className="pp-fs-float-bar">
                <button
                  type="button"
                  className="pp-fs-float-exit"
                  data-testid="panel-hub-fs-float-show"
                  onClick={() => fs.setChromeHidden(false)}
                >
                  顶栏
                </button>
                <button
                  type="button"
                  className="pp-fs-float-exit is-primary"
                  data-testid="panel-hub-fs-float-exit"
                  onClick={() => fs.exit()}
                >
                  <Icon name="minimize" size={13} /> 退出全屏
                </button>
              </div>
            )}

            {!fs.fullscreen && dockBarOpen && canDock && (
              <div className="pp-dock-more-bar" data-testid="panel-hub-dock-bar">
                <div className="pp-dock-pos-row">
                  {DOCK_POS_ITEMS.filter((x) => !x.galleryOnly || activePanelId === 'gallery').map((it) => {
                    const isCur =
                      it.pos === 'hidden'
                        ? !isDockedHere
                        : isDockedHere && settings.galleryDock.position === it.pos;
                    return (
                      <button
                        key={it.pos}
                        type="button"
                        className={`pp-mini-btn${isCur ? ' on' : ''}`}
                        onClick={() => applyDock(it.pos)}
                      >
                        {it.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {!fs.fullscreen && manageOpen && activePlugin && (
              <div className="pp-dock-more-bar pp-plugin-manage-bar" data-testid="panel-hub-manage-bar">
                <div className="pp-dock-pos-row">
                  <button
                    type="button"
                    className={`pp-mini-btn${pluginMode === 'run' ? ' on' : ''}`}
                    onClick={() => { setPluginMode('run'); setManageOpen(false); }}
                  >
                    运行
                  </button>
                  <button
                    type="button"
                    className={`pp-mini-btn${pluginMode === 'code' ? ' on' : ''}`}
                    onClick={() => { setPluginMode('code'); setManageOpen(false); }}
                  >
                    源码
                  </button>
                  <button
                    type="button"
                    className={`pp-mini-btn${pluginMode === 'kv' ? ' on' : ''}`}
                    onClick={() => { setPluginMode('kv'); setManageOpen(false); }}
                  >
                    存储
                  </button>
                  <button
                    type="button"
                    className="pp-mini-btn"
                    onClick={() => {
                      setManageOpen(false);
                      app.closePanelHub();
                      window.dispatchEvent(
                        new CustomEvent('polaris:ask', {
                          detail: `请帮我升级优化插件「${activePlugin.name}」（id: ${activePlugin.id}）：`,
                        }),
                      );
                    }}
                  >
                    AI 升级
                  </button>
                  <button
                    type="button"
                    className="pp-mini-btn"
                    onClick={() => void exportPlugin(false)}
                  >
                    导出包
                  </button>
                  <button
                    type="button"
                    className="pp-mini-btn"
                    onClick={() => void exportPlugin(true)}
                  >
                    含数据备份
                  </button>
                  {hasBackup && (
                    <button type="button" className="pp-mini-btn" onClick={() => void rollbackPlugin()}>
                      回退上一版
                    </button>
                  )}
                  <button
                    type="button"
                    className="pp-mini-btn"
                    onClick={() => {
                      app.setPluginEnabled(activePlugin.id, activePlugin.enabled === false);
                      setManageOpen(false);
                    }}
                  >
                    {activePlugin.enabled === false ? '启用插件' : '停用工具'}
                  </button>
                </div>
                <div className="pp-plugin-manage-danger">
                  <span className="pp-small pp-muted">
                    v{activePlugin.version} · {activePlugin.id}
                    {activePlugin.tools?.length ? ` · ${activePlugin.tools.length} 个 AI 工具` : ''}
                  </span>
                  <button type="button" className="pp-mini-btn danger" onClick={() => void uninstallPlugin()}>
                    卸载插件
                  </button>
                </div>
              </div>
            )}

            <div className={`pp-sheet-body pp-panelhub-body${isPluginFill ? ' is-fill' : ''}${fs.fullscreen ? ' is-fs' : ''}`}>
              <PanelContent
                panelId={activePanelId}
                surface="hub"
                reloadKey={reloadSeq}
                fullscreen={fs.fullscreen}
                onSetFullscreen={(on) => (on ? fs.enter() : fs.exit())}
                pluginMode={pluginMode}
                onPluginModeChange={setPluginMode}
                initialData={panelProps ?? undefined}
                onClose={() => (fs.fullscreen ? fs.exit() : app.closePanelHub())}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
