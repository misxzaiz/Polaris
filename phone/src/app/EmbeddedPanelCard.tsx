/**
 * AI 对话内嵌面板统一卡片（对标 polaris-lite EmbeddedPanel）：
 * - 统一承载全部 13 个内置面板、AI 自建插件面板（plugin:<id>）以及兼容历史 kind='iframe' 卡片；
 * - 单行清爽顶栏：图标/标题 + 折叠/展开（保活不丢状态）+ 刷新 + 零重载 Popover 全屏 + 工作台打开；
 * - 内置 IntersectionObserver 懒挂载，长聊天记录滚出屏幕的历史面板不会同时启动大量 iframe 耗电卡顿。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { PanelContent } from './panels/PanelContent.tsx';
import { BUILTIN_PANELS } from './panels/registry.ts';
import { SandboxedAppFrame } from './SandboxedAppFrame.tsx';
import { useFullscreenLayer } from './useFullscreenLayer.ts';
import type { ToolCardData } from '../core/types.ts';
import { Icon } from './ui.tsx';

export function EmbeddedPanelCard({ card }: { card: ToolCardData }): React.JSX.Element {
  const defaultH = useStore(app.store, (s) => s.settings.ui.defaultCardHeight);
  const plugins = useStore(app.store, (s) => s.plugins);

  const rawPanelId = card.data.panelId ?? (card.data.pluginId ? `plugin:${card.data.pluginId}` : '');
  const src = card.data.src ?? '';
  const pluginId = card.data.pluginId ?? (rawPanelId.startsWith('plugin:') ? rawPanelId.slice('plugin:'.length) : undefined);
  const plugin = useMemo(() => (pluginId ? plugins.find((p) => p.id === pluginId) ?? null : null), [plugins, pluginId]);
  const builtinMeta = useMemo(
    () => (rawPanelId && !rawPanelId.startsWith('plugin:') ? BUILTIN_PANELS.find((b) => b.id === rawPanelId) ?? null : null),
    [rawPanelId],
  );

  const isLegacyIframeOnly = card.kind === 'iframe' && !plugin && !builtinMeta;
  const isPlugin = Boolean(plugin) || isLegacyIframeOnly;
  const maxInlineH = Math.max(460, card.data.height ?? 0);

  const [collapsed, setCollapsed] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [legacyHeight, setLegacyHeight] = useState<number>(Math.min(maxInlineH, card.data.height ?? defaultH));
  const [activated, setActivated] = useState<boolean>(() => Boolean(card.data.eager) || typeof IntersectionObserver === 'undefined');

  useEffect(() => {
    if (card.data.eager && !activated) setActivated(true);
  }, [card.data.eager, activated]);

  const cardRef = useRef<HTMLDivElement>(null);
  const fs = useFullscreenLayer(cardRef, {
    onChange: (on) => {
      if (on) {
        setCollapsed(false);
        setActivated(true);
      }
    },
  });

  // 视口附近再激活 iframe/懒面板，避免历史长会话一次挂载十几个插件
  useEffect(() => {
    if (activated) return;
    const el = cardRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setActivated(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setActivated(true);
          io.disconnect();
        }
      },
      { rootMargin: '360px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [activated]);

  if (isLegacyIframeOnly && !card.data.html && !src.startsWith('/~plugins/')) {
    return <div className="pp-note">仅允许加载同源本地插件视图</div>;
  }

  const displayTitle = card.title || plugin?.name || builtinMeta?.title || rawPanelId || '交互面板';
  const canOpenHub = Boolean(builtinMeta || plugin);
  const hubTargetId = builtinMeta ? builtinMeta.id : plugin ? `plugin:${plugin.id}` : '';

  return (
    <div
      ref={cardRef}
      className={`pp-dyn-card pp-embed-card pp-fs-layer${fs.fullscreen ? ' is-fullscreen' : ''}${collapsed ? ' is-collapsed' : ''}`}
      data-testid={`embed-panel-${rawPanelId || 'iframe'}`}
    >
      {(!fs.fullscreen || !fs.chromeHidden) && (
        <div className={`pp-dyn-card-head pp-row${fs.fullscreen ? ' pp-fs-bar' : ''}`}>
          <span className="pp-row pp-min0 pp-grow" style={{ gap: 6 }}>
            {plugin?.emoji ? (
              <span className="pp-hub-emoji">{plugin.emoji}</span>
            ) : (
              <Icon name={builtinMeta?.icon ?? 'code'} size={14} />
            )}
            <span className="pp-ellipsis">{displayTitle}</span>
          </span>

          <div className="pp-row" style={{ gap: 4 }}>
            {!fs.fullscreen && (
              <button
                type="button"
                className="pp-mini-btn"
                aria-label={collapsed ? '展开面板' : '折叠面板'}
                onClick={() => setCollapsed((v) => !v)}
              >
                {collapsed ? '展开' : '收起'}
              </button>
            )}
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
              aria-label={fs.fullscreen ? '退出全屏' : '全屏'}
              onClick={() => fs.toggle()}
            >
              <Icon name={fs.fullscreen ? 'minimize' : 'maximize'} size={12} />
              {fs.fullscreen ? ' 退出全屏' : ''}
            </button>
            {!fs.fullscreen && (
              <button
                type="button"
                className="pp-mini-btn"
                aria-label="刷新面板"
                onClick={() => {
                  setActivated(true);
                  setCollapsed(false);
                  setReloadSeq((n) => n + 1);
                }}
              >
                <Icon name="refresh" size={12} />
              </button>
            )}
            {!fs.fullscreen && canOpenHub && (
              <button
                type="button"
                className="pp-mini-btn on"
                onClick={() => {
                  const initProps =
                    card.data.initialData && typeof card.data.initialData === 'object' && !Array.isArray(card.data.initialData)
                      ? (card.data.initialData as Record<string, unknown>)
                      : undefined;
                  app.openPanelHub(hubTargetId, initProps);
                }}
              >
                工作台
              </button>
            )}
          </div>
        </div>
      )}

      {fs.fullscreen && fs.chromeHidden && (
        <div className="pp-fs-float-bar">
          <button type="button" className="pp-fs-float-exit" onClick={() => fs.setChromeHidden(false)}>
            顶栏
          </button>
          <button type="button" className="pp-fs-float-exit is-primary" onClick={() => fs.exit()}>
            <Icon name="minimize" size={13} /> 退出全屏
          </button>
        </div>
      )}

      <div
        className={`pp-embed-body${isPlugin ? ' is-plugin' : ' is-builtin'}${fs.fullscreen ? ' is-fs' : ''}`}
        style={collapsed && !fs.fullscreen ? { display: 'none' } : undefined}
      >
        {!activated ? (
          <div className="pp-embed-lazy">
            <span className="pp-muted pp-small">「{displayTitle}」已休眠省电</span>
            <button type="button" className="pp-mini-btn on" onClick={() => setActivated(true)}>
              加载面板
            </button>
          </div>
        ) : isLegacyIframeOnly ? (
          <SandboxedAppFrame
            key={`legacy-${reloadSeq}`}
            title={displayTitle}
            html={card.data.html}
            src={src || undefined}
            pluginId={pluginId}
            initialData={card.data.initialData}
            layoutMode={fs.fullscreen ? 'fill' : 'auto'}
            fullscreen={fs.fullscreen}
            height={fs.fullscreen ? '100%' : legacyHeight}
            minHeight={140}
            maxHeight={maxInlineH}
            className={`pp-plugin-iframe${fs.fullscreen ? ' pp-panel-iframe-fill' : ''}`}
            onResize={(h) => setLegacyHeight(h)}
            onSetFullscreen={(on) => (on ? fs.enter() : fs.exit())}
            onClose={() => fs.exit()}
          />
        ) : (
          <PanelContent
            panelId={rawPanelId}
            surface="inline"
            reloadKey={reloadSeq}
            height={card.data.height ?? defaultH}
            maxHeight={maxInlineH}
            fullscreen={fs.fullscreen}
            onSetFullscreen={(on) => (on ? fs.enter() : fs.exit())}
            initialData={card.data.initialData}
            fallbackHtml={card.data.html}
            onClose={() => fs.exit()}
          />
        )}
      </div>
    </div>
  );
}
