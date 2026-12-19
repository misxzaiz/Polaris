/**
 * locate-map 插件 v3 单元测试（纯逻辑 + mock fetch/kv，不发真实网络请求）：
 * - 工具注册：locate_map / locate_route / locate_place / locate_weather 四工具齐全；
 * - locate_map：coord=wgs 默认、coord=gcj 不纠偏、place 搜索定标、markers 附加标记、
 *   自动反查地址（mock regeo）、非法坐标拒绝；
 * - locate_route：地名解析（mock geocode）→ 路线卡（polyline/起终点/distance），
 *   公交模式缺 city 拒绝、驾车正常；
 * - locate_place：周边搜索模式（WGS 入参纠偏后请求）、无结果处理；
 * - locate_weather：城市名→adcode（mock geo）→ 天气文本、adcode 直查；
 * - kv 依赖：未配置 key 时工具明确报错。
 *
 * 纪律：测试先于实现——本文件在 v3 功能（locate_route/locate_place/locate_weather/
 * coord 参数）尚不存在时必须失败（guard:regression 旧代码应 N 败）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServerPart, wgs2gcj } from '../plugins/locate-map/server.mjs';

// ── mock 基建 ─────────────────────────────────────────────────────

function makeKv(store = new Map()) {
  return {
    get: (ns, id) => store.get(`${ns}.${id}`) ?? null,
    set: (ns, id, v) => { store.set(`${ns}.${id}`, v); },
    delete: (ns, id) => { store.delete(`${ns}.${id}`); },
  };
}

function makeRegistry() {
  const tools = [];
  return { tools, registerTool(t) { tools.push(t); } };
}

// mock 高德 API：按 path+关键词返回固定数据
function mockAmap(handlers) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    for (const [pattern, responder] of handlers) {
      if (u.includes(pattern)) {
        const body = typeof responder === 'function' ? responder(u) : responder;
        return {
          ok: true, status: 200,
          json: async () => body,
          arrayBuffer: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer,
          headers: new Map([['content-type', 'image/png']]),
        };
      }
    }
    throw new Error('mock 未覆盖的请求: ' + u);
  };
  return () => { globalThis.fetch = orig; };
}

const AMAP_KEY = 'a'.repeat(32);

function makePart(store = new Map()) {
  store.set('locate-map.amap-web-key', AMAP_KEY);
  const registry = makeRegistry();
  const kv = makeKv(store);
  const part = createServerPart({
    registry,
    getSession: (req) => (req?.headers?.auth ? { user: 'u' } : null),
  });
  // 重新绑定 kv：createServerPart 里 registry.getService 取 kv 服务
  registry.getService = () => kv;
  return { registry, kv, part };
}

// ── 工具注册 ─────────────────────────────────────────────────────

test('注册四工具：locate_map / locate_route / locate_place / locate_weather', () => {
  const { registry } = makePart();
  for (const name of ['locate_map', 'locate_route', 'locate_place', 'locate_weather']) {
    const t = registry.tools.find((x) => x.name === name);
    assert.ok(t, `缺 ${name} 工具`);
    assert.equal(t.descriptor.type, 'function');
    assert.equal(t.descriptor.function.name, name);
    assert.ok(t.descriptor.function.description);
    assert.equal(t.noApproval, true, `${name} 只读，免审批`);
    assert.equal(typeof t.invoke, 'function');
  }
});

// ── locate_map：coord 双体系 ──────────────────────────────────────

test('locate_map: coord 默认 wgs（artifact.data.coord=wgs），自动反查地址', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_map');
  const events = [];
  const host = { emit: (_run, type, payload) => events.push({ type, payload }) };
  const restore = mockAmap([
    ['/v3/geocode/regeo', { status: '1', regeocode: { formatted_address: '广东省深圳市南山区某路1号', addressComponent: {} } }],
  ]);
  try {
    const r = await tool.invoke({
      args: { lat: 22.57167, lng: 113.878515, acc: 30 },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' }, host,
    });
    assert.equal(r.ok, true);
    assert.equal(events.length, 1);
    const data = events[0].payload.data;
    assert.equal(data.coord, 'wgs', '默认 wgs');
    assert.equal(data.address, '广东省深圳市南山区某路1号', '自动反查地址进 data');
    assert.match(r.stdout, /某路1号/, 'stdout 附带详细地址');
  } finally { restore(); }
});

test('locate_map: coord=gcj 时 data.coord=gcj（卡片侧将 g2w 逆变换，不再二次纠偏）', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_map');
  const events = [];
  const host = { emit: (_run, type, payload) => events.push({ type, payload }) };
  const restore = mockAmap([
    ['/v3/geocode/regeo', { status: '1', regeocode: { formatted_address: 'X', addressComponent: {} } }],
  ]);
  try {
    const r = await tool.invoke({
      args: { lat: 22.533074, lng: 114.055674, coord: 'gcj', label: '平安金融中心' },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' }, host,
    });
    assert.equal(r.ok, true);
    assert.equal(events[0].payload.data.coord, 'gcj');
  } finally { restore(); }
});

test('locate_map: place 搜索模式（POI 命中即定标，source=poi）', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_map');
  const events = [];
  const host = { emit: (_run, type, payload) => events.push({ type, payload }) };
  const restore = mockAmap([
    ['/v3/place/text', { status: '1', pois: [{ name: '平安金融中心', location: '114.055674,22.533074', address: '益田路5033号' }] }],
    ['/v3/geocode/regeo', { status: '1', regeocode: { formatted_address: '福田区益田路', addressComponent: {} } }],
  ]);
  try {
    const r = await tool.invoke({
      args: { place: '平安金融中心', city: '深圳' },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' }, host,
    });
    assert.equal(r.ok, true);
    const data = events[0].payload.data;
    assert.equal(data.coord, 'gcj', 'POI 结果是 GCJ02，不纠偏');
    assert.equal(data.placeName, '平安金融中心');
  } finally { restore(); }
});

test('locate_map: markers 附加标记透传（含 coord 区分）', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_map');
  const events = [];
  const host = { emit: (_run, type, payload) => events.push({ type, payload }) };
  const restore = mockAmap([
    ['/v3/geocode/regeo', { status: '1', regeocode: { formatted_address: 'A', addressComponent: {} } }],
  ]);
  try {
    const r = await tool.invoke({
      args: {
        lat: 22.5, lng: 113.9,
        markers: [
          { lat: 22.53, lng: 114.05, label: '平安', coord: 'gcj' },
          { lat: 22.6, lng: 114.0 },
        ],
      },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' }, host,
    });
    assert.equal(r.ok, true);
    const data = events[0].payload.data;
    assert.equal(data.markers.length, 2);
    assert.equal(data.markers[0].coord, 'gcj');
    assert.equal(data.markers[1].coord, 'wgs');
  } finally { restore(); }
});

test('locate_map: 非法坐标 → ok:false', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_map');
  const r = await tool.invoke({
    args: { lat: 999, lng: 999 },
    run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' },
    host: { emit: () => {} },
  });
  assert.equal(r.ok, false);
  assert.match(r.stderr, /坐标非法/);
});

test('locate_map: 未配置 key → place 模式明确报错；坐标模式仍发纯坐标卡', async () => {
  const registry = makeRegistry();
  const store = new Map(); // 无 key
  registry.getService = () => makeKv(store);
  createServerPart({ registry, getSession: () => null });
  const tool = registry.tools.find((x) => x.name === 'locate_map');
  const events = [];
  const host = { emit: (_r, t, p) => events.push({ t, p }) };
  const r1 = await tool.invoke({ args: { place: '平安金融中心' }, run: { sessionId: 's', assistantId: 'm' }, call: { id: 'c' }, host });
  assert.equal(r1.ok, false);
  assert.match(r1.stderr, /未配置高德 key/);
  const r2 = await tool.invoke({ args: { lat: 22.5, lng: 113.9 }, run: { sessionId: 's', assistantId: 'm' }, call: { id: 'c' }, host });
  assert.equal(r2.ok, true, '坐标模式无 key 也发纯坐标卡');
  assert.equal(events[0].p.data.hasKey, false);
});

// ── locate_route ──────────────────────────────────────────────────

test('locate_route: 地名起终点 → 路线卡（polyline + 起终点 + distance/duration）', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_route');
  const events = [];
  const host = { emit: (_run, type, payload) => events.push({ type, payload }) };
  const restore = mockAmap([
    ['/v3/place/text', { status: '1', pois: [{ name: '自由北小区', location: '113.883411,22.568631', address: '' }] }],
    ['/v3/direction/driving', {
      status: '1',
      route: { paths: [{ distance: 22000, duration: 2400, steps: [{ polyline: '113.883,22.568;113.9,22.56;114.055,22.533' }] }] },
    }],
  ]);
  try {
    const r = await tool.invoke({
      args: { from: '自由北小区', to: '平安金融中心', mode: 'driving' },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' }, host,
    });
    assert.equal(r.ok, true);
    const ev = events[0].payload;
    assert.equal(ev.rendererType, 'locate-map');
    const d = ev.data;
    assert.equal(d.type, 'route');
    assert.equal(d.mode, 'driving');
    assert.equal(d.distance, 22000);
    assert.equal(d.duration, 2400);
    assert.ok(d.polyline.includes('113.883'), '折线数据透传');
    assert.equal(d.from.name, '自由北小区');
    assert.ok(d.to.lng > 0 && d.to.lat > 0);
    assert.match(r.stdout, /22\.0km/);
    assert.match(r.stdout, /40分钟/);
  } finally { restore(); }
});

test('locate_route: 坐标入参（wgs 纠偏后请求）+ transit 模式', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_route');
  const events = [];
  const host = { emit: (_run, type, payload) => events.push({ type, payload }) };
  let seenUrl = '';
  const restore = mockAmap([
    ['/v3/direction/transit', (u) => {
      seenUrl = u;
      return {
        status: '1',
        route: {
          transits: [{
            distance: 24000, duration: 4200,
            segments: [
              { walking: { distance: 300, polyline: '113.883,22.568;113.884,22.569' } },
              { bus: { buslines: [{ name: '地铁1号线', polyline: '113.884,22.569;114.05,22.53' }] } },
            ],
          }],
        },
      };
    }],
  ]);
  try {
    const r = await tool.invoke({
      args: { from: '22.57167,113.878515', to: '22.533074,114.055674', mode: 'transit', city: '深圳' },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' }, host,
    });
    assert.equal(r.ok, true);
    const d = events[0].payload.data;
    assert.equal(d.mode, 'transit');
    // WGS 入参应被纠偏：请求 origin ≠ 原始 113.878515
    assert.ok(seenUrl.includes('origin=113.883'), 'origin 已纠偏为 GCJ02: ' + seenUrl.slice(-120));
    assert.match(d.summary, /地铁1号线/, '公交概要含线路名');
  } finally { restore(); }
});

test('locate_route: transit 缺 city → 明确报错', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_route');
  const restore = mockAmap([
    ['/v3/place/text', { status: '1', pois: [{ name: 'A', location: '113.88,22.56', address: '' }] }],
  ]);
  try {
    const r = await tool.invoke({
      args: { from: 'A地', to: 'B地', mode: 'transit' },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' },
      host: { emit: () => {} },
    });
    assert.equal(r.ok, false);
    assert.match(r.stderr, /city/);
  } finally { restore(); }
});

test('locate_route: 搜不到起点 → 明确报错', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_route');
  const restore = mockAmap([
    ['/v3/place/text', { status: '1', pois: [] }],
    ['/v3/geocode/geo', { status: '1', geocodes: [] }],
  ]);
  try {
    const r = await tool.invoke({
      args: { from: '不存在的地方xyz', to: '平安金融中心' },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' },
      host: { emit: () => {} },
    });
    assert.equal(r.ok, false);
    assert.match(r.stderr, /找不到起点/);
  } finally { restore(); }
});

// ── locate_place ──────────────────────────────────────────────────

test('locate_place: 周边模式（WGS 纠偏请求 + 距离排序 + 多标记卡）', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_place');
  const events = [];
  const host = { emit: (_run, type, payload) => events.push({ type, payload }) };
  let seenUrl = '';
  const restore = mockAmap([
    ['/v3/place/around', (u) => { seenUrl = u; return { status: '1', pois: [
      { name: '瑞幸咖啡', address: 'X路1号', location: '113.884,22.57', distance: '150' },
      { name: '星巴克', address: 'Y路2号', location: '113.886,22.572', distance: '420' },
    ] }; }],
  ]);
  try {
    const r = await tool.invoke({
      args: { keywords: '咖啡', lat: 22.57167, lng: 113.878515, radius: 1000 },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' }, host,
    });
    assert.equal(r.ok, true);
    assert.ok(seenUrl.includes('location=113.883'), '周边中心已纠偏: ' + seenUrl.slice(-100));
    const d = events[0].payload.data;
    assert.equal(d.markers.length, 2, 'POI 全部进 markers');
    assert.equal(d.poiList.length, 2);
    assert.equal(d.poiList[0].name, '瑞幸咖啡');
    assert.match(r.stdout, /瑞幸咖啡/);
    assert.match(r.stdout, /150m/);
  } finally { restore(); }
});

test('locate_place: 无结果 → ok:true + 空结果提示', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_place');
  const restore = mockAmap([
    ['/v3/place/text', { status: '1', pois: [] }],
  ]);
  try {
    const r = await tool.invoke({
      args: { keywords: '不存在的店' },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' },
      host: { emit: () => {} },
    });
    assert.equal(r.ok, true);
    assert.match(r.stdout, /没有结果/);
  } finally { restore(); }
});

// ── locate_weather ────────────────────────────────────────────────

test('locate_weather: 城市名 → adcode → 预报文本', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_weather');
  const restore = mockAmap([
    ['/v3/geocode/geo', { status: '1', geocodes: [{ adcode: '440306' }] }],
    ['/v3/weather/weatherInfo', { status: '1', forecasts: [{ city: '宝安区', casts: [
      { date: '2026-12-10', week: '4', dayweather: '阴', nightweather: '暴雨', daytemp: '18', nighttemp: '14', daywind: '北', daypower: '1-3' },
      { date: '2026-12-11', week: '5', dayweather: '多云', nightweather: '多云', daytemp: '19', nighttemp: '15', daywind: '北', daypower: '1-3' },
    ] }] }],
  ]);
  try {
    const r = await tool.invoke({
      args: { city: '深圳宝安' },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' },
      host: { emit: () => {} },
    });
    assert.equal(r.ok, true);
    assert.match(r.stdout, /宝安区天气预报/);
    assert.match(r.stdout, /2026-12-10 周四：阴转暴雨，14~18℃/);
    assert.match(r.stdout, /2026-12-11 周五：多云，15~19℃/);
  } finally { restore(); }
});

test('locate_weather: adcode 直查（跳过 geocode）', async () => {
  const { registry } = makePart();
  const tool = registry.tools.find((x) => x.name === 'locate_weather');
  const restore = mockAmap([
    ['/v3/weather/weatherInfo', { status: '1', forecasts: [{ city: '宝安区', casts: [
      { date: '2026-12-10', week: '4', dayweather: '阴', nightweather: '阴', daytemp: '18', nighttemp: '14', daywind: '', daypower: '' },
    ] }] }],
  ]);
  try {
    const r = await tool.invoke({
      args: { city: '440306', ext: 'all' },
      run: { sessionId: 's1', assistantId: 'm1' }, call: { id: 'c1' },
      host: { emit: () => {} },
    });
    assert.equal(r.ok, true);
    assert.match(r.stdout, /2026-12-10/);
  } finally { restore(); }
});

// ── wgs2gcj 数值回归（防止有人改坏纠偏算法） ─────────────────────

test('wgs2gcj: 深圳参考点数值回归（±1e-6）', () => {
  const [glng, glat] = wgs2gcj(113.878515, 22.57167);
  assert.ok(Math.abs(glng - 113.883411) < 1e-6, 'lng=' + glng);
  assert.ok(Math.abs(glat - 22.568631) < 1e-6, 'lat=' + glat);
});

test('wgs2gcj: 境外坐标原样返回', () => {
  assert.deepEqual(wgs2gcj(-74.006, 40.7128), [-74.006, 40.7128]);
});

// ── HTTP 端点回归（route/weather 曾只写在注释、未注册 → 前端 not found） ──

function httpCall(part, { url, method = 'GET', auth = true }) {
  const req = { url, method, headers: auth ? { auth: '1' } : {} };
  let status = 0; let body = '';
  const res = {
    writeHead: (code, headers) => { status = code; void headers; },
    end: (data) => { body = typeof data === 'string' ? data : JSON.stringify(data); },
  };
  return part(req, res, () => { status = 404; body = '{"error":"not found"}'; }).then(() => {
    let json = null;
    try { json = JSON.parse(body); } catch { /* 非 JSON */ }
    return { status, json, body };
  });
}

test('HTTP /api/locate/route: 驾车返回路线数据（防 not found 回归）', async () => {
  const { part } = makePart();
  const restore = mockAmap([
    ['/v3/geocode/geo', { status: '1', geocodes: [{ adcode: '440300', location: '114.05,22.53' }] }],
    ['/v3/direction/driving', { status: '1', route: { paths: [{ distance: 22000, duration: 2400, steps: [{ polyline: '113.883,22.568;113.9,22.56;114.055,22.533' }] }] } }],
  ]);
  try {
    const r = await httpCall(part, { url: '/api/locate/route?from=南山&to=平安金融中心&mode=driving' });
    assert.equal(r.status, 200, 'route 端点必须注册，不能 404 not found；body=' + r.body);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.data.distance, 22000);
    assert.match(r.json.data.polyline, /113.883/);
  } finally { restore(); }
});

test('HTTP /api/locate/route: 未配置 key → 明确报错（不是 not found）', async () => {
  // 构造无 key 的 part：不预写 amap-web-key
  const store = new Map();
  const kv = { get:(n,i)=>store.get(`${n}.${i}`)??null, set:(n,i,v)=>{store.set(`${n}.${i}`,v);}, delete:(n,i)=>{store.delete(`${n}.${i}`);} };
  const registry = { tools: [], getService:()=>kv, registerTool(t){registry.tools.push(t);} };
  const part = createServerPart({ registry, getSession:(req)=>(req?.headers?.auth?{user:'u'}:null) });
  const r = await httpCall(part, { url: '/api/locate/route?from=a&to=b' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /未配置高德 key/);
});

test('HTTP /api/locate/weather: 城市名 → adcode → 预报 casts（防 not found 回归）', async () => {
  const { part } = makePart();
  const restore = mockAmap([
    ['/v3/geocode/geo', { status: '1', geocodes: [{ adcode: '440306' }] }],
    ['/v3/weather/weatherInfo', { status: '1', forecasts: [{ city: '宝安区', casts: [
      { date: '2026-12-10', week: '4', dayweather: '阴', nightweather: '暴雨', daytemp: '18', nighttemp: '14', daywind: '北', daypower: '1-3' },
      { date: '2026-12-11', week: '5', dayweather: '多云', nightweather: '多云', daytemp: '19', nighttemp: '15', daywind: '北', daypower: '1-3' },
    ] }] }],
  ]);
  try {
    const r = await httpCall(part, { url: '/api/locate/weather?city=宝安&ext=all' });
    assert.equal(r.status, 200, 'weather 端点必须注册，不能 404 not found；body=' + r.body);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.casts.length, 2);
    assert.equal(r.json.casts[0].date, '2026-12-10');
    assert.equal(r.json.casts[1].dayweather, '多云');
  } finally { restore(); }
});

test('HTTP /api/locate/weather: 未配置 key → 明确报错（不是 not found）', async () => {
  // 构造无 key 的 part：不预写 amap-web-key
  const store = new Map();
  const kv = { get:(n,i)=>store.get(`${n}.${i}`)??null, set:(n,i,v)=>{store.set(`${n}.${i}`,v);}, delete:(n,i)=>{store.delete(`${n}.${i}`);} };
  const registry = { tools: [], getService:()=>kv, registerTool(t){registry.tools.push(t);} };
  const part = createServerPart({ registry, getSession:(req)=>(req?.headers?.auth?{user:'u'}:null) });
  const r = await httpCall(part, { url: '/api/locate/weather?city=深圳' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /未配置高德 key/);
});
