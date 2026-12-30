/**
 * 通用「无限模式（Auto-Flow）」核心引擎（升级自原无限小说流）：
 * - 5 套内置场景预设：无限面试题 / 长篇小说 / 专题播客 / 外语精听 / 自定义
 * - 3 种触发模式：语音水位线驱动(watermark) / 定时后台连跑(timer) / 手动与耳机步进(manual)
 * - 周期防失忆/防重题摘要（清洗 <think> 标签，自动回注 extraSystem）
 */

export type AutoFlowPresetId = 'interview' | 'novel' | 'podcast' | 'language' | 'custom';
export type AutoFlowTriggerMode = 'watermark' | 'timer' | 'manual';
export type AutoFlowPhase = 'idle' | 'armed' | 'running_turn' | 'waiting_delay' | 'waiting_watermark' | 'waiting_manual' | 'paused' | 'interject_paused';

export interface AutoFlowPreset {
  id: AutoFlowPresetId;
  name: string;
  short: string;
  desc: string;
  systemPrompt: string;
  cues: string[];
  summaryPrompt: string;
  summaryEvery: number;
  sceneTag: boolean;
  triggerMode: AutoFlowTriggerMode;
  watermarkMessages: number;
  watermarkSentences: number;
  prewarmTts: boolean;
}

export interface AutoFlowRunState {
  running: boolean;
  done: number;
  left: number;
  presetId: AutoFlowPresetId;
  presetName: string;
  triggerMode: AutoFlowTriggerMode;
  phase: AutoFlowPhase;
  paused: boolean;
  interjectPaused: boolean;
  lastError?: string;
}

export const AUTO_FLOW_PRESETS: AutoFlowPreset[] = [
  {
    id: 'interview',
    name: '无限面试题',
    short: '面试题',
    desc: '不停听中高频面试题与口语化精炼解析，自动记录已考知识点防重题',
    systemPrompt:
      '【无限面试题模式】你正在陪用户通过语音刷面试题。每轮请只出 1 道有深度的面试题：先清晰抛出题目并留一句简短思考引导，再给出结构化、适合听觉理解的口语化参考答案与关键追问点。避免粘贴大段代码和宽表格，不要在末尾问“要继续吗”或做寒暄收尾。',
    cues: [
      '下一题，换一个高频考点，避免与前面重复',
      '继续下一道面试题，稍微提升一点深度和追问角度',
      '出一道实战场景题并口语化拆解思路',
      '继续下一题，聚焦常见易错点与底层原理',
    ],
    summaryPrompt: '请将以下面试题内容压缩成一行不超过 120 字的“已考知识点清单”（仅列题干关键词，用于后续防重题，纯事实）。',
    summaryEvery: 3,
    sceneTag: false,
    triggerMode: 'watermark',
    watermarkMessages: 1,
    watermarkSentences: 3,
    prewarmTts: true,
  },
  {
    id: 'novel',
    name: '长篇小说 / 故事',
    short: '小说',
    desc: '自动连载故事，支持 [[场景图:...]] 联动本地画廊与剧情人物防失忆摘要',
    systemPrompt:
      '【场景配图】你在写连续故事流，每当切换到新场景（换地点、时间、光线或氛围变化），就在这段叙述之后另起一行输出 [[场景图:简短画面描述]]，然后继续写故事不要停、不要总结收尾。',
    cues: ['继续', '继续写下去，不要总结收尾', '接着写，情节继续推进', '请继续，保持文风和节奏'],
    summaryPrompt: '请将以下小说片段压缩成不超过 160 字的剧情与人物状态备忘（纯事实，不评价）。',
    summaryEvery: 5,
    sceneTag: true,
    triggerMode: 'watermark',
    watermarkMessages: 1,
    watermarkSentences: 3,
    prewarmTts: true,
  },
  {
    id: 'podcast',
    name: '专题串讲 / 播客',
    short: '播客',
    desc: '围绕主题像电台播客一样连续深入讲解，适合通勤与睡前听',
    systemPrompt:
      '【播客串讲模式】你是一位娓娓道来的深度播客主讲人。请围绕当前主题自然推进下一小节内容，使用口语化表达、清晰小例子和自然过渡句，避免生硬列表和大段代码，不要询问用户是否继续。',
    cues: [
      '自然承接上文，展开下一个子话题',
      '继续深入讲讲背后的核心逻辑和一个具体案例',
      '换一个视角继续串讲这个主题',
      '接着往下讲下一小节内容',
    ],
    summaryPrompt: '请将以下讲解片段压缩成不超过 140 字的“已讲大纲要点”，便于后续顺着递进不重复。',
    summaryEvery: 4,
    sceneTag: false,
    triggerMode: 'watermark',
    watermarkMessages: 1,
    watermarkSentences: 3,
    prewarmTts: true,
  },
  {
    id: 'language',
    name: '外语精听 / 对话',
    short: '外语',
    desc: '持续生成实用情景对话与地道表达拆解，配合语速和停顿磨耳朵',
    systemPrompt:
      '【外语精听模式】每轮围绕一个生活或职场微场景，先给出 2~4 句自然地道的目标语言对话，再逐句拆解关键词组与中文意译，节奏清晰、适合朗读听练，不要做多余寒暄。',
    cues: [
      '继续下一个实用情景微对话与拆解',
      '换一个常见高频表达场景继续',
      '给一组略有难度的进阶对话并慢速讲解重点词组',
    ],
    summaryPrompt: '请用不超过 120 字列出本轮已练过的场景主题与核心词组，供后续避重。',
    summaryEvery: 4,
    sceneTag: false,
    triggerMode: 'watermark',
    watermarkMessages: 1,
    watermarkSentences: 3,
    prewarmTts: true,
  },
  {
    id: 'custom',
    name: '自定义无限模式',
    short: '自定义',
    desc: '自由定制系统指令、续跑词池与触发方式',
    systemPrompt: '',
    cues: ['继续', '请接着往下展开，不要收尾'],
    summaryPrompt: '请将以下内容压缩成不超过 150 字的事实要点备忘，便于后续连贯推进。',
    summaryEvery: 4,
    sceneTag: false,
    triggerMode: 'timer',
    watermarkMessages: 1,
    watermarkSentences: 3,
    prewarmTts: true,
  },
];

export function getAutoFlowPreset(id?: string): AutoFlowPreset {
  return AUTO_FLOW_PRESETS.find((p) => p.id === id) ?? AUTO_FLOW_PRESETS[0];
}

export function pickFlowCue(cues: string[], round: number, rng = Math.random): string {
  const pool = Array.isArray(cues) ? cues.map((s) => s.trim()).filter(Boolean) : [];
  const list = pool.length ? pool : ['继续'];
  const raw = list[Math.floor(Math.max(0, Math.min(0.999999, rng())) * list.length)];
  return raw.replace(/\{\{\s*round\s*\}\}/g, String(round));
}

/** 语音水位线判定纯函数：仅在播放中且余量触达阈值时提前触发下一轮生成 */
export function shouldTriggerFlowByWatermark(
  report: { playing: boolean; remainingMessages: number; remainingSentences: number },
  cfg: { triggerMode: AutoFlowTriggerMode; phase: AutoFlowPhase; watermarkMessages: number; watermarkSentences: number },
): boolean {
  if (!report.playing) return false;
  if (cfg.triggerMode !== 'watermark') return false;
  if (cfg.phase !== 'waiting_watermark') return false;
  const remMsgs = Math.max(0, Number(report.remainingMessages) || 0);
  const remSents = Math.max(0, Number(report.remainingSentences) || 0);
  const msgTh = Math.max(0, Math.min(5, Number(cfg.watermarkMessages) ?? 1));
  const sentTh = Math.max(0, Math.min(20, Number(cfg.watermarkSentences) ?? 3));
  if (remMsgs < msgTh) return true;
  if (remMsgs === 0 && remSents <= sentTh) return true;
  if (msgTh >= 1 && remMsgs === msgTh && remSents <= Math.max(sentTh, 6)) return true;
  return false;
}

/** 剥离思考模型的 <think>...</think> 标签并规整摘要文本 */
export function cleanSummaryText(raw: string): string {
  return String(raw ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<\/?think>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** 动静分离结果：static 为场景指令（preset 固定），dynamic 为历史要点列表（每轮随摘要更新） */
export interface AutoFlowPromptParts {
  static: string;
  dynamic: string;
}

/** 组装无限模式提示词的动静两层：场景指令进 system（吃缓存），历史要点进当轮 user 前缀 */
export function buildAutoFlowExtraSystemParts(
  opts: { presetId?: string; systemPrompt?: string; sceneTag?: boolean },
  summaries: string[] = [],
): AutoFlowPromptParts {
  const preset = getAutoFlowPreset(opts.presetId);
  const sys = String(opts.systemPrompt ?? '').trim() || preset.systemPrompt;
  const staticParts: string[] = [];
  if (sys) {
    if (preset.id === 'novel' && opts.sceneTag === false) {
      staticParts.push('【连续故事模式】请保持文风和节奏自然连贯推进情节，不要总结收尾，也不要输出场景图标记。');
    } else {
      staticParts.push(sys);
    }
  }
  const cleanSums = summaries.map((s) => s.trim()).filter(Boolean).slice(-8);
  const dynamic = cleanSums.length > 0
    ? '【无限模式历史要点（防失忆/防重复，请保持连贯并避免重复已覆盖内容）】\n' +
      cleanSums.map((s, idx) => `${idx + 1}. ${s}`).join('\n')
    : '';
  return { static: staticParts.join('\n\n'), dynamic };
}

/** 组装无限模式注入给模型的 extraSystem（场景指令 + 周期防失忆/防重题摘要）；旧签名 = static + dynamic，保持逐字节兼容 */
export function buildAutoFlowExtraSystem(
  opts: { presetId?: string; systemPrompt?: string; sceneTag?: boolean },
  summaries: string[] = [],
): string {
  const parts = buildAutoFlowExtraSystemParts(opts, summaries);
  return [parts.static, parts.dynamic].filter(Boolean).join('\n\n');
}
