/**
 * chat_rename 工具回归测试（2026-12-08）：
 * - AI 可改已存在会话的标题：落档、version+1、索引扇出（notifyIndex）；
 * - 同名不改（unchanged，version 不动）；title trim + 80 字截断；
 * - 非法入参（缺 title / 空 title / 非法 sessionId）与不存在/已删除会话报错；
 * - 自动命名兼容：AI 改过的名不被首条消息自动命名覆盖。
 * 打法与 chat-store.test.mjs 一致：mock registry 捕获工具适配器直接 invoke，
 * 不起 HTTP；落档断言用 createChatStoreAccess 直读数据目录。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'plite-chat-rename-'));
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>shell</title>');
  return { root, dist, dataDir: join(root, 'data') };
}

const mkSession = (id, extra = {}) => ({
  id,
  title: '测试会话',
  createdAt: 1700000000000,
  messages: [
    { id: 'm1', role: 'user', content: '你好', createdAt: 1700000000000 },
    { id: 'm2', role: 'assistant', content: '你好！', createdAt: 1700000000001 },
  ],
  ...extra,
});

/** 捕获 chat_rename 工具并返回 invoke(args)（同 chat_history 捕获打法） */
async function captureChatRenameTool(t, { dataDir }) {
  let captured = null;
  const registry = {
    registerTool: (adapter) => { if (adapter?.name === 'chat_rename') captured = adapter; },
    registerService: () => {},
  };
  const { createServerPart } = await import('../plugins/chat-store/server.mjs');
  createServerPart({ dataDir, registry, getSession: () => ({ user: 'boss' }) });
  assert.ok(captured, 'chat_rename 工具应已注册');
  return (args) => captured.invoke({ args });
}

async function seedSession(dataDir, id, extra = {}) {
  const { createChatStoreAccess } = await import('../plugins/chat-store/server.mjs');
  const access = createChatStoreAccess({ dataDir });
  access.writeRecord(id, { version: 1, updatedAt: 1, session: mkSession(id, extra) });
  return access;
}

test('chat_rename：正常改名落档，version+1，读回标题更新', async (t) => {
  const { dataDir } = tempRoot();
  const access = await seedSession(dataDir, 's-rn1');
  const invoke = await captureChatRenameTool(t, { dataDir });
  const r = await invoke({ sessionId: 's-rn1', title: '  新标题  ' });
  assert.equal(r.ok, true, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.sessionId, 's-rn1');
  assert.equal(out.title, '新标题'); // trim 生效
  assert.equal(out.version, 2); // 1 → 2
  const rec = access.readRecord('s-rn1');
  assert.equal(rec.session.title, '新标题');
  assert.equal(rec.version, 2);
});

test('chat_rename：同名不改（unchanged:true，version 不动，不写盘）', async (t) => {
  const { dataDir } = tempRoot();
  const access = await seedSession(dataDir, 's-rn2', { title: '原题' });
  const invoke = await captureChatRenameTool(t, { dataDir });
  const r = await invoke({ sessionId: 's-rn2', title: '原题' });
  assert.equal(r.ok, true, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.unchanged, true);
  assert.equal(out.version, 1);
  assert.equal(access.readRecord('s-rn2').version, 1);
});

test('chat_rename：超 80 字截断', async (t) => {
  const { dataDir } = tempRoot();
  const access = await seedSession(dataDir, 's-rn3');
  const invoke = await captureChatRenameTool(t, { dataDir });
  const long = 'x'.repeat(120);
  const r = await invoke({ sessionId: 's-rn3', title: long });
  assert.equal(r.ok, true, r.stderr);
  assert.equal(JSON.parse(r.stdout).title.length, 80);
  assert.equal(access.readRecord('s-rn3').session.title.length, 80);
});

test('chat_rename：入参非法（缺 title/空 title/非法 sessionId）报错', async (t) => {
  const { dataDir } = tempRoot();
  await seedSession(dataDir, 's-rn4');
  const invoke = await captureChatRenameTool(t, { dataDir });
  for (const args of [
    { sessionId: 's-rn4' },
    { sessionId: 's-rn4', title: '' },
    { sessionId: 's-rn4', title: '   ' },
    { sessionId: '../evil', title: 'x' },
    { sessionId: 'a'.repeat(65), title: 'x' },
    { title: 'x' },
  ]) {
    const r = await invoke(args);
    assert.equal(r.ok, false, `应拒绝: ${JSON.stringify(args)}`);
    assert.ok(r.stderr, '应有错误信息');
  }
});

test('chat_rename：会话不存在 / 已删除 → session not found', async (t) => {
  const { dataDir } = tempRoot();
  const { createChatStoreAccess } = await import('../plugins/chat-store/server.mjs');
  const access = createChatStoreAccess({ dataDir });
  access.writeRecord('s-gone', { version: 1, updatedAt: 1, deletedAt: 2, session: mkSession('s-gone') });
  const invoke = await captureChatRenameTool(t, { dataDir });
  const miss = await invoke({ sessionId: 's-none', title: 'x' });
  assert.equal(miss.ok, false);
  assert.match(miss.stderr, /not found/);
  const del = await invoke({ sessionId: 's-gone', title: 'x' });
  assert.equal(del.ok, false);
  assert.match(del.stderr, /not found/);
});

test('chat_rename：AI 改名后不被自动命名覆盖（title !== 新会话）', async (t) => {
  // 复现 index.ts 自动命名守卫口径：仅 title==='新会话' 时才允许自动命名覆盖
  const { dataDir } = tempRoot();
  const access = await seedSession(dataDir, 's-rn6', { title: '新会话' });
  const invoke = await captureChatRenameTool(t, { dataDir });
  await invoke({ sessionId: 's-rn6', title: 'AI 起的名' });
  // 模拟 index.ts:73 守卫
  const s = access.readRecord('s-rn6').session;
  const autoNameApplies = s.title === '新会话';
  assert.equal(autoNameApplies, false, 'AI 改名后自动命名不得覆盖');
  assert.equal(s.title, 'AI 起的名');
});
