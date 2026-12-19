/**
 * 会话状态 store（chat-lite 私有，核心不持有任何会话状态）。
 *
 * 设计要点：
 * - 单写者：引擎事件驱动写入，UI 只读；一条消息在流式期间可被高频 update，
 *   因此写盘走「防抖 + 容量上限」，不做逐 delta 持久化；
 * - 持久化：localStorage `chat-lite.sessions.v1`，刷新/重开页面不丢会话；
 *   超出容量时从最旧的会话开始丢弃（lite 形态不做分片存储）；
 * - 待发队列（流式预输入）随会话存在内存里，**不持久化**（重开页面视为放弃排队），
 *   队列项携带完整附件，避免「排队后图片丢失」。
 */
import { create } from 'zustand';
import type { ChatMessage, ChatSession, ModelRef } from '@sdk';
import type { Attachment } from './attachments';
import { loadWorkspacePrefs } from './workspace-prefs';
import { loadSessionDefaults } from './session-defaults';
import { openLiveIfNeeded } from './liveOverlay';
import { normalizeMessages } from './normalize';
import {
  createSync, cacheGetAll, cachePutAll, cacheDelete, pullSession, pushSession, pushMessages, pushMeta, deleteSessionRemote,
  type SyncHandle, type SessionSnapshot, type SyncStatus, type ConflictInfo, type LoopRunState, type SessionIndexEntry,
} from './sync';

const STORAGE_KEY = 'chat-lite.sessions.v1';
/** 本机交互态（spec §5.4 分类）：刷新前正开着的会话 id——activeId 属 UI 事实，不入会话数据、不入镜像 */
const ACTIVE_KEY = 'chat-lite.active-session';
const PERSIST_DEBOUNCE_MS = 800;
/** 待发队列项：文本 + 完整附件（附件不再压成 `[附件: name]` 文本） */
export interface PendingSend {
  id: string;
  text: string;
  attachments: Attachment[];
  createdAt: number;
}

// ---- 消息模型已上移 @sdk 契约(host-slimming-report §2.6/P1-3) ----
// 此前这批类型是 chat-lite 私有(替换对话 UI 必须抄类型);现由宿主契约层定义,
// 此处 re-export 保持文件内既有引用零改动。StoreMessage 保留为 chat-lite 别名
// (它叠加了 overlayLive 的 declare 扩展,属本插件实现细节)。
export type {
  ToolCardStatus, ToolCardData, ToolCardMessage, InteractiveCardData, ArtifactCardData,
  AsstBlock, AssistantBlocks, AssistantBlockMessage,
} from '@sdk';
import type {
  ToolCardData as ToolCardDataT, ToolCardMessage as ToolCardMessageT,
  InteractiveCardData as InteractiveCardDataT,
  AsstBlock as AsstBlockT, AssistantBlockMessage as AssistantBlockMessageT,
} from '@sdk';

type ToolCardData = ToolCardDataT;
type ToolCardMessage = ToolCardMessageT;
type InteractiveCardData = InteractiveCardDataT;
type AsstBlock = AsstBlockT;
type AssistantBlockMessage = AssistantBlockMessageT;

/** 会话消息统一形态（chat-lite 别名;与 @sdk SessionStoreMessage 同构,
 *  overlayLive 经下方 declare 合并扩展——不进契约,是本插件 live overlay 实现细节） */
export type StoreMessage = ChatMessage | ToolCardMessageT | AssistantBlockMessageT;

declare module '@sdk' {
  interface ChatMessage {
    /** live overlay 标记：跨设备实时查看的临时消息，不参与落盘同步（sync 守卫消费） */
    overlayLive?: boolean;
  }
}

export function isToolCard(m: StoreMessage): m is ToolCardMessage {
  return (m as ToolCardMessage).role === 'tool' && !!(m as ToolCardMessage).tool;
}

export function hasBlocks(m: StoreMessage): m is AssistantBlockMessage {
  return Array.isArray((m as AssistantBlockMessage).blocks) && (m as AssistantBlockMessage).blocks!.length > 0;
}

/** 卡片数据体积上限（localStorage 1.5MB 全库额度；服务端输出 64KB 全量不留存） */
export const CARD_STORE_CAP = 16 * 1024;

function trimCard(card: ToolCardData): ToolCardData {
  const cut = (s?: string) => (s && s.length > CARD_STORE_CAP ? `${s.slice(0, CARD_STORE_CAP)}\n…[已截断]` : s);
  return { ...card, stdout: cut(card.stdout), stderr: cut(card.stderr), command: cut(card.command), argsJson: cut(card.argsJson) };
}

/** 会话级思考档位：'auto'=跟随模型能力表默认（缺省，零回归）；'off'=尽量关闭思考；
 *  minimal/low/medium/high=覆盖模型默认档位。随会话 meta 上云，多端一致。 */
export type ThinkingLevel = 'auto' | 'off' | 'minimal' | 'low' | 'medium' | 'high';

/** 会话的 store 形态：核心 ChatSession 的 role 不足以容纳工具卡，消息用 StoreMessage 放宽 */
export type ChatSessionShape = Omit<ChatSession, 'messages'> & {
  /** 会话绑定的文件工作区根 id（file-browser roots.id；缺省=跟随全局默认） */
  workspaceId?: string;
  /** 关联只读目录 root id：可被 files 工具读取，但 bash 不在此执行、不可写 */
  linkedWorkspaceIds?: string[];
  /** 会话级模型引用（继承核心 ChatSession.modelRef）：缺省=跟随全局默认引擎与模型。
   *  引擎/供应商/模型/自带模型变体统一为这一组 id，语义由被引擎解释，随会话 JSON 上云。 */
  /** 会话级思考档位（会话设置→模型分区）：缺省/auto=跟随模型能力表默认；
   *  off=尽量关闭思考（需模型支持）；其余档位覆盖模型默认。随 meta 上云。 */
  thinking?: ThinkingLevel;
  /** 最后活跃时间（任意消息/标题/绑定变更即刷新）；侧栏与相邻切换按此排序（新→旧）。
   *  缺省回退 createdAt（旧快照兼容）。随会话 JSON 一并上云，多端排序一致。 */
  lastActiveAt?: number;
  /** 置顶标记（置顶组常驻列表顶部；随会话 JSON 上云，多端一致） */
  pinned?: boolean;
  /** 分叉溯源：从哪个会话分叉而来（缺省=原始会话）。forkAtMsgId 是分叉点的源
   *  消息 id——仅作溯源展示，无运行时引用（分叉=复制语义，原会话零改动）。 */
  forkFromSessionId?: string;
  forkAtMsgId?: string;
  /** 会话类型（2026-11-30 桌宠就地对话）：'pet'=桌宠专属会话，从主会话列表过滤；
   *  缺省/其它=普通对话。对话引擎（发送/流式/工具卡/记忆/工作区）与普通会话完全共用。 */
  kind?: 'pet';
  /** 桌宠实例 id（kind='pet' 时标识见夏/见晚等；kind 分片与记忆域均以它命名） */
  petId?: string;
  /** 记忆域：''=共用全局 long-memory；'pet.<petId>'=该桌宠独享分库。
   *  经 runner 透传到 long-memory 的 namespace；空值走原路径，主对话零回归。 */
  memoryScope?: string;
  /** 极简提示词模式（2026-12-10 本地小模型）：true=runner 跳过全部内置 system
   *  段与技能附录，只发用户消息+历史。给 CPU 推理的本地小模型省 13K token。 */
  barePrompt?: boolean;
};

/** 会话列表排序口径（唯一权威）：按创建时间倒序（最新创建在前）。
 *  v2（2026-11-22）：从 lastActiveAt 改为 createdAt——按活跃排序会让「回复一句旧会话」
 *  导致会话瞬移到顶部，左右滑切/Alt+N 依赖下标稳定，位置漂移即切错目标。
 *  lastActiveAt 仍随会话 JSON 同步（供展示用），但不再参与排序。
 *  v3（2026-11-27）：pinned=true 的会话常驻列表最前（长跑会话被后续小会话淹没、
 *  左右切换要逐个穿过的痛点）；新会话头插仍落置顶组之下——「新增还在前面」语义不变。
 *  sessions 数组的下标语义（相邻切换/滑切/侧栏展示）全部依赖本函数，勿在别处自行排序。 */
export function sortSessions<T extends { createdAt: number; pinned?: boolean }>(sessions: T[]): T[] {
  return [...sessions].sort((a, b) => {
    const pa = a.pinned ? 1 : 0;
    const pb = b.pinned ? 1 : 0;
    if (pa !== pb) return pb - pa; // 置顶组在前
    return b.createdAt - a.createdAt; // 组内仍按创建时间倒序
  });
}

/** 触摸会话：刷新 lastActiveAt 并标记脏（所有会话内容变更的唯一入口） */
function touch(s: ChatSessionShape & { messages: StoreMessage[] }): ChatSessionShape & { messages: StoreMessage[] } {
  return { ...s, lastActiveAt: Date.now() };
}

interface SessionState {
  sessions: (ChatSessionShape & { messages: StoreMessage[] })[];
  activeId: string | null;
  /** 待发队列：sessionId → 队列（内存态，不落盘） */
  pending: Record<string, PendingSend[]>;
  /** 服务端同步版本表（sessionId → version；0/缺省 = 服务端还没有） */
  versions: Record<string, number>;
  /** 待推送集合（本次防抖窗口内被改写过的会话；推送成功后移除） */
  dirty: Set<string>;
  /** 多设备同步状态（侧栏小状态点消费） */
  syncStatus: 'idle' | 'syncing' | 'offline' | 'conflict';
  /** 冷启动引导进度（sync 层并行拉全文期间非空；侧栏 x/y 与「正在同步」空态消费） */
  bootstrap: { done: number; total: number } | null;
  /** 待用户决策的冲突（sessionId → 服务端版本；非空时输入区提示条） */
  conflicts: Record<string, { serverVersion: number }>;
  /** 正在执行编排 loop 的会话表（服务端运行态；侧栏「执行中」徽标消费） */
  runningLoops: Record<string, LoopRunState>;
  createSession: (title?: string, extra?: { kind?: 'pet'; petId?: string; memoryScope?: string }) => string;
  setActive: (id: string) => void;
  renameSession: (id: string, title: string) => void;
  /** 置顶/取消置顶（置顶组常驻列表顶部；随会话 JSON 上云，多端一致） */
  togglePinSession: (id: string) => void;
  /** 设置/清除会话绑定的文件工作区根 id（undefined=跟随全局默认） */
  setSessionWorkspace: (id: string, workspaceId: string | undefined) => void;
  /** 设置会话的关联只读目录（最多 3 个；主目录自动排除） */
  setSessionLinkedWorkspaces: (id: string, linked: string[]) => void;
  /** 局部更新会话元数据（桌宠会话的记忆域/标题；随 meta 上云，多端一致） */
  setSessionMeta: (id: string, patch: Partial<Pick<ChatSessionShape, 'memoryScope' | 'title' | 'barePrompt'>>) => void;
  /** 局部更新会话级 modelRef（undefined 字段=删除该键，回到跟随全局默认）。
   *  一个入口覆盖引擎/供应商/模型/自带变体，新增引擎不再新增专属 setter。 */
  setSessionModelRef: (id: string, patch: Partial<ModelRef>) => void;
  /** 设置会话思考档位（'auto'=清除该键，回到跟随模型默认）；随 meta 上云。 */
  setSessionThinking: (id: string, level: ThinkingLevel) => void;
  /** 分叉：复制 msgId（含）之前的全部历史为新会话（继承工作区/模型/关联目录绑定），
   *  原会话零改动。返回新会话 id；分叉溯源字段随 meta 上云。 */
  forkSession: (sessionId: string, msgId: string, title?: string) => string | null;
  deleteSession: (id: string) => void;
  appendMessage: (sessionId: string, msg: StoreMessage) => void;
  updateMessage: (sessionId: string, msgId: string, patch: Partial<StoreMessage>) => void;
  /** 编辑重答/重新生成的破坏性截断：丢弃 msgId 及其之后的全部消息（配合 agent-loop reset 协议使用） */
  truncateMessagesBefore: (sessionId: string, msgId: string) => void;
  /** assistant 块追加：delta 进末尾 text 块（无则新建）；tool 块直接追加。content 镜像同步。 */
  appendAssistantBlock: (sessionId: string, msgId: string, block: AsstBlock) => void;
  /** assistant 块整包替换（快照优先：SSE 握手先到一帧完整视图时用）。
   *  消息无 blocks（非块状消息/未挂载）则忽略，避免误建。类型归一与 appendAssistantBlock 一致。 */
  replaceAssistantBlocks: (sessionId: string, msgId: string, blocks: AsstBlock[]) => void;
  /** 按 callId 更新 assistant 消息内的工具块 */
  patchAssistantToolBlock: (sessionId: string, msgId: string, callId: string, patch: Partial<ToolCardData>) => void;
  /** 按 callId 更新 assistant 消息内的交互卡块（interactive.answered 事件回填答案） */
  patchAssistantInteractiveBlock: (sessionId: string, msgId: string, callId: string, patch: Partial<InteractiveCardData>) => void;
  /** 新消息即过期：本会话所有 awaiting 工具块/旧版审批卡置为拒绝 */
  expirePendingApprovals: (sessionId: string) => void;
  enqueue: (sessionId: string, item: PendingSend) => void;
  shiftPending: (sessionId: string) => PendingSend | null;
  updatePending: (sessionId: string, itemId: string, patch: Partial<PendingSend>) => void;
  removePending: (sessionId: string, itemId: string) => void;
  clearPending: (sessionId: string) => void;
}

/** ---- 服务端同步（多设备共享；spec docs/chat-multi-device-sync-plan.md） ----
 * 写模型（会话档单一权威化，2026-11-26）：
 * - 消息：服务端是唯一权威。runner 编排的会话由 agent-runner 直写（前端只读拉取）；
 *   直连引擎通道（不支持工具的引擎/独立档）的消息经 /messages 增量端点落档
 *   （键=消息 id 幂等，settle 后防抖全量推一次，replace 语义重推不叠块）。
 * - 元操作（改名/置顶/绑定工作区/模型引用/新建）：经 /meta 增量端点浅覆盖。
 * - 整会话 PUT 仅存于旧版冲突兜底（force 覆盖），常规路径不再使用。
 * 读模型：启动时 IndexedDB 缓存秒开 → 服务端索引对账（新会话/版本升高拉全文）。
 */
let syncTimer: ReturnType<typeof setTimeout> | null = null;

/** 服务端版本表 + 脏集合（非响应式；状态镜像在 store.versions/syncStatus） */
const versions: Record<string, number> = {};
const dirty = new Set<string>();
let syncHandle: SyncHandle | null = null;

/** runner 编排占用的会话（内存态）：消息权威在服务端 agent-runner（直写 chat-store），
 *  本端只订阅 SSE 渲染——这些会话的消息变更不推服务端（推了也是重复写+版本空转）。
 *  startRunnerRun 成功即标记，message.done/中断/settle 即清除。 */
const runnerOwned = new Set<string>();

/** 已推送到服务端的消息 id（键 `${sessionId}::${msgId}`；增量推的依据）。
 *  服务端快照到达（applyServerSnapshot/pull）也回填——避免把服务端已有的再推一遍。 */
const pushedMsgIds = new Set<string>();
function markPushed(sessionId: string, messages: { id?: string }[] | undefined): void {
  for (const m of messages ?? []) {
    if (m?.id) pushedMsgIds.add(`${sessionId}::${m.id}`);
  }
}
function clearPushed(sessionId: string): void {
  const prefix = `${sessionId}::`;
  for (const k of [...pushedMsgIds]) {
    if (k.startsWith(prefix)) pushedMsgIds.delete(k);
  }
}

function scheduleSync(): void {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void flushDirty();
  }, PERSIST_DEBOUNCE_MS);
}

/**
 * 防抖到期 / pagehide：按会话类型分派增量推送。
 * - runnerOwned：跳过（服务端 runner 直写，前端只读）；
 * - 其余：把「未推过」的消息经 /messages 全量推（settle 后调用；流式中不推——
 *   sync.isStreaming 兜底），推成功记入 pushedMsgIds。meta 字段变更走 markMetaDirty
 *   （立即单发 /meta），不经此路径。
 */
const flushDirty = async (): Promise<void> => {
  const st = useSessionStore.getState();
  for (const id of [...dirty]) {
    dirty.delete(id);
    if (runnerOwned.has(id)) continue; // 服务端权威：不推
    const session = st.sessions.find((s) => s.id === id);
    if (!session) continue;
    // 本端在途流：等 settle 后的下一轮防抖（半截态不落档）
    const streaming = session.messages.some((m) => !isToolCard(m) && m.streaming);
    if (streaming) { dirty.add(id); continue; }
    const fresh = session.messages.filter((m) => !pushedMsgIds.has(`${id}::${m.id}`));
    if (fresh.length === 0) continue;
    const res = await pushMessages(id, fresh);
    if (res.ok) {
      markPushed(id, fresh);
      versions[id] = res.data.version;
      // 推成功同步本地镜像（秒开缓存与档案一致）
      void cachePutAll([{ session, version: res.data.version, updatedAt: res.data.updatedAt }]).catch(() => undefined);
    } else if (res.status === 0) {
      dirty.add(id); // 网络不可达：保 dirty，下轮重试
    } else if (res.status === 404) {
      // 会话被删（本端未感知）：清本地（与墓碑语义一致）
      applyTombstone(id);
    } else {
      dirty.add(id); // 其它失败：保 dirty 重试
    }
  }
};

/** 元操作直发（低频动作不等防抖）：失败时降级回 dirty（下轮 flushDirty 重试消息面，
 *  meta 丢失由服务端快照对账兜底——冲突以服务端为准）。 */
let metaInFlight = new Map<string, Promise<void>>();
function pushMetaNow(id: string, patch: Parameters<typeof pushMeta>[1]): void {
  const prev = metaInFlight.get(id) ?? Promise.resolve();
  const next = prev.then(async () => {
    const res = await pushMeta(id, patch);
    if (res.ok) versions[id] = res.data.version;
    else if (res.status !== 0) dirty.add(id); // 非「网络不可达」：交给对账
  }).catch(() => { dirty.add(id); });
  metaInFlight.set(id, next);
  void next.finally(() => { if (metaInFlight.get(id) === next) metaInFlight.delete(id); });
}

/** 供 sync.ts 回调：读当前会话/版本/脏集合 */
export function syncState() {
  const st = useSessionStore.getState();
  return { sessions: st.sessions, versions, dirty, activeId: st.activeId };
}

/** 服务端快照合并进 store（服务端为权威；本地 streaming 消息复位；按 createdAt 归位排序）。
 *  注意：**不 touch**——lastActiveAt 保留服务端权威值。
 *  activeId 冷启动兜底（2026-11-22）：无缓存首开场景（IndexedDB 空、active-hint 缺失）
 *  store 初始 activeId=null，此处若只填 sessions 不补选，滑切/Alt+N 的 idx=-1 静默失效，
 *  且消息区永远停在欢迎空态。首份快照到达即自动选中最新（排序后第一个），
 *  与缓存路径 restoredActive=sessions[0]?.id 的回退口径一致。 */
export function applyServerSnapshot(snap: SessionSnapshot): void {
  const incoming = snap.session;
  if (!incoming || typeof incoming.id !== 'string') return;
  const clean = {
    ...incoming,
    // 摄入归一（六层保底第 2 层）：毒块/坏会话在进 store 前整形，不再直达渲染层
    messages: normalizeMessages((incoming.messages ?? []).map((m) => ({ ...m, streaming: false }))),
  };
  versions[incoming.id] = snap.version;
  // 全文快照到达即出桩集合（懒加载：水合完成或整包对账覆盖了摘要桩）
  stubIds.delete(incoming.id);
  // 服务端已有消息回填「已推」表：这些不需要（也不能）再从本端推——
  // 拉取对账后本端的 pushedMsgIds 与服务端消息集对齐，增量推只送真正的新消息
  clearPushed(incoming.id);
  markPushed(incoming.id, clean.messages);
  useSessionStore.setState(st => {
    const sessions = sortSessions(st.sessions.some(s => s.id === incoming.id)
      ? st.sessions.map(s => (s.id === incoming.id ? clean : s))
      : [clean, ...st.sessions]);
    // activeId 回退不选 house-*/pet 会话（角色上下文档不该被自动激活——
    // 用户刷新后落在不可绑定的角色会话上，聊天室开关bind 会一直失败，2026-12-04 实测教训）
    const userSessions = sessions.filter(s => !String(s.id ?? '').startsWith('house-') && s.kind !== 'pet');
    const activeId = st.activeId && sessions.some(s => s.id === st.activeId)
      ? st.activeId
      : userSessions[0]?.id ?? null;
    return { sessions, activeId };
  });
}

/**
 * 增量对账前缀指纹（与 chat-store/server.mjs 的 prefixFingerprint 逐字同构，
 * tests/chat-store-delta.test.mjs ⑦ 守门防两端漂移）。语义见服务端同名函数。
 */
export function prefixFingerprint(messages: { id?: string; content?: unknown; blocks?: unknown[] }[] | undefined, n: number): string {
  let h = 5381;
  const arr = Array.isArray(messages) ? messages : [];
  const end = Math.max(0, Math.min(Number(n) || 0, arr.length));
  for (let i = 0; i < end; i++) {
    const m = arr[i];
    const contentLen = typeof m?.content === 'string' ? m.content.length : -1;
    const blocksLen = Array.isArray(m?.blocks) ? m.blocks.length : -1;
    const token = `${String(m?.id ?? '')}\u0000${contentLen}\u0000${blocksLen}`;
    for (let j = 0; j < token.length; j++) h = ((h << 5) + h + token.charCodeAt(j)) | 0;
    h = (h ^ token.length) | 0;
  }
  return (h >>> 0).toString(36);
}

/** 增量快照（服务端 full:false 时的响应形状；delta.messages 是本地缺的尾部切片） */
export interface SessionDeltaSnapshot extends SessionSnapshot {
  full: false;
  delta: { from: number; messages: StoreMessage[] };
}

/**
 * 服务端尾部增量合并（pull 弱网优化，2026-12-07）：把 delta.messages 追加进本地
 * 会话（按消息 id 幂等去重——本端可能已有部分尾部消息），版本/已推表与整包同口径。
 * 与 applyServerSnapshot 的等价性由测试保证（合并结果 ≡ 整包拉取）。
 * 返回 ok:false 时（本地无会话/流式中/delta 畸形/from 越界），sync 层必须回退整包。
 * 注意：不 touch lastActiveAt——与服务端权威口径一致。
 */
export function applyServerDelta(snap: SessionDeltaSnapshot): { ok: boolean; merged?: { id: string; version: number } } {
  const incoming = snap?.session;
  const delta = snap?.delta;
  if (!incoming || typeof incoming.id !== 'string' || snap.full !== false || !delta || !Array.isArray(delta.messages)) {
    return { ok: false };
  }
  const sid = incoming.id;
  const st = useSessionStore.getState();
  const local = st.sessions.find((s) => s.id === sid);
  if (!local) return { ok: false };
  // 流式中的会话不被增量覆盖打断（与 pull 跳过 isStreaming 同口径）
  if (local.messages.some((m) => !isToolCard(m) && m.streaming)) return { ok: false };
  const from = Number(delta.from);
  if (!Number.isInteger(from) || from < 0 || from > local.messages.length) return { ok: false };

  // 摄入归一 + streaming 复位（与 applyServerSnapshot 同一道整形）
  const additions = normalizeMessages(delta.messages.map((m) => ({ ...m, streaming: false })));
  // 按 id 幂等去重：本地已有的（如本端乐观上屏、尚未推成功的尾部消息）不重复
  const localIds = new Set(local.messages.map((m) => m?.id).filter(Boolean));
  const fresh = additions.filter((m) => m?.id && !localIds.has(m.id));
  const mergedMessages = [...local.messages, ...fresh];
  versions[sid] = snap.version;
  // 服务端新增消息回填「已推」表（与 applyServerSnapshot 同口径：拉到即不再重推）
  markPushed(sid, fresh);
  useSessionStore.setState((cur) => ({
    sessions: sortSessions(cur.sessions.map((s) => (s.id === sid ? { ...s, messages: mergedMessages } : s))),
  }));
  return { ok: true, merged: { id: sid, version: snap.version } };
}

/** 懒加载桩会话 id 集合（索引建桩时登记；水合/快照到达即移出）。
 *  「桩」= messages:[] 但服务端有历史——推侧（flushDirty）对空新消息天然跳过，
 *  消费侧（发送/编辑/分叉）经 hydrateSession 先拉全文再动，不会拿空列表覆盖服务端。 */
const stubIds = new Set<string>();

/** 索引桩合并（懒加载，2026-12-11）：服务端索引进来的冷会话摘要转成
 *  messages:[] 的桩会话进列表——列表/搜索/重命名/置顶立即可用，
 *  正文点开时 hydrateSession 按需拉全文。本地已有全文的会话不覆盖。
 *  返回 false = 宿主版本不认桩语义（sync 层回退全量拉取）。 */
export function applyIndexStubs(entries: SessionIndexEntry[]): boolean {
  const st = useSessionStore.getState();
  const have = new Set(st.sessions.map((s) => s.id));
  const fresh = entries.filter((e) => e?.id && !have.has(e.id));
  if (fresh.length === 0) return true;
  const now = Date.now();
  const stubs = fresh.map((e) => ({
    id: e.id,
    title: e.title || '新会话',
    createdAt: e.createdAt || now,
    lastActiveAt: e.updatedAt || now,
    ...(e.pinned ? { pinned: true } : {}),
    messages: [] as StoreMessage[],
  }));
  // 桩也记版本号：后续索引对账（版本一致/更高）不会再把它当冷会话重复处理
  for (const e of fresh) { versions[e.id] = e.version; stubIds.add(e.id); }
  useSessionStore.setState((cur) => ({ sessions: sortSessions([...cur.sessions, ...stubs]) }));
  return true;
}

/** 桩会话水合：点开/发送/分叉前调用——拉服务端全文替换空列表。
 *  在途去重（同 id 并发只发一次）；网络失败保持桩（下次再试），
 *  不入 dirty（无新消息可推，flushDirty 天然跳过）。 */
const hydrating = new Set<string>();
export async function hydrateSession(sessionId: string): Promise<boolean> {
  if (!stubIds.has(sessionId)) return true; // 非桩：无需水合
  if (hydrating.has(sessionId)) return false; // 在途：调用方下次再试
  hydrating.add(sessionId);
  try {
    const res = await pullSession(sessionId);
    if (res.ok) {
      applyServerSnapshot(res.data);
      stubIds.delete(sessionId);
      void cachePutAll([res.data]).catch(() => undefined);
      return true;
    }
    return false; // 网络失败保持桩，下次再试
  } finally {
    hydrating.delete(sessionId);
  }
}

function applyTombstone(id: string): void {  const st = useSessionStore.getState();
  if (!st.sessions.some(s => s.id === id)) return;
  delete versions[id];
  dirty.delete(id);
  useSessionStore.setState({
    sessions: st.sessions.filter(s => s.id !== id),
    activeId: st.activeId === id ? (st.sessions.find(s => s.id !== id)?.id ?? null) : st.activeId,
  });
}

function setSyncStatus(s: SyncStatus): void {
  if (useSessionStore.getState().syncStatus !== s) useSessionStore.setState({ syncStatus: s });
}

function onBootProgress(progress: { done: number; total: number } | null): void {
  if (useSessionStore.getState().bootstrap !== progress) useSessionStore.setState({ bootstrap: progress });
}

function onSyncConflict(info: ConflictInfo): void {
  const st = useSessionStore.getState();
  useSessionStore.setState({ conflicts: { ...st.conflicts, [info.sessionId]: { serverVersion: info.serverVersion } }, syncStatus: 'conflict' });
}

function onRunning(running: Record<string, LoopRunState>): void {
  const cur = useSessionStore.getState().runningLoops;
  // 引用相等即跳过（轮询每 30s 一次，无变化不触发订阅者重渲染）
  if (cur === running) return;
  const a = Object.keys(cur), b = Object.keys(running);
  if (a.length === b.length && a.every((id) => cur[id]?.lastBeat === running[id]?.lastBeat && cur[id]?.phase === running[id]?.phase)) return;
  useSessionStore.setState({ runningLoops: running });
}

/** 初始化同步层（模块加载即执行；登录前 pull 会 401，登录后由轮询/事件补齐） */
function bootstrapSync(): void {
  if (typeof window === 'undefined') return;
  syncHandle = createSync({
    applyServerSnapshot,
    applyServerDelta,
    applyIndexStubs,
    applyTombstone,
    setStatus: setSyncStatus,
    onRunning,
    onBootProgress,
    onConflict: onSyncConflict,
    getState: syncState,
    isStreaming: (id) => {
      const st = useSessionStore.getState();
      return st.sessions.find(s => s.id === id)?.messages.some(m => !isToolCard(m) && m.streaming) ?? false;
    },
  });
  syncHandle.start();
}

/** 初始态：空会话；真实数据由启动引导（IndexedDB 缓存 → 服务端对账）异步填充 */
const initial = { sessions: [] as (ChatSessionShape & { messages: StoreMessage[] })[], activeId: null as string | null };
function loadActiveHint(): string | null {
  try {
    return localStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

function saveActiveHint(id: string | null): void {
  try {
    if (id) localStorage.setItem(ACTIVE_KEY, id);
    else localStorage.removeItem(ACTIVE_KEY);
  } catch { /* 隐私模式忽略 */ }
}

export const useSessionStore = create<SessionState>((set, get) => ({
  sessions: initial.sessions,
  activeId: initial.activeId,
  pending: {},
  versions: {},
  dirty: new Set<string>(),
  syncStatus: 'idle',
  bootstrap: null,
  conflicts: {},
  runningLoops: {},

  createSession: (title, extra) => {
    const id = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    // 新会话默认绑定：用户显式设过「新对话默认使用」才继承，否则跟随全局（undefined）
    const defaultWs = loadWorkspacePrefs().defaultWorkspaceId;
    // 新会话默认模型配置：会话设置面板「记住当前配置」写入；四项与工作区同一口径
    // ——缺省即不注入字段（跟随全局），有值则随会话 JSON 上云、多端一致。
    const defaults = loadSessionDefaults();
    const session = touch({
      id, title: title ?? '新会话', messages: [], createdAt: Date.now(),
      ...(defaultWs ? { workspaceId: defaultWs } : {}),
      ...(defaults.modelRef ? { modelRef: defaults.modelRef } : {}),
      ...(extra?.kind ? { kind: extra.kind } : {}),
      ...(extra?.petId ? { petId: extra.petId } : {}),
      ...(extra?.memoryScope ? { memoryScope: extra.memoryScope } : {}),
    });
    // 桌宠会话不抢占活跃会话：它经窗口桥在桌宠气泡里渲染，切走主面板会话会打断用户当前对话。
    set((st) => ({ sessions: sortSessions([session, ...st.sessions]), activeId: extra?.kind === 'pet' ? st.activeId : id }));
    if (extra?.kind !== 'pet') saveActiveHint(id);
    versions[id] = versions[id] ?? 0;
    // 新建会话落档：meta 端点建壳（服务端 upsert）；消息此后走 /messages 增量
    pushMetaNow(id, {
      title: session.title,
      ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
      ...(session.modelRef ? { modelRef: session.modelRef } : {}),
      ...(session.kind ? { kind: session.kind } : {}),
      ...(session.petId ? { petId: session.petId } : {}),
      ...(session.memoryScope ? { memoryScope: session.memoryScope } : {}),
    });
    return id;
  },

  forkSession: (sessionId, msgId, title) => {
    const st = get();
    const src = st.sessions.find((s) => s.id === sessionId);
    if (!src) return null;
    const idx = src.messages.findIndex((m) => m.id === msgId);
    if (idx < 0) return null;
    const id = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    // 复制语义：深拷贝分叉点前的全部消息（含工具卡/块），streaming 复位
    const msgs = src.messages.slice(0, idx + 1).map((m) => ({ ...m, streaming: false }));
    const session = touch({
      ...src,
      id,
      title: title?.trim() || `${src.title} · 分叉`,
      messages: msgs,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      pinned: undefined, // 分叉不继承置顶：置顶是人工表态，新会话自己重新挣
      forkFromSessionId: src.id,
      forkAtMsgId: msgId,
    });
    set((cur) => ({ sessions: sortSessions([session, ...cur.sessions]) }));
    saveActiveHint(id);
    versions[id] = versions[id] ?? 0;
    // 落档：meta 建壳（含溯源字段）+ 全量消息推（分叉的消息 id 与源一致，
    // 服务端 /messages 键=消息 id 幂等，各会话档独立存储，跨会话不冲突）
    pushMetaNow(id, {
      title: session.title,
      ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
      ...(session.linkedWorkspaceIds?.length ? { linkedWorkspaceIds: session.linkedWorkspaceIds } : {}),
      ...(session.modelRef ? { modelRef: session.modelRef } : {}),
      forkFromSessionId: src.id,
      forkAtMsgId: msgId,
    });
    void pushMessages(id, session.messages).then((res) => {
      if (res.ok) { versions[id] = res.data.version; markPushed(id, session.messages); }
      else dirty.add(id); // 失败保 dirty，下轮 flushDirty 增量重推
    }).catch(() => { dirty.add(id); });
    return id;
  },

  setActive: (id) => {
    set({ activeId: id });
    saveActiveHint(id); // 本机 UI 态：刷新后恢复正开着的会话
    scheduleSync();
    void hydrateSession(id).catch(() => undefined); // 懒加载：点开桩会话按需拉全文
    // 跨设备实时查看：目标会话在执行中（服务端 running 表）→ 建立 live overlay 订阅
    void openLiveIfNeeded(id).catch(() => undefined);
  },

  renameSession: (id, title) => {
    set((st) => ({ sessions: sortSessions(st.sessions.map((s) => (s.id === id ? touch({ ...s, title }) : s))) }));
    pushMetaNow(id, { title });
  },

  togglePinSession: (id) => {
    set((st) => ({ sessions: sortSessions(st.sessions.map((s) => (s.id === id ? touch({ ...s, pinned: !s.pinned }) : s))) }));
    const pinned = get().sessions.find((s) => s.id === id)?.pinned;
    if (pinned !== undefined) pushMetaNow(id, { pinned });
  },

  setSessionWorkspace: (id, workspaceId) => {
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) => {
        if (s.id !== id) return s;
        // 主目录与关联目录互斥：新主目录从关联列表里剔除，避免同一目录两种语义
        const linked = (s.linkedWorkspaceIds ?? []).filter((x) => x !== workspaceId);
        return touch({
          ...s,
          workspaceId,
          ...(linked.length !== (s.linkedWorkspaceIds ?? []).length ? { linkedWorkspaceIds: linked } : {}),
        });
      })),
    }));
    pushMetaNow(id, { workspaceId });
  },

  setSessionLinkedWorkspaces: (id, linked) => {
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) => (s.id === id ? touch({ ...s, linkedWorkspaceIds: linked }) : s))),
    }));
    pushMetaNow(id, { linkedWorkspaceIds: linked });
  },

  setSessionMeta: (id, patch) => {
    set((st) => ({ sessions: sortSessions(st.sessions.map((s) => (s.id === id ? touch({ ...s, ...patch }) : s))) }));
    pushMetaNow(id, patch);
  },

  setSessionModelRef: (id, patch) => {
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) => {
        if (s.id !== id) return s;
        // undefined=显式删除键（而不是留一个 undefined 值），JSON 落盘形态一致
        const ref: ModelRef = { ...(s.modelRef ?? {}) };
        for (const field of Object.keys(patch) as (keyof ModelRef)[]) {
          const value = patch[field];
          if (value === undefined) delete ref[field];
          else (ref as Record<string, string>)[field] = value;
        }
        return touch({ ...s, ...(Object.keys(ref).length ? { modelRef: ref } : { modelRef: undefined }) });
      })),
    }));
    // meta 增量推（全量 modelRef 覆盖；清空后推空对象=服务端建壳/浅覆盖语义下的「清空」）
    const ref = get().sessions.find((s) => s.id === id)?.modelRef;
    pushMetaNow(id, { modelRef: ref ?? {} });
  },

  setSessionThinking: (id, level) => {
    const value = level === 'auto' ? undefined : level;
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) => (
        s.id === id ? touch({ ...s, thinking: value }) : s
      ))),
    }));
    // undefined 键经 JSON 序列化被省略 → 服务端浅覆盖语义下回到「跟随模型默认」
    pushMetaNow(id, { thinking: value });
  },

  deleteSession: (id) => {
    set((st) => {
      const sessions = st.sessions.filter((s) => s.id !== id);
      const { [id]: _dropped, ...pending } = st.pending;
      const { [id]: _v, ...versionsRest } = st.versions;
      const { [id]: _c, ...conflictsRest } = st.conflicts;
      return {
        sessions,
        pending,
        versions: versionsRest,
        conflicts: conflictsRest,
        activeId: st.activeId === id ? (sessions[0]?.id ?? null) : st.activeId,
      };
    });
    if (get().activeId) saveActiveHint(get().activeId); // 删的是正开会话：提示键同步前移
    else saveActiveHint(null);
    delete versions[id];
    dirty.delete(id);
    void deleteSessionRemote(id)
      .then(() => cacheDelete(id)) // 镜像同步清理（v0.2）：软删除后本地镜像不留残影
      .catch(() => undefined);
  },

  appendMessage: (sessionId, msg) => {
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) => (s.id === sessionId ? touch({ ...s, messages: [...s.messages, msg] }) : s))),
    }));
    dirty.add(sessionId);
    scheduleSync();
  },

  updateMessage: (sessionId, msgId, patch) => {
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) =>
        s.id === sessionId
          ? touch({ ...s, messages: s.messages.map((m) => (m.id === msgId ? ({ ...m, ...patch } as StoreMessage) : m)) })
          : s,
      )),
    }));
    dirty.add(sessionId);
    scheduleSync(); // 防抖：流式高频更新只会落一次（推送也只落一次）
  },

  truncateMessagesBefore: (sessionId, msgId) => {
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) => {
        if (s.id !== sessionId) return s;
        const idx = s.messages.findIndex((m) => m.id === msgId);
        if (idx < 0) return s;
        return touch({ ...s, messages: s.messages.slice(0, idx) });
      })),
    }));
    dirty.add(sessionId);
    scheduleSync();
  },

  appendAssistantBlock: (sessionId, msgId, block) => {
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) => {
        if (s.id !== sessionId) return s;
        return touch({
          ...s,
          messages: s.messages.map((m) => {
            if (m.id !== msgId) return m;
            const cur = m as AssistantBlockMessage;
            const blocks = cur.blocks ?? [];
          // delta 语义：text 块追加进末尾 text 块（无则新建）——工具块之后的 delta
            // 自然开新 text 块，交错时序天然保序
            if (block.type === 'text') {
              const last = blocks[blocks.length - 1];
              if (last && last.type === 'text') {
                return {
                  ...cur,
                  blocks: [...blocks.slice(0, -1), { type: 'text' as const, text: last.text + block.text }],
                  content: (cur.content ?? '') + block.text, // content 镜像（历史映射/兼容消费）
                };
              }
              return { ...cur, blocks: [...blocks, block], content: (cur.content ?? '') + block.text };
            }
            // thinking 块同构合并（进末尾 thinking 块，无则新建）；不进 content 镜像——
            // content 只承载可见正文，思考文本不参与历史映射与 ai-events 统计
            if (block.type === 'thinking') {
              const last = blocks[blocks.length - 1];
              if (last && last.type === 'thinking') {
                return {
                  ...cur,
                  blocks: [...blocks.slice(0, -1), { type: 'thinking' as const, text: last.text + block.text }],
                };
              }
              return { ...cur, blocks: [...blocks, block] };
            }
            // 非 text 块按自身类型入列：tool 卡做体积裁剪，interactive/artifact 卡原样保留，
            // notice/truncated 为纯文本轻块
            const next: AsstBlock =
              block.type === 'tool'
                ? { type: 'tool', card: trimCard(block.card) }
                : block.type === 'interactive'
                  ? { type: 'interactive', card: block.card }
                  : block.type === 'notice'
                    ? { type: 'notice', text: block.text }
                    : block.type === 'truncated'
                      ? { type: 'truncated', text: block.text }
                      : { type: 'artifact', card: block.card };
            return { ...cur, blocks: [...blocks, next] };
          }),
        });
      })),
    }));
    dirty.add(sessionId);
    scheduleSync();
  },

  replaceAssistantBlocks: (sessionId, msgId, blocks) => {
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) => {
        if (s.id !== sessionId) return s;
        return touch({
          ...s,
          messages: s.messages.map((m) => {
            if (m.id !== msgId) return m;
            const cur = m as AssistantBlockMessage;
            if (!cur.blocks) return m; // 无块状结构（未挂载/非 assistant 块消息）不整包替换
            // 类型归一与 appendAssistantBlock 一致：tool 卡做体积裁剪，其余原样
            const next: AsstBlock[] = blocks.map((b) =>
              b.type === 'tool' ? { type: 'tool', card: trimCard(b.card) } : b,
            );
            // content 重算为 text 块拼接（镜像语义与 appendAssistantBlock 增量路径一致）
            const content = next.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('');
            return { ...cur, blocks: next, content };
          }),
        });
      })),
    }));
    dirty.add(sessionId);
    scheduleSync();
  },

  patchAssistantToolBlock: (sessionId, msgId, callId, patch) => {
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) => {
        if (s.id !== sessionId) return s;
        return touch({
          ...s,
          messages: s.messages.map((m) => {
            if (m.id !== msgId) return m;
            const cur = m as AssistantBlockMessage;
            if (!cur.blocks) return m;
            return {
              ...cur,
              blocks: cur.blocks.map((b) =>
                b.type === 'tool' && b.card.callId === callId ? { type: 'tool' as const, card: { ...b.card, ...patch } } : b,
              ),
            };
          }),
        });
      })),
    }));
    dirty.add(sessionId);
    scheduleSync();
  },

  patchAssistantInteractiveBlock: (sessionId, msgId, callId, patch) => {
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) => {
        if (s.id !== sessionId) return s;
        return touch({
          ...s,
          messages: s.messages.map((m) => {
            if (m.id !== msgId) return m;
            const cur = m as AssistantBlockMessage;
            if (!cur.blocks) return m;
            return {
              ...cur,
              blocks: cur.blocks.map((b) =>
                b.type === 'interactive' && b.card.callId === callId
                  ? { type: 'interactive' as const, card: { ...b.card, ...patch } }
                  : b,
              ),
            };
          }),
        });
      })),
    }));
    dirty.add(sessionId);
    scheduleSync();
  },

  expirePendingApprovals: (sessionId) => {
    set((st) => ({
      sessions: sortSessions(st.sessions.map((s) => {
        if (s.id !== sessionId) return s;
        let touched = false;
        const messages = s.messages.map((m) => {
          // 新版：assistant.blocks 内的 awaiting 工具块
          if (hasBlocks(m)) {
            let changed = false;
            const blocks = m.blocks.map((b) => {
              if (b.type === 'tool' && b.card.status === 'awaiting') {
                touched = true; changed = true;
                return { type: 'tool' as const, card: { ...b.card, status: 'denied' as const, decision: 'deny' as const } };
              }
              return b;
            });
            return changed ? { ...m, blocks } : m;
          }
          // 旧版：独立 tool 卡消息
          if (isToolCard(m) && m.tool.status === 'awaiting') {
            touched = true;
            return { ...m, tool: { ...m.tool, status: 'denied', decision: 'deny' } } as StoreMessage;
          }
          return m;
        });
        return touched ? touch({ ...s, messages }) : s;
      })),
    }));
    dirty.add(sessionId); // 无 awaiting 时多标一次脏成本可忽略；换取不再复制 touched 判定
    scheduleSync();
  },

  enqueue: (sessionId, item) => {
    set((st) => ({ pending: { ...st.pending, [sessionId]: [...(st.pending[sessionId] ?? []), item] } }));
  },

  shiftPending: (sessionId) => {
    const q = get().pending[sessionId] ?? [];
    if (q.length === 0) return null;
    const [first, ...rest] = q;
    set((st) => ({ pending: { ...st.pending, [sessionId]: rest } }));
    return first;
  },

  updatePending: (sessionId, itemId, patch) => {
    set((st) => ({
      pending: {
        ...st.pending,
        [sessionId]: (st.pending[sessionId] ?? []).map((it) => (it.id === itemId ? { ...it, ...patch } : it)),
      },
    }));
  },

  removePending: (sessionId, itemId) => {
    set((st) => ({
      pending: { ...st.pending, [sessionId]: (st.pending[sessionId] ?? []).filter((it) => it.id !== itemId) },
    }));
  },

  clearPending: (sessionId) => {
    set((st) => ({ pending: { ...st.pending, [sessionId]: [] } }));
  },
}));

/** 页面卸载前尽力推送脏会话（防抖窗口内的最后一次改动不丢；fire-and-forget，不阻塞卸载） */
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    void flushDirty();
  });
}

/** ---- runner 编排占用标记（会话档单一权威化，2026-11-26） ----
 *  startRunnerRun 成功（编排接入服务端）即 markRunnerOwned：此后本端对该会话的
 *  消息变更只渲染不落档（服务端 agent-runner 直写 chat-store，是唯一权威）。
 *  message.done / stream.error / 中断时 unmarkRunnerOwned——settled 后服务端已写完
 *  本轮产物，本端恢复「未占用」态；残留的 dirty（流式期间累积的镜像块标记）会被
 *  下一轮 flushDirty 跳过吗？不会——unmark 后 flushDirty 会把这些消息当「新消息」推。
 *  所以 unmark 同时清掉该会话的 dirty 与 pushedMsgIds 对齐（以服务端档案为准，
 *  下一次 pull 对账回填）。
 */
export function markRunnerOwned(sessionId: string): void {
  runnerOwned.add(sessionId);
}

export function unmarkRunnerOwned(sessionId: string): void {
  if (!runnerOwned.delete(sessionId)) return;
  // 本端在编排期间累积的镜像块不推服务端（服务端 runner 已写）：
  // 清 dirty + 对齐 pushedMsgIds（以服务端档案为准，等 pull 对账）
  dirty.delete(sessionId);
  const st = useSessionStore.getState();
  const session = st.sessions.find((s) => s.id === sessionId);
  if (session) markPushed(sessionId, session.messages);
}

/**
 * 冲突决策：用户选「覆盖服务端」后调用——以本地当前会话强制 PUT（force=true）。
 * 服务端版本被本地取代，冲突提示清除。
 */
export async function forceOverrideServer(sessionId: string): Promise<void> {
  const st = useSessionStore.getState();
  const session = st.sessions.find((s) => s.id === sessionId);
  if (!session || !syncHandle) return;
  setSyncStatus('syncing');
  const res = await pushSession(sessionId, session, versions[sessionId] ?? 0, true);
  if (res.ok) {
    versions[sessionId] = res.data.version;
    dirty.delete(sessionId);
    const { [sessionId]: _c, ...rest } = useSessionStore.getState().conflicts;
    useSessionStore.setState({ conflicts: rest, syncStatus: 'idle' });
  } else {
    setSyncStatus('offline');
  }
}

/** 冲突决策：用户选「以服务端为准」——丢弃本地未推送修改，重拉服务端全文 */
export async function acceptServerVersion(sessionId: string): Promise<void> {
  dirty.delete(sessionId);
  const snap = await pullSession(sessionId);
  if (snap.ok) {
    applyServerSnapshot(snap.data);
    // 镜像写通：决策后的服务端版本也落本地镜像（与 pull/push 路径同一语义）
    void cachePutAll([{ ...snap.data, active: useSessionStore.getState().activeId === sessionId }]).catch(() => undefined);
    const { [sessionId]: _c, ...rest } = useSessionStore.getState().conflicts;
    useSessionStore.setState({ conflicts: rest, syncStatus: 'idle' });
  } else {
    setSyncStatus('offline');
  }
}

/** 主动拉一次服务端对账（发送消息后等场景可调用；平时由 30s 轮询覆盖） */
export async function pullNow(): Promise<void> {
  if (syncHandle) await syncHandle.pullNow();
}

/** 侧栏手动刷新：立即对账（pull 索引/增量 + running 表刷新）。返回是否触发了同步。 */
export async function refreshNow(): Promise<boolean> {
  if (!syncHandle) return false;
  await syncHandle.pullNow();
  return true;
}

/** 启动：IndexedDB 缓存秒开（含 activeId 恢复）→ 服务端对账。旧 localStorage 只提示不迁移（R5）。 */
void (async () => {
  if (typeof window === 'undefined') return;
  // 旧库存在性提示（一次性；不读取内容、不迁移——多设备版以服务端为权威）
  let legacyHint = '';
  try {
    if (localStorage.getItem(STORAGE_KEY)) {
      legacyHint = '检测到本机旧版对话数据（localStorage）；多设备同步版以服务端为准，旧数据未迁移。';
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch { /* 隐私模式忽略 */ }
  const cached = await cacheGetAll();
  if (cached.length > 0) {
    const sessions = sortSessions(cached.map(e => ({
      ...e.session,
      messages: normalizeMessages((e.session.messages ?? []).map(m => ({ ...m, streaming: false }))),
    })));
    for (const e of cached) versions[e.session.id] = e.version;
    // activeId 恢复（spec v0.2）：本机 UI 态键优先（刷新前正开着的会话）；
    // 键缺失/指向已不存在的会话时回退最新会话。刷新后不再落回欢迎页。
    // house-*/pet 会话不参与恢复（角色上下文档/桌宠专属——恢复它们会导致
    // 用户刷新后落在不可绑定、不可正常对话的角色会话上，2026-12-04 实测教训）。
    const userSessions = sessions.filter((s) => !String(s.id ?? '').startsWith('house-') && s.kind !== 'pet');
    const hint = loadActiveHint();
    const hinted = hint ? userSessions.find((s) => s.id === hint) : undefined;
    const restoredActive = hinted?.id ?? userSessions[0]?.id ?? null;
    useSessionStore.setState({
      sessions,
      activeId: restoredActive,
    });
  }
  bootstrapSync();
  if (legacyHint) console.info(`[chat-lite] ${legacyHint}`);
})();


/** 登录成功后立即对账（auth-changed 触发）：冷启动时的首轮 pull 若在登录前发生只会拿到
 *  401 并回落到 30s 轮询——新设备/新浏览器首登后会话列表要空等半分钟才出现。 */
export function syncPullNow(): void {
  void syncHandle?.pullNow();
}

export function activeSession(): (ChatSessionShape & { messages: StoreMessage[] }) | undefined {
  const { sessions, activeId } = useSessionStore.getState();
  return sessions.find((s) => s.id === activeId);
}
