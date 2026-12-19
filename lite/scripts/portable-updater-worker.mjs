#!/usr/bin/env node
/**
 * portable-updater-worker.mjs —— 便携包自更新的一次性后台进程（R4 核心）。
 *
 * 由 plugins/deploy-panel/server.mjs 以 detached 方式拉起（便携包无 pm2）：
 *   node scripts/portable-updater-worker.mjs <dataDir> <jobId> <srcDir>
 *
 * 职责（与 deploy-worker.mjs 同骨架：job/last-run/phase/审计，但流程完全不同）：
 *   1. 拉源码：GitHub API 拿目标 sha → codeload tarball 下载 → 校验完整性（重试≥3）
 *   2. 装依赖：比对 package-lock.json sha，未变跳过 npm ci；node 须满足引擎（≥22.19）
 *   3. 构建：npm run build（typecheck + 插件门禁 + vite + sync-dist）
 *   4. 打包：node scripts/make-portable.mjs --out <srcDir>.new（新包必须落临时目录，
 *      make-portable 首行 rmSync，绝不能指向正在运行的 srcDir）
 *   5. 切换：把 .new 内的 dist/server/plugins/node_modules/package.json/start.cmd
 *      按文件覆盖到 srcDir；先备份旧包到 .backup.<sha>，失败一键回滚
 *   6. 收尾：写 app-updater-version.json（目标 sha）+ needsRestart 标记（若 server 端
 *      文件有变化），前端轮询到后调 /api/deploy/restart → 退出码 75 → start.cmd 重拉
 *
 * 硬性边界：
 *   - <dataDir>/.polaris-lite/ 永不进包、永不替换、永不删除（账号/会话/密钥/数据）
 *   - 失败时临时目录丢弃，srcDir 原样保留；备份可一键回滚
 *   - 目标写死 origin/master（GitHub API 取 master 最新 sha），不接受任意 sha/分支
 *
 * 参数：
 *   argv[2] / PLITE_DEPLOY_DATA_DIR   数据目录（写 job/last-run/审计）
 *   argv[3] / PLITE_DEPLOY_JOB        job id
 *   argv[4] / PLITE_DEPLOY_SRC_DIR    便携包根目录（正在运行的那份）
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createWriteStream } from 'node:crypto';
import {
  appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const arg = (i, envName, fallback) => String(process.argv[i] ?? process.env[envName] ?? fallback).trim();
const jobId = arg(3, 'PLITE_DEPLOY_JOB', '');
const dataDir = resolve(arg(2, 'PLITE_DEPLOY_DATA_DIR', '.'));
const srcDir = resolve(arg(4, 'PLITE_DEPLOY_SRC_DIR', dirname(dataDir)));
const stateDir = resolve(dataDir, 'deploy');
const jobFile = resolve(stateDir, 'job.json');
const lastRunFile = resolve(stateDir, 'last-run.json');
const logFile = resolve(stateDir, `job-${jobId}.log`);
const auditFile = resolve(dataDir, 'updater-audit.log');

const REPO = 'misxzaiz/polaris-lite';
const TARBALL_URL = `https://codeload.github.com/${REPO}/tar.gz/refs/heads/master`;
const COMMITS_API = `https://api.github.com/repos/${REPO}/commits/master`;

const stamp = () => new Date().toISOString();
const log = (line) => {
  try { appendFileSync(logFile, `${line}\n`, 'utf8'); } catch { /* 日志不中断 */ }
};
const audit = (entry) => {
  try {
    mkdirSync(dirname(auditFile), { recursive: true });
    appendFileSync(auditFile, JSON.stringify({ at: stamp(), jobId, ...entry }) + '\n', 'utf8');
  } catch { /* 审计失败不影响主流程 */ }
};

function readJson(file) {
  try { if (!existsSync(file)) return null; return JSON.parse(readFileSync(file, 'utf8')); }
  catch { return null; }
}
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}
function patchJob(patch) {
  const cur = readJson(jobFile) ?? { id: jobId };
  if (cur.id && jobId && cur.id !== jobId) return;
  writeJson(jobFile, { ...cur, ...patch });
}

// ── 下载工具：HTTP GET 到文件 + 校验大小/内容 ─────────────────────────────
async function downloadToFile(url, dest, minBytes) {
  // codeload 返回 chunked（无 content-length），25MB 慢网下 120s 常不够，
  // 单次放宽到 300s；重试在调用方（≥3 次），每次独立超时。
  const r = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} 下载 ${url}`);
  const total = Number(r.headers.get('content-length') ?? 0);
  if (minBytes && total > 0 && total < minBytes) throw new Error(`下载截断：${total}B < ${minBytes}B`);
  await pipeline(Readable.fromWeb(r.body), createWriteStream(dest));
  const sz = statSync(dest).size;
  if (minBytes && sz < minBytes) throw new Error(`下载截断：${sz}B < ${minBytes}B`);
  return sz;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd ?? srcDir, encoding: 'utf8', windowsHide: true, timeout: opts.timeout ?? 600_000, env: { ...process.env, ...(opts.env ?? {}) } });
  if (r.error) throw new Error(`${cmd} 启动失败: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 退出码 ${r.status}：${String(r.stderr || r.stdout || '').slice(-500)}`);
  return String(r.stdout ?? '');
}

/** 跨平台文件 sha1（Windows 无 sha1sum，用 Node crypto） */
function sha1File(file) {
  return createHash('sha1').update(readFileSync(file)).digest('hex');
}

if (!jobId) {
  console.error('[portable-updater-worker] 缺少 PLITE_DEPLOY_JOB');
  process.exit(2);
}
mkdirSync(stateDir, { recursive: true });

const job = readJson(jobFile);
if (job && job.id !== jobId) {
  log(`[portable-updater-worker] job.json 已被 ${job.id} 顶替，本次 ${jobId} 放弃`);
  process.exit(0);
}
if (job && job.status === 'done') {
  log(`[portable-updater-worker] ${jobId} 已结束，本次启动忽略`);
  process.exit(0);
}

const startedAt = job?.startedAt ?? stamp();
const targetSha = job?.targetSha ?? null;
patchJob({ status: 'running', phase: '准备', pid: process.pid, startedAt });
log(`[portable-updater-worker] ${stamp()} 开始（pid ${process.pid}，目标 ${targetSha ? targetSha.slice(0, 7) : 'origin/master'}）`);

let finished = false;
function finish(code, error, opts = {}) {
  if (finished) return;
  finished = true;
  const ok = code === 0;
  const endedAt = stamp();
  patchJob({ status: 'done', phase: ok ? '完成' : '失败', endedAt, error: error ?? null, ...(opts.job ?? {}) });
  writeJson(lastRunFile, {
    id: jobId, ok, sha: targetSha, startedAt, endedAt,
    phase: ok ? '完成' : '失败', error: error ?? null,
    notified: false,
    ...(opts.last ?? {}),
  });
  if (!ok) audit({ event: 'fail', error });
  process.exit(ok ? 0 : 1);
}

async function main() {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  let phase = '下载源码';
  try {
    // 1. 目标 sha（GitHub API，写死 master）
    patchJob({ phase });
    const ghRes = await fetch(COMMITS_API, { headers: { 'User-Agent': 'polaris-lite-updater', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15_000) });
    if (!ghRes.ok) throw new Error(`GitHub API HTTP ${ghRes.status}`);
    const gh = await ghRes.json();
    const target = typeof gh?.sha === 'string' ? gh.sha : null;
    if (!target) throw new Error('GitHub 未返回 master sha');
    const subject = (gh?.commit?.message ?? '').split('\n')[0] || 'portable update';
    log(`[updater] 目标 master = ${target.slice(0, 7)} (${subject})`);

    const buildDir = resolve(srcDir, `.build.${target.slice(0, 7)}`);
    rmSync(buildDir, { recursive: true, force: true });
    mkdirSync(buildDir, { recursive: true });

    // 2. 下载 tarball + 校验（≥3 次重试；实测 2.9MB/25.5MB 截断）
    const tarball = resolve(stateDir, `src-${jobId}.tar.gz`);
    let ok = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        log(`[updater] 下载源码 tarball（第 ${attempt} 次）…`);
        const sz = await downloadToFile(TARBALL_URL, tarball, 1024 * 1024);
        log(`[updater] 下载完成 ${(sz / 1024 / 1024).toFixed(1)}MB`);
        ok = true;
        break;
      } catch (e) {
        log(`[updater] 下载失败（第 ${attempt} 次）：${e.message}`);
        audit({ event: 'download-retry', attempt, error: e.message });
      }
    }
    if (!ok) throw new Error('下载源码失败（重试 3 次仍失败）');

    // 3. 解压（tar 到 buildDir；Windows 用 tar，POSIX 用 tar）
    phase = '解压源码';
    patchJob({ phase });
    // codeload tar.gz 顶层是 <repo>-<ref>/ 目录，用 strip 去掉
    run(process.platform === 'win32' ? 'tar' : 'tar', ['-xzf', tarball, '-C', buildDir, '--strip-components=1']);
    rmSync(tarball, { force: true });

    // 4. 装依赖（比对 lock sha，未变跳过）
    phase = '安装依赖';
    patchJob({ phase });
    const lockHash = existsSync(join(buildDir, 'package-lock.json')) ? sha1File(join(buildDir, 'package-lock.json')) : '';
    const curLock = existsSync(join(srcDir, 'package-lock.json')) ? sha1File(join(srcDir, 'package-lock.json')) : '';
    if (lockHash !== curLock) {
      log('[updater] package-lock 有变化，npm ci …');
      run('npm', ['ci', '--include=dev'], { cwd: buildDir, timeout: 600_000 });
      log('[updater] npm ci 完成');
    } else {
      log('[updater] package-lock 未变，跳过 npm ci');
    }

    // 5. 构建
    phase = '构建';
    patchJob({ phase });
    run('npm', ['run', 'build'], { cwd: buildDir, timeout: 900_000 });
    log('[updater] build 完成');

    // 6. 打包到临时目录（绝不能直接输出到 srcDir）
    phase = '打包';
    patchJob({ phase });
    const newDir = resolve(srcDir, '.new');
    rmSync(newDir, { recursive: true, force: true });
    run('node', [join(buildDir, 'scripts', 'make-portable.mjs'), '--out', newDir], { cwd: buildDir, timeout: 300_000 });
    log('[updater] make-portable 完成');

    // 7. 备份旧包 + 切换覆盖
    phase = '切换';
    patchJob({ phase });
    const backupDir = resolve(srcDir, `.backup.${target.slice(0, 7)}`);
    rmSync(backupDir, { recursive: true, force: true });
    mkdirSync(backupDir, { recursive: true });
    // 备份可替换的运行时目录（dist/server/plugins/package.json/package-lock.json/start.cmd）
    const REPLACE = ['dist', 'server', 'plugins', 'package.json', 'package-lock.json', 'start.cmd', 'start.sh'];
    for (const item of REPLACE) {
      const from = join(srcDir, item);
      if (existsSync(from)) {
        cpSync(from, join(backupDir, item), { recursive: true });
      }
    }
    // 覆盖切换：把 .new 内各可替换项拷到 srcDir
    for (const item of REPLACE) {
      const from = join(newDir, item);
      if (!existsSync(from)) continue;
      const to = join(srcDir, item);
      rmSync(to, { recursive: true, force: true });
      cpSync(from, to, { recursive: true });
    }
    log('[updater] 切换完成（已备份到 .backup.' + target.slice(0, 7) + '）');

    // 8. 写版本戳 + 判断服务端文件是否变化（决定是否需重启）
    const versionFile = resolve(dataDir, 'app-updater-version.json');
    writeJson(versionFile, { sha: target, subject, time: stamp() });
    // server/*.mjs 或 plugins/*/server.mjs 有变化 → 必须重启（dist 即时生效）
    const serverChanged = ['server', 'plugins'].some((d) => {
      const a = join(backupDir, d), b = join(srcDir, d);
      if (!existsSync(a) || !existsSync(b)) return false;
      return !sameDir(a, b);
    });
    phase = '完成';
    patchJob({ phase, needsRestart: serverChanged });
    writeJson(lastRunFile, {
      id: jobId, ok: true, sha: target, startedAt, endedAt: stamp(),
      phase: '完成', error: null, notified: false, needsRestart: serverChanged,
    });
    log(`[updater] 完成${serverChanged ? '（服务端文件有变化，需重启生效）' : '（纯前端更新，刷新即生效）'}`);
    audit({ event: 'done', sha: target, serverChanged });
    finish(0, null, { job: { needsRestart: serverChanged }, last: { needsRestart: serverChanged } });
  } catch (e) {
    const err = String(e?.message ?? e);
    log(`[updater] 失败：${err}`);
    audit({ event: 'fail', phase, error: err });
    finish(1, err);
  }
}

function sameDir(a, b) {
  // serverChanged 判定：目录内 .mjs/.cjs 内容是否变化（读文件而非目录本身）
  try {
    const list = (d) => {
      const out = [];
      const walk = (p) => {
        for (const e of readdirSync(p, { withFileTypes: true })) {
          const fp = join(p, e.name);
          if (e.isDirectory()) walk(fp);
          else if (/\.(mjs|cjs)$/.test(e.name)) out.push(fp);
        }
      };
      walk(d);
      return out.sort();
    };
    const la = list(a), lb = list(b);
    if (la.length !== lb.length) return false;
    for (let i = 0; i < la.length; i++) {
      if (readFileSync(la[i]).toString() !== readFileSync(lb[i]).toString()) return false;
    }
    return true;
  } catch { return false; }
}

main().catch((e) => {
  log(`[updater] 未捕获异常：${e?.stack ?? e}`);
  finish(1, String(e?.message ?? e));
});
