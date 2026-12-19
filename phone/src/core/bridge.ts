/**
 * 宿主桥：核心逻辑与「运行在什么上面」之间的唯一接缝。
 *
 * - shell：Android 壳。页面由应用内的本地服务提供（同源），
 *   网络请求经它中继（没有 CORS），原生能力是它的 HTTP 端点。
 * - web：普通浏览器。网络直接 fetch，能力用浏览器 API，能做多少算多少。
 */
import { createShellBridge } from './bridges/shell.ts';
import { createWebBridge } from './bridges/web.ts';

export interface DeviceInfo {
  platform: 'android' | 'web' | 'dev';
  brand?: string;
  model?: string;
  os?: string;
  app?: string;
  /** 这个宿主额外提供的原生动作（例如 photo.take、data.save）。没有就是普通浏览器。 */
  actions?: string[];
  /** 原生进程的纪元，每次原生服务重启都会变（见 HostEvent）。 */
  epoch?: string;
}

export interface RelayRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  bodyBase64?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * 原生侧的事件。id 在同一个 epoch 内递增；epoch 每次原生服务启动都不同。
 * 页面记住「处理到了哪个 epoch 的第几号」，刷新或重载后就不会把处理过的再领一遍。
 */
export interface HostEvent {
  id: number;
  type: string;
  data: unknown;
  epoch?: string;
}

/** 页面已经处理到的事件位置。 */
export interface EventCursor {
  epoch: string;
  id: number;
}

export interface NativeBridge {
  kind: 'shell' | 'web';
  device(): Promise<DeviceInfo>;
  /** 发起网络请求并返回（可能仍在流式传输的）响应 */
  relay(req: RelayRequest): Promise<Response>;
  /** 调用一项原生能力；失败时抛 BridgeError */
  native<T = unknown>(action: string, args?: Record<string, unknown>): Promise<T>;
  /** 取原生侧还没被处理的事件（分享进来的内容等） */
  events(last: EventCursor): Promise<HostEvent[]>;
}

export class BridgeError extends Error {
  code: string;
  detail: unknown;
  constructor(code: string, message: string, detail: unknown = null) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.detail = detail;
  }
}

/** 启动时探测：有本地服务就是壳，否则按纯浏览器处理。 */
export async function detectBridge(): Promise<NativeBridge> {
  try {
    const r = await fetch('/~native/device.info', { method: 'POST', signal: AbortSignal.timeout(2500) });
    if (r.ok) {
      const j = (await r.json()) as { ok?: boolean; data?: DeviceInfo };
      if (j?.ok) return createShellBridge(j.data);
    }
  } catch {
    // 没有本地服务：纯浏览器
  }
  return createWebBridge();
}

export function describeError(e: unknown): string {
  if (e instanceof BridgeError || e instanceof Error) return e.message;
  return String(e);
}
