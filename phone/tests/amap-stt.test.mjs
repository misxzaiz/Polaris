import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings } from '../src/core/settings.ts';
import {
  describeAmapError,
  searchPlaces,
  regeoLocation,
  queryWeather,
  testAmapKey,
  buildExtendedCapabilities,
} from '../src/core/self-ops.ts';
import { buildSystemPrompt } from '../src/core/prompt.ts';
import { pluginToCapability } from '../src/core/plugins.ts';
import { buildMultipartAudioBody, base64ToBytes, transcribeAudio } from '../src/core/stt.ts';
import { attachInlineCursor, renderMarkdown } from '../src/core/markdown.ts';

function makeHost(settingsOverride, relay) {
  const settings = normalizeSettings(settingsOverride);
  return {
    bridge: { relay },
    getSettings: () => settings,
    updateSettings: () => {},
    listSnapshots: () => [],
    rollbackSnapshot: () => ({ ok: false }),
    getMemory: () => [],
    saveMemory: () => {},
    installPlugin: () => ({ ok: true }),
    uninstallPlugin: () => {},
    listPlugins: () => [],
    savePluginAssets: async () => {},
    saveArtifact: async () => ({ id: 'a1', title: 't', html: '', createdAt: 0, updatedAt: 0, version: 1 }),
    listArtifacts: async () => [],
    openPanelHub: () => {},
    manageSession: async () => 'ok',
    drawImage: async () => [],
    listGallery: async () => [],
    updateGalleryConfig: () => {},
    deleteGalleryItem: async () => {},
  };
}

test('高德搜索：保留电话/评分/人均/商圈全量字段；高德报错直出不跌落 OSM', async () => {
  const calls = [];
  const host = makeHost(
    { map: { provider: 'amap', amapWebKey: 'test-amap-key-32', transitCity: '深圳' } },
    async (req) => {
      calls.push(req.url);
      if (req.url.includes('/v3/place/text') && req.url.includes(encodeURIComponent('海底捞'))) {
        return new Response(
          JSON.stringify({
            status: '1',
            pois: [
              {
                id: 'B001',
                name: '海底捞火锅(海岸城店)',
                type: '餐饮服务;中餐厅;火锅店',
                address: '文心五路33号海岸城广场',
                location: '113.937000,22.517000',
                tel: '0755-88886666',
                pname: '广东省',
                cityname: '深圳市',
                adname: '南山区',
                business_area: '后海',
                biz_ext: { rating: '4.9', cost: '135' },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (req.url.includes('/v3/place/text') && req.url.includes(encodeURIComponent('错误测试'))) {
        return new Response(JSON.stringify({ status: '0', info: 'USERKEY_PLAT_NOMATCH', infocode: '10009' }), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    },
  );

  const items = await searchPlaces(host, '海底捞');
  assert.equal(items.length, 1);
  assert.equal(items[0].tel, '0755-88886666');
  assert.equal(items[0].rating, '4.9');
  assert.equal(items[0].cost, '135');
  assert.equal(items[0].businessArea, '后海');
  assert.equal(items[0].gcj, true);

  // 高德 Key 错类型：直接抛出可读中文提示，绝不静默请求 nominatim
  await assert.rejects(() => searchPlaces(host, '错误测试'), /Web 服务/);
  assert.ok(calls.every((u) => !u.includes('nominatim.openstreetmap.org')));
});

test('高德搜索二阶回退：POI 为空时自动回退 /v3/geocode/geo', async () => {
  const host = makeHost(
    { map: { provider: 'amap', amapWebKey: 'test-amap-key-32' } },
    async (req) => {
      if (req.url.includes('/v3/place/text')) {
        return new Response(JSON.stringify({ status: '1', pois: [] }), { status: 200 });
      }
      if (req.url.includes('/v3/geocode/geo')) {
        return new Response(
          JSON.stringify({
            status: '1',
            geocodes: [{ formatted_address: '广东省深圳市福田区福中三路', location: '114.057868,22.543099', province: '广东省', city: '深圳市', district: '福田区' }],
          }),
          { status: 200 },
        );
      }
      throw new Error('不应跌落到非高德地址');
    },
  );
  const items = await searchPlaces(host, '福中三路');
  assert.equal(items.length, 1);
  assert.equal(items[0].source, 'amap-geo');
  assert.equal(items[0].gcj, true);
});

test('高德逆地理 + 天气 + 中文起终点路线规划 + 系统提示词注入', async () => {
  const routeOrigins = [];
  const host = makeHost(
    { map: { provider: 'amap', amapWebKey: 'test-amap-key-32', transitCity: '深圳' } },
    async (req) => {
      if (req.url.includes('/v3/geocode/regeo')) {
        return new Response(
          JSON.stringify({
            status: '1',
            regeocode: {
              formatted_address: '广东省深圳市福田区市民中心B区',
              addressComponent: {
                province: '广东省',
                city: '深圳市',
                district: '福田区',
                township: '莲花街道',
                streetNumber: { street: '福中三路', number: '1号' },
                businessAreas: [{ name: '中心区' }],
              },
              pois: [{ name: '市民中心地铁站', type: '交通设施', distance: '120', address: '福中三路' }],
            },
          }),
          { status: 200 },
        );
      }
      if (req.url.includes('/v3/config/district')) {
        return new Response(JSON.stringify({ status: '1', districts: [{ adcode: '440300' }] }), { status: 200 });
      }
      if (req.url.includes('/v3/weather/weatherInfo') && req.url.includes('extensions=base')) {
        return new Response(
          JSON.stringify({ status: '1', lives: [{ province: '广东', city: '深圳市', adcode: '440300', weather: '晴', temperature: '24', winddirection: '东南', windpower: '3', humidity: '62', reporttime: '2026-12-16 10:00' }] }),
          { status: 200 },
        );
      }
      if (req.url.includes('/v3/weather/weatherInfo') && req.url.includes('extensions=all')) {
        return new Response(
          JSON.stringify({ status: '1', forecasts: [{ province: '广东', city: '深圳市', casts: [{ date: '2026-12-16', dayweather: '晴', nightweather: '多云', daytemp: '25', nighttemp: '17' }] }] }),
          { status: 200 },
        );
      }
      if (req.url.includes('/v3/place/text')) {
        const isStart = req.url.includes(encodeURIComponent('市民中心'));
        return new Response(
          JSON.stringify({
            status: '1',
            pois: [{ name: isStart ? '深圳市民中心' : '深圳北站', address: '深圳', location: isStart ? '114.057900,22.543100' : '114.029500,22.609700' }],
          }),
          { status: 200 },
        );
      }
      if (req.url.includes('/v3/direction/driving')) {
        const u = new URL(req.url);
        routeOrigins.push(u.searchParams.get('origin'));
        return new Response(
          JSON.stringify({
            status: '1',
            route: { taxi_cost: '32', paths: [{ distance: '10500', duration: '1200', traffic_lights: '8', steps: [{ instruction: '沿福中三路向北行驶', polyline: '114.0579,22.5431;114.0295,22.6097' }] }] },
          }),
          { status: 200 },
        );
      }
      if (req.url.includes('/v3/geocode/geo')) {
        return new Response(JSON.stringify({ status: '1', geocodes: [{ formatted_address: '广东省深圳市福田区市民中心' }] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  );

  const regeo = await regeoLocation(host, 22.5431, 114.0579, { coord: 'wgs' });
  assert.ok(regeo.formattedAddress.includes('市民中心'));
  assert.equal(regeo.nearbyPois[0].name, '市民中心地铁站');

  const wea = await queryWeather(host, '深圳');
  assert.equal(wea.source, 'amap');
  assert.equal(wea.current.temp, '24°C');
  assert.equal(wea.days.length, 1);

  const testRes = await testAmapKey(host, 'test-amap-key-32');
  assert.equal(testRes.ok, true);

  // 通过 map_route 工具传中文地名，且不能对高德 GCJ02 坐标做二次纠偏
  const caps = buildExtendedCapabilities(host);
  const mapCap = caps.find((c) => c.id === 'map');
  const routeTool = mapCap.tools.find((t) => t.name === 'map_route');
  const out = await routeTool.run({ from: '市民中心', to: '深圳北站', mode: 'driving', city: '深圳' });
  assert.ok(typeof out === 'object' && out.text.includes('打车约 ¥32') && out.text.includes('红绿灯 8 个'));
  assert.equal(routeOrigins[0], '114.057900,22.543100');

  const sys = buildSystemPrompt(host.getSettings(), { now: new Date(), device: null, caps: ['地图与地铁出行'], computer: null, memory: [] });
  assert.ok(sys.includes('高德 Web 服务已启用') && sys.includes('map_regeo') && sys.includes('GCJ02'));
  assert.ok(describeAmapError('INVALID_USER_KEY', '10001').includes('高德 Key 无效'));
});

test('插件兼容高德 pois["lng,lat"] 卡片解析', async () => {
  const cap = pluginToCapability(
    {
      id: 'amap-ext',
      name: '高德扩展',
      version: '1.0.0',
      tools: [
        {
          name: 'poi',
          label: '高德搜索',
          description: '高德 POI',
          parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          http: { url: 'https://restapi.amap.com/v3/place/text?keywords={q}', card: 'map' },
        },
      ],
    },
    async () =>
      new Response(
        JSON.stringify({ status: '1', pois: [{ name: '平安金融中心', location: '114.0559,22.5333', address: '益田路5033号' }] }),
        { status: 200 },
      ),
  );
  const res = await cap.tools[0].run({ q: '平安金融中心' });
  assert.equal(typeof res, 'object');
  assert.equal(res.card?.kind, 'map');
  assert.equal(res.card?.data.markers?.[0]?.name, '平安金融中心');
  assert.equal(res.card?.data.markers?.[0]?.gcj, true);
});

test('语音 STT：multipart 二进制构建、bodyBase64 中继转发与 settings.stt 归一化', async () => {
  const norm = normalizeSettings({ stt: { mode: 'api', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'sk-stt', model: 'FunAudioLLM/SenseVoiceSmall', language: 'zh' } });
  assert.equal(norm.stt.mode, 'api');
  assert.equal(norm.stt.apiKey, 'sk-stt');

  const sampleAudio = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
  const mp = buildMultipartAudioBody({
    bytes: sampleAudio,
    filename: 'voice.m4a',
    mime: 'audio/mp4',
    model: 'FunAudioLLM/SenseVoiceSmall',
    language: 'zh',
    boundary: 'TESTBOUNDARY',
  });
  assert.equal(mp.contentType, 'multipart/form-data; boundary=TESTBOUNDARY');
  const decoded = new TextDecoder('latin1').decode(base64ToBytes(mp.base64));
  assert.ok(decoded.includes('name="file"; filename="voice.m4a"'));
  assert.ok(decoded.includes('FunAudioLLM/SenseVoiceSmall'));
  assert.ok(decoded.includes('ftyp'));

  let capturedReq = null;
  const text = await transcribeAudio(
    norm.stt,
    async (req) => {
      capturedReq = req;
      return new Response(JSON.stringify({ text: '帮我查一下深圳市民中心附近地铁站' }), { status: 200 });
    },
    { bytes: sampleAudio, filename: 'voice.m4a', mime: 'audio/mp4' },
  );
  assert.equal(text, '帮我查一下深圳市民中心附近地铁站');
  assert.equal(capturedReq.url, 'https://api.siliconflow.cn/v1/audio/transcriptions');
  assert.equal(capturedReq.headers.Authorization, 'Bearer sk-stt');
  assert.ok(typeof capturedReq.bodyBase64 === 'string' && capturedReq.bodyBase64.length > 20);
});

test('markdown attachInlineCursor：光标内联贴在段落/列表项内部末尾，不另起空行', () => {
  const pHtml = attachInlineCursor(renderMarkdown('正在整理结果'));
  assert.match(pHtml, /正在整理结果<span class="pp-cursor" aria-hidden="true"><\/span><\/p>$/);

  const listHtml = attachInlineCursor(renderMarkdown('- 第一条\n- 第二条'));
  assert.match(listHtml, /第二条<span class="pp-cursor" aria-hidden="true"><\/span><\/li><\/ul>$/);

  // 末尾是代码块时不强行额外拼空行
  const codeHtml = attachInlineCursor(renderMarkdown('```js\nconst a = 1;\n```'));
  assert.ok(!codeHtml.includes('pp-cursor'));
});

test('语音输入模式分流与小米系统语音引擎报错透传：api 模式不回退系统引擎，listen 原样保留小米诊断', async () => {
  const { AppController } = await import('../src/app/controller.ts');
  const { MemoryRepo } = await import('../src/core/sessions.ts');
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
    globalThis.document = { visibilityState: 'visible', hidden: false, addEventListener() {}, removeEventListener() {} };
  }

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/~native/device.info')) {
      return new Response(JSON.stringify({ ok: true, data: { platform: 'android', actions: ['listen', 'speech.info', 'audio.record.start'] } }), { status: 200 });
    }
    if (u.includes('/~native/listen')) {
      return new Response(
        JSON.stringify({ ok: false, error: 'unavailable', message: '小米系统语音引擎（com.xiaomi.mibrain.speech）拒绝第三方调用（错误码 2：网络或引擎鉴权错误）' }),
        { status: 200 },
      );
    }
    if (u.includes('/~native/speech.info')) {
      return new Response(JSON.stringify({ ok: true, data: { micPermission: true, onDeviceAvailable: false, serviceAvailable: true, defaultActivityPackage: 'com.xiaomi.mibrain.speech', xiaomiEnginePackage: 'com.xiaomi.mibrain.speech', isXiaomiEngine: true, hasNonXiaomiService: false, services: [] } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: [] }), { status: 200 });
  };

  const ctrl = new AppController();
  const map = new Map();
  const kv = { get: (k) => map.get(k) ?? null, set: (k, v) => map.set(k, v), remove: (k) => map.delete(k) };
  try {
    await ctrl.init(new MemoryRepo(), kv);
    ctrl.updateSettings({ stt: { ...ctrl.state.settings.stt, mode: 'api', baseUrl: '' } });
    assert.equal(ctrl.usesApiStt(), true, '显式选择仅 STT 接口时不得回退到系统语音引擎');
    await assert.rejects(() => ctrl.startVoiceRecord(), /尚未填写 STT 接口地址/);

    ctrl.updateSettings({ stt: { ...ctrl.state.settings.stt, mode: 'system' } });
    assert.equal(ctrl.usesApiStt(), false);
    await assert.rejects(() => ctrl.listen(), /com\.xiaomi\.mibrain\.speech/);

    const info = await ctrl.getSpeechInfo();
    assert.equal(info?.isXiaomiEngine, true);
    assert.equal(info?.micPermission, true);
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});
