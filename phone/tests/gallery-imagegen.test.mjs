import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { buildGalleryPrompt, extractNovelScenes, splitTextChunks } from '../src/core/gallery.ts';
import { generateImages, imagesEndpointUrl } from '../src/core/image-gen.ts';
import { inferModelKind } from '../src/core/model-catalog.ts';
import { MemoryRepo } from '../src/core/sessions.ts';
import { normalizeSettings, resolveImageGenConfig } from '../src/core/settings.ts';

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

const TINY_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwyBNAMDAwMABksD/3yXd3EAAAAASUVORK5CYII=';

test('画图模型识别与端点解析', () => {
  assert.equal(inferModelKind('dall-e-3'), 'image');
  assert.equal(inferModelKind('cogview-4'), 'image');
  assert.equal(inferModelKind('flux-schnell'), 'image');
  assert.equal(inferModelKind('openai/gpt-image-1'), 'image');
  assert.equal(inferModelKind('grok-imagine-image'), 'image');
  assert.equal(inferModelKind('gpt-4o'), 'chat');
  assert.equal(imagesEndpointUrl('https://api.example.com/v1'), 'https://api.example.com/v1/images/generations');
  assert.equal(imagesEndpointUrl('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1/images/generations');
  assert.equal(imagesEndpointUrl('https://api.example.com/v1/messages'), 'https://api.example.com/v1/images/generations');
  assert.equal(imagesEndpointUrl('https://api.example.com/v1/responses'), 'https://api.example.com/v1/images/generations');
});

test('画廊纯函数：模板插值、文本分片与小说场景抽取', () => {
  assert.equal(buildGalleryPrompt('电影光线，{scene}', '海边日落'), '电影光线，海边日落');
  assert.equal(buildGalleryPrompt('赛博朋克', '雨夜霓虹'), '赛博朋克，雨夜霓虹');
  assert.deepEqual(extractNovelScenes('正文 [[场景图:古城夕阳]] 后面 [[场景图:客栈灯笼]]'), ['古城夕阳', '客栈灯笼']);
  assert.equal(splitTextChunks('a'.repeat(600), 200, 6).length, 3);
});

test('generateImages：直连 /images/generations 支持 b64_json、url 回落与形象图参考图生图', async () => {
  const seenBodies = [];
  const fakeRelay = async (req) => {
    if (req.url.endsWith('/images/generations')) {
      const b = JSON.parse(req.body);
      seenBodies.push(b);
      if (b.prompt.includes('url模式')) {
        return new Response(JSON.stringify({ data: [{ url: 'https://cdn.test/out.png' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [{ b64_json: TINY_B64, revised_prompt: 'refined' }] }), { status: 200 });
    }
    return new Response(Buffer.from(TINY_B64, 'base64'), { status: 200, headers: { 'content-type': 'image/png' } });
  };

  const r1 = await generateImages(
    { baseUrl: 'https://img.test/v1', apiKey: 'sk-img', model: 'cogview-4' },
    fakeRelay,
    { prompt: '霓虹雨夜', referenceImage: `data:image/png;base64,${TINY_B64}` },
  );
  assert.equal(r1.length, 1);
  assert.ok(r1[0].dataUrl.startsWith('data:image/png;base64,'));
  assert.ok(seenBodies[0].reference_image.startsWith('data:image/png;base64,'));
  assert.equal(seenBodies[0].image, undefined, '默认 refImageField=reference_image 不应发 image 字段以免中转网关切错端点');

  await generateImages(
    { baseUrl: 'https://img.test/v1', apiKey: 'sk-img', model: 'gpt-image-1', refImageField: 'image' },
    fakeRelay,
    { prompt: '仅image', referenceImage: `data:image/png;base64,${TINY_B64}` },
  );
  assert.ok(seenBodies[1].image.startsWith('data:image/png;base64,'));
  assert.equal(seenBodies[1].reference_image, undefined);

  await generateImages(
    { baseUrl: 'https://img.test/v1', apiKey: 'sk-img', model: 'gpt-image-1', refImageField: 'both' },
    fakeRelay,
    { prompt: '双字段', referenceImage: `data:image/png;base64,${TINY_B64}` },
  );
  assert.ok(seenBodies[2].image.startsWith('data:image/png;base64,'));
  assert.ok(seenBodies[2].reference_image.startsWith('data:image/png;base64,'));

  const r2 = await generateImages({ baseUrl: 'https://img.test/v1', model: 'flux' }, fakeRelay, { prompt: 'url模式' });
  assert.equal(r2.length, 1);
  assert.ok(r2[0].dataUrl.startsWith('data:image/png;base64,'));

  // 归一化校验
  assert.equal(normalizeSettings({ galleryDock: { refImageField: 'image' } }).galleryDock.refImageField, 'image');
  assert.equal(normalizeSettings({ galleryDock: { refImageField: 'bogus' } }).galleryDock.refImageField, 'reference_image');
  assert.equal(normalizeSettings({ galleryDock: { floatWidth: 126 } }).galleryDock.floatWidth, 126);
  assert.equal(normalizeSettings({ galleryDock: { floatWidth: 50 } }).galleryDock.floatWidth, 126, 'floatWidth 不得小于 1 图最小宽度 126px');
  assert.equal(normalizeSettings({ galleryDock: { floatWidth: 999 } }).galleryDock.floatWidth, 420, 'floatWidth 上限钳制到 420px');
  assert.equal(normalizeSettings({ galleryDock: {} }).galleryDock.floatWidth, 240, '默认 2 图宽 240px');
});

test('纯手机本地画廊与 AI draw 工具：零电脑服务，自动选用供应商画图模型并带形象参考图入库', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  let lastImgBody = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/~native/device.info')) return new Response('nope', { status: 404 });
    if (u.includes('/images/generations')) {
      lastImgBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ data: [{ b64_json: TINY_B64 }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 200 });
  };

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    ctrl.updateSettings({
      providers: [
        {
          id: 'p1',
          name: '统一服务',
          baseUrl: 'https://api.mock.test/v1',
          apiKey: 'sk-1',
          activeModel: 'gpt-4o',
          modelConfigs: [
            { id: 'gpt-4o', kind: 'chat', capabilities: { vision: true, tools: true, thinking: false, canDisableThinking: false, effort: null, maxInputTokens: 128000, maxOutputTokens: 8192 } },
            { id: 'cogview-4', kind: 'image', capabilities: { vision: false, tools: false, thinking: false, canDisableThinking: false, effort: null, maxInputTokens: 4096, maxOutputTokens: 1024 } },
          ],
        },
      ],
      activeProvider: 'p1',
      galleryDock: { prompt: '水彩插画，{scene}', scenes: ['樱花地铁站'], usePersona: true, keep: 5 },
    });

    // 自动解析到供应商下的画图模型 cogview-4，完全不需要电脑服务
    const resolved = resolveImageGenConfig(ctrl.state.settings);
    assert.equal(resolved.model, 'cogview-4');
    assert.equal(resolved.baseUrl, 'https://api.mock.test/v1');

    await ctrl.galleryAddPersona('主角', `data:image/png;base64,${TINY_B64}`);
    const runRes = await ctrl.galleryRunOnce();
    assert.equal(runRes.ok, true);
    assert.equal(ctrl.state.galleryItems.length, 1);
    assert.equal(lastImgBody.model, 'cogview-4');
    assert.match(lastImgBody.prompt, /水彩插画，樱花地铁站/);
    assert.ok(lastImgBody.reference_image, '开启 usePersona 后应自动附带形象图');

    // AI draw 工具直接出图并展示内嵌图片卡
    const galCap = ctrl.state.caps.find((c) => c.id === 'gallery');
    const draw = galCap.tools.find((t) => t.name === 'draw');
    const out = await draw.run({ prompt: '清晨咖啡馆', addToGallery: true });
    assert.equal(out.card.kind, 'image');
    assert.equal(ctrl.state.galleryItems.length, 2);

    // 导出默认脱敏 imageApiKey
    ctrl.updateSettings({ galleryDock: { ...ctrl.state.settings.galleryDock, imageApiKey: 'sk-IMG-SECRET' } });
    const exported = JSON.parse(await ctrl.exportData(false));
    assert.equal(exported.settings.galleryDock.imageApiKey, '');
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});
