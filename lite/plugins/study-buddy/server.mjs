/**
 * study-buddy 服务端半边：陪读知识库（课程卡 + 学习记录）。
 *
 * 存储：kv-store service（sqlite），不自建表。namespace='study-buddy'。
 *
 * HTTP 面（cookie 门禁，对齐 cron-agent/kv-store 纪律）：
 *   GET  /api/study/lessons?keyword&cat&page&size&done → 分页摘要列表 + 统计
 *   GET  /api/study/lessons/:id                        → 课程全文 + 记录
 *   POST /api/study/lessons                            → 保存/更新课程（面板/导入）
 *   POST /api/study/lessons/:id/delete                 → 删除课程（连记录）
 *   POST /api/study/lessons/:id/mark                   → 记录浏览/已读/答题/完成
 *   GET  /api/study/stats                              → 总览（总数/已学/正确率/连续天数）
 *
 * AI 工具（registry.registerTool，免审批读写本插件自己的数据）：
 *   lesson_save / lesson_list / lesson_get / lesson_mark
 *
 * artifact：lesson_get 在对话里可直接发「课程卡」产物（rendererType='study-buddy'），
 * 用户点开即进面板对应课（chat-lite ArtifactSlot 查表渲染）。
 */
import { createRequire } from 'node:module';
import {
  NS, LESSON_PREFIX, STAT_PREFIX, TEMPLATE_KEY,
  normalizeLessonInput, normalizeTemplate, toSummary, queryLessons, applyStatAction, streakDays, emptyStat, lessonTooLarge, templateTooLarge, upgradeLesson,
} from './lib/core.mjs';

const require = createRequire(import.meta.url);
// 版本号取宿主 package.json（面板展示用）；读取失败不阻塞装配。
let HOST_VERSION = '';
try { HOST_VERSION = String(require('../../package.json').version ?? ''); } catch { /* */ }

const BODY_LIMIT = 1100 * 1024; // kv 单键 1MB + JSON 包装余量
const FEEDBACK_CAP = 8 * 1024;

function lessonKey(id) { return `${LESSON_PREFIX}${id}`; }
function statKey(id) { return `${STAT_PREFIX}${id}`; }

export function createServerPart(options = {}) {
  const getSession = options.getSession;
  const registry = options.registry;

  // kv 经 service 表取用（kv-store 未装时功能整体降级，不拖垮宿主）
  const kv = () => {
    const s = registry?.getService?.('kv-store') ?? null;
    if (!s) throw new Error('kv-store 服务不可用（检查 kv-store 插件是否启用）');
    return s;
  };

  // ── 存储访问 ──────────────────────────────────────────────
  // 读取统一过 upgradeLesson：旧 {h,b,svg} 段落自动补成 blocks 结构并回写（懒迁移）。
  function loadLesson(id) {
    const raw = kv().get(NS, lessonKey(id));
    if (!raw) return raw;
    const [lesson, changed] = upgradeLesson(raw);
    if (changed) {
      try { kv().set(NS, lessonKey(id), lesson); } catch { /* 回写失败不阻塞读取 */ }
    }
    return lesson;
  }
  function loadStat(id) {
    return kv().get(NS, statKey(id)) ?? emptyStat(id);
  }
  function allLessons() {
    const out = [];
    for (const k of kv().keysWithPrefix(NS, LESSON_PREFIX)) {
      const raw = kv().get(NS, k);
      if (!raw || !raw.id) continue;
      const [l, changed] = upgradeLesson(raw);
      if (changed) {
        try { kv().set(NS, lessonKey(raw.id), l); } catch { /* 同上 */ }
      }
      out.push(l);
    }
    return out;
  }
  function allStats() {
    const map = {};
    for (const k of kv().keysWithPrefix(NS, STAT_PREFIX)) {
      const s = kv().get(NS, k);
      if (s && s.id) map[s.id] = s;
    }
    return map;
  }
  function saveLesson(lesson) {
    if (lessonTooLarge(lesson)) throw new Error('课程体积过大（序列化后 > 900KB），请精简配图');
    kv().set(NS, lessonKey(lesson.id), lesson);
  }

  // ── 业务动作（HTTP 与 AI 工具共用同一权威） ────────────────
  function listLessons(query) {
    const lessons = allLessons();
    const stats = allStats();
    const { items, total, page, size, maxPage } = queryLessons(lessons, stats, query);
    return {
      items: items.map((l) => toSummary(l, stats[l.id])),
      total, page, size, maxPage,
      streak: streakDays(
        Object.values(stats).flatMap((s) => s.days ?? []),
      ),
      totalLessons: lessons.length,
      doneLessons: lessons.filter((l) => stats[l.id]?.done).length,
    };
  }

  function getLesson(id) {
    const lesson = loadLesson(id);
    if (!lesson) return null;
    return { lesson, stat: loadStat(id) };
  }

  function saveLessonInput(input) {
    const now = Date.now();
    const { lesson, error } = normalizeLessonInput(input, now);
    if (error) throw new Error(error);
    const prev = loadLesson(lesson.id);
    if (prev) lesson.createdAt = prev.createdAt; // 更新保留最初创建时间
    saveLesson(lesson);
    if (input?.stat && typeof input.stat === 'object' && input.stat.id === lesson.id) {
      kv().set(NS, statKey(lesson.id), { ...loadStat(lesson.id), ...input.stat });
    }
    return { lesson, created: !prev };
  }

  function getTemplate() {
    return kv().get(NS, TEMPLATE_KEY) ?? { enabled: false, header: { title: '', subtitle: '', media: null }, cheer: { text: '', media: null } };
  }
  function saveTemplate(input) {
    const t = normalizeTemplate(input);
    if (templateTooLarge(t)) throw new Error('模板过大（含图片请压缩到 200KB 内）');
    kv().set(NS, TEMPLATE_KEY, t);
    return t;
  }

  function deleteLesson(id) {
    const existed = !!loadLesson(id);
    if (existed) {
      kv().del(NS, lessonKey(id));
      kv().del(NS, statKey(id));
    }
    return existed;
  }

  // ── 每课语音配置（AI 推荐 / 面板手设）：{voice, styleKey, note, by} ──
  const voiceCfgKey = (id) => `voice-cfg:${id}`;
  function getVoiceCfg(id) {
    return kv().get(NS, voiceCfgKey(id)) ?? null;
  }
  function setVoiceCfg(id, cfg) {
    const lesson = loadLesson(id);
    if (!lesson) throw new Error(`课程不存在: ${id}`);
    const clean = {
      voice: String(cfg?.voice ?? '').trim() || 'mimo_default',
      styleKey: String(cfg?.styleKey ?? 'default').trim() || 'default',
      note: String(cfg?.note ?? '').slice(0, 200),
      by: String(cfg?.by ?? 'ai').slice(0, 20),
      at: Date.now(),
    };
    kv().set(NS, voiceCfgKey(id), clean);
    return clean;
  }

  function markLesson(id, action, args = {}) {
    if (!loadLesson(id)) throw new Error(`课程不存在: ${id}`);
    if (action === 'quiz' && args.qi != null) {
      // 带题号答题：按课程答案判分，AI/面板都不用传 right
      const lesson = loadLesson(id);
      const q = lesson.quiz?.[Number(args.qi)];
      if (!q) throw new Error(`题目不存在: qi=${args.qi}`);
      args = { ...args, right: Number(args.choice) === q.answerIndex };
    }
    const next = applyStatAction(loadStat(id), action, { ...args, id }, Date.now());
    kv().set(NS, statKey(id), next);
    return next;
  }

  function overviewStats() {
    const lessons = allLessons();
    const stats = allStats();
    const allDays = new Set();
    let quizRight = 0; let quizTotal = 0; let views = 0; let readCount = 0;
    for (const s of Object.values(stats)) {
      quizRight += s.quizRight ?? 0;
      quizTotal += s.quizTotal ?? 0;
      views += s.views ?? 0;
      readCount += s.readCount ?? 0;
      for (const d of s.days ?? []) allDays.add(d);
    }
    return {
      totalLessons: lessons.length,
      doneLessons: lessons.filter((l) => stats[l.id]?.done).length,
      views, readCount,
      quizRight, quizTotal,
      accuracy: quizTotal ? Math.round((quizRight / quizTotal) * 100) : null,
      streak: streakDays([...allDays]),
      days: [...allDays].sort(),
      version: HOST_VERSION,
    };
  }

  // ── AI 工具注册（同 cron-agent/ledger 惯例，零宿主知识） ──
  if (registry?.registerTool) {
    const descriptor = (name, description, properties, required) => ({
      type: 'function',
      function: { name, description, parameters: { type: 'object', properties, required: required ?? [] } },
    });

    registry.registerTool({
      name: 'lesson_voice_set',
      noApproval: true,
      descriptor: descriptor('lesson_voice_set',
        '为陪读知识库的一门课程设置朗读音色与风格（AI 可按课程内容推荐）。' +
        'voice 可选：mimo_default/冰糖/茉莉/苏打/白桦/Mia/Chloe/Milo/Dean；' +
        'styleKey 可选：default/gentle(温柔轻快)/calm(沉稳讲解)/news(新闻播报)/story(故事讲述)。' +
        '设置后用户在面板朗读该课时自动应用。建议先 lesson_get 看课程内容再推荐。',
        {
          id: { type: 'string', description: '课程 id' },
          voice: { type: 'string', description: '音色 id' },
          styleKey: { type: 'string', description: '朗读风格 key' },
          note: { type: 'string', description: '推荐理由（展示给用户）' },
        },
        ['id', 'voice']),
      invoke: async ({ args }) => {
        try {
          const cfg = setVoiceCfg(String(args?.id ?? ''), args ?? {});
          return { ok: true, stdout: JSON.stringify({ ok: true, id: args.id, ...cfg }).slice(0, FEEDBACK_CAP), stderr: '' };
        } catch (e) {
          return { ok: false, stdout: '', stderr: `[lesson_voice_set] ${e?.message ?? e}` };
        }
      },
    });

    registry.registerTool({
      name: 'lesson_voice_get',
      noApproval: true,
      descriptor: descriptor('lesson_voice_get',
        '读取陪读知识库某门课的朗读音色配置（无配置返回 null，可据此决定是否推荐）。',
        { id: { type: 'string', description: '课程 id' } },
        ['id']),
      invoke: async ({ args }) => {
        try {
          const cfg = getVoiceCfg(String(args?.id ?? ''));
          return { ok: true, stdout: JSON.stringify({ ok: true, cfg }).slice(0, FEEDBACK_CAP), stderr: '' };
        } catch (e) {
          return { ok: false, stdout: '', stderr: `[lesson_voice_get] ${e?.message ?? e}` };
        }
      },
    });

    registry.registerTool({
      name: 'lesson_save',
      noApproval: true,
      descriptor: descriptor('lesson_save',
        '把一节图文课程保存进陪读知识库（study-buddy），供用户随时在面板复习、语音朗读、AI 带读。' +
        'sections 为分段数组；每段支持两种写法：旧格式 {h,b,svg}，或新格式 {h, blocks:[...]}——' +
        'block 可自由混排：{type:"text",text}、{type:"image",url,caption?}、{type:"video",url,caption?}、{type:"svg",svg}、{type:"quote",text}，' +
        '媒体 url 支持 http(s)、data:image、/api/media/<id> 直链。图文并茂不限于图表，可以用任意图片/视频讲解。' +
        'quiz 为可选过关题数组 {q, options[], answerIndex, explain}。带 id 则覆盖更新，不带则新建。返回课程 id。',
        {
          title: { type: 'string', description: '课程标题' },
          cat: { type: 'string', description: '分类，如 股票/编程/数学（缺省「未分类」）' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签（可选，≤10 个）' },
          sections: { type: 'array', description: '分段内容，每段 {h,b,svg?} 或 {h, blocks:[{type,text|url|svg,caption?}]}', items: { type: 'object' } },
          quiz: { type: 'array', description: '过关小测（可选），每题 {q,options,answerIndex,explain}', items: { type: 'object' } },
          id: { type: 'string', description: '课程 id（更新时传；新建省略）' },
        },
        ['title', 'sections']),
      invoke: async ({ args }) => {
        try {
          const { lesson, created } = saveLessonInput(args);
          return { ok: true, stdout: JSON.stringify({ ok: true, id: lesson.id, created, title: lesson.title, sections: lesson.sections.length, quiz: lesson.quiz.length }).slice(0, FEEDBACK_CAP) };
        } catch (e) {
          return { ok: false, stdout: '', stderr: `[lesson_save] ${e?.message ?? e}` };
        }
      },
    });

    registry.registerTool({
      name: 'lesson_list',
      noApproval: true,
      descriptor: descriptor('lesson_list',
        '查询陪读知识库课程列表：支持关键字搜索（标题/分类/正文）、分类筛选、分页。返回摘要（不含正文）。',
        {
          keyword: { type: 'string', description: '搜索关键字' },
          cat: { type: 'string', description: '按分类精确筛选' },
          page: { type: 'number', description: '页码，从 1 起（默认 1）' },
          size: { type: 'number', description: '每页条数 1-100（默认 10）' },
          done: { type: 'string', description: '"1" 只看已学完，"0" 只看未学完' },
        }),
      invoke: async ({ args }) => {
        try {
          const r = listLessons(args ?? {});
          return { ok: true, stdout: JSON.stringify(r).slice(0, FEEDBACK_CAP) };
        } catch (e) {
          return { ok: false, stdout: '', stderr: `[lesson_list] ${e?.message ?? e}` };
        }
      },
    });

    registry.registerTool({
      name: 'lesson_get',
      noApproval: true,
      descriptor: descriptor('lesson_get',
        '取一节课程的完整内容（分段正文+配图+小测+学习记录）。send=true 时同时在对话里发一张可点开的课程卡（用户点开进面板学习）。',
        {
          id: { type: 'string', description: '课程 id（先用 lesson_list 拿）' },
          send: { type: 'boolean', description: '是否同时在对话里发课程卡（默认 false）' },
        },
        ['id']),
      invoke: async ({ args, run, call, host }) => {
        const id = String(args?.id ?? '').trim();
        if (!id) return { ok: false, stdout: '', stderr: '[lesson_get] 缺少 id' };
        try {
          const r = getLesson(id);
          if (!r) return { ok: false, stdout: '', stderr: `[lesson_get] 课程不存在: ${id}` };
          if (args?.send && host?.emit) {
            host.emit(run, 'artifact.created', {
              sessionId: run.sessionId,
              messageId: run.assistantId,
              callId: call.id,
              rendererType: 'study-buddy',
              title: r.lesson.title,
              data: { lessonId: r.lesson.id },
            });
          }
          return { ok: true, stdout: JSON.stringify({ ...r, template: getTemplate() }).slice(0, FEEDBACK_CAP), stderr: '' };
        } catch (e) {
          return { ok: false, stdout: '', stderr: `[lesson_get] ${e?.message ?? e}` };
        }
      },
    });

    registry.registerTool({
      name: 'lesson_template',
      noApproval: true,
      descriptor: descriptor('lesson_template',
        '读取或保存陪读知识库的用户自定义模板（欢迎区/鼓励位）。无预设模板，完全由用户自定义；不传 template 参数则为读取当前模板。' +
        'template 结构：{enabled:boolean, header:{title,subtitle,media:{type:"image"|"video",url}}, cheer:{text,media}}；' +
        'cheer.text 支持 {{lessonTitle}} {{sectionTitle}} {{course}} 变量。media.url 支持 http(s)/data:image/站点媒体直链。',
        {
          template: { type: 'object', description: '要保存的模板；省略则只读取当前模板' },
        }),
      invoke: async ({ args }) => {
        try {
          if (args?.template) {
            const t = saveTemplate(args.template);
            return { ok: true, stdout: JSON.stringify({ ok: true, template: t }).slice(0, FEEDBACK_CAP), stderr: '' };
          }
          return { ok: true, stdout: JSON.stringify({ ok: true, template: getTemplate() }).slice(0, FEEDBACK_CAP), stderr: '' };
        } catch (e) {
          return { ok: false, stdout: '', stderr: `[lesson_template] ${e?.message ?? e}` };
        }
      },
    });

    registry.registerTool({
      name: 'lesson_mark',
      noApproval: true,
      descriptor: descriptor('lesson_mark',
        '记录用户在陪读知识库的学习进度。action: view=浏览了课程详情 / read=完整学完一遍（计入学习日历与连续天数）/ quiz=答题（传 qi 题号与 choice 选项序号，自动判分）/ done=标记整课已学完 / reset=清空该课记录。',
        {
          id: { type: 'string', description: '课程 id' },
          action: { type: 'string', description: 'view | read | quiz | done | reset' },
          qi: { type: 'number', description: 'quiz 用：题目下标（从 0 起）' },
          choice: { type: 'number', description: 'quiz 用：用户选的选项下标' },
          done: { type: 'boolean', description: 'done 用：true 完成 / false 取消完成' },
        },
        ['id', 'action']),
      invoke: async ({ args }) => {
        const id = String(args?.id ?? '').trim();
        const action = String(args?.action ?? '').trim();
        if (!id || !action) return { ok: false, stdout: '', stderr: '[lesson_mark] 需要 id 与 action' };
        try {
          const stat = markLesson(id, action, args ?? {});
          return { ok: true, stdout: JSON.stringify({ ok: true, stat }).slice(0, FEEDBACK_CAP), stderr: '' };
        } catch (e) {
          return { ok: false, stdout: '', stderr: `[lesson_mark] ${e?.message ?? e}` };
        }
      },
    });
  }

  // ── HTTP 端点 ─────────────────────────────────────────────
  return async function studyBuddyApi(req, res, next) {
    const [pathname] = (req.url ?? '').split('?');
    if (!pathname.startsWith('/api/study/')) return next?.();

    const session = getSession?.(req);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized', code: 'SESSION_REQUIRED' }));
    }

    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    const readBody = () => new Promise((r) => {
      let b = '';
      req.on('data', (c) => { b += c; if (b.length > BODY_LIMIT) req.destroy(); });
      req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r(null); } });
      req.on('error', () => r(null));
    });

    try {
      const url = new URL(req.url, 'http://x');

      if (pathname === '/api/study/lessons' && req.method === 'GET') {
        const q = {
          keyword: url.searchParams.get('keyword') ?? '',
          cat: url.searchParams.get('cat') ?? '',
          page: url.searchParams.get('page') ?? 1,
          size: url.searchParams.get('size') ?? 10,
          done: url.searchParams.get('done') ?? '',
        };
        return send(200, listLessons(q));
      }

      if (pathname === '/api/study/lessons' && req.method === 'POST') {
        const body = await readBody();
        if (!body) return send(400, { error: 'bad json' });
        let saved;
        try {
          saved = saveLessonInput(body);
        } catch (e) {
          return send(400, { error: String(e?.message ?? e) });
        }
        const { lesson, created } = saved;
        return send(200, { ok: true, created, id: lesson.id, lesson });
      }

      const mLesson = /^\/api\/study\/lessons\/([^/]+)$/.exec(pathname);
      if (mLesson && req.method === 'GET') {
        const r = getLesson(decodeURIComponent(mLesson[1]));
        if (!r) return send(404, { error: 'lesson not found' });
        return send(200, r);
      }

      const mDelete = /^\/api\/study\/lessons\/([^/]+)\/delete$/.exec(pathname);
      if (mDelete && req.method === 'POST') {
        const ok = deleteLesson(decodeURIComponent(mDelete[1]));
        return ok ? send(200, { ok: true }) : send(404, { error: 'lesson not found' });
      }

      const mMark = /^\/api\/study\/lessons\/([^/]+)\/mark$/.exec(pathname);
      if (mMark && req.method === 'POST') {
        const body = await readBody();
        if (!body?.action) return send(400, { error: 'action required' });
        try {
          const stat = markLesson(decodeURIComponent(mMark[1]), String(body.action), body);
          return send(200, { ok: true, stat });
        } catch (e) {
          return send(400, { error: String(e?.message ?? e) });
        }
      }

      if (pathname === '/api/study/stats' && req.method === 'GET') {
        return send(200, overviewStats());
      }

      // 每课语音配置：GET 取 / POST 设
      const mVoice = /^\/api\/study\/lessons\/([^/]+)\/voice$/.exec(pathname);
      if (mVoice && req.method === 'GET') {
        return send(200, { ok: true, cfg: getVoiceCfg(decodeURIComponent(mVoice[1])) });
      }
      if (mVoice && req.method === 'POST') {
        const body = await readBody();
        try {
          const cfg = setVoiceCfg(decodeURIComponent(mVoice[1]), body ?? {});
          return send(200, { ok: true, cfg });
        } catch (e) {
          return send(400, { error: String(e?.message ?? e) });
        }
      }

      if (pathname === '/api/study/template' && req.method === 'GET') {
        return send(200, getTemplate());
      }

      if (pathname === '/api/study/template' && req.method === 'POST') {
        const body = await readBody();
        if (!body) return send(400, { error: 'bad json' });
        try {
          return send(200, { ok: true, template: saveTemplate(body) });
        } catch (e) {
          return send(400, { error: String(e?.message ?? e) });
        }
      }

      return send(404, { error: 'not found' });
    } catch (e) {
      return send(500, { error: String(e?.message ?? e) });
    }
  };
}
