/**
 * M0 spike 定向测试（dev-testing 纪律：定向子集，不全量）：
 *   node polaris-mobile/tests/mini-loop.test.mjs
 *
 * 覆盖 S-a/S-b 的核心逻辑（Node 环境、零外部依赖、本地 mock 传输）：
 *   1. SSE 解析：分块/跨块/残留/[DONE]/错误事件（feedSSEBuffer + sseDataChunks）
 *   2. mini agent-loop：流式文本、工具调用聚合、工具执行回填、多轮、上限、错误传递
 * 传输注入设计使得桥/真机验证可复用同一 loop（S-c 在真机 WebView 验）。
 */
import assert from 'node:assert/strict';
import { feedSSEBuffer, sseDataChunks } from '../mini/sse.mjs';
import { miniAgent, aggregateToolCalls } from '../mini/loop.mjs';

let passed = 0, failed = 0;
function t(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e) => { failed++; console.error(`  ✗ ${name}\n    ${e.message}`); });
}

console.log('== SSE 解析 ==');

await t('分块切割：一个 chunk 内多个事件', () => {
  const { events, rest } = feedSSEBuffer('', 'data: a\n\ndata: b\n\n');
  assert.deepEqual(events, ['a', 'b']);
  assert.equal(rest, '');
});

await t('跨块拼接：事件被 chunk 边界劈开', () => {
  const r1 = feedSSEBuffer('', 'data: he');
  assert.deepEqual(r1.events, []);
  const r2 = feedSSEBuffer(r1.rest, 'llo\n\ndata: x\n');
  assert.deepEqual(r2.events, ['hello']);
  assert.equal(r2.rest, 'data: x\n');
});

await t('多行 data 聚合 + CRLF 归一化', () => {
  const { events } = feedSSEBuffer('', 'data: l1\r\ndata: l2\r\n\r\n');
  assert.deepEqual(events, ['l1\nl2']);
});

await t('流末尾残留（无空行收尾）也能吐出', async () => {
  const gen = sseDataChunks((async function* () { yield 'data: tail'; })());
  const out = [];
  for await (const e of gen) out.push(e);
  assert.deepEqual(out, ['tail']);
});

await t('async iterable 字节块（Uint8Array）→ 事件', async () => {
  const enc = new TextEncoder();
  const gen = sseDataChunks((async function* () {
    yield enc.encode('data: {"a":1}\n\n');
    yield enc.encode('data: [DONE]\n\n');
  })());
  const out = [];
  for await (const e of gen) out.push(e);
  assert.deepEqual(out, ['{"a":1}', '[DONE]']);
});

console.log('== tool_calls 聚合 ==');

await t('增量分片聚合为完整 tool_calls', () => {
  const calls = aggregateToolCalls([
    { index: 0, id: 'c1', name: 'clipboard.read', argsFragment: '' },
    { index: 0, id: null, name: null, argsFragment: '{"ac' },
    { index: 0, id: null, name: null, argsFragment: 'tion":"read"}' },
    { index: 1, id: 'c2', name: 'notify', argsFragment: '{"title":"hi"}' },
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, 'c1');
  assert.equal(calls[0].function.name, 'clipboard.read');
  assert.equal(calls[0].function.arguments, '{"action":"read"}');
  assert.equal(calls[1].function.name, 'notify');
});

console.log('== mini agent-loop（mock 传输）==');

/** mock 传输工厂：按脚本顺序回放 SSE 字节流 */
function mockCallModel(rounds) {
  let i = 0;
  return (body) => {
    const script = rounds[Math.min(i++, rounds.length - 1)];
    if (script instanceof Error) return Promise.reject(script);
    return Promise.resolve({
      stream: (async function* () { for (const c of script) yield c; })(),
    });
  };
}
const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const delta = (content) => sse({ choices: [{ delta: { content } }] });
const toolDelta = (tc) => sse({ choices: [{ delta: { tool_calls: [tc] } }] });
const finish = (reason) => sse({ choices: [{ delta: {}, finish_reason: reason }] });

await t('纯文本流式：text 事件序列 + 最终消息', async () => {
  const events = [];
  const r = await miniAgent({
    model: 'mock',
    messages: [{ role: 'user', content: 'hi' }],
    callModel: mockCallModel([[delta('你好'), delta('，'), delta('哥'), finish('stop'), 'data: [DONE]\n\n']]),
    onEvent: (e) => events.push(e),
  });
  assert.ok(r.ok);
  assert.equal(r.text, '你好，哥');
  assert.deepEqual(events.map((e) => e.type), ['text', 'text', 'text', 'finish', 'done']);
});

await t('工具链：调用手机工具 → 结果回填 → 第二轮收口', async () => {
  const tool = {
    name: 'clipboard.read',
    description: '读手机剪贴板',
    parameters: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
    invoke: async (args) => (args.action === 'read' ? { ok: true, text: '澳门大巴票 33.6元' } : { ok: false, error: 'unknown action' }),
  };
  const rounds = [
    // 第一轮：模型发起工具调用
    [toolDelta({ index: 0, id: 'c1', function: { name: 'clipboard.read', arguments: '{"ac' } }),
     toolDelta({ index: 0, function: { arguments: 'tion":"read"}' } }),
     finish('tool_calls'), 'data: [DONE]\n\n'],
    // 第二轮：基于工具结果回答
    [delta('剪贴板里是：澳门大巴票 33.6元'), finish('stop'), 'data: [DONE]\n\n'],
  ];
  const events = [];
  const r = await miniAgent({
    model: 'mock',
    messages: [{ role: 'user', content: '看看我剪贴板' }],
    tools: [tool],
    callModel: mockCallModel(rounds),
    onEvent: (e) => events.push(e),
  });
  assert.ok(r.ok);
  assert.equal(r.text, '剪贴板里是：澳门大巴票 33.6元');
  const msgs = r.messages;
  // 消息序列：user → assistant(tool_calls) → tool → assistant(final)
  assert.equal(msgs.length, 4);
  assert.equal(msgs[1].tool_calls[0].function.name, 'clipboard.read');
  assert.equal(msgs[2].role, 'tool');
  assert.ok(msgs[2].content.includes('澳门大巴票'));
  // 工具确实被执行且事件可见（D7 可感知）
  const starts = events.filter((e) => e.type === 'tool_start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].name, 'clipboard.read');
});

await t('工具执行抛错 → 错误如实回填，模型下一轮自行解释', async () => {
  const tool = {
    name: 'album.pick', description: '选相册图', parameters: { type: 'object', properties: {} },
    invoke: async () => { throw new Error('用户拒绝了相册权限'); },
  };
  const rounds = [
    [toolDelta({ index: 0, id: 'c9', function: { name: 'album.pick', arguments: '{}' } }), finish('tool_calls'), 'data: [DONE]\n\n'],
    [delta('读取相册失败：用户拒绝了相册权限。'), finish('stop'), 'data: [DONE]\n\n'],
  ];
  const r = await miniAgent({
    model: 'mock', messages: [{ role: 'user', content: '看图' }],
    tools: [tool], callModel: mockCallModel(rounds),
  });
  assert.ok(r.ok);
  assert.ok(r.messages[2].content.includes('用户拒绝了相册权限'));
});

await t('未知工具名 → 错误回填不崩', async () => {
  const rounds = [
    [toolDelta({ index: 0, id: 'cX', function: { name: 'nope', arguments: '{}' } }), finish('tool_calls'), 'data: [DONE]\n\n'],
    [delta('我没有那个工具哦'), finish('stop'), 'data: [DONE]\n\n'],
  ];
  const r = await miniAgent({
    model: 'mock', messages: [{ role: 'user', content: 'x' }],
    tools: [], callModel: mockCallModel(rounds),
  });
  assert.ok(r.ok);
  assert.ok(r.messages[2].content.includes('unknown tool'));
});

await t('流内 error 事件 → ok:false 透出', async () => {
  const r = await miniAgent({
    model: 'mock', messages: [{ role: 'user', content: 'x' }],
    callModel: mockCallModel([[sse({ error: { message: 'insufficient credits' } })]]),
  });
  assert.ok(!r.ok);
  assert.ok(r.error.includes('insufficient credits'));
});

await t('死循环工具 → maxSteps 兜底退出', async () => {
  const tool = {
    name: 'loop', description: 'x', parameters: { type: 'object', properties: {} },
    invoke: async () => ({ ok: true }),
  };
  const r = await miniAgent({
    model: 'mock', messages: [{ role: 'user', content: 'x' }],
    tools: [tool], maxSteps: 3,
    callModel: mockCallModel([[toolDelta({ index: 0, id: 'cL', function: { name: 'loop', arguments: '{}' } }), finish('tool_calls'), 'data: [DONE]\n\n']]),
  });
  assert.ok(!r.ok);
  assert.match(r.error, /max tool steps/);
});

await t('传输层异常（fetch reject）→ 不崩、ok:false', async () => {
  const r = await miniAgent({
    model: 'mock', messages: [{ role: 'user', content: 'x' }],
    callModel: () => Promise.reject(new Error('network unreachable')),
  });
  assert.ok(!r.ok);
  assert.match(r.error, /network unreachable/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
