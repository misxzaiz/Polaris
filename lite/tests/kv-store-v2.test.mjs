/**
 * kv-store KV v2 测试（规格 desktop/plans/global-memory-kv-sync-spec.md §4）。
 *
 * 两层：①访问器层——createKvAccess + 注入时钟 + 直接开 sqlite 造「迁移前历史数据 / 旧墓碑」，
 * 直测墓碑写入与清理、changes 全量/增量、apply「严格大于才覆盖」、getMany、时间戳单调；
 * ②集成层——真实 prod-server 走 cookie 门禁，回归「/api/kv/list 不含已删键」与三个新端点的门禁。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createKvAccess } from '../plugins/kv-store/server.mjs';
import { createProdServer } from '../server/prod-server.mjs';

const DAY = 24 * 3600 * 1000;

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'plite-kv2-'));
}

/** Windows 下 sqlite/WAL 句柄释放有延迟：重试删除，删不掉也不让测试红（只留一个临时目录） */
function cleanup(t, dir) {
  t.after(async () => {
    await new Promise((r) => setTimeout(r, 100));
    for (let i = 0; i < 5; i += 1) {
      try { rmSync(dir, { recursive: true, force: true }); return; } catch { await new Promise((r) => setTimeout(r, 80)); }
    }
  });
}

/** 可控时钟：set 拨到某毫秒，advance 前进 */
function clockAt(start) {
  let t = start;
  return { now: () => t, set: (v) => { t = v; }, advance: (ms) => { t += ms; } };
}

/** 直接开库读/改（测试专用后门）：用来造 updated_at=0 的历史数据行与旧墓碑。
 *  node:sqlite 返回的行是无原型对象，这里摊平成普通对象便于 deepEqual。 */
function raw(dir, sql) {
  const db = new DatabaseSync(join(dir, 'stores', 'kv-store.db'));
  try {
    if (/^\s*select/i.test(sql)) return db.prepare(sql).all().map((r) => ({ ...r }));
    return db.prepare(sql).run();
  } finally {
    db.close();
  }
}

/* ---------------- 访问器层 ---------------- */

test('墓碑：del 删行并留墓碑；list 不含已删键；set 复活清墓碑；重复 del 不刷新；删不存在的键不造墓碑', (t) => {
  const dir = tempDir();
  cleanup(t, dir);
  const clock = clockAt(1000);
  const kv = createKvAccess({ dataDir: dir, now: clock.now });

  kv.set('ns', 'a', 1);
  kv.set('ns', 'b', 2);
  clock.set(1010);
  kv.del('ns', 'a');

  // 行已删：get 为 null；list（只读 items 表）自然不含已删键
  assert.equal(kv.get('ns', 'a'), null);
  assert.deepEqual(kv.keys('ns'), ['b']);
  assert.deepEqual(raw(dir, 'SELECT id, deleted_at FROM tombstones'), [{ id: 'ns.a', deleted_at: 1010 }]);

  // 墓碑出现在变更流里：deletedAt = updatedAt = 删除时间
  const a = kv.changes('ns', 0).find((c) => c.key === 'a');
  assert.deepEqual(a, { key: 'a', updatedAt: 1010, deletedAt: 1010 });
  assert.equal(kv.changes('ns', 0).find((c) => c.key === 'b').deletedAt, null);

  // 重复 del：不刷新原墓碑时间
  clock.set(1020);
  kv.del('ns', 'a');
  assert.equal(kv.changes('ns', 0).find((c) => c.key === 'a').deletedAt, 1010);

  // set 同键 = 复活：墓碑清除
  clock.set(1030);
  kv.set('ns', 'a', 9);
  assert.deepEqual(kv.changes('ns', 0).find((c) => c.key === 'a'), { key: 'a', updatedAt: 1030, deletedAt: null });
  assert.equal(kv.get('ns', 'a'), 9);
  assert.deepEqual(raw(dir, 'SELECT id FROM tombstones'), []);

  // 删一个从未存在的键：不造墓碑
  kv.del('ns', 'never');
  assert.equal(kv.changes('ns', 0).some((c) => c.key === 'never'), false);

  // 变更流按 updatedAt 升序
  const ts = kv.changes('ns', 0).map((c) => c.updatedAt);
  assert.deepEqual(ts, [...ts].sort((x, y) => x - y));
});

test('墓碑清理：每次删除顺带清掉 30 天前的墓碑，29 天的保留', (t) => {
  const dir = tempDir();
  cleanup(t, dir);
  const clock = clockAt(1_000_000);
  const kv = createKvAccess({ dataDir: dir, now: clock.now });

  kv.set('ns', 'old', 1);
  kv.del('ns', 'old');                      // 墓碑 @T
  clock.advance(29 * DAY);
  kv.set('ns', 'x', 1);
  kv.del('ns', 'x');                        // 墓碑 @T+29d
  assert.deepEqual(kv.changes('ns', 0).map((c) => c.key), ['old', 'x']);

  clock.advance(2 * DAY);                   // T+31d：old 超 30 天
  kv.set('ns', 'y', 1);
  kv.del('ns', 'y');                        // 这次删除触发清理
  assert.deepEqual(kv.changes('ns', 0).map((c) => c.key), ['x', 'y']);
  assert.deepEqual(raw(dir, 'SELECT id FROM tombstones ORDER BY id'), [{ id: 'ns.x' }, { id: 'ns.y' }]);
});

test('changes：since=0 全量（含墓碑与 updated_at=0 的历史数据）；since>0 只返回严格更新的', (t) => {
  const dir = tempDir();
  cleanup(t, dir);
  const clock = clockAt(1000);
  const kv = createKvAccess({ dataDir: dir, now: clock.now });

  kv.set('app', 'hist', 'h');               // 1000
  clock.set(2000);
  kv.set('app', 'a', 1);                    // 2000
  clock.set(3000);
  kv.del('app', 'a');                       // 墓碑 3000
  clock.set(4000);
  kv.set('app', 'b', 2);                    // 4000
  // 迁移前写入的历史数据：updated_at = 0
  raw(dir, "UPDATE items SET updated_at = 0 WHERE id = 'app.hist'");

  const shape = (list) => list.map((c) => [c.key, c.updatedAt, c.deletedAt]);
  assert.deepEqual(shape(kv.changes('app', 0)), [['hist', 0, null], ['a', 3000, 3000], ['b', 4000, null]]);
  assert.deepEqual(shape(kv.changes('app')), [['hist', 0, null], ['a', 3000, 3000], ['b', 4000, null]], 'since 缺省 = 0');
  assert.deepEqual(shape(kv.changes('app', 2000)), [['a', 3000, 3000], ['b', 4000, null]], '增量不含历史数据与旧于 since 的变更');
  assert.deepEqual(shape(kv.changes('app', 3000)), [['b', 4000, null]], '严格大于：与 since 相等的墓碑不返回');
  assert.deepEqual(kv.changes('app', 4000), []);
  assert.equal(kv.changes('app', 'abc').length, 3, '非法 since 视为 0');
});

test('前缀匹配不用 LIKE：namespace / key 里的 _ 和 % 不会被当通配符', (t) => {
  const dir = tempDir();
  cleanup(t, dir);
  const kv = createKvAccess({ dataDir: dir, now: clockAt(1000).now });

  kv.set('a_b', 'k1', 1);
  kv.set('axb', 'k2', 2);
  kv.set('a%b', 'k3', 3);
  kv.set('a_b', '50%_off', { id: 'x' });
  kv.del('axb', 'k2');

  assert.deepEqual(kv.changes('a_b').map((c) => c.key), ['50%_off', 'k1'], 'a_b 不匹配 axb / a%b');
  assert.deepEqual(kv.changes('a%b').map((c) => c.key), ['k3']);
  assert.deepEqual(kv.changes('axb').map((c) => c.key), ['k2'], 'axb 的墓碑归 axb');
  // 单键读取走 id 精确匹配
  assert.deepEqual(kv.getMany('a_b', ['k1', 'k2', '50%_off']), { k1: 1, k2: null, '50%_off': { id: 'x' } });
  // namespace 是前缀语义：带点的子命名空间（x.y.*）落在 x 的区间里，键名带 y. 前缀返回
  kv.set('x.y', 'deep', 1);
  assert.deepEqual(kv.changes('x').map((c) => c.key), ['y.deep']);
  assert.deepEqual(kv.changes('x.y').map((c) => c.key), ['deep']);
  // 非法 namespace 拒绝
  assert.throws(() => kv.changes('a/b'), /namespace/);
});

test('apply：严格大于才覆盖（行与墓碑同口径）；非法时间戳/超限单条跳过；同批按顺序裁决', (t) => {
  const dir = tempDir();
  cleanup(t, dir);
  const clock = clockAt(1000);
  const kv = createKvAccess({ dataDir: dir, now: clock.now });

  kv.set('ns', 'k', 'v1');                                            // 行 ts=1000
  assert.deepEqual(kv.apply('ns', [{ key: 'k', value: 'v2', updatedAt: 1000 }], []), { applied: 0, skipped: 1, deleted: 0 }, '相等不覆盖');
  assert.equal(kv.get('ns', 'k'), 'v1');
  assert.deepEqual(kv.apply('ns', [{ key: 'k', value: 'v3', updatedAt: 999 }], []), { applied: 0, skipped: 1, deleted: 0 }, '更旧不覆盖');
  assert.deepEqual(kv.apply('ns', [{ key: 'k', value: 'v3', updatedAt: 1001 }], []), { applied: 1, skipped: 0, deleted: 0 }, '严格更新覆盖');
  assert.equal(kv.get('ns', 'k'), 'v3');

  clock.set(2000);
  kv.del('ns', 'k');                                                  // 墓碑 2000
  assert.deepEqual(kv.apply('ns', [{ key: 'k', value: 'v4', updatedAt: 2000 }], []), { applied: 0, skipped: 1, deleted: 0 }, '与墓碑相等不复活');
  assert.equal(kv.get('ns', 'k'), null);
  assert.deepEqual(kv.apply('ns', [{ key: 'k', value: 'v5', updatedAt: 2001 }], []), { applied: 1, skipped: 0, deleted: 0 }, '比墓碑新则复活并清墓碑');
  assert.equal(kv.get('ns', 'k'), 'v5');
  assert.equal(kv.changes('ns', 0).find((c) => c.key === 'k').deletedAt, null);

  // 早于现有版本的 delete 被跳过；更新的 delete 落墓碑
  assert.deepEqual(kv.apply('ns', [], [{ key: 'k', deletedAt: 1500 }]), { applied: 0, skipped: 1, deleted: 0 });
  assert.equal(kv.get('ns', 'k'), 'v5');
  assert.deepEqual(kv.apply('ns', [], [{ key: 'k', deletedAt: 2002 }]), { applied: 0, skipped: 0, deleted: 1 });
  assert.equal(kv.get('ns', 'k'), null);
  assert.deepEqual(kv.changes('ns', 0).find((c) => c.key === 'k'), { key: 'k', updatedAt: 2002, deletedAt: 2002 });

  // 非法时间戳（0 / 缺失 / 非数字 / 负数）与空 key、超限 value：单条跳过，不拖垮整批
  const big = 'x'.repeat(1024 * 1024 + 8);
  const r = kv.apply('ns', [
    { key: 'z', value: 1, updatedAt: 0 },
    { key: 'z', value: 2 },
    { key: 'z', value: 3, updatedAt: 'abc' },
    { key: '', value: 1, updatedAt: 5 },
    { key: 'z', value: big, updatedAt: 6 },
    'garbage',
    { key: 'ok', value: { a: 1 }, updatedAt: 7 },
  ], [{ key: 'z', deletedAt: -1 }, null]);
  assert.deepEqual(r, { applied: 1, skipped: 8, deleted: 0 });
  assert.equal(kv.get('ns', 'z'), null);
  assert.deepEqual(kv.get('ns', 'ok'), { a: 1 }, '新键：任何有效时间戳都能落');

  // 同一批内按给定顺序裁决
  assert.deepEqual(kv.apply('ns', [{ key: 'batch', value: 1, updatedAt: 10 }], [{ key: 'batch', deletedAt: 11 }]), { applied: 1, skipped: 0, deleted: 1 });
  assert.equal(kv.get('ns', 'batch'), null);
  assert.deepEqual(kv.apply('ns', [{ key: 'batch', value: 2, updatedAt: 13 }], [{ key: 'batch', deletedAt: 12 }]), { applied: 1, skipped: 1, deleted: 0 });
  assert.equal(kv.get('ns', 'batch'), 2);
});

test('本地写入时间戳严格大于该键现有时间戳：同毫秒改删改、时钟回拨都 monotonic', (t) => {
  const dir = tempDir();
  cleanup(t, dir);
  const clock = clockAt(5000);
  const kv = createKvAccess({ dataDir: dir, now: clock.now });

  kv.set('ns', 'm', 1);
  kv.del('ns', 'm');
  kv.set('ns', 'm', 2);
  assert.deepEqual(kv.changes('ns', 0).find((c) => c.key === 'm'), { key: 'm', updatedAt: 5002, deletedAt: null }, 'set(5000) → del(5001) → set(5002)');

  clock.set(4000); // 本机时钟回拨到过去
  kv.set('ns', 'm', 3);
  assert.equal(kv.changes('ns', 0).find((c) => c.key === 'm').updatedAt, 5003, '回拨后的本地写入仍严格更新');

  // 远端按旧时间戳 apply 不会盖掉本地更新的版本
  assert.deepEqual(kv.apply('ns', [{ key: 'm', value: 'stale', updatedAt: 4500 }], []), { applied: 0, skipped: 1, deleted: 0 });
  assert.equal(kv.get('ns', 'm'), 3);
});

test('getMany：存在/不存在/已删 → value/null/null；重复键去重；__proto__ 只是普通键；namespaces 发现顶层命名空间', (t) => {
  const dir = tempDir();
  cleanup(t, dir);
  const kv = createKvAccess({ dataDir: dir, now: clockAt(1000).now });

  kv.set('ns', 'a', { x: 1 });
  kv.set('ns', 'gone', 1);
  kv.del('ns', 'gone');
  kv.set('ns', '__proto__', { evil: true });
  kv.set('other.plugin', 'k', 1);

  assert.deepEqual(kv.getMany('ns', ['a', 'missing', 'gone', 'a']), { a: { x: 1 }, missing: null, gone: null });
  assert.deepEqual(kv.getMany('ns', []), {});
  assert.deepEqual(kv.getMany('ns', 'not-an-array'), {});
  assert.deepEqual(kv.getMany('ns', [null, '', 42]), { 42: null }, '非字符串 key 转字符串，空值忽略');

  const proto = kv.getMany('ns', ['__proto__']);
  assert.equal(Object.getPrototypeOf(proto), Object.prototype, '没有改原型');
  assert.equal(Object.prototype.hasOwnProperty.call(proto, '__proto__'), true, '__proto__ 是 own 属性');
  assert.deepEqual(proto.__proto__, { evil: true });
  assert.equal(Object.prototype.evil, undefined, 'Object.prototype 未被污染');

  assert.deepEqual(kv.namespaces(), ['ns', 'other'], '顶层命名空间 = id 首个点之前；去重升序');
  assert.throws(() => kv.getMany('bad/ns', ['a']), /namespace/);
});

/* ---------------- 集成层（真实装配链 + cookie 门禁） ---------------- */

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'plite-kv2-http-'));
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>shell</title>');
  return { root, dist, dataDir: join(root, 'data') };
}

test('HTTP：未登录 401；/api/kv/list 不含已删键；changes / get-many / apply 与旧端点同一门禁', async (t) => {
  const env = tempRoot();
  cleanup(t, env.root);
  const server = await createProdServer({ dist: env.dist, dataDir: env.dataDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await new Promise((r) => setTimeout(r, 150)); // 留一拍给 sqlite/WAL 句柄收干净（Windows --test-force-exit）
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = () => {
    let cookie = '';
    const send = async (path, { method = 'GET', body } = {}) => {
      const res = await fetch(base + path, {
        method,
        headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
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

  // 门禁：新端点与旧端点一致，未登录一律 401 SESSION_REQUIRED
  const anon = client();
  for (const [path, method, body] of [
    ['/api/kv/changes?namespace=ns', 'GET'],
    ['/api/kv/get-many', 'POST', { namespace: 'ns', keys: ['a'] }],
    ['/api/kv/apply', 'POST', { namespace: 'ns', items: [] }],
    ['/api/kv/list?namespace=ns', 'GET'],
  ]) {
    const res = await anon.send(path, { method, body });
    assert.equal(res.status, 401, `${method} ${path} 未登录应 401`);
    assert.equal(res.json.code, 'SESSION_REQUIRED');
  }

  const c = client();
  assert.equal((await c.send('/api/auth/login', { method: 'POST', body: { username: 'tester', password: 'test12345' } })).status, 200);

  assert.equal((await c.send('/api/kv/set', { method: 'POST', body: { namespace: 'ns', key: 'a', value: 1 } })).status, 200);
  await c.send('/api/kv/set', { method: 'POST', body: { namespace: 'ns', key: 'b', value: 2 } });
  await c.send('/api/kv/set', { method: 'POST', body: { namespace: 'ns', key: 'c', value: 3 } });
  await c.send('/api/kv/delete', { method: 'POST', body: { namespace: 'ns', key: 'a' } });

  // 已删键不在 list 里
  const list = await c.send('/api/kv/list?namespace=ns');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.keys, ['b', 'c'], '/api/kv/list 不含已删键');
  const got = await c.send('/api/kv/get?namespace=ns&key=a');
  assert.deepEqual(got.json, { value: null });

  // changes：全量含墓碑（a 已删 → deletedAt 为数字；b/c 活键 → null）
  const before = Date.now();
  const all = await c.send('/api/kv/changes?namespace=ns&since=0');
  assert.equal(all.status, 200);
  assert.ok(all.json.serverTime >= before);
  const byKey = Object.fromEntries(all.json.changes.map((x) => [x.key, x]));
  assert.deepEqual(Object.keys(byKey).sort(), ['a', 'b', 'c']);
  assert.equal(typeof byKey.a.deletedAt, 'number', '已删键以墓碑形态出现在变更流');
  assert.equal(byKey.a.updatedAt, byKey.a.deletedAt);
  assert.equal(byKey.b.deletedAt, null);
  assert.equal(byKey.c.deletedAt, null);
  const tombAt = byKey.a.deletedAt;

  // changes：增量只返回严格更新的（与 since 相等的墓碑、更早的活键都不返回）
  await c.send('/api/kv/set', { method: 'POST', body: { namespace: 'ns', key: 'd', value: 4 } });
  const inc = await c.send(`/api/kv/changes?namespace=ns&since=${tombAt}`);
  assert.deepEqual(inc.json.changes.map((x) => x.key), ['d'], `since=删除时间 → 只有更晚的 d，实际 ${inc.text}`);
  assert.equal((await c.send('/api/kv/changes?since=0')).status, 400, '缺 namespace → 400');

  // get-many
  const many = await c.send('/api/kv/get-many', { method: 'POST', body: { namespace: 'ns', keys: ['a', 'b', 'zz'] } });
  assert.deepEqual(many.json, { values: { a: null, b: 2, zz: null } });

  // apply：新键落地 + 旧时间戳被跳过，返回 {applied, skipped, deleted}
  const future = Date.now() + 60_000;
  const applied = await c.send('/api/kv/apply', {
    method: 'POST',
    body: { namespace: 'ns', items: [{ key: 'e', value: 4, updatedAt: future }, { key: 'b', value: 99, updatedAt: 1 }], deletes: [] },
  });
  assert.deepEqual(applied.json, { applied: 1, skipped: 1, deleted: 0 });
  assert.deepEqual((await c.send('/api/kv/get?namespace=ns&key=e')).json, { value: 4 });
  assert.equal((await c.send('/api/kv/get?namespace=ns&key=b')).json.value, 2, '旧时间戳不覆盖');
  assert.deepEqual((await c.send('/api/kv/list?namespace=ns')).json.keys, ['b', 'c', 'd', 'e']);
  await c.send('/api/kv/apply', { method: 'POST', body: { namespace: 'ns', items: [], deletes: [{ key: 'e', deletedAt: future + 1 }] } });
  assert.deepEqual((await c.send('/api/kv/list?namespace=ns')).json.keys, ['b', 'c', 'd'], 'apply 的 delete 同样不留活键');
});
