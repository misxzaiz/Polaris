import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { makeApprovalPolicy } from '../src/core/capabilities.ts';
import { deepMergeSettingsPatch, sanitizeSettingsForAi } from '../src/core/self-ops.ts';
import { MemoryRepo } from '../src/core/sessions.ts';
import { normalizeSettings } from '../src/core/settings.ts';

function installNodeGlobals() {
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
    };
  }
  if (typeof globalThis.document === 'undefined') {
    globalThis.document = { visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} };
  }
}

function memKv() {
  const m = new Map();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), remove: (k) => m.delete(k) };
}

test('安全脱敏：sanitizeSettingsForAi 绝不暴露明文 apiKey / token / secret / amapWebKey', () => {
  const s = normalizeSettings({
    providers: [{ id: 'p1', name: 'P', baseUrl: 'https://x/v1', apiKey: 'sk-SUPER-SECRET-999', model: 'm1' }],
    computer: { baseUrl: 'http://192.168.1.9:7797', token: 'COMP-TOKEN-SECRET' },
    pluginSecrets: { my_api: 'PLUGIN-SECRET-XYZ' },
    galleryDock: { serverUrl: 'http://192.168.1.9:8080', token: 'GAL-SECRET-123' },
    map: { amapWebKey: 'AMAP-SECRET-456' },
  });
  const json = JSON.stringify(sanitizeSettingsForAi(s));
  assert.ok(!json.includes('sk-SUPER-SECRET-999'));
  assert.ok(!json.includes('COMP-TOKEN-SECRET'));
  assert.ok(!json.includes('PLUGIN-SECRET-XYZ'));
  assert.ok(!json.includes('GAL-SECRET-123'));
  assert.ok(!json.includes('AMAP-SECRET-456'));
  assert.ok(json.includes('"hasApiKey":true'));
  assert.ok(json.includes('"hasAmapWebKey":true'));
});

test('deepMergeSettingsPatch：安全合并嵌套参数，且不覆写受保护密钥', () => {
  const cur = normalizeSettings({
    providers: [{ id: 'p1', baseUrl: 'https://x/v1', apiKey: 'keep-key', model: 'm1' }],
    computer: { baseUrl: 'http://192.168.1.9:7797', token: 'keep-tok' },
    map: { amapWebKey: 'keep-amap', defaultZoom: 15 },
  });
  const next = deepMergeSettingsPatch(cur, {
    providers: [],
    computer: { token: 'hacked', askFirst: false },
    map: { amapWebKey: '***', transitCity: '上海', defaultZoom: 16 },
    runtime: { maxResultChars: 32000 },
  });
  assert.equal(next.providers[0].apiKey, 'keep-key');
  assert.equal(next.computer.token, 'keep-tok');
  assert.equal(next.computer.askFirst, false);
  assert.equal(next.map.amapWebKey, 'keep-amap');
  assert.equal(next.map.transitCity, '上海');
  assert.equal(next.map.defaultZoom, 16);
  assert.equal(next.runtime.maxResultChars, 32000);
});

test('AI 自主操作全链路：热改配置+自动快照回滚、记忆读写、热部署纯 UI 插件即刻生效', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 404 });

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    const selfCap = ctrl.state.caps.find((c) => c.id === 'self_ops');
    assert.ok(selfCap, '内置应包含 self_ops 能力');
    const tool = (name) => selfCap.tools.find((t) => t.name === name);

    // 1. config_patch 热改 + 自动快照 + config_rollback 回滚
    assert.equal(ctrl.state.settings.maxSteps, 12);
    await tool('config_patch').run({ patch: { maxSteps: 28, ui: { defaultCardHeight: 360 } }, reason: '提升复杂度上限' });
    assert.equal(ctrl.state.settings.maxSteps, 28);
    assert.equal(ctrl.state.settings.ui.defaultCardHeight, 360);
    assert.ok(ctrl.state.snapshots.length >= 1, '热改配置前应自动创建快照');

    await tool('config_rollback').run({});
    assert.equal(ctrl.state.settings.maxSteps, 12, '回滚后应恢复原始 maxSteps');

    // 2. memory_add / memory_list / memory_remove
    await tool('memory_add').run({ text: '我喜欢深色界面和简洁回答' });
    assert.match(String(await tool('memory_list').run({})), /深色界面/);
    await tool('memory_remove').run({ match: '深色界面' });
    assert.equal(ctrl.state.memory.length, 0);

    // 3. plugin_deploy 热部署纯 UI 小应用插件（含 index.html，免重启立即可用）
    const deployed = await tool('plugin_deploy').run({
      manifest: { id: 'metro_calc', name: '地铁换乘小助手', version: '1.0.0', description: '自建面板' },
      files: { 'index.html': '<!doctype html><html><body><h1>地铁小助手</h1></body></html>' },
      openPanel: true,
    });
    assert.equal(typeof deployed, 'object');
    assert.equal(deployed.card.kind, 'iframe');
    assert.equal(deployed.card.data.src, '/~plugins/metro_calc/index.html');
    assert.ok(ctrl.state.plugins.some((p) => p.id === 'metro_calc'), '插件应立刻进入 plugins 状态');
    assert.ok(ctrl.state.caps.some((c) => c.id === 'metro_calc'), '插件应立刻热注册到 caps');
    const savedFiles = await ctrl.getPluginFiles('metro_calc');
    assert.match(savedFiles['index.html'], /地铁小助手/);

    // 4. plugin_remove 卸载并清理
    await tool('plugin_remove').run({ id: 'metro_calc' });
    assert.ok(!ctrl.state.plugins.some((p) => p.id === 'metro_calc'));
    assert.deepEqual(await ctrl.getPluginFiles('metro_calc'), {});
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});

test('三档自主权限（strict / balanced / yolo）审批策略精准生效', () => {
  const cfgTool = { name: 'config_patch', label: '热改配置', description: '', parameters: {}, capability: 'self_ops', mutating: true, risk: 'config', run: async () => '' };
  const plugTool = { name: 'plugin_deploy', label: '热部署', description: '', parameters: {}, capability: 'self_ops', mutating: true, risk: 'plugin', run: async () => '' };
  const memTool = { name: 'memory_add', label: '记忆', description: '', parameters: {}, capability: 'self_ops', mutating: true, risk: 'safe-write', run: async () => '' };
  const compTool = { name: 'computer_exec', label: '命令', description: '', parameters: {}, capability: 'computer', mutating: true, risk: 'computer', run: async () => '' };

  const strict = makeApprovalPolicy(() => normalizeSettings({ autonomyMode: 'strict', computer: { askFirst: false } }));
  assert.equal(strict(cfgTool, {}), true);
  assert.equal(strict(plugTool, {}), true);
  assert.equal(strict(compTool, {}), true, 'strict 模式下电脑写操作必问');
  assert.equal(strict(memTool, {}), false);

  const balanced = makeApprovalPolicy(() => normalizeSettings({ autonomyMode: 'balanced', computer: { askFirst: true } }));
  assert.equal(balanced(cfgTool, {}), true);
  assert.equal(balanced(plugTool, {}), true);
  assert.equal(balanced(compTool, {}), true);
  assert.equal(balanced(memTool, {}), false);

  const yolo = makeApprovalPolicy(() => normalizeSettings({ autonomyMode: 'yolo', computer: { askFirst: true } }));
  assert.equal(yolo(cfgTool, {}), false);
  assert.equal(yolo(plugTool, {}), false);
  assert.equal(yolo(compTool, {}), false);
  assert.equal(yolo(memTool, {}), false);
});
