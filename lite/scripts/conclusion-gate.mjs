/**
 * conclusion-gate.mjs — 强结论门禁（harness P0-1）
 * 用法（AGENTS.md 规定：输出"确定/一定/元凶/根因就是"之前必跑）：
 *   npm run guard:conclusion -- --claim "确定就是反代吞 POST" \
 *     --timeline "反代 23:29 引入，401 最早 12/3 13:34" \
 *     --counter "12/4 桌面端 533 次 401，桌面不走反代" \
 *     --boundary "同路径之外也出现，待核实"
 * 退出码：0=允许强结论；1=证据不足必须降级为假设；2=参数错误
 *
 * 2026-12-06 三 agent 实测修正：原正则含裸「确定/一定/肯定」会误伤口语
 * （「确定一下会议时间」被拦）。改为强结论词必须与「是/就是/导致/因为」搭配，
 * 或使用元凶/根因就是等明确词。证据阈值改 6 且要求 ≥3 个不同字符（拒绝 aaaaaaaa）。
 */
const argv = process.argv.slice(2);
const pick = (key) => {
  const i = argv.indexOf('--' + key);
  if (i < 0) return '';
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v.trim() : '';
};
const claim = pick('claim');
const evidence = {
  timeline: pick('timeline'),
  counter: pick('counter'),
  boundary: pick('boundary'),
};
const STRONG = /元凶|根因就是|就是它|百分百|必然(?:是|就是)|(?:确定|一定|肯定).{0,12}(?:是|就是|导致|因为)/;
const meaningful = (v) => v.length >= 6 && new Set(v.replace(/\s/g, '')).size >= 3;

if (!claim) {
  console.error('[gate] 缺少 --claim，用法见文件头；退出码 2');
  process.exit(2);
}
if (!STRONG.test(claim)) {
  console.log('[gate] 非强结论，跳过门禁：' + claim);
  process.exit(0);
}
const missing = Object.entries(evidence)
  .filter(([, v]) => !meaningful(v))
  .map(([k]) => k);
if (missing.length) {
  console.error('[gate] ✗ 证据不足，不得使用强结论词。缺少或过短：' + missing.join(', '));
  console.error('[gate] 请改写为「假设：' + claim + '；待验证：' + missing.join('/') + '」');
  process.exit(1);
}
console.log('[gate] ✓ 三问齐备，允许强结论：' + claim);
process.exit(0);
