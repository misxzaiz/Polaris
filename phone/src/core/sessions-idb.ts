/**
 * 会话、HTML 应用架、本地画廊图库/形象图库、插件静态文件、插件私有 KV 与结构化长期记忆的 IndexedDB 实现（v4 无损升级）。
 *
 * 可靠性保障：
 * - readwrite 事务严格等待 transaction.oncomplete 才 resolve，避免 commit 阶段 QuotaExceededError / IO abort 被静默吞掉；
 * - 完整保留原始 DOMException.name（QuotaExceededError / InvalidStateError / UnknownError 等），便于上游精确处理与诊断；
 * - 监听 db.onversionchange / db.onclose，遇到底层回收连接自动单飞重连并重试一次当前操作；
 * - open() 对 onblocked 等待旧连接释放并对瞬态错误做指数退避重试。
 */
import type { AiCallTraceDoc, ArtifactDoc, GalleryItemDoc, GalleryPersonaDoc, SessionDoc, SessionMeta } from './types.ts';
import type { MemoryItem, MemoryScopeMeta } from './memory/types.ts';
import { toMeta, type SessionRepo } from './sessions.ts';

const STORE = 'sessions';
const KV = 'kv';
const ARTIFACTS = 'artifacts';
const PLUGIN_FILES = 'plugin_files';
const PLUGIN_KV = 'plugin_kv';
const GALLERY_ITEMS = 'gallery_items';
const GALLERY_PERSONAS = 'gallery_personas';
const MEMORIES = 'memories';
const MEMORY_META = 'memory_meta';
const AI_TRACES = 'ai_traces';

export const IDB_VERSION = 5;

export interface IdbOpenOptions {
  /** 测试或自定义环境注入的 IDBFactory，默认使用全局 indexedDB */
  idb?: IDBFactory;
  /** onblocked 等待旧连接释放超时（ms），默认 3000 */
  blockedTimeoutMs?: number;
  /** 瞬态错误重试退避序列（ms），默认 [200, 600, 1200] */
  retryDelaysMs?: number[];
}

export class IdbStorageError extends Error {
  readonly code: string;
  readonly stage: 'open' | 'tx';
  readonly causeError?: unknown;

  constructor(code: string, message: string, stage: 'open' | 'tx', causeError?: unknown) {
    super(message);
    this.name = code;
    this.code = code;
    this.stage = stage;
    this.causeError = causeError;
  }
}

function normalizeIdbError(err: unknown, fallbackMessage: string, stage: 'open' | 'tx'): Error {
  if (err instanceof Error) {
    if (!err.message) {
      return new IdbStorageError(err.name || 'UnknownError', fallbackMessage, stage, err);
    }
    return err;
  }
  if (err && typeof err === 'object') {
    const o = err as { name?: unknown; message?: unknown };
    const name = typeof o.name === 'string' && o.name ? o.name : 'UnknownError';
    const msg = typeof o.message === 'string' && o.message ? o.message : fallbackMessage;
    return new IdbStorageError(name, msg, stage, err);
  }
  return new IdbStorageError('UnknownError', err ? String(err) : fallbackMessage, stage, err);
}

function isNonRetryableOpenError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : (err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '');
  return name === 'VersionError' || name === 'SecurityError' || name === 'NotSupportedError';
}

function isConnectionClosedError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : (err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '');
  if (name === 'InvalidStateError' || name === 'TransactionInactiveError') return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /database connection is closing|connection.*closed/i.test(msg);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function openDatabaseOnce(name: string, idb: IDBFactory, blockedTimeoutMs: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let blockedTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean, val: unknown): void => {
      if (settled) return;
      settled = true;
      if (blockedTimer !== undefined) {
        clearTimeout(blockedTimer);
        blockedTimer = undefined;
      }
      if (ok) resolve(val as IDBDatabase);
      else reject(val);
    };

    let req: IDBOpenDBRequest;
    try {
      req = idb.open(name, IDB_VERSION);
    } catch (e) {
      finish(false, normalizeIdbError(e, '数据库打开失败', 'open'));
      return;
    }

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(KV)) db.createObjectStore(KV);
      if (!db.objectStoreNames.contains(ARTIFACTS)) db.createObjectStore(ARTIFACTS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(PLUGIN_FILES)) db.createObjectStore(PLUGIN_FILES, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(PLUGIN_KV)) db.createObjectStore(PLUGIN_KV, { keyPath: 'k' });
      if (!db.objectStoreNames.contains(GALLERY_ITEMS)) db.createObjectStore(GALLERY_ITEMS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(GALLERY_PERSONAS)) db.createObjectStore(GALLERY_PERSONAS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(MEMORIES)) {
        const ms = db.createObjectStore(MEMORIES, { keyPath: 'id' });
        ms.createIndex('by_scope', 'scope', { unique: false });
        ms.createIndex('by_status', 'status', { unique: false });
        ms.createIndex('by_updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(MEMORY_META)) {
        db.createObjectStore(MEMORY_META, { keyPath: 'scope' });
      }
      if (!db.objectStoreNames.contains(AI_TRACES)) {
        const ts = db.createObjectStore(AI_TRACES, { keyPath: 'id' });
        ts.createIndex('by_message', 'messageId', { unique: false });
        ts.createIndex('by_session', 'sessionId', { unique: false });
      }
    };

    req.onsuccess = () => finish(true, req.result);
    req.onerror = () => finish(false, normalizeIdbError(req.error, '数据库打开失败', 'open'));
    req.onblocked = () => {
      // 给另一个旧连接一点时间响应 onversionchange 并关闭，超时才判阻塞失败
      if (blockedTimer !== undefined) return;
      blockedTimer = setTimeout(() => {
        finish(
          false,
          new IdbStorageError('BlockedError', '数据库被另一个页面或旧连接占用，请关闭其它 Polaris 页面后重试', 'open'),
        );
      }, Math.max(50, blockedTimeoutMs));
    };
  });
}

export class IdbRepo implements SessionRepo {
  private db: IDBDatabase;
  private readonly name: string;
  private readonly openOpts: IdbOpenOptions;
  private closed = false;
  private reconnecting: Promise<void> | null = null;
  /** 会话轻元数据内存缓存：避免每次对话结束 list() 全表 getAll() 反序列化所有消息与 base64 图片 */
  private metaCache: Map<string, SessionMeta> | null = null;

  private constructor(db: IDBDatabase, name: string, openOpts: IdbOpenOptions) {
    this.db = db;
    this.name = name;
    this.openOpts = openOpts;
    this.attachLifecycle(db);
  }

  private attachLifecycle(db: IDBDatabase): void {
    db.onversionchange = () => {
      this.closed = true;
      this.metaCache = null;
      try {
        db.close();
      } catch {
        /* ignore */
      }
    };
    db.onclose = () => {
      this.closed = true;
      this.metaCache = null;
    };
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
    this.metaCache = null;
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }

  static async open(name = 'polaris-phone', opts: IdbOpenOptions = {}): Promise<IdbRepo> {
    const idb = opts.idb ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
    if (!idb) {
      throw new IdbStorageError('NotSupportedError', '当前环境不支持 IndexedDB 本地存储', 'open');
    }
    const blockedTimeoutMs = opts.blockedTimeoutMs ?? 3000;
    const retryDelays = opts.retryDelaysMs ?? [200, 600, 1200];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        const db = await openDatabaseOnce(name, idb, blockedTimeoutMs);
        return new IdbRepo(db, name, { ...opts, idb });
      } catch (e) {
        lastErr = e;
        if (isNonRetryableOpenError(e) || attempt >= retryDelays.length) break;
        await sleep(retryDelays[attempt]);
      }
    }
    throw normalizeIdbError(lastErr, '数据库打开失败', 'open');
  }

  /** 单飞重连：当 WebView 底层因异常或存储压力回收连接时自动恢复 */
  private async reconnect(): Promise<void> {
    if (!this.closed) return;
    if (this.reconnecting) return this.reconnecting;
    const idb = this.openOpts.idb ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
    if (!idb) throw new IdbStorageError('NotSupportedError', '当前环境不支持 IndexedDB', 'open');
    const blockedTimeoutMs = this.openOpts.blockedTimeoutMs ?? 3000;
    this.reconnecting = (async () => {
      try {
        const fresh = await openDatabaseOnce(this.name, idb, blockedTimeoutMs);
        this.db = fresh;
        this.closed = false;
        this.attachLifecycle(fresh);
      } finally {
        this.reconnecting = null;
      }
    })();
    return this.reconnecting;
  }

  private executeOnce<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let hasResult = false;
      let resultVal: unknown;
      const done = (ok: boolean, val: unknown): void => {
        if (settled) return;
        settled = true;
        if (ok) resolve(val as T);
        else reject(val);
      };

      let t: IDBTransaction;
      let r: IDBRequest;
      try {
        t = this.db.transaction(store, mode);
        r = fn(t.objectStore(store));
      } catch (e) {
        done(false, normalizeIdbError(e, '数据库事务创建失败', 'tx'));
        return;
      }

      r.onsuccess = () => {
        resultVal = r.result;
        hasResult = true;
        // readonly 事务在请求完成即可返回；readwrite 必须等 transaction.oncomplete 确保真正提交落盘
        if (mode === 'readonly') done(true, resultVal);
      };
      r.onerror = () => done(false, normalizeIdbError(r.error, '数据库操作失败', 'tx'));
      t.oncomplete = () => {
        if (mode !== 'readonly') {
          done(true, hasResult ? resultVal : undefined);
        }
      };
      t.onerror = () => done(false, normalizeIdbError(t.error ?? r.error, '数据库事务失败', 'tx'));
      t.onabort = () => done(false, normalizeIdbError(t.error ?? r.error, '数据库事务被中止', 'tx'));
    });
  }

  private async run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
    if (this.closed) {
      await this.reconnect();
    }
    try {
      return await this.executeOnce<T>(store, mode, fn);
    } catch (e) {
      if (isConnectionClosedError(e)) {
        this.closed = true;
        await this.reconnect();
        return await this.executeOnce<T>(store, mode, fn);
      }
      throw e;
    }
  }

  private sortMetas(metas: Iterable<SessionMeta>): SessionMeta[] {
    return [...metas]
      .sort((a, b) => (a.pinned === b.pinned ? b.updatedAt - a.updatedAt : a.pinned ? -1 : 1))
      .map((m) => ({ ...m }));
  }

  async list(): Promise<SessionMeta[]> {
    if (this.metaCache) {
      return this.sortMetas(this.metaCache.values());
    }
    const docs = await this.run<SessionDoc[]>(STORE, 'readonly', (s) => s.getAll());
    const cache = new Map<string, SessionMeta>();
    for (const d of docs) cache.set(d.id, toMeta(d));
    this.metaCache = cache;
    return this.sortMetas(cache.values());
  }

  /** 一次性读取全部会话文档（供自动备份等全量场景使用，避免 list() + 逐条 get() 双倍读库） */
  async getAllDocs(): Promise<SessionDoc[]> {
    const docs = await this.run<SessionDoc[]>(STORE, 'readonly', (s) => s.getAll());
    const cache = new Map<string, SessionMeta>();
    for (const d of docs) cache.set(d.id, toMeta(d));
    this.metaCache = cache;
    return docs.sort((a, b) => (a.pinned === b.pinned ? b.updatedAt - a.updatedAt : a.pinned ? -1 : 1));
  }

  async get(id: string): Promise<SessionDoc | null> {
    return (await this.run<SessionDoc | undefined>(STORE, 'readonly', (s) => s.get(id))) ?? null;
  }

  async put(doc: SessionDoc): Promise<void> {
    await this.run(STORE, 'readwrite', (s) => s.put(doc));
    if (this.metaCache) this.metaCache.set(doc.id, toMeta(doc));
  }

  async remove(id: string): Promise<void> {
    await this.run(STORE, 'readwrite', (s) => s.delete(id));
    if (this.metaCache) this.metaCache.delete(id);
  }

  async clear(): Promise<void> {
    await this.run(STORE, 'readwrite', (s) => s.clear());
    if (this.metaCache) this.metaCache.clear();
  }

  // ---------- HTML 应用架 ----------

  async listArtifacts(): Promise<ArtifactDoc[]> {
    const docs = await this.run<ArtifactDoc[]>(ARTIFACTS, 'readonly', (s) => s.getAll());
    return docs.sort((a, b) => (a.pinned === b.pinned ? b.updatedAt - a.updatedAt : a.pinned ? -1 : 1));
  }

  async getArtifact(id: string): Promise<ArtifactDoc | null> {
    return (await this.run<ArtifactDoc | undefined>(ARTIFACTS, 'readonly', (s) => s.get(id))) ?? null;
  }

  async putArtifact(doc: ArtifactDoc): Promise<void> {
    await this.run(ARTIFACTS, 'readwrite', (s) => s.put(doc));
  }

  async removeArtifact(id: string): Promise<void> {
    await this.run(ARTIFACTS, 'readwrite', (s) => s.delete(id));
  }

  // ---------- 本地画廊图库 & 形象图 ----------

  async listGalleryItems(): Promise<GalleryItemDoc[]> {
    const docs = await this.run<GalleryItemDoc[]>(GALLERY_ITEMS, 'readonly', (s) => s.getAll());
    return docs.sort((a, b) => a.at - b.at);
  }

  async putGalleryItem(doc: GalleryItemDoc): Promise<void> {
    await this.run(GALLERY_ITEMS, 'readwrite', (s) => s.put(doc));
  }

  async removeGalleryItem(id: string): Promise<void> {
    await this.run(GALLERY_ITEMS, 'readwrite', (s) => s.delete(id));
  }

  async listGalleryPersonas(): Promise<GalleryPersonaDoc[]> {
    const docs = await this.run<GalleryPersonaDoc[]>(GALLERY_PERSONAS, 'readonly', (s) => s.getAll());
    return docs.sort((a, b) => a.at - b.at);
  }

  async putGalleryPersona(doc: GalleryPersonaDoc): Promise<void> {
    await this.run(GALLERY_PERSONAS, 'readwrite', (s) => s.put(doc));
  }

  async removeGalleryPersona(id: string): Promise<void> {
    await this.run(GALLERY_PERSONAS, 'readwrite', (s) => s.delete(id));
  }

  // ---------- 插件静态文件 ----------

  async savePluginFiles(pluginId: string, files: Record<string, string>): Promise<void> {
    await this.run(PLUGIN_FILES, 'readwrite', (s) => s.put({ id: pluginId, files, updatedAt: Date.now() }));
  }

  async getPluginFiles(pluginId: string): Promise<Record<string, string>> {
    const row = await this.run<{ id: string; files?: Record<string, string> } | undefined>(PLUGIN_FILES, 'readonly', (s) => s.get(pluginId));
    return row?.files ? { ...row.files } : {};
  }

  async removePluginFiles(pluginId: string): Promise<void> {
    await this.run(PLUGIN_FILES, 'readwrite', (s) => s.delete(pluginId));
  }

  // ---------- 插件私有 KV ----------

  async pluginKvGet(pluginId: string, key: string): Promise<unknown> {
    const row = await this.run<{ k: string; v: unknown } | undefined>(PLUGIN_KV, 'readonly', (s) => s.get(`${pluginId}:${key}`));
    return row?.v;
  }

  async pluginKvSet(pluginId: string, key: string, value: unknown): Promise<void> {
    await this.run(PLUGIN_KV, 'readwrite', (s) => s.put({ k: `${pluginId}:${key}`, v: value }));
  }

  async pluginKvDel(pluginId: string, key: string): Promise<void> {
    await this.run(PLUGIN_KV, 'readwrite', (s) => s.delete(`${pluginId}:${key}`));
  }

  async pluginKvKeys(pluginId: string): Promise<string[]> {
    const prefix = `${pluginId}:`;
    try {
      const range = typeof IDBKeyRange !== 'undefined' ? IDBKeyRange.bound(prefix, `${prefix}\uffff`) : undefined;
      const keys = await this.run<IDBValidKey[]>(PLUGIN_KV, 'readonly', (s) =>
        typeof s.getAllKeys === 'function' ? s.getAllKeys(range) : s.getAll(),
      );
      return keys
        .map((k) => {
          if (typeof k === 'string') return k;
          const obj = k as unknown as { k?: unknown };
          return typeof obj?.k === 'string' ? obj.k : '';
        })
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length));
    } catch {
      const rows = await this.run<Array<{ k: string }>>(PLUGIN_KV, 'readonly', (s) => s.getAll());
      return rows.filter((r) => r.k.startsWith(prefix)).map((r) => r.k.slice(prefix.length));
    }
  }

  // ---------- 结构化长期记忆（v4） ----------

  async listMemories(scope?: string): Promise<MemoryItem[]> {
    if (scope) {
      return this.run<MemoryItem[]>(MEMORIES, 'readonly', (s) => s.index('by_scope').getAll(scope));
    }
    return this.run<MemoryItem[]>(MEMORIES, 'readonly', (s) => s.getAll());
  }

  async putMemory(item: MemoryItem): Promise<void> {
    await this.run(MEMORIES, 'readwrite', (s) => s.put(item));
  }

  async deleteMemory(id: string): Promise<void> {
    await this.run(MEMORIES, 'readwrite', (s) => s.delete(id));
  }

  async getMemoryMeta(scope: string): Promise<MemoryScopeMeta | null> {
    return (await this.run<MemoryScopeMeta | undefined>(MEMORY_META, 'readonly', (s) => s.get(scope))) ?? null;
  }

  async listMemoryMetas(): Promise<MemoryScopeMeta[]> {
    return this.run<MemoryScopeMeta[]>(MEMORY_META, 'readonly', (s) => s.getAll());
  }

  async putMemoryMeta(meta: MemoryScopeMeta): Promise<void> {
    await this.run(MEMORY_META, 'readwrite', (s) => s.put(meta));
  }

  // ---------- AI 调用原样追踪（v5） ----------

  async listAiTraces(messageId?: string): Promise<AiCallTraceDoc[]> {
    if (messageId) {
      return this.run<AiCallTraceDoc[]>(AI_TRACES, 'readonly', (s) => s.index('by_message').getAll(messageId));
    }
    return this.run<AiCallTraceDoc[]>(AI_TRACES, 'readonly', (s) => s.getAll());
  }

  async putAiTrace(doc: AiCallTraceDoc): Promise<void> {
    await this.run(AI_TRACES, 'readwrite', (s) => s.put(doc));
  }

  async removeAiTraces(messageId: string): Promise<void> {
    const rows = await this.listAiTraces(messageId);
    for (const row of rows) await this.run(AI_TRACES, 'readwrite', (s) => s.delete(row.id));
  }

  async removeAiTracesBySession(sessionId: string): Promise<void> {
    const rows = await this.run<AiCallTraceDoc[]>(AI_TRACES, 'readonly', (s) => s.index('by_session').getAll(sessionId));
    for (const row of rows) await this.run(AI_TRACES, 'readwrite', (s) => s.delete(row.id));
  }

  async kvGet<T>(key: string): Promise<T | undefined> {
    const row = await this.run<{ k: string; v: T } | undefined>(KV, 'readonly', (s) => s.get(key));
    return row?.v;
  }

  async kvSet(key: string, value: unknown): Promise<void> {
    await this.run(KV, 'readwrite', (s) => s.put({ k: key, v: value }, key));
  }
}
