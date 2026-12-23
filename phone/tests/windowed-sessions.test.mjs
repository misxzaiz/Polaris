/** 多窗口对话轮播页（windowedSessionIds + 单一消息权威）单测 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController, MAX_WINDOWED_SESSIONS } from '../src/app/controller.ts';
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

function sseReply(text) {
  const enc = new TextEncoder();
  const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
  let sent = false;
  return new Response(
    new ReadableStream({
      pull(ctrl) {
        if (!sent) {
          sent = true;
          ctrl.enqueue(enc.encode(payload));
        } else {
          ctrl.close();
        }
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

const WINDOWED_KEY = 'polaris-phone.windowed-sessions';

test('打开历史对话自动追加至窗口末尾，且不打乱已有窗口顺序', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const a = createSession('A');
  const b = createSession('B');
  const c = createSession('C');
  a.messages.push({ id: 'ma', role: 'user', at: 1, content: 'A旧消息' });
  b.messages.push({ id: 'mb', role: 'user', at: 2, content: 'B旧消息' });
  c.messages.push({ id: 'mc', role: 'user', at: 3, content: 'C旧消息' });
  await repo.put(a);
  await repo.put(b);
  await repo.put(c);

  const kv = memKv();
  const ctrl = new AppController();
  await ctrl.init(repo, kv);
  assert.deepEqual(ctrl.state.windowedSessionIds, [], '启动时未显式打开的历史对话默认不在多窗口内');

  await ctrl.selectSession(a.id);
  await ctrl.selectSession(b.id);
  await ctrl.selectSession(c.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, b.id, c.id], '按打开顺序追加到末尾');
  assert.equal(kv.get(WINDOWED_KEY), JSON.stringify([a.id, b.id, c.id]));

  // 切回已在窗口中的 A，顺序保持固定不动
  await ctrl.selectSession(a.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, b.id, c.id], '切回已有窗口不改变位置');
});

test('顺序固定：在末位窗口发消息并收到回复，窗口顺序绝不乱跳', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const a = createSession('A');
  const b = createSession('B');
  const c = createSession('C');
  await repo.put(a);
  await repo.put(b);
  await repo.put(c);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/~native/')) return new Response('nope', { status: 404 });
    return sseReply('收到回复');
  };
  try {
    const ctrl = new AppController();
    await ctrl.init(repo, memKv());
    ctrl.updateSettings({
      providers: [{ id: 'p1', name: 'Test', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'gpt-4o' }],
      activeProvider: 'p1',
    });

    await ctrl.selectSession(a.id);
    await ctrl.selectSession(b.id);
    await ctrl.selectSession(c.id);
    assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, b.id, c.id]);

    // 在 C 发消息并等待完成
    await ctrl.send('C发的新消息');
    assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, b.id, c.id], '发消息更新 updatedAt 后窗口顺序仍保持 [A, B, C]');
    assert.ok(ctrl.state.messagesBySession[c.id]?.some((m) => m.content === '收到回复'), '单一消息权威含最新回复');
    assert.equal(ctrl.state.messages, ctrl.state.messagesBySession[c.id], 'state.messages 与 messagesBySession[sid] 同引用镜像');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('调整位置：moveWindowToFront 与 togglePinSession 置顶联动移至首位', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const a = createSession('A');
  const b = createSession('B');
  const c = createSession('C');
  await repo.put(a);
  await repo.put(b);
  await repo.put(c);

  const ctrl = new AppController();
  await ctrl.init(repo, memKv());
  await ctrl.selectSession(a.id);
  await ctrl.selectSession(b.id);
  await ctrl.selectSession(c.id);

  ctrl.moveWindowToFront(c.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [c.id, a.id, b.id], '一键前置应移到第 1 位');

  await ctrl.togglePinSession(b.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [b.id, c.id, a.id], '置顶会话时同步前置到第 1 位');
});

test('关闭窗口：仅移出视图不删会话；关闭当前激活窗自动切相邻窗口', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const a = createSession('A');
  const b = createSession('B');
  const c = createSession('C');
  a.messages.push({ id: 'm1', role: 'user', at: 1, content: '保留内容' });
  await repo.put(a);
  await repo.put(b);
  await repo.put(c);

  const ctrl = new AppController();
  await ctrl.init(repo, memKv());
  await ctrl.selectSession(a.id);
  await ctrl.selectSession(b.id);
  await ctrl.selectSession(c.id);
  await ctrl.selectSession(b.id);

  // 关闭当前激活的中间窗口 B → 优先切右侧 C
  ctrl.closeWindowedSession(b.id);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, c.id]);
  assert.equal(ctrl.state.sessionId, c.id, '关闭中间激活窗应自动切到右侧窗口 C');
  assert.equal(ctrl.state.messagesBySession[b.id], undefined, '关闭窗口后应释放其消息缓存');

  // 关闭当前激活的末尾窗口 C → 无右则切左侧 A
  ctrl.closeWindowedSession(c.id);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id]);
  assert.equal(ctrl.state.sessionId, a.id, '关闭末尾激活窗应自动切到左侧窗口 A');

  // 关闭最后一个窗口 A → 进入空态但会话档案仍在
  ctrl.closeWindowedSession(a.id);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(ctrl.state.windowedSessionIds, []);
  assert.equal(ctrl.state.sessionId, null);
  const doc = await repo.get(a.id);
  assert.ok(doc && doc.messages.length === 1, '关闭窗口绝不删除会话档案');
});

test('上限策略：toggleWindowedSession 超上限拒绝提示；selectSession 打开历史自动淘汰最早非激活/非置顶窗口', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const docs = [];
  for (let i = 0; i < MAX_WINDOWED_SESSIONS + 2; i++) {
    const d = createSession(`会话${i}`);
    if (i === 0) d.pinned = true;
    docs.push(d);
    await repo.put(d);
  }
  const ctrl = new AppController();
  await ctrl.init(repo, memKv());

  for (let i = 0; i < MAX_WINDOWED_SESSIONS; i++) {
    ctrl.toggleWindowedSession(docs[i].id);
  }
  assert.equal(ctrl.state.windowedSessionIds.length, MAX_WINDOWED_SESSIONS);

  // 抽屉手动开关超上限拒绝并提示
  ctrl.toggleWindowedSession(docs[MAX_WINDOWED_SESSIONS].id);
  assert.equal(ctrl.state.windowedSessionIds.length, MAX_WINDOWED_SESSIONS);
  assert.ok(ctrl.state.toast, '超上限应弹出提示');

  // 直接打开一个不在窗口内的历史对话：应淘汰最早的非置顶/非激活窗口（跳过已置顶的 docs[0]，淘汰 docs[1]）
  await ctrl.selectSession(docs[MAX_WINDOWED_SESSIONS].id);
  assert.equal(ctrl.state.windowedSessionIds.length, MAX_WINDOWED_SESSIONS);
  assert.equal(ctrl.state.windowedSessionIds.includes(docs[0].id), true, '置顶窗口应优先保留');
  assert.equal(ctrl.state.windowedSessionIds.includes(docs[1].id), false, '最早非置顶窗口应被淘汰');
  assert.equal(ctrl.state.windowedSessionIds[MAX_WINDOWED_SESSIONS - 1], docs[MAX_WINDOWED_SESSIONS].id, '新打开会话追加至末尾');
});

test('启动对账与预加载：剔除已删 id 并并发预加载所有窗口会话消息', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const a = createSession('A');
  const b = createSession('B');
  a.messages.push({ id: 'ma', role: 'user', at: 1, content: 'A历史' });
  b.messages.push({ id: 'mb', role: 'user', at: 2, content: 'B历史' });
  await repo.put(a);
  await repo.put(b);

  const kv = memKv();
  kv.set(WINDOWED_KEY, JSON.stringify([a.id, b.id, 'ghost-id', a.id]));

  const ctrl = new AppController();
  await ctrl.init(repo, kv);
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, b.id], '去重并剔除 ghost-id');

  // 等启动预加载完成
  for (let k = 0; k < 30 && (!ctrl.state.messagesBySession[a.id] || !ctrl.state.messagesBySession[b.id]); k++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(ctrl.state.messagesBySession[a.id]?.[0]?.content, 'A历史');
  assert.equal(ctrl.state.messagesBySession[b.id]?.[0]?.content, 'B历史');
});

test('多路径写入同步：deleteMessage / 后台 send 均实时同步至 messagesBySession，切换不丢内容', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const a = createSession('A');
  const b = createSession('B');
  a.messages.push(
    { id: 'm1', role: 'user', at: 1, content: '第一句' },
    { id: 'm2', role: 'assistant', at: 2, content: '第一答' },
  );
  await repo.put(a);
  await repo.put(b);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/~native/')) return new Response('nope', { status: 404 });
    return sseReply('后台答复');
  };
  try {
    const ctrl = new AppController();
    await ctrl.init(repo, memKv());
    ctrl.updateSettings({
      providers: [{ id: 'p1', name: 'Test', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'gpt-4o' }],
      activeProvider: 'p1',
    });

    await ctrl.selectSession(a.id);
    await ctrl.selectSession(b.id);
    assert.equal(ctrl.state.messagesBySession[a.id]?.length, 2, '切走后 A 的完整消息保留在单一缓存');

    // 在 B 激活时删除非激活窗口 A 的一条消息
    await ctrl.deleteMessage(a.id, 'm2');
    assert.equal(ctrl.state.messagesBySession[a.id]?.length, 1, '非激活窗口删消息应实时同步');

    // 在 B 激活时往非激活窗口 A 后台发消息
    await ctrl.send('后台追问', { sessionId: a.id });
    assert.ok(
      ctrl.state.messagesBySession[a.id]?.some((m) => m.content === '后台追问'),
      '后台发的用户消息应同步进窗口缓存',
    );
    assert.ok(
      ctrl.state.messagesBySession[a.id]?.some((m) => m.content === '后台答复'),
      '后台回复应同步进窗口缓存',
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('删除会话：同步剔除窗口列表并切换到相邻窗口', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const a = createSession('A');
  const b = createSession('B');
  await repo.put(a);
  await repo.put(b);

  const ctrl = new AppController();
  await ctrl.init(repo, memKv());
  await ctrl.selectSession(a.id);
  await ctrl.selectSession(b.id);
  await ctrl.selectSession(a.id);

  await ctrl.deleteSession(a.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [b.id]);
  assert.equal(ctrl.state.sessionId, b.id, '删除激活会话后自动切到相邻窗口 B');
  assert.equal(ctrl.state.messagesBySession[a.id], undefined);
});

test('后台窗口完成/报错未读态：非激活窗跑完记 done、报错记 error，切入查看即清除', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const a = createSession('A');
  const b = createSession('B');
  await repo.put(a);
  await repo.put(b);

  let mode = 'ok';
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/~native/')) return new Response('nope', { status: 404 });
    if (mode === 'err') return new Response('boom', { status: 500 });
    return sseReply('后台完成回复');
  };
  try {
    const ctrl = new AppController();
    await ctrl.init(repo, memKv());
    ctrl.updateSettings({
      providers: [{ id: 'p1', name: 'Test', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'gpt-4o' }],
      activeProvider: 'p1',
    });

    await ctrl.selectSession(a.id);
    await ctrl.selectSession(b.id);
    assert.equal(ctrl.state.sessionId, b.id);

    // 1) A 在后台跑完 → 标记 done；当前激活的 B 不标
    mode = 'ok';
    await ctrl.send('后台任务1', { sessionId: a.id });
    assert.equal(ctrl.state.windowNoticeBySession[a.id], 'done', '后台窗口完成应点亮 done 未读态');
    assert.equal(ctrl.state.windowNoticeBySession[b.id], undefined);

    // 2) 切入 A 查看 → 未读态清除
    await ctrl.selectSession(a.id);
    assert.equal(ctrl.state.windowNoticeBySession[a.id], undefined, '切入查看后应自动清除未读态');

    // 3) 切回 B，A 在后台出错 → 标记 error
    await ctrl.selectSession(b.id);
    mode = 'err';
    await ctrl.send('后台失败任务', { sessionId: a.id });
    assert.equal(ctrl.state.windowNoticeBySession[a.id], 'error', '后台窗口出错应点亮 error 未读态');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('窗口批量管理与微调：moveWindowBy、closeOtherWindows、closeIdleWindows', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const a = createSession('A');
  const b = createSession('B');
  const c = createSession('C');
  const d = createSession('D');
  a.pinned = true; // 置顶窗：清理空闲时应保留
  await repo.put(a);
  await repo.put(b);
  await repo.put(c);
  await repo.put(d);

  const ctrl = new AppController();
  await ctrl.init(repo, memKv());
  await ctrl.selectSession(a.id);
  await ctrl.selectSession(b.id);
  await ctrl.selectSession(c.id);
  await ctrl.selectSession(d.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, b.id, c.id, d.id]);

  // 左移/右移微调
  ctrl.moveWindowBy(c.id, -1);
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, c.id, b.id, d.id], '左移一位');
  ctrl.moveWindowBy(c.id, 1);
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, b.id, c.id, d.id], '右移一位');
  ctrl.moveWindowBy(a.id, -1); // 边界保护
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, b.id, c.id, d.id], '首位左移应无副作用');

  // 清理空闲窗口：当前激活 D + 置顶 A 保留，空闲 B/C 被清理
  const removed = ctrl.closeIdleWindows();
  assert.equal(removed, 2, '应清理 2 个空闲非置顶非激活窗口');
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, d.id]);
  assert.equal(ctrl.state.messagesBySession[b.id], undefined);
  assert.equal(ctrl.state.messagesBySession[c.id], undefined);

  // 关闭其他窗口：仅留 A（当前激活 D 被关，自动切到 A）
  ctrl.closeOtherWindows(a.id);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id]);
  assert.equal(ctrl.state.sessionId, a.id, '关闭其他窗口若移出当前激活窗，应自动切到保留窗');
  assert.ok(await repo.get(d.id), '关闭其他窗口绝不删除会话档案');
});
