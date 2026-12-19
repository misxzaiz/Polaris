/** 翻译升级能力单测：默认偏好归一化、批量分段翻译、思考清洗、LRU 缓存、解析异常降级与网页分段。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TRANSLATE_CONFIG, normalizeSettings } from '../src/core/settings.ts';
import {
  clearTranslateCache,
  isLikelyTargetLang,
  parseNumberedTranslations,
  runTranslate,
  runTranslateBatch,
  splitReadableBlocks,
  stripThinkingTags,
} from '../src/core/translate.ts';

function memKv() {
  const m = new Map();
  return {
    async get(k) { return m.get(k); },
    async set(k, v) { m.set(k, v); },
    async keys() { return [...m.keys()]; },
  };
}

test('settings.translate 默认偏好与坏值容错归一化', () => {
  const def = normalizeSettings({});
  assert.deepEqual(def.translate, DEFAULT_TRANSLATE_CONFIG);

  const custom = normalizeSettings({
    translate: {
      defaultTarget: 'jp',
      engine: 'llm',
      providerId: 'p1',
      modelId: 'm-fast',
      pageMode: 'replace',
      selectionPopup: false,
      skipCode: false,
    },
  });
  assert.equal(custom.translate.defaultTarget, 'jp');
  assert.equal(custom.translate.engine, 'llm');
  assert.equal(custom.translate.modelId, 'm-fast');
  assert.equal(custom.translate.pageMode, 'replace');
  assert.equal(custom.translate.selectionPopup, false);
  assert.equal(custom.translate.skipCode, false);

  const bad = normalizeSettings({
    translate: { defaultTarget: 'xx_invalid', engine: 'other', pageMode: 'weird' },
  });
  assert.equal(bad.translate.defaultTarget, 'auto');
  assert.equal(bad.translate.engine, 'auto');
  assert.equal(bad.translate.pageMode, 'bilingual');
});

test('stripThinkingTags / isLikelyTargetLang / parseNumberedTranslations / splitReadableBlocks', () => {
  assert.equal(stripThinkingTags('<think>internal thought</think>\n你好世界'), '你好世界');
  assert.equal(isLikelyTargetLang('这是一段纯中文正文。', 'zh'), true);
  assert.equal(isLikelyTargetLang('Hello distributed world.', 'zh'), false);
  assert.equal(isLikelyTargetLang('Hello distributed world.', 'en'), true);

  const parsed = parseNumberedTranslations('<think>plan</think>\n<<<1>>>\n第一段\n<<<2>>>\n第二段', 2);
  assert.deepEqual(parsed, ['第一段', '第二段']);
  assert.equal(parseNumberedTranslations('<<<1>>>\n漏了第二段', 2), null);

  const blocks = splitReadableBlocks('短\nFirst readable paragraph here.\n\nSecond readable paragraph here.', 10);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].text, 'First readable paragraph here.');
});

test('runTranslate 遵循默认目标语言与引擎偏好，并支持 LRU 缓存', async () => {
  clearTranslateCache();
  let calls = 0;
  const deps = {
    kv: memKv(),
    relay: async () => new Response('{}'),
    aiComplete: async (prompt, system) => {
      calls += 1;
      assert.match(system, /日语/);
      return `<think>reasoning</think>こんにちは: ${prompt}`;
    },
    getDefaults: () => ({ defaultTarget: 'jp', engine: 'llm' }),
  };

  const r1 = await runTranslate(deps, { text: 'Hello Polaris' });
  assert.equal(r1.to, 'jp');
  assert.equal(r1.engine, 'llm');
  assert.equal(r1.dst, 'こんにちは: Hello Polaris');
  assert.equal(calls, 1);

  // 相同原文+目标语+引擎应命中缓存，不再调用上游模型
  const r2 = await runTranslate(deps, { text: 'Hello Polaris' });
  assert.equal(r2.dst, 'こんにちは: Hello Polaris');
  assert.equal(calls, 1);
});

test('runTranslateBatch 合批翻译、跳过同语种段落，并在批量格式异常时自动单段降级', async () => {
  clearTranslateCache();
  let batchCalls = 0;
  const seenBatches = [];
  const deps = {
    kv: memKv(),
    relay: async () => new Response('{}'),
    aiComplete: async (prompt) => {
      batchCalls += 1;
      if (prompt.includes('<<<1>>>')) {
        return '<think>hmm</think>\n<<<1>>>\n你好世界\n<<<2>>>\n极星助手';
      }
      return `单译:${prompt}`;
    },
    getDefaults: () => ({ defaultTarget: 'zh', engine: 'llm' }),
  };

  const res = await runTranslateBatch(
    deps,
    [
      { id: 'b1', text: 'Hello world' },
      { id: 'b2', text: '已经是纯中文段落，无需重复翻译。' },
      { id: 'b3', text: 'Polaris Assistant' },
    ],
    {
      to: 'zh',
      onBatchDone: (b) => seenBatches.push(b),
    },
  );
  assert.equal(batchCalls, 1, '两段英文应合并为一次批量调用');
  assert.equal(res.results.find((x) => x.id === 'b1')?.dst, '你好世界');
  assert.equal(res.results.find((x) => x.id === 'b2')?.skipped, true);
  assert.equal(res.results.find((x) => x.id === 'b3')?.dst, '极星助手');
  assert.ok(seenBatches.length >= 1);

  // 批量输出坏格式时自动退回逐段翻译
  clearTranslateCache();
  let fallbackCalls = 0;
  const badBatchDeps = {
    kv: memKv(),
    relay: async () => new Response('{}'),
    aiComplete: async (prompt) => {
      fallbackCalls += 1;
      if (prompt.includes('<<<1>>>')) return '不按编号胡乱输出';
      return `译(${prompt})`;
    },
  };
  const fb = await runTranslateBatch(
    badBatchDeps,
    [
      { id: 'x1', text: 'Alpha beta' },
      { id: 'x2', text: 'Gamma delta' },
    ],
    { to: 'zh' },
  );
  assert.equal(fallbackCalls, 3, '1 次失败合批 + 2 次单段降级');
  assert.equal(fb.results.find((x) => x.id === 'x1')?.dst, '译(Alpha beta)');
  assert.equal(fb.results.find((x) => x.id === 'x2')?.dst, '译(Gamma delta)');
});
