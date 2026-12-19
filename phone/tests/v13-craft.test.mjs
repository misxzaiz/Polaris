import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { AppController } from '../src/app/controller.ts';
import { highlightCode } from '../src/core/highlight.ts';
import { buildSandboxedDocument } from '../src/core/htmltext.ts';
import { renderMarkdown } from '../src/core/markdown.ts';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';
import { DEFAULT_APPEARANCE, SETTINGS_KEY, normalizeSettings } from '../src/core/settings.ts';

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

test('highlightCode：多语言高亮且严格防 XSS 转义', () => {
  const js = highlightCode('const x = "<script>alert(1)</script>"; // note', 'ts');
  assert.ok(js.includes('<span class="hl-kw">const</span>'));
  assert.ok(js.includes('<span class="hl-com">// note</span>'));
  assert.ok(js.includes('&lt;script&gt;'), '绝不允许裸 <script> 穿透');
  assert.ok(!js.includes('<script>'));

  const json = highlightCode('{"a": 123, "ok": true}', 'json');
  assert.ok(json.includes('<span class="hl-key">&quot;a&quot;:</span>') || json.includes('hl-key'));
  assert.ok(json.includes('<span class="hl-num">123</span>'));

  const md = renderMarkdown('```ts\nconst n = 42;\n```');
  assert.ok(md.includes('data-lang="ts"'));
});

test('appearance 主题与外观配置：4 套主题、明暗模式、字号与壁纸毛玻璃归一化', () => {
  const def = normalizeSettings(null);
  assert.deepEqual(def.appearance, DEFAULT_APPEARANCE);

  const custom = normalizeSettings({
    appearance: { theme: 'forest', scheme: 'dark', fontSize: 'lg', bubbleGlass: false },
  });
  assert.equal(custom.appearance.theme, 'forest');
  assert.equal(custom.appearance.scheme, 'dark');
  assert.equal(custom.appearance.fontSize, 'lg');
  assert.equal(custom.appearance.bubbleGlass, false);

  const bad = normalizeSettings({ appearance: { theme: 'neon', scheme: 'purple', fontSize: 'xl' } });
  assert.deepEqual(bad.appearance, DEFAULT_APPEARANCE);
});

/** 在极简假环境里跑一遍首屏预置脚本，返回它写到根节点上的主题属性；stored 为 undefined 表示没存过 */
function runBootTheme(stored) {
  const dataset = {};
  vm.runInNewContext(readFileSync(new URL('../public/boot-theme.js', import.meta.url), 'utf8'), {
    document: { documentElement: { dataset } },
    localStorage: { getItem: (k) => (k === SETTINGS_KEY && stored !== undefined ? stored : null) },
  });
  return dataset;
}

test('出厂外观 = 暖沙阅读 + 浅色，首屏预置脚本与之一致', () => {
  assert.equal(DEFAULT_APPEARANCE.theme, 'sand');
  assert.equal(DEFAULT_APPEARANCE.scheme, 'light');

  // 没存过、存坏了、存了非法值：一律回落默认外观
  const fallback = { theme: DEFAULT_APPEARANCE.theme, scheme: DEFAULT_APPEARANCE.scheme };
  for (const stored of [undefined, '{oops', JSON.stringify({ appearance: null }), JSON.stringify({ appearance: { theme: 'neon', scheme: 'purple' } })]) {
    assert.deepEqual(runBootTheme(stored), fallback);
  }
  // 存过合法外观：首屏就按用户的选择显示，不先闪默认主题；单个字段非法时只回落该字段
  assert.deepEqual(runBootTheme(JSON.stringify({ appearance: { theme: 'forest', scheme: 'dark' } })), { theme: 'forest', scheme: 'dark' });
  assert.deepEqual(runBootTheme(JSON.stringify({ appearance: { theme: 'obsidian' } })), { theme: 'obsidian', scheme: 'light' });

  // 必须是外链而不是内联：APK 外壳的 CSP 是 script-src 'self'，内联脚本会被拦
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<script src="\/boot-theme\.js\?v=\d+"><\/script>/);
});

test('控制器初始状态即已存外观：默认主题与用户保存的不同时，冷启动不会先闪默认主题', () => {
  const saved = JSON.stringify({ appearance: { theme: 'forest', scheme: 'dark' } });
  globalThis.localStorage = { getItem: (k) => (k === SETTINGS_KEY ? saved : null) };
  try {
    const before = new AppController().state.settings.appearance;
    assert.equal(before.theme, 'forest');
    assert.equal(before.scheme, 'dark');
  } finally {
    delete globalThis.localStorage;
  }
  // 读不到存储时回落默认外观
  assert.deepEqual(new AppController().state.settings.appearance, DEFAULT_APPEARANCE);
});

test('手动浅色是完整的浅色：强调色与语义色一并压回浅色值', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const start = css.indexOf(":root[data-scheme='light'] {");
  assert.ok(start >= 0, '缺少强制浅色块');
  const block = css.slice(start, css.indexOf('}', start));
  for (const token of ['--accent:', '--accent-soft:', '--danger:', '--danger-soft:', '--ok:', '--ok-soft:', '--warn:']) {
    assert.ok(block.includes(token), `强制浅色块缺少 ${token}`);
  }
});

test('buildSandboxedDocument：自动注入运行时错误与 Promise 异常捕获 + 显式亮/暗模式变量', () => {
  const html = buildSandboxedDocument('<div>hi</div>', null, 'dark');
  assert.ok(html.includes('polaris:runtime-error'), '必须注入运行时错误上报');
  assert.ok(html.includes('unhandledrejection'), '必须捕获未处理 Promise 异常');
  assert.ok(html.includes('color-scheme:dark'), '手动深色模式必须注入深色变量');
});

test('会话精修操作：forkSession 分叉、deleteMessage 删单条、awaitingInteractiveBySession 后台待办追踪', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const doc = createSession('主线会话');
  doc.messages.push(
    { id: 'm1', role: 'user', at: 1, content: '第一问' },
    { id: 'm2', role: 'assistant', at: 2, content: '第一答' },
    { id: 'm3', role: 'user', at: 3, content: '第二问' },
    { id: 'm4', role: 'assistant', at: 4, content: '第二答' },
  );
  await repo.put(doc);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 404 });
  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    await ctrl.selectSession(doc.id);

    // 1. 从 m2 分叉新会话
    const forkedId = await ctrl.forkSession(doc.id, 'm2');
    assert.ok(forkedId);
    assert.equal(ctrl.state.sessionId, forkedId);
    assert.equal(ctrl.state.messages.length, 2, '分叉会话只保留 m1..m2');
    assert.equal((await repo.get(doc.id)).messages.length, 4, '原会话完好无损');

    // 2. 删除单条消息
    await ctrl.deleteMessage(forkedId, 'm2');
    assert.equal(ctrl.state.messages.length, 1);

    // 3. 后台交互待办追踪
    const p = ctrl.askInteractive({ callId: 'c_attn', kind: 'confirm', title: '确认部署', status: 'awaiting' });
    assert.equal(ctrl.state.awaitingInteractiveBySession[forkedId], '确认部署');
    ctrl.respondInteractive('c_attn', { confirmed: true });
    await p;
    assert.equal(ctrl.state.awaitingInteractiveBySession[forkedId], undefined);
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});
