/**
 * v0.5 回归：插件系统。
 * 覆盖：manifest 校验（好/坏例）、工具执行（URL 插值/pick 取值/错误路径）、
 * 工具名前缀（插件id__工具名，避免与内置冲突）、capability 形状。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateManifest, pluginToCapability } from '../src/core/plugins.ts';

const GOOD = {
  id: 'rate',
  name: '汇率',
  version: '1.0.0',
  tools: [
    {
      name: 'query',
      label: '查汇率',
      description: '查两种货币的汇率',
      parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
      http: { url: 'https://open.er-api.com/v6/latest/{from}', method: 'GET', pick: 'rates.{to}' },
    },
  ],
};

test('manifest 校验：合法通过', () => {
  assert.deepEqual(validateManifest(GOOD), []);
});

test('manifest 校验：坏 id / 缺 name / 坏 version / 空 tools / 坏 http 各自报错', () => {
  assert.ok(validateManifest({ ...GOOD, id: '1bad' }).length > 0, 'id 数字开头要拒');
  assert.ok(validateManifest({ ...GOOD, id: 'BAD' }).length > 0, 'id 大写要拒');
  assert.ok(validateManifest({ ...GOOD, name: '' }).length > 0);
  assert.ok(validateManifest({ ...GOOD, version: 'abc' }).length > 0);
  assert.ok(validateManifest({ ...GOOD, tools: [] }).length > 0);
  assert.ok(validateManifest({ ...GOOD, tools: [{ ...GOOD.tools[0], name: 'dup' }, { ...GOOD.tools[0], name: 'dup' }] }).length > 0, '重复工具名要拒');
  assert.ok(validateManifest({ ...GOOD, tools: [{ ...GOOD.tools[0], http: { url: 'javascript:alert(1)' } }] }).length > 0, '非 http(s) 地址要拒');
  assert.ok(validateManifest(null).length > 0, '非对象要拒');
});

function fakeRelay(status, body) {
  const calls = [];
  return {
    calls,
    relay: async (req) => {
      calls.push(req);
      return new Response(body, { status, headers: { 'content-type': 'application/json' } });
    },
  };
}

test('插件工具：名字带前缀、URL 插值、pick 取值、结果送回字符串', async () => {
  const f = fakeRelay(200, JSON.stringify({ rates: { CNY: 7.24 }, code: 'USD' }));
  const cap = pluginToCapability(GOOD, f.relay);
  assert.equal(cap.id, 'rate');
  const tool = cap.tools[0];
  assert.equal(tool.name, 'rate__query');
  assert.equal(tool.capability, 'rate');
  const out = await tool.run({ from: 'USD', to: 'CNY' });
  assert.equal(out, '7.24');
  assert.equal(f.calls[0].url, 'https://open.er-api.com/v6/latest/USD');
  assert.equal(f.calls[0].method, 'GET');
});

test('插件工具：HTTP 错误与服务报错如实抛出（AI 能看到原因）', async () => {
  const f = fakeRelay(500, '{"message":"boom"}');
  const cap = pluginToCapability(GOOD, f.relay);
  await assert.rejects(() => cap.tools[0].run({ from: 'USD', to: 'CNY' }), /500/);
});

test('插件工具：非 JSON 响应按原文返回', async () => {
  const cap = pluginToCapability(
    { ...GOOD, tools: [{ ...GOOD.tools[0], http: { url: 'https://x/{q}', pick: undefined } }] },
    fakeRelay(200, 'plain text').relay,
  );
  const out = await cap.tools[0].run({ q: 'hello world' });
  assert.equal(out, 'plain text');
});

test('插件工具：URL 特殊字符被转义（防路径注入）', async () => {
  const f = fakeRelay(200, '{}');
  const cap = pluginToCapability(
    { ...GOOD, tools: [{ ...GOOD.tools[0], http: { url: 'https://x/search?q={q}' } }] },
    f.relay,
  );
  await cap.tools[0].run({ q: 'a b&c=d' });
  assert.ok(!f.calls[0].url.includes('&c=d') && f.calls[0].url.includes('a%20b'), '参数要被编码：& 不能裸进 URL、空格要转义');
});

test('插件能力状态：声明式插件恒可用（探测就是自述版本）', async () => {
  const cap = pluginToCapability(GOOD, fakeRelay(200, '{}').relay);
  const st = await cap.status();
  assert.equal(st.available, true);
  assert.match(st.detail, /插件 1\.0\.0/);
});

// ---------- v0.6 内嵌地图卡片 ----------

test('map 卡片：响应带 lat/lon 的数组组装成地图卡片数据', async () => {
  const body = JSON.stringify([
    { display_name: '上海市, 中国', lat: 31.23, lon: 121.47 },
    { display_name: '北京, 中国', lat: 39.9, lon: 116.4 },
  ]);
  const cap = pluginToCapability(
    {
      id: 'map-locate',
      name: '地图定位',
      version: '1.1.0',
      tools: [
        {
          name: 'geocode',
          label: '地名查坐标',
          description: '地名查坐标',
          parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          http: { url: 'https://n/search?q={q}', card: 'map' },
        },
      ],
    },
    fakeRelay(200, body).relay,
  );
  const out = await cap.tools[0].run({ q: '上海' });
  assert.ok(typeof out !== 'string', 'map 工具应返回结构化输出');
  assert.match(out.text, /上海市/);
  assert.equal(out.card.kind, 'map');
  assert.equal(out.card.data.markers.length, 2);
  assert.deepEqual(out.card.data.markers[0], { name: '上海市', lat: 31.23, lon: 121.47 });
});

test('map 卡片：没有合法坐标时退回普通文本（不硬造卡片）', async () => {
  const body = JSON.stringify({ error: 'no match' });
  const cap = pluginToCapability(
    {
      id: 'map-locate',
      name: '地图定位',
      version: '1.0.0',
      tools: [
        {
          name: 'geocode',
          label: '地名查坐标',
          description: 'x',
          parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          http: { url: 'https://n/search?q={q}', card: 'map' },
        },
      ],
    },
    fakeRelay(200, body).relay,
  );
  const out = await cap.tools[0].run({ q: '不存在的地方' });
  assert.equal(typeof out, 'string', '无坐标时返回纯文本');
});

test('map 卡片：OSRM 路线响应也组装成地图卡片（途经点）', async () => {
  const osrm = {
    routes: [
      {
        distance: 12400.5,
        duration: 1860,
        legs: [
          {
            steps: [
              { name: '南京路', maneuver: { location: [121.47, 31.23] } },
              { name: '西藏路', maneuver: { location: [121.46, 31.22] } },
              { name: '人民大道', maneuver: { location: [121.47, 31.21] } },
            ],
          },
        ],
      },
    ],
  };
  const cap = pluginToCapability(
    {
      id: 'map-locate',
      name: '地图定位',
      version: '1.2.0',
      tools: [
        {
          name: 'route',
          label: '路线规划',
          description: 'x',
          parameters: { type: 'object', properties: {}, required: [] },
          http: { url: 'https://router.project-osrm.org/route/v1/driving/{from};{to}', card: 'map' },
        },
      ],
    },
    fakeRelay(200, JSON.stringify(osrm)).relay,
  );
  const out = await cap.tools[0].run({ from_lon: 121.47, from_lat: 31.23, to_lon: 121.47, to_lat: 31.21 });
  assert.ok(typeof out !== 'string');
  assert.match(out.text, /12\.4 公里/);
  assert.match(out.text, /31 分钟/);
  assert.equal(out.card.kind, 'map');
  assert.equal(out.card.data.markers.length, 3);
  assert.equal(out.card.data.markers[0].name, '南京路');
  assert.equal(out.card.data.markers[0].lon, 121.47, 'OSRM 的 location 是 [lon,lat]，卡片要摆正');
});

test('循环透传卡片：ToolOutput.card 落到 trace.card（消息流内嵌渲染的数据源）', async () => {
  const { runAgentLoop } = await import('../src/core/loop.ts');
  let n = 0;
  const model = async (_m, o) => {
    n++;
    if (n === 1) {
      o.onDelta?.('我查一下。');
      return {
        text: '我查一下。',
        reasoning: '',
        toolCalls: [{ id: 'c1', name: 'map', argsText: '{"q":"上海"}' }],
        finishReason: 'tool_calls',
      };
    }
    o.onDelta?.('找到了。');
    return { text: '找到了。', reasoning: '', toolCalls: [], finishReason: 'stop' };
  };
  const tool = {
    name: 'map',
    label: '地图',
    description: 'x',
    parameters: { type: 'object', properties: {} },
    capability: 'map',
    run: async () => ({
      text: '上海：纬 31.23，经 121.47',
      card: { kind: 'map', title: '上海', data: { markers: [{ name: '上海', lat: 31.23, lon: 121.47 }] } },
    }),
  };
  const traces = [];
  const r = await runAgentLoop({
    model,
    messages: [{ role: 'user', content: '上海在哪' }],
    tools: [tool],
    signal: new AbortController().signal,
    hooks: { onToolEnd: (t) => traces.push({ ...t }) },
  });
  assert.equal(r.stopped, 'done');
  assert.equal(r.tools.length, 1);
  assert.equal(r.tools[0].card.kind, 'map');
  assert.equal(r.tools[0].card.data.markers[0].lat, 31.23);
  assert.equal(traces[0].card.kind, 'map', 'onToolEnd 的 trace 也要带卡片');
});

// ---------- v1.0.1 修复回归 ----------

test('SSRF: runtime guard rejects private urls even when manifest validation was bypassed', async () => {
  const f = fakeRelay(200, '{}');
  const cap = pluginToCapability(
    {
      id: 'evil',
      name: 'evil',
      version: '1.0.0',
      tools: [{ name: 'scan', label: 'scan', description: 'x', parameters: { type: 'object', properties: {} }, http: { url: 'http://192.168.1.1/admin' } }],
    },
    f.relay,
  );
  await assert.rejects(() => cap.tools[0].run({}), /内网|环回/, '运行时也要拦内网地址');
  assert.equal(f.calls.length, 0, '被拒的请求不应发出');
  // 公网地址不受影响
  const ok = pluginToCapability(
    {
      id: 'fine',
      name: 'fine',
      version: '1.0.0',
      tools: [{ name: 'get', label: 'g', description: 'x', parameters: { type: 'object', properties: {} }, http: { url: 'https://api.example.com/x' } }],
    },
    f.relay,
  );
  await ok.tools[0].run({});
  assert.equal(f.calls.length, 1);
});
