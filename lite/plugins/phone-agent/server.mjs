/**
 * phone-agent 插件的服务端半边：手机端点信令枢纽（docs/mobile-app-plan.md §9）。
 *
 * 「电脑 AI 看手机」的架构定案：手机=端点、宿主=信令枢纽——
 * 手机经 SSE 长连接挂在本服务上声明能力清单；AI 调 cap.tool.phone（前端半边）
 * → 这里把指令下发到目标手机的 SSE 流 → 手机执行 → POST 结果回来 → 回给 AI。
 *
 * 端点（全部要求会话 cookie）：
 *   GET  /api/phone/hello       → { ok:true }（前端探测插件可用 + 触发握手）
 *   GET  /api/phone/events      → SSE 流（设备注册/心跳/指令下行）
 *   POST /api/phone/command     → body { deviceId, action, payload, timeoutMs }
 *                                下发指令并等待手机回传（Promise 挂起，默认 30s 超时）
 *   POST /api/phone/result      → body { commandId, ok, data }（手机回传）
 *   POST /api/phone/consent     → body { allow }（首次连接的一行确认：允许 AI 访问本机）
 *   POST /api/phone/heartbeat   → { ok:true }（显式心跳；SSE 断开也判离线）
 *
 * 安全模型（对齐 agent-bash）：
 * - 会话 cookie 硬门禁（auth.getSession 注入）；PLITE_PHONE_AGENT=0 一键禁用；
 * - 「登录即身份」：设备以登录会话为 owner 证明，但**默认不登记**——手机端必须显式
 *   POST consent { allow:true } 后才进设备表（AI 永远调不到未确认设备）；
 * - 设备表存 <dataDir>/phone-gateway.json（deviceId/name/consentedAt/capabilities），
 *   consent 撤销（allow:false）即从表移除，AI 立刻不可见；
 * - 三档模式（confirm/allowlist/yolo，落盘同文件）：confirm 下敏感动作（读类）需要
 *   手机在线确认——v1 简化为「confirm 模式所有动作都回 DENIED 待手机 approve」
 *   的占位不做，先按 allowlist 白名单（动作级）+ yolo 全放行实现，confirm=仅提示；
 * - 全量审计 <dataDir>/phone-audit.log（JSON Lines）；
 * - 结果体积上限 64KB（头尾保留，防上下文打爆）。
 *
 * SSE 语义：
 * - 设备表（内存 Map<deviceId, DeviceConn>）：online = SSE 活着且心跳 <45s；
 * - 心跳：SSE 每 15s 服务端推 ping；手机 45s 无活动判离线（连接对象移除，SSE 自然断）；
 * - 指令超时：command 挂起 Promise，超时/设备离线 → 结构化错误（AI 收到
 *   「设备不在线（最后在线 3 分钟前）」而非 30s 死等）。
 */
import { existsSync, mkdirSync, readFileSync, appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const HEARTBEAT_SSE_MS = 15_000;   // 服务端 SSE ping 间隔
const ONLINE_TIMEOUT_MS = 45_000;  // 超此无心跳判离线
const COMMAND_TIMEOUT_MS = 30_000; // 指令默认超时
const RESULT_LIMIT = 64 * 1024;    // 结果 64KB 上限
const RESULT_HEAD_KEEP = 32 * 1024;
const RESULT_TAIL_KEEP = 32 * 1024;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 会话 cookie 名（与 server/auth-session.mjs 的 COOKIE 一致；仅用于审计观测） */
const SESSION_COOKIE = 'plite.sid';
/** 审计里 sid 只留不可逆摘要前 12 位——够比对「同一个会话」，不泄露可冒用的凭据 */
const sidDigest = (sid) => createHash('sha256').update(`sid:${sid}`).digest('hex').slice(0, 12);

/** 从 Cookie 头里取出会话 sid（审计用；鉴权仍以 auth.getSession 为唯一权威） */
function readSessionCookie(req) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== SESSION_COOKIE) continue;
    const raw = part.slice(i + 1).trim();
    try { return decodeURIComponent(raw); } catch { return raw; }
  }
  return '';
}

/** 截断超限结果（头尾保留 + truncated 标记，对齐 agent-bash 的输出策略） */
function clampResult(data) {
  if (data == null) return { data, truncated: false };
  const s = typeof data === 'string' ? data : JSON.stringify(data);
  if (s.length <= RESULT_LIMIT) return { data, truncated: false };
  return {
    data: s.slice(0, RESULT_HEAD_KEEP) + '\n…[truncated]…\n' + s.slice(-RESULT_TAIL_KEEP),
    truncated: true,
  };
}

import { registerPhoneTool } from './tool.mjs';

export function createServerPart(options = {}) {
  // 工具声明随插件：启用本插件即注册 phone 工具；禁用即消失。
  if (options.registry) registerPhoneTool(options.registry);
  const getSession = options.getSession;
  const verifyTempToken = options.verifyTempToken ?? ((token) => false);
  const dataDir = resolve(options.dataDir ?? '.polaris-lite');
  const hardOff = process.env.PLITE_PHONE_AGENT === '0';
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });

  const configFile = resolve(dataDir, 'phone-gateway.json');
  const auditFile = resolve(dataDir, 'phone-audit.log');

  /** 持久化设备登记（consent 名册）与模式配置 */
  function readStore() {
    try {
      return JSON.parse(readFileSync(configFile, 'utf8'));
    } catch {
      return { mode: 'allowlist', devices: {} };
    }
  }
  function writeStore(s) {
    const tmp = configFile + '.tmp';
    writeFileSync(tmp, JSON.stringify(s, null, 2));
    renameSync(tmp, configFile);
  }
  function audit(line) {
    try {
      appendFileSync(auditFile, JSON.stringify({ at: Date.now(), ...line }) + '\n');
    } catch { /* 审计失败不阻断主链路 */ }
  }

  /**
   * 活动连接表：deviceId → { res(SSE), lastSeen }
   * 设备表（consent 名册）在 readStore().devices；连接表是运行时态。
   *
   * SSE 之外的兜底通道（2026-12-03）：内网穿透/部分代理会吞 SSE 事件流
   * （连接看似建立、事件永远不到达且断开不通知），手机端改为轮询兜底：
   * - outbox：deviceId → Map<commandId, cmd>，指令先进队列再由 SSE 或轮询投递；
   * - pollers：deviceId → lastPollAt，最近轮询过的设备视为在线（可收指令）；
   * - pendings：deviceId → Map<commandId, {resolve,reject,timer}>，与 SSE 连接解耦，
   *   结果可经任意通道回传（/api/phone/result）。
   */
  const conns = new Map();
  const outbox = new Map();
  const pollers = new Map();
  const pendings = new Map();
  /** 自报告端点限速：ip → 上次上报时间（免鉴权端点必须防刷日志） */
  const reportThrottle = new Map();
  const REPORT_MIN_INTERVAL_MS = 3_000;
  const POLL_FRESH_MS = 35_000; // 配合前端轮询长间隔 30s（SSE 活着时省电模式），避免误判离线

  function collectBody(req, limit = 256 * 1024) {
    return new Promise((r) => {
      let b = '';
      let torn = false;
      req.on('data', (c) => {
        if (torn) return;
        b += c;
        if (b.length > limit) { torn = true; b = ''; }
      });
      req.on('end', () => r({ body: b, tooLarge: torn }));
      req.on('error', () => r({ body: '', tooLarge: torn }));
    });
  }

  function sseSend(conn, event, data) {
    try {
      conn.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch { /* 连接已断，由超时逻辑回收 */ }
  }

  function isOnline(deviceId) {
    const conn = conns.get(deviceId);
    if (conn && Date.now() - conn.lastSeen < ONLINE_TIMEOUT_MS) return true;
    const polled = pollers.get(deviceId);
    return !!polled && Date.now() - polled < POLL_FRESH_MS;
  }

  /** 指令入队（SSE 即时投递 + 轮询兜底都能拿到） */
  function enqueueCommand(deviceId, commandId, cmd) {
    let box = outbox.get(deviceId);
    if (!box) { box = new Map(); outbox.set(deviceId, box); }
    box.set(commandId, cmd);
    if (box.size > 16) { // 防泄漏：设备长期不来取则丢弃最老的
      const first = box.keys().next().value;
      box.delete(first);
    }
    const conn = conns.get(deviceId);
    if (conn) sseSend(conn, 'command', cmd);
  }

  return async function phoneGatewayApi(req, res, next) {
    if (hardOff) return next?.();
    const [pathname] = (req.url ?? '').split('?');
    if (!pathname.startsWith('/api/phone/')) return next?.();

    // ---- 手机端自报告（必须在鉴权门禁之前）----
    // 存在意义：手机卡在 401 时恰恰**没有**合法会话，若把上报端点也放在门禁后面，
    // 最需要诊断数据的场景反而永远拿不到数据。故此端点故意免鉴权。
    // 安全边界：只写审计日志、只回 {ok:true}、不回显任何请求内容；字段白名单 + 截断；
    // 单 IP 限速防刷日志。它不读设备表、不下发指令、不产生任何副作用。
    if (pathname === '/api/phone/client-report' && req.method === 'POST') {
      const ip = req.socket?.remoteAddress ?? 'unknown';
      const last = reportThrottle.get(ip) ?? 0;
      if (Date.now() - last < REPORT_MIN_INTERVAL_MS) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, code: 'REPORT_THROTTLED' }));
      }
      reportThrottle.set(ip, Date.now());
      if (reportThrottle.size > 200) {
        for (const [k, v] of reportThrottle) if (Date.now() - v > 60_000) reportThrottle.delete(k);
      }
      const { body } = await collectBody(req, 8 * 1024);
      let b = {};
      try { b = JSON.parse(body || '{}'); } catch { b = {}; }
      const pick = (v, n = 120) => String(v ?? '').slice(0, n);
      audit({
        op: 'client-report',
        reason: pick(b.reason, 40),
        origin: pick(b.origin),
        href: pick(b.href, 160),
        isPhone: b.isPhone === true,
        secureContext: b.secureContext === true,
        cookieVisible: b.cookieVisible === true,
        deviceId: pick(b.deviceId, 64),
        hasLocalDeviceId: b.hasLocalDeviceId === true,
        // 通道是否已启动——「页面活着但通道从未启动」与「启动了但连不上」靠它区分
        started: b.started === true,
        channelError: pick(b.channelError, 160),
        ua: pick(req.headers['user-agent'], 80),
        // 服务端视角：这次上报请求自己带没带会话 cookie
        hasCookie: !!readSessionCookie(req),
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true }));
    }

    // 门禁：会话 cookie、本地回环 Bearer 临时凭证、或 Polaris Link Bearer/30s Ticket（W2-L1）
    const bearer = String(req.headers.authorization ?? '');
    const linkSvc = options.registry?.getService?.('polaris-link');
    const linkAuth = linkSvc?.verifyRequest?.(req, 'sse');
    const bearerOk = (bearer.startsWith('Bearer ') && verifyTempToken(bearer.slice(7))) || Boolean(linkAuth);
    const session = getSession?.(req);
    if (!session && !bearerOk) {
      // 观测：被拒的请求记审计。2026-12-06 补字段——过去 573 条 401 只记 path+ua，
      // 分不开「根本没带 cookie」与「带了但已失效」，导致排查反复猜错方向。
      // 现记 cookie 有无 + sid 摘要（不可逆）+ origin/referer，足以直接定论。
      try {
        const sid = readSessionCookie(req);
        appendFileSync(auditFile, JSON.stringify({
          at: Date.now(), op: 'auth-rejected', path: pathname,
          ua: String(req.headers['user-agent'] ?? '').slice(0, 80),
          hasCookie: !!sid,
          sidDigest: sid ? sidDigest(sid) : undefined,
          origin: String(req.headers.origin ?? '').slice(0, 120) || undefined,
          referer: String(req.headers.referer ?? '').slice(0, 160) || undefined,
          // 带了 cookie 却仍 401 → 会话失效/过期；没带 → 客户端根本没发（跨域/存储丢失）
          verdict: sid ? 'cookie-present-but-invalid' : 'no-cookie-sent',
        }) + '\n');
      } catch { /* 审计失败不阻断主链路 */ }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized', code: 'SESSION_REQUIRED' }));
    }

    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };

    try {
      // ---- 探测（前端握手用） ----
      if (pathname === '/api/phone/hello' && req.method === 'GET') {
        return sendJson(200, { ok: true });
      }

      // ---- SSE 设备通道 ----
      if (pathname === '/api/phone/events' && req.method === 'GET') {
        // 设备身份由客户端持久化（localStorage）后用 query 带上：重连沿用同一 ID，
        // 之前的 consent 才不会变孤儿。无 ID / 非法 ID 仍走旧的随机分配（向后兼容）。
        const requestedId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('deviceId') ?? '';
        const deviceId = DEVICE_ID_RE.test(requestedId) ? requestedId : `dev-${randomUUID().slice(0, 12)}`;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        audit({ op: 'sse-connect', deviceId, ua: String(req.headers['user-agent'] ?? '').slice(0, 80) });
        const conn = { res, lastSeen: Date.now() };
        // 同一 deviceId 重连（旧 SSE 未及时 close）：旧连接直接废弃（pending 已与
        // 连接解耦，挂在 pendings 表上，结果经任意通道回传）。
        const stale = conns.get(deviceId);
        if (stale) { try { stale.res.end(); } catch { /* 已断 */ } }
        conns.set(deviceId, conn);
        sseSend(conn, 'registered', { deviceId, serverTime: Date.now() });
        const ping = setInterval(() => {
          if (conns.get(deviceId) !== conn) return;
          sseSend(conn, 'ping', { at: Date.now() });
          // 超时回收：连接对象移除（pending 挂在 pendings 表，由各自 timer 超时）
          if (Date.now() - conn.lastSeen > ONLINE_TIMEOUT_MS) {
            conns.delete(deviceId);
            clearInterval(ping);
            try { conn.res.end(); } catch { /* 已断 */ }
          }
        }, HEARTBEAT_SSE_MS);
        req.on('close', () => {
          clearInterval(ping);
          audit({ op: 'sse-close', deviceId, aliveMs: Date.now() - (conn.lastSeen || Date.now()) });
          // 重连场景下旧连接的 close 可能晚于新连接建立——别把新连接删掉
          if (conns.get(deviceId) !== conn) return;
          conns.delete(deviceId);
        });
        return; // SSE 长连接由 res 持有
      }

      // ---- 手机端：轮询兜底通道（SSE 被内网穿透/代理吞掉时的可靠替代）----
      // GET /api/phone/poll?deviceId=xx → { deviceId, registered:true, commands:[...] }
      // 轮询到的设备视为在线（pollers 记录时间）；返回待投递指令并从 outbox 移除。
      if (pathname === '/api/phone/poll' && req.method === 'GET') {
        const deviceId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('deviceId') ?? '';
        if (!DEVICE_ID_RE.test(deviceId)) return sendJson(400, { error: 'bad deviceId', code: 'BAD_REQUEST' });
        pollers.set(deviceId, Date.now());
        const conn = conns.get(deviceId);
        if (conn) conn.lastSeen = Date.now();
        const store = readStore();
        if (store.devices[deviceId]) { store.devices[deviceId].lastSeen = Date.now(); writeStore(store); }
        const box = outbox.get(deviceId);
        const commands = box ? [...box.values()] : [];
        box?.clear();
        audit({ op: 'poll', deviceId, n: commands.length });
        return sendJson(200, { deviceId, registered: true, serverTime: Date.now(), commands });
      }

      // ---- 手机端：能力上报（SSE registered 后调用；consent 过的设备才接受） ----
      if (pathname === '/api/phone/register' && req.method === 'POST') {
        const { body } = await collectBody(req);
        const b = JSON.parse(body || '{}');
        const deviceId = String(b.deviceId ?? '');
        const name = String(b.name ?? '手机');
        const kind = b.kind === 'desktop' ? 'desktop' : 'phone';
        if (!DEVICE_ID_RE.test(deviceId)) return sendJson(400, { error: 'bad deviceId', code: 'BAD_REQUEST' });
        // 桌面端是 AI 侧转发台，不是被访问端点——拒绝登记，防抢占手机指令
        if (kind === 'desktop') return sendJson(403, { error: '桌面端不是手机端点', code: 'DESKTOP_NOT_ENDPOINT' });
        const conn = conns.get(deviceId);
        if (conn) conn.lastSeen = Date.now();
        pollers.set(deviceId, Date.now()); // 轮询/上报都证明设备活着
        const store = readStore();
        const known = store.devices[deviceId];
        if (!known) {
          return sendJson(200, { ok: false, consentRequired: true, code: 'CONSENT_REQUIRED' });
        }
        known.name = name;
        known.kind = 'phone';
        known.capabilities = Array.isArray(b.capabilities) ? b.capabilities.map(String).slice(0, 32) : [];
        known.lastSeen = Date.now();
        writeStore(store);
        return sendJson(200, { ok: true, consented: true, name: known.name });
      }

      // ---- 手机端：consent（首次连接的一行确认；撤销即除名） ----
      if (pathname === '/api/phone/consent' && req.method === 'POST') {
        const { body } = await collectBody(req);
        const b = JSON.parse(body || '{}');
        const deviceId = String(b.deviceId ?? '');
        const allow = b.allow === true;
        const kind = b.kind === 'desktop' ? 'desktop' : 'phone';
        if (!DEVICE_ID_RE.test(deviceId)) return sendJson(400, { error: 'bad deviceId', code: 'BAD_REQUEST' });
        if (kind === 'desktop') return sendJson(403, { error: '桌面端不是手机端点', code: 'DESKTOP_NOT_ENDPOINT' });
        const store = readStore();
        if (allow) {
          store.devices[deviceId] = {
            ...(store.devices[deviceId] ?? {}),
            kind: 'phone',
            name: String(b.name ?? '手机'),
            consentedAt: store.devices[deviceId]?.consentedAt ?? Date.now(),
            capabilities: [],
            lastSeen: Date.now(),
          };
        } else {
          delete store.devices[deviceId];
        }
        writeStore(store);
        audit({ op: 'consent', deviceId, allow });
        return sendJson(200, { ok: true });
      }

      // ---- 手机端：心跳 + 结果回传 ----
      if (pathname === '/api/phone/heartbeat' && req.method === 'POST') {
        const { body } = await collectBody(req);
        const b = JSON.parse(body || '{}');
        const deviceId = String(b.deviceId ?? '');
        const conn = conns.get(deviceId);
        if (conn) conn.lastSeen = Date.now();
        pollers.set(deviceId, Date.now());
        const store = readStore();
        if (store.devices[deviceId]) { store.devices[deviceId].lastSeen = Date.now(); writeStore(store); }
        return sendJson(200, { ok: true });
      }

      if (pathname === '/api/phone/result' && req.method === 'POST') {
        const { body } = await collectBody(req);
        const b = JSON.parse(body || '{}');
        const deviceId = String(b.deviceId ?? '');
        const commandId = String(b.commandId ?? '');
        pollers.set(deviceId, Date.now());
        const conn = conns.get(deviceId);
        if (conn) conn.lastSeen = Date.now();
        const pend = pendings.get(deviceId);
        const pending = pend?.get(commandId);
        if (!pending) return sendJson(404, { error: 'unknown commandId', code: 'COMMAND_NOT_FOUND' });
        pend.delete(commandId);
        clearTimeout(pending.timer);
        const clamped = clampResult(b.data);
        audit({ op: 'result', deviceId, commandId, ok: b.ok !== false, truncated: clamped.truncated });
        pending.resolve({ ok: b.ok !== false, data: clamped.data, truncated: clamped.truncated, error: b.error ? String(b.error).slice(0, 500) : undefined });
        return sendJson(200, { ok: true });
      }

      // ---- AI 侧：下发指令（cap.tool.phone/exec 由前端半边转发到这里） ----
      if (pathname === '/api/phone/command' && req.method === 'POST') {
        const { body, tooLarge } = await collectBody(req, 128 * 1024);
        if (tooLarge) return sendJson(413, { error: 'payload too large', code: 'PAYLOAD_TOO_LARGE' });
        const b = JSON.parse(body || '{}');
        const action = String(b.action ?? '');
        const payload = b.payload ?? {};
        const timeoutMs = Math.min(Math.max(Number(b.timeoutMs) || COMMAND_TIMEOUT_MS, 1000), 120_000);

        const store = readStore();
        // 目标设备选择：指定 deviceId（在线优先）或第一个在线设备
        // 老记录没有 kind 字段，按手机处理（向后兼容）；明确标 desktop 的一律排除
        const consentedIds = Object.keys(store.devices).filter((id) => store.devices[id]?.kind !== 'desktop');
        if (consentedIds.length === 0) {
          return sendJson(404, { error: '没有已确认的手机设备——请在手机上打开应用并允许 AI 访问', code: 'NO_DEVICE' });
        }
        let target = null;
        if (b.deviceId) {
          const id = String(b.deviceId);
          target = isOnline(id) && store.devices[id]?.kind !== 'desktop' ? { id } : null;
        } else {
          for (const id of consentedIds) {
            if (isOnline(id)) { target = { id }; break; }
          }
        }
        if (!target) {
          const lastSeen = Math.max(...consentedIds.map((id) => Number(store.devices[id].lastSeen) || 0));
          const mins = lastSeen ? Math.max(1, Math.round((Date.now() - lastSeen) / 60000)) : 0;
          return sendJson(503, {
            error: `设备不在线${mins ? `（最后在线 ${mins} 分钟前）` : ''}——手机端需保持打开`,
            code: 'DEVICE_OFFLINE',
          });
        }

        // 动作白名单（allowlist 模式）：能力清单校验
        const dev = store.devices[target.id];
        const knownCaps = Array.isArray(dev?.capabilities) ? dev.capabilities : [];
        if (store.mode !== 'yolo' && knownCaps.length > 0 && !knownCaps.includes(action)) {
          return sendJson(403, { error: `设备未声明能力 ${action}（已声明：${knownCaps.join(', ') || '无'}）`, code: 'CAP_NOT_DECLARED', denied: true });
        }

        const commandId = randomUUID();
        const cmd = { commandId, action, payload };
        const result = await new Promise((resolveP, rejectP) => {
          const timer = setTimeout(() => {
            const pend = pendings.get(target.id);
            pend?.delete(commandId);
            rejectP(new Error(`command timeout after ${timeoutMs}ms`));
          }, timeoutMs);
          let pend = pendings.get(target.id);
          if (!pend) { pend = new Map(); pendings.set(target.id, pend); }
          pend.set(commandId, { resolve: resolveP, reject: rejectP, timer });
          enqueueCommand(target.id, commandId, cmd); // SSE 即时投递 + outbox 供轮询兜底
        }).catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e), code: 'COMMAND_FAILED' }));

        audit({ op: 'command', deviceId: target.id, action, commandId, ok: result.ok !== false });
        return sendJson(result.ok === false && result.code ? 502 : 200, result);
      }

      return next?.();
    } catch (e) {
      audit({ op: 'error', error: e instanceof Error ? e.message : String(e) });
      return sendJson(500, { error: 'internal error', code: 'INTERNAL' });
    }
  };
}
