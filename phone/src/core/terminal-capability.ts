/**
 * AI 的 bash 工具（能力 id：terminal）。
 *
 * 三个工具都只对接 TerminalService，不直接碰原生动作：
 * - bash       在本对话的专属会话里执行命令（持久会话），或转成后台任务；
 * - bash_job   跟踪后台任务（看输出、等结束、终止）；
 * - bash_env   查看环境、安装/移除 Alpine、Ubuntu 发行版、切换默认运行环境。
 *
 * 审批走 capabilities.ts 的 makeApprovalPolicy：默认不弹，只对破坏性命令名单确认。
 */
import type { Capability } from './capabilities.ts';
import type { ToolCardData } from './types.ts';
import type { ToolDef, ToolOutput } from './loop.ts';
import type { Settings } from './settings.ts';
import {
  clipHeadTail,
  displayPath,
  TerminalService,
  type TermDistroInfo,
  type TermExecResult,
  type TermJobInfo,
  type TermSessionInfo,
  type TermStatus,
} from './terminal.ts';

type Args = Record<string, unknown>;

export interface TerminalCapDeps {
  terminal: TerminalService;
  settings: () => Settings;
  getCurrentChatId: () => string | null;
  updateSettings: (patch: Partial<Settings>, reason: string) => Promise<void> | void;
}

/** 工具结果里保留的输出上限（与 computer_exec 一致：头尾保留，中间省略） */
const JOB_OUTPUT_CHARS = 12_000;
const ENV_INSTALL_WAIT_MS = 10 * 60_000;

const brief = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function needRaw(args: Args, key: string, label: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) throw new Error(`缺少参数：${label}`);
  return v;
}
function optStr(args: Args, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}
function optNum(args: Args, key: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
function rethrow(e: unknown): never {
  throw e instanceof Error ? e : new Error(why(e));
}

/** 单引号包裹，供拼进 sh 命令行 */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * 解析这次调用在哪个环境里跑。返回空串表示工具箱（或降级后的系统 sh）。
 * 显式给了 env 就按 env；否则按设置里的默认环境，发行版没装时回落到工具箱。
 */
export function resolveDistro(explicit: unknown, settings: Settings, st: TermStatus): string {
  const catalog = st.distro.catalog;
  if (typeof explicit === 'string' && explicit.trim()) {
    const want = explicit.trim();
    if (want === 'toolbox' || want === 'sh') return '';
    const hit = catalog.find((d) => d.id === want);
    if (!hit) throw new Error(`不认识的运行环境「${want}」，可选：toolbox${catalog.map((d) => `、${d.id}`).join('')}`);
    if (!hit.installed) throw new Error(`发行版「${hit.title}」还没有安装，先调用 bash_env(action="install", distro="${hit.id}")`);
    return hit.id;
  }
  if (settings.terminal.defaultEnv === 'linux') {
    const hit = catalog.find((d) => d.id === (settings.terminal.defaultDistro || 'alpine'));
    if (hit?.installed) return hit.id;
    throw new Error('默认发行版没有安装，请先安装或切回工具箱');
  }
  return '';
}

/** 工作目录写成 sh 表达式：~ 开头的换成 "$HOME"（单引号里的 $HOME 不会展开，所以不能整个包起来） */
function workdirExpr(workdir: string): string {
  if (workdir === '~') return '"$HOME"';
  if (workdir.startsWith('~/')) return `"$HOME"${shQuote(workdir.slice(1))}`;
  return shQuote(workdir);
}

/** 一次性工作目录包进子 shell：命令结束时会话还留在原来的目录 */
function wrapWorkdir(workdir: string, command: string): string {
  const shown = workdir.replace(/[`"\\$]/g, '');
  return `( cd ${workdirExpr(workdir)} 2>/dev/null || { echo "bash: cd: 无法进入 ${shown}" >&2; exit 1; }\n${command}\n)`;
}

function terminalCard(session: TermSessionInfo, title: string): ToolCardData {
  return {
    kind: 'panel',
    title,
    data: { panelId: 'terminal', eager: true, height: 260, initialData: { sessionId: session.sessionId, follow: true } },
  };
}

function formatExecResult(r: TermExecResult, note: string): string {
  const state = r.sessionDead
    ? '，会话已退出（下次执行会重新开会话）'
    : r.timedOut
      ? '，超时已终止'
      : r.cancelled
        ? '，已取消'
        : '';
  const clip = r.chars > r.text.length ? `（输出共 ${r.chars} 字符，只保留头尾）` : '';
  return `退出码 ${r.exitCode ?? '无'}，耗时 ${(r.durationMs / 1000).toFixed(1)} 秒${state}${clip}${note}\n${r.text.trim() || '（没有输出）'}`;
}

function backendNote(st: TermStatus): string {
  return st.backend === 'degraded' ? '\n（注意：当前只有系统自带的 sh，内置 bash 工具箱不可用，只有 toybox 里的基础命令。）' : '';
}

function jobLine(j: TermJobInfo, home: string): string {
  const dur = j.endedAt && j.endedAt > j.startedAt ? `${Math.round((j.endedAt - j.startedAt) / 1000)} 秒` : `${Math.round((Date.now() - j.startedAt) / 1000)} 秒`;
  const exit = j.exitCode === null ? '' : `，退出码 ${j.exitCode}`;
  return `${j.jobId}  ${j.status}${exit}  ${dur}  目录 ${displayPath(j.cwd, home)}${j.distro ? `  [${j.distro}]` : ''}\n    $ ${brief(j.command.split('\n')[0] ?? '', 100)}`;
}

function distroLines(catalog: TermDistroInfo[]): string {
  return catalog.map((d) => `  · ${d.id}（${d.title} ${d.version}，下载约 ${d.approx}）${d.installed ? ' 已安装' : ' 未安装'}`).join('\n');
}

export function buildTerminalCapability(deps: TerminalCapDeps): Capability {
  const bash: ToolDef = {
    name: 'bash',
    timeoutMs: 0,
    label: '在手机上执行命令',
    description:
      '在本机的 bash 会话里执行 shell 命令并返回输出（持久会话：cd、环境变量、函数跨调用延续；超时自动终止）。' +
      '长服务/监听/编译这类跑不完的命令设 background=true 转成后台任务，再用 bash_job 跟踪。' +
      '随包可用：bash、coreutils、git、curl、jq、ripgrep、ssh 客户端、tmux；需要 python/node 等或 apt/apk 时先用 bash_env 安装发行版，再带 env 参数在发行版里执行。' +
      '命令失败时分析原因再改，不要原样重复。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 shell 命令，可以多行（heredoc 也行）' },
        timeoutMs: { type: 'number', description: '超时（毫秒，上限 900000）。不填按设置的默认值（默认不限时）' },
        background: { type: 'boolean', description: 'true 时不等它结束，转成后台任务并立即返回 jobId' },
        stdin: { type: 'string', description: '可选：喂给命令的标准输入' },
        workdir: { type: 'string', description: '可选：这次命令的工作目录（只在这次生效，不改变会话之后的目录）' },
        env: { type: 'string', description: '可选：运行环境。toolbox=随包工具箱（默认）；或已安装的发行版 id，如 alpine、ubuntu' },
      },
      required: ['command'],
    },
    capability: 'terminal',
    mutating: true,
    risk: 'safe-write',
    summary: (a) => `${a.background === true ? '[后台] ' : ''}${brief(String(a.command ?? '').trim().split('\n')[0] ?? '', 80)}`,
    run: async (a, runCtx): Promise<ToolOutput | string> => {
      try {
        const command = needRaw(a, 'command', '命令');
        const chatId = runCtx?.sessionId;
        if (!chatId) throw new Error('当前没有活动对话，定不了 bash 会话属于谁');
        const settings = deps.settings();
        const st = await deps.terminal.ensureReady();
        const distro = resolveDistro(a.env, settings, st);
        const workdir = optStr(a, 'workdir');
        const script = workdir ? wrapWorkdir(workdir, command) : command;
        const note = backendNote(st);
        if (a.background === true) {
          const job = await deps.terminal.startJob(script, { distro });
          return `已在后台启动任务 ${job.jobId}（${job.pid ? `PID ${job.pid}，` : ''}目录 ${displayPath(job.cwd, st.home)}）。用 bash_job(action="output" 或 "wait", jobId="${job.jobId}") 查看输出，action="stop" 终止。${note}`;
        }
        const reqTimeout = optNum(a, 'timeoutMs');
        const timeoutMs = reqTimeout !== undefined ? Math.min(900_000, Math.max(1000, reqTimeout)) : settings.terminal.execDefaultMs;
        const result = await deps.terminal.exec(chatId, script, {
          timeoutMs,
          stdin: typeof a.stdin === 'string' ? a.stdin : undefined,
          distro,
          signal: runCtx?.signal,
          onSession: (s) => runCtx?.setCard(terminalCard(s, brief(command.trim().split('\n')[0] ?? 'bash', 60))),
        });
        return { text: formatExecResult(result, note) };
      } catch (e) {
        rethrow(e);
      }
    },
  };

  const bashJob: ToolDef = {
    name: 'bash_job',
    label: '查看后台命令',
    description:
      '跟踪 bash(background=true) 起的后台任务：action="list" 列出全部；"output" 读某个任务的新输出（带 sinceOffset 增量读）；' +
      '"wait" 等它结束并返回结果；"stop" 终止它。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'output', 'wait', 'stop'], description: 'list=列出 / output=读输出 / wait=等结束 / stop=终止' },
        jobId: { type: 'string', description: '任务 id（list/output/wait/stop 需要）' },
        sinceOffset: { type: 'number', description: 'output：从日志的第几个字节开始读；不填从头读。上次结果末尾会告诉你下次该填多少' },
        waitMs: { type: 'number', description: 'wait：最多等多少毫秒（默认 30000，最长 240000）' },
      },
      required: ['action'],
    },
    capability: 'terminal',
    mutating: true,
    risk: 'safe-write',
    repeatable: true,
    summary: (a) => `后台任务 ${String(a.action ?? '')}${a.jobId ? ` ${String(a.jobId)}` : ''}`,
    run: async (a): Promise<string> => {
      try {
        const action = optStr(a, 'action') ?? 'list';
        const st = await deps.terminal.status();
        if (action === 'list') {
          const jobs = await deps.terminal.listJobs();
          if (!jobs.length) return '当前没有后台任务。';
          return `后台任务（最近 ${jobs.length} 个，新在前）：\n${jobs.map((j) => jobLine(j, st.home)).join('\n')}`;
        }
        const jobId = optStr(a, 'jobId');
        if (!jobId) throw new Error('这个 action 需要 jobId');
        if (action === 'stop') {
          const job = await deps.terminal.stopJob(jobId);
          return `任务 ${job.jobId} 已终止（${job.status}）。`;
        }
        if (action === 'output') {
          const since = Math.max(0, optNum(a, 'sinceOffset') ?? 0);
          // 按字节数封顶读（UTF-8 里字符数不会多于字节数），一轮读到的就是全部，不需要再截中间
          const r = await deps.terminal.jobOutput(jobId, since, Math.min(optNum(a, 'waitMs') ?? 0, 20_000), JOB_OUTPUT_CHARS);
          const more = r.next < r.job.logBytes;
          const tail = more ? `\n（还有更多输出没读完，从 sinceOffset=${r.next} 接着读）` : `\n（下次从 sinceOffset=${r.next} 接着读）`;
          return `${jobLine(r.job, st.home)}\n${r.data || '（还没有新输出）'}${tail}`;
        }
        if (action === 'wait') {
          const waitMs = Math.min(240_000, Math.max(1000, optNum(a, 'waitMs') ?? 30_000));
          const deadline = Date.now() + waitMs;
          let since = Math.max(0, optNum(a, 'sinceOffset') ?? 0);
          let data = '';
          let job: TermJobInfo | null = null;
          for (;;) {
            const left = deadline - Date.now();
            const r = await deps.terminal.jobOutput(jobId, since, Math.max(0, Math.min(left, 20_000)), 24_000);
            since = r.next;
            data += r.data;
            job = r.job;
            if (r.done || Date.now() >= deadline) break;
          }
          if (!job) throw new Error('读不到任务状态');
          const ended = job.status !== 'running';
          return `${ended ? `任务 ${job.jobId} 已结束：` : `任务 ${job.jobId} 还在跑（等了 ${Math.round(waitMs / 1000)} 秒），目前输出：`}\n${jobLine(job, st.home)}\n${data.trim() ? clipHeadTail(data, JOB_OUTPUT_CHARS) : '（还没有输出）'}\n（下次从 sinceOffset=${since} 接着读）`;
        }
        throw new Error('action 必须是 list、output、wait 或 stop');
      } catch (e) {
        rethrow(e);
      }
    },
  };

  const bashEnv: ToolDef = {
    name: 'bash_env',
    label: '管理 Linux 环境',
    description:
      '查看或管理本机的命令行环境：action="status" 看当前后端与已安装的发行版；"install" 下载并安装 alpine 或 ubuntu（proot 里跑，带 apk/apt 全量软件源，需联网，几十秒到几分钟）；' +
      '"remove" 删除某个发行版；"use" 切换 bash 工具默认在哪个环境里执行（toolbox 或某个发行版）。安装完成后，bash 带 env="<发行版>" 即可在里面执行。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'install', 'remove', 'use'], description: 'status=查看 / install=安装 / remove=删除 / use=设为默认环境' },
        distro: { type: 'string', description: '发行版 id：alpine 或 ubuntu（install/remove 需要；use 可填 toolbox 回到工具箱）' },
      },
      required: ['action'],
    },
    capability: 'terminal',
    mutating: true,
    risk: 'safe-write',
    summary: (a) => `Linux 环境 ${String(a.action ?? '')}${a.distro ? ` ${String(a.distro)}` : ''}`,
    run: async (a): Promise<string> => {
      try {
        const action = optStr(a, 'action') ?? 'status';
        const st = await deps.terminal.ensureReady();
        if (action === 'status') {
          const backend =
            st.backend === 'degraded'
              ? `只有系统自带的 sh（内置工具箱不可用${st.bootstrapError ? `：${st.bootstrapError}` : ''}），不能安装发行版`
              : `内置工具箱就绪（${st.toolbox.tmux ? 'bash、coreutils、git、curl、jq、ripgrep、ssh、tmux、proot' : 'bash、coreutils、git、curl、jq、ripgrep、ssh'}）`;
          const installing = st.distro.installing ? `\n正在安装 ${st.distro.installing.distro}：${st.distro.installing.message}` : '';
          return [
            `当前环境：${backend}`,
            `家目录：~（手机上 ${displayPath(st.home, st.home)}）`,
            `bash 工具默认环境：${deps.settings().terminal.defaultEnv === 'linux' ? deps.settings().terminal.defaultDistro : 'toolbox'}`,
            '可安装的发行版：',
            distroLines(st.distro.catalog),
            installing,
          ]
            .filter(Boolean)
            .join('\n');
        }
        const distro = optStr(a, 'distro');
        if (action === 'install') {
          if (!distro) throw new Error('install 需要指定 distro');
          const hit = st.distro.catalog.find((d) => d.id === distro);
          if (!hit) throw new Error(`不认识的发行版：${distro}。可选：\n${distroLines(st.distro.catalog)}`);
          if (hit.installed) return `${hit.title} 已经安装了，直接给 bash 带 env="${hit.id}" 就能在里面执行。`;
          await deps.terminal.envInstall(distro);
          // 安装在原生侧异步进行：这里守到它进入确定的态（就绪或出错）为止
          const deadline = Date.now() + ENV_INSTALL_WAIT_MS;
          let last = '';
          for (;;) {
            const p = await deps.terminal.envProgress();
            const cur = p.installing;
            if (cur?.stage === 'error') throw new Error(`${hit.title} 安装失败：${p.lastError || cur.message}`);
            if (cur?.stage === 'ready') {
              return `${hit.title} ${hit.version} 安装完成。现在可以给 bash 带 env="${hit.id}" 在里面执行（例如先更新索引：apk update / apt-get update），手机家目录挂在发行版的 /mnt/polaris。`;
            }
            if (!cur) {
              if (p.lastError) throw new Error(`${hit.title} 安装失败：${p.lastError}`);
              // 原生进程重启过的话进度会丢：以目录里的安装标记为准
              const after = await deps.terminal.status(true);
              if (after.distro.catalog.find((d) => d.id === distro)?.installed) {
                return `${hit.title} ${hit.version} 已经安装好了，可以直接给 bash 带 env="${hit.id}" 在里面执行。`;
              }
              throw new Error(`${hit.title} 的安装没有在进行，也没有装上，请稍后重试`);
            }
            last = cur.message;
            if (Date.now() > deadline) return `${hit.title} 还在安装（${last}），时间比较久。稍后用 action="status" 查看是否完成。`;
            await new Promise((r) => setTimeout(r, 2000));
          }
        }
        if (action === 'remove') {
          if (!distro) throw new Error('remove 需要指定 distro');
          if (!st.distro.catalog.some((d) => d.id === distro)) throw new Error(`不认识的发行版：${distro}`);
          await deps.terminal.envRemove(distro);
          return `已删除发行版 ${distro}。`;
        }
        if (action === 'use') {
          const want = distro || 'toolbox';
          const cur = deps.settings().terminal;
          if (want === 'toolbox') {
            await deps.updateSettings({ terminal: { ...cur, defaultEnv: 'toolbox' } }, 'bash_env use toolbox');
            return 'bash 工具的默认环境已切回内置工具箱。';
          }
          const hit = st.distro.catalog.find((d) => d.id === want);
          if (!hit) throw new Error(`不认识的发行版：${want}`);
          if (!hit.installed) throw new Error(`${hit.title} 还没有安装，先 install`);
          await deps.updateSettings({ terminal: { ...cur, defaultEnv: 'linux', defaultDistro: want } }, `bash_env use ${want}`);
          return `bash 工具的默认环境已切到 ${hit.title}（不带 env 参数的命令都会在里面执行）。`;
        }
        throw new Error('action 必须是 status、install、remove 或 use');
      } catch (e) {
        rethrow(e);
      }
    },
  };

  return {
    id: 'terminal',
    title: '本机终端',
    desc: '在本机的 bash 环境里执行命令：持久会话、后台任务，可安装 Alpine / Ubuntu 发行版',
    tools: [bash, bashJob, bashEnv],
    status: async () => {
      try {
        const st = await deps.terminal.status(true);
        if (st.backend === 'degraded') {
          return { available: true, detail: environmentLabel(st) };
        }
        const installed = st.distro.catalog.filter((d) => d.installed).map((d) => d.title);
        return { available: true, detail: installed.length ? `内置工具箱就绪 · 已装 ${installed.join('、')}` : '内置工具箱就绪' };
      } catch (e) {
        return { available: false, detail: '不可用', reason: why(e) };
      }
    },
  };
}

/** 系统提示词里的一行：告诉模型当前有什么命令行环境（只在能力可用时出现） */
export function environmentLabel(st: TermStatus): string {
  if (st.bootstrap === 'needed') return '工具箱未准备，首次使用时解压';
  if (st.bootstrap === 'running') return '工具箱准备中';
  if (st.bootstrap === 'failed') return '准备失败，仅系统 sh';
  if (st.bootstrap === 'missing') return '缺少当前架构工具箱，仅系统 sh';
  return st.backend === 'degraded' ? '执行受限，仅系统 sh' : '内置工具箱就绪';
}

export function terminalPromptLine(st: TermStatus, settings: Settings): string {
  if (st.backend === 'degraded') {
    return `- 手机终端：${environmentLabel(st)}`;
  }
  const installed = st.distro.catalog.filter((d) => d.installed);
  const def = settings.terminal.defaultEnv === 'linux' ? (settings.terminal.defaultDistro || 'alpine') : '';
  const defText = def && installed.some((d) => d.id === def) ? `，默认在 ${def} 里执行` : '';
  const envText = installed.length
    ? `已装发行版：${installed.map((d) => `${d.title}（env="${d.id}"）`).join('、')}`
    : '需要 python/node 或 apt/apk 时先用 bash_env 安装发行版';
  return (
    `- 手机终端：bash 工具在本机执行命令（持久会话，cd 与变量跨调用延续；工作目录从家目录 ~ 开始）${defText}。` +
    `随包有 bash、coreutils、git、curl、jq、ripgrep、ssh 客户端、tmux；${envText}。` +
    '跑不完的命令用 background=true 转后台任务再用 bash_job 跟踪；先看清目录再删改，改完用命令验证结果。'
  );
}

/** cap_help({cap:'terminal'}) 时才加载的详细指南（不占常驻系统提示词） */
export const TERMINAL_SKILL = [
  '【本机 bash 环境 Skill】',
  '- bash 在本对话的专属持久会话里执行：cd、export、函数定义跨调用延续。先 pwd / ls 确认位置再操作；失败时分析原因再改，不要原样重复。',
  '- 需要输入的命令不会挂住（标准输入默认是空的）：要喂数据用 stdin 参数；交互式程序（vim、top）不要经 bash 跑，提示用户在「终端」面板里操作。',
  '- 预计较久的命令（编译、下载、训练）设 timeoutMs，或 background=true 转后台任务再用 bash_job(output / wait / stop) 跟踪；后台任务把应用切到后台时可能被系统回收，尽量让应用留在前台。',
  '- 环境以应用自己的 uid 运行：读写家目录 ~ 没有限制；共享存储（/sdcard）只能读到媒体类公开目录；看不到其他应用的数据。',
  '- 随包工具箱只有命令行工具，没有语言运行时。需要 python、node、gcc 等时：bash_env(action="install", distro="alpine"|"ubuntu") → bash 带 env 参数在里面执行 → apk add / apt-get install 装软件。手机家目录挂在发行版的 /mnt/polaris。',
  '- 用户要看你正在做什么时，bash 的工具卡会在对话里原位显示终端面板的实时输出，不需要额外操作。',
].join('\n');
