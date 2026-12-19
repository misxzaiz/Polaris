/**
 * harness-guards.test.mjs — 锁住三道 harness 门禁本身，防止日后被悄悄删掉。
 * 2026-12-06 三 agent 实测修正版：
 *   - 门禁正则需搭配强结论语境，不误伤「确定一下会议时间」；
 *   - 证据需 ≥3 个不同字符，拒绝 aaaaaaaa 占位；
 *   - 回归守卫需区分环境错误与真实断言失败、基线可配；
 *   - 发版探测需 60s 窗口且 dry 也调用 probeLive。
 * 反向验证：在补丁前 HEAD 上，脚本不存在 / 关键词缺失 → 全败。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');
const gate = resolve(root, 'scripts/conclusion-gate.mjs');
const runGate = (...args) => spawnSync(process.execPath, [gate, ...args], { encoding: 'utf8' });

test('强结论缺三问 → 门禁拒绝（exit 1）', () => {
  assert.ok(existsSync(gate), 'conclusion-gate.mjs 必须存在');
  const r = runGate('--claim', '确定就是反代吞 POST', '--timeline', '随便');
  assert.equal(r.status, 1, '缺反证/边界时必须拒绝强结论');
  assert.match(r.stderr, /证据不足/);
});

test('三问齐备 → 放行（exit 0）', () => {
  const r = runGate(
    '--claim', '确定就是反代吞 POST',
    '--timeline', '反代 23:29 引入，401 最早 12/3 13:34',
    '--counter', '12/4 桌面端 533 次 401，桌面不走反代',
    '--boundary', '同路径之外也出现，待核实',
  );
  assert.equal(r.status, 0);
  assert.match(r.stdout, /三问齐备/);
});

test('弱结论跳过门禁，不阻塞日常输出', () => {
  const r = runGate('--claim', '初步看可能是会话问题');
  assert.equal(r.status, 0);
});

test('缺少 --claim → 参数错误（exit 2）', () => {
  assert.equal(runGate('--timeline', '随便写点什么').status, 2);
});

test('回归守卫用 HEAD 临时 worktree 做反向验证', () => {
  const src = read('scripts/regression-guard.mjs');
  assert.match(src, /git worktree add/);
  assert.match(src, /process\.exitCode = 1/);
  assert.match(src, /(?:worktree remove|'worktree', 'remove')/);
});

test('package.json 注册两条门禁命令', () => {
  const pkg = read('package.json');
  assert.match(pkg, /"guard:conclusion"/);
  assert.match(pkg, /"guard:regression"/);
});

test('AGENTS.md 含模式约定与三问纪律', () => {
  const agents = read('AGENTS.md');
  assert.match(agents, /## 工作模式/);
  assert.match(agents, /仅分析 \/ 仅梳理/);
  assert.match(agents, /确定 \/ 一定 \/ 元凶/);
  assert.match(agents, /先观测后修复/);
  assert.match(agents, /测试反向验证/);
});

test('release 终检核对 env 实际值与产物新鲜度', () => {
  const src = read('scripts/release.mjs');
  assert.match(src, /pm2 jlist/);
  assert.match(src, /PLITE_SESSION_TTL_MS/);
  assert.match(src, /pm_uptime/);
  assert.match(src, /mtimeMs/);
});

test('门禁不误伤口语里的「确定/一定」', () => {
  for (const c of ['确定一下会议时间', '我确定了时间线', '一定按时发版']) {
    assert.equal(runGate('--claim', c).status, 0, '不应拦截：' + c);
  }
});

test('门禁拒绝无语义的占位证据', () => {
  const r = runGate('--claim', '确定就是反代 bug',
    '--timeline', 'aaaaaaaa', '--counter', 'bbbbbbbb', '--boundary', 'cccccccc');
  assert.equal(r.status, 1, '纯重复字符不应算证据');
});

test('回归守卫必须区分环境错误与真实断言失败', () => {
  const src = read('scripts/regression-guard.mjs');
  assert.match(src, /ERR_MODULE_NOT_FOUND/);
  assert.match(src, /PLITE_BASE_REF/);
  assert.match(src, /realFailure/);
});

test('发版终检必须用宽松时间窗且覆盖 dry', () => {
  const src = read('scripts/release.mjs');
  assert.match(src, /stampMs - 60_000/);
  assert.match(src, /function probeLive/);
  const dryBlock = src.slice(src.indexOf('if (DRY)'), src.indexOf('// ---------- 1.'));
  assert.match(dryBlock, /probeLive/);
});
