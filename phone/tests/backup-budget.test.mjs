import assert from 'node:assert/strict';
import test from 'node:test';
import { serializeBackupWithSizeGuard } from '../src/core/backup.ts';

const MiB = 1024 * 1024;

function fixture(n) {
  const data = 'A'.repeat(MiB);
  return {
    app: 'polaris-phone', version: 2,
    sessions: Array.from({ length: n }, (_, i) => ({
      id: `s${i}`, title: `会话${i}`, createdAt: i + 1, updatedAt: i + 1,
      messages: [{ id: 'm', role: 'user', at: 1, content: [
        { type: 'text', text: '示例' }, { type: 'image', mime: 'image/jpeg', name: 'test.jpg', data },
      ] }],
    })),
  };
}

function freezeInput(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeInput(child);
  }
  return value;
}

// 统计守卫实际交给 JSON 编码器的对象及其 UTF-8 产量，不依赖算法自行上报的计数。
function measure(payload, limit) {
  const stringify = JSON.stringify;
  const full = [], local = [];
  JSON.stringify = (value, ...args) => {
    const text = stringify(value, ...args);
    (Array.isArray(value?.sessions) ? full : local).push(Buffer.byteLength(text));
    return text;
  };
  try {
    const start = performance.now();
    const result = serializeBackupWithSizeGuard(payload, limit);
    const ms = performance.now() - start;
    const sum = (sizes) => sizes.reduce((a, b) => a + b, 0);
    return { result, full: full.length, fullBytes: sum(full), local: local.length, localBytes: sum(local), ms };
  } finally {
    JSON.stringify = stringify;
  }
}

for (const [n, trimmed, bytes] of [[12, 0, 12_585_514], [24, 1, 24_122_443], [32, 9, 24_124_179]]) {
  test(`24 MiB 预算：${n} 个 1 MiB 附件，至多两次整包且不改输入`, (t) => {
    const payload = freezeInput(fixture(n));
    const { result, ...stats } = measure(payload);
    t.diagnostic(JSON.stringify({ ...stats, processPeakKiB: process.resourceUsage().maxRSS }));
    assert.equal(result.bytes, bytes);
    assert.equal(Buffer.byteLength(result.json), bytes);
    assert.equal(result.trimmedAttachments, trimmed);
    const { sessions } = JSON.parse(result.json);
    assert.equal(sessions.length, n);
    for (const [i, doc] of sessions.entries()) {
      assert.equal(doc.id, `s${i}`);
      assert.equal(doc.messages[0].content[0].text, '示例');
      assert.equal(doc.messages[0].content[1].type, i < trimmed ? 'text' : 'image');
      assert.equal(payload.sessions[i].messages[0].content[1].data.length, MiB);
    }
    assert.equal(stats.full, trimmed ? 2 : 1);
    assert.ok(stats.localBytes <= trimmed * (MiB + 1024), '局部计量不应重复编码其余附件');
  });
}
