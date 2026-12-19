/**
 * files-write-edit-crlf.test.mjs —— edit 行尾归一化回归（2026-11-30）：
 *   仓库文件多为 CRLF，模型发出的 old_string/new_string 是 LF，严格字节匹配 0 命中（实测高发）。
 *   契约：匹配与替换按 LF 归一化口径计数；写回按文件原行尾还原（CRLF 文件保 CRLF）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerPart } from '../plugins/agent-files/server.mjs';

async function makeHarness() {
  const dataDir = mkdtempSync(join(tmpdir(), 'plite-fw-crlf-'));
  const ws = join(dataDir, 'workspace');
  const mw = createServerPart({ getSession: () => ({ user: { name: 'tester' } }), dataDir, workspaceDir: ws });
  const call = async (args) => {
    const res = { code: 0, body: '', writeHead(c) { this.code = c; return this; }, end(b) { this.body = b ?? ''; } };
    const body = Buffer.from(JSON.stringify(args));
    await mw(
      { url: '/api/files-write/exec', method: 'POST', headers: {}, on(ev, cb) { if (ev === 'data' && body.length) cb(body); if (ev === 'end') cb(); return this; } },
      res,
      () => {},
    );
    try { return { status: res.code, json: JSON.parse(res.body) }; } catch { return { status: res.code, json: null }; }
  };
  return { call, dataDir };
}

test('edit：LF old_string 能匹配 CRLF 文件，且写回保持 CRLF', async () => {
  const h = await makeHarness();
  try {
    const file = join(h.dataDir, 'workspace', 'crlf.js');
    writeFileSync(file, 'const a = 1;\r\nfunction f() {\r\n  return a;\r\n}\r\n', 'utf8');
    const r = await h.call({ action: 'edit', path: file, old_string: 'function f() {\n  return a;\n}', new_string: 'function f() {\n  return a + 1;\n}' });
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal(r.json.ok, true);
    const after = readFileSync(file, 'utf8');
    assert.ok(after.includes('return a + 1;'), '替换内容应写入');
    assert.ok(after.includes('\r\n'), 'CRLF 行尾应保持');
    assert.ok(!after.includes('return a;\r'), '旧内容应被替换');
  } finally { rmSync(h.dataDir, { recursive: true, force: true }); }
});

test('edit：LF 文件 + LF old_string 不回归', async () => {
  const h = await makeHarness();
  try {
    const file = join(h.dataDir, 'workspace', 'lf.js');
    writeFileSync(file, 'const a = 1;\nfunction f() {\n  return a;\n}\n', 'utf8');
    const r = await h.call({ action: 'edit', path: file, old_string: 'return a;', new_string: 'return a + 1;' });
    assert.equal(r.status, 200, JSON.stringify(r));
    const after = readFileSync(file, 'utf8');
    assert.ok(after.includes('return a + 1;'));
    assert.ok(!after.includes('\r'), 'LF 文件不应被引入 CR');
  } finally { rmSync(h.dataDir, { recursive: true, force: true }); }
});

test('edit：old_string 含 CRLF 也能匹配 LF 文件（反向兼容）', async () => {
  const h = await makeHarness();
  try {
    const file = join(h.dataDir, 'workspace', 'lf2.js');
    writeFileSync(file, 'const a = 1;\nfunction f() {\n  return a;\n}\n', 'utf8');
    const r = await h.call({ action: 'edit', path: file, old_string: 'function f() {\r\n  return a;\r\n}', new_string: 'function g() {\r\n  return a;\r\n}' });
    assert.equal(r.status, 200, JSON.stringify(r));
    const after = readFileSync(file, 'utf8');
    assert.ok(after.includes('function g()'), '反向（CRLF old 匹配 LF 文件）也应命中');
    assert.ok(!after.includes('\r'), 'LF 文件写回应保持 LF');
  } finally { rmSync(h.dataDir, { recursive: true, force: true }); }
});
