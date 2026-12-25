import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_RECORDER_PREFS,
  RECORDING_PRESETS,
  alignVideoSize,
  analyzeTimeline,
  buildScreenRecorderTool,
  buildSrtFromTimeline,
  computeSafeZones,
  formatBytes,
  formatDuration,
  formatSrtTime,
  loadRecorderPrefs,
  normalizeRecorderPrefs,
  remapTimelineForTrim,
  saveRecorderPrefs,
} from '../src/core/screen-recorder.ts';

function memKv() {
  const map = new Map();
  return {
    get: (k) => (map.has(k) ? map.get(k) : null),
    set: (k, v) => map.set(k, v),
    remove: (k) => map.delete(k),
  };
}

test('screen-recorder v3.4: 16px-aligned video dimensions keep aspect ratio safely across phone screens', () => {
  // 常见 1080x2400 手机录 1080p
  const r1 = alignVideoSize(1080, 2400, 1080);
  assert.equal(r1.width % 16, 0);
  assert.equal(r1.height % 16, 0);
  assert.equal(r1.width, 1072); // 1080 / 16 = 67.5 -> 67 * 16 = 1072
  assert.equal(r1.height, 2400);

  // 高分屏 1440x3200 缩到 1080p 且不超 2560 长边
  const r2 = alignVideoSize(1440, 3200, 1080);
  assert.equal(r2.width % 16, 0);
  assert.equal(r2.height % 16, 0);
  assert.ok(r2.width <= 1080);
  assert.ok(r2.height <= 2560);

  // 720p 快传
  const r3 = alignVideoSize(1220, 2712, 720);
  assert.equal(r3.width % 16, 0);
  assert.equal(r3.height % 16, 0);
  assert.equal(r3.width, 720);
});

test('screen-recorder v3.4: prefs normalization, clamping, and KV roundtrip', () => {
  const kv = memKv();
  assert.deepEqual(loadRecorderPrefs(kv), DEFAULT_RECORDER_PREFS);

  const weird = normalizeRecorderPrefs({
    presetId: 'unknown',
    resolution: 4000,
    fps: 120,
    bitrateMbps: 999,
    audioMode: 'mic',
    countdownSec: 0,
    autoTrimTailMs: 1249,
    showcaseCapsule: 'mid_bottom',
    previewPlatform: 'bilibili',
  });
  assert.equal(weird.presetId, 'douyin_hd');
  assert.equal(weird.resolution, 1080);
  assert.equal(weird.fps, 30);
  assert.equal(weird.bitrateMbps, 24);
  assert.equal(weird.audioMode, 'mic');
  assert.equal(weird.countdownSec, 0);
  assert.equal(weird.autoTrimTailMs, 1200);
  assert.equal(weird.showcaseCapsule, 'mid_bottom');
  assert.equal(weird.previewPlatform, 'bilibili');

  saveRecorderPrefs(kv, weird);
  assert.deepEqual(loadRecorderPrefs(kv), weird);
  assert.equal(RECORDING_PRESETS.length, 4);
});

test('screen-recorder v3.4: timeline analysis identifies AI thinking idle spans & calculates clip savings', () => {
  const events = [
    { tMs: 0, kind: 'prompt', label: '帮我打开高德导航到最近充电站' },
    { tMs: 500, kind: 'thinking_start', label: 'AI 思考下一步' },
    { tMs: 5500, kind: 'app_switch', label: '高德地图', app: 'com.autonavi.minimap' },
    { tMs: 6000, kind: 'tap', label: '点击「搜索框」', x: 540, y: 210 },
    { tMs: 6500, kind: 'thinking_start', label: '分析屏幕控件' },
    { tMs: 11500, kind: 'input', label: '输入：充电站' },
    { tMs: 12200, kind: 'tap', label: '点击「开始导航」', x: 540, y: 2100 },
    { tMs: 13000, kind: 'done', label: '任务已完成' },
  ];

  const stats = analyzeTimeline(events, 15000);
  assert.equal(stats.totalMs, 15000);
  assert.equal(stats.actionCount, 3);
  assert.equal(stats.appSwitches, 1);
  assert.equal(stats.idleSpans.length, 2);
  assert.equal(stats.thinkingMs, 10000);
  assert.equal(stats.activeMs, 5000);
  assert.ok(stats.saveRatio > 0.65);
});

test('screen-recorder v3.4: SRT subtitle generation formats timestamps cleanly and respects thinking hint toggle', () => {
  assert.equal(formatSrtTime(0), '00:00:00,000');
  assert.equal(formatSrtTime(3661_234), '01:01:01,234');
  assert.equal(formatDuration(125_000), '02:05');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');

  const events = [
    { tMs: 200, kind: 'prompt', label: '查一下明天北京天气' },
    { tMs: 1000, kind: 'thinking_start', label: '思考中' },
    { tMs: 4200, kind: 'tap', label: '点击「天气」' },
    { tMs: 6800, kind: 'done', label: '查询完成' },
  ];

  const withHints = buildSrtFromTimeline(events, 8000, { includeThinkingHints: true });
  assert.match(withHints, /^1\n00:00:00,200 --> /);
  assert.match(withHints, /\[可加速\] 思考中/);
  assert.match(withHints, /点击：点击「天气」/);

  const clean = buildSrtFromTimeline(events, 8000, { includeThinkingHints: false });
  assert.doesNotMatch(clean, /\[可加速\]/);
  assert.match(clean, /查询完成/);
});

test('screen-recorder v3.4: remapTimelineForTrim shifts events accurately and preserves open thinking spans', () => {
  const events = [
    { tMs: 0, kind: 'prompt', label: '开始' },
    { tMs: 1000, kind: 'thinking_start', label: '分析页面' },
    { tMs: 4000, kind: 'tap', label: '点击按钮' },
    { tMs: 7000, kind: 'swipe', label: '向上滑动' },
    { tMs: 10000, kind: 'done', label: '结束' },
  ];

  const remapped = remapTimelineForTrim(events, 2000, 8000);
  assert.equal(remapped.length, 3);
  assert.deepEqual(
    remapped.map((e) => [e.tMs, e.kind]),
    [
      [0, 'thinking_start'],
      [2000, 'tap'],
      [5000, 'swipe'],
    ],
  );
});

test('screen-recorder v3.4: safe zones & AI screen_recorder tool work cleanly', async () => {
  const dy = computeSafeZones('douyin');
  const bi = computeSafeZones('bilibili');
  assert.equal(dy.blocked.length, 3);
  assert.equal(bi.blocked.length, 3);
  assert.ok(dy.capsuleAnchors.mid_bottom.topPct < 80);

  let prefs = { ...DEFAULT_RECORDER_PREFS };
  const calls = [];
  let opened = false;
  const tool = buildScreenRecorderTool({
    bridge: () => ({
      kind: 'shell',
      async native(action, args) {
        calls.push([action, args]);
        if (action === 'screen.record.list') {
          return {
            items: [
              {
                id: 'rec_1',
                title: '高德导航演示',
                createdAt: Date.now(),
                durationMs: 12000,
                sizeBytes: 3 * 1024 * 1024,
                width: 1072,
                height: 2400,
                fps: 30,
                audioMode: 'none',
                savedToGallery: true,
                videoUrl: '/~recording/rec_1',
                events: [{ tMs: 1000, kind: 'tap', label: '点击搜索' }],
              },
            ],
          };
        }
        return { ok: true };
      },
      relay() {
        throw new Error('unused');
      },
      async events() {
        return { epoch: '1', events: [] };
      },
    }),
    getPrefs: () => prefs,
    updatePrefs: (patch) => {
      prefs = normalizeRecorderPrefs({ ...prefs, ...patch });
      return prefs;
    },
    getLiveState: () => ({ status: 'recording', elapsedMs: 12000, showcaseActive: true }),
    openRecorderPanel: () => {
      opened = true;
    },
  });

  assert.match(await tool.run({ action: 'status' }), /recording/);
  assert.match(await tool.run({ action: 'config', preset: 'bilibili_60', capsule: 'mid_bottom' }), /60fps/);
  assert.match(await tool.run({ action: 'showcase', enabled: true }), /已开启宣传演出视觉层/);
  assert.match(await tool.run({ action: 'mark', label: '关键亮点时刻' }), /关键亮点时刻/);
  assert.match(await tool.run({ action: 'list' }), /高德导航演示/);
  const openOut = await tool.run({ action: 'open_panel' });
  assert.equal(typeof openOut, 'object');
  assert.match(openOut.text, /已在对话中打开/);
  assert.equal(openOut.card?.kind, 'panel');
  assert.equal(openOut.card?.data?.panelId, 'recorder');
  assert.equal(opened, false, 'AI 侧 open_panel 应返回对话内嵌卡片，不再弹出工作台上拉面板');
  assert.ok(calls.some(([a]) => a === 'screen.record.mark'));
});
