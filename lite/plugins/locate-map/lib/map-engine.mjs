/**
 * locate-map 公共地图引擎（纯逻辑，无 DOM）：
 * 从 2026-12-10 v3 原型（previewId cdf53514）抽取，真浏览器验证通过
 * （瓦片 20/20、拖动无漂移、双指缩放锚定中点、测距渲染正常）。
 *
 * 用法：
 *   import { geo, merc, createMapEngine } from './lib/map-engine.mjs'
 *   const eng = createMapEngine({ tileUrl: (x,y,z,layer)=>`...` })
 *   eng.attach(containerEl)  → 返回 detach()
 *
 * 引擎持有全部交互状态；宿主只提供容器 + 瓦片 URL 生成器（可注入：
 * skill 用 wprd 免费通道、插件卡走服务端代理 /api/locate/tiles?x&y&z&layer）。
 */

// ── 1. 坐标换算：精确 WGS84 <-> GCJ02 ─────────────────────────
const A = 6378245, EE = 0.00669342162296594323;
function tLat(x, y) {
  let r = -100 + 2 * x + 3 * y + .2 * y * y + .1 * x * y + .2 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3;
  r += (20 * Math.sin(y * Math.PI) + 40 * Math.sin(y / 3 * Math.PI)) * 2 / 3;
  r += (160 * Math.sin(y / 12 * Math.PI) + 320 * Math.sin(y * Math.PI / 30)) * 2 / 3;
  return r;
}
function tLng(x, y) {
  let r = 300 + x + 2 * y + .1 * x * x + .1 * x * y + .1 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3;
  r += (20 * Math.sin(x * Math.PI) + 40 * Math.sin(x / 3 * Math.PI)) * 2 / 3;
  r += (150 * Math.sin(x / 12 * Math.PI) + 300 * Math.sin(x / 30 * Math.PI)) * 2 / 3;
  return r;
}
function outCN(lng, lat) {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}
/** WGS84 → GCJ02（中国境外原样返回）。入参 [lng, lat]，返回 [lng, lat] */
export function w2g(lng, lat) {
  if (outCN(lng, lat)) return [lng, lat];
  let dl = tLat(lng - 105, lat - 35), dn = tLng(lng - 105, lat - 35);
  const rl = lat / 180 * Math.PI;
  const m = 1 - EE * Math.sin(rl) * Math.sin(rl);
  const sm = Math.sqrt(m);
  dl = dl * 180 / ((A * (1 - EE)) / (m * sm) * Math.PI);
  dn = dn * 180 / (A / sm * Math.cos(rl) * Math.PI);
  return [lng + dn, lat + dl];
}
/** GCJ02 → WGS84（一次迭代近似，误差 < 1m） */
export function g2w(lng, lat) {
  const g = w2g(lng, lat);
  return [lng * 2 - g[0], lat * 2 - g[1]];
}
export const geo = { w2g, g2w };

// ── 2. Web Mercator ─────────────────────────────────────────
export function lng2x(lng, z) { return (lng + 180) / 360 * Math.pow(2, z); }
export function lat2y(lat, z) {
  const l = lat * Math.PI / 180;
  return (1 - Math.log(Math.tan(l) + 1 / Math.cos(l)) / Math.PI) / 2 * Math.pow(2, z);
}
export function x2lng(x, z) { return x / Math.pow(2, z) * 360 - 180; }
export function y2lat(y, z) {
  const n = Math.PI - 2 * Math.PI * y / Math.pow(2, z);
  return 180 / Math.PI * Math.atan(.5 * (Math.exp(n) - Math.exp(-n)));
}
/** 某纬度某层级下每像素多少米 */
export function mpp(lat, z) { return 156543.03392 * Math.cos(lat * Math.PI / 180) / Math.pow(2, z); }

/**
 * 拖拽回写：屏幕位移 (dx,dy)（px）→ 新中心 [lng,lat]（GCJ02）。
 * 约定：屏幕 X 向右为正、Y 向下为正；Mercator 瓦片 X 向右、Y 向下。
 * 拖拽时地图内容跟手：向右拖（dx>0）中心西移（gLng 减小，取 -dx），
 * 向下拖（dy>0）中心北移（gLat 增大，取 -dy——lat2y 单调递减，北在上）。
 * 2026-12-10 修复：此前纬度轴误用 +dy，导致拖拽垂直方向与鼠标相反。
 */
export function panBy(gLng, gLat, dx, dy, z) {
  const nlng = x2lng(lng2x(gLng, z) - dx / 256, z);
  const nlat = y2lat(lat2y(gLat, z) - dy / 256, z);
  return [nlng, nlat];
}

/** 高德 polyline "lng,lat;lng,lat|lng,lat..." → 段数组 [[[lng,lat],...],...]（GCJ02 原样） */
export function parsePolyline(s) {
  if (!s || typeof s !== 'string') return [];
  return s.split('|').map(seg => seg.split(';').map(pt => {
    const m = pt.split(',');
    return [parseFloat(m[0]), parseFloat(m[1])];
  }).filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1])));
}

// ── 3. haversine 测距 ────────────────────────────────────────
export function haver(a1, o1, a2, o2) {
  const R = 6371000, dA = (a2 - a1) * Math.PI / 180, dO = (o2 - o1) * Math.PI / 180;
  const s = Math.sin(dA / 2) * Math.sin(dA / 2) +
    Math.cos(a1 * Math.PI / 180) * Math.cos(a2 * Math.PI / 180) * Math.sin(dO / 2) * Math.sin(dO / 2);
  return 2 * R * Math.asin(Math.sqrt(s));
}

// ── 4. 免费瓦片 URL（wprd 通道，必须带 z 参数，v2 原型缺 z 全 404 的教训） ──
export function freeTileUrl(x, y, z, layer) {
  const sub = ((x + y) % 4 + 1);
  const q = `x=${x}&y=${y}&lang=zh_cn&size=1&scale=1&z=${z}`;
  return layer === 'sat'
    ? `https://wprd0${sub}.is.autonavi.com/appmaptile?${q}&style=6`
    : `https://wprd0${sub}.is.autonavi.com/appmaptile?${q}&style=8`;
}

// ── 5. 地图引擎（DOM 交互 + 瓦片层 + 标记 + 测距 + 路线） ──
/**
 * createMapEngine(opts)
 *   opts.tileUrl(x, y, z, layer) → string   瓦片 URL（必填）
 *   opts.getTileUrl 可选同上（别名）
 *   opts.marker { lngWgs, latWgs, acc }    定位点（WGS84），引擎内部转 GCJ
 *   opts.zoom 初始层级（默认 16）
 *   opts.height 容器高（默认 320px）——宿主也可自己定 CSS
 *   opts.onChange(state)                    中心/层级变化回调（state={lngWgs,latWgs,z}）
 *   opts.extraMarkers [{ lng, lat, label, gcj }]  附加标记（gcj=true 时已是 GCJ02 不纠偏）
 *   opts.route { polyline, color }          路线（polyline="lng,lat;lng,lat|lng,lat..." GCJ02）
 * 返回 engine：{ attach(el), detach(), setLayer, setHome, getCenter, setCenter(lngWgs,latWgs,z), on/off }
 */
export function createMapEngine(opts = {}) {
  const tileUrl = opts.tileUrl || opts.getTileUrl;
  if (!tileUrl) throw new Error('tileUrl required');

  const marker = { lngWgs: opts.marker?.lngWgs ?? 0, latWgs: opts.marker?.latWgs ?? 0, acc: opts.marker?.acc ?? 0 };
  let homeG = markerW2G(marker.lngWgs, marker.latWgs);
  // 附加标记：统一转 GCJ02 存储
  const extra = (opts.extraMarkers ?? []).map(m => {
    const g = m.gcj ? [m.lng, m.lat] : w2g(m.lng, m.lat);
    return { g: [g[0], g[1]], label: m.label ?? '' };
  });
  // 路线：polyline "lng,lat;lng,lat|..." → [[ [lng,lat], ... ], ...] GCJ02
  const route = opts.route ? parsePolyline(opts.route.polyline) : null;
  const routeColor = opts.route?.color ?? '#3fa7ff';
  const st = {
    gLat: homeG[1], gLng: homeG[0],
    z: opts.zoom ?? 16,
    layer: 'std',
  };
  function markerW2G(lng, lat, gcj) { return gcj ? [lng, lat] : w2g(lng, lat); }
  let container = null, vt = null;
  let measure = { on: false, pts: [] };
  const listeners = { change: [], layer: [] };

  function emitChange() {
    const w = g2w(st.gLng, st.gLat);
    for (const f of listeners.change) f({ lngWgs: w[0], latWgs: w[1], z: st.z });
  }

  // 绘制（rAF 合帧）
  let raf = 0;
  function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(); }); }

  function draw() {
    raf = 0;
    if (!vt) return;
    vt.innerHTML = '';
    const W = vt.clientWidth, H = vt.clientHeight;
    if (!W || !H) return;
    const z = st.z, n = Math.pow(2, z);
    const cx = lng2x(st.gLng, z), cy = lat2y(st.gLat, z);
    const ox = W / 2 - cx * 256, oy = H / 2 - cy * 256;
    const x0 = Math.floor(-ox / 256), x1 = Math.floor((W - ox) / 256);
    const y0 = Math.floor(-oy / 256), y1 = Math.floor((H - oy) / 256);
    const frag = document.createDocumentFragment();
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      if (y < 0 || y >= n) continue;
      const wx = ((x % n) + n) % n;
      const im = document.createElement('img');
      im.className = 'lm-tile'; im.draggable = false; im.alt = '';
      im.src = tileUrl(wx, y, z, st.layer);
      im.style.left = (x * 256 + ox) + 'px'; im.style.top = (y * 256 + oy) + 'px';
      frag.appendChild(im);
      if (st.layer === 'sat') { // 卫星图叠加路名层
        const lb = document.createElement('img');
        lb.className = 'lm-tile lm-tile-lbl'; lb.draggable = false; lb.alt = '';
        lb.src = tileUrl(wx, y, z, 'lbl');
        lb.style.left = im.style.left; lb.style.top = im.style.top;
        frag.appendChild(lb);
      }
    }
    // 定位点 + 精度圈
    const px = lng2x(homeG[0], z) * 256 + ox, py = lat2y(homeG[1], z) * 256 + oy;
    if (marker.acc) {
      const r = Math.max(marker.acc / mpp(st.gLat, z), 8);
      const ac = document.createElement('div'); ac.className = 'lm-acc';
      ac.style.width = ac.style.height = r * 2 + 'px';
      ac.style.left = px + 'px'; ac.style.top = py + 'px';
      frag.appendChild(ac);
    }
    // 路线绘制（折线段；跨屏用两倍长度近似 + rotate，长直线段足够直）
    if (route && route.length) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'lm-route');
      for (const seg of route) {
        if (!seg.length) continue;
        const d = seg.map((p, i) =>
          (i === 0 ? 'M' : 'L') + (lng2x(p[0], z) * 256 + ox).toFixed(1) + ' ' + (lat2y(p[1], z) * 256 + oy).toFixed(1)
        ).join(' ');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', routeColor);
        path.setAttribute('stroke-width', '5');
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
        const halo = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        halo.setAttribute('d', d);
        halo.setAttribute('fill', 'none');
        halo.setAttribute('stroke', '#fff');
        halo.setAttribute('stroke-width', '8');
        halo.setAttribute('stroke-linecap', 'round');
        halo.setAttribute('stroke-linejoin', 'round');
        halo.setAttribute('opacity', '0.85');
        svg.appendChild(halo); svg.appendChild(path);
      }
      frag.appendChild(svg);
    }
    // 主标记（红水滴）
    const pin = document.createElement('div'); pin.className = 'lm-pin';
    pin.innerHTML = '<svg width="36" height="48" viewBox="0 0 36 48"><path d="M18 2C9.2 2 2 9.2 2 18c0 11 16 28 16 28s16-17 16-28c0-8.8-7.2-16-16-16z" fill="#ff4d4f" stroke="#fff" stroke-width="2"/><circle cx="18" cy="18" r="5.5" fill="#fff"/></svg>';
    pin.style.left = px + 'px'; pin.style.top = py + 'px';
    frag.appendChild(pin);
    // 附加标记（蓝水滴 + 标签）
    for (const m of extra) {
      const ex = lng2x(m.g[0], z) * 256 + ox, ey = lat2y(m.g[1], z) * 256 + oy;
      const mp = document.createElement('div'); mp.className = 'lm-pin lm-pin-blue';
      mp.innerHTML = '<svg width="30" height="40" viewBox="0 0 36 48"><path d="M18 2C9.2 2 2 9.2 2 18c0 11 16 28 16 28s16-17 16-28c0-8.8-7.2-16-16-16z" fill="#3fa7ff" stroke="#fff" stroke-width="2"/><circle cx="18" cy="18" r="5.5" fill="#fff"/></svg>';
      mp.style.left = ex + 'px'; mp.style.top = ey + 'px';
      frag.appendChild(mp);
      if (m.label) {
        const lb = document.createElement('div'); lb.className = 'lm-mlabel';
        lb.textContent = m.label;
        lb.style.left = ex + 'px'; lb.style.top = (ey + 2) + 'px';
        frag.appendChild(lb);
      }
    }
    // 测距层
    if (measure.on && measure.pts.length) {
      let prev = null, total = 0;
      for (const p of measure.pts) {
        const ppx = lng2x(p[0], z) * 256 + ox, ppy = lat2y(p[1], z) * 256 + oy;
        const dot = document.createElement('div'); dot.className = 'lm-mpt';
        dot.style.left = ppx + 'px'; dot.style.top = ppy + 'px';
        frag.appendChild(dot);
        if (prev) {
          const dx = ppx - prev[0], dy = ppy - prev[1];
          const ln = document.createElement('div'); ln.className = 'lm-mline';
          ln.style.left = prev[0] + 'px'; ln.style.top = prev[1] + 'px';
          ln.style.width = Math.hypot(dx, dy) + 'px';
          ln.style.transform = 'rotate(' + Math.atan2(dy, dx) + 'rad)';
          frag.appendChild(ln);
          const seg = haver(prev[2], prev[3], p[1], p[0]); total += seg;
          const mid = document.createElement('div'); mid.className = 'lm-mdist';
          mid.textContent = fmtDist(seg);
          mid.style.left = (prev[0] + dx / 2) + 'px'; mid.style.top = (prev[1] + dy / 2) + 'px';
          frag.appendChild(mid);
        }
        prev = [ppx, ppy, p[0], p[1]];
      }
      if (measure.pts.length > 1) {
        const tot = document.createElement('div'); tot.className = 'lm-mdist lm-mdist-total';
        tot.textContent = 'Σ ' + fmtDist(total);
        tot.style.left = prev[0] + 'px'; tot.style.top = (prev[1] + 14) + 'px';
        frag.appendChild(tot);
      }
    }
    vt.appendChild(frag);
    emitChange();
  }

  function fmtDist(d) { return d < 1000 ? Math.round(d) + 'm' : (d / 1000).toFixed(2) + 'km'; }

  // 手势
  function W0() { return vt ? vt.clientWidth : 0; }
  function H0() { return vt ? vt.clientHeight : 0; }
  function screenToG(px, py) {
    const z = st.z, cx = lng2x(st.gLng, z), cy = lat2y(st.gLat, z);
    return [x2lng(cx + (px - W0() / 2) / 256, z), y2lat(cy - (py - H0() / 2) / 256, z)]; // [lng,lat] GCJ
  }

  let drag = null, pinch = null, lastTap = 0, lastTapXY = [0, 0];
  function onPointerDown(e) {
    if (measure.on) return;
    container.setPointerCapture?.(e.pointerId);
    container.__pts = container.__pts || new Map();
    const pts = container.__pts;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1) {
      drag = { x: e.clientX, y: e.clientY };
    } else if (pts.size === 2) {
      drag = null;
      const a = [...pts.values()];
      const r = container.getBoundingClientRect();
      pinch = {
        d0: Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) || 1,
        z0: st.z,
        g0: screenToG((a[0].x + a[1].x) / 2 - r.left, (a[0].y + a[1].y) / 2 - r.top),
      };
    }
  }
  function onPointerMove(e) {
    const pts = container?.__pts;
    if (!pts) return;
    if (pts.has(e.pointerId)) pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pts.size === 2) {
      const a = [...pts.values()];
      const r = container.getBoundingClientRect();
      const d = Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) || 1;
      const nz = Math.min(18, Math.max(3, Math.round(pinch.z0 + Math.log2(d / pinch.d0))));
      const mx = (a[0].x + a[1].x) / 2 - r.left, my = (a[0].y + a[1].y) / 2 - r.top;
      if (nz !== st.z) {
        st.z = nz;
        const cx = lng2x(pinch.g0[0], st.z), cy = lat2y(pinch.g0[1], st.z);
        st.gLng = x2lng(cx - (mx - W0() / 2) / 256, st.z);
        st.gLat = y2lat(cy + (my - H0() / 2) / 256, st.z);
      }
      schedule();
      return;
    }
    if (!drag || pts.size !== 1) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    drag.x = e.clientX; drag.y = e.clientY;
    const z = st.z;
    const [ngLng, ngLat] = panBy(st.gLng, st.gLat, dx, dy, z);
    st.gLng = ngLng; st.gLat = ngLat;
    schedule();
  }
  function onPointerUp(e) {
    const pts = container?.__pts;
    if (pts) pts.delete(e.pointerId);
    if (pts && pts.size < 2) pinch = null;
    if (!pts || pts.size === 0) drag = null;
    // 触屏 tap 检测（测距加点 / 双击放大）
    if (e.pointerType !== 'mouse') {
      const now = Date.now();
      const r = container.getBoundingClientRect();
      const sx = e.clientX - r.left, sy = e.clientY - r.top;
      if (measure.on) { measure.pts.push(screenToG(sx, sy)); schedule(); return; }
      if (now - lastTap < 300 && Math.hypot(e.clientX - lastTapXY[0], e.clientY - lastTapXY[1]) < 30) {
        zoomAt(sx, sy, 1); lastTap = 0;
      } else { lastTap = now; lastTapXY = [e.clientX, e.clientY]; }
    }
  }
  function onClick(e) {
    // 鼠标 click：测距加点
    if (!measure.on || !container) return;
    const r = container.getBoundingClientRect();
    measure.pts.push(screenToG(e.clientX - r.left, e.clientY - r.top));
    schedule();
  }
  function onDblClick(e) {
    e.preventDefault();
    const r = container.getBoundingClientRect();
    zoomAt(e.clientX - r.left, e.clientY - r.top, 1);
  }
  function onWheel(e) {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const r = container.getBoundingClientRect();
    zoomAt(e.clientX - r.left, e.clientY - r.top, e.deltaY < 0 ? 1 : -1);
  }
  function zoomAt(sx, sy, dz) {
    const nz = Math.min(18, Math.max(3, st.z + dz));
    if (nz === st.z) return;
    const g = screenToG(sx, sy);
    st.z = nz;
    const cx = lng2x(g[0], nz), cy = lat2y(g[1], nz);
    st.gLng = x2lng(cx - (sx - W0() / 2) / 256, nz);
    st.gLat = y2lat(cy + (sy - H0() / 2) / 256, nz);
    schedule();
  }

  let resizeObs = null;
  function attach(el) {
    container = el;
    el.classList.add('lm-engine-root');
    el.style.touchAction = 'none';
    vt = document.createElement('div');
    vt.className = 'lm-vt';
    el.innerHTML = '';
    el.appendChild(vt);
    el.addEventListener('pointerdown', onPointerDown);
    el.addEventListener('pointermove', onPointerMove);
    el.addEventListener('pointerup', onPointerUp);
    el.addEventListener('pointercancel', onPointerUp);
    el.addEventListener('click', onClick);
    el.addEventListener('dblclick', onDblClick);
    el.addEventListener('wheel', onWheel, { passive: false });
    resizeObs = new ResizeObserver(() => schedule());
    resizeObs.observe(el);
    schedule();
  }
  function detach() {
    if (!container) return;
    container.removeEventListener('pointerdown', onPointerDown);
    container.removeEventListener('pointermove', onPointerMove);
    container.removeEventListener('pointerup', onPointerUp);
    container.removeEventListener('pointercancel', onPointerUp);
    container.removeEventListener('click', onClick);
    container.removeEventListener('dblclick', onDblClick);
    container.removeEventListener('wheel', onWheel);
    resizeObs?.disconnect(); resizeObs = null;
    container.__pts?.clear(); container.__pts = null;
    container.innerHTML = '';
    container = null; vt = null;
  }

  return {
    attach, detach, schedule,
    setLayer(l) { st.layer = l; for (const f of listeners.layer) f(l); schedule(); },
    get layer() { return st.layer; },
    setHome(lngWgs, latWgs, acc) {
      marker.lngWgs = lngWgs; marker.latWgs = latWgs;
      if (Number.isFinite(acc)) marker.acc = acc;
      homeG = w2g(lngWgs, latWgs);
      schedule();
    },
    home() { st.gLng = homeG[0]; st.gLat = homeG[1]; st.z = Math.max(st.z, 16); schedule(); },
    setCenter(lngWgs, latWgs, z) {
      const g = w2g(lngWgs, latWgs);
      st.gLng = g[0]; st.gLat = g[1];
      if (Number.isFinite(z)) st.z = z;
      schedule();
    },
    getCenter() { const w = g2w(st.gLng, st.gLat); return { lngWgs: w[0], latWgs: w[1], z: st.z }; },
    setMeasure(on) { measure.on = !!on; if (!on) measure.pts = []; schedule(); },
    get measureOn() { return measure.on; },
    get measureCount() { return measure.pts.length; },
    on(ev, fn) { (listeners[ev] || (listeners[ev] = [])).push(fn); },
    off(ev, fn) { const l = listeners[ev]; if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } },
  };
}
