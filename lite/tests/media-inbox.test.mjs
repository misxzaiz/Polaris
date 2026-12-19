/**
 * media-inbox 服务端单元测试：分页参数、排序切换、批量删除、参数校验、防穿越。
 * 直调 createServerPart（同 media-push 惯例），临时目录造数据，不碰真实收件箱。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServerPart } from '../plugins/media-inbox/server.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function makeRes() {
  return {
    chunks: [], statusCode: 0, headers: {}, done: false,
    writeHead(code, hdrs) { this.statusCode = code; this.headers = hdrs || {}; },
    on(ev, cb) { this._s = this._s || {}; this._s[ev] = cb; },
    end(c) { if (c) this.chunks.push(String(c)); this.done = true; },
    once(ev, cb) { this.on(ev, (...a) => cb(...a)); },
    destroy() {},
    json() { try { return JSON.parse(this.chunks.join('') || '{}'); } catch { return {}; } },
  };
}

async function callApi(mw, method, url, body) {
  const listeners = {};
  const req = {
    method, url, headers: { authorization: 'Bearer t' },
    on(ev, cb) { listeners[ev] = cb; },
  };
  const res = makeRes();
  const p = mw(req, res, () => { res.statusCode = 404; res.end(); });
  if (listeners.data) listeners.data(Buffer.from(body ? JSON.stringify(body) : ''));
  if (listeners.end) listeners.end();
  await p;
  return res;
}

let tmp;
let dataDir;
let root;
let mw;

// 造 N 个文件，名字/大小可辨识，mtime 依次递增
function seed(n) {
  for (let i = 0; i < n; i++) {
    const sub = '2026-11/30';
    const dir = join(root, sub);
    mkdirSync(dir, { recursive: true });
    // 名字含序号，大小递增（内容长度递增），便于按 name/size 断言顺序
    writeFileSync(join(dir, `f${String(i).padStart(2, '0')}.txt`), 'x'.repeat(10 + i));
  }
}

test.before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'media-inbox-test-'));
  dataDir = join(tmp, 'data');
  root = join(dataDir, 'media', 'inbox');
  mkdirSync(root, { recursive: true });
  seed(8);
  mw = createServerPart({
    dataDir,
    getSession: () => null,
    verifyTempToken: () => true,
    registry: { registerTool: () => {} },
  });
});

test.after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

test('分页：limit/offset 生效，返回 count/hasMore/totalPages/page', async () => {
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=3');
  assert.equal(r.statusCode, 200);
  const j = r.json();
  assert.equal(j.count, 8);
  assert.equal(j.files.length, 3);
  assert.equal(j.hasMore, true);
  assert.equal(j.totalPages, 3);
  assert.equal(j.page, 1);
  // 默认 mtime 新→旧：最后造的文件排最前
  assert.equal(j.files[0].name, 'f07.txt');
  assert.equal(j.files[2].name, 'f05.txt');
});

test('分页：最后一页 hasMore=false', async () => {
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=6&limit=3');
  const j = r.json();
  assert.equal(j.files.length, 2);
  assert.equal(j.hasMore, false);
  assert.equal(j.totalPages, 3);
  assert.equal(j.page, 3);
});

test('排序：size asc 从小到大', async () => {
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=200&sort=size&dir=asc');
  const j = r.json();
  assert.equal(j.sort, 'size');
  const sizes = j.files.map((f) => f.size);
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i] >= sizes[i - 1]);
  assert.equal(j.files[0].name, 'f00.txt');
});

test('排序：name desc 逆字典序', async () => {
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=200&sort=name&dir=desc');
  const j = r.json();
  assert.equal(j.files[0].name, 'f07.txt');
});

test('非法 sort/dir 回落默认', async () => {
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=5&sort=hack&dir=up');
  const j = r.json();
  assert.equal(j.sort, 'mtime');
  assert.equal(j.dir, 'desc');
});

test('limit 上限 200，负数回落', async () => {
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=9999');
  const j = r.json();
  assert.ok(j.limit <= 200);
  const r2 = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=-5');
  const j2 = r2.json();
  assert.ok(j2.limit > 0);
});

test('批量删除：删除指定文件，返回 deleted 数', async () => {
  // 先确认当前清单，选两个删
  const before = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=200');
  const list = before.json().files;
  const targets = [list[0].rel, list[2].rel];
  const r = await callApi(mw, 'POST', '/api/media-inbox/delete-batch', { paths: targets });
  const j = r.json();
  assert.equal(j.ok, true);
  assert.equal(j.deleted, 2);
  assert.equal(j.failed, 0);
  const after = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=200');
  assert.equal(after.json().count, 6);
});

test('批量删除：空数组/非法 path 拒绝或跳过', async () => {
  const rEmpty = await callApi(mw, 'POST', '/api/media-inbox/delete-batch', { paths: [] });
  assert.equal(rEmpty.statusCode, 400);
  const rBad = await callApi(mw, 'POST', '/api/media-inbox/delete-batch', { paths: ['../../etc/passwd', '2026-11/30/f00.txt'] });
  const j = rBad.json();
  // 防穿越的路径跳过（failed），合法路径删除（deleted）
  assert.equal(j.failed, 1);
  assert.equal(j.deleted, 1);
});

test('批量删除：上限 500 拒绝', async () => {
  const many = Array.from({ length: 501 }, (_, i) => `2026-11/30/f${i}.txt`);
  const r = await callApi(mw, 'POST', '/api/media-inbox/delete-batch', { paths: many });
  assert.equal(r.statusCode, 400);
});

// ---- 搜索 + 类型筛选 ----

test('搜索：q 文件名子串过滤（忽略大小写）', async () => {
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=200&q=f0');
  const j = r.json();
  // 所有命中都含 f0 子串（f00..f07 中未被批量删除的剩余）
  assert.ok(j.count > 0);
  assert.ok(j.files.every((f) => f.name.includes('f0')));
  assert.equal(j.q, 'f0');
});

test('搜索：q 不匹配返回 0 条', async () => {
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=200&q=zzz不存在');
  assert.equal(r.json().count, 0);
});

test('类型筛选：image 只返回图片', async () => {
  // 追加一个图片文件到收件箱
  writeFileSync(join(root, '2026-11/30', 'pic01.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=200&type=image');
  const j = r.json();
  assert.equal(j.type, 'image');
  assert.ok(j.files.length >= 1);
  assert.ok(j.files.every((f) => /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(f.name)));
});

test('类型筛选：text 只返回文本类', async () => {
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=200&type=text');
  const j = r.json();
  assert.ok(j.files.length >= 1);
  assert.ok(j.files.every((f) => /\.(txt|log|md|json|csv|tsv)$/i.test(f.name)));
});

test('类型筛选：非法 type 回落不筛选', async () => {
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=200&type=hack');
  const j = r.json();
  assert.equal(j.type, '');
  assert.ok(j.count > 0);
});

test('搜索+类型组合：q 与 type 同时生效', async () => {
  const r = await callApi(mw, 'GET', '/api/media-inbox/list?offset=0&limit=200&q=f0&type=text');
  const j = r.json();
  assert.ok(j.files.every((f) => f.name.includes('f0') && /\.(txt|log|md|json|csv|tsv)$/i.test(f.name)));
});
