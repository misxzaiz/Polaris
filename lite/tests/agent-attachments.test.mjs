/**
 * agent-runner 附件链路测试（2026-11-30 事故修复回归）：
 * - POST /api/agent/attachments/persist：直连兜底落盘（图片 dataURL / 文本 textContent）
 * - /start 体上限 32MB：超限 400 + start-reject 审计；上限内但 sessionId 非法 → 过解析报 invalid
 *
 * 直接调用 createServerPart（不经宿主装配），临时目录伪造 dataDir。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerPart } from '../plugins/agent-runner/server.mjs';

function tempEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'plite-att-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  t.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ } });

  const mw = createServerPart({ getSession: () => ({ user: { name: 'tester' } }), dataDir });
  const call = async (method, url, body) => {
    const chunks = body ? [Buffer.from(body)] : [];
    const req = {
      url, method, headers: {},
      async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; },
    };
    const res = {
      code: 0, body: '',
      writeHead(c) { this.code = c; return this; },
      end(b) { this.body = b ?? ''; },
    };
    await mw(req, res, () => {});
    let json = null;
    try { json = JSON.parse(res.body); } catch { /* 非 JSON */ }
    return { status: res.code, json };
  };
  return { root, dataDir, call };
}

// 1×1 红色像素 PNG 的 dataURL（真实 data: 前缀形态）
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('attachments/persist：图片 dataURL + 文本 textContent 落盘收件箱，返回绝对路径', async (t) => {
  const { dataDir, call } = tempEnv(t);
  const r = await call('POST', '/api/agent/attachments/persist', JSON.stringify({
    sessionId: 's-test-att',
    attachments: [
      { name: '照片.png', mime: 'image/png', content: PNG_DATA_URL },
      { name: 'notes.txt', mime: 'text/plain', textContent: 'hello inbox' },
    ],
  }));
  assert.equal(r.status, 200);
  assert.equal(r.json?.ok, true);
  assert.equal(r.json.files.length, 2);
  for (const f of r.json.files) {
    assert.match(f.abs, /media[\\/]inbox[\\/]\d{4}-\d{2}[\\/]\d{2}[\\/]/, '落在 inbox/年-月/日/');
    assert.ok(existsSync(f.abs), `文件已落盘：${f.abs}`);
  }
  const pngFile = r.json.files.find((f) => f.mime === 'image/png');
  const pngBuf = readFileSync(pngFile.abs);
  assert.ok(pngBuf.length > 60, 'PNG 解码出真实字节（非 base64 原文）');
  assert.equal(pngBuf.subarray(1, 4).toString('ascii'), 'PNG', 'PNG 魔数正确');
  const txtFile = r.json.files.find((f) => f.mime === 'text/plain');
  assert.equal(readFileSync(txtFile.abs, 'utf8'), 'hello inbox');
  // 审计留痕（channel=fallback）
  const auditLog = readFileSync(join(dataDir, 'agent-runner-audit.log'), 'utf8').trim().split('\n');
  assert.ok(auditLog.some((l) => l.includes('"op":"attachments-persist"') && l.includes('"channel":"fallback"')), '兜底落盘有审计');
});

test('/start 体上限 32MB：上限内过解析（sessionId invalid），超限 400 + start-reject 审计', async (t) => {
  const { dataDir, call } = tempEnv(t);
  // 9MB（旧上限 8MB 会拒；新上限内）→ 走到 sessionId 校验
  const pad9 = 'x'.repeat(9 * 1024 * 1024);
  const r9 = await call('POST', '/api/agent/start', JSON.stringify({ sessionId: 'bad id!', pad: pad9 }));
  assert.equal(r9.status, 400);
  assert.equal(r9.json?.code, 'BAD_REQUEST');
  assert.equal(r9.json?.error, 'sessionId invalid', '9MB 已过 readBody+parse，到 sessionId 校验');
  // 33MB（超新上限）→ readBody 抛错
  const pad33 = 'x'.repeat(33 * 1024 * 1024);
  const r33 = await call('POST', '/api/agent/start', JSON.stringify({ sessionId: 's-x', pad: pad33 }));
  assert.equal(r33.status, 400);
  assert.equal(r33.json?.error, 'bad json', '33MB 被 readBody 上限拒绝');
  const auditLog = readFileSync(join(dataDir, 'agent-runner-audit.log'), 'utf8').trim().split('\n');
  assert.ok(auditLog.some((l) => l.includes('"op":"start-reject"')), '超限拒发有审计留痕');
});

test('attachments/persist：PLITE_AGENT_RUNNER=0（hardOff）下兜底落盘仍可用', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'plite-att-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  t.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  const prev = process.env.PLITE_AGENT_RUNNER;
  process.env.PLITE_AGENT_RUNNER = '0';
  try {
    const mw = createServerPart({ getSession: () => ({ user: { name: 'tester' } }), dataDir });
    const chunks = [Buffer.from(JSON.stringify({ sessionId: 's-hardoff', attachments: [{ name: 'a.txt', mime: 'text/plain', textContent: 'survives hardoff' }] }))];
    const req = { url: '/api/agent/attachments/persist', method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; } };
    const res = { code: 0, body: '', writeHead(c) { this.code = c; return this; }, end(b) { this.body = b ?? ''; } };
    await mw(req, res, () => {});
    const j = JSON.parse(res.body);
    assert.equal(res.code, 200, 'hardOff 不影响兜底落盘');
    assert.equal(j.files.length, 1);
    assert.ok(existsSync(j.files[0].abs));
    // 而 /start 在 hardOff 下仍应 403（编排真被关掉）
    const chunks2 = [Buffer.from(JSON.stringify({ sessionId: 's-hardoff', prompt: 'x' }))];
    const req2 = { url: '/api/agent/start', method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { for (const c of chunks2) yield c; } };
    const res2 = { code: 0, body: '', writeHead(c) { this.code = c; return this; }, end(b) { this.body = b ?? ''; } };
    await mw(req2, res2, () => {});
    assert.equal(res2.code, 403);
  } finally {
    if (prev === undefined) delete process.env.PLITE_AGENT_RUNNER; else process.env.PLITE_AGENT_RUNNER = prev;
  }
});

test('attachments/persist：未登录 401；空附件返回空清单', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'plite-att-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  t.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  const mw = createServerPart({ getSession: () => null, dataDir });
  const res = {
    code: 0, body: '',
    writeHead(c) { this.code = c; return this; },
    end(b) { this.body = b ?? ''; },
  };
  await mw({ url: '/api/agent/attachments/persist', method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { /* no body */ } }, res, () => {});
  assert.equal(res.code, 401);

  const mw2 = createServerPart({ getSession: () => ({ user: { name: 'tester' } }), dataDir });
  const chunks = [Buffer.from(JSON.stringify({ sessionId: 's-empty', attachments: [] }))];
  const req2 = { url: '/api/agent/attachments/persist', method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; } };
  const res2 = { code: 0, body: '', writeHead(c) { this.code = c; return this; }, end(b) { this.body = b ?? ''; } };
  await mw2(req2, res2, () => {});
  const j = JSON.parse(res2.body);
  assert.equal(res2.code, 200);
  assert.deepEqual(j.files, [], '空附件返回空清单');
});
