import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runAgentLoop } from '../src/core/loop.ts';
import { chat as chatOpenai } from '../src/core/providers/openai.ts';
import { chat as chatAnthropic } from '../src/core/providers/anthropic.ts';
import { loadMonthTokenSummary, recordTokenUsage } from '../src/core/token-ledger.ts';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';

function installGlobals() {
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
    };
  }
  if (typeof globalThis.document === 'undefined') {
    globalThis.document = { hidden: false, visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  }
}

function makeKv() {
  const m = new Map();
  return {
    get: async (k) => m.get(k),
    set: async (k, v) => { m.set(k, v); },
    keys: async () => [...m.keys()],
  };
}

describe('cache & token calculation accuracy v3.9.2', () => {
  it('normalizes Anthropic promptTokens as input_tokens + cache_read + cache_creation', async () => {
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_read_input_tokens":12000,"cache_creation_input_tokens":3000}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":45}}\n\n',
    ].join('');
    const res = await chatAnthropic(
      { baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'claude-sonnet-4' },
      async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      [{ role: 'user', content: 'hi' }],
    );
    assert.equal(res.usage?.promptTokens, 15120);
    assert.equal(res.usage?.cacheReadTokens, 12000);
    assert.equal(res.usage?.cacheWriteTokens, 3000);
    assert.equal(res.usage?.completionTokens, 45);
    assert.ok((res.usage.cacheReadTokens / res.usage.promptTokens) <= 1);
  });

  it('normalizes OpenAI-proxy usage across prompt_tokens_details, input_tokens_details, and Anthropic-split proxies', async () => {
    // 1) Anthropic-via-OpenAI 代理：prompt_tokens 仅给增量 80，cache_read_input_tokens=9000
    const r1 = await chatOpenai(
      { baseUrl: 'https://proxy.example/v1', model: 'claude-proxy' },
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'a' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 80, completion_tokens: 20, cache_read_input_tokens: 9000, cache_creation_input_tokens: 920 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      [{ role: 'user', content: 'hi' }],
    );
    assert.equal(r1.usage?.promptTokens, 10000);
    assert.equal(r1.usage?.cacheReadTokens, 9000);
    assert.equal(r1.usage?.cacheWriteTokens, 920);

    // 2) Responses/Gateway input_tokens_details.cached_tokens
    const r2 = await chatOpenai(
      { baseUrl: 'https://proxy.example/v1', model: 'gpt-5' },
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'b' }, finish_reason: 'stop' }],
            usage: { input_tokens: 4000, output_tokens: 50, input_tokens_details: { cached_tokens: 3200 } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      [{ role: 'user', content: 'hi' }],
    );
    assert.equal(r2.usage?.promptTokens, 4000);
    assert.equal(r2.usage?.cacheReadTokens, 3200);
  });

  it('keeps multi-step loop promptTokens (window) separate from totalPromptTokens (cache denominator <= 100%)', async () => {
    let step = 0;
    const ac = new AbortController();
    const res = await runAgentLoop({
      messages: [{ role: 'user', content: 'run tool twice' }],
      tools: [
        {
          name: 'ping',
          label: 'Ping',
          description: 'ping',
          capability: 'test',
          parameters: { type: 'object', properties: {} },
          run: async () => 'pong',
        },
      ],
      signal: ac.signal,
      model: async () => {
        step += 1;
        if (step <= 2) {
          return {
            text: '',
            reasoning: '',
            toolCalls: [{ id: `c${step}`, name: 'ping', argsText: '{}' }],
            finishReason: 'tool_calls',
            usage: { promptTokens: 10000, completionTokens: 100, cacheReadTokens: 8000 },
          };
        }
        return {
          text: 'done',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 11000, completionTokens: 200, cacheReadTokens: 9000 },
        };
      },
    });
    // 最新上下文窗口 = 第 3 步 11000；全步累计输入 = 31000；全步累计缓存 = 25000（命中率 ~80.6%，绝不破百）
    assert.equal(res.usage?.promptTokens, 11000);
    assert.equal(res.usage?.totalPromptTokens, 31000);
    assert.equal(res.usage?.cacheReadTokens, 25000);
    assert.equal(res.usage?.completionTokens, 400);
    assert.ok(res.usage.cacheReadTokens <= res.usage.totalPromptTokens);
  });

  it('includes 0-cache miss rounds in session insight & clamps token-ledger hit rate to <= 100%', async () => {
    installGlobals();
    const repo = new MemoryRepo();
    const doc = createSession('缓存测试');
    doc.messages = [
      { id: 'u1', role: 'user', at: 1, content: 'q1' },
      {
        id: 'a1',
        role: 'assistant',
        at: 2,
        content: 'r1',
        usage: { promptTokens: 10000, totalPromptTokens: 20000, completionTokens: 100, cacheReadTokens: 16000 },
      },
      { id: 'u2', role: 'user', at: 3, content: 'q2' },
      {
        id: 'a2',
        role: 'assistant',
        at: 4,
        content: 'r2',
        // 第二轮缓存未命中（0 cached）
        usage: { promptTokens: 10000, totalPromptTokens: 10000, completionTokens: 100 },
      },
    ];
    await repo.put(doc);

    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('nope', { status: 404 });
    const ctrl = new AppController();
    try {
      const m = new Map();
      await ctrl.init(repo, { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), remove: (k) => m.delete(k) });
      await ctrl.selectSession(doc.id);
      const insight = ctrl.state.ctxBySession[doc.id];
      assert.ok(insight?.cacheTotal);
      assert.equal(insight.cacheTotal.rounds, 2, '0 命中轮次也必须计入总轮次');
      assert.equal(insight.cacheTotal.totalInput, 30000, '总输入应包含命中和未命中轮次');
      assert.equal(insight.cacheTotal.cached, 16000);
      assert.equal(insight.lastCacheHitRate, 0, '最新一轮未命中，最近命中率应刷新为 0% 而非卡在旧 80%');
    } finally {
      ctrl.stopPolling();
      globalThis.fetch = origFetch;
    }

    // Token 台账防御：即使收到异常 cached > input，命中率也绝不超过 100%
    const kv = makeKv();
    await recordTokenUsage(kv, {
      at: new Date(2026, 11, 17, 10, 0).getTime(),
      inputTokens: 1000,
      outputTokens: 100,
      durationMs: 1000,
      tps: 100,
      cachedTokens: 5000,
      model: 'm1',
    });
    const sum = await loadMonthTokenSummary(kv, '2026-12');
    assert.equal(sum.cachedTokens, 1000);
    assert.equal(sum.cacheHitRate, 100);
  });
});
