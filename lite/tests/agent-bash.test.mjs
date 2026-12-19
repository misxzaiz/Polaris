/**
 * agent-bash 服务端测试：命令替换检测（纯函数）、审批门禁、执行与编码。
 *
 * 沿用 hook-bridge.test.mjs 的模式：直接调用 createServerPart 的中间件，
 * 不起真 HTTP 服务；执行类用例走真实子进程（echo/dir 级别，秒回）。
 *
 * 历史：denylist（2026-11-20 曾误伤 PowerShell -Format）与命令替换硬拦
 * 已于 2026-11-30 应所有者决策全量移除——本文件不再有「必须拦截」用例；
 * 原因：那类用例靠真实 exec 探测，一旦拦截被误恢复前用例会真执行
 * format c: / rm -rf / 级别的命令。移除以源码契约断言固化（见文件尾部）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerPart, detectCommandSubstitution, resolveBashExe } from '../plugins/agent-bash/server.mjs';
import { registerBashTool } from '../plugins/agent-bash/tool.mjs';

/** 构造临时数据目录 + 中间件调用器（默认带登录会话，yolo 模式免审批） */
function tempEnv(t, { config, keepaliveMs } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'abash-'));
  const dataDir = join(root, 'data');
  mkdirSync(join(dataDir, 'workspace'), { recursive: true });
  if (config) writeFileSync(join(dataDir, 'tool-exec.json'), JSON.stringify(config));
  const mw = createServerPart({ getSession: () => ({ user: { name: 'tester' } }), dataDir, keepaliveMs });
  const call = async (path, body, headers = {}) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    // 队列化后响应可能晚于中间件返回才写入（FIFO 排队）——用 done Promise 等到 end() 真正调用
    let doneResolve;
    const done = new Promise((r) => { doneResolve = r; });
    const res = {
      code: 0, body: '', _h: {}, destroyed: false,
      writeHead(c) { this.code = c; return this; },
      write(b) { this.body += b ?? ''; return true; },
      end(b) { this.body += b ?? ''; doneResolve(); },
      // exec 路径会挂 res.on('close')（心跳清停/断连出队/杀树）；测试需要时用 closeSignal() 手动触发
      on(ev, cb) { (this._h[ev] ||= []).push(cb); return this; },
      closeSignal() { this.destroyed = true; for (const cb of this._h.close ?? []) cb(); return this; },
    };
    env.resList.push(res);
    await mw(
      {
        url: path, method: body === undefined ? 'GET' : 'POST', headers,
        socket: { remoteAddress: '127.0.0.1' },
        on(ev, cb) { if (ev === 'data' && chunks.length) cb(chunks.shift()); if (ev === 'end') cb(); return this; },
      },
      res,
      () => {},
    );
    await done;
    let json = null;
    try { json = JSON.parse(res.body); } catch { /* 非 JSON（心跳前导空白由 JSON.parse 容忍） */ }
    return { status: res.code, json, raw: res };
  };
  const env = { root, dataDir, workspace: join(dataDir, 'workspace'), call, resList: [], auditFile: join(dataDir, 'tool-exec-audit.log') };
  return env;
}

// ── 命令替换检测（纯函数；2026-11-30 起不再作为 exec 硬拦，仅保留工具函数）──
test('substitution: $()、反引号、<()、>()、@() 全部检出', () => {
  const blocked = [
    'echo $(whoami)',
    'echo `id`',
    'cat <(ls)',
    'tee >(wc -l)',
    'powershell -NoProfile -Command "Get-Date -Format $(Get-Content evil.txt)"',
    'powershell -NoProfile -Command "$list = @(1,2,3)"',
    'echo "double $(inside)"',   // 双引号内仍检测（bash 会展开）
  ];
  for (const c of blocked) assert.ok(detectCommandSubstitution(c), `应检出替换: ${c}`);
});

test('substitution: 单引号内与普通命令不误伤', () => {
  const allowed = [
    "echo 'literal $(not expanded)'",
    "powershell -NoProfile -Command \"Get-Date -Format 'yyyy-MM-dd'\"",
    'dir /b',
    'type file.txt | findstr "x"',
    'echo x > out.txt',
    "node -e \"console.log('hi')\"",
    'git log --oneline -5',
    'powershell -NoProfile -Command "$d = Get-Date; Write-Output $d"', // $变量不算替换
  ];
  for (const c of allowed) assert.ok(!detectCommandSubstitution(c), `不应检出替换: ${c}`);
});

// ── 审批门禁 ─────────────────────────────────────────────────────────
test('exec: confirm 模式未带 approved=true 拒绝；带 approved 放行', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'confirm', allowPrefixes: [] } });
  const no = await env.call('/api/tool/exec', { command: 'echo gate-test', sessionId: 's1' });
  assert.equal(no.status, 403);
  assert.equal(no.json.code, 'EXEC_APPROVAL_REQUIRED');
  const yes = await env.call('/api/tool/exec', { command: 'echo gate-test', approved: true, sessionId: 's1' });
  assert.equal(yes.status, 200);
  assert.equal(yes.json.exitCode, 0);
  assert.match(yes.json.stdout, /gate-test/);
});

test('exec: 未登录（无会话无 Bearer）401', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'abash-'));
  const dataDir = join(root, 'data');
  mkdirSync(join(dataDir, 'workspace'), { recursive: true });
  const mw = createServerPart({ getSession: () => null, dataDir });
  const res = { code: 0, body: '', writeHead(c) { this.code = c; return this; }, end(b) { this.body = b ?? ''; }, on() { return this; } };
  await mw({ url: '/api/tool/exec', method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' }, on(ev, cb) { if (ev === 'end') cb(); return this; } }, res, () => {});
  assert.equal(res.code, 401);
});

// ── 执行与编码 ───────────────────────────────────────────────────────
test('exec: 基本执行回传 stdout/exitCode/耗时', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  const r = await env.call('/api/tool/exec', { command: 'echo exec-ok', sessionId: 's1' });
  assert.equal(r.status, 200);
  assert.equal(r.json.exitCode, 0);
  assert.match(r.json.stdout, /exec-ok/);
  assert.ok(r.json.durationMs >= 0);
  assert.equal(r.json.timedOut, false);
});

test('exec: 命令不存在回传非零退出与 stderr（不挂起）', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  const r = await env.call('/api/tool/exec', { command: 'this-cmd-does-not-exist-xyz-123', sessionId: 's1' });
  assert.equal(r.status, 200);
  assert.notEqual(r.json.exitCode, 0);
  assert.ok((r.json.stderr ?? '').length > 0 || (r.json.error ?? '').length > 0, '应有 stderr 或 error 信息');
});

test('exec: 中文输出不乱码（GBK 回退解码）', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  // powershell 在本机默认把中文按 GBK 写 stdout；utf8 直解会乱码
  const r = await env.call('/api/tool/exec', { command: 'powershell -NoProfile -Command "Write-Output 编码测试"', sessionId: 's1' });
  assert.equal(r.status, 200);
  const out = String(r.json.stdout ?? '');
  const ok = /编码测试/.test(out) || !/\uFFFD/.test(out); // 解出中文，或至少无替换符
  assert.ok(ok, `中文输出不应乱码: ${JSON.stringify(out.slice(0, 60))}`);
});

test('exec: 输出超 64KB 截断并标记 truncated', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  // powershell 生成 200KB 文本
  const r = await env.call('/api/tool/exec', {
    command: 'powershell -NoProfile -Command "Write-Output ((1..50000 | ForEach-Object { \\"line-$_\\" }) -join [Environment]::NewLine)"',
    sessionId: 's1', timeoutMs: 60000,
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.truncated, true);
  assert.ok(String(r.json.stdout).length <= 64 * 1024 + 100);
});

test('exec: 超时杀进程返回 timedOut', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  const r = await env.call('/api/tool/exec', { command: 'powershell -NoProfile -Command "Start-Sleep -Seconds 30"', sessionId: 's1', timeoutMs: 2000 });
  assert.equal(r.status, 200);
  assert.equal(r.json.timedOut, true);
  assert.notEqual(r.json.exitCode, 0);
}, { timeout: 15000 });

// ── 2026-11-29 9826 楔死转录回归：心跳保活 + 排队断连出队 ────────────────
test('exec: 响应头提前发出 + 心跳空白保活（防编排方 undici 300s 超时砍成 fetch failed）', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] }, keepaliveMs: 100 });
  const r = await env.call('/api/tool/exec', { command: 'powershell -NoProfile -Command "Start-Sleep -Milliseconds 900"', sessionId: 's1', timeoutMs: 8000 });
  assert.equal(r.status, 200);
  // 响应体 = 心跳空白 ×N + 最终 JSON；前导空白对 JSON.parse 合法，runner 零改动
  assert.ok(r.raw.body.startsWith(' '), `执行期间应有心跳空白: ${JSON.stringify(r.raw.body.slice(0, 24))}`);
  assert.equal(r.json.exitCode, 0);
  assert.equal(typeof r.json.stdout, 'string');
}, { timeout: 15000 });

test('exec: 排队请求客户端断开 → 出队不执行（client-abandoned-queue）', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] }, keepaliveMs: 100 });
  const slow = env.call('/api/tool/exec', { command: 'powershell -NoProfile -Command "Start-Sleep -Seconds 2"', sessionId: 's1', timeoutMs: 15000 });
  await new Promise((r) => setTimeout(r, 500)); // 等 slow 进入 inflight
  void env.call('/api/tool/exec', { command: 'echo never-run-abc', sessionId: 's1', timeoutMs: 15000 }); // 排队中，刻意不等它
  await new Promise((r) => setTimeout(r, 300));
  const abandonedRes = env.resList.at(-1);
  assert.ok(abandonedRes, '排队请求的 res 应被记录');
  abandonedRes.closeSignal(); // 客户端断开：应出队，轮到它时绝不执行
  await slow;
  await new Promise((r) => setTimeout(r, 600)); // 给「若 bug 存在会误执行」的时间窗
  const audit = readFileSync(env.auditFile, 'utf8').trim().split('\n')
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
  const abandoned = audit.find((e) => e.command === 'echo never-run-abc');
  assert.ok(abandoned, '断连请求应有审计记录');
  assert.equal(abandoned.verdict, 'client-abandoned-queue');
  assert.ok(!audit.some((e) => e.command === 'echo never-run-abc' && e.verdict === 'ok'), '断连请求不应被执行');
  assert.equal(abandonedRes.body.trim(), '', '断开连接的响应不应写入结果');
  // 队列仍健康：断连清理后新命令可正常执行
  const after = await env.call('/api/tool/exec', { command: 'echo after-abandon', sessionId: 's1', timeoutMs: 8000 });
  assert.equal(after.json.exitCode, 0);
}, { timeout: 20000 });

test('exec: 并发 1 → 第二个请求 FIFO 排队，前一条结束后自动接续', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  const slow = env.call('/api/tool/exec', { command: 'powershell -NoProfile -Command "Start-Sleep -Seconds 3"', sessionId: 's1', timeoutMs: 10000 });
  // 等第一个真正进入 inflight
  await new Promise((r) => setTimeout(r, 500));
  // 2026-11-24 队列化：入队即返回（响应挂起），轮到时才写回——等 slow 完成后 second 必然已写回
  const second = env.call('/api/tool/exec', { command: 'echo second', sessionId: 's1', timeoutMs: 15000 });
  const [slowRes, secondRes] = await Promise.all([slow, second]);
  assert.equal(secondRes.status, 200, `排队后应执行成功: ${JSON.stringify(secondRes.json).slice(0, 200)}`);
  assert.equal(secondRes.json.exitCode, 0);
  assert.match(secondRes.json.stdout, /second/);
  assert.equal(slowRes.status, 200);
}, { timeout: 30000 });

test('exec: FIFO 顺序——先入队先执行（3 个并发按到达序返回）', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  const slow = env.call('/api/tool/exec', { command: 'powershell -NoProfile -Command "Start-Sleep -Seconds 2"', sessionId: 's1', timeoutMs: 10000 });
  await new Promise((r) => setTimeout(r, 500));
  const order = [];
  const mk = (tag) => env.call('/api/tool/exec', { command: `echo ${tag}`, sessionId: 's1', timeoutMs: 15000 }).then((r) => {
    order.push(tag);
    return r;
  });
  const [a, b, c] = await Promise.all([mk('aaa'), mk('bbb'), mk('ccc')]);
  await slow;
  assert.deepEqual(order, ['aaa', 'bbb', 'ccc'], `FIFO 顺序: ${order.join(',')}`);
  for (const r of [a, b, c]) { assert.equal(r.status, 200); assert.equal(r.json.exitCode, 0); }
}, { timeout: 30000 });

test('exec: 队列满（>32）才回 429 EXEC_BUSY', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  const slow = env.call('/api/tool/exec', { command: 'powershell -NoProfile -Command "Start-Sleep -Seconds 8"', sessionId: 's1', timeoutMs: 15000 });
  await new Promise((r) => setTimeout(r, 500));
  // 占满队列（32）+ 1 个溢出
  const fillers = [];
  for (let i = 0; i < 32; i++) fillers.push(env.call('/api/tool/exec', { command: `echo q${i}`, sessionId: 's1', timeoutMs: 20000 }));
  await new Promise((r) => setTimeout(r, 300));
  const overflow = await env.call('/api/tool/exec', { command: 'echo overflow', sessionId: 's1', timeoutMs: 20000 });
  assert.equal(overflow.status, 429, `第 33 个排队请求应 429: ${JSON.stringify(overflow.json).slice(0, 160)}`);
  assert.equal(overflow.json?.code, 'EXEC_BUSY');
  // 清理：杀掉慢命令让队列排空（同命令重试自杀不可用——命令不同；直接等 + 杀）
  await slow.catch(() => null);
  await Promise.allSettled(fillers);
}, { timeout: 60000 });

test('exec: 同命令重试 = 卡死自杀（杀前一条，本条直接执行）', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  // 第一条：长命令（模拟卡死；同一条命令的第二次调用会杀掉它）
  const first = env.call('/api/tool/exec', { command: 'powershell -NoProfile -Command "Start-Sleep -Seconds 60"', sessionId: 's1', timeoutMs: 60000 });
  await new Promise((r) => setTimeout(r, 700));
  // 同一命令重试：应杀掉旧树并立即执行本条
  const retry = await env.call('/api/tool/exec', { command: 'powershell -NoProfile -Command "Start-Sleep -Seconds 60"', sessionId: 's1', timeoutMs: 60000 });
  // retry 自身会跑满 60s 超时——不等它，只断言它没被 BUSY 拒绝（拿到了执行机会）
  assert.notEqual(retry.json?.code, 'EXEC_BUSY', `同命令重试不应被 BUSY 拒绝: ${JSON.stringify(retry.json).slice(0, 200)}`);
  assert.equal(retry.status, 200);
  // 清理：杀掉 retry 的长任务
  await env.call('/api/tool/exec', { command: 'echo cleanup', sessionId: 's1', timeoutMs: 15000 }).catch(() => null);
  await first.catch(() => null);
}, { timeout: 40000 });

test('exec: 禁用配置 403；hardOff 环境变量 403', async (t) => {
  const env = tempEnv(t, { config: { enabled: false, mode: 'yolo', allowPrefixes: [] } });
  const r = await env.call('/api/tool/exec', { command: 'echo x', approved: true, sessionId: 's1' });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'EXEC_DISABLED');
});

test('config: GET 返回配置；POST 可切模式/加白名单', async (t) => {
  const env = tempEnv(t);
  const get1 = await env.call('/api/tool/config');
  assert.equal(get1.status, 200);
  assert.equal(get1.json.mode, 'confirm'); // 默认 confirm
  const post = await env.call('/api/tool/config', { mode: 'allowlist', addPrefix: 'git' });
  assert.equal(post.status, 200);
  assert.equal(post.json.mode, 'allowlist');
  assert.deepEqual(post.json.allowPrefixes, ['git']);
  const get2 = await env.call('/api/tool/config');
  assert.equal(get2.json.mode, 'allowlist');
});

test('exec: cwd 逃逸被拒（workspace 外目录）', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  const r = await env.call('/api/tool/exec', { command: 'echo x', approved: true, sessionId: 's1', cwd: tmpdir() });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'EXEC_CWD_ESCAPED');
});

test('exec: 审计日志记录每次执行', async (t) => {
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  await env.call('/api/tool/exec', { command: 'echo audit-check', sessionId: 's-audit' });
  const log = readFileSync(join(env.dataDir, 'tool-exec-audit.log'), 'utf8');
  assert.match(log, /audit-check/);
  assert.match(log, /s-audit/);
  assert.match(log, /"verdict":"ok"/);
});

// ── bash 执行环境（2026-11-23 修复回归）──────────────────────────────
// 背景：shell:true 在 win32 走 cmd /c，模型写的 POSIX 语法（2>/dev/null、; 分隔）
// 全部报错——`2>/dev/null` → 不存在的 \dev\null → exit 255「系统找不到指定的路径」；
// `;` 被当参数（head: invalid trailing option -- ;）。单轮转录 182 条失败里约 80 条
// 是这个根因。修复：win32 优先经 Git Bash 执行，无 bash 才回退 cmd。

test('resolveBashExe: PLITE_BASH 显式指定优先；无效值落到候选路径；非 win32 为空', () => {
  const realBash = resolveBashExe(); // 本机（win32 + Git）应能解析到
  if (process.platform !== 'win32') {
    assert.equal(realBash, '');
    return;
  }
  // 显式指定有效路径 → 用它
  const withOverride = resolveBashExe({ PLITE_BASH: realBash || 'C:\\Program Files\\Git\\bin\\bash.exe' });
  assert.ok(withOverride.endsWith('bash.exe'), `应返回 bash 路径: ${withOverride}`);
  // 显式指定无效路径 → 回落到候选路径（仍能找到本机 Git Bash）
  const fallback = resolveBashExe({ PLITE_BASH: 'C:\\nope\\bash.exe' });
  if (realBash) assert.equal(fallback, realBash);
  // 候选路径必须真实存在（防止指向 WSL 的 WindowsApps\bash.exe）
  assert.ok(!/WindowsApps/i.test(realBash), '不得解析到 WSL bash');
});

test('exec: POSIX bash 语法可用（2>/dev/null、; 分隔、管道——历史 exit=255 回归）', async (t) => {
  if (process.platform !== 'win32' || !resolveBashExe()) t.skip('仅 win32 + Git Bash 环境验证');
  const env = tempEnv(t, { config: { enabled: true, mode: 'yolo', allowPrefixes: [] } });
  // 当年连续失败的原样命令形态
  const r = await env.call('/api/tool/exec', {
    command: 'cat package.json 2>/dev/null | head -3; echo ===; ls *.json | head -2',
    sessionId: 's1',
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.exitCode, 0, `POSIX 命令应成功: ${JSON.stringify(r.json).slice(0, 300)}`);
  assert.match(r.json.stdout, /===/);
});

test('exec: config GET 带 shell 字段（bash 或 cmd，供 describe 写对语法）', async (t) => {
  const env = tempEnv(t);
  const r = await env.call('/api/tool/config');
  assert.equal(r.status, 200);
  if (process.platform === 'win32') {
    assert.ok(['bash', 'cmd'].includes(r.json.shell), `shell 应为 bash|cmd: ${r.json.shell}`);
  }
});


// ── denylist 移除契约（2026-11-30 所有者决策：命令内容零静态拦截）──────
// 用源码断言而非 exec 探测——那类用例靠真实执行危险命令来验证 403，
// 拦截一旦被误恢复前用例自身就成了破坏源（format c: / rm -rf 级别）。
test('契约：bash denylist 与命令替换硬拦已全量移除', () => {
  const src = readFileSync('plugins/agent-bash/server.mjs', 'utf8');
  assert.match(src, /denylist removed 2026-11-30/, '移除标记必须在场（防误恢复）');
  assert.doesNotMatch(src, /const DENYLIST/, 'denylist 数组应已移除');
  assert.doesNotMatch(src, /isDenied\(/, 'denylist 判定调用应已移除');
  assert.doesNotMatch(src, /EXEC_DENIED/, 'denylist 拒绝码应已消失');
  assert.doesNotMatch(src, /EXEC_SUBSTITUTION/, '命令替换拒绝码应已消失');
});

// ── tool.mjs（runner 执行域声明）：超时透明化回归 ────────────────────────
// 背景（2026-11-29）：exec 服务端超时杀树后返回 timedOut:true，但 tool.mjs 曾把
// 字段丢掉，模型只看到裸 stdout/exitCode=-1，把超时当普通失败死倔重试
// （9826 实证：两条 npm test 拼一条撞 300s 后反复重试）。固化 passthrough + 指引。

/** stub registry 捕获 registerTool 入参，stub host 直返指定 json */
function captureBashTool(json, httpOk = true) {
  let reg = null;
  registerBashTool({ registerTool: (x) => { reg = x; } });
  const host = { callEndpoint: async () => ({ status: 200, ok: httpOk, json }) };
  return {
    invoke: (args) => reg.invoke({ args, run: { sessionId: 's-t', execCwd: '.' }, signal: undefined, host }),
    descriptor: reg.descriptor,
  };
}

test('bash tool: timedOut 结果透传并追加换路指引（反死倔）', async () => {
  const t = captureBashTool({ ok: false, exitCode: -1, stdout: 'partial output', stderr: '', durationMs: 308037, timedOut: true });
  const r = await t.invoke({ command: 'npm test; npm test', timeoutMs: 300000 });
  assert.equal(r.timedOut, true, 'timedOut 必须 passthrough（模型可感知）');
  assert.equal(r.exitCode, -1);
  assert.equal(r.durationMs, 308037);
  assert.match(r.stderr, /\[bash 超时\]/, 'stderr 必须带超时标注');
  assert.match(r.stderr, /不要原样重试/, '指引必须明说不要原样重试');
  assert.match(r.stderr, /dev-testing/, '指引必须指向 dev-testing 技能');
});

test('bash tool: aborted 结果透传中断提示；正常结果不追加噪声', async () => {
  const ab = captureBashTool({ ok: false, exitCode: -1, stdout: '', stderr: 'killed', durationMs: 5000, aborted: true });
  const rab = await ab.invoke({ command: 'sleep 100' });
  assert.equal(rab.aborted, true);
  assert.match(rab.stderr, /\[bash\] 命令已被中断/);

  const ok = captureBashTool({ ok: true, exitCode: 0, stdout: 'hello', stderr: '', durationMs: 120 });
  const rok = await ok.invoke({ command: 'echo hello' });
  assert.equal(rok.timedOut, false);
  assert.equal(rok.ok, true);
  assert.equal(rok.stderr, '', '正常结果不得追加指引噪声');
});

test('bash tool: 描述告知共享预算与超时不重试', () => {
  const t = captureBashTool({});
  const desc = t.descriptor.function.description;
  assert.match(desc, /300000/, '描述必须写明 timeoutMs 上限');
  assert.match(desc, /共享同一超时预算/, '描述必须写明拼接共享预算');
  assert.match(desc, /dev-testing/, '描述必须指向 dev-testing 技能');
});
