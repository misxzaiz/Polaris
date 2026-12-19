/**
 * v0.2.0 回归：多工作区 + 免审核（本轮不再问）。
 * 覆盖：
 * - settings：workspaces/defaultWorkspace 整形（空键丢弃、默认工作区必须指向存在的别名）
 * - capabilities：computer_exec 不带 cwd 用默认工作区；带别名 cwd 解析；read/write/list 别名+相对路径解析；Windows 盘符绝对路径不误判
 * - prompt：系统提示词注入工作区清单
 * - 审批策略：grantOnceForTurn 后本轮不再拦截，重开一条策略又恢复
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCapabilities, makeApprovalPolicy } from '../src/core/capabilities.ts';
import { normalizeSettings } from '../src/core/settings.ts';
import { buildSystemPrompt } from '../src/core/prompt.ts';

const WS_SETTINGS = {
  computer: {
    baseUrl: 'http://192.168.1.8:7797',
    token: 't',
    askFirst: true,
    name: 'pc',
    workspaces: { work: 'D:\\work', pics: '/home/u/pics', '': '/should-drop', bad: '  ' },
    defaultWorkspace: 'work',
  },
};

/** 记录每个工具实际发出去的请求参数的假电脑客户端 */
function spyComputer() {
  const calls = { exec: [], list: [], read: [], write: [] };
  return {
    calls,
    ping: async () => ({ name: 'pc', os: 'win', version: '1', shell: 'bash', caps: { exec: true, read: true, write: true, screenshot: true }, roots: ['D:\\work'] }),
    exec: async (o) => { calls.exec.push(o); return { exitCode: 0, stdout: '', stderr: '', truncated: false, durationMs: 1 }; },
    list: async (p) => { calls.list.push(p); return []; },
    read: async (p, m) => { calls.read.push([p, m]); return { path: p, encoding: 'utf8', content: 'x', size: 1, truncated: false }; },
    write: async (p, c) => { calls.write.push([p, c]); return { path: p, bytes: c.length }; },
    screenshot: async () => { throw new Error('no'); },
  };
}

function setup(settings = WS_SETTINGS) {
  const computer = spyComputer();
  const s = normalizeSettings(settings);
  const caps = buildCapabilities({
    bridge: {
      kind: 'web',
      device: async () => ({ platform: 'web' }),
      native: async () => { throw new Error('no'); },
      relay: async () => { throw new Error('no'); },
      events: async () => [],
    },
    settings: () => s,
    computer,
  });
  const tool = (name) => caps.flatMap((c) => c.tools).find((t) => t.name === name);
  return { caps, tool, computer, settings: s };
}

// ---------- settings 整形 ----------

test('工作区设置：空键空值丢弃，默认工作区必须指向真实别名', () => {
  const s = normalizeSettings(WS_SETTINGS);
  assert.deepEqual(s.computer.workspaces, { work: 'D:\\work', pics: '/home/u/pics' });
  assert.equal(s.computer.defaultWorkspace, 'work');
  // 默认别名不存在：丢弃而非留一个悬空引用
  const s2 = normalizeSettings({ computer: { ...WS_SETTINGS.computer, defaultWorkspace: 'nope' } });
  assert.equal(s2.computer.defaultWorkspace, '');
  // 旧数据（没有 workspaces 字段）整形成空表
  const old = normalizeSettings({ computer: { baseUrl: 'http://x', token: 't', askFirst: false, name: '' } });
  assert.deepEqual(old.computer.workspaces, {});
  assert.equal(old.computer.defaultWorkspace, '');
});

// ---------- 能力：路径解析 ----------

test('computer_exec：不带 cwd 时用默认工作区，带别名 cwd 时解析', async () => {
  const { tool, computer } = setup();
  await tool('computer_exec').run({ cmd: 'ls' });
  await tool('computer_exec').run({ cmd: 'ls', cwd: 'pics' });
  await tool('computer_exec').run({ cmd: 'ls', cwd: 'D:\\somewhere' });
  assert.equal(computer.calls.exec[0].cwd, 'D:\\work');
  assert.equal(computer.calls.exec[1].cwd, '/home/u/pics');
  assert.equal(computer.calls.exec[2].cwd, 'D:\\somewhere');
});

test('computer_read/write/list：别名:相对路径 解析成绝对路径；Windows 盘符不误判', async () => {
  const { tool, computer } = setup();
  await tool('computer_read').run({ path: 'work:notes/a.txt' });
  await tool('computer_write').run({ path: 'pics:2026/a.png', content: 'hi' });
  await tool('computer_list').run({ path: 'D:\\work\\sub' });
  // Windows 盘符 C:\ / D:/ 形式是绝对路径，不是「别名:相对路径」
  await tool('computer_read').run({ path: 'D:/abs/x.txt' });
  assert.equal(computer.calls.read[0][0], 'D:\\work\\notes\\a.txt');
  assert.equal(computer.calls.write[0][0], '/home/u/pics/2026/a.png');
  assert.equal(computer.calls.list[0], 'D:\\work\\sub');
  assert.equal(computer.calls.read[1][0], 'D:/abs/x.txt');
});

test('没配工作区时行为与旧版一致：cwd 原样传，不给也不硬塞', async () => {
  const { tool, computer } = setup({ computer: { baseUrl: 'http://x', token: 't', askFirst: true, name: '' } });
  await tool('computer_exec').run({ cmd: 'ls' });
  await tool('computer_exec').run({ cmd: 'ls', cwd: '/any/dir' });
  assert.equal(computer.calls.exec[0].cwd, undefined);
  assert.equal(computer.calls.exec[1].cwd, '/any/dir');
});

// ---------- prompt 注入 ----------

test('系统提示词注入工作区清单（含默认标记）', () => {
  const s = normalizeSettings(WS_SETTINGS);
  const p = buildSystemPrompt(s, {
    now: new Date(),
    device: { platform: 'web' },
    caps: ['电脑'],
    computer: { name: 'pc', os: 'win', version: '1', shell: 'bash', caps: { exec: true, read: true, write: true, screenshot: true }, roots: [] },
    memory: [],
  });
  assert.match(p, /电脑工作区：work（默认）=D:\\work；pics=\/home\/u\/pics/);
  assert.match(p, /工作区名:相对路径/);
});

// ---------- 审批策略：免审 ----------

test('审批策略：suppressed 免审与恢复', async () => {
  const { tool } = setup();
  const mk = (suppressed) => makeApprovalPolicy(() => normalizeSettings(WS_SETTINGS), suppressed);
  assert.equal(mk()(tool('computer_exec'), {}), true, '没豁免时 mutating 电脑工具要问');
  let flag = true;
  const policy = mk(() => flag);
  assert.equal(policy(tool('computer_exec'), {}), false, '用户点过「不再逐条确认」后免审');
  assert.equal(policy(tool('computer_write'), {}), false);
  assert.equal(policy(tool('clipboard_write'), {}), false, '非电脑工具本来就不问');
  flag = false;
  assert.equal(policy(tool('computer_exec'), {}), true, '撤掉免审（重开 askFirst）后恢复询问');
  assert.equal(mk(() => true)(tool('computer_read'), {}), false, '只读工具本来就不问');
});

test('askFirst=false（设置里直接关掉）时全程不问，与豁免无关', () => {
  const { tool } = setup();
  const policy = makeApprovalPolicy(() => normalizeSettings({ ...WS_SETTINGS, computer: { ...WS_SETTINGS.computer, askFirst: false } }));
  assert.equal(policy(tool('computer_exec'), {}), false);
});
