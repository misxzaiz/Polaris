import { composerDrafts } from './composerDrafts.ts';
/**
 * 应用控制器（v1.2 深度重构版）：
 * - 多会话并发流式（turns / aborts / queuedBySession / novelBySession 按 sessionId 严格隔离）；
 * - 真实上下文窗口（以模型 maxInputTokens 为唯一分母）+ EMA 估算 + 自动/手动非破坏摘要压缩；
 * - 真正挂起等待的交互表单闭环（interactive 工具：question/form/confirm）；
 * - 纯手机直连画图模型的本地动态画廊引擎（零电脑服务依赖，含形象图参考、定时生图、场景队列、分片排图、draw 工具）；
 * - 统一沙箱插件/应用运行时支持（受控 polaris.http 代理 + polaris.callTool + 私有 KV）。
 */
import { createStore, type Store } from './store.ts';
import { BridgeError, detectBridge, describeError, type DeviceInfo, type EventCursor, type HostEvent, type NativeBridge, type RelayRequest } from '../core/bridge.ts';
import {
  buildCapabilities,
  extractCommandPrefix,
  makeApprovalPolicy,
  type Capability,
  type CapStatus,
} from '../core/capabilities.ts';
import { panelRuntime } from '../core/panel-runtime.ts';
import { buildTerminalCapability } from '../core/terminal-capability.ts';
import { TerminalService } from '../core/terminal.ts';
import { PHONE_FULL } from '../core/build-flags.ts';
import { buildExtendedCapabilities, type ConfigSnapshot } from '../core/self-ops.ts';
import {
  isPrivateUrl,
  isTrustedLocalHost,
  pluginToCapability,
  validateManifest,
  type PluginManifest,
  type PluginPermission,
  type StorageToolSpec,
} from '../core/plugins.ts';
import {
  createComputerClient,
  pairWithCode,
  validateComputerAddress,
  type ComputerClient,
  type ComputerInfo,
  type ComputerProjectDoc,
} from '../core/computer.ts';
import { runAgentLoop, toToolSpec, type LoopResult, type ToolDef } from '../core/loop.ts';
import {
  buildActiveModelTools,
  buildCapDirectoryPrompt,
  resolveCapToolCall,
  type CapExposure,
  type CapRouterContext,
} from '../core/cap-router.ts';
import { buildSystemPrompt, buildTurnTimeNote } from '../core/prompt.ts';
import { chat as chatOpenai, listModels, ModelError, type ChatOptions, type ChatResult } from '../core/providers/openai.ts';
import { chat as chatAnthropic } from '../core/providers/anthropic.ts';
import { providerKeyPool, runWithKeyFailover } from '../core/provider-keys.ts';
import {
  buildAutoFlowExtraSystemParts,
  cleanSummaryText,
  getAutoFlowPreset,
  pickFlowCue,
  shouldTriggerFlowByWatermark,
  type AutoFlowPhase,
  type AutoFlowPresetId,
  type AutoFlowTriggerMode,
} from '../core/auto-flow.ts';
import { synthesizeExternalTts, type TtsProviderConfig } from '../core/tts.ts';
import { PhoneVoicePlayer, type VoicePlayerSnapshot } from './voicePlayer.ts';
import {
  clampCtxPolicy,
  compactWireMessages,
  estimateWirePayload,
  learnTokPerChar,
  selectMsgCompactCut,
  serializeWireMessage,
  summarizeWireSlice,
} from '../core/context-compact.ts';
import {
  GLOBAL_MEMORY_SCOPE,
  InMemoryMemoryRepo,
  MemoryDreamer,
  MemoryStore,
  assembleForConsumer,
  assembleMemory,
  type AssembledMemory,
  type MemoryConsumer,
  type MemoryExportPayload,
  type MemoryItem,
  type MemoryRepo,
  type MemorySnapshot,
  type SaveMemoryInput,
  type SaveMemoryResult,
} from '../core/memory/index.ts';
import { generateImages } from '../core/image-gen.ts';
import { base64ToBytes, downsampleToPcm16, encodePcm16ToWav, transcribeAudio } from '../core/stt.ts';
import { VoiceStreamSession, type VoiceAudioSlice } from '../core/voice-stream.ts';
import {
  LEDGER_NS,
  addBillToKv,
  addBillsToKv,
  buildLedgerTool,
  computeStats,
  currentMonth,
  deleteBillFromKv,
  loadLedgerSettings,
  loadMonthBills,
  toCsv,
} from '../core/ledger.ts';
import { TOKEN_LEDGER_NS, loadMonthTokenSummary, recordTokenUsage } from '../core/token-ledger.ts';
import {
  TRANSLATE_NS,
  buildTranslateTool,
  runTranslate,
  runTranslateBatch,
  splitReadableBlocks,
  type BatchTranslateItem,
  type BatchTranslateResult,
  type TranslateDeps,
  type TranslateHistoryItem,
} from '../core/translate.ts';
import { runPolishRounds, type PolishDirection } from '../core/promptPolish.ts';
import { htmlToText } from '../core/htmltext.ts';
import { SUGGESTIONS_NS, buildSuggestionsTool, loadSuggestionPool, saveSuggestionPool } from '../core/suggestions.ts';
import {
  FOLLOWUP_MAX_TOKENS,
  FOLLOWUP_RECENT_MAX,
  FOLLOWUP_TIMEOUT_MS,
  buildFollowupPrompt,
  buildInlineFollowupInstructionParts,
  extractInlineFollowup,
  parseFollowupItems,
  resolveFollowupModel,
  shouldTriggerFollowup,
  shouldUseInlineFollowup,
  stripFollowupFromResult,
  type FollowupState,
} from '../core/followup.ts';
import { BUILTIN_PANELS } from './panels/registry.ts';
import {
  BROWSER_KV_NS,
  EMPTY_WEB_BROWSER,
  buildBrowserTools,
  normalizeBrowserTarget,
  type BrowserHistoryEntry,
  type BrowserViewMode,
  type ParsedBrowserTarget,
  type WebBrowserState,
} from '../core/browser.ts';
import {
  TEMP_FILES_NS,
  buildTempFilesTool,
  clearTempFiles,
  deleteTempFile,
  listTempFiles,
  readTempFile,
  saveTempFile,
  type TempFileContent,
  type TempFileMeta,
  type TempFileSource,
} from '../core/temp-files.ts';
import { buildLookTool, describeActiveVisionModel, runVisionLook } from '../core/vision.ts';
import {
  buildMediaTools,
  buildXlsxBytes,
  bytesToBase64 as mediaBytesToBase64,
  base64ToBytes as mediaBase64ToBytes,
  parseDelimitedTable,
  parseXlsxBytes,
  sheetToCsv,
  type SheetTabData,
} from '../core/media.ts';
import {
  MAX_AUTO_BACKUP_BYTES,
  PET_ASSETS_NS,
  PET_ASSET_PREFIX,
  collectPetAssetUrls,
  countCustomPetCharacters,
  detectStorageAnomaly,
  hasCustomizedPetBundle,
  isStoredAssetUrl,
  loadDataSentinel,
  markSessionsExplicitlyCleared,
  normalizePetAssetRel,
  rewritePetAssetUrls,
  shouldAllowAutoBackup,
  toPetAssetPath,
  updateDataSentinel,
  type InitErrorDetail,
  type NativeBackupEntry,
  type StorageAnomalyInfo,
  type StorageHealthInfo,
} from '../core/backup.ts';
import { serializeBackupWithSizeGuardAsync } from '../core/backup-serialize.ts';
import {
  PET_NS,
  buildAnimeSpriteGenPrompt,
  buildPetSystemPromptParts,
  buildPetTools,
  loadPetBundle,
  removeCharacterFromBundle,
  restoreDefaultSeedsInBundle,
  savePetCharacters,
  savePetCustomMotions,
  savePetCustomParts,
  savePetCustomRigs,
  savePetPrefs,
  savePetRules,
} from '../core/pet.ts';
import { autoCutoutSpriteDataUrl, blendFaceVariantDataUrl } from '../core/pet-cutout.ts';
import { DEFAULT_CHIBI_HEAD_RATIO, DEFAULT_NORMAL_HEAD_RATIO } from '../core/pet-proportion.ts';
import type { PetCharacterDoc, PetIntent, PetPrefs, PetStoreBundle, WorldEvent } from '../core/pet-types.ts';
import {
  CHATROOM_NS,
  appendRoomMessages,
  applyMessageReaction,
  buildChatroomTools,
  clearRoomUnread,
  deleteRoomMessage,
  loadChatRoomBundle,
  loadRoomMessagesPage,
  loadSeenCache,
  mutateChatroomEntity,
  revertEvolutionEntry,
  searchRoomMessages,
  toggleMessageEmojiReaction,
  upgradeBuiltinPresets,
  type ChatRoom,
  type ChatRoomBundle,
  type ChatroomKv,
  type EvolutionTarget,
  type MessageReaction,
  type ReplyQuote,
  type RoomAttachment,
  type RoomMessage,
  type RoomProcessTrace,
} from '../core/chatroom.ts';
import {
  computeNextPulseAt,
  mergeOfflineInbox,
  runChatroomReply,
  runProactivePulse,
  type LlmTextCall,
  type OfflineInboxEntry,
  type OfflineProactiveSnapshot,
  type PulseRunResult,
  type StreamingBubble,
} from '../core/proactive-engine.ts';
import { fetchWatchSource, runWebSearch, type SearchResultItem } from '../core/web-search.ts';
import {
  DEFAULT_PHONE_PREFS,
  PHONE_CTRL_NS,
  buildPhoneControlTools,
  isCrossAppToolCall,
  loadNfcRules,
  loadPhonePrefs,
  matchNfcRule,
  parseNotificationIntel,
  saveNfcRules,
  savePhonePrefs,
  type NfcRule,
  type PhoneControlPrefs,
  type RawNotificationItem,
} from '../core/phone-control.ts';
import {
  MACROS_NS,
  buildMacroTools,
  deleteMacro,
  extractMacroStepsFromTraces,
  loadMacros,
  replayMacro,
  saveMacros,
  upsertMacro,
  type ActionMacro,
  type MacroReplayResult,
} from '../core/macros.ts';
import {
  DEFAULT_RECORDER_PREFS,
  EMPTY_RECORDER_STATE,
  buildScreenRecorderTool,
  loadRecorderPrefs,
  normalizeRecorderPrefs,
  saveRecorderPrefs,
  type RecorderLiveState,
  type RecordingItem,
  type ScreenRecorderPrefs,
  type TimelineEventKind,
} from '../core/screen-recorder.ts';
import {
  FLOATING_PANEL_ID,
  STUDY_NS,
  STUDY_PANEL_ID,
  buildStudySystemPromptParts,
  buildStudyTools,
  createStudyState,
  deriveBadgeFromTelemetry,
  emptyTelemetry,
  loadStudyState,
  loadStudyTemplates,
  mergeStudyTelemetry,
  removeStudyTemplate,
  resolveTemplateStage,
  saveStudyState,
  upsertStudyTemplate,
  type StudySessionState,
  type StudyStyle,
  type StudyTemplate,
} from '../core/study.ts';
import type { StudyPresetKind } from '../core/study-presets.ts';
import {
  deleteStudyPack,
  exportStudyPackBundle,
  loadActiveStudyPackId,
  loadStudyPacks,
  parseStudyPackJson,
  resolveWeaknessInPack,
  saveActiveStudyPackId,
  saveStudyPacks,
  upsertStudyPack,
  type StudyPack,
  type StudyUnit,
} from '../core/study-packs.ts';
import { buildGalleryPrompt, extractNovelScenes, splitTextChunks } from '../core/gallery.ts';
import {
  capEnabled,
  chromeForPreset,
  DEFAULT_VISIBLE_PANELS,
  effectiveProtocol,
  getProviderKeys,
  getProviderModels,
  loadSettings,
  normalizeSettings,
  resolveActiveModel,
  resolveImageGenConfig,
  resolvePrimaryKey,
  saveSettings,
  SNAPSHOTS_KEY,
  syncProviderKeyFields,
  toModelConfig,
  validateProvider,
  type CustomSlashCommand,
  type Kv,
  type Provider,
  type Settings,
  type UiChromePreset,
} from '../core/settings.ts';
import type { ModelCapabilities, ModelConfig } from '../core/model-catalog.ts';
import { buildContext, createSession, hasImages, msgsToWire, newId, sessionToMarkdown, titleFrom, type SessionRepo } from '../core/sessions.ts';
import type {
  AiCallTraceDoc,
  ArtifactDoc,
  CompactRecord,
  CtxPolicy,
  GalleryItemDoc,
  GalleryPersonaDoc,
  InteractiveCardPayload,
  ModelRef,
  Msg,
  MsgBlock,
  SessionDoc,
  SessionMeta,
  ThinkingEffort,
  ToolTrace,
  Usage,
  UsageRecord,
  UserContent,
  WireContentPart,
  WireMessage,
} from '../core/types.ts';
import { AiTurnTraceRecorder, ModelDetailRecorder, aiToolSummary } from '../core/ai-trace.ts';
import { diag } from '../core/diagnostics.ts';
import { attachmentsToContent, filesToAttach, type Attach } from './attachments.ts';

function chatFor(p: Provider, model?: ModelConfig): typeof chatOpenai {
  return effectiveProtocol(p, model) === 'anthropic' ? chatAnthropic : chatOpenai;
}

export interface ApprovalRequest {
  callId: string;
  name: string;
  label: string;
  summary: string;
  args: Record<string, unknown>;
  risk?: ToolDef['risk'];
}

export interface TurnState {
  sessionId: string;
  assistantId: string;
  text: string;
  reasoning: string;
  tools: ToolTrace[];
  blocks: MsgBlock[];
  usage?: Usage;
  approval: ApprovalRequest | null;
  startedAt: number;
  firstTokenAt: number;
}

export interface AppUpdateInfo {
  version: string;
  versionCode: number;
  size: number;
  notes?: string;
}

export interface AppUpdateState {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'installing' | 'up-to-date' | 'error';
  percent: number;
  message: string;
  available: AppUpdateInfo | null;
  canInstall: boolean;
}

export interface NovelRunState {
  running: boolean;
  done: number;
  left: number;
  presetId: AutoFlowPresetId;
  presetName: string;
  triggerMode: AutoFlowTriggerMode;
  phase: AutoFlowPhase;
  paused: boolean;
  interjectPaused: boolean;
  lastError?: string;
}

/** 单会话上下文透视状态 */
export interface SessionCtxInsight {
  usedTokens: number;
  window: number;
  percent: number;
  toolTokens: number;
  messages: number;
  compacting: boolean;
  compacted: boolean;
  exhausted: boolean;
  compactFailed?: string;
  lastUsage?: UsageRecord;
  history: UsageRecord[];
  compacts: CompactRecord[];
  cacheTotal?: { cached: number; creation: number; totalInput: number; inputWithCache: number; rounds: number };
  lastCacheHitRate?: number;
  policy: CtxPolicy;
}

export interface SharePayload {
  text?: string;
  mode?: 'translate';
  files?: Array<{ name: string; url: string; mime: string; size: number }>;
}

export interface QuickTranslateState {
  id: number;
  text: string;
  to: string;
  dst: string;
  engine?: 'llm' | 'baidu';
  resolvedTo?: string;
  loading: boolean;
  error: string;
  source?: 'selection' | 'browser' | 'share' | 'manual';
}

export interface Incoming {
  draftId?: string;
  id: number;
  text: string;
  attaches: Attach[];
}

export type Section =
  | 'home'
  | 'models'
  | 'prompts'
  | 'behavior'
  | 'capabilities'
  | 'services'
  | 'computer'
  | 'plugins'
  | 'appearance'
  | 'data'
  | 'advanced'
  | 'about'
  | 'general';

export const ALL_SECTIONS: readonly Section[] = [
  'home',
  'models',
  'prompts',
  'behavior',
  'capabilities',
  'services',
  'computer',
  'plugins',
  'appearance',
  'data',
  'advanced',
  'about',
  'general',
];

export type SessionSettingsTab = 'model' | 'session' | 'prompt' | 'exec' | 'queue';

const IDLE_NOVEL: NovelRunState = {
  running: false,
  done: 0,
  left: 0,
  presetId: 'interview',
  presetName: '无限面试题',
  triggerMode: 'watermark',
  phase: 'idle',
  paused: false,
  interjectPaused: false,
};

const IDLE_VOICE: VoicePlayerSnapshot = {
  playing: false,
  paused: false,
  waiting: false,
  loading: false,
  following: true,
  sessionId: null,
  messageId: null,
  unitIndex: 0,
  totalUnits: 0,
  remainingMessages: 0,
  remainingSentences: 0,
  currentText: '',
  error: '',
  interjecting: false,
  sleepRemainingSec: 0,
  sleepRoundsLeft: 0,
};
const SAFE_SANDBOX_HOST_TOOLS = new Set([
  'time_now',
  'device_info',
  'location_get',
  'clipboard_read',
  'speak',
  'translate',
  'web_search',
  'hot_radar',
  'web_fetch',
  'web_fetch_batch',
  'map_search',
  'map_regeo',
  'map_route',
  'map_show',
  'map_weather',
  'draw',
  'ledger',
  'phone_hardware',
  'phone_sensors',
  'phone_schedule',
  'phone_files',
  'browser_open',
  'browser_act',
  'look',
  'temp_files',
  'push_media',
  'make_sheet',
  'send_voice',
  'push_video',
  'pet_character',
  'pet_part',
  'pet_rig',
  'pet_motion',
  'pet_behavior',
  'panel_open',
  'panel_state',
  'panel_act',
]);

export interface SpeechEngineInfo {
  micPermission: boolean;
  onDeviceAvailable: boolean;
  serviceAvailable: boolean;
  defaultActivityPackage: string;
  xiaomiEnginePackage: string;
  isXiaomiEngine: boolean;
  hasNonXiaomiService: boolean;
  services: Array<{ package: string; className: string; label: string }>;
}

export type OverlayTaskPhase =
  | 'idle'
  | 'requesting'
  | 'thinking'
  | 'tool_args'
  | 'executing'
  | 'waiting_ui'
  | 'replying'
  | 'paused'
  | 'handoff'
  | 'done'
  | 'error';

export interface CrossAppTaskState {
  sessionId: string;
  mode: 'idle' | 'running' | 'paused' | 'handoff' | 'approval' | 'interactive' | 'done' | 'error';
  phase?: OverlayTaskPhase;
  step: number;
  title: string;
  detail: string;
  appName: string;
  logs: string[];
  userText?: string;
  thinking?: string;
  replyText?: string;
  startedAt?: number;
  phaseStartedAt?: number;
  canSwitchAway?: boolean;
  approval?: { label: string; summary: string } | null;
  interactive?: InteractiveCardPayload | null;
}

/** 提取思考流最新一句摘要（供灵动胶囊单行预览） */
export function lastThinkingLine(raw: string, maxChars = 42): string {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[#>*\-\d.\s]+/, '').trim())
    .filter(Boolean);
  const last = lines[lines.length - 1] ?? '';
  if (!last) return '';
  return last.length <= maxChars ? last : `${last.slice(0, maxChars - 1)}…`;
}

function interactiveHintText(payload: InteractiveCardPayload): string {
  if (payload.description?.trim()) return payload.description.trim();
  if (payload.kind === 'confirm') return '请在下方选择确认或取消';
  if (payload.kind === 'question') return payload.multiple ? '请选择一个或多个选项后提交' : '请选择一个选项后提交';
  const count = payload.fields?.length ?? 0;
  return count > 0 ? `请填写以下 ${count} 项信息后提交` : '请填写后提交';
}

function contentToPlainText(c: UserContent | undefined): string {
  if (!c) return '';
  if (typeof c === 'string') return c;
  return c
    .map((p) => (p.type === 'text' ? p.text : p.type === 'image' ? '[图片]' : `[文件:${p.name}]`))
    .join(' ');
}

export function formatOverlayPlainText(raw: string, maxChars = 900): string {
  const clean = String(raw || '')
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[a-zA-Z0-9_-]*\n?/g, '').replace(/```/g, '').trim())
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (clean.length <= maxChars) return clean;
  return `…${clean.slice(clean.length - maxChars)}`;
}

export interface FloatingPanelState {
  open: boolean;
  collapsed: boolean;
  /** 内容实例键：折叠/展开不变，确保 iframe 100% 保活不重载 */
  key: string;
  panelId: string;
  title: string;
  challenge?: string;
  html: string;
  templateId?: string;
  presetKind?: StudyPresetKind;
  initialData?: Record<string, unknown>;
  appId?: string;
  packId?: string;
  unitId?: string;
  badgeText?: string;
  badgeTone?: 'accent' | 'ok' | 'warn' | 'bad';
}

export interface WorkspacePanelTab {
  panelId: string;
  title?: string;
  initialData?: Record<string, unknown>;
}

export interface WorkspacePanelState {
  open: boolean;
  collapsed: boolean;
  mode: 'floating' | 'right';
  tabs: WorkspacePanelTab[];
  activeTabId: string;
  ratio: number;
}

export interface AppState {
  newDraftId: string;
  draftModelRef: ModelRef | null;
  preparingBySession: Record<string, string>;
  ready: boolean;
  initError: string | null;
  initErrorDetail: InitErrorDetail | null;
  storageAnomaly: StorageAnomalyInfo | null;
  storageHealth: StorageHealthInfo | null;
  autoBackups: NativeBackupEntry[];
  autoBackupBusy: boolean;
  settings: Settings;
  sessions: SessionMeta[];
  sessionId: string | null;
  messages: Msg[];
  turns: Record<string, TurnState>;
  /** 低频流式生命周期摘要（仅在会话开始/结束流式或审批弹窗切换时变引用，免疫逐 token 广播） */
  turnActivity: Record<string, ApprovalRequest | null>;
  turn: TurnState | null;
  caps: Capability[];
  capStatus: Record<string, CapStatus>;
  capsRefreshing: boolean;
  computerInfo: ComputerInfo | null;
  device: DeviceInfo | null;
  bridgeKind: 'shell' | 'web';
  drawerOpen: boolean;
  page: 'chat' | 'chatroom' | 'settings';
  section: Section;
  settingsDirect: boolean;
  panelHubOpen: boolean;
  panelHubView: 'home' | 'panel';
  panelHubDirect: boolean;
  activePanelId: string;
  panelProps: Record<string, unknown> | null;
  sessionSettingsOpen: boolean;
  sessionSettingsTab: SessionSettingsTab;
  contextMeterOpen: boolean;
  artifacts: ArtifactDoc[];
  plugins: PluginManifest[];
  /** 每个插件热更新序号（供已挂载的 SandboxedAppFrame 自动无感刷新） */
  pluginRevisions: Record<string, number>;
  /** 宿主自研轻量确认/输入弹层（替代难看的原生 window.confirm/prompt 与权限确认） */
  sandboxDialog: {
    id: string;
    kind: 'confirm' | 'prompt';
    title: string;
    message?: string;
    placeholder?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    resolve: (val: boolean | string | null) => void;
  } | null;
  snapshots: ConfigSnapshot[];
  /** 本地直连画图模型的画廊状态（零电脑依赖） */
  galleryItems: GalleryItemDoc[];
  galleryPersonas: GalleryPersonaDoc[];
  galleryBusy: boolean;
  galleryScenePending: number;
  galleryLastErr: string;
  galleryNextIn: number;
  /** 每会话上下文透视与压缩状态 */
  ctxBySession: Record<string, SessionCtxInsight>;
  /** 正在等待用户填表/确认的会话提示（sessionId -> 标题，供跨会话待办条展示） */
  awaitingInteractiveBySession: Record<string, string>;
  busy: string | null;
  toast: { id: number; kind: 'info' | 'error'; text: string } | null;
  inbox: SharePayload | null;
  incoming: Incoming | null;
  warning: string | null;
  memory: string[];
  memorySnapshot: MemorySnapshot;
  novelBySession: Record<string, NovelRunState>;
  novelState: NovelRunState;
  voice: VoicePlayerSnapshot;
  queuedBySession: Record<string, string[]>;
  queuedTexts: string[];
  /** 共视可玩带学模式：是否处于专注分屏 + 当前会话演播台状态 */
  studyActive: boolean;
  studyState: StudySessionState | null;
  /** AI 调用追踪详情查看（messageId -> 当前消息详情） */
  aiTraceDetails: Record<string, AiCallTraceDoc[]>;
  aiTraceListOpen: boolean;
  /** 默认悬浮交互面板（可折叠为 46px 悬浮球，与演播室双向无损互切） */
  floatingPanel: FloatingPanelState | null;
  /** 通用工具工作区（可移动、可缩放、可折叠保活；承载内置面板与插件面板） */
  workspacePanel: WorkspacePanelState;
  /** 手机控制中枢：后台保活/自动记账偏好 + 最近通知与 NFC 标签事件 + 跨应用实时操控状态 + 语音实时听写 */
  phonePrefs: PhoneControlPrefs;
  recentNotifications: RawNotificationItem[];
  lastNfcTag: { uid: string; text: string; at: number } | null;
  crossAppTask: CrossAppTaskState | null;
  speechPartial: string;
  voiceCommittedText: string;
  voiceTailText: string;
  voicePreviewStatus: 'idle' | 'listening' | 'transcribing' | 'error';
  voicePreviewNote: string;
  /** 内置轻浏览器（网页预览壳与原生引擎协同状态） */
  webBrowser: WebBrowserState;
  /** 宣传级跨应用录屏演播配置、实时状态与作品列表 */
  recorderPrefs: ScreenRecorderPrefs;
  recorderState: RecorderLiveState;
  recordings: RecordingItem[];
  /** 桌宠状态包（白模 / 全部位部件 / 角色 / 动作 / 行为规则与偏好） */
  petBundle: PetStoreBundle | null;
  /** 聊天室与主动发消息状态 */
  chatroomBundle: ChatRoomBundle | null;
  /** App 更新任务状态（仅「设置 → 关于」使用，不注册 AI 工具） */
  appUpdate: AppUpdateState;
  activeChatRoomId: string;
  chatroomMessages: Record<string, RoomMessage[]>;
  chatroomHasMore: Record<string, boolean>;
  chatroomLoadedMonths: Record<string, string[]>;
  chatroomTypingName: string;
  chatroomMode: 'fast' | 'deep';
  chatroomEffort: ThinkingEffort | null;
  chatroomLiveBubbles: StreamingBubble[];
  chatroomLiveTools: ToolTrace[];
  chatroomLiveProcess: RoomProcessTrace | null;
  chatroomApproval: ApprovalRequest | null;
  chatroomLastError: { roomId: string; text: string; retryText: string; replyTo?: ReplyQuote } | null;
  chatroomSending: boolean;
  chatroomProactiveRunning: boolean;
  chatroomProactiveStatus: string;
  chatroomConfigOpen: boolean;
  /** 按会话隔离的回复后继续对话建议（瞬态 UI，不落会话档案） */
  followups: Record<string, FollowupState>;
  /** 当前会话工作模式（general=全能默认，computer=电脑专注模式） */
  activeWorkMode: 'general' | 'computer';
  /** 当前会话优先使用的电脑工作区别名 */
  activeComputerWorkspace: string;
  /** 多窗口对话轮播页中显示的有序会话列表（顺序固定，发消息/回复不重排）；上限 MAX_WINDOWED_SESSIONS */
  windowedSessionIds: string[];
  /** 已打开窗口及当前激活会话的单一消息权威缓存（state.messages 始终与之同引用镜像） */
  messagesBySession: Record<string, Msg[]>;
  /** 后台窗口完成/报错的未读提醒标记（瞬态 UI 状态，切入该窗口查看即自动清除） */
  windowNoticeBySession: Record<string, 'done' | 'error'>;
  /** 统一快捷翻译浮卡状态（划词 / 跨 App 划词 / 轻浏览器选区共用） */
  quickTranslate: QuickTranslateState | null;
}

const LAST_KEY = 'polaris-phone.last-session';
const WINDOWED_KEY = 'polaris-phone.windowed-sessions';
/** 多窗口轮播页最多同时显示的会话数 */
export const MAX_WINDOWED_SESSIONS = 8;
const MEMORY_KEY = 'polaris-phone.memory';
const EVENT_KEY = 'polaris-phone.event-cursor';
const INBOX_KEY = 'polaris-phone.inbox';
const PLUGINS_KEY = 'polaris-phone.plugins';

const LOCAL_KV: Kv = {
  get: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* ignore */
    }
  },
  remove: (k) => {
    try {
      localStorage.removeItem(k);
    } catch {
      /* ignore */
    }
  },
};

function computerConnectionChanged(a: { baseUrl: string; token: string }, b: { baseUrl: string; token: string }): boolean {
  return a.baseUrl !== b.baseUrl || a.token !== b.token;
}

/**
 * personal-hub 条目新增的唯一构造/落盘路径（v4 抽取）：
 * panelRuntime 的 add 动作与浏览器「收藏此页」共用，保证条目形状（id/kind/title/url/at、上限 300）只有一份。
 * 只构造条目并返回新列表；落盘由调用方完成。返回 null 表示参数不合法（无 title）。
 */
function buildPersonalHubItem(
  params: { kind?: unknown; title?: unknown; url?: unknown; content?: unknown },
): Record<string, unknown> | null {
  const kind = params.kind === 'link' || params.kind === 'note' ? params.kind : 'todo';
  const title = String(params.title || '').trim();
  if (!title) return null;
  return {
    id: newId('hub'),
    kind,
    title,
    ...(kind === 'link' ? { url: String(params.url || '').trim() } : {}),
    ...(kind === 'note' ? { content: String(params.content || '') } : {}),
    ...(kind === 'todo' ? { done: false } : {}),
    at: Date.now(),
  };
}

/**
 * 备份采集的内置 KV 命名空间单权威（P6 注册表化）：
 * 之前在 exportData / runAutoBackupNow 两处各写一份字面量数组，已出现过漂移风险；
 * 新增内置域 KV 时只改这里。temp-files 显式排除（内容大且可在文件系统重建，不进备份）。
 */
const BUILTIN_BACKUP_KV_NAMESPACES: readonly string[] = [
  LEDGER_NS,
  TOKEN_LEDGER_NS,
  TRANSLATE_NS,
  SUGGESTIONS_NS,
  'personal-hub',
  STUDY_NS,
  PHONE_CTRL_NS,
  PET_NS,
  CHATROOM_NS,
  BROWSER_KV_NS,
];

export class AppController {
  readonly store: Store<AppState> = createStore<AppState>({
    ready: false,
    initError: null,
    initErrorDetail: null,
    storageAnomaly: null,
    storageHealth: null,
    autoBackups: [],
    autoBackupBusy: false,
    // 读已存设置而不是纯默认值：启动画面到 init 完成之间就是用这份初始值上色的。
    // 若用默认值，默认主题一旦与用户保存的不同，每次冷启动都会先闪一下默认主题再跳回去。
    // 读不到存储时（如测试环境没有 localStorage）loadSettings 自会回落到默认值。
    settings: loadSettings(LOCAL_KV),
    sessions: [],
    newDraftId: newId('draft'),
    draftModelRef: null,
    preparingBySession: {},
    sessionId: null,
    messages: [],
    turns: {},
    turnActivity: {},
    turn: null,
    caps: [],
    capStatus: {},
    capsRefreshing: false,
    computerInfo: null,
    device: null,
    bridgeKind: 'web',
    drawerOpen: false,
    page: 'chat',
    section: 'home',
    settingsDirect: false,
    panelHubOpen: false,
    panelHubView: 'home',
    panelHubDirect: false,
    activePanelId: 'map',
    panelProps: null,
    sessionSettingsOpen: false,
    sessionSettingsTab: 'model',
    contextMeterOpen: false,
    artifacts: [],
    plugins: [],
    pluginRevisions: {},
    sandboxDialog: null,
    snapshots: [],
    galleryItems: [],
    galleryPersonas: [],
    galleryBusy: false,
    galleryScenePending: 0,
    galleryLastErr: '',
    galleryNextIn: 0,
    ctxBySession: {},
    awaitingInteractiveBySession: {},
    busy: null,
    toast: null,
    inbox: null,
    incoming: null,
    warning: null,
    memory: [],
    memorySnapshot: { items: [], metas: {}, migratedLegacy: false },
    novelBySession: {},
    novelState: IDLE_NOVEL,
    voice: IDLE_VOICE,
    queuedBySession: {},
    queuedTexts: [],
    studyActive: false,
    studyState: null,
    aiTraceDetails: {},
    aiTraceListOpen: false,
    floatingPanel: null,
    workspacePanel: { open: false, collapsed: false, mode: 'floating', tabs: [], activeTabId: '', ratio: 0.38 },
    phonePrefs: { ...DEFAULT_PHONE_PREFS },
    recentNotifications: [],
    lastNfcTag: null,
    crossAppTask: null,
    speechPartial: '',
    voiceCommittedText: '',
    voiceTailText: '',
    voicePreviewStatus: 'idle',
    voicePreviewNote: '',
    webBrowser: { ...EMPTY_WEB_BROWSER },
    recorderPrefs: { ...DEFAULT_RECORDER_PREFS },
    recorderState: { ...EMPTY_RECORDER_STATE },
    recordings: [],
    petBundle: null,
    chatroomBundle: null,
    appUpdate: { status: 'idle', percent: 0, message: '', available: null, canInstall: true },
    activeChatRoomId: 'room_banter',
    chatroomMessages: {},
    chatroomHasMore: {},
    chatroomLoadedMonths: {},
    chatroomTypingName: '',
    chatroomMode: 'fast',
    chatroomEffort: null,
    chatroomLiveBubbles: [],
    chatroomLiveTools: [],
    chatroomLiveProcess: null,
    chatroomApproval: null,
    chatroomLastError: null,
    chatroomSending: false,
    chatroomProactiveRunning: false,
    chatroomProactiveStatus: '',
    chatroomConfigOpen: false,
    followups: {},
    activeWorkMode: 'general',
    activeComputerWorkspace: '',
    windowedSessionIds: [],
    messagesBySession: {},
    windowNoticeBySession: {},
    quickTranslate: null,
  });

  private petRecentActions: string[] = [];
  private followupAborts = new Map<string, AbortController>();
  private recentFollowups: string[] = [];
  private proactiveTimer: number | undefined;
  private proactiveInFlight: Promise<PulseRunResult> | null = null;
  private chatroomSendAbort: AbortController | null = null;
  private chatroomPlayCancel: (() => void) | null = null;
  private chatroomApprovalResolve: ((allow: boolean) => void) | null = null;
  private cachedChatroomKv: ChatroomKv | null = null;
  // 聊天室流式合批（对齐主对话 pendingBuffers 的 40ms 合批根因修复）：
  // onLiveBubbles / onLiveTools / onProcessUpdate 每个 SSE delta 一次裸 store.set 会把
  // 整页（零 memo 的 ChatRoomScreen + 全量历史消息）按 token 频率反复重渲染，手机上直接卡死。
  private chatroomLivePending: { bubbles?: StreamingBubble[]; tools?: ToolTrace[]; process?: RoomProcessTrace; typingName?: string } | null = null;
  private chatroomLiveFlushTimer: number | undefined;

  /** 聊天室流式回调合批入口：攒 40ms 一次性提交 store，避免逐 delta 全局广播 */
  private scheduleChatroomLiveFlush(patch: { bubbles?: StreamingBubble[]; tools?: ToolTrace[]; process?: RoomProcessTrace; typingName?: string }): void {
    this.chatroomLivePending = { ...this.chatroomLivePending, ...patch };
    if (this.chatroomLiveFlushTimer !== undefined) return;
    this.chatroomLiveFlushTimer = window.setTimeout(() => {
      this.chatroomLiveFlushTimer = undefined;
      const pending = this.chatroomLivePending;
      this.chatroomLivePending = null;
      if (!pending) return;
      this.store.set({
        ...(pending.bubbles ? { chatroomLiveBubbles: pending.bubbles } : {}),
        ...(pending.tools ? { chatroomLiveTools: pending.tools } : {}),
        ...(pending.process ? { chatroomLiveProcess: pending.process } : {}),
        ...(pending.typingName !== undefined ? { chatroomTypingName: pending.typingName } : {}),
      });
    }, 40);
  }

  /** 流式回合结束：立即冲刷残余合批并取消定时器（终态不能等 40ms） */
  private flushChatroomLiveNow(): void {
    if (this.chatroomLiveFlushTimer !== undefined) {
      window.clearTimeout(this.chatroomLiveFlushTimer);
      this.chatroomLiveFlushTimer = undefined;
    }
    const pending = this.chatroomLivePending;
    this.chatroomLivePending = null;
    if (!pending) return;
    this.store.set({
      ...(pending.bubbles ? { chatroomLiveBubbles: pending.bubbles } : {}),
      ...(pending.tools ? { chatroomLiveTools: pending.tools } : {}),
      ...(pending.process ? { chatroomLiveProcess: pending.process } : {}),
      ...(pending.typingName !== undefined ? { chatroomTypingName: pending.typingName } : {}),
    });
  }

  private repo: SessionRepo | null = null;
  private kv: Kv = LOCAL_KV;
  private bridge: NativeBridge | null = null;
  private computer: ComputerClient | null = null;
  /** 内置终端服务：仅完整版安装包实例化（轻量版里为 null，能力与面板都不出现） */
  private terminal: TerminalService | null = null;
  // 首次异步读库前登记，切换前台不改变运行归属。
  private readonly preparing = new Map<string, AbortController>();
  private readonly removedSessions = new Set<string>();
  private clearing = false;
  private generation = 0;
  private connectionGeneration = 0;
  private aborts = new Map<string, AbortController>();
  private approvalQueues = new Map<
    string,
    Array<{
      resolve: (allow: boolean) => void;
      approval: NonNullable<TurnState['approval']>;
      mirrorOverlay: () => void;
    }>
  >();
  private approvalsSuppressedSessions = new Set<string>();
  private chatroomApprovalsSuppressed = false;
  private sessionCmdPrefixAllow = new Map<string, Set<string>>();
  private computerDocsCache = new Map<string, { at: number; docs: ComputerProjectDoc[] }>();
  private interactiveResolves = new Map<string, (answer: Record<string, unknown>) => void>();
  private colLocks = new Map<string, Promise<unknown>>();
  private grantedPluginPerms = new Set<string>();
  private pendingInteractives = new Map<string, { sessionId: string; payload: InteractiveCardPayload }>();
  private activeCrossAppSessionId: string | null = null;
  private overlayChatSessionId: string | null = null;
  private overlayDismissedSessionId: string | null = null;
  private lastOverlayTextPushAt = 0;
  private lastOverlayThinkingPushAt = 0;
  private lastOverlayArgsPushAt = 0;
  private overlayPermissionWarned = false;
  private crossAppTargetPkg: string | null = null;
  private crossAppPaused = false;
  private crossAppWaiters = new Set<(resumed: boolean) => void>();
  private handoffNoteResolver: ((res: { resumed: boolean; note?: string }) => void) | null = null;
  private flushTimers = new Map<string, number>();
  private pendingBuffers = new Map<
    string,
    {
      text: string;
      reasoning: string;
      blocks?: MsgBlock[];
      toolUpdates?: Map<string, ToolTrace>;
    }
  >();
  private novelTimers = new Map<string, number>();
  private flowSummariesBySession = new Map<string, string[]>();
  private keepAliveReasons = new Set<string>();
  private voiceScrollLocked = false;
  private lastWatermarkReport = new Map<string, { playing: boolean; remainingMessages: number; remainingSentences: number }>();
  private _voicePlayer: PhoneVoicePlayer | null = null;

  private get voicePlayer(): PhoneVoicePlayer {
    if (!this._voicePlayer) {
      const vp = new PhoneVoicePlayer({
        getBridge: () => this.bridge,
        getTtsConfig: () => this.state.settings.tts,
        getShowIntermediateText: () => this.state.settings.ui.chrome.showIntermediateText,
        getSessionMessages: (sid) =>
          this.state.messagesBySession[sid] ?? (sid === this.state.sessionId ? this.state.messages : []),
        getSessionTitle: (sid) => this.state.sessions.find((s) => s.id === sid)?.title || 'Polaris 对话',
        isSessionStreaming: (sid) => !!this.state.turns[sid],
        isAutoFlowActive: (sid) => {
          const ns = this.state.novelBySession[sid];
          return !!(ns && ns.running && !ns.paused && !ns.interjectPaused);
        },
        onKeepAliveChange: (active, meta) => {
          this.setKeepAliveReason(
            'voice',
            active,
            meta ? { title: meta.title, text: meta.text, state: meta.playing ? 'running' : 'paused', mode: 'media' } : undefined,
          );
        },
        onWatermark: (info) => this.handleVoiceWatermark(info),
        onStepNext: (sid) => this.stepAutoFlow(sid),
        onInterjectChange: (sid, paused) => this.setAutoFlowInterject(sid, paused),
        onScrollLockChange: (locked) => {
          this.voiceScrollLocked = locked;
        },
      });
      vp.subscribe((snap) => {
        this.store.set({ voice: snap });
      });
      this._voicePlayer = vp;
    }
    return this._voicePlayer;
  }
  private galleryTimer: number | undefined;
  private galleryLastTick = 0;
  private gallerySceneQueue: Array<{ scene: string; rawPrompt?: string; usePersona?: boolean }> = [];
  private galleryDraining = false;
  private pollTimer: number | undefined;
  private toastTimer: number | undefined;
  private reconnectTimer: number | undefined;
  private reconnectAttempts = 0;
  private capsBusy = 0;
  private capsRefreshedAt = 0;
  private capsSeq = 0;
  private workspaceRatioTimer: number | undefined;
  private memoryStore: MemoryStore = new MemoryStore(new InMemoryMemoryRepo());
  private memoryDreamer: MemoryDreamer | null = null;
  private memoryUnsub: (() => void) | null = null;
  private reflectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 按 sessionId 串行化 SessionDoc 的读-改-写，防止流式草稿、自动压缩与终态回复互相覆盖 */
  private sessionWriteChains = new Map<string, Promise<unknown>>();
  private autoBackupTimer: ReturnType<typeof setTimeout> | undefined;
  private autoBackupDirty = false;
  private autoBackupLastAt = 0;
  private autoBackupInFlight = false;
  private explicitSessionsCleared = false;
  private petDrivesTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingPetDrivesChars: PetCharacterDoc[] | null = null;

  private withSessionLock<T>(sid: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionWriteChains.get(sid) ?? Promise.resolve();
    const job = prev.catch(() => undefined).then(fn);
    const tail = job.then(
      () => {
        if (this.sessionWriteChains.get(sid) === tail) this.sessionWriteChains.delete(sid);
      },
      () => {
        if (this.sessionWriteChains.get(sid) === tail) this.sessionWriteChains.delete(sid);
      },
    );
    this.sessionWriteChains.set(sid, tail);
    return job;
  }

  get state(): AppState {
    return this.store.get();
  }

  // ------------------------------------------------------------ 启动

  async init(repo: SessionRepo, kv: Kv = LOCAL_KV): Promise<void> {
    this.repo = repo;
    this.kv = kv;
    this.store.set({ initError: null, initErrorDetail: null, storageAnomaly: null });
    const settings = loadSettings(kv);
    const legacyMemory = this.loadMemory();
    const snapshots = this.loadSnapshots();
    this.bridge = await detectBridge();
    this.setupMemoryEngine(repo);

    // 先静默加载 IndexedDB 记忆，避免空库阶段 emit() 提前把 localStorage['polaris-phone.memory'] 覆写成 []
    let memoryLoadFailed = false;
    try {
      await this.memoryStore.init({ silent: true });
    } catch (e) {
      memoryLoadFailed = true;
      console.error('[polaris-phone] 长期记忆加载失败', e);
    }
    let memoryMigrateFailed = false;
    if (!memoryLoadFailed && legacyMemory.length > 0) {
      try {
        await this.memoryStore.migrateLegacyStrings(legacyMemory);
      } catch (e) {
        memoryMigrateFailed = true;
        console.error('[polaris-phone] 旧记忆镜像迁移失败（保留 localStorage 原镜像）', e);
      }
    }
    const memorySnapshot = this.memoryStore.getSnapshot();
    // 只有加载与迁移均未失败，或内存中确实已有活跃记忆时，才同步回写 MEMORY_KEY 镜像
    const syncedMemory =
      !memoryLoadFailed && !memoryMigrateFailed
        ? this.memoryStore.getLegacyStrings()
        : legacyMemory;
    if (!memoryLoadFailed && !memoryMigrateFailed && (syncedMemory.length > 0 || legacyMemory.length === 0)) {
      this.memoryStore.flushEmit();
    }

    this.computer = createComputerClient(
      () => {
        const c = this.state.settings.computer;
        return c.baseUrl ? { baseUrl: c.baseUrl, token: c.token } : null;
      },
      (req) => {
        if (!this.bridge) throw new Error('桥尚未就绪');
        return this.bridge.relay(req);
      },
    );
    // 浏览器域持久化数据灌回（历史记录），失败不阻塞启动
    void this.hydrateBrowserHistory().catch(() => {});
    this.store.set({ settings, memory: syncedMemory, memorySnapshot, snapshots, bridgeKind: this.bridge.kind });
    const plugins = this.loadPlugins();
    const caps = this.assembleCapabilities(plugins);
    this.store.set({ plugins, caps });
    try {
      this.store.set({ device: await this.bridge.device() });
    } catch {
      /* ignore */
    }

    // 核心会话列表读取必须成功（抛错交由启动门控展示错误页，绝不假装空库）
    const sessions = await repo.list();
    const partialErrors: string[] = [];
    const safeLoadList = async <T>(label: string, fn?: () => Promise<T[]>): Promise<T[]> => {
      if (!fn) return [];
      try {
        return await fn();
      } catch (e) {
        partialErrors.push(`${label}读取失败(${this.errorText(e)})`);
        console.error(`[polaris-phone] ${label}读取失败`, e);
        return [];
      }
    };
    const [artifacts, galleryItems, galleryPersonas] = await Promise.all([
      safeLoadList('应用架', repo.listArtifacts ? () => repo.listArtifacts!() : undefined),
      safeLoadList('画廊', repo.listGalleryItems ? () => repo.listGalleryItems!() : undefined),
      safeLoadList('形象图库', repo.listGalleryPersonas ? () => repo.listGalleryPersonas!() : undefined),
    ]);

    let loadedPet: PetStoreBundle | null = null;
    try {
      loadedPet = await this.loadPetState();
    } catch (e) {
      partialErrors.push(`桌宠读取失败(${this.errorText(e)})`);
      console.error('[polaris-phone] 桌宠状态加载失败', e);
    }

    // 启动空库哨兵检测：区分“首次使用”与“IndexedDB 被静默重建为空库”
    const sentinel = loadDataSentinel(kv);
    const observed = {
      sessionsCount: sessions.length,
      hasCustomPet: hasCustomizedPetBundle(loadedPet),
      petEnabled: Boolean(loadedPet?.prefs.enabled),
      memoriesCount: memorySnapshot.items.length,
    };
    const anomaly = detectStorageAnomaly(sentinel, observed);

    const nextWarning = partialErrors.length
      ? `部分本地数据读取异常：${partialErrors.join('；')}。请勿卸载应用，建议先在设置 → 数据中查看本机快照。`
      : memoryLoadFailed || memoryMigrateFailed
        ? '长期记忆存储读写异常，已保留原 localStorage 镜像，建议尽快重启或检查存储空间。'
        : null;

    const initialWindowed = this.loadWindowedSessions(sessions.map((s) => s.id));
    this.store.set({
      sessions,
      artifacts,
      galleryItems,
      galleryPersonas,
      inbox: this.pendingInbox(),
      storageAnomaly: anomaly,
      windowedSessionIds: initialWindowed,
      ...(nextWarning && !this.state.warning ? { warning: nextWarning } : {}),
      ready: true,
    });
    if (!anomaly && initialWindowed.length > 0) {
      void this.preloadWindowedMessages(initialWindowed);
    }
    this.store.set({ recorderPrefs: loadRecorderPrefs(kv) });
    void this.loadPhoneControlState().catch((e) => console.error('[polaris-phone] 手机中枢状态加载失败', e));
    void this.loadChatroomState(true).catch((e) => console.error('[polaris-phone] 聊天室状态加载失败', e));
    void this.refreshScreenRecorder().catch(() => {});

    if (anomaly) {
      console.error('[polaris-phone] 检测到本地数据空库异常', anomaly);
      void this.refreshAutoBackups();
    } else {
      // 仅在正常读出非空数据时刷新哨兵，避免空库覆盖真实历史标记
      if (observed.sessionsCount > 0 || observed.hasCustomPet || observed.petEnabled || observed.memoriesCount > 0) {
        updateDataSentinel(kv, observed);
      }
      if (loadedPet) {
        void this.migrateLegacyPetTempAssets(loadedPet).catch((e) => {
          console.warn('[polaris-phone] 迁移桌宠旧 temp: 资产失败', e);
        });
      }
      void this.refreshAutoBackups();
    }

    try {
      void navigator.storage?.persist?.().catch(() => false).finally(() => {
        void this.refreshStorageHealth();
      });
    } catch {
      /* ignore */
    }
    if (!anomaly) {
      const last = kv.get(LAST_KEY);
      if (last && sessions.some((s) => s.id === last)) {
        try {
          await this.selectSession(last);
        } catch (e) {
          console.error('[polaris-phone] 恢复上次会话失败', e);
          this.toast(`恢复上次会话失败：${this.errorText(e)}`, 'error');
        }
      }
    }
    void this.refreshCapsOnStart();
    this.startEventPolling();
    this.syncGalleryTimer();
    this.registerBuiltinPanels();
  }

  /** 将内置画廊常驻注册到 panelRuntime，AI 随时可经 panel_state('gallery') / panel_act('gallery', ...) 操控 */
  private registerBuiltinPanels(): void {
    panelRuntime.register({
      id: 'gallery',
      title: '本地动态画廊',
      kind: 'builtin',
      actions: [
        { name: 'generate', description: '立即生成一张图片 {scene?}' },
        { name: 'setPosition', description: '切换停靠位置 {position: top|aboveInput|floating|background|hidden}' },
        { name: 'toggleAuto', description: '开启或关闭自动定时生图 {on?: boolean}' },
        { name: 'toggleMask', description: '开启或关闭隐私蒙版 {on?: boolean}' },
        { name: 'addScene', description: '向场景池添加一条描述 {scene}' },
        { name: 'setPrompt', description: '设置通用画风提示词模板 {prompt}' },
      ],
      getState: () => {
        const gd = this.state.settings.galleryDock;
        const resolved = resolveImageGenConfig(this.state.settings);
        return {
          count: this.state.galleryItems.length,
          busy: this.state.galleryBusy,
          pending: this.state.galleryScenePending,
          position: gd.position,
          run: gd.run,
          mask: gd.mask,
          model: resolved?.model ?? '',
          scenes: gd.scenes.slice(0, 12),
          personasCount: this.state.galleryPersonas.length,
        };
      },
      invoke: async (action, params = {}) => {
        const gd = this.state.settings.galleryDock;
        if (action === 'generate') {
          const r = await this.galleryRunOnce(typeof params.scene === 'string' ? params.scene : undefined);
          if (!r.ok) throw new Error(r.error || '生图失败');
          const latest = this.state.galleryItems[this.state.galleryItems.length - 1];
          return { ok: true, id: latest?.id, scene: latest?.scene, count: this.state.galleryItems.length };
        }
        if (action === 'setPosition') {
          const pos = String(params.position || 'top');
          if (!['top', 'aboveInput', 'floating', 'background', 'hidden'].includes(pos)) {
            throw new Error(`无效位置：${pos}`);
          }
          this.updateSettings({
            ui: { ...this.state.settings.ui, dockPanelId: 'gallery' },
            galleryDock: { ...gd, position: pos as Settings['galleryDock']['position'], collapsed: false },
          });
          return { ok: true, position: pos };
        }
        if (action === 'toggleAuto') {
          const on = typeof params.on === 'boolean' ? params.on : !gd.run;
          this.updateSettings({ galleryDock: { ...gd, run: on } });
          return { ok: true, run: on };
        }
        if (action === 'toggleMask') {
          const on = typeof params.on === 'boolean' ? params.on : !gd.mask;
          this.updateSettings({ galleryDock: { ...gd, mask: on } });
          return { ok: true, mask: on };
        }
        if (action === 'addScene') {
          const s = String(params.scene || '').trim();
          if (!s) throw new Error('addScene 需要 scene');
          this.updateSettings({ galleryDock: { ...gd, scenes: [...gd.scenes, s].slice(-60) } });
          return { ok: true, scenesCount: gd.scenes.length + 1 };
        }
        if (action === 'setPrompt') {
          const p = String(params.prompt || '');
          this.updateSettings({ galleryDock: { ...gd, prompt: p } });
          return { ok: true, promptLength: p.length };
        }
        if (action === 'removeItem') {
          const id = String(params.id || '');
          if (!id) throw new Error('removeItem 需要 id');
          await this.galleryRemoveItem(id);
          return { ok: true, id };
        }
        if (action === 'removePersona') {
          const id = String(params.id || '');
          if (!id) throw new Error('removePersona 需要 id');
          await this.galleryRemovePersona(id);
          return { ok: true, id };
        }
        throw new Error(`画廊不支持动作：${action}`);
      },
    });

    const nsKv = (ns: string) => ({
      get: (k: string) => this.pluginKvGet(ns, k),
      set: (k: string, v: unknown) => this.pluginKvSet(ns, k, v),
      keys: () => this.pluginKvKeys(ns),
    });

    // 1.2 内置终端（仅完整版）：panel_act 是免审批的，所以这里只注册界面动作——
    // 开关会话可以，执行命令必须走 bash 工具，否则等于绕开审批门
    const term = this.getTerminal();
    if (term) {
      panelRuntime.register({
        id: 'terminal',
        title: '终端',
        kind: 'builtin',
        actions: [
          { name: 'newSession', description: '新开一个用户终端会话 {distro?: alpine|ubuntu，默认工具箱}' },
          { name: 'closeSession', description: '关闭某个会话 {sessionId}' },
        ],
        getState: () => {
          const st = this.terminalStatusCache;
          return {
            backend: st?.backend ?? 'toolbox',
            sessions: (st?.sessions ?? []).map((s) => ({ id: s.sessionId, kind: s.kind, distro: s.distro, alive: s.alive, cwd: s.cwd, busy: s.busy })),
            runningJobs: (st?.jobs ?? []).filter((j) => j.status === 'running').length,
            installedDistros: (st?.distro.catalog ?? []).filter((d) => d.installed).map((d) => d.id),
            hint: '在面板里执行命令请直接操作界面；AI 要执行命令走 bash 工具（带审批）',
          };
        },
        invoke: async (action, params = {}) => {
          if (action === 'newSession') {
            const distro = typeof params.distro === 'string' && params.distro ? params.distro : '';
            const s = await term.openSession({ kind: 'user', mode: 'pty', distro: distro || undefined });
            return {
              ok: true,
              sessionId: s.sessionId,
              __embedPanel: { panelId: 'terminal', title: '终端', initialData: { sessionId: s.sessionId, follow: true } },
            };
          }
          if (action === 'closeSession') {
            const id = String(params.sessionId || '');
            if (!id) throw new Error('closeSession 需要 sessionId');
            await term.closeSession(id);
            return { ok: true };
          }
          throw new Error(`终端面板不支持动作：${action}`);
        },
      });
    }

    // 1.5 手机中枢（phone）
    panelRuntime.register({
      id: 'phone',
      title: '手机中枢',
      kind: 'builtin',
      actions: [
        { name: 'openTab', description: '打开手机中枢指定子页 {tab: remote|sensors|schedule|auto|notifs}' },
        { name: 'setKeepAlive', description: '开关后台继续运行保活 {on: boolean}' },
      ],
      getState: () => ({
        platform: this.state.device?.platform ?? 'web',
        phonePrefs: this.state.phonePrefs,
        recentNotificationsCount: this.state.recentNotifications.length,
        lastNfcTag: this.state.lastNfcTag,
      }),
      invoke: async (action, params = {}) => {
        if (action === 'openTab') {
          const tab = String(params.tab || 'remote');
          // 不弹工作台上拉面板，改由 panel_act 转成对话内嵌「手机中枢」卡片
          return {
            ok: true,
            tab,
            __embedPanel: { panelId: 'phone', title: '手机中枢', initialData: { tab } },
          };
        }
        if (action === 'setKeepAlive') {
          await this.updatePhonePrefs({ bgKeepAlive: params.on !== false });
          return { ok: true, bgKeepAlive: this.state.phonePrefs.bgKeepAlive };
        }
        throw new Error(`手机中枢不支持动作：${action}`);
      },
    });

    // 2. 共视可玩带学（study）
    panelRuntime.register({
      id: 'study',
      title: '互动演播台',
      kind: 'builtin',
      actions: [
        { name: 'toggleMode', description: '进入或退出专注带学视口 {on?: boolean}' },
        { name: 'start', description: '按主题开启新互动带学 {topic, style?}' },
      ],
      getState: () => ({
        active: this.state.studyActive,
        topic: this.state.studyState?.topic ?? '',
        stageIndex: this.state.studyState?.activeIndex ?? 0,
        stagesCount: this.state.studyState?.stages.length ?? 0,
        telemetry: this.state.studyState?.telemetry ?? null,
      }),
      invoke: async (action, params = {}) => {
        if (action === 'toggleMode') {
          this.toggleStudyMode(typeof params.on === 'boolean' ? params.on : undefined);
          return { ok: true, active: this.state.studyActive };
        }
        if (action === 'start') {
          const topic = String(params.topic || '').trim();
          const style = typeof params.style === 'string' ? (params.style as StudyStyle) : undefined;
          await this.startStudySession(topic || undefined, style);
          return { ok: true, topic };
        }
        throw new Error(`带学不支持动作：${action}`);
      },
    });

    // 3. 日常记账（ledger）
    panelRuntime.register({
      id: 'ledger',
      title: '日常记账',
      kind: 'builtin',
      actions: [
        { name: 'stats', description: '查看某月收支统计 {month?: YYYY-MM}' },
        { name: 'addBill', description: '记一笔 {amount, category?, note?, type?: expense|income}' },
        { name: 'addBills', description: '批量记多笔 {items: [{amount, category?, note?, type?, date?}], date?}' },
        { name: 'deleteBill', description: '删除一笔账单 {id, ts?}' },
        { name: 'exportCsv', description: '导出某月账单 CSV 文本 {month?: YYYY-MM}' },
      ],
      getState: () => ({ month: currentMonth() }),
      invoke: async (action, params = {}) => {
        const kv = nsKv(LEDGER_NS);
        const month = String(params.month || currentMonth());
        if (action === 'stats') {
          const [bills, cfg] = await Promise.all([loadMonthBills(kv, month), loadLedgerSettings(kv)]);
          return computeStats(bills, cfg, month);
        }
        if (action === 'addBill') {
          const amount = Number(params.amount);
          if (!Number.isFinite(amount) || amount <= 0) throw new Error('addBill 需要正数 amount');
          const bill = await addBillToKv(kv, {
            amount,
            type: params.type === 'income' ? 'income' : 'expense',
            category: String(params.category || '其他'),
            note: String(params.note || ''),
            source: 'ai',
          });
          return { ok: true, bill };
        }
        if (action === 'addBills') {
          const items = Array.isArray(params.items) ? (params.items as Array<Record<string, unknown>>) : [];
          if (!items.length) throw new Error('addBills 需要非空 items 数组');
          const res = await addBillsToKv(kv, items, {
            source: 'ai',
            ...(typeof params.date === 'string' && params.date ? { date: params.date } : {}),
          });
          if (!res.ok) throw new Error(res.error || '批量记账失败');
          return res;
        }
        if (action === 'deleteBill') {
          const id = String(params.id || '');
          if (!id) throw new Error('deleteBill 需要 id');
          const ok = await deleteBillFromKv(kv, id);
          return { ok };
        }
        if (action === 'exportCsv') {
          const bills = await loadMonthBills(kv, month);
          return { ok: true, month, count: bills.length, csv: toCsv(bills) };
        }
        throw new Error(`记账面板不支持动作：${action}`);
      },
    });

    // 4. 多语翻译（translate）
    panelRuntime.register({
      id: 'translate',
      title: '多语翻译',
      kind: 'builtin',
      actions: [
        { name: 'run', description: '执行翻译 {text, to?: zh|en|jp|..., from?: auto}' },
        { name: 'history', description: '读取最近翻译历史' },
        { name: 'clearHistory', description: '清空翻译历史' },
      ],
      getState: () => ({ ready: true }),
      invoke: async (action, params = {}) => {
        const kv = nsKv(TRANSLATE_NS);
        if (action === 'run') {
          const text = String(params.text || '').trim();
          if (!text) throw new Error('run 需要 text');
          return await this.translateText(text, {
            from: typeof params.from === 'string' ? params.from : 'auto',
            to: typeof params.to === 'string' ? params.to : undefined,
          });
        }
        if (action === 'history') {
          const h = await kv.get('history');
          return Array.isArray(h) ? h.slice(0, 30) : [];
        }
        if (action === 'clearHistory') {
          await kv.set('history', []);
          return { ok: true };
        }
        throw new Error(`翻译面板不支持动作：${action}`);
      },
    });

    // 5. 开场建议池（suggestions）
    panelRuntime.register({
      id: 'suggestions',
      title: '开场建议',
      kind: 'builtin',
      actions: [
        { name: 'list', description: '列出开场建议池' },
        { name: 'add', description: '添加一条开场建议 {text, category?}' },
        { name: 'toggle', description: '开关一条开场建议 {id}' },
        { name: 'remove', description: '删除一条开场建议 {id}' },
      ],
      getState: () => ({ ready: true }),
      invoke: async (action, params = {}) => {
        const kv = nsKv(SUGGESTIONS_NS);
        const pool = await loadSuggestionPool(kv);
        const notify = () => {
          if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:suggestions-changed'));
        };
        if (action === 'list') return pool;
        if (action === 'add') {
          const text = String(params.text || '').trim();
          if (!text) throw new Error('add 需要 text');
          const next = await saveSuggestionPool(kv, [{ id: newId('sg'), text, category: String(params.category || '常用'), enabled: true }, ...pool]);
          notify();
          return { ok: true, count: next.length };
        }
        if (action === 'toggle') {
          const id = String(params.id || '');
          const next = await saveSuggestionPool(kv, pool.map((x) => (x.id === id ? { ...x, enabled: !x.enabled } : x)));
          notify();
          return { ok: true, count: next.length };
        }
        if (action === 'remove') {
          const id = String(params.id || '');
          const next = await saveSuggestionPool(kv, pool.filter((x) => x.id !== id));
          notify();
          return { ok: true, count: next.length };
        }
        throw new Error(`开场建议面板不支持动作：${action}`);
      },
    });

    // 6. 个人空间（personal-hub：书签 / 待办 / 笔记首次全量打通 AI 控制）
    panelRuntime.register({
      id: 'personal-hub',
      title: '个人空间',
      kind: 'builtin',
      actions: [
        { name: 'list', description: '列出个人空间条目 {kind?: link|todo|note}' },
        { name: 'add', description: '新增书签/待办/笔记 {kind: link|todo|note, title, url?, content?}' },
        { name: 'toggleTodo', description: '切换待办完成状态 {id}' },
        { name: 'remove', description: '删除一条记录 {id}' },
      ],
      getState: () => ({ namespace: 'personal-hub' }),
      invoke: async (action, params = {}) => {
        const raw = await this.pluginKvGet('personal-hub', 'items');
        const items: Array<Record<string, unknown>> = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
        if (action === 'list') {
          const kind = typeof params.kind === 'string' ? params.kind : '';
          return kind ? items.filter((x) => x.kind === kind) : items;
        }
        if (action === 'add') {
          const row = buildPersonalHubItem(params);
          if (!row) throw new Error('add 需要 title');
          const next = [row, ...items].slice(0, 300);
          await this.pluginKvSet('personal-hub', 'items', next);
          return { ok: true, item: row };
        }
        if (action === 'toggleTodo') {
          const id = String(params.id || '');
          const next = items.map((x) => (x.id === id ? { ...x, done: !x.done } : x));
          await this.pluginKvSet('personal-hub', 'items', next);
          return { ok: true, id };
        }
        if (action === 'remove') {
          const id = String(params.id || '');
          const next = items.filter((x) => x.id !== id);
          await this.pluginKvSet('personal-hub', 'items', next);
          return { ok: true, removed: items.length - next.length };
        }
        throw new Error(`个人空间不支持动作：${action}`);
      },
    });

    // 7. Token 台账（token-ledger：首次打通 AI 用量查询）
    panelRuntime.register({
      id: 'token-ledger',
      title: 'Token台账',
      kind: 'builtin',
      actions: [{ name: 'summary', description: '查询某月 Token 用量、缓存命中率与模型分布 {month?: YYYY-MM}' }],
      getState: () => ({ month: currentMonth() }),
      invoke: async (action, params = {}) => {
        if (action === 'summary') {
          const month = String(params.month || currentMonth());
          return await loadMonthTokenSummary(nsKv(TOKEN_LEDGER_NS), month);
        }
        throw new Error(`Token台账不支持动作：${action}`);
      },
    });

    // 8. HTML 应用架（apps）
    panelRuntime.register({
      id: 'apps',
      title: 'HTML应用架',
      kind: 'builtin',
      actions: [
        { name: 'list', description: '列出已保存的 HTML 应用' },
        { name: 'pin', description: '置顶或取消置顶应用 {appId}' },
        { name: 'delete', description: '删除指定应用 {appId}' },
        { name: 'upgradeToPlugin', description: '把 HTML 应用一键升级为独立插件 {appId}' },
      ],
      getState: () => ({
        count: this.state.artifacts.length,
        apps: this.state.artifacts.slice(0, 20).map((a) => ({ id: a.id, title: a.title, pinned: !!a.pinned, version: a.version })),
      }),
      invoke: async (action, params = {}) => {
        if (action === 'list') return this.state.artifacts.map((a) => ({ id: a.id, title: a.title, pinned: !!a.pinned, version: a.version }));
        const appId = String(params.appId || params.id || '');
        if (!appId) throw new Error(`${action} 需要 appId`);
        if (action === 'pin') {
          await this.togglePinArtifact(appId);
          return { ok: true, appId };
        }
        if (action === 'delete') {
          await this.deleteArtifact(appId);
          return { ok: true, appId };
        }
        if (action === 'upgradeToPlugin') {
          return await this.upgradeArtifactToPlugin(appId);
        }
        throw new Error(`应用架不支持动作：${action}`);
      },
    });

    // 9. 跨应用录屏演播（recorder）
    panelRuntime.register({
      id: 'recorder',
      title: '录屏演播',
      kind: 'builtin',
      actions: [
        { name: 'status', description: '读取当前录屏状态、预设与作品数量' },
        { name: 'setPrefs', description: '更新录屏预设/字幕胶囊/触控特效 {resolution?, fps?, audioMode?, showcaseCapsule?, showcaseTouchFx?}' },
        { name: 'toggleShowcase', description: '开关独立宣传特效层 {on: boolean}' },
        { name: 'mark', description: '写入时间轴与字幕胶囊标记 {label, kind?: note|prompt|done}' },
        { name: 'list', description: '列出已录视频作品' },
      ],
      getState: () => ({
        status: this.state.recorderState.status,
        elapsedMs: this.state.recorderState.elapsedMs,
        showcaseActive: !!this.state.recorderState.showcaseActive,
        prefs: this.state.recorderPrefs,
        count: this.state.recordings.length,
      }),
      invoke: async (action, params = {}) => {
        if (action === 'status') {
          await this.pollScreenRecorderStatus();
          return { state: this.state.recorderState, prefs: this.state.recorderPrefs, count: this.state.recordings.length };
        }
        if (action === 'setPrefs') {
          return { ok: true, prefs: this.updateRecorderPrefs(params as Partial<ScreenRecorderPrefs>) };
        }
        if (action === 'toggleShowcase') {
          await this.toggleShowcaseOnly(params.on !== false);
          return { ok: true, showcaseOnlyMode: this.state.recorderPrefs.showcaseOnlyMode };
        }
        if (action === 'mark') {
          const label = String(params.label ?? '').trim();
          if (!label) throw new Error('mark 需要 label');
          const kind = params.kind === 'prompt' || params.kind === 'done' ? params.kind : 'note';
          await this.markScreenRecording(kind, label);
          return { ok: true };
        }
        if (action === 'list') {
          await this.refreshRecordings();
          return this.state.recordings;
        }
        throw new Error(`录屏演播不支持动作：${action}`);
      },
    });

    // 10. 桌宠工坊（pet）
    panelRuntime.register({
      id: 'pet',
      title: '桌宠工坊',
      kind: 'builtin',
      actions: [
        { name: 'status', description: '查看当前桌宠开关、活跃角色、白模、装扮与情绪内驱' },
        { name: 'toggle', description: '开启或隐藏桌宠 {on: boolean}' },
        { name: 'playMotion', description: '让桌宠播放指定动作 {motionId, loop?}' },
        { name: 'say', description: '让桌宠弹出台词气泡 {text, durationMs?}' },
      ],
      getState: () => {
        const b = this.state.petBundle;
        const active = b?.characters.find((c) => c.id === b.prefs.activeCharacterId);
        return {
          enabled: b?.prefs.enabled ?? false,
          activeCharacterId: b?.prefs.activeCharacterId ?? '',
          activeName: active?.name ?? '',
          rigId: active?.rigId ?? '',
          drives: active?.drives ?? null,
        };
      },
      invoke: async (action, params = {}) => {
        const b = this.state.petBundle ?? (await this.loadPetState());
        if (action === 'status') {
          const active = b.characters.find((c) => c.id === b.prefs.activeCharacterId);
          return { enabled: b.prefs.enabled, active, count: b.characters.length };
        }
        if (action === 'toggle') {
          await this.updatePetPrefs({ enabled: params.on !== false });
          return { ok: true, enabled: this.state.petBundle?.prefs.enabled ?? false };
        }
        if (action === 'playMotion') {
          const motionId = String(params.motionId ?? 'wave_hi').trim();
          this.dispatchPetIntents([{ type: 'play_motion', motionId, ...(typeof params.loop === 'boolean' ? { loop: params.loop } : {}) }]);
          return { ok: true, motionId };
        }
        if (action === 'say') {
          const text = String(params.text ?? '').trim();
          if (!text) throw new Error('say 需要 text');
          this.dispatchPetIntents([{ type: 'say', text, durationMs: Number(params.durationMs) || 3500 }]);
          return { ok: true };
        }
        throw new Error(`桌宠工坊不支持动作：${action}`);
      },
    });
  }

  private assembleCapabilities(plugins: PluginManifest[], owner?: string, workspace?: string): Capability[] {
    if (!this.bridge) return [];
    const computer = this.computer ?? createComputerClient(() => null, () => Promise.reject(new Error('未就绪')));
    const base = buildCapabilities({
      bridge: this.bridge,
      settings: () => workspace ? { ...this.state.settings, computer: { ...this.state.settings.computer, defaultWorkspace: workspace } } : this.state.settings,
      computer,
      tempKv: this.tempKv(),
    });
    const extended = buildExtendedCapabilities({
      bridge: this.bridge,
      getSettings: () => this.state.settings,
      updateSettings: (next, reason) => this.updateSettings(next, reason),
      listSnapshots: () => this.state.snapshots,
      rollbackSnapshot: (id) => this.rollbackSnapshot(id),
      getMemory: () => this.state.memory,
      saveMemory: (items) => this.saveMemory(items),
      listPlugins: () => this.state.plugins,
      deployPlugin: (manifest, files) => this.deployPlugin(manifest, files),
      removePlugin: (id) => this.removePlugin(id),
      saveArtifact: (doc) => this.saveArtifact(doc),
      listArtifacts: () => this.listArtifacts(),
      templateKv: this.studyKv(),
      onHtmlRendered: (item) => {
        if (this.state.settings.ui.interactivePanelMode === 'floating' && !this.state.studyActive) {
          void this.openFloatingInteractivePanel({
            title: item.title,
            html: item.html,
            appId: item.appId,
            templateId: item.templateId,
            initialData:
              item.initialData && typeof item.initialData === 'object' && !Array.isArray(item.initialData)
                ? (item.initialData as Record<string, unknown>)
                : undefined,
          });
        }
      },
      openPanel: (panelId, mode, props) => {
        if (mode === 'dock') {
          if (props !== undefined) {
            this.store.set({ panelProps: props });
          }
          this.updateSettings({
            ui: { ...this.state.settings.ui, dockPanelId: panelId },
            galleryDock: {
              ...this.state.settings.galleryDock,
              position: this.state.settings.galleryDock.position === 'hidden' ? 'top' : this.state.settings.galleryDock.position,
              collapsed: false,
            },
          });
        }
        // AI 侧不再通过 openPanel 弹出上拉工作台 Sheet，对话内嵌由工具返回 card 承载
      },
      getCurrentSessionId: () => owner ?? this.state.sessionId,
      manageSession: async (op) => {
        const sid = owner ?? this.state.sessionId;
        if (!sid) throw new Error('当前没有活动会话');
        if (op.action === 'rename' && op.title) {
          await this.renameSession(sid, op.title);
          return `已将当前会话重命名为「${op.title}」。`;
        }
        if (op.action === 'pin') {
          const cur = this.state.sessions.find((x) => x.id === sid);
          if (op.pinned === undefined || cur?.pinned !== op.pinned) await this.togglePinSession(sid);
          return op.pinned === false ? '已取消置顶当前会话。' : '已置顶当前会话。';
        }
        if (op.action === 'lock_model') {
          await this.lockSessionModel(sid, op.modelRef ?? null);
          return op.modelRef ? `已将当前会话锁定为模型 ${op.modelRef.modelId}。` : '已解除当前会话的模型锁定。';
        }
        return '操作已完成。';
      },
      askInteractive: (payload, signal) => this.askInteractive(payload, signal, owner),
      drawImage: (opts) => this.drawImage(opts),
      getAppState: () => this.getAppStateSnapshot(),
      runAppAction: (action, params) => this.runAppAction(action, owner && action.startsWith('session.') ? { ...params, sessionId: owner } : params),
      listKnownPanels: () => [
        ...BUILTIN_PANELS.map((p) => ({ id: p.id, title: p.title, kind: 'builtin' as const })),
        ...this.state.plugins.filter((p) => !!p.uiPath).map((p) => ({ id: `plugin:${p.id}`, title: p.name, kind: 'plugin' as const })),
      ],
      memoryToolsHost: {
        store: this.memoryStore,
        getConfig: () => this.state.settings.memory,
        getActiveScope: () => this.activeMemoryScope(),
        getActiveSessionId: () => owner ?? this.state.sessionId,
        listAllSessionDocs: async () => {
          if (!this.repo) return [];
          const metas = await this.repo.list();
          const docs = await Promise.all(metas.slice(0, 60).map((m) => this.repo!.get(m.id)));
          return docs.filter((d): d is SessionDoc => Boolean(d));
        },
        listPersonalHubHints: (query) => this.searchPersonalHubHints(query),
        onMemoryMutated: (scope) => {
          void this.memoryDreamer?.maybeCompile(scope, false);
        },
      },
    });
    const makeNsKv = (ns: string) => ({
      get: (k: string) => this.pluginKvGet(ns, k),
      set: (k: string, v: unknown) => this.pluginKvSet(ns, k, v),
      keys: () => this.pluginKvKeys(ns),
    });
    const lifeCaps: Capability[] = [
      {
        id: 'ledger',
        title: '日常记账',
        desc: '收支记账、月度统计、预算提醒与 CSV 导出（纯本地离线）',
        tools: [buildLedgerTool(makeNsKv(LEDGER_NS))],
        status: async () => ({ available: true, detail: '本地记账本就绪' }),
      },
      {
        id: 'translate',
        title: '多语翻译',
        desc: '支持大模型免 Key 直译与百度翻译 API 互译、划词翻译与整页双语翻译，保存 50 条历史',
        tools: [buildTranslateTool(this.getTranslateDeps())],
        status: async () => ({ available: true, detail: '大模型/百度双引擎就绪' }),
      },
      {
        id: 'suggestions',
        title: '开场建议池',
        desc: '管理新对话空白页推荐提问，支持 AI 与手动增删改',
        tools: [
          buildSuggestionsTool(makeNsKv(SUGGESTIONS_NS), () => {
            if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:suggestions-changed'));
          }),
        ],
        status: async () => ({ available: true, detail: '本地建议池就绪' }),
      },
      {
        id: 'study',
        title: '共视互动演播台',
        desc: '人机共看共操的可玩可视化学习：互动演播台（曲线/动画/沙盘/预测/自定义画布）与 AI 反向演示',
        tools: buildStudyTools({
          kv: {
            ...makeNsKv(STUDY_NS),
            del: (k: string) => this.pluginKvDel(STUDY_NS, k),
          },
          getCurrentSessionId: () => owner ?? this.state.sessionId,
          getStudySettings: () => this.state.settings.study,
          ensureStudySession: (topic) => this.ensureStudySession(topic),
          onStateUpdated: (next) => {
            if (next.sessionId === this.state.sessionId) {
              this.store.set({ studyActive: true, studyState: next, floatingPanel: null });
            }
          },
          onStageFloating: (stageDoc, nextState) => {
            const preferFloat = this.state.settings.ui.interactivePanelMode === 'floating';
            if (this.state.studyActive || !preferFloat) return false;
            this.store.set({
              studyState: nextState,
              floatingPanel: {
                open: true,
                collapsed: false,
                key: stageDoc.id,
                panelId: FLOATING_PANEL_ID,
                title: stageDoc.title,
                challenge: stageDoc.challenge,
                html: stageDoc.html,
                templateId: stageDoc.templateId,
                presetKind: stageDoc.presetKind,
                initialData: stageDoc.stageData,
                packId: nextState.packId,
                unitId: nextState.unitId,
              },
            });
            return true;
          },
          getActiveStagePanelId: () => {
            if (this.state.studyActive) return STUDY_PANEL_ID;
            if (this.state.floatingPanel?.open) return this.state.floatingPanel.panelId;
            return STUDY_PANEL_ID;
          },
          onPacksUpdated: () => {
            if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:study-packs-updated'));
          },
          selectStageIndex: (idx) => this.selectStudyStageIndex(idx),
          setStudioFullscreen: (on) => {
            if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:study-fullscreen', { detail: { on } }));
          },
          closeStudio: () => this.toggleStudyMode(false),
        }),
        status: async () => ({ available: true, detail: '共视演播台引擎就绪' }),
      },
      {
        id: 'phone_control',
        title: '手机控制中枢',
        desc: '后台保活、手电/音量/亮度/波形震动、传感器与声学仪、闹钟/提醒/日历、SAF本机文件、无障碍Phone Use、通知雷达自动记账与NFC',
        tools: [
          ...buildPhoneControlTools({
            bridge: () => {
              if (!this.bridge) throw new Error('原生桥尚未就绪');
              return this.bridge;
            },
            kv: makeNsKv(PHONE_CTRL_NS),
            openPhonePanel: (tab) => this.openPanelHub('phone', tab ? { tab } : undefined),
            requestHandoff: (reason, signal) => this.requestCrossAppHandoff(reason, signal),
          }),
          ...buildMacroTools({
            kv: makeNsKv(MACROS_NS),
            getRecentTraces: () => this.collectRecentSessionTraces(),
            executeTool: (toolName, toolArgs) => this.executeRegisteredTool(toolName, toolArgs),
            onMacrosChanged: () => {
              if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:macros-changed'));
            },
            onReplayProgress: (macroName, step, total, note) => {
              const prev = this.state.crossAppTask;
              if (prev && prev.mode === 'running') {
                this.syncCrossAppOverlay({
                  ...prev,
                  phase: 'executing',
                  title: `宏「${macroName}」${step}/${total}`,
                  detail: note,
                  phaseStartedAt: Date.now(),
                });
              }
            },
          }),
        ],
        status: async () => ({
          available: true,
          detail: this.state.device?.platform === 'android' ? 'Android 原生全能力就绪' : '浏览器模式（支持震动/网络/音频等回落）',
        }),
      },
      {
        id: 'browser',
        title: '内置轻量浏览器',
        desc: '独立无沙箱限制轻浏览器引擎：应用内流畅播 B 站/直链视频与网页，支持 AI 查看画面、点击、搜索与视频快进倍速',
        tools: buildBrowserTools({
          bridge: () => {
            if (!this.bridge) throw new Error('设备桥尚未就绪');
            return this.bridge;
          },
          supportsNativeBrowser: () => this.supports('browser.open'),
          prepareWorkspace: (target, mode) => this.prepareWorkspaceBrowser(target, mode),
          openWebBrowser: (target, mode, forceMode) => this.openWebBrowserTarget(target, mode, forceMode),
          setWebBrowserMode: (mode) => this.setWebBrowserMode(mode),
          closeWebBrowser: () => this.closeWebBrowser(),
          controlWebVideo: (cmd, params) => this.controlWebBrowserVideo(cmd, params),
          getWebBrowserState: () => this.state.webBrowser,
          saveScreenshotTemp: async (mime, data) => {
            const meta = await saveTempFile(this.tempKv(), {
              name: 'browser_shot.jpg',
              mime,
              data,
              source: 'screenshot',
              sessionId: owner ?? this.state.sessionId ?? undefined,
            });
            if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:temp-files-changed'));
            return meta.path;
          },
        }),
        status: async () => ({
          available: true,
          detail: this.supports('browser.open') ? 'Android 原生独立浏览器引擎就绪' : '网页无沙箱轻播器就绪',
        }),
      },
      {
        id: 'vision',
        title: '图片识别 (look)',
        desc: '调用独立配置的视觉模型识别图片内容（OCR/画面/图表），让非视觉对话模型也能看图',
        tools: [
          buildLookTool({
            getSettings: () => this.state.settings,
            relay: (req) => this.relay(req),
            tempKv: this.tempKv(),
            getGalleryItems: () => this.state.galleryItems,
          }),
        ],
        status: async () => {
          const desc = describeActiveVisionModel(this.state.settings);
          return { available: !desc.startsWith('未配置'), detail: desc };
        },
      },
      {
        id: 'temp_files',
        title: '临时文件与附件箱',
        desc: '保存用户上传的图片/文档附件与 AI 临时文件（temp:... 路径），支持读写与管理',
        tools: [
          buildTempFilesTool({
            kv: this.tempKv(),
            getCurrentSessionId: () => owner ?? this.state.sessionId,
            onChanged: () => {
              if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:temp-files-changed'));
            },
          }),
        ],
        status: async () => ({ available: true, detail: '本地 temp: 工作空间就绪' }),
      },
      {
        id: 'media',
        title: '富媒体与 Excel 推送',
        desc: '向对话发送图片、视频、语音磁带卡、纯手机生成可交互 Excel(.xlsx/.csv) 表格、PDF、代码与压缩包卡片',
        tools: buildMediaTools({
          tempKv: this.tempKv(),
          relay: (req) => this.relay(req),
          getGalleryItems: () => this.state.galleryItems,
          getCurrentSessionId: () => owner ?? this.state.sessionId,
          readSafFile: this.supports('saf.read')
            ? async (relPath) => {
                const r = await this.bridge!.native<{ name?: string; mime?: string; text?: string; base64?: string }>('saf.read', {
                  name: relPath,
                  path: relPath,
                  binary: true,
                });
                return {
                  name: r?.name || relPath.split('/').pop() || 'file',
                  mime: r?.mime || 'application/octet-stream',
                  ...(typeof r?.text === 'string' ? { text: r.text } : {}),
                  ...(typeof r?.base64 === 'string' ? { data: r.base64 } : {}),
                };
              }
            : undefined,
          readComputerFile: this.computer
            ? async (cPath) => {
                const f = await this.computer!.read(cPath, 4 * 1024 * 1024);
                if (f.truncated) {
                  throw new Error(`电脑文件「${f.path.split(/[\\/]/).pop() || cPath}」超过 4MB 传输上限，无法完整读取解析`);
                }
                return {
                  name: f.path.split(/[\\/]/).pop() || 'file',
                  ...(f.encoding === 'base64' ? { data: f.content } : { text: f.content }),
                };
              }
            : undefined,
          speakLocal: (text) => this.speak(text),
          openFloatingVideo: (url, title) => this.openMediaInFloatingBrowser(url, title),
          onTempFilesChanged: () => {
            if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:temp-files-changed'));
          },
        }),
        status: async () => ({ available: true, detail: '支持图片/视频/语音/Excel(.xlsx)/PDF/ZIP 卡片' }),
      },
      {
        id: 'pet',
        title: '桌宠工坊',
        desc: '可定义骨骼白模、全部位自由拼装换装、60fps 弹簧物理、动作/行为规则注册（预留世界与 AI 自主意识接口）',
        tools: buildPetTools({
          getBundle: async () => this.state.petBundle ?? (await this.loadPetState()),
          commitBundle: (next) => this.savePetBundle(next),
          dispatchIntents: (intents, cid) => this.dispatchPetIntents(intents, cid),
          openPetStudio: () => this.openPanelHub('pet'),
          generateAnimeSprite: (opts) => this.generateAnimePetSprite(opts),
          generateMotionPoseFrames: (opts) => this.generateMotionPoseFrames(opts),
        }),
        status: async () => {
          const b = this.state.petBundle;
          const active = b?.characters.find((c) => c.id === b.prefs.activeCharacterId);
          return {
            available: true,
            detail: b?.prefs.enabled && active ? `陪伴中 · ${active.name}（${active.rigId}）` : '已就绪（在 /pet 或对话中召唤）',
          };
        },
      },
      {
        id: 'chatroom',
        title: '聊天室与主动消息',
        desc: '单聊/群聊陪伴空间，支持主动逛网发现最新政策与好玩新鲜事，AI 可自主修改关注话题、情报源与巡检节奏并可撤销',
        tools: buildChatroomTools({
          kv: this.chatroomKv(),
          relay: (req) => this.bridge!.relay(req),
          getSearchConfig: () => this.state.settings.webSearch,
          getTrustedLocalHosts: () => this.state.settings.trustedLocalHosts,
          onChanged: () => {
            void this.refreshChatroomState();
          },
          onTriggerPulse: async (opts) => {
            const res = await this.triggerProactivePulse(opts);
            return `${res.status}: ${res.note}`;
          },
          onPostMessage: async (roomId, msg) => {
            const viewing = this.state.page === 'chatroom' && this.state.activeChatRoomId === roomId;
            await appendRoomMessages(this.chatroomKv(), roomId, [msg], { markUnread: !viewing });
            await this.refreshChatroomState(roomId);
            const roomName = this.state.chatroomBundle?.rooms.find((r) => r.id === roomId)?.name || '聊天室';
            if (!viewing) void this.notifyChatroomArrival(roomId, roomName, msg.senderName, msg.text);
          },
        }),
        status: async () => {
          const b = this.state.chatroomBundle;
          if (!b) return { available: true, detail: '聊天室已就绪' };
          const activeTopics = b.topics.filter((t) => t.enabled).length;
          return {
            available: true,
            detail: `${b.rooms.length} 房间 · ${activeTopics} 个话题 · 主动${b.schedule.enabled ? `开(${b.schedule.intervalMin}分)` : '关'}`,
          };
        },
      },
      {
        id: 'recorder',
        title: '跨应用录屏演播',
        desc: '录制 Polaris 与外部应用操作视频（发抖音/B站），支持 AI 触控波纹、安全区步骤字幕、时间轴 SRT 导出与无损掐头去尾',
        tools: [
          buildScreenRecorderTool({
            bridge: () => this.bridge,
            getPrefs: () => this.state.recorderPrefs,
            updatePrefs: (patch) => this.updateRecorderPrefs(patch),
            getLiveState: () => this.state.recorderState,
          }),
        ],
        status: async () => ({
          available: true,
          detail: this.supports('screen.record.start')
            ? 'Android 原生 MediaProjection 跨应用录屏与特效层就绪'
            : '网页预览模式（支持预设/构图/SRT，Android App 内启用硬件录屏）',
        }),
      },
    ];
    const builtinIds = new Set([...base.map((c) => c.id), ...extended.map((c) => c.id), ...lifeCaps.map((c) => c.id)]);
    const caps: Capability[] = [...base, ...extended, ...lifeCaps];
    // 内置终端：轻量版安装包里直接不装配。PHONE_FULL 放在条件最前面，构建期就能把整块代码摇掉
    const terminal = this.getTerminal();
    if (PHONE_FULL && terminal && !builtinIds.has('terminal')) {
      caps.push(
        buildTerminalCapability({
          terminal,
          settings: () => this.state.settings,
          getCurrentChatId: () => owner ?? this.state.sessionId,
          updateSettings: (next, reason) => this.updateSettings(next, reason),
        }),
      );
    }
    return [...caps, ...plugins.filter((p) => !builtinIds.has(p.id)).map((m) => this.pluginCap(m))];
  }

  // ------------------------------------------------------------ 交互卡片挂起与回填

  private pushInteractiveToOverlay(ownerSid: string, payload: InteractiveCardPayload, vibrate: boolean): void {
    const prev = this.state.crossAppTask;
    if (ownerSid && this.activeCrossAppSessionId !== ownerSid && !this.overlayChatSessionId) {
      this.overlayChatSessionId = ownerSid;
    }
    const latest = this.latestOverlayMessages(ownerSid || this.state.sessionId);
    this.syncCrossAppOverlay({
      sessionId: ownerSid,
      mode: 'interactive',
      step: prev?.sessionId === ownerSid ? prev.step : 0,
      title: payload.title || '需要你的作答',
      detail: interactiveHintText(payload),
      appName: prev?.appName ?? '',
      logs: prev?.sessionId === ownerSid ? prev.logs : [],
      userText: prev?.userText || latest.userText,
      replyText: prev?.replyText || latest.replyText,
      approval: null,
      interactive: payload,
    });
    if (vibrate) {
      void this.bridge?.native('vibrate', { pattern: [0, 70, 50, 90] }).catch(() => {});
    }
  }

  private findPendingInteractive(preferredSid?: string | null): { sessionId: string; payload: InteractiveCardPayload } | null {
    if (preferredSid) {
      for (const entry of this.pendingInteractives.values()) {
        if (entry.sessionId === preferredSid) return entry;
      }
    }
    const first = this.pendingInteractives.values().next().value;
    return first ?? null;
  }

  askInteractive(payload: InteractiveCardPayload, signal?: AbortSignal, owner?: string): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      const callId = payload.callId;
      // 查找该 callId 所属的正在运行的会话（供后台待办提醒与悬浮窗同步使用）
      const ownerSid = owner ??
        Object.values(this.state.turns).find((t) => t.tools.some((x) => x.id === callId))?.sessionId ??
        this.state.sessionId;
      const sidKey = ownerSid ?? '';
      this.pendingInteractives.set(callId, { sessionId: sidKey, payload });
      if (ownerSid) {
        this.store.set((s) => ({
          awaitingInteractiveBySession: { ...s.awaitingInteractiveBySession, [ownerSid]: payload.title || '需要你的作答' },
        }));
      }
      let done = false;
      let timer: number | undefined;
      const finish = (answer: Record<string, unknown>): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) window.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.interactiveResolves.delete(callId);
        this.pendingInteractives.delete(callId);
        if (ownerSid) {
          this.store.set((s) => {
            const next = { ...s.awaitingInteractiveBySession };
            delete next[ownerSid];
            return { awaitingInteractiveBySession: next };
          });
        }
        // 双向同步：无论从主界面还是悬浮窗提交/跳过/取消，统一消退悬浮窗阻塞表单
        const curOverlay = this.state.crossAppTask;
        if (curOverlay?.mode === 'interactive' && curOverlay.interactive?.callId === callId) {
          const nextPending = this.findPendingInteractive(ownerSid);
          if (nextPending) {
            this.pushInteractiveToOverlay(nextPending.sessionId, nextPending.payload, false);
          } else if (ownerSid && this.aborts.has(ownerSid)) {
            const receipt =
              answer.__skipped === true
                ? '已跳过，AI 继续中…'
                : answer.__cancelled === true
                  ? '已取消作答'
                  : answer.__timeout === true
                    ? '等待超时，AI 继续中…'
                    : '已提交回答，AI 继续中…';
            this.syncCrossAppOverlay({
              ...curOverlay,
              mode: this.crossAppPaused ? 'paused' : 'running',
              detail: receipt,
              approval: null,
              interactive: null,
            });
          } else {
            this.syncCrossAppOverlay(null);
          }
        }
        resolve(answer);
      };
      const onAbort = (): void => finish({ __cancelled: true });
      if (signal?.aborted) {
        finish({ __cancelled: true });
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = window.setTimeout(() => finish({ __timeout: true }), 180_000);
      this.interactiveResolves.set(callId, finish);

      const inBg = typeof document !== 'undefined' && document.hidden === true;
      const overlayLinked = Boolean(
        ownerSid && (this.activeCrossAppSessionId === ownerSid || this.overlayChatSessionId === ownerSid),
      );
      if (overlayLinked || inBg) {
        this.pushInteractiveToOverlay(sidKey, payload, true);
      }
      this.emitPetEvent({ kind: 'ai.interactive', at: Date.now(), detail: payload.title });
    });
  }

  respondInteractive(callId: string, answer: Record<string, unknown>): boolean {
    const fn = this.interactiveResolves.get(callId);
    if (!fn) return false;
    fn(answer);
    return true;
  }

  // ------------------------------------------------------------ 纯本地画图与动态画廊引擎（零电脑依赖）

  async drawImage(opts: {
    prompt: string;
    size?: string;
    n?: number;
    usePersona?: boolean;
    personaId?: string;
    referenceImage?: string;
    addToGallery?: boolean;
    scene?: string;
  }): Promise<GalleryItemDoc[]> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    const cfg = resolveImageGenConfig(this.state.settings);
    if (!cfg) {
      throw new Error('尚未配置画图模型：请在「工作台 → 画廊 → 配置」或「设置 → 模型服务」中添加一个画图模型');
    }
    const personas = this.state.galleryPersonas;
    const pickedPersona = opts.personaId
      ? personas.find((p) => p.id === opts.personaId || p.name === opts.personaId) ?? null
      : opts.usePersona && personas.length
        ? personas[Math.floor(Math.random() * personas.length)]
        : null;
    const imgProvider = cfg.providerId
      ? this.state.settings.providers.find((x) => x.id === cfg.providerId && x.enabled !== false) ?? null
      : null;
    const generated = imgProvider
      ? await this.runProviderOp(
          imgProvider,
          (_p, apiKey) =>
            generateImages({ ...cfg, apiKey }, (req) => this.bridge!.relay(req), {
              prompt: opts.prompt,
              size: opts.size || cfg.size,
              n: opts.n ?? 1,
              referenceImage: opts.referenceImage || pickedPersona?.dataUrl,
            }),
          { notifySwitch: true },
        )
      : await generateImages(cfg, (req) => this.bridge!.relay(req), {
          prompt: opts.prompt,
          size: opts.size || cfg.size,
          n: opts.n ?? 1,
          referenceImage: opts.referenceImage || pickedPersona?.dataUrl,
        });
    const docs: GalleryItemDoc[] = generated.map((g) => ({
      id: newId('gal'),
      dataUrl: g.dataUrl,
      scene: opts.scene || opts.prompt.slice(0, 60),
      prompt: g.revisedPrompt || opts.prompt,
      model: cfg.model,
      ref: pickedPersona?.name || '',
      at: Date.now(),
    }));
    if (opts.addToGallery !== false) {
      for (const d of docs) {
        if (this.repo?.putGalleryItem) await this.repo.putGalleryItem(d);
      }
      await this.trimAndSyncGallery();
    }
    // 同步落盘一份到 temp: 临时文件空间，方便 AI 后续用 look / temp_files 引用
    for (const d of docs) {
      const m = /^data:(image\/[^;]+);base64,(.+)$/i.exec(d.dataUrl);
      if (m) {
        void saveTempFile(this.tempKv(), {
          name: `${(d.scene || 'draw').slice(0, 24)}.png`,
          mime: m[1],
          data: m[2],
          source: 'draw',
          sessionId: this.state.sessionId ?? undefined,
        }).catch(() => {});
      }
    }
    return docs;
  }

  private async trimAndSyncGallery(): Promise<void> {
    if (!this.repo?.listGalleryItems) return;
    const all = await this.repo.listGalleryItems();
    const keep = this.state.settings.galleryDock.keep || 40;
    if (all.length > keep) {
      const victims = all.slice(0, all.length - keep);
      for (const v of victims) await this.repo.removeGalleryItem?.(v.id);
    }
    this.store.set({ galleryItems: await this.repo.listGalleryItems() });
  }

  async galleryRunOnce(sceneOverride?: string): Promise<{ ok: boolean; error?: string }> {
    if (this.state.galleryBusy) return { ok: false, error: '正在生图中，请稍候' };
    const gd = this.state.settings.galleryDock;
    const scene = (sceneOverride ?? '').trim() || (gd.scenes.length ? gd.scenes[Math.floor(Math.random() * gd.scenes.length)] : '');
    const prompt = buildGalleryPrompt(gd.prompt, scene);
    if (!prompt) {
      const msg = '请先在画廊配置中填写通用提示词或场景池';
      this.store.set({ galleryLastErr: msg });
      return { ok: false, error: msg };
    }
    this.store.set({ galleryBusy: true, galleryLastErr: '' });
    try {
      await this.drawImage({
        prompt,
        scene,
        n: gd.n,
        usePersona: gd.usePersona,
        addToGallery: true,
      });
      this.galleryLastTick = Date.now();
      return { ok: true };
    } catch (e) {
      const err = this.errorText(e);
      this.store.set({ galleryLastErr: err });
      return { ok: false, error: err };
    } finally {
      this.store.set({ galleryBusy: false });
    }
  }

  galleryEnqueueScene(scene: string, opts: { rawPrompt?: string; usePersona?: boolean } = {}): void {
    const clean = scene.trim();
    if (!clean) return;
    this.gallerySceneQueue.push({ scene: clean.slice(0, 300), rawPrompt: opts.rawPrompt, usePersona: opts.usePersona });
    if (this.gallerySceneQueue.length > 24) this.gallerySceneQueue = this.gallerySceneQueue.slice(-24);
    this.store.set({ galleryScenePending: this.gallerySceneQueue.length });
    void this.drainGalleryQueue();
  }

  galleryEnqueueFromText(text: string): number {
    const chunks = splitTextChunks(text, 260, 6);
    for (const c of chunks) this.gallerySceneQueue.push({ scene: c });
    if (this.gallerySceneQueue.length > 24) this.gallerySceneQueue = this.gallerySceneQueue.slice(-24);
    this.store.set({ galleryScenePending: this.gallerySceneQueue.length });
    if (chunks.length) {
      this.toast(`已按文本分片排入 ${chunks.length} 张画廊任务`, 'info');
      void this.drainGalleryQueue();
    }
    return chunks.length;
  }

  private async drainGalleryQueue(): Promise<void> {
    if (this.galleryDraining || this.gallerySceneQueue.length === 0) return;
    this.galleryDraining = true;
    this.store.set({ galleryBusy: true, galleryLastErr: '' });
    try {
      while (this.gallerySceneQueue.length > 0) {
        const job = this.gallerySceneQueue.shift()!;
        this.store.set({ galleryScenePending: this.gallerySceneQueue.length });
        const gd = this.state.settings.galleryDock;
        const prompt = job.rawPrompt || buildGalleryPrompt(gd.sceneAppend || gd.prompt, job.scene);
        if (!prompt) continue;
        try {
          await this.drawImage({
            prompt,
            scene: job.scene,
            n: 1,
            usePersona: job.usePersona ?? gd.sceneUsePersona,
            addToGallery: true,
          });
        } catch (e) {
          this.store.set({ galleryLastErr: this.errorText(e) });
        }
      }
    } finally {
      this.galleryDraining = false;
      this.store.set({ galleryBusy: false, galleryScenePending: this.gallerySceneQueue.length });
    }
  }

  async galleryRemoveItem(id: string): Promise<void> {
    if (this.repo?.removeGalleryItem) await this.repo.removeGalleryItem(id);
    this.store.set((s) => ({ galleryItems: s.galleryItems.filter((x) => x.id !== id) }));
  }

  async galleryAddPersona(name: string, dataUrl: string): Promise<void> {
    const doc: GalleryPersonaDoc = { id: newId('pers'), name: name.trim() || '形象图', dataUrl, at: Date.now() };
    if (this.repo?.putGalleryPersona) await this.repo.putGalleryPersona(doc);
    this.store.set((s) => ({ galleryPersonas: [...s.galleryPersonas, doc] }));
  }

  async galleryRemovePersona(id: string): Promise<void> {
    if (this.repo?.removeGalleryPersona) await this.repo.removeGalleryPersona(id);
    this.store.set((s) => ({ galleryPersonas: s.galleryPersonas.filter((x) => x.id !== id) }));
  }

  private syncGalleryTimer(): void {
    if (this.galleryTimer !== undefined) {
      window.clearInterval(this.galleryTimer);
      this.galleryTimer = undefined;
    }
    const gd = this.state.settings.galleryDock;
    if (!gd.run) {
      this.store.set({ galleryNextIn: 0 });
      return;
    }
    this.galleryLastTick = Date.now();
    this.galleryTimer = window.setInterval(() => {
      const cur = this.state.settings.galleryDock;
      if (!cur.run) return;
      if (this.state.galleryBusy) {
        this.store.set({ galleryNextIn: 0 });
        return;
      }
      const gapSec = Math.max(5, cur.gap || 25);
      const elapsed = Math.floor((Date.now() - this.galleryLastTick) / 1000);
      const left = Math.max(0, gapSec - elapsed);
      this.store.set({ galleryNextIn: left });
      if (left === 0) void this.galleryRunOnce();
    }, 2000);
  }

  // ------------------------------------------------------------ 会话与上下文透视/压缩

  private computeSessionInsight(doc: SessionDoc | null): SessionCtxInsight {
    const settings = this.state.settings;
    const resolved = resolveActiveModel(settings, doc?.modelRef, doc?.providerId);
    const windowTokens = resolved?.model.capabilities.maxInputTokens ?? 64_000;
    const policy = clampCtxPolicy(doc?.ctxPolicy ?? settings.ctxPolicy);
    const msgs = doc?.messages ?? [];
    const existing = doc ? this.state.ctxBySession[doc.id] : undefined;

    // 真实发给模型的消息 + 工具 Schema 精准估算（按 Cap 三态暴露后的实际直出工具计算，避免虚高误触自动压缩）
    const vision = !!resolved?.model.capabilities.vision;
    const toolsAllowed = resolved?.model.capabilities.tools !== false;
    const workMode: 'general' | 'computer' =
      doc?.workMode === 'computer' || (doc && doc.id === this.state.sessionId && this.state.activeWorkMode === 'computer')
        ? 'computer'
        : 'general';
    const floatingStudy = Boolean(
      doc && doc.id === this.state.sessionId && this.state.floatingPanel?.open && (this.state.floatingPanel.packId || this.state.floatingPanel.presetKind || this.state.floatingPanel.panelId === FLOATING_PANEL_ID),
    );
    const studyActive = workMode !== 'computer' && Boolean(doc?.studyMode || (doc && doc.id === this.state.sessionId && this.state.studyActive) || floatingStudy);
    const routerCtx = this.buildCapRouterContext(vision, toolsAllowed, workMode, studyActive);
    const activeTools = buildActiveModelTools(routerCtx);
    const toolSpecs = activeTools.map(toToolSpec);
    const capDirectory = buildCapDirectoryPrompt(routerCtx);
    const insightScope = this.activeMemoryScope();
    const insightAssembled = assembleMemory(this.state.memorySnapshot.items, this.state.memorySnapshot.metas, {
      scope: insightScope,
      inheritGlobalRules: insightScope !== GLOBAL_MEMORY_SCOPE,
      mode: settings.promptMode,
      maxChars: settings.promptMode === 'compact' ? settings.runtime.compactMemoryChars : undefined,
      config: settings.memory,
    });
    // extraSystem 估算：与发送链路同款动静分离（稳定段进 system、动态段进 turnPrefix），
    // 避免低估真实 prompt 体积；不依赖会话进行时状态，取各场景开关的静态层 + 动态层量级
    const insightPetParts = this.state.petBundle?.prefs.enabled && capEnabled(settings, 'pet')
      ? buildPetSystemPromptParts(this.state.petBundle, this.petRecentActions)
      : { static: '', dynamic: '' };
    const insightFollowupParts = shouldUseInlineFollowup({ settings, studyActive, novelEnabled: settings.novel.enabled })
      ? buildInlineFollowupInstructionParts({ template: settings.followup.template, recentSuggestions: this.recentFollowups })
      : { static: '', dynamic: '' };
    const insightExtraSystem = [insightPetParts.static, insightFollowupParts.static].filter(Boolean).join('\n\n') || undefined;
    const system = buildSystemPrompt(settings, {
      now: new Date(),
      device: this.state.device,
      caps: this.state.caps.filter((c) => capEnabled(settings, c.id) && this.state.capStatus[c.id]?.available !== false).map((c) => c.title),
      computer: this.state.capStatus.computer?.info ?? null,
      memory: this.state.memory,
      memoryStatic: insightAssembled.staticText,
      extraSystem: insightExtraSystem,
      workMode,
      capDirectory,
      workspace: {
        open: this.state.workspacePanel.open,
        collapsed: this.state.workspacePanel.collapsed,
        mode: this.state.workspacePanel.mode,
        activePanelId: this.state.workspacePanel.tabs.find((t) => t.panelId === this.state.workspacePanel.activeTabId)?.panelId ?? null,
      },
    });
    const insightTurnPrefixParts: string[] = [];
    if (settings.promptMode === 'full') insightTurnPrefixParts.push(buildTurnTimeNote(new Date()));
    if (insightAssembled.dynamicText) insightTurnPrefixParts.push(insightAssembled.dynamicText);
    if (insightPetParts.dynamic) insightTurnPrefixParts.push(insightPetParts.dynamic);
    if (insightFollowupParts.dynamic) insightTurnPrefixParts.push(insightFollowupParts.dynamic);
    const wire = buildContext(msgs, {
      system,
      maxChars: Math.max(80_000, Math.floor(windowTokens * 2.5)),
      images: vision,
      imageTurns: settings.runtime.imageTurns,
      fileTextLimit: settings.runtime.fileTextLimit,
      compactSummary: doc?.compact?.summary,
      coveredUntilMsgId: doc?.compact?.coveredUntilMsgId,
      turnPrefix: insightTurnPrefixParts.join('\n\n') || undefined,
    });
    const est = estimateWirePayload(wire, toolSpecs, doc?.tokPerChar ?? 0.45);

    // 汇总历史轮次 usage（若内存中无，则从持久化 Msg 恢复）
    const persistedHistory: UsageRecord[] = [];
    let cacheSum = { cached: 0, creation: 0, totalInput: 0, inputWithCache: 0, rounds: 0 };
    let lastCacheHitRate: number | undefined;
    for (const m of msgs) {
      if (m.role === 'assistant' && m.usage && (m.usage.promptTokens || m.usage.totalPromptTokens || m.usage.completionTokens)) {
        // 多步工具调用的持久化消息：cacheReadTokens 是全步累计，分母必须对齐 totalPromptTokens（旧数据无此字段时退回 promptTokens 并钳制）
        const inTok = m.usage.totalPromptTokens ?? m.usage.promptTokens ?? 0;
        const outTok = m.usage.completionTokens ?? 0;
        const cached = inTok > 0 ? Math.min(inTok, Math.max(0, m.usage.cacheReadTokens ?? 0)) : Math.max(0, m.usage.cacheReadTokens ?? 0);
        const creation = Math.max(0, m.usage.cacheWriteTokens ?? 0);
        const dur = Math.max(1, m.durationMs ?? 1000);
        persistedHistory.push({
          at: m.at,
          inputTokens: inTok,
          outputTokens: outTok,
          durationMs: dur,
          tps: outTok > 0 ? (outTok / dur) * 1000 : 0,
          ...(cached > 0 ? { cachedTokens: cached } : {}),
          ...(creation > 0 ? { cacheCreationTokens: creation } : {}),
          ...(m.modelId ? { model: m.modelId } : {}),
        });
        if (inTok > 0) {
          cacheSum.cached += cached;
          cacheSum.creation += creation;
          cacheSum.totalInput += inTok;
          cacheSum.inputWithCache += Math.max(0, inTok - cached);
          cacheSum.rounds += 1;
          lastCacheHitRate = Math.min(1, cached / inTok);
        }
      }
    }
    const useExistingLive = Boolean(existing?.history.length);
    const history = useExistingLive ? existing!.history : persistedHistory.slice(-16);
    const lastUsage = history[history.length - 1];
    // 若最后一条消息就是带真实 promptTokens 的助手消息，优先采用真实值 + 输出 token，否则采用精准估算
    const lastMsg = msgs[msgs.length - 1];
    const usedTokens =
      lastMsg?.role === 'assistant' && lastMsg.usage?.promptTokens
        ? lastMsg.usage.promptTokens + (lastMsg.usage.completionTokens ?? 0)
        : est.tokens;

    const finalCacheTotal = useExistingLive && existing?.cacheTotal
      ? existing.cacheTotal
      : cacheSum.rounds > 0
        ? cacheSum
        : existing?.cacheTotal;
    const finalLastHitRate = useExistingLive && existing?.lastCacheHitRate !== undefined
      ? existing.lastCacheHitRate
      : lastCacheHitRate !== undefined
        ? lastCacheHitRate
        : existing?.lastCacheHitRate;

    return {
      usedTokens,
      window: windowTokens,
      percent: windowTokens > 0 ? Math.min(1, usedTokens / windowTokens) : 0,
      toolTokens: est.toolTokens,
      messages: wire.length,
      compacting: existing?.compacting ?? false,
      compacted: !!(doc?.compact?.summary),
      exhausted: !!(doc?.compact?.exhausted),
      compactFailed: existing?.compactFailed,
      lastUsage,
      history,
      compacts: doc?.compact?.records ?? [],
      ...(finalCacheTotal ? { cacheTotal: finalCacheTotal } : {}),
      ...(finalLastHitRate !== undefined ? { lastCacheHitRate: finalLastHitRate } : {}),
      policy,
    };
  }

  private refreshSessionInsight(doc: SessionDoc | null): void {
    if (!doc) return;
    const insight = this.computeSessionInsight(doc);
    this.store.set((s) => ({ ctxBySession: { ...s.ctxBySession, [doc.id]: insight } }));
  }

  async setSessionCtxPolicy(sessionId: string | null, patch: Partial<CtxPolicy>): Promise<void> {
    if (!sessionId || !this.repo) {
      this.updateSettings({ ctxPolicy: clampCtxPolicy({ ...this.state.settings.ctxPolicy, ...patch }) });
      return;
    }
    const doc = await this.repo.get(sessionId);
    if (!doc) return;
    doc.ctxPolicy = clampCtxPolicy({ ...(doc.ctxPolicy ?? this.state.settings.ctxPolicy), ...patch });
    if (doc.compact?.exhausted) doc.compact.exhausted = false;
    await this.repo.put(doc);
    this.refreshSessionInsight(doc);
  }

  /** 手动或自动触发上下文摘要压缩（非破坏：界面消息完整保留，严格按 Msg 边界对齐展开再摘要） */
  async compactSession(sessionId: string, signal?: AbortSignal): Promise<{ ok: boolean; error?: string; tokensBefore?: number; tokensAfter?: number }> {
    if (!this.repo || !this.bridge) return { ok: false, error: '未就绪' };
    const doc = await this.repo.get(sessionId);
    if (!doc) return { ok: false, error: '会话不存在' };
    const resolved = resolveActiveModel(this.state.settings, doc.modelRef, doc.providerId);
    if (!resolved) return { ok: false, error: '未配置模型服务' };

    const policy = clampCtxPolicy(doc.ctxPolicy ?? this.state.settings.ctxPolicy);
    const windowTokens = resolved.model.capabilities.maxInputTokens || 64_000;
    const curInsight = this.computeSessionInsight(doc);
    this.store.set((s) => ({
      ctxBySession: { ...s.ctxBySession, [sessionId]: { ...curInsight, compacting: true, compactFailed: undefined } },
    }));

    try {
      // 1) 按 UI Msg 维度精确选取压缩切分点（保证尾部首条为 user，永不错位丢 assistant）
      const startIdx = doc.compact?.coveredUntilMsgId
        ? Math.max(0, doc.messages.findIndex((m) => m.id === doc.compact!.coveredUntilMsgId) + 1)
        : 0;
      const activeSlice = doc.messages.slice(startIdx);
      const cutInfo = selectMsgCompactCut(activeSlice, policy.keepRecent);
      if (!cutInfo) {
        throw new Error(`当前活跃消息仅 ${activeSlice.length} 条，不足以压缩（保留最近 ${Math.max(2, policy.keepRecent)} 条）`);
      }
      const { cut, coveredUntilMsgId } = cutInfo;

      // 2) 仅将 [已有摘要] + [0, cut) 精确展开成 WireMessage[] 送摘要
      const toSummarizeWire = msgsToWire(activeSlice.slice(0, cut), this.state.settings.runtime.fileTextLimit, false);
      if (doc.compact?.summary) {
        toSummarizeWire.unshift({ role: 'user', content: `[历史对话摘要]\n${doc.compact.summary}` });
      }
      const tailWire = msgsToWire(activeSlice.slice(cut), this.state.settings.runtime.fileTextLimit, false);
      const tokensBefore = estimateWirePayload([...toSummarizeWire, ...tailWire], [], doc.tokPerChar ?? 0.45).tokens;

      // 3) Pre-Compact 抢救反思：把即将被压缩的对话提前沉淀为长期记忆（异步不阻塞）
      if (this.state.settings.memory.enabled && this.state.settings.memory.reflectOn && this.memoryDreamer) {
        const transcript = toSummarizeWire.map(serializeWireMessage).join('\n').slice(0, 3200);
        void this.memoryDreamer.reflect({
          userText: '',
          assistantText: '',
          transcript,
          scope: this.activeMemoryScope(),
          sessionId,
          force: true,
        });
      }

      const outcome = await summarizeWireSlice(
        toSummarizeWire,
        windowTokens,
        async ({ system, user, maxTokens }) => {
          const t0 = Date.now();
          const r = await this.runProviderChat(
            resolved.provider,
            resolved.model,
            'off',
            [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            { timeoutMs: 90_000, ...(signal ? { signal } : {}) },
            {
              maxTokens: Math.max(maxTokens, resolved.model.capabilities.thinking ? 4096 : 2048),
              notifySwitch: true,
            },
          );
          if (r.usage && ((r.usage.promptTokens ?? 0) > 0 || (r.usage.completionTokens ?? 0) > 0)) {
            void this.recordBgTokenUsage(r.usage, resolved.model.id, Date.now() - t0);
          }
          return { text: r.text, truncated: r.finishReason === 'length' || r.finishReason === 'max_tokens' };
        },
        doc.tokPerChar ?? 0.45,
      );

      if (!outcome.ok || !outcome.summary) {
        throw new Error(outcome.error || '压缩失败');
      }

      const tokensAfter = estimateWirePayload(
        [{ role: 'user', content: `[历史对话摘要]\n${outcome.summary}` }, ...tailWire],
        [],
        doc.tokPerChar ?? 0.45,
      ).tokens;

      const rec: CompactRecord = {
        at: Date.now(),
        removedMessages: cut,
        tokensBefore: tokensBefore || curInsight.usedTokens,
        tokensAfter,
        summary: outcome.summary,
      };
      // P1-3：摘要跨网络等待期间会话可能已被改名/追加消息/编辑。
      // 锁内重读最新文档，校验覆盖边界消息仍存在，只把摘要字段合并进最新版本，
      // 不再用压缩前的旧整份文档整包覆盖（旧路径会把并发改名和新消息吞掉）。
      const merged = await this.withSessionLock(sessionId, async () => {
        const latest = await this.repo!.get(sessionId);
        if (!latest) return null;
        // 旧覆盖边界与切分边界必须仍在库中，且两者间距 == 本次切分条数：
        // 覆盖范围内任何一条被删/被编辑掉，间距就会漂移，本次摘要按失效处理
        const boundaryIdx = latest.messages.findIndex((m) => m.id === coveredUntilMsgId);
        if (boundaryIdx < 0) return null;
        if (startIdx > 0 && latest.messages[startIdx - 1]?.id !== doc.compact?.coveredUntilMsgId) return null;
        if (boundaryIdx !== startIdx + cut - 1) return null;
        return {
          ...latest,
          compact: {
            summary: outcome.summary,
            coveredUntilMsgId,
            records: [...(latest.compact?.records ?? []), rec].slice(-8),
            exhausted: false,
            roundsSinceCompact: 0,
          },
        } as SessionDoc;
      });
      if (!merged) {
        // 会话已删除或覆盖边界已变化：丢弃本次摘要，不改库、不报错（下次发送会重新评估）
        this.store.set((s) => ({
          ctxBySession: { ...s.ctxBySession, [sessionId]: { ...curInsight, compacting: false, compactFailed: undefined } },
        }));
        return { ok: false, error: '会话内容已变化，本次摘要未写入' };
      }
      await this.repo.put(merged);
      const nextInsight = this.computeSessionInsight(merged);
      this.store.set((s) => ({
        ctxBySession: { ...s.ctxBySession, [sessionId]: { ...nextInsight, compacting: false, compactFailed: undefined } },
      }));
      this.toast(`上下文已压缩（${rec.tokensBefore} → ${rec.tokensAfter} tokens）`, 'info');
      return { ok: true, tokensBefore: rec.tokensBefore, tokensAfter: rec.tokensAfter };
    } catch (e) {
      const reason = this.errorText(e);
      this.store.set((s) => ({
        ctxBySession: {
          ...s.ctxBySession,
          [sessionId]: { ...(s.ctxBySession[sessionId] ?? curInsight), compacting: false, compactFailed: reason },
        },
      }));
      return { ok: false, error: reason };
    }
  }

  private selectSeq = 0;

  async selectSession(id: string | null): Promise<void> {
    if (!this.repo) return;
    const seq = ++this.selectSeq;
    if (!id) {
      this.kv.remove(LAST_KEY);
      this.store.set((s) => {
        const nextCache = this.pruneMessageCache(s.messagesBySession, s.windowedSessionIds, null);
        return {
          sessionId: null,
          messages: [],
          turn: null,
          queuedTexts: [],
          novelState: IDLE_NOVEL,
          studyActive: false,
          studyState: null,
          activeWorkMode: 'general',
          activeComputerWorkspace: '',
          drawerOpen: false,
          page: 'chat',
          turns: s.turns,
          ...(nextCache !== s.messagesBySession ? { messagesBySession: nextCache } : {}),
        };
      });
      return;
    }
    const doc = await this.repo.get(id);
    if (!doc || seq !== this.selectSeq) return;
    this.kv.set(LAST_KEY, id);
    const insight = this.computeSessionInsight(doc);
    const loadedStudy = await loadStudyState(this.studyKv(), id).catch(() => null);
    if (seq !== this.selectSeq) return;
    let persistedWindowed: string[] | null = null;
    this.store.set((s) => {
      const nextWindowed = this.computeOpenInWindowIds(s, id);
      if (nextWindowed !== s.windowedSessionIds) persistedWindowed = nextWindowed;
      const freshMsgs = [...doc.messages];
      const baseCache = { ...s.messagesBySession, [id]: freshMsgs };
      const messagesBySession = this.pruneMessageCache(baseCache, nextWindowed, id);
      const windowNoticeBySession = this.pruneWindowNotices(s.windowNoticeBySession, nextWindowed, id);
      return {
        sessionId: id,
        messages: freshMsgs,
        turn: s.turns[id] ?? null,
        queuedTexts: s.queuedBySession[id] ?? [],
        novelState: s.novelBySession[id] ?? IDLE_NOVEL,
        studyActive: !!doc.studyMode,
        studyState: loadedStudy,
        activeWorkMode: doc.workMode === 'computer' ? 'computer' : 'general',
        activeComputerWorkspace: doc.computerWorkspace ?? '',
        ctxBySession: { ...s.ctxBySession, [id]: insight },
        drawerOpen: false,
        page: 'chat',
        windowedSessionIds: nextWindowed,
        messagesBySession,
        ...(windowNoticeBySession !== s.windowNoticeBySession ? { windowNoticeBySession } : {}),
      };
    });
    if (persistedWindowed) this.persistWindowedSessions(persistedWindowed);
  }

  /** 切换当前或指定会话的工作模式（常规全能 / 电脑专注模式） */
  async setSessionWorkMode(mode: 'general' | 'computer', sessionId?: string | null): Promise<void> {
    const sid = sessionId !== undefined ? sessionId : this.state.sessionId;
    if (sid === this.state.sessionId) {
      this.store.set({ activeWorkMode: mode });
    }
    if (sid && this.repo) {
      const doc = await this.repo.get(sid);
      if (doc) {
        doc.workMode = mode;
        doc.updatedAt = Date.now();
        await this.repo.put(doc);
        await this.syncList();
      }
    }
  }

  /** 切换当前或指定会话优先使用的电脑工作区 */
  async setSessionComputerWorkspace(alias: string, sessionId?: string | null): Promise<void> {
    const clean = alias.trim();
    const sid = sessionId !== undefined ? sessionId : this.state.sessionId;
    if (sid === this.state.sessionId) {
      this.store.set({ activeComputerWorkspace: clean });
    }
    if (sid && this.repo) {
      const doc = await this.repo.get(sid);
      if (doc) {
        doc.computerWorkspace = clean || undefined;
        doc.updatedAt = Date.now();
        await this.repo.put(doc);
      }
    }
  }

  /** 一键终止电脑端某个后台任务（供工具卡直接操作） */
  async stopComputerJob(jobId: string): Promise<boolean> {
    if (!this.computer?.jobStop || !jobId) return false;
    try {
      await this.computer.jobStop(jobId);
      this.toast(`已终止电脑后台任务 ${jobId}`, 'info');
      return true;
    } catch (e) {
      this.toast(`终止失败：${this.errorText(e)}`, 'error');
      return false;
    }
  }

  setDraftModel(ref: ModelRef | null): void {
    this.store.set({ draftModelRef: ref });
  }

  newSession(): void {
    void this.selectSession(null);
  }

  /** 从指定消息处分叉出一条新会话（保留此前全部上下文与模型锁，互不干扰） */
  async forkSession(sessionId: string, upToMsgId: string): Promise<string | null> {
    if (!this.repo) return null;
    const src = await this.repo.get(sessionId);
    if (!src) return null;
    const idx = src.messages.findIndex((m) => m.id === upToMsgId);
    if (idx < 0) return null;
    const now = Date.now();
    const forked: SessionDoc = {
      id: newId('s'),
      title: `${src.title.slice(0, 18)} (分支)`,
      createdAt: now,
      updatedAt: now,
      messages: src.messages.slice(0, idx + 1).map((m) => ({ ...m })),
      ...(src.providerId ? { providerId: src.providerId } : {}),
      ...(src.modelRef ? { modelRef: { ...src.modelRef } } : {}),
    };
    await this.repo.put(forked);
    await this.syncList();
    await this.selectSession(forked.id);
    this.toast(`已分叉为新会话「${forked.title}」`, 'info');
    return forked.id;
  }

  /** 删除单条消息（不打断其他消息） */
  async deleteMessage(sessionId: string, msgId: string): Promise<void> {
    if (!this.repo || this.state.turns[sessionId]) return;
    await this.withSessionLock(sessionId, async () => {
      const doc = await this.repo!.get(sessionId);
      if (!doc) return;
      const nextMsgs = doc.messages.filter((m) => m.id !== msgId);
      if (nextMsgs.length === doc.messages.length) return;
      await this.repo!.removeAiTraces?.(msgId).catch(() => undefined);
      delete doc.compact;
      doc.messages = nextMsgs;
      doc.updatedAt = Date.now();
      await this.repo!.put(doc);
      this.clearFollowup(sessionId);
      this.setSessionMessages(sessionId, doc.messages);
      this.refreshSessionInsight(doc);
    });
    await this.syncList();
    this.scheduleAutoBackup('chat-edit');
  }

  /** 编辑某条用户消息并截断其后消息重新生成 */
  async editAndResend(sessionId: string, msgId: string, newText: string): Promise<void> {
    if (!this.repo || this.state.turns[sessionId]) return;
    const clean = newText.trim();
    if (!clean) return;
    let updatedContent: UserContent | null = null;
    await this.withSessionLock(sessionId, async () => {
      const doc = await this.repo!.get(sessionId);
      if (!doc) return;
      const idx = doc.messages.findIndex((m) => m.id === msgId && m.role === 'user');
      if (idx < 0) return;
      const orig = doc.messages[idx];
      updatedContent =
        typeof orig.content === 'string'
          ? clean
          : [{ type: 'text', text: clean }, ...orig.content.filter((p) => p.type !== 'text')];
      for (const removed of doc.messages.slice(idx + 1)) await this.repo!.removeAiTraces?.(removed.id);
      delete doc.compact;
      doc.messages = [...doc.messages.slice(0, idx), { ...orig, content: updatedContent, at: Date.now() }];
      if (idx === 0) doc.title = titleFrom(updatedContent);
      doc.updatedAt = Date.now();
      await this.repo!.put(doc);
      this.setSessionMessages(sessionId, doc.messages);
    });
    if (updatedContent === null) return;
    await this.syncList();
    await this.send(updatedContent, { resend: true, sessionId });
  }

  /** 保存指定插件当前 manifest + files 的回滚快照（最近 5 版，存隔离命名空间 __plugin_backups） */
  async savePluginBackup(pluginId: string, reason = '更新前备份'): Promise<void> {
    const manifest = this.loadPlugins().find((p) => p.id === pluginId);
    if (!manifest) return;
    const files = await this.getPluginFiles(pluginId);
    const raw = await this.pluginKvGet('__plugin_backups', pluginId);
    const list: Array<{ at: number; reason: string; manifest: PluginManifest; files: Record<string, string> }> = Array.isArray(raw)
      ? (raw as Array<{ at: number; reason: string; manifest: PluginManifest; files: Record<string, string> }>)
      : [];
    const next = [{ at: Date.now(), reason, manifest, files }, ...list].slice(0, 5);
    if (this.repo?.pluginKvSet) await this.repo.pluginKvSet('__plugin_backups', pluginId, next);
  }

  /** 查看指定插件可回滚的历史版本 */
  async listPluginBackups(pluginId: string): Promise<Array<{ at: number; reason: string; version: string }>> {
    const raw = await this.pluginKvGet('__plugin_backups', pluginId);
    if (!Array.isArray(raw)) return [];
    return (raw as Array<{ at?: number; reason?: string; manifest?: PluginManifest }>).map((x) => ({
      at: Number(x.at) || 0,
      reason: String(x.reason || '历史快照'),
      version: String(x.manifest?.version || '1.0.0'),
    }));
  }

  /** 一键回退指定插件到历史版本（恢复 manifest + files，不动用户私有数据） */
  async rollbackPlugin(pluginId: string, index = 0): Promise<{ ok: boolean; manifest?: PluginManifest; error?: string }> {
    const raw = await this.pluginKvGet('__plugin_backups', pluginId);
    const list = Array.isArray(raw)
      ? (raw as Array<{ at: number; reason: string; manifest: PluginManifest; files: Record<string, string> }>)
      : [];
    const snap = list[index];
    if (!snap?.manifest) return { ok: false, error: '暂无可回退的历史版本' };
    if (snap.files && Object.keys(snap.files).length > 0) {
      if (this.bridge && this.bridge.kind === 'shell') {
        await this.bridge.native('plugin.save', { id: pluginId, files: snap.files }).catch(() => {});
      }
      if (this.repo?.savePluginFiles) {
        await this.repo.savePluginFiles(pluginId, snap.files).catch(() => {});
      }
    }
    const rest = list.filter((_, i) => i !== index);
    if (this.repo?.pluginKvSet) await this.repo.pluginKvSet('__plugin_backups', pluginId, rest);
    const all = this.loadPlugins().filter((p) => p.id !== pluginId);
    all.push(snap.manifest);
    this.savePlugins(all);
    this.store.set({ plugins: all });
    this.bumpPluginRevision(pluginId);
    this.rebuildCaps();
    return { ok: true, manifest: snap.manifest };
  }

  /** 精准局部修改插件文件（避免改一行样式重写整份 HTML 丢功能，改前自动备份） */
  async editPluginFile(
    pluginId: string,
    fileName: string,
    oldText: string,
    newText: string,
    replaceAll = false,
  ): Promise<{ ok: boolean; bytes?: number; replacements?: number; error?: string }> {
    const existing = await this.getPluginFiles(pluginId);
    const src = existing[fileName];
    if (typeof src !== 'string') return { ok: false, error: `插件「${pluginId}」中找不到文件「${fileName}」` };
    if (!oldText) return { ok: false, error: 'oldText 不能为空' };
    // 兼容 CRLF/LF
    const normSrc = src.replace(/\r\n/g, '\n');
    const normOld = oldText.replace(/\r\n/g, '\n');
    const normNew = newText.replace(/\r\n/g, '\n');
    if (!normSrc.includes(normOld)) {
      return { ok: false, error: `在 ${fileName} 中未找到匹配片段，请先用 plugin.read_file 核对原文` };
    }
    let nextContent: string;
    let replacements = 0;
    if (replaceAll) {
      const parts = normSrc.split(normOld);
      replacements = parts.length - 1;
      nextContent = parts.join(normNew);
    } else {
      const idx = normSrc.indexOf(normOld);
      replacements = 1;
      nextContent = normSrc.slice(0, idx) + normNew + normSrc.slice(idx + normOld.length);
    }
    await this.savePluginBackup(pluginId, `局部修改 ${fileName}`);
    const nextFiles = { ...existing, [fileName]: nextContent };
    if (this.bridge && this.bridge.kind === 'shell') {
      await this.bridge.native('plugin.save', { id: pluginId, files: nextFiles }).catch(() => {});
    }
    if (this.repo?.savePluginFiles) {
      await this.repo.savePluginFiles(pluginId, nextFiles).catch(() => {});
    }
    this.bumpPluginRevision(pluginId);
    return { ok: true, bytes: nextContent.length, replacements };
  }

  /** 启用或停用指定插件（停用时保留代码与数据，暂停工具注入给 AI） */
  setPluginEnabled(pluginId: string, enabled: boolean): boolean {
    const list = this.loadPlugins();
    let found = false;
    const next = list.map((p) => {
      if (p.id !== pluginId) return p;
      found = true;
      return { ...p, enabled };
    });
    if (!found) return false;
    this.savePlugins(next);
    this.store.set({ plugins: next });
    this.rebuildCaps();
    this.toast(enabled ? '已启用插件' : '已停用该插件的 AI 工具（界面与数据已保留）', 'info');
    return true;
  }

  /** 校验外部导入插件的权限声明（本机 AI 自建插件免打扰；外部导入插件未声明权限时首次轻确认） */
  async checkPluginPermission(pluginId: string | undefined, perm: PluginPermission, label: string): Promise<boolean> {
    if (!pluginId) return true;
    const plugin = this.state.plugins.find((p) => p.id === pluginId);
    if (!plugin || plugin.source !== 'import') return true;
    if (plugin.permissions?.includes(perm)) return true;
    const key = `${pluginId}:${perm}`;
    if (this.grantedPluginPerms.has(key)) return true;
    const ok = await this.openSandboxConfirm({
      title: `插件「${plugin.name}」申请权限`,
      message: `该外部导入插件未提前声明「${perm}」权限，正在请求：${label}。\n是否允许本次会话使用？`,
      confirmLabel: '允许',
      cancelLabel: '拒绝',
    });
    if (ok) this.grantedPluginPerms.add(key);
    return ok;
  }

  /** 更新热部署插件的静态源码文件（支持在工作台可视化编辑并热生效，改前自动备份） */
  async updatePluginFile(pluginId: string, fileName: string, content: string): Promise<void> {
    await this.savePluginBackup(pluginId, `更新 ${fileName}`);
    const existing = await this.getPluginFiles(pluginId);
    const nextFiles = { ...existing, [fileName]: content };
    if (this.bridge && this.bridge.kind === 'shell') {
      await this.bridge.native('plugin.save', { id: pluginId, files: nextFiles }).catch(() => {});
    }
    if (this.repo?.savePluginFiles) {
      await this.repo.savePluginFiles(pluginId, nextFiles).catch(() => {});
    }
    this.bumpPluginRevision(pluginId);
  }

  /** 触发指定插件的所有已挂载 iframe 自动热刷 */
  bumpPluginRevision(pluginId: string): void {
    const cur = this.state.pluginRevisions;
    this.store.set({ pluginRevisions: { ...cur, [pluginId]: (cur[pluginId] ?? 0) + 1 } });
  }

  /** 宿主自研轻量确认框（替代原生 window.confirm，兼容 Android WebView） */
  openSandboxConfirm(opts: { title: string; message?: string; confirmLabel?: string; cancelLabel?: string }): Promise<boolean> {
    return new Promise((resolve) => {
      this.store.set({
        sandboxDialog: {
          id: `dlg_${Date.now().toString(36)}`,
          kind: 'confirm',
          title: opts.title,
          message: opts.message,
          confirmLabel: opts.confirmLabel ?? '确认',
          cancelLabel: opts.cancelLabel ?? '取消',
          resolve: (v) => resolve(Boolean(v)),
        },
      });
    });
  }

  /** 宿主自研轻量输入框（替代原生 window.prompt，兼容 Android WebView） */
  openSandboxPrompt(opts: { title: string; message?: string; placeholder?: string }): Promise<string | null> {
    return new Promise((resolve) => {
      this.store.set({
        sandboxDialog: {
          id: `dlg_${Date.now().toString(36)}`,
          kind: 'prompt',
          title: opts.title,
          message: opts.message,
          placeholder: opts.placeholder ?? '',
          confirmLabel: '确定',
          cancelLabel: '取消',
          resolve: (v) => resolve(typeof v === 'string' ? v : null),
        },
      });
    });
  }

  resolveSandboxDialog(result: boolean | string | null): void {
    const dlg = this.state.sandboxDialog;
    if (!dlg) return;
    this.store.set({ sandboxDialog: null });
    dlg.resolve(result);
  }

  async renameSession(id: string, title: string): Promise<void> {
    if (!this.repo) return;
    await this.withSessionLock(id, async () => {
      const doc = await this.repo!.get(id);
      if (!doc) return;
      doc.title = title.trim() || doc.title;
      await this.repo!.put(doc);
    });
    await this.syncList();
    this.scheduleAutoBackup('chat-rename');
  }

  async lockSessionProvider(id: string, providerId: string | null): Promise<void> {
    if (!providerId) {
      await this.lockSessionModel(id, null);
      return;
    }
    const p = this.state.settings.providers.find((x) => x.id === providerId);
    await this.lockSessionModel(id, { providerId, modelId: p?.activeModel || p?.model || '' });
  }

  async lockSessionModel(id: string, ref: ModelRef | null): Promise<void> {
    if (!this.repo) return;
    const doc = await this.repo.get(id);
    if (!doc) return;
    if (ref && ref.providerId) {
      doc.modelRef = { ...ref };
      doc.providerId = ref.providerId;
    } else {
      delete doc.modelRef;
      delete doc.providerId;
    }
    if (doc.compact?.exhausted) doc.compact.exhausted = false;
    await this.repo.put(doc);
    this.refreshSessionInsight(doc);
    await this.syncList();
  }

  async compactSessionImages(id: string, keepRecent = 1): Promise<number> {
    if (!this.repo) return 0;
    const doc = await this.repo.get(id);
    if (!doc) return 0;
    let kept = keepRecent;
    let stripped = 0;
    for (let i = doc.messages.length - 1; i >= 0; i--) {
      const m = doc.messages[i];
      if (m.role === 'user' && hasImages(m.content) && Array.isArray(m.content)) {
        if (kept > 0) kept--;
        else {
          doc.messages[i] = {
            ...m,
            content: m.content.map((p) => (p.type === 'image' ? { type: 'text' as const, text: `[图片 ${p.name ?? ''} 已压缩释放]` } : p)),
          };
          stripped++;
        }
      }
    }
    if (stripped > 0) {
      doc.updatedAt = Date.now();
      await this.repo.put(doc);
      this.setSessionMessages(id, doc.messages);
      this.refreshSessionInsight(doc);
      await this.syncList();
    }
    return stripped;
  }

  // ------------------------------------------------------------ 多窗口对话轮播页（windowedSessionIds + 单一消息权威）

  /** 从 kv 读取窗口有序列表并对账：去重、剔除已删除/不存在的 id、截断到上限 */
  private loadWindowedSessions(validIds: string[]): string[] {
    let raw: unknown = null;
    try {
      raw = JSON.parse(this.kv.get(WINDOWED_KEY) ?? '[]');
    } catch {
      raw = null;
    }
    if (!Array.isArray(raw)) return [];
    const valid = new Set(validIds);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const x of raw) {
      if (typeof x === 'string' && valid.has(x) && !seen.has(x)) {
        seen.add(x);
        out.push(x);
        if (out.length >= MAX_WINDOWED_SESSIONS) break;
      }
    }
    return out;
  }

  private persistWindowedSessions(ids: string[]): void {
    try {
      this.kv.set(WINDOWED_KEY, JSON.stringify(ids));
    } catch (e) {
      console.warn('[polaris-phone] 窗口会话集合持久化失败', e);
    }
  }

  private setWindowedSessions(ids: string[]): void {
    this.store.set((s) => {
      const nextCache = this.pruneMessageCache(s.messagesBySession, ids, s.sessionId);
      const nextNotice = this.pruneWindowNotices(s.windowNoticeBySession, ids, s.sessionId);
      return {
        windowedSessionIds: ids,
        ...(nextCache !== s.messagesBySession ? { messagesBySession: nextCache } : {}),
        ...(nextNotice !== s.windowNoticeBySession ? { windowNoticeBySession: nextNotice } : {}),
      };
    });
    this.persistWindowedSessions(ids);
  }

  /** 清理不在窗口列表内、或已成为当前激活查看的未读完成标记 */
  private pruneWindowNotices(
    notices: Record<string, 'done' | 'error'>,
    windowedIds: string[],
    clearId?: string | null,
  ): Record<string, 'done' | 'error'> {
    const keep = new Set(windowedIds);
    let dirty = false;
    for (const k of Object.keys(notices)) {
      if (!keep.has(k) || k === clearId) {
        dirty = true;
        break;
      }
    }
    if (!dirty) return notices;
    const next: Record<string, 'done' | 'error'> = {};
    for (const k of Object.keys(notices)) {
      if (keep.has(k) && k !== clearId) next[k] = notices[k];
    }
    return next;
  }

  /** 清理离开窗口集合且非当前激活的会话消息缓存，防止内存滞留 */
  private pruneMessageCache(
    cache: Record<string, Msg[]>,
    windowedIds: string[],
    activeId: string | null,
  ): Record<string, Msg[]> {
    const keep = new Set(windowedIds);
    if (activeId) keep.add(activeId);
    let dirty = false;
    for (const k of Object.keys(cache)) {
      if (!keep.has(k)) {
        dirty = true;
        break;
      }
    }
    if (!dirty) return cache;
    const next: Record<string, Msg[]> = {};
    for (const k of Object.keys(cache)) {
      if (keep.has(k)) next[k] = cache[k];
    }
    return next;
  }

  /** 计算将 id 纳入有序窗口列表后的新数组（已在列表中保持原位；超上限自动淘汰最早的非激活/非流式/非置顶窗口） */
  private computeOpenInWindowIds(s: AppState, id: string): string[] {
    const cur = s.windowedSessionIds;
    if (cur.includes(id)) return cur;
    if (cur.length < MAX_WINDOWED_SESSIONS) return [...cur, id];
    const pinnedSet = new Set(s.sessions.filter((x) => !!x.pinned).map((x) => x.id));
    let victimIdx = cur.findIndex((x) => x !== s.sessionId && !s.turns[x] && !pinnedSet.has(x));
    if (victimIdx < 0) victimIdx = cur.findIndex((x) => x !== s.sessionId && !s.turns[x]);
    if (victimIdx < 0) victimIdx = cur.findIndex((x) => x !== s.sessionId);
    if (victimIdx < 0) victimIdx = 0;
    const next = [...cur];
    next.splice(victimIdx, 1);
    next.push(id);
    return next;
  }

  /** 单一消息写入口：所有处于窗口中或当前激活的会话，同步更新 messagesBySession[sid] 与兼容字段 state.messages */
  private setSessionMessages(sid: string, msgs: Msg[]): void {
    const copy = [...msgs];
    this.store.set((s) => {
      const isCurrent = s.sessionId === sid;
      const inWindow = s.windowedSessionIds.includes(sid);
      if (!isCurrent && !inWindow) return {};
      return {
        messagesBySession: { ...s.messagesBySession, [sid]: copy },
        ...(isCurrent ? { messages: copy } : {}),
      };
    });
  }

  /** 将指定窗口移至首位（调整位置：一键前置） */
  moveWindowToFront(id: string): void {
    const cur = this.state.windowedSessionIds;
    const idx = cur.indexOf(id);
    if (idx <= 0) return;
    const next = [id, ...cur.slice(0, idx), ...cur.slice(idx + 1)];
    this.setWindowedSessions(next);
  }

  /** 将指定窗口在有序列表内左移(-1)或右移(+1)一位 */
  moveWindowBy(id: string, delta: -1 | 1): void {
    const cur = this.state.windowedSessionIds;
    const idx = cur.indexOf(id);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= cur.length) return;
    const next = [...cur];
    const [item] = next.splice(idx, 1);
    next.splice(target, 0, item);
    this.setWindowedSessions(next);
  }

  /** 仅保留指定窗口，关闭其余所有多窗口（不删会话、不断后台流式） */
  closeOtherWindows(keepId: string): void {
    const cur = this.state.windowedSessionIds;
    if (!cur.includes(keepId) || cur.length <= 1) return;
    const activeWasOther = this.state.sessionId !== keepId;
    this.setWindowedSessions([keepId]);
    if (activeWasOther) {
      void this.selectSession(keepId);
    }
  }

  /** 一键清理所有非激活、非流式、非待交互、非置顶的空闲窗口 */
  closeIdleWindows(): number {
    const s = this.state;
    const pinnedSet = new Set(s.sessions.filter((x) => !!x.pinned).map((x) => x.id));
    const kept = s.windowedSessionIds.filter(
      (id) =>
        id === s.sessionId ||
        !!s.turns[id] ||
        !!s.awaitingInteractiveBySession[id] ||
        pinnedSet.has(id),
    );
    const removed = s.windowedSessionIds.length - kept.length;
    if (removed > 0) {
      this.setWindowedSessions(kept);
      this.toast(`已清理 ${removed} 个空闲窗口`, 'info');
    } else {
      this.toast('没有可清理的空闲窗口', 'info');
    }
    return removed;
  }

  /** 开关某会话的多窗口显示（抽屉 / 绿球入口）。移出时复用关窗焦点衔接；加入时超上限拒绝并提示 */
  toggleWindowedSession(id: string): void {
    const cur = this.state.windowedSessionIds;
    if (cur.includes(id)) {
      this.closeWindowedSession(id);
      return;
    }
    if (cur.length >= MAX_WINDOWED_SESSIONS) {
      this.toast(`最多同时显示 ${MAX_WINDOWED_SESSIONS} 个对话窗口，请先关闭一个`, 'error');
      return;
    }
    this.setWindowedSessions([...cur, id]);
    if (!this.state.messagesBySession[id]) {
      void this.ensureSessionMessagesCached(id);
    }
  }

  /** 启动时并发预加载所有窗口会话的完整消息，首帧即可渲染无需等待划过去 */
  private async preloadWindowedMessages(ids: string[]): Promise<void> {
    if (!this.repo || ids.length === 0) return;
    const pairs = await Promise.all(
      ids.map(async (id) => {
        try {
          const doc = await this.repo!.get(id);
          return doc ? ([id, [...doc.messages]] as [string, Msg[]]) : null;
        } catch {
          return null;
        }
      }),
    );
    this.store.set((s) => {
      const allowed = new Set(s.windowedSessionIds);
      if (s.sessionId) allowed.add(s.sessionId);
      let next = s.messagesBySession;
      let changed = false;
      for (const item of pairs) {
        if (!item) continue;
        const [id, msgs] = item;
        if (!allowed.has(id) || next[id]) continue;
        if (!changed) {
          next = { ...next };
          changed = true;
        }
        next[id] = msgs;
      }
      if (!changed) return {};
      return {
        messagesBySession: next,
        ...(s.sessionId && !s.messages.length && next[s.sessionId]?.length ? { messages: next[s.sessionId] } : {}),
      };
    });
  }

  /** 拉取单个会话完整消息进统一缓存 */
  private async ensureSessionMessagesCached(id: string): Promise<void> {
    if (!this.repo) return;
    const st = this.state;
    if ((!st.windowedSessionIds.includes(id) && st.sessionId !== id) || st.messagesBySession[id]) return;
    try {
      const doc = await this.repo.get(id);
      if (!doc) return;
      const now = this.state;
      if ((!now.windowedSessionIds.includes(id) && now.sessionId !== id) || now.messagesBySession[id]) return;
      const copy = [...doc.messages];
      this.store.set({
        messagesBySession: { ...now.messagesBySession, [id]: copy },
        ...(now.sessionId === id ? { messages: copy } : {}),
      });
    } catch (e) {
      console.warn('[polaris-phone] 加载窗口会话消息失败', e);
    }
  }

  /** 批量补齐窗口集合内缺失的消息缓存（幂等） */
  ensureWindowedMessagesCached(): void {
    const { windowedSessionIds, messagesBySession } = this.state;
    for (const id of windowedSessionIds) {
      if (!messagesBySession[id]) void this.ensureSessionMessagesCached(id);
    }
  }

  /** 关闭某会话的窗口显示：仅移出窗口列表，不删会话、不影响后台流式；若关闭的是当前激活窗，自动切到相邻窗 */
  closeWindowedSession(id: string): void {
    const cur = this.state.windowedSessionIds;
    const idx = cur.indexOf(id);
    if (idx < 0) return;
    const next = [...cur.slice(0, idx), ...cur.slice(idx + 1)];
    const wasActive = this.state.sessionId === id;
    const neighborId = wasActive ? (next[idx] ?? next[idx - 1] ?? null) : null;
    this.setWindowedSessions(next);
    if (wasActive) {
      void this.selectSession(neighborId);
    }
  }

  /** 删除会话时同步剔除窗口列表与消息缓存，并返回原位置相邻窗口 id */
  private removeWindowedSession(id: string): string | null {
    const cur = this.state.windowedSessionIds;
    const idx = cur.indexOf(id);
    const nextIds = idx >= 0 ? [...cur.slice(0, idx), ...cur.slice(idx + 1)] : cur;
    const neighborId = idx >= 0 ? (nextIds[idx] ?? nextIds[idx - 1] ?? null) : null;
    const nextCache = { ...this.state.messagesBySession };
    delete nextCache[id];
    const nextNotice = this.pruneWindowNotices(this.state.windowNoticeBySession, nextIds, id);
    this.store.set({
      ...(idx >= 0 ? { windowedSessionIds: nextIds } : {}),
      messagesBySession: nextCache,
      ...(nextNotice !== this.state.windowNoticeBySession ? { windowNoticeBySession: nextNotice } : {}),
    });
    if (idx >= 0) this.persistWindowedSessions(nextIds);
    return neighborId;
  }

  async togglePinSession(id: string): Promise<void> {
    if (!this.repo) return;
    const doc = await this.repo.get(id);
    if (!doc) return;
    doc.pinned = !doc.pinned;
    await this.repo.put(doc);
    // 置顶联动：置顶某会话时若在多窗口中，同步前置到首位
    if (doc.pinned && this.state.windowedSessionIds.includes(id)) {
      this.moveWindowToFront(id);
    }
    await this.syncList();
  }

  async deleteSession(id: string): Promise<void> {
    if (!this.repo) return;
    composerDrafts.discard(id);
    this.removedSessions.add(id);
    this.stop(id);
    this.stopNovel(id);
    this.clearFollowup(id);
    const neighborId = this.removeWindowedSession(id);
    await this.withSessionLock(id, async () => {
      await this.repo!.removeAiTracesBySession?.(id);
      await this.repo!.remove(id);
    });
    this.store.set((s) => {
      const nextQ = { ...s.queuedBySession };
      delete nextQ[id];
      const nextCtx = { ...s.ctxBySession };
      delete nextCtx[id];
      return {
        queuedBySession: nextQ,
        ctxBySession: nextCtx,
        ...(s.sessionId === id ? { queuedTexts: [] } : {}),
      };
    });
    if (this.state.sessionId === id) await this.selectSession(neighborId);
    // review 修复（P1-1「已提交但列表刷新失败只重试刷新」）：落库成功后列表刷新失败
    // 不再向上抛——数据已删，向上抛会让 UI 显示「请重试」并诱导用户重复执行整条删除路径
    //（重复 backup/邻居选中）。刷新失败交给 syncList 对账与下次列表读取兜底。
    try {
      await this.syncList();
    } catch (e) {
      console.warn('[polaris-phone] 删除已提交但列表刷新失败', e);
    }
    if (this.state.sessions.length === 0) {
      this.explicitSessionsCleared = true;
      markSessionsExplicitlyCleared(this.kv);
    } else {
      this.scheduleAutoBackup('chat-delete');
    }
  }

  private async syncList(): Promise<void> {
    if (!this.repo) return;
    const sessions = await this.repo.list();
    // 窗口列表对账：会话可能被跨端/其他入口删除，剔除陈旧 id 并清理缓存
    const validIds = new Set(sessions.map((s) => s.id));
    const windowed = this.state.windowedSessionIds.filter((id) => validIds.has(id));
    const changed = windowed.length !== this.state.windowedSessionIds.length;
    if (changed) this.persistWindowedSessions(windowed);
    this.store.set((s) => {
      const nextCache = changed ? this.pruneMessageCache(s.messagesBySession, windowed, s.sessionId) : s.messagesBySession;
      const nextNotice = changed ? this.pruneWindowNotices(s.windowNoticeBySession, windowed, s.sessionId) : s.windowNoticeBySession;
      return {
        sessions,
        ...(changed ? { windowedSessionIds: windowed } : {}),
        ...(nextCache !== s.messagesBySession ? { messagesBySession: nextCache } : {}),
        ...(nextNotice !== s.windowNoticeBySession ? { windowNoticeBySession: nextNotice } : {}),
      };
    });
    if (sessions.length > 0 && !this.state.storageAnomaly) {
      this.explicitSessionsCleared = false;
      updateDataSentinel(this.kv, { sessionsCount: sessions.length });
    }
  }

  private formatStorageError(e: unknown, fallbackPrefix = '本地存储写入失败'): string {
    const name = e instanceof Error ? e.name : '';
    const msg = this.errorText(e);
    if (name === 'QuotaExceededError' || /quota/i.test(msg)) {
      return `${fallbackPrefix}：手机可用存储空间不足（QuotaExceededError），请先清理画廊或临时文件后重试`;
    }
    if (name === 'InvalidStateError' || /closing|closed/i.test(msg)) {
      return `${fallbackPrefix}：本地数据库连接已中断（${name || 'InvalidStateError'}），请重试或重启应用`;
    }
    return `${fallbackPrefix}：${msg}`;
  }

  // ------------------------------------------------------------ 对话（多会话并发流式）

  async send(content: UserContent, opts: { resend?: boolean; sessionId?: string; maxStepsOverride?: number } = {}): Promise<boolean> {
    if (!this.repo || !this.bridge) {
      this.toast('应用尚未初始化完成，请稍后重试', 'error');
      return false;
    }
    if (this.state.storageAnomaly) {
      this.toast('本地数据处于异常恢复态，请先完成快照恢复或确认继续后再发送', 'error');
      return false;
    }
    const targetSessionId = opts.sessionId ?? this.state.sessionId;
    const key = targetSessionId ?? this.state.newDraftId;
    if (this.clearing || this.preparing.has(key) || this.aborts.has(key) || this.state.turns[key] || this.removedSessions.has(key)) return false;
    const ac = new AbortController();
    const generation = this.generation;
    const selection = this.selectSeq;
    const draftModel = targetSessionId ? null : this.state.draftModelRef;
    this.preparing.set(key, ac);
    this.store.set(s => ({ preparingBySession: { ...s.preparingBySession, [key]: '正在准备' } }));
    const active = () => generation === this.generation && !this.removedSessions.has(key) && !ac.signal.aborted;
    const release = () => {
      if (this.preparing.get(key) !== ac) return;
      this.preparing.delete(key);
      const next = { ...this.state.preparingBySession };
      delete next[key];
      this.store.set({ preparingBySession: next });
    };
    try {
      return await this.prepareSend(content, opts, targetSessionId, key, draftModel, selection, active, release);
    } finally { release(); }
  }

  private async prepareSend(content: UserContent, opts: { resend?: boolean; sessionId?: string; maxStepsOverride?: number },
    targetSessionId: string | null, key: string, draftModel: ModelRef | null, selection: number,
    active: () => boolean, release: () => void): Promise<boolean> {
    if (!this.repo) return false;
    let doc: SessionDoc | null = null;
    try {
      doc = targetSessionId ? await this.repo.get(targetSessionId) : null;
    } catch (e) {
      console.error('[polaris-phone] 读取会话失败', e);
      this.toast(this.formatStorageError(e, '读取当前对话失败'), 'error');
      return false;
    }

    if (!active() || (targetSessionId && !doc)) return false;
    const resolved = resolveActiveModel(this.state.settings, doc?.modelRef ?? draftModel, doc?.providerId);
    const problem = resolved ? validateProvider(resolved.provider) : '还没有配置模型服务，先去「模型服务」添加一个';
    if (!resolved || problem) {
      this.toast(problem ?? '模型服务配置不完整', 'error');
      this.openSettings('models');
      return false;
    }

    const now = Date.now();
    const isCurrentView = () => this.selectSeq === selection && targetSessionId === this.state.sessionId && (targetSessionId !== null || key === this.state.newDraftId);
    if (!doc) {
      doc = createSession(titleFrom(content));
      if (draftModel) doc.modelRef = draftModel;
      if (isCurrentView() && this.state.studyActive) {
        doc.studyMode = true;
      }
      if (isCurrentView() && this.state.activeWorkMode === 'computer') {
        doc.workMode = 'computer';
      }
      if (isCurrentView() && this.state.activeComputerWorkspace) {
        doc.computerWorkspace = this.state.activeComputerWorkspace;
      }
    } else if (isCurrentView() && this.state.studyActive && !doc.studyMode) {
      doc.studyMode = true;
    }
    if (opts.resend) {
      while (doc.messages.length && doc.messages[doc.messages.length - 1].role === 'assistant') doc.messages.pop();
    } else {
      const persistedContent = await this.persistContentToTemp(content, doc.id);
      doc.messages.push({ id: newId('m'), role: 'user', at: now, content: persistedContent });
    }
    if (doc.messages.filter((m) => m.role === 'user').length === 1) doc.title = titleFrom(doc.messages[0].content);
    doc.updatedAt = now;
    this.clearFollowup(doc.id);

    const preparedDoc = doc;
    try {
      await this.withSessionLock(preparedDoc.id, async () => {
        if (!active()) return;
        if (targetSessionId) {
          const latest = await this.repo!.get(targetSessionId);
          if (!latest || !active()) return;
          if (!opts.resend) {
            const added = preparedDoc.messages[preparedDoc.messages.length - 1];
            if (!latest.messages.some(m => m.id === added.id)) latest.messages.push(added);
            if (latest.messages.length === 1) latest.title = preparedDoc.title;
            Object.assign(preparedDoc, latest, { updatedAt: now });
          } else {
            for (const prior of latest.messages.slice(preparedDoc.messages.length)) await this.repo!.removeAiTraces?.(prior.id);
            delete preparedDoc.compact;
          }
        }
        if (active()) await this.repo!.put(preparedDoc);
      });
    } catch (e) {
      console.error('[polaris-phone] 保存用户消息失败', e);
      this.toast(this.formatStorageError(e, '消息未能保存到本地存储'), 'error');
      return false;
    }

    if (!active()) return false;
    if (!targetSessionId) composerDrafts.promote(key, preparedDoc.id);
    if (isCurrentView() && preparedDoc.studyMode && (!this.state.studyState || this.state.studyState.sessionId !== preparedDoc.id)) {
      const existingStudy = await loadStudyState(this.studyKv(), preparedDoc.id).catch(() => null);
      const st = existingStudy ?? createStudyState(preparedDoc.id, preparedDoc.title, this.state.settings.study.style);
      if (!existingStudy) await saveStudyState(this.studyKv(), st).catch(() => undefined);
      this.store.set({ studyState: st, studyActive: true });
    }
    const reveal = isCurrentView();
    if (!targetSessionId && key === this.state.newDraftId) this.store.set({ newDraftId: newId('draft'), draftModelRef: null });
    if (reveal) {
      this.kv.set(LAST_KEY, preparedDoc.id);
      let persistedWindowed: string[] | null = null;
      const freshMsgs = [...preparedDoc.messages];
      this.store.set((s) => {
        const nextWindowed = this.computeOpenInWindowIds(s, preparedDoc.id);
        if (nextWindowed !== s.windowedSessionIds) persistedWindowed = nextWindowed;
        const baseCache = { ...s.messagesBySession, [preparedDoc.id]: freshMsgs };
        const messagesBySession = this.pruneMessageCache(baseCache, nextWindowed, preparedDoc.id);
        const windowNoticeBySession = this.pruneWindowNotices(s.windowNoticeBySession, nextWindowed, preparedDoc.id);
        return {
          sessionId: preparedDoc.id,
          messages: freshMsgs,
          windowedSessionIds: nextWindowed,
          messagesBySession,
          ...(windowNoticeBySession !== s.windowNoticeBySession ? { windowNoticeBySession } : {}),
          page: 'chat',
          drawerOpen: false,
        };
      });
      if (persistedWindowed) this.persistWindowedSessions(persistedWindowed);
    } else {
      // 后台发送（如排队追问 / 跨会话触发）：同步刷新该会话在多窗口中的用户消息并清除旧未读标记
      this.setSessionMessages(preparedDoc.id, preparedDoc.messages);
      if (this.state.windowNoticeBySession[preparedDoc.id]) {
        const nextNotice = { ...this.state.windowNoticeBySession };
        delete nextNotice[preparedDoc.id];
        this.store.set({ windowNoticeBySession: nextNotice });
      }
    }
    try {
      await this.syncList();
    } catch (e) {
      console.warn('[polaris-phone] 刷新会话列表失败', e);
    }
    if (!active() || this.removedSessions.has(preparedDoc.id)) return true;
    this.scheduleAutoBackup('chat-user');
    release();
    await this.runTurn(preparedDoc, resolved.provider, resolved.model, resolved.effort, opts.maxStepsOverride);
    return true;
  }

  async relay(req: RelayRequest): Promise<Response> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    return this.bridge.relay(req);
  }

  enqueueText(text: string, sessionId?: string | null): void {
    const clean = text.trim();
    const sid = sessionId ?? this.state.sessionId;
    if (!clean || !sid) return;
    this.store.set((s) => {
      const nextList = [...(s.queuedBySession[sid] ?? []), clean];
      const nextMap = { ...s.queuedBySession, [sid]: nextList };
      return {
        queuedBySession: nextMap,
        ...(s.sessionId === sid ? { queuedTexts: nextList } : {}),
      };
    });
    this.toast('已排入本会话待发队列，当前回复结束后自动发送', 'info');
  }

  clearQueue(sessionId?: string | null): void {
    const sid = sessionId ?? this.state.sessionId;
    if (!sid) return;
    this.store.set((s) => {
      const nextMap = { ...s.queuedBySession };
      delete nextMap[sid];
      return {
        queuedBySession: nextMap,
        ...(s.sessionId === sid ? { queuedTexts: [] } : {}),
      };
    });
  }

  stopNovel(sessionId?: string | null): void {
    const sid = sessionId ?? this.state.sessionId;
    if (sid) {
      const t = this.novelTimers.get(sid);
      if (t !== undefined) {
        window.clearTimeout(t);
        this.novelTimers.delete(sid);
      }
      this.lastWatermarkReport.delete(sid);
      this.store.set((s) => {
        const nextMap = { ...s.novelBySession };
        delete nextMap[sid];
        return {
          novelBySession: nextMap,
          ...(s.sessionId === sid ? { novelState: IDLE_NOVEL } : {}),
        };
      });
    } else {
      for (const t of this.novelTimers.values()) window.clearTimeout(t);
      this.novelTimers.clear();
      this.lastWatermarkReport.clear();
      this.store.set({ novelBySession: {}, novelState: IDLE_NOVEL });
    }
    const anyRunning = Object.values(this.state.novelBySession).some((n) => n.running);
    if (!anyRunning) this.setKeepAliveReason('autoFlow', false);
  }

  /** 为指定会话开启/配置通用无限模式（严格按 sessionId 隔离） */
  startAutoFlow(sessionId?: string | null, opts?: { initialPrompt?: string }): void {
    const sid = sessionId ?? this.state.sessionId;
    if (!sid) return;
    const nv = this.state.settings.novel;
    const preset = getAutoFlowPreset(nv.presetId);
    const maxRounds = nv.maxRounds > 0 ? nv.maxRounds : Infinity;
    const nextNs: NovelRunState = {
      running: true,
      done: 0,
      left: maxRounds,
      presetId: preset.id,
      presetName: preset.name,
      triggerMode: nv.triggerMode,
      phase: nv.triggerMode === 'watermark' ? 'waiting_watermark' : nv.triggerMode === 'manual' ? 'waiting_manual' : 'armed',
      paused: false,
      interjectPaused: false,
    };
    this.store.set((s) => ({
      novelBySession: { ...s.novelBySession, [sid]: nextNs },
      ...(s.sessionId === sid ? { novelState: nextNs } : {}),
    }));
    this.setKeepAliveReason('autoFlow', true, {
      title: `无限模式 · ${preset.name}`,
      text: nv.triggerMode === 'watermark' ? '语音水位线按需续跑中' : '后台自动续跑中',
      state: 'running',
      mode: 'media',
    });
    if (opts?.initialPrompt?.trim()) {
      void this.send(opts.initialPrompt.trim(), { sessionId: sid });
    }
  }

  toggleAutoFlowPause(sessionId?: string | null): void {
    const sid = sessionId ?? this.state.sessionId;
    if (!sid) return;
    const cur = this.state.novelBySession[sid];
    if (!cur?.running) return;
    const nextPaused = !cur.paused;
    if (nextPaused) {
      const t = this.novelTimers.get(sid);
      if (t !== undefined) { window.clearTimeout(t); this.novelTimers.delete(sid); }
    }
    const nextNs: NovelRunState = {
      ...cur,
      paused: nextPaused,
      phase: nextPaused ? 'paused' : cur.triggerMode === 'watermark' ? 'waiting_watermark' : cur.triggerMode === 'manual' ? 'waiting_manual' : 'waiting_delay',
    };
    this.store.set((s) => ({
      novelBySession: { ...s.novelBySession, [sid]: nextNs },
      ...(s.sessionId === sid ? { novelState: nextNs } : {}),
    }));
    if (!nextPaused && cur.triggerMode === 'timer' && !this.state.turns[sid]) {
      this.stepAutoFlow(sid);
    }
  }

  stepAutoFlow(sessionId?: string | null): void {
    const sid = sessionId ?? this.state.sessionId;
    if (!sid) return;
    const cur = this.state.novelBySession[sid];
    if (!cur?.running || cur.paused || cur.interjectPaused || this.state.turns[sid]) return;
    const t = this.novelTimers.get(sid);
    if (t !== undefined) { window.clearTimeout(t); this.novelTimers.delete(sid); }
    const nv = this.state.settings.novel;
    const preset = getAutoFlowPreset(cur.presetId);
    const cues = nv.cues.length ? nv.cues : preset.cues;
    const cue = pickFlowCue(cues, cur.done + 1);
    const nextNs: NovelRunState = { ...cur, phase: 'running_turn', lastError: undefined };
    this.store.set((s) => ({
      novelBySession: { ...s.novelBySession, [sid]: nextNs },
      ...(s.sessionId === sid ? { novelState: nextNs } : {}),
    }));
    void this.send(cue, { sessionId: sid });
  }

  private setAutoFlowInterject(sid: string, paused: boolean): void {
    const cur = this.state.novelBySession[sid];
    if (!cur?.running) return;
    if (paused) {
      const t = this.novelTimers.get(sid);
      if (t !== undefined) { window.clearTimeout(t); this.novelTimers.delete(sid); }
    }
    const nextNs: NovelRunState = {
      ...cur,
      interjectPaused: paused,
      phase: paused ? 'interject_paused' : cur.triggerMode === 'watermark' ? 'waiting_watermark' : cur.triggerMode === 'manual' ? 'waiting_manual' : 'waiting_delay',
    };
    this.store.set((s) => ({
      novelBySession: { ...s.novelBySession, [sid]: nextNs },
      ...(s.sessionId === sid ? { novelState: nextNs } : {}),
    }));
  }

  private handleVoiceWatermark(info: { sessionId: string; messageId: string; remainingMessages: number; remainingSentences: number; playing: boolean }): void {
    const sid = info.sessionId;
    this.lastWatermarkReport.set(sid, {
      playing: info.playing,
      remainingMessages: info.remainingMessages,
      remainingSentences: info.remainingSentences,
    });
    const cur = this.state.novelBySession[sid];
    if (!cur || !cur.running || cur.paused || cur.interjectPaused || this.state.turns[sid]) return;
    const nv = this.state.settings.novel;
    if (
      shouldTriggerFlowByWatermark(info, {
        triggerMode: cur.triggerMode,
        phase: cur.phase,
        watermarkMessages: nv.watermarkMessages,
        watermarkSentences: nv.watermarkSentences,
      })
    ) {
      this.stepAutoFlow(sid);
    }
  }

  /** 周期防失忆/防重题摘要（严格给足 maxTokens 2048/4096 防思考预算截断，并清洗 <think>） */
  private async generateAutoFlowSummary(sid: string, excerpt: string, presetId: AutoFlowPresetId): Promise<void> {
    if (!this.bridge || !excerpt.trim()) return;
    const nv = this.state.settings.novel;
    const preset = getAutoFlowPreset(presetId);
    const meta = this.state.sessions.find((s) => s.id === sid);
    const resolved = resolveActiveModel(this.state.settings, meta?.modelRef, meta?.providerId);
    if (!resolved) return;
    const sys = nv.summaryPrompt.trim() || preset.summaryPrompt;
    const maxTokens = resolved.model.capabilities.thinking ? 4096 : 2048;
    const wire = [
      { role: 'system' as const, content: sys },
      { role: 'user' as const, content: excerpt.slice(0, 3200) },
    ];
    try {
      const res = await this.runProviderChat(
        resolved.provider,
        resolved.model,
        'off',
        wire,
        {},
        { maxTokens, notifySwitch: false },
      );
      const summary = cleanSummaryText(res.text || excerpt.slice(0, 180));
      if (!summary) return;
      const list = this.flowSummariesBySession.get(sid) ?? [];
      list.push(summary);
      this.flowSummariesBySession.set(sid, list.slice(-10));
    } catch {
      const fallback = cleanSummaryText(excerpt.slice(0, 180));
      if (fallback) {
        const list = this.flowSummariesBySession.get(sid) ?? [];
        list.push(fallback);
        this.flowSummariesBySession.set(sid, list.slice(-10));
      }
    }
  }

  /** 电脑专注模式下保留的能力白名单：收敛无关手机工具 Schema，显著提升电脑任务准确率与缓存命中率 */
  private static readonly COMPUTER_FOCUS_CAPS = new Set([
    'computer',
    'interactive',
    'web',
    'temp_files',
    'media',
    'vision',
    'time',
    'clipboard',
  ]);

  /** 统一配置单项能力的暴露模式（三态：off / cap / direct），同时保持旧 caps boolean 同步 */
  setCapExposure(capId: string, mode: CapExposure): void {
    const prev = this.state.settings;
    const nextCaps = { ...prev.caps, [capId]: mode !== 'off' };
    const nextExposure = { ...(prev.capExposure ?? {}), [capId]: mode };
    this.updateSettings({ caps: nextCaps, capExposure: nextExposure });
  }

  private buildCapRouterContext(
    vision: boolean,
    toolsAllowed: boolean,
    workMode: 'general' | 'computer' = 'general',
    studyActive = false,
  ): CapRouterContext {
    const { caps, capStatus, settings, plugins } = this.state;
    const scopedCaps =
      workMode === 'computer'
        ? caps.filter((c) => AppController.COMPUTER_FOCUS_CAPS.has(c.id))
        : caps;
    const pluginSkills: Record<string, string> = {};
    for (const p of plugins) {
      if (p.description) pluginSkills[p.id] = p.description;
    }
    return {
      caps: scopedCaps,
      capStatus,
      settings,
      vision,
      toolsAllowed,
      workMode,
      studyActive,
      pluginSkills,
    };
  }

  activeTools(
    vision: boolean,
    toolsAllowed: boolean,
    workMode: 'general' | 'computer' = 'general',
    studyActive = false,
  ): ToolDef[] {
    return buildActiveModelTools(this.buildCapRouterContext(vision, toolsAllowed, workMode, studyActive));
  }

  private async fetchComputerDocs(cwd?: string, signal?: AbortSignal): Promise<ComputerProjectDoc[]> {
    if (!this.computer?.context || !this.state.capStatus.computer?.available) return [];
    const key = cwd || '__default__';
    const hit = this.computerDocsCache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.docs;
    // 电脑休眠/断网时绝不让前置文档探测把「正在思考」白卡 8 秒：2.5 秒未回直接降级空数组
    const ac = new AbortController();
    const onOuterAbort = () => ac.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });
    if (signal?.aborted) return [];
    const timer = window.setTimeout(() => ac.abort(), 2_500);
    try {
      const ctx = await this.computer.context(cwd, ac.signal);
      const docs = Array.isArray(ctx?.docs) ? ctx.docs : [];
      this.computerDocsCache.set(key, { at: Date.now(), docs });
      return docs;
    } catch {
      return [];
    } finally {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  private isSessionCmdPrefixAllowed(sid: string, cmd: string): boolean {
    const set = this.sessionCmdPrefixAllow.get(sid);
    if (!set?.size) return false;
    const prefix = extractCommandPrefix(cmd);
    return !!prefix && set.has(prefix);
  }

  /** 维护低频 turnActivity：仅在会话进/出流式或 approval 引用变化时才产新对象，避免逐 token 触发外框重渲染 */
  private syncTurnActivity(
    prev: Record<string, ApprovalRequest | null>,
    sid: string,
    nextTurn: TurnState | null,
  ): Record<string, ApprovalRequest | null> {
    const had = Object.prototype.hasOwnProperty.call(prev, sid);
    if (!nextTurn) {
      if (!had) return prev;
      const next = { ...prev };
      delete next[sid];
      return next;
    }
    const nextApproval = nextTurn.approval ?? null;
    if (had && prev[sid] === nextApproval) return prev;
    return { ...prev, [sid]: nextApproval };
  }

  private setSessionTurn(sid: string, updater: (prev: TurnState | undefined) => TurnState | null): void {
    this.store.set((s) => {
      const nextTurn = updater(s.turns[sid]);
      const nextTurns = { ...s.turns };
      if (nextTurn) nextTurns[sid] = nextTurn;
      else delete nextTurns[sid];
      const nextActivity = this.syncTurnActivity(s.turnActivity, sid, nextTurn);
      return {
        turns: nextTurns,
        ...(nextActivity !== s.turnActivity ? { turnActivity: nextActivity } : {}),
        ...(s.sessionId === sid ? { turn: nextTurn } : {}),
      };
    });
  }

  private async runTurn(
    doc: SessionDoc,
    provider: Provider,
    model: ModelConfig,
    effort: ThinkingEffort | null,
    maxStepsOverride?: number,
  ): Promise<void> {
    if (!this.bridge || !this.repo) return;
    const sid = doc.id;
    const generation = this.generation;
    const valid = () => generation === this.generation && !this.removedSessions.has(sid);
    // 新一轮对话开始时取消上一轮挂起的防抖反思，避免连续追问时反复打扰
    const pendingReflect = this.reflectTimers.get(sid);
    if (pendingReflect !== undefined) {
      clearTimeout(pendingReflect);
      this.reflectTimers.delete(sid);
    }
    const ac = new AbortController();
    this.aborts.set(sid, ac);
    this.store.set(s => ({ preparingBySession: { ...s.preparingBySession, [sid]: '正在整理上下文' } }));
    const prepared = () => {
      const next = { ...this.state.preparingBySession };
      delete next[sid];
      this.store.set({ preparingBySession: next });
    };
    this.pendingBuffers.set(sid, { text: '', reasoning: '' });
    let turnActive = true;
    let draftPersistInFlight = false;
    let lastPersistedDigest = '';

    const releasePreTurnResources = (reason?: unknown): void => {
      prepared();
      turnActive = false;
      const timer = this.flushTimers.get(sid);
      if (timer !== undefined) {
        window.clearTimeout(timer);
        this.flushTimers.delete(sid);
      }
      this.pendingBuffers.delete(sid);
      if (this.aborts.get(sid) === ac) this.aborts.delete(sid);
      this.setSessionTurn(sid, () => null);
      const staleQ = this.approvalQueues.get(sid);
      if (staleQ) {
        for (const item of staleQ) item.resolve(false);
        this.approvalQueues.delete(sid);
      }
      if (this.aborts.size === 0) this.keepAwake(false);
      if (reason !== undefined) {
        console.error('[polaris-phone] 对话启动前置步骤异常', reason);
        this.toast(`本轮对话未能启动：${this.errorText(reason)}`, 'error');
      }
    };

    try {
      // 发送前检查是否触发自动摘要压缩
      const policy = clampCtxPolicy(doc.ctxPolicy ?? this.state.settings.ctxPolicy);
      const windowTokens = model.capabilities.maxInputTokens || 64_000;
      const preInsight = this.computeSessionInsight(doc);
      if (policy.autoCompact && !doc.compact?.exhausted && preInsight.usedTokens >= Math.floor(windowTokens * policy.threshold)) {
        const cr = await this.compactSession(sid, ac.signal).catch((e) => ({ ok: false as const, error: this.errorText(e) }));
        if (ac.signal.aborted) {
          releasePreTurnResources();
          return;
        }
        if (cr.ok) {
          const refreshed = await this.repo.get(sid).catch(() => null);
          if (refreshed) doc = refreshed;
        }
      }

      const initTurn: TurnState = {
        sessionId: sid,
        assistantId: newId('m'),
        text: '',
        reasoning: '',
        tools: [],
        blocks: [],
        approval: null,
        startedAt: Date.now(),
        firstTokenAt: 0,
      };
      if (!valid() || ac.signal.aborted) { releasePreTurnResources(); return; }
      this.setSessionTurn(sid, () => initTurn);
      prepared();
      this.keepAwake(true);
      const aiTraceRecorder = new AiTurnTraceRecorder(
        initTurn.startedAt.toString(36) + '_' + initTurn.assistantId,
        initTurn.assistantId,
        { providerId: provider.id, modelId: model.id, protocol: effectiveProtocol(provider, model) },
      );
      const aiDetailDocs: AiCallTraceDoc[] = [];

      const flushMs = this.state.settings.runtime.streamFlushMs;
      const draftPersistMs = this.state.settings.runtime.streamDraftPersistMs;

      const flush = (): void => {
        const timer = this.flushTimers.get(sid);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          this.flushTimers.delete(sid);
        }
        const buf = this.pendingBuffers.get(sid);
        if (!buf || (!buf.text && !buf.reasoning && !buf.blocks && !buf.toolUpdates?.size)) return;
        const t = buf.text;
        const r = buf.reasoning;
        const nextBlocks = buf.blocks;
        const toolMap = buf.toolUpdates && buf.toolUpdates.size > 0 ? buf.toolUpdates : undefined;
        buf.text = '';
        buf.reasoning = '';
        buf.blocks = undefined;
        buf.toolUpdates = undefined;
        this.setSessionTurn(sid, (x) => {
          if (!x) return null;
          let nextTools = x.tools;
          if (toolMap) {
            const seen = new Set<string>();
            nextTools = x.tools.map((item) => {
              const upd = toolMap.get(item.id);
              if (upd) {
                seen.add(item.id);
                return upd;
              }
              return item;
            });
            for (const [id, upd] of toolMap) {
              if (!seen.has(id)) nextTools.push(upd);
            }
          }
          return {
            ...x,
            ...(t ? { text: x.text + t } : {}),
            ...(r ? { reasoning: x.reasoning + r } : {}),
            ...(nextBlocks ? { blocks: nextBlocks } : {}),
            ...(toolMap ? { tools: nextTools } : {}),
            firstTokenAt: x.firstTokenAt || Date.now(),
          };
        });
      };

      const scheduleFlush = (): void => {
        if (this.flushTimers.has(sid)) return;
        this.flushTimers.set(sid, window.setTimeout(flush, flushMs));
      };

      let lastPersistAt = Date.now();
      const persistStreamDraft = async (): Promise<void> => {
        if (!this.repo || !turnActive || draftPersistInFlight) return;
        const curTurn = this.state.turns[sid];
        if (!curTurn || curTurn.assistantId !== initTurn.assistantId || (!curTurn.text && !curTurn.tools.length)) return;
        const digest = `${curTurn.text.length}:${curTurn.reasoning.length}:${curTurn.tools.length}`;
        if (digest === lastPersistedDigest) return;
        draftPersistInFlight = true;
        try {
          await this.withSessionLock(sid, async () => {
            // 若进入锁时回合已结束，绝对不要用旧草稿覆盖已落盘的终态回复
            if (!turnActive || !this.repo) return;
            const snapTurn = this.state.turns[sid];
            if (!snapTurn || snapTurn.assistantId !== initTurn.assistantId) return;
            const latest = await this.repo.get(sid);
            if (!latest || !valid()) return;
            const draftMsg: Msg = {
              id: snapTurn.assistantId,
              role: 'assistant',
              at: snapTurn.startedAt,
              content: snapTurn.text,
              reasoning: snapTurn.reasoning || undefined,
              tools: snapTurn.tools.length ? snapTurn.tools : undefined,
              blocks: snapTurn.blocks.length ? snapTurn.blocks : undefined,
              ...(snapTurn.usage ? { usage: snapTurn.usage } : {}),
            };
            const idx = latest.messages.findIndex((m) => m.id === draftMsg.id);
            if (idx >= 0) latest.messages[idx] = draftMsg;
            else latest.messages.push(draftMsg);
            latest.updatedAt = Date.now();
            await this.repo.put(latest);
            lastPersistedDigest = `${snapTurn.text.length}:${snapTurn.reasoning.length}:${snapTurn.tools.length}`;
          });
        } catch (e) {
          console.warn('[polaris-phone] 流式草稿暂存失败', e);
        } finally {
          draftPersistInFlight = false;
        }
      };

    const { settings, device, capStatus, memory } = this.state;
    const vision = !!model.capabilities.vision;
    const toolsAllowed = model.capabilities.tools !== false;
    const workMode: 'general' | 'computer' =
      doc.workMode === 'computer' || (sid === this.state.sessionId && this.state.activeWorkMode === 'computer')
        ? 'computer'
        : 'general';
    const activeWorkspace = doc.computerWorkspace || (sid === this.state.sessionId ? this.state.activeComputerWorkspace : '') || settings.computer.defaultWorkspace;
    const floatingStudy = Boolean(
      sid === this.state.sessionId &&
        this.state.floatingPanel?.open &&
        (this.state.floatingPanel.packId || this.state.floatingPanel.presetKind || this.state.floatingPanel.panelId === FLOATING_PANEL_ID),
    );
    const studyActive = workMode !== 'computer' && (!!doc.studyMode || (sid === this.state.sessionId && this.state.studyActive) || floatingStudy);
    const routerCtx = this.buildCapRouterContext(vision, toolsAllowed, workMode, studyActive);
    // 每轮绑定宿主闭包；共享能力目录仅描述配置，不决定执行目标。
    const installedPlugins = this.state.plugins;
    const bound = this.assembleCapabilities(installedPlugins, sid, activeWorkspace);
    routerCtx.caps = routerCtx.caps.map(c => bound.find(b => b.id === c.id) ?? c);
    const connection = this.connectionGeneration;
    const toolsList = buildActiveModelTools(routerCtx);
    const toolSpecs = toolsList.map(toToolSpec);
    const capDirectory = buildCapDirectoryPrompt(routerCtx);
    const activeWsPath = activeWorkspace ? settings.computer.workspaces[activeWorkspace] : undefined;
    const computerDocs = capStatus.computer?.available ? await this.fetchComputerDocs(activeWsPath, ac.signal) : [];
    const activeFlowForSid = this.state.novelBySession[sid];
    const flowArmedOnSid = !!(activeFlowForSid?.running && !activeFlowForSid.interjectPaused)
      || (settings.novel.enabled && sid === this.state.sessionId);
    // 动静分离：场景指令/演播台配置/桌宠人设等稳定段进 system（吃 Prompt Cache），
    // 历史要点/实时快照/情绪内驱/建议去重等每轮可变段进当轮 user 前缀（零击穿 system）
    let novelStatic = '';
    let novelDynamic = '';
    if (flowArmedOnSid && workMode !== 'computer') {
      const parts = buildAutoFlowExtraSystemParts(
        {
          presetId: activeFlowForSid?.presetId ?? settings.novel.presetId,
          systemPrompt: settings.novel.systemPrompt,
          sceneTag: settings.novel.sceneTag,
        },
        this.flowSummariesBySession.get(sid) ?? [],
      );
      novelStatic = parts.static;
      novelDynamic = parts.dynamic;
    }
    let studyStatic = '';
    let studyDynamic = '';
    let panelTemplatesHint = '';
    if (studyActive && capEnabled(settings, 'study')) {
      const studyKv = this.studyKv();
      const [st, customTemplates, packs, activePackId] = await Promise.all([
        sid === this.state.sessionId && this.state.studyState?.sessionId === sid
          ? Promise.resolve(this.state.studyState)
          : loadStudyState(studyKv, sid).catch(() => null),
        loadStudyTemplates(studyKv).catch(() => [] as StudyTemplate[]),
        loadStudyPacks(studyKv).catch(() => [] as StudyPack[]),
        loadActiveStudyPackId(studyKv).catch(() => null),
      ]);
      const targetPackId = st?.packId || activePackId;
      const activePack = targetPackId ? packs.find((p) => p.id === targetPackId) ?? null : null;
      const parts = await buildStudySystemPromptParts(st, settings.study, settings.promptMode, customTemplates, activePack);
      studyStatic = parts.static;
      studyDynamic = parts.dynamic;
    } else if (workMode !== 'computer' && settings.promptMode === 'full' && capEnabled(settings, 'html_preview')) {
      const customTemplates = await loadStudyTemplates(this.studyKv()).catch(() => [] as StudyTemplate[]);
      const { buildCustomTemplatesPromptHint } = await import('../core/panel-templates.ts');
      panelTemplatesHint = buildCustomTemplatesPromptHint(customTemplates);
    }
    let petStatic = '';
    let petDynamic = '';
    if (workMode !== 'computer' && this.state.petBundle?.prefs.enabled && capEnabled(settings, 'pet')) {
      const parts = buildPetSystemPromptParts(this.state.petBundle, this.petRecentActions);
      petStatic = parts.static;
      petDynamic = parts.dynamic;
    }
    const inlineFollowup = shouldUseInlineFollowup({
      settings,
      studyActive,
      novelEnabled: settings.novel.enabled,
    });
    let followupStatic = '';
    let followupDynamic = '';
    if (inlineFollowup) {
      const parts = buildInlineFollowupInstructionParts({
        template: settings.followup.template,
        recentSuggestions: this.recentFollowups,
      });
      followupStatic = parts.static;
      followupDynamic = parts.dynamic;
    }
    const extraSystem = [novelStatic, studyStatic, panelTemplatesHint, petStatic, followupStatic].filter(Boolean).join('\n\n') || undefined;
    const visibleCaps = this.state.caps
      .filter((c) => {
        if (!capEnabled(settings, c.id) || capStatus[c.id]?.available === false) return false;
        if (workMode === 'computer' && !AppController.COMPUTER_FOCUS_CAPS.has(c.id)) return false;
        return true;
      })
      .map((c) => c.title);
    const lastUserForHint = [...doc.messages].reverse().find((m) => m.role === 'user');
    const promptHintText = lastUserForHint ? contentToPlainText(lastUserForHint.content).slice(0, 1200) : '';
    const turnMemScope = this.activeMemoryScope();
    const assembledMem = assembleMemory(this.state.memorySnapshot.items, this.state.memorySnapshot.metas, {
      scope: turnMemScope,
      inheritGlobalRules: turnMemScope !== GLOBAL_MEMORY_SCOPE,
      promptHint: promptHintText,
      mode: settings.promptMode,
      maxChars: settings.promptMode === 'compact' ? settings.runtime.compactMemoryChars : undefined,
      config: settings.memory,
    });
    if (assembledMem.recalledIds.length > 0) {
      void this.memoryStore.touchHits(assembledMem.recalledIds, settings.memory.episodeTtlDays).catch(() => undefined);
    }
    const system = buildSystemPrompt(settings, {
      now: new Date(),
      device,
      caps: visibleCaps,
      computer: capStatus.computer?.info ?? null,
      terminal: this.terminalPromptContext(settings, workMode),
      memory,
      memoryStatic: assembledMem.staticText,
      extraSystem,
      workMode,
      activeWorkspace: activeWorkspace || undefined,
      computerDocs,
      capDirectory,
      workspace: {
        open: this.state.workspacePanel.open,
        collapsed: this.state.workspacePanel.collapsed,
        mode: this.state.workspacePanel.mode,
        activePanelId: this.state.workspacePanel.tabs.find((t) => t.panelId === this.state.workspacePanel.activeTabId)?.panelId ?? null,
      },
    });

    // 以模型真实 maxInputTokens 为主预算（不再用 80000 字符硬卡大模型），仅 bare/compact 模式按小模型上限裁剪
    const modelCharBudget = Math.max(16_000, Math.floor(windowTokens / (doc.tokPerChar ?? 0.45)));
    const effectiveCtxChars = settings.promptMode === 'bare'
      ? Math.min(modelCharBudget, settings.runtime.bareContextChars)
      : settings.promptMode === 'compact'
        ? Math.min(modelCharBudget, settings.runtime.compactContextChars)
        : modelCharBudget;

    // 动静分离 + 消除连续 user 消息：把精确到分钟的时间注、本轮动态记忆与各场景动态段
    // （桌宠情绪内驱/演播台实时状态/无限模式要点/建议去重行）合并进最后一条 user 前缀，零击穿 system Prompt Cache
    const turnPrefixParts: string[] = [];
    if (settings.promptMode === 'full') turnPrefixParts.push(buildTurnTimeNote(new Date()));
    if (assembledMem.dynamicText) turnPrefixParts.push(assembledMem.dynamicText);
    if (petDynamic) turnPrefixParts.push(petDynamic);
    if (studyDynamic) turnPrefixParts.push(studyDynamic);
    if (novelDynamic) turnPrefixParts.push(novelDynamic);
    if (followupDynamic) turnPrefixParts.push(followupDynamic);
    const turnPrefix = turnPrefixParts.join('\n\n') || undefined;

    const messages = buildContext(doc.messages, {
      system,
      maxChars: effectiveCtxChars,
      images: vision,
      imageTurns: settings.runtime.imageTurns,
      fileTextLimit: settings.runtime.fileTextLimit,
      steppedTrim: settings.promptMode !== 'full',
      steppedTrimTriggerRatio: settings.runtime.steppedTrimTriggerRatio,
      steppedTrimTargetRatio: settings.runtime.steppedTrimTargetRatio,
      compactSummary: doc.compact?.summary,
      coveredUntilMsgId: doc.compact?.coveredUntilMsgId,
      turnPrefix,
    });
    const wireEst = estimateWirePayload(messages, toolSpecs, doc.tokPerChar ?? 0.45);
    const live = (): boolean => valid() && this.aborts.get(sid) === ac;

    let result: LoopResult;
    const approvalPolicy = makeApprovalPolicy(
      () => this.state.settings,
      () => this.approvalsSuppressedSessions.has(sid) || settings.longRun,
      { isCmdPrefixAllowed: (cmd) => this.isSessionCmdPrefixAllowed(sid, cmd) },
    );
    const reqTimeoutMs = settings.requestTimeoutSec > 0 ? settings.requestTimeoutSec * 1000 : 0;
    let lastRealPromptTokens = 0;
    if (this.overlayChatSessionId === '__pending__') this.overlayChatSessionId = sid;
    let overlayStreamText = '';
    const lastUserMsg = [...doc.messages].reverse().find((m) => m.role === 'user');
    const curUserText = lastUserMsg ? formatOverlayPlainText(contentToPlainText(lastUserMsg.content), 160) : '';
    if (curUserText && this.isRecorderOrShowcaseActive()) {
      void this.markScreenRecording('prompt', curUserText.slice(0, 60));
    }
    const turnStartedAt = Date.now();
    let overlayStreamThinking = '';
    let overlayStepSeq = 0;
    const toolStartedAt = new Map<string, number>();
    if (this.overlayDismissedSessionId === sid) this.overlayDismissedSessionId = null;

    const shouldMirrorOverlay = (): boolean => {
      if (this.overlayDismissedSessionId === sid) return false;
      if (this.overlayChatSessionId === sid || this.activeCrossAppSessionId === sid) return true;
      if (
        this.state.phonePrefs.bgAutoOverlay &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden' &&
        this.aborts.has(sid)
      ) {
        return true;
      }
      return false;
    };

    const pushOverlayLive = (patch: Partial<CrossAppTaskState>): void => {
      const prev = this.state.crossAppTask && this.state.crossAppTask.sessionId === sid ? this.state.crossAppTask : null;
      if (prev && (prev.mode === 'approval' || prev.mode === 'interactive' || prev.mode === 'handoff' || prev.mode === 'paused')) {
        return;
      }
      this.syncCrossAppOverlay({
        sessionId: sid,
        mode: 'running',
        phase: prev?.phase ?? 'requesting',
        step: prev?.step ?? overlayStepSeq,
        title: prev?.title ?? '思考回复中…',
        detail: prev?.detail ?? '',
        appName: prev?.appName ?? '',
        logs: prev?.logs ?? [],
        userText: curUserText || prev?.userText || '',
        thinking: overlayStreamThinking ? formatOverlayPlainText(overlayStreamThinking, 650) : prev?.thinking ?? '',
        replyText: overlayStreamText ? formatOverlayPlainText(overlayStreamText) : prev?.replyText ?? '',
        startedAt: prev?.startedAt ?? turnStartedAt,
        phaseStartedAt: prev?.phaseStartedAt ?? turnStartedAt,
        canSwitchAway: this.activeCrossAppSessionId === sid || (prev?.step ?? 0) > 0,
        approval: null,
        interactive: null,
        ...patch,
      });
    };

    if (shouldMirrorOverlay()) {
      pushOverlayLive({
        phase: 'requesting',
        title: '请求模型中…',
        detail: '正在发送上下文并等待首字响应',
        startedAt: turnStartedAt,
        phaseStartedAt: turnStartedAt,
      });
    }

    try {
      const hasComputerTools = toolsList.some((t) => t.capability === 'computer');
      const adaptiveFloor = (workMode === 'computer' || hasComputerTools) && settings.maxSteps === 12 ? 30 : settings.maxSteps;
      const baseMaxSteps = settings.longRun ? Math.max(settings.runtime.longRunMinSteps, adaptiveFloor) : adaptiveFloor;
      const effectiveMaxSteps =
        typeof maxStepsOverride === 'number' && Number.isFinite(maxStepsOverride) && maxStepsOverride > 0
          ? Math.max(baseMaxSteps, Math.min(60, Math.round(maxStepsOverride)))
          : baseMaxSteps;
      let inLoopCompactExhausted = false;
      const compactHistory = async (hist: typeof messages, lastPromptTok: number): Promise<boolean> => {
        if (!policy.autoCompact || inLoopCompactExhausted) return false;
        const estTok = lastPromptTok > 0
          ? Math.max(lastPromptTok, estimateWirePayload(hist, toolSpecs, doc.tokPerChar ?? 0.45).tokens)
          : estimateWirePayload(hist, toolSpecs, doc.tokPerChar ?? 0.45).tokens;
        if (estTok < Math.floor(windowTokens * policy.threshold)) return false;
        const compactCallId = aiTraceRecorder.beginCall('context_compact', 0);
        const compactDetailRecorder = new ModelDetailRecorder();
        const out = await compactWireMessages(
          hist,
          windowTokens,
          policy.keepRecent,
          async ({ system: cSys, user: cUser, maxTokens: cMax }) => {
            const t0 = Date.now();
            const r = await this.runProviderChat(
              provider,
              model,
              model.capabilities.thinking ? 'off' : null,
              [
                { role: 'system', content: cSys },
                { role: 'user', content: cUser },
              ],
              {
                signal: ac.signal,
                timeoutMs: reqTimeoutMs,
                traceRecorder: compactDetailRecorder,
                onTraceSnapshot: () => {
                  const call = aiTraceRecorder.currentCall();
                  const doc = compactDetailRecorder.doc({
                    sessionId: sid,
                    messageId: initTurn.assistantId,
                    callId: compactCallId,
                    kind: 'context_compact',
                    step: 0,
                    providerId: call?.providerId ?? provider.id,
                    modelId: call?.modelId ?? model.id,
                    protocol: call?.protocol ?? effectiveProtocol(provider, model),
                    startedAt: call?.startedAt ?? Date.now(),
                    durationMs: call?.durationMs ?? 0,
                  });
                  if (doc) {
                    aiDetailDocs.push(doc);
                    void this.repo?.putAiTrace?.(doc).catch(() => undefined);
                  }
                },
              },
              {
                maxTokens: Math.max(cMax, model.capabilities.thinking ? 4096 : 2048),
                notifySwitch: true,
              },
            );
            if (r.usage && ((r.usage.promptTokens ?? 0) > 0 || (r.usage.completionTokens ?? 0) > 0)) {
              void this.recordBgTokenUsage(r.usage, model.id, Date.now() - t0);
            }
            return { text: r.text, truncated: r.finishReason === 'length' || r.finishReason === 'max_tokens' };
          },
          doc.tokPerChar ?? 0.45,
        );
        // mid-loop 压缩落盘：避免下一轮丢弃本次摘要重复烧 token
        if (out.ok && out.summary && this.repo) {
          try {
            await this.withSessionLock(sid, async () => {
              const curDoc = await this.repo!.get(sid);
              if (curDoc) {
                const prevStart = curDoc.compact?.coveredUntilMsgId
                  ? Math.max(0, curDoc.messages.findIndex((m) => m.id === curDoc.compact!.coveredUntilMsgId) + 1)
                  : 0;
                const prevSlice = curDoc.messages.slice(prevStart);
                const cut = selectMsgCompactCut(prevSlice, policy.keepRecent);
                const coveredId = cut?.coveredUntilMsgId ?? curDoc.compact?.coveredUntilMsgId ?? prevSlice[0]?.id ?? '';
                if (coveredId) {
                  const rec: CompactRecord = {
                    at: Date.now(),
                    removedMessages: out.removedMessages ?? 0,
                    tokensBefore: out.tokensBefore ?? estTok,
                    tokensAfter: out.tokensAfter ?? 0,
                    summary: out.summary!,
                  };
                  curDoc.compact = {
                    summary: out.summary!,
                    coveredUntilMsgId: coveredId,
                    records: [...(curDoc.compact?.records ?? []), rec].slice(-8),
                    exhausted: false,
                    roundsSinceCompact: 0,
                  };
                  await this.repo!.put(curDoc);
                  this.refreshSessionInsight(curDoc);
                }
              }
            });
          } catch {
            /* 落盘失败不影响当前轮继续 */
          }
        }
        if (!out.ok || (out.tokensAfter ?? estTok) >= Math.floor(windowTokens * policy.threshold)) {
          inLoopCompactExhausted = true;
        }
        if (out.ok) {
          aiTraceRecorder.endCall({
            text: out.summary ?? '',
            reasoning: '',
            toolCalls: [],
            finishReason: 'stop',
          });
        } else {
          aiTraceRecorder.endCall(
            { text: '', reasoning: '', toolCalls: [], finishReason: null },
            out.error ?? '上下文压缩失败',
          );
        }
        return out.ok;
      };
      result = await runAgentLoop({
        messages,
        tools: toolsList,
        owner: { sessionId: sid, runId: initTurn.assistantId, workspace: activeWsPath },
        checkTool: (tool) => {
          const current = this.state;
          const now = current.settings;
          if (!live() || ac.signal.aborted || now.promptMode === 'bare' || !toolsAllowed) return '本轮已停止或工具已禁用';
          if (tool.capability === 'cap') return;
          const cap = current.caps.find(c => c.id === tool.capability);
          if (!cap || !capEnabled(now, cap.id) || current.capStatus[cap.id]?.available === false ||
              !cap.tools.some(t => t.name === tool.name)) return '该工具已关闭或不可用';
          if (cap.id === 'computer' && connection !== this.connectionGeneration) return '电脑连接已切换';
          const plugin = installedPlugins.find(p => p.id === cap.id);
          if (plugin && !current.plugins.includes(plugin)) return '插件已变更';
        },
        signal: ac.signal,
        resolveToolCall: (call) => resolveCapToolCall(call, routerCtx),
        traceRecorder: aiTraceRecorder,
        detailRecorder: (detail) => {
          if (!live()) return;
          aiDetailDocs.push(detail);
          void this.repo?.putAiTrace?.(detail).catch(() => undefined);
        },
        detailMessageId: initTurn.assistantId,
        detailSessionId: sid,
        config: {
          maxSteps: effectiveMaxSteps,
          maxResultChars: settings.runtime.maxResultChars,
          toolTimeoutMs: reqTimeoutMs,
          summarizeOnMaxSteps: true,
          compactHistory,
          needsApproval: approvalPolicy,
        },
        hooks: {
          onDelta: (t) => {
            if (!live()) return;
            overlayStreamText += t;
            const b = this.pendingBuffers.get(sid);
            if (b) b.text += t;
            scheduleFlush();
            if (Date.now() - lastPersistAt >= draftPersistMs) {
              lastPersistAt = Date.now();
              void persistStreamDraft();
            }
            if (shouldMirrorOverlay() && Date.now() - this.lastOverlayTextPushAt >= 180) {
              this.lastOverlayTextPushAt = Date.now();
              const prev = this.state.crossAppTask;
              pushOverlayLive({
                phase: 'replying',
                title: prev?.sessionId === sid && prev.step > 0 ? prev.title : '回复中…',
                detail: '',
                replyText: formatOverlayPlainText(extractInlineFollowup(overlayStreamText).cleanText),
                thinking: overlayStreamThinking ? formatOverlayPlainText(overlayStreamThinking, 650) : prev?.thinking ?? '',
              });
            }
          },
          onReasoning: (t) => {
            if (!live()) return;
            overlayStreamThinking += t;
            const b = this.pendingBuffers.get(sid);
            if (b) b.reasoning += t;
            scheduleFlush();
            if (shouldMirrorOverlay() && Date.now() - this.lastOverlayThinkingPushAt >= 180) {
              this.lastOverlayThinkingPushAt = Date.now();
              const snippet = lastThinkingLine(overlayStreamThinking);
              pushOverlayLive({
                phase: 'thinking',
                title: snippet ? `思考：${snippet}` : '深度思考中…',
                detail: snippet || '正在分析步骤与上下文…',
                thinking: formatOverlayPlainText(overlayStreamThinking, 650),
              });
            }
          },
          // 根因修复：onBlocks / onToolArgsDelta 与 onDelta/onReasoning 统一进入 pendingBuffers 40ms 合批，
          // 防止每个 SSE token 绕过节流直接同步 store.set 阻塞主线程触控响应
          onBlocks: (blocks) => {
            if (!live()) return;
            const b = this.pendingBuffers.get(sid);
            if (b) {
              b.blocks = blocks;
              scheduleFlush();
            } else {
              this.setSessionTurn(sid, (x) => (x ? { ...x, blocks, firstTokenAt: x.firstTokenAt || Date.now() } : null));
            }
          },
          onToolStart: (trace) => {
            if (!live()) return;
            toolStartedAt.set(trace.id, Date.now());
            flush();
            this.setSessionTurn(sid, (x) => (x ? { ...x, tools: [...x.tools.filter((t) => t.id !== trace.id), { ...trace }] } : null));
          },
          onToolArgsDelta: (trace) => {
            if (!live()) return;
            const b = this.pendingBuffers.get(sid);
            if (b) {
              if (!b.toolUpdates) b.toolUpdates = new Map();
              b.toolUpdates.set(trace.id, { ...trace });
              scheduleFlush();
            } else {
              this.setSessionTurn(sid, (x) =>
                x ? { ...x, tools: x.tools.map((t) => (t.id === trace.id ? { ...trace } : t)), firstTokenAt: x.firstTokenAt || Date.now() } : null,
              );
            }
            if (shouldMirrorOverlay() && Date.now() - this.lastOverlayArgsPushAt >= 240) {
              this.lastOverlayArgsPushAt = Date.now();
              pushOverlayLive({
                phase: 'tool_args',
                title: `准备调用 ${trace.name}…`,
                detail: '正在生成动作参数…',
              });
            }
          },
          onToolEnd: (trace) => {
            if (!live()) return;
            const curCall = aiTraceRecorder.currentCall();
            if (curCall) {
              aiTraceRecorder.recordTool(
                aiToolSummary(trace.id, trace.name, trace.status, trace.argsText ?? JSON.stringify(trace.args), trace.result ?? '', trace.durationMs),
              );
            }
            flush();
            this.setSessionTurn(sid, (x) => (x ? { ...x, tools: x.tools.map((t) => (t.id === trace.id ? { ...trace } : t)) } : null));
            const elapsedSec = toolStartedAt.has(trace.id)
              ? `${Math.max(0.1, (Date.now() - (toolStartedAt.get(trace.id) ?? Date.now())) / 1000).toFixed(1)}s`
              : '';
            toolStartedAt.delete(trace.id);
            if (shouldMirrorOverlay()) {
              const m = /当前应用:([^\s·）)]+)/.exec(trace.result ?? '');
              const appName = m?.[1];
              if (appName) this.crossAppTargetPkg = appName;
              const okMark = trace.status === 'done' ? '✓' : trace.status === 'denied' ? '✕已拒' : '!';
              const prev = this.state.crossAppTask;
              if (prev && prev.sessionId === sid && prev.mode === 'running') {
                const suffix = elapsedSec ? ` ${okMark} ${elapsedSec}` : ` ${okMark}`;
                const updatedLogs = prev.logs.length
                  ? [...prev.logs.slice(0, -1), `${prev.logs[prev.logs.length - 1]}${suffix}`]
                  : prev.logs;
                this.syncCrossAppOverlay({
                  ...prev,
                  phase: 'waiting_ui',
                  ...(appName ? { appName } : {}),
                  detail: '动作完成，等待模型规划下一步…',
                  phaseStartedAt: Date.now(),
                  logs: updatedLogs,
                });
              }
            }
          },
          beforeStep: async () => {
            if (!live()) return;
            await this.waitIfCrossAppPaused(sid, ac.signal);
            overlayStepSeq += 1;
            if (shouldMirrorOverlay()) {
              pushOverlayLive({
                phase: 'requesting',
                title: overlayStepSeq > 1 ? `第 ${overlayStepSeq} 轮思考规划…` : '请求模型中…',
                detail: overlayStepSeq > 1 ? '正在根据最新画面与结果决策下一步…' : '正在发送上下文…',
                phaseStartedAt: Date.now(),
              });
            }
            if (this.isRecorderOrShowcaseActive()) {
              void this.markScreenRecording('thinking_start', 'AI 思考规划中…');
            }
            if (overlayStepSeq === 1 && curUserText) {
              this.emitPetEvent({ kind: 'chat.keyword', at: Date.now(), detail: curUserText });
            }
            this.emitPetEvent({ kind: 'ai.thinking', at: Date.now() });
          },
          onMaxStepsSummary: ({ maxSteps, toolCalls }) => {
            if (!live()) return;
            if (shouldMirrorOverlay()) {
              pushOverlayLive({
                phase: 'replying',
                title: `已达 ${maxSteps} 轮上限，正在快速总结…`,
                detail: `已执行 ${toolCalls} 次工具调用，正在汇总进展与剩余步骤…`,
                phaseStartedAt: Date.now(),
              });
            }
          },
          beforeTool: async (trace, tool) => {
            if (!live()) return;
            if (tool.capability !== 'pet') {
              this.emitPetEvent({ kind: 'ai.tool_start', at: Date.now(), detail: tool.label || tool.name });
            }
            await this.waitIfCrossAppPaused(sid, ac.signal);
            if (ac.signal.aborted) return;
            toolStartedAt.set(trace.id, Date.now());
            const title = tool.summary?.(trace.args) || tool.label || tool.name;
            if (this.isRecorderOrShowcaseActive()) {
              void this.markScreenRecording('thinking_end', '');
              if (tool.name !== 'phone_automate') {
                void this.markScreenRecording('note', `执行：${title.slice(0, 36)}`);
              }
            }
            if (isCrossAppToolCall(tool.name, trace.args)) {
              const targetApp =
                tool.name === 'phone_share_launch' && typeof trace.args?.query === 'string'
                  ? trace.args.query
                  : undefined;
              if (targetApp) this.crossAppTargetPkg = targetApp;
              this.activateCrossApp(sid, title, targetApp, overlayStreamThinking, turnStartedAt);
            } else if (shouldMirrorOverlay()) {
              const prev = this.state.crossAppTask && this.state.crossAppTask.sessionId === sid ? this.state.crossAppTask : null;
              const nextStep = (prev?.step ?? 0) + 1;
              const logs = [...(prev?.logs ?? []), `#${nextStep} ${title}`].slice(-6);
              pushOverlayLive({
                phase: 'executing',
                step: nextStep,
                title,
                detail: `正在执行：${title}`,
                logs,
                phaseStartedAt: Date.now(),
              });
            }
          },
          onUsage: (usage) => {
            if (!live()) return;
            this.setSessionTurn(sid, (x) => (x ? { ...x, usage } : null));
          },
          onStepUsage: (rec) => {
            if (!live()) return;
            if (rec.inputTokens > 0) lastRealPromptTokens = rec.inputTokens;
            const withModel: UsageRecord = { ...rec, model: model.id };
            this.store.set((s) => {
              const prev = s.ctxBySession[sid] ?? this.computeSessionInsight(doc);
              let cacheTotal = prev.cacheTotal;
              let lastCacheHitRate = prev.lastCacheHitRate;
              if (rec.inputTokens > 0) {
                const cached = Math.min(rec.inputTokens, Math.max(0, rec.cachedTokens ?? 0));
                const creation = Math.max(0, rec.cacheCreationTokens ?? 0);
                const base = prev.cacheTotal ?? { cached: 0, creation: 0, totalInput: 0, inputWithCache: 0, rounds: 0 };
                cacheTotal = {
                  cached: base.cached + cached,
                  creation: base.creation + creation,
                  totalInput: (base.totalInput ?? base.cached + base.inputWithCache) + rec.inputTokens,
                  inputWithCache: base.inputWithCache + Math.max(0, rec.inputTokens - cached),
                  rounds: base.rounds + 1,
                };
                lastCacheHitRate = Math.min(1, cached / rec.inputTokens);
              }
              const used = rec.inputTokens > 0 ? rec.inputTokens + rec.outputTokens : prev.usedTokens;
              return {
                ctxBySession: {
                  ...s.ctxBySession,
                  [sid]: {
                    ...prev,
                    usedTokens: used,
                    window: windowTokens,
                    percent: windowTokens > 0 ? Math.min(1, used / windowTokens) : 0,
                    lastUsage: withModel,
                    history: [...prev.history, withModel].slice(-16),
                    ...(cacheTotal ? { cacheTotal } : {}),
                    ...(lastCacheHitRate !== undefined ? { lastCacheHitRate } : {}),
                  },
                },
              };
            });
          },
          approve: (trace, tool) =>
            new Promise<boolean>((resolve) => {
              flush();
              const summary = tool.summary?.(trace.args) ?? '';
              const approvalItem: NonNullable<TurnState['approval']> = {
                callId: trace.id,
                name: tool.name,
                label: tool.label,
                summary,
                args: trace.args,
                risk: tool.risk,
              };
              const mirrorOverlay = () => {
                const inBg = typeof document !== 'undefined' && document.hidden === true;
                if (
                  this.activeCrossAppSessionId === sid ||
                  this.overlayChatSessionId === sid ||
                  tool.name === 'phone_automate' ||
                  inBg
                ) {
                  const prev = this.state.crossAppTask;
                  this.activeCrossAppSessionId = sid;
                  this.syncCrossAppOverlay({
                    sessionId: sid,
                    mode: 'approval',
                    step: prev?.step ?? 1,
                    title: tool.label,
                    detail: summary || `需要确认：${tool.label}`,
                    appName: prev?.appName ?? '',
                    logs: prev?.logs ?? [],
                    userText: prev?.userText ?? curUserText,
                    replyText: prev?.replyText ?? '',
                    approval: { label: tool.label, summary: summary || tool.label },
                    interactive: null,
                  });
                  void this.bridge?.native('vibrate', { pattern: [0, 80, 60, 100] }).catch(() => {});
                }
              };
              const q = this.approvalQueues.get(sid) ?? [];
              q.push({ resolve, approval: approvalItem, mirrorOverlay });
              this.approvalQueues.set(sid, q);
              if (q.length === 1) {
                this.setSessionTurn(sid, (x) => (x ? { ...x, approval: approvalItem } : null));
                mirrorOverlay();
              }
            }),
        },
        model: (m, o) =>
          this.runProviderChat(
            provider,
            model,
            effort,
            m,
            { ...o, signal: ac.signal, timeoutMs: reqTimeoutMs, onTraceSnapshot: o.onTraceSnapshot },
            { notifySwitch: true },
          ),
      });
    } finally {
      flush();
      this.pendingBuffers.delete(sid);
    }

    if (!valid()) { releasePreTurnResources(); return; }
    const stripped = stripFollowupFromResult(result.text, result.blocks);
    const finalText = stripped.cleanText;
    const finalBlocks: MsgBlock[] = stripped.cleanBlocks.length ? stripped.cleanBlocks : [];
    const inlineItems = stripped.items;
    const msg: Msg = {
      id: initTurn.assistantId,
      role: 'assistant',
      at: Date.now(),
      content: finalText,
      reasoning: result.reasoning || undefined,
      tools: result.tools.length ? result.tools : undefined,
      blocks: finalBlocks.length ? finalBlocks : undefined,
      ...(result.usage ? { usage: result.usage } : {}),
      durationMs: result.durationMs,
      modelId: model.id,
      stopped: result.stopped,
      error: result.stopped === 'error' || result.stopped === 'max_steps' ? result.error : undefined,
      aiTrace: aiTraceRecorder.build(result.stopped),
    };
    this.emitPetEvent({
      kind: result.stopped === 'done' || result.stopped === 'max_steps' ? 'ai.done' : 'ai.error',
      at: Date.now(),
      detail: result.stopped === 'done' || result.stopped === 'max_steps' ? (finalText || '').slice(0, 60) : (result.error || ''),
    });
    if (result.usage) {
      // 台账记账必须使用全步累计输入（totalPromptTokens），与累计 cacheReadTokens 保持同一分母，防止命中率超过 100%
      const inTok = result.usage.totalPromptTokens ?? result.usage.promptTokens ?? 0;
      const outTok = result.usage.completionTokens ?? 0;
      const cachedTok = inTok > 0 ? Math.min(inTok, Math.max(0, result.usage.cacheReadTokens ?? 0)) : 0;
      if (inTok > 0 || outTok > 0) {
        void recordTokenUsage(
          {
            get: (k) => this.pluginKvGet(TOKEN_LEDGER_NS, k),
            set: (k, v) => this.pluginKvSet(TOKEN_LEDGER_NS, k, v),
            keys: () => this.pluginKvKeys(TOKEN_LEDGER_NS),
          },
          {
            at: Date.now(),
            inputTokens: inTok,
            outputTokens: outTok,
            durationMs: result.durationMs || 0,
            tps: result.durationMs > 0 ? Math.round((outTok / (result.durationMs / 1000)) * 10) / 10 : 0,
            cachedTokens: cachedTok || undefined,
            cacheCreationTokens: result.usage.cacheWriteTokens,
            model: model.id,
          },
        ).catch(() => undefined);
      }
    }
    turnActive = false;
    let latestMessages: Msg[] = [...doc.messages.filter((m) => m.id !== msg.id), msg];
    try {
      const { latest, sessions } = await this.withSessionLock(sid, async () => {
        const curLatest = await this.repo!.get(sid);
        if (!curLatest || !valid()) throw new Error('会话已删除');
        const idx = curLatest.messages.findIndex((m) => m.id === msg.id);
        if (idx >= 0) curLatest.messages[idx] = msg;
        else curLatest.messages.push(msg);
        // EMA 校准 tokPerChar，并检查压缩后熔断条件
        if (lastRealPromptTokens > 0) {
          curLatest.tokPerChar = learnTokPerChar(curLatest.tokPerChar, wireEst.chars, lastRealPromptTokens);
          if (curLatest.compact && curLatest.compact.roundsSinceCompact !== undefined) {
            curLatest.compact.roundsSinceCompact += 1;
            if (curLatest.compact.roundsSinceCompact >= 1 && lastRealPromptTokens >= Math.floor(windowTokens * policy.threshold)) {
              curLatest.compact.exhausted = true;
            }
          }
        }
        curLatest.updatedAt = Date.now();
        await this.repo!.put(curLatest);
        const nextSessions = await this.repo!.list();
        return { latest: curLatest, sessions: nextSessions };
      });
      if (!valid()) { releasePreTurnResources(); return; }
      latestMessages = [...latest.messages];
      const finalInsight = this.computeSessionInsight(latest);
      const noticeKind: 'done' | 'error' | null =
        result.stopped === 'done' || result.stopped === 'max_steps'
          ? 'done'
          : result.stopped === 'error'
            ? 'error'
            : null;
      let markedBgWindowNotice = false;
      this.store.set((s) => {
        const nextTurns = { ...s.turns };
        delete nextTurns[sid];
        const nextActivity = this.syncTurnActivity(s.turnActivity, sid, null);
        const isCurrent = s.sessionId === sid;
        const inWindow = s.windowedSessionIds.includes(sid);
        const keepCache = isCurrent || inWindow;
        const copy = keepCache ? [...latest.messages] : null;
        if (!isCurrent && inWindow && noticeKind) markedBgWindowNotice = true;
        return {
          turns: nextTurns,
          ...(nextActivity !== s.turnActivity ? { turnActivity: nextActivity } : {}),
          sessions,
          ctxBySession: { ...s.ctxBySession, [sid]: finalInsight },
          ...(isCurrent ? { turn: null, messages: copy! } : {}),
          ...(copy ? { messagesBySession: { ...s.messagesBySession, [sid]: copy } } : {}),
          ...(!isCurrent && inWindow && noticeKind
            ? { windowNoticeBySession: { ...s.windowNoticeBySession, [sid]: noticeKind } }
            : {}),
        };
      });
      // 前台查看其他窗口时，后台窗口跑完/报错给一次极轻单震提醒（不弹窗、不打断输入）
      if (
        markedBgWindowNotice &&
        this.state.phonePrefs.bgDoneNotify &&
        (typeof document === 'undefined' || !document.hidden)
      ) {
        void this.bridge?.native('vibrate', { pattern: [0, 35] }).catch(() => {});
      }
      if (sessions.length > 0 && !this.state.storageAnomaly) {
        this.explicitSessionsCleared = false;
        updateDataSentinel(this.kv, { sessionsCount: sessions.length });
        this.scheduleAutoBackup('chat-reply');
      }
    } catch (e) {
      if (!valid()) { releasePreTurnResources(); return; }
      this.store.set((s) => {
        const nextTurns = { ...s.turns };
        delete nextTurns[sid];
        const nextActivity = this.syncTurnActivity(s.turnActivity, sid, null);
        const isCurrent = s.sessionId === sid;
        const inWindow = s.windowedSessionIds.includes(sid);
        const keepCache = isCurrent || inWindow;
        const base = isCurrent ? s.messages : (s.messagesBySession[sid] ?? []);
        const fallback = keepCache ? [...base.filter((m) => m.id !== msg.id), msg] : null;
        return {
          turns: nextTurns,
          ...(nextActivity !== s.turnActivity ? { turnActivity: nextActivity } : {}),
          ...(isCurrent ? { turn: null, messages: fallback! } : {}),
          ...(fallback ? { messagesBySession: { ...s.messagesBySession, [sid]: fallback } } : {}),
          ...(!isCurrent && inWindow ? { windowNoticeBySession: { ...s.windowNoticeBySession, [sid]: 'error' } } : {}),
        };
      });
      this.toast(this.formatStorageError(e, '这条回复没能保存'), 'error');
    } finally {
      if (this.aborts.get(sid) === ac) this.aborts.delete(sid);
      const staleQ = this.approvalQueues.get(sid);
      if (staleQ) {
        for (const item of staleQ) item.resolve(false);
        this.approvalQueues.delete(sid);
      }
      if (this.activeCrossAppSessionId === sid || this.overlayChatSessionId === sid || this.state.crossAppTask?.sessionId === sid) {
        const finalMode = result.stopped === 'done' || result.stopped === 'max_steps' ? 'done' : 'error';
        const prev = this.state.crossAppTask;
        const replySummary = formatOverlayPlainText(result.text || result.error || (result.stopped === 'cancelled' ? '已中断本轮回复' : ''));
        const thinkingSummary = result.reasoning ? formatOverlayPlainText(result.reasoning, 650) : prev?.thinking ?? '';
        const finalTitle =
          result.stopped === 'done'
            ? '回复完成'
            : result.stopped === 'max_steps'
              ? '已达轮数上限 · 已总结'
              : result.stopped === 'cancelled'
                ? '已中断'
                : '执行中断';
        this.finishCrossApp(
          sid,
          finalMode,
          finalTitle,
          (result.error || '').slice(0, 90),
          prev,
          curUserText || prev?.userText || '',
          replySummary,
          thinkingSummary,
        );
      }
      if (this.aborts.size === 0) {
        this.keepAwake(false);
        // 若流式输出期间曾延后过自动备份，所有窗口空闲后补调度一次
        if (this.autoBackupDirty && this.autoBackupTimer === undefined) {
          this.scheduleAutoBackup('chat-reply');
        }
        if (this.isRecorderOrShowcaseActive()) {
          void this.markScreenRecording('done', result.stopped === 'done' ? 'AI 任务已完成' : result.stopped === 'max_steps' ? '已达轮数上限并总结进度' : '任务已结束');
          if (this.state.recorderPrefs.autoStopOnTaskDone && this.state.recorderState.status === 'recording') {
            window.setTimeout(() => {
              if (this.state.recorderState.status === 'recording') {
                void this.stopScreenRecording();
              }
            }, 1500);
          }
        }
        // 切后台完成时自动弹系统通知 + 轻震提醒（达到轮数上限也提醒用户回来决定是否继续）
        if (
          typeof document !== 'undefined' &&
          document.hidden &&
          this.state.phonePrefs.bgDoneNotify &&
          (result.stopped === 'done' || result.stopped === 'max_steps')
        ) {
          const title = this.state.sessions.find((s) => s.id === sid)?.title || 'Polaris 对话';
          const prefix = result.stopped === 'max_steps' ? '等待继续：' : '已完成：';
          void this.bridge?.native('notify', { title: `${prefix}${title}`, text: (result.text || result.error || '回复已生成').slice(0, 80) }).catch(() => {});
          void this.bridge?.native('vibrate', { pattern: [0, 90, 70, 120] }).catch(() => {});
        }
      }
    }

    // 0. 对话正常完成后防抖 1.5s 触发静默记忆反思（max_steps 未收尾或有排队追问时不打扰）
    const hasQueuedAfter = (this.state.queuedBySession[sid] ?? []).length > 0;
    if (
      result.stopped === 'done' &&
      !hasQueuedAfter &&
      this.state.settings.memory.enabled &&
      this.state.settings.memory.reflectOn &&
      this.memoryDreamer &&
      promptHintText.length >= 8 &&
      result.text.trim().length >= 4
    ) {
      const oldTimer = this.reflectTimers.get(sid);
      if (oldTimer !== undefined) clearTimeout(oldTimer);
      const replyCopy = result.text.trim();
      const timer = setTimeout(() => {
        this.reflectTimers.delete(sid);
        if (this.aborts.has(sid)) return;
        void this.memoryDreamer?.reflect({
          userText: promptHintText,
          assistantText: replyCopy,
          scope: turnMemScope,
          sessionId: sid,
        });
      }, 1500);
      this.reflectTimers.set(sid, timer);
    }

    // 1. 优先消化本会话的待发队列
    const sessionQueue = this.state.queuedBySession[sid] ?? [];
    if (result.stopped !== 'cancelled' && sessionQueue.length > 0) {
      const [nextText, ...rest] = sessionQueue;
      this.store.set((s) => {
        const nextMap = { ...s.queuedBySession };
        if (rest.length) nextMap[sid] = rest;
        else delete nextMap[sid];
        return {
          queuedBySession: nextMap,
          ...(s.sessionId === sid ? { queuedTexts: rest } : {}),
        };
      });
      if (nextText) {
        window.setTimeout(() => {
          if (valid() && !ac.signal.aborted) void this.send(nextText, { sessionId: sid });
        }, 60);
        return;
      }
    }

    // 2. 通用无限模式（Auto-Flow：面试题/小说/播客/外语 + 语音水位线/定时/手动 + 首句 TTS 预热 + 周期防重题摘要）
    const nv = this.state.settings.novel;
    const curFlow = this.state.novelBySession[sid];
    const shouldRunFlow = !!(curFlow?.running || (nv.enabled && sid === this.state.sessionId));
    if (shouldRunFlow && !curFlow?.interjectPaused) {
      if (result.stopped === 'done' && result.text.trim()) {
        const presetId = curFlow?.presetId ?? nv.presetId;
        const preset = getAutoFlowPreset(presetId);
        const triggerMode = curFlow?.triggerMode ?? nv.triggerMode;
        if (presetId === 'novel' && nv.sceneTag) {
          for (const sc of extractNovelScenes(result.text, 3)) {
            this.galleryEnqueueScene(sc);
          }
        }
        // 新回复完成即异步预热前 2 句外部 TTS 进本地缓存
        if (nv.prewarmTts) {
          void this.voicePlayer.prewarmText(result.text, 2).catch(() => undefined);
        }
        const started = !!curFlow?.running;
        const done = started ? curFlow.done + 1 : 1;
        const initLeft = nv.maxRounds > 0 ? nv.maxRounds : Infinity;
        const left = started ? (curFlow.left === Infinity ? Infinity : curFlow.left - 1) : initLeft === Infinity ? Infinity : initLeft - 1;
        // 周期防重题/防失忆摘要
        if (nv.summaryEnabled && done % Math.max(2, nv.summaryEvery || preset.summaryEvery) === 0) {
          void this.generateAutoFlowSummary(sid, result.text, presetId);
        }
        if (left > 0) {
          const nextPhase: AutoFlowPhase = curFlow?.paused
            ? 'paused'
            : triggerMode === 'watermark'
              ? 'waiting_watermark'
              : triggerMode === 'manual'
                ? 'waiting_manual'
                : 'waiting_delay';
          const nextNs: NovelRunState = {
            running: true,
            done,
            left,
            presetId,
            presetName: preset.name,
            triggerMode,
            phase: nextPhase,
            paused: !!curFlow?.paused,
            interjectPaused: false,
          };
          this.store.set((s) => ({
            novelBySession: { ...s.novelBySession, [sid]: nextNs },
            ...(s.sessionId === sid ? { novelState: nextNs } : {}),
          }));
          this.setKeepAliveReason('autoFlow', true, {
            title: `无限模式 · ${preset.name}`,
            text: `已完成 ${done} 轮 · ${triggerMode === 'watermark' ? '等待语音水位' : triggerMode === 'manual' ? '等待步进' : '即将继续'}`,
            state: nextNs.paused ? 'paused' : 'running',
            mode: 'media',
          });
          if (!nextNs.paused) {
            if (triggerMode === 'timer') {
              const cues = nv.cues.length ? nv.cues : preset.cues;
              const cue = pickFlowCue(cues, done + 1);
              this.novelTimers.set(
                sid,
                window.setTimeout(() => {
                  this.novelTimers.delete(sid);
                  const activeNs = this.state.novelBySession[sid];
                  if (!activeNs?.running || activeNs.paused || activeNs.interjectPaused || this.state.turns[sid]) return;
                  void this.send(cue, { sessionId: sid });
                }, nv.delayMs || 1200),
              );
            } else if (triggerMode === 'watermark') {
              const lastWm = this.lastWatermarkReport.get(sid);
              if (
                lastWm &&
                shouldTriggerFlowByWatermark(lastWm, {
                  triggerMode,
                  phase: 'waiting_watermark',
                  watermarkMessages: nv.watermarkMessages,
                  watermarkSentences: nv.watermarkSentences,
                })
              ) {
                this.stepAutoFlow(sid);
              }
            }
          }
        } else {
          this.stopNovel(sid);
          if (typeof document !== 'undefined' && document.hidden) {
            void this.bridge?.native('notify', { title: `无限模式已完成（${done} 轮）`, text: preset.name }).catch(() => undefined);
          }
        }
      } else if (result.stopped === 'cancelled') {
        this.stopNovel(sid);
      } else if (result.stopped === 'error' && curFlow?.running) {
        // 修复原出错残留僵尸运行条：出错时自动暂停并记录错误原因
        const pausedNs: NovelRunState = {
          ...curFlow,
          paused: true,
          phase: 'paused',
          lastError: result.error || '本轮生成失败',
        };
        this.store.set((s) => ({
          novelBySession: { ...s.novelBySession, [sid]: pausedNs },
          ...(s.sessionId === sid ? { novelState: pausedNs } : {}),
        }));
        this.setKeepAliveReason('autoFlow', false);
      }
    }

    // 2.5 同步新消息到连续语音播放器（waiting_next 无缝衔接 / 开启新回复自动朗读时起播）
    if (result.stopped === 'done' && result.text.trim()) {
      this.voicePlayer.onSessionMessagesUpdated(sid);
      if (this.state.settings.tts.autoPlayNewTurns && sid === this.state.sessionId && !this.voicePlayer.isActive()) {
        const lastMsg = [...this.state.messages].reverse().find((m) => m.role === 'assistant');
        if (lastMsg) void this.playVoiceFromMessage(sid, lastMsg.id);
      }
    }

    // 3. 回复后继续对话建议（仅前台正常回复完成且无自动续写/排队/演播台/跨应用时异步生成）
    const crossAppActive =
      this.activeCrossAppSessionId === sid ||
      this.overlayChatSessionId === sid ||
      (this.state.crossAppTask?.sessionId === sid &&
        this.state.crossAppTask.mode !== 'idle' &&
        this.state.crossAppTask.mode !== 'done' &&
        this.state.crossAppTask.mode !== 'error');
    if (
      shouldTriggerFollowup({
        settings: this.state.settings,
        stopped: result.stopped,
        message: msg,
        isForegroundSession: this.state.sessionId === sid,
        queuedCount: (this.state.queuedBySession[sid] ?? []).length,
        novelRunning: !!(nv.enabled && this.state.novelBySession[sid]?.running),
        studyActive: this.state.studyActive,
        crossAppActive,
        documentHidden: typeof document !== 'undefined' && document.hidden === true,
      })
    ) {
      if (inlineItems.length > 0) {
        // 主回复已顺带产出建议：零等待直接展示，不发起第二次模型请求
        for (const it of inlineItems) {
          this.recentFollowups.push(it.text);
          if (this.recentFollowups.length > FOLLOWUP_RECENT_MAX) this.recentFollowups.shift();
        }
        this.store.set((s) => ({
          followups: {
            ...s.followups,
            [sid]: { sessionId: sid, messageId: msg.id, items: inlineItems, status: 'ready' },
          },
        }));
      } else {
        // 专用快模型模式，或主模型漏吐 <followup> 标签时，异步兜底单发
        void this.generateFollowup(sid, msg.id, latestMessages);
      }
    }
    } catch (fatalErr) {
      releasePreTurnResources(fatalErr);
    }
  }

  /** 将建议文本填入输入框（覆盖当前草稿并聚焦光标到行尾，不自动发送） */
  fillComposer(text: string): void {
    const clean = String(text ?? '');
    if (!clean || typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent('polaris:compose-fill', { detail: clean }));
  }

  /** 清空指定会话（或全部会话）的继续对话建议，并中止在途生成请求 */
  clearFollowup(sessionId?: string | null): void {
    if (sessionId) {
      this.followupAborts.get(sessionId)?.abort();
      this.followupAborts.delete(sessionId);
      if (this.state.followups[sessionId]) {
        this.store.set((s) => {
          if (!s.followups[sessionId]) return {};
          const next = { ...s.followups };
          delete next[sessionId];
          return { followups: next };
        });
      }
      return;
    }
    for (const ac of this.followupAborts.values()) ac.abort();
    this.followupAborts.clear();
    if (Object.keys(this.state.followups).length > 0) {
      this.store.set({ followups: {} });
    }
  }

  /** 异步单发生成继续对话建议：静默降级、不落会话历史、不弹报错与通知 */
  private async generateFollowup(sid: string, messageId: string, messages: Msg[]): Promise<void> {
    if (!this.bridge || !this.state.settings.followup.enabled) return;
    const sessionMeta = this.state.sessions.find((s) => s.id === sid) ?? null;
    const resolved = resolveFollowupModel(this.state.settings, sessionMeta);
    if (!resolved) return;

    this.followupAborts.get(sid)?.abort();
    const ac = new AbortController();
    this.followupAborts.set(sid, ac);

    this.store.set((s) => ({
      followups: {
        ...s.followups,
        [sid]: { sessionId: sid, messageId, items: [], status: 'generating' },
      },
    }));

    const prompt = buildFollowupPrompt({
      messages,
      memory: this.state.memory,
      personaSummary: this.assembleMemoryTextFor('followup'),
      template: this.state.settings.followup.template,
      recentSuggestions: this.recentFollowups,
    });
    const dropIfCurrent = (): void => {
      if (this.followupAborts.get(sid) !== ac) return;
      this.store.set((s) => {
        const cur = s.followups[sid];
        if (!cur || cur.messageId !== messageId) return {};
        const next = { ...s.followups };
        delete next[sid];
        return { followups: next };
      });
    };

    try {
      const fuStart = Date.now();
      const r = await this.runProviderChat(
        resolved.provider,
        resolved.model,
        'off',
        [{ role: 'user', content: prompt }],
        { signal: ac.signal, timeoutMs: FOLLOWUP_TIMEOUT_MS },
        { maxTokens: FOLLOWUP_MAX_TOKENS, notifySwitch: false },
      );
      if (r.usage && ((r.usage.promptTokens ?? 0) > 0 || (r.usage.completionTokens ?? 0) > 0)) {
        void this.recordBgTokenUsage(r.usage, resolved.model.id, Date.now() - fuStart);
      }
      if (this.followupAborts.get(sid) !== ac || ac.signal.aborted) return;
      if (!this.state.settings.followup.enabled || this.state.turns[sid]) {
        dropIfCurrent();
        return;
      }
      if (this.state.sessionId === sid) {
        const tail = this.state.messages[this.state.messages.length - 1];
        if (!tail || tail.id !== messageId) {
          dropIfCurrent();
          return;
        }
      }
      const items = parseFollowupItems(r.text);
      if (items.length === 0) {
        console.warn('[polaris-phone] followup parsed 0 items', {
          model: resolved.model.id,
          finishReason: r.finishReason,
          textLen: r.text.length,
          reasoningLen: r.reasoning.length,
          sample: r.text.slice(0, 160),
        });
        dropIfCurrent();
        return;
      }
      for (const it of items) {
        this.recentFollowups.push(it.text);
        if (this.recentFollowups.length > FOLLOWUP_RECENT_MAX) this.recentFollowups.shift();
      }
      this.store.set((s) => ({
        followups: {
          ...s.followups,
          [sid]: { sessionId: sid, messageId, items, status: 'ready' },
        },
      }));
    } catch (err) {
      if (!ac.signal.aborted) {
        console.warn('[polaris-phone] followup generation failed:', err instanceof Error ? err.message : String(err));
      }
      dropIfCurrent();
    } finally {
      if (this.followupAborts.get(sid) === ac) this.followupAborts.delete(sid);
    }
  }

  stopAll(): void {
    for (const sid of new Set([...this.preparing.keys(), ...this.aborts.keys(), ...this.approvalQueues.keys()])) this.stop(sid);
  }

  stop(sessionId?: string | null): void {
    const sid = sessionId ?? this.state.sessionId ?? this.state.newDraftId;
    this.preparing.get(sid)?.abort();
    if (sid) {
      const q = this.approvalQueues.get(sid);
      if (q) {
        for (const item of q) item.resolve(false);
        this.approvalQueues.delete(sid);
      }
      if (this.activeCrossAppSessionId === sid) this.releaseCrossAppWaiters(false);
      this.aborts.get(sid)?.abort();
    } else {
      for (const q of this.approvalQueues.values()) {
        for (const item of q) item.resolve(false);
      }
      this.approvalQueues.clear();
      this.releaseCrossAppWaiters(false);
      for (const ac of this.aborts.values()) ac.abort();
    }
  }

  respondApproval(
    allow: boolean,
    skipRest = false,
    sessionId?: string | null,
    opts?: { allowCmdPrefix?: string },
  ): void {
    const sid = sessionId ?? this.state.sessionId;
    if (!sid) return;
    const q = this.approvalQueues.get(sid);
    const cur = q?.shift();
    if (allow && skipRest) {
      this.approvalsSuppressedSessions.add(sid);
    }
    if (allow && opts?.allowCmdPrefix) {
      const pfx = opts.allowCmdPrefix.trim();
      if (pfx) {
        const set = this.sessionCmdPrefixAllow.get(sid) ?? new Set<string>();
        set.add(pfx);
        this.sessionCmdPrefixAllow.set(sid, set);
      }
    }
    // 若用户选择了“本会话免审”或刚放行了同类命令前缀，自动消化队列中后续已满足条件的待审项
    while (q && q.length > 0) {
      const head = q[0];
      const autoOk =
        (allow && skipRest) ||
        (allow &&
          opts?.allowCmdPrefix &&
          head.approval.name === 'computer_exec' &&
          this.isSessionCmdPrefixAllowed(sid, String(head.approval.args.cmd ?? '')));
      if (!autoOk) break;
      q.shift()?.resolve(true);
    }
    if (q && q.length > 0) {
      const next = q[0];
      this.setSessionTurn(sid, (x) => (x ? { ...x, approval: next.approval } : null));
      next.mirrorOverlay();
    } else {
      this.approvalQueues.delete(sid);
      this.setSessionTurn(sid, (x) => (x ? { ...x, approval: null } : null));
      if (this.activeCrossAppSessionId === sid && this.state.crossAppTask?.mode === 'approval') {
        const prev = this.state.crossAppTask;
        this.syncCrossAppOverlay({
          ...prev,
          mode: this.crossAppPaused ? 'paused' : 'running',
          detail: allow ? '已确认，继续执行…' : '已拒绝该操作',
          approval: null,
        });
      }
    }
    cur?.resolve(allow);
  }

  regenerate(sessionId?: string | null): void {
    const sid = sessionId !== undefined ? sessionId : this.state.sessionId;
    if (!sid || this.state.turns[sid]) return;
    const doc = this.state.messagesBySession[sid] ?? (sid === this.state.sessionId ? this.state.messages : []);
    if (!doc.length) return;
    const lastUser = [...doc].reverse().find((m) => m.role === 'user');
    if (lastUser) void this.send(lastUser.content, { resend: true, sessionId: sid });
  }

  /** 达到工具轮数上限后一键继续执行；boostSteps=true 时临时放宽本轮上限（不改永久配置） */
  continueAfterMaxSteps(opts: { boostSteps?: boolean; sessionId?: string | null } = {}): void {
    const sid = opts.sessionId !== undefined ? opts.sessionId : this.state.sessionId;
    if (!sid || this.state.turns[sid]) return;
    const s = this.state.settings;
    const base = s.longRun ? Math.max(s.runtime.longRunMinSteps, s.maxSteps) : s.maxSteps;
    let maxStepsOverride: number | undefined;
    if (opts.boostSteps) {
      maxStepsOverride = Math.min(60, Math.max(base + 12, 24));
      if (maxStepsOverride > base) {
        this.toast(`本轮工具上限已临时放宽至 ${maxStepsOverride} 轮`, 'info');
      }
    }
    void this.send('继续执行未完成的步骤，无需重复已完成部分。', {
      sessionId: sid,
      maxStepsOverride,
    });
  }

  // ------------------------------------------------------------ 设置与快照

  loadSnapshots(): ConfigSnapshot[] {
    try {
      const raw = JSON.parse(this.kv.get(SNAPSHOTS_KEY) ?? '[]') as unknown;
      return Array.isArray(raw) ? (raw as ConfigSnapshot[]) : [];
    } catch {
      return [];
    }
  }

  private pushSnapshot(reason: string): void {
    const snap: ConfigSnapshot = {
      id: newId('snap'),
      at: Date.now(),
      reason,
      settings: this.state.settings,
      plugins: this.state.plugins,
    };
    const maxN = this.state.settings.ui.maxSnapshots;
    const next = [snap, ...this.state.snapshots].slice(0, maxN);
    this.kv.set(SNAPSHOTS_KEY, JSON.stringify(next));
    this.store.set({ snapshots: next });
  }

  rollbackSnapshot(id?: string): { ok: boolean; reason?: string; error?: string } {
    const list = this.state.snapshots;
    const target = id ? list.find((s) => s.id === id) : list[0];
    if (!target) return { ok: false, error: '没有可回滚的历史快照' };
    const normalized = normalizeSettings(target.settings);
    saveSettings(this.kv, normalized);
    this.savePlugins(target.plugins ?? []);
    this.store.set({ settings: normalized, plugins: target.plugins ?? [] });
    this.rebuildCaps();
    this.syncGalleryTimer();
    this.toast(`已回滚至快照：${target.reason}`, 'info');
    return { ok: true, reason: target.reason };
  }

  updateSettings(patch: Partial<Settings> | ((s: Settings) => Settings), snapshotReason?: string): void {
    const prev = this.state.settings;
    if (snapshotReason) this.pushSnapshot(snapshotReason);
    const next = normalizeSettings(typeof patch === 'function' ? patch(this.state.settings) : { ...this.state.settings, ...patch });
    saveSettings(this.kv, next);
    const changed = computerConnectionChanged(this.state.settings.computer, next.computer);
    const galleryTimerChanged = prev.galleryDock.run !== next.galleryDock.run || prev.galleryDock.gap !== next.galleryDock.gap;
    this.store.set({ settings: next });
    if (prev.computer.askFirst === false && next.computer.askFirst === true) {
      this.approvalsSuppressedSessions.clear();
      this.chatroomApprovalsSuppressed = false;
      this.sessionCmdPrefixAllow.clear();
    }
    if (prev.novel.enabled && !next.novel.enabled) {
      for (const sid of Object.keys(this.state.novelBySession)) this.stopNovel(sid);
    }
    if (prev.followup.enabled && !next.followup.enabled) {
      this.clearFollowup();
    }
    if (changed) void this.refreshCaps();
    if (galleryTimerChanged) this.syncGalleryTimer();
  }

  async refreshCaps(): Promise<void> {
    const seq = ++this.capsSeq;
    const caps = this.state.caps;
    this.capsBusy++;
    this.capsRefreshedAt = Date.now();
    this.store.set({ capsRefreshing: true });
    try {
      const entries = await Promise.all(
        caps.map(async (c) => [c.id, await c.status().catch(() => ({ available: false, detail: '不可用' }))] as const),
      );
      if (seq !== this.capsSeq) return;
      const capStatus: Record<string, CapStatus> = {};
      for (const [id, st] of entries) capStatus[id] = st;
      const info = capStatus.computer?.info ?? null;
      this.store.set({ capStatus, computerInfo: info });
      // 终端状态也顺手缓存一份，供系统提示词组装用（轻量版没有这一项）
      if (this.terminal && capStatus.terminal) {
        // 用 onStatus 链路而不是旁路 set，避免错过订阅者
        void this.terminal.status(true).catch(() => undefined);
      }
      if (info && info.name !== this.state.settings.computer.name) {
        this.updateSettings({ computer: { ...this.state.settings.computer, name: info.name } });
      }
      if (this.state.settings.computer.baseUrl && !info) this.watchComputerReconnect();
    } finally {
      this.capsBusy--;
      this.store.set({ capsRefreshing: this.capsBusy > 0 });
    }
  }

  private async refreshCapsOnStart(): Promise<void> {
    await this.refreshCaps();
    for (const delay of [2000, 5000]) {
      if (!this.state.settings.computer.baseUrl || this.state.capStatus.computer?.available !== false) return;
      await new Promise((r) => window.setTimeout(r, delay));
      await this.refreshCaps();
    }
    this.watchComputerReconnect();
  }

  private watchComputerReconnect(): void {
    if (this.reconnectTimer !== undefined) return;
    const tick = (): void => {
      this.reconnectTimer = undefined;
      const s = this.state;
      if (!s.settings.computer.baseUrl || s.capStatus.computer?.available !== false) {
        this.reconnectAttempts = 0;
        return;
      }
      this.reconnectAttempts += 1;
      void this.refreshCaps();
      const base = s.settings.timeouts.reconnectBaseMs;
      const max = s.settings.timeouts.reconnectMaxMs;
      const delay = Math.min(max, base * 2 ** (this.reconnectAttempts - 1));
      this.reconnectTimer = window.setTimeout(tick, delay);
    };
    this.reconnectTimer = window.setTimeout(tick, this.state.settings.timeouts.reconnectBaseMs);
  }

  /** 取得供应商在当前 settings 中的最新快照（保证长循环切 Key 后下一步沿用新 activeKeyId）。 */
  private latestProvider(fallback: Provider): Provider {
    return this.state.settings.providers.find((x) => x.id === fallback.id) ?? fallback;
  }

  /** 将多 Key 自动切换后生效的新 activeKeyId（及镜像 apiKey）静默持久化到 settings。 */
  private persistProviderActiveKey(providerId: string, keyId: string): void {
    const cur = this.state.settings.providers.find((x) => x.id === providerId);
    if (!cur) return;
    const keys = getProviderKeys(cur);
    const matched = keys.find((k) => k.id === keyId);
    if (!matched) return;
    if (cur.activeKeyId === keyId && cur.apiKey === matched.key) return;
    this.updateSettings((s) => ({
      ...s,
      providers: s.providers.map((x) =>
        x.id === providerId ? syncProviderKeyFields({ ...x, activeKeyId: keyId }) : x,
      ),
    }));
  }

  /** 清除某供应商单条或全部 Key 的冷却状态（供设置页手动重置或切回 Key 时调用）。 */
  clearProviderKeyCooldown(providerId: string, keyId?: string): void {
    if (keyId) providerKeyPool.clearKeyCooldown(providerId, keyId);
    else providerKeyPool.clearProviderCooldowns(providerId);
  }

  /** 统一多 Key 执行包装器：用于 /models 拉取、画图等非 chat 调用。 */
  private async runProviderOp<T>(
    provider: Provider,
    exec: (liveProvider: Provider, apiKey: string | undefined, keyLabel: string) => Promise<T>,
    opts: { signal?: AbortSignal; pinKeyId?: string; useDraft?: boolean; notifySwitch?: boolean } = {},
  ): Promise<T> {
    const liveProvider = opts.useDraft ? provider : this.latestProvider(provider);
    return runWithKeyFailover(
      liveProvider,
      (cand) => exec(liveProvider, cand.isKeyless ? undefined : cand.key, cand.label),
      {
        signal: opts.signal,
        pinKeyId: opts.pinKeyId,
        onSwitch: (info) => {
          if (opts.notifySwitch !== false) {
            this.toast(`Key「${info.fromLabel}」返回 ${info.status}，已自动切换至「${info.toLabel}」`, 'info');
          }
        },
        onSuccess: (info) => {
          if (!opts.useDraft && info.switched) {
            this.persistProviderActiveKey(info.providerId, info.keyId);
          }
        },
      },
    );
  }

  /** 统一多 Key 对话执行器：首 Token 产出前命中配置响应码自动切 Key 重试，成功后持久化新激活 Key。 */
  private async runProviderChat(
    provider: Provider,
    model: ModelConfig | undefined,
    effort: ThinkingEffort | null | undefined,
    messages: WireMessage[],
    opts: ChatOptions = {},
    meta: {
      maxTokens?: number;
      pinKeyId?: string;
      useDraft?: boolean;
      notifySwitch?: boolean;
      onUsedKey?: (label: string) => void;
    } = {},
  ): Promise<ChatResult> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    const liveProvider = meta.useDraft ? provider : this.latestProvider(provider);
    let startedOutput = false;
    const wrappedOpts: ChatOptions = {
      ...opts,
      onTraceSnapshot: opts.onTraceSnapshot,
      onDelta: opts.onDelta
        ? (d) => {
            if (d) startedOutput = true;
            opts.onDelta!(d);
          }
        : undefined,
      onReasoning: opts.onReasoning
        ? (r) => {
            if (r) startedOutput = true;
            opts.onReasoning!(r);
          }
        : undefined,
      onToolArgsDelta: opts.onToolArgsDelta
        ? (callId, name, partialArgs) => {
            startedOutput = true;
            opts.onToolArgsDelta!(callId, name, partialArgs);
          }
        : undefined,
    };

    return runWithKeyFailover(
      liveProvider,
      (cand) => {
        startedOutput = false;
        const base = toModelConfig(liveProvider, model, effort, cand.isKeyless ? '' : cand.key);
        const finalCfg = meta.maxTokens !== undefined ? { ...base, maxTokens: meta.maxTokens } : base;
        return chatFor(liveProvider, model)(
          finalCfg,
          (req) => this.bridge!.relay(req),
          messages,
          wrappedOpts,
        );
      },
      {
        signal: opts.signal,
        pinKeyId: meta.pinKeyId,
        hasStartedOutput: () => startedOutput,
        onSwitch: (info) => {
          if (meta.notifySwitch !== false) {
            this.toast(`Key「${info.fromLabel}」返回 ${info.status}，已自动切换至「${info.toLabel}」`, 'info');
          }
        },
        onSuccess: (info) => {
          meta.onUsedKey?.(info.label);
          if (!meta.useDraft && info.switched) {
            this.persistProviderActiveKey(info.providerId, info.keyId);
          }
        },
      },
    );
  }

  async fetchModels(providerId: string): Promise<string[]> {
    const p = this.state.settings.providers.find((x) => x.id === providerId);
    if (!p || !this.bridge) return [];
    const models = await this.runProviderOp(
      p,
      (live, apiKey) => listModels(toModelConfig(live, undefined, undefined, apiKey ?? ''), (req) => this.bridge!.relay(req)),
      { notifySwitch: true },
    );
    this.updateSettings((s) => ({
      ...s,
      providers: s.providers.map((x) => (x.id === providerId ? { ...x, models } : x)),
    }));
    return models;
  }

  async fetchModelsByUrl(p: Provider): Promise<string[]> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    return this.runProviderOp(
      p,
      (live, apiKey) => listModels(toModelConfig(live, undefined, undefined, apiKey ?? ''), (req) => this.bridge!.relay(req)),
      { useDraft: true, notifySwitch: true },
    );
  }

  async testProvider(p: Provider, model?: ModelConfig, pinKeyId?: string): Promise<string> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    const problem = validateProvider(p);
    if (problem) throw new Error(problem);
    const t0 = Date.now();
    let usedKeyLabel = '';
    const r = await this.runProviderChat(
      p,
      model,
      undefined,
      [{ role: 'user', content: '只回复两个字母：OK' }],
      {},
      {
        maxTokens: 16,
        pinKeyId,
        useDraft: true,
        notifySwitch: !pinKeyId,
        onUsedKey: (label) => {
          usedKeyLabel = label;
        },
      },
    );
    const reply = (r.text || r.reasoning || '').trim().slice(0, 40);
    const keyTag = usedKeyLabel && getProviderKeys(p).length > 1 ? ` · ${usedKeyLabel}` : '';
    return `连接正常（${Date.now() - t0} ms${keyTag}）${reply ? `，回复：${reply}` : ''}`;
  }

  async probeModelCapabilities(p: Provider, model: ModelConfig): Promise<Partial<ModelCapabilities>> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    const patch: Partial<ModelCapabilities> = { detected: 'probe' };

    try {
      const r = await this.runProviderChat(
        p,
        model,
        undefined,
        [{ role: 'user', content: '请回复 OK' }],
        {
          tools: [{ type: 'function', function: { name: 'noop_probe', description: '探针工具', parameters: { type: 'object', properties: {} } } }],
          timeoutMs: 15_000,
        },
        { maxTokens: 32, useDraft: true, notifySwitch: false },
      );
      patch.tools = true;
      if (r.reasoning && r.reasoning.trim().length > 0) patch.thinking = true;
    } catch {
      patch.tools = false;
    }

    const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwyBNAMDAwMABksD/3yXd3EAAAAASUVORK5CYII=';
    try {
      await this.runProviderChat(
        p,
        model,
        undefined,
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: '看见图片回复 OK' },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${TINY_PNG}` } },
            ],
          },
        ],
        { timeoutMs: 15_000 },
        { maxTokens: 32, useDraft: true, notifySwitch: false },
      );
      patch.vision = true;
    } catch {
      patch.vision = false;
    }

    return patch;
  }

  async testComputer(): Promise<ComputerInfo> {
    if (!this.computer) throw new Error('未就绪');
    const info = await this.computer.ping();
    this.updateSettings({ computer: { ...this.state.settings.computer, name: info.name } });
    void this.refreshCaps();
    return info;
  }

  async pairComputer(baseUrl: string, code: string): Promise<ComputerInfo> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    const problem = validateComputerAddress(baseUrl);
    if (problem) throw new Error(problem);
    if (!/^\d{6}$/.test(code.trim())) throw new Error('配对码是 6 位数字');
    const res = await this.bridge.relay({
      url: `${baseUrl.trim().replace(/\/+$/, '')}/api/pair`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code.trim() }),
      timeoutMs: 10_000,
    });
    if (!res.ok) {
      const j = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
      throw new Error(j?.message || j?.error || `配对失败（${res.status}）`);
    }
    const j = (await res.json()) as { ok: boolean; token: string; info: ComputerInfo };
    if (!j.ok || !j.token) throw new Error('电脑没有返回令牌');
    this.updateSettings({ computer: { ...this.state.settings.computer, baseUrl: baseUrl.trim(), token: j.token, name: j.info?.name ?? '' } });
    void this.refreshCaps();
    return j.info;
  }

  async disconnectComputer(): Promise<void> {
    this.updateSettings({ computer: { ...this.state.settings.computer, baseUrl: '', token: '', name: '' } });
  }

  // ------------------------------------------------------------ 插件、热部署与沙箱代理

  loadPlugins(): PluginManifest[] {
    try {
      const v = JSON.parse(this.kv.get(PLUGINS_KEY) ?? '[]') as unknown;
      if (!Array.isArray(v)) return [];
      const errs: string[] = [];
      const trustedLocalHosts = this.state.settings.trustedLocalHosts;
      const ok = v.filter((m): m is PluginManifest => {
        const e = validateManifest(m, { trustedLocalHosts });
        if (e.length) errs.push(e.join('；'));
        return e.length === 0;
      });
      if (errs.length) this.toast(`忽略了 ${errs.length} 个无效插件`, 'info');
      return ok;
    } catch {
      return [];
    }
  }

  private savePlugins(list: PluginManifest[]): void {
    this.kv.set(PLUGINS_KEY, JSON.stringify(list));
  }

  installPlugin(raw: string | unknown): { ok: boolean; error?: string; manifest?: PluginManifest } {
    let m: unknown;
    try {
      m = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
    } catch {
      return { ok: false, error: '不是合法的 JSON' };
    }
    const errs = validateManifest(m, { trustedLocalHosts: this.state.settings.trustedLocalHosts });
    if (errs.length) return { ok: false, error: errs.join('；') };
    const man = m as PluginManifest;
    const list = this.loadPlugins().filter((p) => p.id !== man.id);
    list.push(man);
    this.savePlugins(list);
    this.store.set({ plugins: list });
    this.rebuildCaps();
    return { ok: true, manifest: man };
  }

  async deployPlugin(
    rawManifest: unknown,
    files?: Record<string, string>,
  ): Promise<{ ok: boolean; manifest?: PluginManifest; uiUrl?: string; error?: string }> {
    let parsed: Record<string, unknown>;
    try {
      const obj = typeof rawManifest === 'string' ? JSON.parse(rawManifest) : rawManifest;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'manifest 必须是对象' };
      parsed = { ...(obj as Record<string, unknown>) };
    } catch {
      return { ok: false, error: 'manifest 不是合法 JSON' };
    }
    const id = typeof parsed.id === 'string' ? parsed.id.trim() : '';
    const hasFiles = !!files && Object.keys(files).length > 0;
    if (hasFiles && !parsed.uiPath && id) {
      const entry = 'index.html' in files! ? 'index.html' : Object.keys(files!).find((f) => f.endsWith('.html')) ?? '';
      if (entry) parsed.uiPath = `/~plugins/${id}/${entry}`;
    }
    if (!Array.isArray(parsed.tools)) parsed.tools = [];

    const errs = validateManifest(parsed, { trustedLocalHosts: this.state.settings.trustedLocalHosts });
    if (errs.length) return { ok: false, error: errs.join('；') };
    const man = { source: 'ai' as const, ...(parsed as unknown as PluginManifest) };

    // 覆盖已有插件前自动保留可回退版本快照
    await this.savePluginBackup(man.id, `部署 v${man.version} 前自动备份`);
    this.pushSnapshot(`热部署插件 ${man.name} (${man.id})`);

    if (hasFiles && files) {
      if (this.bridge && this.bridge.kind === 'shell') {
        try {
          await this.bridge.native('plugin.save', { id: man.id, files });
        } catch {
          /* ignore */
        }
      }
      if (this.repo?.savePluginFiles) {
        await this.repo.savePluginFiles(man.id, files).catch(() => {});
      }
    }

    const list = this.loadPlugins().filter((p) => p.id !== man.id);
    list.push(man);
    this.savePlugins(list);
    this.store.set({ plugins: list });
    this.bumpPluginRevision(man.id);
    this.rebuildCaps();
    return { ok: true, manifest: man, uiUrl: man.uiPath };
  }

  async removePlugin(id: string): Promise<void> {
    this.pushSnapshot(`卸载插件 ${id}`);
    const list = this.loadPlugins().filter((p) => p.id !== id);
    this.savePlugins(list);
    this.store.set({ plugins: list });
    if (this.bridge && this.bridge.kind === 'shell') {
      await this.bridge.native('plugin.remove', { id }).catch(() => {});
    }
    if (this.repo?.removePluginFiles) {
      await this.repo.removePluginFiles(id).catch(() => {});
    }
    this.rebuildCaps();
  }

  async getPluginFiles(pluginId: string): Promise<Record<string, string>> {
    if (!this.repo?.getPluginFiles) return {};
    return this.repo.getPluginFiles(pluginId);
  }

  async pluginKvGet(pluginId: string, key: string): Promise<unknown> {
    return this.repo?.pluginKvGet ? this.repo.pluginKvGet(pluginId, key) : undefined;
  }

  async pluginKvSet(pluginId: string, key: string, value: unknown): Promise<void> {
    if (this.repo?.pluginKvSet) await this.repo.pluginKvSet(pluginId, key, value);
    if (!pluginId.startsWith('__')) {
      panelRuntime.emit('plugin:storage-changed', {
        pluginId,
        key,
        collection: key.startsWith('__col:') ? key.slice(6) : undefined,
        op: 'set',
      });
    }
  }

  async pluginKvDel(pluginId: string, key: string): Promise<void> {
    if (this.repo?.pluginKvDel) await this.repo.pluginKvDel(pluginId, key);
    if (!pluginId.startsWith('__')) {
      panelRuntime.emit('plugin:storage-changed', {
        pluginId,
        key,
        collection: key.startsWith('__col:') ? key.slice(6) : undefined,
        op: 'del',
      });
    }
  }

  async pluginKvKeys(pluginId: string): Promise<string[]> {
    return this.repo?.pluginKvKeys ? this.repo.pluginKvKeys(pluginId) : [];
  }

  /** 受控沙箱 HTTP 免跨域中继（解决 connect-src 'none' 与跨域 CORS 限制；支持对象 body、自定义超时、base64 二进制响应、SSRF 双保险与密钥插值） */
  async pluginHttp(
    req: {
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: unknown;
      timeoutMs?: number;
      responseType?: 'text' | 'json' | 'base64';
    },
  ): Promise<{
    ok: boolean;
    status: number;
    text: string;
    json?: unknown;
    base64?: string;
    contentType?: string;
    bytes?: number;
    headers?: Record<string, string>;
  }> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    const secrets = this.state.settings.pluginSecrets;
    const sub = (tpl: string): string =>
      tpl.replace(/\{secret\.([A-Za-z0-9_.-]+)\}/g, (_, k: string) => secrets[k] ?? '');
    const url = sub(String(req.url ?? '').trim());
    if (!/^https?:\/\//i.test(url)) throw new Error('仅支持 http(s) 地址');
    if (isPrivateUrl(url) && !isTrustedLocalHost(url, this.state.settings.trustedLocalHosts)) {
      throw new Error(`地址被拒绝（内网地址未在受信任白名单中）：${url}`);
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) headers[k] = sub(String(v));
    const method = (req.method || 'GET').toUpperCase();
    let body: string | undefined;
    if (req.body !== undefined && req.body !== null) {
      if (typeof req.body === 'string') {
        body = sub(req.body);
      } else if (typeof req.body === 'object') {
        body = sub(JSON.stringify(req.body));
        const hasCt = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
        if (!hasCt) headers['Content-Type'] = 'application/json';
      } else {
        body = sub(String(req.body));
      }
    }
    const rawTimeout = Number(req.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(120_000, Math.max(1_000, Math.round(rawTimeout)))
      : 30_000;
    const res = await this.bridge.relay({ url, method, headers, body, timeoutMs });
    const respHeaders: Record<string, string> = {};
    const ct = res.headers?.get?.('content-type') || '';
    if (ct) respHeaders['content-type'] = ct;
    const cl = res.headers?.get?.('content-length') || '';
    if (cl) respHeaders['content-length'] = cl;
    const etag = res.headers?.get?.('etag') || '';
    if (etag) respHeaders.etag = etag;

    if (req.responseType === 'base64') {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > 6 * 1024 * 1024) {
        throw new Error(`响应体超过 6MB 二进制代理上限（实际 ${(buf.byteLength / 1024 / 1024).toFixed(1)}MB）`);
      }
      return {
        ok: res.ok,
        status: res.status,
        text: '',
        base64: mediaBytesToBase64(buf),
        contentType: ct.split(';')[0].trim() || 'application/octet-stream',
        bytes: buf.byteLength,
        headers: respHeaders,
      };
    }

    const text = (await res.text()).slice(0, 500_000);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON 正常 */
    }
    return {
      ok: res.ok,
      status: res.status,
      text,
      ...(json !== undefined ? { json } : {}),
      ...(ct ? { contentType: ct.split(';')[0].trim() } : {}),
      headers: respHeaders,
    };
  }

  /** 执行沙箱插件/应用调用的工具（支持本插件声明的工具 + 安全白名单宿主能力） */
  async invokePluginTool(pluginId: string | undefined, toolName: string, args: Record<string, unknown>): Promise<string> {
    if (pluginId) {
      const cap = this.state.caps.find((c) => c.id === pluginId);
      if (cap) {
        const fullName = toolName.startsWith(`${pluginId}__`) ? toolName : `${pluginId}__${toolName}`;
        const tool = cap.tools.find((t) => t.name === fullName || t.name === toolName);
        if (tool) {
          const out = await tool.run(args);
          return typeof out === 'string' ? out : out.text;
        }
      }
    }
    if (SAFE_SANDBOX_HOST_TOOLS.has(toolName)) {
      const tool = this.state.caps.flatMap((c) => c.tools).find((t) => t.name === toolName);
      if (tool) {
        const out = await tool.run(args);
        return typeof out === 'string' ? out : out.text;
      }
    }
    throw new Error(`工具「${toolName}」不存在或未授权给沙箱应用`);
  }

  async installPluginFromUrl(url: string): Promise<{ ok: boolean; count?: number; error?: string; names?: string[] }> {
    if (!this.bridge) return { ok: false, error: '桥尚未就绪' };
    const clean = url.trim();
    if (!/^https?:\/\//i.test(clean)) return { ok: false, error: '请输入 http(s) 插件地址' };
    try {
      const res = await this.bridge.relay({ url: clean, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 15_000 });
      if (!res.ok) return { ok: false, error: `下载失败 HTTP ${res.status}` };
      const parsed = (await res.json()) as unknown;
      const items: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { plugins?: unknown[] }).plugins)
          ? (parsed as { plugins: unknown[] }).plugins
          : [parsed];
      const names: string[] = [];
      const errors: string[] = [];
      for (const it of items) {
        const r = this.installPlugin(it);
        if (r.ok && r.manifest) names.push(r.manifest.name);
        else if (r.error) errors.push(r.error);
      }
      if (!names.length) return { ok: false, error: errors[0] || '清单里没有合法插件' };
      return { ok: true, count: names.length, names };
    } catch (e) {
      return { ok: false, error: this.errorText(e) };
    }
  }

  uninstallPlugin(id: string): void {
    void this.removePlugin(id);
  }

  private rebuildCaps(): void {
    if (!this.bridge) return;
    const plugins = this.loadPlugins();
    const caps = this.assembleCapabilities(plugins);
    this.store.set({ plugins, caps });
    void this.refreshCaps();
  }

  private resolveStorageDefaults(defaults: Record<string, unknown> | undefined): Record<string, unknown> {
    if (!defaults) return {};
    const now = Date.now();
    const iso = new Date(now).toISOString();
    const date = iso.slice(0, 10);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(defaults)) {
      if (v === '$now') out[k] = now;
      else if (v === '$iso') out[k] = iso;
      else if (v === '$date') out[k] = date;
      else out[k] = v;
    }
    return out;
  }

  private async runPluginStorageTool(
    pluginId: string,
    spec: StorageToolSpec,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (spec.collection) {
      const col = spec.collection;
      if (spec.op === 'list') return await this.pluginCollectionOp(pluginId, col, 'list');
      if (spec.op === 'get') return await this.pluginCollectionOp(pluginId, col, 'get', { id: String(args.id ?? '') });
      if (spec.op === 'query') {
        const filter = args.filter && typeof args.filter === 'object' && !Array.isArray(args.filter)
          ? (args.filter as Record<string, unknown>)
          : args;
        return await this.pluginCollectionOp(pluginId, col, 'query', { filter });
      }
      if (spec.op === 'insert') {
        const rawDoc = args.doc && typeof args.doc === 'object' && !Array.isArray(args.doc)
          ? (args.doc as Record<string, unknown>)
          : args;
        const doc = { ...this.resolveStorageDefaults(spec.defaults), ...rawDoc };
        return await this.pluginCollectionOp(pluginId, col, 'insert', { doc });
      }
      if (spec.op === 'update') {
        const id = String(args.id ?? '');
        const { id: _ignored, patch: explicitPatch, ...rest } = args;
        const patch = explicitPatch && typeof explicitPatch === 'object' && !Array.isArray(explicitPatch)
          ? (explicitPatch as Record<string, unknown>)
          : rest;
        return await this.pluginCollectionOp(pluginId, col, 'update', { id, patch: { ...this.resolveStorageDefaults(spec.defaults), ...patch } });
      }
      if (spec.op === 'remove') {
        return await this.pluginCollectionOp(pluginId, col, 'remove', { id: String(args.id ?? '') });
      }
      throw new Error(`集合不支持操作：${spec.op}`);
    }
    // 简单 KV 键模式
    const key = spec.kv ? spec.kv.replace(/\{(\w+)\}/g, (_, k: string) => String(args[k] ?? '')) : String(args.key ?? '');
    if (spec.op === 'keys') return await this.pluginKvKeys(pluginId);
    if (!key) throw new Error('缺少 KV 键名');
    if (spec.op === 'get') return await this.pluginKvGet(pluginId, key);
    if (spec.op === 'set') {
      const value = 'value' in args ? args.value : args;
      await this.pluginKvSet(pluginId, key, value);
      return { ok: true, key, value };
    }
    if (spec.op === 'del' || spec.op === 'remove') {
      await this.pluginKvDel(pluginId, key);
      return { ok: true, key };
    }
    throw new Error(`KV 不支持操作：${spec.op}`);
  }

  private pluginCap(m: PluginManifest): Capability {
    return pluginToCapability(
      m,
      (req) => {
        if (!this.bridge) return Promise.reject(new Error('桥尚未就绪'));
        return this.bridge.relay(req);
      },
      () => ({
        trustedLocalHosts: this.state.settings.trustedLocalHosts,
        secrets: this.state.settings.pluginSecrets,
        requestTimeoutMs: this.state.settings.requestTimeoutSec > 0 ? this.state.settings.requestTimeoutSec * 1000 : 0,
        defaultCardHeight: this.state.settings.ui.defaultCardHeight,
        maxResultChars: this.state.settings.runtime.maxResultChars,
        local: {
          storageOp: (pid, spec, args) => this.runPluginStorageTool(pid, spec, args),
          panelAct: async (pid, action, params) => {
            const panelId = `plugin:${pid}`;
            if (!panelRuntime.get(panelId)) {
              // 绝不强弹工作台上拉 Sheet 打断聊天，由对话内嵌卡片挂载后交互
              return { ok: true, pendingMount: true, note: `插件面板「${m.name}」尚未挂载，已内嵌展示在对话中。` };
            }
            return await panelRuntime.act(panelId, action, params);
          },
          openPanel: (panelId, mode, initialData) => {
            if (mode === 'dock') {
              if (initialData !== undefined) {
                this.store.set({ panelProps: initialData });
              }
              this.updateSettings({
                ui: { ...this.state.settings.ui, dockPanelId: panelId },
                galleryDock: {
                  ...this.state.settings.galleryDock,
                  position: this.state.settings.galleryDock.position === 'hidden' ? 'top' : this.state.settings.galleryDock.position,
                  collapsed: false,
                },
              });
            }
          },
        },
      }),
    );
  }

  // ------------------------------------------------------------ HTML 应用架（Artifacts）

  async listArtifacts(): Promise<ArtifactDoc[]> {
    if (!this.repo?.listArtifacts) return this.state.artifacts;
    const list = await this.repo.listArtifacts();
    this.store.set({ artifacts: list });
    return list;
  }

  async saveArtifact(input: {
    id?: string;
    title: string;
    html: string;
    pinned?: boolean;
    sessionId?: string;
    templateId?: string;
    templateData?: Record<string, unknown>;
  }): Promise<ArtifactDoc> {
    const now = Date.now();
    const existing = input.id && this.repo?.getArtifact ? await this.repo.getArtifact(input.id) : null;
    const nextTemplateId = input.templateId !== undefined ? input.templateId : existing?.templateId;
    const nextTemplateData = input.templateData !== undefined ? input.templateData : existing?.templateData;
    const doc: ArtifactDoc = {
      id: existing?.id ?? input.id ?? newId('app'),
      title: input.title.trim() || existing?.title || '未命名应用',
      html: input.html,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      version: (existing?.version ?? 0) + 1,
      pinned: input.pinned ?? existing?.pinned ?? false,
      sessionId: input.sessionId ?? existing?.sessionId,
      ...(nextTemplateId ? { templateId: nextTemplateId } : {}),
      ...(nextTemplateData ? { templateData: nextTemplateData } : {}),
    };
    if (this.repo?.putArtifact) {
      await this.repo.putArtifact(doc);
      const all = await this.repo.listArtifacts!();
      const maxN = this.state.settings.ui.maxArtifacts;
      if (all.length > maxN) {
        const victims = all.filter((x) => !x.pinned).slice(maxN);
        for (const v of victims) await this.repo.removeArtifact?.(v.id);
      }
      this.store.set({ artifacts: await this.repo.listArtifacts!() });
    } else {
      const next = [doc, ...this.state.artifacts.filter((a) => a.id !== doc.id)];
      this.store.set({ artifacts: next });
    }
    return doc;
  }

  async deleteArtifact(id: string): Promise<void> {
    if (this.repo?.removeArtifact) {
      await this.repo.removeArtifact(id);
      this.store.set({ artifacts: await this.repo.listArtifacts!() });
    } else {
      this.store.set({ artifacts: this.state.artifacts.filter((a) => a.id !== id) });
    }
  }

  async togglePinArtifact(id: string): Promise<void> {
    const target = this.state.artifacts.find((a) => a.id === id);
    if (!target) return;
    await this.saveArtifact({ id: target.id, title: target.title, html: target.html, pinned: !target.pinned, sessionId: target.sessionId });
  }

  // ------------------------------------------------------------ 工作台面板中心

  openPanelHub(panelId?: string, props?: Record<string, unknown>): void {
    const cleanId = panelId?.trim() || '';
    // 入口统一（2A）：工具选择器直达。横屏且有明确面板时直接进工作区宿主；
    // 无面板 ID 的「工作台首页」仍走 PanelHub 选择器。竖屏保持工作台沉浸页。
    // 2B：键盘不算旋转，用 visualViewport 宽度判定方向。
    if (cleanId && this.state.page === 'chat' && (cleanId === 'browser' || (typeof window !== 'undefined' && (window.visualViewport?.width ?? window.innerWidth) > window.innerHeight))) {
      const opened = this.openWorkspacePanel(cleanId, props);
      if (opened.ok) {
        this.store.set({ drawerOpen: false, panelHubOpen: false });
        return;
      }
      // 打不开（不存在/未安装）：给出原因而不是空白成功，仍留在/打开工作台选择器
      this.toast(opened.reason ?? '面板不可用', 'error');
      this.store.set({
        panelHubOpen: true,
        panelHubView: 'home',
        panelHubDirect: false,
        drawerOpen: false,
      });
      return;
    }
    this.store.set((s) => ({
      panelHubOpen: true,
      panelHubView: cleanId ? 'panel' : 'home',
      panelHubDirect: Boolean(cleanId),
      activePanelId: cleanId || s.activePanelId || 'map',
      panelProps: props ?? null,
      drawerOpen: false,
    }));
  }

  closePanelHub(): void {
    this.store.set({ panelHubOpen: false, panelHubDirect: false });
  }

  showPanelHubHome(): void {
    this.store.set({
      panelHubOpen: true,
      panelHubView: 'home',
      panelHubDirect: false,
      drawerOpen: false,
    });
  }

  setActivePanel(panelId: string, props?: Record<string, unknown>): void {
    this.store.set({ activePanelId: panelId, panelProps: props ?? null, panelHubView: 'panel', panelHubDirect: false });
  }

  openWorkspacePanel(panelId: string, props?: Record<string, unknown>): { ok: boolean; reason?: string } {
    const id = panelId.trim();
    if (!id) return { ok: false, reason: '缺少面板 ID' };
    // 入口统一（2A）：工作区状态是唯一写入方，打开不存在的面板必须给出原因，不静默成功
    const availability = this.resolveWorkspacePanelAvailability(id);
    if (!availability.ok) return availability;
    this.store.set((s) => {
      const exists = s.workspacePanel.tabs.some((t) => t.panelId === id);
      const tabs = exists
        ? s.workspacePanel.tabs.map((t) => (t.panelId === id && props ? { ...t, initialData: props } : t))
        : [...s.workspacePanel.tabs, { panelId: id, ...(props ? { initialData: props } : {}) }];
      // 宿主解析（2B）：用户偏好（auto/right/floating）与当前有效布局分开——
      // auto 按可用宽度现场决定右栏或悬浮；right/floating 是用户显式锁定，不因窄横屏强改。
      const mode = this.resolveWorkspaceHostMode(s.settings.ui.workspaceMode);
      return {
        workspacePanel: {
          open: true,
          collapsed: false,
          mode,
          tabs,
          activeTabId: id,
          ratio: this.workspaceRatioTimer !== undefined ? s.workspacePanel.ratio : s.settings.ui.workspaceRatio,
        },
      };
    });
    return { ok: true };
  }

  /** 工作区面板可用性校验：不存在 / 未安装的插件要给出原因（2A）。 */
  private resolveWorkspacePanelAvailability(panelId: string): { ok: boolean; reason?: string } {
    const builtin = BUILTIN_PANELS.some((p) => p.id === panelId);
    if (builtin) return { ok: true };
    if (panelId.startsWith('plugin:')) {
      const pid = panelId.slice('plugin:'.length);
      const plugin = this.state.plugins.find((p) => p.id === pid);
      if (!plugin) return { ok: false, reason: `插件 ${pid} 未安装或已卸载` };
      if (!plugin.uiPath) return { ok: false, reason: `插件 ${plugin.name} 没有交互面板` };
      if (plugin.enabled === false) return { ok: false, reason: `插件 ${plugin.name} 已停用，请先在插件管理中启用` };
      return { ok: true };
    }
    return { ok: false, reason: `未支持的面板：${panelId}` };
  }

  /** 宿主模式解析（2B）：偏好 auto 时按可用宽度现场决定；键盘弹出不算旋转（visualViewport 宽度为准）。 */
  private resolveWorkspaceHostMode(pref: 'auto' | 'right' | 'floating'): 'floating' | 'right' {
    if (pref === 'right' || pref === 'floating') return pref;
    // auto：横屏且剩余可用宽度足够容纳最小左聊 + 最小右栏才分栏；窄横屏单页（悬浮窗）
    if (typeof window === 'undefined') return 'floating';
    const width = window.visualViewport?.width ?? window.innerWidth;
    const landscape = width > window.innerHeight;
    return landscape && width >= 700 ? 'right' : 'floating';
  }

  closeWorkspacePanel(): void {
    this.store.set((s) => ({
      workspacePanel: { ...s.workspacePanel, open: false, collapsed: false },
    }));
  }

  toggleWorkspacePanelCollapsed(collapsed?: boolean): void {
    this.store.set((s) => {
      if (!s.workspacePanel.open) return {};
      const next = typeof collapsed === 'boolean' ? collapsed : !s.workspacePanel.collapsed;
      if (next === s.workspacePanel.collapsed) return {};
      return { workspacePanel: { ...s.workspacePanel, collapsed: next } };
    });
  }

  setActiveWorkspacePanel(panelId: string): void {
    const id = panelId.trim();
    if (!id || !this.state.workspacePanel.tabs.some((t) => t.panelId === id)) return;
    this.store.set((s) => ({
      workspacePanel: { ...s.workspacePanel, activeTabId: id, collapsed: false, open: true },
    }));
  }

  closeWorkspacePanelTab(panelId: string): void {
    const id = panelId.trim();
    if (id === 'browser' && this.state.webBrowser.workspace) this.closeWebBrowser();
    if (!id) return;
    this.store.set((s) => {
      const idx = s.workspacePanel.tabs.findIndex((t) => t.panelId === id);
      if (idx < 0) return {};
      const tabs = s.workspacePanel.tabs.filter((t) => t.panelId !== id);
      const activeTabId =
        s.workspacePanel.activeTabId === id
          ? (tabs[Math.min(idx, tabs.length - 1)]?.panelId ?? '')
          : s.workspacePanel.activeTabId;
      return {
        workspacePanel: {
          ...s.workspacePanel,
          tabs,
          activeTabId,
          open: tabs.length > 0 && s.workspacePanel.open,
        },
      };
    });
  }

  setWorkspacePanelMode(mode: 'floating' | 'right'): void {
    // 用户显式切换宿主 = 写偏好；'right'/'floating' 都是明确选择（旧偏好 auto 被覆盖）
    this.updateSettings({ ui: { ...this.state.settings.ui, workspaceMode: mode } });
    this.store.set((s) => ({
      workspacePanel: {
        ...s.workspacePanel,
        mode,
        ...(s.workspacePanel.open ? { collapsed: false } : {}),
      },
    }));
  }

  /** 横竖屏旋转对账（2B）：竖→横时若可用宽度足够则升级为固定右侧栏（真分栏）；横→竖时右栏退回悬浮（不遮挡对话）。
   *  由 FloatingWorkspaceHost 的 useLandscape 变化触发，幂等：状态已是目标态时不写 store。
   *  用户显式锁定偏好（right/floating）时不因旋转强改；auto 才现场决定。
   *  landscape 参数保留为对账信号（调用方语义）；实际宿主以 resolveWorkspaceHostMode 的可用宽度为准。 */
  alignWorkspacePanelToOrientation(landscape: boolean): void {
    if (typeof window === 'undefined') return;
    void landscape;
    const wp = this.state.workspacePanel;
    if (!wp.open || wp.tabs.length === 0) return;
    const pref = this.state.settings.ui.workspaceMode;
    if (pref !== 'auto') return; // 显式锁定的宿主不因旋转切换
    const targetMode = this.resolveWorkspaceHostMode('auto');
    if (targetMode === wp.mode) return;
    this.store.set((s) => ({ workspacePanel: { ...s.workspacePanel, mode: targetMode } }));
  }

  setWorkspacePanelRatio(ratio: number): void {
    const clamped = Math.min(0.7, Math.max(0.3, Number.isFinite(ratio) ? ratio : 0.38));
    this.store.set((s) => ({ workspacePanel: { ...s.workspacePanel, ratio: clamped } }));
    window.clearTimeout(this.workspaceRatioTimer);
    this.workspaceRatioTimer = window.setTimeout(() => {
      this.workspaceRatioTimer = undefined;
      this.updateSettings({ ui: { ...this.state.settings.ui, workspaceRatio: clamped } });
    }, 300);
  }

  // ------------------------------------------------------------ 结构化长期记忆引擎

  private setupMemoryEngine(repo: SessionRepo): void {
    this.memoryUnsub?.();
    const memRepo: MemoryRepo =
      repo.listMemories && repo.putMemory && repo.deleteMemory && repo.getMemoryMeta && repo.listMemoryMetas && repo.putMemoryMeta
        ? {
            listMemories: (s) => repo.listMemories!(s),
            putMemory: (it) => repo.putMemory!(it),
            deleteMemory: (id) => repo.deleteMemory!(id),
            getMemoryMeta: (s) => repo.getMemoryMeta!(s),
            listMemoryMetas: () => repo.listMemoryMetas!(),
            putMemoryMeta: (m) => repo.putMemoryMeta!(m),
          }
        : new InMemoryMemoryRepo();

    this.memoryStore = new MemoryStore(memRepo);
    this.memoryUnsub = this.memoryStore.subscribe((snap) => {
      const legacy = this.memoryStore.getLegacyStrings();
      try {
        this.kv.set(MEMORY_KEY, JSON.stringify(legacy));
      } catch {
        /* ignore */
      }
      this.store.set({ memorySnapshot: snap, memory: legacy });
      if (snap.items.length > 0 && !this.state.storageAnomaly && this.state.ready) {
        updateDataSentinel(this.kv, { memoriesCount: snap.items.length });
        this.scheduleAutoBackup('memory');
      }
    });

    this.memoryDreamer = new MemoryDreamer({
      store: this.memoryStore,
      getConfig: () => this.state.settings.memory,
      complete: async ({ system, user, maxTokens, tag }) => {
        if (!this.bridge) throw new Error('桥尚未就绪');
        const resolved = this.resolveMemoryModel();
        if (!resolved) throw new Error('未配置可用模型');
        const t0 = Date.now();
        const r = await this.runProviderChat(
          resolved.provider,
          resolved.model,
          'off',
          [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          { timeoutMs: 90_000 },
          {
            maxTokens: Math.max(maxTokens, resolved.model.capabilities.thinking ? 4096 : 2048),
            notifySwitch: false,
          },
        );
        const dur = Math.max(1, Date.now() - t0);
        const usage: UsageRecord | undefined =
          r.usage && ((r.usage.promptTokens ?? 0) > 0 || (r.usage.completionTokens ?? 0) > 0)
            ? {
                at: Date.now(),
                inputTokens: r.usage.totalPromptTokens ?? r.usage.promptTokens ?? 0,
                outputTokens: r.usage.completionTokens ?? 0,
                durationMs: dur,
                tps: r.usage.completionTokens ? (r.usage.completionTokens / dur) * 1000 : 0,
                cachedTokens: r.usage.cacheReadTokens || undefined,
                cacheCreationTokens: r.usage.cacheWriteTokens,
                model: `${resolved.model.id} (${tag})`,
              }
            : undefined;
        return { text: r.text, usage };
      },
      onUsage: (u) => {
        void recordTokenUsage(
          {
            get: (k) => this.pluginKvGet(TOKEN_LEDGER_NS, k),
            set: (k, v) => this.pluginKvSet(TOKEN_LEDGER_NS, k, v),
            keys: () => this.pluginKvKeys(TOKEN_LEDGER_NS),
          },
          u,
        ).catch(() => undefined);
      },
    });
  }

  private activeMemoryScope(): string {
    const pet = this.state.petBundle;
    if (pet?.prefs.enabled && pet.prefs.activeCharacterId) {
      const ch = pet.characters.find((c) => c.id === pet.prefs.activeCharacterId);
      if (ch?.memoryScope?.trim()) return ch.memoryScope.trim();
    }
    return GLOBAL_MEMORY_SCOPE;
  }

  private resolveMemoryModel(): { provider: Provider; model: ModelConfig } | null {
    const override = this.state.settings.memory.modelOverride.trim();
    if (override) {
      const [pid, mid] = override.split('::');
      if (pid && mid) {
        const res = resolveActiveModel(this.state.settings, { providerId: pid, modelId: mid });
        if (res) return res;
      }
    }
    return resolveActiveModel(this.state.settings);
  }

  private async recordBgTokenUsage(usage: Usage, modelId: string, durationMs: number): Promise<void> {
    const inTok = usage.totalPromptTokens ?? usage.promptTokens ?? 0;
    const outTok = usage.completionTokens ?? 0;
    if (inTok <= 0 && outTok <= 0) return;
    const dur = Math.max(1, durationMs);
    await recordTokenUsage(
      {
        get: (k) => this.pluginKvGet(TOKEN_LEDGER_NS, k),
        set: (k, v) => this.pluginKvSet(TOKEN_LEDGER_NS, k, v),
        keys: () => this.pluginKvKeys(TOKEN_LEDGER_NS),
      },
      {
        at: Date.now(),
        inputTokens: inTok,
        outputTokens: outTok,
        durationMs: dur,
        tps: outTok > 0 ? (outTok / dur) * 1000 : 0,
        cachedTokens: usage.cacheReadTokens || undefined,
        cacheCreationTokens: usage.cacheWriteTokens,
        model: modelId,
      },
    ).catch(() => undefined);
  }

  assembleMemoryTextFor(consumer: MemoryConsumer, promptHint?: string, scope?: string): string {
    const res = assembleForConsumer(consumer, this.state.memorySnapshot.items, this.state.memorySnapshot.metas, {
      config: this.state.settings.memory,
      scope: scope || (consumer === 'pet' ? this.activeMemoryScope() : GLOBAL_MEMORY_SCOPE),
      promptHint,
      mode: this.state.settings.promptMode,
    });
    if (res.recalledIds.length > 0) {
      void this.memoryStore.touchHits(res.recalledIds, this.state.settings.memory.episodeTtlDays).catch(() => undefined);
    }
    return [res.staticText, res.dynamicText].filter(Boolean).join('\n\n');
  }

  private async searchPersonalHubHints(query: string): Promise<Array<{ kind: 'todo' | 'note'; title: string; body?: string }>> {
    const low = query.trim().toLowerCase();
    if (!low) return [];
    const out: Array<{ kind: 'todo' | 'note'; title: string; body?: string }> = [];
    const [todosRaw, notesRaw] = await Promise.all([
      this.pluginKvGet('personal-hub', 'todos').catch(() => undefined),
      this.pluginKvGet('personal-hub', 'notes').catch(() => undefined),
    ]);
    if (Array.isArray(todosRaw)) {
      for (const t of todosRaw as Array<{ title?: string; text?: string; done?: boolean }>) {
        if (!t || t.done) continue;
        const title = String(t.title ?? t.text ?? '').trim();
        if (title && title.toLowerCase().includes(low)) out.push({ kind: 'todo', title });
      }
    }
    if (Array.isArray(notesRaw)) {
      for (const n of notesRaw as Array<{ title?: string; content?: string; body?: string }>) {
        if (!n) continue;
        const title = String(n.title ?? '').trim();
        const body = String(n.content ?? n.body ?? '').trim();
        if (`${title} ${body}`.toLowerCase().includes(low)) {
          out.push({ kind: 'note', title: title || body.slice(0, 24), body });
        }
      }
    }
    return out.slice(0, 6);
  }

  previewMemoryInjection(promptHint: string, scope = GLOBAL_MEMORY_SCOPE): AssembledMemory {
    return assembleMemory(this.state.memorySnapshot.items, this.state.memorySnapshot.metas, {
      scope,
      inheritGlobalRules: scope !== GLOBAL_MEMORY_SCOPE,
      promptHint,
      mode: this.state.settings.promptMode,
      maxChars: this.state.settings.promptMode === 'compact' ? this.state.settings.runtime.compactMemoryChars : undefined,
      config: this.state.settings.memory,
    });
  }

  async addMemoryItem(input: SaveMemoryInput): Promise<SaveMemoryResult> {
    const res = await this.memoryStore.saveItem({
      ttlDays: this.state.settings.memory.episodeTtlDays,
      ...input,
    });
    if (res.ok && res.item) {
      void this.memoryDreamer?.maybeCompile(res.item.scope, false);
    }
    return res;
  }

  async updateMemoryItem(
    id: string,
    patch: Partial<Pick<MemoryItem, 'text' | 'kind' | 'pinned' | 'status' | 'reason' | 'expiresAt'>>,
  ): Promise<MemoryItem | null> {
    return this.memoryStore.updateItem(id, patch);
  }

  async forgetMemoryItem(id: string, hardDelete = true): Promise<boolean> {
    return this.memoryStore.forgetItem(id, hardDelete);
  }

  async restoreMemoryItem(id: string): Promise<MemoryItem | null> {
    return this.memoryStore.restoreItem(id);
  }

  async approveMemoryItem(id: string): Promise<MemoryItem | null> {
    const it = await this.memoryStore.approvePending(id);
    if (it) void this.memoryDreamer?.maybeCompile(it.scope, false);
    return it;
  }

  async rejectMemoryItem(id: string): Promise<boolean> {
    return this.memoryStore.rejectPending(id);
  }

  async resolveMemoryConflict(scope: string, conflictId: string, decision: 'keepA' | 'keepB' | 'dismiss'): Promise<boolean> {
    const ok = await this.memoryStore.resolveConflict(scope, conflictId, decision);
    if (ok && decision !== 'dismiss') void this.memoryDreamer?.maybeCompile(scope, false);
    return ok;
  }

  async undoMemoryHistory(scope: string, historyId: string): Promise<boolean> {
    const ok = await this.memoryStore.undoHistoryEntry(scope, historyId);
    if (ok) this.toast('已撤销该次记忆变更', 'info');
    return ok;
  }

  async compileMemoryNow(scope = GLOBAL_MEMORY_SCOPE): Promise<{ ok: boolean; detail: string }> {
    if (!this.memoryDreamer) return { ok: false, detail: '记忆引擎未就绪' };
    const out = await this.memoryDreamer.maybeCompile(scope, true);
    if (out.error) {
      this.toast(`汇编失败：${out.error}`, 'error');
      return { ok: false, detail: out.error };
    }
    if (!out.ran) {
      const msg = out.skippedReason === 'empty' ? '当前作用域暂无可汇编记忆' : `未执行：${out.skippedReason || '未知原因'}`;
      this.toast(msg, 'info');
      return { ok: false, detail: msg };
    }
    this.toast(`画像总览已更新（${out.chars ?? 0} 字）`, 'info');
    return { ok: true, detail: `已更新 ${out.chars ?? 0} 字` };
  }

  async saveManualMemorySummary(scope: string, summary: string): Promise<void> {
    const meta = this.memoryStore.getMeta(scope);
    await this.memoryStore.saveSummary(scope, summary, meta.summaryBasedOn || Date.now());
    this.toast('已保存画像总览', 'info');
  }

  async clearMemoryScope(scope?: string): Promise<number> {
    const n = await this.memoryStore.clearScope(scope);
    this.toast(`已清空 ${n} 条记忆`, 'info');
    return n;
  }

  listMemoryScopes(): string[] {
    return this.memoryStore.listScopes();
  }

  loadMemory(): string[] {
    try {
      const v = JSON.parse(this.kv.get(MEMORY_KEY) ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
    } catch {
      return [];
    }
  }

  /** 兼容旧版 string[] 全量覆盖写入，同步落入结构化 MemoryStore */
  saveMemory(items: string[]): void {
    const clean = items.map((x) => x.trim()).filter(Boolean);
    this.kv.set(MEMORY_KEY, JSON.stringify(clean));
    this.store.set({ memory: clean });
    void (async () => {
      const snap = this.memoryStore.getSnapshot();
      const wanted = new Set(clean);
      for (const cur of snap.items) {
        if (cur.scope === GLOBAL_MEMORY_SCOPE && cur.status === 'active' && cur.kind !== 'secret' && !wanted.has(cur.text)) {
          await this.memoryStore.forgetItem(cur.id, true);
        }
      }
      for (const t of clean) {
        const exists = this.memoryStore.getSnapshot().items.some(
          (cur) => cur.scope === GLOBAL_MEMORY_SCOPE && cur.status === 'active' && cur.text === t,
        );
        if (!exists) {
          await this.memoryStore.saveItem({ text: t, scope: GLOBAL_MEMORY_SCOPE, kind: 'fact', source: 'user' });
        }
      }
    })().catch(() => undefined);
  }

  // ------------------------------------------------------------ 原生事件

  private startEventPolling(): void {
    const loop = (): void => {
      void this.pollEvents();
      const fastVoice = this._voicePlayer?.isActive();
      const interval = fastVoice ? 450 : this.state.settings.timeouts.eventPollMs;
      this.pollTimer = window.setTimeout(loop, interval);
    };
    loop();
    const onVisible = (): void => {
      if (document.visibilityState === 'hidden') {
        if (this.pendingPetDrivesChars) {
          this.flushPendingPetDrives();
        }
        if (this.autoBackupDirty && !this.state.storageAnomaly) {
          void this.runAutoBackupNow('background', { force: false });
        }
        const pending = this.findPendingInteractive(this.activeCrossAppSessionId ?? this.overlayChatSessionId ?? this.state.sessionId);
        if (pending && this.state.crossAppTask?.mode !== 'interactive') {
          this.pushInteractiveToOverlay(pending.sessionId, pending.payload, false);
          return;
        }
        // 默认仅在跨 App 操机、手动悬浮球对话、或用户显式开启 bgAutoOverlay 时，切后台才自动弹出悬浮球
        const runningSid =
          this.activeCrossAppSessionId ??
          this.overlayChatSessionId ??
          (this.state.phonePrefs.bgAutoOverlay
            ? (this.state.sessionId && this.aborts.has(this.state.sessionId) ? this.state.sessionId : this.aborts.keys().next().value ?? null)
            : null);
        if (runningSid && this.aborts.has(runningSid) && this.overlayDismissedSessionId !== runningSid) {
          this.pushRunningTurnToOverlay(runningSid);
        }
        return;
      }
      if (document.visibilityState !== 'visible') return;
      void this.pollEvents(true);
      void this.checkProactiveCatchUp();
      if (Date.now() - this.capsRefreshedAt > 10_000) void this.refreshCaps();
    };
    const onHostWake = (): void => {
      // 切后台运行跨应用任务时，原生浮窗/通知栏按钮通过 polaris:host 即时唤醒拉取事件，绝不能受 visibilityState 拦截
      void this.pollEvents(true);
    };
    const onWebNavigate = (ev: Event): void => {
      const route = (ev as CustomEvent<{ route?: string }>).detail?.route;
      if (route) this.handleNavigateRoute(route);
    };
    // 原生主线程帧间隔探针（MainActivity 的 Choreographer）上报的忙帧：只含类别与毫秒数
    const onNativeDiag = (ev: Event): void => {
      const d = (ev as CustomEvent<{ category?: string; ms?: number }>).detail;
      if (d && typeof d.ms === 'number') diag.record('native.frame', { ms: d.ms, phase: 'jank' });
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('polaris:host', onHostWake);
    window.addEventListener('polaris:navigate', onWebNavigate);
    window.addEventListener('polaris:diag', onNativeDiag);
  }

  /**
   * 关于页诊断开关（第 0 批 0B）：开 = 打开 Web 侧时间线 + 原生主线程帧探针；
   * 关 = 全部停用。诊断只进内存，落盘/上传一概没有。
   */
  async setDiagnostics(on: boolean): Promise<void> {
    diag.setEnabled(on);
    try {
      if (on && this.bridge && this.supports('diag.on')) {
        await this.bridge.native('diag.on');
      } else if (!on && this.bridge && (this.supports('diag.off') || this.supports('diag.on'))) {
        await this.bridge.native('diag.off');
      }
    } catch {
      // 原生探针开关失败不影响 Web 侧时间线；下次打开时会再同步
    }
  }

  /** 关于页诊断时间线预览：脱敏条目（仅类别/耗时/大小/枚举/单调时间） */
  diagnosticsTimeline(): readonly import('../core/diagnostics.ts').DiagEntry[] {
    return diag.getTimeline();
  }

  private eventCursor(): EventCursor {
    try {
      const v = JSON.parse(this.kv.get(EVENT_KEY) ?? 'null') as Partial<EventCursor> | null;
      if (v && typeof v.epoch === 'string' && typeof v.id === 'number' && Number.isFinite(v.id)) return { epoch: v.epoch, id: v.id };
    } catch {
      /* ignore */
    }
    return { epoch: '', id: 0 };
  }

  async pollEvents(force = false): Promise<void> {
    if (!this.bridge) return;
    const activeBg =
      this.aborts.size > 0 ||
      this.novelTimers.size > 0 ||
      Boolean(this._voicePlayer?.isActive()) ||
      Object.values(this.state.novelBySession).some((n) => n.running) ||
      Boolean(this.activeCrossAppSessionId) ||
      Boolean(this.overlayChatSessionId) ||
      this.state.chatroomProactiveRunning;
    if (!force && typeof document !== 'undefined' && document.visibilityState !== 'visible' && !activeBg) return;
    const last = this.eventCursor();
    const evs = await this.bridge.events(last).catch(() => [] as HostEvent[]);
    let newest = last;
    for (const e of evs) {
      const epoch = e.epoch ?? last.epoch;
      if (epoch === last.epoch && e.id <= last.id) continue;
      this.handleEvent(e);
      newest = { epoch, id: e.id };
    }
    if (newest !== last) this.kv.set(EVENT_KEY, JSON.stringify(newest));
  }

  stopPolling(): void {
    if (typeof window !== 'undefined') {
      window.clearTimeout(this.pollTimer);
      window.clearTimeout(this.toastTimer);
      window.clearTimeout(this.reconnectTimer);
      window.clearTimeout(this.proactiveTimer);
      if (this.galleryTimer !== undefined) window.clearInterval(this.galleryTimer);
    } else {
      clearTimeout(this.proactiveTimer);
    }
    for (const t of this.flushTimers.values()) window.clearTimeout(t);
    this.flushTimers.clear();
    for (const t of this.novelTimers.values()) window.clearTimeout(t);
    this.novelTimers.clear();
    for (const t of this.reflectTimers.values()) clearTimeout(t);
    this.reflectTimers.clear();
  }

  private handleEvent(e: HostEvent): void {
    if (e.type === 'share') {
      const d = (e.data ?? {}) as SharePayload;
      if (d.mode === 'translate' && d.text?.trim()) {
        this.openQuickTranslate(d.text.trim(), { source: 'share' });
        return;
      }
      if (d.text?.trim() || d.files?.length) {
        this.kv.set(INBOX_KEY, JSON.stringify({ epoch: e.epoch ?? this.state.device?.epoch ?? '', payload: d }));
        this.store.set({ inbox: d, page: 'chat', drawerOpen: false });
      }
    } else if (e.type === 'computer-pair') {
      const d = (e.data ?? {}) as { host?: string; token?: string; code?: string; type?: string };
      if (d.host && d.code && this.bridge) {
        const bridge = this.bridge;
        const baseUrl = /^https?:\/\//i.test(d.host) ? d.host : `http://${d.host}`;
        void pairWithCode(baseUrl, d.code, (req) => bridge.relay(req))
          .then((res) => {
            const cur = this.state.settings.computer;
            const hostId = res.deviceId || `host-${Date.now().toString(36)}`;
            const profile = {
              id: hostId,
              name: res.info?.name || baseUrl,
              hostType: res.hostType,
              baseUrl,
              token: res.token,
              apiBase: res.apiBase,
              askFirst: cur.askFirst,
              workspaces: {},
              defaultWorkspace: '',
              allowPhoneLink: false,
            };
            const hosts = [...(cur.hosts ?? []).filter((h) => h.baseUrl !== baseUrl), profile];
            this.updateSettings({
              computer: {
                ...cur,
                baseUrl,
                token: res.token,
                hostType: res.hostType,
                apiBase: res.apiBase,
                name: profile.name,
                hosts,
                activeHostId: hostId,
              },
            });
            this.toast(`配对成功：${profile.name}`, 'info');
            // 探测所有权在 updateSettings：computerConnectionChanged 命中即已触发 refreshCaps，
            // 这里不再叠加第二轮，避免一次配对把全部能力的 status() 各扫两遍
          })
          .catch((err) => {
            this.toast(`配对失败：${err instanceof Error ? err.message : String(err)}`, 'error');
          });
      } else if (d.host && d.token) {
        const baseUrl = /^https?:\/\//i.test(d.host) ? d.host : `http://${d.host}`;
        const cur = this.state.settings.computer;
        const hostId = `host-${Date.now().toString(36)}`;
        const profile = {
          id: hostId,
          name: cur.name || baseUrl,
          hostType: 'companion' as const,
          baseUrl,
          token: d.token,
          apiBase: '/api',
          askFirst: cur.askFirst,
          workspaces: cur.workspaces,
          defaultWorkspace: cur.defaultWorkspace,
          allowPhoneLink: false,
        };
        const hosts = [...(cur.hosts ?? []).filter((h) => h.baseUrl !== baseUrl), profile];
        this.updateSettings({
          computer: { ...cur, baseUrl, token: d.token, hosts, activeHostId: hostId },
        });
        this.toast('已从链接填入电脑地址和令牌，点「测试连接」确认', 'info');
        // 同上：updateSettings 对连接变更的 refreshCaps 是唯一刷新方
      }
    } else if (e.type === 'notice') {
      const d = (e.data ?? {}) as { text?: string };
      if (d.text?.trim()) this.store.set({ warning: d.text.trim() });
    } else if (e.type === 'notification') {
      const item = (e.data ?? {}) as RawNotificationItem;
      if (item && (item.title || item.text)) {
        this.store.set((s) => ({
          recentNotifications: [item, ...s.recentNotifications.filter((x) => x.id !== item.id)].slice(0, 60),
        }));
        const intel = parseNotificationIntel(item);
        this.emitPetEvent({ kind: 'phone.notification', at: Date.now(), detail: `${item.title || ''} ${item.text || ''}`.trim() });
        if (intel.payment && this.state.phonePrefs.autoLedgerFromNotif) {
          void this.recordNotifPaymentToLedger(item).catch(() => {});
        }
      }
    } else if (e.type === 'nfc') {
      const tag = (e.data ?? {}) as { uid?: string; text?: string; at?: number };
      if (tag?.uid) {
        const cleanTag = { uid: String(tag.uid), text: String(tag.text ?? ''), at: Number(tag.at) || Date.now() };
        this.store.set({ lastNfcTag: cleanTag });
        void this.handleNfcTagTrigger(cleanTag);
      }
    } else if (e.type === 'overlay-tap') {
      this.toast('Polaris 已从悬浮球唤醒', 'info');
    } else if (e.type === 'overlay-action') {
      const d = (e.data ?? {}) as {
        action?: string;
        text?: string;
        callId?: string;
        answer?: Record<string, unknown>;
      };
      const act = String(d.action ?? '');
      const targetSid =
        this.activeCrossAppSessionId ??
        this.overlayChatSessionId ??
        this.approvalQueues.keys().next().value ??
        this.aborts.keys().next().value ??
        this.state.sessionId;
      if (act === 'pause') {
        this.pauseCrossApp();
      } else if (act === 'switch_away') {
        this.pauseCrossApp('已暂离去干别的，看完点「交回 AI 继续」自动切回续跑。');
      } else if (act === 'resume') {
        this.resumeCrossApp();
      } else if (act === 'new_chat') {
        this.startOverlayParallelChat();
      } else if (act === 'stop') {
        this.stop(targetSid ?? null);
      } else if (act === 'send') {
        void this.handleOverlaySend(String(d.text ?? ''));
      } else if (act === 'sync') {
        this.pushOverlaySnapshot();
      } else if (act === 'approve') {
        this.respondApproval(true, false, targetSid);
      } else if (act === 'approve_all') {
        this.respondApproval(true, true, targetSid);
      } else if (act === 'deny') {
        this.respondApproval(false, false, targetSid);
      } else if (act === 'interactive_submit') {
        const callId = String(d.callId ?? '').trim() || this.findPendingInteractive(targetSid)?.payload.callId || '';
        const ans = d.answer && typeof d.answer === 'object' ? d.answer : { __skipped: true };
        if (callId) this.respondInteractive(callId, ans);
      } else if (act === 'return_app') {
        const cur = this.state.crossAppTask;
        if (cur && (cur.mode === 'done' || cur.mode === 'error')) {
          this.syncCrossAppOverlay(null);
        }
      } else if (act === 'dismiss') {
        if (targetSid) this.overlayDismissedSessionId = targetSid;
        this.syncCrossAppOverlay(null);
      }
    } else if (e.type === 'a11y-user-away') {
      const d = (e.data ?? {}) as { currentPkg?: string; expectedPkg?: string };
      if (this.activeCrossAppSessionId && !this.crossAppPaused && this.aborts.has(this.activeCrossAppSessionId)) {
        if (d.expectedPkg) this.crossAppTargetPkg = d.expectedPkg;
        const curPkg = d.currentPkg ? `（当前在 ${d.currentPkg}）` : '';
        this.pauseCrossApp(`检测到你切到其他应用${curPkg}，已自动暂停让路；看完点「交回 AI 继续」切回续跑。`);
      }
    } else if (e.type === 'speech-partial') {
      const d = (e.data ?? {}) as { text?: string };
      if (typeof d.text === 'string') {
        this.store.set({ speechPartial: d.text });
      }
    } else if (e.type === 'browser-layout') {
      const d = (e.data ?? {}) as { mode?: string; reserveTopDp?: number; url?: string; workspace?: boolean; navSeq?: number };
      const reserve = Number.isFinite(Number(d.reserveTopDp)) ? Math.max(0, Math.round(Number(d.reserveTopDp))) : 0;
      // 2D 导航状态用「目标标签 + 导航序号」过滤迟到回调：旧导航的地址回报不得改写当前地址。
      const navSeq = Number.isFinite(Number(d.navSeq)) ? Number(d.navSeq) : undefined;
      let applyUrl = '';
      if (navSeq !== undefined) {
        if (navSeq > this.browserLayoutNavSeq) {
          this.browserLayoutNavSeq = navSeq;
          applyUrl = d.url || '';
        }
      } else if (d.url) {
        applyUrl = d.url;
      }
      const nextUrl = this.state.webBrowser.workspace && d.workspace && applyUrl && /^https?:\/\//i.test(applyUrl) ? applyUrl : '';
      this.store.set((s) => ({
        webBrowser: {
          ...s.webBrowser, nativeReserveTopDp: reserve,
          ...(nextUrl ? { url: nextUrl } : {}),
        },
      }));
    } else if (e.type === 'browser-translate') {
      const d = (e.data ?? {}) as {
        kind?: string;
        text?: string;
        mode?: string;
        blocks?: BatchTranslateItem[];
      };
      if (d.kind === 'selection' && d.text?.trim()) {
        this.openQuickTranslate(d.text.trim(), { source: 'browser' });
      } else if (d.kind === 'mode' && (d.mode === 'bilingual' || d.mode === 'replace')) {
        const cur = this.state.settings.translate;
        if (cur.pageMode !== d.mode) {
          this.updateSettings({ translate: { ...cur, pageMode: d.mode } });
        }
      } else if (d.kind === 'page' && Array.isArray(d.blocks)) {
        void this.translateBrowserPageBlocks(d.blocks, {
          mode: d.mode === 'replace' ? 'replace' : this.state.settings.translate.pageMode,
        });
      }
    } else if (e.type === 'browser-bookmark') {
      // 原生 moreBar「收藏」chip 的唯一信令：无 payload，直接收藏 store 里当前页面
      void this.bookmarkBrowserPage().catch((err) => this.toast(`收藏失败：${this.errorText(err)}`, 'error'));
    } else if (e.type === 'screen-record') {
      const d = (e.data ?? {}) as Partial<RecorderLiveState> & { event?: string; item?: RecordingItem };
      this.store.set((s) => ({
        recorderState: {
          ...s.recorderState,
          status: d.status ?? s.recorderState.status,
          recordingId: d.recordingId,
          startedAt: d.startedAt,
          elapsedMs: typeof d.elapsedMs === 'number' ? d.elapsedMs : s.recorderState.elapsedMs,
          countdownLeft: d.countdownLeft,
          width: d.width ?? s.recorderState.width,
          height: d.height ?? s.recorderState.height,
          fps: d.fps ?? s.recorderState.fps,
          audioMode: d.audioMode ?? s.recorderState.audioMode,
          stepCount: d.stepCount ?? s.recorderState.stepCount,
          showcaseActive: typeof d.showcaseActive === 'boolean' ? d.showcaseActive : s.recorderState.showcaseActive,
          lastError: d.lastError ?? (d.event === 'error' ? s.recorderState.lastError : ''),
        },
        ...(d.item
          ? {
              recordings: [d.item, ...s.recordings.filter((x) => x.id !== d.item!.id)],
            }
          : {}),
      }));
      if (d.event === 'finished' && d.item) {
        this.toast(`录屏已保存（${d.item.savedToGallery ? '已同步相册 Movies/Polaris' : '已存演播作品库'}）`, 'info');
      } else if (d.event === 'error' && d.lastError) {
        this.toast(d.lastError, 'error');
      }
    } else if (e.type === 'proactive-tick') {
      const d = (e.data ?? {}) as { startedKeepAlive?: boolean };
      void this.triggerProactivePulse({ force: false, trigger: 'alarm' }).finally(() => {
        if (d.startedKeepAlive && !this.state.phonePrefs.bgKeepAlive && this.aborts.size === 0 && this.supports('bg.keepalive')) {
          void this.bridge?.native('bg.keepalive', { on: false }).catch(() => {});
        }
      });
    } else if (e.type === 'chatroom-quick-reply') {
      const d = (e.data ?? {}) as { roomId?: string; text?: string };
      if (d.roomId && d.text?.trim()) {
        void this.sendChatRoomMessage(d.text.trim(), d.roomId);
      }
    } else if (e.type === 'navigate') {
      const d = (e.data ?? {}) as { route?: string };
      if (d.route) this.handleNavigateRoute(d.route);
    } else if (
      e.type === 'tts-start' ||
      e.type === 'tts-done' ||
      e.type === 'tts-error' ||
      e.type === 'tts-range' ||
      e.type === 'audio-done' ||
      e.type === 'audio-error' ||
      e.type === 'audio-noisy' ||
      e.type === 'media-control'
    ) {
      this._voicePlayer?.handleNativeEvent(e.type, (e.data ?? {}) as Record<string, unknown>);
    } else if (e.type === 'app-update') {
      const d = (e.data ?? {}) as { stage?: string; percent?: number };
      const percent = Math.max(0, Math.min(100, Math.round(Number(d.percent) || 0)));
      if (d.stage === 'downloading') {
        this.store.set((s) => ({
          appUpdate: { ...s.appUpdate, status: 'downloading', percent, message: `正在下载更新 ${percent}%` },
        }));
      } else if (d.stage === 'installing') {
        this.store.set((s) => ({ appUpdate: { ...s.appUpdate, status: 'installing', percent: 100, message: '已交给系统安装器，请确认安装' } }));
      }
    }
  }

  dismissInbox(): void {
    this.kv.remove(INBOX_KEY);
    this.store.set({ inbox: null });
  }

  private pendingInbox(): SharePayload | null {
    try {
      const saved = JSON.parse(this.kv.get(INBOX_KEY) ?? 'null') as { epoch?: string; payload?: SharePayload } | null;
      const payload = saved?.payload;
      if (!payload || typeof payload !== 'object') return null;
      const text = typeof payload.text === 'string' ? payload.text : '';
      const files = Array.isArray(payload.files) ? payload.files : [];
      if (saved.epoch && saved.epoch === this.state.device?.epoch) return { ...(text ? { text } : {}), ...(files.length ? { files } : {}) };
      return text.trim() ? { text } : null;
    } catch {
      return null;
    }
  }

  clearWarning(): void {
    this.store.set({ warning: null });
  }

  async acceptInbox(): Promise<void> {
    const draftId = this.state.sessionId ?? this.state.newDraftId;
    const draft = composerDrafts.get(draftId);
    const inbox = this.state.inbox;
    if (!inbox) return;
    this.kv.remove(INBOX_KEY);
    const attaches: Attach[] = [];
    const errors: string[] = [];
    for (const f of inbox.files ?? []) {
      try {
        const res = await fetch(f.url);
        const blob = await res.blob();
        const { attaches: got, errors: errs } = await filesToAttach([new File([blob], f.name, { type: f.mime })], this.state.settings.attachments);
        attaches.push(...got);
        errors.push(...errs);
      } catch {
        errors.push(`「${f.name}」读取失败`);
      }
    }
    if (errors.length) this.toast(errors.join('；'), 'error');
    draft.add(attaches, inbox.text ?? '');
    if (this.state.inbox === inbox) this.store.set({ inbox: null });
  }

  async askInbox(): Promise<void> {
    const target = this.state.sessionId ?? this.state.newDraftId;
    const draft = composerDrafts.get(target);
    const inbox = this.state.inbox;
    if (!inbox) return;
    this.kv.remove(INBOX_KEY);
    const attaches: Attach[] = [];
    for (const f of inbox.files ?? []) {
      try {
        const res = await fetch(f.url);
        const blob = await res.blob();
        const { attaches: got } = await filesToAttach([new File([blob], f.name, { type: f.mime })], this.state.settings.attachments);
        attaches.push(...got);
      } catch {
        this.toast(`「${f.name}」读取失败`, 'error');
      }
    }
    this.store.set({ inbox: null });
    const content = attachmentsToContent(inbox.text?.trim() || '这是什么？帮我看看', attaches);
    if (target !== (this.state.sessionId ?? this.state.newDraftId) || !await this.send(content)) draft.add(attaches, inbox.text ?? '');
  }

  ackIncoming(): void {
    this.store.set({ incoming: null });
  }

  // ------------------------------------------------------------ 数据导入导出

  async exportData(includeKeys: boolean): Promise<string> {
    if (!this.repo) throw new Error('未就绪');
    const docs: SessionDoc[] = [];
    for (const s of await this.repo.list()) {
      const d = await this.repo.get(s.id);
      if (d) docs.push(d);
    }
    const providers = this.state.settings.providers.map((p) => ({
      ...p,
      apiKey: includeKeys ? p.apiKey : '',
      apiKeys: getProviderKeys(p).map((k) => ({ ...k, key: includeKeys ? k.key : '' })),
      models: [...p.models],
      modelConfigs: getProviderModels(p),
    }));
    const computer = includeKeys ? this.state.settings.computer : { ...this.state.settings.computer, token: '' };
    const pluginSecrets = includeKeys ? { ...this.state.settings.pluginSecrets } : {};
    const galleryDock = includeKeys
      ? { ...this.state.settings.galleryDock }
      : { ...this.state.settings.galleryDock, imageApiKey: '', token: '' };
    const map = includeKeys ? { ...this.state.settings.map } : { ...this.state.settings.map, amapWebKey: '' };
    const stt = includeKeys ? { ...this.state.settings.stt } : { ...this.state.settings.stt, apiKey: '' };
    const tts = this.state.settings.tts
      ? includeKeys
        ? { ...this.state.settings.tts, providers: (this.state.settings.tts.providers ?? []).map((p) => ({ ...p })) }
        : { ...this.state.settings.tts, providers: (this.state.settings.tts.providers ?? []).map((p) => ({ ...p, apiKey: '' })) }
      : undefined;
    const vision = includeKeys ? { ...this.state.settings.vision } : { ...this.state.settings.vision, apiKey: '' };
    const webSearch = includeKeys ? { ...this.state.settings.webSearch } : { ...this.state.settings.webSearch, apiKey: '' };
    const plugins = this.loadPlugins();
    const artifacts = await this.listArtifacts();
    // 导出内置插件 KV 数据（记账账单/台账/翻译历史/开场建议/个人空间/互动带学/手机中枢/桌宠/聊天室，敏感密钥脱敏）
    const builtinKvNamespaces = BUILTIN_BACKUP_KV_NAMESPACES;
    const pluginKv: Record<string, Record<string, unknown>> = {};
    for (const ns of builtinKvNamespaces) {
      const keys = await this.pluginKvKeys(ns).catch(() => [] as string[]);
      if (!keys.length) continue;
      const bucket: Record<string, unknown> = {};
      for (const k of keys) {
        const val = await this.pluginKvGet(ns, k).catch(() => undefined);
        if (val === undefined) continue;
        if (!includeKeys && (k === 'baiduConfig' || k === 'supabaseConfig') && val && typeof val === 'object') {
          const obj = { ...(val as Record<string, unknown>) };
          if ('secretKey' in obj) obj.secretKey = '';
          if ('anonKey' in obj) obj.anonKey = '';
          if ('encPassword' in obj) obj.encPassword = '';
          bucket[k] = obj;
        } else {
          bucket[k] = val;
        }
      }
      if (Object.keys(bucket).length) pluginKv[ns] = bucket;
    }
    // 导出桌宠专属持久化图片资产（pet-assets），确保导出再导入后自建桌宠与动作包零裂图
    const petAssets: Record<string, { mime: string; data: string }> = {};
    const petAssetKeys = await this.pluginKvKeys(PET_ASSETS_NS).catch(() => [] as string[]);
    for (const k of petAssetKeys) {
      const val = await this.pluginKvGet(PET_ASSETS_NS, k).catch(() => undefined);
      if (val && typeof val === 'object' && typeof (val as { data?: unknown }).data === 'string') {
        const rec = val as { mime?: string; data: string };
        petAssets[k] = { mime: rec.mime || 'image/png', data: rec.data };
      }
    }
    return JSON.stringify(
      {
        app: 'polaris-phone',
        version: 2,
        exportedAt: new Date().toISOString(),
        settings: { ...this.state.settings, providers, computer, pluginSecrets, galleryDock, map, stt, tts, vision, webSearch },
        memory: this.state.memory,
        memoryV2: this.memoryStore.exportPayload(),
        plugins,
        artifacts,
        pluginKv,
        ...(Object.keys(petAssets).length ? { petAssets } : {}),
        sessions: docs,
      },
      null,
      1,
    );
  }

  async exportSessionMarkdown(id: string): Promise<string> {
    if (!this.repo) throw new Error('未就绪');
    const doc = await this.repo.get(id);
    if (!doc) throw new Error('会话不存在');
    return sessionToMarkdown(doc);
  }

  async importData(json: string, opts: { preserveExistingSettings?: boolean } = {}): Promise<number> {
    if (!this.repo) throw new Error('未就绪');
    const data = JSON.parse(json) as {
      sessions?: SessionDoc[];
      settings?: Partial<Settings>;
      memory?: string[];
      memoryV2?: Partial<MemoryExportPayload>;
      plugins?: unknown[];
      artifacts?: ArtifactDoc[];
      pluginKv?: Record<string, Record<string, unknown>>;
      petAssets?: Record<string, { mime?: string; data?: string }>;
    };
    if (!Array.isArray(data.sessions)) throw new Error('这不是 Polaris Phone 的备份文件');
    let n = 0;
    for (const s of data.sessions) {
      if (!s || typeof s.id !== 'string' || !Array.isArray(s.messages)) continue;
      const doc: SessionDoc = {
        id: s.id,
        title: String(s.title || '导入的会话'),
        createdAt: Number(s.createdAt) || Date.now(),
        updatedAt: Number(s.updatedAt) || Date.now(),
        messages: s.messages,
        ...(s.providerId ? { providerId: s.providerId } : {}),
        ...(s.modelRef ? { modelRef: s.modelRef } : {}),
        ...(s.pinned ? { pinned: true } : {}),
        ...(s.compact ? { compact: s.compact } : {}),
        ...(s.ctxPolicy ? { ctxPolicy: s.ctxPolicy } : {}),
      };
      await this.repo.put(doc);
      n += 1;
    }
    if (data.settings) {
      const cur = this.state.settings;
      const keepCur = opts.preserveExistingSettings && cur.providers.length > 0;
      if (!keepCur) {
        this.updateSettings(normalizeSettings({ ...cur, ...data.settings, computer: cur.computer }), '导入备份');
      }
    }
    if (Array.isArray(data.plugins)) {
      for (const p of data.plugins) this.installPlugin(p);
    }
    if (Array.isArray(data.artifacts)) {
      for (const a of data.artifacts) {
        if (a && typeof a.title === 'string' && typeof a.html === 'string') {
          await this.saveArtifact({ id: a.id, title: a.title, html: a.html, pinned: a.pinned });
        }
      }
    }
    if (data.pluginKv && typeof data.pluginKv === 'object') {
      for (const [ns, entries] of Object.entries(data.pluginKv)) {
        if (!entries || typeof entries !== 'object') continue;
        for (const [k, v] of Object.entries(entries)) {
          await this.pluginKvSet(ns, k, v).catch(() => undefined);
        }
      }
    }
    if (data.petAssets && typeof data.petAssets === 'object') {
      for (const [rel, item] of Object.entries(data.petAssets)) {
        if (!item || typeof item.data !== 'string' || !item.data) continue;
        try {
          const cleanRel = normalizePetAssetRel(rel);
          await this.pluginKvSet(PET_ASSETS_NS, cleanRel, { mime: item.mime || 'image/png', data: item.data, at: Date.now() });
          this.mirrorPetAssetToNative(cleanRel, item.mime || 'image/png', item.data);
        } catch {
          /* ignore invalid key */
        }
      }
    }
    if (data.memoryV2 && typeof data.memoryV2 === 'object') {
      await this.memoryStore.mergeImportPayload(data.memoryV2).catch(() => undefined);
    } else if (Array.isArray(data.memory)) {
      await this.memoryStore.mergeImportPayload(data.memory.filter((x): x is string => typeof x === 'string')).catch(() => undefined);
    }
    await this.loadPetState().catch(() => undefined);
    this.explicitSessionsCleared = false;
    await this.syncList();
    if (!this.state.storageAnomaly) {
      updateDataSentinel(this.kv, {
        sessionsCount: this.state.sessions.length,
        hasCustomPet: hasCustomizedPetBundle(this.state.petBundle),
        petEnabled: Boolean(this.state.petBundle?.prefs.enabled),
        memoriesCount: this.state.memorySnapshot.items.length,
      });
    }
    return n;
  }

  async clearAllSessions(): Promise<void> {
    if (!this.repo) return;
    if (this.clearing) return;
    this.clearing = true;
    this.generation++;
    this.selectSeq++;
    this.stopAll();
    for (const timer of this.reflectTimers.values()) clearTimeout(timer);
    this.reflectTimers.clear();
    for (const id of Object.keys(this.state.novelBySession)) this.stopNovel(id);
    try {
      await Promise.all([...this.sessionWriteChains.values()]);
      await this.repo.clear();
      composerDrafts.clear();
      this.explicitSessionsCleared = true;
      markSessionsExplicitlyCleared(this.kv);
      this.store.set({ queuedBySession: {}, queuedTexts: [], ctxBySession: {}, messagesBySession: {},
        turns: {}, turnActivity: {}, incoming: null, draftModelRef: null, newDraftId: newId('draft') });
      await this.selectSession(null);
      await this.syncList();
    } finally { this.clearing = false; }
  }

  // ------------------------------------------------------------ 存储健康与本机自动安全快照

  async refreshStorageHealth(): Promise<StorageHealthInfo | null> {
    if (typeof navigator === 'undefined' || !navigator.storage) return null;
    try {
      const [persisted, est] = await Promise.all([
        typeof navigator.storage.persisted === 'function' ? navigator.storage.persisted().catch(() => null) : Promise.resolve(null),
        typeof navigator.storage.estimate === 'function' ? navigator.storage.estimate().catch(() => null) : Promise.resolve(null),
      ]);
      const usageBytes = typeof est?.usage === 'number' && Number.isFinite(est.usage) ? est.usage : null;
      const quotaBytes = typeof est?.quota === 'number' && Number.isFinite(est.quota) && est.quota > 0 ? est.quota : null;
      const ratio = usageBytes !== null && quotaBytes !== null ? Math.min(1, usageBytes / quotaBytes) : null;
      const info: StorageHealthInfo = { persisted, usageBytes, quotaBytes, ratio, checkedAt: Date.now() };
      this.store.set({ storageHealth: info });
      return info;
    } catch {
      return null;
    }
  }

  async refreshAutoBackups(): Promise<NativeBackupEntry[]> {
    if (!this.bridge || !this.supports('backup.list')) return [];
    try {
      const res = await this.bridge.native<{ backups?: NativeBackupEntry[] }>('backup.list');
      const list = Array.isArray(res?.backups) ? res.backups : [];
      this.store.set({ autoBackups: list });
      return list;
    } catch (e) {
      console.warn('[polaris-phone] 拉取本机快照列表失败', e);
      return [];
    }
  }

  private scheduleAutoBackup(reason: string, delayMs = 15_000): void {
    if (this.state.storageAnomaly) return;
    if (!this.bridge || !this.supports('backup.save')) return;
    this.autoBackupDirty = true;
    if (this.autoBackupTimer !== undefined) clearTimeout(this.autoBackupTimer);
    const minGapWait = Math.max(0, 60_000 - (Date.now() - this.autoBackupLastAt));
    const wait = Math.max(delayMs, reason === 'pet' ? delayMs : minGapWait);
    this.autoBackupTimer = setTimeout(() => {
      this.autoBackupTimer = undefined;
      // 根因修复：任意窗口处于流式输出期时延后自动备份，避免主线程大对象 JSON 序列化造成秒级假死
      if (this.aborts.size > 0) {
        this.scheduleAutoBackup(reason, 15_000);
        return;
      }
      void this.runAutoBackupNow(reason, { force: false });
    }, wait);
  }

  /** 将核心业务数据（会话 + 桌宠/业务 KV + 结构化记忆 + 应用架 + 配置）原子写入原生私有目录 filesDir/backups/ */
  async runAutoBackupNow(
    reason = 'manual',
    opts: { force?: boolean } = {},
  ): Promise<{ ok: boolean; entry?: NativeBackupEntry; skipped?: string; error?: string }> {
    if (!this.repo || !this.bridge || !this.supports('backup.save')) {
      return { ok: false, error: '当前环境不支持本机自动快照' };
    }
    if (this.autoBackupInFlight) return { ok: false, skipped: '已有备份任务在进行中' };
    if (!opts.force && this.aborts.size > 0) {
      this.scheduleAutoBackup(reason, 15_000);
      return { ok: false, skipped: '对话输出进行中，已自动延后快照备份' };
    }

    const lastSnapSessions = this.state.autoBackups[0]?.sessionsCount ?? 0;
    const gate = shouldAllowAutoBackup({
      hasStorageAnomaly: Boolean(this.state.storageAnomaly),
      currentSessionsCount: this.state.sessions.length,
      currentHasCustomPet: hasCustomizedPetBundle(this.state.petBundle),
      currentMemoriesCount: this.state.memorySnapshot.items.length,
      lastSnapshotSessionsCount: lastSnapSessions,
      explicitSessionsCleared: this.explicitSessionsCleared,
    });
    if (!opts.force && !gate.allow) {
      return { ok: false, skipped: gate.reason };
    }
    if (this.state.storageAnomaly) {
      return { ok: false, skipped: '处于数据异常恢复态，严禁覆盖原快照' };
    }

    this.autoBackupInFlight = true;
    this.store.set({ autoBackupBusy: true });
    const diagTotal = diag.time('backup.total');
    try {
      // 核心快照不重复内联 petAssets（桌宠图片已按单文件增量镜像在 filesDir/backups/pet-assets/），保持快照轻快
      // 若底层仓库支持一次性全量读取（IdbRepo.getAllDocs），避免 list() + 逐条 get() 双倍读库
      const diagRead = diag.time('backup.read');
      const repoWithAll = this.repo as SessionRepo & { getAllDocs?: () => Promise<SessionDoc[]> };
      let docs: SessionDoc[];
      if (typeof repoWithAll.getAllDocs === 'function') {
        docs = await repoWithAll.getAllDocs();
      } else {
        docs = [];
        for (const s of await this.repo.list()) {
          const d = await this.repo.get(s.id);
          if (d) docs.push(d);
        }
      }
      diagRead.stop({ size: docs.length });
      const artifacts = await this.listArtifacts().catch(() => [] as ArtifactDoc[]);
      const builtinKvNamespaces = BUILTIN_BACKUP_KV_NAMESPACES;
      const pluginKv: Record<string, Record<string, unknown>> = {};
      for (const ns of builtinKvNamespaces) {
        const keys = await this.pluginKvKeys(ns).catch(() => [] as string[]);
        if (!keys.length) continue;
        const bucket: Record<string, unknown> = {};
        for (const k of keys) {
          const val = await this.pluginKvGet(ns, k).catch(() => undefined);
          if (val !== undefined) bucket[k] = val;
        }
        if (Object.keys(bucket).length) pluginKv[ns] = bucket;
      }
      const payload = {
        app: 'polaris-phone',
        version: 2,
        exportedAt: new Date().toISOString(),
        settings: this.state.settings,
        memory: this.state.memory,
        memoryV2: this.memoryStore.exportPayload(),
        plugins: this.loadPlugins(),
        artifacts,
        pluginKv,
        sessions: docs,
      };
      const diagSerialize = diag.time('backup.serialize');
      // 第 5 批：重编码移出主线程（Worker 可用时），备份期间 UI 不再被 stringify/克隆卡住
      const guarded = await serializeBackupWithSizeGuardAsync(payload, MAX_AUTO_BACKUP_BYTES);
      diagSerialize.stop({ size: guarded.bytes });
      const diagSave = diag.time('backup.save', docs.length);
      const res = await this.bridge.native<{ entry?: NativeBackupEntry }>('backup.save', {
        json: guarded.json,
        sessionsCount: docs.length,
        petCustomCount: countCustomPetCharacters(this.state.petBundle),
        memoryCount: this.state.memorySnapshot.items.length,
        reason,
      });
      diagSave.stop({ size: res?.entry?.bytes });
      this.autoBackupDirty = false;
      this.autoBackupLastAt = Date.now();
      await this.refreshAutoBackups();
      return { ok: true, entry: res?.entry };
    } catch (e) {
      const msg = this.errorText(e);
      console.warn('[polaris-phone] 自动快照写入失败', e);
      return { ok: false, error: msg };
    } finally {
      diagTotal.stop();
      this.autoBackupInFlight = false;
      this.store.set({ autoBackupBusy: false });
    }
  }

  /** 从原生私有目录快照一键恢复（同时回填 filesDir/backups/pet-assets/ 中缺失的桌宠图片） */
  async restoreFromNativeBackup(id?: string): Promise<{ ok: boolean; sessions?: number; assetsRestored?: number; error?: string }> {
    if (!this.repo || !this.bridge || !this.supports('backup.read')) {
      return { ok: false, error: '当前环境不支持读取本机快照' };
    }
    this.store.set({ autoBackupBusy: true });
    try {
      const res = await this.bridge.native<{ id?: string; json?: string }>('backup.read', id ? { id } : {});
      if (!res?.json) return { ok: false, error: '快照内容为空' };
      // 恢复前清除异常标记，恢复时若 localStorage 已有模型供应商则默认保留当前设置
      this.store.set({ storageAnomaly: null });
      const sessionsCount = await this.importData(res.json, { preserveExistingSettings: true });
      let assetsRestored = 0;
      if (this.supports('backup.asset_list') && this.supports('backup.asset_get')) {
        try {
          const listRes = await this.bridge.native<{ assets?: string[] }>('backup.asset_list');
          const rels = Array.isArray(listRes?.assets) ? listRes.assets : [];
          for (const rel of rels) {
            const exists = await this.pluginKvGet(PET_ASSETS_NS, rel).catch(() => undefined);
            if (exists) continue;
            const got = await this.bridge.native<{ mime?: string; data?: string }>('backup.asset_get', { rel }).catch(() => null);
            if (got?.data) {
              await this.pluginKvSet(PET_ASSETS_NS, rel, { mime: got.mime || 'image/png', data: got.data, at: Date.now() });
              assetsRestored += 1;
            }
          }
        } catch (e) {
          console.warn('[polaris-phone] 恢复原生桌宠资产镜像时部分失败', e);
        }
      }
      await this.loadPetState().catch(() => undefined);
      await this.syncList();
      updateDataSentinel(
        this.kv,
        {
          sessionsCount: this.state.sessions.length,
          hasCustomPet: hasCustomizedPetBundle(this.state.petBundle),
          petEnabled: Boolean(this.state.petBundle?.prefs.enabled),
          memoriesCount: this.state.memorySnapshot.items.length,
        },
        { allowShrinkSessions: true },
      );
      if (this.state.sessions.length > 0 && !this.state.sessionId) {
        await this.selectSession(this.state.sessions[0].id).catch(() => {});
      }
      this.toast(`已从本机快照恢复 ${sessionsCount} 个会话${assetsRestored > 0 ? `与 ${assetsRestored} 个桌宠资源` : ''}`, 'info');
      return { ok: true, sessions: sessionsCount, assetsRestored };
    } catch (e) {
      const msg = this.errorText(e);
      this.toast(`恢复快照失败：${msg}`, 'error');
      return { ok: false, error: msg };
    } finally {
      this.store.set({ autoBackupBusy: false });
    }
  }

  /** 用户在数据异常恢复页明确确认“以空白状态继续”时调用：重置哨兵，允许正常进入 */
  dismissStorageAnomalyResetSentinel(): void {
    this.store.set({ storageAnomaly: null });
    this.explicitSessionsCleared = true;
    updateDataSentinel(
      this.kv,
      {
        sessionsCount: this.state.sessions.length,
        hasCustomPet: hasCustomizedPetBundle(this.state.petBundle),
        petEnabled: Boolean(this.state.petBundle?.prefs.enabled),
        memoriesCount: this.state.memorySnapshot.items.length,
      },
      { allowShrinkSessions: true },
    );
  }

  // ------------------------------------------------------------ 界面状态与原生动作

  setDrawer(open: boolean): void {
    this.store.set({ drawerOpen: open });
  }

  openSettings(section: Section = 'home'): void {
    this.store.set({
      page: 'settings',
      section,
      settingsDirect: section !== 'home',
      drawerOpen: false,
      panelHubOpen: false,
    });
  }

  openWorkspaceSettings(section: Section = 'home'): void {
    // 设置在工作区宿主内呈现（2A 入口统一）：横屏顶栏设置直达工作区页签，共用逐级返回
    this.store.set({ section, settingsDirect: section !== 'home' });
    this.openWorkspacePanel('settings');
    this.store.set({ drawerOpen: false, panelHubOpen: false });
  }

  closeSettings(): void {
    this.store.set({ page: 'chat', settingsDirect: false });
  }

  setSection(section: Section): void {
    this.store.set({ section, settingsDirect: false });
  }

  openSessionSettings(tab?: SessionSettingsTab): void {
    this.store.set({
      sessionSettingsOpen: true,
      ...(tab ? { sessionSettingsTab: tab } : {}),
    });
  }

  closeSessionSettings(): void {
    this.store.set({ sessionSettingsOpen: false });
  }

  setContextMeterOpen(open: boolean): void {
    this.store.set({ contextMeterOpen: open });
  }

  /** 同步 Android 壳粘性沉浸全屏（网页版静默忽略） */
  async syncWindowFullscreen(enabled: boolean): Promise<void> {
    if (!this.bridge || this.bridge.kind !== 'shell') return;
    if (!this.state.device?.actions?.includes('window.fullscreen')) return;
    try {
      await this.bridge.native('window.fullscreen', { enabled });
    } catch {
      /* 忽略桌面开发桥/旧壳不支持 */
    }
  }

  /** 返回给 AI 的 App 运行时全景状态快照（不含任何明文密钥） */
  getAppStateSnapshot(): Record<string, unknown> {
    const s = this.state;
    const sid = s.sessionId;
    return {
      page: s.page,
      section: s.section,
      drawerOpen: s.drawerOpen,
      panelHubOpen: s.panelHubOpen,
      activePanelId: s.activePanelId,
      workspace: {
        targetId: 'workspace.right',
        open: s.workspacePanel.open,
        collapsed: s.workspacePanel.collapsed,
        mode: s.workspacePanel.mode,
        ratio: s.workspacePanel.ratio,
        activePanelId: s.workspacePanel.tabs.find((t) => t.panelId === s.workspacePanel.activeTabId)?.panelId ?? null,
        tabIds: s.workspacePanel.tabs.map((t) => t.panelId),
      },
      sessionSettingsOpen: s.sessionSettingsOpen,
      sessionSettingsTab: s.sessionSettingsTab,
      contextMeterOpen: s.contextMeterOpen,
      sessionId: sid,
      sessionsCount: s.sessions.length,
      recentSessions: s.sessions.slice(0, 12).map((x) => ({
        id: x.id,
        title: x.title,
        pinned: !!x.pinned,
        count: x.count,
        streaming: !!s.turns[x.id],
      })),
      currentCtx: sid ? s.ctxBySession[sid] ?? null : null,
      appearance: s.settings.appearance,
      uiChrome: s.settings.ui.chrome,
      orbsEnabled: s.settings.ui.orbs.enabled,
      visiblePanels: s.settings.ui.visiblePanels,
      hasCustomCss: !!s.settings.ui.customCss.trim(),
      customSlashCommands: s.settings.ui.customSlashCommands.map((c) => c.cmd),
      autonomyMode: s.settings.autonomyMode,
      longRun: s.settings.longRun,
      studyActive: s.studyActive,
      studyTopic: s.studyState?.topic ?? '',
      pluginsCount: s.plugins.length,
      artifactsCount: s.artifacts.length,
      capStatus: Object.fromEntries(Object.entries(s.capStatus).map(([k, v]) => [k, { available: v.available, detail: v.detail }])),
    };
  }

  /** 全量 App 热控动作路由器（供 AI `app_act` 工具与自定义斜杠命令统一调用） */
  async runAppAction(action: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const s = this.state.settings;
    const strP = (k: string, d = ''): string => (typeof params[k] === 'string' ? (params[k] as string).trim() : d);

    // 1. 界面风格与视觉热调
    if (action === 'ui.preset') {
      const p = strP('preset', 'minimal') as UiChromePreset;
      if (!['minimal', 'standard', 'full'].includes(p)) throw new Error(`无效预设：${p}（可选 minimal / standard / full）`);
      const cfg = chromeForPreset(p);
      this.updateSettings(
        {
          ui: {
            ...s.ui,
            chrome: cfg.chrome,
            orbs: { ...s.ui.orbs, enabled: cfg.orbsEnabled },
            visiblePanels: cfg.visiblePanels,
          },
        },
        `AI 切换界面风格预设：${p}`,
      );
      return { ok: true, preset: p, orbsEnabled: cfg.orbsEnabled, visiblePanels: cfg.visiblePanels };
    }
    if (action === 'ui.set_chrome') {
      const nextChrome = { ...s.ui.chrome };
      const boolKeys = ['showEmptyCards', 'showResumePill', 'showTopbarModel', 'showTopbarBadge', 'compactMessages', 'reduceMotion', 'showContextRing', 'fullscreen', 'showIntermediateText'] as const;
      for (const k of boolKeys) {
        if (typeof params[k] === 'boolean') nextChrome[k] = params[k] as boolean;
      }
      if (params.density === 'compact' || params.density === 'comfortable') nextChrome.density = params.density;
      const nextOrbs = typeof params.showOrbs === 'boolean' ? { ...s.ui.orbs, enabled: params.showOrbs } : s.ui.orbs;
      this.updateSettings({ ui: { ...s.ui, chrome: nextChrome, orbs: nextOrbs } }, 'AI 调整界面元素显隐');
      if (typeof params.fullscreen === 'boolean') void this.syncWindowFullscreen(params.fullscreen);
      return { ok: true, chrome: nextChrome, orbsEnabled: nextOrbs.enabled };
    }
    if (action === 'ui.set_theme') {
      const ap = { ...s.appearance };
      if (['aurora', 'obsidian', 'sand', 'forest'].includes(strP('theme'))) ap.theme = strP('theme') as Settings['appearance']['theme'];
      if (['system', 'light', 'dark'].includes(strP('scheme'))) ap.scheme = strP('scheme') as Settings['appearance']['scheme'];
      if (['sm', 'md', 'lg'].includes(strP('fontSize'))) ap.fontSize = strP('fontSize') as Settings['appearance']['fontSize'];
      if (typeof params.bubbleGlass === 'boolean') ap.bubbleGlass = params.bubbleGlass;
      this.updateSettings({ appearance: ap }, 'AI 调整主题与外观');
      return { ok: true, appearance: ap };
    }
    if (action === 'ui.set_css') {
      const rawCss = typeof params.css === 'string' ? params.css : '';
      const nextCss = params.append === true && s.ui.customCss ? `${s.ui.customCss}\n${rawCss}` : rawCss;
      this.updateSettings({ ui: { ...s.ui, customCss: nextCss.slice(0, 16_384) } }, rawCss ? 'AI 热注入自定义样式 CSS' : 'AI 清空自定义样式 CSS');
      return { ok: true, length: nextCss.length };
    }
    if (action === 'ui.set_panels') {
      let list = [...s.ui.visiblePanels];
      if (params.reset === true) list = [...DEFAULT_VISIBLE_PANELS];
      else if (Array.isArray(params.panels)) list = params.panels.map(String).filter(Boolean);
      if (typeof params.add === 'string' && params.add.trim() && !list.includes(params.add.trim())) list.push(params.add.trim());
      if (typeof params.remove === 'string' && params.remove.trim()) list = list.filter((x) => x !== params.remove);
      this.updateSettings({ ui: { ...s.ui, visiblePanels: list } }, 'AI 调整工作台可见面板');
      return { ok: true, visiblePanels: list };
    }
    if (action === 'ui.toast') {
      const text = strP('text');
      if (text) this.toast(text, params.kind === 'error' ? 'error' : 'info');
      return { ok: true };
    }

    // 2. 页面与弹层导航
    if (action === 'nav.page') {
      if (strP('page') === 'settings') {
        const rawSec = strP('section') as Section;
        const sec = ALL_SECTIONS.includes(rawSec) ? rawSec : this.state.section;
        this.openSettings(sec);
      } else {
        this.closeSettings();
      }
      return { ok: true, page: this.state.page, section: this.state.section };
    }
    if (action === 'nav.settings') {
      const rawSec = strP('section') as Section;
      const sec = ALL_SECTIONS.includes(rawSec) ? rawSec : 'home';
      this.openSettings(sec);
      return { ok: true, section: sec };
    }
    if (action === 'nav.drawer') {
      this.setDrawer(params.open !== false);
      return { ok: true, drawerOpen: this.state.drawerOpen };
    }
    if (action === 'nav.panel_open') {
      const panelId = strP('panelId', '');
      if (strP('mode') === 'dock') {
        const dockId = panelId || 'map';
        this.updateSettings({
          ui: { ...s.ui, dockPanelId: dockId },
          galleryDock: { ...s.galleryDock, position: s.galleryDock.position === 'hidden' ? 'top' : s.galleryDock.position, collapsed: false },
        });
        return { ok: true, panelId: dockId, mode: 'dock' };
      }
      // AI 侧不再弹工作台上拉面板；由 app_act/panel_open 在对话中直接内嵌卡片
      return { ok: true, panelId: panelId || 'home', mode: 'inline' };
    }
    if (action === 'nav.panel_close') {
      this.closePanelHub();
      return { ok: true };
    }
    if (action === 'workspace.open') {
      const panelId = strP('panelId', '');
      if (!panelId) throw new Error('workspace.open 需要 panelId');
      const initialData =
        params.props && typeof params.props === 'object' && !Array.isArray(params.props)
          ? (params.props as Record<string, unknown>)
          : undefined;
      // 入口统一（2A）：不可用的面板明确报错，不静默成功后显示空白
      const opened = this.openWorkspacePanel(panelId, initialData);
      if (!opened.ok) throw new Error(opened.reason ?? `面板 ${panelId} 不可用`);
      return {
        ok: true,
        targetId: 'workspace.right',
        panelId,
        mode: this.state.workspacePanel.mode,
        activePanelId: this.state.workspacePanel.activeTabId,
      };
    }
    if (action === 'workspace.close') {
      this.closeWorkspacePanel();
      return { ok: true, targetId: 'workspace.right', tabs: this.state.workspacePanel.tabs.map((t) => t.panelId) };
    }
    if (action === 'workspace.collapse') {
      this.toggleWorkspacePanelCollapsed(params.collapsed !== false);
      return { ok: true, collapsed: this.state.workspacePanel.collapsed };
    }
    if (action === 'workspace.set_mode') {
      // 2B：宿主偏好三态——auto=跟随可用宽度现场决定（默认）；旧值 right/floating 兼容
      const rawMode = strP('mode');
      const mode: 'auto' | 'right' | 'floating' = rawMode === 'right' || rawMode === 'floating' || rawMode === 'auto' ? rawMode : 'floating';
      if (mode === 'auto') {
        // auto：清掉显式锁定，宿主随宽度现场解析
        this.updateSettings({ ui: { ...this.state.settings.ui, workspaceMode: 'auto' } });
        this.store.set((s) => ({
          workspacePanel: {
            ...s.workspacePanel,
            mode: this.resolveWorkspaceHostMode('auto'),
            ...(s.workspacePanel.open ? { collapsed: false } : {}),
          },
        }));
      } else {
        this.setWorkspacePanelMode(mode);
      }
      return { ok: true, mode, targetId: 'workspace.right' };
    }
    if (action === 'workspace.set_ratio') {
      const ratio = typeof params.ratio === 'number' ? params.ratio : Number(params.ratio);
      if (!Number.isFinite(ratio)) throw new Error('workspace.set_ratio 需要 0.30–0.70 的数值');
      this.setWorkspacePanelRatio(ratio);
      return { ok: true, ratio: this.state.workspacePanel.ratio };
    }
    if (action === 'workspace.select') {
      const panelId = strP('panelId', '');
      if (!panelId) throw new Error('workspace.select 需要 panelId');
      this.setActiveWorkspacePanel(panelId);
      return { ok: true, targetId: 'workspace.right', activePanelId: this.state.workspacePanel.activeTabId };
    }
    if (action === 'nav.session_settings') {
      if (params.open === false) this.closeSessionSettings();
      else {
        const rawTab = strP('tab') as SessionSettingsTab;
        const tab = (['model', 'session', 'prompt', 'exec', 'queue'] as const).includes(rawTab) ? rawTab : undefined;
        this.openSessionSettings(tab);
      }
      return { ok: true, open: this.state.sessionSettingsOpen, tab: this.state.sessionSettingsTab };
    }
    if (action === 'nav.context_meter') {
      this.setContextMeterOpen(params.open !== false);
      return { ok: true, open: this.state.contextMeterOpen };
    }

    // 3. 会话与上下文全生命周期
    const targetSid = strP('sessionId') || this.state.sessionId || '';
    if (action === 'session.list') {
      return this.state.sessions.map((x) => ({ id: x.id, title: x.title, pinned: !!x.pinned, count: x.count, updatedAt: x.updatedAt }));
    }
    if (action === 'session.new') {
      this.newSession();
      return { ok: true };
    }
    if (action === 'session.select') {
      if (!targetSid) throw new Error('session.select 需要 sessionId');
      await this.selectSession(targetSid);
      return { ok: true, sessionId: this.state.sessionId };
    }
    if (action === 'session.rename') {
      const title = strP('title');
      if (!targetSid || !title) throw new Error('session.rename 需要 sessionId 与 title');
      await this.renameSession(targetSid, title);
      return { ok: true, title };
    }
    if (action === 'session.pin') {
      if (!targetSid) throw new Error('当前没有活动会话');
      const cur = this.state.sessions.find((x) => x.id === targetSid);
      if (params.pinned === undefined || cur?.pinned !== params.pinned) await this.togglePinSession(targetSid);
      return { ok: true, sessionId: targetSid };
    }
    if (action === 'session.fork') {
      if (!targetSid) throw new Error('当前没有活动会话');
      const upTo = strP('upToMsgId') || this.state.messages[this.state.messages.length - 1]?.id || '';
      if (!upTo) throw new Error('当前会话尚无消息可分叉');
      const forked = await this.forkSession(targetSid, upTo);
      return { ok: true, sessionId: forked };
    }
    if (action === 'session.delete') {
      if (!targetSid) throw new Error('session.delete 需要 sessionId');
      await this.deleteSession(targetSid);
      return { ok: true, deleted: targetSid };
    }
    if (action === 'session.unlock_model') {
      if (!targetSid) throw new Error('当前没有活动会话');
      await this.lockSessionModel(targetSid, null);
      return { ok: true };
    }
    if (action === 'session.compact') {
      if (!targetSid) throw new Error('当前没有活动会话');
      return await this.compactSession(targetSid);
    }
    if (action === 'session.compact_images') {
      if (!targetSid) throw new Error('当前没有活动会话');
      const keepRecent = typeof params.keepRecent === 'number' ? params.keepRecent : 1;
      const n = await this.compactSessionImages(targetSid, keepRecent);
      return { ok: true, stripped: n };
    }
    if (action === 'session.set_ctx_policy') {
      if (!targetSid) throw new Error('当前没有活动会话');
      await this.setSessionCtxPolicy(targetSid, params as Partial<Settings['ctxPolicy']>);
      return { ok: true };
    }
    if (action === 'session.export_markdown') {
      if (!targetSid) throw new Error('当前没有活动会话');
      const ok = await this.exportSessionMarkdown(targetSid);
      return { ok };
    }
    if (action === 'session.clear_queue') {
      if (targetSid) this.clearQueue(targetSid);
      return { ok: true };
    }
    if (action === 'session.stop') {
      if (targetSid) this.stop(targetSid);
      return { ok: true };
    }

    // 4. 自定义 `/` 斜杠命令热增删
    if (action === 'slash.list') return s.ui.customSlashCommands;
    if (action === 'slash.upsert') {
      const rawCmd = strP('cmd');
      const value = strP('value');
      if (!rawCmd || !value) throw new Error('slash.upsert 需要 cmd 与 value');
      const cmd = rawCmd.startsWith('/') ? rawCmd : `/${rawCmd}`;
      const item: CustomSlashCommand = {
        cmd,
        title: strP('title', cmd),
        desc: strP('desc'),
        kind: params.kind === 'panel' || params.kind === 'app_act' ? params.kind : 'prompt',
        value,
        ...(params.params && typeof params.params === 'object' ? { params: params.params as Record<string, unknown> } : {}),
      };
      const next = [...s.ui.customSlashCommands.filter((x) => x.cmd !== cmd), item];
      this.updateSettings({ ui: { ...s.ui, customSlashCommands: next } }, `AI 更新自定义斜杠命令 ${cmd}`);
      return { ok: true, command: item };
    }
    if (action === 'slash.remove') {
      const rawCmd = strP('cmd');
      const cmd = rawCmd.startsWith('/') ? rawCmd : `/${rawCmd}`;
      const next = s.ui.customSlashCommands.filter((x) => x.cmd !== cmd);
      this.updateSettings({ ui: { ...s.ui, customSlashCommands: next } }, `AI 移除自定义斜杠命令 ${cmd}`);
      return { ok: true, removed: s.ui.customSlashCommands.length - next.length };
    }

    // 5. 插件单文件热改 / KV 读写 / 应用管理
    if (action === 'plugin.read_file') {
      const pid = strP('pluginId');
      const file = strP('file', 'index.html');
      if (!pid) throw new Error('plugin.read_file 需要 pluginId');
      const files = await this.getPluginFiles(pid);
      return { ok: true, pluginId: pid, file, content: files[file] ?? null, files: Object.keys(files) };
    }
    if (action === 'plugin.patch_file') {
      const pid = strP('pluginId');
      const file = strP('file', 'index.html');
      const content = typeof params.content === 'string' ? params.content : '';
      if (!pid || !content) throw new Error('plugin.patch_file 需要 pluginId 与 content');
      await this.updatePluginFile(pid, file, content);
      return { ok: true, pluginId: pid, file, bytes: content.length };
    }
    if (action === 'plugin.edit_file') {
      const pid = strP('pluginId');
      const file = strP('file', 'index.html');
      const oldText = typeof params.oldText === 'string' ? params.oldText : '';
      const newText = typeof params.newText === 'string' ? params.newText : '';
      const replaceAll = params.replaceAll === true;
      if (!pid || !oldText) throw new Error('plugin.edit_file 需要 pluginId 与 oldText');
      const r = await this.editPluginFile(pid, file, oldText, newText, replaceAll);
      if (!r.ok) throw new Error(r.error || '局部修改失败');
      return r;
    }
    if (action === 'plugin.rollback') {
      const pid = strP('pluginId');
      const idx = typeof params.index === 'number' ? params.index : 0;
      if (!pid) throw new Error('plugin.rollback 需要 pluginId');
      const r = await this.rollbackPlugin(pid, idx);
      if (!r.ok) throw new Error(r.error || '回退失败');
      return { ok: true, pluginId: pid, version: r.manifest?.version };
    }
    if (action === 'plugin.set_enabled') {
      const pid = strP('pluginId');
      if (!pid) throw new Error('plugin.set_enabled 需要 pluginId');
      const enabled = params.enabled !== false;
      const ok = this.setPluginEnabled(pid, enabled);
      if (!ok) throw new Error(`找不到插件 ${pid}`);
      return { ok: true, pluginId: pid, enabled };
    }
    if (action === 'plugin.col_op') {
      const pid = strP('pluginId');
      const col = strP('collection', 'default');
      const op = strP('op', 'list');
      if (!pid) throw new Error('plugin.col_op 需要 pluginId');
      return await this.pluginCollectionOp(pid, col, op, {
        id: typeof params.id === 'string' ? params.id : undefined,
        doc: params.doc && typeof params.doc === 'object' ? (params.doc as Record<string, unknown>) : undefined,
        patch: params.patch && typeof params.patch === 'object' ? (params.patch as Record<string, unknown>) : undefined,
        filter: params.filter && typeof params.filter === 'object' ? (params.filter as Record<string, unknown>) : undefined,
      });
    }
    if (action === 'plugin.kv_get') {
      return { value: await this.pluginKvGet(strP('pluginId'), strP('key')) };
    }
    if (action === 'plugin.kv_set') {
      await this.pluginKvSet(strP('pluginId'), strP('key'), params.value);
      return { ok: true };
    }
    if (action === 'plugin.kv_keys') {
      return { keys: await this.pluginKvKeys(strP('pluginId')) };
    }
    if (action === 'plugin.kv_clear') {
      await this.pluginKvClear(strP('pluginId'));
      return { ok: true };
    }
    if (action === 'plugin.export_bundle') {
      return { ok: true, bundle: await this.exportPluginBundle(strP('pluginId')) };
    }
    if (action === 'artifact.pin') {
      await this.togglePinArtifact(strP('appId'));
      return { ok: true };
    }
    if (action === 'artifact.delete') {
      await this.deleteArtifact(strP('appId'));
      return { ok: true };
    }
    if (action === 'artifact.upgrade_to_plugin') {
      return await this.upgradeArtifactToPlugin(strP('appId'));
    }

    // 6. 学习 / 小说 / 画廊 / 模型 / 能力 / 备份
    if (action === 'study.toggle_mode') {
      this.toggleStudyMode(typeof params.on === 'boolean' ? params.on : undefined);
      return { ok: true, active: this.state.studyActive };
    }
    if (action === 'study.start') {
      await this.startStudySession(strP('topic') || undefined, (strP('style') || undefined) as StudyStyle | undefined);
      return { ok: true };
    }
    if (action === 'novel.stop') {
      for (const id of targetSid ? [targetSid] : Object.keys(this.state.novelBySession)) this.stopNovel(id);
      return { ok: true };
    }
    if (action === 'gallery.remove_item') {
      await this.galleryRemoveItem(strP('id'));
      return { ok: true };
    }
    if (action === 'gallery.remove_persona') {
      await this.galleryRemovePersona(strP('id'));
      return { ok: true };
    }
    if (action === 'model.test') {
      const p = s.providers.find((x) => x.id === (strP('providerId') || s.activeProvider));
      if (!p) throw new Error('找不到目标供应商');
      const mid = strP('modelId') || p.activeModel || p.model;
      return await this.testProvider({ ...p, activeModel: mid, model: mid });
    }
    if (action === 'model.probe') {
      const p = s.providers.find((x) => x.id === (strP('providerId') || s.activeProvider));
      if (!p) throw new Error('找不到目标供应商');
      const mid = strP('modelId') || p.activeModel || p.model;
      const mCfg = getProviderModels(p).find((m) => m.id === mid) ?? getProviderModels(p)[0];
      if (!mCfg) throw new Error('找不到目标模型配置');
      return await this.probeModelCapabilities(p, mCfg);
    }
    if (action === 'model.remove') {
      const pid = strP('providerId');
      const mid = strP('modelId');
      const p = s.providers.find((x) => x.id === pid);
      if (!p || !mid) throw new Error('model.remove 需要 providerId 与 modelId');
      const nextList = getProviderModels(p).filter((m) => m.id !== mid);
      if (!nextList.length) throw new Error('不能删空供应商下的最后一个模型');
      const nextActive = p.activeModel === mid ? nextList[0].id : p.activeModel;
      this.updateSettings(
        {
          providers: s.providers.map((x) =>
            x.id === pid ? { ...x, modelConfigs: nextList, models: nextList.map((m) => m.id), activeModel: nextActive, model: nextActive } : x,
          ),
        },
        `AI 删除模型 ${mid}`,
      );
      return { ok: true, remaining: nextList.length };
    }
    if (action === 'caps.refresh') {
      await this.refreshCaps();
      return { ok: true, count: Object.keys(this.state.capStatus).length };
    }
    if (action === 'caps.status') {
      return this.state.capStatus;
    }
    if (action === 'backup.export') {
      const json = await this.exportData(false);
      return { ok: true, bytes: json.length, preview: json.slice(0, 300) };
    }

    throw new Error(`未知 App 动作：${action}`);
  }

  toast(text: string, kind: 'info' | 'error' = 'info'): void {
    window.clearTimeout(this.toastTimer);
    const id = Date.now();
    this.store.set({ toast: { id, kind, text } });
    this.toastTimer = window.setTimeout(() => {
      if (this.state.toast?.id === id) this.store.set({ toast: null });
    }, kind === 'error' ? 4200 : 2400);
  }

  clearToast(): void {
    window.clearTimeout(this.toastTimer);
    if (this.state.toast) this.store.set({ toast: null });
  }

  async checkAppUpdate(): Promise<void> {
    if (!this.bridge || !this.supports('app.update.check')) {
      this.store.set({ appUpdate: { ...this.state.appUpdate, status: 'error', message: 'App 更新只在 Android 应用内支持' } });
      return;
    }
    this.store.set({ appUpdate: { ...this.state.appUpdate, status: 'checking', message: '正在检查更新…', available: null } });
    try {
      const status = await this.bridge.native<{ canInstallPackages?: boolean }>('app.update.status');
      const available = await this.bridge.native<AppUpdateInfo>('app.update.check');
      this.store.set({
        appUpdate: {
          status: 'available',
          percent: 0,
          message: '',
          available,
          canInstall: status.canInstallPackages !== false,
        },
      });
    } catch (e) {
      const upToDate = e instanceof BridgeError && e.code === 'unavailable';
      this.store.set({
        appUpdate: {
          ...this.state.appUpdate,
          status: upToDate ? 'up-to-date' : 'error',
          message: upToDate ? '当前已是最新版本' : this.errorText(e),
        },
      });
    }
  }

  async runAppUpdate(): Promise<void> {
    if (!this.bridge || !this.supports('app.update.run')) return;
    this.store.set((s) => ({ appUpdate: { ...s.appUpdate, status: 'downloading', percent: 0, message: '准备下载…' } }));
    try {
      await this.bridge.native('app.update.run');
      this.store.set((s) => ({ appUpdate: { ...s.appUpdate, status: 'installing', percent: 100, message: '已交给系统安装器，请确认安装' } }));
    } catch (e) {
      this.store.set((s) => ({ appUpdate: { ...s.appUpdate, status: 'error', message: this.errorText(e) } }));
    }
  }

  async openAppUpdateSettings(): Promise<void> {
    if (!this.bridge || !this.supports('app.update.open_settings')) return;
    try {
      await this.bridge.native('app.update.open_settings');
      const status = await this.bridge.native<{ canInstallPackages?: boolean }>('app.update.status');
      this.store.set((s) => ({ appUpdate: { ...s.appUpdate, canInstall: status.canInstallPackages !== false } }));
    } catch (e) {
      this.store.set((s) => ({ appUpdate: { ...s.appUpdate, status: 'error', message: this.errorText(e) } }));
    }
  }

  errorText(e: unknown): string {
    if (e instanceof ModelError) return e.message;
    return describeError(e);
  }

  private webRecorder:
    | {
        kind: 'pcm';
        ctx: AudioContext;
        proc: ScriptProcessorNode;
        source: MediaStreamAudioSourceNode;
        stream: MediaStream;
        chunks: Uint8Array[];
        totalBytes: number;
        lastSpokeAt: number;
        lastSpokeBytes: number;
        noiseFloor: number;
        startedAt: number;
      }
    | { kind: 'media'; rec: MediaRecorder; chunks: Blob[]; stream: MediaStream }
    | null = null;
  private voiceStream: VoiceStreamSession | null = null;

  /** 轻微触觉震动（Android 原生自动带 USAGE_ALARM 绕开静音吞震动） */
  hapticTap(ms = 16): void {
    const dur = Math.max(8, Math.min(80, Math.round(ms)));
    if (this.bridge && this.supports('vibrate')) {
      void this.bridge.native('vibrate', { ms: dur }).catch(() => {});
      return;
    }
    try {
      navigator.vibrate?.(dur);
    } catch {
      /* ignore */
    }
  }

  /** 是否应走「录音 + OpenAI 兼容 STT 转写」主链路（显式选 api 或 auto 且配了 STT 接口） */
  usesApiStt(): boolean {
    const stt = this.state.settings.stt;
    if (stt.mode === 'system') return false;
    if (stt.mode === 'api') return true;
    return !!stt.baseUrl.trim();
  }

  private mergeWebPcm(): Uint8Array {
    if (!this.webRecorder || this.webRecorder.kind !== 'pcm') return new Uint8Array(0);
    const { chunks, totalBytes } = this.webRecorder;
    const merged = new Uint8Array(totalBytes);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.byteLength;
    }
    return merged;
  }

  private async getVoiceAudioSlice(fromBytes: number): Promise<VoiceAudioSlice | null> {
    const safeFrom = Math.max(0, fromBytes - (fromBytes % 2));
    if (this.webRecorder?.kind === 'pcm') {
      const pcm = this.mergeWebPcm();
      const total = pcm.byteLength;
      const start = Math.min(safeFrom, total);
      const slice = start === 0 ? pcm : pcm.subarray(start);
      if (slice.byteLength < 4_800) return null;
      return {
        bytes: encodePcm16ToWav(slice, 16_000, 1),
        filename: 'voice.wav',
        mime: 'audio/wav',
        totalPcmBytes: total,
        fromBytes: start,
        slicePcmBytes: slice.byteLength,
        silenceRunMs: this.webRecorder.lastSpokeAt ? Math.max(0, Date.now() - this.webRecorder.lastSpokeAt) : 0,
        hasSpeech: this.webRecorder.lastSpokeBytes > start,
      };
    }
    if (this.bridge && this.supports('audio.record.snapshot')) {
      const r = await this.bridge.native<{
        base64?: string;
        mime?: string;
        filename?: string;
        pcmBytes?: number;
        totalPcmBytes?: number;
        fromBytes?: number;
        slicePcmBytes?: number;
        silenceRunMs?: number;
        lastSpeechMsAgo?: number;
        hasSpeech?: boolean;
      }>('audio.record.snapshot', { fromBytes: safeFrom });
      if (!r?.base64) return null;
      const bytes = base64ToBytes(r.base64);
      const total = Number(r.totalPcmBytes ?? r.pcmBytes) || bytes.byteLength;
      const actualFrom = Number(r.fromBytes) || 0;
      const sliceLen = Number(r.slicePcmBytes) || Math.max(0, total - actualFrom);
      return {
        bytes,
        filename: r.filename || 'voice.wav',
        mime: r.mime || 'audio/wav',
        totalPcmBytes: total,
        fromBytes: actualFrom,
        slicePcmBytes: sliceLen,
        silenceRunMs: typeof r.silenceRunMs === 'number' ? r.silenceRunMs : r.lastSpeechMsAgo,
        hasSpeech: typeof r.hasSpeech === 'boolean' ? r.hasSpeech : true,
      };
    }
    return null;
  }

  private startVoiceStreamSession(): void {
    this.voiceStream?.abort();
    this.voiceStream = null;
    if (!this.state.settings.stt.livePreview || !this.usesApiStt()) return;
    if (!this.state.settings.stt.baseUrl.trim()) return;
    const session = new VoiceStreamSession({
      getSlice: (fromBytes) => this.getVoiceAudioSlice(fromBytes),
      transcribe: (audio, signal) =>
        transcribeAudio(this.state.settings.stt, (req) => this.bridge!.relay(req), audio, {
          signal,
          timeoutMs: 10_000,
        }),
      onUpdate: (snap) => {
        if (this.voiceStream !== session) return;
        this.store.set({
          voiceCommittedText: snap.committedText,
          voiceTailText: snap.tailText,
          speechPartial: snap.fullText,
          voicePreviewStatus: snap.status,
          voicePreviewNote: snap.note,
        });
      },
    });
    this.voiceStream = session;
    session.start();
  }

  /** 开始录音（优先 Android 原生 AudioRecord PCM/WAV，其次浏览器 PCM/WAV 采集，支持增量滑窗实时转写）。 */
  async startVoiceRecord(opts?: { livePreview?: boolean }): Promise<void> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    if (this.state.settings.stt.mode === 'api' && !this.state.settings.stt.baseUrl.trim()) {
      throw new Error('已选择「仅 STT 接口」但尚未填写 STT 接口地址，请先在「设置 → 外部服务与密钥 → 语音输入(STT)」选择预设并填 Key');
    }
    this.voiceStream?.abort();
    this.voiceStream = null;
    this.store.set({
      speechPartial: '',
      voiceCommittedText: '',
      voiceTailText: '',
      voicePreviewStatus: 'listening',
      voicePreviewNote: '',
    });

    if (this.supports('audio.record.start')) {
      try {
        await this.bridge.native('audio.record.start');
        if (opts?.livePreview !== false) this.startVoiceStreamSession();
        return;
      } catch (e) {
        if (e instanceof BridgeError && e.code === 'permission') {
          const p = await this.bridge.native<{ granted?: boolean }>('permission.request', { permission: 'microphone' });
          if (!p?.granted) throw new Error('没有授予麦克风权限');
          await this.bridge.native('audio.record.start');
          if (opts?.livePreview !== false) this.startVoiceStreamSession();
          return;
        }
        throw e;
      }
    }
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia) {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const AudioCtx = (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
        ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        try {
          const ctx = new AudioCtx();
          const source = ctx.createMediaStreamSource(stream);
          const proc = ctx.createScriptProcessor(4096, 1, 1);
          const recObj = {
            kind: 'pcm' as const,
            ctx,
            proc,
            source,
            stream,
            chunks: [] as Uint8Array[],
            totalBytes: 0,
            lastSpokeAt: 0,
            lastSpokeBytes: 0,
            noiseFloor: 0.0025,
            startedAt: Date.now(),
          };
          let lastEmit = 0;
          proc.onaudioprocess = (ev) => {
            const input = ev.inputBuffer.getChannelData(0);
            let sumSq = 0;
            for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
            const rms = Math.sqrt(sumSq / Math.max(1, input.length));
            const now = Date.now();
            if (now - recObj.startedAt <= 200) {
              recObj.noiseFloor = Math.max(0.0015, Math.min(0.015, (recObj.noiseFloor + rms) * 0.5));
            } else if (rms < recObj.noiseFloor * 1.6) {
              recObj.noiseFloor = recObj.noiseFloor * 0.94 + rms * 0.06;
            }
            const speaking = rms > Math.max(0.004, recObj.noiseFloor * 2.4);
            const level = Math.min(1, Math.pow(rms * 11.0, 0.62));
            const pcm16 = downsampleToPcm16(input, ctx.sampleRate, 16_000);
            const bytes = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
            if (recObj.totalBytes + bytes.byteLength <= 4 * 1024 * 1024) {
              recObj.chunks.push(bytes);
              recObj.totalBytes += bytes.byteLength;
            }
            if (speaking) {
              recObj.lastSpokeAt = now;
              recObj.lastSpokeBytes = recObj.totalBytes;
            }
            if (now - lastEmit >= 75) {
              lastEmit = now;
              window.dispatchEvent(new CustomEvent('polaris:voice-level', { detail: { level, speaking } }));
            }
          };
          source.connect(proc);
          proc.connect(ctx.destination);
          this.webRecorder = recObj;
          if (opts?.livePreview !== false) this.startVoiceStreamSession();
          return;
        } catch {
          /* 回退 MediaRecorder */
        }
      }
      if (typeof MediaRecorder !== 'undefined') {
        const chunks: Blob[] = [];
        const rec = new MediaRecorder(stream);
        rec.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        rec.start();
        this.webRecorder = { kind: 'media', rec, chunks, stream };
        return;
      }
      stream.getTracks().forEach((t) => t.stop());
    }
    throw new Error('当前浏览器环境不允许录音（局域网 HTTP 需在 Android App 内或 HTTPS 下使用麦克风）');
  }

  /** 结束录音并调用 STT 补译最后未定稿尾句（若尾部已静音覆盖则 0ms 直接复用）。 */
  async stopVoiceRecordAndTranscribe(): Promise<string> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    const stt = this.state.settings.stt;
    const stream = this.voiceStream;
    const committedFrom = stream?.getCommittedBytes() ?? 0;
    const reqTimeoutMs = this.state.settings.requestTimeoutSec > 0 ? this.state.settings.requestTimeoutSec * 1000 : 0;

    try {
      let finalSlice: VoiceAudioSlice | null = null;
      if (this.webRecorder?.kind === 'pcm') {
        const wr = this.webRecorder;
        this.webRecorder = null;
        try { wr.proc.disconnect(); } catch { /* ignore */ }
        try { wr.source.disconnect(); } catch { /* ignore */ }
        wr.stream.getTracks().forEach((t) => t.stop());
        void wr.ctx.close().catch(() => {});
        const pcm = (() => {
          const merged = new Uint8Array(wr.totalBytes);
          let off = 0;
          for (const c of wr.chunks) {
            merged.set(c, off);
            off += c.byteLength;
          }
          return merged;
        })();
        const start = Math.min(committedFrom, pcm.byteLength);
        const tailPcm = start === 0 ? pcm : pcm.subarray(start);
        finalSlice = {
          bytes: encodePcm16ToWav(tailPcm, 16_000, 1),
          filename: 'voice.wav',
          mime: 'audio/wav',
          totalPcmBytes: pcm.byteLength,
          fromBytes: start,
          slicePcmBytes: tailPcm.byteLength,
          silenceRunMs: wr.lastSpokeAt ? Math.max(0, Date.now() - wr.lastSpokeAt) : 0,
          hasSpeech: wr.lastSpokeBytes > start,
        };
      } else if (this.webRecorder?.kind === 'media') {
        const { rec, chunks, stream: mediaStream } = this.webRecorder;
        this.webRecorder = null;
        await new Promise<void>((resolve) => {
          rec.onstop = () => resolve();
          try { rec.stop(); } catch { resolve(); }
        });
        mediaStream.getTracks().forEach((t) => t.stop());
        const mime = rec.mimeType || 'audio/webm';
        const blob = new Blob(chunks, { type: mime });
        const buf = new Uint8Array(await blob.arrayBuffer());
        const ext = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
        finalSlice = {
          bytes: buf,
          filename: `voice.${ext}`,
          mime,
          totalPcmBytes: buf.byteLength,
          fromBytes: 0,
          slicePcmBytes: buf.byteLength,
        };
      } else if (this.supports('audio.record.stop')) {
        const r = await this.bridge.native<{
          base64?: string;
          mime?: string;
          filename?: string;
          pcmBytes?: number;
          totalPcmBytes?: number;
          fromBytes?: number;
          slicePcmBytes?: number;
          silenceRunMs?: number;
          hasSpeech?: boolean;
        }>('audio.record.stop', committedFrom > 0 ? { fromBytes: committedFrom } : {});
        if (!r?.base64) throw new Error('没有获取到录音数据');
        const bytes = base64ToBytes(r.base64);
        const total = Number(r.totalPcmBytes ?? r.pcmBytes) || bytes.byteLength;
        const actualFrom = Number(r.fromBytes) || 0;
        const sliceLen = Number(r.slicePcmBytes) || Math.max(0, total - actualFrom);
        finalSlice = {
          bytes,
          filename: r.filename || 'voice.wav',
          mime: r.mime || 'audio/wav',
          totalPcmBytes: total,
          fromBytes: actualFrom,
          slicePcmBytes: sliceLen,
          silenceRunMs: typeof r.silenceRunMs === 'number' ? r.silenceRunMs : undefined,
          hasSpeech: typeof r.hasSpeech === 'boolean' ? r.hasSpeech : true,
        };
      } else {
        throw new Error('没有进行中的录音');
      }

      if (stream) {
        return await stream.finalize(finalSlice, (a) =>
          transcribeAudio(stt, (req) => this.bridge!.relay(req), a, { timeoutMs: reqTimeoutMs }),
        );
      }
      return await transcribeAudio(
        stt,
        (req) => this.bridge!.relay(req),
        { bytes: finalSlice.bytes, filename: finalSlice.filename, mime: finalSlice.mime },
        { timeoutMs: reqTimeoutMs },
      );
    } finally {
      this.voiceStream?.abort();
      this.voiceStream = null;
      this.store.set({
        speechPartial: '',
        voiceCommittedText: '',
        voiceTailText: '',
        voicePreviewStatus: 'idle',
        voicePreviewNote: '',
      });
    }
  }

  /** 取消当前录音并清理临时文件与在途预览请求。 */
  async cancelVoiceRecord(): Promise<void> {
    this.voiceStream?.abort();
    this.voiceStream = null;
    this.store.set({
      speechPartial: '',
      voiceCommittedText: '',
      voiceTailText: '',
      voicePreviewStatus: 'idle',
      voicePreviewNote: '',
    });

    if (this.webRecorder?.kind === 'pcm') {
      const wr = this.webRecorder;
      this.webRecorder = null;
      try { wr.proc.disconnect(); } catch { /* ignore */ }
      try { wr.source.disconnect(); } catch { /* ignore */ }
      wr.stream.getTracks().forEach((t) => t.stop());
      void wr.ctx.close().catch(() => {});
      return;
    }
    if (this.webRecorder?.kind === 'media') {
      const { rec, stream } = this.webRecorder;
      this.webRecorder = null;
      try { rec.stop(); } catch { /* ignore */ }
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    if (this.bridge && this.supports('audio.record.cancel')) {
      await this.bridge.native('audio.record.cancel').catch(() => undefined);
    }
  }

  async listen(): Promise<string> {
    if (!this.bridge) return '';
    this.store.set({ speechPartial: '' });
    const onWebPartial = (ev: Event): void => {
      const t = (ev as CustomEvent<{ text?: string }>).detail?.text;
      if (typeof t === 'string') this.store.set({ speechPartial: t });
    };
    if (typeof window !== 'undefined') window.addEventListener('polaris:speech-partial', onWebPartial);
    try {
      return (await this.bridge.native<{ text?: string }>('listen'))?.text ?? '';
    } catch (e) {
      if (e instanceof BridgeError && e.code === 'permission' && this.bridge.kind === 'shell') {
        const p = await this.bridge.native<{ granted?: boolean }>('permission.request', { permission: 'microphone' });
        if (!p?.granted) throw new Error('没有授予麦克风权限');
        return (await this.bridge.native<{ text?: string }>('listen'))?.text ?? '';
      }
      const raw = this.errorText(e);
      if (/小米系统语音引擎|mibrain/i.test(raw)) {
        throw new Error(raw);
      }
      if (/没有.*语音识别服务|不支持|unsupported|引擎报错/i.test(raw)) {
        throw new Error(`${raw}。建议在「设置 → 外部服务与密钥 → 语音输入(STT)」一键配置免费 SenseVoice（走本应用自带录音，不依赖系统引擎），或直接使用输入法自带语音键`);
      }
      throw e;
    } finally {
      if (typeof window !== 'undefined') window.removeEventListener('polaris:speech-partial', onWebPartial);
      this.store.set({ speechPartial: '' });
    }
  }

  async stopSystemListen(): Promise<void> {
    if (this.bridge && this.supports('speech.stop')) {
      await this.bridge.native('speech.stop').catch(() => undefined);
    }
  }

  async cancelSystemListen(): Promise<void> {
    this.store.set({ speechPartial: '' });
    if (this.bridge && this.supports('speech.cancel')) {
      await this.bridge.native('speech.cancel').catch(() => undefined);
    }
  }

  async getSpeechInfo(): Promise<SpeechEngineInfo | null> {
    if (!this.bridge || !this.supports('speech.info')) return null;
    try {
      return await this.bridge.native<SpeechEngineInfo>('speech.info');
    } catch {
      return null;
    }
  }

  async openSpeechEngineSettings(target: 'engine_app' | 'voice_input' | 'app_settings' = 'engine_app'): Promise<void> {
    if (!this.bridge || !this.supports('speech.open_engine_settings')) return;
    await this.bridge.native('speech.open_engine_settings', { target }).catch(() => undefined);
  }

  async speak(text: string): Promise<void> {
    if (!this.bridge) return;
    const tts = this.state.settings.tts;
    const active = tts.providers.find((p) => p.id === tts.activeProviderId);
    if (active && active.type !== 'native' && active.type !== 'browser') {
      const clip = await synthesizeExternalTts(
        active,
        { text, voice: active.voice, style: tts.style, speed: tts.rate, format: active.format },
        (req) => this.bridge!.relay(req),
      );
      if (this.bridge.kind === 'shell') {
        await this.bridge.native('audio.play', { base64: clip.base64, ext: clip.ext, rate: tts.rate, volume: tts.volume });
      } else {
        const a = new Audio(`data:${clip.mime};base64,${clip.base64}`);
        a.playbackRate = tts.rate;
        a.volume = tts.volume;
        await a.play();
      }
      return;
    }
    await this.bridge.native('speak', {
      text,
      rate: tts.rate,
      pitch: tts.pitch,
      voice: active?.voice || '',
    });
  }

  // ---- 连续语音播放与高亮控制公开方法 ----

  async playVoiceFromMessage(
    sessionId: string,
    messageId: string,
    opts?: { continuous?: boolean; textBlockIdx?: number; mdBlockIdx?: number; listItemIdx?: number; sentIdx?: number; charOffset?: number },
  ): Promise<void> {
    await this.voicePlayer.playFromMessage(sessionId, messageId, opts);
  }

  async resumeVoiceSession(sessionId?: string | null): Promise<void> {
    const sid = sessionId ?? this.state.sessionId;
    if (!sid) return;
    await this.voicePlayer.resumeSession(sid);
  }

  hasVoiceCursor(sessionId?: string | null): boolean {
    return this.voicePlayer.hasCursor(sessionId ?? this.state.sessionId);
  }

  voicePause(): void { this.voicePlayer.pause(); }
  voiceResume(): void { this.voicePlayer.resume(); }
  voiceStop(): void { this.voicePlayer.stop(); }
  voiceNext(): void { this.voicePlayer.nextSentence(); }
  voicePrev(): void { this.voicePlayer.prevSentence(); }
  voiceSeek(idx: number): void { this.voicePlayer.seekToUnit(idx); }
  voiceSnapBack(): void { this.voicePlayer.snapBack(); }
  voiceBeginInterject(): void { this.voicePlayer.beginInterject(); }
  voiceResumeMainline(): void { this.voicePlayer.resumeFromInterject(); }
  isVoiceScrollLocked(): boolean { return this.voiceScrollLocked; }

  setVoiceRate(rate: number): void {
    const clamped = Math.max(0.5, Math.min(2.5, Math.round(rate * 100) / 100));
    this.updateSettings({ tts: { ...this.state.settings.tts, rate: clamped } });
    this.voicePlayer.setRateLive(clamped);
  }

  configureVoiceSleep(minutes: number, rounds: number): void {
    this.voicePlayer.configureSleep(minutes, rounds);
  }

  async listNativeVoices(): Promise<Array<{ name: string; locale: string; network?: boolean }>> {
    if (!this.bridge || !this.supports('speak.voices')) return [];
    const r = await this.bridge.native<{ voices?: Array<{ name: string; locale: string; network?: boolean }> }>('speak.voices');
    return Array.isArray(r?.voices) ? r.voices : [];
  }

  async testVoiceProvider(provider: TtsProviderConfig): Promise<void> {
    if (!this.bridge) throw new Error('尚未就绪');
    const sample = '你好，当前语音服务连接正常，可以开始连续朗读。';
    const tts = this.state.settings.tts;
    if (provider.type === 'native' && this.bridge.kind === 'shell') {
      await this.bridge.native('speak', { text: sample, rate: tts.rate, pitch: tts.pitch, voice: provider.voice });
      return;
    }
    if (provider.type === 'browser' || (provider.type === 'native' && this.bridge.kind !== 'shell')) {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        const u = new SpeechSynthesisUtterance(sample);
        u.lang = 'zh-CN';
        u.rate = tts.rate;
        window.speechSynthesis.speak(u);
      }
      return;
    }
    const clip = await synthesizeExternalTts(
      provider,
      { text: sample, voice: provider.voice, style: tts.style, speed: tts.rate, format: provider.format },
      (req) => this.bridge!.relay(req),
    );
    if (this.bridge.kind === 'shell') {
      await this.bridge.native('audio.play', { base64: clip.base64, ext: clip.ext, rate: tts.rate, volume: tts.volume });
    } else {
      const a = new Audio(`data:${clip.mime};base64,${clip.base64}`);
      a.playbackRate = tts.rate;
      a.volume = tts.volume;
      await a.play();
    }
  }

  supports(action: string): boolean {
    return !!this.state.device?.actions?.includes(action);
  }

  /** 内置终端服务（完整版才有；轻量版返回 null，调用方一律先判空） */
  getTerminal(): TerminalService | null {
    if (!PHONE_FULL) return null;
    if (!this.terminal && this.bridge && this.supports('term.status')) {
      this.terminal = new TerminalService(this.bridge, () => this.supports('term.status'));
      // 有后台任务在跑时把保活原因位计入前端引用计数协调器（不另起一套原生侧保活）
      this.terminal.onChange(() => {
        void this.syncTerminalKeepAlive();
      });
      // 提示词中的终端环境行必须随真实状态失效，不能停留在旧探测结果
      this.terminal.onStatus((st) => {
        this.terminalStatusCache = st;
      });
    }
    return this.terminal;
  }

  private terminalKeepAliveTick = 0;

  /** 终端后台任务的保活对账：有任务在跑就占住 terminalJobs 原因位，没有就释放 */
  private async syncTerminalKeepAlive(): Promise<void> {
    const t = this.terminal;
    if (!t) return;
    const tick = ++this.terminalKeepAliveTick;
    let running = false;
    try {
      running = await t.hasRunningJobs();
    } catch {
      running = false;
    }
    if (tick !== this.terminalKeepAliveTick) return;
    if (running) {
      this.setKeepAliveReason('terminalJobs', true, {
        title: 'Polaris 终端任务运行中',
        text: '有命令还在后台执行，切走也会继续跑',
        state: 'running',
        mode: 'task',
      });
    } else {
      this.setKeepAliveReason('terminalJobs', false);
    }
  }

  /** 系统提示词里的终端环境行；能力不可用（轻量版/被关掉）时返回 null，一行都不加 */
  private terminalPromptContext(
    settings: Settings,
    workMode: 'general' | 'computer',
  ): { backend: 'toolbox' | 'degraded'; installedDistros: string[]; defaultEnv: string } | null {
    if (!PHONE_FULL || workMode === 'computer') return null;
    if (!capEnabled(settings, 'terminal') || this.state.capStatus.terminal?.available === false) return null;
    const t = this.terminal;
    if (!t || !t.available()) return null;
    const st = this.terminalStatusCache;
    if (!st) return { backend: 'toolbox', installedDistros: [], defaultEnv: '' };
    const defaultEnv = settings.terminal.defaultEnv === 'linux' ? (settings.terminal.defaultDistro || 'alpine') : '';
    return {
      backend: st.backend,
      installedDistros: st.distro.catalog.filter((d) => d.installed).map((d) => d.title),
      defaultEnv: defaultEnv && st.distro.catalog.some((d) => d.id === defaultEnv && d.installed) ? defaultEnv : '',
    };
  }

  /** 最近一次拿到的终端状态（提示词组装用，避免每轮对话都去问原生侧） */
  private terminalStatusCache: import('../core/terminal.ts').TermStatus | null = null;

  async takePhoto(): Promise<Attach> {
    if (!this.bridge) throw new Error('未就绪');
    const shot = await this.bridge.native<{ url: string; name: string; mime: string }>('photo.take');
    const res = await fetch(shot.url);
    if (!res.ok) throw new Error('照片读取失败');
    const { attaches, errors } = await filesToAttach([new File([await res.blob()], shot.name, { type: shot.mime })], this.state.settings.attachments);
    if (!attaches.length) throw new Error(errors[0] ?? '照片处理失败');
    if (errors.length) this.toast(errors.join('；'), 'error');
    return attaches[0];
  }

  async saveTextFile(name: string, mime: string, text: string): Promise<boolean> {
    if (!this.bridge || !this.supports('data.save')) return false;
    await this.bridge.native('data.save', { name, mime, text });
    return true;
  }

  /** 保存任意二进制文件（Excel .xlsx / 视频 / 音频 / 图片 / PDF / ZIP 等）：Android 走 SAF data.save(base64)，网页走 Blob 下载 */
  async saveBinaryFile(name: string, mime: string, base64OrText: { base64?: string; text?: string }): Promise<boolean> {
    const safeName = (name || 'file.bin').replace(/[\\/:*?"<>|]+/g, '_');
    const safeMime = mime || 'application/octet-stream';
    if (this.bridge && this.supports('data.save')) {
      try {
        await this.bridge.native('data.save', {
          name: safeName,
          mime: safeMime,
          ...(base64OrText.base64 ? { base64: base64OrText.base64 } : { text: base64OrText.text ?? '' }),
        });
        return true;
      } catch (e) {
        if (e instanceof BridgeError && e.code === 'cancelled') return false;
        throw e;
      }
    }
    if (typeof document !== 'undefined') {
      const blob = base64OrText.base64
        ? new Blob([mediaBase64ToBytes(base64OrText.base64).buffer as ArrayBuffer], { type: safeMime })
        : new Blob([base64OrText.text ?? ''], { type: safeMime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = safeName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      return true;
    }
    return false;
  }

  /** 在内置悬浮轻浏览器窗口打开视频或文档链接（支持边聊边看） */
  openMediaInFloatingBrowser(url: string, title?: string): void {
    const clean = url.trim();
    if (!clean) return;
    void this.openBrowser({ url: clean, title, mode: 'floating', forceMode: true })
      .catch((e) => this.toast(this.errorText(e), 'error'));
  }

  // ------------------------------------------------------------ v2.0 宿主能力总线（供插件面板与微应用调用）

  async pluginKvClear(pluginId: string): Promise<void> {
    const keys = await this.pluginKvKeys(pluginId);
    for (const k of keys) await this.pluginKvDel(pluginId, k);
  }

  /** 插件轻量结构化集合存储（支持 list / get / insert / update / remove / query，按插件 ID 严格隔离） */
  async pluginCollectionOp(
    pluginId: string,
    col: string,
    op: string,
    payload: { id?: string; doc?: Record<string, unknown>; patch?: Record<string, unknown>; filter?: Record<string, unknown> } = {},
  ): Promise<unknown> {
    const safeCol = String(col || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'default';
    const kvKey = `__col:${safeCol}`;
    const runOp = async (): Promise<unknown> => {
      const raw = await this.pluginKvGet(pluginId, kvKey);
      const list: Array<Record<string, unknown>> = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];

      if (op === 'list') return list;
      if (op === 'get') return list.find((x) => String(x.id) === String(payload.id ?? '')) ?? null;
      if (op === 'query') {
        const f = payload.filter ?? {};
        const entries = Object.entries(f);
        if (!entries.length) return list;
        return list.filter((row) =>
          entries.every(([k, v]) => {
            const cur = row[k];
            if (typeof v === 'string' && typeof cur === 'string') return cur.toLowerCase().includes(v.toLowerCase());
            return cur === v;
          }),
        );
      }
      if (op === 'insert') {
        const doc = { ...(payload.doc ?? {}), id: String(payload.doc?.id || newId('row')), _at: Date.now() };
        const next = [...list, doc].slice(-500);
        await this.pluginKvSet(pluginId, kvKey, next);
        return doc;
      }
      if (op === 'update') {
        const targetId = String(payload.id ?? '');
        let updated: Record<string, unknown> | null = null;
        const next = list.map((row) => {
          if (String(row.id) !== targetId) return row;
          updated = { ...row, ...(payload.patch ?? {}), id: row.id, _updatedAt: Date.now() };
          return updated;
        });
        if (!updated) return null;
        await this.pluginKvSet(pluginId, kvKey, next);
        return updated;
      }
      if (op === 'remove') {
        const targetId = String(payload.id ?? '');
        const next = list.filter((row) => String(row.id) !== targetId);
        await this.pluginKvSet(pluginId, kvKey, next);
        return { removed: list.length - next.length };
      }
      throw new Error(`未知集合操作：${op}`);
    };

    // 写操作按 (pluginId, col) 走 FIFO 串行锁，防止同轮 Promise.all 多笔写入互相覆盖
    if (op === 'insert' || op === 'update' || op === 'remove') {
      const lockKey = `${pluginId}:${safeCol}`;
      const prev = this.colLocks.get(lockKey) ?? Promise.resolve();
      const job = prev.catch(() => undefined).then(runOp);
      this.colLocks.set(lockKey, job);
      try {
        return await job;
      } finally {
        if (this.colLocks.get(lockKey) === job) this.colLocks.delete(lockKey);
      }
    }
    return await runOp();
  }

  /** 插件内部借用宿主已配置的大模型做推理（Key 永不离开宿主） */
  async pluginAiComplete(req: {
    prompt?: string;
    messages?: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
    system?: string;
    maxTokens?: number;
    modelRef?: { providerId: string; modelId: string } | null;
  }): Promise<{ text: string; model: string }> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    const resolved =
      (req.modelRef?.providerId && req.modelRef?.modelId
        ? resolveActiveModel(this.state.settings, req.modelRef)
        : null) ?? resolveActiveModel(this.state.settings);
    if (!resolved) throw new Error('尚未配置对话模型');
    const wire: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
    if (req.system?.trim()) wire.push({ role: 'system', content: req.system.trim() });
    if (Array.isArray(req.messages) && req.messages.length) {
      for (const m of req.messages) {
        if ((m.role === 'system' || m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string') {
          wire.push({ role: m.role, content: m.content });
        }
      }
    } else if (req.prompt?.trim()) {
      wire.push({ role: 'user', content: req.prompt.trim() });
    }
    if (!wire.length) throw new Error('缺少 prompt 或 messages');
    const r = await this.runProviderChat(
      resolved.provider,
      resolved.model,
      'off',
      wire,
      { timeoutMs: 60_000 },
      {
        ...(req.maxTokens ? { maxTokens: Math.min(8192, Math.max(64, req.maxTokens)) } : {}),
        notifySwitch: false,
      },
    );
    return { text: r.text, model: resolved.model.id };
  }

  /**
   * 提示词润色：借用宿主已配置模型把草稿重写得更清晰/具体。
   * 走与翻译同构的一次性调用（thinking 关闭、60s 超时、notifySwitch:false）。
   * 支持多轮串行迭代（上一轮结果作下一轮输入）与可选专用模型：
   * modelRef 留空则跟随当前会话/全局模型。结果清洗见 runPolishRounds。
   */
  async polishText(req: {
    text: string;
    direction?: PolishDirection;
    iterations?: number;
    modelRef?: { providerId: string; modelId: string } | null;
  }): Promise<string[]> {
    return await runPolishRounds(
      {
        aiComplete: async (prompt, system, maxTokens) =>
          (await this.pluginAiComplete({ prompt, system, maxTokens, modelRef: req.modelRef ?? null })).text,
      },
      { text: req.text, direction: req.direction, iterations: req.iterations },
    );
  }

  /** 插件借用宿主独立视觉模型识图（支持 dataUrl / temp:... / gallery:<id> / https://...） */
  async pluginAiVision(req: {
    prompt?: string;
    image?: string;
    tempPath?: string;
    path?: string;
  }): Promise<{ text: string; model: string; label: string }> {
    const rawPath = String(req.image || req.tempPath || req.path || '').trim();
    if (!rawPath) throw new Error('请提供图片路径或 dataUrl（image / tempPath）');
    return await runVisionLook(
      {
        getSettings: () => this.state.settings,
        relay: (r) => this.relay(r),
        tempKv: this.tempKv(),
        getGalleryItems: () => this.state.galleryItems,
      },
      { path: rawPath, prompt: req.prompt?.trim() || undefined },
    );
  }

  // ------------------------------------------------------------ 多语翻译（偏好 / 快捷浮卡 / 整页翻译）

  private quickTranslateSeq = 0;
  private browserTranslateAbort: AbortController | null = null;

  getTranslateDeps(): TranslateDeps {
    return {
      kv: {
        get: (k) => this.pluginKvGet(TRANSLATE_NS, k),
        set: (k, v) => this.pluginKvSet(TRANSLATE_NS, k, v),
        keys: () => this.pluginKvKeys(TRANSLATE_NS),
      },
      relay: (req) => this.relay(req),
      aiComplete: async (prompt, system, maxTokens = 2048) => {
        const tr = this.state.settings.translate;
        const modelRef = tr.providerId && tr.modelId ? { providerId: tr.providerId, modelId: tr.modelId } : null;
        return (await this.pluginAiComplete({ prompt, system, maxTokens, modelRef })).text;
      },
      getDefaults: () => ({
        defaultTarget: this.state.settings.translate.defaultTarget,
        engine: this.state.settings.translate.engine,
      }),
      translatePage: async ({ url, to }) => {
        const clean = (url || '').trim();
        let targetUrl = clean;
        if (!clean || clean === 'current') {
          if (this.supports('browser.translate')) {
            const count = await this.translateActiveBrowserPage({ to });
            return count > 0 ? `已启动轻浏览器整页翻译，共处理 ${count} 个段落。` : '当前轻浏览器没有可翻译的新段落。';
          }
          if (!this.state.webBrowser.url) {
            throw new Error('当前没有已打开的轻浏览器网页');
          }
          targetUrl = this.state.webBrowser.url;
        }
        // 不再弹出工作台上拉面板，直接在 AI 对话中内嵌多语翻译卡片并自动开始译页
        return {
          text: `已在对话中内嵌打开网页双语翻译（${targetUrl}）并开始整页翻译。`,
          card: {
            kind: 'panel',
            title: '网页双语翻译',
            data: {
              panelId: 'translate',
              initialData: { url: targetUrl, autoRun: true, autoRunAt: Date.now(), ...(to ? { to } : {}) },
            },
          },
        };
      },
    };
  }

  async translateText(
    text: string,
    opts?: { from?: string; to?: string; engine?: 'auto' | 'llm' | 'baidu'; saveHistory?: boolean },
  ): Promise<TranslateHistoryItem> {
    return await runTranslate(this.getTranslateDeps(), {
      text,
      from: opts?.from,
      to: opts?.to,
      engine: opts?.engine,
      saveHistory: opts?.saveHistory,
    });
  }

  openQuickTranslate(
    text: string,
    opts?: { to?: string; source?: QuickTranslateState['source'] },
  ): void {
    const clean = text.trim();
    if (!clean) return;
    const id = ++this.quickTranslateSeq;
    const to = opts?.to || this.state.settings.translate.defaultTarget || 'auto';
    this.store.set({
      quickTranslate: {
        id,
        text: clean,
        to,
        dst: '',
        loading: true,
        error: '',
        source: opts?.source ?? 'selection',
      },
    });
    void this.runQuickTranslateJob(id, clean, to);
  }

  retranslateQuick(to: string): void {
    const cur = this.state.quickTranslate;
    if (!cur) return;
    const id = ++this.quickTranslateSeq;
    this.store.set({
      quickTranslate: { ...cur, id, to, loading: true, error: '' },
    });
    void this.runQuickTranslateJob(id, cur.text, to);
  }

  closeQuickTranslate(): void {
    this.quickTranslateSeq += 1;
    this.store.set({ quickTranslate: null });
  }

  private async runQuickTranslateJob(id: number, text: string, to: string): Promise<void> {
    try {
      const r = await this.translateText(text, { to, saveHistory: true });
      if (this.state.quickTranslate?.id !== id) return;
      this.store.set({
        quickTranslate: {
          ...this.state.quickTranslate,
          dst: r.dst,
          engine: r.engine,
          resolvedTo: r.to,
          loading: false,
          error: '',
        },
      });
    } catch (e) {
      if (this.state.quickTranslate?.id !== id) return;
      this.store.set({
        quickTranslate: {
          ...this.state.quickTranslate,
          loading: false,
          error: this.errorText(e),
        },
      });
    }
  }

  /** 翻译指定 URL 的网页正文，返回双语对照段落列表（网页版与翻译面板通用） */
  async translateUrlPage(
    rawUrl: string,
    opts?: {
      to?: string;
      onProgress?: (done: number, total: number, items: BatchTranslateResult[]) => void;
    },
  ): Promise<{ title: string; url: string; to: string; engine: 'llm' | 'baidu'; items: BatchTranslateResult[] }> {
    let url = rawUrl.trim();
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    const res = await this.relay({
      url,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
      },
      timeoutMs: 20_000,
    });
    if (!res.ok) throw new Error(`抓取网页失败（HTTP ${res.status}）`);
    const html = await res.text();
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const title = (titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '') || url;
    const plain = htmlToText(html, 24_000);
    const blocks = splitReadableBlocks(plain, 45);
    if (!blocks.length) throw new Error('该网页未提取到可翻译的正文段落');
    const acc: BatchTranslateResult[] = [];
    const { results, to, engine } = await runTranslateBatch(this.getTranslateDeps(), blocks, {
      to: opts?.to,
      onBatchDone: (batch) => {
        acc.push(...batch);
        opts?.onProgress?.(acc.length, blocks.length, [...acc]);
      },
    });
    const order = new Map(blocks.map((b, i) => [b.id, i]));
    results.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    return { title, url, to, engine, items: results };
  }

  /** 主动请求原生轻浏览器提取正文并执行整页翻译 */
  async translateActiveBrowserPage(opts?: { to?: string; mode?: 'bilingual' | 'replace' }): Promise<number> {
    if (!this.bridge || !this.supports('browser.translate')) {
      throw new Error('当前环境不支持原生轻浏览器整页翻译');
    }
    const mode = opts?.mode ?? this.state.settings.translate.pageMode;
    const extracted = await this.bridge.native<{ ok?: boolean; blocks?: BatchTranslateItem[]; error?: string }>('browser.translate', {
      op: 'extract',
      skipCode: this.state.settings.translate.skipCode,
    });
    const blocks = Array.isArray(extracted?.blocks) ? extracted.blocks : [];
    if (!blocks.length) return 0;
    await this.translateBrowserPageBlocks(blocks, { to: opts?.to, mode });
    return blocks.length;
  }

  private async translateBrowserPageBlocks(
    blocks: BatchTranslateItem[],
    opts?: { to?: string; mode?: 'bilingual' | 'replace' },
  ): Promise<void> {
    if (!this.bridge || !blocks.length) return;
    this.browserTranslateAbort?.abort();
    const ac = new AbortController();
    this.browserTranslateAbort = ac;
    const mode = opts?.mode ?? this.state.settings.translate.pageMode;
    let done = 0;
    try {
      await runTranslateBatch(this.getTranslateDeps(), blocks, {
        to: opts?.to,
        signal: ac.signal,
        onBatchDone: (batch) => {
          done += batch.length;
          const payloadItems = batch
            .filter((x) => !x.skipped && x.dst && x.dst !== x.src)
            .map((x) => ({ id: x.id, translated: x.dst }));
          if (payloadItems.length > 0 && this.bridge && !ac.signal.aborted) {
            void this.bridge
              .native('browser.translate', {
                op: 'apply',
                mode,
                done,
                total: blocks.length,
                items: payloadItems,
              })
              .catch(() => {});
          }
        },
      });
      if (!ac.signal.aborted) {
        void this.bridge
          .native('browser.translate', { op: 'done', mode, done, total: blocks.length })
          .catch(() => {});
      }
    } catch (e) {
      if (!ac.signal.aborted) {
        this.toast(`网页翻译失败：${this.errorText(e)}`, 'error');
        void this.bridge.native('browser.translate', { op: 'error' }).catch(() => {});
      }
    }
  }

  /** 浏览器/桌面模式单文件选择回落（无 Android file.pick 时用隐藏 <input type="file"> 读取） */
  private pickFileInBrowser(opts: { accept?: string | string[]; binary?: boolean; maxBytes?: number }): Promise<{
    name: string;
    mime: string;
    size: number;
    bytes: number;
    text?: string;
    base64?: string;
    truncated?: boolean;
  } | null> {
    if (typeof document === 'undefined') {
      return Promise.reject(new Error('当前运行环境不支持选择本机文件'));
    }
    const maxBytes = Math.max(4096, Math.min(8 * 1024 * 1024, Number(opts.maxBytes) || 8 * 1024 * 1024));
    return new Promise((resolve, reject) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.style.display = 'none';
      if (Array.isArray(opts.accept) && opts.accept.length) input.accept = opts.accept.join(',');
      else if (typeof opts.accept === 'string' && opts.accept.trim()) input.accept = opts.accept.trim();

      let done = false;
      const cleanup = () => {
        window.removeEventListener('focus', onFocus);
        input.remove();
      };
      const finish = (val: Awaited<ReturnType<typeof this.pickFileInBrowser>>) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(val);
      };
      const onFocus = () => {
        // 浏览器取消文件框时不触发 change，短暂延迟后判定取消
        window.setTimeout(() => {
          if (!done && (!input.files || input.files.length === 0)) finish(null);
        }, 400);
      };
      input.addEventListener('change', () => {
        const file = input.files?.[0];
        if (!file) {
          finish(null);
          return;
        }
        if (file.size > maxBytes) {
          done = true;
          cleanup();
          reject(new Error(`所选文件超过 ${Math.round(maxBytes / 1024 / 1024)}MB 读取上限：${file.name}`));
          return;
        }
        const mime = file.type || 'application/octet-stream';
        const looksText =
          !opts.binary &&
          (mime.startsWith('text/') ||
            mime.includes('json') ||
            mime.includes('xml') ||
            mime.includes('csv') ||
            mime.includes('javascript') ||
            /\.(txt|md|csv|tsv|json|xml|html|css|js|ts|log|yaml|yml|ini)$/i.test(file.name));
        void file
          .arrayBuffer()
          .then((buf) => {
            const bytes = new Uint8Array(buf);
            if (looksText) {
              finish({
                name: file.name,
                mime,
                size: file.size,
                bytes: bytes.byteLength,
                text: new TextDecoder('utf-8', { fatal: false }).decode(bytes),
                truncated: false,
              });
            } else {
              finish({
                name: file.name,
                mime,
                size: file.size,
                bytes: bytes.byteLength,
                base64: mediaBytesToBase64(bytes),
                truncated: false,
              });
            }
          })
          .catch((err) => {
            done = true;
            cleanup();
            reject(err);
          });
      });
      document.body.appendChild(input);
      window.addEventListener('focus', onFocus);
      input.click();
    });
  }

  /** 插件访问手机文件体系（单文件选择 / SAF 授权文件夹 / temp: 临时文件空间 / 二进制与文本保存） */
  async pluginFilesOp(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.bridge) throw new Error('桥尚未就绪');

    if (op === 'pick') {
      const accept = Array.isArray(args.accept)
        ? (args.accept as unknown[]).map((x) => String(x)).filter(Boolean)
        : typeof args.accept === 'string' && args.accept.trim()
          ? args.accept.trim()
          : undefined;
      const binary = args.binary === true;
      const maxBytes = typeof args.maxBytes === 'number' ? args.maxBytes : undefined;
      if (this.supports('file.pick')) {
        try {
          return await this.bridge.native<{
            name: string;
            mime: string;
            size: number;
            bytes: number;
            text?: string;
            base64?: string;
            truncated?: boolean;
          }>('file.pick', {
            ...(accept !== undefined ? { accept } : {}),
            binary,
            ...(maxBytes !== undefined ? { maxBytes } : {}),
          });
        } catch (e) {
          if (e instanceof BridgeError && e.code === 'cancelled') return null;
          throw e;
        }
      }
      return await this.pickFileInBrowser({ accept, binary, maxBytes });
    }

    if (op === 'save') {
      const name = String(args.name || 'export.txt').replace(/[\\/:*?"<>|]+/g, '_');
      const mime = String(args.mime || (args.base64 ? 'application/octet-stream' : 'text/plain'));
      const saved = await this.saveBinaryFile(
        name,
        mime,
        typeof args.base64 === 'string' && args.base64
          ? { base64: args.base64 }
          : { text: String(args.text ?? args.content ?? '') },
      );
      return { ok: saved, name };
    }

    // SAF 授权文件夹操作
    if (op === 'saf.pick') {
      return await this.bridge.native<{ uri: string }>('saf.pick');
    }
    if (op === 'saf.list') {
      return await this.bridge.native<{ uri?: string; files: Array<{ docId?: string; name: string; mime?: string; size: number; mtime?: number; dir: boolean }> }>('saf.list');
    }
    if (op === 'saf.read') {
      const name = String(args.name ?? args.path ?? args.docId ?? '').trim();
      if (!name) throw new Error('缺少文件名 name');
      const binary = args.binary === true;
      return await this.bridge.native<{ name: string; mime?: string; bytes?: number; truncated?: boolean; text?: string; base64?: string }>('saf.read', {
        name,
        path: name,
        binary,
      });
    }
    if (op === 'saf.write') {
      const name = String(args.name ?? '').trim();
      if (!name) throw new Error('缺少文件名 name');
      const base64 = typeof args.base64 === 'string' ? args.base64.trim() : '';
      const text = typeof args.text === 'string' ? args.text : '';
      const mime = String(args.mime || (base64 ? 'application/octet-stream' : 'text/plain'));
      return await this.bridge.native<{ name: string; bytes: number }>('saf.write', {
        name,
        mime,
        ...(base64 ? { base64 } : { text }),
      });
    }
    if (op === 'saf.delete') {
      const name = String(args.name ?? args.docId ?? '').trim();
      if (!name) throw new Error('缺少文件名 name');
      return await this.bridge.native<{ deleted: boolean; name: string }>('saf.delete', { name });
    }

    // temp: 临时文件空间操作（与对话上传附件、AI 生成 Excel/媒体直接互通）
    if (op === 'temp.list') {
      const filter = (args.filter && typeof args.filter === 'object' ? args.filter : args) as {
        q?: string;
        kind?: 'image' | 'text' | 'other' | '';
        limit?: number;
      };
      return await listTempFiles(this.tempKv(), {
        q: typeof filter.q === 'string' ? filter.q : undefined,
        kind: filter.kind === 'image' || filter.kind === 'text' || filter.kind === 'other' ? filter.kind : undefined,
        limit: typeof filter.limit === 'number' ? filter.limit : 50,
      });
    }
    if (op === 'temp.read') {
      const path = String(args.path ?? args.name ?? '').trim();
      if (!path) throw new Error('缺少临时文件路径 path');
      const res = await readTempFile(this.tempKv(), path);
      if (!res) return null;
      return {
        meta: res.meta,
        text: res.content.text,
        base64: res.content.data,
        mime: res.content.mime,
      };
    }
    if (op === 'temp.write') {
      const name = String(args.name || '').trim() || 'file.txt';
      const base64 = typeof args.base64 === 'string' ? args.base64 : typeof args.data === 'string' ? args.data : undefined;
      const text = typeof args.text === 'string' ? args.text : undefined;
      if (base64 === undefined && text === undefined) throw new Error('请提供 text 或 base64/data 内容');
      const meta = await saveTempFile(this.tempKv(), {
        ...(typeof args.path === 'string' && args.path.trim() ? { path: args.path.trim() } : {}),
        name,
        mime: typeof args.mime === 'string' ? args.mime : undefined,
        ...(base64 !== undefined ? { data: base64 } : { text: text ?? '' }),
        source: 'ai',
        sessionId: this.state.sessionId ?? undefined,
      });
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:temp-files-changed'));
      return meta;
    }
    if (op === 'temp.delete') {
      const path = String(args.path ?? args.name ?? '').trim();
      if (!path) throw new Error('缺少临时文件路径 path');
      const ok = await deleteTempFile(this.tempKv(), path);
      if (ok && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:temp-files-changed'));
      return { ok };
    }

    throw new Error(`不支持的文件操作：${op}`);
  }

  /** 插件调用宿主 Excel 表格解析/生成与拍照能力（复用无死锁纯 TS 表格引擎） */
  async pluginMediaOp(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (op === 'takePhoto') {
      const att = await this.takePhoto();
      const part = att.part;
      const mime = part.mime || 'image/jpeg';
      const name = part.name || 'photo.jpg';
      const base64 = part.data ?? '';
      const size = 'size' in part && typeof part.size === 'number' ? part.size : Math.round((base64.length * 3) / 4);
      let tempPath: string | undefined;
      if (base64) {
        const meta = await saveTempFile(this.tempKv(), {
          name,
          mime,
          data: base64,
          source: 'upload',
          sessionId: this.state.sessionId ?? undefined,
        }).catch(() => null);
        if (meta) {
          tempPath = meta.path;
          if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:temp-files-changed'));
        }
      }
      return {
        name,
        mime,
        size,
        dataUrl: base64 ? `data:${mime};base64,${base64}` : '',
        base64,
        ...(tempPath ? { tempPath } : {}),
      };
    }

    if (op === 'parseSheet') {
      let rawBase64 = typeof args.base64 === 'string' ? args.base64.trim() : '';
      let rawText = typeof args.text === 'string' ? args.text : undefined;
      let fileName = typeof args.name === 'string' ? args.name.trim() : '';
      if (!rawBase64 && rawText === undefined && typeof args.tempPath === 'string' && args.tempPath.trim()) {
        const found = await readTempFile(this.tempKv(), args.tempPath.trim());
        if (!found) throw new Error(`找不到临时文件：${args.tempPath}`);
        fileName = fileName || found.meta.name;
        if (found.content.data) rawBase64 = found.content.data;
        else if (found.content.text !== undefined) rawText = found.content.text;
      }
      if (rawBase64) {
        const bytes = mediaBase64ToBytes(rawBase64);
        // ZIP 魔数 PK\x03\x04 走 .xlsx 解析，否则尝试当 UTF-8 CSV/TSV 解析
        if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
          const sheets = await parseXlsxBytes(bytes);
          return { format: 'xlsx', sheets };
        }
        const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        const sep = /\.tsv$/i.test(fileName) ? '\t' : ',';
        const sh = parseDelimitedTable(decoded, sep);
        if (fileName) sh.name = fileName.replace(/\.(csv|tsv)$/i, '') || 'Sheet1';
        return { format: sep === '\t' ? 'tsv' : 'csv', sheets: [sh] };
      }
      if (rawText !== undefined) {
        const sep = /\.tsv$/i.test(fileName) ? '\t' : ',';
        const sh = parseDelimitedTable(rawText, sep);
        if (fileName) sh.name = fileName.replace(/\.(csv|tsv)$/i, '') || 'Sheet1';
        return { format: sep === '\t' ? 'tsv' : 'csv', sheets: [sh] };
      }
      throw new Error('parseSheet 需要提供 base64、text 或 tempPath');
    }

    if (op === 'buildSheet') {
      const rawSheets: SheetTabData[] = Array.isArray(args.sheets) && args.sheets.length
        ? (args.sheets as Array<Record<string, unknown>>).map((s, idx) => ({
            name: String(s?.name || `Sheet${idx + 1}`),
            headers: Array.isArray(s?.headers) ? s.headers.map((x) => String(x ?? '')) : [],
            rows: Array.isArray(s?.rows)
              ? (s.rows as unknown[]).map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')) : [String(r ?? '')]))
              : [],
          }))
        : [
            {
              name: String(args.sheetName || 'Sheet1'),
              headers: Array.isArray(args.headers) ? args.headers.map((x) => String(x ?? '')) : [],
              rows: Array.isArray(args.rows)
                ? (args.rows as unknown[]).map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')) : [String(r ?? '')]))
                : [],
            },
          ];
      if (!rawSheets.some((s) => s.headers.length || s.rows.length)) {
        throw new Error('buildSheet 至少需要提供 headers/rows 或 sheets 数据');
      }
      const format = args.format === 'csv' ? 'csv' : 'xlsx';
      const baseName = String(args.filename || 'table').replace(/\.(xlsx|csv)$/i, '').replace(/[\\/:*?"<>|]+/g, '_') || 'table';
      const filename = `${baseName}.${format}`;
      const mime = format === 'csv' ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      let base64 = '';
      let text: string | undefined;
      let byteLength = 0;
      if (format === 'csv') {
        text = sheetToCsv(rawSheets[0]);
        const bytes = new TextEncoder().encode(text);
        byteLength = bytes.byteLength;
        base64 = mediaBytesToBase64(bytes);
      } else {
        const bytes = await buildXlsxBytes(rawSheets);
        byteLength = bytes.byteLength;
        base64 = mediaBytesToBase64(bytes);
      }
      let tempPath: string | undefined;
      if (args.saveToTemp === true) {
        const meta = await saveTempFile(this.tempKv(), {
          name: filename,
          mime,
          ...(text !== undefined ? { text } : { data: base64 }),
          source: 'ai',
          sessionId: this.state.sessionId ?? undefined,
        });
        tempPath = meta.path;
        if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:temp-files-changed'));
      }
      return { filename, mime, format, bytes: byteLength, base64, ...(text !== undefined ? { text } : {}), ...(tempPath ? { tempPath } : {}) };
    }

    throw new Error(`不支持的媒体动作：${op}`);
  }

  /** 插件调用手机原生能力（统一受控出口） */
  async pluginDeviceOp(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.bridge) throw new Error('桥尚未就绪');
    if (op === 'info') return await this.bridge.device();
    if (op === 'location') {
      let p: { latitude: number; longitude: number; accuracy?: number; stale?: boolean };
      try {
        p = await this.bridge.native<typeof p>('location.get');
      } catch (e) {
        if (e instanceof BridgeError && e.code === 'permission' && this.bridge.kind === 'shell') {
          const r = await this.bridge.native<{ granted?: boolean }>('permission.request', { permission: 'location' });
          if (!r?.granted) throw new Error('用户没有授予定位权限');
          p = await this.bridge.native<typeof p>('location.get');
        } else {
          throw e;
        }
      }
      if (typeof p?.latitude !== 'number' || typeof p?.longitude !== 'number') {
        throw new Error('没拿到有效的位置');
      }
      const accuracy = Math.round(p.accuracy ?? 0);
      return {
        latitude: p.latitude,
        longitude: p.longitude,
        accuracy,
        coord: 'WGS84',
        stale: Boolean(p.stale),
        text: `当前位置：纬度 ${p.latitude}，经度 ${p.longitude}（精度约 ${accuracy} 米，WGS-84）`,
      };
    }
    if (op === 'clipboard.read') return await this.bridge.native<{ text?: string }>('clipboard.read');
    if (op === 'clipboard.write') {
      const text = String(args.text ?? '');
      if (!text) throw new Error('缺少文本');
      await this.bridge.native('clipboard.write', { text });
      return { ok: true };
    }
    if (op === 'notify') {
      const cap = this.state.caps.find((c) => c.id === 'notify');
      const tool = cap?.tools.find((t) => t.name === 'notify');
      if (!tool) throw new Error('通知能力不可用');
      return await tool.run({ title: String(args.title || 'Polaris'), text: String(args.text || args.title || '新提醒') });
    }
    if (op === 'vibrate') {
      const payload = Array.isArray(args.pattern)
        ? { pattern: args.pattern }
        : { ms: Math.min(2000, Math.max(50, Number(args.ms) || 200)) };
      await this.bridge.native('vibrate', payload);
      return { ok: true };
    }
    if (op === 'speak') {
      const text = String(args.text ?? '').trim();
      if (!text) throw new Error('缺少朗读文本');
      await this.bridge.native('speak', { text });
      return { ok: true };
    }
    if (op === 'openUrl') {
      const url = String(args.url ?? '').trim();
      if (!/^(https?|mailto|tel):/i.test(url)) throw new Error('仅支持 http/https/mailto/tel 链接');
      await this.bridge.native('open.url', { url });
      return { ok: true };
    }
    if (op === 'share') {
      const title = String(args.title || '分享');
      const text = [String(args.text || '').trim(), String(args.url || '').trim()].filter(Boolean).join('\n');
      if (!text) throw new Error('缺少分享内容 text 或 url');
      await this.bridge.native('share.content', { title, text });
      return { ok: true };
    }
    if (op === 'battery') {
      return await this.bridge.native('battery.info');
    }
    if (op === 'network') {
      return await this.bridge.native('network.info');
    }
    if (op === 'hardware') {
      const action = String(args.action ?? '').trim();
      if (!action) throw new Error('缺少硬件动作 action');
      const rest = { ...args };
      delete rest.op;
      return await this.invokePluginTool(undefined, 'phone_hardware', { ...rest, action });
    }
    if (op === 'sensors') {
      const action = String(args.action ?? 'read').trim();
      const rest = { ...args };
      delete rest.op;
      return await this.invokePluginTool(undefined, 'phone_sensors', { ...rest, action });
    }
    if (op === 'schedule') {
      const action = String(args.action ?? '').trim();
      if (!action) throw new Error('缺少日程动作 action');
      const rest = { ...args };
      delete rest.op;
      return await this.invokePluginTool(undefined, 'phone_schedule', { ...rest, action });
    }
    if (op === 'saveFile') {
      const name = String(args.name || 'export.txt').replace(/[\\/:*?"<>|]+/g, '_');
      const base64 = typeof args.base64 === 'string' && args.base64.trim() ? args.base64.trim() : '';
      const mime = String(args.mime || (base64 ? 'application/octet-stream' : 'text/plain'));
      const saved = await this.saveBinaryFile(name, mime, base64 ? { base64 } : { text: String(args.text ?? '') });
      return { ok: saved, name };
    }
    throw new Error(`不支持的设备动作：${op}`);
  }

  /** 将应用架中的 HTML 小应用一键升级为持久化热部署插件（自动进入工作台独立标签） */
  async upgradeArtifactToPlugin(appId: string): Promise<{ ok: boolean; pluginId?: string; error?: string }> {
    const art = this.state.artifacts.find((a) => a.id === appId);
    if (!art) return { ok: false, error: '找不到该应用' };
    const slug = `app_${art.id.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 18) || 'custom'}`;
    const res = await this.deployPlugin(
      {
        id: slug,
        name: art.title.slice(0, 20),
        version: `${art.version}.0.0`,
        description: `由 HTML 应用「${art.title}」升级为独立插件`,
        permissions: ['ai', 'media', 'net', 'host'],
        tools: [],
      },
      { 'index.html': art.html },
    );
    if (!res.ok || !res.manifest) return { ok: false, error: res.error || '升级失败' };
    this.toast(`已升级为独立插件「${res.manifest.name}」`, 'info');
    return { ok: true, pluginId: res.manifest.id };
  }

  /** 导出单个完整插件包（manifest + 静态文件 + 可选私有 KV/Collection 数据备份） */
  async exportPluginBundle(pluginId: string, opts?: { includeData?: boolean }): Promise<string> {
    const manifest = this.state.plugins.find((p) => p.id === pluginId);
    if (!manifest) throw new Error(`找不到插件 ${pluginId}`);
    const files = await this.getPluginFiles(pluginId);
    let kvData: Record<string, unknown> | undefined;
    if (opts?.includeData) {
      const keys = await this.pluginKvKeys(pluginId);
      if (keys.length) {
        kvData = {};
        for (const k of keys) kvData[k] = await this.pluginKvGet(pluginId, k);
      }
    }
    return JSON.stringify(
      {
        format: 'polaris-phone-plugin-bundle',
        version: 2,
        manifest,
        ...(Object.keys(files).length ? { files } : {}),
        ...(kvData && Object.keys(kvData).length ? { kv: kvData } : {}),
      },
      null,
      2,
    );
  }

  /** 导入单个完整插件包（自动兼容纯 manifest JSON 与 v2 bundle 包，并支持恢复备份数据） */
  async importPluginBundle(raw: string): Promise<{ ok: boolean; manifest?: PluginManifest; error?: string }> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: '不是合法 JSON' };
    }
    if (parsed && typeof parsed === 'object' && (parsed as { format?: string }).format === 'polaris-phone-plugin-bundle') {
      const b = parsed as { manifest?: Record<string, unknown>; files?: Record<string, string>; kv?: Record<string, unknown> };
      const taggedManifest =
        b.manifest && typeof b.manifest === 'object' ? { ...b.manifest, source: 'import' as const } : b.manifest;
      const res = await this.deployPlugin(taggedManifest, b.files);
      if (res.ok && res.manifest && b.kv && typeof b.kv === 'object') {
        for (const [k, v] of Object.entries(b.kv)) {
          await this.pluginKvSet(res.manifest.id, k, v).catch(() => {});
        }
      }
      return res;
    }
    const tagged =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? { ...(parsed as Record<string, unknown>), source: 'import' as const }
        : parsed;
    return this.installPlugin(tagged);
  }

  // ------------------------------------------------------------ 共视可玩带学模式

  private studyKv() {
    return {
      get: (k: string) => this.pluginKvGet(STUDY_NS, k),
      set: (k: string, v: unknown) => this.pluginKvSet(STUDY_NS, k, v),
      del: (k: string) => this.pluginKvDel(STUDY_NS, k),
      keys: () => this.pluginKvKeys(STUDY_NS),
    };
  }

  private async ensureStudySession(topic?: string): Promise<string> {
    let sid = this.state.sessionId;
    if (!sid && this.repo) {
      const doc = createSession(topic ? `带学 · ${topic.slice(0, 18)}` : '互动带学');
      doc.studyMode = true;
      await this.repo.put(doc);
      sid = doc.id;
      this.kv.set(LAST_KEY, sid);
      const nextSessions = await this.repo.list();
      let persistedWindowed: string[] | null = null;
      this.store.set((s) => {
        const nextWindowed = this.computeOpenInWindowIds(s, sid!);
        if (nextWindowed !== s.windowedSessionIds) persistedWindowed = nextWindowed;
        const emptyMsgs: Msg[] = [];
        return {
          sessionId: sid,
          messages: emptyMsgs,
          sessions: nextSessions,
          studyActive: true,
          windowedSessionIds: nextWindowed,
          messagesBySession: this.pruneMessageCache({ ...s.messagesBySession, [sid!]: emptyMsgs }, nextWindowed, sid!),
        };
      });
      if (persistedWindowed) this.persistWindowedSessions(persistedWindowed);
      return sid;
    }
    if (sid && this.repo) {
      const doc = await this.repo.get(sid);
      if (doc && !doc.studyMode) {
        doc.studyMode = true;
        await this.repo.put(doc);
        this.store.set({ sessions: await this.repo.list(), studyActive: true });
      }
    }
    return sid || 'ephemeral';
  }

  toggleStudyMode(on?: boolean): void {
    const next = typeof on === 'boolean' ? on : !this.state.studyActive;
    const sid = this.state.sessionId;
    this.store.set({ studyActive: next });
    if (sid && this.repo) {
      void this.repo.get(sid).then(async (doc) => {
        if (!doc) return;
        doc.studyMode = next || undefined;
        await this.repo!.put(doc);
        this.store.set({ sessions: await this.repo!.list() });
      });
    }
    if (!next) this.toast('已回到普通对话', 'info');
  }

  async startStudySession(topic?: string, style?: StudyStyle): Promise<void> {
    if (style && style !== this.state.settings.study.style) {
      this.updateSettings({ study: { ...this.state.settings.study, style } });
    }
    this.closePanelHub();
    const clean = (topic ?? '').trim();
    if (clean) {
      // 先校验模型配置，避免没配模型时留下空垃圾会话
      const resolved = resolveActiveModel(this.state.settings);
      const problem = resolved ? validateProvider(resolved.provider) : '还没有配置模型服务，先去「模型服务」添加一个';
      if (!resolved || problem) {
        this.toast(problem ?? '模型服务配置不完整', 'error');
        this.openSettings('models');
        return;
      }
    }
    if (!this.repo) {
      this.store.set({ studyActive: true });
      return;
    }
    const doc = createSession(clean ? `带学 · ${clean.slice(0, 18)}` : '互动带学');
    doc.studyMode = true;
    await this.repo.put(doc);
    this.kv.set(LAST_KEY, doc.id);
    const initState = createStudyState(doc.id, clean || '自由探索', style ?? this.state.settings.study.style);
    await saveStudyState(this.studyKv(), initState);
    this.store.set((s) => ({
      sessionId: doc.id,
      messages: [],
      turn: null,
      queuedTexts: [],
      novelState: IDLE_NOVEL,
      studyActive: true,
      studyState: initState,
      drawerOpen: false,
      page: 'chat',
      sessions: [
        { id: doc.id, title: doc.title, createdAt: doc.createdAt, updatedAt: doc.updatedAt, count: 0, preview: '', studyMode: true },
        ...s.sessions.filter((x) => x.id !== doc.id),
      ],
    }));
    if (clean) {
      // 自然人话，绝不暴露任何内部工具名或工程 ID
      await this.send(`我想直观搞懂「${clean}」`);
    }
  }

  async selectStudyStageIndex(index: number): Promise<void> {
    const cur = this.state.studyState;
    if (!cur || !cur.stages.length) return;
    const clamped = Math.max(0, Math.min(cur.stages.length - 1, index));
    if (clamped === cur.activeIndex) return;
    const next: StudySessionState = { ...cur, activeIndex: clamped, updatedAt: Date.now() };
    this.store.set({ studyState: next });
    await saveStudyState(this.studyKv(), next);
  }

  /** 静默记录用户在演播台或悬浮交互面板里的操作快照与轨迹（供下一轮 AI 精准感知 + 刷新折叠球微标） */
  async reportStudyTelemetry(snapshot?: Record<string, unknown>, actionText?: string): Promise<void> {
    const badge = deriveBadgeFromTelemetry(snapshot);
    const curFloat = this.state.floatingPanel;
    const nextFloat =
      curFloat && curFloat.open && badge
        ? { ...curFloat, badgeText: badge.text, badgeTone: badge.tone }
        : curFloat;

    const cur = this.state.studyState;
    if (!cur) {
      if (nextFloat !== curFloat) this.store.set({ floatingPanel: nextFloat });
      return;
    }
    const next: StudySessionState = {
      ...cur,
      telemetry: mergeStudyTelemetry(cur.telemetry, snapshot, actionText),
      updatedAt: Date.now(),
    };
    this.store.set(nextFloat !== curFloat ? { studyState: next, floatingPanel: nextFloat } : { studyState: next });
    await saveStudyState(this.studyKv(), next).catch(() => undefined);
  }

  async listStudyTemplates(): Promise<StudyTemplate[]> {
    return loadStudyTemplates(this.studyKv());
  }

  async registerStudyTemplate(input: {
    id: string;
    name: string;
    desc?: string;
    dataHint?: string;
    html: string;
    sampleData?: Record<string, unknown>;
  }): Promise<StudyTemplate> {
    const saved = await upsertStudyTemplate(this.studyKv(), input);
    this.toast(`已保存共享模板「${saved.name}」（对话与演播台通用）`, 'info');
    return saved;
  }

  /** 零延迟用模板 + 纯数据生成交互面板应用（供应用架一键试玩或创建） */
  async instantiatePanelTemplate(
    templateId: string,
    title: string,
    data: Record<string, unknown>,
    opts: { challenge?: string; saveToShelf?: boolean } = {},
  ): Promise<{ html: string; templateId: string; initialData: Record<string, unknown>; artifact?: ArtifactDoc }> {
    const { resolvePanelTemplate } = await import('../core/panel-templates.ts');
    const resolved = await resolvePanelTemplate(this.studyKv(), templateId, title, data, opts.challenge);
    if (opts.saveToShelf) {
      const artifact = await this.saveArtifact({
        title,
        html: resolved.html,
        pinned: true,
        sessionId: this.state.sessionId ?? undefined,
        templateId: resolved.templateId,
        templateData: data,
      });
      this.toast(`已保存到应用架「${artifact.title}」`, 'info');
      return { html: resolved.html, templateId: resolved.templateId, initialData: resolved.initialData, artifact };
    }
    return { html: resolved.html, templateId: resolved.templateId, initialData: resolved.initialData };
  }

  async deleteStudyTemplate(id: string): Promise<void> {
    await removeStudyTemplate(this.studyKv(), id);
    this.toast('已删除自定义模板', 'info');
  }

  /** 确保存在活跃会话供持久化学习状态（但绝不强行切进占半屏的演播室模式） */
  private async ensureActiveSessionOnly(topic?: string): Promise<string> {
    let sid = this.state.sessionId;
    if (!sid && this.repo) {
      const doc = createSession(topic ? topic.slice(0, 22) : '新对话');
      await this.repo.put(doc);
      sid = doc.id;
      this.kv.set(LAST_KEY, sid);
      const nextSessions = await this.repo.list();
      let persistedWindowed: string[] | null = null;
      this.store.set((s) => {
        const nextWindowed = this.computeOpenInWindowIds(s, sid!);
        if (nextWindowed !== s.windowedSessionIds) persistedWindowed = nextWindowed;
        const emptyMsgs: Msg[] = [];
        return {
          sessionId: sid,
          messages: emptyMsgs,
          sessions: nextSessions,
          windowedSessionIds: nextWindowed,
          messagesBySession: this.pruneMessageCache({ ...s.messagesBySession, [sid!]: emptyMsgs }, nextWindowed, sid!),
        };
      });
      if (persistedWindowed) this.persistWindowedSessions(persistedWindowed);
    }
    return sid || 'ephemeral';
  }

  /** 以默认悬浮交互面板打开任意 HTML / 模板 / 仿真关卡（支持折叠为 46px 悬浮球且保活 iframe） */
  async openFloatingInteractivePanel(spec: {
    title: string;
    html: string;
    challenge?: string;
    templateId?: string;
    presetKind?: StudyPresetKind;
    initialData?: Record<string, unknown>;
    appId?: string;
    packId?: string;
    unitId?: string;
    collapsed?: boolean;
  }): Promise<void> {
    const key = newId('fp');
    const panel: FloatingPanelState = {
      open: true,
      collapsed: !!spec.collapsed,
      key,
      panelId: FLOATING_PANEL_ID,
      title: spec.title || '交互面板',
      challenge: spec.challenge,
      html: spec.html,
      templateId: spec.templateId,
      presetKind: spec.presetKind,
      initialData: spec.initialData,
      appId: spec.appId,
      packId: spec.packId,
      unitId: spec.unitId,
    };
    const kv = this.studyKv();
    const sid = await this.ensureActiveSessionOnly(panel.title);
    const existing = (await loadStudyState(kv, sid)) ?? createStudyState(sid, panel.title, this.state.settings.study.style);
    const doc = {
      id: key,
      title: panel.title,
      challenge: panel.challenge,
      presetKind: panel.presetKind,
      templateId: panel.templateId,
      stageData: panel.initialData,
      html: panel.html,
      createdAt: Date.now(),
    };
    const stages = [...existing.stages, doc].slice(-12);
    const nextStudy: StudySessionState = {
      ...existing,
      topic: existing.topic === '自由探索' ? panel.title : existing.topic,
      ...(panel.packId ? { packId: panel.packId } : {}),
      ...(panel.unitId ? { unitId: panel.unitId } : {}),
      stages,
      activeIndex: stages.length - 1,
      totalSteps: Math.max(existing.totalSteps, stages.length),
      telemetry: emptyTelemetry(),
      updatedAt: Date.now(),
    };
    await saveStudyState(kv, nextStudy).catch(() => undefined);
    panelRuntime.unregister(FLOATING_PANEL_ID);
    this.store.set({ floatingPanel: panel, studyState: nextStudy });
  }

  toggleFloatingPanelCollapsed(collapsed?: boolean): void {
    const cur = this.state.floatingPanel;
    if (!cur || !cur.open) return;
    const next = typeof collapsed === 'boolean' ? collapsed : !cur.collapsed;
    if (next === cur.collapsed) return;
    this.store.set({ floatingPanel: { ...cur, collapsed: next } });
  }

  /**
   * inline 模式的交互面板秒开：不入演播室也不弹悬浮窗，把解析好的模板画布
   * 以 html 卡片形式追加到当前会话消息流（与 render_html 的内嵌路径同构，复用 HtmlPreviewCard 渲染）。
   * 唯一写入口走 setSessionMessages，与回退/编辑消息共用同一会话锁纪律。
   */
  private async openInlineInteractiveCard(spec: {
    title: string;
    html: string;
    templateId?: string;
    presetKind?: StudyPresetKind;
    initialData?: Record<string, unknown>;
  }): Promise<void> {
    // 应用架登记一份（与 render_html 的 saveAsApp 默认行为一致，方便回访）
    const saved = await this.saveArtifact({
      title: spec.title,
      html: spec.html,
      pinned: true,
      sessionId: this.state.sessionId ?? undefined,
      templateId: spec.templateId,
      templateData: spec.templateId ? spec.initialData : undefined,
    }).catch(() => null);
    const sid = this.state.sessionId;
    if (!sid || !this.repo) {
      this.toast(saved ? `「${spec.title}」已保存到应用架` : `「${spec.title}」已生成`, 'info');
      return;
    }
    const msg: Msg = {
      id: newId('m'),
      role: 'assistant',
      at: Date.now(),
      content: `已内嵌打开交互面板「${spec.title}」。`,
      tools: [
        {
          id: newId('t'),
          name: 'render_html',
          status: 'done',
          durationMs: 0,
          args: { title: spec.title, ...(spec.templateId ? { templateId: spec.templateId } : {}) },
          card: {
            kind: 'html',
            title: spec.title,
            data: {
              html: spec.html,
              appId: saved?.id,
              saved: true,
              ...(spec.templateId ? { templateId: spec.templateId } : {}),
              ...(spec.initialData ? { initialData: spec.initialData } : {}),
            },
          },
        },
      ],
    };
    await this.withSessionLock(sid, async () => {
      const doc = await this.repo!.get(sid);
      if (!doc) return;
      doc.messages.push(msg);
      doc.updatedAt = Date.now();
      await this.repo!.put(doc);
      this.setSessionMessages(sid, doc.messages);
    });
    this.scheduleAutoBackup('inline-panel');
  }

  closeFloatingInteractivePanel(): void {
    if (!this.state.floatingPanel) return;
    panelRuntime.unregister(FLOATING_PANEL_ID);
    this.store.set({ floatingPanel: null });
  }

  /** 将当前悬浮交互面板无缝提升进演播室分屏（状态、主题包与当前画布零丢失） */
  async promoteFloatingToStudio(specOverride?: {
    title: string;
    html: string;
    challenge?: string;
    templateId?: string;
    presetKind?: StudyPresetKind;
    initialData?: Record<string, unknown>;
    packId?: string;
    unitId?: string;
  }): Promise<void> {
    const src = specOverride ?? this.state.floatingPanel;
    if (!src) {
      this.toggleStudyMode(true);
      return;
    }
    const kv = this.studyKv();
    const sid = await this.ensureStudySession(src.title);
    const existing = (await loadStudyState(kv, sid)) ?? createStudyState(sid, src.title, this.state.settings.study.style);
    const curStage = existing.stages[existing.activeIndex];
    const alreadySame = curStage && curStage.html === src.html && curStage.title === src.title;
    const stages = alreadySame
      ? existing.stages
      : [
          ...existing.stages,
          {
            id: newId('stg'),
            title: src.title,
            challenge: src.challenge,
            presetKind: src.presetKind,
            templateId: src.templateId,
            stageData: src.initialData,
            html: src.html,
            createdAt: Date.now(),
          },
        ].slice(-12);
    const next: StudySessionState = {
      ...existing,
      topic: src.title || existing.topic,
      ...(src.packId ? { packId: src.packId } : {}),
      ...(src.unitId ? { unitId: src.unitId } : {}),
      stages,
      activeIndex: alreadySame ? existing.activeIndex : stages.length - 1,
      totalSteps: Math.max(existing.totalSteps, stages.length),
      updatedAt: Date.now(),
    };
    await saveStudyState(kv, next);
    panelRuntime.unregister(FLOATING_PANEL_ID);
    this.store.set({ studyActive: true, studyState: next, floatingPanel: null });
  }

  /** 将当前演播室这一幕无损降级为可折叠悬浮交互面板并退出占半屏的演播室 */
  demoteStudioToFloating(): void {
    const st = this.state.studyState;
    const stage = st?.stages[st.activeIndex] ?? null;
    if (!stage) {
      this.toggleStudyMode(false);
      return;
    }
    const sid = this.state.sessionId;
    panelRuntime.unregister(STUDY_PANEL_ID);
    const badge = deriveBadgeFromTelemetry(st?.telemetry?.snapshot);
    this.store.set({
      studyActive: false,
      floatingPanel: {
        open: true,
        collapsed: false,
        key: stage.id,
        panelId: FLOATING_PANEL_ID,
        title: stage.title,
        challenge: stage.challenge,
        html: stage.html,
        templateId: stage.templateId,
        presetKind: stage.presetKind,
        initialData: stage.stageData,
        packId: st?.packId,
        unitId: st?.unitId,
        badgeText: badge?.text,
        badgeTone: badge?.tone,
      },
    });
    if (sid && this.repo) {
      void this.repo.get(sid).then(async (doc) => {
        if (!doc || !doc.studyMode) return;
        doc.studyMode = undefined;
        await this.repo!.put(doc);
        this.store.set({ sessions: await this.repo!.list() });
      });
    }
  }

  /** 零延迟直接用模板 + 纯数据打开画布（演播室中打开则留在演播室；否则按 interactivePanelMode：floating=悬浮面板，inline=消息流内嵌卡，studio=进演播室） */
  async previewStudyTemplate(
    templateId: string,
    title: string,
    challenge: string | undefined,
    data: Record<string, unknown>,
    opts: { target?: 'auto' | 'floating' | 'studio' } = {},
  ): Promise<void> {
    const kv = this.studyKv();
    const resolved = await resolveTemplateStage(kv, templateId, title, challenge, data);
    const target = opts.target ?? 'auto';
    const mode = this.state.settings.ui.interactivePanelMode;
    const openInStudio =
      target === 'studio' || (target === 'auto' && (this.state.studyActive || mode === 'studio'));
    // inline 偏好（且非演播室上下文/显式悬浮）时走消息流内嵌卡，不弹悬浮窗
    const openInline = !openInStudio && target === 'auto' && mode === 'inline';

    if (openInline) {
      await this.openInlineInteractiveCard({
        title,
        html: resolved.html,
        templateId,
        presetKind: resolved.presetKind,
        initialData: resolved.stageData,
      });
      return;
    }
    if (!openInStudio) {
      await this.openFloatingInteractivePanel({
        title,
        challenge,
        html: resolved.html,
        templateId,
        presetKind: resolved.presetKind,
        initialData: resolved.stageData,
      });
      return;
    }

    const sid = await this.ensureStudySession(title);
    const existing = (await loadStudyState(kv, sid)) ?? createStudyState(sid, title, this.state.settings.study.style);
    const doc = {
      id: newId('stg'),
      title,
      challenge,
      presetKind: resolved.presetKind,
      templateId,
      stageData: resolved.stageData,
      html: resolved.html,
      createdAt: Date.now(),
    };
    const stages = [...existing.stages, doc].slice(-12);
    const next: StudySessionState = {
      ...existing,
      topic: existing.topic === '自由探索' ? title : existing.topic,
      stages,
      activeIndex: stages.length - 1,
      totalSteps: Math.max(existing.totalSteps, stages.length),
      telemetry: emptyTelemetry(),
      updatedAt: Date.now(),
    };
    await saveStudyState(kv, next);
    this.store.set({ studyActive: true, studyState: next, floatingPanel: null });
  }

  // ---------- 通用可配置学习主题包与回退重说 ----------

  async listStudyPacks(): Promise<{ packs: StudyPack[]; activePackId: string | null }> {
    const kv = this.studyKv();
    const [packs, activePackId] = await Promise.all([loadStudyPacks(kv), loadActiveStudyPackId(kv)]);
    const validActive = activePackId && packs.some((p) => p.id === activePackId) ? activePackId : packs[0]?.id ?? null;
    return { packs, activePackId: validActive };
  }

  async setActiveStudyPackId(packId: string | null): Promise<void> {
    await saveActiveStudyPackId(this.studyKv(), packId);
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:study-packs-updated'));
  }

  async importStudyPackJson(rawText: string): Promise<StudyPack> {
    const parsed = parseStudyPackJson(rawText);
    const saved = await upsertStudyPack(this.studyKv(), parsed);
    await saveActiveStudyPackId(this.studyKv(), saved.id);
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:study-packs-updated'));
    this.toast(`已导入学习包「${saved.title}」（${saved.units.length} 个单元）`, 'info');
    return saved;
  }

  async exportStudyPackJson(packId: string): Promise<string> {
    const packs = await loadStudyPacks(this.studyKv());
    const hit = packs.find((p) => p.id === packId);
    if (!hit) throw new Error('未找到指定学习主题包');
    return JSON.stringify(exportStudyPackBundle(hit), null, 2);
  }

  async removeStudyPack(packId: string): Promise<void> {
    await deleteStudyPack(this.studyKv(), packId);
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:study-packs-updated'));
    this.toast('已删除学习主题包', 'info');
  }

  async resolveStudyWeakness(packId: string, unitId: string, weaknessId: string, resolved = true): Promise<void> {
    const kv = this.studyKv();
    const packs = await loadStudyPacks(kv);
    const hit = packs.find((p) => p.id === packId);
    if (!hit) return;
    const updated = resolveWeaknessInPack(hit, unitId, weaknessId, resolved);
    await saveStudyPacks(kv, [updated, ...packs.filter((p) => p.id !== packId)]);
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:study-packs-updated'));
  }

  /** 启动主题包中的某个知识单元：按用户偏好选择形态（floating=悬浮交互面板 / inline=消息流内嵌卡 / studio=演播室；若当前已在演播室则留在演播室） */
  async launchStudyUnit(
    pack: StudyPack,
    unit: StudyUnit,
    overrideSim?: StudyPresetKind,
    opts: { target?: 'auto' | 'floating' | 'studio' } = {},
  ): Promise<void> {
    const kv = this.studyKv();
    await saveActiveStudyPackId(kv, pack.id);
    const simKind = overrideSim ?? unit.recommendedSim ?? 'blueprint_sim';
    const usePresetNow = !overrideSim && !!unit.simPresetData && !!unit.recommendedSim;
    const target = opts.target ?? 'auto';
    const mode = this.state.settings.ui.interactivePanelMode;
    const openInStudio =
      target === 'studio' || (target === 'auto' && (this.state.studyActive || mode === 'studio'));
    const openInline = !openInStudio && target === 'auto' && mode === 'inline';

    if (usePresetNow && unit.recommendedSim && unit.simPresetData) {
      const resolved = await resolveTemplateStage(
        kv,
        unit.recommendedSim,
        unit.title,
        unit.summary || undefined,
        unit.simPresetData,
      );
      if (openInline) {
        await this.openInlineInteractiveCard({
          title: unit.title,
          html: resolved.html,
          templateId: unit.recommendedSim,
          presetKind: resolved.presetKind,
          initialData: resolved.stageData,
        });
        return;
      }
      if (!openInStudio) {
        await this.openFloatingInteractivePanel({
          title: unit.title,
          challenge: unit.summary || undefined,
          html: resolved.html,
          templateId: unit.recommendedSim,
          presetKind: resolved.presetKind,
          initialData: resolved.stageData,
          packId: pack.id,
          unitId: unit.id,
        });
        return;
      }
      const sid = await this.ensureStudySession(unit.title);
      const existing = (await loadStudyState(kv, sid)) ?? createStudyState(sid, unit.title, 'sim');
      const doc = {
        id: newId('stg'),
        title: unit.title,
        challenge: unit.summary || undefined,
        presetKind: resolved.presetKind,
        templateId: unit.recommendedSim,
        stageData: resolved.stageData,
        html: resolved.html,
        createdAt: Date.now(),
      };
      const stages = [...existing.stages, doc].slice(-12);
      const next: StudySessionState = {
        ...existing,
        topic: unit.title,
        style: 'sim',
        packId: pack.id,
        unitId: unit.id,
        stages,
        activeIndex: stages.length - 1,
        totalSteps: Math.max(existing.totalSteps, stages.length),
        telemetry: emptyTelemetry(),
        updatedAt: Date.now(),
      };
      await saveStudyState(kv, next);
      this.store.set({ studyActive: true, studyState: next, floatingPanel: null });
      return;
    }

    // 无预设数据时，先绑定 packId/unitId 再让 AI 立即按指定仿真原语拉起关卡
    const sid = openInStudio ? await this.ensureStudySession(unit.title) : await this.ensureActiveSessionOnly(unit.title);
    const existing = (await loadStudyState(kv, sid)) ?? createStudyState(sid, unit.title, 'sim');
    const next: StudySessionState = {
      ...existing,
      topic: unit.title,
      style: 'sim',
      packId: pack.id,
      unitId: unit.id,
      updatedAt: Date.now(),
    };
    await saveStudyState(kv, next);
    if (openInStudio) {
      this.store.set({ studyActive: true, studyState: next, floatingPanel: null });
    } else {
      this.store.set({ studyState: next });
    }
    const openWeaks = unit.weakNotes.filter((w) => !w.resolved).map((w) => w.point);
    const simLabel: Record<string, string> = {
      blueprint_sim: '场景蓝图与 4 波混沌压测（blueprint_sim）',
      case_desk: '突发故障现场调查与处置台（case_desk）',
      flow_sim: '实时动态粒子流沙盒（flow_sim）',
      roleplay_arena: '多角色对戏与表达体检台（roleplay_arena）',
    };
    const prompt = [
      `请围绕学习主题「${unit.title}」立刻用 ${simLabel[simKind] || simKind} 搭建一关实战仿真演练，别先写长篇概念讲解。`,
      unit.summary ? `背景与目标：${unit.summary}` : '',
      unit.keyPoints.length ? `需覆盖要点：${unit.keyPoints.join('；')}` : '',
      openWeaks.length ? `我之前卡壳过的盲区（本关请重点针对）：${openWeaks.join('；')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    await this.send(prompt);
  }

  /** 对戏/演练「回退重说上一轮」：撤回最后一条回复并将最后一条用户发言填回输入框以便立刻修改或语音重说 */
  async rewindLastStudyTurn(note?: string): Promise<boolean> {
    const sid = this.state.sessionId;
    if (!sid || !this.repo) {
      this.toast('当前会话暂无可回退的轮次', 'info');
      return false;
    }
    if (this.state.turns[sid]) {
      this.stop(sid);
    }
    let restoredText = '';
    let changed = false;
    await this.withSessionLock(sid, async () => {
      const doc = await this.repo!.get(sid);
      if (!doc || !doc.messages.length) return;
      let lastUserIdx = -1;
      for (let i = doc.messages.length - 1; i >= 0; i--) {
        if (doc.messages[i].role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      if (lastUserIdx < 0) return;
      restoredText = contentToPlainText(doc.messages[lastUserIdx].content).trim();
      doc.messages = doc.messages.slice(0, lastUserIdx);
      doc.updatedAt = Date.now();
      await this.repo!.put(doc);
      this.clearFollowup(sid);
      this.setSessionMessages(sid, doc.messages);
      this.refreshSessionInsight(doc);
      changed = true;
    });
    if (!changed) {
      this.toast('还没有可回退的发言记录', 'info');
      return false;
    }
    await this.syncList();
    this.scheduleAutoBackup('chat-edit');
    if (restoredText && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('polaris:ask', { detail: restoredText }));
    }
    this.toast(note || '已回退上一轮，可直接改写或按住语音重说', 'info');
    return true;
  }

  // ------------------------------------------------------------ 手机控制中枢（v3.0）

  private phoneKv() {
    return {
      get: (k: string) => this.pluginKvGet(PHONE_CTRL_NS, k),
      set: (k: string, v: unknown) => this.pluginKvSet(PHONE_CTRL_NS, k, v),
    };
  }

  async loadPhoneControlState(): Promise<void> {
    if (!this.repo) return;
    try {
      const prefs = await loadPhonePrefs(this.phoneKv());
      this.store.set({ phonePrefs: prefs });
    } catch {
      /* ignore */
    }
  }

  async updatePhonePrefs(patch: Partial<PhoneControlPrefs>): Promise<void> {
    const next: PhoneControlPrefs = { ...this.state.phonePrefs, ...patch };
    this.store.set({ phonePrefs: next });
    await savePhonePrefs(this.phoneKv(), next).catch(() => undefined);
    if (typeof patch.bgKeepAlive === 'boolean' && this.supports('bg.keepalive')) {
      void this.bridge?.native('bg.keepalive', {
        on: patch.bgKeepAlive,
        title: 'Polaris 后台保活已开启',
        text: '切到其他应用时 AI 任务与通知雷达继续运行',
      }).catch(() => {});
    }
  }

  async phoneNative<T = Record<string, unknown>>(action: string, args?: Record<string, unknown>): Promise<T> {
    if (!this.bridge) throw new Error('设备桥尚未就绪');
    return await this.bridge.native<T>(action, args);
  }

  async getNfcRules(): Promise<NfcRule[]> {
    return loadNfcRules(this.phoneKv());
  }

  async saveNfcRulesList(rules: NfcRule[]): Promise<void> {
    await saveNfcRules(this.phoneKv(), rules);
  }

  private async handleNfcTagTrigger(tag: { uid: string; text: string; at: number }): Promise<void> {
    const rules = await loadNfcRules(this.phoneKv()).catch(() => [] as NfcRule[]);
    const hit = matchNfcRule(rules, tag.uid);
    if (!hit) {
      this.toast(`感应到 NFC 标签 ${tag.uid}${tag.text ? `（${tag.text.slice(0, 20)}）` : ''}`, 'info');
      return;
    }
    this.toast(`NFC 触发：${hit.label}`, 'info');
    if (hit.action === 'torch') {
      await this.phoneNative('torch', {}).catch(() => {});
    } else if (hit.action === 'open_panel') {
      this.openPanelHub(hit.payload || 'phone');
    } else if (hit.action === 'ask' && hit.payload.trim()) {
      await this.send(hit.payload.trim());
    }
  }

  async recordNotifPaymentToLedger(item: RawNotificationItem): Promise<{ ok: boolean; text: string }> {
    const intel = parseNotificationIntel(item);
    if (!intel.payment) return { ok: false, text: '该通知未识别到有效金额' };
    const tool = this.state.caps.flatMap((c) => c.tools).find((t) => t.name === 'ledger');
    if (!tool) return { ok: false, text: '记账工具未启用' };
    const out = await tool.run({
      action: 'add',
      type: intel.payment.type,
      amount: intel.payment.amount,
      category: intel.payment.type === 'income' ? '其他收入' : '购物',
      note: intel.payment.note,
    });
    const text = typeof out === 'string' ? out : out.text;
    this.toast(`已自动入账 ¥${intel.payment.amount}`, 'info');
    return { ok: true, text };
  }

  // ------------------------------------------------------------ 内置轻量浏览器引擎（v3.1）

  /** 同一条前台路径供工作台、消息链接、AI 使用。明确后台请求不抢占会话。 */
  private prepareWorkspaceBrowser(target: ParsedBrowserTarget, mode?: BrowserViewMode, fromPane = false): boolean {
    if (this.state.page !== 'chat' || mode === 'collapsed' || mode === 'hide') return false;
    if (this.supports('browser.open') && !this.supports('browser.viewport')) return false;
    const wp = this.state.workspacePanel;
    const inPane = wp.open && !wp.collapsed && wp.activeTabId === 'browser';
    // 2B：键盘不算旋转——以 visualViewport 宽度判定方向（软键盘只压缩高度，不改变宽度）
    if (!fromPane && !inPane && !this.state.webBrowser.workspace &&
        !(typeof window !== 'undefined' && (window.visualViewport?.width ?? window.innerWidth) > window.innerHeight)) return false;
    if (!inPane) this.openWorkspacePanel('browser');
    this.recordBrowserHistory(target);
    this.store.set((s) => ({ webBrowser: {
      ...s.webBrowser, workspace: true, visible: true, mode: 'floating', nativeReserveTopDp: 0,
      kind: target.kind, title: target.title || target.url, url: target.url, bvid: target.bvid, embedUrl: target.embedUrl,
    } }));
    return true;
  }

  async openBrowser(input: { url?: string; bvid?: string; title?: string; mode?: BrowserViewMode; ua?: 'mobile' | 'desktop'; forceMode?: boolean; workspace?: boolean }): Promise<void> {
    const target = normalizeBrowserTarget(input);
    const workspace = this.prepareWorkspaceBrowser(target, input.mode, input.workspace);
    if (this.supports('browser.open') && this.bridge) {
      if (!workspace) this.recordBrowserHistory(target);
      await this.bridge.native('browser.open', {
        url: target.url, title: target.title, workspace,
        ...(input.mode ? { mode: input.mode } : {}),
        forceMode: input.forceMode === true, ua: input.ua ?? target.recommendedUa,
      });
    } else if (!workspace) {
      this.openWebBrowserTarget(target, input.mode, input.forceMode === true);
    }
  }

  // 原生桥经 HTTP 转发，拖拽时按序号丢弃晚到的旧矩形，关闭信号也参与排序。
  private viewportSeq = Date.now() * 1000;
  // 2D 导航序号：browser-layout 事件带上原生导航序号，旧的迟到地址回报不改当前地址。
  private browserLayoutNavSeq = 0;
  // 2D/第 5 批热点：几何测量经 rAF 合帧，一帧内多次测量只提交最新值；隐藏(null)优先并立即结算。
  private viewportPending: { left: number; top: number; right: number; bottom: number } | null | undefined = undefined;
  private viewportRafId = 0;
  updateBrowserViewport(rect: { left: number; top: number; right: number; bottom: number } | null): void {
    if (!this.supports('browser.viewport') || !this.bridge) return;
    if (rect === null) {
      // 隐藏/被遮挡：立即撤销可触区域，不等下一帧，并吞掉同帧内已排队的显示值
      this.cancelViewportFrame();
      this.viewportPending = undefined;
      this.sendBrowserViewport(null);
      return;
    }
    this.viewportPending = rect;
    if (this.viewportRafId) return;
    const schedule = (): void => {
      this.viewportRafId = 0;
      const latest = this.viewportPending;
      this.viewportPending = undefined;
      if (latest !== null && latest !== undefined) this.sendBrowserViewport(latest);
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      this.viewportRafId = window.requestAnimationFrame(schedule);
    } else {
      // 无 rAF 环境（测试/SSR）：退化为微任务合帧
      this.viewportRafId = -1;
      void Promise.resolve().then(() => { this.viewportRafId = 0; schedule(); });
    }
  }
  private cancelViewportFrame(): void {
    if (!this.viewportRafId) return;
    if (this.viewportRafId > 0 && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(this.viewportRafId);
    }
    this.viewportRafId = 0;
  }
  private sendBrowserViewport(rect: { left: number; top: number; right: number; bottom: number } | null): void {
    if (!this.bridge) return;
    void this.bridge.native('browser.viewport', { seq: ++this.viewportSeq, visible: !!rect, ...rect })
      .catch((e) => this.toast(this.errorText(e), 'error'));
  }

  async navigateWorkspaceBrowser(op: 'back' | 'forward' | 'reload' | 'next' | 'ua'): Promise<void> {
    if (!this.bridge || !this.supports('browser.viewport')) return;
    await this.bridge.native('browser.viewport', { op });
  }

  /** 浏览历史的唯一写路径（v4：store 更新 + pluginKv 异步落盘，重启后由 hydrateBrowserHistory 恢复） */
  private recordBrowserHistory(target: ParsedBrowserTarget): void {
    const entry: BrowserHistoryEntry = { url: target.url, title: target.title || target.url, kind: target.kind, bvid: target.bvid, at: Date.now() };
    let next: BrowserHistoryEntry[] = [];
    this.store.set((s) => {
      next = [entry, ...s.webBrowser.history.filter((x) => x.url !== target.url)].slice(0, 20);
      return { webBrowser: { ...s.webBrowser, history: next } };
    });
    void this.pluginKvSet(BROWSER_KV_NS, 'history', next).catch(() => { /* 落盘失败不阻塞打开页面 */ });
  }

  /** 启动时把落盘的浏览历史灌回 store（损坏数据直接弃用，不阻塞启动） */
  private async hydrateBrowserHistory(): Promise<void> {
    try {
      const raw = await this.pluginKvGet(BROWSER_KV_NS, 'history');
      const hist = Array.isArray(raw) ? (raw as BrowserHistoryEntry[]).filter((x) => x && typeof x.url === 'string') : [];
      if (!hist.length) return;
      this.store.set((s) => ({ webBrowser: { ...s.webBrowser, history: hist.slice(0, 20) } }));
    } catch { /* ignore */ }
  }

  /** 清空浏览历史（「最近打开」列表清空按钮） */
  async clearBrowserHistory(): Promise<void> {
    this.store.set((s) => ({ webBrowser: { ...s.webBrowser, history: [] } }));
    await this.pluginKvSet(BROWSER_KV_NS, 'history', []).catch(() => {});
  }

  /** B 站搜索历史（去重前插，上限 20）：BrowserPanel 搜索框历史 chips 的读写单权威 */
  async recordBiliSearchTerm(term: string): Promise<void> {
    const q = term.trim();
    if (!q) return;
    const raw = await this.pluginKvGet(BROWSER_KV_NS, 'biliSearchHist').catch(() => null);
    const list = Array.isArray(raw) ? (raw as string[]).filter((x) => typeof x === 'string') : [];
    const next = [q, ...list.filter((x) => x !== q)].slice(0, 20);
    await this.pluginKvSet(BROWSER_KV_NS, 'biliSearchHist', next).catch(() => {});
  }

  async getBiliSearchHistory(): Promise<string[]> {
    const raw = await this.pluginKvGet(BROWSER_KV_NS, 'biliSearchHist').catch(() => null);
    return Array.isArray(raw) ? (raw as string[]).filter((x) => typeof x === 'string').slice(0, 20) : [];
  }

  async clearBiliSearchHistory(): Promise<void> {
    await this.pluginKvSet(BROWSER_KV_NS, 'biliSearchHist', []).catch(() => {});
  }

  /** 浏览器「收藏此页」：把当前 webBrowser 页面写入个人空间书签（原生收藏按钮与 H5 星标共用） */
  async bookmarkBrowserPage(): Promise<void> {
    const wb = this.state.webBrowser;
    if (!wb.url) {
      this.toast('当前没有打开的网页', 'info');
      return;
    }
    const row = buildPersonalHubItem({ kind: 'link', title: wb.title || wb.url, url: wb.url });
    if (!row) {
      this.toast('收藏失败：页面缺少标题', 'error');
      return;
    }
    const raw = await this.pluginKvGet('personal-hub', 'items');
    const items = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
    await this.pluginKvSet('personal-hub', 'items', [row, ...items].slice(0, 300));
    this.toast('已收藏到个人空间', 'info');
  }

  openWebBrowserTarget(target: ParsedBrowserTarget, mode?: BrowserViewMode, forceMode = false): void {
    if (this.prepareWorkspaceBrowser(target, mode)) return;
    this.recordBrowserHistory(target);
    this.store.set((s) => {
      // 状态锁定：如果浏览器已处于打开或用户手动折叠态，非 forceMode 时保持用户当前形态不乱跳！
      const nextMode: BrowserViewMode =
        s.webBrowser.visible && !forceMode
          ? s.webBrowser.mode
          : (mode ?? s.webBrowser.preferredMode ?? 'floating');
      const preferredMode = nextMode === 'floating' || nextMode === 'top' ? nextMode : s.webBrowser.preferredMode;
      return {
        webBrowser: {
          ...s.webBrowser,
          workspace: false, visible: nextMode !== 'hide',
          mode: nextMode,
          preferredMode,
          kind: target.kind,
          url: target.url,
          embedUrl: target.embedUrl,
          bvid: target.bvid,
          title: target.title || target.url,
        },
      };
    });
  }

  setWebBrowserMode(mode: BrowserViewMode): void {
    if (this.supports('browser.mode') && this.bridge) {
      void this.bridge.native('browser.mode', { mode }).catch(() => {});
    }
    this.store.set((s) => ({
      webBrowser: {
        ...s.webBrowser,
        mode,
        preferredMode: mode === 'floating' || mode === 'top' ? mode : s.webBrowser.preferredMode,
        ...(mode === 'hide' ? { workspace: false } : {}),
        visible: mode !== 'hide',
      },
    }));
  }

  closeWebBrowser(): void {
    this.setWebBrowserMode('hide');
  }

  private controlWebBrowserVideo(cmd: string, params: Record<string, unknown>): { ok: boolean; text: string } {
    if (typeof document === 'undefined') return { ok: false, text: '当前无浏览器视图' };
    const vid = document.querySelector('.pp-browser-content video, [data-testid="web-browser-dock"] video') as HTMLVideoElement | null;
    if (!vid) {
      return { ok: true, text: `当前为第三方内嵌播放器（${this.state.webBrowser.title}），请在上方播放画面直接操作或换用 Android App 原生浏览器引擎获得完整遥控能力。` };
    }
    if (cmd === 'play') void vid.play().catch(() => {});
    else if (cmd === 'pause') vid.pause();
    else if (cmd === 'seek') {
      const val = String(params.value ?? '0').trim();
      if (val.startsWith('+') || val.startsWith('-')) vid.currentTime = Math.max(0, vid.currentTime + Number(val));
      else vid.currentTime = Math.max(0, Number(val) || 0);
    } else if (cmd === 'rate') {
      vid.playbackRate = Math.max(0.25, Math.min(4, Number(params.rate) || 1));
    } else if (cmd === 'mute') {
      vid.muted = params.muted !== false;
    }
    return { ok: true, text: `已执行「${cmd}」（${Math.round(vid.currentTime)}s / ${Math.round(vid.duration || 0)}s · ${vid.playbackRate}x）` };
  }

  // ------------------------------------------------------------ 跨应用任务浮窗、极简对话与接手状态机

  private latestOverlayMessages(sid?: string | null): {
    userText: string;
    thinking: string;
    replyText: string;
    logs: string[];
    startedAt: number;
  } {
    const targetSid = sid ?? this.state.sessionId;
    const turn = targetSid ? this.state.turns[targetSid] : null;
    const msgs = targetSid === this.state.sessionId ? this.state.messages : [];
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
    const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant');
    const userText = lastUser ? formatOverlayPlainText(contentToPlainText(lastUser.content), 160) : '';
    const rawThinking = turn?.reasoning || lastAsst?.reasoning || '';
    const thinking = rawThinking ? formatOverlayPlainText(rawThinking, 650) : '';
    const rawReply = turn?.text || contentToPlainText(lastAsst?.content);
    const replyText = rawReply ? formatOverlayPlainText(rawReply) : '';
    const toolList = turn?.tools?.length ? turn.tools : lastAsst?.tools ?? [];
    const logs = toolList
      .slice(-6)
      .map((t, idx) => {
        const mark = t.status === 'done' ? '✓' : t.status === 'running' ? '⏳' : t.status === 'denied' ? '✕已拒' : '!';
        const label = t.name;
        return `#${idx + 1} ${label} ${mark}`;
      });
    return { userText, thinking, replyText, logs, startedAt: turn?.startedAt ?? Date.now() };
  }

  /** 将正在执行的会话实时状态同步到悬浮窗（如用户刚切到后台看别的应用） */
  private pushRunningTurnToOverlay(sid: string): void {
    const cur = this.state.crossAppTask;
    if (cur && cur.sessionId === sid && (cur.mode === 'approval' || cur.mode === 'interactive' || cur.mode === 'handoff' || cur.mode === 'paused')) {
      return;
    }
    const latest = this.latestOverlayMessages(sid);
    const turn = this.state.turns[sid];
    const runningTool = turn?.tools.find((t) => t.status === 'running');
    const phase: OverlayTaskPhase = runningTool
      ? 'executing'
      : latest.replyText
        ? 'replying'
        : latest.thinking
          ? 'thinking'
          : 'requesting';
    const title = runningTool
      ? runningTool.name
      : phase === 'thinking'
        ? `思考：${lastThinkingLine(latest.thinking) || '深度思考中…'}`
        : phase === 'replying'
          ? '回复中…'
          : '请求模型中…';
    this.syncCrossAppOverlay({
      sessionId: sid,
      mode: 'running',
      phase,
      step: Math.max(cur?.sessionId === sid ? cur.step : 0, turn?.tools.length ?? 0),
      title,
      detail: cur?.sessionId === sid ? cur.detail : '',
      appName: cur?.sessionId === sid ? cur.appName : '',
      logs: cur?.sessionId === sid && cur.logs.length ? cur.logs : latest.logs,
      userText: (cur?.sessionId === sid ? cur.userText : '') || latest.userText,
      thinking: latest.thinking || (cur?.sessionId === sid ? cur.thinking : '') || '',
      replyText: latest.replyText || (cur?.sessionId === sid ? cur.replyText : '') || '',
      startedAt: (cur?.sessionId === sid ? cur.startedAt : undefined) ?? latest.startedAt,
      phaseStartedAt: Date.now(),
      canSwitchAway: this.activeCrossAppSessionId === sid,
      approval: null,
      interactive: null,
    });
  }

  private syncCrossAppOverlay(st: CrossAppTaskState | null): void {
    this.store.set({ crossAppTask: st });
    if (!this.bridge) return;
    if (this.supports('overlay.update')) {
      if (!st) {
        void this.bridge.native('overlay.update', { visible: false, mode: 'idle' }).catch(() => {});
      } else {
        void this.bridge
          .native<{ shown?: boolean; permission?: boolean }>('overlay.update', {
            visible: true,
            mode: st.mode,
            phase: st.phase ?? (st.mode === 'running' ? 'requesting' : st.mode),
            step: st.step,
            title: st.title,
            detail: st.detail,
            appName: st.appName,
            logs: st.logs,
            userText: st.userText ?? '',
            thinking: st.thinking ?? '',
            replyText: st.replyText ?? '',
            startedAt: st.startedAt ?? 0,
            phaseStartedAt: st.phaseStartedAt ?? 0,
            canSwitchAway: Boolean(st.canSwitchAway),
            ...(st.approval ? { approval: st.approval } : {}),
            ...(st.interactive ? { interactive: st.interactive } : {}),
          })
          .then((res) => {
            if (res && res.permission === false && !this.overlayPermissionWarned) {
              this.overlayPermissionWarned = true;
              this.toast('未开启悬浮窗权限，切走后无法显示 AI 思考与进度（可在「工作台 → 手机控制」开启）', 'error');
            }
          })
          .catch(() => {});
      }
    }
    // 跨应用任务或浮窗对话运行期间同步前台保活通知（即使未手动开启 bgKeepAlive 也保活不断流）
    if (st && st.mode !== 'idle' && st.mode !== 'done' && st.mode !== 'error' && this.supports('bg.keepalive')) {
      const title =
        st.mode === 'approval'
          ? 'Polaris · 等待确认敏感操作'
          : st.mode === 'interactive'
            ? 'Polaris · 等待你的作答'
            : st.mode === 'handoff'
              ? 'Polaris · 请人工接手'
              : st.mode === 'paused'
                ? 'Polaris · 已暂停（可看别的应用）'
                : st.phase === 'thinking'
                  ? 'Polaris · AI 深度思考中'
                  : st.step > 0
                    ? `Polaris · 第 ${st.step} 步执行中`
                    : 'Polaris · 后台回复中';
      const text = st.detail || st.title || (st.appName ? `正在操作 ${st.appName}` : '切到其他应用时任务会继续执行');
      void this.bridge.native('bg.keepalive', { on: true, title, text, state: st.mode }).catch(() => {});
    }
  }

  /** 用户展开悬浮窗时立刻回传最新消息、思考流与运行状态 */
  pushOverlaySnapshot(): void {
    const cur = this.state.crossAppTask;
    const runningSid = this.aborts.keys().next().value ?? '';
    const sid =
      (this.overlayChatSessionId && this.overlayChatSessionId !== '__new__' ? this.overlayChatSessionId : null) ??
      cur?.sessionId ??
      this.activeCrossAppSessionId ??
      (runningSid || this.state.sessionId || '');
    const pendingIa = this.findPendingInteractive(sid);
    if (pendingIa) {
      this.pushInteractiveToOverlay(pendingIa.sessionId, pendingIa.payload, false);
      return;
    }
    if (this.overlayChatSessionId === '__new__') {
      this.syncCrossAppOverlay({
        sessionId: '',
        mode: 'idle',
        phase: 'idle',
        step: 0,
        title: '新闲聊（原任务继续后台运行）',
        detail: this.aborts.size > 0 ? '原任务仍在后台运行中，你可以直接在这里发新消息聊别的。' : '',
        appName: '',
        logs: [],
        userText: '',
        thinking: '',
        replyText: '',
        approval: null,
        interactive: null,
      });
      return;
    }
    const latest = this.latestOverlayMessages(sid);
    const isRunning = Boolean(sid && this.aborts.has(sid));
    if (cur && cur.mode !== 'idle' && cur.sessionId === sid) {
      this.syncCrossAppOverlay({
        ...cur,
        userText: cur.userText || latest.userText,
        thinking: cur.thinking || latest.thinking,
        replyText: cur.replyText || latest.replyText,
        logs: cur.logs.length ? cur.logs : latest.logs,
        startedAt: cur.startedAt ?? latest.startedAt,
      });
      return;
    }
    if (isRunning) {
      this.pushRunningTurnToOverlay(sid);
      return;
    }
    this.syncCrossAppOverlay({
      sessionId: sid,
      mode: 'idle',
      phase: 'idle',
      step: 0,
      title: '快捷浮窗',
      detail: '',
      appName: '',
      logs: latest.logs,
      userText: latest.userText,
      thinking: latest.thinking,
      replyText: latest.replyText,
      approval: null,
      interactive: null,
    });
  }

  /** 浮窗内一键另开新闲聊会话（不打断后台正在执行的原任务） */
  startOverlayParallelChat(): void {
    this.overlayChatSessionId = '__new__';
    this.syncCrossAppOverlay({
      sessionId: '',
      mode: 'idle',
      phase: 'idle',
      step: 0,
      title: '另开闲聊（不打断原任务）',
      detail: this.aborts.size > 0 ? '原任务继续在后台跑，直接在下方发消息开启独立新对话。' : '在下方输入消息开启新对话。',
      appName: '',
      logs: [],
      userText: '',
      thinking: '',
      replyText: '',
      approval: null,
      interactive: null,
    });
  }

  /** 用户在展开的悬浮窗底部输入框直接发消息 */
  async handleOverlaySend(rawText: string): Promise<void> {
    const text = rawText.trim();
    if (!text) return;
    // 0. 另开并行闲聊模式：创建独立新会话，不排队堵在原会话后
    if (this.overlayChatSessionId === '__new__') {
      this.overlayChatSessionId = '__pending__';
      const now = Date.now();
      this.syncCrossAppOverlay({
        sessionId: '',
        mode: 'running',
        phase: 'requesting',
        step: 0,
        title: '请求模型中…',
        detail: '正在独立新会话中回复…',
        appName: '',
        logs: [],
        userText: formatOverlayPlainText(text, 160),
        thinking: '',
        replyText: '',
        startedAt: now,
        phaseStartedAt: now,
        approval: null,
      });
      await this.send(text, { sessionId: undefined });
      return;
    }
    const sid = this.activeCrossAppSessionId ?? this.overlayChatSessionId ?? this.state.sessionId;
    // 1. 正在等待人工 handoff 时发消息：把消息作为用户补充说明直接交回 AI 继续
    if (this.handoffNoteResolver) {
      const resolve = this.handoffNoteResolver;
      this.handoffNoteResolver = null;
      this.crossAppPaused = false;
      this.releaseCrossAppWaiters(true);
      const prev = this.state.crossAppTask;
      if (prev) {
        this.syncCrossAppOverlay({
          ...prev,
          mode: 'running',
          phase: 'requesting',
          userText: formatOverlayPlainText(text, 160),
          detail: '已附带你的说明交回 AI…',
          phaseStartedAt: Date.now(),
          approval: null,
        });
      }
      resolve({ resumed: true, note: text });
      return;
    }
    // 2. 当前会话正在执行中：排入待发队列并立即在浮窗回显
    if (sid && this.aborts.has(sid)) {
      this.overlayChatSessionId = sid;
      this.enqueueText(text, sid);
      const prev = this.state.crossAppTask;
      this.syncCrossAppOverlay({
        sessionId: sid,
        mode: prev?.mode ?? 'running',
        phase: prev?.phase ?? 'requesting',
        step: prev?.step ?? 0,
        title: prev?.title ?? '回复中…',
        detail: `已加入待发：${text.slice(0, 36)}（如需立刻聊别的，点「另开闲聊」）`,
        appName: prev?.appName ?? '',
        logs: prev?.logs ?? [],
        userText: formatOverlayPlainText(text, 160),
        thinking: prev?.thinking ?? '',
        replyText: prev?.replyText ?? '',
        startedAt: prev?.startedAt ?? Date.now(),
        phaseStartedAt: prev?.phaseStartedAt ?? Date.now(),
        canSwitchAway: prev?.canSwitchAway,
        approval: prev?.approval ?? null,
      });
      return;
    }
    // 3. 空闲状态：直接发起新一轮对话，并把流式文本与思考实时镜像回浮窗
    const now = Date.now();
    this.overlayChatSessionId = sid ?? '__pending__';
    this.syncCrossAppOverlay({
      sessionId: sid ?? '',
      mode: 'running',
      phase: 'requesting',
      step: 0,
      title: '请求模型中…',
      detail: '正在等待模型思考与响应…',
      appName: '',
      logs: [],
      userText: formatOverlayPlainText(text, 160),
      thinking: '',
      replyText: '',
      startedAt: now,
      phaseStartedAt: now,
      approval: null,
    });
    await this.send(text, sid ? { sessionId: sid } : {});
  }

  private activateCrossApp(sid: string, title: string, appName?: string, thinking?: string, startedAt?: number): void {
    const prev = this.state.crossAppTask && this.state.crossAppTask.sessionId === sid ? this.state.crossAppTask : null;
    const step = (prev?.step ?? 0) + 1;
    const logs = [...(prev?.logs ?? []), `#${step} ${title}`].slice(-6);
    this.activeCrossAppSessionId = sid;
    if (appName) this.crossAppTargetPkg = appName;
    const latest = this.latestOverlayMessages(sid);
    this.syncCrossAppOverlay({
      sessionId: sid,
      mode: this.crossAppPaused ? 'paused' : 'running',
      phase: this.crossAppPaused ? 'paused' : 'executing',
      step,
      title,
      detail: `正在执行：${title}`,
      appName: appName || prev?.appName || '',
      logs,
      userText: prev?.userText || latest.userText,
      thinking: thinking ? formatOverlayPlainText(thinking, 650) : prev?.thinking || latest.thinking,
      replyText: prev?.replyText || latest.replyText,
      startedAt: prev?.startedAt ?? startedAt ?? latest.startedAt,
      phaseStartedAt: Date.now(),
      canSwitchAway: true,
      approval: null,
    });
  }

  pauseCrossApp(reason?: string): void {
    const sid = this.activeCrossAppSessionId ?? this.aborts.keys().next().value ?? this.state.sessionId;
    if (!sid) return;
    this.activeCrossAppSessionId = sid;
    this.crossAppPaused = true;
    if (this.supports('a11y.watch_target')) {
      void this.bridge?.native('a11y.watch_target', { enabled: false }).catch(() => {});
    }
    const prev = this.state.crossAppTask;
    this.syncCrossAppOverlay({
      sessionId: sid,
      mode: 'paused',
      phase: 'paused',
      step: prev?.step ?? 0,
      title: prev?.title ?? '跨应用任务',
      detail: reason || '已暂停 AI 操作，你可以自由操作屏幕或看别的应用，完成后点「交回 AI 继续」。',
      appName: prev?.appName ?? '',
      logs: prev?.logs ?? [],
      userText: prev?.userText ?? '',
      thinking: prev?.thinking ?? '',
      replyText: prev?.replyText ?? '',
      startedAt: prev?.startedAt,
      phaseStartedAt: Date.now(),
      canSwitchAway: false,
      approval: null,
    });
  }

  resumeCrossApp(): void {
    this.crossAppPaused = false;
    const targetPkg = this.crossAppTargetPkg || this.state.crossAppTask?.appName || '';
    const resumeNow = (): void => {
      if (this.handoffNoteResolver) {
        const resolve = this.handoffNoteResolver;
        this.handoffNoteResolver = null;
        resolve({ resumed: true });
      }
      this.releaseCrossAppWaiters(true);
      const prev = this.state.crossAppTask;
      if (prev && (prev.mode === 'paused' || prev.mode === 'handoff')) {
        this.syncCrossAppOverlay({
          ...prev,
          mode: 'running',
          phase: 'executing',
          detail: '已交回 AI，继续执行中…',
          phaseStartedAt: Date.now(),
          canSwitchAway: true,
          approval: null,
        });
      }
    };
    // 如果用户暂离去了其他应用且记住原目标包名，恢复前自动切回原应用
    if (targetPkg && this.activeCrossAppSessionId && this.supports('app.launch')) {
      void this.bridge
        ?.native('app.launch', { query: targetPkg })
        .catch(() => {})
        .finally(resumeNow);
      return;
    }
    resumeNow();
  }

  private releaseCrossAppWaiters(resumed: boolean): void {
    if (this.handoffNoteResolver) {
      const resolve = this.handoffNoteResolver;
      this.handoffNoteResolver = null;
      resolve({ resumed });
    }
    const list = [...this.crossAppWaiters];
    this.crossAppWaiters.clear();
    for (const fn of list) fn(resumed);
  }

  private waitIfCrossAppPaused(sid: string, signal: AbortSignal): Promise<boolean> {
    if (!this.crossAppPaused || this.activeCrossAppSessionId !== sid) return Promise.resolve(true);
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const done = (resumed: boolean): void => {
        this.crossAppWaiters.delete(done);
        signal.removeEventListener('abort', onAbort);
        resolve(resumed);
      };
      const onAbort = (): void => done(false);
      this.crossAppWaiters.add(done);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async requestCrossAppHandoff(reason: string, signal?: AbortSignal): Promise<{ resumed: boolean; note?: string }> {
    const sid = this.activeCrossAppSessionId ?? this.aborts.keys().next().value ?? this.state.sessionId;
    if (!sid) return { resumed: false };
    this.activeCrossAppSessionId = sid;
    this.crossAppPaused = true;
    const prev = this.state.crossAppTask;
    this.syncCrossAppOverlay({
      sessionId: sid,
      mode: 'handoff',
      phase: 'handoff',
      step: prev?.step ?? 1,
      title: '请人工接手',
      detail: reason,
      appName: prev?.appName ?? '',
      logs: [...(prev?.logs ?? []), `✋ 等待接手：${reason.slice(0, 28)}`].slice(-6),
      userText: prev?.userText ?? '',
      thinking: prev?.thinking ?? '',
      replyText: prev?.replyText ?? '',
      startedAt: prev?.startedAt,
      phaseStartedAt: Date.now(),
      approval: null,
    });
    void this.bridge?.native('vibrate', { pattern: [0, 90, 70, 120] }).catch(() => {});
    const ac = signal ?? this.aborts.get(sid)?.signal;
    if (ac?.aborted) return { resumed: false };
    return await new Promise<{ resumed: boolean; note?: string }>((resolve) => {
      const done = (res: { resumed: boolean; note?: string }): void => {
        if (this.handoffNoteResolver === done) this.handoffNoteResolver = null;
        ac?.removeEventListener('abort', onAbort);
        resolve(res);
      };
      const onAbort = (): void => done({ resumed: false });
      this.handoffNoteResolver = done;
      ac?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private finishCrossApp(
    sid: string,
    mode: 'done' | 'error',
    title: string,
    detail: string,
    prev: CrossAppTaskState | null,
    userText?: string,
    replyText?: string,
    thinking?: string,
  ): void {
    if (this.activeCrossAppSessionId === sid) {
      this.activeCrossAppSessionId = null;
      this.crossAppTargetPkg = null;
      if (this.supports('a11y.watch_target')) {
        void this.bridge?.native('a11y.watch_target', { enabled: false }).catch(() => {});
      }
    }
    if (this.overlayChatSessionId === sid) this.overlayChatSessionId = null;
    this.crossAppPaused = false;
    this.releaseCrossAppWaiters(false);
    this.syncCrossAppOverlay({
      sessionId: sid,
      mode,
      phase: mode,
      step: prev?.step ?? 0,
      title,
      detail,
      appName: prev?.appName ?? '',
      logs: prev?.logs ?? [],
      userText: userText ?? prev?.userText ?? '',
      thinking: thinking ?? prev?.thinking ?? '',
      replyText: replyText ?? prev?.replyText ?? '',
      startedAt: prev?.startedAt,
      phaseStartedAt: Date.now(),
      canSwitchAway: false,
      approval: null,
    });
    // 如果用户没开启常驻 bgKeepAlive，任务结束后同步停掉自动拉起的前台保活
    if (!this.state.phonePrefs.bgKeepAlive && this.aborts.size === 0 && this.supports('bg.keepalive')) {
      void this.bridge?.native('bg.keepalive', { on: false }).catch(() => {});
    }
  }

  // ------------------------------------------------------------ 高频技能宏录制与一键回放（v3.8）

  private macroKv() {
    return {
      get: (k: string) => this.pluginKvGet(MACROS_NS, k),
      set: (k: string, v: unknown) => this.pluginKvSet(MACROS_NS, k, v),
    };
  }

  private collectRecentSessionTraces(): ToolTrace[] {
    const out: ToolTrace[] = [];
    for (const m of this.state.messages.slice(-10)) {
      if (m.role === 'assistant' && m.tools?.length) out.push(...m.tools);
    }
    const sid = this.state.sessionId;
    const turn = sid ? this.state.turns[sid] : null;
    if (turn?.tools?.length) out.push(...turn.tools);
    return out;
  }

  private async executeRegisteredTool(toolName: string, args: Record<string, unknown>) {
    for (const cap of this.state.caps) {
      const tool = cap.tools.find((t) => t.name === toolName);
      if (tool) {
        if (!capEnabled(this.state.settings, cap.id)) {
          throw new Error(`能力「${cap.title}」已在设置中关闭，无法调用 ${toolName}`);
        }
        return await tool.run(args);
      }
    }
    throw new Error(`未找到已注册的工具：${toolName}`);
  }

  async listActionMacros(): Promise<ActionMacro[]> {
    return loadMacros(this.macroKv());
  }

  async recordMacroFromRecent(name: string, description?: string): Promise<ActionMacro> {
    const steps = extractMacroStepsFromTraces(this.collectRecentSessionTraces());
    if (!steps.length) throw new Error('当前会话最近没有可录制的浏览器或手机成功操作步骤');
    const saved = await upsertMacro(this.macroKv(), { name, description, steps });
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:macros-changed'));
    return saved;
  }

  async deleteActionMacro(id: string): Promise<boolean> {
    const ok = await deleteMacro(this.macroKv(), id);
    if (ok && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:macros-changed'));
    return ok;
  }

  async runActionMacroById(id: string): Promise<MacroReplayResult> {
    const list = await loadMacros(this.macroKv());
    const macro = list.find((m) => m.id === id);
    if (!macro) throw new Error('未找到对应技能宏');
    const res = await replayMacro(macro, (name, a) => this.executeRegisteredTool(name, a));
    const updated = list.map((m) =>
      m.id === macro.id ? { ...m, runCount: m.runCount + 1, lastRunAt: Date.now(), lastOk: res.ok } : m,
    );
    await saveMacros(this.macroKv(), updated);
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:macros-changed'));
    return res;
  }

  // ------------------------------------------------------------ 临时文件与独立图片识别（v3.4）

  private tempKv() {
    return {
      lockKey: TEMP_FILES_NS,
      get: (k: string) => this.pluginKvGet(TEMP_FILES_NS, k),
      set: (k: string, v: unknown) => this.pluginKvSet(TEMP_FILES_NS, k, v),
      del: (k: string) => this.pluginKvDel(TEMP_FILES_NS, k),
      keys: () => this.pluginKvKeys(TEMP_FILES_NS),
    };
  }

  /** 把用户消息里的图片/文件附件落盘到 temp: 空间并写回 tempPath，让非视觉模型与 temp_files 工具都能操作 */
  private async persistContentToTemp(content: UserContent, sessionId: string): Promise<UserContent> {
    if (typeof content === 'string' || !Array.isArray(content)) return content;
    const out = [];
    let savedAny = false;
    for (const part of content) {
      if (part.type === 'image' && !part.tempPath) {
        try {
          const meta = await saveTempFile(this.tempKv(), {
            name: part.name || 'image.jpg',
            mime: part.mime || 'image/jpeg',
            data: part.data,
            source: 'upload',
            sessionId,
          });
          savedAny = true;
          out.push({ ...part, tempPath: meta.path });
          continue;
        } catch {
          /* 落盘失败不阻塞发送 */
        }
      } else if (part.type === 'file' && !part.tempPath) {
        try {
          const meta = await saveTempFile(this.tempKv(), {
            name: part.name || 'file.txt',
            mime: part.mime || 'application/octet-stream',
            text: part.text,
            data: part.data,
            source: 'upload',
            sessionId,
          });
          savedAny = true;
          out.push({ ...part, tempPath: meta.path });
          continue;
        } catch {
          /* ignore */
        }
      }
      out.push(part);
    }
    if (savedAny && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('polaris:temp-files-changed'));
    }
    return out;
  }

  async listTempFiles(filter?: { q?: string; kind?: 'image' | 'text' | 'other' | '' }): Promise<TempFileMeta[]> {
    return listTempFiles(this.tempKv(), filter);
  }

  async readTempFileItem(path: string): Promise<{ meta: TempFileMeta; content: TempFileContent } | null> {
    if (path.startsWith(PET_ASSET_PREFIX)) {
      return this.readPetAssetItem(path);
    }
    return readTempFile(this.tempKv(), path);
  }

  /** 将桌宠二进制图片增量镜像到 Android 原生私有目录（不阻塞主流程） */
  private mirrorPetAssetToNative(rel: string, mime: string, data: string): void {
    if (!this.bridge || !this.supports('backup.asset_put') || !data) return;
    void this.bridge.native('backup.asset_put', { rel, mime, data }).catch(() => {});
  }

  /** 将桌宠立绘/表情/动作帧写入独立持久命名空间 pet-assets（脱离 temp-files 160 条 LRU 与清空临时文件波及） */
  async writePetAssetItem(input: { name: string; mime?: string; data: string }): Promise<{ path: string; rel: string; mime: string }> {
    const mime = (input.mime || 'image/png').trim() || 'image/png';
    const ext = mime.includes('webp') ? 'webp' : mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : 'png';
    const cleanStem = String(input.name || 'pet_img')
      .replace(/\\/g, '/')
      .split('/')
      .pop()!
      .replace(/\.[^.]+$/, '')
      .replace(/[^A-Za-z0-9_\u4e00-\u9fa5-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'pet_img';
    const rel = normalizePetAssetRel(`${cleanStem}_${newId().slice(0, 6)}.${ext}`);
    const payload = { mime, data: input.data, at: Date.now() };
    await this.pluginKvSet(PET_ASSETS_NS, rel, payload);
    this.mirrorPetAssetToNative(rel, mime, input.data);
    return { path: toPetAssetPath(rel), rel, mime };
  }

  /** 读取桌宠专属持久化资产（支持 pet-asset: 前缀，若 IDB 缺失而原生镜像有备份则自动回填） */
  async readPetAssetItem(rawPath: string): Promise<{ meta: TempFileMeta; content: TempFileContent } | null> {
    let rel: string;
    try {
      rel = normalizePetAssetRel(rawPath);
    } catch {
      return null;
    }
    let rec = (await this.pluginKvGet(PET_ASSETS_NS, rel).catch(() => undefined)) as { mime?: string; data?: string; at?: number } | undefined;
    if (!rec?.data && this.bridge && this.supports('backup.asset_get')) {
      const mirrored = await this.bridge.native<{ mime?: string; data?: string }>('backup.asset_get', { rel }).catch(() => null);
      if (mirrored?.data) {
        rec = { mime: mirrored.mime || 'image/png', data: mirrored.data, at: Date.now() };
        await this.pluginKvSet(PET_ASSETS_NS, rel, rec).catch(() => {});
      }
    }
    if (!rec?.data) return null;
    const mime = rec.mime || 'image/png';
    return {
      meta: {
        path: toPetAssetPath(rel),
        rel,
        name: rel.split('/').pop() || rel,
        mime,
        size: Math.floor((rec.data.length * 3) / 4),
        kind: 'image',
        source: 'draw',
        at: rec.at || Date.now(),
      },
      content: { mime, data: rec.data },
    };
  }

  /** 启动时静默把老桌宠角色里仍在 temp: 里的立绘/动作帧迁移到独立 pet-assets 命名空间，防被 LRU 顶掉 */
  private async migrateLegacyPetTempAssets(bundle: PetStoreBundle): Promise<number> {
    const legacyUrls = collectPetAssetUrls(bundle.characters, 'temp:');
    if (legacyUrls.length === 0) return 0;
    const replacements = new Map<string, string>();
    for (const oldUrl of legacyUrls) {
      const hit = await readTempFile(this.tempKv(), oldUrl).catch(() => null);
      if (!hit?.content?.data) continue;
      const saved = await this.writePetAssetItem({
        name: hit.meta.name || 'pet_migrated.png',
        mime: hit.meta.mime || hit.content.mime || 'image/png',
        data: hit.content.data,
      });
      replacements.set(oldUrl, saved.path);
    }
    if (replacements.size === 0) return 0;
    const cur = this.state.petBundle ?? bundle;
    const { characters, changed } = rewritePetAssetUrls(cur.characters, replacements);
    if (changed) {
      await this.savePetBundle({ ...cur, characters }, true);
    }
    return replacements.size;
  }

  async writeTempFileItem(input: { path?: string; name: string; mime?: string; text?: string; data?: string; source?: TempFileSource }): Promise<TempFileMeta> {
    const saved = await saveTempFile(this.tempKv(), { ...input, sessionId: this.state.sessionId ?? undefined });
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:temp-files-changed'));
    return saved;
  }

  async removeTempFileItem(path: string): Promise<boolean> {
    const ok = await deleteTempFile(this.tempKv(), path);
    if (ok && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:temp-files-changed'));
    return ok;
  }

  async purgeTempFiles(olderThanDays = 0): Promise<number> {
    const n = await clearTempFiles(this.tempKv(), olderThanDays);
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('polaris:temp-files-changed'));
    return n;
  }

  async lookImage(path: string, prompt?: string): Promise<{ text: string; model: string; label: string }> {
    return runVisionLook(
      {
        getSettings: () => this.state.settings,
        relay: (req) => this.relay(req),
        tempKv: this.tempKv(),
        getGalleryItems: () => this.state.galleryItems,
      },
      { path, prompt },
    );
  }

  /** 引用计数保活协调器：多模块（流式生成/无限模式/语音朗读/跨应用）共用前台服务不互相误关 */
  private setKeepAliveReason(
    reason: string,
    active: boolean,
    meta?: { title?: string; text?: string; state?: string; mode?: 'task' | 'media' },
  ): void {
    if (active) this.keepAliveReasons.add(reason);
    else this.keepAliveReasons.delete(reason);
    if (!this.bridge) return;
    const anyActive = this.keepAliveReasons.size > 0;
    if (this.supports('keep_awake')) {
      void this.bridge.native('keep_awake', { on: this.keepAliveReasons.has('stream') }).catch(() => {});
    }
    if (!this.supports('bg.keepalive')) return;
    if (anyActive) {
      const useMedia = this.keepAliveReasons.has('voice') || this.keepAliveReasons.has('autoFlow');
      void this.bridge.native('bg.keepalive', {
        on: true,
        title: meta?.title || (useMedia ? 'Polaris 语音与无限模式' : 'Polaris 正在后台执行任务'),
        text: meta?.text || (useMedia ? '锁屏或切换应用继续播放与续跑' : '切到其他应用或锁屏也会继续完成'),
        state: meta?.state || (this.crossAppPaused ? 'paused' : 'running'),
        mode: meta?.mode || (useMedia ? 'media' : 'task'),
      }).catch(() => {});
    } else if (!this.state.phonePrefs.bgKeepAlive) {
      void this.bridge.native('bg.keepalive', { on: false }).catch(() => {});
    }
  }

  private keepAwake(on: boolean): void {
    this.setKeepAliveReason('stream', on, {
      title: 'Polaris 正在后台执行任务',
      text: '切到其他应用或锁屏也会继续完成',
      state: this.crossAppPaused ? 'paused' : 'running',
      mode: 'task',
    });
  }

  // ------------------------------------------------------------ 跨应用宣传录屏演播（v3.4）

  private isRecorderOrShowcaseActive(): boolean {
    const st = this.state.recorderState;
    return st.status === 'recording' || Boolean(st.showcaseActive) || this.state.recorderPrefs.showcaseOnlyMode;
  }

  updateRecorderPrefs(patch: Partial<ScreenRecorderPrefs>): ScreenRecorderPrefs {
    const next = saveRecorderPrefs(this.kv, normalizeRecorderPrefs({ ...this.state.recorderPrefs, ...patch }));
    this.store.set({ recorderPrefs: next });
    if (this.supports('showcase.config')) {
      void this.bridge
        ?.native('showcase.config', {
          touchFx: next.showcaseTouchFx,
          capsule: next.showcaseCapsule,
          stepBadge: next.showStepBadge,
        })
        .catch(() => {});
    }
    return next;
  }

  async refreshScreenRecorder(): Promise<void> {
    await Promise.all([this.pollScreenRecorderStatus(), this.refreshRecordings()]);
  }

  async pollScreenRecorderStatus(): Promise<void> {
    if (!this.bridge || !this.supports('screen.record.status')) return;
    try {
      const r = await this.bridge.native<Partial<RecorderLiveState>>('screen.record.status');
      if (r && typeof r === 'object') {
        this.store.set((s) => ({
          recorderState: {
            ...s.recorderState,
            status: r.status ?? 'idle',
            recordingId: r.recordingId,
            startedAt: r.startedAt,
            elapsedMs: typeof r.elapsedMs === 'number' ? r.elapsedMs : 0,
            countdownLeft: r.countdownLeft,
            width: r.width,
            height: r.height,
            fps: r.fps,
            audioMode: r.audioMode,
            stepCount: r.stepCount,
            showcaseActive: typeof r.showcaseActive === 'boolean' ? r.showcaseActive : s.recorderState.showcaseActive,
            lastError: r.lastError ?? '',
          },
        }));
      }
    } catch {
      /* ignore */
    }
  }

  async refreshRecordings(): Promise<void> {
    if (!this.bridge || !this.supports('screen.record.list')) return;
    try {
      const r = await this.bridge.native<{ items?: RecordingItem[] }>('screen.record.list');
      if (Array.isArray(r?.items)) {
        this.store.set({ recordings: r.items });
      }
    } catch {
      /* ignore */
    }
  }

  async startScreenRecording(title?: string): Promise<void> {
    if (!this.bridge || !this.supports('screen.record.start')) {
      this.toast('跨应用屏幕录制需要在 Android App 内运行', 'info');
      return;
    }
    const p = this.state.recorderPrefs;
    if (p.privacyHint) {
      this.toast('提示：弹窗选「整个屏幕」即可连续录制外部应用；建议开启勿扰防弹通知', 'info');
    }
    try {
      const r = await this.bridge.native<{ status?: RecorderLiveState['status'] }>('screen.record.start', {
        title: title ?? '',
        resolution: p.resolution,
        fps: p.fps,
        bitrateMbps: p.bitrateMbps,
        audioMode: p.audioMode,
        countdownSec: p.countdownSec,
        shakeToStop: p.shakeToStop,
        autoTrimTailMs: p.autoTrimTailMs,
        showcaseTouchFx: p.showcaseTouchFx,
        showcaseCapsule: p.showcaseCapsule,
        showStepBadge: p.showStepBadge,
      });
      this.store.set((s) => ({
        recorderState: {
          ...s.recorderState,
          status: r?.status ?? (p.countdownSec > 0 ? 'countdown' : 'recording'),
          elapsedMs: 0,
          countdownLeft: p.countdownSec,
          lastError: '',
        },
      }));
    } catch (e) {
      const msg = this.errorText(e);
      if (e instanceof BridgeError && e.code === 'cancelled') {
        this.toast('已取消录屏授权', 'info');
      } else {
        this.toast(msg, 'error');
      }
    }
  }

  async pauseScreenRecording(): Promise<void> {
    if (!this.bridge || !this.supports('screen.record.pause')) return;
    try {
      await this.bridge.native('screen.record.pause');
      this.store.set((s) => ({ recorderState: { ...s.recorderState, status: 'paused' } }));
      this.toast('已暂停录制（跳过隐私操作后点继续）', 'info');
    } catch (e) {
      this.toast(this.errorText(e), 'error');
    }
  }

  async resumeScreenRecording(): Promise<void> {
    if (!this.bridge || !this.supports('screen.record.resume')) return;
    try {
      await this.bridge.native('screen.record.resume');
      this.store.set((s) => ({ recorderState: { ...s.recorderState, status: 'recording' } }));
    } catch (e) {
      this.toast(this.errorText(e), 'error');
    }
  }

  async stopScreenRecording(): Promise<void> {
    if (!this.bridge || !this.supports('screen.record.stop')) return;
    try {
      await this.bridge.native('screen.record.stop');
      this.toast('正在封装成片并写入相册…', 'info');
    } catch (e) {
      this.toast(this.errorText(e), 'error');
    }
  }

  async markScreenRecording(kind: TimelineEventKind, label: string, detail?: string): Promise<void> {
    if (!this.bridge || !this.supports('screen.record.mark')) return;
    try {
      await this.bridge.native('screen.record.mark', { kind, label, ...(detail ? { detail } : {}) });
    } catch {
      /* 静默降级，不打断主对话 */
    }
  }

  async toggleShowcaseOnly(on: boolean): Promise<void> {
    const next = this.updateRecorderPrefs({ showcaseOnlyMode: on });
    if (!this.bridge || !this.supports('showcase.config')) {
      this.toast(on ? '已记录开启独立演出特效（Android App 内可见）' : '已关闭独立演出特效', 'info');
      return;
    }
    try {
      await this.bridge.native('showcase.config', {
        active: on,
        touchFx: next.showcaseTouchFx,
        capsule: next.showcaseCapsule,
        stepBadge: next.showStepBadge,
      });
      this.store.set((s) => ({ recorderState: { ...s.recorderState, showcaseActive: on, showcaseOnly: on } }));
      this.toast(on ? '已开启独立宣传特效层（可配合系统录屏 / scrcpy 使用）' : '已关闭独立宣传特效层', 'info');
    } catch (e) {
      this.updateRecorderPrefs({ showcaseOnlyMode: false });
      this.toast(this.errorText(e), 'error');
      if (e instanceof BridgeError && e.code === 'permission' && this.supports('overlay.open_settings')) {
        void this.bridge.native('overlay.open_settings').catch(() => {});
      }
    }
  }

  async demoShowcaseFx(kind: 'tap' | 'swipe'): Promise<void> {
    if (!this.bridge || !this.supports('showcase.demo')) {
      this.toast('真机悬浮波纹/轨迹演示需要在 Android App 内查看', 'info');
      return;
    }
    try {
      await this.bridge.native('showcase.demo', { kind });
    } catch (e) {
      this.toast(this.errorText(e), 'error');
      if (e instanceof BridgeError && e.code === 'permission' && this.supports('overlay.open_settings')) {
        void this.bridge.native('overlay.open_settings').catch(() => {});
      }
    }
  }

  async shareScreenRecording(id: string, title?: string): Promise<void> {
    if (!this.bridge || !this.supports('screen.record.share')) {
      this.toast('分享视频需要在 Android App 内执行', 'info');
      return;
    }
    try {
      await this.bridge.native('screen.record.share', { id, title: title ?? 'Polaris 演示视频' });
    } catch (e) {
      this.toast(this.errorText(e), 'error');
    }
  }

  async saveScreenRecordingToGallery(id: string): Promise<void> {
    if (!this.bridge || !this.supports('screen.record.save_gallery')) return;
    try {
      await this.bridge.native('screen.record.save_gallery', { id });
      this.toast('已保存到系统相册 Movies/Polaris', 'info');
      await this.refreshRecordings();
    } catch (e) {
      this.toast(this.errorText(e), 'error');
    }
  }

  async deleteScreenRecording(id: string): Promise<void> {
    if (!this.bridge || !this.supports('screen.record.delete')) return;
    try {
      await this.bridge.native('screen.record.delete', { id });
      this.store.set((s) => ({ recordings: s.recordings.filter((x) => x.id !== id) }));
      this.toast('已删除录屏作品', 'info');
    } catch (e) {
      this.toast(this.errorText(e), 'error');
    }
  }

  async trimScreenRecording(id: string, startMs: number, endMs: number): Promise<RecordingItem | null> {
    if (!this.bridge || !this.supports('screen.record.trim')) {
      this.toast('无损裁剪需要在 Android App 内执行', 'info');
      return null;
    }
    try {
      const r = await this.bridge.native<{ item?: RecordingItem }>('screen.record.trim', { id, startMs, endMs });
      if (r?.item) {
        this.store.set((s) => ({ recordings: [r.item!, ...s.recordings.filter((x) => x.id !== r.item!.id)] }));
        this.toast('无损精剪完成，已生成新作品并存入相册', 'info');
        return r.item;
      }
      return null;
    } catch (e) {
      this.toast(this.errorText(e), 'error');
      return null;
    }
  }

  // ------------------------------------------------------------ 桌宠系统（v4.0 白模/组装/物理/行为/跨应用同步）

  private petKv() {
    return {
      get: (k: string) => this.pluginKvGet(PET_NS, k),
      set: (k: string, v: unknown) => this.pluginKvSet(PET_NS, k, v),
      keys: () => this.pluginKvKeys(PET_NS),
    };
  }

  async loadPetState(): Promise<PetStoreBundle> {
    const bundle = await loadPetBundle(this.petKv());
    this.store.set({ petBundle: bundle });
    this.syncNativeOverlayPet(bundle);
    return bundle;
  }

  async savePetBundle(next: PetStoreBundle, silent = false): Promise<void> {
    const prev = this.state.petBundle;
    this.store.set({ petBundle: next });
    const kv = this.petKv();
    // 仅写入发生变更的 key，避免每次改动都并发开 6 个写事务造成写放大
    const tasks: Array<Promise<void>> = [];
    if (!prev || prev.prefs !== next.prefs) tasks.push(savePetPrefs(kv, next.prefs));
    if (!prev || prev.characters !== next.characters) tasks.push(savePetCharacters(kv, next.characters));
    if (!prev || prev.customRigs !== next.customRigs) tasks.push(savePetCustomRigs(kv, next.customRigs));
    if (!prev || prev.customParts !== next.customParts) tasks.push(savePetCustomParts(kv, next.customParts));
    if (!prev || prev.customMotions !== next.customMotions) tasks.push(savePetCustomMotions(kv, next.customMotions));
    if (!prev || prev.rules !== next.rules) tasks.push(savePetRules(kv, next.rules));
    try {
      if (tasks.length > 0) await Promise.all(tasks);
    } catch (e) {
      if (prev) this.store.set({ petBundle: prev });
      console.error('[polaris-phone] 保存桌宠数据失败', e);
      this.toast(this.formatStorageError(e, '桌宠数据保存失败'), 'error');
      throw e;
    }
    if (!silent) this.syncNativeOverlayPet(next);
    if (!this.state.storageAnomaly) {
      updateDataSentinel(this.kv, {
        hasCustomPet: hasCustomizedPetBundle(next),
        petEnabled: Boolean(next.prefs.enabled),
      });
      this.scheduleAutoBackup('pet', 5_000);
    }
  }

  /** 高频互动/对话结束带来的桌宠内驱（drives）变动：3 秒防抖单 key 落盘，消除写放大 */
  savePetDrivesDebounced(nextChars: PetCharacterDoc[]): void {
    const cur = this.state.petBundle;
    if (!cur) return;
    this.store.set({ petBundle: { ...cur, characters: nextChars } });
    this.pendingPetDrivesChars = nextChars;
    if (this.petDrivesTimer !== undefined) clearTimeout(this.petDrivesTimer);
    this.petDrivesTimer = setTimeout(() => {
      this.flushPendingPetDrives();
    }, 3_000);
  }

  private flushPendingPetDrives(): void {
    if (this.petDrivesTimer !== undefined) {
      clearTimeout(this.petDrivesTimer);
      this.petDrivesTimer = undefined;
    }
    const chars = this.pendingPetDrivesChars;
    if (!chars) return;
    this.pendingPetDrivesChars = null;
    void savePetCharacters(this.petKv(), chars).catch((e) => {
      console.warn('[polaris-phone] 桌宠情绪内驱落盘失败', e);
    });
  }

  async updatePetPrefs(patch: Partial<PetPrefs>): Promise<void> {
    const cur = this.state.petBundle ?? (await this.loadPetState());
    const nextPrefs: PetPrefs = {
      ...cur.prefs,
      ...patch,
      scale: Math.max(0.5, Math.min(2.2, Number(patch.scale ?? cur.prefs.scale) || 1)),
    };
    const next = { ...cur, prefs: nextPrefs };
    this.store.set({ petBundle: next });
    try {
      await savePetPrefs(this.petKv(), nextPrefs);
    } catch (e) {
      this.store.set({ petBundle: cur });
      console.error('[polaris-phone] 保存桌宠偏好失败', e);
      this.toast(this.formatStorageError(e, '桌宠设置保存失败'), 'error');
      throw e;
    }
    this.syncNativeOverlayPet(next);
    if (!this.state.storageAnomaly) {
      updateDataSentinel(this.kv, {
        hasCustomPet: hasCustomizedPetBundle(next),
        petEnabled: Boolean(nextPrefs.enabled),
      });
      this.scheduleAutoBackup('pet', 5_000);
    }
  }

  emitPetEvent(ev: WorldEvent): void {
    if (!this.state.petBundle?.prefs.enabled) return;
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('polaris:pet-event', { detail: ev }));
    }
  }

  dispatchPetIntents(intents: PetIntent[], characterId?: string): void {
    if (!intents.length) return;
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('polaris:pet-intents', { detail: { intents, characterId } }));
    }
  }

  notePetInteraction(summary: string): void {
    const t = summary.trim();
    if (!t) return;
    this.petRecentActions = [...this.petRecentActions.slice(-5), t];
  }

  async vibrateLight(ms = 20): Promise<void> {
    if (!this.bridge || !this.supports('vibrate')) return;
    await this.bridge.native('vibrate', { ms: Math.max(10, Math.min(120, ms)) }).catch(() => {});
  }

  /** 手机端一站式 2D 角色生成（可完全不经对话 AI，由表单直调画图模型）：绿幕生图 → 本地 BFS 抠透明 → 可选眨眼/笑眼 → 存 temp: */
  async generateAnimePetSprite(opts: {
    name: string;
    appearancePrompt: string;
    gender?: 'female' | 'male' | 'neutral';
    proportion?: 'normal' | 'chibi';
    referenceImage?: string;
    generateExpressions?: boolean;
    onProgress?: (stage: string) => void;
  }): Promise<{ basePath: string; blinkPath?: string; happyPath?: string; avatarPath?: string }> {
    const proportion = opts.proportion === 'chibi' ? 'chibi' : 'normal';
    const isNormal = proportion === 'normal';
    const headRatio = isNormal ? DEFAULT_NORMAL_HEAD_RATIO : DEFAULT_CHIBI_HEAD_RATIO;
    const imgSize = isNormal ? '768x1024' : '1024x1024';
    const safeSlug = (opts.name || 'pet').replace(/[^A-Za-z0-9\u4e00-\u9fa5_-]+/g, '_').slice(0, 18) || 'pet';
    const basePrompt = buildAnimeSpriteGenPrompt(opts.appearancePrompt, opts.gender, proportion);

    opts.onProgress?.('正在调用画图模型生成主立绘…');
    const drawn = await this.drawImage({
      prompt: basePrompt,
      size: imgSize,
      n: 1,
      usePersona: false,
      ...(opts.referenceImage ? { referenceImage: opts.referenceImage } : {}),
      addToGallery: false,
      scene: `桌宠·${opts.name}`,
    });
    const rawBaseUrl = drawn[0]?.dataUrl;
    if (!rawBaseUrl) throw new Error('画图模型未返回有效图片');

    opts.onProgress?.('正在本地离线抠透明并裁切头像…');
    const cutBase = await autoCutoutSpriteDataUrl(rawBaseUrl, null, { proportion, headRatio });
    const saveDataUrl = async (fileName: string, dataUrl: string): Promise<string> => {
      const m = /^data:([^;]+);base64,(.+)$/i.exec(dataUrl);
      const saved = await this.writePetAssetItem({
        name: fileName,
        mime: m?.[1] || 'image/png',
        data: m?.[2] || dataUrl,
      });
      return saved.path;
    };
    const basePath = await saveDataUrl(`pet_${safeSlug}_base.png`, cutBase.spriteDataUrl);
    const avatarPath = await saveDataUrl(`pet_${safeSlug}_avatar.png`, cutBase.avatarDataUrl);

    let blinkPath: string | undefined;
    let happyPath: string | undefined;
    if (opts.generateExpressions !== false) {
      opts.onProgress?.('正在生成自然眨眼表情…');
      try {
        const blinkDrawn = await this.drawImage({
          prompt:
            'Keep the EXACT same character, EXACT same body proportions, pose, position, size, hair, outfit, and solid flat pure green #00FF00 background pixel-for-pixel. ONLY change the eyes to gently closed peaceful blinking eyelashes.',
          size: imgSize,
          n: 1,
          referenceImage: rawBaseUrl,
          addToGallery: false,
          scene: `桌宠·${opts.name}·眨眼`,
        });
        if (blinkDrawn[0]?.dataUrl) {
          const cutBlink = await autoCutoutSpriteDataUrl(blinkDrawn[0].dataUrl, cutBase.box, { proportion, headRatio });
          const blendedBlink = await blendFaceVariantDataUrl(cutBase.spriteDataUrl, cutBlink.spriteDataUrl, proportion, headRatio);
          blinkPath = await saveDataUrl(`pet_${safeSlug}_blink.png`, blendedBlink);
        }
      } catch {
        /* 若画图上游不支持 img2img，静默降级为单图网格动画 */
      }
      opts.onProgress?.('正在生成明朗笑眼表情…');
      try {
        const happyDrawn = await this.drawImage({
          prompt:
            'Keep the EXACT same character, EXACT same body proportions, pose, position, size, hair, outfit, and solid flat pure green #00FF00 background pixel-for-pixel. ONLY change the expression to a bright joyful smile with curved smiling eyes (^ ^) and subtle blush.',
          size: imgSize,
          n: 1,
          referenceImage: rawBaseUrl,
          addToGallery: false,
          scene: `桌宠·${opts.name}·开心`,
        });
        if (happyDrawn[0]?.dataUrl) {
          const cutHappy = await autoCutoutSpriteDataUrl(happyDrawn[0].dataUrl, cutBase.box, { proportion, headRatio });
          const blendedHappy = await blendFaceVariantDataUrl(cutBase.spriteDataUrl, cutHappy.spriteDataUrl, proportion, headRatio);
          happyPath = await saveDataUrl(`pet_${safeSlug}_happy.png`, blendedHappy);
        }
      } catch {
        /* 忽略可选笑眼失败 */
      }
    }
    return { basePath, avatarPath, ...(blinkPath ? { blinkPath } : {}), ...(happyPath ? { happyPath } : {}) };
  }

  /** 将角色图片路径（./pet/*、pet-asset:、temp:、data:）统一解析为可用于 <img> 或图生图参考的 dataUrl */
  async resolvePetImageDataUrl(rawUrl: string): Promise<string | null> {
    if (!rawUrl) return null;
    if (rawUrl.startsWith('data:')) return rawUrl;
    if (isStoredAssetUrl(rawUrl)) {
      const res = await this.readTempFileItem(rawUrl);
      if (!res?.content?.data) return null;
      return `data:${res.meta.mime || 'image/png'};base64,${res.content.data}`;
    }
    try {
      const resp = await fetch(rawUrl);
      if (!resp.ok) return null;
      const mime = resp.headers.get('content-type') || 'image/png';
      const bytes = new Uint8Array(await resp.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return `data:${mime};base64,${btoa(bin)}`;
    } catch {
      return null;
    }
  }

  /**
   * 桌宠动作帧生成的【唯一实现】：对话 AI 工具 pet_character(generate_motion_frames) 与工坊「直出」共用。
   * 修复三处旧缺陷：① 参考图矛盾（透明底立绘却要求绿幕）→ 明确「参考图只定身份/画风，输出必须纯绿幕」；
   * ② 逐帧各自缩放忽大忽小 → 传 alignToBox 对齐主立绘目标宽高；③ 一次一帧 → 支持 frameCount 链式参考。
   */
  async generateMotionPoseFrames(opts: {
    character: PetCharacterDoc;
    motionId: string;
    poseDesc: string;
    frameCount?: number;
    fps?: number;
    pingPong?: boolean;
    onProgress?: (stage: string) => void;
  }): Promise<{ framePaths: string[]; fps: number; pingPong: boolean }> {
    const target = opts.character;
    const total = Math.max(1, Math.min(16, Math.round(opts.frameCount ?? 1)));
    const fps = Math.max(1, Math.min(24, Math.round(opts.fps ?? 5)));
    const pingPong = opts.pingPong ?? total >= 3;
    const proportion = target.proportion === 'chibi' ? 'chibi' : 'normal';
    const imgSize = proportion === 'normal' ? '768x1024' : '1024x1024';
    const headRatio = target.headRatio;

    const baseSrc = target.atlas?.layers?.[0]?.url || target.spriteBase?.idleUrl || '';
    const baseDataUrl = baseSrc ? await this.resolvePetImageDataUrl(baseSrc) : null;
    if (!baseDataUrl) {
      throw new Error('找不到当前角色的主立绘，无法按形象图生成动作帧');
    }

    // 主立绘在输出画布坐标系下的内容 box，作为全部动作帧的统一对齐基准（防忽大忽小）
    opts.onProgress?.('正在解析主立绘对齐基准…');
    const baseCut = await autoCutoutSpriteDataUrl(baseDataUrl, null, { proportion, headRatio });
    const alignToBox = baseCut.box;

    const desc = opts.poseDesc.trim();
    if (!desc) throw new Error('generate_motion_frames 需要提供 poseDesc（动作姿态描述）');

    const framePaths: string[] = [];
    let prevRawDataUrl: string | null = null;
    for (let i = 0; i < total; i++) {
      opts.onProgress?.(`正在生成第 ${i + 1}/${total} 帧…`);
      // 第 1 帧参考主立绘；后续帧参考上一帧原始绿幕图，保证道具/姿势连续
      const referenceImage = i === 0 ? baseDataUrl : prevRawDataUrl ?? baseDataUrl;
      const prompt =
        `Using the reference image ONLY as the identity / face / hair / outfit / art-style guide, ` +
        `draw the SAME character in this action pose: ${desc}. ` +
        `Output MUST be isolated on a solid flat pure chroma-key green background #00FF00 (RGB 0,255,0), ` +
        `even if the reference image has a transparent background — the reference defines the character, NOT the background. ` +
        `Full body from head to shoes completely inside frame with generous margin, consistent body size and framing, ` +
        `NO text, NO watermark, NO floor shadow.` +
        (total > 1 ? ` This is frame ${i + 1} of ${total} of one continuous motion; keep character, outfit and prop placement identical across frames.` : '');
      const drawn = await this.drawImage({
        prompt,
        size: imgSize,
        n: 1,
        usePersona: false,
        referenceImage,
        addToGallery: false,
        scene: `桌宠动作·${target.name}·${opts.motionId}`,
      });
      const rawUrl = drawn[0]?.dataUrl;
      if (!rawUrl) throw new Error(`第 ${i + 1}/${total} 帧画图失败：画图模型未返回图片`);
      prevRawDataUrl = rawUrl;

      // 本地去绿 + 对齐主立绘目标宽高（本帧仍按自身 box 裁切，坐姿/睡姿不被裁）
      const cut = await autoCutoutSpriteDataUrl(rawUrl, null, { proportion, headRatio, alignToBox });
      if (cut.box.width < 8 || cut.box.height < 8) {
        throw new Error(`第 ${i + 1}/${total} 帧抠图后人物区域过小（${cut.box.width}×${cut.box.height}），已中止以免坏帧进入播放序列`);
      }
      const m = /^data:([^;]+);base64,(.+)$/i.exec(cut.spriteDataUrl);
      const saved = await this.writePetAssetItem({
        name: `${target.id}_${opts.motionId}_gen_${Date.now().toString(36)}_${i + 1}.png`,
        mime: m?.[1] || 'image/png',
        data: m?.[2] || cut.spriteDataUrl,
      });
      framePaths.push(saved.path);
    }
    opts.onProgress?.(`已生成 ${framePaths.length} 帧透明姿态图`);
    return { framePaths, fps, pingPong };
  }

  /** 单帧兼容封装：工坊旧调用点保留，内部统一走 generateMotionPoseFrames */
  async generatePetMotionPoseFrame(opts: {
    character: PetCharacterDoc;
    motionId: string;
    poseDesc: string;
  }): Promise<string> {
    const res = await this.generateMotionPoseFrames({ ...opts, frameCount: 1 });
    return res.framePaths[0];
  }

  /** 手动删除桌宠角色（内置角色记入 deletedSeedIds，刷新不复活） */
  async deletePetCharacter(targetId: string): Promise<void> {
    const cur = this.state.petBundle ?? (await this.loadPetState());
    const next = removeCharacterFromBundle(cur, targetId);
    await this.savePetBundle(next);
  }

  /** 一键恢复被删除的内置默认角色 */
  async restoreDefaultPetCharacters(): Promise<void> {
    const cur = this.state.petBundle ?? (await this.loadPetState());
    const next = restoreDefaultSeedsInBundle(cur);
    await this.savePetBundle(next);
  }

  /** Phase 2 桥接：把当前活跃桌宠外观（含漫级 128px 透明动漫头像）同步给 Android 原生悬浮窗 */
  private syncNativeOverlayPet(bundle: PetStoreBundle): void {
    if (!this.bridge || !this.supports('pet.overlay.sync')) return;
    const enabled = bundle.prefs.enabled && bundle.prefs.nativeOverlayPet;
    const active = bundle.characters.find((c) => c.id === bundle.prefs.activeCharacterId) ?? bundle.characters[0];
    if (!enabled || !active) {
      void this.bridge.native('pet.overlay.sync', { enabled: false }).catch(() => {});
      return;
    }
    const earsId = active.equipped.ears?.[0]?.partId ?? '';
    const hatId = active.equipped.hat?.[0]?.partId ?? '';
    const avatarSrc = active.atlas?.avatarUrl || active.spriteBase?.idleUrl || '';
    const pushSpec = (avatarBase64 = '') => {
      void this.bridge
        ?.native('pet.overlay.sync', {
          enabled: true,
          id: active.id,
          name: active.name,
          rigId: active.rigId,
          palette: active.palette,
          ears: earsId,
          hat: hatId,
          ...(avatarBase64 ? { avatarBase64 } : {}),
        })
        .catch(() => {});
    };
    if (!avatarSrc) {
      pushSpec();
      return;
    }
    if (isStoredAssetUrl(avatarSrc)) {
      void this.readTempFileItem(avatarSrc)
        .then((res) => pushSpec(res?.content?.data ?? ''))
        .catch(() => pushSpec());
      return;
    }
    if (avatarSrc.startsWith('data:image/')) {
      const idx = avatarSrc.indexOf(',');
      pushSpec(idx >= 0 ? avatarSrc.slice(idx + 1) : '');
      return;
    }
    void fetch(avatarSrc)
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((buf) => {
        if (!buf) return pushSpec();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        pushSpec(btoa(bin));
      })
      .catch(() => pushSpec());
  }

  // ------------------------------------------------------------ 聊天室与主动发消息

  private chatroomKv(): ChatroomKv {
    if (!this.cachedChatroomKv) {
      this.cachedChatroomKv = {
        get: (k) => this.pluginKvGet(CHATROOM_NS, k),
        set: (k, v) => this.pluginKvSet(CHATROOM_NS, k, v),
        keys: () => this.pluginKvKeys(CHATROOM_NS),
      };
    }
    return this.cachedChatroomKv;
  }

  private recordChatroomUsage(usage: Usage | undefined, modelId?: string): void {
    if (!usage) return;
    const inputTokens = usage.totalPromptTokens ?? usage.promptTokens ?? 0;
    const outputTokens = usage.completionTokens ?? 0;
    if (inputTokens <= 0 && outputTokens <= 0) return;
    void recordTokenUsage(
      {
        get: (k) => this.pluginKvGet(TOKEN_LEDGER_NS, k),
        set: (k, v) => this.pluginKvSet(TOKEN_LEDGER_NS, k, v),
        keys: () => this.pluginKvKeys(TOKEN_LEDGER_NS),
      },
      {
        at: Date.now(),
        inputTokens,
        outputTokens,
        durationMs: 0,
        tps: 0,
        cachedTokens: usage.cacheReadTokens,
        cacheCreationTokens: usage.cacheWriteTokens,
        model: modelId || 'chatroom',
      },
    ).catch(() => {});
  }

  /** 将当前活跃聊天室/模型/情报源/去重状态同步到 Android 私有沙箱，供退应用后原生离线服务直接运行 */
  private async syncOfflineProactiveSnapshot(bundle: ChatRoomBundle): Promise<void> {
    if (!this.bridge || !this.supports('proactive.sync_snapshot')) return;
    try {
      const resolved = resolveActiveModel(this.state.settings, bundle.schedule.chatModelRef ?? bundle.schedule.scoutModelRef ?? undefined);
      let llm: OfflineProactiveSnapshot['llm'] = null;
      if (resolved) {
        const proto = effectiveProtocol(resolved.provider, resolved.model);
        const base = resolved.provider.baseUrl.replace(/\/+$/, '');
        const path =
          proto === 'anthropic'
            ? (resolved.provider.chatPath && resolved.provider.chatPath !== '/chat/completions' ? resolved.provider.chatPath : '/v1/messages')
            : (resolved.provider.chatPath || '/chat/completions');
        const endpoint = base.endsWith(path) ? base : `${base}${path.startsWith('/') ? '' : '/'}${path}`;
        llm = {
          protocol: proto === 'anthropic' ? 'anthropic' : 'openai',
          endpoint,
          apiKey: resolvePrimaryKey(resolved.provider)?.key ?? resolved.provider.apiKey ?? '',
          model: resolved.model.id,
          headers: resolved.provider.headers ?? {},
        };
      }
      const targetRoom = bundle.rooms.find((r) => r.proactiveEnabled) ?? null;
      // 全部房间都关了就撤销离线快照，原生侧不再按旧画像发请求
      if (!targetRoom) {
        if (this.supports('proactive.cancel')) await this.bridge.native('proactive.cancel').catch(() => undefined);
        return;
      }
      const roomPersonas = targetRoom
        ? targetRoom.memberIds
            .map((id) => bundle.personas.find((p) => p.id === id))
            .filter((p): p is NonNullable<typeof p> => Boolean(p))
            .map((p) => ({ id: p.id, name: p.name, persona: p.persona }))
        : [];
      const seen = await loadSeenCache(this.chatroomKv());
      const userProfile = this.state.settings.memory.enabled ? this.assembleMemoryTextFor('android-proactive') : '';
      const snapshot: OfflineProactiveSnapshot = {
        version: 1,
        syncedAt: Date.now(),
        city: this.state.settings.map?.transitCity?.trim() || '',
        ...(userProfile ? { userProfile } : {}),
        llm,
        schedule: {
          enabled: bundle.schedule.enabled,
          intervalMin: bundle.schedule.intervalMin,
          dailyCap: bundle.schedule.dailyCap,
          minCooldownMin: bundle.schedule.minCooldownMin,
          quietEnabled: bundle.schedule.quietHours.enabled,
          quietStart: bundle.schedule.quietHours.start,
          quietEnd: bundle.schedule.quietHours.end,
          activeWindows: bundle.schedule.activeWindows,
          dailyBanterEnabled: bundle.schedule.dailyBanterEnabled,
        },
        room: targetRoom
          ? {
              id: targetRoom.id,
              name: targetRoom.name,
              mode: targetRoom.mode,
              styleGuide: targetRoom.styleGuide,
              cooldownMin: targetRoom.cooldownMin,
              dailyCap: targetRoom.dailyCap,
              lastProactiveAt: targetRoom.lastProactiveAt ?? 0,
            }
          : null,
        personas: roomPersonas,
        sources: bundle.sources
          .filter((s) => s.enabled)
          .slice(0, 8)
          .map((s) => ({
            id: s.id,
            kind: s.kind,
            title: s.title,
            url: s.config.url,
            query: s.config.query,
            itemsPath: s.config.itemsPath,
            titlePath: s.config.titlePath,
            urlPath: s.config.urlPath,
            snippetPath: s.config.snippetPath,
          })),
        seenUrls: seen.slice(-120).map((x) => x.urlKey),
        seenTitleFps: seen.slice(-120).map((x) => x.titleFp),
        todayDate: bundle.pulseMeta.todayDate,
        todayGlobalCount: bundle.pulseMeta.todayGlobalCount,
      };
      await this.bridge.native('proactive.sync_snapshot', { snapshot });
    } catch {
      /* 桌面或网页桥静默忽略 */
    }
  }

  /** 合流原生离线服务（退应用期间发出）及通知栏 RemoteInput 快捷回复 */
  async drainOfflineProactiveInbox(): Promise<number> {
    if (!this.bridge || !this.supports('proactive.drain_inbox')) return 0;
    try {
      const res = await this.bridge.native<{ entries?: OfflineInboxEntry[] }>('proactive.drain_inbox');
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      if (!entries.length) return 0;
      const { mergedMessages, quickReplies } = await mergeOfflineInbox(this.chatroomKv(), entries);
      if (mergedMessages > 0) {
        await this.refreshChatroomState();
      }
      for (const qr of quickReplies) {
        void this.sendChatRoomMessage(qr.text, qr.roomId);
      }
      return mergedMessages;
    } catch {
      return 0;
    }
  }

  async loadChatroomState(boot = false): Promise<ChatRoomBundle> {
    const kv = this.chatroomKv();
    const bundle = await loadChatRoomBundle(kv);
    const activeId = bundle.rooms.some((r) => r.id === this.state.activeChatRoomId)
      ? this.state.activeChatRoomId
      : (bundle.rooms[0]?.id ?? 'room_banter');
    const page = await loadRoomMessagesPage(kv, activeId, { limit: 60 });
    this.store.set((s) => ({
      chatroomBundle: bundle,
      activeChatRoomId: activeId,
      chatroomMessages: { ...s.chatroomMessages, [activeId]: page.messages },
      chatroomHasMore: { ...s.chatroomHasMore, [activeId]: page.hasMore },
      chatroomLoadedMonths: { ...s.chatroomLoadedMonths, [activeId]: page.loadedMonths },
    }));
    this.syncProactiveSchedule(bundle);
    if (boot) {
      void this.drainOfflineProactiveInbox().then(() => this.checkProactiveCatchUp(true));
    }
    return bundle;
  }

  async refreshChatroomState(roomId?: string): Promise<ChatRoomBundle> {
    const kv = this.chatroomKv();
    const bundle = await loadChatRoomBundle(kv);
    const targetId =
      roomId ||
      (bundle.rooms.some((r) => r.id === this.state.activeChatRoomId)
        ? this.state.activeChatRoomId
        : (bundle.rooms[0]?.id ?? 'room_banter'));
    const curLoaded = this.state.chatroomMessages[targetId]?.length ?? 60;
    const page = await loadRoomMessagesPage(kv, targetId, { limit: Math.max(60, curLoaded) });
    this.store.set((s) => ({
      chatroomBundle: bundle,
      activeChatRoomId: targetId,
      chatroomMessages: { ...s.chatroomMessages, [targetId]: page.messages },
      chatroomHasMore: { ...s.chatroomHasMore, [targetId]: page.hasMore },
      chatroomLoadedMonths: { ...s.chatroomLoadedMonths, [targetId]: page.loadedMonths },
    }));
    this.syncProactiveSchedule(bundle);
    return bundle;
  }

  async loadOlderChatRoomMessages(roomId: string): Promise<number> {
    const loaded = this.state.chatroomLoadedMonths[roomId] ?? [];
    const oldestMonth = loaded[0];
    if (!oldestMonth) return 0;
    const older = await loadRoomMessagesPage(this.chatroomKv(), roomId, { limit: 60, beforeMonth: oldestMonth });
    if (!older.messages.length) {
      this.store.set((s) => ({ chatroomHasMore: { ...s.chatroomHasMore, [roomId]: false } }));
      return 0;
    }
    this.store.set((s) => {
      const cur = s.chatroomMessages[roomId] ?? [];
      const existing = new Set(cur.map((m) => m.id));
      const prepend = older.messages.filter((m) => !existing.has(m.id));
      return {
        chatroomMessages: { ...s.chatroomMessages, [roomId]: [...prepend, ...cur] },
        chatroomHasMore: { ...s.chatroomHasMore, [roomId]: older.hasMore },
        chatroomLoadedMonths: { ...s.chatroomLoadedMonths, [roomId]: [...older.loadedMonths, ...loaded] },
      };
    });
    return older.messages.length;
  }

  async searchChatRoomHistory(roomId: string, query: string): Promise<RoomMessage[]> {
    return searchRoomMessages(this.chatroomKv(), roomId, query, 40);
  }

  openChatRoom(roomId?: string): void {
    const bundle = this.state.chatroomBundle;
    const targetId =
      (roomId && bundle?.rooms.some((r) => r.id === roomId) ? roomId : null) ||
      this.state.activeChatRoomId ||
      bundle?.rooms[0]?.id ||
      'room_banter';
    this.store.set({
      page: 'chatroom',
      activeChatRoomId: targetId,
      drawerOpen: false,
      panelHubOpen: false,
    });
    void this.selectChatRoom(targetId);
  }

  closeChatRoom(): void {
    this.store.set({ page: 'chat', chatroomConfigOpen: false });
  }

  setChatroomConfigOpen(open: boolean): void {
    this.store.set({ chatroomConfigOpen: open });
  }

  async selectChatRoom(roomId: string): Promise<void> {
    const kv = this.chatroomKv();
    await clearRoomUnread(kv, roomId);
    const [bundle, page] = await Promise.all([loadChatRoomBundle(kv), loadRoomMessagesPage(kv, roomId, { limit: 60 })]);
    this.store.set((s) => ({
      chatroomBundle: bundle,
      activeChatRoomId: roomId,
      chatroomMessages: { ...s.chatroomMessages, [roomId]: page.messages },
      chatroomHasMore: { ...s.chatroomHasMore, [roomId]: page.hasMore },
      chatroomLoadedMonths: { ...s.chatroomLoadedMonths, [roomId]: page.loadedMonths },
    }));

    // 进群微热场（Ambient Warmth）：久未打开且开启热闹模式时，静默由群友冒 2 句日常开场，告别冷清
    const room = bundle.rooms.find((r) => r.id === roomId);
    if (
      room &&
      room.proactiveEnabled &&
      bundle.schedule.enabled &&
      bundle.schedule.ambientWarmth &&
      room.vibeLevel === 'lively' &&
      !this.proactiveInFlight &&
      page.messages.length > 0 &&
      Date.now() - (room.lastActivityAt || 0) > Math.max(45, room.cooldownMin) * 60_000
    ) {
      void this.triggerProactivePulse({ roomId, trigger: 'ambient', mode: 'auto', force: false });
    }
  }

  handleNavigateRoute(route: string): void {
    const raw = String(route ?? '').trim();
    if (!raw) return;
    if (raw === 'chatroom' || raw.startsWith('chatroom:')) {
      const roomId = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1).trim() : undefined;
      this.openChatRoom(roomId || undefined);
      return;
    }
    if (raw === 'chat') {
      this.store.set({ page: 'chat', drawerOpen: false, panelHubOpen: false });
    }
  }

  private syncProactiveSchedule(bundle: ChatRoomBundle): void {
    if (typeof window !== 'undefined') {
      window.clearTimeout(this.proactiveTimer);
    } else {
      clearTimeout(this.proactiveTimer);
    }
    this.proactiveTimer = undefined;
    void this.syncOfflineProactiveSnapshot(bundle);
    if (!bundle.schedule.enabled) {
      if (this.supports('proactive.cancel')) {
        void this.bridge?.native('proactive.cancel').catch(() => {});
      }
      return;
    }
    const nextAt = computeNextPulseAt(bundle.schedule, Date.now());
    const delayMs = Math.max(60_000, Math.min(nextAt - Date.now(), 6 * 3_600_000));
    if (typeof window !== 'undefined') {
      this.proactiveTimer = window.setTimeout(() => {
        void this.triggerProactivePulse({ force: false, trigger: 'foreground' });
      }, delayMs);
    }
    if (this.supports('proactive.schedule')) {
      void this.bridge?.native('proactive.schedule', { triggerAt: nextAt, reason: 'chatroom' }).catch(() => {});
    }
  }

  async checkProactiveCatchUp(fromBoot = false): Promise<void> {
    if (!fromBoot) await this.drainOfflineProactiveInbox();
    const bundle = this.state.chatroomBundle ?? (await loadChatRoomBundle(this.chatroomKv()));
    if (!bundle.schedule.enabled) return;
    let pendingFromNative = 0;
    if (fromBoot && this.supports('proactive.consume_pending')) {
      try {
        const res = await this.bridge?.native<{ pendingAt?: number }>('proactive.consume_pending');
        pendingFromNative = Number(res?.pendingAt ?? 0);
      } catch {
        /* 忽略 */
      }
    }
    const now = Date.now();
    const intervalMs = Math.max(15, bundle.schedule.intervalMin) * 60_000;
    const overdue =
      pendingFromNative > 0 ||
      (bundle.pulseMeta.lastPulseAt > 0 && now - bundle.pulseMeta.lastPulseAt >= intervalMs);
    if (overdue && !this.proactiveInFlight) {
      void this.triggerProactivePulse({ force: false, trigger: 'foreground' });
    }
  }

  private async browserExtractForWatch(url: string): Promise<{ title?: string; text: string }> {
    if (!this.bridge || !this.supports('browser.open')) {
      throw new Error('当前环境无原生轻浏览器');
    }
    // 1C-2 后台巡检不得抢前台：不强制折叠(forceMode)、不改 UA、不抢占当前标签与焦点。
    // 请求独立后台标签（backgroundTab），原生侧没有空闲后台目标时返回占用错误，由调用方降级或提示。
    const r = await this.bridge.native<{ title?: string; text?: string; error?: string }>('browser.open', {
      url,
      background: true,
      backgroundTab: true,
      forceMode: false,
    });
    if (r?.error) throw new Error(r.error);
    return { title: r?.title, text: String(r?.text ?? '') };
  }

  respondChatroomApproval(allow: boolean, skipAll = false): void {
    if (skipAll && allow) {
      this.chatroomApprovalsSuppressed = true;
    }
    const resolve = this.chatroomApprovalResolve;
    this.chatroomApprovalResolve = null;
    this.store.set({ chatroomApproval: null });
    resolve?.(allow);
  }

  private async runChatroomLlm(call: LlmTextCall): Promise<string> {
    if (!this.bridge) throw new Error('尚未就绪');
    const resolved = resolveActiveModel(this.state.settings, call.modelRef ?? undefined);
    if (!resolved) throw new Error('请先在「设置 → 模型」配置一个可用对话模型');

    // 显式思考强度优先（来自设置面板），否则深度模式默认 high、快聊默认 off；仍保留 400 low/high/max 自愈
    const effort: ThinkingEffort | null =
      call.effortOverride !== undefined
        ? call.effortOverride
        : call.deep && resolved.model.capabilities.thinking
          ? 'high'
          : 'off';
    const baseCfg = toModelConfig(resolved.provider, resolved.model, effort);
    const thinkingOn = Boolean(resolved.model.capabilities.thinking && effort && effort !== 'off');
    const minBudget = call.deep || thinkingOn
      ? (resolved.model.capabilities.thinking ? 8192 : 3072)
      : (resolved.model.capabilities.thinking ? 4096 : 2048);
    const requested = Math.max(call.maxTokens ?? minBudget, minBudget);
    const effectiveMaxTokens = baseCfg.maxTokens ? Math.min(baseCfg.maxTokens, requested) : requested;
    const reqTimeout = call.deep || thinkingOn ? 180_000 : 90_000;
    const userMessageContent: string | WireContentPart[] = call.userParts?.length ? call.userParts : call.user;

    if (call.allowTools && resolved.model.capabilities.tools) {
      // 全能力 100% 开放：经统一 CapRouter 路由（直出核心 + cap_help/cap_call 按需调用一切能力与插件）
      const chatroomRouterCtx = this.buildCapRouterContext(resolved.model.capabilities.vision, resolved.model.capabilities.tools);
      const tools = buildActiveModelTools(chatroomRouterCtx);
      const chatroomCapDir = buildCapDirectoryPrompt(chatroomRouterCtx);
      const chatroomSystem = chatroomCapDir ? `${call.system}\n\n${chatroomCapDir}` : call.system;
      const needsApproval = makeApprovalPolicy(
        () => this.state.settings,
        () => this.chatroomApprovalsSuppressed,
      );
      if (tools.length > 0) {
        const res = await runAgentLoop({
          model: (msgs, opts) =>
            this.runProviderChat(
              resolved.provider,
              resolved.model,
              effort,
              msgs,
              { ...opts, timeoutMs: reqTimeout },
              { maxTokens: effectiveMaxTokens, notifySwitch: true },
            ),
          messages: [
            { role: 'system', content: chatroomSystem },
            { role: 'user', content: userMessageContent },
          ],
          tools,
          signal: call.signal ?? new AbortController().signal,
          resolveToolCall: (tc) => resolveCapToolCall(tc, chatroomRouterCtx),
          config: {
            maxSteps: call.deep ? 12 : Math.max(6, Math.min(12, this.state.settings.maxSteps || 8)),
            needsApproval: (tool, args) => needsApproval(tool, args),
          },
          hooks: {
            onDelta: (d) => call.onDelta?.(d),
            onReasoning: (r) => call.onReasoning?.(r),
            approve: async (tr, tool) =>
              new Promise<boolean>((resolve) => {
                const req: ApprovalRequest = {
                  callId: tr.id,
                  name: tr.name,
                  label: tool.label || tr.name,
                  summary: tool.summary?.(tr.args) || '',
                  args: tr.args,
                  risk: tool.risk,
                };
                this.chatroomApprovalResolve = resolve;
                this.store.set({ chatroomApproval: req });
                call.signal?.addEventListener(
                  'abort',
                  () => {
                    if (this.chatroomApprovalResolve === resolve) {
                      this.chatroomApprovalResolve = null;
                      this.store.set({ chatroomApproval: null });
                      resolve(false);
                    }
                  },
                  { once: true },
                );
              }),
            onToolStart: (tr) => {
              const tdef = tools.find((x) => x.name === tr.name);
              const label = tdef?.label || tr.name;
              const summary = tdef?.summary?.(tr.args) || '';
              call.onStatus?.(`正在${label}${summary ? `：${summary.slice(0, 20)}` : ''}…`);
              call.onToolStep?.({
                id: tr.id,
                name: tr.name,
                label,
                summary: summary || undefined,
                status: 'running',
              });
              call.onToolTrace?.(tr);
            },
            onToolArgsDelta: (tr) => {
              call.onToolTrace?.(tr);
            },
            onToolEnd: (tr) => {
              const tdef = tools.find((x) => x.name === tr.name);
              const label = tdef?.label || tr.name;
              const summary = tdef?.summary?.(tr.args) || '';
              call.onToolStep?.({
                id: tr.id,
                name: tr.name,
                label,
                summary: summary || undefined,
                status: tr.status === 'done' ? 'done' : 'error',
                resultPreview: tr.result ? tr.result.slice(0, 240) : undefined,
                durationMs: tr.durationMs,
              });
              call.onToolTrace?.(tr);
            },
            onUsage: (u) => {
              call.onUsage?.(u, resolved.model.id);
              this.recordChatroomUsage(u, resolved.model.id);
            },
            onMaxStepsSummary: ({ maxSteps }) => {
              call.onStatus?.(`已达 ${maxSteps} 轮上限，正在整理当前结论…`);
            },
          },
        });
        if (res.stopped === 'error') {
          throw new Error(res.error || '模型调用失败');
        }
        if (res.stopped === 'cancelled') {
          throw new DOMException('已停止', 'AbortError');
        }
        return res.text;
      }
    }

    const r = await this.runProviderChat(
      resolved.provider,
      resolved.model,
      effort,
      [
        { role: 'system', content: call.system },
        { role: 'user', content: userMessageContent },
      ],
      {
        timeoutMs: reqTimeout,
        signal: call.signal,
        onDelta: (d) => call.onDelta?.(d),
        onReasoning: (rChunk) => call.onReasoning?.(rChunk),
      },
      { maxTokens: effectiveMaxTokens, notifySwitch: true },
    );
    if (r.usage) {
      call.onUsage?.(r.usage, resolved.model.id);
      this.recordChatroomUsage(r.usage, resolved.model.id);
    }
    return r.text;
  }

  /** 真人打字节奏逐条弹出：当前正在看本房间时按字数 450~1400ms 逐条出现，展示「xxx 正在输入…」 */
  private async deliverRoomBubblesWithCadence(
    room: ChatRoom,
    messages: RoomMessage[],
    opts: { markUnread?: boolean; markProactiveAt?: number } = {},
  ): Promise<RoomMessage[]> {
    const viewing = this.state.page === 'chatroom' && this.state.activeChatRoomId === room.id;
    const reduceMotion = this.state.settings.ui.chrome.reduceMotion;
    // 不在当前房间或只有 1 条时直接一次落库，避免后台无谓等待
    if (!viewing || messages.length <= 1 || typeof window === 'undefined') {
      await appendRoomMessages(this.chatroomKv(), room.id, messages, opts);
      await this.refreshChatroomState(room.id);
      return messages;
    }

    this.chatroomPlayCancel?.();
    let cancelled = false;
    this.chatroomPlayCancel = () => {
      cancelled = true;
    };

    const delivered: RoomMessage[] = [];
    try {
      for (let i = 0; i < messages.length; i++) {
        if (cancelled) break;
        const msg = messages[i];
        if (i > 0) {
          this.store.set({ chatroomTypingName: msg.senderName });
          const ms = reduceMotion ? 260 : Math.min(1350, Math.max(480, msg.text.length * 24));
          await new Promise<void>((resolve) => {
            const t = window.setTimeout(resolve, ms);
            const prevCancel = this.chatroomPlayCancel;
            this.chatroomPlayCancel = () => {
              cancelled = true;
              window.clearTimeout(t);
              prevCancel?.();
              resolve();
            };
          });
          if (cancelled) break;
        }
        await appendRoomMessages(this.chatroomKv(), room.id, [msg], {
          markUnread: false,
          ...(i === messages.length - 1 && opts.markProactiveAt ? { markProactiveAt: opts.markProactiveAt } : {}),
        });
        delivered.push(msg);
        await this.refreshChatroomState(room.id);
      }
      // 若用户中途插话打断播放，剩下的直接不打扰丢弃（更像真群聊被打断）
      return delivered.length ? delivered : messages.slice(0, 1);
    } finally {
      this.chatroomPlayCancel = null;
      this.store.set({ chatroomTypingName: '' });
    }
  }

  private async notifyChatroomArrival(roomId: string, roomName: string, senderName: string, text: string): Promise<void> {
    const snippet = text.length > 68 ? `${text.slice(0, 68)}…` : text;
    this.emitPetEvent({ kind: 'chat.keyword', at: Date.now(), detail: `${senderName}：${snippet}` });
    if (this.bridge) {
      try {
        await this.bridge.native('notify', {
          title: roomName,
          text: `${senderName}：${snippet}`,
          route: `chatroom:${roomId}`,
          channel: 'chatroom',
        });
      } catch {
        /* 无通知权限时静默，保留未读红点 */
      }
    }
  }

  async triggerProactivePulse(
    opts: {
      roomId?: string;
      topicHint?: string;
      force?: boolean;
      mode?: 'auto' | 'news' | 'daily' | 'deep_scout';
      trigger?: 'foreground' | 'alarm' | 'manual' | 'offline' | 'ambient';
    } = {},
  ): Promise<PulseRunResult> {
    if (this.proactiveInFlight) return this.proactiveInFlight;
    if (!this.bridge) return { status: 'error', mode: 'news', messages: [], note: '应用尚未就绪' };
    const isDeepScout = opts.mode === 'deep_scout';
    // 残留合批定时器先清（防旧值污染本轮已重置的 live 状态）
    if (this.chatroomLiveFlushTimer !== undefined) {
      window.clearTimeout(this.chatroomLiveFlushTimer);
      this.chatroomLiveFlushTimer = undefined;
      this.chatroomLivePending = null;
    }
    this.store.set({
      chatroomProactiveRunning: true,
      chatroomProactiveStatus: isDeepScout ? '自主深度调研启动中…' : '群友刷手机中…',
      ...(isDeepScout ? { chatroomLiveBubbles: [], chatroomLiveProcess: { mode: 'deep', tools: [], durationMs: 0 } } : {}),
    });
    const job = (async (): Promise<PulseRunResult> => {
      try {
        const res = await runProactivePulse(
          {
            kv: this.chatroomKv(),
            relay: (req) => this.bridge!.relay(req),
            llm: (c) => this.runChatroomLlm(c),
            getSearchConfig: () => this.state.settings.webSearch,
            getMemory: () => this.state.memory,
            getMemorySummary: (hint) => this.assembleMemoryTextFor('chatroom', hint),
            getTrustedLocalHosts: () => this.state.settings.trustedLocalHosts,
            getCity: () => this.state.settings.map?.transitCity || '',
            browserExtract: this.supports('browser.open') ? (u) => this.browserExtractForWatch(u) : undefined,
            onProgress: (note) => this.store.set({ chatroomProactiveStatus: note }),
            onSpoken: async (room: ChatRoom, msgs: RoomMessage[]) => {
              const viewing = this.state.page === 'chatroom' && this.state.activeChatRoomId === room.id;
              if (viewing) {
                await clearRoomUnread(this.chatroomKv(), room.id);
              } else {
                const first = msgs[0];
                if (first) void this.notifyChatroomArrival(room.id, room.name, first.senderName, first.text);
              }
            },
          },
          {
            ...opts,
            ...(isDeepScout
              ? {
                  // 合批根因修复：deep_scout 直播回调同样按 40ms 合批，避免逐 delta 广播整页重渲染
                  onLiveBubbles: (live) => this.scheduleChatroomLiveFlush({ bubbles: live }),
                  onProcessUpdate: (trace) => this.scheduleChatroomLiveFlush({ process: trace }),
                }
              : {}),
            deliverBubbles: (room, msgs) =>
              this.deliverRoomBubblesWithCadence(room, msgs, {
                markUnread: !(this.state.page === 'chatroom' && this.state.activeChatRoomId === room.id),
                markProactiveAt: Date.now(),
              }),
          },
        );
        await this.refreshChatroomState(res.roomId || this.state.activeChatRoomId);
        if (opts.force && res.status !== 'spoken') {
          this.toast(res.note, res.status === 'error' ? 'error' : 'info');
        }
        return res;
      } catch (e) {
        const note = e instanceof Error ? e.message : String(e);
        if (opts.force) this.toast(`操作失败：${note}`, 'error');
        return { status: 'error', mode: 'news', messages: [], note };
      } finally {
        this.proactiveInFlight = null;
        // 冲刷残余合批（先于清空执行，防止 40ms 定时器随后把旧值写回）
        this.flushChatroomLiveNow();
        this.store.set({
          chatroomProactiveRunning: false,
          chatroomProactiveStatus: '',
          ...(isDeepScout ? { chatroomLiveBubbles: [], chatroomLiveProcess: null } : {}),
        });
      }
    })();
    this.proactiveInFlight = job;
    return job;
  }

  setChatroomMode(mode: 'fast' | 'deep'): void {
    this.store.set({ chatroomMode: mode });
  }

  setChatroomEffort(effort: ThinkingEffort | null): void {
    this.store.set({ chatroomEffort: effort });
  }

  clearChatRoomLastError(): void {
    this.store.set({ chatroomLastError: null });
  }

  retryChatRoomLastError(): void {
    const err = this.state.chatroomLastError;
    if (!err) return;
    this.store.set({ chatroomLastError: null });
    void this.sendChatRoomMessage(err.retryText, err.roomId, { replyTo: err.replyTo });
  }

  stopChatRoomSend(): void {
    this.chatroomPlayCancel?.();
    this.chatroomPlayCancel = null;
    this.chatroomSendAbort?.abort();
    this.chatroomSendAbort = null;
    if (this.chatroomApprovalResolve) {
      const r = this.chatroomApprovalResolve;
      this.chatroomApprovalResolve = null;
      r(false);
    }
    this.store.set({
      chatroomSending: false,
      chatroomProactiveStatus: '',
      chatroomTypingName: '',
      chatroomLiveBubbles: [],
      chatroomLiveTools: [],
      chatroomLiveProcess: null,
      chatroomApproval: null,
    });
  }

  /** 接收共享 Composer 的多模态 UserContent（文字 + 拍照/相册图片 + 文件），真实传图与文件进聊天室 */
  async sendChatRoomContent(
    content: UserContent,
    roomId?: string,
    opts: { replyTo?: ReplyQuote; deep?: boolean } = {},
  ): Promise<void> {
    if (typeof content === 'string') {
      return this.sendChatRoomMessage(content, roomId, opts);
    }
    const targetId = roomId || this.state.activeChatRoomId;
    const bundle = this.state.chatroomBundle;
    const resolved = resolveActiveModel(this.state.settings, bundle?.schedule.chatModelRef ?? undefined);
    const modelHasVision = Boolean(resolved?.model.capabilities.vision);

    const textLines: string[] = [];
    const attachments: RoomAttachment[] = [];
    const userParts: WireContentPart[] = [];
    let firstImageUrl: string | undefined;

    for (const part of content) {
      if (part.type === 'text') {
        if (part.text.trim()) textLines.push(part.text.trim());
      } else if (part.type === 'image') {
        const dataUrl = `data:${part.mime};base64,${part.data}`;
        if (!firstImageUrl) firstImageUrl = dataUrl;
        let tempPath = part.tempPath;
        if (!tempPath) {
          try {
            const saved = await saveTempFile(
              {
                get: (k) => this.pluginKvGet(TEMP_FILES_NS, k),
                set: (k, v) => this.pluginKvSet(TEMP_FILES_NS, k, v),
                keys: () => this.pluginKvKeys(TEMP_FILES_NS),
              },
              {
                name: part.name || 'chatroom-photo.jpg',
                mime: part.mime,
                data: part.data,
                source: 'upload',
              },
            );
            tempPath = saved.path;
          } catch {
            /* 落盘失败仍继续传图 */
          }
        }
        attachments.push({ kind: 'image', name: part.name || '图片', url: dataUrl, tempPath });
        if (modelHasVision) {
          userParts.push({ type: 'image_url', image_url: { url: dataUrl } });
        } else if (tempPath) {
          userParts.push({
            type: 'text',
            text: `[用户发送了图片 ${part.name || '图片'}，已存为 ${tempPath}；当前模型不支持直接看图，请调用 look({ path: "${tempPath}" }) 查看图片内容后再回复]`,
          });
        }
      } else if (part.type === 'file') {
        attachments.push({ kind: 'file', name: part.name, tempPath: part.tempPath });
        if (part.text) {
          userParts.push({
            type: 'text',
            text: `[附件文件：${part.name}]\n${part.text.slice(0, this.state.settings.runtime.fileTextLimit || 12000)}`,
          });
        } else {
          userParts.push({ type: 'text', text: `[用户发送了文件：${part.name} (${part.mime})]` });
        }
      }
    }

    const displayText = textLines.join('\n') || (attachments.length ? `发了 ${attachments.map((a) => a.name).join('、')}` : '');
    return this.sendChatRoomMessage(displayText, targetId, {
      ...opts,
      imageUrl: firstImageUrl,
      attachments,
      userParts,
    });
  }

  async sendChatRoomMessage(
    text: string,
    roomId?: string,
    opts: {
      replyTo?: ReplyQuote;
      imageUrl?: string;
      imageDesc?: string;
      attachments?: RoomAttachment[];
      userParts?: WireContentPart[];
      deep?: boolean;
    } = {},
  ): Promise<void> {
    const clean = text.trim();
    if ((!clean && !opts.imageUrl && !opts.attachments?.length) || this.state.chatroomSending) return;
    this.chatroomPlayCancel?.();
    const targetId = roomId || this.state.activeChatRoomId;
    const useDeep = opts.deep ?? this.state.chatroomMode === 'deep';
    const effortOverride = this.state.chatroomEffort ?? (useDeep ? 'high' : 'off');
    const ac = new AbortController();
    this.chatroomSendAbort = ac;
    // 上一回合若残留未冲刷的合批定时器，先清掉（其 40ms 后写回会把新回合已清空的 live 状态污染成旧值）
    if (this.chatroomLiveFlushTimer !== undefined) {
      window.clearTimeout(this.chatroomLiveFlushTimer);
      this.chatroomLiveFlushTimer = undefined;
      this.chatroomLivePending = null;
    }
    this.store.set({
      chatroomSending: true,
      chatroomProactiveStatus: useDeep ? '深度思考分析中…' : '',
      chatroomLiveBubbles: [],
      chatroomLiveTools: [],
      chatroomLiveProcess: useDeep ? { mode: 'deep', tools: [], durationMs: 0 } : null,
      chatroomApproval: null,
      chatroomLastError: null,
    });
    try {
      await runChatroomReply(
        {
          kv: this.chatroomKv(),
          llm: (c) => this.runChatroomLlm(c),
          getMemory: () => this.state.memory,
          getMemorySummary: (hint) => this.assembleMemoryTextFor('chatroom', hint),
        },
        targetId,
        clean || '[分享了一张图片]',
        {
          signal: ac.signal,
          deep: useDeep,
          effortOverride,
          replyTo: opts.replyTo,
          imageUrl: opts.imageUrl,
          imageDesc: opts.imageDesc,
          attachments: opts.attachments,
          userParts: opts.userParts,
          onUserSaved: () => {
            void this.refreshChatroomState(targetId);
          },
          onStatus: (st) => this.store.set({ chatroomProactiveStatus: st }),
          // 合批根因修复：live 回调每个 delta 一次裸 store.set 会按 token 频率重渲染整页，
          // 统一走 40ms 合批（对齐主对话 pendingBuffers 机制）
          onLiveBubbles: (live) => {
            const cur = live[live.length - 1];
            this.scheduleChatroomLiveFlush({
              bubbles: live,
              ...(cur ? { typingName: cur.senderName } : {}),
            });
          },
          onLiveTools: (liveTools) => {
            this.scheduleChatroomLiveFlush({ tools: liveTools });
          },
          onProcessUpdate: (trace) => {
            this.scheduleChatroomLiveFlush({ process: trace });
          },
          deliverBubbles: (room, msgs) => this.deliverRoomBubblesWithCadence(room, msgs, { markUnread: false }),
        },
      );
      await clearRoomUnread(this.chatroomKv(), targetId);
      await this.refreshChatroomState(targetId);
    } catch (e) {
      if (!ac.signal.aborted) {
        const msg = this.errorText(e);
        this.store.set({
          chatroomLastError: {
            roomId: targetId,
            text: msg,
            retryText: clean || '[分享了一张图片]',
            replyTo: opts.replyTo,
          },
        });
        this.toast(`回复失败：${msg}`, 'error');
      }
      await this.refreshChatroomState(targetId);
    } finally {
      if (this.chatroomSendAbort === ac) this.chatroomSendAbort = null;
      // 冲刷残余合批（避免 finally 清空后 40ms 定时器又把旧值写回 store）
      this.flushChatroomLiveNow();
      this.store.set({
        chatroomSending: false,
        chatroomProactiveStatus: '',
        chatroomTypingName: '',
        chatroomLiveBubbles: [],
        chatroomLiveTools: [],
        chatroomLiveProcess: null,
        chatroomApproval: null,
      });
    }
  }

  async toggleChatRoomEmoji(roomId: string, msgId: string, emoji: string): Promise<void> {
    const res = await toggleMessageEmojiReaction(this.chatroomKv(), roomId, msgId, emoji, 'user');
    await this.refreshChatroomState(roomId);
    if (res.added && res.topicTitle && (emoji === '😒' || emoji === '👎')) {
      this.toast(`收到，后面少聊「${res.topicTitle}」`, 'info');
    }
  }

  async deleteChatRoomMessage(roomId: string, msgId: string): Promise<void> {
    await deleteRoomMessage(this.chatroomKv(), roomId, msgId);
    await this.refreshChatroomState(roomId);
  }

  async rememberFromChatRoom(text: string): Promise<void> {
    const clean = text.trim().slice(0, 180);
    if (!clean) return;
    const res = await this.addMemoryItem({
      text: clean,
      scope: GLOBAL_MEMORY_SCOPE,
      kind: 'fact',
      source: 'chatroom',
      reason: '聊天室一键收藏',
    });
    this.toast(res.deduped ? '已更新已有相似长期记忆' : '已记入长期记忆', 'info');
  }

  async upgradeChatroomPresets(): Promise<void> {
    const r = await upgradeBuiltinPresets(this.chatroomKv());
    await this.refreshChatroomState();
    const total = r.addedRooms + r.addedPersonas + r.addedSources;
    this.toast(
      total > 0
        ? `已补齐 ${r.addedRooms} 个群、${r.addedPersonas} 位角色、${r.addedSources} 路优质源`
        : '当前已是最新活人氛围群与优质源配置',
      'info',
    );
  }

  async getBackgroundHealth(): Promise<{ ignoringBatteryOpt: boolean; platform: string }> {
    const platform = this.state.device?.platform || this.bridge?.kind || 'web';
    if (!this.bridge || !this.supports('bg.battery_opt_status')) {
      return { ignoringBatteryOpt: false, platform };
    }
    try {
      const r = await this.bridge.native<{ ignoring?: boolean }>('bg.battery_opt_status');
      return { ignoringBatteryOpt: Boolean(r?.ignoring), platform };
    } catch {
      return { ignoringBatteryOpt: false, platform };
    }
  }

  async reactChatRoomMessage(roomId: string, msgId: string, reaction: MessageReaction): Promise<void> {
    const res = await applyMessageReaction(this.chatroomKv(), roomId, msgId, reaction);
    await this.refreshChatroomState(roomId);
    if (res.topicTitle) {
      const tip =
        reaction === 'like'
          ? `已记住你喜欢「${res.topicTitle}」`
          : reaction === 'mute_topic'
            ? `已静音话题「${res.topicTitle}」`
            : `后续会少聊「${res.topicTitle}」`;
      this.toast(tip, 'info');
    }
  }

  async mutateChatroomFromUi<T>(
    target: EvolutionTarget,
    summary: string,
    mutator: (cur: T) => { next: T; summary?: string },
  ): Promise<void> {
    await mutateChatroomEntity<T>(this.chatroomKv(), target, 'user_ui', summary, mutator);
    await this.refreshChatroomState();
  }

  async revertChatroomEvolution(logId: string): Promise<void> {
    const res = await revertEvolutionEntry(this.chatroomKv(), logId);
    await this.refreshChatroomState();
    this.toast(res.message, res.ok ? 'info' : 'error');
  }

  async testWatchSourceNow(sourceId: string): Promise<{ ok: boolean; text: string }> {
    if (!this.bridge) return { ok: false, text: '尚未就绪' };
    const bundle = this.state.chatroomBundle ?? (await loadChatRoomBundle(this.chatroomKv()));
    const src = bundle.sources.find((s) => s.id === sourceId);
    if (!src) return { ok: false, text: '找不到情报源' };
    try {
      const res = await fetchWatchSource(
        (req) => this.bridge!.relay(req),
        src,
        this.state.settings.webSearch,
        { trustedLocalHosts: this.state.settings.trustedLocalHosts, maxItems: 4 },
      );
      const head = res.items.slice(0, 3).map((x, i) => `${i + 1}. ${x.title}`).join(' / ');
      return { ok: true, text: `${res.note || '抓取成功'}${head ? `：${head}` : ''}` };
    } catch (e) {
      return { ok: false, text: e instanceof Error ? e.message : String(e) };
    }
  }

  async testWebSearchConfig(query = '2026 社保 最新政策'): Promise<{ ok: boolean; items: SearchResultItem[]; error?: string }> {
    if (!this.bridge) return { ok: false, items: [], error: '尚未就绪' };
    try {
      const items = await runWebSearch((req) => this.bridge!.relay(req), this.state.settings.webSearch, query, {
        maxResults: 4,
        trustedLocalHosts: this.state.settings.trustedLocalHosts,
      });
      return { ok: true, items };
    } catch (e) {
      return { ok: false, items: [], error: e instanceof Error ? e.message : String(e) };
    }
  }

  openSourceInBrowser(url: string, title?: string): void {
    const clean = String(url ?? '').trim();
    if (!clean) return;
    void this.openBrowser({ url: clean, title, mode: 'full', ua: 'mobile', forceMode: true }).catch(() => {
      void this.bridge?.native('open.url', { url: clean }).catch(() => {
        if (typeof window !== 'undefined') window.open(clean, '_blank', 'noopener');
      });
    });
  }

  openExternalUrl(url: string): void {
    const clean = String(url ?? '').trim();
    if (!clean) return;
    void this.bridge?.native('open.url', { url: clean }).catch(() => {
      if (typeof window !== 'undefined') window.open(clean, '_blank', 'noopener');
    });
  }

  async openBatteryOptSettings(): Promise<void> {
    if (!this.bridge || !this.supports('bg.battery_opt_open')) {
      this.toast('请在手机系统设置 → 应用管理 → Polaris 中开启「无限制/自启动」', 'info');
      return;
    }
    try {
      await this.bridge.native('bg.battery_opt_open');
    } catch (e) {
      this.toast(e instanceof Error ? e.message : '无法打开电池设置', 'error');
    }
  }

  async openAiTraceDetails(messageId: string): Promise<void> {
    if (!this.repo?.listAiTraces) return;
    const details = await this.repo.listAiTraces(messageId);
    this.store.set((s) => ({ aiTraceDetails: { ...s.aiTraceDetails, [messageId]: details } }));
  }

  openAiTraceList(open: boolean): void {
    this.store.set({ aiTraceListOpen: open });
  }
}

export const app = new AppController();
