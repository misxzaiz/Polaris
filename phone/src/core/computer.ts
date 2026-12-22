/**
 * 电脑连接器：手机 ↔ 电脑端伴生服务（computer/companion.mjs v0.2）的客户端。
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
  /** v0.2+ 扩展能力（旧伴侣 v0.1 未声明时视为 false / 按兼容逻辑降级） */
  edit?: boolean;
  search?: boolean;
  git?: boolean;
  jobs?: boolean;
  gui?: boolean;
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

export interface ComputerProjectDoc {
  path: string;
  name: string;
  content: string;
}

export interface ComputerContextInfo {
  cwd: string;
  shell: string;
  roots: string[];
  docs: ComputerProjectDoc[];
}

export interface ExecOptions {
  cmd: string;
  cwd?: string;
  /** 不填用电脑端的默认 shell */
  shell?: string;
  timeoutMs?: number;
  execId?: string;
  signal?: AbortSignal;
}

export interface ExecResult {
  execId?: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  timedOut?: boolean;
  aborted?: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
  kind: 'file' | 'dir' | 'other';
  size: number;
  modified: number;
}

export interface ReadOptions {
  maxBytes?: number;
  offset?: number;
  limit?: number;
  numbered?: boolean;
  signal?: AbortSignal;
}

export interface FileContent {
  path: string;
  encoding: string;
  content: string;
  size: number;
  mtimeMs?: number;
  truncated: boolean;
  totalLines?: number;
  startLine?: number;
  endLine?: number;
}

export interface EditOptions {
  path: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
  expectedReplacements?: number;
  expectedMtimeMs?: number;
  signal?: AbortSignal;
}

export interface EditResult {
  ok: true;
  path: string;
  bytes: number;
  mtimeMs: number;
  replacements: number;
  added: number;
  removed: number;
  diff: string;
}

export interface FsOpOptions {
  action: 'stat' | 'mkdir' | 'move' | 'copy' | 'delete';
  path: string;
  dest?: string;
  signal?: AbortSignal;
}

export interface GlobResult {
  root: string;
  pattern: string;
  total: number;
  truncated: boolean;
  scanned: number;
  items: Array<{ path: string; rel: string; size: number; mtimeMs: number }>;
}

export interface GrepResult {
  engine: string;
  pattern: string;
  total: number;
  truncated: boolean;
  hits: Array<{ file: string; rel: string; line: number; text: string }>;
}

export interface GitReadResult {
  action: string;
  output: string;
  truncated: boolean;
}

export interface JobSummary {
  jobId: string;
  pid: number | null;
  cmd: string;
  cwd?: string;
  status: 'running' | 'done' | 'failed' | 'stopped' | 'error';
  exitCode?: number | null;
  startedAt?: number;
  endedAt?: number | null;
  durationMs?: number;
  totalChars?: number;
}

export interface JobOutput {
  jobId: string;
  pid: number | null;
  cmd: string;
  status: 'running' | 'done' | 'failed' | 'stopped' | 'error';
  exitCode: number | null;
  durationMs: number;
  output: string;
  dropped: number;
  truncated: boolean;
  nextOffset: number;
}

export interface ScreenshotMeta {
  screenWidth: number;
  screenHeight: number;
  imageWidth: number;
  imageHeight: number;
  cursorX: number;
  cursorY: number;
}

export interface ScreenshotOptions {
  width?: number;
  showCursor?: boolean;
  region?: { x: number; y: number; width: number; height: number };
  signal?: AbortSignal;
}

export interface GuiWindowInfo {
  hwnd: number;
  title: string;
  processName: string;
  x: number;
  y: number;
  width: number;
  height: number;
  active: boolean;
}

export interface GuiActionItem {
  type: 'click' | 'double_click' | 'right_click' | 'move' | 'drag' | 'scroll' | 'type' | 'hotkey' | 'focus_window' | 'wait';
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  delta?: number;
  text?: string;
  keys?: string;
  title?: string;
  hwnd?: number;
  ms?: number;
  coordMode?: 'image' | 'normalized' | 'screen';
}

export interface GuiActResult {
  ok: true;
  executed: number;
  screenshot?: { jpegBase64: string; meta: ScreenshotMeta } | null;
}

export interface ComputerClient {
  ping(signal?: AbortSignal): Promise<ComputerInfo>;
  context?(cwd?: string, signal?: AbortSignal): Promise<ComputerContextInfo>;
  exec(o: ExecOptions): Promise<ExecResult>;
  cancelExec?(execId?: string): Promise<{ ok: boolean; cancelled: number }>;
  list(path: string, opts?: { depth?: number; signal?: AbortSignal }): Promise<DirEntry[]>;
  read(path: string, maxBytesOrOpts?: number | ReadOptions): Promise<FileContent>;
  write(path: string, content: string, encoding?: string, signal?: AbortSignal): Promise<{ path: string; bytes: number; mtimeMs?: number }>;
  edit?(o: EditOptions): Promise<EditResult>;
  fsOp?(o: FsOpOptions): Promise<Record<string, unknown>>;
  glob?(o: { pattern: string; cwd?: string; maxResults?: number; signal?: AbortSignal }): Promise<GlobResult>;
  grep?(o: { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; maxResults?: number; signal?: AbortSignal }): Promise<GrepResult>;
  git?(o: { action: 'status' | 'diff' | 'log' | 'branches'; cwd?: string; filePath?: string; limit?: number; staged?: boolean; signal?: AbortSignal }): Promise<GitReadResult>;
  jobStart?(o: { cmd: string; cwd?: string; shell?: string; signal?: AbortSignal }): Promise<JobSummary>;
  jobList?(signal?: AbortSignal): Promise<{ jobs: JobSummary[] }>;
  jobOutput?(jobId: string, opts?: { sinceOffset?: number; maxChars?: number; signal?: AbortSignal }): Promise<JobOutput>;
  jobWait?(jobId: string, opts?: { sinceOffset?: number; timeoutMs?: number; maxChars?: number; signal?: AbortSignal }): Promise<JobOutput>;
  jobStop?(jobId: string): Promise<{ jobId: string; status: string; exitCode: number | null; durationMs: number }>;
  screenshot(opts?: ScreenshotOptions): Promise<Blob>;
  screenshotWithMeta?(opts?: ScreenshotOptions): Promise<{ blob: Blob; meta: ScreenshotMeta }>;
  guiWindows?(signal?: AbortSignal): Promise<{ windows: GuiWindowInfo[] }>;
  guiAct?(o: {
    actions: GuiActionItem[];
    coordMode?: 'image' | 'normalized' | 'screen';
    screenshotAfter?: boolean;
    width?: number;
    showCursor?: boolean;
    signal?: AbortSignal;
  }): Promise<GuiActResult>;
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

function parseShotMeta(res: Response): ScreenshotMeta {
  return {
    screenWidth: Number(res.headers.get('x-screen-width')) || 0,
    screenHeight: Number(res.headers.get('x-screen-height')) || 0,
    imageWidth: Number(res.headers.get('x-image-width')) || 0,
    imageHeight: Number(res.headers.get('x-image-height')) || 0,
    cursorX: Number(res.headers.get('x-cursor-x')) || 0,
    cursorY: Number(res.headers.get('x-cursor-y')) || 0,
  };
}

export interface PairWithCodeResult {
  ok: true;
  token: string;
  deviceId?: string;
  hostType: 'desktop' | 'lite' | 'companion';
  apiBase: string;
  info?: ComputerInfo;
}

/**
 * Polaris Link v1 安全配对：用 6 位一次性配对码换发持久高熵 Bearer（W2-P1）。
 * 优先请求 `/api/link/pair`（Desktop / Lite），404 时自动回退独立 companion 的 `/api/pair`。
 */
export async function pairWithCode(
  baseUrl: string,
  code: string,
  relay: RelayFn,
  deviceName = 'Polaris Phone',
): Promise<PairWithCodeResult> {
  const cleanUrl = baseUrl.trim().replace(/\/+$/, '');
  const cleanCode = code.trim();
  if (!cleanUrl || !cleanCode) {
    throw new ComputerError('bad-request', '请填写主机地址与 6 位配对码');
  }
  const tryEndpoint = async (endpoint: string) =>
    relay({
      url: `${cleanUrl}${endpoint}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: cleanCode, deviceName, platform: 'android' }),
      timeoutMs: 10_000,
    });

  let res = await tryEndpoint('/api/link/pair');
  if (res.status === 404) {
    res = await tryEndpoint('/api/pair');
  }
  const j = (await res.json().catch(() => null)) as
    | { ok?: boolean; token?: string; deviceId?: string; hostType?: string; apiBase?: string; info?: ComputerInfo; error?: string }
    | null;
  if (!res.ok || !j?.ok || !j.token) {
    if (res.status === 401) throw new ComputerError('auth', j?.error || '配对码无效或已过期');
    if (res.status === 429) throw new ComputerError('forbidden', j?.error || '尝试过于频繁，请稍后重试');
    throw new ComputerError('http', j?.error || `配对失败（HTTP ${res.status}）`);
  }
  const hostType = j.hostType === 'desktop' || j.hostType === 'lite' ? j.hostType : 'companion';
  const apiBase = j.apiBase || (hostType === 'companion' ? '/api' : '/api/companion');
  return { ok: true, token: j.token, deviceId: j.deviceId, hostType, apiBase, info: j.info };
}

export function createComputerClient(getConfig: ComputerConfigGetter, relay: RelayFn): ComputerClient {
  async function request(
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const cfg = getConfig() as { baseUrl?: string; token?: string; apiBase?: string; hostType?: string } | null;
    if (!cfg?.baseUrl) throw new ComputerError('no-config', `还没有连接电脑。${USER_ERROR_HINT}`);
    const apiBase = (cfg.apiBase || (cfg.hostType === 'desktop' || cfg.hostType === 'lite' ? '/api/companion' : '/api')).replace(/\/+$/, '');
    const routedPath = path.startsWith('/api/') && apiBase !== '/api'
      ? `${apiBase}${path.slice(4)}`
      : path;
    let res: Response;
    try {
      res = await relay({
        url: joinUrl(cfg.baseUrl, routedPath),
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
      if (init.signal?.aborted) {
        throw new ComputerError('aborted', '已取消电脑操作。');
      }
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
      if (res.status === 404) throw new ComputerError('not-found', `电脑端接口或资源不存在：${why}（可能需要升级电脑伴生服务到 v0.2）`);
      if (res.status === 409) throw new ComputerError('conflict', why || '文件冲突：已被外部修改');
      if (res.status === 403 || res.status === 429) throw new ComputerError('forbidden', `电脑端没有执行：${why || '策略不允许'}`);
      if (res.status === 400) throw new ComputerError('bad-request', `电脑端拒绝了请求：${why}`);
      throw new ComputerError('http', `电脑返回了异常状态（${res.status}）${why ? `：${why}` : ''}`);
    }
    return res;
  }

  function buildShotQuery(opts?: ScreenshotOptions): string {
    const qs = new URLSearchParams();
    if (opts?.width) qs.set('width', String(opts.width));
    if (opts?.showCursor) qs.set('cursor', '1');
    if (opts?.region) {
      qs.set('rx', String(opts.region.x));
      qs.set('ry', String(opts.region.y));
      qs.set('rw', String(opts.region.width));
      qs.set('rh', String(opts.region.height));
    }
    const s = qs.toString();
    return s ? `/api/screenshot?${s}` : '/api/screenshot';
  }

  const client: ComputerClient = {
    async ping(signal?: AbortSignal): Promise<ComputerInfo> {
      const res = await request('/api/ping', { timeoutMs: 6000, signal });
      return (await res.json()) as ComputerInfo;
    },
    async context(cwd?: string, signal?: AbortSignal): Promise<ComputerContextInfo> {
      const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
      const res = await request(`/api/context${q}`, { timeoutMs: 8000, signal });
      return (await res.json()) as ComputerContextInfo;
    },
    async exec(o: ExecOptions): Promise<ExecResult> {
      const timeoutMs = Math.min(EXEC_MAX_TIMEOUT, Math.max(1000, o.timeoutMs ?? EXEC_DEFAULT_TIMEOUT));
      const execId = o.execId || `ex_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const onAbort = () => {
        // 主动通知电脑端杀进程树（双保险：中继可能未及时关闭上游连接）
        void client.cancelExec?.(execId).catch(() => {});
      };
      o.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await request('/api/exec', {
          method: 'POST',
          body: { cmd: o.cmd, cwd: o.cwd || undefined, shell: o.shell || undefined, timeoutMs, execId },
          timeoutMs: timeoutMs + 20_000,
          signal: o.signal,
        });
        return (await res.json()) as ExecResult;
      } finally {
        o.signal?.removeEventListener('abort', onAbort);
      }
    },
    async cancelExec(execId?: string): Promise<{ ok: boolean; cancelled: number }> {
      const res = await request('/api/exec/cancel', {
        method: 'POST',
        body: execId ? { execId } : {},
        timeoutMs: 5000,
      });
      return (await res.json()) as { ok: boolean; cancelled: number };
    },
    async list(path: string, opts?: { depth?: number; signal?: AbortSignal }): Promise<DirEntry[]> {
      const qs = new URLSearchParams({ path });
      if (opts?.depth && opts.depth > 1) qs.set('depth', String(opts.depth));
      const res = await request(`/api/fs/list?${qs.toString()}`, { signal: opts?.signal });
      return (await res.json()) as DirEntry[];
    },
    async read(path: string, maxBytesOrOpts: number | ReadOptions = 65536): Promise<FileContent> {
      const opts: ReadOptions = typeof maxBytesOrOpts === 'number' ? { maxBytes: maxBytesOrOpts } : maxBytesOrOpts;
      const qs = new URLSearchParams({ path });
      if (opts.maxBytes !== undefined) qs.set('maxBytes', String(opts.maxBytes));
      if (opts.offset !== undefined) qs.set('offset', String(opts.offset));
      if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
      if (opts.numbered !== undefined) qs.set('numbered', opts.numbered ? '1' : '0');
      const res = await request(`/api/fs/read?${qs.toString()}`, { signal: opts.signal });
      return (await res.json()) as FileContent;
    },
    async write(path: string, content: string, encoding = 'utf8', signal?: AbortSignal): Promise<{ path: string; bytes: number; mtimeMs?: number }> {
      const res = await request('/api/fs/write', {
        method: 'POST',
        body: { path, content, encoding },
        timeoutMs: 30_000,
        signal,
      });
      return (await res.json()) as { path: string; bytes: number; mtimeMs?: number };
    },
    async edit(o: EditOptions): Promise<EditResult> {
      const res = await request('/api/fs/edit', {
        method: 'POST',
        body: {
          path: o.path,
          oldString: o.oldString,
          newString: o.newString,
          replaceAll: o.replaceAll,
          expectedReplacements: o.expectedReplacements,
          expectedMtimeMs: o.expectedMtimeMs,
        },
        timeoutMs: 30_000,
        signal: o.signal,
      });
      return (await res.json()) as EditResult;
    },
    async fsOp(o: FsOpOptions): Promise<Record<string, unknown>> {
      const res = await request('/api/fs/ops', {
        method: 'POST',
        body: { action: o.action, path: o.path, dest: o.dest },
        timeoutMs: 30_000,
        signal: o.signal,
      });
      return (await res.json()) as Record<string, unknown>;
    },
    async glob(o): Promise<GlobResult> {
      const res = await request('/api/fs/glob', {
        method: 'POST',
        body: { pattern: o.pattern, cwd: o.cwd, maxResults: o.maxResults },
        timeoutMs: 20_000,
        signal: o.signal,
      });
      return (await res.json()) as GlobResult;
    },
    async grep(o): Promise<GrepResult> {
      const res = await request('/api/fs/grep', {
        method: 'POST',
        body: { pattern: o.pattern, path: o.path, glob: o.glob, ignoreCase: o.ignoreCase, maxResults: o.maxResults },
        timeoutMs: 20_000,
        signal: o.signal,
      });
      return (await res.json()) as GrepResult;
    },
    async git(o): Promise<GitReadResult> {
      const res = await request('/api/git', {
        method: 'POST',
        body: { action: o.action, cwd: o.cwd, filePath: o.filePath, limit: o.limit, staged: o.staged },
        timeoutMs: 25_000,
        signal: o.signal,
      });
      return (await res.json()) as GitReadResult;
    },
    async jobStart(o): Promise<JobSummary> {
      const res = await request('/api/jobs/start', {
        method: 'POST',
        body: { cmd: o.cmd, cwd: o.cwd, shell: o.shell },
        timeoutMs: 15_000,
        signal: o.signal,
      });
      return (await res.json()) as JobSummary;
    },
    async jobList(signal?: AbortSignal): Promise<{ jobs: JobSummary[] }> {
      const res = await request('/api/jobs', { timeoutMs: 10_000, signal });
      return (await res.json()) as { jobs: JobSummary[] };
    },
    async jobOutput(jobId, opts): Promise<JobOutput> {
      const qs = new URLSearchParams();
      if (opts?.sinceOffset !== undefined) qs.set('sinceOffset', String(opts.sinceOffset));
      if (opts?.maxChars !== undefined) qs.set('maxChars', String(opts.maxChars));
      const q = qs.toString();
      const res = await request(`/api/jobs/${encodeURIComponent(jobId)}${q ? `?${q}` : ''}`, { timeoutMs: 10_000, signal: opts?.signal });
      return (await res.json()) as JobOutput;
    },
    async jobWait(jobId, opts): Promise<JobOutput> {
      const ms = Math.min(30_000, Math.max(500, opts?.timeoutMs ?? 15_000));
      const res = await request(`/api/jobs/${encodeURIComponent(jobId)}/wait`, {
        method: 'POST',
        body: { sinceOffset: opts?.sinceOffset ?? 0, timeoutMs: ms, maxChars: opts?.maxChars },
        timeoutMs: ms + 10_000,
        signal: opts?.signal,
      });
      return (await res.json()) as JobOutput;
    },
    async jobStop(jobId): Promise<{ jobId: string; status: string; exitCode: number | null; durationMs: number }> {
      const res = await request(`/api/jobs/${encodeURIComponent(jobId)}/stop`, { method: 'POST', body: {}, timeoutMs: 10_000 });
      return (await res.json()) as { jobId: string; status: string; exitCode: number | null; durationMs: number };
    },
    async screenshot(opts?: ScreenshotOptions): Promise<Blob> {
      const res = await request(buildShotQuery(opts), { timeoutMs: 45_000, signal: opts?.signal });
      return res.blob();
    },
    async screenshotWithMeta(opts?: ScreenshotOptions): Promise<{ blob: Blob; meta: ScreenshotMeta }> {
      const res = await request(buildShotQuery(opts), { timeoutMs: 45_000, signal: opts?.signal });
      const meta = parseShotMeta(res);
      const blob = await res.blob();
      return { blob, meta };
    },
    async guiWindows(signal?: AbortSignal): Promise<{ windows: GuiWindowInfo[] }> {
      const res = await request('/api/gui/windows', { timeoutMs: 15_000, signal });
      return (await res.json()) as { windows: GuiWindowInfo[] };
    },
    async guiAct(o): Promise<GuiActResult> {
      const res = await request('/api/gui/act', {
        method: 'POST',
        body: {
          actions: o.actions,
          coordMode: o.coordMode ?? 'image',
          screenshotAfter: o.screenshotAfter ?? false,
          width: o.width ?? 1440,
          showCursor: o.showCursor ?? true,
        },
        timeoutMs: 45_000,
        signal: o.signal,
      });
      return (await res.json()) as GuiActResult;
    },
  };
  return client;
}

/** 电脑地址的轻量校验：返回错误说明或 null。 */
export function validateComputerAddress(base: string): string | null {
  const b = base.trim();
  if (!b) return '请填写电脑地址';
  if (!/^https?:\/\/\S+$/i.test(b)) return '地址需要以 http:// 或 https:// 开头，例如 http://192.168.1.8:7797';
  return null;
}
