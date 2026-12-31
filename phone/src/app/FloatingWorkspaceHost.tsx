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
import { BrowserPane } from './panels/BrowserPane.tsx';
import { PanelContent } from './panels/PanelContent.tsx';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { useLandscape } from './useLandscape.ts';
import { useOverlay } from './useOverlay.ts';
import { setWorkspacePanelVisible } from './usePanelVisible.ts';
import { Icon, IconButton } from './ui.tsx';

const ORB_SIZE = 46;
const ORB_TUCK_MS = 2500;
const ORB_TUCK_RATIO = 0.35;
const ORB_POS_KEY = 'polaris-phone.workspace-orb.pos.v1';
/** 悬浮窗/悬浮球底部安全余量（导航手势区），替代旧的固定 116px 硬避让 */
const BOTTOM_MARGIN = 12;

/** 可视区域底部（含软键盘收缩后的 visualViewport），代替「innerHeight - 116」式硬编码避让 */
function viewportBottom(): number {
  if (typeof window === 'undefined') return 844;
  return window.visualViewport ? window.visualViewport.offsetTop + window.visualViewport.height : window.innerHeight;
}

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
  if (panelId === 'settings' || panelId.startsWith('settings:')) return '设置';
  if (panelId.startsWith('plugin:')) {
    return plugins.find((p) => `plugin:${p.id}` === panelId)?.name ?? '插件面板';
  }
  return BUILTIN_PANELS.find((p) => p.id === panelId)?.shortTitle ?? '工具';
}

export function FloatingWorkspaceHost(): React.JSX.Element | null {
  const state = useStore(app.store, (s) => s.workspacePanel);
  const plugins = useStore(app.store, (s) => s.plugins);
  // 响应式横竖屏：随 useLandscape 订阅更新，避免渲染期直读 window 导致旋转后陈旧
  const isLandscape = useLandscape();
  const isRightMode = state.mode === 'right' && isLandscape;
  const [menu, setMenu] = useState(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  const ratioPointer = useRef<number | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pos, setPos] = useState(() => {
    const b = screenBounds();
    return { x: b.left + 8, y: b.top + 58 };
  });
  const [size, setSize] = useState(() => {
    const b = screenBounds();
    return { w: Math.min(352, b.width - 16), h: Math.min(430, b.height - 176) };
  });
  const [orbPos, setOrbPos] = useState<OrbPt>(() =>
    loadOrbPos(typeof window === 'undefined' ? 390 : window.innerWidth, typeof window === 'undefined' ? 844 : window.innerHeight),
  );
  const [orbTucked, setOrbTucked] = useState(false);

  // 工作区更多操作菜单纳入统一浮层登记：仅栈顶消费 Esc/返回键，防误关下层（2C）
  const menuOverlay = useOverlay(menu, () => setMenu(false), 'workspace-menu');

  const posRef = useRef(pos);
  const sizeRef = useRef(size);
  // 旋转和键盘只限制当前显示尺寸，不能把临时高度当成用户缩放后的偏好。
  const preferredSize = useRef<{ w: number; h: number } | null>(null);
  const orbPosRef = useRef(orbPos);
  const dragRef = useRef<{ dx: number; dy: number; w: number; h: number } | null>(null);
  const resizeRef = useRef<{ sx: number; sy: number; sw: number; sh: number; left: number; top: number } | null>(null);
  const orbDragRef = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  const tuckTimerRef = useRef<number | undefined>(undefined);
  const suppressOrbClick = useRef(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  orbPosRef.current = orbPos;
  posRef.current = pos;
  sizeRef.current = size;
  useEffect(() => {
    setMenu(false);
    if (!state.open || state.collapsed) setFullscreen(false);
    tabsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [state.activeTabId, state.open, state.collapsed]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let previousWidth = window.innerWidth;
    const sync = (): void => {
      const b = screenBounds();
      const bottom = viewportBottom();
      const preferred = preferredSize.current ?? { w: Math.min(540, b.width * 0.92), h: b.height * 0.68 };
      const nextSize = {
        w: Math.round(Math.min(b.width - 16, Math.max(220, preferred.w))),
        h: Math.round(Math.min(Math.max(144, bottom - b.top - 56), preferred.h)),
      };
      setSize(nextSize);
      setPos((p) => ({
        x: preferredSize.current ? Math.max(b.left + 8, Math.min(b.right - nextSize.w - 8, p.x)) : Math.round(b.left + (b.width - nextSize.w) / 2),
        y: Math.max(b.top + 56, Math.min(bottom - nextSize.h - BOTTOM_MARGIN, p.y)),
      }));
      const width = window.innerWidth, height = window.innerHeight;
      const oldWidth = previousWidth;
      previousWidth = width;
      setOrbPos((p) => clampPos({ x: oldWidth - p.x < ORB_SIZE ? width - ORB_SIZE / 2 - EDGE_PAD : p.x, y: p.y }, ORB_SIZE, width, height));
    };
    sync();
    window.addEventListener('resize', sync);
    window.addEventListener('orientationchange', sync);
    window.visualViewport?.addEventListener('resize', sync);
    return () => {
      window.removeEventListener('resize', sync);
      window.removeEventListener('orientationchange', sync);
      window.visualViewport?.removeEventListener('resize', sync);
    };
  }, []);

  // 旋转对账：竖→横升级为右栏，横→竖退回悬浮（controller 内幂等，已对齐则不写）
  useEffect(() => {
    app.alignWorkspacePanelToOrientation(isLandscape);
  }, [isLandscape]);

  useEffect(() => {
    window.clearTimeout(tuckTimerRef.current);
    if (typeof window === 'undefined' || !state.open || !state.collapsed || !nearEdge(orbPos, window.innerWidth)) {
      setOrbTucked(false);
      return;
    }
    tuckTimerRef.current = window.setTimeout(() => setOrbTucked(true), ORB_TUCK_MS);
    return () => window.clearTimeout(tuckTimerRef.current);
  }, [state.open, state.collapsed, orbPos]);

  // 可见性契约（2E）：收起/隐藏 = 实例保活但不可见，广播给 usePanelVisible 消费方暂停展示轮询
  useEffect(() => {
    setWorkspacePanelVisible(state.open && !state.collapsed);
    return () => setWorkspacePanelVisible(true);
  }, [state.open, state.collapsed]);

  if (!state.tabs.length) return null;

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
    const bottom = viewportBottom();
    const next = {
      x: Math.round(Math.max(b.left + 8, Math.min(b.right - drag.w - 8, event.clientX - drag.dx))),
      y: Math.round(Math.max(b.top + 56, Math.min(bottom - drag.h - BOTTOM_MARGIN, event.clientY - drag.dy))),
    };
    posRef.current = next;
    setPos(next);
  };

  const onBarUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!dragRef.current) return;
    preferredSize.current ??= sizeRef.current;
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
    const bottom = viewportBottom();
    const next = {
      w: Math.round(Math.max(220, Math.min(b.right - resize.left - 8, resize.sw + event.clientX - resize.sx))),
      h: Math.round(Math.max(200, Math.min(bottom - resize.top - BOTTOM_MARGIN, resize.sh + event.clientY - resize.sy))),
    };
    preferredSize.current = next;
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
    ratioPointer.current = event.pointerId;
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
  };

  const onRatioMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!isRightMode || ratioPointer.current !== event.pointerId) return;
    const b = screenBounds();
    app.setWorkspacePanelRatio((b.right - event.clientX) / b.width);
  };

  const onRatioUp = (): void => { ratioPointer.current = null; };

  const onOrbDown = (event: React.PointerEvent<HTMLButtonElement>): void => {
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    // 按下即移出贴边态会改变触控目标，导致 Android 首次轻触丢失。
    suppressOrbClick.current = false;
    orbDragRef.current = { sx: event.clientX, sy: event.clientY, ox: orbPosRef.current.x, oy: orbPosRef.current.y, moved: false };
  };

  const onOrbMove = (event: React.PointerEvent<HTMLButtonElement>): void => {
    const drag = orbDragRef.current;
    if (!drag) return;
    const dx = event.clientX - drag.sx;
    const dy = event.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) > CLICK_SLOP) drag.moved = true;
    if (!drag.moved) return;
    suppressOrbClick.current = true;
    setOrbTucked(false);
    const next = clampPos({ x: drag.ox + dx, y: drag.oy + dy }, ORB_SIZE, window.innerWidth, window.innerHeight);
    orbPosRef.current = next;
    setOrbPos(next);
  };

  const onOrbUp = (event: React.PointerEvent<HTMLButtonElement>): void => {
    const drag = orbDragRef.current;
    orbDragRef.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    if (!drag?.moved) return;
    const snapped = snapPos(orbPosRef.current, ORB_SIZE, window.innerWidth);
    orbPosRef.current = snapped;
    setOrbPos(snapped);
    saveOrbPos(snapped);
  };

  const activeTab = state.tabs.find((t) => t.panelId === state.activeTabId) ?? state.tabs[0];
  const isCollapsed = state.open && state.collapsed;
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
            onClick={(event) => {
              if (!suppressOrbClick.current || event.detail === 0) app.toggleWorkspacePanelCollapsed(false);
            }}
            onPointerDown={onOrbDown}
            onPointerMove={onOrbMove}
            onPointerUp={onOrbUp}
            onPointerCancel={onOrbUp}
          >
            <Icon name={activeTab.panelId === 'browser' ? 'globe' : 'grid'} size={18} />
            {state.tabs.length > 1 && <span className="pp-fold-orb-badge">{state.tabs.length}</span>}
          </button>
        </div>
      )}

      <section
        className={`pp-fpanel pp-workspace-panel${isRightMode && !fullscreen ? ' is-right' : ''}${fullscreen ? ' is-full' : ''}${isCollapsed ? ' is-collapsed-keepalive' : ''}${dragging ? ' is-dragging' : ''}`}
        hidden={!state.open || isCollapsed}
        data-testid="floating-workspace-panel"
        style={
          isRightMode && !fullscreen
            ? { width: `${Math.round(state.ratio * 100)}%` }
            : fullscreen
              ? undefined
              : { left: pos.x, top: pos.y, width: size.w, height: size.h }
        }
      >
        <div className="pp-fpanel-bar" onPointerDown={onBarDown} onPointerMove={onBarMove} onPointerUp={onBarUp} onPointerCancel={onBarUp}>
          {!isRightMode && !fullscreen && <span className="pp-workspace-grip" aria-hidden="true" />}
          <div className="pp-workspace-tabs" ref={tabsRef} role="tablist" aria-label="工具面板页签">
            {state.tabs.map((tab) => (
              <button
                key={tab.panelId} type="button" role="tab"
                aria-selected={tab.panelId === activeTab.panelId}
                className={`pp-workspace-tab${tab.panelId === activeTab.panelId ? ' is-active' : ''}`}
                onClick={() => app.setActiveWorkspacePanel(tab.panelId)}
              >
                {panelTitle(tab.panelId, plugins)}
              </button>
            ))}
          </div>
          <div className="pp-fpanel-acts">
            {fullscreen && <IconButton label="退出全屏" onClick={() => setFullscreen(false)}><Icon name="minimize" size={17} /></IconButton>}
            <IconButton label="工作区更多操作" aria-expanded={menu} onClick={() => setMenu(!menu)}><Icon name="more" size={18} /></IconButton>
            <IconButton label="收起工作区" onClick={() => app.toggleWorkspacePanelCollapsed(true)}><Icon name="down" size={18} /></IconButton>
          </div>
        </div>
        {menu && (
          <div className="pp-workspace-options" onKeyDown={(e) => { if (e.key === 'Escape') menuOverlay.requestClose(); }}>
            <button type="button" onClick={() => { setMenu(false); setFullscreen(!fullscreen); }}>{fullscreen ? '退出全屏' : '全屏显示'}</button>
            {isLandscape && <button type="button" onClick={() => { setMenu(false); setFullscreen(false); app.setWorkspacePanelMode(isRightMode ? 'floating' : 'right'); }}>{isRightMode ? '转为悬浮窗' : '停靠右侧'}</button>}
            <button type="button" onClick={() => { setMenu(false); app.openPanelHub(); }}>添加工具</button>
            <button type="button" onClick={() => { setMenu(false); app.closeWorkspacePanelTab(activeTab.panelId); }}>关闭当前页签</button>
            <button type="button" onClick={() => app.closeWorkspacePanel()}>关闭工具工作区</button>
          </div>
        )}

        <div className="pp-workspace-body" ref={bodyRef}>
          {state.tabs.map((tab) => (
            <div
              key={tab.panelId}
              className={`pp-workspace-page${tab.panelId === 'browser' ? ' is-browser' : ''}${tab.panelId === activeTab.panelId ? ' is-active' : ''}`}
              role="tabpanel"
              aria-hidden={tab.panelId !== activeTab.panelId}
            >
              {tab.panelId === 'browser' ? (
                <BrowserPane active={state.open && !isCollapsed && !menu && tab.panelId === activeTab.panelId} />
              ) : (
                <PanelContent
                  panelId={tab.panelId}
                  initialData={tab.initialData}
                  surface={isRightMode ? 'hub' : 'dock'}
                  visible={state.open && !isCollapsed && tab.panelId === activeTab.panelId}
                  height={isRightMode || fullscreen ? bodyHeight || undefined : size.h - 42}
                  maxHeight={isRightMode || fullscreen ? undefined : size.h - 42}
                />
              )}
            </div>
          ))}
          {!isRightMode && !fullscreen && !isCollapsed && (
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
        {isRightMode && !fullscreen && (
          <div
            className="pp-workspace-ratio"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整右侧栏宽度"
            tabIndex={0}
            aria-valuemin={30} aria-valuemax={70} aria-valuenow={Math.round(state.ratio * 100)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                app.setWorkspacePanelRatio(state.ratio + (e.key === 'ArrowLeft' ? 0.02 : -0.02));
              }
            }}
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
