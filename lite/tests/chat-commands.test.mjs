/**
 * chat-commands 测试：slash/core.ts 纯逻辑（token 匹配/排序/模板/goal 解析/MRU）
 * + server.mjs 的 session_goal 工具（stub registry + stub host.kv）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findSlashToken,
  matchScore,
  rankItems,
  groupRank,
  parseTemplateVars,
  expandTemplate,
  parseGoalCommand,
  loadMru,
  pushMru,
  MRU_KEY,
} from '../plugins/chat-commands/slash/core.ts';
import { createServerPart } from '../plugins/chat-commands/server.mjs';

/* ── findSlashToken ────────────────────────────────────────────────────── */

test('findSlashToken: 行首 / 命中', () => {
  const t = findSlashToken('/goal', 5);
  assert.ok(t);
  assert.equal(t.start, 0);
  assert.equal(t.body, 'goal');
});

test('findSlashToken: 空格后 / 命中，正文已带参数时只取光标前段', () => {
  const text = '请帮我 /dev-testing';
  const t = findSlashToken(text, text.length);
  assert.ok(t);
  assert.equal(t.body, 'dev-testing');
  // 光标停在 token 中间（/go 的 caret=3 → body 'go'；caret=2 → '/g'）
  const t2 = findSlashToken('/go', 3);
  assert.ok(t2);
  assert.equal(t2.body, 'go');
  const t3 = findSlashToken('/go', 2);
  assert.ok(t3);
  assert.equal(t3.body, 'g');
});

test('findSlashToken: 刚敲下 / 即命中（body 空串）', () => {
  const t = findSlashToken('hi /', 4);
  assert.ok(t);
  assert.equal(t.body, '');
});

test('findSlashToken: 词中 / 不命中（URL/路径/邮箱/普通斜杠）', () => {
  assert.equal(findSlashToken('https://x.com/a', 15), null);
  assert.equal(findSlashToken('D:/foo/bar', 10), null);
  assert.equal(findSlashToken('a/b', 3), null);
  assert.equal(findSlashToken('user@mail/a', 11), null);
});

test('findSlashToken: 光标离开 token 区域不命中', () => {
  const text = '/goal 目标正文';
  assert.equal(findSlashToken(text, 0), null);
  const t = findSlashToken(text, 13); // 行尾
  assert.equal(t, null); // 与 token 之间隔着空格
});

test('findSlashToken: 括号/标点后也算词边界', () => {
  const t = findSlashToken('（测试）/ok', 7);
  assert.ok(t);
  assert.equal(t.body, 'ok');
});

test('findSlashToken: caret 越界安全', () => {
  assert.equal(findSlashToken('/a', 99), null);
  assert.equal(findSlashToken('/a', -1), null);
});

/* ── matchScore / rankItems ────────────────────────────────────────────── */

test('matchScore: 精确 > 前缀 > 关键词 > 描述', () => {
  const base = { id: 'x', title: '/goal' };
  assert.equal(matchScore({ ...base, title: '/goal' }, 'goal'), 100);
  assert.ok(matchScore({ ...base, title: '/goalx' }, 'goal') >= 80);
  assert.ok(matchScore({ ...base, keywords: ['目标'] }, '目标') >= 90);
  assert.ok(matchScore({ ...base, hint: '登记 goal 用' }, 'goal') >= 30);
  assert.equal(matchScore({ ...base }, '完全无关'), -1);
  assert.equal(matchScore({ ...base }, ''), 0);
});

test('rankItems: 得分排序 + MRU 加权置顶 + limit 截断', () => {
  const items = [
    { id: 'a', title: '/apple', group: 'A' },
    { id: 'b', title: '/banana', group: 'A' },
    { id: 'c', title: '/cherry', group: 'A', hint: '很像 apple 的东西' },
  ];
  const ranked = rankItems(items, 'app', ['c']);
  assert.equal(ranked[0]?.id, 'a');
  // 空查询时 MRU 置顶
  const ranked2 = rankItems(items, '', ['c']);
  assert.equal(ranked2[0]?.id, 'c');
  // limit
  assert.ok(rankItems(items, '', [], 2).length <= 2);
});

test('groupRank: 已知组序在前，未知组排最后', () => {
  assert.ok(groupRank('命令') < groupRank('技能'));
  assert.equal(groupRank('不存在组'), 10);
});

/* ── 片段模板 ──────────────────────────────────────────────────────────── */

test('parseTemplateVars: 去重保序 + 剔除自动变量', () => {
  const vars = parseTemplateVars('请 review {{file}}，注意 {{file}} 和 {{date}} 与 {{focus}}');
  assert.deepEqual(vars, ['file', 'focus']);
});

test('expandTemplate: 用户变量 + 自动变量 + 缺失变量为空串', () => {
  const out = expandTemplate('今天 {{date}} {{timeOfDay}}，处理 {{file}} 完毕', { file: 'a.ts' }, new Date(2026, 0, 2, 20, 5));
  assert.match(out, /^今天 2026-01-02 晚上，处理 a\.ts 完毕$/);
});

test('expandTemplate: 无模板变量时原样返回', () => {
  assert.equal(expandTemplate('纯文本模板', {}), '纯文本模板');
});

/* ── /goal 解析 ────────────────────────────────────────────────────────── */

test('parseGoalCommand: set/status/done/abandon/none', () => {
  assert.deepEqual(parseGoalCommand('/goal 完成登录页重构'), { kind: 'set', text: '完成登录页重构' });
  assert.deepEqual(parseGoalCommand('/goal'), { kind: 'status' });
  assert.deepEqual(parseGoalCommand('/goal-done'), { kind: 'done' });
  assert.deepEqual(parseGoalCommand('/goal-abandon'), { kind: 'abandon' });
  assert.deepEqual(parseGoalCommand('/goal-clear '), { kind: 'abandon' });
  assert.deepEqual(parseGoalCommand('/goals 多了 s'), { kind: 'none' });
  assert.deepEqual(parseGoalCommand('普通消息 /goal'), { kind: 'none' });
});

test('parseGoalCommand: 长前缀优先（/goal-done 不会被当 set）', () => {
  const p = parseGoalCommand('/goal-done 多余字');
  assert.equal(p.kind, 'done');
});

/* ── MRU ───────────────────────────────────────────────────────────────── */

test('loadMru/pushMru: 头插去重 + 截断 + 坏数据容错', () => {
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  assert.deepEqual(loadMru(storage), []);
  let mru = pushMru('a', storage);
  assert.deepEqual(mru, ['a']);
  mru = pushMru('b', storage);
  assert.deepEqual(mru, ['b', 'a']);
  mru = pushMru('a', storage);
  assert.deepEqual(mru, ['a', 'b']);
  for (let i = 0; i < 12; i++) mru = pushMru(`x${i}`, storage);
  assert.ok(mru.length <= 8);
  // 坏数据
  const bad = { getItem: () => '{oops', setItem: () => {} };
  assert.deepEqual(loadMru(bad), []);
  assert.equal(MRU_KEY, 'chat-commands.mru.v1');
});

/* ── session_goal 工具（stub registry / host.kv） ──────────────────────── */

function stubKv() {
  const m = new Map();
  return {
    get: (ns, k) => (m.has(`${ns}.${k}`) ? m.get(`${ns}.${k}`) : null),
    set: (ns, k, v) => m.set(`${ns}.${k}`, v),
    keys: (ns) => [...m.keys()].filter((x) => x.startsWith(`${ns}.`)),
  };
}

function loadTool() {
  const reg = { tools: [], registerTool(t) { this.tools.push(t); } };
  createServerPart({ registry: reg });
  assert.equal(reg.tools.length, 1);
  return reg.tools[0];
}

test('session_goal: set→get→done→abandon 全链路', async () => {
  const tool = loadTool();
  const host = { kv: stubKv() };
  const run = { sessionId: 's1' };
  const call = async (args) => tool.invoke({ args, run, call: { id: 'c1' }, host });

  let r = await call({ action: 'get' });
  assert.equal(r.ok, true);
  assert.match(r.stdout, /没有登记目标/);

  r = await call({ action: 'set', text: '完成 X' });
  assert.equal(r.ok, true);

  r = await call({ action: 'get' });
  assert.equal(r.ok, true);
  const g = JSON.parse(r.stdout);
  assert.equal(g.text, '完成 X');
  assert.equal(g.status, 'active');

  r = await call({ action: 'done' });
  assert.equal(r.ok, true);
  const g2 = JSON.parse((await call({ action: 'get' })).stdout);
  assert.equal(g2.status, 'done');

  r = await call({ action: 'abandon' });
  assert.equal(r.ok, true);
  r = await call({ action: 'get' });
  assert.match(r.stdout, /没有登记目标/);
});

test('session_goal: set 缺 text 报错 + unknown action 报错', async () => {
  const tool = loadTool();
  const host = { kv: stubKv() };
  const run = { sessionId: 's2' };
  let r = await tool.invoke({ args: { action: 'set' }, run, call: { id: 'c' }, host });
  assert.equal(r.ok, false);
  assert.match(r.stderr, /text/);
  r = await tool.invoke({ args: { action: 'wat' }, run, call: { id: 'c' }, host });
  assert.equal(r.ok, false);
  assert.match(r.stderr, /unknown action/);
});
