/**
 * 壳层状态桥(P2-2):drawer(移动端抽屉)与窄屏断点。
 * 插件不能 import 宿主 shellState(arch 门禁)——drawer 是跨模块共享态,
 * 经 window 通道双向同步(与 CHANNEL_* 同纪律:通道名先入 @sdk 登记)。
 * 断点字面量与宿主 shellState 对齐((max-width: 768px))。
 */
import { useSyncExternalStore } from 'react';
import {
  CHANNEL_DRAWER_EVENT,
  CHANNEL_DRAWER_STATE,
  CHANNEL_PANEL_ACTIVE,
  CHANNEL_PANEL_ACTIVE_EVENT,
} from '@sdk';

// 通道名 = @sdk CHANNEL_DRAWER_STATE / CHANNEL_DRAWER_EVENT
// （宿主 shellState 就地字面量对齐,值一致;暗通道门禁禁止本目录裸字面量,统一走 @sdk）
const DRAWER_KEY = CHANNEL_DRAWER_STATE;
const DRAWER_EVENT = CHANNEL_DRAWER_EVENT;

type Drawer = 'none' | 'sidebar' | 'panel';

function readDrawer(): Drawer {
  if (typeof window === 'undefined') return 'none';
  const w = window as unknown as Record<string, unknown>;
  return (w[DRAWER_KEY] as Drawer) ?? 'none';
}

const subs = new Set<(d: Drawer) => void>();
let bridgeInit = false;

/** 监听宿主(或本插件 setDrawer)派发的变更事件,同步插件订阅者——不写盘、不派发(防环) */
function ensureBridge(): void {
  if (bridgeInit || typeof window === 'undefined') return;
  bridgeInit = true;
  window.addEventListener(DRAWER_EVENT, (e) => {
    const d = (e as CustomEvent<Drawer>).detail;
    if (d && ['none', 'sidebar', 'panel'].includes(d)) subs.forEach((fn) => fn(d));
  });
}

export function getDrawer(): Drawer {
  return readDrawer();
}

/** 只读订阅:先同步一次当前值(初值不再靠巧合),此后随宿主/插件变更通知 */
export function subscribeDrawer(fn: (d: Drawer) => void): () => void {
  ensureBridge();
  subs.add(fn);
  fn(readDrawer());
  return () => {
    subs.delete(fn);
  };
}

/** 插件侧变更(布局树内关闭抽屉等):写盘 + 派发事件(宿主监听同步) + 本地通知 */
export function setDrawer(d: Drawer): void {
  if (typeof window !== 'undefined') {
    const w = window as unknown as Record<string, unknown>;
    w[DRAWER_KEY] = d;
    window.dispatchEvent(new CustomEvent(DRAWER_EVENT, { detail: d }));
  }
  subs.forEach((fn) => fn(d));
}

// ---- 窄屏断点(与 shell-chrome/narrowBridge 同纪律) ----
// 2026-11-26 移动端修复：与宿主 shellState 同步扩展为「宽度或触屏」并集
// （手机横屏 >768px 也要走移动形态）。字面量与 shellState.ts 严格对齐。
const NARROW_QUERY = '(max-width: 768px), (hover: none) and (pointer: coarse)';

function readNarrow(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia(NARROW_QUERY).matches;
}

const narrowSubs = new Set<(n: boolean) => void>();
let narrowInit = false;
let narrowNow = false;

function ensureNarrow(): void {
  if (narrowInit || typeof window === 'undefined' || !window.matchMedia) return;
  narrowInit = true;
  narrowNow = readNarrow();
  const mql = window.matchMedia(NARROW_QUERY);
  mql.addEventListener?.('change', () => {
    narrowNow = mql.matches;
    narrowSubs.forEach((fn) => fn(narrowNow));
  });
}

export function getIsNarrow(): boolean {
  ensureNarrow();
  return narrowNow || readNarrow();
}

export function subscribeNarrow(fn: (n: boolean) => void): () => void {
  ensureNarrow();
  narrowSubs.add(fn);
  return () => {
    narrowSubs.delete(fn);
  };
}

export function useNarrow(): boolean {
  return useSyncExternalStore(subscribeNarrow, getIsNarrow, () => false);
}

// ---- 当前激活面板标题订阅（W0-L3：由 shell-chrome 经 @sdk 契约通道发布） ----
function readActivePanelTitle(): string {
  if (typeof window === 'undefined') return '';
  const w = window as unknown as Record<string, unknown>;
  const v = w[CHANNEL_PANEL_ACTIVE] as { slot?: string; title?: string } | undefined;
  return v?.slot === 'panel' && typeof v.title === 'string' ? v.title : '';
}

const panelTitleSubs = new Set<() => void>();
let panelTitleInit = false;

function ensurePanelTitleBridge(): void {
  if (panelTitleInit || typeof window === 'undefined') return;
  panelTitleInit = true;
  window.addEventListener(CHANNEL_PANEL_ACTIVE_EVENT, () => {
    panelTitleSubs.forEach((fn) => fn());
  });
}

function subscribePanelTitle(fn: () => void): () => void {
  ensurePanelTitleBridge();
  panelTitleSubs.add(fn);
  return () => {
    panelTitleSubs.delete(fn);
  };
}

export function useActivePanelTitle(): string {
  return useSyncExternalStore(subscribePanelTitle, readActivePanelTitle, () => '');
}

// ---- 桌面端左右栏折叠态（W1-L1：插件侧自持 + localStorage 持久化，0 宿主预算开销） ----
const DESKTOP_COLLAPSE_KEY = 'plite.workspace.collapse.v1';

export interface DesktopCollapseState {
  sidebar: boolean;
  panel: boolean;
}

function readDesktopCollapse(): DesktopCollapseState {
  if (typeof window === 'undefined') return { sidebar: false, panel: false };
  try {
    const raw = localStorage.getItem(DESKTOP_COLLAPSE_KEY);
    if (!raw) return { sidebar: false, panel: false };
    const j = JSON.parse(raw) as Partial<DesktopCollapseState>;
    return { sidebar: j.sidebar === true, panel: j.panel === true };
  } catch {
    return { sidebar: false, panel: false };
  }
}

let desktopCollapseSnapshot: DesktopCollapseState = readDesktopCollapse();
const desktopCollapseSubs = new Set<() => void>();

function emitDesktopCollapse(): void {
  desktopCollapseSubs.forEach((fn) => fn());
}

export function getDesktopCollapse(): DesktopCollapseState {
  return desktopCollapseSnapshot;
}

export function setDesktopCollapse(patch: Partial<DesktopCollapseState>): void {
  const next: DesktopCollapseState = {
    sidebar: patch.sidebar ?? desktopCollapseSnapshot.sidebar,
    panel: patch.panel ?? desktopCollapseSnapshot.panel,
  };
  if (next.sidebar === desktopCollapseSnapshot.sidebar && next.panel === desktopCollapseSnapshot.panel) return;
  desktopCollapseSnapshot = next;
  try {
    localStorage.setItem(DESKTOP_COLLAPSE_KEY, JSON.stringify(next));
  } catch { /* 静默 */ }
  emitDesktopCollapse();
}

export function toggleDesktopCollapse(side: 'sidebar' | 'panel'): void {
  setDesktopCollapse({ [side]: !desktopCollapseSnapshot[side] });
}

export function resetDesktopCollapse(): void {
  setDesktopCollapse({ sidebar: false, panel: false });
}

function subscribeDesktopCollapse(fn: () => void): () => void {
  desktopCollapseSubs.add(fn);
  return () => {
    desktopCollapseSubs.delete(fn);
  };
}

export function useDesktopCollapse(): DesktopCollapseState {
  return useSyncExternalStore(
    subscribeDesktopCollapse,
    getDesktopCollapse,
    () => ({ sidebar: false, panel: false }),
  );
}
