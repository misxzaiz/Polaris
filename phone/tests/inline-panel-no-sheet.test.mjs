/**
 * AI 对话内嵌功能面板防弹窗回归测试：
 * 验证所有 AI 工具展示/操作功能组件时一律原位返回对话内嵌卡片（EmbeddedPanelCard），
 * 绝不自动拉起遮挡聊天的底部上拉工作台（PanelHub / panelHubOpen）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo } from '../src/core/sessions.ts';
import { panelRuntime } from '../src/core/panel-runtime.ts';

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

function memKv() {
  const m = new Map();
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => m.set(k, v),
    remove: (k) => m.delete(k),
  };
}

test('AI 对话工具全链路收敛为内嵌卡片，绝不自动弹出 PanelHub 上拉面板', async () => {
  installNodeGlobals();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false }), { status: 404 });

  const ctrl = new AppController();
  try {
    await ctrl.init(new MemoryRepo(), memKv());
    const findTool = (name) => ctrl.state.caps.flatMap((c) => c.tools).find((t) => t.name === name);

    // 1. panel_open 即使被模型强行传入 mode="sheet"，也统一落为对话内嵌卡片，不弹 PanelHub
    const panelOpen = findTool('panel_open');
    assert.ok(panelOpen);
    const forcedSheet = await panelOpen.run({ panelId: 'ledger', mode: 'sheet' });
    assert.equal(ctrl.state.panelHubOpen, false, 'panel_open(mode=sheet) 不应弹工作台上拉面板');
    assert.equal(forcedSheet.card?.kind, 'panel');
    assert.equal(forcedSheet.card?.data?.panelId, 'ledger');

    // 2. panel_state 读取未挂载面板（如 map）时只读返回提示，绝不弹工作台 Sheet
    panelRuntime.unregister('map');
    const panelState = findTool('panel_state');
    assert.ok(panelState);
    const mapStateRes = await panelState.run({ panelId: 'map' });
    assert.equal(ctrl.state.panelHubOpen, false, 'panel_state 未挂载时不应弹工作台上拉面板');
    assert.match(String(mapStateRes), /未挂载/);

    // 3. panel_act 操作未挂载面板：
    // 3a) 无 ctx.setCard 时不弹 Sheet，返回对话内嵌卡片
    const panelAct = findTool('panel_act');
    assert.ok(panelAct);
    const actNoCtx = await panelAct.run({ panelId: 'map', action: 'focus', params: { name: '天安门' } });
    assert.equal(ctrl.state.panelHubOpen, false, 'panel_act 未挂载时不应弹工作台上拉面板');
    assert.equal(actNoCtx.card?.kind, 'panel');
    assert.equal(actNoCtx.card?.data?.panelId, 'map');
    assert.equal(actNoCtx.card?.data?.eager, true);

    // 3b) 有 ctx.setCard 时实时原位挂卡，待对话卡片注册 panelRuntime 后直接完成动作
    const cardsPushed = [];
    let unregMap = null;
    const actWithCtx = await panelAct.run(
      { panelId: 'map', action: 'focus', params: { name: '外滩' } },
      {
        callId: 'c_map_1',
        signal: new AbortController().signal,
        setCard: (card) => {
          cardsPushed.push(card);
          // 模拟 EmbeddedPanelCard 收到卡片后立刻挂载并注册 panelRuntime
          queueMicrotask(() => {
            unregMap = panelRuntime.register({
              id: 'map',
              title: '地图·地铁',
              kind: 'builtin',
              getState: () => ({ center: '外滩' }),
              actions: [{ name: 'focus', description: '聚焦地点' }],
              invoke: async (act, p) => ({ ok: true, act, target: p.name }),
            });
          });
        },
      },
    );
    unregMap?.();
    assert.equal(ctrl.state.panelHubOpen, false, 'panel_act 原位挂载执行后不应弹工作台');
    assert.equal(cardsPushed.length, 1);
    assert.equal(cardsPushed[0].data.panelId, 'map');
    assert.equal(actWithCtx.card?.data?.panelId, 'map');
    assert.match(actWithCtx.text, /外滩/);

    // 4. panel_act('phone', 'openTab', { tab: 'sensors' }) 返回带 initialData 的内嵌卡片，不弹工作台
    const phoneTab = await panelAct.run({ panelId: 'phone', action: 'openTab', params: { tab: 'sensors' } });
    assert.equal(ctrl.state.panelHubOpen, false, 'phone.openTab 不应弹工作台上拉面板');
    assert.equal(phoneTab.card?.kind, 'panel');
    assert.equal(phoneTab.card?.data?.panelId, 'phone');
    assert.deepEqual(phoneTab.card?.data?.initialData, { tab: 'sensors' });

    // 5. app_act('nav.panel_open') 不弹工作台 Sheet，返回对话内嵌卡片
    const appAct = findTool('app_act');
    assert.ok(appAct);
    const navPanel = await appAct.run({ action: 'nav.panel_open', params: { panelId: 'translate', props: { text: 'hello' } } });
    assert.equal(ctrl.state.panelHubOpen, false, 'app_act(nav.panel_open) 不应弹工作台上拉面板');
    assert.equal(navPanel.card?.kind, 'panel');
    assert.equal(navPanel.card?.data?.panelId, 'translate');
    assert.deepEqual(navPanel.card?.data?.initialData, { text: 'hello' });

    const navEmpty = await appAct.run({ action: 'nav.panel_open', params: {} });
    assert.equal(ctrl.state.panelHubOpen, false, 'app_act(nav.panel_open 无 panelId) 不应弹空白工作台');
    assert.match(String(navEmpty), /panelId/);

    // 6. translate({ url }) 返回对话内嵌翻译面板卡片并携带 autoRun + autoRunAt，不弹工作台
    const translateTool = findTool('translate');
    assert.ok(translateTool);
    const trPage = await translateTool.run({ url: 'https://example.com/article', to: 'zh' });
    assert.equal(ctrl.state.panelHubOpen, false, 'translate(url) 不应弹工作台上拉面板');
    assert.equal(trPage.card?.kind, 'panel');
    assert.equal(trPage.card?.data?.panelId, 'translate');
    assert.equal(trPage.card?.data?.initialData?.url, 'https://example.com/article');
    assert.equal(trPage.card?.data?.initialData?.autoRun, true);
    assert.equal(typeof trPage.card?.data?.initialData?.autoRunAt, 'number');
    assert.equal(trPage.card?.data?.initialData?.to, 'zh');

    // 7. screen_recorder({ action: 'open_panel' }) 返回对话内嵌录屏卡片，不弹工作台
    const recorderTool = findTool('screen_recorder');
    assert.ok(recorderTool);
    const recOut = await recorderTool.run({ action: 'open_panel' });
    assert.equal(ctrl.state.panelHubOpen, false, 'screen_recorder(open_panel) 不应弹工作台上拉面板');
    assert.equal(recOut.card?.kind, 'panel');
    assert.equal(recOut.card?.data?.panelId, 'recorder');

    // 8. 插件工具声明 openView(mode='sheet') 和 panelAction(openMode='sheet') 也全部收敛为对话内嵌卡片
    await ctrl.deployPlugin(
      {
        id: 'sheet_guard_demo',
        name: '防弹窗测试插件',
        version: '1.0.0',
        tools: [
          {
            name: 'view_sheet',
            label: '查看视图',
            description: '测试 sheet 模式自动收敛为对话内嵌',
            parameters: { type: 'object', properties: { topic: { type: 'string' } } },
            openView: { mode: 'sheet', passArgsAsInitialData: true },
          },
          {
            name: 'act_sheet',
            label: '执行面板动作',
            description: '测试 panelAction sheet 模式不弹工作台',
            parameters: { type: 'object', properties: { v: { type: 'number' } } },
            panelAction: { action: 'ping', openMode: 'sheet' },
          },
        ],
      },
      { 'index.html': '<!doctype html><html><body>demo</body></html>' },
    );

    const viewTool = findTool('sheet_guard_demo__view_sheet');
    const actPluginTool = findTool('sheet_guard_demo__act_sheet');
    assert.ok(viewTool && actPluginTool);

    const viewRes = await viewTool.run({ topic: 'inline-only' });
    assert.equal(ctrl.state.panelHubOpen, false, '插件 openView(mode=sheet) 不应弹工作台上拉面板');
    assert.equal(viewRes.card?.kind, 'panel');
    assert.equal(viewRes.card?.data?.panelId, 'plugin:sheet_guard_demo');
    assert.deepEqual(viewRes.card?.data?.initialData, { topic: 'inline-only' });

    const actPluginRes = await actPluginTool.run({ v: 42 });
    assert.equal(ctrl.state.panelHubOpen, false, '插件 panelAction(openMode=sheet) 不应弹工作台上拉面板');
    assert.equal(actPluginRes.card?.kind, 'panel');
    assert.equal(actPluginRes.card?.data?.panelId, 'plugin:sheet_guard_demo');

    // 9. 用户手动点击工作台按钮（直接调 app.openPanelHub）依然完全可用
    ctrl.openPanelHub('ledger');
    assert.equal(ctrl.state.panelHubOpen, true);
    assert.equal(ctrl.state.activePanelId, 'ledger');
  } finally {
    globalThis.fetch = origFetch;
  }
});
