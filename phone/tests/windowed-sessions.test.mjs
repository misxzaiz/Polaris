/** 多窗口对话轮播页（windowedSessionIds）单测：开关/上限/关闭不删会话/持久化对账/新会话自动加入/删除剔除 */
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

const WINDOWED_KEY = 'polaris-phone.windowed-sessions';

function makeRepo() {
  return new MemoryRepo();
}

test('开关窗口显示：toggle 加入/移出，不切换激活会话', async () => {
  installNodeGlobals();
  const repo = makeRepo();
  const a = createSession('A');
  const b = createSession('B');
  await repo.put(a);
  await repo.put(b);
  const kv = memKv();
  const ctrl = new AppController();
  await ctrl.init(repo, kv);
  await ctrl.selectSession(a.id);

  ctrl.toggleWindowedSession(a.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id], 'toggle 应加入集合');
  assert.equal(ctrl.state.sessionId, a.id, 'toggle 不切换激活会话');
  assert.equal(kv.get(WINDOWED_KEY), JSON.stringify([a.id]), '集合应持久化到 kv');

  ctrl.toggleWindowedSession(b.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id, b.id]);

  ctrl.toggleWindowedSession(a.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [b.id], '再 toggle 应移出');
  assert.equal(kv.get(WINDOWED_KEY), JSON.stringify([b.id]));
});

test('上限约束：超过 MAX_WINDOWED_SESSIONS 拒绝并提示，不静默截断', async () => {
  installNodeGlobals();
  const repo = makeRepo();
  const docs = [];
  for (let i = 0; i < MAX_WINDOWED_SESSIONS + 2; i++) {
    const d = createSession(`会话${i}`);
    docs.push(d);
    await repo.put(d);
  }
  const ctrl = new AppController();
  await ctrl.init(repo, memKv());

  for (let i = 0; i < MAX_WINDOWED_SESSIONS; i++) {
    ctrl.toggleWindowedSession(docs[i].id);
  }
  assert.equal(ctrl.state.windowedSessionIds.length, MAX_WINDOWED_SESSIONS);

  ctrl.toggleWindowedSession(docs[MAX_WINDOWED_SESSIONS].id);
  assert.equal(ctrl.state.windowedSessionIds.length, MAX_WINDOWED_SESSIONS, '超上限应被拒绝');
  assert.equal(ctrl.state.windowedSessionIds.includes(docs[MAX_WINDOWED_SESSIONS].id), false);
  assert.ok(ctrl.state.toast, '超上限应有 toast 提示');
});

test('关闭窗口不删会话：closeWindowedSession 仅移出集合，会话数据保留', async () => {
  installNodeGlobals();
  const repo = makeRepo();
  const a = createSession('A');
  a.messages.push({ id: 'm1', role: 'user', at: 1, content: '历史消息' });
  await repo.put(a);
  const ctrl = new AppController();
  await ctrl.init(repo, memKv());
  await ctrl.selectSession(a.id);
  ctrl.toggleWindowedSession(a.id);

  ctrl.closeWindowedSession(a.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [], '关闭仅移出集合');
  const doc = await repo.get(a.id);
  assert.ok(doc, '会话档案仍存在');
  assert.equal(doc.messages.length, 1, '会话消息不删');
});

test('持久化对账：kv 中已删除会话的陈旧 id 在启动时剔除', async () => {
  installNodeGlobals();
  const repo = makeRepo();
  const a = createSession('A');
  const b = createSession('B');
  await repo.put(a);
  await repo.put(b);
  const kv = memKv();
  kv.set(WINDOWED_KEY, JSON.stringify([a.id, b.id, 'ghost-id']));
  await repo.remove(b.id);

  const ctrl = new AppController();
  await ctrl.init(repo, kv);
  assert.deepEqual(ctrl.state.windowedSessionIds, [a.id], '启动对账剔除不存在与已删除的 id');
});

test('删除会话同步剔除窗口集合', async () => {
  installNodeGlobals();
  const repo = makeRepo();
  const a = createSession('A');
  const b = createSession('B');
  await repo.put(a);
  await repo.put(b);
  const ctrl = new AppController();
  await ctrl.init(repo, memKv());
  ctrl.toggleWindowedSession(a.id);
  ctrl.toggleWindowedSession(b.id);

  await ctrl.deleteSession(a.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [b.id], '删除会话后窗口集合同步剔除');
});

test('切走会话时窗口缓存同步最新消息（内容缺失回归）', async () => {
  installNodeGlobals();
  const repo = makeRepo();
  const a = createSession('A');
  const b = createSession('B');
  a.messages.push({ id: 'm1', role: 'user', at: 1, content: '旧消息' });
  await repo.put(a);
  await repo.put(b);
  const ctrl = new AppController();
  const kv = memKv();
  globalThis.fetch = async () => new Response('{}', { status: 404 });
  await ctrl.init(repo, kv);

  // A 激活并开窗，B 开窗（B 触发懒加载缓存）
  await ctrl.selectSession(a.id);
  ctrl.toggleWindowedSession(a.id);
  ctrl.toggleWindowedSession(b.id);

  // 激活期间 A 新增消息（模拟 state.messages 更新后的切走场景）
  // 直接预置 B 的缓存（旧数据），然后激活 A 发消息，切到 B，再验证 A 的缓存被覆盖为最新
  await ctrl.selectSession(b.id); // B 激活触发 A 缓存写入（含旧消息）
  const cachedA_old = ctrl.state.messagesBySession[a.id];
  assert.ok(Array.isArray(cachedA_old), 'A 应有窗口缓存');

  // 激活 A，往 state.messages 塞新消息（模拟激活期间新内容），再切走
  await ctrl.selectSession(a.id);
  ctrl.store.set((s) => ({
    messages: [...s.messages, { id: 'm2', role: 'user', at: 2, content: '激活期间新消息' }],
  }));
  await ctrl.selectSession(b.id);

  const cachedA_new = ctrl.state.messagesBySession[a.id];
  assert.ok(cachedA_new, '切走后 A 缓存应存在');
  assert.ok(
    cachedA_new.some((m) => m.id === 'm2'),
    '切走时 A 缓存必须覆盖为最新消息（旧缓存不跳过）——窗口格内容缺失回归',
  );
  assert.ok(cachedA_new.length >= (cachedA_old?.length ?? 0), '缓存消息数不应减少');
});

test('新会话 send 自动加入窗口集合；历史恢复（selectSession）不自动加入', async () => {
  installNodeGlobals();
  const repo = makeRepo();
  const old = createSession('历史会话');
  old.messages.push({ id: 'm1', role: 'user', at: 1, content: '旧消息' });
  await repo.put(old);

  const ctrl = new AppController();
  const kv = memKv();
  globalThis.fetch = async () => new Response('{}', { status: 404 });
  await ctrl.init(repo, kv);
  ctrl.updateSettings({
    providers: [{ id: 'p1', name: 'Test', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'gpt-4o' }],
    activeProvider: 'p1',
  });

  // 历史恢复：只激活，不开窗
  await ctrl.selectSession(old.id);
  assert.deepEqual(ctrl.state.windowedSessionIds, [], 'selectSession 历史会话不自动入窗口集合');

  // 新会话：发消息创建后自动入集合
  await ctrl.newSession();
  const sendP = ctrl.send('新会话第一条');
  // send 内部先落库再流式；轮询等 sessionId 出现
  for (let k = 0; k < 40 && !ctrl.state.sessionId; k++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(ctrl.state.sessionId, 'send 后应有激活会话');
  assert.deepEqual(ctrl.state.windowedSessionIds, [ctrl.state.sessionId], '新会话自动加入窗口集合');
  await sendP.catch(() => {});
});
