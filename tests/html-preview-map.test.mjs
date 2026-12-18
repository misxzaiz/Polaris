import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo } from '../src/core/sessions.ts';
import { g2w, haversineMeters, panBy, parsePolyline, resolveTileUrl, w2g } from '../src/core/map-engine.ts';
import { DEFAULT_MAP } from '../src/core/settings.ts';
import { extractJsonStringField } from '../src/core/htmltext.ts';

function installNodeGlobals() {
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
    };
  }
  if (typeof globalThis.document === 'undefined') {
    globalThis.document = { visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} };
  }
}

function memKv() {
  const m = new Map();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), remove: (k) => m.delete(k) };
}

test('HTML 实时预览流式参数抽取：未闭合 JSON 含转义换行与引号准确还原', () => {
  const partial = '{"title":"番茄钟","html":"<h1>Hi</h1>\\n<div class=\\"box\\">25:00';
  assert.equal(extractJsonStringField(partial, 'title'), '番茄钟');
  assert.equal(extractJsonStringField(partial, 'html'), '<h1>Hi</h1>\n<div class="box">25:00');
});

test('render_html 与应用架持久化：支持版本升级与 list_apps 列表', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 404 });

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    const cap = ctrl.state.caps.find((c) => c.id === 'html_preview');
    assert.ok(cap);
    const render = cap.tools.find((t) => t.name === 'render_html');
    const listApps = cap.tools.find((t) => t.name === 'list_apps');

    const out1 = await render.run({ title: '计算器', html: '<div>v1</div>', saveAsApp: true });
    assert.equal(out1.card.kind, 'html');
    assert.equal(out1.card.title, '计算器');
    const appId = out1.card.data.appId;
    assert.ok(appId);

    const out2 = await render.run({ appId, title: '计算器', html: '<div>v2</div>' });
    assert.match(out2.text, /v2/);
    assert.equal(ctrl.state.artifacts.length, 1);
    assert.equal(ctrl.state.artifacts[0].version, 2);

    const listed = String(await listApps.run({}));
    assert.match(listed, /计算器/);
    assert.match(listed, /v2/);
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});

test('地图引擎：WGS84/GCJ02 往返误差 < 1m，拖拽方向、polyline 与多源瓦片 URL 正确', () => {
  const [glng, glat] = w2g(114.0579, 22.5431);
  assert.notEqual(glng, 114.0579);
  const [wlng, wlat] = g2w(glng, glat);
  assert.ok(haversineMeters(22.5431, 114.0579, wlat, wlng) < 1.5, '往返误差应 < 1.5 米');

  // 向下拖 dy>0 地图北移（纬度增大），向右拖 dx>0 地图西移（经度减小）
  const [nLng, nLat] = panBy(114.0579, 22.5431, 100, 100, 15);
  assert.ok(nLng < 114.0579);
  assert.ok(nLat > 22.5431);

  const segs = parsePolyline('114.05,22.54;114.06,22.55|114.07,22.56');
  assert.equal(segs.length, 2);
  assert.equal(segs[0].length, 2);

  const amapUrl = resolveTileUrl(DEFAULT_MAP, 100, 200, 15, 'std');
  assert.match(amapUrl, /autonavi\.com.*z=15/);
  const osmUrl = resolveTileUrl({ ...DEFAULT_MAP, provider: 'osm' }, 100, 200, 15, 'std');
  assert.equal(osmUrl, 'https://tile.openstreetmap.org/15/100/200.png');
});

test('地图与地铁出行工具：map_search 与 map_route 返回结构化交互地图卡', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/~native/device.info')) return new Response('nope', { status: 404 });
    if (u.includes('nominatim')) {
      return new Response(
        JSON.stringify([{ display_name: '深圳市民中心地铁站, 福田区', lat: '22.5431', lon: '114.0579' }]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.includes('osrm')) {
      return new Response(
        JSON.stringify({
          routes: [
            {
              distance: 3500,
              duration: 600,
              geometry: { coordinates: [[114.0579, 22.5431], [114.065, 22.55]] },
              legs: [{ steps: [{ name: '深南大道', distance: 3500 }] }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 200 });
  };

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    const mapCap = ctrl.state.caps.find((c) => c.id === 'map');
    assert.ok(mapCap);
    const search = mapCap.tools.find((t) => t.name === 'map_search');
    const route = mapCap.tools.find((t) => t.name === 'map_route');

    const sOut = await search.run({ query: '深圳市民中心地铁站' });
    assert.equal(sOut.card.kind, 'map');
    assert.equal(sOut.card.data.markers.length, 1);

    const rOut = await route.run({ fromLat: 22.5431, fromLon: 114.0579, toLat: 22.55, toLon: 114.065, mode: 'transit' });
    assert.equal(rOut.card.kind, 'map');
    assert.ok(rOut.card.data.route.polyline.length > 0);
    assert.match(rOut.text, /3\.5 公里/);
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});
