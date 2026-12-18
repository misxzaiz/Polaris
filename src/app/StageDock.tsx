/**
 * StageDock（v3.4 可调宽悬浮 + 无占位生图边界动效版）：
 * - 悬浮态支持手拖右缘/右下角自由调宽，并在 1图(126px) / 2图(240px) / 宽(310px) 三档轻吸附，持久化至 galleryDock.floatWidth；
 * - 顶栏按实际宽度三档自适配（narrow <=175px / medium <=268px / wide >268px），零按钮挤压、单行不溢出；
 * - 窄宽下「⋯」菜单自动以 220px 防出屏浮层弹出，不把 1 图宽本体撑成细长竖条；
 * - 生图进行中不再在轨道里插入「生图中…」占位方块，原有画面不抖动，改为面板边框柔和流光动效提示，生图完成后直接插入新图。
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import type { StageDockPos } from '../core/settings.ts';
import { HtmlPreviewCard } from './HtmlPreviewCard.tsx';
import { ImageLightbox } from './ImageLightbox.tsx';
import { InteractiveMapCanvas } from './panels/MapTransitPanel.tsx';
import { PluginPanelView } from './PanelHub.tsx';
import { Icon, Spinner } from './ui.tsx';

const POS_OPTIONS: Array<{ pos: StageDockPos; label: string }> = [
  { pos: 'top', label: '顶部' },
  { pos: 'aboveInput', label: '底栏' },
  { pos: 'floating', label: '悬浮' },
  { pos: 'background', label: '背景' },
  { pos: 'hidden', label: '隐藏' },
];

export const FLOAT_WIDTH_PRESETS: Array<{ width: number; label: string }> = [
  { width: 126, label: '1图' },
  { width: 240, label: '2图' },
  { width: 310, label: '宽' },
];

const FLOAT_MIN_W = 126;
const FLOAT_SNAP_DIST = 14;

function snapFloatWidth(raw: number, maxW: number): number {
  const clamped = Math.max(FLOAT_MIN_W, Math.min(maxW, Math.round(raw)));
  for (const p of FLOAT_WIDTH_PRESETS) {
    if (p.width <= maxW && Math.abs(clamped - p.width) <= FLOAT_SNAP_DIST) return p.width;
  }
  return clamped;
}

export function NovelStatusBar(): React.JSX.Element | null {
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const novelState = useStore(app.store, (s) => s.novelState);
  const queued = useStore(app.store, (s) => s.queuedTexts);
  if (!novelState.running && queued.length === 0) return null;
  return (
    <div className="pp-stage-banners">
      {novelState.running && (
        <div className="pp-novel-bar">
          <span className="pp-novel-tag">小说流</span>
          <span className="pp-novel-text">
            已续写 {novelState.done} 段 · {novelState.left === Infinity ? '不限段数' : `剩余 ${novelState.left} 段`}
          </span>
          <button type="button" className="pp-mini-btn danger" onClick={() => app.stopNovel(sessionId)}>
            停止
          </button>
        </div>
      )}
      {queued.length > 0 && (
        <div className="pp-novel-bar">
          <span className="pp-novel-tag">待发 {queued.length}</span>
          <span className="pp-novel-text">{queued[0]}</span>
          <button type="button" className="pp-mini-btn" onClick={() => app.clearQueue(sessionId)}>
            清空
          </button>
        </div>
      )}
    </div>
  );
}

export function StageDock({ zone }: { zone: Exclude<StageDockPos, 'hidden'> }): React.JSX.Element | null {
  const gd = useStore(app.store, (s) => s.settings.galleryDock);
  const dockPanelId = useStore(app.store, (s) => s.settings.ui.dockPanelId);
  const items = useStore(app.store, (s) => s.galleryItems);
  const busy = useStore(app.store, (s) => s.galleryBusy);
  const pending = useStore(app.store, (s) => s.galleryScenePending);
  const lastErr = useStore(app.store, (s) => s.galleryLastErr);
  const nextIn = useStore(app.store, (s) => s.galleryNextIn);
  const artifacts = useStore(app.store, (s) => s.artifacts);
  const plugins = useStore(app.store, (s) => s.plugins);

  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [zoomIdx, setZoomIdx] = useState<number | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [bgIdx, setBgIdx] = useState(-1);
  const [floatPos, setFloatPos] = useState({ x: 12, y: 68 });
  const [draftWidth, setDraftWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const [popoverGeom, setPopoverGeom] = useState<{ left: number; top: number; width: number } | null>(null);

  const dragRef = useRef<{ dx: number; dy: number } | null>(null);
  const resizeRef = useRef<{ startX: number; startW: number; maxW: number } | null>(null);
  const dockElRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);

  const active = gd.position === zone;
  const isGallery = !dockPanelId || dockPanelId === 'gallery';
  const dockApp = dockPanelId.startsWith('app:') ? artifacts.find((a) => a.id === dockPanelId.slice(4)) ?? null : null;
  const dockPlugin = dockPanelId.startsWith('plugin:') ? plugins.find((p) => p.id === dockPanelId.slice(7)) ?? null : null;
  const orderedItems = items.slice().reverse().slice(0, 24);

  const vw = typeof window !== 'undefined' ? window.innerWidth : 390;
  const maxFloatW = Math.max(FLOAT_MIN_W, Math.min(420, vw - 16));
  const rawFloatW = draftWidth ?? gd.floatWidth ?? 240;
  const effectiveFloatW = Math.max(FLOAT_MIN_W, Math.min(maxFloatW, rawFloatW));
  const isFloat = zone === 'floating';
  const density: 'narrow' | 'medium' | 'wide' = !isFloat
    ? 'wide'
    : effectiveFloatW <= 175
      ? 'narrow'
      : effectiveFloatW <= 268
        ? 'medium'
        : 'wide';

  const patchGd = (patch: Partial<typeof gd>): void => {
    app.updateSettings({ galleryDock: { ...gd, ...patch } });
  };

  // 宽度变化后自动把悬浮窗拉回可视视口内（防止拉宽出右界）
  useEffect(() => {
    if (!active || !isFloat) return;
    setFloatPos((p) => {
      const maxX = Math.max(8, window.innerWidth - effectiveFloatW - 8);
      const nx = Math.max(8, Math.min(maxX, p.x));
      return nx === p.x ? p : { ...p, x: nx };
    });
  }, [active, isFloat, effectiveFloatW]);

  // 窄/中悬浮窗展开「⋯」菜单时，用门户浮层防挤压并防出屏
  useEffect(() => {
    if (!moreOpen || !isFloat || density === 'wide') {
      setPopoverGeom(null);
      return;
    }
    const updateGeom = (): void => {
      const el = dockElRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const popW = Math.min(248, window.innerWidth - 16);
      const left = Math.max(8, Math.min(window.innerWidth - popW - 8, r.right - popW));
      const preferBelow = r.top + 42;
      const top = preferBelow + 170 > window.innerHeight ? Math.max(54, r.top - 156) : preferBelow;
      setPopoverGeom({ left, top, width: popW });
    };
    updateGeom();
    window.addEventListener('resize', updateGeom);
    return () => window.removeEventListener('resize', updateGeom);
  }, [moreOpen, isFloat, density, floatPos.x, floatPos.y, effectiveFloatW]);

  useEffect(() => {
    if (!active || !isGallery || !gd.autoSlide || zone === 'background') return;
    const iv = window.setInterval(() => {
      const el = trackRef.current;
      if (!el) return;
      if (el.scrollLeft + el.clientWidth >= el.scrollWidth - 8) el.scrollTo({ left: 0, behavior: 'smooth' });
      else el.scrollBy({ left: el.clientWidth * 0.8, behavior: 'smooth' });
    }, gd.slideMs || 4000);
    return () => window.clearInterval(iv);
  }, [active, isGallery, gd.autoSlide, gd.slideMs, zone]);

  useEffect(() => {
    if (!active || !isGallery || zone !== 'background' || !gd.bgSlideMs || !items.length) {
      setBgIdx(-1);
      return;
    }
    setBgIdx(0);
    const iv = window.setInterval(() => {
      setBgIdx((i) => (items.length ? (i + 1) % items.length : -1));
    }, gd.bgSlideMs);
    return () => window.clearInterval(iv);
  }, [active, isGallery, zone, gd.bgSlideMs, items.length]);

  if (!active) return null;

  if (zone === 'background') {
    if (!isGallery || !items.length) return null;
    const chosen = bgIdx >= 0 && items[bgIdx] ? items[bgIdx] : items[items.length - 1];
    if (!chosen) return null;
    return (
      <div
        className="pp-stage-bg"
        style={{
          backgroundImage: `url(${chosen.dataUrl})`,
          opacity: gd.bgOpacity,
          backgroundPosition: `center ${gd.bgPos}%`,
        }}
        aria-hidden="true"
      />
    );
  }

  const fullTitle = isGallery
    ? busy
      ? `生图中${pending ? ` · 队列 ${pending}` : ''}`
      : gd.run
        ? `画廊 · ${nextIn}s`
        : `画廊 (${items.length})`
    : dockPanelId === 'map'
      ? '地图停靠'
      : dockApp
        ? dockApp.title
        : dockPlugin
          ? dockPlugin.name
          : '停靠面板';

  const compactTitle = isGallery
    ? busy
      ? (pending ? `队列${pending}` : '生图中')
      : gd.run
        ? `${nextIn}s`
        : `画廊(${items.length})`
    : fullTitle;

  const isBusyVisual = isGallery && busy;

  const moreMenuContent = (
    <>
      {isFloat && (
        <div className="pp-dock-more-meta">
          <span className="pp-ellipsis">{fullTitle}</span>
          <span className="pp-muted">{effectiveFloatW}px</span>
        </div>
      )}
      {isGallery && (
        <div className="pp-dock-pos-row">
          <button type="button" className={`pp-mini-btn${gd.run ? ' on' : ''}`} onClick={() => patchGd({ run: !gd.run })}>
            {gd.run ? '暂停自动' : '自动生图'}
          </button>
          <button type="button" className={`pp-mini-btn${gd.mask ? ' on' : ''}`} onClick={() => patchGd({ mask: !gd.mask })}>
            {gd.mask ? '蒙版开' : '蒙版关'}
          </button>
          <button
            type="button"
            className="pp-mini-btn"
            onClick={() => {
              setMoreOpen(false);
              app.openPanelHub('gallery');
            }}
          >
            画廊设置
          </button>
        </div>
      )}
      {isFloat && (
        <div className="pp-dock-pos-row" aria-label="悬浮宽度快捷档">
          {FLOAT_WIDTH_PRESETS.map((preset) => {
            const activePreset = Math.abs(effectiveFloatW - preset.width) <= FLOAT_SNAP_DIST;
            return (
              <button
                key={preset.width}
                type="button"
                className={`pp-mini-btn${activePreset ? ' on' : ''}`}
                onClick={() => {
                  const target = Math.min(maxFloatW, preset.width);
                  setDraftWidth(null);
                  patchGd({ floatWidth: target });
                }}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      )}
      <div className="pp-dock-pos-row">
        {POS_OPTIONS.map((p) => (
          <button
            key={p.pos}
            type="button"
            className={`pp-mini-btn${gd.position === p.pos ? ' on' : ''}`}
            onClick={() => {
              patchGd({ position: p.pos, collapsed: false });
              setMoreOpen(false);
            }}
          >
            {p.label}
          </button>
        ))}
      </div>
    </>
  );

  const runOnce = (): void => {
    void app.galleryRunOnce().then((r) => !r.ok && r.error && app.toast(r.error, 'error'));
  };

  const body = (
    <>
      <div
        className={`pp-dock-head${isFloat ? ' drag' : ''}`}
        onPointerDown={(e) => {
          if (!isFloat || (e.target as HTMLElement).closest('button')) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = { dx: e.clientX - floatPos.x, dy: e.clientY - floatPos.y };
        }}
        onPointerMove={(e) => {
          if (!dragRef.current) return;
          const maxX = Math.max(8, window.innerWidth - effectiveFloatW - 8);
          const maxY = Math.max(54, window.innerHeight - 120);
          const x = Math.max(8, Math.min(maxX, e.clientX - dragRef.current.dx));
          const y = Math.max(54, Math.min(maxY, e.clientY - dragRef.current.dy));
          setFloatPos({ x, y });
        }}
        onPointerUp={() => {
          dragRef.current = null;
        }}
      >
        {density !== 'narrow' && (
          <span className="pp-dock-title-wrap">
            {isBusyVisual && <Spinner size={12} />}
            <span className="pp-dock-title">{density === 'medium' ? compactTitle : fullTitle}</span>
          </span>
        )}
        <div className={`pp-dock-acts${density === 'narrow' ? ' is-narrow' : ''}`}>
          {isGallery && (
            <button
              type="button"
              className={`pp-mini-btn on${density === 'narrow' ? ' pp-dock-btn-compact' : ''}`}
              disabled={busy}
              aria-label={busy ? '正在生图' : '出一张图'}
              onClick={runOnce}
            >
              {density === 'narrow' ? (busy ? <Spinner size={11} /> : '+图') : busy ? '生图中' : density === 'medium' ? '出图' : '出一张'}
            </button>
          )}
          <button
            type="button"
            className={`pp-mini-btn${density !== 'wide' ? ' pp-dock-icon-btn' : ''}`}
            aria-label={gd.collapsed ? '展开画廊' : '收起画廊'}
            onClick={() => patchGd({ collapsed: !gd.collapsed })}
          >
            {density === 'wide' ? (gd.collapsed ? '展开' : '收起') : gd.collapsed ? '▾' : '▴'}
          </button>
          <button
            type="button"
            className={`pp-mini-btn pp-dock-more-btn${moreOpen ? ' on' : ''}`}
            aria-label="画廊更多选项"
            onClick={() => setMoreOpen((v) => !v)}
          >
            <Icon name="more" size={14} />
          </button>
        </div>
      </div>

      {moreOpen && (!isFloat || density === 'wide') && <div className="pp-dock-more-bar">{moreMenuContent}</div>}

      {moreOpen && isFloat && density !== 'wide' && popoverGeom &&
        createPortal(
          <>
            <div className="pp-dock-pop-mask" onClick={() => setMoreOpen(false)} aria-hidden="true" />
            <div
              className="pp-dock-more-bar pp-dock-more-popover"
              style={{ left: popoverGeom.left, top: popoverGeom.top, width: popoverGeom.width }}
            >
              {moreMenuContent}
            </div>
          </>,
          document.body,
        )}

      {!gd.collapsed && (
        <div className="pp-dock-body">
          {dockApp ? (
            <HtmlPreviewCard title={dockApp.title} html={dockApp.html} height={220} appId={dockApp.id} />
          ) : dockPlugin ? (
            <PluginPanelView plugin={dockPlugin} height={220} />
          ) : dockPanelId === 'map' ? (
            <InteractiveMapCanvas height={200} />
          ) : (
            <>
              {lastErr && <div className="pp-muted pp-dock-tip">{lastErr}</div>}
              {items.length === 0 ? (
                <div className="pp-muted pp-dock-tip">
                  {busy ? '正在生成第一张图片…' : '暂无图片，点「⋯ → 画廊设置」配置画图模型后即可直连生图。'}
                </div>
              ) : (
                <div className="pp-dock-track" ref={trackRef}>
                  {orderedItems.map((it, idx) => {
                    const masked = gd.mask && !revealed[it.id];
                    const showZoom = gd.mask && Boolean(revealed[it.id]);
                    return (
                      <div key={it.id} className={`pp-dock-card${masked ? ' is-masked' : ''}`}>
                        <img
                          src={it.dataUrl}
                          alt={it.scene}
                          loading="lazy"
                          onClick={() => {
                            if (gd.mask) setRevealed((r) => ({ ...r, [it.id]: !r[it.id] }));
                            else setZoomIdx(idx);
                          }}
                        />
                        <div className="pp-dock-card-foot">
                          {showZoom && (
                            <button
                              type="button"
                              className="pp-dock-zoom"
                              aria-label="放大查看"
                              onClick={() => setZoomIdx(idx)}
                            >
                              放大
                            </button>
                          )}
                          <span className="pp-dock-cap">{it.scene || '画廊图'}</span>
                          <button
                            type="button"
                            className="pp-dock-x pp-dock-del"
                            aria-label="删除图片"
                            onClick={() => void app.galleryRemoveItem(it.id)}
                          >
                            删
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {isFloat && !gd.collapsed && (
        <div
          className={`pp-dock-resize-handle${resizing ? ' is-active' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调整画廊宽度"
          onPointerDown={(e) => {
            e.stopPropagation();
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              /* ignore */
            }
            const curMax = Math.max(FLOAT_MIN_W, Math.min(420, window.innerWidth - floatPos.x - 8));
            resizeRef.current = { startX: e.clientX, startW: effectiveFloatW, maxW: curMax };
            setResizing(true);
            setDraftWidth(effectiveFloatW);
          }}
          onPointerMove={(e) => {
            if (!resizeRef.current) return;
            const nextW = Math.max(
              FLOAT_MIN_W,
              Math.min(resizeRef.current.maxW, Math.round(resizeRef.current.startW + (e.clientX - resizeRef.current.startX))),
            );
            setDraftWidth(nextW);
          }}
          onPointerUp={(e) => {
            if (!resizeRef.current) return;
            const snapped = snapFloatWidth(resizeRef.current.startW + (e.clientX - resizeRef.current.startX), resizeRef.current.maxW);
            resizeRef.current = null;
            setResizing(false);
            setDraftWidth(null);
            patchGd({ floatWidth: snapped });
          }}
          onPointerCancel={() => {
            resizeRef.current = null;
            setResizing(false);
            setDraftWidth(null);
          }}
        />
      )}

      {zoomIdx !== null && (
        <ImageLightbox
          images={orderedItems.map((it) => ({ id: it.id, url: it.dataUrl, title: it.scene, prompt: it.prompt, model: it.model }))}
          initialIndex={zoomIdx}
          onClose={() => setZoomIdx(null)}
          onDelete={(img) => img.id && void app.galleryRemoveItem(img.id)}
        />
      )}
    </>
  );

  if (isFloat) {
    return (
      <div
        ref={dockElRef}
        className={`pp-dock-float pp-dock-density-${density}${gd.pinned ? ' is-pinned' : ''}${isBusyVisual ? ' is-busy' : ''}${resizing ? ' is-resizing' : ''}`}
        style={{ left: floatPos.x, top: floatPos.y, width: `${effectiveFloatW}px` }}
      >
        {body}
      </div>
    );
  }

  return (
    <div ref={dockElRef} className={`pp-dock pp-dock-${zone}${gd.pinned ? ' is-pinned' : ''}${isBusyVisual ? ' is-busy' : ''}`}>
      {body}
    </div>
  );
}
