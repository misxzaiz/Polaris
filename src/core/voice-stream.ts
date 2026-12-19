/**
 * 语音增量分句滑窗状态机（VoiceStreamSession）：
 * - 解决整段 HTTP STT「越说越慢 / 首字太晚」顽疾：
 *   1) 首拍 550ms 即发首次快照，后续单飞 650ms 轮询；
 *   2) 原生/浏览器仅上传 `[committedBytes .. totalPcmBytes]` 增量区间 WAV（恒定 <= ~176KB）；
 *   3) 检测到自然停顿（silenceRunMs >= 400ms 且段长 >= 1.0s）或连珠炮超 5.5s 时自动定稿进 committedText，
 *      推进游标并保留 240~320ms 重叠窗防切碎字音，经 mergeOverlapText 无痕去重拼接；
 *   4) 松手收口时若尾部已静音覆盖则 0ms 秒出，否则只补译最后未定稿尾句。
 * - 同时预留统一接口，后续可扩展 WebSocket 毫秒级流式 ASR 适配器。
 */
import { cleanSttText, mergeOverlapText } from './stt.ts';

/** 16kHz 16-bit Mono PCM = 32,000 字节/秒 */
export const PCM16_BYTES_PER_SEC = 32_000;

export interface VoiceAudioSlice {
  bytes: Uint8Array;
  filename: string;
  mime: string;
  /** 录音总 PCM 字节数 */
  totalPcmBytes: number;
  /** 本切片对应的起始偏移（字节） */
  fromBytes: number;
  /** 本切片覆盖的原始 PCM 字节数 */
  slicePcmBytes: number;
  /** 当前连续静音时长（ms） */
  silenceRunMs?: number;
  /** 自 fromBytes 以来是否检测到过人声 */
  hasSpeech?: boolean;
}

export interface VoiceStreamSnapshot {
  committedText: string;
  tailText: string;
  fullText: string;
  status: 'idle' | 'listening' | 'transcribing' | 'error';
  note: string;
}

export interface VoiceStreamCallbacks {
  getSlice: (fromBytes: number) => Promise<VoiceAudioSlice | null>;
  transcribe: (audio: { bytes: Uint8Array; filename: string; mime: string }, signal?: AbortSignal) => Promise<string>;
  onUpdate: (snap: VoiceStreamSnapshot) => void;
  firstDelayMs?: number;
  pollIntervalMs?: number;
  /** 停顿定稿门槛（ms），默认 400ms */
  pauseCommitMs?: number;
  /** 单窗最长连续时长（字节，默认 5.5s = 176,000B） */
  maxWindowBytes?: number;
}

export class VoiceStreamSession {
  private readonly cb: VoiceStreamCallbacks;
  private committedBytes = 0;
  private lastSyncedBytes = 0;
  private committedText = '';
  private tailText = '';
  private status: VoiceStreamSnapshot['status'] = 'listening';
  private note = '';
  private running = false;
  private busy = false;
  private timer: ReturnType<typeof setTimeout> | undefined = undefined;
  private ac: AbortController | null = null;
  private consecutiveErrors = 0;

  constructor(cb: VoiceStreamCallbacks) {
    this.cb = cb;
  }

  getCommittedBytes(): number {
    return this.committedBytes;
  }

  getLastSyncedBytes(): number {
    return this.lastSyncedBytes;
  }

  getSnapshot(): VoiceStreamSnapshot {
    return {
      committedText: this.committedText,
      tailText: this.tailText,
      fullText: mergeOverlapText(this.committedText, this.tailText),
      status: this.status,
      note: this.note,
    };
  }

  private emit(): void {
    this.cb.onUpdate(this.getSnapshot());
  }

  start(): void {
    this.abort();
    this.running = true;
    this.committedBytes = 0;
    this.lastSyncedBytes = 0;
    this.committedText = '';
    this.tailText = '';
    this.consecutiveErrors = 0;
    this.status = 'listening';
    this.note = '';
    this.ac = new AbortController();
    this.emit();
    this.schedule(this.cb.firstDelayMs ?? 550);
  }

  private schedule(ms: number): void {
    if (!this.running || this.ac?.signal.aborted) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick();
    }, ms);
  }

  /** 单次增量快照刷新（可被定时器调用，也可被单元测试直接驱动） */
  async tick(): Promise<void> {
    if (!this.running || this.ac?.signal.aborted) return;
    if (this.busy) {
      this.schedule(300);
      return;
    }
    this.busy = true;
    const signal = this.ac!.signal;
    const pauseCommitMs = this.cb.pauseCommitMs ?? 400;
    const maxWindowBytes = this.cb.maxWindowBytes ?? Math.round(5.5 * PCM16_BYTES_PER_SEC);
    // 保留重叠字节防切碎音节（自然气口 240ms，硬切 320ms）
    const pauseOverlapBytes = Math.round(0.24 * PCM16_BYTES_PER_SEC);
    const hardOverlapBytes = Math.round(0.32 * PCM16_BYTES_PER_SEC);

    try {
      const slice = await this.cb.getSlice(this.committedBytes);
      if (!slice || !this.running || signal.aborted) return;

      const deltaBytes = slice.totalPcmBytes - this.lastSyncedBytes;
      // 新增音频不足 0.20s(6400B) 且窗口总长不足 0.25s 时跳过
      if (slice.slicePcmBytes < 8_000 || deltaBytes < 6_400) return;

      const isPauseCommit =
        slice.slicePcmBytes >= PCM16_BYTES_PER_SEC &&
        typeof slice.silenceRunMs === 'number' &&
        slice.silenceRunMs >= pauseCommitMs &&
        (slice.hasSpeech !== false || !!this.tailText);
      const isHardCommit = slice.slicePcmBytes >= maxWindowBytes;

      this.status = 'transcribing';
      this.emit();

      const rawText = await this.cb.transcribe(
        { bytes: slice.bytes, filename: slice.filename, mime: slice.mime },
        signal,
      );
      if (!this.running || signal.aborted) return;

      const clean = cleanSttText(rawText);
      this.consecutiveErrors = 0;
      this.status = 'listening';
      this.note = '';
      this.lastSyncedBytes = slice.totalPcmBytes;

      if (clean) {
        if (isPauseCommit || isHardCommit) {
          this.committedText = mergeOverlapText(this.committedText, clean);
          this.tailText = '';
          const overlap = isHardCommit ? hardOverlapBytes : pauseOverlapBytes;
          const nextOffset = Math.max(this.committedBytes, slice.totalPcmBytes - overlap);
          // 对齐到 2 字节（16-bit 样本边界）
          this.committedBytes = nextOffset - (nextOffset % 2);
        } else {
          this.tailText = clean;
        }
      }
      this.emit();
    } catch (e) {
      if (!this.running || signal.aborted) return;
      const msg = e instanceof Error ? e.message : String(e);
      if (/没有识别到有效语音|返回内容为空/.test(msg)) {
        this.status = 'listening';
        this.emit();
      } else {
        this.consecutiveErrors += 1;
        this.status = 'error';
        this.note = msg.length > 52 ? `${msg.slice(0, 52)}…` : msg;
        this.emit();
      }
    } finally {
      this.busy = false;
      if (this.running && !signal.aborted) {
        const nextDelay = this.consecutiveErrors >= 2 ? 1_600 : (this.cb.pollIntervalMs ?? 650);
        this.schedule(nextDelay);
      }
    }
  }

  /**
   * 松手收口：停止后台预览循环；若尾部无新语音且已覆盖全段则 0ms 直接复用，
   * 否则仅对最后未定稿的 `[committedBytes .. end]` 尾句做一次快速精校并拼接。
   */
  async finalize(
    finalSlice: VoiceAudioSlice | null,
    transcribeFinal?: (audio: { bytes: Uint8Array; filename: string; mime: string }) => Promise<string>,
  ): Promise<string> {
    this.stopTimerOnly();
    const existing = mergeOverlapText(this.committedText, this.tailText);
    if (!finalSlice || finalSlice.slicePcmBytes < 3_200) {
      this.resetState();
      return existing;
    }

    const uncoveredBytes = finalSlice.totalPcmBytes - this.lastSyncedBytes;
    const tailSilent = typeof finalSlice.silenceRunMs === 'number' && finalSlice.silenceRunMs >= 320;
    if (existing && (uncoveredBytes < 6_400 || (tailSilent && uncoveredBytes < 12_800))) {
      this.resetState();
      return existing;
    }

    const runner = transcribeFinal ?? ((a) => this.cb.transcribe(a));
    try {
      const tailRaw = await runner({
        bytes: finalSlice.bytes,
        filename: finalSlice.filename,
        mime: finalSlice.mime,
      });
      const tailClean = cleanSttText(tailRaw);
      const merged = finalSlice.fromBytes > 0
        ? mergeOverlapText(this.committedText, tailClean || this.tailText)
        : (tailClean || existing);
      this.resetState();
      return merged;
    } catch (e) {
      this.resetState();
      if (existing) return existing;
      throw e;
    }
  }

  abort(): void {
    this.stopTimerOnly();
    this.resetState();
  }

  private stopTimerOnly(): void {
    this.running = false;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.ac?.abort();
    this.ac = null;
    this.busy = false;
  }

  private resetState(): void {
    this.committedBytes = 0;
    this.lastSyncedBytes = 0;
    this.committedText = '';
    this.tailText = '';
    this.consecutiveErrors = 0;
    this.status = 'idle';
    this.note = '';
  }
}
