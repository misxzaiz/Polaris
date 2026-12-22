export type MemoryKind = 'rule' | 'profile' | 'preference' | 'fact' | 'episode' | 'secret';
export type MemoryStatus = 'active' | 'superseded' | 'archived' | 'pending';

export interface SyncMemoryItem {
  id: string;
  kind: MemoryKind;
  scope: string;
  text: string;
  status: MemoryStatus;
  updatedAt: number;
  createdAt: number;
  deletedAt: number | null;
  entities: string[];
  confidence: number;
}

export declare const MEMORY_KINDS: readonly MemoryKind[];
export declare function normalizeMemoryKind(kind: unknown): MemoryKind;
export declare function normalizeMemoryItem(raw: Record<string, unknown>): SyncMemoryItem;
export declare function filterSyncableMemories(items: unknown[]): SyncMemoryItem[];
export declare function mergeMemorySets(localItems: unknown[], remoteItems: unknown[]): SyncMemoryItem[];
export declare function splitMemoryPrompt(
  items: unknown[],
  query?: string,
  opts?: { staticBudget?: number; dynamicBudget?: number },
): { staticText: string; dynamicText: string };
