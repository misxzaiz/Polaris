import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSseParser } from '../src/core/sse.ts';

test('按事件分发：空行分隔，data 多行合并', () => {
  const p = createSseParser();
  const ev = p.push('data: {"a":1}\n\ndata: 第一行\ndata: 第二行\n\n');
  assert.deepEqual(
    ev.map((e) => e.data),
    ['{"a":1}', '第一行\n第二行'],
  );
  assert.equal(ev[0].event, 'message');
});

test('任意位置切断都不会丢字或串事件', () => {
  const p = createSseParser();
  const src = 'event: delta\ndata: 你好，世界\n\n: 心跳\n\ndata: {"x":2}\n\ndata: [DONE]\n\n';
  for (const size of [1, 2, 3, 5, 7, 13]) {
    p.reset();
    const got = [];
    for (let i = 0; i < src.length; i += size) got.push(...p.push(src.slice(i, i + size)));
    assert.deepEqual(
      got.map((e) => e.data),
      ['你好，世界', '{"x":2}', '[DONE]'],
      `切片 ${size}`,
    );
    assert.equal(got[0].event, 'delta');
    assert.equal(p.flush(), null);
  }
});

test('CRLF 与 LF 混用', () => {
  const p = createSseParser();
  const ev = p.push('data: a\r\ndata: b\r\n\r\ndata: c\n\r\n');
  assert.deepEqual(
    ev.map((e) => e.data),
    ['a\nb', 'c'],
  );
});

test('没有收尾空行的最后一个事件由 flush 给出', () => {
  const p = createSseParser();
  assert.deepEqual(p.push('data: one\n\n'), [{ event: 'message', data: 'one' }]);
  assert.deepEqual(p.push('data: two'), []);
  assert.deepEqual(p.flush(), { event: 'message', data: 'two' });
  assert.equal(p.flush(), null);
});

test('字段值不带空格、带 id、空数据块都按规范处理', () => {
  const p = createSseParser();
  const ev = p.push('id: 7\ndata:x\n\n' + '\n' + ': only comment\n\n');
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0], { event: 'message', data: 'x', id: '7' });
});
