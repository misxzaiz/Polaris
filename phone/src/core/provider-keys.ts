/**
 * 模型供应商多 Key 池与响应码自动切换引擎：
 * - 单供应商下支持多条 API Key，按顺序主备切换；
 * - 命中用户配置的 HTTP 响应码（如 401/402/403/429/500/502/503 或自定义状态码）时，
 *   在尚未开始输出流式内容前自动切到下一条启用中的 Key 重试；
 * - 切换成功后通知上层持久化新的 activeKeyId；异常 Key 进入分级冷却并记录最近错误码；
 * - 严格遵守护栏：用户取消不切、流式已产出内容不切、非目标状态码不切、关闭自动切换不切。
 */
import { BridgeError } from './bridge.ts';
import { ModelError } from './providers/openai.ts';
import {
  getProviderFailover,
  getProviderKeys,
  type Provider,
  type ProviderKeyEntry,
} from './settings.ts';

/** 鉴权/欠费类状态码冷却更长（15 -> 30 -> 60 分钟） */
const AUTH_COOL_BASE_MS = 15 * 60 * 1000;
const AUTH_COOL_MAX_MS = 60 * 60 * 1000;
/** 限流/服务端异常类冷却更短（2 -> 4 -> 8 -> 20 分钟） */
const RATE_COOL_BASE_MS = 2 * 60 * 1000;
const RATE_COOL_MAX_MS = 20 * 60 * 1000;

export interface KeyHealthState {
  keyId: string;
  lastStatus?: number;
  lastError?: string;
  lastFailAt?: number;
  lastOkAt?: number;
  cooldownUntil: number;
  streak: number;
}

export interface PlannedKeyCandidate {
  id: string;
  key: string;
  label: string;
  isKeyless: boolean;
  cooling: boolean;
}

export interface KeySwitchInfo {
  providerId: string;
  fromKeyId: string;
  fromLabel: string;
  toKeyId: string;
  toLabel: string;
  status: number;
}

export interface KeySuccessInfo {
  providerId: string;
  keyId: string;
  label: string;
  /** 本次成功使用的 Key 是否与供应商原 activeKeyId 不同 */
  switched: boolean;
}

export interface RunWithKeyFailoverOptions {
  pool?: ProviderKeyPool;
  signal?: AbortSignal;
  /** 一旦流式输出已开始（文本/思考/工具参数任意增量），禁止再切 Key 重发 */
  hasStartedOutput?: () => boolean;
  /** 指定单条 Key 执行（如设置页“测此 Key”），不触发自动切换，且忽略该 Key 禁用与冷却状态 */
  pinKeyId?: string;
  onSwitch?: (info: KeySwitchInfo) => void;
  onSuccess?: (info: KeySuccessInfo) => void;
}

function isAuthOrBillingStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403;
}

export function cooldownDurationMs(status: number, streak: number): number {
  const step = Math.max(0, streak - 1);
  if (isAuthOrBillingStatus(status)) {
    return Math.min(AUTH_COOL_MAX_MS, AUTH_COOL_BASE_MS * 2 ** step);
  }
  return Math.min(RATE_COOL_MAX_MS, RATE_COOL_BASE_MS * 2 ** step);
}

/** 对外展示用的安全 Key 名称（优先备注名，绝不暴露明文 Key）。 */
export function keyDisplayLabel(entry: ProviderKeyEntry, index: number): string {
  const label = entry.label?.trim();
  if (label) return label;
  return `Key #${index + 1}`;
}

/** 仅用于 UI 预览的脱敏掩码（如 sk-ab•••9f12），短 Key 隐藏全文。 */
export function maskApiKeyPreview(key: string): string {
  const s = key.trim();
  if (!s) return '未填写';
  if (s.length <= 10) return '••••••••';
  return `${s.slice(0, 5)}••••${s.slice(-4)}`;
}

export function extractHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const raw = (err as { status?: unknown }).status;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 599) {
    return raw;
  }
  return null;
}

export function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof BridgeError && err.code === 'aborted') return true;
  if (err && typeof err === 'object') {
    const name = String((err as { name?: unknown }).name || '');
    if (name === 'AbortError' || name === 'LoopCancelled') return true;
  }
  return false;
}

/** 管理内存中的单 Key 健康与冷却状态（可注入时钟便于单测）。 */
export class ProviderKeyPool {
  private readonly states = new Map<string, KeyHealthState>();
  private readonly listeners = new Set<() => void>();
  private readonly nowFn: () => number;

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  private slot(providerId: string, keyId: string): string {
    return `${providerId}::${keyId}`;
  }

  private emit(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        /* 忽略监听方异常 */
      }
    }
  }

  now(): number {
    return this.nowFn();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getHealth(providerId: string, keyId: string): KeyHealthState | null {
    return this.states.get(this.slot(providerId, keyId)) ?? null;
  }

  remainingCooldownMs(providerId: string, keyId: string): number {
    const st = this.states.get(this.slot(providerId, keyId));
    if (!st) return 0;
    return Math.max(0, st.cooldownUntil - this.nowFn());
  }

  isCooling(providerId: string, keyId: string): boolean {
    return this.remainingCooldownMs(providerId, keyId) > 0;
  }

  noteFailure(providerId: string, keyId: string, status: number, errMsg?: string): KeyHealthState {
    const k = this.slot(providerId, keyId);
    const prev = this.states.get(k);
    const now = this.nowFn();
    const streak = (prev?.streak ?? 0) + 1;
    const duration = cooldownDurationMs(status, streak);
    const next: KeyHealthState = {
      keyId,
      lastStatus: status,
      lastError: errMsg?.slice(0, 120),
      lastFailAt: now,
      lastOkAt: prev?.lastOkAt,
      cooldownUntil: now + duration,
      streak,
    };
    this.states.set(k, next);
    this.emit();
    return next;
  }

  noteSuccess(providerId: string, keyId: string): void {
    const k = this.slot(providerId, keyId);
    const prev = this.states.get(k);
    const now = this.nowFn();
    const next: KeyHealthState = {
      keyId,
      lastOkAt: now,
      cooldownUntil: 0,
      streak: 0,
    };
    // 仅在状态确有变化（如刚从失败/冷却恢复或首次成功）时触发通知
    const changed = !prev || prev.cooldownUntil > 0 || prev.streak > 0 || prev.lastStatus !== undefined;
    this.states.set(k, next);
    if (changed) this.emit();
  }

  clearKeyCooldown(providerId: string, keyId: string): void {
    const k = this.slot(providerId, keyId);
    const prev = this.states.get(k);
    if (!prev) return;
    if (prev.cooldownUntil === 0 && prev.streak === 0 && prev.lastStatus === undefined) return;
    this.states.set(k, {
      keyId,
      lastOkAt: prev.lastOkAt,
      cooldownUntil: 0,
      streak: 0,
    });
    this.emit();
  }

  clearProviderCooldowns(providerId: string): void {
    const prefix = `${providerId}::`;
    let changed = false;
    for (const key of [...this.states.keys()]) {
      if (key.startsWith(prefix)) {
        this.states.delete(key);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  reset(): void {
    if (this.states.size === 0) return;
    this.states.clear();
    this.emit();
  }
}

/** 全局默认 Key 池实例（AppController 与 vision.ts 共享） */
export const providerKeyPool = new ProviderKeyPool();

/**
 * 规划本次请求的 Key 尝试顺序：
 * - 指定 pinKeyId：仅试该 Key；
 * - 无 Key 供应商（如 Ollama）：返回单条无 Key 哨兵；
 * - 有 Key 但全部被手动关闭：直接抛错提示；
 * - 自动切换总开关关闭：仅返回当前激活（或首条启用）Key，不切其他 Key；
 * - 自动切换总开关开启：从 activeKeyId 环形展开全部启用 Key，健康优先、冷却中按最早恢复时间兜底排后。
 */
export function planKeyCandidates(
  provider: Provider,
  pool: ProviderKeyPool = providerKeyPool,
  pinKeyId?: string,
): PlannedKeyCandidate[] {
  const allKeys = getProviderKeys(provider);

  if (pinKeyId) {
    const idx = allKeys.findIndex((k) => k.id === pinKeyId);
    const hit = idx >= 0 ? allKeys[idx] : null;
    if (!hit || !hit.key.trim()) {
      throw new ModelError('指定的 API Key 不存在或为空');
    }
    return [
      {
        id: hit.id,
        key: hit.key.trim(),
        label: keyDisplayLabel(hit, idx),
        isKeyless: false,
        cooling: false,
      },
    ];
  }

  if (allKeys.length === 0) {
    return [{ id: '__nokey__', key: '', label: '无 Key', isKeyless: true, cooling: false }];
  }

  const enabledPairs = allKeys
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => entry.enabled && !!entry.key.trim());

  if (enabledPairs.length === 0) {
    throw new ModelError('该供应商的所有 API Key 均已手动关闭，请在「模型服务」设置中开启至少一个 Key');
  }

  const failover = getProviderFailover(provider);
  const activeIdx = provider.activeKeyId
    ? enabledPairs.findIndex(({ entry }) => entry.id === provider.activeKeyId)
    : -1;
  const start = activeIdx >= 0 ? activeIdx : 0;

  if (!failover.enabled) {
    const chosen = enabledPairs[start];
    return [
      {
        id: chosen.entry.id,
        key: chosen.entry.key.trim(),
        label: keyDisplayLabel(chosen.entry, chosen.idx),
        isKeyless: false,
        cooling: pool.isCooling(provider.id, chosen.entry.id),
      },
    ];
  }

  // 从当前激活 Key 开始环形排列全部启用 Key
  const rotated = [...enabledPairs.slice(start), ...enabledPairs.slice(0, start)];
  const healthy: PlannedKeyCandidate[] = [];
  const cooling: Array<{ cand: PlannedKeyCandidate; until: number }> = [];

  for (const { entry, idx } of rotated) {
    const rem = pool.remainingCooldownMs(provider.id, entry.id);
    const cand: PlannedKeyCandidate = {
      id: entry.id,
      key: entry.key.trim(),
      label: keyDisplayLabel(entry, idx),
      isKeyless: false,
      cooling: rem > 0,
    };
    if (rem > 0) {
      const st = pool.getHealth(provider.id, entry.id);
      cooling.push({ cand, until: st?.cooldownUntil ?? Number.MAX_SAFE_INTEGER });
    } else {
      healthy.push(cand);
    }
  }

  cooling.sort((a, b) => a.until - b.until);
  return [...healthy, ...cooling.map((x) => x.cand)];
}

/**
 * 通用多 Key 自动切换执行器：包裹任意基于 Provider API Key 的异步请求。
 */
export async function runWithKeyFailover<T>(
  provider: Provider,
  execute: (cand: PlannedKeyCandidate) => Promise<T>,
  opts: RunWithKeyFailoverOptions = {},
): Promise<T> {
  const pool = opts.pool ?? providerKeyPool;
  const failover = getProviderFailover(provider);
  const candidates = planKeyCandidates(provider, pool, opts.pinKeyId);
  const statusSet = new Set(failover.statusCodes);

  let triedCount = 0;
  const triedStatuses: number[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    if (opts.signal?.aborted) {
      throw new BridgeError('aborted', '已取消');
    }
    triedCount++;
    try {
      const result = await execute(cand);
      if (!cand.isKeyless) {
        pool.noteSuccess(provider.id, cand.id);
        const switched = !opts.pinKeyId && provider.activeKeyId !== cand.id;
        opts.onSuccess?.({
          providerId: provider.id,
          keyId: cand.id,
          label: cand.label,
          switched,
        });
      }
      return result;
    } catch (err) {
      if (isAbortLikeError(err, opts.signal)) {
        throw err;
      }
      // 已经产生流式输出后，严禁换 Key 重试，避免回答重复拼接
      if (opts.hasStartedOutput?.()) {
        throw err;
      }
      const status = extractHttpStatus(err);
      const matchedStatus = status !== null && statusSet.has(status);
      if (status !== null) triedStatuses.push(status);

      if (!cand.isKeyless && matchedStatus && status !== null) {
        const msg = err instanceof Error ? err.message : String(err);
        pool.noteFailure(provider.id, cand.id, status, msg);
      }

      const canSwitch =
        !opts.pinKeyId &&
        !cand.isKeyless &&
        failover.enabled &&
        matchedStatus &&
        status !== null &&
        i + 1 < candidates.length;

      if (canSwitch) {
        const next = candidates[i + 1];
        opts.onSwitch?.({
          providerId: provider.id,
          fromKeyId: cand.id,
          fromLabel: cand.label,
          toKeyId: next.id,
          toLabel: next.label,
          status,
        });
        continue;
      }

      if (triedCount > 1 && err instanceof ModelError) {
        const summary = triedStatuses.length ? triedStatuses.join('/') : '异常';
        throw new ModelError(
          `${err.message}（已尝试 ${triedCount} 个 Key，响应码：${summary}）`,
          err.status,
          err.body,
        );
      }
      throw err;
    }
  }

  throw new ModelError('没有可用的 API Key');
}
