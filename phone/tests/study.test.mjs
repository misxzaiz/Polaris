import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STUDY_SETTINGS,
  STUDY_PANEL_ID,
  buildStudySystemPrompt,
  buildStudyTools,
  createStudyState,
  loadStudyState,
  mergeStudyTelemetry,
} from '../src/core/study.ts';
import { BUILTIN_STUDY_TEMPLATES, buildPresetStageHtml } from '../src/core/study-presets.ts';
import { buildSandboxedDocument } from '../src/core/htmltext.ts';
import { panelRuntime } from '../src/core/panel-runtime.ts';
import { normalizeSettings } from '../src/core/settings.ts';

function createMemKv() {
  const map = new Map();
  return {
    async get(k) { return map.get(k); },
    async set(k, v) { if (v === null) map.delete(k); else map.set(k, structuredClone(v)); },
    async del(k) { map.delete(k); },
    async keys() { return [...map.keys()]; },
  };
}

describe('study v2 shared manipulative studio', () => {
  it('compiles all 4 playable presets (curve / stepper / sandbox / match) with safe escaping and study bridge', () => {
    const curveHtml = buildPresetStageHtml({
      kind: 'curve',
      title: '复利曲线',
      challenge: '把利率调到让 20 年翻 4 倍 </script><img onerror=1>',
      xLabel: '年',
      xMin: 0,
      xMax: 20,
      sliders: [{ id: 'r', label: '年化利率', min: 1, max: 15, value: 5, unit: '%' }],
      curves: [{ label: '本金倍数', expr: 'Math.pow(1 + p.r/100, x)' }],
      target: { x: 20, y: 4, label: '4倍线' },
    });
    assert.ok(curveHtml.includes('<canvas id="cv">'));
    assert.ok(curveHtml.includes('window.polaris.study.report'));
    assert.ok(curveHtml.includes('window.polaris.study.onAction'));
    assert.ok(!curveHtml.includes('new Function'), '不能依赖 new Function（严格 SANDBOX_CSP 无 unsafe-eval）');
    assert.ok(!curveHtml.includes('</script><img'), '挑战文案必须转义 HTML 标签防注入');

    const stepperHtml = buildPresetStageHtml({
      kind: 'stepper',
      title: '快速排序分堆',
      frames: [
        { title: '挑基准', bars: [{ label: '5', value: 5, tone: 'accent' }, { label: '2', value: 2 }], vars: { pivot: 5 } },
        { title: '交换', bars: [{ label: '2', value: 2, tone: 'ok' }, { label: '5', value: 5, tone: 'accent' }] },
      ],
    });
    assert.ok(stepperHtml.includes('bar-fill'));
    assert.ok(stepperHtml.includes('jump'));

    const sandboxHtml = buildPresetStageHtml({
      kind: 'sandbox',
      title: '供需沙盘',
      sliders: [{ id: 'price', label: '定价', min: 10, max: 100, value: 40 }],
      metrics: [{ id: 'profit', label: '利润', expr: '(p.price - 15) * (120 - p.price)' }],
      scenarios: [{ label: '薄利多销', values: { price: 25 } }],
    });
    assert.ok(sandboxHtml.includes('spark'));
    assert.ok(sandboxHtml.includes('薄利多销'));

    const matchHtml = buildPresetStageHtml({
      kind: 'match',
      title: 'HTTP 握手顺序',
      mode: 'order',
      items: [
        { id: '1', text: 'SYN', why: '客户端发起' },
        { id: '2', text: 'SYN-ACK', why: '服务端确认' },
        { id: '3', text: 'ACK', why: '连接建立' },
      ],
    });
    assert.ok(matchHtml.includes('运行验证'));
    assert.ok(matchHtml.includes('window.polaris.study.report'));
    assert.ok(matchHtml.includes('window.polaris.study.onAction'));
    assert.ok(matchHtml.includes('nextStageBtn'));

    assert.equal(BUILTIN_STUDY_TEMPLATES.length, 10, '应内置 10 套极速可玩与实战仿真模板（6 可视化 + 4 仿真）');
    const treeHtml = buildPresetStageHtml({
      kind: 'tree',
      title: '贝叶斯体检',
      rootLabel: '100%',
      branches: [
        { id: 'sick', label: '患病', prob: 1, hitLabel: '真阳', hitProb: 99 },
        { id: 'ok', label: '健康', prob: 99, hitLabel: '假阳', hitProb: 5 },
      ],
    });
    assert.ok(treeHtml.includes('setProb') && treeHtml.includes('posterior'));

    const audioHtml = buildPresetStageHtml({
      kind: 'audio_lab',
      title: '和弦示波',
      notes: [{ label: 'C4', hz: 261.6, active: true }, { label: 'E4', hz: 329.6, active: true }],
    });
    assert.ok(audioHtml.includes('AudioContext') && audioHtml.includes('playChord'));
  });

  it('injects window.polaris.study SDK in buildSandboxedDocument', () => {
    const doc = buildSandboxedDocument('<html><head></head><body>hi</body></html>');
    assert.ok(doc.includes('study:{report:function'));
    assert.ok(doc.includes('polaris:study-report'));
    assert.ok(doc.includes('polaris:study-poke'));
  });

  it('runs study_stage + study_control bidirectional loop and keeps chat free of card clutter', async () => {
    const kv = createMemKv();
    let latestState = null;
    let switchedTo = -1;
    let fsState = null;
    const tools = buildStudyTools({
      kv,
      getCurrentSessionId: () => 's_v2_1',
      getStudySettings: () => ({ ...DEFAULT_STUDY_SETTINGS }),
      ensureStudySession: async () => 's_v2_1',
      onStateUpdated: (st) => { latestState = st; },
      selectStageIndex: async (i) => { switchedTo = i; },
      setStudioFullscreen: (on) => { fsState = on; },
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.deepEqual([...byName.keys()], ['study_stage', 'study_control', 'study_template', 'study_pack'], '应包含演播台/操控/模板注册/主题包4工具');

    // 测试注册自定义数据驱动模板 + study_stage 传 templateId + data 零延迟渲染
    const regOut = await byName.get('study_template').run({
      action: 'register',
      id: 'circuit_sim',
      name: '电路模拟模板',
      desc: '欧姆定律滑块互动',
      dataHint: '{ voltage, resistance }',
      html: '<html><body><script>const d = window.polaris.getData(); document.body.textContent = d.voltage;</script></body></html>',
    });
    assert.ok(regOut.text.includes('circuit_sim'));
    const customStageOut = await byName.get('study_stage').run({
      topic: '欧姆定律',
      title: '电压与电流',
      templateId: 'circuit_sim',
      data: { voltage: 12, resistance: 4 },
    });
    assert.ok(customStageOut.text.includes('电压与电流'));
    assert.equal(latestState?.stages.at(-1)?.templateId, 'circuit_sim');
    assert.deepEqual(latestState?.stages.at(-1)?.stageData, { voltage: 12, resistance: 4, _title: '电压与电流' });
    const listOut = await byName.get('study_template').run({ action: 'list' });
    assert.ok(listOut.text.includes('circuit_sim') && listOut.text.includes('tree'));
    await byName.get('study_template').run({ action: 'remove', id: 'circuit_sim' });

    // 1. study_stage 驱动 preset 画布，且不在聊天流重复塞大卡片
    const out = await byName.get('study_stage').run({
      topic: '复利直觉',
      title: '观察 20 年复利拐点',
      challenge: '把利率拉到 8% 以上看看后半段曲线',
      totalSteps: 4,
      preset: {
        kind: 'curve',
        sliders: [{ id: 'rate', label: '利率', min: 1, max: 15, value: 4, unit: '%' }],
        curves: [{ label: '复利', expr: 'Math.pow(1 + p.rate/100, x)' }],
      },
    });
    assert.equal(out.card, undefined, '演播台是唯一主角，聊天流不重复渲染画布卡片');
    assert.ok(out.text.includes('观察 20 年复利拐点'));
    assert.equal(latestState?.stages.length, 2);
    assert.equal(latestState?.stages[1].presetKind, 'curve');

    const persisted = await loadStudyState(kv, 's_v2_1');
    assert.equal(persisted?.topic, '复利直觉');
    assert.equal(persisted?.stages.length, 2);

    // 2. study_control 经 panelRuntime 反向操控演播台
    const calls = [];
    const unreg = panelRuntime.register({
      id: STUDY_PANEL_ID,
      title: '互动演播台',
      kind: 'app',
      actions: [{ name: 'setParam', description: '调参' }],
      getState: () => ({}),
      invoke: async (action, params) => {
        calls.push({ action, params });
        return { ok: true, applied: params };
      },
    });
    try {
      const ctrlOut = await byName.get('study_control').run({
        action: 'setParam',
        params: { id: 'rate', value: 12 },
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].action, 'setParam');
      assert.deepEqual(calls[0].params, { id: 'rate', value: 12 });
      assert.ok(ctrlOut.text.includes('setParam'));
      await byName.get('study_control').run({ action: 'switchStage', params: { index: 0 } });
      assert.equal(switchedTo, 0);
      await byName.get('study_control').run({ action: 'setFullscreen', params: { on: true } });
      assert.equal(fsState, true);
    } finally {
      unreg();
    }
  });

  it('merges silent telemetry with deduplication/cap and injects it cleanly into anti-sycophancy system prompt', async () => {
    const settings = normalizeSettings({ study: { style: 'socratic', splitRatio: 0.62 } });
    assert.equal(settings.study.style, 'socratic');
    assert.equal(settings.study.splitRatio, 0.62);

    let st = createStudyState('s_t', '复利直觉', 'explore');
    st.stages.push({
      id: 'stg_1',
      title: '观察复利拐点',
      challenge: '拉高利率观察第 15 年后的斜率',
      html: '<div/>',
      createdAt: 1,
    });
    let tel = st.telemetry;
    for (let i = 1; i <= 8; i++) {
      tel = mergeStudyTelemetry(tel, { params: { rate: i } }, `将利率调至 ${i}%`);
    }
    // 连续相同动作去重
    tel = mergeStudyTelemetry(tel, { params: { rate: 8 } }, '将利率调至 8%');
    assert.equal(tel.actions.length, 6, '操作轨迹最多保留最近 6 条');
    assert.equal(tel.actions[0], '将利率调至 3%');
    assert.equal(tel.actions[5], '将利率调至 8%');

    st = { ...st, telemetry: tel };
    const pFull = await buildStudySystemPrompt(st, settings.study, 'full');
    assert.ok(pFull.includes('复利直觉'));
    assert.ok(pFull.includes('将利率调至 8%'));
    assert.ok(pFull.includes('禁止讨好型夸赞'));
    assert.ok(!pFull.includes('XP') && !pFull.includes('study_plan'), '不应包含旧版假游戏化或废弃工具');

    const pBare = await buildStudySystemPrompt(st, settings.study, 'bare');
    assert.ok(pBare.length < pFull.length);
    assert.ok(pBare.includes('将利率调至 8%'));
  });
});
