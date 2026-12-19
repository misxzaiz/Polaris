/**
 * polaris-phone 结构化长期记忆数据模型与配置类型。
 *
 * 设计要点：
 * - 认知分层：rule（行为规范） / profile（身份背景） / preference（偏好习惯） / fact（一般事实） / episode（带 TTL 衰减的近期经历） / secret（隐私凭据，永不注入）；
 * - 双时态状态：active / superseded（被新事实替代但可追溯） / archived / pending（审核模式待确认）；
 * - 多作用域：global / pet.<id> / room.<id> / workspace.<name>；
 * - 动静分离注入：staticText 放 system 尾部保 Prompt Cache，dynamicText 放当轮动态前缀兼顾保鲜与召回。
 */

export type MemoryKind = 'rule' | 'profile' | 'preference' | 'fact' | 'episode' | 'secret';
export type MemoryStatus = 'active' | 'superseded' | 'archived' | 'pending';
export type MemorySource = 'user' | 'tool' | 'reflect' | 'chatroom' | 'miniapp' | 'legacy';

export const GLOBAL_MEMORY_SCOPE = 'global';
export const MAX_MEMORY_TEXT_LEN = 500;
export const MAX_MEMORY_ITEMS_PER_SCOPE = 400;
export const DEFAULT_EPISODE_TTL_DAYS = 14;
export const SUMMARY_MAX_CHARS = 1800;

export const MEMORY_KIND_LABELS: Record<MemoryKind, string> = {
  rule: '行为规则',
  profile: '身份画像',
  preference: '习惯偏好',
  fact: '关键事实',
  episode: '近期经历',
  secret: '隐私凭据',
};

export const MEMORY_KIND_PRIORITY: Record<MemoryKind, number> = {
  rule: 5,
  profile: 4,
  preference: 3,
  fact: 2,
  episode: 1,
  secret: 6,
};

export interface MemoryItem {
  id: string;
  scope: string;
  kind: MemoryKind;
  text: string;
  entities: string[];
  pinned: boolean;
  status: MemoryStatus;
  supersededBy?: string;
  confidence: number;
  source: MemorySource;
  sourceSessionId?: string;
  reason?: string;
  createdAt: number;
  updatedAt: number;
  lastHitAt?: number;
  hitCount: number;
  expiresAt?: number;
}

export interface MemoryConflict {
  id: string;
  aId: string;
  bId: string;
  aText: string;
  bText: string;
  note: string;
  createdAt: number;
}

export interface MemoryHistoryEntry {
  id: string;
  at: number;
  kind: 'reflect' | 'compile' | 'tool' | 'user';
  ok: boolean;
  detail: string;
  addedIds?: string[];
  supersededIds?: Array<{ oldId: string; newId: string }>;
  forgottenIds?: string[];
  undone?: boolean;
}

export interface MemoryScopeMeta {
  scope: string;
  summary: string;
  summaryBasedOn: number;
  summaryDirty: boolean;
  conflicts: MemoryConflict[];
  lastReflectAt: number;
  lastCompileAt: number;
  history: MemoryHistoryEntry[];
}

export interface MemoryConfig {
  /** 总开关（关闭时不注入、不反思，不删已有数据） */
  enabled: boolean;
  /** 对话结束后静默反思提取 */
  reflectOn: boolean;
  /** 审核模式：true 时自动反思写入 pending 待用户确认，false 时直接 active 且可一键撤销 */
  reviewMode: boolean;
  /** 启用 AI 画像总览编译 */
  summaryOn: boolean;
  /** 可选独立辅助模型（格式 providerId::modelId 或留空复用当前会话模型） */
  modelOverride: string;
  /** 全量模式最大注入字符预算 */
  injectLimit: number;
  /** episode 经历类记忆默认有效期（天） */
  episodeTtlDays: number;
  /** 反思冷却（秒） */
  reflectCooldownSec: number;
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  enabled: true,
  reflectOn: true,
  reviewMode: false,
  summaryOn: true,
  modelOverride: '',
  injectLimit: 4200,
  episodeTtlDays: DEFAULT_EPISODE_TTL_DAYS,
  reflectCooldownSec: 60,
};

export function clampMemoryConfig(raw?: Partial<MemoryConfig> | null): MemoryConfig {
  const limit = Number(raw?.injectLimit);
  const ttl = Number(raw?.episodeTtlDays);
  const cd = Number(raw?.reflectCooldownSec);
  return {
    enabled: raw?.enabled !== false,
    reflectOn: raw?.reflectOn !== false,
    reviewMode: raw?.reviewMode === true,
    summaryOn: raw?.summaryOn !== false,
    modelOverride: typeof raw?.modelOverride === 'string' ? raw.modelOverride.trim() : '',
    injectLimit: Number.isFinite(limit) ? Math.min(16000, Math.max(600, Math.round(limit))) : DEFAULT_MEMORY_CONFIG.injectLimit,
    episodeTtlDays: Number.isFinite(ttl) ? Math.min(365, Math.max(1, Math.round(ttl))) : DEFAULT_MEMORY_CONFIG.episodeTtlDays,
    reflectCooldownSec: Number.isFinite(cd) ? Math.min(600, Math.max(15, Math.round(cd))) : DEFAULT_MEMORY_CONFIG.reflectCooldownSec,
  };
}

export type AllocationLayer =
  | '置顶'
  | '已汇编进总览'
  | '快照保底'
  | '汇编后新增'
  | '相关召回'
  | '隐私不注入'
  | '已替代'
  | '已归档'
  | '待审核'
  | '已过期'
  | '未注入（预算截断）'
  | '未注入';

export interface MemoryAllocation {
  id: string;
  layer: AllocationLayer;
}

export interface AssembledMemory {
  /** 放入 system 尾部的静态层（置顶规则 + 编译画像总览），整周期稳定保 Prompt Cache */
  staticText: string;
  /** 放入当轮动态前缀（汇编后新增 + 当轮混合召回），避免修改 system 击穿缓存 */
  dynamicText: string;
  /** 召回命中的条目 ID（供异步更新 hitCount 与 lastHitAt） */
  recalledIds: string[];
  /** 逐条归属标注，供注入体检 UI 展示 */
  allocation: MemoryAllocation[];
  /** 估算字符数与 token 数 */
  staticChars: number;
  dynamicChars: number;
  estimatedTokens: number;
  basedOn: number;
}

export interface MemorySnapshot {
  items: MemoryItem[];
  metas: Record<string, MemoryScopeMeta>;
  migratedLegacy: boolean;
}

export interface MemoryExportPayload {
  version: 2;
  exportedAt: number;
  items: MemoryItem[];
  metas: MemoryScopeMeta[];
}

export interface MemoryRepo {
  listMemories(scope?: string): Promise<MemoryItem[]>;
  putMemory(item: MemoryItem): Promise<void>;
  deleteMemory(id: string): Promise<void>;
  getMemoryMeta(scope: string): Promise<MemoryScopeMeta | null>;
  listMemoryMetas(): Promise<MemoryScopeMeta[]>;
  putMemoryMeta(meta: MemoryScopeMeta): Promise<void>;
}

export function emptyScopeMeta(scope: string): MemoryScopeMeta {
  return {
    scope,
    summary: '',
    summaryBasedOn: 0,
    summaryDirty: false,
    conflicts: [],
    lastReflectAt: 0,
    lastCompileAt: 0,
    history: [],
  };
}
