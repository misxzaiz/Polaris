/**
 * AI 热路径记忆工具集：
 * - memory_save / memory_recall / memory_update / memory_forget（结构化精准操作）
 * - 保留 memory_list / memory_add / memory_remove 兼容别名（避免旧提示词与小应用断裂），并消除 memory_remove 批量误删风险
 * - 新增 session_search 跨会话情景回忆工具，并支持在 memory_recall 中只读联查 personal-hub 待办/备忘
 */
import type { ToolDef } from '../loop.ts';
import type { SessionDoc } from '../types.ts';
import {
  GLOBAL_MEMORY_SCOPE,
  MEMORY_KIND_LABELS,
  type MemoryConfig,
  type MemoryKind,
} from './types.ts';
import type { MemoryStore } from './store.ts';
import { isItemLive, rankMemories, searchSessionDocs } from './retrieval.ts';

export interface PersonalHubPreviewItem {
  kind: 'todo' | 'note';
  title: string;
  body?: string;
}

export interface MemoryToolsHost {
  store: MemoryStore;
  getConfig: () => MemoryConfig;
  getActiveScope: () => string;
  getActiveSessionId: () => string | null;
  listAllSessionDocs: () => Promise<SessionDoc[]>;
  /** 可选：读取 personal-hub 未完成待办/置顶备忘作为只读补充召回 */
  listPersonalHubHints?: (query: string) => Promise<PersonalHubPreviewItem[]>;
  onMemoryMutated?: (scope: string) => void;
}

function str(a: Record<string, unknown>, k: string): string {
  const v = a[k];
  return typeof v === 'string' ? v.trim() : '';
}

const KIND_ENUM = ['rule', 'profile', 'preference', 'fact', 'episode', 'secret'] as const;

function parseKind(raw: string): MemoryKind {
  return (KIND_ENUM as readonly string[]).includes(raw) ? (raw as MemoryKind) : 'fact';
}

function fmtDate(ts: number): string {
  try {
    return new Date(ts).toLocaleDateString('zh-CN');
  } catch {
    return '';
  }
}

export function buildMemoryTools(host: MemoryToolsHost): ToolDef[] {
  const resolveScope = (a: Record<string, unknown>): string => str(a, 'scope') || host.getActiveScope() || GLOBAL_MEMORY_SCOPE;

  const doSave = async (a: Record<string, unknown>): Promise<string> => {
    const text = str(a, 'text');
    if (!text) throw new Error('缺少参数：text');
    const scope = resolveScope(a);
    const kind = parseKind(str(a, 'kind') || 'fact');
    const pinned = a.pinned === true || kind === 'rule';
    const reason = str(a, 'reason') || undefined;
    const ttlDays = typeof a.ttlDays === 'number' && Number.isFinite(a.ttlDays) ? Math.max(1, Math.round(a.ttlDays)) : host.getConfig().episodeTtlDays;
    const res = await host.store.saveItem({
      text,
      scope,
      kind,
      pinned,
      reason,
      ttlDays,
      source: 'tool',
      sourceSessionId: host.getActiveSessionId() ?? undefined,
    });
    if (!res.ok || !res.item) throw new Error(res.error || '写入记忆失败');
    host.onMemoryMutated?.(scope);
    const tag = `${MEMORY_KIND_LABELS[res.item.kind]}${res.item.pinned ? '/置顶' : ''}`;
    return res.deduped
      ? `已合并更新近似长期记忆 [${res.item.id}]（${tag}）：「${res.item.text}」。`
      : `已写入长期记忆 [${res.item.id}]（${tag}）：「${res.item.text}」。`;
  };

  const doForget = async (a: Record<string, unknown>): Promise<string> => {
    const id = str(a, 'id');
    const match = str(a, 'match');
    const scope = resolveScope(a);
    if (id) {
      const existing = host.store.getItem(id);
      if (!existing) return `未找到 ID 为 ${id} 的记忆。`;
      await host.store.forgetItem(id, true);
      host.onMemoryMutated?.(existing.scope);
      return `已删除长期记忆 [${id}]：「${existing.text}」。`;
    }
    if (!match) throw new Error('请提供记忆 id（推荐先调 memory_recall 获取）或精确关键词 match');

    const snap = host.store.getSnapshot();
    const low = match.toLowerCase();
    const hits = snap.items.filter(
      (it) => it.scope === scope && it.status === 'active' && it.text.toLowerCase().includes(low),
    );
    if (hits.length === 0) return `未找到包含「${match}」的长期记忆。`;
    if (hits.length > 1) {
      // 安全护栏：命中多条时拒绝盲删，返回候选 ID 让模型精准指定
      const list = hits.slice(0, 8).map((it) => `- [${it.id}] (${MEMORY_KIND_LABELS[it.kind]}) ${it.text}`).join('\n');
      return `关键词「${match}」命中了 ${hits.length} 条记忆，为防误删未直接删除。请改用 memory_forget(id="...") 精准指定：\n${list}`;
    }
    await host.store.forgetItem(hits[0].id, true);
    host.onMemoryMutated?.(scope);
    return `已删除唯一匹配的长期记忆 [${hits[0].id}]：「${hits[0].text}」。`;
  };

  return [
    {
      name: 'memory_save',
      label: '保存长期记忆',
      description:
        '把用户的长期偏好、行为规则、身份背景、关键事实、近期经历或隐私凭据结构化写入长期记忆（自动去重合并）。行为规则建议传 kind="rule" 且 pinned=true；凭据敏感信息传 kind="secret"（只存不自动注入）。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '简洁明确的原子记忆陈述' },
          kind: { type: 'string', enum: [...KIND_ENUM], description: '分类：rule/profile/preference/fact/episode/secret' },
          pinned: { type: 'boolean', description: '是否置顶为高优先级硬规则' },
          scope: { type: 'string', description: '可选作用域，默认当前作用域（global 或 pet.<id>）' },
          ttlDays: { type: 'number', description: '仅 episode 有效，默认 14 天' },
          reason: { type: 'string', description: '记录原因' },
        },
        required: ['text'],
      },
      capability: 'self_ops',
      mutating: true,
      risk: 'safe-write',
      summary: (a) => str(a, 'text').slice(0, 60),
      run: doSave,
    },
    {
      name: 'memory_recall',
      label: '检索长期记忆',
      description: '按关键词/语义片段在长期记忆库中做多因子混合检索，返回带 [id] 的条目；也可传空 query 查看全部活跃记忆。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索词或问题（留空则按重要度和时间列出最近记忆）' },
          scope: { type: 'string', description: '可选作用域，默认当前作用域' },
          kind: { type: 'string', enum: [...KIND_ENUM], description: '可选按分类过滤' },
          includeArchived: { type: 'boolean', description: '是否包含已替代/已归档/隐私记忆' },
          limit: { type: 'number', description: '最多返回条数，默认 10' },
        },
      },
      capability: 'self_ops',
      risk: 'read',
      summary: (a) => str(a, 'query') || '列出长期记忆',
      run: async (a) => {
        const query = str(a, 'query');
        const scope = resolveScope(a);
        const kindFilter = str(a, 'kind');
        const includeArchived = a.includeArchived === true;
        const limit = typeof a.limit === 'number' && Number.isFinite(a.limit) ? Math.min(30, Math.max(1, Math.round(a.limit))) : 10;
        const now = Date.now();
        const snap = host.store.getSnapshot();
        const pool = snap.items.filter((it) => {
          if (it.scope !== scope) return false;
          if (kindFilter && it.kind !== kindFilter) return false;
          if (includeArchived) return true;
          return isItemLive(it, now, kindFilter === 'secret');
        });
        const ranked = rankMemories(pool, query, { now, minLexical: query ? 0.04 : 0, limit });
        const lines = ranked.map(
          ({ item }) =>
            `- [${item.id}] (${MEMORY_KIND_LABELS[item.kind]}${item.pinned ? '/置顶' : ''}${item.status !== 'active' ? `/${item.status}` : ''} · ${fmtDate(item.updatedAt)}) ${item.text}`,
        );
        if (ranked.length && query) {
          void host.store.touchHits(ranked.slice(0, 5).map((r) => r.item.id), host.getConfig().episodeTtlDays, now);
        }

        // 只读联查 personal-hub 待办/备忘（不写入长期记忆，仅作补充上下文）
        let hubBlock = '';
        if (query && host.listPersonalHubHints) {
          try {
            const hubHits = await host.listPersonalHubHints(query);
            if (hubHits.length > 0) {
              hubBlock =
                '\n\n[个人空间相关待办/备忘]\n' +
                hubHits.slice(0, 4).map((h) => `- [${h.kind === 'todo' ? '待办' : '备忘'}] ${h.title}${h.body ? `：${h.body.slice(0, 80)}` : ''}`).join('\n');
            }
          } catch {
            /* 忽略联查错误 */
          }
        }

        if (!lines.length && !hubBlock) {
          return query ? `未检索到与「${query}」相关的长期记忆。` : '当前作用域下暂无长期记忆。';
        }
        return `${lines.length ? lines.join('\n') : '长期记忆库暂无直接命中。'}${hubBlock}`;
      },
    },
    {
      name: 'memory_update',
      label: '更新长期记忆',
      description: '按 ID 精准更新一条长期记忆的文案、分类或置顶状态；若旧事实被新事实取代，也可传 supersede=true 保留旧记录溯源。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '目标记忆 ID（先用 memory_recall 获取）' },
          text: { type: 'string', description: '新的记忆内容' },
          kind: { type: 'string', enum: [...KIND_ENUM] },
          pinned: { type: 'boolean' },
          supersede: { type: 'boolean', description: 'true 时以双时态替代（旧条目保留可追溯并失效，创建新条目）' },
          reason: { type: 'string' },
        },
        required: ['id'],
      },
      capability: 'self_ops',
      mutating: true,
      risk: 'safe-write',
      summary: (a) => `${str(a, 'id')} → ${str(a, 'text').slice(0, 40)}`,
      run: async (a) => {
        const id = str(a, 'id');
        if (!id) throw new Error('缺少参数：id');
        const text = str(a, 'text');
        const kindRaw = str(a, 'kind');
        const kind = kindRaw ? parseKind(kindRaw) : undefined;
        const pinned = typeof a.pinned === 'boolean' ? a.pinned : undefined;

        if (a.supersede === true) {
          if (!text) throw new Error('supersede=true 时必须提供新的 text');
          const pair = await host.store.supersedeItem(id, {
            text,
            kind,
            pinned,
            reason: str(a, 'reason') || 'AI 更新旧事实',
            source: 'tool',
            sourceSessionId: host.getActiveSessionId() ?? undefined,
          });
          if (!pair) return `未找到 ID 为 ${id} 的记忆。`;
          host.onMemoryMutated?.(pair.newItem.scope);
          return `已将旧记忆 [${id}] 标记为已替代，并写入新记忆 [${pair.newItem.id}]：「${pair.newItem.text}」。`;
        }

        const updated = await host.store.updateItem(id, {
          ...(text ? { text } : {}),
          ...(kind ? { kind } : {}),
          ...(pinned !== undefined ? { pinned } : {}),
          ...(str(a, 'reason') ? { reason: str(a, 'reason') } : {}),
        });
        if (!updated) return `未找到 ID 为 ${id} 的记忆。`;
        host.onMemoryMutated?.(updated.scope);
        return `已更新记忆 [${updated.id}]：「${updated.text}」。`;
      },
    },
    {
      name: 'memory_forget',
      label: '忘记长期记忆',
      description: '按 ID 精准删除一条长期记忆（推荐先 memory_recall 拿 ID）；若传关键词 match 且命中多条将返回候选列表以防误删。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '目标记忆 ID' },
          match: { type: 'string', description: '兜底精确关键词（仅唯一命中时删除）' },
          scope: { type: 'string' },
        },
      },
      capability: 'self_ops',
      mutating: true,
      risk: 'safe-write',
      summary: (a) => str(a, 'id') || str(a, 'match'),
      run: doForget,
    },
    {
      name: 'session_search',
      label: '检索历史对话',
      description: '跨会话检索过往聊过的历史对话（标题、压缩摘要与正文），用于回答"上次/之前我们聊过什么"。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要回忆的话题、关键词或项目名' },
          limit: { type: 'number', description: '最多返回条数，默认 6' },
        },
        required: ['query'],
      },
      capability: 'self_ops',
      risk: 'read',
      summary: (a) => str(a, 'query').slice(0, 60),
      run: async (a) => {
        const query = str(a, 'query');
        if (!query) throw new Error('缺少参数：query');
        const limit = typeof a.limit === 'number' && Number.isFinite(a.limit) ? Math.min(12, Math.max(1, Math.round(a.limit))) : 6;
        const docs = await host.listAllSessionDocs();
        const hits = searchSessionDocs(docs, query, {
          excludeSessionId: host.getActiveSessionId() ?? undefined,
          limit,
        });
        if (!hits.length) return `未在历史会话中找到与「${query}」相关的对话记录。`;
        return hits
          .map(
            (h, i) =>
              `${i + 1}. 《${h.title}》(${fmtDate(h.updatedAt)} · ${h.matchedIn === 'summary' ? '摘要命中' : h.matchedIn === 'title' ? '标题命中' : '正文命中'} · id=${h.sessionId})\n   ${h.snippet}`,
          )
          .join('\n');
      },
    },
    // -------- 兼容旧工具名（避免既有提示词/外部习惯失效） --------
    {
      name: 'memory_list',
      label: '读取长期记忆',
      description: '查看当前作用域保存的活跃长期记忆条目（兼容旧工具，更多检索推荐 memory_recall）。',
      parameters: { type: 'object', properties: {} },
      capability: 'self_ops',
      risk: 'read',
      run: async () => {
        const scope = host.getActiveScope() || GLOBAL_MEMORY_SCOPE;
        const now = Date.now();
        const items = host.store
          .getSnapshot()
          .items.filter((it) => it.scope === scope && isItemLive(it, now));
        return items.length
          ? items.map((m, i) => `${i + 1}. [${m.id}] (${MEMORY_KIND_LABELS[m.kind]}${m.pinned ? '/置顶' : ''}) ${m.text}`).join('\n')
          : '当前没有长期记忆。';
      },
    },
    {
      name: 'memory_add',
      label: '记住偏好',
      description: '快速把一条长期偏好或事实写入长期记忆（等价于 memory_save，自动去重）。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要记住的一句话' },
          kind: { type: 'string', enum: [...KIND_ENUM] },
          pinned: { type: 'boolean' },
        },
        required: ['text'],
      },
      capability: 'self_ops',
      mutating: true,
      risk: 'safe-write',
      summary: (a) => str(a, 'text').slice(0, 60),
      run: doSave,
    },
    {
      name: 'memory_remove',
      label: '忘记一条记忆',
      description: '删除一条长期记忆（优先传 id；传关键词 match 时仅唯一命中才删，多条命中返回候选防止误删）。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '推荐传精准 ID' },
          match: { type: 'string', description: '要删除的记忆内容或子串' },
        },
      },
      capability: 'self_ops',
      mutating: true,
      risk: 'safe-write',
      summary: (a) => str(a, 'id') || str(a, 'match'),
      run: doForget,
    },
  ];
}
