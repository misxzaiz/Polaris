/**
 * mcp-register.test.mjs —— MCP 注册规范化（P3）：
 *   1. 静态校验：空 args 拒绝、Windows 裸 npx 拒绝、脚本路径不存在拒绝
 *   2. probe 端点：真子进程握手成功返回 {ok:true,title,tools}；坏配置静态拒绝
 *   3. 注册即验证：握手失败的配置不入库（mcp-servers.json 不落盘）
 *   4. description/title 字段透传到 GET 列表
 *
 * 测法：不起完整 server，直接用 createServerPart 挂临时 HTTP 端口打真实请求。
 *   握手用真实 node 子进程扮演 MCP server（与 mcp-bridge.test.mjs 同款 FAKE_SERVER）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerPart } from '../plugins/mcp-bridge/server.mjs';

const FAKE_SERVER = `
let buf = '';
const NL = '\\n';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf(NL)) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.method === 'initialize') {
      send({ id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-everything', title: 'Fake Everything Server', version: '0' } } });
    } else if (m.method === 'tools/list') {
      send({ id: m.id, result: { tools: [{ name: 'echo', description: '回显' }] } });
    }
  }
});
function send(o) { process.stdout.write(JSON.stringify(o) + NL); }
`;

async function makeHarness() {
  const dataDir = mkdtempSync(join(tmpdir(), 'plite-mcp-reg-'));
  const serverPath = join(dataDir, 'fake-server.cjs');
  writeFileSync(serverPath, FAKE_SERVER);
  const mw = createServerPart({ getSession: () => ({ user: { name: 'tester' } }), dataDir });
  const call = async (path, body) => {
    const chunks = [Buffer.from(JSON.stringify(body ?? {}))];
    const res = {
      code: 0, body: '',
      writeHead(c) { this.code = c; return this; },
      end(b) { this.body = b ?? ''; },
    };
    await mw(
      {
        url: path, method: 'POST', headers: {},
        on(ev, cb) { if (ev === 'data' && chunks.length) cb(chunks.shift()); if (ev === 'end') cb(); return this; },
      },
      res,
      () => {},
    );
    let json = null;
    try { json = JSON.parse(res.body); } catch { /* body 非预留 JSON 时置空 */ }
    return { status: res.code, json };
  };
  const get = async (path) => {
    const res = {
      code: 0, body: '',
      writeHead(c) { this.code = c; return this; },
      end(b) { this.body = b ?? ''; },
    };
    await mw(
      { url: path, method: 'GET', headers: {}, on() { return this; } },
      res,
      () => {},
    );
    let json = null;
    try { json = JSON.parse(res.body); } catch { /* 同上 */ }
    return { status: res.code, json };
  };
  return { call, get, dataDir, serverPath };
}

test('静态校验：空 args 拒绝', async () => {
  const h = await makeHarness();
  try {
    const r = await h.call('/api/mcp/servers', { name: 'empty-args', command: 'node', args: [] });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /args/);
  } finally { rmSync(h.dataDir, { recursive: true, force: true }); }
});

test('静态校验：Windows 裸 npx 拒绝并给修复话术', async () => {
  const h = await makeHarness();
  try {
    const r = await h.call('/api/mcp/servers', { name: 'bad-npx', command: 'npx', args: ['@some/pkg'] });
    if (process.platform === 'win32') {
      assert.equal(r.status, 400);
      assert.match(r.json.error, /\.cmd/);
    } else {
      assert.ok(r.status === 400 || r.status === 200); // 非 Windows 无此拦截，保持可移植
    }
  } finally { rmSync(h.dataDir, { recursive: true, force: true }); }
});

test('静态校验：脚本路径不存在拒绝', async () => {
  const h = await makeHarness();
  try {
    const r = await h.call('/api/mcp/servers', { name: 'bad-path', command: 'node', args: ['D:/nonexistent/no-such.cjs'] });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /脚本文件不存在|no-such/);
  } finally { rmSync(h.dataDir, { recursive: true, force: true }); }
});

test('probe 端点：真子进程握手成功返回 title/tools', async () => {
  const h = await makeHarness();
  try {
    const r = await h.call('/api/mcp/servers/probe', { command: process.execPath, args: [h.serverPath] });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.title, 'Fake Everything Server');
    assert.ok(r.json.tools === 1, `tools=${r.json.tools}`);
  } finally { rmSync(h.dataDir, { recursive: true, force: true }); }
});

test('probe 端点：坏命令返回 ok:false 且不落盘', async () => {
  const h = await makeHarness();
  try {
    // spawn 必失败：不存在的可执行
    const r = await h.call('/api/mcp/servers/probe', { command: 'no-such-exe-xyz', args: ['whatever'] });
    assert.equal(r.status, 200); // probe 恒 200，body 里带 ok:false
    assert.equal(r.json.ok, false);
    assert.ok(r.json.error);
    const cfgPath = join(h.dataDir, 'mcp-servers.json');
    assert.ok(!existsSync(cfgPath), 'probe 不应落盘');
  } finally { rmSync(h.dataDir, { recursive: true, force: true }); }
});

test('注册即验证：握手失败的配置不入库', async () => {
  const h = await makeHarness();
  try {
    // 命令存在但立即退出 → 握手失败（子进程提前退出路径）
    const r = await h.call('/api/mcp/servers', { name: 'will-fail', command: process.execPath, args: ['-e', 'process.exit(1)'] });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /试启动握手失败/);
    const cfgPath = join(h.dataDir, 'mcp-servers.json');
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      assert.ok(!cfg.servers?.['will-fail'], '失败配置不应入库');
    }
  } finally { rmSync(h.dataDir, { recursive: true, force: true }); }
});

test('注册成功：description 入库并透传到列表', async () => {
  const h = await makeHarness();
  try {
    const r = await h.call('/api/mcp/servers', {
      name: 'demo-ok', command: process.execPath, args: [h.serverPath],
      description: '测试用途的 demo MCP server',
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.title, 'Fake Everything Server');
    assert.equal(r.json.tools, 1);
    const list = await h.get('/api/mcp/servers');
    const found = list.json.servers.find((s) => s.name === 'demo-ok');
    assert.ok(found, '列表应包含 demo-ok');
    assert.equal(found.description, '测试用途的 demo MCP server');
    assert.equal(found.title, 'Fake Everything Server');
  } finally { rmSync(h.dataDir, { recursive: true, force: true }); }
});
