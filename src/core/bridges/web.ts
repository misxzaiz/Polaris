/**
 * 纯浏览器的桥实现：没有本地服务时用浏览器自带的能力。
 * 网络直接 fetch（受各模型服务 CORS 策略影响），能力以浏览器 API 为限。
 */
import { BridgeError, type DeviceInfo, type EventCursor, type HostEvent, type NativeBridge, type RelayRequest } from '../bridge.ts';

/** 网页版「分享目标」收到的内容由 Service Worker 暂存到这里 */
export const WEB_INBOX_KEY = 'polaris-phone.web-inbox';
export const WEB_INBOX_SEQ = 'polaris-phone.web-inbox-seq';

declare global {
  interface Window {
    SpeechRecognition?: new () => SpeechRecognizer;
    webkitSpeechRecognition?: new () => SpeechRecognizer;
  }
  interface SpeechRecognizer {
    lang: string;
    interimResults: boolean;
    maxAlternatives: number;
    onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
    onerror: ((e: { error?: string }) => void) | null;
    onend: (() => void) | null;
    start(): void;
    stop(): void;
  }
}

type Args = Record<string, unknown>;
const argStr = (args: Args | undefined, key: string): string => {
  const v = args?.[key];
  return typeof v === 'string' ? v : '';
};

export function createWebBridge(): NativeBridge {
  async function relay(req: RelayRequest): Promise<Response> {
    const signals: AbortSignal[] = [];
    if (req.signal) signals.push(req.signal);
    if (req.timeoutMs) signals.push(AbortSignal.timeout(req.timeoutMs));
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    try {
      let bodyInit: BodyInit | undefined = req.body || undefined;
      if (req.bodyBase64) {
        const bin = atob(req.bodyBase64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        bodyInit = bytes;
      }
      return await fetch(req.url, { method: req.method, headers: req.headers, body: bodyInit, signal });
    } catch (e) {
      const aborted = signal?.aborted;
      throw new BridgeError(aborted ? 'aborted' : 'network', aborted ? '请求已取消' : `网络请求失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function native<T>(action: string, args?: Args): Promise<T> {
    const unsupported = (): never => {
      throw new BridgeError('unsupported', `网页版不支持「${action}」，请在 App 里使用`);
    };
    switch (action) {
      case 'device.info': {
        const ua = navigator.userAgent;
        return {
          platform: 'web',
          os: navigator.platform || undefined,
          model: /Android|iPhone|iPad|Mobile/i.test(ua) ? 'Mobile Browser' : 'Desktop Browser',
        } as T;
      }
      case 'clipboard.read':
        if (!navigator.clipboard?.readText) return unsupported();
        return { text: await navigator.clipboard.readText() } as T;
      case 'clipboard.write':
        if (!navigator.clipboard?.writeText) return unsupported();
        await navigator.clipboard.writeText(argStr(args, 'text'));
        return {} as T;
      case 'notify': {
        if (typeof Notification === 'undefined') return unsupported();
        if ((await Notification.requestPermission()) !== 'granted') throw new BridgeError('permission', '没有通知权限');
        const route = argStr(args, 'route');
        const n = new Notification(argStr(args, 'title') || 'Polaris', { body: argStr(args, 'text') });
        if (route) {
          n.onclick = () => {
            try {
              window.focus();
              window.dispatchEvent(new CustomEvent('polaris:navigate', { detail: { route } }));
            } catch {
              /* 忽略 */
            }
          };
        }
        return {} as T;
      }
      case 'proactive.schedule':
        return { scheduled: true, triggerAt: Number(args?.triggerAt) || 0 } as T;
      case 'proactive.cancel':
        return { cancelled: true } as T;
      case 'proactive.consume_pending':
        return { pendingAt: 0 } as T;
      case 'proactive.sync_snapshot':
        return { synced: true } as T;
      case 'proactive.drain_inbox':
        return { entries: [] } as T;
      case 'vibrate': {
        if (!navigator.vibrate) return unsupported();
        const pat = Array.isArray(args?.pattern) ? (args!.pattern as number[]) : Math.min(2500, Number(args?.ms) || 200);
        navigator.vibrate(pat);
        return { ok: true } as T;
      }
      case 'network.info': {
        const conn = (navigator as Navigator & { connection?: { effectiveType?: string; type?: string } }).connection;
        return { online: navigator.onLine, type: conn?.type || conn?.effectiveType || (navigator.onLine ? 'wifi' : 'none') } as T;
      }
      case 'battery.info': {
        if (!('getBattery' in navigator)) return unsupported();
        const b = await (navigator as Navigator & { getBattery: () => Promise<{ level: number; charging: boolean }> }).getBattery();
        return { percent: Math.round(b.level * 100), charging: b.charging, plugged: b.charging ? 'usb' : 'none' } as T;
      }
      case 'share.content': {
        if (!navigator.share) return unsupported();
        await navigator.share({ title: argStr(args, 'title') || '分享', text: argStr(args, 'text') });
        return { shared: true } as T;
      }
      case 'open.url':
        window.open(argStr(args, 'url'), '_blank', 'noopener');
        return {} as T;
      case 'location.get':
        return new Promise<T>((resolve, reject) => {
          if (!navigator.geolocation) return reject(new BridgeError('unsupported', '当前环境不支持定位'));
          navigator.geolocation.getCurrentPosition(
            (pos) =>
              resolve({
                latitude: pos.coords.latitude,
                longitude: pos.coords.longitude,
                accuracy: pos.coords.accuracy,
                at: pos.timestamp,
              } as T),
            (e) => reject(new BridgeError('location', e.code === 1 ? '没有定位权限' : '获取位置失败')),
            { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
          );
        });
      case 'speak': {
        if (!('speechSynthesis' in window)) return unsupported();
        const u = new SpeechSynthesisUtterance(argStr(args, 'text'));
        u.lang = argStr(args, 'lang') || 'zh-CN';
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(u);
        return {} as T;
      }
      case 'listen': {
        const Ctor = window.SpeechRecognition ?? window.webkitSpeechRecognition;
        if (!Ctor) return unsupported();
        return new Promise<T>((resolve, reject) => {
          const rec = new Ctor();
          rec.lang = argStr(args, 'lang') || 'zh-CN';
          rec.interimResults = true;
          rec.maxAlternatives = 1;
          let got = '';
          rec.onresult = (e) => {
            let full = '';
            const results = (e as unknown as { results?: ArrayLike<{ 0?: { transcript?: string } }> }).results;
            if (results) {
              for (let i = 0; i < results.length; i++) {
                full += results[i]?.[0]?.transcript ?? '';
              }
            }
            if (full) {
              got = full;
              window.dispatchEvent(new CustomEvent('polaris:speech-partial', { detail: { text: full } }));
            }
          };
          rec.onerror = (e) => reject(new BridgeError('listen', e.error === 'not-allowed' ? '没有麦克风权限' : '语音识别失败'));
          rec.onend = () => resolve({ text: got } as T);
          rec.start();
        });
      }
      case 'permission.request':
        return { granted: await Notification.requestPermission() === 'granted' } as T;
      case 'share':
        if (!navigator.share) return unsupported();
        await navigator.share({ text: argStr(args, 'text') });
        return {} as T;
      default:
        return unsupported();
    }
  }

  async function events(last: EventCursor): Promise<HostEvent[]> {
    try {
      const seq = Number(localStorage.getItem(WEB_INBOX_SEQ) || 0);
      const raw = localStorage.getItem(WEB_INBOX_KEY);
      // 这里的序号是时间戳，天然单调；纪元固定为 web
      if (!raw || seq <= (last.epoch === 'web' ? last.id : 0)) return [];
      localStorage.removeItem(WEB_INBOX_KEY);
      return [{ id: seq, type: 'share', data: JSON.parse(raw) as unknown, epoch: 'web' }];
    } catch {
      return [];
    }
  }

  return { kind: 'web', device: () => native<DeviceInfo>('device.info'), relay, native, events };
}
