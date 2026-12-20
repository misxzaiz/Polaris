import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_FAILOVER_STATUS_CODES,
  activeProvider,
  newProvider,
  normalizeFailoverStatusCodes,
  normalizeSettings,
  resolveActiveModel,
  resolveImageGenConfig,
  resolvePrimaryKey,
  toModelConfig,
} from '../src/core/settings.ts';
import {
  ProviderKeyPool,
  cooldownDurationMs,
  maskApiKeyPreview,
  planKeyCandidates,
  runWithKeyFailover,
} from '../src/core/provider-keys.ts';
import { ModelError, chat as chatOpenai } from '../src/core/providers/openai.ts';
import { sanitizeSettingsForAi } from '../src/core/self-ops.ts';

function makeMultiKeyProvider(overrides = {}) {
  return newProvider({
    id: 'p_multi',
    name: '多 Key 供应商',
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-4o-mini',
    apiKeys: [
      { id: 'k1', label: '主号', key: 'sk-key-1111111111', enabled: true },
      { id: 'k2', label: '备用1', key: 'sk-key-2222222222', enabled: true },
      { id: 'k3', label: '备用2', key: 'sk-key-3333333333', enabled: true },
    ],
    activeKeyId: 'k1',
    keyFailover: { enabled: true, statusCodes: [401, 402, 403, 429, 500, 502, 503] },
    ...overrides,
  });
}

test('归一化：旧版单 apiKey 无损迁移为 apiKeys，本地无 Key 模型保持空池', () => {
  const s = normalizeSettings({
    providers: [
      { id: 'p_legacy', name: '旧版', baseUrl: 'https://a.test/v1', apiKey: 'sk-legacy-abc', model: 'm1' },
      { id: 'p_ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: 'llama3' },
    ],
    activeProvider: 'p_legacy',
  });

  const legacy = s.providers[0];
  assert.equal(legacy.apiKeys.length, 1);
  assert.equal(legacy.apiKeys[0].key, 'sk-legacy-abc');
  assert.equal(legacy.apiKeys[0].enabled, true);
  assert.equal(legacy.activeKeyId, legacy.apiKeys[0].id);
  assert.equal(legacy.apiKey, 'sk-legacy-abc');
  assert.equal(legacy.keyFailover.enabled, true);
  assert.deepEqual(legacy.keyFailover.statusCodes, [...DEFAULT_FAILOVER_STATUS_CODES]);

  const ollama = s.providers[1];
  assert.equal(ollama.apiKeys.length, 0);
  assert.equal(ollama.apiKey, '');
  assert.equal(resolvePrimaryKey(ollama), null);
});

test('归一化：statusCodes 清洗去重排序，且尊重用户显式清空 []', () => {
  assert.deepEqual(normalizeFailoverStatusCodes([503, '429', 429, 99, 600, 'abc', 401.5, 401]), [401, 429, 503]);

  const s = normalizeSettings({
    providers: [
      {
        id: 'p1',
        name: '自定义',
        baseUrl: 'https://a.test/v1',
        model: 'm1',
        apiKey: 'sk-1',
        keyFailover: { enabled: true, statusCodes: [] },
      },
    ],
  });
  assert.deepEqual(s.providers[0].keyFailover.statusCodes, []);
});

test('三层手动关①：停用单条 Key 会跳过；全部 Key 关闭时抛出明确提示', async () => {
  const pool = new ProviderKeyPool();
  const p = makeMultiKeyProvider({
    apiKeys: [
      { id: 'k1', label: '主号', key: 'sk-1', enabled: false },
      { id: 'k2', label: '备用1', key: 'sk-2', enabled: true },
      { id: 'k3', label: '备用2', key: 'sk-3', enabled: false },
    ],
    activeKeyId: 'k1',
  });

  // 镜像 apiKey 应同步到首条启用的 k2
  assert.equal(p.apiKey, 'sk-2');
  const cands = planKeyCandidates(p, pool);
  assert.deepEqual(
    cands.map((c) => c.id),
    ['k2'],
  );

  const pAllOff = makeMultiKeyProvider({
    apiKeys: [
      { id: 'k1', label: '主号', key: 'sk-1', enabled: false },
      { id: 'k2', label: '备用1', key: 'sk-2', enabled: false },
    ],
  });
  await assert.rejects(
    () => runWithKeyFailover(pAllOff, async () => 'ok', { pool }),
    /均已手动关闭/,
  );
});

test('三层手动关②：关闭自动切换总开关后，命中 429 也不切换其他 Key', async () => {
  const pool = new ProviderKeyPool();
  const p = makeMultiKeyProvider({
    keyFailover: { enabled: false, statusCodes: [429, 401] },
  });

  const tried = [];
  await assert.rejects(
    () =>
      runWithKeyFailover(
        p,
        async (cand) => {
          tried.push(cand.id);
          throw new ModelError('限流', 429, 'rate limit');
        },
        { pool },
      ),
    (err) => err instanceof ModelError && err.status === 429,
  );
  assert.deepEqual(tried, ['k1']);
});

test('三层手动关③：手动关闭供应商后，resolveActiveModel / activeProvider / resolveImageGenConfig 自动回落', () => {
  const p1 = makeMultiKeyProvider({
    id: 'p1',
    name: '已停用',
    enabled: false,
    modelConfigs: [
      { id: 'gpt-4o', kind: 'chat', protocol: 'inherit', capabilities: { vision: true, tools: true, thinking: false, maxInputTokens: 128000, maxOutputTokens: 4096 } },
      { id: 'dall-e-3', kind: 'image', protocol: 'inherit', capabilities: { vision: false, tools: false, thinking: false, maxInputTokens: 4096, maxOutputTokens: 4096 } },
    ],
    activeModel: 'gpt-4o',
  });
  const p2 = makeMultiKeyProvider({
    id: 'p2',
    name: '正常可用',
    enabled: true,
    activeModel: 'deepseek-chat',
    model: 'deepseek-chat',
  });

  const s = normalizeSettings({
    providers: [p1, p2],
    activeProvider: 'p1',
    activeModelRef: { providerId: 'p1', modelId: 'gpt-4o' },
    galleryDock: { imageProviderId: 'p1', imageModelId: 'dall-e-3' },
  });

  assert.equal(activeProvider(s), null);
  const resolved = resolveActiveModel(s);
  assert.equal(resolved?.provider.id, 'p2');
  assert.equal(resolveImageGenConfig(s), null);

  // 全部停用时返回 null
  const sAllOff = normalizeSettings({
    providers: [
      { ...p1, enabled: false },
      { ...p2, enabled: false },
    ],
    activeProvider: 'p2',
  });
  assert.equal(resolveActiveModel(sAllOff), null);
});

test('响应码自动切换：命中预设/自定义响应码自动切下一把 Key，未命中响应码不切', async () => {
  let now = 1_000_000;
  const pool = new ProviderKeyPool(() => now);
  const p = makeMultiKeyProvider({
    keyFailover: { enabled: true, statusCodes: [429, 529] },
  });

  const switches = [];
  const successes = [];
  const tried = [];

  const res = await runWithKeyFailover(
    p,
    async (cand) => {
      tried.push(cand.id);
      if (cand.id === 'k1') throw new ModelError('过载', 529);
      if (cand.id === 'k2') throw new ModelError('限流', 429);
      return `ok:${cand.key}`;
    },
    {
      pool,
      onSwitch: (info) => switches.push(info),
      onSuccess: (info) => successes.push(info),
    },
  );

  assert.equal(res, 'ok:sk-key-3333333333');
  assert.deepEqual(tried, ['k1', 'k2', 'k3']);
  assert.equal(switches.length, 2);
  assert.equal(switches[0].fromKeyId, 'k1');
  assert.equal(switches[0].toKeyId, 'k2');
  assert.equal(switches[0].status, 529);
  assert.equal(switches[1].fromKeyId, 'k2');
  assert.equal(switches[1].toKeyId, 'k3');
  assert.equal(switches[1].status, 429);
  assert.equal(successes.length, 1);
  assert.equal(successes[0].keyId, 'k3');
  assert.equal(successes[0].switched, true);
  assert.equal(pool.isCooling(p.id, 'k1'), true);
  assert.equal(pool.isCooling(p.id, 'k2'), true);
  assert.equal(pool.isCooling(p.id, 'k3'), false);

  // 未命中的响应码（400 / 500）绝不切换
  const triedNoSwitch = [];
  await assert.rejects(
    () =>
      runWithKeyFailover(
        { ...p, activeKeyId: 'k3' },
        async (cand) => {
          triedNoSwitch.push(cand.id);
          throw new ModelError('参数错误', 400);
        },
        { pool },
      ),
    (err) => err instanceof ModelError && err.status === 400,
  );
  assert.deepEqual(triedNoSwitch, ['k3']);
});

test('分级冷却退避、全冷却兜底排序、时钟到期恢复与手动重置', () => {
  let now = 10_000_000;
  const pool = new ProviderKeyPool(() => now);
  const p = makeMultiKeyProvider();

  // 401 鉴权类冷却 15min，429 限流类冷却 2min
  assert.equal(cooldownDurationMs(401, 1), 15 * 60 * 1000);
  assert.equal(cooldownDurationMs(401, 2), 30 * 60 * 1000);
  assert.equal(cooldownDurationMs(429, 1), 2 * 60 * 1000);
  assert.equal(cooldownDurationMs(429, 2), 4 * 60 * 1000);

  pool.noteFailure(p.id, 'k1', 401, 'invalid key'); // 15m
  pool.noteFailure(p.id, 'k2', 429, 'rate limit'); // 2m
  // k3 健康，应排最前；随后 k2 (2m) 早于 k1 (15m)
  assert.deepEqual(
    planKeyCandidates(p, pool).map((c) => c.id),
    ['k3', 'k2', 'k1'],
  );

  // 全部冷却时按 cooldownUntil 升序兜底
  pool.noteFailure(p.id, 'k3', 503, 'unavailable'); // 2m
  assert.deepEqual(
    planKeyCandidates(p, pool).map((c) => c.id),
    ['k2', 'k3', 'k1'],
  );

  // 手动重置 k1 冷却后，k1 立即重回健康首位（因为 activeKeyId=k1）
  pool.clearKeyCooldown(p.id, 'k1');
  assert.equal(pool.isCooling(p.id, 'k1'), false);
  assert.deepEqual(
    planKeyCandidates(p, pool).map((c) => c.id),
    ['k1', 'k2', 'k3'],
  );

  // 推进时钟超过 2 分钟，k2/k3 自动恢复健康
  now += 2 * 60 * 1000 + 1;
  assert.equal(pool.isCooling(p.id, 'k2'), false);
  assert.equal(pool.isCooling(p.id, 'k3'), false);
});

test('护栏：流式已产出内容不重试、Abort 取消不重试、全部耗尽不死循环、pinKeyId 可单测已停用 Key', async () => {
  const pool = new ProviderKeyPool();
  const p = makeMultiKeyProvider();

  // 1. 流式已开始输出后中途报错 -> 不切 Key
  let started = false;
  const triedStream = [];
  await assert.rejects(
    () =>
      runWithKeyFailover(
        p,
        async (cand) => {
          triedStream.push(cand.id);
          started = true;
          throw new ModelError('中途断开', 503);
        },
        { pool, hasStartedOutput: () => started },
      ),
    /中途断开/,
  );
  assert.deepEqual(triedStream, ['k1']);

  // 2. Abort 取消 -> 不切 Key
  const ac = new AbortController();
  const triedAbort = [];
  await assert.rejects(
    () =>
      runWithKeyFailover(
        p,
        async (cand) => {
          triedAbort.push(cand.id);
          ac.abort();
          throw new DOMException('aborted', 'AbortError');
        },
        { pool, signal: ac.signal },
      ),
  );
  assert.deepEqual(triedAbort, ['k1']);

  // 3. 全部 Key 均 429 -> 每个只试一次并带摘要
  const pool2 = new ProviderKeyPool();
  const triedAll = [];
  await assert.rejects(
    () =>
      runWithKeyFailover(
        p,
        async (cand) => {
          triedAll.push(cand.id);
          throw new ModelError('限流', 429);
        },
        { pool: pool2 },
      ),
    (err) => err instanceof ModelError && err.status === 429 && /已尝试 3 个 Key/.test(err.message),
  );
  assert.deepEqual(triedAll, ['k1', 'k2', 'k3']);

  // 4. pinKeyId 可以单独测试被手动关闭的 Key 且不触发自动切换
  const pWithDisabled = makeMultiKeyProvider({
    apiKeys: [
      { id: 'k1', label: '主号', key: 'sk-1', enabled: true },
      { id: 'k2', label: '停用测试', key: 'sk-2', enabled: false },
    ],
  });
  const pinTried = [];
  await assert.rejects(
    () =>
      runWithKeyFailover(
        pWithDisabled,
        async (cand) => {
          pinTried.push(cand.key);
          throw new ModelError('未授权', 401);
        },
        { pool: pool2, pinKeyId: 'k2' },
      ),
    (err) => err instanceof ModelError && err.status === 401,
  );
  assert.deepEqual(pinTried, ['sk-2']);
});

test('联动 OpenAI 客户端：第 1 把 Key 返回 429 时无缝切第 2 把 Key 流式成功', async () => {
  const pool = new ProviderKeyPool();
  const p = makeMultiKeyProvider({
    apiKeys: [
      { id: 'k1', label: '主号', key: 'sk-bad-429', enabled: true },
      { id: 'k2', label: '备用', key: 'sk-good-200', enabled: true },
    ],
    activeKeyId: 'k1',
  });

  const seenAuth = [];
  const transport = async (req) => {
    seenAuth.push(req.headers.Authorization);
    if (req.headers.Authorization === 'Bearer sk-bad-429') {
      return new Response('{"error":{"message":"rate limit"}}', { status: 429 });
    }
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };

  let started = false;
  let chunks = '';
  const res = await runWithKeyFailover(
    p,
    (cand) => {
      started = false;
      const cfg = toModelConfig(p, undefined, undefined, cand.key);
      return chatOpenai(cfg, transport, [{ role: 'user', content: 'hi' }], {
        onDelta: (d) => {
          if (d) started = true;
          chunks += d;
        },
      });
    },
    { pool, hasStartedOutput: () => started },
  );

  assert.equal(res.text, 'OK');
  assert.equal(chunks, 'OK');
  assert.deepEqual(seenAuth, ['Bearer sk-bad-429', 'Bearer sk-good-200']);
});

test('安全脱敏：sanitizeSettingsForAi 不泄露任何 apiKeys 明文，掩码函数安全处理短 Key', () => {
  const p = makeMultiKeyProvider();
  const s = normalizeSettings({ providers: [p], activeProvider: p.id });
  const sanitized = sanitizeSettingsForAi(s);
  const dump = JSON.stringify(sanitized);

  assert.ok(!dump.includes('sk-key-1111111111'));
  assert.ok(!dump.includes('sk-key-2222222222'));
  assert.ok(!dump.includes('sk-key-3333333333'));
  assert.equal(sanitized.providers[0].keyCount, 3);
  assert.equal(sanitized.providers[0].enabledKeyCount, 3);
  assert.equal(sanitized.providers[0].apiKeys.length, 3);
  assert.equal(sanitized.providers[0].apiKeys[0].hasKey, true);
  assert.equal('key' in sanitized.providers[0].apiKeys[0], false);

  assert.equal(maskApiKeyPreview('short'), '••••••••');
  assert.equal(maskApiKeyPreview('sk-1234567890abcd'), 'sk-12••••abcd');
});
