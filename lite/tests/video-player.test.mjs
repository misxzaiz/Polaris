/**
 * video-player 插件单元测试（纯逻辑 + mock fetch，不发真实网络请求）：
 * - normalizeVideoInput 表驱动：mp4/webm 直链、m3u8 直链、bilibili/B站页面、YouTube、
 *   裸 BV/av 号、非法输入；
 * - buildPlayback：mp4→native、m3u8→hls、bilibili→iframe embedUrl（零媒体转发）；
 * - probeVideoUrl：HEAD/GET 探测（mock global.fetch），可播/404/网络错误三态；
 * - 工具注册完整性 + video_play invoke（bilibili 走 embedUrl 产物、直链走 probe + 产物）；
 * - HTTP 端点 GET /api/video/resolve（200 / 400 / 404 / next 放行）。
 *
 * 纪律：测试先于实现——本文件在 plugins/video-player 尚不存在时必须全部失败。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeVideoInput, buildPlayback, probeVideoUrl } from '../plugins/video-player/lib/core.mjs';
import { createServerPart } from '../plugins/video-player/server.mjs';

// ── normalizeVideoInput：输入识别 ─────────────────────────────────────

test('normalizeVideoInput: mp4 直链', () => {
  assert.deepEqual(
    normalizeVideoInput('https://example.com/video/movie.mp4'),
    { type: 'file', url: 'https://example.com/video/movie.mp4', format: 'mp4' },
  );
});

test('normalizeVideoInput: webm / mov / mkv 直链（大小写不敏感）', () => {
  for (const [ext, format] of [['webm', 'webm'], ['MOV', 'mov'], ['Mkv', 'mkv']]) {
    const r = normalizeVideoInput(`https://example.com/v/clip.${ext}`);
    assert.equal(r.type, 'file');
    assert.equal(r.format, format, `ext ${ext} → format ${format}`);
  }
});

test('normalizeVideoInput: m3u8 直链（含 query）→ hls', () => {
  const r = normalizeVideoInput('https://cdn.example.com/live/stream.m3u8?token=abc');
  assert.deepEqual(r, { type: 'file', url: 'https://cdn.example.com/live/stream.m3u8?token=abc', format: 'hls' });
});

test('normalizeVideoInput: B站视频页（www/m.bilibili.com）→ bilibili', () => {
  for (const host of ['www.bilibili.com', 'm.bilibili.com']) {
    const r = normalizeVideoInput(`https://${host}/video/BV1GJ411x7h7?p=2`);
    assert.equal(r.type, 'bilibili', `${host} 应识别为 bilibili`);
    assert.equal(r.bvid, 'BV1GJ411x7h7');
    assert.equal(r.page, 2);
  }
});

test('normalizeVideoInput: b23.tv 短链 → bilibili-short（原样返回待服务端跟随）', () => {
  const r = normalizeVideoInput('https://b23.tv/BV1GJ411x7h7');
  assert.equal(r.type, 'bilibili-short');
  assert.equal(r.url, 'https://b23.tv/BV1GJ411x7h7');
});

test('normalizeVideoInput: 裸 BV 号 / bilibili:// 协议 → bilibili', () => {
  assert.equal(normalizeVideoInput('BV1GJ411x7h7').type, 'bilibili');
  assert.equal(normalizeVideoInput('BV1GJ411x7h7').bvid, 'BV1GJ411x7h7');
  assert.equal(normalizeVideoInput('bilibili://video/BV1GJ411x7h7').type, 'bilibili');
  assert.equal(normalizeVideoInput('bilibili://video/BV1GJ411x7h7').bvid, 'BV1GJ411x7h7');
});

test('normalizeVideoInput: 裸 av 号 / 纯数字 → bilibili avid', () => {
  const r = normalizeVideoInput('av170001');
  assert.equal(r.type, 'bilibili');
  assert.equal(r.avid, 170001);
  assert.equal(normalizeVideoInput('170001').avid, 170001);
});

test('normalizeVideoInput: YouTube 链接 → unknown（不解析不假装能播）', () => {
  assert.equal(normalizeVideoInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ').type, 'unknown');
});

test('normalizeVideoInput: 非法输入返回 null（表驱动）', () => {
  const cases = ['', '   ', '不是链接', 'ftp://example.com/v.mp4', 'BV1GJ411x7h'];
  for (const c of cases) assert.equal(normalizeVideoInput(c), null, `expect null for ${JSON.stringify(c)}`);
});

test('normalizeVideoInput: 合法 http 但无视频语义 → unknown（不是 null）', () => {
  // https://example.com/ 是合法 URL，只是没有可播的路径——应报 unknown 让上层给友好错误
  assert.deepEqual(normalizeVideoInput('https://example.com/'), { type: 'unknown' });
});

// ── buildPlayback：播放策略 ───────────────────────────────────────────

test('buildPlayback: mp4/webm/mov/mkv → native 直链', () => {
  const p = buildPlayback({ type: 'file', url: 'https://example.com/v.mp4', format: 'mp4' });
  assert.deepEqual(p, { mode: 'native', url: 'https://example.com/v.mp4', format: 'mp4' });
  const w = buildPlayback({ type: 'file', url: 'https://example.com/v.webm', format: 'webm' });
  assert.equal(w.mode, 'native');
});

test('buildPlayback: m3u8 → hls（hls.js 接管）', () => {
  const p = buildPlayback({ type: 'file', url: 'https://cdn.example.com/s.m3u8', format: 'hls' });
  assert.deepEqual(p, { mode: 'hls', url: 'https://cdn.example.com/s.m3u8', format: 'hls' });
});

test('buildPlayback: bilibili → iframe 官方嵌入（零媒体转发）', () => {
  const p = buildPlayback({ type: 'bilibili', bvid: 'BV1GJ411x7h7', page: 2 });
  assert.equal(p.mode, 'iframe');
  assert.match(p.url, /player\.bilibili\.com\/player\.html\?bvid=BV1GJ411x7h7&page=2/);
  const byAvid = buildPlayback({ type: 'bilibili', avid: 170001, page: 1 });
  assert.match(byAvid.url, /aid=170001/);
});

test('buildPlayback: unknown → error 策略（不猜）', () => {
  assert.deepEqual(buildPlayback({ type: 'unknown' }), { mode: 'error', reason: 'unsupported' });
  assert.deepEqual(buildPlayback(null), { mode: 'error', reason: 'unsupported' });
});

// ── probeVideoUrl：直链可用性探测（mock fetch） ──────────────────────

test('probeVideoUrl: HEAD 200/206 → ok:true', async () => {
  const orig = globalThis.fetch;
  let method = '';
  globalThis.fetch = async (_url, init) => { method = init?.method ?? 'GET'; return { ok: true, status: 200 }; };
  try {
    const r = await probeVideoUrl('https://example.com/v.mp4');
    assert.equal(r.ok, true);
    assert.equal(method, 'HEAD');
  } finally { globalThis.fetch = orig; }
});

test('probeVideoUrl: HEAD 403/405/501 → 降级 GET 再试', async () => {
  const orig = globalThis.fetch;
  const methods = [];
  globalThis.fetch = async (_url, init) => {
    methods.push(init?.method ?? 'GET');
    if ((init?.method ?? 'GET') === 'HEAD') return { ok: false, status: 403 };
    return { ok: true, status: 200 };
  };
  try {
    const r = await probeVideoUrl('https://example.com/v.mp4');
    assert.equal(r.ok, true);
    assert.deepEqual(methods, ['HEAD', 'GET']);
  } finally { globalThis.fetch = orig; }
});

test('probeVideoUrl: HEAD/GET 都失败 → ok:false + 原因', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  try {
    const r = await probeVideoUrl('https://example.com/404.mp4');
    assert.equal(r.ok, false);
    assert.match(r.reason ?? '', /404/);
  } finally { globalThis.fetch = orig; }
});

test('probeVideoUrl: 网络异常 → ok:false（不抛出）', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
  try {
    const r = await probeVideoUrl('https://example.com/v.mp4');
    assert.equal(r.ok, false);
    assert.match(r.reason ?? '', /ECONNREFUSED/);
  } finally { globalThis.fetch = orig; }
});

// ── 工具注册与 invoke ────────────────────────────────────────────────

function makeRegistry() {
  const tools = [];
  return { tools, registerTool(t) { tools.push(t); } };
}

test('createServerPart: 注册 video_play 工具，descriptor/noApproval/invoke 齐全', () => {
  const registry = makeRegistry();
  createServerPart({ registry });
  const t = registry.tools.find((x) => x.name === 'video_play');
  assert.ok(t, '缺 video_play 工具');
  assert.equal(t.descriptor.type, 'function');
  assert.equal(t.descriptor.function.name, 'video_play');
  assert.ok(t.descriptor.function.description);
  assert.ok(t.descriptor.function.parameters);
  assert.equal(t.noApproval, true, '只读播放，免审批');
  assert.equal(typeof t.invoke, 'function');
});

test('video_play invoke: bilibili 链接 → embedUrl 产物（rendererType=video-player）', async () => {
  const registry = makeRegistry();
  createServerPart({ registry });
  const tool = registry.tools.find((x) => x.name === 'video_play');
  const events = [];
  const host = { emit: (_run, type, payload) => events.push({ type, payload }) };
  const r = await tool.invoke({
    args: { url: 'https://www.bilibili.com/video/BV1GJ411x7h7?p=2' },
    run: { sessionId: 's1', assistantId: 'm1' },
    call: { id: 'c1' },
    host,
  });
  assert.equal(r.ok, true);
  assert.equal(events.length, 1);
  const ev = events[0];
  assert.equal(ev.type, 'artifact.created');
  assert.equal(ev.payload.sessionId, 's1');
  assert.equal(ev.payload.messageId, 'm1');
  assert.equal(ev.payload.callId, 'c1');
  assert.equal(ev.payload.rendererType, 'video-player');
  assert.equal(ev.payload.data.playback.mode, 'iframe');
  assert.match(ev.payload.data.playback.url, /bvid=BV1GJ411x7h7&page=2/);
  assert.match(r.stdout, /BV1GJ411x7h7/);
});

test('video_play invoke: 直链探测通过 → native/hls 产物', async () => {
  const registry = makeRegistry();
  createServerPart({ registry });
  const tool = registry.tools.find((x) => x.name === 'video_play');
  const events = [];
  const host = { emit: (_run, type, payload) => events.push({ type, payload }) };
  const orig = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200 });
  try {
    const r = await tool.invoke({
      args: { url: 'https://example.com/movie.mp4' },
      run: { sessionId: 's1', assistantId: 'm1' },
      call: { id: 'c1' },
      host,
    });
    assert.equal(r.ok, true);
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.rendererType, 'video-player');
    assert.equal(events[0].payload.data.playback.mode, 'native');
    assert.equal(events[0].payload.data.playback.url, 'https://example.com/movie.mp4');
  } finally { globalThis.fetch = orig; }
});

test('video_play invoke: 直链 404 → ok:false，不发产物', async () => {
  const registry = makeRegistry();
  createServerPart({ registry });
  const tool = registry.tools.find((x) => x.name === 'video_play');
  const events = [];
  const host = { emit: (_run, type, payload) => events.push({ type, payload }) };
  const orig = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  try {
    const r = await tool.invoke({
      args: { url: 'https://example.com/404.mp4' },
      run: { sessionId: 's1', assistantId: 'm1' },
      call: { id: 'c1' },
      host,
    });
    assert.equal(r.ok, false);
    assert.ok(r.stderr);
    assert.equal(events.length, 0);
  } finally { globalThis.fetch = orig; }
});

test('video_play invoke: 无法识别的输入 → ok:false', async () => {
  const registry = makeRegistry();
  createServerPart({ registry });
  const tool = registry.tools.find((x) => x.name === 'video_play');
  const host = { emit: () => {} };
  const r = await tool.invoke({
    args: { url: 'https://www.youtube.com/watch?v=x' },
    run: { sessionId: 's1', assistantId: 'm1' },
    call: { id: 'c1' },
    host,
  });
  assert.equal(r.ok, false);
  assert.match(r.stderr, /无法识别|不支持|unknown/i);
});

// ── HTTP 端点：GET /api/video/resolve ────────────────────────────────

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    chunks: [],
    writeHead(c, h) { this.statusCode = c; this.headers = h ?? {}; },
    end(b) { if (b) this.chunks.push(String(b)); },
    json() { return JSON.parse(this.chunks.join('') || '{}'); },
  };
}

test('GET /api/video/resolve: mp4 直链 → 200 + playback(native)', async () => {
  const part = createServerPart({ getSession: () => ({ user: 'root' }) });
  const orig = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200 });
  try {
    const res = makeRes();
    await part({ method: 'GET', url: '/api/video/resolve?url=https%3A%2F%2Fexample.com%2Fv.mp4', headers: {} }, res, () => { throw new Error('should not next'); });
    assert.equal(res.statusCode, 200);
    const j = res.json();
    assert.equal(j.ok, true);
    assert.equal(j.playback.mode, 'native');
    assert.equal(j.input.type, 'file');
  } finally { globalThis.fetch = orig; }
});

test('GET /api/video/resolve: B站链接 → 200 + playback(iframe)', async () => {
  const part = createServerPart({ getSession: () => ({ user: 'root' }) });
  const res = makeRes();
  await part({ method: 'GET', url: '/api/video/resolve?url=BV1GJ411x7h7', headers: {} }, res, () => { throw new Error('should not next'); });
  assert.equal(res.statusCode, 200);
  const j = res.json();
  assert.equal(j.playback.mode, 'iframe');
  assert.match(j.playback.url, /player\.bilibili\.com/);
});

test('GET /api/video/resolve: 缺 url → 400', async () => {
  const part = createServerPart({ getSession: () => ({ user: 'root' }) });
  const res = makeRes();
  await part({ method: 'GET', url: '/api/video/resolve', headers: {} }, res, () => { throw new Error('should not next'); });
  assert.equal(res.statusCode, 400);
});

test('GET /api/video/resolve: 直链探测 404 → 404 + ok:false', async () => {
  const part = createServerPart({ getSession: () => ({ user: 'root' }) });
  const orig = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  try {
    const res = makeRes();
    await part({ method: 'GET', url: '/api/video/resolve?url=https%3A%2F%2Fexample.com%2F404.mp4', headers: {} }, res, () => { throw new Error('should not next'); });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().ok, false);
  } finally { globalThis.fetch = orig; }
});

test('非 /api/video/ 路径 → next() 放行', async () => {
  const part = createServerPart({});
  const res = makeRes();
  let nexted = false;
  await part({ method: 'GET', url: '/api/other', headers: {} }, res, () => { nexted = true; });
  assert.equal(nexted, true);
});

test('GET /api/video/resolve: 未登录 → 401', async () => {
  const part = createServerPart({ getSession: () => null });
  const res = makeRes();
  await part({ method: 'GET', url: '/api/video/resolve?url=https%3A%2F%2Fexample.com%2Fv.mp4', headers: {} }, res, () => { throw new Error('should not next'); });
  assert.equal(res.statusCode, 401);
});
