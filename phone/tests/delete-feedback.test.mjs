import test from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';

function memKv() {
  const kv = new Map();
  return { get: (k) => kv.get(k) ?? null, set: (k, v) => kv.set(k, v), remove: (k) => kv.delete(k) };
}

/** 删除/清空会在指定次数后抛错的仓储：验证失败时控制器不残留半删除状态 */
class FailingRemoveRepo extends MemoryRepo {
  constructor(failTimes) {
    super();
    this.failTimes = failTimes;
  }
  async remove(id) {
    if (this.failTimes-- > 0) throw new Error('IDB delete failed');
    return super.remove(id);
  }
  async clear() {
    if (this.failTimes-- > 0) throw new Error('IDB clear failed');
    return super.clear();
  }
}

async function fixture(FailRepo) {
  globalThis.window ??= { setTimeout, clearTimeout, setInterval, clearInterval, addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  globalThis.document ??= { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, querySelector: () => null };
  const repo = new FailRepo(1);
  const a = createSession('A');
  const b = createSession('B');
  for (const d of [a, b]) {
    d.messages.push({ id: `m-${d.id}`, at: 1, role: 'user', content: d.title });
    await repo.put(d);
  }
  const app = new AppController();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url) => new Response('', { status: 404 });
  await app.init(repo, memKv());
  return { app, repo, a, b, restore: () => { globalThis.fetch = oldFetch; app.stopPolling(); } };
}

test('删除失败：仓储抛错时会话保留、窗口列表不变、可重试成功', async (t) => {
  const { app, repo, a, b, restore } = await fixture(FailingRemoveRepo);
  t.after(restore);
  await app.selectSession(a.id);
  await assert.rejects(app.deleteSession(a.id), /IDB delete failed/);
  // 失败不得残留半删除状态：会话仍在库与列表里，当前会话不被切走
  assert.ok(await repo.get(a.id), '失败后会话仍存在');
  assert.equal(app.state.sessions.length, 2, '失败后列表不缩水');
  assert.equal(app.state.sessionId, a.id, '失败后不切换当前会话');
  // 重试（仓储已不再失败）应成功
  await app.deleteSession(a.id);
  assert.equal(await repo.get(a.id), null);
  assert.equal(app.state.sessions.length, 1);
  assert.equal(app.state.sessions[0].id, b.id);
});

test('清空失败：仓储 clear 抛错时整库保留且可重试', async (t) => {
  const { app, repo, a, b, restore } = await fixture(FailingRemoveRepo);
  t.after(restore);
  await assert.rejects(app.clearAllSessions(), /IDB clear failed/);
  assert.ok(await repo.get(a.id));
  assert.ok(await repo.get(b.id));
  assert.equal(app.state.sessions.length, 2, '清空失败后列表保留全部会话');
  await app.clearAllSessions();
  assert.deepEqual(await repo.list(), []);
  assert.deepEqual(app.state.sessions, []);
});
