/**
 * app-doctor 插件 · 服务端半边（/api/app-doctor/*）。
 *
 * 职责：接收网页层/原生层回传的 App 运行日志（JS 错误、原生异常、SSE 断连、
 * 页面生命周期等），落盘 JSON Lines；提供查询/清空端点给面板与 AI。
 *
 * 端点（全部要求会话 cookie，除 batch 上报——上报带设备侧身份但无会话时
 * 仍允许写入，参照 phone-agent client-report 的「最需要数据的场景没有会话」原则）：
 *   POST /api/app-doctor/report   → 手机/网页端批量上报 { deviceId, entries: [...] }
 *   GET  /api/app-doctor/logs?limit=&level=&since= → 查询（新→旧）
 *   GET  /api/app-doctor/stats    → 按级别/类别计数
 *   POST /api/app-doctor/clear    → 清空日志文件（保留文件，truncate）
 *
 * 存储：<dataDir>/app-doctor/logs.jsonl（JSON Lines，按行追加）。
 * 单条上限 4KB、单次批量上限 64 条、文件超 8MB 自动轮转为 logs-<ts>.jsonl。
 * 写入 fail-open：日志系统自身故障不允许拖垮主请求链。
 *
 * 安全：字段白名单+截断；不回显请求内容；写入失败静默（返回 ok:false + code）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, truncateSync } from 'node:fs';
import { resolve } from 'node:path';

const MAX_ENTRY_BYTES = 4 * 1024;
const MAX_BATCH = 64;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const LEVELS = new Set(['debug', 'info', 'warn', 'error', 'fatal']);
const KINDS = new Set([
  'js.error', 'js.unhandledrejection', 'js.console',
  'native.crash', 'native.log', 'native.bridge',
  'net.sse', 'net.http', 'net.change', 'net.upstream', 'net.proxy', 'perf.sample', 'lifecycle', 'custom',
]);

function pickStr(v, n = 500) {
  const s = typeof v === 'string' ? v : v == null ? '' : String(v);
  return s.slice(0, n);
}

/** 白名单清洗一条日志；非法条目返回 null（不抛） */
export function sanitizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const level = LEVELS.has(raw.level) ? raw.level : 'info';
  const kind = KINDS.has(raw.kind) ? raw.kind : 'custom';
  const at = Number.isFinite(raw.at) ? Math.min(Math.max(raw.at, 0), Date.now() + 60_000) : Date.now();
  const entry = {
    at,
    level,
    kind,
    msg: pickStr(raw.msg, 400),
    deviceId: pickStr(raw.deviceId, 64),
    page: pickStr(raw.page, 200),
    ua: pickStr(raw.ua, 160),
  };
  // 附加数据：只收 plain object，深度序列化后截断
  if (raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)) {
    try { entry.data = JSON.parse(pickStr(JSON.stringify(raw.data), 2000)); } catch { /* 忽略 */ }
  }
  // error 块：message/stack 两字段最有用
  if (raw.error && typeof raw.error === 'object') {
    entry.error = {
      message: pickStr(raw.error.message, 300),
      stack: pickStr(raw.error.stack, 1200),
    };
  }
  if (!entry.msg && !entry.error && !entry.data) return null;
  return entry;
}

export function createServerPart(options = {}) {
  const dataDir = options.dataDir ?? '.polaris-lite';
  const dir = resolve(dataDir, 'app-doctor');
  const file = resolve(dir, 'logs.jsonl');
  const hardOff = process.env.PLITE_APP_DOCTOR === '0';
  const getSession = options.getSession;

  function ensureDir() {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  function rotateIfNeeded() {
    try {
      if (existsSync(file) && statSync(file).size > MAX_FILE_BYTES) {
        renameSync(file, resolve(dir, `logs-${Date.now()}.jsonl`));
      }
    } catch { /* 轮转失败不致命 */ }
  }

  function appendEntries(entries) {
    ensureDir();
    rotateIfNeeded();
    let written = 0;
    for (const e of entries) {
      try {
        const line = JSON.stringify(e);
        if (Buffer.byteLength(line, 'utf8') > MAX_ENTRY_BYTES) continue;
        appendFileSync(file, line + '\n');
        written++;
      } catch { /* 单条失败跳过 */ }
    }
    return written;
  }

  function readLogs({ limit = 200, level = '', kind = '', kindPrefix = '', since = 0 } = {}) {
    if (!existsSync(file)) return [];
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const sinceN = Number(since) || 0;
    const out = [];
    try {
      const lines = readFileSync(file, 'utf8').split('\n');
      // 从尾往前扫，命中 cap 即停
      for (let i = lines.length - 1; i >= 0 && out.length < cap; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const e = JSON.parse(line);
          if (sinceN && (e.at ?? 0) < sinceN) continue;
          if (level && e.level !== level) continue;
          if (kind && e.kind !== kind) continue;
          if (kindPrefix && !String(e.kind || '').startsWith(kindPrefix)) continue;
          out.push(e);
        } catch { /* 坏行跳过 */ }
      }
    } catch { /* 读失败返回已有 */ }
    return out;
  }

  function stats() {
    const result = { total: 0, byLevel: {}, byKind: {}, last24h: 0 };
    if (!existsSync(file)) return result;
    try {
      const dayAgo = Date.now() - 24 * 3600 * 1000;
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          result.total++;
          result.byLevel[e.level] = (result.byLevel[e.level] ?? 0) + 1;
          result.byKind[e.kind] = (result.byKind[e.kind] ?? 0) + 1;
          if ((e.at ?? 0) >= dayAgo) result.last24h++;
        } catch { /* skip */ }
      }
    } catch { /* skip */ }
    return result;
  }

  return async function appDoctorApi(req, res, next) {
    if (hardOff) return next?.();
    const [pathname] = (req.url ?? '').split('?');
    if (!pathname.startsWith('/api/app-doctor/')) return next?.();

    const sendJson = (code, obj) => {
      try {
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(obj));
      } catch { /* 客户端已断开 */ }
    };
    const readBody = (max = 512 * 1024) => new Promise((r) => {
      let b = '';
      let over = false;
      req.on('data', (c) => {
        b += c;
        if (b.length > max) { over = true; req.destroy(); }
      });
      req.on('end', () => r(over ? null : b));
      req.on('error', () => r(null));
    });

    try {
      // ---- 上报：免会话门禁（手机出问题时常常恰无有效会话），但有批量/大小闸 ----
      if (pathname === '/api/app-doctor/report' && req.method === 'POST') {
        const body = await readBody();
        if (!body) return sendJson(413, { ok: false, code: 'PAYLOAD_TOO_LARGE' });
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch { return sendJson(400, { ok: false, code: 'BAD_JSON' }); }
        const list = Array.isArray(parsed.entries) ? parsed.entries.slice(0, MAX_BATCH) : [];
        const deviceId = pickStr(parsed.deviceId, 64);
        const ua = pickStr(req.headers['user-agent'], 160);
        const entries = [];
        for (const raw of list) {
          const e = sanitizeEntry({ ...raw, deviceId: deviceId || raw?.deviceId, ua });
          if (e) entries.push(e);
        }
        if (!entries.length) return sendJson(200, { ok: true, written: 0 });
        let written = 0;
        try { written = appendEntries(entries); } catch { return sendJson(500, { ok: false, code: 'WRITE_FAILED' }); }
        return sendJson(200, { ok: true, written });
      }

      // ---- 以下端点要求会话 ----
      const session = getSession?.(req);
      if (!session) return sendJson(401, { error: 'unauthorized', code: 'SESSION_REQUIRED' });

      if (pathname === '/api/app-doctor/logs' && req.method === 'GET') {
        const q = new URL(req.url, 'http://x').searchParams;
        const logs = readLogs({
          limit: q.get('limit') ?? 200,
          level: q.get('level') ?? '',
          kind: q.get('kind') ?? '',
          kindPrefix: q.get('kindPrefix') ?? '',
          since: q.get('since') ?? 0,
        });
        return sendJson(200, { ok: true, logs });
      }
      if (pathname === '/api/app-doctor/stats' && req.method === 'GET') {
        return sendJson(200, { ok: true, stats: stats() });
      }
      if (pathname === '/api/app-doctor/clear' && req.method === 'POST') {
        ensureDir();
        try { if (existsSync(file)) truncateSync(file, 0); } catch { return sendJson(500, { ok: false, code: 'CLEAR_FAILED' }); }
        return sendJson(200, { ok: true });
      }
      return sendJson(404, { ok: false, code: 'NOT_FOUND' });
    } catch {
      return sendJson(500, { ok: false, code: 'INTERNAL' });
    }
  };
}
