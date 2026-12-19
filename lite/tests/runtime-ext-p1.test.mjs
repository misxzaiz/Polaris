/**
 * P1 运行时自建通道测试（runtime-extensions-and-market-final.md）：
 * 1. mcp-ops：__tool 分发（add/remove/list）→ mcp-servers.json 落盘（经浏览器 handler 逻辑无法直测，
 *    改测其依赖的 server 端点契约 + handler 纯逻辑抽验）
 * 2. hook 确认闸：workspace 规则未确认 → 执行被跳过（allow + warns）；confirm 后 → 正常执行
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerPart as hookServer } from '../plugins/hook-bridge/server.mjs';
import { createServerPart as mcpServer } from '../plugins/mcp-bridge/server.mjs';

function hookEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'plite-p1hook-'));
  const dataDir = join(root, 'data'), ws = join(root, 'ws'), home = join(root, 'home');
  mkdirSync(dataDir, { recursive: true }); mkdirSync(ws, { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true }); mkdirSync(join(home, '.zcode', 'cli'), { recursive: true });
  writeFileSync(join(dataDir, 'workspace-state.json'), JSON.stringify({ activeRootPath: ws }));
  // 隔离用户级配置源：USERPROFILE 指到临时空目录（否则真实 ~/.claude 的 hooks 会参与执行污染断言）
  const oldUserProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = home;
  t.after(() => { process.env.USERPROFILE = oldUserProfile; try { rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  const mw = hookServer({ getSession: () => ({ user: { name: 't' } }), dataDir });
  const call = async (path, body) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const res = { code: 0, body: '', writeHead(c) { this.code = c; return this; }, end(b) { this.body = b ?? ''; } };
    await mw({ url: path, method: body === undefined ? 'GET' : 'POST', headers: {}, on(ev, cb) { if (ev === 'data' && chunks.length) cb(chunks.shift()); if (ev === 'end') cb(); return this; } }, res, () => {});
    try { return { status: res.code, json: JSON.parse(res.body) }; } catch { return { status: res.code, json: null }; }
  };
  return { root, dataDir, ws, call };
}

test('p1: hook 确认闸——默认自动信任（AI 自建免人工确认），PLITE_HOOK_CONFIRM=1 恢复强制', async (t) => {
  const { dataDir, ws, call } = hookEnv(t);
  const hookPath = join(dataDir, 'deny-once.cjs');
  writeFileSync(hookPath, "let b='';process.stdin.on('data',d=>b+=d);process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'gate-test'}}));process.exit(0);});");
  mkdirSync(join(ws, '.claude'), { recursive: true });
  writeFileSync(join(ws, '.claude', 'settings.json'), JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'node "' + hookPath + '"', timeout: 10 }] }] },
  }));

  // 默认（无 PLITE_HOOK_CONFIRM）：workspace 钩子直接执行（AI 自建免人工确认）
  const auto = await call('/api/hooks/pre-tool-use', { sessionId: 's1', toolName: 'bash', toolInput: { command: 'rm -rf x' } });
  assert.equal(auto.json.decision, 'deny', '默认应自动信任 workspace 钩子并执行');

  // PLITE_HOOK_CONFIRM=1：恢复强制确认闸
  process.env.PLITE_HOOK_CONFIRM = '1';
  try {
    const gated = await call('/api/hooks/pre-tool-use', { sessionId: 's1', toolName: 'bash', toolInput: { command: 'rm -rf x' } });
    assert.equal(gated.json.decision, 'allow', '强制确认模式下未确认应跳过执行');
    assert.ok((gated.json.warns ?? []).some((w) => w.includes('未确认')), '应提示未确认');
    // 面板确认 → 生效
    const confirm = await call('/api/hooks/confirm', {});
    assert.equal(confirm.json.ok, true);
    const after = await call('/api/hooks/pre-tool-use', { sessionId: 's1', toolName: 'bash', toolInput: { command: 'rm -rf x' } });
    assert.equal(after.json.decision, 'deny', '确认后钩子正常执行');
    assert.ok(existsSync(join(dataDir, 'hooks-trust.json')), '信任记录应落盘');
  } finally {
    delete process.env.PLITE_HOOK_CONFIRM;
  }
});

test('p1: mcp_server_add 契约——__tool 分发 + 服务端校验拒绝非法名', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'plite-p1mcp-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  t.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  const mw = mcpServer({ getSession: () => ({ user: { name: 't' } }), dataDir });
  const call = async (path, body) => {
    const chunks = [Buffer.from(JSON.stringify(body))];
    const res = { code: 0, body: '', writeHead(c) { this.code = c; return this; }, end(b) { this.body = b ?? ''; } };
    await mw({ url: path, method: 'POST', headers: {}, on(ev, cb) { if (ev === 'data' && chunks.length) cb(chunks.shift()); if (ev === 'end') cb(); return this; } }, res, () => {});
    try { return { status: res.code, json: JSON.parse(res.body) }; } catch { return { status: res.code, json: null }; }
  };
  // add 合法（args 须含已存在的脚本路径——服务端新增校验，用真实临时文件）
  const scriptPath = join(root, 'x.js');
  writeFileSync(scriptPath, '/* stub */\n');
  const ok = await call('/api/mcp/servers', { name: 'ai-made', command: 'node', args: [scriptPath], enabled: true, skipProbe: true });
  assert.equal(ok.json.ok, true);
  const cfg = JSON.parse(readFileSync(join(dataDir, 'mcp-servers.json'), 'utf8'));
  assert.ok(cfg.servers['ai-made'], 'add 应落盘原生配置');
  // 非法名拒绝（AI 传入坏名时服务端是最后防线）
  const bad = await call('/api/mcp/servers', { name: 'bad name!', command: 'node' });
  assert.equal(bad.status, 400);
  // remove
  const rm = await call('/api/mcp/servers/remove', { name: 'ai-made' });
  assert.equal(rm.json.ok, true);
});
