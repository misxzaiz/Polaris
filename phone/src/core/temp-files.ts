/**
 * 本地临时文件空间 & 附件收件箱引擎：
 * - 所有用户上传的图片/文件附件、AI 生图、浏览器截屏以及 AI 生成的临时文件，
 *   统一落盘为可读且防穿越的虚拟路径 `temp:YYYY-MM-DD/<name>_<id>.<ext>`；
 * - 复用现有 IndexedDB plugin_kv（命名空间 'temp-files'），索引与内容分离，列表秒开不吃内存；
 * - 提供 `temp_files` AI 工具（list / read / write / info / delete / clear），让 AI 像操作本机临时目录一样读写、整理与复用附件。
 */
import type { ToolDef, ToolOutput } from './loop.ts';
import { newId } from './sessions.ts';

export const TEMP_FILES_NS = 'temp-files';
const INDEX_KEY = '__index__';
const FILE_PREFIX = 'file:';
const MAX_TEMP_FILES = 160;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
/** 临时文件空间总字节软上限：防止附件与画廊缓存无限堆积把 IndexedDB 配额顶爆 */
export const MAX_TEMP_TOTAL_BYTES = 48 * 1024 * 1024;

export type TempFileSource = 'upload' | 'draw' | 'screenshot' | 'ai';

export interface TempFileMeta {
  /** 规范路径，形如 temp:2026-12-17/photo_a1b2.jpg */
  path: string;
  /** 去掉 temp: 前缀后的相对路径 */
  rel: string;
  name: string;
  mime: string;
  size: number;
  kind: 'image' | 'text' | 'other';
  source: TempFileSource;
  sessionId?: string;
  at: number;
}

export interface TempFileContent {
  mime: string;
  /** 文本文件存 UTF-8 原文 */
  text?: string;
  /** 图片或二进制文件存纯 base64（不带 data: 前缀） */
  data?: string;
}

export interface TempKv {
  /** 可选稳定锁标识：当调用方每次构造新包装对象时用于串行化 __index__ 写锁 */
  lockKey?: string;
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  del?(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  apk: 'application/vnd.android.package-archive',
  log: 'text/plain',
  js: 'text/javascript',
  ts: 'text/typescript',
  py: 'text/x-python',
  html: 'text/html',
  css: 'text/css',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  pdf: 'application/pdf',
};

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/zip': 'zip',
  'application/vnd.android.package-archive': 'apk',
  'text/html': 'html',
  'application/pdf': 'pdf',
};

export function classifyTempKind(mime: string, name: string): 'image' | 'text' | 'other' {
  const m = (mime || '').toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('text/') || /json|xml|javascript|typescript|yaml|x-sh/.test(m)) return 'text';
  const ext = (name.split('.').pop() || '').toLowerCase();
  const guessed = EXT_MIME[ext] || '';
  if (guessed.startsWith('image/')) return 'image';
  if (guessed.startsWith('text/') || /json|xml|yaml/.test(guessed)) return 'text';
  return 'other';
}

export function normalizeTempPath(raw: string): string {
  const s = String(raw ?? '').trim().replace(/\\/g, '/');
  const body = s.startsWith('temp:') ? s.slice(5) : s;
  const clean = body.replace(/^\/+/, '');
  if (!clean || clean.includes('..') || /[\0\r\n]/.test(clean)) {
    throw new Error(`非法临时文件路径：${raw}`);
  }
  return `temp:${clean}`;
}

export function relOfTempPath(raw: string): string {
  return normalizeTempPath(raw).slice(5);
}

function dateDir(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function cleanFileName(rawName: string, mime: string): string {
  const base = String(rawName || '').replace(/\\/g, '/').split('/').pop() || '';
  const sanitized = base.replace(/[^A-Za-z0-9_\u4e00-\u9fa5.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  const dot = sanitized.lastIndexOf('.');
  const defaultExt = MIME_EXT[(mime || '').toLowerCase()] || 'bin';
  if (dot > 0 && dot < sanitized.length - 1) {
    const stem = sanitized.slice(0, dot).slice(0, 44);
    const ext = sanitized.slice(dot + 1).toLowerCase().slice(0, 10);
    return `${stem}_${newId().slice(0, 4)}.${ext}`;
  }
  const stem = (sanitized || 'file').slice(0, 44);
  return `${stem}_${newId().slice(0, 4)}.${defaultExt}`;
}

export function estimateByteSize(content: { text?: string; data?: string }): number {
  if (typeof content.text === 'string') return new TextEncoder().encode(content.text).length;
  if (typeof content.data === 'string') return Math.floor((content.data.length * 3) / 4);
  return 0;
}

export async function listTempFiles(
  kv: TempKv,
  filter?: { q?: string; kind?: 'image' | 'text' | 'other' | ''; limit?: number },
): Promise<TempFileMeta[]> {
  const raw = await kv.get(INDEX_KEY);
  let list: TempFileMeta[] = Array.isArray(raw) ? (raw as TempFileMeta[]) : [];
  const q = (filter?.q || '').trim().toLowerCase();
  const kind = filter?.kind || '';
  if (q) list = list.filter((f) => f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q));
  if (kind) list = list.filter((f) => f.kind === kind);
  list = list.slice().sort((a, b) => (b.at || 0) - (a.at || 0));
  return filter?.limit ? list.slice(0, Math.max(1, filter.limit)) : list;
}

/**
 * 按底层 KV 句柄串行化 __index__ 的读-改-写操作，防止同轮并发保存/删除互相覆盖索引。
 * 若调用方每次返回不同包装对象，可在对象上提供稳定 `lockKey`（或在单测中复用同一 kv）。
 */
const tempIndexLocks = new WeakMap<TempKv, Promise<unknown>>();
const tempIndexKeyLocks = new Map<string, Promise<unknown>>();

function runWithTempIndexLock<T>(kv: TempKv & { lockKey?: string }, fn: () => Promise<T>): Promise<T> {
  if (kv.lockKey) {
    const key = kv.lockKey;
    const prev = tempIndexKeyLocks.get(key) ?? Promise.resolve();
    const job = prev.catch(() => undefined).then(fn);
    const tail = job.then(
      () => { if (tempIndexKeyLocks.get(key) === tail) tempIndexKeyLocks.delete(key); },
      () => { if (tempIndexKeyLocks.get(key) === tail) tempIndexKeyLocks.delete(key); },
    );
    tempIndexKeyLocks.set(key, tail);
    return job;
  }
  const prev = tempIndexLocks.get(kv) ?? Promise.resolve();
  const job = prev.catch(() => undefined).then(fn);
  tempIndexLocks.set(kv, job.catch(() => undefined));
  return job;
}

export async function saveTempFile(
  kv: TempKv,
  input: {
    /** 可选固定路径（AI write 指定文件名时可覆写）；不传则自动生成 temp:YYYY-MM-DD/name_id.ext */
    path?: string;
    name: string;
    mime?: string;
    text?: string;
    data?: string;
    source?: TempFileSource;
    sessionId?: string;
  },
  now = Date.now(),
): Promise<TempFileMeta> {
  const mime = (input.mime || '').trim() || (typeof input.text === 'string' ? 'text/plain' : 'application/octet-stream');
  const size = estimateByteSize(input);
  if (size > MAX_FILE_BYTES) throw new Error(`临时文件超过上限（${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB）`);

  let rel: string;
  let name: string;
  if (input.path?.trim()) {
    rel = relOfTempPath(input.path);
    name = rel.split('/').pop() || input.name || 'file';
  } else {
    name = cleanFileName(input.name, mime);
    rel = `${dateDir(now)}/${name}`;
  }
  const fullPath = `temp:${rel}`;
  const kind = classifyTempKind(mime, name);

  const meta: TempFileMeta = {
    path: fullPath,
    rel,
    name,
    mime,
    size,
    kind,
    source: input.source ?? 'upload',
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    at: now,
  };
  const payload: TempFileContent = {
    mime,
    ...(typeof input.text === 'string' ? { text: input.text } : {}),
    ...(typeof input.data === 'string' ? { data: input.data } : {}),
  };

  await kv.set(`${FILE_PREFIX}${rel}`, payload);
  await runWithTempIndexLock(kv, async () => {
    const existing = await listTempFiles(kv);
    const merged = [meta, ...existing.filter((x) => x.rel !== rel)];
    const trimmed: TempFileMeta[] = [];
    const dropped: TempFileMeta[] = [];
    let accBytes = 0;
    for (let i = 0; i < merged.length; i++) {
      const item = merged[i];
      const itemSize = Math.max(0, Number(item.size) || 0);
      // 始终保留刚写入的最新 1 条；其余同时受条数上限与总字节软上限约束
      if (i === 0 || (trimmed.length < MAX_TEMP_FILES && accBytes + itemSize <= MAX_TEMP_TOTAL_BYTES)) {
        trimmed.push(item);
        accBytes += itemSize;
      } else {
        dropped.push(item);
      }
    }
    await kv.set(INDEX_KEY, trimmed);
    for (const d of dropped) {
      if (kv.del) await kv.del(`${FILE_PREFIX}${d.rel}`).catch(() => {});
    }
  });
  return meta;
}

export async function readTempFile(
  kv: TempKv,
  rawPath: string,
): Promise<{ meta: TempFileMeta; content: TempFileContent } | null> {
  const rel = relOfTempPath(rawPath);
  const list = await listTempFiles(kv);
  const meta = list.find((f) => f.rel === rel || f.path === `temp:${rel}` || f.name === rel);
  const targetRel = meta?.rel ?? rel;
  const raw = await kv.get(`${FILE_PREFIX}${targetRel}`);
  if (!raw || typeof raw !== 'object') return null;
  const content = raw as TempFileContent;
  return {
    meta: meta ?? {
      path: `temp:${targetRel}`,
      rel: targetRel,
      name: targetRel.split('/').pop() || targetRel,
      mime: content.mime || 'application/octet-stream',
      size: estimateByteSize(content),
      kind: classifyTempKind(content.mime || '', targetRel),
      source: 'ai',
      at: Date.now(),
    },
    content,
  };
}

export async function deleteTempFile(kv: TempKv, rawPath: string): Promise<boolean> {
  const rel = relOfTempPath(rawPath);
  return await runWithTempIndexLock(kv, async () => {
    const list = await listTempFiles(kv);
    const hit = list.find((f) => f.rel === rel || f.name === rel);
    if (!hit) return false;
    const next = list.filter((f) => f.rel !== hit.rel);
    await kv.set(INDEX_KEY, next);
    if (kv.del) await kv.del(`${FILE_PREFIX}${hit.rel}`);
    else await kv.set(`${FILE_PREFIX}${hit.rel}`, null);
    return true;
  });
}

export async function clearTempFiles(kv: TempKv, olderThanDays = 0): Promise<number> {
  return await runWithTempIndexLock(kv, async () => {
    const list = await listTempFiles(kv);
    const cutoff = olderThanDays > 0 ? Date.now() - olderThanDays * 24 * 3600 * 1000 : Infinity;
    const keep: TempFileMeta[] = [];
    let removed = 0;
    for (const f of list) {
      if (f.at <= cutoff) {
        removed += 1;
        if (kv.del) await kv.del(`${FILE_PREFIX}${f.rel}`).catch(() => {});
        else await kv.set(`${FILE_PREFIX}${f.rel}`, null);
      } else {
        keep.push(f);
      }
    }
    await kv.set(INDEX_KEY, keep);
    return removed;
  });
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export interface TempFilesToolHost {
  kv: TempKv;
  getCurrentSessionId: () => string | null;
  onChanged?: () => void;
}

const str = (v: unknown, max = 300): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** 构造 AI 临时文件工作区工具 temp_files */
export function buildTempFilesTool(host: TempFilesToolHost): ToolDef {
  return {
    name: 'temp_files',
    capability: 'temp_files',
    label: '读写临时文件/附件',
    description:
      '操作手机本机临时文件空间（temp:... 路径，包含用户上传的图片/文档附件、AI 生图、浏览器截屏与 AI 自己生成的报告/脚本）：list(列出文件)、read(按字符区间读取文本文件)、write(新建或覆写临时文本文件供后续复用或导出)、info(查看元信息)、delete(删除单个)、clear(清理过期文件)。图片识别请将路径传给 look 工具。',
    mutating: true,
    risk: 'safe-write',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'write', 'info', 'delete', 'clear'] },
        path: { type: 'string', description: '临时文件路径（如 temp:2026-12-17/note.md 或直接写文件名如 report.md）' },
        text: { type: 'string', description: 'write 时要写入的文本内容' },
        mime: { type: 'string', description: 'write 时可选 MIME 类型' },
        offset: { type: 'number', description: 'read 起始字符偏移（默认 0）' },
        limit: { type: 'number', description: 'read 读取最大字符数（默认 6000，上限 20000）' },
        query: { type: 'string', description: 'list 搜索关键词' },
        kind: { type: 'string', enum: ['image', 'text', 'other'], description: 'list 类型筛选' },
        olderThanDays: { type: 'number', description: 'clear 时清理多少天前的文件（0=全部清空）' },
      },
      required: ['action'],
    },
    summary: (a) => `临时文件 · ${str(a.action, 12)} ${str(a.path || a.query, 28)}`.trim(),
    run: async (args): Promise<ToolOutput> => {
      const act = str(args.action, 16);
      if (act === 'list') {
        const items = await listTempFiles(host.kv, {
          q: str(args.query, 80),
          kind: (str(args.kind, 12) as 'image' | 'text' | 'other' | ''),
          limit: 40,
        });
        if (!items.length) return { text: '临时文件空间目前为空。' };
        return {
          text: items
            .map((f) => `- ${f.path}（${f.kind} · ${f.mime} · ${formatBytes(f.size)} · 来源:${f.source}）`)
            .join('\n'),
        };
      }
      if (act === 'info') {
        const p = str(args.path, 200);
        if (!p) throw new Error('缺少 path 参数');
        const found = await readTempFile(host.kv, p);
        if (!found) throw new Error(`找不到临时文件：${p}`);
        const { meta } = found;
        return {
          text: `路径：${meta.path}\n类型：${meta.kind} (${meta.mime})\n大小：${formatBytes(meta.size)}\n来源：${meta.source}\n时间：${new Date(meta.at).toLocaleString('zh-CN')}`,
        };
      }
      if (act === 'read') {
        const p = str(args.path, 200);
        if (!p) throw new Error('缺少 path 参数');
        const found = await readTempFile(host.kv, p);
        if (!found) throw new Error(`找不到临时文件：${p}`);
        if (found.meta.kind === 'image') {
          return {
            text: `「${found.meta.path}」是图片文件（${found.meta.mime}，${formatBytes(found.meta.size)}）。如需识别图片内容，请调用 look({ path: "${found.meta.path}" })。`,
          };
        }
        if (typeof found.content.text !== 'string') {
          return {
            text: `「${found.meta.path}」是二进制文件（${found.meta.mime}，${formatBytes(found.meta.size)}），暂无法作为纯文本直接阅读。`,
          };
        }
        const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
        const limit = Math.max(200, Math.min(20_000, Math.floor(Number(args.limit) || 6000)));
        const slice = found.content.text.slice(offset, offset + limit);
        const total = found.content.text.length;
        const tail = offset + slice.length < total ? `\n…（已读 ${offset}~${offset + slice.length} / 共 ${total} 字符，可传 offset=${offset + slice.length} 续读）` : '';
        return { text: `【${found.meta.path}】\n${slice}${tail}` };
      }
      if (act === 'write') {
        const rawPath = str(args.path, 200);
        if (!rawPath) throw new Error('缺少 path 参数（如 temp:report.md 或 report.md）');
        const text = typeof args.text === 'string' ? args.text : '';
        const hasSlash = rawPath.replace(/^temp:/, '').includes('/');
        const finalPath = hasSlash ? normalizeTempPath(rawPath) : `temp:${dateDir()}/${rawPath.replace(/^temp:/, '')}`;
        const saved = await saveTempFile(host.kv, {
          path: finalPath,
          name: finalPath.split('/').pop() || 'file.txt',
          mime: str(args.mime, 60) || undefined,
          text,
          source: 'ai',
          sessionId: host.getCurrentSessionId() ?? undefined,
        });
        host.onChanged?.();
        return { text: `已写入临时文件：${saved.path}（${formatBytes(saved.size)}）` };
      }
      if (act === 'delete') {
        const p = str(args.path, 200);
        if (!p) throw new Error('缺少 path 参数');
        const ok = await deleteTempFile(host.kv, p);
        if (ok) host.onChanged?.();
        return { text: ok ? `已删除临时文件：${p}` : `未找到临时文件：${p}` };
      }
      if (act === 'clear') {
        const days = Math.max(0, Number(args.olderThanDays) || 0);
        const n = await clearTempFiles(host.kv, days);
        if (n > 0) host.onChanged?.();
        return { text: `已清理 ${n} 个临时文件。` };
      }
      throw new Error(`不支持的操作：${act}`);
    },
  };
}
