import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { highlightCode } from '../src/core/highlight.ts';
import { buildSandboxedDocument } from '../src/core/htmltext.ts';
import { renderMarkdown } from '../src/core/markdown.ts';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';
import { DEFAULT_APPEARANCE, normalizeSettings } from '../src/core/settings.ts';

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
