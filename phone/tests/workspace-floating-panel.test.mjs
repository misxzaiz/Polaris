import test from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo } from '../src/core/sessions.ts';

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
