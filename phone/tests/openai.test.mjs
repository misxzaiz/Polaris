import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  chat,
  chatUrl,
  listModels,
  ModelError,
  modelsUrl,
  parseAllowedReasoningEfforts,
  pickNearestEffort,
  resetLearnedReasoningEfforts,
} from '../src/core/providers/openai.ts';
import { createMockModel } from '../dev/mock-model.mjs';

let mock;
let transport;
const seen = [];

before(async () => {
  mock = createMockModel({ delayMs: 0, chunkBytes: 4096 });
  await mock.start();
  transport = async (req) => {
    seen.push(req);
    return fetch(req.url, { method: req.method, headers: req.headers, body: req.body ?? undefined, signal: req.signal });
  };
});
after(async () => {
  await mock.stop();
  // Windows 上 --test-force-exit 与句柄关闭有竞态：留一点沉淀时间
  await new Promise((r) => setTimeout(r, 300));
});

test('接口地址规整：容忍完整地址与多余的斜杠', () => {
  assert.equal(chatUrl('https://api.x.com/v1'), 'https://api.x.com/v1/chat/completions');
  assert.equal(chatUrl('https://api.x.com/v1/'), 'https://api.x.com/v1/chat/completions');
  assert.equal(chatUrl('https://api.x.com/v1/chat/completions'), 'https://api.x.com/v1/chat/completions');
  assert.equal(chatUrl('http://h:1234/api', '/v2/chat'), 'http://h:1234/api/v2/chat');
  assert.equal(chatUrl('   '), '');
  assert.equal(modelsUrl('https://api.x.com/v1'), 'https://api.x.com/v1/models');
  assert.equal(modelsUrl('https://api.x.com/v1/chat/completions'), 'https://api.x.com/v1/models');
});

test('流式文本：逐字回调、拼接一致、带思考过程与用量', async () => {
  const deltas = [];
  const reasoning = [];
  const r = await chat({ baseUrl: `${mockUrl()}/v1`, apiKey: 'k', model: 'mock-small' }, transport, [{ role: 'user', content: '测试一下中文流式✨' }], {
    onDelta: (t) => deltas.push(t),
    onReasoning: (t) => reasoning.push(t),
  });
  assert.equal(deltas.join(''), r.text);
  assert.ok(deltas.length > 10, '应该被切成很多片');
  assert.ok(r.text.includes('测试一下中文流式✨'), '多字节字符不能被切坏');
  assert.ok(r.reasoning.length > 0);
  assert.equal(reasoning.join(''), r.reasoning);
  assert.equal(r.finishReason, 'stop');
  assert.equal(r.toolCalls.length, 0);
  assert.equal(r.usage?.totalTokens > 0, true);
});

test('请求形状：Bearer、流式开关、没有工具时不带 tools 字段', async () => {
  seen.length = 0;
  await chat({ baseUrl: `${mockUrl()}/v1`, apiKey: 'secret', model: 'm', temperature: 0.3 }, transport, [{ role: 'user', content: 'hi' }]);
  const req = seen.at(-1);
  assert.equal(req.headers.Authorization, 'Bearer secret');
  const body = JSON.parse(req.body);
  assert.equal(body.stream, true);
  assert.equal(body.model, 'm');
  assert.equal(body.temperature, 0.3);
  assert.equal('tools' in body, false);
});

test('流式工具调用：分片的参数被拼回完整 JSON，多工具并行各归各位', async () => {
  const r = await chat({ baseUrl: `${mockUrl()}/v1`, model: 'mock' }, transport, [
    { role: 'user', content: '#call clipboard_read {}\n#call notify {"text":"你好"}' },
  ]);
  assert.equal(r.toolCalls.length, 2);
  assert.deepEqual(JSON.parse(r.toolCalls[0].argsText), {});
  assert.equal(r.toolCalls[0].name, 'clipboard_read');
  assert.deepEqual(JSON.parse(r.toolCalls[1].argsText), { text: '你好' });
  assert.ok(r.toolCalls[0].id && r.toolCalls[1].id && r.toolCalls[0].id !== r.toolCalls[1].id);
  assert.equal(r.finishReason, 'tool_calls');
  assert.ok(r.text.includes('工具'));
});

test('非流式 JSON 响应也能解析', async () => {
  const direct = await chat({ baseUrl: 'http://x', model: 'm' }, async () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '直接回答', tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{"a":1}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } }), [{ role: 'user', content: 'x' }]);
  assert.equal(direct.text, '直接回答');
  assert.deepEqual(direct.toolCalls, [{ id: 'c1', name: 't', argsText: '{"a":1}' }]);
  assert.deepEqual(direct.usage, { promptTokens: 3, completionTokens: 4, totalTokens: 7 });
});

test('服务端错误：HTTP 500 带上原文，SSE 里的 error 也会抛出', async () => {
  await assert.rejects(
    () => chat({ baseUrl: `${mockUrl()}/v1`, model: 'm' }, transport, [{ role: 'user', content: '#error' }]),
    (e) => e instanceof ModelError && e.status === 500 && /Mock 模型模拟的服务端错误/.test(e.message),
  );
  await assert.rejects(
    () => chat({ baseUrl: 'http://x', model: 'm' }, async () => new Response('data: {"error":{"message":"余额不足"}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }), [{ role: 'user', content: 'x' }]),
    (e) => e instanceof ModelError && /余额不足/.test(e.message),
  );
  await assert.rejects(() => chat({ baseUrl: '', model: 'm' }, transport, []), /没有填写模型接口地址/);
});

test('工具调用分片的 id/name 每片重发也不会重复拼接', async () => {
  const sseText = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_abc","function":{"name":"clipboard_read","arguments":""}}]},"finish_reason":null}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_abc","function":{"name":"clipboard_read","arguments":"{\\"a\\":"}}]},"finish_reason":null}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_abc","function":{"name":"clipboard_read","arguments":"1}"}}]},"finish_reason":"tool_calls"}]}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  const r = await chat({ baseUrl: 'http://x', model: 'm' }, async () => new Response(sseText, { status: 200, headers: { 'content-type': 'text/event-stream' } }), [{ role: 'user', content: 'x' }]);
  assert.deepEqual(r.toolCalls, [{ id: 'call_abc', name: 'clipboard_read', argsText: '{"a":1}' }]);
});

test('模型列表', async () => {
  const models = await listModels({ baseUrl: `${mockUrl()}/v1`, apiKey: 'k' }, transport);
  assert.deepEqual(models, ['mock-small', 'mock-vision']);
  assert.equal(seen.at(-1).headers.Authorization, 'Bearer k');
});

test('reasoning_effort 400 自愈：上游仅允许 low/high/max 时自动解析映射并缓存，不受支持时自动剥离重试', async () => {
  resetLearnedReasoningEfforts();
  const err400 = JSON.stringify({
    error: {
      message: 'field ReasoningEffort invalid, should be one of: low, high, max',
      type: 'invalid_request_error',
      param: 'reasoning_effort',
      code: '3',
    },
  });
  assert.deepEqual(parseAllowedReasoningEfforts(err400), ['low', 'high', 'max']);
  assert.equal(pickNearestEffort('minimal', ['low', 'high', 'max']), 'low');
  assert.equal(pickNearestEffort('medium', ['low', 'high', 'max']), 'high');
  assert.equal(pickNearestEffort('max', ['low', 'medium', 'high']), 'high');

  // 1) 首轮传 medium 触发 400 → 自动就近重试为 high 并成功
  const sentBodies = [];
  const strictTransport = async (req) => {
    const body = JSON.parse(req.body);
    sentBodies.push(body);
    if (body.reasoning_effort && !['low', 'high', 'max'].includes(body.reasoning_effort)) {
      return new Response(err400, { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { role: 'assistant', content: `ok:${body.reasoning_effort}` }, finish_reason: 'stop' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const r1 = await chat(
    { baseUrl: 'https://strict-effort.example/v1', model: 'm-strict', extraBody: { reasoning_effort: 'medium' } },
    strictTransport,
    [{ role: 'user', content: 'hi' }],
  );
  assert.equal(sentBodies.length, 2);
  assert.equal(sentBodies[0].reasoning_effort, 'medium');
  assert.equal(sentBodies[1].reasoning_effort, 'high');
  assert.equal(r1.text, 'ok:high');

  // 2) 后续传 minimal（例如关闭思考降级值）命中缓存，首次请求直接映射为 low，0 次 400 重试
  sentBodies.length = 0;
  const r2 = await chat(
    { baseUrl: 'https://strict-effort.example/v1', model: 'm-strict', extraBody: { reasoning_effort: 'minimal' } },
    strictTransport,
    [{ role: 'user', content: 'hi2' }],
  );
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].reasoning_effort, 'low');
  assert.equal(r2.text, 'ok:low');

  // 3) 上游完全不支持 reasoning_effort 时自动剥离重试并记住
  const noEffortBodies = [];
  const noEffortTransport = async (req) => {
    const body = JSON.parse(req.body);
    noEffortBodies.push(body);
    if ('reasoning_effort' in body) {
      return new Response(
        JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'stripped-ok' }, finish_reason: 'stop' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const r3 = await chat(
    { baseUrl: 'https://no-effort.example/v1', model: 'm-plain', extraBody: { reasoning_effort: 'high' } },
    noEffortTransport,
    [{ role: 'user', content: 'hi3' }],
  );
  assert.equal(r3.text, 'stripped-ok');
  assert.equal(noEffortBodies.length, 2);
  assert.equal('reasoning_effort' in noEffortBodies[1], false);

  // 下一轮直接跳过 reasoning_effort
  noEffortBodies.length = 0;
  await chat(
    { baseUrl: 'https://no-effort.example/v1', model: 'm-plain', extraBody: { reasoning_effort: 'low' } },
    noEffortTransport,
    [{ role: 'user', content: 'hi4' }],
  );
  assert.equal(noEffortBodies.length, 1);
  assert.equal('reasoning_effort' in noEffortBodies[0], false);
  resetLearnedReasoningEfforts();
});

function mockUrl() {
  return `http://127.0.0.1:${mock.server.address().port}`;
}
