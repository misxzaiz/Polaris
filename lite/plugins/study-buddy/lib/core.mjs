/**
 * study-buddy 陪读知识库 —— 纯逻辑内核（无 Node 依赖，server 半边与测试共用）。
 *
 * 数据模型（存 kv-store，namespace='study-buddy'）：
 *   lesson.<id>  = Lesson            课程卡（blocks 自由混排 + 小测）
 *   stat.<id>    = LessonStat        学习记录（浏览/已读/答题/日历）
 *   template                     = PanelTemplate    用户自定义模板（欢迎区/鼓励位，100% 自定义）
 *
 * 设计要点：
 * - sections 兼容旧格式 {h,b,svg}，内部统一转为 blocks；
 * - block.type ∈ text|image|video|svg|quote，一段内可任意混排、顺序保留；
 * - 模板支持变量 {{lessonTitle}} {{sectionTitle}} {{course}}，无预设模板；
 * - id 稳定：save 带 id 覆盖更新，不带则生成；
 * - 搜索：title/cat/正文（含 block 文本）不区分大小写；
 * - 分页：page 从 1 起，size ∈ [1,100]。
 */

export const NS = 'study-buddy';
export const LESSON_PREFIX = 'lesson.';
export const STAT_PREFIX = 'stat.';
export const TEMPLATE_KEY = 'template';

export const MAX_TITLE = 120;
export const MAX_CAT = 40;
export const MAX_SECTIONS = 60;
export const MAX_SECTION_TEXT = 8000;
export const MAX_SVG = 64 * 1024; // 单段 SVG 上限 64KB
export const MAX_QUIZ = 20;
export const MAX_BLOCKS = 12; // 单段 block 数上限
export const MAX_MEDIA_URL = 2048;
export const MAX_TEMPLATE_JSON = 200 * 1024; // 模板（含用户图片 dataURL）上限 200KB

const BLOCK_TYPES = ['text', 'image', 'video', 'svg', 'quote'];

/** 生成课程 id：可读前缀 + 时间戳 + 随机尾巴 */
export function newLessonId(now = Date.now(), rand = Math.random) {
  const r = Math.floor(rand() * 1e6).toString(36).padStart(4, '0');
  return `L${now.toString(36)}${r}`;
}

const asTrimmed = (v) => String(v ?? '').trim();

function checkSvg(s, label) {
  const t = s.trim();
  if (t.length > MAX_SVG) throw new Error(`${label} SVG 过大（>${MAX_SVG} bytes）`);
  if (!/^<svg[\s>]/i.test(t)) throw new Error(`${label} 必须是 <svg> 开头`);
  if (/<script/i.test(t)) throw new Error('SVG 内不允许 <script>');
  return t;
}

function checkMediaUrl(u, label) {
  const t = asTrimmed(u);
  if (!t) throw new Error(`${label} 缺少 url`);
  if (t.length > MAX_MEDIA_URL) throw new Error(`${label} url 过长`);
  if (!/^(https?:\/\/|data:image\/|\/api\/media\/)/i.test(t)) {
    throw new Error(`${label} url 仅支持 http(s)/data:image/站点媒体直链`);
  }
  return t;
}

/** 归一化单个 block；非法返回 null（宽松剔除，不阻塞整课） */
export function normalizeBlock(raw, label = 'block') {
  if (!raw || typeof raw !== 'object') return null;
  const type = asTrimmed(raw.type).toLowerCase();
  if (!BLOCK_TYPES.includes(type)) return null;
  if (type === 'text' || type === 'quote') {
    const text = asTrimmed(raw.text ?? raw.b ?? raw.body).slice(0, MAX_SECTION_TEXT);
    if (!text) return null;
    return { type, text };
  }
  if (type === 'image' || type === 'video') {
    const url = checkMediaUrl(raw.url ?? raw.src, label);
    const caption = asTrimmed(raw.caption).slice(0, 300);
    const size = asTrimmed(raw.size).toLowerCase() === 'thumb' ? 'thumb' : '';
    return size ? { type, url, caption, size } : { type, url, caption };
  }
  // svg
  const svg = typeof raw.svg === 'string' ? checkSvg(raw.svg, label) : '';
  if (!svg) return null;
  return { type: 'svg', svg };
}

/** 归一化分段：兼容旧 {h,b,svg}；新格式 {h, blocks:[...]}；混用时旧字段排在最前 */
export function normalizeSection(raw, i) {
  if (!raw || typeof raw !== 'object') return null;
  const h = asTrimmed(raw.h ?? raw.heading).slice(0, MAX_TITLE);
  const blocks = [];
  const rawBlocks = Array.isArray(raw.blocks) ? raw.blocks : [];
  for (let j = 0; j < rawBlocks.length && blocks.length < MAX_BLOCKS; j++) {
    let b;
    try { b = normalizeBlock(rawBlocks[j], `第 ${i + 1} 段第 ${j + 1} 个块`); } catch (e) { throw new Error(e.message); }
    if (b) blocks.push(b);
  }
  // 旧格式兼容：b → text block，svg → svg block（排最前，保持旧视觉顺序：图上文下）
  const bText = asTrimmed(raw.b ?? raw.body);
  const bSvg = typeof raw.svg === 'string' && raw.svg.trim() ? raw.svg.trim() : '';
  if (bSvg) {
    try { blocks.unshift({ type: 'svg', svg: checkSvg(bSvg, `第 ${i + 1} 段配图`) }); } catch (e) { throw new Error(e.message); }
  }
  if (bText) blocks.unshift({ type: 'text', text: bText.slice(0, MAX_SECTION_TEXT) });
  if (!h && !blocks.length) return null;
  return { h, blocks };
}

/** 归一化小测题 */
export function normalizeQuizItem(raw, i) {
  if (!raw || typeof raw !== 'object') return null;
  const q = asTrimmed(raw.q ?? raw.question).slice(0, 500);
  const options = Array.isArray(raw.options) ? raw.options.map((o) => asTrimmed(o).slice(0, 200)).filter(Boolean) : [];
  const ai = Number(raw.answerIndex);
  const exp = asTrimmed(raw.explain).slice(0, 500);
  if (!q || options.length < 2) return null;
  if (!Number.isInteger(ai) || ai < 0 || ai >= options.length) return null;
  return { q, options, answerIndex: ai, explain: exp };
}

/** 归一化用户自定义模板（无预设；全空 = 使用面板内置极简默认） */
export function normalizeTemplate(raw) {
  if (!raw || typeof raw !== 'object') return { enabled: false, header: { title: '', subtitle: '', media: null }, cheer: { text: '', media: null } };
  const media = (m) => {
    if (!m || typeof m !== 'object') return null;
    const type = asTrimmed(m.type).toLowerCase() === 'video' ? 'video' : 'image';
    try {
      const url = checkMediaUrl(m.url, '模板配图');
      return { type, url };
    } catch { return null; }
  };
  const t = {
    enabled: !!raw.enabled,
    header: {
      title: asTrimmed(raw.header?.title).slice(0, 120),
      subtitle: asTrimmed(raw.header?.subtitle).slice(0, 300),
      media: media(raw.header?.media),
    },
    cheer: {
      text: asTrimmed(raw.cheer?.text).slice(0, 500),
      media: media(raw.cheer?.media),
    },
  };
  return t;
}

/** 模板变量渲染：支持 {{lessonTitle}} {{sectionTitle}} {{course}}；未提供时移除整个占位符所在花括号对 */
export function renderTemplateText(text, vars = {}) {
  return String(text ?? '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => {
    const v = vars[k];
    return v == null ? '' : String(v);
  });
}

/** 归一化完整课程输入 → { lesson, error } */
/**
 * 旧结构课程懒升级：V1 早期存的是 {h,b,svg} 段落（无 blocks 字段），
 * 新面板直接渲染 s.blocks 会 undefined.map 崩掉。读取路径先过这里，
 * 把旧段落补齐成 {h, blocks:[...]}（b→text、svg→svg block），命中即回写 kv。
 * 返回 [lesson, changed]：已是新结构则 changed=false 原样返回。
 */
export function upgradeLesson(lesson) {
  if (!lesson || typeof lesson !== 'object' || !Array.isArray(lesson.sections)) return [lesson, false];
  let changed = false;
  const sections = lesson.sections.map((s) => {
    if (s && typeof s === 'object' && Array.isArray(s.blocks)) {
      // 已是 blocks 结构：原样保留
      return s;
    }
    changed = true;
    const sec = normalizeSection(s, 0);
    return sec ?? { h: asTrimmed(s?.h ?? s?.heading).slice(0, MAX_TITLE), blocks: [{ type: 'text', text: asTrimmed(s?.b ?? s?.body).slice(0, MAX_SECTION_TEXT) }].filter((b) => b.text) };
  });
  if (!changed) return [lesson, false]; // 全是新结构：原引用返回，不做无谓拷贝
  const quiz = Array.isArray(lesson.quiz)
    ? lesson.quiz.filter((q) => q && typeof q === 'object')
    : lesson.quiz;
  return [{ ...lesson, sections, quiz }, true];
}

export function normalizeLessonInput(input, now = Date.now()) {
  if (!input || typeof input !== 'object') return { error: '课程数据必须是对象' };
  const title = asTrimmed(input.title).slice(0, MAX_TITLE);
  if (!title) return { error: 'title 必填' };
  const cat = asTrimmed(input.cat ?? input.category ?? '未分类').slice(0, MAX_CAT) || '未分类';

  const rawSections = Array.isArray(input.sections) ? input.sections : [];
  if (!rawSections.length) return { error: 'sections 至少需要 1 段' };
  if (rawSections.length > MAX_SECTIONS) return { error: `sections 过多（>${MAX_SECTIONS} 段）` };
  const sections = [];
  for (let i = 0; i < rawSections.length; i++) {
    let sec;
    try { sec = normalizeSection(rawSections[i], i); } catch (e) { return { error: e.message }; }
    if (sec) sections.push(sec);
  }
  if (!sections.length) return { error: 'sections 内容全为空' };

  const rawQuiz = Array.isArray(input.quiz) ? input.quiz : [];
  if (rawQuiz.length > MAX_QUIZ) return { error: `quiz 过多（>${MAX_QUIZ} 题）` };
  const quiz = [];
  for (let i = 0; i < rawQuiz.length; i++) {
    const q = normalizeQuizItem(rawQuiz[i], i);
    if (q) quiz.push(q);
  }

  const tags = Array.isArray(input.tags)
    ? [...new Set(input.tags.map((t) => asTrimmed(t).slice(0, 24)).filter(Boolean))].slice(0, 10)
    : [];

  const lesson = {
    id: asTrimmed(input.id) || newLessonId(now),
    title,
    cat,
    tags,
    sections,
    quiz,
    createdAt: Number(input.createdAt) > 0 ? Number(input.createdAt) : now,
    updatedAt: now,
  };
  return { lesson };
}

/** 全库课程摘要行（列表用，不含正文） */
export function toSummary(lesson, stat) {
  return {
    id: lesson.id,
    title: lesson.title,
    cat: lesson.cat,
    tags: lesson.tags ?? [],
    sectionCount: lesson.sections.length,
    quizCount: lesson.quiz.length,
    views: stat?.views ?? 0,
    readCount: stat?.readCount ?? 0,
    quizRight: stat?.quizRight ?? 0,
    quizTotal: stat?.quizTotal ?? 0,
    lastAt: stat?.lastAt ?? null,
    done: !!stat?.done,
    createdAt: lesson.createdAt,
    updatedAt: lesson.updatedAt,
  };
}

/** 搜索匹配：title / cat / tags / 正文（含 block 文本），不区分大小写 */
export function matchLesson(lesson, keyword) {
  const kw = asTrimmed(keyword).toLowerCase();
  if (!kw) return true;
  if (lesson.title.toLowerCase().includes(kw)) return true;
  if (lesson.cat.toLowerCase().includes(kw)) return true;
  if ((lesson.tags ?? []).some((t) => t.toLowerCase().includes(kw))) return true;
  return lesson.sections.some((s) =>
    s.h.toLowerCase().includes(kw) ||
    s.blocks.some((b) => (b.text ?? '').toLowerCase().includes(kw)));
}

/**
 * 列表查询：过滤 → 排序（updatedAt 降序）→ 分页。
 */
export function queryLessons(lessons, stats, query = {}) {
  const kw = asTrimmed(query.keyword);
  const cat = asTrimmed(query.cat);
  const doneFilter = query.done;
  let arr = lessons.filter((l) => {
    if (cat && l.cat !== cat) return false;
    if (doneFilter === true || doneFilter === '1' || doneFilter === 1) {
      if (!stats[l.id]?.done) return false;
    } else if (doneFilter === false || doneFilter === '0' || doneFilter === 0) {
      if (stats[l.id]?.done) return false;
    }
    return matchLesson(l, kw);
  });
  arr.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const total = arr.length;
  const size = Math.min(Math.max(Number(query.size) || 10, 1), 100);
  const maxPage = Math.max(1, Math.ceil(total / size));
  const page = Math.min(Math.max(Number(query.page) || 1, 1), maxPage);
  const start = (page - 1) * size;
  return { items: arr.slice(start, start + size), total, page, size, maxPage };
}

export function emptyStat(id) {
  return { id, views: 0, readCount: 0, quizRight: 0, quizTotal: 0, days: [], lastAt: null, done: false };
}

function todayKey(now = Date.now()) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 学习记录更新（纯函数）：action ∈ view|read|quiz|done|reset。
 */
export function applyStatAction(stat, action, args = {}, now = Date.now()) {
  const s = stat ?? emptyStat(args.id ?? '');
  const next = { ...s, days: [...(s.days ?? [])] };
  const day = todayKey(now);
  switch (action) {
    case 'view':
      next.views = (next.views ?? 0) + 1;
      next.lastAt = now;
      break;
    case 'read': {
      next.readCount = (next.readCount ?? 0) + 1;
      next.lastAt = now;
      if (!next.days.includes(day)) {
        next.days.push(day);
        next.days.sort();
        if (next.days.length > 400) next.days = next.days.slice(-400);
      }
      break;
    }
    case 'quiz': {
      const right = !!args.right;
      next.quizTotal = (next.quizTotal ?? 0) + 1;
      if (right) next.quizRight = (next.quizRight ?? 0) + 1;
      next.lastAt = now;
      if (!next.days.includes(day)) {
        next.days.push(day);
        next.days.sort();
      }
      break;
    }
    case 'done':
      next.done = args.done === undefined ? true : !!args.done;
      next.lastAt = now;
      break;
    case 'reset':
      return { ...emptyStat(s.id), lastAt: s.lastAt };
    default:
      throw new Error(`未知学习记录 action: ${action}`);
  }
  return next;
}

/** 连续学习天数 */
export function streakDays(days, now = Date.now()) {
  if (!Array.isArray(days) || !days.length) return 0;
  const set = new Set(days);
  const d = new Date(now);
  const key = (x) => {
    const p = (n) => String(n).padStart(2, '0');
    return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`;
  };
  if (!set.has(key(d))) d.setDate(d.getDate() - 1);
  let n = 0;
  while (set.has(key(d))) {
    n += 1;
    d.setDate(d.getDate() - 1);
  }
  return n;
}

/** 课程 JSON 安全体积检查（kv 单键 1MB 上限内再留余量） */
export function lessonTooLarge(lesson) {
  try { return Buffer ? Buffer.byteLength(JSON.stringify(lesson), 'utf8') > 900 * 1024 : false; }
  catch { return JSON.stringify(lesson).length > 900 * 1024; }
}

/** 模板 JSON 体积检查 */
export function templateTooLarge(t) {
  try { return Buffer ? Buffer.byteLength(JSON.stringify(t), 'utf8') > MAX_TEMPLATE_JSON : false; }
  catch { return JSON.stringify(t).length > MAX_TEMPLATE_JSON; }
}
