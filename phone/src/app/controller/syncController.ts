/**
 * 跨端记忆与增量会话同步子控制器（W5-P1 + W3-X4/X5）：
 * 复用仓库根 `@polaris/ai-core` 的 `mergeMemorySets` / `filterSyncableMemories` / `canPushSessionSnapshot`，
 * 严格守住两道红线：
 * 1. `kind === 'secret'` 记忆永不出端、永不接受远端注入；
 * 2. 空端禁止覆盖非空 Hub（DataSentinel 守卫）。
 */
import type { ControllerHostContext } from './hostContext.ts';
import {
  filterSyncableMemories,
  mergeMemorySets,
  type SyncMemoryItem,
} from '../../../../packages/ai-core/src/memory.mjs';
import { canPushSessionSnapshot } from '../../../../packages/ai-core/src/sync-protocol.mjs';

export function createSyncController(host: ControllerHostContext) {
  function activeHub(): { baseUrl: string; token: string } | null {
    const c = host.getSettings().computer;
    if (!c.baseUrl || !c.token) return null;
    if (c.hostType !== 'lite' && c.hostType !== 'desktop') return null;
    return { baseUrl: c.baseUrl.replace(/\/+$/, ''), token: c.token };
  }

  /** 将本地非 secret 记忆与 Hub 做双向增量合并 */
  async function syncMemories(localItems: SyncMemoryItem[]): Promise<SyncMemoryItem[]> {
    const hub = activeHub();
    if (!hub) throw new Error('请先配对 Lite 或 Desktop 主机再同步记忆');
    const payload = filterSyncableMemories(localItems);
    const res = await host.relay({
      url: `${hub.baseUrl}/api/sync/memory`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hub.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: payload }),
      timeoutMs: 15_000,
    });
    if (!res.ok) throw new Error(`记忆同步失败（HTTP ${res.status}）`);
    const data = (await res.json()) as { items?: SyncMemoryItem[] };
    return mergeMemorySets(localItems, Array.isArray(data.items) ? data.items : []);
  }

  /** 检查是否允许向 Hub 推送会话快照（防止空端覆写非空 Hub） */
  function guardSessionPush(localCount: number, remoteCount: number, explicitClear = false): boolean {
    return canPushSessionSnapshot(localCount, remoteCount, explicitClear);
  }

  return { activeHub, syncMemories, guardSessionPush };
}
