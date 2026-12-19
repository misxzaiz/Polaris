/**
 * phone-agent 服务端集成测试：手机端点信令枢纽（docs/mobile-app-plan.md §9）。
 *
 * 复用「独立实例 + cookie client」模式。覆盖：
 * 登录门禁 / SSE 注册与 consent 门禁（未确认设备 AI 调不到）/
 * 指令下发→手机执行→结果回传全链路 / 未声明能力拒绝 / 无设备与离线结构化错误 /
 * consent 撤销立即除名 / 结果体积截断。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProdServer } from '../server/prod-server.mjs';

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'plite-phone-agent-'));
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>shell</title>');
  return { root, dist, dataDir: join(root, 'data') };
}

async function startHost(t, { dist, dataDir }) {
  const server = await createProdServer({ dist, dataDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const client = () => {
    let cookie = '';
    const send = async (path, { method = 'GET', body } = {}) => {
      const res = await fetch(base + path, {
        method,
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
      });
      for (const c of res.headers.getSetCookie?.() ?? []) {
        const pair = c.split(';')[0];
        if (pair.startsWith('plite.sid=')) cookie = pair;
      }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: res.status, text, json };
    };
    return { send, cookie: () => cookie };
  };

  return { base, port, client, dataDir };
}

async function login(t, env) {
  const c = env.client();
  const r = await c.send('/api/auth/login', {
    method: 'POST',
    body: { username: 'boss', password: 'secret123' },
  });
  assert.equal(r.status, 200);
  return c;
}

/** 模拟一台手机：SSE 连接 + 收 command 事件执行并回传结果（ownerClient 为已登录 client） */
async function connectPhone(t, env, ownerClient, { consent = true, caps = ['clipboard.read'], deviceId, kind } = {}) {
  // SSE：手动建连读流（fetch 流式读取）
  const controller = new AbortController();
  const qs = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
  const res = await fetch(env.base + '/api/phone/events' + qs, {
    headers: { cookie: ownerClient.cookie() },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);

  const phone = {
    deviceId: null,
    closed: false,
    controller,
    /** 持续 reader：SSE 连接只建一次 reader，帧缓冲在实例上 */
    _reader: null,
    _buf: '',
    async nextEvent(timeoutMs = 3000) {
      if (!phone._reader) phone._reader = res.body.getReader();
      const decoder = new TextDecoder();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        while (true) {
          // 缓冲里已有完整帧 → 直接返回（并从缓冲消费）
          const m = /event: ([\w.]+)\ndata: (.+?)\n\n/.exec(phone._buf);
          if (m) {
            phone._buf = phone._buf.slice(m.index + m[0].length);
            return { event: m[1], data: JSON.parse(m[2]) };
          }
          const { done, value } = await phone._reader.read();
          if (done) break;
          phone._buf += decoder.decode(value, { stream: true });
        }
      } finally {
        clearTimeout(timer);
      }
      throw new Error('SSE stream ended');
    },
    async close() {
      phone.closed = true;
      controller.abort();
    },
  };

  // 注册流：registered 事件给 deviceId
  const reg = await phone.nextEvent();
  assert.equal(reg.event, 'registered');
  phone.deviceId = reg.data.deviceId;
  if (deviceId) assert.equal(phone.deviceId, deviceId, 'SSE 必须沿用客户端持久化的 deviceId');

  if (consent) {
    const cr = await ownerClient.send('/api/phone/consent', {
      method: 'POST',
      body: { deviceId: phone.deviceId, allow: true, name: '测试手机', kind },
    });
    assert.equal(cr.status, 200);
  }
  const rr = await ownerClient.send('/api/phone/register', {
    method: 'POST',
    body: { deviceId: phone.deviceId, name: '测试手机', capabilities: caps, kind },
  });
  phone.register = rr;
  return phone;
}

test('未登录：全部 /api/phone/* 一律 401', async (t) => {
  const env = await startHost(t, tempRoot());
  const anon = env.client();
  for (const p of ['/api/phone/hello', '/api/phone/command', '/api/phone/result']) {
    const r = await anon.send(p, { method: 'POST', body: {} });
    assert.equal(r.status, 401, p);
  }
  const h = await anon.send('/api/phone/hello');
  assert.equal(h.status, 401);
});

test('hello：登录后可用（前端握手探针）', async (t) => {
  const env = await startHost(t, tempRoot());
  const c = await login(t, env);
  const r = await c.send('/api/phone/hello');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
});

/** 读审计日志最后一条指定 op 的记录 */
function lastAudit(dataDir, op) {
  const lines = readFileSync(join(dataDir, 'phone-audit.log'), 'utf8')
    .trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  return lines.filter((l) => l.op === op).pop();
}

test('401 审计区分「没带 cookie」与「cookie 失效」（2026-12-06 回归）', async (t) => {
  // 背景：此前 573 条 401 只记 path+ua，两种情况分不开，排查反复误判（先后归因反代吞
  // POST 体、随机端口、SSE 振荡，全错）。现在必须一眼可辨。
  const { root, dist, dataDir } = tempRoot();
  const env = await startHost(t, { root, dist, dataDir });

  // ① 完全不带 cookie
  const anon = env.client();
  const r1 = await anon.send('/api/phone/hello');
  assert.equal(r1.status, 401);
  const a1 = lastAudit(dataDir, 'auth-rejected');
  assert.equal(a1.hasCookie, false, '无 cookie 时 hasCookie 必须为 false');
  assert.equal(a1.verdict, 'no-cookie-sent');
  assert.equal(a1.sidDigest, undefined, '无 cookie 不应有 sidDigest');

  // ② 带了 cookie 但服务端无此会话（伪造一个不存在的 sid）
  const res = await fetch(env.base + '/api/phone/hello', { headers: { cookie: 'plite.sid=deadbeefdeadbeefdeadbeef' } });
  assert.equal(res.status, 401);
  const a2 = lastAudit(dataDir, 'auth-rejected');
  assert.equal(a2.hasCookie, true, '带了 cookie 时 hasCookie 必须为 true');
  assert.equal(a2.verdict, 'cookie-present-but-invalid');
  assert.ok(a2.sidDigest && a2.sidDigest.length === 12, 'sidDigest 应为 12 位不可逆摘要');
  assert.ok(!a2.sidDigest.includes('deadbeef'), '摘要不得泄露原始 sid');
});

test('client-report：免鉴权自报告写入审计且不回显内容', async (t) => {
  // 端点必须免鉴权——手机卡 401 时恰恰没有合法会话，若放在门禁后则最需要数据的场景
  // 永远拿不到数据。
  const { root, dist, dataDir } = tempRoot();
  const env = await startHost(t, { root, dist, dataDir });
  const anon = env.client();

  const r = await anon.send('/api/phone/client-report', {
    method: 'POST',
    body: {
      reason: 'hello-401',
      origin: 'http://127.0.0.1:8730',
      href: 'http://127.0.0.1:8730/',
      isPhone: true,
      secureContext: true,
      cookieVisible: false,
      deviceId: 'dev-abc123',
      hasLocalDeviceId: true,
      started: false,
      channelError: '登录会话无效（401）',
    },
  });
  assert.equal(r.status, 200, '免鉴权端点未登录也应 200');
  assert.deepEqual(r.json, { ok: true }, '只回 {ok:true}，不回显任何上报内容');

  const a = lastAudit(dataDir, 'client-report');
  assert.equal(a.reason, 'hello-401');
  assert.equal(a.origin, 'http://127.0.0.1:8730', 'origin 是定位随机端口/漂移的关键');
  assert.equal(a.isPhone, true);
  assert.equal(a.secureContext, true);
  assert.equal(a.hasLocalDeviceId, true);
  assert.equal(a.started, false, '必须记通道是否已启动：「页面活着但通道未启动」与「启动了连不上」靠它区分');
  assert.equal(a.hasCookie, false, '服务端视角：这次上报本身没带会话 cookie');
});

test('client-report：超长字段被截断，且不产生副作用', async (t) => {
  const { root, dist, dataDir } = tempRoot();
  const env = await startHost(t, { root, dist, dataDir });
  const anon = env.client();

  const r = await anon.send('/api/phone/client-report', {
    method: 'POST',
    body: { reason: 'x'.repeat(500), origin: 'y'.repeat(500), channelError: 'z'.repeat(500) },
  });
  assert.equal(r.status, 200);
  const a = lastAudit(dataDir, 'client-report');
  assert.ok(a.reason.length <= 40, 'reason 截断到 40');
  assert.ok(a.origin.length <= 120, 'origin 截断到 120');
  assert.ok(a.channelError.length <= 160, 'channelError 截断到 160');

  // 免鉴权端点绝不能碰设备表：未登录上报后 AI 仍然看不到任何设备
  const c = await login(t, env);
  const cmd = await c.send('/api/phone/command', { method: 'POST', body: { action: 'notify', payload: {} } });
  assert.equal(cmd.status, 404);
  assert.equal(cmd.json.code, 'NO_DEVICE', '自报告不得让设备进名册');
});

test('client-report：畸形 JSON 不崩（审计仍记一条）', async (t) => {
  const { root, dist, dataDir } = tempRoot();
  const env = await startHost(t, { root, dist, dataDir });
  const res = await fetch(env.base + '/api/phone/client-report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json',
  });
  assert.equal(res.status, 200);
  const a = lastAudit(dataDir, 'client-report');
  assert.ok(a, '畸形 body 也应留一条审计');
});

test('全链路：consent → AI 指令下发 → 手机执行 → 结果回传', async (t) => {
  const env = await startHost(t, tempRoot());
  const owner = await login(t, env);
  const phone = await connectPhone(t, env, owner, { consent: true });

  // AI（另一个登录会话，模拟桌面端）下发指令；同时手机侧开始监听
  const commandP = owner.send('/api/phone/command', {
    method: 'POST',
    body: { action: 'clipboard.read', payload: {}, timeoutMs: 5000 },
  });

  const evt = await phone.nextEvent();
  assert.equal(evt.event, 'command');
  assert.equal(evt.data.action, 'clipboard.read');
  // 手机执行后回传
  const fr = await owner.send('/api/phone/result', {
    method: 'POST',
    body: { deviceId: phone.deviceId, commandId: evt.data.commandId, ok: true, data: '剪贴板内容' },
  });
  assert.equal(fr.status, 200);

  const cr = await commandP;
  assert.equal(cr.status, 200);
  assert.equal(cr.json.ok, true);
  assert.equal(cr.json.data, '剪贴板内容');

  await phone.close();
});

test('未 consent 的设备：AI 调用报无设备（consentRequired 链路）', async (t) => {
  const env = await startHost(t, tempRoot());
  const owner = await login(t, env);
  // 只连 SSE，不 consent
  const phone = await connectPhone(t, env, owner, { consent: false });
  // register 应返回 consentRequired
  // （connectPhone 中 consent=false 时 register 的结果这里重发验证）
  const rr = await owner.send('/api/phone/register', {
    method: 'POST',
    body: { deviceId: phone.deviceId, name: 'x', capabilities: [] },
  });
  assert.equal(rr.json.ok, false);
  assert.equal(rr.json.code, 'CONSENT_REQUIRED');

  // AI 调用：无已确认设备 → 结构化错误
  const cr = await owner.send('/api/phone/command', {
    method: 'POST',
    body: { action: 'clipboard.read' },
  });
  assert.equal(cr.status, 404);
  assert.equal(cr.json.code, 'NO_DEVICE');
  await phone.close();
});

test('consent 撤销立即除名（AI 马上不可见）', async (t) => {
  const env = await startHost(t, tempRoot());
  const owner = await login(t, env);
  const phone = await connectPhone(t, env, owner);
  // 撤销
  const revoke = await owner.send('/api/phone/consent', {
    method: 'POST',
    body: { deviceId: phone.deviceId, allow: false },
  });
  assert.equal(revoke.status, 200);
  const cr = await owner.send('/api/phone/command', {
    method: 'POST',
    body: { action: 'clipboard.read' },
  });
  assert.equal(cr.status, 404);
  assert.equal(cr.json.code, 'NO_DEVICE');
  await phone.close();
});

test('未声明能力：allowlist 模式下拒绝并回 denied', async (t) => {
  const env = await startHost(t, tempRoot());
  const owner = await login(t, env);
  const phone = await connectPhone(t, env, owner, { caps: ['clipboard.read'] });
  const cr = await owner.send('/api/phone/command', {
    method: 'POST',
    body: { action: 'notify' }, // 手机没声明 notify
  });
  assert.equal(cr.status, 403);
  assert.equal(cr.json.code, 'CAP_NOT_DECLARED');
  assert.equal(cr.json.denied, true);
  await phone.close();
});

test('结果超限截断（64KB 头尾保留 + truncated 标记）', async (t) => {
  const env = await startHost(t, tempRoot());
  const owner = await login(t, env);
  const phone = await connectPhone(t, env, owner, { caps: ['clipboard.read', 'page.snap'] });
  const big = 'x'.repeat(80 * 1024); // 80KB：超 64KB 截断阈值、低于手机端 result body 上限
  const commandP = owner.send('/api/phone/command', {
    method: 'POST',
    body: { action: 'page.snap', timeoutMs: 5000 },
  });
  const evt = await phone.nextEvent();
  await owner.send('/api/phone/result', {
    method: 'POST',
    body: { deviceId: phone.deviceId, commandId: evt.data.commandId, ok: true, data: big },
  });
  const cr = await commandP;
  assert.equal(cr.status, 200);
  assert.equal(cr.json.ok, true);
  assert.equal(cr.json.truncated, true);
  assert.ok(cr.json.data.length < 100 * 1024);
  assert.ok(cr.json.data.includes('[truncated]'));
  await phone.close();
});

test('持久 deviceId：重连沿用同一 ID，同意不过期，新连接接管指令', async (t) => {
  const env = await startHost(t, tempRoot());
  const owner = await login(t, env);
  const id = 'dev-persist001';
  const first = await connectPhone(t, env, owner, { consent: true, deviceId: id });

  // 模拟手机切后台回来：同 ID 重新建连，不再点「允许」
  const second = await connectPhone(t, env, owner, { consent: false, deviceId: id });
  assert.equal(second.register.json.consented, true, '重连应沿用之前的同意，不再要求重新点允许');

  const commandP = owner.send('/api/phone/command', {
    method: 'POST', body: { action: 'clipboard.read', timeoutMs: 5000 },
  });
  const evt = await second.nextEvent();
  assert.equal(evt.event, 'command', '指令必须打到新连接，不能打进被替换的旧流');
  await owner.send('/api/phone/result', {
    method: 'POST',
    body: { deviceId: id, commandId: evt.data.commandId, ok: true, data: '重连后仍可读' },
  });
  const cr = await commandP;
  assert.equal(cr.status, 200);
  assert.equal(cr.json.data, '重连后仍可读');
  await first.close();
  await second.close();
});

test('桌面端点排除：kind=desktop 的 register/consent 被拒且进不了设备表', async (t) => {
  const env = await startHost(t, tempRoot());
  const owner = await login(t, env);
  const desk = await connectPhone(t, env, owner, { consent: false, kind: 'desktop' });
  assert.equal(desk.register.status, 403);
  assert.equal(desk.register.json.code, 'DESKTOP_NOT_ENDPOINT');

  const consentR = await owner.send('/api/phone/consent', {
    method: 'POST', body: { deviceId: desk.deviceId, allow: true, kind: 'desktop' },
  });
  assert.equal(consentR.status, 403);

  const cr = await owner.send('/api/phone/command', {
    method: 'POST', body: { action: 'clipboard.read' },
  });
  assert.equal(cr.status, 404);
  assert.equal(cr.json.code, 'NO_DEVICE');
  await desk.close();
});

test('指令只选手机端点：名册里标成 desktop 的在线设备不被选中', async (t) => {
  const env = await startHost(t, tempRoot());
  const owner = await login(t, env);
  const phone = await connectPhone(t, env, owner);

  // 模拟旧版桌面误点允许留下的记录：把它标成 desktop
  const storePath = join(env.dataDir, 'phone-gateway.json');
  const store = JSON.parse(readFileSync(storePath, 'utf8'));
  store.devices[phone.deviceId].kind = 'desktop';
  writeFileSync(storePath, JSON.stringify(store, null, 2));

  const cr = await owner.send('/api/phone/command', {
    method: 'POST', body: { action: 'clipboard.read' },
  });
  assert.equal(cr.status, 404);
  assert.equal(cr.json.code, 'NO_DEVICE');
  await phone.close();
});
