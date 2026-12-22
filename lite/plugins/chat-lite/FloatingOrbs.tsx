/**
 * FloatingOrbs：侧边悬浮球（PRD v7，2026-12-07 小陈定稿）。
 *
 * 双迷你球（42px）常驻 overlay-global 容器：
 * - 绿球 = 对话目录：搜索 + 置顶区 + 分页列表（默认 10 条/页，顶部下拉≥40px 自动翻页，
 *   「加载更多」按钮兜底；置顶条目常驻不计入分页；搜索态不分页）。
 * - 蓝球 = 功能菜单：一行三格，打开即展示全部入口（无「更多」二级按钮），
 *   入口多时面板内垂直滚动；入口配置驱动。
 *
 * 拖拽规则（两球同引擎、独立实例）：
 * - 可拖到任意位置停留；仅距左右边缘 ≤56px 时松手吸附贴边（8px 间距，回弹动画）；
 * - 贴边静止 2s 半隐藏（缩进 60%），拖出/点击恢复，非贴边永不隐藏；
 * - 两球同侧垂直间距 <50px 自动上下错开 25px；位置 localStorage 按 key 记忆；
 * - 每球独立展开自己的面板（点谁开谁的）；全局互斥：同一时刻至多一个面板展开。
 *
 * 合规：插件 CSS 禁 position:fixed —— 球体/面板均 position:absolute，
 * 相对 overlay root（宿主 fixed 覆盖层，即视口锚定）定位。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSessionStore } from './store';
import { PinIcon, PencilIcon, TrashIcon, FolderIcon, PlusIcon } from './icons';

/** 悬浮球目录芯：细线对话气泡（统一 SVG，不使用 emoji 字符） */
function DialogIcon() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M21 12a8 8 0 0 1-8 8H5l-2 2V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8Z"
        stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
import { WorkspacePicker } from './WorkspacePicker';
import { CHANNEL_PANEL_INTENT, CHANNEL_DRAWER_STATE, CHANNEL_DRAWER_EVENT } from '@sdk';
import { SRV } from './serverApi';

/* ── 常量 ─────────────────────────────────────────────────────── */

const BALL = 42;                    // 球直径
const EDGE_PAD = 8;                 // 贴边留白
const SNAP_DIST = 56;               // 球心距边 ≤ 该值才吸附
const TUCK_MS = 2000;               // 贴边静止半隐藏延时
const TUCK_RATIO = 0.6;             // 缩进比例
const CLICK_SLOP = 6;               // 位移阈值（>6px 判拖拽）
const SAME_SIDE_GAP = 50;           // 同侧最小垂直间距
const SPREAD = 25;                  // 同侧冲突上下错开量
const TOP_SAFE = 66;                // 顶部让位（导航栏）
const PAGE_DEFAULT = 10;            // 默认每页条数
const PRESS_MS = 500;               // 长按判定
const POS_KEY = 'chat-lite.fab.pos.v1';   // { dir:{x,y}, act:{x,y} }
// 面板宽度唯一事实源（JS 几何与 CSS 必须同值，否则面板会压到球）
const DIR_W = (vw: number) => Math.min(vw * 0.78, 340);  // 目录面板：手机端约 3/4 屏宽
const ACT_W = 250;                                        // 功能面板（v6 +10px 给右侧字母导航让位）
const PAGE_KEY = 'chat-lite.fab.pagesize.v1';
/** 功能菜单：点击数 kv（namespace=chat-lite，key=act-clicks，value={面板id:次数}）。
 * 单 key 存全量：展开时一次读全量，点开时内存 +1 + 异步回写（fire-and-forget）；
 * kv 不可用 → 全部视为已用（不标红），不阻塞面板打开。 */
const ACT_CLICKS_KEY = 'act-clicks';
/** 手动置顶面板 id 集合（kv：chat-lite/act-pinned，value=string[]；不设上限） */
const ACT_PINNED_KEY = 'act-pinned';
/** 置顶数量达到该值时出轻提示（拼音分区基本失效），不强制 */
export const PIN_WARN_N = 9;
/** 管理模式默认置顶项（功能菜单固定操作 id，可被取消） */
export const DEFAULT_PINNED = ['act-new', 'act-closepanel'];
/** 长按唤起置顶菜单的判定时长（与目录面板一致） */
const ACT_PRESS_MS = 500;

/* ── 纯函数（供单测） ─────────────────────────────────────────── */

export interface Pt { x: number; y: number }

/** 视口内夹取（顶让导航、底让工具栏、左右最小 8px） */
export function clampPos(p: Pt, w: number, vw: number, vh: number, bottomSafe = 90): Pt {
  const half = w / 2;
  return {
    x: Math.min(Math.max(p.x, EDGE_PAD + half), Math.max(EDGE_PAD + half, vw - EDGE_PAD - half)),
    y: Math.min(Math.max(p.y, TOP_SAFE + half), Math.max(TOP_SAFE + half, vh - bottomSafe - half)),
  };
}

/** 是否贴边（球心距左/右边缘 ≤56px） */
export function nearEdge(p: Pt, vw: number): boolean {
  return p.x <= SNAP_DIST || vw - p.x <= SNAP_DIST;
}

/** 吸附：贴边时 x 钉到边缘留白处；不贴边原样返回 */
export function snapPos(p: Pt, w: number, vw: number): Pt {
  if (!nearEdge(p, vw)) return p;
  return { x: p.x <= vw / 2 ? EDGE_PAD + w / 2 : vw - EDGE_PAD - w / 2, y: p.y };
}

/** 同侧冲突错开：两球同侧且垂直间距 <50px → 各让 25px */
export function spread(a: Pt, b: Pt, vw: number): [Pt, Pt] {
  const sameSide = (a.x <= vw / 2 && b.x <= vw / 2) || (a.x > vw / 2 && b.x > vw / 2);
  if (!sameSide || Math.abs(a.y - b.y) >= SAME_SIDE_GAP) return [a, b];
  const mid = (a.y + b.y) / 2;
  const upFirst = a.y <= b.y;
  return [
    { x: a.x, y: upFirst ? mid - SPREAD : mid + SPREAD },
    { x: b.x, y: upFirst ? mid + SPREAD : mid - SPREAD },
  ];
}

/** 中文名拼音首字母：英文/数字直接取首字母；汉字按 23 个声母段代表字分段
 * （localeCompare('zh-Hans-CN') 即按拼音比较，无需第三方拼音库）。
 * 算法：找到第一个「大于 ch」的代表字，返回它前一个字母段（代表字取各段
 * 最小音节+一声，保证段内所有字 ≥ 代表字）。段字母：A-Z 去掉 I/U/V。 */
const PY_SEG = ['A','B','C','D','E','F','G','H','J','K','L','M','N','O','P','Q','R','S','T','W','X','Y','Z'];
const PY_REP = '啊八擦搭而发嘎哈机喀垃妈拿哦啪期然撒塌挖昔压匝';
export function pinyinInitial(name: string): string {
  const ch = (name ?? '').trim().charAt(0);
  if (!ch) return '#';
  const up = ch.toUpperCase();
  if (up >= 'A' && up <= 'Z') return up;
  for (let i = 0; i < PY_SEG.length; i++) {
    if (ch.localeCompare(PY_REP[i], 'zh-Hans-CN') < 0) return i === 0 ? 'A' : PY_SEG[i - 1];
  }
  return 'Z';
}

/** 功能菜单分区：置顶区（含默认项）+ 拼音 A→Z 分区。
 *  返回有序数组 [{letter, items}]，letter 为空串表示置顶区。 */
export function partitionPanels<T extends { title: string }>(
  items: T[], isPinned: (it: T) => boolean,
): { letter: string; items: T[] }[] {
  const cmp = new Intl.Collator('zh-Hans-CN');
  const pins = items.filter(isPinned).sort((a, b) => cmp.compare(a.title, b.title));
  const rest = items.filter((x) => !isPinned(x));
  const byLetter = new Map<string, T[]>();
  for (const it of rest) {
    const L = pinyinInitial(it.title);
    if (!byLetter.has(L)) byLetter.set(L, []);
    byLetter.get(L)!.push(it);
  }
  const out: { letter: string; items: T[] }[] = [];
  if (pins.length) out.push({ letter: '', items: pins });
  [...byLetter.keys()].sort((a, b) => (a === '#' ? 1 : b === '#' ? -1 : cmp.compare(a, b)))
    .forEach((L) => out.push({ letter: L, items: byLetter.get(L)! }));
  return out;
}

/** 分页切片 */
export function pageSlice<T>(list: T[], page: number, size: number): T[] {
  return list.slice(0, Math.max(1, page) * size);
}

/** 面板锚定球的几何（2026-12-07 小陈定稿：球在哪，面板就在哪弹出，球保持原位不挪动）。
 *  - 球在右半屏 → 面板向左展开，面板右缘贴球左缘留 GAP；球在左半屏 → 向右展开；
 *  - 垂直方向：面板中心尽量对齐球心，越界则钳回屏内（顶让 TOP_SAFE、底让 bottomSafe）；
 *  - 展开瞬间计算一次，之后拖球面板不跟随（锚定不实时）。
 *  返回面板 left/top（overlay absolute 坐标，即视口坐标）。 */
export const PANEL_GAP = 6;
export function panelGeom(
  ball: Pt,
  panelW: number,
  panelH: number,
  vw: number,
  vh: number,
  bottomSafe = 90,
  gap = PANEL_GAP,
): Pt {
  const ballLeft = ball.x - BALL / 2;
  const ballRight = ball.x + BALL / 2;
  // 球在右半屏 → 面板在其左侧：面板右缘 = 球左缘 - gap
  const leftWhenRight = ballLeft - gap - panelW;
  // 球在左半屏 → 面板在其右侧：面板左缘 = 球右缘 + gap
  const leftWhenLeft = ballRight + gap;
  const left = ball.x > vw / 2 ? leftWhenRight : leftWhenLeft;
  // 垂直：面板顶部往下 1/4 的位置对准球心（2026-12-07 小陈定稿：
  // 点面板时手指多按上半部分内容，锚点取 1/4 处让面板整体偏上、上半区更好按）
  const top = ball.y - panelH / 4;
  const minTop = TOP_SAFE;
  const maxTop = vh - bottomSafe - panelH;
  const clampedY = Math.min(Math.max(top, minTop), Math.max(minTop, maxTop));
  // 防重叠（2026-12-07 功能面板在右缘被球压入面板 → 面板必须整体落在球外侧）：
  // 球在右半屏 → 面板右缘 ≤ 球左缘-gap，放不下则整体左推（面板可更靠内，不压球）；
  // 球在左半屏 → 面板左缘 ≥ 球右缘+gap，放不下则整体右推。
  const maxX = vw - EDGE_PAD - panelW;
  const x = ball.x > vw / 2
    ? Math.min(left, ballLeft - gap - panelW)
    : Math.max(left, ballRight + gap);
  return { x: Math.min(Math.max(x, EDGE_PAD), Math.max(EDGE_PAD, maxX)), y: clampedY };
}

/** 会话过滤（排除桌宠/小屋会话）+ 搜索 */
export function visibleSessions(
  sessions: { id: string; kind?: string; title: string; pinned?: boolean; messages?: { content?: string }[] }[],
  q: string,
): typeof sessions {
  const vis = sessions.filter((s) => s.kind !== 'pet' && !String(s.id ?? '').startsWith('house-'));
  const k = q.trim().toLowerCase();
  if (!k) return vis;
  return vis.filter((s) =>
    `${s.title} ${s.messages?.[0]?.content ?? ''}`.toLowerCase().includes(k));
}

/* ── 拖拽引擎 hook ────────────────────────────────────────────── */

interface DragState { id: number; sx: number; sy: number; ox: number; oy: number; moved: boolean }

function useFabDrag(key: string, ballRef: React.RefObject<HTMLDivElement | null>, onMoved: () => void, defaultRow = 0) {
  const [pos, setPos] = useState<Pt>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(POS_KEY) ?? '{}') as Record<string, Pt>;
      if (saved[key] && Number.isFinite(saved[key].x) && Number.isFinite(saved[key].y)) {
        // 兜底钳制：历史保存位可能超出当前视口（旋转/窄屏），先拉回屏内防「球点不到」
        return clampPos(saved[key], BALL, window.innerWidth, window.innerHeight);
      }
    } catch { /* 忽略坏数据 */ }
    // 默认落位：右缘纵向错开（dir 在上、act 在下 58px），避免两球同点重叠
    return { x: window.innerWidth - 60, y: window.innerHeight * 0.55 + defaultRow * 58 };
  });
  const [dragging, setDragging] = useState(false);
  const [tucked, setTucked] = useState(false);
  const drag = useRef<DragState | null>(null);
  const tuckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 面板抽屉打开中（外部注入，tuck 禁用）：ref 避免 armTuck 闭包重建 */
  const panelOpenRef = useRef(false);
  const setPanelOpenRef = useCallback((v: boolean) => { panelOpenRef.current = v; }, []);
  const posRef = useRef(pos);
  posRef.current = pos;

  const save = useCallback((p: Pt) => {
    try {
      const all = JSON.parse(localStorage.getItem(POS_KEY) ?? '{}') as Record<string, Pt>;
      all[key] = p;
      localStorage.setItem(POS_KEY, JSON.stringify(all));
    } catch { /* 忽略 */ }
  }, [key]);

  const armTuck = useCallback(() => {
    if (tuckTimer.current) clearTimeout(tuckTimer.current);
    tuckTimer.current = setTimeout(() => {
      const el = ballRef.current;
      const p = posRef.current;
      // 仅贴边（且不在拖拽中、面板抽屉未开）才半隐藏；面板打开时保持完整可见
      if (el && !drag.current && !panelOpenRef.current && nearEdge(p, window.innerWidth)) setTucked(true);
    }, TUCK_MS);
  }, [ballRef, panelOpenRef]);

  const disarmTuck = useCallback(() => {
    if (tuckTimer.current) { clearTimeout(tuckTimer.current); tuckTimer.current = null; }
    setTucked(false);
  }, []);

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    drag.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: posRef.current.x, oy: posRef.current.y, moved: false };
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    setDragging(true);
    setTucked(false);
    disarmTuck();
    if (navigator.vibrate) try { navigator.vibrate(8); } catch { /* 忽略 */ }
  }, [disarmTuck]);

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) <= CLICK_SLOP) return;
    d.moved = true;
    setPos(clampPos({ x: d.ox + dx, y: d.oy + dy }, BALL, window.innerWidth, window.innerHeight));
  }, []);

  const endDrag = useCallback((e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (d.moved) {
      const snapped = snapPos(clampPos({ x: posRef.current.x, y: posRef.current.y }, BALL, window.innerWidth, window.innerHeight), BALL, window.innerWidth);
      setPos(snapped);
      save(snapped);
      onMoved();
      armTuck();
    }
    return d.moved; // false = 视为点击
  }, [armTuck, onMoved, save]);

  useEffect(() => { armTuck(); return () => { if (tuckTimer.current) clearTimeout(tuckTimer.current); }; }, [armTuck]);

  return { pos, setPos, save, dragging, tucked, disarmTuck, armTuck, setPanelOpen: setPanelOpenRef, handlers: { onPointerDown, onPointerMove, onPointerUp: endDrag, onPointerCancel: endDrag } };
}

/* ── 会话菜单（复用侧栏能力：置顶/重命名/清空/删除/工作区） ───── */

function SessionActionSheet(props: {
  sessionId: string | null;
  /** 触发位置（⋮ 按钮或长按点的视口坐标）：菜单贴它弹出，不再从屏幕底部升 */
  anchor?: { x: number; y: number } | null;
  onClose: () => void;
  onRename: (id: string) => void;
  onWorkspace: (id: string) => void;
}) {
  const sessions = useSessionStore((s) => s.sessions);
  const [confirmDel, setConfirmDel] = useState(false);
  const togglePin = useSessionStore((s) => s.togglePinSession);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const s = sessions.find((x) => x.id === props.sessionId);
  if (!props.sessionId || !s) return null;
  const title = s.title !== '新会话' ? s.title : (s.messages?.[0]?.content?.slice(0, 18) ?? '新会话');
  const act = (fn: () => void) => () => { fn(); props.onClose(); };
  // 锚点定位：菜单中心贴触发点，触边内收（视口坐标 → overlay absolute）
  const AW = 208; const AH = 236; // 近似尺寸，用于夹取
  const ax = Math.min(Math.max(props.anchor?.x ?? window.innerWidth / 2, AW / 2 + 8), window.innerWidth - AW / 2 - 8);
  const ay = Math.min(Math.max(props.anchor?.y ?? window.innerHeight / 2, AH / 2 + 70), window.innerHeight - AH / 2 - 96);
  // 2026-12-07 修复：不再 portal 到 #plite-overlay-root——目录面板渲染在 overlay-global
  // 容器（与 overlay-root 同为 fixed z-60，但 DOM 靠后），portal 过去的菜单会被面板盖住。
  // 改为内联渲染在面板之后（同一 fixed 定位上下文，z-70/71 盖过面板 z-55）。
  return (
    <>
      <div className="forb-mask" onClick={props.onClose} />
      <div className="forb-sheet forb-sheet-float" role="menu" aria-label="会话操作"
        style={{ left: ax - AW / 2, top: ay - AH / 2, width: AW }}>
        <div className="forb-sheet-title">{title}</div>
        <div className="forb-sheet-grid">
          <button type="button" className="forb-cell" onClick={act(() => togglePin(s.id))}>
            <span className="forb-cell-ic"><PinIcon filled={s.pinned} /></span>
            <span className="forb-cell-lb">{s.pinned ? '取消置顶' : '置顶'}</span>
          </button>
          <button type="button" className="forb-cell" onClick={act(() => props.onRename(s.id))}>
            <span className="forb-cell-ic"><PencilIcon /></span><span className="forb-cell-lb">重命名</span>
          </button>
          <button type="button" className="forb-cell" onClick={act(() => props.onWorkspace(s.id))}>
            <span className="forb-cell-ic"><FolderIcon /></span><span className="forb-cell-lb">工作目录</span>
          </button>
          <button
            type="button"
            className="forb-cell danger"
            onClick={() => {
              if (!confirmDel) {
                setConfirmDel(true);
                return;
              }
              deleteSession(s.id);
              props.onClose();
            }}
          >
            <span className="forb-cell-ic"><TrashIcon /></span>
            <span className="forb-cell-lb">{confirmDel ? '确认删除？' : '删除'}</span>
          </button>
        </div>
        <button type="button" className="forb-sheet-cancel" onClick={props.onClose}>取消</button>
      </div>
    </>
  );
}

/* ── 对话目录面板 ─────────────────────────────────────────────── */

function DirectoryPanel(props: { onClose: () => void; onLeft: boolean; anchor: Pt; open: boolean }) {
  const sessions = useSessionStore((s) => s.sessions);
  const activeId = useSessionStore((s) => s.activeId);
  const runningLoops = useSessionStore((s) => s.runningLoops);
  const setActive = useSessionStore((s) => s.setActive);
  const createSession = useSessionStore((s) => s.createSession);
  const renameSession = useSessionStore((s) => s.renameSession);
  const [q, setQ] = useState('');
  const [size, setSize] = useState<number>(() => {
    const v = Number(localStorage.getItem(PAGE_KEY));
    return v === 20 || v === 50 ? v : PAGE_DEFAULT;
  });
  const [page, setPage] = useState(1);
  const [menuFor, setMenuFor] = useState<{ id: string; anchor: { x: number; y: number } } | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [wsFor, setWsFor] = useState<string | null>(null);
  const setSessionWorkspace = useSessionStore((s) => s.setSessionWorkspace);
  const setSessionLinkedWorkspaces = useSessionStore((s) => s.setSessionLinkedWorkspaces);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressFired = useRef(false);
  const pressPt = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => { setPage(1); }, [q, size]);
  // 面板关闭时重置页码，避免下次打开仍停在大页码（单页显示不全）
  useEffect(() => { if (!props.open) setPage(1); }, [props.open]);

  const all = useMemo(() => visibleSessions(sessions, q), [sessions, q]);
  const pinned = useMemo(() => all.filter((s) => s.pinned), [all]);
  const normal = useMemo(() => all.filter((s) => !s.pinned), [all]);
  const shown = useMemo(() => (q.trim() ? normal : pageSlice(normal, page, size)), [normal, q, page, size]);
  const hasMore = !q.trim() && normal.length > page * size;

  const titleOf = (id: string) => {
    const s = sessions.find((x) => x.id === id);
    return s ? (s.title !== '新会话' ? s.title : (s.messages?.[0]?.content?.slice(0, 18) ?? '新会话')) : id;
  };

  // 触底自动翻页（W0-L4 根因修复：哨兵随 hasMore 与面板展开条件挂载，依赖 [hasMore, props.open]）
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!hasMore || !props.open) return;
    const el = sentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      // 搜索态/无更多时不翻页；rootMargin 提前 60px 预加载，滚动接近底部即触发
      if (entries[0]?.isIntersecting && hasMoreRef.current) setPage((p) => p + 1);
    }, { root: el.closest('.forb-list'), rootMargin: '60px' });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, props.open]);
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;

  const row = (s: (typeof all)[number]) => {
    const running = Boolean(runningLoops[s.id]);
    const title = s.title !== '新会话' ? s.title : (s.messages?.[0]?.content?.slice(0, 18) ?? '新会话');
    return (
      <div
        key={s.id}
        className={`forb-item${s.id === activeId ? ' active' : ''}`}
        role="button" tabIndex={0}
        onClick={() => {
          if (pressFired.current) { pressFired.current = false; return; } // 长按后的 click 不切会话
          setActive(s.id); props.onClose();
        }}
        onKeyDown={(e) => { if (e.key === 'Enter') { setActive(s.id); props.onClose(); } }}
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest('.forb-kebab')) return;
          pressFired.current = false;
          pressPt.current = { x: e.clientX, y: e.clientY };
          pressTimer.current = setTimeout(() => { pressFired.current = true; setMenuFor({ id: s.id, anchor: { x: pressPt.current?.x ?? window.innerWidth / 2, y: pressPt.current?.y ?? window.innerHeight / 2 } }); if (navigator.vibrate) try { navigator.vibrate(12); } catch { /* 忽略 */ } }, PRESS_MS);
        }}
        onPointerUp={() => { if (pressTimer.current) { clearTimeout(pressTimer.current); pressTimer.current = null; } }}
        onPointerLeave={() => { if (pressTimer.current) { clearTimeout(pressTimer.current); pressTimer.current = null; } }}
      >
        <span className="forb-item-title">{title}</span>
        {running && <span className="forb-run"><i />执行中</span>}
        {s.pinned && <span className="forb-pin-tag">置顶</span>}
        <span className="forb-item-count">{s.messages?.length ?? 0}</span>
        <button type="button" className="forb-kebab" aria-label={`会话操作 ${title}`}
          onClick={(e) => { e.stopPropagation(); const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setMenuFor({ id: s.id, anchor: { x: r.left - 8, y: r.top + r.height / 2 } }); }}>⋮</button>
      </div>
    );
  };

  return (
    <>
      <div className={`forb-pop forb-dir${props.onLeft ? ' pop-left' : ' pop-right'}`} style={{ ...panelStyle(props.anchor, DIR_W(window.innerWidth), Math.min(540, window.innerHeight * 0.74)), width: DIR_W(window.innerWidth) }} role="dialog" aria-label="对话目录">
        <div className="forb-pop-head">
          <b>对话目录</b>
          <span className="forb-hd-info">{q.trim() ? `搜索 ${all.length} 条` : `已加载 ${Math.min(page * size, normal.length)} / ${normal.length}`}</span>
          <button type="button" className="forb-hd-btn" onClick={() => { createSession(); props.onClose(); }}>＋ 新建</button>
        </div>
        <div className="forb-search">
          <input type="search" placeholder="搜索会话标题 / 首条消息…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="搜索会话" />
          <select
            value={size}
            onChange={(e) => {
              const next = Number(e.target.value);
              setSize(next);
              try { localStorage.setItem(PAGE_KEY, String(next)); } catch { /* 静默 */ }
            }}
            aria-label="每页条数"
            className="forb-pagesize"
          >
            {[10, 20, 50].map((n) => <option key={n} value={n}>{n}条/页</option>)}
          </select>
        </div>
        <div className="forb-list" ref={listRef}>
          {pinned.length > 0 && <div className="forb-sec">置顶</div>}
          {pinned.map(row)}
          {pinned.length > 0 && <div className="forb-sec">全部会话</div>}
          {all.length === 0 && <div className="forb-empty">{q.trim() ? '无匹配会话' : '尚无对话记录'}</div>}
          {shown.map(row)}
          {hasMore && (
            <button type="button" className="forb-loadmore" onClick={() => setPage((p) => p + 1)}>
              加载下一页（{size} 条）▾
            </button>
          )}
          {/* 触底哨兵：进入视口自动翻页（rootMargin 60px 预加载） */}
          {hasMore && <div className="forb-sentinel" ref={sentinelRef} aria-hidden="true" />}
        </div>
      </div>
      {menuFor && (
        <SessionActionSheet
          sessionId={menuFor.id}
          anchor={menuFor.anchor}
          onClose={() => setMenuFor(null)}
          onRename={(id) => { setRenaming({ id, value: titleOf(id) }); setMenuFor(null); }}
          onWorkspace={(id) => { setWsFor(id); setMenuFor(null); }}
        />
      )}
      {wsFor && (
        <WorkspacePicker
          session={{
            id: wsFor,
            title: titleOf(wsFor),
            workspaceId: sessions.find((x) => x.id === wsFor)?.workspaceId,
            linkedWorkspaceIds: sessions.find((x) => x.id === wsFor)?.linkedWorkspaceIds,
          }}
          onPick={(workspaceId) => { setSessionWorkspace(wsFor, workspaceId); setWsFor(null); setMenuFor(null); }}
          onToggleLinked={(wid) => {
            const s = sessions.find((x) => x.id === wsFor);
            if (!s) return;
            const cur = s.linkedWorkspaceIds ?? [];
            setSessionLinkedWorkspaces(wsFor, cur.includes(wid) ? cur.filter((x) => x !== wid) : [...cur, wid].slice(0, 3));
          }}
          onClose={() => setWsFor(null)}
        />
      )}
      {renaming && (
        <div className="forb-dlg" role="dialog" aria-label="重命名会话">
          <div className="forb-dlg-bg" onClick={() => setRenaming(null)} />
          <div className="forb-dlg-box">
            <h5>重命名会话</h5>
            <input
              value={renaming.value}
              autoFocus
              onChange={(e) => setRenaming({ id: renaming.id, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { renameSession(renaming.id, renaming.value.trim() || '新会话'); setRenaming(null); }
                else if (e.key === 'Escape') setRenaming(null);
              }}
            />
            <div className="forb-dlg-row">
              <button type="button" onClick={() => setRenaming(null)}>取消</button>
              <button type="button" className="pri" onClick={() => { const v = renaming.value.trim(); if (v) renameSession(renaming.id, v); setRenaming(null); }}>保存</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/* ── 功能菜单面板（2026-12-07 小陈修订：无图标、不分「常用/更多」，
 * 直列右侧面板全部入口，纯文字行，面板内上下滚动） ────────────── */

/** panels.json 条目（构建期生成，见 build-plugins.mjs writePanelIndex） */
interface PanelEntry { id: string; title: string; order: number }

/** 运行时 panel 槽位条目（宿主 __PLITE_PANEL_INDEX__ 返回，含外部插件）。
 * 与 panels.json 的 PanelEntry 同构；id 统一映射为 `<pluginId>.<component>`（与
 * panels.json 的 id 约定、以及置顶/角标 key 完全一致，跨刷新可复用）。 */
interface RuntimePanelEntry { pluginId: string; component: string; title?: string; order?: number }

/** 拉取右侧面板全量清单（**合并**构建期 panels.json 与运行时注册表）：
 * - panels.json：本地 PLUGIN_LIST 面板（构建期静态快照，零成本兜底）；
 * - 运行时 __PLITE_PANEL_INDEX__（宿主 main.tsx 挂载）：panel 槽位的运行时注册表，
 *   包含**外部插件**（商城安装、module 指向 /ext-plugins/）的面板贡献——构建期
 *   panels.json 不含它们，这正是「快捷功能菜单缺外部插件」的根因。
 * 合并策略：以运行时清单为准（权威），缺失时回退 panels.json；两者都取不到返回空，
 * 由内置 BUILTIN_PANELS 兜底。失败返回空数组。 */
export async function fetchPanelList(): Promise<PanelEntry[]> {
  const out = new Map<string, PanelEntry>();
  // 1) 运行时注册表（含外部插件面板）优先
  try {
    const idx = (globalThis as Record<string, unknown>).__PLITE_PANEL_INDEX__ as
      | (() => RuntimePanelEntry[])
      | undefined;
    if (typeof idx === 'function') {
      for (const e of idx() ?? []) {
        if (!e?.component) continue;
        const key = `${e.pluginId}.${e.component}`;
        out.set(key, { id: key, title: e.title ?? e.pluginId, order: e.order ?? 0 });
      }
    }
  } catch { /* 桥未就绪/抛错：走静态 panels.json 兜底 */ }
  // 2) panels.json（本地面板补充；未命中运行时清单的内置面板也保留）
  if (out.size === 0) {
    try {
      const r = await fetch('/plugins/panels.json', { cache: 'no-store' });
      if (r.ok) {
        const d = (await r.json()) as { panels?: PanelEntry[] };
        for (const p of d.panels ?? []) {
          const key = p.id;
          if (!out.has(key)) out.set(key, p);
        }
      }
    } catch { /* 忽略 */ }
  }
  return [...out.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/** 构建期内置的面板清单（build-plugins.mjs 注入）：打开功能菜单零请求直接渲染。
 * 未注入时（理论不发生，构建脚本保证）回退空数组。 */
const BUILTIN_PANELS_UNSET = (globalThis as Record<string, unknown>).BUILTIN_PANELS as PanelEntry[] | undefined;
const BUILTIN_PANELS: { id: string; title: string; order: number }[] = [];
const FALLBACK_PANELS: PanelEntry[] = BUILTIN_PANELS_UNSET ?? BUILTIN_PANELS;

/* ── 功能菜单数据层：点击数 + 手动置顶（cap.kv 单 key，fire-and-forget） ── */

/** 点击数：{ 面板id: 次数 }。内存为事实源，异步回写 kv；kv 不可用静默降级。 */
let actClicks: Record<string, number> = {};
let actClicksLoaded = false;
let actClicksWriteTimer: ReturnType<typeof setTimeout> | null = null;

/** 读点击数（先内存；未加载时同步返回空由组件拉取） */
export function getActClicks(): Record<string, number> { return actClicks; }

/** 拉取点击数全量（展开面板时调用一次）。失败 → 全部视为已用（{}，不标红）。 */
export async function loadActClicks(): Promise<Record<string, number>> {
  if (actClicksLoaded) return actClicks;
  try {
    const r = await fetch(`${SRV.kv}/get?namespace=chat-lite&key=${ACT_CLICKS_KEY}`, { credentials: 'include' });
    if (r.ok) {
      const j = (await r.json()) as { value?: Record<string, number> };
      actClicks = (j?.value && typeof j.value === 'object') ? j.value : {};
    }
  } catch { actClicks = {}; }
  actClicksLoaded = true;
  return actClicks;
}

/** 点击 +1：内存立即生效（角标即时变数字），500ms 防抖合并回写 kv。 */
export function bumpActClick(id: string): number {
  actClicks = { ...actClicks, [id]: (actClicks[id] ?? 0) + 1 };
  if (actClicksWriteTimer) clearTimeout(actClicksWriteTimer);
  actClicksWriteTimer = setTimeout(() => {
    void fetch(`${SRV.kv}/set`, {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ namespace: 'chat-lite', key: ACT_CLICKS_KEY, value: actClicks }),
    }).catch(() => { /* fire-and-forget：kv 不可用不影响 UI */ });
  }, 500);
  return actClicks[id];
}

/** 重置点击数（管理工具条「重置点击数」按钮） */
export function resetActClicks(): void {
  actClicks = {};
  if (actClicksWriteTimer) { clearTimeout(actClicksWriteTimer); actClicksWriteTimer = null; }
  void fetch(`${SRV.kv}/set`, {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ namespace: 'chat-lite', key: ACT_CLICKS_KEY, value: actClicks }),
  }).catch(() => { /* 忽略 */ });
}

/** 手动置顶集合（kv：chat-lite/act-pinned；不设上限；默认含固定操作两项） */
let actPinned: string[] = [...DEFAULT_PINNED];
let actPinnedLoaded = false;

export function getActPinned(): string[] { return actPinned; }

export async function loadActPinned(): Promise<string[]> {
  if (actPinnedLoaded) return actPinned;
  try {
    const r = await fetch(`${SRV.kv}/get?namespace=chat-lite&key=${ACT_PINNED_KEY}`, { credentials: 'include' });
    if (r.ok) {
      const j = (await r.json()) as { value?: string[] };
      actPinned = Array.isArray(j?.value) ? j.value.filter((x) => typeof x === 'string') : [...DEFAULT_PINNED];
    }
  } catch { actPinned = [...DEFAULT_PINNED]; }
  actPinnedLoaded = true;
  return actPinned;
}

export function setActPinned(next: string[]): void {
  actPinned = [...new Set(next)];
  void fetch(`${SRV.kv}/set`, {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ namespace: 'chat-lite', key: ACT_PINNED_KEY, value: actPinned }),
  }).catch(() => { /* fire-and-forget */ });
}

export function toggleActPinned(id: string): boolean {
  const next = actPinned.includes(id) ? actPinned.filter((x) => x !== id) : [...actPinned, id];
  setActPinned(next);
  return actPinned.includes(id);
}

/* ── 单球 ─────────────────────────────────────────────────────── */
function Orb(props: {
  kind: 'dir' | 'act';
  open: boolean;
  /** 右侧面板抽屉打开中：球不半隐藏（保持完整可见可点） */
  panelDrawerOpen?: boolean;
  onToggle: () => void;
  children: (ballY: number, onLeft: boolean, anchor: Pt) => React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const drag = useFabDrag(props.kind, ref, () => undefined, props.kind === 'act' ? 1 : 0);
  useEffect(() => { drag.setPanelOpen?.(!!props.panelDrawerOpen); }, [drag, props.panelDrawerOpen]);
  const { pos } = drag;
  const onLeft = pos.x <= window.innerWidth / 2;
  // 面板展开时球保持原位（不挪动、不贴面板）——面板锚定球旁弹出（panelGeom），球在哪面板在哪
  const bx = pos.x;
  const by = pos.y;
  const style: React.CSSProperties = {
    left: bx - BALL / 2,
    top: by - BALL / 2,
    width: BALL,
    height: BALL,
    ...(props.open ? {} : drag.tucked ? { transform: `translateX(${onLeft ? -TUCK_RATIO * BALL : TUCK_RATIO * BALL}px)` } : {}),
  };
  return (
    <>
      <div
        ref={ref}
        className={`forb-ball forb-${props.kind}${drag.dragging ? ' dragging' : ''}${drag.tucked ? ' tucked' : ''}${props.open ? ' open panel-open' : ''}${onLeft ? ' at-left' : ' at-right'}`}
        style={style}
        role="button" tabIndex={0}
        aria-label={props.kind === 'dir' ? '对话目录' : '功能菜单'}
        {...drag.handlers}
        onPointerUp={(e) => { const moved = drag.handlers.onPointerUp(e); if (!moved) props.onToggle(); }}
        onPointerCancel={(e) => { drag.handlers.onPointerCancel(e); }}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onToggle(); } }}
      >
        <span className="forb-grip" />
        <span className="forb-ic">{props.kind === 'dir' ? <DialogIcon /> : <PlusIcon />}</span>
        {props.kind === 'dir' && <span className="forb-dot" />}
      </div>
      {props.open && props.children(by, onLeft, { x: bx, y: by })}
    </>
  );
}

/* ── 出口组件 ─────────────────────────────────────────────────── */

/** 面板锚定球旁的内联定位（球在哪，面板在哪展开；展开瞬间定住不实时跟随） */
function panelStyle(anchor: Pt, panelW: number, panelH: number): React.CSSProperties {
  const g = panelGeom(anchor, panelW, panelH, window.innerWidth, window.innerHeight);
  return { left: g.x, top: g.y, right: 'auto' };
}

const DESKTOP_ORBS_KEY = 'chat-lite.fab.desktop.v1';
const FORB_NARROW_QUERY = '(max-width: 768px), (hover: none) and (pointer: coarse)';

function readForbVisible(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (localStorage.getItem(DESKTOP_ORBS_KEY) === '1') return true;
  } catch { /* 静默 */ }
  return window.matchMedia ? window.matchMedia(FORB_NARROW_QUERY).matches : false;
}

export function FloatingOrbs() {
  // W1-L1：桌面宽屏已有常驻左右栏，默认隐藏冗余双悬浮球；窄屏/触屏常驻，桌面可经 localStorage 显式开启
  const [visible, setVisible] = useState(readForbVisible);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia(FORB_NARROW_QUERY);
    const sync = () => setVisible(readForbVisible());
    mql.addEventListener?.('change', sync);
    window.addEventListener('storage', sync);
    return () => {
      mql.removeEventListener?.('change', sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  const [openDir, setOpenDir] = useState(false);
  const [openAct, setOpenAct] = useState(false);
  const createSession = useSessionStore((s) => s.createSession);

  // 右侧面板抽屉打开期间保持悬浮球可见（豁免宿主 drawer-open 隐藏规则，见 src/styles.css），
  // 方便随时切回功能菜单/收起（2026-12-08 小陈要求）。
  const [panelDrawerOpen, setPanelDrawerOpen] = useState(
    () => (window as unknown as Record<string, unknown>)[CHANNEL_DRAWER_STATE] === 'panel',
  );
  useEffect(() => {
    const onDrawer = (e: Event) => setPanelDrawerOpen((e as CustomEvent<string>).detail === 'panel');
    window.addEventListener(CHANNEL_DRAWER_EVENT, onDrawer);
    return () => window.removeEventListener(CHANNEL_DRAWER_EVENT, onDrawer);
  }, []);

  // 全局互斥：开一个收另一个
  const toggleDir = useCallback(() => { setOpenDir((v) => { if (!v) setOpenAct(false); return !v; }); }, []);
  const toggleAct = useCallback(() => { setOpenAct((v) => { if (!v) setOpenDir(false); return !v; }); }, []);

  // 点面板外收起
  useEffect(() => {
    if (!openDir && !openAct) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('.forb-ball') || t.closest('.forb-pop') || t.closest('.forb-sheet') || t.closest('.forb-dlg-box')) return;
      setOpenDir(false); setOpenAct(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [openDir, openAct]);

  /** 面板直达：写抽屉态 + 派发 drawer/panel 意图事件（notification-center requestPanel 同链路） */
  const openPanel = useCallback((title: string) => {
    const w = window as unknown as Record<string, unknown>;
    w[CHANNEL_DRAWER_STATE] = 'panel';
    window.dispatchEvent(new CustomEvent(CHANNEL_DRAWER_EVENT, { detail: 'panel' }));
    window.dispatchEvent(new CustomEvent(CHANNEL_PANEL_INTENT, { detail: { slot: 'panel', title } }));
  }, []);

  // 功能菜单数据：初值=构建期内置清单（零请求），打开后异步刷新为最新 panels.json；
  // 拉取失败/为空时保留内置清单，不再出现「加载中…」空转。
  const [panels, setPanels] = useState<PanelEntry[]>(FALLBACK_PANELS);
  // 点击数 / 手动置顶（kv）。version 只做「强制重渲染」的递增计数。
  const [clicks, setClicks] = useState<Record<string, number>>({});
  const [pinnedList, setPinnedList] = useState<string[]>([...DEFAULT_PINNED]);
  const [dataVersion, setDataVersion] = useState(0);
  const [managing, setManaging] = useState(false);
  const [q, setQ] = useState('');
  // 长按唤起的置顶菜单：{ id, 标题, 视口锚点 }
  const [menuFor, setMenuFor] = useState<{ id: string; title: string; x: number; y: number } | null>(null);
  useEffect(() => {
    if (!openAct) return;
    let alive = true;
    void fetchPanelList().then((list) => { if (alive && list.length) setPanels(list); });
    void loadActClicks().then((m) => { if (alive) { setClicks({ ...m }); setDataVersion((v) => v + 1); } });
    void loadActPinned().then((l) => { if (alive) { setPinnedList([...l]); setDataVersion((v) => v + 1); } });
    return () => { alive = false; };
  }, [openAct]);
  // 展开面板默认进普通模式；搜索态在管理模式下无意义，切模式时清空
  useEffect(() => { if (openAct) { setManaging(false); setQ(''); } }, [openAct]);

  const actActions = useMemo(() => ([
    { key: 'act-new', label: '新建会话', run: () => { createSession(); setOpenAct(false); } },
    // 「关闭面板」：把右侧面板抽屉收到 'none'（2026-12-09 小陈要求替换原「发通知」）。
    { key: 'act-closepanel', label: '关闭面板', run: () => {
      const w = window as unknown as Record<string, unknown>;
      w[CHANNEL_DRAWER_STATE] = 'none';
      window.dispatchEvent(new CustomEvent(CHANNEL_DRAWER_EVENT, { detail: 'none' }));
      setOpenAct(false);
    } },
    // 「打开面板」：切到右侧面板抽屉（等同点顶栏面板按钮），但不收起悬浮球面板——
    // 方便从面板一键切回其他功能或收起（2026-12-08 小陈提出）。
    { key: 'act-openpanel', label: '打开面板', run: () => {
      const w = window as unknown as Record<string, unknown>;
      w[CHANNEL_DRAWER_STATE] = 'panel';
      window.dispatchEvent(new CustomEvent(CHANNEL_DRAWER_EVENT, { detail: 'panel' }));
    } },
  ]), [createSession]);

  /** 统一条目模型：固定操作 + 面板清单，供分区/搜索/角标共用 */
  const allEntries = useMemo(() => ([
    ...actActions.map((a) => ({ id: a.key, title: a.label, action: a.run })),
    ...panels.map((p) => ({ id: p.id, title: p.title, action: () => { openPanel(p.title); setOpenAct(false); } })),
  ]), [actActions, panels, openPanel]);

  const filtered = useMemo(() => {
    const k = q.trim().toLowerCase();
    if (!k) return allEntries;
    return allEntries.filter((e) => e.title.toLowerCase().includes(k) || pinyinInitial(e.title).toLowerCase() === k);
  }, [allEntries, q]);

  const sections = useMemo(() => partitionPanels(filtered, (e) => pinnedList.includes(e.id)), [filtered, pinnedList, dataVersion]);

  // 右侧字母导航（2026-12-09 v6）：仅拼音分区（置顶区无字母不进导航）
  const navLetters = useMemo(() => sections.map((s) => s.letter).filter((l): l is string => !!l), [sections]);
  const actScrollRef = useRef<HTMLDivElement | null>(null);
  const [curLetter, setCurLetter] = useState('');
  const jumpToLetter = useCallback((L: string) => {
    const el = actScrollRef.current?.querySelector<HTMLElement>(`[data-letter="${L}"]`);
    el?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, []);
  const onActScroll = useCallback(() => {
    const box = actScrollRef.current;
    if (!box) return;
    const top = box.getBoundingClientRect().top;
    let cur = '';
    box.querySelectorAll<HTMLElement>('[data-letter]').forEach((el) => {
      if (el.getBoundingClientRect().top - top <= 10) cur = el.dataset.letter || '';
    });
    setCurLetter(cur);
  }, []);

  /** 轻点格子：管理模式=切换置顶；普通模式=执行动作并 +1（角标红点→数字） */
  const onCellActivate = useCallback((id: string, _title: string, action: () => void) => {
    if (managing) { toggleActPinned(id); setPinnedList([...getActPinned()]); setDataVersion((v) => v + 1); return; }
    if (!DEFAULT_PINNED.includes(id) && !id.startsWith('act-')) bumpActClick(id);
    setClicks({ ...getActClicks() });
    action();
  }, [managing]);

  // 长按（仅普通模式）：500ms 唤起置顶菜单
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressFired = useRef(false);
  const clearPress = useCallback(() => { if (pressTimer.current) { clearTimeout(pressTimer.current); pressTimer.current = null; } }, []);
  useEffect(() => clearPress, [clearPress]);
  const onCellPointerDown = useCallback((e: React.PointerEvent, id: string, title: string) => {
    if (managing) return;
    pressFired.current = false;
    const px = e.clientX, py = e.clientY;
    pressTimer.current = setTimeout(() => {
      pressFired.current = true;
      setMenuFor({ id, title, x: px, y: py });
      if (navigator.vibrate) try { navigator.vibrate(12); } catch { /* 忽略 */ }
    }, ACT_PRESS_MS);
  }, [managing]);

  if (!visible) return null;

  return (
    <div
      className={`forb-root${panelDrawerOpen || openAct ? ' forb-self-panel' : ''}`}
      data-overlay-keep-visible={panelDrawerOpen || openAct ? '' : undefined}
    >
      {(openDir || openAct) && (
        <div className="forb-scrim" onClick={() => { setOpenDir(false); setOpenAct(false); }} aria-hidden="true" />
      )}
      <Orb kind="dir" open={openDir} panelDrawerOpen={panelDrawerOpen} onToggle={toggleDir}>
        {(_ballY, onLeft, anchor) => <DirectoryPanel open={openDir} onClose={() => setOpenDir(false)} onLeft={onLeft} anchor={anchor} />}
      </Orb>
      <Orb kind="act" open={openAct} panelDrawerOpen={panelDrawerOpen} onToggle={toggleAct}>
        {(_ballY, onLeft, anchor) => (
          <div className={`forb-pop forb-act${onLeft ? ' pop-left' : ' pop-right'}${managing ? ' managing' : ''}`} style={{ ...panelStyle(anchor, ACT_W, Math.min(480, window.innerHeight * 0.66)), width: ACT_W }} role="dialog" aria-label="快捷功能">
            <div className="forb-pop-head">
              <b>快捷功能</b>
              <span className="forb-hd-info">{allEntries.length} 项 · 置顶 {pinnedList.length}</span>
              <input className="forb-act-q" type="search" placeholder="名称/首字母" value={q}
                onChange={(e) => setQ(e.target.value)} aria-label="搜索快捷功能" />
              <button type="button" className={`forb-mgr-btn${managing ? ' done' : ''}`}
                onClick={() => { setManaging((v) => !v); setQ(''); }}>{managing ? '完成' : '管理'}</button>
            </div>
            {managing && (
              <div className="forb-act-mtool">
                <span className="forb-act-mhint">轻点格子切换置顶 · 不设上限</span>
                <button type="button" onClick={() => { setActPinned([...DEFAULT_PINNED]); setPinnedList([...DEFAULT_PINNED]); setDataVersion((v) => v + 1); }}>恢复默认置顶</button>
                <button type="button" className="warn" onClick={() => { resetActClicks(); setClicks({}); setDataVersion((v) => v + 1); }}>重置点击数</button>
              </div>
            )}
            {!managing && pinnedList.length >= PIN_WARN_N && (
              <div className="forb-act-warn">已置顶 {pinnedList.length} 个：置顶较多，拼音分区已基本失效</div>
            )}
            <div className="forb-act-scroll" ref={actScrollRef} onScroll={onActScroll}>
              {filtered.length === 0 && <div className="forb-empty">无匹配「{q.trim()}」的功能</div>}
              {sections.map((sec) => (
                <div key={sec.letter || 'pinned'} className="forb-act-sec">
                  {sec.letter && <div className="forb-act-letter" data-letter={sec.letter}>{sec.letter}</div>}
                  {!sec.letter && <div className="forb-act-letter pin">置顶</div>}
                  <div className="forb-act-grid">
                    {sec.items.map((e) => {
                      const n = clicks[e.id] ?? (e.id.startsWith('act-') ? 1 : 0);
                      return (
                        <button key={e.id} type="button"
                          className={`forb-act-cell${pinnedList.includes(e.id) ? ' pinned' : ''}`}
                          onClick={() => { if (pressFired.current) { pressFired.current = false; return; } onCellActivate(e.id, e.title, e.action); }}
                          onPointerDown={(ev) => onCellPointerDown(ev, e.id, e.title)}
                          onPointerUp={clearPress} onPointerLeave={clearPress} onPointerCancel={clearPress}>
                          {(managing || n === 0) && <span className={`forb-act-badge ${n === 0 ? 'zero' : 'num'}`}>{n > 99 ? '99+' : n}</span>}
                          {pinnedList.includes(e.id) && <span className="forb-act-pinflag" aria-label="已置顶" />}
                          {e.title}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
            {navLetters.length > 0 && (
              <div className="forb-act-nav" aria-label="字母导航">
                {navLetters.map((L) => (
                  <button key={L} type="button" className={L === curLetter ? 'on' : ''}
                    onClick={() => jumpToLetter(L)}>{L}</button>
                ))}
              </div>
            )}
          </div>
        )}
      </Orb>
      {menuFor && (
        <div className="forb-mask" onClick={() => setMenuFor(null)} />
      )}
      {menuFor && (
        <div className="forb-sheet forb-sheet-float forb-act-menu" role="menu" aria-label="置顶操作"
          style={{ left: Math.min(Math.max(menuFor.x - 70, 8), window.innerWidth - 156), top: Math.min(menuFor.y + 8, window.innerHeight - 150) }}>
          <div className="forb-sheet-title">{menuFor.title}</div>
          <button type="button" className="forb-act-menu-btn amber" onClick={() => {
            toggleActPinned(menuFor.id); setPinnedList([...getActPinned()]); setDataVersion((v) => v + 1); setMenuFor(null);
          }}>{pinnedList.includes(menuFor.id) ? '取消置顶' : '设为置顶'}</button>
          <button type="button" className="forb-act-menu-btn" onClick={() => {
            const it = allEntries.find((x) => x.id === menuFor.id);
            setMenuFor(null);
            if (it) { bumpActClick(menuFor.id); setClicks({ ...getActClicks() }); it.action(); }
          }}>打开面板</button>
          <button type="button" className="forb-act-menu-btn" onClick={() => setMenuFor(null)}>取消</button>
        </div>
      )}
    </div>
  );
}

export { BALL, SNAP_DIST, TUCK_MS };
