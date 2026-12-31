/**
 * 浏览器体验修复回归（docs/phone-experience-repair-plan.md 1C-1 / 1C-2 / 2D / 第 5 批热点）：
 * - 1C-2 browser_watch 后台巡检不得折叠前台、不得抢占当前标签/UA/焦点：没有独立后台目标时排队或返回占用提示。
 * - 2D 视口几何 rAF 合帧只提交最新值；隐藏立即撤销。
 * - 2D 导航状态用目标标签+导航序号，迟到回调不改当前地址。
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo } from '../src/core/sessions.ts';
import { EMPTY_WEB_BROWSER, normalizeBrowserTarget } from '../src/core/browser.ts';

function installNodeGlobals() {
  const docListeners = new Map();
  const winListeners = new Map();
  const rafQueue = [];
  globalThis.window = {
    addEventListener: (t, fn) => { winListeners.set(t, fn); },
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame: () => {},
    innerWidth: 390,
    innerHeight: 844,
    location: { origin: 'http://127.0.0.1:5180' },
  };
  globalThis.document = {
    visibilityState: 'visible',
    hidden: false,
    addEventListener: (t, fn) => { docListeners.set(t, fn); },
    removeEventListener: () => {},
  };
  globalThis.CustomEvent = globalThis.CustomEvent || class CustomEvent extends Event {
    constructor(type, init) { super(type); this.detail = init?.detail; }
  };
  return {
    flushRaf() { while (rafQueue.length) rafQueue.shift()(); },
    fireVisibility() { const fn = docListeners.get('visibilitychange'); if (fn) fn(); },
  };
}

function memKv() {
  const m = new Map();
  return {
    get: (k) => (m.has(k) ? m.get(k) : null),
    set: (k, v) => { m.set(k, v); },
    remove: (k) => { m.delete(k); },
  };
}

function makeController(nativeHandler) {
  const env = installNodeGlobals();
  const ctrl = new AppController();
  const calls = [];
  const fakeBridge = {
    kind: 'shell',
    async device() { return { platform: 'android', actions: ['browser.open', 'browser.viewport', 'browser.tabs'] }; },
    async relay() { throw new Error('unused'); },
    async events() { return []; },
    async native(action, args) {
      calls.push({ action, args: args ?? {} });
      if (nativeHandler) return nativeHandler(action, args ?? {});
      return { ok: true };
    },
  };
  return { env, ctrl, calls, bridge: fakeBridge, async init() {
    await ctrl.init(new MemoryRepo(), memKv());
    ctrl['bridge'] = fakeBridge;
    ctrl.store.set({ device: { platform: 'android', actions: ['browser.open', 'browser.viewport', 'browser.tabs'] } });
  } };
}

describe('1C-2 browser_watch background does not hijack the foreground browser', () => {
  it('browserExtractForWatch never forces collapse and requests an isolated background tab', async () => {
    const { ctrl, calls, init } = makeController((action) => {
      if (action === 'browser.open') return { opened: true, mode: 'floating', title: 'T', text: '正文', url: 'https://x.example' };
      if (action === 'browser.tabs') return { tabs: [], count: 0, activeTab: 0 };
      return { ok: true };
    });
    await init();
    const out = await ctrl['browserExtractForWatch']('https://spa.example/news');
    assert.equal(out.text, '正文');
    const open = calls.find((c) => c.action === 'browser.open');
    assert.ok(open, '应调用 browser.open');
    assert.notEqual(open.args.mode, 'collapsed', '后台巡检不得强制折叠前台浏览器');
    assert.notEqual(open.args.forceMode, true, '后台巡检不得覆写用户当前形态');
    assert.equal(open.args.background, true, '后台巡检应声明 background 语义');
    assert.equal(open.args.backgroundTab, true, '后台巡检应请求独立后台标签，不抢占当前标签/焦点/UA');
  });

  it('reports occupancy instead of hijacking when no isolated background tab is available', async () => {
    const { ctrl, init } = makeController((action) => {
      if (action === 'browser.open') {
        const err = new Error('前台浏览器正被用户使用，暂无空闲后台标签');
        err.code = 'occupied';
        throw err;
      }
      return { ok: true };
    });
    await init();
    await assert.rejects(
      () => ctrl['browserExtractForWatch']('https://spa.example/news'),
      /占用|使用|busy|occupied/i,
      '没有独立后台目标时应返回占用提示，而不是折叠前台',
    );
    const wb = ctrl.state.webBrowser;
    assert.notEqual(wb.mode, 'collapsed', '前台浏览器形态不得被后台巡检改变');
  });
});

describe('viewport geometry coalescing (rAF, latest-wins)', () => {
  it('coalesces bursts into one bridge call with only the latest rect', async () => {
    const { env, ctrl, calls, init } = makeController();
    await init();
    ctrl.updateBrowserViewport({ left: 0, top: 0.1, right: 1, bottom: 0.9 });
    ctrl.updateBrowserViewport({ left: 0, top: 0.2, right: 1, bottom: 0.9 });
    ctrl.updateBrowserViewport({ left: 0, top: 0.3, right: 1, bottom: 0.9 });
    assert.equal(calls.filter((c) => c.action === 'browser.viewport').length, 0, '合帧窗口内不得逐次提交');
    env.flushRaf();
    const vpCalls = calls.filter((c) => c.action === 'browser.viewport');
    assert.equal(vpCalls.length, 1, '多次测量只提交最新一次');
    assert.equal(vpCalls[0].args.top, 0.3, '只提交最新值');
    assert.ok(vpCalls[0].args.seq > 0, '提交必须携带递增序号');
  });

  it('hidden rects are sent immediately, bypassing the coalescing window', async () => {
    const { env, ctrl, calls, init } = makeController();
    await init();
    ctrl.updateBrowserViewport({ left: 0, top: 0.1, right: 1, bottom: 0.9 });
    env.flushRaf();
    ctrl.updateBrowserViewport(null);
    const vpCalls = calls.filter((c) => c.action === 'browser.viewport');
    assert.equal(vpCalls.length, 2, '隐藏撤销必须立即提交，不等下一帧');
    assert.equal(vpCalls[vpCalls.length - 1].args.visible, false, '隐藏时提交 visible=false');
    assert.ok(vpCalls[vpCalls.length - 1].args.seq > vpCalls[0].args.seq, '关闭信号也参与序号排序');
  });

  it('a queued rect is superseded by a later hide in the same frame', async () => {
    const { env, ctrl, calls, init } = makeController();
    await init();
    ctrl.updateBrowserViewport({ left: 0, top: 0.1, right: 1, bottom: 0.9 });
    ctrl.updateBrowserViewport(null);
    env.flushRaf();
    const vpCalls = calls.filter((c) => c.action === 'browser.viewport');
    assert.equal(vpCalls.length, 1, '同帧内先显示后隐藏只结算一次');
    assert.equal(vpCalls[0].args.visible, false, '隐藏优先');
  });
});

describe('2D navigation state keyed by target tab + nav seq', () => {
  it('late browser-layout events from an older navigation do not rewrite the current address', async () => {
    const { ctrl, init } = makeController();
    await init();
    ctrl.store.set((s) => ({ webBrowser: { ...s.webBrowser, workspace: true, visible: true, url: 'https://old.example/start' } }));

    // 导航到新页：native 侧先回报 navSeq=1 的地址
    const p1 = (async () => {
      await Promise.resolve();
      ctrl['handleEvent']({ id: 1, epoch: 'e1', type: 'browser-layout', data: { mode: 'workspace', workspace: true, url: 'https://new.example/page', navSeq: 1 } });
    })();
    await p1;
    assert.equal(ctrl.state.webBrowser.url, 'https://new.example/page');

    // 迟到的旧导航回调（navSeq=0）不得改回旧地址
    ctrl['handleEvent']({ id: 2, epoch: 'e1', type: 'browser-layout', data: { mode: 'workspace', workspace: true, url: 'https://old.example/start', navSeq: 0 } });
    assert.equal(ctrl.state.webBrowser.url, 'https://new.example/page', '迟到回调不得改当前地址');
  });
});
