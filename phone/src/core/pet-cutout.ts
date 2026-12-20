/**
 * 手机端纯前端自动绿幕/纯色底抠像与归一化引擎（零电脑依赖，零第三方包）：
 * - 使手机端 AI 调用 drawImage 产出的绿幕立绘（#00FF00）或用户相册导入的纯色底图片，
 *   直接在手机本地 50ms 内完成外缘漫水抠像 + 内洞清理 + 2px 边缘去绿溢色(despill) + 底部居中裁切；
 * - 核心像素函数 cutoutRgbaBuffer 零 DOM 依赖，可直接在 node:test 做精准单测；
 * - 浏览器封装 autoCutoutSpriteDataUrl / blendFaceVariantDataUrl 供 pet_character(create_anime) 与工坊导入复用。
 */

import { resolveAvatarCropRect, resolvePetLayout } from './pet-proportion.ts';

export interface CutoutBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CutoutRgbaResult {
  rgba: Uint8ClampedArray;
  box: CutoutBox;
  mode: 'already_transparent' | 'chroma_green' | 'solid_bg';
  removedPixels: number;
}

/** 纯像素层自动抠像与包围盒计算（输入/输出均为 RGBA 4 通道数组） */
export function cutoutRgbaBuffer(
  src: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
  fixedBox?: CutoutBox | null,
): CutoutRgbaResult {
  const out = new Uint8ClampedArray(src.length);
  out.set(src);

  // 1) 检查四周边缘是否本来就是透明图
  let borderCount = 0;
  let borderTransparent = 0;
  const stepX = Math.max(1, Math.floor(w / 32));
  const stepY = Math.max(1, Math.floor(h / 32));
  for (let x = 0; x < w; x += stepX) {
    borderCount += 2;
    if (out[x * 4 + 3] < 32) borderTransparent++;
    if (out[((h - 1) * w + x) * 4 + 3] < 32) borderTransparent++;
  }
  for (let y = 0; y < h; y += stepY) {
    borderCount += 2;
    if (out[(y * w) * 4 + 3] < 32) borderTransparent++;
    if (out[(y * w + (w - 1)) * 4 + 3] < 32) borderTransparent++;
  }

  let mode: CutoutRgbaResult['mode'] = 'already_transparent';
  let removedPixels = 0;

  if (borderTransparent / Math.max(1, borderCount) < 0.25) {
    // 采样边框背景主色
    const samples: Array<[number, number]> = [
      [2, 2],
      [w - 3, 2],
      [2, h - 3],
      [w - 3, h - 3],
      [Math.floor(w / 2), 2],
      [2, Math.floor(h / 2)],
      [w - 3, Math.floor(h / 2)],
    ];
    let bgR = 0;
    let bgG = 0;
    let bgB = 0;
    for (const [sx, sy] of samples) {
      const cx = Math.max(0, Math.min(w - 1, sx));
      const cy = Math.max(0, Math.min(h - 1, sy));
      const idx = (cy * w + cx) * 4;
      bgR += out[idx];
      bgG += out[idx + 1];
      bgB += out[idx + 2];
    }
    bgR /= samples.length;
    bgG /= samples.length;
    bgB /= samples.length;

    const bgGreenness = bgG - Math.max(bgR, bgB);
    const isGreenScreen = bgGreenness > 28 && bgG > 105;
    mode = isGreenScreen ? 'chroma_green' : 'solid_bg';

    const isBgPixel = (r: number, g: number, b: number): boolean => {
      const dist = Math.hypot(r - bgR, g - bgG, b - bgB);
      if (isGreenScreen) {
        const greenness = g - Math.max(r, b);
        return (greenness > 32 && g > 110) || dist < 66;
      }
      return dist < 44;
    };

    // BFS 从外边缘漫水抠除连通背景
    const visited = new Uint8Array(w * h);
    const queue = new Int32Array(w * h);
    let head = 0;
    let tail = 0;
    const push = (x: number, y: number) => {
      const p = y * w + x;
      if (visited[p]) return;
      const idx = p * 4;
      if (!isBgPixel(out[idx], out[idx + 1], out[idx + 2])) return;
      visited[p] = 1;
      queue[tail++] = p;
    };
    for (let x = 0; x < w; x++) {
      push(x, 0);
      push(x, h - 1);
    }
    for (let y = 0; y < h; y++) {
      push(0, y);
      push(w - 1, y);
    }
    while (head < tail) {
      const p = queue[head++];
      const x = p % w;
      const y = (p - x) / w;
      out[p * 4 + 3] = 0;
      removedPixels++;
      if (x > 0) push(x - 1, y);
      if (x < w - 1) push(x + 1, y);
      if (y > 0) push(x, y - 1);
      if (y < h - 1) push(x, y + 1);
    }

    // 绿幕专用：清理双马尾/手臂间封闭纯绿内洞 + 边缘 2px 去绿溢色(despill)
    if (isGreenScreen) {
      for (let p = 0; p < w * h; p++) {
        if (visited[p]) continue;
        const idx = p * 4;
        const r = out[idx];
        const g = out[idx + 1];
        const b = out[idx + 2];
        const greenness = g - Math.max(r, b);
        const dist = Math.hypot(r - bgR, g - bgG, b - bgB);
        if ((greenness > 58 && g > 140) || dist < 46) {
          visited[p] = 1;
          out[idx + 3] = 0;
          removedPixels++;
        }
      }
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const p = y * w + x;
          if (visited[p]) continue;
          const nearBg =
            visited[p - 1] ||
            visited[p + 1] ||
            visited[p - w] ||
            visited[p + w] ||
            (x > 1 && visited[p - 2]) ||
            (x < w - 2 && visited[p + 2]) ||
            (y > 1 && visited[p - w * 2]) ||
            (y < h - 2 && visited[p + w * 2]);
          if (!nearBg) continue;
          const idx = p * 4;
          const r = out[idx];
          const g = out[idx + 1];
          const b = out[idx + 2];
          const maxRB = Math.max(r, b);
          const greenness = g - maxRB;
          if (greenness > 8) {
            out[idx + 1] = Math.round(maxRB * 0.9 + Math.min(r, b) * 0.1);
            if (greenness > 36) {
              out[idx + 3] = Math.max(0, Math.round(255 * (1 - (greenness - 28) / 72)));
            }
          }
        }
      }
    }
  }

  let box: CutoutBox;
  if (fixedBox) {
    box = fixedBox;
  } else {
    let minX = w;
    let minY = h;
    let maxX = 0;
    let maxY = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (out[(y * w + x) * 4 + 3] > 28) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX <= minX || maxY <= minY) {
      box = { left: 0, top: 0, width: w, height: h };
    } else {
      const pad = Math.max(8, Math.round(Math.min(w, h) * 0.018));
      const left = Math.max(0, minX - pad);
      const top = Math.max(0, minY - pad);
      box = {
        left,
        top,
        width: Math.min(w, maxX + pad) - left,
        height: Math.min(h, maxY + pad) - top,
      };
    }
  }

  return { rgba: out, box, mode, removedPixels };
}

/**
 * 归一化缩放倍率（纯函数，零 DOM 依赖，便于 node:test 精准回归）。
 * - alignToBox 缺省/无效：走历史公式，逐顶点行为与 v5 前完全一致（金标回归锁死）；
 * - alignToBox 有效：以主立绘人物的【目标高度】为准（targetH / 本帧 box.height），
 *   使所有动作帧渲染出的身高恒等于主立绘身高 —— 举手/下蹲不再忽大忽小；
 *   本帧仍按自身 box 裁切（坐姿/睡姿不被裁），脚底 dy 仍贴下缘。
 *   注意：fitScale 本身随本帧 box 高度变化是预期行为，正确不变量是「渲染高度 = targetH」。
 */
export function resolveCutoutFitScale(
  box: CutoutBox,
  outW: number,
  outH: number,
  padMargin: number,
  alignToBox?: CutoutBox | null,
): number {
  if (alignToBox && alignToBox.height > 0) {
    const targetH = Math.min(alignToBox.height, outH - padMargin);
    return targetH / Math.max(1, box.height);
  }
  return Math.min((outW - padMargin) / Math.max(1, box.width), (outH - padMargin) / Math.max(1, box.height));
}

function loadImgElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片解码失败'));
    img.src = src;
  });
}

/** 浏览器端一站式抠像 + 按身材比例归一化（normal: 540×720 严格 3:4 零拉伸 / chibi: 512×640 4:5）+ 128×128 透明头像 */
export async function autoCutoutSpriteDataUrl(
  srcDataUrl: string,
  fixedBox?: CutoutBox | null,
  opts?: {
    proportion?: 'normal' | 'chibi';
    headRatio?: number;
    skipCutout?: boolean;
    /**
     * 多姿态动作帧对齐基准：主立绘在【输出画布坐标系】中的内容 box。
     * 传入时本帧仍按自身内容 box 裁切（坐姿/睡姿不会被裁），但缩放倍率对齐到该基准，
     * 使同一角色各动作帧人物大小一致、脚底仍贴下缘；不传时完全走原有 fitScale 公式。
     */
    alignToBox?: CutoutBox | null;
  },
): Promise<{ spriteDataUrl: string; avatarDataUrl: string; box: CutoutBox; mode: CutoutRgbaResult['mode'] }> {
  const proportion = opts?.proportion === 'normal' ? 'normal' : 'chibi';
  const layout = resolvePetLayout({ proportion, headRatio: opts?.headRatio });
  const outW = layout.canvasWidth;
  const outH = layout.canvasHeight;
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return {
      spriteDataUrl: srcDataUrl,
      avatarDataUrl: srcDataUrl,
      box: { left: 0, top: 0, width: outW, height: outH },
      mode: 'already_transparent',
    };
  }
  const img = await loadImgElement(srcDataUrl);
  const maxSide = layout.maxSide;
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
  const w = Math.max(1, Math.round((img.naturalWidth || 512) * scale));
  const h = Math.max(1, Math.round((img.naturalHeight || 512) * scale));

  const work = document.createElement('canvas');
  work.width = w;
  work.height = h;
  const wCtx = work.getContext('2d', { willReadFrequently: true });
  if (!wCtx) throw new Error('无法创建抠图画布');
  wCtx.drawImage(img, 0, 0, w, h);

  let box: CutoutBox;
  let mode: CutoutRgbaResult['mode'] = 'already_transparent';
  if (opts?.skipCutout) {
    box = fixedBox ?? { left: 0, top: 0, width: w, height: h };
  } else {
    const imgData = wCtx.getImageData(0, 0, w, h);
    const cut = cutoutRgbaBuffer(imgData.data, w, h, fixedBox);
    imgData.data.set(cut.rgba);
    wCtx.putImageData(imgData, 0, 0);
    box = cut.box;
    mode = cut.mode;
  }

  // 归一化到目标透明画布（水平居中、脚底贴下缘，确保挂接槽位与物理脚底锚点精准对齐）
  const outCv = document.createElement('canvas');
  outCv.width = outW;
  outCv.height = outH;
  const oCtx = outCv.getContext('2d')!;
  const padMargin = layout.padMargin;
  const fitScale = resolveCutoutFitScale(box, outW, outH, padMargin, opts?.alignToBox);
  const dw = Math.round(box.width * fitScale);
  const dh = Math.round(box.height * fitScale);
  const dx = Math.round((outW - dw) / 2);
  const dy = Math.max(8, outH - dh - 10);
  oCtx.drawImage(work, box.left, box.top, box.width, box.height, dx, dy, dw, dh);

  // 裁取 128×128 上半身头部头像（按 headRatio 自动适配：6.5 头身 240px / 3.5 头身 ~294px / 2.5 头身 340px）
  const avCv = document.createElement('canvas');
  avCv.width = 128;
  avCv.height = 128;
  const aCtx = avCv.getContext('2d')!;
  const avRect = resolveAvatarCropRect(layout, dy);
  aCtx.drawImage(outCv, avRect.left, avRect.top, avRect.size, avRect.size, 0, 0, 128, 128);

  return {
    spriteDataUrl: outCv.toDataURL('image/png'),
    avatarDataUrl: avCv.toDataURL('image/png'),
    box,
    mode,
  };
}

/** 仅混合变体图面部椭圆羽化区到主图上，确保眨眼/笑眼身体与发梢 100% 零位移 */
export async function blendFaceVariantDataUrl(
  baseSpriteUrl: string,
  variantSpriteUrl: string,
  proportion: 'normal' | 'chibi' = 'normal',
  headRatio?: number,
): Promise<string> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return variantSpriteUrl;
  const [baseImg, varImg] = await Promise.all([loadImgElement(baseSpriteUrl), loadImgElement(variantSpriteUrl)]);
  const layout = resolvePetLayout({ proportion, headRatio });
  const w = layout.canvasWidth;
  const h = layout.canvasHeight;
  const patchCv = document.createElement('canvas');
  patchCv.width = w;
  patchCv.height = h;
  const pCtx = patchCv.getContext('2d')!;
  pCtx.drawImage(varImg, 0, 0, w, h);
  pCtx.globalCompositeOperation = 'destination-in';
  const cy = h * layout.faceCyFrac;
  const rInner = w * layout.faceRInnerFrac;
  const rOuter = w * layout.faceROuterFrac;
  const g = pCtx.createRadialGradient(w * 0.5, cy, rInner, w * 0.5, cy, rOuter);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.68, 'rgba(255,255,255,1)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  pCtx.fillStyle = g;
  pCtx.fillRect(0, 0, w, h);

  const outCv = document.createElement('canvas');
  outCv.width = w;
  outCv.height = h;
  const oCtx = outCv.getContext('2d')!;
  oCtx.drawImage(baseImg, 0, 0, w, h);
  oCtx.drawImage(patchCv, 0, 0);
  return outCv.toDataURL('image/png');
}
