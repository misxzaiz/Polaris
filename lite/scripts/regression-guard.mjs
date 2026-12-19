/**
 * regression-guard.mjs — 回归测试反向验证（harness P0-3）
 * 用法：
 *   修复未提交：npm run guard:regression -- tests/xxx.test.mjs
 *   修复已提交：PLITE_BASE_REF=<修复前提交> npm run guard:regression -- tests/xxx.test.mjs
 * 在 BASE_REF（默认 HEAD）的临时 worktree 上跑新测试：必须出现真实断言失败；
 * 空转通过 → exit 1；环境错误（缺依赖/语法错）→ exit 2，不计为有效。
 *
 * 2026-12-06 三 agent 实测修正：
 *   - 原版拿 HEAD 当旧代码，修复已提交时误杀有效测试 → BASE_REF 可配；
 *   - 原版把 ERR_MODULE_NOT_FOUND 当「有效测试失败」放行 → 区分真实断言失败与环境错误；
 *   - SRC 不硬编码、node_modules junction、spawnSync 用参数数组避免 shell 注入。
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
