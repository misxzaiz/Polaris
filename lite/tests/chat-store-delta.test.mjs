/**
 * chat-store / chat-lite 增量对账（pull delta）测试：
 * - 服务端 GET /api/chat/sessions/:id?sinceIndex=N&sinceMsgId=..&sinceHead=..
 *   返回尾部增量（full:false + delta）；锚点/指纹/超界失配回退 full:true 整包；
 * - 无 since 参数响应与旧版完全一致（向后兼容）；
 * - 前端 store.applyServerDelta 合并结果与整包 applyServerSnapshot 等价、幂等、
 *   部分尾部已有不重复、流式会话拒绝应用；
 * - 前后端前缀指纹算法逐字一致（防两端漂移）。
 * 服务端用例复用 chat-store.test.mjs 的「独立实例 + cookie client」模式。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createProdServer } from '../server/prod-server.mjs';

// ---- 前端 store 打包（与 floating-orbs 同打法：esbuild 成 CJS 供 Node 直跑） ----
const { execSync } = await import('node:child_process');
execSync('npx esbuild plugins/chat-lite/store.ts --bundle --platform=node --format=cjs --external:react --external:react-dom --alias:@sdk=' + process.cwd().replace(/\\/g, '/') + '/plugins/sdk/index.ts --outfile=tests/.delta-store.cjs', { stdio: 'pipe' });
const require_ = createRequire(import.meta.url);
const storeMod = require_('./.delta-store.cjs');

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'plite-chat-delta-'));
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
  const { client } = await startHost(t, env);
  const c = client();
  const res = await c.send('/api/auth/login', { method: 'POST', body: { username: 'boss', password: 'secret123' } });
  assert.equal(res.status, 200, `login failed: ${res.text}`);
  return c;
}

// ---- 测试内独立的指纹实现（不 import 被测代码，防「拿实现验实现」同源漂移） ----
function fpToken(m) {
  const contentLen = typeof m?.content === 'string' ? m.content.length : -1;
  const blocksLen = Array.isArray(m?.blocks) ? m.blocks.length : -1;
  return `${String(m?.id ?? '')}\u0000${contentLen}\u0000${blocksLen}`;
}
function fpOf(messages, n) {
  let h = 5381;
  const end = Math.max(0, Math.min(n | 0, Array.isArray(messages) ? messages.length : 0));
  for (let i = 0; i < end; i++) {
    const t = fpToken(messages[i]);
    for (let j = 0; j < t.length; j++) h = ((h << 5) + h + t.charCodeAt(j)) | 0;
    h = (h ^ t.length) | 0;
  }
  return (h >>> 0).toString(36);
}

const base3 = [
  { id: 'm1', role: 'user', content: '第一条', createdAt: 1700000000001 },
  { id: 'm2', role: 'assistant', content: '第二条', createdAt: 1700000000002 },
  { id: 'm3', role: 'user', content: '第三条', createdAt: 1700000000003 },
];
const tail2 = [
  { id: 'm4', role: 'assistant', content: '第四条', createdAt: 1700000000004, blocks: [{ type: 'text', text: '第四条' }] },
  { id: 'm5', role: 'user', content: '第五条', createdAt: 1700000000005 },
];

/** 造一个已登录 + 已有 3 条消息（v1）再追加 2 条（v2）的会话 */
async function seed(t) {
  const c = await login(t, tempRoot());
  const put = await c.send('/api/chat/sessions/s-delta', {
    method: 'PUT',
    body: { session: { id: 's-delta', title: '增量', createdAt: 1700000000000, messages: base3 }, baseVersion: 0 },
  });
  assert.equal(put.status, 200);
  const v1 = put.json.version;
  const post = await c.send('/api/chat/sessions/s-delta/messages', { method: 'POST', body: { messages: tail2 } });
  assert.equal(post.status, 200);
  const v2 = post.json.version;
  assert.ok(v2 > v1);
  return { c, v1, v2 };
}

// ---------------------------------------------------------------- 服务端

test('①向后兼容：无 since 参数的 GET 响应与旧版完全一致（无 full/delta 字段）', async (t) => {
  const { c } = await seed(t);
  const get = await c.send('/api/chat/sessions/s-delta');
  assert.equal(get.status, 200);
  assert.deepEqual(Object.keys(get.json).sort(), ['session', 'updatedAt', 'version']);
  // 旧版语义：session.messages 永远是全会话（这里是 3+2=5 条）
  assert.equal(get.json.session.messages.length, 5);
  assert.deepEqual(get.json.session.messages.map((m) => m.id), ['m1', 'm2', 'm3', 'm4', 'm5']);
});

test('②sinceIndex=N 锚点+指纹匹配 → full:false 尾部增量（version/total/delta 齐全）', async (t) => {
  const { c, v2 } = await seed(t);
  const q = `sinceIndex=3&sinceMsgId=m3&sinceHead=${encodeURIComponent(fpOf(base3, 3))}`;
  const get = await c.send(`/api/chat/sessions/s-delta?${q}`);
  assert.equal(get.status, 200);
  assert.equal(get.json.full, false);
  assert.equal(get.json.version, v2);
  assert.equal(get.json.total, 5);
  assert.equal(get.json.delta.from, 3);
  assert.deepEqual(get.json.delta.messages.map((m) => m.id), ['m4', 'm5']);
  assert.deepEqual(get.json.session.messages.map((m) => m.id), ['m4', 'm5'], 'session.messages 是尾部切片');
});

test('③失配/超界一律回退 full:true 整包（超界/锚点错/指纹错/无新增/非法值）', async (t) => {
  const { c } = await seed(t);
  const head = encodeURIComponent(fpOf(base3, 3));
  const cases = [
    `sinceIndex=99&sinceMsgId=m3&sinceHead=${head}`, // N 超出当前消息数
    `sinceIndex=3&sinceMsgId=wrong&sinceHead=${head}`, // 锚点 id 对不上
    `sinceIndex=3&sinceMsgId=m3&sinceHead=badfp`, // 前缀指纹对不上（中间被改写/重排）
    `sinceIndex=5&sinceMsgId=m5&sinceHead=${encodeURIComponent(fpOf([...base3, ...tail2], 5))}`, // 无新增
    `sinceIndex=abc&sinceMsgId=m3&sinceHead=${head}`, // 非法 N
    `sinceIndex=-1&sinceMsgId=&sinceHead=`, // 负数
  ];
  for (const q of cases) {
    const get = await c.send(`/api/chat/sessions/s-delta?${q}`);
    assert.equal(get.status, 200, q);
    assert.equal(get.json.full, true, q);
    assert.equal(get.json.delta, undefined, q);
    assert.equal(get.json.session.messages.length, 5, q);
    assert.deepEqual(get.json.session.messages.map((m) => m.id), ['m1', 'm2', 'm3', 'm4', 'm5'], q);
  }
});

test('③b append 块级合并改写尾部消息（条数不变）→ 指纹失配回退 full:true', async (t) => {
  const c = await login(t, tempRoot());
  await c.send('/api/chat/sessions/s-app', {
    method: 'PUT',
    body: { session: { id: 's-app', title: '块合并', createdAt: 1700000000000, messages: base3 }, baseVersion: 0 },
  });
  // runner 语义：同 id assistant 消息块级追加（不新增条数，version 前进）
  await c.send('/api/chat/sessions/s-app/messages', {
    method: 'POST',
    body: { mode: 'append', messages: [{ id: 'm3', role: 'user', content: '第三条', createdAt: 1700000000003 }] },
  });
  const q = `sinceIndex=3&sinceMsgId=m3&sinceHead=${encodeURIComponent(fpOf(base3, 3))}`;
  const get = await c.send(`/api/chat/sessions/s-app?${q}`);
  assert.equal(get.json.full, true, '尾部消息被原地改写（content 长度变化）必须回退整包');
  assert.equal(get.json.session.messages.length, 3);
});

// ---------------------------------------------------------------- 前端 store

const { applyServerSnapshot, applyServerDelta, useSessionStore, prefixFingerprint, syncState } = storeMod;

const snapV1 = { session: { id: 's-delta', title: '增量', createdAt: 1700000000000, messages: base3 }, version: 1, updatedAt: 111 };
const full5 = { id: 's-delta', title: '增量', createdAt: 1700000000000, messages: [...base3, ...tail2] };
const snapV2full = { session: full5, version: 2, updatedAt: 222 };
const snapV2delta = { session: { ...full5, messages: tail2 }, version: 2, updatedAt: 222, full: false, delta: { from: 3, messages: tail2 } };

function resetStore() {
  // 清掉 store.ts 模块级 versions/dirty/pushedMsgIds 残留（不同用例间互相隔离）
  const st = syncState();
  for (const id of Object.keys(st.versions)) delete st.versions[id];
  st.dirty.clear();
  useSessionStore.setState({ sessions: [], activeId: null });
}

test('④前端 applyServerDelta 合并结果与整包 applyServerSnapshot 等价', () => {
  resetStore();
  applyServerSnapshot(snapV2full);
  const viaFull = useSessionStore.getState().sessions.find((s) => s.id === 's-delta');
  assert.equal(viaFull.messages.length, 5);

  resetStore();
  applyServerSnapshot(snapV1);
  const r = applyServerDelta(snapV2delta);
  assert.equal(r.ok, true);
  assert.equal(r.merged.version, 2);
  const viaDelta = useSessionStore.getState().sessions.find((s) => s.id === 's-delta');
  assert.deepEqual(viaDelta.messages, viaFull.messages, '增量合并 ≡ 整包拉取');
  assert.equal(viaDelta.title, '增量');
});

test('⑤重复应用同一 delta 幂等：不产生重复消息', () => {
  resetStore();
  applyServerSnapshot(snapV1);
  applyServerDelta(snapV2delta);
  const r2 = applyServerDelta(snapV2delta);
  assert.equal(r2.ok, true);
  const sess = useSessionStore.getState().sessions.find((s) => s.id === 's-delta');
  assert.deepEqual(sess.messages.map((m) => m.id), ['m1', 'm2', 'm3', 'm4', 'm5']);
});

test('⑤b 本端已有部分尾部消息（如本端刚发）→ 去重不重复', () => {
  resetStore();
  applyServerSnapshot(snapV1);
  // 本端已乐观上屏 m4（尚未推成功）
  useSessionStore.setState((st) => ({
    sessions: st.sessions.map((s) => (s.id === 's-delta' ? { ...s, messages: [...base3, tail2[0]] } : s)),
  }));
  const r = applyServerDelta(snapV2delta);
  assert.equal(r.ok, true);
  const sess = useSessionStore.getState().sessions.find((s) => s.id === 's-delta');
  assert.deepEqual(sess.messages.map((m) => m.id), ['m1', 'm2', 'm3', 'm4', 'm5'], 'm4 只保留一份');
});

test('⑥本地无此会话 / 流式中 / delta 畸形 → ok:false（sync 层据此回退整包）', () => {
  resetStore();
  assert.equal(applyServerDelta(snapV2delta).ok, false, '本地没有会话不能应用增量');

  resetStore();
  applyServerSnapshot(snapV1);
  useSessionStore.setState((st) => ({
    sessions: st.sessions.map((s) => (s.id === 's-delta' ? { ...s, messages: [...base3, { ...tail2[0], streaming: true }] } : s)),
  }));
  assert.equal(applyServerDelta(snapV2delta).ok, false, '流式中的会话不被增量覆盖');

  resetStore();
  applyServerSnapshot(snapV1);
  assert.equal(applyServerDelta({ ...snapV2delta, full: true }).ok, false, 'full:true 不能走 delta 通道');
  assert.equal(applyServerDelta({ ...snapV2delta, delta: undefined }).ok, false, '缺 delta 拒绝');
  assert.equal(applyServerDelta({ ...snapV2delta, delta: { from: 99, messages: tail2 } }).ok, false, 'from 超界拒绝');
});

test('⑦前缀指纹：前后端算法逐字一致', async () => {
  const srv = await import('../plugins/chat-store/server.mjs');
  assert.equal(typeof srv.prefixFingerprint, 'function', 'server.mjs 需导出 prefixFingerprint 供一致性校验');
  const msgs = [...base3, ...tail2];
  for (const n of [0, 1, 3, 5, 9]) {
    assert.equal(srv.prefixFingerprint(msgs, n), prefixFingerprint(msgs, n), `n=${n}`);
    assert.equal(srv.prefixFingerprint(msgs, n), fpOf(msgs, n), `n=${n} 与测试内独立实现一致`);
  }
  // 内容被改写（同 id）→ 指纹必须变化（这是回退全量的依据）
  const mutated = [...base3, { ...tail2[0], content: '第四条改' }, tail2[1]];
  assert.notEqual(srv.prefixFingerprint(msgs, 5), srv.prefixFingerprint(mutated, 5));
});
