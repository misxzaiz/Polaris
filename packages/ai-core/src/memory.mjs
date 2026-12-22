/**
 * 共享双时态长期记忆合并与动静分离引擎（@polaris/ai-core，W3-X4）：
 * - kind: 'rule' | 'profile' | 'preference' | 'fact' | 'episode' | 'secret'
 * - 铁律：kind === 'secret' 绝不参与跨端同步与 Prompt 注入
 * - 合并策略：按 id + updatedAt + tombstone 确定性无损合并，支持离线双端并发修改
 */

export const MEMORY_KINDS = ['rule', 'profile', 'preference', 'fact', 'episode', 'secret'];

/** 兼容旧版 Lite kind（config → rule，event → episode） */
export function normalizeMemoryKind(kind) {
  if (kind === 'config') return 'rule';
  if (kind === 'event') return 'episode';
  return MEMORY_KINDS.includes(kind) ? kind : 'fact';
}

export function normalizeMemoryItem(raw) {
  const now = Date.now();
  return {
    id: String(raw.id ?? ''),
    kind: normalizeMemoryKind(raw.kind),
    scope: typeof raw.scope === 'string' && raw.scope.trim() ? raw.scope.trim() : 'global',
    text: String(raw.text ?? '').trim(),
    status: raw.status === 'superseded' || raw.status === 'archived' || raw.status === 'pending' ? raw.status : 'active',
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
    deletedAt: typeof raw.deletedAt === 'number' ? raw.deletedAt : null,
    entities: Array.isArray(raw.entities) ? raw.entities.map(String) : [],
    confidence: typeof raw.confidence === 'number' ? raw.confidence : 0.8,
  };
}

/** 过滤可同步条目：硬红线 `kind === 'secret'` 永远标记本地专属，拒绝出端 */
export function filterSyncableMemories(items) {
  return (Array.isArray(items) ? items : [])
    .map(normalizeMemoryItem)
    .filter((it) => it.id && it.kind !== 'secret');
}

/** 按 id + updatedAt + tombstone 做确定性增量合并（本地 secret 始终保留不上传） */
export function mergeMemorySets(localItems, remoteItems) {
  const map = new Map();
  for (const raw of Array.isArray(localItems) ? localItems : []) {
    const it = normalizeMemoryItem(raw);
    if (!it.id) continue;
    map.set(it.id, it);
  }
  for (const raw of Array.isArray(remoteItems) ? remoteItems : []) {
    const it = normalizeMemoryItem(raw);
    if (!it.id || it.kind === 'secret') continue; // 拒绝任何远端 secret 注入
    const prev = map.get(it.id);
    if (!prev) {
      map.set(it.id, it);
      continue;
    }
    if (prev.kind === 'secret') continue; // 不覆盖本地 secret
    const prevTs = Math.max(prev.updatedAt, prev.deletedAt ?? 0);
    const nextTs = Math.max(it.updatedAt, it.deletedAt ?? 0);
    if (nextTs > prevTs) {
      map.set(it.id, it);
    }
  }
  return [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 动静分离 Prompt 组装：rule/profile/preference 进静态尾部保 Prompt Cache，fact/episode 按相关性动态召回 */
export function splitMemoryPrompt(items, query = '', opts = {}) {
  const staticBudget = opts.staticBudget ?? 2400;
  const dynamicBudget = opts.dynamicBudget ?? 1600;
  const active = (Array.isArray(items) ? items : [])
    .map(normalizeMemoryItem)
    .filter((it) => it.status === 'active' && !it.deletedAt && it.kind !== 'secret' && it.text);

  const staticLines = [];
  let staticUsed = 0;
  for (const it of active) {
    if (it.kind !== 'rule' && it.kind !== 'profile' && it.kind !== 'preference') continue;
    const line = `- [${it.kind}] ${it.text}`;
    if (staticUsed + line.length + 1 > staticBudget) break;
    staticLines.push(line);
    staticUsed += line.length + 1;
  }

  const q = String(query || '').trim().toLowerCase();
  const dynamicCandidates = active
    .filter((it) => it.kind === 'fact' || it.kind === 'episode')
    .map((it) => {
      const hay = `${it.text} ${it.entities.join(' ')}`.toLowerCase();
      let score = 0;
      if (q) {
        const terms = q.split(/\s+/).filter(Boolean);
        for (const t of terms) {
          if (hay.includes(t)) score += 1;
        }
      }
      return { it, score };
    })
    .filter((x) => !q || x.score > 0)
    .sort((a, b) => b.score - a.score || b.it.updatedAt - a.it.updatedAt);

  const dynamicLines = [];
  let dynamicUsed = 0;
  for (const { it } of dynamicCandidates) {
    const line = `- [${it.kind}] ${it.text}`;
    if (dynamicUsed + line.length + 1 > dynamicBudget) break;
    dynamicLines.push(line);
    dynamicUsed += line.length + 1;
  }

  return {
    staticText: staticLines.join('\n'),
    dynamicText: dynamicLines.join('\n'),
  };
}
