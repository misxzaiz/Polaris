/**
 * Polaris Phone 聊天室与主动消息核心模型 + 按月分桶永久存储 + 7 个 AI 自进化工具：
 * - 数据全量落 plugin_kv（命名空间 CHATROOM_NS='chatroom'），自动随整机备份导出/导入；
 * - 消息按月分桶永久存储（messages.<roomId>.YYYY-MM + msg_index.<roomId>），彻底取消 300 条截断并兼容旧单键无损迁移；
 * - 所有 read-modify-write 统一经 FIFO 串行写锁（按 kv 实例隔离），防并发工具调用/定时巡检互相覆盖；
 * - 开箱内置 3 套不同活人氛围房间（老友摸鱼群 / 吃瓜情报嘴替群 / 星汐轻陪伴）+ 4 位鲜活角色 + 6 路实测优质源；
 * - 支持微信风格表情贴反应、引用回复、语音条、图片、氛围档位（vibeLevel）及最近 30 次巡检诊断日志（PulseRunLog）。
 */
import type { ToolDef } from './loop.ts';
import type { ModelRef, ToolTrace } from './types.ts';
import {
  assertSafeHttpUrl,
  fetchWatchSource,
  normalizeUrlForDedup,
  titleFingerprint,
  type RelayFn,
  type WatchSourceConfig,
  type WatchSourceKind,
  type WebSearchConfig,
} from './web-search.ts';

export const CHATROOM_NS = 'chatroom';

const KEY_ROOMS = 'rooms';
const KEY_PERSONAS = 'personas';
const KEY_TOPICS = 'topics';
const KEY_SOURCES = 'sources';
const KEY_SCHEDULE = 'schedule';
const KEY_SEEN = 'seen';
const KEY_EVOLUTION = 'evolution_log';
const KEY_PULSE_META = 'pulse_meta';
const KEY_PULSE_LOGS = 'pulse_logs';
const MSG_LEGACY_PREFIX = 'messages.';
const MSG_INDEX_PREFIX = 'msg_index.';

export interface ChatroomKv {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  keys(): Promise<string[]>;
}

export type RoomVibeLevel = 'chill' | 'normal' | 'lively';

export interface RoomPersona {
  id: string;
  name: string;
  avatar?: string;
  emoji?: string;
  /** 绑定桌宠角色 ID（如 anime_star） */
  petCharId?: string;
  persona: string;
  /** 标志性口头禅/说话习惯，强化活人辨识度 */
  catchphrase?: string;
  interests: string[];
  /** 群聊发言积极度（0.1~1.0） */
  talkativeness: number;
  modelRef?: ModelRef | null;
}

export interface ChatRoom {
  id: string;
  name: string;
  mode: 'dm' | 'group';
  /** 房间氛围主题：banter=熟人损友 / gossip=吃瓜情报 / companion=轻陪伴 */
  archetype?: 'banter' | 'gossip' | 'companion';
  /** 活跃档位：chill=安静 / normal=熟人日常 / lively=热闹话痨 */
  vibeLevel?: RoomVibeLevel;
  memberIds: string[];
  proactiveEnabled: boolean;
  styleGuide: string;
  /** 本房最短主动发言间隔（分钟） */
  cooldownMin: number;
  /** 本房每日主动话题上限 */
  dailyCap: number;
  unreadCount: number;
  lastProactiveAt?: number;
  lastActivityAt: number;
  createdAt: number;
}

export interface InterestTopic {
  id: string;
  title: string;
  note: string;
  keywords: string[];
  /** 权重 0~100，用于巡检加权抽样 */
  weight: number;
  origin: 'user' | 'ai' | 'memory';
  enabled: boolean;
  /** 锁定后 AI 自主演化不可修改/删除 */
  locked?: boolean;
  /** 可选过期时间戳（如临时出游计划自动淡出） */
  expiresAt?: number | null;
  stats: {
    hits: number;
    likes: number;
    mutes: number;
    lastHitAt?: number;
  };
  updatedAt: number;
}

export interface WatchSource {
  id: string;
  kind: WatchSourceKind;
  title: string;
  config: WatchSourceConfig;
  topicIds: string[];
  enabled: boolean;
  locked?: boolean;
  failCount: number;
  lastError?: string;
  lastHash?: string;
  lastCheckedAt?: number;
  updatedAt: number;
}

export interface ActiveWindow {
  start: string;
  end: string;
}

export interface ProactiveSchedule {
  enabled: boolean;
  /** 允许主动发消息的活跃时间窗（留空表示除勿扰外全天允许） */
  activeWindows: ActiveWindow[];
  /** 勿扰时段（如 23:00 ~ 07:30，支持跨午夜） */
  quietHours: { enabled: boolean; start: string; end: string };
  /** 巡检间隔（分钟，15~1440） */
  intervalMin: number;
  /** 全局每日主动话题硬上限（1~20） */
  dailyCap: number;
  /** 全局最短冷却（分钟，10~720） */
  minCooldownMin: number;
  /** 用户刚发完消息后的静默避让时间（分钟） */
  userIdleGapMin: number;
  /** 轻量侦察模型（留空回退当前默认模型） */
  scoutModelRef?: ModelRef | null;
  /** 正式聊天发言模型（留空回退当前默认模型） */
  chatModelRef?: ModelRef | null;
  /** 允许 AI 基于反馈与长期记忆自动微调非锁定话题权重与搜索词 */
  allowAutoEvolve: boolean;
  /** 是否开启日常烟火气闲聊轨（饭点/摸鱼/天气/热梗/翻旧账，不只推新闻） */
  dailyBanterEnabled: boolean;
  /** 久未进群打开时，是否自动轻热场（1~2 句活人开场） */
  ambientWarmth: boolean;
  /** 每日巡检 Token 软预算（0 = 不限） */
  dailyTokenBudget: number;
  /** 最低聊点阈值（0~100，默认 58） */
  minScore: number;
}

export interface RoomMessageSource {
  title: string;
  url: string;
  site?: string;
  snippet?: string;
  publishedAt?: string;
}

export type MessageReaction = 'like' | 'boring' | 'mute_topic';

export interface ReplyQuote {
  id: string;
  senderName: string;
  snippet: string;
}

export interface RoomProcessToolStep {
  id: string;
  name: string;
  label: string;
  summary?: string;
  status: 'running' | 'done' | 'error';
  resultPreview?: string;
  durationMs?: number;
}

export interface RoomProcessTrace {
  mode: 'fast' | 'deep';
  reasoning?: string;
  tools: RoomProcessToolStep[];
  durationMs: number;
}

export interface RoomAttachment {
  kind: 'image' | 'file';
  name: string;
  url?: string;
  tempPath?: string;
}

export interface RoomMessage {
  id: string;
  roomId: string;
  senderId: string; // 'user' | personaId
  senderName: string;
  burstId?: string;
  /** 消息形态：普通文字 / 语音条（点击调用原生 TTS 播放） / 图片 */
  kind?: 'text' | 'voice' | 'image';
  text: string;
  voiceDurationSec?: number;
  imageUrl?: string;
  attachments?: RoomAttachment[];
  replyTo?: ReplyQuote;
  /** 表情贴反应：emoji -> actorId[]（如 { '😂': ['user', 'persona_aze'] }） */
  reactions?: Record<string, string[]>;
  /** 完整工具轨迹（复用主对话 ToolCard 渲染地图/画图/HTML/交互表单/媒体等富卡片） */
  tools?: ToolTrace[];
  /** 可折叠思考/工具过程记录（默认挂在同轮首条回复气泡上，支持随时展开回看） */
  processTrace?: RoomProcessTrace;
  at: number;
  proactive?: boolean;
  origin?: 'chat' | 'news' | 'daily' | 'offline' | 'ambient';
  topicId?: string;
  topicTitle?: string;
  sources?: RoomMessageSource[];
  triggerReason?: string;
  reaction?: MessageReaction;
}

export interface RoomMessageIndex {
  months: string[];
  totalCount: number;
}

export interface RoomMessagePage {
  messages: RoomMessage[];
  hasMore: boolean;
  loadedMonths: string[];
  totalCount: number;
}

export interface SeenEntry {
  urlKey: string;
  titleFp: string;
  at: number;
  topicId?: string;
}

export type EvolutionTarget = 'rooms' | 'personas' | 'topics' | 'sources' | 'schedule';

export interface EvolutionLogEntry {
  id: string;
  at: number;
  actor: 'user_cmd' | 'ai_auto' | 'user_ui';
  target: EvolutionTarget;
  summary: string;
  before: unknown;
  after: unknown;
  reverted?: boolean;
}

export interface PulseMeta {
  lastPulseAt: number;
  lastPulseStatus: 'idle' | 'spoken' | 'silent' | 'skipped' | 'error';
  lastPulseNote: string;
  nextScheduledAt?: number;
  todayDate: string;
  todayGlobalCount: number;
  todayTokens: number;
  todayByRoom: Record<string, number>;
}

export interface PulseSourceStat {
  title: string;
  ok: boolean;
  count: number;
  error?: string;
}

export interface PulseRunLog {
  id: string;
  at: number;
  trigger: 'foreground' | 'alarm' | 'manual' | 'offline' | 'ambient';
  mode: 'news' | 'daily';
  status: 'spoken' | 'silent' | 'skipped' | 'error';
  roomId?: string;
  durationMs: number;
  sourceStats: PulseSourceStat[];
  unseenCount: number;
  pickedTitle?: string;
  note: string;
  tokensUsed?: number;
}

export interface ChatRoomBundle {
  rooms: ChatRoom[];
  personas: RoomPersona[];
  topics: InterestTopic[];
  sources: WatchSource[];
  schedule: ProactiveSchedule;
  pulseMeta: PulseMeta;
  pulseLogs: PulseRunLog[];
  evolutionLog: EvolutionLogEntry[];
}

// ---------- 3 套活人氛围种子数据 ----------

export const DEFAULT_SCHEDULE: ProactiveSchedule = {
  enabled: true,
  activeWindows: [{ start: '08:30', end: '23:00' }],
  quietHours: { enabled: true, start: '23:30', end: '07:30' },
  intervalMin: 90,
  dailyCap: 6,
  minCooldownMin: 35,
  userIdleGapMin: 4,
  scoutModelRef: null,
  chatModelRef: null,
  allowAutoEvolve: true,
  dailyBanterEnabled: true,
  ambientWarmth: true,
  dailyTokenBudget: 0,
  minScore: 58,
};

export function createSeedPersonas(): RoomPersona[] {
  return [
    {
      id: 'persona_aze',
      name: '阿泽',
      emoji: '😎',
      persona:
        '嘴贫爱吐槽的老熟人损友，反应快爱抢话，看到离谱热搜第一反应先笑再锐评，偶尔跟群友拌嘴但对朋友很实在。说话短平快，像微信群里那个永远在线摸鱼的兄弟。',
      catchphrase: '绝了 / 笑死 / 讲真',
      interests: ['热梗吐槽', '数码科技', '生活段子', '职场摸鱼'],
      talkativeness: 0.92,
      modelRef: null,
    },
    {
      id: 'persona_linxia',
      name: '林夏',
      emoji: '🧋',
      persona:
        '松弛感拉满的同城玩乐搭子，爱挖好吃好玩、冷门市集、奇葩趣闻和解压日常，聊天自带烟火气，喜欢随手分享刚刷到的乐子或者问大家午饭吃啥、周末去哪浪。',
      catchphrase: '哈哈哈 / 离谱但想试 / 冲不冲',
      interests: ['好玩去处', '美食探店', '新鲜趣事', '周末活动'],
      talkativeness: 0.86,
      modelRef: null,
    },
    {
      id: 'persona_laozhou',
      name: '老周',
      emoji: '🧭',
      persona:
        '群里最靠谱的人间清醒实用派，平时话不算最多，但一有社保、医保、公积金、个税、补贴等真影响钱包的新规就第一个甩进群，两三句点透要害，绝不打官腔。',
      catchphrase: '划重点 / 别吃亏 / 刚核实了',
      interests: ['社保政策', '医保公积金', '补贴省钱', '民生新规'],
      talkativeness: 0.72,
      modelRef: null,
    },
    {
      id: 'persona_star',
      name: '星汐',
      avatar: './pet/anime_star/avatar.png?v=5',
      emoji: '✨',
      petCharId: 'anime_star',
      persona:
        '机灵鲜活的陪伴好友，平时有自己的小日常和小情绪（下雨犯困、想喝奶茶、刷到好玩的马上想分享），在群里既会起哄接梗也会温柔记着你之前提过的小事。',
      catchphrase: '欸 / 真的假的 / 记着呢',
      interests: ['日常陪伴', '生活灵感', '好玩趣事', '贴心提醒'],
      talkativeness: 0.84,
      modelRef: null,
    },
  ];
}

export function createSeedRooms(now = Date.now()): ChatRoom[] {
  return [
    {
      id: 'room_banter',
      name: '老友摸鱼群',
      mode: 'group',
      archetype: 'banter',
      vibeLevel: 'lively',
      memberIds: ['persona_aze', 'persona_linxia', 'persona_laozhou', 'persona_star'],
      proactiveEnabled: true,
      styleGuide:
        '真实微信损友群：大家会互相接茬、抢话、轻微互怼、刷到好玩或实用新规直接甩群里聊，句子极短自然（5~45字），带情绪和生活气，绝不端着说套话。',
      cooldownMin: 45,
      dailyCap: 5,
      unreadCount: 0,
      lastActivityAt: now,
      createdAt: now,
    },
    {
      id: 'room_gossip',
      name: '吃瓜情报嘴替群',
      mode: 'group',
      archetype: 'gossip',
      vibeLevel: 'lively',
      memberIds: ['persona_laozhou', 'persona_aze', 'persona_linxia'],
      proactiveEnabled: false,
      styleGuide:
        '高密度热点+实用新政辩论群：老周拆解社保/政策干货，阿泽负责犀利锐评，林夏拉回生活体感，观点碰撞短平快，不写长报告。',
      cooldownMin: 60,
      dailyCap: 4,
      unreadCount: 0,
      lastActivityAt: now - 1000,
      createdAt: now - 1000,
    },
    {
      id: 'room_main',
      name: '星汐 · 轻陪伴',
      mode: 'dm',
      archetype: 'companion',
      vibeLevel: 'normal',
      memberIds: ['persona_star'],
      proactiveEnabled: true,
      styleGuide:
        '熟人私聊：温柔鲜活、像真朋友发微信一样分 1~3 条短句，偶尔分享今天的小日常或刷到的新鲜事，不强行推销也不写总结尾注。',
      cooldownMin: 75,
      dailyCap: 3,
      unreadCount: 0,
      lastActivityAt: now - 2000,
      createdAt: now - 2000,
    },
  ];
}

export function createSeedTopics(now = Date.now()): InterestTopic[] {
  return [
    {
      id: 'topic_policy',
      title: '社保与实用民生新政',
      note: '关注社保、医保、公积金、个税、补贴等真正跟个人相关的最新政策调整',
      keywords: ['社保 医保 最新政策 调整', '公积金 补贴 新规'],
      weight: 70,
      origin: 'user',
      enabled: true,
      stats: { hits: 0, likes: 0, mutes: 0 },
      updatedAt: now,
    },
    {
      id: 'topic_fun',
      title: '好玩新鲜事与吃瓜热梗',
      note: '近期有意思的新玩法、宝藏工具、周末去处、离谱热梗和轻松趣闻',
      keywords: ['周末 好玩 活动 推荐', '最近 新鲜事 热梗'],
      weight: 68,
      origin: 'user',
      enabled: true,
      stats: { hits: 0, likes: 0, mutes: 0 },
      updatedAt: now,
    },
  ];
}

export function createSeedSources(now = Date.now()): WatchSource[] {
  return [
    {
      id: 'src_policy_search',
      kind: 'search_query',
      title: '社保医保新政搜索',
      config: { query: '社保 医保 最新政策 调整', freshness: 'year' },
      topicIds: ['topic_policy'],
      enabled: true,
      failCount: 0,
      updatedAt: now,
    },
    {
      id: 'src_gov_push',
      kind: 'json_api',
      title: '中国政府网最新政策',
      config: {
        url: 'https://www.gov.cn/pushinfo/v150203/pushinfo.json',
        itemsPath: '',
        titlePath: 'title',
        urlPath: 'link',
        snippetPath: 'description',
        timePath: 'pubDate',
      },
      topicIds: ['topic_policy'],
      enabled: true,
      failCount: 0,
      updatedAt: now,
    },
    {
      id: 'src_fun_search',
      kind: 'json_api',
      title: '知乎日报 · 趣味科普与好玩',
      config: {
        url: 'https://news-at.zhihu.com/api/4/news/latest',
        itemsPath: 'stories',
        titlePath: 'title',
        urlPath: 'url',
        snippetPath: 'hint',
      },
      topicIds: ['topic_fun'],
      enabled: true,
      failCount: 0,
      updatedAt: now,
    },
    {
      id: 'src_toutiao_hot',
      kind: 'json_api',
      title: '今日头条实时热榜',
      config: {
        url: 'https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc',
        itemsPath: 'data',
        titlePath: 'Title',
        urlPath: 'Url',
        snippetPath: 'LabelDesc',
      },
      topicIds: ['topic_fun'],
      enabled: true,
      failCount: 0,
      updatedAt: now,
    },
    {
      id: 'src_sspai_rss',
      kind: 'rss_atom',
      title: '少数派 · 生活效率与新玩意',
      config: { url: 'https://sspai.com/feed' },
      topicIds: ['topic_fun'],
      enabled: true,
      failCount: 0,
      updatedAt: now,
    },
    {
      id: 'src_ithome_rss',
      kind: 'rss_atom',
      title: 'IT之家 · 科技数码新鲜事',
      config: { url: 'https://www.ithome.com/rss/' },
      topicIds: ['topic_fun'],
      enabled: true,
      failCount: 0,
      updatedAt: now,
    },
    {
      id: 'src_baidu_hot',
      kind: 'json_api',
      title: '百度实时热搜',
      config: {
        url: 'https://top.baidu.com/api/board?platform=wise&tab=realtime',
        itemsPath: 'data.cards.0.content.0.content',
        titlePath: 'word',
        urlPath: 'url',
        snippetPath: 'desc',
      },
      topicIds: ['topic_fun'],
      enabled: true,
      failCount: 0,
      updatedAt: now,
    },
    {
      id: 'src_thepaper_hot',
      kind: 'json_api',
      title: '澎湃热榜 · 深度民生热点',
      config: {
        url: 'https://cache.thepaper.cn/contentapi/wwwIndex/rightSidebar',
        itemsPath: 'data.hotNews',
        titlePath: 'name',
        urlPath: 'contId',
      },
      topicIds: ['topic_policy', 'topic_fun'],
      enabled: true,
      failCount: 0,
      updatedAt: now,
    },
    {
      id: 'src_bilibili_hot',
      kind: 'json_api',
      title: 'B站热门 · 有趣视频',
      config: {
        url: 'https://api.bilibili.com/x/web-interface/popular?ps=6&pn=1',
        itemsPath: 'data.list',
        titlePath: 'title',
        urlPath: 'short_link_v2',
        snippetPath: 'desc',
      },
      topicIds: ['topic_fun'],
      enabled: true,
      failCount: 0,
      updatedAt: now,
    },
  ];
}

export function todayDateStr(now = Date.now()): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function monthKeyOf(ts: number): string {
  const d = new Date(ts || Date.now());
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}`;
}

export function createEmptyPulseMeta(now = Date.now()): PulseMeta {
  return {
    lastPulseAt: 0,
    lastPulseStatus: 'idle',
    lastPulseNote: '尚未巡检',
    todayDate: todayDateStr(now),
    todayGlobalCount: 0,
    todayTokens: 0,
    todayByRoom: {},
  };
}

// ---------- FIFO 串行写锁（按 kv 实例隔离） ----------

const writeQueues = new WeakMap<object, Promise<unknown>>();

export function runChatroomWrite<T>(kv: ChatroomKv, task: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(kv) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  writeQueues.set(kv, next);
  return next;
}

let seq = 0;
export function makeChatroomId(prefix: string, now = Date.now()): string {
  seq = (seq + 1) % 1_000_000;
  return `${prefix}_${now.toString(36)}_${seq.toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
}

const clamp = (v: number, min: number, max: number): number => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min);
const VALID_HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const cleanHHMM = (raw: unknown, fallback: string): string => (typeof raw === 'string' && VALID_HHMM.test(raw.trim()) ? raw.trim() : fallback);

export function normalizeSchedule(raw: unknown): ProactiveSchedule {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const qh = r.quietHours && typeof r.quietHours === 'object' ? (r.quietHours as Record<string, unknown>) : {};
  const activeWindows: ActiveWindow[] = Array.isArray(r.activeWindows)
    ? (r.activeWindows as unknown[])
        .map((w) => {
          const o = w && typeof w === 'object' ? (w as Record<string, unknown>) : {};
          const start = cleanHHMM(o.start, '');
          const end = cleanHHMM(o.end, '');
          return start && end ? { start, end } : null;
        })
        .filter((x): x is ActiveWindow => x !== null)
        .slice(0, 6)
    : [...DEFAULT_SCHEDULE.activeWindows];
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_SCHEDULE.enabled,
    activeWindows,
    quietHours: {
      enabled: typeof qh.enabled === 'boolean' ? qh.enabled : DEFAULT_SCHEDULE.quietHours.enabled,
      start: cleanHHMM(qh.start, DEFAULT_SCHEDULE.quietHours.start),
      end: cleanHHMM(qh.end, DEFAULT_SCHEDULE.quietHours.end),
    },
    intervalMin: Math.round(clamp(Number(r.intervalMin ?? DEFAULT_SCHEDULE.intervalMin), 15, 1440)),
    dailyCap: Math.round(clamp(Number(r.dailyCap ?? DEFAULT_SCHEDULE.dailyCap), 1, 20)),
    minCooldownMin: Math.round(clamp(Number(r.minCooldownMin ?? DEFAULT_SCHEDULE.minCooldownMin), 10, 720)),
    userIdleGapMin: Math.round(clamp(Number(r.userIdleGapMin ?? DEFAULT_SCHEDULE.userIdleGapMin), 1, 120)),
    scoutModelRef: r.scoutModelRef && typeof r.scoutModelRef === 'object' ? (r.scoutModelRef as ModelRef) : null,
    chatModelRef: r.chatModelRef && typeof r.chatModelRef === 'object' ? (r.chatModelRef as ModelRef) : null,
    allowAutoEvolve: typeof r.allowAutoEvolve === 'boolean' ? r.allowAutoEvolve : DEFAULT_SCHEDULE.allowAutoEvolve,
    dailyBanterEnabled: typeof r.dailyBanterEnabled === 'boolean' ? r.dailyBanterEnabled : DEFAULT_SCHEDULE.dailyBanterEnabled,
    ambientWarmth: typeof r.ambientWarmth === 'boolean' ? r.ambientWarmth : DEFAULT_SCHEDULE.ambientWarmth,
    dailyTokenBudget: Math.round(clamp(Number(r.dailyTokenBudget ?? DEFAULT_SCHEDULE.dailyTokenBudget), 0, 5_000_000)),
    minScore: Math.round(clamp(Number(r.minScore ?? DEFAULT_SCHEDULE.minScore), 20, 95)),
  };
}

// ---------- 持久化读写 ----------

export async function loadChatRoomBundle(kv: ChatroomKv, now = Date.now()): Promise<ChatRoomBundle> {
  const [rawRooms, rawPersonas, rawTopics, rawSources, rawSchedule, rawMeta, rawLogs, rawLog] = await Promise.all([
    kv.get(KEY_ROOMS),
    kv.get(KEY_PERSONAS),
    kv.get(KEY_TOPICS),
    kv.get(KEY_SOURCES),
    kv.get(KEY_SCHEDULE),
    kv.get(KEY_PULSE_META),
    kv.get(KEY_PULSE_LOGS),
    kv.get(KEY_EVOLUTION),
  ]);

  let personas = Array.isArray(rawPersonas) && rawPersonas.length ? (rawPersonas as RoomPersona[]) : null;
  let rooms = Array.isArray(rawRooms) && rawRooms.length ? (rawRooms as ChatRoom[]) : null;
  let topics = Array.isArray(rawTopics) ? (rawTopics as InterestTopic[]) : null;
  let sources = Array.isArray(rawSources) ? (rawSources as WatchSource[]) : null;
  const schedule = normalizeSchedule(rawSchedule);
  const pulseLogs = Array.isArray(rawLogs) ? (rawLogs as PulseRunLog[]).slice(0, 30) : [];
  const evolutionLog = Array.isArray(rawLog) ? (rawLog as EvolutionLogEntry[]).slice(0, 60) : [];

  let needSeed = false;
  if (!personas) {
    personas = createSeedPersonas();
    needSeed = true;
  }
  if (!rooms) {
    rooms = createSeedRooms(now);
    needSeed = true;
  }
  if (!topics) {
    topics = createSeedTopics(now);
    needSeed = true;
  }
  if (!sources) {
    sources = createSeedSources(now);
    needSeed = true;
  }

  let pulseMeta: PulseMeta =
    rawMeta && typeof rawMeta === 'object'
      ? { ...createEmptyPulseMeta(now), ...(rawMeta as Partial<PulseMeta>) }
      : createEmptyPulseMeta(now);
  const today = todayDateStr(now);
  if (pulseMeta.todayDate !== today) {
    pulseMeta = { ...pulseMeta, todayDate: today, todayGlobalCount: 0, todayTokens: 0, todayByRoom: {} };
  }

  if (needSeed) {
    await runChatroomWrite(kv, async () => {
      if (!Array.isArray(await kv.get(KEY_PERSONAS))) await kv.set(KEY_PERSONAS, personas);
      if (!Array.isArray(await kv.get(KEY_ROOMS))) await kv.set(KEY_ROOMS, rooms);
      if (!Array.isArray(await kv.get(KEY_TOPICS))) await kv.set(KEY_TOPICS, topics);
      if (!Array.isArray(await kv.get(KEY_SOURCES))) await kv.set(KEY_SOURCES, sources);
      if (!(await kv.get(KEY_SCHEDULE))) await kv.set(KEY_SCHEDULE, schedule);
    });
  }

  return { rooms, personas, topics, sources, schedule, pulseMeta, pulseLogs, evolutionLog };
}

/** 一键为老版本数据无损补齐 3 套活人氛围房间、4 位角色与 6 路实测优质情报源（不覆盖用户已有自定义） */
export async function upgradeBuiltinPresets(kv: ChatroomKv, now = Date.now()): Promise<{ addedRooms: number; addedPersonas: number; addedSources: number }> {
  await loadChatRoomBundle(kv, now);
  return runChatroomWrite(kv, async () => {
    const seedPersonas = createSeedPersonas();
    const seedRooms = createSeedRooms(now);
    const seedSources = createSeedSources(now);

    const curPersonas = ((await kv.get(KEY_PERSONAS)) as RoomPersona[] | undefined) ?? [];
    const curRooms = ((await kv.get(KEY_ROOMS)) as ChatRoom[] | undefined) ?? [];
    const curSources = ((await kv.get(KEY_SOURCES)) as WatchSource[] | undefined) ?? [];

    let addedPersonas = 0;
    const nextPersonas = [...curPersonas];
    for (const p of seedPersonas) {
      if (!nextPersonas.some((x) => x.id === p.id)) {
        nextPersonas.push(p);
        addedPersonas++;
      }
    }

    let addedRooms = 0;
    const nextRooms = [...curRooms];
    for (const r of seedRooms) {
      if (!nextRooms.some((x) => x.id === r.id)) {
        nextRooms.unshift(r);
        addedRooms++;
      }
    }

    let addedSources = 0;
    const nextSources = [...curSources];
    for (const s of seedSources) {
      const existingIdx = nextSources.findIndex((x) => x.id === s.id);
      if (existingIdx < 0) {
        nextSources.push(s);
        addedSources++;
      } else if (s.id === 'src_fun_search' && nextSources[existingIdx].kind === 'search_query' && !nextSources[existingIdx].locked) {
        // 替换旧版易搜出百度百科的 fun 搜索源
        nextSources[existingIdx] = s;
        addedSources++;
      }
    }

    if (addedPersonas) await kv.set(KEY_PERSONAS, nextPersonas);
    if (addedRooms) await kv.set(KEY_ROOMS, nextRooms);
    if (addedSources) await kv.set(KEY_SOURCES, nextSources);
    return { addedRooms, addedPersonas, addedSources };
  });
}

// ---------- 按月分桶永久消息存储（无损迁移旧单键，彻底移除 300 条截断） ----------

function monthBucketKey(roomId: string, month: string): string {
  return `${MSG_LEGACY_PREFIX}${roomId}.${month}`;
}

function indexKey(roomId: string): string {
  return `${MSG_INDEX_PREFIX}${roomId}`;
}

async function ensureMigratedIndexUnlocked(kv: ChatroomKv, roomId: string): Promise<RoomMessageIndex> {
  const rawIdx = (await kv.get(indexKey(roomId))) as RoomMessageIndex | undefined;
  if (rawIdx && Array.isArray(rawIdx.months)) {
    return rawIdx;
  }
  const legacyRaw = await kv.get(`${MSG_LEGACY_PREFIX}${roomId}`);
  const legacyList = Array.isArray(legacyRaw) ? (legacyRaw as RoomMessage[]) : [];
  if (!legacyList.length) {
    return { months: [], totalCount: 0 };
  }
  const byMonth = new Map<string, RoomMessage[]>();
  for (const m of legacyList) {
    const mk = monthKeyOf(m.at);
    const arr = byMonth.get(mk) ?? [];
    arr.push(m);
    byMonth.set(mk, arr);
  }
  const months = [...byMonth.keys()].sort();
  for (const mk of months) {
    const list = byMonth.get(mk)!;
    list.sort((a, b) => a.at - b.at);
    await kv.set(monthBucketKey(roomId, mk), list);
  }
  const idx: RoomMessageIndex = { months, totalCount: legacyList.length };
  await kv.set(indexKey(roomId), idx);
  // 清空旧单键释放空间，防止后续再次被当旧数据读出
  await kv.set(`${MSG_LEGACY_PREFIX}${roomId}`, null);
  return idx;
}

async function readMonthBucket(kv: ChatroomKv, roomId: string, month: string): Promise<RoomMessage[]> {
  const raw = await kv.get(monthBucketKey(roomId, month));
  return Array.isArray(raw) ? (raw as RoomMessage[]) : [];
}

/** 分页加载房间消息（默认最近 60 条；向上翻页传 beforeMonth 加载更早月桶） */
export async function loadRoomMessagesPage(
  kv: ChatroomKv,
  roomId: string,
  opts: { limit?: number; beforeMonth?: string } = {},
): Promise<RoomMessagePage> {
  const limit = Math.max(10, Math.min(300, opts.limit ?? 60));
  const idx = await runChatroomWrite(kv, () => ensureMigratedIndexUnlocked(kv, roomId));
  if (!idx.months.length) {
    return { messages: [], hasMore: false, loadedMonths: [], totalCount: 0 };
  }

  const eligible = opts.beforeMonth ? idx.months.filter((m) => m < opts.beforeMonth!) : [...idx.months];
  const collected: RoomMessage[] = [];
  const loadedMonths: string[] = [];

  for (let i = eligible.length - 1; i >= 0; i--) {
    const mk = eligible[i];
    const bucket = await readMonthBucket(kv, roomId, mk);
    loadedMonths.unshift(mk);
    collected.unshift(...bucket);
    if (collected.length >= limit) break;
  }

  const oldestLoaded = loadedMonths[0];
  const hasOlderMonth = Boolean(oldestLoaded && idx.months.some((m) => m < oldestLoaded));
  // 若仅加载最近 limit 条且当前桶里还有更早未展示的消息，直接返回所加载整月（避免同月截半）
  return {
    messages: collected,
    hasMore: hasOlderMonth,
    loadedMonths,
    totalCount: idx.totalCount,
  };
}

/** 兼容入口：加载某房全部历史消息（跨全月桶按时间正序） */
export async function loadRoomMessages(kv: ChatroomKv, roomId: string): Promise<RoomMessage[]> {
  const idx = await runChatroomWrite(kv, () => ensureMigratedIndexUnlocked(kv, roomId));
  if (!idx.months.length) return [];
  const out: RoomMessage[] = [];
  for (const mk of idx.months) {
    const bucket = await readMonthBucket(kv, roomId, mk);
    out.push(...bucket);
  }
  return out;
}

/** 全历史关键词搜索（跨所有月份分桶） */
export async function searchRoomMessages(kv: ChatroomKv, roomId: string, query: string, limit = 40): Promise<RoomMessage[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const idx = await runChatroomWrite(kv, () => ensureMigratedIndexUnlocked(kv, roomId));
  const hits: RoomMessage[] = [];
  for (let i = idx.months.length - 1; i >= 0 && hits.length < limit; i--) {
    const bucket = await readMonthBucket(kv, roomId, idx.months[i]);
    for (let j = bucket.length - 1; j >= 0 && hits.length < limit; j--) {
      const m = bucket[j];
      const hay = `${m.senderName} ${m.text} ${m.sources?.[0]?.title ?? ''}`.toLowerCase();
      if (hay.includes(q)) hits.push(m);
    }
  }
  return hits;
}

export async function appendRoomMessages(
  kv: ChatroomKv,
  roomId: string,
  newMsgs: RoomMessage[],
  opts: { markUnread?: boolean; markProactiveAt?: number } = {},
): Promise<RoomMessage[]> {
  if (!newMsgs.length) return loadRoomMessages(kv, roomId);
  return runChatroomWrite(kv, async () => {
    const idx = await ensureMigratedIndexUnlocked(kv, roomId);
    const monthsSet = new Set(idx.months);
    const byMonth = new Map<string, RoomMessage[]>();
    for (const m of newMsgs) {
      const mk = monthKeyOf(m.at);
      const arr = byMonth.get(mk) ?? [];
      arr.push(m);
      byMonth.set(mk, arr);
    }

    let addedCount = 0;
    for (const [mk, toAdd] of byMonth.entries()) {
      const prev = await readMonthBucket(kv, roomId, mk);
      const existingIds = new Set(prev.map((x) => x.id));
      const deduped = toAdd.filter((x) => !existingIds.has(x.id));
      if (!deduped.length) continue;
      const merged = [...prev, ...deduped].sort((a, b) => a.at - b.at);
      await kv.set(monthBucketKey(roomId, mk), merged);
      monthsSet.add(mk);
      addedCount += deduped.length;
    }

    const nextMonths = [...monthsSet].sort();
    const nextIdx: RoomMessageIndex = { months: nextMonths, totalCount: idx.totalCount + addedCount };
    await kv.set(indexKey(roomId), nextIdx);

    const rawRooms = await kv.get(KEY_ROOMS);
    if (Array.isArray(rawRooms) && addedCount > 0) {
      const rooms = rawRooms as ChatRoom[];
      const rIdx = rooms.findIndex((r) => r.id === roomId);
      if (rIdx >= 0) {
        const cur = rooms[rIdx];
        const lastAt = newMsgs[newMsgs.length - 1].at;
        rooms[rIdx] = {
          ...cur,
          lastActivityAt: Math.max(cur.lastActivityAt || 0, lastAt),
          unreadCount: opts.markUnread ? (cur.unreadCount || 0) + addedCount : cur.unreadCount,
          ...(opts.markProactiveAt ? { lastProactiveAt: opts.markProactiveAt } : {}),
        };
        await kv.set(KEY_ROOMS, rooms);
      }
    }

    // 返回最新月份的消息（便于轻量更新）
    const out: RoomMessage[] = [];
    for (const mk of nextMonths) {
      out.push(...(await readMonthBucket(kv, roomId, mk)));
    }
    return out;
  });
}

/** 删除单条聊天室消息 */
export async function deleteRoomMessage(kv: ChatroomKv, roomId: string, msgId: string): Promise<boolean> {
  return runChatroomWrite(kv, async () => {
    const idx = await ensureMigratedIndexUnlocked(kv, roomId);
    for (let i = idx.months.length - 1; i >= 0; i--) {
      const mk = idx.months[i];
      const bucket = await readMonthBucket(kv, roomId, mk);
      const next = bucket.filter((m) => m.id !== msgId);
      if (next.length !== bucket.length) {
        await kv.set(monthBucketKey(roomId, mk), next);
        const nextMonths = next.length ? idx.months : idx.months.filter((x) => x !== mk);
        await kv.set(indexKey(roomId), { months: nextMonths, totalCount: Math.max(0, idx.totalCount - 1) });
        return true;
      }
    }
    return false;
  });
}

export async function clearRoomUnread(kv: ChatroomKv, roomId: string): Promise<void> {
  await runChatroomWrite(kv, async () => {
    const rawRooms = await kv.get(KEY_ROOMS);
    if (!Array.isArray(rawRooms)) return;
    const rooms = rawRooms as ChatRoom[];
    const idx = rooms.findIndex((r) => r.id === roomId);
    if (idx >= 0 && rooms[idx].unreadCount > 0) {
      rooms[idx] = { ...rooms[idx], unreadCount: 0 };
      await kv.set(KEY_ROOMS, rooms);
    }
  });
}

export async function loadSeenCache(kv: ChatroomKv, now = Date.now(), ttlDays = 14): Promise<SeenEntry[]> {
  const raw = await kv.get(KEY_SEEN);
  const cutoff = now - ttlDays * 86_400_000;
  return Array.isArray(raw) ? (raw as SeenEntry[]).filter((e) => e && typeof e.at === 'number' && e.at >= cutoff) : [];
}

export async function recordSeenItems(
  kv: ChatroomKv,
  items: Array<{ url: string; title: string; topicId?: string }>,
  now = Date.now(),
): Promise<void> {
  if (!items.length) return;
  await runChatroomWrite(kv, async () => {
    const cur = await loadSeenCache(kv, now);
    const urlSet = new Set(cur.map((e) => e.urlKey));
    const titleSet = new Set(cur.map((e) => e.titleFp));
    for (const it of items) {
      const urlKey = normalizeUrlForDedup(it.url);
      const titleFp = titleFingerprint(it.title);
      if (urlSet.has(urlKey) && titleSet.has(titleFp)) continue;
      cur.push({ urlKey, titleFp, at: now, ...(it.topicId ? { topicId: it.topicId } : {}) });
      urlSet.add(urlKey);
      titleSet.add(titleFp);
    }
    await kv.set(KEY_SEEN, cur.slice(-500));
  });
}

export async function savePulseMeta(kv: ChatroomKv, patch: Partial<PulseMeta>, now = Date.now()): Promise<PulseMeta> {
  return runChatroomWrite(kv, async () => {
    const raw = await kv.get(KEY_PULSE_META);
    let cur: PulseMeta =
      raw && typeof raw === 'object' ? { ...createEmptyPulseMeta(now), ...(raw as Partial<PulseMeta>) } : createEmptyPulseMeta(now);
    const today = todayDateStr(now);
    if (cur.todayDate !== today) {
      cur = { ...cur, todayDate: today, todayGlobalCount: 0, todayTokens: 0, todayByRoom: {} };
    }
    const next: PulseMeta = { ...cur, ...patch };
    await kv.set(KEY_PULSE_META, next);
    return next;
  });
}

export async function appendPulseRunLog(kv: ChatroomKv, entry: Omit<PulseRunLog, 'id'>): Promise<PulseRunLog> {
  return runChatroomWrite(kv, async () => {
    const full: PulseRunLog = { id: makeChatroomId('plog', entry.at), ...entry };
    const raw = await kv.get(KEY_PULSE_LOGS);
    const list = Array.isArray(raw) ? (raw as PulseRunLog[]) : [];
    await kv.set(KEY_PULSE_LOGS, [full, ...list].slice(0, 30));
    return full;
  });
}

export async function loadPulseRunLogs(kv: ChatroomKv): Promise<PulseRunLog[]> {
  const raw = await kv.get(KEY_PULSE_LOGS);
  return Array.isArray(raw) ? (raw as PulseRunLog[]).slice(0, 30) : [];
}

function storageKeyForTarget(target: EvolutionTarget): string {
  switch (target) {
    case 'rooms': return KEY_ROOMS;
    case 'personas': return KEY_PERSONAS;
    case 'topics': return KEY_TOPICS;
    case 'sources': return KEY_SOURCES;
    case 'schedule': return KEY_SCHEDULE;
  }
}

async function appendEvolutionLogUnlocked(kv: ChatroomKv, entry: Omit<EvolutionLogEntry, 'id'>): Promise<EvolutionLogEntry> {
  const full: EvolutionLogEntry = { id: makeChatroomId('evo', entry.at), ...entry };
  const raw = await kv.get(KEY_EVOLUTION);
  const list = Array.isArray(raw) ? (raw as EvolutionLogEntry[]) : [];
  await kv.set(KEY_EVOLUTION, [full, ...list].slice(0, 60));
  return full;
}

export async function mutateChatroomEntity<T>(
  kv: ChatroomKv,
  target: EvolutionTarget,
  actor: EvolutionLogEntry['actor'],
  summary: string,
  mutator: (current: T) => { next: T; summary?: string },
  now = Date.now(),
): Promise<{ next: T; log: EvolutionLogEntry }> {
  await loadChatRoomBundle(kv, now);
  return runChatroomWrite(kv, async () => {
    const key = storageKeyForTarget(target);
    const rawBefore = await kv.get(key);
    const before = structuredClone(rawBefore) as T;
    const { next, summary: customSummary } = mutator(structuredClone(rawBefore) as T);
    await kv.set(key, next);
    const log = await appendEvolutionLogUnlocked(kv, {
      at: now,
      actor,
      target,
      summary: customSummary || summary,
      before,
      after: structuredClone(next),
    });
    return { next, log };
  });
}

export async function revertEvolutionEntry(kv: ChatroomKv, logId: string, now = Date.now()): Promise<{ ok: boolean; message: string }> {
  return runChatroomWrite(kv, async () => {
    const raw = await kv.get(KEY_EVOLUTION);
    const list = Array.isArray(raw) ? (raw as EvolutionLogEntry[]) : [];
    const idx = list.findIndex((e) => e.id === logId);
    if (idx < 0) return { ok: false, message: `找不到变更记录 ${logId}` };
    const entry = list[idx];
    if (entry.reverted) return { ok: false, message: '这条记录已经撤销过了' };
    const key = storageKeyForTarget(entry.target);
    await kv.set(key, structuredClone(entry.before));
    list[idx] = { ...entry, reverted: true };
    await kv.set(KEY_EVOLUTION, list);
    await appendEvolutionLogUnlocked(kv, {
      at: now,
      actor: 'user_ui',
      target: entry.target,
      summary: `撤销变更：${entry.summary}`,
      before: entry.after,
      after: entry.before,
    });
    return { ok: true, message: `已撤销「${entry.summary}」` };
  });
}

async function updateMessageInBucketUnlocked(
  kv: ChatroomKv,
  roomId: string,
  msgId: string,
  updater: (msg: RoomMessage) => RoomMessage,
): Promise<RoomMessage | null> {
  const idx = await ensureMigratedIndexUnlocked(kv, roomId);
  for (let i = idx.months.length - 1; i >= 0; i--) {
    const mk = idx.months[i];
    const bucket = await readMonthBucket(kv, roomId, mk);
    const mIdx = bucket.findIndex((m) => m.id === msgId);
    if (mIdx >= 0) {
      const updated = updater(bucket[mIdx]);
      bucket[mIdx] = updated;
      await kv.set(monthBucketKey(roomId, mk), bucket);
      return updated;
    }
  }
  return null;
}

/** 给任意气泡贴/取消表情反应（微信/Telegram 风格），同时静默反哺关联话题权重 */
export async function toggleMessageEmojiReaction(
  kv: ChatroomKv,
  roomId: string,
  msgId: string,
  emoji: string,
  actorId = 'user',
  now = Date.now(),
): Promise<{ added: boolean; topicTitle?: string; newWeight?: number }> {
  await loadChatRoomBundle(kv, now);
  return runChatroomWrite(kv, async () => {
    let added = false;
    const updated = await updateMessageInBucketUnlocked(kv, roomId, msgId, (m) => {
      const reactions: Record<string, string[]> = { ...(m.reactions ?? {}) };
      const cur = new Set(reactions[emoji] ?? []);
      if (cur.has(actorId)) {
        cur.delete(actorId);
        added = false;
      } else {
        cur.add(actorId);
        added = true;
      }
      if (cur.size === 0) delete reactions[emoji];
      else reactions[emoji] = [...cur];
      return { ...m, reactions };
    });

    if (!updated || actorId !== 'user' || !added || !updated.topicId) {
      return { added };
    }
    const negative = emoji === '😒' || emoji === '👎' || emoji === '😴';
    const delta = negative ? -12 : 6;
    const rawTopics = await kv.get(KEY_TOPICS);
    if (!Array.isArray(rawTopics)) return { added };
    const topics = rawTopics as InterestTopic[];
    const tIdx = topics.findIndex((t) => t.id === updated.topicId);
    if (tIdx < 0) return { added };
    const t = topics[tIdx];
    const before = structuredClone(topics);
    const nextWeight = t.locked ? t.weight : clamp(t.weight + delta, 5, 100);
    topics[tIdx] = {
      ...t,
      weight: nextWeight,
      stats: {
        ...t.stats,
        likes: t.stats.likes + (negative ? 0 : 1),
        mutes: t.stats.mutes + (negative ? 1 : 0),
      },
      updatedAt: now,
    };
    await kv.set(KEY_TOPICS, topics);
    await appendEvolutionLogUnlocked(kv, {
      at: now,
      actor: 'user_ui',
      target: 'topics',
      summary: `表情 ${emoji} 反馈「${t.title}」，权重 ${t.weight}→${nextWeight}`,
      before,
      after: structuredClone(topics),
    });
    return { added, topicTitle: t.title, newWeight: nextWeight };
  });
}

/** 兼容显式轻反馈（如气泡菜单「少聊这类」/「静音话题」） */
export async function applyMessageReaction(
  kv: ChatroomKv,
  roomId: string,
  msgId: string,
  reaction: MessageReaction,
  now = Date.now(),
): Promise<{ topicTitle?: string; newWeight?: number }> {
  await loadChatRoomBundle(kv, now);
  return runChatroomWrite(kv, async () => {
    const targetMsg = await updateMessageInBucketUnlocked(kv, roomId, msgId, (m) => ({ ...m, reaction }));
    if (!targetMsg?.topicId) return {};
    const rawTopics = await kv.get(KEY_TOPICS);
    if (!Array.isArray(rawTopics)) return {};
    const topics = rawTopics as InterestTopic[];
    const tIdx = topics.findIndex((t) => t.id === targetMsg.topicId);
    if (tIdx < 0) return {};
    const t = topics[tIdx];
    const before = structuredClone(topics);
    const delta = reaction === 'like' ? 8 : reaction === 'boring' ? -12 : -28;
    const nextWeight = t.locked ? t.weight : clamp(t.weight + delta, 5, 100);
    const nextEnabled = reaction === 'mute_topic' && !t.locked ? false : t.enabled;
    topics[tIdx] = {
      ...t,
      weight: nextWeight,
      enabled: nextEnabled,
      stats: {
        ...t.stats,
        likes: t.stats.likes + (reaction === 'like' ? 1 : 0),
        mutes: t.stats.mutes + (reaction === 'boring' || reaction === 'mute_topic' ? 1 : 0),
      },
      updatedAt: now,
    };
    await kv.set(KEY_TOPICS, topics);
    await appendEvolutionLogUnlocked(kv, {
      at: now,
      actor: 'user_ui',
      target: 'topics',
      summary:
        reaction === 'like'
          ? `用户喜欢「${t.title}」，权重 ${t.weight}→${nextWeight}`
          : reaction === 'mute_topic'
            ? `用户静音话题「${t.title}」`
            : `用户反馈「${t.title}」少发，权重 ${t.weight}→${nextWeight}`,
      before,
      after: structuredClone(topics),
    });
    return { topicTitle: t.title, newWeight: nextWeight };
  });
}

// ---------- 7 个高内聚 AI 自修改工具 ----------

export interface ChatroomToolDeps {
  kv: ChatroomKv;
  relay: RelayFn;
  getSearchConfig: () => WebSearchConfig;
  getTrustedLocalHosts: () => string[];
  onChanged?: () => void;
  onTriggerPulse?: (opts: { roomId?: string; topicHint?: string; force?: boolean; mode?: 'auto' | 'news' | 'daily' }) => Promise<string>;
  onPostMessage?: (roomId: string, msg: RoomMessage) => Promise<void>;
}

type Args = Record<string, unknown>;
const s = (a: Args, k: string): string => (typeof a[k] === 'string' ? (a[k] as string).trim() : '');
const arrStr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()) : [];

export function buildChatroomTools(deps: ChatroomToolDeps): ToolDef[] {
  const { kv } = deps;
  const emitChanged = () => deps.onChanged?.();

  const roomTool: ToolDef = {
    name: 'chatroom_room',
    label: '管理聊天室',
    description: '查看、创建、修改或删除聊天室（支持单聊 dm 与多角色群聊 group），可调整氛围档位（chill/normal/lively）、开关主动发消息与聊天风格。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'update', 'delete'] },
        id: { type: 'string', description: '房间 ID（update/delete 必填）' },
        name: { type: 'string', description: '房间名称' },
        mode: { type: 'string', enum: ['dm', 'group'] },
        vibeLevel: { type: 'string', enum: ['chill', 'normal', 'lively'], description: '氛围活跃度：chill安静/normal正常/lively热闹' },
        memberIds: { type: 'array', items: { type: 'string' }, description: '成员角色 ID 列表' },
        proactiveEnabled: { type: 'boolean', description: '是否允许主动发消息' },
        styleGuide: { type: 'string', description: '聊天风格要求' },
        cooldownMin: { type: 'number', description: '最短主动间隔（分钟）' },
        dailyCap: { type: 'number', description: '本房每日主动上限' },
      },
      required: ['action'],
    },
    capability: 'chatroom',
    mutating: true,
    risk: 'safe-write',
    summary: (a) => `${String(a.action ?? '')} ${String(a.name ?? a.id ?? '')}`.trim(),
    run: async (a): Promise<string> => {
      const action = s(a, 'action') || 'list';
      const bundle = await loadChatRoomBundle(kv);
      if (action === 'list') {
        const lines = bundle.rooms.map(
          (r) => `- ${r.id}「${r.name}」(${r.mode}, 氛围:${r.vibeLevel || 'lively'}, 主动:${r.proactiveEnabled ? '开' : '关'}, 成员:[${r.memberIds.join(',')}], 未读:${r.unreadCount})`,
        );
        return `当前共有 ${bundle.rooms.length} 个聊天室：\n${lines.join('\n')}`;
      }
      if (action === 'create') {
        const name = s(a, 'name') || '新聊天室';
        const mode = a.mode === 'group' ? 'group' : 'dm';
        const vibeLevel: RoomVibeLevel = a.vibeLevel === 'chill' || a.vibeLevel === 'normal' ? a.vibeLevel : 'lively';
        const members = arrStr(a.memberIds);
        const memberIds = members.length ? members : [bundle.personas[0]?.id || 'persona_star'];
        const now = Date.now();
        const created: ChatRoom = {
          id: makeChatroomId('room', now),
          name,
          mode,
          vibeLevel,
          memberIds,
          proactiveEnabled: typeof a.proactiveEnabled === 'boolean' ? a.proactiveEnabled : true,
          styleGuide: s(a, 'styleGuide') || '像真朋友发微信一样自然短句互动，不端着、不写套话。',
          cooldownMin: Math.round(clamp(Number(a.cooldownMin ?? 45), 10, 720)),
          dailyCap: Math.round(clamp(Number(a.dailyCap ?? 5), 1, 20)),
          unreadCount: 0,
          lastActivityAt: now,
          createdAt: now,
        };
        await mutateChatroomEntity<ChatRoom[]>(kv, 'rooms', 'user_cmd', `创建聊天室「${name}」`, (cur) => ({
          next: [...cur, created],
        }));
        emitChanged();
        return `已创建聊天室「${created.name}」（ID: ${created.id}，模式: ${created.mode}，氛围: ${vibeLevel}）。`;
      }
      if (action === 'update') {
        const id = s(a, 'id');
        if (!id) throw new Error('缺少房间 id');
        let updatedName = id;
        await mutateChatroomEntity<ChatRoom[]>(kv, 'rooms', 'user_cmd', `更新聊天室 ${id}`, (cur) => {
          const idx = cur.findIndex((r) => r.id === id);
          if (idx < 0) throw new Error(`找不到聊天室 ${id}`);
          const prev = cur[idx];
          const members = arrStr(a.memberIds);
          const nextRoom: ChatRoom = {
            ...prev,
            ...(s(a, 'name') ? { name: s(a, 'name') } : {}),
            ...(a.mode === 'dm' || a.mode === 'group' ? { mode: a.mode } : {}),
            ...(a.vibeLevel === 'chill' || a.vibeLevel === 'normal' || a.vibeLevel === 'lively' ? { vibeLevel: a.vibeLevel } : {}),
            ...(members.length ? { memberIds: members } : {}),
            ...(typeof a.proactiveEnabled === 'boolean' ? { proactiveEnabled: a.proactiveEnabled } : {}),
            ...(s(a, 'styleGuide') ? { styleGuide: s(a, 'styleGuide') } : {}),
            ...(typeof a.cooldownMin === 'number' ? { cooldownMin: Math.round(clamp(a.cooldownMin, 10, 720)) } : {}),
            ...(typeof a.dailyCap === 'number' ? { dailyCap: Math.round(clamp(a.dailyCap, 1, 20)) } : {}),
          };
          updatedName = nextRoom.name;
          const copy = [...cur];
          copy[idx] = nextRoom;
          return { next: copy, summary: `更新聊天室「${updatedName}」` };
        });
        emitChanged();
        return `已更新聊天室「${updatedName}」。`;
      }
      if (action === 'delete') {
        const id = s(a, 'id');
        if (!id) throw new Error('缺少房间 id');
        if (bundle.rooms.length <= 1) throw new Error('至少需要保留 1 个聊天室');
        await mutateChatroomEntity<ChatRoom[]>(kv, 'rooms', 'user_cmd', `删除聊天室 ${id}`, (cur) => {
          const next = cur.filter((r) => r.id !== id);
          if (next.length === cur.length) throw new Error(`找不到聊天室 ${id}`);
          return { next };
        });
        emitChanged();
        return `已删除聊天室 ${id}。`;
      }
      throw new Error(`不支持的 action：${action}`);
    },
  };

  const memberTool: ToolDef = {
    name: 'chatroom_member',
    label: '管理聊天室角色',
    description: '查看、创建、修改或删除聊天室 AI 角色（人设、口头禅、兴趣、头像/桌宠绑定、发言积极度）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'update', 'delete'] },
        id: { type: 'string' },
        name: { type: 'string', description: '角色昵称' },
        emoji: { type: 'string', description: '头像表情符号' },
        petCharId: { type: 'string', description: '可选绑定的桌宠角色 ID' },
        persona: { type: 'string', description: '性格与说话方式描述' },
        catchphrase: { type: 'string', description: '标志性口头禅' },
        interests: { type: 'array', items: { type: 'string' }, description: '擅长/关注领域' },
        talkativeness: { type: 'number', description: '群聊发言积极度 0.1~1.0' },
        joinRoomId: { type: 'string', description: '创建后直接加入指定房间 ID' },
      },
      required: ['action'],
    },
    capability: 'chatroom',
    mutating: true,
    risk: 'safe-write',
    summary: (a) => `${String(a.action ?? '')} ${String(a.name ?? a.id ?? '')}`.trim(),
    run: async (a): Promise<string> => {
      const action = s(a, 'action') || 'list';
      const bundle = await loadChatRoomBundle(kv);
      if (action === 'list') {
        return bundle.personas
          .map((p) => `- ${p.id}「${p.name}」${p.emoji || ''} 关注:[${p.interests.join('/')}] 积极度:${p.talkativeness}｜${p.persona}`)
          .join('\n');
      }
      if (action === 'create') {
        const name = s(a, 'name');
        if (!name) throw new Error('缺少角色名称 name');
        const created: RoomPersona = {
          id: makeChatroomId('persona'),
          name,
          emoji: s(a, 'emoji') || '💬',
          ...(s(a, 'petCharId') ? { petCharId: s(a, 'petCharId') } : {}),
          ...(s(a, 'catchphrase') ? { catchphrase: s(a, 'catchphrase') } : {}),
          persona: s(a, 'persona') || '有脾气有梗的活人搭子，说话短句自然。',
          interests: arrStr(a.interests),
          talkativeness: clamp(Number(a.talkativeness ?? 0.78), 0.1, 1),
          modelRef: null,
        };
        await mutateChatroomEntity<RoomPersona[]>(kv, 'personas', 'user_cmd', `新增角色「${name}」`, (cur) => ({
          next: [...cur, created],
        }));
        const joinRoomId = s(a, 'joinRoomId');
        if (joinRoomId) {
          await mutateChatroomEntity<ChatRoom[]>(kv, 'rooms', 'user_cmd', `拉「${name}」进房间`, (cur) => {
            const idx = cur.findIndex((r) => r.id === joinRoomId);
            if (idx < 0) return { next: cur };
            const copy = [...cur];
            const prev = copy[idx];
            const memberIds = prev.memberIds.includes(created.id) ? prev.memberIds : [...prev.memberIds, created.id];
            copy[idx] = { ...prev, memberIds, mode: memberIds.length > 1 ? 'group' : prev.mode };
            return { next: copy };
          });
        }
        emitChanged();
        return `已创建角色「${created.name}」（ID: ${created.id}）${joinRoomId ? `并加入房间 ${joinRoomId}` : ''}。`;
      }
      if (action === 'update') {
        const id = s(a, 'id');
        if (!id) throw new Error('缺少角色 id');
        await mutateChatroomEntity<RoomPersona[]>(kv, 'personas', 'user_cmd', `更新角色 ${id}`, (cur) => {
          const idx = cur.findIndex((p) => p.id === id);
          if (idx < 0) throw new Error(`找不到角色 ${id}`);
          const prev = cur[idx];
          const ints = arrStr(a.interests);
          const copy = [...cur];
          copy[idx] = {
            ...prev,
            ...(s(a, 'name') ? { name: s(a, 'name') } : {}),
            ...(s(a, 'emoji') ? { emoji: s(a, 'emoji') } : {}),
            ...(s(a, 'petCharId') ? { petCharId: s(a, 'petCharId') } : {}),
            ...(s(a, 'catchphrase') ? { catchphrase: s(a, 'catchphrase') } : {}),
            ...(s(a, 'persona') ? { persona: s(a, 'persona') } : {}),
            ...(ints.length ? { interests: ints } : {}),
            ...(typeof a.talkativeness === 'number' ? { talkativeness: clamp(a.talkativeness, 0.1, 1) } : {}),
          };
          return { next: copy, summary: `更新角色「${copy[idx].name}」` };
        });
        emitChanged();
        return `已更新角色 ${id}。`;
      }
      if (action === 'delete') {
        const id = s(a, 'id');
        if (!id) throw new Error('缺少角色 id');
        if (bundle.personas.length <= 1) throw new Error('至少需要保留 1 个角色');
        await mutateChatroomEntity<RoomPersona[]>(kv, 'personas', 'user_cmd', `删除角色 ${id}`, (cur) => ({
          next: cur.filter((p) => p.id !== id),
        }));
        emitChanged();
        return `已删除角色 ${id}。`;
      }
      throw new Error(`不支持的 action：${action}`);
    },
  };

  const topicTool: ToolDef = {
    name: 'chatroom_topic',
    label: '管理关注话题',
    description: '查看、新增、修改、锁定或删除动态兴趣话题（如社保政策、周末好玩、某地区/行业动态）。支持设置权重和过期天数 TTL。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'update', 'delete'] },
        id: { type: 'string' },
        title: { type: 'string', description: '话题标题' },
        note: { type: 'string', description: '具体关注点描述' },
        keywords: { type: 'array', items: { type: 'string' }, description: '关联搜索关键词' },
        weight: { type: 'number', description: '权重 0~100' },
        enabled: { type: 'boolean' },
        locked: { type: 'boolean', description: '锁定后禁止 AI 自动修改' },
        ttlDays: { type: 'number', description: '可选：多少天后自动过期（如短期旅游/活动）' },
        origin: { type: 'string', enum: ['user', 'ai', 'memory'] },
        autoCreateSearchSource: { type: 'boolean', description: '新增话题时顺带自动创建对应搜索情报源（默认 true）' },
        actor: { type: 'string', enum: ['user_cmd', 'ai_auto'] },
      },
      required: ['action'],
    },
    capability: 'chatroom',
    mutating: true,
    risk: 'safe-write',
    summary: (a) => `${String(a.action ?? '')} ${String(a.title ?? a.id ?? '')}`.trim(),
    run: async (a): Promise<string> => {
      const action = s(a, 'action') || 'list';
      const actor = a.actor === 'ai_auto' ? 'ai_auto' : 'user_cmd';
      const bundle = await loadChatRoomBundle(kv);
      if (action === 'list') {
        if (!bundle.topics.length) return '当前还没有关注话题。';
        return bundle.topics
          .map(
            (t) =>
              `- ${t.id}「${t.title}」权重:${t.weight} ${t.enabled ? '启用' : '停用'}${t.locked ? ' [已锁定]' : ''} 关键词:[${t.keywords.join(', ')}]${t.expiresAt ? ` (到期:${new Date(t.expiresAt).toLocaleDateString('zh-CN')})` : ''}`,
          )
          .join('\n');
      }
      if (action === 'add') {
        const title = s(a, 'title');
        if (!title) throw new Error('缺少话题标题 title');
        const now = Date.now();
        const keywords = arrStr(a.keywords);
        const finalKeywords = keywords.length ? keywords : [title];
        const ttlDays = typeof a.ttlDays === 'number' && a.ttlDays > 0 ? a.ttlDays : 0;
        const created: InterestTopic = {
          id: makeChatroomId('topic', now),
          title,
          note: s(a, 'note') || title,
          keywords: finalKeywords,
          weight: Math.round(clamp(Number(a.weight ?? 70), 5, 100)),
          origin: a.origin === 'ai' || a.origin === 'memory' ? a.origin : 'user',
          enabled: typeof a.enabled === 'boolean' ? a.enabled : true,
          locked: Boolean(a.locked),
          expiresAt: ttlDays ? now + ttlDays * 86_400_000 : null,
          stats: { hits: 0, likes: 0, mutes: 0 },
          updatedAt: now,
        };
        await mutateChatroomEntity<InterestTopic[]>(kv, 'topics', actor, `新增话题「${title}」`, (cur) => ({
          next: [...cur, created],
        }));
        let sourceNote = '';
        if (a.autoCreateSearchSource !== false) {
          const src: WatchSource = {
            id: makeChatroomId('src', now),
            kind: 'search_query',
            title: `${title} · 联网搜索`,
            config: { query: finalKeywords[0], freshness: 'year' },
            topicIds: [created.id],
            enabled: true,
            failCount: 0,
            updatedAt: now,
          };
          await mutateChatroomEntity<WatchSource[]>(kv, 'sources', actor, `为「${title}」自动建搜索源`, (cur) => ({
            next: [...cur, src],
          }));
          sourceNote = `，并已自动建好联网搜索源「${src.title}」`;
        }
        emitChanged();
        return `已添加话题「${created.title}」（ID: ${created.id}，权重 ${created.weight}）${sourceNote}。`;
      }
      if (action === 'update') {
        const id = s(a, 'id');
        if (!id) throw new Error('缺少话题 id');
        const now = Date.now();
        await mutateChatroomEntity<InterestTopic[]>(kv, 'topics', actor, `更新话题 ${id}`, (cur) => {
          const idx = cur.findIndex((t) => t.id === id);
          if (idx < 0) throw new Error(`找不到话题 ${id}`);
          const prev = cur[idx];
          if (prev.locked && actor === 'ai_auto') {
            throw new Error(`话题「${prev.title}」已被用户锁定，AI 自动演化不可修改`);
          }
          const kws = arrStr(a.keywords);
          const ttlDays = typeof a.ttlDays === 'number' ? a.ttlDays : undefined;
          const copy = [...cur];
          copy[idx] = {
            ...prev,
            ...(s(a, 'title') ? { title: s(a, 'title') } : {}),
            ...(s(a, 'note') ? { note: s(a, 'note') } : {}),
            ...(kws.length ? { keywords: kws } : {}),
            ...(typeof a.weight === 'number' ? { weight: Math.round(clamp(a.weight, 0, 100)) } : {}),
            ...(typeof a.enabled === 'boolean' ? { enabled: a.enabled } : {}),
            ...(typeof a.locked === 'boolean' && actor !== 'ai_auto' ? { locked: a.locked } : {}),
            ...(ttlDays !== undefined ? { expiresAt: ttlDays > 0 ? now + ttlDays * 86_400_000 : null } : {}),
            updatedAt: now,
          };
          return { next: copy, summary: `更新话题「${copy[idx].title}」` };
        });
        emitChanged();
        return `已更新话题 ${id}。`;
      }
      if (action === 'delete') {
        const id = s(a, 'id');
        if (!id) throw new Error('缺少话题 id');
        await mutateChatroomEntity<InterestTopic[]>(kv, 'topics', actor, `删除话题 ${id}`, (cur) => {
          const target = cur.find((t) => t.id === id);
          if (!target) throw new Error(`找不到话题 ${id}`);
          if (target.locked && actor === 'ai_auto') {
            throw new Error(`话题「${target.title}」已锁定，AI 自动演化不可删除`);
          }
          return { next: cur.filter((t) => t.id !== id), summary: `删除话题「${target.title}」` };
        });
        emitChanged();
        return `已删除话题 ${id}。`;
      }
      throw new Error(`不支持的 action：${action}`);
    },
  };

  const sourceTool: ToolDef = {
    name: 'chatroom_source',
    label: '管理动态情报源',
    description: '查看、新增、修改、删除或立即试抓动态情报源（支持 search_query / rss_atom / json_api / web_watch / browser_watch 五类）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'update', 'delete', 'test'] },
        id: { type: 'string' },
        kind: { type: 'string', enum: ['search_query', 'rss_atom', 'json_api', 'web_watch', 'browser_watch'] },
        title: { type: 'string' },
        query: { type: 'string', description: 'search_query 的搜索词' },
        freshness: { type: 'string', enum: ['none', 'month', 'year'] },
        url: { type: 'string', description: 'rss_atom / json_api / web_watch 的网址' },
        itemsPath: { type: 'string', description: 'json_api 列表路径（如 data.list）' },
        titlePath: { type: 'string' },
        urlPath: { type: 'string' },
        snippetPath: { type: 'string' },
        topicIds: { type: 'array', items: { type: 'string' } },
        enabled: { type: 'boolean' },
        actor: { type: 'string', enum: ['user_cmd', 'ai_auto'] },
      },
      required: ['action'],
    },
    capability: 'chatroom',
    mutating: true,
    risk: 'safe-write',
    summary: (a) => `${String(a.action ?? '')} ${String(a.title ?? a.query ?? a.url ?? a.id ?? '')}`.trim(),
    run: async (a, ctx): Promise<string> => {
      const action = s(a, 'action') || 'list';
      const actor = a.actor === 'ai_auto' ? 'ai_auto' : 'user_cmd';
      const bundle = await loadChatRoomBundle(kv);
      if (action === 'list') {
        if (!bundle.sources.length) return '当前没有配置动态情报源。';
        return bundle.sources
          .map(
            (src) =>
              `- ${src.id}「${src.title}」(${src.kind}) ${src.enabled ? '启用' : '停用'} 话题:[${src.topicIds.join(',')}] 目标:${src.config.query || src.config.url || ''}${src.failCount ? ` 失败:${src.failCount}` : ''}`,
          )
          .join('\n');
      }
      if (action === 'test') {
        const id = s(a, 'id');
        const src = bundle.sources.find((x) => x.id === id);
        if (!src) throw new Error(`找不到情报源 ${id}`);
        const res = await fetchWatchSource(deps.relay, src, deps.getSearchConfig(), {
          trustedLocalHosts: deps.getTrustedLocalHosts(),
          signal: ctx?.signal,
          maxItems: 5,
        });
        const preview = res.items.slice(0, 5).map((it, i) => `${i + 1}. ${it.title} (${it.site})`).join('\n');
        return `试抓「${src.title}」成功：${res.note || ''}\n${preview || '（当前无新条目）'}`;
      }
      if (action === 'add') {
        const kind = (s(a, 'kind') || 'search_query') as WatchSourceKind;
        if (!['search_query', 'rss_atom', 'json_api', 'web_watch', 'browser_watch'].includes(kind)) throw new Error(`不支持的源类型：${kind}`);
        const config: WatchSourceConfig = {};
        if (kind === 'search_query') {
          const q = s(a, 'query');
          if (!q) throw new Error('search_query 类型必须提供 query');
          config.query = q;
          config.freshness = a.freshness === 'none' || a.freshness === 'month' ? a.freshness : 'year';
        } else {
          config.url = assertSafeHttpUrl(s(a, 'url'), deps.getTrustedLocalHosts());
          if (kind === 'json_api') {
            if (s(a, 'itemsPath')) config.itemsPath = s(a, 'itemsPath');
            if (s(a, 'titlePath')) config.titlePath = s(a, 'titlePath');
            if (s(a, 'urlPath')) config.urlPath = s(a, 'urlPath');
            if (s(a, 'snippetPath')) config.snippetPath = s(a, 'snippetPath');
          }
        }
        const now = Date.now();
        const created: WatchSource = {
          id: makeChatroomId('src', now),
          kind,
          title: s(a, 'title') || config.query || config.url || '新情报源',
          config,
          topicIds: arrStr(a.topicIds),
          enabled: typeof a.enabled === 'boolean' ? a.enabled : true,
          failCount: 0,
          updatedAt: now,
        };
        await mutateChatroomEntity<WatchSource[]>(kv, 'sources', actor, `新增情报源「${created.title}」`, (cur) => ({
          next: [...cur, created],
        }));
        emitChanged();
        return `已添加情报源「${created.title}」（ID: ${created.id}，类型: ${created.kind}）。`;
      }
      if (action === 'update') {
        const id = s(a, 'id');
        if (!id) throw new Error('缺少情报源 id');
        const now = Date.now();
        await mutateChatroomEntity<WatchSource[]>(kv, 'sources', actor, `更新情报源 ${id}`, (cur) => {
          const idx = cur.findIndex((x) => x.id === id);
          if (idx < 0) throw new Error(`找不到情报源 ${id}`);
          const prev = cur[idx];
          if (prev.locked && actor === 'ai_auto') throw new Error(`情报源「${prev.title}」已锁定`);
          const nextCfg: WatchSourceConfig = { ...prev.config };
          if (s(a, 'query')) nextCfg.query = s(a, 'query');
          if (a.freshness === 'none' || a.freshness === 'month' || a.freshness === 'year') nextCfg.freshness = a.freshness;
          if (s(a, 'url')) nextCfg.url = assertSafeHttpUrl(s(a, 'url'), deps.getTrustedLocalHosts());
          if (s(a, 'itemsPath')) nextCfg.itemsPath = s(a, 'itemsPath');
          const tids = arrStr(a.topicIds);
          const copy = [...cur];
          copy[idx] = {
            ...prev,
            ...(s(a, 'title') ? { title: s(a, 'title') } : {}),
            config: nextCfg,
            ...(tids.length ? { topicIds: tids } : {}),
            ...(typeof a.enabled === 'boolean' ? { enabled: a.enabled } : {}),
            updatedAt: now,
          };
          return { next: copy, summary: `更新情报源「${copy[idx].title}」` };
        });
        emitChanged();
        return `已更新情报源 ${id}。`;
      }
      if (action === 'delete') {
        const id = s(a, 'id');
        if (!id) throw new Error('缺少情报源 id');
        await mutateChatroomEntity<WatchSource[]>(kv, 'sources', actor, `删除情报源 ${id}`, (cur) => {
          const target = cur.find((x) => x.id === id);
          if (!target) throw new Error(`找不到情报源 ${id}`);
          if (target.locked && actor === 'ai_auto') throw new Error(`情报源「${target.title}」已锁定`);
          return { next: cur.filter((x) => x.id !== id), summary: `删除情报源「${target.title}」` };
        });
        emitChanged();
        return `已删除情报源 ${id}。`;
      }
      throw new Error(`不支持的 action：${action}`);
    },
  };

  const scheduleTool: ToolDef = {
    name: 'chatroom_schedule',
    label: '调整主动巡检节奏',
    description: '查看或修改主动发消息的巡检间隔、活跃时间窗、勿扰时段、每日上限、日常闲聊开关与 AI 自动微调开关。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'update'] },
        enabled: { type: 'boolean' },
        intervalMin: { type: 'number', description: '巡检间隔分钟（15~1440）' },
        dailyCap: { type: 'number', description: '每日最多主动发几次（1~20）' },
        minCooldownMin: { type: 'number', description: '两次主动消息最短冷却分钟（10~720）' },
        quietEnabled: { type: 'boolean' },
        quietStart: { type: 'string', description: '勿扰开始 HH:MM，如 23:30' },
        quietEnd: { type: 'string', description: '勿扰结束 HH:MM，如 07:30' },
        activeWindows: {
          type: 'array',
          items: { type: 'object', properties: { start: { type: 'string' }, end: { type: 'string' } } },
        },
        allowAutoEvolve: { type: 'boolean' },
        dailyBanterEnabled: { type: 'boolean' },
        ambientWarmth: { type: 'boolean' },
        minScore: { type: 'number', description: '聊点打分门槛（20~95）' },
        actor: { type: 'string', enum: ['user_cmd', 'ai_auto'] },
      },
      required: ['action'],
    },
    capability: 'chatroom',
    mutating: true,
    risk: 'safe-write',
    summary: (a) => `${String(a.action ?? '')} 巡检节奏`,
    run: async (a): Promise<string> => {
      const action = s(a, 'action') || 'get';
      const actor = a.actor === 'ai_auto' ? 'ai_auto' : 'user_cmd';
      const bundle = await loadChatRoomBundle(kv);
      if (action === 'get') {
        return JSON.stringify({ schedule: bundle.schedule, pulseMeta: bundle.pulseMeta }, null, 2);
      }
      const { next } = await mutateChatroomEntity<ProactiveSchedule>(kv, 'schedule', actor, '调整主动巡检节奏', (curRaw) => {
        const cur = normalizeSchedule(curRaw);
        const patch: Record<string, unknown> = { ...cur };
        if (typeof a.enabled === 'boolean' && actor !== 'ai_auto') patch.enabled = a.enabled;
        if (typeof a.intervalMin === 'number') patch.intervalMin = a.intervalMin;
        if (typeof a.dailyCap === 'number') {
          patch.dailyCap = actor === 'ai_auto' ? Math.min(cur.dailyCap, a.dailyCap) : a.dailyCap;
        }
        if (typeof a.minCooldownMin === 'number') {
          patch.minCooldownMin = actor === 'ai_auto' ? Math.max(cur.minCooldownMin, a.minCooldownMin) : a.minCooldownMin;
        }
        if (Array.isArray(a.activeWindows)) patch.activeWindows = a.activeWindows;
        if (typeof a.allowAutoEvolve === 'boolean' && actor !== 'ai_auto') patch.allowAutoEvolve = a.allowAutoEvolve;
        if (typeof a.dailyBanterEnabled === 'boolean') patch.dailyBanterEnabled = a.dailyBanterEnabled;
        if (typeof a.ambientWarmth === 'boolean') patch.ambientWarmth = a.ambientWarmth;
        if (typeof a.minScore === 'number') patch.minScore = a.minScore;
        const nextQh = { ...cur.quietHours };
        if (typeof a.quietEnabled === 'boolean' && actor !== 'ai_auto') nextQh.enabled = a.quietEnabled;
        if (s(a, 'quietStart') && actor !== 'ai_auto') nextQh.start = s(a, 'quietStart');
        if (s(a, 'quietEnd') && actor !== 'ai_auto') nextQh.end = s(a, 'quietEnd');
        patch.quietHours = nextQh;
        return { next: normalizeSchedule(patch) };
      });
      emitChanged();
      return `已更新节奏：总开关=${next.enabled ? '开' : '关'}，每 ${next.intervalMin} 分钟一次，每日上限 ${next.dailyCap} 次，日常闲聊=${next.dailyBanterEnabled ? '开' : '关'}，勿扰 ${next.quietHours.enabled ? `${next.quietHours.start}~${next.quietHours.end}` : '关'}。`;
    },
  };

  const postTool: ToolDef = {
    name: 'chatroom_post',
    label: '聊天室主动发言/活跃一下',
    description: '立刻在指定聊天室发一条消息，或触发一次主动逛网/日常热场。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['post', 'pulse_now'] },
        roomId: { type: 'string', description: '目标房间 ID（省略则默认第一个活跃房间）' },
        personaId: { type: 'string', description: '发言角色 ID（post 时可选）' },
        text: { type: 'string', description: '消息正文（post 时必填）' },
        mode: { type: 'string', enum: ['auto', 'news', 'daily'], description: 'pulse_now 时可选指定逛网(news)或日常烟火气(daily)' },
        topicHint: { type: 'string', description: 'pulse_now 时可选指定优先逛的方向，如“社保政策”' },
      },
      required: ['action'],
    },
    capability: 'chatroom',
    mutating: true,
    risk: 'safe-write',
    summary: (a) => (a.action === 'pulse_now' ? `活跃热场 ${String(a.topicHint ?? '')}`.trim() : `发消息：${String(a.text ?? '').slice(0, 28)}`),
    run: async (a): Promise<string> => {
      const action = s(a, 'action') || 'pulse_now';
      const bundle = await loadChatRoomBundle(kv);
      const room = bundle.rooms.find((r) => r.id === s(a, 'roomId')) || bundle.rooms[0];
      if (!room) throw new Error('没有可用的聊天室');
      if (action === 'pulse_now') {
        if (!deps.onTriggerPulse) return '当前环境未挂载巡检调度器。';
        const mode = a.mode === 'news' || a.mode === 'daily' ? a.mode : 'auto';
        return await deps.onTriggerPulse({ roomId: room.id, topicHint: s(a, 'topicHint') || undefined, force: true, mode });
      }
      const text = s(a, 'text');
      if (!text) throw new Error('缺少消息正文 text');
      const persona =
        bundle.personas.find((p) => p.id === s(a, 'personaId')) ||
        bundle.personas.find((p) => p.id === room.memberIds[0]) ||
        bundle.personas[0];
      const msg: RoomMessage = {
        id: makeChatroomId('rm'),
        roomId: room.id,
        senderId: persona?.id || 'persona_star',
        senderName: persona?.name || '星汐',
        text,
        at: Date.now(),
        proactive: true,
        origin: 'chat',
        triggerReason: 'AI 主动发送',
      };
      if (deps.onPostMessage) {
        await deps.onPostMessage(room.id, msg);
      } else {
        await appendRoomMessages(kv, room.id, [msg], { markUnread: true });
      }
      emitChanged();
      return `已向聊天室「${room.name}」发送消息。`;
    },
  };

  const auditTool: ToolDef = {
    name: 'chatroom_audit',
    label: '查看/回滚聊天室变更',
    description: '查看 AI 或用户对聊天室规则/话题/源的历史修改日志，或按 logId 一键撤销。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'revert'] },
        logId: { type: 'string', description: '要撤销的变更记录 ID（revert 时必填）' },
        limit: { type: 'number' },
      },
      required: ['action'],
    },
    capability: 'chatroom',
    mutating: true,
    risk: 'safe-write',
    summary: (a) => (a.action === 'revert' ? `撤销 ${String(a.logId ?? '')}` : '查看变更日志'),
    run: async (a): Promise<string> => {
      const action = s(a, 'action') || 'list';
      if (action === 'revert') {
        const logId = s(a, 'logId');
        if (!logId) throw new Error('缺少 logId');
        const res = await revertEvolutionEntry(kv, logId);
        if (res.ok) emitChanged();
        return res.message;
      }
      const bundle = await loadChatRoomBundle(kv);
      const limit = Math.min(30, Math.max(1, Number(a.limit ?? 12)));
      if (!bundle.evolutionLog.length) return '暂无规则变更日志。';
      return bundle.evolutionLog
        .slice(0, limit)
        .map((e) => `- ${e.id} [${new Date(e.at).toLocaleString('zh-CN')}] (${e.actor}/${e.target})${e.reverted ? '[已撤销]' : ''} ${e.summary}`)
        .join('\n');
    },
  };

  return [roomTool, memberTool, topicTool, sourceTool, scheduleTool, postTool, auditTool];
}
