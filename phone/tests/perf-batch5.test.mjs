/** 第 5 批性能项测试：ChatProgressRail 增量锚点 + SessionWindowCell 背景窗口减载 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const readSrc = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('ChatProgressRail：增量锚点——按 id 精确查询替代全表 querySelectorAll + getBoundingClientRect', () => {
  const src = readSrc('../src/app/ChatProgressRail.tsx');
  // 不再一次性抓全部 user 节点建 Map（旧：querySelectorAll 全表遍历）
  assert.doesNotMatch(src, /querySelectorAll<HTMLElement>\('\[data-msg-id\]\[data-role="user"\]'\)/);
  // 增量查询：按 id 单点查（CSS.escape 保证 id 含特殊字符安全）
  assert.match(src, /querySelector<HTMLElement>\(`\[data-msg-id="\$\{CSS\.escape\(id\)\}"\]\[data-role="user"\]`\)/);
  // 节点卸载时沿用上次实测位置，而不是重新估算
  assert.match(src, /old\.top/, '卸载节点应复用上次实测 top');
  // domCache 有轮换机制（turns 变化时清理不在场的 id），防 Map 无限增长
  assert.match(src, /!live\.has\(id\)\) cache\.delete\(id\)/);
});

test('SessionWindowCell：背景窗口减载——非激活窗口只渲染最近 N 条 + 展开入口', () => {
  const src = readSrc('../src/app/SessionWindowCell.tsx');
  // 减载常量与条件（非激活 + 非单窗口模式才减载）
  assert.match(src, /BG_WINDOW_MSG_LIMIT = 80/);
  assert.match(src, /!isActive && !standalone/, '只有非激活的多窗口才减载');
  // 全量列表单独保留（allVisible），减载只是渲染层切片
  assert.match(src, /allVisible\.slice\(allVisible\.length - bgLimit\)/);
  // 有「加载更早」入口，点开恢复全量
  assert.match(src, /setBgLimit\(0\)/);
  assert.match(src, /加载更早/);
  // UserBubble busy 只在最后一条为真（旧版全列表 busy=!!turn，一条 turn 状态翻转全列表重渲染）；
  // 提取 HistoryList 整体 memo 后由 busyLast prop 承载同一语义
  assert.match(src, /busyLast=\{!!turn\}/, 'HistoryList busyLast 应只在有 turn 时为真');
  assert.match(src, /busy=\{busyLast && m === messages\[messages\.length - 1\]\}/, 'busy 只作用于最后一条消息');
  // 历史列表整体 memo：流式期间 turn 变化不重渲染历史区（长会话流式卡顿根因修复）
  assert.match(src, /const HistoryList = memo/, '历史列表应整体 memo 化');
});
