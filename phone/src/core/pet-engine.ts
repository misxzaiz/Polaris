/**
 * 60fps Multi-Actor 骨骼动画与弹簧物理引擎（v4.0，纯 TypeScript 零第三方依赖）：
 * - 前向运动学（FK）骨骼解算：支持具体 boneId 与跨白模语义 tag（head/body/armL/armR/legL/legR/tail/earL/earR）；
 * - 动作交叉融合（200ms Cross-fade Blending）：动作切换永不硬切抽搐；
 * - 程序化生命微动：呼吸起伏、随机自然眨眼（含双眨）、眼球视线平滑追踪；
 * - 二阶弹簧物理：发饰/双马尾/耳朵/尾巴/翅膀/披风随速度与角加速度自然滞后摆动；
 * - 世界物理操控：拎起倾角、抛掷惯性、重力与安全区四边弹性碰撞（严格遵守 TOP_SAFE=58 不遮挡 .pp-topbar）、落地挤压拉伸；
 * - 支持多角色数组（Multi-Actor），为 Phase 3 世界场景做好零重构准备。
 */
import { BOTTOM_SAFE, EDGE_PAD, TOP_SAFE } from './floating-orbs.ts';
import { resolveMotionSpriteFrame } from './pet-mesh.ts';
import { buildColoredSvgDataUrl, drawBuiltinPetPart } from './pet-parts.ts';
import type {
  EquippedPart,
  PetBoneDef,
  PetBoneTransform,
  PetCharacterDoc,
  PetFaceKind,
  PetMotionClip,
  PetPalette,
  PetPartAsset,
  PetRigDef,
  PetSlotDef,
} from './pet-types.ts';

export interface PetBounds {
  width: number;
  height: number;
  topSafe: number;
  bottomSafe: number;
}

export interface SpringState {
  angle: number; // 度
  vel: number;   // 度/秒
}

export interface PetParticle {
  id: number;
  kind: 'heart' | 'sparkle' | 'zzz' | 'music' | 'sweat' | 'alert' | 'star';
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
}

export interface PetActorRuntime {
  characterId: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  facing: 1 | -1;
  scale: number;
  dragging: boolean;
  grounded: boolean;
  peekingSide: 'left' | 'right' | null;
  moveTarget: { x: number; y: number } | null;

  // 动作播放与交叉融合
  motionId: string;
  motionTimeMs: number;
  motionLoop: boolean;
  prevMotionId: string | null;
  prevMotionTimeMs: number;
  blendAlpha: number; // 0..1，1 表示融合完成

  // 表情与生命微动
  faceOverride: PetFaceKind | null;
  faceUntilMs: number;
  blinkTimerSec: number;
  blinkPhase: number; // 0..1
  blinkValue: number; // 0=睁 1=闭
  gazeX: number;
  gazeY: number;
  targetGazeX: number;
  targetGazeY: number;

  // 挤压拉伸与弹性
  squashX: number;
  squashY: number;
  squashVelX: number;
  squashVelY: number;
  dragTiltDeg: number;

  // 每根骨骼的二阶弹簧状态
  springs: Record<string, SpringState>;
  // 粒子
  particles: PetParticle[];
  // 气泡状态
  bubbleText: string;
  bubbleUntilMs: number;

  // 内部时间与静止计时
  timeSec: number;
  idleSec: number;
}

export interface BoneWorldTransform {
  id: string;
  x: number;
  y: number;
  rotRad: number;
  sx: number;
  sy: number;
}

const CROSSFADE_MS = 200;
const GRAVITY = 1550; // px/s^2
const DEG2RAD = Math.PI / 180;
let particleSeq = 1;

export function defaultPetBounds(vw = 390, vh = 844): PetBounds {
  return { width: vw, height: vh, topSafe: TOP_SAFE, bottomSafe: BOTTOM_SAFE };
}

/** 严格视口安全区夹取（脚底锚点 (x, y) 保证整个角色头顶绝不盖住 .pp-topbar） */
export function clampPetPosition(
  x: number,
  y: number,
  rig: PetRigDef,
  scale: number,
  bounds: PetBounds,
): { x: number; y: number; hitFloor: boolean; hitWall: 'left' | 'right' | null } {
  const halfW = (rig.width * scale) * 0.42;
  const fullH = rig.height * scale;
  const minX = EDGE_PAD + halfW;
  const maxX = Math.max(minX, bounds.width - EDGE_PAD - halfW);
  const minY = bounds.topSafe + fullH;
  const maxY = Math.max(minY, bounds.height - bounds.bottomSafe);

  let hitWall: 'left' | 'right' | null = null;
  let nx = x;
  if (nx <= minX) {
    nx = minX;
    hitWall = 'left';
  } else if (nx >= maxX) {
    nx = maxX;
    hitWall = 'right';
  }
  const ny = Math.min(Math.max(y, minY), maxY);
  return { x: nx, y: ny, hitFloor: ny >= maxY - 1, hitWall };
}

export function createPetActorRuntime(
  characterId: string,
  rig: PetRigDef,
  bounds: PetBounds,
  opts?: { x?: number; y?: number; scale?: number },
): PetActorRuntime {
  const scale = Math.max(0.5, Math.min(2.2, opts?.scale ?? 1));
  const initX = opts?.x ?? bounds.width - EDGE_PAD - (rig.width * scale) * 0.55;
  const initY = opts?.y ?? bounds.height - bounds.bottomSafe;
  const clamped = clampPetPosition(initX, initY, rig, scale, bounds);
  return {
    characterId,
    x: clamped.x,
    y: clamped.y,
    vx: 0,
    vy: 0,
    facing: 1,
    scale,
    dragging: false,
    grounded: clamped.hitFloor,
    peekingSide: null,
    moveTarget: null,
    motionId: 'idle',
    motionTimeMs: 0,
    motionLoop: true,
    prevMotionId: null,
    prevMotionTimeMs: 0,
    blendAlpha: 1,
    faceOverride: null,
    faceUntilMs: 0,
    blinkTimerSec: 2.2,
    blinkPhase: 0,
    blinkValue: 0,
    gazeX: 0,
    gazeY: 0,
    targetGazeX: 0,
    targetGazeY: 0,
    squashX: 1,
    squashY: 1,
    squashVelX: 0,
    squashVelY: 0,
    dragTiltDeg: 0,
    springs: {},
    particles: [],
    bubbleText: '',
    bubbleUntilMs: 0,
    timeSec: 0,
    idleSec: 0,
  };
}

/** 切换动作（自动启动 200ms 交叉融合，避免硬切抽搐） */
export function startActorMotion(actor: PetActorRuntime, motionId: string, clip?: PetMotionClip, loopOverride?: boolean): void {
  if (actor.motionId === motionId && actor.motionLoop && (loopOverride ?? clip?.loop ?? true)) return;
  actor.prevMotionId = actor.motionId;
  actor.prevMotionTimeMs = actor.motionTimeMs;
  actor.motionId = motionId;
  actor.motionTimeMs = 0;
  actor.motionLoop = loopOverride ?? clip?.loop ?? false;
  actor.blendAlpha = 0;
  if (clip?.particles) spawnActorParticles(actor, clip.particles, 4);
}

export function spawnActorParticles(
  actor: PetActorRuntime,
  kind: PetParticle['kind'],
  count = 4,
): void {
  for (let i = 0; i < count; i++) {
    const spread = (i - (count - 1) / 2) * 18;
    actor.particles.push({
      id: particleSeq++,
      kind,
      x: spread + (Math.random() - 0.5) * 14,
      y: -84 - Math.random() * 24,
      vx: (Math.random() - 0.5) * 28,
      vy: -36 - Math.random() * 28,
      life: 0,
      maxLife: 0.95 + Math.random() * 0.45,
      size: 10 + Math.random() * 5,
    });
  }
  if (actor.particles.length > 24) actor.particles.splice(0, actor.particles.length - 24);
}

export function triggerActorSquash(actor: PetActorRuntime, sx: number, sy: number): void {
  actor.squashX = sx;
  actor.squashY = sy;
  actor.squashVelX = 0;
  actor.squashVelY = 0;
}

function applyEasing(u: number, easing?: PetMotionClip['easing']): number {
  const t = Math.max(0, Math.min(1, u));
  if (easing === 'linear') return t;
  if (easing === 'easeOutBack') {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  }
  if (easing === 'bounce') {
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  }
  // easeInOut sine
  return -(Math.cos(Math.PI * t) - 1) / 2;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** 根据归一化时间采样某个动作片段的骨骼姿态 */
export function evaluateMotionPose(
  clip: PetMotionClip | undefined,
  timeMs: number,
): { bones: Record<string, PetBoneTransform>; face?: PetFaceKind } {
  if (!clip || !clip.keyframes.length) return { bones: {} };
  const dur = Math.max(60, clip.durationMs || 1000);
  const normT = clip.loop ? (timeMs % dur) / dur : Math.min(1, timeMs / dur);
  const kfs = clip.keyframes;
  if (kfs.length === 1) return { bones: kfs[0].bones, face: kfs[0].face ?? clip.face };

  let prev = kfs[0];
  let next = kfs[kfs.length - 1];
  for (let i = 0; i < kfs.length - 1; i++) {
    if (normT >= kfs[i].t && normT <= kfs[i + 1].t) {
      prev = kfs[i];
      next = kfs[i + 1];
      break;
    }
  }
  const span = Math.max(0.0001, next.t - prev.t);
  const u = applyEasing((normT - prev.t) / span, clip.easing);

  const keys = new Set([...Object.keys(prev.bones), ...Object.keys(next.bones)]);
  const out: Record<string, PetBoneTransform> = {};
  for (const k of keys) {
    const a = prev.bones[k] ?? {};
    const b = next.bones[k] ?? {};
    out[k] = {
      rot: lerp(a.rot ?? 0, b.rot ?? 0, u),
      x: lerp(a.x ?? 0, b.x ?? 0, u),
      y: lerp(a.y ?? 0, b.y ?? 0, u),
      sx: lerp(a.sx ?? 1, b.sx ?? 1, u),
      sy: lerp(a.sy ?? 1, b.sy ?? 1, u),
    };
  }
  return { bones: out, face: prev.face ?? clip.face };
}

function blendBoneMaps(
  from: Record<string, PetBoneTransform>,
  to: Record<string, PetBoneTransform>,
  alpha: number,
): Record<string, PetBoneTransform> {
  if (alpha >= 0.999) return to;
  const keys = new Set([...Object.keys(from), ...Object.keys(to)]);
  const out: Record<string, PetBoneTransform> = {};
  for (const k of keys) {
    const a = from[k] ?? {};
    const b = to[k] ?? {};
    out[k] = {
      rot: lerp(a.rot ?? 0, b.rot ?? 0, alpha),
      x: lerp(a.x ?? 0, b.x ?? 0, alpha),
      y: lerp(a.y ?? 0, b.y ?? 0, alpha),
      sx: lerp(a.sx ?? 1, b.sx ?? 1, alpha),
      sy: lerp(a.sy ?? 1, b.sy ?? 1, alpha),
    };
  }
  return out;
}

/** 单帧推进物理、动作时钟、呼吸眨眼、二阶弹簧与粒子（支持多角色数组调用） */
export function stepPetActor(
  actor: PetActorRuntime,
  rig: PetRigDef,
  motions: Map<string, PetMotionClip>,
  bounds: PetBounds,
  dtSecRaw: number,
  opts: { physicsEnabled?: boolean; reduceMotion?: boolean; edgePeek?: boolean; nowMs?: number } = {},
): { landed: boolean; motionFinished?: string } {
  const dt = Math.min(0.05, Math.max(0.001, dtSecRaw));
  const nowMs = opts.nowMs ?? Date.now();
  const motionScale = opts.reduceMotion ? 0.35 : 1;
  actor.timeSec += dt;

  // 1) 动作时钟 & 交叉融合
  const curClip = motions.get(actor.motionId);
  actor.motionTimeMs += dt * 1000;
  if (actor.blendAlpha < 1) {
    actor.blendAlpha = Math.min(1, actor.blendAlpha + (dt * 1000) / CROSSFADE_MS);
    if (actor.blendAlpha >= 1) actor.prevMotionId = null;
  }
  let motionFinished: string | undefined;
  if (curClip && !actor.motionLoop && actor.motionTimeMs >= curClip.durationMs) {
    motionFinished = curClip.id;
    const nextId = curClip.nextMotionId || 'idle';
    const nextClip = motions.get(nextId);
    startActorMotion(actor, nextId, nextClip, nextClip?.loop ?? true);
  }

  // 2) 表情与气泡过期清理
  if (actor.faceOverride && actor.faceUntilMs > 0 && nowMs >= actor.faceUntilMs) {
    actor.faceOverride = null;
    actor.faceUntilMs = 0;
  }
  if (actor.bubbleText && actor.bubbleUntilMs > 0 && nowMs >= actor.bubbleUntilMs) {
    actor.bubbleText = '';
    actor.bubbleUntilMs = 0;
  }

  // 3) 随机自然眨眼 + 视线平滑插值
  actor.blinkTimerSec -= dt;
  if (actor.blinkTimerSec <= 0) {
    actor.blinkPhase += dt * 7.5;
    if (actor.blinkPhase >= 1) {
      actor.blinkPhase = 0;
      actor.blinkValue = 0;
      // 18% 概率触发可爱双眨
      actor.blinkTimerSec = Math.random() < 0.18 ? 0.12 : 2.6 + Math.random() * 2.8;
    } else {
      actor.blinkValue = Math.sin(actor.blinkPhase * Math.PI);
    }
  }
  actor.gazeX = lerp(actor.gazeX, actor.targetGazeX, Math.min(1, dt * 8));
  actor.gazeY = lerp(actor.gazeY, actor.targetGazeY, Math.min(1, dt * 8));

  // 4) 挤压拉伸二阶弹簧复位
  const sqK = 220;
  const sqD = 16;
  actor.squashVelX += ((1 - actor.squashX) * sqK - actor.squashVelX * sqD) * dt;
  actor.squashVelY += ((1 - actor.squashY) * sqK - actor.squashVelY * sqD) * dt;
  actor.squashX += actor.squashVelX * dt;
  actor.squashY += actor.squashVelY * dt;

  // 5) 移动目标（自主漫步 / 跑向边缘）或物理抛掷重力
  let landed = false;
  const prevVx = actor.vx;
  if (!actor.dragging) {
    if (actor.moveTarget) {
      const dx = actor.moveTarget.x - actor.x;
      const dy = actor.moveTarget.y - actor.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 6) {
        actor.x = actor.moveTarget.x;
        actor.y = actor.moveTarget.y;
        actor.vx = 0;
        actor.vy = 0;
        actor.moveTarget = null;
        if (actor.motionId === 'walk') startActorMotion(actor, 'idle', motions.get('idle'), true);
      } else {
        const speed = 135;
        actor.vx = (dx / dist) * speed;
        actor.vy = (dy / dist) * speed;
        actor.facing = dx >= 0 ? 1 : -1;
        actor.x += actor.vx * dt;
        actor.y += actor.vy * dt;
      }
      const c = clampPetPosition(actor.x, actor.y, rig, actor.scale, bounds);
      actor.x = c.x;
      actor.y = c.y;
      actor.grounded = c.hitFloor;
    } else if (opts.physicsEnabled !== false) {
      const wasGrounded = actor.grounded;
      if (!actor.grounded || Math.abs(actor.vx) > 2 || Math.abs(actor.vy) > 2) {
        actor.vy += GRAVITY * dt;
        actor.x += actor.vx * dt;
        actor.y += actor.vy * dt;
        // 空气/地面摩擦
        actor.vx *= Math.pow(actor.grounded ? 0.08 : 0.72, dt);

        const c = clampPetPosition(actor.x, actor.y, rig, actor.scale, bounds);
        if (c.hitWall) {
          actor.vx = -actor.vx * 0.42;
          actor.facing = c.hitWall === 'left' ? 1 : -1;
        }
        actor.x = c.x;
        actor.y = c.y;
        if (c.hitFloor) {
          const impact = Math.abs(actor.vy);
          if (impact > 180) {
            actor.vy = -actor.vy * 0.28;
            const sf = rig.squashFactor ?? 1;
            triggerActorSquash(actor, 1 + Math.min(0.24, (impact / 1400) * 0.22 * sf), 1 - Math.min(0.22, (impact / 1400) * 0.2 * sf));
            if (!wasGrounded) landed = true;
          } else {
            actor.vy = 0;
            actor.grounded = true;
            if (!wasGrounded) {
              landed = true;
              triggerActorSquash(actor, 1.14, 0.88);
            }
          }
        } else {
          actor.grounded = false;
        }
      }
    } else {
      const c = clampPetPosition(actor.x, actor.y, rig, actor.scale, bounds);
      actor.x = c.x;
      actor.y = c.y;
    }
    actor.dragTiltDeg = lerp(actor.dragTiltDeg, 0, Math.min(1, dt * 12));
  } else {
    actor.grounded = false;
    actor.peekingSide = null;
    actor.idleSec = 0;
    const targetTilt = Math.max(-24, Math.min(24, -actor.vx * 0.032));
    actor.dragTiltDeg = lerp(actor.dragTiltDeg, targetTilt, Math.min(1, dt * 14));
  }

  // 静止计时与贴边扒边判断
  if (!actor.dragging && Math.abs(actor.vx) < 8 && Math.abs(actor.vy) < 8 && !actor.moveTarget) {
    actor.idleSec += dt;
    if (opts.edgePeek !== false && actor.idleSec > 10 && actor.motionId === 'idle') {
      const halfW = (rig.width * actor.scale) * 0.42;
      if (actor.x <= EDGE_PAD + halfW + 14) actor.peekingSide = 'left';
      else if (actor.x >= bounds.width - EDGE_PAD - halfW - 14) actor.peekingSide = 'right';
      else actor.peekingSide = null;
    }
  } else {
    actor.idleSec = 0;
    actor.peekingSide = null;
  }

  // 6) 次级物理弹簧更新（头发/双耳/尾巴/翅膀/披风随加速度滞后回摆）
  const accelX = (actor.vx - prevVx) / dt;
  for (const b of rig.bones) {
    if (!b.spring) continue;
    const sp = (actor.springs[b.id] ??= { angle: 0, vel: 0 });
    const inertia = (b.spring.inertia ?? 0.35) * motionScale;
    const wind = Math.sin(actor.timeSec * 2.1 + b.zIndex) * 2.5 * motionScale;
    const force =
      (-b.spring.stiffness * (sp.angle - wind) - b.spring.damping * sp.vel) -
      Math.max(-600, Math.min(600, accelX * 0.14)) * inertia -
      actor.vx * 0.06 * inertia;
    sp.vel += force * dt;
    sp.angle += sp.vel * dt;
    sp.angle = Math.max(-b.spring.maxAngle, Math.min(b.spring.maxAngle, sp.angle));
  }

  // 7) 粒子推进
  for (let i = actor.particles.length - 1; i >= 0; i--) {
    const p = actor.particles[i];
    p.life += dt;
    if (p.life >= p.maxLife) {
      actor.particles.splice(i, 1);
      continue;
    }
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.vy *= 0.97;
  }

  return { landed, motionFinished };
}

/** 计算当前帧所有骨骼的世界变换（FK + 动作融合 + 呼吸 + 弹簧） */
export function computeBoneWorldTransforms(
  actor: PetActorRuntime,
  rig: PetRigDef,
  motions: Map<string, PetMotionClip>,
  reduceMotion = false,
): { transforms: Map<string, BoneWorldTransform>; face: PetFaceKind } {
  const curEval = evaluateMotionPose(motions.get(actor.motionId), actor.motionTimeMs);
  const prevEval =
    actor.prevMotionId && actor.blendAlpha < 1
      ? evaluateMotionPose(motions.get(actor.prevMotionId), actor.prevMotionTimeMs)
      : null;
  const poseBones = prevEval ? blendBoneMaps(prevEval.bones, curEval.bones, actor.blendAlpha) : curEval.bones;
  const face: PetFaceKind = actor.faceOverride ?? curEval.face ?? 'normal';

  const breathAmp = reduceMotion ? 0.008 : 0.022;
  const breath = Math.sin(actor.timeSec * 2.3) * breathAmp;

  const map = new Map<string, BoneWorldTransform>();
  const resolveBone = (bone: PetBoneDef): BoneWorldTransform => {
    const cached = map.get(bone.id);
    if (cached) return cached;

    const parentTr: BoneWorldTransform =
      bone.parent && rig.bones.some((x) => x.id === bone.parent)
        ? resolveBone(rig.bones.find((x) => x.id === bone.parent)!)
        : {
            id: '__origin__',
            x: 0,
            y: 0,
            rotRad: actor.dragTiltDeg * DEG2RAD,
            sx: actor.squashX,
            sy: actor.squashY,
          };

    const anim = poseBones[bone.id] ?? (bone.tag ? poseBones[bone.tag] : undefined) ?? {};
    const springDeg = actor.springs[bone.id]?.angle ?? 0;

    // 呼吸微动自动叠加到 body / head
    let extraY = 0;
    let extraRot = 0;
    if (bone.tag === 'body' || bone.tag === 'hip') {
      extraY = -breath * 48;
    } else if (bone.tag === 'head') {
      extraRot = Math.sin(actor.timeSec * 1.45) * (reduceMotion ? 0.5 : 1.8);
    }

    const localX = bone.pivot[0] + (anim.x ?? 0);
    const localY = bone.pivot[1] + (anim.y ?? 0) + extraY;
    const cos = Math.cos(parentTr.rotRad);
    const sin = Math.sin(parentTr.rotRad);
    const wx = parentTr.x + (localX * parentTr.sx * cos - localY * parentTr.sy * sin);
    const wy = parentTr.y + (localX * parentTr.sx * sin + localY * parentTr.sy * cos);
    const rotRad = parentTr.rotRad + ((anim.rot ?? 0) + springDeg + extraRot) * DEG2RAD;
    const sx = parentTr.sx * (anim.sx ?? 1);
    const sy = parentTr.sy * (anim.sy ?? 1);

    const out: BoneWorldTransform = { id: bone.id, x: wx, y: wy, rotRad, sx, sy };
    map.set(bone.id, out);
    return out;
  };

  for (const b of rig.bones) resolveBone(b);
  return { transforms: map, face };
}

// ============================================================ Canvas 2D 渲染器（带图片/SVG 缓存）

const imageCache = new Map<string, HTMLImageElement>();
const tempImageLoading = new Set<string>();
let globalTempUrlResolver: ((tempPath: string) => Promise<string | null>) | null = null;

/** 注入 temp: 异步解析器，让 Canvas2D 降级路径也能正确加载用户上传的姿态帧与立绘 */
export function setPetCanvasTempResolver(fn: ((tempPath: string) => Promise<string | null>) | null): void {
  globalTempUrlResolver = fn;
}

function getCachedImage(src: string): HTMLImageElement | null {
  if (typeof Image === 'undefined' || !src) return null;
  const hit = imageCache.get(src);
  if (hit) return hit.complete && hit.naturalWidth > 0 ? hit : null;
  if (src.startsWith('temp:') || src.startsWith('pet-asset:')) {
    if (!globalTempUrlResolver || tempImageLoading.has(src)) return null;
    tempImageLoading.add(src);
    void globalTempUrlResolver(src)
      .then((resolved) => {
        if (!resolved) return;
        const img = new Image();
        img.src = resolved;
        imageCache.set(src, img);
      })
      .finally(() => {
        tempImageLoading.delete(src);
      });
    return null;
  }
  const img = new Image();
  img.src = src;
  imageCache.set(src, img);
  return null;
}

function resolveFill(token: string | undefined, palette: PetPalette): string {
  if (!token) return palette.primary;
  if (token in palette) return palette[token as keyof PetPalette];
  return token;
}

/**
 * 精致立体素体白模渲染（告别丑陋圆球粗黑线）：
 * 使用柔和灰白球面/柱面 3D 光影渐变 + 柔和结构轮廓 + 可选关节点标尺，
 * 呈现出工业级雕塑/动画素体人偶（Clay Mannequin）质感。
 */
function drawWhiteModelBone(
  ctx: CanvasRenderingContext2D,
  bone: PetBoneDef,
  palette: PetPalette,
  isWhiteModel: boolean,
): void {
  const sh = bone.baseShape;
  if (!sh || sh.kind === 'none') return;
  const ox = sh.ox ?? 0;
  const oy = sh.oy ?? 0;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  if (isWhiteModel) {
    const rad = Math.max(sh.w, sh.h) * 0.65;
    const g = ctx.createRadialGradient(ox - sh.w * 0.22, oy - sh.h * 0.22, rad * 0.08, ox, oy, rad);
    g.addColorStop(0, '#FFFFFF');
    g.addColorStop(0.58, '#E9EEF7');
    g.addColorStop(1, '#C7D2E6');
    ctx.fillStyle = g;
    ctx.strokeStyle = 'rgba(71, 85, 105, 0.42)';
    ctx.lineWidth = 1.25;
  } else {
    ctx.fillStyle = resolveFill(sh.fillToken, palette);
    ctx.strokeStyle = palette.outline;
    ctx.lineWidth = 1.6;
  }

  ctx.beginPath();
  if (sh.kind === 'circle') {
    ctx.arc(ox, oy, sh.w / 2, 0, Math.PI * 2);
  } else if (sh.kind === 'ellipse') {
    ctx.ellipse(ox, oy, sh.w / 2, sh.h / 2, 0, 0, Math.PI * 2);
  } else if (sh.kind === 'capsule') {
    const r = Math.min(sh.w, sh.h) / 2;
    ctx.roundRect(ox - sh.w / 2, oy - sh.h / 2, sh.w, sh.h, r);
  } else if (sh.kind === 'roundedRect') {
    ctx.roundRect(ox - sh.w / 2, oy - sh.h / 2, sh.w, sh.h, sh.radius ?? 10);
  } else if (sh.kind === 'blob') {
    const rx = sh.w / 2;
    const ry = sh.h / 2;
    ctx.moveTo(ox - rx, oy + ry * 0.35);
    ctx.bezierCurveTo(ox - rx * 1.05, oy - ry * 0.95, ox + rx * 1.05, oy - ry * 0.95, ox + rx, oy + ry * 0.35);
    ctx.bezierCurveTo(ox + rx * 0.95, oy + ry * 1.08, ox - rx * 0.95, oy + ry * 1.08, ox - rx, oy + ry * 0.35);
    ctx.closePath();
  }
  ctx.fill();
  if (sh.stroke !== false) ctx.stroke();

  // 白模头部十字参考辅助线（极柔和，凸显专业动漫人偶素体立体感）
  if (isWhiteModel && bone.tag === 'head') {
    ctx.strokeStyle = 'rgba(99, 102, 241, 0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(ox, oy - sh.h * 0.45);
    ctx.lineTo(ox, oy + sh.h * 0.45);
    ctx.moveTo(ox - sh.w * 0.44, oy + 2);
    ctx.quadraticCurveTo(ox, oy + 6, ox + sh.w * 0.44, oy + 2);
    ctx.stroke();
  }
}

function drawSkeletonOverlay(ctx: CanvasRenderingContext2D, rig: PetRigDef, transforms: Map<string, BoneWorldTransform>): void {
  ctx.save();
  ctx.strokeStyle = 'rgba(99, 102, 241, 0.42)';
  ctx.lineWidth = 1.2;
  for (const b of rig.bones) {
    if (!b.parent) continue;
    const a = transforms.get(b.parent);
    const c = transforms.get(b.id);
    if (!a || !c) continue;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(c.x, c.y);
    ctx.stroke();
  }
  for (const b of rig.bones) {
    const tr = transforms.get(b.id);
    if (!tr) continue;
    ctx.fillStyle = b.spring ? '#EC4899' : '#6366F1';
    ctx.beginPath();
    ctx.arc(tr.x, tr.y, b.spring ? 2.6 : 2.1, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

export function drawParticles(ctx: CanvasRenderingContext2D, particles: PetParticle[]): void {
  for (const p of particles) {
    const alpha = Math.max(0, 1 - p.life / p.maxLife);
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(p.x, p.y);
    ctx.font = `bold ${Math.round(p.size)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const glyph =
      p.kind === 'heart'
        ? '♥'
        : p.kind === 'sparkle'
          ? '✦'
          : p.kind === 'zzz'
            ? 'Z'
            : p.kind === 'music'
              ? '♪'
              : p.kind === 'sweat'
                ? '💧'
                : p.kind === 'alert'
                  ? '!'
                  : '★';
    ctx.fillStyle =
      p.kind === 'heart'
        ? '#FB7185'
        : p.kind === 'sparkle' || p.kind === 'star'
          ? '#FACC15'
          : p.kind === 'zzz'
            ? '#93C5FD'
            : p.kind === 'music'
              ? '#A78BFA'
              : '#F59E0B';
    ctx.fillText(glyph, 0, 0);
    ctx.restore();
  }
}

export interface RenderPetOptions {
  character: PetCharacterDoc;
  rig: PetRigDef;
  partsMap: Map<string, PetPartAsset>;
  motions: Map<string, PetMotionClip>;
  reduceMotion?: boolean;
  /** 当外部 WebGL2 已绘制漫级网格主体时置 true，本层仅叠加装饰部件、脚底投影与粒子 */
  atlasDrawnByWebGL?: boolean;
  /** 白模模式下显示精致工程骨骼连线与弹簧关节节点 */
  showSkeletonOverlay?: boolean;
  /** 可选自定义原点（用于工坊预览画布居中绘制）；省略则按 actor.x, actor.y 绘制 */
  origin?: { x: number; y: number };
}

/** 在 Canvas 2D 上下文绘制角色（支持：1) 立体素体白模 + 骨架标尺；2) 漫级 WebGL2 叠加饰品/粒子；3) WebGL 不可用时的 Canvas2D 贴图降级） */
export function renderPetActor(
  ctx: CanvasRenderingContext2D,
  actor: PetActorRuntime,
  opts: RenderPetOptions,
): void {
  const { character, rig, partsMap, motions, reduceMotion, origin, atlasDrawnByWebGL, showSkeletonOverlay } = opts;
  const { transforms, face } = computeBoneWorldTransforms(actor, rig, motions, reduceMotion);
  const activeClip = motions.get(actor.motionId);
  const hasAtlasOrSprite = Boolean(character.atlas?.layers.length || character.spriteBase?.idleUrl);
  const isWhiteModel = !hasAtlasOrSprite && (character.renderMode === 'white_model' || character.rigId === 'white_model');

  // 合并常驻装备 + 当前动作临时道具
  const mergedEquipped: Record<string, EquippedPart[]> = {};
  for (const [slotId, list] of Object.entries(character.equipped ?? {})) {
    if (Array.isArray(list) && list.length) mergedEquipped[slotId] = [...list];
  }
  if (activeClip?.tempParts?.length) {
    for (const tp of activeClip.tempParts) {
      mergedEquipped[tp.slot] = [...(mergedEquipped[tp.slot] ?? []), { partId: tp.partId }];
    }
  }

  const px = origin ? origin.x : actor.x;
  const py = origin ? origin.y : actor.y;
  const peekShift = actor.peekingSide === 'left' ? -18 * actor.scale : actor.peekingSide === 'right' ? 18 * actor.scale : 0;

  ctx.save();
  ctx.translate(px + peekShift, py);

  // 脚底柔和投影
  if (actor.grounded || origin) {
    ctx.fillStyle = 'rgba(15, 23, 42, 0.16)';
    ctx.beginPath();
    ctx.ellipse(0, 2, 28 * actor.scale * actor.squashX, 6.5 * actor.scale, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.scale(actor.facing * actor.scale, actor.scale);

  // Canvas2D 降级：当 WebGL2 不可用或未绘出 atlas 时，同样支持 motionFrames 多姿态帧 + 表情变体
  if (hasAtlasOrSprite && !atlasDrawnByWebGL) {
    let imgUrl = character.spriteBase?.idleUrl || '';
    let poseOffsetY = 0;
    if (character.atlas?.layers.length) {
      const layer = character.atlas.layers[0];
      const poseFrame = resolveMotionSpriteFrame(layer, actor.motionId, actor.motionTimeMs);
      if (poseFrame) {
        imgUrl = poseFrame.url;
        poseOffsetY = poseFrame.offsetY;
      } else {
        imgUrl = layer.url;
        if (layer.variants) {
          if (face === 'happy' || face === 'shy' || face === 'wink') imgUrl = layer.variants.happy || layer.variants.blink || layer.url;
          else if (face === 'sleepy' || actor.blinkValue > 0.62) imgUrl = layer.variants.blink || layer.url;
        }
      }
    } else if (character.spriteBase?.faces?.[face]) {
      imgUrl = character.spriteBase.faces[face]!;
    }
    const img = getCachedImage(imgUrl);
    if (img) {
      const breath = Math.sin(actor.timeSec * 2.25) * (reduceMotion ? 0.008 : 0.02);
      const bodyTr = transforms.get('torso') ?? transforms.get('body');
      const bobY = (bodyTr ? Math.max(-24, Math.min(20, (bodyTr.y + 42) * 0.6)) : 0) + poseOffsetY;
      ctx.save();
      ctx.translate(0, bobY);
      ctx.rotate(actor.dragTiltDeg * DEG2RAD);
      ctx.scale(actor.squashX * (1 + breath * 0.5), actor.squashY * (1 - breath * 0.5));
      const h = character.atlas?.height ?? rig.height;
      const w = character.atlas?.width ?? (img.naturalWidth / Math.max(1, img.naturalHeight)) * h;
      ctx.drawImage(img, -w / 2, -h, w, h);
      ctx.restore();
    }
  }

  // 构建分层渲染队列（白模素体 + 各槽位装饰件统一按 zIndex 排序）
  const drawables: Array<{ z: number; order: number; draw: () => void }> = [];
  let seq = 0;

  if (!hasAtlasOrSprite) {
    for (const b of rig.bones) {
      if (!b.baseShape || b.baseShape.kind === 'none') continue;
      const tr = transforms.get(b.id);
      if (!tr) continue;
      drawables.push({
        z: b.zIndex,
        order: seq++,
        draw: () => {
          ctx.save();
          ctx.translate(tr.x, tr.y);
          ctx.rotate(tr.rotRad);
          ctx.scale(tr.sx, tr.sy);
          drawWhiteModelBone(ctx, b, character.palette, isWhiteModel);
          ctx.restore();
        },
      });
    }
  }

  const slotMap = new Map<string, PetSlotDef>(rig.slots.map((s) => [s.id, s]));
  const boneMap = new Map<string, PetBoneDef>(rig.bones.map((b) => [b.id, b]));

  for (const [slotId, eqList] of Object.entries(mergedEquipped)) {
    const slot = slotMap.get(slotId);
    if (!slot) continue;
    // 漫级图集模式仅叠加装饰/背饰/道具/光效，不覆盖手绘脸与服饰
    if (hasAtlasOrSprite && (slot.category === 'face' || slot.category === 'head')) {
      continue;
    }
    const bone = boneMap.get(slot.boneId);
    const tr = transforms.get(slot.boneId);
    if (!bone || !tr) continue;

    for (const eq of eqList) {
      if (eq.visible === false) continue;
      const asset = partsMap.get(eq.partId);
      if (!asset) continue;
      const z = bone.zIndex + slot.zOffset + (eq.zBias ?? 0);
      drawables.push({
        z,
        order: seq++,
        draw: () => {
          ctx.save();
          ctx.translate(tr.x, tr.y);
          ctx.rotate(tr.rotRad);
          ctx.scale(tr.sx, tr.sy);
          ctx.translate(slot.anchor[0] + (eq.offsetX ?? 0), slot.anchor[1] + (eq.offsetY ?? 0));
          if (eq.rotation) ctx.rotate(eq.rotation * DEG2RAD);
          const sc = (slot.defaultScale ?? 1) * (asset.scale ?? 1) * (eq.scale ?? 1);
          ctx.scale((eq.flipX ? -1 : 1) * sc, sc);

          if (asset.kind === 'builtin' && asset.rendererKey) {
            drawBuiltinPetPart(asset.rendererKey, {
              ctx,
              palette: character.palette,
              face,
              blink: actor.blinkValue,
              gazeX: actor.gazeX * actor.facing,
              gazeY: actor.gazeY,
              timeSec: actor.timeSec,
              colorOverride: eq.colorOverride,
            });
          } else if (asset.kind === 'svg' && asset.svg) {
            const url = buildColoredSvgDataUrl(asset.svg, character.palette, eq.colorOverride);
            const img = getCachedImage(url);
            if (img) ctx.drawImage(img, -36, -36, 72, 72);
          } else if (asset.kind === 'image' && asset.imageUrl) {
            const img = getCachedImage(asset.imageUrl);
            if (img) ctx.drawImage(img, -32, -32, 64, 64);
          }
          ctx.restore();
        },
      });
    }
  }

  drawables.sort((a, b) => (a.z === b.z ? a.order - b.order : a.z - b.z));
  for (const d of drawables) d.draw();

  if (isWhiteModel && showSkeletonOverlay) {
    drawSkeletonOverlay(ctx, rig, transforms);
  }

  // 粒子不随 facing 镜像翻转
  ctx.scale(actor.facing, 1);
  drawParticles(ctx, actor.particles);
  ctx.restore();
}
