/**
 * 停止。两道闸都要管用：
 *   - 传输层：用户点停止后，本地中继到上游的连接要真的被掐断（省流量、省电）；
 *   - 循环层：哪怕底层传输不理会中止信号，循环也要立刻结束并保留已输出的内容。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgentLoop } from '../src/core/loop.ts';
import { createShellBridge } from '../src/core/bridges/shell.ts';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等一件事在限定时间内落定；超时返回 { hang: true }，否则 { value }。 */
async function within(p, ms = 1500) {
  let timer;
  const timeout = new Promise((r) => {
    timer = setTimeout(() => r({ hang: true }), ms);
  });
  try {
    return await Promise.race([Promise.resolve(p).then((value) => ({ value })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 假的 fetch：响应头立刻返回，正文是每隔几毫秒来一片的流；
 * 传给 fetch 的 signal 一旦中止，正文就读不下去（与浏览器行为一致）。
 */
function fakeFetch() {
  const calls = [];
  const timers = new Set();
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const signal = init.signal ?? null;
    // 与真实 fetch 一致：调用时信号已经中止，直接拒绝
    if (signal?.aborted) throw new DOMException('The user aborted a request.', 'AbortError');
    await sleep(5); // 响应头不是瞬间就到的
    if (signal?.aborted) throw new DOMException('The user aborted a request.', 'AbortError');
    let closed = false;
    const body = new ReadableStream({
      start(controller) {
        const push = () => controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'));
        push();
        const timer = setInterval(() => {
          if (!closed) push();
        }, 5);
        timers.add(timer);
        signal?.addEventListener('abort', () => {
          closed = true;
          clearInterval(timer);
          timers.delete(timer);
          controller.error(new DOMException('The user aborted a request.', 'AbortError'));
        });
      },
      cancel() {
        closed = true;
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const cleanup = () => {
    for (const t of timers) clearInterval(t);
    timers.clear();
  };
  return { fetchImpl, calls, cleanup };
}

test('壳桥中继：响应头到了以后用户点停止，正文流也要被掐断', async () => {
  const { fetchImpl, calls, cleanup } = fakeFetch();
  const real = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const bridge = createShellBridge();
    const ac = new AbortController();
    const res = await bridge.relay({ url: 'http://model.invalid/v1/chat/completions', method: 'POST', headers: {}, body: '{}', signal: ac.signal, timeoutMs: 5000 });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const first = await reader.read(); // 响应头已到，正文在流
    assert.ok(first.value.byteLength > 0);

    ac.abort();
    const r = await within(reader.read().then(() => 'read', (e) => `rejected:${e.name}`));
    assert.ok(!r.hang, '点停止之后正文还在源源不断地读');
    assert.notEqual(r.value, 'read', '点停止之后不应该还读得到新内容');
    assert.ok(calls[0].init.signal?.aborted, '发给本地服务的请求要被一并取消');
  } finally {
    globalThis.fetch = real;
    cleanup();
  }
});

test('壳桥中继：请求还没拿到响应头时点停止，同样取消', async () => {
  const { fetchImpl, calls, cleanup } = fakeFetch();
  const real = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const bridge = createShellBridge();
    const ac = new AbortController();
    const pending = bridge.relay({ url: 'http://model.invalid/v1/chat/completions', method: 'POST', headers: {}, body: '{}', signal: ac.signal, timeoutMs: 5000 });
    ac.abort();
    await assert.rejects(pending);
    assert.ok(calls[0].init.signal?.aborted);
  } finally {
    globalThis.fetch = real;
    cleanup();
  }
});

test('循环层兜底：传输不理会中止信号时，点停止后循环也要立刻结束并保留已输出内容', async () => {
  const ac = new AbortController();
  let release = () => {};
  const pending = runAgentLoop({
    model: (_m, o) =>
      new Promise((resolve) => {
        // 一段不听话的传输：既不看 signal，也迟迟不结束
        o.onDelta('已经输出的');
        o.onDelta('一半');
        release = () => resolve({ text: '迟到的完整回答', reasoning: '', toolCalls: [], finishReason: 'stop' });
      }),
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    signal: ac.signal,
  });
  await sleep(30); // 确保模型请求已经发出
  ac.abort();
  const r = await within(pending);
  assert.ok(!r.hang, '点停止之后循环一直挂着不结束');
  assert.equal(r.value.stopped, 'cancelled');
  assert.equal(r.value.text, '已经输出的一半');
  release(); // 迟到的结果不该再影响任何东西
});

test('循环层兜底：等待工具返回途中，即便工具不理会中止信号也能停下', async () => {
  const ac = new AbortController();
  const pending = runAgentLoop({
    model: async () => ({ text: '', reasoning: '', toolCalls: [{ id: 'c1', name: 'slow', argsText: '{}' }], finishReason: 'tool_calls' }),
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'slow', label: 'slow', description: 'd', parameters: { type: 'object', properties: {} }, capability: 'test', run: () => new Promise(() => {}) }],
    signal: ac.signal,
  });
  await sleep(30);
  ac.abort();
  const r = await within(pending);
  assert.ok(!r.hang);
  assert.equal(r.value.stopped, 'cancelled');
  assert.equal(r.value.tools[0].result, '已停止');
});
