import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo } from '../src/core/sessions.ts';

function installNodeGlobals(hidden = false) {
  const listeners = new Map();
  globalThis.window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };
  globalThis.document = {
    hidden,
    visibilityState: hidden ? 'hidden' : 'visible',
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener() {},
  };
  return {
    setHidden(nextHidden) {
      globalThis.document.hidden = nextHidden;
      globalThis.document.visibilityState = nextHidden ? 'hidden' : 'visible';
      const fn = listeners.get('visibilitychange');
      if (fn) fn();
    },
  };
}

function memKv() {
  const m = new Map();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), remove: (k) => m.delete(k) };
}

function attachFakeBridge(ctrl, fake) {
  ctrl.bridge = fake.bridge;
  ctrl.store.set((s) => ({
    device: {
      ...(s.device ?? { platform: 'android', name: 'TestPhone', appVersion: '3.5.0', actions: [] }),
      actions: ['overlay.update', 'bg.keepalive', 'vibrate'],
    },
  }));
}

function makeFakeBridge() {
  const calls = [];
  const eventsQueue = [];
  let seq = 0;
  return {
    calls,
    pushEvent(type, data) {
      eventsQueue.push({ epoch: 'e1', id: ++seq, type, data });
    },
    bridge: {
      kind: 'android',
      native: async (action, args) => {
        calls.push({ action, args });
        return {};
      },
      relay: async () => new Response('{}', { status: 200 }),
      events: async () => eventsQueue.splice(0, eventsQueue.length),
    },
  };
}

describe('overlay interactive blocking form bridge v3.5', () => {
  it('pushes blocking interactive form to overlay in background, resolves via overlay-action, and clears overlay state', async () => {
    installNodeGlobals(true);
    const repo = new MemoryRepo();
    const fake = makeFakeBridge();
    const { calls, pushEvent } = fake;
    const ctrl = new AppController();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('nope', { status: 404 });

    try {
      await ctrl.init(repo, memKv());
      attachFakeBridge(ctrl, fake);
      const iaTool = ctrl.state.caps.find((c) => c.id === 'interactive')?.tools.find((t) => t.name === 'interactive');
      assert.ok(iaTool);

      const cards = [];
      const ac = new AbortController();
      const runPromise = iaTool.run(
        {
          kind: 'form',
          title: '外卖下单确认',
          description: '请补充收货备注',
          fields: [
            { name: 'address', label: '地址', type: 'text', required: true },
            { name: 'spicy', label: '辣度', type: 'select', options: ['不辣', '微辣', '特辣'] },
            { name: 'utensils', label: '需要餐具', type: 'checkbox', defaultValue: true },
          ],
        },
        { callId: 'call_ov_form_1', signal: ac.signal, setCard: (c) => cards.push(c) },
      );

      // 后台触发 interactive 后应自动同步到原生悬浮窗并震动提醒
      assert.equal(ctrl.state.crossAppTask?.mode, 'interactive');
      assert.equal(ctrl.state.crossAppTask?.interactive?.callId, 'call_ov_form_1');
      const overlayPush = calls.find((c) => c.action === 'overlay.update' && c.args?.mode === 'interactive');
      assert.ok(overlayPush, '应调用 overlay.update 推送 interactive');
      assert.equal(overlayPush.args.interactive.kind, 'form');
      assert.equal(overlayPush.args.interactive.fields.length, 3);
      assert.ok(calls.some((c) => c.action === 'vibrate'), '后台阻塞交互应轻震提醒');

      // 模拟用户在系统悬浮窗提交答案
      pushEvent('overlay-action', {
        action: 'interactive_submit',
        callId: 'call_ov_form_1',
        answer: { address: '科技园 B 栋', spicy: '微辣', utensils: true },
      });
      await ctrl.pollEvents(true);

      const out = await runPromise;
      assert.deepEqual(JSON.parse(out.text), { address: '科技园 B 栋', spicy: '微辣', utensils: true });
      assert.equal(out.card.data.interactive.status, 'answered');
      // 无活跃运行会话时提交后应清空悬浮窗，不残留旧表单
      assert.equal(ctrl.state.crossAppTask, null);
    } finally {
      ctrl.stopPolling();
      globalThis.fetch = origFetch;
    }
  });

  it('auto-pushes existing foreground pending interactive when app moves to background, and clears overlay if answered in main app', async () => {
    const env = installNodeGlobals(false);
    const repo = new MemoryRepo();
    const fake = makeFakeBridge();
    const { calls } = fake;
    const ctrl = new AppController();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('nope', { status: 404 });

    try {
      await ctrl.init(repo, memKv());
      attachFakeBridge(ctrl, fake);
      const ac = new AbortController();
      const pending = ctrl.askInteractive(
        {
          callId: 'call_ov_q_2',
          kind: 'question',
          title: '选择导出格式',
          options: ['PDF', 'Markdown'],
          status: 'awaiting',
        },
        ac.signal,
      );

      // 前台普通对话不会强行弹系统悬浮窗
      assert.equal(ctrl.state.crossAppTask, null);

      // 用户切走去别的 App（document 变 hidden）→ 自动接力推到悬浮窗
      env.setHidden(true);
      assert.equal(ctrl.state.crossAppTask?.mode, 'interactive');
      assert.equal(ctrl.state.crossAppTask?.interactive?.callId, 'call_ov_q_2');

      // 若用户后来切回主 App 直接点选提交，悬浮窗状态也应同步消退
      const ok = ctrl.respondInteractive('call_ov_q_2', { selected: 'Markdown' });
      assert.equal(ok, true);
      const ans = await pending;
      assert.deepEqual(ans, { selected: 'Markdown' });
      assert.equal(ctrl.state.crossAppTask, null);
      assert.ok(calls.some((c) => c.action === 'overlay.update' && c.args?.visible === false));
    } finally {
      ctrl.stopPolling();
      globalThis.fetch = origFetch;
    }
  });

  it('restores pending interactive card on overlay sync (expand orb)', async () => {
    installNodeGlobals(false);
    const repo = new MemoryRepo();
    const fake = makeFakeBridge();
    const { calls } = fake;
    const ctrl = new AppController();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('nope', { status: 404 });

    try {
      await ctrl.init(repo, memKv());
      attachFakeBridge(ctrl, fake);
      const ac = new AbortController();
      const pending = ctrl.askInteractive(
        {
          callId: 'call_ov_confirm_3',
          kind: 'confirm',
          title: '确认发送邮件？',
          description: '将发给 3 位收件人',
          status: 'awaiting',
        },
        ac.signal,
      );

      // 用户在任意界面点开悬浮球触发 sync → 立即把待答交互卡同步进浮窗
      ctrl.pushOverlaySnapshot();
      assert.equal(ctrl.state.crossAppTask?.mode, 'interactive');
      assert.equal(ctrl.state.crossAppTask?.interactive?.kind, 'confirm');
      assert.ok(calls.some((c) => c.action === 'overlay.update' && c.args?.interactive?.callId === 'call_ov_confirm_3'));

      // 取消 abort 时应自动结束并清理浮窗
      ac.abort();
      const ans = await pending;
      assert.equal(ans.__cancelled, true);
      assert.equal(ctrl.state.crossAppTask, null);
    } finally {
      ctrl.stopPolling();
      globalThis.fetch = origFetch;
    }
  });
});
