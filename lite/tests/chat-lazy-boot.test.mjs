/**
 * chat-lite 冷启动懒加载（index stubs）测试：
 * - sync.pull 分流：冷会话只拉「最近 RECENT_PULL_LIMIT 个 + 置顶」全文，其余建桩；
 * - applyIndexStubs：索引条目 → messages:[] 桩会话进列表（不覆盖已有全文）；
 * - applyServerSnapshot 到达即出桩集合；hydrateSession 拉全文替换（在途去重）。
 * store 打包打法与 chat-store-delta.test.mjs 一致（esbuild CJS）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';

execSync('npx esbuild plugins/chat-lite/sync.ts --bundle --platform=node --format=cjs --external:react --external:react-dom --alias:@sdk=' + process.cwd().replace(/\\/g, '/') + '/plugins/sdk/index.ts --outfile=tests/.lazy-sync.cjs', { stdio: 'pipe' });
execSync('npx esbuild plugins/chat-lite/store.ts --bundle --platform=node --format=cjs --external:react --external:react-dom --alias:@sdk=' + process.cwd().replace(/\\/g, '/') + '/plugins/sdk/index.ts --outfile=tests/.lazy-store.cjs', { stdio: 'pipe' });
const require_ = createRequire(import.meta.url);
const syncMod = require_('./.lazy-sync.cjs');
const storeMod = require_('./.lazy-store.cjs');

const { createSync } = syncMod;

/** 最小 fetch 桩：索引返回 entries；全文按需返回（含 window/document/EventSource DOM 桩） */
function fakeFetch(indexEntries, fullById) {
  const calls = { index: 0, full: [] };
  globalThis.window = globalThis.window ?? globalThis;
  globalThis.document = globalThis.document ?? { addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' };
  globalThis.EventSource = globalThis.EventSource ?? class { constructor() { throw new Error('no-es'); } };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/chat/sessions/index-events')) return { ok: false };
    if (u === '/api/chat/sessions' || u.startsWith('/api/chat/sessions?')) {
      calls.index += 1;
      return { ok: true, text: async () => JSON.stringify({ sessions: indexEntries, tombstones: [], running: {} }), headers: new Map() };
    }
    const m = u.match(/\/api\/chat\/sessions\/([^/?]+)/);
    if (m && fullById[m[1]]) {
      calls.full.push(m[1]);
      return { ok: true, text: async () => JSON.stringify(fullById[m[1]]), headers: new Map() };
    }
    return { ok: false, status: 404, text: async () => '{"error":"nf"}', headers: new Map() };
  };
  return calls;
}

function makeEntries(n) {
  const base = Date.now();
  return Array.from({ length: n }, (_, i) => ({
    id: `s-cold-${i}`,
    title: `会话${i}`,
    createdAt: base - i * 1000,
    updatedAt: base - i * 1000,
    msgCount: 5,
    lastMsgPreview: 'p',
    version: 1,
  }));
}

test('① 冷启动分流：30 个冷会话只全文拉 20 个，其余 10 个建桩', async () => {
  const entries = makeEntries(30);
  const fullById = {};
  for (const e of entries) fullById[e.id] = { session: { id: e.id, title: e.title, createdAt: e.createdAt, messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: 1 }] }, version: 1, updatedAt: e.updatedAt };
  const calls = fakeFetch(entries, fullById);

  const stubApplied = [];
  let snapshotApplied = 0;
  const handle = createSync({
    applyServerSnapshot: () => { snapshotApplied += 1; },
    applyTombstone: () => {},
    applyIndexStubs: (es) => { stubApplied.push(...es.map((e) => e.id)); return true; },
    setStatus: () => {},
    onRunning: () => {},
    onConflict: () => {},
    getState: () => ({ sessions: [], versions: {}, dirty: new Set(), activeId: null }),
    isStreaming: () => false,
  });
  handle.start();
  await new Promise((r) => setTimeout(r, 300));
  handle.stop();

  assert.equal(calls.full.length, 20, `全文拉取应为 20，实际 ${calls.full.length}`);
  assert.equal(stubApplied.length, 10, `建桩应为 10，实际 ${stubApplied.length}`);
  assert.ok(snapshotApplied >= 20);
});

test('② 置顶冷会话恒拉全文（不吃 20 限额）', async () => {
  const entries = makeEntries(25);
  entries[24].pinned = true; // 最老的一个置顶
  const fullById = {};
  for (const e of entries) fullById[e.id] = { session: { id: e.id, title: e.title, createdAt: e.createdAt, messages: [] }, version: 1, updatedAt: e.updatedAt };
  const calls = fakeFetch(entries, fullById);

  const stubApplied = [];
  const handle = createSync({
    applyServerSnapshot: () => {},
    applyTombstone: () => {},
    applyIndexStubs: (es) => { stubApplied.push(...es.map((e) => e.id)); return true; },
    setStatus: () => {},
    onRunning: () => {},
    onConflict: () => {},
    getState: () => ({ sessions: [], versions: {}, dirty: new Set(), activeId: null }),
    isStreaming: () => false,
  });
  handle.start();
  await new Promise((r) => setTimeout(r, 300));
  handle.stop();

  assert.ok(calls.full.includes('s-cold-24'), '置顶冷会话必须拉全文');
  assert.equal(calls.full.length, 21, `20 限额 + 1 置顶，实际 ${calls.full.length}`);
  assert.equal(stubApplied.length, 4);
});

test('③ 宿主不认 applyIndexStubs（返回 false）→ 回退全量', async () => {
  const entries = makeEntries(30);
  const fullById = {};
  for (const e of entries) fullById[e.id] = { session: { id: e.id, title: e.title, createdAt: e.createdAt, messages: [] }, version: 1, updatedAt: e.updatedAt };
  const calls = fakeFetch(entries, fullById);

  const handle = createSync({
    applyServerSnapshot: () => {},
    applyTombstone: () => {},
    applyIndexStubs: () => false, // 老宿主：不认桩
    setStatus: () => {},
    onRunning: () => {},
    onConflict: () => {},
    getState: () => ({ sessions: [], versions: {}, dirty: new Set(), activeId: null }),
    isStreaming: () => false,
  });
  handle.start();
  await new Promise((r) => setTimeout(r, 300));
  handle.stop();

  assert.equal(calls.full.length, 30, `回退应全量 30，实际 ${calls.full.length}`);
});

test('④ applyIndexStubs：桩进列表不覆盖全文会话；快照到达出桩集合', async () => {
  const store = storeMod;
  // 预置一个全文会话 s-have
  store.applyServerSnapshot({ session: { id: 's-have', title: '已有', createdAt: 1, messages: [{ id: 'm0', role: 'user', content: 'x', createdAt: 1 }] }, version: 1, updatedAt: 1 });
  const ok = store.applyIndexStubs([
    { id: 's-have', title: '不应覆盖', createdAt: 1, updatedAt: 1, msgCount: 9, lastMsgPreview: '', version: 2 },
    { id: 's-stub', title: '桩会话', createdAt: 2, updatedAt: 2, msgCount: 3, lastMsgPreview: 'p', version: 1 },
  ]);
  assert.equal(ok, true);
  const st1 = store.useSessionStore.getState();
  const have = st1.sessions.find((s) => s.id === 's-have');
  assert.equal(have.messages.length, 1, '已有全文会话不被桩覆盖');
  const stub = st1.sessions.find((s) => s.id === 's-stub');
  assert.ok(stub, '桩会话进列表');
  assert.equal(stub.messages.length, 0);

  // 快照到达 → 出桩集合（applyServerSnapshot 内部 stubIds.delete）
  store.applyServerSnapshot({ session: { id: 's-stub', title: '桩会话', createdAt: 2, messages: [{ id: 'm1', role: 'user', content: 'hello', createdAt: 2 }] }, version: 1, updatedAt: 2 });
  const st2 = store.useSessionStore.getState();
  assert.equal(st2.sessions.find((s) => s.id === 's-stub').messages.length, 1, '快照替换桩正文');
});
