/**
 * 内置轻量浏览器引擎核心逻辑与 AI 工具（v3.2 悬浮/置顶/折叠后台操作升级版）：
 * - 5 种形态：floating(可拖悬浮画中画) / top(置顶16:9) / full(全屏) / collapsed(折叠46px贴边悬浮球，零占行且支持听音与 AI 后台静默操作) / hide(关闭)；
 * - browser_open 支持 background:true 后台折叠打开并智能等待首屏返回结构化摘要；
 * - browser_act 支持视频播控 + 网页点击/受控输入/滚屏/按键/等待/eval，并在动作后自动返回最新页面变化摘要。
 */
import type { NativeBridge } from './bridge.ts';
import type { ToolDef, ToolOutput } from './loop.ts';

export type BrowserTargetKind = 'bilibili' | 'video' | 'web';
export type BrowserViewMode = 'floating' | 'top' | 'full' | 'collapsed' | 'hide';

/** 浏览器域持久化命名空间（pluginKv）：浏览历史 history / B 站搜索词 biliSearchHist（v4 起随整机备份） */
export const BROWSER_KV_NS = 'browser';

export interface BrowserHistoryEntry {
  url: string;
  title: string;
  kind: BrowserTargetKind;
  bvid?: string;
  at: number;
}

export function normalizeBrowserMode(raw: unknown, fallback: BrowserViewMode = 'floating'): BrowserViewMode {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'split') return 'top';
  if (s === 'mini') return 'floating';
  if (s === 'floating' || s === 'top' || s === 'full' || s === 'collapsed' || s === 'hide') return s;
  return fallback;
}

export interface ParsedBrowserTarget {
  kind: BrowserTargetKind;
  url: string;
  embedUrl?: string;
  bvid?: string;
  title?: string;
  recommendedUa: 'mobile' | 'desktop';
}

export interface WebBrowserState {
  /** 由工作区决定几何与显隐；独立播放器不可再次挂载同一网页。 */
  workspace?: boolean;
  visible: boolean;
  mode: BrowserViewMode;
  preferredMode: 'floating' | 'top';
  kind: BrowserTargetKind;
  url: string;
  embedUrl?: string;
  bvid?: string;
  title: string;
  statusNote?: string;
  /** Android 原生置顶/折叠轻浏览器在顶栏下方占用的高度(dp)，供对话列表顶部动态留白 */
  nativeReserveTopDp?: number;
  history: BrowserHistoryEntry[];
}

export const EMPTY_WEB_BROWSER: WebBrowserState = {
  visible: false,
  mode: 'hide',
  preferredMode: 'floating',
  kind: 'web',
  url: '',
  title: '',
  nativeReserveTopDp: 0,
  history: [],
};

const BVID_RE = /\b(BV[0-9A-Za-z]{10})\b/;
const VIDEO_EXT_RE = /\.(mp4|webm|ogg|m3u8|mov)(?:[?#]|$)/i;

export function extractBvid(raw: string): string | null {
  const m = BVID_RE.exec(String(raw ?? ''));
  return m ? m[1] : null;
}

export function bilibiliPlayerUrl(bvid: string, cid?: string | number, autoplay = true): string {
  const q = new URLSearchParams({
    bvid,
    page: '1',
    high_quality: '1',
    danmaku: '0',
    autoplay: autoplay ? '1' : '0',
  });
  if (cid) q.set('cid', String(cid));
  return `https://player.bilibili.com/player.html?${q.toString()}`;
}

export function normalizeBrowserTarget(input: { url?: string; bvid?: string; title?: string; cid?: string | number }): ParsedBrowserTarget {
  const rawBvid = input.bvid ? extractBvid(input.bvid) : null;
  const rawUrl = String(input.url ?? '').trim();
  const bvid = rawBvid || extractBvid(rawUrl);

  if (bvid) {
    return {
      kind: 'bilibili',
      bvid,
      url: bilibiliPlayerUrl(bvid, input.cid, true),
      embedUrl: bilibiliPlayerUrl(bvid, input.cid, true),
      title: input.title?.trim() || `B站视频 ${bvid}`,
      recommendedUa: 'desktop',
    };
  }

  let url = rawUrl;
  if (!url) throw new Error('请提供网址 url 或 B 站 BV 号 bvid');
  if (!/^https?:\/\//i.test(url)) {
    if (/^[a-z0-9.-]+\.[a-z]{2,}(?:\/|$)/i.test(url)) url = `https://${url}`;
    else throw new Error('仅支持 http/https 网址或 B 站 BV 号');
  }
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('127.') || host === '0.0.0.0') {
    throw new Error('安全限制：内置浏览器不允许访问本地环回地址');
  }

  if (VIDEO_EXT_RE.test(u.pathname) || VIDEO_EXT_RE.test(url)) {
    return {
      kind: 'video',
      url,
      title: input.title?.trim() || decodeURIComponent(u.pathname.split('/').pop() || '视频播放'),
      recommendedUa: 'mobile',
    };
  }

  return {
    kind: 'web',
    url,
    title: input.title?.trim() || host,
    recommendedUa: 'desktop',
  };
}

interface InspectSnap {
  url?: string;
  title?: string;
  text?: string;
  desktopUa?: boolean;
  tabCount?: number;
  activeTab?: number;
  totalItems?: number;
  offset?: number;
  pageError?: string;
  dialogs?: string[];
  consoleErrors?: string[];
  viewport?: { w: number; h: number; scrollY: number; scrollHeight: number; scrollPct: number };
  items?: Array<{
    ref: number;
    tag: string;
    role?: string;
    type?: string;
    text: string;
    href?: string;
    val?: string;
    checked?: boolean;
    cx?: number;
    cy?: number;
    inView?: boolean;
  }>;
  videos?: Array<{ paused: boolean; currentTime: number; duration: number; rate: number; muted: boolean }>;
  error?: string;
}

/** 将原生返回的页面观察快照整理成对 AI 高度友好的紧凑文本 */
export function formatInspectSummary(snap: InspectSnap | undefined | null, maxItems = 45): string {
  if (!snap || typeof snap !== 'object') return '';
  if (snap.error) return `页面观察提示：${snap.error}`;
  const lines: string[] = [];
  if (snap.title || snap.url) {
    const meta: string[] = [];
    if (snap.desktopUa !== undefined) meta.push(snap.desktopUa ? 'PC桌面模式' : '手机模式');
    if (snap.tabCount && snap.tabCount > 1) meta.push(`标签 ${(snap.activeTab ?? 0) + 1}/${snap.tabCount}`);
    if (snap.viewport) meta.push(`视口 ${snap.viewport.w}×${snap.viewport.h} · 滚动 ${snap.viewport.scrollPct}%`);
    lines.push(`网页：${snap.title || '无标题'} (${snap.url || ''})${meta.length ? ` [${meta.join(' · ')}]` : ''}`);
  }
  if (snap.pageError) lines.push(`加载告警：${snap.pageError}`);
  if (snap.dialogs?.length) lines.push(`拦截弹窗：${snap.dialogs.slice(-3).join(' | ')}`);
  if (snap.videos?.length) {
    const v = snap.videos[0];
    lines.push(`视频：${v.paused ? '已暂停' : '播放中'} ${v.currentTime}s/${v.duration}s · ${v.rate}x${v.muted ? ' (静音)' : ''}`);
  }
  if (snap.items?.length) {
    const totalHint = snap.totalItems && snap.totalItems > snap.items.length
      ? `（显示 ${snap.offset ?? 0}~${(snap.offset ?? 0) + Math.min(snap.items.length, maxItems)} / 共 ${snap.totalItems} 项，可用 offset 或 query 翻页检索）`
      : '';
    lines.push(
      `可交互元素${totalHint}：\n` +
        snap.items
          .slice(0, maxItems)
          .map((it) => {
            const flags = [
              it.type && it.type !== 'text' ? it.type : '',
              it.checked !== undefined ? (it.checked ? '已选' : '未选') : '',
              it.val ? `值=${it.val}` : '',
              it.inView === false ? '屏外' : '',
            ].filter(Boolean);
            return `[${it.ref}]<${it.tag}${it.role ? `:${it.role}` : ''}>${it.text}${flags.length ? ` (${flags.join(',')})` : ''}${it.href ? ` -> ${it.href}` : ''}`;
          })
          .join('\n'),
    );
  }
  if (snap.text) lines.push(`正文摘要：\n${snap.text.slice(0, 1800)}`);
  return lines.join('\n');
}

export interface BrowserToolHost {
  bridge: () => NativeBridge;
  supportsNativeBrowser: () => boolean;
  prepareWorkspace?: (target: ParsedBrowserTarget, mode?: BrowserViewMode) => boolean;
  openWebBrowser: (target: ParsedBrowserTarget, mode?: BrowserViewMode, forceMode?: boolean) => void;
  setWebBrowserMode: (mode: BrowserViewMode) => void;
  closeWebBrowser: () => void;
  controlWebVideo: (cmd: string, params: Record<string, unknown>) => { ok: boolean; text: string };
  getWebBrowserState: () => WebBrowserState;
  saveScreenshotTemp?: (mime: string, data: string) => Promise<string | undefined>;
}

const str = (v: unknown, max = 500): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function buildBrowserTools(host: BrowserToolHost): ToolDef[] {
  const nativeCall = <T = Record<string, unknown>>(action: string, args?: Record<string, unknown>) =>
    host.bridge().native<T>(action, args);

  return [
    {
      name: 'browser_open',
      capability: 'browser',
      label: '打开内置轻浏览器/放视频',
      description:
        '在应用内打开独立轻浏览器并浏览网页或播放视频：支持任意 https 网页、B 站 BV 号或直链视频。默认以 PC 电脑桌面模式（桌面 UA + 1280px 宽视口）打开以完整展示网页内容（仅需手机版时传 ua="mobile"）。首次打开默认悬浮(floating)，传 background:true 以折叠后台离屏全尺寸运行（不打扰用户看别的，同样支持 DOM 观察与截屏）；已打开时严格保持用户窗口形态。',
      mutating: true,
      risk: 'safe-write',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '网址、B 站链接或直链视频地址' },
          bvid: { type: 'string', description: 'B 站 BV 号（如 BV1C81cz6ERU）' },
          title: { type: 'string', description: '可选显示标题' },
          mode: { type: 'string', enum: ['floating', 'top', 'full', 'collapsed', 'hide'], description: '仅首次打开时生效；若已打开且需改形态请用 browser_act(action="mode")' },
          background: { type: 'boolean', description: 'true=首次以折叠态(collapsed)在后台离屏完整尺寸安静加载操作' },
          ua: { type: 'string', enum: ['desktop', 'mobile'], description: '默认 desktop（电脑版完整内容）' },
          newTab: { type: 'boolean', description: 'true=在新标签页中打开而不覆盖当前页' },
        },
      },
      summary: (a) => `轻浏览器 · ${a.background ? '[后台]' : ''}${str(a.title || a.bvid || a.url, 28) || str(a.mode, 12)}`,
      run: async (args): Promise<ToolOutput> => {
        const explicitMode = args.background === true
          ? 'collapsed'
          : (typeof args.mode === 'string' && args.mode.trim() ? normalizeBrowserMode(args.mode, 'floating') : undefined);
        if (explicitMode === 'hide' && !args.url && !args.bvid) {
          host.closeWebBrowser();
          return { text: '已关闭内置轻浏览器。' };
        }
        const target = normalizeBrowserTarget({
          url: str(args.url, 1500) || undefined,
          bvid: str(args.bvid, 40) || undefined,
          title: str(args.title, 80) || undefined,
        });
        const ua = args.ua === 'mobile' || args.ua === 'desktop' ? args.ua : target.recommendedUa;
        if (host.supportsNativeBrowser()) {
          const workspace = host.prepareWorkspace?.(target, explicitMode);
          const snap = await nativeCall<InspectSnap & { mode?: string }>('browser.open', {
            ...(workspace ? { workspace: true } : {}),
            url: target.url,
            title: target.title,
            ...(explicitMode ? { mode: explicitMode } : {}),
            background: args.background === true,
            newTab: args.newTab === true,
            forceMode: false,
            ua,
          });
          const summary = formatInspectSummary(snap, 35);
          const actualMode = snap.mode || explicitMode || 'floating';
          return {
            text: `已在内置原生轻浏览器（${ua === 'mobile' ? '手机版' : 'PC电脑版'}）打开「${target.title}」（形态：${actualMode}）。${actualMode === 'collapsed' ? '当前为折叠后台态（离屏全尺寸渲染），可继续静默 browser_act/screenshot。' : ''}${summary ? `\n${summary}` : ''}`,
          };
        }
        host.openWebBrowser(target, explicitMode, false);
        const curMode = host.getWebBrowserState().mode;
        return {
          text: `已在应用内轻播器打开「${target.title}」（当前形态：${curMode}，已保持用户窗口状态）。`,
        };
      },
    },

    {
      name: 'browser_inspect',
      capability: 'browser',
      label: '查看浏览器网页与画面',
      description:
        '查看内置轻浏览器当前状态（折叠后台态下同样支持 dom 观察与高清 screenshot！）：mode="dom" 提取视口内优先的带编号[1][2]可交互元素（支持 Shadow DOM 与同源 iframe、可传 query 过滤或 offset 翻页）与视频/正文；mode="screenshot" 截取画面（Android 8+ PixelCopy 不黑屏）。',
      mutating: false,
      risk: 'read',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['dom', 'screenshot'], description: '默认 dom' },
          query: { type: 'string', description: '可选：按关键词筛选可交互元素' },
          offset: { type: 'number', description: '可选：元素列表翻页偏移（默认 0）' },
          limit: { type: 'number', description: '可选：每页返回元素数量（20~120，默认 60）' },
        },
      },
      summary: (a) => (a.mode === 'screenshot' ? '截取浏览器画面' : a.query ? `检索浏览器「${str(a.query, 16)}」` : '观察浏览器元素与正文'),
      run: async (args): Promise<ToolOutput> => {
        if (!host.supportsNativeBrowser()) {
          const st = host.getWebBrowserState();
          if (!st.visible) return { text: '轻播器尚未打开，请先调用 browser_open。' };
          return { text: `当前轻播器（${st.mode}）：「${st.title}」(${st.kind}) · ${st.url}` };
        }
        if (args.mode === 'screenshot') {
          const r = await nativeCall<{ mime: string; data: string; url?: string }>('browser.screenshot');
          const mime = r.mime || 'image/jpeg';
          const tempPath = await host.saveScreenshotTemp?.(mime, r.data).catch(() => undefined);
          return {
            text: `已截取内置浏览器当前画面（${r.url || ''}）${tempPath ? `，已保存至 ${tempPath}（如当前模型不支持直接看图，可调用 look({ path: "${tempPath}" }) 识别）` : ''}。`,
            image: { mime, data: r.data },
          };
        }
        const r = await nativeCall<InspectSnap>('browser.inspect', {
          ...(args.query ? { query: str(args.query, 80) } : {}),
          ...(args.offset !== undefined ? { offset: Number(args.offset) } : {}),
          ...(args.limit !== undefined ? { limit: Number(args.limit) } : {}),
        });
        return { text: formatInspectSummary(r, 60) || '页面内容为空。' };
      },
    },

    {
      name: 'browser_act',
      capability: 'browser',
      label: '操控浏览器与网页任意操作',
      description:
        '操控内置轻浏览器执行任意网页/视频/标签操作（支持折叠后台离屏静默执行）：网页交互(click/dblclick/hover/tap_at 原生坐标点击/type/select/check/press/scroll/wait/wait_for 等待选择器或文字/find 站内搜索/extract 分页提取全文或链接/batch 单轮多步连招/eval 任意JS)、导航(back/forward/reload)、标签(tabs: list/new/switch/close)、视频(play/pause/seek/rate/mute/fullscreen)、缩放(zoom: textZoom 50~200 文字缩放跨刷新保持)、形态与UA(mode/ua)。定位元素用 ref/selector/targetText；type 输入文字用 text（不再与定位词冲突）。',
      mutating: true,
      risk: 'safe-write',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'click', 'dblclick', 'hover', 'tap_at', 'type', 'select', 'check', 'press',
              'scroll', 'wait', 'wait_for', 'find', 'extract', 'batch', 'eval',
              'back', 'forward', 'reload', 'tabs', 'mode', 'ua',
              'play', 'pause', 'seek', 'rate', 'mute', 'fullscreen', 'zoom',
            ],
          },
          ref: { type: 'number', description: '元素编号（如 3）' },
          selector: { type: 'string', description: 'CSS 选择器（支持穿透 Shadow DOM 与同源 iframe）' },
          targetText: { type: 'string', description: '按可见文字/aria-label/placeholder 定位目标元素（推荐，与 type 的 text 解耦）' },
          text: { type: 'string', description: 'type 要输入的文本（或 click 兼容旧版按文字点击）' },
          value: { type: 'string', description: 'select 目标值/选项文字，或 video seek 秒数如 "90"/"+30"' },
          clear: { type: 'boolean', description: 'type 前是否清空原内容（默认 true）' },
          checked: { type: 'boolean', description: 'check 目标勾选态（默认 true）' },
          key: { type: 'string', description: 'press 按键名（Enter/Tab/Escape/Space/Backspace/ArrowDown 等）' },
          code: { type: 'string', description: 'eval 执行的 JS 表达式或代码块' },
          submit: { type: 'boolean', description: 'type 后是否自动回车提交/点搜索按钮' },
          x: { type: 'number', description: 'tap_at 原生点击 CSS 坐标 X' },
          y: { type: 'number', description: 'tap_at 原生点击 CSS 坐标 Y' },
          dx: { type: 'number', description: 'scroll 横向像素' },
          dy: { type: 'number', description: 'scroll 纵向像素（正向下、负向上）' },
          to: { type: 'string', enum: ['top', 'bottom'], description: 'scroll 直接滚到顶部或底部' },
          ms: { type: 'number', description: 'wait 或 wait_for 超时毫秒数（150~10000）' },
          query: { type: 'string', description: 'find 检索关键词' },
          kind: { type: 'string', enum: ['text', 'links'], description: 'extract 提取类型（默认 text 分页全文）' },
          offset: { type: 'number', description: 'extract 翻页偏移' },
          limit: { type: 'number', description: 'extract 返回上限（默认 3000 字）' },
          steps: {
            type: 'array',
            description: 'batch 复合连招动作数组（最多 12 步），每项含 op/ref/selector/targetText/text/value/submit/ms 等',
            items: { type: 'object' },
          },
          tabOp: { type: 'string', enum: ['list', 'new', 'switch', 'close'], description: 'tabs 操作类型' },
          tabIndex: { type: 'number', description: 'tabs switch/close 的标签索引（从 0 开始）' },
          url: { type: 'string', description: 'tabs new 时可选初始网址' },
          rate: { type: 'number', description: '视频倍速 0.25~4.0' },
          textZoom: { type: 'number', description: 'zoom 动作的文字缩放百分比（50~200，100 为默认）' },
          muted: { type: 'boolean' },
          mode: { type: 'string', enum: ['floating', 'top', 'full', 'collapsed', 'hide'] },
          ua: { type: 'string', enum: ['desktop', 'mobile'] },
          landscape: { type: 'boolean', description: 'mode 切换时是否强制横屏全屏' },
        },
        required: ['action'],
      },
      summary: (a) => `操控浏览器 · ${str(a.action, 16)} ${str(a.targetText || a.text || a.query || a.mode || a.tabOp || a.value, 18)}`.trim(),
      run: async (args): Promise<ToolOutput> => {
        const act = str(args.action, 20);
        if (!host.supportsNativeBrowser()) {
          if (act === 'mode') {
            const m = normalizeBrowserMode(args.mode, 'floating');
            host.setWebBrowserMode(m);
            return { text: m === 'hide' ? '已关闭轻播器。' : `已切换轻播器形态为 ${m}。` };
          }
          const r = host.controlWebVideo(act, args);
          return { text: r.text };
        }
        if (act === 'zoom') {
          const r = await nativeCall<Record<string, unknown>>('browser.act', {
            op: 'zoom',
            ...(args.textZoom !== undefined ? { textZoom: Math.round(Number(args.textZoom)) } : {}),
          });
          if (r.ok === false) throw new Error(String(r.error || '缩放失败'));
          const zoom = typeof r.textZoom === 'number' ? r.textZoom : 100;
          return { text: `已设置文字缩放 ${zoom}%（${zoom > 100 ? '放大' : zoom < 100 ? '缩小' : '默认'}，跨刷新保持）。` };
        }
        if (['play', 'pause', 'seek', 'rate', 'mute', 'fullscreen'].includes(act)) {
          const r = await nativeCall<Record<string, unknown>>('browser.video', {
            cmd: act,
            ...(args.value !== undefined ? { value: String(args.value) } : {}),
            ...(args.rate !== undefined ? { rate: Number(args.rate) } : {}),
            ...(args.muted !== undefined ? { muted: Boolean(args.muted) } : {}),
          });
          if (r.ok === false) throw new Error(String(r.error || '视频控制失败'));
          return {
            text: `已执行视频「${act}」（${r.paused ? '暂停' : '播放中'} ${r.currentTime ?? 0}s/${r.duration ?? 0}s · ${r.rate ?? 1}x）`,
          };
        }
        if (act === 'back' || act === 'forward' || act === 'reload') {
          const snap = await nativeCall<InspectSnap>('browser.nav', { op: act });
          return { text: `已导航 ${act}。\n${formatInspectSummary(snap, 28)}` };
        }
        if (act === 'tabs') {
          const tabOp = str(args.tabOp || 'list', 16);
          const r = await nativeCall<Record<string, unknown> & InspectSnap>('browser.tabs', {
            op: tabOp,
            ...(args.tabIndex !== undefined ? { index: Number(args.tabIndex) } : {}),
            ...(args.url ? { url: str(args.url, 1500) } : {}),
          });
          if (Array.isArray(r.tabs)) {
            const list = (r.tabs as Array<{ index: number; active: boolean; title: string; url: string }>)
              .map((t) => `${t.active ? '▶' : ' '} [${t.index}] ${t.title || '空白页'} (${t.url || ''})`)
              .join('\n');
            return { text: `标签页列表（共 ${r.count ?? r.tabs.length} 个）：\n${list}` };
          }
          return { text: `已执行标签「${tabOp}」。\n${formatInspectSummary(r, 28)}` };
        }
        if (act === 'mode' || act === 'ua') {
          const nextMode = args.mode ? normalizeBrowserMode(args.mode, 'floating') : undefined;
          const r = await nativeCall<Record<string, unknown>>('browser.mode', {
            ...(nextMode ? { mode: nextMode } : {}),
            ...(args.ua ? { ua: str(args.ua, 12) } : {}),
            ...(args.landscape !== undefined ? { landscape: Boolean(args.landscape) } : {}),
          });
          return { text: `已切换浏览器状态：形态=${r.mode}，UA=${r.desktopUa ? 'PC电脑版' : '手机版'}` };
        }
        const r = await nativeCall<Record<string, unknown> & { after?: InspectSnap }>('browser.act', {
          op: act,
          ...(args.ref !== undefined ? { ref: args.ref } : {}),
          ...(args.selector ? { selector: str(args.selector, 240) } : {}),
          ...(args.targetText !== undefined ? { targetText: str(args.targetText, 200) } : {}),
          ...(args.text !== undefined ? { text: str(args.text, 1000) } : {}),
          ...(args.value !== undefined ? { value: str(args.value, 500) } : {}),
          ...(args.clear !== undefined ? { clear: Boolean(args.clear) } : {}),
          ...(args.checked !== undefined ? { checked: Boolean(args.checked) } : {}),
          ...(args.key ? { key: str(args.key, 32) } : {}),
          ...(args.code ? { code: str(args.code, 4000) } : {}),
          ...(args.submit ? { submit: true } : {}),
          ...(args.x !== undefined ? { x: Number(args.x) } : {}),
          ...(args.y !== undefined ? { y: Number(args.y) } : {}),
          ...(args.dx !== undefined ? { dx: Number(args.dx) } : {}),
          ...(args.dy !== undefined ? { dy: Number(args.dy) } : {}),
          ...(args.to ? { to: str(args.to, 12) } : {}),
          ...(args.ms !== undefined ? { ms: Number(args.ms) } : {}),
          ...(args.query ? { query: str(args.query, 120) } : {}),
          ...(args.kind ? { kind: str(args.kind, 16) } : {}),
          ...(args.offset !== undefined ? { offset: Number(args.offset) } : {}),
          ...(args.limit !== undefined ? { limit: Number(args.limit) } : {}),
          ...(Array.isArray(args.steps) ? { steps: args.steps.slice(0, 12) } : {}),
        });
        if (r.ok === false) {
          const afterTxt = r.after ? `\n当前页面：\n${formatInspectSummary(r.after, 20)}` : '';
          throw new Error(`${String(r.error || '网页动作失败')}${afterTxt}`);
        }
        if (act === 'find') {
          const hitLines = Array.isArray(r.lines) ? (r.lines as string[]).join('\n') : '';
          const hitRefs = Array.isArray(r.refs)
            ? (r.refs as Array<{ ref: number; tag: string; text: string }>).map((x) => `[${x.ref}]<${x.tag}>${x.text}`).join('\n')
            : '';
          return { text: `站内检索「${r.query ?? ''}」：\n${hitRefs ? `匹配元素：\n${hitRefs}\n` : ''}${hitLines ? `匹配文本：\n${hitLines}` : '未找到匹配内容。'}` };
        }
        if (act === 'extract') {
          if (r.kind === 'links' && Array.isArray(r.items)) {
            const list = (r.items as Array<{ text: string; href: string }>).map((x, i) => `${i + 1}. ${x.text} -> ${x.href}`).join('\n');
            return { text: `提取链接（共 ${r.total ?? r.items.length} 条）：\n${list || '无'}` };
          }
          return { text: `提取正文（${r.offset ?? 0}~${Number(r.offset ?? 0) + String(r.content ?? '').length} / 共 ${r.totalChars ?? 0} 字）：\n${String(r.content ?? '')}` };
        }
        const afterTxt = r.after ? `\n${formatInspectSummary(r.after, 28)}` : '';
        const detail =
          act === 'batch'
            ? `（连招执行 ${r.executed ?? 0} 步）`
            : r.clicked
              ? `（${r.clicked}）`
              : r.typed
                ? `（输入：${r.typed}）`
                : r.selected
                  ? `（选中：${r.selected}）`
                  : r.result !== undefined
                    ? `（返回：${r.result}）`
                    : '';
        return { text: `已执行「${act}」${detail}。${afterTxt}` };
      },
    },
  ];
}
