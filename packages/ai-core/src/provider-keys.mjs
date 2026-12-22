/**
 * 多 Key 池与状态码故障转移核心（@polaris/ai-core，W3-X1）：
 * 源自 Polaris Phone 生产验证的 provider-keys.ts，抽离为零依赖纯 ESM（Node 22+ / 浏览器通用）。
 * - 支持多 Key 顺序轮换与手动启停；
 * - 状态码分级冷却（401/402/403 认证计费类长冷却，429/5xx 限流瞬错类短冷却）；
 * - 首包后禁切护栏（hasStartedOutput）与 Abort 不重试护栏。
 */

export const DEFAULT_FAILOVER_STATUS_CODES = [401, 402, 403, 429, 500, 502, 503];

const AUTH_COOLDOWN_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000];
const RATE_COOLDOWN_MS = [2 * 60_000, 4 * 60_000, 8 * 60_000, 20 * 60_000];

export function normalizeFailoverStatusCodes(codes) {
  if (!Array.isArray(codes)) return [...DEFAULT_FAILOVER_STATUS_CODES];
  const out = new Set();
  for (const c of codes) {
    const n = Number(c);
    if (Number.isInteger(n) && n >= 400 && n <= 599) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

/** 从供应商配置归一化 Key 池（向下兼容旧单 apiKey 字段） */
export function normalizeProviderKeys(provider) {
  const rawList = Array.isArray(provider?.keys)
    ? provider.keys
    : Array.isArray(provider?.apiKeys)
      ? provider.apiKeys
      : [];
  const keys = [];
  const seen = new Set();
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    const key = typeof item?.key === 'string' ? item.key.trim() : '';
    if (!key) continue;
    const id = typeof item?.id === 'string' && item.id.trim() ? item.id.trim() : `k${i + 1}`;
    if (seen.has(id)) continue;
    seen.add(id);
    keys.push({
      id,
      key,
      label: typeof item?.label === 'string' ? item.label : '',
      enabled: item?.enabled !== false,
    });
  }
  if (keys.length === 0 && typeof provider?.apiKey === 'string' && provider.apiKey.trim()) {
    keys.push({ id: 'primary', key: provider.apiKey.trim(), label: '默认 Key', enabled: true });
  }
  return keys;
}

export function createKeyPool(nowFn = () => Date.now()) {
  /** @type {Map<string, { until: number, strikes: number, lastStatus: number }>} */
  const cooldowns = new Map();

  function keyToken(providerId, keyId) {
    return `${providerId}::${keyId}`;
  }

  function isCoolingDown(providerId, keyId) {
    const st = cooldowns.get(keyToken(providerId, keyId));
    if (!st) return false;
    if (st.until <= nowFn()) {
      cooldowns.delete(keyToken(providerId, keyId));
      return false;
    }
    return true;
  }

  function markFailure(providerId, keyId, statusCode) {
    const k = keyToken(providerId, keyId);
    const prev = cooldowns.get(k);
    const strikes = (prev?.strikes ?? 0) + 1;
    const table = statusCode === 401 || statusCode === 402 || statusCode === 403
      ? AUTH_COOLDOWN_MS
      : RATE_COOLDOWN_MS;
    const dur = table[Math.min(strikes - 1, table.length - 1)];
    cooldowns.set(k, { until: nowFn() + dur, strikes, lastStatus: statusCode });
    return dur;
  }

  function markSuccess(providerId, keyId) {
    cooldowns.delete(keyToken(providerId, keyId));
  }

  function reset(providerId) {
    if (!providerId) {
      cooldowns.clear();
      return;
    }
    const prefix = `${providerId}::`;
    for (const k of cooldowns.keys()) {
      if (k.startsWith(prefix)) cooldowns.delete(k);
    }
  }

  /** 规划本次请求的 Key 候选顺序：活跃 Key 优先 → 其余未冷却 Key → 最快解冻的冷却兜底 Key */
  function planCandidates(provider, opts = {}) {
    const all = normalizeProviderKeys(provider);
    if (opts.pinKeyId) {
      const pinned = all.find((k) => k.id === opts.pinKeyId);
      return pinned ? [pinned] : [];
    }
    const enabled = all.filter((k) => k.enabled !== false);
    if (enabled.length === 0) return [];
    const activeId = provider?.activeKeyId;
    const startIdx = Math.max(0, enabled.findIndex((k) => k.id === activeId));
    const ordered = [...enabled.slice(startIdx), ...enabled.slice(0, startIdx)];
    const ready = [];
    const cooling = [];
    for (const item of ordered) {
      if (isCoolingDown(provider.id, item.id)) {
        const until = cooldowns.get(keyToken(provider.id, item.id))?.until ?? 0;
        cooling.push({ item, until });
      } else {
        ready.push(item);
      }
    }
    cooling.sort((a, b) => a.until - b.until);
    return [...ready, ...cooling.map((c) => c.item)];
  }

  /**
   * 带状态码容灾的执行器：
   * - 首包已输出（hasStartedOutput() === true）或请求已 abort 时绝不切换 Key；
   * - 命中 statusCodes 时标记冷却并无缝切下一把 Key。
   */
  async function runWithFailover(provider, executor, opts = {}) {
    const failoverCfg = provider?.failover ?? {};
    const failoverEnabled = failoverCfg.enabled !== false;
    const statusCodes = new Set(normalizeFailoverStatusCodes(failoverCfg.statusCodes));
    const candidates = planCandidates(provider, { pinKeyId: opts.pinKeyId });
    if (candidates.length === 0) {
      throw Object.assign(new Error('No enabled API key configured'), { status: 400, code: 'NO_API_KEY' });
    }

    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
      const entry = candidates[i];
      try {
        const result = await executor(entry, i);
        markSuccess(provider.id, entry.id);
        return result;
      } catch (err) {
        lastErr = err;
        const status = typeof err?.status === 'number' ? err.status : 0;
        const aborted = Boolean(opts.signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
        const started = Boolean(opts.hasStartedOutput?.());
        const canRetry = failoverEnabled && !aborted && !started && status > 0 && statusCodes.has(status) && i + 1 < candidates.length;
        if (status > 0 && statusCodes.has(status)) {
          markFailure(provider.id, entry.id, status);
        }
        if (!canRetry) throw err;
        opts.onSwitch?.({ from: entry, next: candidates[i + 1], status });
      }
    }
    throw lastErr;
  }

  return { isCoolingDown, markFailure, markSuccess, reset, planCandidates, runWithFailover };
}
