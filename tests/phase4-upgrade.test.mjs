import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings } from '../src/core/settings.ts';
import { buildSystemPrompt } from '../src/core/prompt.ts';
import { runAgentLoop } from '../src/core/loop.ts';
import { isTrustedLocalHost, validateManifest, pluginToCapability } from '../src/core/plugins.ts';
import { groupBlocksForRender } from '../src/core/blocks.ts';
import { buildContext, MemoryRepo } from '../src/core/sessions.ts';
import { AppController } from '../src/app/controller.ts';

test('settings：新增 promptMode / promptTags / enterToSend / galleryDock / novel / trustedLocalHosts 容错归一化', () => {
  const s = normalizeSettings({
    promptMode: 'bare',
    promptTags: [{ id: 't1', name: '文风', text: '简洁凝练' }, { id: 'bad', name: '', text: 'ignored' }],
    activePromptTagIds: ['t1', 'not-exist'],
    enterToSend: false,
    trustedLocalHosts: ['192.168.1.*', '  10.0.0.25  '],
    pluginSecrets: { api_tok: 'sec-123' },
    galleryDock: { position: 'floating', pinned: true, serverUrl: 'http://10.0.0.25:8080', bgOpacity: 0.4 },
    novel: { enabled: true, maxRounds: 10, cues: ['继续推进'] },
  });
  assert.equal(s.promptMode, 'bare');
  assert.equal(s.promptTags.length, 1);
  assert.deepEqual(s.activePromptTagIds, ['t1']);
  assert.equal(s.enterToSend, false);
  assert.deepEqual(s.trustedLocalHosts, ['192.168.1.*', '10.0.0.25']);
  assert.equal(s.pluginSecrets.api_tok, 'sec-123');
  assert.equal(s.galleryDock.position, 'floating');
  assert.equal(s.galleryDock.pinned, true);
  assert.equal(s.novel.enabled, true);
  assert.equal(s.novel.maxRounds, 10);
});

test('prompt：三档模式（full / compact / bare）与多标签按序组合', () => {
  const baseCtx = { now: new Date('2026-12-15T12:00:00Z'), device: null, caps: ['时间'], computer: null, memory: ['喜欢简洁'] };
  const tags = [
    { id: 'a', name: '角色', text: '你是向导' },
    { id: 'b', name: '语气', text: '说话克制' },
  ];

  const bare = buildSystemPrompt(normalizeSettings({ promptMode: 'bare', promptTags: tags, activePromptTagIds: ['b', 'a'] }), baseCtx);
  assert.equal(bare, '说话克制\n\n你是向导');
  assert.ok(!bare.includes('[运行环境]'));

  const compact = buildSystemPrompt(normalizeSettings({ promptMode: 'compact', promptTags: tags, activePromptTagIds: ['a'] }), baseCtx);
  assert.ok(compact.includes('你是向导'));
  assert.ok(compact.includes('喜欢简洁'));
  assert.ok(!compact.includes('[运行环境]'));

  const full = buildSystemPrompt(normalizeSettings({ promptMode: 'full', promptTags: tags, activePromptTagIds: ['a'] }), baseCtx);
  assert.ok(full.includes('[运行环境]'));
  assert.ok(full.includes('你是向导'));
});

test('loop + MessageItem：记录真实交错块序列（text -> tool -> text）并按序归组', async () => {
  let step = 0;
  const res = await runAgentLoop({
    messages: [{ role: 'user', content: '查一下时间' }],
    tools: [{
      name: 'clock',
      label: '时间',
      description: '看时间',
      parameters: { type: 'object', properties: {} },
      capability: 'time',
      run: async () => '12:00',
    }],
    signal: new AbortController().signal,
    model: async (_m, opts) => {
      step += 1;
      if (step === 1) {
        opts.onReasoning?.('先查时间');
        opts.onDelta?.('我先帮你看一眼。');
        return { text: '我先帮你看一眼。', reasoning: '先查时间', toolCalls: [{ id: 'c1', name: 'clock', argsText: '{}' }] };
      }
      opts.onDelta?.('现在是 12:00。');
      return { text: '现在是 12:00。', reasoning: '', toolCalls: [] };
    },
  });
  assert.equal(res.stopped, 'done');
  assert.equal(res.blocks.length, 4);
  assert.deepEqual(res.blocks.map((b) => b.type), ['thinking', 'text', 'tool', 'text']);

  const groups = groupBlocksForRender(res.blocks);
  assert.deepEqual(groups.map((g) => g.kind), ['thinking', 'text', 'tools', 'text']);
});

test('plugins：受信任内网白名单放行、密钥分离注入与 kv 动态卡片', async () => {
  assert.equal(isTrustedLocalHost('http://192.168.1.10:8080/api/test', ['192.168.1.*']), true);
  assert.equal(isTrustedLocalHost('http://10.0.0.25:8080/api/gallery', ['192.168.1.*']), false);

  const man = {
    id: 'home-hub',
    name: '家庭中枢',
    version: '1.0.0',
    secrets: ['hub_token'],
    tools: [{
      name: 'status',
      label: '查状态',
      description: '查家中服务状态',
      parameters: { type: 'object', properties: {} },
      http: {
        url: 'http://192.168.1.10:8080/api/status',
        method: 'GET',
        headers: { Authorization: 'Bearer {secret.hub_token}' },
        card: 'kv',
      },
    }],
  };
  // 默认无白名单被拦
  assert.ok(validateManifest(man).length > 0);
  // 配置白名单后通过
  assert.deepEqual(validateManifest(man, { trustedLocalHosts: ['192.168.1.*'] }), []);

  let capturedAuth = '';
  const cap = pluginToCapability(
    man,
    async (req) => {
      capturedAuth = req.headers?.Authorization ?? '';
      return new Response(JSON.stringify({ cpu: '12%', mem: '4GB' }), { status: 200 });
    },
    () => ({ trustedLocalHosts: ['192.168.1.*'], secrets: { hub_token: 'my-secret-99' } }),
  );
  const out = await cap.tools[0].run({});
  assert.equal(capturedAuth, 'Bearer my-secret-99');
  assert.equal(typeof out, 'object');
  assert.equal(out.card?.kind, 'kv');
  assert.equal(out.card?.data.entries?.length, 2);
});

test('sessions.buildContext：steppedTrim 55% 触发一次裁到 25% 预算并对齐到 user 起点', () => {
  const msgs = [];
  for (let i = 0; i < 16; i += 1) {
    msgs.push({ id: `u${i}`, role: 'user', at: i * 2, content: `第${i}问：` + '甲'.repeat(260) });
    msgs.push({ id: `a${i}`, role: 'assistant', at: i * 2 + 1, content: `第${i}答：` + '乙'.repeat(260) });
  }
  const wired = buildContext(msgs, { system: '简短系统', maxChars: 8000, steppedTrim: true });
  assert.equal(wired[0].role, 'system');
  assert.equal(wired[1].role, 'user');
  // 55% 触发 = 4400，一次裁到 25% ≈ 1100，应显著小于原始 32 条消息且保留最新一轮
  assert.ok(wired.length < 10);
  assert.ok(String(wired[wired.length - 1].content).includes('第15答'));
});

test('controller exportData/importData：包含 plugins 且 includeKeys=false 脱敏 pluginSecrets 与 galleryDock.token', async () => {
  const kvMap = new Map();
  const kv = {
    get: (k) => kvMap.get(k) ?? null,
    set: (k, v) => { kvMap.set(k, v); },
    remove: (k) => { kvMap.delete(k); },
  };
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: 'http://127.0.0.1:5180' },
  };
  globalThis.document = { visibilityState: 'hidden', addEventListener: () => {}, removeEventListener: () => {} };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 404 });
  try {
    const ctrl = new AppController();
    const repo = new MemoryRepo();
    await ctrl.init(repo, kv);
    ctrl.updateSettings({
      pluginSecrets: { my_api: 'top-secret-key' },
      galleryDock: { position: 'top', pinned: true, collapsed: false, serverUrl: 'http://192.168.1.10:8080', token: 'gal-tok-secret', bgOpacity: 0.26, mask: false },
    });
    const inst = ctrl.installPlugin({
      id: 'demo-p',
      name: '示例备份插件',
      version: '1.0.0',
      tools: [{
        name: 'ping_demo',
        label: '演示',
        description: '演示工具',
        parameters: { type: 'object', properties: {} },
        http: { url: 'https://example.com/api', method: 'GET' },
      }],
    });
    assert.equal(inst.ok, true);

    const safeJson = JSON.parse(await ctrl.exportData(false));
    assert.deepEqual(safeJson.settings.pluginSecrets, {});
    assert.equal(safeJson.settings.galleryDock.token, '');
    assert.equal(safeJson.plugins.length, 1);
    assert.equal(safeJson.plugins[0].id, 'demo-p');

    const fullJson = JSON.parse(await ctrl.exportData(true));
    assert.equal(fullJson.settings.pluginSecrets.my_api, 'top-secret-key');
    assert.equal(fullJson.settings.galleryDock.token, 'gal-tok-secret');

    // 导入恢复插件到空控制器
    const ctrl2 = new AppController();
    const kvMap2 = new Map();
    await ctrl2.init(new MemoryRepo(), {
      get: (k) => kvMap2.get(k) ?? null,
      set: (k, v) => { kvMap2.set(k, v); },
      remove: (k) => { kvMap2.delete(k); },
    });
    await ctrl2.importData(JSON.stringify(safeJson));
    assert.equal(ctrl2.loadPlugins().length, 1);
    assert.equal(ctrl2.loadPlugins()[0].id, 'demo-p');
    ctrl.stopPolling();
    ctrl2.stopPolling();
  } finally {
    globalThis.fetch = origFetch;
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('requestTimeoutSec：默认 0 不限制，支持自定义秒数且 toolTimeoutMs=0 不强行超时', async () => {
  assert.equal(normalizeSettings(null).requestTimeoutSec, 0);
  assert.equal(normalizeSettings({ requestTimeoutSec: 120 }).requestTimeoutSec, 120);
  assert.equal(normalizeSettings({ requestTimeoutSec: -5 }).requestTimeoutSec, 0);

  let step = 0;
  const res = await runAgentLoop({
    messages: [{ role: 'user', content: '慢工具测试' }],
    tools: [{
      name: 'slow_op',
      label: '慢操作',
      description: '模拟耗时工具',
      parameters: { type: 'object', properties: {} },
      capability: 'demo',
      run: async () => {
        await new Promise((r) => setTimeout(r, 60));
        return '完成';
      },
    }],
    signal: new AbortController().signal,
    config: { toolTimeoutMs: 0 },
    model: async () => {
      step += 1;
      if (step === 1) return { text: '', reasoning: '', toolCalls: [{ id: 's1', name: 'slow_op', argsText: '{}' }] };
      return { text: '已执行完毕', reasoning: '', toolCalls: [] };
    },
  });
  assert.equal(res.stopped, 'done');
  assert.equal(res.text, '已执行完毕');
});
