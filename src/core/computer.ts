/**
 * 电脑连接器：手机 ↔ 电脑端伴生服务（computer/companion.mjs）的客户端。
 *
 * 电脑只是「一项能力」：这里的每个方法都可能因为没配置、连不上、被策略拒绝而抛
 * ComputerError，调用方（工具）把它变成一段给模型看的说明，其余功能不受影响。
 */
import type { RelayRequest } from './bridge.ts';

export interface ComputerCaps {
  exec: boolean;
  read: boolean;
  write: boolean;
  screenshot: boolean;
}

export interface ComputerInfo {
  name: string;
  os: string;
  version: string;
  shell: string;
  caps: ComputerCaps;
  /** 允许读写的目录 */
  roots: string[];
}

export interface ExecOptions {
  cmd: string;
  cwd?: string;
  /** 不填用电脑端的默认 shell */
  shell?: string;
  timeoutMs?: number;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
}

export interface DirEntry {
  name: string;
  path: string;
  kind: 'file' | 'dir' | 'other';
  size: number;
  modified: number;
}

export interface FileContent {
  path: string;
  encoding: string;
  content: string;
  size: number;
  truncated: boolean;
}

export interface ComputerClient {
  ping(): Promise<ComputerInfo>;
  exec(o: ExecOptions): Promise<ExecResult>;
  list(path: string): Promise<DirEntry[]>;
  read(path: string, maxBytes?: number): Promise<FileContent>;
  write(path: string, content: string, encoding?: string): Promise<{ path: string; bytes: number }>;
  screenshot(): Promise<Blob>;
}

export type RelayFn = (req: RelayRequest) => Promise<Response>;
export type ComputerConfigGetter = () => { baseUrl: string; token: string } | null;

export class ComputerError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ComputerError';
    this.code = code;
  }
}

export const EXEC_DEFAULT_TIMEOUT = 60_000;
export const EXEC_MAX_TIMEOUT = 600_000;

export const USER_ERROR_HINT =
  '提示：电脑只是一项可选能力。请告诉用户需要先在电脑上运行伴生服务，并在 App 的「能力 → 电脑」里连接；其它事情可以照常进行。';

function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, '') + (path.startsWith('/') ? path : `/${path}`);
}

export function createComputerClient(getConfig: ComputerConfigGetter, relay: RelayFn): ComputerClient {
  async function request(
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const cfg = getConfig();
    if (!cfg?.baseUrl) throw new ComputerError('no-config', `还没有连接电脑。${USER_ERROR_HINT}`);
    let res: Response;
    try {
      res = await relay({
        url: joinUrl(cfg.baseUrl, path),
        method: init.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        timeoutMs: init.timeoutMs ?? 15_000,
        signal: init.signal,
      });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      throw new ComputerError('network', `连不上电脑（${why}）。请检查电脑是否开机、伴生服务是否在运行、地址与网络是否正确。`);
    }
    if (res.headers.get('x-polaris-companion') === null) {
      throw new ComputerError('not-companion', '这个地址上没有运行电脑伴生服务（请核对地址和端口）。');
    }
    if (!res.ok) {
      const j = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
      const why = j?.message || j?.error || '';
      if (res.status === 401) throw new ComputerError('auth', '电脑拒绝了连接：令牌不正确。');
      if (res.status === 404 && !why) throw new ComputerError('not-companion', '这个地址上没有运行电脑伴生服务（请核对地址和端口）。');
      if (res.status === 403 || res.status === 429) throw new ComputerError('forbidden', `电脑端没有执行：${why || '策略不允许'}`);
      if (res.status === 400) throw new ComputerError('bad-request', `电脑端拒绝了请求：${why}`);
      throw new ComputerError('http', `电脑返回了异常状态（${res.status}）${why ? `：${why}` : ''}`);
    }
    return res;
  }

  return {
    async ping(): Promise<ComputerInfo> {
      const res = await request('/api/ping', { timeoutMs: 6000 });
      return (await res.json()) as ComputerInfo;
    },
    async exec(o: ExecOptions): Promise<ExecResult> {
      const timeoutMs = Math.min(EXEC_MAX_TIMEOUT, Math.max(1000, o.timeoutMs ?? EXEC_DEFAULT_TIMEOUT));
      const res = await request('/api/exec', {
        method: 'POST',
        body: { cmd: o.cmd, cwd: o.cwd || undefined, shell: o.shell || undefined, timeoutMs },
        // 电脑端超时后再留一点余量，让「超时」由电脑端明确报告
        timeoutMs: timeoutMs + 20_000,
      });
      return (await res.json()) as ExecResult;
    },
    async list(path: string): Promise<DirEntry[]> {
      const res = await request(`/api/fs/list?path=${encodeURIComponent(path)}`);
      return (await res.json()) as DirEntry[];
    },
    async read(path: string, maxBytes = 65536): Promise<FileContent> {
      const res = await request(`/api/fs/read?path=${encodeURIComponent(path)}&maxBytes=${maxBytes}`);
      return (await res.json()) as FileContent;
    },
    async write(path: string, content: string, encoding = 'utf8'): Promise<{ path: string; bytes: number }> {
      const res = await request('/api/fs/write', { method: 'POST', body: { path, content, encoding }, timeoutMs: 30_000 });
      return (await res.json()) as { path: string; bytes: number };
    },
    async screenshot(): Promise<Blob> {
      const res = await request('/api/screenshot', { timeoutMs: 45_000 });
      return res.blob();
    },
  };
}

/** 电脑地址的轻量校验：返回错误说明或 null。 */
export function validateComputerAddress(base: string): string | null {
  const b = base.trim();
  if (!b) return '请填写电脑地址';
  if (!/^https?:\/\/\S+$/i.test(b)) return '地址需要以 http:// 或 https:// 开头，例如 http://192.168.1.8:7797';
  return null;
}
