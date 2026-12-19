/**
 * study-buddy 语音编排器（纯函数核心，Node/浏览器通用，便于单测）。
 *
 * 职责：
 *  1. 文本清洗：去 Markdown 残留 / 多余空白 / 列表符号 / URL；标点归一化与去重，
 *     解决「标点听着奇怪不流畅」。
 *  2. 长文分片：按句子边界切到 <=maxLen（voice-tts 上限 2000，留余量），
 *     返回多个 chunk，顺序播放实现无缝连读。
 *  3. 朗读队列：把课程段落展开成扁平播放队列（lessonId/sectionIndex/chunkIndex），
 *     支持 next/seek、同分类/全局连播三档范围。
 *  4. 音色/风格配置：localStorage 用户偏好 + 每课 AI 推荐配置（kv 由服务端存）。
 */

export const TTS_HARD_LIMIT = 1800; // voice-tts 服务端上限 2000，留安全余量

/** 朗读风格预设（映射到 voice-tts 的 style 指令） */
export const SPEECH_STYLES = [
  { key: 'default', label: '默认自然', style: '' },
  { key: 'gentle', label: '温柔轻快', style: '温柔轻快地朗读' },
  { key: 'calm', label: '沉稳讲解', style: '语速平缓、沉稳清晰地讲解式朗读' },
  { key: 'news', label: '新闻播报', style: '像新闻播报一样字正腔圆地朗读' },
  { key: 'story', label: '故事讲述', style: '像讲故事一样生动自然地朗读' },
];

/** 可选音色（与 voice-tts 预置一致；服务端还有 /api/voice-tts/voices 可校验） */
export const VOICES = [
  { id: 'mimo_default', label: '默认（自动）' },
  { id: '冰糖', label: '冰糖（中文女）' },
  { id: '茉莉', label: '茉莉（中文女）' },
  { id: '苏打', label: '苏打（中文男）' },
  { id: '白桦', label: '白桦（中文男）' },
  { id: 'Mia', label: 'Mia（英文女）' },
  { id: 'Chloe', label: 'Chloe（英文女）' },
  { id: 'Milo', label: 'Milo（英文男）' },
  { id: 'Dean', label: 'Dean（英文男）' },
];

/**
 * 清洗单段朗读文本。
 * 规则：
 *  - 去 Markdown：** __ ` # > - 列表符号、[ ] 链接语法
 *  - 去 URL（读出来没意义）
 *  - 全角/半角标点归一：英文逗号句号在中文语境转全角
 *  - 连续标点去重（。。！！？？……→单发）
 *  - 中文句内多余空白合并
 */
export function cleanSpeechText(raw) {
  let t = String(raw ?? '');
  t = t.replace(/<[^>]+>/g, ' ');            // 兜底去 html 标签
  t = t.replace(/```[\s\S]*?```/g, ' ');      // 代码块整段去（读代码没意义）
  t = t.replace(/`([^`]*)`/g, '$1');
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');// 图片语法
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'); // 链接留文字
  t = t.replace(/https?:\/\/\S+/g, ' ');
  t = t.replace(/^\s{0,4}#{1,6}\s+/gm, '');   // 标题井号
  t = t.replace(/^\s*>\s?/gm, '');            // 引用符
  t = t.replace(/^\s*[-*•·]\s+/gm, '');       // 无序列表符
  t = t.replace(/^\s*\d+[.、)]\s+/gm, '');    // 有序列表符（保留数字本身可读性差，去掉符）
  t = t.replace(/[*_~]{1,3}/g, '');           // 强调符号
  t = t.replace(/([，。！？；：、])\1+/g, '$1'); // 连续同标点去重
  t = t.replace(/([,.;:!?])\1+/g, '$1');
  t = t.replace(/(?<=[\u4e00-\u9fff])\s*,\s*(?=[\u4e00-\u9fff])/g, '，');
  t = t.replace(/(?<=[\u4e00-\u9fff])\s*\.\s*(?=[\u4e00-\u9fff])/g, '。');
  t = t.replace(/[ \t]+/g, ' ');
  t = t.replace(/ ?\n ?/g, ' ');
  t = t.replace(/\s{2,}/g, ' ');
  return t.trim();
}

/** 按句子边界切分（中英句末标点 + 换行都算断点），尽量均匀不超 maxLen */
export function chunkText(text, maxLen = TTS_HARD_LIMIT) {
  const clean = cleanSpeechText(text);
  if (clean.length <= maxLen) return clean ? [clean] : [];
  const sentences = clean.split(/(?<=[。！？!?；;\n])/g).filter(Boolean);
  const chunks = [];
  let buf = '';
  const flush = () => { if (buf.trim()) chunks.push(buf.trim()); buf = ''; };
  for (const s of sentences) {
    // 单句超长：按逗号/顿号二级切
    if (s.length > maxLen) {
      for (const part of splitLongSentence(s, maxLen)) {
        if ((buf + part).length > maxLen) flush();
        buf += part;
        if (buf.length >= maxLen) flush();
      }
      continue;
    }
    if ((buf + s).length > maxLen) flush();
    buf += s;
  }
  flush();
  return chunks;
}

function splitLongSentence(s, maxLen) {
  const parts = s.split(/(?<=[，,、：:])/g).filter(Boolean);
  const out = [];
  let buf = '';
  for (const p of parts) {
    if (p.length > maxLen) {
      // 三级：硬切
      for (let i = 0; i < p.length; i += maxLen) out.push(p.slice(i, i + maxLen));
      buf = '';
      continue;
    }
    if ((buf + p).length > maxLen) { if (buf) out.push(buf); buf = p; }
    else buf += p;
  }
  if (buf) out.push(buf);
  return out;
}

/** 单段 → 播放队列项（含分片） */
export function sectionToQueueItems(lessonId, sectionIndex, section, { readTitle = true } = {}) {
  const body = (section.blocks ?? [])
    .map((b) => (b.type === 'text' || b.type === 'quote') ? b.text : ('caption' in b ? (b.caption ?? '') : ''))
    .filter(Boolean)
    .join('。');
  const title = section.h ?? '';
  const full = readTitle && title ? `${title}。${body}` : body;
  const chunks = chunkText(full);
  return chunks.map((text, ci) => ({
    lessonId,
    sectionIndex,
    chunkIndex: ci,
    chunkTotal: chunks.length,
    text,
  }));
}

/**
 * 构建连播队列。
 * mode: 'lesson' 本篇 | 'cat' 同分类连播 | 'all' 全局连播
 * lessons: [{id,title,cat,sections:[{h,blocks}]}]（至少含当前课全文；连播时提供后续课摘要+全文）
 */
export function buildQueue(lessons, currentLessonId, mode = 'lesson', opts = {}) {
  const list = Array.isArray(lessons) ? lessons : [];
  const curIdx = list.findIndex((l) => l.id === currentLessonId);
  if (curIdx < 0) return [];
  let pool = [list[curIdx]];
  if (mode === 'cat') {
    const cat = list[curIdx].cat;
    pool = list.filter((l) => l.cat === cat);
  } else if (mode === 'all') {
    pool = list;
  }
  const startAt = pool.findIndex((l) => l.id === currentLessonId);
  const ordered = [...pool.slice(startAt), ...pool.slice(0, startAt)]; // 从当前课开始循环后续
  const queue = [];
  for (const l of ordered) {
    for (let si = 0; si < (l.sections?.length ?? 0); si++) {
      queue.push(...sectionToQueueItems(l.id, si, l.sections[si], opts));
    }
  }
  return queue;
}

/** 队列中当前播放项下标（按 lessonId+sectionIndex+chunkIndex 定位） */
export function queueIndexof(queue, item) {
  if (!item) return -1;
  return queue.findIndex((q) => q.lessonId === item.lessonId && q.sectionIndex === item.sectionIndex && q.chunkIndex === item.chunkIndex);
}

/** 用户偏好存取（localStorage，浏览器侧） */
export const TTS_PREF_KEY = 'study-buddy.tts-pref.v1';
export function loadTtsPref(storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
  const fallback = { voice: 'mimo_default', styleKey: 'default', mode: 'cat', readTitle: true, autoNext: true };
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(TTS_PREF_KEY);
    if (!raw) return fallback;
    const j = JSON.parse(raw);
    return { ...fallback, ...j };
  } catch { return fallback; }
}
export function saveTtsPref(pref, storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
  if (!storage) return;
  try { storage.setItem(TTS_PREF_KEY, JSON.stringify(pref)); } catch { /* ignore */ }
}

/** 断点续听位置 */
export const TTS_POS_KEY = 'study-buddy.tts-pos.v1';
export function loadTtsPos(storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(TTS_POS_KEY);
    return raw ? JSON.parse(raw) : null; // {lessonId, sectionIndex}
  } catch { return null; }
}
export function saveTtsPos(pos, storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
  if (!storage) return;
  try { storage.setItem(TTS_POS_KEY, JSON.stringify(pos)); } catch { /* ignore */ }
}

/** 按课程内容推荐音色+风格（AI 工具与前端共用同一映射，AI 未接入时可作启发式兜底） */
export function recommendVoice(lesson) {
  const cat = String(lesson?.cat ?? '');
  const title = String(lesson?.title ?? '');
  const zhFemaleCats = ['英语', '文学', '写作'];
  const calmCats = ['股票', '基金', '理财', '编程'];
  if (zhFemaleCats.some((c) => cat.includes(c) || title.includes(c))) return { voice: '茉莉', styleKey: 'gentle', reason: '语言/文学类用女声更亲切' };
  if (calmCats.some((c) => cat.includes(c) || title.includes(c))) return { voice: '白桦', styleKey: 'calm', reason: '财经/技术类用沉稳男声更好懂' };
  return { voice: 'mimo_default', styleKey: 'default', reason: '通用内容用默认音色' };
}
