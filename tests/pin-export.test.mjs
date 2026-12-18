/**
 * v0.9 回归：会话置顶、导出 Markdown。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRepo, createSession, toMeta } from '../src/core/sessions.ts';

test('置顶：pinned 会话排最前，其余按更新时间', async () => {
  const repo = new MemoryRepo();
  const a = createSession('普通旧会话');
  a.updatedAt = 1000;
  a.messages.push({ id: 'm1', role: 'user', at: 1000, content: 'hi' });
  const b = createSession('置顶会话');
  b.updatedAt = 500; // 更旧，但置顶
  b.pinned = true;
  b.messages.push({ id: 'm2', role: 'user', at: 500, content: 'pin me' });
  const c = createSession('普通新会话');
  c.updatedAt = 2000;
  c.messages.push({ id: 'm3', role: 'user', at: 2000, content: 'new' });
  for (const d of [a, b, c]) await repo.put(d);
  const list = await repo.list();
  assert.equal(list[0].title, '置顶会话');
  assert.equal(list[0].pinned, true);
  assert.equal(list[1].title, '普通新会话');
  assert.equal(list[2].title, '普通旧会话');
  // meta 保留 pinned
  assert.equal(toMeta(b).pinned, true);
  assert.equal(toMeta(a).pinned, undefined);
});

// ---------- v1.0.1：导出 Markdown（sessionToMarkdown） ----------

test('sessionToMarkdown：标题/双方消息/思考折叠/工具行/错误行齐全', async () => {
  const { sessionToMarkdown, createSession } = await import('../src/core/sessions.ts');
  const doc = createSession('测试会话');
  doc.messages.push({ id: 'm1', role: 'user', at: 1, content: '帮我看看电脑上的文件' });
  doc.messages.push({
    id: 'm2',
    role: 'assistant',
    at: 2,
    content: '已经看完了，共 3 个文件。',
    reasoning: '用户要我看文件，我先列出目录。',
    tools: [
      { id: 't1', name: 'computer_list', args: { path: 'D:\work' }, status: 'done', durationMs: 1200 },
      { id: 't2', name: 'computer_read', args: { path: 'D:\work\a.txt' }, status: 'error', result: '没有权限' },
    ],
    stopped: 'done',
  });
  const md = sessionToMarkdown(doc);
  assert.match(md, /^# 测试会话/);
  assert.match(md, /## 🧑 我/);
  assert.match(md, /帮我看看电脑上的文件/);
  assert.match(md, /## 🤖 Polaris/);
  assert.match(md, /已经看完了/);
  assert.match(md, /<details><summary>思考过程<\/summary>/);
  assert.match(md, /用户要我看文件/);
  assert.match(md, /🔧 \*\*computer_list\*\*（done · 1.2s\）/);
  assert.match(md, /🔧 \*\*computer_read\*\*（error）/);
  // 多条消息保持顺序
  assert.ok(md.indexOf('帮我看看电脑上的文件') < md.indexOf('已经看完了'));
});

test('sessionToMarkdown：错误结束的消息带告警行', async () => {
  const { sessionToMarkdown, createSession } = await import('../src/core/sessions.ts');
  const doc = createSession('x');
  doc.messages.push({ id: 'm1', role: 'user', at: 1, content: 'hi' });
  doc.messages.push({ id: 'm2', role: 'assistant', at: 2, content: '', stopped: 'error', error: '模型没有返回任何内容' });
  const md = sessionToMarkdown(doc);
  assert.match(md, /⚠️ 模型没有返回任何内容/);
});
