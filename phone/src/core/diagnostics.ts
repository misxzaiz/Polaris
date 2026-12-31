/**
 * 本地性能诊断（体验修复计划第 0 批 0B）。
 *
 * 原则（见 docs/phone-experience-repair-plan.md §3 0B）：
 * - 默认关闭；开启后只保留内存里有上限的环形记录，不落盘、不上传；
 * - 只记类别、耗时、大小、枚举和单调时间戳——不采集文本、网址、命令、按键、图片、密钥与请求正文；
 * - 每类记录附带匿名关联号（同一页面会话内自增），用于把相邻事件串成一次操作。
 *
 * 探针：
 * - record(category, detail)：任何代码路径都可无脑调用；未开启时只是一次布尔判断；
 * - start()/scope()/time()：测量耗时并自动记录；
 * - getTimeline()：导出当前时间线（只读副本）。
 */

/** 类别只允许白名单里的固定枚举，避免调用方把敏感字符串当类别塞进来 */
export const DIAG_CATEGORIES = [
  'bridge.native', // 壳桥：单个原生动作耗时
  'bridge.relay', // 壳桥：单次上游中继耗时
  'web.longtask', // Web 主线程长任务
  'web.visibility', // 前后台切换（枚举：foreground/background）
  'web.frame', // Web 帧间隔（掉帧标记，见 main.tsx 探针）
  'backup.read', // 备份前读库耗时
  'backup.serialize', // 备份序列化耗时
  'backup.save', // 备份原生落盘耗时
  'backup.total', // 备份整轮耗时
  'ai.trace', // AI 调用追踪记录（仅计数与长度）
  'native.frame', // Android 主线程帧间隔探针（原生侧上报）
  'native.touch', // Android 触摸到达探针（原生侧上报，只记「是否到达」与间隔）
] as const;

export type DiagCategory = (typeof DIAG_CATEGORIES)[number];

const CATEGORY_SET = new Set<string>(DIAG_CATEGORIES);

/** detail 只收白名单里的枚举值（如 foreground/background），其它一律丢弃 */
export const DIAG_ENUMS = ['foreground', 'background', 'jank', 'ok', 'unknown'] as const;
export type DiagEnum = (typeof DIAG_ENUMS)[number];
const ENUM_SET = new Set<string>(DIAG_ENUMS);

/** 每条 detail 里 note 的最大字节数：够放枚举/短标记，放不下网址或命令 */
export const DIAG_NOTE_MAX_BYTES = 48;
/** 时间线条目上限：环形缓冲，超出后淘汰最旧的一半 */
export const DIAG_TIMELINE_CAP = 600;
/** 每个类别的耗时样本上限（summary() 的分位数用），超出后淘汰最旧的 */
const BUCKET_CAP = 100;
/** 触摸/帧这类高频探针的节流间隔（毫秒）：避免每帧一条把缓冲冲穿 */
export const DIAG_MIN_GAP_MS = 250;
/** 长任务阈值（毫秒）：低于它的任务不值得记录 */
export const DIAG_LONGTASK_MS = 120;

export interface DiagEntry {
  /** 匿名关联号：同一页面会话内自增，仅用于把相邻事件串成一次操作 */
  seq: number;
  /** 单调时钟（performance.now()），换页/跨端不可比，只用于计算间隔 */
  at: number;
  category: DiagCategory;
  /** 耗时（毫秒） */
  ms?: number;
  /** 大小（字节或条数，按类别解释） */
  size?: number;
  /** 仅枚举值（foreground/background/jank/ok/unknown） */
  phase?: DiagEnum;
  /** 脱敏短标记：内容为枚举或固定词，入口处强制截断 */
  note?: string;
}

export interface DiagSummaryItem {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

const isFiniteNonNeg = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

function monotonicNow(): number {
  // Node 测试环境没有 performance.now 的情况不存在（Node ≥ 16 都有），但 web 老内核可能没有：退化为 Date.now（仍是单调够用的近似）
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

/**
 * 把任意调用方给的 note 脱敏：只留白名单枚举或安全短标记。
 * 安全标记 = 纯 [a-zA-Z0-9_.-] 且不含冒号/斜杠/等号（塞不进网址、命令与键值对）；
 * 不安全的整条丢弃，不做截断保留（截断会留下敏感前缀）。
 */
function sanitizeNote(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw);
  if (!s) return undefined;
  if (ENUM_SET.has(s)) return s; // 白名单枚举（ok/jank/…）直接放行
  // 非白名单值：只收安全字符集内的短标记，长度之外还挡住 url/命令/键值形态
  if (s.length > DIAG_NOTE_MAX_BYTES) return undefined;
  return /^[a-zA-Z0-9_.-]+$/.test(s) ? s : undefined;
}

/** 把任意调用方给的 phase 收敛为枚举，未知的丢弃 */
function sanitizePhase(raw: unknown): DiagEnum | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw);
  return ENUM_SET.has(s) ? (s as DiagEnum) : undefined;
}

const timeline: DiagEntry[] = [];
const buckets = new Map<DiagCategory, number[]>();
const lastAtByCategory = new Map<DiagCategory, number>();

let seqCounter = 0;
/** 默认关闭：只有显式（关于页开关 / ?diag=1 调试参数）打开后才开始记录 */
let enabledFlag = false;

/** URL 带 ?diag=1 时自动开启（开发者自测用；只影响内存记录，不采集更多数据） */
function enabledFromUrl(): boolean {
  try {
    if (typeof location === 'undefined' || !location.search) return false;
    return /[?&]diag=1\b/.test(location.search);
  } catch {
    return false;
  }
}

function pruneTimeline(): void {
  if (timeline.length > DIAG_TIMELINE_CAP) {
    // 淘汰最旧的一半，摊还复制成本，避免每条都 splice
    timeline.splice(0, timeline.length - Math.floor(DIAG_TIMELINE_CAP / 2));
  }
}

function append(category: DiagCategory, at: number, detail: DiagDetail): void {
  seqCounter += 1;
  const entry: DiagEntry = {
    seq: seqCounter,
    at: Math.round(at * 1000) / 1000,
    category,
    ...(isFiniteNonNeg(detail?.ms) ? { ms: Math.round((detail as { ms: number }).ms * 1000) / 1000 } : {}),
    ...(isFiniteNonNeg(detail?.size) ? { size: Math.floor((detail as { size: number }).size) } : {}),
    ...(detail?.phase !== undefined ? { phase: sanitizePhase(detail.phase) } : {}),
    ...(detail?.note !== undefined ? { note: sanitizeNote(detail.note) } : {}),
  };
  timeline.push(entry);
  pruneTimeline();
  if (entry.ms !== undefined) {
    const list = buckets.get(category) ?? [];
    list.push(entry.ms);
    if (list.length > BUCKET_CAP) list.splice(0, list.length - BUCKET_CAP);
    buckets.set(category, list);
  }
}

export interface DiagDetail {
  ms?: number;
  size?: number;
  phase?: DiagEnum | string;
  note?: string;
}

/**
 * 记录一条诊断事件。类别必须是白名单枚举；未开启时是纯空操作。
 * @param category 固定类别（DIAG_CATEGORIES 之一）
 * @param detail 只收耗时/大小/枚举/短标记，入口脱敏
 */
function record(category: DiagCategory | string, detail?: DiagDetail): void {
  if (!enabledFlag) return;
  if (typeof category !== 'string' || !CATEGORY_SET.has(category)) return;
  const cat = category as DiagCategory;
  const at = monotonicNow();
  // 高频探针（帧/触摸）按类别节流：只有首条或间隔超过 DIAG_MIN_GAP_MS 才落一条
  if (cat === 'web.frame' || cat === 'native.frame' || cat === 'native.touch') {
    const last = lastAtByCategory.get(cat);
    if (last !== undefined && at - last < DIAG_MIN_GAP_MS) return;
  }
  lastAtByCategory.set(cat, at);
  append(cat, at, detail ?? {});
}

/** 计时器句柄：stop() 时记录耗时；忘记 stop 不会泄漏任何资源 */
export interface DiagTimer {
  stop(detail?: Omit<DiagDetail, 'ms'>): number;
}

/** 开始计时；stop 时记录一条耗时。未开启时 stop 直接返回 0，不产生任何记录。 */
function time(category: DiagCategory | string, size?: number): DiagTimer {
  const startedAt = monotonicNow();
  return {
    stop(detail?: Omit<DiagDetail, 'ms'>): number {
      const ms = monotonicNow() - startedAt;
      record(category, { ...detail, ms, ...(size !== undefined ? { size } : {}) });
      return ms;
    },
  };
}

/**
 * 包一层 async 函数测量耗时。异常也会原样抛出，但无论成败都落一条记录。
 * 未开启时直接执行 fn，零额外开销。
 */
async function scope<T>(category: DiagCategory | string, fn: () => Promise<T>, detail?: DiagDetail): Promise<T> {
  const t = time(category, detail?.size);
  try {
    return await fn();
  } finally {
    t.stop(detail);
  }
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

export const diag = {
  get enabled(): boolean {
    return enabledFlag;
  },

  /** 开/关诊断（关于页开关调用）。关闭只停新记录，已记录内容保留到 reset() 或页面销毁。 */
  setEnabled(on: boolean): void {
    enabledFlag = Boolean(on);
  },

  /** 记录一条事件（未开启时空操作） */
  record,

  /** 开始计时，stop() 时落一条耗时记录 */
  time,

  /** 包一层 async 函数测量耗时 */
  scope,

  /** 当前时间线（只读副本，按记录顺序） */
  getTimeline(): readonly DiagEntry[] {
    return timeline.slice();
  },

  /** 每个类别的耗时统计（count/p50/p95/max），无样本的类别不出现 */
  summary(): Record<string, DiagSummaryItem> {
    const out: Record<string, DiagSummaryItem> = {};
    for (const [k, list] of buckets) {
      if (!list.length) continue;
      const sorted = [...list].sort((a, b) => a - b);
      out[k] = {
        count: sorted.length,
        p50: percentile(sorted, 0.5),
        p95: percentile(sorted, 0.95),
        max: sorted[sorted.length - 1],
      };
    }
    return out;
  },

  /** 清空全部记录（仅内存，无持久化可清） */
  reset(): void {
    timeline.length = 0;
    buckets.clear();
    lastAtByCategory.clear();
    seqCounter = 0;
  },
};

// URL 调试参数只在模块加载时评估一次；之后只能通过 setEnabled 或设置页切换
if (enabledFromUrl()) diag.setEnabled(true);
