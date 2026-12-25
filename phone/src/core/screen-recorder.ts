/**
 * 宣传级跨应用录屏演播引擎（纯逻辑层，零 DOM 依赖）：
 * - 录制预设与参数容错归一化（面向抖音/B站竖屏成片规格）；
 * - 16 像素对齐分辨率计算（避开 Android 硬件编码器非对齐崩溃）；
 * - AI 操控时间轴分析（思考等待区间识别、净动作时长、剪辑可省比例）；
 * - 标准 SRT 字幕生成（直接导入剪映/PR 自动对齐操作步骤）；
 * - 无损裁剪后的时间轴重映射；
 * - 抖音 / B 站 UI 遮挡安全区几何计算 + 高聚合 AI 工具 `screen_recorder`。
 */
import type { NativeBridge } from './bridge.ts';
import type { ToolDef } from './loop.ts';
import type { Kv } from './settings.ts';

export const RECORDER_NS = 'screen-recorder';
export const RECORDER_PREFS_KEY = 'prefs';

export type RecorderPresetId = 'douyin_hd' | 'bilibili_60' | 'voiceover' | 'quick_share';
export type AudioRecordMode = 'none' | 'mic';
export type CapsulePosition = 'top' | 'mid_bottom' | 'hidden';
export type TargetPlatform = 'douyin' | 'bilibili';

export interface ScreenRecorderPrefs {
  presetId: RecorderPresetId;
  /** 目标短边分辨率（720 或 1080） */
  resolution: 720 | 1080;
  /** 帧率（30 或 60） */
  fps: 30 | 60;
  /** 视频码率 Mbps（3~24） */
  bitrateMbps: number;
  /** 声音采集：none 静音适合后期配 BGM / mic 麦克风边录边解说 */
  audioMode: AudioRecordMode;
  /** 起录倒计时（秒）：0 或 3，防止把授权弹窗录进去 */
  countdownSec: 0 | 3;
  /** 摇一摇手机停止录制（零穿帮） */
  shakeToStop: boolean;
  /** 随 AI 任务结束自动停止保存（延迟 1.5s 收尾） */
  autoStopOnTaskDone: boolean;
  /** 停止录制后自动无损裁掉末尾穿帮时长（毫秒，0 表示不裁） */
  autoTrimTailMs: number;
  /** AI 触控可视化特效（点击波纹 + 滑动轨迹 + 输入提示） */
  showcaseTouchFx: boolean;
  /** 实况步骤字幕胶囊位置（自动避开抖音/B站界面遮挡） */
  showcaseCapsule: CapsulePosition;
  /** 仅开启演出特效层（不占用 MediaProjection，方便配合系统录屏或电脑 scrcpy） */
  showcaseOnlyMode: boolean;
  /** 触控波纹旁显示步数角标 */
  showStepBadge: boolean;
  /** 预览画布参考平台安全区 */
  previewPlatform: TargetPlatform;
  /** 起录前提示开启免打扰防止弹出微信等隐私通知 */
  privacyHint: boolean;
}

export interface RecorderPreset {
  id: RecorderPresetId;
  label: string;
  desc: string;
  patch: Partial<ScreenRecorderPrefs>;
}

export const RECORDING_PRESETS: RecorderPreset[] = [
  {
    id: 'douyin_hd',
    label: '抖音竖屏高清',
    desc: '1080p · 30fps · 12Mbps · 静音配BGM · 避开右侧/底栏',
    patch: {
      presetId: 'douyin_hd',
      resolution: 1080,
      fps: 30,
      bitrateMbps: 12,
      audioMode: 'none',
      countdownSec: 3,
      showcaseTouchFx: true,
      showcaseCapsule: 'top',
      autoTrimTailMs: 800,
      previewPlatform: 'douyin',
    },
  },
  {
    id: 'bilibili_60',
    label: 'B站丝滑 60fps',
    desc: '1080p · 60fps · 16Mbps · 丝滑操控细节',
    patch: {
      presetId: 'bilibili_60',
      resolution: 1080,
      fps: 60,
      bitrateMbps: 16,
      audioMode: 'none',
      countdownSec: 3,
      showcaseTouchFx: true,
      showcaseCapsule: 'top',
      autoTrimTailMs: 800,
      previewPlatform: 'bilibili',
    },
  },
  {
    id: 'voiceover',
    label: '边录边口播',
    desc: '1080p · 30fps · 麦克风解说 · 同步操作字幕',
    patch: {
      presetId: 'voiceover',
      resolution: 1080,
      fps: 30,
      bitrateMbps: 10,
      audioMode: 'mic',
      countdownSec: 3,
      showcaseTouchFx: true,
      showcaseCapsule: 'mid_bottom',
      autoTrimTailMs: 600,
      previewPlatform: 'douyin',
    },
  },
  {
    id: 'quick_share',
    label: '轻量快传',
    desc: '720p · 30fps · 5Mbps · 体积小适合发微信群',
    patch: {
      presetId: 'quick_share',
      resolution: 720,
      fps: 30,
      bitrateMbps: 5,
      audioMode: 'none',
      countdownSec: 0,
      showcaseTouchFx: true,
      showcaseCapsule: 'top',
      autoTrimTailMs: 0,
      previewPlatform: 'douyin',
    },
  },
];

export const DEFAULT_RECORDER_PREFS: ScreenRecorderPrefs = {
  presetId: 'douyin_hd',
  resolution: 1080,
  fps: 30,
  bitrateMbps: 12,
  audioMode: 'none',
  countdownSec: 3,
  shakeToStop: true,
  autoStopOnTaskDone: false,
  autoTrimTailMs: 800,
  showcaseTouchFx: true,
  showcaseCapsule: 'top',
  showcaseOnlyMode: false,
  showStepBadge: true,
  previewPlatform: 'douyin',
  privacyHint: true,
};

export type RecorderStatusKind = 'idle' | 'countdown' | 'recording' | 'paused';

export interface RecorderLiveState {
  status: RecorderStatusKind;
  recordingId?: string;
  startedAt?: number;
  elapsedMs: number;
  countdownLeft?: number;
  width?: number;
  height?: number;
  fps?: number;
  audioMode?: AudioRecordMode;
  stepCount?: number;
  showcaseActive?: boolean;
  showcaseOnly?: boolean;
  lastError?: string;
}

export const EMPTY_RECORDER_STATE: RecorderLiveState = {
  status: 'idle',
  elapsedMs: 0,
  showcaseActive: false,
  showcaseOnly: false,
};

export type TimelineEventKind =
  | 'prompt'
  | 'thinking_start'
  | 'thinking_end'
  | 'tap'
  | 'swipe'
  | 'input'
  | 'global'
  | 'app_switch'
  | 'pause'
  | 'resume'
  | 'note'
  | 'done';

export interface TimelineEvent {
  tMs: number;
  kind: TimelineEventKind;
  label: string;
  detail?: string;
  app?: string;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
}

export interface RecordingItem {
  id: string;
  title: string;
  createdAt: number;
  durationMs: number;
  sizeBytes: number;
  width: number;
  height: number;
  fps: number;
  audioMode: AudioRecordMode;
  savedToGallery: boolean;
  videoUrl: string;
  srtUrl?: string;
  trimmedFromId?: string;
  events: TimelineEvent[];
}

export interface IdleSpan {
  startMs: number;
  endMs: number;
  durationMs: number;
  label: string;
}

export interface TimelineAnalysis {
  totalMs: number;
  thinkingMs: number;
  activeMs: number;
  saveRatio: number;
  actionCount: number;
  appSwitches: number;
  idleSpans: IdleSpan[];
}

export interface SafeZoneBox {
  id: string;
  label: string;
  /** 占画面百分比（0~100） */
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
}

export interface PlatformSafeLayout {
  platform: TargetPlatform;
  blocked: SafeZoneBox[];
  capsuleAnchors: Record<Exclude<CapsulePosition, 'hidden'>, { topPct: number; label: string }>;
}

const VALID_PRESETS = new Set<RecorderPresetId>(['douyin_hd', 'bilibili_60', 'voiceover', 'quick_share']);
const VALID_CAPSULE = new Set<CapsulePosition>(['top', 'mid_bottom', 'hidden']);
const VALID_KINDS = new Set<TimelineEventKind>([
  'prompt',
  'thinking_start',
  'thinking_end',
  'tap',
  'swipe',
  'input',
  'global',
  'app_switch',
  'pause',
  'resume',
  'note',
  'done',
]);

export function normalizeRecorderPrefs(raw: unknown): ScreenRecorderPrefs {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const presetId = VALID_PRESETS.has(o.presetId as RecorderPresetId)
    ? (o.presetId as RecorderPresetId)
    : DEFAULT_RECORDER_PREFS.presetId;
  const resolution = o.resolution === 720 || o.resolution === 1080 ? o.resolution : DEFAULT_RECORDER_PREFS.resolution;
  const fps = o.fps === 60 || o.fps === 30 ? o.fps : DEFAULT_RECORDER_PREFS.fps;
  const rawBitrate = typeof o.bitrateMbps === 'number' && Number.isFinite(o.bitrateMbps) ? o.bitrateMbps : DEFAULT_RECORDER_PREFS.bitrateMbps;
  const bitrateMbps = Math.max(3, Math.min(24, Math.round(rawBitrate)));
  const audioMode: AudioRecordMode = o.audioMode === 'mic' ? 'mic' : 'none';
  const countdownSec: 0 | 3 = o.countdownSec === 0 ? 0 : 3;
  const rawTrim = typeof o.autoTrimTailMs === 'number' && Number.isFinite(o.autoTrimTailMs) ? o.autoTrimTailMs : DEFAULT_RECORDER_PREFS.autoTrimTailMs;
  const autoTrimTailMs = Math.max(0, Math.min(3000, Math.round(rawTrim / 100) * 100));
  const showcaseCapsule = VALID_CAPSULE.has(o.showcaseCapsule as CapsulePosition)
    ? (o.showcaseCapsule as CapsulePosition)
    : DEFAULT_RECORDER_PREFS.showcaseCapsule;
  const previewPlatform: TargetPlatform = o.previewPlatform === 'bilibili' ? 'bilibili' : 'douyin';

  return {
    presetId,
    resolution,
    fps,
    bitrateMbps,
    audioMode,
    countdownSec,
    shakeToStop: typeof o.shakeToStop === 'boolean' ? o.shakeToStop : DEFAULT_RECORDER_PREFS.shakeToStop,
    autoStopOnTaskDone: typeof o.autoStopOnTaskDone === 'boolean' ? o.autoStopOnTaskDone : DEFAULT_RECORDER_PREFS.autoStopOnTaskDone,
    autoTrimTailMs,
    showcaseTouchFx: typeof o.showcaseTouchFx === 'boolean' ? o.showcaseTouchFx : DEFAULT_RECORDER_PREFS.showcaseTouchFx,
    showcaseCapsule,
    showcaseOnlyMode: typeof o.showcaseOnlyMode === 'boolean' ? o.showcaseOnlyMode : DEFAULT_RECORDER_PREFS.showcaseOnlyMode,
    showStepBadge: typeof o.showStepBadge === 'boolean' ? o.showStepBadge : DEFAULT_RECORDER_PREFS.showStepBadge,
    previewPlatform,
    privacyHint: typeof o.privacyHint === 'boolean' ? o.privacyHint : DEFAULT_RECORDER_PREFS.privacyHint,
  };
}

export function loadRecorderPrefs(kv: Kv): ScreenRecorderPrefs {
  try {
    const raw = kv.get(`${RECORDER_NS}:${RECORDER_PREFS_KEY}`);
    return normalizeRecorderPrefs(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...DEFAULT_RECORDER_PREFS };
  }
}

export function saveRecorderPrefs(kv: Kv, prefs: ScreenRecorderPrefs): ScreenRecorderPrefs {
  const norm = normalizeRecorderPrefs(prefs);
  kv.set(`${RECORDER_NS}:${RECORDER_PREFS_KEY}`, JSON.stringify(norm));
  return norm;
}

/**
 * 计算严格对齐 16 像素的硬件编码分辨率：
 * 保持手机原始纵横比，短边不超过 targetShortEdge（如 1080 或 720），长边封顶 2560，宽高均为 16 的倍数。
 */
export function alignVideoSize(screenW: number, screenH: number, targetShortEdge: 720 | 1080): { width: number; height: number } {
  const sw = Math.max(320, Math.round(Number.isFinite(screenW) ? screenW : 1080));
  const sh = Math.max(320, Math.round(Number.isFinite(screenH) ? screenH : 2400));
  const shortSide = Math.min(sw, sh);
  let scale = shortSide > targetShortEdge ? targetShortEdge / shortSide : 1;
  let w = Math.round(sw * scale);
  let h = Math.round(sh * scale);
  const longSide = Math.max(w, h);
  if (longSide > 2560) {
    const down = 2560 / longSide;
    w = Math.round(w * down);
    h = Math.round(h * down);
  }
  const align16 = (v: number): number => Math.max(320, Math.floor(v / 16) * 16);
  return { width: align16(w), height: align16(h) };
}

export function normalizeTimelineEvents(raw: unknown): TimelineEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: TimelineEvent[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const kind = VALID_KINDS.has(o.kind as TimelineEventKind) ? (o.kind as TimelineEventKind) : 'note';
    const tMs = typeof o.tMs === 'number' && Number.isFinite(o.tMs) ? Math.max(0, Math.round(o.tMs)) : 0;
    const label = typeof o.label === 'string' ? o.label.trim().slice(0, 120) : '';
    if (!label && kind !== 'thinking_end' && kind !== 'pause' && kind !== 'resume') continue;
    const ev: TimelineEvent = { tMs, kind, label: label || kind };
    if (typeof o.detail === 'string' && o.detail.trim()) ev.detail = o.detail.trim().slice(0, 160);
    if (typeof o.app === 'string' && o.app.trim()) ev.app = o.app.trim().slice(0, 80);
    if (typeof o.x === 'number' && Number.isFinite(o.x)) ev.x = Math.round(o.x);
    if (typeof o.y === 'number' && Number.isFinite(o.y)) ev.y = Math.round(o.y);
    if (typeof o.x2 === 'number' && Number.isFinite(o.x2)) ev.x2 = Math.round(o.x2);
    if (typeof o.y2 === 'number' && Number.isFinite(o.y2)) ev.y2 = Math.round(o.y2);
    out.push(ev);
  }
  out.sort((a, b) => a.tMs - b.tMs);
  return out;
}

/** 格式化 SRT 标准时间码：HH:MM:SS,mmm */
export function formatSrtTime(ms: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0));
  const h = Math.floor(safe / 3_600_000);
  const m = Math.floor((safe % 3_600_000) / 60_000);
  const s = Math.floor((safe % 60_000) / 1000);
  const rem = safe % 1000;
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const pad3 = (n: number): string => String(n).padStart(3, '0');
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(rem)}`;
}

/** 格式化友好时长（mm:ss） */
export function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0));
  const totalSec = Math.floor(safe / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** 格式化文件体积 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 分析录屏时间轴：提取 AI 思考等待区间，统计有效操作时长与剪辑可节省比例。
 */
export function analyzeTimeline(eventsInput: TimelineEvent[], durationMs: number): TimelineAnalysis {
  const events = normalizeTimelineEvents(eventsInput);
  const lastEvMs = events.length > 0 ? events[events.length - 1].tMs : 0;
  const totalMs = Math.max(0, Math.round(durationMs > 0 ? durationMs : lastEvMs));
  const idleSpans: IdleSpan[] = [];

  let openThinkStart: number | null = null;
  let openThinkLabel = 'AI 思考等待';
  let actionCount = 0;
  let appSwitches = 0;

  for (const ev of events) {
    if (ev.kind === 'tap' || ev.kind === 'swipe' || ev.kind === 'input' || ev.kind === 'global') {
      actionCount++;
    } else if (ev.kind === 'app_switch') {
      appSwitches++;
    }

    if (ev.kind === 'thinking_start') {
      if (openThinkStart == null) {
        openThinkStart = ev.tMs;
        openThinkLabel = ev.label || 'AI 思考等待';
      }
    } else if (
      openThinkStart != null &&
      (ev.kind === 'thinking_end' ||
        ev.kind === 'tap' ||
        ev.kind === 'swipe' ||
        ev.kind === 'input' ||
        ev.kind === 'global' ||
        ev.kind === 'app_switch' ||
        ev.kind === 'done')
    ) {
      const endMs = Math.min(totalMs || ev.tMs, ev.tMs);
      if (endMs - openThinkStart >= 1200) {
        idleSpans.push({
          startMs: openThinkStart,
          endMs,
          durationMs: endMs - openThinkStart,
          label: openThinkLabel,
        });
      }
      openThinkStart = null;
    }
  }

  if (openThinkStart != null && totalMs - openThinkStart >= 1200) {
    idleSpans.push({
      startMs: openThinkStart,
      endMs: totalMs,
      durationMs: totalMs - openThinkStart,
      label: openThinkLabel,
    });
  }

  const thinkingMs = idleSpans.reduce((acc, s) => acc + s.durationMs, 0);
  const activeMs = Math.max(0, totalMs - thinkingMs);
  const saveRatio = totalMs > 0 ? Number((thinkingMs / totalMs).toFixed(3)) : 0;

  return {
    totalMs,
    thinkingMs,
    activeMs,
    saveRatio,
    actionCount,
    appSwitches,
    idleSpans,
  };
}

export interface SrtOptions {
  /** 是否在字幕中包含「[思考等待 · 可加速]」标记，便于导入剪映后快速定位删减 */
  includeThinkingHints?: boolean;
  /** 单条字幕最短持续时间（ms），默认 1400 */
  minCueMs?: number;
  /** 单条字幕最长持续时间（ms），默认 3600 */
  maxCueMs?: number;
}

/**
 * 将 AI 操控时间轴导出为标准 SRT 字幕文本（UTF-8），可直接拖入剪映 / PR / 必剪自动生成操作字幕。
 */
export function buildSrtFromTimeline(eventsInput: TimelineEvent[], durationMs: number, opts: SrtOptions = {}): string {
  const events = normalizeTimelineEvents(eventsInput);
  const includeThinking = opts.includeThinkingHints ?? true;
  const minCue = Math.max(400, opts.minCueMs ?? 1400);
  const maxCue = Math.max(minCue, opts.maxCueMs ?? 3600);
  const totalMs = Math.max(durationMs || 0, events.length > 0 ? events[events.length - 1].tMs + 1000 : 0);

  const visible = events.filter((e) => {
    if (e.kind === 'thinking_end' || e.kind === 'pause' || e.kind === 'resume') return false;
    if (e.kind === 'thinking_start' && !includeThinking) return false;
    return !!e.label;
  });
  if (visible.length === 0) return '';

  const prefixMap: Partial<Record<TimelineEventKind, string>> = {
    prompt: '指令：',
    tap: '点击：',
    swipe: '滑动：',
    input: '输入：',
    app_switch: '切换应用：',
    global: '系统操作：',
    thinking_start: '[可加速] ',
    done: '完成：',
  };

  const blocks: string[] = [];
  for (let i = 0; i < visible.length; i++) {
    const cur = visible[i];
    const next = visible[i + 1];
    const startMs = cur.tMs;
    let endMs = next ? Math.min(next.tMs - 80, startMs + maxCue) : Math.min(totalMs, startMs + maxCue);
    if (endMs <= startMs + 300) {
      endMs = next ? Math.max(startMs + 350, next.tMs - 40) : startMs + minCue;
    }
    if (next && endMs > next.tMs - 20) {
      endMs = Math.max(startMs + 250, next.tMs - 20);
    }
    const prefix = prefixMap[cur.kind] ?? '';
    const text = cur.label.startsWith(prefix) ? cur.label : `${prefix}${cur.label}`;
    blocks.push(`${blocks.length + 1}\n${formatSrtTime(startMs)} --> ${formatSrtTime(endMs)}\n${text}`);
  }
  return `${blocks.join('\n\n')}\n`;
}

/**
 * 无损裁剪 [startMs, endMs] 后，精准重映射时间轴事件。
 */
export function remapTimelineForTrim(eventsInput: TimelineEvent[], startMs: number, endMs: number): TimelineEvent[] {
  const s = Math.max(0, Math.round(startMs));
  const e = Math.max(s, Math.round(endMs));
  const events = normalizeTimelineEvents(eventsInput);
  const out: TimelineEvent[] = [];

  // 如果裁剪起点正好落在一段思考等待中，补一条 tMs=0 的 thinking_start 保持配对完整
  let inThinkingBeforeStart: TimelineEvent | null = null;
  for (const ev of events) {
    if (ev.tMs < s) {
      if (ev.kind === 'thinking_start') inThinkingBeforeStart = ev;
      else if (ev.kind === 'thinking_end' || ev.kind === 'tap' || ev.kind === 'swipe' || ev.kind === 'input' || ev.kind === 'done') {
        inThinkingBeforeStart = null;
      }
      continue;
    }
    if (ev.tMs > e) break;
    if (inThinkingBeforeStart && out.length === 0 && ev.kind !== 'thinking_start') {
      out.push({ ...inThinkingBeforeStart, tMs: 0 });
      inThinkingBeforeStart = null;
    }
    out.push({ ...ev, tMs: Math.max(0, ev.tMs - s) });
  }
  return out;
}

/**
 * 抖音 / B 站竖屏界面 UI 遮挡安全区计算（用于演播台实时可视化预览）。
 */
export function computeSafeZones(platform: TargetPlatform): PlatformSafeLayout {
  if (platform === 'bilibili') {
    return {
      platform: 'bilibili',
      blocked: [
        { id: 'status', label: '顶栏/返回', leftPct: 0, topPct: 0, widthPct: 100, heightPct: 8 },
        { id: 'right', label: '三连互动区', leftPct: 84, topPct: 50, widthPct: 16, heightPct: 34 },
        { id: 'bottom', label: '标题/进度条', leftPct: 0, topPct: 84, widthPct: 100, heightPct: 16 },
      ],
      capsuleAnchors: {
        top: { topPct: 10, label: '顶部安全区（避开顶栏）' },
        mid_bottom: { topPct: 72, label: '中下安全区（避开标题栏）' },
      },
    };
  }
  return {
    platform: 'douyin',
    blocked: [
      { id: 'top', label: '顶部搜索/推荐', leftPct: 0, topPct: 0, widthPct: 100, heightPct: 10 },
      { id: 'right', label: '头像/点赞/评论', leftPct: 82, topPct: 44, widthPct: 18, heightPct: 36 },
      { id: 'bottom', label: '文案/音乐/底栏', leftPct: 0, topPct: 80, widthPct: 100, heightPct: 20 },
    ],
    capsuleAnchors: {
      top: { topPct: 12, label: '顶中安全区（推荐）' },
      mid_bottom: { topPct: 68, label: '中下安全区（避开文案区）' },
    },
  };
}

/**
 * 构建高聚合 AI 工具 `screen_recorder`：
 * 允许 AI 查看录屏状态、切换宣传演出特效、在时间轴上打高亮章节标记、列出最近录制作品。
 * 出于系统安全与用户控制权，开启实际 MediaProjection 录屏仍由用户在面板/悬浮球确认授权。
 */
export function buildScreenRecorderTool(deps: {
  bridge: () => NativeBridge | null;
  getPrefs: () => ScreenRecorderPrefs;
  updatePrefs: (patch: Partial<ScreenRecorderPrefs>) => ScreenRecorderPrefs;
  getLiveState: () => RecorderLiveState;
  /** 可选兼容回调（历史版本用于弹窗，现已改为对话内嵌面板卡片） */
  openRecorderPanel?: () => void;
}): ToolDef {
  return {
    name: 'screen_recorder',
    label: '录屏演播助手',
    description:
      '管理手机跨应用宣传录屏与演出视觉层（触控波纹、滑动轨迹、抖音/B站安全区步骤字幕、动作时间轴标记与作品清单）。action: status | showcase | mark | config | list | open_panel',
    capability: 'recorder',
    risk: 'read',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'showcase', 'mark', 'config', 'list', 'open_panel'],
          description: 'status 查录制状态；showcase 开关宣传视觉层；mark 在当前录屏打字幕/章节标记；config 调整画质/预设；list 列已录视频；open_panel 在对话中内嵌打开录屏演播面板',
        },
        enabled: { type: 'boolean', description: 'showcase 开关状态' },
        preset: { type: 'string', enum: ['douyin_hd', 'bilibili_60', 'voiceover', 'quick_share'] },
        capsule: { type: 'string', enum: ['top', 'mid_bottom', 'hidden'] },
        label: { type: 'string', description: 'mark 动作要写入时间轴/字幕胶囊的文字' },
        kind: { type: 'string', enum: ['note', 'prompt', 'done'], description: 'mark 类型，默认 note' },
      },
      required: ['action'],
    },
    summary: (a) => {
      const act = String(a.action ?? 'status');
      if (act === 'mark') return `打标：${String(a.label ?? '').slice(0, 24)}`;
      if (act === 'showcase') return a.enabled === false ? '关闭宣传特效' : '开启宣传特效';
      return act;
    },
    run: async (a) => {
      const action = String(a.action ?? 'status');
      const bridge = deps.bridge();
      if (action === 'open_panel') {
        return {
          text: '已在对话中打开「录屏演播」面板，可直接在卡片内一键开始跨应用录屏。',
          card: {
            kind: 'panel',
            title: '录屏演播',
            data: { panelId: 'recorder' },
          },
        };
      }
      if (action === 'status') {
        const st = deps.getLiveState();
        const prefs = deps.getPrefs();
        return `录屏状态：${st.status}（已录 ${formatDuration(st.elapsedMs)}，演出视觉层：${st.showcaseActive ? '开' : '关'}，当前预设：${prefs.presetId} / ${prefs.resolution}p@${prefs.fps}fps）。`;
      }
      if (action === 'config') {
        const patch: Partial<ScreenRecorderPrefs> = {};
        if (typeof a.preset === 'string') {
          const found = RECORDING_PRESETS.find((p) => p.id === a.preset);
          if (found) Object.assign(patch, found.patch);
        }
        if (a.capsule === 'top' || a.capsule === 'mid_bottom' || a.capsule === 'hidden') {
          patch.showcaseCapsule = a.capsule;
        }
        const next = deps.updatePrefs(patch);
        if (bridge?.kind === 'shell') {
          await bridge
            .native('showcase.config', {
              touchFx: next.showcaseTouchFx,
              capsule: next.showcaseCapsule,
              stepBadge: next.showStepBadge,
            })
            .catch(() => {});
        }
        return `已更新演播配置：${next.resolution}p@${next.fps}fps（${next.bitrateMbps}Mbps），字幕胶囊=${next.showcaseCapsule}，触控特效=${next.showcaseTouchFx ? '开' : '关'}。`;
      }
      if (action === 'showcase') {
        const on = a.enabled !== false;
        const prefs = deps.updatePrefs({ showcaseOnlyMode: on });
        if (bridge?.kind === 'shell') {
          await bridge.native('showcase.config', {
            active: on,
            touchFx: prefs.showcaseTouchFx,
            capsule: prefs.showcaseCapsule,
            stepBadge: prefs.showStepBadge,
          });
          return on ? '已开启宣传演出视觉层（AI 点击波纹 + 安全区步骤字幕胶囊），可配合系统录屏或 App 内置录屏使用。' : '已关闭宣传演出视觉层。';
        }
        return on ? '已记录开启宣传视觉层（需在 Android App 内显示系统级跨应用悬浮特效）。' : '已关闭宣传视觉层。';
      }
      if (action === 'mark') {
        const label = String(a.label ?? '').trim();
        if (!label) throw new Error('mark 需要提供 label 文字');
        const kind = a.kind === 'prompt' || a.kind === 'done' ? a.kind : 'note';
        if (bridge?.kind === 'shell') {
          await bridge.native('screen.record.mark', { kind, label }).catch(() => {});
        }
        return `已在录屏时间轴写入标记：「${label}」。`;
      }
      if (action === 'list') {
        if (!bridge || bridge.kind !== 'shell') {
          return '当前为网页预览模式，录制作品库仅在 Android App 内可用。';
        }
        const res = await bridge.native<{ items?: RecordingItem[] }>('screen.record.list');
        const items = Array.isArray(res?.items) ? res.items : [];
        if (items.length === 0) return '目前还没有录屏作品。打开「录屏演播」面板即可开始录制。';
        return (
          `共有 ${items.length} 条录屏作品：\n` +
          items
            .slice(0, 8)
            .map((it, i) => `${i + 1}. ${it.title}（${formatDuration(it.durationMs)} · ${it.width}×${it.height} · ${formatBytes(it.sizeBytes)} · ${it.events?.length ?? 0} 个动作节点）`)
            .join('\n')
        );
      }
      throw new Error(`不支持的 action：${action}`);
    },
  };
}
