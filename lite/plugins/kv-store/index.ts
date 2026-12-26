/**
 * kv-store 插件：通用键值存储能力（cap.kv）。
 *
 * 职责：为所有插件提供**服务端持久化**的键值存取——数据落 <dataDir>/stores/kv-store.db
 * （sqlite，经本插件的 server 半边 /api/kv/* 读写），浏览器侧不存业务数据。
 * 换浏览器/清缓存/多端打开看到同一份数据（与原 cap.config 的 localStorage 形态本质区别）。
 *
 * 使用约定（对齐 Polaris cap.kv）：
 * - 调用方在 manifest.capabilities 里声明 'cap.kv'；
 * - namespace 建议用插件 id（如 'pocket-ledger'），避免互相覆盖；
 * - key ≤200 字符；value ≤1MB；键空间前缀枚举用 list。
 *
 * KV v2（规格 desktop/plans/global-memory-kv-sync-spec.md §4，服务端见 server.mjs）：
 * - delete 留墓碑（30 天后清理），重新 set 同键清墓碑；
 * - 新动作 scan（增量变更流）/ getMany（批量读）/ apply（时间戳裁决，严格大于才覆盖）。
 *
 * 兼容说明：cap.config（localStorage）继续可用；新数据建议走 cap.kv。
 */
import type { CapabilityHandler, LitePlugin, SlotHostApi } from '@sdk';

async function kv<T>(action: string, payload: Record<string, unknown>): Promise<T> {
  const resp = await fetch(`/api/kv/${action}`, {
    method: action === 'get' || action === 'list' ? 'GET' : 'POST',
    credentials: 'include',
    headers: action === 'get' || action === 'list' ? undefined : { 'Content-Type': 'application/json' },
    body: action === 'get' || action === 'list' ? undefined : JSON.stringify(payload),
  });
  if (!resp.ok) {
    const j = (await resp.json().catch(() => null)) as { error?: string } | null;
    throw new Error(j?.error ?? `HTTP ${resp.status}`);
  }
  return (await resp.json()) as T;
}

function createKvHandler(): CapabilityHandler {
  return async (req) => {
    const p = (req.payload ?? {}) as {
      namespace?: string; key?: string; value?: unknown;
      since?: number; keys?: string[]; items?: unknown[]; deletes?: unknown[];
    };
    const ns = String(p.namespace ?? '');
    const key = String(p.key ?? '');
    try {
      switch (req.action) {
        case 'get': {
          const resp = await fetch(`/api/kv/get?namespace=${encodeURIComponent(ns)}&key=${encodeURIComponent(key)}`, { credentials: 'include' });
          if (!resp.ok) throw new Error(`kv get failed: ${resp.status}`);
          const j = (await resp.json()) as { value?: unknown };
          return { ok: true, value: j.value ?? null };
        }
        case 'set': {
          await kv('set', { namespace: ns, key, value: p.value ?? null });
          return { ok: true };
        }
        case 'delete': {
          await kv('delete', { namespace: ns, key });
          return { ok: true };
        }
        case 'list': {
          const resp = await fetch(`/api/kv/list?namespace=${encodeURIComponent(ns)}`, { credentials: 'include' });
          if (!resp.ok) throw new Error(`kv list failed: ${resp.status}`);
          const j = (await resp.json()) as { keys?: string[] };
          return { ok: true, keys: j.keys ?? [] };
        }
        // ---- KV v2（规格 desktop/plans/global-memory-kv-sync-spec.md §4）----
        // scan：增量变更流。since=0 全量（含墓碑）；返回 {changes, serverTime}。
        // 下次增量建议用 serverTime - 1 作 since（与 serverTime 同毫秒的后到的写入不会漏）。
        case 'scan': {
          const since = Number(p.since ?? 0);
          const resp = await fetch(
            `/api/kv/changes?namespace=${encodeURIComponent(ns)}&since=${Number.isFinite(since) ? since : 0}`,
            { credentials: 'include' },
          );
          if (!resp.ok) throw new Error(`kv scan failed: ${resp.status}`);
          const j = (await resp.json()) as { changes?: unknown[]; serverTime?: number };
          return { ok: true, changes: j.changes ?? [], serverTime: j.serverTime ?? 0 };
        }
        // getMany：批量读 → { values: { key: value|null } }
        case 'getMany': {
          const j = await kv<{ values?: Record<string, unknown> }>('get-many', { namespace: ns, keys: p.keys ?? [] });
          return { ok: true, values: j.values ?? {} };
        }
        // apply：时间戳裁决的后写者胜（严格大于才覆盖）→ { applied, skipped, deleted }
        case 'apply': {
          const j = await kv<{ applied: number; skipped: number; deleted: number }>('apply', {
            namespace: ns,
            items: p.items ?? [],
            deletes: p.deletes ?? [],
          });
          return { ok: true, applied: j.applied ?? 0, skipped: j.skipped ?? 0, deleted: j.deleted ?? 0 };
        }
        default:
          return { ok: false, error: `unknown action: ${req.action}` };
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
}

export const kvStorePlugin: LitePlugin = {
  manifest: {
    id: 'kv-store',
    name: '键值存储',
    version: '0.2.0',
    capabilities: [],
    provides: ['cap.kv'],
    events: [],
    contributes: { slots: [] },
  },
  setup(api: SlotHostApi) {
    api.registerCapability.register('cap.kv', createKvHandler());
  },
};

export default kvStorePlugin;
