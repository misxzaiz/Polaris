import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createCompanion } from '../computer/companion.mjs';
import { mapCoord } from '../computer/lib/gui.mjs';
import { createComputerClient } from '../src/core/computer.ts';
import {
  buildCapabilities,
  extractCommandPrefix,
  isComputerToolSupported,
  makeApprovalPolicy,
} from '../src/core/capabilities.ts';
import { runAgentLoop } from '../src/core/loop.ts';
import { buildContext } from '../src/core/sessions.ts';
import { buildSystemPrompt } from '../src/core/prompt.ts';
import { normalizeSettings } from '../src/core/settings.ts';

const WIN = process.platform === 'win32';
const TOKEN = 'agent_v2_secret_token_9876';
const settle = () => new Promise((r) => setTimeout(r, 250));
const relay = (req) => fetch(req.url, { method: req.method, headers: req.headers, body: req.body ?? undefined, signal: req.signal });

let dir;
let comp;
let base;
let client;

function makeTempKv() {
  const m = new Map();
  return {
    async get(k) { return m.get(k); },
    async set(k, v) { m.set(k, v); },
    async del(k) { m.delete(k); },
    async keys() { return [...m.keys()]; },
  };
}

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'polaris-phone-agent-v2-'));
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(path.join(dir, 'AGENTS.md'), '# 项目规范\n- 修改后必须运行测试\n', 'utf8');
  await writeFile(
    path.join(dir, 'src', 'app.ts'),
    Array.from({ length: 40 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join('\r\n') + '\r\n',
    'utf8',
  );
  await writeFile(path.join(dir, 'src', 'helper.ts'), 'export function greet(name: string) {\n  return `hi ${name}`;\n}\n', 'utf8');
  try {
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  } catch {
    // 某些极简环境没有 git 时跳过 git 初始化
  }

  comp = await createCompanion({
    token: TOKEN,
    allow: [dir],
    name: 'DevPC',
    port: 0,
    host: '127.0.0.1',
    maxOutputBytes: 4096,
    operationsFile: path.join(homedir(), '.polaris-phone-test-do-not-use', `companion-agent-operations-${process.pid}-${Date.now()}.jsonl`),
  });
  const addr = await comp.start();
  base = `http://127.0.0.1:${addr.port}`;
  client = createComputerClient(() => ({ baseUrl: base, token: TOKEN }), relay);
});

after(async () => {
  await comp.stop();
  await rm(dir, { recursive: true, force: true });
  await settle();
});

test('companion v0.2：命令输出头尾双保截断（保留末尾真实报错）+ CORS 暴露头', async () => {
  const pingRes = await fetch(`${base}/api/ping`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.match(pingRes.headers.get('access-control-expose-headers') || '', /X-Polaris-Companion/);

  const cmd = `node -e "console.log('START_MARKER'); for (let i=0;i<400;i++) console.log('MID_'+i+'_'+'x'.repeat(20)); console.log('FINAL_ERROR_SUMMARY_999');"`;
  const r = await client.exec({ cmd, cwd: dir });
  assert.equal(r.exitCode, 0);
  assert.equal(r.truncated, true);
  assert.ok(r.stdout.includes('START_MARKER'), '必须保留头部');
  assert.ok(r.stdout.includes('FINAL_ERROR_SUMMARY_999'), '必须保留尾部真实报错');
  assert.match(r.stdout, /中间省略/);
});

test('companion v0.2：AbortSignal 客户端取消立即杀掉电脑端长跑进程树', async () => {
  const ac = new AbortController();
  const t0 = Date.now();
  const timer = setTimeout(() => ac.abort(), 400);
  try {
    await assert.rejects(
      () => client.exec({ cmd: `node -e "setTimeout(() => {}, 15000)"`, cwd: dir, timeoutMs: 20_000, signal: ac.signal }),
      (e) => e.code === 'aborted' || /取消/.test(e.message),
    );
  } finally {
    clearTimeout(timer);
  }
  assert.ok(Date.now() - t0 < 4000, '取消后应迅速返回，不能干等 15 秒');
});

test('companion v0.2：分页带行号读取 + CRLF 归一化精准 edit + mtime 冲突保护 + diff 回显', async () => {
  const file = path.join(dir, 'src', 'app.ts');
  const page = await client.read(file, { offset: 10, limit: 5, numbered: true });
  assert.equal(page.totalLines, 40);
  assert.equal(page.startLine, 10);
  assert.equal(page.endLine, 14);
  assert.equal(page.truncated, true);
  assert.ok(page.content.includes('10\texport const line_10 = 10;'));
  assert.ok(page.mtimeMs > 0);

  // 用 LF 的 oldString 编辑 CRLF 文件，必须匹配成功且保留原文件 CRLF 行尾
  const edited = await client.edit({
    path: file,
    oldString: 'export const line_10 = 10;\nexport const line_11 = 11;',
    newString: 'export const line_10 = 100;\nexport const line_11 = 110;',
    expectedMtimeMs: page.mtimeMs,
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.replacements, 1);
  assert.equal(edited.added, 2);
  assert.equal(edited.removed, 2);
  assert.match(edited.diff, /-export const line_10 = 10;/);
  assert.match(edited.diff, /\+export const line_10 = 100;/);

  const raw = await readFile(file, 'utf8');
  assert.ok(raw.includes('\r\n'), '应保持原 CRLF 行尾风格');
  assert.ok(raw.includes('export const line_10 = 100;\r\n'));

  // 使用过期 mtimeMs 应报 409 conflict
  await assert.rejects(
    () =>
      client.edit({
        path: file,
        oldString: 'export const line_10 = 100;',
        newString: 'export const line_10 = 200;',
        expectedMtimeMs: page.mtimeMs - 5000,
      }),
    (e) => e.code === 'conflict' && /已被外部修改/.test(e.message),
  );
});

test('companion v0.2：glob / grep / fs-ops / git / context(AGENTS.md) / jobs 后台任务全链路', { timeout: 120_000 }, async () => {
  const g = await client.glob({ pattern: '**/*.ts', cwd: dir });
  assert.equal(g.total, 2);
  assert.ok(g.items.some((x) => x.rel === 'src/helper.ts'));

  const gr = await client.grep({ pattern: 'greet', path: dir, glob: '*.ts' });
  assert.ok(gr.total >= 1);
  assert.equal(gr.hits[0].rel, 'src/helper.ts');
  assert.equal(gr.hits[0].line, 1);

  // fs-ops: mkdir -> copy -> move -> stat -> delete
  const sub = path.join(dir, 'tmp_ops');
  const copied = path.join(sub, 'h.ts');
  const moved = path.join(sub, 'h2.ts');
  await client.fsOp({ action: 'mkdir', path: sub });
  await client.fsOp({ action: 'copy', path: path.join(dir, 'src', 'helper.ts'), dest: copied });
  await client.fsOp({ action: 'move', path: copied, dest: moved });
  const st = await client.fsOp({ action: 'stat', path: moved });
  assert.equal(st.exists, true);
  assert.equal(st.kind, 'file');
  await client.fsOp({ action: 'delete', path: sub });
  const stAfter = await client.fsOp({ action: 'stat', path: sub });
  assert.equal(stAfter.exists, false);

  // context 自动发现 AGENTS.md
  const ctx = await client.context(path.join(dir, 'src'));
  assert.ok(ctx.docs.some((d) => d.name === 'AGENTS.md' && d.content.includes('修改后必须运行测试')));

  // 只读 git status & diff
  const gs = await client.git({ action: 'status', cwd: dir });
  assert.match(gs.output, /src\/app\.ts/);
  const gd = await client.git({ action: 'diff', cwd: dir, filePath: 'src/app.ts' });
  assert.match(gd.output, /line_10 = 100/);

  // 后台任务启动 → wait 增量输出 → stop 杀进程树
  const started = await client.jobStart({
    cmd: `node -e "console.log('BOOT_OK'); setInterval(() => console.log('TICK'), 200)"`,
    cwd: dir,
  });
  assert.ok(started.jobId.startsWith('job_'));
  const w1 = await client.jobWait(started.jobId, { sinceOffset: 0, timeoutMs: 3000 });
  assert.ok(w1.output.includes('BOOT_OK'));
  assert.ok(w1.nextOffset > 0);
  const list = await client.jobList();
  assert.ok(list.jobs.some((j) => j.jobId === started.jobId && j.status === 'running'));
  const stopped = await client.jobStop(started.jobId);
  assert.equal(stopped.status, 'stopped');
});

test('capabilities：computer_write 保留前导空格/尾换行且允许空文件 + computer_transfer 双向互通 + caps 动态过滤', async () => {
  const tempKv = makeTempKv();
  const s = normalizeSettings({
    computer: { baseUrl: base, token: TOKEN, workspaces: { proj: dir }, defaultWorkspace: 'proj' },
  });
  const caps = buildCapabilities({
    bridge: { kind: 'web', device: async () => ({ platform: 'web' }), relay, events: async () => [], native: async () => ({}) },
    settings: () => s,
    computer: client,
    tempKv,
  });
  const tools = new Map(caps.flatMap((c) => c.tools).map((t) => [t.name, t]));

  // 写入保留缩进与尾换行，并允许空文件
  const indented = '    const x = 1;\n\n';
  await tools.get('computer_write').run({ path: 'proj:indented.ts', content: indented });
  assert.equal(await readFile(path.join(dir, 'indented.ts'), 'utf8'), indented);
  await tools.get('computer_write').run({ path: 'proj:empty.txt', content: '' });
  assert.equal(await readFile(path.join(dir, 'empty.txt'), 'utf8'), '');

  // computer_transfer pull（电脑→手机）与 push（手机→电脑）
  const pullText = await tools.get('computer_transfer').run({ action: 'pull', computerPath: 'proj:indented.ts' });
  const m = /(temp:[^\s（]+)/.exec(String(pullText));
  assert.ok(m, `应返回 temp: 路径，实际：${pullText}`);
  await tools.get('computer_transfer').run({ action: 'push', computerPath: 'proj:roundtrip.ts', tempPath: m[1] });
  assert.equal(await readFile(path.join(dir, 'roundtrip.ts'), 'utf8'), indented);

  // isComputerToolSupported 按伴侣 caps 过滤
  const minimalCaps = { exec: true, read: true, write: false, screenshot: false, edit: false, search: false, git: false, jobs: false, gui: false };
  assert.equal(isComputerToolSupported('computer_exec', minimalCaps, true), true);
  assert.equal(isComputerToolSupported('computer_write', minimalCaps, true), false);
  assert.equal(isComputerToolSupported('computer_edit', minimalCaps, true), false);
  assert.equal(isComputerToolSupported('computer_screenshot', minimalCaps, true), false);
  assert.equal(isComputerToolSupported('computer_gui', minimalCaps, true), false);

  // 命令前缀白名单审批策略
  assert.equal(extractCommandPrefix('npm test -- --watch'), 'npm test');
  assert.equal(extractCommandPrefix('FOO=1 git status | head'), 'git status');
  const allowedPrefixes = new Set(['npm test']);
  const policy = makeApprovalPolicy(() => s, () => false, {
    isCmdPrefixAllowed: (cmd) => allowedPrefixes.has(extractCommandPrefix(cmd)),
  });
  assert.equal(policy(tools.get('computer_exec'), { cmd: 'npm test' }), false, '已放行前缀免审');
  assert.equal(policy(tools.get('computer_exec'), { cmd: 'rm -rf foo' }), true, '未放行命令仍需审');
  assert.equal(policy(tools.get('computer_fs_ops'), { action: 'stat', path: 'proj:a' }), false, 'stat 只读免审');
  assert.equal(policy(tools.get('computer_fs_ops'), { action: 'delete', path: 'proj:a' }), true, 'delete 需审');
  assert.equal(policy(tools.get('computer_job'), { action: 'wait', jobId: 'job_1' }), false, 'job wait 只读免审');
  assert.equal(policy(tools.get('computer_job'), { action: 'stop', jobId: 'job_1' }), true, 'job stop 需审');
  assert.equal(policy(tools.get('computer_gui'), { action: 'windows' }), false, 'gui windows 只读免审');
  assert.equal(policy(tools.get('computer_gui'), { action: 'act', actions: [] }), true, 'gui act 需审');
});

test('loop v2：同轮多写工具串行审批不死锁 + 重复调用护栏 + 连续失败纠偏 + 循环中途压缩', async () => {
  // 1) 同轮 2 个 mutating 工具串行进入审批，并发度严格为 1，绝不互覆死锁
  let concurrentApprovals = 0;
  let maxConcurrent = 0;
  const approvalOrder = [];
  const writeTool = {
    name: 'mock_write',
    label: '写文件',
    description: 'w',
    parameters: { type: 'object', properties: {} },
    capability: 'computer',
    mutating: true,
    risk: 'computer',
    run: async (a) => `wrote:${a.f}`,
  };
  let turn = 0;
  const r1 = await runAgentLoop({
    messages: [{ role: 'user', content: '同时写两个文件' }],
    tools: [writeTool],
    signal: new AbortController().signal,
    config: { needsApproval: () => true },
    hooks: {
      approve: async (trace) => {
        concurrentApprovals += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrentApprovals);
        approvalOrder.push(trace.args.f);
        await new Promise((r) => setTimeout(r, 25));
        concurrentApprovals -= 1;
        return true;
      },
    },
    model: async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          reasoning: '',
          finishReason: 'tool_calls',
          toolCalls: [
            { id: 'c1', name: 'mock_write', argsText: '{"f":"a.ts"}' },
            { id: 'c2', name: 'mock_write', argsText: '{"f":"b.ts"}' },
          ],
        };
      }
      return { text: '都写好了', reasoning: '', finishReason: 'stop', toolCalls: [] };
    },
  });
  assert.equal(r1.stopped, 'done');
  assert.equal(maxConcurrent, 1, '需审批变更工具必须串行审批');
  assert.deepEqual(approvalOrder, ['a.ts', 'b.ts']);

  // 2) 重复调用护栏 + repeatable 豁免 + 连续失败 3 次诊断提示 + 循环中途压缩
  let failRun = 0;
  let compactCalled = 0;
  const flakyTool = {
    name: 'flaky',
    label: '易错工具',
    description: 'f',
    parameters: { type: 'object', properties: {} },
    capability: 'computer',
    run: async () => {
      failRun += 1;
      throw new Error(`boom-${failRun}`);
    },
  };
  const pollTool = {
    name: 'poll_job',
    label: '轮询',
    description: 'p',
    parameters: { type: 'object', properties: {} },
    capability: 'computer',
    repeatable: true,
    run: async () => 'still running',
  };
  let s2 = 0;
  const r2 = await runAgentLoop({
    messages: [{ role: 'user', content: '测护栏' }],
    tools: [flakyTool, pollTool],
    signal: new AbortController().signal,
    config: {
      repeatWindowMs: 5000,
      consecutiveFailNudge: 3,
      compactHistory: async () => {
        compactCalled += 1;
        return true;
      },
    },
    model: async () => {
      s2 += 1;
      if (s2 <= 3) {
        return { text: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id: `f${s2}`, name: 'flaky', argsText: `{"i":${s2}}` }] };
      }
      if (s2 === 4) {
        // 用相同参数重复调用 step 3 的 flaky → 应触发重复护栏；同时调用 repeatable 的 poll_job 两次都不应被拦
        return {
          text: '',
          reasoning: '',
          finishReason: 'tool_calls',
          toolCalls: [
            { id: 'dup', name: 'flaky', argsText: '{"i":3}' },
            { id: 'p1', name: 'poll_job', argsText: '{"id":"j1"}' },
          ],
        };
      }
      if (s2 === 5) {
        return {
          text: '',
          reasoning: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'p2', name: 'poll_job', argsText: '{"id":"j1"}' }],
        };
      }
      return { text: '护栏验证完成', reasoning: '', finishReason: 'stop', toolCalls: [] };
    },
  });
  assert.equal(r2.stopped, 'done');
  assert.ok(compactCalled >= 1, '循环中途应触发 compactHistory 钩子');
  assert.match(r2.tools[2].result, /连续失败 3 次/, '第 3 次连续失败应附带诊断提示');
  assert.match(r2.tools[3].result, /重复调用已跳过/, '同参数重复调用应被护栏拦截');
  assert.equal(r2.tools[5].status, 'done', 'repeatable 工具允许同参数再次轮询');
});

test('sessions.buildContext 按 Msg.blocks 保真还原多步时序 + Prompt Cache 稳定化与电脑专注模式', () => {
  const msgs = [
    { id: 'u1', role: 'user', at: 1, content: '帮我查并改文件' },
    {
      id: 'a1',
      role: 'assistant',
      at: 2,
      content: '先搜索一下\n改好了',
      blocks: [
        { type: 'text', text: '先搜索一下' },
        { type: 'tool', trace: { id: 't1', name: 'computer_search', args: { mode: 'grep', pattern: 'foo' }, status: 'done', result: 'a.ts:1:foo' } },
        { type: 'text', text: '找到位置，开始编辑' },
        { type: 'tool', trace: { id: 't2', name: 'computer_edit', args: { path: 'a.ts' }, status: 'done', result: '已编辑 +1/-1' } },
        { type: 'text', text: '改好了' },
      ],
    },
    { id: 'u2', role: 'user', at: 3, content: '继续' },
  ];
  const wire = buildContext(msgs, { system: 'SYS' });
  // 应还原为: system, u1, asst(先搜索一下 + t1), tool(t1), asst(找到位置 + t2), tool(t2), asst(改好了), u2
  assert.equal(wire.length, 8);
  assert.equal(wire[2].role, 'assistant');
  assert.equal(wire[2].content, '先搜索一下');
  assert.equal(wire[2].tool_calls.length, 1);
  assert.equal(wire[3].tool_call_id, 't1');
  assert.equal(wire[4].content, '找到位置，开始编辑');
  assert.equal(wire[5].tool_call_id, 't2');
  assert.equal(wire[6].content, '改好了');

  // Prompt Cache 稳定化：同一天不同分钟，system prompt 字符串完全一致；电脑专注模式隐藏地图/桌宠等无关指引并注入 shell/roots/AGENTS.md
  const s = normalizeSettings({ computer: { workspaces: { p: 'D:\\p' }, defaultWorkspace: 'p' } });
  const compInfo = {
    name: 'MyPC',
    os: 'Windows 11',
    version: '0.2.0',
    shell: 'bash',
    caps: { exec: true, read: true, write: true, edit: true, search: true, git: true, jobs: true, screenshot: true, gui: true },
    roots: ['D:\\p'],
  };
  const p1 = buildSystemPrompt(s, {
    now: new Date('2026-12-18T10:01:00+08:00'),
    device: { platform: 'android', brand: 'Xiaomi', model: '14' },
    caps: ['电脑'],
    computer: compInfo,
    memory: [],
    workMode: 'computer',
    computerDocs: [{ name: 'AGENTS.md', path: 'D:\\p\\AGENTS.md', content: '先跑单测' }],
  });
  const p2 = buildSystemPrompt(s, {
    now: new Date('2026-12-18T15:47:00+08:00'),
    device: { platform: 'android', brand: 'Xiaomi', model: '14' },
    caps: ['电脑'],
    computer: compInfo,
    memory: [],
    workMode: 'computer',
    computerDocs: [{ name: 'AGENTS.md', path: 'D:\\p\\AGENTS.md', content: '先跑单测' }],
  });
  assert.equal(p1, p2, '同一天不同时刻 system prompt 必须逐字节稳定以命中 Prompt Cache');
  assert.ok(p1.includes('Git Bash / bash'));
  assert.ok(p1.includes('D:\\p'));
  assert.ok(p1.includes('AGENTS.md'));
  assert.ok(p1.includes('电脑专注模式'));
  assert.ok(!p1.includes('高德 Web 服务'), '电脑专注模式应隐藏无关地图指引');

  // GUI 坐标换算：截图坐标 & 归一化坐标 -> 物理屏幕坐标
  const meta = { screenLeft: 0, screenTop: 0, screenWidth: 2560, screenHeight: 1440, imageWidth: 1280, imageHeight: 720 };
  assert.deepEqual(mapCoord(640, 360, 'image', meta), { x: 1280, y: 720 });
  assert.deepEqual(mapCoord(500, 250, 'normalized', meta), { x: 1280, y: 360 });
  assert.deepEqual(mapCoord(100, 200, 'screen', meta), { x: 100, y: 200 });
});
