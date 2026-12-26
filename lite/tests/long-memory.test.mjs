/**
 * long-memory v2.1 服务端测试（plans/long-memory-v2-plan.md）。
 *
 * 两层：①单元层——createServerPart + 假 kv/假引擎，直测注入四层拼装、save 去重、
 * pinned/kind 语义、编译层、反思层；②集成层——独立 prod-server 实例走真实装配链
 * （kv-store service + server-registry 登记 + cookie 门禁），回归 2026-11-29 分析
 * 实锤的三件事：升序截断丢新记忆、clear 连 settings 一起抹、v2 发版纪律种子。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerPart } from '../plugins/long-memory/server.mjs';
import { createProdServer } from '../server/prod-server.mjs';

/* ---------------- 假件 ---------------- */

/** 与 kv-store access 同语义的内存 kv（keys 不吃前缀参数 / keysWithPrefix 去掉 ns. 前缀） */
function fakeKv() {
  const m = new Map();
  const ns = 'long-memory';
  return {
    get: (n, key) => m.get(`${n}.${key}`),
    set: (n, key, val) => { m.set(`${n}.${key}`, val); },
    del: (n, key) => { m.delete(`${n}.${key}`); },
    keys: (n) => {
      const p = `${n}.`;
      return [...m.keys()].filter((k) => k.startsWith(p)).map((k) => k.slice(p.length));
    },
    keysWithPrefix: (n, prefix) => {
      const p = `${n}.${prefix}`;
      return [...m.keys()].filter((k) => k.startsWith(p)).map((k) => k.slice(n.length + 1));
    },
    _debug: () => m,
  };
}

function fakeRegistry({ kv, engine } = {}) {
  const services = new Map();
  if (kv) services.set('kv-store', kv); // toolInvoke 经 getService('kv-store') 取存储
  const tools = new Map();
  const registry = {
    registerService: (id, impl) => services.set(id, impl),
    getService: (id) => services.get(id) ?? null,
    registerTool: (t) => tools.set(t.name, t),
    getTool: (name) => tools.get(name) ?? null,
    registerEngine() {},
    getEngine: () => engine ?? null,
  };
  return { registry, services, tools };
}

/** 装配一套记忆插件实例（默认启用；返回 service / memory 工具） */
function setup({ engine, enabled = true } = {}) {
  const kv = fakeKv();
  const { registry, services, tools } = fakeRegistry({ kv, engine });
  const api = createServerPart({ registry, getSession: () => ({ user: 'tester' }) });
  // 中间件不在此测（集成层覆盖）；为可等待，直接持有
  void api;
  const service = services.get('long-memory');
  const memory = tools.get('memory');
  if (enabled) kv.set('long-memory', 'settings', { enabled: true });
  return { kv, service, memory };
}

async function invoke(memory, args) {
  const r = await memory.invoke({ args });
  assert.equal(r.ok, true, `memory.invoke 应成功：${r.stderr}`);
  return JSON.parse(r.stdout);
}

/** 确定性伪随机字母数字串（基数字大，bigram 相似度天然低，不会触发去重误合并） */
function pad(i) {
  let seed = 0x9e3779b9 ^ (i * 2654435761);
  let out = '';
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let n = 0; n < 300; n++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    out += alphabet[seed % alphabet.length];
  }
  return out;
}

/* ---------------- 单元层 ---------------- */

test('种子：首次消费写入 v1+v2，注入含 v2 发版纪律且带置顶标记', () => {
  const { kv, service } = setup({ enabled: false });
  assert.equal(service.get(), null, '未启用时返回 null');
  // 启用后首次消费应种下 v1(4)+v2(1)
  kv.set('long-memory', 'settings', { enabled: true });
  const text = service.get('');
  assert.ok(text, '启用后应有注入段');
  const items = [...kv._debug().keys()].filter((k) => k.startsWith('long-memory.item.'));
  assert.ok(items.length >= 5, `应种下 ≥5 条种子，实际 ${items.length}`);
  assert.ok(kv.get('long-memory', 'seed.env-discipline-v1'), 'v1 标记');
  assert.ok(kv.get('long-memory', 'seed.env-discipline-v2'), 'v2 标记');
  assert.match(text, /发版纪律（2026-11-29 用户定稿）/, '注入含 v2 发版纪律');
  assert.match(text, /\[置顶\].*发版纪律/, 'v2 种子带置顶标记');
  // 幂等：再次消费不重复种
  service.get('');
  const items2 = [...kv._debug().keys()].filter((k) => k.startsWith('long-memory.item.'));
  assert.equal(items2.length, items.length, '种子幂等');
});

test('save 去重：相似说法并入旧条目（deduped），条目总数不增', async () => {
  const { kv, memory } = setup();
  // 注：save 会触发编译攒批检查→ensureSeeded，因此库里另有种子条目，total 断言用相对值
  await invoke(memory, { action: 'save', text: '小陈大小周轮换规律：双周休、单周周六上班', kind: 'fact', reason: 'r' });
  const baseCount = (await invoke(memory, { action: 'recall', q: '大小周' })).count;
  assert.equal(baseCount, 1, '首条已落库');
  const first = await invoke(memory, { action: 'save', text: '小陈的大小周轮换规律（已确认）：双周休息、单周周六上班', kind: 'fact', reason: 'r2' });
  assert.equal(first.deduped, true, '第二次相似 save 应去重');
  const recall = await invoke(memory, { action: 'recall', q: '大小周' });
  assert.equal(recall.count, 1, 'recall 只有一条');
  // 不相似的新条目正常新增
  const other = await invoke(memory, { action: 'save', text: `${pad(1)} 完全不同的内容编号XYZ`, kind: 'fact', reason: 'r' });
  assert.ok(!other.deduped, '不相似应正常新增');
});

test('注入四层：pinned 永不截断 / 倒序 / 预算内截老留新 / secret 与过期 event 不注入', async () => {
  const { kv, memory, service } = setup();
  kv.set('long-memory', 'settings', { enabled: true, injectLimit: 2000 });
  // 置顶（最老的一条，验证「老但置顶仍注入」）
  await invoke(memory, { action: 'save', text: 'PINNED标记：原型必须适配手机端，长期有效', kind: 'config', pinned: true, reason: '用户强调' });
  // 12 条 300+ 字符的非置顶（总 3600 字符 > 2000 预算）
  for (let i = 0; i < 12; i++) {
    await invoke(memory, { action: 'save', text: `MARKER${i} 记事条目内容${i}号 ${pad(i + 10)}`, kind: 'fact', reason: 'r' });
  }
  // secret 与过期 event
  await invoke(memory, { action: 'save', text: 'SECRET标记：agnes API key sk-xxxx', kind: 'secret', reason: '凭据' });
  const now = Date.now();
  kv.set('long-memory', 'item.expired', { id: 'expired', text: 'EXPIRED标记：一次性事件已结束', kind: 'event', reason: '', createdAt: now - 8 * 24 * 3600e3, updatedAt: now - 8 * 24 * 3600e3, expiresAt: now - 3600e3 });
  const live = await invoke(memory, { action: 'recall' });
  // 15 = 置顶1 + 条目12 + secret1 + 过期event1（save 路径会先种下 5 条种子——编译攒批检查里的 ensureSeeded）
  assert.ok(live.count >= 15, `recall 全量可见（含 secret/过期 event），实际 ${live.count}`);

  const text = service.get('');
  assert.ok(text, '应有注入段');
  assert.match(text, /\[置顶\] PINNED标记/, '置顶条目注入且带标记');
  assert.match(text, /MARKER11/, '最新条目应注入（倒序）');
  assert.doesNotMatch(text, /MARKER0 /, '最老的非置顶条目应被预算截掉（倒序截老留新）');
  assert.doesNotMatch(text, /SECRET标记/, 'secret 不注入');
  assert.doesNotMatch(text, /EXPIRED标记/, '过期 event 不注入');
  assert.match(text, /条目较多已截断/, '截断提示');
  assert.equal(service.settings().secrets, 1, '体检含 secret 计数');
});

test('编译层：攒批触发后台汇编，注入切换为 总览+保鲜层，auto-recall 命中旧条目', async () => {
  const doc = '【行为规则与要求】保持简短回复。';
  let completeCalls = 0;
  const engine = {
    resolveModel: () => ({ provider: { id: 'p' }, activeModel: 'glm-5.3' }),
    complete: async () => { completeCalls += 1; return { text: doc }; },
  };
  const { kv, memory, service } = setup({ engine });
  // 先关 summaryOn 存满 6 条（避免存到第 5 条时提前触发编译、把后存条目留在保鲜层），
  // 再开启并经 get() 触发全量编译——全部条目入总览、basedOn 覆盖全部
  kv.set('long-memory', 'settings', { enabled: true, summaryOn: false });
  for (let i = 0; i < 5; i++) {
    await invoke(memory, { action: 'save', text: `条目甲乙丙${i}：${pad(i + 3)}`, kind: 'fact', reason: 'r' });
  }
  const fundId = (await invoke(memory, { action: 'save', text: '小陈的基金定投计划：沪深300每两周五百元', kind: 'fact', reason: 'r' })).id;
  kv.set('long-memory', 'settings', { enabled: true, summaryOn: true });
  // 首次 get() 触发后台编译（fire-and-forget），轮询等落库
  service.get('');
  for (let i = 0; i < 40 && !kv.get('long-memory', 'summary'); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const summary = kv.get('long-memory', 'summary');
  assert.ok(summary, '编译应落库');
  assert.equal(completeCalls, 1, '编译恰好一次');
  assert.equal(summary.chars, doc.length, '文档字符数记录');

  const text = service.get('帮我看看基金行情');
  assert.match(text, /记忆总览（AI 汇编，覆盖截至/, '注入含总览层');
  assert.match(text, /保持简短回复/, '总览正文注入');
  assert.doesNotMatch(text, /汇编后新增/, 'basedOn 覆盖全部后保鲜层为空');
  assert.match(text, /与当前消息可能相关[\s\S]{0,200}基金定投计划/, '旧条目经 auto-recall 按本轮关键词命中');
  const sm = service.settings();
  assert.ok(sm.summary && sm.summary.chars > 0, '体检含总览信息');
  void fundId;
});

test('编译回落：引擎不可用时注入退化为全量倒序，不报错', async () => {
  const { memory, service } = setup({ engine: null });
  for (let i = 0; i < 6; i++) {
    await invoke(memory, { action: 'save', text: `无引擎条目${i}：${pad(i + 30)}`, kind: 'fact', reason: 'r' });
  }
  const text = service.get('');
  assert.match(text, /记忆条目（新→旧）/, '无总览时走全量倒序层');
  assert.doesNotMatch(text, /记忆总览/, '无总览段');
  assert.match(text, /无引擎条目5/, '最新条目在前');
});

test('反思：JSON 抽取落库并置顶；冷却期内跳过；垃圾输出不崩', async () => {
  let reply = '[{"action":"save","text":"小陈要求汇报先给结论","pinned":true,"kind":"config","reason":"反思"}]';
  const engine = {
    resolveModel: () => ({ provider: { id: 'p' }, activeModel: 'glm-5.3' }),
    complete: async () => ({ text: reply }),
  };
  const { kv, service } = setup({ engine });
  const r1 = await service.reflect({ userText: '以后汇报都要先给结论再讲过程，记住', assistantText: '好的哥，以后先给结论。' });
  assert.equal(r1.applied, 1, '反思落库一条');
  const items = [...kv._debug().entries()].filter(([k]) => k.startsWith('long-memory.item.'));
  const saved = items.find(([, v]) => v.text.includes('先给结论'));
  assert.ok(saved, '条目存在');
  assert.equal(saved[1].pinned, true, '反思置顶生效');
  const r2 = await service.reflect({ userText: '再来一轮新的对话内容测试冷却', assistantText: '收到。' });
  assert.equal(r2.skipped, 'cooldown', '冷却期内跳过');
  // 垃圾输出：不崩、applied 0
  reply = '模型胡言乱语没有JSON';
  const r3 = await service.reflect({ userText: '对话内容足够长触发反思入口判断逻辑', assistantText: '好。' });
  assert.ok(r3.applied === 0 || r3.skipped === 'cooldown', '垃圾输出安全返回');
});

test('update/forget：改字/改 kind/置顶切换；forget 后编译强制触发不炸', async () => {
  const { memory } = setup();
  const { id } = await invoke(memory, { action: 'save', text: '初始条目内容ABCDEFG', kind: 'fact', reason: 'r' });
  const u = await invoke(memory, { action: 'update', id, text: '更新后的条目内容XYZ', pinned: true, kind: 'config' });
  assert.equal(u.updated, id);
  const recall = await invoke(memory, { action: 'recall', q: '更新后' });
  assert.equal(recall.items[0].pinned, true);
  assert.equal(recall.items[0].kind, 'config');
  const f = await invoke(memory, { action: 'forget', id });
  assert.equal(f.deleted, id);
  const gone = await invoke(memory, { action: 'recall', q: '更新后' });
  assert.equal(gone.count, 0);
});

/* ---------------- 集成层（真实装配链） ---------------- */

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'plite-long-memory-'));
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>shell</title>');
  return { root, dist, dataDir: join(root, 'data') };
}

async function startHost(t, { dist, dataDir }) {
  const server = await createProdServer({ dist, dataDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // 收尾：close 回调式 + 留一拍给 sqlite/WAL 句柄收干净——Windows 下 --test-force-exit
  // 撞未闭合 uv 句柄会整进程 abort（UV_HANDLE_CLOSING 断言，实测两例）
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await new Promise((r) => setTimeout(r, 150));
  });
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
    return { send };
  };
  return { client };
}

test('HTTP：cookie 门禁 / 设置读写 / 条目增改 / clear 不再抹 settings（回归）', async (t) => {
  const env = tempRoot();
  const { client } = await startHost(t, env);
  t.after(() => { try { rmSync(env.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows 句柄竞态 */ } });

  const anon = client();
  assert.equal((await anon.send('/api/long-memory/settings')).status, 401, '未登录 401');

  const c = client();
  assert.equal((await c.send('/api/auth/login', { method: 'POST', body: { username: 'tester', password: 'test12345' } })).status, 200);

  // 首次 GET settings 触发种子：v1(4)+v2(1)=5
  const s1 = await c.send('/api/long-memory/settings');
  assert.equal(s1.status, 200);
  assert.equal(s1.json.enabled, false, '默认关闭');
  assert.equal(s1.json.count, 5, `种子 5 条，实际 ${s1.json.count}`);
  assert.equal(s1.json.injectLimit, 12000, '默认上限 12000');

  // 开启 + 上限自定义
  const s2 = await c.send('/api/long-memory/settings', { method: 'POST', body: { enabled: true, injectLimit: 9000, summaryOn: true } });
  assert.equal(s2.json.enabled, true);
  assert.equal(s2.json.injectLimit, 9000);

  // 手动新增（带置顶）
  const add = await c.send('/api/long-memory/items', { method: 'POST', body: { text: 'HTTP测试条目：必须适配手机端', kind: 'config', pinned: true, reason: '面板添加' } });
  assert.equal(add.status, 200);
  const id = add.json.id;

  // 注入体检
  const pv = await c.send('/api/long-memory/preview?q=适配手机');
  assert.equal(pv.status, 200);
  assert.match(pv.json.injected, /HTTP测试条目/, '注入含手动条目');
  assert.match(pv.json.injected, /\[置顶\]/, '置顶标记');
  assert.match(pv.json.injected, /发版纪律（2026-11-29 用户定稿）/, 'v2 种子在注入段');

  // update 摘除置顶
  await c.send('/api/long-memory/update', { method: 'POST', body: { id, pinned: false } });
  const pv2 = await c.send('/api/long-memory/preview');
  assert.doesNotMatch(pv2.json.injected, /\[置顶\] HTTP测试条目/, '取消置顶后不带标记');

  // clear：只清条目，settings 保留（回归 2026-11-29 发现的 keys 前缀误用）
  const clear = await c.send('/api/long-memory/clear', { method: 'POST', body: {} });
  assert.equal(clear.json.ok, true);
  assert.ok(clear.json.cleared >= 6, `清空条目数 ≥6（种子5+手动1），实际 ${clear.json.cleared}`);
  const s3 = await c.send('/api/long-memory/settings');
  assert.equal(s3.json.enabled, true, 'clear 后 settings.enabled 不丢（回归修复点）');
  assert.equal(s3.json.count, 0, '条目清零');
});

/* ---------------- 记忆作用域（2026-11-30 桌宠独享）---------------- */
test('scope 隔离：独享库与主库互不串、隔离模式不注入', async () => {
  const { kv, service, memory } = setup();
  // 主库写一条专属条目
  await invoke(memory, { action: 'save', text: '主库专属记忆：ONLYMAIN-七三七二', kind: 'fact' });

  const mainInject = service.get('ONLYMAIN-七三七二', '');
  assert.match(mainInject || '', /ONLYMAIN-七三七二/, '全局 scope 读到主库条目');

  // 独享库：默认开启但为空 → 读不到主库条目
  const petInject = service.get('ONLYMAIN-七三七二', 'pet.jianxia');
  assert.equal(petInject, null, '独享 scope 读不到主库条目（分库隔离）');

  // 隔离模式：任何 scope 都不注入
  assert.equal(service.get('ONLYMAIN-七三七二', '__off__'), null, '隔离 scope 不注入');

  // 两个独享库彼此隔离：向 pet.jianxia 写，pet.jianwan 读不到（经 reflect 走 service）
  // 用假引擎反射一条到独享库
  const engine = { complete: async () => ({ text: '[{"action":"save","text":"ONLYXIA-专属见夏记忆","kind":"fact"}]' }) };
  const { registry, services } = fakeRegistry({ kv, engine });
  // 复用已装 service 不现实：另装一套共享同一 kv，带引擎
  createServerPart({ registry, getSession: () => ({ user: 'tester' }) });
  const svc2 = services.get('long-memory');
  await svc2.reflect({ userText: '这是见夏的独享测试对话内容足够长', assistantText: '好的哥，这是见夏的专属回复内容' }, 'pet.jianxia');
  // reflect 有冷却/异步，这里主要验证：主库未出现见夏专属条目
  const mainAfter = service.get('ONLYXIA', '') || '';
  assert.doesNotMatch(mainAfter, /ONLYXIA/, '独享反思不污染主库');
});

/* ---------------- 跨端增量同步 /api/sync/memory 与 KV v2 墓碑（云同步规格 §6）---------------- */

/** 直接驱动中间件（单元层不装配 HTTP 服务） */
async function callSync(api, method, url, body) {
  let status = 0;
  let json = null;
  const req = {
    url, method, headers: {},
    on(evt, cb) { if (evt === 'data') cb(JSON.stringify(body ?? {})); if (evt === 'end') cb(); return this; },
  };
  const res = { writeHead(code) { status = code; }, end(b) { json = JSON.parse(b); } };
  await api(req, res, () => {});
  return { status, json };
}

test('sync/memory 合并（无 KV v2 的 kv）：对端墓碑不落成活条目；本地未变条目不被重写', async () => {
  const kv = fakeKv();
  const { registry, services } = fakeRegistry({ kv });
  const api = createServerPart({ registry, getSession: () => ({ user: 'tester' }) });
  const service = services.get('long-memory');
  kv.set('long-memory', 'settings', { enabled: true });
  const now = Date.now();
  kv.set('long-memory', 'item.pin1', { id: 'pin1', text: 'PIN保留：本地置顶条目', kind: 'config', pinned: true, reason: '用户强调', createdAt: now, updatedAt: now });
  kv.set('long-memory', 'item.old1', { id: 'old1', text: 'OLD标记：对端要删的旧条目', kind: 'fact', createdAt: now, updatedAt: now });
  kv.set('long-memory', 'item.stay1', { id: 'stay1', text: 'STAY标记：本地比墓碑新', kind: 'fact', createdAt: now, updatedAt: now + 9000 });

  const res = await callSync(api, 'POST', '/api/sync/memory', { items: [
    { id: 'remote1', kind: 'fact', text: 'REMOTE新增条目', updatedAt: now + 1000, createdAt: now + 1000 },
    { id: 'old1', kind: 'fact', text: 'OLD标记：对端要删的旧条目', updatedAt: now + 2000, deletedAt: now + 2000 },
    { id: 'gone9', kind: 'fact', text: 'GONE标记：本地从未有过', updatedAt: now + 3000, deletedAt: now + 3000 },
    { id: 'stay1', kind: 'fact', text: 'x', updatedAt: now + 5000, deletedAt: now + 5000 },
    { id: 'pin1', kind: 'config', text: '改过文字的置顶条目', updatedAt: now + 4000 },
  ] });
  assert.equal(res.status, 200);
  const stored = (id) => kv.get('long-memory', `item.${id}`);
  assert.equal(stored('remote1').text, 'REMOTE新增条目', '对端新条目落库');
  assert.equal(stored('old1'), undefined, '对端墓碑删掉本地条目');
  assert.equal(stored('gone9'), undefined, '本地没有的墓碑不会落成活条目');
  assert.ok(stored('stay1'), '比墓碑新的本地条目保留');
  // 对端胜出的更新：文字以对端为准，本地独有字段（置顶）保留
  assert.equal(stored('pin1').text, '改过文字的置顶条目');
  assert.equal(stored('pin1').pinned, true, '协议不带 pinned，沿用本地置顶');
  const text = service.get('') ?? '';
  assert.doesNotMatch(text, /OLD标记|GONE标记/, '已删条目不再注入');
  assert.match(text, /\[置顶\] 改过文字的置顶条目/, '更新后的置顶条目仍带置顶标记注入');
});

test('注入容忍桌面端 kind 与状态：profile/preference 当普通条目注入；archived、pending 与软删条目不注入', () => {
  const { kv, service } = setup();
  const now = Date.now();
  const put = (id, extra) => kv.set('long-memory', `item.${id}`, { id, kind: 'fact', createdAt: now, updatedAt: now, ...extra });
  put('p1', { text: 'PROFILE标记：用户是后端工程师', kind: 'profile' });
  put('q1', { text: 'PREF标记：回答尽量简短', kind: 'preference' });
  put('a1', { text: 'ARCHIVED标记：已归档的旧事实', status: 'archived' });
  put('s1', { text: 'SUPERSEDED标记：被取代的事实', status: 'superseded' });
  put('d1', { text: 'DELETED标记：带 deletedAt 的软删条目', deletedAt: now });
  const text = service.get('') ?? '';
  assert.match(text, /PROFILE标记/, 'profile 当普通条目注入');
  assert.match(text, /PREF标记/, 'preference 当普通条目注入');
  assert.doesNotMatch(text, /ARCHIVED标记|SUPERSEDED标记|DELETED标记/, '非 active 与软删条目不注入');
});

test('HTTP sync/memory：本地删除经 KV 墓碑导出；对端墓碑即删且可继续传播；对端条目沿用自身时间戳', async (t) => {
  const env = tempRoot();
  const { client } = await startHost(t, env);
  t.after(() => { try { rmSync(env.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows 句柄竞态 */ } });

  assert.equal((await client().send('/api/sync/memory?since=0')).status, 401, '未登录 401');

  const c = client();
  assert.equal((await c.send('/api/auth/login', { method: 'POST', body: { username: 'tester', password: 'test12345' } })).status, 200);
  assert.equal((await c.send('/api/long-memory/settings', { method: 'POST', body: { enabled: true } })).status, 200);

  const addItem = async (text, extra = {}) => {
    const r = await c.send('/api/long-memory/items', { method: 'POST', body: { text, kind: 'fact', reason: '同步测试', ...extra } });
    assert.equal(r.status, 200);
    return r.json.id;
  };
  const tsOf = async (key) => (await c.send('/api/kv/changes?namespace=long-memory')).json.changes.find((x) => x.key === key);
  const items = async () => (await c.send('/api/long-memory/items')).json.items;

  const idLocal = await addItem('同步测试：将被本地删除');
  const idKeep = await addItem('同步测试：未被对端触碰的本地条目');
  const idEdit = await addItem('同步测试：将被对端改写', { pinned: true });
  const tsKeep = await tsOf(`item.${idKeep}`);

  // ---- 本地删除 → 导出墓碑（此前删除对同步对端完全不可见）----
  assert.equal((await c.send('/api/long-memory/delete', { method: 'POST', body: { id: idLocal } })).json.ok, true);
  const all = await c.send('/api/sync/memory?since=0');
  const tomb = all.json.items.find((it) => it.id === idLocal);
  assert.ok(tomb?.deletedAt > 0, `本地删除后导出墓碑，实际 ${JSON.stringify(tomb)}`);
  assert.ok(!all.json.items.some((it) => it.id === idLocal && !it.deletedAt), '已删条目不再作为活条目导出');
  const inc = await c.send(`/api/sync/memory?since=${tomb.deletedAt - 1}`);
  assert.ok(inc.json.items.some((it) => it.id === idLocal && it.deletedAt === tomb.deletedAt), 'since 增量带出更新的墓碑');
  assert.ok(!(await c.send(`/api/sync/memory?since=${tomb.deletedAt}`)).json.items.some((it) => it.id === idLocal), 'since=deletedAt 不重复导出');

  // ---- 对端墓碑：本地条目消失、不再注入、KV 墓碑沿用对端时间戳 ----
  const tsRemote = Date.now() + 1000;
  const post = await c.send('/api/sync/memory', { method: 'POST', body: { items: [
    { id: idKeep, kind: 'fact', text: '同步测试：未被对端触碰的本地条目', updatedAt: tsRemote, deletedAt: tsRemote },
    { id: 'never-seen', kind: 'fact', text: '同步测试：本地从未有过NEVERSEEN', updatedAt: tsRemote + 1, deletedAt: tsRemote + 1 },
  ] } });
  assert.equal(post.status, 200);
  assert.ok(!(await items()).some((it) => it.id === idKeep), '对端墓碑落本地后条目消失');
  assert.equal((await tsOf(`item.${idKeep}`))?.deletedAt, tsRemote, 'KV 墓碑时间戳沿用对端 deletedAt（可继续向下游传播）');
  assert.equal((await tsOf('item.never-seen'))?.deletedAt, tsRemote + 1, '本地没有的条目也落墓碑，删除意图不丢');
  assert.equal((await c.send('/api/sync/memory?since=0')).json.items.find((it) => it.id === 'never-seen')?.deletedAt, tsRemote + 1, '墓碑经 /api/sync/memory 继续导出');
  const pv = await c.send('/api/long-memory/preview?q=同步测试');
  assert.doesNotMatch(pv.json.injected ?? '', /NEVERSEEN/, '墓碑不会被当成活条目注入');

  // ---- 对端改写：沿用对端条目自身时间戳（不是本机现在），本地独有字段保留 ----
  const tsEdit = (await tsOf(`item.${idEdit}`)).updatedAt + 5000;
  const older = await c.send('/api/sync/memory', { method: 'POST', body: { items: [
    { id: idEdit, kind: 'fact', text: '同步测试：更旧的对端版本', updatedAt: 1000, createdAt: 1000 },
  ] } });
  assert.equal(older.status, 200);
  assert.ok((await items()).some((it) => it.id === idEdit && it.text === '同步测试：将被对端改写'), '比本地旧的对端条目不覆盖');
  await c.send('/api/sync/memory', { method: 'POST', body: { items: [
    { id: idEdit, kind: 'fact', text: '同步测试：对端改写后的文字', updatedAt: tsEdit, createdAt: tsEdit },
    { id: 'remote-new', kind: 'profile', text: '同步测试：对端新增的profile条目', updatedAt: tsEdit, createdAt: tsEdit },
  ] } });
  const edited = (await items()).find((it) => it.id === idEdit);
  assert.equal(edited?.text, '同步测试：对端改写后的文字', '对端较新版本落地');
  assert.equal(edited?.pinned, true, '协议不带 pinned，沿用本地置顶');
  assert.equal((await tsOf(`item.${idEdit}`)).updatedAt, tsEdit, '行时间戳 = 对端条目 updatedAt');
  assert.equal((await tsOf('item.remote-new')).updatedAt, tsEdit, '新增条目的行时间戳 = 对端条目 updatedAt');
  const pv2 = await c.send('/api/long-memory/preview?q=同步测试');
  assert.match(pv2.json.injected ?? '', /\[置顶\] 同步测试：对端改写后的文字/, '改写后的置顶条目仍带置顶标记注入');
  assert.match(pv2.json.injected ?? '', /对端新增的profile条目/, 'profile 条目按普通条目注入');
});
