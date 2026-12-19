/** 长按语音录入 v3 核心单测：WAV 封装、SenseVoice 标签清洗、重叠拼接、增量分句滑窗（气口定稿/5.5s硬切/尾部复用）与取消中止。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STT, normalizeSettings } from '../src/core/settings.ts';
import { bytesToBase64, cleanSttText, downsampleToPcm16, encodePcm16ToWav, mergeOverlapText } from '../src/core/stt.ts';
import { PCM16_BYTES_PER_SEC, VoiceStreamSession } from '../src/core/voice-stream.ts';

test('settings.stt.livePreview 默认开并容错归一化', () => {
  assert.equal(DEFAULT_STT.livePreview, true);
  assert.equal(normalizeSettings({}).stt.livePreview, true);
  assert.equal(normalizeSettings({ stt: { livePreview: false } }).stt.livePreview, false);
});

test('cleanSttText 与 mergeOverlapText 剥离 SenseVoice 标签并消除滑窗重叠字', () => {
  assert.equal(cleanSttText('<|zh|><|NEUTRAL|><|Speech|>明天天气怎么样'), '明天天气怎么样');
  assert.equal(cleanSttText('<think>hmm</think> Hello   world '), 'Hello world');
  assert.equal(mergeOverlapText('明天深圳天气', '天气怎么样'), '明天深圳天气怎么样');
  assert.equal(mergeOverlapText('帮我查一下，', '查一下附近地铁站'), '帮我查一下，附近地铁站');
  assert.equal(mergeOverlapText('hello', 'world'), 'hello world');
});

test('downsampleToPcm16 与 encodePcm16ToWav 生成合法 RIFF/WAVE 16kHz 单声道 WAV', () => {
  const src48k = new Float32Array(4800);
  for (let i = 0; i < src48k.length; i++) src48k[i] = Math.sin((i / 48000) * 440 * 2 * Math.PI) * 0.5;
  const pcm16 = downsampleToPcm16(src48k, 48_000, 16_000);
  assert.equal(pcm16.length, 1600);

  const pcmBytes = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  const wav = encodePcm16ToWav(pcmBytes, 16_000, 1);
  assert.equal(wav.byteLength, 44 + pcmBytes.byteLength);
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (off) => String.fromCharCode(wav[off], wav[off + 1], wav[off + 2], wav[off + 3]);
  assert.equal(tag(0), 'RIFF');
  assert.equal(tag(8), 'WAVE');
  assert.equal(tag(12), 'fmt ');
  assert.equal(tag(36), 'data');
  assert.equal(dv.getUint32(4, true), 36 + pcmBytes.byteLength);
  assert.equal(dv.getUint16(20, true), 1);
  assert.equal(dv.getUint16(22, true), 1);
  assert.equal(dv.getUint32(24, true), 16_000);
  assert.equal(dv.getUint16(34, true), 16);
  assert.equal(dv.getUint32(40, true), pcmBytes.byteLength);
});

test('VoiceStreamSession：自然停顿定稿、推进 fromBytes 游标不重复上传、重叠去重与尾部静音 0ms 复用', async () => {
  const seenFroms = [];
  let totalBytes = 0;
  let silenceMs = 0;
  const replies = ['<|zh|>明天深圳天气', '天气怎么样？', '顺便查一下地铁'];
  let idx = 0;
  const updates = [];

  const session = new VoiceStreamSession({
    firstDelayMs: 60_000,
    pollIntervalMs: 60_000,
    getSlice: async (fromBytes) => {
      seenFroms.push(fromBytes);
      const sliceLen = Math.max(0, totalBytes - fromBytes);
      return {
        bytes: encodePcm16ToWav(new Uint8Array(sliceLen), 16_000, 1),
        filename: 'voice.wav',
        mime: 'audio/wav',
        totalPcmBytes: totalBytes,
        fromBytes,
        slicePcmBytes: sliceLen,
        silenceRunMs: silenceMs,
        hasSpeech: true,
      };
    },
    transcribe: async () => replies[idx++] ?? '',
    onUpdate: (snap) => updates.push(snap),
  });

  session.start();

  // 第 1 拍：刚说完 0.6s，未停顿 -> 更新尾句，不推进游标
  totalBytes = Math.round(0.6 * PCM16_BYTES_PER_SEC);
  silenceMs = 50;
  await session.tick();
  assert.equal(session.getSnapshot().committedText, '');
  assert.equal(session.getSnapshot().tailText, '明天深圳天气');
  assert.equal(session.getCommittedBytes(), 0);

  // 第 2 拍：说到 1.8s 且自然停顿 450ms -> 定稿进 committedText 并推进游标（保留 240ms 重叠）
  totalBytes = Math.round(1.8 * PCM16_BYTES_PER_SEC);
  silenceMs = 450;
  await session.tick();
  assert.equal(session.getSnapshot().committedText, '天气怎么样？');
  assert.equal(session.getSnapshot().tailText, '');
  assert.ok(session.getCommittedBytes() > 40_000, '停顿定稿后游标应向前推进，避免后续重复上传整段');

  // 第 3 拍：继续说到 3.2s，此时传给 getSlice 的 fromBytes > 0
  totalBytes = Math.round(3.2 * PCM16_BYTES_PER_SEC);
  silenceMs = 100;
  await session.tick();
  assert.ok(seenFroms.at(-1) > 40_000, '后续快照应只上传新区间音频');
  assert.equal(session.getSnapshot().committedText, '天气怎么样？');
  assert.equal(session.getSnapshot().tailText, '顺便查一下地铁');

  // 松手收口：尾部已静音且未同步增量 < 6400B -> 0ms 复用，不再调 transcribeFinal
  let finalCalls = 0;
  const finalOut = await session.finalize(
    {
      bytes: new Uint8Array(100),
      filename: 'voice.wav',
      mime: 'audio/wav',
      totalPcmBytes: totalBytes + 2000,
      fromBytes: session.getCommittedBytes(),
      slicePcmBytes: totalBytes + 2000 - session.getCommittedBytes(),
      silenceRunMs: 400,
      hasSpeech: false,
    },
    async () => {
      finalCalls += 1;
      return '不应被调用';
    },
  );
  assert.equal(finalCalls, 0);
  assert.equal(finalOut, '天气怎么样？顺便查一下地铁');
});

test('AppController 录音取消后立即中止在途预览并清空 committed/tail，完整录音支持 WAV 直传', async () => {
  const { AppController } = await import('../src/app/controller.ts');
  const { MemoryRepo } = await import('../src/core/sessions.ts');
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
    globalThis.document = { visibilityState: 'visible', hidden: false, addEventListener() {}, removeEventListener() {} };
  }

  const fakeWavB64 = bytesToBase64(encodePcm16ToWav(new Uint8Array(16_000), 16_000, 1));
  let sttCalls = 0;
  let cancelledNative = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/~native/device.info')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            platform: 'android',
            actions: ['audio.record.start', 'audio.record.stop', 'audio.record.cancel', 'audio.record.snapshot', 'vibrate'],
          },
        }),
        { status: 200 },
      );
    }
    if (u.includes('/~native/audio.record.start')) return new Response(JSON.stringify({ ok: true, data: { recording: true } }), { status: 200 });
    if (u.includes('/~native/audio.record.cancel')) {
      cancelledNative = true;
      return new Response(JSON.stringify({ ok: true, data: { cancelled: true } }), { status: 200 });
    }
    if (u.includes('/~native/audio.record.stop')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: { base64: fakeWavB64, mime: 'audio/wav', filename: 'voice.wav', totalPcmBytes: 16_000, fromBytes: 0, slicePcmBytes: 16_000 },
        }),
        { status: 200 },
      );
    }
    if (u.includes('/~relay')) {
      sttCalls += 1;
      return new Response(JSON.stringify({ text: '<|zh|>长按语音转写结果' }), { status: 200 });
    }
    if (u.includes('/~events')) return new Response(JSON.stringify({ epoch: 'e1', items: [] }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  };

  const ctrl = new AppController();
  const map = new Map();
  const kv = { get: (k) => map.get(k) ?? null, set: (k, v) => map.set(k, v), remove: (k) => map.delete(k) };
  try {
    await ctrl.init(new MemoryRepo(), kv);
    ctrl.updateSettings({
      stt: { mode: 'api', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'sk-test', model: 'FunAudioLLM/SenseVoiceSmall', language: 'zh', livePreview: true },
    });

    await ctrl.startVoiceRecord();
    const out = await ctrl.stopVoiceRecordAndTranscribe();
    assert.equal(out, '长按语音转写结果');
    assert.equal(sttCalls, 1);

    await ctrl.startVoiceRecord();
    ctrl.store.set({ speechPartial: '中途识别到的文字', voiceCommittedText: '已定稿', voiceTailText: '尾句' });
    await ctrl.cancelVoiceRecord();
    assert.equal(cancelledNative, true);
    assert.equal(ctrl.state.speechPartial, '');
    assert.equal(ctrl.state.voiceCommittedText, '');
    assert.equal(ctrl.state.voiceTailText, '');
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});
