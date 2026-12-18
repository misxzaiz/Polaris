/**
 * 会话、HTML 应用架、本地画廊图库/形象图库、插件静态文件与插件私有 KV 的 IndexedDB 实现（v3 无损升级）。
 */
import type { ArtifactDoc, GalleryItemDoc, GalleryPersonaDoc, SessionDoc, SessionMeta } from './types.ts';
import { toMeta, type SessionRepo } from './sessions.ts';

const STORE = 'sessions';
const KV = 'kv';
const ARTIFACTS = 'artifacts';
const PLUGIN_FILES = 'plugin_files';
const PLUGIN_KV = 'plugin_kv';
const GALLERY_ITEMS = 'gallery_items';
const GALLERY_PERSONAS = 'gallery_personas';

export class IdbRepo implements SessionRepo {
  private db: IDBDatabase;
  private constructor(db: IDBDatabase) {
    this.db = db;
  }

  static open(name = 'polaris-phone'): Promise<IdbRepo> {
    return new Promise((resolve, reject) => {
      let req: IDBOpenDBRequest;
      try {
        req = indexedDB.open(name, 3);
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
      };
      req.onsuccess = () => resolve(new IdbRepo(req.result));
      req.onerror = () => reject(req.error ?? new Error('数据库打开失败'));
      req.onblocked = () => reject(new Error('数据库被另一个窗口占用，请关闭其它 Polaris 页面后重试'));
    });
  }

  private run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = this.db.transaction(store, mode);
      const r = fn(t.objectStore(store));
      r.onsuccess = () => resolve(r.result as T);
      r.onerror = () => reject(r.error ?? new Error('数据库操作失败'));
      t.onerror = () => reject(t.error ?? new Error('数据库事务失败'));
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
    const rows = await this.run<Array<{ k: string }>>(PLUGIN_KV, 'readonly', (s) => s.getAll());
    return rows.filter((r) => r.k.startsWith(prefix)).map((r) => r.k.slice(prefix.length));
  }

  async kvGet<T>(key: string): Promise<T | undefined> {
    const row = await this.run<{ k: string; v: T } | undefined>(KV, 'readonly', (s) => s.get(key));
    return row?.v;
  }

  async kvSet(key: string, value: unknown): Promise<void> {
    await this.run(KV, 'readwrite', (s) => s.put({ k: key, v: value }, key));
  }
}
