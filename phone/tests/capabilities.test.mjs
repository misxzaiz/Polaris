import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCapabilities, makeApprovalPolicy, bytesToBase64, timezoneLabel } from '../src/core/capabilities.ts';
import { BridgeError } from '../src/core/bridge.ts';
import { ComputerError, createComputerClient } from '../src/core/computer.ts';
import { DEFAULT_SETTINGS, normalizeSettings } from '../src/core/settings.ts';

function setup({ native = {}, relay, computer, settings } = {}) {
  const calls = [];
  const bridge = {
    kind: 'shell',
    device: async () => ({ platform: 'android', brand: 'Xiaomi', model: '24117', os: 'Android 15', app: '0.1.0' }),
    native: async (action, args) => {
      calls.push({ action, args });
      const impl = native[action];
      if (!impl) throw new BridgeError('unsupported', `桌面环境不支持「${action}」`);
      return impl(args ?? {});
    },
    relay: relay ?? (async () => { throw new Error('不应调用网络'); }),
    events: async () => [],
  };
  const s = normalizeSettings(settings ?? null);
  const caps = buildCapabilities({ bridge, settings: () => s, computer });
  const tool = (name) => {
    const t = caps.flatMap((c) => c.tools).find((x) => x.name === name);
    assert.ok(t, `存在工具 ${name}`);
    return t;
  };
  return { caps, tool, calls, bridge, settings: s };
}

test('能力清单：手机能力与电脑并列登记，电脑没有任何特殊地位', () => {
  const { caps } = setup();
  assert.deepEqual(
    caps.map((c) => c.id),
    ['clipboard', 'notify', 'device', 'location', 'voice', 'web', 'time', 'computer'],
  );
  for (const c of caps) for (const t of c.tools) {
    assert.equal(t.capability, c.id);
    assert.ok(t.label && t.description, `${t.name} 要有中文名与说明`);
    assert.ok(t.run instanceof Function);
  }
});

test('剪贴板：读写都走桥，写入必须带文本', async () => {
  const { tool, calls } = setup({ native: { 'clipboard.read': () => ({ text: '  复制的内容  ' }), 'clipboard.write': () => ({}) } });
  assert.equal(await tool('clipboard_read').run({}), '剪贴板内容：\n复制的内容');
  assert.equal(await tool('clipboard_write').run({ text: '新内容' }), '已写入剪贴板（3 字）。');
  assert.deepEqual(calls[1], { action: 'clipboard.write', args: { text: '新内容' } });
  await assert.rejects(() => tool('clipboard_write').run({}), /缺少参数：要写入的文字/);
  const empty = setup({ native: { 'clipboard.read': () => ({ text: '   ' }) } });
  assert.match(await empty.tool('clipboard_read').run({}), /剪贴板是空的/);
});

test('通知：第一次缺权限时自动申请并重试；用户不给权限则如实报错', async () => {
  let n = 0;
  const granted = setup({
    native: {
      notify: () => { if (++n === 1) throw new BridgeError('permission', '需要通知权限'); return {}; },
      'permission.request': () => ({ granted: true }),
    },
  });
  assert.equal(await granted.tool('notify').run({ title: '提醒', text: '完成了' }), '通知已发出。');
  assert.equal(n, 2);
  assert.deepEqual(granted.calls.map((c) => c.action), ['notify', 'permission.request', 'notify']);

  const denied = setup({
    native: {
      notify: () => {
        throw new BridgeError('permission', '需要通知权限');
      },
      'permission.request': () => ({ granted: false }),
    },
  });
  await assert.rejects(() => denied.tool('notify').run({ text: 'x' }), /没有授予通知权限/);
  await assert.rejects(() => setup().tool('notify').run({}), /缺少参数：通知内容/);
});

test('设备：信息、震动时长钳制、链接协议白名单', async () => {
  const { tool, calls } = setup({ native: { vibrate: () => ({}), 'open.url': () => ({}) } });
  assert.equal(await tool('device_info').run({}), '平台：android；品牌：Xiaomi；型号：24117；系统：Android 15；App 版本：0.1.0');
  await tool('vibrate').run({ ms: 99999 });
  await tool('vibrate').run({});
  assert.deepEqual(calls.map((c) => c.args.ms), [2000, 200]);
  await tool('open_url').run({ url: 'https://example.com' });
  await assert.rejects(() => tool('open_url').run({ url: 'javascript:alert(1)' }), /只支持/);
  await tool('open_url').run({ url: 'mailto:a@b.c' });
});

test('定位：坐标以文字给出', async () => {
  const { tool } = setup({ native: { 'location.get': () => ({ latitude: 22.5, longitude: 113.9, accuracy: 12.4 }) } });
  assert.equal(await tool('location_get').run({}), '当前位置：纬度 22.5，经度 113.9（精度约 12 米）。坐标是 WGS-84。');
});

test('读取网页：HTML 抽成正文并带标题；非 HTML 原样返回；错误有原因', async () => {
  const pages = {
    'https://a.test/post': () => new Response('<title>文章标题</title><p>第一段</p><script>var x=1</script><p>第二段</p>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
    'https://a.test/api': () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }),
    'https://a.test/404': () => new Response('nope', { status: 404 }),
    'https://a.test/down': () => Promise.reject(new BridgeError('network', '网络请求失败：连接被拒绝')),
  };
  const { tool } = setup({ relay: async (req) => pages[req.url](), });
  const html = await tool('web_fetch').run({ url: 'https://a.test/post' });
  assert.equal(html, '《文章标题》\n第一段\n第二段');
  assert.equal(await tool('web_fetch').run({ url: 'https://a.test/api' }), '{"ok":true}');
  await assert.rejects(() => tool('web_fetch').run({ url: 'https://a.test/404' }), /网页返回了 404/);
  await assert.rejects(() => tool('web_fetch').run({ url: 'https://a.test/down' }), /打不开这个网页：网络请求失败/);
  await assert.rejects(() => tool('web_fetch').run({ url: 'ftp://x' }), /只支持 http/);
  await assert.rejects(() => tool('web_fetch').run({}), /缺少参数：网址/);
});

test('时间：给出带时区的当前时间', async () => {
  const out = await setup().tool('time_now').run({});
  assert.ok(out.includes(String(new Date().getFullYear())));
  assert.ok(timezoneLabel(new Date(2026, 0, 1)).includes('UTC'));
});

function fakeComputer(over = {}) {
  return {
    ping: async () => ({ name: 'DESKTOP', os: 'Windows 11', version: '0.1.0', shell: 'bash', caps: { exec: true, read: true, write: true, screenshot: true }, roots: ['D:\\work'] }),
    exec: async (o) => ({ exitCode: 0, stdout: `ran ${o.cmd}`, stderr: '', truncated: false, durationMs: 1234 }),
    list: async (p) => [{ name: 'src', path: `${p}\\src`, kind: 'dir', size: 0, modified: 0 }, { name: 'a.txt', path: `${p}\\a.txt`, kind: 'file', size: 12, modified: 0 }],
    read: async (p) => ({ path: p, encoding: 'utf8', content: '文件正文', size: 4, truncated: false }),
    write: async (p) => ({ path: p, bytes: 9 }),
    screenshot: async () => new Response(new Uint8Array([255, 216, 255, 224, 0, 16]), { headers: { 'content-type': 'image/jpeg' } }).blob(),
    ...over,
  };
}

const connected = { computer: { baseUrl: 'http://192.168.1.8:7797', token: 'tokentokentoken' } };

test('电脑工具：执行、目录、读取、写入都把结果整理成文字', async () => {
  const seen = [];
  const { tool } = setup({ settings: connected, computer: fakeComputer({
    exec: async (o) => { seen.push(o); return { exitCode: 1, stdout: 'out', stderr: 'err', truncated: true, durationMs: 2500 }; },
    write: async (p, c) => { seen.push([p, c]); return { path: p, bytes: c.length }; },
  }) });
  assert.equal(await tool('computer_exec').run({ cmd: 'dir', cwd: 'D:\\x', shell: 'powershell' }), '退出码 1，耗时 2.5 秒（输出过长已截断）\nout\n【stderr】\nerr');
  assert.deepEqual(seen[0], { cmd: 'dir', cwd: 'D:\\x', shell: 'powershell' });
  assert.equal(await tool('computer_list').run({ path: 'D:\\work' }), '目录  src\n文件  a.txt  （12 字节）');
  assert.equal(await tool('computer_read').run({ path: 'D:\\work\\a.txt' }), '文件 D:\\work\\a.txt（4 字节）：\n文件正文');
  assert.equal(await tool('computer_write').run({ path: 'D:\\work\\n.txt', content: '内容' }), '已写入 D:\\work\\n.txt（2 字节）。');
  await assert.rejects(() => tool('computer_exec').run({}), /缺少参数：命令/);
});

test('电脑工具：二进制文件如实说明，截屏带回图片，失败原因原样给模型', async () => {
  const { tool } = setup({ settings: connected, computer: fakeComputer({
    read: async (p) => ({ path: p, encoding: 'base64', content: 'AAAA', size: 500, truncated: false }),
  }) });
  assert.match(await tool('computer_read').run({ path: 'x.bin' }), /二进制文件（500 字节）/);

  const shot = await setup({ settings: connected, computer: fakeComputer() }).tool('computer_screenshot').run({});
  assert.equal(shot.image.mime, 'image/jpeg');
  assert.equal(shot.image.data, Buffer.from([255, 216, 255, 224, 0, 16]).toString('base64'));
  assert.match(shot.text, /已取得电脑屏幕截图/);
  assert.equal(bytesToBase64(new Uint8Array([65, 66])), 'QUI=');

  const dead = setup({ settings: connected, computer: fakeComputer({ exec: async () => { throw new ComputerError('network', '连不上电脑。'); } }) });
  await assert.rejects(() => dead.tool('computer_exec').run({ cmd: 'x' }), /连不上电脑/);
  const off = setup({ computer: createComputerClient(() => null, async () => { throw new Error('不应联网'); }) });
  await assert.rejects(() => off.tool('computer_list').run({ path: 'C:\\' }), /还没有连接电脑[\s\S]*伴生服务/);
});

test('电脑能力状态：未配置 / 已连接 / 连不上，三种情况互不混淆；连不上时说明原因', async () => {
  const capOf = (s) => s.caps.find((c) => c.id === 'computer');
  const off = setup();
  assert.deepEqual(await capOf(off).status(), { available: false, detail: '未连接' });
  const on = setup({ settings: connected, computer: fakeComputer() });
  const st = await capOf(on).status();
  assert.equal(st.available, true);
  assert.equal(st.detail, '已连接 DESKTOP · Windows 11');
  assert.equal(st.info.name, 'DESKTOP');
  // 电脑没回应、令牌不对、连不到地址：都算「连不上」，但原因要分别说清楚，用户才知道该查什么
  const silent = await capOf(setup({ settings: connected, computer: fakeComputer({ ping: () => new Promise(() => {}) }) })).status();
  assert.equal(silent.available, false);
  assert.equal(silent.detail, '连不上');
  assert.match(silent.reason, /没有及时回应/);
  const why = async (computer) => capOf(setup({ settings: connected, computer })).status();
  assert.match((await why(fakeComputer({ ping: async () => { throw new ComputerError('auth', '电脑拒绝了连接：令牌不正确。'); } }))).reason, /令牌不正确/);
  assert.match((await why(fakeComputer({ ping: async () => { throw new ComputerError('network', '连不上电脑（连接被拒绝）。请检查…'); } }))).reason, /连接被拒绝/);
});

test('审批策略：默认只有「在电脑上改变状态」的操作需要用户确认', async () => {
  const ask = makeApprovalPolicy(() => normalizeSettings(connected));
  const never = makeApprovalPolicy(() => normalizeSettings({ ...connected, computer: { ...connected.computer, askFirst: false } }));
  const { tool } = setup({ settings: connected, computer: fakeComputer() });
  assert.equal(ask(tool('computer_exec'), {}), true);
  assert.equal(ask(tool('computer_write'), {}), true);
  assert.equal(ask(tool('computer_read'), {}), false);
  assert.equal(ask(tool('computer_screenshot'), {}), false);
  assert.equal(ask(tool('clipboard_write'), {}), false);
  assert.equal(ask(tool('notify'), {}), false);
  assert.equal(never(tool('computer_exec'), {}), false);
  assert.equal(DEFAULT_SETTINGS.computer.askFirst, true);
});
