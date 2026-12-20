/**
 * TTS 语音合成服务
 *
 * 基于浏览器/WebView 原生 speechSynthesis API 实现文本转语音功能，
 * 支持后台播放、中断控制、语速与音量调节。
 *
 * 架构：保留 synthesize / playBlob / speak 接口契约以兼容调用方；
 * 原生 speechSynthesis 直接朗读不产出音频 Blob，由 speak() 统一调度。
 */

import type { TTSConfig, TTSStatus, TTSVoice, TTSEngine } from '@/types/speech';
import { DEFAULT_TTS_CONFIG } from '@/types/speech';
import { createLogger } from '@/utils/logger';

const log = createLogger('TTSService');

/** TTS 事件回调 */
interface TTSCallbacks {
  onStatusChange?: (status: TTSStatus) => void;
  onStart?: () => void;
  onEnd?: () => void;
  onError?: (error: Error) => void;
  onProgress?: (text: string, offset: number, duration: number) => void;
}

/**
 * TTS 服务类
 *
 * 功能：
 * - 文本转语音合成
 * - 后台播放（不弹出播放器）
 * - 播放控制（播放、暂停、停止）
 * - 中断支持
 * - 音量调节
 */
export class TTSService {
  private config: TTSConfig = DEFAULT_TTS_CONFIG;
  private audio: HTMLAudioElement | null = null;
  private status: TTSStatus = 'idle';
  private callbacks: TTSCallbacks = {};
  private isStopped = false;
  private audioContext: AudioContext | null = null;
  /** 当前播放音频的 objectURL（结束/打断时 revoke 防泄漏） */
  private currentObjectUrl: string | null = null;
  /** 结清当前 playBlob 的 pending Promise（stop/接管时调用，避免调用方永久挂起） */
  private settleCurrentPlayback: (() => void) | null = null;

  /** 设置配置 */
  setConfig(config: Partial<TTSConfig>): void {
    this.config = { ...this.config, ...config };
    // 更新当前音频音量
    if (this.audio && config.volume !== undefined) {
      this.audio.volume = config.volume;
    }
    log.debug('TTS 配置已更新', { config: this.config });
  }

  /** 获取当前配置 */
  getConfig(): TTSConfig {
    return { ...this.config };
  }

  /** 设置回调 */
  setCallbacks(callbacks: TTSCallbacks): void {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  /** 获取当前状态 */
  getStatus(): TTSStatus {
    return this.status;
  }

  /**
   * 当前正在播放的音频元素（供 AudioContext 音量分析等只读消费，可能为 null）。
   * 每句合成会创建新元素，消费方需自行检测变化并重新挂载分析节点。
   */
  getCurrentAudio(): HTMLAudioElement | null {
    return this.audio;
  }

  /** 是否正在播放或合成 */
  isPlaying(): boolean {
    return this.status === 'playing' || this.status === 'synthesizing';
  }

  /** 是否已启用 */
  isEnabled(): boolean {
    return this.config.enabled;
  }

  /**
   * 纯合成：文本 → 音频 Blob
   *
   * 与播放完全解耦：不打断当前播放、不修改全局状态（status/audio），
   * 供流水线预取（边播第 N 句边合成第 N+1 句）使用。
   *
   * @returns 音频 Blob；文本为空 / 无音频数据 / 被 signal 中止时返回 null；网络等错误抛异常
   */
  async synthesize(
    text: string,
    _options?: {
      voice?: TTSVoice;
      rate?: string;
      signal?: AbortSignal;
      onProgress?: (text: string, offset: number, duration: number) => void;
    },
  ): Promise<Blob | null> {
    if (!text || !text.trim()) return null;

    // 浏览器原生 speechSynthesis 不产生音频 Blob（直接朗读），
    // 返回 null 让调用方走 speak() 路径播放。
    log.debug('浏览器原生 TTS 模式，synthesize 返回 null 交由 speak 播放');
    return null;
  }

  /**
   * 播放一个音频 Blob
   *
   * Promise 在「播放结束 / 出错 / 被 stop() 或下一次播放接管」时 resolve，
   * 调用方可借此实现按句衔接。开始前会自动结清上一段未完成的播放。
   */
  playBlob(blob: Blob): Promise<void> {
    // 接管：停掉并结清上一段播放，避免双声重叠
    this.detachCurrentAudio();

    return new Promise<void>((resolve) => {
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.volume = this.config.volume;
      this.audio = audio;
      this.currentObjectUrl = url;

      let settled = false;
      const finish = (status: TTSStatus | null) => {
        if (settled) return;
        settled = true;
        URL.revokeObjectURL(url);
        if (this.audio === audio) {
          this.audio = null;
          this.currentObjectUrl = null;
          this.settleCurrentPlayback = null;
        }
        if (status) this.setStatus(status);
        resolve();
      };

      // 注册结清入口：stop() / 下一次 playBlob 接管时提前 resolve
      this.settleCurrentPlayback = () => finish(null);

      audio.onplay = () => {
        this.setStatus('playing');
        this.callbacks.onStart?.();
        log.debug('开始播放音频');
      };

      audio.onended = () => {
        this.callbacks.onEnd?.();
        log.debug('音频播放完成');
        finish('idle');
      };

      audio.onerror = (e) => {
        const errorMsg = typeof e === 'string' ? e : 'Audio playback failed';
        this.callbacks.onError?.(new Error(errorMsg));
        log.error('音频播放失败', new Error(errorMsg));
        finish('error');
      };

      audio.play().catch((err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        this.callbacks.onError?.(error);
        log.error('音频播放失败', error);
        finish('error');
      });
    });
  }

  /** 停掉当前音频元素、revoke objectURL 并结清其播放 Promise */
  private detachCurrentAudio(): void {
    const settle = this.settleCurrentPlayback;
    this.settleCurrentPlayback = null;

    if (this.audio) {
      this.audio.pause();
      this.audio.src = '';
      this.audio = null;
    }
    if (this.currentObjectUrl) {
      URL.revokeObjectURL(this.currentObjectUrl);
      this.currentObjectUrl = null;
    }
    settle?.();
  }

  /**
   * 合成并播放语音（synthesize + playBlob 的组合）
   *
   * 注意：Promise 在「播放结束」时 resolve（而非播放开始），
   * 调用方 await 后即可安全执行"播报完成后"的逻辑（如恢复语音识别）。
   *
   * @param text 要朗读的文本
   * @param options 可选配置
   * @param options.force 是否强制播放（绕过 enabled 检查）
   */
  async speak(text: string, options?: { voice?: TTSVoice; rate?: string; force?: boolean }): Promise<void> {
    if (!options?.force && !this.config.enabled) {
      log.debug('TTS 未启用，跳过播放');
      return;
    }

    if (!text || !text.trim()) {
      log.debug('文本为空，跳过播放');
      return;
    }

    // 停止之前的播放。stop() 会递增代际并 cancel 清队列 —— 必须排在
    // speakWithBrowserTTS() 捕获新代际之前，否则会误作废本次朗读。
    this.stop();

    this.isStopped = false;

    if (!TTSService.browserTTSSupported) {
      log.warn('当前环境不支持 speechSynthesis，跳过播放');
      this.setStatus('idle');
      return;
    }

    this.setStatus('synthesizing');
    try {
      await this.speakWithBrowserTTS(text, options?.rate);
    } catch (err) {
      if (this.isStopped) {
        log.debug('语音播放被中断');
        return;
      }
      log.error('浏览器原生 TTS 失败', err instanceof Error ? err : new Error(String(err)));
      this.setStatus('error');
      this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** 暂停播放 */
  pause(): void {
    if (this.audio && this.status === 'playing') {
      this.audio.pause();
      this.setStatus('paused');
      log.debug('音频已暂停');
      return;
    }
    if (TTSService.browserTTSSupported && this.status === 'playing') {
      try {
        window.speechSynthesis.pause();
        this.setStatus('paused');
        log.debug('浏览器 TTS 已暂停');
      } catch { /* ignore */ }
    }
  }

  /** 恢复播放 */
  resume(): void {
    if (this.audio && this.status === 'paused') {
      this.audio.play();
      this.setStatus('playing');
      log.debug('音频已恢复');
      return;
    }
    if (TTSService.browserTTSSupported && this.status === 'paused') {
      try {
        window.speechSynthesis.resume();
        this.setStatus('playing');
        log.debug('浏览器 TTS 已恢复');
      } catch { /* ignore */ }
    }
  }

  /** 停止播放 */
  stop(): void {
    log.debug('停止 TTS 播放');
    this.isStopped = true;

    // 停掉音频 + revoke objectURL + 结清 pending 的 playBlob Promise
    this.detachCurrentAudio();

    // 浏览器内置 TTS 路径不经过 audio 元素，需单独清空朗读队列。
    // 仅在浏览器降级路径生效，避免桌面正常路径上无谓触碰 speechSynthesis。
    if (TTSService.shouldUseBrowserTTS) {
      this.stopBrowserTTS();
    }

    if (this.status !== 'idle') {
      this.setStatus('idle');
    }
  }

  /** 停止浏览器内置 TTS（清空 speechSynthesis 队列，并恢复播放状态） */
  private stopBrowserTTS(): void {
    if (!TTSService.browserTTSSupported) return;
    // 作废所有尚未执行的 speakWithBrowserTTS 延迟朗读
    this.browserGen++;
    try {
      window.speechSynthesis.cancel();
      // cancel 后部分引擎会留在 paused，必须 resume 否则下次 speak 不出声
      window.speechSynthesis.resume();
    } catch (e) {
      log.debug('停止浏览器 TTS 失败', { error: String(e) });
    }
  }

  /** 切换播放/暂停 */
  toggle(): void {
    if (this.status === 'playing') {
      this.pause();
    } else if (this.status === 'paused') {
      this.resume();
    }
  }

  /** 设置音量 */
  setVolume(volume: number): void {
    const safeVolume = Math.max(0, Math.min(1, volume));
    this.config.volume = safeVolume;
    if (this.audio) {
      this.audio.volume = safeVolume;
    }
    log.debug('音量已设置', { volume: safeVolume });
  }

  /** 获取音量 */
  getVolume(): number {
    return this.config.volume;
  }

  /** 销毁服务 */
  destroy(): void {
    this.stop();
    this.callbacks = {};
    this.audioContext?.close();
    this.audioContext = null;
    log.debug('TTS 服务已销毁');
  }

  // ========================================
  // 浏览器内置 speechSynthesis 降级
  // ========================================

  /**
   * 将 edge-tts 格式的语速（如 "+20%", "-10%"）转换为 speechSynthesis 的 rate 值
   * speechSynthesis rate: 0.1 ~ 10, 默认 1.0
   */
  private static convertRateForBrowser(rate: string): number {
    const match = rate.match(/([+-]?\d+)%/);
    if (!match) return 1.0;
    const percent = parseInt(match[1], 10);
    // +20% → 1.2, -30% → 0.7
    return Math.max(0.1, Math.min(10, 1 + percent / 100));
  }

  /**
   * 粗略估算浏览器 TTS 的播放时长（毫秒），用作 onend 不触发时的兜底超时。
   * 中文按 ~4 字/秒、其余按 ~15 字符/秒估算，并留足 5 秒下限与上限保护。
   */
  private static estimateSpeechMs(text: string): number {
    const cjk = (text.match(/[一-鿿぀-ヿ가-힣]/g) ?? []).length;
    const rest = text.length - cjk;
    const ms = cjk * 250 + rest * 65;
    return Math.min(60000, ms + 3000);
  }

  /**
   * 当前环境实际使用的合成引擎（供 UI 诊断）：
   *   - 'browser' 浏览器内置 speechSynthesis
   *   - 'none'    当前环境不支持语音合成
   */
  static get engine(): TTSEngine {
    if (TTSService.browserTTSSupported) return 'browser';
    return 'none';
  }

  /** 浏览器 speechSynthesis 是否可用 */
  static get browserTTSSupported(): boolean {
    return typeof window !== 'undefined' && 'speechSynthesis' in window;
  }

  /** speechSynthesis 语音列表缓存（该 API 异步填充，不能每次同步读） */
  private static cachedVoices: SpeechSynthesisVoice[] = [];

  /**
   * 浏览器 TTS 调度代际。
   *
   * speak() 必须先 stop()（内部 cancel 清队列）再朗读；Chromium 已知的
   * silent-drop 序列正是「同一 task 内 cancel() 后紧跟 speak()」。因此朗读
   * 必须延后到下一个宏任务。代际用于防护这个间隙：若延迟期间用户又点了
   * 停止或切换，旧句子不再被朗读。
   */
  private browserGen = 0;

  /**
   * speechSynthesis 的语音列表是异步加载的，首次调用 getVoices() 常常返回空数组
   * （Android WebView 尤其明显，导致永远落到默认音色）。这里在模块加载时缓存并
   * 监听 onvoiceschanged，后续读取用缓存而非同步快照。
   */
  static getVoices(): SpeechSynthesisVoice[] {
    if (!TTSService.browserTTSSupported) return [];
    if (!TTSService.cachedVoices.length) {
      try {
        TTSService.cachedVoices = window.speechSynthesis.getVoices();
        window.speechSynthesis.addEventListener('voiceschanged', () => {
          TTSService.cachedVoices = window.speechSynthesis.getVoices();
          log.debug('speechSynthesis 语音列表已更新', { count: TTSService.cachedVoices.length });
        });
      } catch {
        TTSService.cachedVoices = [];
      }
    }
    return TTSService.cachedVoices;
  }

  /**
   * 是否使用浏览器内置 speechSynthesis。
   */
  static get shouldUseBrowserTTS(): boolean {
    return TTSService.browserTTSSupported;
  }

  /**
   * 使用浏览器内置 speechSynthesis 播放文本（降级路径）
   *
   * 音色选择策略（Android WebView 的系统 TTS 引擎差异很大，不能只挑 zh）：
   *   1. 与配置音色同语言代码的可用语音（zh-CN 优先）
   *   2. 任意 zh 语音
   *   3. 未选中的默认语音
   */
  private speakWithBrowserTTS(text: string, rate?: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!TTSService.browserTTSSupported) {
        reject(new Error('speechSynthesis API 不可用'));
        return;
      }

      const utterance = new SpeechSynthesisUtterance(text);
      // 从 voice 名称中提取语言代码（如 "zh-CN-XiaoxiaoNeural" → "zh-CN"）
      const voiceName = this.config.voice || 'zh-CN-XiaoxiaoNeural';
      const langCode = voiceName.split('-').slice(0, 2).join('-');
      utterance.lang = langCode;
      utterance.rate = TTSService.convertRateForBrowser(rate || this.config.rate);
      utterance.volume = this.config.volume;

      // 尝试选择匹配语言的语音
      const voices = TTSService.getVoices();
      const exact = voices.find(v => v.lang === langCode);
      const sameLang = voices.find(v => v.lang.replace(/[_-].*/, '') === langCode.replace(/[_-].*/, ''));
      const picked = exact ?? sameLang ?? voices.find(v => v.lang.startsWith('zh'));
      if (picked) {
        utterance.voice = picked;
      }

      let settled = false;
      const finish = (status: TTSStatus | null, err?: Error) => {
        if (settled) return;
        settled = true;
        if (status) this.setStatus(status);
        if (err) reject(err);
        else resolve();
      };

      utterance.onstart = () => {
        this.setStatus('playing');
        this.callbacks.onStart?.();
        log.debug('浏览器 TTS 开始播放', { voice: picked?.name ?? 'default', lang: langCode });
      };

      utterance.onend = () => {
        this.callbacks.onEnd?.();
        log.debug('浏览器 TTS 播放完成');
        finish('idle');
      };

      utterance.onerror = (e) => {
        log.error('浏览器 TTS 播放失败', new Error(e.error));
        finish('error', new Error(e.error));
      };

      this.setStatus('synthesizing');

      // 必须在下一个宏任务里 speak：调用方（speak()）会在同一次同步调用内先
      // stop() → cancel() 清队列，Chromium 已记录的 silent-drop 序列正是
      // 「同一 task 内 cancel() 后紧跟 speak()」—— 现象是点了没反应且不报错。
      // 延迟到下一个 task 后，cancel 与 speak 分属不同 task，序列即安全。
      // 代际防护覆盖延迟期间的二次操作（用户又点停止 / 切了别的内容）。
      const gen = this.browserGen;
      setTimeout(() => {
        if (settled) return;
        if (gen !== this.browserGen) {
          log.debug('浏览器 TTS 朗读已作废（期间被停止或替换）');
          finish(null);
          return;
        }
        try {
          window.speechSynthesis.speak(utterance);
        } catch (e) {
          finish('error', new Error(String(e)));
        }
      }, 0);

      // 部分 WebView 的 onend 不触发会永久挂起 Promise，且未取消的朗读会
      // 堆在队列里拖慢后续句子 —— 因此兜底必须同时 cancel。
      setTimeout(() => {
        if (settled) return;
        log.warn('浏览器 TTS 未收到结束事件，按超时结清并取消排队');
        try {
          window.speechSynthesis.cancel();
        } catch { /* 已取消则忽略 */ }
        finish('idle');
      }, Math.max(5000, TTSService.estimateSpeechMs(text)));
    });
  }

  private setStatus(status: TTSStatus): void {
    this.status = status;
    this.callbacks.onStatusChange?.(status);
  }
}

// 单例导出
export const ttsService = new TTSService();
