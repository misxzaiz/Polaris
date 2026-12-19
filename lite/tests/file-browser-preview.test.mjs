/**
 * /api/fs/preview-raw 端点测试（file-browser 预览/编辑改造 P1）：
 * - 正常文本文件 200 + 原始文本 + CSP sandbox 响应头（双层硬边界，同 html-preview）；
 * - 路径围栏：根外路径 403、数据目录禁区 403；
 * - 未知根 400、目录 400、无会话 401。
 *
 * 中间件直调模式（同 fs-grep.test.mjs，不起真 HTTP 服务）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerPart } from '../plugins/file-browser/server.mjs';

function env() {
  const root = mkdtempSync(join(tmpdir(), 'fsprev-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# hello\n\nbody text\n');
  writeFileSync(join(repo, 'demo.html'), '<h2>sandbox me</h2>\n');
  writeFileSync(join(dataDir, 'workspace-roots.json'), JSON.stringify({ roots: [{ id: 'r-t', path: repo }] }));

  const mw = createServerPart({
    dataDir,
    getSession: () => ({ user: { name: 'tester' } }),
    verifyTempToken: () => false,
  });
  const call = (url) => new Promise((doneResolve) => {
    const headers = {};
    const res = {
      code: 0, body: '', headers: null,
      writeHead(c, h) { this.code = c; this.headers = h ?? null; return this; },
      end(b) { this.body = b ?? ''; doneResolve({ status: this.code, body: this.body, headers: this.headers }); },
      on() { return this; },
    };
    mw({ url, method: 'GET', headers, socket: {}, on(ev, cb) { if (ev === 'end') cb(); return this; } }, res, () => {});
  });
  return { root, repo, dataDir, call };
}

test('preview-raw: 正常文件 200 + 原始文本 + CSP sandbox 头', async () => {
  const e = env();
  const r = await e.call(`/api/fs/preview-raw?rootId=r-t&path=${encodeURIComponent('README.md')}`);
  assert.equal(r.status, 200);
  assert.equal(r.body, '# hello\n\nbody text\n');
  assert.ok(r.headers, '应写响应头');
  assert.match(String(r.headers['Content-Security-Policy'] ?? ''), /sandbox/, '必须带 CSP sandbox 头');
  assert.equal(r.headers['X-Content-Type-Options'], 'nosniff');
});

test('preview-raw: html 文件同样返回原始文本（前端 iframe 沙箱渲染）', async () => {
  const e = env();
  const r = await e.call(`/api/fs/preview-raw?rootId=r-t&path=${encodeURIComponent('demo.html')}`);
  assert.equal(r.status, 200);
  assert.ok(r.body.includes('<h2>sandbox me</h2>'));
  assert.match(String(r.headers['Content-Security-Policy'] ?? ''), /sandbox/);
});

test('preview-raw: L0 漫游与 /api/fs/read 同口径——根外非禁区可读，dataDir 禁区 403', async () => {
  const e = env();
  // 既有安全模型（docs/fs-tree-analysis.md §3.1）：L0 会话漫游=登录后可读任意非禁区目录。
  // preview-raw 复用同一 safeAbs，必须与 /api/fs/read 同判——根外非禁区 200。
  const outside = join(e.root, 'outside.txt');
  writeFileSync(outside, 'roamable');
  const rRoam = await e.call(`/api/fs/preview-raw?path=${encodeURIComponent(outside)}`);
  assert.equal(rRoam.status, 200);
  const rRead = await e.call(`/api/fs/read?path=${encodeURIComponent(outside)}`);
  assert.equal(rRead.status, 200, '与 /api/fs/read 同口径');
  // dataDir 是禁区（builtin workspace 除外）：硬拒
  const rZone = await e.call(`/api/fs/preview-raw?path=${encodeURIComponent(join(e.dataDir, 'workspace-roots.json'))}`);
  assert.equal(rZone.status, 403);
});

test('preview-raw: 围栏——数据目录禁区 403', async () => {
  const e = env();
  const r = await e.call(`/api/fs/preview-raw?path=${encodeURIComponent(join(e.dataDir, 'workspace-roots.json'))}`);
  assert.equal(r.status, 403);
});

test('preview-raw: 目录 400、未知根 400', async () => {
  const e = env();
  const rDir = await e.call(`/api/fs/preview-raw?rootId=r-t&path=${encodeURIComponent('.')}`);
  assert.equal(rDir.status, 400);
  const rRoot = await e.call(`/api/fs/preview-raw?rootId=r-none&path=${encodeURIComponent('README.md')}`);
  assert.equal(rRoot.status, 400);
});

test('preview-raw: 无会话 401', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fsprev2-'));
  const mw = createServerPart({ dataDir: join(root, 'd'), getSession: () => null, verifyTempToken: () => false });
  const res = { code: 0, body: '', writeHead(c) { this.code = c; return this; }, end() {}, on() { return this; } };
  await mw({ url: '/api/fs/preview-raw?path=x', method: 'GET', headers: {}, socket: {}, on(ev, cb) { if (ev === 'end') cb(); return this; } }, res, () => {});
  assert.equal(res.code, 401);
});
