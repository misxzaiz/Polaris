#!/usr/bin/env node
/**
 * Polaris Phone 电脑伴生服务
 *
 * 运行在电脑上，让手机 App 把「这台电脑」当作一项能力来使用：执行命令、读写文件、截屏。
 * 手机 App 不依赖它——它不开，App 其余一切照常，只是少了「电脑」这一项。
 *
 *   node computer/companion.mjs [--port 7797] [--host 0.0.0.0] [--token 令牌]
 *     [--allow 目录]...          允许读写的目录，可重复；默认：启动时所在目录
 *     [--name 名字] [--shell bash|powershell|cmd] [--no-exec] [--no-write] [--screenshot]
 *
 * 安全边界：
 *   - 所有接口都要 Bearer 令牌；不传 --token 时自动生成并记到 ~/.polaris-phone/companion.json。
 *   - 文件读写只允许在 --allow 列出的目录内。
 *   - 执行命令 = 对这台电脑的完全信任：它本身就是「在电脑上做任何事」，请只连接自己的电脑。
 */
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { open, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const VERSION = '0.1.0';
const WIN = process.platform === 'win32';
const MAX_BODY = 4 * 1024 * 1024;
const MAX_READ = 2 * 1024 * 1024;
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
    shell: '',
    maxOutputBytes: 64 * 1024,
    maxTimeoutMs: 10 * 60 * 1000,
    configFile: path.join(os.homedir(), '.polaris-phone', 'companion.json'),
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

function shellCommand(shell, cmd) {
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

function killTree(child) {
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

function decodeBuf(buf) {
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

/** 执行一条命令，收集输出（只保留开头 maxBytes 字节），超时则杀掉整棵进程树。 */
export function runCommand({ cmd, cwd, shell, timeoutMs, maxBytes, env }) {
  return new Promise((resolve, reject) => {
    const spec = shellCommand(shell, cmd);
    const child = spawn(spec.file, spec.args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      windowsHide: true,
      windowsVerbatimArguments: !!spec.verbatim,
      detached: !WIN, // POSIX 上单独进程组，便于整组杀掉
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = [];
    let outLen = 0;
    let errLen = 0;
    let err = [];
    let truncated = false;
    let timedOut = false;
    const collect = (isOut) => (chunk) => {
      const free = maxBytes - (isOut ? outLen : errLen);
      if (free <= 0) {
        truncated = true;
        return;
      }
      const keep = chunk.length > free ? chunk.subarray(0, free) : chunk;
      if (keep.length < chunk.length) truncated = true;
      (isOut ? out : err).push(keep);
      if (isOut) outLen += keep.length;
      else errLen += keep.length;
    };
    child.stdout.on('data', collect(true));
    child.stderr.on('data', collect(false));
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    const started = Date.now();
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Denied('spawn-failed', `无法启动命令：${e.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        signal: signal ?? null,
        timedOut,
        truncated,
        stdout: decodeBuf(Buffer.concat(out)),
        stderr: decodeBuf(Buffer.concat(err)),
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

/**
 * 把用户给的路径解析成绝对路径，并要求它落在允许的目录里。
 * 目标还不存在时（新建文件），检查最近的已存在的上级目录，再把剩余部分接回去。
 */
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

// ---------------------------------------------------------------- 截屏

async function screenshotWindows(width) {
  const dir = path.join(tmpdir(), 'polaris-phone-shot');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `shot-${process.pid}.ps1`);
  const script = `param([int]$Width = ${width})
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$w = $b.Width; $h = $b.Height
if ($w -gt $Width) { $h = [int]($h * $Width / $w); $w = $Width }
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$ms = New-Object System.IO.MemoryStream
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$ep = New-Object System.Drawing.Imaging.EncoderParameters 1
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, [long]80)
$bmp.Save($ms, $codec, $ep)
$bytes = $ms.ToArray()
$s = [Console]::OpenStandardOutput()
$s.Write($bytes, 0, $bytes.Length)
`;
  await writeFile(file, '\ufeff' + script, 'utf8');
  try {
    const buf = await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks = [];
      child.stdout.on('data', (c) => chunks.push(c));
      const errs = [];
      child.stderr.on('data', (c) => errs.push(c));
      const timer = setTimeout(() => {
        killTree(child);
        reject(new Error('截屏超时'));
      }, 20_000);
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);
        if (code !== 0 || buf.length < 100) return reject(new Error(`截屏失败（退出码 ${code}）：${decodeBuf(Buffer.concat(errs)).slice(0, 300)}`));
        resolve(buf);
      });
    });
    return buf;
  } finally {
    await unlink(file).catch(() => {});
  }
}

async function screenshotMac() {
  const file = path.join(tmpdir(), `polaris-phone-shot-${process.pid}.jpg`);
  await new Promise((resolve, reject) => {
    const child = spawn('screencapture', ['-x', '-t', 'jpg', file], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`screencapture 退出码 ${code}`))));
  });
  try {
    return await readFile(file);
  } finally {
    await unlink(file).catch(() => {});
  }
}

// ---------------------------------------------------------------- 服务

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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

/**
 * 创建伴生服务。所有可变行为都通过 options 传入，便于测试与复用。
 */
export async function createCompanion(options) {
  const o = { ...parseArgs([]), ...options };
  if (!validateToken(o.token)) throw new Error('令牌必须是 8 位以上的字母、数字、- 和 _');
  const roots = [];
  for (const dir of o.allow.length ? o.allow : [process.cwd()]) roots.push(await realpath(path.resolve(dir)));
  const shell = o.shell || detectDefaultShell();
  const running = new Map();
  const authFails = new Map();

  const info = () => ({
    name: o.name,
    os: osLabel(),
    version: VERSION,
    shell,
    caps: { exec: o.exec, read: true, write: o.write, screenshot: o.screenshot },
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

  /**
   * 失败计数（带 Bearer 与配对码共用）：配对端点在 authorize 之前，
   * 必须也计入限流，否则 6 位配对码在 10 分钟窗口内可被穷举。
   */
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

  // ---------- 一次性配对码（--pair 启动时生成；10 分钟内有效、单次使用） ----------
  // 与长期令牌并存：配对码只在生成它的那次进程里有效，重启即失效。
  let pairCode = null; // { code, expiresAt, used }
  // 配对失败独立计数：6 位码只有 100 万组合，不设限就能在有效期内穷举。
  // 连续 5 次错误立即作废本码 + 复用 authFails 的 IP 限流（10 次/分钟）。
  const MAX_PAIR_FAILS = 5;
  function makePairCode() {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    pairCode = { code, expiresAt: Date.now() + 10 * 60_000, used: false, fails: 0 };
    return code;
  }
  /** 配对失败计数（独立于 Bearer 令牌的失败计数）：达到上限作废本码。 */
  function notePairFail() {
    if (!pairCode) return;
    pairCode.fails = (pairCode.fails ?? 0) + 1;
    if (pairCode.fails >= MAX_PAIR_FAILS) pairCode.used = true; // 作废：换码重来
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
  // --pair 启动时立刻生成一枚
  if (o.pair) makePairCode();

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'OPTIONS') return sendJson(res, 204, {});
    if (!url.pathname.startsWith('/api/')) throw new Denied('not-found', '接口不存在');
    const p = url.pathname;

    // 配对端点不需要 Bearer：凭一次性配对码换长期令牌。
    // 但必须同样过 IP 限流（6 位码可穷举）+ 失败计数（5 次错码作废本码）。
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
      const id = randomBytes(6).toString('hex');
      running.set(id, Date.now());
      try {
        const r = await runCommand({ cmd, cwd, shell: body.shell || shell, timeoutMs, maxBytes: o.maxOutputBytes });
        return sendJson(res, 200, {
          exitCode: r.timedOut ? null : r.exitCode,
          stdout: r.stdout,
          stderr: r.timedOut ? `${r.stderr}\n[命令超过 ${Math.round(timeoutMs / 1000)} 秒仍未结束，已被终止]` : r.stderr,
          truncated: r.truncated,
          durationMs: r.durationMs,
          timedOut: r.timedOut,
        });
      } finally {
        running.delete(id);
      }
    }

    if (p === '/api/fs/list') {
      const dir = await resolveInside(roots, url.searchParams.get('path') ?? undefined);
      const st = await stat(dir).catch(() => null);
      if (!st?.isDirectory()) throw new BadRequest('不是一个目录');
      const entries = await readdir(dir, { withFileTypes: true });
      const items = [];
      for (const e of entries) {
        if (e.name === '.git' || e.name === 'node_modules') continue; // 太大且对模型没用
        let size = 0;
        let modified = 0;
        try {
          const s = await stat(path.join(dir, e.name));
          size = s.size;
          modified = s.mtimeMs;
        } catch {
          // 无权限等：照常列出，只是没有大小
        }
        items.push({ name: e.name, path: path.join(dir, e.name), kind: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other', size, modified });
      }
      items.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, 'zh') : a.kind === 'dir' ? -1 : 1));
      return sendJson(res, 200, items);
    }

    if (p === '/api/fs/read') {
      const file = await resolveInside(roots, url.searchParams.get('path') ?? undefined);
      const st = await stat(file).catch(() => null);
      if (!st?.isFile()) throw new BadRequest('不是一个文件');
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
      const tmp = `${file}.polaris-tmp-${process.pid}`;
      await writeFile(tmp, data);
      await rename(tmp, file); // 同目录改名替换，避免写到一半留下残缺文件
      return sendJson(res, 200, { path: file, bytes: data.length });
    }

    if (p === '/api/screenshot') {
      if (!o.screenshot) throw new Denied('screenshot-disabled', '电脑端没有开启截屏（启动时加 --screenshot）');
      const width = Math.min(2560, Math.max(640, Number(url.searchParams.get('width')) || 1440));
      const buf = WIN ? await screenshotWindows(width) : process.platform === 'darwin' ? await screenshotMac() : null;
      if (!buf) throw new Denied('unsupported', '这个系统暂不支持截屏');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Content-Length': buf.length, 'Access-Control-Allow-Origin': '*', 'X-Polaris-Companion': VERSION });
      return res.end(buf);
    }

    throw new Denied('not-found', '接口不存在');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) return res.end();
      if (e instanceof Denied) return sendJson(res, e.code === 'unauthorized' ? 401 : e.code === 'throttled' ? 429 : e.code === 'busy' ? 429 : 403, { error: e.code, message: e.message });
      if (e instanceof BadRequest) return sendJson(res, 400, { error: 'bad-request', message: e.message });
      sendJson(res, 500, { error: 'internal', message: e?.message ?? String(e) });
    });
  });
  server.requestTimeout = 15 * 60 * 1000;

  return {
    server,
    info,
    roots,
    /** 生成新的一次性配对码（测试与 --pair 重取用） */
    makePairCode,
    /** 当前未使用的配对码（给 banner 显示用）；已用/过期/未生成返回 null */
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
      for (const id of running.keys()) running.delete(id);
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
    `Polaris 电脑伴生服务 v${VERSION}`,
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
    `  能力：执行命令 ${yes(i.caps.exec)}   读取文件 ✓   写入文件 ${yes(i.caps.write)}   截屏 ${yes(i.caps.screenshot)}`,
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
    console.log('用法：node computer/companion.mjs [--port 7797] [--host 0.0.0.0] [--token 令牌] [--allow 目录]... [--name 名字] [--shell bash|powershell|cmd] [--no-exec] [--no-write] [--screenshot]');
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

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(`启动失败：${e.message}`);
    process.exit(1);
  });
}
