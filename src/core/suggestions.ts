/**
 * 开场建议池纯核心：
 * 存本地 IDB plugin_kv（namespace='starter-suggestions'），支持用户与 AI 实时增改新会话推荐问题。
 */
import type { ToolDef } from './loop.ts';
import type { LedgerKv } from './ledger.ts';

export const SUGGESTIONS_NS = 'starter-suggestions';

export interface SuggestionItem {
  id: string;
  text: string;
  category: string;
  enabled: boolean;
}

export const DEFAULT_SUGGESTIONS: SuggestionItem[] = [
  { id: 'sg_1', text: '午饭花了 32 元，帮我记一笔餐饮支出', category: '记账', enabled: true },
  { id: 'sg_2', text: '查一下我附近最近的地铁站怎么走', category: '出行', enabled: true },
  { id: 'sg_3', text: '帮我把这段话翻成地道英文', category: '翻译', enabled: true },
  { id: 'sg_4', text: '帮我生成一个好用的番茄钟交互小工具', category: '工具', enabled: true },
  { id: 'sg_5', text: '总结一下我这个月的账单支出情况', category: '记账', enabled: true },
];

export async function loadSuggestionPool(kv: LedgerKv): Promise<SuggestionItem[]> {
  const raw = await kv.get('pool');
  if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_SUGGESTIONS.map((x) => ({ ...x }));
  return (raw as SuggestionItem[]).filter((x) => x && typeof x.id === 'string' && typeof x.text === 'string' && !!x.text.trim());
}

export async function saveSuggestionPool(kv: LedgerKv, list: SuggestionItem[]): Promise<SuggestionItem[]> {
  const clean = list.slice(0, 60);
  await kv.set('pool', clean);
  return clean;
}

export function buildSuggestionsTool(kv: LedgerKv, onChanged?: () => void): ToolDef {
  return {
    name: 'suggestions',
    label: '开场建议池',
    description: '管理新对话空白页的推荐提问池。支持 action：list（列出）、add（新增 text/category）、remove（删除 id）、toggle（启用/停用 id）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove', 'toggle'] },
        id: { type: 'string' },
        text: { type: 'string' },
        category: { type: 'string' },
      },
      required: ['action'],
    },
    capability: 'suggestions',
    risk: 'safe-write',
    summary: (a) => `开场建议 · ${String(a.action ?? '')}`,
    run: async (a): Promise<string> => {
      const action = String(a.action ?? '');
      const pool = await loadSuggestionPool(kv);
      if (action === 'list') {
        return pool.map((x) => `- [${x.id}] (${x.enabled ? '开' : '关'} · ${x.category}) ${x.text}`).join('\n');
      }
      if (action === 'add') {
        const text = String(a.text ?? '').trim();
        if (!text) throw new Error('text 不能为空');
        const item: SuggestionItem = {
          id: `sg_${Date.now().toString(36)}`,
          text: text.slice(0, 120),
          category: String(a.category ?? '常用').trim() || '常用',
          enabled: true,
        };
        await saveSuggestionPool(kv, [item, ...pool]);
        onChanged?.();
        return `已添加到开场建议池（${item.id}）：${item.text}`;
      }
      if (action === 'remove') {
        const id = String(a.id ?? '').trim();
        const next = pool.filter((x) => x.id !== id);
        if (next.length === pool.length) throw new Error(`未找到建议 ${id}`);
        await saveSuggestionPool(kv, next);
        onChanged?.();
        return `已删除建议 ${id}`;
      }
      if (action === 'toggle') {
        const id = String(a.id ?? '').trim();
        const next = pool.map((x) => (x.id === id ? { ...x, enabled: !x.enabled } : x));
        await saveSuggestionPool(kv, next);
        onChanged?.();
        return `已切换建议 ${id} 状态`;
      }
      throw new Error(`未知 action：${action}`);
    },
  };
}
