/**
 * 桌宠身材比例与网格分区布局解析器（纯函数，零 DOM 依赖）：
 * - 以头身数 headRatio 驱动网格变形分区、表情融合椭圆与头像裁切；
 * - 在两个历史锚点（6.5 头身 normal 与 2.5 头身旧 chibi）间按 1 / headRatio 线性插值，
 *   确保两锚点处逐项与历史常量完全相等，旧角色零回归；
 * - 3.5 头身非幼态 Q 版落在两锚点之间（headCut≈0.41、armCenter≈0.51、legStart≈0.64、meshRows=15）。
 */
import type { PetCharacterDoc, PetProportion } from './pet-types.ts';

export const DEFAULT_NORMAL_HEAD_RATIO = 6.5;
export const DEFAULT_LEGACY_CHIBI_HEAD_RATIO = 2.5;
export const DEFAULT_CHIBI_HEAD_RATIO = 3.5;

const INV_NORMAL = 1 / DEFAULT_NORMAL_HEAD_RATIO;
const INV_LEGACY_CHIBI = 1 / DEFAULT_LEGACY_CHIBI_HEAD_RATIO;

export interface PetProportionLayout {
  proportion: PetProportion;
  headRatio: number;
  /** 0 = 6.5 头身锚点，1 = 2.5 头身锚点 */
  t: number;
  /** 网格变形分区（归一化画布坐标 v ∈ [0, 1]，0=头顶，1=脚底） */
  headCut: number;
  headSpan: number;
  chestCenter: number;
  armCenter: number;
  legStart: number;
  /** 坐姿下肢微抬幅度（逻辑像素） */
  sitLift: number;
  /** 网格细分行数（6.5→16，3.5→15，2.5→14） */
  meshRows: number;
  /** 表情羽化椭圆参数（相对画布宽高） */
  faceCyFrac: number;
  faceRInnerFrac: number;
  faceROuterFrac: number;
  /** 归一化画布与逻辑尺寸 */
  canvasWidth: number;
  canvasHeight: number;
  maxSide: number;
  padMargin: number;
  atlasWidth: number;
  atlasHeight: number;
  rigId: 'normal_anime' | 'white_model';
  /** 128px 头像裁切框边长（画布像素） */
  avatarCropSize: number;
  /** 视线注视点相对脚底向上的高度占比（相对 atlasHeight） */
  eyeHeightFrac: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** 解析角色的头身数：未显式填写时，normal→6.5、旧 chibi→2.5（向后兼容） */
export function resolveHeadRatio(input?: { proportion?: PetProportion; headRatio?: number } | null): number {
  const hr = input?.headRatio;
  if (typeof hr === 'number' && Number.isFinite(hr) && hr > 0) {
    return clamp(hr, 2.0, 8.0);
  }
  return input?.proportion === 'chibi' ? DEFAULT_LEGACY_CHIBI_HEAD_RATIO : DEFAULT_NORMAL_HEAD_RATIO;
}

/** 按角色文档或比例参数解析全部几何布局（锚点 6.5 与 2.5 处逐项等于旧常量） */
export function resolvePetLayout(
  input?: Pick<PetCharacterDoc, 'proportion' | 'headRatio'> | { proportion?: PetProportion; headRatio?: number } | null,
): PetProportionLayout {
  const proportion: PetProportion = input?.proportion === 'chibi' ? 'chibi' : 'normal';
  const headRatio = resolveHeadRatio(input);
  const t = clamp((1 / headRatio - INV_NORMAL) / (INV_LEGACY_CHIBI - INV_NORMAL), 0, 1);
  const isNormal = proportion === 'normal';

  const faceCyFrac = lerp(0.17, 0.35, t);
  return {
    proportion,
    headRatio,
    t,
    headCut: lerp(0.25, 0.54, t),
    headSpan: lerp(0.13, 0.22, t),
    chestCenter: lerp(0.34, 0.55, t),
    armCenter: lerp(0.40, 0.60, t),
    legStart: lerp(0.54, 0.72, t),
    sitLift: lerp(12, 8, t),
    meshRows: Math.round(lerp(16, 14, t)),
    faceCyFrac,
    faceRInnerFrac: 0.08,
    faceROuterFrac: lerp(0.19, 0.17, t),
    canvasWidth: isNormal ? 540 : 512,
    canvasHeight: isNormal ? 720 : 640,
    maxSide: isNormal ? 1024 : 768,
    padMargin: isNormal ? 24 : 32,
    atlasWidth: isNormal ? 132 : 120,
    atlasHeight: isNormal ? 176 : 150,
    rigId: isNormal ? 'normal_anime' : 'white_model',
    avatarCropSize: Math.round(lerp(240, 340, t)),
    eyeHeightFrac: clamp(1 - faceCyFrac, 0.45, 0.9),
  };
}

/** 计算 128px 头像在归一化画布上的源裁切矩形（6.5/2.5 锚点处与旧实现完全一致） */
export function resolveAvatarCropRect(
  layout: PetProportionLayout,
  figureTopY: number,
): { left: number; top: number; size: number } {
  const size = layout.avatarCropSize;
  const left = Math.round((layout.canvasWidth - size) / 2);
  const topNormal = Math.max(0, figureTopY - 6);
  const top = layout.proportion === 'normal' ? topNormal : Math.round(lerp(topNormal, 28, layout.t));
  return { left, top, size };
}
