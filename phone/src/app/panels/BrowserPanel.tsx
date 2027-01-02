/**
 * 内置轻量浏览器与无黑屏视频播放器（v3.3 类画廊视觉 + 自由缩放 + 横屏自动放大 + 状态锁定）：
 * - 对齐画廊 StageDock 视觉：克制中性边框、12-14px 圆角、置顶左右留白 10px 紧贴应用顶栏正下方、精简 3 钮顶条(折叠/⋯/✕)；
 * - 精准安全边界框：浮窗拖拽与缩放严格锁在 .pp-screen 容器安全区内（上让顶栏 56px、下让输入框 116px、左右留 8px）；
 * - 自由放大缩小：浮窗右下角拖拽缩放宽高 + 置顶底边拖拽调高；
 * - 横屏自动全屏放大：移动端横屏时自动无缝切全屏，竖回自动还原原形态与位置，视频 0 重载。
 */
import { useEffect, useRef, useState } from 'react';
import type { BrowserViewMode } from '../../core/browser.ts';
import {
  CLICK_SLOP,
  EDGE_PAD,
  clampPos,
  nearEdge,
  snapPos,
  type OrbPt,
} from '../../core/floating-orbs.ts';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { Button, Icon, IconButton } from '../ui.tsx';

const WEBB_ORB_SIZE = 46;
const WEBB_ORB_TUCK_MS = 2500;
const WEBB_ORB_TUCK_RATIO = 0.35;
const WEBB_ORB_POS_KEY = 'polaris-phone.webb-orb.pos.v1';

function loadWebbOrbPos(vw: number, vh: number): OrbPt {
  const def = clampPos({ x: vw - EDGE_PAD - WEBB_ORB_SIZE / 2, y: Math.round(vh * 0.52) }, WEBB_ORB_SIZE, vw, vh);
  try {
    const raw = localStorage.getItem(WEBB_ORB_POS_KEY);
    if (!raw) return def;
    const p = JSON.parse(raw) as Partial<OrbPt>;
    if (typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y)) {
      return clampPos({ x: p.x, y: p.y }, WEBB_ORB_SIZE, vw, vh);
    }
  } catch { /* ignore */ }
  return def;
}

function saveWebbOrbPos(p: OrbPt): void {
  try { localStorage.setItem(WEBB_ORB_POS_KEY, JSON.stringify(p)); } catch { /* ignore */ }
}

/** 悬浮窗几何持久化：与悬浮球同款 localStorage 方案，记住用户上次拖出的窗口大小与位置 */
const WEBB_FLOAT_GEO_KEY = 'polaris-phone.webb-float.geo.v1';

function loadWebbFloatGeom(): { x: number; y: number; w: number; h: number } | null {
  try {
    const raw = localStorage.getItem(WEBB_FLOAT_GEO_KEY);
    if (!raw) return null;
    const g = JSON.parse(raw) as { x?: unknown; y?: unknown; w?: unknown; h?: unknown };
    if ([g.x, g.y, g.w, g.h].every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return { x: g.x as number, y: g.y as number, w: g.w as number, h: g.h as number };
    }
  } catch { /* ignore */ }
  return null;
}

function saveWebbFloatGeom(g: { x: number; y: number; w: number; h: number }): void {
  try { localStorage.setItem(WEBB_FLOAT_GEO_KEY, JSON.stringify(g)); } catch { /* ignore */ }
}

/** 悬浮窗默认几何：按「当浏览器用」定——窄屏 92% 宽、高约可用区 62%，首次居中偏上（对齐原生端口径） */
function webbFloatDefaults(): { x: number; y: number; w: number; h: number } {
  const b = getScreenBounds();
  const availH = Math.max(200, b.height - 176);
  const w = Math.round(b.width * (b.width < 430 ? 0.92 : 0.72));
  const h = Math.max(240, Math.round(availH * 0.62));
  const x = Math.round(b.left + Math.max(8, (b.width - w) / 2));
  const y = Math.round(b.top + 56 + Math.max(4, (availH - h) * 0.18));
  return { x, y, w, h };
}

const QUICK_SITES = [
  { label: 'B 站首页', url: 'https://www.bilibili.com', ua: 'desktop' as const },
  { label: 'AI 工程师示例片', bvid: 'BV1C81cz6ERU', title: 'AI 应用开发工程师' },
  { label: '知乎', url: 'https://www.zhihu.com', ua: 'mobile' as const },
  { label: 'GitHub', url: 'https://github.com', ua: 'mobile' as const },
];

/**
 * v4 抽取的网页/视频嵌入渲染单实现：WebBrowserDock 与 BrowserPane 共用，
 * 避免同款 iframe/video 属性（autoplay/fullscreen/encrypted-media/picture-in-picture）两处漂移。
 */
export function BrowserStage(props: { kind: string; url: string; embedUrl?: string; title: string; revisionKey?: string | number }): React.JSX.Element {
  const frameSrc = props.kind === 'bilibili' ? (props.embedUrl || props.url) : props.url;
  if (props.kind === 'video') {
    return <video key={props.revisionKey} className="pp-webb-video" src={props.url} controls autoPlay playsInline />;
  }
  return (
    <iframe
      key={props.revisionKey ?? frameSrc}
      className="pp-webb-iframe"
      src={frameSrc}
      title={props.title || '网页'}
      allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
      allowFullScreen
      referrerPolicy="no-referrer"
    />
  );
}

function getScreenBounds(): { left: number; right: number; top: number; bottom: number; width: number; height: number } {
  const el = typeof document !== 'undefined' ? document.querySelector('.pp-screen') : null;
  const r = el?.getBoundingClientRect();
  if (r && r.width > 120) {
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  }
  const w = typeof window !== 'undefined' ? window.innerWidth : 390;
  const h = typeof window !== 'undefined' ? window.innerHeight : 844;
  return { left: 0, right: w, top: 0, bottom: h, width: w, height: h };
}

/** 同屏轻浏览器与无沙箱视频播控容器（对齐画廊视觉，支持自由缩放与横屏自动全屏） */
export function WebBrowserDock(): React.JSX.Element | null {
  const wb = useStore(app.store, (s) => s.webBrowser);
  // v4 轻整合：Android 原生引擎自带完整顶条/moreBar/折叠球 UI，H5 外壳在此模式下是纯重复——早返回不渲染。
  // PWA/浏览器环境（无 browser.open 桥）仍走本组件的 iframe/video 四形态，行为不变。
  const nativeEngine = app.supports('browser.open');
  const [moreOpen, setMoreOpen] = useState(false);
  const [pos, setPos] = useState<{ x: number; y: number }>(() => {
    const g = loadWebbFloatGeom() ?? webbFloatDefaults();
    return { x: g.x, y: g.y };
  });
  const [size, setSize] = useState<{ w: number; h: number }>(() => {
    const g = loadWebbFloatGeom() ?? webbFloatDefaults();
    return { w: g.w, h: g.h };
  });
  const [topH, setTopH] = useState<number>(0);
  const [dragging, setDragging] = useState(false);
  const [orbPos, setOrbPos] = useState<OrbPt>(() =>
    loadWebbOrbPos(typeof window !== 'undefined' ? window.innerWidth : 390, typeof window !== 'undefined' ? window.innerHeight : 844),
  );
  const [orbTucked, setOrbTucked] = useState(false);
  const [orbMenuOpen, setOrbMenuOpen] = useState(false);

  const posRef = useRef(pos);
  posRef.current = pos;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const orbPosRef = useRef(orbPos);
  orbPosRef.current = orbPos;
  const orbDragRef = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean; longPressed: boolean } | null>(null);
  const orbLongTimerRef = useRef<number | undefined>(undefined);
  const orbTuckTimerRef = useRef<number | undefined>(undefined);
  const modeBeforeLandRef = useRef<BrowserViewMode | null>(null);
  const dragRef = useRef<{ dx: number; dy: number; w: number; h: number } | null>(null);
  const resizeRef = useRef<{ sx: number; sy: number; sw: number; sh: number; left: number; top: number } | null>(null);
  const splitRef = useRef<{ sy: number; sh: number } | null>(null);

  // 视口缩放与横屏自动放大/竖回还原
  useEffect(() => {
    const syncViewport = (): void => {
      const b = getScreenBounds();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const mobileLand = vw > vh && vh <= 560;
      const cur = app.state.webBrowser;
      if (cur.visible && !cur.workspace) {
        if (mobileLand && (cur.mode === 'floating' || cur.mode === 'top')) {
          modeBeforeLandRef.current = cur.mode;
          app.setWebBrowserMode('full');
        } else if (!mobileLand && modeBeforeLandRef.current && cur.mode === 'full') {
          const restore = modeBeforeLandRef.current;
          modeBeforeLandRef.current = null;
          app.setWebBrowserMode(restore);
        }
      }
      // 重夹取浮窗安全区
      const w = Math.max(180, Math.min(Math.round(b.width - 16), sizeRef.current.w));
      const h = Math.max(132, Math.min(Math.round(b.height - 176), sizeRef.current.h));
      const minX = Math.round(b.left + 8);
      const maxX = Math.max(minX, Math.round(b.right - w - 8));
      const minY = Math.round(b.top + 56);
      const maxY = Math.max(minY, Math.round(b.bottom - h - 116));
      const nx = Math.max(minX, Math.min(maxX, posRef.current.x));
      const ny = Math.max(minY, Math.min(maxY, posRef.current.y));
      setSize({ w, h });
      setPos({ x: nx, y: ny });
      setOrbPos((p) => clampPos(p, WEBB_ORB_SIZE, vw, vh));
    };
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', syncViewport);
    return () => {
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', syncViewport);
    };
  }, []);

  useEffect(() => {
    window.clearTimeout(orbTuckTimerRef.current);
    if (!wb.visible || wb.mode !== 'collapsed' || orbMenuOpen || !nearEdge(orbPos, window.innerWidth)) {
      setOrbTucked(false);
      return;
    }
    orbTuckTimerRef.current = window.setTimeout(() => setOrbTucked(true), WEBB_ORB_TUCK_MS);
    return () => window.clearTimeout(orbTuckTimerRef.current);
  }, [wb.visible, wb.mode, orbMenuOpen, orbPos]);

  if (nativeEngine || wb.workspace || !wb.visible || !wb.url) return null;

  const isFloating = wb.mode === 'floating';
  const isFull = wb.mode === 'full';
  const isCollapsed = wb.mode === 'collapsed';
  const isTop = wb.mode === 'top';

  const onBarPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!isFloating || (e.target as HTMLElement).closest('button, a')) return;
    e.preventDefault();
    const barEl = e.currentTarget;
    const dockEl = barEl.parentElement;
    const box = dockEl?.getBoundingClientRect();
    const curX = box ? box.left : posRef.current.x;
    const curY = box ? box.top : posRef.current.y;
    dragRef.current = {
      dx: e.clientX - curX,
      dy: e.clientY - curY,
      w: box ? box.width : sizeRef.current.w,
      h: box ? box.height : sizeRef.current.h,
    };
    try { barEl.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    dockEl?.classList.add('is-dragging');
    setDragging(true);
  };

  const onBarPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    const b = getScreenBounds();
    const minX = Math.round(b.left + 8);
    const maxX = Math.max(minX, Math.round(b.right - d.w - 8));
    const minY = Math.round(b.top + 56);
    const maxY = Math.max(minY, Math.round(b.bottom - d.h - 116));
    const next = {
      x: Math.round(Math.max(minX, Math.min(maxX, e.clientX - d.dx))),
      y: Math.round(Math.max(minY, Math.min(maxY, e.clientY - d.dy))),
    };
    posRef.current = next;
    setPos(next);
  };

  const onBarPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!dragRef.current) return;
    dragRef.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    e.currentTarget.parentElement?.classList.remove('is-dragging');
    setDragging(false);
    saveWebbFloatGeom({ x: posRef.current.x, y: posRef.current.y, w: sizeRef.current.w, h: sizeRef.current.h });
  };

  const onResizeDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!isFloating) return;
    e.preventDefault();
    e.stopPropagation();
    const dockEl = e.currentTarget.closest('.pp-webb') as HTMLElement | null;
    const box = dockEl?.getBoundingClientRect();
    resizeRef.current = {
      sx: e.clientX,
      sy: e.clientY,
      sw: box ? box.width : sizeRef.current.w,
      sh: box ? box.height : sizeRef.current.h,
      left: box ? box.left : posRef.current.x,
      top: box ? box.top : posRef.current.y,
    };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    dockEl?.classList.add('is-dragging');
    setDragging(true);
  };

  const onResizeMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const r = resizeRef.current;
    if (!r) return;
    const b = getScreenBounds();
    const maxW = Math.max(190, Math.round(b.right - r.left - 8));
    const maxH = Math.max(140, Math.round(b.bottom - r.top - 116));
    const next = {
      w: Math.round(Math.max(180, Math.min(maxW, r.sw + (e.clientX - r.sx)))),
      h: Math.round(Math.max(132, Math.min(maxH, r.sh + (e.clientY - r.sy)))),
    };
    sizeRef.current = next;
    setSize(next);
  };

  const onResizeUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!resizeRef.current) return;
    resizeRef.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    e.currentTarget.closest('.pp-webb')?.classList.remove('is-dragging');
    setDragging(false);
    saveWebbFloatGeom({ x: posRef.current.x, y: posRef.current.y, w: sizeRef.current.w, h: sizeRef.current.h });
  };

  const onSplitDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!isTop) return;
    e.preventDefault();
    const dockEl = e.currentTarget.closest('.pp-webb') as HTMLElement | null;
    const box = dockEl?.getBoundingClientRect();
    splitRef.current = { sy: e.clientY, sh: box ? box.height : 240 };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    dockEl?.classList.add('is-dragging');
    setDragging(true);
  };

  const onSplitMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const s = splitRef.current;
    if (!s) return;
    const b = getScreenBounds();
    const maxH = Math.max(180, Math.round((b.height - 170) * 0.75));
    setTopH(Math.round(Math.max(150, Math.min(maxH, s.sh + (e.clientY - s.sy)))));
  };

  const onSplitUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!splitRef.current) return;
    splitRef.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    e.currentTarget.closest('.pp-webb')?.classList.remove('is-dragging');
    setDragging(false);
  };

  const onOrbDown = (e: React.PointerEvent<HTMLButtonElement>): void => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.stopPropagation();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    window.clearTimeout(orbTuckTimerRef.current);
    window.clearTimeout(orbLongTimerRef.current);
    setOrbTucked(false);
    orbDragRef.current = { sx: e.clientX, sy: e.clientY, ox: orbPosRef.current.x, oy: orbPosRef.current.y, moved: false, longPressed: false };
    orbLongTimerRef.current = window.setTimeout(() => {
      const d = orbDragRef.current;
      if (!d || d.moved) return;
      d.longPressed = true;
      setOrbMenuOpen(true);
    }, 500);
  };

  const onOrbMove = (e: React.PointerEvent<HTMLButtonElement>): void => {
    const d = orbDragRef.current;
    if (!d) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) > CLICK_SLOP) {
      d.moved = true;
      window.clearTimeout(orbLongTimerRef.current);
      setOrbMenuOpen(false);
    }
    if (d.moved) {
      const next = clampPos({ x: d.ox + dx, y: d.oy + dy }, WEBB_ORB_SIZE, window.innerWidth, window.innerHeight);
      orbPosRef.current = next;
      setOrbPos(next);
    }
  };

  const onOrbUp = (e: React.PointerEvent<HTMLButtonElement>): void => {
    window.clearTimeout(orbLongTimerRef.current);
    const d = orbDragRef.current;
    orbDragRef.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    if (!d) return;
    if (!d.moved && !d.longPressed) {
      setOrbMenuOpen(false);
      app.setWebBrowserMode(wb.preferredMode);
      return;
    }
    if (d.moved) {
      const snapped = snapPos(orbPosRef.current, WEBB_ORB_SIZE, window.innerWidth);
      orbPosRef.current = snapped;
      setOrbPos(snapped);
      saveWebbOrbPos(snapped);
    }
  };

  const orbOnRight = orbPos.x > (typeof window !== 'undefined' ? window.innerWidth : 390) / 2;
  const orbTuckShift = orbTucked ? (orbOnRight ? Math.round(WEBB_ORB_SIZE * WEBB_ORB_TUCK_RATIO) : -Math.round(WEBB_ORB_SIZE * WEBB_ORB_TUCK_RATIO)) : 0;

  const floatingStyle = isFloating
    ? { left: pos.x, top: pos.y, width: size.w, height: size.h + (moreOpen ? 36 : 0) }
    : isTop && topH > 0
      ? { height: topH }
      : undefined;

  return (
    <>
      {isCollapsed && (
        <div
          className="pp-fold-orb-wrap"
          style={{
            left: orbPos.x - WEBB_ORB_SIZE / 2,
            top: orbPos.y - WEBB_ORB_SIZE / 2,
            transform: orbTuckShift ? `translateX(${orbTuckShift}px)` : undefined,
          }}
        >
          <button
            type="button"
            className={`pp-fold-orb is-browser${orbTucked ? ' is-tucked' : ''}`}
            data-testid="webb-collapsed-orb"
            title={`${wb.title || wb.url}（点开轻浏览器 / 长按菜单）`}
            aria-label="展开轻浏览器"
            onPointerDown={onOrbDown}
            onPointerMove={onOrbMove}
            onPointerUp={onOrbUp}
            onPointerCancel={onOrbUp}
            onContextMenu={(e) => {
              e.preventDefault();
              setOrbMenuOpen((v) => !v);
            }}
          >
            <Icon name="globe" size={18} />
          </button>
          {orbMenuOpen && (
            <div className={`pp-fold-orb-menu${orbOnRight ? ' is-left' : ' is-right'}`} data-testid="webb-orb-menu">
              <button type="button" className="pp-mini-btn on" onClick={() => { setOrbMenuOpen(false); app.setWebBrowserMode(wb.preferredMode); }}>
                展开
              </button>
              <button type="button" className="pp-mini-btn" onClick={() => { setOrbMenuOpen(false); app.setWebBrowserMode('floating'); }}>
                悬浮窗
              </button>
              <button type="button" className="pp-mini-btn" onClick={() => { setOrbMenuOpen(false); app.setWebBrowserMode('top'); }}>
                置顶
              </button>
              <button type="button" className="pp-mini-btn danger" onClick={() => { setOrbMenuOpen(false); app.closeWebBrowser(); }}>
                关闭
              </button>
            </div>
          )}
        </div>
      )}
    <section
      className={`pp-webb is-${wb.mode}${dragging ? ' is-dragging' : ''}`}
      data-testid="web-browser-dock"
      style={floatingStyle}
    >
      {/* 对齐画廊 StageDock 精简 3 钮顶条：左宽标题可抓 | 右 折叠 / ⋯ / ✕ */}
      <div
        className={`pp-webb-bar${isFloating ? ' is-drag' : ''}`}
        onPointerDown={onBarPointerDown}
        onPointerMove={onBarPointerMove}
        onPointerUp={onBarPointerUp}
        onPointerCancel={onBarPointerUp}
      >
        <span className="pp-webb-title pp-ellipsis" title={wb.title || wb.url}>
          <Icon name="globe" size={13} />
          <span className="pp-ellipsis">{wb.title || wb.url}</span>
        </span>
        <div className="pp-webb-acts">
          <button
            type="button"
            className="pp-mini-btn"
            data-testid="webb-fold-toggle"
            onClick={() => {
              setMoreOpen(false);
              app.setWebBrowserMode(isCollapsed ? wb.preferredMode : 'collapsed');
            }}
          >
            {isCollapsed ? '展开' : '折叠'}
          </button>
          <button
            type="button"
            className={`pp-mini-btn${moreOpen ? ' on' : ''}`}
            aria-label="轻浏览器更多选项"
            data-testid="webb-more-toggle"
            onClick={() => setMoreOpen((v) => !v)}
          >
            <Icon name="more" size={14} />
          </button>
          <IconButton label="关闭轻浏览器" onClick={() => { setMoreOpen(false); app.closeWebBrowser(); }}>
            <Icon name="x" size={15} />
          </IconButton>
        </div>
      </div>

      {moreOpen && (
        <div className="pp-webb-more" data-testid="webb-more-bar">
          <button
            type="button"
            className={`pp-mini-btn${isFloating ? ' on' : ''}`}
            data-testid="webb-dock-toggle"
            onClick={() => {
              setMoreOpen(false);
              app.setWebBrowserMode(isFloating ? 'top' : 'floating');
            }}
          >
            {isFloating ? '切置顶' : '切悬浮'}
          </button>
          <button
            type="button"
            className={`pp-mini-btn${isFull ? ' on' : ''}`}
            data-testid="webb-full-toggle"
            onClick={() => {
              setMoreOpen(false);
              app.setWebBrowserMode(isFull ? wb.preferredMode : 'full');
            }}
          >
            {isFull ? '退全屏' : '全屏'}
          </button>
          <button
            type="button"
            className="pp-mini-btn"
            data-testid="webb-translate-page"
            onClick={() => {
              setMoreOpen(false);
              if (app.supports('browser.translate')) {
                void app.translateActiveBrowserPage().catch((e) => app.toast(app.errorText(e), 'error'));
              } else {
                app.openPanelHub('translate', { url: wb.url, autoRun: true });
              }
            }}
          >
            译页
          </button>
          <a
            className="pp-mini-btn"
            href={wb.bvid ? `https://www.bilibili.com/video/${wb.bvid}` : wb.url}
            target="_blank"
            rel="noreferrer"
          >
            原站打开
          </a>
        </div>
      )}

      {/* 折叠态仅用 CSS 压缩高度不卸载节点，确保音频不断流且切回展开不重载视频 */}
      <div className="pp-webb-stage">
        <BrowserStage kind={wb.kind} url={wb.url} embedUrl={wb.embedUrl} title={wb.title || '轻浏览器'} />
        {isFloating && (
          <div
            className="pp-webb-resize"
            data-testid="webb-resize-corner"
            title="拖动自由缩放大小"
            onPointerDown={onResizeDown}
            onPointerMove={onResizeMove}
            onPointerUp={onResizeUp}
            onPointerCancel={onResizeUp}
          >
            ◢
          </div>
        )}
      </div>

      {isTop && (
        <div
          className="pp-webb-splitter"
          data-testid="webb-top-splitter"
          title="拖动调节高度"
          onPointerDown={onSplitDown}
          onPointerMove={onSplitMove}
          onPointerUp={onSplitUp}
          onPointerCancel={onSplitUp}
          onDoubleClick={() => setTopH(0)}
        >
          <span className="pp-studio-grip" />
        </div>
      )}
    </section>
    </>
  );
}

interface BiliSearchItem {
  bvid: string;
  title: string;
  author: string;
  pic: string;
  play?: number;
  duration?: string;
}

export function BrowserPanel({ embedded = false, onOpened }: { embedded?: boolean; onOpened?: () => void } = {}): React.JSX.Element {
  const wb = useStore(app.store, (s) => s.webBrowser);
  const nativeSupported = app.supports('browser.open');

  const [input, setInput] = useState('');
  const [kw, setKw] = useState('');
  const [openMode, setOpenMode] = useState<BrowserViewMode>(wb.preferredMode || 'floating');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<BiliSearchItem[]>([]);
  // v4：B 站搜索历史（持久化在 pluginKv 'browser' ns，与 MapTransitPanel 同款 UI 模式）
  const [searchHist, setSearchHist] = useState<string[]>([]);
  const wbVisible = wb.visible && !!wb.url;

  useEffect(() => {
    void app.getBiliSearchHistory().then(setSearchHist).catch(() => {});
  }, []);

  const go = async (opts: { url?: string; bvid?: string; title?: string; ua?: 'mobile' | 'desktop'; mode?: BrowserViewMode }): Promise<void> => {
    try {
      await app.openBrowser({ ...opts, workspace: embedded, mode: opts.mode ?? openMode, forceMode: !wbVisible });
      if (embedded) onOpened?.();
      else app.closePanelHub();
    } catch (e) {
      app.toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  const searchBili = async (q0?: string): Promise<void> => {
    const q = (q0 ?? kw).trim();
    if (!q) return;
    setKw(q);
    setSearching(true);
    try {
      // 命中即记入持久化搜索历史（失败不影响搜索）
      void app.recordBiliSearchTerm(q).then(() =>
        app.getBiliSearchHistory().then(setSearchHist).catch(() => {}),
      ).catch(() => {});
      const resp = await app.relay({
        url: `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(q)}&page=1`,
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
          Referer: 'https://www.bilibili.com/',
        },
        timeoutMs: 12_000,
      });
      const json = (await resp.json().catch(() => null)) as { data?: { result?: BiliSearchItem[] } } | null;
      const list = (json?.data?.result ?? []).filter((x) => !!x.bvid).slice(0, 10);
      setResults(list);
      if (!list.length) app.toast('未搜到结果或被风控限流，可直接粘贴 BV 号播放', 'info');
    } catch (e) {
      app.toast(`搜索失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className="pp-stack" data-testid="browser-panel">
      {!embedded && <>
      <div className="pp-note pp-small">
        {nativeSupported
          ? 'Android 原生轻浏览器就绪：默认悬浮画中画（支持自由缩放、置顶、横屏自动全屏与折叠态 AI 后台操控，绝不压下应用顶栏）。'
          : '网页无沙箱轻播器就绪：默认悬浮画中画，支持自由缩放、置顶调高、横屏自动放大与折叠听音。'}
      </div>

      {/* 默认打开形态切换 */}
      <div className="pp-card pp-row pp-wrap-row">
        <span className="pp-small pp-muted">默认形态</span>
        {([
          ['floating', '悬浮(默认)'],
          ['top', '置顶'],
          ['full', '全屏'],
          ['collapsed', '折叠后台'],
        ] as Array<[BrowserViewMode, string]>).map(([m, lbl]) => (
          <button
            key={m}
            type="button"
            className={`pp-mini-btn${openMode === m ? ' on' : ''}`}
            onClick={() => setOpenMode(m)}
          >
            {lbl}
          </button>
        ))}
      </div>

      </>}
      {/* 网址 / BV号直达 */}
      <div className="pp-card pp-stack">
        {!embedded && <>
        <div className="pp-card-title">打开网页或直接播放视频</div>
        <div className="pp-row">
          <input
            className="pp-input pp-grow"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && input.trim()) void go({ url: input.trim() });
            }}
            placeholder="输入网址、mp4/m3u8 或 B 站 BV 号…"
            data-testid="browser-url-input"
          />
          <Button small variant="primary" disabled={!input.trim()} onClick={() => void go({ url: input.trim() })}>
            打开
          </Button>
        </div>
        </>}
        <div className="pp-row pp-wrap-row">
          {QUICK_SITES.map((s) => (
            <button
              key={s.label}
              type="button"
              className="pp-mini-btn"
              onClick={() => void go({ url: s.url, bvid: s.bvid, title: s.title, ua: s.ua })}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>

      {/* 低频搜索默认收起，首屏把空间让给地址与历史。 */}
      <details className="pp-card" open={!embedded}>
        <summary className="pp-card-title">B 站视频搜索</summary>
        <div className="pp-stack">
        <div className="pp-row">
          <input
            className="pp-input pp-grow"
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void searchBili();
            }}
            placeholder="搜想看的视频（如 量子力学 / AI教程）…"
          />
          <Button small variant="soft" disabled={!kw.trim() || searching} onClick={() => void searchBili()}>
            {searching ? '搜索中…' : '搜索'}
          </Button>
        </div>
        {results.length > 0 && (
          <div className="pp-stack">
            {results.map((v) => {
              const cleanTitle = v.title.replace(/<[^>]+>/g, '');
              return (
                <button
                  key={v.bvid}
                  type="button"
                  className="pp-card pp-row pp-bili-item"
                  onClick={() => void go({ bvid: v.bvid, title: cleanTitle })}
                >
                  <div className="pp-grow" style={{ textAlign: 'left', minWidth: 0 }}>
                    <div className="pp-small pp-ellipsis"><strong>{cleanTitle}</strong></div>
                    <div className="pp-muted pp-small">{v.author} · {v.bvid}{v.duration ? ` · ${v.duration}` : ''}</div>
                  </div>
                  <span className="pp-mini-btn on">播放</span>
                </button>
              );
            })}
          </div>
        )}
        {searchHist.length > 0 && (
          <div className="pp-row pp-wrap-row">
            <span className="pp-small pp-muted pp-grow" style={{ alignSelf: 'center' }}>搜索历史</span>
            <button
              type="button"
              className="pp-mini-btn"
              onClick={() => {
                setSearchHist([]);
                void app.clearBiliSearchHistory().catch(() => {});
              }}
            >
              清空
            </button>
            {searchHist.slice(0, 8).map((h) => (
              <button
                key={h}
                type="button"
                className="pp-mini-btn"
                onClick={() => void searchBili(h)}
              >
                {h}
              </button>
            ))}
          </div>
        )}
      </div>

      </details>
      {/* 播放与浏览历史 */}
      {wb.history.length > 0 && (
        <div className="pp-card pp-stack">
          <div className="pp-row">
            <div className="pp-card-title pp-grow">最近打开</div>
            <button
              type="button"
              className="pp-mini-btn"
              onClick={() => void app.clearBrowserHistory()}
            >
              清空
            </button>
          </div>
          {wb.history.slice(0, 8).map((h) => (
            <div key={h.url} className="pp-row pp-pc-rowitem">
              <div className="pp-grow pp-ellipsis pp-small">{h.title}</div>
              <button
                type="button"
                className="pp-mini-btn on"
                onClick={() => void go({ url: h.url, bvid: h.bvid, title: h.title })}
              >
                打开
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
