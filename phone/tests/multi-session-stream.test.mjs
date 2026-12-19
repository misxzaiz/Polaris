import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';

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
    globalThis.document = {
      visibilityState: 'hidden',
      addEventListener() {},
      removeEventListener() {},
    };
  }
}

function memKv() {
  const m = new Map();
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => m.set(k, v),
    remove: (k) => m.delete(k),
  };
}

function sseResponse(chunks) {
  const enc = new TextEncoder();
  let i = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      const item = chunks[i++];
      if (item.wait) await item.wait;
      controller.enqueue(enc.encode(item.data));
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('并发流式隔离：会话 A 流式输出中切看会话 B，不串会话、不阻塞 B、队列不串发', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const docA = createSession('会话A');
  const docB = createSession('会话B');
  docB.messages.push({ id: 'm_b0', role: 'user', at: 1, content: 'B的历史消息' });
  await repo.put(docA);
  await repo.put(docB);

  let releaseA;
  const gateA = new Promise((r) => {
    releaseA = r;
  });
  let reqCount = 0;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/~native/device.info')) return new Response('nope', { status: 404 });
    reqCount++;
    const body = JSON.parse(String(init?.body ?? '{}'));
    const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
    if (String(lastUser).includes('A问题')) {
      return sseResponse([
        { data: 'data: {"choices":[{"delta":{"content":"A前半段"}}]}\n\n' },
        { wait: gateA, data: 'data: {"choices":[{"delta":{"content":"A后半段"},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":30,"total_tokens":150}}\n\n' },
        { data: 'data: [DONE]\n\n' },
      ]);
    }
    return sseResponse([
      { data: `data: ${JSON.stringify({ choices: [{ delta: { content: `回复:${lastUser}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\n` },
      { data: 'data: [DONE]\n\n' },
    ]);
  };

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    ctrl.updateSettings({
      providers: [{ id: 'p1', name: 'Test', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'gpt-4o' }],
      activeProvider: 'p1',
    });

    await ctrl.selectSession(docA.id);
    const turnA = ctrl.send('A问题');

    // 等 A 收到首片
    for (let k = 0; k < 30 && !ctrl.state.turns[docA.id]?.text; k++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(ctrl.state.turns[docA.id], '会话 A 应处于流式 turns 中');
    assert.equal(ctrl.state.turn?.sessionId, docA.id);

    // 给 A 排一条待发队列消息
    ctrl.enqueueText('A排队追问', docA.id);
    assert.deepEqual(ctrl.state.queuedBySession[docA.id], ['A排队追问']);

    // 切到会话 B！
    await ctrl.selectSession(docB.id);
    assert.equal(ctrl.state.sessionId, docB.id);
    assert.equal(ctrl.state.turn, null, '切到会话 B 后当前视图 turn 必须为 null，绝不能把 A 的流式贴到 B');
    assert.equal(ctrl.state.messages.length, 1);
    assert.equal(ctrl.state.messages[0].content, 'B的历史消息');
    assert.deepEqual(ctrl.state.queuedTexts, [], '切到 B 后不应显示 A 的排队队列');

    // 在 A 仍在后台流式期间，直接在 B 发消息并发运行！
    await ctrl.send('B并发问题');
    const savedB = await repo.get(docB.id);
    assert.ok(
      savedB.messages.some((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.startsWith('回复:') && m.content.includes('B并发问题')),
      '会话 B 应能在 A 流式期间独立完成对话',
    );
    assert.ok(savedB.messages.some((m) => m.usage?.promptTokens === 50), 'usage 应回落到 Msg');

    // 放行 A，并等 A 完成及其排队追问自动发回 A（绝不串到当前正看的 B）
    releaseA();
    await turnA;
    for (let k = 0; k < 40; k++) {
      const aNow = await repo.get(docA.id);
      if (aNow.messages.filter((m) => m.role === 'user').length >= 2 && !ctrl.state.turns[docA.id]) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const finalA = await repo.get(docA.id);
    const finalB = await repo.get(docB.id);
    assert.ok(finalA.messages.some((m) => m.role === 'assistant' && m.content === 'A前半段A后半段'), 'A 主回复完整保存');
    assert.ok(finalA.messages.some((m) => m.role === 'user' && m.content === 'A排队追问'), 'A 队列消息严格发回 A');
    assert.ok(!finalB.messages.some((m) => String(m.content).includes('A排队追问')), 'A 的队列绝不串到 B');
    assert.ok(reqCount >= 3);
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});
