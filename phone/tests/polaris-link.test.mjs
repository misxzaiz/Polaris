import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings } from '../src/core/settings.ts';
import { createComputerClient, pairWithCode } from '../src/core/computer.ts';
import { createPhoneLinkClient, PHONE_LINK_CAPABILITIES } from '../src/core/phone-link-client.ts';

test('W2-P1: normalizeSettings 自动将旧单主机配置迁移到 hosts[] 并保持活跃主机同步', () => {
  const s = normalizeSettings({
    computer: {
      baseUrl: 'http://192.168.1.9:7797',
      token: 'tok-legacy',
      name: '家里电脑',
      workspaces: { app: 'D:/work' },
      defaultWorkspace: 'app',
    },
  });
  assert.equal(s.computer.hosts?.length, 1);
  assert.equal(s.computer.activeHostId, 'host-default');
  assert.equal(s.computer.hosts?.[0].baseUrl, 'http://192.168.1.9:7797');
  assert.equal(s.computer.baseUrl, 'http://192.168.1.9:7797');
  assert.equal(s.computer.apiBase, '/api');

  const multi = normalizeSettings({
    computer: {
      hosts: [
        { id: 'h-desk', name: 'Desktop', hostType: 'desktop', baseUrl: 'http://10.0.0.2:9829', token: 't1' },
        { id: 'h-lite', name: 'Lite Hub', hostType: 'lite', baseUrl: 'http://10.0.0.3:9826', token: 't2', allowPhoneLink: true },
      ],
      activeHostId: 'h-lite',
    },
  });
  assert.equal(multi.computer.hosts?.length, 2);
  assert.equal(multi.computer.baseUrl, 'http://10.0.0.3:9826');
  assert.equal(multi.computer.hostType, 'lite');
  assert.equal(multi.computer.apiBase, '/api/companion');
  assert.equal(multi.computer.allowPhoneLink, true);
});

test('W2-P1: pairWithCode 与 createComputerClient 路由 /api/companion 前缀', async () => {
  const calls = [];
  const relay = async (req) => {
    calls.push(`${req.method ?? 'GET'} ${req.url}`);
    if (req.url.endsWith('/api/link/pair')) {
      return new Response(
        JSON.stringify({
          ok: true,
          deviceId: 'dev_1',
          token: 'a'.repeat(64),
          hostType: 'desktop',
          apiBase: '/api/companion',
          info: { name: 'Polaris Desktop', os: 'windows', version: '0.2.0', shell: 'powershell', caps: { exec: true, read: true, write: true, screenshot: false }, roots: [] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'X-Polaris-Companion': '0.2.0' } },
      );
    }
    if (req.url.endsWith('/api/companion/ping')) {
      return new Response(
        JSON.stringify({ name: 'Polaris Desktop', os: 'windows', version: '0.2.0', shell: 'powershell', caps: { exec: true, read: true, write: true, screenshot: false }, roots: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'X-Polaris-Companion': '0.2.0' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const paired = await pairWithCode('http://10.0.0.2:9829', '123456', relay);
  assert.equal(paired.hostType, 'desktop');
  assert.equal(paired.apiBase, '/api/companion');

  const client = createComputerClient(
    () => ({ baseUrl: 'http://10.0.0.2:9829', token: paired.token, hostType: 'desktop', apiBase: '/api/companion' }),
    relay,
  );
  const info = await client.ping();
  assert.equal(info.name, 'Polaris Desktop');
  assert.ok(calls.includes('GET http://10.0.0.2:9829/api/companion/ping'));
});

test('W2-P2: createPhoneLinkClient 显式授权启动、执行受控命令、拒绝未知动作并支持一键撤权', async () => {
  const posted = [];
  let polled = false;
  const relay = async (req) => {
    if (req.method === 'POST') {
      posted.push({ url: req.url, body: JSON.parse(req.body || '{}') });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (!polled) {
      polled = true;
      return new Response(
        JSON.stringify({
          registered: true,
          commands: [
            { commandId: 'c1', action: 'phone_clipboard', payload: {} },
            { commandId: 'c2', action: 'dangerous_unknown', payload: {} },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ registered: true, commands: [] }), { status: 200 });
  };

  const client = createPhoneLinkClient({
    relay,
    pollIntervalMs: 60_000,
    execute: async (action) => ({ ok: true, data: { action, text: 'hello' } }),
  });

  await client.start({
    baseUrl: 'http://10.0.0.2:9829',
    token: 't',
    hostType: 'desktop',
    deviceId: 'phone-1',
  });
  assert.equal(client.getStatus().consented, true);
  assert.equal(PHONE_LINK_CAPABILITIES.length, 5);

  const res1 = posted.find((p) => p.url.endsWith('/result') && p.body.commandId === 'c1');
  const res2 = posted.find((p) => p.url.endsWith('/result') && p.body.commandId === 'c2');
  assert.equal(res1?.body.ok, true);
  assert.equal(res2?.body.ok, false);

  await client.stop(true);
  assert.equal(client.getStatus().consented, false);
  const revoke = posted.find((p) => p.url.endsWith('/consent') && p.body.allow === false);
  assert.ok(revoke, '关闭时应主动上报 allow:false 撤销授权');
});
