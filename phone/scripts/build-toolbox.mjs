/**
 * 构建内置工具箱（终端能力的随包层：bash、coreutils、curl、git、tmux、proot 等）。
 *
 *   node scripts/build-toolbox.mjs              按 toolbox.lock.json 构建两个 ABI（离线优先：命中缓存就不联网）
 *   node scripts/build-toolbox.mjs --arch aarch64|x86_64
 *   node scripts/build-toolbox.mjs --lock       刷新锁文件：重新解析依赖闭包并固定版本与 SHA256
 *   node scripts/build-toolbox.mjs --dry-run    只打印闭包与体积
 *   node scripts/build-toolbox.mjs --mirror <url>
 *
 * 料来自 Termux 包仓库：这些包面向 Android 的 bionic 构建，以各自的开源许可可再分发。
 * 脚本把每个 .deb 的 data.tar 解出来，去掉文档/头文件/静态库与服务端类组件，把写死的
 * `/data/data/com.termux/files/usr` 前缀改写为本应用的工具箱前缀，连同符号链接与可执行位
 * 一起写成 <abi>.zip（App 首次使用终端时在 Java 侧解压，见 TermEngine）。
 *
 * 产出在 .build/toolbox/out/（不进版本库），打包时由 scripts/build-apk.mjs 拷进安装包；
 * 版本与校验值固定在 toolbox.lock.json，各包的版权与许可汇总在 THIRD_PARTY_NOTICES_TOOLBOX.md。
 * 仓库镜像只保留各包的最新版，所以隔一段时间重建前要先 `--lock` 刷新。
 *
 * 需要本机 PATH 里有 `xz`（解 data.tar.xz，Node 没有内置的 xz 解码）。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.build', 'toolbox');
const OUT_DIR = path.join(CACHE, 'out');
const LOCK_PATH = path.join(ROOT, 'toolbox.lock.json');
const NOTICES_PATH = path.join(ROOT, 'THIRD_PARTY_NOTICES_TOOLBOX.md');

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const DRY = argv.includes('--dry-run');
const LOCK = argv.includes('--lock');
const ONLY_ARCH = flag('--arch');
const FORCE_MIRROR = flag('--mirror');

/** Termux 包仓库镜像，按顺序尝试 */
const MIRRORS = [
  // 官方源优先：版本最全（镜像下架旧包更快），GitHub runner 到它也最稳；
  // 教育网镜像保留兜底（本地/国内环境更快）。CI 实测 tuna/ustc 对 runner 偶发连接重置。
  'https://packages.termux.dev/apt/termux-main/',
  'https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main/',
  'https://mirrors.ustc.edu.cn/termux/apt/termux-main/',
];

/** ABI → Termux 包仓库的架构名 */
const ARCHS = { aarch64: 'arm64-v8a', x86_64: 'x86_64' };

/** 源包里的前缀 → App 里的工具箱前缀（与 TermEngine.TOOLBOX_PREFIX 保持一致） */
const TERMUX_PREFIX = '/data/data/com.termux/files/usr';
const APP_PREFIX = '/data/data/phone.polaris.app/files/usr';
const DEB_PREFIX_ROOT = 'data/data/com.termux/files/usr';

/**
 * 根包：工具箱「开箱即有」的命令，依赖闭包会自动带上所需的共享库。
 * 更重的语言运行时与编译器不随包，交给完整发行版（apt/apk）安装。
 */
const ROOT_PACKAGES = [
  'bash', 'busybox', 'coreutils', 'ca-certificates',
  'curl', 'git', 'jq', 'ripgrep', 'openssh', 'tmux', 'proot',
  'grep', 'sed', 'findutils', 'gawk', 'tar', 'gzip', 'xz-utils', 'diffutils', 'which', 'patch', 'unzip', 'procps',
];

/** 不进工具箱的包：Termux App 专用的配套脚本与守护，对独立的 bash 工具箱没有意义 */
const EXCLUDED = ['termux-tools', 'termux-services', 'termux-am', 'termux-exec', 'termux-keyring'];

/** 解出的包内这些路径前缀不进工具箱 */
const DROP_PREFIXES = ['share/doc/', 'share/man/', 'share/locale/', 'share/info/', 'include/', 'lib/pkgconfig/', 'share/bash-completion/'];
const DROP_SUFFIXES = ['.a', '.la', '.pc', '.h'];
/**
 * 明确不收录的文件：服务端与图形/邮件类组件不属于「随身工具箱」，
 * 以及只被上面这些组件用到的库。保留 ssh 客户端、git 的 http(s) 传输。
 */
const DROP_FILES = new Set([
  'bin/scalar', 'bin/git-shell',
  'libexec/git-core/git-daemon', 'libexec/git-core/git-imap-send', 'libexec/git-core/git-http-backend',
  'libexec/git-core/git-http-fetch', 'libexec/git-core/git-http-push', 'libexec/git-core/git-sh-i18n--envsubst',
  'bin/sshd', 'bin/sshd-session', 'bin/sshd-auth', 'libexec/sshd', 'libexec/sshd-session', 'libexec/sshd-auth',
  'etc/ssh/sshd_config', 'etc/ssh/sshd_config.d', 'etc/ssh/moduli',
]);
const DROP_FILE_PATTERNS = [/^lib\/libpcre2-(16|32)(\.so.*)?$/, /^lib\/libdb_cxx-[^/]+$/];

const log = (msg) => console.log(msg);
/** 本地日期 YYYY-MM-DD，写进锁文件与许可声明的「构建于」 */
const formatDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const die = (msg) => {
  console.error(`\n工具箱构建失败：${msg}\n`);
  process.exit(1);
};

// ------------------------------------------------------------ 包索引与锁文件

/** 解析 dpkg Packages 索引：返回 name → 条目 */
function parsePackagesIndex(text) {
  const map = new Map();
  for (const block of text.split(/\n\n+/)) {
    if (!block.trim()) continue;
    const fields = {};
    let lastKey = '';
    for (const line of block.split('\n')) {
      if (line.startsWith(' ') || line.startsWith('\t')) {
        fields[lastKey] += `\n${line.trim()}`;
        continue;
      }
      const i = line.indexOf(':');
      if (i <= 0) continue;
      lastKey = line.slice(0, i);
      fields[lastKey] = line.slice(i + 1).trim();
    }
    if (fields.Package) map.set(fields.Package, fields);
  }
  return map;
}

/** Depends 里的包名列表：取「a | b」的首选，忽略版本约束与 :arch 后缀 */
function dependsOf(entry) {
  const names = [];
  for (const group of (entry.Depends || '').split(',')) {
    const first = group.split('|')[0].trim();
    if (!first) continue;
    const name = first.split('(')[0].split(':')[0].trim();
    if (name) names.push(name);
  }
  return names;
}

/** 根包 + 依赖闭包（先依赖后自身，顺序稳定） */
function closure(index, roots) {
  const order = [];
  const seen = new Set();
  const visit = (name, via) => {
    if (seen.has(name) || EXCLUDED.includes(name)) return;
    const entry = index.get(name);
    if (!entry) {
      log(`  ! 仓库里没有包 ${name}（被 ${via} 依赖），跳过`);
      return;
    }
    seen.add(name);
    for (const dep of dependsOf(entry)) visit(dep, name);
    order.push(entry);
  };
  for (const r of roots) visit(r, '<root>');
  return order;
}

async function fetchText(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

/** 逐包下载（含网络抖动重试）。镜像偶发 fetch failed（连接重置/超时）会让
 * viaMirrors 整体换镜像重来，全部镜像都抖一次就全军覆没；单包先本地重试 3 次。 */
async function fetchBinary(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

/** 逐个镜像尝试，返回第一个成功的结果与所用镜像 */
async function viaMirrors(fn) {
  const list = FORCE_MIRROR ? [FORCE_MIRROR] : MIRRORS;
  const errors = [];
  for (const m of list) {
    const mirror = m.replace(/\/+$/, '');
    try {
      return { mirror, value: await fn(mirror) };
    } catch (e) {
      errors.push(`${mirror}：${e.message}`);
    }
  }
  die(`所有镜像都取不到：\n  ${errors.join('\n  ')}`);
}

const loadLock = () => JSON.parse(readFileSync(LOCK_PATH, 'utf8'));

// ------------------------------------------------------------ deb / tar 解包

/** 解 ar 归档：返回 name → 内容 */
function parseAr(buf) {
  if (buf.toString('latin1', 0, 8) !== '!<arch>\n') throw new Error('不是 ar 归档');
  const members = new Map();
  let off = 8;
  while (off + 60 <= buf.length) {
    const hdr = buf.toString('latin1', off, off + 60);
    if (hdr.slice(58, 60) !== '`\n') break;
    let name = hdr.slice(0, 16).trim();
    const size = Number(hdr.slice(48, 58).trim());
    let dataOff = off + 60;
    if (name.startsWith('#1/')) {
      // BSD 长文件名约定：#1/<长度>
      const n = Number(name.slice(3));
      name = buf.toString('latin1', dataOff, dataOff + n).replace(/\0+$/, '');
      dataOff += n;
    }
    members.set(name.replace(/\/$/, ''), buf.subarray(dataOff, dataOff + size));
    off = dataOff + size + (size % 2);
  }
  return members;
}

/** 用外部 xz 把 .xz 解成原始字节 */
function xzDecompress(file) {
  const r = spawnSync('xz', ['-dc', file], { maxBuffer: 1024 * 1024 * 1024 });
  if (r.error) die(`找不到 xz 命令（解 data.tar.xz 需要）：${r.error.message}`);
  if (r.status !== 0) die(`xz 解压失败：${r.stderr.toString()}`);
  return r.stdout;
}

/**
 * 解 tar 字节流：ustar + GNU 长文件名 + pax 扩展头（dpkg-deb 会用到）。
 * 返回 { path, type: 'file'|'dir'|'symlink'|'hardlink', mode, data?, link? }。
 */
function parseTar(buf) {
  const out = [];
  let off = 0;
  let longName = '';
  let longLink = '';
  let pax = {};
  const str = (s, e) => buf.toString('utf8', s, e).replace(/\0+$/, '');
  while (off + 512 <= buf.length) {
    if (buf[off] === 0) {
      off += 512;
      continue;
    }
    let name = str(off, off + 100);
    const mode = parseInt(str(off + 100, off + 108), 8) || 0;
    const size = parseInt(str(off + 124, off + 136), 8) || 0;
    const type = String.fromCharCode(buf[off + 156]);
    let link = str(off + 157, off + 257);
    const prefix = str(off + 345, off + 500);
    if (prefix && !name.startsWith('/')) name = `${prefix}/${name}`;
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;

    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (type === 'K') {
      longLink = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (type === 'x') {
      for (const m of data.toString('utf8').matchAll(/(?:^|\n)\d+ ([^\n=]+)=([^\n]*)\n/g)) pax[m[1]] = m[2];
      continue;
    }
    if (type === 'g') continue;
    if (longName) {
      name = longName;
      longName = '';
    }
    if (longLink) {
      link = longLink;
      longLink = '';
    }
    if (pax.path) {
      name = pax.path;
      pax = {};
    }
    name = name.replace(/^\.\//, '');
    if (!name || name === '.') continue;
    if (type === '5') out.push({ path: name, type: 'dir', mode });
    else if (type === '2') out.push({ path: name, type: 'symlink', mode, link });
    else if (type === '1') out.push({ path: name, type: 'hardlink', mode, link });
    else if (type === '0' || type === '' || type === '\0' || type === '7') out.push({ path: name, type: 'file', mode, data });
  }
  return out;
}

// ------------------------------------------------------------ zip 写出（deflate，条目数与体积都远小于 zip64 阈值）

/** 固定时间戳（2026-01-01 00:00）让同一份锁文件产出完全一致的 zip */
const DOS_TIME = (1 << 11) | (0 << 5) | 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

function writeZip(file, entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const push = (...bufs) => {
    for (const b of bufs) {
      chunks.push(b);
      offset += b.length;
    }
  };
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = e.data;
    const deflated = raw.length > 0 ? deflateRawSync(raw, { level: 9 }) : raw;
    // 压缩反而变大的（本来就压缩过的小文件）直接存储
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const packed = useDeflate ? deflated : raw;
    const crc = crc32(raw);
    const localOffset = offset;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // 文件名是 UTF-8
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(DOS_TIME, 10);
    lh.writeUInt16LE(DOS_DATE, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(packed.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    push(lh, name, packed);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(DOS_TIME, 12);
    ch.writeUInt16LE(DOS_DATE, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(packed.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(localOffset, 42);
    central.push(ch, name);
  }
  const cdStart = offset;
  for (const c of central) push(c);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(offset - cdStart, 12);
  eocd.writeUInt32LE(cdStart, 16);
  push(eocd);
  writeFileSync(file, Buffer.concat(chunks));
}

// ------------------------------------------------------------ 组装

const looksText = (buf) => {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
};

/** 把源包路径映射进工具箱；返回 null 表示不收录 */
function mapPath(p) {
  if (!p.startsWith(`${DEB_PREFIX_ROOT}/`)) return null;
  const rel = p.slice(DEB_PREFIX_ROOT.length + 1);
  if (!rel) return null;
  for (const pre of DROP_PREFIXES) if (rel.startsWith(pre)) return null;
  for (const suf of DROP_SUFFIXES) if (rel.endsWith(suf)) return null;
  if (DROP_FILES.has(rel)) return null;
  for (const re of DROP_FILE_PATTERNS) if (re.test(rel)) return null;
  return rel;
}

const rewritePrefix = (text) => text.split(TERMUX_PREFIX).join(APP_PREFIX);

/** 取（必要时下载并校验）一个 .deb */
async function fetchDeb(pkg, mirror, cacheDir) {
  const file = path.join(cacheDir, path.basename(pkg.filename));
  const check = (buf) => !pkg.sha256 || createHash('sha256').update(buf).digest('hex') === pkg.sha256;
  if (existsSync(file)) {
    const cached = readFileSync(file);
    if (check(cached)) return cached;
    rmSync(file, { force: true });
  }
  const deb = await fetchBinary(`${mirror}/${pkg.filename}`).catch((e) => {
    throw new Error(`${pkg.filename}：${e.message}`);
  });
  if (!check(deb)) throw new Error(`${pkg.filename} 的 SHA256 与锁文件不符`);
  writeFileSync(file, deb);
  return deb;
}

/** 解一个 .deb：返回 { files: Map<rel, {mode, data|link, hard?}>, copyright? } */
function unpackDeb(deb) {
  const members = parseAr(deb);
  const dataName = [...members.keys()].find((k) => k.startsWith('data.tar'));
  if (!dataName) throw new Error('deb 里没有 data.tar');
  const ext = dataName.split('.').pop();
  const files = new Map();
  let copyright = '';
  const entries = ext === 'xz'
    ? (() => {
        const tmp = path.join(CACHE, `__tmp-${process.pid}.tar.xz`);
        writeFileSync(tmp, members.get(dataName));
        const raw = xzDecompress(tmp);
        rmSync(tmp, { force: true });
        return parseTar(raw);
      })()
    : parseTar(members.get(dataName));
  for (const ent of entries) {
    if (ent.type === 'dir') continue;
    const name = path.posix.basename(ent.path);
    if (ent.type === 'file' && /^copyright$/.test(name) && ent.path.includes('/share/doc/')) {
      copyright = ent.data.toString('utf8');
    }
    const rel = mapPath(ent.path);
    if (!rel) continue;
    if (ent.type === 'file') {
      let data = Buffer.from(ent.data);
      // 脚本与配置里写死的 Termux 前缀改成本应用的（只动文本文件，避免误伤二进制）
      if (looksText(data) && data.includes(TERMUX_PREFIX)) data = Buffer.from(rewritePrefix(data.toString('utf8')));
      files.set(rel, { mode: ent.mode, data });
    } else if (ent.type === 'symlink') {
      files.set(rel, { mode: ent.mode, link: rewritePrefix(ent.link) });
    } else if (ent.type === 'hardlink') {
      // tar 的硬链接指向同归档内先出现的成员，改成相对符号链接即可
      const targetRel = mapPath(ent.link);
      if (targetRel) files.set(rel, { mode: ent.mode, link: targetRel, hard: true });
    }
  }
  return { files, copyright };
}

/** 把符号链接解析成它最终指向的工具箱内路径（跟随多级链接）；悬空返回 null */
function resolveLink(rel, files, depth = 0) {
  if (depth > 8) return null;
  const f = files.get(rel);
  if (!f || !f.link) return f ? rel : null;
  let target = f.link;
  if (f.hard || !target.startsWith('/')) {
    const base = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/') + 1) : '';
    const parts = [];
    for (const seg of `${base}${target}`.split('/')) {
      if (seg === '..') parts.pop();
      else if (seg && seg !== '.') parts.push(seg);
    }
    return resolveLink(parts.join('/'), files, depth + 1);
  }
  return target.startsWith(`${APP_PREFIX}/`) ? resolveLink(target.slice(APP_PREFIX.length + 1), files, depth + 1) : null;
}

function buildArchFromLock(arch, lock, mirror) {
  const spec = lock.arch[arch];
  if (!spec) die(`锁文件里没有架构 ${arch}，先执行 node scripts/build-toolbox.mjs --lock`);
  const cacheDir = path.join(CACHE, arch);
  const files = new Map();
  const copyrights = [];
  for (const pkg of spec.packages) {
    const debPath = path.join(cacheDir, path.basename(pkg.filename));
    if (!existsSync(debPath)) die(`缓存里没有 ${pkg.filename}（应为上一步已补齐，检查 .build/toolbox/${arch}/）`);
    const { files: pkgFiles, copyright } = unpackDeb(readFileSync(debPath));
    for (const [rel, f] of pkgFiles) files.set(rel, f);
    if (copyright) copyrights.push({ name: pkg.name, version: pkg.version, text: copyright });
  }

  const realFiles = new Map([...files].filter(([, f]) => f.data));
  // 去掉指向已裁掉文件的悬空链接（比如指向 git-daemon 的别名）
  const links = [];
  let dropped = 0;
  for (const [rel, f] of files) {
    if (!f.link) continue;
    const final = resolveLink(rel, files);
    if (!final || !realFiles.has(final)) {
      dropped += 1;
      continue;
    }
    links.push({ name: rel, target: f.link });
  }

  const sorted = [...realFiles].sort(([a], [b]) => (a < b ? -1 : 1));
  const exec = sorted.filter(([, f]) => (f.mode & 0o111) !== 0).map(([rel]) => rel);
  const manifest = {
    abi: spec.abi,
    prefix: APP_PREFIX,
    builtAt: lock.lockedAt,
    symlinks: links,
    exec,
    packages: spec.packages.map((p) => ({ name: p.name, version: p.version })),
  };
  const zipPath = path.join(OUT_DIR, `${spec.abi}.zip`);
  writeZip(zipPath, [
    ...sorted.map(([rel, f]) => ({ name: `files/${rel}`, data: f.data })),
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest), 'utf8') },
  ]);
  const rawTotal = sorted.reduce((n, [, f]) => n + f.data.length, 0);
  const zipSize = statSync(zipPath).size;
  log(`  ${arch}: ${sorted.length} 个文件 + ${links.length} 个符号链接（裁掉 ${dropped} 个悬空链接）`);
  log(`     原始 ${(rawTotal / 1024 / 1024).toFixed(1)} MB → ${spec.abi}.zip ${(zipSize / 1024 / 1024).toFixed(1)} MB`);
  return { arch, abi: spec.abi, zipSize, rawTotal, copyrights };
}

async function main() {
  mkdirSync(CACHE, { recursive: true });
  mkdirSync(OUT_DIR, { recursive: true });
  const archList = ONLY_ARCH ? [ONLY_ARCH] : Object.keys(ARCHS);

  if (LOCK || !existsSync(LOCK_PATH)) {
    // 刷新锁文件：读索引 → 求闭包 → 记下版本与校验值
    log('刷新 toolbox.lock.json…');
    const lock = {
      version: 1,
      lockedAt: formatDate(),
      roots: ROOT_PACKAGES,
      excluded: EXCLUDED,
      prefix: APP_PREFIX,
      arch: {},
    };
    let mirror = '';
    for (const arch of archList) {
      const got = await viaMirrors(async (m) => ({
        index: parsePackagesIndex(await fetchText(`${m}/dists/stable/main/binary-${arch}/Packages`)),
        mirror: m,
      }));
      mirror = got.mirror;
      const pkgs = closure(got.value.index, ROOT_PACKAGES);
      lock.arch[arch] = {
        abi: ARCHS[arch],
        packages: pkgs.map((p) => ({
          name: p.Package,
          version: p.Version,
          filename: p.Filename,
          sha256: p.SHA256 || '',
          size: Number(p.Size) || 0,
        })),
      };
      log(`  ${arch}: ${pkgs.length} 个包`);
    }
    lock.mirror = mirror;
    if (DRY) return;
    writeFileSync(LOCK_PATH, `${JSON.stringify(lock, null, 2)}\n`);
    log(`已写入 ${path.relative(ROOT, LOCK_PATH)}（镜像 ${mirror}）`);
  }

  const lock = loadLock();
  if (DRY) {
    for (const arch of archList) {
      const spec = lock.arch[arch];
      if (!spec) continue;
      const debBytes = spec.packages.reduce((n, p) => n + p.size, 0);
      log(`${arch}: ${spec.packages.length} 个包，下载体积 ${(debBytes / 1024 / 1024).toFixed(1)} MB`);
      for (const p of spec.packages) log(`    ${p.name} ${p.version}`);
    }
    return;
  }

  // 补齐缓存：锁文件里的每个 .deb 都要在（命中就不联网）
  for (const arch of archList) {
    const spec = lock.arch[arch];
    if (!spec) die(`锁文件里没有架构 ${arch}，先执行 node scripts/build-toolbox.mjs --lock`);
    const cacheDir = path.join(CACHE, arch);
    mkdirSync(cacheDir, { recursive: true });
    const missing = spec.packages.filter((p) => !existsSync(path.join(cacheDir, path.basename(p.filename))));
    log(`${arch}: ${spec.packages.length} 个包，${missing.length} 个需要下载`);
    if (missing.length === 0) continue;
    await viaMirrors(async (mirror) => {
      for (const p of missing) {
        await fetchDeb(p, mirror, cacheDir);
        process.stdout.write(`    ↓ ${path.basename(p.filename)}\n`);
      }
    });
  }

  const results = archList.map((arch) => buildArchFromLock(arch, lock));
  const arm = results.find((r) => r.arch === 'aarch64');
  writeFileSync(
    path.join(OUT_DIR, 'toolbox.json'),
    `${JSON.stringify(
      {
        lockedAt: lock.lockedAt,
        abis: Object.fromEntries(results.map((r) => [r.abi, { zipBytes: r.zipSize, rawBytes: r.rawTotal }])),
      },
      null,
      2,
    )}\n`,
  );

  // 第三方许可声明：各包的 copyright 汇总（两个 ABI 的包同名同版本，只留一份）
  const seen = new Set();
  const sections = [];
  for (const r of [...(arm ? [arm] : []), ...results]) {
    for (const c of r.copyrights) {
      if (seen.has(c.name)) continue;
      seen.add(c.name);
      sections.push(`## ${c.name} ${c.version}\n\n\`\`\`\n${c.text.trim()}\n\`\`\`\n`);
    }
  }
  const source = arm ?? results[0];
  const names = (source?.copyrights ?? []).map((c) => `- ${c.name} ${c.version}`).join('\n');
  const md = [
    '# 内置工具箱第三方许可声明',
    '',
    `生成于 ${lock.lockedAt}，由 \`scripts/build-toolbox.mjs\` 依据 \`toolbox.lock.json\` 产出，请勿手改。`,
    '',
    'Polaris Phone 的安装包内置了一份命令行工具箱（bash、coreutils、curl、git、tmux、proot 等），',
    '供「终端」能力与 AI 的 bash 工具使用。这些程序以独立可执行文件的形式随包分发，',
    '与 Polaris Phone 自身代码是聚合关系，不属于 Polaris Phone 的一部分，',
    '各自适用其原始许可证（GPL、LGPL、BSD、MIT、OpenSSL、Apache-2.0 等，见下）。',
    '',
    `二进制来自 Termux 包仓库镜像 \`${lock.mirror ?? ''}\`，版本与校验值见 \`toolbox.lock.json\`；`,
    '对应源码见各包的上游项目与 Termux 的构建脚本仓库 https://github.com/termux/termux-packages 。',
    '',
    '## 收录的包',
    '',
    names,
    '',
    '## 各包的版权与许可声明',
    '',
    ...sections.flatMap((s) => [s, '---', '']),
  ].join('\n');
  writeFileSync(NOTICES_PATH, md.replace(/\n---\n$/, '\n'));
  log(`\n产出目录：${path.relative(ROOT, OUT_DIR)}；已更新 ${path.basename(NOTICES_PATH)}`);
}

main().catch((e) => die(e?.stack || String(e)));
