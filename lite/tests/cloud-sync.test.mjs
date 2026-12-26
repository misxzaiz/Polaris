/**
 * cloud-sync 插件测试（规格 desktop/plans/global-memory-kv-sync-spec.md §6/§7/§9）。
 *
 * 假 Supabase：node:http 起一个内存版，实现本插件用到的四个端点——
 *   POST /auth/v1/token（password / refresh_token，refresh token 轮换）、/auth/v1/logout
 *   GET  /rest/v1/polaris_kv（prefix / updated_at gt|gte 过滤、升序、limit）
 *   POST /rest/v1/rpc/polaris_kv_push（严格大于才覆盖 + secret CHECK 约束）
 * 全部要求 apikey + Bearer（否则 401），并记录请求日志以断言「先拉后推」「增量游标」。
 *
 * 两层：①集成层——真实 createHost 装配链（kv-store sqlite + long-memory + provider store）+ cookie
 * 客户端，走 /api/cloud-sync/* 与 /api/sync/kv；②控制器层——createCloudSync 直测 init-schema
 * （fetch 打桩，绝不触网）与连接码纯函数。
 * 每个宿主实例装配后先关掉 cloud-sync 的后台定时器，断言只反映手动触发的同步。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHost } from '../server/host.mjs';
import { createCloudSync, buildConnectionCode, parseConnectionCode } from '../plugins/cloud-sync/server.mjs';

const EMAIL = 'dev@example.com';
const PASSWORD = 'pw-dev-123';
const EPISODE_TTL_MS = 14 * 24 * 3600 * 1000;

/* ---------------- 假 Supabase ---------------- */

const readJson = (req) => new Promise((resolve) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
});

async function startFake() {
  const PUBLISHABLE = 'sb_publishable_fake_0123456789abcdef';
  const users = new Map([[EMAIL, { id: 'user-dev', email: EMAIL, password: PASSWORD }]]);
  const access = new Map();    // accessToken → email
  const refresh = new Map();   // refreshToken → email（轮换：用过即删）
  const rows = new Map();      // `${prefix}\u0000${key}` → { prefix,key,value,updated_at,deleted_at }
  const log = [];              // { kind:'auth'|'pull'|'push', path, grant?, prefix?, query?, authed, apikeyOk, body }
  let seq = 0;
  let secretPushAttempts = 0;

  const issue = (email) => {
    const a = `acc_${++seq}`;
    const r = `ref_${++seq}`;
    access.set(a, email);
    refresh.set(r, email);
    return {
      access_token: a, token_type: 'bearer', expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: r,
      user: { id: users.get(email)?.id ?? 'uid', email },
    };
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake');
    const body = await readJson(req);
    const reply = (status, obj) => {
      if (status === 204) { res.writeHead(204); res.end(); return; }
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const apikeyOk = req.headers.apikey === PUBLISHABLE;
    const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? null;
    const email = bearer && access.has(bearer) ? access.get(bearer) : null;
    const path = url.pathname;
    const prefix = /^eq\.(.+)$/.exec(url.searchParams.get('prefix') ?? '')?.[1] ?? null;
    const kind = path.startsWith('/auth/') ? 'auth' : req.method === 'GET' ? 'pull' : 'push';
    log.push({ kind, path, grant: url.searchParams.get('grant_type'), prefix, query: url.search, authed: !!email, apikeyOk, body });

    if (path === '/auth/v1/token') {
      if (!apikeyOk) return reply(401, { message: 'Invalid API key', code: 'Invalid API key' });
      const grant = url.searchParams.get('grant_type');
      if (grant === 'password') {
        const u = users.get(String(body.email ?? '').toLowerCase());
        if (!u || u.password !== body.password) return reply(400, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
        return reply(200, issue(u.email));
      }
      if (grant === 'refresh_token') {
        const who = refresh.get(String(body.refresh_token ?? ''));
        if (!who) return reply(400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token: Already Used' });
        refresh.delete(String(body.refresh_token)); // 轮换：旧的立即作废
        return reply(200, issue(who));
      }
      return reply(400, { error: 'unsupported_grant_type' });
    }
    if (path === '/auth/v1/logout') {
      for (const [k, v] of refresh) if (v === email) refresh.delete(k);
      return reply(204);
    }

    const restAuthed = () => {
      if (!apikeyOk) { reply(401, { message: 'No API key found in request' }); return false; }
      if (!email) { reply(401, { code: 'PGRST301', message: 'JWT expired' }); return false; }
      return true;
    };
    if (path === '/rest/v1/polaris_kv' && req.method === 'GET') {
      if (!restAuthed()) return undefined;
      // 主查询按规格排序；/test 的探测请求（select=updated_at&limit=1）不带排序
      const order = url.searchParams.get('order');
      if (prefix && order !== 'updated_at.asc' && order !== 'key.asc') return reply(400, { message: 'order must be updated_at.asc' });
      const keyFilter = /^(eq|gt)\.(.+)$/.exec(url.searchParams.get('key') ?? '');
      const keyValue = keyFilter ? keyFilter[2].replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"').replace(/\\\\/g, '\\') : null;
      const since = /^(gt|gte|eq)\.(.+)$/.exec(url.searchParams.get('updated_at') ?? '');
      const limit = Number(url.searchParams.get('limit')) || 1000;
      let list = [...rows.values()]
        .filter((r) => (prefix ? r.prefix === prefix : true))
        .filter((r) => (keyFilter ? (keyFilter[1] === 'eq' ? r.key === keyValue : r.key > keyValue) : true));
      if (since) {
        const cursor = Date.parse(since[2]);
        list = list.filter((r) => (since[1] === 'gt' ? r.updated_at > cursor : since[1] === 'eq' ? r.updated_at === cursor : r.updated_at >= cursor));
      }
      list.sort((a, b) => a.updated_at - b.updated_at || (a.key < b.key ? -1 : 1));
      return reply(200, list.slice(0, limit).map((r) => ({
        prefix: r.prefix, key: r.key, value: r.value,
        updated_at: new Date(r.updated_at).toISOString(),
        deleted_at: r.deleted_at === null ? null : new Date(r.deleted_at).toISOString(),
      })));
    }
    if (path === '/rest/v1/rpc/polaris_kv_push' && req.method === 'POST') {
      if (!restAuthed()) return undefined;
      let applied = 0;
      for (const it of Array.isArray(body?.items) ? body.items : []) {
        // 规格 §7 的 CHECK 约束：memory 前缀不得出现 secret
        if (it.prefix === 'memory' && it.value && it.value.kind === 'secret') {
          secretPushAttempts += 1;
          return reply(400, { code: '23514', message: 'new row for relation "polaris_kv" violates check constraint "polaris_kv_no_secret"' });
        }
        const ts = Date.parse(it.updated_at);
        if (typeof it.prefix !== 'string' || typeof it.key !== 'string' || !Number.isFinite(ts)) return reply(400, { code: '22P02', message: 'bad item' });
        const existing = rows.get(`${it.prefix}\u0000${it.key}`);
        if (existing && !(ts > existing.updated_at)) continue; // 严格大于才覆盖
        rows.set(`${it.prefix}\u0000${it.key}`, {
          prefix: it.prefix, key: it.key, value: it.value ?? null, updated_at: ts,
          deleted_at: it.deleted_at ? Date.parse(it.deleted_at) : null, origin_device: it.origin_device,
        });
        applied += 1;
      }
      return reply(200, { applied });
    }
    return reply(404, { message: `Not found: ${path}` });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    PUBLISHABLE, log, rows, access, refresh,
    secretPushAttempts: () => secretPushAttempts,
    rowsOf: (prefix) => new Map([...rows].filter(([, r]) => r.prefix === prefix).map(([id, r]) => [id.split('\u0000')[1], r])),
    seedRow: (prefix, key, value, updatedAtMs, deletedAtMs = null) => {
      rows.set(`${prefix}\u0000${key}`, { prefix, key, value, updated_at: updatedAtMs, deleted_at: deletedAtMs });
    },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

/* ---------------- 真实装配链的 Lite 实例 ---------------- */

async function startLite(t) {
  const root = mkdtempSync(join(tmpdir(), 'plite-csync-'));
  const dataDir = join(root, 'data');
  const host = createHost({ dataDir });
  // 与 prod-server 同款的中间件链装配（这里不需要静态资源，省掉 dist 目录）
  const server = createServer((req, res) => {
    let i = 0;
    const chain = host.middlewares;
    const next = () => {
      const h = chain[i++];
      if (!h) { res.writeHead(404); res.end('not found'); return; }
      Promise.resolve().then(() => h(req, res, next)).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end('internal error');
      });
    };
    next();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await new Promise((r) => setTimeout(r, 150)); // 留一拍给 sqlite/WAL 句柄收干净（Windows）
    for (let i = 0; i < 5; i += 1) {
      try { rmSync(root, { recursive: true, force: true }); return; } catch { await new Promise((r) => setTimeout(r, 80)); }
    }
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = () => {
    let cookie = '';
    const send = async (path, { method = 'GET', body, headers } = {}) => {
      const res = await fetch(base + path, {
        method,
        headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(headers ?? {}) },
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
    return { send };
  };
  const cs = host.registry.getService('cloud-sync');
  cs.stop(); // 关掉后台定时器：断言只反映测试手动触发的同步
  return { root, dataDir, host, base, client, cs, kv: host.registry.getService('kv-store'), store: host.store };
}

/** 登录 Lite（拿 cookie），返回已登录客户端 */
async function loginLite(lite) {
  const c = lite.client();
  const r = await c.send('/api/auth/login', { method: 'POST', body: { username: 'boss', password: 'secret123' } });
  assert.equal(r.status, 200, `Lite 登录失败：${r.text}`);
  return c;
}

/** 配置云端地址并登录云端账号 */
async function connect(c, fake, email = EMAIL, password = PASSWORD) {
  const acc = await c.send('/api/cloud-sync/account', { method: 'POST', body: { url: fake.base, publishableKey: fake.PUBLISHABLE } });
  assert.equal(acc.status, 200, `配置账号失败：${acc.text}`);
  const signIn = await c.send('/api/cloud-sync/sign-in', { method: 'POST', body: { email, password } });
  assert.equal(signIn.status, 200, `云端登录失败：${signIn.text}`);
}

async function sync(c) {
  const r = await c.send('/api/cloud-sync/sync-now', { method: 'POST', body: {} });
  assert.equal(r.status, 200, `sync-now 失败：${r.text}`);
  return r.json;
}

const memoryItem = (id, text, kind, extra = {}) => {
  const now = Date.now();
  return { id, text, kind, reason: '测试', createdAt: now, updatedAt: now, ...extra };
};

/** 测试专用后门：把某行的 updated_at 改成 0，模拟迁移前写入的历史数据 */
function zeroRowTs(lite, id) {
  const db = new DatabaseSync(join(lite.dataDir, 'stores', 'kv-store.db'));
  try { db.prepare('UPDATE items SET updated_at = 0 WHERE id = ?').run(id); } finally { db.close(); }
}

/* ---------------- 集成层 ---------------- */

test('门禁与账号：未登录 Lite 一律 401；连接码（含 s=）配置；状态三态；未登录云端不触网', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const lite = await startLite(t);

  // 未登录 Lite：本插件全部端点与 Hub 端点一律 401（写法对齐 long-memory）
  for (const [path, method] of [
    ['/api/cloud-sync/status', 'GET'], ['/api/cloud-sync/account', 'POST'], ['/api/cloud-sync/sign-in', 'POST'],
    ['/api/cloud-sync/sign-out', 'POST'], ['/api/cloud-sync/config', 'POST'], ['/api/cloud-sync/sync-now', 'POST'],
    ['/api/cloud-sync/test', 'POST'], ['/api/cloud-sync/init-schema', 'POST'], ['/api/sync/kv?prefix=memory', 'GET'],
  ]) {
    const r = await lite.client().send(path, { method, body: method === 'POST' ? {} : undefined });
    assert.equal(r.status, 401, `${method} ${path} 未登录应 401，实际 ${r.status}`);
    assert.equal(r.json.code, 'SESSION_REQUIRED');
  }

  const c = await loginLite(lite);
  const s0 = await c.send('/api/cloud-sync/status');
  assert.equal(s0.json.state, 'unconfigured');
  assert.equal(s0.json.configured, false);
  assert.deepEqual(s0.json.sync, {
    memory: { enabled: true }, themes: { enabled: true }, providers: { enabled: false, includeKeys: true }, kvPrefixes: [],
  }, '缺省对齐规格 §8');
  assert.equal(s0.json.scopes.themes.state, 'unsupported', 'Lite 无主题存储：标 unsupported');
  assert.equal(s0.json.schemaInit, 'supported');

  // 非法连接码 → 400
  const bad = await c.send('/api/cloud-sync/account', { method: 'POST', body: { connectionCode: 'https://nope.example' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'INVALID_CONNECTION_CODE');
  assert.match(bad.json.error, /polaris-sync:\/\//);

  // 未配置 / 已配置未登录：sync-now 明确拒绝，且假云端零请求
  const r0 = await c.send('/api/cloud-sync/sync-now', { method: 'POST', body: {} });
  assert.equal(r0.status, 400);
  assert.equal(r0.json.code, 'NOT_CONFIGURED');
  assert.equal(fake.log.length, 0, '未配置不触网');

  // 连接码：带同步配置 s=；其中的危险前缀（cloud-sync / long-memory）与非法项被剔除
  const code = buildConnectionCode({
    url: fake.base, publishableKey: fake.PUBLISHABLE,
    sync: { memory: { enabled: true }, providers: { enabled: false, includeKeys: false }, kvPrefixes: ['cloud-sync', 'long-memory', 'pocket-ledger', 'bad ns!'] },
  });
  const acc = await c.send('/api/cloud-sync/account', { method: 'POST', body: { connectionCode: code } });
  assert.equal(acc.status, 200, acc.text);
  assert.equal(acc.json.account.backend, 'supabase');
  assert.equal(acc.json.account.url, fake.base);
  assert.deepEqual(acc.json.sync, {
    memory: { enabled: true }, themes: { enabled: true }, providers: { enabled: false, includeKeys: false }, kvPrefixes: ['pocket-ledger'],
  });
  const s1 = await c.send('/api/cloud-sync/status');
  assert.equal(s1.json.state, 'configured');
  assert.equal(s1.json.loggedIn, false);
  assert.equal(s1.json.hasPublishableKey, true);
  assert.equal(s1.json.publishableKeyMasked, 'sb_pub...cdef', 'account 里只回脱敏形式');
  assert.equal(s1.json.publishableKey, undefined, '没有裸露的 publishableKey 字段');
  assert.ok(s1.json.connectionCode.includes(`k=${fake.PUBLISHABLE}`), '连接码本身含 publishable key（设计如此：它是公开信息）');
  const r1 = await c.send('/api/cloud-sync/sync-now', { method: 'POST', body: {} });
  assert.equal(r1.status, 400);
  assert.equal(r1.json.code, 'NOT_SIGNED_IN');
  assert.equal(fake.log.length, 0, '未登录云端不触网');

  // 密码错误：400 + 中文文案（401 留给 Lite 自身门禁，UI 不混淆）
  const wrong = await c.send('/api/cloud-sync/sign-in', { method: 'POST', body: { email: EMAIL, password: 'nope' } });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.json.code, 'SIGN_IN_FAILED');
  assert.match(wrong.json.error, /邮箱或密码错误/);

  // 假云端自身：没有 Bearer 的 REST 请求就是 401
  const bare = await fetch(`${fake.base}/rest/v1/polaris_kv?select=updated_at&limit=1`, { headers: { apikey: fake.PUBLISHABLE } });
  assert.equal(bare.status, 401);

  const ok = await c.send('/api/cloud-sync/sign-in', { method: 'POST', body: { email: EMAIL, password: PASSWORD } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.loggedIn, true);
  assert.equal(ok.json.userEmail, EMAIL);
  assert.equal(ok.json.state, 'signed-in');
  assert.doesNotMatch(ok.text, /acc_\d+|refreshToken|accessToken/, '令牌不出端');
  const session = lite.kv.get('cloud-sync', 'session');
  assert.match(session.accessToken, /^acc_\d+$/, '会话落 kv（设备档）');
  assert.ok(lite.kv.get('cloud-sync', 'account').deviceId.startsWith('dev_'), 'deviceId 在 account 里');
  const s2 = await c.send('/api/cloud-sync/status');
  assert.doesNotMatch(s2.text, /acc_\d+|ref_\d+|"accessToken"|"refreshToken"/);
  assert.equal(parseConnectionCode(s2.json.connectionCode).url, fake.base, 'status 回连接码（只含公开信息）');
});

test('/api/sync/kv：未放行前缀 403；放行前缀返回 changes+values；memory 以云表形态输出且 secret 不可见；POST 落本地；Link Bearer 可用', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const lite = await startLite(t);
  const c = await loginLite(lite);

  // 只放行 roam 档：memory + 用户勾选的 namespace；其余一律 403
  for (const prefix of ['cloud-sync', 'long-memory', 'polaris', 'pocket-ledger']) {
    const g = await c.send(`/api/sync/kv?prefix=${encodeURIComponent(prefix)}`);
    assert.equal(g.status, 403, `GET prefix=${prefix} 应 403，实际 ${g.status}`);
    assert.equal(g.json.code, 'PREFIX_NOT_ALLOWED');
    const p = await c.send('/api/sync/kv', { method: 'POST', body: { prefix, items: [], deletes: [] } });
    assert.equal(p.status, 403, `POST prefix=${prefix} 应 403`);
  }
  assert.equal((await c.send('/api/sync/kv')).status, 400, '缺 prefix → 400');

  // 勾选后放行通用 namespace
  const cfg = await c.send('/api/cloud-sync/config', { method: 'POST', body: { kvPrefixes: ['pocket-ledger'] } });
  assert.deepEqual(cfg.json.sync.kvPrefixes, ['pocket-ledger']);
  lite.kv.set('pocket-ledger', 'day:2026-12-26', { total: 3 });
  lite.kv.set('pocket-ledger', 'old', 1);
  lite.kv.del('pocket-ledger', 'old');
  const g = await c.send('/api/sync/kv?prefix=pocket-ledger&since=0');
  assert.equal(g.status, 200, g.text);
  assert.equal(g.json.ok, true);
  assert.equal(g.json.prefix, 'pocket-ledger');
  assert.ok(g.json.serverTime > 0);
  assert.deepEqual(g.json.changes.map((x) => [x.key, x.deletedAt === null]).sort(), [['day:2026-12-26', true], ['old', false]]);
  assert.deepEqual(g.json.values, { 'day:2026-12-26': { total: 3 } }, '墓碑不带值');

  // memory：kind 以云表形态输出（config→rule、event→episode）；secret 不可见；非 item.* 与子命名空间不同步
  lite.kv.set('long-memory', 'item.m1', { id: 'm1', text: '规则一', kind: 'config', createdAt: 1, updatedAt: 1, pinned: true });
  lite.kv.set('long-memory', 'item.m2', { id: 'm2', text: '事件二', kind: 'event', createdAt: 1, updatedAt: 1, expiresAt: 2 });
  lite.kv.set('long-memory', 'item.s1', { id: 's1', text: 'SECRET本地一', kind: 'secret', createdAt: 1, updatedAt: 1 });
  lite.kv.set('long-memory', 'settings', { enabled: true });
  lite.kv.set('long-memory.pet.x', 'item.p1', { id: 'p1', text: '桌宠独享', kind: 'fact', createdAt: 1, updatedAt: 1 });
  const m = await c.send('/api/sync/kv?prefix=memory&since=0');
  assert.equal(m.status, 200, m.text);
  assert.deepEqual(m.json.changes.map((x) => x.key), ['item.m1', 'item.m2']);
  assert.equal(m.json.values['item.m1'].kind, 'rule');
  assert.equal(m.json.values['item.m1'].pinned, true, '本地字段 pinned 保留');
  assert.equal(m.json.values['item.m1'].status, 'active');
  assert.equal(m.json.values['item.m2'].kind, 'episode');
  assert.doesNotMatch(m.text, /SECRET/, 'secret 不可见');
  assert.equal(m.json.values.settings, undefined, '非条目键不出端');
  assert.equal(m.json.values['pet.x.item.p1'], undefined, '子命名空间（桌宠独享库）不出端');

  // POST：远端变更落本地，响应 = apply 之后 since 之后的变更
  const now = Date.now();
  const post = await c.send('/api/sync/kv', {
    method: 'POST',
    body: {
      prefix: 'memory', since: 0,
      items: [
        { key: 'item.p1', value: { id: 'p1', kind: 'profile', text: '桌面带来的画像', updatedAt: now }, updatedAt: now },
        { key: 'item.s2', value: { id: 's2', kind: 'secret', text: 'SECRET远端', updatedAt: now }, updatedAt: now },
        { key: 'item.m1', value: { id: 'm1', kind: 'rule', text: '改过的规则', updatedAt: now }, updatedAt: now },
      ],
      deletes: [{ key: 'item.m2', deletedAt: now }],
    },
  });
  assert.equal(post.status, 200, post.text);
  assert.deepEqual(post.json.applied, { applied: 2, skipped: 0, deleted: 1, dropped: 1 }, 'secret 被丢弃');
  assert.deepEqual(post.json.changes.map((x) => x.key).sort(), ['item.m1', 'item.m2', 'item.p1'], '无 s2');
  assert.equal(lite.kv.get('long-memory', 'item.p1').kind, 'profile', 'Lite 不认识的 kind 原样保留');
  assert.equal(lite.kv.get('long-memory', 'item.s1').text, 'SECRET本地一', '本地 secret 不受远端影响');
  assert.equal(lite.kv.get('long-memory', 'item.s2'), null, '远端 secret 被丢弃');
  const m1 = lite.kv.get('long-memory', 'item.m1');
  assert.equal(m1.kind, 'config', 'rule → config 写回本地');
  assert.equal(m1.text, '改过的规则');
  assert.equal(lite.kv.get('long-memory', 'item.m2'), null, '墓碑落本地');

  // Polaris Link Bearer（配对后的手机）同样可用，但同样只放行 roam 档
  const pairCode = await c.send('/api/link/pair-code', { method: 'POST', body: {} });
  assert.equal(pairCode.status, 200, pairCode.text);
  const paired = await lite.client().send('/api/link/pair', { method: 'POST', body: { code: pairCode.json.code, deviceName: 'test-phone' } });
  assert.equal(paired.status, 200, paired.text);
  const phone = lite.client();
  const viaLink = await phone.send('/api/sync/kv?prefix=memory&since=0', { headers: { authorization: `Bearer ${paired.json.token}` } });
  assert.equal(viaLink.status, 200, viaLink.text);
  assert.equal(viaLink.json.values['item.m1'].kind, 'rule');
  const viaLinkDenied = await phone.send('/api/sync/kv?prefix=cloud-sync', { headers: { authorization: `Bearer ${paired.json.token}` } });
  assert.equal(viaLinkDenied.status, 403, 'Link Bearer 也只能访问 roam 档');
});

test('同步引擎：先拉后推；两端合并；历史数据首推盖为当前时间；二次同步走增量游标且无变更不推', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const cloudT = Date.now() - 60_000;
  fake.seedRow('memory', 'item.fromCloud', { id: 'fromCloud', kind: 'fact', text: '云端已有', updatedAt: cloudT }, cloudT);
  fake.seedRow('pocket-ledger', 'cloud-only', { v: 1 }, cloudT);

  const lite = await startLite(t);
  lite.kv.set('long-memory', 'item.local1', memoryItem('local1', '本地一', 'fact'));
  lite.kv.set('pocket-ledger', 'local-only', { v: 2 });
  lite.kv.set('pocket-ledger', 'hist', { v: 3 });
  zeroRowTs(lite, 'pocket-ledger.hist'); // 迁移前写入的历史数据：行时间戳 = 0

  const c = await loginLite(lite);
  await c.send('/api/cloud-sync/config', { method: 'POST', body: { kvPrefixes: ['pocket-ledger'] } });
  await connect(c, fake);
  const r = await sync(c);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.pulled, 2, `拉到 2 条云端记录，实际 ${JSON.stringify(r)}`);
  assert.equal(r.pushed, 3, `推 3 条（记忆 1 + 账本 2），实际 ${JSON.stringify(r)}`);

  // 先拉后推：整体首个 REST 调用是拉取；每个前缀自己的第一条也是拉取
  const rest = fake.log.filter((l) => l.kind === 'pull' || l.kind === 'push');
  assert.equal(rest[0].kind, 'pull', '首个 REST 调用是拉取');
  for (const p of ['memory', 'pocket-ledger']) {
    assert.equal(rest.find((l) => l.prefix === p).kind, 'pull', `前缀 ${p}：先拉后推`);
  }
  assert.ok(rest.every((l) => l.authed && l.apikeyOk), 'REST 一律带 apikey + Bearer');
  // 首次拉取是全量（无 updated_at 过滤），其余参数与规格 §7 一致
  assert.doesNotMatch(rest[0].query, /updated_at=/);
  assert.match(rest[0].query, /prefix=eq\.memory/);
  assert.match(rest[0].query, /order=updated_at\.asc/);
  assert.match(rest[0].query, /limit=1000/);
  assert.match(rest[0].query, /select=prefix%2Ckey%2Cvalue%2Cupdated_at%2Cdeleted_at/);
  assert.equal(rest.find((l) => l.kind === 'push').path, '/rest/v1/rpc/polaris_kv_push');

  // 云端的下来了
  assert.equal(lite.kv.get('long-memory', 'item.fromCloud').text, '云端已有');
  assert.deepEqual(lite.kv.get('pocket-ledger', 'cloud-only'), { v: 1 });
  // 本地的上去了（kind 归一化为云表形态；origin_device = 本机 deviceId）
  const cloudMemory = fake.rowsOf('memory');
  assert.equal(cloudMemory.get('item.local1').value.kind, 'fact');
  assert.equal(cloudMemory.get('item.local1').origin_device, lite.kv.get('cloud-sync', 'account').deviceId);
  assert.ok(fake.rowsOf('pocket-ledger').has('local-only'));
  // 历史数据首推：盖为当前时间，本地行同步回写
  const hist = fake.rowsOf('pocket-ledger').get('hist');
  const nowMs = Date.now();
  assert.ok(hist.updated_at > nowMs - 60_000 && hist.updated_at <= nowMs + 2000, `历史数据时间戳被盖为当前时间，实际 ${hist.updated_at}`);
  assert.equal(lite.kv.changes('pocket-ledger', 0).find((x) => x.key === 'hist').updatedAt, hist.updated_at);
  // 快照与游标落 kv（设备档 namespace）
  assert.equal(typeof lite.kv.get('cloud-sync', 'cursor.memory'), 'string');
  assert.ok(lite.kv.get('cloud-sync', 'snapshot.memory')['item.local1'].u > 0);
  assert.equal(lite.kv.get('cloud-sync', 'state').lastError, '');
  const st = await c.send('/api/cloud-sync/status');
  assert.equal(st.json.state, 'signed-in');
  assert.equal(st.json.scopes.memory.count, 2, '本地条目数（含云端拉回的）');
  assert.equal(st.json.scopes.kvPrefixes[0].prefix, 'pocket-ledger');
  assert.ok(st.json.namespaces.includes('pocket-ledger') && !st.json.namespaces.includes('cloud-sync') && !st.json.namespaces.includes('long-memory'), '命名空间候选剔除禁止项');

  // 二次同步：拉取带 updated_at=gt.<游标>；没有变更不再推
  const mark = fake.log.length;
  const r2 = await sync(c);
  assert.equal(r2.pushed, 0, `无变更不推，实际 ${JSON.stringify(r2)}`);
  const pulls2 = fake.log.slice(mark).filter((l) => l.kind === 'pull');
  for (const p of ['memory', 'pocket-ledger']) {
    const q = pulls2.find((l) => l.prefix === p).query;
    assert.match(q, /updated_at=gt\./, `前缀 ${p} 走增量游标`);
  }
  // 云端有新变更 → 增量拉回
  fake.seedRow('pocket-ledger', 'later', { v: 9 }, Date.now() + 5000);
  const r3 = await sync(c);
  assert.equal(lite.kv.get('pocket-ledger', 'later').v, 9);
  assert.equal(r3.pulled, 1);
});

test('墓碑传播到对端：A 删除 → 云端墓碑 → B 本地删除且不会再推回去；离线并发按时间戳裁决', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const A = await startLite(t);
  const B = await startLite(t);
  const ca = await loginLite(A);
  await connect(ca, fake);
  const cb = await loginLite(B);
  await connect(cb, fake);

  A.kv.set('long-memory', 'item.t1', memoryItem('t1', '要被删的记忆', 'fact'));
  await sync(ca);
  await sync(cb);
  assert.equal(B.kv.get('long-memory', 'item.t1').text, '要被删的记忆', 'A 的新条目到 B');

  // A 删除（long-memory 的 forget / 面板删除都走 kv.del → KV v2 留墓碑）
  A.kv.del('long-memory', 'item.t1');
  const r = await sync(ca);
  assert.equal(r.pushed, 1, `A 推一条墓碑，实际 ${JSON.stringify(r)}`);
  const cloudRow = fake.rowsOf('memory').get('item.t1');
  assert.ok(cloudRow.deleted_at, '云端是墓碑');
  assert.equal(cloudRow.value, null);

  await sync(cb);
  assert.equal(B.kv.get('long-memory', 'item.t1'), null, 'B 本地已删');
  const tomb = B.kv.changes('long-memory', 0).find((x) => x.key === 'item.t1');
  assert.equal(tomb.deletedAt, tomb.updatedAt, 'B 留有墓碑');
  const r2 = await sync(cb);
  assert.equal(r2.pushed, 0, 'B 不会把墓碑再推回去');
  assert.ok(fake.rowsOf('memory').get('item.t1').deleted_at, '云端仍是墓碑');

  // 离线并发：A 删除先上云；B 在那之后才改这条（时间戳更新）→ B 的版本赢，删除被撤销
  A.kv.set('long-memory', 'item.t2', memoryItem('t2', '并发条目', 'fact'));
  await sync(ca);
  await sync(cb);
  A.kv.del('long-memory', 'item.t2');
  await sync(ca);
  assert.ok(fake.rowsOf('memory').get('item.t2').deleted_at, 'A 的删除先到云端');
  B.kv.set('long-memory', 'item.t2', memoryItem('t2', 'B 改过', 'fact'));
  const r3 = await sync(cb);
  assert.equal(B.kv.get('long-memory', 'item.t2').text, 'B 改过', 'B 的版本更新，不被远端墓碑盖掉');
  assert.equal(r3.pushed, 1, 'B 把自己的新版本推上去');
  await sync(ca);
  assert.equal(A.kv.get('long-memory', 'item.t2').text, 'B 改过', 'A 最终收到 B 的版本');
  assert.equal(fake.rowsOf('memory').get('item.t2').deleted_at, null, '云端墓碑被更新的版本覆盖');
});

test('secret 红线：本地 secret 永不上推；改成 secret 后以墓碑撤回云端旧副本；远端 secret 一律丢弃', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const lite = await startLite(t);
  const c = await loginLite(lite);
  lite.kv.set('long-memory', 'item.k1', memoryItem('k1', 'PLAIN普通条目', 'fact'));
  lite.kv.set('long-memory', 'item.k2', memoryItem('k2', 'SECRET本地二', 'secret'));
  await connect(c, fake);
  await sync(c);
  const cloud = fake.rowsOf('memory');
  assert.equal(cloud.get('item.k1').value.text, 'PLAIN普通条目');
  assert.equal(cloud.has('item.k2'), false, 'secret 不出端');
  assert.equal(JSON.stringify([...fake.rows.values()]).includes('SECRET本地二'), false, '云端任何地方都没有 secret 内容');

  // 曾同步过的条目在本地被改成 secret：云端旧副本以墓碑撤回
  const k1 = lite.kv.get('long-memory', 'item.k1');
  lite.kv.set('long-memory', 'item.k1', { ...k1, kind: 'secret', text: 'SECRET改密后的内容', updatedAt: Date.now() });
  const r = await sync(c);
  const row = fake.rowsOf('memory').get('item.k1');
  assert.ok(row.deleted_at, '云端旧副本被墓碑撤回');
  assert.equal(row.value, null);
  assert.equal(JSON.stringify(r).includes('SECRET'), false, '同步结果里不含 secret 内容');
  assert.equal(fake.secretPushAttempts(), 0, '引擎从未尝试推送 secret（云端 CHECK 约束零触发）');

  // 远端 secret（别的端违规写入）：拉取时丢弃，不落本地
  const t0 = Date.now() + 10_000;
  fake.seedRow('memory', 'item.evil', { id: 'evil', kind: 'secret', text: 'SECRET远端', updatedAt: t0 }, t0);
  fake.seedRow('memory', 'item.soft', { id: 'soft', kind: 'rule', text: 'SOFT软删条目', updatedAt: t0 + 1, deletedAt: t0 + 1 }, t0 + 1);
  await sync(c);
  assert.equal(lite.kv.get('long-memory', 'item.evil'), null, '远端 secret 被丢弃');
  assert.equal(lite.kv.get('long-memory', 'item.soft'), null, '带 deletedAt 的软删条目按删除处理，不会被当成活条目');
  assert.equal(lite.kv.get('long-memory', 'item.k1').kind, 'secret', '本地 secret 仍安好');
  const st = await c.send('/api/cloud-sync/status');
  assert.equal(st.json.scopes.memory.secrets, 2, '状态里如实报告只留本机的凭据条数');
});

test('long-memory ↔ memory 映射与 kind 往返；远端 profile 保留原 kind 并被当普通条目注入；archived 不注入', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const A = await startLite(t);
  const B = await startLite(t);
  const now = Date.now();
  A.kv.set('long-memory', 'item.c1', memoryItem('c1', '规则：汇报先给结论', 'config', { pinned: true, reason: '用户强调' }));
  A.kv.set('long-memory', 'item.e1', memoryItem('e1', '事件：周二上线', 'event', { expiresAt: now + 7 * 24 * 3600 * 1000 }));
  const ca = await loginLite(A);
  await connect(ca, fake);
  await sync(ca);

  // 云端：kind 归一化，本地字段保留
  const c1 = fake.rowsOf('memory').get('item.c1').value;
  assert.equal(c1.kind, 'rule', 'config → rule');
  assert.equal(c1.pinned, true);
  assert.equal(c1.reason, '用户强调');
  assert.equal(c1.scope, 'global');
  assert.equal(c1.status, 'active');
  const e1 = fake.rowsOf('memory').get('item.e1').value;
  assert.equal(e1.kind, 'episode', 'event → episode');
  assert.equal(e1.expiresAt, now + 7 * 24 * 3600 * 1000, 'expiresAt 作为本地字段随行');

  // B 拉回：kind 映射回 Lite
  const cb = await loginLite(B);
  await connect(cb, fake);
  await sync(cb);
  const bc1 = B.kv.get('long-memory', 'item.c1');
  assert.equal(bc1.kind, 'config', 'rule → config');
  assert.equal(bc1.pinned, true);
  const be1 = B.kv.get('long-memory', 'item.e1');
  assert.equal(be1.kind, 'event', 'episode → event');
  assert.equal(be1.expiresAt, now + 7 * 24 * 3600 * 1000);
  // 往返稳定：B 再推不会改云端内容（哈希一致，没有 ping-pong）
  const r = await sync(cb);
  assert.equal(r.pushed, 0, `往返后无变更不推，实际 ${JSON.stringify(r)}`);

  // 桌面端形态的条目：profile（Lite 不认识）、archived、无 expiresAt 的 episode
  const t0 = Date.now() + 20_000;
  fake.seedRow('memory', 'item.prof', { id: 'prof', kind: 'profile', text: 'PROFILE画像条目', scope: 'global', status: 'active', createdAt: now, updatedAt: t0 }, t0);
  fake.seedRow('memory', 'item.arch', { id: 'arch', kind: 'rule', text: 'ARCHIVED已归档', status: 'archived', createdAt: now, updatedAt: t0 + 1 }, t0 + 1);
  fake.seedRow('memory', 'item.ep2', { id: 'ep2', kind: 'episode', text: 'EPISODE无过期', status: 'active', createdAt: now, updatedAt: t0 + 2 }, t0 + 2);
  await sync(cb);
  assert.equal(B.kv.get('long-memory', 'item.prof').kind, 'profile', '未知 kind 原样保留');
  const arch = B.kv.get('long-memory', 'item.arch');
  assert.equal(arch.kind, 'config');
  assert.equal(arch.status, 'archived');
  const ep2 = B.kv.get('long-memory', 'item.ep2');
  assert.equal(ep2.kind, 'event');
  assert.equal(ep2.expiresAt, now + EPISODE_TTL_MS, 'episode→event 补 14 天过期（规格 §5：超 14 天不再注入）');

  // long-memory 注入：未知 kind 当普通条目注入、不报错；archived 不注入
  B.kv.set('long-memory', 'settings', { enabled: true });
  const service = B.host.registry.getService('long-memory');
  const text = service.get('');
  assert.match(text, /PROFILE画像条目/, 'profile 当普通条目注入');
  assert.match(text, /\[置顶\] 规则：汇报先给结论/, 'pinned 置顶注入');
  assert.doesNotMatch(text, /ARCHIVED已归档/, 'archived 不注入');
  assert.equal(service.settings().enabled, true);
});

test('令牌刷新：过期前 5 分钟用 refresh token 刷新并回写 session（轮换）；refresh 失效或令牌被拒则清会话并记错误', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const lite = await startLite(t);
  const c = await loginLite(lite);
  await connect(c, fake);
  await sync(c);
  const s0 = lite.kv.get('cloud-sync', 'session');

  // 把过期时间拨到 2 分钟后（进入 5 分钟刷新窗口）
  lite.kv.set('cloud-sync', 'session', { ...s0, expiresAt: Date.now() + 2 * 60_000 });
  const r = await sync(c);
  assert.equal(r.ok, true, JSON.stringify(r));
  const refreshCalls = fake.log.filter((l) => l.kind === 'auth' && l.grant === 'refresh_token');
  assert.equal(refreshCalls.length, 1, '恰好刷新一次');
  const s1 = lite.kv.get('cloud-sync', 'session');
  assert.notEqual(s1.accessToken, s0.accessToken);
  assert.notEqual(s1.refreshToken, s0.refreshToken, 'refresh token 轮换');
  assert.ok(s1.expiresAt > Date.now() + 30 * 60_000, '过期时间被续上');
  assert.equal(lite.kv.get('cloud-sync', 'account').userEmail, EMAIL);
  assert.equal(fake.refresh.has(s0.refreshToken), false, '旧 refresh token 已作废');

  // 复用已轮换掉的旧 refresh token：云端 400 → 引擎清会话、记错误，不抛
  lite.kv.set('cloud-sync', 'session', { ...s1, refreshToken: s0.refreshToken, expiresAt: Date.now() + 60_000 });
  const r2 = await sync(c);
  assert.equal(r2.ok, false);
  assert.match(r2.error, /重新登录/);
  assert.equal(lite.kv.get('cloud-sync', 'session'), null, '会话作废');
  const st = await c.send('/api/cloud-sync/status');
  assert.equal(st.json.loggedIn, false);
  assert.match(st.json.lastError, /重新登录/);
  assert.equal(st.json.state, 'configured', '账号配置保留，只需重新登录');

  // 访问令牌被云端拒绝（401）：同样清会话
  await connect(c, fake);
  await sync(c); // 先让「登录即同步」的后台周期跑完，再动手脚
  fake.access.delete(lite.kv.get('cloud-sync', 'session').accessToken);
  const r3 = await sync(c);
  assert.equal(r3.ok, false);
  assert.match(r3.error, /登录已失效/);
  assert.equal(lite.kv.get('cloud-sync', 'session'), null);
});

test('providers 漫游：默认关闭不推；includeKeys=false 脱敏且 proxy 不漫游；拉回按 id 合并、本机 Key 与默认位不被覆盖；收敛不 ping-pong', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const A = await startLite(t);
  const B = await startLite(t);
  A.store.save({ id: 'pa', name: '甲', baseURL: 'https://api.a.example/v1', apiKey: 'keyA-0001', models: [{ id: 'm1' }], activeModel: 'm1', enabled: true, proxy: 'http://127.0.0.1:7897' });
  B.store.save({ id: 'local', name: '本地', baseURL: 'https://local.example/v1', apiKey: 'keyLocal-0001', models: [{ id: 'x' }], activeModel: 'x' });
  const ca = await loginLite(A);
  await connect(ca, fake);
  const cb = await loginLite(B);
  await connect(cb, fake);

  // 默认关闭：不推
  await sync(ca);
  assert.equal(fake.rowsOf('polaris').size, 0, 'providers 默认关闭，云端无记录');

  // 开启但不含 Key：apiKey 置空；proxy（本机出口代理，设备档）不进 payload
  await ca.send('/api/cloud-sync/config', { method: 'POST', body: { providers: { enabled: true, includeKeys: false } } });
  await sync(ca);
  const rec = fake.rowsOf('polaris').get('providers');
  assert.ok(rec, '单记录 prefix=polaris key=providers');
  assert.deepEqual(rec.value.providers.map((p) => p.id), ['pa']);
  assert.equal(rec.value.providers[0].apiKey, '');
  assert.equal(rec.value.providers[0].proxy, undefined);
  assert.equal(JSON.stringify(rec.value).includes('keyA-0001'), false, '不含 Key');

  // B 拉回：按 id 新增（无 Key）；本机默认供应商不被改写；B 原有的供应商作为并集推回云端
  await cb.send('/api/cloud-sync/config', { method: 'POST', body: { providers: { enabled: true } } });
  await sync(cb);
  const pb = B.store.get('pa');
  assert.ok(pb, '新增供应商');
  assert.equal(pb.apiKey, '');
  assert.equal(pb.isDefault, false, '远端来的不做默认');
  assert.equal(B.store.get('local').isDefault, true, '本机默认位不变');
  assert.ok(existsSync(join(B.dataDir, 'providers.json')), '经 provider-store 正规入口写回');
  assert.equal(readFileSync(join(B.dataDir, 'providers.json'), 'utf8').includes('keyA-0001'), false);
  const union = fake.rowsOf('polaris').get('providers').value.providers.map((p) => p.id).sort();
  assert.deepEqual(union, ['local', 'pa'], '云端是两端的并集');

  // A 改名 + 改为含 Key：B 收到非密钥字段更新，并补上本机缺失的 Key
  A.store.save({ ...A.store.get('pa'), apiKey: '', name: '甲-改名' }); // apiKey 留空 = 保持原值
  await ca.send('/api/cloud-sync/config', { method: 'POST', body: { providers: { includeKeys: true } } });
  await sync(ca);
  assert.equal(fake.rowsOf('polaris').get('providers').value.providers.find((p) => p.id === 'pa').apiKey, 'keyA-0001');
  await sync(cb);
  assert.equal(B.store.get('pa').name, '甲-改名', '非密钥字段更新');
  assert.equal(B.store.get('pa').apiKey, 'keyA-0001', '本机原来没有 Key：补上');
  assert.equal(B.store.get('local').apiKey, 'keyLocal-0001', '本机已有 Key 不被覆盖');

  // B 换了自己的 Key：B 推上去；A 拉回时保留 A 自己的 Key 与 proxy
  B.store.save({ ...B.store.get('pa'), apiKey: 'keyB-0002', name: '甲-B改' });
  const rb2 = await sync(cb);
  assert.equal(rb2.pushed, 1, `B 推一条，实际 ${JSON.stringify(rb2)}`);
  await sync(ca);
  assert.equal(A.store.get('pa').name, '甲-B改');
  assert.equal(A.store.get('pa').apiKey, 'keyA-0001', 'A 本机已有 Key 不被覆盖');
  assert.equal(A.store.get('pa').proxy, 'http://127.0.0.1:7897', '本机 proxy 不被远端清掉');
  assert.ok(A.store.get('local'), 'A 也拿到 B 的供应商');

  // 稳定：双方再同步都不推（没有 ping-pong）
  const ra = await sync(ca);
  const rb3 = await sync(cb);
  assert.equal(ra.pushed, 0, `A 不再推，实际 ${JSON.stringify(ra)}`);
  assert.equal(rb3.pushed, 0, `B 不再推，实际 ${JSON.stringify(rb3)}`);
  assert.deepEqual(fake.rowsOf('polaris').get('providers').value.providers.find((p) => p.id === 'pa').apiKey, 'keyB-0002', '云端是最后写入者（B 的版本）；A 本机仍保留自己的 Key');
});

test('登出清会话与游标；断开连接清账号；本地数据不受影响', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const lite = await startLite(t);
  const c = await loginLite(lite);
  lite.kv.set('long-memory', 'item.keep', memoryItem('keep', '要留下的记忆', 'fact'));
  const cloudT = Date.now() - 1000;
  fake.seedRow('memory', 'item.remote', { id: 'remote', kind: 'fact', text: '云端来的', updatedAt: cloudT }, cloudT);
  await connect(c, fake);
  await sync(c);
  assert.ok(lite.kv.get('cloud-sync', 'cursor.memory'), '拉到过云端记录 → 游标已落库');

  const out = await c.send('/api/cloud-sync/sign-out', { method: 'POST', body: {} });
  assert.equal(out.status, 200, out.text);
  assert.equal(out.json.loggedIn, false);
  assert.equal(out.json.state, 'configured', '账号配置保留');
  assert.equal(lite.kv.get('cloud-sync', 'session'), null);
  assert.equal(lite.kv.get('cloud-sync', 'cursor.memory'), null, '游标作废（下次可能换账号）');
  assert.equal(lite.kv.get('long-memory', 'item.keep').text, '要留下的记忆', '本地数据不动');
  assert.ok(fake.log.some((l) => l.path === '/auth/v1/logout'), '登出时通知云端');
  assert.equal(fake.refresh.size, 0, '云端 refresh token 已吊销');

  const off = await c.send('/api/cloud-sync/account', { method: 'POST', body: { backend: 'none' } });
  assert.equal(off.status, 200, off.text);
  assert.equal(off.json.account.backend, 'none');
  const st = await c.send('/api/cloud-sync/status');
  assert.equal(st.json.state, 'unconfigured');
  assert.equal(st.json.connectionCode, '');
  assert.equal(lite.kv.get('long-memory', 'item.keep').text, '要留下的记忆');
});

test('测试连接：未配置 / 云表缺失 / 未登录云端 / 正常 四种探测结果', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const lite = await startLite(t);
  const c = await loginLite(lite);
  const notConfigured = await c.send('/api/cloud-sync/test', { method: 'POST', body: {} });
  assert.equal(notConfigured.status, 400);
  assert.equal(notConfigured.json.code, 'NOT_CONFIGURED');

  // 另起一个「没建表」的云端：/rest/v1/* 一律 42P01
  const noSchema = createServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: '42P01', message: 'relation "public.polaris_kv" does not exist' }));
  });
  await new Promise((r) => noSchema.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => noSchema.close(r)));
  const missing = await c.send('/api/cloud-sync/account', { method: 'POST', body: { url: `http://127.0.0.1:${noSchema.address().port}`, publishableKey: 'k' } });
  assert.equal(missing.status, 200, missing.text);
  const bad = await c.send('/api/cloud-sync/test', { method: 'POST', body: {} });
  assert.equal(bad.json.ok, false);
  assert.match(bad.json.message, /云表不存在/);

  const ok = await c.send('/api/cloud-sync/account', { method: 'POST', body: { url: fake.base, publishableKey: fake.PUBLISHABLE } });
  assert.equal(ok.status, 200, ok.text);
  // 未登录云端时假云端对 REST 回 401 → 文案提示先登录
  const anonProbe = await c.send('/api/cloud-sync/test', { method: 'POST', body: {} });
  assert.equal(anonProbe.json.ok, false);
  assert.match(anonProbe.json.message, /先登录/);
  await connect(c, fake);
  const good = await c.send('/api/cloud-sync/test', { method: 'POST', body: {} });
  assert.equal(good.json.ok, true, good.text);
  assert.equal(good.json.loggedIn, true);
});

/* ---------------- 控制器层 / 纯函数 ---------------- */

test('分页：满页时把末行时间戳上的并列组读完整再翻页（同毫秒并列行不漏）；例检 tick 只在有本地变更时触网', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const lite = await startLite(t);
  const c = await loginLite(lite);
  await c.send('/api/cloud-sync/config', { method: 'POST', body: { memory: { enabled: false }, kvPrefixes: ['bulk'] } });
  // 云端 1005 行，全部同一毫秒（最坏情况：整批并列。只按 updated_at=gt 翻页会把边界后的 5 行永久漏掉）
  const t0 = Date.now() - 3600_000;
  for (let i = 0; i < 1005; i += 1) fake.seedRow('bulk', `k${String(i).padStart(4, '0')}`, { i }, t0);
  await connect(c, fake);
  const r = await sync(c);
  assert.equal(r.pulled, 1005, `合计 1005 行，实际 ${r.pulled}`);
  assert.equal(r.applied, 1005);
  assert.equal(lite.kv.get('bulk', 'k0000').i, 0);
  assert.equal(lite.kv.get('bulk', 'k1004').i, 1004, '最后一页的行也到齐');
  const pulls = fake.log.filter((l) => l.kind === 'pull' && l.prefix === 'bulk').map((l) => decodeURIComponent(l.query));
  // 首页（全量）→ 并列组第 1 页 → 并列组按 key 续页 → 空页收尾
  assert.equal(pulls.length, 4, `请求数，实际 ${pulls.join(' | ')}`);
  assert.doesNotMatch(pulls[0], /updated_at=/);
  assert.match(pulls[0], /order=updated_at\.asc&/, '主查询与规格一致');
  assert.match(pulls[1], /updated_at=eq\./, '满页后先把末行时间戳上的并列组读完整');
  assert.match(pulls[1], /order=key\.asc/);
  assert.match(pulls[2], /updated_at=eq\..*&key=gt\."k0999"/, '并列组内部按 key 翻页（key 加双引号）');
  assert.match(pulls[3], /updated_at=gt\./, '并列组读完后才越过该时间戳');
  assert.equal(typeof lite.kv.get('cloud-sync', 'cursor.bulk'), 'string', '游标落库');

  // 例检：没有本地变更、拉取未到点 → 不触网
  const mark = fake.log.length;
  await lite.cs.tick();
  assert.equal(fake.log.length, mark, '无变更的例检不触网');
  // 本地新增 → 例检发现待推变更 → 跑一轮同步
  lite.kv.set('bulk', 'local-new', { v: 1 });
  await lite.cs.tick();
  const after = fake.log.length;
  assert.ok(after > mark, '有本地变更的例检会同步');
  assert.equal(fake.rowsOf('bulk').get('local-new').value.v, 1);
  // 稳定后例检再次静默
  const mark2 = fake.log.length;
  await lite.cs.tick();
  assert.equal(fake.log.length, mark2, '同步完的例检不再触网');
});

test('init-schema：PAT 只用于一次请求、不落盘不回显；连接码纯函数往返与非法输入', async () => {
  const store = new Map();
  const kv = {
    get: (ns, key) => (store.has(`${ns}.${key}`) ? store.get(`${ns}.${key}`) : null),
    set: (ns, key, v) => { store.set(`${ns}.${key}`, v); },
    del: (ns, key) => { store.delete(`${ns}.${key}`); },
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(calls.length === 1 ? [] : { message: 'Invalid personal access token' }), { status: calls.length === 1 ? 201 : 401 });
  };
  const cs = createCloudSync({ kv, fetchImpl, timers: false });

  const ok = await cs.initSchema(`sbp_${'x'.repeat(30)}`, 'abcd1234');
  assert.equal(ok.ok, true);
  assert.equal(calls[0].url, 'https://api.supabase.com/v1/projects/abcd1234/database/query');
  assert.equal(calls[0].init.headers.Authorization.startsWith('Bearer sbp_'), true);
  const sql = JSON.parse(calls[0].init.body).query;
  assert.match(sql, /create table if not exists public\.polaris_kv/);
  assert.match(sql, /polaris_kv_no_secret/);
  assert.match(sql, /create policy polaris_kv_select/);
  assert.match(sql, /create or replace function public\.polaris_kv_push/);
  assert.equal(JSON.stringify([...store.values()]).includes('sbp_'), false, 'PAT 不落盘');

  await assert.rejects(cs.initSchema(`sbp_${'y'.repeat(30)}`, 'abcd1234'), (e) => e.status === 400 && /PAT 无效/.test(e.message) && !e.message.includes('sbp_'), '401 → 中文文案且不回显 PAT');
  await assert.rejects(cs.initSchema('short', 'abcd1234'), /PAT/);
  await assert.rejects(cs.initSchema(`sbp_${'z'.repeat(30)}`, '../evil'), /项目 ref/);
  assert.equal(calls.length, 2, '非法输入不发请求');

  // 连接码纯函数
  const code = buildConnectionCode({ url: 'http://127.0.0.1:54321', publishableKey: 'pk_test_abcdefghijkl', sync: { memory: { enabled: true }, kvPrefixes: ['a_b'] } });
  assert.deepEqual(parseConnectionCode(code), { url: 'http://127.0.0.1:54321', publishableKey: 'pk_test_abcdefghijkl', sync: { memory: { enabled: true }, kvPrefixes: ['a_b'] } });
  assert.deepEqual(parseConnectionCode('polaris-sync://v1?u=https://x.supabase.co&k=pk_1'), { url: 'https://x.supabase.co', publishableKey: 'pk_1', sync: null });
  assert.throws(() => parseConnectionCode('polaris-sync://v2?u=x'), /不支持的连接码版本/);
  assert.throws(() => parseConnectionCode('polaris-sync://v1?k=pk'), (e) => e.code === 'INVALID_CONNECTION_CODE', '缺 u= 不完整');
  assert.throws(() => parseConnectionCode(''), /不能为空/);
});
