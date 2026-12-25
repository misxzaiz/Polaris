/**
 * 多窗口流式输出卡顿根因专项回归测试：
 * 1. onBlocks/onDelta/onReasoning/onToolArgsDelta 统一进 40ms 合批，杜绝逐 token 同步 store.set 风暴；
 * 2. turnActivity 仅在流式起止与审批切换时变引用，流式吐字期间引用 100% 稳定；
 * 3. runAutoBackupNow 在任意窗口流式输出期自动延后避让（手动 force 仍放行）；
 * 4. IdbRepo.list() 元数据内存缓存避免每次对话完结全表 getAll()，连接回收后自动失效重建；
 * 5. splitMarkdownForStreaming 正确按顶层空行切分且不拆断围栏代码块。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';
import { IdbRepo } from '../src/core/sessions-idb.ts';
import { splitMarkdownForStreaming } from '../src/core/markdown.ts';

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

test('流式合批与 turnActivity 稳定：80 个高频 SSE 分片被合批，且吐字期间 turnActivity 零变动', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const doc = createSession('高频流式测试');
  await repo.put(doc);

  const enc = new TextEncoder();
  const burstEvents = [];
  for (let i = 0; i < 40; i++) {
    burstEvents.push(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `思${i}` } }] })}\n\n`);
  }
  for (let i = 0; i < 40; i++) {
    burstEvents.push(`data: ${JSON.stringify({ choices: [{ delta: { content: `字${i}` } }] })}\n\n`);
  }
  burstEvents.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
  burstEvents.push('data: [DONE]\n\n');
  const fullPayload = burstEvents.join('');

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/~native/')) return new Response('nope', { status: 404 });
    let sent = false;
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(enc.encode(fullPayload));
          } else {
            controller.close();
          }
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  };

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    ctrl.updateSettings({
      providers: [{ id: 'p1', name: 'Test', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'gpt-4o' }],
      activeProvider: 'p1',
    });
    await ctrl.selectSession(doc.id);

    let turnsChangeCount = 0;
    let activityChangeCount = 0;
    let prevTurns = ctrl.state.turns;
    let prevActivity = ctrl.state.turnActivity;
    const unsub = ctrl.store.subscribe(() => {
      const s = ctrl.state;
      if (s.turns !== prevTurns) {
        turnsChangeCount += 1;
        prevTurns = s.turns;
      }
      if (s.turnActivity !== prevActivity) {
        activityChangeCount += 1;
        prevActivity = s.turnActivity;
      }
    });

    await ctrl.send('请快速输出 80 个分片');
    unsub();

    // 80 个分片若未合批会触发 >=80 次 turns 变更；合批后（开始 + 1~2 次 flush + 结束）应远小于 15 次
    assert.ok(turnsChangeCount <= 10, `期望 turns 变更被合批至 <=10 次，实际 ${turnsChangeCount} 次`);
    // turnActivity 仅在流式开始与结束各变 1 次
    assert.equal(activityChangeCount, 2, `期望 turnActivity 仅在起止变 2 次，实际 ${activityChangeCount} 次`);
    assert.deepEqual(ctrl.state.turnActivity, {}, '流式结束后 turnActivity 应清空');

    const saved = await repo.get(doc.id);
    const lastAsst = [...saved.messages].reverse().find((m) => m.role === 'assistant');
    assert.ok(lastAsst, '应保存最终助手消息');
    assert.ok(String(lastAsst.content).includes('字0') && String(lastAsst.content).includes('字39'), '正文全部保留');
    assert.ok(String(lastAsst.reasoning).includes('思0') && String(lastAsst.reasoning).includes('思39'), '思考全部保留');
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});

test('自动备份避让流式期：有会话正在流式时非强制备份自动延后，不抢占主线程', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const doc = createSession('备份避让测试');
  await repo.put(doc);

  let releaseStream;
  const gate = new Promise((r) => {
    releaseStream = r;
  });
  let backupSaveCalls = 0;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/~native/device.info')) {
      return new Response(
        JSON.stringify({ ok: true, data: { platform: 'android', version: '14', actions: ['backup.save', 'backup.list'] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.includes('/~native/backup.save')) {
      backupSaveCalls += 1;
      return new Response(JSON.stringify({ ok: true, data: { entry: { id: 'b1', at: Date.now(), bytes: 100, sessionsCount: 1, memoryCount: 0 } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.includes('/~native/backup.list')) {
      return new Response(JSON.stringify({ ok: true, data: { entries: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.includes('/~native/')) {
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const enc = new TextEncoder();
    let step = 0;
    return new Response(
      new ReadableStream({
        async pull(controller) {
          if (step === 0) {
            step = 1;
            controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"流式开始"}}]}\n\n'));
          } else if (step === 1) {
            step = 2;
            await gate;
            controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"结束"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
          } else {
            controller.close();
          }
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  };

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    ctrl.updateSettings({
      providers: [{ id: 'p1', name: 'Test', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'gpt-4o' }],
      activeProvider: 'p1',
    });
    await ctrl.selectSession(doc.id);

    const sending = ctrl.send('开始输出');
    for (let i = 0; i < 30 && !Object.prototype.hasOwnProperty.call(ctrl.state.turnActivity, doc.id); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(Object.prototype.hasOwnProperty.call(ctrl.state.turnActivity, doc.id), '流式已启动');

    const resDuringStream = await ctrl.runAutoBackupNow('chat-reply', { force: false });
    assert.equal(resDuringStream.ok, false);
    assert.match(resDuringStream.skipped ?? '', /延后/);
    assert.equal(backupSaveCalls, 0, '流式输出期不应执行自动备份写入');

    releaseStream();
    await sending;
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});

test('IdbRepo.list() 元数据缓存命中与连接回收自动失效', async () => {
  const bucket = new Map();
  let getAllCount = 0;
  let lastDb = null;

  const fakeIdb = {
    open() {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        let closed = false;
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => ({ createIndex() {} }),
          onversionchange: null,
          onclose: null,
          close() {
            closed = true;
          },
          _forceClose() {
            closed = true;
            db.onclose?.();
          },
          transaction(_storeName, mode) {
            if (closed) {
              const e = new Error('closed');
              e.name = 'InvalidStateError';
              throw e;
            }
            const tx = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore() {
                const exec = (fn) => {
                  const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    r.result = fn();
                    r.onsuccess?.();
                    if (mode === 'readwrite') queueMicrotask(() => tx.oncomplete?.());
                  });
                  return r;
                };
                return {
                  get: (k) => exec(() => bucket.get(k)),
                  getAll: () =>
                    exec(() => {
                      getAllCount += 1;
                      return [...bucket.values()];
                    }),
                  put: (v) => exec(() => { bucket.set(v.id, v); }),
                  delete: (k) => exec(() => { bucket.delete(k); }),
                  clear: () => exec(() => { bucket.clear(); }),
                };
              },
            };
            return tx;
          },
        };
        lastDb = db;
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  };

  const repo = await IdbRepo.open('test-cache', { idb: fakeIdb });
  const s1 = createSession('会话1');
  s1.updatedAt = 100;
  const s2 = createSession('会话2');
  s2.updatedAt = 200;
  await repo.put(s1);
  await repo.put(s2);

  // 首次 list() 读取 IndexedDB
  const list1 = await repo.list();
  assert.equal(getAllCount, 1);
  assert.deepEqual(list1.map((x) => x.id), [s2.id, s1.id]);

  // 后续多次 list() 与增量 put/remove 全部命中内存缓存，不再全表 getAll
  s1.updatedAt = 300;
  await repo.put(s1);
  const list2 = await repo.list();
  assert.equal(getAllCount, 1, '增量 put 后 list() 应命中元数据缓存');
  assert.deepEqual(list2.map((x) => x.id), [s1.id, s2.id]);

  await repo.remove(s2.id);
  const list3 = await repo.list();
  assert.equal(getAllCount, 1, 'remove 后 list() 仍应命中元数据缓存');
  assert.deepEqual(list3.map((x) => x.id), [s1.id]);

  // 连接被 WebView 回收重连后，缓存自动失效并重新从 DB 读取
  lastDb._forceClose();
  const list4 = await repo.list();
  assert.equal(getAllCount, 2, '连接回收后应失效缓存并重新拉取');
  assert.deepEqual(list4.map((x) => x.id), [s1.id]);
});

test('splitMarkdownForStreaming：按顶层空行切块、保护代码块内空行与尾部活跃块', () => {
  assert.deepEqual(splitMarkdownForStreaming('单段内容'), { settled: [], tail: '单段内容' });
  assert.deepEqual(splitMarkdownForStreaming('单段末尾带空行\n\n'), { settled: [], tail: '单段末尾带空行\n\n' });

  const withFence = '```js\nconst a = 1;\n\nconst b = 2;\n```';
  assert.deepEqual(splitMarkdownForStreaming(withFence), { settled: [], tail: withFence }, '未结束或单一代码块内空行不得切分');

  const multi = '第一段\n\n```ts\nfunction f() {\n\n  return 1;\n}\n```\n\n正在输出的最后一段';
  const res = splitMarkdownForStreaming(multi);
  assert.deepEqual(res.settled, ['第一段', '```ts\nfunction f() {\n\n  return 1;\n}\n```']);
  assert.equal(res.tail, '正在输出的最后一段');

  const openFence = '前导说明\n\n```python\ndef foo():\n\n    pass';
  const resOpen = splitMarkdownForStreaming(openFence);
  assert.deepEqual(resOpen.settled, ['前导说明']);
  assert.equal(resOpen.tail, '```python\ndef foo():\n\n    pass');
});
