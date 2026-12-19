/**
 * 通用联网搜索与动态情报源发现引擎（零外部依赖，浏览器 / Android 壳 / node:test 通用）：
 * - 显式可配置 webSearch：内置免 Key 轻量搜索（Bing CN / 百度）+ 专业 API（Tavily / 博查 / Serper / SearXNG）；
 * - 四类动态情报源抓取：search_query / rss_atom / json_api（纯声明式路径提取，零 eval）/ web_watch（正文指纹 diff）；
 * - 所有外链请求统一经 bridge.relay 同源代理，并做 SSRF 私有地址检查。
 */
import type { RelayRequest } from './bridge.ts';
import { clipText, extractTitle, htmlToText } from './htmltext.ts';
import { isPrivateUrl, isTrustedLocalHost } from './plugins.ts';

export type WebSearchProvider = 'builtin_so' | 'builtin_bing' | 'builtin_baidu' | 'tavily' | 'bocha' | 'serper' | 'searxng';

export interface WebSearchConfig {
  provider: WebSearchProvider;
  apiKey: string;
  /** 可选自定义端点（SearXNG 必填，其它 API 源留空用官方默认地址） */
  baseUrl: string;
  /** 单次搜索默认条数（1~15） */
  maxResults: number;
  /** 可选地区/语言提示（如 zh-CN） */
  locale: string;
}

export const DEFAULT_WEB_SEARCH: WebSearchConfig = {
  provider: 'builtin_so',
  apiKey: '',
  baseUrl: '',
  maxResults: 6,
  locale: 'zh-CN',
};

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  site?: string;
  publishedAt?: string;
}

export type WatchSourceKind = 'search_query' | 'rss_atom' | 'json_api' | 'web_watch' | 'browser_watch';

export interface WatchSourceConfig {
  /** search_query 专用 */
  query?: string;
  /** 自动拼接当前年月（如“2026年12月”），避免搜索返回陈年旧闻 */
  freshness?: 'none' | 'month' | 'year';
  /** rss_atom / json_api / web_watch 专用 URL */
  url?: string;
  /** json_api 专用声明式取值路径（如 data.list） */
  itemsPath?: string;
  titlePath?: string;
  urlPath?: string;
  snippetPath?: string;
  timePath?: string;
  /** 可选自定义请求头（脱敏安全键） */
  headers?: Record<string, string>;
}

export interface WatchSourceLike {
  id: string;
  kind: WatchSourceKind;
  title: string;
  config: WatchSourceConfig;
  topicIds: string[];
  lastHash?: string;
}

export interface DiscoveryItem {
  id: string;
  title: string;
  url: string;
  snippet: string;
  site: string;
  publishedAt?: string;
  sourceId: string;
  sourceTitle: string;
  topicIds: string[];
}

export interface WatchFetchOutcome {
  items: DiscoveryItem[];
  nextHash?: string;
  changed?: boolean;
  note?: string;
}

export type RelayFn = (req: RelayRequest) => Promise<Response>;

const SEARCH_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export function simpleHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function extractHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

export function normalizeUrlForDedup(raw: string): string {
  try {
    const u = new URL(raw.trim());
    u.hash = '';
    const dropPrefixes = ['utm_', 'spm', 'from', 'fbclid', 'gclid', 'ref', 'share_'];
    for (const k of [...u.searchParams.keys()]) {
      const lk = k.toLowerCase();
      if (dropPrefixes.some((p) => lk === p || lk.startsWith(p))) u.searchParams.delete(k);
    }
    u.searchParams.sort();
    const s = u.toString();
    return s.endsWith('/') ? s.slice(0, -1) : s;
  } catch {
    return raw.trim();
  }
}

export function titleFingerprint(title: string): string {
  const clean = String(title ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  return clean.slice(0, 64);
}

export function assertSafeHttpUrl(raw: string, trustedLocalHosts: string[] = []): string {
  const url = String(raw ?? '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('仅支持 http/https 网址');
  if (isPrivateUrl(url) && !isTrustedLocalHost(url, trustedLocalHosts)) {
    throw new Error(`安全拦截：不允许访问内网或本机地址（${extractHost(url) || url}）`);
  }
  return url;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(?:nbsp|ensp|emsp|thinsp);/gi, ' ')
    .replace(/&middot;/gi, '·')
    .replace(/&hellip;/gi, '…')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&ldquo;/gi, '“')
    .replace(/&rdquo;/gi, '”')
    .replace(/&lsquo;/gi, '‘')
    .replace(/&rsquo;/gi, '’')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n: string) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

function stripTags(html: string): string {
  return decodeXmlEntities(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function readTextLimited(res: Response, maxBytes = 1_200_000): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        const take = Math.min(value.byteLength, maxBytes - total);
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        total += take;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

/** 安全点号路径取值（支持 a.b.0.c，绝不用 eval / new Function） */
export function getByPath(obj: unknown, path: string): unknown {
  const clean = String(path ?? '').trim();
  if (!clean) return obj;
  let cur: unknown = obj;
  for (const seg of clean.split('.')) {
    if (cur == null) return undefined;
    const key = seg.trim();
    if (!key) continue;
    if (Array.isArray(cur)) {
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** 解析 360 移动搜索 (m.so.com) 结果（中文精准、无 Cookie 降级问题，自动解包 /jump?u= 真实链接） */
export function parseSoHtml(html: string, limit = 8): SearchResultItem[] {
  const out: SearchResultItem[] = [];
  const seen = new Set<string>();
  const blocks = html.split(/(?=<div[^>]*class="[^"]*\bg-card\b[^"]*")/i);
  for (const block of blocks) {
    if (out.length >= limit) break;
    if (!/\bg-card\b/i.test(block.slice(0, 140))) continue;
    const hM = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(block);
    const aM = /<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!aM) continue;
    let url = decodeXmlEntities(aM[1]).trim();
    // 解包 m.so.com/jump?u=... 拿到真实原文 URL
    try {
      const parsed = new URL(url);
      if (parsed.hostname.endsWith('so.com') && parsed.pathname.startsWith('/jump')) {
        const real = parsed.searchParams.get('u');
        if (real && /^https?:\/\//i.test(real)) url = real;
      }
      const host = new URL(url).hostname.toLowerCase();
      // 跳过站内相关推荐页与 360 AI 聚合页
      if (host === 'm.so.com' || host === 'www.so.com' || host === 'so.com' || host === 'ai.so.com') continue;
    } catch {
      continue;
    }
    const title = stripTags(hM ? hM[1] : aM[2]).replace(/\s+(新浪|凤凰网|网易|搜狐|腾讯网|百度百科)$/u, '').trim();
    if (!title || title.length < 6 || /的相关推荐$/.test(title)) continue;
    const norm = normalizeUrlForDedup(url);
    const tfp = titleFingerprint(title);
    if (seen.has(norm) || seen.has(tfp)) continue;
    seen.add(norm);
    seen.add(tfp);
    const pM = /<p[^>]*class="[^"]*(?:summary|g-ellipsis|desc)[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block) || /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const rawSnip = pM ? stripTags(pM[1]) : stripTags(block.replace(hM ? hM[0] : aM[0], ''));
    const snippet = clipText(rawSnip.replace(title, '').trim(), 240);
    out.push({
      title: clipText(title, 120),
      url,
      snippet,
      site: extractHost(url),
    });
  }
  return out;
}

/** 解析 Bing CN HTML 搜索结果 */
export function parseBingHtml(html: string, limit = 8): SearchResultItem[] {
  const out: SearchResultItem[] = [];
  const seen = new Set<string>();
  const blockRe = /<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null && out.length < limit) {
    const block = m[1];
    const linkM = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkM) continue;
    let url = decodeXmlEntities(linkM[1]).trim();
    if (!/^https?:\/\//i.test(url)) continue;
    // 解码 Bing 跳转链接里的 u=a1...（如存在）
    try {
      const parsed = new URL(url);
      if (parsed.hostname.endsWith('bing.com') && parsed.pathname.startsWith('/ck/')) {
        const uParam = parsed.searchParams.get('u');
        if (uParam && uParam.startsWith('a1')) {
          const b64 = uParam.slice(2).replace(/-/g, '+').replace(/_/g, '/');
          const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
          const decoded = atob(padded);
          if (/^https?:\/\//i.test(decoded)) url = decoded;
        }
      }
    } catch {
      /* 保留原链接 */
    }
    const title = stripTags(linkM[2]);
    if (!title) continue;
    const norm = normalizeUrlForDedup(url);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const pM = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block) || /class="b_caption"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
    const snippet = pM ? clipText(stripTags(pM[1]), 240) : '';
    const dateM = /class="news_dt"[^>]*>([\s\S]*?)<\/span>/i.exec(block);
    out.push({
      title: clipText(title, 120),
      url,
      snippet,
      site: extractHost(url),
      ...(dateM ? { publishedAt: stripTags(dateM[1]) } : {}),
    });
  }
  return out;
}

/** 解析百度网页搜索结果 */
export function parseBaiduHtml(html: string, limit = 8): SearchResultItem[] {
  const out: SearchResultItem[] = [];
  const seen = new Set<string>();
  const blockRe = /<div[^>]*class="[^"]*\bresult(?:-op)?\b[^"]*"[^>]*>([\s\S]*?)<\/div>\s*(?=<div[^>]*class="[^"]*\bresult|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null && out.length < limit) {
    const block = m[1];
    const linkM = /<h3[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkM) continue;
    const url = decodeXmlEntities(linkM[1]).trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const title = stripTags(linkM[2]);
    if (!title) continue;
    const key = titleFingerprint(title);
    if (seen.has(key)) continue;
    seen.add(key);
    const bodyText = stripTags(block.replace(linkM[0], ''));
    out.push({
      title: clipText(title, 120),
      url,
      snippet: clipText(bodyText, 240),
      site: extractHost(url),
    });
  }
  // 兜底：若百度结构改版，直接扫 h3 > a
  if (out.length === 0) {
    const h3Re = /<h3[^>]*>[\s\S]*?<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    while ((m = h3Re.exec(html)) !== null && out.length < limit) {
      const url = decodeXmlEntities(m[1]).trim();
      const title = stripTags(m[2]);
      if (!title || title.length < 4) continue;
      const key = titleFingerprint(title);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ title: clipText(title, 120), url, snippet: '', site: extractHost(url) });
    }
  }
  return out;
}

/** 纯 JS 解析 RSS 2.0 / Atom XML */
export function parseRssOrAtom(xml: string, baseUrl = '', limit = 15): SearchResultItem[] {
  const out: SearchResultItem[] = [];
  const seen = new Set<string>();
  const pickTag = (block: string, tag: string): string => {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const m = re.exec(block);
    return m ? stripTags(m[1]) : '';
  };
  const pickAtomLink = (block: string): string => {
    const alt = /<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
    if (alt) return decodeXmlEntities(alt[1]).trim();
    const any = /<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
    if (any) return decodeXmlEntities(any[1]).trim();
    return pickTag(block, 'link');
  };

  const resolveLink = (raw: string): string => {
    const s = raw.trim();
    if (!s) return baseUrl;
    if (/^https?:\/\//i.test(s)) return s;
    if (baseUrl) {
      try {
        return new URL(s, baseUrl).toString();
      } catch {
        return s;
      }
    }
    return s;
  };

  const rssItems = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
  const atomEntries = rssItems.length === 0 ? [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)] : [];
  const blocks = rssItems.length > 0 ? rssItems : atomEntries;

  for (const m of blocks) {
    if (out.length >= limit) break;
    const block = m[1];
    const title = pickTag(block, 'title');
    const url = resolveLink(rssItems.length > 0 ? pickTag(block, 'link') || pickTag(block, 'guid') : pickAtomLink(block));
    if (!title && !url) continue;
    const norm = url ? normalizeUrlForDedup(url) : titleFingerprint(title);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const snippet = clipText(
      pickTag(block, 'description') || pickTag(block, 'summary') || pickTag(block, 'content:encoded') || pickTag(block, 'content'),
      260,
    );
    const publishedAt =
      pickTag(block, 'pubDate') || pickTag(block, 'published') || pickTag(block, 'updated') || pickTag(block, 'dc:date') || undefined;
    out.push({
      title: clipText(title || url, 140),
      url,
      snippet,
      site: extractHost(url || baseUrl),
      ...(publishedAt ? { publishedAt } : {}),
    });
  }
  return out;
}

/** 从 JSON 响应中按声明式路径抽取条目（零 eval） */
export function extractJsonItems(data: unknown, cfg: WatchSourceConfig, fallbackUrl = '', limit = 15): SearchResultItem[] {
  const arr = cfg.itemsPath ? getByPath(data, cfg.itemsPath) : data;
  if (!Array.isArray(arr)) return [];
  const titlePath = cfg.titlePath?.trim() || 'title';
  const urlPath = cfg.urlPath?.trim() || 'url';
  const snippetPath = cfg.snippetPath?.trim() || 'summary';
  const timePath = cfg.timePath?.trim() || 'publishedAt';

  const out: SearchResultItem[] = [];
  for (const row of arr) {
    if (out.length >= limit) break;
    if (!row || typeof row !== 'object') continue;
    const titleVal = getByPath(row, titlePath) ?? getByPath(row, 'name') ?? getByPath(row, 'text');
    const title = typeof titleVal === 'string' || typeof titleVal === 'number' ? String(titleVal).trim() : '';
    if (!title) continue;
    const urlVal = getByPath(row, urlPath) ?? getByPath(row, 'link') ?? getByPath(row, 'href');
    let url = typeof urlVal === 'string' ? urlVal.trim() : '';
    if (url && !/^https?:\/\//i.test(url) && fallbackUrl) {
      try {
        url = new URL(url, fallbackUrl).toString();
      } catch {
        /* 保持原样 */
      }
    }
    const snipVal = getByPath(row, snippetPath) ?? getByPath(row, 'desc') ?? getByPath(row, 'content') ?? getByPath(row, 'excerpt');
    const snippet = typeof snipVal === 'string' ? clipText(stripTags(snipVal), 260) : '';
    const timeVal = getByPath(row, timePath) ?? getByPath(row, 'time') ?? getByPath(row, 'created_at');
    const publishedAt = typeof timeVal === 'string' || typeof timeVal === 'number' ? String(timeVal) : undefined;
    out.push({
      title: clipText(title, 140),
      url: url || fallbackUrl,
      snippet,
      site: extractHost(url || fallbackUrl),
      ...(publishedAt ? { publishedAt } : {}),
    });
  }
  return out;
}

export interface RunSearchOptions {
  maxResults?: number;
  timeoutMs?: number;
  trustedLocalHosts?: string[];
  signal?: AbortSignal;
}

/** 显式按配置的搜索引擎执行一次联网搜索（不做静默失败重试或暗中切引擎） */
export async function runWebSearch(
  relay: RelayFn,
  config: WebSearchConfig,
  query: string,
  opts: RunSearchOptions = {},
): Promise<SearchResultItem[]> {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('搜索关键词不能为空');
  const limit = Math.min(15, Math.max(1, Math.round(opts.maxResults ?? config.maxResults ?? 6)));
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const trusted = opts.trustedLocalHosts ?? [];

  if (config.provider === 'tavily') {
    if (!config.apiKey.trim()) throw new Error('Tavily 搜索需要配置 API Key（设置 → 能力 → 联网搜索）');
    const url = assertSafeHttpUrl(config.baseUrl.trim() || 'https://api.tavily.com/search', trusted);
    const res = await relay({
      url,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        api_key: config.apiKey.trim(),
        query: q,
        max_results: limit,
        search_depth: 'basic',
        include_answer: false,
      }),
      timeoutMs,
      signal: opts.signal,
    });
    if (!res.ok) throw new Error(`Tavily 搜索失败（HTTP ${res.status}）`);
    const data = JSON.parse(await readTextLimited(res)) as { results?: Array<Record<string, unknown>> };
    return (Array.isArray(data.results) ? data.results : []).slice(0, limit).map((it) => ({
      title: clipText(String(it.title ?? ''), 140),
      url: String(it.url ?? ''),
      snippet: clipText(String(it.content ?? ''), 280),
      site: extractHost(String(it.url ?? '')),
      ...(typeof it.published_date === 'string' && it.published_date ? { publishedAt: it.published_date } : {}),
    })).filter((x) => x.title && x.url);
  }

  if (config.provider === 'bocha') {
    if (!config.apiKey.trim()) throw new Error('博查搜索需要配置 API Key（设置 → 能力 → 联网搜索）');
    const url = assertSafeHttpUrl(config.baseUrl.trim() || 'https://api.bochaai.com/v1/web-search', trusted);
    const res = await relay({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${config.apiKey.trim()}`,
      },
      body: JSON.stringify({ query: q, count: limit, summary: true }),
      timeoutMs,
      signal: opts.signal,
    });
    if (!res.ok) throw new Error(`博查搜索失败（HTTP ${res.status}）`);
    const data = JSON.parse(await readTextLimited(res)) as {
      data?: { webPages?: { value?: Array<Record<string, unknown>> } };
      webPages?: { value?: Array<Record<string, unknown>> };
    };
    const list = data.data?.webPages?.value ?? data.webPages?.value ?? [];
    return list.slice(0, limit).map((it) => ({
      title: clipText(String(it.name ?? it.title ?? ''), 140),
      url: String(it.url ?? ''),
      snippet: clipText(String(it.summary ?? it.snippet ?? ''), 280),
      site: String(it.siteName ?? '') || extractHost(String(it.url ?? '')),
      ...(typeof it.datePublished === 'string' && it.datePublished ? { publishedAt: it.datePublished } : {}),
    })).filter((x) => x.title && x.url);
  }

  if (config.provider === 'serper') {
    if (!config.apiKey.trim()) throw new Error('Serper 搜索需要配置 API Key（设置 → 能力 → 联网搜索）');
    const url = assertSafeHttpUrl(config.baseUrl.trim() || 'https://google.serper.dev/search', trusted);
    const res = await relay({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-API-KEY': config.apiKey.trim(),
      },
      body: JSON.stringify({ q, num: limit, hl: config.locale || 'zh-CN' }),
      timeoutMs,
      signal: opts.signal,
    });
    if (!res.ok) throw new Error(`Serper 搜索失败（HTTP ${res.status}）`);
    const data = JSON.parse(await readTextLimited(res)) as { organic?: Array<Record<string, unknown>> };
    return (Array.isArray(data.organic) ? data.organic : []).slice(0, limit).map((it) => ({
      title: clipText(String(it.title ?? ''), 140),
      url: String(it.link ?? ''),
      snippet: clipText(String(it.snippet ?? ''), 280),
      site: extractHost(String(it.link ?? '')),
      ...(typeof it.date === 'string' && it.date ? { publishedAt: it.date } : {}),
    })).filter((x) => x.title && x.url);
  }

  if (config.provider === 'searxng') {
    const base = config.baseUrl.trim().replace(/\/+$/, '');
    if (!base) throw new Error('SearXNG 搜索需要填写自建实例地址（设置 → 能力 → 联网搜索）');
    const url = assertSafeHttpUrl(`${base}/search?q=${encodeURIComponent(q)}&format=json&language=${encodeURIComponent(config.locale || 'zh-CN')}`, trusted);
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': SEARCH_UA };
    if (config.apiKey.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`;
    const res = await relay({ url, method: 'GET', headers, timeoutMs, signal: opts.signal });
    if (!res.ok) throw new Error(`SearXNG 搜索失败（HTTP ${res.status}）`);
    const data = JSON.parse(await readTextLimited(res)) as { results?: Array<Record<string, unknown>> };
    return (Array.isArray(data.results) ? data.results : []).slice(0, limit).map((it) => ({
      title: clipText(String(it.title ?? ''), 140),
      url: String(it.url ?? ''),
      snippet: clipText(String(it.content ?? ''), 280),
      site: extractHost(String(it.url ?? '')),
      ...(typeof it.publishedDate === 'string' && it.publishedDate ? { publishedAt: it.publishedDate } : {}),
    })).filter((x) => x.title && x.url);
  }

  if (config.provider === 'builtin_baidu') {
    const url = `https://www.baidu.com/s?wd=${encodeURIComponent(q)}&rn=${limit}`;
    const res = await relay({
      url,
      method: 'GET',
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        'User-Agent': SEARCH_UA,
      },
      timeoutMs,
      signal: opts.signal,
    });
    if (!res.ok) throw new Error(`百度搜索返回 HTTP ${res.status}`);
    const html = await readTextLimited(res);
    return parseBaiduHtml(html, limit);
  }

  if (config.provider === 'builtin_bing') {
    const url = `https://cn.bing.com/search?q=${encodeURIComponent(q)}&count=${limit}&mkt=${encodeURIComponent(config.locale || 'zh-CN')}`;
    const res = await relay({
      url,
      method: 'GET',
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'User-Agent': SEARCH_UA,
      },
      timeoutMs,
      signal: opts.signal,
    });
    if (!res.ok) throw new Error(`Bing 搜索返回 HTTP ${res.status}`);
    const html = await readTextLimited(res);
    return parseBingHtml(html, limit);
  }

  // 默认 builtin_so：360 移动搜索（中文多关键词精准、无需 Cookie）
  const mobileUa =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
  const url = `https://m.so.com/s?q=${encodeURIComponent(q)}`;
  const res = await relay({
    url,
    method: 'GET',
    headers: {
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'User-Agent': mobileUa,
    },
    timeoutMs,
    signal: opts.signal,
  });
  if (!res.ok) throw new Error(`360 搜索返回 HTTP ${res.status}`);
  const html = await readTextLimited(res);
  if (html.length < 10_000 && /安全验证|验证码|antispider/i.test(html)) {
    throw new Error('360 搜索触发频控验证，建议在「设置 → 能力 → 联网搜索」配置博查/Tavily API Key 或稍后再试');
  }
  return parseSoHtml(html, limit);
}

export function buildFreshQuery(rawQuery: string, freshness: WatchSourceConfig['freshness'] = 'month', now = new Date()): string {
  const q = rawQuery.trim();
  if (!q || freshness === 'none') return q;
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1);
  if (freshness === 'year') {
    return q.includes(year) ? q : `${q} ${year}`;
  }
  const ym = `${year}年${month}月`;
  if (q.includes(year) && (q.includes(`${month}月`) || q.includes(`-${month.padStart(2, '0')}`))) return q;
  return `${q} ${ym}`;
}

/** 抓取单个动态情报源（统一走 relay + SSRF 守卫，支持 browser_watch 离屏轻浏览器） */
export async function fetchWatchSource(
  relay: RelayFn,
  source: WatchSourceLike,
  searchConfig: WebSearchConfig,
  opts: {
    timeoutMs?: number;
    maxItems?: number;
    trustedLocalHosts?: string[];
    signal?: AbortSignal;
    now?: Date;
    browserExtract?: (url: string) => Promise<{ title?: string; text: string }>;
  } = {},
): Promise<WatchFetchOutcome> {
  const limit = Math.min(15, Math.max(1, opts.maxItems ?? 6));
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const trusted = opts.trustedLocalHosts ?? [];

  if (source.kind === 'search_query') {
    const baseQuery = String(source.config.query ?? '').trim();
    if (!baseQuery) throw new Error(`搜索源「${source.title}」缺少 query`);
    const finalQuery = buildFreshQuery(baseQuery, source.config.freshness ?? 'month', opts.now ?? new Date());
    const results = await runWebSearch(relay, searchConfig, finalQuery, {
      maxResults: limit,
      timeoutMs,
      trustedLocalHosts: trusted,
      signal: opts.signal,
    });
    return {
      items: results.map((r) => ({
        id: `d_${simpleHash(normalizeUrlForDedup(r.url) + '|' + titleFingerprint(r.title))}`,
        title: r.title,
        url: r.url,
        snippet: r.snippet,
        site: r.site || extractHost(r.url),
        publishedAt: r.publishedAt,
        sourceId: source.id,
        sourceTitle: source.title,
        topicIds: [...source.topicIds],
      })),
      note: `搜索「${finalQuery}」命中 ${results.length} 条`,
    };
  }

  const targetUrl = assertSafeHttpUrl(String(source.config.url ?? ''), trusted);
  const customHeaders: Record<string, string> = {
    'User-Agent': SEARCH_UA,
    'Accept-Language': 'zh-CN,zh;q=0.9',
    ...(source.config.headers ?? {}),
  };

  if (source.kind === 'rss_atom') {
    const res = await relay({
      url: targetUrl,
      method: 'GET',
      headers: { Accept: 'application/rss+xml,application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.8', ...customHeaders },
      timeoutMs,
      signal: opts.signal,
    });
    if (!res.ok) throw new Error(`RSS 源返回 HTTP ${res.status}`);
    const xml = await readTextLimited(res);
    const items = parseRssOrAtom(xml, targetUrl, limit);
    return {
      items: items.map((r) => ({
        id: `d_${simpleHash(normalizeUrlForDedup(r.url) + '|' + titleFingerprint(r.title))}`,
        title: r.title,
        url: r.url,
        snippet: r.snippet,
        site: r.site || extractHost(r.url || targetUrl),
        publishedAt: r.publishedAt,
        sourceId: source.id,
        sourceTitle: source.title,
        topicIds: [...source.topicIds],
      })),
      note: `RSS 获取 ${items.length} 条`,
    };
  }

  if (source.kind === 'json_api') {
    const res = await relay({
      url: targetUrl,
      method: 'GET',
      headers: { Accept: 'application/json,text/plain;q=0.8,*/*;q=0.5', ...customHeaders },
      timeoutMs,
      signal: opts.signal,
    });
    if (!res.ok) throw new Error(`JSON 源返回 HTTP ${res.status}`);
    const raw = await readTextLimited(res);
    const data = JSON.parse(raw);
    const items = extractJsonItems(data, source.config, targetUrl, limit);
    return {
      items: items.map((r) => ({
        id: `d_${simpleHash(normalizeUrlForDedup(r.url) + '|' + titleFingerprint(r.title))}`,
        title: r.title,
        url: r.url,
        snippet: r.snippet,
        site: r.site || extractHost(r.url || targetUrl),
        publishedAt: r.publishedAt,
        sourceId: source.id,
        sourceTitle: source.title,
        topicIds: [...source.topicIds],
      })),
      note: `JSON API 获取 ${items.length} 条`,
    };
  }

  // browser_watch：使用内置轻浏览器离屏静默加载现代 JS/SPA 页面并做内容指纹 diff
  if (source.kind === 'browser_watch' && opts.browserExtract) {
    const ext = await opts.browserExtract(targetUrl);
    const title = (ext.title || '').trim() || source.title;
    const plain = clipText(String(ext.text ?? '').replace(/\s+/g, ' ').trim(), 6_000);
    if (!plain) return { items: [], note: '后台浏览器未提取到正文' };
    const nextHash = simpleHash(plain);
    const changed = !source.lastHash || source.lastHash !== nextHash;
    if (!changed) return { items: [], nextHash, changed: false, note: '页面内容无变化' };
    return {
      items: [
        {
          id: `d_${simpleHash(targetUrl + '|' + nextHash)}`,
          title: clipText(title, 140),
          url: targetUrl,
          snippet: clipText(plain, 320),
          site: extractHost(targetUrl),
          sourceId: source.id,
          sourceTitle: source.title,
          topicIds: [...source.topicIds],
        },
      ],
      nextHash,
      changed: true,
      note: source.lastHash ? '后台浏览器检测到页面更新' : '后台浏览器首次抓取正文',
    };
  }

  // web_watch（以及 browser_watch 无浏览器环境时的降级）：网页正文指纹变动检测
  const res = await relay({
    url: targetUrl,
    method: 'GET',
    headers: { Accept: 'text/html,text/plain;q=0.9,*/*;q=0.8', ...customHeaders },
    timeoutMs,
    signal: opts.signal,
  });
  if (!res.ok) throw new Error(`网页监控返回 HTTP ${res.status}`);
  const body = await readTextLimited(res);
  const title = extractTitle(body) || source.title;
  const plain = htmlToText(body, 6_000);
  const nextHash = simpleHash(plain.replace(/\s+/g, ' ').trim());
  const changed = !source.lastHash || source.lastHash !== nextHash;
  if (!changed) {
    return { items: [], nextHash, changed: false, note: '页面内容无变化' };
  }
  return {
    items: [
      {
        id: `d_${simpleHash(targetUrl + '|' + nextHash)}`,
        title: clipText(title, 140),
        url: targetUrl,
        snippet: clipText(plain, 320),
        site: extractHost(targetUrl),
        sourceId: source.id,
        sourceTitle: source.title,
        topicIds: [...source.topicIds],
      },
    ],
    nextHash,
    changed: true,
    note: source.lastHash ? '检测到网页内容更新' : '首次抓取网页内容',
  };
}

export function formatSearchResultsForTool(query: string, items: SearchResultItem[], provider: WebSearchProvider): string {
  if (!items.length) return `搜索「${query}」没有找到有效结果（当前引擎：${provider}）。`;
  const lines = [`联网搜索「${query}」共 ${items.length} 条（引擎：${provider}）：`];
  items.forEach((it, idx) => {
    lines.push(`${idx + 1}. ${it.title}${it.publishedAt ? ` [${it.publishedAt}]` : ''}`);
    lines.push(`   链接：${it.url}`);
    if (it.snippet) lines.push(`   摘要：${it.snippet}`);
  });
  return lines.join('\n');
}

// ---------- 全网实时热榜雷达（hot_radar：10 路实测免 Key 公开源） ----------

export type HotRadarCategory = 'all' | 'policy' | 'hot' | 'fun' | 'tech' | 'finance';

export interface HotRadarItem {
  id: string;
  category: Exclude<HotRadarCategory, 'all'>;
  source: string;
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
}

export interface HotRadarResult {
  items: HotRadarItem[];
  sourceStats: Array<{ source: string; ok: boolean; count: number; error?: string }>;
}

interface RadarSourceDef {
  id: string;
  name: string;
  category: Exclude<HotRadarCategory, 'all'>;
  url: string;
  referer?: string;
  parse: (raw: string) => Array<{ title: string; url: string; snippet?: string; publishedAt?: string }>;
}

const HOT_RADAR_SOURCES: RadarSourceDef[] = [
  {
    id: 'gov_policy',
    name: '中国政府网政策',
    category: 'policy',
    url: 'https://www.gov.cn/pushinfo/v150203/pushinfo.json',
    parse: (raw) => {
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr.slice(0, 6).map((x: Record<string, unknown>) => ({
        title: String(x.title ?? '').trim(),
        url: String(x.link ?? '').trim(),
        snippet: String(x.description ?? '').trim(),
        publishedAt: String(x.pubDate ?? '').trim() || undefined,
      }));
    },
  },
  {
    id: 'baidu_hot',
    name: '百度实时热搜',
    category: 'hot',
    url: 'https://top.baidu.com/api/board?platform=wise&tab=realtime',
    parse: (raw) => {
      const j = JSON.parse(raw) as { data?: { cards?: Array<{ content?: Array<{ content?: Array<Record<string, unknown>> }> }> } };
      const list = j?.data?.cards?.[0]?.content?.[0]?.content ?? [];
      return list.slice(0, 6).map((x) => ({
        title: String(x.word ?? x.query ?? '').trim(),
        url: String(x.url ?? x.rawUrl ?? '').trim(),
        snippet: String(x.desc ?? '').trim(),
      }));
    },
  },
  {
    id: 'toutiao_hot',
    name: '今日头条热榜',
    category: 'hot',
    url: 'https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc',
    parse: (raw) => {
      const j = JSON.parse(raw) as { data?: Array<Record<string, unknown>> };
      return (Array.isArray(j?.data) ? j.data : []).slice(0, 6).map((x) => ({
        title: String(x.Title ?? '').trim(),
        url: String(x.Url ?? '').trim(),
        snippet: String(x.LabelDesc ?? '').trim(),
      }));
    },
  },
  {
    id: 'thepaper_hot',
    name: '澎湃热榜',
    category: 'hot',
    url: 'https://cache.thepaper.cn/contentapi/wwwIndex/rightSidebar',
    parse: (raw) => {
      const j = JSON.parse(raw) as { data?: { hotNews?: Array<Record<string, unknown>> } };
      const list = j?.data?.hotNews ?? [];
      return list.slice(0, 6).map((x) => ({
        title: String(x.name ?? '').trim(),
        url: x.contId ? `https://www.thepaper.cn/newsDetail_forward_${String(x.contId)}` : 'https://www.thepaper.cn',
        snippet: String(x.nodeInfo && typeof x.nodeInfo === 'object' ? (x.nodeInfo as Record<string, unknown>).name ?? '' : ''),
      }));
    },
  },
  {
    id: 'bilibili_hot',
    name: 'B站热门',
    category: 'fun',
    url: 'https://api.bilibili.com/x/web-interface/popular?ps=6&pn=1',
    referer: 'https://www.bilibili.com/',
    parse: (raw) => {
      const j = JSON.parse(raw) as { data?: { list?: Array<Record<string, unknown>> } };
      const list = j?.data?.list ?? [];
      return list.slice(0, 6).map((x) => ({
        title: String(x.title ?? '').trim(),
        url: x.bvid ? `https://www.bilibili.com/video/${String(x.bvid)}` : 'https://www.bilibili.com',
        snippet: clipText(String(x.desc ?? '').trim(), 120),
      }));
    },
  },
  {
    id: 'zhihu_daily',
    name: '知乎日报',
    category: 'fun',
    url: 'https://news-at.zhihu.com/api/4/news/latest',
    parse: (raw) => {
      const j = JSON.parse(raw) as { stories?: Array<Record<string, unknown>> };
      return (Array.isArray(j?.stories) ? j.stories : []).slice(0, 6).map((x) => ({
        title: String(x.title ?? '').trim(),
        url: String(x.url ?? '').trim(),
        snippet: String(x.hint ?? '').trim(),
      }));
    },
  },
  {
    id: 'douban_movie',
    name: '豆瓣热映',
    category: 'fun',
    url: 'https://m.douban.com/rexxar/api/v2/subject_collection/movie_showing/items?start=0&count=6',
    referer: 'https://m.douban.com/',
    parse: (raw) => {
      const j = JSON.parse(raw) as { subject_collection_items?: Array<Record<string, unknown>> };
      return (Array.isArray(j?.subject_collection_items) ? j.subject_collection_items : []).slice(0, 6).map((x) => ({
        title: `电影热映：《${String(x.title ?? '').trim()}》`,
        url: String(x.url ?? 'https://movie.douban.com').trim(),
        snippet: String(x.card_subtitle ?? '').trim(),
      }));
    },
  },
  {
    id: 'sspai_rss',
    name: '少数派',
    category: 'tech',
    url: 'https://sspai.com/feed',
    parse: (raw) => parseRssOrAtom(raw, 'https://sspai.com', 5),
  },
  {
    id: 'ithome_rss',
    name: 'IT之家',
    category: 'tech',
    url: 'https://www.ithome.com/rss/',
    parse: (raw) => parseRssOrAtom(raw, 'https://www.ithome.com', 5),
  },
  {
    id: 'sina_finance',
    name: '新浪7x24财经',
    category: 'finance',
    url: 'https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=6&zhibo_id=152',
    parse: (raw) => {
      const j = JSON.parse(raw) as { result?: { data?: { feed?: { list?: Array<Record<string, unknown>> } } } };
      const list = j?.result?.data?.feed?.list ?? [];
      return list.slice(0, 6).map((x) => {
        const text = stripTags(String(x.rich_text ?? ''));
        return {
          title: clipText(text, 72),
          url: String(x.docurl ?? 'https://finance.sina.com.cn/7x24/').trim(),
          snippet: clipText(text, 180),
          publishedAt: String(x.create_time ?? '').trim() || undefined,
        };
      });
    },
  },
];

/** 并发扫全网实时热榜雷达（容忍单源超时/失败，去重并均衡返回多源条目） */
export async function fetchHotRadar(
  relay: RelayFn,
  opts: { category?: HotRadarCategory; perSource?: number; maxTotal?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<HotRadarResult> {
  const category = opts.category ?? 'all';
  const perSource = Math.min(8, Math.max(1, opts.perSource ?? 4));
  const maxTotal = Math.min(40, Math.max(4, opts.maxTotal ?? 20));
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const mobileUa =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

  const picked = category === 'all' ? HOT_RADAR_SOURCES : HOT_RADAR_SOURCES.filter((s) => s.category === category);
  const buckets: HotRadarItem[][] = [];
  const sourceStats: HotRadarResult['sourceStats'] = [];

  await Promise.all(
    picked.map(async (src) => {
      try {
        const res = await relay({
          url: src.url,
          method: 'GET',
          headers: {
            Accept: 'application/json,application/rss+xml,application/xml,text/plain;q=0.8,*/*;q=0.5',
            'Accept-Language': 'zh-CN,zh;q=0.9',
            'User-Agent': mobileUa,
            ...(src.referer ? { Referer: src.referer } : {}),
          },
          timeoutMs,
          signal: opts.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = await readTextLimited(res, 600_000);
        const rows = src
          .parse(raw)
          .filter((r) => r.title && r.title.length >= 4 && r.url)
          .slice(0, perSource)
          .map((r) => ({
            id: `hr_${simpleHash(normalizeUrlForDedup(r.url) + '|' + titleFingerprint(r.title))}`,
            category: src.category,
            source: src.name,
            title: clipText(r.title, 120),
            url: r.url,
            snippet: clipText(r.snippet ?? '', 180),
            publishedAt: r.publishedAt,
          }));
        buckets.push(rows);
        sourceStats.push({ source: src.name, ok: true, count: rows.length });
      } catch (e) {
        sourceStats.push({ source: src.name, ok: false, count: 0, error: e instanceof Error ? e.message : String(e) });
      }
    }),
  );

  // 轮询交错合并，保证多源多样性且去重
  const seen = new Set<string>();
  const merged: HotRadarItem[] = [];
  for (let round = 0; round < perSource && merged.length < maxTotal; round++) {
    for (const b of buckets) {
      const it = b[round];
      if (!it) continue;
      const fp = titleFingerprint(it.title);
      if (seen.has(fp)) continue;
      seen.add(fp);
      merged.push(it);
      if (merged.length >= maxTotal) break;
    }
  }
  return { items: merged, sourceStats };
}

export function formatHotRadarForTool(category: HotRadarCategory, res: HotRadarResult): string {
  const okCount = res.sourceStats.filter((s) => s.ok).length;
  if (!res.items.length) {
    return `全网雷达（分类：${category}）未拉到有效条目（${okCount}/${res.sourceStats.length} 源连通）。`;
  }
  const lines = [`全网实时热榜雷达（分类：${category}，连通 ${okCount}/${res.sourceStats.length} 源，共 ${res.items.length} 条）：`];
  res.items.forEach((it, idx) => {
    lines.push(`${idx + 1}. [${it.source}] ${it.title}${it.publishedAt ? ` (${it.publishedAt})` : ''}`);
    lines.push(`   链接：${it.url}`);
    if (it.snippet && it.snippet !== it.title) lines.push(`   摘要：${it.snippet}`);
  });
  return lines.join('\n');
}

export interface BatchFetchEntry {
  url: string;
  ok: boolean;
  title?: string;
  text?: string;
  error?: string;
}

/** 并发精读最多 4 个网页正文（统一过 SSRF 检查与 HTML 清洗） */
export async function webFetchBatch(
  relay: RelayFn,
  urls: string[],
  opts: { maxCharsPerPage?: number; timeoutMs?: number; trustedLocalHosts?: string[]; signal?: AbortSignal } = {},
): Promise<BatchFetchEntry[]> {
  const cleanUrls = [...new Set(urls.map((u) => String(u ?? '').trim()).filter(Boolean))].slice(0, 4);
  const maxChars = Math.min(8_000, Math.max(400, opts.maxCharsPerPage ?? 3_200));
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const trusted = opts.trustedLocalHosts ?? [];

  return Promise.all(
    cleanUrls.map(async (rawUrl): Promise<BatchFetchEntry> => {
      try {
        const safeUrl = assertSafeHttpUrl(rawUrl, trusted);
        const res = await relay({
          url: safeUrl,
          method: 'GET',
          headers: {
            Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9',
            'User-Agent': SEARCH_UA,
          },
          timeoutMs,
          signal: opts.signal,
        });
        if (!res.ok) return { url: safeUrl, ok: false, error: `HTTP ${res.status}` };
        const body = await readTextLimited(res, 900_000);
        const ctype = (res.headers.get('content-type') || '').toLowerCase();
        if (ctype.includes('html') || /^\s*<!doctype|^\s*<html/i.test(body)) {
          const title = extractTitle(body) || extractHost(safeUrl);
          return { url: safeUrl, ok: true, title, text: htmlToText(body, maxChars) };
        }
        return { url: safeUrl, ok: true, title: extractHost(safeUrl), text: clipText(body.trim(), maxChars) };
      } catch (e) {
        return { url: rawUrl, ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }),
  );
}

export function formatBatchFetchForTool(entries: BatchFetchEntry[]): string {
  if (!entries.length) return '未提供有效网址。';
  return entries
    .map((e, i) =>
      e.ok
        ? `【${i + 1}】《${e.title || e.url}》\n链接：${e.url}\n${e.text || '（无正文）'}`
        : `【${i + 1}】抓取失败（${e.url}）：${e.error}`,
    )
    .join('\n\n---\n\n');
}
