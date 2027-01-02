/**
 * 扩展内置能力：
 * 1. html_preview — AI 实时渲染可交互 HTML/CSS/JS 单页应用，自动入应用架；
 * 2. map — 内建地图搜索（含地铁站/周边）、路线规划（地铁公交/步行/驾车）与交互地图卡片；
 * 3. self_ops — AI 自主操作自由度：脱敏读配置、热修改配置（带快照回滚）、模型自管理、
 *    记忆读写、热部署插件（manifest + 静态 HTML/JS 面板）、打开工作台面板与会话管理。
 */
import type { Capability } from './capabilities.ts';
import type { NativeBridge } from './bridge.ts';
import type { ToolOutput } from './loop.ts';
import type { ModelCapabilities } from './model-catalog.ts';
import type { PluginManifest } from './plugins.ts';
import { getProviderFailover, getProviderKeys, getProviderModels, normalizeSettings, resolveImageGenConfig, type Settings } from './settings.ts';
import { formatDistance, formatDuration, g2w, w2g } from './map-engine.ts';
import { panelRuntime } from './panel-runtime.ts';
import type { ArtifactDoc, GalleryItemDoc, InteractiveCardPayload, InteractiveField, ModelRef, ThinkingEffort, ToolCardData } from './types.ts';
import { buildMemoryTools, type MemoryToolsHost } from './memory/tools.ts';
import type { PanelTemplateKv } from './panel-templates.ts';

// P3：模板引擎（panel-templates/study/study-presets 全链）按需动态加载。
// 工具 description 用固定 brief 字符串（与 BUILTIN_PANEL_TEMPLATES 的 id/name 一致，
// 由 panel-templates.test 的守恒用例锁住防漂移），不再静态拖入模板数据。

export interface ConfigSnapshot {
  id: string;
  at: number;
  reason: string;
  settings: Settings;
  plugins: PluginManifest[];
}

export interface SelfOpsHost {
  bridge: NativeBridge;
  getSettings: () => Settings;
  updateSettings: (next: Settings, snapshotReason?: string) => void;
  listSnapshots: () => ConfigSnapshot[];
  rollbackSnapshot: (id?: string) => { ok: boolean; reason?: string; error?: string };
  getMemory: () => string[];
  saveMemory: (items: string[]) => void;
  listPlugins: () => PluginManifest[];
  deployPlugin: (manifest: unknown, files?: Record<string, string>) => Promise<{ ok: boolean; manifest?: PluginManifest; uiUrl?: string; error?: string }>;
  removePlugin: (id: string) => Promise<void>;
  saveArtifact: (doc: {
    id?: string;
    title: string;
    html: string;
    pinned?: boolean;
    sessionId?: string;
    templateId?: string;
    templateData?: Record<string, unknown>;
  }) => Promise<ArtifactDoc>;
  listArtifacts: () => Promise<ArtifactDoc[]>;
  /** 可选：与演播台互通的共享模板库 KV（plugin_kv['study']） */
  templateKv?: PanelTemplateKv;
  /** 可选：render_html 产出新交互面板后的宿主回调（如在 floating 模式下自动以悬浮浮窗打开） */
  onHtmlRendered?: (item: {
    title: string;
    html: string;
    appId?: string;
    templateId?: string;
    initialData?: unknown;
  }) => void;
  openPanel: (panelId: string, mode?: 'sheet' | 'dock', props?: Record<string, unknown>) => void;
  getCurrentSessionId: () => string | null;
  manageSession: (op: { action: 'rename' | 'pin' | 'lock_model'; title?: string; pinned?: boolean; modelRef?: ModelRef | null }) => Promise<string>;
  /** 发起真实挂起等待的交互卡（question / form / confirm），等待用户提交/跳过/超时 */
  askInteractive: (payload: InteractiveCardPayload, signal?: AbortSignal) => Promise<Record<string, unknown>>;
  /** 直接调手机配置的画图模型生图，可选收入本地画廊 */
  drawImage: (opts: { prompt: string; size?: string; n?: number; usePersona?: boolean; addToGallery?: boolean }) => Promise<GalleryItemDoc[]>;
  /** 可选：读取 App 运行时全景状态（页面/弹层/会话/界面开关/能力状态） */
  getAppState?: () => Record<string, unknown>;
  /** 可选：统一执行全量 App 热控动作（界面/主题/CSS/导航/会话/压缩/插件文件/斜杠命令/备份等） */
  runAppAction?: (action: string, params: Record<string, unknown>) => Promise<unknown>;
  /** 可选：列出所有已知内建与插件面板清单 */
  listKnownPanels?: () => Array<{ id: string; title: string; kind: 'builtin' | 'plugin' }>;
  /** 可选：新版结构化长期记忆与跨会话检索宿主 */
  memoryToolsHost?: MemoryToolsHost;
}

/** 脱敏后的设置视图：严禁向模型暴露任何明文 API Key / Token / Secret。 */
export function sanitizeSettingsForAi(s: Settings): Record<string, unknown> {
  return {
    activeProvider: s.activeProvider,
    activeModelRef: s.activeModelRef,
    providers: s.providers.map((p) => {
      const keys = getProviderKeys(p);
      return {
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        hasApiKey: keys.some((k) => k.enabled && !!k.key.trim()) || !!p.apiKey,
        keyCount: keys.length,
        enabledKeyCount: keys.filter((k) => k.enabled && !!k.key.trim()).length,
        activeKeyId: p.activeKeyId ?? null,
        keyFailover: getProviderFailover(p),
        apiKeys: keys.map((k) => ({
          id: k.id,
          ...(k.label ? { label: k.label } : {}),
          enabled: k.enabled,
          hasKey: !!k.key.trim(),
        })),
        protocol: p.protocol,
        chatPath: p.chatPath,
        activeModel: p.activeModel,
        enabled: p.enabled,
        models: getProviderModels(p).map((m) => ({
          id: m.id,
          label: m.label,
          protocol: m.protocol,
          capabilities: m.capabilities,
        })),
      };
    }),
    systemPrompt: s.systemPrompt,
    promptMode: s.promptMode,
    promptTags: s.promptTags,
    activePromptTagIds: s.activePromptTagIds,
    maxSteps: s.maxSteps,
    contextChars: s.contextChars,
    requestTimeoutSec: s.requestTimeoutSec,
    caps: s.caps,
    autonomyMode: s.autonomyMode,
    longRun: s.longRun,
    enterToSend: s.enterToSend,
    quickPhrases: s.quickPhrases,
    trustedLocalHosts: s.trustedLocalHosts,
    pluginSecretKeys: Object.keys(s.pluginSecrets),
    computer: {
      baseUrl: s.computer.baseUrl,
      hasToken: !!s.computer.token,
      askFirst: s.computer.askFirst,
      name: s.computer.name,
      workspaces: s.computer.workspaces,
      defaultWorkspace: s.computer.defaultWorkspace,
    },
    galleryDock: {
      ...s.galleryDock,
      imageApiKey: s.galleryDock.imageApiKey ? '***' : '',
      hasImageApiKey: !!s.galleryDock.imageApiKey,
      token: s.galleryDock.token ? '***' : '',
      hasToken: !!s.galleryDock.token,
    },
    novel: s.novel,
    runtime: s.runtime,
    timeouts: s.timeouts,
    attachments: s.attachments,
    map: {
      ...s.map,
      amapWebKey: s.map.amapWebKey ? '***' : '',
      hasAmapWebKey: !!s.map.amapWebKey,
    },
    stt: {
      ...s.stt,
      apiKey: s.stt.apiKey ? '***' : '',
      hasApiKey: !!s.stt.apiKey,
    },
    tts: {
      ...s.tts,
      providers: s.tts.providers.map((p) => ({
        ...p,
        apiKey: p.apiKey ? '***' : '',
        hasApiKey: !!p.apiKey,
      })),
    },
    vision: {
      ...s.vision,
      apiKey: s.vision.apiKey ? '***' : '',
      hasApiKey: !!s.vision.apiKey,
    },
    webSearch: {
      ...s.webSearch,
      apiKey: s.webSearch.apiKey ? '***' : '',
      hasApiKey: !!s.webSearch.apiKey,
    },
    followup: s.followup,
    translate: s.translate,
    ui: s.ui,
    appearance: s.appearance,
    ctxPolicy: s.ctxPolicy,
    study: s.study,
  };
}

/** 受保护字段集合：AI 不可通过 config_patch 直接覆写明文凭证。 */
const BLOCKED_TOP_KEYS = new Set(['providers', 'pluginSecrets', 'v']);

/** 安全深度合并配置补丁，并走 normalizeSettings 保证类型与范围合法。 */
export function deepMergeSettingsPatch(cur: Settings, patch: Record<string, unknown>): Settings {
  const next: Record<string, unknown> = { ...cur };
  const nestedObjKeys = new Set(['runtime', 'timeouts', 'attachments', 'novel', 'caps', 'study', 'appearance', 'ctxPolicy', 'followup', 'translate']);
  for (const [k, v] of Object.entries(patch)) {
    if (BLOCKED_TOP_KEYS.has(k)) continue;
    if (k === 'ui' && v && typeof v === 'object' && !Array.isArray(v)) {
      const u = v as Record<string, unknown>;
      const mergedUi: Record<string, unknown> = { ...cur.ui, ...u };
      if (u.chrome && typeof u.chrome === 'object' && !Array.isArray(u.chrome)) {
        mergedUi.chrome = { ...cur.ui.chrome, ...(u.chrome as Record<string, unknown>) };
      }
      if (u.orbs && typeof u.orbs === 'object' && !Array.isArray(u.orbs)) {
        mergedUi.orbs = { ...cur.ui.orbs, ...(u.orbs as Record<string, unknown>) };
      }
      next.ui = mergedUi;
      continue;
    }
    if (k === 'map' && v && typeof v === 'object' && !Array.isArray(v)) {
      const m = { ...(v as Record<string, unknown>) };
      if (!m.amapWebKey || m.amapWebKey === '***') delete m.amapWebKey;
      next.map = { ...cur.map, ...m };
      continue;
    }
    if (k === 'stt' && v && typeof v === 'object' && !Array.isArray(v)) {
      const st = { ...(v as Record<string, unknown>) };
      if (!st.apiKey || st.apiKey === '***') delete st.apiKey;
      next.stt = { ...cur.stt, ...st };
      continue;
    }
    if (k === 'tts' && v && typeof v === 'object' && !Array.isArray(v)) {
      const tt = { ...(v as Record<string, unknown>) };
      if (Array.isArray(tt.providers)) {
        const prevMap = new Map(cur.tts.providers.map((p) => [p.id, p]));
        tt.providers = (tt.providers as Array<Record<string, unknown>>).map((p) => {
          const prev = prevMap.get(String(p?.id ?? ''));
          if (!p?.apiKey || p.apiKey === '***') {
            return { ...p, apiKey: prev?.apiKey ?? '' };
          }
          return p;
        });
      }
      next.tts = { ...cur.tts, ...tt };
      continue;
    }
    if (k === 'vision' && v && typeof v === 'object' && !Array.isArray(v)) {
      const vs = { ...(v as Record<string, unknown>) };
      if (!vs.apiKey || vs.apiKey === '***') delete vs.apiKey;
      next.vision = { ...cur.vision, ...vs };
      continue;
    }
    if (k === 'webSearch' && v && typeof v === 'object' && !Array.isArray(v)) {
      const ws = { ...(v as Record<string, unknown>) };
      if (!ws.apiKey || ws.apiKey === '***') delete ws.apiKey;
      next.webSearch = { ...cur.webSearch, ...ws };
      continue;
    }
    if (k === 'galleryDock' && v && typeof v === 'object' && !Array.isArray(v)) {
      const g = { ...(v as Record<string, unknown>) };
      if (!g.token || g.token === '***') delete g.token;
      if (!g.imageApiKey || g.imageApiKey === '***') delete g.imageApiKey;
      next.galleryDock = { ...cur.galleryDock, ...g };
      continue;
    }
    if (k === 'computer' && v && typeof v === 'object' && !Array.isArray(v)) {
      const c = { ...(v as Record<string, unknown>) };
      delete c.token; // 不允许覆盖电脑令牌
      next.computer = { ...cur.computer, ...c };
      continue;
    }
    if (nestedObjKeys.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      const prevObj = (cur as unknown as Record<string, Record<string, unknown>>)[k] ?? {};
      next[k] = { ...prevObj, ...(v as Record<string, unknown>) };
      continue;
    }
    next[k] = v;
  }
  return normalizeSettings(next);
}

type Args = Record<string, unknown>;
const str = (a: Args, k: string): string => (typeof a[k] === 'string' ? (a[k] as string).trim() : '');
const num = (a: Args, k: string): number | undefined => (typeof a[k] === 'number' && Number.isFinite(a[k]) ? (a[k] as number) : undefined);

// ---------- 地图 / 地铁出行辅助 ----------

export interface MapSearchItem {
  name: string;
  address: string;
  lat: number;
  lon: number;
  gcj: boolean;
  type?: string;
  distance?: number;
  tel?: string;
  province?: string;
  city?: string;
  district?: string;
  businessArea?: string;
  rating?: string;
  cost?: string;
  poiId?: string;
  source?: 'amap-poi' | 'amap-geo' | 'osm';
}

export interface RegeoResult {
  formattedAddress: string;
  province: string;
  city: string;
  district: string;
  township: string;
  street: string;
  businessAreas: string[];
  nearbyPois: Array<{ name: string; type: string; distance: number; address: string }>;
  lat: number;
  lon: number;
  gcj: boolean;
}

export interface WeatherResult {
  city: string;
  province?: string;
  adcode?: string;
  reportTime?: string;
  source?: 'amap' | 'open-meteo';
  current: { temp: string; weather: string; wind: string; humidity: string };
  days: Array<{ date: string; dayweather: string; nightweather?: string; daytemp: string; nighttemp: string }>;
}

export function describeAmapError(info?: string, infocode?: string): string {
  const code = String(infocode ?? '');
  const raw = String(info ?? '').trim();
  if (code === '10001' || raw === 'INVALID_USER_KEY') return '高德 Key 无效，请检查是否填写完整或有多余空格';
  if (code === '10009' || raw === 'USERKEY_PLAT_NOMATCH') return '高德 Key 平台类型不匹配：必须在高德开放平台申请「Web 服务」类型 Key（不能用 Web端 JS API Key）';
  if (code === '10003' || raw === 'DAILY_QUERY_OVER_LIMIT') return '高德 Key 今日调用次数已达上限';
  if (code === '10004' || raw === 'ACCESS_TOO_FREQUENT') return '高德 API 请求过于频繁，请稍后再试';
  if (code === '10010' || raw === 'IP_QUERY_OVER_LIMIT') return '高德 Key IP 白名单或配额受限';
  return `高德服务报错：${raw || '未知错误'}${code ? `（${code}）` : ''}`;
}

function cleanAmapStr(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean).join(' / ');
  return '';
}

function parseAmapPoi(p: Record<string, unknown>, fallbackName: string): MapSearchItem | null {
  const loc = typeof p.location === 'string' ? p.location.split(',').map(Number) : [];
  if (loc.length !== 2 || !Number.isFinite(loc[0]) || !Number.isFinite(loc[1])) return null;
  const biz = p.biz_ext && typeof p.biz_ext === 'object' ? (p.biz_ext as Record<string, unknown>) : {};
  const addr = cleanAmapStr(p.address) || cleanAmapStr(p.adname);
  return {
    name: cleanAmapStr(p.name) || fallbackName,
    address: addr,
    lon: loc[0],
    lat: loc[1],
    gcj: true,
    type: cleanAmapStr(p.type) || undefined,
    distance: p.distance !== undefined && p.distance !== '' && !Array.isArray(p.distance) && Number.isFinite(Number(p.distance))
      ? Number(p.distance)
      : undefined,
    tel: cleanAmapStr(p.tel) || undefined,
    province: cleanAmapStr(p.pname) || undefined,
    city: cleanAmapStr(p.cityname) || undefined,
    district: cleanAmapStr(p.adname) || undefined,
    businessArea: cleanAmapStr(p.business_area) || undefined,
    rating: cleanAmapStr(biz.rating) || undefined,
    cost: cleanAmapStr(biz.cost) || undefined,
    poiId: cleanAmapStr(p.id) || undefined,
    source: 'amap-poi',
  };
}

export async function searchPlaces(
  host: { bridge: Pick<NativeBridge, 'relay'>; getSettings: () => Settings },
  query: string,
  opts: { city?: string; aroundLat?: number; aroundLon?: number; radius?: number; inputGcj?: boolean } = {},
): Promise<MapSearchItem[]> {
  const mapCfg = host.getSettings().map;
  const useAmap = !!mapCfg.amapWebKey && mapCfg.provider !== 'osm';

  // 1. 高德 Web 服务（配了 amapWebKey 且未手动切 OSM 时：一阶 POI + 二阶地理编码；报错直出不跌落必超时的 OSM）
  if (useAmap) {
    const key = encodeURIComponent(mapCfg.amapWebKey.trim());
    const kw = encodeURIComponent(query);
    let url = '';
    if (opts.aroundLat !== undefined && opts.aroundLon !== undefined) {
      const [gLon, gLat] = opts.inputGcj ? [opts.aroundLon, opts.aroundLat] : w2g(opts.aroundLon, opts.aroundLat);
      const rad = Math.min(50_000, Math.max(200, opts.radius ?? 3000));
      url = `https://restapi.amap.com/v3/place/around?key=${key}&location=${gLon.toFixed(6)},${gLat.toFixed(6)}&keywords=${kw}&radius=${rad}&offset=8&extensions=all`;
    } else {
      const city = encodeURIComponent(opts.city || mapCfg.transitCity || '');
      url = `https://restapi.amap.com/v3/place/text?key=${key}&keywords=${kw}${city ? `&city=${city}` : ''}&offset=8&extensions=all`;
    }
    const res = await host.bridge.relay({ url, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 15_000 });
    if (!res.ok) throw new Error(`高德地点搜索返回 HTTP ${res.status}`);
    const j = (await res.json()) as { status?: string; info?: string; infocode?: string; pois?: Array<Record<string, unknown>> };
    if (j.status !== '1') throw new Error(describeAmapError(j.info, j.infocode));
    const out = (Array.isArray(j.pois) ? j.pois : [])
      .map((p) => parseAmapPoi(p, query))
      .filter((x): x is MapSearchItem => !!x);
    if (out.length) return out;

    // 二阶回退：高德地理编码（查具体门牌/地名）
    const cityParam = encodeURIComponent(opts.city || mapCfg.transitCity || '');
    const geoUrl = `https://restapi.amap.com/v3/geocode/geo?key=${key}&address=${kw}${cityParam ? `&city=${cityParam}` : ''}`;
    const geoRes = await host.bridge.relay({ url: geoUrl, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 15_000 });
    if (geoRes.ok) {
      const gj = (await geoRes.json()) as { status?: string; geocodes?: Array<Record<string, unknown>> };
      if (gj.status === '1' && Array.isArray(gj.geocodes)) {
        const geoOut: MapSearchItem[] = [];
        for (const g of gj.geocodes.slice(0, 5)) {
          const loc = typeof g.location === 'string' ? g.location.split(',').map(Number) : [];
          if (loc.length === 2 && Number.isFinite(loc[0]) && Number.isFinite(loc[1])) {
            geoOut.push({
              name: cleanAmapStr(g.formatted_address) || query,
              address: [cleanAmapStr(g.province), cleanAmapStr(g.city), cleanAmapStr(g.district), cleanAmapStr(g.street)].filter(Boolean).join(''),
              lon: loc[0],
              lat: loc[1],
              gcj: true,
              province: cleanAmapStr(g.province) || undefined,
              city: cleanAmapStr(g.city) || undefined,
              district: cleanAmapStr(g.district) || undefined,
              source: 'amap-geo',
            });
          }
        }
        return geoOut;
      }
    }
    return [];
  }

  // 2. 未配高德 Key 或明确切到 OSM：走 OSM Nominatim（国内网络可能超时，失败时明确指引配高德 Key）
  const qWithCity = opts.city && !query.includes(opts.city) ? `${opts.city} ${query}` : query;
  const tpl = mapCfg.geocodeUrl || 'https://nominatim.openstreetmap.org/search?q={q}&format=json&limit=5';
  const url = tpl.replace(/\{q\}/g, encodeURIComponent(qWithCity));
  let res: Response;
  try {
    res = await host.bridge.relay({
      url,
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'PolarisPhone/1.1' },
      timeoutMs: 12_000,
    });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    throw new Error(`公开地图搜索（OSM）连接失败：${detail}。国内网络建议在「工作台 → 地图 → 底图配置」填入高德 Web 服务 Key。`);
  }
  if (!res.ok) throw new Error(`公开地图搜索返回 HTTP ${res.status}（国内建议配置高德 Web 服务 Key）`);
  const arr = (await res.json()) as Array<Record<string, unknown>>;
  if (!Array.isArray(arr)) return [];
  return arr
    .map((e) => ({
      name: String(e.name ?? e.display_name ?? query).split(',')[0].slice(0, 40),
      address: String(e.display_name ?? ''),
      lat: Number(e.lat),
      lon: Number(e.lon),
      gcj: false,
      source: 'osm' as const,
    }))
    .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lon))
    .slice(0, 8);
}

/** 高德逆地理编码：经纬度 → 省市区街道门牌、商圈与周边地标（默认入参 WGS84 自动 w2g 纠偏） */
export async function regeoLocation(
  host: { bridge: Pick<NativeBridge, 'relay'>; getSettings: () => Settings },
  lat: number,
  lon: number,
  opts: { coord?: 'wgs' | 'gcj' } = {},
): Promise<RegeoResult> {
  const mapCfg = host.getSettings().map;
  if (!mapCfg.amapWebKey) {
    throw new Error('逆地理反查地址需要配置高德 Web 服务 Key（在「工作台 → 地图 → 底图配置」填写）');
  }
  const isGcj = opts.coord === 'gcj';
  const [gLon, gLat] = isGcj ? [lon, lat] : w2g(lon, lat);
  const key = encodeURIComponent(mapCfg.amapWebKey.trim());
  const url = `https://restapi.amap.com/v3/geocode/regeo?key=${key}&location=${gLon.toFixed(6)},${gLat.toFixed(6)}&extensions=all&radius=500`;
  const res = await host.bridge.relay({ url, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 15_000 });
  if (!res.ok) throw new Error(`高德逆地理返回 HTTP ${res.status}`);
  const j = (await res.json()) as {
    status?: string;
    info?: string;
    infocode?: string;
    regeocode?: {
      formatted_address?: string;
      addressComponent?: {
        province?: unknown;
        city?: unknown;
        district?: unknown;
        township?: unknown;
        streetNumber?: { street?: unknown; number?: unknown };
        businessAreas?: Array<{ name?: unknown }>;
      };
      pois?: Array<{ name?: unknown; type?: unknown; distance?: unknown; address?: unknown }>;
    };
  };
  if (j.status !== '1' || !j.regeocode) throw new Error(describeAmapError(j.info, j.infocode));
  const comp = j.regeocode.addressComponent ?? {};
  const st = comp.streetNumber ?? {};
  const businessAreas = Array.isArray(comp.businessAreas)
    ? comp.businessAreas.map((b) => cleanAmapStr(b?.name)).filter(Boolean)
    : [];
  const nearbyPois = (Array.isArray(j.regeocode.pois) ? j.regeocode.pois : [])
    .slice(0, 5)
    .map((p) => ({
      name: cleanAmapStr(p?.name),
      type: cleanAmapStr(p?.type),
      distance: Number(p?.distance ?? 0) || 0,
      address: cleanAmapStr(p?.address),
    }))
    .filter((p) => !!p.name);
  return {
    formattedAddress: cleanAmapStr(j.regeocode.formatted_address),
    province: cleanAmapStr(comp.province),
    city: cleanAmapStr(comp.city) || cleanAmapStr(comp.province),
    district: cleanAmapStr(comp.district),
    township: cleanAmapStr(comp.township),
    street: `${cleanAmapStr(st.street)}${cleanAmapStr(st.number)}`.trim(),
    businessAreas,
    nearbyPois,
    lat: gLat,
    lon: gLon,
    gcj: true,
  };
}

/** 验证高德 Web 服务 Key 是否可用并给出延迟与平台类型诊断 */
export async function testAmapKey(
  host: { bridge: Pick<NativeBridge, 'relay'> },
  amapWebKey: string,
): Promise<{ ok: boolean; message: string; ms: number }> {
  const key = amapWebKey.trim();
  if (!key) return { ok: false, message: '请先填写高德 Web 服务 Key', ms: 0 };
  const t0 = Date.now();
  try {
    const url = `https://restapi.amap.com/v3/geocode/geo?key=${encodeURIComponent(key)}&address=${encodeURIComponent('深圳市民中心')}`;
    const res = await host.bridge.relay({ url, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 12_000 });
    const ms = Date.now() - t0;
    if (!res.ok) return { ok: false, message: `HTTP ${res.status}`, ms };
    const j = (await res.json()) as { status?: string; info?: string; infocode?: string; geocodes?: Array<{ formatted_address?: string }> };
    if (j.status !== '1') return { ok: false, message: describeAmapError(j.info, j.infocode), ms };
    const hit = j.geocodes?.[0]?.formatted_address || '解析成功';
    return { ok: true, message: `高德 Web 服务 Key 可用（${ms} ms，示例：${hit}）`, ms };
  } catch (e) {
    return { ok: false, message: `连接高德失败：${e instanceof Error ? e.message : String(e)}`, ms: Date.now() - t0 };
  }
}

export interface RoutePlanResult {
  mode: 'driving' | 'walking' | 'transit';
  distanceMeters: number;
  durationSec: number;
  polyline: string;
  summary: string;
  steps: string[];
  markers: Array<{ name: string; lat: number; lon: number; gcj: boolean }>;
}

export async function planRoute(
  host: { bridge: Pick<NativeBridge, 'relay'>; getSettings: () => Settings },
  params: {
    fromLat: number;
    fromLon: number;
    toLat: number;
    toLon: number;
    fromName?: string;
    toName?: string;
    mode?: 'driving' | 'walking' | 'transit';
    city?: string;
    inputGcj?: boolean;
  },
): Promise<RoutePlanResult> {
  const mode = params.mode ?? 'transit';
  const mapCfg = host.getSettings().map;

  // 1. 高德路线规划（配了 amapWebKey 且未切 OSM：支持地铁/公交、步行、驾车；报错直出不跌落 OSM）
  if (mapCfg.amapWebKey && mapCfg.provider !== 'osm') {
    const key = encodeURIComponent(mapCfg.amapWebKey.trim());
    const [fLon, fLat] = params.inputGcj ? [params.fromLon, params.fromLat] : w2g(params.fromLon, params.fromLat);
    const [tLon, tLat] = params.inputGcj ? [params.toLon, params.toLat] : w2g(params.toLon, params.toLat);
    const origin = `${fLon.toFixed(6)},${fLat.toFixed(6)}`;
    const dest = `${tLon.toFixed(6)},${tLat.toFixed(6)}`;

    if (mode === 'transit') {
      const city = encodeURIComponent(params.city || mapCfg.transitCity || '北京');
      const url = `https://restapi.amap.com/v3/direction/transit/integrated?key=${key}&origin=${origin}&destination=${dest}&city=${city}&strategy=0`;
      const res = await host.bridge.relay({ url, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 15_000 });
      if (!res.ok) throw new Error(`高德公交规划返回 HTTP ${res.status}`);
      const j = (await res.json()) as {
        status?: string;
        info?: string;
        infocode?: string;
        route?: {
          distance?: string;
          taxi_cost?: string;
          transits?: Array<{
            duration?: string;
            distance?: string;
            walking_distance?: string;
            cost?: string;
            segments?: Array<{
              walking?: { distance?: string; steps?: Array<{ instruction?: string; polyline?: string }> };
              bus?: { buslines?: Array<{ name?: string; departure_stop?: { name?: string }; arrival_stop?: { name?: string }; via_num?: string; polyline?: string }> };
              railway?: { name?: string; departure_stop?: { name?: string }; arrival_stop?: { name?: string } };
            }>;
          }>;
        };
      };
      if (j.status !== '1') throw new Error(describeAmapError(j.info, j.infocode));
      const tr = j.route?.transits?.[0];
      if (!tr) throw new Error(`高德未找到从「${params.fromName || '起点'}」到「${params.toName || '终点'}」的公交/地铁方案（请确认城市「${params.city || mapCfg.transitCity || '北京'}」是否正确，或改用驾车/步行）`);
      const polylines: string[] = [];
      const steps: string[] = [];
      for (const seg of tr.segments ?? []) {
        const line = seg.bus?.buslines?.[0];
        if (line?.name) {
          steps.push(`乘坐 ${line.name}：${line.departure_stop?.name ?? '上车站'} → ${line.arrival_stop?.name ?? '下车站'}${line.via_num ? `（${line.via_num} 站）` : ''}`);
          if (line.polyline) polylines.push(line.polyline);
        } else if (seg.railway?.name) {
          steps.push(`乘坐 ${seg.railway.name}：${seg.railway.departure_stop?.name ?? ''} → ${seg.railway.arrival_stop?.name ?? ''}`);
        } else if (seg.walking?.distance && Number(seg.walking.distance) > 20) {
          steps.push(`步行 ${formatDistance(Number(seg.walking.distance))}`);
          for (const ws of seg.walking.steps ?? []) if (ws.polyline) polylines.push(ws.polyline);
        }
      }
      const dist = Number(tr.distance ?? j.route?.distance ?? 0);
      const dur = Number(tr.duration ?? 0);
      const cost = tr.cost && Number(tr.cost) > 0 ? ` · 票价约 ¥${tr.cost}` : '';
      const walk = tr.walking_distance && Number(tr.walking_distance) > 0 ? ` · 步行 ${formatDistance(Number(tr.walking_distance))}` : '';
      return {
        mode: 'transit',
        distanceMeters: dist,
        durationSec: dur,
        polyline: polylines.join('|'),
        summary: `公交/地铁：全程 ${formatDistance(dist)}，约 ${formatDuration(dur)}${cost}${walk}`,
        steps,
        markers: [
          { name: params.fromName || '起点', lat: fLat, lon: fLon, gcj: true },
          { name: params.toName || '终点', lat: tLat, lon: tLon, gcj: true },
        ],
      };
    } else {
      const ep = mode === 'walking' ? 'walking' : 'driving';
      const url = `https://restapi.amap.com/v3/direction/${ep}?key=${key}&origin=${origin}&destination=${dest}`;
      const res = await host.bridge.relay({ url, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 15_000 });
      if (!res.ok) throw new Error(`高德路线规划返回 HTTP ${res.status}`);
      const j = (await res.json()) as {
        status?: string;
        info?: string;
        infocode?: string;
        route?: {
          taxi_cost?: string;
          paths?: Array<{ distance?: string; duration?: string; traffic_lights?: string; tolls?: string; steps?: Array<{ instruction?: string; polyline?: string }> }>;
        };
      };
      if (j.status !== '1') throw new Error(describeAmapError(j.info, j.infocode));
      const p = j.route?.paths?.[0];
      if (!p) throw new Error('高德未能规划出路线');
      const dist = Number(p.distance ?? 0);
      const dur = Number(p.duration ?? 0);
      const steps = (p.steps ?? []).map((x) => x.instruction || '').filter(Boolean).slice(0, 12);
      const polyline = (p.steps ?? []).map((x) => x.polyline || '').filter(Boolean).join('|');
      const extra: string[] = [];
      if (mode === 'driving' && j.route?.taxi_cost && Number(j.route.taxi_cost) > 0) extra.push(`打车约 ¥${Math.round(Number(j.route.taxi_cost))}`);
      if (p.traffic_lights && Number(p.traffic_lights) > 0) extra.push(`红绿灯 ${p.traffic_lights} 个`);
      if (p.tolls && Number(p.tolls) > 0) extra.push(`过路费 ¥${p.tolls}`);
      return {
        mode,
        distanceMeters: dist,
        durationSec: dur,
        polyline,
        summary: `${mode === 'walking' ? '步行' : '驾车'}：全程 ${formatDistance(dist)}，约 ${formatDuration(dur)}${extra.length ? ` · ${extra.join(' · ')}` : ''}`,
        steps,
        markers: [
          { name: params.fromName || '起点', lat: fLat, lon: fLon, gcj: true },
          { name: params.toName || '终点', lat: tLat, lon: tLon, gcj: true },
        ],
      };
    }
  }

  // 2. 兜底 OSRM 公共路线（免 Key；公交模式在无高德 Key 时给出提示并回退到步行/驾车估算）
  const [wFromLon, wFromLat] = params.inputGcj ? g2w(params.fromLon, params.fromLat) : [params.fromLon, params.fromLat];
  const [wToLon, wToLat] = params.inputGcj ? g2w(params.toLon, params.toLat) : [params.toLon, params.toLat];
  const profile = mode === 'walking' ? 'foot' : 'driving';
  const base = (mapCfg.routeUrl || 'https://router.project-osrm.org/route/v1').replace(/\/+$/, '');
  const url = `${base}/${profile}/${wFromLon},${wFromLat};${wToLon},${wToLat}?overview=full&geometries=geojson&steps=true`;
  const res = await host.bridge.relay({ url, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 15_000 });
  if (!res.ok) throw new Error(`路线规划返回 HTTP ${res.status}`);
  const j = (await res.json()) as {
    routes?: Array<{
      distance?: number;
      duration?: number;
      geometry?: { coordinates?: Array<[number, number]> };
      legs?: Array<{ steps?: Array<{ name?: string; distance?: number }> }>;
    }>;
  };
  const route = j.routes?.[0];
  if (!route) throw new Error('未能规划出路线');
  const coords = route.geometry?.coordinates ?? [];
  const polyline = coords
    .map(([lo, la]) => {
      const [glo, gla] = mapCfg.provider === 'osm' ? [lo, la] : w2g(lo, la);
      return `${glo.toFixed(6)},${gla.toFixed(6)}`;
    })
    .join(';');
  const dist = Number(route.distance ?? 0);
  const dur = Number(route.duration ?? 0);
  const steps = (route.legs?.[0]?.steps ?? [])
    .filter((s) => s.name)
    .slice(0, 10)
    .map((s) => `沿 ${s.name} 行进 ${formatDistance(Number(s.distance ?? 0))}`);
  const modeNote = mode === 'transit' ? '（未配置高德 Web Key，已用路网距离估算；在地图面板填入高德 Key 可查实时地铁/公交换乘）' : '';
  return {
    mode,
    distanceMeters: dist,
    durationSec: dur,
    polyline,
    summary: `${mode === 'walking' ? '步行' : mode === 'transit' ? '参考路线' : '驾车'}：全程 ${formatDistance(dist)}，约 ${formatDuration(dur)}${modeNote}`,
    steps,
    markers: [
      { name: params.fromName || '起点', lat: wFromLat, lon: wFromLon, gcj: false },
      { name: params.toName || '终点', lat: wToLat, lon: wToLon, gcj: false },
    ],
  };
}

/** 查天气：配了高德 Web Key 且未切 OSM 时走高德（不吞错），否则用 Open-Meteo 公开天气 */
export async function queryWeather(
  host: { bridge: Pick<NativeBridge, 'relay'>; getSettings: () => Settings },
  city: string,
): Promise<WeatherResult> {
  const mapCfg = host.getSettings().map;
  const qCity = city.trim() || mapCfg.transitCity || '深圳';

  if (mapCfg.amapWebKey && mapCfg.provider !== 'osm') {
    const key = encodeURIComponent(mapCfg.amapWebKey.trim());
    let adcode = /^\d{6}$/.test(qCity) ? qCity : '';
    if (!adcode) {
      const distRes = await host.bridge.relay({
        url: `https://restapi.amap.com/v3/config/district?key=${key}&keywords=${encodeURIComponent(qCity)}&subdistrict=0`,
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: 12_000,
      });
      if (!distRes.ok) throw new Error(`高德行政区查询返回 HTTP ${distRes.status}`);
      const dj = (await distRes.json()) as { status?: string; info?: string; infocode?: string; districts?: Array<{ adcode?: string }> };
      if (dj.status !== '1') throw new Error(describeAmapError(dj.info, dj.infocode));
      adcode = dj.districts?.[0]?.adcode ?? '';
    }
    if (!adcode) {
      const geoRes = await host.bridge.relay({
        url: `https://restapi.amap.com/v3/geocode/geo?key=${key}&address=${encodeURIComponent(qCity)}`,
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: 12_000,
      });
      if (geoRes.ok) {
        const gj = (await geoRes.json()) as { status?: string; info?: string; infocode?: string; geocodes?: Array<{ adcode?: string }> };
        if (gj.status !== '1') throw new Error(describeAmapError(gj.info, gj.infocode));
        adcode = gj.geocodes?.[0]?.adcode ?? '';
      }
    }
    if (!adcode) throw new Error(`高德未能识别城市「${qCity}」的行政区划码`);
    const [liveR, allR] = await Promise.all([
      host.bridge.relay({ url: `https://restapi.amap.com/v3/weather/weatherInfo?key=${key}&city=${encodeURIComponent(adcode)}&extensions=base`, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 12_000 }),
      host.bridge.relay({ url: `https://restapi.amap.com/v3/weather/weatherInfo?key=${key}&city=${encodeURIComponent(adcode)}&extensions=all`, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 12_000 }),
    ]);
    if (!liveR.ok) throw new Error(`高德天气返回 HTTP ${liveR.status}`);
    const lj = (await liveR.json()) as { status?: string; info?: string; infocode?: string; lives?: Array<Record<string, string>> };
    if (lj.status !== '1') throw new Error(describeAmapError(lj.info, lj.infocode));
    const aj = allR.ok ? ((await allR.json()) as { status?: string; forecasts?: Array<{ province?: string; city?: string; casts?: Array<Record<string, string>> }> }) : null;
    const l = lj.lives?.[0];
    if (!l) throw new Error(`高德未返回「${qCity}」的实时天气数据`);
    return {
      city: l.city || qCity,
      province: l.province || aj?.forecasts?.[0]?.province,
      adcode: l.adcode || adcode,
      reportTime: l.reporttime,
      source: 'amap',
      current: {
        temp: `${l.temperature ?? '--'}°C`,
        weather: l.weather || '—',
        wind: `${l.winddirection ?? ''}${l.windpower ? `${l.windpower}级` : ''}`,
        humidity: `${l.humidity ?? '--'}%`,
      },
      days: (aj?.forecasts?.[0]?.casts ?? []).map((c) => ({
        date: c.date || '',
        dayweather: c.dayweather || '',
        nightweather: c.nightweather || '',
        daytemp: `${c.daytemp ?? '--'}°C`,
        nighttemp: `${c.nighttemp ?? '--'}°C`,
      })),
    };
  }

  // 免 Key 兜底：Nominatim 查经纬度 + Open-Meteo 公开天气
  const places = await searchPlaces(host, qCity);
  if (!places.length) throw new Error(`找不到城市「${qCity}」`);
  const pt = places[0];
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${pt.lat.toFixed(4)}&longitude=${pt.lon.toFixed(4)}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code&daily=temperature_2m_max,temperature_2m_min,weather_code&timezone=auto&forecast_days=4`;
  const res = await host.bridge.relay({ url, method: 'GET', headers: { Accept: 'application/json' }, timeoutMs: 12_000 });
  if (!res.ok) throw new Error(`天气服务返回 HTTP ${res.status}`);
  const j = (await res.json()) as {
    current?: { temperature_2m?: number; relative_humidity_2m?: number; wind_speed_10m?: number; weather_code?: number };
    daily?: { time?: string[]; temperature_2m_max?: number[]; temperature_2m_min?: number[]; weather_code?: number[] };
  };
  const codeText = (c?: number): string => {
    if (c === 0) return '晴';
    if (c === 1 || c === 2) return '多云';
    if (c === 3) return '阴';
    if (c !== undefined && c >= 51 && c <= 67) return '雨';
    if (c !== undefined && c >= 71 && c <= 77) return '雪';
    if (c !== undefined && c >= 80 && c <= 99) return '阵雨/雷雨';
    return '多云';
  };
  const days = (j.daily?.time ?? []).map((date, i) => ({
    date,
    dayweather: codeText(j.daily?.weather_code?.[i]),
    daytemp: `${Math.round(j.daily?.temperature_2m_max?.[i] ?? 0)}°C`,
    nighttemp: `${Math.round(j.daily?.temperature_2m_min?.[i] ?? 0)}°C`,
  }));
  return {
    city: pt.name || qCity,
    current: {
      temp: `${Math.round(j.current?.temperature_2m ?? 0)}°C`,
      weather: codeText(j.current?.weather_code),
      wind: `${Math.round(j.current?.wind_speed_10m ?? 0)} km/h`,
      humidity: `${Math.round(j.current?.relative_humidity_2m ?? 0)}%`,
    },
    days,
  };
}

// ---------- 构建扩展内置能力 ----------

export const SANDBOX_HOST_TOOLS_DOC =
  '地图天气(map_search/map_regeo/map_route/map_show/map_weather)、联网热榜(web_search/web_fetch/web_fetch_batch/hot_radar)、文件表格与媒体(phone_files/temp_files/make_sheet/draw/look/push_media/send_voice/push_video)、设备生活与浏览器(ledger/time_now/device_info/location_get/clipboard_read/speak/translate/phone_hardware/phone_sensors/phone_schedule/browser_open/browser_act)、面板协同(panel_open/panel_state/panel_act)';

export const POLARIS_SDK_DOC =
  '页面（无论是对话交互面板 render_html 还是热部署插件，均享有完全相同的能力）已自动注入 v2.1 完整 window.polaris 宿主能力总线与亮/暗色 CSS 变量（--bg/--surface/--surface-2/--text/--muted/--border/--accent/--danger/--ok，html[data-pl-theme] 与 html[data-pl-layout]）：' +
  '1) 手机文件 polaris.files：pick({accept?,binary?}) 弹系统选择器读任意本机文件（返回 {name,mime,size,text?,base64?}|null）；save(name,content,{mime?,base64?}) 导出保存文本或二进制；saf.{pick(),list(),read(name,{binary?}),write(name,{text?,base64?,mime?}),delete(name)} 读写已授权本机目录；temp.{list(filter?),read(path),write({name,path?,text?,base64?,mime?}),delete(path)} 读写 temp: 临时文件（与对话上传附件/Excel 直接互通）；' +
  '2) 免跨域网络代理 polaris.net：http({url,method?,headers?,body?,timeoutMs?,responseType?:"text"|"json"|"base64"}) 经宿主原生中继发请求彻底绕开 CORS，支持对象 body 自动 JSON 序列化、{secret.密钥名} 密钥注入与二进制 base64 拉取，返回 {ok,status,text,json?,base64?,contentType?,headers}；search(query) 联网搜索、fetchPage(url) 抽网页正文；' +
  '3) 持久化存储 polaris.storage：kv.{get,set,del,keys,clear}、collection(name).{list,get,insert,update,remove,query} 与 onChange(fn)（按 appId/pluginId 自动隔离持久化，注意避免在 onChange 里再次写入造成循环）；' +
  '4) AI 与翻译/识图 polaris.ai：complete({prompt?,messages?,system?,maxTokens?}) 返回 {text,model}；translate({text,from?,to?,engine?}) 返回 {dst,from,to,engine}；vision({prompt?,image?,tempPath?}) 返回 {text,model}；' +
  '5) 媒体/拍照/Excel polaris.media：draw({prompt,size?,n?,usePersona?}) 返回 [{id,url,prompt,model}]；gallery.list()；takePhoto() 拍照返回 {name,mime,dataUrl,base64,tempPath?}；parseSheet({base64?,text?,tempPath?,name?}) 解析 .xlsx/.csv 返回 {format,sheets:[{name,headers,rows}]}；buildSheet({sheets?,headers?,rows?,format?:"xlsx"|"csv",filename?,saveToTemp?}) 生成表格返回 {filename,mime,base64,tempPath?}；' +
  '6) 手机原生能力 polaris.device：info()、location() 返回 {latitude,longitude,accuracy,coord,text}、clipboard.{read(),write(text)}（read 返回 {text}）、notify(title,text)、vibrate(msOrPattern)、speak(text)、openUrl(url)、share({title?,text?,url?})、battery()、network()、hardware(action,args)、sensors(action,args)、schedule(action,args)、saveFile(name,mime,textOrOpts)；' +
  '7) 宿主/弹窗/浏览器/双向操控：polaris.ui.{confirm(title),prompt(title,placeholder)}；polaris.getData()/onData(fn) 读 initialData；polaris.host.{getTheme,onThemeChange,getViewport,getLayoutMode,isFullscreen,setFullscreen,onLayoutChange,openPanel,dockPanel,ask(text,{send:true}),memory:{list,add},session:{current},toast,resize,close}；polaris.panel.{registerActions(specs,handler),setStateSnapshot(obj),emitEvent(name,data),onEvent(name,fn)}；polaris.browser.{open,playVideo,act,close}；' +
  `8) 直调内置宿主工具 polaris.callTool(name,args)：可直接调用本插件工具及宿主白名单工具——${SANDBOX_HOST_TOOLS_DOC}。` +
  '【沙箱硬约束（必守）】① 严禁直调 fetch/XMLHttpRequest/WebSocket（CSP connect-src "none"），所有联网/跨域接口一律用 polaris.net.http(...)；② 严禁 localStorage/sessionStorage/indexedDB/cookie（opaque origin 抛 SecurityError），一律用 polaris.storage；③ 严禁原生 alert/confirm/prompt（无 allow-modals），一律用 polaris.ui.confirm/prompt 或 polaris.host.toast；④ 严禁 eval/new Function（CSP 禁 unsafe-eval）；⑤ 必须单文件自包含 index.html（CSS/JS 全部内联，禁 <script src="app.js"> 相对路径），移动端 390px 友好，严禁 min-height:100vh。';

// 与 BUILTIN_PANEL_TEMPLATES.map(t => `${t.id}(${t.name})`).join(' / ') 逐字一致（守恒用例锁住）
const BUILTIN_TEMPLATE_BRIEF = 'table(交互数据表) / checklist(持久化清单) / dashboard(指标看板) / timeline(行程与时间轴) / calc(多参数计算器)';

export function buildExtendedCapabilities(host: SelfOpsHost): Capability[] {
  const htmlPreview: Capability = {
    id: 'html_preview',
    title: 'HTML 预览与应用',
    desc: '实时渲染可交互 HTML/CSS/JS 单页应用（支持零延迟模板与完整宿主内置能力），并持久保存到应用架',
    tools: [
      {
        name: 'render_html',
        label: '渲染交互页面',
        description:
          `在交互面板中实时渲染可交互页面（默认按用户设置的呈现形态打开：悬浮可折叠球/消息流内嵌/演播室，不挤占聊天区，与热部署插件共享全部宿主内置能力）。支持两种模式（templateId 与 html 二选一）：` +
          `【极速模板模式】传 templateId + 纯 JSON data 即可毫秒级渲染！内置日常模板：${BUILTIN_TEMPLATE_BRIEF}；内置 4 套实战仿真模板（blueprint_sim/case_desk/flow_sim/roleplay_arena）与 6 套可视化模板（curve/stepper/sandbox/match/tree/audio_lab）及所有通过 panel_template/study_template 注册的自定义模板。` +
          `【自由 HTML 模式】当现有模板无法表达时，传完整自包含 html（单文件内联 CSS/JS，适配 390px 手机屏；享完整 window.polaris 宿主能力，联网/存储/弹窗均有沙箱替代 API）。需完整 SDK 方法签名、参数结构、返回值与沙箱红线时，先调 cap_help({ cap: "html_preview" }) 获取。可选 saveAsApp=true 置顶到应用架。`,
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '页面/应用标题' },
            templateId: {
              type: 'string',
              description:
                '极速模板 ID（与 html 二选一，优先使用）：实战仿真 blueprint_sim/case_desk/flow_sim/roleplay_arena；日常 table/checklist/dashboard/timeline/calc；可视化 curve/stepper/sandbox/match/tree/audio_lab；或自定义模板 ID',
            },
            data: {
              type: 'object',
              description: '搭配 templateId 使用的纯数据 JSON 对象（几百字节秒开，自定义模板内用 window.polaris.getData() 读入）',
            },
            challenge: { type: 'string', description: '可选：复用可视化模板时的探索提示或副标题' },
            html: { type: 'string', description: '自由模式：完整 HTML 源码（含内联 <style> 与 <script>）；传了 templateId 时可省略' },
            height: { type: 'number', description: '内嵌预览初始高度（像素，默认 320）' },
            appId: { type: 'string', description: '可选：更新已存在的 HTML 应用 ID（保持相同 appId 可延续其 polaris.storage 数据）' },
            saveAsApp: { type: 'boolean', description: '是否置顶/收藏到应用架，默认 true' },
          },
          required: ['title'],
        },
        capability: 'html_preview',
        risk: 'safe-write',
        summary: (a) => {
          const ttl = str(a, 'title') || '交互面板';
          const tid = str(a, 'templateId');
          return tid ? `${ttl} · 模板 ${tid}` : ttl;
        },
        run: async (a): Promise<ToolOutput> => {
          const title = str(a, 'title') || '交互预览';
          const templateId = str(a, 'templateId');
          const challenge = str(a, 'challenge') || undefined;
          const dataObj = a.data && typeof a.data === 'object' && !Array.isArray(a.data) ? (a.data as Record<string, unknown>) : {};
          let html = typeof a.html === 'string' ? a.html : '';
          let resolvedTemplateId: string | undefined;
          let initialData: Record<string, unknown> | undefined;

          if (templateId) {
            const { resolvePanelTemplate } = await import('./panel-templates.ts');
            const resolved = await resolvePanelTemplate(host.templateKv, templateId, title, dataObj, challenge);
            html = resolved.html;
            resolvedTemplateId = resolved.templateId;
            initialData = resolved.initialData;
          }
          if (!html.trim()) throw new Error('请传入 templateId（配 data）或 html 源码');

          const height = Math.min(720, Math.max(160, num(a, 'height') ?? host.getSettings().ui.defaultCardHeight));
          const saved = await host.saveArtifact({
            id: str(a, 'appId') || undefined,
            title,
            html,
            pinned: a.saveAsApp !== false,
            sessionId: host.getCurrentSessionId() ?? undefined,
            templateId: resolvedTemplateId,
            templateData: resolvedTemplateId ? dataObj : undefined,
          });
          host.onHtmlRendered?.({
            title: saved.title,
            html,
            appId: saved.id,
            templateId: resolvedTemplateId,
            initialData,
          });
          return {
            text: resolvedTemplateId
              ? `已用模板「${resolvedTemplateId}」秒开交互面板「${saved.title}」（应用 ID：${saved.id}，v${saved.version}）。后续只需传同一 appId + templateId + 新 data 即可极速更新且保留本地数据。`
              : `已渲染交互页面「${saved.title}」（应用 ID：${saved.id}，v${saved.version}，共 ${html.length} 字符）。已在消息流内嵌显示并保存到应用架。`,
            card: {
              kind: 'html',
              title: saved.title,
              data: {
                html,
                height,
                appId: saved.id,
                saved: true,
                ...(resolvedTemplateId ? { templateId: resolvedTemplateId } : {}),
                ...(initialData ? { initialData } : {}),
              },
            },
          };
        },
      },
      {
        name: 'panel_template',
        label: '管理交互面板模板',
        description:
          '查看、注册或删除可复用的数据驱动交互面板模板（与演播台模板库完全互通）。注册一次后，以后调用 render_html(templateId, data) 仅传少量 JSON 即可毫秒级渲染，且模板内部可直接调用全部 window.polaris 内置能力（文件/表格/网络/AI/存储/设备/callTool）。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'register', 'remove'], description: 'list 列全部内置与自定义模板；register 注册/更新模板；remove 删除自定义模板' },
            id: { type: 'string', description: '模板 ID（小写字母开头的 2~32 位字母/数字/下划线/连字符，不能与内置模板重名）' },
            name: { type: 'string', description: '模板中文名（register 时填）' },
            desc: { type: 'string', description: '模板用途一句话说明' },
            dataHint: { type: 'string', description: 'data 纯 JSON 结构说明，便于以后复用，如 "{ city, items: [...] }"' },
            html: { type: 'string', description: '可复用自包含 HTML 源码：通过 window.polaris.getData() / onData(fn) 读取每次 data，并可调用全部 window.polaris 内置能力' },
            sampleData: { type: 'object', description: '可选：示例纯数据 JSON，供用户在应用架一键秒试玩' },
          },
          required: ['action'],
        },
        capability: 'html_preview',
        risk: 'safe-write',
        summary: (a) => {
          const act = str(a, 'action');
          const id = str(a, 'id');
          return act === 'register' ? `注册模板 ${id || ''}`.trim() : act === 'remove' ? `删除模板 ${id || ''}`.trim() : '查看交互面板模板库';
        },
        run: async (a): Promise<ToolOutput> => {
          const action = str(a, 'action') || 'list';
          const kv = host.templateKv;
          const { loadStudyTemplates } = await import('./study.ts');
          if (action === 'list') {
            const [{ ALL_BUILTIN_TEMPLATES }, customs] = await Promise.all([
              import('./panel-templates.ts'),
              kv ? loadStudyTemplates({ get: (k) => kv.get(k), set: (k, v) => kv.set(k, v), keys: () => (kv.keys ? kv.keys() : Promise.resolve([])) }) : Promise.resolve([]),
            ]);
            const panelBuiltins = ALL_BUILTIN_TEMPLATES.filter((t) => t.category === 'panel').map(
              (t) => `- [内置·日常] ${t.id}（${t.name}）：${t.desc} | 能力：${t.capabilities.join(', ')} | data=${t.dataHint}`,
            );
            const studyBuiltins = ALL_BUILTIN_TEMPLATES.filter((t) => t.category === 'study').map(
              (t) => `- [内置·可视化] ${t.id}（${t.name}）：${t.desc} | data=${t.dataHint}`,
            );
            const customLines = customs.map(
              (t) => `- [自定义] ${t.id}（${t.name}）：${t.desc || '无描述'} | data=${t.dataHint}`,
            );
            return {
              text: [
                '【内置日常交互模板（5 套，纯数据秒开 + 原生内置能力）】',
                ...panelBuiltins,
                '',
                '【内置可视化可玩模板（6 套，与演播台互通）】',
                ...studyBuiltins,
                '',
                `【自定义模板（${customs.length} 个，对话与演播台共享）】`,
                ...(customLines.length ? customLines : ['（暂无；可调用 panel_template(action="register", ...) 或在交互卡片菜单点「存为模板」沉淀）']),
              ].join('\n'),
            };
          }
          if (!kv) throw new Error('模板存储尚未就绪');
          const studyKvAdapter = {
            get: (k: string) => kv.get(k),
            set: (k: string, v: unknown) => kv.set(k, v),
            del: kv.del ? (k: string) => kv.del!(k) : undefined,
            keys: () => (kv.keys ? kv.keys() : Promise.resolve([])),
          };
          if (action === 'register') {
            const { upsertStudyTemplate } = await import('./study.ts');
            const saved = await upsertStudyTemplate(studyKvAdapter, {
              id: str(a, 'id'),
              name: str(a, 'name') || str(a, 'id'),
              desc: str(a, 'desc'),
              dataHint: str(a, 'dataHint'),
              html: typeof a.html === 'string' ? a.html : '',
              sampleData: a.sampleData && typeof a.sampleData === 'object' && !Array.isArray(a.sampleData)
                ? (a.sampleData as Record<string, unknown>)
                : undefined,
            });
            return {
              text: `已注册共享交互面板模板「${saved.name}」（id=${saved.id}），在常规对话 render_html 与演播台 study_stage 中均可直接传 templateId="${saved.id}" + data 秒级复用。`,
            };
          }
          if (action === 'remove') {
            const id = str(a, 'id');
            if (!id) throw new Error('请指定要删除的模板 id');
            const { removeStudyTemplate } = await import('./study.ts');
            const ok = await removeStudyTemplate(studyKvAdapter, id);
            return { text: ok ? `已删除自定义模板「${id}」。` : `未找到自定义模板「${id}」。` };
          }
          throw new Error(`不支持的 panel_template action：${action}`);
        },
      },
      {
        name: 'list_apps',
        label: '查看应用架',
        description: '列出当前已保存的 HTML 交互小应用（应用架，含模板标记与版本）。',
        parameters: { type: 'object', properties: {} },
        capability: 'html_preview',
        risk: 'read',
        run: async () => {
          const list = await host.listArtifacts();
          if (!list.length) return '应用架目前为空。可以调用 render_html 创建新的交互应用（支持 templateId 秒开或手写 html）。';
          return list
            .slice(0, 30)
            .map((a) => `- [${a.id}] ${a.title}（v${a.version}${a.templateId ? ` · 模板:${a.templateId}` : ''}${a.pinned ? ' · 已置顶' : ''}，${a.html.length} 字）`)
            .join('\n');
        },
      },
    ],
    status: async () => ({ available: true, detail: '支持模板秒开、全量内置能力与应用架' }),
  };

  const mapCap: Capability = {
    id: 'map',
    title: '地图与地铁出行',
    desc: '高德地点/周边搜索、坐标反查地址、公交地铁/步行/驾车路线规划与实时天气',
    tools: [
      {
        name: 'map_search',
        label: '地图搜索',
        description: '搜索地点、地铁站、餐厅或某坐标周边的设施（已配高德 Key 时走高德精准 POI/地理编码），返回详细地址、类别、电话、评分、人均、距离、坐标与交互地图卡片。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词（如「深圳市民中心」「附近地铁站」「海底捞」）' },
            city: { type: 'string', description: '可选：限定城市名' },
            aroundLat: { type: 'number', description: '可选：周边检索中心纬度' },
            aroundLon: { type: 'number', description: '可选：周边检索中心经度' },
            inputGcj: { type: 'boolean', description: 'aroundLat/aroundLon 是否已是 GCJ02 高德坐标（手机 GPS 定位传 false，默认 false）' },
            radius: { type: 'number', description: '可选：周边半径（米），默认 3000' },
          },
          required: ['query'],
        },
        capability: 'map',
        risk: 'read',
        summary: (a) => str(a, 'query'),
        run: async (a): Promise<string | ToolOutput> => {
          const query = str(a, 'query');
          if (!query) throw new Error('缺少参数：query');
          const items = await searchPlaces(host, query, {
            city: str(a, 'city') || undefined,
            aroundLat: num(a, 'aroundLat'),
            aroundLon: num(a, 'aroundLon'),
            inputGcj: a.inputGcj === true,
            radius: num(a, 'radius'),
          });
          if (!items.length) return `没有找到「${query}」相关的地点。`;
          const text = items
            .map((it, i) => {
              const region = [it.province, it.city, it.district, it.businessArea].filter((x, idx, arr) => x && arr.indexOf(x) === idx).join(' ');
              const meta: string[] = [];
              if (it.type) meta.push(`类别：${it.type}`);
              if (it.address) meta.push(`地址：${it.address}`);
              if (region && !it.address.includes(region)) meta.push(`区域：${region}`);
              if (it.tel) meta.push(`电话：${it.tel}`);
              if (it.rating) meta.push(`评分：${it.rating}`);
              if (it.cost) meta.push(`人均：¥${it.cost}`);
              if (it.distance !== undefined) meta.push(`距离：${formatDistance(it.distance)}`);
              meta.push(`坐标(${it.gcj ? 'GCJ02' : 'WGS84'})：${it.lat.toFixed(5)}, ${it.lon.toFixed(5)}`);
              return `${i + 1}. ${it.name}\n   ${meta.join(' ｜ ')}`;
            })
            .join('\n');
          return {
            text,
            card: {
              kind: 'map',
              title: query,
              data: { markers: items.slice(0, 6).map((it) => ({ name: it.name, lat: it.lat, lon: it.lon, gcj: it.gcj, address: it.address })) },
            },
          };
        },
      },
      {
        name: 'map_regeo',
        label: '坐标反查地址',
        description: '把经纬度坐标（如手机 location_get 拿到的 WGS84 GPS 坐标）经高德逆地理反查成详细中文地址、商圈与附近地标。',
        parameters: {
          type: 'object',
          properties: {
            lat: { type: 'number', description: '纬度' },
            lon: { type: 'number', description: '经度' },
            coord: { type: 'string', enum: ['wgs', 'gcj'], description: '入参坐标系：wgs=手机 GPS（默认），gcj=高德坐标' },
          },
          required: ['lat', 'lon'],
        },
        capability: 'map',
        risk: 'read',
        summary: (a) => `${num(a, 'lat')?.toFixed(4) ?? ''}, ${num(a, 'lon')?.toFixed(4) ?? ''}`,
        run: async (a): Promise<ToolOutput> => {
          const lat = num(a, 'lat');
          const lon = num(a, 'lon');
          if (lat === undefined || lon === undefined) throw new Error('缺少参数：lat 和 lon');
          const r = await regeoLocation(host, lat, lon, { coord: str(a, 'coord') === 'gcj' ? 'gcj' : 'wgs' });
          const lines = [
            `详细地址：${r.formattedAddress || '（未知）'}`,
            `行政区：${[r.province, r.city, r.district, r.township].filter(Boolean).join(' ')}`,
            ...(r.businessAreas.length ? [`商圈：${r.businessAreas.join('、')}`] : []),
            `高德坐标(GCJ02)：${r.lat.toFixed(6)}, ${r.lon.toFixed(6)}`,
          ];
          if (r.nearbyPois.length) {
            lines.push('附近地标：', ...r.nearbyPois.map((p, i) => `${i + 1}. ${p.name}（${formatDistance(p.distance)}，${p.address || p.type}）`));
          }
          return {
            text: lines.join('\n'),
            card: {
              kind: 'map',
              title: r.district || r.city || '当前位置',
              data: { markers: [{ name: r.formattedAddress || '当前位置', lat: r.lat, lon: r.lon, gcj: true, address: r.formattedAddress }] },
            },
          };
        },
      },
      {
        name: 'map_route',
        label: '出行路线规划',
        description: '规划两点之间的路线，支持 transit（地铁/公交）、walking（步行）、driving（驾车）。可直接传中文起终点地名（from / to），也可传经纬度。',
        parameters: {
          type: 'object',
          properties: {
            from: { type: 'string', description: '起点中文地名（与 fromLat/fromLon 二选一）' },
            to: { type: 'string', description: '终点中文地名（与 toLat/toLon 二选一）' },
            fromLat: { type: 'number', description: '起点纬度' },
            fromLon: { type: 'number', description: '起点经度' },
            toLat: { type: 'number', description: '终点纬度' },
            toLon: { type: 'number', description: '终点经度' },
            inputGcj: { type: 'boolean', description: '传入的经纬度是否已是 GCJ02 高德坐标（来自 map_search 传 true）' },
            fromName: { type: 'string', description: '起点名称（可选）' },
            toName: { type: 'string', description: '终点名称（可选）' },
            mode: { type: 'string', enum: ['transit', 'walking', 'driving'], description: '出行方式，默认 transit（公交/地铁）' },
            city: { type: 'string', description: '城市名（公交/地铁换乘推荐填写）' },
          },
        },
        capability: 'map',
        risk: 'read',
        summary: (a) => `${str(a, 'from') || str(a, 'fromName') || '起点'} → ${str(a, 'to') || str(a, 'toName') || '终点'}`,
        run: async (a): Promise<ToolOutput> => {
          const city = str(a, 'city') || undefined;
          let fromLat = num(a, 'fromLat');
          let fromLon = num(a, 'fromLon');
          let toLat = num(a, 'toLat');
          let toLon = num(a, 'toLon');
          let fromName = str(a, 'fromName') || str(a, 'from') || '起点';
          let toName = str(a, 'toName') || str(a, 'to') || '终点';
          let inputGcj = a.inputGcj === true;

          if ((fromLat === undefined || fromLon === undefined) && str(a, 'from')) {
            const hits = await searchPlaces(host, str(a, 'from'), { city });
            if (!hits.length) throw new Error(`找不到起点「${str(a, 'from')}」`);
            fromLat = hits[0].lat;
            fromLon = hits[0].lon;
            fromName = hits[0].name;
            inputGcj = hits[0].gcj;
          }
          if ((toLat === undefined || toLon === undefined) && str(a, 'to')) {
            const hits = await searchPlaces(host, str(a, 'to'), { city });
            if (!hits.length) throw new Error(`找不到终点「${str(a, 'to')}」`);
            toLat = hits[0].lat;
            toLon = hits[0].lon;
            toName = hits[0].name;
            inputGcj = inputGcj || hits[0].gcj;
          }
          if (fromLat === undefined || fromLon === undefined || toLat === undefined || toLon === undefined) {
            throw new Error('请提供起点和终点地名（from / to）或经纬度（fromLat/fromLon/toLat/toLon）');
          }
          const modeRaw = str(a, 'mode');
          const mode = modeRaw === 'driving' || modeRaw === 'walking' ? modeRaw : 'transit';
          const plan = await planRoute(host, {
            fromLat,
            fromLon,
            toLat,
            toLon,
            fromName,
            toName,
            mode,
            city,
            inputGcj,
          });
          const text = [plan.summary, ...plan.steps.map((s, i) => `${i + 1}. ${s}`)].join('\n');
          return {
            text,
            card: {
              kind: 'map',
              title: `${fromName} → ${toName}`,
              data: {
                markers: plan.markers,
                route: {
                  polyline: plan.polyline,
                  distanceMeters: plan.distanceMeters,
                  durationSec: plan.durationSec,
                  mode: plan.mode,
                  summary: plan.summary,
                  steps: plan.steps,
                },
              },
            },
          };
        },
      },
      {
        name: 'map_show',
        label: '展示地图位置',
        description: '直接把一个或多个经纬度坐标渲染为内嵌交互式地图卡片，或打开完整地图出行面板。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '卡片标题' },
            markers: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  lat: { type: 'number' },
                  lon: { type: 'number' },
                  gcj: { type: 'boolean', description: '是否已是 GCJ02 高德坐标（来自 map_search 传 true）' },
                  address: { type: 'string' },
                },
                required: ['name', 'lat', 'lon'],
              },
            },
          },
          required: ['markers'],
        },
        capability: 'map',
        risk: 'read',
        summary: (a) => str(a, 'title') || '地图展示',
        run: async (a): Promise<ToolOutput> => {
          const raw = Array.isArray(a.markers) ? (a.markers as Array<Record<string, unknown>>) : [];
          const markers = raw
            .map((m) => ({
              name: String(m?.name ?? '标记'),
              lat: Number(m?.lat),
              lon: Number(m?.lon),
              gcj: m?.gcj === true,
              address: typeof m?.address === 'string' ? m.address : undefined,
            }))
            .filter((m) => Number.isFinite(m.lat) && Number.isFinite(m.lon));
          if (!markers.length) throw new Error('至少需要一个合法坐标标记');
          return {
            text: markers.map((m) => `${m.name}（${m.lat.toFixed(5)}, ${m.lon.toFixed(5)}）`).join('\n'),
            card: { kind: 'map', title: str(a, 'title') || markers[0].name, data: { markers } },
          };
        },
      },
      {
        name: 'map_weather',
        label: '查询天气',
        description: '查询指定城市的实时天气（温度/风向/湿度）与未来 4 天预报（已配高德 Key 时走高德天气）。',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string', description: '城市名或 6 位 adcode（如 深圳、北京、上海）' } },
          required: ['city'],
        },
        capability: 'map',
        risk: 'read',
        summary: (a) => str(a, 'city'),
        run: async (a): Promise<ToolOutput> => {
          const w = await queryWeather(host, str(a, 'city'));
          const entries = [
            { label: '城市', value: w.province && w.province !== w.city ? `${w.province} ${w.city}` : w.city },
            { label: '当前', value: `${w.current.weather} · ${w.current.temp}` },
            { label: '风力 / 湿度', value: `${w.current.wind} · 湿度 ${w.current.humidity}` },
            ...(w.reportTime ? [{ label: '发布时间', value: w.reportTime }] : []),
            ...w.days.slice(0, 4).map((d) => ({
              label: d.date,
              value: `${d.nightweather && d.nightweather !== d.dayweather ? `${d.dayweather}转${d.nightweather}` : d.dayweather} ${d.nighttemp}~${d.daytemp}`,
            })),
          ];
          return {
            text: entries.map((e) => `${e.label}：${e.value}`).join('\n'),
            card: { kind: 'kv', title: `${w.city} 天气`, data: { entries } },
          };
        },
      },
    ],
    status: async () => {
      const m = host.getSettings().map;
      return {
        available: true,
        detail: m.amapWebKey && m.provider !== 'osm'
          ? `高德 Web 服务已启用${m.transitCity ? `（${m.transitCity}）` : ''}`
          : '高德免费底图（未配高德 Key，建议填入 Web 服务 Key 以避免国内搜索超时）',
      };
    },
  };

  const galleryCap: Capability = {
    id: 'gallery',
    title: '画图与动态画廊',
    desc: '纯手机直连画图模型文生图/图生图，本地图库与 5 停靠位画廊（零电脑依赖）',
    tools: [
      {
        name: 'draw',
        label: '画图生成',
        description:
          '调用用户配置的画图模型按文字描述生成图片（文生图 / 带形象图参考图生图），高清图片卡片直接出现在对话里，默认同时收入本地画廊。',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: '画面描述（主体、风格、构图、光线）' },
            size: { type: 'string', description: '可选尺寸，如 1024x1024 / 1024x1792' },
            n: { type: 'number', description: '生成张数（1-4，默认 1）' },
            usePersona: { type: 'boolean', description: '是否附带本地形象图库参考图保持角色一致' },
            addToGallery: { type: 'boolean', description: '是否同时存入本地画廊，默认 true' },
          },
          required: ['prompt'],
        },
        capability: 'gallery',
        risk: 'safe-write',
        summary: (a) => str(a, 'prompt').slice(0, 60),
        run: async (a): Promise<ToolOutput> => {
          const prompt = str(a, 'prompt');
          if (!prompt) throw new Error('缺少参数：prompt');
          const items = await host.drawImage({
            prompt,
            size: str(a, 'size') || undefined,
            n: num(a, 'n'),
            usePersona: typeof a.usePersona === 'boolean' ? a.usePersona : undefined,
            addToGallery: a.addToGallery !== false,
          });
          return {
            text: `已生成 ${items.length} 张图片${items[0]?.model ? `（${items[0].model}）` : ''}，图片卡片已展示在对话中${a.addToGallery !== false ? '并存入本地画廊' : ''}。`,
            card: {
              kind: 'image',
              title: prompt.slice(0, 28) + (prompt.length > 28 ? '…' : ''),
              data: {
                images: items.map((it) => ({ url: it.dataUrl, caption: it.scene || prompt.slice(0, 40), prompt: it.prompt })),
              },
            },
          };
        },
      },
    ],
    status: async () => {
      const cfg = resolveImageGenConfig(host.getSettings());
      return cfg ? { available: true, detail: `画图模型：${cfg.model}` } : { available: true, detail: '待在画廊/模型服务中配置画图模型' };
    },
  };

  const interactiveCap: Capability = {
    id: 'interactive',
    title: '交互表单与确认卡',
    desc: 'AI 发起结构化单选/多选、表单填写或确认卡片，等待用户提交后继续推理',
    tools: [
      {
        name: 'interactive',
        label: '交互表单',
        description:
          '向用户发起结构化交互卡片并挂起等待作答。缺必要参数/偏好/确认时用本工具直接问用户，不要用开放文本猜。三种 kind：question（title + options 候选数组 + 可选 multiple 多选，用户可选或自定义输入）、form（title + fields 字段数组 {name,label,type?,options?,placeholder?,required?}，收集多字段）、confirm（title，确认/取消）。用户提交的 JSON 会作为工具结果直接回传给你；若用户跳过或超时返回 {__skipped:true} / {__timeout:true}，请基于已有信息继续。',
        parameters: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['question', 'form', 'confirm'], description: '交互形态' },
            title: { type: 'string', description: '卡片标题（给用户看的一句话）' },
            description: { type: 'string', description: '可选补充说明' },
            options: { type: 'array', items: { type: 'string' }, description: 'question 的候选项列表' },
            multiple: { type: 'boolean', description: 'question 是否允许多选' },
            fields: {
              type: 'array',
              description: 'form 的字段列表',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  label: { type: 'string' },
                  type: { type: 'string', enum: ['text', 'textarea', 'number', 'select', 'checkbox', 'date'] },
                  options: { type: 'array', items: { type: 'string' } },
                  placeholder: { type: 'string' },
                  required: { type: 'boolean' },
                },
                required: ['name', 'label'],
              },
            },
          },
          required: ['kind', 'title'],
        },
        capability: 'interactive',
        risk: 'read',
        timeoutMs: 185_000,
        summary: (a) => str(a, 'title'),
        run: async (a, ctx): Promise<ToolOutput> => {
          const kindRaw = str(a, 'kind');
          const kind: InteractiveCardPayload['kind'] = kindRaw === 'form' || kindRaw === 'confirm' ? kindRaw : 'question';
          const title = str(a, 'title') || '请确认';
          const options = Array.isArray(a.options) ? (a.options as unknown[]).map((x) => String(x)).filter(Boolean) : undefined;
          const fields = Array.isArray(a.fields)
            ? (a.fields as Array<Record<string, unknown>>).map((f, idx): InteractiveField => ({
                name: typeof f?.name === 'string' && f.name.trim() ? f.name.trim() : `field_${idx + 1}`,
                label: typeof f?.label === 'string' && f.label.trim() ? f.label.trim() : String(f?.name ?? `字段 ${idx + 1}`),
                type: (f?.type as InteractiveField['type']) || 'text',
                ...(Array.isArray(f?.options) ? { options: (f.options as unknown[]).map(String) } : {}),
                ...(typeof f?.placeholder === 'string' ? { placeholder: f.placeholder } : {}),
                ...(typeof f?.required === 'boolean' ? { required: f.required } : {}),
                ...(f?.defaultValue !== undefined ? { defaultValue: f.defaultValue as string | number | boolean } : {}),
              }))
            : undefined;
          const callId = ctx?.callId || `ia_${Date.now().toString(36)}`;
          const basePayload: InteractiveCardPayload = {
            callId,
            kind,
            title,
            ...(str(a, 'description') ? { description: str(a, 'description') } : {}),
            ...(options?.length ? { options } : {}),
            ...(a.multiple === true ? { multiple: true } : {}),
            ...(fields?.length ? { fields } : {}),
            status: 'awaiting',
          };
          // 立刻把待答交互卡渲染到消息流里
          ctx?.setCard({ kind: 'interactive', title, data: { interactive: basePayload } });
          // 挂起等待用户在卡片上提交 / 跳过 / 超时
          const answer = await host.askInteractive(basePayload, ctx?.signal);
          const answeredPayload: InteractiveCardPayload = { ...basePayload, status: 'answered', answer };
          const finalCard = { kind: 'interactive' as const, title, data: { interactive: answeredPayload } };
          ctx?.setCard(finalCard);
          return {
            text: JSON.stringify(answer),
            card: finalCard,
          };
        },
      },
    ],
    status: async () => ({ available: true, detail: '支持单选/多选/表单/确认' }),
  };

  const listKnownPanels = (): Array<{ id: string; title: string; kind: 'builtin' | 'plugin' }> =>
    host.listKnownPanels
      ? host.listKnownPanels()
      : [
          { id: 'map', title: '地图·地铁', kind: 'builtin' },
          { id: 'ledger', title: '日常记账', kind: 'builtin' },
          { id: 'translate', title: '多语翻译', kind: 'builtin' },
          { id: 'browser', title: '轻浏览器', kind: 'builtin' },
          { id: 'personal-hub', title: '个人空间', kind: 'builtin' },
          { id: 'gallery', title: '本地画廊', kind: 'builtin' },
          { id: 'apps', title: 'HTML应用架', kind: 'builtin' },
          { id: 'pet', title: '桌宠工坊', kind: 'builtin' },
          { id: 'recorder', title: '录屏演播', kind: 'builtin' },
          { id: 'phone', title: '手机中枢', kind: 'builtin' },
          { id: 'files', title: '临时文件箱', kind: 'builtin' },
          { id: 'memory', title: '长期记忆', kind: 'builtin' },
          { id: 'token-ledger', title: 'Token台账', kind: 'builtin' },
          { id: 'suggestions', title: '开场建议', kind: 'builtin' },
          ...host
            .listPlugins()
            .filter((p) => !!p.uiPath)
            .map((p) => ({ id: `plugin:${p.id}`, title: p.name, kind: 'plugin' as const })),
        ];

  const buildInlinePanelCard = (
    panelId: string,
    opts?: { title?: string; height?: number; initialData?: Record<string, unknown>; eager?: boolean },
  ): ToolCardData => {
    const known = listKnownPanels();
    const matched = known.find((p) => p.id === panelId);
    const pluginId = panelId.startsWith('plugin:') ? panelId.slice('plugin:'.length) : undefined;
    const plugin = pluginId ? host.listPlugins().find((p) => p.id === pluginId) : undefined;
    const customH = typeof opts?.height === 'number' && Number.isFinite(opts.height) ? opts.height : undefined;
    return {
      kind: 'panel',
      title: opts?.title || matched?.title || plugin?.name || panelId,
      data: {
        panelId,
        ...(pluginId ? { pluginId } : {}),
        ...(plugin?.uiPath ? { src: plugin.uiPath } : {}),
        height: customH ?? plugin?.uiHeight ?? host.getSettings().ui.defaultCardHeight,
        ...(opts?.initialData ? { initialData: opts.initialData } : {}),
        ...(opts?.eager ? { eager: true } : {}),
      },
    };
  };

  const selfOps: Capability = {
    id: 'self_ops',
    title: 'AI 自主控制与热部署',
    desc: '热改自身配置（自动快照可回滚）、管理模型与记忆、热部署新插件与面板、在对话中原位内嵌交互面板',
    tools: [
      {
        name: 'config_get',
        label: '读取配置',
        description: '查看当前 App 配置（所有 API Key 与令牌自动脱敏）。可传 section（如 runtime/timeouts/attachments/map/ui/novel/providers）查看局部。',
        parameters: {
          type: 'object',
          properties: { section: { type: 'string', description: '可选：配置分区名' } },
        },
        capability: 'self_ops',
        risk: 'read',
        summary: (a) => str(a, 'section') || '全部配置',
        run: async (a) => {
          const safe = sanitizeSettingsForAi(host.getSettings());
          const sec = str(a, 'section');
          const out = sec && sec in safe ? { [sec]: safe[sec] } : safe;
          return JSON.stringify(out, null, 2);
        },
      },
      {
        name: 'config_patch',
        label: '热改配置',
        description:
          '热更新 Polaris Phone 配置并立即生效（支持修改 systemPrompt、promptMode、promptTags、activePromptTagIds、maxSteps、contextChars、requestTimeoutSec、autonomyMode、longRun、enterToSend、quickPhrases、trustedLocalHosts、runtime、timeouts、attachments、map、ui、novel、galleryDock、caps）。修改前自动创建快照可回滚。',
        parameters: {
          type: 'object',
          properties: {
            patch: { type: 'object', description: '要合并更新的配置字段对象' },
            reason: { type: 'string', description: '本次修改的原因说明（记入快照历史）' },
          },
          required: ['patch'],
        },
        capability: 'self_ops',
        mutating: true,
        risk: 'config',
        summary: (a) => str(a, 'reason') || Object.keys((a.patch as Record<string, unknown>) ?? {}).join(', '),
        run: async (a) => {
          const patch = a.patch;
          if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('patch 必须是 JSON 对象');
          const reason = str(a, 'reason') || 'AI 自主调整配置';
          const merged = deepMergeSettingsPatch(host.getSettings(), patch as Record<string, unknown>);
          host.updateSettings(merged, reason);
          return `配置已热更新并生效（原因：${reason}）。已自动保存回滚快照。`;
        },
      },
      {
        name: 'config_rollback',
        label: '回滚配置快照',
        description: '查看或回滚到最近一次配置/插件快照。不传 snapshotId 且 listOnly=true 时列出可用快照。',
        parameters: {
          type: 'object',
          properties: {
            listOnly: { type: 'boolean', description: '仅列出快照历史' },
            snapshotId: { type: 'string', description: '要恢复的快照 ID（省略则恢复最近一份）' },
          },
        },
        capability: 'self_ops',
        mutating: true,
        risk: 'config',
        run: async (a) => {
          const list = host.listSnapshots();
          if (a.listOnly) {
            if (!list.length) return '暂无历史快照。';
            return list.map((s) => `- [${s.id}] ${new Date(s.at).toLocaleString('zh-CN')} · ${s.reason}`).join('\n');
          }
          const r = host.rollbackSnapshot(str(a, 'snapshotId') || undefined);
          if (!r.ok) throw new Error(r.error || '回滚失败');
          return `已回滚至快照：${r.reason ?? '历史状态'}。`;
        },
      },
      {
        name: 'model_list',
        label: '查看模型清单',
        description: '列出所有已配置供应商及旗下多模型与单模型能力矩阵（不含密钥）。',
        parameters: { type: 'object', properties: {} },
        capability: 'self_ops',
        risk: 'read',
        run: async () => {
          const s = host.getSettings();
          const out = {
            activeModelRef: s.activeModelRef,
            providers: s.providers.map((p) => ({
              id: p.id,
              name: p.name,
              protocol: p.protocol,
              models: getProviderModels(p),
            })),
          };
          return JSON.stringify(out, null, 2);
        },
      },
      {
        name: 'model_select',
        label: '切换模型',
        description: '切换当前会话或全局默认使用的供应商与模型（可选指定思考强度 effort）；传 unlock=true 可解除当前会话的模型锁定。',
        parameters: {
          type: 'object',
          properties: {
            providerId: { type: 'string', description: '供应商 ID（unlock=true 时可省）' },
            modelId: { type: 'string', description: '该供应商下的模型 ID（unlock=true 时可省）' },
            scope: { type: 'string', enum: ['session', 'global'], description: 'session=锁定当前会话，global=改全局默认' },
            effort: { type: 'string', enum: ['off', 'minimal', 'low', 'medium', 'high', 'max'], description: '可选：思考强度' },
            unlock: { type: 'boolean', description: 'true=解除当前会话的模型锁定，跟随全局默认' },
          },
        },
        capability: 'self_ops',
        mutating: true,
        risk: 'config',
        summary: (a) => (a.unlock ? '解除会话模型锁定' : `${str(a, 'modelId')} (${str(a, 'scope') || 'session'})`),
        run: async (a) => {
          if (a.unlock === true) {
            return await host.manageSession({ action: 'lock_model', modelRef: null });
          }
          const providerId = str(a, 'providerId');
          const modelId = str(a, 'modelId');
          if (!providerId || !modelId) throw new Error('切换模型需要提供 providerId 与 modelId（或传 unlock: true）');
          const s = host.getSettings();
          const p = s.providers.find((x) => x.id === providerId);
          if (!p) throw new Error(`找不到供应商 ${providerId}`);
          const effort = str(a, 'effort') as ThinkingEffort | '';
          const ref: ModelRef = { providerId, modelId, ...(effort ? { effort } : {}) };
          if (str(a, 'scope') === 'global') {
            const next = normalizeSettings({
              ...s,
              activeProvider: providerId,
              activeModelRef: ref,
              providers: s.providers.map((x) => (x.id === providerId ? { ...x, activeModel: modelId, model: modelId } : x)),
            });
            host.updateSettings(next, `AI 切换全局模型为 ${modelId}`);
            return `已将全局默认模型切换为 ${p.name || p.id} / ${modelId}。`;
          }
          return await host.manageSession({ action: 'lock_model', modelRef: ref });
        },
      },
      {
        name: 'model_update_caps',
        label: '调整模型能力',
        description: '修改某个供应商下指定模型的能力配置（vision/tools/thinking/effort/maxInputTokens/maxOutputTokens/temperature）、模型类型（kind: chat|image）或协议（protocol），或为供应商新增模型条目。',
        parameters: {
          type: 'object',
          properties: {
            providerId: { type: 'string', description: '供应商 ID' },
            modelId: { type: 'string', description: '模型 ID' },
            label: { type: 'string', description: '可选：显示别名' },
            kind: { type: 'string', enum: ['chat', 'image'], description: '可选：对话模型或画图模型' },
            protocol: { type: 'string', enum: ['inherit', 'openai', 'anthropic'], description: '可选：模型级协议覆盖' },
            capabilities: { type: 'object', description: '能力补丁（vision, tools, thinking, maxInputTokens, maxOutputTokens, temperature 等）' },
          },
          required: ['providerId', 'modelId'],
        },
        capability: 'self_ops',
        mutating: true,
        risk: 'config',
        summary: (a) => str(a, 'modelId'),
        run: async (a) => {
          const providerId = str(a, 'providerId');
          const modelId = str(a, 'modelId');
          const capPatch = (a.capabilities ?? {}) as Partial<ModelCapabilities>;
          const kind = a.kind === 'image' || a.kind === 'chat' ? a.kind : undefined;
          const protocol = a.protocol === 'openai' || a.protocol === 'anthropic' || a.protocol === 'inherit' ? a.protocol : undefined;
          const s = host.getSettings();
          const p = s.providers.find((x) => x.id === providerId);
          if (!p) throw new Error(`找不到供应商 ${providerId}`);
          const existing = getProviderModels(p);
          const idx = existing.findIndex((m) => m.id === modelId);
          const updatedList = [...existing];
          if (idx >= 0) {
            updatedList[idx] = {
              ...updatedList[idx],
              ...(str(a, 'label') ? { label: str(a, 'label') } : {}),
              ...(kind ? { kind } : {}),
              ...(protocol ? { protocol } : {}),
              capabilities: { ...updatedList[idx].capabilities, ...capPatch, detected: 'manual' },
            };
          } else {
            updatedList.push({
              id: modelId,
              ...(str(a, 'label') ? { label: str(a, 'label') } : {}),
              kind: kind ?? 'chat',
              protocol: protocol ?? 'inherit',
              capabilities: {
                vision: false,
                tools: true,
                thinking: false,
                canDisableThinking: false,
                effort: null,
                maxInputTokens: 64_000,
                maxOutputTokens: 8_192,
                ...capPatch,
                detected: 'manual',
              },
            });
          }
          const next = normalizeSettings({
            ...s,
            providers: s.providers.map((x) => (x.id === providerId ? { ...x, modelConfigs: updatedList } : x)),
          });
          host.updateSettings(next, `AI 更新模型 ${modelId} 能力配置`);
          return `已更新模型 ${modelId} 的能力配置并热生效。`;
        },
      },
      ...(host.memoryToolsHost
        ? buildMemoryTools(host.memoryToolsHost)
        : [
            {
              name: 'memory_list',
              label: '读取长期记忆',
              description: '查看当前保存的所有长期记忆条目。',
              parameters: { type: 'object', properties: {} },
              capability: 'self_ops',
              risk: 'read' as const,
              run: async () => {
                const items = host.getMemory();
                return items.length ? items.map((m, i) => `${i + 1}. ${m}`).join('\n') : '当前没有长期记忆。';
              },
            },
            {
              name: 'memory_add',
              label: '记住偏好',
              description: '把一条长期偏好、用户信息或习惯写入长期记忆，后续所有对话都会自动记住。',
              parameters: {
                type: 'object',
                properties: { text: { type: 'string', description: '要记住的一句话' } },
                required: ['text'],
              },
              capability: 'self_ops',
              mutating: true,
              risk: 'safe-write' as const,
              summary: (a: Record<string, unknown>) => str(a, 'text').slice(0, 60),
              run: async (a: Record<string, unknown>) => {
                const text = str(a, 'text');
                if (!text) throw new Error('缺少参数：text');
                const cur = host.getMemory();
                if (!cur.includes(text)) host.saveMemory([...cur, text]);
                return `已写入长期记忆：「${text}」。`;
              },
            },
            {
              name: 'memory_remove',
              label: '忘记一条记忆',
              description: '按精确关键词删除一条长期记忆（命中多条时返回候选列表防误删）。',
              parameters: {
                type: 'object',
                properties: { match: { type: 'string', description: '要删除的记忆内容或精确关键词' } },
                required: ['match'],
              },
              capability: 'self_ops',
              mutating: true,
              risk: 'safe-write' as const,
              summary: (a: Record<string, unknown>) => str(a, 'match'),
              run: async (a: Record<string, unknown>) => {
                const m = str(a, 'match').toLowerCase();
                if (!m) throw new Error('缺少参数：match');
                const cur = host.getMemory();
                const hits = cur.filter((x) => x.toLowerCase().includes(m));
                if (hits.length > 1) {
                  return `关键词「${m}」命中了 ${hits.length} 条记忆，为防误删未执行，请传入更精确的内容：\n${hits.map((x, i) => `${i + 1}. ${x}`).join('\n')}`;
                }
                const next = cur.filter((x) => !x.toLowerCase().includes(m));
                host.saveMemory(next);
                return `已移除 ${cur.length - next.length} 条匹配的长期记忆。`;
              },
            },
          ]),
      {
        name: 'plugin_list',
        label: '查看已装插件',
        description: '列出所有已安装的外部/AI 热部署插件及其工具与 UI 面板路径。',
        parameters: { type: 'object', properties: {} },
        capability: 'self_ops',
        risk: 'read',
        run: async () => {
          const list = host.listPlugins();
          if (!list.length) return '当前没有安装外部插件。可以调用 plugin_deploy 现场热部署。';
          return JSON.stringify(
            list.map((p) => ({ id: p.id, name: p.name, version: p.version, uiPath: p.uiPath, tools: p.tools.map((t) => t.name) })),
            null,
            2,
          );
        },
      },
      {
        name: 'plugin_deploy',
        label: '热部署插件与应用',
        description:
          `在手机上直接热部署或升级一个可交互插件（manifest + 单文件自包含 files:{"index.html":"<!doctype html>..."}）。部署后无需重启 App，工具与工作台面板立即生效，默认直接内嵌展示面板！修改已有插件代码时优先用 app_act(action="plugin.edit_file") 做局部精准替换。` +
          `校验规则：manifest.id 须 2–32 位 ^[a-z][a-z0-9_-]{1,31}$；version 须 x.y.z；tool.name 须 3–40 位 ^[a-z][a-z0-9_]{2,39}$（禁连字符，注册后自动加 <id>__ 前缀）；每个 tool 必填 name/label/description/parameters 且四选一执行器：http（免跨域联网 API，支持 {param}/{secret.key}）、storage（本地 collection/kv 零 eval 读写，如 {collection:"todos",op:"insert",defaults:{done:false,createdAt:"$now"},showPanel:true}）、panelAction（直通 polaris.panel.registerActions）、openView（带参内嵌/工作台/停靠打开面板，透传 initialData 给 polaris.getData()）。permissions 可声明 ["files","net","ai","media","location","clipboard","notify","voice","hardware","host"]，建议附带 emoji 与 color。${POLARIS_SDK_DOC}`,
        parameters: {
          type: 'object',
          properties: {
            manifest: {
              type: 'object',
              description:
                '插件清单 { id, name, version, emoji?, color?, description?, permissions?, secrets?, uiPath?, uiHeight?, tools: [{ name, label, description, parameters, storage?|http?|panelAction?|openView? }] }；纯 UI 面板可传 tools: []，本地数据类插件建议同时声明 storage 工具供 AI 读写',
            },
            files: {
              type: 'object',
              description: '静态前端文件（强烈建议单文件自包含 {"index.html": "<!doctype html>..."}，CSS/JS 全部内联；勿拆外部 .js/.css 相对路径），托管于 /~plugins/<id>/',
            },
            openPanel: {
              type: 'boolean',
              description: '部署带 UI 的插件后是否在对话内嵌展示面板（默认 true；仅显式传 false 时不内嵌）',
            },
          },
          required: ['manifest'],
        },
        capability: 'self_ops',
        mutating: true,
        risk: 'plugin',
        summary: (a) => String((a.manifest as { name?: string; id?: string } | undefined)?.name || (a.manifest as { id?: string } | undefined)?.id || '新插件'),
        run: async (a): Promise<string | ToolOutput> => {
          const files = a.files && typeof a.files === 'object' && !Array.isArray(a.files)
            ? Object.fromEntries(Object.entries(a.files as Record<string, unknown>).filter(([, v]) => typeof v === 'string')) as Record<string, string>
            : undefined;
          const r = await host.deployPlugin(a.manifest, files);
          if (!r.ok || !r.manifest) throw new Error(r.error || '插件热部署失败');
          const msg = `插件「${r.manifest.name}」(${r.manifest.id} v${r.manifest.version}) 已热部署并立即生效${r.uiUrl ? `，面板入口：${r.uiUrl}` : ''}${r.manifest.tools?.length ? `，已注册 ${r.manifest.tools.length} 个 AI 工具` : ''}。`;
          const shouldEmbed = a.openPanel !== false;
          if (shouldEmbed && r.uiUrl) {
            return {
              text: msg,
              card: {
                kind: 'iframe',
                title: r.manifest.name,
                data: {
                  panelId: `plugin:${r.manifest.id}`,
                  src: r.uiUrl,
                  height: r.manifest.uiHeight ?? host.getSettings().ui.defaultCardHeight,
                  pluginId: r.manifest.id,
                  html: files?.['index.html'],
                },
              },
            };
          }
          return msg;
        },
      },
      {
        name: 'plugin_remove',
        label: '卸载插件',
        description: '卸载指定 ID 的插件并清理其本地静态文件（私有数据默认保留）。',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string', description: '插件 ID' } },
          required: ['id'],
        },
        capability: 'self_ops',
        mutating: true,
        risk: 'plugin',
        summary: (a) => str(a, 'id'),
        run: async (a) => {
          const id = str(a, 'id');
          if (!id) throw new Error('缺少参数：id');
          await host.removePlugin(id);
          return `已卸载插件「${id}」。`;
        },
      },
      (() => {
        const descPanels = listKnownPanels()
          .map((p) => `${p.id}(${p.title})`)
          .join('、')
          .slice(0, 1200);
        return {
          name: 'panel_open',
          label: '对话内嵌交互面板',
          description: `把任意内置面板或已装插件面板直接内嵌展示在当前 AI 对话流中（不会弹出上拉工作台遮挡聊天；用户可在卡片内直接交互、折叠、全屏，或自行点工作台）。可用面板：${descPanels}`,
          parameters: {
            type: 'object',
            properties: {
              panelId: { type: 'string', description: `面板 ID（内置或 plugin:<id>），可用：${descPanels}` },
              mode: { type: 'string', enum: ['inline', 'dock'], description: 'inline=直接嵌在 AI 对话中（默认，推荐），dock=停靠主屏' },
              title: { type: 'string', description: '卡片标题（可选，缺省自动用面板名）' },
              height: { type: 'number', description: '可选初始高度（px，inline 模式下插件会自动测高适配）' },
              initialData: { type: 'object', description: '可选：传递给面板的初始数据对象（如 translate 的 {url,to}、phone 的 {tab} 或插件数据）' },
            },
            required: ['panelId'],
          },
          capability: 'self_ops',
          risk: 'safe-write' as const,
          summary: (a: Record<string, unknown>) => str(a, 'panelId'),
          run: async (a: Record<string, unknown>): Promise<string | ToolOutput> => {
            const panelId = str(a, 'panelId');
            if (!panelId) throw new Error('缺少参数：panelId');
            const mode = str(a, 'mode') || 'inline';
            const initData =
              a.initialData && typeof a.initialData === 'object' && !Array.isArray(a.initialData)
                ? (a.initialData as Record<string, unknown>)
                : undefined;
            if (mode === 'dock') {
              host.openPanel(panelId, 'dock', initData);
              return `已在停靠区打开面板「${panelId}」。`;
            }
            // 即便模型习惯性传 mode="sheet"，也统一落为对话内嵌卡片，不弹出遮屏工作台 Sheet
            const card = buildInlinePanelCard(panelId, {
              title: str(a, 'title') || undefined,
              height: typeof a.height === 'number' ? a.height : undefined,
              initialData: initData,
            });
            return {
              text: `已在对话中内嵌展示面板「${card.title}」。`,
              card,
            };
          },
        };
      })(),
      {
        name: 'panel_list',
        label: '查看可操控面板',
        description: '列出所有可用面板（全部 14 个内建面板及已热部署的 plugin:<id>），含运行状态与 AI 可执行 actions 清单。',
        parameters: { type: 'object', properties: {} },
        capability: 'self_ops',
        risk: 'read',
        run: async () => {
          const running = panelRuntime.list();
          const runningIds = new Set(running.map((p) => p.id));
          const known = listKnownPanels();
          const allKnown = [
            ...running,
            ...known
              .filter((x) => !runningIds.has(x.id))
              .map((x) => ({ ...x, mounted: false, actions: [] })),
          ];
          return JSON.stringify(allKnown, null, 2);
        },
      },
      {
        name: 'panel_state',
        label: '读取面板状态',
        description: '读取某个面板（如 map / gallery / plugin:<id>）当前的实时状态快照（例如当前列表数据、选中项、地图中心、画廊张数等）。只读查询，不会弹出上拉工作台打断对话。',
        parameters: {
          type: 'object',
          properties: { panelId: { type: 'string', description: '面板 ID，如 map / gallery / plugin:<id>' } },
          required: ['panelId'],
        },
        capability: 'self_ops',
        risk: 'read',
        summary: (a) => str(a, 'panelId'),
        run: async (a) => {
          const panelId = str(a, 'panelId');
          if (!panelId) throw new Error('缺少参数：panelId');
          const st = panelRuntime.getState(panelId);
          return st
            ? JSON.stringify(st, null, 2)
            : `面板「${panelId}」当前未挂载，暂未上报状态快照；如需在对话中展示并交互，请调用 panel_open({ panelId: "${panelId}" })。`;
        },
      },
      {
        name: 'panel_act',
        label: 'AI 操控面板',
        description:
          '向任意内建面板或 AI 热部署插件面板直接发送动作指令并获取执行结果！例如：操作 map（focus/search/route/weather/setLayer/toggleMeasure）、操作 gallery（generate/setPosition/toggleAuto/toggleMask/addScene/setPrompt），或操作插件通过 polaris.panel.registerActions 注册的任何自定义动作。若面板尚未挂载，会自动在当前 AI 对话中内嵌挂载该面板（绝不弹出上拉工作台遮挡对话）。',
        parameters: {
          type: 'object',
          properties: {
            panelId: { type: 'string', description: '目标面板 ID（如 map / gallery / plugin:<id>）' },
            action: { type: 'string', description: '要执行的动作名' },
            params: { type: 'object', description: '传递给动作的参数对象（可选）' },
          },
          required: ['panelId', 'action'],
        },
        capability: 'self_ops',
        risk: 'safe-write',
        summary: (a) => `${str(a, 'panelId')}.${str(a, 'action')}`,
        run: async (a, ctx): Promise<string | ToolOutput> => {
          const panelId = str(a, 'panelId');
          const action = str(a, 'action');
          const params = a.params && typeof a.params === 'object' && !Array.isArray(a.params) ? (a.params as Record<string, unknown>) : {};
          if (!panelId || !action) throw new Error('缺少 panelId 或 action');

          let mountedCard: ToolCardData | null = null;
          if (!panelRuntime.get(panelId)) {
            // 绝不调用 host.openPanel(panelId, 'sheet') 强弹上拉工作台；改为在当前对话中原位挂载
            const inlineCard = buildInlinePanelCard(panelId, { eager: true });
            if (ctx?.setCard) {
              ctx.setCard(inlineCard);
              const reg = await panelRuntime.waitFor(panelId, 4500);
              if (!reg) {
                return {
                  text: `面板「${inlineCard.title}」已在对话中内嵌打开（尚未注册即时动作处理器「${action}」），用户可直接在对话卡片内交互。`,
                  card: inlineCard,
                };
              }
              mountedCard = inlineCard;
            } else {
              return {
                text: `面板「${inlineCard.title}」已内嵌展示在对话中，待前端挂载后即可交互。`,
                card: inlineCard,
              };
            }
          }

          const res = await panelRuntime.act(panelId, action, params);
          if (res && typeof res === 'object' && !Array.isArray(res) && '__embedPanel' in (res as Record<string, unknown>)) {
            const rawObj = res as Record<string, unknown>;
            const embed = rawObj.__embedPanel as { panelId?: string; title?: string; initialData?: Record<string, unknown> } | undefined;
            const { __embedPanel: _drop, ...rest } = rawObj;
            const targetId = embed?.panelId || panelId;
            const card = buildInlinePanelCard(targetId, {
              title: embed?.title,
              initialData: embed?.initialData,
            });
            return {
              text: JSON.stringify(Object.keys(rest).length ? rest : { ok: true, embedded: targetId }, null, 2),
              card,
            };
          }
          const text = typeof res === 'string' ? res : JSON.stringify(res ?? { ok: true }, null, 2);
          return mountedCard ? { text, card: mountedCard } : text;
        },
      },
      {
        name: 'app_state',
        label: '读取 App 全景状态',
        description: '一次性查看 App 当前运行态：所在页面与设置分区、抽屉/工作台/会话设置开关、当前活动会话与上下文占用、外观主题与 ui.chrome 极简开关、工作台可见面板清单、自定义斜杠命令、插件与能力在线状态。',
        parameters: { type: 'object', properties: {} },
        capability: 'self_ops',
        risk: 'read',
        run: async () => {
          if (host.getAppState) return JSON.stringify(host.getAppState(), null, 2);
          return JSON.stringify({ settings: sanitizeSettingsForAi(host.getSettings()), panels: panelRuntime.list() }, null, 2);
        },
      },
      {
        name: 'app_act',
        label: '全量热控 App 操作',
        description:
          '让 AI 直接热调整几乎所有 App 界面与交互操作（修改前自动留快照可回滚）：\n' +
          '- 界面与外观：ui.preset({preset:"minimal"|"standard"|"full"})、ui.set_chrome({showOrbs?,showEmptyCards?,showResumePill?,showTopbarModel?,showTopbarBadge?,compactMessages?,reduceMotion?,density?,showContextRing?,showIntermediateText?})、ui.set_theme({theme?,scheme?,fontSize?,bubbleGlass?})、ui.set_css({css,append?})、ui.set_panels({panels:string[]|add?:string|remove?:string|reset?:true})、ui.toast({text,kind?})\n' +
          '- 工具工作区：workspace.open({panelId,props?})、workspace.close({})、workspace.collapse({collapsed?})、workspace.set_mode({mode:"floating"|"right"})、workspace.set_ratio({ratio:0.30–0.70})、workspace.select({panelId})；目标 ID 为 workspace.right，主对话区为 workspace.left\n' +
          '- 页面与导航：nav.page({page:"chat"|"settings",section?})、nav.settings({section})、nav.drawer({open})、nav.panel_open({panelId,mode?:"inline"|"dock",props?})（默认在对话中原位内嵌展示，不弹工作台 Sheet）、nav.panel_close({})、nav.session_settings({open,tab?})、nav.context_meter({open})\n' +
          '- 会话与上下文：session.list({})、session.new({})、session.select({sessionId})、session.rename({title,sessionId?})、session.pin({pinned?,sessionId?})、session.fork({upToMsgId?,sessionId?})、session.delete({sessionId})、session.unlock_model({sessionId?})、session.compact({sessionId?})、session.compact_images({keepRecent?,sessionId?})、session.set_ctx_policy({autoCompact?,threshold?,keepRecent?,sessionId?})、session.export_markdown({sessionId?})、session.clear_queue({sessionId?})、session.stop({sessionId?})\n' +
          '- 插件/应用/斜杠/学习/小说/模型/能力：plugin.read_file / plugin.edit_file({pluginId,file?,oldText,newText,replaceAll?})（局部精准改码，优先使用）/ plugin.patch_file（整文件覆写）/ plugin.rollback({pluginId}) / plugin.set_enabled({pluginId,enabled}) / plugin.col_op({pluginId,collection,op,id?,doc?,patch?,filter?}) / plugin.kv_get / plugin.kv_set / plugin.kv_keys / plugin.kv_clear / plugin.export_bundle；artifact.pin / artifact.delete / artifact.upgrade_to_plugin；slash.list / slash.upsert / slash.remove；study.toggle_mode / study.start；novel.stop；gallery.remove_item / gallery.remove_persona；model.test / model.probe / model.remove；caps.refresh / caps.status；backup.export。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', description: '动作名，如 ui.preset / ui.set_chrome / ui.set_theme / ui.set_css / ui.set_panels / nav.settings / session.compact / slash.upsert / plugin.patch_file 等' },
            params: { type: 'object', description: '动作参数对象（可选）' },
          },
          required: ['action'],
        },
        capability: 'self_ops',
        mutating: true,
        risk: 'safe-write',
        summary: (a) => str(a, 'action'),
        run: async (a): Promise<string | ToolOutput> => {
          const action = str(a, 'action');
          if (!action) throw new Error('缺少参数：action');
          const params = a.params && typeof a.params === 'object' && !Array.isArray(a.params) ? (a.params as Record<string, unknown>) : {};
          if (action === 'nav.panel_open') {
            const panelId = typeof params.panelId === 'string' ? params.panelId.trim() : '';
            const mode = typeof params.mode === 'string' ? params.mode.trim() : 'inline';
            if (mode !== 'dock') {
              if (!panelId) {
                return '请指定具体 panelId 并调用 panel_open 在当前对话中内嵌展示对应功能面板（不主动弹出上拉工作台）。';
              }
              const props =
                params.props && typeof params.props === 'object' && !Array.isArray(params.props)
                  ? (params.props as Record<string, unknown>)
                  : undefined;
              const card = buildInlinePanelCard(panelId, { initialData: props });
              return {
                text: `已在对话中内嵌展示面板「${card.title}」。`,
                card,
              };
            }
          }
          if (!host.runAppAction) throw new Error('当前宿主未接入 app_act 执行器');
          const out = await host.runAppAction(action, params);
          return typeof out === 'string' ? out : JSON.stringify(out ?? { ok: true }, null, 2);
        },
      },
      {
        name: 'session_manage',
        label: '管理当前会话',
        description: '重命名当前会话或置顶/取消置顶。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['rename', 'pin'], description: 'rename 或 pin' },
            title: { type: 'string', description: '新标题（rename 时必填）' },
            pinned: { type: 'boolean', description: '是否置顶（pin 时使用）' },
          },
          required: ['action'],
        },
        capability: 'self_ops',
        mutating: true,
        risk: 'safe-write',
        summary: (a) => `${str(a, 'action')} ${str(a, 'title')}`.trim(),
        run: async (a) => {
          const act = str(a, 'action');
          if (act !== 'rename' && act !== 'pin') throw new Error('action 仅支持 rename 或 pin');
          return await host.manageSession({
            action: act,
            title: str(a, 'title') || undefined,
            pinned: typeof a.pinned === 'boolean' ? a.pinned : undefined,
          });
        },
      },
    ],
    status: async () => ({ available: true, detail: `权限：${host.getSettings().autonomyMode}` }),
  };

  return [htmlPreview, mapCap, galleryCap, interactiveCap, selfOps];
}
