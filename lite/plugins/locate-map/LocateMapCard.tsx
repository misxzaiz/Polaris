/**
 * locate-map 地图卡 v3（2026-12-10 按目标全面升级）。
 * 数据：locate_map / locate_route / locate_place 工具 artifact.data。
 *
 * 两种卡片形态：
 * - 标记卡：主标记（红）+ 附加标记（蓝+标签）+ 可选 POI 列表
 * - 路线卡：起终点标记 + 路线折线 + 距离耗时条 + 「高德导航」深链按钮
 *
 * key 不落对话档：挂载时 GET /api/locate/config 拿脱敏态。
 * 引擎：plugins/locate-map/lib/map-engine.mjs。
 */
import { useEffect, useRef, useState } from 'react';
import { createMapEngine, g2w } from './lib/map-engine.mjs';

type Marker = { lat: number; lng: number; label?: string; coord?: 'wgs' | 'gcj' };
type Poi = { name: string; address?: string; distance?: number };

type ArtifactData = {
  // 标记卡
  lat?: number; lng?: number; coord?: 'wgs' | 'gcj'; acc?: number; zoom?: number;
  label?: string; address?: string; placeName?: string;
  markers?: Marker[]; poiList?: Poi[];
  // 路线卡
  type?: 'route'; mode?: 'driving' | 'transit' | 'walking';
  from?: { lng: number; lat: number; name: string };
  to?: { lng: number; lat: number; name: string };
  distance?: number; duration?: number; polyline?: string; summary?: string;
  // 公共
  hasKey?: boolean; maskedKey?: string;
};

function proxyTileUrl(x: number, y: number, z: number, layer: string) {
  return `/api/locate/tiles?x=${x}&y=${y}&z=${z}&layer=${layer}`;
}

function fmtDist(m: number) { return m >= 1000 ? (m / 1000).toFixed(1) + 'km' : Math.round(m) + 'm'; }
function fmtDur(s: number) {
  if (s >= 3600) return Math.floor(s / 3600) + 'h' + Math.round((s % 3600) / 60) + 'm';
  return Math.max(1, Math.round(s / 60)) + '分钟';
}

const MODE_TXT: Record<string, string> = { driving: '驾车', transit: '公交', walking: '步行' };

export function LocateMapCard({ data, title }: { data?: ArtifactData; title?: string }) {
  const d = data;
  const isRoute = d?.type === 'route' && d?.polyline && d?.from && d?.to;
  const wrapRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<ReturnType<typeof createMapEngine> | null>(null);
  const [mode, setMode] = useState<'loading' | 'map' | 'plain' | 'error'>('loading');
  const [hint, setHint] = useState('');
  const [sat, setSat] = useState(false);
  const [measuring, setMeasuring] = useState(false);
  const [scaleTxt, setScaleTxt] = useState('');

  // 数值合法性
  const lat = d?.lat ?? 0, lng = d?.lng ?? 0, acc = d?.acc ?? 0;
  const coord = d?.coord === 'gcj' ? 'gcj' : 'wgs';
  const label = d?.label || title || '位置';

  useEffect(() => {
    const valid = isRoute || (Number.isFinite(lat) && Number.isFinite(lng) && (lat || lng));
    if (!valid) { setMode('error'); return; }
    let dead = false;
    setMode('loading');
    fetch('/api/locate/config', { credentials: 'include' })
      .then(r => r.json())
      .then(j => {
        if (dead) return;
        if (j?.hasKey) { setMode('map'); setHint(''); }
        else { setMode('plain'); setHint('未配置高德 Web key——在「定位地图」面板配置后即可渲染交互地图'); }
      })
      .catch(() => { if (!dead) { setMode('plain'); setHint('地图服务暂不可用'); } });
    return () => { dead = true; };
  }, [lat, lng, isRoute]);

  // 挂引擎（wrapRef 全模式常驻：lm-card position:relative + display:none 隐藏，根治 v2 死锁）
  useEffect(() => {
    if (mode !== 'map') return;
    const wrap = wrapRef.current;
    if (!wrap || engineRef.current) return;
    // 引擎 marker 统一 WGS84 入口（内部 w2g 纠偏）；coord=gcj 的数据先 g2w 逆变换，避免双重纠偏
    let mLat = lat, mLng = lng;
    if (!isRoute && coord === 'gcj') {
      const w = g2w(lng, lat);
      mLng = w[0]; mLat = w[1];
    }
    const eng = isRoute
      ? createMapEngine({
          tileUrl: proxyTileUrl,
          marker: { lngWgs: d!.from!.lng, latWgs: d!.from!.lat },
          zoom: 13,
          route: { polyline: d!.polyline! },
          extraMarkers: [{ lng: d!.to!.lng, lat: d!.to!.lat, label: d!.to!.name, gcj: true }],
        })
      : createMapEngine({
          tileUrl: proxyTileUrl,
          marker: { lngWgs: mLng, latWgs: mLat, acc },
          zoom: Math.min(18, Math.max(3, Math.round(Number(d?.zoom ?? 16)) || 16)),
          extraMarkers: (d?.markers ?? []).slice(0, 10).map(m => ({
            lng: m.lng, lat: m.lat, label: m.label, gcj: m.coord === 'gcj',
          })),
        });
    eng.attach(wrap);
    engineRef.current = eng;
    return () => { eng.detach(); engineRef.current = null; };
  }, [mode, lat, lng, acc, isRoute, coord]);

  // 比例尺文本
  useEffect(() => {
    if (mode !== 'map') return;
    let dead = false;
    const tick = () => {
      if (dead) return;
      const eng = engineRef.current;
      if (eng) {
        const z = eng.getCenter().z;
        const meters = [100, 200, 500, 1000, 2000][Math.max(0, Math.min(4, z - 14))] || 100;
        setScaleTxt(meters >= 1000 ? meters / 1000 + 'km' : meters + 'm');
      }
      setTimeout(tick, 800);
    };
    tick();
    return () => { dead = true; };
  }, [mode]);

  const toggleLayer = () => {
    const eng = engineRef.current;
    if (!eng) return;
    eng.setLayer(sat ? 'std' : 'sat');
    setSat(!sat);
  };
  const goHome = () => engineRef.current?.home();
  const toggleMeasure = () => {
    const eng = engineRef.current;
    if (!eng) return;
    const next = !measuring;
    eng.setMeasure(next);
    setMeasuring(next);
  };

  // gcj 主标记已在挂引擎时 g2w 逆变换处理
  void coord;

  if (mode === 'error') {
    return <div className="lm-card">坐标数据异常，无法渲染</div>;
  }

  const copyTxt = isRoute
    ? `${d!.from!.lat.toFixed(6)},${d!.from!.lng.toFixed(6)} → ${d!.to!.lat.toFixed(6)},${d!.to!.lng.toFixed(6)}`
    : `${lat.toFixed(6)},${lng.toFixed(6)}`;

  return (
    <div className="lm-card">
      <div className="lm-head">
        <span className="lm-title">{label}</span>
        <span className="lm-coord" title="点击复制坐标"
          onClick={() => navigator.clipboard?.writeText(copyTxt).catch(() => undefined)}>
          {isRoute ? `${MODE_TXT[d!.mode ?? 'driving']} · ${fmtDist(d!.distance ?? 0)} · ${fmtDur(d!.duration ?? 0)}`
            : `${lat.toFixed(6)}, ${lng.toFixed(6)}${acc ? ` · ±${Math.round(acc)}m` : ''}`}
        </span>
      </div>

      {isRoute && (
        <div className="lm-routebar">
          <span className="lm-route-from">{d!.from!.name}</span>
          <span className="lm-route-arrow">→ {MODE_TXT[d!.mode ?? 'driving']} →</span>
          <span className="lm-route-to">{d!.to!.name}</span>
          <a className="lm-nav-btn" target="_blank" rel="noreferrer"
            href={`https://uri.amap.com/navigation?from=${d!.from!.lng},${d!.from!.lat},${encodeURIComponent(d!.from!.name)}&to=${d!.to!.lng},${d!.to!.lat},${encodeURIComponent(d!.to!.name)}&mode=${d!.mode === 'walking' ? 'walk' : d!.mode === 'transit' ? 'bus' : 'car'}&policy=1&src=polaris-lite&coordinate=gaode&callnative=1`}>
            高德导航
          </a>
        </div>
      )}

      <div className="lm-mapwrap" ref={wrapRef} style={mode !== 'map' ? { display: 'none' } : undefined} />
      {mode === 'loading' && <div className="lm-loading">地图加载中…</div>}
      {mode === 'map' ? (
        <>
          <div className="lm-zoomcol">
            <button className="lm-iconbtn" title="放大" onClick={() => zoomBy(engineRef.current, 1)}>＋</button>
            <button className="lm-iconbtn" title="缩小" onClick={() => zoomBy(engineRef.current, -1)}>－</button>
            <button className="lm-iconbtn" title="回到标记点" onClick={goHome}>◎</button>
          </div>
          <div className="lm-foot">
            <button className="lm-btn" onClick={toggleLayer}>{sat ? '标准图' : '卫星图'}</button>
            <button className={`lm-btn${measuring ? ' lm-btn-warn' : ''}`} onClick={toggleMeasure}>
              {measuring ? '退出测距' : '测距'}
            </button>
            <span className="lm-note">双击放大 · 双指缩放{measuring ? ' · 点图加点' : ''}</span>
            {scaleTxt && <span className="lm-scale">{scaleTxt}</span>}
          </div>
        </>
      ) : null}
      {mode === 'plain' && (
        <div className="lm-plain">
          <div className="lm-plain-coord">{lat.toFixed(6)}, {lng.toFixed(6)}{acc ? `（精度 ±${Math.round(acc)} 米）` : ''}</div>
          <div className="lm-hint">{hint || '正在加载地图…'}</div>
        </div>
      )}
      {d?.address && !isRoute && <div className="lm-addr">{d.address}</div>}
      {isRoute && d!.summary && <div className="lm-addr">{d!.summary}</div>}
      {d?.poiList && d.poiList.length > 1 && (
        <div className="lm-poilist">
          {d.poiList.slice(0, 10).map((p, i) => (
            <div className="lm-poirow" key={i}>
              <span className="lm-poi-idx">{i + 1}</span>
              <span className="lm-poi-name">{p.name}</span>
              {p.distance ? <span className="lm-poi-dist">{fmtDist(p.distance)}</span> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function zoomBy(eng: ReturnType<typeof createMapEngine> | null, dz: number) {
  if (!eng) return;
  const c = eng.getCenter();
  eng.setCenter(c.lngWgs, c.latWgs, Math.min(18, Math.max(3, c.z + dz)));
}
