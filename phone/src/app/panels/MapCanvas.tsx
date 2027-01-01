/**
 * 高性能可交互地图画布（独立于完整地图面板）：
 * StageDock 停靠栏与 ToolCard 地图卡只需这块轻量画布（依赖仅 map-engine + store），
 * 不应连带把完整 MapTransitPanel 的 self-ops 等重组件拉进首屏分块（P3 拆分）。
 */
import { useEffect, useRef, useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { createMapEngine, resolveTileUrl, type MapEngineHandle } from '../../core/map-engine.ts';
import type { MapRouteData } from '../../core/types.ts';

export interface MapMarkerInput {
  name: string;
  lat: number;
  lon: number;
  gcj?: boolean;
  address?: string;
}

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
