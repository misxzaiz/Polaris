/**
 * 通用工具悬浮工作区：
 * - 支持自由拖拽、右下角缩放、多面板页签、折叠为可移动悬浮球；
 * - 关闭/折叠只隐藏显示层，面板实例保持挂载，避免内置面板与插件 iframe 重载。
 */
import { useEffect, useRef, useState } from 'react';
import {
  CLICK_SLOP,
  EDGE_PAD,
  clampPos,
  nearEdge,
  snapPos,
  type OrbPt,
} from '../core/floating-orbs.ts';
import { BUILTIN_PANELS } from './panels/registry.ts';
import { PanelContent } from './panels/PanelContent.tsx';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { Icon, IconButton } from './ui.tsx';

const ORB_SIZE = 46;
const ORB_TUCK_MS = 2500;
const ORB_TUCK_RATIO = 0.35;
const ORB_POS_KEY = 'polaris-phone.workspace-orb.pos.v1';

function screenBounds(): { left: number; right: number; top: number; bottom: number; width: number; height: number } {
  const rect = typeof document !== 'undefined' ? document.querySelector('.pp-screen')?.getBoundingClientRect() : undefined;
  if (rect && rect.width > 120) return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
  const width = typeof window !== 'undefined' ? window.innerWidth : 390;
  const height = typeof window !== 'undefined' ? window.innerHeight : 844;
  return { left: 0, right: width, top: 0, bottom: height, width, height };
}

function loadOrbPos(vw: number, vh: number): OrbPt {
  const def = clampPos({ x: vw - EDGE_PAD - ORB_SIZE / 2, y: Math.round(vh * 0.68) }, ORB_SIZE, vw, vh);
  try {
    const raw = localStorage.getItem(ORB_POS_KEY);
    if (!raw) return def;
    const pos = JSON.parse(raw) as { x?: unknown; y?: unknown };
    const x = Number(pos.x);
    const y = Number(pos.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return clampPos({ x, y }, ORB_SIZE, vw, vh);
  } catch { /* ignore */ }
  return def;
}

function saveOrbPos(pos: OrbPt): void {
  try { localStorage.setItem(ORB_POS_KEY, JSON.stringify(pos)); } catch { /* ignore */ }
}

function panelTitle(panelId: string, plugins: Array<{ id: string; name: string }>): string {
  if (panelId.startsWith('settings:')) return '设置';
  if (panelId.startsWith('plugin:')) {
    return plugins.find((p) => `plugin:${p.id}` === panelId)?.name ?? '插件面板';
  }
  return BUILTIN_PANELS.find((p) => p.id === panelId)?.shortTitle ?? '工具';
}

export function FloatingWorkspaceHost(): React.JSX.Element | null {
  const state = useStore(app.store, (s) => s.workspacePanel);
  const plugins = useStore(app.store, (s) => s.plugins);
  const isLandscape = window.innerWidth > window.innerHeight;
  const isRightMode = state.mode === 'right' && isLandscape;
  const [fullscreen, setFullscreen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pos, setPos] = useState(() => {
    const b = screenBounds();
    return { x: b.right - 352, y: b.top + 58 };
  });
  const [size, setSize] = useState(() => {
    const b = screenBounds();
    return { w: Math.min(352, b.width - 16), h: Math.min(430, b.height - 176) };
  });
  const [orbPos, setOrbPos] = useState<OrbPt>(() =>
    loadOrbPos(typeof window === 'undefined' ? 390 : window.innerWidth, typeof window === 'undefined' ? 844 : window.innerHeight),
  );
  const [orbTucked, setOrbTucked] = useState(false);

  const posRef = useRef(pos);
  const sizeRef = useRef(size);
  const orbPosRef = useRef(orbPos);
  const dragRef = useRef<{ dx: number; dy: number; w: number; h: number } | null>(null);
  const resizeRef = useRef<{ sx: number; sy: number; sw: number; sh: number; left: number; top: number } | null>(null);
  const orbDragRef = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  const tuckTimerRef = useRef<number | undefined>(undefined);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncOrientation = (): void => {
      const landscape = window.innerWidth > window.innerHeight;
      if (!landscape && app.state.workspacePanel.mode === 'right') {
        app.setWorkspacePanelMode('floating');
      }
    };
    syncOrientation();
    const sync = (): void => {
      const b = screenBounds();
      const nextSize = {
        w: Math.max(220, Math.min(Math.round(b.width - 16), sizeRef.current.w)),
        h: Math.max(200, Math.min(Math.round(b.height - 176), sizeRef.current.h)),
      };
      setSize(nextSize);
      setPos((p) => ({
        x: Math.max(b.left + 8, Math.min(b.right - nextSize.w - 8, p.x)),
        y: Math.max(b.top + 56, Math.min(b.bottom - nextSize.h - 116, p.y)),
      }));
      setOrbPos((p) => clampPos(p, ORB_SIZE, window.innerWidth, window.innerHeight));
    };
    window.addEventListener('resize', sync);
    window.addEventListener('orientationchange', sync);
    window.addEventListener('resize', syncOrientation);
    window.addEventListener('orientationchange', syncOrientation);
    return () => {
      window.removeEventListener('resize', sync);
      window.removeEventListener('orientationchange', sync);
      window.removeEventListener('resize', syncOrientation);
      window.removeEventListener('orientationchange', syncOrientation);
    };
  }, []);

  useEffect(() => {
    window.clearTimeout(tuckTimerRef.current);
    if (typeof window === 'undefined' || !state.open || !state.collapsed || !nearEdge(orbPos, window.innerWidth)) {
      setOrbTucked(false);
      return;
    }
    tuckTimerRef.current = window.setTimeout(() => setOrbTucked(true), ORB_TUCK_MS);
    return () => window.clearTimeout(tuckTimerRef.current);
  }, [state.open, state.collapsed, orbPos]);

  useEffect(() => {
    if (!state.open) setFullscreen(false);
  }, [state.open]);

  if (!state.open || state.tabs.length === 0) return null;

  const onBarDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (fullscreen || isRightMode || (event.target as HTMLElement).closest('button')) return;
    const box = event.currentTarget.parentElement?.getBoundingClientRect();
    dragRef.current = {
      dx: event.clientX - (box?.left ?? posRef.current.x),
      dy: event.clientY - (box?.top ?? posRef.current.y),
      w: box?.width ?? sizeRef.current.w,
      h: box?.height ?? sizeRef.current.h,
    };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    setDragging(true);
  };

  const onBarMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag) return;
    const b = screenBounds();
    const next = {
      x: Math.round(Math.max(b.left + 8, Math.min(b.right - drag.w - 8, event.clientX - drag.dx))),
      y: Math.round(Math.max(b.top + 56, Math.min(b.bottom - drag.h - 116, event.clientY - drag.dy))),
    };
    posRef.current = next;
    setPos(next);
  };

  const onBarUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!dragRef.current) return;
    dragRef.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    setDragging(false);
  };

  const onResizeDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (fullscreen) return;
    const box = event.currentTarget.closest('.pp-workspace-panel')?.getBoundingClientRect();
    resizeRef.current = {
      sx: event.clientX,
      sy: event.clientY,
      sw: box?.width ?? sizeRef.current.w,
      sh: box?.height ?? sizeRef.current.h,
      left: box?.left ?? posRef.current.x,
      top: box?.top ?? posRef.current.y,
    };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    setDragging(true);
  };

  const onResizeMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const resize = resizeRef.current;
    if (!resize) return;
    const b = screenBounds();
    const next = {
      w: Math.round(Math.max(220, Math.min(b.right - resize.left - 8, resize.sw + event.clientX - resize.sx))),
      h: Math.round(Math.max(200, Math.min(b.bottom - resize.top - 116, resize.sh + event.clientY - resize.sy))),
    };
    sizeRef.current = next;
    setSize(next);
  };

  const onResizeUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!resizeRef.current) return;
    resizeRef.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    setDragging(false);
  };

  const onRatioDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!isRightMode) return;
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
  };

  const onRatioMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!isRightMode) return;
    const b = screenBounds();
    app.setWorkspacePanelRatio((b.right - event.clientX) / b.width);
  };

  const onRatioUp = (): void => { /* pointer capture releases automatically */ };

  const onOrbDown = (event: React.PointerEvent<HTMLButtonElement>): void => {
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    window.clearTimeout(tuckTimerRef.current);
    setOrbTucked(false);
    orbDragRef.current = { sx: event.clientX, sy: event.clientY, ox: orbPosRef.current.x, oy: orbPosRef.current.y, moved: false };
  };

  const onOrbMove = (event: React.PointerEvent<HTMLButtonElement>): void => {
    const drag = orbDragRef.current;
    if (!drag) return;
    const dx = event.clientX - drag.sx;
    const dy = event.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) > CLICK_SLOP) drag.moved = true;
    if (!drag.moved) return;
    const next = clampPos({ x: drag.ox + dx, y: drag.oy + dy }, ORB_SIZE, window.innerWidth, window.innerHeight);
    orbPosRef.current = next;
    setOrbPos(next);
  };

  const onOrbUp = (event: React.PointerEvent<HTMLButtonElement>): void => {
    const drag = orbDragRef.current;
    orbDragRef.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    if (!drag) return;
    if (!drag.moved) {
      app.toggleWorkspacePanelCollapsed(false);
      return;
    }
    const snapped = snapPos(orbPosRef.current, ORB_SIZE, window.innerWidth);
    orbPosRef.current = snapped;
    setOrbPos(snapped);
    saveOrbPos(snapped);
  };

  const activeTab = state.tabs.find((t) => t.panelId === state.activeTabId) ?? state.tabs[0];
  const isCollapsed = state.collapsed && !fullscreen;
  const orbOnRight = orbPos.x > window.innerWidth / 2;
  const tuckShift = orbTucked ? (orbOnRight ? ORB_SIZE * ORB_TUCK_RATIO : -ORB_SIZE * ORB_TUCK_RATIO) : 0;
  const bodyHeight = bodyRef.current?.clientHeight ?? 0;

  return (
    <>
      {isCollapsed && (
        <div
          className="pp-fold-orb-wrap"
          style={{
            left: orbPos.x - ORB_SIZE / 2,
            top: orbPos.y - ORB_SIZE / 2,
            transform: tuckShift ? `translateX(${tuckShift}px)` : undefined,
          }}
        >
          <button
            type="button"
            className="pp-fold-orb"
            data-testid="workspace-collapsed-orb"
            aria-label="展开工具工作区"
            onPointerDown={onOrbDown}
            onPointerMove={onOrbMove}
            onPointerUp={onOrbUp}
            onPointerCancel={onOrbUp}
          >
            <Icon name="grid" size={18} />
            {state.tabs.length > 1 && <span className="pp-fold-orb-badge">{state.tabs.length}</span>}
          </button>
        </div>
      )}

      <section
        className={`pp-fpanel pp-workspace-panel${isRightMode ? ' is-right' : ''}${fullscreen ? ' is-full' : ''}${isCollapsed ? ' is-collapsed-keepalive' : ''}${dragging ? ' is-dragging' : ''}`}
        data-testid="floating-workspace-panel"
        style={
          isRightMode
            ? { width: `${Math.round(state.ratio * 100)}%` }
            : fullscreen
              ? undefined
              : { left: pos.x, top: pos.y, width: size.w, height: size.h }
        }
      >
        <div className="pp-fpanel-bar" onPointerDown={onBarDown} onPointerMove={onBarMove} onPointerUp={onBarUp} onPointerCancel={onBarUp}>
          <div className="pp-workspace-tabs" role="tablist" aria-label="工具面板页签">
            {state.tabs.map((tab) => (
              <button
                key={tab.panelId}
                type="button"
                role="tab"
                aria-selected={tab.panelId === activeTab.panelId}
                className={`pp-workspace-tab${tab.panelId === activeTab.panelId ? ' is-active' : ''}`}
                onClick={() => app.setActiveWorkspacePanel(tab.panelId)}
              >
                <span className="pp-ellipsis">{panelTitle(tab.panelId, plugins)}</span>
                <span
                  className="pp-workspace-tab-close"
                  role="button"
                  tabIndex={-1}
                  aria-label={`关闭 ${panelTitle(tab.panelId, plugins)}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    app.closeWorkspacePanelTab(tab.panelId);
                  }}
                >
                  ×
                </span>
              </button>
            ))}
          </div>
          <div className="pp-fpanel-acts">
            {!isRightMode && (
              <button type="button" className="pp-mini-btn" onClick={() => app.toggleWorkspacePanelCollapsed(true)}>
                折叠
              </button>
            )}
            <button
              type="button"
              className="pp-mini-btn"
              onClick={() => app.setWorkspacePanelMode(isRightMode ? 'floating' : 'right')}
              title={isRightMode ? '转为可移动悬浮窗' : '转为固定右侧栏'}
            >
              {isRightMode ? '悬浮' : '右侧栏'}
            </button>
            <button type="button" className={`pp-mini-btn${fullscreen ? ' on' : ''}`} onClick={() => setFullscreen((v) => !v)}>
              {fullscreen ? '退出全屏' : '全屏'}
            </button>
            <IconButton label="关闭工具工作区" onClick={() => app.closeWorkspacePanel()}>
              <Icon name="x" size={15} />
            </IconButton>
          </div>
        </div>

        <div className="pp-workspace-body" ref={bodyRef}>
          {state.tabs.map((tab) => (
            <div
              key={tab.panelId}
              className={`pp-workspace-page${tab.panelId === activeTab.panelId ? ' is-active' : ''}`}
              role="tabpanel"
              aria-hidden={tab.panelId !== activeTab.panelId}
            >
              <PanelContent
                panelId={tab.panelId}
                initialData={tab.initialData}
                surface={isRightMode ? 'hub' : 'dock'}
                height={isRightMode ? bodyHeight || undefined : size.h - 38}
                maxHeight={isRightMode ? undefined : size.h - 38}
              />
            </div>
          ))}
          {!fullscreen && !isCollapsed && (
            <div
              className="pp-webb-resize"
              onPointerDown={onResizeDown}
              onPointerMove={onResizeMove}
              onPointerUp={onResizeUp}
              onPointerCancel={onResizeUp}
            >
              ◢
            </div>
          )}
        </div>
        {isRightMode && (
          <div
            className="pp-workspace-ratio"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整右侧栏宽度"
            onPointerDown={onRatioDown}
            onPointerMove={onRatioMove}
            onPointerUp={onRatioUp}
            onPointerCancel={onRatioUp}
          />
        )}
      </section>
    </>
  );
}

export function ActiveWorkspaceHost(): React.JSX.Element | null {
  const state = useStore(app.store, (s) => s.workspacePanel);
  if (!state.open || state.tabs.length === 0) return null;
  return <FloatingWorkspaceHost />;
}

export function LandscapeWorkspaceHost(): React.JSX.Element | null {
  const state = useStore(app.store, (s) => s.workspacePanel);
  if (!state.open || state.tabs.length === 0) return null;
  return <FloatingWorkspaceHost />;
}
