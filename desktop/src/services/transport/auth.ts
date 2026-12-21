/**
 * Web 模式服务端地址 / Token 管理
 */

import { eventBus } from '@/services/eventBus';

const SERVER_URL_KEY = 'polaris_server_url';
const TOKEN_MD5_KEY = 'polaris_web_token_md5';
/** 已连接过的服务地址历史（JSON 数组），最近使用排在前面 */
const SERVER_HISTORY_KEY = 'polaris_server_history';
/** 用户主动断开后，阻止 getServerUrl 回退到页面 origin */
const DISCONNECT_REQUESTED_KEY = 'polaris_disconnect_requested';
/** 历史记录上限，超出后丢弃最旧条目 */
const MAX_HISTORY_ENTRIES = 10;

// ─── Dev-only: 后端发现文件自发现 ──────────────────────────────
//
// 仅在 vite dev (import.meta.env.DEV) 且 VITE_FORCE_HTTP=1 时启用。
// 后端在 debug 构建 + POLARIS_DEV=1 时把「实际端口 + 当前 token md5」写到
// public/.polaris-dev/server.json，前端从这里自发现：
//   - 端口动态顺延（9830 被占 → 9821...）也能自动跟上，无需写死地址
//   - token md5 由后端从运行中 config.web.token 现算，天然与后端一致
//   - 只读内存缓存，不写 localStorage，不污染已保存配置
//   - release 构建 DEV=false，此逻辑整体不生效，线上 web 行为不变

interface DevServerDiscovery {
  url: string;
  tokenSha256?: string | null;
  tokenMd5: string | null;
  generatedAt: number;
  pid: number;
}

/** 发现文件内存缓存（不落盘） */
let devDiscovery: DevServerDiscovery | null = null;
/** 是否已发起过预取（避免重复 fetch） */
let devDiscoveryFetched = false;
/** 发现文件新鲜度阈值（毫秒）。超过则认为后端已退出，忽略。 */
const DEV_DISCOVERY_MAX_AGE = 5 * 60 * 1000;

/** 是否启用 dev 强制 HTTP 自发现 */
function isDevHttpDiscoveryEnabled(): boolean {
  try {
    if (!import.meta.env.DEV) return false;
    if (typeof window === 'undefined') return false;
    // 强制 HTTP 开关：显式开启则启用发现。
    if (import.meta.env.VITE_FORCE_HTTP === '1') return true;
    // vite dev server 环境（页面托管于 9827）：无论是否显式强制，
    // 只要非 Tauri 桌面（套件含内置浏览器等 HTTP 场景），就启用 dev 发现 ——
    // 这样内置浏览器在无 VITE_FORCE_HTTP 时也能自动拿到后端端口 + token md5。
    return !('__TAURI_INTERNALS__' in window);
  } catch {
    return false;
  }
}

/**
 * 预取后端发现文件（fire-and-forget，模块加载时调用一次）。
 * 成功后派发自定义事件，供 transport 层重建连接（首次 fetch 时
 * getServerUrl 可能已回退到 origin，需在发现文件到达后纠正）。
 */
function prefetchDevDiscovery(): void {
  if (!isDevHttpDiscoveryEnabled() || devDiscoveryFetched) return;
  devDiscoveryFetched = true;

  void fetch('/.polaris-dev/server.json', { cache: 'no-store' })
    .then(async (res) => {
      if (!res.ok) return;
      const data = (await res.json()) as DevServerDiscovery;
      // 时效校验：发现文件过旧（后端已退出但文件残留）则忽略
      const fresh = typeof data.generatedAt === 'number' &&
        Date.now() - data.generatedAt < DEV_DISCOVERY_MAX_AGE;
      if (!fresh || !data.url) return;
      devDiscovery = data;
      // 通知 transport 层：发现文件就绪，可重建连接
      if (typeof window !== 'undefined') {
        eventBus.emit('polaris:dev-discovery-ready', undefined);
      }
    })
    .catch(() => {
      // 后端未启动 / 文件不存在：静默忽略，回退原逻辑
    });
}

// 模块加载即预取（仅 dev + 强制 HTTP 时真正发请求）
prefetchDevDiscovery();


/**
 * 获取服务器地址
 *
 * 优先级: localStorage > window.location.origin
 * 移动端 Tauri 中，window.location.origin 是 tauri://localhost，
 * 不可用作 API 地址，因此移动端必须通过 localStorage 预设服务器地址。
 *
 * 如果用户主动断开（clearServerUrl），则不再回退到页面 origin，
 * 返回空字符串以确保重新进入设置页。
 */
export function getServerUrl(): string {
  // Dev-only: 优先读后端发现文件（动态端口自发现）。
  // DEV=false 时 isDevHttpDiscoveryEnabled 恒 false，走原逻辑。
  if (isDevHttpDiscoveryEnabled() && devDiscovery?.url) {
    return devDiscovery.url;
  }

  const stored = localStorage.getItem(SERVER_URL_KEY);
  if (stored) return stored;

  // 用户主动断开后不从页面 origin 回退
  if (localStorage.getItem(DISCONNECT_REQUESTED_KEY) === '1') {
    return '';
  }

  // 移动端 Tauri WebView 的 origin 是 tauri.localhost，不可用
  const origin = window.location.origin;
  if (origin.includes('tauri.localhost') || origin === 'tauri://localhost') {
    return '';
  }

  return origin;
}

function isMobileTauri(): boolean {
  return typeof navigator !== 'undefined' &&
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) &&
    ('__TAURI_INTERNALS__' in window);
}

/** 保存服务器地址 */
export function storeServerUrl(url: string): void {
  const trimmed = url.trim();
  if (!trimmed) return;
  localStorage.setItem(SERVER_URL_KEY, trimmed);
  // 重新连接后清除断开标记，恢复正常的 origin 回退行为
  localStorage.removeItem(DISCONNECT_REQUESTED_KEY);
  // 移动端同步保存到 Rust 后端（持久化到文件）
  saveToMobileBackend(url);
}

/**
 * 将服务器配置同步保存到移动端 Rust 后端
 * 静默失败，不影响主流程
 */
async function saveToMobileBackend(url: string): Promise<void> {
  try {
    if (!isMobileTauri()) return;
    const { invoke } = await import('@tauri-apps/api/core');
    const token = localStorage.getItem(TOKEN_MD5_KEY) || '';
    await invoke('set_server_config', { serverUrl: url, token });
  } catch {
    // 移动端后端不可用时静默忽略
  }
}

/** 读取 token 凭据摘要（W0-D2：优先 SHA-256，过渡兼容旧 MD5；为空表示不启用鉴权） */
export function getTokenMd5(): string {
  // Dev-only: 优先读后端发现文件里的 tokenSha256（兼容回退 tokenMd5）。
  if (isDevHttpDiscoveryEnabled() && devDiscovery) {
    return devDiscovery.tokenSha256 ?? devDiscovery.tokenMd5 ?? '';
  }
  return localStorage.getItem(TOKEN_MD5_KEY) || '';
}

/** 保存 token 凭据摘要（传入空字符串表示清空/关闭鉴权） */
export function storeTokenMd5(tokenDigest: string): void {
  // 用户显式输入/清空 Token 时同步失效旧的 devDiscovery 凭据，
  // 防止过期的自发现 token 覆盖用户输入（导致登录后仍 401）。
  if (devDiscovery) {
    devDiscovery = { ...devDiscovery, tokenSha256: null, tokenMd5: null };
  }
  localStorage.setItem(TOKEN_MD5_KEY, tokenDigest);
  saveToMobileBackend(localStorage.getItem(SERVER_URL_KEY) || '');
}

// ─── 连接历史 ──────────────────────────────────────────────

export interface ServerHistoryEntry {
  /** 服务地址 */
  url: string;
  /** Token MD5（可选，为空表示该地址未配 Token） */
  tokenMd5?: string;
  /** 最近使用时间戳（ms） */
  lastUsed: number;
}

/** 读取历史记录（按最近使用倒序，最多 MAX_HISTORY_ENTRIES 条） */
export function getServerHistory(): ServerHistoryEntry[] {
  try {
    const raw = localStorage.getItem(SERVER_HISTORY_KEY);
    if (!raw) return [];
    return JSON.parse(raw) as ServerHistoryEntry[];
  } catch {
    return [];
  }
}

/**
 * 添加或更新历史记录。
 * - 同 url 的已有条目会被移到首位并更新 tokenMd5 / lastUsed
 * - 去重并截断至 MAX_HISTORY_ENTRIES 条
 * - 不写 Token 明文，只存 MD5
 */
export function addServerToHistory(url: string, tokenMd5?: string): void {
  const existing = getServerHistory().filter((e) => e.url !== url);
  const entry: ServerHistoryEntry = {
    url,
    tokenMd5: tokenMd5 ? tokenMd5 : undefined,
    lastUsed: Date.now(),
  };
  const next = [entry, ...existing].slice(0, MAX_HISTORY_ENTRIES);
  localStorage.setItem(SERVER_HISTORY_KEY, JSON.stringify(next));
}

/** 从历史记录中移除指定地址 */
export function removeServerFromHistory(url: string): void {
  const filtered = getServerHistory().filter((e) => e.url !== url);
  localStorage.setItem(SERVER_HISTORY_KEY, JSON.stringify(filtered));
}

/** 清空全部历史记录 */
export function clearServerHistory(): void {
  localStorage.removeItem(SERVER_HISTORY_KEY);
}

/**
 * 断开当前连接（清除当前地址 + Token，保留历史记录）。
 * 设置断开标记，阻止 getServerUrl 回退到页面 origin。
 * 移动端会等待后端清空完成后再返回，避免与后续 storeServerUrl 的
 * saveToMobileBackend 发生写写竞态（两个 set_server_config 并发时
 * 后到达的空值会覆盖有效值）。
 */
export async function clearServerUrl(): Promise<void> {
  localStorage.removeItem(SERVER_URL_KEY);
  localStorage.removeItem(TOKEN_MD5_KEY);
  // 标记主动断开，防止 getServerUrl 回退到页面 origin
  localStorage.setItem(DISCONNECT_REQUESTED_KEY, '1');
  // 移动端等待后端清空完成，消除与后续写入的竞态
  if (isMobileTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('set_server_config', { serverUrl: '', token: '' });
    } catch {
      // 静默失败，不影响前端断开体验
    }
  }
}

function rotl(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function add32(a: number, b: number): number {
  return (a + b) >>> 0;
}

function md5Bytes(input: Uint8Array): Uint8Array {
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0;
  }

  const S = new Uint8Array([
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ]);

  // Padding
  const origLen = input.length;
  const bitLen = origLen * 8;

  let paddedLen = origLen + 1;
  while ((paddedLen % 64) !== 56) paddedLen++;
  const buf = new Uint8Array(paddedLen + 8);
  buf.set(input, 0);
  buf[origLen] = 0x80;

  const bitLenLo = (bitLen >>> 0);
  const bitLenHi = Math.floor(bitLen / 2 ** 32) >>> 0;
  // append length in bits, little-endian 64-bit
  buf[paddedLen + 0] = bitLenLo & 0xff;
  buf[paddedLen + 1] = (bitLenLo >>> 8) & 0xff;
  buf[paddedLen + 2] = (bitLenLo >>> 16) & 0xff;
  buf[paddedLen + 3] = (bitLenLo >>> 24) & 0xff;
  buf[paddedLen + 4] = bitLenHi & 0xff;
  buf[paddedLen + 5] = (bitLenHi >>> 8) & 0xff;
  buf[paddedLen + 6] = (bitLenHi >>> 16) & 0xff;
  buf[paddedLen + 7] = (bitLenHi >>> 24) & 0xff;

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const M = new Uint32Array(16);

  for (let offset = 0; offset < buf.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      M[i] = (buf[j] | (buf[j + 1] << 8) | (buf[j + 2] << 16) | (buf[j + 3] << 24)) >>> 0;
    }

    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;

    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;

      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }

      const tmp = D;
      D = C;
      C = B;
      const sum = add32(add32(add32(A, F >>> 0), K[i]), M[g]);
      B = add32(B, rotl(sum, S[i]));
      A = tmp;
    }

    a0 = add32(a0, A);
    b0 = add32(b0, B);
    c0 = add32(c0, C);
    d0 = add32(d0, D);
  }

  const out = new Uint8Array(16);
  const words = [a0, b0, c0, d0];
  for (let i = 0; i < 4; i++) {
    const w = words[i];
    out[i * 4 + 0] = w & 0xff;
    out[i * 4 + 1] = (w >>> 8) & 0xff;
    out[i * 4 + 2] = (w >>> 16) & 0xff;
    out[i * 4 + 3] = (w >>> 24) & 0xff;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    hex += b.toString(16).padStart(2, '0');
  }
  return hex;
}

/** 纯 JS SHA-256（FIPS 180-4），供非安全上下文（局域网 HTTP+IP，crypto.subtle 不可用）兜底 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256Bytes(msg: Uint8Array): Uint8Array {
  const bitLen = msg.length * 8;
  const padLen = ((56 - ((msg.length + 1) % 64)) + 64) % 64;
  const totalLen = msg.length + 1 + padLen + 8;
  const buf = new Uint8Array(totalLen);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

/** 计算 SHA-256 (hex, lowercase)——W0-D2 主鉴权摘要算法 */
export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return bytesToHex(new Uint8Array(digest));
  }
  return bytesToHex(sha256Bytes(bytes));
}

/** 计算 MD5 (hex, lowercase)（保留供向后兼容） */
export async function md5Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  return bytesToHex(md5Bytes(bytes));
}

/**
 * 从二维码扫描结果中解析服务地址和 Token。
 *
 * 格式: `http://ip:port?token=xxx`
 * 降级: 纯 URL 或纯文本
 */
export function parseQrContent(qrContent: string): {
  serverUrl: string;
  token: string;
} {
  try {
    const url = new URL(qrContent);
    const serverUrl = `${url.protocol}//${url.host}`;
    const token = url.searchParams.get('token') || '';
    return { serverUrl, token };
  } catch {
    // 不是合法 URL，作为纯文本返回
    return { serverUrl: qrContent, token: '' };
  }
}
