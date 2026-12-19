/**
 * 会话、HTML 应用架、本地画廊图库/形象图库、插件静态文件、插件私有 KV 与结构化长期记忆的 IndexedDB 实现（v4 无损升级）。
 */
import type { ArtifactDoc, GalleryItemDoc, GalleryPersonaDoc, SessionDoc, SessionMeta } from './types.ts';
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

export class IdbRepo implements SessionRepo {
  private db: IDBDatabase;
  private constructor(db: IDBDatabase) {
    this.db = db;
  }

  static open(name = 'polaris-phone'): Promise<IdbRepo> {
    return new Promise((resolve, reject) => {
      let req: IDBOpenDBRequest;
      try {
        req = indexedDB.open(name, 4);
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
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
      };
      req.onsuccess = () => resolve(new IdbRepo(req.result));
      req.onerror = () => reject(req.error ?? new Error('数据库打开失败'));
      req.onblocked = () => reject(new Error('数据库被另一个窗口占用，请关闭其它 Polaris 页面后重试'));
    });
  }

  private run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (ok: boolean, val: unknown): void => {
        if (settled) return;
        settled = true;
        if (ok) resolve(val as T);
        else reject(val);
      };
      const t = this.db.transaction(store, mode);
      const r = fn(t.objectStore(store));
      r.onsuccess = () => done(true, r.result);
      r.onerror = () => done(false, r.error ?? new Error('数据库操作失败'));
      t.onerror = () => done(false, t.error ?? new Error('数据库事务失败'));
      t.onabort = () => done(false, t.error ?? new Error('数据库事务被中止'));
    });
  }

  async list(): Promise<SessionMeta[]> {
    const docs = await this.run<SessionDoc[]>(STORE, 'readonly', (s) => s.getAll());
    return docs.sort((a, b) => (a.pinned === b.pinned ? b.updatedAt - a.updatedAt : a.pinned ? -1 : 1)).map(toMeta);
  }

  async get(id: string): Promise<SessionDoc | null> {
    return (await this.run<SessionDoc | undefined>(STORE, 'readonly', (s) => s.get(id))) ?? null;
  }

  async put(doc: SessionDoc): Promise<void> {
    await this.run(STORE, 'readwrite', (s) => s.put(doc));
  }

  async remove(id: string): Promise<void> {
    await this.run(STORE, 'readwrite', (s) => s.delete(id));
  }

  async clear(): Promise<void> {
    await this.run(STORE, 'readwrite', (s) => s.clear());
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

  async kvGet<T>(key: string): Promise<T | undefined> {
    const row = await this.run<{ k: string; v: T } | undefined>(KV, 'readonly', (s) => s.get(key));
    return row?.v;
  }

  async kvSet(key: string, value: unknown): Promise<void> {
    await this.run(KV, 'readwrite', (s) => s.put({ k: key, v: value }, key));
  }
}
