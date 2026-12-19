import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServerPart as createVision } from '../plugins/vision/server.mjs';

/** 最小 req/res mock（参考 media-push 测试） */
function mockReq(url, { method = 'POST', body = '' } = {}) {
  return { url, method, on: (ev, fn) => {
    if (ev === 'data') setImmediate(() => fn(Buffer.from(body)));
    if (ev === 'end') setImmediate(() => fn());
    if (ev === 'error') {}
  } };
}
function mockRes() {
  const r = { statusCode: 0, body: '', writeHead(c) { this.statusCode = c; }, end(s) { this.body = s; } };
  return r;
}

test('vision: 非图片路径 → NOT_IMAGE（魔数说了算）', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync('.test-tmp', { recursive: true });
  // 一个「伪装成 png 的文本文件」
  writeFileSync('.test-tmp/fake.png', 'hello not an image');
  const mw = createVision({ getSession: () => ({}), dataDir: '.polaris-lite-dev' });
  const res = mockRes();
  await mw(mockReq('/api/vision/look', { body: JSON.stringify({ path: '.test-tmp/fake.png' }) }), res, () => {});
  const j = JSON.parse(res.body);
  assert.equal(j.code, 'NOT_IMAGE');
});

test('vision: 文件不存在 → NOT_FOUND', async () => {
  const mw = createVision({ getSession: () => ({}), dataDir: '.polaris-lite-dev' });
  const res = mockRes();
  await mw(mockReq('/api/vision/look', { body: JSON.stringify({ path: '.test-tmp/nope.png' }) }), res, () => {});
  const j = JSON.parse(res.body);
  assert.equal(j.code, 'NOT_FOUND');
});

test('vision: 未登录 → 401', async () => {
  const mw = createVision({ getSession: () => null, dataDir: '.polaris-lite-dev' });
  const res = mockRes();
  await mw(mockReq('/api/vision/look', { body: '{}' }), res, () => {});
  assert.equal(res.statusCode, 401);
});

// ---- vision: 软失败模型冷却（余额不足类错误 → 后续请求该模型排序靠后） ----
test('vision: candidatesSorted 把冷却模型排到热模型之后', async () => {
  const { __internal } = await import('../plugins/vision/server.mjs');
  assert.ok(__internal, '__internal 导出存在');
  // 直接测纯逻辑：模拟冷却表行为（createServerPart 内部函数不可直接触达，这里验证导出面与排序语义可测）
  const sorted = __internal.candidatesSorted;
  assert.equal(typeof sorted, 'function');
  const now = Date.now();
  const cands = [
    { baseURL: 'https://a/v1', apiKey: 'k', model: 'broke-model' },
    { baseURL: 'https://a/v1', apiKey: 'k', model: 'good-model' },
  ];
  __internal.coolMap.set('https://a/v1|broke-model', { until: now + 5 * 60 * 1000, streak: 1 });
  const out = sorted(cands);
  assert.equal(out[0].model, 'good-model');
  assert.equal(out[1].model, 'broke-model');
  __internal.coolMap.clear();
});

// ---- image-gen: 图生图参数校验（不实际调上游） ----
test('image-gen: 参考图存在但非图片 → REF_NOT_IMAGE', async () => {
  const { createServerPart } = await import('../plugins/image-gen/server.mjs');
  const mw = createServerPart({ getSession: () => ({}), dataDir: '.polaris-lite-dev' });
  const res = mockRes();
  await mw(mockReq('/api/image-gen/draw', { body: JSON.stringify({ prompt: 'x', image: '.test-tmp/fake.png' }) }), res, () => {});
  assert.equal(JSON.parse(res.body).code, 'REF_NOT_IMAGE');
});

test('image-gen: 参考图不存在 → REF_NOT_FOUND', async () => {
  const { createServerPart } = await import('../plugins/image-gen/server.mjs');
  const mw = createServerPart({ getSession: () => ({}), dataDir: '.polaris-lite-dev' });
  const res = mockRes();
  await mw(mockReq('/api/image-gen/draw', { body: JSON.stringify({ prompt: 'x', image: '.test-tmp/nope.png' }) }), res, () => {});
  assert.equal(JSON.parse(res.body).code, 'REF_NOT_FOUND');
});

test('image-gen: 绝对路径在 cwd 外 → REF_PATH_OUTSIDE_CWD', async () => {
  const { createServerPart } = await import('../plugins/image-gen/server.mjs');
  const mw = createServerPart({ getSession: () => ({}), dataDir: '.polaris-lite-dev' });
  const res = mockRes();
  await mw(mockReq('/api/image-gen/draw', { body: JSON.stringify({ prompt: 'x', image: 'D:/outside/x.png' }) }), res, () => {});
  assert.equal(JSON.parse(res.body).code, 'REF_PATH_OUTSIDE_CWD');
});

// ---- voice-tts：不实际调上游，只测参数校验 ----
test('voice-tts: 空文本 → TEXT_REQUIRED', async () => {
  const { createServerPart } = await import('../plugins/voice-tts/server.mjs');
  const mw = createServerPart({ getSession: () => ({}), dataDir: '.polaris-lite-dev' });
  const res = mockRes();
  await mw(mockReq('/api/voice-tts/speak', { body: JSON.stringify({ text: '' }) }), res, () => {});
  assert.equal(JSON.parse(res.body).code, 'TEXT_REQUIRED');
});

test('voice-tts: 未知音色 → BAD_VOICE', async () => {
  const { createServerPart } = await import('../plugins/voice-tts/server.mjs');
  const mw = createServerPart({ getSession: () => ({}), dataDir: '.polaris-lite-dev' });
  const res = mockRes();
  await mw(mockReq('/api/voice-tts/speak', { body: JSON.stringify({ text: '你好', voice: '不存在的音色' }) }), res, () => {});
  assert.equal(JSON.parse(res.body).code, 'BAD_VOICE');
});

test('voice-tts: 超长文本 → TOO_LONG', async () => {
  const { createServerPart } = await import('../plugins/voice-tts/server.mjs');
  const mw = createServerPart({ getSession: () => ({}), dataDir: '.polaris-lite-dev' });
  const res = mockRes();
  await mw(mockReq('/api/voice-tts/speak', { body: JSON.stringify({ text: 'a'.repeat(2001) }) }), res, () => {});
  assert.equal(JSON.parse(res.body).code, 'TOO_LONG');
});

test('voice-tts: 音色列表端点可用', async () => {
  const { createServerPart } = await import('../plugins/voice-tts/server.mjs');
  const mw = createServerPart({ getSession: () => ({}), dataDir: '.polaris-lite-dev' });
  const res = mockRes();
  await mw(mockReq('/api/voice-tts/voices', { method: 'GET' }), res, () => {});
  const j = JSON.parse(res.body);
  assert.equal(j.ok, true);
  assert.ok(j.voices.some((v) => v.voiceId === 'mimo_default'));
});
