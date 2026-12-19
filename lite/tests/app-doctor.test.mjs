/**
 * app-doctor 服务端半边回归测试。
 *
 * 策略（纪律）：本文件先在「无 app-doctor」的旧代码上跑出失败（回归门禁要求），
 * 再在实现上验证通过。测试直接调 createServerPart 的中间件函数，
 * 用最小 req/res 桩，不起真实服务器（秒级）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerPart, sanitizeEntry } from '../plugins/app-doctor/server.mjs';

function makeCtx() {
  const dir = mkdtempSync(join(tmpdir(), 'app-doctor-'));
  const calls = [];
  const mw = createServerPart({ dataDir: dir, getSession: () => ({ user: 'root' }) });
  function call(method, url, body) {
    return new Promise((resolveRes) => {
      const req = {
        url,
        method,
        headers: { 'user-agent': 'test-agent' },
        socket: { remoteAddress: '127.0.0.1' },
        on(ev, cb) { if (ev === 'data' && body) cb(body); if (ev === 'end') cb(); },
      };
      const res = {
        headers: null, code: 0, body: '',
        writeHead(code, headers) { this.code = code; this.headers = headers; },
        end(b) { this.body = b ?? ''; calls.push({ url, code: this.code }); resolveRes(this); },
      };
      mw(req, res, () => resolveRes(null));
    });
  }
  return { dir, mw, call, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('上报端点：免鉴权写入，返回 written 数量，日志落盘 JSONL', async () => {
  const c = makeCtx();
  try {
    const res = await c.call('POST', '/api/app-doctor/report', JSON.stringify({
      deviceId: 'dev-test1',
      entries: [
        { kind: 'js.error', level: 'error', msg: 'boom', error: { message: 'boom', stack: 'at x' } },
        { kind: 'lifecycle', level: 'info', msg: 'visibility=hidden' },
      ],
    }));
    assert.equal(res.code, 200);
    const j = JSON.parse(res.body);
    assert.equal(j.ok, true);
    assert.equal(j.written, 2);
    const file = join(c.dir, 'app-doctor', 'logs.jsonl');
    assert.ok(existsSync(file), '日志文件应存在');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    const first = JSON.parse(lines[0]);
    assert.equal(first.kind, 'js.error');
    assert.equal(first.deviceId, 'dev-test1');
    assert.equal(first.error.stack, 'at x');
    assert.equal(first.ua, 'test-agent');
  } finally { c.cleanup(); }
});

test('查询端点：需要会话（无会话 401）；有会话按 limit/level 过滤', async () => {
  const c = makeCtx();
  try {
    // 无会话 → 401
    const mwNoAuth = createServerPart({ dataDir: c.dir, getSession: () => null });
    const blocked = await new Promise((resolveRes) => {
      mwNoAuth({ url: '/api/app-doctor/logs', method: 'GET', headers: {}, on() {} }, {
        code: 0, body: '', writeHead(cc) { this.code = cc; }, end(b) { this.body = b; resolveRes(this); },
      }, () => resolveRes(null));
    });
    assert.ok(blocked, '无会话应短路返回');
    assert.equal(blocked.code, 401);

    // 写入 3 条不同级别
    await c.call('POST', '/api/app-doctor/report', JSON.stringify({
      entries: [
        { kind: 'js.error', level: 'error', msg: 'e1' },
        { kind: 'net.sse', level: 'warn', msg: 'w1' },
        { kind: 'lifecycle', level: 'info', msg: 'i1' },
      ],
    }));
    const all = JSON.parse((await c.call('GET', '/api/app-doctor/logs?limit=10')).body);
    assert.equal(all.ok, true);
    assert.equal(all.logs.length, 3);
    // 新→旧
    assert.equal(all.logs[0].msg, 'i1');
    const errs = JSON.parse((await c.call('GET', '/api/app-doctor/logs?level=error')).body);
    assert.equal(errs.logs.length, 1);
    assert.equal(errs.logs[0].msg, 'e1');
  } finally { c.cleanup(); }
});

test('stats 端点：按级别/类别聚合，24h 计数', async () => {
  const c = makeCtx();
  try {
    await c.call('POST', '/api/app-doctor/report', JSON.stringify({
      entries: [
        { kind: 'js.error', level: 'error', msg: 'a' },
        { kind: 'js.error', level: 'error', msg: 'b' },
        { kind: 'perf.sample', level: 'debug', msg: 'c' },
      ],
    }));
    const res = JSON.parse((await c.call('GET', '/api/app-doctor/stats')).body);
    assert.equal(res.ok, true);
    assert.equal(res.stats.total, 3);
    assert.equal(res.stats.byLevel.error, 2);
    assert.equal(res.stats.byKind['js.error'], 2);
    assert.equal(res.stats.last24h, 3);
  } finally { c.cleanup(); }
});

test('sanitizeEntry：白名单清洗、超长截断、非法 kind/level 归一、空条目拒绝', () => {
  const ok = sanitizeEntry({ kind: 'js.error', level: 'error', msg: 'x'.repeat(900), error: { message: 'm', stack: 's'.repeat(2000) } });
  assert.ok(ok);
  assert.equal(ok.msg.length, 400);
  assert.equal(ok.error.stack.length, 1200);
  const norm = sanitizeEntry({ kind: 'hack', level: 'loud', msg: 'y', deviceId: 'd'.repeat(100) });
  assert.equal(norm.kind, 'custom');
  assert.equal(norm.level, 'info');
  assert.equal(norm.deviceId.length, 64);
  assert.equal(sanitizeEntry({ msg: '' }), null, '无 msg/error/data 应拒绝');
  assert.equal(sanitizeEntry(null), null);
  assert.equal(sanitizeEntry('str'), null);
});

test('批量上限与坏 JSON：>64 条截断；非法 body 400', async () => {
  const c = makeCtx();
  try {
    const many = Array.from({ length: 100 }, (_, i) => ({ kind: 'custom', level: 'info', msg: `m${i}` }));
    const res = JSON.parse((await c.call('POST', '/api/app-doctor/report', JSON.stringify({ entries: many }))).body);
    assert.equal(res.written, 64);
    const bad = await c.call('POST', '/api/app-doctor/report', 'not-json');
    assert.equal(bad.code, 400);
  } finally { c.cleanup(); }
});

test('clear 端点：清空后 logs 为空、stats 归零', async () => {
  const c = makeCtx();
  try {
    await c.call('POST', '/api/app-doctor/report', JSON.stringify({ entries: [{ kind: 'custom', level: 'info', msg: 'x' }] }));
    const cleared = JSON.parse((await c.call('POST', '/api/app-doctor/clear')).body);
    assert.equal(cleared.ok, true);
    const logs = JSON.parse((await c.call('GET', '/api/app-doctor/logs')).body);
    assert.equal(logs.logs.length, 0);
    const st = JSON.parse((await c.call('GET', '/api/app-doctor/stats')).body);
    assert.equal(st.stats.total, 0);
  } finally { c.cleanup(); }
});

test('无关路径放行（next 透传）与 PLITE_APP_DOCTOR=0 禁用', async () => {
  const c = makeCtx();
  try {
    const passed = await c.call('GET', '/api/other/path');
    assert.equal(passed, null, '无关路径应调 next');
  } finally { c.cleanup(); }
  // 禁用开关
  const old = process.env.PLITE_APP_DOCTOR;
  process.env.PLITE_APP_DOCTOR = '0';
  try {
    const dir = mkdtempSync(join(tmpdir(), 'app-doctor-off-'));
    const mw = createServerPart({ dataDir: dir, getSession: () => ({ user: 'root' }) });
    const out = await new Promise((resolveRes) => {
      mw({ url: '/api/app-doctor/stats', method: 'GET', headers: {}, on() {} }, {
        code: 0, writeHead() {}, end() { resolveRes('passed'); },
      }, () => resolveRes('next'));
    });
    assert.equal(out, 'next', '禁用时应放行给下游');
    rmSync(dir, { recursive: true, force: true });
  } finally {
    if (old === undefined) delete process.env.PLITE_APP_DOCTOR; else process.env.PLITE_APP_DOCTOR = old;
  }
});
