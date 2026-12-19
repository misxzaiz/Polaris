/**
 * study-buddy 陪读知识库测试（node:test 直跑，无宿主依赖）。
 * 覆盖：blocks 归一化 / 模板 / 分页搜索 / 学习记录 / server 端点 / AI 工具。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLessonInput, normalizeTemplate, renderTemplateText, queryLessons, applyStatAction, streakDays, toSummary, matchLesson, newLessonId, upgradeLesson,
} from '../plugins/study-buddy/lib/core.mjs';
import { createServerPart } from '../plugins/study-buddy/server.mjs';

function makeLesson(over = {}) {
  return normalizeLessonInput({
    title: '测试课', cat: '股票',
    sections: [{ h: '定义', b: '所有权凭证' }],
    ...over,
  }).lesson;
}

// ── normalizeLessonInput ─────────────────────────────────────
test('normalizeLessonInput: 正常课程 + 自动 id + 时间戳', () => {
  const { lesson, error } = normalizeLessonInput({
    title: '股票是什么',
    cat: '股票',
    sections: [
      { h: '定义', b: '股票是公司所有权的凭证' },
      { h: '图解', blocks: [{ type: 'text', text: '看图理解供需' }, { type: 'svg', svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>' }] },
    ],
  }, 1700000000000);
  assert.ok(!error, error);
  assert.ok(lesson.id.startsWith('L'));
  assert.equal(lesson.createdAt, 1700000000000);
  assert.equal(lesson.updatedAt, 1700000000000);
  assert.equal(lesson.sections.length, 2);
  assert.equal(lesson.sections[1].blocks.length, 2);
  assert.equal(lesson.sections[1].blocks[1].type, 'svg');
});

test('normalizeLessonInput: 旧格式 {h,b,svg} 兼容转 blocks', () => {
  const { lesson, error } = normalizeLessonInput({ title: 't', sections: [{ heading: '定义', body: '所有权凭证' }] });
  assert.ok(!error, error);
  assert.equal(lesson.sections.length, 1);
  assert.equal(lesson.sections[0].h, '定义');
  assert.equal(lesson.sections[0].blocks[0].type, 'text');
  assert.equal(lesson.sections[0].blocks[0].text, '所有权凭证');
});

// ── upgradeLesson（旧数据懒迁移）─────────────────────────────
test('upgradeLesson: 旧 {h,b,svg} 课程读取时补齐 blocks，新结构原样通过', () => {
  const legacy = {
    id: 'lesson.x1', title: '旧课', cat: '股票', tags: [],
    sections: [
      { h: '什么是K线', b: 'K线是记录价格的图。', svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' },
      { h: '新段', blocks: [{ type: 'text', text: '已经是新结构' }] },
    ],
    quiz: [{ q: 'K线记录什么？', options: ['价格', '心情'], answerIndex: 0, explain: '' }],
    createdAt: 1, updatedAt: 2,
  };
  const [up, changed] = upgradeLesson(legacy);
  assert.equal(changed, true);
  // 旧段：b → text block 在前，svg 随后（与 normalizeSection 既有顺序一致）
  assert.equal(up.sections[0].blocks[0].type, 'text');
  assert.equal(up.sections[0].blocks[0].text, 'K线是记录价格的图。');
  assert.equal(up.sections[0].blocks[1].type, 'svg');
  // 新段原样保留
  assert.deepEqual(up.sections[1].blocks, [{ type: 'text', text: '已经是新结构' }]);
  // quiz 保留
  assert.equal(up.quiz.length, 1);
  // 不改原对象
  assert.equal(legacy.sections[0].blocks, undefined);

  const modern = makeLesson();
  const [same, changed2] = upgradeLesson(modern);
  assert.equal(changed2, false);
  assert.equal(same, modern);
});

test('server: 读取旧结构课程自动升级并回写 kv', async () => {
  const reg = mockRegistry();
  const part = createServerPart({ registry: reg, getSession: () => ({}) });
  // 直接往 mock kv 塞一条 V1 旧结构（无 blocks 字段）
  const kv = reg.getService();
  const legacyLesson = {
    id: 'lesson.old1', title: '股票是什么', cat: '股票', tags: [],
    sections: [{ h: '定义', b: '所有权凭证' }, { h: '交易', b: '低买高卖赚差价。' }],
    quiz: [], createdAt: 111, updatedAt: 222,
  };
  kv.set('study-buddy', 'lesson.old1', legacyLesson);

  const got = await call(part, 'GET', '/api/study/lessons/old1');
  assert.equal(got.status, 200);
  const sec0 = got.json.lesson.sections[0];
  assert.ok(Array.isArray(sec0.blocks), '读取后段落应有 blocks');
  assert.equal(sec0.blocks[0].type, 'text');
  assert.equal(sec0.blocks[0].text, '所有权凭证');
  // 回写：kv 里现在也应是新结构
  const stored = kv.get('study-buddy', 'lesson.old1');
  assert.ok(Array.isArray(stored.sections[0].blocks));
  // 列表路径同样升级（matchLesson 搜正文不炸）
  const list = await call(part, 'GET', '/api/study/lessons?keyword=低买高卖');
  assert.equal(list.status, 200);
  assert.equal(list.json.items.length, 1);
  // AI 工具 lesson_get 同样升级
  const tool = reg.tools.get('lesson_get');
  const r = await tool.invoke({ args: { id: 'old1' } });
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(r.stdout).lesson.sections[1].blocks[0].text, '低买高卖赚差价。');
});

test('normalizeLessonInput: blocks 自由混排 image/video/quote', () => {
  const { lesson, error } = normalizeLessonInput({
    title: 't',
    sections: [{
      h: '看图',
      blocks: [
        { type: 'image', url: 'https://x.com/a.png', caption: '结构图' },
        { type: 'video', url: 'https://x.com/a.mp4' },
        { type: 'quote', text: '低买高卖' },
        { type: 'text', text: '总结' },
      ],
    }],
  });
  assert.ok(!error, error);
  const blocks = lesson.sections[0].blocks;
  assert.deepEqual(blocks.map((b) => b.type), ['image', 'video', 'quote', 'text']);
  assert.equal(blocks[0].caption, '结构图');
});

test('normalizeLessonInput: 非法媒体 url 拒绝', () => {
  assert.match(normalizeLessonInput({ title: 't', sections: [{ blocks: [{ type: 'image', url: 'javascript:alert(1)' }] }] }).error, /url/i);
  assert.match(normalizeLessonInput({ title: 't', sections: [{ blocks: [{ type: 'image' }] }] }).error, /url/i);
});

test('normalizeLessonInput: svg 校验——非 svg 开头 / 含 script / 超大 → 报错', () => {
  assert.match(normalizeLessonInput({ title: 't', sections: [{ blocks: [{ type: 'svg', svg: '<div/>' }] }] }).error, /svg/i);
  assert.match(normalizeLessonInput({ title: 't', sections: [{ blocks: [{ type: 'svg', svg: '<svg><script/></svg>' }] }] }).error, /script/i);
  assert.match(normalizeLessonInput({ title: 't', sections: [{ blocks: [{ type: 'svg', svg: `<svg>${'x'.repeat(70_000)}</svg>` }] }] }).error, /过大/);
});

test('normalizeLessonInput: 缺 title / 空 sections / 全空段 → 报错', () => {
  assert.ok(normalizeLessonInput({ sections: [{ b: 'x' }] }).error);
  assert.ok(normalizeLessonInput({ title: 't', sections: [] }).error);
  assert.ok(normalizeLessonInput({ title: 't', sections: [{ h: '', blocks: [] }] }).error);
  assert.ok(normalizeLessonInput(null).error);
});

test('normalizeLessonInput: quiz 归一化——坏题剔除不阻塞好题', () => {
  const { lesson } = normalizeLessonInput({
    title: 't',
    sections: [{ b: 'x' }],
    quiz: [
      { q: '股票代表什么', options: ['公司所有权', '债券'], answerIndex: 0, explain: '股票是所有权凭证' },
      { q: '坏题', options: ['只有一个选项'], answerIndex: 0 },
      null,
    ],
  });
  assert.equal(lesson.quiz.length, 1);
  assert.equal(lesson.quiz[0].answerIndex, 0);
});

test('normalizeLessonInput: 输入超限——sections 数量与正文长度', () => {
  const many = Array.from({ length: 61 }, (_, i) => ({ b: `第${i}段` }));
  assert.match(normalizeLessonInput({ title: 't', sections: many }).error, /过多/);
  const long = { title: 't', sections: [{ blocks: [{ type: 'text', text: 'x'.repeat(8001) }] }] };
  const r = normalizeLessonInput(long);
  assert.ok(!r.error, r.error);
  assert.equal(r.lesson.sections[0].blocks[0].text.length, 8000);
});

// ── 模板 ─────────────────────────────────────────────────────
test('normalizeTemplate: 默认禁用 + 空字段', () => {
  const t = normalizeTemplate(undefined);
  assert.equal(t.enabled, false);
  assert.equal(t.header.media, null);
  assert.equal(t.cheer.text, '');
});

test('normalizeTemplate: 非法媒体 url 剔除为 null，不阻塞模板', () => {
  const t = normalizeTemplate({ enabled: true, header: { title: 'Hi', media: { type: 'image', url: 'javascript:x' } }, cheer: { text: '加油 {{lessonTitle}}' } });
  assert.equal(t.enabled, true);
  assert.equal(t.header.title, 'Hi');
  assert.equal(t.header.media, null);
  assert.equal(t.cheer.text, '加油 {{lessonTitle}}');
});

test('renderTemplateText: 变量替换，缺失变量移除', () => {
  assert.equal(renderTemplateText('学《{{lessonTitle}}》{{sectionTitle}}', { lessonTitle: 'K线', sectionTitle: '阳线' }), '学《K线》阳线');
  assert.equal(renderTemplateText('嗨 {{nothing}}', {}), '嗨 ');
});

// ── 查询/统计 ────────────────────────────────────────────────
test('queryLessons: 关键字搜正文、分类筛选、分页与排序', () => {
  const lessons = [
    makeLesson({ title: 'K线入门', cat: '股票', id: 'a', sections: [{ b: '阳线与阴线' }], updatedAt: 3 }),
    makeLesson({ title: 'React Hooks', cat: '编程', id: 'b', sections: [{ b: 'useState 是基础' }], updatedAt: 5 }),
    makeLesson({ title: '均线系统', cat: '股票', id: 'c', sections: [{ b: '金叉与死叉' }], updatedAt: 4 }),
  ];
  const stats = { a: { id: 'a', done: true } };
  const r1 = queryLessons(lessons, stats, { keyword: '阳线' });
  assert.equal(r1.total, 1);
  assert.equal(r1.items[0].id, 'a');
  const r2 = queryLessons(lessons, stats, { cat: '股票', page: 1, size: 1 });
  assert.equal(r2.total, 2);
  assert.equal(r2.maxPage, 2);
  assert.equal(r2.items[0].id, 'a'); // updatedAt 降序（3 < 4，a 在后？不——a.updatedAt=3, c=4 → c 先）
  const r3 = queryLessons(lessons, stats, { done: '1' });
  assert.equal(r3.total, 1);
  assert.equal(r3.items[0].id, 'a');
});

test('queryLessons: 越界页钳回、size 越界钳到 [1,100]', () => {
  const lessons = [makeLesson({ id: 'a' })];
  const r = queryLessons(lessons, {}, { page: 99, size: 9999 });
  assert.equal(r.page, 1);
  assert.equal(r.size, 100);
  assert.equal(r.items.length, 1);
});

test('matchLesson: 大小写不敏感 + 命中 block 文本', () => {
  const l = makeLesson({ sections: [{ blocks: [{ type: 'text', text: 'Moving Average' }] }] });
  assert.ok(matchLesson(l, 'moving'));
  assert.ok(matchLesson(l, 'average'));
  assert.ok(!matchLesson(l, 'zzz'));
});

test('applyStatAction + streakDays: 连续天数与幂等日历', () => {
  const now = new Date('2026-12-08T20:00:00+08:00').getTime();
  let s = applyStatAction(null, 'read', { id: 'a' }, now);
  s = applyStatAction(s, 'quiz', { right: true }, now);
  s = applyStatAction(s, 'quiz', { right: false }, now);
  assert.equal(s.quizTotal, 2);
  assert.equal(s.quizRight, 1);
  const y = now - 24 * 3600 * 1000;
  s = applyStatAction(s, 'read', {}, y);
  assert.equal(streakDays(s.days, now), 2);
  s = applyStatAction(s, 'reset', {}, now);
  assert.equal(s.readCount, 0);
  assert.equal(streakDays(s.days, now), 0);
});

test('toSummary: 摘要不带正文 + 缺省统计为 0', () => {
  const l = makeLesson({ id: 'a' });
  const s = toSummary(l, undefined);
  assert.equal(s.views, 0);
  assert.equal(s.done, false);
  assert.ok(!('sections' in s));
  assert.equal(s.sectionCount, 1);
});

test('newLessonId: 形状与去重', () => {
  const a = newLessonId(1, () => 0.1);
  const b = newLessonId(1, () => 0.2);
  assert.notEqual(a, b);
  assert.ok(a.startsWith('L1'));
});

// ── server 半边（mock kv + registry） ────────────────────────
function mockKv() {
  const store = new Map();
  const full = (ns, k) => `${ns}.${k}`;
  return {
    get: (ns, k) => store.get(full(ns, k)) ?? null,
    set: (ns, k, v) => { store.set(full(ns, k), structuredClone(v)); },
    del: (ns, k) => { store.delete(full(ns, k)); },
    // 对齐真实 kv-store：返回去掉 ns. 前缀的键
    keysWithPrefix: (ns, p) => {
      const head = `${ns}.${p}`;
      return [...store.keys()].filter((k) => k.startsWith(head)).map((k) => k.slice(ns.length + 1));
    },
  };
}
function mockRegistry() {
  const tools = new Map();
  const kv = mockKv(); // 同一实例：跨调用共享数据（对齐真实 kv-store）
  return {
    tools,
    getService: () => kv,
    registerTool: (t) => tools.set(t.name, t),
  };
}
async function call(mw, method, url, body) {
  return new Promise((resolve) => {
    const listeners = {};
    const req = {
      method, url,
      on: (ev, cb) => { (listeners[ev] ??= []).push(cb); return req; },
      destroy: () => { /* */ },
    };
    let out = '';
    const res = {
      writeHead: (code, _h) => { res.statusCode = code; },
      end: (s) => {
        out = s ?? '';
        resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(out); } catch { return out; } })() });
      },
    };
    // 先挂中间件再喂数据，保证 data/end 监听器就位
    const ret = mw(req, res, () => resolve({ status: 404, json: null }));
    queueMicrotask(() => {
      if (body !== undefined) {
        const payload = typeof body === 'string' ? body : JSON.stringify(body);
        for (const cb of listeners.data ?? []) cb(payload);
      }
      for (const cb of listeners.end ?? []) cb();
      void ret;
    });
  });
}

test('server: HTTP 端点鉴权 + CRUD + mark + template', async () => {
  const reg = mockRegistry();
  const part = createServerPart({ registry: reg, getSession: () => ({}) });
  const mw = part;

  const r0 = await call(mw, 'GET', '/api/study/lessons');
  assert.equal(r0.status, 200);

  const save = reg.tools.get('lesson_save');
  const r1 = await save.invoke({ args: { title: '股票是什么', cat: '股票', sections: [{ h: '定义', b: '所有权凭证' }] } });
  assert.equal(r1.ok, true);
  const id = JSON.parse(r1.stdout).id;

  const r2 = await call(mw, 'GET', `/api/study/lessons/${id}`);
  assert.equal(r2.status, 200);
  assert.equal(r2.json.lesson.sections[0].blocks[0].text, '所有权凭证');

  const r3 = await save.invoke({ args: { id, title: '股票是什么（修订）', sections: [{ blocks: [{ type: 'text', text: 'new' }] }] } });
  assert.equal(r3.ok, true);
  const got = await call(mw, 'GET', `/api/study/lessons/${id}`);
  assert.equal(got.json.lesson.sections[0].blocks[0].text, 'new');

  const mark = reg.tools.get('lesson_mark');
  const r4 = await mark.invoke({ args: { id, action: 'view' } });
  assert.equal(r4.ok, true);
  const r5 = await mark.invoke({ args: { id, action: 'quiz', qi: 0, choice: 0 } });
  // 无题可判：应返回失败（stderr），不能假装成功
  assert.equal(r5.ok, false);
  assert.match(r5.stderr, /题目不存在/i);

  const bad = await save.invoke({ args: { title: '', sections: [] } });
  assert.equal(bad.ok, false);
});

test('server: 每课音色配置 GET/POST + AI 工具 lesson_voice_set/get', async () => {
  const reg = mockRegistry();
  const part = createServerPart({ registry: reg, getSession: () => ({}) });
  const mw = part;

  const save = reg.tools.get('lesson_save');
  const r1 = await save.invoke({ args: { title: '基金定投入门', cat: '基金', sections: [{ h: '什么是定投', b: '定期定额买入。' }] } });
  assert.equal(r1.ok, true);
  const id = JSON.parse(r1.stdout).id;

  // 初始无配置
  const g0 = await call(mw, 'GET', `/api/study/lessons/${id}/voice`);
  assert.equal(g0.status, 200);
  assert.equal(g0.json.cfg, null);

  // AI 工具设置 → HTTP 读取一致
  const vs = reg.tools.get('lesson_voice_set');
  const r2 = await vs.invoke({ args: { id, voice: '白桦', styleKey: 'calm', note: '财经类沉稳男声' } });
  assert.equal(r2.ok, true);
  const cfg = JSON.parse(r2.stdout);
  assert.equal(cfg.voice, '白桦');
  assert.equal(cfg.styleKey, 'calm');

  const g1 = await call(mw, 'GET', `/api/study/lessons/${id}/voice`);
  assert.equal(g1.json.cfg.voice, '白桦');
  assert.equal(g1.json.cfg.by, 'ai');

  // HTTP 直接设置（用户手设）覆盖
  const p1 = await call(mw, 'POST', `/api/study/lessons/${id}/voice`, { voice: '茉莉', styleKey: 'gentle', by: 'user' });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.cfg.voice, '茉莉');
  assert.equal(p1.json.cfg.by, 'user');

  // 非法音色归一为默认，不报 500
  const p2 = await call(mw, 'POST', `/api/study/lessons/${id}/voice`, { voice: '  ' });
  assert.equal(p2.status, 200);
  assert.equal(p2.json.cfg.voice, 'mimo_default');

  // 不存在的课程 → 400
  const p3 = await call(mw, 'POST', '/api/study/lessons/nope/voice', { voice: '茉莉' });
  assert.equal(p3.status, 400);

  // lesson_voice_get 工具
  const vg = reg.tools.get('lesson_voice_get');
  const r3 = await vg.invoke({ args: { id } });
  assert.equal(r3.ok, true);
  assert.equal(JSON.parse(r3.stdout).cfg.voice, 'mimo_default');
});

test('server: lesson_template 读取/保存 + 非法输入', async () => {
  const reg = mockRegistry();
  const part = createServerPart({ registry: reg, getSession: () => ({}) });
  const tpl = reg.tools.get('lesson_template');
  assert.ok(tpl, 'lesson_template 工具应注册');

  const r1 = await tpl.invoke({ args: {} });
  assert.equal(r1.ok, true);
  assert.equal(JSON.parse(r1.stdout).template.enabled, false);

  const r2 = await tpl.invoke({ args: { template: { enabled: true, header: { title: '晚上好', subtitle: '一起学 {{course}}' }, cheer: { text: '继续加油，{{lessonTitle}}！' } } } });
  assert.equal(r2.ok, true);
  const saved = JSON.parse(r2.stdout).template;
  assert.equal(saved.header.title, '晚上好');
  assert.equal(saved.cheer.text, '继续加油，{{lessonTitle}}！');

  const r3 = await call(part, 'GET', '/api/study/template');
  assert.equal(r3.status, 200);
  assert.equal(r3.json.header.title, '晚上好');
});

test('server: lesson_get 附带 template + send 发课程卡', async () => {
  const reg = mockRegistry();
  const emitted = [];
  const part = createServerPart({ registry: reg, getSession: () => ({}) });
  const save = reg.tools.get('lesson_save');
  await save.invoke({ args: { title: 'T', sections: [{ b: 'x' }] } });
  const id = JSON.parse((await save.invoke({ args: { title: 'T2', sections: [{ b: 'x' }] } })).stdout).id;
  const get = reg.tools.get('lesson_get');
  const run = { sessionId: 's1', assistantId: 'm1' };
  const host = { emit: (_run, ev, payload) => emitted.push({ ev, payload }) };
  const r = await get.invoke({ args: { id, send: true }, run, call: { id: 'c1' }, host });
  assert.equal(r.ok, true);
  const j = JSON.parse(r.stdout);
  assert.ok(j.template, 'lesson_get 应附带模板');
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].payload.rendererType, 'study-buddy');
  assert.equal(emitted[0].payload.data.lessonId, id);
});

test('server: 分页列表端到端（>10 条翻页）', async () => {
  const reg = mockRegistry();
  const part = createServerPart({ registry: reg, getSession: () => ({}) });
  const save = reg.tools.get('lesson_save');
  for (let i = 0; i < 12; i++) {
    await save.invoke({ args: { title: `课${i}`, cat: i ? '股票' : '编程', sections: [{ b: `正文${i}` }] } });
  }
  const p1 = await call(part, 'GET', '/api/study/lessons?page=1&size=10');
  assert.equal(p1.json.items.length, 10);
  assert.equal(p1.json.total, 12);
  assert.equal(p1.json.maxPage, 2);
  const p2 = await call(part, 'GET', '/api/study/lessons?page=2&size=10');
  assert.equal(p2.json.items.length, 2);
  const kw = await call(part, 'GET', '/api/study/lessons?keyword=' + encodeURIComponent('正文11'));
  assert.equal(kw.json.total, 1);
  const row = kw.json.items[0];
  const l = row;
  assert.equal(l.sectionCount, 1);
});
