/**
 * 语音包预缓存服务（轻量兼容壳）
 *
 * 原版通过外部 AGPL 依赖预合成音频；移除后保留方法签名以保持调用方兼容，
 * 缓存未命中时由 voiceNotificationService 自动落回原生 speechSynthesis 实时播报。
 */

interface CachedVoice {
  dataUrl: string;
  createdAt: number;
}

class VoicePackageService {
  private cache = new Map<string, CachedVoice>();

  async preGenerate(_texts: string[], _voice: string, _rate: string): Promise<void> {
    // 浏览器原生 speechSynthesis 无需预合成音频包，直接实时播报
  }

  getCached(text: string): string | null {
    return this.cache.get(text)?.dataUrl ?? null;
  }

  playCached(text: string, volume: number = 1.0): boolean {
    const cached = this.cache.get(text);
    if (!cached) return false;
    try {
      const audio = new Audio(cached.dataUrl);
      audio.volume = volume;
      audio.play().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  playCachedAsync(text: string, volume: number = 1.0): Promise<boolean> {
    const cached = this.cache.get(text);
    if (!cached) return Promise.resolve(false);
    return new Promise((resolve) => {
      try {
        const audio = new Audio(cached.dataUrl);
        audio.volume = volume;
        audio.onended = () => resolve(true);
        audio.onerror = () => resolve(false);
        audio.play().catch(() => resolve(false));
      } catch {
        resolve(false);
      }
    });
  }

  clear(): void {
    this.cache.clear();
  }

  getStats(): { cached: number; texts: string[] } {
    return {
      cached: this.cache.size,
      texts: Array.from(this.cache.keys()),
    };
  }
}

export const voicePackageService = new VoicePackageService();
