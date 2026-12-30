import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgentLoop } from '../src/core/loop.ts';

const signal = () => new AbortController().signal;
const empty = { text: '', reasoning: '', toolCalls: [], finishReason: 'stop' };

test('思考模型烧尽输出预算（只有 reasoning、finishReason=length）→ 自动续写拿到正文，不再报「模型没有返回任何内容」', async () => {
  let calls = 0;
  const seen = [];
  const r = await runAgentLoop({
    model: async (m, o) => {
      calls += 1;
      seen.push(structuredClone(m));
      if (calls === 1) {
        // 第一轮：思考很长但正文一字未出，输出预算耗尽
        o.onReasoning('让我想想……首先分析问题，然后……');
        return { text: '', reasoning: '让我想想……首先分析问题，然后……', toolCalls: [], finishReason: 'length' };
      }
      o.onDelta('答案是 42。');
      return { text: '答案是 42。', reasoning: '', toolCalls: [], finishReason: 'stop' };
    },
    messages: [{ role: 'user', content: '继续' }],
    tools: [],
    signal: signal(),
  });
  assert.equal(r.stopped, 'done');
  assert.equal(r.text, '答案是 42。');
  assert.equal(calls, 2);
  // 续写轮 history 里应记录了空 assistant 与续写指令
  const second = seen[1];
  assert.equal(second.at(-2).role, 'assistant');
  assert.equal(second.at(-2).content, null);
  assert.match(second.at(-1).content, /被截断/);
});

test('纯文本轮空回（200 空流）→ 自动重试一次拿到正文', async () => {
  let calls = 0;
  const r = await runAgentLoop({
    model: async (_m, o) => {
      calls += 1;
      if (calls === 1) return { ...empty };
      o.onDelta('这次回来了');
      return { text: '这次回来了', reasoning: '', toolCalls: [], finishReason: 'stop' };
    },
    messages: [{ role: 'user', content: '继续' }],
    tools: [],
    signal: signal(),
  });
  assert.equal(r.stopped, 'done');
  assert.equal(r.text, '这次回来了');
  assert.equal(calls, 2);
});

test('重试仍空但有思考内容 → reasoning 降级为正文（stopped=done），不误报空回', async () => {
  let calls = 0;
  const r = await runAgentLoop({
    model: async (_m, o) => {
      calls += 1;
      // 两轮都只出思考、无正文、且 finishReason=stop（非截断）
      o.onReasoning('思考链条：问题核心是……');
      return { text: '', reasoning: '思考链条：问题核心是……', toolCalls: [], finishReason: 'stop' };
    },
    messages: [{ role: 'user', content: '继续' }],
    tools: [],
    signal: signal(),
  });
  assert.equal(r.stopped, 'done');
  assert.equal(calls, 2); // 空回重试一次后仍空
  assert.match(r.text, /只输出了思考过程/);
  assert.match(r.text, /思考链条/);
  // reasoning 为两轮思考的跨步累积（既有语义），降级正文以累积后的整体为准
  assert.equal(r.reasoning, '思考链条：问题核心是……思考链条：问题核心是……');
});

test('彻底空回（无正文无思考、重试也空）→ 仍如实报错「模型没有返回任何内容」', async () => {
  let calls = 0;
  const r = await runAgentLoop({
    model: async () => {
      calls += 1;
      return { ...empty };
    },
    messages: [{ role: 'user', content: '继续' }],
    tools: [],
    signal: signal(),
  });
  assert.equal(r.stopped, 'error');
  assert.equal(r.error, '模型没有返回任何内容');
  assert.equal(calls, 2); // 重试额度恰为 1
});

test('有正文但被截断（旧行为）→ 续写仍按原语义拼接', async () => {
  let calls = 0;
  const r = await runAgentLoop({
    model: async (_m, o) => {
      calls += 1;
      if (calls === 1) {
        o.onDelta('前半段');
        return { text: '前半段', reasoning: '', toolCalls: [], finishReason: 'length' };
      }
      o.onDelta('后半段');
      return { text: '后半段', reasoning: '', toolCalls: [], finishReason: 'stop' };
    },
    messages: [{ role: 'user', content: '写长文' }],
    tools: [],
    signal: signal(),
  });
  assert.equal(r.stopped, 'done');
  assert.equal(r.text, '前半段后半段');
  assert.equal(calls, 2);
});
