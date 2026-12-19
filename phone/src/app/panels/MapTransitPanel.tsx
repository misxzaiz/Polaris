/**
 * 地图与地铁/公交出行面板 + 高性能 DOM 瓦片画布：
 * - rAF 零漂移拖拽 + 双指缩放 + 卫星图路名叠加 + 测距模式；
 * - 5 个实用子页：地图 / 搜索(带本地历史) / 路线(地铁·公交/步行/驾车) / 天气 / 底图配置。
 */
import { useEffect, useRef, useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { createMapEngine, resolveTileUrl, type MapEngineHandle } from '../../core/map-engine.ts';
import { panelRuntime } from '../../core/panel-runtime.ts';
import { planRoute, queryWeather, searchPlaces, testAmapKey, type MapSearchItem, type RoutePlanResult, type WeatherResult } from '../../core/self-ops.ts';
import type { MapRouteData } from '../../core/types.ts';
import { Button, Field, Icon } from '../ui.tsx';

export interface MapMarkerInput {
  name: string;
  lat: number;
  lon: number;
  gcj?: boolean;
  address?: string;
}

const HIST_KEY = 'polaris-phone.map-search-hist.v1';

/** 高性能可交互地图画布（基于 createMapEngine DOM rAF 引擎，零 React 重渲染卡顿） */
export function InteractiveMapCanvas({
  markers = [],
  route,
  height = 240,
  initialZoom,
  centerOverride,
  engineHandleRef,
}: {
  markers?: MapMarkerInput[];
  route?: MapRouteData;
  height?: number;
  initialZoom?: number;
  centerOverride?: { lat: number; lon: number; gcj?: boolean };
  engineHandleRef?: React.MutableRefObject<MapEngineHandle | null>;
}): React.JSX.Element {
  const mapCfg = useStore(app.store, (s) => s.settings.map);
  const hostRef = useRef<HTMLDivElement>(null);
  const engRef = useRef<MapEngineHandle | null>(null);
  const [layer, setLayer] = useState<'std' | 'sat'>('std');
  const [measuring, setMeasuring] = useState(false);

  // 初始化常驻引擎
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const eng = createMapEngine({
      tileUrl: (x, y, z, l) => resolveTileUrl(mapCfg, x, y, z, l),
      usesGcj: mapCfg.provider !== 'osm',
      initialZoom: initialZoom ?? mapCfg.defaultZoom ?? 15,
      onStateChange: (st) => {
        setLayer(st.layer);
        setMeasuring(st.measuring);
      },
    });
    eng.attach(el);
    engRef.current = eng;
    if (engineHandleRef) engineHandleRef.current = eng;
    return () => {
      eng.detach();
      engRef.current = null;
      if (engineHandleRef) engineHandleRef.current = null;
    };
  }, [mapCfg.provider, mapCfg.standardTileUrl, mapCfg.satelliteTileUrl]);

  // 同步标记与中心
  useEffect(() => {
    const eng = engRef.current;
    if (!eng) return;
    const main = markers[0] ? { lng: markers[0].lon, lat: markers[0].lat, label: markers[0].name, gcj: markers[0].gcj } : null;
    const extra = markers.slice(1).map((m) => ({ lng: m.lon, lat: m.lat, label: m.name, gcj: m.gcj }));
    eng.setMarkers(main, extra);
    if (centerOverride) {
      eng.setCenter(centerOverride.lon, centerOverride.lat, undefined, centerOverride.gcj);
    } else if (main) {
      eng.setCenter(main.lng, main.lat, undefined, main.gcj);
    }
  }, [markers, centerOverride?.lat, centerOverride?.lon, centerOverride?.gcj]);

  // 同步路线
  useEffect(() => {
    const eng = engRef.current;
    if (!eng) return;
    eng.setRoute(route?.polyline, route?.mode === 'transit' ? '#10b981' : '#3b82f6');
  }, [route?.polyline, route?.mode]);

  return (
    <div ref={hostRef} className="pp-imap" style={{ height }}>
      <div className="pp-imap-ctrls">
        <button type="button" className="pp-imap-ctrl" aria-label="放大" onClick={() => engRef.current?.zoomBy(1)}>
          +
        </button>
        <button type="button" className="pp-imap-ctrl" aria-label="缩小" onClick={() => engRef.current?.zoomBy(-1)}>
          −
        </button>
        <button
          type="button"
          className="pp-imap-ctrl"
          onClick={() => engRef.current?.setLayer(layer === 'std' ? 'sat' : 'std')}
        >
          {layer === 'std' ? '卫星' : '标准'}
        </button>
        <button
          type="button"
          className={`pp-imap-ctrl${measuring ? ' is-on' : ''}`}
          title="点图多点测距"
          onClick={() => engRef.current?.toggleMeasure()}
        >
          {measuring ? '结束测距' : '测距'}
        </button>
      </div>
    </div>
  );
}

const QUICK_POIS = ['地铁站', '公交站', '美食', '便利店', '咖啡', '医院'];

export function MapTransitPanel(): React.JSX.Element {
  const mapCfg = useStore(app.store, (s) => s.settings.map);
  const [subTab, setSubTab] = useState<'map' | 'search' | 'route' | 'weather' | 'config'>('map');
  const [myPos, setMyPos] = useState<{ lat: number; lon: number } | null>(null);
  const [markers, setMarkers] = useState<MapMarkerInput[]>([]);
  const [routeResult, setRouteResult] = useState<RoutePlanResult | null>(null);
  const [center, setCenter] = useState<{ lat: number; lon: number; gcj?: boolean } | undefined>(undefined);

  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<MapSearchItem[]>([]);
  const [searchHist, setSearchHist] = useState<string[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(HIST_KEY) || '[]');
      return Array.isArray(raw) ? raw.slice(0, 20) : [];
    } catch {
      return [];
    }
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const [fromText, setFromText] = useState('我的位置');
  const [toText, setToText] = useState('');
  const [mode, setMode] = useState<'transit' | 'walking' | 'driving'>('transit');

  const [weaCity, setWeaCity] = useState(mapCfg.transitCity || '深圳');
  const [weather, setWeather] = useState<WeatherResult | null>(null);
  const [keyTest, setKeyTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingKey, setTestingKey] = useState(false);
  const mapEngRef = useRef<MapEngineHandle | null>(null);

  // 接入 panelRuntime：让 AI 可经 panel_state('map') 读取地图实时状态，经 panel_act('map', ...) 操控标点/搜索/路线/天气/图层/测距/切页
  const mapSnapRef = useRef<Record<string, unknown>>({});
  mapSnapRef.current = {
    subTab,
    city: mapCfg.transitCity || '深圳',
    provider: mapCfg.provider,
    center,
    markers: markers.slice(0, 8),
    routeSummary: routeResult ? { mode: routeResult.mode, summary: routeResult.summary, distanceMeters: routeResult.distanceMeters, durationSec: routeResult.durationSec } : null,
    weather: weather ? { city: weather.city, weather: weather.current.weather, temp: weather.current.temp } : null,
  };

  useEffect(() => {
    const unreg = panelRuntime.register({
      id: 'map',
      title: '地图·地铁',
      kind: 'builtin',
      actions: [
        { name: 'focus', description: '将地图居中并标点 {lat, lon, name?, gcj?}' },
        { name: 'search', description: '在地图上搜索地点/地铁站 {query}' },
        { name: 'route', description: '规划路线并高亮轨迹 {from?, to, mode?: transit|walking|driving}' },
        { name: 'weather', description: '查询城市天气 {city}' },
        { name: 'setLayer', description: '切换地图图层 {layer: std|sat}' },
        { name: 'toggleMeasure', description: '开启或关闭地图多点测距' },
        { name: 'switchTab', description: '切换子页 {tab: map|search|route|weather|config}' },
      ],
      getState: () => mapSnapRef.current,
      invoke: async (action, params = {}) => {
        if (action === 'setLayer') {
          const l = params.layer === 'sat' ? 'sat' : 'std';
          mapEngRef.current?.setLayer(l);
          setSubTab('map');
          return { ok: true, layer: l };
        }
        if (action === 'toggleMeasure') {
          mapEngRef.current?.toggleMeasure();
          setSubTab('map');
          return { ok: true };
        }
        if (action === 'switchTab') {
          const t = String(params.tab || 'map') as 'map' | 'search' | 'route' | 'weather' | 'config';
          if (['map', 'search', 'route', 'weather', 'config'].includes(t)) setSubTab(t);
          return { ok: true, subTab: t };
        }
        if (action === 'focus') {
          const lat = Number(params.lat);
          const lon = Number(params.lon);
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error('focus 需要有效数字 lat/lon');
          const name = String(params.name || '目标地点');
          const gcj = params.gcj === true;
          setMarkers([{ name, lat, lon, gcj }]);
          setCenter({ lat, lon, gcj });
          setSubTab('map');
          return { ok: true, focused: { name, lat, lon } };
        }
        if (action === 'search') {
          const kw = String(params.query || '').trim();
          if (!kw) throw new Error('search 需要 query');
          setQuery(kw);
          await doSearch(kw);
          setSubTab('search');
          return { ok: true, query: kw };
        }
        if (action === 'weather') {
          const c = String(params.city || mapCfg.transitCity || '深圳').trim();
          setWeaCity(c);
          const w = await queryWeather(hostProxy, c);
          setWeather(w);
          setSubTab('weather');
          return { ok: true, weather: w };
        }
        if (action === 'route') {
          const to = String(params.to || '').trim();
          if (!to) throw new Error('route 需要终点 to');
          const from = String(params.from || '').trim();
          const m = (['transit', 'walking', 'driving'].includes(String(params.mode)) ? String(params.mode) : 'transit') as 'transit' | 'walking' | 'driving';
          setFromText(from || '我的位置');
          setToText(to);
          setMode(m);
          const fRes = from ? await searchPlaces(hostProxy, from, { city: mapCfg.transitCity || undefined }) : [];
          const tRes = await searchPlaces(hostProxy, to, { city: mapCfg.transitCity || undefined });
          if (!tRes.length) throw new Error(`找不到终点「${to}」`);
          const fromLat = fRes[0]?.lat ?? myPos?.lat ?? tRes[0].lat - 0.02;
          const fromLon = fRes[0]?.lon ?? myPos?.lon ?? tRes[0].lon - 0.02;
          const plan = await planRoute(hostProxy, {
            fromLat,
            fromLon,
            toLat: tRes[0].lat,
            toLon: tRes[0].lon,
            fromName: fRes[0]?.name || from || '我的位置',
            toName: tRes[0].name,
            mode: m,
            city: mapCfg.transitCity || undefined,
            inputGcj: (fRes[0]?.gcj ?? false) && tRes[0].gcj,
          });
          setRouteResult(plan);
          setMarkers(plan.markers);
          setCenter({ lat: (fromLat + tRes[0].lat) / 2, lon: (fromLon + tRes[0].lon) / 2, gcj: plan.markers[0]?.gcj });
          setSubTab('map');
          return { ok: true, summary: plan.summary, distanceMeters: plan.distanceMeters, durationSec: plan.durationSec };
        }
        throw new Error(`地图面板不支持动作：${action}`);
      },
    });
    return unreg;
  }, []);

  useEffect(() => {
    panelRuntime.updateSnapshot('map', mapSnapRef.current);
  }, [subTab, markers, routeResult, weather, center, mapCfg.transitCity, mapCfg.provider]);

  const saveHist = (q: string): void => {
    const clean = q.trim();
    if (!clean) return;
    setSearchHist((prev) => {
      const next = [clean, ...prev.filter((x) => x !== clean)].slice(0, 20);
      try {
        localStorage.setItem(HIST_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  const hostProxy = {
    bridge: { relay: (req: Parameters<typeof app.relay>[0]) => app.relay(req) },
    getSettings: () => app.state.settings,
  };

  const locateMe = async (): Promise<{ lat: number; lon: number } | null> => {
    setBusy(true);
    setErr('');
    try {
      const cap = app.state.caps.find((c) => c.id === 'location');
      const tool = cap?.tools.find((t) => t.name === 'location_get');
      if (!tool) throw new Error('定位能力不可用');
      const txt = String(await tool.run({}));
      const m = /纬度\s*(-?\d+(?:\.\d+)?)，经度\s*(-?\d+(?:\.\d+)?)/.exec(txt);
      if (!m) throw new Error('未获取到经纬度');
      const pos = { lat: Number(m[1]), lon: Number(m[2]) };
      setMyPos(pos);
      setCenter({ lat: pos.lat, lon: pos.lon, gcj: false });
      setMarkers([{ name: '我的位置', lat: pos.lat, lon: pos.lon, gcj: false }]);
      return pos;
    } catch (e) {
      setErr(app.errorText(e));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const doSearch = async (kw: string, around?: { lat: number; lon: number } | null): Promise<void> => {
    const q = kw.trim();
    if (!q) return;
    saveHist(q);
    setBusy(true);
    setErr('');
    try {
      const items = await searchPlaces(hostProxy, q, {
        city: mapCfg.transitCity || undefined,
        aroundLat: around?.lat,
        aroundLon: around?.lon,
      });
      setSearchResults(items);
      if (items.length) {
        setMarkers(items.slice(0, 6).map((x) => ({ name: x.name, lat: x.lat, lon: x.lon, gcj: x.gcj, address: x.address })));
        setCenter({ lat: items[0].lat, lon: items[0].lon, gcj: items[0].gcj });
        setRouteResult(null);
      } else {
        setErr(`没有找到「${q}」相关地点`);
      }
    } catch (e) {
      setErr(app.errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const doPlanRoute = async (): Promise<void> => {
    if (!toText.trim()) {
      setErr('请输入终点名称（如 地铁站或地标）');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      let fromLat: number;
      let fromLon: number;
      let fromGcj = false;
      let fromName = fromText.trim() || '我的位置';
      if (!fromText.trim() || fromText.trim() === '我的位置') {
        const pos = myPos ?? (await locateMe());
        if (!pos) throw new Error('无法获取当前位置，可手动输入起点名称');
        fromLat = pos.lat;
        fromLon = pos.lon;
      } else {
        const fRes = await searchPlaces(hostProxy, fromText.trim(), { city: mapCfg.transitCity || undefined });
        if (!fRes.length) throw new Error(`找不到起点「${fromText}」`);
        fromLat = fRes[0].lat;
        fromLon = fRes[0].lon;
        fromGcj = fRes[0].gcj;
        fromName = fRes[0].name;
      }
      const tRes = await searchPlaces(hostProxy, toText.trim(), { city: mapCfg.transitCity || undefined });
      if (!tRes.length) throw new Error(`找不到终点「${toText}」`);
      const plan = await planRoute(hostProxy, {
        fromLat,
        fromLon,
        toLat: tRes[0].lat,
        toLon: tRes[0].lon,
        fromName,
        toName: tRes[0].name,
        mode,
        city: mapCfg.transitCity || undefined,
        inputGcj: fromGcj && tRes[0].gcj,
      });
      setRouteResult(plan);
      setMarkers(plan.markers);
      setCenter({ lat: (fromLat + tRes[0].lat) / 2, lon: (fromLon + tRes[0].lon) / 2, gcj: plan.markers[0]?.gcj });
      setSubTab('map');
    } catch (e) {
      setErr(app.errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const doWeather = async (): Promise<void> => {
    setBusy(true);
    setErr('');
    try {
      setWeather(await queryWeather(hostProxy, weaCity));
    } catch (e) {
      setErr(app.errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const quickNearbySubway = async (): Promise<void> => {
    const pos = myPos ?? (await locateMe());
    setQuery('地铁站');
    await doSearch('地铁站', pos);
  };

  return (
    <div className="pp-map-panel pp-stack">
      <div className="pp-ss-tabs">
        {([
          ['map', '地图'],
          ['search', '搜索'],
          ['route', '路线'],
          ['weather', '天气'],
          ['config', '配置'],
        ] as const).map(([id, label]) => (
          <button key={id} type="button" className={`pp-ss-tab${subTab === id ? ' is-active' : ''}`} onClick={() => setSubTab(id)}>
            {label}
          </button>
        ))}
      </div>

      {err && <div className="pp-note pp-note-error">{err}</div>}

      {/* 常驻保活地图画布：切 Tab 不重置拖动位置与缩放 */}
      <div style={{ display: subTab === 'map' ? 'flex' : 'none', flexDirection: 'column', gap: 10 }}>
        <InteractiveMapCanvas
          engineHandleRef={mapEngRef}
          markers={markers}
          route={
            routeResult
              ? {
                  polyline: routeResult.polyline,
                  distanceMeters: routeResult.distanceMeters,
                  durationSec: routeResult.durationSec,
                  mode: routeResult.mode,
                  summary: routeResult.summary,
                  steps: routeResult.steps,
                }
              : undefined
          }
          height={300}
          centerOverride={center}
        />
        <div className="pp-row">
          <Button small variant="soft" disabled={busy} onClick={() => void locateMe()}>
            <Icon name="pin" size={14} /> 定位
          </Button>
          <Button small variant="primary" disabled={busy} onClick={() => void quickNearbySubway()}>
            附近地铁站
          </Button>
          {markers[0] && (
            <a
              className="pp-btn pp-btn-soft pp-btn-sm"
              href={`geo:${markers[0].lat},${markers[0].lon}?q=${encodeURIComponent(markers[0].name)}`}
              target="_blank"
              rel="noreferrer"
            >
              地图 App
            </a>
          )}
        </div>
        {routeResult && (
          <div className="pp-card pp-stack">
            <div className="pp-card-title">{routeResult.summary}</div>
            {routeResult.steps.length > 0 && (
              <ol className="pp-route-steps">
                {routeResult.steps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
            )}
          </div>
        )}
        {!routeResult && markers.length > 0 && (
          <div className="pp-stack">
            {markers.map((m, i) => (
              <div key={`${m.name}-${i}`} className="pp-card pp-row">
                <div className="pp-grow">
                  <div className="pp-card-title">{m.name}</div>
                  <div className="pp-muted pp-small">{m.address || `${m.lat.toFixed(4)}, ${m.lon.toFixed(4)}`}</div>
                </div>
                <Button
                  small
                  variant="soft"
                  onClick={() => {
                    setToText(m.name);
                    setSubTab('route');
                  }}
                >
                  去这里
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {subTab === 'search' && (
        <div className="pp-stack">
          <div className="pp-row">
            <input
              className="pp-input pp-grow"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void doSearch(query, myPos)}
              placeholder="搜地点、地铁站、商圈…"
            />
            <Button small variant="primary" disabled={busy || !query.trim()} onClick={() => void doSearch(query, myPos)}>
              {busy ? '搜索中…' : '搜索'}
            </Button>
          </div>
          <div className="pp-tags-wrap">
            {QUICK_POIS.map((k) => (
              <button
                key={k}
                type="button"
                className="pp-mini-btn"
                onClick={() => {
                  setQuery(k);
                  void doSearch(k, myPos);
                }}
              >
                {k}
              </button>
            ))}
          </div>
          {searchHist.length > 0 && (
            <div className="pp-ss-block">
              <div className="pp-row">
                <span className="pp-ss-label pp-grow">搜索历史</span>
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => {
                    setSearchHist([]);
                    try {
                      localStorage.removeItem(HIST_KEY);
                    } catch {
                      /* ignore */
                    }
                  }}
                >
                  清空
                </button>
              </div>
              <div className="pp-tags-wrap">
                {searchHist.slice(0, 8).map((h) => (
                  <button
                    key={h}
                    type="button"
                    className="pp-mini-btn"
                    onClick={() => {
                      setQuery(h);
                      void doSearch(h, myPos);
                    }}
                  >
                    {h}
                  </button>
                ))}
              </div>
            </div>
          )}
          {searchResults.map((it, i) => (
            <div key={`${it.name}-${i}`} className="pp-card pp-row">
              <div className="pp-grow">
                <div className="pp-card-title">{it.name}</div>
                <div className="pp-muted pp-small">{it.address || `${it.lat.toFixed(4)}, ${it.lon.toFixed(4)}`}</div>
              </div>
              <Button
                small
                variant="soft"
                onClick={() => {
                  setCenter({ lat: it.lat, lon: it.lon, gcj: it.gcj });
                  setMarkers([{ name: it.name, lat: it.lat, lon: it.lon, gcj: it.gcj, address: it.address }]);
                  setSubTab('map');
                }}
              >
                看图
              </Button>
              <Button
                small
                variant="soft"
                onClick={() => {
                  setToText(it.name);
                  setSubTab('route');
                }}
              >
                路线
              </Button>
            </div>
          ))}
        </div>
      )}

      {subTab === 'route' && (
        <div className="pp-stack">
          <div className="pp-seg">
            {([
              ['transit', '地铁·公交'],
              ['walking', '步行'],
              ['driving', '驾车'],
            ] as const).map(([m, label]) => (
              <button key={m} type="button" className={mode === m ? 'is-on' : ''} onClick={() => setMode(m)}>
                {label}
              </button>
            ))}
          </div>
          <Field label="起点">
            <input className="pp-input pp-input-block" value={fromText} onChange={(e) => setFromText(e.target.value)} placeholder="我的位置 或 地名" />
          </Field>
          <Field label="终点">
            <input className="pp-input pp-input-block" value={toText} onChange={(e) => setToText(e.target.value)} placeholder="如 深圳北站 / 陆家嘴地铁站" />
          </Field>
          <Button variant="primary" disabled={busy || !toText.trim()} onClick={() => void doPlanRoute()}>
            {busy ? '规划中…' : '开始规划路线'}
          </Button>
          {!mapCfg.amapWebKey && mode === 'transit' && (
            <div className="pp-muted pp-small">提示：在「配置」填入高德 Web 服务 Key，可查精确地铁/公交换乘班次与票价。</div>
          )}
        </div>
      )}

      {subTab === 'weather' && (
        <div className="pp-stack">
          <div className="pp-row">
            <input
              className="pp-input pp-grow"
              value={weaCity}
              onChange={(e) => setWeaCity(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void doWeather()}
              placeholder="输入城市名（如 深圳 / 上海）"
            />
            <Button small variant="primary" disabled={busy} onClick={() => void doWeather()}>
              {busy ? '查询中…' : '查天气'}
            </Button>
          </div>
          {weather && (
            <div className="pp-card pp-stack">
              <div className="pp-row">
                <strong style={{ fontSize: 18 }}>{weather.city}</strong>
                <span className="pp-grow" />
                <strong style={{ fontSize: 22 }}>{weather.current.temp}</strong>
              </div>
              <div className="pp-muted pp-small">
                {weather.current.weather} · {weather.current.wind} · 湿度 {weather.current.humidity}
              </div>
              <div className="pp-stack" style={{ marginTop: 4 }}>
                {weather.days.map((d) => (
                  <div key={d.date} className="pp-kv-row">
                    <span className="pp-kv-k">{d.date}</span>
                    <span className="pp-kv-v">
                      {d.dayweather} · {d.nighttemp} ~ {d.daytemp}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {subTab === 'config' && (
        <div className="pp-stack">
          <div className="pp-row">
            <span className="pp-muted pp-small pp-grow">此处配置与「设置 → 外部服务与密钥」实时同步。</span>
            <button type="button" className="pp-mini-btn" onClick={() => app.openSettings('services')}>
              全部密钥
            </button>
          </div>
          <Field label="底图源">
            <div className="pp-seg">
              {([
                ['amap', '高德免费'],
                ['osm', 'OSM'],
                ['custom', '自定义'],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={mapCfg.provider === id ? 'is-on' : ''}
                  onClick={() => app.updateSettings({ map: { ...mapCfg, provider: id } })}
                >
                  {label}
                </button>
              ))}
            </div>
          </Field>
          <Field label="默认城市（地铁/公交/天气用）" hint="例如：深圳 / 上海 / 北京">
            <input
              className="pp-input pp-input-block"
              value={mapCfg.transitCity}
              onChange={(e) => app.updateSettings({ map: { ...mapCfg, transitCity: e.target.value } })}
              placeholder="如 深圳"
            />
          </Field>
          <Field label="高德 Web 服务 Key（推荐）" hint="需申请高德开放平台「Web 服务」Key（不是 JS API Key）；填后 AI 自动切到高德搜索/逆地理/路线/天气，仅存本机且备份默认脱敏">
            <div className="pp-stack">
              <input
                className="pp-input pp-input-block"
                type="password"
                value={mapCfg.amapWebKey}
                onChange={(e) => {
                  setKeyTest(null);
                  app.updateSettings({ map: { ...mapCfg, amapWebKey: e.target.value.trim(), provider: mapCfg.provider === 'osm' ? 'amap' : mapCfg.provider } });
                }}
                placeholder="32 位高德 Web 服务 Key"
              />
              <div className="pp-row">
                <Button
                  small
                  variant="soft"
                  disabled={testingKey || !mapCfg.amapWebKey.trim()}
                  onClick={() => {
                    setTestingKey(true);
                    setKeyTest(null);
                    void testAmapKey(hostProxy, mapCfg.amapWebKey).then((r) => {
                      setKeyTest({ ok: r.ok, text: r.message });
                      if (r.ok) void app.refreshCaps();
                    }).finally(() => setTestingKey(false));
                  }}
                >
                  {testingKey ? '测试中…' : '测试高德 Key'}
                </Button>
                <span className="pp-muted pp-small">
                  当前引擎：{mapCfg.amapWebKey && mapCfg.provider !== 'osm' ? '高德 Web 服务（已激活）' : 'OSM 公开源（国内搜索易超时）'}
                </span>
              </div>
              {keyTest && <div className={`pp-note ${keyTest.ok ? 'pp-note-ok' : 'pp-note-error'}`}>{keyTest.text}</div>}
            </div>
          </Field>
          <Field label="默认缩放层级（3-19）">
            <input
              className="pp-input pp-input-block"
              type="number"
              min={3}
              max={19}
              value={mapCfg.defaultZoom}
              onChange={(e) => app.updateSettings({ map: { ...mapCfg, defaultZoom: Number(e.target.value) || 15 } })}
            />
          </Field>
          {mapCfg.provider === 'custom' && (
            <Field label="自定义瓦片 URL 模板" hint="支持 {x} {y} {z} {s}">
              <input
                className="pp-input pp-input-block"
                value={mapCfg.standardTileUrl}
                onChange={(e) => app.updateSettings({ map: { ...mapCfg, standardTileUrl: e.target.value } })}
              />
            </Field>
          )}
        </div>
      )}
    </div>
  );
}
