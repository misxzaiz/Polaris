/**
 * media-inbox 插件的服务端半边：临时文件（附件收件箱）管理面板。
 *
 * 背景：agent-runner persistAttachments 把对话附件落盘 dataDir/media/inbox/年-月/日/，
 * 永不自动清理（设计如此，用户在面板自行处理）——本插件就是那个「面板」。
 *
 * 端点（cookie/本地 Bearer 门禁，与 image-push 同一纪律）：
 *   GET    /api/media-inbox/list?offset&limit  分页清单（递归扫 inbox，含 size/mtime/rel/count/hasMore）
 *   GET    /api/media-inbox/file?path=...[&thumb=1]  文件直出；图片加 thumb=1 走服务端
 *          sharp 缩略（~320px JPEG，缓存 .thumbs/，按 mtime 失效）——列表用小图省带宽
 *   GET    /api/media-inbox/preview?path=... 文本前 4KB（面板内联预览）
 *   DELETE /api/media-inbox/file?path=...   删除单个文件（校验在 inbox 根内 + 白名单字符）
 *   POST   /api/media-inbox/purge          { days } 删除 N 天前的全部文件
 *
 * 设计要点：
 * - path 一律服务端拼（inbox 根 + 白名单字符集），拒绝绝对路径与 ..——天然防穿越。
 * - 删除只删常规文件，不递归删目录；目录本身留空壳（无害）。
 * - 直出支持图片/文本 mime；其他类型走下载（application/octet-stream）。
 * - 分页 + 缩略图（2026-11-29 复审定稿）：列表默认 50 条/页，图片列表缩略图
 *   走服务端 sharp 压缩（原图可能几 MB → 缩略 ~15KB，流量 1%）；点开预览才拉原图。
 * - sharp 用动态 import 惰性加载，未安装/失败时降级原图直出（插件不因缺依赖崩）。
 */
import { existsSync, readdirSync, statSync, createReadStream, unlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';

/** inbox 根（<dataDir>/media/inbox） */
function inboxRoot(dataDir) {
  return resolve(dataDir, 'media', 'inbox');
}

/** 相对路径白名单字符集（agent-runner persistAttachments 的落盘命名决定）：
 *  年-月/日/stem_sid.ext —— stem 是用户文件名净化后（中文/字母/数字/下划线/连字符/点） */
const REL_RE = /^\d{4}-\d{2}\/\d{2}\/[A-Za-z0-9_\u4e00-\u9fa5.\- ]+$/;

function safeJoin(root, rel) {
  if (!REL_RE.test(rel)) return null;
  const p = join(root, rel);
  if (!p.startsWith(root)) return null;
  return p;
}

/** 递归扫 inbox：返回平铺文件清单（rel 相对 inbox 根，/ 分隔）。
 *  支持排序：sort = mtime|size|name，dir = asc|desc（默认 mtime 新→旧）。
 *  支持过滤：q = 文件名子串（不区分大小写），type = image|text|other（按 MIME 归类）。
 *  排序在服务端一次完成，前端翻页拿到的是全局有序切片。 */
function scanInbox(root, { sort = 'mtime', dir = 'desc', q = '', type = '' } = {}) {
  const out = [];
  if (!existsSync(root)) return out;
  const ql = String(q).toLowerCase().trim();
  const typeFilter = ['image', 'text', 'other'].includes(type) ? type : '';
  for (const ym of readdirSync(root, { withFileTypes: true })) {
    if (!ym.isDirectory()) continue;
    const ymDir = join(root, ym.name);
    for (const day of readdirSync(ymDir, { withFileTypes: true })) {
      if (!day.isDirectory()) continue;
      const dayDir = join(ymDir, day.name);
      for (const f of readdirSync(dayDir, { withFileTypes: true })) {
        if (!f.isFile()) continue;
        // 文件名搜索（子串，忽略大小写）
        if (ql && !f.name.toLowerCase().includes(ql)) continue;
        // 类型筛选：image/text/other
        if (typeFilter) {
          const k = isImage(f.name) ? 'image' : isTextish(f.name) ? 'text' : 'other';
          if (k !== typeFilter) continue;
        }
        try {
          const st = statSync(join(dayDir, f.name));
          out.push({
            rel: `${ym.name}/${day.name}/${f.name}`,
            name: f.name,
            size: st.size,
            mtime: st.mtimeMs,
          });
        } catch { /* 文件消失（并发删除）跳过 */ }
      }
    }
  }
  const mul = dir === 'asc' ? 1 : -1;
  out.sort((a, b) => {
    let c = 0;
    if (sort === 'size') c = a.size - b.size;
    else if (sort === 'name') c = String(a.name).localeCompare(String(b.name), 'zh');
    else c = a.mtime - b.mtime;
    return c * mul;
  });
  return out;
}

const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif',
  txt: 'text/plain', log: 'text/plain', md: 'text/markdown', json: 'application/json',
  csv: 'text/csv', tsv: 'text/tab-separated-values',
  pdf: 'application/pdf', mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav',
  m4a: 'audio/mp4', ogg: 'audio/ogg', webm: 'video/webm', mov: 'video/quicktime',
};

function mimeOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name);
  return (m && MIME_BY_EXT[m[1].toLowerCase()]) || 'application/octet-stream';
}

function isImage(name) {
  return String(mimeOf(name)).startsWith('image/');
}

function isTextish(name) {
  const t = String(mimeOf(name));
  return t.startsWith('text/') || t === 'application/json';
}

/** 服务端缩略图（sharp 惰性加载）：~320px JPEG q75，缓存 .thumbs/<hash>.jpg。
 *  命中条件：缓存存在且 mtime 不早于源文件（源更新即失效）。
 *  任何失败（未装 sharp / 格式不支持 / IO 错）返回 null → 调用方降级原图直出。
 *  注意：.thumbs/ 是隐藏缓存目录（点开头），scanInbox 只扫数字日期目录天然跳过。 */
const thumbsDir = (root) => join(root, '.thumbs');
const thumbKey = (rel, mtime) => `${rel.replace(/[^a-zA-Z0-9]/g, '_')}_${Math.floor(mtime)}`.slice(-96);

async function makeThumb(absPath, mtimeMs) {
  let sharp;
  try { ({ default: sharp } = await import('sharp')); } catch { return null; }
  const { createHash } = await import('node:crypto');
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const key = createHash('md5').update(`${absPath}:${mtimeMs}`).digest('hex').slice(0, 24);
  const cachePath = join(thumbsDir(dirnameOf(absPath)), `${key}.jpg`);
  if (existsSync(cachePath)) return readFileSync(cachePath);
  const buf = await sharp(absPath)
    .rotate() // 按 EXIF 转正（手机拍照方向）
    .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 75 })
    .toBuffer();
  try { mkdirSync(thumbsDir(dirnameOf(absPath)), { recursive: true }); writeFileSync(cachePath, buf); } catch { /* 缓存写失败不影响响应 */ }
  return buf;
}

const dirnameOf = (p) => {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i === -1 ? '.' : p.slice(0, i);
};

export function createServerPart(options = {}) {
  const getSession = options.getSession;
  const verifyTempToken = options.verifyTempToken ?? (() => false);
  const dataDir = resolve(options.dataDir ?? '.polaris-lite');
  const root = inboxRoot(dataDir);
  const audit = options.logger?.audit ?? (() => {});

  return async function mediaInboxApi(req, res, next) {
    const [pathname] = (req.url ?? '').split('?');
    if (!pathname.startsWith('/api/media-inbox/')) return next?.();

    const authHeader = String(req.headers?.authorization ?? '');
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const bearerValid = !!(bearerToken && verifyTempToken(bearerToken));
    const session = getSession?.(req);
    if (!session && !bearerValid) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized', code: 'SESSION_REQUIRED' }));
    }

    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const readBody = (maxBytes = 64 * 1024) => new Promise((r) => {
      const chunks = []; let size = 0;
      req.on('data', (c) => { size += c.length; if (size <= maxBytes) chunks.push(c); else req.destroy(); });
      req.on('end', () => r(Buffer.concat(chunks).toString('utf8')));
      req.on('error', () => r(''));
    });

    const q = new URL(req.url ?? '/', 'http://localhost').searchParams;

    // ---- GET /api/media-inbox/list?offset&limit&sort&dir&q&type：分页清单 ----
    // sort ∈ mtime|size|name，dir ∈ asc|desc，q = 文件名搜索，type ∈ image|text|other。
    // 返回 totalPages（便于前端页码导航）。
    if (pathname === '/api/media-inbox/list' && req.method === 'GET') {
      const sort = ['mtime', 'size', 'name'].includes(q.get('sort')) ? q.get('sort') : 'mtime';
      const dir = q.get('dir') === 'asc' ? 'asc' : 'desc';
      const search = String(q.get('q') ?? '').trim();
      const type = ['image', 'text', 'other'].includes(q.get('type')) ? q.get('type') : '';
      const all = scanInbox(root, { sort, dir, q: search, type });
      const totalBytes = all.reduce((s, f) => s + f.size, 0);
      const offset = Math.max(0, Number(q.get('offset')) || 0);
      const limit = Math.min(200, Math.max(1, Number(q.get('limit')) || 50));
      const files = all.slice(offset, offset + limit);
      const totalPages = Math.max(1, Math.ceil(all.length / limit));
      return sendJson(200, {
        ok: true, files, totalBytes, count: all.length,
        offset, limit, sort, dir, q: search, type,
        page: Math.floor(offset / limit) + 1,
        totalPages, hasMore: offset + files.length < all.length,
      });
    }

    // ---- GET /api/media-inbox/file?path=...[&thumb=1]：文件直出/缩略图 ----
    if (pathname === '/api/media-inbox/file' && req.method === 'GET') {
      const rel = String(q.get('path') ?? '');
      const p = safeJoin(root, rel);
      if (!p) return sendJson(400, { error: '非法路径', code: 'BAD_PATH' });
      if (!existsSync(p)) return sendJson(404, { error: '文件不存在', code: 'NOT_FOUND' });
      const st = statSync(p);
      if (!st.isFile()) return sendJson(400, { error: '不是常规文件', code: 'NOT_FILE' });

      // thumb=1：仅图片；服务端 sharp 压缩 + .thumbs/ 磁盘缓存（按 mtime 失效）。
      // sharp 动态 import（惰性）——未安装/不支持格式时降级原图直出，插件不崩。
      if (q.get('thumb') === '1' && isImage(rel)) {
        const thumbBuf = await makeThumb(p, st.mtimeMs).catch(() => null);
        if (thumbBuf) {
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'private, max-age=86400',
            'Content-Disposition': 'inline',
          });
          res.end(thumbBuf);
          return;
        }
        // 降级：fallthrough 原图直出
      }

      const mime = mimeOf(rel);
      const inline = isImage(rel) || isTextish(rel) || mime === 'application/pdf' || mime.startsWith('video/') || mime.startsWith('audio/');
      res.writeHead(200, {
        'Content-Type': mime,
        'Cache-Control': 'private, max-age=3600',
        'Content-Disposition': inline ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(rel.split('/').pop() ?? 'file')}`,
      });
      createReadStream(p).pipe(res);
      return;
    }

    // ---- GET /api/media-inbox/preview?path=...：文本前 4KB 内联预览 ----
    if (pathname === '/api/media-inbox/preview' && req.method === 'GET') {
      const rel = String(q.get('path') ?? '');
      const p = safeJoin(root, rel);
      if (!p) return sendJson(400, { error: '非法路径', code: 'BAD_PATH' });
      if (!existsSync(p)) return sendJson(404, { error: '文件不存在', code: 'NOT_FOUND' });
      if (!isTextish(rel)) return sendJson(400, { error: '非文本类型', code: 'NOT_TEXT' });
      const { readFileSync } = await import('node:fs');
      const buf = readFileSync(p);
      const text = buf.subarray(0, 4 * 1024).toString('utf8');
      return sendJson(200, { ok: true, text, truncated: buf.length > 4 * 1024, total: buf.length });
    }

    // ---- DELETE /api/media-inbox/file?path=...：删除单文件 ----
    if (pathname === '/api/media-inbox/file' && req.method === 'DELETE') {
      const rel = String(q.get('path') ?? '');
      const p = safeJoin(root, rel);
      if (!p) return sendJson(400, { error: '非法路径', code: 'BAD_PATH' });
      if (!existsSync(p)) return sendJson(404, { error: '文件不存在', code: 'NOT_FOUND' });
      try {
        unlinkSync(p);
      } catch (e) {
        return sendJson(500, { error: `删除失败：${e.message}`, code: 'DELETE_FAILED' });
      }
      audit({ op: 'media-inbox-delete', rel });
      return sendJson(200, { ok: true, rel });
    }

    // ---- POST /api/media-inbox/delete-batch：批量删除（多选） ----
    // body { paths: string[] }。逐个校验 safeJoin；返回 deleted/failed。
    if (pathname === '/api/media-inbox/delete-batch' && req.method === 'POST') {
      let body;
      try { body = JSON.parse((await readBody()) || '{}'); } catch { return sendJson(400, { error: 'bad json', code: 'BAD_REQUEST' }); }
      const paths = Array.isArray(body.paths) ? body.paths.map((p) => String(p)).filter(Boolean) : [];
      if (paths.length === 0) return sendJson(400, { error: 'paths 需为非空数组', code: 'BAD_PATHS' });
      if (paths.length > 500) return sendJson(400, { error: '单次批量删除上限 500', code: 'TOO_MANY' });
      let deleted = 0; let failed = 0;
      for (const rel of paths) {
        const p = safeJoin(root, rel);
        if (!p) { failed += 1; continue; }
        try {
          unlinkSync(p); deleted += 1;
        } catch { failed += 1; }
      }
      audit({ op: 'media-inbox-delete-batch', count: paths.length, deleted, failed });
      return sendJson(200, { ok: true, deleted, failed });
    }

    // ---- POST /api/media-inbox/purge：按天数清理 ----
    if (pathname === '/api/media-inbox/purge' && req.method === 'POST') {
      let body;
      try { body = JSON.parse((await readBody()) || '{}'); } catch { return sendJson(400, { error: 'bad json', code: 'BAD_REQUEST' }); }
      const days = Number(body.days);
      if (!Number.isInteger(days) || days < 0 || days > 365) {
        return sendJson(400, { error: 'days 需为 0-365 整数', code: 'BAD_DAYS' });
      }
      const cutoff = Date.now() - days * 86400_000;
      const files = scanInbox(root).filter((f) => f.mtime < cutoff);
      let deleted = 0; let freed = 0;
      for (const f of files) {
        const p = safeJoin(root, f.rel);
        if (!p) continue;
        try { unlinkSync(p); deleted += 1; freed += f.size; } catch { /* 单文件失败继续 */ }
      }
      audit({ op: 'media-inbox-purge', days, deleted, freed });
      return sendJson(200, { ok: true, deleted, freed });
    }

    return sendJson(404, { error: 'unknown media-inbox endpoint', code: 'INBOX_NOT_FOUND' });
  };
}
