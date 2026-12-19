/**
 * 上下文压缩与精准 token 估算。
 *
 * 核心原则：
 * - 单一真理窗口分母：始终取当前选中模型的 capabilities.maxInputTokens；
 * - 精准估算：包含 system + 活跃消息 + tool_calls + 活跃工具 JSON Schema，并支持 EMA 自适应 tokPerChar；
 * - 非破坏摘要压缩：达阈值时按工具配对边界安全切分早期消息，调模型生成交接摘要；
 *   界面完整历史永不删除，发给模型时用 [compacted summary] 替代早期区间；失败回滚、压缩无效自动熔断。
 */
import type { ToolSpec } from './providers/openai.ts';
import type { CtxPolicy, Msg, WireMessage } from './types.ts';
import { prependToUserWire } from './sessions.ts';

export const DEFAULT_CTX_POLICY: CtxPolicy = {
  autoCompact: true,
  threshold: 0.75,
  keepRecent: 6,
};

export const COMPACT_MIN_RANGE = 4;
export const SUMMARY_MAX_TOKENS = 2048;
export const SUMMARY_RETRY_MAX_TOKENS = 4096;
const SERIALIZE_TOOL_RESULT_CAP = 1000;
const SERIALIZE_TOOL_ARGS_CAP = 200;
const SEGMENT_INPUT_BUDGET_RATIO = 0.5;
const MAX_SEGMENTS = 12;

export function clampCtxPolicy(raw?: Partial<CtxPolicy> | null): CtxPolicy {
  const th = Number(raw?.threshold);
  const kr = Number(raw?.keepRecent);
  return {
    autoCompact: raw?.autoCompact !== false,
    threshold: Number.isFinite(th) ? Math.min(0.95, Math.max(0.5, th)) : DEFAULT_CTX_POLICY.threshold,
    keepRecent: Number.isFinite(kr) ? Math.min(20, Math.max(2, Math.floor(kr))) : DEFAULT_CTX_POLICY.keepRecent,
  };
}

/** 字符级保守 token 估算（支持 EMA tokPerChar 校准；默认中英混合约 0.45 tok/char） */
export function estStringTokens(text: string, tokPerChar = 0.45): number {
  if (!text) return 0;
  return Math.ceil(text.length * tokPerChar) + 2;
}

/** EMA 学习真实 promptTokens 与字符估算的比率，让后续预估贴近上游真实 tokenizer。 */
export function learnTokPerChar(current: number | undefined, rawChars: number, realPromptTokens: number): number {
  const base = current && Number.isFinite(current) && current > 0 ? current : 0.45;
  if (!Number.isFinite(rawChars) || rawChars < 100 || !Number.isFinite(realPromptTokens) || realPromptTokens <= 0) {
    return base;
  }
  const ratio = realPromptTokens / rawChars;
  if (!Number.isFinite(ratio) || ratio <= 0.1 || ratio > 2.5) return base;
  return Math.min(2.0, Math.max(0.18, base * 0.55 + ratio * 0.45));
}

/** 估算实际发给模型的 WireMessage[] + ToolSpec[] 的总字符数与 token 数（图片按 ~1000 token）。 */
export function estimateWirePayload(
  messages: WireMessage[],
  tools: ToolSpec[] = [],
  tokPerChar = 0.45,
): { tokens: number; chars: number; toolTokens: number } {
  let chars = 0;
  let imageTokens = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') {
      chars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text') chars += p.text.length;
        else if (p.type === 'image_url') imageTokens += 1000;
      }
    }
    if (m.tool_calls?.length) {
      chars += JSON.stringify(m.tool_calls).length;
    }
    chars += 16;
  }
  const toolChars = tools.length ? JSON.stringify(tools).length : 0;
  const toolTokens = Math.ceil(toolChars * tokPerChar);
  const tokens = Math.ceil(chars * tokPerChar) + toolTokens + imageTokens;
  return { tokens, chars: chars + toolChars, toolTokens };
}

function isAssistantWithTools(m: WireMessage): boolean {
  return m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
}

/** 选取可安全压缩区间 [start, end)：永不切 system、永不切断 assistant(tool_calls) ↔ tool 配对。 */
export function selectCompactRange(messages: WireMessage[], keepRecent: number): { start: number; end: number } | null {
  const start = messages[0]?.role === 'system' ? 1 : 0;
  const len = messages.length;
  let end = len - Math.max(2, keepRecent);
  while (end > start && end < len && messages[end]?.role === 'tool') end -= 1;
  while (end > start && isAssistantWithTools(messages[end - 1])) end -= 1;
  if (end <= start || end - start < COMPACT_MIN_RANGE) return null;
  return { start, end };
}

function truncateChars(s: string, cap: number): string {
  const chars = Array.from(s);
  if (chars.length <= cap) return s;
  return `${chars.slice(0, cap).join('')}…[truncated]`;
}

function truncateHeadTail(s: string, cap: number): string {
  const chars = Array.from(s);
  if (chars.length <= cap) return s;
  const head = Math.floor(cap * 0.6);
  const tail = cap - head;
  return `${chars.slice(0, head).join('')}…[省略 ${chars.length - cap} 字]…${chars.slice(chars.length - tail).join('')}`;
}

export function serializeWireMessage(m: WireMessage): string {
  const parts: string[] = [];
  if (typeof m.content === 'string' && m.content) {
    parts.push(m.role === 'tool' ? truncateHeadTail(m.content, SERIALIZE_TOOL_RESULT_CAP) : m.content);
  } else if (Array.isArray(m.content)) {
    const txt = m.content.map((p) => (p.type === 'text' ? p.text : '[图片]')).join(' ');
    if (txt) parts.push(txt);
  }
  if (m.tool_calls?.length) {
    for (const tc of m.tool_calls) {
      parts.push(`调用工具 ${tc.function.name}(${truncateChars(tc.function.arguments || '', SERIALIZE_TOOL_ARGS_CAP)})`);
    }
  }
  return `[${m.role}]: ${parts.join(' ')}`;
}

function segmentRange(messages: WireMessage[], start: number, end: number, perSegTokens: number, tokPerChar: number): Array<{ start: number; end: number }> {
  const segments: Array<{ start: number; end: number }> = [];
  if (start >= end) return segments;
  const budget = Math.max(512, perSegTokens);
  let segStart = start;
  let acc = 0;
  for (let i = start; i < end; i++) {
    acc += estStringTokens(serializeWireMessage(messages[i]), tokPerChar);
    const atUserBoundary = i + 1 < end && messages[i + 1]?.role === 'user';
    if (acc >= budget && atUserBoundary && segments.length + 1 < MAX_SEGMENTS) {
      segments.push({ start: segStart, end: i + 1 });
      segStart = i + 1;
      acc = 0;
    }
  }
  segments.push({ start: segStart, end });
  return segments;
}

export const COMPACT_INSTRUCTION =
  '你是上下文压缩助手。请把以下历史对话整理成一段简洁、高信息密度的中文交接摘要，保留：已达成的决定、关键事实与偏好、涉及的文件/配置/插件/应用 ID、未解决的问题以及当前任务进展。只输出摘要正文，不要寒暄或解释。';

export const COMPACT_ROLLING_INSTRUCTION =
  '你正在增量压缩长对话。下面给出「已有摘要」和「新增对话片段」，请合并为一份最新的中文交接摘要，保留两边所有关键决定、事实、配置/插件/应用 ID、遗留错误和当前任务状态。只输出合并后的摘要正文。';

export type SummaryCompleteFn = (req: { system: string; user: string; maxTokens: number }) => Promise<{ text: string; truncated: boolean }>;

export interface CompactOutcome {
  ok: boolean;
  summary?: string;
  removedMessages?: number;
  tokensBefore?: number;
  tokensAfter?: number;
  error?: string;
}

/**
 * 按 UI Msg 维度精确选取压缩切分点：
 * - 保证保留尾部 >= keepRecent 条消息；
 * - 保证切分点之后的第一条保留消息是 role==='user'，避免 buildContext 静默跳过孤立 assistant 消息；
 * - 保证被压缩区间 [0, cut) 至少 2 条消息（若无法对齐到 user 边界则返回 null）。
 */
export function selectMsgCompactCut(activeMsgs: Msg[], keepRecent: number): { cut: number; coveredUntilMsgId: string } | null {
  const keepN = Math.max(2, keepRecent);
  if (activeMsgs.length < keepN + 2) return null;
  let cut = activeMsgs.length - keepN;
  // 优先往左移（多保留一点近期上下文）找到 role === 'user' 边界
  while (cut > 2 && activeMsgs[cut]?.role !== 'user') cut -= 1;
  // 若向左未找到，再尝试向右最多挪 1 步（前提保留仍 >= 2）
  if (activeMsgs[cut]?.role !== 'user') {
    let right = activeMsgs.length - keepN + 1;
    while (right <= activeMsgs.length - 2 && activeMsgs[right]?.role !== 'user') right += 1;
    if (right <= activeMsgs.length - 2 && activeMsgs[right]?.role === 'user') {
      cut = right;
    }
  }
  if (cut < 2 || cut >= activeMsgs.length) return null;
  return { cut, coveredUntilMsgId: activeMsgs[cut - 1].id };
}

/** 仅对显式给定的 WireMessage[] 区间执行滚动分段摘要（用于与 Msg 边界严格对齐的会话压缩）。 */
export async function summarizeWireSlice(
  slice: WireMessage[],
  windowTokens: number,
  complete: SummaryCompleteFn,
  tokPerChar = 0.45,
): Promise<{ ok: boolean; summary?: string; error?: string }> {
  if (slice.length < 1) return { ok: false, error: '历史消息不足，无需压缩' };

  const summarize = async (maxTokens: number, extraSuffix: string): Promise<string> => {
    const perSeg = Math.floor(windowTokens * SEGMENT_INPUT_BUDGET_RATIO);
    const segs = segmentRange(slice, 0, slice.length, perSeg, tokPerChar);
    const ser = (s: number, e: number): string => slice.slice(s, e).map(serializeWireMessage).join('\n\n');
    let running = '';
    for (const seg of segs) {
      const text = ser(seg.start, seg.end);
      const res = await complete({
        system: (running ? COMPACT_ROLLING_INSTRUCTION : COMPACT_INSTRUCTION) + extraSuffix,
        user: running ? `<已有摘要>\n${running}\n</已有摘要>\n\n<新增片段>\n${text}\n</新增片段>` : text,
        maxTokens,
      });
      if (!res.text.trim()) throw new Error(res.truncated ? '__TRUNCATED__' : '__EMPTY__');
      running = res.text.trim();
    }
    return running;
  };

  try {
    let summary: string;
    try {
      summary = await summarize(SUMMARY_MAX_TOKENS, '');
    } catch (e) {
      if (e instanceof Error && e.message === '__TRUNCATED__') {
        summary = await summarize(SUMMARY_RETRY_MAX_TOKENS, '\n请直接输出摘要正文，不要输出思考过程。');
      } else {
        throw e;
      }
    }
    if (!summary.trim()) return { ok: false, error: '模型返回了空摘要' };
    return { ok: true, summary: summary.trim() };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg === '__EMPTY__' ? '模型返回了空摘要' : msg };
  }
}

/**
 * 压缩 WireMessage[] 中的早期区间 [start, end) 为单条 `[历史对话摘要]` user 消息。
 * 失败时自动回滚原数组（非破坏），截断时翻倍 maxTokens 重试一次。
 */
export async function compactWireMessages(
  messages: WireMessage[],
  windowTokens: number,
  keepRecent: number,
  complete: SummaryCompleteFn,
  tokPerChar = 0.45,
): Promise<CompactOutcome> {
  const range = selectCompactRange(messages, keepRecent);
  if (!range) return { ok: false, error: '历史消息不足，无需压缩' };
  const { start, end } = range;
  const snapshot = messages.slice();
  const tokensBefore = estimateWirePayload(messages, [], tokPerChar).tokens;

  const res = await summarizeWireSlice(messages.slice(start, end), windowTokens, complete, tokPerChar);
  if (!res.ok || !res.summary) {
    messages.length = 0;
    messages.push(...snapshot);
    return { ok: false, error: res.error || '压缩失败' };
  }
  const summary = res.summary;
  const sumBlock = `[历史对话摘要]\n${summary}`;
  // 若被移除区间后紧跟 user 消息，直接合并入该 user 消息防止连续两条 user
  if (end < messages.length && messages[end]?.role === 'user') {
    messages.splice(start, end - start);
    messages[start] = prependToUserWire(messages[start], sumBlock);
  } else {
    messages.splice(start, end - start, { role: 'user', content: sumBlock });
  }
  const tokensAfter = estimateWirePayload(messages, [], tokPerChar).tokens;
  return { ok: true, summary, removedMessages: end - start, tokensBefore, tokensAfter };
}
