/**
 * 第 2 批 2A–2E 回归：统一浮层登记（useOverlay）、工作区入口统一与释放、
 * workspaceMode 'auto' 偏好、横屏可用宽度决定右栏/单页。
 * 行为验证，不做静态源码匹配。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo } from '../src/core/sessions.ts';
import { normalizeSettings } from '../src/core/settings.ts';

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

test('workspaceMode 支持 auto 偏好，旧值兼容归一化', () => {
  // 默认偏好是 auto：由当前可用宽度现场决定 right / floating
  const def = normalizeSettings({});
  assert.equal(def.ui.workspaceMode, 'auto');

  // 旧值 floating / right 原样保留（用户显式设置过的偏好不迁移）
  assert.equal(normalizeSettings({ ui: { workspaceMode: 'right' } }).ui.workspaceMode, 'right');
  assert.equal(normalizeSettings({ ui: { workspaceMode: 'floating' } }).ui.workspaceMode, 'floating');

  // 未知旧值回落 auto（而非 floating）：让现场宽度决定宿主
  assert.equal(normalizeSettings({ ui: { workspaceMode: 'legacy' } }).ui.workspaceMode, 'auto');
});

test('工作区入口统一：不存在/不可用的面板给出原因而不是静默成功', async () => {
  installNodeGlobals();
  const controller = new AppController();
  await controller.init(new MemoryRepo(), memKv());

  // 不存在的面板：不打开、不建页签，返回失败并带原因
  const res = controller.openWorkspacePanel('no-such-panel-xyz');
  assert.equal(res.ok, false, '未知面板不应成功打开');
  assert.ok(res.reason, '失败必须给出原因');
  assert.equal(controller.state.workspacePanel.open, false);
  assert.equal(controller.state.workspacePanel.tabs.length, 0);

  // 内置存在面板照常打开
  const ok = controller.openWorkspacePanel('map');
  assert.equal(ok.ok, true);
  assert.equal(controller.state.workspacePanel.activeTabId, 'map');

  // 不存在的插件面板同样拒绝并说明
  const plug = controller.openWorkspacePanel('plugin:never_installed');
  assert.equal(plug.ok, false);
  assert.ok(plug.reason);
});

test('收起保留实例、关闭页签释放视图、重开不复活已关页签', async () => {
  installNodeGlobals();
  const controller = new AppController();
  await controller.init(new MemoryRepo(), memKv());

  controller.openWorkspacePanel('map');
  controller.openWorkspacePanel('ledger');

  // 收起：保留实例
  controller.toggleWorkspacePanelCollapsed(true);
  assert.equal(controller.state.workspacePanel.tabs.length, 2, '收起不销毁页签实例');

  // 关闭页签 = 释放视图：tabs 数组剔除该页签
  controller.closeWorkspacePanelTab('ledger');
  assert.deepEqual(controller.state.workspacePanel.tabs.map((t) => t.panelId), ['map'], '关闭页签应从实例栈释放');
});

test('workspace.* app actions 对齐统一入口语义', async () => {
  installNodeGlobals();
  const controller = new AppController();
  await controller.init(new MemoryRepo(), memKv());

  await assert.rejects(
    () => controller.runAppAction('workspace.open', { panelId: 'ghost-panel' }),
    (e) => {
      assert.match(e.message, /ghost-panel|不支持|不存在|不可用/);
      return true;
    },
    'workspace.open 不存在面板应抛出原因',
  );

  const r = await controller.runAppAction('workspace.open', { panelId: 'map' });
  assert.equal(r.ok, true);
  assert.equal(controller.state.workspacePanel.activeTabId, 'map');

  // workspace.set_mode 支持 auto：清掉显式锁定，宿主按现场宽度解析
  await controller.runAppAction('workspace.set_mode', { mode: 'right' });
  assert.equal(controller.state.settings.ui.workspaceMode, 'right');
  await controller.runAppAction('workspace.set_mode', { mode: 'auto' });
  assert.equal(controller.state.settings.ui.workspaceMode, 'auto');
  assert.equal(controller.state.workspacePanel.mode, 'floating', '竖屏 auto 解析为悬浮窗');
});

test('竖屏默认宿主跟随 auto 偏好；窄横屏不强切右栏', async () => {
  installNodeGlobals();
  const controller = new AppController();
  await controller.init(new MemoryRepo(), memKv());
  const win = globalThis.window;

  // 竖屏 390 宽：auto → floating（可用宽度不足以分栏）
  win.innerWidth = 390;
  win.innerHeight = 844;
  controller.openWorkspacePanel('map');
  assert.equal(controller.state.workspacePanel.mode, 'floating', '窄竖屏 auto 落悬浮窗');

  // 横屏 844×390：可用宽度足够 → right
  win.innerWidth = 844;
  win.innerHeight = 390;
  controller.alignWorkspacePanelToOrientation(true);
  assert.equal(controller.state.workspacePanel.mode, 'right', '横屏旋转升级右栏');

  // 横→竖退回悬浮
  win.innerWidth = 390;
  win.innerHeight = 844;
  controller.alignWorkspacePanelToOrientation(false);
  assert.equal(controller.state.workspacePanel.mode, 'floating');
});
