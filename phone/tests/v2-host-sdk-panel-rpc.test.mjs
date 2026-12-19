import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PanelRuntime, panelRuntime } from '../src/core/panel-runtime.ts';
import { buildSandboxedDocument } from '../src/core/htmltext.ts';
import { validateManifest } from '../src/core/plugins.ts';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo } from '../src/core/sessions.ts';

function memKv() {
  const m = new Map();
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => m.set(k, v),
    remove: (k) => m.delete(k),
  };
}

function installNodeGlobals() {
  if (!globalThis.window) {
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { origin: 'http://127.0.0.1:5180' },
    };
  }
  if (!globalThis.document) {
    globalThis.document = {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }
  if (!globalThis.CustomEvent) {
    globalThis.CustomEvent = class CustomEvent extends Event {
      constructor(type, init) {
        super(type);
        this.detail = init?.detail;
      }
    };
  }
}

function makeStubBridge() {
  return {
    kind: 'shell',
    deviceInfo: async () => ({ platform: 'dev', model: 'test', os: 'node', app: '2.0.0', actions: ['clipboard.read', 'clipboard.write', 'vibrate'] }),
    relay: async (req) => {
      const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
      const headers = {};
      r.headers.forEach((v, k) => (headers[k] = v));
      return { status: r.status, headers, body: r.body };
    },
    native: async (action, args) => {
      if (action === 'clipboard.read') return { text: 'clip-hello' };
      if (action === 'clipboard.write') return { ok: true };
      if (action === 'vibrate') return { ok: true };
      if (action === 'plugin.save') return { ok: true, count: Object.keys(args?.files ?? {}).length };
      if (action === 'plugin.remove') return { ok: true };
      return { ok: true };
    },
    pollEvents: async () => ({ events: [], cursor: { after: 0 } }),
  };
}

test('PanelRuntime：注册、快照更新、动作调用、waitFor 延迟挂载与跨面板事件总线', async () => {
  const rt = new PanelRuntime();
  const seen = [];
  const off = rt.on('todo:changed', (p) => seen.push(p));

  const waiter = rt.waitFor('plugin:todo', 1000);
  setTimeout(() => {
    rt.register({
      id: 'plugin:todo',
      title: '待办看板',
      kind: 'plugin',
      actions: [{ name: 'add', description: '添加待办' }],
      getState: () => ({ items: ['买牛奶'] }),
      invoke: async (action, params) => {
        if (action === 'add') return { added: params.title };
        throw new Error(`unknown ${action}`);
      },
    });
  }, 30);

  const reg = await waiter;
  assert.equal(reg.id, 'plugin:todo');
  assert.equal(rt.list().length, 1);
  assert.deepEqual(rt.getState('plugin:todo'), { items: ['买牛奶'] });

  rt.updateSnapshot('plugin:todo', { items: ['买牛奶', '写周报'] });
  assert.deepEqual(rt.getState('plugin:todo'), { items: ['买牛奶', '写周报'] });

  const out = await rt.act('plugin:todo', 'add', { title: '跑步' });
  assert.deepEqual(out, { added: '跑步' });

  rt.emit('todo:changed', { count: 3 });
  assert.deepEqual(seen, [{ count: 3 }]);
  off();
});

test('buildSandboxedDocument v2.0：完整注入 8 大 OS 级命名空间 + 双向 panel RPC 监听器', () => {
  const doc = buildSandboxedDocument('<html><body><div id="app">hi</div></body></html>', { seed: 42 }, 'dark');
  for (const token of [
    '__v:2',
    'ai:{complete:',
    'media:{draw:',
    'gallery:{list:',
    'device:{info:',
    'storage:{kv:',
    'collection:collection',
    'net:{http:',
    'host:{getTheme:',
    'panel:{registerActions:',
    'setStateSnapshot:',
    'onCommand:',
    'ui:{confirm:',
    'polaris:panel-act',
    'polaris:panel-act-reply',
    'polaris:runtime-error',
  ]) {
    assert.ok(doc.includes(token), `缺少 v2 SDK 片段: ${token}`);
  }
});

test('PluginManifest permissions 校验：合法纯面板插件通过且不报错', () => {
  const errs = validateManifest({
    id: 'notes',
    name: '笔记本',
    version: '2.0.0',
    uiPath: '/~plugins/notes/index.html',
    permissions: ['ai', 'media', 'net'],
  });
  assert.deepEqual(errs, []);
});

test('AppController v2：结构化集合存储、应用升插件、单插件包导入导出与内置画廊 panel_act 操控', async () => {
  installNodeGlobals();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.endsWith('/~native/device.info')) {
      return new Response(
        JSON.stringify({ ok: true, data: { platform: 'dev', model: 'test', os: 'node', app: '2.0.0', actions: ['clipboard.read', 'plugin.save', 'plugin.remove'] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (s.endsWith('/~native/clipboard.read')) {
      return new Response(JSON.stringify({ ok: true, data: { text: 'clip-hello' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (s.endsWith('/~native/plugin.save') || s.endsWith('/~native/plugin.remove')) {
      return new Response(JSON.stringify({ ok: true, data: { ok: true } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, data: { events: [], cursor: { after: 0 } } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const ctrl = new AppController();
  try {
    await ctrl.init(new MemoryRepo(), memKv());

    // 1. 结构化本地集合存储（按插件隔离）
    const p1 = await ctrl.pluginCollectionOp('p_alpha', 'tasks', 'insert', { doc: { title: '任务A', score: 10, done: false } });
    const p2 = await ctrl.pluginCollectionOp('p_alpha', 'tasks', 'insert', { doc: { title: '任务B', score: 30, done: true } });
    await ctrl.pluginCollectionOp('p_beta', 'tasks', 'insert', { doc: { title: '隔离任务', score: 99, done: true } });

    const allAlpha = await ctrl.pluginCollectionOp('p_alpha', 'tasks', 'list', {});
    assert.equal(allAlpha.length, 2);
    assert.equal(allAlpha[1].title, '任务B');

    const upd = await ctrl.pluginCollectionOp('p_alpha', 'tasks', 'update', { id: p1.id, patch: { title: '任务A-已改' } });
    assert.equal(upd.title, '任务A-已改');

    const doneOnly = await ctrl.pluginCollectionOp('p_alpha', 'tasks', 'query', { filter: { done: true } });
    assert.equal(doneOnly.length, 1);
    assert.equal(doneOnly[0].id, p2.id);

    await ctrl.pluginCollectionOp('p_alpha', 'tasks', 'remove', { id: p1.id });
    assert.equal((await ctrl.pluginCollectionOp('p_alpha', 'tasks', 'list', {})).length, 1);

    // 2. HTML 微应用一键升级为独立插件 + 单插件包导出与重导入
    const art = await ctrl.saveArtifact({ title: '番茄钟微应用', html: '<!doctype html><html><body><h1>25:00</h1></body></html>' });
    const up = await ctrl.upgradeArtifactToPlugin(art.id);
    assert.equal(up.ok, true);
    assert.ok(up.pluginId);

    const bundleText = await ctrl.exportPluginBundle(up.pluginId);
    const bundle = JSON.parse(bundleText);
    assert.equal(bundle.format, 'polaris-phone-plugin-bundle');
    assert.equal(bundle.version, 2);
    assert.ok(bundle.files['index.html'].includes('25:00'));

    await ctrl.removePlugin(up.pluginId);
    assert.equal(ctrl.state.plugins.some((p) => p.id === up.pluginId), false);

    const imp = await ctrl.importPluginBundle(bundleText);
    assert.equal(imp.ok, true);
    assert.equal(ctrl.state.plugins.some((p) => p.id === up.pluginId), true);
    const restoredFiles = await ctrl.getPluginFiles(up.pluginId);
    assert.ok(restoredFiles['index.html'].includes('25:00'));

    // 3. AI 通过 panel_list / panel_state / panel_act 直接操控内置画廊面板
    const allTools = ctrl.state.caps.flatMap((c) => c.tools);
    const listTool = allTools.find((t) => t.name === 'panel_list');
    const stateTool = allTools.find((t) => t.name === 'panel_state');
    const actTool = allTools.find((t) => t.name === 'panel_act');
    assert.ok(listTool && stateTool && actTool, 'panel_list / panel_state / panel_act 工具均已登记');

    const listed = JSON.parse(String(await listTool.run({})));
    assert.ok(Array.isArray(listed) && listed.some((p) => p.id === 'gallery' && p.mounted));

    const actRes = JSON.parse(String(await actTool.run({ panelId: 'gallery', action: 'setPosition', params: { position: 'top' } })));
    assert.equal(actRes.ok, true);
    assert.equal(ctrl.state.settings.galleryDock.position, 'top');

    const st = JSON.parse(String(await stateTool.run({ panelId: 'gallery' })));
    assert.equal(st.position, 'top');

    // 4. 插件设备桥调用
    const clip = await ctrl.pluginDeviceOp('clipboard.read', {});
    assert.deepEqual(clip, { text: 'clip-hello' });

    assert.ok(panelRuntime.get('gallery'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('AppController.pluginAiComplete：插件内一键调主模型获取回答', async () => {
  installNodeGlobals();
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '插件AI摘要结果：一切正常' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      }),
    );
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();

  try {
    const ctrl = new AppController();
    await ctrl.init(new MemoryRepo(), memKv(), makeStubBridge());
    ctrl.updateSettings({
      activeProvider: 'p1',
      providers: [
        {
          id: 'p1',
          name: 'Mock',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: 'sk-test',
          protocol: 'openai',
          models: ['mock-fast'],
          activeModel: 'mock-fast',
          enabled: true,
        },
      ],
    });
    const out = await ctrl.pluginAiComplete({ prompt: '帮我总结今天的待办' });
    assert.equal(out.text, '插件AI摘要结果：一切正常');
  } finally {
    srv.close();
  }
});
