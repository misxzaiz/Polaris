import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTaggedOutput, TaggedStreamPreviewer } from '../src/core/proactive-engine.ts';

const speakers = [
  { id: 'a', name: '甲' },
  { id: 'b', name: '乙' },
];

// 对照基准 = 旧路径本体（每个前缀整段喂 parseTaggedOutput 的 streaming 分支再映射），
// 不是被测实现自己，保证差分不是循环论证。
const oracle = (raw) => {
  const parsed = parseTaggedOutput(raw, speakers, true);
  return parsed.bubbles.map((b, idx) => ({
    personaId: b.persona.id,
    senderName: b.persona.name,
    text: b.text,
    kind: b.kind,
    done: idx < parsed.bubbles.length - 1,
    ...(b.sources ? { sources: b.sources } : {}),
  }));
};

// 计划中的六气泡夹具（12/24/48 字符分片的旧口径累计解析输入为 1,491,006 / 746,994 / 377,970）
const body = Array.from({ length: 6 }, (_, i) => `[${i % 2 ? '乙' : '甲'}]\n${'这是一条普通文本内容。'.repeat(90)}\n`).join('');
assert.equal(body.length, 5970);

function oldWorkload(text, slice) {
  let chars = 0;
  let prefix = '';
  for (let i = 0; i < text.length; i += slice) {
    prefix += text.slice(i, i + slice);
    chars += prefix.length;
  }
  return chars;
}

for (const slice of [12, 24, 48]) {
  test(`六气泡差分等价 + 工作量：${slice} 字符分片`, () => {
    const old = oracle(body, speakers);
    assert.equal(old.length, 6);
    const previewer = new TaggedStreamPreviewer(speakers);
    for (let i = 0; i < body.length; i += slice) {
      const p = previewer.append(body.slice(i, i + slice)).preview();
      // 差分等价：任意前缀的增量预览 == 旧路径对该前缀整段重扫的结果
      assert.deepEqual(p, oracle(body.slice(0, Math.min(i + slice, body.length)), speakers));
    }
    const final = previewer.preview();
    assert.deepEqual(final, old);
    const oldChars = oldWorkload(body, slice);
    assert.ok(
      previewer.processedChars <= oldChars * 0.3,
      `预览解析工作量 ${previewer.processedChars} 应比旧整段重扫 ${oldChars} 下降 ≥70%`,
    );
  });
}

test('旧 JSON 兼容路径：增量与整段等价', () => {
  const raw = '```json\n{"bubbles":[{"persona":"甲","text":"你好","kind":"text"},{"persona":"乙","text":"第二句';
  const one = new TaggedStreamPreviewer(speakers).append(raw).preview();
  for (const slice of [3, 7]) {
    const p = new TaggedStreamPreviewer(speakers);
    for (let i = 0; i < raw.length; i += slice) p.append(raw.slice(i, i + slice));
    assert.deepEqual(p.preview(), one);
  }
  assert.equal(one[0]?.text, '你好');
});

test('旧 JSON 兼容路径：首个大分片一次含完整行也不丢行（review 修复回归锁）', () => {
  // 行在 classifyHead 定型 jsonPossible 之前被提交的场景：一次喂入含完整 JSON 行，
  // 此前条件留底会丢掉已提交行，重组出残缺文档
  const raw = '```json\n{"bubbles":[{"persona":"甲","text":"第一行内容","kind":"text"},\n{"persona":"乙","text":"第二行","kind":"text"}]}';
  const one = new TaggedStreamPreviewer(speakers).append(raw).preview();
  assert.equal(one.length, 2, '两个气泡都应解析出来');
  assert.equal(one[0]?.text, '第一行内容');
  assert.equal(one[1]?.text, '第二行');
});

test('跨分片标签流：控制行、代码围栏、思考标签与来源', () => {
  const raw = [
    '﻿﻿<think>分析</think>',
    '[react: 🔥]',
    '[甲]',
    '先说结论',
    '```ts',
    'const a = 1;',
    '```',
    '[乙|voice]',
    '语音内容',
    '[source: 标题 | https://example.com/a?b=1]',
  ].join('\n');
  const previewer = new TaggedStreamPreviewer(speakers);
  for (let i = 0; i < raw.length; i += 5) {
    previewer.append(raw.slice(i, i + 5));
    assert.deepEqual(previewer.preview(), oracle(raw.slice(0, Math.min(i + 5, raw.length)), speakers));
  }
  const final = previewer.preview();
  assert.equal(final.length, 2);
  assert.equal(final[0].senderName, '甲');
  assert.equal(final[0].text.includes('const a = 1;'), true);
  assert.equal(final[1].kind, 'voice');
  assert.equal(final[1].sources[0].url, 'https://example.com/a?b=1');
  // 终态权威解析仍走 parseTaggedOutput（含表情反应），语义未被预览器改变
  const parsed = parseTaggedOutput(raw, speakers, false);
  assert.equal(parsed.reactEmoji, '🔥');
  assert.equal(parsed.bubbles.length, 2);
});

test('半截控制行在分片间被逐次抑制，闭合后生效', () => {
  const previewer = new TaggedStreamPreviewer(speakers);
  assert.deepEqual(previewer.append('[甲]\n第一句\n[').preview(), oracle('[甲]\n第一句\n[', speakers));
  assert.deepEqual(previewer.append('乙').preview(), oracle('[甲]\n第一句\n[乙', speakers));
  const done = previewer.append(']\n接茬').preview();
  assert.equal(done.length, 2);
  assert.equal(done[1].senderName, '乙');
});

test('reset 后状态干净（deep_scout 工具切段重开新预览）', () => {
  const previewer = new TaggedStreamPreviewer(speakers).append('[甲]\n半截');
  previewer.reset();
  const out = previewer.append('[乙]\n新一段').preview();
  assert.equal(out.length, 1);
  assert.equal(out[0].senderName, '乙');
  assert.equal(out[0].text, '新一段');
});
