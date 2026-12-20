/**
 * 手机端富媒体发送、魔数嗅探与纯前端 Excel/CSV/ZIP 引擎：
 * - 零第三方依赖，纯 TypeScript 实现：
 *   1) 魔数嗅探 sniffMediaBytes：识别 image / video / audio / sheet(xlsx/csv/tsv) / pdf / text / archive(zip/docx/pptx) / apk / other；
 *   2) 纯前端标准 OpenXML Excel (.xlsx) 生成器 buildXlsxBytes 与解析器 parseXlsxBytes（支持多工作表、数字/文本、Deflate/Store 解压，在线交互看表）；
 *   3) RFC 4180 CSV/TSV 解析与 UTF-8 BOM 导出；
 *   4) 纯前端 ZIP Central Directory 目录树解析 readZipEntries；
 * - 提供 4 个高内聚 AI 媒体工具：
 *   - push_media：推送手机临时文件(temp:)、画廊(gallery:)、网络直链(https://)、SAF(saf:)、电脑文件(computer:) 或直接内联内容到对话卡片；
 *   - make_sheet：一键生成标准 .xlsx / .csv 表格文件落盘 temp: 并发送可翻页/全列搜索/排序/统计/全屏/导出的交互表格卡；
 *   - send_voice：发送音频或文字转语音（支持云端 TTS 端点，零配置时自动渲染可重播/倍速/文本展开的本地语音磁带卡）；
 *   - push_video：推送视频播放卡（支持卡内倍速/全屏，一键转交内置轻量浏览器悬浮小窗播放）。
 */
import type { RelayRequest } from './bridge.ts';
import type { ToolDef, ToolOutput } from './loop.ts';
import { readTempFile, saveTempFile, type TempFileMeta, type TempKv } from './temp-files.ts';
import type { GalleryItemDoc } from './types.ts';

export type MediaKind = 'image' | 'video' | 'audio' | 'sheet' | 'pdf' | 'text' | 'archive' | 'apk' | 'other';

export interface SheetTabData {
  name: string;
  headers: string[];
  rows: string[][];
}

export interface ZipEntryInfo {
  name: string;
  size: number;
  dir: boolean;
}

export interface MediaCardItem {
  id: string;
  kind: MediaKind;
  title: string;
  name: string;
  ext: string;
  mime: string;
  bytes: number;
  /** 手机临时文件空间路径（temp:...），卡片按需从中水合大文件不膨胀会话 JSON */
  tempPath?: string;
  /** 网络直链或 data URL（音视频/外链图片优先走直链流式播放） */
  url?: string;
  /** 表格预览数据（多工作表，直接内嵌首屏秒开，同时完整文件落盘 temp: 供导出） */
  sheets?: SheetTabData[];
  /** 文本预览片段（防大文件膨胀消息体） */
  textPreview?: string;
  textTruncated?: boolean;
  /** 压缩包目录树预览 */
  zipEntries?: ZipEntryInfo[];
  zipTotal?: number;
  /** 语音卡元数据（离线 TTS 或云端 TTS 字幕原文） */
  ttsText?: string;
  voice?: string;
  /** 视频封面图 */
  poster?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  m3u8: 'application/vnd.apple.mpegurl',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
  txt: 'text/plain',
  log: 'text/plain',
  json: 'application/json',
  md: 'text/markdown',
  js: 'text/javascript',
  mjs: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  css: 'text/css',
  html: 'text/html',
  xml: 'application/xml',
  py: 'text/x-python',
  sh: 'text/x-shellscript',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  sql: 'text/plain',
  zip: 'application/zip',
  apk: 'application/vnd.android.package-archive',
};

const TEXT_EXT_SET = new Set([
  'txt', 'log', 'json', 'md', 'markdown', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'css', 'html', 'xml', 'py', 'sh', 'yaml', 'yml', 'sql', 'ini', 'toml', 'java', 'go', 'rs', 'c', 'cpp',
]);

export function mimeForExt(ext: string, fallback = 'application/octet-stream'): string {
  return MIME_BY_EXT[ext.toLowerCase().replace(/^\./, '')] || fallback;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.includes(',') && b64.startsWith('data:') ? b64.slice(b64.indexOf(',') + 1) : b64;
  const bin = atob(clean.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function latin1(bytes: Uint8Array, start: number, end: number): string {
  const hi = Math.min(bytes.length, end);
  let out = '';
  for (let i = start; i < hi; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function tryDecodeUtf8(bytes: Uint8Array): string | null {
  const probe = bytes.subarray(0, Math.min(bytes.length, 32 * 1024));
  let zeroCount = 0;
  for (let i = 0; i < probe.length; i++) {
    if (probe[i] === 0) zeroCount++;
  }
  if (zeroCount > 0) return null;
  try {
    const dec = new TextDecoder('utf-8', { fatal: true });
    return dec.decode(bytes);
  } catch {
    try {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(probe);
      let bad = 0;
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0xfffd) bad++;
      if (text.length > 0 && bad / text.length > 0.05) return null;
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch {
      return null;
    }
  }
}

// ============================================================ 纯前端 ZIP 读取与写入

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readU16LE(b: Uint8Array, off: number): number {
  return b[off] | (b[off + 1] << 8);
}

function readU32LE(b: Uint8Array, off: number): number {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
}

function writeU16LE(b: Uint8Array, off: number, v: number): void {
  b[off] = v & 0xff;
  b[off + 1] = (v >>> 8) & 0xff;
}

function writeU32LE(b: Uint8Array, off: number, v: number): void {
  b[off] = v & 0xff;
  b[off + 1] = (v >>> 8) & 0xff;
  b[off + 2] = (v >>> 16) & 0xff;
  b[off + 3] = (v >>> 24) & 0xff;
}

interface RawZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  dir: boolean;
}

function parseZipCentralDir(bytes: Uint8Array): RawZipEntry[] {
  const len = bytes.length;
  if (len < 22) return [];
  const minPos = Math.max(0, len - 65557);
  let eocd = -1;
  for (let i = len - 22; i >= minPos; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return [];
  const totalEntries = readU16LE(bytes, eocd + 10);
  const cdOffset = readU32LE(bytes, eocd + 16);
  if (cdOffset >= len) return [];

  const dec = new TextDecoder('utf-8', { fatal: false });
  const out: RawZipEntry[] = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries && pos + 46 <= len; i++) {
    if (bytes[pos] !== 0x50 || bytes[pos + 1] !== 0x4b || bytes[pos + 2] !== 0x01 || bytes[pos + 3] !== 0x02) break;
    const method = readU16LE(bytes, pos + 10);
    const compressedSize = readU32LE(bytes, pos + 20);
    const uncompressedSize = readU32LE(bytes, pos + 24);
    const nameLen = readU16LE(bytes, pos + 28);
    const extraLen = readU16LE(bytes, pos + 30);
    const commentLen = readU16LE(bytes, pos + 32);
    const localHeaderOffset = readU32LE(bytes, pos + 42);
    if (pos + 46 + nameLen > len) break;
    const name = dec.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    out.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dir: name.endsWith('/'),
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** 解析 ZIP Central Directory 目录树（不整体解压，秒级完成） */
export function readZipEntries(bytes: Uint8Array, limit = 200): { entries: ZipEntryInfo[]; total: number } {
  const raw = parseZipCentralDir(bytes);
  return {
    total: raw.length,
    entries: raw.slice(0, limit).map((e) => ({ name: e.name, size: e.uncompressedSize, dir: e.dir })),
  };
}

/**
 * 并发驱动 WHATWG TransformStream（CompressionStream / DecompressionStream）：
 * 必须先启动 readable 消费再写入 writable，避免产物超出内部高水位时 writer.write/close 死锁。
 */
async function runByteTransform(
  stream: TransformStream<BufferSource, Uint8Array>,
  input: Uint8Array,
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);

  const readPromise = (async () => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  })();

  const writePromise = (async () => {
    await writer.write(copy);
    await writer.close();
  })();

  try {
    const [, out] = await Promise.all([writePromise, readPromise]);
    return out;
  } catch (err) {
    void writer.abort(err).catch(() => {});
    void reader.cancel(err).catch(() => {});
    throw err;
  } finally {
    try { writer.releaseLock(); } catch { /* ignore */ }
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前运行环境不支持 deflate-raw 解压');
  }
  return await runByteTransform(new DecompressionStream('deflate-raw') as unknown as TransformStream<BufferSource, Uint8Array>, compressed);
}

async function deflateRaw(plain: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    return await runByteTransform(new CompressionStream('deflate-raw') as unknown as TransformStream<BufferSource, Uint8Array>, plain);
  } catch {
    return null;
  }
}

export async function extractZipFileMap(bytes: Uint8Array, filter?: (name: string) => boolean): Promise<Map<string, Uint8Array>> {
  const entries = parseZipCentralDir(bytes);
  const map = new Map<string, Uint8Array>();
  for (const e of entries) {
    if (e.dir) continue;
    if (filter && !filter(e.name)) continue;
    const lh = e.localHeaderOffset;
    if (lh + 30 > bytes.length) continue;
    if (bytes[lh] !== 0x50 || bytes[lh + 1] !== 0x4b || bytes[lh + 2] !== 0x03 || bytes[lh + 3] !== 0x04) continue;
    const nameLen = readU16LE(bytes, lh + 26);
    const extraLen = readU16LE(bytes, lh + 28);
    const dataStart = lh + 30 + nameLen + extraLen;
    const dataEnd = dataStart + e.compressedSize;
    if (dataEnd > bytes.length) continue;
    const rawSlice = bytes.subarray(dataStart, dataEnd);
    if (e.method === 0) {
      map.set(e.name, new Uint8Array(rawSlice));
    } else if (e.method === 8) {
      map.set(e.name, await inflateRaw(rawSlice));
    }
  }
  return map;
}

/** 构造标准 ZIP 归档（优先 deflate 压缩，不可用时自动退回 Store 无压缩，100% 兼容 Excel/WPS/系统解压） */
export async function buildZipBytes(files: Array<{ name: string; data: Uint8Array }>): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const plain = f.data;
    const sum = crc32(plain);
    const deflated = plain.length > 64 ? await deflateRaw(plain) : null;
    const useDeflate = deflated !== null && deflated.length < plain.length;
    const payload = useDeflate ? deflated! : plain;
    const method = useDeflate ? 8 : 0;

    // Local file header (30 + nameLen)
    const lh = new Uint8Array(30 + nameBytes.length);
    writeU32LE(lh, 0, 0x04034b50);
    writeU16LE(lh, 4, 20); // version needed
    writeU16LE(lh, 6, 0x0800); // UTF-8 filename flag
    writeU16LE(lh, 8, method);
    writeU16LE(lh, 10, 0);
    writeU16LE(lh, 12, 0);
    writeU32LE(lh, 14, sum);
    writeU32LE(lh, 18, payload.length);
    writeU32LE(lh, 22, plain.length);
    writeU16LE(lh, 26, nameBytes.length);
    writeU16LE(lh, 28, 0);
    lh.set(nameBytes, 30);

    // Central directory header (46 + nameLen)
    const cd = new Uint8Array(46 + nameBytes.length);
    writeU32LE(cd, 0, 0x02014b50);
    writeU16LE(cd, 4, 20);
    writeU16LE(cd, 6, 20);
    writeU16LE(cd, 8, 0x0800);
    writeU16LE(cd, 10, method);
    writeU16LE(cd, 12, 0);
    writeU16LE(cd, 14, 0);
    writeU32LE(cd, 16, sum);
    writeU32LE(cd, 20, payload.length);
    writeU32LE(cd, 24, plain.length);
    writeU16LE(cd, 28, nameBytes.length);
    writeU16LE(cd, 30, 0);
    writeU16LE(cd, 32, 0);
    writeU16LE(cd, 34, 0);
    writeU16LE(cd, 36, 0);
    writeU32LE(cd, 38, 0);
    writeU32LE(cd, 42, offset);
    cd.set(nameBytes, 46);

    localParts.push(lh, payload);
    cdParts.push(cd);
    offset += lh.length + payload.length;
  }

  let cdSize = 0;
  for (const c of cdParts) cdSize += c.length;
  const eocd = new Uint8Array(22);
  writeU32LE(eocd, 0, 0x06054b50);
  writeU16LE(eocd, 4, 0);
  writeU16LE(eocd, 6, 0);
  writeU16LE(eocd, 8, files.length);
  writeU16LE(eocd, 10, files.length);
  writeU32LE(eocd, 12, cdSize);
  writeU32LE(eocd, 16, offset);
  writeU16LE(eocd, 20, 0);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of cdParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

// ============================================================ 魔数嗅探

/** 基于内容魔数判断真实媒体类型（不盲信文件名后缀） */
export function sniffMediaBytes(bytes: Uint8Array, nameHint = '', mimeHint = ''): { kind: MediaKind; ext: string; mime: string } {
  const len = bytes.length;
  const rawExt = (nameHint.split('.').pop() || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  // 1. 图片魔数
  if (len >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { kind: 'image', ext: 'png', mime: 'image/png' };
  }
  if (len >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { kind: 'image', ext: 'jpg', mime: 'image/jpeg' };
  }
  if (len >= 12 && latin1(bytes, 0, 4) === 'RIFF' && latin1(bytes, 8, 12) === 'WEBP') {
    return { kind: 'image', ext: 'webp', mime: 'image/webp' };
  }
  if (len >= 6 && (latin1(bytes, 0, 6) === 'GIF87a' || latin1(bytes, 0, 6) === 'GIF89a')) {
    return { kind: 'image', ext: 'gif', mime: 'image/gif' };
  }
  if (len >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { kind: 'image', ext: 'bmp', mime: 'image/bmp' };
  }

  // 2. PDF
  if (len >= 5 && latin1(bytes, 0, 5) === '%PDF-') {
    return { kind: 'pdf', ext: 'pdf', mime: 'application/pdf' };
  }

  // 3. ZIP 容器家族（APK / XLSX / DOCX / PPTX / ZIP）
  const isZip = len >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07);
  if (isZip) {
    const entries = parseZipCentralDir(bytes);
    const has = (re: RegExp) => entries.some((e) => re.test(e.name));
    if (has(/^AndroidManifest\.xml$/i) && has(/^classes\d*\.dex$/i)) {
      return { kind: 'apk', ext: 'apk', mime: mimeForExt('apk') };
    }
    if (has(/^\[Content_Types\]\.xml$/i)) {
      if (has(/^xl\//i)) return { kind: 'sheet', ext: 'xlsx', mime: mimeForExt('xlsx') };
      if (has(/^word\//i)) return { kind: 'archive', ext: 'docx', mime: mimeForExt('docx') };
      if (has(/^ppt\//i)) return { kind: 'archive', ext: 'pptx', mime: mimeForExt('pptx') };
    }
    if (!entries.length && latin1(bytes, 0, Math.min(4096, len)).includes('xl/')) {
      return { kind: 'sheet', ext: 'xlsx', mime: mimeForExt('xlsx') };
    }
    return { kind: 'archive', ext: 'zip', mime: 'application/zip' };
  }
  if (len >= 7 && latin1(bytes, 0, 7) === 'Rar!\x1a\x07') {
    return { kind: 'archive', ext: 'zip', mime: 'application/x-rar-compressed' };
  }

  // 4. 音频魔数
  if (len >= 3 && latin1(bytes, 0, 3) === 'ID3') return { kind: 'audio', ext: 'mp3', mime: 'audio/mpeg' };
  if (len >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (rawExt === 'mp3' || mimeHint.includes('mpeg'))) {
    return { kind: 'audio', ext: 'mp3', mime: 'audio/mpeg' };
  }
  if (len >= 12 && latin1(bytes, 0, 4) === 'RIFF' && latin1(bytes, 8, 12) === 'WAVE') {
    return { kind: 'audio', ext: 'wav', mime: 'audio/wav' };
  }
  if (len >= 4 && latin1(bytes, 0, 4) === 'OggS') return { kind: 'audio', ext: 'ogg', mime: 'audio/ogg' };
  if (len >= 4 && latin1(bytes, 0, 4) === 'fLaC') return { kind: 'audio', ext: 'flac', mime: 'audio/flac' };

  // 5. ISOBMFF ftyp（视频 / m4a / avif）与 WebM
  if (len >= 12 && latin1(bytes, 4, 8) === 'ftyp') {
    const brand = latin1(bytes, 8, 12);
    if (/^(avif|avis|heic|heix|mif1)/.test(brand)) return { kind: 'image', ext: 'avif', mime: 'image/avif' };
    if (brand === 'M4A ' || brand === 'M4B ') return { kind: 'audio', ext: 'm4a', mime: 'audio/mp4' };
    if (brand === 'qt  ') return { kind: 'video', ext: 'mov', mime: 'video/quicktime' };
    if (brand === 'webm') return { kind: 'video', ext: 'webm', mime: 'video/webm' };
    return { kind: 'video', ext: 'mp4', mime: 'video/mp4' };
  }
  if (len >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { kind: 'video', ext: 'webm', mime: 'video/webm' };
  }

  // 6. 纯文本 / CSV / TSV / SVG
  const text = tryDecodeUtf8(bytes);
  if (text !== null) {
    const trimmed = text.trimStart();
    if (trimmed.startsWith('<svg') || rawExt === 'svg') {
      return { kind: 'image', ext: 'svg', mime: 'image/svg+xml' };
    }
    if (rawExt === 'tsv') return { kind: 'sheet', ext: 'tsv', mime: 'text/tab-separated-values' };
    if (rawExt === 'csv') return { kind: 'sheet', ext: 'csv', mime: 'text/csv' };
    if (rawExt && TEXT_EXT_SET.has(rawExt)) {
      return { kind: 'text', ext: rawExt, mime: mimeForExt(rawExt, 'text/plain') };
    }
    const firstLine = text.slice(0, text.indexOf('\n') === -1 ? Math.min(text.length, 4096) : text.indexOf('\n'));
    if (firstLine.includes('\t')) return { kind: 'sheet', ext: 'tsv', mime: 'text/tab-separated-values' };
    if ((firstLine.match(/,/g) || []).length >= 2 && text.includes('\n')) {
      return { kind: 'sheet', ext: 'csv', mime: 'text/csv' };
    }
    return { kind: 'text', ext: rawExt || 'txt', mime: mimeForExt(rawExt, 'text/plain') };
  }

  return { kind: 'other', ext: rawExt || 'bin', mime: mimeHint || mimeForExt(rawExt) };
}

/** 仅按 URL / 后缀 / MIME 预判流式远程媒体类型（音视频直链无需整包下载） */
export function guessRemoteMediaKind(url: string, mimeHint = ''): { kind: MediaKind; ext: string; mime: string } {
  const m = (mimeHint || '').toLowerCase().split(';')[0].trim();
  const cleanUrl = url.split('?')[0].split('#')[0];
  const ext = (cleanUrl.split('.').pop() || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (m.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'svg'].includes(ext)) {
    return { kind: 'image', ext: ext || 'jpg', mime: m || mimeForExt(ext, 'image/jpeg') };
  }
  if (m.startsWith('video/') || m.includes('mpegurl') || ['mp4', 'webm', 'mov', 'mkv', 'm3u8'].includes(ext)) {
    return { kind: 'video', ext: ext || 'mp4', mime: m || mimeForExt(ext, 'video/mp4') };
  }
  if (m.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac'].includes(ext)) {
    return { kind: 'audio', ext: ext || 'mp3', mime: m || mimeForExt(ext, 'audio/mpeg') };
  }
  if (ext === 'xlsx' || ext === 'csv' || ext === 'tsv' || m.includes('spreadsheet') || m === 'text/csv') {
    return { kind: 'sheet', ext: ext || 'csv', mime: m || mimeForExt(ext, 'text/csv') };
  }
  if (ext === 'pdf' || m === 'application/pdf') return { kind: 'pdf', ext: 'pdf', mime: 'application/pdf' };
  if (ext === 'apk') return { kind: 'apk', ext: 'apk', mime: mimeForExt('apk') };
  if (['zip', 'docx', 'pptx'].includes(ext)) return { kind: 'archive', ext, mime: mimeForExt(ext) };
  if (TEXT_EXT_SET.has(ext) || m.startsWith('text/') || m === 'application/json') {
    return { kind: 'text', ext: ext || 'txt', mime: m || mimeForExt(ext, 'text/plain') };
  }
  return { kind: 'other', ext: ext || 'bin', mime: m || 'application/octet-stream' };
}

// ============================================================ CSV / TSV 与纯前端 XLSX 读写

/** RFC 4180 CSV/TSV 解析（支持引号内逗号、转义双引号与换行、UTF-8 BOM） */
export function parseDelimitedTable(rawText: string, delimiter?: ',' | '\t'): SheetTabData {
  const text = rawText.replace(/^\uFEFF/, '');
  const firstNl = text.indexOf('\n');
  const firstLine = firstNl >= 0 ? text.slice(0, firstNl) : text;
  const sep = delimiter ?? (firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',');

  const matrix: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === '') {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell);
      matrix.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      matrix.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    matrix.push(row);
  }

  const nonEmpty = matrix.filter((r) => r.some((c) => c.trim() !== ''));
  if (!nonEmpty.length) return { name: 'Sheet1', headers: [], rows: [] };
  const colCount = Math.max(...nonEmpty.map((r) => r.length));
  const pad = (r: string[]) => Array.from({ length: colCount }, (_, idx) => String(r[idx] ?? ''));
  const headers = pad(nonEmpty[0]).map((h, idx) => h.trim() || `列${idx + 1}`);
  const rows = nonEmpty.slice(1).map(pad);
  return { name: 'Sheet1', headers, rows };
}

export function sheetToCsv(sheet: SheetTabData): string {
  const esc = (v: unknown): string => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [sheet.headers.map(esc).join(','), ...sheet.rows.map((r) => r.map(esc).join(','))];
  return `\uFEFF${lines.join('\n')}`;
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    // 剔除 XML 1.0 非法控制字符
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}

export function colIndexToLetters(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function colLettersToIndex(letters: string): number {
  let out = 0;
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i);
    if (code >= 65 && code <= 90) out = out * 26 + (code - 64);
  }
  return Math.max(0, out - 1);
}

const STRICT_NUM_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

function sanitizeSheetName(raw: string, idx: number, used: Set<string>): string {
  let base = String(raw || `Sheet${idx + 1}`)
    .replace(/[\[\]\*\/\\\?:]/g, '_')
    .trim()
    .slice(0, 28) || `Sheet${idx + 1}`;
  let name = base;
  let n = 2;
  while (used.has(name)) {
    name = `${base.slice(0, 24)}_${n++}`;
  }
  used.add(name);
  return name;
}

/** 纯前端构造标准 OpenXML .xlsx 二进制文件（支持多工作表、数字与中文单元格、表头加粗样式） */
export async function buildXlsxBytes(rawSheets: SheetTabData[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const usedNames = new Set<string>();
  const sheets = (rawSheets.length ? rawSheets : [{ name: 'Sheet1', headers: ['空表'], rows: [] }]).map((s, idx) => ({
    name: sanitizeSheetName(s.name, idx, usedNames),
    headers: s.headers.map((h) => String(h ?? '')),
    rows: s.rows.map((r) => r.map((c) => String(c ?? ''))),
  }));

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n  ')}
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheets.map((s, i) => `<sheet name="${xmlEscape(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('\n    ')}
  </sheets>
</workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('\n  ')}
  <Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEFF3FF"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
  </cellXfs>
</styleSheet>`;

  const zipFiles: Array<{ name: string; data: Uint8Array }> = [
    { name: '[Content_Types].xml', data: enc.encode(contentTypes) },
    { name: '_rels/.rels', data: enc.encode(rootRels) },
    { name: 'xl/workbook.xml', data: enc.encode(workbookXml) },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(workbookRels) },
    { name: 'xl/styles.xml', data: enc.encode(stylesXml) },
  ];

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const s = sheets[sIdx];
    const allRows = s.headers.length ? [s.headers, ...s.rows] : s.rows;
    const rowXmls: string[] = [];
    for (let rIdx = 0; rIdx < allRows.length; rIdx++) {
      const rNum = rIdx + 1;
      const isHeader = s.headers.length > 0 && rIdx === 0;
      const cells = allRows[rIdx].map((val, cIdx) => {
        const ref = `${colIndexToLetters(cIdx)}${rNum}`;
        const trimmed = val.trim();
        if (!isHeader && trimmed !== '' && STRICT_NUM_RE.test(trimmed) && Math.abs(Number(trimmed)) < 1e15) {
          return `<c r="${ref}"><v>${trimmed}</v></c>`;
        }
        const styleAttr = isHeader ? ' s="1"' : '';
        return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${xmlEscape(val)}</t></is></c>`;
      });
      rowXmls.push(`<row r="${rNum}">${cells.join('')}</row>`);
    }
    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    ${rowXmls.join('\n    ')}
  </sheetData>
</worksheet>`;
    zipFiles.push({ name: `xl/worksheets/sheet${sIdx + 1}.xml`, data: enc.encode(sheetXml) });
  }

  return await buildZipBytes(zipFiles);
}

function parseSharedStringsXml(xml: string): string[] {
  const out: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const inner = m[1];
    let text = '';
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(inner)) !== null) text += xmlUnescape(tm[1]);
    out.push(text);
  }
  return out;
}

function parseWorksheetXml(xml: string, sharedStrings: string[], name: string): SheetTabData {
  const rowsRaw: string[][] = [];
  let maxCols = 0;
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(xml)) !== null) {
    const rowContent = rm[1];
    const rowVals: string[] = [];
    let autoCol = 0;
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm: RegExpExecArray | null;
    while ((cm = cellRe.exec(rowContent)) !== null) {
      const attrs = cm[1] || '';
      const body = cm[2] || '';
      const refM = /\br="([A-Z]+)\d+"/i.exec(attrs);
      const colIdx = refM ? colLettersToIndex(refM[1].toUpperCase()) : autoCol;
      autoCol = colIdx + 1;
      const typeM = /\bt="([^"]+)"/.exec(attrs);
      const cType = typeM ? typeM[1] : '';

      let val = '';
      if (cType === 'inlineStr') {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(body)) !== null) val += xmlUnescape(tm[1]);
      } else {
        const vM = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
        const rawV = vM ? xmlUnescape(vM[1]) : '';
        if (cType === 's') {
          val = sharedStrings[Number(rawV)] ?? rawV;
        } else if (cType === 'b') {
          val = rawV === '1' ? 'TRUE' : 'FALSE';
        } else {
          val = rawV;
        }
      }
      while (rowVals.length <= colIdx) rowVals.push('');
      rowVals[colIdx] = val;
      if (rowVals.length > maxCols) maxCols = rowVals.length;
    }
    if (rowVals.some((c) => c.trim() !== '')) rowsRaw.push(rowVals);
  }
  if (!rowsRaw.length) return { name, headers: [], rows: [] };
  const pad = (r: string[]) => Array.from({ length: maxCols }, (_, i) => String(r[i] ?? ''));
  const headers = pad(rowsRaw[0]).map((h, i) => h.trim() || `列${i + 1}`);
  const rows = rowsRaw.slice(1).map(pad);
  return { name, headers, rows };
}

/** 纯前端解析真实 .xlsx 文件（支持多工作表、sharedStrings 与 inlineStr，手机离线秒看表格） */
export async function parseXlsxBytes(bytes: Uint8Array, maxSheets = 12): Promise<SheetTabData[]> {
  const files = await extractZipFileMap(bytes, (name) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/i.test(name));
  const dec = new TextDecoder('utf-8', { fatal: false });
  const getText = (p: string): string => {
    for (const [k, v] of files.entries()) {
      if (k.toLowerCase() === p.toLowerCase()) return dec.decode(v);
    }
    return '';
  };

  const ssXml = getText('xl/sharedStrings.xml');
  const sharedStrings = ssXml ? parseSharedStringsXml(ssXml) : [];

  const relsXml = getText('xl/_rels/workbook.xml.rels');
  const relMap = new Map<string, string>();
  const relRe = /<Relationship\b([^>]+)\/?>/g;
  let relM: RegExpExecArray | null;
  while ((relM = relRe.exec(relsXml)) !== null) {
    const attrs = relM[1];
    const idM = /\bId="([^"]+)"/.exec(attrs);
    const tgtM = /\bTarget="([^"]+)"/.exec(attrs);
    if (idM && tgtM) relMap.set(idM[1], tgtM[1].replace(/^\/+/, ''));
  }

  const wbXml = getText('xl/workbook.xml');
  const targets: Array<{ name: string; path: string }> = [];
  const shRe = /<sheet\b([^>]+)\/?>/g;
  let shM: RegExpExecArray | null;
  while ((shM = shRe.exec(wbXml)) !== null) {
    const attrs = shM[1];
    const nameM = /\bname="([^"]+)"/.exec(attrs);
    const ridM = /\br:id="([^"]+)"/.exec(attrs);
    const name = nameM ? xmlUnescape(nameM[1]) : `Sheet${targets.length + 1}`;
    const relTarget = ridM ? relMap.get(ridM[1]) : '';
    const fullPath = relTarget
      ? relTarget.startsWith('xl/')
        ? relTarget
        : `xl/${relTarget}`
      : `xl/worksheets/sheet${targets.length + 1}.xml`;
    targets.push({ name, path: fullPath });
  }

  if (!targets.length) {
    // 兜底按 sheet*.xml 文件名排序读取
    const sheetKeys = [...files.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort();
    sheetKeys.forEach((p, idx) => targets.push({ name: `Sheet${idx + 1}`, path: p }));
  }

  const out: SheetTabData[] = [];
  for (const t of targets.slice(0, maxSheets)) {
    const xml = getText(t.path);
    if (!xml) continue;
    out.push(parseWorksheetXml(xml, sharedStrings, t.name));
  }
  return out;
}

// ============================================================ 工具宿主与 4 大媒体工具

export interface MediaToolHost {
  tempKv: TempKv;
  relay: (req: RelayRequest) => Promise<Response>;
  getGalleryItems: () => GalleryItemDoc[];
  getCurrentSessionId: () => string | null;
  readSafFile?: (relPath: string) => Promise<{ name: string; mime: string; text?: string; data?: string }>;
  readComputerFile?: (path: string) => Promise<{ name: string; text?: string; data?: string }>;
  speakLocal?: (text: string) => Promise<void>;
  openFloatingVideo?: (url: string, title?: string) => void;
  onTempFilesChanged?: () => void;
}

const PREVIEW_MAX_ROWS = 500;
const PREVIEW_MAX_TEXT = 16_000;

function trimSheetsForCard(sheets: SheetTabData[]): SheetTabData[] {
  return sheets.slice(0, 8).map((s) => ({
    name: s.name,
    headers: s.headers.slice(0, 40),
    rows: s.rows.slice(0, PREVIEW_MAX_ROWS).map((r) => r.slice(0, 40)),
  }));
}

async function buildMediaItemFromBytes(
  host: MediaToolHost,
  input: {
    bytes: Uint8Array;
    name: string;
    title?: string;
    mimeHint?: string;
    existingTempPath?: string;
    source?: 'upload' | 'draw' | 'screenshot' | 'ai';
    inlineText?: string;
    /** 调用方已持有规范化表格数据时直接传入，避免对刚生成的 .xlsx 做冗余二次解压解析 */
    preParsedSheets?: SheetTabData[];
  },
): Promise<MediaCardItem> {
  const sniff = sniffMediaBytes(input.bytes, input.name, input.mimeHint);
  const baseName = input.name.includes('.') ? input.name : `${input.name || 'file'}.${sniff.ext}`;
  const isTextStorage = sniff.kind === 'text' || (sniff.kind === 'sheet' && (sniff.ext === 'csv' || sniff.ext === 'tsv'));
  const decodedText = input.inlineText ?? (isTextStorage ? new TextDecoder('utf-8', { fatal: false }).decode(input.bytes) : undefined);

  let tempPath = input.existingTempPath;
  if (!tempPath) {
    const meta: TempFileMeta = await saveTempFile(host.tempKv, {
      name: baseName,
      mime: sniff.mime,
      ...(decodedText !== undefined ? { text: decodedText } : { data: bytesToBase64(input.bytes) }),
      source: input.source ?? 'ai',
      sessionId: host.getCurrentSessionId() ?? undefined,
    });
    tempPath = meta.path;
    host.onTempFilesChanged?.();
  }

  const item: MediaCardItem = {
    id: `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    kind: sniff.kind,
    title: (input.title || '').trim() || baseName,
    name: baseName,
    ext: sniff.ext,
    mime: sniff.mime,
    bytes: input.bytes.byteLength,
    tempPath,
  };

  if (sniff.kind === 'sheet') {
    if (input.preParsedSheets?.length) {
      item.sheets = trimSheetsForCard(input.preParsedSheets);
    } else if (sniff.ext === 'xlsx') {
      try {
        const sheets = await parseXlsxBytes(input.bytes);
        if (sheets.length) item.sheets = trimSheetsForCard(sheets);
      } catch (err) {
        /* 损坏的 xlsx 仍保留下载能力，但记录告警便于真机 Logcat 排查 */
        console.warn('[media] parseXlsxBytes failed:', baseName, err instanceof Error ? err.message : String(err));
      }
    } else if (decodedText !== undefined) {
      const sheet = parseDelimitedTable(decodedText, sniff.ext === 'tsv' ? '\t' : ',');
      sheet.name = baseName.replace(/\.(csv|tsv)$/i, '') || 'Sheet1';
      item.sheets = trimSheetsForCard([sheet]);
    }
  } else if (sniff.kind === 'text' && decodedText !== undefined) {
    item.textPreview = decodedText.slice(0, PREVIEW_MAX_TEXT);
    item.textTruncated = decodedText.length > PREVIEW_MAX_TEXT;
  } else if (sniff.kind === 'archive') {
    const z = readZipEntries(input.bytes, 160);
    if (z.entries.length) {
      item.zipEntries = z.entries;
      item.zipTotal = z.total;
    }
  }

  return item;
}

async function resolveOneMediaSource(host: MediaToolHost, rawPath: string, title?: string): Promise<MediaCardItem> {
  const p = rawPath.trim();
  if (!p) throw new Error('缺少文件路径 path');

  // 1) 画廊图片 gallery:<id>
  if (p.startsWith('gallery:')) {
    const gid = p.slice(8).trim();
    const g = host.getGalleryItems().find((x) => x.id === gid);
    if (!g) throw new Error(`画廊中未找到图片：${gid}`);
    const bytes = base64ToBytes(g.dataUrl);
    return await buildMediaItemFromBytes(host, {
      bytes,
      name: `${(g.scene || gid).slice(0, 28)}.jpg`,
      title: title || g.scene || '画廊图片',
      mimeHint: 'image/jpeg',
      source: 'draw',
    });
  }

  // 2) 网络 URL（音视频/图片直链秒出卡片；表格/文本/ZIP 经中继拉取并解析交互视图）
  if (/^https?:\/\//i.test(p)) {
    const guessed = guessRemoteMediaKind(p);
    const urlName = decodeURIComponent(p.split('?')[0].split('#')[0].split('/').pop() || '') || `media.${guessed.ext}`;
    if (guessed.kind === 'video' || guessed.kind === 'audio' || guessed.kind === 'image') {
      return {
        id: `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        kind: guessed.kind,
        title: (title || '').trim() || urlName,
        name: urlName,
        ext: guessed.ext,
        mime: guessed.mime,
        bytes: 0,
        url: p,
      };
    }
    const resp = await host.relay({ url: p, method: 'GET', headers: {}, timeoutMs: 25_000 });
    if (!resp.ok) throw new Error(`下载远程文件失败 HTTP ${resp.status}`);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.byteLength > 15 * 1024 * 1024) {
      // 超大远程文件保留直链下载卡，不爆内存
      return {
        id: `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        kind: guessed.kind,
        title: (title || '').trim() || urlName,
        name: urlName,
        ext: guessed.ext,
        mime: resp.headers.get('content-type') || guessed.mime,
        bytes: bytes.byteLength,
        url: p,
      };
    }
    return await buildMediaItemFromBytes(host, {
      bytes,
      name: urlName,
      title,
      mimeHint: resp.headers.get('content-type') || guessed.mime,
      source: 'ai',
    });
  }

  // 3) 手机 SAF 授权目录 saf:<relPath>
  if (p.startsWith('saf:')) {
    if (!host.readSafFile) throw new Error('当前环境未授权 SAF 文件夹读取');
    const rel = p.slice(4).trim();
    const got = await host.readSafFile(rel);
    const bytes = got.data ? base64ToBytes(got.data) : new TextEncoder().encode(got.text ?? '');
    return await buildMediaItemFromBytes(host, {
      bytes,
      name: got.name || rel.split('/').pop() || 'file',
      title,
      mimeHint: got.mime,
      inlineText: got.text,
      source: 'ai',
    });
  }

  // 4) 电脑伴生文件 computer:<path>
  if (p.startsWith('computer:')) {
    if (!host.readComputerFile) throw new Error('电脑伴生服务未连接，无法读取电脑文件');
    const cPath = p.slice(9).trim();
    const got = await host.readComputerFile(cPath);
    const bytes = got.data ? base64ToBytes(got.data) : new TextEncoder().encode(got.text ?? '');
    return await buildMediaItemFromBytes(host, {
      bytes,
      name: got.name || cPath.split(/[\\/]/).pop() || 'file',
      title,
      inlineText: got.text,
      source: 'ai',
    });
  }

  // 5) 默认读取手机本地 temp: 临时文件空间
  const found = await readTempFile(host.tempKv, p);
  if (!found) {
    throw new Error(`找不到文件「${p}」（可先用 temp_files(action="list") 查看本地 temp: 文件，或传 https:// 链接 / content / sheets 直接创建）`);
  }
  const bytes = found.content.data
    ? base64ToBytes(found.content.data)
    : new TextEncoder().encode(found.content.text ?? '');
  return await buildMediaItemFromBytes(host, {
    bytes,
    name: found.meta.name,
    title,
    mimeHint: found.meta.mime,
    existingTempPath: found.meta.path,
    inlineText: found.content.text,
  });
}

function normalizeSheetsInput(args: Record<string, unknown>): SheetTabData[] {
  if (Array.isArray(args.sheets) && args.sheets.length) {
    return (args.sheets as Array<Record<string, unknown>>).map((s, idx) => {
      const headers = Array.isArray(s.headers) ? s.headers.map((h) => String(h ?? '')) : [];
      const rows = Array.isArray(s.rows)
        ? (s.rows as unknown[]).map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')) : [String(r ?? '')]))
        : [];
      return {
        name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : `Sheet${idx + 1}`,
        headers: headers.length ? headers : rows[0]?.map((_, i) => `列${i + 1}`) ?? [],
        rows,
      };
    });
  }
  const headers = Array.isArray(args.headers) ? args.headers.map((h) => String(h ?? '')) : [];
  const rows = Array.isArray(args.rows)
    ? (args.rows as unknown[]).map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')) : [String(r ?? '')]))
    : [];
  if (!headers.length && !rows.length) return [];
  const name = typeof args.sheetName === 'string' && args.sheetName.trim() ? args.sheetName.trim() : 'Sheet1';
  return [{ name, headers: headers.length ? headers : rows[0].map((_, i) => `列${i + 1}`), rows }];
}

function fmtSizeShort(n: number): string {
  if (!n || n <= 0) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

/** 构造 4 个全能富媒体工具：push_media / make_sheet / send_voice / push_video */
export function buildMediaTools(host: MediaToolHost): ToolDef[] {
  const pushMedia: ToolDef = {
    name: 'push_media',
    capability: 'media',
    label: '发送媒体/文件卡片',
    timeoutMs: 60_000,
    description:
      '把图片、视频、语音/音频、Excel(xlsx/csv/tsv)、PDF、文本代码、压缩包(zip/docx/pptx)、APK 等文件以富交互卡片发送到对话中（支持缩放、播放、表格多Sheet搜索排序统计、目录树、全屏与保存）。' +
      '支持多种来源：temp:... 手机临时文件、gallery:<id> 画廊图、https:// 媒体直链、saf:<路径>、computer:<路径>；' +
      '也可直接传 content + filename 生成文本/代码/CSV 文件并推送，或用 paths 数组一次批量发多个文件。',
    risk: 'safe-write',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '单文件路径或链接（temp:... / gallery:<id> / https://... / saf:... / computer:...）' },
        paths: { type: 'array', items: { type: 'string' }, description: '批量推送多文件路径数组（与 path 二选一，最多 12 个）' },
        content: { type: 'string', description: '可选：直接传入文本/CSV/Markdown/代码内容，自动落盘 temp: 并推送文件卡片' },
        filename: { type: 'string', description: '配合 content 使用的文件名（如 report.md / data.csv / script.py）' },
        title: { type: 'string', description: '卡片显示标题（可选）' },
      },
    },
    summary: (a) => {
      if (Array.isArray(a.paths) && a.paths.length) return `发送 ${a.paths.length} 个文件`;
      const name = String(a.title || a.filename || a.path || '').split('/').pop() || '媒体文件';
      return `发送 · ${name.slice(0, 26)}`;
    },
    run: async (args): Promise<ToolOutput> => {
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      const items: MediaCardItem[] = [];
      const errors: string[] = [];

      if (typeof args.content === 'string' && args.content.length > 0) {
        const filename = (typeof args.filename === 'string' && args.filename.trim()) || 'file.txt';
        const bytes = new TextEncoder().encode(args.content);
        const item = await buildMediaItemFromBytes(host, {
          bytes,
          name: filename,
          title: title || filename,
          inlineText: args.content,
          source: 'ai',
        });
        items.push(item);
      } else {
        const targets: string[] = [];
        if (Array.isArray(args.paths) && args.paths.length) {
          for (const x of args.paths.slice(0, 12)) targets.push(String(x ?? ''));
        } else if (typeof args.path === 'string' && args.path.trim()) {
          targets.push(args.path.trim());
        }
        if (!targets.length) throw new Error('缺少 path、paths 或 content 参数');
        for (const t of targets) {
          try {
            items.push(await resolveOneMediaSource(host, t, targets.length === 1 ? title : undefined));
          } catch (e) {
            errors.push(`${t}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }

      if (!items.length) throw new Error(`发送失败：${errors.join('；')}`);
      const cardTitle = items.length === 1 ? items[0].title : title || `媒体文件（${items.length} 项）`;
      const summary = items
        .map((it) => `${it.title}（${it.kind}${it.bytes ? `，${fmtSizeShort(it.bytes)}` : ''}${it.tempPath ? `，${it.tempPath}` : ''}）`)
        .join('、');
      const errNote = errors.length ? `\n跳过 ${errors.length} 个失败项：${errors.join('；')}` : '';
      return {
        text: `[媒体卡片已发送] ${summary}。用户已在对话中看到对应交互卡片，可直接预览、全屏或保存。${errNote}`,
        card: {
          kind: 'media',
          title: cardTitle,
          data: { mediaItems: items },
        },
      };
    },
  };

  const makeSheet: ToolDef = {
    name: 'make_sheet',
    capability: 'media',
    label: '生成 Excel 表格',
    timeoutMs: 60_000,
    description:
      '直接在手机本地生成真正的 Excel (.xlsx) 或 CSV (.csv) 表格文件并推送交互式表格卡片到对话中。' +
      '用户可在对话里切换多工作表、全列搜索、点击表头排序、查看数值汇总统计、全屏查看，并一键保存 .xlsx 或导出 CSV。' +
      '单表可传 headers + rows；多表传 sheets:[{name, headers, rows}]。',
    risk: 'safe-write',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '表格标题（如「12月开支明细」「旅游行程预算表」）' },
        filename: { type: 'string', description: '文件名（可选，默认按标题生成 .xlsx 或 .csv）' },
        format: { type: 'string', enum: ['xlsx', 'csv'], description: '输出格式，默认 xlsx（推荐，支持多工作表与样式）' },
        sheetName: { type: 'string', description: '单表模式的工作表名称（默认 Sheet1）' },
        headers: { type: 'array', items: { type: 'string' }, description: '表头列名数组（单表模式）' },
        rows: {
          type: 'array',
          description: '数据行二维数组（单表模式）',
          items: { type: 'array', items: { type: 'string' } },
        },
        sheets: {
          type: 'array',
          description: '多工作表数组（优先于 headers/rows）',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              headers: { type: 'array', items: { type: 'string' } },
              rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
            },
          },
        },
      },
      required: ['title'],
    },
    summary: (a) => `生成表格 · ${String(a.title || a.filename || 'Excel').slice(0, 22)}`,
    run: async (args): Promise<ToolOutput> => {
      const title = String(args.title || '').trim() || '数据表格';
      const sheets = normalizeSheetsInput(args);
      if (!sheets.length) throw new Error('请至少提供 headers/rows 或 sheets 表格数据');
      const format = args.format === 'csv' ? 'csv' : 'xlsx';
      const rawName = (typeof args.filename === 'string' && args.filename.trim()) || title;
      const cleanBase = rawName.replace(/\.(xlsx|csv)$/i, '').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40) || 'table';
      const filename = `${cleanBase}.${format}`;

      let bytes: Uint8Array;
      let inlineText: string | undefined;
      if (format === 'csv') {
        inlineText = sheetToCsv(sheets[0]);
        bytes = new TextEncoder().encode(inlineText);
      } else {
        bytes = await buildXlsxBytes(sheets);
      }

      const item = await buildMediaItemFromBytes(host, {
        bytes,
        name: filename,
        title,
        mimeHint: mimeForExt(format),
        inlineText,
        source: 'ai',
        preParsedSheets: sheets,
      });

      const totalRows = sheets.reduce((s, sh) => s + sh.rows.length, 0);
      return {
        text: `[Excel 表格已生成] ${title}（${format.toUpperCase()} · ${sheets.length} 个工作表 · 共 ${totalRows} 行 · ${fmtSizeShort(bytes.byteLength)} · 路径：${item.tempPath}）。对话中已展示可搜索/排序/导出卡片。`,
        card: {
          kind: 'media',
          title,
          data: { mediaItems: [item] },
        },
      };
    },
  };

  const sendVoice: ToolDef = {
    name: 'send_voice',
    capability: 'media',
    label: '发送语音卡片',
    description:
      '发送一条可播放的语音/音频磁带卡片到对话中。' +
      '可传 text 生成交互式语音播报卡（带波形动画、倍速、重播与文字展开，零配置即开即用，支持可选 autoPlay 立即朗读）；' +
      '也可传 path（temp:... 音频或 https:// mp3/wav/m4a/ogg 直链）推送真实音频文件卡片。',
    risk: 'safe-write',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要发送的语音文本内容（传 text 时生成可播放语音卡）' },
        path: { type: 'string', description: '已有音频路径或直链（temp:... / https://...），与 text 二选一' },
        title: { type: 'string', description: '语音卡片标题（可选）' },
        voice: { type: 'string', description: '音色/风格备注（可选，如「温柔轻快」）' },
        autoPlay: { type: 'boolean', description: '仅本地语音卡：是否在发送后立即自动朗读一次（默认 false）' },
      },
    },
    summary: (a) => {
      if (a.path) return `语音 · ${String(a.path).split('/').pop()?.slice(0, 20) || '音频'}`;
      return `语音 · ${String(a.title || a.text || '').slice(0, 20)}`;
    },
    run: async (args): Promise<ToolOutput> => {
      const path = typeof args.path === 'string' ? args.path.trim() : '';
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      const voice = typeof args.voice === 'string' ? args.voice.trim() : '';

      if (path) {
        const item = await resolveOneMediaSource(host, path, title || '语音音频');
        item.kind = 'audio';
        if (text) item.ttsText = text;
        if (voice) item.voice = voice;
        return {
          text: `[音频卡片已发送] ${item.title}${item.bytes ? `（${fmtSizeShort(item.bytes)}）` : ''}，用户可直接点击播放或调速。`,
          card: { kind: 'media', title: item.title, data: { mediaItems: [item] } },
        };
      }

      if (!text) throw new Error('请提供 text（语音文本）或 path（音频文件/链接）');
      const cardTitle = title || (text.length > 22 ? `${text.slice(0, 22)}…` : text);
      if (args.autoPlay === true && host.speakLocal) {
        void host.speakLocal(text).catch(() => {});
      }
      const item: MediaCardItem = {
        id: `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        kind: 'audio',
        title: cardTitle,
        name: `${cardTitle.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 24)}.txt`,
        ext: 'tts',
        mime: 'audio/tts',
        bytes: new TextEncoder().encode(text).byteLength,
        ttsText: text,
        ...(voice ? { voice } : {}),
      };
      return {
        text: `[语音卡片已发送] 「${cardTitle}」（共 ${text.length} 字），对话中已出现磁带语音卡片，用户随时可点播/调速/展开字幕。`,
        card: { kind: 'media', title: cardTitle, data: { mediaItems: [item] } },
      };
    },
  };

  const pushVideo: ToolDef = {
    name: 'push_video',
    capability: 'media',
    label: '发送视频卡片',
    description:
      '发送视频播放卡片到对话中（支持 temp:... 本地视频、录屏文件、或 mp4/webm/mov/m3u8 网页直链）。' +
      '用户可在对话内直接倍速播放、全屏观看、保存视频，或一键转到悬浮小窗边聊边看；设 openFloating=true 可同步拉起悬浮播放窗。',
    risk: 'safe-write',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '视频路径或直链（temp:... / https://...）' },
        title: { type: 'string', description: '视频标题（可选）' },
        poster: { type: 'string', description: '封面图链接（可选）' },
        openFloating: { type: 'boolean', description: '是否同时在悬浮轻浏览器窗口打开播放（默认 false）' },
      },
      required: ['path'],
    },
    summary: (a) => `视频 · ${String(a.title || a.path || '').split('/').pop()?.slice(0, 22) || '视频'}`,
    run: async (args): Promise<ToolOutput> => {
      const path = typeof args.path === 'string' ? args.path.trim() : '';
      if (!path) throw new Error('缺少视频路径或链接 path');
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      const poster = typeof args.poster === 'string' ? args.poster.trim() : '';
      const item = await resolveOneMediaSource(host, path, title || '视频');
      item.kind = 'video';
      if (poster) item.poster = poster;
      if (args.openFloating === true && item.url && host.openFloatingVideo) {
        host.openFloatingVideo(item.url, item.title);
      }
      return {
        text: `[视频卡片已发送] ${item.title}${item.bytes ? `（${fmtSizeShort(item.bytes)}）` : ''}，用户可在对话中直接播放、全屏或切悬浮小窗观看。`,
        card: { kind: 'media', title: item.title, data: { mediaItems: [item] } },
      };
    },
  };

  return [pushMedia, makeSheet, sendVoice, pushVideo];
}
