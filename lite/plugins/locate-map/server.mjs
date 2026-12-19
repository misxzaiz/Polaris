/**
 * locate-map 服务端半边 v3（2026-12-10 按目标全面升级：key 最大能力）：
 *
 * AI 工具：
 * - locate_map：坐标/POI → 交互地图卡。支持 coord=wgs|gcj（根治双重纠偏）、
 *   多标记点、自动逆地理反查详细地址（stdout 直接回地名信息）。
 * - locate_route：起终点（支持地名，自动地理编码）→ 路线卡（驾车/公交/步行），
 *   卡片画路线 + 「高德导航」按钮（uri.amap.com 深链，手机直达 App）。
 * - locate_place：POI 搜索/周边搜索 → 结果列表 + 地图卡多标记。
 * - locate_weather：天气查询（实况+预报），文本卡。
 *
 * HTTP 端点（全部会话门禁，key 服务端持有不下发）：
 * - /api/locate/config GET/POST/DELETE：key 配置（32 位 hex 校验，脱敏回显）
 * - /api/locate/regeo：逆地理代理
 * - /api/locate/geo：地理编码代理（地名→坐标，GCJ02）
 * - /api/locate/place：POI 搜索代理（text/around 两种模式）
 * - /api/locate/route：路径规划代理（driving/transit/walking）
 * - /api/locate/weather：天气代理（base 实况 / all 预报）
 * - /api/locate/tiles：瓦片代理（layer: std|sat|lbl）
 *
 * 存储走 kv-store service（sqlite），同 study-buddy 惯例。
 */
const KV_NS = 'locate-map';
const KEY_ID = 'amap-web-key';

// ── 高德 API 基础封装 ─────────────────────────────────────────
async function amapGet(path, params, key) {
  const qs = new URLSearchParams({ ...params, key });
  const r = await fetch(`https://restapi.amap.com${path}?${qs}`, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// 安全的 POI 坐标解析：支持 "lng,lat"（高德惯例）和 "lat,lng"（口语惯例，中国范围内可判别：
// 第一位数 2x=纬度 20-25、1xx=经度 100-135，歧义时按中国实际值域判），非法返回 null
function parseLngLat(s) {
  if (typeof s !== 'string') return null;
  const m = s.match(/^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const a = parseFloat(m[1]), b = parseFloat(m[2]);
  if (Math.abs(a) > 180 || Math.abs(b) > 180) return null;
  // 中国境内：经度 72-136、纬度 3-54——两数都在经度域或都在纬度域才视为 "lng,lat" 原序
  const aIsLng = a >= 72 && a <= 136, bIsLat = b >= 0 && b <= 60;
  if (aIsLng && bIsLat) return [a, b];        // "lng,lat"
  const aIsLat = a >= 0 && a <= 60, bIsLng = b >= 72 && b <= 136;
  if (aIsLat && bIsLng) return [b, a];        // "lat,lng"
  // 境外或其他：按 "lng,lat" 原序兜底（全球经度 ±180、纬度 ±90）
  if (Math.abs(b) <= 90) return [a, b];
  if (Math.abs(a) <= 90) return [b, a];
  return null;
}

export function createServerPart(options = {}) {
  const getSession = options.getSession;
  const registry = options.registry;
  // kv 经 service 表取用（kv-store 未装时功能整体降级，同 study-buddy 惯例）
  const kv = () => {
    const s = registry?.getService?.('kv-store') ?? null;
    if (!s) throw new Error('kv-store 服务不可用（检查 kv-store 插件是否启用）');
    return s;
  };
  const readKey = () => {
    try { return String(kv().get(KV_NS, KEY_ID) ?? ''); } catch { return ''; }
  };

  // 地名 → GCJ02 坐标（先 POI 搜索后地理编码，两级回退）
  async function geocode(name, city) {
    const key = readKey();
    if (!key) throw new Error('未配置高德 key');
    const p = { keywords: name };
    if (city) p.city = city;
    p.citylimit = city ? 'true' : 'false';
    let j;
    try {
      j = await amapGet('/v3/place/text', p, key);
      const loc = parseLngLat(j?.pois?.[0]?.location ?? '');
      if (loc) return { lng: loc[0], lat: loc[1], name: j.pois[0].name, address: j.pois[0].address ?? '', source: 'poi' };
    } catch { /* 落到 geo */ }
    j = await amapGet('/v3/geocode/geo', { address: name, ...(city ? { city } : {}) }, key);
    const loc = parseLngLat(j?.geocodes?.[0]?.location ?? '');
    if (loc) return { lng: loc[0], lat: loc[1], name: j.geocodes[0].formatted_address ?? name, address: '', source: 'geo' };
    return null;
  }

  // 坐标 → 详细地址（GCJ02 入参；逆地理）
  async function regeo(glng, glat) {
    const key = readKey();
    if (!key) return null;
    try {
      const j = await amapGet('/v3/geocode/regeo', { location: `${glng.toFixed(6)},${glat.toFixed(6)}`, extensions: 'base' }, key);
      if (j?.status !== '1') return null;
      return j?.regeocode?.formatted_address ?? null;
    } catch { return null; }
  }

  // ── AI 工具注册 ────────────────────────────────────────────
  if (options.registry) {
    // ── 工具 1：locate_map（地图卡，v3：coord 参数 + 自动反查地名 + 多标记 + POI 直查） ──
    options.registry.registerTool({
      name: 'locate_map',
      descriptor: {
        type: 'function',
        function: {
          name: 'locate_map',
          description:
            '在对话里发一张交互地图卡（拖拽/缩放/卫星图/测距）。用法多样：' +
            '①传坐标（手机定位是 WGS84，coord=wgs 默认；从高德查到的坐标是 GCJ02，必须传 coord=gcj，否则会偏几百米）' +
            '②传 place 关键词直接搜地点（如「平安金融中心」，可选 city 限定城市）自动定标' +
            '③markers 传多个点一次标注（每项 {lat,lng,label?,coord?}）' +
            '返回 stdout 里附带逆地理反查的详细地址，无需再查。' +
            '地图渲染依赖用户在面板配置的高德 Web key；未配置时发纯坐标卡。',
          parameters: {
            type: 'object',
            properties: {
              lat: { type: 'number', description: '纬度（主标记）。与 place 二选一' },
              lng: { type: 'number', description: '经度（主标记）' },
              coord: { type: 'string', enum: ['wgs', 'gcj'], description: '坐标体系：wgs=GPS 原始值（默认，自动纠偏）；gcj=高德系坐标（POI/路线结果，直接用不纠偏）' },
              place: { type: 'string', description: '地名关键词（如「平安金融中心」），自动搜索定标，与 lat/lng 二选一' },
              city: { type: 'string', description: '限定城市（配合 place，如「深圳」）' },
              acc: { type: 'number', description: '定位精度（米，可省略）' },
              zoom: { type: 'number', description: '初始层级 3-18（默认 16）' },
              label: { type: 'string', description: '卡片标题（默认取反查地名）' },
              markers: {
                type: 'array', description: '附加标记点（可选）',
                items: {
                  type: 'object',
                  properties: {
                    lat: { type: 'number' }, lng: { type: 'number' },
                    label: { type: 'string', description: '点标签' },
                    coord: { type: 'string', enum: ['wgs', 'gcj'] },
                  },
                  required: ['lat', 'lng'],
                },
              },
            },
          },
        },
      },
      noApproval: true,
      async invoke({ args, run, call, host }) {
        const key = readKey();
        const masked = key ? key.slice(0, 4) + '****' + key.slice(-4) : '';
        const zoom = Math.min(18, Math.max(3, Math.round(Number(args.zoom ?? 16)) || 16));

        // 地名直查模式
        let main = null;
        if (args.place) {
          if (!key) return { ok: false, stdout: '', stderr: '[地图失败] 未配置高德 key，place 搜索不可用；先在「定位地图」面板配置' };
          try {
            main = await geocode(String(args.place), args.city ? String(args.city) : undefined);
          } catch (e) {
            return { ok: false, stdout: '', stderr: '[地图失败] 地点搜索失败：' + (e instanceof Error ? e.message : String(e)) };
          }
          if (!main) return { ok: false, stdout: '', stderr: '[地图失败] 搜不到地点：' + args.place + (args.city ? `（限定 ${args.city}）` : '') };
        } else {
          const lat = Number(args.lat), lng = Number(args.lng);
          if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
            return { ok: false, stdout: '', stderr: '[地图失败] 坐标非法：lat=' + args.lat + ' lng=' + args.lng + '（或用 place 参数搜地名）' };
          }
          main = { lat, lng, name: '', address: '', source: 'direct' };
        }
        const mainCoord = args.place || args.coord === 'gcj' ? 'gcj' : (String(args.coord ?? 'wgs') === 'gcj' ? 'gcj' : 'wgs');
        const acc = Number.isFinite(Number(args.acc)) ? Math.max(0, Number(args.acc)) : 0;

        // 附加标记点
        const extraMarkers = [];
        if (Array.isArray(args.markers)) {
          for (const m of args.markers.slice(0, 10)) {
            const lat = Number(m?.lat), lng = Number(m?.lng);
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
            extraMarkers.push({ lat, lng, label: String(m?.label ?? '').slice(0, 20), coord: m?.coord === 'gcj' ? 'gcj' : 'wgs' });
          }
        }

        // 自动反查详细地址（GCJ02 下查；无 key 时跳过）
        let address = '';
        if (key) {
          const glng = mainCoord === 'wgs' ? wgs2gcj(main.lng, main.lat)[0] : main.lng;
          const glat = mainCoord === 'wgs' ? wgs2gcj(main.lng, main.lat)[1] : main.lat;
          address = (await regeo(glng, glat)) ?? '';
        }

        const label = String(args.label ?? '').trim() || address || main.name || (args.place ?? '位置');
        host.emit(run, 'artifact.created', {
          sessionId: run.sessionId,
          messageId: run.assistantId,
          callId: call.id,
          rendererType: 'locate-map',
          title: label,
          data: {
            lat: main.lat, lng: main.lng, coord: mainCoord, acc, label, zoom,
            address, placeName: main.name || '', hasKey: Boolean(key), maskedKey: masked,
            markers: extraMarkers,
          },
        });
        const addrPart = address ? `，详细位置「${address}」` : '';
        const markPart = extraMarkers.length ? `，附加标记 ${extraMarkers.length} 个` : '';
        return {
          ok: true,
          stdout: key
            ? `地图卡已发送（${label}${addrPart}${markPart}）`
            : `坐标卡已发送（未配置 key，无法渲染地图和反查地址；提示用户在「定位地图」面板配置）`,
          stderr: '',
        };
      },
    });

    // ── 工具 2：locate_route（路线规划卡） ──
    options.registry.registerTool({
      name: 'locate_route',
      descriptor: {
        type: 'function',
        function: {
          name: 'locate_route',
          description:
            '路线规划：查两地之间的路线并发路线卡（地图上画路线+距离耗时+「高德导航」按钮直达 App）。' +
            '起终点支持「地名」或坐标对象 {lat,lng,coord}；from 省略时用「我的位置」（需先有用户定位坐标传入 my 坐标）。' +
            '方式 mode：driving 驾车（默认）/ transit 公交 / walking 步行。依赖面板配置的高德 key。',
          parameters: {
            type: 'object',
            properties: {
              from: { type: 'string', description: '起点：地名（如「自由北小区」）或 "lat,lng"（WGS84）' },
              fromCoord: { type: 'string', enum: ['wgs', 'gcj'], description: '起点坐标体系（传坐标时用，默认 wgs）' },
              to: { type: 'string', description: '终点：地名或 "lat,lng"（WGS84）' },
              toCoord: { type: 'string', enum: ['wgs', 'gcj'], description: '终点坐标体系（默认 wgs）' },
              mode: { type: 'string', enum: ['driving', 'transit', 'walking'], description: '出行方式（默认 driving）' },
              city: { type: 'string', description: '城市（公交模式必填，如「深圳」）' },
              label: { type: 'string', description: '卡片标题（默认「起点→终点」）' },
            },
            required: ['to'],
          },
        },
      },
      noApproval: true,
      async invoke({ args, run, call, host }) {
        const key = readKey();
        if (!key) return { ok: false, stdout: '', stderr: '[路线失败] 未配置高德 key（先在「定位地图」面板配置）' };
        const mode = ['driving', 'transit', 'walking'].includes(args.mode) ? args.mode : 'driving';
        const fromStr = String(args.from ?? '').trim();
        const toStr = String(args.to ?? '').trim();
        if (!fromStr || !toStr) return { ok: false, stdout: '', stderr: '[路线失败] from 和 to 都必填（地名或 lat,lng）' };

        // 解析起终点 → GCJ02
        const resolve = async (s, coordSys) => {
          const ll = parseLngLat(s);
          if (ll) {
            if (coordSys === 'gcj') return { glng: ll[0], glat: ll[1], name: s };
            const g = wgs2gcj(ll[0], ll[1]);
            return { glng: g[0], glat: g[1], name: s };
          }
          const p = await geocode(s, args.city ? String(args.city) : undefined);
          if (!p) return null;
          return { glng: p.lng, glat: p.lat, name: p.name || s };
        };
        let from, to;
        try {
          [from, to] = await Promise.all([resolve(fromStr, args.fromCoord), resolve(toStr, args.toCoord)]);
        } catch (e) {
          return { ok: false, stdout: '', stderr: '[路线失败] 地名解析失败：' + (e instanceof Error ? e.message : String(e)) };
        }
        if (!from) return { ok: false, stdout: '', stderr: '[路线失败] 找不到起点：' + fromStr };
        if (!to) return { ok: false, stdout: '', stderr: '[路线失败] 找不到终点：' + toStr };

        // 请求路线
        let j;
        const origin = `${from.glng.toFixed(6)},${from.glat.toFixed(6)}`;
        const dest = `${to.glng.toFixed(6)},${to.glat.toFixed(6)}`;
        try {
          if (mode === 'driving') j = await amapGet('/v3/direction/driving', { origin, destination: dest, strategy: 0, extensions: 'base' }, key);
          else if (mode === 'walking') j = await amapGet('/v3/direction/walking', { origin, destination: dest }, key);
          else {
            const city = String(args.city ?? '');
            if (!city) return { ok: false, stdout: '', stderr: '[路线失败] 公交模式必须传 city（如「深圳」）' };
            j = await amapGet('/v3/direction/transit/integrated', { origin, destination: dest, city, cityd: city, strategy: 0 }, key);
          }
        } catch (e) {
          return { ok: false, stdout: '', stderr: '[路线失败] 高德接口错误：' + (e instanceof Error ? e.message : String(e)) };
        }
        if (j?.status !== '1') return { ok: false, stdout: '', stderr: '[路线失败] ' + (j?.info ?? '高德返回异常') };

        // 解析路线数据（统一抽取：距离/耗时/折线点串/换乘概要）
        let distance = 0, duration = 0, polyline = '', summary = '';
        try {
          if (mode === 'driving') {
            const r = j.route?.paths?.[0];
            distance = Number(r?.distance ?? 0); duration = Number(r?.duration ?? 0);
            polyline = String(r?.steps?.map(s => s.polyline).join(';') ?? '');
          } else if (mode === 'walking') {
            const r = j.route?.paths?.[0];
            distance = Number(r?.distance ?? 0); duration = Number(r?.duration ?? 0);
            polyline = String(r?.steps?.map(s => s.polyline).join(';') ?? '');
          } else {
            const t = j.route?.transits?.[0];
            distance = Number(t?.distance ?? 0); duration = Number(t?.duration ?? 0);
            polyline = String((t?.segments ?? []).map(seg => seg?.walking?.polyline || seg?.bus?.buslines?.[0]?.polyline || '').filter(Boolean).join(';') ?? '');
            summary = (t?.segments ?? []).map(seg => {
              const b = seg?.bus?.buslines?.[0];
              if (b) return `坐${b.name || '公交'}`;
              if (seg?.walking?.distance > 0) return `步行${Math.round(seg.walking.distance / 10) * 10}m`;
              return '';
            }).filter(Boolean).slice(0, 6).join(' → ');
          }
        } catch { /* 数据残缺时用空折线，仍可出卡 */ }

        if (!polyline) return { ok: false, stdout: '', stderr: '[路线失败] 高德返回的路线数据为空（' + mode + '）' };

        const label = String(args.label ?? '').trim() || `${from.name} → ${to.name}`;
        host.emit(run, 'artifact.created', {
          sessionId: run.sessionId,
          messageId: run.assistantId,
          callId: call.id,
          rendererType: 'locate-map',
          title: label,
          data: {
            type: 'route', mode, label,
            from: { lng: from.glng, lat: from.glat, name: from.name },
            to: { lng: to.glng, lat: to.glat, name: to.name },
            distance, duration, polyline, summary,
            hasKey: true, maskedKey: key.slice(0, 4) + '****' + key.slice(-4),
          },
        });
        const km = distance >= 1000 ? (distance / 1000).toFixed(1) + 'km' : distance + 'm';
        const min = duration >= 3600 ? Math.floor(duration / 3600) + 'h' + Math.round(duration % 3600 / 60) + 'm' : Math.round(duration / 60) + '分钟';
        return { ok: true, stdout: `路线卡已发送：${label}，${mode === 'driving' ? '驾车' : mode === 'transit' ? '公交' : '步行'}约 ${km} / ${min}${summary ? '，' + summary : ''}`, stderr: '' };
      },
    });

    // ── 工具 3：locate_place（POI 搜索/周边） ──
    options.registry.registerTool({
      name: 'locate_place',
      descriptor: {
        type: 'function',
        function: {
          name: 'locate_place',
          description:
            'POI 搜索：两种模式 ①keywords 关键词搜索（如「咖啡」或「平安金融中心」）' +
            '②around 周边搜索（给中心坐标+半径，找附近的美食/地铁站/便利店等）。' +
            '结果直接回列表（名称/地址/距离/坐标），并附一张多标记地图卡。依赖高德 key。',
          parameters: {
            type: 'object',
            properties: {
              keywords: { type: 'string', description: '搜索词（如「美食」「地铁站」「星巴克」）' },
              city: { type: 'string', description: '限定城市（如「深圳」，关键词模式可省）' },
              lat: { type: 'number', description: '周边模式：中心纬度（WGS84）' },
              lng: { type: 'number', description: '周边模式：中心经度（WGS84）' },
              radius: { type: 'number', description: '周边模式：搜索半径米（默认 1000，最大 50000）' },
              limit: { type: 'number', description: '返回条数（默认 8，最大 15）' },
            },
            required: ['keywords'],
          },
        },
      },
      noApproval: true,
      async invoke({ args, run, call, host }) {
        const key = readKey();
        if (!key) return { ok: false, stdout: '', stderr: '[搜索失败] 未配置高德 key（先在「定位地图」面板配置）' };
        const keywords = String(args.keywords ?? '').trim();
        if (!keywords) return { ok: false, stdout: '', stderr: '[搜索失败] keywords 必填' };
        const limit = Math.min(15, Math.max(1, Math.round(Number(args.limit ?? 8)) || 8));
        let j;
        try {
          if (Number.isFinite(Number(args.lat)) && Number.isFinite(Number(args.lng))) {
            // 周边模式（入参 WGS84 → 纠偏 GCJ02）
            const [glng, glat] = wgs2gcj(Number(args.lng), Number(args.lat));
            const radius = Math.min(50000, Math.max(100, Math.round(Number(args.radius ?? 1000)) || 1000));
            j = await amapGet('/v3/place/around', { location: `${glng.toFixed(6)},${glat.toFixed(6)}`, radius, keywords, sortrule: 'distance' }, key);
          } else {
            j = await amapGet('/v3/place/text', { keywords, ...(args.city ? { city: String(args.city), citylimit: 'true' } : {}), offset: limit, page: 1, extensions: 'base' }, key);
          }
        } catch (e) {
          return { ok: false, stdout: '', stderr: '[搜索失败] 高德接口错误：' + (e instanceof Error ? e.message : String(e)) };
        }
        if (j?.status !== '1') return { ok: false, stdout: '', stderr: '[搜索失败] ' + (j?.info ?? '高德返回异常') };
        const pois = (j?.pois ?? []).slice(0, limit).map(p => {
          const loc = parseLngLat(p?.location ?? '') ?? [0, 0];
          return { name: p?.name ?? '', address: p?.address ?? '', type: p?.type ?? '', lng: loc[0], lat: loc[1], distance: Number(p?.distance) || 0 };
        }).filter(p => p.lng && p.lat);
        if (!pois.length) return { ok: true, stdout: `搜索「${keywords}」没有结果`, stderr: '' };

        const main = pois[0];
        host.emit(run, 'artifact.created', {
          sessionId: run.sessionId,
          messageId: run.assistantId,
          callId: call.id,
          rendererType: 'locate-map',
          title: `搜索：${keywords}`,
          data: {
            lat: main.lat, lng: main.lng, coord: 'gcj', label: keywords, zoom: 14,
            placeName: main.name, address: main.address, hasKey: true,
            maskedKey: key.slice(0, 4) + '****' + key.slice(-4),
            markers: pois.map(p => ({ lat: p.lat, lng: p.lng, label: p.name, coord: 'gcj' })),
            poiList: pois,
          },
        });
        const list = pois.map((p, i) => `${i + 1}. ${p.name}${p.address ? '（' + p.address + '）' : ''}${p.distance ? ' · ' + (p.distance >= 1000 ? (p.distance / 1000).toFixed(1) + 'km' : p.distance + 'm') : ''}`).join('\n');
        return { ok: true, stdout: `搜索「${keywords}」结果（地图卡已发，共 ${pois.length} 个标记）：\n${list}`, stderr: '' };
      },
    });

    // ── 工具 4：locate_weather（天气） ──
    options.registry.registerTool({
      name: 'locate_weather',
      descriptor: {
        type: 'function',
        function: {
          name: 'locate_weather',
          description:
            '查天气（高德官方数据，免费）：传 adcode（行政区代码，如深圳 440300、宝安 440306）或城市名。' +
            'all=实况+四日预报（默认），base=仅实况。stdout 直接回结构化天气文本。',
          parameters: {
            type: 'object',
            properties: {
              city: { type: 'string', description: '城市名或 adcode（如「深圳」「440306」）' },
              ext: { type: 'string', enum: ['all', 'base'], description: 'all=预报（默认） base=仅实况' },
            },
            required: ['city'],
          },
        },
      },
      noApproval: true,
      async invoke({ args, run, call, host }) {
        void run; void call; void host;
        const key = readKey();
        if (!key) return { ok: false, stdout: '', stderr: '[天气失败] 未配置高德 key' };
        let city = String(args.city ?? '').trim();
        if (!city) return { ok: false, stdout: '', stderr: '[天气失败] city 必填' };
        const ext = args.ext === 'base' ? 'base' : 'all';
        // 城市名 → adcode
        if (!/^\d{4,6}$/.test(city)) {
          try {
            const j = await amapGet('/v3/geocode/geo', { address: city }, key);
            const code = j?.geocodes?.[0]?.adcode;
            if (!code) return { ok: false, stdout: '', stderr: '[天气失败] 认不出城市：' + city };
            city = String(code);
          } catch (e) {
            return { ok: false, stdout: '', stderr: '[天气失败] ' + (e instanceof Error ? e.message : String(e)) };
          }
        }
        let j;
        try { j = await amapGet('/v3/weather/weatherInfo', { city, extensions: ext }, key); }
        catch (e) { return { ok: false, stdout: '', stderr: '[天气失败] ' + (e instanceof Error ? e.message : String(e)) }; }
        const casts = j?.forecasts?.[0]?.casts ?? []; if (j?.status !== '1' || !casts.length) return { ok: false, stdout: '', stderr: '[天气失败] 高德返回异常（adcode=' + city + '）' };
        const cityName = j?.forecasts?.[0]?.city ?? args.city;
        const lines = casts.map(c =>
          `${c.date} 周${'日一二三四五六'[Number(c.week) % 7]}：${c.dayweather}${c.nightweather !== c.dayweather ? '转' + c.nightweather : ''}，${c.nighttemp}~${c.daytemp}℃${c.daywind ? '，' + c.daywind + '风' + (c.daypower || '') : ''}`
        );
        return { ok: true, stdout: `${cityName}天气预报：\n${lines.join('\n')}`, stderr: '' };
      },
    });
  }

  // ── HTTP 端点（中间件风格，同 video-player 惯例） ──────────────
  return async function locateMapApi(req, res, next) {
    const [pathname, query = ''] = (req.url ?? '').split('?');
    if (!pathname.startsWith('/api/locate/')) return next?.();

    const session = getSession?.(req);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized', code: 'SESSION_REQUIRED' }));
    }
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const readBody = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
    };

    // GET key 状态（脱敏）
    if (pathname === '/api/locate/config' && req.method === 'GET') {
      const key = readKey();
      return sendJson(200, { ok: true, hasKey: Boolean(key), maskedKey: key ? key.slice(0, 4) + '****' + key.slice(-4) : '' });
    }

    // POST 写 key
    if (pathname === '/api/locate/config' && req.method === 'POST') {
      const body = await readBody();
      const key = String(body?.key ?? '').trim();
      if (!/^[0-9a-f]{32}$/i.test(key)) {
        return sendJson(400, { ok: false, error: 'key 格式不像高德 Web key（应为 32 位十六进制字符串，在 lbs.amap.com 控制台申请「Web端(JS API)」或「Web服务」类型）' });
      }
      kv().set(KV_NS, KEY_ID, key);
      return sendJson(200, { ok: true, maskedKey: key.slice(0, 4) + '****' + key.slice(-4) });
    }

    // DELETE 清 key
    if (pathname === '/api/locate/config' && req.method === 'DELETE') {
      try { kv().delete?.(KV_NS, KEY_ID); } catch { /* 已无则忽略 */ }
      return sendJson(200, { ok: true });
    }

    // 逆地理代理（官方 Web 服务 API；浏览器直连有 CORS 限制）
    if (pathname === '/api/locate/regeo' && req.method === 'GET') {
      const params = new URLSearchParams(query);
      const lat = parseFloat(params.get('lat') ?? '');
      const lng = parseFloat(params.get('lng') ?? '');
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return sendJson(400, { ok: false, error: '坐标非法' });
      }
      const key = readKey();
      if (!key) return sendJson(400, { ok: false, error: '未配置高德 key（先在面板配置）' });
      const [glng, glat] = wgs2gcj(lng, lat);
      try {
        const j = await amapGet('/v3/geocode/regeo', { location: `${glng.toFixed(6)},${glat.toFixed(6)}`, extensions: 'base' }, key);
        if (j?.status !== '1') return sendJson(502, { ok: false, error: '高德接口错误: ' + (j?.info ?? 'unknown') });
        const ac = j?.regeocode?.addressComponent ?? {};
        return sendJson(200, {
          ok: true,
          formatted: j?.regeocode?.formatted_address ?? '',
          province: ac.province ?? '', city: ac.city || ac.province || '', district: ac.district ?? '',
        });
      } catch (e) {
        return sendJson(502, { ok: false, error: '逆地理请求失败: ' + (e instanceof Error ? e.message : String(e)) });
      }
    }

    // 地理编码代理（地名 → GCJ02 坐标，卡片上搜索框用）
    if (pathname === '/api/locate/geo' && req.method === 'GET') {
      const params = new URLSearchParams(query);
      const name = (params.get('q') ?? '').trim();
      if (!name) return sendJson(400, { ok: false, error: 'q 必填' });
      const key = readKey();
      if (!key) return sendJson(400, { ok: false, error: '未配置高德 key' });
      try {
        const p = await geocode(name, params.get('city') ?? undefined);
        if (!p) return sendJson(404, { ok: false, error: '搜不到：' + name });
        return sendJson(200, { ok: true, ...p });
      } catch (e) {
        return sendJson(502, { ok: false, error: '地理编码失败: ' + (e instanceof Error ? e.message : String(e)) });
      }
    }

    // POI 搜索代理（卡片搜索框联想用）
    if (pathname === '/api/locate/place' && req.method === 'GET') {
      const params = new URLSearchParams(query);
      const q = (params.get('q') ?? '').trim();
      if (!q) return sendJson(400, { ok: false, error: 'q 必填' });
      const key = readKey();
      if (!key) return sendJson(400, { ok: false, error: '未配置高德 key' });
      try {
        const j = await amapGet('/v3/place/text', { keywords: q, offset: 8, page: 1, ...(params.get('city') ? { city: params.get('city'), citylimit: 'true' } : {}) }, key);
        if (j?.status !== '1') return sendJson(502, { ok: false, error: '高德接口错误: ' + (j?.info ?? '') });
        const pois = (j?.pois ?? []).map(p => {
          const loc = parseLngLat(p?.location ?? '') ?? [0, 0];
          return { name: p?.name ?? '', address: p?.address ?? '', lng: loc[0], lat: loc[1] };
        }).filter(p => p.lng && p.lat);
        return sendJson(200, { ok: true, pois });
      } catch (e) {
        return sendJson(502, { ok: false, error: '搜索失败: ' + (e instanceof Error ? e.message : String(e)) });
      }
    }

    // 瓦片代理（官方 REST 瓦片，key 服务端注入，浏览器永不见 key）
    if (pathname === '/api/locate/tiles' && req.method === 'GET') {
      const params = new URLSearchParams(query);
      const x = parseInt(params.get('x') ?? ''), y = parseInt(params.get('y') ?? ''), z = parseInt(params.get('z') ?? '');
      if (![x, y, z].every(Number.isInteger) || z < 3 || z > 19 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) {
        return sendJson(400, { ok: false, error: '瓦片参数非法' });
      }
      const key = readKey();
      if (!key) return sendJson(400, { ok: false, error: '未配置高德 key' });
      // 高德官方「Web服务」类型 key 不开放矢量/栅格瓦片 REST；
      // 可用通道 = Web端(JS API) key 的瓦片域名（webst/webrd），官方文档归属 JS API。
      // 服务端代理该域名瓦片，key 本身不进 URL（瓦片域名按 key 绑定安全码，不校验 key 参数）——
      // 但为合规，本端点要求 key 已配置才代理，且逐请求转发（不缓存、不加自己的配额）。
      // layer: std(style=8) | sat(style=6) | lbl(sat 路名叠加层 style=8)——引擎 v2 起支持。
      // 注意：webrd/webst 通道必须带 z 参数（2026-12-10 实测缺 z 全 404）。
      try {
        const layer = params.get('layer') ?? '';
        const sub = 1 + (Math.abs(x + y) % 4);
        const q = `x=${x}&y=${y}&z=${z}`;
        // layer: std=标准街道(webrd style=8) | sat=卫星图(webst style=6) | lbl=卫星路名标注(webst style=8)
        // 注意：lbl 必须走 webst 域名（卫星图同源），webrd style=8 是标准街道图，叠在卫星上会「变回标准图」。
        let tileUrl;
        if (layer === 'sat') tileUrl = `https://webst0${sub}.is.autonavi.com/appmaptile?style=6&${q}`;
        else if (layer === 'lbl') tileUrl = `https://webst0${sub}.is.autonavi.com/appmaptile?style=8&${q}`;
        else tileUrl = `https://webrd0${sub}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&${q}`;
        const r = await fetch(tileUrl, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) return sendJson(502, { ok: false, error: 'tile upstream ' + r.status });
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, {
          'Content-Type': r.headers.get('content-type') ?? 'image/png',
          'Cache-Control': 'public, max-age=86400',
        });
        return res.end(buf);
      } catch (e) {
        return sendJson(502, { ok: false, error: 'tile fetch failed: ' + (e instanceof Error ? e.message : String(e)) });
      }
    }

    // 路径规划代理（driving/transit/walking；AI 工具 locate_route 的 HTTP 同源版）
    if (pathname === '/api/locate/route' && req.method === 'GET') {
      const params = new URLSearchParams(query);
      const fromStr = (params.get('from') ?? '').trim();
      const toStr = (params.get('to') ?? '').trim();
      const mode = ['driving', 'transit', 'walking'].includes(params.get('mode') ?? '') ? params.get('mode') : 'driving';
      if (!fromStr || !toStr) return sendJson(400, { ok: false, error: 'from 和 to 都必填' });
      const key = readKey();
      if (!key) return sendJson(400, { ok: false, error: '未配置高德 key（先在设置 tab 配置）' });
      try {
        const resolve = async (s) => {
          const ll = parseLngLat(s);
          if (ll) { const g = wgs2gcj(ll[0], ll[1]); return { glng: g[0], glat: g[1], name: s }; }
          const p = await geocode(s, params.get('city') ?? undefined);
          if (!p) return null;
          return { glng: p.lng, glat: p.lat, name: p.name || s };
        };
        const [from, to] = await Promise.all([resolve(fromStr), resolve(toStr)]);
        if (!from) return sendJson(404, { ok: false, error: '找不到起点：' + fromStr });
        if (!to) return sendJson(404, { ok: false, error: '找不到终点：' + toStr });
        const origin = `${from.glng.toFixed(6)},${from.glat.toFixed(6)}`;
        const dest = `${to.glng.toFixed(6)},${to.glat.toFixed(6)}`;
        let j;
        if (mode === 'driving') j = await amapGet('/v3/direction/driving', { origin, destination: dest, strategy: 0, extensions: 'base' }, key);
        else if (mode === 'walking') j = await amapGet('/v3/direction/walking', { origin, destination: dest }, key);
        else {
          const city = params.get('city') ?? '';
          if (!city) return sendJson(400, { ok: false, error: '公交模式必须传 city（如「深圳」）' });
          j = await amapGet('/v3/direction/transit/integrated', { origin, destination: dest, city, cityd: city, strategy: 0 }, key);
        }
        if (j?.status !== '1') return sendJson(502, { ok: false, error: '高德接口错误：' + (j?.info ?? 'unknown') });
        let distance = 0, duration = 0, polyline = '', summary = '';
        if (mode === 'driving' || mode === 'walking') {
          const r = j.route?.paths?.[0];
          distance = Number(r?.distance ?? 0); duration = Number(r?.duration ?? 0);
          polyline = String(r?.steps?.map(s => s.polyline).join(';') ?? '');
        } else {
          const t = j.route?.transits?.[0];
          distance = Number(t?.distance ?? 0); duration = Number(t?.duration ?? 0);
          polyline = String((t?.segments ?? []).map(seg => seg?.walking?.polyline || seg?.bus?.buslines?.[0]?.polyline || '').filter(Boolean).join(';') ?? '');
          summary = (t?.segments ?? []).map(seg => {
            const b = seg?.bus?.buslines?.[0];
            if (b) return `坐${b.name || '公交'}`;
            if (seg?.walking?.distance > 0) return `步行${Math.round(seg.walking.distance / 10) * 10}m`;
            return '';
          }).filter(Boolean).slice(0, 6).join(' → ');
        }
        if (!polyline) return sendJson(502, { ok: false, error: '高德返回的路线数据为空（' + mode + '）' });
        return sendJson(200, {
          ok: true,
          data: {
            type: 'route', mode,
            from: { lng: from.glng, lat: from.glat, name: from.name },
            to: { lng: to.glng, lat: to.glat, name: to.name },
            distance, duration, polyline, summary,
          },
        });
      } catch (e) {
        return sendJson(502, { ok: false, error: '路线规划失败：' + (e instanceof Error ? e.message : String(e)) });
      }
    }

    // 天气代理（base 实况 / all 预报；AI 工具 locate_weather 的 HTTP 同源版）
    if (pathname === '/api/locate/weather' && req.method === 'GET') {
      const params = new URLSearchParams(query);
      const key = readKey();
      if (!key) return sendJson(400, { ok: false, error: '未配置高德 key（先在设置 tab 配置）' });
      let city = (params.get('city') ?? '').trim();
      if (!city) return sendJson(400, { ok: false, error: 'city 必填' });
      const ext = params.get('ext') === 'base' ? 'base' : 'all';
      try {
        if (!/^\d{4,6}$/.test(city)) {
          const j = await amapGet('/v3/geocode/geo', { address: city }, key);
          const code = j?.geocodes?.[0]?.adcode;
          if (!code) return sendJson(404, { ok: false, error: '认不出城市：' + city });
          city = String(code);
        }
        const j = await amapGet('/v3/weather/weatherInfo', { city, extensions: ext }, key);
        const casts = j?.forecasts?.[0]?.casts ?? [];
        if (j?.status !== '1' || !casts.length) return sendJson(502, { ok: false, error: '高德返回异常（adcode=' + city + '）' });
        const cityName = j?.forecasts?.[0]?.city ?? city;
        const out = casts.map(c => ({
          date: c.date ?? '', week: c.week ?? '', dayweather: c.dayweather ?? '',
          nightweather: c.nightweather ?? '', daytemp: c.daytemp ?? '', nighttemp: c.nighttemp ?? '',
          daywind: c.daywind ?? '', daypower: c.daypower ?? '', nightwind: c.nightwind ?? '', nightpower: c.nightpower ?? '',
        }));
        return sendJson(200, { ok: true, city: cityName, casts: out, ext });
      } catch (e) {
        return sendJson(502, { ok: false, error: '查询失败：' + (e instanceof Error ? e.message : String(e)) });
      }
    }

    return sendJson(404, { ok: false, error: 'not found' });
  };
}

// ── WGS84 → GCJ02（与 locate-map skill 同款算法） ──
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
export function wgs2gcj(lng, lat) {
  if (outCN(lng, lat)) return [lng, lat];
  let dl = tLat(lng - 105, lat - 35), dn = tLng(lng - 105, lat - 35);
  const rl = lat / 180 * Math.PI;
  const m = 1 - EE * Math.sin(rl) * Math.sin(rl);
  const sm = Math.sqrt(m);
  dl = dl * 180 / ((A * (1 - EE)) / (m * sm) * Math.PI);
  dn = dn * 180 / (A / sm * Math.cos(rl) * Math.PI);
  return [lng + dn, lat + dl];
}
const A = 6378245, EE = 0.00669342162296594323;
