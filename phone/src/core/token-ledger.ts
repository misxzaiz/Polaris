/**
 * Token 用量台账纯核心：
 * 按日桶记录每轮对话的输入、输出、缓存命中 Token 与模型维度汇总，存本地 IDB plugin_kv。
 */
import type { UsageRecord } from './types.ts';
import { currentMonth, dayKeyOf, type LedgerKv } from './ledger.ts';

export const TOKEN_LEDGER_NS = 'token-ledger';

export interface TokenDayBucket {
  day: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  byModel: Record<string, { calls: number; inputTokens: number; outputTokens: number; cachedTokens: number }>;
}

export interface TokenSummary {
  month: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  days: TokenDayBucket[];
  models: Array<{ model: string; calls: number; inputTokens: number; outputTokens: number; cachedTokens: number; total: number }>;
}

export async function recordTokenUsage(kv: LedgerKv, rec: UsageRecord): Promise<void> {
  const day = dayKeyOf(rec.at || Date.now());
  const key = `day.${day}`;
  const prev = (await kv.get(key)) as Partial<TokenDayBucket> | undefined;
  const inTok = Math.max(0, rec.inputTokens || 0);
  const outTok = Math.max(0, rec.outputTokens || 0);
  const cachedTok = inTok > 0 ? Math.min(inTok, Math.max(0, rec.cachedTokens || 0)) : Math.max(0, rec.cachedTokens || 0);
  const bucket: TokenDayBucket = {
    day,
    calls: Number(prev?.calls ?? 0) + 1,
    inputTokens: Number(prev?.inputTokens ?? 0) + inTok,
    outputTokens: Number(prev?.outputTokens ?? 0) + outTok,
    cachedTokens: Number(prev?.cachedTokens ?? 0) + cachedTok,
    byModel: prev?.byModel && typeof prev.byModel === 'object' ? { ...prev.byModel } : {},
  };
  const mKey = (rec.model || '未知模型').trim();
  const prevM = bucket.byModel[mKey] ?? { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  bucket.byModel[mKey] = {
    calls: prevM.calls + 1,
    inputTokens: prevM.inputTokens + inTok,
    outputTokens: prevM.outputTokens + outTok,
    cachedTokens: prevM.cachedTokens + cachedTok,
  };
  await kv.set(key, bucket);
}

export async function loadMonthTokenSummary(kv: LedgerKv, month = currentMonth()): Promise<TokenSummary> {
  const prefix = `day.${month}-`;
  const keys = (await kv.keys()).filter((k) => k.startsWith(prefix));
  const days: TokenDayBucket[] = [];
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  const modelMap = new Map<string, { calls: number; inputTokens: number; outputTokens: number; cachedTokens: number }>();

  for (const k of keys) {
    const b = (await kv.get(k)) as TokenDayBucket | undefined;
    if (!b || typeof b !== 'object') continue;
    days.push(b);
    calls += b.calls || 0;
    inputTokens += b.inputTokens || 0;
    outputTokens += b.outputTokens || 0;
    cachedTokens += b.cachedTokens || 0;
    for (const [m, mv] of Object.entries(b.byModel ?? {})) {
      const cur = modelMap.get(m) ?? { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
      cur.calls += mv.calls || 0;
      cur.inputTokens += mv.inputTokens || 0;
      cur.outputTokens += mv.outputTokens || 0;
      cur.cachedTokens += mv.cachedTokens || 0;
      modelMap.set(m, cur);
    }
  }
  days.sort((a, b) => b.day.localeCompare(a.day));
  const models = [...modelMap.entries()]
    .map(([model, v]) => ({ model, ...v, total: v.inputTokens + v.outputTokens }))
    .sort((a, b) => b.total - a.total);
  const cacheHitRate = inputTokens > 0 ? Math.min(100, Math.round((cachedTokens / inputTokens) * 1000) / 10) : 0;
  return {
    month,
    calls,
    inputTokens,
    outputTokens,
    cachedTokens,
    totalTokens: inputTokens + outputTokens,
    cacheHitRate,
    days,
    models,
  };
}

export function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}
