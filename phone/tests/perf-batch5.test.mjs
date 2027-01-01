/** 长历史的实际首屏挂载、跳转和阅读位置由 dev/e2e-jank-repro4.mjs 覆盖。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findHistoryMessage, scrollHistoryTo } from '../src/app/historyScroll.ts';

test('进度条与朗读在目标列表同步展开未读消息，重复定位直接命中', (t) => {
  const original = globalThis.CSS;
  globalThis.CSS = { escape: (s) => s };
  t.after(() => {
    if (original) globalThis.CSS = original;
    else delete globalThis.CSS;
  });
  const list = new EventTarget();
  const nodes = new Map();
  const revealed = [];
  list.querySelector = (selector) => nodes.get(selector) ?? null;
  list.addEventListener('polaris:reveal-message', ({ detail }) => {
    revealed.push(detail);
    if (detail === 'm1') nodes.set('[data-msg-id="m1"]', { id: detail });
  });
  const node = findHistoryMessage(list, 'm1');
  assert.equal(node.id, 'm1');
  assert.equal(findHistoryMessage(list, 'm1'), node);
  assert.equal(findHistoryMessage(list, 'deleted'), null);
  assert.deepEqual(revealed, ['m1', 'deleted']);
});

test('跨未读段直跳，短距离或已展开时保留平滑滚动', () => {
  const calls = [];
  const list = {
    clientHeight: 600, scrollTop: 10000,
    querySelector: () => ({}),
    scrollTo: (opts) => calls.push(opts),
  };
  scrollHistoryTo(list, 0);
  scrollHistoryTo(list, 9800);
  list.querySelector = () => null;
  scrollHistoryTo(list, 0);
  assert.deepEqual(calls, [
    { top: 0, behavior: 'instant' },
    { top: 9800, behavior: 'smooth' },
    { top: 0, behavior: 'smooth' },
  ]);
});

test('SessionWindowCell：历史区独立 memo，忙碌态只作用于末条', () => {
  const src = readFileSync(new URL('../src/app/SessionWindowCell.tsx', import.meta.url), 'utf8');
  // UserBubble busy 只在最后一条为真（旧版全列表 busy=!!turn，一条 turn 状态翻转全列表重渲染）；
  // 提取 HistoryList 整体 memo 后由 busyLast prop 承载同一语义
  assert.match(src, /busyLast=\{!!turn\}/, 'HistoryList busyLast 应只在有 turn 时为真');
  assert.match(src, /busy=\{busyLast && m === messages\[messages\.length - 1\]\}/, 'busy 只作用于最后一条消息');
  // 历史列表整体 memo：流式期间 turn 变化不重渲染历史区（长会话流式卡顿根因修复）
  assert.match(src, /const HistoryList = memo/, '历史列表应整体 memo 化');
});
