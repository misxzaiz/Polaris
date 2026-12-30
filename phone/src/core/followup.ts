/**
 * 回复后继续对话建议（Follow-up Suggestions）纯核心模块
 *
 * 双模式架构（兼顾“零等待秒出”与“专用快模型隔离”）：
 * 1. **主回复顺带同出（Inline，默认）**：未指定专用快模型时，往主对话系统提示词追加
 *    一段极简指令，让模型在最终回复末尾顺手附 `<followup>[...]</followup>`，流式渲染
 *    自动隐藏标签、回复一结束立即弹出 4 条建议，**0 次额外模型请求、0 秒额外等待**；
 *    仅在模型漏吐标签（如 bare 模式或极简小模型）时，才静默降级为独立单发补全。
 * 2. **专用快模型单发（Dedicated）**：用户若在设置里指定了更快的专用模型，主回复不夹带
 *    标签，结束后交由该专用模型异步单发生成。
 *
 * 预设提示词准则（对齐用户实测打磨的务实风格）：
 * - 可执行、有产出：每条都是点一下 AI 就能立刻办成的具体下一步动作
 * - 禁万金油（「详细讲讲」「举个例子」）、禁猎奇/抬杠/无意义角色扮演
 * - 紧扣当前对话具体细节（人/事/数字/地点/结论）与用户长期记忆
 *
 * 本模块不依赖 DOM / React，可在 node:test 直接单测。
 */
import type { ModelConfig } from './model-catalog.ts';
import {
  DEFAULT_FOLLOWUP_CONFIG,
  getProviderModels,
  resolveActiveModel,
  type FollowupConfig,
  type Provider,
  type Settings,
} from './settings.ts';
import type { Msg, MsgBlock, SessionMeta, StopReason, UserContent } from './types.ts';

export { DEFAULT_FOLLOWUP_CONFIG, type FollowupConfig };

/** 单条建议：text=建议文案，disguise=弱化/拓展类（可选虚线胶囊区分） */
export interface FollowupItem {
  text: string;
  disguise: boolean;
}

/** 会话级瞬态建议状态（不落会话档案） */
export interface FollowupState {
  sessionId: string;
  messageId: string;
  items: FollowupItem[];
  status: 'generating' | 'ready';
}

export const FOLLOWUP_MAX_ITEMS = 4;
export const FOLLOWUP_RECENT_MAX = 12;
export const FOLLOWUP_TIMEOUT_MS = 45_000;
/**
 * 独立单发兜底时的输出上限：不能设太小（如 320），否则部分网关的思考模型会把
 * reasoning_content 计入 max_tokens 导致 JSON 末尾截断。
 */
export const FOLLOWUP_MAX_TOKENS = 2048;

export const FOLLOWUP_TAG_OPEN = '<followup>';
export const FOLLOWUP_TAG_CLOSE = '</followup>';

/**
 * 默认预设提示词模板（独立单发模式与自定义模板占位参考；支持 {{context}} / {{persona}}）。
 * 风格：务实可执行、扣紧当前对话细节与手机端动作，拒绝万金油与硬凹场景演绎。
 */
export const DEFAULT_FOLLOWUP_TEMPLATE = [
  '你是「继续对话建议」生成器。下面是用户与 AI 的最近对话，请生成 4 条用户此刻真会想点、点了立刻能拿到结果的下一步指令。',
  '输出要求：',
  '1. 可执行、有产出：每条都必须是用户点一下 AI 就能立刻办成的具体事（查路线/天气、记一笔账、列清单、写/改代码、做交互小工具、比方案、挑地方、直接执行）。禁止「详细讲讲」「举个例子」「还有吗」这类万金油空话，禁止猎奇钩子、抬杠反问或无意义角色扮演。',
  '2. 紧扣当前对话细节：每条都必须结合这次聊到的具体人、事、数字、地点或结论——换一个对话就站不住脚的才算合格。优先给自然的下一步推进（补约束条件、要成品、对比取舍、落地执行）。',
  '3. 贴合用户长期记忆与手机场景：结合用户画像里的日常关注与偏好；手机端适合短平快动作。',
  '4. 不重复：对话里已问过/答过的、以及近期已建议过的方向不再重复。',
  '5. 每条不超过 20 字，口语化，像用户在手机上会直接顺手打出来的话。',
  '6. 只输出 JSON 数组，不要解释，格式：[{"text":"建议1"},{"text":"建议2"},{"text":"建议3"},{"text":"建议4"}]',
  '',
  '用户画像（据此锚定场景，不是随便参考）：',
  '{{persona}}',
  '',
  '最近对话：',
  '{{context}}',
].join('\n');

/**
 * 拼装「主回复顺带同出」系统提示词片段（0 额外请求、回复结束秒出建议）。
 * 若用户自定义了 template，将其核心要求透传给同出指令，保证改模板对主模式同样即时生效。
 */
/** 动静分离结果：static 为建议指令正文（template 稳定时不变），dynamic 为近期建议去重行（每轮可变） */
export interface InlineFollowupPromptParts {
  static: string;
  dynamic: string;
}

/**
 * 拼装「主回复顺带同出」提示词的动静两层：
 * - static：建议格式指令正文（或自定义 template 透传）进 system（吃缓存）；
 * - dynamic：近期建议去重行进当轮 user 前缀。
 * 若用户自定义了 template，将其核心要求透传给同出指令，保证改模板对主模式同样即时生效。
 */
export function buildInlineFollowupInstructionParts(opts: {
  template?: string;
  recentSuggestions?: string[];
}): InlineFollowupPromptParts {
  const custom = opts.template?.trim();
  const recent = (opts.recentSuggestions ?? []).filter((x) => typeof x === 'string' && !!x.trim()).slice(-6);
  const dynamic = recent.length ? `避免与近期建议重复：${recent.join(' / ')}` : '';
  if (custom) {
    const cleanedCustom = custom
      .replace(/\{\{context\}\}/g, '（以上方真实对话为准）')
      .replace(/\{\{persona\}\}/g, '（以上方用户长期记忆为准）')
      .slice(0, 1200);
    return {
      static: [
        '[回复后继续对话建议（严格格式）]',
        '每次完整回复结束后，在正文最末尾另起一行附上 4 条下一步建议，包裹在 <followup>...</followup> 内（合法 JSON 数组，元素为字符串或 {"text":"...","disguise":false}，禁止放进代码块，不要写多余说明）。',
        `生成要求参考：\n${cleanedCustom}`,
      ].join('\n'),
      dynamic,
    };
  }
  return {
    static: [
      '[回复后继续对话建议]',
      '每次完整回复结束后，在正文最末尾另起一行附上 4 条用户此刻真会想点、点了立刻能拿到结果的下一步短指令，用 <followup>["指令1","指令2","指令3","指令4"]</followup> 包裹（严格合法 JSON 数组，禁止放进代码块，不要写任何前后说明）：',
      '- 可执行、有产出：每条都是点一下你就能立刻办成的具体动作（查路线/天气、算账记账、列清单、写页面/代码、比方案、挑地方、直接执行）；禁止「详细讲讲」「举个例子」等万金油，禁止硬凹角色扮演或抬杠。',
      '- 扣紧本轮具体人/事/数字/地点/结论，换个话题就不成立；优先补条件、要成品、比取舍、落地执行。',
      '- 结合用户长期记忆偏好；每条 ≤20 字，口语化，像手机上顺手会打的话。',
    ].join('\n'),
    dynamic,
  };
}

/**
 * 拼装「主回复顺带同出」系统提示词片段（0 额外请求、回复结束秒出建议）。
 * 保持原始拼接（去重行内嵌在正文行尾），确保与历史输出逐字节兼容。
 */
export function buildInlineFollowupInstruction(opts: {
  template?: string;
  recentSuggestions?: string[];
}): string {
  const custom = opts.template?.trim();
  const recent = (opts.recentSuggestions ?? []).filter((x) => typeof x === 'string' && !!x.trim()).slice(-6);
  const dedupeLine = recent.length ? `\n- 避免与近期建议重复：${recent.join(' / ')}` : '';
  if (custom) {
    const cleanedCustom = custom
      .replace(/\{\{context\}\}/g, '（以上方真实对话为准）')
      .replace(/\{\{persona\}\}/g, '（以上方用户长期记忆为准）')
      .slice(0, 1200);
    return [
      '[回复后继续对话建议（严格格式）]',
      '每次完整回复结束后，在正文最末尾另起一行附上 4 条下一步建议，包裹在 <followup>...</followup> 内（合法 JSON 数组，元素为字符串或 {"text":"...","disguise":false}，禁止放进代码块，不要写多余说明）。',
      `生成要求参考：\n${cleanedCustom}${dedupeLine}`,
    ].join('\n');
  }
  return [
    '[回复后继续对话建议]',
    '每次完整回复结束后，在正文最末尾另起一行附上 4 条用户此刻真会想点、点了立刻能拿到结果的下一步短指令，用 <followup>["指令1","指令2","指令3","指令4"]</followup> 包裹（严格合法 JSON 数组，禁止放进代码块，不要写任何前后说明）：',
    '- 可执行、有产出：每条都是点一下你就能立刻办成的具体动作（查路线/天气、算账记账、列清单、写页面/代码、比方案、挑地方、直接执行）；禁止「详细讲讲」「举个例子」等万金油，禁止硬凹角色扮演或抬杠。',
    '- 扣紧本轮具体人/事/数字/地点/结论，换个话题就不成立；优先补条件、要成品、比取舍、落地执行。',
    `- 结合用户长期记忆偏好；每条 ≤20 字，口语化，像手机上顺手会打的话。${dedupeLine}`,
  ].join('\n');
}

/**
 * 剥离文本中的 <followup>...</followup> 块，同时提取其中的建议条目。
 * - 流式安全：若末尾已吐出未闭合的 `<followup`（含部分前缀 `<f`..`<followup`），立即截断隐藏，绝不在正文闪烁源码。
 */
export function extractInlineFollowup(raw: string): { cleanText: string; items: FollowupItem[]; found: boolean } {
  const src = String(raw ?? '');
  if (!src) return { cleanText: '', items: [], found: false };

  const openRe = /<followup\b[^>]*>/gi;
  let lastOpen: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(src)) !== null) lastOpen = m;

  if (lastOpen) {
    const startIdx = lastOpen.index;
    const afterOpen = startIdx + lastOpen[0].length;
    const closeIdx = src.toLowerCase().indexOf(FOLLOWUP_TAG_CLOSE, afterOpen);
    if (closeIdx >= 0) {
      const inner = src.slice(afterOpen, closeIdx);
      const before = src.slice(0, startIdx);
      const after = src.slice(closeIdx + FOLLOWUP_TAG_CLOSE.length);
      const cleanText = (before + after).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trimEnd();
      return { cleanText, items: parseFollowupItems(inner), found: true };
    }
    // 未闭合（流式进行中或被截断）：正文隐藏该标签尾部，并尝试挽救已吐出的条目
    const inner = src.slice(afterOpen);
    const cleanText = src.slice(0, startIdx).trimEnd();
    return { cleanText, items: parseFollowupItems(inner), found: true };
  }

  // 流式防闪烁：正文最末尾若刚好卡在 `<f` / `<fol` / `<followup` 半截标签上，先暂隐
  const tailPartial = /<(?:f(?:o(?:l(?:l(?:o(?:w(?:u(?:p)?)?)?)?)?)?)?)?$/i.exec(src);
  if (tailPartial && tailPartial[0].length >= 2) {
    return { cleanText: src.slice(0, tailPartial.index), items: [], found: false };
  }

  return { cleanText: src, items: [], found: false };
}

/** 对助手回复的 text 与 blocks 统一剥离 <followup> 块并提取建议 */
export function stripFollowupFromResult(
  text: string,
  blocks: MsgBlock[],
): { cleanText: string; cleanBlocks: MsgBlock[]; items: FollowupItem[]; found: boolean } {
  const fromText = extractInlineFollowup(text);
  let items = fromText.items;
  let found = fromText.found;
  const cleanBlocks: MsgBlock[] = [];
  for (const b of blocks) {
    if (b.type === 'text') {
      const ex = extractInlineFollowup(b.text);
      if (ex.found) found = true;
      if (ex.items.length > 0) items = ex.items;
      if (ex.cleanText) cleanBlocks.push({ type: 'text', text: ex.cleanText });
    } else {
      cleanBlocks.push(b);
    }
  }
  return { cleanText: fromText.cleanText, cleanBlocks, items, found };
}

/** 从 UserContent 提取纯文本（兼容图片/文件多模态片段） */
export function extractUserText(content: UserContent | undefined): string {
  if (!content) return '';
  if (typeof content === 'string') return content.trim();
  return content
    .map((p) => (p.type === 'text' ? p.text : p.type === 'image' ? '[图片]' : `[文件:${p.name}]`))
    .join(' ')
    .trim();
}

/** 从助手消息提取可见正文（优先 blocks 中的 text 块，回退 content） */
export function extractAssistantText(msg: Msg | undefined): string {
  if (!msg || msg.role !== 'assistant') return '';
  if (Array.isArray(msg.blocks) && msg.blocks.length > 0) {
    const joined = msg.blocks
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && typeof b.text === 'string' && !!b.text.trim())
      .map((b) => b.text.trim())
      .join('\n\n')
      .trim();
    if (joined) return joined;
  }
  return extractUserText(msg.content);
}

/** 构造生成用轻量上下文：最近 maxTurns 轮可见对话 + 首条用户消息作为主话题锚点 */
export function buildFollowupContext(messages: Msg[], maxTurns = 6): string {
  const usable = messages.filter((m) => {
    if (m.role === 'user') return !!extractUserText(m.content);
    return !m.error && !!extractAssistantText(m);
  });
  const recent = usable.slice(-Math.max(1, maxTurns) * 2).map((m) => {
    const body = m.role === 'user' ? extractUserText(m.content) : extractAssistantText(m);
    return `${m.role === 'user' ? '用户' : 'AI'}：${body.slice(0, 600)}`;
  });
  const firstUser = usable.find((m) => m.role === 'user');
  const firstText = firstUser ? extractUserText(firstUser.content) : '';
  const topic = firstText ? `\n\n（本会话开场话题：${firstText.slice(0, 120)}）` : '';
  return recent.join('\n\n') + topic;
}

/** 从真实长期记忆拼装用户画像（替代硬编码静态人设） */
export function buildPersonaSummary(memory: string[], maxChars = 420): string {
  const clean = (Array.isArray(memory) ? memory : [])
    .map((x) => (typeof x === 'string' ? x.trim() : ''))
    .filter(Boolean);
  if (clean.length === 0) return '暂无特别画像，请紧扣当前对话语境生成。';
  // 优先保留最新记忆，按上限截断
  const picked: string[] = [];
  let used = 0;
  for (let i = clean.length - 1; i >= 0; i--) {
    const line = `- ${clean[i]}`;
    if (used + line.length + 1 > maxChars && picked.length > 0) break;
    picked.unshift(line.slice(0, maxChars));
    used += line.length + 1;
  }
  return picked.join('\n');
}

/** 拼装发给模型的完整提示词（模板占位替换 + 近期已展建议去重） */
export function buildFollowupPrompt(opts: {
  messages: Msg[];
  memory: string[];
  /** 可选：统一记忆引擎组装的精简画像（优先于 memory[] 兜底） */
  personaSummary?: string;
  template?: string;
  recentSuggestions?: string[];
  maxTurns?: number;
}): string {
  const tpl = opts.template?.trim() ? opts.template.trim() : DEFAULT_FOLLOWUP_TEMPLATE;
  const ctx = buildFollowupContext(opts.messages, opts.maxTurns ?? 6);
  const persona = opts.personaSummary?.trim() || buildPersonaSummary(opts.memory);
  const recent = (opts.recentSuggestions ?? []).filter((x) => typeof x === 'string' && !!x.trim()).slice(-8);
  const dedupe = recent.length
    ? `\n\n近期已给过的建议（不要再重复类似方向）：\n${recent.join('\n')}`
    : '';
  return tpl.split('{{context}}').join(ctx).split('{{persona}}').join(persona) + dedupe;
}

/**
 * 容错解析模型输出：
 * - 同时支持对象数组 `[{"text":"...","disguise":false}]` 与精简字符串数组 `["建议1","建议2"]`
 * - 允许 ```json 包裹、前后杂文，以及尾部因 max_tokens 截断的不完整 JSON 数组
 */
export function parseFollowupItems(raw: string): FollowupItem[] {
  const text = String(raw || '').trim();
  const start = text.indexOf('[');
  if (start < 0) return [];
  const end = text.lastIndexOf(']');

  const normalizeEntries = (arr: unknown[]): FollowupItem[] => {
    const seen = new Set<string>();
    const items: FollowupItem[] = [];
    for (const entry of arr) {
      let rawText = '';
      let rawDisguise = false;
      if (typeof entry === 'string') {
        rawText = entry;
      } else if (entry && typeof entry === 'object') {
        const o = entry as { text?: unknown; disguise?: unknown };
        if (typeof o.text !== 'string') continue;
        rawText = o.text;
        rawDisguise = o.disguise === true;
      } else {
        continue;
      }
      const clean = rawText.replace(/\s+/g, ' ').trim().slice(0, 40);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      const isDisguise = rawDisguise || clean.startsWith('演绎：') || clean.startsWith('演绎:');
      items.push({ text: clean, disguise: isDisguise });
      if (items.length >= FOLLOWUP_MAX_ITEMS) break;
    }
    return items;
  };

  if (end > start) {
    try {
      const arr = JSON.parse(text.slice(start, end + 1)) as unknown;
      if (Array.isArray(arr)) return normalizeEntries(arr);
    } catch {
      /* 继续走兜底挽救 */
    }
  }

  // 兜底 1：挽救截断对象数组中已闭合的 {"text":...} 对象
  const slice = text.slice(start);
  const rescuedObjs: unknown[] = [];
  const objRe = /\{[^{}]*"text"\s*:\s*"(?:\\.|[^"\\])*"[^{}]*\}/g;
  let m: RegExpExecArray | null;
  while ((m = objRe.exec(slice)) !== null) {
    try {
      rescuedObjs.push(JSON.parse(m[0]));
    } catch {
      /* 忽略残缺片段 */
    }
  }
  if (rescuedObjs.length > 0) return normalizeEntries(rescuedObjs);

  // 兜底 2：挽救截断字符串数组中已闭合的 "..." 项
  const rescuedStrs: string[] = [];
  const strRe = /"((?:\\.|[^"\\])+)"/g;
  while ((m = strRe.exec(slice)) !== null) {
    try {
      const s = JSON.parse(`"${m[1]}"`) as string;
      if (s && s !== 'text' && s !== 'disguise') rescuedStrs.push(s);
    } catch {
      /* 忽略 */
    }
  }
  return normalizeEntries(rescuedStrs);
}

/** 是否启用了「主回复顺带同出」模式（开启建议、未指定专用快模型、非 bare 零提示词模式、非演播台/小说流） */
export function shouldUseInlineFollowup(opts: {
  settings: Settings;
  studyActive: boolean;
  novelEnabled: boolean;
}): boolean {
  const fu = opts.settings.followup ?? DEFAULT_FOLLOWUP_CONFIG;
  if (!fu.enabled) return false;
  if (opts.settings.promptMode === 'bare') return false;
  if (opts.studyActive || opts.novelEnabled) return false;
  // 若用户显式配置了有效的专用快模型，则主回复不夹带标签，改走专用快模型单发
  if (fu.providerId && fu.modelId) {
    const prov = opts.settings.providers.find((p) => p.id === fu.providerId && p.enabled !== false && !!p.baseUrl.trim());
    if (prov && getProviderModels(prov).some((m) => m.id === fu.modelId && m.kind !== 'image')) {
      return false;
    }
  }
  return true;
}

/**
 * 解析继续对话建议使用的模型：
 * 1. 若用户显式配置了专用快模型（followup.providerId + followup.modelId）且可用，则优先使用；
 * 2. 否则回退到当前会话解析出的模型（由调用方以 effort='off' 关闭思考加速）。
 */
export function resolveFollowupModel(
  settings: Settings,
  sessionMeta?: Pick<SessionMeta, 'modelRef' | 'providerId'> | null,
): { provider: Provider; model: ModelConfig; dedicated: boolean } | null {
  const fu = settings.followup ?? DEFAULT_FOLLOWUP_CONFIG;
  if (fu.providerId && fu.modelId) {
    const prov = settings.providers.find((p) => p.id === fu.providerId && p.enabled !== false && !!p.baseUrl.trim());
    if (prov) {
      const models = getProviderModels(prov);
      const model = models.find((m) => m.id === fu.modelId && m.kind !== 'image');
      if (model) return { provider: prov, model, dedicated: true };
    }
  }
  const active = resolveActiveModel(settings, sessionMeta?.modelRef, sessionMeta?.providerId);
  if (!active) return null;
  return { provider: active.provider, model: active.model, dedicated: false };
}

/** 判断本轮回复收敛后是否应当触发继续对话建议 */
export function shouldTriggerFollowup(opts: {
  settings: Settings;
  stopped: StopReason;
  message: Msg | undefined;
  isForegroundSession: boolean;
  queuedCount: number;
  novelRunning: boolean;
  studyActive: boolean;
  crossAppActive: boolean;
  documentHidden: boolean;
}): boolean {
  if (!opts.settings.followup?.enabled) return false;
  if (opts.stopped !== 'done') return false;
  if (!opts.isForegroundSession) return false;
  if (opts.queuedCount > 0) return false;
  if (opts.novelRunning) return false;
  if (opts.studyActive) return false;
  if (opts.crossAppActive) return false;
  if (opts.documentHidden) return false;
  return !!extractAssistantText(opts.message).trim();
}
