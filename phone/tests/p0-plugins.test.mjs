import test from 'node:test';
import assert from 'node:assert/strict';
import { md5Hex, detectTargetLang, buildTranslateTool } from '../src/core/translate.ts';
import { recordTokenUsage, loadMonthTokenSummary } from '../src/core/token-ledger.ts';
import { buildSuggestionsTool, loadSuggestionPool } from '../src/core/suggestions.ts';

function makeMemKv() {
  const m = new Map();
  return {
    get: async (k) => m.get(k),
    set: async (k, v) => { m.set(k, v); },
    keys: async () => [...m.keys()],
  };
}

test('translate：纯 JS MD5 标准向量、方向检测、大模型直译与百度 API 双模式', async () => {
  // RFC 1321 标准向量
  assert.equal(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(detectTargetLang('今天天气真不错'), 'en');
  assert.equal(detectTargetLang('Hello world'), 'zh');

  const kv = makeMemKv();
  const tool = buildTranslateTool({
    kv,
    relay: async (req) => {
      assert.ok(req.url.includes('fanyi-api.baidu.com'));
      return new Response(JSON.stringify({ trans_result: [{ dst: 'Baidu Hello' }] }), { status: 200 });
    },
    aiComplete: async (prompt) => `LLM:${prompt}`,
  });

  // 未配百度 Key → 自动走大模型直译
  const r1 = await tool.run({ text: '你好' });
  assert.equal(typeof r1, 'object');
  assert.equal(r1.text, 'LLM:你好');

  // 配了百度 Key → 自动切百度翻译并落历史
  await kv.set('baiduConfig', { appId: '20260001', secretKey: 'sec123' });
  const r2 = await tool.run({ text: '你好', to: 'en' });
  assert.equal(r2.text, 'Baidu Hello');
  const hist = await kv.get('history');
  assert.equal(hist.length, 2);
});

test('token-ledger：按日桶聚合模型 Token 用量与缓存命中率', async () => {
  const kv = makeMemKv();
  const ts = new Date(2026, 11, 16, 10, 0, 0).getTime();
  await recordTokenUsage(kv, { at: ts, inputTokens: 1000, outputTokens: 200, cachedTokens: 600, durationMs: 1200, tps: 16, model: 'auto' });
  await recordTokenUsage(kv, { at: ts + 60_000, inputTokens: 1000, outputTokens: 300, cachedTokens: 400, durationMs: 1500, tps: 20, model: 'claude-4' });

  const sum = await loadMonthTokenSummary(kv, '2026-12');
  assert.equal(sum.calls, 2);
  assert.equal(sum.inputTokens, 2000);
  assert.equal(sum.outputTokens, 500);
  assert.equal(sum.cachedTokens, 1000);
  assert.equal(sum.cacheHitRate, 50);
  assert.equal(sum.models.length, 2);
});

test('suggestions：开场建议池增删改查工具闭环', async () => {
  const kv = makeMemKv();
  const tool = buildSuggestionsTool(kv);
  const initPool = await loadSuggestionPool(kv);
  assert.ok(initPool.length >= 5);

  const addOut = await tool.run({ action: 'add', text: '帮我查今天深圳天气', category: '出行' });
  assert.ok(String(addOut).includes('已添加'));
  const after = await loadSuggestionPool(kv);
  assert.equal(after[0].text, '帮我查今天深圳天气');

  await tool.run({ action: 'toggle', id: after[0].id });
  assert.equal((await loadSuggestionPool(kv))[0].enabled, false);

  await tool.run({ action: 'remove', id: after[0].id });
  assert.equal((await loadSuggestionPool(kv)).length, initPool.length);
});
