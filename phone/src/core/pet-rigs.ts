/**
 * 标准可定义骨骼白模库（v4.1 精简定稿版）：
 * - 只内置 1 套高比例立体「标准动漫素体白模（white_model）」：
 *   2.5 头身日系 Q 版标准比例（16 骨 + 12 标准化可替换饰品/道具槽位），干净柔和的 3D 体积素体光影；
 * - 既可作为调动作/验证行为规则/拼装全部位饰品的专业素体，也是「漫级成品角色」和未来自定义角色的共同骨骼坐标底座；
 * - 完整保留 validatePetRig，支持用户与 AI 随时注册任意新白模。
 */
import type { PetRigDef } from './pet-types.ts';

export const PET_ID_RE = /^[a-z][a-z0-9_-]{1,35}$/;

export const RIG_WHITE_MODEL: PetRigDef = {
  id: 'white_model',
  name: '标准素体白模',
  desc: '2.5 头身二次元标准人偶素体（16 骨 + 12 标准化拼装槽位），带立体体积光影与关节点，用于调动作、试穿搭与漫级角色底座',
  builtin: true,
  width: 120,
  height: 150,
  squashFactor: 1.0,
  bones: [
    { id: 'root', parent: null, tag: 'root', pivot: [0, 0], length: 0, zIndex: 0 },
    { id: 'hip', parent: 'root', tag: 'hip', pivot: [0, -32], length: 12, zIndex: 10 },
    {
      id: 'tail',
      parent: 'hip',
      tag: 'tail',
      pivot: [10, 0],
      length: 30,
      zIndex: 4,
      spring: { stiffness: 105, damping: 9.5, maxAngle: 40, inertia: 0.48 },
    },
    {
      id: 'legL',
      parent: 'hip',
      tag: 'legL',
      pivot: [-8, 3],
      length: 28,
      zIndex: 8,
      baseShape: { kind: 'capsule', w: 11.5, h: 29, ox: 0, oy: 14, fillToken: 'skin', stroke: true },
    },
    {
      id: 'legR',
      parent: 'hip',
      tag: 'legR',
      pivot: [8, 3],
      length: 28,
      zIndex: 8,
      baseShape: { kind: 'capsule', w: 11.5, h: 29, ox: 0, oy: 14, fillToken: 'skin', stroke: true },
    },
    {
      id: 'torso',
      parent: 'hip',
      tag: 'body',
      pivot: [0, -2],
      length: 36,
      zIndex: 12,
      baseShape: { kind: 'roundedRect', w: 30, h: 36, ox: 0, oy: -18, radius: 13, fillToken: 'primary', stroke: true },
    },
    {
      id: 'wingBack',
      parent: 'torso',
      tag: 'wing',
      pivot: [0, -22],
      length: 26,
      zIndex: 5,
      spring: { stiffness: 130, damping: 11, maxAngle: 24, inertia: 0.32 },
    },
    {
      id: 'collar',
      parent: 'torso',
      tag: 'collar',
      pivot: [0, -34],
      length: 12,
      zIndex: 18,
      spring: { stiffness: 155, damping: 13, maxAngle: 18, inertia: 0.22 },
    },
    {
      id: 'armL',
      parent: 'torso',
      tag: 'armL',
      pivot: [-16, -29],
      length: 26,
      zIndex: 14,
      baseShape: { kind: 'capsule', w: 9.5, h: 26, ox: 0, oy: 12, fillToken: 'skin', stroke: true },
    },
    {
      id: 'armR',
      parent: 'torso',
      tag: 'armR',
      pivot: [16, -29],
      length: 26,
      zIndex: 16,
      baseShape: { kind: 'capsule', w: 9.5, h: 26, ox: 0, oy: 12, fillToken: 'skin', stroke: true },
    },
    { id: 'propL', parent: 'armL', tag: 'propL', pivot: [-3, 24], length: 16, zIndex: 17 },
    { id: 'propR', parent: 'armR', tag: 'propR', pivot: [3, 24], length: 16, zIndex: 26 },
    {
      id: 'head',
      parent: 'torso',
      tag: 'head',
      pivot: [0, -38],
      length: 58,
      zIndex: 20,
      baseShape: { kind: 'ellipse', w: 56, h: 56, ox: 0, oy: -28, fillToken: 'skin', stroke: true },
    },
    {
      id: 'hairBack',
      parent: 'head',
      tag: 'hairBack',
      pivot: [0, -32],
      length: 52,
      zIndex: 6,
      spring: { stiffness: 92, damping: 9, maxAngle: 28, inertia: 0.45 },
    },
    {
      id: 'ears',
      parent: 'head',
      tag: 'earL',
      pivot: [0, -52],
      length: 18,
      zIndex: 23,
      spring: { stiffness: 165, damping: 11, maxAngle: 24, inertia: 0.34 },
    },
    {
      id: 'hat',
      parent: 'head',
      tag: 'hat',
      pivot: [0, -57],
      length: 20,
      zIndex: 29,
      spring: { stiffness: 185, damping: 14, maxAngle: 16, inertia: 0.22 },
    },
  ],
  slots: [
    { id: 'aura', label: '脚底光效', category: 'prop', boneId: 'root', anchor: [0, 0], zOffset: -10, multi: true, defaultScale: 1 },
    { id: 'tail', label: '尾巴', category: 'back', boneId: 'tail', anchor: [0, 0], zOffset: 0, defaultScale: 1 },
    { id: 'wingBack', label: '背饰/翅膀', category: 'back', boneId: 'wingBack', anchor: [0, 0], zOffset: 0, defaultScale: 1 },
    { id: 'collar', label: '围巾/领饰', category: 'body', boneId: 'collar', anchor: [0, 2], zOffset: 1, defaultScale: 0.95 },
    { id: 'ears', label: '兽耳', category: 'acc', boneId: 'ears', anchor: [0, 2], zOffset: 1, defaultScale: 1 },
    { id: 'faceAcc', label: '面饰/眼镜', category: 'acc', boneId: 'head', anchor: [0, -25], zOffset: 6, multi: true, defaultScale: 1 },
    { id: 'hat', label: '头饰/帽子', category: 'acc', boneId: 'hat', anchor: [0, 0], zOffset: 1, multi: true, defaultScale: 1 },
    { id: 'propL', label: '左手道具', category: 'prop', boneId: 'propL', anchor: [0, 0], zOffset: 1, defaultScale: 0.9 },
    { id: 'propR', label: '右手道具', category: 'prop', boneId: 'propR', anchor: [0, 0], zOffset: 1, defaultScale: 0.95 },
  ],
};

/** 正常动漫 6 头身标准 2D 白模骨架（112×192，修长头身比，与 Q 版 2.5 头身并存） */
export const RIG_NORMAL_ANIME: PetRigDef = {
  id: 'normal_anime',
  name: '正常比例白模 (6头身)',
  desc: '修长 6 头身 2D 二次元标准人偶骨架（16 骨），独立双臂双腿关节可真实挥手、迈步、坐底栏晃腿',
  builtin: true,
  width: 112,
  height: 192,
  squashFactor: 1.0,
  bones: [
    { id: 'root', parent: null, tag: 'root', pivot: [0, 0], length: 0, zIndex: 0 },
    { id: 'hip', parent: 'root', tag: 'hip', pivot: [0, -68], length: 14, zIndex: 10 },
    {
      id: 'tail',
      parent: 'hip',
      tag: 'tail',
      pivot: [10, 0],
      length: 34,
      zIndex: 4,
      spring: { stiffness: 105, damping: 9.5, maxAngle: 40, inertia: 0.48 },
    },
    {
      id: 'legL',
      parent: 'hip',
      tag: 'legL',
      pivot: [-9, 4],
      length: 62,
      zIndex: 8,
      baseShape: { kind: 'capsule', w: 12, h: 64, ox: 0, oy: 31, fillToken: 'skin', stroke: true },
    },
    {
      id: 'legR',
      parent: 'hip',
      tag: 'legR',
      pivot: [9, 4],
      length: 62,
      zIndex: 8,
      baseShape: { kind: 'capsule', w: 12, h: 64, ox: 0, oy: 31, fillToken: 'skin', stroke: true },
    },
    {
      id: 'torso',
      parent: 'hip',
      tag: 'body',
      pivot: [0, -2],
      length: 54,
      zIndex: 12,
      baseShape: { kind: 'roundedRect', w: 32, h: 54, ox: 0, oy: -27, radius: 13, fillToken: 'primary', stroke: true },
    },
    {
      id: 'wingBack',
      parent: 'torso',
      tag: 'wing',
      pivot: [0, -34],
      length: 30,
      zIndex: 5,
      spring: { stiffness: 130, damping: 11, maxAngle: 24, inertia: 0.32 },
    },
    {
      id: 'collar',
      parent: 'torso',
      tag: 'collar',
      pivot: [0, -52],
      length: 12,
      zIndex: 18,
      spring: { stiffness: 155, damping: 13, maxAngle: 18, inertia: 0.22 },
    },
    {
      id: 'armL',
      parent: 'torso',
      tag: 'armL',
      pivot: [-18, -46],
      length: 48,
      zIndex: 14,
      baseShape: { kind: 'capsule', w: 9.5, h: 48, ox: 0, oy: 23, fillToken: 'skin', stroke: true },
    },
    {
      id: 'armR',
      parent: 'torso',
      tag: 'armR',
      pivot: [18, -46],
      length: 48,
      zIndex: 16,
      baseShape: { kind: 'capsule', w: 9.5, h: 48, ox: 0, oy: 23, fillToken: 'skin', stroke: true },
    },
    { id: 'propL', parent: 'armL', tag: 'propL', pivot: [-2, 46], length: 16, zIndex: 17 },
    { id: 'propR', parent: 'armR', tag: 'propR', pivot: [2, 46], length: 16, zIndex: 26 },
    {
      id: 'head',
      parent: 'torso',
      tag: 'head',
      pivot: [0, -56],
      length: 36,
      zIndex: 20,
      baseShape: { kind: 'ellipse', w: 34, h: 38, ox: 0, oy: -19, fillToken: 'skin', stroke: true },
    },
    {
      id: 'hairBack',
      parent: 'head',
      tag: 'hairBack',
      pivot: [0, -24],
      length: 56,
      zIndex: 6,
      spring: { stiffness: 92, damping: 9, maxAngle: 28, inertia: 0.45 },
    },
    {
      id: 'ears',
      parent: 'head',
      tag: 'earL',
      pivot: [0, -37],
      length: 16,
      zIndex: 23,
      spring: { stiffness: 165, damping: 11, maxAngle: 24, inertia: 0.34 },
    },
    {
      id: 'hat',
      parent: 'head',
      tag: 'hat',
      pivot: [0, -40],
      length: 18,
      zIndex: 29,
      spring: { stiffness: 185, damping: 14, maxAngle: 16, inertia: 0.22 },
    },
  ],
  slots: RIG_WHITE_MODEL.slots,
};

/** 兼容别名（旧持久化角色引用 chibi_human 时自动映射到标准白模） */
export const RIG_CHIBI_HUMAN = RIG_WHITE_MODEL;

export const BUILTIN_PET_RIGS: PetRigDef[] = [RIG_NORMAL_ANIME, RIG_WHITE_MODEL];

/** 校验用户/AI 注册的自定义白模：检查 ID、无环骨骼树、槽位绑定存在 */
export function validatePetRig(raw: unknown): { rig?: PetRigDef; error?: string } {
  if (!raw || typeof raw !== 'object') return { error: '白模定义必须是对象' };
  const o = raw as Record<string, unknown>;
  const id = String(o.id ?? '').trim();
  if (!PET_ID_RE.test(id)) return { error: '白模 id 需为 2~36 位小写字母/数字/下划线/连字符，且以字母开头' };
  const name = String(o.name ?? id).trim().slice(0, 32);
  const desc = String(o.desc ?? '').trim().slice(0, 160);
  const bones = Array.isArray(o.bones) ? o.bones : [];
  if (!bones.length || bones.length > 48) return { error: '白模至少包含 1 根骨骼，最多 48 根' };

  const boneIds = new Set<string>();
  const cleanBones: PetRigDef['bones'] = [];
  for (const b of bones) {
    if (!b || typeof b !== 'object') return { error: '存在无效骨骼项' };
    const bo = b as Record<string, unknown>;
    const bid = String(bo.id ?? '').trim();
    if (!bid || boneIds.has(bid)) return { error: `骨骼 id 无效或重复：${bid}` };
    boneIds.add(bid);
    const pv = Array.isArray(bo.pivot) && bo.pivot.length >= 2 ? bo.pivot : [0, 0];
    cleanBones.push({
      id: bid,
      parent: typeof bo.parent === 'string' && bo.parent.trim() ? bo.parent.trim() : null,
      tag: typeof bo.tag === 'string' ? bo.tag.trim() : undefined,
      pivot: [Number(pv[0]) || 0, Number(pv[1]) || 0],
      length: Math.max(0, Math.min(200, Number(bo.length) || 0)),
      zIndex: Number.isFinite(Number(bo.zIndex)) ? Number(bo.zIndex) : 10,
      ...(bo.baseShape && typeof bo.baseShape === 'object' ? { baseShape: bo.baseShape as PetRigDef['bones'][number]['baseShape'] } : {}),
      ...(bo.spring && typeof bo.spring === 'object' ? { spring: bo.spring as PetRigDef['bones'][number]['spring'] } : {}),
    });
  }

  const parentMap = new Map(cleanBones.map((b) => [b.id, b.parent]));
  for (const b of cleanBones) {
    if (b.parent && !boneIds.has(b.parent)) return { error: `骨骼 ${b.id} 的父骨骼 ${b.parent} 不存在` };
    const visited = new Set<string>([b.id]);
    let cur = b.parent;
    while (cur) {
      if (visited.has(cur)) return { error: `骨骼树存在环路：${cur}` };
      visited.add(cur);
      cur = parentMap.get(cur) ?? null;
    }
  }

  const rawSlots = Array.isArray(o.slots) ? o.slots : [];
  const cleanSlots: PetRigDef['slots'] = [];
  for (const s of rawSlots) {
    if (!s || typeof s !== 'object') continue;
    const so = s as Record<string, unknown>;
    const sid = String(so.id ?? '').trim();
    const boneId = String(so.boneId ?? '').trim();
    if (!sid || !boneIds.has(boneId)) continue;
    const anc = Array.isArray(so.anchor) && so.anchor.length >= 2 ? so.anchor : [0, 0];
    const cat = String(so.category ?? 'acc');
    const validCat = (['head', 'face', 'acc', 'body', 'back', 'prop'].includes(cat) ? cat : 'acc') as PetRigDef['slots'][number]['category'];
    cleanSlots.push({
      id: sid,
      label: String(so.label ?? sid).trim().slice(0, 20),
      category: validCat,
      boneId,
      anchor: [Number(anc[0]) || 0, Number(anc[1]) || 0],
      zOffset: Number.isFinite(Number(so.zOffset)) ? Number(so.zOffset) : 1,
      multi: so.multi === true,
      defaultScale: Number.isFinite(Number(so.defaultScale)) ? Math.max(0.2, Math.min(3, Number(so.defaultScale))) : 1,
    });
  }

  return {
    rig: {
      id,
      name,
      desc,
      width: Math.max(48, Math.min(240, Number(o.width) || 120)),
      height: Math.max(48, Math.min(260, Number(o.height) || 150)),
      squashFactor: Number.isFinite(Number(o.squashFactor)) ? Math.max(0.2, Math.min(2.5, Number(o.squashFactor))) : 1,
      bones: cleanBones,
      slots: cleanSlots,
    },
  };
}
