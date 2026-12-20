/**
 * Polaris Phone 桌宠标准动作包（.zip）零依赖解析、校验与打包模块：
 * - 规范 ID：polaris.pet.motion_pack.v1；
 * - 复用 media.ts 内置的 WHATWG DecompressionStream/CompressionStream ZIP 编解码（零第三方依赖，Node 22 与 Android WebView 通用）；
 * - 动作包结构：manifest.json + 若干透明 WebP/PNG 帧图（可与 manifest.json 同级或放在 frames/ 目录）；
 * - 支持一键导入到任意 2D 桌宠角色（自动安全路径校验、防目录穿越与体积超限），也支持清空动作包回到轻量 4 件套模式。
 */
import { buildZipBytes, extractZipFileMap } from './media.ts';
import { setCharacterMotionFrames } from './pet.ts';
import type { PetCharacterDoc, PetMotionSpriteFrames } from './pet-types.ts';

export const PET_MOTION_PACK_SCHEMA = 'polaris.pet.motion_pack.v1';
export const PET_MOTION_PACK_RELEASE_URL = 'https://github.com/misxzaiz/Polaris/releases/tag/pet-packs-v1';

const MAX_PACK_BYTES = 25 * 1024 * 1024;
const MAX_UNIQUE_FRAMES = 160;
const MAX_FRAMES_PER_MOTION = 16;

export interface PetMotionPackMotionDef {
  frames: string[];
  fps?: number;
  pingPong?: boolean;
  blendMs?: number;
  offsetY?: number;
}

export interface PetMotionPackManifest {
  schema: typeof PET_MOTION_PACK_SCHEMA;
  packId: string;
  name: string;
  version: string;
  characterId?: string;
  motions: Record<string, PetMotionPackMotionDef>;
}

export interface ParsedPetMotionPack {
  manifest: PetMotionPackManifest;
  /** 规范化相对路径（不含包根目录前缀）-> 图片字节与 MIME */
  files: Map<string, { mime: string; data: Uint8Array }>;
  motionCount: number;
  uniqueFrameCount: number;
}

function normalizeRelPath(raw: string): string {
  const clean = raw.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
  if (!clean || clean.includes('..') || /^[A-Za-z]:/.test(clean) || clean.includes('\0')) {
    throw new Error(`动作包内存在非法文件路径：${raw}`);
  }
  return clean;
}

function mimeForFramePath(relPath: string): string {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  throw new Error(`动作包帧图仅支持 WebP / PNG / JPG：${relPath}`);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** 零依赖解析与校验 .zip 桌宠动作包（兼容根级或单层子目录 manifest.json） */
export async function parsePetMotionPackZip(bytes: Uint8Array): Promise<ParsedPetMotionPack> {
  if (!bytes || bytes.length < 22) {
    throw new Error('不是有效的 ZIP 动作包文件');
  }
  if (bytes.length > MAX_PACK_BYTES) {
    throw new Error(`动作包体积超过上限（最大 ${Math.round(MAX_PACK_BYTES / 1024 / 1024)} MB）`);
  }

  const rawMap = await extractZipFileMap(bytes);
  if (rawMap.size === 0) {
    throw new Error('ZIP 动作包为空或无法读取');
  }

  // 定位 manifest.json（支持位于 ZIP 根目录，或统一包在一层子目录内）
  let manifestKey: string | null = null;
  let prefix = '';
  for (const key of rawMap.keys()) {
    const norm = key.replace(/\\/g, '/').replace(/^\/+/, '');
    if (norm === 'manifest.json') {
      manifestKey = key;
      prefix = '';
      break;
    }
    if (!manifestKey && /^[^/]+\/manifest\.json$/i.test(norm)) {
      manifestKey = key;
      prefix = norm.slice(0, norm.lastIndexOf('/') + 1);
    }
  }
  if (!manifestKey) {
    throw new Error('动作包缺少 manifest.json');
  }

  // 归一化文件名映射（去前导斜杠与反斜杠）
  const normMap = new Map<string, Uint8Array>();
  for (const [k, v] of rawMap.entries()) {
    normMap.set(k.replace(/\\/g, '/').replace(/^\/+/, ''), v);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(rawMap.get(manifestKey)!));
  } catch {
    throw new Error('manifest.json 不是有效的 JSON');
  }
  if (!parsedJson || typeof parsedJson !== 'object') {
    throw new Error('manifest.json 结构无效');
  }
  const obj = parsedJson as Record<string, unknown>;
  if (obj.schema !== PET_MOTION_PACK_SCHEMA) {
    throw new Error(`不支持的动作包格式（期望 ${PET_MOTION_PACK_SCHEMA}，实际 ${String(obj.schema ?? '无')}）`);
  }
  const rawMotions = obj.motions;
  if (!rawMotions || typeof rawMotions !== 'object' || Array.isArray(rawMotions)) {
    throw new Error('manifest.json 缺少有效的 motions 定义');
  }

  const motions: Record<string, PetMotionPackMotionDef> = {};
  const files = new Map<string, { mime: string; data: Uint8Array }>();

  for (const [motionId, rawDef] of Object.entries(rawMotions as Record<string, unknown>)) {
    const mid = motionId.trim();
    if (!mid || !rawDef || typeof rawDef !== 'object') continue;
    const def = rawDef as Record<string, unknown>;
    const rawFrames = Array.isArray(def.frames) ? def.frames : [];
    const cleanFrames: string[] = [];

    for (const f of rawFrames.slice(0, MAX_FRAMES_PER_MOTION)) {
      if (typeof f !== 'string' || !f.trim()) continue;
      const rel = normalizeRelPath(f.trim());
      const mime = mimeForFramePath(rel);
      const hit = normMap.get(prefix + rel) ?? normMap.get(prefix + 'frames/' + rel);
      if (!hit || hit.length < 32) {
        throw new Error(`动作包缺失或损坏帧图：${rel}（动作 ${mid}）`);
      }
      if (!files.has(rel)) {
        if (files.size >= MAX_UNIQUE_FRAMES) {
          throw new Error(`动作包帧数超出上限（最多 ${MAX_UNIQUE_FRAMES} 张独立帧）`);
        }
        files.set(rel, { mime, data: hit });
      }
      cleanFrames.push(rel);
    }

    if (cleanFrames.length > 0) {
      motions[mid] = {
        frames: cleanFrames,
        ...(typeof def.fps === 'number' && Number.isFinite(def.fps) ? { fps: Math.max(1, Math.min(24, Math.round(def.fps))) } : {}),
        ...(def.pingPong === true ? { pingPong: true } : {}),
        ...(typeof def.blendMs === 'number' && Number.isFinite(def.blendMs) ? { blendMs: Math.max(0, Math.min(400, Math.round(def.blendMs))) } : {}),
        ...(typeof def.offsetY === 'number' && Number.isFinite(def.offsetY) ? { offsetY: Math.max(-60, Math.min(60, Math.round(def.offsetY))) } : {}),
      };
    }
  }

  const motionCount = Object.keys(motions).length;
  if (motionCount === 0) {
    throw new Error('动作包内没有可用的动作帧条目');
  }

  const manifest: PetMotionPackManifest = {
    schema: PET_MOTION_PACK_SCHEMA,
    packId: typeof obj.packId === 'string' && obj.packId.trim() ? obj.packId.trim().slice(0, 64) : 'custom_pack',
    name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 48) : '桌宠动作包',
    version: typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim().slice(0, 24) : '1.0.0',
    ...(typeof obj.characterId === 'string' && obj.characterId.trim() ? { characterId: obj.characterId.trim().slice(0, 48) } : {}),
    motions,
  };

  return { manifest, files, motionCount, uniqueFrameCount: files.size };
}

/** 构造标准 .zip 桌宠动作包字节流（供打包脚本与测试使用） */
export async function buildPetMotionPackZip(
  manifest: PetMotionPackManifest,
  files: Map<string, Uint8Array>,
): Promise<Uint8Array> {
  const entries: Array<{ name: string; data: Uint8Array }> = [
    { name: 'manifest.json', data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) },
  ];
  for (const [relPath, data] of files.entries()) {
    entries.push({ name: normalizeRelPath(relPath), data });
  }
  return await buildZipBytes(entries);
}

/** 把已落盘到 temp: 的动作包帧路径批量绑定到角色（保留每个动作的 fps / pingPong / blendMs / offsetY） */
export function applyPetMotionPackToCharacter(
  char: PetCharacterDoc,
  manifest: PetMotionPackManifest,
  savedPathByFile: Map<string, string>,
): PetCharacterDoc {
  let next = char;
  for (const [motionId, def] of Object.entries(manifest.motions)) {
    const urls = def.frames.map((rel) => savedPathByFile.get(rel)).filter((u): u is string => Boolean(u));
    if (!urls.length) continue;
    const spec: PetMotionSpriteFrames = {
      frames: urls,
      ...(typeof def.fps === 'number' ? { fps: def.fps } : {}),
      ...(def.pingPong ? { pingPong: true } : {}),
      ...(typeof def.blendMs === 'number' ? { blendMs: def.blendMs } : {}),
      ...(typeof def.offsetY === 'number' ? { offsetY: def.offsetY } : {}),
    };
    next = setCharacterMotionFrames(next, motionId, spec);
  }
  return next;
}

/** 清空角色全部已绑定的动作姿态帧（回到轻量 base + blink + happy 网格动画模式） */
export function clearAllCharacterMotionFrames(char: PetCharacterDoc): PetCharacterDoc {
  if (!char.atlas?.layers.length) return char;
  const layers = char.atlas.layers.map((l, i) => {
    if (i !== 0 || !l.motionFrames) return l;
    const rest = { ...l };
    delete rest.motionFrames;
    return rest;
  });
  return {
    ...char,
    atlas: { ...char.atlas, layers },
    updatedAt: Date.now(),
  };
}
