import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgentLoop } from '../src/core/loop.ts';
import { chat as chatOpenai } from '../src/core/providers/openai.ts';
import { chat as chatAnthropic } from '../src/core/providers/anthropic.ts';

const signal = () => new AbortController().signal;

/**
 * 「AI 回复中途静默停止、无中断提示」守护：
 * - 续写额度耗尽仍撞长度上限 → 正文末尾必须有截断提示；
 * - 流中途断开（未收到 [DONE]/message_stop）→ provider 标记 streamIncomplete，正文末尾必须有断流提示。
 */

test('截断且续写额度耗尽 → done 但正文带可见截断提示', async () => {
  let calls = 0;
  const r = await runAgentLoop({
    // autoContinueOnLength 默认 2：连续 3 次 length 耗尽额度
    model: async (_m, o) => {
      calls += 1;
      o.onDelta(`第${calls}段。`);
      return { text: `第${calls}段。`, reasoning: '', toolCalls: [], finishReason: 'length' };
    },
    messages: [{ role: 'user', content: '写长文' }],
    tools: [],
    signal: signal(),
  });
  assert.equal(r.stopped, 'done');
  assert.equal(calls, 3);
  assert.match(r.text, /第1段。第2段。第3段。/);
  assert.match(r.text, /已达单次输出长度上限被截断/);
});

test('流中途断开（streamIncomplete）→ done 但正文带可见断流提示', async () => {
  const r = await runAgentLoop({
    model: async (_m, o) => {
      o.onDelta('写到一半');
      return { text: '写到一半', reasoning: '', toolCalls: [], finishReason: null, streamIncomplete: true };
    },
    messages: [{ role: 'user', content: '讲讲' }],
    tools: [],
    signal: signal(),
  });
  assert.equal(r.stopped, 'done');
  assert.match(r.text, /写到一半/);
  assert.match(r.text, /连接中断，回复可能不完整/);
});

test('正常完结（stop + 流完整）→ 不追加任何提示', async () => {
  const r = await runAgentLoop({
    model: async (_m, o) => {
      o.onDelta('完整回复');
      return { text: '完整回复', reasoning: '', toolCalls: [], finishReason: 'stop' };
    },
    messages: [{ role: 'user', content: '讲讲' }],
    tools: [],
    signal: signal(),
  });
  assert.equal(r.stopped, 'done');
  assert.equal(r.text, '完整回复');
  assert.ok(!/截断|中断/.test(r.text), '正常完结不应带提示');
});

test('openai: 提前 close 不发 [DONE] → streamIncomplete=true；正常 [DONE] → falsy', async () => {
  const mkSse = (chunks, closeEarly) =>
    new ReadableStream({
      start(c) {
        for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
        c.close(); // closeEarly 语义由 chunks 是否含 [DONE] 决定
      },
    });
  const cut = await chatOpenai(
    { baseUrl: 'https://proxy.example/v1', model: 'm1' },
    async () => new Response(mkSse(['data: {"choices":[{"delta":{"content":"半截"}}]}\n\n'], true), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    [{ role: 'user', content: 'hi' }],
  );
  assert.equal(cut.text, '半截');
  assert.equal(cut.streamIncomplete, true, '未收到 [DONE] 即断流');

  const ok = await chatOpenai(
    { baseUrl: 'https://proxy.example/v1', model: 'm1' },
    async () =>
      new Response(
        mkSse(['data: {"choices":[{"delta":{"content":"全文"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'], false),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    [{ role: 'user', content: 'hi' }],
  );
  assert.equal(ok.text, '全文');
  assert.ok(!ok.streamIncomplete, '收到 [DONE] 为正常完结');
});

test('anthropic: 缺 message_stop → streamIncomplete=true；正常 message_stop → falsy', async () => {
  const mkSse = (lines) =>
    new ReadableStream({
      start(c) {
        for (const l of lines) c.enqueue(new TextEncoder().encode(l));
        c.close();
      },
    });
  const cut = await chatAnthropic(
    { baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'claude' },
    async () =>
      new Response(
        mkSse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"半截"}}\n\n',
          // 无 message_stop 即断
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    [{ role: 'user', content: 'hi' }],
  );
  assert.equal(cut.text, '半截');
  assert.equal(cut.streamIncomplete, true, '未收到 message_stop 即断流');

  const ok = await chatAnthropic(
    { baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'claude' },
    async () =>
      new Response(
        mkSse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"全文"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    [{ role: 'user', content: 'hi' }],
  );
  assert.equal(ok.text, '全文');
  assert.ok(!ok.streamIncomplete, '收到 message_stop 为正常完结');
});
