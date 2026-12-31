/**
 * 内置终端服务：页面访问本机 bash 环境的唯一入口（规格见 docs/terminal-bash-capability-spec.md）。
 *
 * 会话与进程的所有者在原生侧 TermEngine；这里只做三件事：
 * - 把原生动作包成带类型的方法，并统一处理「工具箱还没准备好」这类状态；
 * - 管理每个对话各一个的 AI 会话（cd、变量、函数跨调用延续）；
 * - 给面板一处可订阅的状态（会话、后台任务有变化时通知）。
 *
 * 只有完整版安装包里这个服务才可用：PHONE_FULL 编译开关为真，且原生壳在 device.info 里报了 term.* 动作。
 */
import { BridgeError, type NativeBridge } from './bridge.ts';
import { PHONE_FULL } from './build-flags.ts';

export type TermBackend = 'toolbox' | 'degraded';
export type TermBootstrap = 'needed' | 'running' | 'ready' | 'missing' | 'failed';
export type TermJobStatus = 'running' | 'done' | 'failed' | 'stopped';

export interface TermDistroInfo {
  id: string;
  title: string;
  version: string;
  approx: string;
  installed: boolean;
}

export interface TermEnvProgress {
  distro: string;
  stage: 'starting' | 'downloading' | 'extracting' | 'configuring' | 'refreshing' | 'ready' | 'error';
  received: number;
  total: number;
  message: string;
  at: number;
}

export interface TermSessionInfo {
  sessionId: string;
  kind: 'ai' | 'user';
  mode: 'pipe' | 'pty';
  distro: string;
  alive: boolean;
  /** 会话当前所在目录：工具箱/降级环境里是手机上的真实路径，发行版里是发行版内的路径 */
  cwd: string;
  busy: boolean;
  runningRunId: string | null;
  createdAt: number;
  cols: number;
  rows: number;
}

export interface TermJobInfo {
  jobId: string;
  command: string;
  cwd: string;
  distro: string;
  status: TermJobStatus;
  exitCode: number | null;
  pid: number | null;
  startedAt: number;
  endedAt: number | null;
  logBytes: number;
}

export interface TermStatus {
  abi: string;
  backend: TermBackend;
  bootstrap: TermBootstrap;
  bootstrapError: string;
  execFromData: boolean | null;
  toolbox: { revision: string; prefix: string; tmux: boolean; proot: boolean };
  home: string;
  shell: string;
  maxSessions: number;
  distro: { installed: string[]; installing: TermEnvProgress | null; lastError: string; catalog: TermDistroInfo[] };
  sessions: TermSessionInfo[];
  jobs: TermJobInfo[];
}

export interface TermRunChunk {
  endSeq?: number;
  runId: string;
  sessionId: string;
  data: string;
  next: number;
  done: boolean;
  exitCode: number | null;
  cwd: string;
  cancelled: boolean;
  timedOut: boolean;
  sessionDead: boolean;
  trimmed: boolean;
  startedAt: number;
}

export interface TermExecOptions {
  /** 超时（毫秒）；0 或不填 = 不限时（上限 15 分钟由原生侧封顶） */
  timeoutMs?: number;
  /** 喂给命令的标准输入 */
  stdin?: string;
  /** 在哪个发行版里执行；不填用工具箱（或降级后的系统 sh） */
  distro?: string;
  /** 中止时取消这次运行（杀掉会话 shell 的子进程树） */
  signal?: AbortSignal;
  /** 会话开好后回调一次（工具卡用它绑定要显示的会话） */
  onSession?: (session: TermSessionInfo) => void;
}

export interface TermExecResult {
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  /** 会话在这次运行结束前就退出了（比如命令里敲了 exit），退出码取自会话 shell */
  sessionDead: boolean;
  /** 输出太长，中间被环形缓冲丢掉过一段 */
  trimmed: boolean;
  /** 一共收到多少字符 */
  chars: number;
  /** 头尾各保留一部分的输出 */
  text: string;
}

export interface TermPtyFrame {
  sessionId: string;
  rev: number;
  alive: boolean;
  unchanged: boolean;
  text: string;
  cursorX: number;
  cursorY: number;
  cols: number;
  rows: number;
  alternate: boolean;
}

export interface TermFsEntry {
  name: string;
  path: string;
  dir: boolean;
  size: number;
  mtime: number;
}

/** 轮询单次最长等多久：要留在前端桥 60 秒超时以内，留足余量 */
const POLL_WAIT_MS = 20_000;
/** 工具结果里最多回给模型多少字符 */
export const BASH_RESULT_CHARS = 20_000;
/** 整段输出最多在内存里留多少字符，超出的只计数不保存 */
const KEEP_CHARS = 400_000;
/** 等工具箱解压最多等多久 */
const BOOT_TIMEOUT_MS = 90_000;
const STATUS_TTL_MS = 3_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** 头尾各留一部分，中间用一行省略说明接上 */
export function clipHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.ceil(maxChars * 0.6);
  const tail = Math.floor(maxChars * 0.4);
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n…（中间省略 ${omitted} 字符）…\n${text.slice(text.length - tail)}`;
}

/** 状态对象里的空值统一成 null，避免 undefined 与 null 两种「没有」 */
function normSession(raw: Record<string, unknown>): TermSessionInfo {
  return {
    sessionId: str(raw.sessionId),
    kind: raw.kind === 'user' ? 'user' : 'ai',
    mode: raw.mode === 'pty' ? 'pty' : 'pipe',
    distro: str(raw.distro),
    alive: raw.alive !== false,
    cwd: str(raw.cwd),
    busy: raw.busy === true,
    runningRunId: typeof raw.runningRunId === 'string' ? raw.runningRunId : null,
    createdAt: num(raw.createdAt) ?? 0,
    cols: num(raw.cols) ?? 80,
    rows: num(raw.rows) ?? 24,
  };
}

function normJob(raw: Record<string, unknown>): TermJobInfo {
  const status = raw.status === 'running' || raw.status === 'done' || raw.status === 'failed' || raw.status === 'stopped' ? raw.status : 'stopped';
  return {
    jobId: str(raw.jobId),
    command: str(raw.command),
    cwd: str(raw.cwd),
    distro: str(raw.distro),
    status: status as TermJobStatus,
    exitCode: num(raw.exitCode),
    pid: num(raw.pid),
    startedAt: num(raw.startedAt) ?? 0,
    endedAt: num(raw.endedAt),
    logBytes: num(raw.logBytes) ?? 0,
  };
}

function normEntry(raw: Record<string, unknown>): TermFsEntry {
  return {
    name: str(raw.name),
    path: str(raw.path),
    dir: raw.dir === true,
    size: num(raw.size) ?? 0,
    mtime: num(raw.mtime) ?? 0,
  };
}

function normStatus(raw: Record<string, unknown>): TermStatus {
  const toolbox = (raw.toolbox ?? {}) as Record<string, unknown>;
  const distro = (raw.distro ?? {}) as Record<string, unknown>;
  const catalog = Array.isArray(distro.catalog) ? (distro.catalog as Record<string, unknown>[]) : [];
  return {
    abi: str(raw.abi),
    backend: raw.backend === 'toolbox' ? 'toolbox' : 'degraded',
    bootstrap: (str(raw.bootstrap) || 'needed') as TermBootstrap,
    bootstrapError: str(raw.bootstrapError),
    execFromData: typeof raw.execFromData === 'boolean' ? raw.execFromData : null,
    toolbox: {
      revision: str(toolbox.revision),
      prefix: str(toolbox.prefix),
      tmux: toolbox.tmux === true,
      proot: toolbox.proot === true,
    },
    home: str(raw.home),
    shell: str(raw.shell),
    maxSessions: num(raw.maxSessions) ?? 12,
    distro: {
      installed: Array.isArray(distro.installed) ? (distro.installed as string[]) : [],
      installing: (distro.installing && typeof distro.installing === 'object' ? (distro.installing as TermEnvProgress) : null),
      lastError: str(distro.lastError),
      catalog: catalog.map((d) => ({
        id: str(d.id),
        title: str(d.title),
        version: str(d.version),
        approx: str(d.approx),
        installed: d.installed === true,
      })),
    },
    sessions: Array.isArray(raw.sessions) ? (raw.sessions as Record<string, unknown>[]).map(normSession) : [],
    jobs: Array.isArray(raw.jobs) ? (raw.jobs as Record<string, unknown>[]).map(normJob) : [],
  };
}

/** 会话里的真实路径写成用户看得懂的形式：家目录下的一律写成 ~ */
export function displayPath(path: string, home: string): string {
  if (!path) return '';
  if (home && (path === home || path === home.replace(/\/$/, ''))) return '~';
  if (home && path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path;
}

export class TerminalService {
  private readonly bridge: NativeBridge;
  private readonly supported: () => boolean;
  private statusRevision = 0;
  private statusListeners = new Set<(st: TermStatus) => void>();
  private jobTimer?: ReturnType<typeof setTimeout>;

  latestStatus(): TermStatus | null { return this.cache?.status ?? null; }
  onStatus(fn: (st: TermStatus) => void): () => void {
    this.statusListeners.add(fn);
    if (this.cache) fn(this.cache.status);
    return () => this.statusListeners.delete(fn);
  }

  private cache: { at: number; status: TermStatus } | null = null;
  private booting: Promise<TermStatus> | null = null;
  /** 对话 id + 环境 → 这个对话的 AI 会话 */
  private readonly aiSessions = new Map<string, TermSessionInfo>();
  private readonly listeners = new Set<() => void>();
  /** 每有一次会话或任务变化就加一，面板用它判断要不要刷新列表 */
  version = 0;

  constructor(bridge: NativeBridge, supported: () => boolean) {
    this.bridge = bridge;
    this.supported = supported;
  }

  /** 这个安装包能不能用终端（完整版且原生壳报了 term.* 动作） */
  available(): boolean {
    return PHONE_FULL && this.supported();
  }

  /** 订阅变化；返回取消订阅的函数 */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  private call<T = Record<string, unknown>>(action: string, args?: Record<string, unknown>): Promise<T> {
    return this.bridge.native<T>(`term.${action}`, args);
  }

  /** 当前状态（带 3 秒缓存，面板轮询用）；force 为真时直接问原生侧 */
  async status(force = false): Promise<TermStatus> {
    const cached = this.cache;
    if (!force && cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.status;
    const revision = ++this.statusRevision;
    const raw = (await this.call('status')) as Record<string, unknown>;
    const status = normStatus(raw);
    if (revision !== this.statusRevision) return this.cache?.status ?? status;
    this.cache = { at: Date.now(), status };
    for (const listener of this.statusListeners) listener(status);
    // 作业自然结束没有界面操作，仅在有活动作业时对账。
    if (this.jobTimer) clearTimeout(this.jobTimer);
    if (status.jobs.some(j => j.status === 'running')) {
      this.jobTimer = setTimeout(() => { void this.status(true).catch(() => this.notify()); }, STATUS_TTL_MS);
    }
    return status;
  }

  /** 工具箱没解压就先解压，等它进入确定的态（就绪 / 明确没有）再返回 */
  async ensureReady(): Promise<TermStatus> {
    const st = await this.status();
    if (st.bootstrap !== 'needed' && st.bootstrap !== 'running') return st;
    if (!this.booting) {
      this.booting = (async () => {
        if (st.bootstrap === 'needed') await this.call('bootstrap');
        const deadline = Date.now() + BOOT_TIMEOUT_MS;
        for (;;) {
          const cur = await this.status(true);
          if (cur.bootstrap !== 'needed' && cur.bootstrap !== 'running') return cur;
          if (Date.now() > deadline) throw new Error('工具箱准备超时，请稍后再试');
          await sleep(300);
        }
      })().finally(() => {
        this.booting = null;
        this.notify();
      });
    }
    return this.booting;
  }

  async openSession(opts: { kind?: 'ai' | 'user'; mode?: 'pipe' | 'pty'; distro?: string; cwd?: string; cols?: number; rows?: number } = {}): Promise<TermSessionInfo> {
    const raw = (await this.call('session.open', {
      kind: opts.kind ?? 'user',
      mode: opts.mode,
      distro: opts.distro || undefined,
      cwd: opts.cwd || undefined,
      cols: opts.cols,
      rows: opts.rows,
    })) as Record<string, unknown>;
    this.statusRevision++;
    this.cache = null;
    this.notify();
    return normSession((raw.session ?? raw) as Record<string, unknown>);
  }

  async listSessions(): Promise<TermSessionInfo[]> {
    const raw = (await this.call('session.list')) as Record<string, unknown>;
    return Array.isArray(raw.sessions) ? (raw.sessions as Record<string, unknown>[]).map(normSession) : [];
  }

  async closeSession(sessionId: string): Promise<void> {
    for (const [key, s] of this.aiSessions) {
      if (s.sessionId === sessionId) this.aiSessions.delete(key);
    }
    await this.call('session.close', { sessionId });
    this.statusRevision++;
    this.cache = null;
    this.notify();
  }

  /** 读某个会话缓冲里 since 之后的输出（不区分属于哪次运行），面板显示用 */
  async readSession(sessionId: string, since: number, maxChars = 16_000): Promise<{ data: string; next: number; trimmed: boolean; session: TermSessionInfo }> {
    const raw = (await this.call('session.read', { sessionId, since, maxChars })) as Record<string, unknown>;
    return {
      data: str(raw.data),
      next: num(raw.next) ?? since,
      trimmed: raw.trimmed === true,
      session: normSession((raw.session ?? {}) as Record<string, unknown>),
    };
  }

  /** 往会话的标准输入写一整行（用户接管 AI 会话时用；有命令在跑会被拒绝） */
  async writeSession(sessionId: string, data: string): Promise<void> {
    await this.call('session.write', { sessionId, data });
  }

  /**
   * 取这个对话的 AI 会话，没有就开一个。会话可能自己退出（命令里敲了 exit），
   * 所以先到原生侧核对还活着没有。同一对话同一环境共用一个会话。
   */
  async aiSession(chatId: string, distro = ''): Promise<TermSessionInfo> {
    const key = `${chatId}\u0000${distro}`;
    const known = this.aiSessions.get(key);
    if (known) {
      const live = (await this.listSessions()).find((s) => s.sessionId === known.sessionId);
      if (live?.alive) {
        this.aiSessions.set(key, live);
        return live;
      }
      this.aiSessions.delete(key);
    }
    const opened = await this.openSession({ kind: 'ai', mode: 'pipe', distro: distro || undefined });
    this.aiSessions.set(key, opened);
    return opened;
  }

  /** 这个对话的 AI 会话还在不在（页面刷新后靠它认领原生侧留下的会话） */
  findAiSession(sessionId: string): TermSessionInfo | null {
    for (const s of this.aiSessions.values()) if (s.sessionId === sessionId) return s;
    return null;
  }

  /**
   * 在这个对话的 AI 会话里执行一条命令并等它结束。
   * 输出从这次运行的起点开始读（见原生侧 term.run.start 的 since），所以不会混进更早的输出。
   */
  async exec(chatId: string, command: string, o: TermExecOptions = {}): Promise<TermExecResult> {
    await this.ensureReady();
    const distro = o.distro ?? '';
    const session = await this.aiSession(chatId, distro);
    o.signal?.throwIfAborted();
    o.onSession?.(session);
    const timeoutMs = Math.max(0, Math.min(o.timeoutMs ?? 0, 900_000));
    const start = (await this.call('run.start', {
      sessionId: session.sessionId,
      command,
      timeoutMs: timeoutMs > 0 ? timeoutMs : undefined,
      stdin: o.stdin ?? undefined,
    })) as Record<string, unknown>;
    const runId = str(start.runId);
    const startedAt = Date.now();
    this.notify();
    let output = '';
    let chars = 0;
    let overflow = false;
    let next = num(start.since) ?? 0;
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
      void this.call('run.cancel', { sessionId: session.sessionId, runId }).catch(() => undefined);
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    if (o.signal?.aborted) onAbort();
    let last: TermRunChunk | null = null;
    try {
      for (;;) {
        const c = (await this.call('run.poll', {
          sessionId: session.sessionId,
          runId,
          since: next,
          waitMs: POLL_WAIT_MS,
          maxChars: 32_000,
        })) as unknown as TermRunChunk;
        const cursor = next;
        next = typeof c.next === 'number' ? c.next : next + (c.data?.length ?? 0);
        overflow ||= !!c.trimmed;
        if (c.data) {
          chars += c.data.length;
          output += c.data;
          if (output.length > KEEP_CHARS) {
            output = output.slice(0, BASH_RESULT_CHARS) + output.slice(-BASH_RESULT_CHARS);
            overflow = true;
          }
        }
        last = c;
        // done 只表示进程已退出，不能丢弃限长读取后仍在缓冲区的尾部。
        if (c.done && (c.endSeq === undefined || next >= c.endSeq)) break;
        if (c.done && cursor >= next) throw new Error('终端输出读取中断');
      }
    } finally {
      o.signal?.removeEventListener('abort', onAbort);
      this.notify();
    }
    const r = last as TermRunChunk | null;
    const timedOut = r?.timedOut === true;
    return {
      exitCode: r?.exitCode ?? null,
      durationMs: Date.now() - startedAt,
      timedOut,
      cancelled: r?.cancelled === true || aborted,
      sessionDead: r?.sessionDead === true,
      trimmed: r?.trimmed === true || overflow,
      chars,
      text: clipHeadTail(output, BASH_RESULT_CHARS),
    };
  }

  async cancel(sessionId: string, runId: string): Promise<void> {
    await this.call('run.cancel', { sessionId, runId });
  }

  async startJob(command: string, opts: { cwd?: string; distro?: string } = {}): Promise<TermJobInfo> {
    const raw = (await this.call('job.start', { command, cwd: opts.cwd || undefined, distro: opts.distro || undefined })) as Record<string, unknown>;
    this.statusRevision++;
    this.cache = null;
    this.notify();
    return normJob((raw.job ?? raw) as Record<string, unknown>);
  }

  async listJobs(): Promise<TermJobInfo[]> {
    const raw = (await this.call('job.list')) as Record<string, unknown>;
    return Array.isArray(raw.jobs) ? (raw.jobs as Record<string, unknown>[]).map(normJob) : [];
  }

  async jobOutput(jobId: string, since = 0, waitMs = 0, maxChars = 12_000): Promise<{ data: string; next: number; done: boolean; job: TermJobInfo }> {
    const raw = (await this.call('job.output', { jobId, since, waitMs: Math.max(0, Math.min(waitMs, POLL_WAIT_MS)), maxChars })) as Record<string, unknown>;
    const job = normJob(raw);
    return { data: str(raw.data), next: num(raw.next) ?? since, done: raw.done === true, job };
  }

  async stopJob(jobId: string): Promise<TermJobInfo> {
    const raw = (await this.call('job.stop', { jobId })) as Record<string, unknown>;
    this.statusRevision++;
    this.cache = null;
    this.notify();
    return normJob((raw.job ?? {}) as Record<string, unknown>);
  }

  /** 还有后台任务在跑时为真；保活协调器据此决定要不要维持前台服务 */
  async hasRunningJobs(): Promise<boolean> {
    const st = await this.status();
    return st.jobs.some((j) => j.status === 'running');
  }

  async ptyRead(sessionId: string, sinceRev = -1): Promise<TermPtyFrame> {
    const raw = (await this.call('pty.read', { sessionId, sinceRev })) as Record<string, unknown>;
    return {
      sessionId: str(raw.sessionId) || sessionId,
      rev: num(raw.rev) ?? 0,
      alive: raw.alive !== false,
      unchanged: raw.unchanged === true,
      text: str(raw.text),
      cursorX: num(raw.cursorX) ?? 0,
      cursorY: num(raw.cursorY) ?? 0,
      cols: num(raw.cols) ?? 80,
      rows: num(raw.rows) ?? 24,
      alternate: raw.alternate === true,
    };
  }

  ptyWrite(sessionId: string, data: string): Promise<Record<string, unknown>> {
    return this.call('pty.write', { sessionId, data });
  }

  ptyKey(sessionId: string, key: string): Promise<Record<string, unknown>> {
    return this.call('pty.key', { sessionId, key });
  }

  ptyResize(sessionId: string, cols: number, rows: number): Promise<Record<string, unknown>> {
    return this.call('pty.resize', { sessionId, cols, rows });
  }

  async fsList(path = '~'): Promise<{ path: string; entries: TermFsEntry[]; truncated: boolean }> {
    const raw = (await this.call('fs.list', { path })) as Record<string, unknown>;
    return {
      path: str(raw.path),
      entries: Array.isArray(raw.entries) ? (raw.entries as Record<string, unknown>[]).map(normEntry) : [],
      truncated: raw.truncated === true,
    };
  }

  async fsRead(path: string, offset = 0, maxBytes?: number): Promise<{ text: string | null; binary: boolean; size: number; next: number; truncated: boolean }> {
    const raw = (await this.call('fs.read', { path, offset, maxBytes })) as Record<string, unknown>;
    return {
      text: typeof raw.text === 'string' ? raw.text : null,
      binary: raw.binary === true,
      size: num(raw.size) ?? 0,
      next: num(raw.next) ?? offset,
      truncated: raw.truncated === true,
    };
  }

  async fsWrite(path: string, content: string, append = false): Promise<number> {
    const raw = (await this.call('fs.write', { path, content, append })) as Record<string, unknown>;
    return num(raw.bytes) ?? 0;
  }

  async fsStat(path: string): Promise<{ exists: boolean; dir: boolean; size: number; mtime: number }> {
    const raw = (await this.call('fs.stat', { path })) as Record<string, unknown>;
    return { exists: raw.exists === true, dir: raw.dir === true, size: num(raw.size) ?? 0, mtime: num(raw.mtime) ?? 0 };
  }

  /** 安装发行版（异步：这里只是触发，进度靠 envProgress 轮询） */
  async envInstall(distro: string): Promise<void> {
    await this.ensureReady();
    await this.call('env.install', { distro });
    this.statusRevision++;
    this.cache = null;
    this.notify();
  }

  async envProgress(): Promise<{ installing: TermEnvProgress | null; lastError: string; catalog: TermDistroInfo[] }> {
    const raw = (await this.call('env.progress')) as Record<string, unknown>;
    const catalog = Array.isArray(raw.catalog) ? (raw.catalog as Record<string, unknown>[]) : [];
    return {
      installing: raw.installing && typeof raw.installing === 'object' ? (raw.installing as TermEnvProgress) : null,
      lastError: str(raw.lastError),
      catalog: catalog.map((d) => ({
        id: str(d.id),
        title: str(d.title),
        version: str(d.version),
        approx: str(d.approx),
        installed: d.installed === true,
      })),
    };
  }

  async envRemove(distro: string): Promise<void> {
    await this.call('env.remove', { distro });
    this.statusRevision++;
    this.cache = null;
    this.notify();
  }

  /** 原生侧拒绝（参数不对、会话断开、环境没准备好）时为真，用来把这类错误原样告诉模型 */
  static isRefusal(e: unknown): e is BridgeError {
    return e instanceof BridgeError && ['unavailable', 'bad-request', 'failed', 'unsupported'].includes(e.code);
  }
}
