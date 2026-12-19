# harness 改造 —— 可直接粘贴的具体补丁

日期：2026-12-06
依据：`docs/harness-analysis-phone-agent.md`、`docs/harness-implementation-plan.md`
性质：**方案**。本文档不含已实施的代码改动；所有补丁均为"复制即可用"的精确文本。

> ⚠️ **已实测校正**：三个独立 agent 并行验证后发现 P3/P4/P5/P6 存在逻辑错误（P4 会放过假测试、P5 每次发版必误报）。
> **实施前请先读 `docs/harness-agent-validation.md` 第三节，用其中的修正版替换本文对应段落**；
> 本文保留原文作为设计意图记录，P1/P2 文档补丁可直接使用。

---

## 0. 补丁总表

| 编号 | 目标文件 | 动作 | 风险 | 验收方式 |
|---|---|---|---|---|
| P1 | `AGENTS.md` | 文末追加 2 节 | 零（文档） | 测试断言关键词存在 |
| P2 | `.workbuddy/memory/MEMORY.md` | 新建 | 零（文档） | 测试断言关键词存在 |
| P3 | `scripts/conclusion-gate.mjs` + `tests/harness-guards.test.mjs` | 新建 + 注册 script | 低（独立 CLI） | 4 条行为测试 |
| P4 | `scripts/regression-guard.mjs` | 新建 + 注册 script | 中（临时 worktree，自动清理） | 用已知空转测试回放 |
| P5 | `scripts/release.mjs` | 插入 3.5 段终检 | 中（发版链路，可 `--dry` 验证） | `npm run release -- --dry` |

实施顺序：P1 → P2 → P3 → P4 → P5。P3/P4 可独立回滚；P5 必须最后做。

---

## P1：`AGENTS.md` 文末追加

```markdown

## 工作模式（2026-12-06 定）

- 用户说"仅分析 / 仅梳理 / 看看怎么回事" → **快速问答**：只读文件、日志、数据；只输出结论与方案；**禁止**写文件、改代码、git 提交、发版、装包。发现 bug 也只报告。
- 用户说"改 / 修复 / 提交 / 发版" → **自主工作**：全工具链，仍受下方诊断纪律约束。
- 说"提供方案 / 给原型 / 怎么改"属于**梳理**，不等于授权实施；实施需另行确认。
- 判断不清时默认按"仅梳理"处理。

## 诊断纪律（2026-12-06 定，P0 硬约束）

- **强结论门禁**：输出"确定 / 一定 / 元凶 / 根因就是 X"之前，必须先在内部回答三问，并跑 `npm run guard:conclusion -- --claim "..." --timeline "..." --counter "..." --boundary "..."`：
  1. 时间线：问题最早何时出现？X 是之前还是之后引入的？
  2. 反证：有没有一条数据能推翻 X？
  3. 边界：同样现象在"不该受 X 影响"的路径上出现过吗？
  缺任一证据 → 只能写"假设：X；待验证：时间线/反证/边界"。门禁脚本退出码 1 时不得输出强结论。
- **先观测后修复**：bug 类别 ∈ {auth, connectivity, state-machine} 时，第一条改动必须是补日志字段或上报端点，等一轮真实数据后才允许改逻辑。本项目观测入口：`client-report` 免鉴权端点、401 审计 `hasCookie`/`sidDigest`/`verdict`、`channelLog` 上报。
- **测试反向验证**：新写的回归测试必须在改动前的代码（HEAD）上跑出失败。跑 `npm run guard:regression -- tests/<file>.test.mjs`；旧代码通过 = 空转测试，拒绝提交。报告写明"旧代码 N 败 / 新代码 N 过"。
- **禁止伪造验证条件**：不得手工写 `.polaris-lite-pm2/` 下运行时数据文件来造 consent/session 等状态；用只读观测或测试环境。
- **用户是可信观测者**：用户"我正在用 / 我看到了什么"的陈述优先于基于日志缺失的推断；日志没有请求 ≠ 用户不在。
- **环境状态回显**：涉及 pm2 / deploy / 9826 的操作，前后回显"端口 / clone 路径 / 数据目录"，只认 5000=开发、9826=唯一发布、9825=已停用。
```

---

## P2：新建 `.workbuddy/memory/MEMORY.md`

```markdown
# polaris-lite 项目长期约定

## 工作模式
- 用户说"仅分析 / 仅梳理" → 只读分析，不改文件、不提交、不发版；发现 bug 也只报告。
- 用户说"改 / 修复 / 提交 / 发版" → 自主工作，全工具链。
- "提供方案 / 原型 / 怎么改"属于梳理，不等于授权实施。
- 判断不清时默认仅梳理。

## 诊断纪律（2026-12-06 定）
- 强结论（确定/一定/元凶/根因就是）前必须过三问门禁：`npm run guard:conclusion`。
- auth/connectivity/state-machine 类 bug：先补观测，后改逻辑。
- 新测试必须在 HEAD 上失败：`npm run guard:regression -- tests/<file>.test.mjs`。
- 不手工写 `.polaris-lite-pm2/` 运行时数据造验证条件。
- 用户现场陈述优先于日志缺失推断。
- 发版只走 `npm run release`；9826 唯一发布，9825 永不发布。
```

---

## P3：强结论门禁 CLI

### P3-a 新建 `scripts/conclusion-gate.mjs`（完整内容）

```js
/**
 * conclusion-gate.mjs — 强结论门禁（harness P0-1）
 * 用法（AGENTS.md 规定：输出"确定/一定/元凶/根因就是"之前必跑）：
 *   npm run guard:conclusion -- --claim "确定就是反代吞 POST" \
 *     --timeline "反代 23:29 引入，401 最早 12/3 13:34" \
 *     --counter "12/4 桌面端 533 次 401，桌面不走反代" \
 *     --boundary "同路径之外也出现，待核实"
 * 退出码：0=允许强结论；1=证据不足必须降级为假设；2=参数错误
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
const STRONG = /确定|一定|肯定|必然|元凶|根因就是|就是它|百分百/;
if (!claim) {
  console.error('[gate] 缺少 --claim，用法见文件头；退出码 2');
  process.exit(2);
}
if (!STRONG.test(claim)) {
  console.log('[gate] 非强结论，跳过门禁：' + claim);
  process.exit(0);
}
const missing = Object.entries(evidence)
  .filter(([, v]) => v.length < 8)
  .map(([k]) => k);
if (missing.length) {
  console.error('[gate] ✗ 证据不足，不得使用强结论词。缺少或过短：' + missing.join(', '));
  console.error('[gate] 请改写为「假设：' + claim + '；待验证：' + missing.join('/') + '」');
  process.exit(1);
}
console.log('[gate] ✓ 三问齐备，允许强结论：' + claim);
process.exit(0);
```

### P3-b `package.json` 的 `scripts` 内追加两行

在 `"test:file": ...` 之后、闭合 `}` 之前插入（注意上一行末尾加逗号）：

```json
    "test:file": "node --experimental-strip-types --test --test-force-exit",
    "guard:conclusion": "node scripts/conclusion-gate.mjs",
    "guard:regression": "node scripts/regression-guard.mjs"
```

---

## P4：回归测试反向验证 CLI

### P4-a 新建 `scripts/regression-guard.mjs`（完整内容）

```js
/**
 * regression-guard.mjs — 回归测试反向验证（harness P0-3）
 * 用法：npm run guard:regression -- tests/phone-agent-ui-state.test.mjs
 * 原理：在 HEAD 的临时 git worktree 上跑「新测试」，必须失败；
 *       若通过 → 判定为空转测试（对旧代码无约束力），退出码 1。
 * 依赖：测试文件以自身目录为 root 读源码（本项目既有风格），复制到 worktree 后自然指向 HEAD 源码。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from './sandbox-env.mjs';

const SRC = resolve(process.env.PLITE_SRC_DIR ?? 'D:/space/base/polaris-lite');
const args = process.argv.slice(2);
if (!args.length) {
  console.error('用法：npm run guard:regression -- tests/<file>.test.mjs');
  process.exit(2);
}
const tests = args.map((a) => resolve(SRC, a));
for (const t of tests) {
  if (!existsSync(t)) {
    console.error('[guard] 找不到测试文件：' + t);
    process.exit(2);
  }
}
const run = (cmd, cwd, capture = false) => spawnSync(cmd, {
  cwd, shell: true, encoding: 'utf8', env: cleanEnv(),
  stdio: capture ? 'pipe' : 'inherit',
});
const tmp = mkdtempSync(join(tmpdir(), 'plite-old-'));
const cleanup = () => {
  run('git worktree remove --force "' + tmp + '"', SRC, true);
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
};
const add = run('git worktree add --detach "' + tmp + '" HEAD', SRC, true);
if (add.status !== 0) {
  cleanup();
  console.error('[guard] git worktree add 失败：' + ((add.stderr || '') + (add.stdout || '')));
  process.exit(2);
}
try {
  let failed = false;
  for (const t of tests) {
    const rel = relative(SRC, t).replace(/\\/g, '/');
    cpSync(t, join(tmp, rel));
    const r = run('node --experimental-strip-types --test --test-force-exit "' + rel + '"', tmp, true);
    if (r.status === 0) {
      console.error('[guard] ✗ ' + rel + ' 在旧代码(HEAD)上通过 → 空转测试，拒绝提交');
      failed = true;
    } else {
      console.log('[guard] ✓ ' + rel + ' 在旧代码(HEAD)上失败(exit ' + r.status + ') → 有效测试');
    }
  }
  if (failed) {
    console.error('[guard] 反向验证未通过：新测试未能约束旧代码');
    process.exitCode = 1;
  } else {
    console.log('[guard] 全部测试在旧代码上失败，反向验证通过');
  }
} finally {
  cleanup();
}
```

### P4-b 用法与限制

- 只适用于"源码级断言"风格的测试（读 `../scripts/xxx.mjs` 文本），本项目 `tests/*-env.test.mjs`、`ui-state`、`android-shell` 均符合。
- 需要 `node_modules` 的测试不要用它（临时 worktree 无依赖）：这类测试用 `--dry` 之外的方式单独验。
- worktree 在 `finally` 中清理；若中途强杀进程，手动 `git worktree prune` 即可。

---

## P5：`scripts/release.mjs` 加 env / 产物新鲜度终检

### P5-a 第 24 行 import 补 `statSync`

原：
```js
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
```
改为：
```js
import { existsSync, readFileSync, writeFileSync, unlinkSync, statSync } from 'node:fs';
```

### P5-b 在第 191 行 `const pm2Raw = ...` 之后、9825 防呆注释之前插入

```js
// ---------- 3.5 env 实际值 + 产物新鲜度终检（2026-12-06 新增）----------
// 背景：PLITE_SESSION_TTL_MS "提交了却没生效"发生两次（ecosystem 漏配 + deploy 用裸 restart）。
// 一致性终检只比 commit，看不到 env；这里直接读线上进程实际值与产物时间戳。
log('步骤 3.5/4：env 实际值 + 产物新鲜度终检');
let pm2List = [];
try {
  pm2List = JSON.parse(pm2Raw);
} catch {
  die('pm2 jlist 不是 JSON，无法做 env 终检：' + String(pm2Raw).slice(0, 200));
}
const live = pm2List.find((a) => a?.name === APP_9826);
if (!live) die('pm2 中找不到 ' + APP_9826 + '，env 终检无法进行');
const env = live.pm2_env?.env ?? {};
const EXPECTED_TTL = String(30 * 24 * 60 * 60 * 1000);
const ttl = env.PLITE_SESSION_TTL_MS;
log((ttl === EXPECTED_TTL ? '✓ ' : '✗ ')
  + 'PLITE_SESSION_TTL_MS = ' + ttl + (ttl === EXPECTED_TTL ? '' : '  期望 ' + EXPECTED_TTL));
if (ttl !== EXPECTED_TTL) failed = true;
const uptime = live.pm2_env?.pm_uptime ?? 0;
const stampTime = existsSync(STAMP_FILE)
  ? JSON.parse(readFileSync(STAMP_FILE, 'utf8')).time : '';
if (uptime && stampTime && uptime < Date.parse(stampTime) - 2000) {
  log('✗ 9826 进程启动时间(' + new Date(uptime).toISOString()
    + ')早于版本戳(' + stampTime + ')：进程没真正重启');
  failed = true;
} else {
  log('✓ 9826 进程启动时间不早于版本戳');
}
const pluginJs = join(DEST, 'public/plugins/phone-agent/plugin.js');
if (existsSync(pluginJs)) {
  const mtime = statSync(pluginJs).mtimeMs;
  if (mtime > uptime + 2000) {
    log('✗ 产物 plugin.js 比进程新：WebView 仍在跑旧 JS（需重启）');
    failed = true;
  } else {
    log('✓ 产物不新于进程启动时间');
  }
}
if (failed) die('env / 产物终检失败：见上面 ✗ 行。修好后重跑 npm run release（已完成的步骤会跳过）。');
```

---

## P6：新增 `tests/harness-guards.test.mjs`（完整内容）

把上面 P3/P4/P5 全部锁住，且**在旧代码上必然失败**（旧仓库没有这几个脚本/字段），满足反向验证：

```js
/**
 * harness-guards.test.mjs — 锁住三道 harness 门禁本身，防止日后被悄悄删掉。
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
  assert.match(src, /git worktree add --detach/);
  assert.match(src, /process\.exitCode = 1/);
  assert.match(src, /worktree remove --force/);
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
```

---

## 7. 实施与验收命令

```bash
# 1) 应用 P1-P6（文件写入走 files_write，不用 bash heredoc——AGENTS.md 已有纪律）

# 2) 定向测试（先跑新增守卫）
npm run test:file -- tests/harness-guards.test.mjs

# 3) 反向验证（必须在补丁前的 HEAD 上失败；可用临时 worktree）
npm run guard:regression -- tests/harness-guards.test.mjs
# 预期：✓ 在旧代码(HEAD)上失败 → 有效测试

# 4) 门禁手工冒烟
npm run guard:conclusion -- --claim "确定就是反代 bug" --timeline "短"
# 预期 exit 1，输出「证据不足」
npm run guard:conclusion -- --claim "初步判断可能是会话问题"
# 预期 exit 0

# 5) 回归已修过的问题
npm run test:file -- tests/deploy-9826-env.test.mjs
npm run test:file -- tests/phone-agent-ui-state.test.mjs

# 6) 发版干跑
npm run release -- --dry

# 7) 全量收尾
npm run typecheck && npm run test:fast
```

**验收标准**：第 2/3/4/5 步全绿；第 6 步 dry 输出 env 终检行且无 ✗；第 7 步与既有基线一致（`test:fast` 原有 7 项欠账不变）。

---

## 8. 风险与回退

| 风险 | 回退方式 |
|---|---|
| P3 门禁误伤"确定"口语表达 | 只拦强结论词，弱结论直接放行；极端情况删 `STRONG` 正则中的词 |
| P4 worktree 清理失败占空间 | `git worktree prune` + 删 `plite-old-*` 临时目录 |
| P5 env 终检误报挡住发版 | 先 `npm run release -- --dry` 看具体 ✗ 行；确认是误报再临时跳过该段（不建议长期跳过） |
| 文档规则被后续 AI 忽略 | `tests/harness-guards.test.mjs` 断言关键词存在，`npm run test:fast` 未纳入时可单独跑 |

**关键设计取舍**：所有门禁都是"输出前提醒 + 可验证脚本"，不追求不可绕过的硬拦截——因为工具层无法真正禁止自然语言输出。真正起作用的是"脚本退出码 + 测试断言 + 发版终检"三处可观测的卡点。
