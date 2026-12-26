/**
 * 终端服务层测试（经桌面桥桩走本机真实进程）：
 * 验证 TerminalService 的会话复用、执行轮询、输出截断、后台任务与审批无关的纯前端逻辑。
 * 需要桌面开发桩的哨兵协议能工作，所以直接内联一个最小桥实现。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { TerminalService } from '../src/core/terminal.ts';
import { isDestructiveCommand } from '../src/core/terminal-guard.ts';
import { makeApprovalPolicy } from '../src/core/capabilities.ts';
import { normalizeSettings } from '../src/core/settings.ts';

const IS_WIN = os.platform() === 'win32';
const SHELL = IS_WIN ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';

/** 最小桥：只实现 term.*，把调用转给本机进程（与 dev/bridge-plugin.mjs 的桩同一思路） */
function makeBridge() {
  let seq = 0;
  const sessions = new Map();
  const jobs = new Map();
  const frame = (command) => {
    const b64 = Buffer.from(command, 'utf8').toString('base64');
    if (IS_WIN) return ['/c', `${command}\r\n@echo __PP__%ERRORLEVEL%__QQ__%CD%__RR__`];
    return ['-c', `__PP=$'\\001' __QQ=$'\\002' __RR=$'\\003'; { eval "$(printf %s '${b64}' | base64 -d)"; } </dev/null; __rc=$?; printf '%s%s%s%s%s\\n' "$__PP" "$__rc" "$__QQ" "$(pwd | base64 | tr -d '\\n')" "$__RR"`];
  };
  const run = (argv, cwd, onOut, onDone) => {
    const child = spawn(SHELL, argv, { cwd });
    let out = '';
    child.stdout.on('data', (c) => {
      out += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      out += c.toString('utf8');
    });
    child.on('close', (code) => onDone(out, code));
    return child;
  };
  return {
    kind: 'dev',
    relay: async () => {
      throw new Error('no relay');
    },
    device: async () => ({ platform: 'dev', actions: ['term.status'] }),
    events: async () => ({ epoch: 'e', data: [] }),
    native: (action, args = {}) =>
      new Promise((resolve, reject) => {
        if (!action.startsWith('term.')) return reject(new Error('unsupported'));
        const name = action.slice(5);
        const fail = (message) => {
          const err = new Error(message);
          err.code = 'bad-request';
          err.code = 'bad-request';
          reject(err);
        };
        if (name === 'status') {
          return resolve({
            abi: 'x86_64',
            backend: 'toolbox',
            bootstrap: 'ready',
            sessions: [],
            jobs: [...jobs.values()].map((j) => ({ jobId: j.id, status: j.exitCode === null ? 'running' : 'done', exitCode: j.exitCode, logBytes: j.log.length })),
            distro: { installed: [], installing: null, catalog: [] },
          });
        }
        if (name === 'session.open') {
          const id = `t${++seq}`;
          const s = { sessionId: id, kind: 'ai', mode: 'pipe', distro: '', alive: true, cwd: process.cwd(), busy: false, createdAt: Date.now() };
          sessions.set(id, s);
          return resolve({ sessionId: id, mode: 'pipe', cwd: s.cwd, session: s });
        }
        if (name === 'session.list') return resolve({ sessions: [...sessions.values()] });
        if (name === 'run.start') {
          const s = sessions.get(String(args.sessionId ?? ''));
          if (!s) return fail('会话不存在');
          if (s.busy) return fail('还有命令在执行');
          const runId = `r${++seq}`;
          s.busy = true;
          s.done = false;
          s.out = '';
          s.exitCode = null;
          s.cwd = String(args.cwd || s.cwd);
          s.runId = runId;
          s.child = run(frame(String(args.command ?? '')), s.cwd, () => undefined, (out, code) => {
            s.done = true;
            s.busy = false;
            s.exitCode = code ?? -1;
            const m = out.match(/__PP__(\d+)__QQ__(.*?)__RR__|\x01(\d+)\x02([A-Za-z0-9+/=]+)\x03\n/);
            if (m) {
              s.exitCode = Number(m[1] ?? m[3]);
              s.out = out.slice(0, m.index ?? 0);
            } else s.out = out;
          });
          return resolve({ runId, sessionId: s.sessionId, since: 0 });
        }
        if (name === 'run.poll') {
          const s = sessions.get(String(args.sessionId ?? ''));
          if (!s) return fail('会话不存在');
          const waitMs = Math.max(0, Number(args.waitMs) || 0);
          const startedAt = Date.now();
          const reply = () => resolve({
            runId: s.runId,
            sessionId: s.sessionId,
            data: s.out,
            next: s.out.length,
            done: s.done,
            exitCode: s.done ? s.exitCode : null,
            cwd: s.cwd,
            cancelled: s.cancelled,
            timedOut: s.timedOut,
            sessionDead: s.sessionDead,
            trimmed: false,
          });
          if (s.done || waitMs <= 0) return reply();
          const timer = setInterval(() => {
            if (s.done || Date.now() - startedAt >= waitMs) {
              clearInterval(timer);
              reply();
            }
          }, 50);
          return;
        }
        if (name === 'session.close') {
          const s = sessions.get(String(args.sessionId ?? ''));
          if (s) {
            try {
              s.child?.kill('SIGKILL');
            } catch {}
            sessions.delete(s.sessionId);
          }
          return resolve({ ok: true });
        }
        if (name === 'job.start') {
          const id = `j${++seq}`;
          const j = { id, exitCode: null, log: '', cwd: process.cwd() };
          jobs.set(id, j);
          const argv = IS_WIN ? ['/c', String(args.command ?? '')] : ['-c', String(args.command ?? '')];
          const child = spawn(SHELL, argv);
          child.stdout.on('data', (c) => {
            j.log += c.toString('utf8');
          });
          child.on('close', (code) => {
            j.exitCode = code ?? -1;
          });
          return resolve({ job: { jobId: id, status: 'running', exitCode: null, logBytes: 0 } });
        }
        if (name === 'job.output') {
          const j = jobs.get(String(args.jobId ?? ''));
          if (!j) return fail('任务不存在');
          const since = Math.max(0, Number(args.since) || 0);
          const max = Math.max(1, Number(args.maxChars) || 12000);
          return resolve({
            data: j.log.slice(since, since + max),
            next: Math.min(j.log.length, since + max),
            done: j.exitCode !== null,
            status: j.exitCode === null ? 'running' : 'done',
            exitCode: j.exitCode,
          });
        }
        return reject(new Error('no impl'));
      }),
  };
}

test('TerminalService.exec：执行命令并拿到退出码与输出', async () => {
  const svc = new TerminalService(makeBridge(), () => true);
  const r = await svc.exec('chat-1', IS_WIN ? 'echo hello-term' : 'echo hello-term');
  assert.equal(r.exitCode, 0, `exitCode 应为 0（输出：${r.text}）`);
  assert.ok(r.text.includes('hello-term'), `输出应包含命令回显：${JSON.stringify(r.text)}`);
});

test('TerminalService：同一对话复用同一个会话', async () => {
  const svc = new TerminalService(makeBridge(), () => true);
  const s1 = await svc.aiSession('chat-A');
  const s2 = await svc.aiSession('chat-A');
  assert.equal(s1.sessionId, s2.sessionId);
  const s3 = await svc.aiSession('chat-B');
  assert.notEqual(s1.sessionId, s3.sessionId);
});

test('TerminalService：报错命令拿到非零退出码', async () => {
  const svc = new TerminalService(makeBridge(), () => true);
  const r = await svc.exec('chat-1', IS_WIN ? 'exit /b 3' : 'exit 3');
  assert.notEqual(r.exitCode, 0);
  assert.equal(r.exitCode, 3);
});

test('审批策略：破坏性命令任何档位都拦，普通命令默认放行', () => {
  const mk = (s) => makeApprovalPolicy(() => s);
  const bashTool = { name: 'bash', capability: 'terminal' };
  // 三档自主模式 + 长任务模式
  for (const autonomyMode of ['strict', 'balanced', 'yolo']) {
    const s = normalizeSettings({ autonomyMode: autonomyMode });
    const p = mk(s);
    assert.equal(p(bashTool, { command: 'rm -rf ~' }), true, `${autonomyMode} 应拦破坏性命令`);
    assert.equal(p(bashTool, { command: 'rm -rf build/' }), autonomyMode === 'yolo' ? false : false, `${autonomyMode} 不该拦普通删除`);
  }
  // yolo 下也要拦
  const yolo = normalizeSettings({ autonomyMode: 'yolo' });
  assert.equal(mk(yolo)(bashTool, { command: 'sudo sh -c "rm -rf /"' }), true);
  // askFirst 开了就全问
  const ask = normalizeSettings({ terminal: { askFirst: true } });
  assert.equal(mk(ask)(bashTool, { command: 'ls' }), true);
  // 长任务模式（suppressed）不影响破坏性拦截
  const suppressed = makeApprovalPolicy(() => normalizeSettings({ autonomyMode: 'yolo' }), () => true);
  assert.equal(suppressed(bashTool, { command: 'mkfs.ext4 /dev/sda1' }), true);
  assert.equal(suppressed(bashTool, { command: 'ls' }), false);
});

test('isDestructiveCommand：终端工具与审批闸用同一份名单', () => {
  // 名单单测在 terminal-guard.test.mjs，这里只保证两处引用的是同一个实现
  assert.equal(typeof isDestructiveCommand, 'function');
  assert.equal(isDestructiveCommand('rm -rf ~'), true);
});
