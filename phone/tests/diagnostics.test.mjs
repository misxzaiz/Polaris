/**
 * 第 0 批 0B：本地诊断时间线的纪律验证。
 * - 有界：环形缓冲不会无限增长；
 * - 默认关：未显式开启前 record 是空操作；
 * - 脱敏：任何入口都塞不进网址、命令、密钥等自由文本（note 截断、phase 收敛枚举、类别白名单）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DIAG_CATEGORIES,
  DIAG_NOTE_MAX_BYTES,
  DIAG_TIMELINE_CAP,
  diag,
} from '../src/core/diagnostics.ts';

test('默认关闭：record 不产生任何记录', () => {
  diag.reset();
  assert.equal(diag.enabled, false, '模块默认必须是关闭状态');
  diag.record('bridge.native', { ms: 12, size: 3 });
  diag.record('web.longtask', { ms: 999 });
  assert.equal(diag.getTimeline().length, 0, '关闭时 record 必须是空操作');
  assert.deepEqual(diag.summary(), {}, '关闭时不得积累统计');
});

test('开启后 record 落记录且字段完整', () => {
  diag.reset();
  diag.setEnabled(true);
  try {
    diag.record('bridge.native', { ms: 12.3, size: 5 });
    diag.record('web.visibility', { phase: 'background' });
    const tl = diag.getTimeline();
    assert.equal(tl.length, 2);
    assert.equal(tl[0].category, 'bridge.native');
    assert.equal(tl[0].ms, 12.3);
    assert.equal(tl[0].size, 5);
    assert.equal(tl[0].seq, 1, '匿名关联号从 1 自增');
    assert.equal(tl[1].phase, 'background');
    assert.equal(tl[1].seq, 2);
    assert.ok(typeof tl[0].at === 'number' && tl[0].at >= 0, '单调时间戳');
    const sum = diag.summary();
    assert.equal(sum['bridge.native'].count, 1);
    assert.equal(sum['bridge.native'].max, 12.3);
  } finally {
    diag.setEnabled(false);
    diag.reset();
  }
});

test('类别白名单：未知类别被丢弃，不落任何记录', () => {
  diag.reset();
  diag.setEnabled(true);
  try {
    // 试图用敏感字符串当类别：必须被拒
    diag.record('https://evil.example.com/path', { ms: 1 });
    diag.record('rm -rf /', { ms: 1 });
    diag.record('', { ms: 1 });
    diag.record('user.password.hunter2', { ms: 1 });
    assert.equal(diag.getTimeline().length, 0, '非白名单类别一条都不能进时间线');
    // 合法类别仍可记录
    diag.record('backup.total', { ms: 5 });
    assert.equal(diag.getTimeline().length, 1);
  } finally {
    diag.setEnabled(false);
    diag.reset();
  }
});

test('脱敏：note 只收安全短标记、phase 只收枚举、负数与非法值丢弃', () => {
  diag.reset();
  diag.setEnabled(true);
  try {
    // note 超长：截断到安全长度，塞不下网址或命令
    const longNote = `https://user:secret@api.example.com/v1/messages?key=sk-abcdef123456&${'x'.repeat(200)}`;
    diag.record('bridge.relay', { ms: 30, note: longNote });
    const e = diag.getTimeline()[0];
    assert.ok(!JSON.stringify(e).includes('secret'), 'note 里不能带得上敏感原文');
    assert.ok(!JSON.stringify(e).includes('sk-abcdef'), 'note 里不能带得上密钥样文本');
    assert.ok((e.note?.length ?? 0) <= DIAG_NOTE_MAX_BYTES, `note 必须截断到 ${DIAG_NOTE_MAX_BYTES} 字符内`);
    diag.reset();
    // phase 非枚举：丢弃
    diag.record('web.visibility', { phase: 'https://evil.example' });
    diag.record('web.visibility', { phase: 'rm -rf /' });
    let tl = diag.getTimeline();
    assert.equal(tl.length, 2);
    assert.equal(tl[0].phase, undefined, '非枚举 phase 必须被丢弃');
    assert.equal(tl[1].phase, undefined);
    diag.reset();
    // 负数/NaN 的 ms 与 size 不得进入
    diag.record('bridge.native', { ms: -5, size: -1 });
    diag.record('bridge.native', { ms: Number.NaN });
    tl = diag.getTimeline();
    assert.equal(tl.length, 2);
    assert.equal(tl[0].ms, undefined);
    assert.equal(tl[0].size, undefined);
    assert.equal(tl[1].ms, undefined);
  } finally {
    diag.setEnabled(false);
    diag.reset();
  }
});

test('有界：时间线超过上限后环形淘汰，不会无限增长', () => {
  diag.reset();
  diag.setEnabled(true);
  try {
    const total = DIAG_TIMELINE_CAP + 1500;
    for (let i = 0; i < total; i++) {
      diag.record('backup.serialize', { ms: (i % 50) + 1, size: i });
    }
    const tl = diag.getTimeline();
    assert.ok(tl.length <= DIAG_TIMELINE_CAP, `时间线长度 ${tl.length} 不得超过上限 ${DIAG_TIMELINE_CAP}`);
    assert.ok(tl.length > 0, '淘汰最旧的不是清空全部');
    // 淘汰的是最旧的：最后一条应是最后 record 的（seq 最大）
    const lastSeq = tl[tl.length - 1].seq;
    assert.equal(lastSeq, total, '环形淘汰后保留最新的记录');
    // 统计桶同样有界
    const count = diag.summary()['backup.serialize'].count;
    assert.ok(count <= 200, `统计桶也必须有界（当前 ${count}）`);
  } finally {
    diag.setEnabled(false);
    diag.reset();
  }
});

test('time/scope：计时器落耗时记录，未开启时不产生条目', async () => {
  diag.reset();
  // 未开启：stop 不落记录
  const quiet = diag.time('backup.total');
  quiet.stop();
  assert.equal(diag.getTimeline().length, 0);
  // 开启后：time 落记录
  diag.setEnabled(true);
  try {
    const t = diag.time('backup.read', 42);
    t.stop();
    let tl = diag.getTimeline();
    assert.equal(tl.length, 1);
    assert.equal(tl[0].category, 'backup.read');
    assert.equal(tl[0].size, 42);
    assert.ok(tl[0].ms !== undefined && tl[0].ms >= 0);
    // scope：成功与异常路径都落记录，异常原样抛出
    await diag.scope('backup.serialize', async () => 'ok');
    await assert.rejects(diag.scope('backup.serialize', async () => {
      throw new Error('boom');
    }, { size: 7 }), /boom/);
    tl = diag.getTimeline();
    assert.equal(tl.length, 3, 'scope 成功与失败都要各落一条');
    assert.equal(tl[2].size, 7);
  } finally {
    diag.setEnabled(false);
    diag.reset();
  }
});

test('setEnabled(false) 后停止新记录，reset 清空一切', () => {
  diag.reset();
  diag.setEnabled(true);
  diag.record('web.frame', { ms: 600, phase: 'jank' });
  diag.setEnabled(false);
  diag.record('web.frame', { ms: 700 });
  const tl = diag.getTimeline();
  assert.equal(tl.length, 1, '关闭后不再有新记录');
  diag.reset();
  assert.equal(diag.getTimeline().length, 0, 'reset 后时间线清空');
  assert.deepEqual(diag.summary(), {});
});

test('时间线条目结构只含脱敏字段：序列化后无自由文本槽位', () => {
  diag.reset();
  diag.setEnabled(true);
  try {
    for (const cat of DIAG_CATEGORIES) {
      diag.record(cat, { ms: 1, size: 1, phase: 'ok', note: 'ok' });
    }
    const allowedKeys = new Set(['seq', 'at', 'category', 'ms', 'size', 'phase', 'note']);
    for (const e of diag.getTimeline()) {
      for (const k of Object.keys(e)) {
        assert.ok(allowedKeys.has(k), `条目里出现了未约定的字段：${k}`);
      }
      assert.ok(DIAG_CATEGORIES.includes(e.category), '类别必须是白名单枚举');
    }
    assert.equal(diag.getTimeline().length, DIAG_CATEGORIES.length);
  } finally {
    diag.setEnabled(false);
    diag.reset();
  }
});
