/**
 * 2C 统一浮层登记（useOverlay）行为回归：
 * - Sheet/抽屉内操作/上下文详情/工作区菜单/全屏 共用顶层登记；
 * - 仅顶层消费返回 / Esc / 遮罩点击；关闭恢复焦点；
 * - window 'pp-overlay-change' 事件与 documentElement data-pp-overlay 属性同步。
 * 这里验证 registry 的纯逻辑（node 环境），React Hook 部分由渲染端契约保证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  registerOverlay,
  unregisterOverlay,
  overlayStackSnapshot,
  topOverlay,
  consumeTopOverlay,
  __resetOverlayRegistryForTest,
} from '../src/app/useOverlay.ts';

test('useOverlay 登记栈：后进为顶层，逐层弹出', () => {
  __resetOverlayRegistryForTest();
  const closed = [];
  const a = registerOverlay('drawer', () => closed.push('a'));
  const b = registerOverlay('sheet', () => closed.push('b'));
  assert.equal(topOverlay()?.id, b.id, '后注册的为顶层');

  // 只有顶层能被消费
  assert.equal(consumeTopOverlay(a.id), false, '非顶层不可消费');
  assert.deepEqual(closed, []);
  assert.equal(consumeTopOverlay(b.id), true, '顶层可消费');
  assert.deepEqual(closed, ['b']);
  assert.equal(topOverlay()?.id, a.id, '弹出后下一层成为顶层');

  unregisterOverlay(a.id);
  assert.equal(topOverlay(), null);
  assert.deepEqual(closed, ['b'], 'unregister 不触发关闭回调（仅移除登记）');
});

test('overlayStackSnapshot 反映当前栈，供事件与属性同步', () => {
  __resetOverlayRegistryForTest();
  assert.equal(overlayStackSnapshot().length, 0);
  const a = registerOverlay('fullscreen', () => {});
  const b = registerOverlay('sheet', () => {});
  const snap = overlayStackSnapshot();
  assert.deepEqual(snap.map((x) => x.id), [a.id, b.id]);
  assert.deepEqual(snap.map((x) => x.kind), ['fullscreen', 'sheet']);
  unregisterOverlay(a.id);
  unregisterOverlay(b.id);
  assert.equal(overlayStackSnapshot().length, 0);
});
