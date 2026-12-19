/**
 * chat-commands 纯逻辑核心：token 匹配 / 排序 / 片段模板 / 目标命令解析 / 命令模型。
 *
 * 刻意零依赖（不 import @sdk、不碰 DOM/网络）——node --experimental-strip-types
 * 的单测直接 import 本文件打真实现（tests/chat-commands.test.mjs）。
 */

/* ── 斜杠 token 探测 ──────────────────────────────────────────────────── */

export interface SlashToken {
  /** token 起始（'/' 的下标） */
  start: number;
  /** token 结束（= 探测时的光标位置） */
  end: number;
  /** 原文（含 '/'） */
  raw: string;
  /** '/' 之后的已输入部分（可能为空串 = 刚敲下 '/'） */
  body: string;
}

/** 词边界字符集：这些字符之前的 '/' 才算命令开头（对齐 Polaris 词边界口径，
 *  排除 URL/路径/邮箱里的斜杠——'@' 不在停用集里，所以 '@/path' 整段不以 '/' 开头会被拒。
 *  含中文全角标点：中文文本里「，。、（）」后敲 / 同样要能触发）。 */
const TOKEN_STOP = /[\s(),;[\]{}，。、；：？！（）【】《》「」『』]/;

/** 取光标前的斜杠 token：从光标往回扫到词边界，段以 '/' 开头才算命中。
 *  纯函数：'/goal ' 已补参数、光标在尾部 → {body:'goal'}；刚敲 '/' → {body:''}。 */
export function findSlashToken(text: string, caret: number): SlashToken | null {
  if (caret < 0 || caret > text.length) return null;
  let i = caret;
  while (i > 0 && !TOKEN_STOP.test(text[i - 1]!)) i--;
  const raw = text.slice(i, caret);
  if (!raw.startsWith('/')) return null;
  return { start: i, end: caret, raw, body: raw.slice(1) };
}

/* ── 命令模型 ─────────────────────────────────────────────────────────── */

/** 命令执行效果（三种类型 + 参数模式，覆盖「带入输入框 / 展开文本 / 立即执行」全部形态） */
export type CmdEffect =
  /** 把 text 替换进 token 区域（带入输入框，不发送） */
  | { type: 'insert'; text: string }
  /** 展开文本替换 token 区域（片段/提示词引用等；有变量先经表单收集） */
  | { type: 'text'; text: string }
  /** 立即执行动作（切面板/切会话/开关等），不碰输入框 */
  | { type: 'action'; run: () => void };

export interface CmdItem {
  id: string;
  title: string;
  hint?: string;
  group: string;
  keywords?: string[];
  effect: CmdEffect;
  /** 参数模式：选中后进入二级补全（argText 之类由 ArgItem 承载） */
  args?: (q: string) => Promise<ArgItem[]>;
  /** 参数模式时替换进 token 区域的前缀（如 '/会话 '） */
  argToken?: string;
  /** 参数模式输入框占位提示 */
  argPlaceholder?: string;
}

export interface ArgItem {
  title: string;
  hint?: string;
  /** 选中后替换进参数区域的文本（descend 时作为新的参数前缀） */
  argText?: string;
  /** 目录类条目：选中后不下钻关闭，而是保持参数模式继续列下一层 */
  descend?: boolean;
  /** 选中即执行的动作（切会话/切面板等；与 argText 互斥使用） */
  effect?: CmdEffect;
}

/** 分组展示顺序（根列表按此排；不在表内的组排最后，组间按名字） */
export const GROUP_ORDER = ['最近', '命令', '技能', 'MCP', '片段', '面板', '会话', '文件', '提示词', '插件'];

/* ── 排序与过滤 ───────────────────────────────────────────────────────── */

/** 单条匹配分：-1 不匹配；0 空查询；越高越靠前。中文走 keywords 短名。 */
export function matchScore(item: { id: string; title: string; keywords?: string[]; hint?: string }, q: string): number {
  const query = q.toLowerCase().trim();
  if (!query) return 0;
  const id = item.id.toLowerCase();
  const title = item.title.toLowerCase();
  const bare = title.startsWith('/') ? title.slice(1) : title;
  const kw = (item.keywords ?? []).map((k) => k.toLowerCase());
  const hint = (item.hint ?? '').toLowerCase();
  if (id === query || bare === query) return 100;
  if (kw.includes(query)) return 90;
  if (bare.startsWith(query) || id.includes(query)) return 80;
  if (kw.some((k) => k.startsWith(query))) return 70;
  if (bare.includes(query) || kw.some((k) => k.includes(query))) return 60;
  if (hint.includes(query)) return 30;
  return -1;
}

/** 排序：得分优先，最近使用（MRU）小幅加权置顶；稳定次序 = 组内名次。 */
export function rankItems<T extends { id: string; title: string; keywords?: string[]; hint?: string }>(
  items: T[],
  q: string,
  mru: readonly string[],
  limit = 60,
): Array<T & { score: number }> {
  const scored: Array<T & { score: number }> = [];
  for (const it of items) {
    const s = matchScore(it, q);
    if (s < 0) continue;
    const mruIdx = mru.indexOf(it.id);
    scored.push({ ...it, score: s + (mruIdx >= 0 ? 15 - Math.min(mruIdx, 14) : 0) });
  }
  scored.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'zh'));
  return scored.slice(0, limit);
}

/** 组序键：GROUP_ORDER 在前的组排前；未知组排最后（按名稳定）。 */
export function groupRank(group: string): number {
  const i = GROUP_ORDER.indexOf(group);
  return i >= 0 ? i : GROUP_ORDER.length;
}

/* ── 片段模板 ─────────────────────────────────────────────────────────── */

/** 自动变量（免填，展开时实时求值） */
export const AUTO_TEMPLATE_VARS = ['date', 'time', 'weekday', 'timeOfDay'] as const;

export const TEMPLATE_VAR_RE = /\{\{\s*([A-Za-z][\w-]*)\s*\}\}/g;

/** 提取模板里需要用户填写的变量（去重、保序、剔除自动变量）。无变量 → []。 */
export function parseTemplateVars(tpl: string): string[] {
  const out: string[] = [];
  const re = new RegExp(TEMPLATE_VAR_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(tpl))) {
    const v = m[1]!;
    if (!(AUTO_TEMPLATE_VARS as readonly string[]).includes(v) && !out.includes(v)) out.push(v);
  }
  return out;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 模板展开：{{var}} → 用户值；自动变量 → 实时时间语义；未提供的用户变量 → 空串（不残留在正文里）。 */
export function expandTemplate(tpl: string, values: Record<string, string>, now = new Date()): string {
  const auto: Record<string, string> = {
    date: `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`,
    time: `${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    weekday: '日一二三四五六'[now.getDay()] ?? '',
    timeOfDay: now.getHours() < 5 ? '深夜' : now.getHours() < 12 ? '早上' : now.getHours() < 18 ? '下午' : '晚上',
  };
  return tpl.replace(new RegExp(TEMPLATE_VAR_RE.source, 'g'), (_all, k: string) => {
    if (k in auto) return auto[k]!;
    const v = values[k];
    return v == null ? '' : String(v);
  });
}

/* ── 最近使用（MRU） ──────────────────────────────────────────────────── */

export const MRU_KEY = 'chat-commands.mru.v1';
export const MRU_MAX = 8;

export function loadMru(storage: Pick<Storage, 'getItem'> | null): string[] {
  if (!storage) return [];
  try {
    const raw = JSON.parse(storage.getItem(MRU_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((x) => typeof x === 'string').slice(0, MRU_MAX) : [];
  } catch {
    return [];
  }
}

/** 记一次使用并返回新序列（头插去重，截断到 MRU_MAX）。写失败静默（隐私模式等）。 */
export function pushMru(id: string, storage: Pick<Storage, 'getItem' | 'setItem'> | null): string[] {
  if (!storage) return [];
  const next = [id, ...loadMru(storage).filter((x) => x !== id)].slice(0, MRU_MAX);
  try {
    storage.setItem(MRU_KEY, JSON.stringify(next));
  } catch {
    /* 静默 */
  }
  return next;
}

/* ── /goal 命令解析（发送旁听口径，goal-keeper 同款：长前缀先判） ──────── */

export interface GoalParse {
  kind: 'set' | 'status' | 'done' | 'abandon' | 'none';
  text?: string;
}

/** '/goal <目标>' → set；裸 '/goal' → status；'/goal-done' → done；'/goal-abandon|/goal-clear' → abandon。 */
export function parseGoalCommand(text: string): GoalParse {
  const t = text.trim();
  let m = /^\/goal-(?:done)(?:\s|$)/.exec(t);
  if (m) return { kind: 'done' };
  m = /^\/goal-(?:abandon|clear)(?:\s|$)/.exec(t);
  if (m) return { kind: 'abandon' };
  m = /^\/goal(?:\s+([\s\S]+))?$/.exec(t);
  if (!m) return { kind: 'none' };
  const rest = (m[1] ?? '').trim();
  return rest ? { kind: 'set', text: rest } : { kind: 'status' };
}
