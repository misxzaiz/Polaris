/**
 * 能力注册表：App 能做什么，全在这里声明。
 *
 * 每一项「能力」= 一组给模型用的工具 + 一个可用性探测。
 * 手机能力与「电脑」并列登记——电脑没有任何特殊地位，连不上就只是这一项不可用。
 */
import { BridgeError, type NativeBridge } from './bridge.ts';
import type { ComputerClient, ComputerInfo } from './computer.ts';
import type { ToolDef, ToolOutput } from './loop.ts';
import { isSensitivePhoneAutomate } from './phone-control.ts';
import type { Settings } from './settings.ts';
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
function optStr(args: Args, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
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
    desc: '在电脑上执行命令、读写文件、截屏',
    tools: [
      {
        name: 'computer_exec',
        label: '电脑上执行命令',
        description: '在用户的电脑上执行一条命令行并返回输出。这是一项可选能力：失败时如实说明原因，不要反复重试同一条命令。',
        parameters: {
          type: 'object',
          properties: {
            cmd: { type: 'string', description: '要执行的命令' },
            cwd: { type: 'string', description: '工作目录，可选；填工作区别名或绝对路径，不填用默认工作区' },
            shell: { type: 'string', description: '使用的 shell（如 bash、powershell、cmd），不填用电脑端默认' },
          },
          required: ['cmd'],
        },
        capability: 'computer',
        mutating: true,
        risk: 'computer',
        timeoutMs: 620_000,
        summary: (a) => brief(String(a.cmd ?? ''), 80),
        run: async (a) => {
          try {
            const r = await c.exec({ cmd: needStr(a, 'cmd', '命令'), cwd: execCwd(optStr(a, 'cwd')), shell: optStr(a, 'shell') });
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
        description: '列出电脑上某个目录里的文件和子目录。',
        parameters: { type: 'object', properties: { path: { type: 'string', description: `目录${pathDesc}` } }, required: ['path'] },
        capability: 'computer',
        risk: 'read',
        timeoutMs: 40_000,
        summary: (a) => brief(String(a.path ?? ''), 80),
        run: async (a) => {
          try {
            const items = await c.list(resolvePath(needStr(a, 'path', '目录路径')).path);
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
        description: '读取电脑上的一个文本文件。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: `文件${pathDesc}` }, maxBytes: { type: 'number', description: '最多读取多少字节，默认取配置上限' } },
          required: ['path'],
        },
        capability: 'computer',
        risk: 'read',
        timeoutMs: 40_000,
        summary: (a) => brief(String(a.path ?? ''), 80),
        run: async (a) => {
          try {
            const to = deps.settings().timeouts;
            const defBytes = to?.computerReadDefaultBytes ?? 65_536;
            const maxBytes = to?.computerReadMaxBytes ?? 262_144;
            const f = await c.read(resolvePath(needStr(a, 'path', '文件路径')).path, Math.min(maxBytes, Number(a.maxBytes) || defBytes));
            if (f.encoding !== 'utf8') return `这是一个二进制文件（${f.size} 字节），没有按文本读取。`;
            return `文件 ${f.path}（${f.size} 字节${f.truncated ? '，只读取了前面一部分' : ''}）：\n${f.content}`;
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_write',
        label: '写入电脑文件',
        description: '在电脑上创建或覆盖一个文本文件。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `文件${pathDesc}` },
            content: { type: 'string', description: '完整的文件内容（整体覆盖）' },
          },
          required: ['path', 'content'],
        },
        capability: 'computer',
        mutating: true,
        risk: 'computer',
        timeoutMs: 40_000,
        summary: (a) => `覆盖 ${brief(String(a.path ?? ''), 80)}`,
        run: async (a) => {
          try {
            const r = await c.write(resolvePath(needStr(a, 'path', '文件路径')).path, needStr(a, 'content', '文件内容'));
            return `已写入 ${r.path}（${r.bytes} 字节）。`;
          } catch (e) {
            fail(e);
          }
        },
      },
      {
        name: 'computer_screenshot',
        label: '电脑截屏',
        description: '对电脑屏幕截屏，返回一张图片。需要模型支持看图。',
        parameters: { type: 'object', properties: {} },
        capability: 'computer',
        risk: 'read',
        timeoutMs: 60_000,
        run: async (): Promise<ToolOutput> => {
          try {
            const blob = await c.screenshot();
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
 */
export function makeApprovalPolicy(
  settings: () => Settings,
  suppressed?: () => boolean,
): (tool: ToolDef, args: Args) => boolean {
  return (tool, args) => {
    const s = settings();
    if (s.autonomyMode === 'yolo') return false;
    if (suppressed?.()) return false;
    if (tool.name === 'phone_automate') {
      return isSensitivePhoneAutomate(args);
    }
    if (tool.capability === 'computer' && !!tool.mutating) {
      return s.autonomyMode === 'strict' ? true : s.computer.askFirst;
    }
    if (tool.risk === 'config' || tool.risk === 'plugin') {
      return s.autonomyMode === 'strict' || s.autonomyMode === 'balanced';
    }
    return false;
  };
}
