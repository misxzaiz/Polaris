import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerPart } from '../plugins/companion-bridge/server.mjs';
import { createServerAdapterRegistry } from '../server/adapter-registry.mjs';

function startTestServer(middleware) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      void middleware(req, res, () => {
        res.writeHead(404);
        res.end('not found');
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({ srv, port });
    });
  });
}

function reqJson(port, method, path, opts = {}) {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        agent: false,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c.toString('utf8'); });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch { /* ignore */ }
          resolve({ status: res.statusCode, headers: res.headers, json, raw });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('W2-L1: Polaris Link v1 6位配对码换票、一次性防重放、Companion ping/fs 与 Ticket 消费', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plite-link-'));
  const registry = createServerAdapterRegistry();
  const middleware = createServerPart({
    dataDir: dir,
    getSession: (req) => (req.headers.cookie === 'admin=1' ? { user: 'owner' } : null),
    verifyTempToken: () => false,
    registry,
  });
  const { srv, port } = await startTestServer(middleware);

  try {
    // 1. 未登录生成配对码应 401
    const r0 = await reqJson(port, 'POST', '/api/link/pair-code');
    assert.equal(r0.status, 401);

    // 2. 管理员生成 6 位配对码
    const r1 = await reqJson(port, 'POST', '/api/link/pair-code', { headers: { Cookie: 'admin=1' } });
    assert.equal(r1.status, 200);
    assert.match(r1.json.code, /^\d{6}$/);

    // 3. Phone 用配对码换发持久 Link Bearer
    const r2 = await reqJson(port, 'POST', '/api/link/pair', {
      body: { code: r1.json.code, deviceName: 'Test Phone', platform: 'android' },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers['x-polaris-companion'], '0.2.0');
    assert.equal(r2.json.ok, true);
    assert.equal(r2.json.hostType, 'lite');
    assert.equal(r2.json.apiBase, '/api/companion');
    assert.equal(r2.json.token.length, 64);

    // 4. 配对码二次重放必须 401
    const rReplay = await reqJson(port, 'POST', '/api/link/pair', { body: { code: r1.json.code } });
    assert.equal(rReplay.status, 401);

    // 5. 持 Link Bearer 调用 /api/companion/ping
    const rPing = await reqJson(port, 'GET', '/api/companion/ping', {
      headers: { Authorization: `Bearer ${r2.json.token}` },
    });
    assert.equal(rPing.status, 200);
    assert.equal(rPing.headers['x-polaris-companion'], '0.2.0');
    assert.equal(rPing.json.hostType, 'lite');

    // 6. 换取 30s 一次性 ticket 并验证仅能消费一次
    const rT = await reqJson(port, 'POST', '/api/link/ticket', {
      headers: { Authorization: `Bearer ${r2.json.token}` },
      body: { scope: 'sse' },
    });
    assert.equal(rT.json.ok, true);
    const linkSvc = registry.getService('polaris-link');
    assert.ok(linkSvc.consumeTicket(rT.json.ticket, 'sse'));
    assert.equal(linkSvc.consumeTicket(rT.json.ticket, 'sse'), null);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
