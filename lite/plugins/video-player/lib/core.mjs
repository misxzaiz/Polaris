/**
 * video-player 纯逻辑库：链接识别 + 播放策略 + 直链探测。
 * 不依赖浏览器/Node 专属 API（fetch 由全局提供，便于单测 mock）。
 *
 * 播放形态（零媒体转发）：
 * - native：mp4/webm/mov/mkv 直链，<video> 原生播；
 * - hls：m3u8 直链，hls.js 接管 MSE；
 * - iframe：B站走官方 player.bilibili.com 嵌入（不解析视频流）；
 * - error：不认识的输入，明确报错不猜。
 */

/** B站视频页/裸号解析（与 bilibili-player 同一套规则，独立实现避免跨插件依赖） */
const BV_RE = /^BV[0-9A-Za-z]{10}$/;
const AV_RE = /^av(\d+)$/i;
const APP_SCHEME_RE = /^bilibili:\/\/video\/(BV[0-9A-Za-z]{10})/i;
const VIDEO_PATH_RE = /\/video\/(BV[0-9A-Za-z]{10}|av\d+)/i;
const BILI_HOST_RE = /(^|\.)bilibili\.com$/i;
const SHORT_RE = /^(?:https?:\/\/)?b23\.tv\//i;

/** 直链扩展名 → 播放格式 */
const FILE_EXT_FORMAT = {
  mp4: 'mp4', m4v: 'mp4', webm: 'webm', mov: 'mov', mkv: 'mkv', m3u8: 'hls',
};

function parsePage(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/**
 * 任意输入 → 结构化描述：
 * - { type:'file', url, format: 'mp4'|'webm'|'mov'|'mkv'|'hls' } 直链
 * - { type:'bilibili', bvid?, avid?, page } B站（含裸号/协议链接）
 * - { type:'bilibili-short', url } b23.tv 短链（服务端跟随 302）
 * - { type:'unknown' } 识别不了（YouTube 等）
 * - null：连 URL 都不是
 */
export function normalizeVideoInput(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;

  // b23.tv 短链
  if (SHORT_RE.test(raw)) return { type: 'bilibili-short', url: raw };

  // bilibili://video/BVxxx
  const app = APP_SCHEME_RE.exec(raw);
  if (app) return { type: 'bilibili', bvid: app[1].startsWith('bv') ? 'BV' + app[1].slice(2) : app[1], page: 1 };

  // http(s)
  if (/^https?:\/\//i.test(raw)) {
    let u;
    try { u = new URL(raw); } catch { return null; }

    // B站视频页
    if (BILI_HOST_RE.test(u.hostname)) {
      const m = VIDEO_PATH_RE.exec(u.pathname);
      if (m) {
        const id = m[1];
        const page = parsePage(u.searchParams.get('p'));
        return id.toLowerCase().startsWith('av')
          ? { type: 'bilibili', avid: Number(id.slice(2)), page }
          : { type: 'bilibili', bvid: id, page };
      }
      return { type: 'unknown' };
    }

    // 直链：路径扩展名判定（含 .m3u8?token= 这类带 query 的形态）
    const m = /\.([a-z0-9]+)(?:\?|$)/i.exec(u.pathname);
    const ext = m ? m[1].toLowerCase() : '';
    const format = FILE_EXT_FORMAT[ext];
    if (format) return { type: 'file', url: raw, format };

    return { type: 'unknown' };
  }

  // 裸号：BVxxx / av123 / 纯数字
  if (BV_RE.test(raw)) return { type: 'bilibili', bvid: raw, page: 1 };
  const av = AV_RE.exec(raw);
  if (av) { const n = Number(av[1]); return n > 0 ? { type: 'bilibili', avid: n, page: 1 } : null; }
  if (/^\d+$/.test(raw)) { const n = Number(raw); return n > 0 ? { type: 'bilibili', avid: n, page: 1 } : null; }

  return null;
}

/**
 * 播放策略：结构化输入 → { mode, url?, format?, reason? }。
 * iframe 的 url 是官方嵌入页（零媒体转发）；native/hls 的 url 是媒体直链。
 */
export function buildPlayback(input) {
  if (!input || typeof input !== 'object') return { mode: 'error', reason: 'unsupported' };

  if (input.type === 'file') {
    return { mode: input.format === 'hls' ? 'hls' : 'native', url: input.url, format: input.format };
  }

  if (input.type === 'bilibili') {
    const p = Number.isInteger(input.page) && input.page >= 1 ? input.page : 1;
    const idParam = input.bvid ? `bvid=${encodeURIComponent(input.bvid)}` : `aid=${Number(input.avid)}`;
    return {
      mode: 'iframe',
      url: `https://player.bilibili.com/player.html?${idParam}&page=${p}&high_quality=1&autoplay=0&danmaku=1`,
      format: 'bilibili',
    };
  }

  return { mode: 'error', reason: 'unsupported' };
}

/**
 * 直链可用性探测：HEAD 优先（省流量），403/405/501（不支持 HEAD）降级 GET。
 * 返回 { ok: true, status } 或 { ok: false, reason }。网络异常不抛出。
 */
export async function probeVideoUrl(url) {
  const tryOnce = async (method) => {
    try {
      const r = await fetch(url, { method, headers: { Range: 'bytes=0-0' } });
      if (r.ok || r.status === 206) return { ok: true, status: r.status };
      return { ok: false, status: r.status, reason: `HTTP ${r.status}` };
    } catch (e) {
      return { ok: false, status: 0, reason: e?.message ?? String(e) };
    }
  };
  const head = await tryOnce('HEAD');
  if (head.ok) return head;
  // 403/405/501 常见于「服务器不支持 HEAD 或禁了 Range 探测」，降级 GET 复核
  if ([403, 405, 501].includes(head.status)) {
    const get = await tryOnce('GET');
    if (get.ok) return get;
    return { ok: false, reason: get.reason ?? head.reason };
  }
  return { ok: false, reason: head.reason };
}

/** b23.tv 短链跟随（服务端 fetch，浏览器有 CORS 限制做不了） */
export async function resolveShortLink(url) {
  try {
    const resp = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36', Referer: 'https://www.bilibili.com/' },
    });
    return resp.url || null;
  } catch {
    return null;
  }
}
