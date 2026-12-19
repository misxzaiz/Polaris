/**
 * 回归契约测试（2026-11-27 故障锁定）：
 * 9c95019 重构 engineTurn 时误删 `model: run.model`，real-engine 的 runTurn
 * 收到 model=undefined，第一行 `model.activeModel` 直接抛
 * "Cannot read properties of undefined (reading 'activeModel')"——
 * 所有走 real 引擎的会话第一帧就 stream.error（codebuddy 引擎因
 * `model?.activeModel ?? 默认值` 的可选链侥幸存活，故障看起来"时有时无"）。
 *
 * 契约：agent-runner 的 engineTurn 必须把 run.model 显式透传给引擎适配器。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createServerPart } from '../plugins/real-engine/server.mjs';

const read = (p) => readFileSync(p, 'utf8');
const loopSrc = read('plugins/agent-runner/server.mjs');
const engineSrc = read('plugins/real-engine/server.mjs');

test('agent-runner：engineTurn 必须向引擎适配器透传 model（run.model）', () => {
  // runTurn 调用必须以 model: run.model 开头（args 里没有 model，不传即 undefined）
  assert.match(
    loopSrc,
    /run\.engine\.runTurn\(\{\s*\n?\s*model: run\.model,/,
    'engineTurn 必须显式传 model: run.model（缺失会让 real-engine 收到 undefined）',
  );
});

test('real-engine：runTurn 的 model 消费方保持无防御（契约依赖 runner 传参）', () => {
  // 引擎侧按契约直接读 model.activeModel（不做可选链兜底）：错误必须 fail-fast
  // 在 runner 的传参契约上，而不是被 `model?.activeModel ?? ''` 掩盖成空模型请求。
  assert.match(engineSrc, /model: model\.activeModel/, 'runTurn 请求体必须直接读 model.activeModel');
});

test('real-engine：token 能力参数必须按会话所选模型取（非 provider.activeModel）', async () => {
  // 2026-11-30 故障：会话选 sensenova-6.8-flash-lite（上限 64000），provider.activeModel
  // 却是 glm-5.3（131072）。buildCapabilityParams 误用后者 → max_tokens=131072 被上游拒
  // （field MaxTokens invalid, should be in [1, 65536]）。真实起本地 mock 上游验证请求体。
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const provider = {
      id: 'p1', name: 'mock', apiKey: 'k', enabled: true,
      baseURL: `http://127.0.0.1:${port}/v1`,
      activeModel: 'provider-default',
      models: [
        { id: 'provider-default', capabilities: { maxInputTokens: 1000000, maxOutputTokens: 131072, effort: 'low' } },
        { id: 'session-chosen', capabilities: { maxInputTokens: 200000, maxOutputTokens: 64000, effort: 'high' } },
      ],
    };
    const store = { list: () => [provider], getActive: () => provider };
    let adapter;
    createServerPart({ store, registry: { registerEngine: (a) => { adapter = a; } } });
    const model = adapter.resolveModel({ providerId: 'p1', modelId: 'session-chosen' });
    assert.equal(model.activeModel, 'session-chosen', '会话所选模型应被解析');
    await adapter.runTurn({ model, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(seen.length, 1, '上游应收到 1 次请求');
    assert.equal(seen[0].model, 'session-chosen');
    assert.equal(seen[0].max_tokens, 64000, 'max_tokens 必须取所选模型的 maxOutputTokens');
    assert.equal(seen[0].reasoning_effort, 'high', 'reasoning_effort 必须取所选模型的 effort');
    assert.equal(adapter.contextWindow(model), 200000, 'contextWindow 必须取所选模型的 maxInputTokens');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
