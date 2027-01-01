import test from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';

function installNodeGlobals() {
  globalThis.window ??= {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };
  globalThis.document ??= { visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} };
}

function memKv() {
  const m = new Map();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), remove: (k) => m.delete(k) };
}

class CopyRepo extends MemoryRepo {
  async get(id) { return structuredClone(await super.get(id)); }
  async put(doc) { await super.put(structuredClone(doc)); }
}

function makeSeededDoc() {
  const doc = createSession('原会话');
  for (let i = 1; i <= 8; i++) {
    doc.messages.push({ id: `u_${i}`, at: i * 10, role: 'user', content: `用户第 ${i} 轮提问：${'内容'.repeat(30)}` });
    doc.messages.push({ id: `a_${i}`, at: i * 10 + 1, role: 'assistant', content: `助手第 ${i} 轮详细回答：${'细节'.repeat(30)}` });
  }
  return doc;
}

async function makeController(repo) {
  const ctrl = new AppController();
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
    memory: { enabled: false },
  });
  await ctrl.selectSession(repo.docId);
  return ctrl;
}

test('慢摘要期间并发改名与新消息不被旧文档覆盖', async (t) => {
  installNodeGlobals();
  const repo = new CopyRepo();
  const doc = makeSeededDoc();
  await repo.put(doc);
  const origFetch = globalThis.fetch;

  // 先完成 init（桥探测用 404 的 fetch），再换上可 gate 的模型 fetch
  globalThis.fetch = async () => new Response('nope', { status: 404 });
  const ctrl = new AppController();
  await ctrl.init(repo, memKv());
  ctrl.updateSettings({
    providers: [
      {
        id: 'p200k', name: '200K 模型', baseUrl: 'https://mock.test/v1', apiKey: 'k', activeModel: 'claude-sonnet-4',
        modelConfigs: [{ id: 'claude-sonnet-4', capabilities: { vision: true, tools: true, thinking: true, canDisableThinking: true, effort: null, maxInputTokens: 200_000, maxOutputTokens: 16_384 } }],
      },
    ],
    activeProvider: 'p200k',
    memory: { enabled: false },
  });
  await ctrl.selectSession(doc.id);

  let releaseModel;
  const modelGate = new Promise((r) => { releaseModel = r; });
  let modelHits = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/~native/')) return new Response('nope', { status: 404 });
    modelHits += 1;
    await modelGate;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '摘要：讨论了前几轮核心问题' }, finish_reason: 'stop' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  t.after(() => { globalThis.fetch = origFetch; ctrl.stopPolling(); });

  const compacting = ctrl.compactSession(doc.id);
  await new Promise((r) => setTimeout(r, 30)); // 摘要请求已发出、正被 gate 挂住
  assert.equal(modelHits, 1, '摘要请求应已发出');

  // 并发改名（控制器入口）+ 压缩期间新增用户消息（直接落库，模拟另一写路径）
  await ctrl.renameSession(doc.id, '并发改名后的会话');
  const withNew = await repo.get(doc.id);
  withNew.messages.push({ id: 'u_9', at: 99, role: 'user', content: '压缩期间新来的消息' });
  await repo.put(withNew);

  releaseModel();
  const res = await compacting;
  assert.equal(res.ok, true, res.error);

  const final = await repo.get(doc.id);
  assert.equal(final.title, '并发改名后的会话', '并发改名不得被压缩前旧文档覆盖');
  assert.ok(final.messages.some((m) => m.id === 'u_9'), '压缩期间新增消息不得被旧文档覆盖');
  assert.match(final.compact.summary, /核心问题/);
  assert.equal(final.messages.length, 17, '全部消息完整保留（16 原始 + 1 新增）');
  assert.equal(final.messages.filter((m) => m.role === 'assistant').length, 8, '历史助手消息不被破坏');
});

test('覆盖边界消息在摘要期间被删除：摘要拒绝写入、历史不回滚', async (t) => {
  installNodeGlobals();
  const repo = new CopyRepo();
  const doc = makeSeededDoc();
  await repo.put(doc);
  const origFetch = globalThis.fetch;

  globalThis.fetch = async () => new Response('nope', { status: 404 });
  const ctrl = new AppController();
  await ctrl.init(repo, memKv());
  ctrl.updateSettings({
    providers: [
      {
        id: 'p200k', name: '200K 模型', baseUrl: 'https://mock.test/v1', apiKey: 'k', activeModel: 'claude-sonnet-4',
        modelConfigs: [{ id: 'claude-sonnet-4', capabilities: { vision: true, tools: true, thinking: true, canDisableThinking: true, effort: null, maxInputTokens: 200_000, maxOutputTokens: 16_384 } }],
      },
    ],
    activeProvider: 'p200k',
    memory: { enabled: false },
  });
  await ctrl.selectSession(doc.id);

  let releaseModel;
  const modelGate = new Promise((r) => { releaseModel = r; });
  globalThis.fetch = async (url) => {
    if (String(url).includes('/~native/')) return new Response('nope', { status: 404 });
    await modelGate;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '摘要' }, finish_reason: 'stop' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  t.after(() => { globalThis.fetch = origFetch; ctrl.stopPolling(); });

  const compacting = ctrl.compactSession(doc.id);
  await new Promise((r) => setTimeout(r, 30));
  await ctrl.deleteMessage(doc.id, 'a_2'); // 删除覆盖边界内消息 → 摘要范围失效
  releaseModel();
  const res = await compacting;
  assert.equal(res.ok, false, '覆盖边界变化后摘要应拒绝写入');

  const final = await repo.get(doc.id);
  assert.equal(final.messages.length, 15, '删除保持生效，不回滚');
  assert.equal(final.compact, undefined, '未写入失效摘要');
});
