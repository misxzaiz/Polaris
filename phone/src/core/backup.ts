/**
 * 存储可靠性与自动快照核心模块（纯逻辑，零 DOM 依赖，可直接被 node:test 覆盖）：
 * - localStorage 数据哨兵（区分“全新安装首次使用”与“IndexedDB 静默变空”）；
 * - 自动快照覆盖硬门控（防止异常空态把好备份覆盖为空）；
 * - 快照体积守卫（超阈值时保全部会话文本/工具/元信息，仅降级早期超大 base64）；
 * - 桌宠专属资产路径（pet-asset:）规范化、引用收集与 temp: -> pet-asset: 迁移辅助。
 */
import type { Kv } from './settings.ts';
import type { PetCharacterDoc, PetStoreBundle } from './pet-types.ts';
import type { SessionDoc } from './types.ts';

export const DATA_SENTINEL_KEY = 'polaris-phone.data-sentinel.v1';

/** 桌宠持久化图片资产独立命名空间（不进入 temp-files，免受 160 条 LRU 与清空临时文件波及） */
export const PET_ASSETS_NS = 'pet-assets';
export const PET_ASSET_PREFIX = 'pet-asset:';

export const MAX_AUTO_BACKUP_BYTES = 24 * 1024 * 1024;
const INLINE_DATA_TRIM_THRESHOLD = 40_000;

const BUILTIN_PET_SEED_IDS = new Set(['anime_star', 'anime_boy', 'white_normal', 'white_chibi']);

export interface DataSentinel {
  v: 1;
  sessionsCount: number;
  hasCustomPet: boolean;
  petEnabled: boolean;
  memoriesCount: number;
  updatedAt: number;
  origin: string;
  /** 用户显式执行过清空全部会话的时间戳（防误报空库异常） */
  explicitSessionsClearedAt?: number;
}

export interface StorageObservedState {
  sessionsCount: number;
  hasCustomPet: boolean;
  petEnabled: boolean;
  memoriesCount: number;
}

export interface StorageAnomalyInfo {
  detectedAt: number;
  reason: string;
  expected: DataSentinel;
  observed: StorageObservedState;
}

export interface NativeBackupEntry {
  id: string;
  at: number;
  bytes: number;
  sessionsCount: number;
  petCustomCount: number;
  memoryCount: number;
  reason?: string;
}

export interface StorageHealthInfo {
  persisted: boolean | null;
  usageBytes: number | null;
  quotaBytes: number | null;
  ratio: number | null;
  checkedAt: number;
}

export interface InitErrorDetail {
  stage: 'open' | 'init';
  name: string;
  message: string;
  origin: string;
  dbVersion: number;
  at: number;
}

export function isStoredAssetUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  return url.startsWith(PET_ASSET_PREFIX) || url.startsWith('temp:');
}

export function normalizePetAssetRel(raw: string): string {
  const s = String(raw ?? '').trim().replace(/\\/g, '/');
  const body = s.startsWith(PET_ASSET_PREFIX)
    ? s.slice(PET_ASSET_PREFIX.length)
    : s.startsWith('temp:')
      ? s.slice(5)
      : s;
  const clean = body.replace(/^\/+/, '');
  if (!clean || clean.includes('..') || /[\0\r\n]/.test(clean) || /^[A-Za-z]:/.test(clean)) {
    throw new Error(`非法桌宠资产路径：${raw}`);
  }
  return clean;
}

export function toPetAssetPath(rel: string): string {
  return `${PET_ASSET_PREFIX}${normalizePetAssetRel(rel)}`;
}

/** 判断当前桌宠包是否包含用户自定义内容（非默认角色 / 自定义立绘或动作帧 / 自定义骨骼部件动作） */
export function hasCustomizedPetBundle(bundle: PetStoreBundle | null | undefined): boolean {
  if (!bundle) return false;
  if (bundle.customRigs.length > 0 || bundle.customParts.length > 0 || bundle.customMotions.length > 0) return true;
  if (Array.isArray(bundle.prefs.deletedSeedIds) && bundle.prefs.deletedSeedIds.length > 0) return true;
  for (const ch of bundle.characters) {
    if (!BUILTIN_PET_SEED_IDS.has(ch.id)) return true;
    const layer0 = ch.atlas?.layers?.[0];
    if (layer0?.url && (layer0.url.startsWith(PET_ASSET_PREFIX) || layer0.url.startsWith('temp:') || layer0.url.startsWith('data:'))) {
      return true;
    }
    if (layer0?.motionFrames && Object.keys(layer0.motionFrames).length > 0) return true;
    if (ch.spriteBase?.idleUrl) return true;
  }
  return false;
}

export function countCustomPetCharacters(bundle: PetStoreBundle | null | undefined): number {
  if (!bundle) return 0;
  let n = 0;
  for (const ch of bundle.characters) {
    if (!BUILTIN_PET_SEED_IDS.has(ch.id)) {
      n += 1;
      continue;
    }
    const layer0 = ch.atlas?.layers?.[0];
    if (layer0?.motionFrames && Object.keys(layer0.motionFrames).length > 0) {
      n += 1;
    }
  }
  return n;
}

// ---------- localStorage 哨兵 ----------

export function loadDataSentinel(kv: Kv): DataSentinel | null {
  try {
    const raw = kv.get(DATA_SENTINEL_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (!o || typeof o !== 'object') return null;
    return {
      v: 1,
      sessionsCount: Math.max(0, Math.round(Number(o.sessionsCount) || 0)),
      hasCustomPet: Boolean(o.hasCustomPet),
      petEnabled: Boolean(o.petEnabled),
      memoriesCount: Math.max(0, Math.round(Number(o.memoriesCount) || 0)),
      updatedAt: Number(o.updatedAt) || 0,
      origin: typeof o.origin === 'string' ? o.origin : '',
      ...(typeof o.explicitSessionsClearedAt === 'number' && Number.isFinite(o.explicitSessionsClearedAt)
        ? { explicitSessionsClearedAt: o.explicitSessionsClearedAt }
        : {}),
    };
  } catch {
    return null;
  }
}

export function saveDataSentinel(kv: Kv, sentinel: DataSentinel): void {
  try {
    kv.set(DATA_SENTINEL_KEY, JSON.stringify(sentinel));
  } catch {
    /* ignore */
  }
}

export function updateDataSentinel(
  kv: Kv,
  patch: Partial<Omit<DataSentinel, 'v' | 'updatedAt'>>,
  opts: { allowShrinkSessions?: boolean; origin?: string; now?: number } = {},
): DataSentinel {
  const prev = loadDataSentinel(kv);
  const now = opts.now ?? Date.now();
  const nextSessions =
    patch.sessionsCount !== undefined
      ? opts.allowShrinkSessions
        ? Math.max(0, Math.round(patch.sessionsCount))
        : Math.max(prev?.sessionsCount ?? 0, Math.round(patch.sessionsCount))
      : (prev?.sessionsCount ?? 0);
  const next: DataSentinel = {
    v: 1,
    sessionsCount: nextSessions,
    hasCustomPet: patch.hasCustomPet !== undefined ? (opts.allowShrinkSessions ? patch.hasCustomPet : Boolean(prev?.hasCustomPet || patch.hasCustomPet)) : Boolean(prev?.hasCustomPet),
    petEnabled: patch.petEnabled !== undefined ? patch.petEnabled : Boolean(prev?.petEnabled),
    memoriesCount:
      patch.memoriesCount !== undefined
        ? opts.allowShrinkSessions
          ? Math.max(0, Math.round(patch.memoriesCount))
          : Math.max(prev?.memoriesCount ?? 0, Math.round(patch.memoriesCount))
        : (prev?.memoriesCount ?? 0),
    updatedAt: now,
    origin: opts.origin ?? prev?.origin ?? (typeof location !== 'undefined' ? location.origin : ''),
    ...(patch.explicitSessionsClearedAt !== undefined
      ? { explicitSessionsClearedAt: patch.explicitSessionsClearedAt }
      : prev?.explicitSessionsClearedAt !== undefined
        ? { explicitSessionsClearedAt: prev.explicitSessionsClearedAt }
        : {}),
  };
  saveDataSentinel(kv, next);
  return next;
}

export function markSessionsExplicitlyCleared(kv: Kv, now = Date.now()): DataSentinel {
  return updateDataSentinel(
    kv,
    { sessionsCount: 0, explicitSessionsClearedAt: now },
    { allowShrinkSessions: true, now },
  );
}

/**
 * 启动期空库异常判定：
 * 只有当哨兵明确记录过历史会话或自定义/启用桌宠，而本次从 IndexedDB 读出的对应数据全部回空时触发。
 */
export function detectStorageAnomaly(
  sentinel: DataSentinel | null,
  observed: StorageObservedState,
  now = Date.now(),
): StorageAnomalyInfo | null {
  if (!sentinel) return null;
  const lostSessions = sentinel.sessionsCount > 0 && observed.sessionsCount === 0;
  const lostPet = (sentinel.hasCustomPet || sentinel.petEnabled) && !observed.hasCustomPet && !observed.petEnabled;
  if (!lostSessions && !lostPet) return null;

  const parts: string[] = [];
  if (lostSessions) parts.push(`原有 ${sentinel.sessionsCount} 个会话，现读取为空`);
  if (lostPet) parts.push('原有桌宠配置/自定义角色，现已回到出厂空白态');
  return {
    detectedAt: now,
    reason: `检测到本地数据库内容异常丢失（${parts.join('；')}）`,
    expected: sentinel,
    observed,
  };
}

// ---------- 自动备份覆盖硬门控 ----------

export function shouldAllowAutoBackup(opts: {
  hasStorageAnomaly: boolean;
  currentSessionsCount: number;
  currentHasCustomPet: boolean;
  currentMemoriesCount: number;
  lastSnapshotSessionsCount: number;
  explicitSessionsCleared?: boolean;
}): { allow: boolean; reason?: string } {
  if (opts.hasStorageAnomaly) {
    return { allow: false, reason: '处于本地数据异常恢复态，禁止覆盖已有快照' };
  }
  const hasAnyData = opts.currentSessionsCount > 0 || opts.currentHasCustomPet || opts.currentMemoriesCount > 0;
  if (!hasAnyData && !opts.explicitSessionsCleared) {
    return { allow: false, reason: '当前无有效数据，无需写入空快照' };
  }
  if (opts.currentSessionsCount === 0 && opts.lastSnapshotSessionsCount > 0 && !opts.explicitSessionsCleared) {
    return { allow: false, reason: '当前会话为空而已有非空快照，拒绝覆盖保护历史备份' };
  }
  return { allow: true };
}

// ---------- 快照体积守卫 ----------

export interface BackupGuardResult {
  json: string;
  bytes: number;
  trimmedAttachments: number;
}

/**
 * 为自动快照控制体积：
 * 默认完整保留所有会话与附件；仅当整包 UTF-8 字节超过 maxBytes 时，
 * 按从早到晚顺序对非最近 3 个会话中的大 base64 附件做占位降级，确保全部文本对话/工具/桌宠/记忆完整落盘。
 */
export function serializeBackupWithSizeGuard(
  payload: Record<string, unknown> & { sessions?: SessionDoc[] },
  maxBytes = MAX_AUTO_BACKUP_BYTES,
): BackupGuardResult {
  const utf8Len = (s: string): number => new TextEncoder().encode(s).length;
  let json = JSON.stringify(payload);
  let bytes = utf8Len(json);
  if (bytes <= maxBytes || !Array.isArray(payload.sessions)) {
    return { json, bytes, trimmedAttachments: 0 };
  }

  let trimmedAttachments = 0;
  const clonedSessions: SessionDoc[] = structuredClone(payload.sessions);
  // 按更新时间升序（最早的会话优先降级超大 base64），尽量保留最近 3 个会话原样
  const order = clonedSessions
    .map((s, idx) => ({ idx, updatedAt: s.updatedAt || 0 }))
    .sort((a, b) => a.updatedAt - b.updatedAt);

  const stripSessionLargeBinaries = (doc: SessionDoc): number => {
    let count = 0;
    for (const msg of doc.messages) {
      if (Array.isArray(msg.content)) {
        msg.content = msg.content.map((part) => {
          if (part.type === 'image' && typeof part.data === 'string' && part.data.length > INLINE_DATA_TRIM_THRESHOLD) {
            count += 1;
            return {
              type: 'text' as const,
              text: `[自动快照已省略大图：${part.name || 'image'}${part.tempPath ? ` (${part.tempPath})` : ''}]`,
            };
          }
          if (part.type === 'file' && typeof part.data === 'string' && part.data.length > INLINE_DATA_TRIM_THRESHOLD) {
            count += 1;
            const copy = { ...part };
            delete copy.data;
            return copy;
          }
          return part;
        });
      }
      if (Array.isArray(msg.tools)) {
        for (const t of msg.tools) {
          if (t.image && typeof t.image.data === 'string' && t.image.data.length > INLINE_DATA_TRIM_THRESHOLD) {
            count += 1;
            delete t.image;
          }
        }
      }
      if (Array.isArray(msg.blocks)) {
        for (const b of msg.blocks) {
          if (b.type === 'tool' && b.trace.image && typeof b.trace.image.data === 'string' && b.trace.image.data.length > INLINE_DATA_TRIM_THRESHOLD) {
            count += 1;
            delete b.trace.image;
          }
        }
      }
    }
    return count;
  };

  // P5-2：超限裁剪不再每会话整包重编码。按“该会话降级前后的局部 JSON 字节差”扣减预算
  //（base64 为 ASCII，局部差与整包差的偏差远小于一个附件本身，只会让预算略保守即多裁一个，
  // 不会漏裁），循环结束后只做最终一次整包编码并回读真实字节数。
  for (let i = 0; i < order.length; i++) {
    const keepRecentPass = i < Math.max(0, order.length - 3);
    if (!keepRecentPass && bytes <= maxBytes) break;
    const doc = clonedSessions[order[i].idx];
    const before = utf8Len(JSON.stringify(doc));
    const stripped = stripSessionLargeBinaries(doc);
    if (stripped > 0) {
      const after = utf8Len(JSON.stringify(doc));
      trimmedAttachments += stripped;
      bytes -= before - after;
      if (bytes <= maxBytes) break;
    }
  }

  json = JSON.stringify({ ...payload, sessions: clonedSessions });
  bytes = utf8Len(json);
  return { json, bytes, trimmedAttachments };
}

// ---------- 桌宠资产引用遍历与路径重写 ----------

/** 收集桌宠角色中所有指定前缀（如 temp: 或 pet-asset:）的图片引用 */
export function collectPetAssetUrls(characters: PetCharacterDoc[], prefix?: string): string[] {
  const out = new Set<string>();
  const add = (u: string | undefined): void => {
    if (!u || typeof u !== 'string') return;
    if (prefix ? u.startsWith(prefix) : isStoredAssetUrl(u)) out.add(u);
  };
  for (const ch of characters) {
    if (ch.atlas) {
      add(ch.atlas.avatarUrl);
      for (const layer of ch.atlas.layers ?? []) {
        add(layer.url);
        if (layer.variants) {
          for (const v of Object.values(layer.variants)) add(v);
        }
        if (layer.motionFrames) {
          for (const spec of Object.values(layer.motionFrames)) {
            for (const f of spec?.frames ?? []) add(f);
          }
        }
      }
    }
    if (ch.spriteBase) {
      add(ch.spriteBase.idleUrl);
      if (ch.spriteBase.faces) {
        for (const v of Object.values(ch.spriteBase.faces)) add(v);
      }
    }
  }
  return [...out];
}

/** 将桌宠角色中的资产引用按映射表无损替换为新路径（用于 temp: -> pet-asset: 自动迁移） */
export function rewritePetAssetUrls(
  characters: PetCharacterDoc[],
  replacements: Map<string, string>,
): { characters: PetCharacterDoc[]; changed: boolean } {
  if (replacements.size === 0) return { characters, changed: false };
  let changed = false;
  const mapUrl = (u: string | undefined): string | undefined => {
    if (!u) return u;
    const next = replacements.get(u);
    if (next && next !== u) {
      changed = true;
      return next;
    }
    return u;
  };
  const nextChars = characters.map((ch) => {
    const copy = structuredClone(ch);
    if (copy.atlas) {
      copy.atlas.avatarUrl = mapUrl(copy.atlas.avatarUrl);
      for (const layer of copy.atlas.layers ?? []) {
        layer.url = mapUrl(layer.url) ?? layer.url;
        if (layer.variants) {
          for (const k of Object.keys(layer.variants) as Array<keyof typeof layer.variants>) {
            layer.variants[k] = mapUrl(layer.variants[k]);
          }
        }
        if (layer.motionFrames) {
          for (const spec of Object.values(layer.motionFrames)) {
            if (spec?.frames) {
              spec.frames = spec.frames.map((f) => mapUrl(f) ?? f);
            }
          }
        }
      }
    }
    if (copy.spriteBase) {
      copy.spriteBase.idleUrl = mapUrl(copy.spriteBase.idleUrl) ?? copy.spriteBase.idleUrl;
      if (copy.spriteBase.faces) {
        for (const k of Object.keys(copy.spriteBase.faces) as Array<keyof typeof copy.spriteBase.faces>) {
          copy.spriteBase.faces[k] = mapUrl(copy.spriteBase.faces[k]);
        }
      }
    }
    return copy;
  });
  return { characters: nextChars, changed };
}
