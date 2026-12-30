#!/usr/bin/env node
/**
 * Polaris Phone 电脑伴生服务 v0.2.0
 *
 * 运行在电脑上，让手机 App 把「这台电脑」当作一项完整的 Agent 能力来使用：
 * 执行命令（头尾保留/取消杀树）、后台长任务、分页读/精准 edit/glob/grep/文件管理、
 * 只读 Git、项目规范发现（AGENTS.md/CLAUDE.md）、高清 DPI 截屏与可选桌面 GUI 操控。
 *
 *   node computer/companion.mjs [--port 7797] [--host 0.0.0.0] [--token 令牌]
 *     [--allow 目录]...          允许读写的目录，可重复；默认：启动时所在目录
 *     [--name 名字] [--shell bash|powershell|cmd] [--no-exec] [--no-write] [--screenshot] [--gui] [--pair]
 */
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir, open, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { editFileOnDisk, performFsOp, sliceFileLines } from './lib/fs-edit.mjs';
import { globFiles, grepFiles } from './lib/search.mjs';
import { runGitRead } from './lib/git.mjs';
import { createJobManager } from './lib/jobs.mjs';
import { createGuiController } from './lib/gui.mjs';
import { discoverProjectDocs } from './lib/context.mjs';

export const VERSION = '0.3.0';
const WIN = process.platform === 'win32';
const MAX_BODY = 4 * 1024 * 1024;
const MAX_READ = 4 * 1024 * 1024;
const MAX_CONCURRENT_EXEC = 4;

class Denied extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
class BadRequest extends Error {}

// ---------------------------------------------------------------- 参数

export function parseArgs(argv) {
  const o = {
    port: 7797,
    host: '0.0.0.0',
    token: '',
    allow: [],
    name: os.hostname(),
    exec: true,
    write: true,
    screenshot: false,
    gui: false,
    shell: '',
    maxOutputBytes: 64 * 1024,
    maxTimeoutMs: 10 * 60 * 1000,
    configFile: path.join(os.homedir(), '.polaris-phone', 'companion.json'),
    operationsFile: path.join(os.homedir(), '.polaris-phone', 'companion-operations.jsonl'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} 后面缺少值`);
      return v;
    };
    if (a === '--port') o.port = Number(next());
    else if (a === '--host') o.host = next();
    else if (a === '--token') o.token = next();
    else if (a === '--allow') o.allow.push(next());
    else if (a === '--name') o.name = next();
    else if (a === '--shell') o.shell = next();
    else if (a === '--no-exec') o.exec = false;
    else if (a === '--no-write') o.write = false;
    else if (a === '--screenshot') o.screenshot = true;
    else if (a === '--gui') {
      o.gui = true;
      o.screenshot = true;
    }
    else if (a === '--pair') o.pair = true;
    else if (a === '--max-output-bytes') o.maxOutputBytes = Number(next());
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`不认识的参数：${a}`);
  }
  if (o.help) return o;
  if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65535) throw new Error('--port 必须是 0 到 65535 的整数');
  if (o.token && !/^[A-Za-z0-9_-]{8,128}$/.test(o.token)) throw new Error('--token 只能是 8 位以上的字母、数字、- 和 _');
  if (o.shell && !['bash', 'powershell', 'pwsh', 'cmd', 'sh'].includes(o.shell)) throw new Error('--shell 只能是 bash、powershell、pwsh、cmd 或 sh');
  return o;
}

export function createOperationLog({ file }) {
  const records = [];
  const clients = new Set();
  let nextEventId = 1;
  return {
    async load() {
      if (!file) return;
      await mkdir(path.dirname(file), { recursive: true });
      const raw = await readFile(file, 'utf8').catch(() => '');
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          records.push(JSON.parse(line));
        } catch {
          // append-only 日志中单行损坏时跳过，不影响后续记录。
        }
      }
      nextEventId = records.length + 1;
    },
    async record(entry) {
      const operation = { at: new Date().toISOString(), ...entry };
      const line = JSON.stringify(operation);
      if (file) await appendFile(file, line + '\n', 'utf8');
      records.push(operation);
      const event = { id: nextEventId++, at: operation.at, type: 'operation', operation };
      for (const client of clients) client(event);
    },
    subscribe(client) {
      clients.add(client);
      return () => clients.delete(client);
    },
    list(limit = 100) {
      return records.slice(-Math.max(1, Math.min(500, limit))).reverse();
    },
    since(lastEventId = 0) {
      const start = Math.max(0, Math.min(records.length, lastEventId));
      return records.slice(start).map((operation, index) => ({
        id: start + index + 1,
        at: operation.at,
        type: 'operation',
        operation,
      }));
    },
    get eventCount() {
      return nextEventId - 1;
    },
  };
}

export function validateToken(t) {
  return /^[A-Za-z0-9_-]{8,128}$/.test(t ?? '');
}

export async function loadOrCreateToken(file) {
  try {
    const j = JSON.parse(await readFile(file, 'utf8'));
    if (validateToken(j.token)) return j.token;
  } catch {
    // 没有配置文件或已损坏：下面重新生成
  }
  const token = randomBytes(18).toString('base64url');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ token, createdAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
  return token;
}

export function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list ?? []) if (n.family === 'IPv4' && !n.internal) out.push(n.address);
  }
  return out;
}

export function osLabel() {
  if (WIN) return `Windows ${os.release()}`;
  if (process.platform === 'darwin') return `macOS ${os.release()}`;
  return `${process.platform} ${os.release()}`;
}

// ---------------------------------------------------------------- 命令执行

const BASH_CANDIDATES_WIN = [
  'C:\\Program Files\\Git\\bin\\bash.exe',
  'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Git', 'bin', 'bash.exe'),
];

/** Windows 上优先找 Git Bash（模型写的命令绝大多数是 POSIX 风格），找不到再用 PowerShell。 */
export function detectDefaultShell() {
  if (!WIN) return existsSync('/bin/bash') ? 'bash' : 'sh';
  for (const p of BASH_CANDIDATES_WIN) if (existsSync(p)) return 'bash';
  return 'powershell';
}

export function findGitBash() {
  for (const p of BASH_CANDIDATES_WIN) if (existsSync(p)) return p;
  const where = spawnSync('where', ['bash'], { encoding: 'utf8', windowsHide: true });
  for (const line of (where.stdout ?? '').split(/\r?\n/)) {
    const p = line.trim();
    // System32 下的 bash.exe 是 WSL 启动器，不是 Git Bash
    if (p && !/\\System32\\bash\.exe$/i.test(p) && existsSync(p)) return p;
  }
  return null;
}

export function shellCommand(shell, cmd) {
  if (shell === 'bash') {
    if (WIN) {
      const bash = findGitBash();
      if (!bash) throw new Denied('no-shell', '这台电脑上没有找到 Git Bash，请改用 powershell 或 cmd');
      return { file: bash, args: ['--noprofile', '--norc', '-c', cmd] };
    }
    return { file: '/bin/bash', args: ['--noprofile', '--norc', '-c', cmd] };
  }
  if (shell === 'sh') return { file: '/bin/sh', args: ['-c', cmd] };
  if (shell === 'powershell' || shell === 'pwsh') {
    const file = shell === 'pwsh' ? 'pwsh.exe' : 'powershell.exe';
    return { file, args: ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${cmd}`] };
  }
  // cmd：/s 让它剥掉最外层一对引号，配合 windowsVerbatimArguments 原样传命令
  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${cmd}"`], verbatim: true };
}

export function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    // 进程可能已经退出
  }
}

export function decodeBuf(buf) {
  if (!buf.length) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gbk').decode(buf); // 中文 Windows 的控制台输出
    } catch {
      return buf.toString('utf8');
    }
  }
}

/**
 * 头尾双保字节收集器：保留前 headCap 字节与最后 tailCap 字节，避免构建/测试日志丢掉末尾真实报错。
 */
function createHeadTailCollector(maxBytes) {
  const cap = Math.max(256, Number(maxBytes) || 64 * 1024);
  const headCap = Math.floor(cap / 2);
  const tailCap = cap - headCap;
  const headChunks = [];
  let headLen = 0;
  let tailBuf = Buffer.alloc(0);
  let totalBytes = 0;
  let truncated = false;

  return {
    push(chunk) {
      if (!chunk || !chunk.length) return;
      totalBytes += chunk.length;
      if (!truncated && headLen + chunk.length <= headCap) {
        headChunks.push(chunk);
        headLen += chunk.length;
        return;
      }
      if (!truncated && headLen < headCap) {
        const take = headCap - headLen;
        headChunks.push(chunk.subarray(0, take));
        headLen += take;
        const rest = chunk.subarray(take);
        if (rest.length > tailCap) {
          truncated = true;
          tailBuf = Buffer.from(rest.subarray(rest.length - tailCap));
        } else {
          tailBuf = Buffer.from(rest);
        }
        return;
      }
      // 已填满 headCap：先往 tailBuf 追加；超过 tailCap 进入滚动窗口并置 truncated
      const combined = tailBuf.length ? Buffer.concat([tailBuf, chunk]) : chunk;
      if (combined.length > tailCap) {
        truncated = true;
        tailBuf = Buffer.from(combined.subarray(combined.length - tailCap));
      } else {
        tailBuf = Buffer.from(combined);
      }
    },
    get truncated() {
      return truncated;
    },
    finish() {
      const head = Buffer.concat(headChunks);
      if (!truncated) {
        return decodeBuf(tailBuf.length ? Buffer.concat([head, tailBuf]) : head);
      }
      const omitted = Math.max(0, totalBytes - head.length - tailBuf.length);
      return `${decodeBuf(head)}\n…（中间省略 ${omitted} 字节）…\n${decodeBuf(tailBuf)}`;
    },
  };
}

/** 执行一条命令，头尾双保收集输出，支持外部取消信号与超时杀整棵进程树。 */
export function runCommand({ cmd, cwd, shell, timeoutMs, maxBytes, env, signal, onSpawn }) {
  return new Promise((resolve, reject) => {
    const spec = shellCommand(shell, cmd);
    const child = spawn(spec.file, spec.args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      windowsHide: true,
      windowsVerbatimArguments: !!spec.verbatim,
      detached: !WIN,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    onSpawn?.(child);
    const outCol = createHeadTailCollector(maxBytes);
    const errCol = createHeadTailCollector(maxBytes);
    let timedOut = false;
    let aborted = false;
    child.stdout.on('data', (c) => outCol.push(c));
    child.stderr.on('data', (c) => errCol.push(c));

    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    const started = Date.now();
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    child.on('error', (e) => {
      cleanup();
      reject(new Denied('spawn-failed', `无法启动命令：${e.message}`));
    });
    child.on('close', (code, sig) => {
      cleanup();
      resolve({
        exitCode: code,
        signal: sig ?? null,
        timedOut,
        aborted,
        truncated: outCol.truncated || errCol.truncated,
        stdout: outCol.finish(),
        stderr: errCol.finish(),
        durationMs: Date.now() - started,
      });
    });
  });
}

// ---------------------------------------------------------------- 路径沙箱

export function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function resolveInside(roots, input) {
  if (typeof input !== 'string' || !input.trim()) throw new BadRequest('缺少 path');
  let abs = path.resolve(input);
  const missing = [];
  let probe = abs;
  for (;;) {
    try {
      const real = await realpath(probe);
      const root = roots.find((r) => isInside(r, real));
      if (!root) throw new Denied('outside-roots', `只能访问这些目录里的内容：${roots.join('；')}`);
      abs = missing.length ? path.join(real, ...missing) : real;
      return abs;
    } catch (e) {
      if (e instanceof Denied) throw e;
      const parent = path.dirname(probe);
      if (parent === probe || missing.length > 32) throw new Denied('outside-roots', `路径不可用：${input}`);
      missing.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

async function listDirDepth(dir, depth, maxEntries = 500) {
  const out = [];
  async function walk(cur, level, relPrefix) {
    if (out.length >= maxEntries) return;
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    const batch = [];
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      let size = 0;
      let modified = 0;
      const full = path.join(cur, e.name);
      try {
        const s = await stat(full);
        size = s.size;
        modified = s.mtimeMs;
      } catch {
        // ignore
      }
      batch.push({
        name: relPrefix ? `${relPrefix}/${e.name}` : e.name,
        path: full,
        kind: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other',
        size,
        modified,
      });
    }
    batch.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, 'zh') : a.kind === 'dir' ? -1 : 1));
    for (const item of batch) {
      if (out.length >= maxEntries) return;
      out.push(item);
      if (item.kind === 'dir' && level < depth) {
        await walk(item.path, level + 1, item.name);
      }
    }
  }
  await walk(dir, 1, '');
  return out;
}

// ---------------------------------------------------------------- 服务

const EXPOSED_HEADERS = 'X-Polaris-Companion, X-Screen-Width, X-Screen-Height, X-Image-Width, X-Image-Height, X-Cursor-X, X-Cursor-Y';

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Expose-Headers': EXPOSED_HEADERS,
    'X-Polaris-Companion': VERSION,
  });
  res.end(body);
}

async function readJson(req, limit = MAX_BODY) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) {
      req.destroy();
      throw new BadRequest('请求体过大');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new BadRequest('请求体不是合法的 JSON');
  }
}

export async function createCompanion(options) {
  const o = { ...parseArgs([]), ...options };
  if (o.gui) o.screenshot = true;
  if (!validateToken(o.token)) throw new Error('令牌必须是 8 位以上的字母、数字、- 和 _');
  const roots = [];
  for (const dir of o.allow.length ? o.allow : [process.cwd()]) roots.push(await realpath(path.resolve(dir)));
  const shell = o.shell || detectDefaultShell();
  /** running: Map<id, { startedAt, child, abort }> */
  const running = new Map();
  const authFails = new Map();
  const operations = createOperationLog({ file: o.operationsFile });
  await operations.load();
  const jobMgr = createJobManager({ shellCommand, killTree, decodeBuf, win: WIN });
  const guiCtrl = createGuiController({ killTree });

  const info = () => ({
    name: o.name,
    os: osLabel(),
    version: VERSION,
    shell,
    caps: {
      exec: o.exec,
      read: true,
      write: o.write,
      edit: o.write,
      search: true,
      git: true,
      jobs: o.exec,
      screenshot: o.screenshot,
      gui: o.gui,
    },
    roots,
  });

  function authorize(req) {
    const ip = req.socket.remoteAddress ?? '?';
    const fail = authFails.get(ip);
    if (fail && fail.count >= 10 && fail.until > Date.now()) throw new Denied('throttled', '尝试次数过多，请一分钟后再试');
    const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization ?? '');
    const given = m ? m[1].trim() : '';
    const a = Buffer.from(given);
    const b = Buffer.from(o.token);
    if (given.length === o.token.length && timingSafeEqual(a, b)) return;
    const cur = fail && fail.until > Date.now() ? fail : { count: 0, until: Date.now() + 60_000 };
    cur.count += 1;
    authFails.set(ip, cur);
    throw new Denied('unauthorized', '令牌不正确');
  }

  function noteAuthFail(req) {
    const ip = req.socket.remoteAddress ?? '?';
    const fail = authFails.get(ip);
    const cur = fail && fail.until > Date.now() ? fail : { count: 0, until: Date.now() + 60_000 };
    cur.count += 1;
    authFails.set(ip, cur);
  }

  function assertNotThrottled(req) {
    const ip = req.socket.remoteAddress ?? '?';
    const fail = authFails.get(ip);
    if (fail && fail.count >= 10 && fail.until > Date.now()) throw new Denied('throttled', '尝试次数过多，请一分钟后再试');
  }

  let pairCode = null;
  const MAX_PAIR_FAILS = 5;
  function makePairCode() {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    pairCode = { code, expiresAt: Date.now() + 10 * 60_000, used: false, fails: 0 };
    return code;
  }
  function notePairFail() {
    if (!pairCode) return;
    pairCode.fails = (pairCode.fails ?? 0) + 1;
    if (pairCode.fails >= MAX_PAIR_FAILS) pairCode.used = true;
  }
  function consumePairCode(given) {
    if (!pairCode || pairCode.used) throw new Denied('pair-invalid', '配对码不正确或已使用。请在电脑上重新运行带 --pair 的启动命令获取新码。');
    if (Date.now() > pairCode.expiresAt) throw new Denied('pair-expired', '配对码已过期（10 分钟有效）。请在电脑上重新获取。');
    const a = Buffer.from(String(given));
    const b = Buffer.from(pairCode.code);
    if (given.length !== pairCode.code.length || !timingSafeEqual(a, b)) {
      notePairFail();
      const left = MAX_PAIR_FAILS - (pairCode.fails ?? 0);
      throw new Denied('pair-invalid', `配对码不正确。${left > 0 ? `还剩 ${left} 次机会。` : '尝试次数过多，本码已作废，请重新获取。'}`);
    }
    pairCode.used = true;
  }
  if (o.pair) makePairCode();

  async function resolveOptionalDir(rawCwd) {
    if (!rawCwd) return roots[0] || process.cwd();
    const resolved = path.resolve(String(rawCwd));
    const st = await stat(resolved).catch(() => null);
    if (!st?.isDirectory()) throw new BadRequest(`工作目录不存在：${rawCwd}`);
    return resolved;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'OPTIONS') return sendJson(res, 204, {});
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Polaris Companion</title><style>body{font:14px/1.5 system-ui,sans-serif;max-width:720px;margin:48px auto;padding:0 16px}input,button{font:inherit}#log{white-space:pre-wrap;background:#f4f4f5;padding:16px;border-radius:8px;overflow:auto}</style><h1>Polaris Companion</h1><label>访问令牌 <input id="token" type="password"></label><button id="load">查看最近操作</button><div id="log"></div><script>const t=document.querySelector(\'#token\'),l=document.querySelector(\'#log\');t.value=localStorage.getItem(\'polaris.companion.token\')||\'\';const h=()=>({Authorization:\'Bearer \'+t.value.trim()});document.querySelector(\'#load\').onclick=async()=>{if(!t.value.trim())return l.textContent=\'请输入访问令牌\';const r=await fetch(\'/api/operations?limit=20\',{headers:h()});l.textContent=r.ok?JSON.stringify(await r.json(),null,2):await r.text()};t.oninput=()=>localStorage.setItem(\'polaris.companion.token\',t.value.trim());</script>');
    }
    if (!url.pathname.startsWith('/api/')) throw new Denied('not-found', '接口不存在');
    const p = url.pathname;

    if (p === '/api/pair') {
      if (req.method !== 'POST') throw new Denied('method', '只支持 POST');
      assertNotThrottled(req);
      const body = await readJson(req);
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!/^\d{6}$/.test(code)) throw new BadRequest('配对码是 6 位数字');
      try {
        consumePairCode(code);
      } catch (e) {
        noteAuthFail(req);
        throw e;
      }
      return sendJson(res, 200, { ok: true, token: o.token, info: info() });
    }

    authorize(req);

    if (req.method === 'GET' && p === '/api/ping') return sendJson(res, 200, info());

    if (req.method === 'GET' && p === '/api/codex/threads') {
      const started = Date.now();
      const codexHome = process.env.POLARIS_TEST_CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
      const file = path.join(codexHome, 'session_index.jsonl');
      const raw = await readFile(file, 'utf8').catch(() => '');
      const threads = [];
      for (const line of raw.split(/\r?\n/).reverse()) {
        if (!line.trim()) continue;
        try {
          const item = JSON.parse(line);
          threads.push({ id: item.id, title: item.thread_name, updatedAt: item.updated_at });
        } catch {
          // 兼容旧索引：损坏行跳过，不影响其他线程。
        }
        if (threads.length >= 100) break;
      }
      await operations.record({
        actor: 'computer-client',
        source: 'http',
        provider: 'codex',
        action: 'threads.list',
        risk: 'low',
        request: { limit: 100 },
        result: { count: threads.length },
        durationMs: Date.now() - started,
        correlationId: `codex-threads-${Date.now()}`,
      });
      return sendJson(res, 200, { threads, source: file });
    }

    if (req.method === 'GET' && p === '/api/operations') {
      const limit = Number(url.searchParams.get('limit') || 100);
      return sendJson(res, 200, { operations: operations.list(limit) });
    }

    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      const lastEventId = Math.max(0, Number.parseInt(String(req.headers['last-event-id'] ?? ''), 10) || 0);
      for (const event of operations.since(lastEventId)) {
        res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.operation)}\n\n`);
      }
      const unsubscribe = operations.subscribe((event) => res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.operation)}\n\n`));
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
      return;
    }

    if (req.method === 'GET' && p === '/api/context') {
      const cwdParam = url.searchParams.get('cwd');
      const targetCwd = cwdParam ? await resolveInside(roots, cwdParam) : roots[0];
      const docs = await discoverProjectDocs(targetCwd, roots, isInside);
      return sendJson(res, 200, { cwd: targetCwd, shell, roots, docs });
    }

    if (p === '/api/exec') {
      if (req.method !== 'POST') throw new Denied('method', '只支持 POST');
      if (!o.exec) throw new Denied('exec-disabled', '电脑端关闭了远程执行命令');
      if (running.size >= MAX_CONCURRENT_EXEC) throw new Denied('busy', `电脑端正忙（同时最多 ${MAX_CONCURRENT_EXEC} 条命令），稍后再试`);
      const body = await readJson(req);
      const cmd = typeof body.cmd === 'string' ? body.cmd.trim() : '';
      if (!cmd) throw new BadRequest('缺少 cmd');
      if (cmd.length > 20_000) throw new BadRequest('命令过长');
      let cwd;
      if (body.cwd) {
        cwd = path.resolve(String(body.cwd));
        const st = await stat(cwd).catch(() => null);
        if (!st?.isDirectory()) throw new BadRequest(`工作目录不存在：${body.cwd}`);
      }
      const timeoutMs = Math.min(o.maxTimeoutMs, Math.max(1000, Number(body.timeoutMs) || 120_000));
      const id = typeof body.execId === 'string' && body.execId.trim() ? body.execId.trim().slice(0, 48) : randomBytes(6).toString('hex');
      const ac = new AbortController();
      const entry = { startedAt: Date.now(), child: null, abort: () => ac.abort() };
      running.set(id, entry);
      // 客户端中途断开（手机点「停止」）立即中止并杀掉整棵进程树
      const onClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      res.on('close', onClose);
      try {
        const r = await runCommand({
          cmd,
          cwd,
          shell: body.shell || shell,
          timeoutMs,
          maxBytes: o.maxOutputBytes,
          signal: ac.signal,
          onSpawn: (ch) => {
            entry.child = ch;
          },
        });
        if (res.writableEnded) return;
        return sendJson(res, 200, {
          execId: id,
          exitCode: r.timedOut || r.aborted ? null : r.exitCode,
          stdout: r.stdout,
          stderr: r.timedOut
            ? `${r.stderr}\n[命令超过 ${Math.round(timeoutMs / 1000)} 秒仍未结束，已被终止]`
            : r.aborted
              ? `${r.stderr}\n[命令已被客户端取消并终止]`
              : r.stderr,
          truncated: r.truncated,
          durationMs: r.durationMs,
          timedOut: r.timedOut,
          aborted: r.aborted,
        });
      } finally {
        res.off('close', onClose);
        running.delete(id);
      }
    }

    if (p === '/api/exec/cancel') {
      if (req.method !== 'POST') throw new Denied('method', '只支持 POST');
      const body = await readJson(req);
      const id = typeof body.execId === 'string' ? body.execId.trim() : '';
      if (!id) {
        let count = 0;
        for (const e of running.values()) {
          e.abort();
          count += 1;
        }
        return sendJson(res, 200, { ok: true, cancelled: count });
      }
      const entry = running.get(id);
      if (entry) {
        entry.abort();
        return sendJson(res, 200, { ok: true, cancelled: 1 });
      }
      return sendJson(res, 200, { ok: true, cancelled: 0 });
    }

    if (p === '/api/fs/list') {
      const dir = await resolveInside(roots, url.searchParams.get('path') ?? undefined);
      const st = await stat(dir).catch(() => null);
      if (!st?.isDirectory()) throw new BadRequest('不是一个目录');
      const depth = Math.min(3, Math.max(1, Number(url.searchParams.get('depth')) || 1));
      const items = await listDirDepth(dir, depth);
      return sendJson(res, 200, items);
    }

    if (p === '/api/fs/read') {
      const file = await resolveInside(roots, url.searchParams.get('path') ?? undefined);
      const st = await stat(file).catch(() => null);
      if (!st?.isFile()) throw new BadRequest('不是一个文件');
      const hasSlice = url.searchParams.has('offset') || url.searchParams.has('limit') || url.searchParams.get('numbered') === '1';
      if (hasSlice) {
        const readCap = Math.min(MAX_READ, Math.max(65536, Number(url.searchParams.get('maxBytes')) || MAX_READ));
        const buf = Buffer.alloc(Math.min(st.size, readCap));
        const fh = await open(file, 'r');
        try {
          await fh.read(buf, 0, buf.length, 0);
        } finally {
          await fh.close();
        }
        const binary = looksBinary(buf);
        if (binary) {
          return sendJson(res, 200, {
            path: file,
            size: st.size,
            mtimeMs: st.mtimeMs,
            truncated: st.size > buf.length,
            encoding: 'base64',
            content: buf.toString('base64'),
          });
        }
        const fullText = decodeBuf(buf);
        const sliced = sliceFileLines(fullText, {
          offset: url.searchParams.get('offset'),
          limit: url.searchParams.get('limit'),
          numbered: url.searchParams.get('numbered') !== '0',
        });
        return sendJson(res, 200, {
          path: file,
          size: st.size,
          mtimeMs: st.mtimeMs,
          encoding: 'utf8',
          content: sliced.content,
          totalLines: sliced.totalLines,
          startLine: sliced.startLine,
          endLine: sliced.endLine,
          truncated: sliced.truncated || st.size > buf.length,
        });
      }
      const maxBytes = Math.min(MAX_READ, Math.max(1, Number(url.searchParams.get('maxBytes')) || 65536));
      const buf = Buffer.alloc(Math.min(st.size, maxBytes));
      const fh = await open(file, 'r');
      try {
        await fh.read(buf, 0, buf.length, 0);
      } finally {
        await fh.close();
      }
      const binary = looksBinary(buf);
      return sendJson(res, 200, {
        path: file,
        size: st.size,
        mtimeMs: st.mtimeMs,
        truncated: st.size > buf.length,
        encoding: binary ? 'base64' : 'utf8',
        content: binary ? buf.toString('base64') : decodeBuf(buf),
      });
    }

    if (p === '/api/fs/write') {
      if (req.method !== 'POST') throw new Denied('method', '只支持 POST');
      if (!o.write) throw new Denied('write-disabled', '电脑端关闭了远程写入文件');
      const body = await readJson(req);
      const file = await resolveInside(roots, body.path);
      const encoding = body.encoding === 'base64' ? 'base64' : 'utf8';
      if (typeof body.content !== 'string') throw new BadRequest('缺少 content');
      if (encoding === 'base64' && !/^[A-Za-z0-9+/=\s]*$/.test(body.content)) throw new BadRequest('content 不是合法的 base64');
      const data = Buffer.from(body.content, encoding);
      if (data.length > MAX_BODY) throw new BadRequest('文件过大');
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.polaris-tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
      await writeFile(tmp, data);
      await rename(tmp, file);
      const st = await stat(file).catch(() => null);
      return sendJson(res, 200, { path: file, bytes: data.length, mtimeMs: st?.mtimeMs ?? Date.now() });
    }

    if (p === '/api/fs/edit') {
      if (req.method !== 'POST') throw new Denied('method', '只支持 POST');
      if (!o.write) throw new Denied('write-disabled', '电脑端关闭了远程写入文件');
      const body = await readJson(req);
      const file = await resolveInside(roots, body.path);
      const r = await editFileOnDisk({
        file,
        oldString: body.oldString,
        newString: body.newString,
        replaceAll: Boolean(body.replaceAll),
        expectedReplacements: body.expectedReplacements,
        expectedMtimeMs: body.expectedMtimeMs,
        maxBytes: MAX_BODY,
      });
      if (!r.ok) {
        return sendJson(res, r.status || 400, { error: r.code || 'bad-request', message: r.message });
      }
      return sendJson(res, 200, r);
    }

    if (p === '/api/fs/ops') {
      if (req.method !== 'POST') throw new Denied('method', '只支持 POST');
      const body = await readJson(req);
      try {
        const r = await performFsOp({
          action: body.action,
          target: body.path,
          dest: body.dest,
          resolveInside,
          roots,
          writeEnabled: o.write,
        });
        return sendJson(res, 200, r);
      } catch (e) {
        if (e instanceof Denied || e instanceof BadRequest) throw e;
        if (e?.status === 403) throw new Denied(e.code || 'forbidden', e.message);
        if (e?.status === 400) throw new BadRequest(e.message);
        throw e;
      }
    }

    if (p === '/api/fs/glob') {
      if (req.method !== 'POST') throw new Denied('method', '只支持 POST');
      const body = await readJson(req);
      const rootDir = await resolveInside(roots, body.cwd || body.path || roots[0]);
      const st = await stat(rootDir).catch(() => null);
      if (!st?.isDirectory()) throw new BadRequest('检索目录不存在或不是目录');
      const r = await globFiles({ rootDir, pattern: body.pattern || '**/*', maxResults: body.maxResults });
      return sendJson(res, 200, r);
    }

    if (p === '/api/fs/grep') {
      if (req.method !== 'POST') throw new Denied('method', '只支持 POST');
      const body = await readJson(req);
      const pattern = typeof body.pattern === 'string' ? body.pattern : '';
      if (!pattern) throw new BadRequest('缺少 pattern');
      const targetPath = await resolveInside(roots, body.path || body.cwd || roots[0]);
      const r = await grepFiles({
        targetPath,
        pattern,
        glob: typeof body.glob === 'string' ? body.glob : undefined,
        ignoreCase: Boolean(body.ignoreCase),
        maxResults: body.maxResults,
      });
      return sendJson(res, 200, r);
    }

    if (p === '/api/git') {
      if (req.method !== 'POST') throw new Denied('method', '只支持 POST');
      const body = await readJson(req);
      const cwd = await resolveInside(roots, body.cwd || roots[0]);
      const st = await stat(cwd).catch(() => null);
      if (!st?.isDirectory()) throw new BadRequest('Git 目录不存在');
      try {
        const r = await runGitRead({
          action: body.action || 'status',
          cwd,
          filePath: typeof body.filePath === 'string' ? body.filePath : undefined,
          limit: body.limit,
          staged: Boolean(body.staged),
        });
        return sendJson(res, 200, r);
      } catch (e) {
        throw new BadRequest(e instanceof Error ? e.message : String(e));
      }
    }

    // ---------- 后台长任务 Jobs ----------
    if (p === '/api/jobs/start') {
      if (req.method !== 'POST') throw new Denied('method', '只支持 POST');
      if (!o.exec) throw new Denied('exec-disabled', '电脑端关闭了远程执行命令');
      const body = await readJson(req);
      const cmd = typeof body.cmd === 'string' ? body.cmd.trim() : '';
      if (!cmd) throw new BadRequest('缺少 cmd');
      const cwd = await resolveOptionalDir(body.cwd);
      try {
        const started = jobMgr.start({ cmd, cwd, shell: body.shell || shell });
        return sendJson(res, 200, started);
      } catch (e) {
        if (e?.status === 429) throw new Denied('busy', e.message);
        throw e;
      }
    }

    if (req.method === 'GET' && p === '/api/jobs') {
      return sendJson(res, 200, { jobs: jobMgr.list() });
    }

    const jobMatch = /^\/api\/jobs\/([A-Za-z0-9_-]+)(?:\/(wait|stop))?$/.exec(p);
    if (jobMatch) {
      const [, jobId, sub] = jobMatch;
      if (!sub && req.method === 'GET') {
        const sinceOffset = Number(url.searchParams.get('sinceOffset')) || 0;
        const maxChars = Number(url.searchParams.get('maxChars')) || 16_000;
        const out = jobMgr.readOutput(jobId, { sinceOffset, maxChars });
        if (!out) throw new Denied('not-found', `后台任务不存在：${jobId}`);
        return sendJson(res, 200, out);
      }
      if (sub === 'wait' && req.method === 'POST') {
        const body = await readJson(req);
        const out = await jobMgr.wait(jobId, {
          sinceOffset: body.sinceOffset,
          timeoutMs: body.timeoutMs,
          maxChars: body.maxChars,
        });
        if (!out) throw new Denied('not-found', `后台任务不存在：${jobId}`);
        return sendJson(res, 200, out);
      }
      if (sub === 'stop' && req.method === 'POST') {
        const out = jobMgr.stop(jobId);
        if (!out) throw new Denied('not-found', `后台任务不存在：${jobId}`);
        return sendJson(res, 200, out);
      }
      throw new Denied('method', '不支持的方法');
    }

    // ---------- 截屏 & 桌面 GUI ----------
    if (p === '/api/screenshot') {
      if (!o.screenshot) throw new Denied('screenshot-disabled', '电脑端没有开启截屏（启动时加 --screenshot 或 --gui）');
      const width = Math.min(2560, Math.max(320, Number(url.searchParams.get('width')) || 1440));
      const showCursor = url.searchParams.get('cursor') === '1' || url.searchParams.get('cursor') === 'true';
      let region = null;
      if (url.searchParams.has('rx') && url.searchParams.has('rw')) {
        region = {
          x: Number(url.searchParams.get('rx')) || 0,
          y: Number(url.searchParams.get('ry')) || 0,
          width: Number(url.searchParams.get('rw')) || 0,
          height: Number(url.searchParams.get('rh')) || 0,
        };
      }
      try {
        const { buf, meta } = await guiCtrl.screenshot({ width, region, showCursor });
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'no-store',
          'Content-Length': buf.length,
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': EXPOSED_HEADERS,
          'X-Polaris-Companion': VERSION,
          'X-Screen-Width': String(meta.screenWidth),
          'X-Screen-Height': String(meta.screenHeight),
          'X-Image-Width': String(meta.imageWidth),
          'X-Image-Height': String(meta.imageHeight),
          'X-Cursor-X': String(meta.cursorX),
          'X-Cursor-Y': String(meta.cursorY),
        });
        return res.end(buf);
      } catch (e) {
        if (/暂不支持/.test(String(e?.message))) throw new Denied('unsupported', e.message);
        throw e;
      }
    }

    if (p === '/api/gui/windows') {
      if (!o.gui) throw new Denied('gui-disabled', '电脑端没有开启桌面 GUI 操控（启动时加 --gui）');
      const windows = await guiCtrl.listWindows();
      return sendJson(res, 200, { windows });
    }

    if (p === '/api/gui/act') {
      if (req.method !== 'POST') throw new Denied('method', '只支持 POST');
      if (!o.gui) throw new Denied('gui-disabled', '电脑端没有开启桌面 GUI 操控（启动时加 --gui）');
      const body = await readJson(req);
      const actions = Array.isArray(body.actions) ? body.actions : body.type ? [body] : [];
      if (!actions.length) throw new BadRequest('缺少 actions');
      try {
        const r = await guiCtrl.act({
          actions,
          coordMode: body.coordMode || 'image',
          screenshotAfter: Boolean(body.screenshotAfter),
          width: Number(body.width) || 1440,
          showCursor: body.showCursor !== false,
        });
        return sendJson(res, 200, r);
      } catch (e) {
        throw new BadRequest(e instanceof Error ? e.message : String(e));
      }
    }

    throw new Denied('not-found', '接口不存在');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) return res.end();
      if (e instanceof Denied) {
        const status =
          e.code === 'unauthorized' ? 401 : e.code === 'throttled' || e.code === 'busy' ? 429 : e.code === 'not-found' ? 404 : e.code === 'method' ? 405 : 403;
        return sendJson(res, status, { error: e.code, message: e.message });
      }
      if (e instanceof BadRequest) return sendJson(res, 400, { error: 'bad-request', message: e.message });
      sendJson(res, 500, { error: 'internal', message: e?.message ?? String(e) });
    });
  });
  server.requestTimeout = 15 * 60 * 1000;

  return {
    server,
    info,
    roots,
    makePairCode,
    currentPairCode() {
      if (!pairCode || pairCode.used || Date.now() > pairCode.expiresAt) return null;
      return pairCode.code;
    },
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(o.port, o.host, resolve);
      });
      return { port: server.address().port, host: o.host };
    },
    async stop() {
      // 真实杀死所有运行中的命令子进程、后台任务与 GUI worker
      for (const entry of running.values()) {
        entry.abort();
        if (entry.child) killTree(entry.child);
      }
      running.clear();
      jobMgr.stopAll();
      guiCtrl.dispose();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function banner(c, addr, token) {
  const i = c.info();
  const yes = (b) => (b ? '✓' : '✗');
  const hosts = addr.host === '0.0.0.0' || addr.host === '::' ? lanAddresses() : [addr.host];
  const pairLine = typeof c.currentPairCode === 'function' ? c.currentPairCode() : null;
  return [
        `Polaris 电脑伴生服务 v${VERSION}（控制台：http://127.0.0.1:${addr.port}/）`,
    `  电脑：${i.name}（${i.os}，默认 shell：${shellLabel(i.shell)}）`,
    `  监听：http://${addr.host}:${addr.port}`,
    '  手机可用的地址：',
    ...hosts.map((a) => `    http://${a}:${addr.port}`),
    ...(pairLine ? [`  一次性配对码（10 分钟内有效，输到手机 App「设置 → 电脑 → 用配对码连接」）：`, `    ${pairLine}`] : []),
    `  令牌：${token}`,
    '  配对链接（在手机上点开就自动填好；等于钥匙，不要转发给别人）：',
    ...hosts.map((a) => `    polaris-phone://computer?h=${a}:${addr.port}&t=${token}`),
    '  允许读写的目录：',
    ...c.roots.map((r) => `    ${r}`),
    `  能力：执行命令 ${yes(i.caps.exec)}   读取/检索 ✓   写入/编辑 ${yes(i.caps.write)}   后台任务 ${yes(i.caps.jobs)}   截屏 ${yes(i.caps.screenshot)}   桌面GUI ${yes(i.caps.gui)}`,
    '',
    '把配对链接发到手机上点开（比如用任意聊天工具发给自己），或者在手机 App 的「设置 → 电脑」里手动填入地址和令牌。按 Ctrl+C 退出。',
  ].join('\n');
}

function shellLabel(s) {
  return { bash: 'Bash', powershell: 'PowerShell', pwsh: 'PowerShell 7', cmd: 'CMD', sh: 'sh' }[s] ?? s;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    console.log(
      '用法：node computer/companion.mjs [--port 7797] [--host 0.0.0.0] [--token 令牌] [--allow 目录]... [--name 名字] [--shell bash|powershell|cmd] [--no-exec] [--no-write] [--screenshot] [--gui] [--pair]',
    );
    return;
  }
  const token = o.token || (await loadOrCreateToken(o.configFile));
  const c = await createCompanion({ ...o, token });
  const addr = await c.start();
  console.log(banner(c, addr, token));
  const stop = () => c.stop().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const isDirectRun =
  (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) ||
  (Boolean(process.env.PM2_HOME) && process.env.pm_exec_path && import.meta.url === pathToFileURL(path.resolve(process.env.pm_exec_path)).href);

if (isDirectRun) {
  main().catch((e) => {
    console.error(`启动失败：${e.message}`);
    process.exit(1);
  });
}
