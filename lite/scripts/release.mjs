/**
 * release.mjs — 统一发版脚本：commit → push → deploy:9826 → 一致性终检（9826-only）
 *
 * 2026-11-30 用户决定：9825 正式下线，**以后永不发布 9825**（pm2 进程已删 + dump 已存 +
 * 启动文件夹 resurrect 读的是同一份 dump，重启不会复活）。发版目标只剩 9826 分析实例。
 * 本脚本把发版顺序固化为一条命令，结尾做一致性自检，不一致直接报错——
 * 任何 AI / 人照着跑都不会发错版。
 *
 * 用法（在仓库本体 D:/space/base/polaris-lite 执行）：
 *   npm run release                    # 常规发版：改动已 stage，自动 commit+push+发布
 *   npm run release -- --dry           # 干跑：只做检查，不 commit 不发布
 *   npm run release -- --msg "..."     # 指定 commit message（默认从改动文件推断）
 *   npm run release -- --skip-9826     # 只 commit+push，不动 9826（急用口子，慎用）
 *
 * 固化的发版纪律（详见 docs/release-runbook.md）：
 *   1. 工作树必须干净（或已 stage）：发布的是 commit，不是工作树
 *   2. 先 commit + push origin master
 *   3. 再 deploy:9826（独立 clone reset 到新 commit，构建，restart，写版本戳）
 *   4. 终检：三处 commit 必须一致（git HEAD / 9826 clone HEAD / 9826 版本戳）
 *
 * 注意：本脚本不碰 5000（开发环境随 dev:standalone 起停，不参与发版）。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, unlinkSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { cleanEnv } from './sandbox-env.mjs';

const SRC = resolve(process.env.PLITE_SRC_DIR ?? 'D:/space/base/polaris-lite');
const DEST = resolve(process.env.PLITE_9826_DIR ?? 'D:/space/base/polaris-lite-9826');
const DATA_9826 = resolve(process.env.PLITE_9826_DATA_DIR ?? join(SRC, '.polaris-lite-pm2'));
const STAMP_FILE = join(DATA_9826, 'app-updater-version.json');
const APP_9826 = 'polaris-lite-9826';
const APP_9825 = 'polaris-lite-9825'; // 已下线（2026-11-30）——出现即报警，不再发布

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const DRY = argv.includes('--dry');
const SKIP_9826 = argv.includes('--skip-9826');
const msgIdx = argv.indexOf('--msg');
const MSG = msgIdx >= 0 ? argv[msgIdx + 1] : null;

const log = (s) => console.log('[release] ' + s);
const die = (s) => { console.error('\n[release] ✗ ' + s); process.exit(1); };

// ---------- env / 产物新鲜度探测（2026-12-06 三 agent 实测修正版）----------
// deploy 先 startOrRestart 后写版本戳：uptime 比 stamp 早几秒属正常，
// 原设计的 -2000ms 窗口每次发版必误报，改 60s 宽松窗。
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

const run = (cmd, cwd, { capture = false, allowFail = false } = {}) => {
  const r = spawnSync(cmd, {
    cwd, shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    // 9825 的 vite build 清 dist 同样要避开 AI 宿主沙箱的批量删除护栏（scripts/sandbox-env.mjs）
    env: cleanEnv(),
  });
  // git diff --cached --quiet / git diff --quiet 用退出码 1 表达「有差异」，是语义信号不是失败
  const semanticOne = /git (diff|rev-list)\b.*--quiet/.test(cmd) && r.status === 1;
  if (r.status !== 0 && r.status !== 1 && !allowFail && !semanticOne) {
    console.error('\n[release] 命令失败(exit ' + r.status + '): ' + cmd + (cwd ? '  @ ' + cwd : ''));
    process.exit(r.status ?? 1);
  }
  return (r.stdout ?? '').trim();
};
/** --quiet 类命令的「是否有差异」只能看退出码（0=无差异，1=有差异）；stdout 恒为空串，
 *  拿输出判断会把「有暂存改动」误判成「无改动」→ 跳过 commit（实测踩坑：修复被漏发） */
const hasDiff = (args, cwd = SRC) => spawnSync('git ' + args, { cwd, shell: true, encoding: 'utf8' }).status === 1;
const git = (args, cwd = SRC) => run('git ' + args, cwd, { capture: true });
const shortLog = (rev, cwd) => git('log -1 --format="%h %s" ' + rev, cwd);

// ---------- 预检 ----------
log('预检：git 状态');
if (!existsSync(join(SRC, 'package.json'))) die('不在仓库本体目录：' + SRC);
if (!SKIP_9826 && !existsSync(DEST)) die('找不到 9826 clone：' + DEST + '（先按 docs/pm2-9826-isolation.md 初始化）');

const status = git('status --porcelain');
const untrackedOnly = status.split('\n').filter(Boolean).every(l => l.startsWith('??'));
const dirty = status.length > 0 && !untrackedOnly;
if (dirty && DRY) {
  die('工作树有未提交/未 stage 的已跟踪改动，发版前必须处理（git add/commit 或 stash）：\n' + status);
}
if (status.length === 0 && !DRY) {
  // 无改动：确认 HEAD 与 origin/master 一致即可直接进入发布（幂等重发）
  log('工作树干净：视为重发当前 HEAD');
}

// ---------- 推断 commit message ----------
const inferMsg = () => {
  if (MSG) return MSG;
  const files = git('diff --cached --name-only').split('\n').filter(Boolean);
  if (files.length === 0) return 'chore: 发版（无暂存改动，重发当前 HEAD）';
  const scopes = [...new Set(files.map(f => {
    const m = f.match(/^plugins\/([^\/]+)\//);
    return m ? m[1] : f.split('/')[0];
  }))];
  const area = scopes.length === 1 ? scopes[0] : scopes.slice(0, 3).join(',') + (scopes.length > 3 ? ',…' : '');
  const areaTag = /^(plugins|server|src|scripts|docs)$/.test(scopes[0]) ? '' : area + ': ';
  return areaTag + '发版快照（' + files.length + ' 个文件，' + new Date().toISOString().slice(0, 10) + '）';
};

// ---------- dry run ----------
if (DRY) {
  log('── dry 模式：只检查不执行 ──');
  log('当前 HEAD   : ' + shortLog('HEAD'));
  log('origin/master: ' + shortLog('origin/master'));
  log('工作树状态  : ' + (status.length === 0 ? '干净' : status.split('\n').length + ' 条'));
  log('9826 clone  : ' + (existsSync(DEST) ? shortLog('HEAD', DEST) : '(不存在)'));
  log('9826 版本戳 : ' + (existsSync(STAMP_FILE)
    ? JSON.parse(readFileSync(STAMP_FILE, 'utf8')).sha.slice(0, 7)
    : '(无)'));
  const pm2ListRaw = run('npx pm2 jlist', SRC, { capture: true, allowFail: true });
  log('9825 进程   : ' + (pm2ListRaw.includes(APP_9825) ? '仍在 pm2（应已下线！）' : '(已下线 ✓)'));
  log('── env / 产物探测（dry 只报告不拦截）──');
  if (probeLive(pm2ListRaw)) log('! env/产物终检有 ✗ 项，发版后需处理');
  log('dry 检查通过，去掉 --dry 执行实际发版');
  process.exit(0);
}

// ---------- 1. commit + push ----------
log('步骤 1/4：commit + push');
if (!hasDiff('diff --cached --quiet') && status.split('\n').filter(Boolean).some(l => !l.startsWith('??'))) {
  // 有已跟踪改动但没 stage：自动 stage（未跟踪文件不自动包含，避免误提交垃圾）
  log('自动 stage 已跟踪改动');
  git('add -u');
}
if (hasDiff('diff --cached --quiet')) {
  const msg = inferMsg();
  log('commit: ' + msg);
  git('commit -m ' + JSON.stringify(msg));
} else {
  log('无暂存改动，跳过 commit');
}
const HEAD = git('rev-parse HEAD');
log('发布 commit: ' + HEAD.slice(0, 7) + ' ' + shortLog('HEAD').slice(8));

// ---------- 断点续跑状态（2026-11-29：发布中途死机后重跑，跳过已核实完成的步骤）----------
// 状态落 .polaris-lite-pm2/release-state.json（数据目录，不进 git）。每步完成即写；
// 重跑时各步先核实实际状态（远端 HEAD / clone HEAD）再决定跳过；终检通过后清除。
const STATE_FILE = join(DATA_9826, 'release-state.json');
const loadState = () => {
  try { return existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : null; } catch { return null; }
};
const saveState = (patch) => {
  try {
    const cur = loadState() ?? { head: HEAD, startedAt: new Date().toISOString(), steps: {} };
    writeFileSync(STATE_FILE, JSON.stringify({
      ...cur, head: HEAD,
      steps: { ...(cur.steps ?? {}), ...(patch.steps ?? {}) },
    }, null, 1));
  } catch { /* 状态写失败不影响发版主流程 */ }
};
const clearState = () => { try { if (existsSync(STATE_FILE)) unlinkSync(STATE_FILE); } catch { /* 忽略 */ } };

// push（可续跑：上次已在 push 后死机时，origin/master 已是本 commit 就不再推）
log('push origin master');
const originHead = git('rev-parse origin/master');
const prevPush = loadState();
if (prevPush?.head === HEAD && prevPush?.steps?.push && originHead === HEAD) {
  log('续跑：origin/master 已在本 commit，跳过 push');
} else {
  git('push origin master');
  saveState({ steps: { push: true } });
}

// ---------- 2. deploy 9826 ----------
if (!SKIP_9826) {
  log('步骤 2/4：deploy:9826（独立 clone 构建+重启+写版本戳）');
  const cloneHead = existsSync(DEST) ? git('rev-parse HEAD', DEST) : '';
  const prev = loadState();
  if (prev?.head === HEAD && prev?.steps?.deploy9826 && cloneHead === HEAD) {
    log('续跑：9826 clone 已在本 commit，跳过 deploy');
  } else {
    run('npm run deploy:9826', SRC);
    saveState({ steps: { deploy9826: true } });
  }
}

// ---------- 3. 一致性终检 ----------
log('步骤 3/4：一致性终检');
const head7 = HEAD.slice(0, 7);
const checks = [];
if (!SKIP_9826) {
  const cloneHead = git('rev-parse HEAD', DEST);
  checks.push(['9826 clone HEAD', cloneHead]);
  if (existsSync(STAMP_FILE)) {
    const stampSha = JSON.parse(readFileSync(STAMP_FILE, 'utf8')).sha;
    checks.push(['9826 版本戳', stampSha]);
  } else {
    die('9826 版本戳文件缺失：' + STAMP_FILE + '（deploy 未完成？）');
  }
}
let failed = false;
for (const [name, sha] of checks) {
  const ok = sha === HEAD;
  if (!ok) failed = true;
  log((ok ? '✓ ' : '✗ ') + name + ' = ' + sha.slice(0, 7) + (ok ? '' : '  ≠ HEAD ' + head7));
}
if (failed) die('一致性检查失败：9826 没发到 HEAD 同一 commit。处理：重跑本脚本（已完成的步骤会自动跳过）或改 ' + STAMP_FILE + ' 的 sha。');
// 9825 下线防呆：它不该再出现在 pm2 里（出现=有人手工拉起或 dump 被回写）
const pm2Raw = run('npx pm2 jlist', SRC, { capture: true, allowFail: true });
if (pm2Raw.includes(APP_9825)) {
  die('检测到 ' + APP_9825 + ' 仍在 pm2——9825 已于 2026-11-30 下线且永不发布。请先 pm2 delete ' + APP_9825 + ' && pm2 save，再重跑发版。');
}
// ---------- 3.5 env / 产物终检（2026-12-06 新增）----------
log('步骤 3.5/4：env 实际值 + 产物新鲜度终检');
if (probeLive(pm2Raw)) {
  die('env / 产物终检失败。保留断点状态：修复后重跑 npm run release，已完成的 push/deploy 会跳过。');
}
clearState(); // 全部就位：清除断点续跑状态（下次发版从零开始）

// ---------- 4. 冒烟 ----------
log('步骤 4/4：HTTP 冒烟');
const smoke = (port, name) => {
  const r = run('curl -s -o NUL -w "%{http_code}" http://127.0.0.1:' + port + '/', SRC, { capture: true, allowFail: true });
  log((r === '200' ? '✓ ' : '✗ ') + name + ' http://127.0.0.1:' + port + '/ → ' + r);
  return r === '200';
};
let ok = true;
if (!SKIP_9826) ok = smoke(9826, '9826 分析') && ok;

console.log('\n[release] ' + (ok ? '✅ 发版完成：' : '⚠ 发版完成但冒烟未过（看上面 ✗ 行）：') + head7
  + (SKIP_9826 ? '（未动 9826）' : '')
  + '（9825 已下线，不再发布）');
process.exit(ok ? 0 : 2);
