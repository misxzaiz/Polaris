import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ATTACHMENTS,
  DEFAULT_MAP,
  DEFAULT_RUNTIME,
  DEFAULT_TIMEOUTS,
  DEFAULT_UI,
  effectiveProtocol,
  normalizeSettings,
  resolveActiveModel,
  toModelConfig,
} from '../src/core/settings.ts';
import { inferModelCapabilities, parseTokenCount } from '../src/core/model-catalog.ts';
import { estimateContextUsage } from '../src/core/sessions.ts';

test('多模型与单模型能力：同一供应商配多个不同能力模型，协议与思考参数准确映射', () => {
  const s = normalizeSettings({
    providers: [
      {
        id: 'p_multi',
        name: '统一中转',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-test',
        protocol: 'openai',
        headers: { 'X-Custom-Client': 'polaris-phone' },
        activeModel: 'gpt-4o',
        modelConfigs: [
          {
            id: 'gpt-4o',
            label: '主力视觉',
            capabilities: { vision: true, tools: true, thinking: false, maxInputTokens: 128000, maxOutputTokens: 16384, temperature: 0.3 },
          },
          {
            id: 'claude-sonnet-4',
            protocol: 'anthropic',
            capabilities: { vision: true, tools: true, thinking: true, canDisableThinking: true, effort: 'medium', maxInputTokens: 200000, maxOutputTokens: 16384 },
          },
          {
            id: 'tiny-local',
            capabilities: { vision: false, tools: false, thinking: false, maxInputTokens: 8192, maxOutputTokens: 2048 },
          },
        ],
      },
    ],
    activeProvider: 'p_multi',
  });

  const p = s.providers[0];
  assert.equal(p.modelConfigs.length, 3);
  assert.deepEqual(p.models, ['gpt-4o', 'claude-sonnet-4', 'tiny-local']);
  assert.equal(p.headers['X-Custom-Client'], 'polaris-phone');

  // 默认解析为 gpt-4o
  const r1 = resolveActiveModel(s);
  assert.equal(r1.model.id, 'gpt-4o');
  assert.equal(r1.model.capabilities.vision, true);
  assert.equal(effectiveProtocol(r1.provider, r1.model), 'openai');
  const cfg1 = toModelConfig(r1.provider, r1.model, r1.effort);
  assert.equal(cfg1.temperature, 0.3);
  assert.equal(cfg1.maxTokens, 16384);
  assert.equal(cfg1.headers['X-Custom-Client'], 'polaris-phone');

  // 会话级锁切到同一供应商的 claude-sonnet-4（协议覆盖为 anthropic + 自动拼 thinking.budget_tokens）
  const r2 = resolveActiveModel(s, { providerId: 'p_multi', modelId: 'claude-sonnet-4', effort: 'high' });
  assert.equal(r2.model.id, 'claude-sonnet-4');
  assert.equal(effectiveProtocol(r2.provider, r2.model), 'anthropic');
  const cfg2 = toModelConfig(r2.provider, r2.model, r2.effort);
  assert.deepEqual(cfg2.extraBody.thinking, { type: 'enabled', budget_tokens: 16384 });

  // 关闭思考
  const cfg2Off = toModelConfig(r2.provider, r2.model, 'off');
  assert.deepEqual(cfg2Off.extraBody.thinking, { type: 'disabled' });

  // 切到 tiny-local（不支持工具和看图）
  const r3 = resolveActiveModel(s, { providerId: 'p_multi', modelId: 'tiny-local' });
  assert.equal(r3.model.capabilities.tools, false);
  assert.equal(r3.model.capabilities.vision, false);
  assert.equal(r3.model.capabilities.maxInputTokens, 8192);
});

test('模型目录推断与 token 解析', () => {
  assert.equal(parseTokenCount('128k'), 128000);
  assert.equal(parseTokenCount('1m'), 1000000);
  assert.equal(parseTokenCount('200,000'), 200000);
  assert.equal(parseTokenCount('bad'), undefined);

  const claude = inferModelCapabilities('claude-sonnet-4-20250514');
  assert.equal(claude.vision, true);
  assert.equal(claude.thinking, true);
  assert.equal(claude.maxInputTokens, 200000);

  const r1 = inferModelCapabilities('deepseek-r1');
  assert.equal(r1.thinking, true);
  assert.equal(r1.vision, false);
});

test('全量魔法值配置化：runtime / timeouts / attachments / map / ui 缺省与钳制', () => {
  const def = normalizeSettings(null);
  assert.deepEqual(def.runtime, DEFAULT_RUNTIME);
  assert.deepEqual(def.timeouts, DEFAULT_TIMEOUTS);
  assert.deepEqual(def.attachments, DEFAULT_ATTACHMENTS);
  assert.deepEqual(def.map, DEFAULT_MAP);
  assert.deepEqual(def.ui, DEFAULT_UI);
  assert.equal(def.autonomyMode, 'balanced');

  const clamped = normalizeSettings({
    autonomyMode: 'yolo',
    runtime: { longRunMinSteps: 999, streamFlushMs: 1, imageTurns: -5 },
    attachments: { maxImageSide: 99999, imageQuality: 5 },
    map: { provider: 'osm', defaultZoom: 99, transitCity: '深圳' },
    ui: { composerMinPx: 10, maxArtifacts: 9999 },
  });
  assert.equal(clamped.autonomyMode, 'yolo');
  assert.equal(clamped.runtime.longRunMinSteps, 120);
  assert.equal(clamped.runtime.streamFlushMs, 16);
  assert.equal(clamped.runtime.imageTurns, 0);
  assert.equal(clamped.attachments.maxImageSide, 4096);
  assert.equal(clamped.attachments.imageQuality, 1);
  assert.equal(clamped.map.provider, 'osm');
  assert.equal(clamped.map.defaultZoom, 19);
  assert.equal(clamped.map.transitCity, '深圳');
  assert.equal(clamped.ui.composerMinPx, 44);
  assert.equal(clamped.ui.maxArtifacts, 500);
});

test('estimateContextUsage：优先使用服务端精确 promptTokens，再叠加增量估算', () => {
  const est = estimateContextUsage([
    { id: '1', role: 'user', at: 1, content: '你好' },
    { id: '2', role: 'assistant', at: 2, content: '你好！', usage: { promptTokens: 500, completionTokens: 20, cacheReadTokens: 300 } },
  ]);
  assert.equal(est.exact, true);
  assert.equal(est.tokens, 520);
  assert.equal(est.cacheReadTokens, 300);

  const est2 = estimateContextUsage([
    { id: '1', role: 'user', at: 1, content: '你好' },
    { id: '2', role: 'assistant', at: 2, content: '你好！', usage: { promptTokens: 500, completionTokens: 20 } },
    { id: '3', role: 'user', at: 3, content: '继续聊聊今天天气' },
  ]);
  assert.equal(est2.exact, false);
  assert.ok(est2.tokens > 520);
});
