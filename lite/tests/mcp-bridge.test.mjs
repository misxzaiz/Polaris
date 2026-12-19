/**
 * mcp-bridge server 半边测试：配置仓库 CRUD / 工具聚合 / 真子进程 MCP 调用 / 门控 / CLI 透传数据。
 *
 * 用一个真实 node 子进程扮演 MCP server（NDJSON JSON-RPC 2.0，协议 2024-11-05）——
 * 对应方案 PoC V3 的固化回归。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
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
      send({ id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } });
    } else if (m.method === 'notifications/initialized') {
      // no reply
    } else if (m.method === 'tools/list') {
      send({ id: m.id, result: { tools: [
        { name: 'echo', description: '回声工具', inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] } },
        { name: 'fail', description: '总是失败', inputSchema: { type: 'object', properties: {} } },
      ] } });
    } else if (m.method === 'tools/call') {
      if (m.params.name === 'fail') send({ id: m.id, result: { content: [{ type: 'text', text: '故意的错误' }], isError: true } });
      else send({ id: m.id, result: { content: [{ type: 'text', text: 'ECHO:' + ((m.params.arguments || {}).msg ?? '') }] } });
    } else if (m.id !== undefined) {
      send({ id: m.id, error: { code: -32601, message: 'nope' } });
    }
  }
});
function send(o) { process.stdout.write(JSON.stringify(o) + NL); }
`;

function tempEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'plite-mcp-'));
  const dataDir = join(root, 'data');
  const ws = join(root, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(dataDir, 'workspace-state.json'), JSON.stringify({ activeRootPath: ws }));
  const serverPath = join(root, 'fake-mcp-server.cjs');
  writeFileSync(serverPath, FAKE_SERVER);
  t.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ } });

  const mw = createServerPart({ getSession: () => ({ user: { name: 'tester' } }), dataDir });
  const call = async (path, body) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const res = {
      code: 0, body: '',
      writeHead(c) { this.code = c; return this; },
      end(b) { this.body = b ?? ''; },
    };
    await mw(
      {
        url: path, method: body === undefined ? 'GET' : 'POST', headers: {},
        on(ev, cb) { if (ev === 'data' && chunks.length) cb(chunks.shift()); if (ev === 'end') cb(); return this; },
      },
      res,
      () => {},
    );
    let json = null;
    try { json = JSON.parse(res.body); } catch { /* 非 JSON */ }
    return { status: res.code, json };
  };
  const addedServers = [];
  const callTracked = async (path, body) => {
    if (path === '/api/mcp/servers' && body && body.name) addedServers.push(body.name);
    return call(path, body);
  };
  // 测试结束时移除 server（会 kill 掉 MCP 子进程），否则子进程存活导致 node:test 挂起
  t.after(async () => {
    for (const name of addedServers) {
      try { await call('/api/mcp/servers/remove', { name }); } catch { /* 忽略 */ }
    }
  });
  return { root, dataDir, ws, serverPath, call: callTracked };
}

test('mcp: 配置 CRUD + 真子进程 tools 聚合（mcp__server__tool 命名）', async (t) => {
  const { dataDir, serverPath, call } = tempEnv(t);
  const add = await call('/api/mcp/servers', { name: 'fake', command: process.execPath, args: [serverPath] });
  assert.equal(add.json.ok, true);
  assert.ok(existsSync(join(dataDir, 'mcp-servers.json')), '原生配置应落盘');

  const tools = await call('/api/mcp/tools');
  assert.equal(tools.status, 200);
  const names = tools.json.tools.map((x) => x.name);
  assert.deepEqual(names, ['mcp__fake__echo', 'mcp__fake__fail']);
  assert.equal(tools.json.tools[0].cap, 'cap.tool.mcp');
  assert.equal(tools.json.tools[0].danger, 'execute');
  assert.deepEqual(tools.json.tools[0].parameters.required, ['msg'], 'inputSchema 应原样透传');
});

test('mcp: 真子进程 tools/call 往返（含中文）+ isError 传导', async (t) => {
  const { serverPath, call } = tempEnv(t);
  await call('/api/mcp/servers', { name: 'fake', command: process.execPath, args: [serverPath] });

  const ok = await call('/api/mcp/call', { name: 'mcp__fake__echo', arguments: { msg: '你好 mcp' } });
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.stdout, 'ECHO:你好 mcp');

  const bad = await call('/api/mcp/call', { name: 'mcp__fake__fail', arguments: {} });
  assert.equal(bad.json.ok, false);
  assert.match(String(bad.json.error), /故意的错误/);
});

test('mcp: per-tool 门控 + active 端点（CLI 引擎透传形态）', async (t) => {
  const { serverPath, call, dataDir } = tempEnv(t);
  await call('/api/mcp/servers', { name: 'fake', command: process.execPath, args: [serverPath] });

  await call('/api/mcp/gate', { tool: 'mcp__fake__fail', enabled: false });
  const tools = await call('/api/mcp/tools');
  const names = tools.json.tools.map((x) => x.name);
  assert.ok(!names.includes('mcp__fake__fail'), '被门控工具不应出现');
  assert.ok(names.includes('mcp__fake__echo'));

  const active = await call('/api/mcp/active');
  assert.deepEqual(active.json.mcpServers, [{ server_name: 'fake', command: process.execPath, args: [serverPath] }]);

  // 非法名拒绝
  const badName = await call('/api/mcp/servers', { name: 'bad name!', command: 'node' });
  assert.equal(badName.status, 400);
  assert.ok(existsSync(join(dataDir, 'mcp-audit.log')), '审计应落盘');
});

test('mcp: PLITE_MCP=0 整体旁路', async (t) => {
  process.env.PLITE_MCP = '0';
  try {
    const mw = createServerPart({ getSession: () => ({ user: { name: 't' } }), dataDir: join(tmpdir(), 'mcp-off') });
    const res = { code: 0, body: '', writeHead(c) { this.code = c; return this; }, end(b) { this.body = b ?? ''; } };
    let nextCalled = false;
    await mw({ url: '/api/mcp/servers', method: 'GET', headers: {}, on() { return this; } }, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true, '禁用时应 next() 旁路');
  } finally {
    delete process.env.PLITE_MCP;
  }
});

test('mcp: upsert 覆盖更新使旧 client 失效（改配置后工具表即时更新）', async (t) => {
  const { serverPath, call } = tempEnv(t);
  await call('/api/mcp/servers', { name: 'fake', command: process.execPath, args: [serverPath] });
  let tools = await call('/api/mcp/tools');
  assert.ok(tools.json.tools.some((x) => x.name === 'mcp__fake__echo'), '首次应拉到 echo');

  // 覆盖更新（同名换脚本）→ 旧 client 被杀，工具表按新配置重建
  const up = await call('/api/mcp/servers', { name: 'fake', command: process.execPath, args: [serverPath, '--flag'] });
  assert.equal(up.json.ok, true);
  assert.equal(up.json.name, 'fake', '回执应带最终生效名');
  tools = await call('/api/mcp/tools');
  assert.ok(tools.json.tools.some((x) => x.name === 'mcp__fake__echo'), '更新后工具表应恢复');
});

test('mcp: 脚本路径不存在 → 400 拒绝（可行动错误），不产生僵尸配置', async (t) => {
  const { call, dataDir } = tempEnv(t);
  const bad = await call('/api/mcp/servers', { name: 'ghost', command: 'node', args: ['D:/nonexistent/no-such.cjs'] });
  assert.equal(bad.status, 400);
  assert.match(String(bad.json.error), /不存在/);
  // 坏路径被拒绝时不落盘：要么没有配置文件，要么没有 ghost 条目
  const cfgPath = join(dataDir, 'mcp-servers.json');
  if (existsSync(cfgPath)) {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.ok(!cfg.servers.ghost, '坏路径不应落盘');
  }
});

test('mcp: 漏 name 自动补名并在回执回显（autoNamed）', async (t) => {
  const { serverPath, call } = tempEnv(t);
  const r = await call('/api/mcp/servers', { command: process.execPath, args: [serverPath] });
  assert.equal(r.json.ok, true);
  assert.match(r.json.name, /^mcp-/, '自动补名应回显');
  assert.equal(r.json.autoNamed, true);
});

test('mcp: 连续 3 次启动失败自动禁用（僵尸 server 不再拖慢聚合）', async (t) => {
  const { call, dataDir, root } = tempEnv(t);
  // 造一个「能通过路径校验、但启动即退」的脚本（不是缺文件——那会在登记时被 400 拒绝）
  const deadPath = join(root, 'dead-server.cjs');
  writeFileSync(deadPath, 'process.exit(1);\n');
  // 注册即验证（P3）下，握手失败的配置会被拒绝入库——用 skipProbe 绕过以保留本用例对「连续失败自动禁用」机制的覆盖
  await call('/api/mcp/servers', { name: 'dead', command: process.execPath, args: [deadPath], skipProbe: true });
  // 连续 3 次 tools 聚合失败 → 自动禁用
  for (let i = 0; i < 3; i += 1) await call('/api/mcp/tools');
  const cfg = JSON.parse(readFileSync(join(dataDir, 'mcp-servers.json'), 'utf8'));
  assert.equal(cfg.servers.dead.enabled, false, '连续失败 3 次应自动禁用');
  assert.ok(cfg.servers.dead.lastError, '应记录 lastError');
  // 第 4 次聚合：已禁用的 server 不再尝试（不再产生失败）
  const tools = await call('/api/mcp/tools');
  assert.ok(!tools.json.tools.some((x) => x.name.startsWith('mcp__dead__')));
});

// ===== http 传输支持（JSON-RPC over HTTP） =====
function startHttpMcpServer(t) {
  // 极简 MCP-over-HTTP server：POST /mcp 收 JSON-RPC 请求，返回 JSON 响应。
  const tools = [
    { name: 'httpEcho', description: 'http 回声', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } },
    { name: 'httpFail', description: '总是失败', inputSchema: { type: 'object', properties: {} } },
  ];
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      // 每个响应后销毁连接，避免 --test-force-exit 时悬挂 handle 触发 libuv 断言
      res.on('finish', () => { try { req.socket.destroy(); } catch { /* 忽略 */ } });
      let msg;
      try { msg = JSON.parse(b); } catch { res.writeHead(400).end('bad json'); return; }
      if (msg.method === 'initialize') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'http-fake', version: '0' } } }));
      } else if (msg.method === 'notifications/initialized') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', result: null }));
      } else if (msg.method === 'tools/list') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }));
      } else if (msg.method === 'tools/call') {
        const r = msg.params.name === 'httpFail'
          ? { content: [{ type: 'text', text: 'http 故意失败' }], isError: true }
          : { content: [{ type: 'text', text: 'HTTP_ECHO:' + ((msg.params.arguments || {}).msg ?? '') }] };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: r }));
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } }));
      }
    });
  });
  srv.unref(); // 不因 server 存活阻止进程退出（配合 --test-force-exit）
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

test('mcp: http 型 server 登记 + tools 聚合 + 调用 + active 排除', async (t) => {
  const { url, close } = await startHttpMcpServer(t);
  const { call, dataDir } = tempEnv(t);

  // 静态校验：http 型缺 url → 400
  const noUrl = await call('/api/mcp/servers', { name: 'h', transport: 'http' });
  assert.equal(noUrl.status, 400);
  assert.match(String(noUrl.json.error), /url/);

  // 登记 http server（probe 走 fetch 握手）
  const add = await call('/api/mcp/servers', { name: 'hhttp', transport: 'http', url, description: 'http test' });
  assert.equal(add.json.ok, true, String(add.json.error ?? ''));
  assert.equal(add.json.transport, 'http');
  assert.ok(existsSync(join(dataDir, 'mcp-servers.json')));

  // tools 聚合：http server 工具以 mcp__hhttp__* 出现
  const tools = await call('/api/mcp/tools');
  const names = tools.json.tools.map((x) => x.name);
  assert.deepEqual(names.sort(), ['mcp__hhttp__httpEcho', 'mcp__hhttp__httpFail'].sort());

  // 调用往返
  const ok = await call('/api/mcp/call', { name: 'mcp__hhttp__httpEcho', arguments: { msg: 'hello-http' } });
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.stdout, 'HTTP_ECHO:hello-http');

  // isError 传导
  const bad = await call('/api/mcp/call', { name: 'mcp__hhttp__httpFail', arguments: {} });
  assert.equal(bad.json.ok, false);
  assert.match(String(bad.json.error), /http 故意失败/);

  // active（CLI 引擎透传）应排除 http 型
  const active = await call('/api/mcp/active');
  assert.ok(!active.json.mcpServers.some((s) => s.server_name === 'hhttp'), 'http 型不应透传给 CLI 引擎');

  await close();
});

test('mcp: http 型 url 非法 → 400 拒绝', async (t) => {
  const { call } = tempEnv(t);
  const bad = await call('/api/mcp/servers', { name: 'badhttp', transport: 'http', url: 'not-a-url' });
  assert.equal(bad.status, 400);
});
