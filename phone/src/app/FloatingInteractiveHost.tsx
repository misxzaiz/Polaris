/**
 * 默认悬浮交互面板宿主（FloatingInteractiveHost）：
 * - 默认以自由拖拽/缩放悬浮浮窗弹出，不挤压聊天流阅读区；
 * - 折叠为 46px 圆形贴边悬浮球（零占行！保活 iframe 不卸载，压测/排查/粒子流/对戏进度 100% 持续存活）；
 * - 复用 core/floating-orbs.ts 物理吸附引擎，默认右缘 y=36%（与轻浏览器 52%、语音球 68% 精准错开）；
 * - 完整承载演播室能力（主题包抽屉、15 套模板与 4 大仿真、双向遥测徽标），并支持一键无损切进演播室或全屏。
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
import { BUILTIN_SIM_TEMPLATES } from '../core/study-presets.ts';
import { ALL_BUILTIN_TEMPLATES } from '../core/panel-templates.ts';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { useOverlay } from './useOverlay.ts';
import { SandboxedAppFrame } from './SandboxedAppFrame.tsx';
import { StudyPacksView } from './StudyPacksView.tsx';
import { Icon, IconButton, Sheet } from './ui.tsx';

const FP_ORB_SIZE = 46;
const FP_ORB_TUCK_MS = 2500;
const FP_ORB_TUCK_RATIO = 0.35;
const FP_ORB_POS_KEY = 'polaris-phone.fpanel-orb.pos.v1';
/** 底部安全余量（导航手势区），与 FloatingWorkspaceHost 共用同一避让约定，替代 116px 硬编码 */
const FP_BOTTOM_MARGIN = 12;

/** 可视区域底部（软键盘弹出时随 visualViewport 收缩），统一两宿主的避让区域（2E） */
function viewportBottom(): number {
  if (typeof window === 'undefined') return 844;
  return window.visualViewport ? window.visualViewport.offsetTop + window.visualViewport.height : window.innerHeight;
}

function getScreenBounds(): { left: number; right: number; top: number; bottom: number; width: number; height: number } {
  const el = typeof document !== 'undefined' ? document.querySelector('.pp-workspace-main') : null;
  const r = el?.getBoundingClientRect();
  if (r && r.width > 120) {
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  }
  const w = typeof window !== 'undefined' ? window.innerWidth : 390;
  const h = typeof window !== 'undefined' ? window.innerHeight : 844;
  return { left: 0, right: w, top: 0, bottom: h, width: w, height: h };
}

function loadOrbPos(vw: number, vh: number): OrbPt {
  // 右缘 y=36%（与轻浏览器 52%、语音球 68% 错位防撞）
  const def = clampPos({ x: vw - EDGE_PAD - FP_ORB_SIZE / 2, y: Math.round(vh * 0.36) }, FP_ORB_SIZE, vw, vh);
  try {
    const raw = localStorage.getItem(FP_ORB_POS_KEY);
    if (!raw) return def;
    const p = JSON.parse(raw) as Partial<OrbPt>;
    if (typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y)) {
      return clampPos({ x: p.x, y: p.y }, FP_ORB_SIZE, vw, vh);
    }
  } catch { /* ignore */ }
  return def;
}

function saveOrbPos(p: OrbPt): void {
  try { localStorage.setItem(FP_ORB_POS_KEY, JSON.stringify(p)); } catch { /* ignore */ }
}

export function FloatingInteractiveHost(): React.JSX.Element | null {
  const fp = useStore(app.store, (s) => s.floatingPanel);
  const [fullscreen, setFullscreen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [packsOpen, setPacksOpen] = useState(false);
  const [tplOpen, setTplOpen] = useState(false);
  const [dragging, setDragging] = useState(false);

  const [size, setSize] = useState<{ w: number; h: number }>(() => {
    const b = getScreenBounds();
    return {
      w: Math.min(352, Math.max(240, Math.round(b.width - 20))),
      h: Math.min(410, Math.max(250, Math.round(b.height * 0.46))),
    };
  });
  const [pos, setPos] = useState<{ x: number; y: number }>(() => {
    const b = getScreenBounds();
    const w = Math.min(352, Math.max(240, Math.round(b.width - 20)));
    return { x: Math.round(b.left + Math.max(8, (b.width - w) / 2)), y: Math.round(b.top + 60) };
  });
  const [orbPos, setOrbPos] = useState<OrbPt>(() =>
    loadOrbPos(typeof window !== 'undefined' ? window.innerWidth : 390, typeof window !== 'undefined' ? window.innerHeight : 844),
  );
  const [orbTucked, setOrbTucked] = useState(false);
  const [orbMenuOpen, setOrbMenuOpen] = useState(false);

  // 折叠球长按菜单纳入统一浮层登记（2C/2E）：仅栈顶消费 Esc/返回键
  const orbMenuOverlay = useOverlay(orbMenuOpen, () => setOrbMenuOpen(false), 'popover');

  const posRef = useRef(pos);
  posRef.current = pos;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const orbPosRef = useRef(orbPos);
  orbPosRef.current = orbPos;
  const dragRef = useRef<{ dx: number; dy: number; w: number; h: number } | null>(null);
  const resizeRef = useRef<{ sx: number; sy: number; sw: number; sh: number; left: number; top: number } | null>(null);
  const orbDragRef = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean; longPressed: boolean } | null>(null);
  const orbLongTimerRef = useRef<number | undefined>(undefined);
  const orbTuckTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    const onResize = (): void => {
      const b = getScreenBounds();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const bottom = viewportBottom();
      const w = Math.max(220, Math.min(Math.round(b.width - 16), sizeRef.current.w));
      const h = Math.max(200, Math.min(Math.round(bottom - b.top - 56), sizeRef.current.h));
      const minX = Math.round(b.left + 8);
      const maxX = Math.max(minX, Math.round(b.right - w - 8));
      const minY = Math.round(b.top + 56);
      const maxY = Math.max(minY, Math.round(bottom - h - FP_BOTTOM_MARGIN));
      setSize({ w, h });
      setPos({
        x: Math.max(minX, Math.min(maxX, posRef.current.x)),
        y: Math.max(minY, Math.min(maxY, posRef.current.y)),
      });
      setOrbPos((p) => clampPos(p, FP_ORB_SIZE, vw, vh));
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
    };
  }, []);

  useEffect(() => {
    window.clearTimeout(orbTuckTimerRef.current);
    if (!fp?.open || !fp.collapsed || orbMenuOpen || !nearEdge(orbPos, window.innerWidth)) {
      setOrbTucked(false);
      return;
    }
    orbTuckTimerRef.current = window.setTimeout(() => setOrbTucked(true), FP_ORB_TUCK_MS);
    return () => window.clearTimeout(orbTuckTimerRef.current);
  }, [fp?.open, fp?.collapsed, orbMenuOpen, orbPos]);

  useEffect(() => {
    if (!fp?.open) {
      setFullscreen(false);
      setMoreOpen(false);
      setOrbMenuOpen(false);
    }
  }, [fp?.open]);

  if (!fp || !fp.open) return null;

  const isCollapsed = fp.collapsed && !fullscreen;

  const onBarDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (fullscreen || (e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    const box = e.currentTarget.parentElement?.getBoundingClientRect();
    dragRef.current = {
      dx: e.clientX - (box ? box.left : posRef.current.x),
      dy: e.clientY - (box ? box.top : posRef.current.y),
      w: box ? box.width : sizeRef.current.w,
      h: box ? box.height : sizeRef.current.h,
    };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    setDragging(true);
  };

  const onBarMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    const b = getScreenBounds();
    const bottom = viewportBottom();
    const minX = Math.round(b.left + 8);
    const maxX = Math.max(minX, Math.round(b.right - d.w - 8));
    const minY = Math.round(b.top + 56);
    const maxY = Math.max(minY, Math.round(bottom - d.h - FP_BOTTOM_MARGIN));
    const next = {
      x: Math.round(Math.max(minX, Math.min(maxX, e.clientX - d.dx))),
      y: Math.round(Math.max(minY, Math.min(maxY, e.clientY - d.dy))),
    };
    posRef.current = next;
    setPos(next);
  };

  const onBarUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!dragRef.current) return;
    dragRef.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    setDragging(false);
  };

  const onResizeDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (fullscreen) return;
    e.preventDefault();
    e.stopPropagation();
    const box = e.currentTarget.closest('.pp-fpanel')?.getBoundingClientRect();
    resizeRef.current = {
      sx: e.clientX,
      sy: e.clientY,
      sw: box ? box.width : sizeRef.current.w,
      sh: box ? box.height : sizeRef.current.h,
      left: box ? box.left : posRef.current.x,
      top: box ? box.top : posRef.current.y,
    };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    setDragging(true);
  };

  const onResizeMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const r = resizeRef.current;
    if (!r) return;
    const b = getScreenBounds();
    const bottom = viewportBottom();
    const maxW = Math.max(220, Math.round(b.right - r.left - 8));
    const maxH = Math.max(200, Math.round(bottom - r.top - FP_BOTTOM_MARGIN));
    const next = {
      w: Math.round(Math.max(220, Math.min(maxW, r.sw + (e.clientX - r.sx)))),
      h: Math.round(Math.max(200, Math.min(maxH, r.sh + (e.clientY - r.sy)))),
    };
    sizeRef.current = next;
    setSize(next);
  };

  const onResizeUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!resizeRef.current) return;
    resizeRef.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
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
      const next = clampPos({ x: d.ox + dx, y: d.oy + dy }, FP_ORB_SIZE, window.innerWidth, window.innerHeight);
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
      app.toggleFloatingPanelCollapsed(false);
      return;
    }
    if (d.moved) {
      const snapped = snapPos(orbPosRef.current, FP_ORB_SIZE, window.innerWidth);
      orbPosRef.current = snapped;
      setOrbPos(snapped);
      saveOrbPos(snapped);
    }
  };

  const orbOnRight = orbPos.x > (typeof window !== 'undefined' ? window.innerWidth : 390) / 2;
  const orbTuckShift = orbTucked ? (orbOnRight ? Math.round(FP_ORB_SIZE * FP_ORB_TUCK_RATIO) : -Math.round(FP_ORB_SIZE * FP_ORB_TUCK_RATIO)) : 0;
  const toneCls = fp.badgeTone ? ` is-${fp.badgeTone}` : '';

  const saveToShelf = async (): Promise<void> => {
    setMoreOpen(false);
    const saved = await app.saveArtifact({
      id: fp.appId,
      title: fp.title,
      html: fp.html,
      pinned: true,
      sessionId: app.state.sessionId ?? undefined,
      templateId: fp.templateId,
      templateData: fp.initialData,
    });
    app.toast(`已保存到应用架「${saved.title}」`, 'info');
  };

  return (
    <>
      {/* 折叠态：46px 圆形贴边悬浮球（零占行） */}
      {isCollapsed && (
        <div
          className="pp-fold-orb-wrap"
          style={{
            left: orbPos.x - FP_ORB_SIZE / 2,
            top: orbPos.y - FP_ORB_SIZE / 2,
            transform: orbTuckShift ? `translateX(${orbTuckShift}px)` : undefined,
          }}
        >
          <button
            type="button"
            className={`pp-fold-orb${toneCls}${orbTucked ? ' is-tucked' : ''}`}
            data-testid="floating-panel-orb"
            title={`${fp.title}（点开悬浮面板 / 长按菜单）`}
            aria-label="展开交互面板"
            onPointerDown={onOrbDown}
            onPointerMove={onOrbMove}
            onPointerUp={onOrbUp}
            onPointerCancel={onOrbUp}
            onContextMenu={(e) => {
              e.preventDefault();
              setOrbMenuOpen((v) => !v);
            }}
          >
            <Icon name={fp.presetKind ? 'spark' : 'code'} size={18} />
            {fp.badgeText && <span className={`pp-fold-orb-badge${toneCls}`}>{fp.badgeText}</span>}
          </button>
          {orbMenuOpen && (
            <div className={`pp-fold-orb-menu${orbOnRight ? ' is-left' : ' is-right'}`} data-testid="floating-panel-orb-menu">
              <button type="button" className="pp-mini-btn on" onClick={() => { orbMenuOverlay.requestClose(); app.toggleFloatingPanelCollapsed(false); }}>
                展开面板
              </button>
              <button type="button" className="pp-mini-btn" onClick={() => { orbMenuOverlay.requestClose(); void app.promoteFloatingToStudio(); }}>
                进演播室
              </button>
              <button type="button" className="pp-mini-btn" onClick={() => { orbMenuOverlay.requestClose(); app.toggleFloatingPanelCollapsed(false); setFullscreen(true); }}>
                全屏
              </button>
              <button type="button" className="pp-mini-btn danger" onClick={() => { orbMenuOverlay.requestClose(); app.closeFloatingInteractivePanel(); }}>
                关闭
              </button>
            </div>
          )}
        </div>
      )}

      {/* 悬浮浮窗本体：折叠时通过离屏隐藏保活 iframe，零重载零丢进度 */}
      <section
        className={`pp-fpanel${fullscreen ? ' is-full' : ''}${isCollapsed ? ' is-collapsed-keepalive' : ''}${dragging ? ' is-dragging' : ''}`}
        data-testid="floating-interactive-panel"
        style={fullscreen ? undefined : { left: pos.x, top: pos.y, width: size.w, height: size.h }}
      >
        <div
          className="pp-fpanel-bar"
          onPointerDown={onBarDown}
          onPointerMove={onBarMove}
          onPointerUp={onBarUp}
          onPointerCancel={onBarUp}
        >
          <span className="pp-fpanel-title" title={fp.title}>
            <Icon name={fp.presetKind ? 'spark' : 'code'} size={13} />
            <span className="pp-ellipsis">{fp.title}</span>
          </span>
          <div className="pp-fpanel-acts">
            <button
              type="button"
              className="pp-mini-btn"
              data-testid="fpanel-fold-btn"
              onClick={() => {
                setFullscreen(false);
                setMoreOpen(false);
                app.toggleFloatingPanelCollapsed(true);
              }}
            >
              折叠
            </button>
            <button
              type="button"
              className="pp-mini-btn"
              data-testid="fpanel-to-studio-btn"
              onClick={() => {
                setFullscreen(false);
                setMoreOpen(false);
                void app.promoteFloatingToStudio();
              }}
            >
              演播室
            </button>
            <button
              type="button"
              className={`pp-mini-btn${moreOpen ? ' on' : ''}`}
              aria-label="交互面板更多操作"
              data-testid="fpanel-more-btn"
              onClick={() => setMoreOpen((v) => !v)}
            >
              <Icon name="more" size={14} />
            </button>
            <IconButton
              label="关闭悬浮交互面板"
              onClick={() => {
                setFullscreen(false);
                setMoreOpen(false);
                app.closeFloatingInteractivePanel();
              }}
            >
              <Icon name="x" size={15} />
            </IconButton>
          </div>
        </div>

        {moreOpen && (
          <div className="pp-fpanel-more" data-testid="fpanel-more-bar">
            <button type="button" className={`pp-mini-btn${fullscreen ? ' on' : ''}`} onClick={() => { setMoreOpen(false); setFullscreen((v) => !v); }}>
              {fullscreen ? '退全屏' : '全屏'}
            </button>
            <button type="button" className="pp-mini-btn" data-testid="fpanel-packs-btn" onClick={() => { setMoreOpen(false); setPacksOpen(true); }}>
              主题包
            </button>
            <button type="button" className="pp-mini-btn" data-testid="fpanel-templates-btn" onClick={() => { setMoreOpen(false); setTplOpen(true); }}>
              模板与仿真
            </button>
            <button type="button" className="pp-mini-btn" onClick={() => void saveToShelf()}>
              存应用架
            </button>
          </div>
        )}

        <div className="pp-fpanel-body">
          <SandboxedAppFrame
            key={fp.key}
            title={fp.title}
            html={fp.html}
            initialData={fp.initialData}
            appId={fp.appId}
            panelId={fp.panelId}
            height="100%"
            className="pp-fpanel-iframe"
          />
          {!fullscreen && !isCollapsed && (
            <div
              className="pp-webb-resize"
              data-testid="fpanel-resize-corner"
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
      </section>

      {packsOpen && (
        <Sheet title="学习主题包（悬浮交互面板）" onClose={() => setPacksOpen(false)}>
          <StudyPacksView launchTarget="floating" onCloseHost={() => setPacksOpen(false)} />
        </Sheet>
      )}

      {tplOpen && (
        <Sheet title="实战仿真与交互模板（秒开悬浮）" onClose={() => setTplOpen(false)}>
          <div className="pp-stack">
            <div className="pp-ss-label">高仿真实战引擎（{BUILTIN_SIM_TEMPLATES.length} 套）</div>
            {BUILTIN_SIM_TEMPLATES.map((t) => (
              <div key={t.id} className="pp-card pp-row">
                <div className="pp-grow">
                  <div className="pp-small">
                    <strong>{t.name}</strong> <span className="pp-muted pp-mono">({t.id})</span>
                  </div>
                  <div className="pp-muted pp-small">{t.desc}</div>
                </div>
                <button
                  type="button"
                  className="pp-mini-btn on"
                  onClick={async () => {
                    setTplOpen(false);
                    await app.previewStudyTemplate(t.id, t.sampleTitle, t.sampleChallenge, t.sampleData, { target: 'floating' });
                  }}
                >
                  秒开
                </button>
              </div>
            ))}
            <div className="pp-ss-label">全部内置模板（{ALL_BUILTIN_TEMPLATES.length} 套）</div>
            {ALL_BUILTIN_TEMPLATES.filter((x) => !BUILTIN_SIM_TEMPLATES.some((s) => s.id === x.id)).map((t) => (
              <div key={t.id} className="pp-card pp-row">
                <div className="pp-grow">
                  <div className="pp-small">
                    <strong>{t.name}</strong> <span className="pp-muted pp-mono">({t.id})</span>
                  </div>
                  <div className="pp-muted pp-small">{t.desc}</div>
                </div>
                <button
                  type="button"
                  className="pp-mini-btn on"
                  onClick={async () => {
                    setTplOpen(false);
                    await app.previewStudyTemplate(t.id, t.sampleTitle, t.sampleChallenge, t.sampleData, { target: 'floating' });
                  }}
                >
                  秒开
                </button>
              </div>
            ))}
          </div>
        </Sheet>
      )}
    </>
  );
}
