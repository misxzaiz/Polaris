import test from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo } from '../src/core/sessions.ts';
import { SETTINGS_KEY } from '../src/core/settings.ts';
import { buildSystemPrompt } from '../src/core/prompt.ts';
import { DEFAULT_SETTINGS } from '../src/core/settings.ts';

function installNodeGlobals() {
  if (!globalThis.window) {
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      innerWidth: 390,
      innerHeight: 844,
    };
  }
  if (!globalThis.document) {
    globalThis.document = { addEventListener: () => {}, removeEventListener: () => {} };
  }
}

function memKv() {
  const map = new Map();
  return { get: (key) => map.get(key) ?? null, set: (key, value) => map.set(key, value), remove: (key) => map.delete(key) };
}

test('workspace floating panel keeps tabs alive while collapsing and closing', async () => {
  installNodeGlobals();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false }), { status: 404 });

  const controller = new AppController();
  try {
    await controller.init(new MemoryRepo(), memKv());
    controller.openWorkspacePanel('map', { focus: '人民广场' });
    assert.equal(controller.state.workspacePanel.open, true);
    assert.equal(controller.state.workspacePanel.collapsed, false);
    assert.equal(controller.state.workspacePanel.activeTabId, 'map');

    controller.openWorkspacePanel('ledger');
    assert.deepEqual(
      controller.state.workspacePanel.tabs.map((tab) => tab.panelId),
      ['map', 'ledger'],
    );

    controller.toggleWorkspacePanelCollapsed(true);
    assert.equal(controller.state.workspacePanel.collapsed, true);
    assert.equal(controller.state.workspacePanel.tabs.length, 2, '折叠不能销毁页签实例');

    controller.toggleWorkspacePanelCollapsed(false);
    assert.equal(controller.state.workspacePanel.collapsed, false);
    assert.equal(controller.state.workspacePanel.activeTabId, 'ledger');

    controller.closeWorkspacePanel();
    assert.equal(controller.state.workspacePanel.open, false);
    assert.equal(controller.state.workspacePanel.tabs.length, 2, '关闭宿主不能销毁页签实例');

    controller.openWorkspacePanel('ledger');
    assert.equal(controller.state.workspacePanel.open, true);
    assert.equal(controller.state.workspacePanel.activeTabId, 'ledger', '重新打开恢复最后活跃页签');
    assert.equal(controller.state.workspacePanel.tabs.length, 2, '重复打开只复用页签，不重复入栈');

    controller.closeWorkspacePanelTab('ledger');
    assert.equal(controller.state.workspacePanel.activeTabId, 'map', '关闭当前页签切到相邻页签');
    assert.deepEqual(
      controller.state.workspacePanel.tabs.map((tab) => tab.panelId),
      ['map'],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('workspace mode and ratio persist through settings and switching', async () => {
  installNodeGlobals();
  const kv = memKv();
  const controller = new AppController();
  await controller.init(new MemoryRepo(), kv);

  assert.equal(controller.state.settings.ui.workspaceMode, 'floating');
  assert.equal(controller.state.settings.ui.workspaceRatio, 0.38);

  controller.openWorkspacePanel('map');
  controller.setWorkspacePanelMode('right');
  assert.equal(controller.state.workspacePanel.mode, 'right');
  assert.equal(controller.state.workspacePanel.collapsed, false);

  controller.setWorkspacePanelRatio(0.81);
  assert.equal(controller.state.workspacePanel.ratio, 0.7);
  await new Promise((resolve) => setTimeout(resolve, 350));

  const saved = JSON.parse(kv.get(SETTINGS_KEY) || '{}');
  assert.equal(saved.ui.workspaceMode, 'right');
  assert.equal(saved.ui.workspaceRatio, 0.7);

  controller.closeWorkspacePanel();
  assert.equal(controller.state.workspacePanel.tabs.length, 1, '关闭宿主不丢页签栈');

  controller.openWorkspacePanel('map');
  assert.equal(controller.state.workspacePanel.mode, 'right', '重新打开沿用用户设置宿主');
});

test('AI workspace target is visible in app state, app actions, and system prompt', async () => {
  installNodeGlobals();
  const controller = new AppController();
  await controller.init(new MemoryRepo(), memKv());

  const initial = controller.getAppStateSnapshot().workspace;
  assert.equal(initial.targetId, 'workspace.right');
  assert.equal(initial.open, false);

  await controller.runAppAction('workspace.open', { panelId: 'map' });
  await controller.runAppAction('workspace.set_mode', { mode: 'right' });
  await controller.runAppAction('workspace.select', { panelId: 'map' });

  const state = controller.getAppStateSnapshot().workspace;
  assert.equal(state.targetId, 'workspace.right');
  assert.equal(state.open, true);
  assert.equal(state.mode, 'right');
  assert.equal(state.activePanelId, 'map');

  await controller.runAppAction('workspace.collapse', {});
  assert.equal(controller.state.workspacePanel.collapsed, true);

  await controller.runAppAction('workspace.set_ratio', { ratio: 0.55 });
  assert.equal(controller.state.workspacePanel.ratio, 0.55);

  const prompt = buildSystemPrompt(DEFAULT_SETTINGS, {
    now: new Date(),
    device: null,
    caps: [],
    computer: null,
    memory: [],
    workspace: {
      open: true,
      collapsed: controller.state.workspacePanel.collapsed,
      mode: controller.state.workspacePanel.mode,
      activePanelId: controller.state.workspacePanel.activeTabId,
    },
  });
  assert.match(prompt, /workspace\.right=面板 map/);
  assert.match(prompt, /workspace\.left/);

  await controller.runAppAction('workspace.close', {});
  assert.equal(controller.state.workspacePanel.open, false);
  assert.equal(controller.state.workspacePanel.tabs.length, 1, 'AI 关闭宿主不销毁页签栈');
});

test('landscape opens workspace as right pane and orientation realigns mode', async () => {
  installNodeGlobals();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false }), { status: 404 });
  const controller = new AppController();
  try {
    await controller.init(new MemoryRepo(), memKv());

    // 竖屏打开：沿用用户宿主设置（默认 floating）
    globalThis.window.innerWidth = 390;
    globalThis.window.innerHeight = 844;
    controller.openWorkspacePanel('map');
    assert.equal(controller.state.workspacePanel.mode, 'floating', '竖屏默认悬浮窗');

    // 竖→横旋转对账：悬浮升级为右栏
    controller.alignWorkspacePanelToOrientation(true);
    assert.equal(controller.state.workspacePanel.mode, 'right', '横屏旋转后升级为固定右侧栏');
    assert.equal(controller.state.workspacePanel.tabs.length, 1, '旋转升级不销毁页签');

    // 横屏再打开新面板：直接 right 模式
    globalThis.window.innerWidth = 844;
    globalThis.window.innerHeight = 390;
    controller.openWorkspacePanel('terminal');
    assert.equal(controller.state.workspacePanel.mode, 'right', '横屏打开面板默认固定右侧栏');
    assert.equal(controller.state.workspacePanel.activeTabId, 'terminal');

    // 横→竖旋转对账：右栏退回悬浮
    globalThis.window.innerWidth = 390;
    globalThis.window.innerHeight = 844;
    controller.alignWorkspacePanelToOrientation(false);
    assert.equal(controller.state.workspacePanel.mode, 'floating', '竖屏旋转后退回悬浮窗');
    assert.equal(controller.state.workspacePanel.tabs.length, 2, '旋转退回不销毁页签栈');

    // 幂等：重复对齐不产生多余写（状态不变）
    const before = controller.state.workspacePanel;
    controller.alignWorkspacePanelToOrientation(false);
    assert.equal(controller.state.workspacePanel, before, '已对齐时对账不重写状态');

    // 未打开工作区时对账为空操作
    controller.closeWorkspacePanel();
    controller.alignWorkspacePanelToOrientation(true);
    assert.equal(controller.state.workspacePanel.open, false, '未打开时对账不改变 open');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window.innerWidth = 390;
    globalThis.window.innerHeight = 844;
  }
});
