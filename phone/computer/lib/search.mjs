import { spawn } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  'coverage',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

const MAX_FILES_SCANNED = 20_000;
const MAX_FILE_SIZE_GREP = 512 * 1024;
const MAX_HITS_PER_FILE = 20;
const MAX_LINE_CHARS = 300;

/** 把简版 glob 模式（** / * / ? / {a,b}）编译为正则 */
export function globToRegExp(pattern, ignoreCase = process.platform === 'win32') {
  const norm = String(pattern || '**/*').replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if (ch === '{') {
      const close = norm.indexOf('}', i + 1);
      if (close > i) {
        const alts = norm
          .slice(i + 1, close)
          .split(',')
          .map((s) => s.replace(/[.+^$|()[\]\\]/g, '\\$&'));
        re += `(?:${alts.join('|')})`;
        i = close + 1;
      } else {
        re += '\\{';
        i += 1;
      }
    } else if ('.+^$|()[]\\'.includes(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re, ignoreCase ? 'i' : '');
}

function looksBinaryBuf(buf) {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i += 1) if (buf[i] === 0) return true;
  return false;
}

export async function globFiles({ rootDir, pattern = '**/*', maxResults = 200, timeoutMs = 8000 }) {
  const limit = Math.min(1000, Math.max(1, Number(maxResults) || 200));
  const pat = String(pattern || '**/*').trim() || '**/*';
  // 若模式不含路径分隔符（例如 "*.ts"），默认匹配任意子目录
  const effectivePat = !pat.includes('/') && !pat.includes('\\') && !pat.startsWith('**') ? `**/${pat}` : pat;
  const rx = globToRegExp(effectivePat);
  const deadline = Date.now() + timeoutMs;
  const matches = [];
  let scanned = 0;
  let truncated = false;

  async function walk(dir, relPrefix) {
    if (Date.now() > deadline || scanned >= MAX_FILES_SCANNED) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (Date.now() > deadline || scanned >= MAX_FILES_SCANNED) {
        truncated = true;
        return;
      }
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        await walk(path.join(dir, e.name), relPrefix ? `${relPrefix}/${e.name}` : e.name);
        continue;
      }
      if (!e.isFile()) continue;
      scanned += 1;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (rx.test(rel)) {
        const full = path.join(dir, e.name);
        let mtimeMs = 0;
        let size = 0;
        try {
          const st = await stat(full);
          mtimeMs = st.mtimeMs;
          size = st.size;
        } catch {
          // ignore
        }
        matches.push({ path: full, rel, size, mtimeMs });
        if (matches.length >= limit * 3) {
          truncated = true;
          return;
        }
      }
    }
  }

  await walk(rootDir, '');
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel));
  const out = matches.slice(0, limit);
  if (matches.length > limit) truncated = true;
  return { root: rootDir, pattern: pat, total: out.length, truncated, scanned, items: out };
}

function tryRipgrep({ targetPath, pattern, glob, ignoreCase, maxResults, timeoutMs }) {
  return new Promise((resolve) => {
    const args = ['--no-heading', '--line-number', '--color', 'never', '--max-count', String(MAX_HITS_PER_FILE)];
    if (ignoreCase) args.push('-i');
    if (glob) args.push('-g', glob);
    for (const d of SKIP_DIRS) args.push('-g', `!${d}/**`);
    args.push('--', pattern, targetPath);

    let child;
    try {
      child = spawn('rg', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return resolve(null);
    }
    const chunks = [];
    let totalBytes = 0;
    const capBytes = 512 * 1024;
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      done({ timedOut: true, raw: Buffer.concat(chunks).toString('utf8') });
    }, timeoutMs);
    child.on('error', () => done(null));
    child.stdout.on('data', (c) => {
      if (totalBytes < capBytes) {
        chunks.push(c);
        totalBytes += c.length;
      }
    });
    child.on('close', (code) => {
      // rg exit 0=matched, 1=no match, 2=error (e.g. bad regex)
      if (code === 2) return done(null);
      done({ timedOut: false, raw: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

export async function grepFiles({ targetPath, pattern, glob, ignoreCase = false, maxResults = 100, timeoutMs = 8000 }) {
  const pat = String(pattern || '');
  if (!pat) throw new Error('缺少 pattern');
  const limit = Math.min(300, Math.max(1, Number(maxResults) || 100));
  const st = await stat(targetPath).catch(() => null);
  if (!st) throw new Error(`路径不存在：${targetPath}`);

  // 优先尝试 ripgrep（更快），不可用或正则报错时自动回退纯 Node 实现
  const rgRes = await tryRipgrep({ targetPath, pattern: pat, glob, ignoreCase, maxResults: limit, timeoutMs });
  if (rgRes !== null) {
    const lines = rgRes.raw.split(/\r?\n/).filter(Boolean);
    const hits = [];
    const baseDir = st.isDirectory() ? targetPath : path.dirname(targetPath);
    for (const line of lines) {
      if (hits.length >= limit) break;
      // 单文件时 rg 输出 lineNo:text，目录时输出 path:lineNo:text（Windows 盘符 C:\... 需小心冒号）
      if (st.isFile()) {
        const m = /^(\d+):(.*)$/.exec(line);
        if (!m) continue;
        hits.push({
          file: targetPath,
          rel: path.basename(targetPath),
          line: Number(m[1]),
          text: m[2].slice(0, MAX_LINE_CHARS),
        });
      } else {
        const m = /^(.+?):(\d+):(.*)$/.exec(line);
        if (!m) continue;
        const abs = path.isAbsolute(m[1]) ? m[1] : path.resolve(baseDir, m[1]);
        hits.push({
          file: abs,
          rel: path.relative(baseDir, abs).replace(/\\/g, '/'),
          line: Number(m[2]),
          text: m[3].slice(0, MAX_LINE_CHARS),
        });
      }
    }
    return {
      engine: 'rg',
      pattern: pat,
      total: hits.length,
      truncated: rgRes.timedOut || lines.length > limit,
      hits,
    };
  }

  // 纯 Node 回退（正则无效时自动降级为字面量匹配）
  let rx;
  try {
    rx = new RegExp(pat, ignoreCase ? 'i' : '');
  } catch {
    const escaped = pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    rx = new RegExp(escaped, ignoreCase ? 'i' : '');
  }
  const globRx = glob
    ? globToRegExp(!glob.includes('/') && !glob.includes('\\') && !glob.startsWith('**') ? `**/${glob}` : glob)
    : null;
  const deadline = Date.now() + timeoutMs;
  const hits = [];
  let scanned = 0;
  let truncated = false;
  const baseDir = st.isDirectory() ? targetPath : path.dirname(targetPath);

  async function scanFile(full, rel) {
    if (hits.length >= limit || Date.now() > deadline) {
      truncated = true;
      return;
    }
    if (globRx && !globRx.test(rel)) return;
    scanned += 1;
    let fileSt;
    try {
      fileSt = await stat(full);
    } catch {
      return;
    }
    if (!fileSt.isFile() || fileSt.size > MAX_FILE_SIZE_GREP) return;
    let buf;
    try {
      buf = await readFile(full);
    } catch {
      return;
    }
    if (looksBinaryBuf(buf)) return;
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    let fileHits = 0;
    for (let i = 0; i < lines.length; i += 1) {
      if (rx.test(lines[i])) {
        hits.push({ file: full, rel, line: i + 1, text: lines[i].slice(0, MAX_LINE_CHARS) });
        fileHits += 1;
        if (hits.length >= limit) {
          truncated = true;
          return;
        }
        if (fileHits >= MAX_HITS_PER_FILE) break;
      }
    }
  }

  async function walk(dir, relPrefix) {
    if (hits.length >= limit || Date.now() > deadline || scanned >= MAX_FILES_SCANNED) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (hits.length >= limit || Date.now() > deadline || scanned >= MAX_FILES_SCANNED) {
        truncated = true;
        return;
      }
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        await walk(path.join(dir, e.name), relPrefix ? `${relPrefix}/${e.name}` : e.name);
      } else if (e.isFile()) {
        await scanFile(path.join(dir, e.name), relPrefix ? `${relPrefix}/${e.name}` : e.name);
      }
    }
  }

  if (st.isFile()) await scanFile(targetPath, path.basename(targetPath));
  else await walk(targetPath, '');

  return { engine: 'node', pattern: pat, total: hits.length, truncated, scanned, hits };
}
