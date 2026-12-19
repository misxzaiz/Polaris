import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { buildSandboxedDocument } from '../src/core/htmltext.ts';
import { MemoryRepo } from '../src/core/sessions.ts';
import { POLARIS_SDK_DOC } from '../src/core/self-ops.ts';
import { buildSystemPrompt } from '../src/core/prompt.ts';
import { DEFAULT_SETTINGS } from '../src/core/settings.ts';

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

describe('Polaris Phone Plugin SDK v2.1 (files / CORS proxy / sheets / device / AI docs)', () => {
  it('injects v2.1 SDK namespaces (files, net, ai, media sheets/photo, device extras, host.onThemeChange) into sandboxed HTML', () => {
    const html = buildSandboxedDocument('<html><head></head><body><div>hi</div></body></html>', { tab: 'files' });
    for (const token of [
      "call('polaris:files.op'",
      "op:'pick'",
      "op:'saf.read'",
      "op:'temp.read'",
      "call('polaris:ai.translate'",
      "call('polaris:ai.vision'",
      "call('polaris:media.op'",
      "op:'takePhoto'",
      "op:'parseSheet'",
      "op:'buildSheet'",
      "op:'share'",
      "op:'battery'",
      "op:'hardware'",
      "op:'sensors'",
      "op:'schedule'",
      'onThemeChange:function',
      'fetchPage:function',
    ]) {
      assert.ok(html.includes(token), `sandbox SDK missing token: ${token}`);
    }
  });

  it('pluginHttp supports object body auto-JSON, custom timeoutMs, base64 binary proxy, response headers, and SSRF protection', async () => {
    installNodeGlobals();
    const repo = new MemoryRepo();
    const calls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/~native/device.info')) return new Response('nope', { status: 404 });
      calls.push({ url: u, init });
      if (u.includes('/bin')) {
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream', etag: '"v1"' },
        });
      }
      return new Response(JSON.stringify({ echoed: init?.body ? JSON.parse(String(init.body)) : null }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    };

    const ctrl = new AppController();
    try {
      await ctrl.init(repo, memKv());
      ctrl.updateSettings({ pluginSecrets: { api_key: 'K123' } });

      // 1) 对象 body 自动 JSON 序列化 + Content-Type + 密钥插值 + 响应头
      const resJson = await ctrl.pluginHttp({
        url: 'https://api.example.com/v1/echo',
        method: 'POST',
        headers: { Authorization: 'Bearer {secret.api_key}' },
        body: { q: 'hello', count: 2 },
        timeoutMs: 12_000,
      });
      assert.equal(resJson.ok, true);
      assert.deepEqual(resJson.json, { echoed: { q: 'hello', count: 2 } });
      assert.equal(resJson.contentType, 'application/json');
      assert.ok(resJson.headers?.['content-type']?.includes('application/json'));
      const postCall = calls.find((c) => c.url.includes('/v1/echo'));
      assert.equal(postCall.init.headers['Content-Type'], 'application/json');
      assert.equal(postCall.init.headers.Authorization, 'Bearer K123');

      // 2) responseType: 'base64' 二进制跨域代理
      const resBin = await ctrl.pluginHttp({
        url: 'https://cdn.example.com/bin',
        responseType: 'base64',
      });
      assert.equal(resBin.ok, true);
      assert.equal(resBin.bytes, 6);
      assert.equal(resBin.base64, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]).toString('base64'));
      assert.equal(resBin.headers?.etag, '"v1"');

      // 3) SSRF 仍被拦截
      await assert.rejects(() => ctrl.pluginHttp({ url: 'http://127.0.0.1:9999/secret' }), /内网地址未在受信任白名单/);
    } finally {
      ctrl.stopPolling();
      globalThis.fetch = origFetch;
    }
  });

  it('pluginFilesOp supports temp: R/W/list/delete, SAF binary R/W, file.pick, and files permission check for imported plugins', async () => {
    installNodeGlobals();
    const repo = new MemoryRepo();
    const nativeLog = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/~native/device.info')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { platform: 'android', actions: ['file.pick', 'saf.list', 'saf.read', 'saf.write', 'saf.delete', 'data.save', 'location.get'] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.includes('/~native/')) {
        const action = u.split('/~native/')[1];
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        nativeLog.push({ action, body });
        if (action === 'file.pick') {
          return new Response(JSON.stringify({ ok: true, data: { name: 'report.csv', mime: 'text/csv', size: 12, bytes: 12, text: 'a,b\n1,2' } }), { status: 200 });
        }
        if (action === 'saf.read') {
          return new Response(JSON.stringify({ ok: true, data: { name: body.name, mime: 'application/octet-stream', bytes: 4, base64: 'UEsDBA==' } }), { status: 200 });
        }
        if (action === 'saf.write') {
          return new Response(JSON.stringify({ ok: true, data: { name: body.name, bytes: 4 } }), { status: 200 });
        }
        if (action === 'location.get') {
          return new Response(JSON.stringify({ ok: true, data: { latitude: 22.5431, longitude: 114.0579, accuracy: 12.4 } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    };

    const ctrl = new AppController();
    try {
      await ctrl.init(repo, memKv());

      // 1) file.pick
      const picked = await ctrl.pluginFilesOp('pick', { accept: ['text/csv'] });
      assert.equal(picked.name, 'report.csv');
      assert.equal(picked.text, 'a,b\n1,2');

      // 2) saf.read(binary: true) & saf.write(base64)
      const safBin = await ctrl.pluginFilesOp('saf.read', { name: 'book.xlsx', binary: true });
      assert.equal(safBin.base64, 'UEsDBA==');
      await ctrl.pluginFilesOp('saf.write', { name: 'out.xlsx', base64: 'UEsDBA==', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const writeCall = nativeLog.find((x) => x.action === 'saf.write');
      assert.equal(writeCall.body.base64, 'UEsDBA==');

      // 3) temp: 空间读写与删除
      const meta = await ctrl.pluginFilesOp('temp.write', { name: 'notes.txt', text: 'hello phone files' });
      assert.ok(meta.path.startsWith('temp:'));
      const listed = await ctrl.pluginFilesOp('temp.list', { q: 'notes' });
      assert.equal(listed.length, 1);
      const readBack = await ctrl.pluginFilesOp('temp.read', { path: meta.path });
      assert.equal(readBack.text, 'hello phone files');
      const del = await ctrl.pluginFilesOp('temp.delete', { path: meta.path });
      assert.equal(del.ok, true);

      // 4) device.location 返回结构化经纬度对象而非纯文本
      const loc = await ctrl.pluginDeviceOp('location');
      assert.equal(loc.latitude, 22.5431);
      assert.equal(loc.longitude, 114.0579);
      assert.equal(loc.coord, 'WGS84');
      assert.ok(loc.text.includes('22.5431'));

      // 5) 外部导入插件未声明 files 权限时触发确认弹窗
      ctrl.installPlugin({
        id: 'ext_reader',
        name: '外部读文件插件',
        version: '1.0.0',
        source: 'import',
        uiPath: '/~plugins/ext_reader/index.html',
        tools: [],
      });
      const permPromise = ctrl.checkPluginPermission('ext_reader', 'files', '读取本机文件');
      assert.ok(ctrl.state.sandboxDialog, 'imported plugin without files permission must prompt user');
      ctrl.resolveSandboxDialog(true);
      assert.equal(await permPromise, true);
    } finally {
      ctrl.stopPolling();
      globalThis.fetch = origFetch;
    }
  });

  it('pluginMediaOp buildSheet + parseSheet roundtrips multi-row .xlsx and saves to temp:', async () => {
    installNodeGlobals();
    const repo = new MemoryRepo();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('nope', { status: 404 });

    const ctrl = new AppController();
    try {
      await ctrl.init(repo, memKv());
      const rows = Array.from({ length: 120 }, (_, i) => [String(i + 1), `商品${i + 1}`, String((i + 1) * 9.5)]);
      const built = await ctrl.pluginMediaOp('buildSheet', {
        filename: 'inventory',
        format: 'xlsx',
        headers: ['编号', '名称', '价格'],
        rows,
        saveToTemp: true,
      });
      assert.equal(built.filename, 'inventory.xlsx');
      assert.ok(built.base64.length > 200);
      assert.ok(built.tempPath?.startsWith('temp:'));

      const parsed = await ctrl.pluginMediaOp('parseSheet', { tempPath: built.tempPath });
      assert.equal(parsed.format, 'xlsx');
      assert.equal(parsed.sheets[0].rows.length, 120);
      assert.equal(parsed.sheets[0].rows[119][1], '商品120');
    } finally {
      ctrl.stopPolling();
      globalThis.fetch = origFetch;
    }
  });

  it('POLARIS_SDK_DOC, prompt.ts, and render_html defaults stay in sync with actual v2.1 capabilities', async () => {
    // 1) SDK 文档含新能力与五大沙箱硬红线
    for (const key of [
      'polaris.files',
      'polaris.net',
      'polaris.media',
      'parseSheet',
      'buildSheet',
      'polaris.ui',
      'connect-src',
      'localStorage',
      'eval',
      'min-height:100vh',
    ]) {
      assert.ok(POLARIS_SDK_DOC.includes(key), `POLARIS_SDK_DOC missing "${key}"`);
    }

    // 2) 系统提示词包含自建插件指引
    const sys = buildSystemPrompt(DEFAULT_SETTINGS, {
      now: new Date('2026-12-20T09:00:00Z'),
      device: { platform: 'android', brand: 'Xiaomi', model: '14' },
      caps: ['HTML 预览与应用'],
      computer: null,
      memory: [],
    });
    assert.ok(sys.includes('polaris.files'));
    assert.ok(sys.includes('polaris.net.http'));

    // 3) render_html 缺省 saveAsApp 为 true（与 schema 描述一致）
    installNodeGlobals();
    const repo = new MemoryRepo();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('nope', { status: 404 });
    const ctrl = new AppController();
    try {
      await ctrl.init(repo, memKv());
      const tool = ctrl.state.caps.flatMap((c) => c.tools).find((t) => t.name === 'render_html');
      assert.ok(tool);
      await tool.run({ title: '默认置顶测试', html: '<h1>Hello</h1>' });
      const saved = ctrl.state.artifacts.find((a) => a.title === '默认置顶测试');
      assert.equal(saved?.pinned, true);
    } finally {
      ctrl.stopPolling();
      globalThis.fetch = origFetch;
    }
  });
});
