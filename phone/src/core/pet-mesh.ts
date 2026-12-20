/**
 * 2D 网格生成与 Live2D 式变形数学内核（纯 TypeScript，零 DOM 依赖，可单测）：
 * - 对任意分层动漫透明贴图生成 cols × rows 均匀三角网格（顶点位置 + UV + 索引）；
 * - 按图层类型叠加实时形变：
 *   1) torso_breathe：全身二次元立绘网格——胸腹呼吸柔和起伏 + 头部 2.5D 转头视差 + 双马尾/裙摆左右两侧自然微风与弹簧甩动 + 动作姿态（跳跃/摇摆/歪头/托腮/欢呼）联动 + 落地挤压拉伸；
 *   2) bend_ribbon：独立发尾/披风/尾巴飘带——顶部锚定，下段按 row^1.6 权重随弹簧角速度波浪甩动；
 *   3) face_parallax：五官微表情层——按 zDepth 随视线做 2.5D 立体偏置；
 *   4) rigid：刚性跟随（饰品/徽章）。
 */
import type { BoneWorldTransform, PetActorRuntime } from './pet-engine.ts';
import type { PetProportionLayout } from './pet-proportion.ts';
import type { PetMeshLayerDef } from './pet-types.ts';

/**
 * 解析当前动作在某图层上应该显示的 2D 姿态帧（Shimeji 多姿态帧 + smoothstep 柔和跨帧融合 + 可选往返 pingPong）：
 * - 若该动作绑定了 motionFrames（1~16 帧透明图），返回当前帧 URL、上一帧 URL、融合权重 mix 与 offsetY；
 * - 否则返回 null，渲染器无缝回落到默认站立图 + 眨眼/笑眼表情变体混合。
 */
export function resolveMotionSpriteFrame(
  layer: PetMeshLayerDef,
  motionId: string,
  motionTimeMs: number,
): { url: string; prevUrl: string; mix: number; offsetY: number } | null {
  const spec = layer.motionFrames?.[motionId];
  const frames = spec?.frames?.filter(Boolean);
  if (!frames || frames.length === 0) return null;
  const offsetY = Number.isFinite(Number(spec?.offsetY)) ? Number(spec!.offsetY) : 0;
  if (frames.length === 1) {
    return { url: frames[0], prevUrl: frames[0], mix: 1, offsetY };
  }
  const fps = Math.max(1, Math.min(24, Number(spec?.fps) || 5));
  const frameMs = 1000 / fps;
  const usePingPong = Boolean(spec?.pingPong) && frames.length >= 3;
  const cycleLen = usePingPong ? (frames.length - 1) * 2 : frames.length;
  const mapStep = (step: number): number => (usePingPong && step >= frames.length ? cycleLen - step : step);

  const rawIdx = Math.floor(Math.max(0, motionTimeMs) / frameMs);
  const step = rawIdx % cycleLen;
  const curIdx = mapStep(step);
  // 第 0 帧刚起播时不回绕混入尾帧（入场由渲染器负责从 base 平滑淡入）
  if (rawIdx === 0) {
    return { url: frames[curIdx], prevUrl: frames[curIdx], mix: 1, offsetY };
  }
  const prevStep = (step - 1 + cycleLen) % cycleLen;
  const prevIdx = mapStep(prevStep);
  const inFrameMs = Math.max(0, motionTimeMs) % frameMs;
  const targetBlend = Number.isFinite(Number(spec?.blendMs)) ? Math.max(0, Number(spec!.blendMs)) : 120;
  const blendWindow = Math.min(targetBlend, frameMs * 0.48);
  const linearMix = blendWindow > 0 ? Math.min(1, inFrameMs / blendWindow) : 1;
  const mix = linearMix * linearMix * (3 - 2 * linearMix);
  return { url: frames[curIdx], prevUrl: frames[prevIdx], mix, offsetY };
}

export interface PetMeshGeometry {
  cols: number;
  rows: number;
  /** 顶点位置 [x0, y0, x1, y1, ...]（以角色脚底中心为原点 (0, 0)，向上为负 Y） */
  positions: Float32Array;
  /** UV 坐标 [u0, v0, u1, v1, ...] */
  uvs: Float32Array;
  /** 三角形索引 */
  indices: Uint16Array;
}

export function createGridMesh(cols = 10, rows = 12): PetMeshGeometry {
  const c = Math.max(2, Math.min(24, Math.round(cols)));
  const r = Math.max(2, Math.min(28, Math.round(rows)));
  const vertCount = (c + 1) * (r + 1);
  const positions = new Float32Array(vertCount * 2);
  const uvs = new Float32Array(vertCount * 2);
  const indices = new Uint16Array(c * r * 6);

  let vi = 0;
  for (let row = 0; row <= r; row++) {
    const v = row / r;
    for (let col = 0; col <= c; col++) {
      const u = col / c;
      uvs[vi * 2] = u;
      uvs[vi * 2 + 1] = v;
      vi++;
    }
  }

  let ii = 0;
  const stride = c + 1;
  for (let row = 0; row < r; row++) {
    for (let col = 0; col < c; col++) {
      const a = row * stride + col;
      const b = a + 1;
      const d = a + stride;
      const e = d + 1;
      indices[ii++] = a;
      indices[ii++] = b;
      indices[ii++] = d;
      indices[ii++] = b;
      indices[ii++] = e;
      indices[ii++] = d;
    }
  }

  return { cols: c, rows: r, positions, uvs, indices };
}

export interface DeformContext {
  width: number;
  height: number;
  actor: PetActorRuntime;
  transforms: Map<string, BoneWorldTransform>;
  reduceMotion?: boolean;
  /** 按头身数解析出的布局分区；缺省时回落历史高宽比二值启发式，保证旧调用方零回归 */
  layout?: PetProportionLayout;
  /** 当前帧是否正在渲染独立 2D 动作姿态帧（为 true 时抑制与姿态冲突的站立肢体硬变形，避免拉扯重影） */
  hasPoseFrame?: boolean;
}

/** 实时计算一帧 2D 网格顶点位置（写入 mesh.positions，零 GC 分配） */
export function deformPetMesh(mesh: PetMeshGeometry, layer: PetMeshLayerDef, d: DeformContext): void {
  const { cols, rows, positions } = mesh;
  const { width, height, actor, transforms, reduceMotion } = d;
  const amp = reduceMotion ? 0.35 : 1;
  const t = actor.timeSec;

  // 提取 FK 骨骼驱动信号（让全部 15 套动作明显且自然地驱动 2D 立绘网格：跳动/摇摆/歪头/挥手/迈步/坐下）
  const bodyTr = transforms.get('torso') ?? transforms.get('body') ?? transforms.get('hip');
  const headTr = transforms.get('head');
  const armLTr = transforms.get('armL');
  const armRTr = transforms.get('armR');
  const legLTr = transforms.get('legL');
  const legRTr = transforms.get('legR');
  const hairSpring = (actor.springs.hairBack?.angle ?? 0) * 0.0174533;
  const tailSpring = (actor.springs.tail?.angle ?? 0) * 0.0174533;
  const springStrength = layer.springStrength ?? 1;

  // 动作偏移：身体垂直跳动 + 歪头角 + 身体摇摆角 + 左右臂挥动 + 左右腿迈步信号
  const bodyBobY = bodyTr ? Math.max(-34, Math.min(28, (bodyTr.y + 34) * 0.85)) : 0;
  const bodyRot = bodyTr ? Math.max(-0.42, Math.min(0.42, bodyTr.rotRad * 0.85)) : 0;
  const headRot = headTr && bodyTr ? Math.max(-0.45, Math.min(0.45, (headTr.rotRad - bodyTr.rotRad) * 0.92)) : 0;
  const armLLift = armLTr && bodyTr ? Math.max(-1.6, Math.min(1.6, (armLTr.rotRad - bodyTr.rotRad) * 0.72)) : 0;
  const armRLift = armRTr && bodyTr ? Math.max(-1.6, Math.min(1.6, -(armRTr.rotRad - bodyTr.rotRad) * 0.72)) : 0;
  const legLSwing = legLTr && bodyTr ? Math.max(-1.2, Math.min(1.2, (legLTr.rotRad - bodyTr.rotRad) * 0.75)) : 0;
  const legRSwing = legRTr && bodyTr ? Math.max(-1.2, Math.min(1.2, (legRTr.rotRad - bodyTr.rotRad) * 0.75)) : 0;
  const dragTilt = (actor.dragTiltDeg * Math.PI) / 180;
  const isSitting = actor.motionId === 'sit_edge';

  // 呼吸曲线与 2.5D 视线视差
  const breath = Math.sin(t * 2.25) * 0.022 * amp;
  const gazeX = actor.gazeX * actor.facing;
  const gazeY = actor.gazeY;

  // 优先使用 headRatio 布局分区；缺省回落历史高宽比启发式（3:4 正常 vs 4:5 旧 Q 版）
  const isTallNormal = height / Math.max(1, width) >= 1.3;
  const headCut = d.layout ? d.layout.headCut : isTallNormal ? 0.25 : 0.54;
  const headSpan = d.layout ? d.layout.headSpan : isTallNormal ? 0.13 : 0.22;
  const chestCenter = d.layout ? d.layout.chestCenter : isTallNormal ? 0.34 : 0.55;
  const armCenter = d.layout ? d.layout.armCenter : isTallNormal ? 0.40 : 0.60;
  const legStart = d.layout ? d.layout.legStart : isTallNormal ? 0.54 : 0.72;
  const sitLift = d.layout ? d.layout.sitLift : isTallNormal ? 12 : 8;

  let vi = 0;
  for (let row = 0; row <= rows; row++) {
    // v = 0 为头顶，v = 1 为脚底
    const v = row / rows;
    const invV = 1 - v; // 脚底 0 -> 头顶 1

    for (let col = 0; col <= cols; col++) {
      const u = col / cols;
      const cx = (u - 0.5) * width; // -w/2 .. +w/2
      const cy = -invV * height; // -h .. 0

      let x = cx;
      let y = cy;

      if (layer.deform === 'torso_breathe') {
        const poseActive = Boolean(d.hasPoseFrame);
        // 1) 柔和呼吸：胸肩区自然微胀微抬（姿态帧期间减幅保线稿利落）
        const breathMul = poseActive ? 0.72 : 1;
        const chestWeight = Math.exp(-Math.pow((v - chestCenter) / 0.18, 2));
        x *= 1 + breath * 1.15 * breathMul * chestWeight;
        y -= breath * height * 0.5 * breathMul * invV;

        // 2) 头部 2.5D 伪立体视差 + 头部歪斜（姿态帧自带歪头，减弱骨骼歪头叠加）
        const headWeight = Math.max(0, Math.min(1, (headCut - v) / headSpan));
        if (headWeight > 0) {
          const smoothH = headWeight * headWeight * (3 - 2 * headWeight);
          const pivotY = -height * (1 - headCut + 0.02);
          const dx = x;
          const dy = y - pivotY;
          const ang = headRot * (poseActive ? 0.25 : 1) * smoothH;
          const cos = Math.cos(ang);
          const sin = Math.sin(ang);
          x = dx * cos - dy * sin;
          y = pivotY + dx * sin + dy * cos;

          const centerBell = Math.exp(-Math.pow((u - 0.5) / 0.26, 2));
          const gazeMul = poseActive ? 0.55 : 1;
          x += gazeX * 5.8 * gazeMul * smoothH * centerBell * amp;
          y += gazeY * 3.8 * gazeMul * smoothH * centerBell * amp;
        }

        // 3) 两侧肩臂/袖口联动（仅无独立姿态帧时驱动站立立绘；有姿态帧时跳过以免扭曲举起的手臂）
        if (!poseActive) {
          const armZoneV = Math.exp(-Math.pow((v - armCenter) / 0.14, 2));
          if (armZoneV > 0.04) {
            if (u < 0.38 && Math.abs(armLLift) > 0.04) {
              const wL = Math.min(1, (0.38 - u) / 0.22) * armZoneV;
              y -= Math.max(-0.4, armLLift) * 16 * wL * amp;
              x -= armLLift * 7.5 * wL * amp;
            } else if (u > 0.62 && Math.abs(armRLift) > 0.04) {
              const wR = Math.min(1, (u - 0.62) / 0.22) * armZoneV;
              y -= Math.max(-0.4, armRLift) * 16 * wR * amp;
              x += armRLift * 7.5 * wR * amp;
            }
          }

          // 4) 下肢迈步与坐姿晃腿联动（有姿态帧时跳过，防止把坐姿/睡姿/迈步帧拉变形）
          if (v > legStart) {
            const legW = Math.min(1, (v - legStart) / (1 - legStart));
            const smoothLeg = legW * legW;
            if (u < 0.5) {
              x += legLSwing * 11 * smoothLeg * amp;
              y -= Math.abs(legLSwing) * (isSitting ? 9 : 6) * smoothLeg * amp;
            } else {
              x += legRSwing * 11 * smoothLeg * amp;
              y -= Math.abs(legRSwing) * (isSitting ? 9 : 6) * smoothLeg * amp;
            }
            if (isSitting) {
              y -= sitLift * smoothLeg;
            }
          }
        }

        // 5) 两侧双马尾 / 发尾 / 裙摆柔性弹簧飘动（|u - 0.5| > 0.18 区域）
        const sideFactor = Math.max(0, (Math.abs(u - 0.5) - 0.18) / 0.32);
        if (sideFactor > 0) {
          const hangWeight = Math.sin(Math.min(1, v * 1.25) * Math.PI);
          const breeze = Math.sin(t * 2.8 + v * 4.2 + (u > 0.5 ? 0.6 : 0)) * 3.8 * amp;
          const sway = (hairSpring * 30 * springStrength + breeze) * (poseActive ? 0.65 : 1) * sideFactor * sideFactor * hangWeight;
          x += sway;
          y += Math.abs(sway) * 0.14;
        }

        // 6) 动作摇摆 + 拎起弯曲 + 脚底锚定挤压拉伸（姿态帧已自带身体跳动/摆幅，骨骼偏移减幅叠加）
        const bendAng = (bodyRot * (poseActive ? 0.25 : 1) + dragTilt * 0.72) * Math.pow(invV, 1.12);
        const cosB = Math.cos(bendAng);
        const sinB = Math.sin(bendAng);
        const rx = x * cosB - y * sinB;
        const ry = x * sinB + y * cosB;
        x = rx * actor.squashX;
        y = ry * actor.squashY + bodyBobY * (poseActive ? 0.28 : 1) * Math.pow(invV, 0.35);
      } else if (layer.deform === 'bend_ribbon') {
        // 独立柔体飘带：顶部锚定，下段按 v^1.6 产生波浪甩动
        const wFactor = Math.pow(v, 1.6);
        const wave = Math.sin(t * 3.4 - v * 4.5) * 4.2 * amp;
        x += (tailSpring * 32 * springStrength + wave) * wFactor;
        y += Math.abs(tailSpring) * 8 * wFactor;
        x *= actor.squashX;
        y = y * actor.squashY + bodyBobY * 0.4;
      } else if (layer.deform === 'face_parallax') {
        const depth = layer.zDepth ?? 1;
        x += gazeX * 5.5 * depth * amp;
        y += gazeY * 3.5 * depth * amp - breath * height * 0.45;
        x *= actor.squashX;
        y = y * actor.squashY + bodyBobY * 0.65;
      } else {
        x *= actor.squashX;
        y = y * actor.squashY + bodyBobY * 0.5;
      }

      positions[vi * 2] = x;
      positions[vi * 2 + 1] = y;
      vi++;
    }
  }
}
