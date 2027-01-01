/**
 * 统一浮层登记中心（第 2 批 2C）：
 * - Sheet / 抽屉内子操作 / 上下文详情 / 工作区菜单 / 全屏 / 确认框一律经 useOverlay 登记，
 *   只有栈顶浮层可交互：Esc / 系统返回 / 遮罩点击只消费顶层，下层不误关；
 * - 关闭顶层后把焦点还原到打开前的元素（无障碍与物理返回一致性）；
 * - 栈变化时同步 window 'pp-overlay-change' 事件与 documentElement data-pp-overlay 属性，
 *   供 BrowserPane 等原生遮罩判断与测试观测（不再各自监听 Escape）。
 *
 * React 用法：
 *   const overlay = useOverlay(open, onClose, 'sheet');
 *   overlay.isTop          // 是否栈顶（决定 Esc/遮罩是否消费）
 *   overlay.requestClose() // 幂等入口：非栈顶时静默忽略（防误关下层）
 */
import { useEffect, useReducer, useRef } from 'react';

export type OverlayKind =
  | 'sheet' // 底部上拉面板（ui.tsx Sheet、PanelHub、多窗口管理等）
  | 'drawer' // 左侧抽屉
  | 'drawer-child' // 抽屉内子操作（会话操作/重命名/删除确认）
  | 'context-detail' // 上下文用量详情（ContextMeter）
  | 'workspace-menu' // 工作区更多操作菜单
  | 'fullscreen' // 零重载全屏层（useFullscreenLayer）
  | 'dialog' // 确认框 / 沙盒对话框
  | 'popover'; // 悬浮面板菜单（FloatingInteractiveHost orb 菜单等）

export interface OverlayEntry {
  id: number;
  kind: OverlayKind;
  close: () => void;
  /** 层级化返回（2C 补）：返回键时先问它——返回 true 表示已在浮层内回退一层（如工作台详情→工具列表），本次返回就此消费；false/缺省走 close 整层关闭 */
  back?: () => boolean;
  /** 登记时保存的焦点元素，关闭时还原 */
  restoreFocus: HTMLElement | null;
}

export interface OverlaySnapshot {
  id: number;
  kind: OverlayKind;
}

type OverlayChangeListener = (top: OverlayEntry | null, stack: OverlayEntry[]) => void;

const stack: OverlayEntry[] = [];
const listeners = new Set<OverlayChangeListener>();
let nextId = 1;

function syncDom(): void {
  if (typeof window === 'undefined') return;
  const top = stack[stack.length - 1] ?? null;
  try {
    if (typeof document !== 'undefined' && document.documentElement) {
      if (top) document.documentElement.setAttribute('data-pp-overlay', top.kind);
      else document.documentElement.removeAttribute('data-pp-overlay');
    }
    if (typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent('pp-overlay-change', { detail: { topKind: top?.kind ?? null, depth: stack.length } }));
    }
  } catch {
    /* 测试/SSR 环境静默 */
  }
}

function notify(): void {
  const top = stack[stack.length - 1] ?? null;
  for (const l of listeners) l(top, stack.slice());
  syncDom();
}

/** 程序化登记（供非 Hook 场景与测试使用）。 */
export function registerOverlay(kind: OverlayKind, close: () => void, back?: () => boolean): OverlayEntry {
  const entry: OverlayEntry = {
    id: nextId++,
    kind,
    close,
    back,
    restoreFocus:
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  };
  stack.push(entry);
  notify();
  return entry;
}

/** 程序化撤销登记（不触发关闭回调，仅移出栈——组件卸载时用）。 */
export function unregisterOverlay(id: number): void {
  const idx = stack.findIndex((e) => e.id === id);
  if (idx >= 0) {
    stack.splice(idx, 1);
    notify();
  }
}

/** 当前栈顶（无则 null）。 */
export function topOverlay(): OverlayEntry | null {
  return stack[stack.length - 1] ?? null;
}

/** 是否有任一浮层登记中（供阻塞底层交互判断与 useOverlayActive）。 */
export function hasOverlay(): boolean {
  return stack.length > 0;
}

/** 仅当 id 是栈顶时执行关闭并返回 true；否则返回 false（下层不可被顶层快捷键误关）。
 *  关闭即出栈：React 场景里 onClose 触发卸载再 unregister（幂等），纯逻辑场景直接出栈。 */
export function consumeTopOverlay(id: number): boolean {
  const top = topOverlay();
  if (!top || top.id !== id) return false;
  unregisterOverlay(id);
  top.close();
  return true;
}

/** 2C：系统返回键（popstate）消费栈顶浮层。
 *  只关一层；drawer / panelHub 等整页浮层由 App.tsx 的历史对账链处理，
 *  这里只接局部浮层（Sheet / 抽屉内子操作 / 上下文详情 / 工作区菜单 / 确认框 / 悬浮菜单），
 *  它们此前不在返回键链里，返回会直接穿透导致无法逐层退出。
 *  back 键优先问顶层 entry.back（层级化返回）：返回 true 表示浮层内已回退一层（如工作台详情→工具列表），不整层关闭。 */
const BACK_CONSUMABLE: ReadonlySet<OverlayKind> = new Set([
  'sheet',
  'drawer-child',
  'context-detail',
  'workspace-menu',
  'dialog',
  'popover',
]);

export function consumeTopOverlayOnBack(): boolean {
  const top = topOverlay();
  if (!top || !BACK_CONSUMABLE.has(top.kind)) return false;
  if (top.back?.() === true) return true;
  top.close();
  return true;
}

/** 栈快照（只读视图，供测试与调试）。 */
export function overlayStackSnapshot(): OverlaySnapshot[] {
  return stack.map((e) => ({ id: e.id, kind: e.kind }));
}

/** 订阅栈变化；返回退订函数。 */
export function onOverlayChange(listener: OverlayChangeListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 测试专用：清空登记栈（不触发关闭回调）。 */
export function __resetOverlayRegistryForTest(): void {
  stack.length = 0;
  listeners.clear();
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.removeAttribute('data-pp-overlay');
  }
}

export interface OverlayControl {
  /** 登记条目 id（未开时为 null） */
  id: number | null;
  /** 是否为当前栈顶（仅栈顶消费 Esc / 遮罩点击 / 返回键） */
  isTop: boolean;
  /** 是否处于登记状态 */
  open: boolean;
  /** 关闭请求入口：仅栈顶执行 onClose 并还原焦点，非栈顶静默忽略 */
  requestClose: () => void;
}

/**
 * React Hook：open=true 时登记浮层，open=false 或卸载时撤销。
 * onClose 经 ref 转发，回调更新不重建登记；onBack 同理（可选层级化返回）。
 * 栈顶时自动监听 Escape（仅顶层消费；遮罩/返回键由调用方接 requestClose）。
 */
export function useOverlay(open: boolean, onClose: () => void, kind: OverlayKind, onBack?: () => boolean): OverlayControl {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const idRef = useRef<number | null>(null);
  // 登记版本作为渲染输入：任何浮层入栈/出栈都会让所有 useOverlay 实例重算 isTop
  const [version, bumpVersion] = useReducer((n: number) => n + 1, 0);
  void version;

  useEffect(() => {
    if (!open) return;
    const entry = registerOverlay(kind, () => {
      // 关闭时把焦点还原到打开浮层前的元素（2C 焦点恢复）
      try {
        if (entry.restoreFocus && entry.restoreFocus.isConnected) entry.restoreFocus.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
      onCloseRef.current();
    }, onBack ? () => onBackRef.current?.() === true : undefined);
    idRef.current = entry.id;
    bumpVersion();
    const off = onOverlayChange(() => bumpVersion());
    // 仅栈顶消费 Escape；其他浮层的 Esc 监听因非栈顶直接跳过
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (topOverlay()?.id !== entry.id) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      entry.close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      off();
      window.removeEventListener('keydown', onKey, true);
      unregisterOverlay(entry.id);
      idRef.current = null;
    };
  }, [open, kind]);

  const top = topOverlay();
  const id = open ? idRef.current : null;
  const isTop = open && id !== null && top !== null && top.id === id;
  return {
    id,
    isTop,
    open,
    requestClose: () => {
      if (id === null) return;
      consumeTopOverlay(id);
    },
  };
}

/**
 * 其他组件读取「当前是否有浮层 / 顶层类型」的轻量 Hook（非浮层宿主使用）。
 */
export function useOverlayActive(): { active: boolean; topKind: OverlayKind | null } {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onOverlayChange(() => bump()), []);
  const top = topOverlay();
  return { active: stack.length > 0, topKind: top?.kind ?? null };
}
