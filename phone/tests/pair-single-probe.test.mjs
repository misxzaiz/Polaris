import test from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { normalizeSettings } from '../src/core/settings.ts';

function memKv() {
  const kv = new Map();
  return { get: (k) => kv.get(k) ?? null, set: (k, v) => kv.set(k, v), remove: (k) => kv.delete(k) };
}

function controllerWithComputerStatus(statusImpl) {
  globalThis.window ??= { setTimeout, clearTimeout, setInterval, clearInterval, addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  globalThis.document ??= { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, querySelector: () => null };
  const app = new AppController();
  const cap = { id: 'computer', title: '电脑', desc: '', tools: [], status: statusImpl };
  const settings = normalizeSettings({
    computer: { baseUrl: '', token: '' },
  });
  app.store.set({ caps: [cap], settings });
  return app;
}

test('一次连接变更只触发一轮能力探测（updateSettings 是唯一刷新方）', async () => {
  let calls = 0;
  const app = controllerWithComputerStatus(async () => {
    calls += 1;
    return { available: true, detail: '在线', info: { name: '电脑A', os: 'win' } };
  });
  // 连接信息变更 → updateSettings 内部触发一次 refreshCaps
  app.updateSettings({ computer: { ...app.state.settings.computer, baseUrl: 'http://192.168.1.8:7797', token: 'tokentokentoken' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 1, `一次连接变更应只扫一轮能力，实际 ${calls} 轮`);
  // 未触及连接信息的普通设置变更不触发探测
  app.updateSettings({ maxSteps: 20 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 1, '普通设置变更不应触发能力探测');
});

test('配对事件路径：写入 hosts + 连接变更后同样只扫一轮', async () => {
  let calls = 0;
  const app = controllerWithComputerStatus(async () => {
    calls += 1;
    return { available: true, detail: '在线', info: { name: '配对机', os: 'win' } };
  });
  const cur = app.state.settings.computer;
  // 复现 computer-pair 链接分支的核心写入（token 直填，无配对码往返）
  const baseUrl = 'http://192.168.1.9:7797';
  app.updateSettings({
    computer: {
      ...cur,
      baseUrl,
      token: 'link-token',
      hostType: 'companion',
      apiBase: '/api',
      hosts: [...(cur.hosts ?? []).filter((h) => h.baseUrl !== baseUrl), { id: 'h1', name: '配对机', hostType: 'companion', baseUrl, token: 'link-token', apiBase: '/api', askFirst: cur.askFirst, workspaces: {}, defaultWorkspace: '', allowPhoneLink: false }],
      activeHostId: 'h1',
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 1, `配对写入后应只扫一轮，实际 ${calls} 轮`);
});
