/**
 * 双悬浮球（FloatingOrbs）纯几何与排序引擎（零 DOM 依赖，支持 node:test 直接单测）。
 * 包含边缘吸附、半隐藏缩进与同侧防重叠错开运行时逻辑。
 */

export interface OrbPt {
  x: number;
  y: number;
}

export const ORB_SIZE = 42;
export const EDGE_PAD = 8;
export const SNAP_DIST = 56;
export const TUCK_MS = 2000;
export const TUCK_RATIO = 0.6;
export const CLICK_SLOP = 6;
export const SAME_SIDE_GAP = 50;
export const SPREAD_DELTA = 25;
export const TOP_SAFE = 58;
export const BOTTOM_SAFE = 118;
export const PANEL_GAP = 8;

/** 视口内夹取（顶让顶栏、底让加高输入区、左右留 8px 安全距） */
export function clampPos(p: OrbPt, size = ORB_SIZE, vw = 390, vh = 844, bottomSafe = BOTTOM_SAFE): OrbPt {
  const half = size / 2;
  const minX = EDGE_PAD + half;
  const maxX = Math.max(minX, vw - EDGE_PAD - half);
  const minY = TOP_SAFE + half;
  const maxY = Math.max(minY, vh - bottomSafe - half);
  return {
    x: Math.round(Math.min(Math.max(p.x, minX), maxX)),
    y: Math.round(Math.min(Math.max(p.y, minY), maxY)),
  };
}

/** 是否靠近左右边缘（球心距边 ≤ 56px） */
export function nearEdge(p: OrbPt, vw: number): boolean {
  return p.x <= SNAP_DIST || vw - p.x <= SNAP_DIST;
}

/** 贴边吸附：靠边时钉到左右留白处，中间区域松手原样停留 */
export function snapPos(p: OrbPt, size = ORB_SIZE, vw = 390): OrbPt {
  if (!nearEdge(p, vw)) return p;
  return {
    x: p.x <= vw / 2 ? EDGE_PAD + size / 2 : vw - EDGE_PAD - size / 2,
    y: p.y,
  };
}

/** 同侧防重叠错开：两球同在左半或右半屏且垂直间距 < 50px 时，上下各错开 25px */
export function spreadOrbs(a: OrbPt, b: OrbPt, vw: number, vh: number): [OrbPt, OrbPt] {
  const sameSide = (a.x <= vw / 2 && b.x <= vw / 2) || (a.x > vw / 2 && b.x > vw / 2);
  if (!sameSide || Math.abs(a.y - b.y) >= SAME_SIDE_GAP) return [a, b];
  const mid = (a.y + b.y) / 2;
  const upFirst = a.y <= b.y;
  return [
    clampPos({ x: a.x, y: upFirst ? mid - SPREAD_DELTA : mid + SPREAD_DELTA }, ORB_SIZE, vw, vh),
    clampPos({ x: b.x, y: upFirst ? mid + SPREAD_DELTA : mid - SPREAD_DELTA }, ORB_SIZE, vw, vh),
  ];
}

/** 面板相对球体的锚定几何：球在右则面板展开在左，球在左则展开在右，永不越界也不压球 */
export function panelGeom(
  orb: OrbPt,
  panelW: number,
  panelH: number,
  vw: number,
  vh: number,
): { left: number; top: number; width: number; maxHeight: number } {
  const half = ORB_SIZE / 2;
  const w = Math.min(panelW, Math.max(200, vw - EDGE_PAD * 2));
  const maxH = Math.min(panelH, Math.max(220, vh - TOP_SAFE - 24));
  const onRight = orb.x > vw / 2;
  let left = onRight ? orb.x - half - PANEL_GAP - w : orb.x + half + PANEL_GAP;
  left = Math.min(Math.max(EDGE_PAD, left), Math.max(EDGE_PAD, vw - EDGE_PAD - w));
  let top = orb.y - maxH * 0.25;
  top = Math.min(Math.max(TOP_SAFE, top), Math.max(TOP_SAFE, vh - 16 - maxH));
  return { left: Math.round(left), top: Math.round(top), width: Math.round(w), maxHeight: Math.round(maxH) };
}

/** 23 个声母段中文拼音首字母（零第三方拼音库，基于 localeCompare 算法） */
const PY_SEG = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'W', 'X', 'Y', 'Z'];
const PY_REP = '啊八擦搭而发嘎哈机喀垃妈拿哦啪期然撒塌挖昔压匝';

export function pinyinInitial(name: string): string {
  const ch = (name ?? '').trim().charAt(0);
  if (!ch) return '#';
  const upper = ch.toUpperCase();
  if (upper >= 'A' && upper <= 'Z') return upper;
  if (ch >= '0' && ch <= '9') return '#';
  if (ch.localeCompare(PY_REP[0], 'zh-Hans-CN') < 0) return '#';
  for (let i = 1; i < PY_REP.length; i++) {
    if (ch.localeCompare(PY_REP[i], 'zh-Hans-CN') < 0) return PY_SEG[i - 1];
  }
  return PY_SEG[PY_SEG.length - 1];
}

export function defaultOrbPositions(vw = 390, vh = 844): { dir: OrbPt; act: OrbPt } {
  const x = vw - EDGE_PAD - ORB_SIZE / 2;
  const baseY = Math.round(vh * 0.52);
  return {
    dir: clampPos({ x, y: baseY }, ORB_SIZE, vw, vh),
    act: clampPos({ x, y: baseY + 58 }, ORB_SIZE, vw, vh),
  };
}
