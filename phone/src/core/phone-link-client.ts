/**
 * Polaris Link v1 反向手机能力客户端（W2-P2）：
 * - 独立模块（不耦合 controller.ts）；
 * - 严格安全底线：Phone LocalServer 永远仅监听 127.0.0.1，本模块在用户**显式开启开关**后
 *   主动外连已配对的 Desktop (`/api/phone-link/*`) 或 Lite (`/api/phone/*`)；
 * - 首批受控暴露 5 项手机原生能力：phone_screenshot / phone_act / phone_notifications / phone_clipboard / phone_notify；
 * - 关闭开关立即停止轮询并上报 consent { allow: false } 撤销远控授权。
 */
import type { RelayRequest } from './bridge.ts';

export const PHONE_LINK_CAPABILITIES = [
  'phone_screenshot',
  'phone_act',
  'phone_notifications',
  'phone_clipboard',
  'phone_notify',
] as const;

export type PhoneLinkAction = (typeof PHONE_LINK_CAPABILITIES)[number];

export interface PhoneLinkHostTarget {
  baseUrl: string;
  token: string;
  hostType: 'desktop' | 'lite' | 'companion';
  deviceId: string;
  deviceName?: string;
}

export interface PhoneLinkCommand {
  commandId: string;
  action: string;
  payload: Record<string, unknown>;
}

export type PhoneLinkExecutor = (
  action: PhoneLinkAction,
  payload: Record<string, unknown>,
) => Promise<{ ok: boolean; data?: unknown; error?: string }>;

export interface PhoneLinkStatus {
  connected: boolean;
  consented: boolean;
  hostUrl: string;
  lastError: string | null;
  lastPollAt: number;
}

type RelayFn = (req: RelayRequest) => Promise<Response>;

function endpointPrefix(hostType: PhoneLinkHostTarget['hostType']): string {
  return hostType === 'lite' ? '/api/phone' : '/api/phone-link';
}

export function createPhoneLinkClient(opts: {
  relay: RelayFn;
  execute: PhoneLinkExecutor;
  pollIntervalMs?: number;
  onStatus?: (status: PhoneLinkStatus) => void;
}) {
  const pollIntervalMs = Math.max(1000, opts.pollIntervalMs ?? 3000);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let target: PhoneLinkHostTarget | null = null;
  let status: PhoneLinkStatus = {
    connected: false,
    consented: false,
    hostUrl: '',
    lastError: null,
    lastPollAt: 0,
  };

  function emit(patch: Partial<PhoneLinkStatus>) {
    status = { ...status, ...patch };
    opts.onStatus?.(status);
  }

  async function postJson(t: PhoneLinkHostTarget, subPath: string, body: unknown): Promise<Response> {
    const url = `${t.baseUrl.replace(/\/+$/, '')}${endpointPrefix(t.hostType)}${subPath}`;
    return opts.relay({
      url,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${t.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      timeoutMs: 12_000,
    });
  }

  async function getJson(t: PhoneLinkHostTarget, subPath: string): Promise<Response> {
    const url = `${t.baseUrl.replace(/\/+$/, '')}${endpointPrefix(t.hostType)}${subPath}`;
    return opts.relay({
      url,
      method: 'GET',
      headers: { Authorization: `Bearer ${t.token}` },
      timeoutMs: 12_000,
    });
  }

  async function handleCommand(t: PhoneLinkHostTarget, cmd: PhoneLinkCommand): Promise<void> {
    if (!PHONE_LINK_CAPABILITIES.includes(cmd.action as PhoneLinkAction)) {
      await postJson(t, '/result', {
        deviceId: t.deviceId,
        commandId: cmd.commandId,
        ok: false,
        error: `Unsupported phone action: ${cmd.action}`,
      }).catch(() => {});
      return;
    }
    try {
      const result = await opts.execute(cmd.action as PhoneLinkAction, cmd.payload ?? {});
      await postJson(t, '/result', {
        deviceId: t.deviceId,
        commandId: cmd.commandId,
        ok: result.ok,
        data: result.data,
        error: result.error,
      }).catch(() => {});
    } catch (e) {
      await postJson(t, '/result', {
        deviceId: t.deviceId,
        commandId: cmd.commandId,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      }).catch(() => {});
    }
  }

  async function pollOnce(): Promise<void> {
    const t = target;
    if (!running || !t) return;
    try {
      const res = await getJson(t, `/poll?deviceId=${encodeURIComponent(t.deviceId)}`);
      if (!res.ok) {
        emit({ connected: false, lastError: `HTTP ${res.status}` });
        return;
      }
      const data = (await res.json().catch(() => null)) as
        | { registered?: boolean; commands?: PhoneLinkCommand[] }
        | null;
      emit({
        connected: Boolean(data?.registered),
        consented: Boolean(data?.registered),
        lastError: null,
        lastPollAt: Date.now(),
      });
      if (Array.isArray(data?.commands) && data.commands.length > 0) {
        for (const cmd of data.commands) {
          if (!running) break;
          await handleCommand(t, cmd);
        }
      }
    } catch (e) {
      emit({ connected: false, lastError: e instanceof Error ? e.message : String(e) });
    }
  }

  function scheduleNext() {
    if (!running) return;
    timer = setTimeout(() => {
      void pollOnce().finally(scheduleNext);
    }, pollIntervalMs);
  }

  return {
    getStatus: () => status,
    async start(nextTarget: PhoneLinkHostTarget): Promise<void> {
      this.stop(false);
      target = nextTarget;
      running = true;
      emit({ hostUrl: nextTarget.baseUrl, lastError: null });

      const cRes = await postJson(nextTarget, '/consent', {
        deviceId: nextTarget.deviceId,
        allow: true,
        name: nextTarget.deviceName || 'Polaris Phone',
        kind: 'phone',
      });
      if (!cRes.ok) {
        running = false;
        emit({ connected: false, consented: false, lastError: `Consent failed: HTTP ${cRes.status}` });
        throw new Error(`Consent failed: HTTP ${cRes.status}`);
      }
      const rRes = await postJson(nextTarget, '/register', {
        deviceId: nextTarget.deviceId,
        name: nextTarget.deviceName || 'Polaris Phone',
        kind: 'phone',
        capabilities: [...PHONE_LINK_CAPABILITIES],
      });
      if (!rRes.ok) {
        running = false;
        emit({ connected: false, consented: false, lastError: `Register failed: HTTP ${rRes.status}` });
        throw new Error(`Register failed: HTTP ${rRes.status}`);
      }
      emit({ connected: true, consented: true, lastError: null, lastPollAt: Date.now() });
      await pollOnce();
      scheduleNext();
    },
    async stop(revokeConsent = true): Promise<void> {
      running = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      const prev = target;
      target = null;
      emit({ connected: false, consented: false, hostUrl: '', lastError: null });
      if (revokeConsent && prev) {
        await postJson(prev, '/consent', {
          deviceId: prev.deviceId,
          allow: false,
          kind: 'phone',
        }).catch(() => {});
      }
    },
    pollOnce,
  };
}
