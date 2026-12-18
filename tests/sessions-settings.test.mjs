import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  MemoryRepo,
  buildContext,
  contentToText,
  createSession,
  hasImages,
  titleFrom,
  toMeta,
} from '../src/core/sessions.ts';
import { DEFAULT_SETTINGS, capEnabled, loadSettings, newProvider, normalizeSettings, saveSettings, validateProvider, SETTINGS_KEY } from '../src/core/settings.ts';
import { buildSystemPrompt, formatNow } from '../src/core/prompt.ts';

// ---------------- 会话仓储 ----------------

test('内存仓储：增删改查与排序', async () => {
  const repo = new MemoryRepo();
  const a = createSession('甲');
  a.updatedAt = 1000;
  a.messages.push({ id: 'm1', role: 'user', at: 1, content: '第一句话比较长预览预览预览预览预览预览预览预览预览预览预览预览预览预览预览预览预览预览' });
  const b = createSession('乙');
  b.updatedAt = 2000;
  await repo.put(a);
  await repo.put(b);
  const list = await repo.list();
  assert.deepEqual(
    list.map((x) => x.title),
    ['乙', '甲'],
  );
  assert.equal(list[1].count, 1);
  assert.ok(list[1].preview.length <= 80);
  assert.equal((await repo.get(a.id))?.title, '甲');
  await repo.remove(a.id);
  assert.equal(await repo.get(a.id), null);
  await repo.clear();
  assert.equal((await repo.list()).length, 0);
});

test('标题与文本视图', () => {
  assert.equal(titleFrom('帮我看看这个东西怎么回事'), '帮我看看这个东西怎么回事');
  assert.equal(titleFrom('x'.repeat(40)), 'x'.repeat(24) + '…');
  assert.equal(titleFrom([{ type: 'image', mime: 'image/jpeg', data: '', name: '猫.jpg' }]), '[图片 猫.jpg]');
  assert.equal(
    contentToText([{ type: 'text', text: '看图' }, { type: 'file', name: 'a.txt', mime: 'text/plain', size: 3 }, { type: 'image', mime: 'image/png', data: '' }]),
    '看图 [文件 a.txt] [图片]',
  );
  assert.equal(hasImages('纯文本'), false);
  assert.equal(hasImages([{ type: 'image', mime: 'image/png', data: 'x' }]), true);
  assert.equal(toMeta(createSession('空')).preview, '');
});

test('上下文：系统提示、工具调用链回放、附件转文本', () => {
  const msgs = [
    { id: 'u1', role: 'user', at: 1, content: '读剪贴板' },
    {
      id: 'a1',
      role: 'assistant',
      at: 2,
      content: '剪贴板是空的。',
      tools: [
        { id: 'c1', name: 'clipboard_read', args: {}, status: 'done', result: '（空）' },
        { id: 'c2', name: 'clipboard_read', args: {}, status: 'running' },
      ],
    },
    {
      id: 'u2',
      role: 'user',
      at: 3,
      content: [
        { type: 'text', text: '看看附件' },
        { type: 'image', mime: 'image/jpeg', data: 'AAAA', name: 'a.jpg' },
        { type: 'file', name: 'note.txt', mime: 'text/plain', size: 5, text: 'hello' },
        { type: 'file', name: 'bin.dat', mime: 'application/octet-stream', size: 9 },
      ],
    },
  ];
  const ctx = buildContext(msgs, { system: '系统提示' });
  assert.equal(ctx[0].role, 'system');
  assert.equal(ctx[1].role, 'user');
  assert.equal(ctx[2].role, 'assistant');
  assert.deepEqual(
    ctx[2].tool_calls.map((t) => t.id),
    ['c1'],
    '未完成的调用不回放',
  );
  assert.deepEqual(ctx[3], { role: 'tool', tool_call_id: 'c1', content: '（空）' });
  assert.equal(ctx[4].role, 'user');
  const parts = ctx[4].content;
  assert.equal(parts[1].image_url.url, 'data:image/jpeg;base64,AAAA');
  assert.ok(parts[2].text.includes('hello') && parts[2].text.includes('note.txt'));
  assert.ok(parts[3].text.includes('未读取内容'));
});

test('上下文：超预算时从一条用户消息处截断，较早的图片换成文字占位', () => {
  const msgs = [];
  for (let i = 0; i < 12; i++) {
    msgs.push({ id: `u${i}`, role: 'user', at: i, content: [{ type: 'text', text: `第${i}问 ${'字'.repeat(300)}` }, { type: 'image', mime: 'image/png', data: 'I'.repeat(400) }] });
    msgs.push({ id: `a${i}`, role: 'assistant', at: i, content: `第${i}答 ${'答'.repeat(300)}` });
  }
  const full = buildContext(msgs, { system: '', imageTurns: 2 });
  assert.equal(full[0].role, 'user', '没有系统提示时不带 system 消息');
  const imagesKept = full.filter((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')).length;
  assert.equal(imagesKept, 2, '只有最近两条带图消息保留图片');
  assert.ok(JSON.stringify(full).includes('已省略'));

  const small = buildContext(msgs, { system: 's', maxChars: 3000 });
  assert.equal(small[0].role, 'system');
  assert.equal(small[1].role, 'user', '截断后的起点必须是用户消息');
  assert.ok(small.length < full.length);
  // 截断点之后不能出现落单的 tool/assistant 消息
  for (let i = 1; i < small.length; i++) if (small[i].role === 'tool') assert.equal(small[i - 1].role === 'assistant' || small[i - 1].role === 'tool', true);
});

test('上下文：出错且没有内容的助手消息不回放', () => {
  const ctx = buildContext(
    [
      { id: 'u', role: 'user', at: 1, content: '在吗' },
      { id: 'a', role: 'assistant', at: 2, content: '', error: '网络断了', stopped: 'error' },
      { id: 'u2', role: 'user', at: 3, content: '再试一次' },
    ],
    { system: '' },
  );
  assert.deepEqual(
    ctx.map((m) => m.role),
    ['user', 'user'],
  );
});

// ---------------- 设置 ----------------

const memKv = () => {
  const m = new Map();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), remove: (k) => m.delete(k), map: m };
};

test('设置：缺省值与容错归一化', () => {
  const s = normalizeSettings(null);
  assert.equal(s.maxSteps, 12);
  assert.equal(s.providers.length, 0);
  assert.equal(s.systemPrompt, DEFAULT_SETTINGS.systemPrompt);
  assert.equal(s.computer.askFirst, true);

  const n = normalizeSettings({
    providers: [{ baseUrl: ' https://a/v1 ', model: ' gpt ', models: ['x', 3, ''], vision: 'yes' }, null, 'junk'],
    activeProvider: '不存在',
    maxSteps: 999,
    contextChars: 1,
    caps: { clipboard: false, notify: true, bad: 'x' },
    computer: { baseUrl: 'http://192.168.1.8:7797', token: 42 },
  });
  assert.equal(n.providers.length, 1);
  assert.equal(n.providers[0].baseUrl, 'https://a/v1');
  assert.equal(n.providers[0].model, 'gpt');
  assert.deepEqual(n.providers[0].models, ['x']);
  assert.equal(n.providers[0].vision, false);
  assert.equal(n.activeProvider, null);
  assert.equal(n.maxSteps, 60);
  assert.equal(n.contextChars, 8000);
  assert.deepEqual(n.caps, { clipboard: false, notify: true, bad: true });
  assert.equal(n.computer.token, '');
});

test('设置：存取往返、损坏数据回退、能力开关默认开', () => {
  const kv = memKv();
  const s = normalizeSettings({ providers: [{ id: 'p1', name: '测试', baseUrl: 'http://x/v1', model: 'm' }], activeProvider: 'p1', caps: { clipboard: false } });
  saveSettings(kv, s);
  const back = loadSettings(kv);
  assert.equal(back.activeProvider, 'p1');
  assert.equal(back.providers[0].name, '测试');
  assert.equal(capEnabled(back, 'clipboard'), false);
  assert.equal(capEnabled(back, 'notify'), true);
  kv.set(SETTINGS_KEY, '{坏掉的');
  assert.equal(loadSettings(kv).providers.length, 0);
});

test('模型服务校验', () => {
  assert.match(validateProvider(newProvider()), /接口地址/);
  assert.match(validateProvider(newProvider({ baseUrl: 'http://a/v1' })), /模型名称/);
  assert.equal(validateProvider(newProvider({ baseUrl: 'http://a/v1', model: 'gpt' })), null);
  const p = newProvider();
  assert.match(p.id, /^p_/);
});

// ---------------- 系统提示词 ----------------

test('系统提示词：包含时间、设备、能力清单与电脑连接状态', () => {
  const s = normalizeSettings({ systemPrompt: '自定义提示词' });
  const base = { now: new Date('2026-12-12T16:00:00Z'), device: { platform: 'android', brand: 'Xiaomi', model: '2210', os: 'Android 15', app: '0.1.0' }, caps: ['剪贴板', '通知'] };
  const off = buildSystemPrompt(s, { ...base, computer: null, memory: [] });
  assert.ok(off.startsWith('自定义提示词'));
  assert.ok(off.includes('Xiaomi 2210'));
  assert.ok(off.includes('可用能力：剪贴板、通知'));
  assert.ok(off.includes('电脑：未连接'));
  assert.ok(formatNow(base.now).includes('UTC'));

  const on = buildSystemPrompt(s, {
    ...base,
    computer: { name: 'DESKTOP', os: 'Windows 10', version: '0.1.0', shell: 'bash', caps: { exec: true, read: true, write: false, screenshot: true }, roots: [] },
    memory: ['喜欢简短回答'],
  });
  assert.ok(on.includes('已连接「DESKTOP」'));
  assert.ok(on.includes('执行命令、读取文件、截屏'));
  assert.ok(!on.includes('写入文件'));
  assert.ok(on.includes('- 喜欢简短回答'));
});

// ---------------- 一个最小的流式服务：验证中继形态的传输可用 ----------------

test('传输层可以是任意函数：经中继转发时流式内容不变', async () => {
  const srv = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"中继正常"}}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const { chat } = await import('../src/core/providers/openai.ts');
    let relayed = 0;
    const r = await chat({ baseUrl: 'http://model/v1', model: 'm' }, async (req) => {
      relayed++;
      const res = await fetch(`http://127.0.0.1:${srv.address().port}/~relay`, { method: 'POST', body: req.body });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }, [{ role: 'user', content: 'x' }]);
    assert.equal(r.text, '中继正常');
    assert.equal(relayed, 1);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    await new Promise((r) => setTimeout(r, 300));
  }
});
