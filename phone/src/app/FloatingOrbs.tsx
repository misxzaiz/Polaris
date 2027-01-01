/**
 * 双悬浮球（FloatingOrbs，会话与工作台快捷导航）：
 * - 绿球（对话球）：搜索、置顶区、分页会话列表（10/20/50 持久）、运行中呼吸点、一键新建、长按/⋮ 快捷操作单；
 * - 蓝球（功能球）：三列纯文字网格、置顶区、拼音 A→Z 分区与右侧字母导航、点击统计、管理模式置顶、自动聚合内置与第三方插件面板；
 * - 物理手感：任意拖拽、距边缘 ≤56px 自动吸附、贴边静止 2s 半隐藏缩进 60%、同侧防重叠自动错开、互斥展开、抽屉/设置打开自动让位。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { HUB_BUILTIN_PANELS } from './panels/registry.ts';
import { DEFAULT_ORBS, type OrbsConfig } from '../core/settings.ts';
import { useOverlay } from './useOverlay.ts';
import {
  CLICK_SLOP,
  ORB_SIZE,
  TUCK_MS,
  TUCK_RATIO,
  clampPos,
  defaultOrbPositions,
  nearEdge,
  panelGeom,
  pinyinInitial,
  snapPos,
  spreadOrbs,
  type OrbPt,
} from '../core/floating-orbs.ts';
import { Icon, relativeTime } from './ui.tsx';

interface ActEntry {
  id: string;
  label: string;
  fixed?: boolean;
  run: () => void;
}

const PRESS_MS = 500;

function useOrbDrag(opts: {
  initial: OrbPt;
  other: OrbPt;
  open: boolean;
  keepVisible: boolean;
  onCommit: (self: OrbPt, otherAdjusted: OrbPt) => void;
  onClick: () => void;
}) {
  const [pos, setPos] = useState<OrbPt>(opts.initial);
  const [dragging, setDragging] = useState(false);
  const [tucked, setTucked] = useState(false);
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  const tuckTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    setPos(opts.initial);
  }, [opts.initial.x, opts.initial.y]);

  const scheduleTuck = useCallback(
    (p: OrbPt) => {
      window.clearTimeout(tuckTimer.current);
      if (opts.open || opts.keepVisible || !nearEdge(p, window.innerWidth)) {
        setTucked(false);
        return;
      }
      tuckTimer.current = window.setTimeout(() => setTucked(true), TUCK_MS);
    },
    [opts.open, opts.keepVisible],
  );

  useEffect(() => {
    scheduleTuck(pos);
    return () => window.clearTimeout(tuckTimer.current);
  }, [pos, scheduleTuck]);

  useEffect(() => {
    const onResize = (): void => setPos((p) => clampPos(p, ORB_SIZE, window.innerWidth, window.innerHeight));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const handlers = {
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      window.clearTimeout(tuckTimer.current);
      setTucked(false);
      dragRef.current = { sx: e.clientX, sy: e.clientY, ox: pos.x, oy: pos.y, moved: false };
    },
    onPointerMove: (e: React.PointerEvent<HTMLButtonElement>) => {
      const d = dragRef.current;
      if (!d) return;
      const dx = e.clientX - d.sx;
      const dy = e.clientY - d.sy;
      if (!d.moved && Math.hypot(dx, dy) > CLICK_SLOP) {
        d.moved = true;
        setDragging(true);
      }
      if (d.moved) {
        setPos(clampPos({ x: d.ox + dx, y: d.oy + dy }, ORB_SIZE, window.innerWidth, window.innerHeight));
      }
    },
    onPointerUp: (e: React.PointerEvent<HTMLButtonElement>) => {
      const d = dragRef.current;
      dragRef.current = null;
      setDragging(false);
      if (!d) return;
      if (!d.moved) {
        opts.onClick();
        return;
      }
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const snapped = clampPos(snapPos(pos, ORB_SIZE, vw), ORB_SIZE, vw, vh);
      const [adjSelf, adjOther] = spreadOrbs(snapped, opts.other, vw, vh);
      setPos(adjSelf);
      opts.onCommit(adjSelf, adjOther);
      scheduleTuck(adjSelf);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch { /* ignore */ }
    },
  };

  const vw = typeof window !== 'undefined' ? window.innerWidth : 390;
  const tuckShift = tucked && !dragging && !opts.open
    ? (pos.x <= vw / 2 ? -ORB_SIZE * TUCK_RATIO : ORB_SIZE * TUCK_RATIO)
    : 0;

  return { pos, dragging, tucked, tuckShift, handlers };
}

export function FloatingOrbs(): React.JSX.Element | null {
  const ui = useStore(app.store, (s) => s.settings.ui);
  const orbs = ui.orbs ?? DEFAULT_ORBS;
  const sessions = useStore(app.store, (s) => s.sessions);
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const windowedIds = useStore(app.store, (s) => s.windowedSessionIds);
  const turnActivity = useStore(app.store, (s) => s.turnActivity);
  const bgAttention = useStore(app.store, (s) => s.awaitingInteractiveBySession);
  const plugins = useStore(app.store, (s) => s.plugins);
  const page = useStore(app.store, (s) => s.page);
  const drawerOpen = useStore(app.store, (s) => s.drawerOpen);
  const panelHubOpen = useStore(app.store, (s) => s.panelHubOpen);

  const [openKind, setOpenKind] = useState<null | 'dir' | 'act'>(null);
  const [dirQuery, setDirQuery] = useState('');
  const [dirPage, setDirPage] = useState(1);
  const [actQuery, setActQuery] = useState('');
  const [managing, setManaging] = useState(false);
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ id: string; title: string } | null>(null);
  const [actLongId, setActLongId] = useState<string | null>(null);
  const pressTimer = useRef<number | undefined>(undefined);
  const pressFired = useRef(false);
  const actListRef = useRef<HTMLDivElement>(null);

  // 2C：球面板纳入统一浮层登记——Esc 只关栈顶，先关内层子操作（会话菜单/重命名/置顶操作条）
  const dirPanelOverlay = useOverlay(openKind === 'dir', () => setOpenKind(null), 'popover');
  const actPanelOverlay = useOverlay(openKind === 'act', () => setOpenKind(null), 'popover');
  const menuSessionOverlay = useOverlay(Boolean(menuSessionId), () => setMenuSessionId(null), 'popover');
  const renameOverlay = useOverlay(Boolean(renameTarget), () => setRenameTarget(null), 'popover');
  const actLongOverlay = useOverlay(Boolean(actLongId), () => setActLongId(null), 'popover');

  const vw = typeof window !== 'undefined' ? window.innerWidth : 390;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 844;
  const defaults = useMemo(() => defaultOrbPositions(vw, vh), [vw, vh]);

  const dirInitial = useMemo(
    () => clampPos(orbs.dirPos ?? defaults.dir, ORB_SIZE, vw, vh),
    [orbs.dirPos?.x, orbs.dirPos?.y, defaults.dir, vw, vh],
  );
  const actInitial = useMemo(
    () => clampPos(orbs.actPos ?? defaults.act, ORB_SIZE, vw, vh),
    [orbs.actPos?.x, orbs.actPos?.y, defaults.act, vw, vh],
  );

  const patchOrbs = useCallback((patch: Partial<OrbsConfig>) => {
    const cur = app.state.settings.ui;
    app.updateSettings({ ui: { ...cur, orbs: { ...cur.orbs, ...patch } } });
  }, []);

  const dirOrb = useOrbDrag({
    initial: dirInitial,
    other: actInitial,
    open: openKind === 'dir',
    keepVisible: false,
    onCommit: (self, other) => patchOrbs({ dirPos: self, actPos: other }),
    onClick: () => {
      setMenuSessionId(null);
      setActLongId(null);
      setOpenKind((k) => {
        if (k === 'dir') return null;
        setDirPage(1);
        return 'dir';
      });
    },
  });

  const actOrb = useOrbDrag({
    initial: actInitial,
    other: dirOrb.pos,
    open: openKind === 'act',
    keepVisible: panelHubOpen,
    onCommit: (self, other) => patchOrbs({ actPos: self, dirPos: other }),
    onClick: () => {
      setMenuSessionId(null);
      setActLongId(null);
      setManaging(false);
      setOpenKind((k) => (k === 'act' ? null : 'act'));
    },
  });

  // 2C：球面板的 Esc 与遮罩收起全部走统一浮层登记（仅栈顶消费；内层子操作先于面板被关）

  // 所有功能入口：固定操作 + 内置工作台面板 + 第三方 UI 插件
  const allActs = useMemo<ActEntry[]>(() => {
    const fixed: ActEntry[] = [
      {
        id: 'act-new',
        label: '新对话',
        fixed: true,
        run: () => {
          app.newSession();
          setOpenKind(null);
        },
      },
      {
        id: 'act-panels',
        label: '面板首页',
        fixed: true,
        run: () => {
          setOpenKind(null);
          app.openPanelHub();
        },
      },
      {
        id: 'act-settings',
        label: '应用设置',
        fixed: true,
        run: () => {
          setOpenKind(null);
          if (window.innerWidth > window.innerHeight) {
            app.openWorkspaceSettings();
            return;
          }
          app.openSettings('home');
        },
      },
    ];
    const builtin: ActEntry[] = HUB_BUILTIN_PANELS.map((p) => ({
      id: `panel:${p.id}`,
      label: p.shortTitle,
      run: () => {
        if (window.innerWidth > window.innerHeight) {
          // 2A：入口统一走工作区宿主，打不开的面板给出原因
          const opened = app.openWorkspacePanel(p.id);
          if (!opened.ok) app.toast(opened.reason ?? '面板不可用', 'error');
          setOpenKind(null);
          return;
        }
        app.openPanelHub(p.id);
        setOpenKind(null);
      },
    }));
    const ext: ActEntry[] = plugins
      .filter((p) => !!p.uiPath)
      .map((p) => ({
        id: `plugin:${p.id}`,
        label: `${p.emoji ? `${p.emoji} ` : ''}${p.name.slice(0, 6)}`,
        run: () => {
          if (window.innerWidth > window.innerHeight) {
            const opened = app.openWorkspacePanel(`plugin:${p.id}`);
            if (!opened.ok) app.toast(opened.reason ?? '面板不可用', 'error');
            setOpenKind(null);
            return;
          }
          app.openPanelHub(`plugin:${p.id}`);
          setOpenKind(null);
        },
      }));
    return [...fixed, ...builtin, ...ext];
  }, [plugins]);

  const togglePinAct = (id: string): void => {
    const cur = orbs.pinnedIds;
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    patchOrbs({ pinnedIds: next });
  };

  const triggerAct = (item: ActEntry): void => {
    if (managing) {
      togglePinAct(item.id);
      return;
    }
    if (!item.fixed) {
      const nextClicks = { ...orbs.clicks, [item.id]: (orbs.clicks[item.id] ?? 0) + 1 };
      patchOrbs({ clicks: nextClicks });
    }
    item.run();
  };

  const hiddenByOverlay = !orbs.enabled || page === 'settings' || drawerOpen;
  if (hiddenByOverlay) return null;

  const runningCount = Object.keys(turnActivity).length + Object.keys(bgAttention).length;

  // 对话目录过滤与分页
  const qDir = dirQuery.trim().toLowerCase();
  const pinnedSessions = sessions.filter((s) => !!s.pinned);
  const normalSessions = sessions.filter((s) => !s.pinned);
  const filteredDir = qDir
    ? sessions.filter((s) => s.title.toLowerCase().includes(qDir) || s.preview.toLowerCase().includes(qDir))
    : normalSessions;
  const pageSize = orbs.pageSize || 10;
  const visibleNormal = qDir ? filteredDir : filteredDir.slice(0, dirPage * pageSize);
  const hasMoreDir = !qDir && visibleNormal.length < filteredDir.length;

  // 功能菜单搜索与拼音分组
  const qAct = actQuery.trim().toLowerCase();
  const pinnedSet = new Set(orbs.pinnedIds);
  const pinnedActs = orbs.pinnedIds.map((id) => allActs.find((a) => a.id === id)).filter((x): x is ActEntry => !!x);
  const filteredActs = qAct
    ? allActs.filter((a) => a.label.toLowerCase().includes(qAct) || pinyinInitial(a.label).toLowerCase() === qAct)
    : allActs.filter((a) => !pinnedSet.has(a.id));

  const groupedActs = new Map<string, ActEntry[]>();
  for (const a of filteredActs) {
    const k = pinyinInitial(a.label);
    const list = groupedActs.get(k) ?? [];
    list.push(a);
    groupedActs.set(k, list);
  }
  const letters = [...groupedActs.keys()].sort((a, b) => (a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b)));

  const dirGeom = panelGeom(dirOrb.pos, Math.min(vw * 0.78, 320), Math.min(500, vh * 0.7), vw, vh);
  const actGeom = panelGeom(actOrb.pos, 256, Math.min(480, vh * 0.66), vw, vh);

  const exportSessionMd = async (id: string, title: string): Promise<void> => {
    try {
      const md = await app.exportSessionMarkdown(id);
      const name = `${(title || '对话').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40)}.md`;
      if (await app.saveTextFile(name, 'text/markdown', md)) {
        app.toast('已导出 Markdown', 'info');
        return;
      }
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      app.toast('已导出 Markdown', 'info');
    } catch (e) {
      app.toast(`导出失败：${app.errorText(e)}`, 'error');
    }
  };

  return (
    <div className="pp-forb-root" data-testid="floating-orbs">
      {openKind && (
        <div
          className="pp-forb-scrim"
          onClick={() => {
            // 2C：遮罩点击走统一登记（仅栈顶消费）：内层子操作在面板之上，先被关掉
            if (menuSessionOverlay.open) menuSessionOverlay.requestClose();
            else if (renameOverlay.open) renameOverlay.requestClose();
            else if (actLongOverlay.open) actLongOverlay.requestClose();
            else if (openKind === 'dir') dirPanelOverlay.requestClose();
            else if (openKind === 'act') actPanelOverlay.requestClose();
          }}
        />
      )}

      {/* 绿球：对话目录 */}
      <button
        type="button"
        className={`pp-forb-ball is-dir${dirOrb.dragging ? ' is-drag' : ''}${openKind === 'dir' ? ' is-open' : ''}`}
        data-testid="orb-dir"
        aria-label="对话目录悬浮球"
        style={{
          left: dirOrb.pos.x - ORB_SIZE / 2,
          top: dirOrb.pos.y - ORB_SIZE / 2,
          transform: `translateX(${dirOrb.tuckShift}px)`,
        }}
        {...dirOrb.handlers}
      >
        <span className="pp-forb-core">
          <Icon name="message" size={18} />
        </span>
        {runningCount > 0 && <span className="pp-forb-dot" aria-label={`${runningCount} 个活跃对话`} />}
      </button>

      {/* 蓝球：功能菜单 */}
      <button
        type="button"
        className={`pp-forb-ball is-act${actOrb.dragging ? ' is-drag' : ''}${openKind === 'act' ? ' is-open' : ''}`}
        data-testid="orb-act"
        aria-label="功能菜单悬浮球"
        style={{
          left: actOrb.pos.x - ORB_SIZE / 2,
          top: actOrb.pos.y - ORB_SIZE / 2,
          transform: `translateX(${actOrb.tuckShift}px)`,
        }}
        {...actOrb.handlers}
      >
        <span className="pp-forb-core">
          <Icon name="plus" size={18} />
        </span>
      </button>

      {/* 对话球面板 */}
      {openKind === 'dir' && (
        <div
          className="pp-forb-pop"
          data-testid="orb-dir-panel"
          style={{ left: dirGeom.left, top: dirGeom.top, width: dirGeom.width, maxHeight: dirGeom.maxHeight }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="pp-forb-head">
            <strong>对话目录</strong>
            <span className="pp-muted pp-small">{sessions.length}</span>
            <span className="pp-grow" />
            <select
              className="pp-forb-sel"
              aria-label="每页条数"
              value={pageSize}
              onChange={(e) => {
                const sz = Number(e.target.value) as 10 | 20 | 50;
                patchOrbs({ pageSize: sz });
                setDirPage(1);
              }}
            >
              <option value={10}>10条</option>
              <option value={20}>20条</option>
              <option value={50}>50条</option>
            </select>
            <button
              type="button"
              className="pp-mini-btn on"
              onClick={() => {
                app.newSession();
                setOpenKind(null);
              }}
            >
              + 新建
            </button>
          </div>
          <input
            className="pp-forb-search"
            value={dirQuery}
            onChange={(e) => setDirQuery(e.target.value)}
            placeholder="搜索会话标题或内容…"
          />
          <div className="pp-forb-list">
            {!qDir && pinnedSessions.length > 0 && (
              <>
                <div className="pp-forb-sec">置顶（{pinnedSessions.length}）</div>
                {pinnedSessions.map((s) => (
                  <div
                    key={s.id}
                    className={`pp-forb-srow${s.id === sessionId ? ' is-cur' : ''}`}
                    onPointerDown={(e) => {
                      if ((e.target as HTMLElement).closest('.pp-forb-kebab')) return;
                      pressFired.current = false;
                      window.clearTimeout(pressTimer.current);
                      pressTimer.current = window.setTimeout(() => {
                        pressFired.current = true;
                        setMenuSessionId(s.id);
                      }, PRESS_MS);
                    }}
                    onPointerUp={() => window.clearTimeout(pressTimer.current)}
                    onPointerLeave={() => window.clearTimeout(pressTimer.current)}
                    onClick={() => {
                      if (pressFired.current) return;
                      void app.selectSession(s.id);
                      setOpenKind(null);
                    }}
                  >
                    <div className="pp-forb-smain">
                      <div className="pp-forb-stitle">
                        {Object.prototype.hasOwnProperty.call(turnActivity, s.id) && <span className="pp-forb-live" />}
                        <span className="pp-ellipsis">{s.title}</span>
                        {windowedIds.includes(s.id) && <span className="pp-win-mark" title="多窗口显示中">▦</span>}
                      </div>
                      <div className="pp-forb-smeta">
                        {relativeTime(s.updatedAt)} · {s.count} 条
                      </div>
                    </div>
                    <button
                      type="button"
                      className="pp-forb-kebab"
                      aria-label="更多操作"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuSessionId(menuSessionId === s.id ? null : s.id);
                      }}
                    >
                      ···
                    </button>
                  </div>
                ))}
              </>
            )}

            <div className="pp-forb-sec">{qDir ? `搜索结果（${filteredDir.length}）` : '最近对话'}</div>
            {visibleNormal.length === 0 && <div className="pp-muted pp-small" style={{ padding: '12px 8px' }}>没有匹配的会话</div>}
            {visibleNormal.map((s) => (
              <div
                key={s.id}
                className={`pp-forb-srow${s.id === sessionId ? ' is-cur' : ''}`}
                onPointerDown={(e) => {
                  if ((e.target as HTMLElement).closest('.pp-forb-kebab')) return;
                  pressFired.current = false;
                  window.clearTimeout(pressTimer.current);
                  pressTimer.current = window.setTimeout(() => {
                    pressFired.current = true;
                    setMenuSessionId(s.id);
                  }, PRESS_MS);
                }}
                onPointerUp={() => window.clearTimeout(pressTimer.current)}
                onPointerLeave={() => window.clearTimeout(pressTimer.current)}
                onClick={() => {
                  if (pressFired.current) return;
                  void app.selectSession(s.id);
                  setOpenKind(null);
                }}
              >
                <div className="pp-forb-smain">
                  <div className="pp-forb-stitle">
                    {Object.prototype.hasOwnProperty.call(turnActivity, s.id) && <span className="pp-forb-live" />}
                    <span className="pp-ellipsis">{s.title}</span>
                    {windowedIds.includes(s.id) && <span className="pp-win-mark" title="多窗口显示中">▦</span>}
                  </div>
                  <div className="pp-forb-smeta">
                    {relativeTime(s.updatedAt)} · {s.count} 条
                  </div>
                </div>
                <button
                  type="button"
                  className="pp-forb-kebab"
                  aria-label="更多操作"
                  onClick={(e) => {
                    e.stopPropagation();
                    setMenuSessionId(menuSessionId === s.id ? null : s.id);
                  }}
                >
                  ···
                </button>
              </div>
            ))}
            {hasMoreDir && (
              <button type="button" className="pp-forb-more" onClick={() => setDirPage((p) => p + 1)}>
                加载更多（剩余 {filteredDir.length - visibleNormal.length} 条）
              </button>
            )}
          </div>

          {menuSessionId && (() => {
            const target = sessions.find((x) => x.id === menuSessionId);
            if (!target) return null;
            return (
              <div className="pp-forb-actbar">
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => {
                    void app.togglePinSession(target.id);
                    setMenuSessionId(null);
                  }}
                >
                  {target.pinned ? '取消置顶' : '置顶'}
                </button>
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => {
                    app.toggleWindowedSession(target.id);
                    setMenuSessionId(null);
                  }}
                >
                  {windowedIds.includes(target.id) ? '移出窗口' : '多窗口'}
                </button>
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => {
                    setRenameTarget({ id: target.id, title: target.title });
                    setMenuSessionId(null);
                  }}
                >
                  重命名
                </button>
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => {
                    void exportSessionMd(target.id, target.title);
                    setMenuSessionId(null);
                  }}
                >
                  导出MD
                </button>
                <button
                  type="button"
                  className="pp-mini-btn danger"
                  onClick={() => {
                    if (window.confirm(`确定删除会话「${target.title}」？`)) {
                      void app
                        .deleteSession(target.id)
                        .catch((e) => app.toast(`删除失败：${e instanceof Error ? e.message : String(e)}，请重试`, 'error'));
                    }
                    setMenuSessionId(null);
                  }}
                >
                  删除
                </button>
              </div>
            );
          })()}

          {renameTarget && (
            <div className="pp-forb-actbar">
              <input
                className="pp-forb-search pp-grow"
                value={renameTarget.title}
                autoFocus
                onChange={(e) => setRenameTarget({ ...renameTarget, title: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && renameTarget.title.trim()) {
                    void app.renameSession(renameTarget.id, renameTarget.title.trim());
                    setRenameTarget(null);
                  }
                }}
              />
              <button
                type="button"
                className="pp-mini-btn on"
                onClick={() => {
                  if (renameTarget.title.trim()) void app.renameSession(renameTarget.id, renameTarget.title.trim());
                  setRenameTarget(null);
                }}
              >
                保存
              </button>
            </div>
          )}
        </div>
      )}

      {/* 蓝球：功能菜单面板 */}
      {openKind === 'act' && (
        <div
          className={`pp-forb-pop is-act${managing ? ' is-managing' : ''}`}
          data-testid="orb-act-panel"
          style={{ left: actGeom.left, top: actGeom.top, width: actGeom.width, maxHeight: actGeom.maxHeight }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="pp-forb-head">
            <strong>功能菜单</strong>
            <span className="pp-muted pp-small">{allActs.length}</span>
            <span className="pp-grow" />
            <button
              type="button"
              className={`pp-mini-btn${managing ? ' on' : ''}`}
              onClick={() => {
                setManaging((v) => !v);
                setActQuery('');
                setActLongId(null);
              }}
            >
              {managing ? '完成' : '管理'}
            </button>
          </div>
          {managing ? (
            <div className="pp-forb-actbar">
              <span className="pp-muted pp-small pp-grow">轻点格子切换置顶</span>
              <button
                type="button"
                className="pp-mini-btn"
                onClick={() => patchOrbs({ pinnedIds: [...DEFAULT_ORBS.pinnedIds] })}
              >
                重置置顶
              </button>
            </div>
          ) : (
            <input
              className="pp-forb-search"
              value={actQuery}
              onChange={(e) => setActQuery(e.target.value)}
              placeholder="搜功能名或首字母…"
            />
          )}

          <div className="pp-forb-actbody">
            <div className="pp-forb-actscroll" ref={actListRef}>
              {!qAct && pinnedActs.length > 0 && (
                <>
                  <div className="pp-forb-sec">置顶</div>
                  <div className="pp-forb-grid">
                    {pinnedActs.map((item) => {
                      const cnt = orbs.clicks[item.id] ?? 0;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className="pp-forb-cell is-pinned"
                          onPointerDown={() => {
                            if (managing) return;
                            pressFired.current = false;
                            window.clearTimeout(pressTimer.current);
                            pressTimer.current = window.setTimeout(() => {
                              pressFired.current = true;
                              setActLongId(item.id);
                            }, PRESS_MS);
                          }}
                          onPointerUp={() => window.clearTimeout(pressTimer.current)}
                          onPointerLeave={() => window.clearTimeout(pressTimer.current)}
                          onClick={() => {
                            if (pressFired.current) return;
                            triggerAct(item);
                          }}
                        >
                          <span className="pp-ellipsis">{item.label}</span>
                          {managing && cnt > 0 && <span className="pp-forb-cnt">{cnt > 99 ? '99+' : cnt}</span>}
                        </button>
                      );
                    })}
                  </div>
                </>
              )}

              {letters.map((letter) => (
                <div key={letter} data-py={letter}>
                  <div className="pp-forb-sec">{letter}</div>
                  <div className="pp-forb-grid">
                    {(groupedActs.get(letter) ?? []).map((item) => {
                      const cnt = orbs.clicks[item.id] ?? 0;
                      const isNew = !item.fixed && cnt === 0;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={`pp-forb-cell${pinnedSet.has(item.id) ? ' is-pinned' : ''}`}
                          onPointerDown={() => {
                            if (managing) return;
                            pressFired.current = false;
                            window.clearTimeout(pressTimer.current);
                            pressTimer.current = window.setTimeout(() => {
                              pressFired.current = true;
                              setActLongId(item.id);
                            }, PRESS_MS);
                          }}
                          onPointerUp={() => window.clearTimeout(pressTimer.current)}
                          onPointerLeave={() => window.clearTimeout(pressTimer.current)}
                          onClick={() => {
                            if (pressFired.current) return;
                            triggerAct(item);
                          }}
                        >
                          <span className="pp-ellipsis">{item.label}</span>
                          {!managing && isNew && <span className="pp-forb-new" />}
                          {managing && cnt > 0 && <span className="pp-forb-cnt">{cnt > 99 ? '99+' : cnt}</span>}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>

            {!qAct && letters.length > 2 && (
              <div className="pp-forb-idx" aria-label="首字母导航">
                {letters.map((l) => (
                  <button
                    key={l}
                    type="button"
                    className="pp-forb-idx-btn"
                    onClick={() => {
                      const el = actListRef.current?.querySelector(`[data-py="${l}"]`);
                      el?.scrollIntoView({ block: 'start', behavior: 'smooth' });
                    }}
                  >
                    {l}
                  </button>
                ))}
              </div>
            )}
          </div>

          {actLongId && (() => {
            const target = allActs.find((x) => x.id === actLongId);
            if (!target) return null;
            return (
              <div className="pp-forb-actbar">
                <span className="pp-small pp-ellipsis pp-grow">{target.label}</span>
                <button
                  type="button"
                  className="pp-mini-btn on"
                  onClick={() => {
                    togglePinAct(target.id);
                    setActLongId(null);
                  }}
                >
                  {pinnedSet.has(target.id) ? '取消置顶' : '设为置顶'}
                </button>
                <button type="button" className="pp-mini-btn" onClick={() => setActLongId(null)}>
                  取消
                </button>
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );
}
