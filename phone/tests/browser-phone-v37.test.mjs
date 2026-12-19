import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pruneHistoryImages, runAgentLoop } from '../src/core/loop.ts';
import { buildPhoneControlTools, isSensitivePhoneAutomate } from '../src/core/phone-control.ts';
import { AppController, lastThinkingLine } from '../src/app/controller.ts';
import { MemoryRepo } from '../src/core/sessions.ts';

function memKv() {
  const m = new Map();
  return {
    get: (k) => (m.has(k) ? m.get(k) : null),
    set: (k, v) => { m.set(k, v); },
    remove: (k) => { m.delete(k); },
  };
}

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

describe('phone automation & overlay thinking stream v3.7', () => {
  it('prunes older tool screenshots in loop history while keeping the latest N images', () => {
    const mkShot = (tag) => ({
      role: 'user',
      content: [
        { type: 'text', text: '（上面这次工具调用返回的图片如下）' },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${tag}` } },
      ],
    });
    const history = [
      { role: 'user', content: '帮我操作手机' },
      mkShot('IMG_1'),
      { role: 'assistant', content: 'step 1' },
      mkShot('IMG_2'),
      { role: 'assistant', content: 'step 2' },
      mkShot('IMG_3'),
      { role: 'assistant', content: 'step 3' },
      mkShot('IMG_4'),
    ];
    const pruned = pruneHistoryImages(history, 2);
    assert.equal(typeof pruned[1].content, 'string');
    assert.ok(pruned[1].content.includes('已省略'));
    assert.equal(typeof pruned[3].content, 'string');
    assert.ok(Array.isArray(pruned[5].content));
    assert.ok(Array.isArray(pruned[7].content));
    assert.equal(pruned[5].content[1].image_url.url, 'data:image/jpeg;base64,IMG_3');
    assert.equal(pruned[7].content[1].image_url.url, 'data:image/jpeg;base64,IMG_4');
  });

  it('supports A11y [ref] tree, click_ref, input_ref, batch, vd_status and nested sensitive check', async () => {
    assert.equal(
      isSensitivePhoneAutomate({
        action: 'batch',
        steps: [
          { action: 'click_ref', ref: 1 },
          { action: 'click_text', text: '确认支付' },
        ],
      }),
      true,
    );
    assert.equal(
      isSensitivePhoneAutomate({
        action: 'batch',
        steps: [
          { action: 'click_ref', ref: 1 },
          { action: 'input_ref', ref: 2, text: '咖啡' },
        ],
      }),
      false,
    );

    const calls = [];
    const bridge = {
      kind: 'shell',
      async device() { return { platform: 'android', actions: [] }; },
      async relay() { throw new Error('unused'); },
      async events() { return []; },
      async native(action, args) {
        calls.push({ action, args });
        if (action === 'a11y.tree') {
          return {
            package: 'com.demo.app',
            count: 2,
            screenW: 1080,
            screenH: 2400,
            nodes: [
              { ref: 1, text: '搜索框', editable: true, cx: 500, cy: 180 },
              { ref: 2, text: '搜索', clickable: true, cx: 960, cy: 180 },
            ],
          };
        }
        if (action === 'a11y.click_ref') return { clicked: true, ref: args.ref, package: 'com.demo.app', screenHint: '输入态' };
        if (action === 'a11y.batch') return { ok: true, executed: 2, total: 2, package: 'com.demo.app', screenHint: '结果列表' };
        if (action === 'vd.status') return { androidSupported: true, shizukuInstalled: false, mode: 'a11y-auto-yield', hint: '自动让路模式' };
        return { ok: true };
      },
    };
    const tools = buildPhoneControlTools({
      bridge: () => bridge,
      kv: { get: async () => null, set: async () => {} },
    });
    const auto = tools.find((t) => t.name === 'phone_automate');
    const treeOut = await auto.run({ action: 'tree' });
    assert.ok(treeOut.text.includes('[1] 搜索框'));
    assert.ok(treeOut.text.includes('[2] 搜索'));

    const clickOut = await auto.run({ action: 'click_ref', ref: 1 });
    assert.ok(clickOut.text.includes('精准点击控件 [1]'));

    const batchOut = await auto.run({
      action: 'batch',
      steps: [{ action: 'input_ref', ref: 1, text: '美式咖啡' }, { action: 'click_ref', ref: 2 }],
    });
    assert.ok(batchOut.text.includes('复合连招全部完成（已执行 2/2 步）'));

    const vdOut = await auto.run({ action: 'vd_status' });
    assert.ok(vdOut.text.includes('自动让路模式'));
  });

  it('extracts lastThinkingLine and mirrors reasoning stream + auto-yield + parallel chat on overlay', async () => {
    assert.equal(lastThinkingLine('第一步：先打开应用\n- 第二步：检查搜索框'), '第二步：检查搜索框');

    // 验证 runAgentLoop 内部截图滑动窗口在多步调用中生效
    let seenImagesPerCall = [];
    let callIdx = 0;
    const shotTool = {
      name: 'mock_shot',
      label: '截屏',
      description: 'shot',
      parameters: { type: 'object', properties: {} },
      capability: 'phone_control',
      run: async () => ({ text: `shot-${callIdx}`, image: { mime: 'image/jpeg', data: `B64_${callIdx}` } }),
    };
    const loopRes = await runAgentLoop({
      messages: [{ role: 'user', content: '连续截屏3次' }],
      tools: [shotTool],
      signal: new AbortController().signal,
      config: { maxHistoryImages: 2 },
      model: async (msgs) => {
        const imgCount = msgs.filter((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')).length;
        seenImagesPerCall.push(imgCount);
        callIdx += 1;
        if (callIdx <= 3) {
          return {
            text: '',
            reasoning: `思考第${callIdx}轮`,
            toolCalls: [{ id: `c${callIdx}`, name: 'mock_shot', argsText: '{}' }],
          };
        }
        return { text: '全部完成', reasoning: '总结完毕', toolCalls: [] };
      },
    });
    assert.equal(loopRes.stopped, 'done');
    assert.deepEqual(seenImagesPerCall, [0, 1, 2, 2], '第4轮调用模型时历史工具截图应自动裁剪为最近2张');

    // 验证 AppController 悬浮窗思考流推送、用户切应用自动让路(a11y-user-away)、切后台自动拉起与另开并行闲聊
    const env = installNodeGlobals(false);
    const overlayUpdates = [];
    const ctrl = new AppController();
    const repo = new MemoryRepo();
    await ctrl.init(repo, memKv());
    // 注入 stub bridge（模拟 Android 原生壳）
    const fakeBridge = {
      kind: 'shell',
      async device() {
        return {
          platform: 'android',
          actions: ['overlay.update', 'bg.keepalive', 'a11y.watch_target', 'app.launch'],
        };
      },
      async relay() { throw new Error('unused'); },
      async events() { return []; },
      async native(action, args) {
        if (action === 'overlay.update') {
          overlayUpdates.push(args);
          return { shown: true, permission: true };
        }
        return { ok: true };
      },
    };
    ctrl['bridge'] = fakeBridge;
    ctrl.store.set({
      device: { platform: 'android', actions: ['overlay.update', 'bg.keepalive', 'a11y.watch_target', 'app.launch'] },
    });

    // 1. 默认 bgAutoOverlay=false：普通纯对话切到后台绝不自动弹悬浮窗打扰用户
    const bgSid = 'sess_bg_thinking';
    ctrl['aborts'].set(bgSid, new AbortController());
    ctrl.store.set({
      sessionId: bgSid,
      turns: {
        [bgSid]: {
          sessionId: bgSid,
          assistantId: 'a1',
          text: '',
          reasoning: '先分析网页结构\n准备检索关键词',
          tools: [],
          blocks: [],
          approval: null,
          startedAt: Date.now() - 2000,
          firstTokenAt: Date.now() - 1500,
        },
      },
    });
    env.setHidden(true);
    assert.equal(overlayUpdates.length, 0, '普通纯对话默认切后台不应弹出悬浮窗');

    // 1.5 开启 bgAutoOverlay=true 后切后台才自动推送思考流到小圆球；点隐藏(dismiss)后关闭且本轮不再弹出
    ctrl.store.set((s) => ({ phonePrefs: { ...s.phonePrefs, bgAutoOverlay: true } }));
    env.setHidden(true);
    const bgOv = overlayUpdates[overlayUpdates.length - 1];
    assert.equal(bgOv.mode, 'running');
    assert.equal(bgOv.phase, 'thinking');
    assert.ok(bgOv.thinking.includes('准备检索关键词'));

    ctrl['handleEvent']({ id: 99, epoch: 'e1', type: 'overlay-action', data: { action: 'dismiss' } });
    assert.equal(ctrl.state.crossAppTask, null);
    const prevCount = overlayUpdates.length;
    env.setHidden(true);
    assert.equal(overlayUpdates.length, prevCount, '本轮已点隐藏后再次切后台不得重复弹出');

    // 2. 模拟活跃跨 App 任务并触发用户切走应用事件 -> 自动暂停让路
    const sid = 'sess_auto_yield';
    ctrl['activeCrossAppSessionId'] = sid;
    ctrl['aborts'].set(sid, new AbortController());
    ctrl.store.set({
      crossAppTask: {
        sessionId: sid,
        mode: 'running',
        phase: 'thinking',
        step: 2,
        title: '思考：查找按钮',
        detail: '查找按钮',
        appName: 'com.target.app',
        logs: ['#1 打开应用 ✓'],
        thinking: '正在定位搜索入口',
        startedAt: Date.now() - 3000,
      },
    });

    ctrl['handleEvent']({
      id: 1,
      epoch: 'e1',
      type: 'a11y-user-away',
      data: { currentPkg: 'com.tencent.mm', expectedPkg: 'com.target.app' },
    });

    assert.equal(ctrl.state.crossAppTask?.mode, 'paused');
    assert.ok(ctrl.state.crossAppTask?.detail.includes('自动暂停让路'));
    const lastOv = overlayUpdates[overlayUpdates.length - 1];
    assert.equal(lastOv.mode, 'paused');
    assert.equal(lastOv.thinking, '正在定位搜索入口');

    // 3. 验证悬浮窗一键「另开闲聊」不会覆盖或中止原后台会话
    ctrl.startOverlayParallelChat();
    assert.equal(ctrl['overlayChatSessionId'], '__new__');
    assert.equal(ctrl['aborts'].has(sid), true);
    ctrl.stopPolling();
  });
});
