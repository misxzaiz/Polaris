import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  ALL_BUILTIN_TEMPLATES,
  BUILTIN_PANEL_TEMPLATES,
  buildCustomTemplatesPromptHint,
  buildPanelTemplateHtml,
  isAnyBuiltinTemplateId,
  resolvePanelTemplate,
} from '../src/core/panel-templates.ts';
import { resolveTemplateStage, upsertStudyTemplate } from '../src/core/study.ts';
import { POLARIS_SDK_DOC, SANDBOX_HOST_TOOLS_DOC } from '../src/core/self-ops.ts';
import { buildSystemPrompt } from '../src/core/prompt.ts';
import { DEFAULT_SETTINGS } from '../src/core/settings.ts';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo } from '../src/core/sessions.ts';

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

function asyncMemKv() {
  const m = new Map();
  return {
    async get(k) { return m.get(k); },
    async set(k, v) { if (v === null) m.delete(k); else m.set(k, structuredClone(v)); },
    async del(k) { m.delete(k); },
    async keys() { return [...m.keys()]; },
  };
}

describe('interactive panel templates & builtin capability integration', () => {
  it('compiles all 5 builtin daily panel templates cleanly with sandbox safety and polaris capabilities', () => {
    assert.equal(BUILTIN_PANEL_TEMPLATES.length, 5);
    assert.equal(ALL_BUILTIN_TEMPLATES.length, 15);

    const xss = '测试标题 </script><img src=x onerror=1>';
    const outputs = [
      {
        id: 'table',
        html: buildPanelTemplateHtml({
          kind: 'table',
          title: xss,
          columns: ['日期', '金额'],
          rows: [['12-20', 88]],
        }),
        expectTokens: ['polaris.media.buildSheet', 'polaris.files.save', 'polaris.panel.registerActions'],
      },
      {
        id: 'checklist',
        html: buildPanelTemplateHtml({
          kind: 'checklist',
          title: xss,
          items: [{ id: 'a1', text: '带充电宝', done: false }],
        }),
        expectTokens: ['polaris.storage.kv', 'polaris.host.ask', 'polaris.panel.registerActions'],
      },
      {
        id: 'dashboard',
        html: buildPanelTemplateHtml({
          kind: 'dashboard',
          title: xss,
          kpis: [{ label: '温度', value: 24, unit: '°C', tone: 'ok', progress: 60 }],
          bars: [{ label: '湿度', value: 55, unit: '%' }],
          refreshTool: { name: 'map_weather', args: { city: '深圳' }, label: '刷新天气' },
        }),
        expectTokens: ['polaris.callTool', 'map_weather', 'polaris.panel.registerActions'],
      },
      {
        id: 'timeline',
        html: buildPanelTemplateHtml({
          kind: 'timeline',
          title: xss,
          steps: [{ id: 's1', time: '09:00', title: '出发', location: '深圳市民中心', status: 'doing' }],
        }),
        expectTokens: ['polaris.storage.kv', 'map_search', 'polaris.panel.registerActions'],
      },
      {
        id: 'calc',
        html: buildPanelTemplateHtml({
          kind: 'calc',
          title: xss,
          fields: [{ id: 'a', label: '本金', value: 100, min: 10, max: 500 }],
          outputs: [{ id: 'r', label: '翻倍', expr: 'p.a * 2', unit: '元' }],
        }),
        expectTokens: ['evalSafeExpr', 'polaris.device.clipboard', 'polaris.panel.registerActions'],
      },
    ];

    for (const item of outputs) {
      assert.ok(!item.html.includes('</script><img'), `${item.id} 必须转义 HTML 防注入`);
      assert.ok(!item.html.includes('new Function'), `${item.id} 禁止使用 new Function`);
      assert.ok(!/\beval\s*\(/.test(item.html), `${item.id} 禁止使用 eval`);
      assert.ok(!item.html.includes('localStorage'), `${item.id} 禁止使用 localStorage`);
      assert.ok(!item.html.includes('min-height:100vh'), `${item.id} 禁止使用 min-height:100vh`);
      for (const tok of item.expectTokens) {
        assert.ok(item.html.includes(tok), `${item.id} 应集成内置能力 ${tok}`);
      }
    }
  });

  it('shares templates bidirectionally between interactive panel and study studio, blocking builtin id collisions', async () => {
    const kv = asyncMemKv();
    // 禁止用内置日常或演播台 ID 注册自定义模板
    assert.equal(isAnyBuiltinTemplateId('table'), true);
    assert.equal(isAnyBuiltinTemplateId('curve'), true);
    await assert.rejects(
      () => upsertStudyTemplate(kv, { id: 'table', name: '覆盖表', html: '<div>x</div>' }),
      /内置模板 ID/,
    );
    await assert.rejects(
      () => upsertStudyTemplate(kv, { id: 'curve', name: '覆盖曲线', html: '<div>x</div>' }),
      /内置模板 ID/,
    );

    // 注册共享自定义模板
    await upsertStudyTemplate(kv, {
      id: 'weather_live',
      name: '实时天气卡',
      desc: '调用高德天气展示实时卡片',
      dataHint: '{ city }',
      html: '<html><body><script>const d = window.polaris.getData();</script></body></html>',
      sampleData: { city: '深圳' },
    });

    // 交互面板侧可以解析：日常内置 / 演播台内置 / 自定义共享
    const rPanel = await resolvePanelTemplate(kv, 'checklist', '出行清单', { items: [{ text: '证件' }] });
    assert.equal(rPanel.source, 'panel-builtin');
    assert.ok(rPanel.html.includes('证件'));

    const rStudy = await resolvePanelTemplate(kv, 'curve', '复利曲线', {
      sliders: [{ id: 'r', label: '利率', min: 1, max: 10, value: 5 }],
      curves: [{ label: '倍数', expr: 'Math.pow(1+p.r/100, x)' }],
    });
    assert.equal(rStudy.source, 'study-builtin');
    assert.ok(rStudy.html.includes('<canvas id="cv">'));

    const rCustom = await resolvePanelTemplate(kv, 'weather_live', '深圳天气', { city: '深圳' });
    assert.equal(rCustom.source, 'custom');
    assert.equal(rCustom.initialData.city, '深圳');
    assert.equal(rCustom.initialData._title, '深圳天气');

    // 演播台侧也可以直接解析 5 套日常内置模板
    const rStageFromPanel = await resolveTemplateStage(kv, 'table', '对比表', '找出最高项', {
      columns: ['方案', '得分'],
      rows: [['A', 90], ['B', 95]],
    });
    assert.ok(rStageFromPanel.html.includes('polaris.media.buildSheet'));
  });

  it('supports render_html template mode, panel_template tool, list_apps tags, and controller instantiatePanelTemplate', async () => {
    installNodeGlobals();
    const repo = new MemoryRepo();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('nope', { status: 404 });

    const ctrl = new AppController();
    try {
      await ctrl.init(repo, memKv());
      const cap = ctrl.state.caps.find((c) => c.id === 'html_preview');
      assert.ok(cap);
      const render = cap.tools.find((t) => t.name === 'render_html');
      const panelTpl = cap.tools.find((t) => t.name === 'panel_template');
      const listApps = cap.tools.find((t) => t.name === 'list_apps');
      assert.ok(render && panelTpl && listApps);

      // 缺 templateId 且缺 html 应报错
      await assert.rejects(() => render.run({ title: '空参数' }), /请传入 templateId/);

      // 1) 用内置模板秒开交互面板
      const out1 = await render.run({
        title: '今日待办',
        templateId: 'checklist',
        data: { items: [{ id: 't1', text: '写方案' }] },
      });
      assert.equal(out1.card.kind, 'html');
      assert.equal(out1.card.data.templateId, 'checklist');
      assert.deepEqual(out1.card.data.initialData, { items: [{ id: 't1', text: '写方案' }] });
      const appId = out1.card.data.appId;
      assert.ok(appId);
      assert.equal(ctrl.state.artifacts[0].templateId, 'checklist');

      // 2) 同 appId 二次更新仅改数据，版本号递增且不丢 templateId
      const out2 = await render.run({
        appId,
        title: '今日待办',
        templateId: 'checklist',
        data: { items: [{ id: 't1', text: '写方案', done: true }, { id: 't2', text: '跑测试' }] },
      });
      assert.match(out2.text, /v2/);
      assert.equal(ctrl.state.artifacts.length, 1);
      assert.equal(ctrl.state.artifacts[0].version, 2);
      assert.equal(ctrl.state.artifacts[0].templateId, 'checklist');

      // 3) list_apps 展示模板标记
      const listText = String(await listApps.run({}));
      assert.match(listText, /模板:checklist/);

      // 4) panel_template 注册 / 列表 / 复用 / 删除全闭环
      const regOut = await panelTpl.run({
        action: 'register',
        id: 'stock_card',
        name: '股票快览卡',
        desc: '展示行情并支持刷新',
        dataHint: '{ symbol, price }',
        html: '<html><body><div id="app"></div><script>window.polaris.getData();</script></body></html>',
        sampleData: { symbol: 'AAPL', price: 210 },
      });
      assert.match(regOut.text, /stock_card/);

      const listedTpls = await panelTpl.run({ action: 'list' });
      assert.match(listedTpls.text, /table（交互数据表）/);
      assert.match(listedTpls.text, /curve（参数曲线实验室）/);
      assert.match(listedTpls.text, /stock_card（股票快览卡）/);

      const outCustom = await render.run({
        title: '苹果行情',
        templateId: 'stock_card',
        data: { symbol: 'AAPL', price: 215 },
      });
      assert.equal(outCustom.card.data.templateId, 'stock_card');
      assert.equal(outCustom.card.data.initialData.symbol, 'AAPL');

      // 与演播台共享同一份自定义模板库
      const fromStudy = await ctrl.listStudyTemplates();
      assert.ok(fromStudy.some((t) => t.id === 'stock_card'));

      // 应用架一键试玩与存到应用架
      const previewOnly = await ctrl.instantiatePanelTemplate('calc', '快速测算', {
        fields: [{ id: 'x', label: '值', value: 10 }],
        outputs: [{ id: 'y', label: '平方', expr: 'p.x*p.x' }],
      });
      assert.equal(previewOnly.artifact, undefined);
      assert.ok(previewOnly.html.includes('evalSafeExpr'));

      const savedFromTpl = await ctrl.instantiatePanelTemplate(
        'dashboard',
        '试玩看板',
        { kpis: [{ label: '在线', value: 1 }] },
        { saveToShelf: true },
      );
      assert.ok(savedFromTpl.artifact?.id);
      assert.equal(savedFromTpl.artifact?.templateId, 'dashboard');

      // 删除自定义模板
      const rmOut = await panelTpl.run({ action: 'remove', id: 'stock_card' });
      assert.match(rmOut.text, /已删除/);
      const afterRm = await ctrl.listStudyTemplates();
      assert.equal(afterRm.some((t) => t.id === 'stock_card'), false);
    } finally {
      ctrl.stopPolling();
      globalThis.fetch = origFetch;
    }
  });

  it('documents builtin host tools for interactive panels and isolates study-report telemetry in iframeBridge', () => {
    for (const tool of ['map_weather', 'map_search', 'hot_radar', 'ledger', 'make_sheet', 'browser_open']) {
      assert.ok(SANDBOX_HOST_TOOLS_DOC.includes(tool), `SANDBOX_HOST_TOOLS_DOC missing ${tool}`);
      assert.ok(POLARIS_SDK_DOC.includes(tool), `POLARIS_SDK_DOC missing ${tool}`);
    }

    const sys = buildSystemPrompt(DEFAULT_SETTINGS, {
      now: new Date('2026-12-21T09:00:00Z'),
      device: { platform: 'android', brand: 'Xiaomi', model: '14' },
      caps: ['HTML 预览与应用'],
      computer: null,
      memory: [],
    });
    assert.ok(sys.includes('templateId'));
    assert.ok(sys.includes('panel_template'));
    assert.ok(sys.includes('polaris.callTool'));

    assert.equal(buildCustomTemplatesPromptHint([]), '');
    const hint = buildCustomTemplatesPromptHint([
      {
        id: 'my_tpl',
        name: '我的模板',
        desc: '展示明细',
        dataHint: '{ items }',
        html: '<html></html>',
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    assert.ok(hint.includes('my_tpl'));
    assert.ok(hint.includes('render_html'));

    // 确认 iframeBridge 只对 study:stage 与 floating:stage 写入遥测，避免其他无关插件面板污染状态
    const bridgeSrc = fs.readFileSync(new URL('../src/app/iframeBridge.ts', import.meta.url), 'utf8');
    assert.ok(bridgeSrc.includes("if (effectivePanelId === 'study:stage' || effectivePanelId === 'floating:stage')"));
  });
});
