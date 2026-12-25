/**
 * 插件系统：能力注册表 + 声明式插件 + 同源 UI 面板应用。
 *
 * v1.1 升级：
 * - 支持纯 UI 面板插件（tools 可为空数组，但必须声明 uiPath，托管于 /~plugins/<id>/）；
 * - 仍保持无主页面动态 eval、工具地址双重 SSRF 校验与独立密钥托管；
 * - 支持 card: map / kv / gallery / iframe / html / panel / actions。
 */

import type { Capability } from './capabilities.ts';
import type { RelayRequest } from './bridge.ts';
import type { ToolDef, ToolOutput } from './loop.ts';
import { panelRuntime } from './panel-runtime.ts';

export interface HttpToolSpec {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** JSON 字符串模板，{参数名} 或 {secret.密钥名} 插值 */
  body?: string | null;
  /** 响应 JSON 的取值路径（data.rate → resp.data.rate）；不填返回整个 JSON */
  pick?: string;
  /** 声明卡片渲染器 */
  card?: 'map' | 'kv' | 'gallery' | 'iframe' | 'html';
  /** 同源 iframe 卡片路径（必须以 /~plugins/ 开头） */
  cardSrc?: string;
  cardHeight?: number;
}

export interface StorageToolSpec {
  /** 操作结构化集合表（polaris.storage.collection） */
  collection?: string;
  /** 操作简单 KV 键（polaris.storage.kv） */
  kv?: string;
  op: 'list' | 'get' | 'insert' | 'update' | 'remove' | 'query' | 'set' | 'del' | 'keys';
  /** insert / update 时自动补充的字段默认值（支持 $now / $iso / $date） */
  defaults?: Record<string, unknown>;
  /** 执行后是否在当前对话内嵌展示该插件面板 */
  showPanel?: boolean;
}

export interface PanelActionToolSpec {
  /** 对应插件内 polaris.panel.registerActions 注册的动作名 */
  action: string;
  /** 面板未挂载时的打开方式：默认 inline（对话内嵌），可选 sheet */
  openMode?: 'inline' | 'sheet';
}

export interface OpenViewToolSpec {
  mode?: 'inline' | 'sheet' | 'dock';
  title?: string;
  height?: number;
  passArgsAsInitialData?: boolean;
}

export interface PluginToolSpec {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  /** 声明式 HTTP 联网工具 */
  http?: HttpToolSpec;
  /** 零 eval 本地数据工具（直接操作本插件 collection / kv，免弹窗毫秒级落库并自动刷新面板） */
  storage?: StorageToolSpec;
  /** 面板动作直通工具（将 polaris.panel.registerActions 提升为一等 AI 工具） */
  panelAction?: PanelActionToolSpec;
  /** 带参打开插件交互视图工具 */
  openView?: OpenViewToolSpec;
  /** 工具卡摘要取哪个参数的值（缺省用 required 的第一个参数） */
  summaryArg?: string;
}

export type PluginPermission =
  | 'ai'
  | 'media'
  | 'net'
  | 'files'
  | 'location'
  | 'clipboard'
  | 'notify'
  | 'voice'
  | 'hardware'
  | 'host';

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  /** 可选视觉徽章（如 🍅 / ✅）与主题色，提升工作台与对话卡片辨识度 */
  emoji?: string;
  color?: string;
  /** 是否启用工具注入（false 时保留代码与数据，但不把工具暴露给 AI） */
  enabled?: boolean;
  /** 来源标记（ai=本机 AI 热部署，import=外部导入/URL 安装，用于权限边界提示） */
  source?: 'ai' | 'import' | 'builtin';
  /** 声明需要的宿主能力权限（如 ai / media / location / notify / clipboard / voice / net / host） */
  permissions?: PluginPermission[];
  /** 声明依赖的独立托管密钥名（值存在 settings.pluginSecrets，不进 manifest） */
  secrets?: string[];
  /** 可选同源 UI 面板入口（托管在 /~plugins/<id>/index.html） */
  uiPath?: string;
  /** 面板默认高度 */
  uiHeight?: number;
  tools: PluginToolSpec[];
}

/** 单个可分享/导出的完整插件包（manifest + 静态前端文件 + 可选私有数据备份） */
export interface PluginBundle {
  format: 'polaris-phone-plugin-bundle';
  version: 2;
  manifest: PluginManifest;
  files?: Record<string, string>;
  kv?: Record<string, unknown>;
}

export interface PluginLocalExecutors {
  storageOp?: (pluginId: string, spec: StorageToolSpec, args: Record<string, unknown>) => Promise<unknown>;
  panelAct?: (pluginId: string, action: string, params: Record<string, unknown>, openMode: 'inline' | 'sheet') => Promise<unknown>;
  openPanel?: (panelId: string, mode: 'sheet' | 'dock', initialData?: Record<string, unknown>) => void;
}

export interface PluginRuntimeOptions {
  trustedLocalHosts?: string[];
  secrets?: Record<string, string>;
  /** 请求超时毫秒数；0 或省略表示不限制 */
  requestTimeoutMs?: number;
  defaultCardHeight?: number;
  maxResultChars?: number;
  local?: PluginLocalExecutors;
}

/** {name} / {secret.key} 插值：参数值做 encodeURIComponent，密钥从独立托管表读取。 */
function interpolate(tpl: string, args: Record<string, unknown>, secrets: Record<string, string> = {}): string {
  return tpl.replace(/\{(secret\.([A-Za-z0-9_.-]+)|(\w+))\}/g, (_, _full: string, secKey?: string, argKey?: string) => {
    if (secKey) return secrets[secKey] ?? '';
    const v = argKey ? args[argKey] : undefined;
    if (v === undefined || v === null) return '';
    return String(v).includes('"') || String(v).includes('\\') ? JSON.stringify(v).slice(1, -1) : encodeURIComponent(String(v));
  });
}

/** 原样插值（不转义）：pick 路径里的 {to} 是路径段不是 URL 参数 */
function interpolateRaw(tpl: string, args: Record<string, unknown>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k: string) => (args[k] === undefined || args[k] === null ? '' : String(args[k])));
}

function pickPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

interface MapMarker {
  name: string;
  lat: number;
  lon: number;
  gcj?: boolean;
  address?: string;
}

/** 从各种常见 geojson/REST/高德形状里抽标记点：高德 pois/geocodes("lng,lat")、Nominatim 数组、OSRM 路线、通用 {lat,lon}。 */
function mapMarkersOf(val: unknown): MapMarker[] {
  const mk = (name: unknown, lat: unknown, lon: unknown, extra: { gcj?: boolean; address?: string } = {}): MapMarker | null =>
    typeof lat === 'number' && typeof lon === 'number' && Number.isFinite(lat) && Number.isFinite(lon)
      ? { name: String(name ?? '位置').split(',')[0].slice(0, 40), lat, lon, ...extra }
      : null;
  const parseLngLatStr = (s: unknown): [number, number] | null => {
    if (typeof s !== 'string') return null;
    const parts = s.split(',').map(Number);
    return parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) ? [parts[0], parts[1]] : null;
  };
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const o = val as Record<string, unknown>;
    // 高德 POI 搜索结果：pois: [{ name, location: "lng,lat", address }]
    if (Array.isArray(o.pois)) {
      const out: MapMarker[] = [];
      for (const p of o.pois as Array<Record<string, unknown>>) {
        const ll = parseLngLatStr(p?.location);
        if (ll) {
          const m = mk(p.name, ll[1], ll[0], { gcj: true, address: typeof p.address === 'string' ? p.address : undefined });
          if (m) out.push(m);
        }
      }
      if (out.length) return out.slice(0, 6);
    }
    // 高德地理编码：geocodes: [{ formatted_address, location: "lng,lat" }]
    if (Array.isArray(o.geocodes)) {
      const out: MapMarker[] = [];
      for (const g of o.geocodes as Array<Record<string, unknown>>) {
        const ll = parseLngLatStr(g?.location);
        if (ll) {
          const m = mk(g.formatted_address ?? g.district, ll[1], ll[0], { gcj: true });
          if (m) out.push(m);
        }
      }
      if (out.length) return out.slice(0, 6);
    }
  }
  if (Array.isArray(val)) {
    const out: MapMarker[] = [];
    for (const e of val as Array<Record<string, unknown>>) {
      const ll = parseLngLatStr(e?.location);
      const m = ll
        ? mk(e.name ?? e.formatted_address, ll[1], ll[0], { gcj: true, address: typeof e.address === 'string' ? e.address : undefined })
        : mk(e.display_name ?? e.name, Number(e.lat), Number(e.lon));
      if (m) out.push(m);
    }
    return out.slice(0, 5);
  }
  const steps = pickPath(val, 'routes.0.legs.0.steps') as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(steps)) {
    const out: MapMarker[] = [];
    for (const s of steps) {
      const loc = (s.maneuver as { location?: number[] } | undefined)?.location;
      if (Array.isArray(loc) && loc.length === 2) {
        const m = mk(s.name ?? (out.length === 0 ? '起点' : '途经点'), loc[1], loc[0]);
        if (m) out.push(m);
      }
    }
    return out.slice(0, 5);
  }
  if (val && typeof val === 'object') {
    const o = val as Record<string, unknown>;
    const ll = parseLngLatStr(o.location);
    const m = ll ? mk(o.name ?? o.formatted_address, ll[1], ll[0], { gcj: true }) : mk(o.display_name ?? o.name, Number(o.lat), Number(o.lon));
    return m ? [m] : [];
  }
  return [];
}

/** 插件 URL 的内网黑名单：装一个 manifest 不该让 AI 能扫手机所在内网（原生壳中继绕过浏览器同源限制）。 */
export function isPrivateUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return true;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '[::1]' || h.endsWith('.localhost')) return true;
  if (h === '169.254.0.0' || h.startsWith('169.254.')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

/** 判断 host 是否命中用户显式配置的受信任局域网白名单（支持精确匹配与末尾 .* 通配，如 192.168.1.*）。 */
export function isTrustedLocalHost(url: string, trustedHosts: string[] = []): boolean {
  if (!trustedHosts.length) return false;
  let host = '';
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    host = u.hostname.toLowerCase();
  } catch {
    return false;
  }
  return trustedHosts.some((rule) => {
    const r = rule.trim().toLowerCase();
    if (!r) return false;
    if (r === '*') return true;
    if (r.endsWith('.*')) return host.startsWith(r.slice(0, -1));
    return host === r;
  });
}

const VALID_STORAGE_OPS = new Set(['list', 'get', 'insert', 'update', 'remove', 'query', 'set', 'del', 'keys']);
const VALID_VIEW_MODES = new Set(['inline', 'sheet', 'dock']);

/** 校验 manifest：返回错误说明数组；空数组 = 合法。允许纯 UI 面板插件（带合法 uiPath 时 tools 可为空），工具支持 http / storage / panelAction / openView 四种零 eval 执行器。 */
export function validateManifest(m: unknown, opts: Pick<PluginRuntimeOptions, 'trustedLocalHosts'> = {}): string[] {
  const errs: string[] = [];
  if (!m || typeof m !== 'object' || Array.isArray(m)) return ['manifest 必须是对象'];
  const o = m as Record<string, unknown>;
  const id = typeof o.id === 'string' ? o.id : '';
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(id)) errs.push('id 需要是 2-32 位小写字母/数字/-/_（字母开头）');
  if (typeof o.name !== 'string' || !o.name.trim()) errs.push('name 必需');
  if (typeof o.version !== 'string' || !/^\d+\.\d+\.\d+/.test(o.version)) errs.push('version 需要是 x.y.z 形式');
  const uiPath = typeof o.uiPath === 'string' ? o.uiPath.trim() : '';
  if (uiPath && (!uiPath.startsWith('/~plugins/') || uiPath.includes('..'))) {
    errs.push('uiPath 必须以 /~plugins/ 开头且不得含 ..');
  }
  const tools = o.tools;
  const hasTools = Array.isArray(tools) && tools.length > 0;
  if (!hasTools && !uiPath) {
    errs.push('tools 必需且至少一个（或提供 uiPath 作为纯面板插件）');
  } else if (Array.isArray(tools)) {
    const seen = new Set<string>();
    tools.forEach((t, i) => {
      const tt = (t ?? {}) as Record<string, unknown>;
      const tn = typeof tt.name === 'string' ? tt.name : '';
      if (!/^[a-z][a-z0-9_]{2,39}$/.test(tn)) errs.push(`tools[${i}].name 不合法（3-40 位小写字母/数字/_）`);
      else if (seen.has(tn)) errs.push(`tools[${i}].name 重复：${tn}`);
      else seen.add(tn);
      if (typeof tt.label !== 'string' || !tt.label.trim()) errs.push(`tools[${i}].label 必需`);
      if (typeof tt.description !== 'string' || !tt.description.trim()) errs.push(`tools[${i}].description 必需`);
      if (!tt.parameters || typeof tt.parameters !== 'object') errs.push(`tools[${i}].parameters 必需（JSON Schema）`);

      const http = tt.http as Record<string, unknown> | undefined;
      const storage = tt.storage as Record<string, unknown> | undefined;
      const panelAction = tt.panelAction as Record<string, unknown> | undefined;
      const openView = tt.openView as Record<string, unknown> | undefined;
      const kinds = [http, storage, panelAction, openView].filter((x) => x && typeof x === 'object');
      if (kinds.length === 0) {
        errs.push(`tools[${i}] 需提供 http / storage / panelAction / openView 执行器之一`);
      } else if (kinds.length > 1) {
        errs.push(`tools[${i}] 只能声明一种执行器（http / storage / panelAction / openView 互斥）`);
      } else if (http) {
        if (typeof http.url !== 'string' || !/^https?:\/\//.test(http.url))
          errs.push(`tools[${i}].http.url 必需且要是 http(s) 地址`);
        else if (isPrivateUrl(http.url) && !isTrustedLocalHost(http.url, opts.trustedLocalHosts))
          errs.push(`tools[${i}].http.url 不能指向内网/环回地址（如需访问自家局域网服务，请先在插件页「信任内网白名单」添加该主机）`);
      } else if (storage) {
        const op = typeof storage.op === 'string' ? storage.op : '';
        if (!VALID_STORAGE_OPS.has(op)) errs.push(`tools[${i}].storage.op 不合法（支持 list/get/insert/update/remove/query/set/del/keys）`);
        const hasCol = typeof storage.collection === 'string' && storage.collection.trim().length > 0;
        const hasKv = typeof storage.kv === 'string' && storage.kv.trim().length > 0;
        if (!hasCol && !hasKv && op !== 'keys') {
          errs.push(`tools[${i}].storage 需指定 collection 或 kv 键名`);
        }
      } else if (panelAction) {
        if (typeof panelAction.action !== 'string' || !panelAction.action.trim()) {
          errs.push(`tools[${i}].panelAction.action 必需`);
        }
      } else if (openView) {
        if (openView.mode !== undefined && (typeof openView.mode !== 'string' || !VALID_VIEW_MODES.has(openView.mode))) {
          errs.push(`tools[${i}].openView.mode 仅支持 inline / sheet / dock`);
        }
      }
    });
  }
  return [...new Set(errs)];
}

/** manifest → Capability（与内置能力同一形状）。支持 http / storage / panelAction / openView 四类执行器与停用状态。 */
export function pluginToCapability(
  m: PluginManifest,
  relay: (req: RelayRequest) => Promise<Response>,
  getOpts?: () => PluginRuntimeOptions,
): Capability {
  const activeTools = m.enabled === false ? [] : (m.tools ?? []);
  const tools: ToolDef[] = activeTools.map((t) => ({
    name: `${m.id}__${t.name}`,
    label: t.label,
    description: `${t.description}（来自插件「${m.name}」）`,
    parameters: t.parameters,
    capability: m.id,
    summary: (a) => {
      const required = Array.isArray((t.parameters as { required?: string[] }).required) ? (t.parameters as { required: string[] }).required : [];
      const key = t.summaryArg ?? required[0];
      const v = key !== undefined ? a[key] : undefined;
      return v !== undefined && (typeof v === 'string' || typeof v === 'number') ? String(v).slice(0, 80) : '';
    },
    run: async (args, ctx): Promise<string | ToolOutput> => {
      const rt = getOpts?.() ?? {};
      const maxChars = rt.maxResultChars ?? 20_000;
      const defaultCardH = rt.defaultCardHeight ?? 280;

      // 1) 本地零 eval 存储工具（collection / kv）：免弹窗秒执行并广播画面刷新
      if (t.storage) {
        if (!rt.local?.storageOp) throw new Error('当前运行环境未挂载插件本地存储执行器');
        const out = await rt.local.storageOp(m.id, t.storage, args);
        const text = typeof out === 'string' ? out : JSON.stringify(out ?? { ok: true }, null, 1).slice(0, maxChars);
        if (t.storage.showPanel && m.uiPath) {
          return {
            text,
            card: {
              kind: 'panel',
              title: m.name,
              data: { panelId: `plugin:${m.id}`, pluginId: m.id, height: m.uiHeight ?? defaultCardH },
            },
          };
        }
        return text;
      }

      // 2) 面板动作直通工具（panel_act 一等化；统一对话内嵌，绝不强弹工作台 Sheet）
      if (t.panelAction) {
        if (!rt.local?.panelAct) throw new Error('当前运行环境未挂载插件面板动作执行器');
        const panelId = `plugin:${m.id}`;
        const inlineCard = m.uiPath
          ? {
              kind: 'panel' as const,
              title: m.name,
              data: {
                panelId,
                pluginId: m.id,
                height: m.uiHeight ?? defaultCardH,
                eager: true,
              },
            }
          : null;
        if (!panelRuntime.get(panelId) && inlineCard && ctx?.setCard) {
          ctx.setCard(inlineCard);
          await panelRuntime.waitFor(panelId, 4500);
        }
        const out = await rt.local.panelAct(m.id, t.panelAction.action, args, 'inline');
        const text = typeof out === 'string' ? out : JSON.stringify(out ?? { ok: true }, null, 1).slice(0, maxChars);
        if (inlineCard) {
          return { text, card: inlineCard };
        }
        return text;
      }

      // 3) 带参打开插件交互视图工具（除显式 dock 外一律对话内嵌展示，不再弹工作台 Sheet）
      if (t.openView) {
        const mode = t.openView.mode ?? 'inline';
        const initData = t.openView.passArgsAsInitialData === false ? undefined : args;
        const cardTitle = t.openView.title || t.label || m.name;
        if (mode === 'dock') {
          rt.local?.openPanel?.(`plugin:${m.id}`, 'dock', initData);
          return `已在停靠区打开插件「${m.name}」。`;
        }
        return {
          text: `已在对话中内嵌展示插件「${cardTitle}」。`,
          card: {
            kind: 'panel',
            title: cardTitle,
            data: {
              panelId: `plugin:${m.id}`,
              pluginId: m.id,
              height: t.openView.height ?? m.uiHeight ?? defaultCardH,
              ...(initData ? { initialData: initData } : {}),
            },
          },
        };
      }

      // 4) 原有声明式 HTTP 联网工具
      const h = t.http;
      if (!h) throw new Error(`插件工具「${t.name}」缺少有效执行器`);
      const secrets = rt.secrets ?? {};
      const cardHeight = h.cardHeight ?? defaultCardH;
      const url = interpolate(h.url, args, secrets);
      if (isPrivateUrl(url) && !isTrustedLocalHost(url, rt.trustedLocalHosts)) {
        throw new Error(`插件地址被拒绝（内网/环回地址未在信任白名单中）：${url}`);
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(h.headers ?? {})) headers[k] = interpolate(String(v), args, secrets);
      const method = (h.method || 'GET').toUpperCase();
      const bodyStr = h.body ? interpolate(h.body, args, secrets) : undefined;
      if (bodyStr !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
      let res: Response;
      try {
        // 默认 60 秒读取兜底，防止上游半开连接把工具永久挂死；用户在设置里指定了正数超时时尊重设置
        const timeoutMs = rt.requestTimeoutMs && rt.requestTimeoutMs > 0 ? rt.requestTimeoutMs : 60_000;
        res = await relay({ url, method, headers, body: bodyStr, timeoutMs });
      } catch (e) {
        throw new Error(`请求失败（${e instanceof Error ? e.message : String(e)}）：${url}`);
      }
      if (!res.ok) throw new Error(`服务返回 ${res.status}：${(await res.text().catch(() => '')).slice(0, 200)}`);
      const raw = await res.text();
      let val: unknown = raw;
      try {
        val = JSON.parse(raw);
      } catch {
        // 非 JSON 响应按原文
      }
      if (h.pick) val = pickPath(val, interpolateRaw(h.pick, args));
      if (val === undefined || val === null) return '服务返回了空结果。';
      if (h.card === 'map') {
        const markers = mapMarkersOf(val);
        if (markers.length) {
          const text =
            markers.length > 1 && h.url.includes('osrm')
              ? `路线：全程 ${(Number(pickPath(val, 'routes.0.distance')) / 1000).toFixed(1)} 公里，约 ${Math.round(Number(pickPath(val, 'routes.0.duration')) / 60)} 分钟。`
              : markers.map((mk) => `${mk.name}：纬 ${mk.lat.toFixed(5)}，经 ${mk.lon.toFixed(5)}`).join('\n');
          return { text, card: { kind: 'map', title: String(args.q ?? args.from_lat ?? '位置'), data: { markers } } };
        }
      }
      if (h.card === 'kv' && val && typeof val === 'object' && !Array.isArray(val)) {
        const entries = Object.entries(val as Record<string, unknown>)
          .slice(0, 12)
          .map(([k, v]) => ({ label: k, value: typeof v === 'string' ? v : JSON.stringify(v) }));
        if (entries.length) {
          return { text: entries.map((e) => `${e.label}: ${e.value}`).join('\n'), card: { kind: 'kv', title: t.label, data: { entries } } };
        }
      }
      if (h.card === 'gallery' && Array.isArray(val)) {
        const images = (val as Array<Record<string, unknown>>)
          .map((x) => ({ url: String(x?.url ?? x?.src ?? ''), caption: typeof x?.caption === 'string' ? x.caption : typeof x?.scene === 'string' ? x.scene : '' }))
          .filter((x) => /^https?:\/\/|^\/~plugins\//.test(x.url))
          .slice(0, 8);
        if (images.length) {
          return { text: `返回 ${images.length} 张图片`, card: { kind: 'gallery', title: t.label, data: { images } } };
        }
      }
      if (h.card === 'html' && typeof val === 'string') {
        return {
          text: `返回 HTML 交互视图（${val.length} 字）`,
          card: { kind: 'html', title: t.label, data: { html: val, height: cardHeight, pluginId: m.id } },
        };
      }
      if (h.card === 'iframe' && typeof h.cardSrc === 'string' && h.cardSrc.startsWith('/~plugins/')) {
        return {
          text: typeof val === 'string' ? val : JSON.stringify(val, null, 1).slice(0, 4000),
          card: { kind: 'iframe', title: t.label, data: { src: h.cardSrc, height: cardHeight, pluginId: m.id } },
        };
      }
      return typeof val === 'string' ? val : JSON.stringify(val, null, 1).slice(0, maxChars);
    },
  }));
  return {
    id: m.id,
    title: m.name,
    desc: m.description || (m.tools?.length ? `插件：${m.tools.map((t) => t.label).join('、')}` : '交互面板应用插件'),
    tools,
    status: async () => ({
      available: m.enabled !== false,
      detail: `${m.enabled === false ? '已停用 · ' : ''}插件 ${m.version}${m.uiPath ? ' · 含面板' : ''}`,
    }),
  };
}
