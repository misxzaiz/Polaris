/**
 * v0.4 回归：Anthropic 原生协议、长任务模式、会话级模型锁。
 * Anthropic 适配用假 transport 断言：请求形状（system 顶层、tools 转换、tool_result 回放）
 * 与 SSE 事件解析（content_block_delta / thinking_delta / tool_use）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chat as chatAnthropic } from '../src/core/providers/anthropic.ts';
import { normalizeSettings } from '../src/core/settings.ts';
import { toMeta, createSession, buildContext } from '../src/core/sessions.ts';

function sseBody(events) {
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function fakeTransport(response, captured) {
  return async (req) => {
    captured.push(req);
    return new Response(response, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

test('anthropic：请求形状——system 抽顶层、tools 转 input_schema、tool 结果转 tool_result', async () => {
  const captured = [];
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
  ];
  const r = await chatAnthropic(
    { baseUrl: 'https://api.anthropic.com', apiKey: 'sk-1', model: 'claude-x', chatPath: '/v1/messages' },
    fakeTransport(sseBody(events), captured),
    [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '中午 12 点' },
    ],
    { tools: [{ type: 'function', function: { name: 'get_time', description: '查时间', parameters: { type: 'object', properties: {} } } }] },
  );
  assert.equal(r.text, '你好');
  assert.equal(r.finishReason, 'end_turn');
  const body = JSON.parse(captured[0].body);
  // system 在顶层
  assert.equal(body.system, '你是助手');
  assert.ok(!body.messages.some((m) => m.role === 'system'));
  // tools 转成 Anthropic 形状
  assert.deepEqual(body.tools, [{ name: 'get_time', description: '查时间', input_schema: { type: 'object', properties: {} } }]);
  // 工具调用回放为 assistant 的 tool_use + user 的 tool_result
  const asst = body.messages.find((m) => m.role === 'assistant');
  assert.ok(asst.content.some((b) => b.type === 'tool_use' && b.id === 'call_1' && b.name === 'get_time'));
  const user = body.messages.filter((m) => m.role === 'user').at(-1);
  assert.ok(user.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'call_1' && b.content === '中午 12 点'));
  // 头：x-api-key 而非 Bearer
  assert.equal(captured[0].headers['x-api-key'], 'sk-1');
  assert.ok(captured[0].headers['anthropic-version']);
});

test('anthropic：思考流（thinking_delta）与工具调用流（input_json_delta）', async () => {
  const events = [
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先想想…' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'clipboard_read' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a"' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: ': 1}' } },
    { type: 'content_block_start', index: 2, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '完成了' } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
  ];
  const deltas = [];
  const thinkings = [];
  const r = await chatAnthropic(
    { baseUrl: 'https://x.example', model: 'm', chatPath: '/v1/messages' },
    fakeTransport(sseBody(events), []),
    [{ role: 'user', content: 'go' }],
    { onDelta: (t) => deltas.push(t), onReasoning: (t) => thinkings.push(t) },
  );
  assert.equal(r.reasoning, '先想想…');
  assert.equal(r.text, '完成了');
  assert.deepEqual(r.toolCalls, [{ id: 'toolu_1', name: 'clipboard_read', argsText: '{"a": 1}' }]);
  assert.deepEqual(deltas, ['完成了']);
  assert.deepEqual(thinkings, ['先想想…']);
  assert.equal(r.finishReason, 'tool_use');
});

test('anthropic：错误事件转 ModelError', async () => {
  const events = [{ type: 'error', error: { type: 'overloaded_error', message: '服务过载' } }];
  await assert.rejects(
    () => chatAnthropic({ baseUrl: 'https://x', model: 'm', chatPath: '/v1/messages' }, fakeTransport(sseBody(events), []), [{ role: 'user', content: 'x' }]),
    /服务过载/,
  );
});

// ---------- 长任务模式 ----------

test('长任务模式：设置整形默认关、坏数据容错', () => {
  assert.equal(normalizeSettings(null).longRun, false);
  assert.equal(normalizeSettings({ longRun: true }).longRun, true);
  assert.equal(normalizeSettings({ longRun: 'yes' }).longRun, false, '非布尔值丢弃');
});

// ---------- 会话级模型锁 ----------

test('会话级模型锁：providerId 落 SessionDoc 与 Meta；toMeta 不丢', () => {
  const doc = createSession('测试');
  doc.providerId = 'p1';
  const meta = toMeta(doc);
  assert.equal(meta.providerId, 'p1');
  const unlocked = toMeta(createSession('x'));
  assert.equal(unlocked.providerId, undefined);
});

test('会话锁不影响上下文构建（只是路由开关，不进 prompt）', () => {
  const doc = createSession('x');
  doc.providerId = 'p1';
  doc.messages = [
    { id: 'm1', role: 'user', at: 1, content: '你好' },
    { id: 'm2', role: 'assistant', at: 2, content: '好的' },
  ];
  const ctx = buildContext(doc.messages, { system: 'sys', maxChars: 80000 });
  assert.equal(ctx[0].role, 'system');
  assert.equal(ctx[1].content, '你好');
});
