/**
 * Android 壳的桥实现：所有调用都打到同源的本地服务。
 *
 *   POST /~native/<action>   { ...args }  → { ok, data } | { ok:false, error, message }
 *   POST /~relay            { url, method, headers, body, timeoutMs } → 上游响应原样流回
 *   GET  /~events?since=n   → [{ id, type, data }]
 *
 * 本地服务只认 WebView 自己带的会话 Cookie，其它应用连不上（见 android/ 的 LocalServer）。
 */
import { BridgeError, type DeviceInfo, type EventCursor, type HostEvent, type NativeBridge, type RelayRequest } from '../bridge.ts';
import { diag } from '../diagnostics.ts';

/** 本地服务自己出错时用的状态码（避开上游可能返回的常规值） */
export const RELAY_ERROR_STATUS = 580;

/** 需要拉起系统弹窗/人工长交互的原生动作，给予更充裕的前端等待窗口（10 分钟） */
const LONG_INTERACTION_NATIVE_ACTIONS = new Set([
  'data.save',
  'file.pick',
  'photo.take',
  'saf.pick',
  'speech.listen',
  'screen_record.start',
]);

const DEFAULT_NATIVE_TIMEOUT_MS = 60_000;
const LONG_NATIVE_TIMEOUT_MS = 10 * 60_000;

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name || '') : '';
  return name === 'TimeoutError' || name === 'AbortError';
}

export function createShellBridge(cached?: DeviceInfo): NativeBridge {
  let device: DeviceInfo | null = cached ?? null;

  async function native<T>(action: string, args?: Record<string, unknown>): Promise<T> {
    // 诊断 0B：只记动作名与耗时（类别白名单里是固定枚举），不记参数与返回值；
    // 未开启时 diag.time 只是取一次时间戳，stop 时一次布尔判断，无额外开销。
    const diagTimer = diag.time('bridge.native');
    const timeoutMs = LONG_INTERACTION_NATIVE_ACTIONS.has(action)
      ? LONG_NATIVE_TIMEOUT_MS
      : DEFAULT_NATIVE_TIMEOUT_MS;
    let r: Response;
    try {
      r = await fetch(`/~native/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(args ?? {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      diagTimer.stop();
      if (isTimeoutError(err)) {
        const sec = Math.round(timeoutMs / 1000);
        console.warn(`[shell-bridge] native/${action} timed out after ${sec}s`);
        throw new BridgeError('timeout', `原生操作「${action}」超时（${sec} 秒），请重试`);
      }
      console.warn(`[shell-bridge] native/${action} unreachable:`, err instanceof Error ? err.message : String(err));
      throw new BridgeError('unreachable', '连不上应用的本地服务，请重启 App');
    }
    const j = (await r.json().catch(() => null)) as { ok?: boolean; data?: T; error?: string; message?: string } | null;
    if (!r.ok || !j?.ok) {
      diagTimer.stop();
      // 开发/网页预览壳未实现部分硬件动作时，优雅回落到浏览器原生 API（如震动/电量/网络/分享）
      if (j?.error === 'unsupported' && typeof navigator !== 'undefined') {
        if (action === 'vibrate' && typeof navigator.vibrate === 'function') {
          const pat = Array.isArray(args?.pattern) ? (args!.pattern as number[]) : Math.min(2500, Number(args?.ms) || 200);
          navigator.vibrate(pat);
          return { ok: true } as T;
        }
        if (action === 'network.info') {
          const conn = (navigator as Navigator & { connection?: { effectiveType?: string; type?: string } }).connection;
          return { online: navigator.onLine, type: conn?.type || conn?.effectiveType || (navigator.onLine ? 'wifi' : 'none') } as T;
        }
        if (action === 'battery.info' && 'getBattery' in navigator) {
          try {
            const b = await (navigator as Navigator & { getBattery: () => Promise<{ level: number; charging: boolean }> }).getBattery();
            return { percent: Math.round(b.level * 100), charging: b.charging, plugged: b.charging ? 'usb' : 'none' } as T;
          } catch {
            /* ignore */
          }
        }
        if (action === 'share.content' && typeof navigator.share === 'function') {
          await navigator.share({ title: String(args?.title || '分享'), text: String(args?.text || '') });
          return { shared: true } as T;
        }
      }
      throw new BridgeError(j?.error || 'failed', j?.message || `「${action}」执行失败`, j);
    }
    diagTimer.stop();
    return j.data as T;
  }

  return {
    kind: 'shell',
    async device(): Promise<DeviceInfo> {
      return (device ??= await native<DeviceInfo>('device.info'));
    },
    relay(req: RelayRequest): Promise<Response> {
      // 用户点「停止」时，把本地服务到上游的连接一并掐断。
      // 这里的监听要挂到整条请求结束：响应头到了正文还在流，中途摘掉的话停止就只停在界面上，
      // 连接会一直开着把余下的内容读完。signal 属于本轮对话，对话结束它连同监听一起回收。
      const ctrl = new AbortController();
      req.signal?.addEventListener('abort', () => ctrl.abort());
      if (req.signal?.aborted) ctrl.abort();
      return fetch('/~relay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: req.url,
          method: req.method,
          headers: req.headers,
          body: req.body ?? null,
          ...(req.bodyBase64 ? { bodyBase64: req.bodyBase64 } : {}),
          // 缺省 0 = 不限制读取超时；调用方或设置指定正数时生效
          timeoutMs: req.timeoutMs ?? 0,
        }),
        signal: ctrl.signal,
      }).then(async (r) => {
        if (r.status === RELAY_ERROR_STATUS) {
          const j = (await r.json().catch(() => null)) as { error?: string } | null;
          throw new BridgeError('network', j?.error || '网络请求失败', j);
        }
        return r;
      });
    },
    native,
    async events(last: EventCursor): Promise<HostEvent[]> {
      try {
        // 原生服务重启过（纪元变了）就从头领，号数在新的纪元里重新开始
        const q = new URLSearchParams({ since: String(last.id), epoch: last.epoch });
        const r = await fetch(`/~events?${q}`, { signal: AbortSignal.timeout(5000) });
        const j = (await r.json().catch(() => null)) as { ok?: boolean; data?: HostEvent[]; epoch?: string } | null;
        if (!j?.ok || !Array.isArray(j.data)) return [];
        return j.data.map((e) => ({ ...e, epoch: e.epoch ?? j.epoch ?? '' }));
      } catch {
        return [];
      }
    },
  };
}
