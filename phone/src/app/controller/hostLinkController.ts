/**
 * 多主机连接与 Polaris Link 子控制器（W5-P1）：
 * 承载多主机增删切、6 位配对码换票与反向手机能力开关，
 * 避免新跨端功能继续堆进 `phone/src/app/controller.ts`。
 */
import type { HostProfile } from '../../core/settings.ts';
import { pairWithCode } from '../../core/computer.ts';
import {
  createPhoneLinkClient,
  type PhoneLinkExecutor,
  type PhoneLinkStatus,
} from '../../core/phone-link-client.ts';
import type { ControllerHostContext } from './hostContext.ts';

export function createHostLinkController(
  host: ControllerHostContext,
  opts: {
    deviceId: string;
    executePhoneAction: PhoneLinkExecutor;
    onLinkStatus?: (st: PhoneLinkStatus) => void;
  },
) {
  const linkClient = createPhoneLinkClient({
    relay: (req) => host.relay(req),
    execute: opts.executePhoneAction,
    onStatus: opts.onLinkStatus,
  });

  function listHosts(): HostProfile[] {
    return host.getSettings().computer.hosts ?? [];
  }

  function selectHost(hostId: string): boolean {
    const cur = host.getSettings().computer;
    const target = (cur.hosts ?? []).find((h) => h.id === hostId);
    if (!target) return false;
    host.updateSettings({
      computer: {
        ...cur,
        activeHostId: target.id,
        baseUrl: target.baseUrl,
        token: target.token,
        hostType: target.hostType,
        apiBase: target.apiBase,
        name: target.name,
        askFirst: target.askFirst,
        workspaces: target.workspaces,
        defaultWorkspace: target.defaultWorkspace,
        allowPhoneLink: target.allowPhoneLink ?? false,
      },
    });
    void host.refreshCaps();
    return true;
  }

  function removeHost(hostId: string): boolean {
    const cur = host.getSettings().computer;
    const prev = cur.hosts ?? [];
    const next = prev.filter((h) => h.id !== hostId);
    if (next.length === prev.length) return false;
    const active = next.find((h) => h.id === cur.activeHostId) ?? next[0];
    host.updateSettings({
      computer: {
        ...cur,
        hosts: next,
        activeHostId: active?.id ?? '',
        baseUrl: active?.baseUrl ?? '',
        token: active?.token ?? '',
        hostType: active?.hostType ?? 'companion',
        apiBase: active?.apiBase ?? '/api',
        name: active?.name ?? '',
      },
    });
    return true;
  }

  async function pairHost(baseUrl: string, code: string): Promise<HostProfile> {
    const cleanUrl = /^https?:\/\//i.test(baseUrl.trim()) ? baseUrl.trim() : `http://${baseUrl.trim()}`;
    const res = await pairWithCode(cleanUrl, code, (req) => host.relay(req));
    const cur = host.getSettings().computer;
    const profile: HostProfile = {
      id: res.deviceId || `host-${Date.now().toString(36)}`,
      name: res.info?.name || cleanUrl,
      hostType: res.hostType,
      baseUrl: cleanUrl,
      token: res.token,
      apiBase: res.apiBase,
      askFirst: cur.askFirst,
      workspaces: {},
      defaultWorkspace: '',
      allowPhoneLink: false,
    };
    const hosts = [...(cur.hosts ?? []).filter((h) => h.baseUrl !== cleanUrl), profile];
    host.updateSettings({
      computer: {
        ...cur,
        baseUrl: profile.baseUrl,
        token: profile.token,
        hostType: profile.hostType,
        apiBase: profile.apiBase,
        name: profile.name,
        hosts,
        activeHostId: profile.id,
      },
    });
    host.toast(`已配对主机：${profile.name}`, 'info');
    void host.refreshCaps();
    return profile;
  }

  async function setPhoneLinkEnabled(enabled: boolean): Promise<void> {
    const cur = host.getSettings().computer;
    const hostType = cur.hostType ?? 'companion';
    if (!enabled) {
      await linkClient.stop(true);
      host.updateSettings({ computer: { ...cur, allowPhoneLink: false } });
      return;
    }
    if (!cur.baseUrl || !cur.token) {
      throw new Error('请先配对 Desktop 或 Lite 主机');
    }
    if (hostType === 'companion') {
      throw new Error('独立 companion.mjs 不支持反向手机能力，请配对 Desktop 或 Lite');
    }
    await linkClient.start({
      baseUrl: cur.baseUrl,
      token: cur.token,
      hostType,
      deviceId: opts.deviceId,
      deviceName: 'Polaris Phone',
    });
    host.updateSettings({ computer: { ...cur, allowPhoneLink: true } });
  }

  return {
    listHosts,
    selectHost,
    removeHost,
    pairHost,
    setPhoneLinkEnabled,
    getPhoneLinkStatus: () => linkClient.getStatus(),
    stopPhoneLink: (revoke = true) => linkClient.stop(revoke),
  };
}
