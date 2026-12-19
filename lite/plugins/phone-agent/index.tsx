/**
 * phone-agent 插件：AI 工具（cap.tool.phone）+ 手机端点（docs/mobile-app-plan.md §9）。
 *
 * 双角色（同一个浏览器页面里同时生效）：
 * 1. **门面**（桌面/任何设备都有效）：向 agent-loop 注册 cap.tool.phone 工具
 *    （describe 协议），AI 调 exec → POST /api/phone/command → 服务端把指令下发到
 *    目标手机的 SSE 流 → 等结果回传。本插件在桌面浏览器上只是「转发台」。
 * 2. **端点**（手机上）：SSE 连接 /api/phone/events 挂在服务端上，收 command 事件
 *    → 本地执行器（clipboard/notify/files…）→ POST /api/phone/result 回传。
 *
 * 同意模型：首连时服务端回 CONSENT_REQUIRED → UI 出一行确认
 * 「允许这台电脑的 AI 访问本手机」（默认拒绝）→ POST consent { allow:true } 登记。
 * 撤销入口在面板（随时可以「取消允许」把设备除名，AI 立刻不可见）。
 *
 * 能力如实标注：PWA 拿不到系统截屏/后台常驻（iOS 冻结后 SSE 断即离线），
 * describe 里写明，AI 调不到的能力返回结构化降级而不是假装成功。
 */
import { copyText } from '../shared/copyText';
import { useEffect, useState } from 'react';
import type { CapabilityHandler, LitePlugin, SlotHostApi } from '@sdk';
import './panel.css';

/** 本机支持的执行器（能力清单，注册时上报；平台差异如实声明） */
type Executor = (payload: Record<string, unknown>) => Promise<unknown>;

/**
 * 经安卓壳原生桥读剪贴板（APK ≥ 0.3.3）。返回 null = 桥不存在 / 未授权给本页 / 暂不可用。
 *
 * 背景（2026-12-06 实测）：安卓 WebView 对 navigator.clipboard.readText() 没有
 * 「clipboard-read」授权界面，壳层也没有任何剪贴板授权路径 → 恒为 "Read permission denied"；
 * 且 AI 远程下发的指令没有用户手势。网页 API 无解，只能由原生 ClipboardManager 代读。
 * 安全：桥对象对 WebView 内所有 frame 可见，壳侧用「主框架专属令牌」把关（见 MainActivity）。
 */
function readClipboardNatively(): string | null {
  try {
    const g = globalThis as unknown as {
      PolarisNative?: { readClipboard?: (token: unknown) => string | null };
      __pliteNativeToken?: string;
    };
    if (!g.PolarisNative || typeof g.PolarisNative.readClipboard !== 'function') return null;
    if (!g.__pliteNativeToken) return null;
    const text = g.PolarisNative.readClipboard(g.__pliteNativeToken);
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
}

/** 经安卓壳原生桥写剪贴板（APK ≥ 0.3.5）。返回 false = 桥不可用/未授权/失败。 */
function writeClipboardNatively(text: string): boolean {
  try {
    const g = globalThis as unknown as {
      PolarisNative?: { writeClipboard?: (token: unknown, text: string) => string | null };
      __pliteNativeToken?: string;
    };
    if (!g.PolarisNative || typeof g.PolarisNative.writeClipboard !== 'function') return false;
    if (!g.__pliteNativeToken) return false;
    return g.PolarisNative.writeClipboard(g.__pliteNativeToken, text) === 'ok';
  } catch {
    return false;
  }
}

/**
 * 经安卓壳能力包 dispatch 统一入口调用原生能力（APK ≥ 0.4.0）。
 * 壳侧返回统一 JSON：{"ok":true,"data":...} / {"ok":false,"code":"...","error":"..."}。
 * 桥不可用（旧 APK / 浏览器）返回 null——调用方走各自的网页 API 兜底。
 */
function nativeDispatch(method: string, args?: Record<string, unknown>): {
  ok: boolean; data?: unknown; code?: string; error?: string;
} | null {
  try {
    const g = globalThis as unknown as {
      PolarisNative?: { dispatch?: (token: unknown, method: string, argsJson: string) => string | null };
      __pliteNativeToken?: string;
    };
    if (!g.PolarisNative || typeof g.PolarisNative.dispatch !== 'function') return null;
    if (!g.__pliteNativeToken) return null;
    const raw = g.PolarisNative.dispatch(
      g.__pliteNativeToken, method, JSON.stringify(args ?? {}));
    if (typeof raw !== 'string' || !raw) return null;
    return JSON.parse(raw) as { ok: boolean; data?: unknown; code?: string; error?: string };
  } catch {
    return null;
  }
}

const EXECUTORS: Record<string, Executor> = {
  'clipboard.read': async () => {
    // 原生桥优先；拿不到（旧 APK / 浏览器 / 未授权）再退回网页 API
    const nativeText = readClipboardNatively();
    if (nativeText !== null) return { ok: true, data: nativeText };
    // Web 剪贴板读取要求页面聚焦（iOS 还要点授权弹窗）——不满足时结构化降级
    // Web 剪贴板读取要求页面聚焦（iOS 还要点授权弹窗）——不满足时结构化降级
    if (!navigator.clipboard?.readText) {
      return { ok: false, error: '此浏览器不支持剪贴板读取（需要 HTTPS 或较新浏览器）' };
    }
    try {
      const text = await navigator.clipboard.readText();
      return { ok: true, data: text };
    } catch (e) {
      return {
        ok: false,
        error: `剪贴板读取被拒绝：${e instanceof Error ? e.message : String(e)}。` +
          '安卓 WebView 的网页剪贴板读取需要 APK ≥ 0.3.3（原生桥代读）；浏览器访问则需用户手势。',
      };
    }
  },
  'clipboard.write': async (p) => {
    const text = String(p?.text ?? '');
    if (!text) return { ok: false, error: 'text required' };
    // 原生桥优先（APK ≥ 0.3.5）：Android 15/16 无用户手势连 execCommand('copy')
    // 都拒，网页侧无解，只能 ClipboardManager 代写；桥不可用再退回 copyText
    const nativeOk = writeClipboardNatively(text);
    if (nativeOk) return { ok: true, data: 'written' };
    // Android WebView/明文 http 源无异步 Clipboard API：execCommand 兜底
    if (await copyText(text)) return { ok: true, data: 'written' };
    return { ok: false, error: '剪贴板写入被拒绝' };
  },
  notify: async (p) => {
    const title = String(p?.title ?? 'Polaris');
    const body = String(p?.body ?? '');
    // 手机 WebView 里 Notification API/权限基本拿不到：优先走宿主应用内通知
    // （toast + 通知中心），失败再退回系统通知，都不行就结构化报错。
    try {
      if (hostApiRef) {
        const r = await hostApiRef.dispatch({
          target: 'cap.ui.notify',
          action: 'notify',
          payload: { title, body, level: 'info', source: 'phone-agent' },
        });
        if (r?.ok) return { ok: true, data: 'notified via app' };
      }
    } catch { /* 宿主暂无通知能力 → 落到系统通知 */ }
    if (!('Notification' in window)) return { ok: false, error: '此环境不支持通知' };
    let perm = Notification.permission;
    if (perm === 'default') perm = await Notification.requestPermission();
    if (perm !== 'granted') return { ok: false, error: `通知权限：${perm}` };
    new Notification(title, { body });
    return { ok: true, data: 'notified' };
  },
  'page.snap': async () => {
    // 当前页面文本摘要（手机端点导航到的页面；宿主应用自身 DOM 也有意义——如会话列表）
    const text = document.body?.innerText ?? '';
    const clipped = text.length > 8000 ? text.slice(0, 8000) + '…[truncated]' : text;
    return { ok: true, data: clipped, meta: { url: window.location.href } };
  },
  location: async () => {
    // 0.4.3：原生桥定位优先（系统 LocationManager 直读，不依赖 WebView 授权链——
    // 网页 Geolocation 授权会丢且不再弹窗，2026-12-06 实测）。旧壳/浏览器走网页兜底。
    const r = nativeDispatch('location');
    if (r?.ok) return { ok: true, data: r.data, via: 'native', meta: { url: window.location.href } };
    // 浏览器 Geolocation API（需安全上下文：HTTPS 或 localhost；HTTP 局域网源会被浏览器直接拒绝）
    if (!('geolocation' in navigator)) {
      return { ok: false, error: r ? `原生定位失败：${r.error ?? r.code}` : '此环境不支持定位（无 geolocation API）' };
    }
    if (!window.isSecureContext) {
      return {
        ok: false,
        error: `定位需要安全上下文（HTTPS/localhost），当前源 ${window.location.origin} 不满足。APK 壳源可用；浏览器访问需走 https 或 localhost。`,
      };
    }
    const pos = await new Promise<GeolocationPosition | null>((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (p) => resolve(p),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 15_000, maximumAge: 30_000 },
      );
    });
    if (!pos) {
      // 网页链路也失败：优先报原生桥的具体原因（如无权限），否则报网页侧被拒
      return { ok: false, error: r ? `原生定位失败：${r.error ?? r.code}（网页定位也被拒）` : '定位失败：被拒绝或超时（需在手机上允许定位权限）' };
    }
    const c = pos.coords;
    return {
      ok: true,
      data: {
        latitude: c.latitude,
        longitude: c.longitude,
        accuracy: c.accuracy,
        altitude: c.altitude,
        speed: c.speed,
        heading: c.heading,
        at: pos.timestamp,
      },
      via: 'web',
      meta: { url: window.location.href },
    };
  },
  // ---- 无障碍读屏（0.4.4 一期 MVP）：读任意应用的界面元素树 ----
  // 原理：壳里 PolarisAccessService（系统级无障碍服务）缓存当前活动窗口元素树，
  // AI 调本动作 → dispatch 到原生 → 服务遍历输出 JSON（文本/按钮/ID/坐标）。
  // 前提：用户已在系统设置-无障碍打开 Polaris Lite 服务（一次授权长期有效）。
  // 未开授权时返回明确提示（no-service），让 AI 引导用户去开。
  'screen.read': async (p) => {
    const maxNodes = Number(p?.maxNodes) > 0 ? Math.min(Number(p.maxNodes), 4000) : 1200;
    const r = nativeDispatch('screen.read', { maxNodes });
    if (r?.ok) {
      const d = r.data ?? {};
      return {
        ok: true,
        data: d,
        via: 'native',
        meta: { url: window.location.href },
      };
    }
    return {
      ok: false,
      error: r
        ? `读屏失败：${r.error ?? r.code}`
        : '此环境不支持无障碍读屏（需 APK ≥ 0.4.4 且在手机设置-无障碍里打开 Polaris Lite 服务）',
    };
  },
  // ---- 能力包（0.4.0 方案 A）：dispatch 桥优先，旧壳/浏览器走网页兜底 ----
  'device.info': async () => {
    const r = nativeDispatch('device.info');
    if (r?.ok) return { ok: true, data: r.data, via: 'native' };
    // 网页兜底：能拿多少给多少
    return {
      ok: true,
      via: 'web',
      data: {
        platform: navigator.platform,
        userAgent: navigator.userAgent,
        language: navigator.language,
        screen: `${screen.width}x${screen.height}`,
        dpr: window.devicePixelRatio,
        standalone: window.matchMedia('(display-mode: standalone)').matches,
      },
    };
  },
  battery: async () => {
    const r = nativeDispatch('battery');
    if (r?.ok) return { ok: true, data: r.data, via: 'native' };
    const nav = navigator as Navigator & {
      getBattery?: () => Promise<{ level: number; charging: boolean }>;
    };
    if (nav.getBattery) {
      const b = await nav.getBattery();
      return { ok: true, data: { level: Math.round(b.level * 100), charging: b.charging }, via: 'web' };
    }
    return { ok: false, error: '此环境不支持电池信息（旧 APK 或浏览器无 Battery API）' };
  },
  network: async () => {
    const r = nativeDispatch('network');
    if (r?.ok) return { ok: true, data: r.data, via: 'native' };
    const conn = (navigator as Navigator & { connection?: { effectiveType?: string; type?: string } }).connection;
    return {
      ok: true,
      via: 'web',
      data: { online: navigator.onLine, effectiveType: conn?.effectiveType ?? 'unknown' },
    };
  },
  'screen.state': async () => {
    const r = nativeDispatch('screen.state');
    if (r?.ok) return { ok: true, data: r.data, via: 'native' };
    return {
      ok: true,
      via: 'web',
      data: { visible: document.visibilityState === 'visible' },
    };
  },
  vibrate: async (p) => {
    const ms = Math.max(0, Math.min(5000, Number(p?.ms ?? 200)));
    const r = nativeDispatch('vibrate', { ms });
    if (r?.ok) return { ok: true, data: 'vibrated', via: 'native' };
    if (typeof navigator.vibrate === 'function' && navigator.vibrate(ms)) {
      // WebView 的 Vibration API 常被国产 ROM 静默吞（返回 true 但无震感）→ 标记弱成功，
      // 观测期（2026-12-06）据此分辨真假生效，面板显示黄色而非绿色
      return { ok: true, data: 'vibrated', via: 'web', weak: true };
    }
    return { ok: false, error: '此环境不支持震动（旧 APK 且浏览器无 Vibration API）' };
  },
  toast: async (p) => {
    const text = String(p?.text ?? '');
    if (!text) return { ok: false, error: 'text required' };
    const r = nativeDispatch('toast', { text });
    if (r?.ok) return { ok: true, data: 'toasted', via: 'native' };
    // 网页兜底：宿主应用内通知（并非系统 Toast）→ 标记弱成功，语义如实
    try {
      if (hostApiRef) {
        const rr = await hostApiRef.dispatch({
          target: 'cap.ui.notify',
          action: 'notify',
          payload: { title: text, body: '', level: 'info', source: 'phone-agent' },
        });
        if (rr?.ok) return { ok: true, data: 'toasted', via: 'web', weak: true };
      }
    } catch { /* 落到失败 */ }
    return { ok: false, error: '此环境不支持 Toast' };
  },
  'open.url': async (p) => {
    const url = String(p?.url ?? '');
    if (!url) return { ok: false, error: 'url required' };
    const r = nativeDispatch('openUrl', { url });
    if (r?.ok) return { ok: true, data: 'opened', via: 'native' };
    // 网页兜底：window.open（浏览器/旧 APK）
    window.open(url, '_blank');
    return { ok: true, data: 'opened', via: 'web' };
  },
  share: async (p) => {
    const text = String(p?.text ?? '');
    const title = String(p?.title ?? '');
    const url = String(p?.url ?? '');
    if (!text && !url) return { ok: false, error: 'text 或 url 至少一项' };
    const nav = navigator as Navigator & {
      share?: (d: { title?: string; text?: string; url?: string }) => Promise<void>;
    };
    if (nav.share) {
      try {
        await nav.share({ title: title || undefined, text: text || undefined, url: url || undefined });
        return { ok: true, data: 'shared', via: 'web' };
      } catch {
        return { ok: false, error: '分享被取消或失败' };
      }
    }
    return { ok: false, error: '此环境不支持系统分享（无 Web Share API）' };
  },
  // ---- 0.4.1：闹钟/倒计时（原生语义封装，MIUI 上 SKIP_UI 或受限则如实报错） ----
  'alarm.set': async (p) => {
    const hour = Number(p?.hour);
    const minute = Number(p?.minute ?? 0);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return { ok: false, error: 'hour 需要 0-23 的整数' };
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) return { ok: false, error: 'minute 需要 0-59 的整数' };
    const r = nativeDispatch('setAlarm', { hour, minute, label: String(p?.label ?? 'Polaris') });
    if (r?.ok) return { ok: true, data: 'alarm-set', via: 'native' };
    if (r) return { ok: false, error: `闹钟创建失败：${r.error ?? r.code}` };
    return { ok: false, error: '此环境不支持设闹钟（需要 APK ≥ 0.4.1 的原生桥）' };
  },
  'timer.set': async (p) => {
    const seconds = Number(p?.seconds);
    if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 86400) {
      return { ok: false, error: 'seconds 需要 1-86400 的整数（秒）' };
    }
    const r = nativeDispatch('setTimer', { seconds, label: String(p?.label ?? 'Polaris') });
    if (r?.ok) return { ok: true, data: 'timer-set', via: 'native' };
    if (r) return { ok: false, error: `倒计时创建失败：${r.error ?? r.code}` };
    return { ok: false, error: '此环境不支持倒计时（需要 APK ≥ 0.4.1 的原生桥）' };
  },
  // ---- 0.4.2：Intent action 白名单热更（存 localStorage + 推桥；壳 ≥ 0.4.2 支持） ----
  'allowlist.set': async (p) => {
    const raw = p?.actions;
    const list = Array.isArray(raw) ? raw.map(String) : [];
    if (!list.length) return { ok: false, error: 'actions 需要非空数组' };
    if (list.length > 256) return { ok: false, error: 'actions 超过 256 上限' };
    const bad = list.find((a) => !a || a.length > 128);
    if (bad) return { ok: false, error: `非法 action：${bad}` };
    try { localStorage.setItem('plite.intentAllowlist', JSON.stringify(list)); } catch { /* 忽略存储失败 */ }
    const r = nativeDispatch('setActionAllowlist', { actions: list });
    if (r?.ok) return { ok: true, data: `白名单已热更（${list.length} 项，桥已生效）`, via: 'native' };
    return { ok: true, data: `白名单已存（${list.length} 项），桥暂不可用（需 APK ≥ 0.4.2），下次启动仍会推送给桥`, weak: true, via: 'local' };
  },
  'allowlist.get': async () => {
    let list: string[] = [];
    try { list = JSON.parse(localStorage.getItem('plite.intentAllowlist') ?? '[]'); } catch { list = []; }
    return { ok: true, data: { count: list.length, actions: list, source: list.length ? 'hot-update' : 'shell-default' } };
  },
  // ---- 0.4.1：受控通用 Intent 转发（action 白名单在壳侧，新 Intent 能力 = 纯热更） ----
  'intent.send': async (p) => {
    const action = String(p?.action_ ?? p?.action ?? '');
    if (!action) return { ok: false, error: 'action required' };
    const payload: Record<string, unknown> = { action };
    if (p?.dataUri) payload.dataUri = String(p.dataUri);
    if (p?.extras && typeof p.extras === 'object') payload.extras = p.extras;
    const r = nativeDispatch('sendIntent', payload);
    if (r?.ok) return { ok: true, data: 'sent', via: 'native' };
    if (r) return { ok: false, error: `Intent 被拒：${r.error ?? r.code}` };
    return { ok: false, error: '此环境不支持 Intent 转发（需要 APK ≥ 0.4.1 的原生桥）' };
  },
};

const DECLARED_CAPS = () => Object.keys(EXECUTORS);

/** 自检执行器：逐项跑真实能力，返回结构化 pass/fail（AI 可自验 / 面板可手点） */
const DIAGNOSE_EXECUTOR = async () => {
  const items: Array<{ name: string; ok: boolean; detail: string; ms: number; via?: string; weak?: boolean }> = [];
  const run = async (name: string, fn: () => Promise<unknown>) => {
    const t0 = Date.now();
    try {
      const r = (await fn()) as { ok?: boolean; error?: string; data?: unknown; via?: string; weak?: boolean };
      const ms = Date.now() - t0;
      const ok = r?.ok === true;
      let detail = '';
      if (ok) {
        const d = r.data;
        detail = typeof d === 'string' ? (d.length > 60 ? d.slice(0, 60) + '…' : d) : JSON.stringify(d ?? '');
        if (detail.length > 80) detail = detail.slice(0, 80) + '…';
      } else {
        detail = String(r?.error ?? '失败');
        if (detail.length > 80) detail = detail.slice(0, 80) + '…';
      }
      items.push({ name, ok, detail, ms, via: r?.via, weak: r?.weak === true ? true : undefined });
    } catch (e) {
      items.push({ name, ok: false, detail: String(e instanceof Error ? e.message : e).slice(0, 80), ms: Date.now() - t0 });
    }
  };
  // 环境信息（不算 pass/fail 项，供诊断上下文）
  const env = {
    url: window.location.href,
    userAgent: navigator.userAgent.slice(0, 120),
    secureContext: window.isSecureContext,
    standalone: window.matchMedia?.('(display-mode: standalone)').matches === true || (navigator as { standalone?: boolean }).standalone === true,
    online: navigator.onLine,
  };
  // 逐项真测（写→读闭环最有说服力：写入随机串再读回比对）
  const probe = `polaris-diagnose-${Date.now().toString(36)}`;
  await run('clipboard.write', () => EXECUTORS['clipboard.write']({ text: probe }));
  await run('clipboard.read', () => EXECUTORS['clipboard.read']({}));
  const readItem = items.find((i) => i.name === 'clipboard.read');
  if (readItem?.ok && !String(readItem.detail).includes(probe)) {
    readItem.ok = false;
    readItem.detail = `读回内容与写入不符（期望含 ${probe}）`;
  }
  await run('notify', () => EXECUTORS.notify({ title: '自检通知', body: `诊断探针 ${probe}——收到即通知链路正常` }));
  await run('page.snap', () => EXECUTORS['page.snap']({}));
  await run('location', () => EXECUTORS.location({}));
  await run('device.info', () => EXECUTORS['device.info']({}));
  await run('battery', () => EXECUTORS.battery({}));
  await run('network', () => EXECUTORS.network({}));
  await run('screen.state', () => EXECUTORS['screen.state']({}));
  await run('vibrate', () => EXECUTORS.vibrate({ ms: 150 }));
  await run('toast', () => EXECUTORS.toast({ text: `自检探针 ${probe}` }));
  await run('alarm.set', () => EXECUTORS['alarm.set']({ hour: 7, minute: 0, label: `Polaris自检闹钟探针` }));
  const pass = items.filter((i) => i.ok).length;
  const weakCount = items.filter((i) => i.ok && i.weak).length;
  const summary = `${pass}/${items.length} 项通过（写读闭环校验了剪贴板真实性）` +
    (weakCount ? `，其中 ${weakCount} 项为弱成功（网页兜底，效果未验证）` : '');
  return { ok: true, data: { env, items, summary } };
};
EXECUTORS.diagnose = DIAGNOSE_EXECUTOR;

/** describe 协议：工具描述（进 agent-loop 的 tools 数组） */
const DESCRIPTOR = {
  cap: 'cap.tool.phone',
  name: 'phone',
  description:
    '访问用户的手机端点：读/写手机剪贴板、发通知、抓页面文本、GPS定位、震动、设备/电池/网络/屏幕状态、打开外链、系统分享等。' +
    '手机必须在线（App 处于打开状态）且用户已在手机上确认允许访问；离线或未确认会返回明确错误，' +
    '请把错误转述给用户而不是重试。系统截屏/读相册受平台限制暂不可用。定位（location）返回经纬度：' +
    '需手机上弹窗允许定位权限；若返回「需安全上下文」错误，说明手机是用浏览器走 http 访问的，' +
    '建议用户改用 App（https 壳源）即可定位。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [...DECLARED_CAPS()],
        description: '能力动作：clipboard.read（读手机剪贴板）/ clipboard.write（写手机剪贴板，参数 text）/ notify（发手机通知，参数 title/body）/ page.snap（手机当前页面文本）/ location（手机GPS定位，返回经纬度）/ screen.read（无障碍读屏：读手机当前打开的任意应用的界面元素树——文本/按钮/ID/坐标。需手机已在系统设置-无障碍里开启 Polaris Lite 服务；未开启返回 no-service 提示，让用户去开启即可。适用场景：读系统时钟的闹钟列表、读其他 App 页面文字。返回元素含 text/desc/clickable/id/cls/rect/d（深度），maxNodes 可调默认 1200）/ device.info（设备信息：型号/系统/屏幕）/ battery（电池电量与充电状态）/ network（网络状态：类型/在线）/ screen.state（屏幕亮灭）/ vibrate（震动，参数 ms 默认200）/ toast（屏幕轻提示，参数 text）/ open.url（打开外链/拨号/地图，参数 url，scheme 限 http/https/tel/geo/mailto）/ share（系统分享，参数 text/title/url）/ alarm.set（创建系统闹钟，参数 hour(0-23)/minute(0-59)/label，App 被杀也响，进系统时钟可管理）/ timer.set（创建倒计时，参数 seconds/label）/ intent.send（受控通用 Intent 转发，参数 action/dataUri/extras——action 须在壳侧白名单：闹钟、相机、文件选择、设置页、分享、拨号盘等）/ allowlist.set（热更 Intent action 白名单，参数 actions 数组——白名单外的 action 想用就先加进来，存本机并推原生桥，APK ≥ 0.4.2 生效）/ allowlist.get（查看当前 Intent 白名单与来源）/ diagnose（自检：逐项实测全部能力并返回 pass/fail 清单，验证手机端点是否可用时优先用它，一次调用胜过逐个试）',
      },
      text: { type: 'string', description: 'clipboard.write / toast / share 要用的文本' },
      title: { type: 'string', description: 'notify 通知标题 / share 分享标题' },
      body: { type: 'string', description: 'notify 通知正文' },
      url: { type: 'string', description: 'open.url 要打开的地址 / share 要分享的链接' },
      ms: { type: 'number', description: 'vibrate 震动毫秒数（默认 200，上限 5000）' },
      hour: { type: 'number', description: 'alarm.set 闹钟小时（0-23，24小时制）' },
      minute: { type: 'number', description: 'alarm.set 闹钟分钟（0-59）' },
      seconds: { type: 'number', description: 'timer.set 倒计时秒数（1-86400）' },
      label: { type: 'string', description: 'alarm.set / timer.set 的标签文本（默认 Polaris）' },
      action_: { type: 'string', description: 'intent.send 的 Intent action（如 android.intent.action.SET_ALARM），须在壳侧白名单内（不在可用 allowlist.set 热更加入）' },
      actions: { type: 'array', description: 'allowlist.set 的 action 字符串数组（如 ["android.media.action.IMAGE_CAPTURE"]），≤256 项，每项 ≤128 字符' },
      dataUri: { type: 'string', description: 'intent.send 的 data URI（可选，如 geo:22.57,113.87）' },
      extras: { type: 'object', description: 'intent.send 的 extras（仅 Int/String/Bool/Double，键长≤64）' },
      timeoutMs: { type: 'number', description: '超时毫秒，默认 30000' },
    },
    required: ['action'],
  },
  danger: 'read' as const,
};

// ---- 端点半边：SSE 客户端（仅本机是「被访问的手机」时活动）----
interface PhoneChannelState {
  deviceId: string;
  consented: boolean;
  online: boolean;
}
let channelState: PhoneChannelState | null = null;
let hostApiRef: SlotHostApi | null = null;
const channelListeners = new Set<(s: PhoneChannelState | null) => void>();

function notifyChannel() {
  for (const l of channelListeners) l(channelState);
}

/** 手机才当端点：UA + 粗指针双判（App 自定义 UA 时也不漏判）；桌面只做 AI 侧转发台 */
const IS_PHONE = typeof navigator !== 'undefined' && (
  /iPhone|iPad|Android|Mobile/i.test(navigator.userAgent) ||
  (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches)
);

/** 设备 ID 持久化：同意一次长期有效，重连不再变孤儿（隐私模式下降级为临时 ID） */
function getDeviceId(): string {
  const KEY = 'plite.phone.deviceId';
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && /^dev-[A-Za-z0-9_-]{1,64}$/.test(saved)) return saved;
    const id = `dev-${(globalThis.crypto?.randomUUID?.() ?? Math.random().toString(16).slice(2)).slice(0, 12)}`;
    localStorage.setItem(KEY, id);
    return id;
  } catch {
    return `dev-${Math.random().toString(16).slice(2, 14)}`;
  }
}

let started = false;
let channelError = ''; // 透出给面板：SSE 建连失败的真实原因（替代永远「建立中」的盲区）
const lastReportAt = new Map<string, number>(); // 自报告客户端节流：reason → 上次上报时间

/**
 * 手机端自报告：握手失败时把自己的真实状态 POST 回服务端审计。
 *
 * 背景（2026-12-06）：此前 573 条 401 只记 path+ua，服务端看不出手机到底处于什么状态，
 * 排查只能靠读代码猜（先后误判为反代吞 POST 体、随机端口、SSE 振荡，全错）。
 * 这个端点让手机自己说话——origin / cookie 可见性 / deviceId 是否持久化 / IS_PHONE 判定，
 * 一次上报即可定论，不必再靠猜。
 *
 * 端点故意免鉴权（401 时恰恰没有合法会话），服务端只写审计、不回显任何内容。
 */
function reportClientState(reason: string): void {
  try {
    // 客户端节流按 reason **独立**计：401/网络失败退避是 8~15s 一轮，不节流会刷审计日志
    // （服务端另有 3s/IP 兜底）。但全局单时间戳会让紧随 boot 之后的失败报告被吞掉——
    // 2026-12-06 实测 08:52 之后手机完全静默，恰恰缺的就是「页面到底加载了没」这一条。
    const now = Date.now();
    if (now - (lastReportAt.get(reason) ?? 0) < 60_000) return;
    lastReportAt.set(reason, now);
    let localDeviceId = '';
    try { localDeviceId = localStorage.getItem('plite.phone.deviceId') ?? ''; } catch { /* 存储不可用 */ }
    void fetch('/api/phone/client-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      cache: 'no-store',
      body: JSON.stringify({
        reason,
        origin: window.location.origin,
        href: window.location.href,
        isPhone: IS_PHONE,
        secureContext: window.isSecureContext === true,
        // HttpOnly 会话 cookie 对 JS 不可见，故这里只能报告「能否读到非 HttpOnly cookie」。
        // 真正的会话 cookie 有无由服务端在 401 审计里记 hasCookie/sidDigest，两者互补。
        cookieVisible: typeof document !== 'undefined' && !!document.cookie,
        deviceId: localDeviceId,
        hasLocalDeviceId: !!localDeviceId,
        // 通道是否已启动：「页面活着但通道从未启动」与「启动了但连不上」靠它区分
        started,
        channelError,
      }),
    }).catch(() => undefined);
  } catch { /* 自报告失败绝不能影响主链路 */ }
}
/** 客户端连接日志：环形缓冲最近 50 条，面板可导出，比审计日志更能定位前端侧问题 */
const channelLogs: string[] = [];
function channelLog(msg: string): void {
  const line = `${new Date().toLocaleTimeString('zh-CN', { hour12: false })} ${msg}`;
  channelLogs.push(line);
  if (channelLogs.length > 50) channelLogs.shift();
  try { console.debug('[phone-agent]', line); } catch { /* 无 console 环境 */ }
}
/** 手动控制通道：面板「重新连接/清空连接」按钮用（闭包注入，见 startChannel 尾部） */
let forceReconnectFn: (() => void) | null = null;
let resetDeviceFn: (() => void) | null = null;

// ---- 通道节流/在线判定常量（与服务端 server.mjs 的口径对齐）----
/** 超过这么久没收到当前 SSE 的任何事件，就当它死了：轮询缩到 5s 保命令低延迟 */
const SSE_SILENT_MS = 20_000; // 服务端 SSE ping 间隔 15s，留 5s 余量
/** SSE 断线重连退避上限 */
const SSE_BACKOFF_MAX_MS = 30_000;
/** 超过这么久没有任何成功往返（poll / SSE 事件）才判离线。
 *  与服务端 isOnline() 同口径：轮询新鲜期 POLL_FRESH_MS=35s。此前「在线」被等同于
 *  「SSE 此刻是否连着」，SSE 一断就标离线，而命令其实一直经轮询正常送达。 */
const ONLINE_STALE_MS = 35_000;

/** 启动探测在途标志（去重并发探测） */
let startProbeInFlight = false;

/**
 * 幂等「确保通道已启动」——以**服务端会话**为准，不依赖 sessionStorage 本地镜像。
 *
 * 背景（2026-12-06 08:52 实测）：旧启动路径是 setup 时 `dispatch cap.auth/status`，
 * 而该 action 同步读 sessionStorage 镜像。安卓壳冷启动/被系统回收后重建时镜像必为空
 * → 返回 unauthenticated → 通道不启动；此后只能等 mock-auth 启动对账补齐镜像时发的那
 * **一次** auth-changed。而对账在 `/api/auth/status` 请求失败时 `if (!s) return` 静默放弃、
 * 不重试——于是通道永不启动：面板永远「连接通道建立中…」（state 为 null 且无错误），
 * 「重新连接/清空连接」也是死的（两个闭包从未赋值），回前台也不会自愈
 * （visibilitychange 监听注册在 startChannel 内部）。服务端看到的就是手机完全静默。
 *
 * 现改为直接问服务端，并从多个独立触发点调用（任一成功即可，started 守卫保证幂等）。
 */
function ensureChannelStarted(): void {
  if (started || startProbeInFlight) return;
  if (typeof window === 'undefined' || !IS_PHONE) return;
  startProbeInFlight = true;
  void fetch('/api/auth/status', { cache: 'no-store', credentials: 'include', signal: AbortSignal.timeout(5_000) })
    .then((r) => (r.ok ? r.json() : null))
    .then((s) => {
      const status = (s as { status?: string } | null)?.status;
      if (status === 'authenticated') { startChannel(); return; }
      // 明确未登录：给出可读原因，而不是永远「建立中」（未登录时本来就不该启动通道）
      if (status === 'unauthenticated' && !started && !channelError) {
        channelError = '未登录：登录后通道会自动连接';
        notifyChannel();
      }
    })
    .catch(() => undefined)
    .finally(() => { startProbeInFlight = false; });
}

function startChannel(): void {
  if (started || typeof window === 'undefined' || !IS_PHONE) return;
  started = true;
  let deviceId = getDeviceId();
  let es: EventSource | null = null;
  let reconnectTimer = 0;
  let pollTimer = 0;
  let lastConnectAt = 0;
  let attempt = 0;
  let lastServerSignalAt = 0; // 最近一次收到服务端信号的时间（SSE 事件/poll 成功）
  /** 轮询链代数：每次 connect() 递增；旧链发现代数过期即自行终止（防并发链） */
  let pollEpoch = 0;
  let lastSseEventAt = 0;   // 最近一次收到**当前 SSE** 事件的时间（决定轮询间隔 30s/5s）
  let lastRegisteredAt = 0; // 最近一次 SSE registered 的时间（判断上一条 SSE 是否活过 20s）
  let sseBackoffMs = 0;     // SSE 断线退避：10s → 20s → 30s 封顶

  /** 拉起类动作（会把别的 App 拉到前台、自己退后台）：先回传结果再执行——
   * 旧顺序是执行完才回传，但 App 一退后台 fetch 就发不出去了，AI 侧只能 30s 超时。
   * 2026-12-06 实测：alarm.set/intent.send 拉起时钟/相机后必超时，改此顺序后消失。 */
  const LAUNCH_ACTIONS = new Set(['alarm.set', 'timer.set', 'intent.send', 'open.url', 'share']);

  /** 执行指令并回传结果（SSE 与轮询共用） */
  const runCommand = async (commandId: string, action: string, payload: Record<string, unknown>) => {
    const exec = EXECUTORS[action];
    let result: unknown;
    if (!exec) {
      result = { ok: false, error: `本机不支持能力：${action}` };
    } else {
      try {
        if (LAUNCH_ACTIONS.has(action)) {
          // 先回传占位结果（已受理），再异步拉起——拉起成功与否面板/AI 下次 diagnose 可见
          await fetch('/api/phone/result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ deviceId: channelState?.deviceId ?? deviceId, commandId, ok: true, data: 'accepted (fire-and-forget)' }),
          }).catch(() => undefined);
          void Promise.resolve(exec(payload ?? {})).catch(() => undefined);
          return;
        }
        result = await exec(payload ?? {});
      } catch (e) {
        result = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    await fetch('/api/phone/result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ deviceId: channelState?.deviceId ?? deviceId, commandId, ...(result as object) }),
    }).catch(() => undefined);
  };

  const scheduleReconnect = (ms: number) => {
    if (reconnectTimer) return;
    reconnectTimer = window.setTimeout(() => { reconnectTimer = 0; connect(); }, ms);
  };
  const connect = () => {
    lastConnectAt = Date.now();
    attempt += 1;
    void channelLog(`connect #${attempt}`);
    channelError = attempt > 1 ? `第 ${attempt} 次重试连接中…` : '';
    // 旧轮询定时器随连接重建而废弃（pollOnce 闭包引用旧 es，重连后由新循环接管）。
    // 2026-12-06 加代数守卫：只 clearTimeout 最后一个 timer 不够——旧链可能已经排了
    // 自己的下一拍，实测同一秒 5 次 poll 即多条链并存。代数过期让旧链自行终止。
    pollEpoch += 1;
    const myEpoch = pollEpoch;
    window.clearTimeout(pollTimer);
    pollTimer = 0;
    notifyChannel();
    // 探测真实拒绝原因（SSE onerror 不给 status 码；先发一个带 cookie 的 GET 探路）。
    // 必须 8s 超时：手机 WiFi 与流量互换时挂起的 fetch 永远不返回，面板会卡死在「建立中」。
    void fetch('/api/phone/hello', { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(8_000) })
      .then((r) => {
        if (r.status === 401) {
          channelError = '登录会话无效（401），请重新登录后再试';
          notifyChannel();
          reportClientState('hello-401');
          scheduleReconnect(15_000);
          return false;
        }
        return true;
      }, () => {
        // 网络不可达/超时/挂起被掐：透出原因并退避重试，不再永远「建立中」
        channelError = '探测服务器超时（网络切换或不可达），8 秒后重试';
        notifyChannel();
        reportClientState('hello-network-fail');
        scheduleReconnect(8_000);
        return false;
      })
      .then((go) => {
      if (!go) return;
      // 2026-12-06 修「在线/离线」反复跳动 + 自持重连风暴。日志签名（09:15–09:16）：
      // 每轮 = [poll+sse-connect]、紧跟一次 sse-close(≈7ms)、再紧跟一次 sse-close(≈50ms)，
      // 然后 ~3s 后一次**不带 poll** 的 sse-connect，~10s 后重复。逐条对上下面两个缺陷：
      // ① hello 在途期间若又被触发一次 connect()（看门狗/回前台/退避定时器撞车），两个
      //   EventSource 就会并存——服务端同设备只认最新连接，另一个必被顶掉。
      if (myEpoch !== pollEpoch) {
        void channelLog('connect superseded before SSE, skip');
        return;
      }
      // ② 建新连接前**永远**先关旧的。旧代码的 onerror 写的是 `es?.close()`——关的是
      //   「此刻的 es」而不是「出错的那条」：旧连接被服务端顶掉后，它迟到的 error 把
      //   刚建好的新连接关掉（新连接出生 ~50ms 即死），自己却没被 close；处于 CONNECTING
      //   的它会被浏览器每隔 ~3s 自动重连（= 不带 poll 的 sse-connect），再顶掉当前的，
      //   如此自持。每次 onerror 又把面板置「离线」→ 在线/离线来回跳。
      try { es?.close(); } catch { /* 已断 */ }
      const source = new EventSource(`/api/phone/events?deviceId=${encodeURIComponent(deviceId)}`);
      es = source; // 仅供建下一连接前统一关闭；各事件处理器一律用自己的 source
      source.addEventListener('registered', (ev) => {
        attempt = 0;
        channelError = '';
        const { deviceId: id } = JSON.parse((ev as MessageEvent).data) as { deviceId: string };
        // 2026-12-06 修 UI 抖动：旧代码无条件写 consented:false，每次 SSE 重连都把面板
        // 打回「允许」按钮，等 register() 异步返回才变回「已允许」。实测 10 分钟内
        // 59 次 sse-connect = 59 次「允许/已允许」翻转，用户看到的就是「一直在跳动」。
        // 这里保留同一设备的既有 consented，真实状态交给 register() 向服务端核对后收敛。
        const prevConsented = channelState?.deviceId === id ? channelState.consented : false;
        channelState = { deviceId: id, consented: prevConsented, online: true };
        notifyChannel();
        lastRegisteredAt = Date.now();
        void register(id);
        // 0.4.2 白名单热更：通道就绪即把本地白名单推给原生桥（桥不可用时静默跳过，
        // 壳继续用默认名单——热更名单只是覆盖项，不推送不影响既有能力）
        try {
          const saved = JSON.parse(localStorage.getItem('plite.intentAllowlist') ?? '[]');
          if (Array.isArray(saved) && saved.length) nativeDispatch('setActionAllowlist', { actions: saved });
        } catch { /* 名单损坏则跳过 */ }
      });
      source.addEventListener('command', (ev) => {
        const { commandId, action, payload } = JSON.parse((ev as MessageEvent).data) as {
          commandId: string; action: string; payload: Record<string, unknown>;
        };
        void runCommand(commandId, action, payload);
      });
      // ---- 轮询兜底（2026-12-05 重构：永不停止）----
      // 旧设计「SSE registered 到达即停轮询」在内网穿透/代理反复掐 SSE 的网络下
      // 会形成振荡：registered→停轮询→SSE 被无声掐死→盲等→重连→再停轮询，
      // 每轮 10-15s，命令可达窗口只剩零头（phone-audit.log 实证：poll 序列
      // 几乎全是「2 次/5s」就中断）。新设计：轮询是持续命脉，SSE 只是加速器。
      // SSE 活着 → 轮询拉长到 30s（省电）；SSE 静默 → 缩回 5s（命令低延迟）。
      const pollOnce = async () => {
        try {
          const r = await fetch(`/api/phone/poll?deviceId=${encodeURIComponent(deviceId)}`, {
            credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(9_000),
          });
          if (r.ok) {
            lastServerSignalAt = Date.now(); // 任何成功的服务端往返都算「活着」
            markOnline();
            if (!channelState?.deviceId) {
              channelState = { deviceId, consented: false, online: true };
              notifyChannel();
              void register(deviceId);
            }
            const j = (await r.json().catch(() => null)) as { commands?: { commandId: string; action: string; payload: Record<string, unknown> }[] } | null;
            for (const c of j?.commands ?? []) void runCommand(c.commandId, c.action, c.payload);
          }
        } catch { /* 轮询失败：下轮再试 */ }
        // 代数过期 → 本链已被更新的 connect() 取代，立刻终止，不再排下一拍。
        if (myEpoch !== pollEpoch) {
          void channelLog('poll chain superseded, stop');
          return;
        }
        // 间隔：SSE 真活（最近 20s 内收到过它的事件，服务端每 15s ping）→ 30s 省电；
        // SSE 已死 → 5s 保命令低延迟。旧写法在刚刷新完信号的瞬间算 idle，恒为 false，
        // 结果 SSE 死了也一直 30s 一拍（命令最坏要等 30s）。
        const sseFresh = Date.now() - lastSseEventAt < SSE_SILENT_MS;
        pollTimer = window.setTimeout(pollOnce, sseFresh ? 30_000 : 5_000);
        void channelLog(`poll cycle, sseFresh=${sseFresh}`);
      };
      const touchSse = (): void => {
        lastServerSignalAt = Date.now();
        lastSseEventAt = Date.now();
        markOnline();
      };
      source.addEventListener('registered', touchSse);
      source.addEventListener('command', touchSse);
      source.addEventListener('ping', touchSse);
      void pollOnce(); // 轮询链启动后永不停（间隔自适应 5s/30s）
      source.addEventListener('ping', () => {
        // 服务端 ping 到达即通道活着；显式心跳让服务端记录 lastSeen
        if (!channelState?.deviceId) return;
        void fetch('/api/phone/heartbeat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ deviceId: channelState.deviceId }),
        }).catch(() => undefined);
      });
      es.onerror = () => {
        // 只关「出错的这条」。旧写法 es?.close() 关的是「此刻的 es」——可能是刚建好的新连接；
        // 而真正出错、已被服务端顶掉的旧连接没被 close，处于 CONNECTING 的它会被浏览器
        // 每隔 ~3s 自动重连（= 日志里不带 poll 的 sse-connect），再顶掉当前连接，自持成风暴。
        source.close();
        // 迟到的旧连接错误：已被新连接取代，与当前通道状态无关，直接忽略
        if (es !== source) {
          void channelLog('stale sse onerror ignored');
          return;
        }
        void channelLog('sse onerror');
        // **不**在这里把面板置「离线」。轮询才是命脉、SSE 只是加速器；是否在线统一由下方
        // 「在线判定」定时器按「最近 35s 内有无成功往返」决定，与发送端 isOnline()
        // （轮询 35s / SSE 45s）同口径——此前每次 SSE 一断就标离线，而命令其实一直经轮询
        // 正常送达（日志 command/result 成对），这就是「在线/离线乱跳」。
        channelError = 'SSE 流中断，轮询保持在线';
        notifyChannel();
        // 退避 10s→30s：上一条 SSE 若活过 20s 说明网络本身没问题，从头退避
        if (Date.now() - lastRegisteredAt > 20_000) sseBackoffMs = 0;
        sseBackoffMs = Math.min(sseBackoffMs === 0 ? 10_000 : sseBackoffMs * 2, SSE_BACKOFF_MAX_MS);
        scheduleReconnect(sseBackoffMs);
      };
    });
  };

  /** 任何成功往返（poll / SSE 事件）→ 在线（幂等：状态没变不触发重渲染） */
  const markOnline = (): void => {
    if (channelState && !channelState.online) {
      channelState = { ...channelState, online: true };
      notifyChannel();
    }
  };

  // ---- 在线判定：最近 35s 内有过成功往返 = 在线，否则离线 ----
  // 旧实现把「在线」等同于「SSE 此刻是否连着」，SSE 一断就标离线；而 SSE 在内网穿透下
  // 本就常被掐，命令却一直经轮询正常送达——面板因此在在线/离线之间乱跳。
  window.setInterval(() => {
    if (channelState?.online && Date.now() - lastServerSignalAt > ONLINE_STALE_MS) {
      channelState = { ...channelState, online: false };
      notifyChannel();
    }
  }, 5_000);
  // ---- 看门狗：30s 内无任何服务端信号 → 强制重建 SSE ----
  // 独立于 SSE 事件循环（setInterval 不会被单次事件丢失卡死），
  // 治「SSE 被无声掐死但 onerror 不触发」的盲区。
  //
  // 2026-12-06 修泄漏：旧代码把 setInterval 写在 connect() 内部，每次重连都注册一个
  // 且从不 clearInterval → 定时器累积、重连越来越密（实测同一秒 7 次 sse-connect，
  // 10 分钟 59 次）。现在只在 startChannel 注册一次（started 守卫保证本函数只跑一次）。
  //
  // 阈值 30s → 45s：轮询本身就是 30s 一拍，30s 阈值会在「下一次 poll 尚未返回」的瞬间
  // 误判为无信号，白白多触发一次 connect()（且可能与在途的 connect 撞车）。45s 与服务端
  // ONLINE_TIMEOUT_MS 一致；轮询正常时永远不会触发，只兜「poll 与 SSE 全哑」。
  window.setInterval(() => {
    if (Date.now() - lastServerSignalAt > 45_000) {
      void channelLog('watchdog: no server signal 30s, force reconnect SSE');
      try { es?.close(); } catch { /* 已断 */ }
      connect();
    }
  }, 10_000);

  connect();

  // 手机切后台时 WebView 冻结，SSE 会在服务端超时判离线；回到前台立即重建通道，
  // 而不是等 10s 退避（否则每次回前台都要重新点「允许」）。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - lastConnectAt < 3000) return; // 防抖：刚连过就别重复建连
    window.clearTimeout(reconnectTimer);
    reconnectTimer = 0;
    try { es?.close(); } catch { /* 已断 */ }
    // 不在这里强制标「离线」：是否在线统一由在线判定定时器按往返新鲜度决定，
    // 否则每次回前台都会闪一下「离线→在线」。
    connect();
  });

  // ---- 手动控制（面板按钮）----
  // 强制重连：清掉退避定时器与挂起的旧连接，立刻重新建连（不重启 app、不换设备 ID）
  forceReconnectFn = () => {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = 0;
    try { es?.close(); } catch { /* 已断 */ }
    channelError = '手动重连中…';
    // 不强制标离线（同上：在线与否由往返新鲜度判定）
    notifyChannel();
    connect();
  };
  // 清空连接：换新设备 ID + 清本地登记，回到初始「未连接」状态（服务端旧 ID 会自动超时离线）
  resetDeviceFn = () => {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = 0;
    try { es?.close(); } catch { /* 已断 */ }
    try { localStorage.removeItem('plite.phone.deviceId'); } catch { /* 隐私模式 */ }
    deviceId = getDeviceId();
    channelState = null;
    channelError = '已清空连接，重新建立中…';
    notifyChannel();
    connect();
  };
}

/** register 并发去重：deviceId → 在途 Promise（重连风暴时实测并发几十次 register） */
const registerInFlight = new Map<string, Promise<void>>();

async function register(deviceId: string, opts: { force?: boolean } = {}): Promise<void> {
  // 同一 deviceId 的并发 register 复用同一个在途请求，避免重连风暴打爆服务端。
  // force=true 供 consent() 用：用户刚点完「允许」，必须拿**提交之后**的新状态，
  // 绝不能复用一个在 consent 之前发出的在途请求（那会返回 consentRequired，
  // 表现为「点了允许没反应」）。
  if (!opts.force) {
    const inflight = registerInFlight.get(deviceId);
    if (inflight) return inflight;
  }
  const run = (async () => {
    const res = await fetch('/api/phone/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        deviceId,
        name: IS_PHONE ? '手机' : '浏览器',
        kind: IS_PHONE ? 'phone' : 'desktop',
        capabilities: DECLARED_CAPS(),
      }),
    }).catch(() => null);
    if (!res) return;
    const data = (await res.json().catch(() => null)) as { ok?: boolean; consentRequired?: boolean; consented?: boolean } | null;
    if (data?.consented) {
      channelState = { deviceId, consented: true, online: true };
      notifyChannel();
    } else if (data?.consentRequired && channelState?.deviceId === deviceId && channelState.consented) {
      // 服务端明确说未授权（用户在别处取消允许 / 名册被清）→ 收敛到 false。
      // 旧代码对这个分支什么都不做，状态会一直停在过期的「已允许」。
      channelState = { ...channelState, consented: false };
      notifyChannel();
    }
  })();
  registerInFlight.set(deviceId, run);
  try { await run; } finally { registerInFlight.delete(deviceId); }
}

// ---- 门面半边：cap.tool.phone（桌面/手机上都注册；执行在服务端路由）----
function createPhoneHandler(): CapabilityHandler {
  return async (req) => {
    // 2026-12-06 修：此前只透传 text/title/body，0.4.1 新动作（alarm.set 的
    // hour/minute/label、timer.set 的 seconds、intent.send 的 action_/dataUri/extras、
    // vibrate 的 ms、open.url 的 url 等）全在半路被丢——手机端收到的 payload 永远缺参。
    // 统一按 describe 声明的参数键全量透传，未知键丢弃（防私货注入）。
    const payload = (req.payload ?? {}) as Record<string, unknown>;
    switch (req.action) {
      case 'describe':
        return { descriptor: DESCRIPTOR };
      case 'exec': {
        const action = String(payload.action ?? '');
        if (!action) return { ok: false, error: 'action required' };
        const KEYS = ['text', 'title', 'body', 'url', 'ms', 'hour', 'minute', 'seconds', 'label', 'action_', 'dataUri', 'extras'] as const;
        const forwarded: Record<string, unknown> = {};
        for (const k of KEYS) if (payload[k] !== undefined) forwarded[k] = payload[k];
        // 2026-12-06 修：宿主 phone 工具入口只有 action/title/body/text 四个参数位，
        // hour/minute 等结构化参数到不了 payload —— 约定：text 是合法 JSON 对象时，
        // 其白名单键合并进 forwarded（AI/面板可用 text 传 JSON 参数；纯文本不受影响）。
        if (typeof payload.text === 'string' && payload.text.trimStart().startsWith('{')) {
          try {
            const j = JSON.parse(payload.text) as Record<string, unknown>;
            if (j && typeof j === 'object') {
              for (const k of KEYS) if (j[k] !== undefined) forwarded[k] = j[k];
            }
          } catch { /* 非 JSON 文本照旧按纯文本透传 */ }
        }
        const resp = await fetch('/api/phone/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            action,
            payload: forwarded,
            timeoutMs: payload.timeoutMs,
            deviceId: payload.deviceId,
          }),
        });
        const json = (await resp.json().catch(() => null)) as
          | { ok?: boolean; data?: unknown; error?: string; code?: string; truncated?: boolean }
          | null;
        if (!resp.ok || !json) {
          return { ok: false, error: json?.error ?? `HTTP ${resp.status}`, code: json?.code };
        }
        return json;
      }
      default:
        return { ok: false, error: `unknown action: ${req.action}` };
    }
  };
}

// ---- UI：面板（手机上=同意管理；桌面=设备状态说明）----
/** 手动自检状态（面板按钮）：本机直接跑 DIAGNOSE_EXECUTOR，结果就地展示 */
let diagRunning = false;
async function runDiagnose(): Promise<string> {
  if (diagRunning) return '';
  diagRunning = true;
  try {
    const r = (await DIAGNOSE_EXECUTOR()) as { data?: { items?: Array<{ name: string; ok: boolean; detail: string; ms: number; via?: string; weak?: boolean }>; summary?: string } };
    const items = r?.data?.items ?? [];
    const lines = items.map((i) =>
      `${i.ok ? (i.weak ? '~' : '[OK]') : '[NO]'} ${i.name}（${i.ms}ms${i.via ? ` · ${i.via}` : ''}）${i.detail ? '：' + i.detail : ''}`);
    const out = [r?.data?.summary ?? '', ...lines].filter(Boolean).join('\n');
    return out || '自检未返回结果';
  } catch (e) {
    return `自检异常：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    diagRunning = false;
  }
}

/** 能力网格（0.4.0 方案 A）：面板手动逐项触发——与 AI 远程下发共用同一份 EXECUTORS */
const CAP_GRID: Array<{ action: string; label: string; args?: Record<string, unknown> }> = [
  { action: 'clipboard.read', label: '读剪贴板' },
  { action: 'clipboard.write', label: '写剪贴板', args: { text: 'polaris 面板手点' } },
  { action: 'notify', label: '通知', args: { title: 'Polaris', body: '能力网格手点测试' } },
  { action: 'location', label: '定位' },
  { action: 'device.info', label: '设备' },
  { action: 'battery', label: '电池' },
  { action: 'network', label: '网络' },
  { action: 'screen.state', label: '屏幕' },
  { action: 'vibrate', label: '震动', args: { ms: 200 } },
  { action: 'toast', label: 'Toast', args: { text: '能力网格手点' } },
  { action: 'page.snap', label: '页面快照' },
  { action: 'open.url', label: '打开链接', args: { url: 'https://example.com' } },
  { action: 'share', label: '分享', args: { text: 'polaris 面板手点分享' } },
  { action: 'alarm.set', label: '闹钟', args: { hour: 7, minute: 0, label: 'Polaris 闹钟' } },
  { action: 'timer.set', label: '倒计时', args: { seconds: 60, label: 'Polaris 倒计时' } },
  { action: 'intent.send', label: 'Intent', args: { action_: 'android.provider.Settings.ACTION_WIFI_SETTINGS' } },
  { action: 'allowlist.get', label: '白名单' },
];

/** 有参能力的输入字段定义（面板点开后可改参数再执行） */
const CAP_FIELDS: Record<string, Array<{ key: string; label: string }>> = {
  'clipboard.write': [{ key: 'text', label: '文本' }],
  notify: [{ key: 'title', label: '标题' }, { key: 'body', label: '内容' }],
  vibrate: [{ key: 'ms', label: '毫秒' }],
  toast: [{ key: 'text', label: '文本' }],
  'open.url': [{ key: 'url', label: '链接' }],
  share: [{ key: 'text', label: '文本' }],
  'alarm.set': [{ key: 'hour', label: '时(0-23)' }, { key: 'minute', label: '分(0-59)' }, { key: 'label', label: '标签' }],
  'timer.set': [{ key: 'seconds', label: '秒数' }, { key: 'label', label: '标签' }],
  'intent.send': [{ key: 'action_', label: 'action' }, { key: 'dataUri', label: 'dataUri' }],
};

function CapabilityGrid() {
  const [results, setResults] = useState<Record<string, { ok: boolean; detail: string; ms: number; via?: string; weak?: boolean; full?: string } | undefined>>({});
  const [running, setRunning] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [inputs, setInputs] = useState<Record<string, Record<string, string>>>({});
  const runOne = async (action: string, args?: Record<string, unknown>) => {
    if (running) return;
    setRunning(action);
    const t0 = Date.now();
    try {
      const r = (await EXECUTORS[action]?.(args ?? {})) as { ok?: boolean; data?: unknown; error?: string; via?: string; weak?: boolean } | undefined;
      const ms = Date.now() - t0;
      if (!r) setResults((m) => ({ ...m, [action]: { ok: false, detail: '无此执行器', ms } }));
      else {
        const detail = r.ok
          ? typeof r.data === 'object' && r.data ? JSON.stringify(r.data).slice(0, 120) : String(r.data ?? '').slice(0, 120)
          : String(r.error ?? '失败');
        setResults((m) => ({ ...m, [action]: { ok: !!r.ok, detail, ms, via: r.via, weak: r.weak === true ? true : undefined, full: JSON.stringify(r, null, 2) } }));
      }
    } catch (e) {
      setResults((m) => ({ ...m, [action]: { ok: false, detail: String(e), ms: Date.now() - t0 } }));
    } finally {
      setRunning(null);
    }
  };
  const buildArgs = (action: string): Record<string, unknown> | undefined => {
    const fields = CAP_FIELDS[action];
    const base = CAP_GRID.find((c) => c.action === action)?.args;
    if (!fields) return base;
    const custom = inputs[action];
    const out: Record<string, unknown> = { ...(base ?? {}) };
    for (const f of fields) {
      const v = custom?.[f.key];
      if (v !== undefined && v !== '') out[f.key] = f.key === 'ms' ? Number(v) : v;
    }
    return out;
  };
  return (
    <div className="pa-capgrid" data-testid="pa-capgrid">
      <div className="pa-capgrid-title">能力手点（与 AI 调用同一执行器 · 点格执行，点「⋯」改参数）</div>
      <div className="pa-capgrid-cells">
        {CAP_GRID.map(({ action, label }) => {
          const r = results[action];
          const cls = running === action ? 'is-running' : r ? (r.ok ? (r.weak ? 'is-weak' : 'is-ok') : 'is-fail') : '';
          return (
            <div key={action} className="pa-cap-wrap">
              <button
                className={`pa-cap ${cls}`}
                onClick={() => void runOne(action, buildArgs(action))}
                title={r ? `${r.detail}（${r.ms}ms${r.via ? ` · ${r.via}` : ''}）` : action}
              >
                <span className="pa-cap-dot" />
                <span className="pa-cap-label">{label}</span>
                <span className="pa-cap-sub">{running === action ? '…' : r ? (r.weak ? '弱' : r.ok ? `${r.ms}ms${r.via ? `·${r.via === 'native' ? '原' : '网'}` : ''}` : '失败') : ''}</span>
              </button>
              {(CAP_FIELDS[action] || r) && (
                <button
                  className="pa-cap-more"
                  onClick={() => setExpanded(expanded === action ? null : action)}
                  aria-label="参数与结果"
                >⋯</button>
              )}
              {expanded === action && (
                <div className="pa-cap-panel">
                  {CAP_FIELDS[action]?.map((f) => (
                    <label key={f.key} className="pa-cap-field">
                      <span>{f.label}</span>
                      <input
                        type={f.key === 'ms' ? 'number' : 'text'}
                        value={inputs[action]?.[f.key] ?? String(CAP_GRID.find((c) => c.action === action)?.args?.[f.key] ?? '')}
                        onChange={(e) => setInputs((m) => ({ ...m, [action]: { ...(m[action] ?? {}), [f.key]: e.target.value } }))}
                      />
                    </label>
                  ))}
                  <button className="pa-cap-run" onClick={() => void runOne(action, buildArgs(action))} disabled={!!running}>
                    {running === action ? '执行中…' : '执行'}
                  </button>
                  {r && (
                    <>
                      <pre className="pa-cap-result" data-testid="pa-cap-result">{r.full ?? JSON.stringify(r)}</pre>
                      <button
                        className="pa-cap-run"
                        onClick={() => void runOne('clipboard.write', { text: r.full ?? JSON.stringify(r) })}
                      >复制结果</button>
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function PhoneAgentPanel() {
  const [state, setState] = useState<PhoneChannelState | null>(channelState);
  const [, forceTick] = useState(0);
  useEffect(() => {
    const l = (s: PhoneChannelState | null) => { setState(s); forceTick((t) => t + 1); };
    channelListeners.add(l);
    return () => { channelListeners.delete(l); };
  }, []);

  const consent = async (allow: boolean) => {
    if (!state?.deviceId) return;
    await fetch('/api/phone/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ deviceId: state.deviceId, allow, name: IS_PHONE ? '手机' : '浏览器', kind: IS_PHONE ? 'phone' : 'desktop' }),
    });
    // 重新走 register 让服务端接受能力上报。
    // force：必须拿 consent 提交**之后**的状态，不能复用在途的旧请求。
    await register(state.deviceId, { force: true });
  };

  return (
    <div className="pa-panel" data-testid="pa-panel">
      <h3>AI 访问本机</h3>
      <div className="pa-hint">
        允许后，电脑上的 AI 可以读写本机剪贴板、发送通知、读取当前页面文本、获取定位（工具 cap.tool.phone）。
        手机需保持应用打开才在线；撤销后 AI 立即失去访问。
      </div>
      {!IS_PHONE ? (
        <div className="pa-hint">桌面端只是 AI 侧转发台，不会注册成端点。请在手机 App 打开本面板并点「允许」，设备才会出现在 AI 的可调用列表里。</div>
      ) : state?.consented ? (
        <div className="pa-consented">
          <div className="pa-ok">已允许 · 设备 {state.deviceId.slice(0, 10)}{state.online ? ' · 在线' : ' · 离线'}</div>
          <button className="pa-btn" onClick={() => void runDiagnose()}>{diagRunning ? '自检中…' : '手动自检（本机实测）'}</button>
          <CapabilityGrid />
          <button className="pa-btn pa-danger" onClick={() => void consent(false)}>取消允许</button>
        </div>
      ) : state ? (
        <div className="pa-consent-row" data-testid="pa-consent-row">
          <span>允许这台电脑的 AI 访问本机？</span>
          <button className="pa-btn" onClick={() => void consent(true)}>允许</button>
          <button className="pa-btn pa-ghost" onClick={() => void consent(false)}>拒绝</button>
        </div>
      ) : (
        <div className="pa-hint">{channelError || '连接通道建立中…'}</div>
      )}
      {IS_PHONE && (
        <div className="pa-manual-row">
          {/* 通道从未启动时 forceReconnectFn 为 null，旧代码点「重新连接」毫无反应（死按钮）。
              2026-12-06：未启动则走幂等启动闸（直接问服务端会话），不再依赖本地镜像。 */}
          <button className="pa-btn" onClick={() => (forceReconnectFn ? forceReconnectFn() : ensureChannelStarted())}>重新连接</button>
          <button className="pa-btn pa-ghost" onClick={() => resetDeviceFn?.()}>清空连接</button>
        </div>
      )}
      {hostApiRef === null && null /* hostApi 引用只用于事件，不渲染 */}
    </div>
  );
}

export const phoneAgentPlugin: LitePlugin = {
  manifest: {
    id: 'phone-agent',
    name: '手机端点',
    version: '0.1.0',
    capabilities: ['cap.auth', 'cap.meta', 'cap.ui.notify'],
    requires: ['cap.ui.notify'],
    provides: ['cap.tool.phone'],
    events: ['tool-registered', 'auth-changed'],
    contributes: {
      slots: [{ slot: 'panel', component: 'PhoneAgentPanel', order: 13, title: '端点' }],
    },
  },
  setup(api: SlotHostApi) {
    hostApiRef = api;
    api.registerCapability.register('cap.tool.phone', createPhoneHandler());
    api.emit('tool-registered', { cap: 'cap.tool.phone', name: DESCRIPTOR.name });
    // 端点半边：登录后才挂通道。
    // 页面存活证明：插件 setup 一跑就发一条免鉴权 boot 自报告。服务端据此能区分
    // 「页面根本没加载」与「加载了但通道没启动」——08:52 之后手机静默时缺的正是这一条。
    reportClientState('boot');

    // 快路径：本地镜像已就绪（页面 reload、sessionStorage 还在）时直接启动，省一次往返。
    void api.dispatch({ target: 'cap.auth', action: 'status' }).then((r) => {
      const st = r.data as { status?: string } | undefined;
      if (st?.status === 'authenticated') startChannel();
    }).catch(() => undefined);

    // 权威路径 + 兜底（2026-12-06）：上面的 dispatch 同步读 sessionStorage 镜像，安卓壳
    // 冷启动 / 被系统回收后重建时镜像必为空 → 返回 unauthenticated → 旧代码到此为止，
    // 通道永不启动（面板永远「建立中」，两个手动按钮也是死的）。详见 ensureChannelStarted。
    ensureChannelStarted();
    // 未启动期间每 10s 问一次服务端（极轻）；started 后是空操作。治「对账静默失败不重试」。
    window.setInterval(() => { if (!started) ensureChannelStarted(); }, 10_000);
    // 回前台也试：未启动时 startChannel 内部的 visibilitychange 监听还不存在，得在这里兜。
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (!started) ensureChannelStarted();
    });

    api.listen('auth-changed', (payload) => {
      const p = payload as { status?: string } | null;
      if (p?.status !== 'authenticated') return;
      // 2026-12-06 修根因：startChannel() 有 `started` 一次性守卫，登录成功后这里
      // 再调它会**直接 return**——通道停在登录前那次 401 的退避里，永远不重握手。
      // 实测证据：会话文件里 00:49 已成功建会话，但 00:48:52 那次 401 之后手机再无
      // 任何请求（登录通了、通道没重连）。表现就是「允许」按钮永不出现。
      // 已挂过通道 → 用 forceReconnectFn 立刻重握手；未挂过 → 正常首挂。
      if (started) {
        void channelLog('auth-changed: authenticated, force re-handshake');
        forceReconnectFn?.();
      } else {
        startChannel();
      }
    });
  },
};

export default phoneAgentPlugin;
