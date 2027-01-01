import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILTIN_SIM_TEMPLATES,
  buildPresetStageHtml,
  isSimPresetKind,
} from '../src/core/study-presets.ts';
import {
  STUDY_PACK_FORMAT,
  buildStudyPackPromptContext,
  computePackStats,
  exportStudyPackBundle,
  loadStudyPacks,
  parseStudyPackJson,
  pickPrioritizedUnits,
  recordUnitAttempt,
  resolveWeaknessInPack,
  upsertStudyPack,
} from '../src/core/study-packs.ts';
import {
  DEFAULT_STUDY_SETTINGS,
  FLOATING_PANEL_ID,
  buildStudySystemPrompt,
  buildStudyTools,
  createStudyState,
  deriveBadgeFromTelemetry,
} from '../src/core/study.ts';
import { panelRuntime } from '../src/core/panel-runtime.ts';
import { buildSandboxedDocument } from '../src/core/htmltext.ts';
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

describe('study v3 simulation engines & configurable study packs', () => {
  it('compiles all 4 simulation primitives cleanly with CSP safety, XSS escaping, and study bridge', () => {
    assert.equal(BUILTIN_SIM_TEMPLATES.length, 4);
    for (const meta of BUILTIN_SIM_TEMPLATES) {
      assert.ok(isSimPresetKind(meta.id));
      const html = buildPresetStageHtml({
        ...meta.sampleData,
        kind: meta.id,
        title: `${meta.sampleTitle} </script><img onerror=1>`,
        challenge: `${meta.sampleChallenge} <script>alert(1)</script>`,
      });
      assert.ok(!html.includes('new Function'), `${meta.id} 不能使用 new Function`);
      assert.ok(!html.includes('eval('), `${meta.id} 不能使用 eval`);
      assert.ok(!html.includes('</script><img'), `${meta.id} 必须转义 title 中的标签`);
      assert.ok(!html.includes('<script>alert(1)</script>'), `${meta.id} 必须转义 challenge 中的标签`);
      assert.ok(html.includes('window.polaris.study.report'), `${meta.id} 必须上报实时快照`);
      assert.ok(html.includes('window.polaris.study.onAction'), `${meta.id} 必须支持 AI 反向控制`);
      assert.ok(html.includes('window.polaris.study.poke'), `${meta.id} 必须支持一键唤醒复盘`);
      // 确保所有中性示例零硬编码“面试”字样
      assert.ok(!meta.sampleTitle.includes('面试'), `${meta.id} 示例标题不能写死特定场景`);
    }

    const doc = buildSandboxedDocument('<html><head></head><body>ok</body></html>');
    assert.ok(doc.includes('polaris:study-rewind'), 'SDK 必须注入 study.rewind 桥接事件');

    const norm = normalizeSettings({ study: { style: 'sim', splitRatio: 0.62 } });
    assert.equal(norm.study.style, 'sim');
    assert.equal(norm.study.splitRatio, 0.62);
  });

  it('supports configurable StudyPack import, lossless re-import merge, SM-2 scheduling, weakness tracking, and priority sorting', async () => {
    const kv = createMemKv();
    const t0 = 1_700_000_000_000;
    const rawPack = {
      format: STUDY_PACK_FORMAT,
      version: 1,
      pack: {
        id: 'pack_ops',
        title: '通用运营与流程设计训练',
        goal: '4 周内掌握大促流程、现场排障与方案评审',
        tags: ['流程', '排障'],
        coachConfig: {
          persona: '严厉但客观的资深评审',
          drillDepth: 3,
          rubric: ['核心结论', '边界兜底', '量化验证'],
          fillerWords: ['然后的话', '不太了解'],
        },
        units: [
          { id: 'u1', title: '大促履约蓝图', summary: '扛住 4 波流量冲击', keyPoints: ['防重', '流式处理', '断点续跑'], recommendedSim: 'blueprint_sim' },
          { id: 'u2', title: '冷链出库排障', summary: '6 步定位积压根因', keyPoints: ['查通道占用', '防暴力重启反噬'], recommendedSim: 'case_desk' },
          { id: 'u3', title: '方案评审表达', summary: '3 分钟结构化陈述', keyPoints: ['结论先行', '主动兜底'], recommendedSim: 'roleplay_arena' },
        ],
      },
    };

    const p1 = await upsertStudyPack(kv, rawPack, t0);
    assert.equal(p1.id, 'pack_ops');
    assert.equal(p1.units.length, 3);
    assert.equal(p1.coachConfig.drillDepth, 3);

    // 1. 失败记录 -> 标 weak + 沉淀盲区 + 1 天后到期
    const rFail = recordUnitAttempt(p1, 'u2', {
      outcome: 'fail',
      missedPoints: ['未查上游配置直接重启'],
      note: '触发了治标陷阱',
      now: t0,
    });
    assert.equal(rFail.unit.status, 'weak');
    assert.equal(rFail.unit.intervalDays, 1);
    assert.equal(rFail.unit.weakNotes.length, 1);
    assert.equal(rFail.unit.weakNotes[0].point, '未查上游配置直接重启');

    // 2. 连续两次 pass -> 标 mastered，盲区自动清空
    const rPass1 = recordUnitAttempt(rFail.pack, 'u1', { outcome: 'pass', now: t0 });
    assert.equal(rPass1.unit.status, 'learning');
    assert.equal(rPass1.unit.intervalDays, 1);
    const rPass2 = recordUnitAttempt(rPass1.pack, 'u1', { outcome: 'pass', now: t0 + 86_400_000 });
    assert.equal(rPass2.unit.status, 'mastered');
    assert.equal(rPass2.unit.intervalDays, 3);

    // 落盘后重导入同 ID 更新包（改标题、加 u4）—— 必须保留 u1=mastered 和 u2=weak 与盲区
    await kv.set('packs', [rPass2.pack]);
    const reimport = await upsertStudyPack(kv, {
      id: 'pack_ops',
      title: '通用运营与流程设计训练 v2',
      units: [
        { id: 'u1', title: '大促履约蓝图（升级版）', keyPoints: ['防重', '流式处理', '断点续跑', '对账'] },
        { id: 'u2', title: '冷链出库排障', keyPoints: ['查通道占用', '防暴力重启反噬'] },
        { id: 'u4', title: '高峰流水线仿真', recommendedSim: 'flow_sim' },
      ],
    }, t0 + 100_000);
    assert.equal(reimport.title, '通用运营与流程设计训练 v2');
    assert.equal(reimport.units.find((u) => u.id === 'u1')?.status, 'mastered', '重导入不得丢失已掌握状态');
    assert.equal(reimport.units.find((u) => u.id === 'u2')?.status, 'weak', '重导入不得丢失薄弱状态');
    assert.equal(reimport.units.find((u) => u.id === 'u2')?.weakNotes.length, 1, '重导入不得丢失历史盲区');
    assert.equal(reimport.units.find((u) => u.id === 'u4')?.status, 'new');

    // 3. 优先级排序：weak(u2) 必须在最前，mastered(u1) 在最后
    const ordered = pickPrioritizedUnits(reimport, t0 + 200_000);
    assert.equal(ordered[0].id, 'u2');
    assert.equal(ordered.at(-1)?.id, 'u1');

    // 4. 统计与导出/解析闭环
    const stats = computePackStats(reimport, t0 + 2 * 86_400_000);
    assert.equal(stats.total, 3);
    assert.equal(stats.weak, 1);
    assert.equal(stats.mastered, 1);
    assert.ok(stats.due >= 1);

    const bundleJson = JSON.stringify(exportStudyPackBundle(reimport));
    const reparsed = parseStudyPackJson(bundleJson);
    assert.equal(reparsed.format, STUDY_PACK_FORMAT);

    // 5. 手动消除盲区
    const wid = reimport.units.find((u) => u.id === 'u2').weakNotes[0].id;
    const resolvedPack = resolveWeaknessInPack(reimport, 'u2', wid, true);
    assert.equal(resolvedPack.units.find((u) => u.id === 'u2')?.status, 'learning');

    // 6. 提示词注入包含主题包目标、维度与历史盲区
    const ctx = buildStudyPackPromptContext(reimport, 'u2');
    assert.ok(ctx.includes('通用运营与流程设计训练 v2'));
    assert.ok(ctx.includes('未查上游配置直接重启'));
    const sys = await buildStudySystemPrompt(createStudyState('s1', '排障', 'sim'), DEFAULT_STUDY_SETTINGS, 'full', [], reimport);
    assert.ok(sys.includes('blueprint_sim') && sys.includes('case_desk') && sys.includes('roleplay_arena'));
    assert.ok(sys.includes('study_pack'));
  });

  it('executes study_pack AI tool end-to-end (upsert_pack -> upsert_units -> log_result -> resolve_weakness -> delete_pack)', async () => {
    const kv = createMemKv();
    let packUpdates = 0;
    const tools = buildStudyTools({
      kv,
      getCurrentSessionId: () => 's_pack',
      getStudySettings: () => ({ ...DEFAULT_STUDY_SETTINGS, style: 'sim' }),
      ensureStudySession: async () => 's_pack',
      onStateUpdated: () => {},
      onPacksUpdated: () => { packUpdates++; },
    });
    const packTool = tools.find((t) => t.name === 'study_pack');
    assert.ok(packTool);

    const emptyRes = await packTool.run({ action: 'list' });
    assert.ok(emptyRes.text.includes('暂无学习主题包'));

    const created = await packTool.run({
      action: 'upsert_pack',
      pack: {
        id: 'p_demo',
        title: '供应链实战训练',
        goal: '掌握复杂交付链路',
        units: [{ id: 'u_a', title: '库存一致性', keyPoints: ['预占', '超时释放'], recommendedSim: 'flow_sim' }],
      },
    });
    assert.ok(created.text.includes('供应链实战训练'));
    assert.equal(packUpdates, 1);

    await packTool.run({
      action: 'upsert_units',
      packId: 'p_demo',
      units: [{ id: 'u_b', title: '异常单排查', recommendedSim: 'case_desk' }],
    });
    const got = await packTool.run({ action: 'get', packId: 'p_demo' });
    assert.ok(got.text.includes('库存一致性') && got.text.includes('异常单排查'));

    const logged = await packTool.run({
      action: 'log_result',
      packId: 'p_demo',
      unitId: 'u_a',
      outcome: 'fail',
      missedPoints: ['忘了超卖并发校验'],
    });
    assert.ok(logged.text.includes('weak') && logged.text.includes('未攻克盲区=1项'));

    const allPacks = await loadStudyPacks(kv);
    const wkId = allPacks[0].units.find((u) => u.id === 'u_a').weakNotes[0].id;
    await packTool.run({ action: 'resolve_weakness', packId: 'p_demo', unitId: 'u_a', weaknessId: wkId });

    const delOut = await packTool.run({ action: 'delete_pack', packId: 'p_demo' });
    assert.ok(delOut.text.includes('已删除'));
    assert.equal((await loadStudyPacks(kv)).length, 0);
  });

  it('defaults interactivePanelMode to floating, derives orb badges from telemetry, and routes study_stage/study_control to floating:stage', async () => {
    const def = normalizeSettings({});
    assert.equal(def.ui.interactivePanelMode, 'floating');
    assert.equal(normalizeSettings({ ui: { interactivePanelMode: 'studio' } }).ui.interactivePanelMode, 'studio');
    assert.equal(normalizeSettings({ ui: { interactivePanelMode: 'bogus' } }).ui.interactivePanelMode, 'floating');

    assert.deepEqual(deriveBadgeFromTelemetry({ kind: 'blueprint_sim', targetHit: true, passedWaves: 4, totalWaves: 4 }), { text: '✓', tone: 'ok' });
    assert.deepEqual(deriveBadgeFromTelemetry({ kind: 'blueprint_sim', failedWave: '第2波', passedWaves: 1, totalWaves: 4 }), { text: '1/4', tone: 'bad' });
    assert.deepEqual(deriveBadgeFromTelemetry({ kind: 'case_desk', health: 34, solved: false }), { text: '34%', tone: 'bad' });
    assert.deepEqual(deriveBadgeFromTelemetry({ kind: 'roleplay_arena', clearedCount: 2, totalPoints: 4, concerns: ['异常'] }), { text: '2/4', tone: 'warn' });

    const kv = createMemKv();
    let studioOpened = false;
    let floatedDoc = null;
    const tools = buildStudyTools({
      kv,
      getCurrentSessionId: () => 's_float',
      getStudySettings: () => ({ ...DEFAULT_STUDY_SETTINGS, style: 'sim' }),
      ensureStudySession: async () => 's_float',
      onStateUpdated: () => { studioOpened = true; },
      onStageFloating: (doc) => { floatedDoc = doc; return true; },
      getActiveStagePanelId: () => FLOATING_PANEL_ID,
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const stageRes = await byName.get('study_stage').run({
      topic: '流量仿真',
      title: '悬浮流水线',
      templateId: 'flow_sim',
      data: { nodes: [{ id: 'n1', label: '入口', speed: 3 }] },
    });
    assert.equal(studioOpened, false, '悬浮模式接管时不应强行撑开演播室');
    assert.ok(floatedDoc && floatedDoc.title === '悬浮流水线');
    assert.ok(stageRes.text.includes('悬浮交互面板'));

    const floatCalls = [];
    const unreg = panelRuntime.register({
      id: FLOATING_PANEL_ID,
      title: '悬浮交互面板',
      kind: 'app',
      actions: [{ name: 'injectSpike', description: '注入峰值' }],
      getState: () => ({}),
      invoke: async (action, params) => { floatCalls.push({ action, params }); return { ok: true }; },
    });
    try {
      await byName.get('study_control').run({ action: 'injectSpike', params: { on: true } });
      assert.equal(floatCalls.length, 1);
      assert.equal(floatCalls[0].action, 'injectSpike');
    } finally {
      unreg();
    }
  });
});
