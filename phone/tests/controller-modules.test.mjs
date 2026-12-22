import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings } from '../src/core/settings.ts';
import { createHostLinkController } from '../src/app/controller/hostLinkController.ts';
import { createSyncController } from '../src/app/controller/syncController.ts';

test('W5-P1: hostLinkController 多主机切换、配对与删除不影响公开接口', async () => {
  let settings = normalizeSettings({});
  let refreshed = 0;
  const host = {
    getSettings: () => settings,
    updateSettings: (patch) => {
      settings = normalizeSettings({ ...settings, ...patch });
    },
    relay: async (req) => {
      if (req.url.endsWith('/api/link/pair')) {
        return new Response(
          JSON.stringify({
            ok: true,
            deviceId: 'dev_lite',
            token: 'b'.repeat(64),
            hostType: 'lite',
            apiBase: '/api/companion',
            info: { name: 'Lite Hub', os: 'linux', version: '0.2.0', shell: 'sh', caps: { exec: true, read: true, write: true, screenshot: false }, roots: [] },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    toast: () => {},
    refreshCaps: async () => { refreshed++; },
  };

  const ctrl = createHostLinkController(host, {
    deviceId: 'phone-unit',
    executePhoneAction: async () => ({ ok: true }),
  });

  const p = await ctrl.pairHost('10.0.0.5:9826', '654321');
  assert.equal(p.hostType, 'lite');
  assert.equal(ctrl.listHosts().length, 1);
  assert.equal(refreshed, 1);
  assert.equal(ctrl.removeHost(p.id), true);
  assert.equal(ctrl.listHosts().length, 0);
});

test('W5-P1: syncController 记忆同步严守 secret 绝不出端与空端防覆盖红线', async () => {
  let sentBody = null;
  const settings = normalizeSettings({
    computer: {
      hosts: [{ id: 'h1', name: 'Lite', hostType: 'lite', baseUrl: 'http://10.0.0.5:9826', token: 'tok' }],
      activeHostId: 'h1',
    },
  });
  const sync = createSyncController({
    getSettings: () => settings,
    updateSettings: () => {},
    relay: async (req) => {
      sentBody = JSON.parse(req.body || '{}');
      return new Response(
        JSON.stringify({
          ok: true,
          items: [{ id: 'remote1', kind: 'fact', text: '使用 pnpm', updatedAt: 500 }],
        }),
        { status: 200 },
      );
    },
    toast: () => {},
    refreshCaps: async () => {},
  });

  const merged = await sync.syncMemories([
    { id: 'loc1', kind: 'preference', scope: 'global', text: '简洁回答', status: 'active', updatedAt: 200, createdAt: 100, deletedAt: null, entities: [], confidence: 0.9 },
    { id: 'sec1', kind: 'secret', scope: 'global', text: 'API_KEY=xxx', status: 'active', updatedAt: 300, createdAt: 100, deletedAt: null, entities: [], confidence: 1 },
  ]);
  assert.equal(sentBody.items.some((x) => x.kind === 'secret'), false, 'secret 绝不得发往 Hub');
  assert.ok(merged.some((x) => x.id === 'remote1'));
  assert.ok(merged.some((x) => x.id === 'sec1'), '本地 secret 保留在端侧');
  assert.equal(sync.guardSessionPush(0, 10), false);
  assert.equal(sync.guardSessionPush(3, 10), true);
});
