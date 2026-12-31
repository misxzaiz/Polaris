/**
 * 领域类型。核心层（core/）只依赖这些类型与浏览器/Node 都有的全局对象，
 * 因此同一份代码既能被 node:test 直接跑，也能打进 App。
 */

// ---------- 用户输入 ----------

export interface TextPart {
  type: 'text';
  text: string;
}
/** 图片：base64（不带 data: 前缀），发送时自动落盘临时文件并记录 tempPath */
export interface ImagePart {
  type: 'image';
  mime: string;
  data: string;
  name?: string;
  tempPath?: string;
}
/** 文件：文本类带 text；二进制类可带 base64 data；发送时自动落盘临时文件并记录 tempPath */
export interface FilePart {
  type: 'file';
  name: string;
  mime: string;
  size: number;
  text?: string;
  data?: string;
  tempPath?: string;
}
export type UserContent = string | Array<TextPart | ImagePart | FilePart>;

// ---------- 模型引用 ----------

export type ThinkingEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'max';

export interface ModelRef {
  providerId: string;
  modelId: string;
  effort?: ThinkingEffort | null;
}

// ---------- 上下文透视与压缩 ----------

export interface Usage {
  /** 最新一步上下文输入 token（代表当前窗口占用） */
  promptTokens?: number;
  /** 本轮所有工具步骤累计输入 token（与累计 cacheReadTokens 同分母，供台账与累计缓存命中率计算） */
  totalPromptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** 单轮详细用量记录 */
export interface UsageRecord {
  at: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  tps: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  estimated?: boolean;
  model?: string;
}

/** 单次摘要压缩记录 */
export interface CompactRecord {
  at: number;
  removedMessages: number;
  tokensBefore: number;
  tokensAfter: number;
  summary: string;
}

/** 会话级上下文压缩策略 */
export interface CtxPolicy {
  autoCompact: boolean;
  /** 触发阈值（0.50 ~ 0.95，默认 0.75） */
  threshold: number;
  /** 保留最近消息条数（2 ~ 20，默认 6） */
  keepRecent: number;
}

/** 会话级非破坏压缩状态（界面历史完整保留，发给模型时用 summary 替代 beforeMsgId 之前的早期消息） */
export interface SessionCompactState {
  summary: string;
  /** 被摘要覆盖的最后一条消息 ID（含该条及之前均用 summary 替代） */
  coveredUntilMsgId: string;
  records: CompactRecord[];
  exhausted?: boolean;
  roundsSinceCompact?: number;
}

// ---------- 交互表单卡片 ----------

export interface InteractiveField {
  name: string;
  label: string;
  type?: 'text' | 'textarea' | 'number' | 'select' | 'checkbox' | 'date';
  options?: string[];
  placeholder?: string;
  required?: boolean;
  defaultValue?: string | number | boolean;
}

export interface InteractiveCardPayload {
  callId: string;
  kind: 'question' | 'form' | 'confirm';
  title: string;
  description?: string;
  options?: string[];
  multiple?: boolean;
  fields?: InteractiveField[];
  status: 'awaiting' | 'answered';
  answer?: Record<string, unknown>;
}

// ---------- 对话 ----------

export type ToolStatus = 'running' | 'done' | 'error' | 'denied';

/** 工具带回的图片（base64，不带 data: 前缀）：既显示在工具卡里，也会回灌给支持看图的模型 */
export interface ToolImage {
  mime: string;
  data: string;
}

export interface MapRouteData {
  polyline?: string;
  distanceMeters?: number;
  durationSec?: number;
  mode?: 'driving' | 'walking' | 'transit';
  summary?: string;
  steps?: string[];
}

export interface CardActionItem {
  label: string;
  prompt?: string;
  value?: string;
  style?: 'primary' | 'soft';
}

/** 内嵌可交互卡片数据。kind 决定渲染器；支持插件与 AI 扩展 */
export interface ToolCardData {
  kind: 'map' | 'kv' | 'gallery' | 'iframe' | 'html' | 'panel' | 'actions' | 'interactive' | 'image' | 'media';
  title: string;
  data: {
    markers?: Array<{ name: string; lat: number; lon: number; gcj?: boolean; address?: string }>;
    route?: MapRouteData;
    entries?: Array<{ label: string; value: string }>;
    images?: Array<{ url: string; caption?: string; prompt?: string }>;
    mediaItems?: Array<{
      id: string;
      kind: 'image' | 'video' | 'audio' | 'sheet' | 'pdf' | 'text' | 'archive' | 'apk' | 'other';
      title: string;
      name: string;
      ext: string;
      mime: string;
      bytes: number;
      tempPath?: string;
      url?: string;
      sheets?: Array<{ name: string; headers: string[]; rows: string[][] }>;
      textPreview?: string;
      textTruncated?: boolean;
      zipEntries?: Array<{ name: string; size: number; dir: boolean }>;
      zipTotal?: number;
      ttsText?: string;
      voice?: string;
      poster?: string;
    }>;
    src?: string;
    height?: number;
    html?: string;
    appId?: string;
    saved?: boolean;
    templateId?: string;
    panelId?: string;
    pluginId?: string;
    initialData?: unknown;
    /** true 时忽略视口懒挂载，立即激活组件（供 panel_act 实时原位挂载后立即执行动作） */
    eager?: boolean;
    props?: Record<string, unknown>;
    actions?: CardActionItem[];
    interactive?: InteractiveCardPayload;
  };
}

export interface ToolTrace {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** 流式参数原文（供 render_html 等在生成途中实时预览） */
  argsText?: string;
  status: ToolStatus;
  result?: string;
  startedAt?: number;
  durationMs?: number;
  image?: ToolImage;
  card?: ToolCardData;
}

export type MsgBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool'; trace: ToolTrace };

export type StopReason = 'done' | 'cancelled' | 'max_steps' | 'error';

export interface Msg {
  id: string;
  role: 'user' | 'assistant';
  at: number;
  content: UserContent;
  reasoning?: string;
  tools?: ToolTrace[];
  blocks?: MsgBlock[];
  usage?: Usage;
  /** 本条助手回复耗时（用于精确计算 tok/s） */
  durationMs?: number;
  /** 本条助手回复实际使用的模型名 */
  modelId?: string;
  error?: string;
  stopped?: StopReason;
  /** 本条回复的 AI 调用摘要；详情在 ai_traces store */
  aiTrace?: AiTurnTrace;
}

export type AiCallKind = 'agent_step' | 'auto_continue' | 'no_tool_summary' | 'context_compact' | 'auxiliary';

export interface AiToolTraceSummary {
  callId: string;
  name: string;
  status: ToolStatus;
  durationMs?: number;
  argsRaw: string;
  parsed: boolean;
  resultPreview: string;
  error?: string;
}

export interface AiCallTraceSummary {
  callId: string;
  kind: AiCallKind;
  step: number;
  providerId: string;
  modelId: string;
  protocol: 'openai' | 'anthropic';
  startedAt: number;
  durationMs: number;
  finishReason: string | null;
  streamIncomplete: boolean;
  toolCallCount: number;
  textPreview: string;
  reasoningPreview: string;
  tools: AiToolTraceSummary[];
  error?: string;
}

export interface AiTurnTrace {
  version: 1;
  turnId: string;
  messageId: string;
  callCount: number;
  toolCallCount: number;
  stopped: StopReason;
  hasError: boolean;
  streamIncomplete: boolean;
  lengthTruncated: boolean;
  calls: AiCallTraceSummary[];
}

export interface AiRawSseEvent {
  event?: string;
  data: string;
}

export interface AiTraceModelResult {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  streamIncomplete?: boolean;
}

export interface AiCallTraceDoc {
  id: string;
  sessionId: string;
  messageId: string;
  callId: string;
  kind: AiCallKind;
  step: number;
  providerId: string;
  modelId: string;
  protocol: 'openai' | 'anthropic';
  startedAt: number;
  durationMs: number;
  request: {
    url: string;
    method: string;
    bodyRaw: string;
    /** 脱敏模式下 bodyRaw 被清空，此字段保留原文长度用于诊断 */
    bodyRawLength?: number;
    toolNames: string[];
    headerNames: string[];
  };
  response: {
    httpStatus: number;
    rawEvents: AiRawSseEvent[];
    normalized: {
      text: string;
      reasoning: string;
      toolCalls: ToolCall[];
      finishReason: string | null;
      usage?: Usage;
      streamIncomplete?: boolean;
    };
  };
  execution?: {
    toolName: string;
    status: ToolStatus;
    argsRaw: string;
    resultRaw: string;
    durationMs?: number;
    error?: string;
  };
}

export interface SessionDoc {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: Msg[];
  providerId?: string;
  modelRef?: ModelRef;
  pinned?: boolean;
  /** 非破坏上下文摘要压缩状态 */
  compact?: SessionCompactState;
  /** 本会话上下文压缩策略覆盖 */
  ctxPolicy?: CtxPolicy;
  /** 本会话 EMA tokPerChar 学习值 */
  tokPerChar?: number;
  /** 本会话是否处于共视互动带学模式 */
  studyMode?: boolean;
  /** 本会话工作模式：general=全能默认，computer=电脑专注模式（收敛工具与提示词、提升默认轮数） */
  workMode?: 'general' | 'computer';
  /** 本会话优先使用的电脑工作区别名（空表示沿用全局默认工作区） */
  computerWorkspace?: string;
}

export interface SessionMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  count: number;
  preview: string;
  providerId?: string;
  modelRef?: ModelRef;
  pinned?: boolean;
  studyMode?: boolean;
  workMode?: 'general' | 'computer';
}

/** 持久化 HTML 小应用 / 产物（存 IndexedDB artifacts store） */
export interface ArtifactDoc {
  id: string;
  title: string;
  html: string;
  createdAt: number;
  updatedAt: number;
  version: number;
  pinned?: boolean;
  sessionId?: string;
  /** 若由交互面板模板生成，记录模板 ID 与纯数据，方便二次秒改与展示 */
  templateId?: string;
  templateData?: Record<string, unknown>;
}

/** 本地画廊图片条目（纯手机端生图落盘 IndexedDB，零电脑依赖） */
export interface GalleryItemDoc {
  id: string;
  /** data:image/png;base64,... */
  dataUrl: string;
  scene: string;
  prompt: string;
  model?: string;
  ref?: string;
  at: number;
}

/** 本地形象图参考条目 */
export interface GalleryPersonaDoc {
  id: string;
  name: string;
  dataUrl: string;
  at: number;
}

// ---------- 模型线路（OpenAI 兼容格式） ----------

export interface WireToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export type WireContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | WireContentPart[] | null;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  argsText: string;
}
