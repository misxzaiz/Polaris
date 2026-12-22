/**
 * companion-bridge 纯服务端插件（Wave 2 / W2-L1）：
 * 在 Lite Server 上实现 Polaris Link v1：
 * - 6 位一次性配对码 -> 64-hex 高熵 Link Bearer（落盘仅存 sha256 哈希）
 * - 30s 一次性防重放 Ticket（供 SSE / 媒体拉取免 URL 长效凭据）
 * - /api/companion/*（Companion v0.2 兼容面，附 X-Polaris-Companion: 0.2.0）
 * - 通过 adapter-registry 注册 'polaris-link' 服务供 phone-agent / chat-store / agent-runner 复用鉴权
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { hostname, platform } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const COMPANION_VERSION = '0.2.0';
const PAIR_CODE_TTL_MS = 10 * 60 * 1000;
const TICKET_TTL_MS = 30 * 1000;
const TICKET_CAP = 1024;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_READ_BYTES = 512 * 1024;
const MAX_EXEC_OUTPUT = 64 * 1024;
const PAIR_FAIL_LIMIT = 8;
const PAIR_FAIL_WINDOW_MS = 60 * 1000;

function sha256Hex(input) {
  return createHash('sha256').update(String(input)).digest('hex');
}

function safeEqHex(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        rejectBody(Object.assign(new Error('Body too large'), { status: 413 }));
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!raw.trim()) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch {
        rejectBody(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', rejectBody);
  });
}

function isInsideRoot(targetPath, roots) {
  const normTarget = resolve(targetPath);
  const cmpTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  return roots.some((root) => {
    const normRoot = resolve(root);
    const cmpRoot = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
    return cmpTarget === cmpRoot || cmpTarget.startsWith(cmpRoot + (cmpRoot.endsWith('\\') || cmpRoot.endsWith('/') ? '' : process.platform === 'win32' ? '\\' : '/'));
  });
}

function listDirEntries(dirPath, depth = 1, maxEntries = 500) {
  const out = [];
  const skip = new Set(['.git', 'node_modules', 'target', 'dist']);
  const walk = (cur, level) => {
    if (out.length >= maxEntries) return;
    let items;
    try {
      items = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of items) {
      if (out.length >= maxEntries) break;
      if (skip.has(ent.name)) continue;
      const full = join(cur, ent.name);
      let st = null;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      out.push({
        name: ent.name,
        path: full,
        kind: ent.isDirectory() ? 'dir' : 'file',
        size: ent.isDirectory() ? 0 : st.size,
        modified: Math.round(st.mtimeMs),
      });
      if (ent.isDirectory() && level < depth) walk(full, level + 1);
    }
  };
  walk(dirPath, 1);
  return out;
}

export function createServerPart(options = {}) {
  const { dataDir, getSession, verifyTempToken, registry } = options;
  const storePath = resolve(dataDir, 'link-devices.json');
  const workspaceRoot = resolve(dataDir, 'workspace');
  const allowedRoots = [resolve(process.cwd()), workspaceRoot];

  /** @type {Map<string, { code: string, expiresAt: number }>} */
  const activePairCodes = new Map();
  /** @type {Map<string, { scope: string, expiresAt: number, deviceId: string }>} */
  const tickets = new Map();
  /** @type {Map<string, number[]>} */
  const pairFailures = new Map();

  function loadDevices() {
    try {
      if (!existsSync(storePath)) return [];
      const parsed = JSON.parse(readFileSync(storePath, 'utf8'));
      return Array.isArray(parsed?.devices) ? parsed.devices : [];
    } catch {
      return [];
    }
  }

  function saveDevices(devices) {
    mkdirSync(dirname(storePath), { recursive: true });
    const tmp = `${storePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, devices }, null, 2), { mode: 0o600 });
    renameSync(tmp, storePath);
  }

  function prunePairCodes(now = Date.now()) {
    for (const [k, v] of activePairCodes) {
      if (v.expiresAt <= now) activePairCodes.delete(k);
    }
  }

  function pruneTickets(now = Date.now()) {
    for (const [k, v] of tickets) {
      if (v.expiresAt <= now) tickets.delete(k);
    }
  }

  function createPairCode() {
    prunePairCodes();
    const code = String(randomInt(100000, 1000000));
    activePairCodes.set(code, { code, expiresAt: Date.now() + PAIR_CODE_TTL_MS });
    return { code, expiresIn: Math.round(PAIR_CODE_TTL_MS / 1000) };
  }

  function verifyBearer(token) {
    if (!token || typeof token !== 'string') return null;
    const digest = sha256Hex(token.trim());
    const devices = loadDevices();
    const found = devices.find((d) => safeEqHex(d.tokenHash, digest));
    if (!found) return null;
    return { deviceId: found.id, name: found.name, platform: found.platform };
  }

  function issueTicket(scope = 'any', deviceId = 'owner') {
    pruneTickets();
    if (tickets.size >= TICKET_CAP) {
      const oldest = tickets.keys().next().value;
      if (oldest) tickets.delete(oldest);
    }
    const ticket = randomBytes(32).toString('hex');
    tickets.set(ticket, { scope, expiresAt: Date.now() + TICKET_TTL_MS, deviceId });
    return { ticket, expiresIn: Math.round(TICKET_TTL_MS / 1000), scope };
  }

  function consumeTicket(ticket, expectedScope = 'any') {
    if (!ticket || typeof ticket !== 'string') return null;
    pruneTickets();
    const entry = tickets.get(ticket);
    if (!entry) return null;
    tickets.delete(ticket);
    if (entry.expiresAt <= Date.now()) return null;
    if (entry.scope !== 'any' && expectedScope !== 'any' && entry.scope !== expectedScope) return null;
    return entry;
  }

  function verifyRequest(req, expectedScope = 'any') {
    const authHeader = String(req.headers?.authorization ?? '');
    if (authHeader.startsWith('Bearer ')) {
      const raw = authHeader.slice(7).trim();
      const linked = verifyBearer(raw);
      if (linked) return { ok: true, kind: 'link', ...linked };
      if (verifyTempToken?.(raw)) return { ok: true, kind: 'temp', deviceId: 'local-temp' };
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const qTicket = url.searchParams.get('ticket');
    if (qTicket) {
      const consumed = consumeTicket(qTicket, expectedScope);
      if (consumed) return { ok: true, kind: 'ticket', deviceId: consumed.deviceId };
    }
    const sess = getSession?.(req);
    if (sess) return { ok: true, kind: 'session', deviceId: sess.user ?? 'owner' };
    return null;
  }

  // 注册跨插件服务：供 phone-agent / chat-store / agent-runner 统一复用 Polaris Link 鉴权
  registry?.registerService?.('polaris-link', {
    verifyBearer,
    verifyRequest,
    issueTicket,
    consumeTicket,
    createPairCode,
    listDevices: () => loadDevices().map(({ tokenHash: _h, ...pub }) => pub),
  });

  function hostInfo() {
    return {
      name: `Polaris Lite (${hostname()})`,
      os: platform(),
      version: COMPANION_VERSION,
      hostType: 'lite',
      shell: process.platform === 'win32' ? 'powershell' : 'sh',
      caps: {
        exec: true,
        read: true,
        write: true,
        edit: true,
        search: false,
        git: true,
        jobs: false,
        screenshot: false,
        gui: false,
      },
      roots: allowedRoots,
    };
  }

  function checkPairRateLimit(ip) {
    const now = Date.now();
    const prev = (pairFailures.get(ip) ?? []).filter((t) => now - t < PAIR_FAIL_WINDOW_MS);
    pairFailures.set(ip, prev);
    return prev.length < PAIR_FAIL_LIMIT;
  }

  function recordPairFailure(ip) {
    const now = Date.now();
    const prev = (pairFailures.get(ip) ?? []).filter((t) => now - t < PAIR_FAIL_WINDOW_MS);
    prev.push(now);
    pairFailures.set(ip, prev);
  }

  function sendJson(res, status, obj) {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Polaris-Companion': COMPANION_VERSION,
    });
    res.end(JSON.stringify(obj));
  }

  function resolveAllowedPath(rawPath) {
    const candidate = rawPath && String(rawPath).trim()
      ? (isAbsolute(String(rawPath)) ? resolve(String(rawPath)) : resolve(allowedRoots[0], String(rawPath)))
      : allowedRoots[0];
    if (!isInsideRoot(candidate, allowedRoots)) {
      throw Object.assign(new Error('Path outside allowed workspace roots'), { status: 403 });
    }
    return candidate;
  }

  const middleware = async function companionBridgeApi(req, res, next) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    if (
      !pathname.startsWith('/api/link/') &&
      !pathname.startsWith('/api/companion/') &&
      pathname !== '/api/pair'
    ) {
      return next?.();
    }

    try {
      // 1. 免鉴权配对兑换：POST /api/link/pair 或 /api/pair
      if ((pathname === '/api/link/pair' || pathname === '/api/pair') && req.method === 'POST') {
        const ip = String(req.socket?.remoteAddress ?? 'unknown');
        if (!checkPairRateLimit(ip)) {
          return sendJson(res, 429, { ok: false, error: 'Too many failed pair attempts, retry later' });
        }
        const body = await readJsonBody(req);
        const code = String(body.code ?? '').trim();
        prunePairCodes();
        const hit = activePairCodes.get(code);
        if (!hit || hit.expiresAt <= Date.now()) {
          recordPairFailure(ip);
          return sendJson(res, 401, { ok: false, error: 'Invalid or expired pair code' });
        }
        activePairCodes.delete(code); // 单次消费

        const token = randomBytes(32).toString('hex');
        const deviceId = `dev_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
        const devices = loadDevices();
        devices.push({
          id: deviceId,
          name: String(body.deviceName ?? 'Polaris Phone').slice(0, 64),
          platform: String(body.platform ?? 'android').slice(0, 24),
          tokenHash: sha256Hex(token),
          createdAt: Date.now(),
        });
        saveDevices(devices);
        return sendJson(res, 200, {
          ok: true,
          deviceId,
          token,
          hostType: 'lite',
          apiBase: '/api/companion',
          info: hostInfo(),
        });
      }

      // 2. 其余端点均需鉴权
      const auth = verifyRequest(req, pathname.startsWith('/api/companion/') ? 'any' : 'any');
      if (!auth) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }

      // 管理员/已登录生成 6 位配对码
      if (pathname === '/api/link/pair-code' && req.method === 'POST') {
        const issued = createPairCode();
        return sendJson(res, 200, { ok: true, ...issued });
      }

      // 签发 30s 一次性防重放 ticket
      if (pathname === '/api/link/ticket' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const scope = ['ws', 'sse', 'file', 'any'].includes(body.scope) ? body.scope : 'any';
        return sendJson(res, 200, { ok: true, ...issueTicket(scope, auth.deviceId) });
      }

      // 设备清单与吊销
      if (pathname === '/api/link/devices' && req.method === 'GET') {
        const list = loadDevices().map(({ tokenHash: _h, ...pub }) => pub);
        return sendJson(res, 200, { ok: true, devices: list });
      }
      if (pathname.startsWith('/api/link/devices/') && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.slice('/api/link/devices/'.length));
        const before = loadDevices();
        const after = before.filter((d) => d.id !== id);
        if (after.length !== before.length) saveDevices(after);
        return sendJson(res, 200, { ok: true, removed: before.length - after.length });
      }

      // 3. Companion v0.2 兼容面（/api/companion/* 或 /api/companion/api/* 双路径兼容）
      const compPath = pathname
        .replace(/^\/api\/companion\/api\//, '/')
        .replace(/^\/api\/companion\//, '/');

      if (compPath === '/ping' && req.method === 'GET') {
        return sendJson(res, 200, hostInfo());
      }

      if (compPath === '/context' && req.method === 'GET') {
        const cwd = resolveAllowedPath(url.searchParams.get('cwd') || '');
        const docs = [];
        for (const name of ['AGENTS.md', 'CLAUDE.md']) {
          const p = join(cwd, name);
          if (existsSync(p)) {
            try {
              docs.push({ name, path: p, content: readFileSync(p, 'utf8').slice(0, 16_000) });
            } catch { /* ignore */ }
          }
        }
        return sendJson(res, 200, { cwd, shell: hostInfo().shell, roots: allowedRoots, docs });
      }

      if (compPath === '/fs/list' && req.method === 'GET') {
        const target = resolveAllowedPath(url.searchParams.get('path') || '');
        const depth = Math.min(3, Math.max(1, Number(url.searchParams.get('depth') || 1) || 1));
        return sendJson(res, 200, listDirEntries(target, depth));
      }

      if (compPath === '/fs/read' && req.method === 'GET') {
        const target = resolveAllowedPath(url.searchParams.get('path') || '');
        const st = statSync(target);
        if (!st.isFile()) return sendJson(res, 400, { error: 'Not a file' });
        const rawBuf = readFileSync(target);
        const truncated = rawBuf.length > MAX_READ_BYTES;
        const slice = truncated ? rawBuf.subarray(0, MAX_READ_BYTES) : rawBuf;
        const text = slice.toString('utf8');
        return sendJson(res, 200, {
          path: target,
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
          encoding: 'utf8',
          content: text,
          truncated,
        });
      }

      if (compPath === '/fs/write' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const target = resolveAllowedPath(body.path);
        const buf = body.encoding === 'base64'
          ? Buffer.from(String(body.content ?? ''), 'base64')
          : Buffer.from(String(body.content ?? ''), 'utf8');
        mkdirSync(dirname(target), { recursive: true });
        const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
        writeFileSync(tmp, buf);
        renameSync(tmp, target);
        const st = statSync(target);
        return sendJson(res, 200, { path: target, bytes: buf.length, mtimeMs: Math.round(st.mtimeMs) });
      }

      if (compPath === '/fs/edit' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const target = resolveAllowedPath(body.path);
        const st = statSync(target);
        if (typeof body.expectedMtimeMs === 'number' && Math.abs(Math.round(st.mtimeMs) - Math.round(body.expectedMtimeMs)) > 5) {
          return sendJson(res, 409, { error: 'File modified externally (mtime mismatch)' });
        }
        const src = readFileSync(target, 'utf8');
        const oldStr = String(body.oldString ?? '');
        const newStr = String(body.newString ?? '');
        if (!oldStr || !src.includes(oldStr)) {
          return sendJson(res, 400, { error: 'oldString not found' });
        }
        const replaced = body.replaceAll ? src.split(oldStr).join(newStr) : src.replace(oldStr, newStr);
        const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
        writeFileSync(tmp, replaced, 'utf8');
        renameSync(tmp, target);
        const nextSt = statSync(target);
        return sendJson(res, 200, {
          ok: true,
          path: target,
          bytes: Buffer.byteLength(replaced, 'utf8'),
          mtimeMs: Math.round(nextSt.mtimeMs),
          replacements: body.replaceAll ? src.split(oldStr).length - 1 : 1,
        });
      }

      if (compPath === '/exec' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cmd = String(body.cmd ?? '').trim();
        if (!cmd) return sendJson(res, 400, { error: 'cmd is required' });
        const cwd = resolveAllowedPath(body.cwd || '');
        const timeoutMs = Math.min(60_000, Math.max(1000, Number(body.timeoutMs ?? 20_000)));
        const started = Date.now();
        const exe = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
        const args = process.platform === 'win32' ? ['-NoProfile', '-Command', cmd] : ['-c', cmd];
        const execRes = await new Promise((done) => {
          execFile(exe, args, { cwd, timeout: timeoutMs, maxBuffer: MAX_EXEC_OUTPUT * 2 }, (err, stdout, stderr) => {
            const timedOut = Boolean(err && err.killed && err.signal);
            const exitCode = typeof err?.code === 'number' ? err.code : err ? 1 : 0;
            done({
              execId: body.execId || `ex_${Date.now().toString(36)}`,
              exitCode,
              stdout: String(stdout ?? '').slice(0, MAX_EXEC_OUTPUT),
              stderr: String(stderr ?? '').slice(0, MAX_EXEC_OUTPUT),
              truncated: String(stdout ?? '').length > MAX_EXEC_OUTPUT || String(stderr ?? '').length > MAX_EXEC_OUTPUT,
              durationMs: Date.now() - started,
              timedOut,
              aborted: false,
            });
          });
        });
        return sendJson(res, 200, execRes);
      }

      if (compPath === '/git' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cwd = resolveAllowedPath(body.cwd || '');
        const action = String(body.action ?? 'status');
        const gitArgs = action === 'status'
          ? ['status', '--short', '--branch']
          : action === 'branches'
            ? ['branch', '-a']
            : action === 'log'
              ? ['log', `-n${Math.min(50, Number(body.limit) || 15)}`, '--oneline']
              : action === 'diff'
                ? (body.staged ? ['diff', '--cached'] : ['diff'])
                : null;
        if (!gitArgs) return sendJson(res, 400, { error: `Unsupported git action: ${action}` });
        const out = await new Promise((done) => {
          execFile('git', gitArgs, { cwd, timeout: 15_000, maxBuffer: MAX_EXEC_OUTPUT * 2 }, (_err, stdout, stderr) => {
            const text = (stdout || stderr || '').toString();
            done({ action, output: text.slice(0, MAX_EXEC_OUTPUT), truncated: text.length > MAX_EXEC_OUTPUT });
          });
        });
        return sendJson(res, 200, out);
      }

      return sendJson(res, 404, { error: `Unknown companion endpoint: ${pathname}` });
    } catch (e) {
      const status = typeof e?.status === 'number' ? e.status : 500;
      return sendJson(res, status, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  };

  return middleware;
}
