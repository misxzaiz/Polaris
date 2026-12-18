import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { buildSandboxedDocument } from '../src/core/htmltext.ts';
import { MemoryRepo } from '../src/core/sessions.ts';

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

test('buildSandboxedDocument：自动注入主题变量与完整 window.polaris SDK（kv / http / ask / callTool / getData）', () => {
  const html = buildSandboxedDocument('<!doctype html><html><head><title>App</title></head><body><h1>Hi</h1></body></html>', { foo: 'bar' });
  assert.ok(html.includes('prefers-color-scheme:dark'), '必须注入亮暗色主题 CSS 变量');
  assert.ok(html.includes('window.polaris='), '必须注入 window.polaris SDK');
  assert.ok(html.includes("call('polaris:http'"), '必须提供 polaris.http 代理联网能力');
  assert.ok(html.includes("call('polaris:kv.keys'"), '必须提供 polaris.kv.keys');
  assert.ok(html.includes("call('polaris:tool.call'"), '必须提供 polaris.callTool');
  assert.ok(html.includes('"foo":"bar"'), '必须注入 initialData');
});

test('插件受控桥：pluginHttp 校验 SSRF 与密钥插值，invokePluginTool 仅放行本插件与安全白名单工具，KV 命名空间隔离', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  let seenAuth = '';
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/~native/device.info')) return new Response('nope', { status: 404 });
    seenAuth = init?.headers?.Authorization || init?.headers?.authorization || '';
    return new Response(JSON.stringify({ ok: true, from: u }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    ctrl.updateSettings({
      pluginSecrets: { weather_tok: 'SEC_999' },
      trustedLocalHosts: ['192.168.1.88'],
    });

    // 1. SSRF 拦未放行内网，放行白名单与公网，并自动插值 {secret.*}
    await assert.rejects(() => ctrl.pluginHttp({ url: 'http://192.168.1.1/admin' }), /内网地址未在受信任白名单/);
    const okLan = await ctrl.pluginHttp({
      url: 'http://192.168.1.88/ping',
      headers: { Authorization: 'Bearer {secret.weather_tok}' },
    });
    assert.equal(okLan.ok, true);
    assert.equal(seenAuth, 'Bearer SEC_999');

    // 2. KV 命名空间严格隔离
    await ctrl.pluginKvSet('plugA', 'count', 42);
    await ctrl.pluginKvSet('plugB', 'count', 99);
    assert.equal(await ctrl.pluginKvGet('plugA', 'count'), 42);
    assert.equal(await ctrl.pluginKvGet('plugB', 'count'), 99);
    assert.deepEqual(await ctrl.pluginKvKeys('plugA'), ['count']);

    // 3. invokePluginTool 允许安全宿主工具（如 time_now），拒绝危险工具（如 computer_exec）
    const nowText = await ctrl.invokePluginTool('plugA', 'time_now', {});
    assert.ok(nowText.includes(String(new Date().getFullYear())));
    await assert.rejects(() => ctrl.invokePluginTool('plugA', 'computer_exec', { cmd: 'rm -rf /' }), /不存在或未授权/);
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});
