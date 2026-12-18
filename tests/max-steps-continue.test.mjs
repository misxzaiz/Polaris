import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo, createSession, sessionToMarkdown } from '../src/core/sessions.ts';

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
      visibilityState: 'visible',
      hidden: false,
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

function sseJson(chunks) {
  const enc = new TextEncoder();
  const payload = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('AppController：达到 maxSteps 自动快速总结并落盘提示，支持一键继续与临时加轮继续', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const doc = createSession('轮数上限测试');
  await repo.put(doc);

  let phase = 'first';
  let callIdx = 0;
  let boostToolCalls = 0;
  const seenBodies = [];

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/~native/')) return new Response('nope', { status: 404 });
    const body = JSON.parse(String(init?.body ?? '{}'));
    seenBodies.push(body);
    callIdx += 1;

    if (phase === 'first') {
      if (callIdx === 1) {
        // 第 1 轮：调用免审批内置工具 time_now（上限为 1，跑完即触顶）
        return sseJson([
          {
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: 'tc_1', type: 'function', function: { name: 'time_now', arguments: '{}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
          },
        ]);
      }
      // 第 2 轮：无工具收尾快速总结
      return sseJson([
        {
          choices: [
            {
              delta: { content: '已查到当前时间，剩余步骤：整理成提醒清单。是否需要我继续执行？' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 24, total_tokens: 124 },
        },
      ]);
    }

    // 第二阶段：点「加轮继续」后，连续调 2 次工具（超过原 settings.maxSteps=1），然后正常收敛
    if (boostToolCalls < 2) {
      boostToolCalls += 1;
      return sseJson([
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: `tc_b_${boostToolCalls}`, type: 'function', function: { name: 'time_now', arguments: '{}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        },
      ]);
    }
    return sseJson([
      {
        choices: [
          {
            delta: { content: '已继续完成剩余步骤，清单整理完毕。' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 140, completion_tokens: 18, total_tokens: 158 },
      },
    ]);
  };

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    ctrl.updateSettings({
      providers: [{ id: 'p1', name: 'Test', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'gpt-4o' }],
      activeProvider: 'p1',
      maxSteps: 1,
      followup: { enabled: false, mode: 'inline', count: 3, maxTurns: 6, modelRef: null },
    });

    await ctrl.selectSession(doc.id);
    await ctrl.send('帮我查下时间并整理成提醒清单');

    // 验证第 1 阶段：第 2 次请求不带 tools，且落盘保留了总结正文与 max_steps 提示文案
    assert.equal(seenBodies.length, 2, '1 轮工具 + 1 轮快速总结');
    assert.equal(seenBodies[1].tools, undefined, '收尾总结轮不应再传 tools');

    const saved1 = await repo.get(doc.id);
    const asst1 = saved1?.messages.at(-1);
    assert.equal(asst1?.role, 'assistant');
    assert.equal(asst1?.stopped, 'max_steps');
    assert.match(String(asst1?.content), /是否需要我继续执行/);
    assert.match(String(asst1?.error), /已连续调用 1 轮工具/);
    assert.match(sessionToMarkdown(saved1), /⏸ 已连续调用 1 轮工具/);

    // 验证第 2 阶段：点击「加轮继续」后本轮临时放宽轮数，可连续调 2 次工具并顺利收尾，且不污染永久设置
    phase = 'boost';
    ctrl.continueAfterMaxSteps({ boostSteps: true, sessionId: doc.id });
    for (let k = 0; k < 60 && (ctrl.state.turns[doc.id] || (await repo.get(doc.id))?.messages.length < 4); k++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const saved2 = await repo.get(doc.id);
    const asst2 = saved2?.messages.at(-1);
    assert.equal(boostToolCalls, 2, '加轮继续应允许超过原 maxSteps=1 的多轮工具调用');
    assert.equal(asst2?.stopped, 'done');
    assert.match(String(asst2?.content), /清单整理完毕/);
    assert.equal(ctrl.state.settings.maxSteps, 1, '临时加轮继续不得篡改永久 maxSteps 设置');
  } finally {
    globalThis.fetch = origFetch;
  }
});
