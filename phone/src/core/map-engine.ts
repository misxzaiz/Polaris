/**
 * 地图坐标与完整交互引擎：
 * - 纯数学函数（w2g/g2w/panBy/parsePolyline/haversineMeters/resolveTileUrl）无 DOM 依赖，可直接单测；
 * - createMapEngine(opts) DOM rAF 引擎：零漂移拖拽、双指缩放（锚定中点）、滚轮缩放、
 *   卫星图自动叠加路名层（lbl）、红/蓝水滴标记、精度圈、白边路线折线、多点测距工具。
 */
import type { MapConfig } from './settings.ts';

// ── 1. 精确 WGS84 ↔ GCJ02 坐标纠偏 ─────────────────────────
const A = 6378245;
const EE = 0.00669342162296594323;

function tLat(x: number, y: number): number {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  r += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  return r;
}

function tLng(x: number, y: number): number {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  r += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return r;
}

export function outCN(lng: number, lat: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

export function w2g(lng: number, lat: number): [number, number] {
  if (outCN(lng, lat)) return [lng, lat];
  let dl = tLat(lng - 105, lat - 35);
  let dn = tLng(lng - 105, lat - 35);
  const rl = (lat / 180) * Math.PI;
  const m = 1 - EE * Math.sin(rl) * Math.sin(rl);
  const sm = Math.sqrt(m);
  dl = (dl * 180) / (((A * (1 - EE)) / (m * sm)) * Math.PI);
  dn = (dn * 180) / ((A / sm) * Math.cos(rl) * Math.PI);
  return [lng + dn, lat + dl];
}

export function g2w(lng: number, lat: number): [number, number] {
  const g = w2g(lng, lat);
  return [lng * 2 - g[0], lat * 2 - g[1]];
}

// ── 2. Web Mercator 投影与拖拽计算 ─────────────────────────
export function lng2x(lng: number, z: number): number {
  return ((lng + 180) / 360) * 2 ** z;
}

export function lat2y(lat: number, z: number): number {
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
  const l = (clamped * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(l) + 1 / Math.cos(l)) / Math.PI) / 2) * 2 ** z;
}

export function x2lng(x: number, z: number): number {
  return (x / 2 ** z) * 360 - 180;
}

export function y2lat(y: number, z: number): number {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function panBy(lng: number, lat: number, dx: number, dy: number, z: number): [number, number] {
  return [x2lng(lng2x(lng, z) - dx / 256, z), y2lat(lat2y(lat, z) - dy / 256, z)];
}

export function metersPerPixel(lat: number, z: number): number {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** z;
}

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

export function parsePolyline(s?: string): Array<Array<[number, number]>> {
  if (!s || typeof s !== 'string') return [];
  return s
    .split('|')
    .map((seg) =>
      seg
        .split(';')
        .map((pt) => {
          const [lo, la] = pt.split(',').map(Number);
          return [lo, la] as [number, number];
        })
        .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])),
    )
    .filter((seg) => seg.length > 0);
}

/** 根据 MapConfig 生成瓦片 URL（支持 std / sat / lbl 卫星路名叠加层） */
export function resolveTileUrl(mapCfg: MapConfig, x: number, y: number, z: number, layer: 'std' | 'sat' | 'lbl' = 'std'): string {
  const sub = (Math.abs(x + y) % 4) + 1;
  if (layer === 'lbl') {
    // 卫星图透明路名叠加层（高德 style=8）
    return `https://wprd0${sub}.is.autonavi.com/appmaptile?x=${x}&y=${y}&z=${z}&lang=zh_cn&size=1&scale=1&style=8`;
  }
  if (mapCfg.provider === 'osm') {
    if (layer === 'sat') return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
    return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
  }
  const tpl = layer === 'sat' ? mapCfg.satelliteTileUrl : mapCfg.standardTileUrl;
  return tpl
    .replace(/\{s\}/g, String(sub))
    .replace(/\{x\}/g, String(x))
    .replace(/\{y\}/g, String(y))
    .replace(/\{z\}/g, String(z));
}

export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '—';
  return meters >= 1000 ? `${(meters / 1000).toFixed(1)} 公里` : `${Math.round(meters)} 米`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  const min = Math.round(seconds / 60);
  if (min < 60) return `${Math.max(1, min)} 分钟`;
  const h = Math.floor(min / 60);
  const rem = min % 60;
  return rem ? `${h} 小时 ${rem} 分钟` : `${h} 小时`;
}

// ── 3. rAF 高性能 DOM 地图引擎 ──

export interface MapEngineMarker {
  lng: number;
  lat: number;
  label?: string;
  gcj?: boolean;
}

export interface MapEngineHandle {
  attach(el: HTMLElement): () => void;
  detach(): void;
  setLayer(layer: 'std' | 'sat'): void;
  setZoom(z: number): void;
  zoomBy(delta: number): void;
  setCenter(lng: number, lat: number, z?: number, isGcj?: boolean): void;
  setMarkers(main: MapEngineMarker | null, extra?: MapEngineMarker[]): void;
  setRoute(polyline?: string | null, color?: string): void;
  toggleMeasure(on?: boolean): boolean;
  clearMeasure(): void;
  getState(): { lng: number; lat: number; z: number; layer: 'std' | 'sat'; measuring: boolean };
}

export function createMapEngine(opts: {
  tileUrl: (x: number, y: number, z: number, layer: 'std' | 'sat' | 'lbl') => string;
  usesGcj: boolean;
  initialCenter?: [number, number];
  initialZoom?: number;
  onStateChange?: (st: { lng: number; lat: number; z: number; layer: 'std' | 'sat'; measuring: boolean }) => void;
}): MapEngineHandle {
  const toMap = (lng: number, lat: number, gcj?: boolean): [number, number] => {
    if (!opts.usesGcj) return [lng, lat];
    return gcj ? [lng, lat] : w2g(lng, lat);
  };

  let [cLng, cLat] = opts.initialCenter ?? toMap(114.0579, 22.5431, false);
  let zoom = opts.initialZoom ?? 15;
  let layer: 'std' | 'sat' = 'std';
  let mainMarker: { g: [number, number]; label: string } | null = null;
  let extraMarkers: Array<{ g: [number, number]; label: string }> = [];
  let routeSegs: Array<Array<[number, number]>> = [];
  let routeColor = '#3b82f6';
  let measureOn = false;
  let measurePts: Array<[number, number]> = [];

  let stage: HTMLDivElement | null = null;
  let scaleTextEl: HTMLSpanElement | null = null;
  let ro: ResizeObserver | null = null;
  let raf = 0;

  const notify = (): void => {
    opts.onStateChange?.({ lng: cLng, lat: cLat, z: zoom, layer, measuring: measureOn });
  };

  const schedule = (): void => {
    if (!raf && typeof requestAnimationFrame !== 'undefined') {
      raf = requestAnimationFrame(() => {
        raf = 0;
        draw();
      });
    }
  };

  const draw = (): void => {
    if (!stage) return;
    const W = stage.clientWidth;
    const H = stage.clientHeight;
    if (!W || !H) return;
    stage.innerHTML = '';
    const z = zoom;
    const n = 2 ** z;
    const cx = lng2x(cLng, z);
    const cy = lat2y(cLat, z);
    const ox = W / 2 - cx * 256;
    const oy = H / 2 - cy * 256;
    const x0 = Math.floor(-ox / 256);
    const x1 = Math.floor((W - ox) / 256);
    const y0 = Math.floor(-oy / 256);
    const y1 = Math.floor((H - oy) / 256);

    const frag = document.createDocumentFragment();
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        if (y < 0 || y >= n) continue;
        const wx = ((x % n) + n) % n;
        const im = document.createElement('img');
        im.className = 'lm-tile';
        im.draggable = false;
        im.alt = '';
        im.src = opts.tileUrl(wx, y, z, layer);
        im.style.left = `${Math.round(x * 256 + ox)}px`;
        im.style.top = `${Math.round(y * 256 + oy)}px`;
        frag.appendChild(im);
        // 卫星图层自动叠加路名标注层（高德 style=8）
        if (layer === 'sat' && opts.usesGcj) {
          const lb = document.createElement('img');
          lb.className = 'lm-tile lm-tile-lbl';
          lb.draggable = false;
          lb.alt = '';
          lb.src = opts.tileUrl(wx, y, z, 'lbl');
          lb.style.left = im.style.left;
          lb.style.top = im.style.top;
          frag.appendChild(lb);
        }
      }
    }

    // 路线折线（白边光晕 + 主色线）
    if (routeSegs.length) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'lm-route');
      svg.setAttribute('width', String(W));
      svg.setAttribute('height', String(H));
      for (const seg of routeSegs) {
        if (seg.length < 2) continue;
        const d = seg
          .map((p, i) => `${i === 0 ? 'M' : 'L'}${(lng2x(p[0], z) * 256 + ox).toFixed(1)} ${(lat2y(p[1], z) * 256 + oy).toFixed(1)}`)
          .join(' ');
        const halo = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        halo.setAttribute('d', d);
        halo.setAttribute('fill', 'none');
        halo.setAttribute('stroke', '#fff');
        halo.setAttribute('stroke-width', '7');
        halo.setAttribute('stroke-linecap', 'round');
        halo.setAttribute('stroke-linejoin', 'round');
        halo.setAttribute('opacity', '0.85');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', routeColor);
        path.setAttribute('stroke-width', '4.2');
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
        svg.appendChild(halo);
        svg.appendChild(path);
      }
      frag.appendChild(svg);
    }

    // 标记点渲染（主标记红水滴 + 附加标记蓝水滴）
    const appendPin = (g: [number, number], label: string, main: boolean): void => {
      const px = lng2x(g[0], z) * 256 + ox;
      const py = lat2y(g[1], z) * 256 + oy;
      if (px < -40 || px > W + 40 || py < -50 || py > H + 50) return;
      const pin = document.createElement('div');
      pin.className = main ? 'lm-pin lm-pin-main' : 'lm-pin';
      pin.style.left = `${Math.round(px)}px`;
      pin.style.top = `${Math.round(py)}px`;
      pin.innerHTML = `<svg width="${main ? 28 : 24}" height="${main ? 36 : 30}" viewBox="0 0 36 48"><path d="M18 2C9.2 2 2 9.2 2 18c0 11 16 28 16 28s16-17 16-28c0-8.8-7.2-16-16-16z" fill="${main ? '#ff4d4f' : '#3b82f6'}" stroke="#fff" stroke-width="2.4"/><circle cx="18" cy="18" r="5.5" fill="#fff"/></svg>`;
      frag.appendChild(pin);
      if (label) {
        const lb = document.createElement('div');
        lb.className = 'lm-mlabel';
        lb.textContent = label.slice(0, 14);
        lb.style.left = `${Math.round(px)}px`;
        lb.style.top = `${Math.round(py + 3)}px`;
        frag.appendChild(lb);
      }
    };
    for (const m of extraMarkers) appendPin(m.g, m.label, false);
    if (mainMarker) appendPin(mainMarker.g, mainMarker.label, true);

    // 测距层
    if (measureOn && measurePts.length) {
      let prev: [number, number, number, number] | null = null;
      let total = 0;
      for (const p of measurePts) {
        const ppx = lng2x(p[0], z) * 256 + ox;
        const ppy = lat2y(p[1], z) * 256 + oy;
        const dot = document.createElement('div');
        dot.className = 'lm-mpt';
        dot.style.left = `${Math.round(ppx)}px`;
        dot.style.top = `${Math.round(ppy)}px`;
        frag.appendChild(dot);
        if (prev) {
          const dx = ppx - prev[0];
          const dy = ppy - prev[1];
          const ln = document.createElement('div');
          ln.className = 'lm-mline';
          ln.style.left = `${prev[0]}px`;
          ln.style.top = `${prev[1]}px`;
          ln.style.width = `${Math.hypot(dx, dy)}px`;
          ln.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
          frag.appendChild(ln);
          const seg = haversineMeters(prev[3], prev[2], p[1], p[0]);
          total += seg;
          const mid = document.createElement('div');
          mid.className = 'lm-mdist';
          mid.textContent = formatDistance(seg);
          mid.style.left = `${Math.round((prev[0] + ppx) / 2)}px`;
          mid.style.top = `${Math.round((prev[1] + ppy) / 2)}px`;
          frag.appendChild(mid);
        }
        prev = [ppx, ppy, p[0], p[1]];
      }
      if (measurePts.length > 1 && prev) {
        const tot = document.createElement('div');
        tot.className = 'lm-mdist lm-mdist-total';
        tot.textContent = `总计 ${formatDistance(total)}`;
        tot.style.left = `${Math.round(prev[0])}px`;
        tot.style.top = `${Math.round(prev[1] - 22)}px`;
        frag.appendChild(tot);
      }
    }

    stage.appendChild(frag);
    if (scaleTextEl) scaleTextEl.textContent = formatDistance(Math.round(metersPerPixel(cLat, z) * 64));
  };

  let cleanup: (() => void) | null = null;

  return {
    attach(el: HTMLElement) {
      this.detach();
      stage = document.createElement('div');
      stage.className = 'lm-stage';
      el.appendChild(stage);

      const scale = document.createElement('div');
      scale.className = 'pp-imap-scale';
      scaleTextEl = document.createElement('span');
      const bar = document.createElement('span');
      bar.className = 'pp-imap-scale-bar';
      scale.appendChild(scaleTextEl);
      scale.appendChild(bar);
      el.appendChild(scale);

      // 指针拖拽 + 双指捏合缩放
      const pointers = new Map<number, { x: number; y: number }>();
      let dragStart: { x: number; y: number; lng: number; lat: number; moved: boolean } | null = null;
      let pinchStartDist = 0;
      let pinchBaseZoom = zoom;

      const onDown = (e: PointerEvent): void => {
        if ((e.target as HTMLElement).closest('button')) return;
        el.setPointerCapture(e.pointerId);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pointers.size === 1) {
          dragStart = { x: e.clientX, y: e.clientY, lng: cLng, lat: cLat, moved: false };
        } else if (pointers.size === 2) {
          dragStart = null;
          const [a, b] = [...pointers.values()];
          pinchStartDist = Math.hypot(a.x - b.x, a.y - b.y);
          pinchBaseZoom = zoom;
        }
      };

      const onMove = (e: PointerEvent): void => {
        if (!pointers.has(e.pointerId)) return;
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pointers.size === 2 && pinchStartDist > 10) {
          const [a, b] = [...pointers.values()];
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          const delta = Math.round(Math.log2(dist / pinchStartDist));
          const nextZ = Math.min(18, Math.max(4, pinchBaseZoom + delta));
          if (nextZ !== zoom) {
            zoom = nextZ;
            schedule();
            notify();
          }
          return;
        }
        if (dragStart) {
          const dx = e.clientX - dragStart.x;
          const dy = e.clientY - dragStart.y;
          if (Math.hypot(dx, dy) > 4) dragStart.moved = true;
          [cLng, cLat] = panBy(dragStart.lng, dragStart.lat, dx, dy, zoom);
          schedule();
        }
      };

      const onUp = (e: PointerEvent): void => {
        const wasTap = dragStart && !dragStart.moved && pointers.size === 1;
        pointers.delete(e.pointerId);
        if (pointers.size === 0) dragStart = null;
        if (wasTap && measureOn && stage) {
          const rect = stage.getBoundingClientRect();
          const px = e.clientX - rect.left;
          const py = e.clientY - rect.top;
          const cx = lng2x(cLng, zoom);
          const cy = lat2y(cLat, zoom);
          const ox = stage.clientWidth / 2 - cx * 256;
          const oy = stage.clientHeight / 2 - cy * 256;
          measurePts.push([x2lng((px - ox) / 256, zoom), y2lat((py - oy) / 256, zoom)]);
          schedule();
        } else if (pointers.size === 0) {
          notify();
        }
      };

      const onWheel = (e: WheelEvent): void => {
        e.preventDefault();
        const nextZ = Math.min(18, Math.max(4, zoom + (e.deltaY < 0 ? 1 : -1)));
        if (nextZ !== zoom) {
          zoom = nextZ;
          schedule();
          notify();
        }
      };

      el.addEventListener('pointerdown', onDown);
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
      el.addEventListener('wheel', onWheel, { passive: false });

      ro = new ResizeObserver(() => schedule());
      ro.observe(el);
      schedule();

      cleanup = () => {
        el.removeEventListener('pointerdown', onDown);
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
        el.removeEventListener('wheel', onWheel);
        ro?.disconnect();
        ro = null;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        stage?.remove();
        scale.remove();
        stage = null;
        scaleTextEl = null;
      };
      return () => this.detach();
    },
    detach() {
      cleanup?.();
      cleanup = null;
    },
    setLayer(l) {
      layer = l;
      schedule();
      notify();
    },
    setZoom(z) {
      zoom = Math.min(18, Math.max(4, Math.round(z)));
      schedule();
      notify();
    },
    zoomBy(d) {
      this.setZoom(zoom + d);
    },
    setCenter(lng, lat, z, isGcj) {
      [cLng, cLat] = toMap(lng, lat, isGcj);
      if (z !== undefined) zoom = Math.min(18, Math.max(4, Math.round(z)));
      schedule();
      notify();
    },
    setMarkers(main, extra = []) {
      mainMarker = main ? { g: toMap(main.lng, main.lat, main.gcj), label: main.label ?? '' } : null;
      extraMarkers = extra.map((m) => ({ g: toMap(m.lng, m.lat, m.gcj), label: m.label ?? '' }));
      schedule();
    },
    setRoute(polyline, color = '#3b82f6') {
      routeSegs = polyline ? parsePolyline(polyline) : [];
      routeColor = color;
      schedule();
    },
    toggleMeasure(on) {
      measureOn = on !== undefined ? on : !measureOn;
      if (!measureOn) measurePts = [];
      schedule();
      notify();
      return measureOn;
    },
    clearMeasure() {
      measurePts = [];
      schedule();
    },
    getState() {
      return { lng: cLng, lat: cLat, z: zoom, layer, measuring: measureOn };
    },
  };
}
