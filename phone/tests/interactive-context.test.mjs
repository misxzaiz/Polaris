import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { compactWireMessages, estimateWirePayload, learnTokPerChar, selectCompactRange } from '../src/core/context-compact.ts';
import { MemoryRepo, buildContext, createSession } from '../src/core/sessions.ts';

function installNodeGlobals() {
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
    globalThis.document = { visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} };
  }
}

function memKv() {
  const m = new Map();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), remove: (k) => m.delete(k) };
}

test('interactive 交互表单真实闭环：挂起等待用户提交表单 → 回传 JSON 给 AI → 持久化回执', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 404 });

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    const iaCap = ctrl.state.caps.find((c) => c.id === 'interactive');
    assert.ok(iaCap);
    const tool = iaCap.tools.find((t) => t.name === 'interactive');

    const cards = [];
    const ac = new AbortController();
    const runPromise = tool.run(
      {
        kind: 'form',
        title: '配置旅行偏好',
        fields: [
          { name: 'city', label: '目的地', type: 'text', required: true },
          { name: 'days', label: '天数', type: 'number' },
        ],
      },
      {
        callId: 'call_ia_1',
        signal: ac.signal,
        setCard: (c) => cards.push(c),
      },
    );

    // 卡片应立即以 awaiting 态推送出来，工具调用保持挂起
    assert.equal(cards.length, 1);
    assert.equal(cards[0].kind, 'interactive');
    assert.equal(cards[0].data.interactive.status, 'awaiting');

    // 模拟用户在卡片填表提交
    const handled = ctrl.respondInteractive('call_ia_1', { city: '深圳', days: 3 });
    assert.equal(handled, true);

    const out = await runPromise;
    assert.deepEqual(JSON.parse(out.text), { city: '深圳', days: 3 });
    assert.equal(out.card.data.interactive.status, 'answered');
    assert.deepEqual(out.card.data.interactive.answer, { city: '深圳', days: 3 });
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});

test('context-compact：保护工具配对边界、失败回滚不破坏历史、估算计入工具 Schema', async () => {
  const wire = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'r1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
    { role: 'assistant', content: 'a2' },
    { role: 'user', content: 'u3' },
  ];
  const r = selectCompactRange(wire, 3);
  assert.ok(r);
  assert.equal(r.start, 1);

  // 失败时原数组完好无损
  const copy = wire.map((x) => ({ ...x }));
  const failOut = await compactWireMessages(copy, 64_000, 2, async () => {
    throw new Error('upstream 500');
  });
  assert.equal(failOut.ok, false);
  assert.equal(copy.length, wire.length);

  // 成功时压缩为单条摘要 + 尾部保留
  const okOut = await compactWireMessages(copy, 64_000, 2, async () => ({ text: '核心结论：已完成步骤1', truncated: false }));
  assert.equal(okOut.ok, true);
  assert.match(copy[1].content, /历史对话摘要[\s\S]*核心结论/);

  // 估算必须计入 ToolSpec[] Schema
  const withoutTools = estimateWirePayload(wire, []);
  const withTools = estimateWirePayload(wire, [
    { type: 'function', function: { name: 'big_tool', description: 'x'.repeat(2000), parameters: { type: 'object', properties: {} } } },
  ]);
  assert.ok(withTools.toolTokens > 500);
  assert.ok(withTools.tokens > withoutTools.tokens + 500);

  // EMA tokPerChar 收敛
  const nextTpc = learnTokPerChar(0.45, 1000, 800);
  assert.ok(nextTpc > 0.5 && nextTpc < 0.8);
});

test('上下文单一分母与非破坏手动压缩：200K 模型窗口不被 contextChars 锁死，压缩后界面历史不丢', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const doc = createSession('长对话测试');
  for (let i = 1; i <= 8; i++) {
    doc.messages.push({ id: `u_${i}`, role: 'user', at: i * 10, content: `用户第 ${i} 轮提问：${'内容'.repeat(30)}` });
    doc.messages.push({ id: `a_${i}`, role: 'assistant', at: i * 10 + 1, content: `助手第 ${i} 轮详细回答：${'细节'.repeat(30)}` });
  }
  await repo.put(doc);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/~native/device.info')) return new Response('nope', { status: 404 });
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '摘要：讨论了前几轮核心问题' }, finish_reason: 'stop' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    ctrl.updateSettings({
      providers: [
        {
          id: 'p200k',
          name: '200K 模型',
          baseUrl: 'https://mock.test/v1',
          apiKey: 'k',
          activeModel: 'claude-sonnet-4',
          modelConfigs: [
            { id: 'claude-sonnet-4', capabilities: { vision: true, tools: true, thinking: true, canDisableThinking: true, effort: null, maxInputTokens: 200_000, maxOutputTokens: 16_384 } },
          ],
        },
      ],
      activeProvider: 'p200k',
      contextChars: 80_000, // 即使旧字段是 80000，窗口分母必须严格采用模型的 200_000！
    });

    await ctrl.selectSession(doc.id);
    const insight = ctrl.state.ctxBySession[doc.id];
    assert.equal(insight.window, 200_000, '窗口分母必须以模型 maxInputTokens=200000 为唯一真理');
    assert.ok(insight.toolTokens > 0, '应计入工具 Schema token 占用');

    const cr = await ctrl.compactSession(doc.id);
    assert.equal(cr.ok, true, cr.error);
    const updated = await repo.get(doc.id);
    assert.equal(updated.messages.length, 16, '非破坏压缩：界面历史消息 16 条完整保留');
    assert.match(updated.compact.summary, /讨论了前几轮核心问题/);

    // buildContext 使用摘要替代早期消息
    const wire = buildContext(updated.messages, {
      system: 'sys',
      compactSummary: updated.compact.summary,
      coveredUntilMsgId: updated.compact.coveredUntilMsgId,
    });
    assert.match(String(wire[1].content), /\[历史对话摘要\]/);
    assert.ok(wire.length < 16, '发给模型的实际消息条数明显缩短');
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});
