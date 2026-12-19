# harness 补丁可行性 —— 三 agent 隔离验证报告

日期：2026-12-06
方式：三个独立 agent 并行实测（隔离环境 / 只读线上 / 临时目录），未修改任何项目代码
验证对象：`docs/harness-concrete-patches.md` 的 P1–P6

---

## 一、结论速览

| 补丁 | 原样落地？ | 实测结论 |
|---|---|---|
| P1 / P2（文档规则） | ✅ 可以 | 文本补丁，无运行时风险 |
| P3（强结论门禁） | ⚠️ 需小修 | 4 个场景 exit code 全对；但正则误伤口语、证据阈值无语义校验 |
| P4（worktree 反向验证） | ❌ 不可 | 基线选错误杀有效测试；环境错误被当成"有效测试"直接放行 |
| P5（发版 env 终检） | ❌ 不可 | 时间比较必然误报；插入锚点不存在；dry 跑不到该段 |
| P6（守卫测试） | ✅ 可以（需随 P3/P4/P5 更新断言） | 14 个正则对补丁文本全匹配、对当前代码全不匹配 → 反向验证成立 |

**一句话**：机制方向都对，但 P4/P5 必须换成下面给出的修正版，否则会"该拦的没拦、不该拦的天天挡发版"。

---

## 二、实测证据摘要

### P3（gate-verify agent）
- 节点：node v22.23.4，临时目录隔离运行。
- 四场景实测：缺三问 exit=1；三问齐备 exit=0；弱结论 exit=0；缺 `--claim` exit=2。**全部符合预期**。
- P6 前 4 条行为测试：当前工作区（无门禁脚本）4 败；把 `gate` 指向临时 P3 脚本后 4 过 → **反向验证成立**。
- 发现 3 个真问题：
  1. `STRONG` 正则含裸"确定/一定/肯定" → 实测"确定一下会议时间""我确定了时间线""一定按时发版"均被误拦（exit 1）。
  2. 阈值 8 字符无语义校验："反代23点引入的"(8) 过、"反代23点引入"(7) 拒，但 `aaaaaaaa` 也过。
  3. P5 的 dry 早退问题（见下）。

### P4（worktree-verify agent）
- 环境：git 2.55.0.windows.3、node v22.23.4；worktree / 路径 / cleanEnv / strip-types 全部实测正常，清理彻底（worktree list 无残留、status 干净）。
- **致命问题 1（基线选错）**：`tests/deploy-9826-env.test.mjs` 在 HEAD worktree 上 4/4 通过 → P4 判为"空转测试"exit 1。但修复提交 `223969f` 已在 HEAD，HEAD 已不是旧代码。真正旧提交 `183d5ac`（`223969f^`）上该测试 1 过 3 败，测试本身有效。**误杀有效测试**。
- **致命问题 2（环境错误当成功）**：构造 `import 'express'`（worktree 无 node_modules）和相对 import 缺失两个测试，均 `ERR_MODULE_NOT_FOUND` exit 1；P4 却输出"✓ 有效测试 → 反向验证通过"整体 exit 0。**门禁完全失效**。
- 空转检测本身有效：断言 `/const SRC/` 的测试在 HEAD 上通过 → 被正确拒绝。

### P5（deploy-verify agent）
- `npx pm2 jlist` 实测只有 2 个进程：`polaris-lite-9826`、`plite-deploy-9826`，无 9825。
- **好消息**：9826 的 `PLITE_SESSION_TTL_MS = "2592000000"`（string，30 天），**已经生效**，不再是 12h。此前"提交了却没生效"的问题现已解决。
- `pm_uptime = 1796530166510`（13 位毫秒数，= 2026-12-06T04:09:26.510Z）；版本戳 `time = "2026-12-06T04:09:31.523Z"`；`plugin.js mtimeMs = 1796530123816`。单位一致，可直接比较。
- **致命问题 1（必然误报）**：`deploy-9826.mjs:89` 先 `startOrRestart`、`:146` 后写戳 → uptime 比 stamp.time 早约 5 秒。P5 的 `uptime < Date.parse(stampTime) - 2000` **每次发版都会触发** `die`。
- **致命问题 2（锚点错误）**：9825 防呆注释在 `release.mjs:190`，而 `const pm2Raw` 在 `:191`。文档写的"191 之后、注释之前"这个位置不存在。
- **致命问题 3（dry 早退）**：`release.mjs:96-108` 的 dry 分支已 `process.exit(0)`，跑不到 3.5 段；文档验收标准"dry 输出 3.5 行"自相矛盾。
- 其他：`SKIP_9826` 未排除、JSON.parse 无容错、`die` 在 `clearState()` 前导致断点状态残留、P6 只验文本不验逻辑。

### 意外发现（需用户知悉，非本次验证所为）
验证期间 `package.json` 与 `android/app/build.gradle` 被**外部进程**改为 0.4.0 / versionCode 16（`AndroidManifest.xml`、`PolarisNative.java` 也处于已修改状态）。这是另一个会话或手动操作的结果，三个 agent 均未触碰项目文件，**我未做任何回退**。请确认这是否是预期的 0.4.0 发版准备。

---

## 三、修正后的补丁（可直接替换原文档对应段落）

### P3 修正：替换 `STRONG` 与阈值判定

把 `scripts/conclusion-gate.mjs` 中的常量和判定改为：

```js
const STRONG = /元凶|根因就是|就是它|百分百|必然(?:是|就是)|(?:确定|一定|肯定).{0,12}(?:是|就是|导致|因为)/;
const meaningful = (v) => v.length >= 6 && new Set(v.replace(/\s/g, '')).size >= 3;
```
把原来 `.filter(([, v]) => v.length < 8)` 改为 `.filter(([, v]) => !meaningful(v))`。

实测效果："确定就是反代吞 POST" 触发门禁；"确定一下会议时间""我确定了时间线""一定按时发版"正常放行；`aaaaaaaa` 被拒。

### P4 修正：整段替换为下列代码（文件名不变）

```js
/**
 * regression-guard.mjs — 回归测试反向验证（harness P0-3）
 * 用法：
 *   修复未提交：npm run guard:regression -- tests/xxx.test.mjs
 *   修复已提交：PLITE_BASE_REF=<修复前提交> npm run guard:regression -- tests/xxx.test.mjs
 * 在 BASE_REF（默认 HEAD）的临时 worktree 上跑新测试：必须出现真实断言失败；
 * 空转通过 → exit 1；环境错误（缺依赖/语法错）→ exit 2，不计为有效。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, cpSync, rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from './sandbox-env.mjs';

const SRC = resolve(process.env.PLITE_SRC_DIR ?? dirname(dirname(fileURLToPath(import.meta.url))));
const BASE_REF = process.env.PLITE_BASE_REF ?? 'HEAD';
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 6)) {
  console.error('[guard] 需 Node >= 22.6（--experimental-strip-types），当前 ' + process.version);
  process.exit(2);
}
const args = process.argv.slice(2);
if (!args.length) {
  console.error('用法：npm run guard:regression -- tests/<file>.test.mjs');
  process.exit(2);
}
const tests = args.map((a) => resolve(SRC, a));
for (const t of tests) {
  if (!existsSync(t)) { console.error('[guard] 找不到测试文件：' + t); process.exit(2); }
  const rel = relative(SRC, t).split(sep).join('/');
  if (rel.startsWith('../') || isAbsolute(rel)) {
    console.error('[guard] 测试文件必须位于 SRC 内：' + t);
    process.exit(2);
  }
}
const run = (cmd, argv, cwd, capture = false) => spawnSync(cmd, argv, {
  cwd, encoding: 'utf8', env: cleanEnv(),
  stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
});
const tmp = mkdtempSync(join(tmpdir(), 'plite-old-'));
const cleanup = () => {
  const rm = run('git', ['worktree', 'remove', '--force', tmp], SRC, true);
  if (rm.status !== 0) console.error('[guard] worktree 清理失败，请手动 git worktree prune：' + (rm.stderr || ''));
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
};
const add = run('git', ['worktree', 'add', '--detach', tmp, BASE_REF], SRC, true);
if (add.status !== 0) {
  cleanup();
  console.error('[guard] git worktree add 失败：' + ((add.stderr || '') + (add.stdout || '')));
  process.exit(2);
}
try {
  const nm = join(SRC, 'node_modules');
  if (existsSync(nm)) symlinkSync(nm, join(tmp, 'node_modules'), 'junction');
  let failed = false;
  for (const t of tests) {
    const rel = relative(SRC, t).split(sep).join('/');
    const dest = join(tmp, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(t, dest);
    const r = run(process.execPath,
      ['--experimental-strip-types', '--test', '--test-force-exit', rel], tmp, true);
    const text = (r.stderr || '') + '\n' + (r.stdout || '');
    const infra = /ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)|SyntaxError|ERR_REQUIRE_ESM/;
    const realFailure = /^not ok /m.test(r.stdout || '');
    if (r.status === 0) {
      console.error('[guard] ✗ ' + rel + ' 在 ' + BASE_REF + ' 上通过 → 空转测试，拒绝提交');
      failed = true;
    } else if (infra.test(text) || !realFailure) {
      console.error('[guard] ! ' + rel + ' 未真正运行（环境/语法错误），不计为有效：\n' + text.slice(0, 800));
      failed = true;
    } else {
      console.log('[guard] ✓ ' + rel + ' 在 ' + BASE_REF + ' 上失败(exit ' + r.status + ') → 有效测试');
    }
  }
  if (failed) {
    console.error('[guard] 反向验证未通过');
    process.exitCode = 1;
  } else {
    console.log('[guard] 全部测试在 ' + BASE_REF + ' 上真实失败，反向验证通过');
  }
} finally {
  cleanup();
}
```

### P5 修正：抽探测函数 + 修锚点 + 修 dry

**第 24 行 import** 改为：
```js
import { existsSync, readFileSync, writeFileSync, unlinkSync, statSync } from 'node:fs';
```

**在 `const log = ...` / `const die = ...` 之后**（约 42 行，早于 dry 分支）插入探测函数：

```js
const PROBE_TTL = String(30 * 24 * 60 * 60 * 1000);
function probeLive(raw) {
  let list = [];
  try { list = JSON.parse(raw); } catch { die('pm2 jlist 不是 JSON：' + String(raw).slice(0, 200)); }
  const live = list.find((a) => a?.name === APP_9826);
  if (!live) die('pm2 中找不到 ' + APP_9826 + '，env 终检无法进行');
  let bad = false;
  const ttl = String(live.pm2_env?.env?.PLITE_SESSION_TTL_MS ?? '');
  const okTtl = ttl === PROBE_TTL;
  if (!okTtl) bad = true;
  log((okTtl ? '✓ ' : '✗ ') + 'PLITE_SESSION_TTL_MS = ' + ttl + (okTtl ? '' : '  期望 ' + PROBE_TTL));
  const uptime = Number(live.pm2_env?.pm_uptime ?? 0);
  let stampMs = 0;
  try { stampMs = Date.parse(JSON.parse(readFileSync(STAMP_FILE, 'utf8')).time ?? ''); } catch { /* 缺失跳过 */ }
  // deploy 是先 startOrRestart 后写戳：uptime 比 stamp 早几秒属正常；
  // 只有早 60s 以上才说明进程没重启。原版 -2000ms 必然误报。
  const okFresh = !stampMs || !uptime || uptime > stampMs - 60_000;
  if (!okFresh) bad = true;
  log((okFresh ? '✓ ' : '✗ ') + '9826 进程启动时间未早于版本戳 60s 以上'
    + (stampMs && uptime ? '（差 ' + Math.round((stampMs - uptime) / 1000) + 's）' : '（数据缺失，跳过）'));
  const pluginJs = join(DEST, 'public/plugins/phone-agent/plugin.js');
  if (existsSync(pluginJs)) {
    const mt = statSync(pluginJs).mtimeMs;
    const okJs = !uptime || mt <= uptime + 5000;
    if (!okJs) bad = true;
    log((okJs ? '✓ ' : '✗ ') + '产物 plugin.js 不新于进程启动时间');
  } else {
    log('! plugin.js 不存在，跳过产物新鲜度检查');
  }
  return bad;
}
```

**dry 分支**在 `log('9825 进程 ...')` 之后、`process.exit(0)` 之前插入：
```js
  const dryRaw = run('npx pm2 jlist', SRC, { capture: true, allowFail: true });
  if (probeLive(dryRaw)) log('! env/产物终检有 ✗ 项（dry 只报告不拦截）');
```
同时把验证标准改为"dry 输出 ✓/✗ 行"，不再要求"dry 输出步骤 3.5 标题"（dry 仍早退，这是有意的）。

**正式流程**在 `const pm2Raw = ...`（191 行）之后插入：
```js
// ---------- 3.5 env / 产物终检 ----------
log('步骤 3.5/4：env 实际值 + 产物新鲜度终检');
if (probeLive(pm2Raw)) {
  die('env / 产物终检失败。保留断点状态：修复后重跑 npm run release，已完成的 push/deploy 会跳过。');
}
```
9825 防呆检查保持在原位（在 pm2Raw 之后、3.5 之前或之后均可，不依赖插入锚点）。

### P6 补充断言（追加到 `tests/harness-guards.test.mjs`）

```js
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
```

---

## 四、修正后的验收命令

```bash
# 1) 定向跑守卫（当前工作区应全败 → 反向验证成立）
npm run test:file -- tests/harness-guards.test.mjs

# 2) 门禁行为
npm run guard:conclusion -- --claim "确定一下会议时间"     # 期望 exit 0
npm run guard:conclusion -- --claim "确定就是反代 bug"     # 期望 exit 1

# 3) 反向验证：修复未提交用默认 HEAD；修复已提交要显式传修复前提交
PLITE_BASE_REF=183d5ac npm run guard:regression -- tests/deploy-9826-env.test.mjs
# 期望 ✓ 1 过 3 败 → 有效测试

# 4) 发版干跑（现在能看到 env 探测行）
npm run release -- --dry

# 5) 既有回归
npm run test:file -- tests/deploy-9826-env.test.mjs
npm run test:file -- tests/phone-agent-ui-state.test.mjs
```

---

## 五、给决策的一句话

**可以落地，但必须用本报告第三节的修正版替换原文档的 P3/P4/P5/P6**。原版 P4 会放过假测试、P5 会每次发版都误报；这两个不是风格问题，是实测出来的逻辑错误。P1/P2 文档规则和安全补丁可直接用。
