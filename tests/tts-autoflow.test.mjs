import test from 'node:test';
import assert from 'node:assert/strict';
import {
  synthesizeExternalTts,
  ttsCacheKey,
  renderTtsTemplate,
  getByPath,
  TtsAudioCache,
} from '../src/core/tts.ts';
import { renderMarkdown } from '../src/core/markdown.ts';
import { buildMessageSpeechUnits, buildSessionSpeechUnits } from '../src/core/speech-units.ts';
import {
  AUTO_FLOW_PRESETS,
  shouldTriggerFlowByWatermark,
  cleanSummaryText,
  buildAutoFlowExtraSystem,
  pickFlowCue,
} from '../src/core/auto-flow.ts';
import { normalizeSettings } from '../src/core/settings.ts';
import { sanitizeSettingsForAi, deepMergeSettingsPatch } from '../src/core/self-ops.ts';

test('tts: OpenAI 兼容 / MiMo / 自定义 HTTP 模板合成与缓存', async () => {
  const rendered = renderTtsTemplate('{"text":"{{text}}","voice":"{{voice}}"}', { text: '他说"你好"\n下句', voice: 'nova' }, true);
  assert.deepEqual(JSON.parse(rendered), { text: '他说"你好"\n下句', voice: 'nova' });
  assert.equal(getByPath({ data: { audio: 'B64' } }, 'data.audio'), 'B64');

  const fakeBytes = new Uint8Array(64).fill(0x33);
  const relayOpenai = async (req) => {
    assert.ok(req.url.endsWith('/audio/speech'));
    const body = JSON.parse(req.body);
    assert.equal(body.voice, 'zf_xiaobei');
    return new Response(fakeBytes, { status: 200 });
  };
  const r1 = await synthesizeExternalTts(
    { id: 'kokoro', name: 'Kokoro', type: 'openai', baseUrl: 'http://192.168.1.100:8880/v1', apiKey: '', model: 'kokoro', voice: 'zf_xiaobei', format: 'mp3' },
    { text: '你好世界', speed: 1.1 },
    relayOpenai,
  );
  assert.equal(r1.ext, 'mp3');
  assert.equal(r1.bytes, 64);

  const fakeWavB64 = Buffer.from(fakeBytes).toString('base64');
  const relayMimo = async (req) => {
    assert.ok(req.url.endsWith('/chat/completions'));
    return new Response(JSON.stringify({ choices: [{ message: { audio: { data: fakeWavB64 } } }] }), { status: 200 });
  };
  const r2 = await synthesizeExternalTts(
    { id: 'mimo', name: 'MiMo', type: 'mimo', baseUrl: 'https://api.xiaomimimo.com/v1', apiKey: 'sk-test', model: 'mimo-v2.5-tts', voice: '冰糖', format: 'wav' },
    { text: '你好', style: '温柔' },
    relayMimo,
  );
  assert.equal(r2.ext, 'wav');
  assert.equal(r2.base64, fakeWavB64);

  const relayCustom = async () =>
    new Response(JSON.stringify({ res: { clip: fakeWavB64 } }), { status: 200 });
  const r3 = await synthesizeExternalTts(
    {
      id: 'c1', name: 'Custom', type: 'custom', baseUrl: 'http://127.0.0.1:9000/tts', apiKey: 'k1',
      model: '', voice: 'v1', format: 'mp3', method: 'POST',
      headers: { Authorization: 'Bearer {{apiKey}}' },
      bodyTemplate: '{"t":"{{text}}"}', responseType: 'json-base64', responsePath: 'res.clip',
    },
    { text: '测试自定义' },
    relayCustom,
  );
  assert.equal(r3.base64, fakeWavB64);

  const cache = new TtsAudioCache();
  const key = ttsCacheKey({ providerId: 'kokoro', type: 'openai', baseUrl: 'http://x', model: 'm', voice: 'v', style: '', speed: 1, format: 'mp3', text: 'abc' });
  await cache.put(key, r1);
  const hit = await cache.get(key);
  assert.ok(hit?.cached);
  assert.equal(hit?.bytes, 64);
});

test('markdown + speech-units: 块锚点 1:1 对齐、代码块策略、场景标记过滤与用户消息开关', () => {
  const md = '# 面试题一\n\n什么是 **事件循环**？请简述。\n[[场景图:灯光下的白板]]\n\n```ts\nconst x = 1;\n```\n\n- 宏任务队列。\n- 微任务队列。';
  const html = renderMarkdown(md, { blockAnchors: true });
  assert.ok(html.includes('data-mb="0"'));
  assert.ok(html.includes('data-mb="1"'));
  assert.ok(html.includes('data-mb="2"'));
  assert.ok(html.includes('data-mb="3"'));
  assert.ok(html.includes('data-li="0"'));
  assert.ok(html.includes('data-li="1"'));

  const msg = { id: 'm-asst', role: 'assistant', content: md, at: 1 };
  const units = buildMessageSpeechUnits('s1', msg, {
    codeBlockPolicy: 'announce',
    skipSceneTags: true,
    customReplacements: [{ pattern: '事件循环', replace: 'Event Loop' }],
  });
  assert.equal(units[0].mdBlockIdx, 0);
  assert.equal(units[0].rawText, '面试题一');
  assert.equal(units[1].mdBlockIdx, 1);
  assert.equal(units[1].rawText, '什么是 事件循环？');
  assert.equal(units[1].speakText, '什么是 Event Loop？');
  const codeU = units.find((u) => u.mdBlockIdx === 2);
  assert.ok(codeU && codeU.speakText.includes('ts 代码'));
  const listU = units.filter((u) => u.mdBlockIdx === 3);
  assert.equal(listU.length, 2);
  assert.equal(listU[0].listItemIdx, 0);
  assert.equal(listU[1].listItemIdx, 1);

  const pair = [
    { id: 'm-user', role: 'user', content: '讲讲原型链。', at: 0 },
    msg,
  ];
  assert.ok(buildSessionSpeechUnits('s1', pair, { includeUser: false }).every((u) => u.role === 'assistant'));
  assert.equal(buildSessionSpeechUnits('s1', pair, { includeUser: true })[0].role, 'user');
});

test('auto-flow: 多预设、水位线触发、思考标签清洗、摘要回注与旧 novel 设置无损迁移', () => {
  assert.ok(AUTO_FLOW_PRESETS.some((p) => p.id === 'interview'));
  assert.ok(AUTO_FLOW_PRESETS.some((p) => p.id === 'novel'));
  assert.ok(AUTO_FLOW_PRESETS.some((p) => p.id === 'podcast'));

  const wmCfg = { triggerMode: 'watermark', phase: 'waiting_watermark', watermarkMessages: 1, watermarkSentences: 3 };
  assert.equal(shouldTriggerFlowByWatermark({ playing: false, remainingMessages: 0, remainingSentences: 1 }, wmCfg), false);
  assert.equal(shouldTriggerFlowByWatermark({ playing: true, remainingMessages: 2, remainingSentences: 8 }, wmCfg), false);
  assert.equal(shouldTriggerFlowByWatermark({ playing: true, remainingMessages: 0, remainingSentences: 2 }, wmCfg), true);

  assert.equal(cleanSummaryText('<think>内部思考内容</think>已考：事件循环与闭包'), '已考：事件循环与闭包');
  const extra = buildAutoFlowExtraSystem({ presetId: 'interview' }, ['已考：React Fiber']);
  assert.ok(extra.includes('无限面试题模式'));
  assert.ok(extra.includes('已考：React Fiber'));
  assert.equal(pickFlowCue(['第{{round}}题'], 3), '第3题');

  // 旧版 novel 配置无损迁移（保留 novel + timer 行为）
  const migrated = normalizeSettings({ novel: { enabled: true, maxRounds: 10, delayMs: 1500, cues: ['继续写'], sceneTag: true } });
  assert.equal(migrated.novel.presetId, 'novel');
  assert.equal(migrated.novel.triggerMode, 'timer');
  assert.equal(migrated.novel.maxRounds, 10);

  // self-ops 脱敏与保密钥合并
  const withSecret = normalizeSettings({
    tts: {
      activeProviderId: 'mimo',
      providers: [{ id: 'mimo', name: 'MiMo', type: 'mimo', baseUrl: 'https://api.xiaomimimo.com/v1', apiKey: 'secret-mimo-key', model: 'mimo-v2.5-tts', voice: '冰糖', format: 'wav' }],
    },
  });
  const snap = sanitizeSettingsForAi(withSecret);
  assert.equal(snap.tts.providers[0].apiKey, '***');
  assert.equal(snap.tts.providers[0].hasApiKey, true);
  const merged = deepMergeSettingsPatch(withSecret, {
    tts: {
      rate: 1.5,
      providers: [{ id: 'mimo', name: 'MiMo', type: 'mimo', baseUrl: 'https://api.xiaomimimo.com/v1', apiKey: '***', model: 'mimo-v2.5-tts', voice: '茉莉', format: 'wav' }],
    },
  });
  assert.equal(merged.tts.rate, 1.5);
  assert.equal(merged.tts.providers[0].voice, '茉莉');
  assert.equal(merged.tts.providers[0].apiKey, 'secret-mimo-key');
  assert.equal(normalizeSettings({ tts: { orbMode: 'always' } }).tts.orbMode, 'always');
  assert.equal(normalizeSettings({ tts: { orbMode: 'bad' } }).tts.orbMode, 'auto');
});
