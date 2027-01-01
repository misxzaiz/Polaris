/**
 * 活人群聊与主动发消息引擎（v2 生产级）：
 * - Single-Pass 单次结构化决策 + 多角色微对话剧本生成（速度翻倍、Token 减半、给足 2048+ 预算彻底防思考截断）；
 * - 双轮驱动：网上新鲜事轨（候选预排去噪 + 城市本地化 + 14 天去重）+ 日常烟火气轨（时段/天气/翻旧账/热梗）；
 * - 强去 AI 味提示词约束 + 角色间真实接茬互怼 + 可选语音条（kind='voice'）+ 角色给消息贴表情反应；
 * - 全程产出 PulseRunLog 诊断记录 + Token 用量回传 + 原生离线快照/收件箱合流契约。
 */
import { clipText, htmlToText } from './htmltext.ts';
import {
  appendPulseRunLog,
  appendRoomMessages,
  loadChatRoomBundle,
  loadRoomMessages,
  loadSeenCache,
  makeChatroomId,
  mutateChatroomEntity,
  recordSeenItems,
  savePulseMeta,
  todayDateStr,
  toggleMessageEmojiReaction,
  type ChatRoom,
  type ChatRoomBundle,
  type ChatroomKv,
  type InterestTopic,
  type ProactiveSchedule,
  type PulseRunLog,
  type PulseSourceStat,
  type ReplyQuote,
  type RoomAttachment,
  type RoomMessage,
  type RoomMessageSource,
  type RoomPersona,
  type RoomProcessToolStep,
  type RoomProcessTrace,
  type SeenEntry,
  type WatchSource,
} from './chatroom.ts';
import type { ModelRef, ThinkingEffort, ToolTrace, Usage, WireContentPart } from './types.ts';
import {
  assertSafeHttpUrl,
  extractHost,
  fetchHotRadar,
  fetchWatchSource,
  normalizeUrlForDedup,
  titleFingerprint,
  type DiscoveryItem,
  type RelayFn,
  type WatchSourceKind,
  type WebSearchConfig,
} from './web-search.ts';

export interface LlmTextCall {
  purpose: 'pulse' | 'reply';
  modelRef?: ModelRef | null;
  system: string;
  user: string;
  /** 可选多模态用户消息块（含真实 image_url 与文件文本） */
  userParts?: WireContentPart[];
  maxTokens?: number;
  signal?: AbortSignal;
  allowTools?: boolean;
  /** 深度分析模式：开启思考强度 + 更多搜索/工具步数 */
  deep?: boolean;
  /** 显式思考档位覆盖（来自统一设置面板，兼容 low/high/max 自愈） */
  effortOverride?: ThinkingEffort | null;
  onDelta?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  onToolStep?: (step: RoomProcessToolStep) => void;
  onToolTrace?: (trace: ToolTrace) => void;
  onStatus?: (status: string) => void;
  onUsage?: (usage: Usage, modelId?: string) => void;
}

export type LlmTextFn = (call: LlmTextCall) => Promise<string>;

export interface ProactiveEngineDeps {
  kv: ChatroomKv;
  relay: RelayFn;
  llm: LlmTextFn;
  getSearchConfig: () => WebSearchConfig;
  getMemory: () => string[];
  /** 可选：统一记忆引擎按话题组装的聊天室记忆摘要（优先于 getMemory 兜底） */
  getMemorySummary?: (topicHint?: string) => string;
  getTrustedLocalHosts: () => string[];
  /** 可选：当前用户所在城市（来自 settings.map.transitCity），用于本地化政策与周末玩法 */
  getCity?: () => string;
  /** 可选：获取当地简短天气（日常烟火气轨使用） */
  getWeatherNote?: () => Promise<string>;
  /** 可选：内置轻浏览器离屏抓正文（用于 browser_watch 动态源） */
  browserExtract?: (url: string) => Promise<{ title?: string; text: string }>;
  onProgress?: (note: string) => void;
  onSpoken?: (room: ChatRoom, messages: RoomMessage[]) => Promise<void> | void;
  onUsage?: (usage: Usage, modelId?: string) => void;
}

export interface GateCheckResult {
  allowed: boolean;
  reason?: string;
}

export interface PulseRunOptions {
  roomId?: string;
  topicHint?: string;
  /** auto=智能混合 news/daily；news=轻量速逛；daily=日常烟火气；deep_scout=自主深挖调研代理 */
  mode?: 'auto' | 'news' | 'daily' | 'deep_scout';
  trigger?: PulseRunLog['trigger'];
  /** 手动点击「活跃一下/逛逛」跳过冷却与时间窗 */
  force?: boolean;
  /** 可选自定义逐条投递器（用于前端按真人打字节奏逐条弹出） */
  deliverBubbles?: (room: ChatRoom, messages: RoomMessage[]) => Promise<RoomMessage[]>;
  onLiveBubbles?: (bubbles: StreamingBubble[]) => void;
  onProcessUpdate?: (trace: RoomProcessTrace) => void;
  now?: number;
  random?: () => number;
  signal?: AbortSignal;
}

export interface PulseRunResult {
  status: 'spoken' | 'silent' | 'skipped' | 'error';
  roomId?: string;
  mode: 'news' | 'daily';
  messages: RoomMessage[];
  note: string;
  pickedTopic?: string;
}

// ---------- 时间窗、时段烟火气与门控 ----------

export function parseHHMM(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim());
  if (!m) return 0;
  return Math.min(1439, Math.max(0, Number(m[1]) * 60 + Number(m[2])));
}

export function minutesOfDay(now: number): number {
  const d = new Date(now);
  return d.getHours() * 60 + d.getMinutes();
}

export function isInTimeRange(nowMin: number, startMin: number, endMin: number): boolean {
  if (startMin === endMin) return false;
  if (startMin < endMin) return nowMin >= startMin && nowMin < endMin;
  return nowMin >= startMin || nowMin < endMin;
}

export function isQuietNow(schedule: ProactiveSchedule, now: number): boolean {
  if (!schedule.quietHours.enabled) return false;
  return isInTimeRange(minutesOfDay(now), parseHHMM(schedule.quietHours.start), parseHHMM(schedule.quietHours.end));
}

export function isInActiveWindow(schedule: ProactiveSchedule, now: number): boolean {
  if (!schedule.activeWindows.length) return true;
  const cur = minutesOfDay(now);
  return schedule.activeWindows.some((w) => isInTimeRange(cur, parseHHMM(w.start), parseHHMM(w.end)));
}

export function describeTimeSlotVibe(now: number): { slot: string; moodHint: string } {
  const d = new Date(now);
  const h = d.getHours();
  const isWeekend = d.getDay() === 0 || d.getDay() === 6;
  if (h >= 7 && h < 10) {
    return { slot: isWeekend ? '周末赖床早间' : '工作日早起通勤', moodHint: isWeekend ? '刚睡醒懒洋洋聊早午饭或今天安排' : '边挤地铁边吐槽困意、顺嘴聊咖啡或早间热事' };
  }
  if (h >= 11 && h < 14) {
    return { slot: '午饭摸鱼时间', moodHint: '纠结午饭吃啥、吐槽外卖涨价、吃完犯困想躺平' };
  }
  if (h >= 14 && h < 17) {
    return { slot: '下午茶摸鱼时段', moodHint: '脑子放空想喝奶茶/咖啡、分享一个离谱段子或冷知识醒脑' };
  }
  if (h >= 17 && h < 20) {
    return { slot: isWeekend ? '周末傍晚' : '临近下班/晚饭点', moodHint: isWeekend ? '逛街吃饭或宅家看片' : '盼着准点跑路、聊晚饭吃什么或顺路去哪溜达' };
  }
  if (h >= 20 && h < 23) {
    return { slot: '晚间松弛刷手机时段', moodHint: '瘫沙发刷到好玩的、聊聊最近追的剧/游戏/周末计划或翻翻前几天聊过的事' };
  }
  return { slot: '夜深闲聊', moodHint: '还没睡随口聊两句轻松不费脑的话题' };
}

export function evaluateProactiveGate(
  bundle: ChatRoomBundle,
  room: ChatRoom,
  recentMessages: RoomMessage[],
  now = Date.now(),
  opts: { force?: boolean } = {},
): GateCheckResult {
  if (opts.force) return { allowed: true };

  const { schedule, pulseMeta } = bundle;
  if (!schedule.enabled) return { allowed: false, reason: '主动消息总开关已关闭' };
  if (!room.proactiveEnabled) return { allowed: false, reason: `房间「${room.name}」未开启主动发言` };
  if (isQuietNow(schedule, now)) return { allowed: false, reason: `当前处于勿扰时段（${schedule.quietHours.start}~${schedule.quietHours.end}）` };
  if (!isInActiveWindow(schedule, now)) return { allowed: false, reason: '当前不在活跃时间窗内' };

  const today = todayDateStr(now);
  const globalCount = pulseMeta.todayDate === today ? pulseMeta.todayGlobalCount : 0;
  if (globalCount >= schedule.dailyCap) return { allowed: false, reason: `已达今日全局上限（${globalCount}/${schedule.dailyCap}）` };

  const todayTokens = pulseMeta.todayDate === today ? (pulseMeta.todayTokens || 0) : 0;
  if (schedule.dailyTokenBudget > 0 && todayTokens >= schedule.dailyTokenBudget) {
    return { allowed: false, reason: `已达今日巡检 Token 预算（${todayTokens}/${schedule.dailyTokenBudget}）` };
  }

  const roomCount = pulseMeta.todayDate === today ? (pulseMeta.todayByRoom[room.id] ?? 0) : 0;
  if (roomCount >= room.dailyCap) return { allowed: false, reason: `房间「${room.name}」已达今日上限（${roomCount}/${room.dailyCap}）` };

  const cooldownMs = Math.max(schedule.minCooldownMin, room.cooldownMin) * 60_000;
  if (room.lastProactiveAt && now - room.lastProactiveAt < cooldownMs) {
    const waitMin = Math.ceil((cooldownMs - (now - room.lastProactiveAt)) / 60_000);
    return { allowed: false, reason: `冷却中（约 ${waitMin} 分钟后可再冒泡）` };
  }

  const lastUserMsg = [...recentMessages].reverse().find((m) => m.senderId === 'user');
  if (lastUserMsg && now - lastUserMsg.at < schedule.userIdleGapMin * 60_000) {
    return { allowed: false, reason: '你刚刚发过消息，先不抢话' };
  }

  return { allowed: true };
}

export function computeNextPulseAt(schedule: ProactiveSchedule, now = Date.now()): number {
  let candidate = now + Math.max(15, schedule.intervalMin) * 60_000;
  for (let i = 0; i < 96; i++) {
    if (!isQuietNow(schedule, candidate) && isInActiveWindow(schedule, candidate)) {
      return candidate;
    }
    candidate += 15 * 60_000;
  }
  return now + Math.max(15, schedule.intervalMin) * 60_000;
}

// ---------- 话题抽样、候选预排去噪、去重与 JSON 解析 ----------

const JUNK_HOST_RE = /(?:^|\.)(?:baike\.baidu\.com|zhidao\.baidu\.com|wenku\.baidu\.com|hanyuguoxue\.com|iciba\.com)$/i;
const JUNK_TITLE_RE = /(?:^首页$|_百度百科$|_百度文库$|网办大厅$|政务服务平台$|的意思与解释|的相关推荐$)/;

/** 零 Token 本地预排过滤器：筛掉百科/词典/大厅首页等无聊噪声，优先本地城市、高权话题与多源多样性 */
export function rankDiscoveryCandidates(
  items: DiscoveryItem[],
  topics: InterestTopic[],
  city = '',
  maxCount = 8,
): DiscoveryItem[] {
  const topicWeight = new Map(topics.map((t) => [t.id, t.weight]));
  const cleanCity = city.trim();
  const scored = items
    .filter((it) => {
      const title = it.title.trim();
      if (title.length < 6) return false;
      if (JUNK_HOST_RE.test(it.site) || JUNK_TITLE_RE.test(title)) return false;
      return true;
    })
    .map((it) => {
      let score = 40;
      for (const tid of it.topicIds) {
        score += (topicWeight.get(tid) ?? 50) * 0.35;
      }
      if (it.snippet && it.snippet.length >= 20) score += 8;
      if (it.publishedAt) score += 6;
      if (cleanCity && (it.title.includes(cleanCity) || it.snippet.includes(cleanCity))) score += 22;
      if (/新规|调整|落地|补贴|通知|上线|发布|开售|曝光|攻略|好玩|爆火|取消/.test(it.title)) score += 10;
      return { it, score };
    });

  scored.sort((a, b) => b.score - a.score);

  // 保证来源多样性：同一情报源最多占 3 条
  const perSource = new Map<string, number>();
  const picked: DiscoveryItem[] = [];
  for (const row of scored) {
    const cnt = perSource.get(row.it.sourceId) ?? 0;
    if (cnt >= 3) continue;
    perSource.set(row.it.sourceId, cnt + 1);
    picked.push(row.it);
    if (picked.length >= maxCount) break;
  }
  return picked;
}

export function pickTopicsAndSources(
  topics: InterestTopic[],
  sources: WatchSource[],
  opts: { topicHint?: string; city?: string; now?: number; maxTopics?: number; random?: () => number } = {},
): { topics: InterestTopic[]; sources: WatchSource[] } {
  const now = opts.now ?? Date.now();
  const rand = opts.random ?? Math.random;
  const activeTopics = topics.filter((t) => t.enabled && t.weight > 0 && (!t.expiresAt || t.expiresAt > now));
  const activeSources = sources.filter((s) => s.enabled);

  if (!activeTopics.length && !activeSources.length) return { topics: [], sources: [] };

  let pickedTopics: InterestTopic[] = [];
  const hint = opts.topicHint?.trim().toLowerCase();
  if (hint) {
    pickedTopics = activeTopics.filter(
      (t) =>
        t.title.toLowerCase().includes(hint) ||
        t.note.toLowerCase().includes(hint) ||
        t.keywords.some((k) => k.toLowerCase().includes(hint)),
    );
  }

  if (!pickedTopics.length && activeTopics.length) {
    const pool = [...activeTopics];
    const limit = Math.min(opts.maxTopics ?? 3, pool.length);
    for (let i = 0; i < limit && pool.length > 0; i++) {
      const totalW = pool.reduce((sum, t) => sum + Math.max(1, t.weight), 0);
      let ticket = rand() * totalW;
      let chosenIdx = 0;
      for (let j = 0; j < pool.length; j++) {
        ticket -= Math.max(1, pool[j].weight);
        if (ticket <= 0) {
          chosenIdx = j;
          break;
        }
      }
      pickedTopics.push(pool.splice(chosenIdx, 1)[0]);
    }
  }

  const pickedTopicIds = new Set(pickedTopics.map((t) => t.id));
  const chosenSources: WatchSource[] = [];
  const usedSrcIds = new Set<string>();

  for (const src of activeSources) {
    if (src.topicIds.some((tid) => pickedTopicIds.has(tid))) {
      chosenSources.push(src);
      usedSrcIds.add(src.id);
    }
  }

  const cityPrefix = opts.city?.trim() ? `${opts.city.trim()} ` : '';
  if (hint && !chosenSources.length) {
    chosenSources.push({
      id: `ephemeral_hint_${now}`,
      kind: 'search_query',
      title: `即兴搜索：${opts.topicHint!.trim()}`,
      config: { query: `${cityPrefix}${opts.topicHint!.trim()}`, freshness: 'year' },
      topicIds: pickedTopics.map((t) => t.id),
      enabled: true,
      failCount: 0,
      updatedAt: now,
    });
  }

  for (const t of pickedTopics) {
    const hasBound = chosenSources.some((s) => s.topicIds.includes(t.id));
    if (!hasBound && t.keywords.length) {
      chosenSources.push({
        id: `ephemeral_topic_${t.id}`,
        kind: 'search_query',
        title: `${t.title} · 关键词搜索`,
        config: { query: `${cityPrefix}${t.keywords[0]}`, freshness: 'year' },
        topicIds: [t.id],
        enabled: true,
        failCount: 0,
        updatedAt: now,
      });
    }
  }

  if (!chosenSources.length) {
    for (const src of activeSources.slice(0, 4)) {
      if (!usedSrcIds.has(src.id)) chosenSources.push(src);
    }
  }

  // 若配置了本地城市且搜政策/好玩，在 search_query 克隆中轻度带入城市（不污染持久化源）
  const localized = chosenSources.slice(0, 4).map((src) => {
    if (
      cityPrefix &&
      src.kind === 'search_query' &&
      src.config.query &&
      !src.config.query.includes(opts.city!.trim()) &&
      /社保|医保|公积金|补贴|周末|好玩|活动|美食/.test(src.config.query)
    ) {
      return { ...src, config: { ...src.config, query: `${cityPrefix}${src.config.query}` } };
    }
    return src;
  });

  return { topics: pickedTopics, sources: localized };
}

export function filterUnseenDiscovery(items: DiscoveryItem[], seen: SeenEntry[]): DiscoveryItem[] {
  const seenUrls = new Set(seen.map((e) => e.urlKey));
  const seenTitles = new Set(seen.map((e) => e.titleFp));
  const localUrls = new Set<string>();
  const localTitles = new Set<string>();
  const out: DiscoveryItem[] = [];
  for (const it of items) {
    const uKey = normalizeUrlForDedup(it.url);
    const tFp = titleFingerprint(it.title);
    if ((uKey && (seenUrls.has(uKey) || localUrls.has(uKey))) || (tFp && (seenTitles.has(tFp) || localTitles.has(tFp)))) {
      continue;
    }
    if (uKey) localUrls.add(uKey);
    if (tFp) localTitles.add(tFp);
    out.push(it);
  }
  return out;
}

export function stripThinkTags(raw: string): string {
  return String(raw ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const text = stripThinkTags(raw);
  if (!text) return null;

  const tryParse = (s: string): Record<string, unknown> | null => {
    const cleaned = s.trim().replace(/,\s*([}\]])/g, '$1');
    try {
      const parsed = JSON.parse(cleaned);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      /* 忽略 */
    }
    return null;
  };

  const fencedMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i--) {
    const parsed = tryParse(fencedMatches[i][1]);
    if (parsed) return parsed;
  }

  const direct = tryParse(text);
  if (direct) return direct;

  let depth = 0;
  let inStr = false;
  let esc = false;
  let start = -1;
  let lastValid: Record<string, unknown> | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          const parsed = tryParse(text.slice(start, i + 1));
          if (parsed) lastValid = parsed;
          start = -1;
        }
      }
    }
  }
  return lastValid;
}

/** 群聊角色挑选（支持热闹档位 2~3 位角色互动 + @点名） */
export function selectRoomSpeakers(
  room: ChatRoom,
  personas: RoomPersona[],
  contextText: string,
  opts: { maxSpeakers?: number; mentionText?: string } = {},
): RoomPersona[] {
  const members = room.memberIds
    .map((id) => personas.find((p) => p.id === id))
    .filter((p): p is RoomPersona => Boolean(p));
  if (!members.length) return personas.slice(0, 1);
  if (room.mode === 'dm' || members.length === 1) return [members[0]];

  const defaultMax = room.vibeLevel === 'chill' ? 1 : room.vibeLevel === 'normal' ? 2 : 3;
  const maxSpeakers = Math.min(members.length, Math.max(1, opts.maxSpeakers ?? defaultMax));

  if (opts.mentionText) {
    const mentioned = members.filter((m) => opts.mentionText!.includes(`@${m.name}`));
    if (mentioned.length) {
      // 热闹模式下点名一人，允许另一位熟人顺嘴插一句（但点名的人排第一）
      if (room.vibeLevel === 'lively' && mentioned.length < maxSpeakers && maxSpeakers >= 2) {
        const extra = members.find((m) => !mentioned.includes(m));
        if (extra) return [...mentioned, extra].slice(0, maxSpeakers);
      }
      return mentioned.slice(0, maxSpeakers);
    }
  }

  const lower = contextText.toLowerCase();
  const scored = members.map((m) => {
    let score = m.talkativeness * 10;
    for (const tag of m.interests) {
      const clean = tag.trim().toLowerCase();
      if (!clean) continue;
      if (lower.includes(clean)) {
        score += 18;
      } else {
        // 中文双字词根模糊匹配（如「社保政策」命中「社保」、「医保公积金」命中「医保」）
        for (let i = 0; i <= clean.length - 2; i += 2) {
          const gram = clean.slice(i, i + 2);
          if (gram.length === 2 && lower.includes(gram)) {
            score += 12;
            break;
          }
        }
      }
    }
    return { m, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxSpeakers).map((x) => x.m);
}

// ---------- 去 AI 味强约束与剧本解析 ----------

export const ANTI_AI_SPEECH_RULES = `【彻底去 AI 味铁律——违反即失败】：
1. 绝对禁止出现这些 AI 客服/秘书套话：「刚刷到一条跟你挺有关的」「要不要我帮你…」「需要我帮你算一下吗」「希望对你有帮助」「总的来说」「值得注意的是」「以下几点」「亲爱的」「宝子」，禁止用 Markdown 标题/加粗清单/编号列表，禁止每句话末尾狂加波浪号「~」；
2. 像真人在微信熟人群里打字一样：多用 4~45 字的自然口语短句，可以分条连发（比如先冒一句「卧槽」「刚看到个离谱的」「等等」，下一条再说正事），允许有个人情绪、吐槽、调侃、小跑偏；
3. 群聊时角色之间必须有真实互动感：互相接话茬、附和、轻怼、补充或互相叫名字（例如老周甩干货 → 阿泽吐槽痛点 → 林夏接茬拉用户入局），不要每个人轮流对着用户做汇报；
4. 不要强迫每轮末尾都反问用户；偶尔自然带一句拉用户进来就行，留白更像活人；
5. 偶尔（约 15%~20% 概率，尤其在情绪激动或吐槽一段话时）可以把某一条设成 "kind":"voice"（语音条，口语自然 15~55 字），让人点开听更有临场感。`;

export interface ParsedBubbleItem {
  persona: RoomPersona;
  text: string;
  kind: 'text' | 'voice';
}

export interface ParsedScriptOutput {
  worthTalking: boolean;
  score: number;
  selectedIndex: number;
  reason: string;
  needDeepRead: boolean;
  reactEmoji?: string;
  bubbles: ParsedBubbleItem[];
  parsedOk: boolean;
}

const ALLOWED_REACT_EMOJIS = new Set(['😂', '❤️', '🔥', '👍', '🤯', '👀', '👏', '🤣', '😭', '🙌']);

export interface StreamingBubble {
  personaId: string;
  senderName: string;
  text: string;
  kind: 'text' | 'voice';
  done: boolean;
  sources?: RoomMessageSource[];
}

export interface ParsedTaggedOutput {
  reactEmoji?: string;
  bubbles: Array<{ persona: RoomPersona; text: string; kind: 'text' | 'voice'; sources?: RoomMessageSource[] }>;
}

/**
 * 原生流式多角色标签协议解析器（零 JSON 转义、首字秒出、支持 Markdown 代码块/表格与 100% 兜底）：
 * 约定格式：
 *   [react: 😂]
 *   [老周]
 *   正文内容（支持任意多行 Markdown、引号、代码块）
 *   [source: 文章标题 | https://example.com]
 *   [阿泽|voice]
 *   语音条口语正文
 * 向后兼容：若模型输出了旧版 {"bubbles":[...]} JSON，自动无缝转交 JSON 解析器。
 */
export function parseTaggedOutput(raw: string, speakers: RoomPersona[], streaming = false): ParsedTaggedOutput {
  const fallback = speakers[0];
  if (!fallback) return { bubbles: [] };
  const cleaned = stripThinkTags(raw);
  if (!cleaned) return { bubbles: [] };

  // 向后兼容旧版 JSON 输出
  const trimmedHead = cleaned.replace(/^```(?:json)?\s*/i, '').trim();
  if (trimmedHead.startsWith('{') && /"bubbles"\s*:/.test(trimmedHead)) {
    if (streaming) {
      const live = extractStreamingBubbles(cleaned, speakers);
      return {
        bubbles: live.map((b) => ({
          persona: speakers.find((p) => p.id === b.personaId) || fallback,
          text: b.text,
          kind: b.kind,
        })),
      };
    }
    const p = parseScriptOutput(cleaned, speakers, 0, { maxBubbleChars: 4000 });
    return {
      reactEmoji: p.reactEmoji,
      bubbles: p.bubbles,
    };
  }

  let reactEmoji: string | undefined;
  const bubbles: Array<{ persona: RoomPersona; lines: string[]; kind: 'text' | 'voice'; sources: RoomMessageSource[] }> = [];
  let inCodeFence = false;

  const findSpeaker = (token: string): RoomPersona | undefined => {
    const clean = token.trim();
    if (!clean) return undefined;
    return (
      speakers.find((p) => p.name === clean || p.id === clean) ||
      speakers.find((p) => clean.includes(p.name))
    );
  };

  for (const line of cleaned.split(/\r?\n/)) {
    const trim = line.trim();
    if (trim.startsWith('```')) {
      inCodeFence = !inCodeFence;
    }

    if (!inCodeFence) {
      // [react: 😂]
      const reactM = /^\[react\s*[:：]\s*([^\]]+)\]$/i.exec(trim);
      if (reactM) {
        const em = reactM[1].trim();
        if (ALLOWED_REACT_EMOJIS.has(em)) reactEmoji = em;
        continue;
      }

      // [source: 标题 | https://...]
      const srcM = /^\[source\s*[:：]\s*([^|\]]+)\|\s*(https?:\/\/[^\s\]]+)\s*\]$/i.exec(trim);
      if (srcM) {
        const cur = bubbles[bubbles.length - 1];
        const card: RoomMessageSource = {
          title: clipText(srcM[1].trim(), 120),
          url: srcM[2].trim(),
          site: extractHost(srcM[2].trim()),
        };
        if (cur) cur.sources.push(card);
        else bubbles.push({ persona: fallback, lines: [], kind: 'text', sources: [card] });
        continue;
      }

      // [老周] / [阿泽|voice] / [persona_laozhou]
      const spkM = /^\[([^\]|]{1,24})(?:\s*\|\s*(voice|text))?\]$/i.exec(trim);
      if (spkM) {
        const matched = findSpeaker(spkM[1]);
        if (matched) {
          bubbles.push({
            persona: matched,
            lines: [],
            kind: spkM[2]?.toLowerCase() === 'voice' ? 'voice' : 'text',
            sources: [],
          });
          continue;
        }
      }
    }

    // 过滤流式尚未写完的半截控制行（如 `[react:` 或 `[老` 还没闭合）
    if (streaming && !inCodeFence && /^\[(?:react|source|[^\]]{0,12})$/i.test(trim) && !trim.endsWith(']')) {
      continue;
    }

    if (!bubbles.length) {
      if (!trim) continue;
      bubbles.push({ persona: fallback, lines: [line], kind: 'text', sources: [] });
    } else {
      bubbles[bubbles.length - 1].lines.push(line);
    }
  }

  return {
    reactEmoji,
    bubbles: bubbles
      .map((b) => ({
        persona: b.persona,
        text: b.lines.join('\n').trim(),
        kind: b.kind,
        ...(b.sources.length ? { sources: b.sources } : {}),
      }))
      .filter((b) => Boolean(b.text || b.sources?.length))
      .slice(0, 6),
  };
}

/**
 * 聊天室标签流的增量预览状态机（P2-3）：
 * 每个已闭合的行只进一次状态机（与 parseTaggedOutput 同一套行规则，逐行为等价实现，由
 * stream-preview-chatroom 差分用例在任意前缀上对拍），未闭合尾行单独做一次只读判定。
 * 取代旧路径「每个分片 parseTaggedStream(累计全文)」的整段重扫——12 字分片的 6K 回复
 * 旧路径累计解析约 149 万字符，本预览器把该项压回正文本身量级（见 processedChars）。
 */
export class TaggedStreamPreviewer {
  private committedLines: string[] = [];
  private openTail = '';
  private inThink = false;
  private inCodeFence = false;
  private bubbles: Array<{ persona: RoomPersona; lines: string[]; kind: 'text' | 'voice'; sources: RoomMessageSource[] }> = [];
  private jsonPossible: boolean | undefined;
  private jsonMode = false;
  private jsonWindow = '';
  /** 诊断/测试用：累计送入行处理与尾行判定的字符量（与旧路径整段重扫可比的口径） */
  processedChars = 0;

  private readonly speakers: RoomPersona[];

  constructor(speakers: RoomPersona[]) {
    this.speakers = speakers;
  }

  reset(): void {
    this.committedLines = [];
    this.openTail = '';
    this.inThink = false;
    this.inCodeFence = false;
    this.bubbles = [];
    this.jsonPossible = undefined;
    this.jsonMode = false;
    this.jsonWindow = '';
  }

  append(delta: string): this {
    if (!delta) return this;
    // 64 > `"bubbles":`+余量，任意分片宽度下都不会把键滑出窗口
    this.jsonWindow = (this.jsonWindow + delta).slice(-64);
    if (!this.jsonMode && this.jsonPossible && /"bubbles"\s*:/.test(this.jsonWindow)) this.jsonMode = true;
    let buf = this.openTail + delta;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      let line = buf.slice(0, nl);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      buf = buf.slice(nl + 1);
      this.commitLine(line);
    }
    this.openTail = buf;
    this.classifyHead();
    return this;
  }

  preview(): StreamingBubble[] {
    if (!this.speakers.length) return [];
    if (this.jsonMode) {
      const raw = this.committedLines.join('\n') + (this.committedLines.length ? '\n' : '') + this.openTail;
      this.processedChars += raw.length; // 旧 JSON 兼容路径仍整段解析（罕见路径，保持口径可比）
      return extractStreamingBubbles(raw, this.speakers);
    }
    const dec = this.tailDecision();
    const out: Array<{ persona: RoomPersona; text: string; kind: 'text' | 'voice'; sources?: RoomMessageSource[] }> = [];
    const last = this.bubbles.length - 1;
    for (let i = 0; i <= last; i++) {
      const b = this.bubbles[i];
      if (i === last && this.openTail) {
        if (dec.kind === 'content') out.push({ persona: b.persona, text: [...b.lines, dec.text].join('\n').trim(), kind: b.kind, ...(b.sources.length ? { sources: b.sources } : {}) });
        else if (dec.kind === 'source') out.push({ persona: b.persona, text: b.lines.join('\n').trim(), kind: b.kind, sources: [...b.sources, dec.card] });
        else out.push({ persona: b.persona, text: b.lines.join('\n').trim(), kind: b.kind, ...(b.sources.length ? { sources: b.sources } : {}) });
      } else {
        out.push({ persona: b.persona, text: b.lines.join('\n').trim(), kind: b.kind, ...(b.sources.length ? { sources: b.sources } : {}) });
      }
    }
    if (!this.bubbles.length && this.openTail) {
      if (dec.kind === 'content' && dec.text.trim()) out.push({ persona: this.speakers[0], text: dec.text.trim(), kind: 'text' });
      else if (dec.kind === 'source') out.push({ persona: this.speakers[0], text: '', kind: 'text', sources: [dec.card] });
    }
    return out
      .filter((b) => Boolean(b.text || b.sources?.length))
      .slice(0, 6)
      .map((b, idx, arr) => ({
        personaId: b.persona.id,
        senderName: b.persona.name,
        text: b.text,
        kind: b.kind,
        done: idx < arr.length - 1,
        ...(b.sources?.length ? { sources: b.sources } : {}),
      }));
  }

  /** 未闭合尾行的只读判定：与 commitLine 的行规则一一对应，但不改动任何已提交状态 */
  private tailDecision(): { kind: 'content'; text: string } | { kind: 'source'; card: RoomMessageSource } | { kind: 'speaker' } | { kind: 'drop' } {
    if (!this.openTail) return { kind: 'drop' };
    this.processedChars += this.openTail.length;
    const tail = this.tailThinkFiltered();
    const trim = tail.trim();
    if (!tail) return { kind: 'drop' };
    if (!this.inCodeFence) {
      if (/^\[react\s*[:：]\s*[^\]]+\]$/i.test(trim)) return { kind: 'drop' };
      const srcM = /^\[source\s*[:：]\s*([^|\]]+)\|\s*(https?:\/\/[^\s\]]+)\s*\]$/i.exec(trim);
      if (srcM) return { kind: 'source', card: { title: clipText(srcM[1].trim(), 120), url: srcM[2].trim(), site: extractHost(srcM[2].trim()) } };
      const spkM = /^\[([^\]|]{1,24})(?:\s*\|\s*(voice|text))?\]$/i.exec(trim);
      if (spkM) {
        const clean = spkM[1].trim();
        const matched = this.speakers.find((p) => p.name === clean || p.id === clean) || this.speakers.find((p) => clean.includes(p.name));
        if (matched) return { kind: 'speaker' };
      }
    }
    if (!this.inCodeFence && /^\[(?:react|source|[^\]]{0,12})$/i.test(trim) && !trim.endsWith(']')) return { kind: 'drop' };
    return { kind: 'content', text: tail };
  }

  /** 尾行内的思考标签按 stripThinkTags 同语义过滤（含跨已提交/尾行边界的开闭状态） */
  private tailThinkFiltered(): string {
    let tail = this.openTail;
    if (this.inThink) {
      const c = tail.search(/<\/think>/i);
      return c >= 0 ? tail.slice(c + '</think>'.length) : '';
    }
    for (;;) {
      const o = tail.search(/<think>/i);
      if (o < 0) return tail;
      const after = tail.slice(o + '<think>'.length);
      const c = after.search(/<\/think>/i);
      if (c >= 0) {
        tail = tail.slice(0, o) + after.slice(c + '</think>'.length);
        continue;
      }
      return tail.slice(0, o);
    }
  }

  private commitLine(line: string): void {
    // 思考标签过滤：与 stripThinkTags 的配对删除/开放截断语义一致，跨行携带状态
    let rest = line;
    while (rest) {
      if (this.inThink) {
        const c = rest.search(/<\/think>/i);
        if (c < 0) return;
        this.inThink = false;
        rest = rest.slice(c + '</think>'.length);
        continue;
      }
      const o = rest.search(/<think>/i);
      if (o >= 0) {
        const before = rest.slice(0, o);
        if (before) this.feedLine(before);
        this.inThink = true;
        rest = rest.slice(o + '<think>'.length);
        continue;
      }
      this.feedLine(rest);
      return;
    }
  }

  private feedLine(line: string): void {
    // 行留底改为无条件（review 修复）：首个大分片一次含完整行时，行会在 classifyHead
    // 定型 jsonPossible 之前被提交，条件留底会丢行、致 JSON 兼容路径重组残缺文档。
    // 标签路径只读 bubbles/状态机，不受多留底影响；内存随行数线性、终态由实例生命周期界定。
    this.committedLines.push(line);
    if (!this.jsonMode) {
      this.processedChars += line.length;
      this.handleTaggedLine(line);
    }
  }

  /** 开头形态判定：与 parseTaggedOutput 的 ```json 围栏 + '{"bubbles"' 整体判定对齐，未定型前不落结论 */
  private classifyHead(): void {
    if (this.jsonPossible !== undefined || this.inThink) return;
    // review 修复：首个大分片一次含完整行时，头几行已进 committedLines、openTail 只剩尾段甚至为空，
    // 只看尾段会漏判 ```json/{ 开头导致 jsonPossible 永不定型；须从已见文本的头部判起
    const s = this.headSeenText();
    let rest = s;
    // 围栏或 `json` 标记本身还没写完（含被部分剥掉的情形）：继续等，不提前定型
    if (/^\s*`{0,2}(?:```j(?:s(?:o(?:n)?)?)?)?\s*$/i.test(s)) return;
    const m = /^\s*```(?:json)?\s*/i.exec(rest);
    if (m) rest = rest.slice(m[0].length);
    else rest = rest.replace(/^\s+/, '');
    if (!rest) return;
    this.jsonPossible = rest.startsWith('{');
    // 大段一次喂入时 32 字符滑窗可能错过开头键位：定型瞬间对已见文本补一次完整扫描
    if (this.jsonPossible && !this.jsonMode && /"bubbles"\s*:/.test(s)) this.jsonMode = true;
  }

  /** 已见文本的头部（已提交行 + 尾行），供 classifyHead 判定开头形态；思考标签在行提交时已剥离 */
  private headSeenText(): string {
    const head = this.committedLines.slice(0, 2).join('\n') + (this.committedLines.length ? '\n' : '');
    return head + this.openTail;
  }

  /** 与 parseTaggedOutput 行循环逐行为等价的已提交行处理（streaming 半截控制行过滤同源） */
  private handleTaggedLine(line: string): void {
    const fallback = this.speakers[0];
    if (!fallback) return;
    const trim = line.trim();
    if (trim.startsWith('```')) this.inCodeFence = !this.inCodeFence;
    if (!this.inCodeFence) {
      const reactM = /^\[react\s*[:：]\s*([^\]]+)\]$/i.exec(trim);
      if (reactM) {
        return; // 表情反应由终态 parseTaggedOutput 权威解析；预览不消费
      }
      const srcM = /^\[source\s*[:：]\s*([^|\]]+)\|\s*(https?:\/\/[^\s\]]+)\s*\]$/i.exec(trim);
      if (srcM) {
        const cur = this.bubbles[this.bubbles.length - 1];
        const card: RoomMessageSource = { title: clipText(srcM[1].trim(), 120), url: srcM[2].trim(), site: extractHost(srcM[2].trim()) };
        if (cur) cur.sources.push(card);
        else this.bubbles.push({ persona: fallback, lines: [], kind: 'text', sources: [card] });
        return;
      }
      const spkM = /^\[([^\]|]{1,24})(?:\s*\|\s*(voice|text))?\]$/i.exec(trim);
      if (spkM) {
        const clean = spkM[1].trim();
        const matched = this.speakers.find((p) => p.name === clean || p.id === clean) || this.speakers.find((p) => clean.includes(p.name));
        if (matched) {
          this.bubbles.push({ persona: matched, lines: [], kind: spkM[2]?.toLowerCase() === 'voice' ? 'voice' : 'text', sources: [] });
          return;
        }
      }
    }
    if (!this.inCodeFence && /^\[(?:react|source|[^\]]{0,12})$/i.test(trim) && !trim.endsWith(']')) return;
    if (!this.bubbles.length) {
      if (!trim) return;
      this.bubbles.push({ persona: fallback, lines: [line], kind: 'text', sources: [] });
    } else {
      this.bubbles[this.bubbles.length - 1].lines.push(line);
    }
  }
}

/** 统一实时流式气泡入口：优先走零转义原生标签流，自动兼容旧 JSON 流 */
export function parseTaggedStream(raw: string, speakers: RoomPersona[]): StreamingBubble[] {
  return new TaggedStreamPreviewer(speakers).append(raw).preview();
}

/** 从未闭合的 JSON 字符串字段中增量解码正文（支持 \n / \" / \\ / \uXXXX） */
function decodePartialJsonString(src: string, startIdx: number): { value: string; endIdx: number; closed: boolean } {
  let out = '';
  let i = startIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') {
      return { value: out, endIdx: i + 1, closed: true };
    }
    if (ch === '\\') {
      if (i + 1 >= src.length) break;
      const nx = src[i + 1];
      if (nx === 'n') { out += '\n'; i += 2; continue; }
      if (nx === 'r') { i += 2; continue; }
      if (nx === 't') { out += '\t'; i += 2; continue; }
      if (nx === '"' || nx === '\\' || nx === '/') { out += nx; i += 2; continue; }
      if (nx === 'u' && i + 5 < src.length) {
        const code = parseInt(src.slice(i + 2, i + 6), 16);
        if (Number.isFinite(code)) { out += String.fromCharCode(code); i += 6; continue; }
      }
      out += nx;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { value: out, endIdx: i, closed: false };
}

/**
 * 实时流式气泡提取器：在模型边吐 `{"bubbles":[...]}` JSON 时立刻按字抽出正在生成的气泡，
 * 让用户 0.5 秒就能看到对方开始蹦字，而不是干等整包完成。
 */
export function extractStreamingBubbles(raw: string, speakers: RoomPersona[]): StreamingBubble[] {
  const fallback = speakers[0];
  if (!fallback) return [];
  const cleaned = stripThinkTags(raw)
    .replace(/^```(?:json)?\s*/i, '')
    .trim();
  if (!cleaned) return [];

  // 若模型直接输出纯文本（没走 JSON），立即按空行拆成流式气泡
  if (!cleaned.startsWith('{') && !/"bubbles"\s*:/.test(cleaned)) {
    const parts = cleaned.split(/\n{2,}/).filter((x) => x.trim());
    return parts.slice(0, 4).map((p, idx) => {
      const sp = speakers[idx % speakers.length] || fallback;
      return {
        personaId: sp.id,
        senderName: sp.name,
        text: p.trim(),
        kind: 'text',
        done: idx < parts.length - 1,
      };
    });
  }

  const bubblesKey = /"bubbles"\s*:\s*\[/i.exec(cleaned);
  if (!bubblesKey) return [];
  const arrSlice = cleaned.slice(bubblesKey.index + bubblesKey[0].length);
  const out: StreamingBubble[] = [];

  // 逐个匹配数组里的对象（允许最后一个对象未闭合）
  let pos = 0;
  while (pos < arrSlice.length && out.length < 5) {
    const objStart = arrSlice.indexOf('{', pos);
    if (objStart < 0) break;
    // 找对应的对象结尾或文本末尾
    let depth = 0;
    let inStr = false;
    let esc = false;
    let objEnd = arrSlice.length;
    let closed = false;
    for (let i = objStart; i < arrSlice.length; i++) {
      const ch = arrSlice[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          objEnd = i + 1;
          closed = true;
          break;
        }
      }
    }
    const chunk = arrSlice.slice(objStart, objEnd);
    const pidM = /"personaId"\s*:\s*"([^"]+)"/.exec(chunk);
    const spkM = /"speaker"\s*:\s*"([^"]+)"/.exec(chunk);
    const kindM = /"kind"\s*:\s*"(voice|text)"/.exec(chunk);
    const textKeyM = /"text"\s*:\s*"/.exec(chunk);
    if (textKeyM) {
      const dec = decodePartialJsonString(chunk, textKeyM.index + textKeyM[0].length);
      if (dec.value.trim()) {
        const persona =
          (pidM && speakers.find((p) => p.id === pidM[1])) ||
          (spkM && speakers.find((p) => p.name === spkM[1])) ||
          speakers[out.length % speakers.length] ||
          fallback;
        out.push({
          personaId: persona.id,
          senderName: persona.name,
          text: dec.value,
          kind: kindM?.[1] === 'voice' ? 'voice' : 'text',
          done: closed && dec.closed,
        });
      }
    }
    if (!closed) break;
    pos = objEnd;
  }

  return out;
}

export function parseScriptOutput(
  raw: string,
  speakers: RoomPersona[],
  itemCount = 0,
  opts: { maxBubbleChars?: number } = {},
): ParsedScriptOutput {
  const maxChars = opts.maxBubbleChars ?? 420;
  const fallbackSpeaker = speakers[0];
  const cleaned = stripThinkTags(raw);
  const obj = extractJsonObject(cleaned);

  const parseBubblesFromArr = (arr: unknown[]): ParsedBubbleItem[] => {
    const out: ParsedBubbleItem[] = [];
    for (const b of arr.slice(0, 6)) {
      if (typeof b === 'string' && b.trim()) {
        const persona = speakers[out.length % speakers.length] || fallbackSpeaker;
        out.push({ persona, text: clipText(b.trim(), maxChars), kind: 'text' });
        continue;
      }
      if (!b || typeof b !== 'object') continue;
      const rec = b as Record<string, unknown>;
      const rawText = rec.text ?? rec.content ?? rec.message ?? rec.reply;
      const text = typeof rawText === 'string' ? rawText.trim() : '';
      if (!text) continue;
      const pid = typeof rec.personaId === 'string' ? rec.personaId.trim() : '';
      const pname = typeof rec.speaker === 'string' ? rec.speaker.trim() : typeof rec.name === 'string' ? rec.name.trim() : '';
      const persona =
        speakers.find((p) => p.id === pid) ||
        speakers.find((p) => p.name === pname) ||
        speakers[out.length % speakers.length] ||
        fallbackSpeaker;
      const kind: 'text' | 'voice' = rec.kind === 'voice' ? 'voice' : 'text';
      out.push({ persona, text: clipText(text, maxChars), kind });
    }
    return out;
  };

  if (obj) {
    let bubbles = Array.isArray(obj.bubbles) ? parseBubblesFromArr(obj.bubbles) : [];
    // 容错：部分模型返回 {"reply":"..."} / {"text":"..."} / {"messages":[...]} 而没用 bubbles 键
    if (!bubbles.length && Array.isArray(obj.messages)) {
      bubbles = parseBubblesFromArr(obj.messages);
    }
    if (!bubbles.length) {
      const single = obj.reply ?? obj.text ?? obj.message ?? obj.content;
      if (typeof single === 'string' && single.trim()) {
        bubbles = [{ persona: fallbackSpeaker, text: clipText(single.trim(), maxChars), kind: 'text' }];
      }
    }
    const score = Math.max(0, Math.min(100, Math.round(Number(obj.score ?? (bubbles.length ? 78 : 0)))));
    const worthRaw = obj.worthTalking;
    const worthTalking = typeof worthRaw === 'boolean' ? worthRaw : bubbles.length > 0;
    const selectedIndex =
      itemCount > 0 ? Math.max(0, Math.min(itemCount - 1, Math.round(Number(obj.selectedIndex ?? 0)))) : 0;
    const rawEmoji = typeof obj.reactEmoji === 'string' ? obj.reactEmoji.trim() : '';
    const reactEmoji = ALLOWED_REACT_EMOJIS.has(rawEmoji) ? rawEmoji : undefined;
    return {
      worthTalking,
      score,
      selectedIndex,
      reason: typeof obj.reason === 'string' ? obj.reason.trim() : '',
      needDeepRead: Boolean(obj.needDeepRead),
      reactEmoji,
      bubbles,
      parsedOk: true,
    };
  }

  // 容错恢复：从半截 JSON 捞出已完整的气泡（含最后一个未闭合气泡）
  if (/"bubbles"\s*:/i.test(cleaned)) {
    const live = extractStreamingBubbles(cleaned, speakers);
    if (live.length) {
      const scoreM = /"score"\s*:\s*(\d{1,3})/.exec(cleaned);
      const idxM = /"selectedIndex"\s*:\s*(\d{1,2})/.exec(cleaned);
      return {
        worthTalking: true,
        score: scoreM ? Math.min(100, Number(scoreM[1])) : 72,
        selectedIndex: itemCount > 0 && idxM ? Math.min(itemCount - 1, Number(idxM[1])) : 0,
        reason: '从截断 JSON 恢复气泡',
        needDeepRead: false,
        bubbles: live.map((x) => ({
          persona: speakers.find((p) => p.id === x.personaId) || fallbackSpeaker,
          text: clipText(x.text.trim(), maxChars),
          kind: x.kind,
        })),
        parsedOk: true,
      };
    }
  }

  // 纯文本容错（非结构化直接按空行拆成短气泡，但避免把报错/纯符号当聊天气泡）
  const plain = cleaned.replace(/```[\s\S]*?```/g, '').trim();
  if (plain && !plain.startsWith('{') && plain.length >= 2) {
    const parts = plain
      .split(/\n{2,}/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 3);
    return {
      worthTalking: true,
      score: 70,
      selectedIndex: 0,
      reason: '纯文本兜底解析',
      needDeepRead: false,
      bubbles: parts.map((text, idx) => ({
        persona: speakers[idx % speakers.length] || fallbackSpeaker,
        text: clipText(text, 360),
        kind: 'text',
      })),
      parsedOk: false,
    };
  }

  return {
    worthTalking: false,
    score: 0,
    selectedIndex: 0,
    reason: cleaned ? `模型输出无法解析（${clipText(cleaned, 40)}）` : '模型返回空文本',
    needDeepRead: false,
    bubbles: [],
    parsedOk: false,
  };
}

function estimateVoiceSec(text: string): number {
  return Math.max(2, Math.min(30, Math.round(text.length / 4.2)));
}

async function fetchDeepSnippet(relay: RelayFn, url: string, trusted: string[], signal?: AbortSignal): Promise<string> {
  try {
    const safeUrl = assertSafeHttpUrl(url, trusted);
    const res = await relay({
      url: safeUrl,
      method: 'GET',
      headers: { Accept: 'text/html,text/plain;q=0.9,*/*;q=0.5' },
      timeoutMs: 10_000,
      signal,
    });
    if (!res.ok) return '';
    return clipText(htmlToText(await res.text(), 2_000), 1_800);
  } catch {
    return '';
  }
}

// ---------- 主管线：Single-Pass（网上新鲜事轨 / 日常烟火气轨） ----------

export async function runProactivePulse(deps: ProactiveEngineDeps, opts: PulseRunOptions = {}): Promise<PulseRunResult> {
  const startedAt = Date.now();
  const now = opts.now ?? startedAt;
  const trigger: PulseRunLog['trigger'] = opts.trigger ?? (opts.force ? 'manual' : 'foreground');
  const rand = opts.random ?? Math.random;
  const bundle = await loadChatRoomBundle(deps.kv, now);
  const targetRoom =
    (opts.roomId ? bundle.rooms.find((r) => r.id === opts.roomId) : null) ||
    bundle.rooms.find((r) => r.proactiveEnabled) ||
    bundle.rooms[0];

  if (!targetRoom) {
    return { status: 'skipped', mode: 'news', messages: [], note: '没有可用的聊天室' };
  }

  const recentMsgs = await loadRoomMessages(deps.kv, targetRoom.id);
  const gate = evaluateProactiveGate(bundle, targetRoom, recentMsgs, now, { force: opts.force });
  if (!gate.allowed) {
    const note = gate.reason || '本轮跳过';
    await savePulseMeta(deps.kv, { lastPulseAt: now, lastPulseStatus: 'skipped', lastPulseNote: note }, now);
    await appendPulseRunLog(deps.kv, {
      at: now,
      trigger,
      mode: 'news',
      status: 'skipped',
      roomId: targetRoom.id,
      durationMs: Date.now() - startedAt,
      sourceStats: [],
      unseenCount: 0,
      note,
    });
    return { status: 'skipped', mode: 'news', roomId: targetRoom.id, messages: [], note };
  }

  // 决定本轮走「日常烟火气轨」还是「网上新鲜事轨」
  const requestedMode = opts.mode ?? 'auto';
  const lastWasNews = recentMsgs.slice(-4).some((m) => m.origin === 'news');
  const pickDaily =
    requestedMode === 'daily' ||
    (requestedMode === 'auto' &&
      !opts.topicHint &&
      bundle.schedule.dailyBanterEnabled &&
      (trigger === 'ambient' || (lastWasNews ? rand() < 0.42 : rand() < 0.25)));

  const city = deps.getCity?.().trim() || '';
  const assembledMem = deps.getMemorySummary?.(opts.topicHint || targetRoom.name)?.trim() || '';
  const memories = deps.getMemorySummary ? (assembledMem ? [assembledMem] : []) : deps.getMemory().slice(-12).reverse();
  const recentSnippet = recentMsgs
    .slice(-8)
    .map((m) => `${m.senderName}: ${clipText(m.text, 80)}`)
    .join('\n');

  let tokensUsed = 0;
  const trackUsage = (u: Usage, modelId?: string) => {
    tokensUsed += u.totalTokens || (u.promptTokens || 0) + (u.completionTokens || 0);
    deps.onUsage?.(u, modelId);
  };

  // === 分支 A：日常烟火气轨（无需死等新闻，真实好友闲扯/饭点/天气/翻旧账/热梗） ===
  if (pickDaily) {
    const vibe = describeTimeSlotVibe(now);
    const weather = (await deps.getWeatherNote?.().catch(() => '')) || '';
    const speakers = selectRoomSpeakers(targetRoom, bundle.personas, `${vibe.slot} ${vibe.moodHint}`, {
      maxSpeakers: targetRoom.mode === 'group' ? (targetRoom.vibeLevel === 'lively' ? 3 : 2) : 1,
    });
    deps.onProgress?.(`${speakers[0]?.name || '群友'}冒泡中…`);

    const speakerDesc = speakers
      .map((p) => `- personaId="${p.id}", 昵称="${p.name}"${p.catchphrase ? `, 口头禅="${p.catchphrase}"` : ''}, 人设：${p.persona}`)
      .join('\n');

    const bubbleRange = targetRoom.mode === 'group' ? (targetRoom.vibeLevel === 'lively' ? '3~4' : '2~3') : '1~2';
    const system = `你在微信聊天室「${targetRoom.name}」（${targetRoom.mode === 'group' ? '好友群' : '熟人私聊'}）里自然冒泡闲聊。
房间风格：${targetRoom.styleGuide}
参与角色（只用列表里的角色）：
${speakerDesc}

${ANTI_AI_SPEECH_RULES}

只输出严格 JSON：
{"worthTalking":true,"score":80,"reason":"一句话主题","bubbles":[{"personaId":"...","text":"...","kind":"text"}]}
要求：生成 ${bubbleRange} 条自然短句（可由不同群友接话互怼或顺嘴提起当前时段/天气/翻旧账/趣味小问题），像微信群突然热闹起来一样。`;

    const user = `当前时间：${new Date(now).toLocaleString('zh-CN')}（${vibe.slot}）
氛围方向：${vibe.moodHint}
${city ? `用户所在城市：${city}\n` : ''}${weather ? `当地天气：${weather}\n` : ''}用户长期记忆：${memories.length ? memories.join('；') : '暂无'}
群里最近聊天（避免重复说过的话，可顺势翻点有意思的旧账）：
${recentSnippet || '（群里刚建好，热热场）'}`;

    let raw = '';
    try {
      raw = await deps.llm({
        purpose: 'pulse',
        modelRef: bundle.schedule.chatModelRef ?? speakers[0]?.modelRef ?? null,
        system,
        user,
        maxTokens: 2048,
        signal: opts.signal,
        onUsage: trackUsage,
      });
    } catch (e) {
      const note = `日常热场失败：${e instanceof Error ? e.message : String(e)}`;
      await savePulseMeta(deps.kv, { lastPulseAt: now, lastPulseStatus: 'error', lastPulseNote: note }, now);
      await appendPulseRunLog(deps.kv, {
        at: now,
        trigger,
        mode: 'daily',
        status: 'error',
        roomId: targetRoom.id,
        durationMs: Date.now() - startedAt,
        sourceStats: [],
        unseenCount: 0,
        note,
        tokensUsed,
      });
      return { status: 'error', mode: 'daily', roomId: targetRoom.id, messages: [], note };
    }

    const parsed = parseScriptOutput(raw, speakers, 0);
    if (!parsed.bubbles.length) {
      const note = `本轮未冒泡：${parsed.reason}`;
      await savePulseMeta(deps.kv, { lastPulseAt: now, lastPulseStatus: 'silent', lastPulseNote: note }, now);
      await appendPulseRunLog(deps.kv, {
        at: now,
        trigger,
        mode: 'daily',
        status: 'silent',
        roomId: targetRoom.id,
        durationMs: Date.now() - startedAt,
        sourceStats: [],
        unseenCount: 0,
        note,
        tokensUsed,
      });
      return { status: 'silent', mode: 'daily', roomId: targetRoom.id, messages: [], note };
    }

    const burstId = makeChatroomId('burst', now);
    const created: RoomMessage[] = parsed.bubbles.map((b, idx) => ({
      id: makeChatroomId('rm', now + idx),
      roomId: targetRoom.id,
      senderId: b.persona.id,
      senderName: b.persona.name,
      burstId,
      kind: b.kind,
      ...(b.kind === 'voice' ? { voiceDurationSec: estimateVoiceSec(b.text) } : {}),
      text: b.text,
      at: now + idx * 1100,
      proactive: true,
      origin: trigger === 'ambient' ? 'ambient' : 'daily',
      triggerReason: parsed.reason || vibe.slot,
    }));

    const delivered = opts.deliverBubbles
      ? await opts.deliverBubbles(targetRoom, created)
      : (await appendRoomMessages(deps.kv, targetRoom.id, created, { markUnread: true, markProactiveAt: now }), created);

    const today = todayDateStr(now);
    const prevGlobal = bundle.pulseMeta.todayDate === today ? bundle.pulseMeta.todayGlobalCount : 0;
    const prevTokens = bundle.pulseMeta.todayDate === today ? (bundle.pulseMeta.todayTokens || 0) : 0;
    const prevByRoom = bundle.pulseMeta.todayDate === today ? { ...bundle.pulseMeta.todayByRoom } : {};
    prevByRoom[targetRoom.id] = (prevByRoom[targetRoom.id] ?? 0) + 1;
    const note = `日常热场（${vibe.slot}，${delivered.length} 条）`;

    await savePulseMeta(
      deps.kv,
      {
        lastPulseAt: now,
        lastPulseStatus: 'spoken',
        lastPulseNote: note,
        todayDate: today,
        todayGlobalCount: prevGlobal + 1,
        todayTokens: prevTokens + tokensUsed,
        todayByRoom: prevByRoom,
      },
      now,
    );
    await appendPulseRunLog(deps.kv, {
      at: now,
      trigger,
      mode: 'daily',
      status: 'spoken',
      roomId: targetRoom.id,
      durationMs: Date.now() - startedAt,
      sourceStats: [],
      unseenCount: 0,
      pickedTitle: parsed.reason || vibe.slot,
      note,
      tokensUsed,
    });
    await deps.onSpoken?.(targetRoom, delivered);
    return { status: 'spoken', mode: 'daily', roomId: targetRoom.id, messages: delivered, note };
  }

  // === 分支 0：Agentic Scout 自主深度调研代理（全量工具链自主多步采集 + 核实 + 原生流式上群） ===
  if (requestedMode === 'deep_scout') {
    const speakers = selectRoomSpeakers(targetRoom, bundle.personas, opts.topicHint || bundle.topics.map((t) => t.title).join(' '), {
      maxSpeakers: targetRoom.mode === 'group' ? (targetRoom.vibeLevel === 'lively' ? 3 : 2) : 1,
    });
    const speakerDesc = speakers
      .map((p) => `- 昵称="${p.name}"${p.catchphrase ? `, 口头禅="${p.catchphrase}"` : ''}, 人设：${p.persona}`)
      .join('\n');
    const seen = await loadSeenCache(deps.kv, now);
    const seenHints = seen.slice(-15).map((x) => x.titleFp.slice(0, 24)).join('、');

    const scoutSystem = `你是手机微信聊天室「${targetRoom.name}」（${targetRoom.mode === 'group' ? '好友群' : '熟人私聊'}）的自主情报调研代理与群友。
房间风格：${targetRoom.styleGuide}
参与角色：
${speakerDesc}

【你的自主信息收集工作流（最大自由度）】：
1. 先调用 hot_radar（扫全网 10 路实时榜单）或 web_search 找今天最新、最有聊点的内容；
2. 挑出 1~2 条最契合用户关注方向和所在城市的线索，用 web_fetch_batch 并发精读原文核实核心事实（遇 JS 动态页用 browser_open(background:true) 离屏读取）；
3. 如涉及同城周末去处/天气/出行，顺手调 map_search 或 map_weather 补上真信息；如需直观对比或配图，可直接调 render_html / draw 甩进群里；
4. 查实后直接用以下轻量群聊格式输出 2~4 条自然微对话（零 JSON 转义）：
[角色名]
口语短句或扎实干货
[source: 文章标题 | https://原文完整链接]
[另一角色名]
自然接茬或吐槽

${ANTI_AI_SPEECH_RULES}`;

    const scoutUser = `当前时间：${new Date(now).toLocaleString('zh-CN')}
${city ? `用户所在城市：${city}\n` : ''}用户长期记忆：${memories.length ? memories.join('；') : '暂无'}
关注方向：${opts.topicHint ? `本次重点深挖「${opts.topicHint}」` : bundle.topics.filter((t) => t.enabled).map((t) => `${t.title}(${t.note})`).join('；') || '全网新鲜事'}
最近已聊过（不要重复）：${seenHints || '无'}
请自主收集、核实后，在群里把最有价值的一条新鲜事自然聊开。`;

    let accText = '';
    let accReasoning = '';
    const toolSteps: RoomProcessToolStep[] = [];
    const toolTraces: ToolTrace[] = [];
    // P2-3：实时预览改为增量状态机，不再每个分片重扫累计全文
    const previewer = new TaggedStreamPreviewer(speakers);
    const emitProc = (): void => {
      opts.onProcessUpdate?.({
        mode: 'deep',
        reasoning: accReasoning || undefined,
        tools: toolSteps.map((s) => ({ ...s })),
        durationMs: Date.now() - startedAt,
      });
    };

    deps.onProgress?.('自主调研代理启动：正在全网扫榜与深挖核实…');
    let raw = '';
    try {
      raw = await deps.llm({
        purpose: 'pulse',
        modelRef: bundle.schedule.chatModelRef ?? speakers[0]?.modelRef ?? null,
        system: scoutSystem,
        user: scoutUser,
        maxTokens: 4096,
        signal: opts.signal,
        allowTools: true,
        deep: true,
        onDelta: (d) => {
          accText += d;
          // 无实时订阅不做预览解析（P2-3：解析次数为零，而非只省回调）
          if (!opts.onLiveBubbles) return;
          const live = previewer.append(d).preview();
          if (live.length) opts.onLiveBubbles?.(live);
        },
        onReasoning: (r) => {
          accReasoning += r;
          emitProc();
        },
        onToolStep: (step) => {
          const idx = toolSteps.findIndex((s) => s.id === step.id);
          if (idx >= 0) toolSteps[idx] = { ...toolSteps[idx], ...step };
          else toolSteps.push({ ...step });
          if (step.status === 'running') {
            accText = '';
            previewer.reset();
            deps.onProgress?.(`正在${step.label}${step.summary ? `：${step.summary.slice(0, 18)}` : ''}…`);
          }
          emitProc();
        },
        onToolTrace: (tr) => {
          const idx = toolTraces.findIndex((x) => x.id === tr.id);
          if (idx >= 0) toolTraces[idx] = tr;
          else toolTraces.push(tr);
        },
        onUsage: trackUsage,
      });
    } catch (e) {
      const note = `深度调研失败：${e instanceof Error ? e.message : String(e)}`;
      await savePulseMeta(deps.kv, { lastPulseAt: now, lastPulseStatus: 'error', lastPulseNote: note }, now);
      await appendPulseRunLog(deps.kv, {
        at: now,
        trigger,
        mode: 'news',
        status: 'error',
        roomId: targetRoom.id,
        durationMs: Date.now() - startedAt,
        sourceStats: [],
        unseenCount: 0,
        note,
        tokensUsed,
      });
      return { status: 'error', mode: 'news', roomId: targetRoom.id, messages: [], note };
    }

    const parsedTagged = parseTaggedOutput(raw, speakers, false);
    if (!parsedTagged.bubbles.length) {
      const note = '深度调研未产出有效聊点';
      await savePulseMeta(deps.kv, { lastPulseAt: now, lastPulseStatus: 'silent', lastPulseNote: note }, now);
      return { status: 'silent', mode: 'news', roomId: targetRoom.id, messages: [], note };
    }

    const processTrace: RoomProcessTrace = {
      mode: 'deep',
      ...(accReasoning.trim() ? { reasoning: clipText(accReasoning.trim(), 6000) } : {}),
      tools: toolSteps,
      durationMs: Date.now() - startedAt,
    };
    const burstId = makeChatroomId('burst', now);
    const created: RoomMessage[] = parsedTagged.bubbles.map((b, idx) => ({
      id: makeChatroomId('rm', now + idx),
      roomId: targetRoom.id,
      senderId: b.persona.id,
      senderName: b.persona.name,
      burstId,
      kind: b.kind,
      ...(b.kind === 'voice' ? { voiceDurationSec: estimateVoiceSec(b.text) } : {}),
      ...(b.sources?.length ? { sources: b.sources } : {}),
      ...(idx === 0 ? { processTrace, ...(toolTraces.length ? { tools: toolTraces } : {}) } : {}),
      text: b.text,
      at: now + idx * 1000,
      proactive: true,
      origin: 'news',
      triggerReason: `自主深度调研（${toolSteps.length} 步核实）`,
    }));

    const delivered = opts.deliverBubbles && !opts.onLiveBubbles
      ? await opts.deliverBubbles(targetRoom, created)
      : (await appendRoomMessages(deps.kv, targetRoom.id, created, { markUnread: true, markProactiveAt: now }), created);

    const allSources = created.flatMap((m) => m.sources ?? []);
    if (allSources.length) {
      await recordSeenItems(deps.kv, allSources.map((s) => ({ url: s.url, title: s.title })), now);
    }

    const today = todayDateStr(now);
    const prevGlobal = bundle.pulseMeta.todayDate === today ? bundle.pulseMeta.todayGlobalCount : 0;
    const prevTokens = bundle.pulseMeta.todayDate === today ? (bundle.pulseMeta.todayTokens || 0) : 0;
    const prevByRoom = bundle.pulseMeta.todayDate === today ? { ...bundle.pulseMeta.todayByRoom } : {};
    prevByRoom[targetRoom.id] = (prevByRoom[targetRoom.id] ?? 0) + 1;
    const note = `深度调研完成（${toolSteps.length} 步查证，${delivered.length} 条）`;
    await savePulseMeta(
      deps.kv,
      {
        lastPulseAt: now,
        lastPulseStatus: 'spoken',
        lastPulseNote: note,
        todayDate: today,
        todayGlobalCount: prevGlobal + 1,
        todayTokens: prevTokens + tokensUsed,
        todayByRoom: prevByRoom,
      },
      now,
    );
    await appendPulseRunLog(deps.kv, {
      at: now,
      trigger,
      mode: 'news',
      status: 'spoken',
      roomId: targetRoom.id,
      durationMs: Date.now() - startedAt,
      sourceStats: toolSteps.map((s) => ({ title: s.label, ok: s.status === 'done', count: 1 })),
      unseenCount: allSources.length,
      pickedTitle: allSources[0]?.title || opts.topicHint || '自主深度调研',
      note,
      tokensUsed,
    });
    await deps.onSpoken?.(targetRoom, delivered);
    return { status: 'spoken', mode: 'news', roomId: targetRoom.id, messages: delivered, note };
  }

  // === 分支 B：网上新鲜事轨（Single-Pass 选材 + 群聊接力微对话） ===
  deps.onProgress?.('正在刷刷网上有什么新鲜事…');
  const { topics: pickedTopics, sources: pickedSources } = pickTopicsAndSources(bundle.topics, bundle.sources, {
    topicHint: opts.topicHint,
    city,
    now,
    random: rand,
  });

  if (!pickedSources.length) {
    const note = '还没有启用的话题或情报源';
    await savePulseMeta(deps.kv, { lastPulseAt: now, lastPulseStatus: 'silent', lastPulseNote: note }, now);
    return { status: 'silent', mode: 'news', roomId: targetRoom.id, messages: [], note };
  }

  const searchCfg = deps.getSearchConfig();
  const trusted = deps.getTrustedLocalHosts();
  const rawItems: DiscoveryItem[] = [];
  const sourceStats: PulseSourceStat[] = [];
  const sourceUpdates = new Map<string, { ok: boolean; hash?: string; err?: string }>();

  await Promise.all(
    pickedSources.map(async (src) => {
      try {
        const res = await fetchWatchSource(deps.relay, src, searchCfg, {
          trustedLocalHosts: trusted,
          maxItems: 6,
          signal: opts.signal,
          now: new Date(now),
          browserExtract: deps.browserExtract,
        });
        rawItems.push(...res.items);
        sourceStats.push({ title: src.title, ok: true, count: res.items.length });
        if (!src.id.startsWith('ephemeral_')) {
          sourceUpdates.set(src.id, { ok: true, hash: res.nextHash });
        }
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        sourceStats.push({ title: src.title, ok: false, count: 0, error: errMsg });
        if (!src.id.startsWith('ephemeral_')) {
          sourceUpdates.set(src.id, { ok: false, err: errMsg });
        }
      }
    }),
  );

  // 若抽中源拉回条目偏少（< 4 条）且未限定冷门词，自动用全网热榜雷达补鲜
  if (rawItems.length < 4 && !opts.topicHint) {
    try {
      const radar = await fetchHotRadar(deps.relay, { category: 'all', perSource: 2, maxTotal: 8, timeoutMs: 8_000, signal: opts.signal });
      for (const it of radar.items) {
        rawItems.push({
          id: it.id,
          title: it.title,
          url: it.url,
          snippet: it.snippet,
          site: extractHost(it.url) || it.source,
          publishedAt: it.publishedAt,
          sourceId: `radar_${it.category}`,
          sourceTitle: it.source,
          topicIds: it.category === 'policy' ? ['topic_policy'] : ['topic_fun'],
        });
      }
      if (radar.items.length) {
        sourceStats.push({ title: '全网热榜雷达补鲜', ok: true, count: radar.items.length });
      }
    } catch {
      /* 忽略补鲜失败 */
    }
  }

  // 更新源健康状态（连续失败 >= 4 次且允许自演化且未锁定时自动停用）
  if (sourceUpdates.size > 0) {
    const autoDisabled: string[] = [];
    await mutateChatroomEntity<WatchSource[]>(
      deps.kv,
      'sources',
      'ai_auto',
      '更新情报源巡检状态',
      (cur) => {
        const next = cur.map((src) => {
          const upd = sourceUpdates.get(src.id);
          if (!upd) return src;
          if (upd.ok) {
            return {
              ...src,
              failCount: 0,
              lastError: undefined,
              ...(upd.hash ? { lastHash: upd.hash } : {}),
              lastCheckedAt: now,
            };
          }
          const fails = (src.failCount || 0) + 1;
          const shouldDisable = bundle.schedule.allowAutoEvolve && !src.locked && fails >= 4;
          if (shouldDisable) autoDisabled.push(src.title);
          return {
            ...src,
            failCount: fails,
            lastError: upd.err,
            enabled: shouldDisable ? false : src.enabled,
            lastCheckedAt: now,
          };
        });
        return {
          next,
          summary: autoDisabled.length ? `连续失败停用源：${autoDisabled.join('、')}` : '更新情报源巡检状态',
        };
      },
      now,
    );
  }

  const seen = await loadSeenCache(deps.kv, now);
  const unseen = filterUnseenDiscovery(rawItems, seen);
  const candidates = rankDiscoveryCandidates(unseen, bundle.topics, city, 8);
  if (!candidates.length) {
    // 仅在 mode='auto' 且手动点击且无新网文时，无缝回退日常烟火气；显式要求 mode='news' 时保持诚实静默
    if (opts.force && requestedMode === 'auto' && bundle.schedule.dailyBanterEnabled && !opts.topicHint) {
      return runProactivePulse(deps, { ...opts, mode: 'daily' });
    }
    const note = rawItems.length ? `抓到 ${rawItems.length} 条，均已聊过或被去噪过滤，本轮不打扰` : '本轮未抓到新内容';
    await savePulseMeta(deps.kv, { lastPulseAt: now, lastPulseStatus: 'silent', lastPulseNote: note }, now);
    await appendPulseRunLog(deps.kv, {
      at: now,
      trigger,
      mode: 'news',
      status: 'silent',
      roomId: targetRoom.id,
      durationMs: Date.now() - startedAt,
      sourceStats,
      unseenCount: 0,
      note,
    });
    return { status: 'silent', mode: 'news', roomId: targetRoom.id, messages: [], note };
  }

  const speakers = selectRoomSpeakers(
    targetRoom,
    bundle.personas,
    candidates.map((c) => `${c.title} ${c.snippet}`).join(' '),
    { maxSpeakers: targetRoom.mode === 'group' ? (targetRoom.vibeLevel === 'lively' ? 3 : 2) : 1 },
  );

  deps.onProgress?.(`${speakers[0]?.name || '群友'}刷到了 ${candidates.length} 条，挑一条聊…`);
  const speakerDesc = speakers
    .map((p) => `- personaId="${p.id}", 昵称="${p.name}"${p.catchphrase ? `, 口头禅="${p.catchphrase}"` : ''}, 人设：${p.persona}`)
    .join('\n');
  const candText = candidates
    .map((c, idx) => `[${idx}] 《${c.title}》 (${c.site}${c.publishedAt ? ` / ${c.publishedAt}` : ''})\n摘要：${c.snippet || '无'}`)
    .join('\n\n');

  const bubbleRange = targetRoom.mode === 'group' ? (targetRoom.vibeLevel === 'lively' ? '3~4' : '2~3') : '2~3';
  const singlePassSystem = `你是手机微信聊天室「${targetRoom.name}」（${targetRoom.mode === 'group' ? '好友群' : '熟人私聊'}）的群聊导演与角色。
房间风格：${targetRoom.styleGuide}
本轮参与角色（严禁编造列表之外的角色）：
${speakerDesc}

${ANTI_AI_SPEECH_RULES}

你的任务是一次性完成「挑最有聊点的新鲜事 + 直接写好 ${bubbleRange} 条群聊微对话」：
只输出严格 JSON：
{"worthTalking":true/false,"score":0-100,"selectedIndex":0,"needDeepRead":false,"reason":"一句话选材理由","bubbles":[{"personaId":"...","text":"...","kind":"text"}]}
说明：
- 挑真正有料（实用民生/社保新规、离谱好玩热梗、有趣新玩意）的 1 条，score>=60 才聊；全是陈年旧闻或水文则 worthTalking=false, bubbles=[]；
- 群聊里让最懂该话题的角色先甩出来，另外 1~2 位群友自然接茬吐槽/补充/拉用户入局，像真群聊刚好聊嗨了；
- 必须严格基于给定标题与摘要事实，绝不编造具体数字或细则。`;

  const singlePassUser = `当前时间：${new Date(now).toLocaleString('zh-CN')}
${city ? `用户所在城市：${city}\n` : ''}用户长期记忆：${memories.length ? memories.join('；') : '暂无'}
关注方向：${pickedTopics.map((t) => t.title).join('、') || '自由逛网'}
群里最近聊天：
${recentSnippet || '（暂无）'}

今日候选线索（共 ${candidates.length} 条）：
${candText}`;

  let raw = '';
  try {
    raw = await deps.llm({
      purpose: 'pulse',
      modelRef: bundle.schedule.chatModelRef ?? bundle.schedule.scoutModelRef ?? speakers[0]?.modelRef ?? null,
      system: singlePassSystem,
      user: singlePassUser,
      maxTokens: 2048,
      signal: opts.signal,
      onUsage: trackUsage,
    });
  } catch (e) {
    const note = `逛网生成失败：${e instanceof Error ? e.message : String(e)}`;
    await savePulseMeta(deps.kv, { lastPulseAt: now, lastPulseStatus: 'error', lastPulseNote: note }, now);
    await appendPulseRunLog(deps.kv, {
      at: now,
      trigger,
      mode: 'news',
      status: 'error',
      roomId: targetRoom.id,
      durationMs: Date.now() - startedAt,
      sourceStats,
      unseenCount: candidates.length,
      note,
      tokensUsed,
    });
    return { status: 'error', mode: 'news', roomId: targetRoom.id, messages: [], note };
  }

  let parsed = parseScriptOutput(raw, speakers, candidates.length);
  const threshold = opts.force ? Math.min(45, bundle.schedule.minScore) : bundle.schedule.minScore;

  // 若模型要求精读原文且正文可读，补一次简短精读润色
  let chosen = candidates[parsed.selectedIndex] || candidates[0];
  let deepBody = '';
  if (parsed.worthTalking && parsed.needDeepRead && chosen.url) {
    deps.onProgress?.(`正在细看《${clipText(chosen.title, 18)}》原文…`);
    deepBody = await fetchDeepSnippet(deps.relay, chosen.url, trusted, opts.signal);
    if (deepBody) {
      try {
        const refinedRaw = await deps.llm({
          purpose: 'pulse',
          modelRef: bundle.schedule.chatModelRef ?? speakers[0]?.modelRef ?? null,
          system: singlePassSystem,
          user: `基于刚才选中的《${chosen.title}》补充原文，重新生成更准确有料的 ${bubbleRange} 条群聊微对话：\n原文节选：\n${deepBody}`,
          maxTokens: 2048,
          signal: opts.signal,
          onUsage: trackUsage,
        });
        const refined = parseScriptOutput(refinedRaw, speakers, candidates.length);
        if (refined.bubbles.length) parsed = { ...refined, selectedIndex: parsed.selectedIndex, score: Math.max(parsed.score, refined.score) };
      } catch {
        /* 保留首轮已生成的气泡 */
      }
    }
  }

  if (!parsed.worthTalking || parsed.score < threshold || !parsed.bubbles.length) {
    // 手动触发但模型仍没吐出气泡：给一条自然保底开场（绝不把技术报错甩用户脸上）
    if (opts.force && candidates.length > 0 && !parsed.bubbles.length) {
      chosen = candidates[0];
      parsed = {
        worthTalking: true,
        score: 65,
        selectedIndex: 0,
        reason: '手动逛网保底分享',
        needDeepRead: false,
        parsedOk: true,
        bubbles: [
          { persona: speakers[0], text: `刚刷到这个：《${clipText(chosen.title, 42)}》`, kind: 'text' },
          ...(speakers[1] ? [{ persona: speakers[1], text: '点开看了一眼还挺有意思，你觉得咋样', kind: 'text' as const }] : []),
        ],
      };
    } else {
      const note = `聊点分 ${parsed.score}（门槛 ${threshold}），本轮静默：${parsed.reason || '暂无够有意思的新鲜事'}`;
      await savePulseMeta(deps.kv, { lastPulseAt: now, lastPulseStatus: 'silent', lastPulseNote: note }, now);
      await appendPulseRunLog(deps.kv, {
        at: now,
        trigger,
        mode: 'news',
        status: 'silent',
        roomId: targetRoom.id,
        durationMs: Date.now() - startedAt,
        sourceStats,
        unseenCount: candidates.length,
        note,
        tokensUsed,
      });
      return { status: 'silent', mode: 'news', roomId: targetRoom.id, messages: [], note };
    }
  }

  chosen = candidates[parsed.selectedIndex] || candidates[0];
  const matchedTopic = pickedTopics.find((t) => chosen.topicIds.includes(t.id)) || pickedTopics[0] || null;
  const burstId = makeChatroomId('burst', now);
  const sourceCard: RoomMessageSource = {
    title: chosen.title,
    url: chosen.url,
    site: chosen.site,
    snippet: clipText(chosen.snippet || deepBody, 140),
    publishedAt: chosen.publishedAt,
  };

  // 来源卡片挂在第一个抛话题的人身上（像微信里先甩链接再一群人接茬），如果只有一条则挂该条
  const cardIdx = parsed.bubbles.length >= 2 ? 0 : parsed.bubbles.length - 1;
  const createdMessages: RoomMessage[] = parsed.bubbles.map((b, idx) => ({
    id: makeChatroomId('rm', now + idx),
    roomId: targetRoom.id,
    senderId: b.persona.id,
    senderName: b.persona.name,
    burstId,
    kind: b.kind,
    ...(b.kind === 'voice' ? { voiceDurationSec: estimateVoiceSec(b.text) } : {}),
    text: b.text,
    at: now + idx * 1100,
    proactive: true,
    origin: 'news',
    ...(matchedTopic ? { topicId: matchedTopic.id, topicTitle: matchedTopic.title } : {}),
    ...(idx === cardIdx ? { sources: [sourceCard] } : {}),
    triggerReason: `聊点分 ${parsed.score} · ${parsed.reason || chosen.sourceTitle}`,
  }));

  const delivered = opts.deliverBubbles
    ? await opts.deliverBubbles(targetRoom, createdMessages)
    : (await appendRoomMessages(deps.kv, targetRoom.id, createdMessages, { markUnread: true, markProactiveAt: now }), createdMessages);

  await recordSeenItems(deps.kv, [{ url: chosen.url, title: chosen.title, topicId: matchedTopic?.id }], now);

  if (matchedTopic) {
    await mutateChatroomEntity<InterestTopic[]>(
      deps.kv,
      'topics',
      'ai_auto',
      `记录话题「${matchedTopic.title}」命中`,
      (cur) => ({
        next: cur.map((t) => (t.id === matchedTopic.id ? { ...t, stats: { ...t.stats, hits: t.stats.hits + 1, lastHitAt: now } } : t)),
      }),
      now,
    );
  }

  const today = todayDateStr(now);
  const prevGlobal = bundle.pulseMeta.todayDate === today ? bundle.pulseMeta.todayGlobalCount : 0;
  const prevTokens = bundle.pulseMeta.todayDate === today ? (bundle.pulseMeta.todayTokens || 0) : 0;
  const prevByRoom = bundle.pulseMeta.todayDate === today ? { ...bundle.pulseMeta.todayByRoom } : {};
  prevByRoom[targetRoom.id] = (prevByRoom[targetRoom.id] ?? 0) + 1;

  const note = `群里聊起了《${clipText(chosen.title, 22)}》（${delivered.length} 条）`;
  await savePulseMeta(
    deps.kv,
    {
      lastPulseAt: now,
      lastPulseStatus: 'spoken',
      lastPulseNote: note,
      todayDate: today,
      todayGlobalCount: prevGlobal + 1,
      todayTokens: prevTokens + tokensUsed,
      todayByRoom: prevByRoom,
    },
    now,
  );
  await appendPulseRunLog(deps.kv, {
    at: now,
    trigger,
    mode: 'news',
    status: 'spoken',
    roomId: targetRoom.id,
    durationMs: Date.now() - startedAt,
    sourceStats,
    unseenCount: candidates.length,
    pickedTitle: chosen.title,
    note,
    tokensUsed,
  });

  await deps.onSpoken?.(targetRoom, delivered);
  return {
    status: 'spoken',
    mode: 'news',
    roomId: targetRoom.id,
    messages: delivered,
    note,
    pickedTopic: matchedTopic?.title,
  };
}

// ---------- 室内对话（支持群聊多角色互动、引用、发图、表情反应、调用工具改规则） ----------

export interface ChatroomReplyOptions {
  now?: number;
  signal?: AbortSignal;
  /** 深度分析模式：先思考与联网核实再回复，允许较详尽条理分析 */
  deep?: boolean;
  /** 显式思考强度覆盖 */
  effortOverride?: ThinkingEffort | null;
  replyTo?: ReplyQuote;
  imageUrl?: string;
  imageDesc?: string;
  /** 真实多模态用户消息块（拍照/相册/文件，直接送给视觉模型或 look 工具） */
  userParts?: WireContentPart[];
  attachments?: RoomAttachment[];
  extraContext?: string;
  onUserSaved?: (userMsg: RoomMessage) => void;
  onStatus?: (s: string) => void;
  /** 实时流式气泡预览（边吐字边上屏） */
  onLiveBubbles?: (bubbles: StreamingBubble[]) => void;
  /** 实时过程回调（思考流 + 工具调用步骤） */
  onProcessUpdate?: (trace: RoomProcessTrace) => void;
  /** 实时工具轨迹回调（用于实时渲染地图/画图/HTML/交互卡等产物卡片） */
  onLiveTools?: (tools: ToolTrace[]) => void;
  deliverBubbles?: (room: ChatRoom, messages: RoomMessage[]) => Promise<RoomMessage[]>;
}

export async function runChatroomReply(
  deps: Pick<ProactiveEngineDeps, 'kv' | 'llm' | 'getMemory' | 'getMemorySummary' | 'onUsage'>,
  roomId: string,
  userText: string,
  opts: ChatroomReplyOptions = {},
): Promise<RoomMessage[]> {
  const startedAt = Date.now();
  const now = opts.now ?? startedAt;
  const deep = Boolean(opts.deep);
  const bundle = await loadChatRoomBundle(deps.kv, now);
  const room = bundle.rooms.find((r) => r.id === roomId) || bundle.rooms[0];
  if (!room) throw new Error('找不到聊天室');

  const userMsg: RoomMessage = {
    id: makeChatroomId('rm', now),
    roomId: room.id,
    senderId: 'user',
    senderName: '我',
    kind: opts.imageUrl ? 'image' : 'text',
    ...(opts.imageUrl ? { imageUrl: opts.imageUrl } : {}),
    ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
    text: userText.trim(),
    at: now,
    origin: 'chat',
  };
  const allAfterUser = await appendRoomMessages(deps.kv, room.id, [userMsg], { markUnread: false });
  opts.onUserSaved?.(userMsg);

  const maxSpeakers = room.mode === 'group' ? (room.vibeLevel === 'lively' ? 3 : room.vibeLevel === 'chill' ? 1 : 2) : 1;
  const speakers = selectRoomSpeakers(room, bundle.personas, userText, {
    maxSpeakers,
    mentionText: userText,
  });

  const history = allAfterUser
    .slice(-16)
    .map((m) => {
      const q = m.replyTo ? ` [引用 ${m.replyTo.senderName}: ${clipText(m.replyTo.snippet, 30)}]` : '';
      const srcNote = m.sources?.length ? ` [分享链接：${m.sources[0].title}]` : '';
      const attNote = m.attachments?.length
        ? ` [附件：${m.attachments.map((a) => a.name).join('、')}]`
        : m.imageUrl
          ? ' [发了一张图片]'
          : '';
      return `${m.senderName}:${q}${attNote} ${m.text}${srcNote}`;
    })
    .join('\n');

  const assembledMem = deps.getMemorySummary?.(`${room.name} ${userText}`)?.trim() || '';
  const memories = deps.getMemorySummary ? (assembledMem ? [assembledMem] : []) : deps.getMemory().slice(-10).reverse();
  const speakerDesc = speakers
    .map((p) => `- 昵称="${p.name}"${p.catchphrase ? `, 口头禅="${p.catchphrase}"` : ''}, 人设：${p.persona}`)
    .join('\n');

  const activeTopicsText = bundle.topics
    .filter((t) => t.enabled)
    .map((t) => `${t.title}(id=${t.id},权重${t.weight})`)
    .join('、');

  const bubbleHint = deep
    ? (room.mode === 'group' ? '2~4 条，先由最懂该领域的群友把来龙去脉/数据/利弊讲透，再由其他群友补充实操提醒' : '1~3 条，有深度有条理地拆解清楚')
    : (room.mode === 'group' ? (room.vibeLevel === 'lively' ? '2~4 条，让 2~3 位群友自然接力互动' : '1~3 条') : '1~2 条');

  const deepInstruction = deep
    ? `\n【深度分析模式已开启】：
- 请充分思考；涉及政策、新闻、热点、价格或数据时，主动用 hot_radar / web_search / web_fetch_batch / browser_open(background:true) 交叉查证；
- 最终气泡允许扎实展开（支持完整 Markdown、表格与代码块），依然保持熟人真诚口吻，不写官腔和机械总结尾注。`
    : `\n【快聊模式】：直接迅速接话，口语短平快，让用户秒看到回复。`;

  const system = `你在手机微信聊天室「${room.name}」（roomId=${room.id}，${room.mode === 'group' ? '好友群' : '熟人私聊'}，氛围档位=${room.vibeLevel || 'lively'}）中接着用户的话聊天。
房间风格：${room.styleGuide}
本轮可发言角色（严禁编造其他角色）：
${speakerDesc}
当前时间：${new Date(now).toLocaleString('zh-CN')}
当前关注话题：${activeTopicsText || '无'}
用户长期记忆：${memories.length ? memories.join('；') : '无'}
${opts.imageDesc ? `用户刚发的图片内容说明：${opts.imageDesc}\n` : ''}${opts.extraContext ? `补充参考：\n${opts.extraContext}\n` : ''}
${ANTI_AI_SPEECH_RULES}
${deepInstruction}

【全能力开放（最大自由度）】：
你拥有 Polaris Phone 的全部已启用工具——包括全网热榜雷达(hot_radar)、联网搜索(web_search)、并发精读(web_fetch_batch)、内置轻浏览器(browser_open/act)、高德地图/路线/天气(map_*)、画图(draw)、实时交互页面(render_html)、日常记账(ledger)、手机操控/提醒(phone_*)、翻译、交互表单(interactive)、电脑伴生(computer_*)、桌宠、插件与聊天室自改(chatroom_*)。
用户需要查信息、看图、画图、标地图、做小工具、记账或改聊天室话题/源/节奏/角色时，直接调对应工具办完再自然接话！

【原生流式群聊输出格式（严禁包在 JSON 里）】：
- 可选首行：[react: 😂]（给用户上一句贴个表情如 😂/🔥/❤️/👍，不需要就不写）
- 每条气泡以 [角色昵称] 独占一行开头（语音条写 [角色昵称|voice]），下一行直接写自然口语或 Markdown 正文；
- 分享核实过的网页链接可另起一行写：[source: 简短标题 | https://完整链接]
生成 ${bubbleHint}。`;

  let accText = '';
  let accReasoning = '';
  const toolSteps: RoomProcessToolStep[] = [];
  const toolTraces: ToolTrace[] = [];
  // P2-3：实时预览改为增量状态机，不再每个分片重扫累计全文
  const previewer = new TaggedStreamPreviewer(speakers);
  const emitProcess = (): void => {
    opts.onProcessUpdate?.({
      mode: deep ? 'deep' : 'fast',
      reasoning: accReasoning || undefined,
      tools: toolSteps.map((s) => ({ ...s })),
      durationMs: Date.now() - startedAt,
    });
  };

  const promptText = `最近聊天记录：\n${history}\n\n请自然接着用户最后一句聊下去。`;
  const userParts: WireContentPart[] | undefined = opts.userParts?.length
    ? [{ type: 'text', text: promptText }, ...opts.userParts]
    : undefined;

  const raw = await deps.llm({
    purpose: 'reply',
    modelRef: bundle.schedule.chatModelRef ?? speakers[0]?.modelRef ?? null,
    system,
    user: promptText,
    ...(userParts ? { userParts } : {}),
    maxTokens: deep ? 4096 : 2048,
    signal: opts.signal,
    allowTools: true,
    deep,
    effortOverride: opts.effortOverride,
    onDelta: (delta) => {
      accText += delta;
      // 无实时订阅不做预览解析（P2-3：解析次数为零，而非只省回调）
      if (!opts.onLiveBubbles) return;
      const live = previewer.append(delta).preview();
      if (live.length) opts.onLiveBubbles?.(live);
    },
    onReasoning: (delta) => {
      accReasoning += delta;
      emitProcess();
    },
    onToolStep: (step) => {
      const idx = toolSteps.findIndex((s) => s.id === step.id);
      if (idx >= 0) toolSteps[idx] = { ...toolSteps[idx], ...step };
      else toolSteps.push({ ...step });
      if (step.status === 'running') accText = '';
      emitProcess();
    },
    onToolTrace: (tr) => {
      const idx = toolTraces.findIndex((x) => x.id === tr.id);
      if (idx >= 0) toolTraces[idx] = tr;
      else toolTraces.push(tr);
      opts.onLiveTools?.([...toolTraces]);
    },
    onStatus: opts.onStatus,
    onUsage: deps.onUsage,
  });

  const parsed = parseTaggedOutput(raw, speakers, false);
  if (parsed.reactEmoji && speakers[0]) {
    await toggleMessageEmojiReaction(deps.kv, room.id, userMsg.id, parsed.reactEmoji, speakers[0].id, now + 200).catch(() => {});
  }

  if (!parsed.bubbles.length && !toolTraces.length) {
    throw new Error('模型未返回有效回复内容，请点重试');
  }

  const finalBubbles = parsed.bubbles.length
    ? parsed.bubbles
    : [{ persona: speakers[0], text: '搞定了，点开上面卡片看看～', kind: 'text' as const }];

  const processTrace: RoomProcessTrace | undefined =
    accReasoning.trim() || toolSteps.length > 0 || deep
      ? {
          mode: deep ? 'deep' : 'fast',
          ...(accReasoning.trim() ? { reasoning: clipText(accReasoning.trim(), 6000) } : {}),
          tools: toolSteps,
          durationMs: Date.now() - startedAt,
        }
      : undefined;

  const burstId = makeChatroomId('burst', now + 1);
  const replies: RoomMessage[] = finalBubbles.map((b, idx) => ({
    id: makeChatroomId('rm', now + 10 + idx),
    roomId: room.id,
    senderId: b.persona.id,
    senderName: b.persona.name,
    burstId,
    kind: b.kind,
    ...(b.kind === 'voice' ? { voiceDurationSec: estimateVoiceSec(b.text) } : {}),
    ...(b.sources?.length ? { sources: b.sources } : {}),
    ...(idx === 0 && processTrace ? { processTrace } : {}),
    ...(idx === 0 && toolTraces.length ? { tools: toolTraces } : {}),
    text: b.text,
    at: now + 600 + idx * 900,
    origin: 'chat',
  }));

  if (opts.deliverBubbles && !opts.onLiveBubbles) {
    return await opts.deliverBubbles(room, replies);
  }
  await appendRoomMessages(deps.kv, room.id, replies, { markUnread: false });
  return replies;
}

// ---------- 原生离线后台快照 & 收件箱合流契约 ----------

export interface OfflineProactiveSnapshot {
  version: 1;
  syncedAt: number;
  city: string;
  /** 精简用户画像（≤400 字），供 Android 离线后台主动消息贴合用户偏好 */
  userProfile?: string;
  llm: {
    protocol: 'openai' | 'anthropic';
    endpoint: string;
    apiKey: string;
    model: string;
    headers: Record<string, string>;
  } | null;
  schedule: {
    enabled: boolean;
    intervalMin: number;
    dailyCap: number;
    minCooldownMin: number;
    quietEnabled: boolean;
    quietStart: string;
    quietEnd: string;
    activeWindows: Array<{ start: string; end: string }>;
    dailyBanterEnabled: boolean;
  };
  room: {
    id: string;
    name: string;
    mode: 'dm' | 'group';
    styleGuide: string;
    cooldownMin: number;
    dailyCap: number;
    lastProactiveAt: number;
  } | null;
  personas: Array<{ id: string; name: string; persona: string }>;
  sources: Array<{
    id: string;
    kind: WatchSourceKind;
    title: string;
    url?: string;
    query?: string;
    itemsPath?: string;
    titlePath?: string;
    urlPath?: string;
    snippetPath?: string;
  }>;
  seenUrls: string[];
  seenTitleFps: string[];
  todayDate: string;
  todayGlobalCount: number;
}

export interface OfflineInboxEntry {
  roomId: string;
  messages: RoomMessage[];
  seenItem?: { url: string; title: string };
  pulseLog?: Omit<PulseRunLog, 'id'>;
  quickReply?: { roomId: string; text: string; at: number };
}

/** 合流 Android 原生离线执行器（ProactiveWorkerService / 通知栏 RemoteInput）产出的收件箱条目（幂等不重） */
export async function mergeOfflineInbox(
  kv: ChatroomKv,
  entries: OfflineInboxEntry[],
  now = Date.now(),
): Promise<{ mergedMessages: number; quickReplies: Array<{ roomId: string; text: string }> }> {
  let mergedMessages = 0;
  const quickReplies: Array<{ roomId: string; text: string }> = [];
  if (!Array.isArray(entries) || !entries.length) return { mergedMessages, quickReplies };

  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.messages) && item.messages.length && item.roomId) {
      const cleanMsgs: RoomMessage[] = item.messages.map((m) => ({
        ...m,
        roomId: item.roomId,
        proactive: true,
        origin: 'offline',
      }));
      await appendRoomMessages(kv, item.roomId, cleanMsgs, {
        markUnread: true,
        markProactiveAt: cleanMsgs[cleanMsgs.length - 1]?.at || now,
      });
      mergedMessages += cleanMsgs.length;
    }
    if (item.seenItem?.url && item.seenItem?.title) {
      await recordSeenItems(kv, [item.seenItem], now);
    }
    if (item.pulseLog) {
      await appendPulseRunLog(kv, { ...item.pulseLog, trigger: 'offline' });
    }
    if (item.quickReply?.text?.trim() && item.quickReply.roomId) {
      quickReplies.push({ roomId: item.quickReply.roomId, text: item.quickReply.text.trim() });
    }
  }
  return { mergedMessages, quickReplies };
}
