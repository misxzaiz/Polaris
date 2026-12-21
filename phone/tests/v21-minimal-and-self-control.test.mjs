import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ORBS,
  DEFAULT_UI_CHROME,
  DEFAULT_VISIBLE_PANELS,
  chromeForPreset,
  normalizeSettings,
} from '../src/core/settings.ts';
import { deepMergeSettingsPatch, sanitizeSettingsForAi } from '../src/core/self-ops.ts';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';
import { groupBlocksForDisplay } from '../src/core/blocks.ts';
import { extractVisibleTextBlocks } from '../src/core/speech-units.ts';

function memKv() {
  const m = new Map();
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => m.set(k, v),
    remove: (k) => m.delete(k),
  };
}

function installNodeGlobals() {
  if (!globalThis.window) {
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { origin: 'http://127.0.0.1:5180' },
    };
  }
  if (!globalThis.document) {
    globalThis.document = {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }
  if (!globalThis.CustomEvent) {
    globalThis.CustomEvent = class CustomEvent extends Event {
      constructor(type, init) {
        super(type);
        this.detail = init?.detail;
      }
    };
  }
}

test('v2.1 极简纯净默认配置：悬浮球默认关、空态卡默认关、紧凑消息与减少动效默认开', () => {
  const s = normalizeSettings(null);
  assert.equal(DEFAULT_ORBS.enabled, false);
  assert.equal(s.ui.orbs.enabled, false);
  assert.deepEqual(s.ui.chrome, DEFAULT_UI_CHROME);
  assert.equal(s.ui.chrome.preset, 'minimal');
  assert.equal(s.ui.chrome.showEmptyCards, false);
  assert.equal(s.ui.chrome.showTopbarBadge, false);
  assert.equal(s.ui.chrome.compactMessages, true);
  assert.equal(s.ui.chrome.reduceMotion, true);
  assert.equal(s.ui.chrome.showIntermediateText, true);
  assert.deepEqual(s.ui.visiblePanels, DEFAULT_VISIBLE_PANELS);
  assert.equal(s.ui.customCss, '');

  const full = chromeForPreset('full');
  assert.equal(full.orbsEnabled, true);
  assert.equal(full.chrome.showEmptyCards, true);
  assert.equal(full.chrome.showIntermediateText, true);
  assert.equal(full.visiblePanels.length, 9);
});

test('sanitizeSettingsForAi 与 deepMergeSettingsPatch：暴露并深度合并 appearance / ctxPolicy / ui.chrome / ui.orbs 且绝不泄密', () => {
  const base = normalizeSettings({
    providers: [{ id: 'p1', name: 'P1', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret-999', activeModel: 'm1' }],
    appearance: { theme: 'forest', scheme: 'dark', fontSize: 'lg', bubbleGlass: false },
    ctxPolicy: { autoCompact: false, threshold: 0.72, keepRecent: 6 },
    ui: {
      orbs: { enabled: false, dirPos: { x: 24, y: 180 }, pageSize: 20, pinnedIds: ['act-new'] },
      chrome: { showEmptyCards: true, density: 'compact' },
    },
  });

  const safe = sanitizeSettingsForAi(base);
  assert.ok(!JSON.stringify(safe).includes('sk-secret-999'), '绝不能暴露明文 apiKey');
  assert.deepEqual(safe.appearance, base.appearance);
  assert.deepEqual(safe.ctxPolicy, base.ctxPolicy);

  // 局部修改单个子字段，必须保留同组兄弟字段
  const patched = deepMergeSettingsPatch(base, {
    appearance: { theme: 'sand' },
    ctxPolicy: { threshold: 0.65 },
    ui: {
      orbs: { enabled: true },
      chrome: { reduceMotion: false },
    },
  });
  assert.equal(patched.appearance.theme, 'sand');
  assert.equal(patched.appearance.scheme, 'dark');
  assert.equal(patched.appearance.fontSize, 'lg');
  assert.equal(patched.ctxPolicy.threshold, 0.65);
  assert.equal(patched.ctxPolicy.autoCompact, false);
  assert.equal(patched.ctxPolicy.keepRecent, 6);
  assert.equal(patched.ui.orbs.enabled, true);
  assert.deepEqual(patched.ui.orbs.dirPos, { x: 24, y: 180 });
  assert.equal(patched.ui.orbs.pageSize, 20);
  assert.equal(patched.ui.chrome.showEmptyCards, true);
  assert.equal(patched.ui.chrome.density, 'compact');
  assert.equal(patched.ui.chrome.reduceMotion, false);
});

test('AppController v2.1：app_state / app_act 全量热控（界面预设/CSS/导航/斜杠命令/会话/插件单文件/回滚）与全部 9 个内建面板 panelRuntime', async () => {
  installNodeGlobals();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.endsWith('/~native/device.info')) {
      return new Response(
        JSON.stringify({ ok: true, data: { platform: 'dev', model: 'test', os: 'node', app: '2.1.0', actions: ['plugin.save', 'plugin.remove'] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true, data: { events: [], cursor: { after: 0 } } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const repo = new MemoryRepo();
  const seed = createSession('测试主会话');
  seed.messages.push({ id: 'm1', role: 'user', at: 1, content: '你好' }, { id: 'm2', role: 'assistant', at: 2, content: '你好呀' });
  await repo.put(seed);

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    await ctrl.selectSession(seed.id);

    const allTools = ctrl.state.caps.flatMap((c) => c.tools);
    const appStateTool = allTools.find((t) => t.name === 'app_state');
    const appActTool = allTools.find((t) => t.name === 'app_act');
    const panelListTool = allTools.find((t) => t.name === 'panel_list');
    const panelActTool = allTools.find((t) => t.name === 'panel_act');
    const rollbackTool = allTools.find((t) => t.name === 'config_rollback');
    assert.ok(appStateTool && appActTool && panelListTool && panelActTool && rollbackTool);

    // 1. app_state 返回全景状态
    const st0 = JSON.parse(String(await appStateTool.run({})));
    assert.equal(st0.orbsEnabled, false);
    assert.equal(st0.uiChrome.preset, 'minimal');

    // 2. ui.preset / ui.set_css / ui.set_panels / slash.upsert 全量热生效 + 快照回滚
    await appActTool.run({ action: 'ui.preset', params: { preset: 'full' } });
    assert.equal(ctrl.state.settings.ui.orbs.enabled, true);
    assert.equal(ctrl.state.settings.ui.chrome.showEmptyCards, true);
    assert.equal(ctrl.state.settings.ui.chrome.showIntermediateText, true);

    await appActTool.run({ action: 'ui.set_chrome', params: { showIntermediateText: false } });
    assert.equal(ctrl.state.settings.ui.chrome.showIntermediateText, false);
    await appActTool.run({ action: 'ui.set_chrome', params: { showIntermediateText: true } });
    assert.equal(ctrl.state.settings.ui.chrome.showIntermediateText, true);

    await appActTool.run({ action: 'ui.set_css', params: { css: ':root { --accent: #ff5500; }' } });
    assert.equal(ctrl.state.settings.ui.customCss, ':root { --accent: #ff5500; }');

    await rollbackTool.run({});
    assert.equal(ctrl.state.settings.ui.customCss, '', '回滚应撤销刚才注入的自定义 CSS');

    await appActTool.run({
      action: 'slash.upsert',
      params: { cmd: '/daily', title: '每日简报', desc: '快速生成今日计划', kind: 'prompt', value: '请帮我整理今天的 3 件核心待办' },
    });
    assert.equal(ctrl.state.settings.ui.customSlashCommands.length, 1);
    assert.equal(ctrl.state.settings.ui.customSlashCommands[0].cmd, '/daily');

    // 3. 导航控制（设置页、抽屉、会话设置、上下文详情）
    await appActTool.run({ action: 'nav.settings', params: { section: 'general' } });
    assert.equal(ctrl.state.page, 'settings');
    assert.equal(ctrl.state.section, 'general');
    await appActTool.run({ action: 'nav.page', params: { page: 'chat' } });
    assert.equal(ctrl.state.page, 'chat');
    await appActTool.run({ action: 'nav.session_settings', params: { open: true, tab: 'prompt' } });
    assert.equal(ctrl.state.sessionSettingsOpen, true);
    assert.equal(ctrl.state.sessionSettingsTab, 'prompt');
    await appActTool.run({ action: 'nav.session_settings', params: { open: false } });
    assert.equal(ctrl.state.sessionSettingsOpen, false);

    // 4. 插件单文件热读热改 + KV 读写
    await ctrl.deployPlugin({ id: 'p_hot', name: '热改测试', version: '1.0.0' }, { 'index.html': '<h1>v1</h1>' });
    await appActTool.run({ action: 'plugin.patch_file', params: { pluginId: 'p_hot', file: 'index.html', content: '<h1>v2-patched</h1>' } });
    const readRes = JSON.parse(String(await appActTool.run({ action: 'plugin.read_file', params: { pluginId: 'p_hot', file: 'index.html' } })));
    assert.equal(readRes.content, '<h1>v2-patched</h1>');
    await appActTool.run({ action: 'plugin.kv_set', params: { pluginId: 'p_hot', key: 'theme', value: 'clean' } });
    const kvRes = JSON.parse(String(await appActTool.run({ action: 'plugin.kv_get', params: { pluginId: 'p_hot', key: 'theme' } })));
    assert.equal(kvRes.value, 'clean');

    // 5. 全部 9 个内建面板均出现在 panel_list，且 personal-hub / token-ledger / ledger / apps 均可直接操控
    const panels = JSON.parse(String(await panelListTool.run({})));
    const ids = new Set(panels.map((p) => p.id));
    for (const id of ['study', 'ledger', 'map', 'gallery', 'translate', 'token-ledger', 'suggestions', 'personal-hub', 'apps']) {
      assert.ok(ids.has(id), `panel_list 应包含内建面板：${id}`);
    }

    const addHub = JSON.parse(String(await panelActTool.run({ panelId: 'personal-hub', action: 'add', params: { kind: 'todo', title: '核对 2.1 发布' } })));
    assert.equal(addHub.ok, true);
    const listHub = JSON.parse(String(await panelActTool.run({ panelId: 'personal-hub', action: 'list', params: { kind: 'todo' } })));
    assert.ok(listHub.some((x) => x.title === '核对 2.1 发布'));

    const tokSum = JSON.parse(String(await panelActTool.run({ panelId: 'token-ledger', action: 'summary', params: {} })));
    assert.ok(tokSum && typeof tokSum.totalTokens === 'number');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('groupBlocksForDisplay（默认交错模式）：只折叠相邻工具与思考，中间文本与交互成果卡按原时间顺序直接展示', () => {
  const mkTool = (id, name, extra = {}) => ({
    type: 'tool',
    trace: { id, name, argsText: '{}', status: 'done', result: 'ok', startedAt: 1, ...extra },
  });

  // 1. 典型多轮交错场景：工具折叠 → 文本 → 工具折叠 → 文本
  const gInterleaved = groupBlocksForDisplay([
    mkTool('t1', 'clipboard_read'),
    mkTool('t2', 'location_get'),
    { type: 'text', text: '先拿到剪贴板和位置，接着再查一下天气。' },
    mkTool('t3', 'web_search'),
    mkTool('t4', 'web_fetch'),
    { type: 'text', text: '最终答复：今天深圳晴。' },
  ]);
  assert.deepEqual(gInterleaved.map((x) => x.kind), ['process', 'text', 'process', 'text']);
  assert.deepEqual(gInterleaved[0].steps.map((s) => s.kind), ['tool', 'tool']);
  assert.equal(gInterleaved[1].text, '先拿到剪贴板和位置，接着再查一下天气。');
  assert.deepEqual(gInterleaved[2].steps.map((s) => s.kind), ['tool', 'tool']);
  assert.equal(gInterleaved[3].text, '最终答复：今天深圳晴。');

  // 2. 前置思考 + 空白换行 + 工具 + 中间文本 + 后置思考 + 工具 + 最终正文：纯空白过滤、思考并入相邻工具组、中间文本绝不折叠
  const g1 = groupBlocksForDisplay([
    { type: 'thinking', text: '先思考怎么查' },
    { type: 'text', text: '\n\n  ' },
    mkTool('t1', 'clipboard_read'),
    { type: 'text', text: '查到剪贴板内容，继续定位。' },
    { type: 'thinking', text: '再查定位' },
    mkTool('t2', 'location_get'),
    { type: 'thinking', text: '总结答案' },
    { type: 'text', text: '最终答复' },
  ]);
  assert.deepEqual(g1.map((x) => x.kind), ['process', 'text', 'process', 'text']);
  assert.deepEqual(g1[0].steps.map((s) => s.kind), ['thinking', 'tool']);
  assert.equal(g1[1].text, '查到剪贴板内容，继续定位。');
  assert.deepEqual(g1[2].steps.map((s) => s.kind), ['thinking', 'tool', 'thinking']);
  assert.equal(g1[3].text, '最终答复');

  // 3. 工具前有过渡短语：前置思考单行展示、过渡文本直接显示、工具折叠、最终正文直接显示
  const g2 = groupBlocksForDisplay([
    { type: 'thinking', text: '前置思考内容' },
    { type: 'text', text: '我来帮你查一下。' },
    mkTool('t1', 'clipboard_read'),
    { type: 'thinking', text: '后置思考内容' },
    { type: 'text', text: '正式回复正文' },
  ]);
  assert.deepEqual(g2.map((x) => x.kind), ['thinking', 'text', 'process', 'text']);
  assert.equal(g2[1].text, '我来帮你查一下。');
  assert.deepEqual(g2[2].steps.map((s) => s.kind), ['tool', 'thinking']);
  assert.equal(g2[3].text, '正式回复正文');

  // 4. 纯思考 + 正文（无工具）：保持轻量单行 thinking，不套过程壳
  const g3 = groupBlocksForDisplay([
    { type: 'thinking', text: '一段独立思考' },
    { type: 'text', text: '直接回答' },
  ]);
  assert.deepEqual(g3.map((x) => x.kind), ['thinking', 'text']);

  // 5. 含交互成果卡的工具（render_html / interactive / draw / map_*）：按原顺序外露，不折进过程汇总条
  const g4 = groupBlocksForDisplay([
    { type: 'thinking', text: '准备画图' },
    { type: 'text', text: '马上为你生成' },
    mkTool('t1', 'time_now'),
    mkTool('t2', 'render_html'),
    { type: 'thinking', text: '已生成完毕' },
    { type: 'text', text: '已生成页面' },
  ]);
  assert.deepEqual(g4.map((x) => x.kind), ['thinking', 'text', 'process', 'artifact-tool', 'thinking', 'text']);
  assert.equal(g4[1].text, '马上为你生成');
  assert.deepEqual(g4[2].steps.map((s) => s.kind), ['tool']);
  assert.equal(g4[3].trace.name, 'render_html');
  assert.equal(g4[5].text, '已生成页面');

  // 6. 工具收尾无尾文本（例如中断/达到轮数上限）：前面的文本仍保持可见，不被吞掉
  const gTailTool = groupBlocksForDisplay([
    { type: 'text', text: '已经完成第一步。' },
    mkTool('t1', 'clipboard_read'),
    mkTool('t2', 'location_get'),
  ]);
  assert.deepEqual(gTailTool.map((x) => x.kind), ['text', 'process']);
  assert.equal(gTailTool[0].text, '已经完成第一步。');
  assert.deepEqual(gTailTool[1].steps.map((s) => s.kind), ['tool', 'tool']);

  // 7. 语音朗读提取可见正文块：默认与交错模式对齐，关闭配置时与合并折叠模式对齐
  const msg = {
    id: 'm_inter',
    role: 'assistant',
    at: 1,
    content: '先查一下\n最终答案',
    blocks: [
      { type: 'text', text: '先查一下' },
      mkTool('t1', 'clipboard_read'),
      { type: 'text', text: '最终答案' },
    ],
  };
  assert.deepEqual(extractVisibleTextBlocks(msg, { showIntermediateText: true }), ['先查一下', '最终答案']);
  assert.deepEqual(extractVisibleTextBlocks(msg, { showIntermediateText: false }), ['最终答案']);
});

test('groupBlocksForDisplay（可选配置 showIntermediateText=false）：将最终正文前的思考+过渡语+工具统一收进同一折叠组，交互成果卡永不隐藏', () => {
  const mkTool = (id, name, extra = {}) => ({
    type: 'tool',
    trace: { id, name, argsText: '{}', status: 'done', result: 'ok', startedAt: 1, ...extra },
  });

  // 1. 真实模型高频场景：前置思考 → 纯换行 text("\n") → 工具 → 后置思考 → 最终正文
  const g1 = groupBlocksForDisplay(
    [
      { type: 'thinking', text: '先思考怎么查' },
      { type: 'text', text: '\n\n  ' },
      mkTool('t1', 'clipboard_read'),
      { type: 'thinking', text: '再查定位' },
      mkTool('t2', 'location_get'),
      { type: 'thinking', text: '总结答案' },
      { type: 'text', text: '最终答复' },
    ],
    { showIntermediateText: false },
  );
  assert.deepEqual(g1.map((x) => x.kind), ['process', 'text']);
  assert.deepEqual(g1[0].steps.map((s) => s.kind), ['thinking', 'tool', 'thinking', 'tool', 'thinking']);
  assert.equal(g1[1].text, '最终答复');

  // 2. 工具前有过渡短语（如「我来帮你查一下」）：前置思考 + 过渡语 + 工具 + 后置思考全部收进同一个 process 组
  const g2 = groupBlocksForDisplay(
    [
      { type: 'thinking', text: '前置思考内容' },
      { type: 'text', text: '我来帮你查一下。' },
      mkTool('t1', 'clipboard_read'),
      { type: 'thinking', text: '后置思考内容' },
      { type: 'text', text: '正式回复正文' },
    ],
    { showIntermediateText: false },
  );
  assert.deepEqual(g2.map((x) => x.kind), ['process', 'text']);
  assert.deepEqual(g2[0].steps.map((s) => s.kind), ['thinking', 'text', 'tool', 'thinking']);
  assert.equal(g2[1].text, '正式回复正文');

  // 3. 含交互成果卡的工具（render_html / interactive / draw / map_*）：单独外露，不折进过程汇总条
  const g4 = groupBlocksForDisplay(
    [
      { type: 'thinking', text: '准备画图' },
      { type: 'text', text: '马上为你生成' },
      mkTool('t1', 'time_now'),
      mkTool('t2', 'render_html'),
      { type: 'thinking', text: '已生成完毕' },
      { type: 'text', text: '已生成页面' },
    ],
    { showIntermediateText: false },
  );
  assert.deepEqual(g4.map((x) => x.kind), ['process', 'artifact-tool', 'text']);
  assert.deepEqual(g4[0].steps.map((s) => s.kind), ['thinking', 'text', 'tool', 'thinking']);
  assert.equal(g4[1].trace.name, 'render_html');
  assert.equal(g4[2].text, '已生成页面');
});

