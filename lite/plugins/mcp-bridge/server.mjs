/**
 * mcp-bridge 插件的服务端半边（/api/mcp/*）：MCP client 池 + 配置仓库 + 管理面。
 *
 * MCP 协议：JSON-RPC 2.0 over stdio（NDJSON），协议版本 2024-11-05。
 * 握手序列：initialize → notifications/initialized → tools/list（缓存）→ tools/call。
 * （真子进程全流程已验证：INIT_OK / TOOLS / CALL，含中文参数。）
 *
 * 配置（原生格式，唯一写目标）：<dataDir>/mcp-servers.json
 *   { "servers": { "<name>": { "command": "node", "args": ["x.js"], "env": {}, "cwd": "", "enabled": true, "timeoutMs": 30000 } } }
 *   http 型 server：{ "transport": "http", "url": "http://host:port/mcp", "headers": {}, "enabled": true, "timeoutMs": 30000 }
 *   注：stdio 型（默认，无 transport 或 transport=stdio）走子进程 NDJSON；http 型走 JSON-RPC over HTTP（fetch）。
 *
 * 端点：
 *   GET  /api/mcp/servers      → { servers: [{name, command, args, enabled, status, tools[], source}] }
 *   POST /api/mcp/servers      → { name, command, args?, env?, enabled? }        增/改（原生配置）
 *   POST /api/mcp/servers/remove { name }                                          删
 *   GET  /api/mcp/tools        → { tools: [descriptor...] }                       聚合工具描述（门控过滤后）
 *   POST /api/mcp/call         → { name, arguments } → { ok, stdout } | { ok:false, error }
 *   GET  /api/mcp/active       → { mcpServers: [{server_name, command, args}] }   CLI 引擎透传用（codebuddy）
 *   POST /api/mcp/gate         → { tool, enabled }                                per-tool 门控（存 kv）
 *
 * 安全：会话门禁；PLITE_MCP=0 禁用；启动/调用写 <dataDir>/mcp-audit.log；
 *       command 必须为字符串（对齐 ZCode schema）；启动超时 15s。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

// MCP JSON-RPC over HTTP（Streamable HTTP 传输）：POST 到 endpoint，body 为单个 JSON-RPC 请求，
// 响应为 JSON（单个 result/error 或 JSON-RPC batch）。兼容 SSE 响应的 text/event-stream 也一并解析。
// 用 node:http/https 直连（每请求一个 socket + Connection: close）而非全局 fetch（undici）：
// 避免 undici 连接池在 --test-force-exit 下产生悬挂 libuv handle（Windows libuv 断言）。
async function httpRpc(url, body, { headers = {}, timeoutMs = 30000 } = {}) {
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  const send = isHttps ? httpsRequest : httpRequest;
  const result = await new Promise((resolve, reject) => {
    const req = send(
      u,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Connection': 'close',
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode} ${res.statusMessage ?? ''} from ${url}`.trim()));
            return;
          }
          resolve({ status: res.statusCode, headers: res.headers, text: raw });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    const timer = setTimeout(() => {
      req.destroy(new Error(`MCP http 请求超时（${timeoutMs}ms）: ${url}`));
    }, timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.end(JSON.stringify(body));
  });
  const ct = String(result.headers?.['content-type'] ?? '');
  let text = result.text;
  // SSE 响应（某些 http MCP server 对 POST 也回 event-stream）：解析 data: 行拼 JSON
  if (ct.includes('text/event-stream') || text.trimStart().startsWith('event:') || text.trimStart().startsWith('data:')) {
    const datas = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
    text = datas[datas.length - 1] ?? '';
  }
  let msg;
  try { msg = JSON.parse(text); } catch { throw new Error(`MCP http 响应非 JSON: ${text.slice(0, 200)}`); }
  if (msg && Array.isArray(msg)) msg = msg.find((m) => m.id === body.id) ?? msg[0];
  if (!msg) throw new Error(`MCP http 无响应: ${url}`);
  if (msg.error) throw new Error(msg.error.message ?? String(msg.error));
  return msg.result;
}

const PROTOCOL_VERSION = '2024-11-05';
const START_TIMEOUT_MS = 15_000;
const AUDIT_PREVIEW = 400;

import { registerMcpTools } from './tool.mjs';

export function createServerPart(options = {}) {
  // 工具声明随插件：启用本插件即注册 mcp_* 前缀适配器；禁用即消失。
  if (options.registry) registerMcpTools(options.registry);
  const getSession = options.getSession;
  const verifyTempToken = options.verifyTempToken ?? ((token) => false);
  const dataDir = resolve(options.dataDir ?? '.polaris-lite');
  const hardOff = process.env.PLITE_MCP === '0';
  const configPath = join(dataDir, 'mcp-servers.json');
  const auditPath = join(dataDir, 'mcp-audit.log');
  const gatePath = join(dataDir, 'mcp-gates.json');

  /** server name → client 运行态 */
  const clients = new Map();
  /** server name → 连续启动/列工具失败次数（P2：连续 3 次自动禁用，防僵尸 server 拖慢每次聚合） */
  const failStreak = new Map();

  function loadConfig() {
    try {
      if (!existsSync(configPath)) return { servers: {} };
      const j = JSON.parse(readFileSync(configPath, 'utf8'));
      return j && typeof j === 'object' && j.servers ? j : { servers: {} };
    } catch {
      return { servers: {} };
    }
  }

  function saveConfig(cfg) {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n');
  }

  function loadGates() {
    try {
      if (!existsSync(gatePath)) return {};
      return JSON.parse(readFileSync(gatePath, 'utf8'));
    } catch {
      return {};
    }
  }

  function saveGates(g) {
    mkdirSync(dirname(gatePath), { recursive: true });
    writeFileSync(gatePath, JSON.stringify(g, null, 2) + '\n');
  }

  function audit(entry) {
    try {
      appendFileSync(auditPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
    } catch { /* 审计失败不阻塞 */ }
  }

  /** 注册静态校验：空 args / Windows 裸 .cmd 命令 / 脚本路径不存在——第一时间拒绝（E2E 实测模型高发坑）。
   *  http 型：command/args 不强制，但 url 必填。 */
  function validateServerConfig(body) {
    const transport = String(body.transport ?? 'stdio').toLowerCase();
    if (transport === 'http') {
      if (typeof body.url !== 'string' || !body.url.trim()) return 'http 型 server 必须提供 url（MCP endpoint，如 http://127.0.0.1:3000/mcp）';
      try { new URL(body.url); } catch { return `url 非法: ${body.url}`; }
      return null;
    }
    if (typeof body.command !== 'string' || !body.command.trim()) return 'command 必须为非空字符串';
    const args = Array.isArray(body.args) ? body.args.map(String) : [];
    if (args.length === 0) return 'args 不能为空——command 必须带要执行的脚本/包路径参数，空 args 的 server 注定起不来';
    // Windows：spawn 无 shell 时裸 npx/npm/pnpm 必然 ENOENT（它们是 .cmd 脚本）
    if (process.platform === 'win32') {
      const base = String(body.command.trim()).toLowerCase().replace(/\.exe$/i, '');
      if (['npx', 'npm', 'pnpm', 'yarn'].includes(base)) {
        return `Windows 下裸 ${base} 无法直接 spawn（它是 .cmd 脚本）。改用 ${base}.cmd 并在 args 里带上包名，或用 node.exe 绝对路径直跑包文件`;
      }
    }
    const scriptArg = args.find((a) => /\.(cjs|mjs|js|py|exe|cmd|bat)$/i.test(a));
    if (scriptArg && !existsSync(resolve(scriptArg))) {
      return `脚本文件不存在: ${scriptArg}（args 需含 server 脚本的绝对路径）`;
    }
    return null;
  }

  /** 试启动握手（不落盘）：起子进程 → initialize → tools/list，返回 {ok,title,tools,error} */
  async function probeServer(body) {
    const timeoutMs = Number(body.timeoutMs) || 15000;
    const transport = String(body.transport ?? 'stdio').toLowerCase();
    if (transport === 'http') {
      // http 型握手：initialize → initialized → tools/list，全走 fetch，无子进程。
      try {
        const headers = body.headers && typeof body.headers === 'object' ? body.headers : {};
        const init = await httpRpc(body.url, {
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'polaris-lite', version: '0.1.0' } },
        }, { headers, timeoutMs });
        const title = String(init?.serverInfo?.title ?? init?.serverInfo?.name ?? '');
        await httpRpc(body.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, { headers, timeoutMs });
        const list = await httpRpc(body.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { headers, timeoutMs });
        const tools = Array.isArray(list?.tools) ? list.tools.length : 0;
        return { ok: true, title, tools };
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e) };
      }
    }
    const cmd = String(body.command).trim();
    const args = Array.isArray(body.args) ? body.args.map(String) : [];
    const cwd = body.cwd ? String(body.cwd) : undefined;
    const env = { ...process.env, ...(body.env && typeof body.env === 'object' ? body.env : {}) };
    return await new Promise((resolveFn) => {
      let child;
      try {
        child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, cwd, env });
      } catch (e) {
        resolveFn({ ok: false, error: String(e?.message ?? e) }); return;
      }
      let buf = '';
      let initTitle = ''; // initialize 响应里的 serverInfo.title（tools/list 响应没有）
      let settled = false;
      const done = (r) => { if (settled) return; settled = true; try { child.kill(); } catch {} resolveFn(r); };
      const timer = setTimeout(() => done({ ok: false, error: `握手超时（${timeoutMs}ms 内未完成 initialize/tools-list）` }), timeoutMs);
      child.on('error', (e) => { clearTimeout(timer); done({ ok: false, error: 'spawn 失败: ' + String(e?.message ?? e) }); });
      child.on('exit', (code) => { clearTimeout(timer); done({ ok: false, error: `子进程提前退出 (code=${code})——command/args 大概率不对` }); });
      child.stdin.on('error', () => {}); // EPIPE 由 exit/error 兜底
      // 主动发起握手（对齐 getClient）：spawn 后必须先发 initialize，否则对端永远等不到请求（测试超时根因）
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'polaris-lite', version: '0.1.0' } } }) + '\n', 'utf8');
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
          if (!line) continue;
          let msg; try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id === 1 && msg.result) {
            initTitle = String(msg.result?.serverInfo?.title ?? msg.result?.serverInfo?.name ?? '');
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
          }
          if (msg.id === 2 && msg.result) {
            clearTimeout(timer);
            const tools = Array.isArray(msg.result.tools) ? msg.result.tools.length : 0;
            done({ ok: true, title: initTitle, tools });
          }
          if (msg.id === 2 && msg.error) { clearTimeout(timer); done({ ok: false, error: 'tools/list 错误: ' + String(msg.error.message ?? msg.error) }); }
        }
      });
    });
  }

  /** MCP stdio client：按需启动，进程级复用。http 型走轻量 client（无子进程）。 */
  function getClient(name, cfg) {
    const existing = clients.get(name);
    if (existing) {
      if (existing.transport === 'http') return existing;
      if (existing.child && !existing.child.killed) return existing;
    }
    const transport = String(cfg.transport ?? 'stdio').toLowerCase();
    if (transport === 'http') {
      const state = {
        transport: 'http',
        child: null,
        tools: null,
        ready: null,
        rpc: (method, params) => httpRpc(cfg.url, { jsonrpc: '2.0', id: state.nextId++, method, params }, {
          headers: cfg.headers ?? {}, timeoutMs: cfg.timeoutMs ?? 30000,
        }),
        nextId: 1,
      };
      state.ready = (async () => {
        const init = await Promise.race([
          state.rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'polaris-lite', version: '0.1.0' } }),
          new Promise((_, rej) => setTimeout(() => rej(new Error(`MCP ${name} http 启动超时（${cfg.timeoutMs ?? 30000}ms）`)), cfg.timeoutMs ?? 30000)),
        ]);
        await state.rpc('notifications/initialized', undefined).catch(() => { /* 某些 server 不实现 */ });
        return init;
      })();
      clients.set(name, state);
      return state;
    }
    return startClient(name, cfg);
  }

  function startClient(name, cfg) {
    const state = { child: null, buf: '', pending: new Map(), nextId: 1, tools: null, ready: null };
    const child = spawn(cfg.command, Array.isArray(cfg.args) ? cfg.args : [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      cwd: cfg.cwd || undefined,
      env: { ...process.env, ...(cfg.env ?? {}) },
    });
    state.child = child;
    audit({ kind: 'spawn', server: name, command: cfg.command, pid: child.pid });

    child.stdout?.on('data', (d) => {
      state.buf += d.toString('utf8');
      let idx;
      while ((idx = state.buf.indexOf('\n')) >= 0) {
        const line = state.buf.slice(0, idx).trim();
        state.buf = state.buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const p = state.pending.get(msg.id);
        if (p) {
          state.pending.delete(msg.id);
          msg.error ? p.rej(new Error(msg.error.message ?? 'MCP error')) : p.res(msg.result);
        }
      }
    });
    child.on('exit', (code) => {
      audit({ kind: 'exit', server: name, code });
      for (const p of state.pending.values()) p.rej(new Error(`MCP server ${name} 已退出 (code=${code})`));
      state.pending.clear();
      clients.delete(name);
    });
    child.on('error', (e) => {
      audit({ kind: 'error', server: name, message: String(e?.message ?? e) });
      for (const p of state.pending.values()) p.rej(e);
      state.pending.clear();
      clients.delete(name);
    });

    const rpc = (method, params) => new Promise((res, rej) => {
      const id = state.nextId++;
      state.pending.set(id, { res, rej });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', 'utf-8');
      } catch (e) {
        state.pending.delete(id);
        rej(e);
      }
    });

    state.ready = (async () => {
      const init = await Promise.race([
        rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'polaris-lite', version: '0.1.0' } }),
        new Promise((_, rej) => setTimeout(() => rej(new Error(`MCP ${name} 启动超时（${START_TIMEOUT_MS}ms）`)), START_TIMEOUT_MS)),
      ]);
      try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n', 'utf-8'); } catch { /* 忽略 */ }
      return init;
    })();
    state.rpc = rpc;
    clients.set(name, state);
    return state;
  }

  async function listServerTools(name, cfg) {
    const st = getClient(name, cfg);
    await st.ready;
    if (!st.tools) {
      const r = await st.rpc('tools/list', {});
      st.tools = Array.isArray(r.tools) ? r.tools : [];
    }
    return st.tools;
  }

  /** upsert/gate 后使运行态失效：kill 旧 client（下次 getClient 按新配置重建），
   *  tools 缓存随 client 一起丢弃——否则改了配置仍用旧连接/旧工具表。 */
  function invalidateClient(name) {
    const st = clients.get(name);
    if (st) { try { st.child?.kill(); } catch { /* 忽略 */ } clients.delete(name); }
    failStreak.delete(name);
  }

  async function shutdownAll() {
    for (const [name, st] of clients) {
      try { st.child?.kill(); } catch { /* 忽略 */ }
      clients.delete(name);
    }
  }

  return async function mcpApi(req, res, next) {
    if (hardOff) return next?.();
    const [pathname] = (req.url ?? '').split('?');
    if (!pathname.startsWith('/api/mcp/')) return next?.();

    // 门禁：会话 cookie 或 本地回环 Bearer 临时凭证（同 agent-files 双认证惯例）
    const session = getSession?.(req);
    const bearer = String(req.headers.authorization ?? '');
    const bearerOk = bearer.startsWith('Bearer ') && verifyTempToken(bearer.slice(7));
    if (!session && !bearerOk) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized', code: 'SESSION_REQUIRED' }));
    }

    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    const readBody = () => new Promise((r) => {
      let b = '';
      req.on('data', (c) => { b += c; if (b.length > 1_000_000) req.destroy(); });
      req.on('end', () => r(b));
    });

    try {
      if (pathname === '/api/mcp/servers' && req.method === 'GET') {
        const cfg = loadConfig();
        const gates = loadGates();
        const servers = [];
        for (const [name, s] of Object.entries(cfg.servers)) {
          let status = 'stopped';
          let tools = [];
          let toolError;
          if (s.enabled !== false) {
            try {
              const list = await listServerTools(name, s);
              tools = list.map((t) => ({
                name: `mcp__${name}__${t.name}`,
                server: name,
                tool: t.name,
                description: String(t.description ?? ''),
                gated: gates[`mcp__${name}__${t.name}`] === false,
              }));
              status = 'connected';
            } catch (e) {
              status = 'error';
              toolError = String(e?.message ?? e);
            }
          } else {
            status = 'disabled';
          }
          servers.push({ name, command: s.command, args: s.args ?? [], enabled: s.enabled !== false, status, tools, toolError: s.lastError ?? toolError, source: s.source ?? 'native', description: s.description ?? '', title: s.title ?? '', transport: s.transport ?? 'stdio', url: s.url ?? '' });
        }
        return sendJson(200, { servers });
      }

      if (pathname === '/api/mcp/servers/probe' && req.method === 'POST') {
        // 试启动握手（不落盘）：注册前验证 command/args 真能起、initialize 能过，返回标题与工具数。
        const body = JSON.parse((await readBody()) || '{}');
        const vErr = validateServerConfig(body);
        if (vErr) return sendJson(400, { error: vErr });
        const info = await probeServer(body);
        audit({ kind: 'probe', server: String(body.name ?? '(probe)'), ok: info.ok, title: info.title, error: info.error });
        return sendJson(200, info);
      }
      if (pathname === '/api/mcp/servers' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        let name = String(body.name ?? '').trim();
        const autoNamed = !name;
        if (!name) name = 'mcp-' + Date.now().toString(36); // 模型常漏 name：自动补名并在结果中回显
        if (/[^a-zA-Z0-9_-]/.test(name)) return sendJson(400, { error: 'server 名不合法（仅字母数字_-），收到: ' + name });
        const vErr = validateServerConfig(body);
        if (vErr) return sendJson(400, { error: vErr });
        const args = Array.isArray(body.args) ? body.args.map(String) : [];
        // 注册即验证：保存前试启动握手——起不来的配置当场拒绝，不再「入库后隔天炸」。
        let title = '';
        let toolCount = 0;
        if (body.skipProbe !== true) {
          const info = await probeServer(body);
          if (!info.ok) {
            audit({ kind: 'config', server: name, action: 'upsert-rejected', reason: info.error });
            return sendJson(400, { error: `试启动握手失败: ${info.error}（配置未保存）` });
          }
          title = info.title;
          toolCount = info.tools;
        }
        const cfg = loadConfig();
        const transport = String(body.transport ?? 'stdio').toLowerCase();
        cfg.servers[name] = {
          command: body.command ? String(body.command).trim() : undefined,
          args,
          env: body.env && typeof body.env === 'object' ? body.env : {},
          cwd: body.cwd ? String(body.cwd) : undefined,
          enabled: body.enabled !== false,
          timeoutMs: Number(body.timeoutMs) || 30000,
          source: 'native',
          description: String(body.description ?? '').trim(),
          title: title || undefined,
          // http 型专属字段
          transport,
          ...(transport === 'http'
            ? { url: String(body.url ?? '').trim(), headers: body.headers && typeof body.headers === 'object' ? body.headers : {} }
            : {}),
        };
        saveConfig(cfg);
        invalidateClient(name); // 覆盖更新时旧连接/旧工具表立即失效
        audit({ kind: 'config', server: name, action: 'upsert', transport, probe: body.skipProbe !== true ? 'ok' : 'skipped' });
        return sendJson(200, { ok: true, name, autoNamed, args, transport, title: title || undefined, tools: toolCount });
      }

      if (pathname === '/api/mcp/servers/remove' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        const name = String(body.name ?? '');
        const cfg = loadConfig();
        if (!cfg.servers[name]) return sendJson(404, { error: `server 不存在: ${name}` });
        delete cfg.servers[name];
        saveConfig(cfg);
        invalidateClient(name);
        audit({ kind: 'config', server: name, action: 'remove' });
        return sendJson(200, { ok: true });
      }

      if (pathname === '/api/mcp/tools' && req.method === 'GET') {
        const refresh = new URL(req.url, 'http://x').searchParams.get('refresh') === '1';
        const cfg = loadConfig();
        const gates = loadGates();
        const tools = [];
        let configDirty = false;
        for (const [name, s] of Object.entries(cfg.servers)) {
          if (s.enabled === false) continue;
          if (refresh) invalidateClient(name);
          try {
            const list = await listServerTools(name, s);
            failStreak.delete(name); // 启动/列工具成功：清零失败计数
            for (const t of list) {
              const full = `mcp__${name}__${t.name}`;
              if (gates[full] === false) continue; // per-tool 门控
              tools.push({
                cap: 'cap.tool.mcp',
                name: full,
                description: String(t.description ?? '') + `（MCP server: ${name}）`,
                parameters: t.inputSchema ?? { type: 'object', properties: {} },
                danger: 'execute',
              });
            }
          } catch (e) {
            // P2：连续启动失败自动禁用（3 次）——僵尸 server 不再拖慢每次工具聚合；
            // 面板可见（status=disabled + lastError），可手动重开。
            const n = (failStreak.get(name) ?? 0) + 1;
            failStreak.set(name, n);
            if (n >= 3) {
              s.enabled = false;
              s.lastError = String(e?.message ?? e).slice(0, 200);
              configDirty = true;
              invalidateClient(name);
              audit({ kind: 'auto-disable', server: name, reason: s.lastError });
            } else {
              audit({ kind: 'tools-list-error', server: name, message: String(e?.message ?? e) });
            }
          }
        }
        if (configDirty) saveConfig(cfg);
        return sendJson(200, { tools });
      }

      if (pathname === '/api/mcp/call' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        const fullName = String(body.name ?? '');
        const m = /^mcp__([a-zA-Z0-9_-]+)__(.+)$/.exec(fullName);
        if (!m) return sendJson(400, { ok: false, error: `非法 MCP 工具名: ${fullName}` });
        const [, serverName, toolName] = m;
        const cfg = loadConfig();
        const s = cfg.servers[serverName];
        if (!s || s.enabled === false) return sendJson(404, { ok: false, error: `MCP server 不可用: ${serverName}` });
        if (loadGates()[fullName] === false) return sendJson(403, { ok: false, error: `工具已被门控关闭: ${fullName}` });
        const st = getClient(serverName, s);
        await st.ready;
        const r = await Promise.race([
          st.rpc('tools/call', { name: toolName, arguments: body.arguments ?? {} }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('MCP 调用超时（120s）')), 120_000)),
        ]);
        const text = Array.isArray(r.content)
          ? r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')
          : '';
        audit({ kind: 'call', server: serverName, tool: toolName, ok: r.isError !== true, outBytes: text.length, preview: text.slice(0, AUDIT_PREVIEW) });
        if (r.isError) return sendJson(200, { ok: false, error: text || 'MCP 工具返回错误' });
        return sendJson(200, { ok: true, stdout: text });
      }

      if (pathname === '/api/mcp/active' && req.method === 'GET') {
        // CLI 引擎（codebuddy）透传用：仅返回启用的 stdio server（http 型 CLI 引擎不支持，排除）
        const cfg = loadConfig();
        const mcpServers = Object.entries(cfg.servers)
          .filter(([, s]) => s.enabled !== false && String(s.transport ?? 'stdio') !== 'http')
          .map(([name, s]) => ({ server_name: name, command: s.command, args: s.args ?? [] }));
        return sendJson(200, { mcpServers });
      }

      if (pathname === '/api/mcp/gate' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        const tool = String(body.tool ?? '');
        if (!tool) return sendJson(400, { error: 'tool required' });
        const gates = loadGates();
        if (body.enabled === false) gates[tool] = false;
        else delete gates[tool];
        saveGates(gates);
        audit({ kind: 'gate', tool, enabled: body.enabled !== false });
        return sendJson(200, { ok: true });
      }

      return sendJson(404, { error: 'not found' });
    } catch (e) {
      return sendJson(400, { ok: false, error: String(e?.message ?? e) });
    }
  };
}
