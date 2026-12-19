import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  azimuthToCompass,
  buildPhoneControlTools,
  freqToMusicalNote,
  isCrossAppToolCall,
  isSensitivePhoneAutomate,
  loadNfcRules,
  loadPhonePrefs,
  matchNfcRule,
  parseNotificationIntel,
  saveNfcRules,
  savePhonePrefs,
} from '../src/core/phone-control.ts';
import { makeApprovalPolicy } from '../src/core/capabilities.ts';
import { runAgentLoop } from '../src/core/loop.ts';
import { normalizeSettings } from '../src/core/settings.ts';
import { AppController, formatOverlayPlainText } from '../src/app/controller.ts';
import { createSession, MemoryRepo } from '../src/core/sessions.ts';

function createMemKv() {
  const map = new Map();
  return {
    async get(k) { return map.get(k); },
    async set(k, v) { map.set(k, structuredClone(v)); },
  };
}

describe('phone-control v3.0 engine & 7 AI tools', () => {
  it('converts frequency Hz to musical note & cents accurately (A4=440Hz, C4=261.6Hz)', () => {
    const a4 = freqToMusicalNote(440);
    assert.equal(a4?.fullName, 'A4');
    assert.equal(a4?.cents, 0);

    const c4 = freqToMusicalNote(261.63);
    assert.equal(c4?.fullName, 'C4');
    assert.ok(Math.abs(c4?.cents ?? 99) <= 2);

    assert.equal(freqToMusicalNote(0), null);
    assert.equal(freqToMusicalNote(12), null);
  });

  it('maps compass azimuth degrees to 16 Chinese directions', () => {
    assert.equal(azimuthToCompass(0), '北');
    assert.equal(azimuthToCompass(90), '东');
    assert.equal(azimuthToCompass(180), '南');
    assert.equal(azimuthToCompass(270), '西');
    assert.equal(azimuthToCompass(45), '东北');
    assert.equal(azimuthToCompass(359), '北');
  });

  it('extracts OTP codes and WeChat/Alipay payment amounts from phone notifications', () => {
    const otpIntel = parseNotificationIntel({
      pkg: 'com.android.mms',
      title: '10690000',
      text: '【某平台】您的登录验证码是 482916，5分钟内有效，请勿泄露。',
    });
    assert.equal(otpIntel.otp, '482916');
    assert.equal(otpIntel.payment, undefined);

    const wxPay = parseNotificationIntel({
      pkg: 'com.tencent.mm',
      title: '微信支付',
      text: '微信支付凭证：向 瑞幸咖啡 付款￥18.50元',
    });
    assert.equal(wxPay.payment?.type, 'expense');
    assert.equal(wxPay.payment?.amount, 18.5);
    assert.equal(wxPay.payment?.source, 'wechat');
    assert.equal(wxPay.payment?.merchant, '瑞幸咖啡');

    const aliIncome = parseNotificationIntel({
      pkg: 'com.eg.android.AlipayGphone',
      title: '支付宝',
      text: '你已成功收款 120.00 元，已到账余额',
    });
    assert.equal(aliIncome.payment?.type, 'income');
    assert.equal(aliIncome.payment?.amount, 120);
    assert.equal(aliIncome.payment?.source, 'alipay');
  });

  it('persists phone prefs & NFC rules and matches tag UIDs case-insensitively', async () => {
    const kv = createMemKv();
    const def = await loadPhonePrefs(kv);
    assert.equal(def.bgKeepAlive, true);
    assert.equal(def.autoLedgerFromNotif, false);

    await savePhonePrefs(kv, { ...def, autoLedgerFromNotif: true });
    assert.equal((await loadPhonePrefs(kv)).autoLedgerFromNotif, true);

    await saveNfcRules(kv, [{ id: 'r1', uid: '04AABBCC', label: '书桌', action: 'ask', payload: '开始今日学习' }]);
    const loaded = await loadNfcRules(kv);
    assert.equal(matchNfcRule(loaded, '04aabbcc')?.label, '书桌');
    assert.equal(matchNfcRule(loaded, 'FFFFFF'), null);
  });

  it('runs all 7 phone control AI tools cleanly against stub native bridge', async () => {
    const calls = [];
    const bridge = {
      kind: 'shell',
      async device() { return { platform: 'android', actions: [] }; },
      async relay() { throw new Error('unused'); },
      async events() { return []; },
      async native(action, args) {
        calls.push({ action, args });
        if (action === 'vibrate') return { ok: true };
        if (action === 'torch') return { on: true };
        if (action === 'bg.keepalive') return { running: true };
        if (action === 'reminder.add') return { id: 42, title: args.title, at: Date.now() + 60000 };
        if (action === 'audio.level') return { db: 62.5, peak: 48, hz: 440 };
        if (action === 'sensors.read') return { azimuth: 90, pitch: 1.5, roll: -0.5, lux: 320 };
        if (action === 'app.launch') return { name: '微信', package: 'com.tencent.mm', launched: true };
        if (action === 'saf.write') return { name: args.name, bytes: 5 };
        if (action === 'a11y.click_text') return { clicked: true, text: args.text };
        if (action === 'notif.list') return { enabled: true, items: [{ id: 'n1', pkg: 'com.tencent.mm', title: '微信支付', text: '付款￥22.00元', at: 1 }] };
        return { ok: true };
      },
    };
    const tools = buildPhoneControlTools({ bridge: () => bridge, kv: createMemKv() });
    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.equal(tools.length, 7);

    const vibRes = await byName.get('phone_hardware').run({ action: 'vibrate', mode: 'heartbeat' });
    assert.ok(vibRes.text.includes('心跳'));
    assert.ok(Array.isArray(calls[0].args.pattern));

    const bgRes = await byName.get('phone_hardware').run({ action: 'bg_keepalive', on: true });
    assert.ok(bgRes.text.includes('运行中'));

    const remRes = await byName.get('phone_schedule').run({ action: 'reminder_add', title: '喝水', delaySeconds: 300 });
    assert.ok(remRes.text.includes('喝水'));

    const audioRes = await byName.get('phone_sensors').run({ mode: 'audio' });
    assert.ok(audioRes.text.includes('A4'));

    const sensRes = await byName.get('phone_sensors').run({ mode: 'sensors' });
    assert.ok(sensRes.text.includes('东'));

    const appRes = await byName.get('phone_share_launch').run({ action: 'app_launch', query: '微信' });
    assert.ok(appRes.text.includes('微信'));

    const fileRes = await byName.get('phone_files').run({ action: 'write', name: 'a.txt', text: 'hello' });
    assert.ok(fileRes.text.includes('a.txt'));

    const autoRes = await byName.get('phone_automate').run({ action: 'click_text', text: '发送' });
    assert.ok(autoRes.text.includes('已点击'));

    const notifRes = await byName.get('phone_notifications').run({ action: 'list' });
    assert.ok(notifRes.text.includes('¥22'));
  });

  it('supports cross-app screenshot, handoff resume with fresh screen tree, and sensitive-action gating', async () => {
    assert.equal(isSensitivePhoneAutomate({ action: 'click_text', text: '立即支付' }), true);
    assert.equal(isSensitivePhoneAutomate({ action: 'click_text', text: '确认订单' }), true);
    assert.equal(isSensitivePhoneAutomate({ action: 'click_text', text: '删除聊天' }), true);
    assert.equal(isSensitivePhoneAutomate({ action: 'click_text', text: '搜索' }), false);
    assert.equal(isSensitivePhoneAutomate({ action: 'tree' }), false);
    assert.equal(isSensitivePhoneAutomate({ action: 'screenshot' }), false);
    assert.equal(isSensitivePhoneAutomate({ action: 'handoff', reason: '请完成支付' }), false);

    assert.equal(isCrossAppToolCall('phone_automate', { action: 'click_text', text: '搜索' }), true);
    assert.equal(isCrossAppToolCall('phone_automate', { action: 'nfc_last' }), false);
    assert.equal(isCrossAppToolCall('phone_share_launch', { action: 'app_launch', query: '微信' }), true);
    assert.equal(isCrossAppToolCall('phone_share_launch', { action: 'share', text: 'hi' }), false);

    const balancedPolicy = makeApprovalPolicy(() => normalizeSettings({ autonomyMode: 'balanced' }));
    const yoloPolicy = makeApprovalPolicy(() => normalizeSettings({ autonomyMode: 'yolo' }));
    const autoToolStub = { name: 'phone_automate', capability: 'phone_control', mutating: true, risk: 'computer' };
    assert.equal(balancedPolicy(autoToolStub, { action: 'click_text', text: '立即支付' }), true);
    assert.equal(balancedPolicy(autoToolStub, { action: 'click_text', text: '搜索' }), false);
    assert.equal(yoloPolicy(autoToolStub, { action: 'click_text', text: '立即支付' }), false);

    let handoffReasonSeen = '';
    const bridge = {
      kind: 'shell',
      async device() { return { platform: 'android', actions: [] }; },
      async relay() { throw new Error('unused'); },
      async events() { return []; },
      async native(action) {
        if (action === 'a11y.screenshot') {
          return { dataUrl: 'data:image/jpeg;base64,AAAA', mime: 'image/jpeg', width: 360, height: 780, screenW: 1080, screenH: 2340, package: 'com.tencent.mm' };
        }
        if (action === 'a11y.tree') {
          return {
            package: 'com.tencent.mm',
            screenW: 1080,
            screenH: 2340,
            count: 2,
            nodes: [
              { text: '支付成功', id: 'pay_ok', cls: 'TextView', cx: 540, cy: 400 },
              { text: '完成', id: 'btn_done', cls: 'Button', clickable: true, cx: 540, cy: 1800 },
            ],
          };
        }
        return { ok: true };
      },
    };
    const tools = buildPhoneControlTools({
      bridge: () => bridge,
      kv: createMemKv(),
      requestHandoff: async (reason) => {
        handoffReasonSeen = reason;
        return { resumed: true, note: '已输完密码' };
      },
    });
    const autoTool = tools.find((t) => t.name === 'phone_automate');

    const shot = await autoTool.run({ action: 'screenshot' });
    assert.equal(shot.image?.mime, 'image/jpeg');
    assert.equal(shot.image?.data, 'AAAA');
    assert.ok(shot.text.includes('1080x2340'));

    const tree = await autoTool.run({ action: 'tree' });
    assert.ok(tree.text.includes('#btn_done'));
    assert.ok(tree.text.includes('screenshot'), 'sparse tree should suggest screenshot fallback');

    const handoff = await autoTool.run({ action: 'handoff', reason: '请完成指纹支付确认' });
    assert.equal(handoffReasonSeen, '请完成指纹支付确认');
    assert.ok(handoff.text.includes('支付成功'));
    assert.ok(handoff.text.includes('已输完密码'));
  });

  it('pauses and resumes runAgentLoop cleanly via beforeStep/beforeTool hooks without dropping context', async () => {
    let releasePause;
    let pausedReached = false;
    let modelCalls = 0;
    const pauseGate = new Promise((r) => { releasePause = r; });
    const ac = new AbortController();

    const runPromise = runAgentLoop({
      messages: [{ role: 'user', content: '打开美团点餐' }],
      tools: [
        {
          name: 'mock_step',
          capability: 'phone_control',
          label: '模拟动作',
          description: 'test',
          parameters: { type: 'object', properties: {} },
          run: async () => 'done-step',
        },
      ],
      signal: ac.signal,
      hooks: {
        beforeTool: async () => {
          pausedReached = true;
          await pauseGate;
        },
      },
      model: async () => {
        modelCalls += 1;
        if (modelCalls === 1) {
          return { text: '', reasoning: '', toolCalls: [{ id: 'c1', name: 'mock_step', argsText: '{}' }], finishReason: 'tool_calls' };
        }
        return { text: '全部操作已完成', reasoning: '', toolCalls: [], finishReason: 'stop' };
      },
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pausedReached, true, 'loop should suspend inside beforeTool while paused');
    assert.equal(modelCalls, 1, 'second model step must wait until resumed');

    releasePause();
    const res = await runPromise;
    assert.equal(res.stopped, 'done');
    assert.equal(res.text, '全部操作已完成');
    assert.equal(modelCalls, 2);
  });

  it('supports overlay quick-chat text formatting, handoff-with-message resume, and sync snapshot', async () => {
    assert.equal(formatOverlayPlainText('```js\nconsole.log(1)\n```\n\n\n完成'), 'console.log(1)\n\n完成');
    assert.ok(formatOverlayPlainText('a'.repeat(50), 20).startsWith('…'));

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
      globalThis.document = { visibilityState: 'hidden', hidden: true, addEventListener() {}, removeEventListener() {} };
    }

    const overlayUpdates = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/~native/device.info')) {
        return new Response(JSON.stringify({ ok: true, data: { platform: 'android', actions: ['overlay.update', 'bg.keepalive'] } }), { status: 200 });
      }
      if (u.includes('/~native/overlay.update')) {
        overlayUpdates.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ ok: true, data: { shown: true } }), { status: 200 });
      }
      if (u.includes('/~native/')) {
        return new Response(JSON.stringify({ ok: true, data: { ok: true } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, data: [] }), { status: 200 });
    };

    const ctrl = new AppController();
    const map = new Map();
    const memKv = { get: (k) => map.get(k) ?? null, set: (k, v) => map.set(k, v), remove: (k) => map.delete(k) };
    const repo = new MemoryRepo();
    const s0 = createSession('浮窗测试');
    s0.messages.push({ id: 'u1', role: 'user', at: 1, content: '帮我看一下订单' });
    s0.messages.push({ id: 'a1', role: 'assistant', at: 2, content: '已为你打开订单页' });
    await repo.put(s0);
    try {
      await ctrl.init(repo, memKv);
      await ctrl.selectSession(s0.id);
      ctrl.pushOverlaySnapshot();
      assert.ok(overlayUpdates.some((u) => u.replyText === '已为你打开订单页' && u.userText === '帮我看一下订单'));

      // Start a handoff wait and resolve it by sending a message from the overlay!
      const handoffPromise = ctrl.requestCrossAppHandoff('请选好地址后发消息告诉我');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(ctrl.state.crossAppTask?.mode, 'handoff');

      await ctrl.handleOverlaySend('已选公司地址，继续');
      const hRes = await handoffPromise;
      assert.equal(hRes.resumed, true);
      assert.equal(hRes.note, '已选公司地址，继续');
      assert.equal(ctrl.state.crossAppTask?.mode, 'running');
      assert.ok(overlayUpdates.some((u) => u.userText === '已选公司地址，继续'));
    } finally {
      ctrl.stopPolling();
      globalThis.fetch = origFetch;
    }
  });
});
