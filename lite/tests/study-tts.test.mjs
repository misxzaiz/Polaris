/**
 * study-buddy 语音编排器单测：文本清洗 / 长文分片 / 队列构建 / 偏好存取 / 音色推荐。
 * 运行：node --test tests/study-tts.test.mjs（或 npm run test:file -- tests/study-tts.test.mjs）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanSpeechText, chunkText, sectionToQueueItems, buildQueue, queueIndexof,
  loadTtsPref, saveTtsPref, loadTtsPos, saveTtsPos, recommendVoice, TTS_HARD_LIMIT,
} from '../plugins/study-buddy/lib/tts-orchestrator.mjs';

test('cleanSpeechText：去 Markdown/URL/列表符并归一标点', () => {
  const raw = '## **核心概念**\n- 先看 [K线图](https://example.com/a)\n- 再看图。。\n这， 就是趋势!  ';
  const out = cleanSpeechText(raw);
  assert.ok(!out.includes('##'));
  assert.ok(!out.includes('**'));
  assert.ok(!out.includes('https://'));
  assert.ok(!out.includes('- 先看'));
  assert.ok(!out.includes('。。'));
  assert.ok(out.includes('，'));
  assert.ok(out.includes('。'));
});

test('cleanSpeechText：代码块整体去除、行内代码保留文字', () => {
  const out = cleanSpeechText('看这段 `close > open` 与下面代码\n```\nconst a=1\n```');
  assert.ok(!out.includes('const a=1'));
  assert.ok(out.includes('close > open'));
});

test('chunkText：短文不分片，长文按句边界切且每片不超上限', () => {
  const short = '第一句。第二句！';
  assert.deepEqual(chunkText(short), ['第一句。第二句！']);
  const long = Array.from({ length: 300 }, (_, i) => `这是第${i + 1}句话，讲一个很长的道理。`).join('');
  const chunks = chunkText(long, 500);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 500, `chunk too long: ${c.length}`);
  const joined = chunks.join('');
  assert.equal(joined.length, cleanSpeechText(long).length);
});

test('chunkText：无标点超长文本硬切', () => {
  const noPunct = '深'.repeat(2500);
  const chunks = chunkText(noPunct, 1000);
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every((c) => c.length <= 1000));
});

const mkSection = (h, blocks) => ({ h, blocks });
const mkLesson = (id, title, cat, secTitles) => ({
  id, title, cat, tags: [], createdAt: 0, updatedAt: 0, quiz: [],
  sections: secTitles.map((h) => mkSection(h, [{ type: 'text', text: `${h}的正文内容。` }])),
});

test('sectionToQueueItems：标题+正文合成、按需分片', () => {
  const items = sectionToQueueItems('l1', 0, mkSection('什么是K线', [{ type: 'text', text: 'K线记录开盘收盘。' }, { type: 'svg', svg: '<svg/>' }, { type: 'image', url: 'x.png', caption: '示例图' }]), { readTitle: true });
  assert.equal(items.length, 1);
  assert.equal(items[0].lessonId, 'l1');
  assert.equal(items[0].sectionIndex, 0);
  assert.ok(items[0].text.startsWith('什么是K线。'));
  assert.ok(items[0].text.includes('示例图')); // caption 读出来
  assert.ok(!items[0].text.includes('<svg/>')); // svg 不读
});

test('buildQueue：lesson 模式只含本篇；cat/all 模式从当前课开始接后续', () => {
  const a = mkLesson('a', '股票入门', '股票', ['s1', 's2']);
  const b = mkLesson('b', 'K线基础', '股票', ['t1']);
  const c = mkLesson('c', '高数', '数学', ['m1']);
  const qLesson = buildQueue([a, b, c], 'a', 'lesson');
  assert.equal(qLesson.length, 2);
  const qCat = buildQueue([a, b, c], 'b', 'cat');
  // b 1 段 + a 2 段 → 按项序列 ['b','a','a']；按课程去重顺序应为 ['b','a']
  assert.deepEqual([...new Set(qCat.map((q) => q.lessonId))], ['b', 'a']);
  assert.equal(qCat.length, 3);
  const qAll = buildQueue([a, b, c], 'c', 'all');
  assert.deepEqual([...new Set(qAll.map((q) => q.lessonId))], ['c', 'a', 'b']);
  assert.equal(qAll.length, 4);
  assert.ok(queueIndexof(qAll, qAll[1]) === 1);
  assert.ok(queueIndexof(qAll, null) === -1);
  // 循环语义：从 c 开始，a/b 都是“后续”
  assert.equal(qAll[0].lessonId, 'c');
});

test('偏好与断点：localStorage 存取与缺省', () => {
  const store = new Map();
  const fake = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  const p = loadTtsPref(fake);
  assert.equal(p.voice, 'mimo_default');
  assert.equal(p.mode, 'cat');
  assert.equal(p.autoNext, true);
  saveTtsPref({ ...p, voice: '白桦', mode: 'all' }, fake);
  assert.equal(loadTtsPref(fake).voice, '白桦');
  assert.equal(loadTtsPref(fake).mode, 'all');
  assert.equal(loadTtsPos(fake), null);
  saveTtsPos({ lessonId: 'a', sectionIndex: 2 }, fake);
  assert.deepEqual(loadTtsPos(fake), { lessonId: 'a', sectionIndex: 2 });
  // 坏 JSON 兜底
  store.set('study-buddy.tts-pref.v1', '{bad');
  assert.equal(loadTtsPref(fake).voice, 'mimo_default');
});

test('recommendVoice：分类映射到合适音色', () => {
  assert.equal(recommendVoice({ cat: '股票', title: 'K线' }).voice, '白桦');
  assert.equal(recommendVoice({ cat: '英语', title: '语法' }).voice, '茉莉');
  assert.equal(recommendVoice({ cat: '其他', title: '杂谈' }).voice, 'mimo_default');
});

test('上限常量合理（<= 服务端 2000 限制）', () => {
  assert.ok(TTS_HARD_LIMIT <= 2000 && TTS_HARD_LIMIT >= 1000);
});
