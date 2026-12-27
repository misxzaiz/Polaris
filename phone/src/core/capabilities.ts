/**
 * 能力注册表：App 能做什么，全在这里声明。
 *
 * 每一项「能力」= 一组给模型用的工具 + 一个可用性探测。
 * 手机能力与「电脑」并列登记——电脑没有任何特殊地位，连不上就只是这一项不可用。
 */
import { BridgeError, type NativeBridge } from './bridge.ts';
import { EXEC_DEFAULT_TIMEOUT, type ComputerClient, type ComputerInfo, type GuiActionItem } from './computer.ts';
import type { ToolDef, ToolOutput } from './loop.ts';
import { isSensitivePhoneAutomate } from './phone-control.ts';
import type { Settings } from './settings.ts';
import { isDestructiveCommand } from './terminal-guard.ts';
import { readTempFile, saveTempFile, type TempKv } from './temp-files.ts';
import { clipText, extractTitle, htmlToText } from './htmltext.ts';
import {
  fetchHotRadar,
  formatBatchFetchForTool,
  formatHotRadarForTool,
  formatSearchResultsForTool,
  runWebSearch,
  webFetchBatch,
  type HotRadarCategory,
} from './web-search.ts';

export interface CapStatus {
  available: boolean;
  detail: string;
  /** 不可用时的原因，写成用户能照着排查的一句话 */
  reason?: string;
  info?: ComputerInfo;
}

export interface Capability {
  id: string;
  title: string;
  desc: string;
  tools: ToolDef[];
  status: () => Promise<CapStatus>;
}

export interface CapDeps {
  bridge: NativeBridge;
  settings: () => Settings;
  computer: ComputerClient;
  /** 可选临时文件存储（用于 computer_transfer 在手机 temp: 与电脑间互通文件） */
  tempKv?: TempKv;
}

/** 内置能力的 id 清单：UI（插件页区分内置/插件）、图标表等统一从这里拿，别处不再硬编码 */
export const BUILTIN_CAP_IDS: ReadonlySet<string> = new Set([
  'clipboard',
  'notify',
  'device',
  'location',
  'voice',
  'web',
  'time',
  'computer',
  'html_preview',
  'map',
  'gallery',
  'interactive',
  'ledger',
  'translate',
  'suggestions',
  'study',
  'phone_control',
  'recorder',
  'browser',
  'vision',
  'temp_files',
  'media',
  'pet',
  'chatroom',
  'self_ops',
  'terminal',
]);

type Args = Record<string, unknown>;
const ok = (detail = ''): CapStatus => ({ available: true, detail });
const no = (detail: string): CapStatus => ({ available: false, detail });

function needStr(args: Args, key: string, label: string): string {
  const v = args[key];
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new Error(`缺少参数：${label}`);
  return s;
}
/** 保留原始空白/缩进/换行并允许空字符串（用于文件内容写入、精准替换等） */
function needRawStr(args: Args, key: string, label: string): string {
  const v = args[key];
  if (typeof v !== 'string') throw new Error(`缺少参数：${label}`);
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
function why(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
/** 把异常转成抛出的 Error（声明为 never，便于在 catch 分支里收窄类型） */
function fail(e: unknown): never {
  throw new Error(why(e));
}
const brief = (s: string, n = 48): string => (s.length > n ? `${s.slice(0, n)}…` : s);

const WEB_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

export function buildCapabilities(deps: CapDeps): Capability[] {
  const { bridge } = deps;

  const clipboard: Capability = {
    id: 'clipboard',
    title: '剪贴板',
    desc: '读取或改写手机剪贴板里的文字',
    tools: [
      {
        name: 'clipboard_read',
        label: '读取剪贴板',
        description: '读取手机剪贴板里当前的文字内容。',
        parameters: { type: 'object', properties: {} },
        capability: 'clipboard',
        risk: 'read',
        run: async () => {
          const r = await bridge.native<{ text?: string }>('clipboard.read');
          const t = (r?.text ?? '').trim();
          const maxChars = deps.settings().timeouts?.clipboardMaxChars ?? 4000;
          return t ? `剪贴板内容：\n${clipText(t, maxChars)}` : '剪贴板是空的，或者里面没有文字。';
        },
      },
      {
        name: 'clipboard_write',
        label: '写入剪贴板',
        description: '把一段文字写入手机剪贴板（会覆盖原有内容）。',
        parameters: { type: 'object', properties: { text: { type: 'string', description: '要写入的文字' } }, required: ['text'] },
        capability: 'clipboard',
        mutating: true,
        risk: 'safe-write',
        summary: (a) => brief(String(a.text ?? '')),
        run: async (a) => {
          const text = needStr(a, 'text', '要写入的文字');
          await bridge.native('clipboard.write', { text });
          return `已写入剪贴板（${text.length} 字）。`;
        },
      },
    ],
    status: async () =>
      bridge.kind === 'shell' || (typeof navigator !== 'undefined' && !!navigator.clipboard) ? ok() : no('当前环境不支持'),
  };

  const notify: Capability = {
    id: 'notify',
    title: '通知',
    desc: '在手机上弹出一条通知',
    tools: [
      {
        name: 'notify',
        label: '发通知',
        description: '在手机通知栏发一条通知。适合在较长任务完成、需要提醒用户时使用。',
        parameters: {
          type: 'object',
          properties: { title: { type: 'string', description: '通知标题，简短' }, text: { type: 'string', description: '通知正文' } },
          required: ['text'],
        },
        capability: 'notify',
        mutating: true,
        risk: 'safe-write',
        summary: (a) => brief(String(a.text ?? '')),
        run: async (a) => {
          const payload = { title: optStr(a, 'title') || 'Polaris', text: needStr(a, 'text', '通知内容') };
          try {
            await bridge.native('notify', payload);
          } catch (e) {
            if (e instanceof BridgeError && e.code === 'permission') {
              const p = await bridge.native<{ granted?: boolean }>('permission.request', { permission: 'notifications' });
              if (!p?.granted) throw new Error('用户没有授予通知权限');
              await bridge.native('notify', payload);
            } else throw e;
          }
          return '通知已发出。';
        },
      },
    ],
    status: async () => (bridge.kind === 'shell' || typeof Notification !== 'undefined' ? ok() : no('当前环境不支持')),
  };

  const device: Capability = {
    id: 'device',
    title: '设备',
    desc: '查看设备信息、震动、打开链接',
    tools: [
      {
        name: 'device_info',
        label: '设备信息',
        description: '查看这台手机的品牌、型号、系统版本。',
        parameters: { type: 'object', properties: {} },
        capability: 'device',
        risk: 'read',
        run: async () => {
          const d = await bridge.device();
          return `平台：${d.platform}${d.brand ? `；品牌：${d.brand}` : ''}${d.model ? `；型号：${d.model}` : ''}${d.os ? `；系统：${d.os}` : ''}${d.app ? `；App 版本：${d.app}` : ''}`;
        },
      },
      {
        name: 'vibrate',
        label: '震动',
        description: '让手机震动一下（毫秒，最长 2000）。',
        parameters: { type: 'object', properties: { ms: { type: 'number', description: '震动时长（毫秒）' } } },
        capability: 'device',
        mutating: true,
        risk: 'safe-write',
        run: async (a) => {
          await bridge.native('vibrate', { ms: Math.min(2000, Math.max(50, Number(a.ms) || 200)) });
          return '已震动。';
        },
      },
      {
        name: 'open_url',
        label: '打开链接',
        description: '用系统浏览器或对应应用打开一个链接（http/https/mailto/tel）。',
        parameters: { type: 'object', properties: { url: { type: 'string', description: '要打开的链接' } }, required: ['url'] },
        capability: 'device',
        mutating: true,
        risk: 'safe-write',
        summary: (a) => brief(String(a.url ?? '')),
        run: async (a) => {
          const url = needStr(a, 'url', '链接');
          if (!/^(https?|mailto|tel):/i.test(url)) throw new Error('只支持 http、https、mailto、tel 链接');
          await bridge.native('open.url', { url });
          return '已打开链接。';
        },
      },
    ],
    status: async () => ok(),
  };

  const location: Capability = {
    id: 'location',
    title: '定位',
    desc: '获取手机当前位置',
    tools: [
      {
        name: 'location_get',
        label: '获取位置',
        description: '获取手机当前的经纬度坐标。首次使用会请求定位权限。',
        parameters: { type: 'object', properties: {} },
        capability: 'location',
        risk: 'read',
        timeoutMs: 30_000,
        run: async () => {
          let p: { latitude: number; longitude: number; accuracy?: number; stale?: boolean };
          try {
            p = await bridge.native<typeof p>('location.get');
          } catch (e) {
            if (e instanceof BridgeError && e.code === 'permission' && bridge.kind === 'shell') {
              const r = await bridge.native<{ granted?: boolean }>('permission.request', { permission: 'location' });
              if (!r?.granted) throw new Error('用户没有授予定位权限');
              p = await bridge.native<typeof p>('location.get');
            } else throw e;
          }
          if (typeof p?.latitude !== 'number' || typeof p?.longitude !== 'number') throw new Error('没拿到有效的位置');
          return `当前位置：纬度 ${p.latitude}，经度 ${p.longitude}（精度约 ${Math.round(p.accuracy ?? 0)} 米）。坐标是 WGS-84。${p.stale ? '这是之前缓存的位置，不是刚测的，可能不够新。' : ''}`;
        },
      },
    ],
    status: async () => ok(),
  };

  const voice: Capability = {
    id: 'voice',
    title: '语音',
    desc: '把回答朗读出来',
    tools: [
      {
        name: 'speak',
        label: '朗读',
        description: '用手机把一段文字朗读出来。只在用户明确要求朗读时使用。',
        parameters: { type: 'object', properties: { text: { type: 'string', description: '要朗读的文字' } }, required: ['text'] },
        capability: 'voice',
        mutating: true,
        risk: 'safe-write',
        summary: (a) => brief(String(a.text ?? '')),
        run: async (a) => {
          await bridge.native('speak', { text: needStr(a, 'text', '要朗读的文字') });
          return '已开始朗读。';
        },
      },
    ],
    status: async () =>
      bridge.kind === 'shell' || (typeof window !== 'undefined' && 'speechSynthesis' in window) ? ok() : no('当前环境不支持'),
  };

  const web: Capability = {
    id: 'web',
    title: '网页与联网搜索',
    desc: '联网搜索最新资讯与读取网页正文',
    tools: [
      {
        name: 'web_search',
        label: '联网搜索',
        description: '按关键词联网搜索网上最新信息，返回标题、链接与摘要。查最新政策、新闻、玩法或实时资料时优先使用。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词（尽量包含年份或地区等限定词）' },
            maxResults: { type: 'number', description: '返回条数（1~12，默认按设置）' },
          },
          required: ['query'],
        },
        capability: 'web',
        risk: 'read',
        timeoutMs: 30_000,
        summary: (a) => brief(String(a.query ?? ''), 48),
        run: async (a, ctx) => {
          const query = needStr(a, 'query', '搜索关键词');
          const s = deps.settings();
          const maxResults = typeof a.maxResults === 'number' && Number.isFinite(a.maxResults) ? a.maxResults : undefined;
          const items = await runWebSearch(
            (req) => bridge.relay(req),
            s.webSearch,
            query,
            {
              maxResults,
              timeoutMs: s.timeouts?.webFetchMs ?? 25_000,
              trustedLocalHosts: s.trustedLocalHosts,
              signal: ctx?.signal,
            },
          );
          return formatSearchResultsForTool(query, items, s.webSearch.provider);
        },
      },
      {
        name: 'hot_radar',
        label: '全网热榜雷达',
        description:
          '一键并发扫描 10 路全网实时榜单（中国政府网最新政策、百度热搜、今日头条热榜、澎湃热榜、B站热门、知乎日报、豆瓣热映、少数派、IT之家、新浪7x24财经）。想知道今天网上有什么大事、新政策、好玩热梗或财经科技动态时首选。',
        parameters: {
          type: 'object',
          properties: {
            category: {
              type: 'string',
              enum: ['all', 'policy', 'hot', 'fun', 'tech', 'finance'],
              description: '榜单分类：all全部 / policy政策 / hot实时热榜 / fun好玩吃瓜 / tech科技数码 / finance财经',
            },
            maxTotal: { type: 'number', description: '返回总条数（默认 16，最多 30）' },
          },
        },
        capability: 'web',
        risk: 'read',
        timeoutMs: 25_000,
        summary: (a) => `扫全网雷达(${String(a.category ?? 'all')})`,
        run: async (a, ctx) => {
          const catRaw = optStr(a, 'category') || 'all';
          const validCats: HotRadarCategory[] = ['all', 'policy', 'hot', 'fun', 'tech', 'finance'];
          const category: HotRadarCategory = validCats.includes(catRaw as HotRadarCategory) ? (catRaw as HotRadarCategory) : 'all';
          const maxTotal = typeof a.maxTotal === 'number' && Number.isFinite(a.maxTotal) ? a.maxTotal : 16;
          const res = await fetchHotRadar((req) => bridge.relay(req), {
            category,
            maxTotal,
            signal: ctx?.signal,
          });
          return formatHotRadarForTool(category, res);
        },
      },
      {
        name: 'web_fetch_batch',
        label: '并发精读多页',
        description: '一次性并发抓取并提取最多 4 个网页正文，比逐个调用 web_fetch 快 3~4 倍，适合交叉核实多篇新闻或政策原文。',
        parameters: {
          type: 'object',
          properties: {
            urls: {
              type: 'array',
              items: { type: 'string' },
              description: '要并发读取的 http/https 网址列表（最多 4 个）',
            },
            maxCharsPerPage: { type: 'number', description: '单页最大提取字数（默认 3200）' },
          },
          required: ['urls'],
        },
        capability: 'web',
        risk: 'read',
        timeoutMs: 40_000,
        summary: (a) => `并发读 ${Array.isArray(a.urls) ? a.urls.length : 0} 个网页`,
        run: async (a, ctx) => {
          const urls = Array.isArray(a.urls) ? a.urls.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
          if (!urls.length) throw new Error('请提供至少 1 个网址');
          const s = deps.settings();
          const maxCharsPerPage = typeof a.maxCharsPerPage === 'number' ? a.maxCharsPerPage : 3_200;
          const entries = await webFetchBatch((req) => bridge.relay(req), urls, {
            maxCharsPerPage,
            timeoutMs: s.timeouts?.webFetchMs ?? 25_000,
            trustedLocalHosts: s.trustedLocalHosts,
            signal: ctx?.signal,
          });
          return formatBatchFetchForTool(entries);
        },
      },
      {
        name: 'web_fetch',
        label: '读取网页',
        description: '抓取一个网页或接口并返回正文文本。需要网上的资料时使用。',
        parameters: { type: 'object', properties: { url: { type: 'string', description: '完整的 http/https 网址' } }, required: ['url'] },
        capability: 'web',
        risk: 'read',
        timeoutMs: 40_000,
        summary: (a) => brief(String(a.url ?? ''), 60),
        run: async (a) => {
          const url = needStr(a, 'url', '网址');
          if (!/^https?:\/\//i.test(url)) throw new Error('只支持 http/https 网址');
          const to = deps.settings().timeouts;
          const fetchTimeoutMs = to?.webFetchMs ?? 30_000;
          const maxChars = to?.webFetchMaxChars ?? 12_000;
          let res: Response;
          try {
            res = await bridge.relay({
              url,
              method: 'GET',
              headers: { Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.8', 'User-Agent': WEB_UA },
              timeoutMs: fetchTimeoutMs,
            });
          } catch (e) {
            throw new Error(`打不开这个网页：${why(e)}`);
          }
          if (!res.ok) throw new Error(`网页返回了 ${res.status}`);
          const text = await readAll(res, 1_500_000);
          const ctype = (res.headers.get('content-type') || '').toLowerCase();
          if (ctype.includes('html')) {
            const title = extractTitle(text);
            return `《${title || url}》\n${htmlToText(text, maxChars)}`;
          }
          return clipText(text.trim(), maxChars);
        },
      },
    ],
    status: async () => ok(),
  };

  const time: Capability = {
    id: 'time',
    title: '时间',
    desc: '查看当前日期时间',
    tools: [
      {
        name: 'time_now',
        label: '当前时间',
        description: '查看此刻的日期、时间与时区。',
        parameters: { type: 'object', properties: {} },
        capability: 'time',
        risk: 'read',
        run: async () => `${new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full', timeStyle: 'medium' }).format(new Date())}（${timezoneLabel(new Date())}）`,
      },
    ],
    status: async () => ok(),
  };

  const computer = buildComputer(deps);

  return [clipboard, notify, device, location, voice, web, time, computer];
}

/** 判定某个 computer_* 工具是否被已连接伴生服务的能力开关所支持（兼容 v0.1 与 v0.2 伴侣） */
export function isComputerToolSupported(toolName: string, caps: ComputerInfo['caps'] | undefined, vision: boolean): boolean {
  if (!toolName.startsWith('computer_')) return true;
  if (!caps) return vision || toolName !== 'computer_screenshot';
  switch (toolName) {
    case 'computer_exec':
      return caps.exec !== false;
    case 'computer_list':
    case 'computer_read':
    case 'computer_transfer':
      return caps.read !== false;
    case 'computer_write':
      return caps.write !== false;
    case 'computer_edit':
      return caps.edit === true;
    case 'computer_search':
    case 'computer_fs_ops':
      return caps.search === true;
    case 'computer_git':
      return caps.git === true;
    case 'computer_job':
      return caps.jobs === true;
    case 'computer_screenshot':
      return caps.screenshot === true && vision;
    case 'computer_gui':
      return caps.gui === true;
    default:
      return true;
  }
}

/** 提取命令行首词前缀（如 "npm test" / "git status" / "pytest"），用于会话级命令前缀白名单审批 */
export function extractCommandPrefix(cmd: string): string {
  const s = String(cmd || '').trim();
  if (!s) return '';
  // 去掉开头的环境变量赋值（如 FOO=1 bar）
  const cleaned = s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, '').trim();
  // 遇到管道/重定向/逻辑符截断，只取第一段主命令
  const firstSeg = cleaned.split(/[|&;<>]/)[0]?.trim() ?? '';
  const parts = firstSeg.split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  const head = parts[0].replace(/^["']|["']$/g, '');
  const subCmdTools = new Set(['git', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'node', 'python', 'python3', 'cargo', 'go', 'docker', 'kubectl', 'pm2']);
  if (parts.length >= 2 && subCmdTools.has(head.toLowerCase()) && !parts[1].startsWith('-')) {
    return `${head} ${parts[1]}`;
  }
  return head;
}

function isComputerReadOnlyCall(tool: ToolDef, args: Args): boolean {
  if (tool.name === 'computer_fs_ops' && String(args.action ?? '') === 'stat') return true;
  if (tool.name === 'computer_job' && ['list', 'output', 'wait'].includes(String(args.action ?? ''))) return true;
  if (tool.name === 'computer_transfer' && String(args.action ?? '') === 'pull') return true;
  if (tool.name === 'computer_gui' && String(args.action ?? '') === 'windows') return true;
  return false;
}

function buildComputer(deps: CapDeps): Capability {
  const c = deps.computer;
  const kindText = (k: string): string => (k === 'dir' ? '目录' : k === 'file' ? '文件' : '其它');
  const resolvePath = (raw: string): { path: string; note: string } => {
    const ws = deps.settings().computer.workspaces;
    const colon = raw.indexOf(':');
    const alias = colon > 0 && !/^[A-Za-z]:[\\/]/.test(raw) ? raw.slice(0, colon) : raw;
    if (ws[alias]) {
      const rest = colon > 0 ? raw.slice(colon + 1) : '';
      return { path: joinWs(ws[alias], rest), note: `（工作区「${alias}」）` };
    }
    return { path: raw, note: '' };
  };
  const joinWs = (root: string, rest: string): string => {
    if (!rest) return root;
    const r = root.replace(/[\\/]+$/, '');
    const tail = rest.replace(/^[\\/]+/, '').replace(/[\\/]+/g, r.includes('\\') ? '\\' : '/');
    return `${r}${r.includes('\\') ? '\\' : '/'}${tail}`;
  };
  const execCwd = (raw?: string): string | undefined => {
    if (raw) return resolvePath(raw).path;
    const s = deps.settings().computer;
    return s.defaultWorkspace && s.workspaces[s.defaultWorkspace] ? s.workspaces[s.defaultWorkspace] : undefined;
  };
  const pathDesc = '路径；可用工作区别名（形如 工作区名:相对路径），也可给绝对路径';
  return {
    id: 'computer',
    title: '电脑',
    desc: '在电脑上执行命令、代码检索/精准编辑、Git、后台任务、文件互通与桌面操控',
    tools: [
      {
        name: 'computer_exec',
        label: '电脑上执行命令',
        description:
          '在用户的电脑上执行命令行并返回输出（头尾保留，超时自动杀进程树）。运行长服务/watch 脚本请设 background=true 转为后台任务再用 computer_job 跟踪；失败时分析原因，不要原样重复。',
        parameters: {
          type: 'object',
          properties: {
            cmd: { type: 'string', description: '要执行的命令' },
            cwd: { type: 'string', description: '工作目录，可选；填工作区别名或绝对路径，不填用默认工作区' },
            shell: { type: 'string', description: '使用的 shell（如 bash、powershell、cmd），不填用电脑端默认' },
            timeoutMs: { type: 'number', description: '超时时间（毫秒，默认取配置，最大 600000）' },
            background: { type: 'boolean', description: 'true 时以异步后台任务启动并立即返回 jobId（适合 dev server / 长期监听）' },
          },
          required: ['cmd'],
        },
        capability: 'computer',
        mutating: true,
        risk: 'computer',
        timeoutMs: 620_000,
        summary: (a) => `${a.background ? '[后台] ' : ''}${brief(String(a.cmd ?? ''), 80)}`,
        run: async (a, runCtx) => {
          try {
            const cmd = needStr(a, 'cmd', '命令');
            const cwd = execCwd(optStr(a, 'cwd'));
            const shell = optStr(a, 'shell');
            if (a.background === true) {
              if (!c.jobStart) throw new Error('当前电脑伴生服务不支持后台任务，请升级伴生服务至 v0.2');
              const job = await c.jobStart({ cmd, cwd, shell, signal: runCtx?.signal });
              return `已在后台启动任务 ${job.jobId}（PID ${job.pid ?? '未知'}，目录 ${job.cwd ?? cwd ?? '默认'}）。请使用 computer_job(action="wait" 或 "output", jobId="${job.jobId}") 查看输出，或 action="stop" 终止。`;
            }
            const to = deps.settings().timeouts;
            const defMs = to?.computerExecDefaultMs ?? EXEC_DEFAULT_TIMEOUT;
            const maxMs = to?.computerExecMaxMs ?? 600_000;
            const reqTimeout = optNum(a, 'timeoutMs');
            const effectiveTimeout = reqTimeout !== undefined ? Math.min(maxMs, Math.max(1000, reqTimeout)) : defMs;
            const execOpts: { cmd: string; cwd?: string; shell?: string; timeoutMs?: number; signal?: AbortSignal } = {
              cmd,
              cwd,
              shell,
            };
            if (reqTimeout !== undefined || effectiveTimeout !== EXEC_DEFAULT_TIMEOUT) {
              execOpts.timeoutMs = effectiveTimeout;
            }
            if (runCtx?.signal) execOpts.signal = runCtx.signal;
            const r = await c.exec(execOpts);
            const out = [r.stdout.trim(), r.stderr.trim() ? `【stderr】\n${r.stderr.trim()}` : ''].filter(Boolean).join('\n');
            return `退出码 ${r.exitCode ?? '无（超时或被终止）'}，耗时 ${(r.durationMs / 1000).toFixed(1)} 秒${r.truncated ? '（输出过长已截断）' : ''}\n${out || '（没有输出）'}`;
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_list',
        label: '查看电脑目录',
        description: '列出电脑上某个目录里的文件和子目录（自动忽略 .git 与 node_modules，支持 depth 1-3 查看浅层目录树）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `目录${pathDesc}` },
            depth: { type: 'number', description: '遍历深度（1-3，默认 1）' },
          },
          required: ['path'],
        },
        capability: 'computer',
        risk: 'read',
        timeoutMs: 40_000,
        summary: (a) => brief(String(a.path ?? ''), 80),
        run: async (a, runCtx) => {
          try {
            const p = resolvePath(needStr(a, 'path', '目录路径')).path;
            const depth = optNum(a, 'depth');
            const items =
              depth && depth > 1
                ? await c.list(p, { depth, signal: runCtx?.signal })
                : runCtx?.signal
                  ? await c.list(p, { signal: runCtx.signal })
                  : await c.list(p);
            if (!items.length) return '目录是空的。';
            return items.map((e) => `${kindText(e.kind)}  ${e.name}${e.kind === 'file' ? `  （${e.size} 字节）` : ''}`).join('\n');
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_read',
        label: '读取电脑文件',
        description:
          '读取电脑上的文本文件。强烈推荐对代码/大文件传 offset（起始行，1-based）与 limit（行数，默认 200）按行分页读取带行号内容，便于随后用 computer_edit 精准修改。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `文件${pathDesc}` },
            offset: { type: 'number', description: '起始行号（从 1 开始）；传入后自动按行分页并附带行号' },
            limit: { type: 'number', description: '读取行数（1-2000，默认 200）' },
            maxBytes: { type: 'number', description: '兼容旧模式：按字节上限读取' },
          },
          required: ['path'],
        },
        capability: 'computer',
        risk: 'read',
        timeoutMs: 40_000,
        summary: (a) => {
          const p = brief(String(a.path ?? ''), 70);
          const off = optNum(a, 'offset');
          const lim = optNum(a, 'limit');
          return off !== undefined || lim !== undefined ? `${p} (L${off ?? 1}+${lim ?? 200})` : p;
        },
        run: async (a, runCtx) => {
          try {
            const to = deps.settings().timeouts;
            const defBytes = to?.computerReadDefaultBytes ?? 65_536;
            const maxBytes = to?.computerReadMaxBytes ?? 262_144;
            const p = resolvePath(needStr(a, 'path', '文件路径')).path;
            const offset = optNum(a, 'offset');
            const limit = optNum(a, 'limit');
            const useLineSlice = offset !== undefined || limit !== undefined;
            const f = useLineSlice
              ? await c.read(p, { offset: offset ?? 1, limit: limit ?? 200, numbered: true, signal: runCtx?.signal })
              : runCtx?.signal
                ? await c.read(p, { maxBytes: Math.min(maxBytes, Number(a.maxBytes) || defBytes), signal: runCtx.signal })
                : await c.read(p, Math.min(maxBytes, Number(a.maxBytes) || defBytes));
            if (f.encoding !== 'utf8') return `这是一个二进制文件（${f.size} 字节），没有按文本读取。`;
            if (f.totalLines !== undefined) {
              const rangeNote = `第 ${f.startLine ?? 1}-${f.endLine ?? f.totalLines} 行 / 共 ${f.totalLines} 行${f.truncated ? '，后续还有内容可用 offset 续读' : ''}`;
              const mtimeNote = f.mtimeMs ? `，mtimeMs=${Math.round(f.mtimeMs)}` : '';
              return `文件 ${f.path}（${f.size} 字节，${rangeNote}${mtimeNote}）：\n${f.content}`;
            }
            return `文件 ${f.path}（${f.size} 字节${f.truncated ? '，只读取了前面一部分' : ''}）：\n${f.content}`;
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_edit',
        label: '精准修改电脑文件',
        description:
          '对电脑上的已有文本文件进行局部精准字符串替换（自动兼容 CRLF/LF、保持原行尾、唯一性校验并返回 diff）。修改已有代码/文档时必须优先用本工具，避免整文件覆写。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `文件${pathDesc}` },
            oldString: { type: 'string', description: '文件中原样存在的待替换片段（建议带 2-3 行上下文确保唯一）' },
            newString: { type: 'string', description: '替换后的新片段（可为空字符串以删除该段）' },
            replaceAll: { type: 'boolean', description: '是否替换文件中全部命中项（默认 false，要求唯一命中）' },
            expectedReplacements: { type: 'number', description: '可选：预期替换次数校验' },
            expectedMtimeMs: { type: 'number', description: '可选：传入读取时得到的 mtimeMs 防并发覆盖' },
          },
          required: ['path', 'oldString', 'newString'],
        },
        capability: 'computer',
        mutating: true,
        risk: 'computer',
        timeoutMs: 40_000,
        summary: (a) => `编辑 ${brief(String(a.path ?? ''), 72)}`,
        run: async (a, runCtx) => {
          try {
            if (!c.edit) throw new Error('当前电脑伴生服务不支持局部编辑，请升级至 v0.2');
            const p = resolvePath(needStr(a, 'path', '文件路径')).path;
            const oldString = needRawStr(a, 'oldString', '待替换内容');
            const newString = needRawStr(a, 'newString', '新内容');
            const r = await c.edit({
              path: p,
              oldString,
              newString,
              replaceAll: a.replaceAll === true,
              expectedReplacements: optNum(a, 'expectedReplacements'),
              expectedMtimeMs: optNum(a, 'expectedMtimeMs'),
              signal: runCtx?.signal,
            });
            return `已编辑 ${r.path}（替换 ${r.replacements} 处，+${r.added} / -${r.removed} 行，mtimeMs=${Math.round(r.mtimeMs)}）：\n${r.diff}`;
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_write',
        label: '写入电脑文件',
        description: '在电脑上新建或整体覆盖一个文本文件（原样保留缩进、换行并允许空文件）。若只是修改已有文件局部，优先使用 computer_edit。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `文件${pathDesc}` },
            content: { type: 'string', description: '完整的文件内容（整体覆盖，原样写入不做裁剪）' },
          },
          required: ['path', 'content'],
        },
        capability: 'computer',
        mutating: true,
        risk: 'computer',
        timeoutMs: 40_000,
        summary: (a) => `覆盖 ${brief(String(a.path ?? ''), 80)}`,
        run: async (a, runCtx) => {
          try {
            const p = resolvePath(needStr(a, 'path', '文件路径')).path;
            const content = needRawStr(a, 'content', '文件内容');
            const r = runCtx?.signal ? await c.write(p, content, 'utf8', runCtx.signal) : await c.write(p, content);
            return `已写入 ${r.path}（${r.bytes} 字节）。`;
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_search',
        label: '检索电脑文件与代码',
        description:
          '在电脑工作区内高速检索文件或代码内容（自动忽略 .git/node_modules/dist）：mode="glob" 按文件名模式查找路径（按修改时间倒序）；mode="grep" 按正则/关键词搜索文本内容（返回 文件:行号:内容）。',
        parameters: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: ['grep', 'glob'], description: 'grep=搜索文件内容，glob=按文件名模式查找文件' },
            pattern: { type: 'string', description: '搜索正则/关键词（grep）或通配符模式如 **/*.ts（glob）' },
            path: { type: 'string', description: `检索起点目录或文件（可选，不填用默认工作区；${pathDesc}）` },
            glob: { type: 'string', description: '仅 grep 模式：按文件模式过滤如 *.ts、src/**/*.tsx' },
            ignoreCase: { type: 'boolean', description: '仅 grep 模式：是否忽略大小写' },
            maxResults: { type: 'number', description: '最多返回条数（默认 grep=100, glob=200）' },
          },
          required: ['mode', 'pattern'],
        },
        capability: 'computer',
        risk: 'read',
        timeoutMs: 30_000,
        summary: (a) => `${String(a.mode ?? 'grep')} ${brief(String(a.pattern ?? ''), 65)}`,
        run: async (a, runCtx) => {
          try {
            const mode = needStr(a, 'mode', '检索模式');
            const pattern = needStr(a, 'pattern', '检索模式/关键词');
            const target = execCwd(optStr(a, 'path'));
            if (mode === 'glob') {
              if (!c.glob) throw new Error('当前电脑伴生服务不支持 glob 检索，请升级至 v0.2');
              const r = await c.glob({ pattern, cwd: target, maxResults: optNum(a, 'maxResults'), signal: runCtx?.signal });
              if (!r.items.length) return `在 ${r.root} 中没有匹配 "${r.pattern}" 的文件（已扫描 ${r.scanned} 个文件）。`;
              const lines = r.items.map((x) => `${x.rel}  （${x.size} 字节）`);
              return `在 ${r.root} 命中 ${r.total} 个文件${r.truncated ? '（已截断，可缩小目录或模式）' : ''}：\n${lines.join('\n')}`;
            }
            if (mode === 'grep') {
              if (!c.grep) throw new Error('当前电脑伴生服务不支持 grep 检索，请升级至 v0.2');
              const r = await c.grep({
                pattern,
                path: target,
                glob: optStr(a, 'glob'),
                ignoreCase: a.ignoreCase === true,
                maxResults: optNum(a, 'maxResults'),
                signal: runCtx?.signal,
              });
              if (!r.hits.length) return `未搜索到 "${r.pattern}"。`;
              const lines = r.hits.map((h) => `${h.rel}:${h.line}: ${h.text}`);
              return `共命中 ${r.total} 处（引擎 ${r.engine}${r.truncated ? '，已截断' : ''}）：\n${lines.join('\n')}`;
            }
            throw new Error('mode 必须是 grep 或 glob');
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_fs_ops',
        label: '管理电脑文件',
        description: '结构化电脑文件管理（均在允许目录沙箱内）：stat 查看元信息（只读免审）、mkdir 建目录、move 移动/重命名、copy 复制、delete 删除。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['stat', 'mkdir', 'move', 'copy', 'delete'], description: '文件操作类型' },
            path: { type: 'string', description: `目标${pathDesc}` },
            dest: { type: 'string', description: `move / copy 时的目标${pathDesc}` },
          },
          required: ['action', 'path'],
        },
        capability: 'computer',
        mutating: true,
        risk: 'computer',
        timeoutMs: 30_000,
        summary: (a) => `${String(a.action ?? '')} ${brief(String(a.path ?? ''), 65)}`,
        run: async (a, runCtx) => {
          try {
            if (!c.fsOp) throw new Error('当前电脑伴生服务不支持文件管理操作，请升级至 v0.2');
            const action = needStr(a, 'action', '操作类型') as 'stat' | 'mkdir' | 'move' | 'copy' | 'delete';
            const target = resolvePath(needStr(a, 'path', '目标路径')).path;
            const destRaw = optStr(a, 'dest');
            const dest = destRaw ? resolvePath(destRaw).path : undefined;
            const r = await c.fsOp({ action, path: target, dest, signal: runCtx?.signal });
            if (action === 'stat') {
              if (!r.exists) return `路径不存在：${r.path}`;
              return `${kindText(String(r.kind))} ${r.path}（${r.size} 字节，mtimeMs=${Math.round(Number(r.mtimeMs) || 0)}）`;
            }
            if (action === 'move' || action === 'copy') {
              return `已${action === 'move' ? '移动' : '复制'}：${r.from} → ${r.to}`;
            }
            if (action === 'mkdir') return `已创建目录：${r.path}`;
            return `已删除：${r.path}`;
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_git',
        label: '查看电脑 Git 状态',
        description: '只读查看电脑项目仓库的 Git 状态、差异（diff）、提交日志（log）或分支列表（branches），免审批。写操作（commit/push 等）请走 computer_exec。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'diff', 'log', 'branches'], description: 'Git 只读操作' },
            cwd: { type: 'string', description: '仓库目录（可选，不填用默认工作区）' },
            filePath: { type: 'string', description: '可选：限定单个文件的 diff 或 log' },
            staged: { type: 'boolean', description: '仅 diff：true 查看已暂存（--cached）差异' },
            limit: { type: 'number', description: '仅 log：条数上限（默认 15，最大 50）' },
          },
          required: ['action'],
        },
        capability: 'computer',
        risk: 'read',
        timeoutMs: 30_000,
        summary: (a) => `git ${String(a.action ?? 'status')}${a.filePath ? ` ${brief(String(a.filePath), 50)}` : ''}`,
        run: async (a, runCtx) => {
          try {
            if (!c.git) throw new Error('当前电脑伴生服务不支持结构化 Git，请升级至 v0.2');
            const action = needStr(a, 'action', 'Git 操作') as 'status' | 'diff' | 'log' | 'branches';
            const cwd = execCwd(optStr(a, 'cwd'));
            const r = await c.git({
              action,
              cwd,
              filePath: optStr(a, 'filePath'),
              limit: optNum(a, 'limit'),
              staged: a.staged === true,
              signal: runCtx?.signal,
            });
            return `git ${r.action}${r.truncated ? '（输出已截断）' : ''}：\n${r.output}`;
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_job',
        label: '管理电脑后台任务',
        description: '查看或控制由 computer_exec(background=true) 启动的后台进程：list 列任务、output 增量读输出、wait 等待新输出或结束（最多 30 秒）、stop 终止进程树。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'output', 'wait', 'stop'], description: '任务操作' },
            jobId: { type: 'string', description: '任务 ID（output/wait/stop 必填）' },
            sinceOffset: { type: 'number', description: '增量读取偏移量（传上次返回的 nextOffset 避免重复读）' },
            timeoutMs: { type: 'number', description: 'wait 最多等待毫秒数（默认 15000，最大 30000）' },
          },
          required: ['action'],
        },
        capability: 'computer',
        mutating: true,
        repeatable: true,
        risk: 'computer',
        timeoutMs: 45_000,
        summary: (a) => `${String(a.action ?? 'list')}${a.jobId ? ` ${a.jobId}` : ''}`,
        run: async (a, runCtx) => {
          try {
            const action = needStr(a, 'action', '任务操作');
            if (action === 'list') {
              if (!c.jobList) throw new Error('当前电脑伴生服务不支持后台任务，请升级至 v0.2');
              const r = await c.jobList(runCtx?.signal);
              if (!r.jobs.length) return '当前没有后台任务。';
              return r.jobs
                .map((j) => `${j.jobId} [${j.status}] PID=${j.pid ?? '-'} 耗时=${((j.durationMs ?? 0) / 1000).toFixed(1)}s  ${j.cmd}`)
                .join('\n');
            }
            const jobId = needStr(a, 'jobId', '任务 ID');
            if (action === 'stop') {
              if (!c.jobStop) throw new Error('当前电脑伴生服务不支持后台任务');
              const r = await c.jobStop(jobId);
              return `任务 ${r.jobId} 已终止（状态 ${r.status}，耗时 ${(r.durationMs / 1000).toFixed(1)} 秒）。`;
            }
            if (action === 'output' || action === 'wait') {
              let r;
              if (action === 'wait') {
                if (!c.jobWait) throw new Error('当前电脑伴生服务不支持后台任务');
                r = await c.jobWait(jobId, {
                  sinceOffset: optNum(a, 'sinceOffset') ?? 0,
                  timeoutMs: optNum(a, 'timeoutMs'),
                  signal: runCtx?.signal,
                });
              } else {
                if (!c.jobOutput) throw new Error('当前电脑伴生服务不支持后台任务');
                r = await c.jobOutput(jobId, {
                  sinceOffset: optNum(a, 'sinceOffset') ?? 0,
                  signal: runCtx?.signal,
                });
              }
              const head = `任务 ${r.jobId} [${r.status}${r.exitCode !== null ? `，退出码 ${r.exitCode}` : ''}] 耗时 ${(r.durationMs / 1000).toFixed(1)}s，nextOffset=${r.nextOffset}${r.truncated ? '（已截断）' : ''}`;
              return `${head}\n${r.output.trim() || '（暂无新输出）'}`;
            }
            throw new Error('action 必须是 list、output、wait 或 stop');
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_transfer',
        label: '手机与电脑传文件',
        description:
          '在手机临时文件空间（temp:）与电脑文件间双向传输：action="pull" 把电脑上的文档/图片/日志拉到手机 temp: 空间（随后可用 push_media / look / temp_files 展示给用户）；action="push" 把手机上的 temp: 附件写入电脑指定路径。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['pull', 'push'], description: 'pull=电脑→手机，push=手机→电脑' },
            computerPath: { type: 'string', description: `电脑侧文件${pathDesc}` },
            tempPath: { type: 'string', description: 'push 必填：手机侧 temp: 路径（可用 temp_files list 查看）' },
            name: { type: 'string', description: 'pull 可选：保存到手机后的文件名' },
          },
          required: ['action', 'computerPath'],
        },
        capability: 'computer',
        mutating: true,
        risk: 'computer',
        timeoutMs: 60_000,
        summary: (a) => `${a.action === 'push' ? '推至电脑' : '拉到手机'} ${brief(String(a.computerPath ?? ''), 65)}`,
        run: async (a, runCtx): Promise<string | ToolOutput> => {
          try {
            if (!deps.tempKv) throw new Error('当前环境未挂载手机临时文件空间');
            const action = needStr(a, 'action', '传输方向');
            const pcPath = resolvePath(needStr(a, 'computerPath', '电脑路径')).path;
            if (action === 'pull') {
              const f = await c.read(pcPath, { maxBytes: 4 * 1024 * 1024, signal: runCtx?.signal });
              const baseName = optStr(a, 'name') || pcPath.split(/[\\/]/).pop() || 'file.bin';
              const saved = await saveTempFile(deps.tempKv, {
                name: baseName,
                ...(f.encoding === 'utf8' ? { text: f.content } : { data: f.content }),
                source: 'ai',
              });
              const warn = f.truncated ? '（注意：原文件超过 4MB，只拉取了前 4MB）' : '';
              const baseText = `已将电脑文件拉取到手机临时空间：${saved.path}（${saved.size} 字节，类型 ${saved.mime}）${warn}。可用 push_media 直接发给用户预览或下载。`;
              if (saved.kind === 'image' && f.encoding === 'base64' && !f.truncated && f.size <= 1_500_000) {
                return { text: baseText, image: { mime: saved.mime, data: f.content } };
              }
              return baseText;
            }
            if (action === 'push') {
              const tempPath = needStr(a, 'tempPath', '手机临时路径');
              const found = await readTempFile(deps.tempKv, tempPath);
              if (!found) throw new Error(`手机临时空间找不到文件：${tempPath}`);
              const isBase64 = !found.content.text && typeof found.content.data === 'string';
              const body = isBase64 ? found.content.data! : (found.content.text ?? '');
              const w = await c.write(pcPath, body, isBase64 ? 'base64' : 'utf8', runCtx?.signal);
              return `已将手机文件 ${found.meta.path} 推送至电脑：${w.path}（${w.bytes} 字节）。`;
            }
            throw new Error('action 必须是 pull 或 push');
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_screenshot',
        label: '电脑截屏',
        description: '对电脑屏幕截屏并返回图片及屏幕/图片像素尺寸、鼠标当前位置（支持局部区域 region 高清放大与 showCursor 光标十字标注）。需要模型支持看图。',
        parameters: {
          type: 'object',
          properties: {
            width: { type: 'number', description: '输出图片宽度（320-2560，默认 1440）' },
            showCursor: { type: 'boolean', description: '是否在截图上绘制红色十字标出当前鼠标位置（桌面 GUI 操作时推荐 true）' },
            region: {
              type: 'object',
              description: '可选：局部高清放大截图区域（物理屏幕坐标）',
              properties: {
                x: { type: 'number' },
                y: { type: 'number' },
                width: { type: 'number' },
                height: { type: 'number' },
              },
            },
          },
        },
        capability: 'computer',
        risk: 'read',
        timeoutMs: 60_000,
        run: async (a, runCtx): Promise<ToolOutput> => {
          try {
            const width = optNum(a, 'width');
            const showCursor = a.showCursor === true;
            const rawReg = a.region && typeof a.region === 'object' ? (a.region as Record<string, unknown>) : null;
            const region =
              rawReg && Number(rawReg.width) > 0 && Number(rawReg.height) > 0
                ? { x: Number(rawReg.x) || 0, y: Number(rawReg.y) || 0, width: Number(rawReg.width), height: Number(rawReg.height) }
                : undefined;
            if (c.screenshotWithMeta) {
              const { blob, meta } = await c.screenshotWithMeta({ width, showCursor, region, signal: runCtx?.signal });
              const buf = new Uint8Array(await blob.arrayBuffer());
              const dimText =
                meta.imageWidth && meta.screenWidth
                  ? `，图片 ${meta.imageWidth}×${meta.imageHeight}，屏幕 ${meta.screenWidth}×${meta.screenHeight}，光标 (${meta.cursorX}, ${meta.cursorY})`
                  : '';
              return {
                text: `已取得电脑屏幕截图（${Math.round(buf.length / 1024)} KB${dimText}，图片见附件）。`,
                image: { mime: blob.type || 'image/jpeg', data: bytesToBase64(buf) },
              };
            }
            const blob = await c.screenshot({ width, showCursor, region, signal: runCtx?.signal });
            const buf = new Uint8Array(await blob.arrayBuffer());
            return {
              text: `已取得电脑屏幕截图（${Math.round(buf.length / 1024)} KB，图片见附件）。`,
              image: { mime: blob.type || 'image/jpeg', data: bytesToBase64(buf) },
            };
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_gui',
        label: '操控电脑桌面 GUI',
        description:
          '操控电脑桌面图形界面（需伴生服务开启 --gui）：action="windows" 枚举可见窗口（免审批）；action="act" 执行单步或批量（actions 数组）键鼠操作：click/double_click/right_click/move/drag/scroll/type（支持中文）/hotkey（如 Ctrl+S、Alt+Tab）/focus_window/wait。强烈推荐用 actions 批量连招 + screenshotAfter=true 单轮完成“操作→看新画面”闭环。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['windows', 'act'], description: 'windows=列窗口，act=执行键鼠/窗口操控' },
            coordMode: {
              type: 'string',
              enum: ['image', 'normalized', 'screen'],
              description: '坐标基准：image=按上次截图像素坐标（默认），normalized=0~1000 相对全屏，screen=屏幕物理坐标',
            },
            screenshotAfter: { type: 'boolean', description: 'act 完成后自动截一张最新桌面图回传（默认 true，减少往返轮次）' },
            actions: {
              type: 'array',
              description: '动作列表（最多 30 步），每项形如 { type, x?, y?, toX?, toY?, delta?, text?, keys?, title?, hwnd?, ms? }',
              items: {
                type: 'object',
                properties: {
                  type: {
                    type: 'string',
                    enum: ['click', 'double_click', 'right_click', 'move', 'drag', 'scroll', 'type', 'hotkey', 'focus_window', 'wait'],
                  },
                  x: { type: 'number' },
                  y: { type: 'number' },
                  toX: { type: 'number' },
                  toY: { type: 'number' },
                  delta: { type: 'number' },
                  text: { type: 'string' },
                  keys: { type: 'string' },
                  title: { type: 'string' },
                  hwnd: { type: 'number' },
                  ms: { type: 'number' },
                },
                required: ['type'],
              },
            },
          },
          required: ['action'],
        },
        capability: 'computer',
        mutating: true,
        risk: 'computer',
        timeoutMs: 60_000,
        summary: (a) => {
          if (a.action === 'windows') return '枚举桌面窗口';
          const list = Array.isArray(a.actions) ? (a.actions as Array<{ type?: string }>) : [];
          return list.length ? `GUI 动作 ×${list.length}（${list.map((x) => x.type).slice(0, 4).join('→')}）` : '桌面 GUI 操控';
        },
        run: async (a, runCtx): Promise<string | ToolOutput> => {
          try {
            const action = needStr(a, 'action', '操作类型');
            if (action === 'windows') {
              if (!c.guiWindows) throw new Error('当前电脑伴生服务不支持桌面 GUI，请以 --gui 启动 v0.2 伴生服务');
              const r = await c.guiWindows(runCtx?.signal);
              if (!r.windows.length) return '当前没有可见桌面窗口。';
              return r.windows
                .slice(0, 40)
                .map((w) => `${w.active ? '★ ' : '  '}[${w.processName}] ${w.title}  (${w.x},${w.y} ${w.width}×${w.height} hwnd=${w.hwnd})`)
                .join('\n');
            }
            if (action === 'act') {
              if (!c.guiAct) throw new Error('当前电脑伴生服务不支持桌面 GUI，请以 --gui 启动 v0.2 伴生服务');
              const actions = Array.isArray(a.actions) ? (a.actions as GuiActionItem[]) : [];
              if (!actions.length) throw new Error('缺少 actions 动作数组');
              const coordMode = (optStr(a, 'coordMode') as 'image' | 'normalized' | 'screen') || 'image';
              const screenshotAfter = a.screenshotAfter !== false;
              const r = await c.guiAct({
                actions,
                coordMode,
                screenshotAfter,
                showCursor: true,
                signal: runCtx?.signal,
              });
              const baseText = `已完成 ${r.executed} 步桌面 GUI 操作${r.screenshot ? `（最新截图 ${r.screenshot.meta.imageWidth}×${r.screenshot.meta.imageHeight}，光标 (${r.screenshot.meta.cursorX}, ${r.screenshot.meta.cursorY})）` : ''}。`;
              if (r.screenshot?.jpegBase64) {
                return { text: baseText, image: { mime: 'image/jpeg', data: r.screenshot.jpegBase64 } };
              }
              return baseText;
            }
            throw new Error('action 必须是 windows 或 act');
          } catch (e) {
            fail(e);
          }
        },
      },
    ],
    status: async () => {
      if (!deps.settings().computer.baseUrl) return no('未连接');
      const t0 = Date.now();
      try {
        const info = await withTimeout(deps.computer.ping(), 5000);
        return { available: true, detail: `已连接 ${info.name} · ${info.os}`, info };
      } catch (e) {
        return { available: false, detail: '连不上', reason: unreachableReason(e, Date.now() - t0) };
      }
    },
  };
}

function unreachableReason(e: unknown, waitedMs: number): string {
  if (e instanceof Error && e.name === 'ComputerError') return e.message;
  if (e instanceof Error && e.message === 'timeout') {
    return `电脑在 ${Math.round(waitedMs / 1000)} 秒内没有及时回应。刚打开应用时偶尔会这样，稍等一下再检测一次；仍然不行，就确认电脑开着、伴生服务在运行、手机和电脑在同一个网络。`;
  }
  return `检测时出了错：${e instanceof Error ? e.message : String(e)}`;
}

async function readAll(res: Response, limit: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error('网页没有返回内容');
  const dec = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
    if (text.length > limit) {
      await reader.cancel();
      break;
    }
  }
  return text;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export function timezoneLabel(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const hh = String(Math.floor(Math.abs(off) / 60)).padStart(2, '0');
  const mm = String(Math.abs(off) % 60).padStart(2, '0');
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '本地时区';
  return `${tz}，UTC${sign}${hh}:${mm}`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(s);
}

/**
 * 三档自主权限审批策略：
 * - yolo（全自动自由）：所有操作免审直通；
 * - balanced（标准，默认）：电脑写操作按 computer.askFirst 审批；AI 改配置/热部署插件需审批（支持本轮免审）；记忆/HTML 预览/面板免审；
 * - strict（保守）：电脑写操作、改配置、热部署插件均需审批。
 *
 * 手机终端（terminal）单独一档：应用自己的 uid 下默认免审，只有破坏性命令名单必须确认——
 * 名单放在 yolo 与长任务模式之前判定，因为那两档免的是例行确认，不是「别把手机清空」。
 */
export function makeApprovalPolicy(
  settings: () => Settings,
  suppressed?: () => boolean,
  opts?: { isCmdPrefixAllowed?: (cmd: string) => boolean },
): (tool: ToolDef, args: Args) => boolean {
  return (tool, args) => {
    const s = settings();
    if (tool.capability === 'terminal') {
      // 破坏性命令（rm -rf ~ 一类）任何档位都要确认
      if (tool.name === 'bash' && isDestructiveCommand(String(args.command ?? ''))) return true;
      const askFirst = s.terminal.askFirst;
      if (tool.name === 'bash_job') return askFirst && String(args.action ?? '') === 'stop';
      if (tool.name === 'bash_env') {
        const act = String(args.action ?? '');
        // 装系统级环境、切默认环境算改配置：balanced/strict 审，yolo 不审
        const configish = act === 'install' || act === 'remove' || act === 'use';
        return askFirst || (configish && s.autonomyMode !== 'yolo');
      }
      return askFirst;
    }
    if (s.autonomyMode === 'yolo') return false;
    if (suppressed?.()) return false;
    if (tool.name === 'phone_automate') {
      return isSensitivePhoneAutomate(args);
    }
    if (tool.capability === 'computer') {
      if (isComputerReadOnlyCall(tool, args)) return false;
      if (tool.name === 'computer_exec' && opts?.isCmdPrefixAllowed?.(String(args.cmd ?? ''))) return false;
      if (tool.mutating) {
        return s.autonomyMode === 'strict' ? true : s.computer.askFirst;
      }
      return false;
    }
    if (tool.risk === 'config' || tool.risk === 'plugin') {
      return s.autonomyMode === 'strict' || s.autonomyMode === 'balanced';
    }
    return false;
  };
}
