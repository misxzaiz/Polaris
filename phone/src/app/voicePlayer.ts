/**
 * polaris-phone 双通道连续语音播放引擎：
 * - Android 原生 TTS（Speaker.java）：事件驱动 tts-done / tts-error / tts-range（词级高亮）；
 * - 外部云端/局域网 TTS（OpenAI 兼容 / MiMo / 自定义 HTTP）：
 *   经 bridge.relay 合成 + IndexedDB 80MB LRU 缓存 → Android 走原生 MediaPlayer (audio.play) 直播（AudioFocus + 拔耳机暂停 + 熄屏不断），
 *   网页版降级走单 <audio> 实例复用 + waiting_next 静音保活；
 * - 断点游标持久化（localStorage per-session）、睡眠定时、半双工插话、语音水位线回传与首句预热。
 */
import type { NativeBridge } from '../core/bridge.ts';
import type { Msg } from '../core/types.ts';
import {
  synthesizeExternalTts,
  ttsAudioCache,
  ttsCacheKey,
  type SynthAudioResult,
  type TtsConfig,
  type TtsProviderConfig,
} from '../core/tts.ts';
import { buildSessionSpeechUnits, type SpeechUnit } from '../core/speech-units.ts';
import { PhoneVoiceHighlighter } from './voiceHighlight.ts';

export interface PlayCursor {
  sessionId: string;
  messageId: string;
  textBlockIdx: number;
  mdBlockIdx: number;
  listItemIdx?: number;
  sentIdx: number;
  unitIndex: number;
  snippet: string;
  updatedAt: number;
}

export interface VoicePlayerSnapshot {
  playing: boolean;
  paused: boolean;
  waiting: boolean;
  loading: boolean;
  following: boolean;
  sessionId: string | null;
  messageId: string | null;
  unitIndex: number;
  totalUnits: number;
  remainingMessages: number;
  remainingSentences: number;
  currentText: string;
  error: string;
  interjecting: boolean;
  sleepRemainingSec: number;
  sleepRoundsLeft: number;
}

export interface VoicePlayerHost {
  getBridge(): NativeBridge | null;
  getTtsConfig(): TtsConfig;
  getShowIntermediateText?: () => boolean;
  getSessionMessages(sessionId: string): Msg[];
  getSessionTitle(sessionId: string): string;
  isSessionStreaming(sessionId: string): boolean;
  isAutoFlowActive(sessionId: string): boolean;
  onKeepAliveChange(active: boolean, meta?: { title: string; text: string; playing: boolean }): void;
  onWatermark(info: { sessionId: string; messageId: string; remainingMessages: number; remainingSentences: number; playing: boolean }): void;
  onStepNext(sessionId: string): void;
  onInterjectChange(sessionId: string, paused: boolean): void;
  onScrollLockChange(locked: boolean): void;
}

const CURSOR_PREFIX = 'polaris-phone.tts.cursor.v1:';
const WAITING_TIMEOUT_MS = 90_000;

let cachedSilentDataUrl: string | null = null;
function silentWavDataUrl(): string {
  if (cachedSilentDataUrl) return cachedSilentDataUrl;
  const sr = 8000;
  const buf = new ArrayBuffer(44 + sr);
  const v = new DataView(buf);
  const w = (off: number, s: string) => { for (let i = 0; i < s.length; i += 1) v.setUint8(off + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + sr, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  w(36, 'data'); v.setUint32(40, sr, true);
  new Uint8Array(buf, 44).fill(128);
  let bin = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  cachedSilentDataUrl = `data:audio/wav;base64,${btoa(bin)}`;
  return cachedSilentDataUrl;
}

export class PhoneVoicePlayer {
  readonly highlighter = new PhoneVoiceHighlighter();
  private host: VoicePlayerHost;
  private webAudio: HTMLAudioElement | null = null;
  private units: SpeechUnit[] = [];
  private inflight = new Map<string, Promise<SynthAudioResult>>();
  private memClips = new Map<string, SynthAudioResult>();
  private sessionId: string | null = null;
  private cursorIdx = -1;
  private generation = 0;
  private playing = false;
  private paused = false;
  private waiting = false;
  private loading = false;
  private singleMessageId: string | null = null;
  private error = '';
  private activeUtteranceId = '';
  private activePlayId = '';
  private usingNativeAudio = false;
  private usingNativeTts = false;
  private usingBrowserSpeech = false;
  private pauseTimer: number | null = null;
  private waitingTimer: number | null = null;
  private sleepDeadline = 0;
  private sleepTimer: number | null = null;
  private sleepRoundsLeft = 0;
  private lastMsgIdForRounds: string | null = null;
  private interjectSaved: { sessionId: string; messageId: string } | null = null;
  private listeners = new Set<(snap: VoicePlayerSnapshot) => void>();

  constructor(host: VoicePlayerHost) {
    this.host = host;
    this.highlighter.setScrollLockCallback((locked) => host.onScrollLockChange(locked));
    this.highlighter.onFollowChange(() => this.emit());
  }

  private getProvider(overrideId?: string): TtsProviderConfig {
    const cfg = this.host.getTtsConfig();
    const id = overrideId || cfg.activeProviderId;
    if (id === 'browser') {
      return { id: 'browser', name: '浏览器语音', type: 'browser', baseUrl: '', apiKey: '', model: '', voice: '', format: 'mp3' };
    }
    return cfg.providers.find((p) => p.id === id) ?? cfg.providers[0] ?? {
      id: 'native', name: '手机系统语音', type: 'native', baseUrl: '', apiKey: '', model: '', voice: '', format: 'mp3',
    };
  }

  isActive(): boolean {
    return this.playing || this.waiting;
  }

  getSnapshot(): VoicePlayerSnapshot {
    const cur = this.getCurrentUnit();
    const { remainingMessages, remainingSentences } = this.getRemainingCounts();
    return {
      playing: this.playing,
      paused: this.paused,
      waiting: this.waiting,
      loading: this.loading,
      following: this.highlighter.isFollowing(),
      sessionId: this.sessionId,
      messageId: cur?.messageId ?? null,
      unitIndex: Math.max(0, this.cursorIdx),
      totalUnits: this.units.length,
      remainingMessages,
      remainingSentences,
      currentText: cur?.rawText ?? '',
      error: this.error,
      interjecting: !!this.interjectSaved,
      sleepRemainingSec: this.sleepDeadline > 0 ? Math.max(0, Math.round((this.sleepDeadline - Date.now()) / 1000)) : 0,
      sleepRoundsLeft: this.sleepRoundsLeft,
    };
  }

  subscribe(cb: (snap: VoicePlayerSnapshot) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const cb of this.listeners) {
      try { cb(snap); } catch { /* ignore */ }
    }
  }

  getCurrentUnit(): SpeechUnit | null {
    return this.cursorIdx >= 0 && this.cursorIdx < this.units.length ? this.units[this.cursorIdx] : null;
  }

  loadCursor(sessionId: string): PlayCursor | null {
    try {
      const raw = localStorage.getItem(CURSOR_PREFIX + sessionId);
      if (!raw) return null;
      const c = JSON.parse(raw) as PlayCursor;
      return c?.messageId ? c : null;
    } catch {
      return null;
    }
  }

  hasCursor(sessionId: string | null): boolean {
    return !!(sessionId && this.loadCursor(sessionId));
  }

  persistCursor(): void {
    const u = this.getCurrentUnit();
    if (!u || !this.sessionId) return;
    const cursor: PlayCursor = {
      sessionId: this.sessionId,
      messageId: u.messageId,
      textBlockIdx: u.textBlockIdx,
      mdBlockIdx: u.mdBlockIdx,
      listItemIdx: u.listItemIdx,
      sentIdx: u.sentIdx,
      unitIndex: Math.max(0, this.cursorIdx),
      snippet: u.rawText.slice(0, 80),
      updatedAt: Date.now(),
    };
    try { localStorage.setItem(CURSOR_PREFIX + this.sessionId, JSON.stringify(cursor)); } catch { /* ignore */ }
  }

  private getRemainingCounts(): { remainingMessages: number; remainingSentences: number } {
    if (this.cursorIdx < 0 || this.units.length === 0) return { remainingMessages: 0, remainingSentences: 0 };
    const remainingSentences = Math.max(0, this.units.length - 1 - this.cursorIdx);
    const curMid = this.units[this.cursorIdx]?.messageId;
    const laterMids = new Set<string>();
    for (let i = this.cursorIdx + 1; i < this.units.length; i += 1) {
      if (this.units[i].messageId !== curMid) laterMids.add(this.units[i].messageId);
    }
    return { remainingMessages: laterMids.size, remainingSentences };
  }

  private buildUnits(sessionId: string): SpeechUnit[] {
    const cfg = this.host.getTtsConfig();
    const msgs = this.host.getSessionMessages(sessionId);
    const filtered = this.singleMessageId ? msgs.filter((m) => m.id === this.singleMessageId) : msgs;
    return buildSessionSpeechUnits(sessionId, filtered, {
      includeUser: cfg.includeUser,
      codeBlockPolicy: cfg.codeBlockPolicy,
      skipTables: cfg.skipTables,
      skipSceneTags: cfg.skipSceneTags,
      customReplacements: cfg.customReplacements,
      showIntermediateText: this.host.getShowIntermediateText?.() ?? true,
    });
  }

  /** 从指定消息 / 块 / 句子起播 */
  async playFromMessage(
    sessionId: string,
    messageId: string,
    opts?: { continuous?: boolean; textBlockIdx?: number; mdBlockIdx?: number; listItemIdx?: number; sentIdx?: number; charOffset?: number },
  ): Promise<void> {
    const cfg = this.host.getTtsConfig();
    this.highlighter.setAutoScroll(cfg.autoScroll);
    const continuous = opts?.continuous ?? cfg.continuous;
    this.singleMessageId = continuous ? null : messageId;
    this.sessionId = sessionId;

    const all = this.buildUnits(sessionId);
    if (all.length === 0) {
      this.error = '该消息没有可朗读的文字';
      this.emit();
      return;
    }
    this.units = all;

    let idx = all.findIndex((u) => {
      if (u.messageId !== messageId) return false;
      if (opts?.textBlockIdx !== undefined && u.textBlockIdx !== opts.textBlockIdx) return false;
      if (opts?.mdBlockIdx !== undefined && u.mdBlockIdx !== opts.mdBlockIdx) return false;
      if (opts?.listItemIdx !== undefined && u.listItemIdx !== opts.listItemIdx) return false;
      if (opts?.sentIdx !== undefined) return u.sentIdx === opts.sentIdx;
      if (opts?.charOffset !== undefined) return opts.charOffset >= u.charStart && opts.charOffset <= u.charEnd + 2;
      return true;
    });
    if (idx < 0 && opts?.mdBlockIdx !== undefined) {
      idx = all.findIndex((u) => u.messageId === messageId && u.textBlockIdx === (opts.textBlockIdx ?? 0) && u.mdBlockIdx >= opts.mdBlockIdx!);
    }
    if (idx < 0) idx = all.findIndex((u) => u.messageId === messageId);
    if (idx < 0) idx = 0;

    this.unlockWebAudioOnGesture();
    this.error = '';
    this.paused = false;
    this.waiting = false;
    this.playing = true;
    this.lastMsgIdForRounds = all[idx]?.messageId ?? null;
    if (cfg.sleepMinutes > 0 || cfg.sleepRounds > 0) {
      this.configureSleep(cfg.sleepMinutes, cfg.sleepRounds);
    }
    await this.playIndex(idx, true);
  }

  /** 一键从上次断点续播（无断点则从最后一条助手回复起播） */
  async resumeSession(sessionId: string): Promise<void> {
    if (this.sessionId === sessionId && this.paused && this.cursorIdx >= 0 && this.units[this.cursorIdx]) {
      this.resume();
      return;
    }
    const cursor = this.loadCursor(sessionId);
    if (cursor?.messageId) {
      await this.playFromMessage(sessionId, cursor.messageId, {
        continuous: this.host.getTtsConfig().continuous,
        textBlockIdx: cursor.textBlockIdx,
        mdBlockIdx: cursor.mdBlockIdx,
        listItemIdx: cursor.listItemIdx,
        sentIdx: cursor.sentIdx,
      });
      return;
    }
    const msgs = this.host.getSessionMessages(sessionId);
    const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant');
    if (lastAsst) {
      await this.playFromMessage(sessionId, lastAsst.id, { continuous: this.host.getTtsConfig().continuous });
    } else {
      this.error = '当前会话暂无可朗读的回复';
      this.emit();
    }
  }

  /** 会话消息更新时增量刷新队列，若在 waiting_next 态则立刻无缝续播 */
  onSessionMessagesUpdated(sessionId: string): void {
    if (this.sessionId !== sessionId || this.singleMessageId) return;
    if (!this.playing && !this.waiting) return;
    const latest = this.buildUnits(sessionId);
    if (!latest.length) return;
    const cur = this.getCurrentUnit();
    this.units = latest;
    if (cur) {
      const idx = latest.findIndex((u) => u.id === cur.id);
      if (idx >= 0) this.cursorIdx = idx;
    }
    if (this.waiting && !this.paused && this.cursorIdx + 1 < this.units.length) {
      this.waiting = false;
      if (this.waitingTimer) { window.clearTimeout(this.waitingTimer); this.waitingTimer = null; }
      void this.playIndex(this.cursorIdx + 1, false);
      return;
    }
    if (this.playing && !this.paused) this.prefetchFrom(this.cursorIdx + 1, this.generation);
    this.emit();
  }

  /** 服务端/后台单轮结束后预热前 2 句外部 TTS 进缓存（仅外部源生效） */
  async prewarmText(text: string, maxSentences = 2): Promise<void> {
    const provider = this.getProvider();
    if (provider.type === 'native' || provider.type === 'browser') return;
    const bridge = this.host.getBridge();
    if (!bridge) return;
    const fakeMsg: Msg = { id: 'prewarm', role: 'assistant', content: text, at: Date.now() };
    const cfg = this.host.getTtsConfig();
    const units = buildSessionSpeechUnits('prewarm', [fakeMsg], {
      codeBlockPolicy: cfg.codeBlockPolicy,
      skipTables: cfg.skipTables,
      skipSceneTags: cfg.skipSceneTags,
      customReplacements: cfg.customReplacements,
    }).slice(0, maxSentences);
    for (const u of units) {
      try { await this.synthOrCache(u, provider); } catch { break; }
    }
  }

  /** 处理来自 Android 原生的事件（tts-done / tts-error / tts-range / audio-done / audio-error / audio-noisy / media-control） */
  handleNativeEvent(type: string, data: Record<string, unknown>): boolean {
    if (type === 'tts-range') {
      const uid = String(data.utteranceId ?? '');
      if (uid && uid === this.activeUtteranceId && this.playing && !this.paused) {
        const start = Number(data.start ?? -1);
        const end = Number(data.end ?? -1);
        if (start >= 0 && end > start) this.highlighter.applyNativeWordRange(start, end);
      }
      return true;
    }
    if (type === 'tts-done' || type === 'tts-error') {
      const uid = String(data.utteranceId ?? '');
      if (uid && uid === this.activeUtteranceId && this.usingNativeTts) {
        this.usingNativeTts = false;
        this.activeUtteranceId = '';
        if (this.playing && !this.paused) {
          const cur = this.getCurrentUnit();
          if (cur) this.scheduleNext(cur, this.generation);
        }
      }
      return true;
    }
    if (type === 'audio-done' || type === 'audio-error') {
      const pid = String(data.playId ?? '');
      if (pid && pid === this.activePlayId && this.usingNativeAudio) {
        this.usingNativeAudio = false;
        this.activePlayId = '';
        if (this.playing && !this.paused) {
          const cur = this.getCurrentUnit();
          if (cur) this.scheduleNext(cur, this.generation);
        }
      }
      return true;
    }
    if (type === 'audio-noisy') {
      if (this.playing && !this.paused) this.pause();
      return true;
    }
    if (type === 'media-control') {
      const act = String(data.action ?? '');
      if (act === 'play') this.resume();
      else if (act === 'pause') this.pause();
      else if (act === 'prev') this.prevSentence();
      else if (act === 'next') this.nextSentence();
      else if (act === 'stop') this.stop();
      return true;
    }
    return false;
  }

  configureSleep(minutes: number, rounds: number): void {
    if (this.sleepTimer) { window.clearInterval(this.sleepTimer); this.sleepTimer = null; }
    this.sleepDeadline = minutes > 0 ? Date.now() + minutes * 60_000 : 0;
    this.sleepRoundsLeft = rounds > 0 ? rounds : 0;
    if (this.sleepDeadline > 0) {
      this.sleepTimer = window.setInterval(() => {
        if (!this.playing || this.paused) return;
        if (this.sleepDeadline > 0 && Date.now() >= this.sleepDeadline) {
          this.sleepDeadline = 0;
          if (this.sleepTimer) { window.clearInterval(this.sleepTimer); this.sleepTimer = null; }
          this.pause();
        } else {
          this.emit();
        }
      }, 1000);
    }
    this.emit();
  }

  pause(): void {
    if (!this.playing && !this.waiting) return;
    this.clearTimers();
    this.paused = true;
    this.waiting = false;
    const bridge = this.host.getBridge();
    if (this.usingNativeTts) {
      this.usingNativeTts = false;
      this.activeUtteranceId = '';
      void bridge?.native('speak.stop').catch(() => undefined);
    }
    if (this.usingNativeAudio) {
      void bridge?.native('audio.pause').catch(() => undefined);
    }
    if (this.usingBrowserSpeech) {
      this.usingBrowserSpeech = false;
      try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    }
    if (this.webAudio) {
      try { this.webAudio.pause(); } catch { /* ignore */ }
    }
    this.persistCursor();
    this.syncKeepAlive(false);
    this.emit();
  }

  resume(): void {
    if (!this.sessionId) return;
    if (!this.paused) return;
    this.paused = false;
    this.playing = true;
    const bridge = this.host.getBridge();
    if (this.usingNativeAudio && this.activePlayId) {
      void bridge?.native('audio.resume').catch(() => { void this.playIndex(Math.max(0, this.cursorIdx), false); });
      this.syncKeepAlive(true);
      this.emit();
      return;
    }
    if (this.webAudio && this.webAudio.src && !this.webAudio.ended && this.webAudio.src !== silentWavDataUrl()) {
      void this.webAudio.play().catch(() => { void this.playIndex(Math.max(0, this.cursorIdx), false); });
      this.syncKeepAlive(true);
      this.emit();
      return;
    }
    void this.playIndex(Math.max(0, this.cursorIdx), true);
  }

  stop(): void {
    this.generation += 1;
    this.clearTimers();
    this.persistCursor();
    this.playing = false;
    this.paused = false;
    this.waiting = false;
    this.loading = false;
    this.error = '';
    this.activeUtteranceId = '';
    this.activePlayId = '';
    this.usingNativeTts = false;
    this.usingNativeAudio = false;
    const bridge = this.host.getBridge();
    if (bridge?.kind === 'shell') {
      void bridge.native('speak.stop').catch(() => undefined);
    }
    if (this.usingBrowserSpeech) {
      this.usingBrowserSpeech = false;
      try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    }
    if (this.webAudio) {
      try {
        this.webAudio.pause();
        this.webAudio.onended = null;
        this.webAudio.onerror = null;
      } catch { /* ignore */ }
    }
    this.highlighter.dispose();
    this.host.onKeepAliveChange(false);
    this.emit();
  }

  nextSentence(): void {
    if (!this.sessionId) return;
    if (this.cursorIdx + 1 < this.units.length) {
      this.paused = false;
      this.playing = true;
      void this.playIndex(this.cursorIdx + 1, true);
      return;
    }
    if (this.host.isAutoFlowActive(this.sessionId)) {
      this.host.onStepNext(this.sessionId);
      this.enterWaiting(this.generation);
    }
  }

  prevSentence(): void {
    if (!this.sessionId || !this.units.length) return;
    this.paused = false;
    this.playing = true;
    void this.playIndex(Math.max(0, this.cursorIdx - 1), true);
  }

  seekToUnit(idx: number): void {
    if (!this.sessionId || idx < 0 || idx >= this.units.length) return;
    this.paused = false;
    this.playing = true;
    void this.playIndex(idx, true);
  }

  setRateLive(rate: number): void {
    const bridge = this.host.getBridge();
    if (this.usingNativeAudio && bridge?.kind === 'shell') {
      void bridge.native('audio.params', { rate }).catch(() => undefined);
    }
    if (this.webAudio && !this.waiting) {
      this.webAudio.playbackRate = rate;
    }
  }

  beginInterject(): void {
    const cur = this.getCurrentUnit();
    if (this.sessionId && cur) {
      this.interjectSaved = { sessionId: this.sessionId, messageId: cur.messageId };
      this.host.onInterjectChange(this.sessionId, true);
    }
    this.pause();
    this.emit();
  }

  resumeFromInterject(): void {
    const saved = this.interjectSaved;
    this.interjectSaved = null;
    if (saved) {
      this.host.onInterjectChange(saved.sessionId, false);
      void this.playFromMessage(saved.sessionId, saved.messageId, { continuous: true });
    }
    this.emit();
  }

  snapBack(): void {
    this.highlighter.snapBack();
    this.emit();
  }

  private clearTimers(): void {
    if (this.pauseTimer) { window.clearTimeout(this.pauseTimer); this.pauseTimer = null; }
    if (this.waitingTimer) { window.clearTimeout(this.waitingTimer); this.waitingTimer = null; }
  }

  private syncKeepAlive(playing: boolean): void {
    if (!this.sessionId) return;
    const title = this.host.getSessionTitle(this.sessionId) || 'Polaris 语音朗读';
    const cur = this.getCurrentUnit();
    const text = this.waiting
      ? '等待下一轮回复生成…'
      : cur
        ? `${this.cursorIdx + 1}/${this.units.length} · ${cur.rawText.slice(0, 40)}`
        : '连续语音播放';
    this.host.onKeepAliveChange(this.playing || this.waiting || this.paused, { title, text, playing });
  }

  private unlockWebAudioOnGesture(): void {
    if (this.host.getBridge()?.kind === 'shell') return;
    if (!this.webAudio) {
      const a = new Audio();
      a.preload = 'auto';
      this.webAudio = a;
    }
    try {
      if (this.webAudio.paused && !this.webAudio.src) {
        this.webAudio.src = silentWavDataUrl();
        this.webAudio.volume = 0.01;
        void this.webAudio.play().then(() => this.webAudio?.pause()).catch(() => undefined);
      }
    } catch { /* ignore */ }
  }

  private async playIndex(idx: number, forceScroll: boolean): Promise<void> {
    this.generation += 1;
    const gen = this.generation;
    this.clearTimers();

    if (idx < 0 || idx >= this.units.length) {
      this.handleEndOfQueue(gen);
      return;
    }

    const unit = this.units[idx];
    if (this.sleepRoundsLeft > 0 && this.lastMsgIdForRounds && unit.messageId !== this.lastMsgIdForRounds) {
      this.sleepRoundsLeft -= 1;
      if (this.sleepRoundsLeft <= 0) {
        this.lastMsgIdForRounds = unit.messageId;
        this.pause();
        return;
      }
    }
    this.lastMsgIdForRounds = unit.messageId;

    this.cursorIdx = idx;
    this.waiting = false;
    this.loading = true;
    this.error = '';

    const cfg = this.host.getTtsConfig();
    this.highlighter.setAutoScroll(cfg.autoScroll);
    this.highlighter.highlightAndScroll(unit, cfg.highlightMode, forceScroll);
    this.persistCursor();
    this.syncKeepAlive(true);

    // 上报语音水位线（供无限模式决定是否提前触发下一轮生成）
    const { remainingMessages, remainingSentences } = this.getRemainingCounts();
    if (this.sessionId) {
      this.host.onWatermark({
        sessionId: this.sessionId,
        messageId: unit.messageId,
        remainingMessages,
        remainingSentences,
        playing: this.playing && !this.paused,
      });
    }
    this.emit();

    const provider = this.getProvider();
    const bridge = this.host.getBridge();

    // 1. Android 原生 TTS
    if (provider.type === 'native' && bridge?.kind === 'shell') {
      this.loading = false;
      this.usingNativeTts = true;
      const uid = `u-${gen}-${idx}`;
      this.activeUtteranceId = uid;
      const voice = unit.role === 'user' && cfg.userVoice ? cfg.userVoice : provider.voice;
      this.emit();
      try {
        await bridge.native('speak', {
          text: unit.speakText,
          utteranceId: uid,
          rate: cfg.rate,
          pitch: cfg.pitch,
          voice,
          flush: true,
        });
      } catch (e) {
        if (gen !== this.generation) return;
        this.usingNativeTts = false;
        this.activeUtteranceId = '';
        this.error = e instanceof Error ? e.message : String(e);
        this.emit();
        this.pauseTimer = window.setTimeout(() => {
          if (gen === this.generation && this.playing && !this.paused) void this.playIndex(idx + 1, false);
        }, 900);
      }
      return;
    }

    // 2. 浏览器 Web Speech 兜底（或非 shell 环境选用 native 时）
    if (provider.type === 'browser' || (provider.type === 'native' && bridge?.kind !== 'shell')) {
      this.playBrowserSpeech(unit, gen);
      return;
    }

    // 3. 外部 TTS（OpenAI 兼容 / MiMo / 自定义 HTTP）
    this.prefetchFrom(idx + 1, gen);
    try {
      const clip = await this.synthOrCache(unit, provider);
      if (gen !== this.generation || this.paused || !this.playing) return;
      this.loading = false;
      this.emit();

      if (bridge?.kind === 'shell') {
        // Android 原生 MediaPlayer 直播（彻底免 WebView 限制，熄屏稳跑）
        const playId = `a-${gen}-${idx}`;
        this.usingNativeAudio = true;
        this.activePlayId = playId;
        await bridge.native('audio.play', {
          base64: clip.base64,
          ext: clip.ext,
          playId,
          rate: cfg.rate,
          volume: cfg.volume,
        });
      } else {
        await this.playWebClip(clip, unit, gen);
      }
    } catch (e) {
      if (gen !== this.generation || this.paused || !this.playing) return;
      this.loading = false;
      this.usingNativeAudio = false;
      this.activePlayId = '';
      this.error = e instanceof Error ? e.message : String(e);
      this.emit();
      this.pauseTimer = window.setTimeout(() => {
        if (gen === this.generation && this.playing && !this.paused) void this.playIndex(idx + 1, false);
      }, 1000);
    }
  }

  private async synthOrCache(unit: SpeechUnit, provider: TtsProviderConfig): Promise<SynthAudioResult> {
    const cfg = this.host.getTtsConfig();
    const voice = unit.role === 'user' && cfg.userVoice ? cfg.userVoice : provider.voice;
    const key = ttsCacheKey({
      providerId: provider.id,
      type: provider.type,
      baseUrl: provider.baseUrl,
      model: provider.model,
      voice,
      style: cfg.style,
      speed: 1.0,
      format: provider.format,
      text: unit.speakText,
    });
    const memHit = this.memClips.get(key);
    if (memHit) return memHit;
    const idbHit = await ttsAudioCache.get(key);
    if (idbHit) {
      this.memClips.set(key, idbHit);
      return idbHit;
    }
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const bridge = this.host.getBridge();
    if (!bridge) throw new Error('网络桥未就绪');
    const task = synthesizeExternalTts(
      provider,
      { text: unit.speakText, voice, style: cfg.style, speed: 1.0, format: provider.format },
      (req) => bridge.relay(req),
    )
      .then(async (res) => {
        this.memClips.set(key, res);
        if (this.memClips.size > 24) {
          const oldest = this.memClips.keys().next().value;
          if (oldest) this.memClips.delete(oldest);
        }
        await ttsAudioCache.put(key, res);
        return res;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, task);
    return task;
  }

  private prefetchFrom(startIdx: number, gen: number): void {
    const provider = this.getProvider();
    if (provider.type === 'native' || provider.type === 'browser') return;
    const depth = this.host.getTtsConfig().prefetchDepth || 2;
    for (let i = startIdx; i < Math.min(this.units.length, startIdx + depth); i += 1) {
      if (gen !== this.generation) break;
      const u = this.units[i];
      if (u) void this.synthOrCache(u, provider).catch(() => undefined);
    }
  }

  private async playWebClip(clip: SynthAudioResult, unit: SpeechUnit, gen: number): Promise<void> {
    if (!this.webAudio) this.webAudio = new Audio();
    const a = this.webAudio;
    const cfg = this.host.getTtsConfig();
    a.loop = false;
    a.volume = cfg.volume;
    a.playbackRate = cfg.rate;
    a.onended = () => {
      if (gen !== this.generation || this.paused || !this.playing) return;
      this.scheduleNext(unit, gen);
    };
    a.onerror = () => {
      if (gen !== this.generation || this.paused || !this.playing) return;
      this.scheduleNext(unit, gen);
    };
    a.src = `data:${clip.mime};base64,${clip.base64}`;
    try {
      await a.play();
    } catch (e) {
      this.error = `自动播放被拦截，请轻点播放键（${e instanceof Error ? e.message.slice(0, 40) : ''}）`;
      this.paused = true;
      this.emit();
    }
  }

  private playBrowserSpeech(unit: SpeechUnit, gen: number): void {
    this.loading = false;
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      this.error = '当前环境不支持语音朗读';
      this.pause();
      return;
    }
    this.usingBrowserSpeech = true;
    const cfg = this.host.getTtsConfig();
    try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
    const u = new SpeechSynthesisUtterance(unit.speakText);
    u.lang = 'zh-CN';
    u.rate = cfg.rate;
    u.pitch = cfg.pitch;
    u.volume = cfg.volume;
    u.onend = () => {
      this.usingBrowserSpeech = false;
      if (gen === this.generation && this.playing && !this.paused) this.scheduleNext(unit, gen);
    };
    u.onerror = () => {
      this.usingBrowserSpeech = false;
      if (gen === this.generation && this.playing && !this.paused) this.scheduleNext(unit, gen);
    };
    window.speechSynthesis.speak(u);
    this.emit();
  }

  private scheduleNext(unit: SpeechUnit, gen: number): void {
    const cfg = this.host.getTtsConfig();
    const delay = unit.isParagraphEnd ? cfg.paragraphPauseMs : cfg.sentencePauseMs;
    if (delay <= 0) {
      void this.playIndex(this.cursorIdx + 1, false);
      return;
    }
    this.pauseTimer = window.setTimeout(() => {
      if (gen === this.generation && this.playing && !this.paused) {
        void this.playIndex(this.cursorIdx + 1, false);
      }
    }, delay);
  }

  private handleEndOfQueue(gen: number): void {
    if (gen !== this.generation) return;
    if (this.singleMessageId) {
      this.stop();
      return;
    }
    if (this.sessionId && (this.host.isSessionStreaming(this.sessionId) || this.host.isAutoFlowActive(this.sessionId))) {
      this.enterWaiting(gen);
      return;
    }
    this.playing = false;
    this.paused = false;
    this.waiting = false;
    this.loading = false;
    this.highlighter.clear();
    this.host.onKeepAliveChange(false);
    this.emit();
  }

  private enterWaiting(gen: number): void {
    this.waiting = true;
    this.loading = false;
    this.syncKeepAlive(true);
    this.emit();
    if (this.host.getBridge()?.kind !== 'shell' && this.webAudio) {
      try {
        this.webAudio.onended = null;
        this.webAudio.onerror = null;
        this.webAudio.src = silentWavDataUrl();
        this.webAudio.loop = true;
        this.webAudio.volume = 0.01;
        void this.webAudio.play().catch(() => undefined);
      } catch { /* ignore */ }
    }
    if (this.waitingTimer) window.clearTimeout(this.waitingTimer);
    this.waitingTimer = window.setTimeout(() => {
      if (gen === this.generation && this.waiting) this.stop();
    }, WAITING_TIMEOUT_MS);
  }
}
