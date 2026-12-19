/**
 * locate-map 生产级手工面板（2026-12-10 升级）。
 * 六页签：地图 / 搜索 / 周边 / 路线 / 天气 / 设置（设置保留原 key 配置，放最后）。
 *
 * 手工操作全走服务端已有点点（/api/locate/*），AI 工具与面板共享同一数据面；
 * key 只存服务端 sqlite，浏览器仅脱敏回显，瓦片/接口由服务端代理注入 key。
 */
import { useEffect, useRef, useState } from 'react';
import { createMapEngine, g2w } from './lib/map-engine.mjs';

type Poi = { name: string; address?: string; lng?: number; lat?: number; distance?: number };
type WeaDay = { date: string; week: string; dayweather: string; nightweather: string; daytemp: string; nighttemp: string; daywind?: string; daypower?: string };

type TabKey = 'map' | 'search' | 'around' | 'route' | 'weather' | 'settings';

function proxyTileUrl(x: number, y: number, z: number, layer: string) {
  return `/api/locate/tiles?x=${x}&y=${y}&z=${z}&layer=${layer}`;
}
function fmtDist(m: number) { return m >= 1000 ? (m / 1000).toFixed(1) + 'km' : Math.round(m) + 'm'; }
function fmtDur(s: number) {
  if (s >= 3600) return Math.floor(s / 3600) + 'h' + Math.round((s % 3600) / 60) + 'm';
  return Math.max(1, Math.round(s / 60)) + '分钟';
}
const MODE_TXT: Record<string, string> = { driving: '驾车', transit: '公交', walking: '步行' };
const MODE_NAV: Record<string, string> = { driving: 'car', transit: 'bus', walking: 'walk' };

const TABS: { key: TabKey; label: string }[] = [
  { key: 'map', label: '地图' },
  { key: 'search', label: '搜索' },
  { key: 'around', label: '周边' },
  { key: 'route', label: '路线' },
  { key: 'weather', label: '天气' },
  { key: 'settings', label: '设置' },
];

export function LocatePanel() {
  const [tab, setTab] = useState<TabKey>('map');

  // 设置页状态
  const [hasKey, setHasKey] = useState(false);
  const [masked, setMasked] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  // 地图页
  const mapWrapRef = useRef<HTMLDivElement>(null);
  const mapEngineRef = useRef<ReturnType<typeof createMapEngine> | null>(null);
  const [sat, setSat] = useState(false);
  const [mapHint, setMapHint] = useState('');
  const [mapSearch, setMapSearch] = useState('');

  // 搜索页
  const [searchKw, setSearchKw] = useState('');
  const [searchResults, setSearchResults] = useState<Poi[]>([]);
  const [searchMsg, setSearchMsg] = useState('');
  const [searchHist, setSearchHist] = useState<string[]>([]);
  const [histOpen, setHistOpen] = useState(false);

  // 周边页
  const [aroundKw, setAroundKw] = useState('');
  const [aroundRange, setAroundRange] = useState('1000');
  const [aroundResults, setAroundResults] = useState<Poi[]>([]);
  const [aroundMsg, setAroundMsg] = useState('');

  // 路线页
  const [routeFrom, setRouteFrom] = useState('');
  const [routeTo, setRouteTo] = useState('');
  const [routeMode, setRouteMode] = useState<'driving' | 'transit' | 'walking'>('driving');
  const [routeCity, setRouteCity] = useState('深圳');
  const [routeResult, setRouteResult] = useState<{ distance: number; duration: number; from: string; to: string; fromLng: number; fromLat: number; toLng: number; toLat: number } | null>(null);

  // 天气页
  const [weaCity, setWeaCity] = useState('');
  const [weaNow, setWeaNow] = useState<{ temp: string; weather: string; wind: string; humidity: string } | null>(null);
  const [weaDays, setWeaDays] = useState<WeaDay[]>([]);
  const [weaMsg, setWeaMsg] = useState('');

  // 加载 key 状态（地图可用性）
  useEffect(() => { loadKey(); }, []);
  // 搜索历史（localStorage，近 50 条去重，显示近 10 条可展开）
  useEffect(() => {
    try {
      const h = JSON.parse(localStorage.getItem('lm.search.hist') || '[]');
      if (Array.isArray(h)) setSearchHist(h.slice(0, 50));
    } catch { /* ignore */ }
  }, []);
  function saveHist(q: string) {
    const kw = q.trim();
    if (!kw) return;
    setSearchHist(prev => {
      const next = [kw, ...prev.filter(x => x !== kw)].slice(0, 50);
      try { localStorage.setItem('lm.search.hist', JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }
  function loadKey() {
    fetch('/api/locate/config', { credentials: 'include' })
      .then(r => r.json())
      .then(j => { setHasKey(Boolean(j?.hasKey)); setMasked(j?.maskedKey ?? ''); })
      .catch(() => setMsg('读取配置失败'));
  }

  // 地图引擎挂载（常驻，隐藏时也保持）
  useEffect(() => {
    const wrap = mapWrapRef.current;
    if (!wrap || mapEngineRef.current) return;
    const eng = createMapEngine({ tileUrl: proxyTileUrl, marker: { lngWgs: 114.0579, latWgs: 22.5431, acc: 0 }, zoom: 15 });
    eng.attach(wrap);
    mapEngineRef.current = eng;
    return () => { eng.detach(); mapEngineRef.current = null; };
  }, []);

  // 设置页操作
  const saveKey = () => {
    const key = keyInput.trim();
    if (!/^[0-9a-f]{32}$/i.test(key)) { setMsg('key 格式不对：应为 32 位十六进制字符串'); return; }
    setBusy(true); setMsg('');
    fetch('/api/locate/config', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    })
      .then(r => r.json())
      .then(j => { if (j?.ok) { setMsg('已保存'); setKeyInput(''); loadKey(); } else setMsg(j?.error ?? '保存失败'); })
      .catch(() => setMsg('保存失败（网络）'))
      .finally(() => setBusy(false));
  };
  const clearKey = () => {
    setBusy(true); setMsg('');
    fetch('/api/locate/config', { method: 'DELETE', credentials: 'include' })
      .then(r => r.json())
      .then(j => { if (j?.ok) { setMsg('已清除'); loadKey(); } else setMsg(j?.error ?? '清除失败'); })
      .catch(() => setMsg('清除失败（网络）'))
      .finally(() => setBusy(false));
  };

  // 搜索地点（POI text）
  const doSearchWith = (rawQ: string) => {
    const q = rawQ.trim();
    if (!q) { setSearchMsg('输入关键词'); return; }
    saveHist(q);
    setSearchMsg('搜索中…');
    fetch(`/api/locate/place?q=${encodeURIComponent(q)}&city=深圳`, { credentials: 'include' })
      .then(r => r.json())
      .then(j => {
        if (!j?.ok) { setSearchMsg(j?.error ?? '搜索失败'); return; }
        const pois = (j.pois ?? []) as Poi[];
        setSearchResults(pois);
        setSearchMsg(pois.length ? '' : '无结果');
        if (pois[0]?.lng && pois[0]?.lat) {
          const w = g2w(pois[0].lng, pois[0].lat);
          mapEngineRef.current?.setCenter(w[0], w[1], 15);
        }
      })
      .catch(() => setSearchMsg('搜索失败（网络）'));
  };

  const doSearch = () => doSearchWith(searchKw);

  // 周边搜索
  const doAround = () => {
    const kw = aroundKw.trim() || '美食';
    const c = mapEngineRef.current?.getCenter();
    if (!c) { setAroundMsg('地图未就绪'); return; }
    setAroundMsg('搜索中…');
    const g = wgs2gcj(c.lngWgs, c.latWgs);
    fetch(`/api/locate/place?q=${encodeURIComponent(kw)}&lat=${g[1]}&lng=${g[0]}&radius=${aroundRange}`, { credentials: 'include' })
      .then(r => r.json())
      .then(j => {
        if (!j?.ok) { setAroundMsg(j?.error ?? '搜索失败'); return; }
        const pois = (j.pois ?? []) as Poi[];
        setAroundResults(pois);
        setAroundMsg(pois.length ? '' : '无结果');
      })
      .catch(() => setAroundMsg('搜索失败（网络）'));
  };

  // 路线规划
  const doRoute = () => {
    if (!routeFrom.trim() || !routeTo.trim()) { setRouteResult(null); return; }
    const mode = routeMode;
    fetch(`/api/locate/route?from=${encodeURIComponent(routeFrom.trim())}&to=${encodeURIComponent(routeTo.trim())}&mode=${mode}${mode === 'transit' ? `&city=${encodeURIComponent(routeCity)}` : ''}`, { credentials: 'include' })
      .then(r => r.json())
      .then(j => {
        if (!j?.ok) { setRouteResult(null); setMapHint(j?.error ?? '路线规划失败'); return; }
        const d = j.data ?? j;
        setRouteResult({
          distance: Number(d.distance ?? 0),
          duration: Number(d.duration ?? 0),
          from: d.from?.name ?? routeFrom,
          to: d.to?.name ?? routeTo,
          fromLng: d.from?.lng ?? 0, fromLat: d.from?.lat ?? 0,
          toLng: d.to?.lng ?? 0, toLat: d.to?.lat ?? 0,
        });
        setMapHint('');
        const w = g2w(d.from?.lng ?? 0, d.from?.lat ?? 0);
        mapEngineRef.current?.setCenter(w[0], w[1], 13);
      })
      .catch(() => setMapHint('路线规划失败（网络）'));
  };

  // 天气
  const doWeather = () => {
    const c = weaCity.trim() || '深圳';
    setWeaMsg('查询中…');
    fetch(`/api/locate/weather?city=${encodeURIComponent(c)}&ext=all`, { credentials: 'include' })
      .then(r => r.json())
      .then(j => {
        if (!j?.ok) { setWeaMsg(j?.error ?? '查询失败'); return; }
        const casts = (j.casts ?? []) as WeaDay[];
        setWeaDays(casts);
        setWeaNow({ temp: casts[0]?.daytemp ?? '', weather: casts[0]?.dayweather ?? '', wind: `${casts[0]?.daywind ?? ''}风${casts[0]?.daypower ?? ''}`, humidity: '' });
        setWeaMsg('');
      })
      .catch(() => setWeaMsg('查询失败（网络）'));
  };

  const toggleLayer = () => {
    const eng = mapEngineRef.current;
    if (!eng) return;
    eng.setLayer(sat ? 'std' : 'sat');
    setSat(!sat);
  };
  const goHome = () => mapEngineRef.current?.home();

  // 地图页搜索：POI 搜索 + 跳转
  const doMapSearch = () => {
    const q = mapSearch.trim();
    if (!q) return;
    setSearchKw(q);
    doSearch();
    setTab('search');
  };

  return (
    <div className="lm-panel">
      <div className="lm-panel-head">
        <h3 className="lm-panel-title">定位地图</h3>
        <span className="lm-panel-sub">高德 Web 服务 · 免费 · 生产级</span>
      </div>

      <div className="lm-tabs" role="tablist">
        {TABS.map(t => (
          <button key={t.key} role="tab" className={`lm-tab${tab === t.key ? ' on' : ''}`} onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
      </div>

      {/* 地图页 */}
      {tab === 'map' && (
        <div className="lm-tabpage">
          <div className="lm-searchbar">
            <input className="lm-input" value={mapSearch} onChange={e => setMapSearch(e.target.value)}
              placeholder="搜索地点，如「平安金融中心」" spellCheck={false}
              onKeyDown={e => { if (e.key === 'Enter') doMapSearch(); }} />
            <button className="lm-btn lm-primary" onClick={doMapSearch}>搜索</button>
          </div>
          <div className="lm-mapwrap" ref={mapWrapRef} style={{ height: 280 }} />
          <div className="lm-mapbar">
            <button className="lm-btn" onClick={toggleLayer}>{sat ? '标准图' : '卫星图'}</button>
            <button className="lm-btn" onClick={goHome}>回到定位</button>
            <span className="lm-note">拖拽 · 双指缩放 · 双击放大{mapHint ? ` · ${mapHint}` : ''}</span>
          </div>
        </div>
      )}

      {/* 搜索页 */}
      {tab === 'search' && (
        <div className="lm-tabpage">
          <div className="lm-searchbar">
            <input className="lm-input" value={searchKw} onChange={e => setSearchKw(e.target.value)}
              placeholder="输入地点 / 地址，如「深圳北站」" spellCheck={false}
              onKeyDown={e => { if (e.key === 'Enter') doSearch(); }} />
            <button className="lm-btn lm-primary" onClick={doSearch}>搜索</button>
          </div>
          {searchHist.length > 0 && (
            <div className="lm-hist">
              <div className="lm-hist-head">
                <span>搜索历史</span>
                <button className="lm-hist-btn" onClick={() => setHistOpen(!histOpen)}>
                  {histOpen ? '收起' : `全部(${searchHist.length})`}
                </button>
                <button className="lm-hist-btn" onClick={() => { setSearchHist([]); setHistOpen(false); try { localStorage.removeItem('lm.search.hist'); } catch { /* ignore */ } }}>
                  清除
                </button>
              </div>
              <div className="lm-hist-list">
                {(histOpen ? searchHist : searchHist.slice(0, 10)).map(kw => (
                  <button key={kw} className="lm-hist-chip" onClick={() => { setSearchKw(kw); doSearchWith(kw); }}>
                    {kw}
                  </button>
                ))}
              </div>
            </div>
          )}
          {searchMsg && <div className="lm-msg">{searchMsg}</div>}
          {searchResults.length > 0 && (
            <div className="lm-poilist">
              {searchResults.map((p, i) => (
                <div className="lm-poirow" key={i} onClick={() => {
                  if (p.lng && p.lat) {
                    const w = g2w(p.lng, p.lat);
                    mapEngineRef.current?.setCenter(w[0], w[1], 15);
                    setTab('map');
                  }
                }}>
                  <span className="lm-poi-idx">{i + 1}</span>
                  <span className="lm-poi-name">{p.name}</span>
                  {p.address && <span className="lm-poi-dist">{p.address}</span>}
                </div>
              ))}
            </div>
          )}
          {!searchResults.length && !searchMsg && <div className="lm-empty">输入关键词开始搜索，点击结果可在地图定标</div>}
        </div>
      )}

      {/* 周边页 */}
      {tab === 'around' && (
        <div className="lm-tabpage">
          <div className="lm-searchbar">
            <input className="lm-input" value={aroundKw} onChange={e => setAroundKw(e.target.value)}
              placeholder="关键词，如「美食」「地铁站」「咖啡」" spellCheck={false}
              onKeyDown={e => { if (e.key === 'Enter') doAround(); }} />
            <select className="lm-input lm-select" value={aroundRange} onChange={e => setAroundRange(e.target.value)}>
              <option value="1000">1km</option>
              <option value="2000">2km</option>
              <option value="5000">5km</option>
            </select>
            <button className="lm-btn lm-primary" onClick={doAround}>搜索</button>
          </div>
          {aroundMsg && <div className="lm-msg">{aroundMsg}</div>}
          {aroundResults.length > 0 && (
            <div className="lm-poilist">
              {aroundResults.map((p, i) => (
                <div className="lm-poirow" key={i}>
                  <span className="lm-poi-idx">{i + 1}</span>
                  <span className="lm-poi-name">{p.name}</span>
                  {p.address && <span className="lm-poi-dist">{p.address}</span>}
                </div>
              ))}
            </div>
          )}
          {!aroundResults.length && !aroundMsg && <div className="lm-empty">设置关键词，以当前地图中心搜索周边</div>}
        </div>
      )}

      {/* 路线页 */}
      {tab === 'route' && (
        <div className="lm-tabpage">
          <div className="lm-field">
            <input className="lm-input" value={routeFrom} onChange={e => setRouteFrom(e.target.value)}
              placeholder="起点，如「自由北小区」" spellCheck={false} />
          </div>
          <div className="lm-field">
            <input className="lm-input" value={routeTo} onChange={e => setRouteTo(e.target.value)}
              placeholder="终点，如「平安金融中心」" spellCheck={false} />
          </div>
          <div className="lm-route-modes">
            {(['driving', 'transit', 'walking'] as const).map(m => (
              <button key={m} className={`lm-mode${routeMode === m ? ' on' : ''}`} onClick={() => setRouteMode(m)}>
                {MODE_TXT[m]}
              </button>
            ))}
          </div>
          {routeMode === 'transit' && (
            <div className="lm-field">
              <input className="lm-input" value={routeCity} onChange={e => setRouteCity(e.target.value)} placeholder="城市（公交必填）" spellCheck={false} />
            </div>
          )}
          <button className="lm-btn lm-primary lm-full" onClick={doRoute}>规划路线</button>
          {routeResult && (
            <div className="lm-route-sum">
              <div className="lm-route-from">{routeResult.from}</div>
              <div className="lm-route-arrow">→ {MODE_TXT[routeMode]} →</div>
              <div className="lm-route-to">{routeResult.to}</div>
              <span className="lm-route-meta">{fmtDist(routeResult.distance)} · {fmtDur(routeResult.duration)}</span>
              <a className="lm-nav-btn" target="_blank" rel="noreferrer"
                href={`https://uri.amap.com/navigation?from=${routeResult.fromLng},${routeResult.fromLat},${encodeURIComponent(routeResult.from)}&to=${routeResult.toLng},${routeResult.toLat},${encodeURIComponent(routeResult.to)}&mode=${MODE_NAV[routeMode]}&policy=1&src=polaris-lite&coordinate=gaode&callnative=1`}>
                高德导航
              </a>
            </div>
          )}
        </div>
      )}

      {/* 天气页 */}
      {tab === 'weather' && (
        <div className="lm-tabpage">
          <div className="lm-searchbar">
            <input className="lm-input" value={weaCity} onChange={e => setWeaCity(e.target.value)}
              placeholder="城市，如「深圳」「宝安」或 adcode" spellCheck={false}
              onKeyDown={e => { if (e.key === 'Enter') doWeather(); }} />
            <button className="lm-btn lm-primary" onClick={doWeather}>查询</button>
          </div>
          {weaMsg && <div className="lm-msg">{weaMsg}</div>}
          {weaDays.length > 0 && (
            <>
              {weaNow && (
                <div className="lm-wea-now">
                  <div className="lm-wea-big">{weaNow.temp}°</div>
                  <div className="lm-wea-meta">
                    {weaNow.weather}<br />{weaNow.wind}{weaNow.humidity ? ` · 湿度 ${weaNow.humidity}` : ''}
                  </div>
                </div>
              )}
              <div className="lm-wea-grid">
                {weaDays.map((d, i) => (
                  <div className="lm-wea-card" key={i}>
                    <div className="lm-wea-day">{d.date?.slice(5) ?? ''} 周{d.week}</div>
                    <div className="lm-wea-w">{d.dayweather}{d.nightweather !== d.dayweather ? `转${d.nightweather}` : ''}</div>
                    <div className="lm-wea-t">{d.nighttemp}~{d.daytemp}°</div>
                  </div>
                ))}
              </div>
            </>
          )}
          {!weaDays.length && !weaMsg && <div className="lm-empty">输入城市查询实况 + 四日预报</div>}
        </div>
      )}

      {/* 设置页（保留原 key 配置，放最后） */}
      {tab === 'settings' && (
        <div className="lm-tabpage">
          <div className="lm-status">
            <span className="lm-dot" data-on={hasKey} />
            {hasKey ? `已配置（${masked}）` : '未配置 key（地图卡仅显示坐标）'}
          </div>
          <div className="lm-field">
            <input className="lm-input" value={keyInput} onChange={e => setKeyInput(e.target.value)}
              placeholder="粘贴 32 位高德 Web key" spellCheck={false} />
            <div className="lm-actions">
              <button className="lm-btn lm-primary" disabled={busy || !keyInput.trim()} onClick={saveKey}>保存</button>
              {hasKey && <button className="lm-btn" disabled={busy} onClick={clearKey}>清除</button>}
            </div>
          </div>
          {msg && <div className="lm-msg">{msg}</div>}
          <div className="lm-help">
            <p><b>怎么申请：</b>打开 <a href="https://lbs.amap.com" target="_blank" rel="noreferrer">lbs.amap.com</a> → 注册/登录 → 控制台 → 应用管理 → 创建新应用 → 添加 key，类型选「<b>Web服务</b>」。个人开发者免费额度：日 5000 次，足够个人使用。</p>
            <p><b>作用：</b>配置后，地图卡 / 本面板可交互（拖拽/缩放/卫星图）、搜索/周边/路线/天气全可用。</p>
            <p><b>隐私：</b>key 只存在本机服务端（sqlite），不进对话记录、不下发浏览器明文；地图瓦片由服务端代理转发。</p>
          </div>
        </div>
      )}
    </div>
  );
}

// WGS84 → GCJ02（周边搜索用，前端轻量纠偏）
function wgs2gcj(lng: number, lat: number): [number, number] {
  // 复用服务端同款公式的近似（足够周边搜索用）
  const A = 6378245, EE = 0.00669342162296594323;
  let dlat = -100 + 2 * lng + 3 * lat + 0.2 * lat * lat + 0.1 * lng * lat + 0.2 * Math.sqrt(Math.abs(lng));
  dlat += (20 * Math.sin(6 * lng * Math.PI) + 20 * Math.sin(2 * lng * Math.PI)) * 2 / 3;
  dlat += (20 * Math.sin(lat * Math.PI) + 40 * Math.sin(lat / 3 * Math.PI)) * 2 / 3;
  dlat += (160 * Math.sin(lat / 12 * Math.PI) + 320 * Math.sin(lat * Math.PI / 30)) * 2 / 3;
  let dlng = 300 + lng + 2 * lat + 0.1 * lng * lng + 0.1 * lng * lat + 0.1 * Math.sqrt(Math.abs(lng));
  dlng += (20 * Math.sin(6 * lng * Math.PI) + 20 * Math.sin(2 * lng * Math.PI)) * 2 / 3;
  dlng += (20 * Math.sin(lng * Math.PI) + 40 * Math.sin(lng / 3 * Math.PI)) * 2 / 3;
  dlng += (150 * Math.sin(lng / 12 * Math.PI) + 300 * Math.sin(lng / 30 * Math.PI)) * 2 / 3;
  const rl = lat / 180 * Math.PI;
  const m = 1 - EE * Math.sin(rl) * Math.sin(rl);
  const sm = Math.sqrt(m);
  dlat = dlat * 180 / ((A * (1 - EE)) / (m * sm) * Math.PI);
  dlng = dlng * 180 / (A / sm * Math.cos(rl) * Math.PI);
  return [lng + dlng, lat + dlat];
}
