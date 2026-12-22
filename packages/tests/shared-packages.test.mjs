import test from 'node:test';
import assert from 'node:assert/strict';
import { createKeyPool, normalizeProviderKeys } from '../ai-core/src/provider-keys.mjs';
import { filterSyncableMemories, mergeMemorySets, splitMemoryPrompt } from '../ai-core/src/memory.mjs';
import { prefixFingerprint, toCanonicalMessage, canPushSessionSnapshot } from '../ai-core/src/sync-protocol.mjs';
import { normalizeLiteEvent, normalizeDesktopWsEvent, createLiveApprovalActions } from '../ai-core/src/live-client.mjs';
import { renderPanelTemplateHtml, panelTemplateToDesktopDsl } from '../chat-ui/src/templates.mjs';
import { w2g, g2w, haversineMeters } from '../map-engine/src/geo.mjs';

test('W3-X1: @polaris/ai-core 多 Key 池状态码切换、冷却与首包后禁切护栏', async () => {
  let now = 1000;
  const pool = createKeyPool(() => now);
  const prov = {
    id: 'p1',
    keys: [
      { id: 'k1', key: 'sk-1', enabled: true },
      { id: 'k2', key: 'sk-2', enabled: true },
      { id: 'k3', key: 'sk-3', enabled: false },
    ],
    activeKeyId: 'k1',
    failover: { enabled: true, statusCodes: [429, 502] },
  };
  assert.equal(normalizeProviderKeys({ id: 'old', apiKey: 'sk-legacy' })[0].key, 'sk-legacy');

  // k1 命中 429 后无缝切 k2 成功
  const tried = [];
  const res = await pool.runWithFailover(prov, async (entry) => {
    tried.push(entry.id);
    if (entry.id === 'k1') throw Object.assign(new Error('rate limit'), { status: 429 });
    return `ok:${entry.id}`;
  });
  assert.equal(res, 'ok:k2');
  assert.deepEqual(tried, ['k1', 'k2']);
  assert.equal(pool.isCoolingDown('p1', 'k1'), true);

  // 首包已输出时绝不切 Key
  pool.reset('p1');
  await assert.rejects(
    () =>
      pool.runWithFailover(
        prov,
        async () => {
          throw Object.assign(new Error('mid-stream 502'), { status: 502 });
        },
        { hasStartedOutput: () => true },
      ),
    /mid-stream 502/,
  );
});

test('W3-X2: @polaris/chat-ui 零 eval 模板编译与 Desktop DSL 映射', () => {
  const html = renderPanelTemplateHtml('dashboard', {
    title: '系统监控 <script>',
    metrics: [{ label: 'QPS', value: '1280', delta: '+12%' }],
  });
  assert.ok(html.includes('&lt;script&gt;'), '必须转义标题防 XSS');
  assert.ok(!html.includes('eval('), '零 eval 约束');
  const dsl = panelTemplateToDesktopDsl('dashboard', {
    title: '系统监控',
    metrics: [{ label: 'QPS', value: '1280' }],
  });
  assert.equal(dsl.type, 'vstack');
  assert.equal(dsl.children[1].type, 'hstack');
  assert.equal(dsl.children[1].children[0].type, 'metric');
});

test('W3-X3: @polaris/map-engine WGS84<->GCJ02 往返精度与球面测距', () => {
  const [gLng, gLat] = w2g(114.0579, 22.5431);
  assert.notEqual(gLng, 114.0579);
  const [wLng, wLat] = g2w(gLng, gLat);
  assert.ok(Math.abs(wLng - 114.0579) < 1e-4 && Math.abs(wLat - 22.5431) < 1e-4);
  // 深圳到北京约 1940 km，确保 (lat1,lng1,lat2,lng2) 口径正确
  const distKm = haversineMeters(22.5431, 114.0579, 39.9042, 116.4074) / 1000;
  assert.ok(distKm > 1900 && distKm < 2000, `深圳到北京距离应约 1940km，实际 ${distKm}`);
});

test('W3-X4: @polaris/ai-core 记忆增量合并与 secret 绝不出端红线', () => {
  const local = [
    { id: 'm1', kind: 'preference', text: '回答简洁', updatedAt: 100 },
    { id: 'sec1', kind: 'secret', text: 'token=xyz', updatedAt: 200 },
  ];
  const remote = [
    { id: 'm1', kind: 'preference', text: '回答极简', updatedAt: 150 },
    { id: 'm2', kind: 'fact', text: '主力语言 Rust', updatedAt: 120 },
    { id: 'sec2', kind: 'secret', text: 'remote-secret', updatedAt: 300 },
  ];
  const syncable = filterSyncableMemories(local);
  assert.equal(syncable.some((x) => x.kind === 'secret'), false);
  const merged = mergeMemorySets(local, remote);
  assert.equal(merged.find((x) => x.id === 'm1')?.text, '回答极简');
  assert.equal(merged.find((x) => x.id === 'm2')?.text, '主力语言 Rust');
  assert.equal(merged.some((x) => x.id === 'sec2'), false, '拒绝远端 secret 注入');
  const prompt = splitMemoryPrompt(merged, 'Rust');
  assert.ok(prompt.staticText.includes('回答极简'));
  assert.ok(prompt.dynamicText.includes('Rust'));
  assert.ok(!prompt.staticText.includes('token=xyz') && !prompt.dynamicText.includes('token=xyz'));
});

test('W3-X5/X6: 多模态前缀指纹、空端防覆盖守卫与统一审批客户端', async () => {
  const fp1 = prefixFingerprint([
    { id: '1', role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', blobHash: 'a'.repeat(64) }] },
  ]);
  const fp2 = prefixFingerprint([
    { id: '1', role: 'user', content: [{ type: 'text', text: '看图2' }, { type: 'image', blobHash: 'a'.repeat(64) }] },
  ]);
  assert.notEqual(fp1, fp2);
  assert.equal(toCanonicalMessage({ id: 'm1', role: 'user', at: 12345, content: 'hi' }).createdAt, 12345);
  assert.equal(canPushSessionSnapshot(0, 5), false);
  assert.equal(canPushSessionSnapshot(0, 5, true), true);

  assert.equal(normalizeLiteEvent('agent', { type: 'message.delta', text: 'abc' })?.kind, 'delta');
  assert.equal(normalizeDesktopWsEvent({ event: 'chat-event', payload: { type: 'permission_request', requestId: 'r1' } })?.kind, 'approval.required');

  const hit = [];
  const actions = createLiveApprovalActions({
    hostType: 'desktop',
    baseUrl: 'http://127.0.0.1:9829',
    token: 'tok',
    fetchImpl: async (url, init) => {
      hit.push({ url, body: JSON.parse(init.body) });
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(await actions.approve({ callId: 'r1', decision: 'once' }), true);
  assert.equal(hit[0].url, 'http://127.0.0.1:9829/api/respond-permission-request');
  assert.equal(hit[0].body.approved, true);
});
