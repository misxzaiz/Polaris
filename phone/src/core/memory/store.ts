/**
 * 结构化记忆存储引擎（MemoryStore）：
 * - 维护内存快照缓存供 UI/Prompt 同步零延迟读取，同时通过串行队列锁落盘至 IndexedDB v4（或内存 Repo）；
 * - 支持旧 localStorage string[] 无损幂等迁移；
 * - 支持近似去重、双时态替代（supersede）、审核流（pending -> active）、命中续期、撤销历史与无损导入合并。
 */
import { newId } from '../sessions.ts';
import {
  DEFAULT_EPISODE_TTL_DAYS,
  GLOBAL_MEMORY_SCOPE,
  MAX_MEMORY_ITEMS_PER_SCOPE,
  MAX_MEMORY_TEXT_LEN,
  MEMORY_KIND_PRIORITY,
  SUMMARY_MAX_CHARS,
  emptyScopeMeta,
  type MemoryConflict,
  type MemoryExportPayload,
  type MemoryHistoryEntry,
  type MemoryItem,
  type MemoryKind,
  type MemoryRepo,
  type MemoryScopeMeta,
  type MemorySnapshot,
  type MemorySource,
  type MemoryStatus,
} from './types.ts';
import { extractEntities, findSimilarItem, isItemLive, normalizeMemText } from './retrieval.ts';

const MAX_HISTORY_PER_SCOPE = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 内存版 MemoryRepo（用于单测或 IndexedDB 不可用时的兜底） */
export class InMemoryMemoryRepo implements MemoryRepo {
  private items = new Map<string, MemoryItem>();
  private metas = new Map<string, MemoryScopeMeta>();

  async listMemories(scope?: string): Promise<MemoryItem[]> {
    const all = [...this.items.values()].map((x) => ({ ...x, entities: [...x.entities] }));
    return scope ? all.filter((x) => x.scope === scope) : all;
  }

  async putMemory(item: MemoryItem): Promise<void> {
    this.items.set(item.id, { ...item, entities: [...item.entities] });
  }

  async deleteMemory(id: string): Promise<void> {
    this.items.delete(id);
  }

  async getMemoryMeta(scope: string): Promise<MemoryScopeMeta | null> {
    const m = this.metas.get(scope);
    return m ? structuredClone(m) : null;
  }

  async listMemoryMetas(): Promise<MemoryScopeMeta[]> {
    return [...this.metas.values()].map((m) => structuredClone(m));
  }

  async putMemoryMeta(meta: MemoryScopeMeta): Promise<void> {
    this.metas.set(meta.scope, structuredClone(meta));
  }
}

export interface SaveMemoryInput {
  text: string;
  scope?: string;
  kind?: MemoryKind;
  pinned?: boolean;
  status?: MemoryStatus;
  confidence?: number;
  source?: MemorySource;
  sourceSessionId?: string;
  reason?: string;
  ttlDays?: number;
  now?: number;
}

export interface SaveMemoryResult {
  ok: boolean;
  item?: MemoryItem;
  deduped?: boolean;
  error?: string;
}

export class MemoryStore {
  private repo: MemoryRepo;
  private items = new Map<string, MemoryItem>();
  private metas = new Map<string, MemoryScopeMeta>();
  private migratedLegacy = false;
  private listeners = new Set<(snap: MemorySnapshot) => void>();
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(repo?: MemoryRepo) {
    this.repo = repo ?? new InMemoryMemoryRepo();
  }

  /** 串行写队列锁：避免多路并发写入 IndexedDB 引发状态竞态 */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  subscribe(fn: (snap: MemorySnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        /* 隔离订阅方异常 */
      }
    }
  }

  getSnapshot(): MemorySnapshot {
    const items = [...this.items.values()].sort((a, b) =>
      a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt - a.updatedAt,
    );
    const metas: Record<string, MemoryScopeMeta> = {};
    for (const [k, v] of this.metas.entries()) metas[k] = v;
    return { items, metas, migratedLegacy: this.migratedLegacy };
  }

  /** 兼容旧版 string[] 视图（返回全局活跃非 secret 条目正文，最新在后以兼容旧习惯或按倒序） */
  getLegacyStrings(scope = GLOBAL_MEMORY_SCOPE): string[] {
    const now = Date.now();
    return [...this.items.values()]
      .filter((it) => it.scope === scope && isItemLive(it, now))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((it) => it.text);
  }

  getItem(id: string): MemoryItem | undefined {
    return this.items.get(id);
  }

  getMeta(scope = GLOBAL_MEMORY_SCOPE): MemoryScopeMeta {
    return this.metas.get(scope) ?? emptyScopeMeta(scope);
  }

  listScopes(): string[] {
    const set = new Set<string>([GLOBAL_MEMORY_SCOPE]);
    for (const it of this.items.values()) set.add(it.scope);
    for (const s of this.metas.keys()) set.add(s);
    return [...set];
  }

  /** 启动时从 IndexedDB 加载全部记忆与元数据；传 silent=true 时暂不向外触发订阅（避免空库阶段先把 localStorage 镜像擦空） */
  async init(opts?: { silent?: boolean }): Promise<MemorySnapshot> {
    const [allItems, allMetas] = await Promise.all([
      this.repo.listMemories(),
      this.repo.listMemoryMetas(),
    ]);
    this.items.clear();
    for (const it of allItems) {
      if (it?.id && typeof it.text === 'string') {
        this.items.set(it.id, {
          ...it,
          scope: it.scope || GLOBAL_MEMORY_SCOPE,
          entities: Array.isArray(it.entities) ? it.entities : extractEntities(it.text),
          hitCount: Number.isFinite(it.hitCount) ? it.hitCount : 0,
        });
      }
    }
    this.metas.clear();
    for (const m of allMetas) {
      if (m?.scope) {
        this.metas.set(m.scope, {
          ...emptyScopeMeta(m.scope),
          ...m,
          conflicts: Array.isArray(m.conflicts) ? m.conflicts : [],
          history: Array.isArray(m.history) ? m.history.slice(-MAX_HISTORY_PER_SCOPE) : [],
        });
      }
    }
    if (!opts?.silent) this.emit();
    return this.getSnapshot();
  }

  /** 手动向订阅方广播当前快照（配合 init({ silent: true }) 在迁移完成后统一同步镜像） */
  flushEmit(): void {
    this.emit();
  }

  /** 无损迁移旧 localStorage['polaris-phone.memory'] 的裸 string[]（幂等） */
  async migrateLegacyStrings(legacy: string[]): Promise<number> {
    if (!Array.isArray(legacy) || legacy.length === 0) {
      this.migratedLegacy = true;
      return 0;
    }
    return this.enqueue(async () => {
      let added = 0;
      const baseTs = Date.now() - legacy.length * 1000;
      for (let i = 0; i < legacy.length; i++) {
        const raw = typeof legacy[i] === 'string' ? legacy[i].trim() : '';
        if (!raw) continue;
        const norm = normalizeMemText(raw);
        if (!norm) continue;
        // 幂等检查：若已有高度一致的条目则跳过
        const dup = findSimilarItem([...this.items.values()], raw, GLOBAL_MEMORY_SCOPE);
        if (dup && (dup.metrics.exact || dup.metrics.score >= 0.92)) continue;
        const item: MemoryItem = {
          id: newId('mem'),
          scope: GLOBAL_MEMORY_SCOPE,
          kind: 'fact',
          text: raw.slice(0, MAX_MEMORY_TEXT_LEN),
          entities: extractEntities(raw),
          pinned: false,
          status: 'active',
          confidence: 1,
          source: 'legacy',
          createdAt: baseTs + i * 1000,
          updatedAt: baseTs + i * 1000,
          hitCount: 0,
        };
        this.items.set(item.id, item);
        await this.repo.putMemory(item);
        added++;
      }
      this.migratedLegacy = true;
      if (added > 0) this.emit();
      return added;
    });
  }

  /** 新增或去重合并一条记忆 */
  async saveItem(input: SaveMemoryInput): Promise<SaveMemoryResult> {
    return this.enqueue(async () => {
      const text = String(input.text ?? '').trim().slice(0, MAX_MEMORY_TEXT_LEN);
      if (!text) return { ok: false, error: '记忆内容不能为空' };

      const now = input.now ?? Date.now();
      const scope = (input.scope || GLOBAL_MEMORY_SCOPE).trim() || GLOBAL_MEMORY_SCOPE;
      const kind: MemoryKind = input.kind ?? 'fact';
      const status: MemoryStatus = input.status ?? 'active';
      const pinned = Boolean(input.pinned);

      // 非 secret 走近似去重
      if (kind !== 'secret') {
        const sim = findSimilarItem([...this.items.values()], text, scope);
        if (sim) {
          const existing = sim.item;
          const nextKind =
            (MEMORY_KIND_PRIORITY[kind] ?? 0) > (MEMORY_KIND_PRIORITY[existing.kind] ?? 0)
              ? kind
              : existing.kind;
          const updated: MemoryItem = {
            ...existing,
            text,
            kind: nextKind,
            entities: extractEntities(text),
            pinned: existing.pinned || pinned,
            status: existing.status === 'pending' && status === 'active' ? 'active' : existing.status,
            confidence: Math.max(existing.confidence, input.confidence ?? 0.8),
            reason: input.reason ?? existing.reason,
            updatedAt: now,
            ...(nextKind === 'episode'
              ? { expiresAt: now + (input.ttlDays ?? DEFAULT_EPISODE_TTL_DAYS) * DAY_MS }
              : {}),
          };
          this.items.set(updated.id, updated);
          await this.repo.putMemory(updated);
          if (existing.text !== text || existing.pinned !== updated.pinned) {
            await this.markScopeDirtyInternal(scope);
          }
          this.emit();
          return { ok: true, item: updated, deduped: true };
        }
      }

      // 容量控制：超限时优先归档过期 episode 或最久未命中的低优条目
      const scopedActive = [...this.items.values()].filter((x) => x.scope === scope && x.status === 'active');
      if (scopedActive.length >= MAX_MEMORY_ITEMS_PER_SCOPE) {
        const expired = scopedActive.filter((x) => x.expiresAt && x.expiresAt <= now);
        if (expired.length > 0) {
          for (const ex of expired) {
            const arch: MemoryItem = { ...ex, status: 'archived', updatedAt: now };
            this.items.set(arch.id, arch);
            await this.repo.putMemory(arch);
          }
        } else {
          const victims = scopedActive
            .filter((x) => !x.pinned && x.kind !== 'rule')
            .sort((a, b) => (a.lastHitAt || a.updatedAt) - (b.lastHitAt || b.updatedAt));
          if (victims.length > 0) {
            const arch: MemoryItem = { ...victims[0], status: 'archived', updatedAt: now };
            this.items.set(arch.id, arch);
            await this.repo.putMemory(arch);
          }
        }
      }

      const item: MemoryItem = {
        id: newId('mem'),
        scope,
        kind,
        text,
        entities: extractEntities(text),
        pinned,
        status,
        confidence: input.confidence ?? (input.source === 'user' ? 1 : 0.85),
        source: input.source ?? 'user',
        ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
        ...(input.reason ? { reason: input.reason.slice(0, 200) } : {}),
        createdAt: now,
        updatedAt: now,
        hitCount: 0,
        ...(kind === 'episode'
          ? { expiresAt: now + (input.ttlDays ?? DEFAULT_EPISODE_TTL_DAYS) * DAY_MS }
          : {}),
      };
      this.items.set(item.id, item);
      await this.repo.putMemory(item);
      this.emit();
      return { ok: true, item, deduped: false };
    });
  }

  /** 更新单条记忆（任意编辑均置 summaryDirty=true 触发后续全量重编） */
  async updateItem(
    id: string,
    patch: Partial<Pick<MemoryItem, 'text' | 'kind' | 'pinned' | 'status' | 'reason' | 'expiresAt'>>,
    now = Date.now(),
  ): Promise<MemoryItem | null> {
    return this.enqueue(async () => {
      const cur = this.items.get(id);
      if (!cur) return null;
      const nextText = patch.text !== undefined ? patch.text.trim().slice(0, MAX_MEMORY_TEXT_LEN) : cur.text;
      if (!nextText) return null;
      const nextKind = patch.kind ?? cur.kind;
      const updated: MemoryItem = {
        ...cur,
        ...patch,
        text: nextText,
        kind: nextKind,
        entities: patch.text !== undefined ? extractEntities(nextText) : cur.entities,
        updatedAt: now,
      };
      if (nextKind !== 'episode' && patch.expiresAt === undefined) {
        delete updated.expiresAt;
      } else if (nextKind === 'episode' && !updated.expiresAt) {
        updated.expiresAt = now + DEFAULT_EPISODE_TTL_DAYS * DAY_MS;
      }
      this.items.set(id, updated);
      await this.repo.putMemory(updated);
      await this.markScopeDirtyInternal(updated.scope);
      this.emit();
      return updated;
    });
  }

  /** 双时态替代：用新事实替代旧事实，保留旧条目可追溯但不参与主注入 */
  async supersedeItem(
    oldId: string,
    newInput: Omit<SaveMemoryInput, 'scope'> & { scope?: string },
  ): Promise<{ oldItem: MemoryItem; newItem: MemoryItem } | null> {
    return this.enqueue(async () => {
      const old = this.items.get(oldId);
      if (!old) return null;
      const now = newInput.now ?? Date.now();
      const text = String(newInput.text ?? '').trim().slice(0, MAX_MEMORY_TEXT_LEN);
      if (!text) return null;
      const scope = newInput.scope || old.scope;
      const kind = newInput.kind ?? old.kind;

      const newItem: MemoryItem = {
        id: newId('mem'),
        scope,
        kind,
        text,
        entities: extractEntities(text),
        pinned: newInput.pinned ?? old.pinned,
        status: newInput.status ?? 'active',
        confidence: newInput.confidence ?? 0.9,
        source: newInput.source ?? 'reflect',
        ...(newInput.sourceSessionId ? { sourceSessionId: newInput.sourceSessionId } : {}),
        ...(newInput.reason ? { reason: newInput.reason.slice(0, 200) } : {}),
        createdAt: now,
        updatedAt: now,
        hitCount: 0,
        ...(kind === 'episode'
          ? { expiresAt: now + (newInput.ttlDays ?? DEFAULT_EPISODE_TTL_DAYS) * DAY_MS }
          : {}),
      };
      const oldUpdated: MemoryItem = {
        ...old,
        status: 'superseded',
        supersededBy: newItem.id,
        updatedAt: now,
      };
      this.items.set(newItem.id, newItem);
      this.items.set(old.id, oldUpdated);
      await Promise.all([this.repo.putMemory(newItem), this.repo.putMemory(oldUpdated)]);
      await this.markScopeDirtyInternal(scope);
      this.emit();
      return { oldItem: oldUpdated, newItem };
    });
  }

  /** 硬删除或归档单条记忆（置 summaryDirty=true） */
  async forgetItem(id: string, hardDelete = true): Promise<boolean> {
    return this.enqueue(async () => {
      const cur = this.items.get(id);
      if (!cur) return false;
      if (hardDelete) {
        this.items.delete(id);
        await this.repo.deleteMemory(id);
      } else {
        const arch: MemoryItem = { ...cur, status: 'archived', updatedAt: Date.now() };
        this.items.set(id, arch);
        await this.repo.putMemory(arch);
      }
      await this.markScopeDirtyInternal(cur.scope);
      this.emit();
      return true;
    });
  }

  /** 审核流：批准待确认条目 */
  async approvePending(id: string): Promise<MemoryItem | null> {
    return this.updateItem(id, { status: 'active' });
  }

  /** 审核流：忽略待确认条目 */
  async rejectPending(id: string): Promise<boolean> {
    return this.forgetItem(id, true);
  }

  /** 恢复被替代/归档条目为活跃 */
  async restoreItem(id: string): Promise<MemoryItem | null> {
    return this.enqueue(async () => {
      const cur = this.items.get(id);
      if (!cur) return null;
      const restored: MemoryItem = { ...cur, status: 'active', updatedAt: Date.now() };
      delete restored.supersededBy;
      this.items.set(id, restored);
      await this.repo.putMemory(restored);
      await this.markScopeDirtyInternal(restored.scope);
      this.emit();
      return restored;
    });
  }

  /** 召回命中后更新 hitCount / lastHitAt，并为 episode 适当续期 */
  async touchHits(ids: string[], ttlDays = DEFAULT_EPISODE_TTL_DAYS, now = Date.now()): Promise<void> {
    if (!ids.length) return;
    await this.enqueue(async () => {
      let changed = false;
      for (const id of ids) {
        const cur = this.items.get(id);
        if (!cur || cur.status !== 'active') continue;
        const next: MemoryItem = {
          ...cur,
          hitCount: (cur.hitCount || 0) + 1,
          lastHitAt: now,
          ...(cur.kind === 'episode' && cur.expiresAt
            ? { expiresAt: Math.max(cur.expiresAt, now + Math.max(3, Math.floor(ttlDays / 2)) * DAY_MS) }
            : {}),
        };
        this.items.set(id, next);
        await this.repo.putMemory(next);
        changed = true;
      }
      if (changed) this.emit();
    });
  }

  /** 更新某作用域的编译画像总览与矛盾清单 */
  async saveSummary(
    scope: string,
    summary: string,
    basedOn: number,
    conflicts?: MemoryConflict[],
    now = Date.now(),
  ): Promise<MemoryScopeMeta> {
    return this.enqueue(async () => {
      const prev = this.metas.get(scope) ?? emptyScopeMeta(scope);
      const next: MemoryScopeMeta = {
        ...prev,
        summary: summary.trim().slice(0, SUMMARY_MAX_CHARS),
        summaryBasedOn: basedOn,
        summaryDirty: false,
        lastCompileAt: now,
        ...(conflicts !== undefined ? { conflicts } : {}),
      };
      this.metas.set(scope, next);
      await this.repo.putMemoryMeta(next);
      this.emit();
      return next;
    });
  }

  /** 写入一条活动日志并可选更新 lastReflectAt */
  async appendHistory(
    scope: string,
    entry: Omit<MemoryHistoryEntry, 'id'>,
    opts?: { touchReflectAt?: boolean },
  ): Promise<MemoryHistoryEntry> {
    return this.enqueue(async () => {
      const prev = this.metas.get(scope) ?? emptyScopeMeta(scope);
      const full: MemoryHistoryEntry = { ...entry, id: newId('mh') };
      const next: MemoryScopeMeta = {
        ...prev,
        ...(opts?.touchReflectAt ? { lastReflectAt: entry.at } : {}),
        history: [...prev.history, full].slice(-MAX_HISTORY_PER_SCOPE),
      };
      this.metas.set(scope, next);
      await this.repo.putMemoryMeta(next);
      this.emit();
      return full;
    });
  }

  /** 一键撤销某次反思日志产生的新增/替代操作 */
  async undoHistoryEntry(scope: string, historyId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const meta = this.metas.get(scope);
      if (!meta) return false;
      const entry = meta.history.find((h) => h.id === historyId);
      if (!entry || entry.undone) return false;

      let touched = false;
      for (const addedId of entry.addedIds ?? []) {
        if (this.items.has(addedId)) {
          this.items.delete(addedId);
          await this.repo.deleteMemory(addedId);
          touched = true;
        }
      }
      for (const pair of entry.supersededIds ?? []) {
        if (this.items.has(pair.newId)) {
          this.items.delete(pair.newId);
          await this.repo.deleteMemory(pair.newId);
          touched = true;
        }
        const old = this.items.get(pair.oldId);
        if (old && old.status === 'superseded') {
          const restored: MemoryItem = { ...old, status: 'active', updatedAt: Date.now() };
          delete restored.supersededBy;
          this.items.set(old.id, restored);
          await this.repo.putMemory(restored);
          touched = true;
        }
      }

      const nextMeta: MemoryScopeMeta = {
        ...meta,
        summaryDirty: touched ? true : meta.summaryDirty,
        history: meta.history.map((h) => (h.id === historyId ? { ...h, undone: true } : h)),
      };
      this.metas.set(scope, nextMeta);
      await this.repo.putMemoryMeta(nextMeta);
      this.emit();
      return touched;
    });
  }

  /** 处理编译阶段发现的矛盾条目：选留 A、选留 B 或忽略矛盾提示 */
  async resolveConflict(scope: string, conflictId: string, decision: 'keepA' | 'keepB' | 'dismiss'): Promise<boolean> {
    return this.enqueue(async () => {
      const meta = this.metas.get(scope);
      if (!meta) return false;
      const c = meta.conflicts.find((x) => x.id === conflictId);
      if (!c) return false;
      const now = Date.now();
      if (decision === 'keepA' && this.items.has(c.bId)) {
        const b = this.items.get(c.bId)!;
        const nextB: MemoryItem = { ...b, status: 'superseded', supersededBy: c.aId, updatedAt: now };
        this.items.set(b.id, nextB);
        await this.repo.putMemory(nextB);
      } else if (decision === 'keepB' && this.items.has(c.aId)) {
        const a = this.items.get(c.aId)!;
        const nextA: MemoryItem = { ...a, status: 'superseded', supersededBy: c.bId, updatedAt: now };
        this.items.set(a.id, nextA);
        await this.repo.putMemory(nextA);
      }
      const nextMeta: MemoryScopeMeta = {
        ...meta,
        conflicts: meta.conflicts.filter((x) => x.id !== conflictId),
        summaryDirty: decision !== 'dismiss' ? true : meta.summaryDirty,
      };
      this.metas.set(scope, nextMeta);
      await this.repo.putMemoryMeta(nextMeta);
      this.emit();
      return true;
    });
  }

  /** 清空指定作用域或全部记忆 */
  async clearScope(scope?: string): Promise<number> {
    return this.enqueue(async () => {
      let removed = 0;
      for (const [id, it] of [...this.items.entries()]) {
        if (!scope || it.scope === scope) {
          this.items.delete(id);
          await this.repo.deleteMemory(id);
          removed++;
        }
      }
      if (scope) {
        const reset = emptyScopeMeta(scope);
        this.metas.set(scope, reset);
        await this.repo.putMemoryMeta(reset);
      } else {
        for (const s of [...this.metas.keys()]) {
          const reset = emptyScopeMeta(s);
          this.metas.set(s, reset);
          await this.repo.putMemoryMeta(reset);
        }
      }
      this.emit();
      return removed;
    });
  }

  /** 导出结构化备份包 */
  exportPayload(): MemoryExportPayload {
    return {
      version: 2,
      exportedAt: Date.now(),
      items: [...this.items.values()],
      metas: [...this.metas.values()],
    };
  }

  /** 无损合并导入（按 ID 比较 updatedAt，按归一化文本去重，不覆写用户已有记忆） */
  async mergeImportPayload(payload: Partial<MemoryExportPayload> | string[]): Promise<{ added: number; updated: number }> {
    if (Array.isArray(payload)) {
      const added = await this.migrateLegacyStrings(payload);
      return { added, updated: 0 };
    }
    return this.enqueue(async () => {
      let added = 0;
      let updated = 0;
      const incoming = Array.isArray(payload.items) ? payload.items : [];
      for (const raw of incoming) {
        if (!raw || typeof raw.text !== 'string' || !raw.text.trim()) continue;
        const scope = raw.scope || GLOBAL_MEMORY_SCOPE;
        const byId = raw.id ? this.items.get(raw.id) : undefined;
        if (byId) {
          if ((raw.updatedAt || 0) > byId.updatedAt) {
            const merged: MemoryItem = {
              ...byId,
              ...raw,
              scope,
              entities: Array.isArray(raw.entities) ? raw.entities : extractEntities(raw.text),
            };
            this.items.set(merged.id, merged);
            await this.repo.putMemory(merged);
            updated++;
          }
          continue;
        }
        const sim = findSimilarItem([...this.items.values()], raw.text, scope);
        if (sim && (sim.metrics.exact || sim.metrics.score >= 0.9)) continue;
        const item: MemoryItem = {
          id: raw.id || newId('mem'),
          scope,
          kind: raw.kind || 'fact',
          text: raw.text.trim().slice(0, MAX_MEMORY_TEXT_LEN),
          entities: Array.isArray(raw.entities) ? raw.entities : extractEntities(raw.text),
          pinned: Boolean(raw.pinned),
          status: raw.status || 'active',
          ...(raw.supersededBy ? { supersededBy: raw.supersededBy } : {}),
          confidence: Number.isFinite(raw.confidence) ? raw.confidence : 0.9,
          source: raw.source || 'user',
          ...(raw.sourceSessionId ? { sourceSessionId: raw.sourceSessionId } : {}),
          ...(raw.reason ? { reason: raw.reason } : {}),
          createdAt: Number(raw.createdAt) || Date.now(),
          updatedAt: Number(raw.updatedAt) || Date.now(),
          ...(raw.lastHitAt ? { lastHitAt: raw.lastHitAt } : {}),
          hitCount: Number(raw.hitCount) || 0,
          ...(raw.expiresAt ? { expiresAt: raw.expiresAt } : {}),
        };
        this.items.set(item.id, item);
        await this.repo.putMemory(item);
        added++;
      }

      if (Array.isArray(payload.metas)) {
        for (const m of payload.metas) {
          if (!m?.scope) continue;
          const existing = this.metas.get(m.scope);
          if (!existing || (!existing.summary && m.summary) || (m.lastCompileAt || 0) > existing.lastCompileAt) {
            const next: MemoryScopeMeta = {
              ...emptyScopeMeta(m.scope),
              ...(existing ?? {}),
              summary: m.summary || existing?.summary || '',
              summaryBasedOn: Math.max(m.summaryBasedOn || 0, existing?.summaryBasedOn || 0),
              summaryDirty: added > 0 || updated > 0 ? true : Boolean(m.summaryDirty),
              lastCompileAt: Math.max(m.lastCompileAt || 0, existing?.lastCompileAt || 0),
            };
            this.metas.set(m.scope, next);
            await this.repo.putMemoryMeta(next);
          }
        }
      }
      if (added > 0 || updated > 0) this.emit();
      return { added, updated };
    });
  }

  private async markScopeDirtyInternal(scope: string): Promise<void> {
    const prev = this.metas.get(scope) ?? emptyScopeMeta(scope);
    if (prev.summary && !prev.summaryDirty) {
      const next: MemoryScopeMeta = { ...prev, summaryDirty: true };
      this.metas.set(scope, next);
      await this.repo.putMemoryMeta(next);
    }
  }
}
