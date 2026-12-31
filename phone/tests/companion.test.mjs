import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createCompanion, parseArgs, resolveInside, validateToken, isInside } from '../computer/companion.mjs';
import { createComputerClient, ComputerError, validateComputerAddress } from '../src/core/computer.ts';

const WIN = process.platform === 'win32';
// Windows 上 --test-force-exit 与句柄关闭有竞态：关服务后留一点沉淀时间
const settle = () => new Promise((r) => setTimeout(r, 300));
const TOKEN = 'test_token_0123456789';
let dir;
let c;
let base;
let client;
const relay = (req) => fetch(req.url, { method: req.method, headers: req.headers, body: req.body ?? undefined, signal: req.signal });

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'polaris-phone-comp-'));
  await mkdir(path.join(dir, '子目录'));
  await mkdir(path.join(dir, '.git'));
  await writeFile(path.join(dir, 'hello.txt'), '你好，世界\n', 'utf8');
  await writeFile(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 255]));
  await writeFile(path.join(dir, 'big.txt'), 'x'.repeat(1000));
  c = await createCompanion({
    token: TOKEN,
    allow: [dir],
    name: '测试机',
    port: 0,
    host: '127.0.0.1',
    operationsFile: path.join(homedir(), '.polaris-phone-test-do-not-use', `companion-operations-${process.pid}-${Date.now()}.jsonl`),
  });
  const a = await c.start();
  base = `http://127.0.0.1:${a.port}`;
  client = createComputerClient(() => ({ baseUrl: base, token: TOKEN }), relay);
});
after(async () => {
  await c.stop();
  await rm(dir, { recursive: true, force: true });
  await settle();
});

const raw = (p, init = {}) => fetch(base + p, init);

test('鉴权：没有令牌或令牌错都进不来，但会标明自己是伴生服务', async () => {
  const r = await raw('/api/ping');
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('x-polaris-companion'), '0.3.0');
  assert.equal((await r.json()).error, 'unauthorized');
  const bad = createComputerClient(() => ({ baseUrl: base, token: 'wrong_token_000000' }), relay);
  await assert.rejects(() => bad.ping(), (e) => e instanceof ComputerError && e.code === 'auth' && /令牌不正确/.test(e.message));
});

test('握手：ping 返回电脑名、系统、能力与可访问目录', async () => {
  const info = await client.ping();
  assert.equal(info.name, '测试机');
  assert.ok(info.os);
  assert.equal(info.version, '0.3.0');
  assert.equal(info.caps.exec, true);
  assert.equal(info.caps.write, true);
  assert.equal(info.caps.edit, true);
  assert.equal(info.caps.search, true);
  assert.equal(info.caps.git, true);
  assert.equal(info.caps.jobs, true);
  assert.equal(info.caps.screenshot, false);
  assert.equal(info.caps.gui, false);
  assert.deepEqual(info.roots, [path.resolve(dir)]);
  assert.ok(['bash', 'powershell', 'cmd', 'sh'].includes(info.shell));
});

test('v0.3：Codex 线程、操作记录与控制台', async () => {
  const noAuth = await raw('/api/codex/threads');
  assert.equal(noAuth.status, 401);

  const consoleRes = await raw('/');
  assert.equal(consoleRes.status, 200);
  assert.match(consoleRes.headers.get('content-type') || '', /text\/html/);
  assert.match(await consoleRes.text(), /Polaris Companion/);

  const threads = await fetch(`${base}/api/codex/threads`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(threads.status, 200);
  const threadsJson = await threads.json();
  assert.ok(Array.isArray(threadsJson.threads));

  const operations = await fetch(`${base}/api/operations?limit=1`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const operationsJson = await operations.json();
  assert.equal(operationsJson.operations.length, 1);
  assert.equal(operationsJson.operations[0].action, 'threads.list');

  const events = await fetch(`${base}/api/events`, {
    headers: { Authorization: `Bearer ${TOKEN}`, 'Last-Event-ID': '0' },
  });
  assert.equal(events.status, 200);
  assert.match(events.headers.get('content-type') || '', /text\/event-stream/);
  const reader = events.body?.getReader();
  let eventChunk = '';
  while (eventChunk.length < 64) {
    const chunk = new TextDecoder().decode((await reader?.read())?.value);
    if (!chunk) break;
    eventChunk += chunk;
    if (/event: operation/.test(eventChunk)) break;
  }
  await reader?.cancel();
  assert.match(eventChunk, /event: operation/);
});

test('v0.3：Codex 线程读取指定索引并容忍损坏行', async () => {
  const codexHome = path.join(dir, '.codex-test');
  await mkdir(codexHome, { recursive: true });
  await writeFile(
    path.join(codexHome, 'session_index.jsonl'),
    [
      JSON.stringify({ id: 'old', thread_name: '旧线程', updated_at: 1 }),
      '{bad json',
      JSON.stringify({ id: 'new', thread_name: '新线程', updated_at: 2 }),
    ].join('\n') + '\n',
    'utf8',
  );
  process.env.POLARIS_TEST_CODEX_HOME = codexHome;
  try {
    const r = await fetch(`${base}/api/codex/threads`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const j = await r.json();
    assert.deepEqual(j.threads, [
      { id: 'new', title: '新线程', updatedAt: 2 },
      { id: 'old', title: '旧线程', updatedAt: 1 },
    ]);
    assert.equal(j.source, path.join(codexHome, 'session_index.jsonl'));
  } finally {
    delete process.env.POLARIS_TEST_CODEX_HOME;
  }
});

test('执行命令：输出、退出码、stderr、中文', async () => {
  const sh = WIN ? 'cmd' : 'sh';
  const r = await client.exec({ cmd: 'echo 你好OK', shell: sh });
  assert.equal(r.exitCode, 0);
  assert.ok(r.stdout.includes('你好OK'), `stdout=${JSON.stringify(r.stdout)}`);
  assert.equal(r.timedOut ?? false, false);

  const code = await client.exec({ cmd: WIN ? 'exit /b 3' : 'exit 3', shell: sh });
  assert.equal(code.exitCode, 3);

  const err = await client.exec({ cmd: WIN ? 'echo oops 1>&2' : 'echo oops 1>&2', shell: sh });
  assert.equal(err.exitCode, 0);
  assert.ok(err.stderr.includes('oops'));
});

test('执行命令：输出过长截断、超时杀进程、坏请求', { timeout: 120_000 }, async () => {
  const sh = WIN ? 'cmd' : 'sh';
  const big = await client.exec({ cmd: WIN ? 'for /L %i in (1,1,8000) do @echo 0123456789012345' : 'for i in $(seq 1 8000); do echo 0123456789012345; done', shell: sh, timeoutMs: 60_000 });
  assert.equal(big.truncated, true);
  assert.ok(big.stdout.length <= 64 * 1024 + 64, `长度 ${big.stdout.length}`);
  assert.ok(big.stdout.includes('0123456789'));

  const slow = await client.exec({ cmd: WIN ? 'ping -n 6 127.0.0.1 >nul' : 'sleep 6', shell: sh, timeoutMs: 1000 });
  assert.equal(slow.exitCode, null);
  assert.ok(slow.durationMs < 5000, `超时后应很快返回，实际 ${slow.durationMs}ms`);
  assert.match(slow.stderr, /已被终止/);

  await assert.rejects(() => client.exec({ cmd: '' }), (e) => e.code === 'bad-request' && /缺少 cmd/.test(e.message));
  await assert.rejects(() => client.exec({ cmd: 'echo x', cwd: path.join(dir, '不存在') }), /不允许|不存在/);
});

test('文件：列目录、读文本、识别二进制、按字节上限截断', async () => {
  const entries = await client.list(dir);
  const names = entries.map((e) => e.name);
  assert.ok(names.includes('hello.txt') && names.includes('bin.dat') && names.includes('子目录'));
  assert.ok(!names.includes('.git'), '点目录不打扰');
  assert.equal(entries.find((e) => e.name === '子目录').kind, 'dir');
  assert.equal(entries.find((e) => e.name === 'hello.txt').size, Buffer.byteLength('你好，世界\n'));

  const text = await client.read(path.join(dir, 'hello.txt'));
  assert.equal(text.encoding, 'utf8');
  assert.equal(text.content, '你好，世界\n');
  assert.equal(text.truncated, false);

  const bin = await client.read(path.join(dir, 'bin.dat'));
  assert.equal(bin.encoding, 'base64');
  assert.deepEqual(Buffer.from(bin.content, 'base64'), Buffer.from([0, 1, 2, 3, 0, 255]));

  const cut = await client.read(path.join(dir, 'big.txt'), 100);
  assert.equal(cut.truncated, true);
  assert.equal(cut.content.length, 100);
});

test('文件：写入（自动建目录、整体覆盖、内容逐字节一致）', async () => {
  const file = path.join(dir, '新建目录', '更深的目录', '笔记.md');
  const w = await client.write(file, '# 标题\n\n中文内容 ✨\n');
  assert.equal(w.bytes, Buffer.byteLength('# 标题\n\n中文内容 ✨\n'));
  assert.equal(await readFile(file, 'utf8'), '# 标题\n\n中文内容 ✨\n');
  await client.write(file, '覆盖后');
  assert.equal(await readFile(file, 'utf8'), '覆盖后');
  await client.write(path.join(dir, 'bin2.dat'), Buffer.from([1, 2, 3]).toString('base64'), 'base64');
  assert.deepEqual([...await readFile(path.join(dir, 'bin2.dat'))], [1, 2, 3]);
  await assert.rejects(() => client.write(path.join(dir, 'x.txt'), '***', 'base64'), (e) => e.code === 'bad-request' && /base64/.test(e.message));
});

test('沙箱：目录之外一律拒绝，包括用 .. 逃逸；目录内不存在的路径可以创建', async () => {
  const outside = WIN ? 'C:\\Windows\\win.ini' : '/etc/hosts';
  await assert.rejects(() => client.read(outside), (e) => e.code === 'forbidden');
  await assert.rejects(() => client.list(path.join(dir, '..', '..')), (e) => e.code === 'forbidden');
  await assert.rejects(() => client.write(path.join(dir, '..', '逃逸.txt'), 'x'), (e) => e.code === 'forbidden');
  const okPath = await resolveInside(c.roots, path.join(dir, 'a', 'b', 'c.txt'));
  assert.equal(okPath, path.join(dir, 'a', 'b', 'c.txt'));
  await assert.rejects(() => resolveInside(c.roots, outside), (e) => e.code === 'outside-roots');
  assert.equal(isInside(path.resolve(dir), path.join(dir, 'x')), true);
  assert.equal(isInside(path.resolve(dir), path.resolve(dir) + 'x'), false);
});

test('开关：关闭执行/写入/截屏后明确拒绝；浏览器预检放行', async () => {
  await assert.rejects(() => client.screenshot(), (e) => e.code === 'forbidden' && /截屏/.test(e.message));
  const pre = await raw('/api/ping', { method: 'OPTIONS' });
  assert.ok(pre.status === 204 || pre.status === 200);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');

  const off = await createCompanion({ token: TOKEN, allow: [dir], port: 0, host: '127.0.0.1', exec: false, write: false });
  const a = await off.start();
  const url = `http://127.0.0.1:${a.port}`;
  try {
    const h = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const e = await fetch(`${url}/api/exec`, { method: 'POST', headers: h, body: JSON.stringify({ cmd: 'echo x' }) });
    assert.equal(e.status, 403);
    assert.match((await e.json()).message, /关闭了远程执行命令/);
    const w = await fetch(`${url}/api/fs/write`, { method: 'POST', headers: h, body: JSON.stringify({ path: path.join(dir, 'no.txt'), content: 'x' }) });
    assert.equal(w.status, 403);
    const ping = await (await fetch(`${url}/api/ping`, { headers: h })).json();
    assert.deepEqual(ping.caps, {
      exec: false,
      read: true,
      write: false,
      edit: false,
      search: true,
      git: true,
      jobs: false,
      screenshot: false,
      gui: false,
    });
  } finally {
    await off.stop();
  }
});

test('并发上限与失败限流；参数校验', async () => {
  const b = await createCompanion({ token: TOKEN, allow: [dir], port: 0, host: '127.0.0.1', name: '并发' });
  const a = await b.start();
  const url = `http://127.0.0.1:${a.port}`;
  try {
    const h = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const cmd = WIN ? 'ping -n 3 127.0.0.1 >nul' : 'sleep 2';
    const rs = await Promise.all(Array.from({ length: 7 }, () => fetch(`${url}/api/exec`, { method: 'POST', headers: h, body: JSON.stringify({ cmd }) })));
    const codes = rs.map((r) => r.status);
    assert.equal(codes.filter((x) => x === 200).length, 4);
    assert.equal(codes.filter((x) => x === 429).length, 3);
    assert.equal((await rs[codes.indexOf(429)].json()).error, 'busy');
    const bad = await fetch(`${url}/api/exec`, { method: 'POST', headers: h, body: '{不是json' });
    assert.equal(bad.status, 400);
  } finally {
    await b.stop();
  }

  const t = await createCompanion({ token: TOKEN, allow: [dir], port: 0, host: '127.0.0.1' });
  const ta = await t.start();
  try {
    for (let i = 0; i < 11; i++) await fetch(`http://127.0.0.1:${ta.port}/api/ping`);
    const last = await fetch(`http://127.0.0.1:${ta.port}/api/ping`);
    assert.equal(last.status, 429);
  } finally {
    await t.stop();
  }

  assert.equal(parseArgs([]).port, 7797);
  assert.equal(parseArgs(['--no-exec']).exec, false);
  assert.throws(() => parseArgs(['--port', 'x']), /port/);
  assert.throws(() => parseArgs(['--token', '短']), /token/);
  assert.throws(() => parseArgs(['--shell', 'fish']), /shell/);
  assert.throws(() => parseArgs(['--nope']), /不认识的参数/);
  assert.throws(() => parseArgs(['--allow']), /缺少值/);
  assert.equal(validateToken('abc12345_-xz'), true);
  assert.equal(validateToken('含空格 的token'), false);
  await assert.rejects(() => createCompanion({ token: 'short', port: 0 }), /令牌/);
});

test('连接器：没配置、连不上、地址不合法时给出明确的中文原因', async () => {
  const none = createComputerClient(() => null, relay);
  await assert.rejects(() => none.exec({ cmd: 'dir' }), (e) => e.code === 'no-config' && /还没有连接电脑/.test(e.message) && /伴生服务/.test(e.message));
  const dead = createComputerClient(() => ({ baseUrl: 'http://127.0.0.1:9', token: 'x' }), relay);
  await assert.rejects(() => dead.ping(), (e) => e.code === 'network' && /连不上电脑/.test(e.message));
  const gone = createComputerClient(() => ({ baseUrl: 'http://127.0.0.1:9', token: 'x' }), () => Promise.reject(new Error('网络请求失败')));
  await assert.rejects(() => gone.list('C:/'), (e) => e.code === 'network');
  assert.equal(validateComputerAddress('http://192.168.1.8:7797'), null);
  assert.match(validateComputerAddress(''), /填写/);
  assert.match(validateComputerAddress('192.168.1.8:7797'), /http/);
});

// ---------- v0.8 一次性配对码 ----------

test('配对码：正确换长期令牌、单次使用、错误码被拒', async () => {
  const code = c.makePairCode();
  assert.match(code, /^\d{6}$/);
  // 错码先试：拒绝且不消耗
  const bad = await raw('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '000000' }) });
  assert.equal(bad.status, 403);
  // 正码：换回长期令牌
  const ok = await raw('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.equal(j.ok, true);
  assert.equal(j.token, TOKEN);
  assert.equal(j.info.name, '测试机');
  // 单次使用：同一码再用要被拒
  const reuse = await raw('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  assert.equal(reuse.status, 403);
  // 换来的令牌能直接 ping
  const ping = await raw('/api/ping', { headers: { Authorization: `Bearer ${j.token}` } });
  assert.equal(ping.status, 200);
});

test('配对码：非 6 位数字直接 400，不碰配对码状态', async () => {
  const code = c.makePairCode();
  const bad = await raw('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'abc' }) });
  assert.equal(bad.status, 400);
  const ok = await raw('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  assert.equal(ok.status, 200, '坏输入不消耗配对码');
});

test('currentPairCode：用掉/未生成返回 null，未用返回码', async () => {
  assert.equal(c.currentPairCode(), null, '上一轮用掉的码不再是当前码');
  const code = c.makePairCode();
  assert.equal(c.currentPairCode(), code);
});

test('配对码防爆破：错码计入限流，5 次失败作废本码', async () => {
  const code = c.makePairCode();
  const wrong = code === '000000' ? '111111' : '000000';
  const post = (body) => raw('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  // 前 5 次错码：每次都被拒；IP 限流闸门（10 次/分）可能先到——403/429 都算被拒
  let rejected403 = 0;
  for (let i = 1; i <= 5; i++) {
    const r = await post({ code: wrong });
    assert.ok(r.status === 403 || r.status === 429, `第 ${i} 次错码应被拒（实际 ${r.status}）`);
    if (r.status === 403) rejected403 += 1;
  }
  // 若 5 次都是 403（未触限流），本码必然已作废：正确的码也不行了
  if (rejected403 === 5) {
    const dead = await post({ code });
    assert.ok(dead.status === 403 || dead.status === 429);
    if (dead.status === 403) assert.match((await dead.json()).message, /作废|不正确/);
  }
});

test('配对码防爆破：连续错码触达 IP 限流（429）', async () => {
  const post = (body) => raw('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  // 前面的测试已累计多次失败；持续错码最终必然撞上 10 次/分钟闸门
  let sawThrottle = false;
  for (let i = 0; i < 12; i++) {
    const r = await post({ code: '999999' });
    if (r.status === 429) {
      assert.match((await r.json()).message, /尝试次数过多/);
      sawThrottle = true;
      break;
    }
    assert.equal(r.status, 403);
  }
  assert.ok(sawThrottle, '连续错码必须在限流闸门内被拦下');
});
