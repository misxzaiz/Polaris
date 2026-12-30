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
  assert.equal(controller.state.settings.ui.workspaceRatio, 0.44);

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
