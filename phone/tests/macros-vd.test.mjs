import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMacroTools,
  deleteMacro,
  extractMacroStepsFromTraces,
  loadMacros,
  replayMacro,
  upsertMacro,
} from '../src/core/macros.ts';
import { buildPhoneControlTools, loadPhonePrefs, savePhonePrefs } from '../src/core/phone-control.ts';

function asyncKv() {
  const m = new Map();
  return {
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async set(k, v) { m.set(k, v); },
  };
}

describe('Phase 3: action macros & Shizuku virtual display', () => {
  it('extracts deterministic replayable steps while filtering readonly and sensitive payment actions', () => {
    const traces = [
      { id: 't1', name: 'browser_open', args: { url: 'https://github.com/trending', background: true }, status: 'done' },
      { id: 't2', name: 'browser_act', args: { action: 'find', query: 'AI' }, status: 'done' }, // readonly -> filtered
      { id: 't3', name: 'browser_act', args: { action: 'click', targetText: 'TypeScript' }, status: 'done' },
      { id: 't4', name: 'phone_automate', args: { action: 'tree' }, status: 'done' }, // readonly -> filtered
      { id: 't5', name: 'phone_automate', args: { action: 'click_text', text: '确认支付' }, status: 'done' }, // sensitive -> filtered
      { id: 't6', name: 'phone_automate', args: { action: 'click_ref', ref: 3 }, status: 'done' },
      { id: 't7', name: 'browser_act', args: { action: 'click', ref: 9 }, status: 'error' }, // failed -> filtered
    ];
    const steps = extractMacroStepsFromTraces(traces);
    assert.equal(steps.length, 3);
    assert.equal(steps[0].tool, 'browser_open');
    assert.equal(steps[1].tool, 'browser_act');
    assert.equal(steps[1].args.action, 'click');
    assert.equal(steps[2].tool, 'phone_automate');
    assert.equal(steps[2].args.action, 'click_ref');
  });

  it('persists, replays fast without LLM, stops accurately on failure, and supports AI action_macro tool', async () => {
    const kv = asyncKv();
    const saved = await upsertMacro(kv, {
      name: '每日查趋势',
      description: '打开 GitHub 趋势并筛选',
      steps: [
        { tool: 'browser_open', args: { url: 'https://github.com/trending', background: true }, delayMs: 0 },
        { tool: 'browser_act', args: { action: 'click', targetText: 'TypeScript' }, delayMs: 0 },
      ],
    });
    assert.equal(saved.target, 'browser');
    assert.equal((await loadMacros(kv)).length, 1);

    // 1. 成功高速回放
    const executed = [];
    const okRes = await replayMacro(
      saved,
      async (tool, args) => {
        executed.push({ tool, args });
        return { text: `done:${tool}` };
      },
      { defaultDelayMs: 0 },
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.executed, 2);
    assert.equal(executed.length, 2);

    // 2. 第 2 步界面变化抛错 -> 精确汇报 failedStep=2 交回 AI 接管
    let idx = 0;
    const failRes = await replayMacro(
      saved,
      async () => {
        idx += 1;
        if (idx === 2) throw new Error('未找到目标元素');
        return 'ok';
      },
      { defaultDelayMs: 0 },
    );
    assert.equal(failRes.ok, false);
    assert.equal(failRes.failedStep, 2);
    assert.ok(failRes.error?.includes('未找到目标元素'));

    // 3. AI 工具 record_from_last -> list -> run -> delete 全链路
    const recentTraces = [
      { id: 'r1', name: 'phone_share_launch', args: { action: 'app_launch', query: '高德' }, status: 'done' },
      { id: 'r2', name: 'phone_automate', args: { action: 'click_text', text: '回家' }, status: 'done' },
    ];
    const [macroTool] = buildMacroTools({
      kv,
      getRecentTraces: () => recentTraces,
      executeTool: async (name) => ({ text: `ok:${name}` }),
    });
    const recOut = await macroTool.run({ action: 'record_from_last', name: '一键回家导航' });
    assert.ok(recOut.text.includes('已将最近 2 步成功操作保存为技能宏'));

    const listOut = await macroTool.run({ action: 'list' });
    assert.ok(listOut.text.includes('一键回家导航'));

    const runOut = await macroTool.run({ action: 'run', name: '一键回家导航', delayMs: 0 });
    assert.ok(runOut.text.includes('高速回放完成（共 2/2 步'));

    const delOut = await macroTool.run({ action: 'delete', name: '一键回家导航' });
    assert.ok(delOut.text.includes('已删除技能宏'));
    assert.equal(await deleteMacro(kv, saved.id), true);
    assert.equal((await loadMacros(kv)).length, 0);
  });

  it('persists virtualDisplayBg preference and runs full vd_* virtual display lifecycle with FLAG_SECURE fallback', async () => {
    const kv = asyncKv();
    await savePhonePrefs(kv, {
      bgKeepAlive: true,
      bgDoneNotify: true,
      autoLedgerFromNotif: false,
      virtualDisplayBg: true,
    });
    const loaded = await loadPhonePrefs(kv);
    assert.equal(loaded.virtualDisplayBg, true);

    let shotCalls = 0;
    const bridge = {
      kind: 'shell',
      async device() { return { platform: 'android', actions: [] }; },
      async relay() { throw new Error('unused'); },
      async events() { return []; },
      async native(action, args) {
        if (action === 'vd.status') {
          return {
            androidSupported: true,
            localAdbReady: true,
            shizukuInstalled: false,
            privilegedReady: true,
            backend: 'local-adb',
            active: false,
            mode: 'virtual-display-ready',
            hint: 'Polaris内置免Shizuku守护已就绪',
          };
        }
        if (action === 'vd.tree') {
          return {
            ok: true,
            package: 'com.demo.bank',
            count: 2,
            displayId: 4,
            screenW: 720,
            screenH: 1600,
            nodes: [
              { ref: 1, text: '查询余额', clickable: true, cx: 360, cy: 520 },
              { ref: 2, text: '返回', clickable: true, cx: 80, cy: 120 },
            ],
          };
        }
        if (action === 'vd.create') return { displayId: 4, width: 720, height: 1600, dpi: 320 };
        if (action === 'vd.launch') return { ok: true, displayId: 4, package: 'com.demo.bank', name: '演示应用', width: 720, height: 1600 };
        if (action === 'vd.screenshot') {
          shotCalls += 1;
          return {
            mime: 'image/jpeg',
            data: 'QUJD',
            screenW: 720,
            screenH: 1600,
            displayId: 4,
            package: 'com.demo.bank',
            secureBlackFrame: shotCalls === 2,
          };
        }
        if (action === 'vd.tap') return { ok: true, x: args.x, y: args.y, displayId: 4 };
        if (action === 'vd.swipe') return { ok: true, displayId: 4 };
        if (action === 'vd.input') return { ok: true, method: 'clipboard_paste', displayId: 4 };
        if (action === 'vd.key') return { ok: true, displayId: 4 };
        if (action === 'vd.destroy') return { destroyed: true };
        return { ok: true };
      },
    };
    const tools = buildPhoneControlTools({ bridge: () => bridge, kv });
    const auto = tools.find((t) => t.name === 'phone_automate');

    const stOut = await auto.run({ action: 'vd_status' });
    assert.ok(stOut.text.includes('内置免Shizuku守护'));

    const cOut = await auto.run({ action: 'vd_create' });
    assert.ok(cOut.text.includes('Display #4'));

    const lOut = await auto.run({ action: 'vd_launch', query: '演示应用' });
    assert.ok(lOut.text.includes('后台启动「演示应用」'));

    const trOut = await auto.run({ action: 'vd_tree' });
    assert.ok(trOut.text.includes('[1] 查询余额 (360,520)'));

    const s1 = await auto.run({ action: 'vd_screenshot' });
    assert.ok(s1.text.includes('主屏零打扰'));
    assert.equal(s1.image?.data, 'QUJD');

    const s2 = await auto.run({ action: 'vd_screenshot' });
    assert.ok(s2.text.includes('FLAG_SECURE'), '安全黑屏页应主动提示降级 handoff');
    assert.ok(s2.text.includes('handoff'));

    const tapOut = await auto.run({ action: 'vd_tap', x: 360, y: 800 });
    assert.ok(tapOut.text.includes('点击 (360, 800)'));

    const inOut = await auto.run({ action: 'vd_input', text: '测试中文' });
    assert.ok(inOut.text.includes('clipboard_paste'));

    const keyOut = await auto.run({ action: 'vd_key', key: 'back' });
    assert.ok(keyOut.text.includes('按键 back'));

    const dOut = await auto.run({ action: 'vd_destroy' });
    assert.ok(dOut.text.includes('已关闭并释放'));
  });
});
