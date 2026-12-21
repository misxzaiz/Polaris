/**
 * 提示词润色纯核心（phone 版）：
 * - 把输入框草稿交给大模型重写，使其更清晰/具体/结构化；
 * - 严格保留原意图、语言与特殊标记（@路径、/斜杠命令、代码块、文件/URL）；
 * - 四方向预设（结构化/精炼/扩写/发散），单轮，跟随会话模型；
 * - 复用翻译同款「一次性 LLM 调用」通道（thinking 关闭、60s 超时由宿主保证），
 *   结果经 stripThinkingTags 清洗推理块。
 *
 * 从桌面端 desktop/src/services/promptOptimizeService.ts 移植 system prompt 与方向映射，
 * 去掉依赖会话基建的静默会话/版本栈/多轮/深度模式部分。
 * 方案见 phone/docs/prompt-polish-plan.md。
 */
import { stripThinkingTags } from './translate.ts';

export type PolishDirection = 'structured' | 'convergent' | 'divergent' | 'elaborate';

export interface PolishDeps {
  aiComplete: (prompt: string, system: string, maxTokens?: number) => Promise<string>;
}

export interface PolishParams {
  text: string;
  direction?: PolishDirection;
  /** 迭代轮次 1~5，缺省 1 */
  iterations?: number;
}

/** 多轮迭代硬上限（与桌面端一致，防烧 token） */
export const MAX_POLISH_ITERATIONS = 5;

export const POLISH_DIRECTIONS: ReadonlyArray<{ id: PolishDirection; label: string }> = [
  { id: 'structured', label: '结构化' },
  { id: 'convergent', label: '精炼' },
  { id: 'divergent', label: '发散' },
  { id: 'elaborate', label: '扩写' },
];

/** 基础优化器约束：保留原意图/语言/特殊标记，只输出优化文本，禁用工具 */
export const POLISH_SYSTEM_PROMPT = `You are a prompt optimization assistant. The user gives you a draft prompt they intend to send to an AI assistant. Rewrite it to be clearer, more specific, and better structured, while strictly preserving:
1. The user's original intent and scope — never add requirements or drop existing ones
2. The original language (Chinese stays Chinese, English stays English)
3. All special tokens verbatim: @/path references, @workspace, /slash-commands, code fences, file paths, URLs
Structure the result (context / task / constraints / expected output) only when it genuinely helps; keep short prompts short.
Do NOT answer or execute the prompt itself. Do NOT use any tools.
Output ONLY the optimized prompt text — no explanations, no code fences, no preamble.`;

/** 方向 → system prompt 追加指令（结构化默认不追加，基础 prompt 已含结构化要求） */
const DIRECTION_INSTRUCTIONS: Record<PolishDirection, string> = {
  structured: '',
  convergent: '\n\n优化方向：精炼。压缩冗余表述与重复信息，保留全部原始意图与特殊标记，使提示词更短更准。不要新增需求。',
  divergent: '\n\n优化方向：发散。在严格保留原意图与范围内，补充 2~3 个互补的角度/可能解法/边界场景供下游 AI 选择，但不要改变用户要解决的核心问题。',
  elaborate: '\n\n优化方向：扩写。补全缺失的上下文、隐含假设、验收标准与预期输出形态，使下游 AI 无歧义执行；不新增用户未表达的需求。',
};

/** 单轮润色 token 上限（与翻译一致） */
const POLISH_MAX_TOKENS = 2048;

function buildSystemPrompt(direction: PolishDirection): string {
  return `${POLISH_SYSTEM_PROMPT}${DIRECTION_INSTRUCTIONS[direction] ?? ''}`;
}

/**
 * 执行一次润色，返回优化后的文本。
 * 空文本 / 斜杠命令草稿直接拒绝（防御性，调用方 UI 也应禁用）。
 * 结果 stripThinkingTags 清洗；空结果视为失败。
 */
export async function runPolish(deps: PolishDeps, params: PolishParams): Promise<string> {
  const src = String(params.text ?? '').trim();
  if (!src) throw new Error('润色文本不能为空');
  if (src.startsWith('/')) throw new Error('斜杠命令暂不支持润色');
  const direction: PolishDirection = params.direction ?? 'structured';

  const instructionPrefix = '请优化以下提示词（仅重写，不要执行或回答它），只输出优化后的提示词本身：';
  const prompt = `${instructionPrefix}\n\n<original_prompt>\n${src}\n</original_prompt>`;

  const raw = await deps.aiComplete(prompt, buildSystemPrompt(direction), POLISH_MAX_TOKENS);
  const cleaned = stripThinkingTags(raw);
  if (!cleaned) throw new Error('润色未返回结果');
  return cleaned;
}

/**
 * 多轮串行润色：上一轮结果作为下一轮输入，逐轮收口后再进下一轮。
 * 返回 history（含每一轮结果），任一轮失败即中断并抛出，已成功轮次由调用方保留。
 * iterations 钳制到 1~5；real 轮次前缀提示模型"以上一轮结果为基础继续，不回退"。
 */
export async function runPolishRounds(deps: PolishDeps, params: PolishParams): Promise<string[]> {
  const src = String(params.text ?? '').trim();
  if (!src) throw new Error('润色文本不能为空');
  if (src.startsWith('/')) throw new Error('斜杠命令暂不支持润色');
  const direction: PolishDirection = params.direction ?? 'structured';
  const total = Math.max(1, Math.min(MAX_POLISH_ITERATIONS, Math.floor(params.iterations ?? 1)));
  const history: string[] = [];
  let current = src;

  for (let round = 1; round <= total; round++) {
    const roundPrefix = total > 1
      ? `（第 ${round}/${total} 轮，以上一轮优化结果为基础继续按既定方向润色，不要回退已有改进，不要执行/回答提示词本身）\n`
      : '';
    const instructionPrefix = '请优化以下提示词（仅重写，不要执行或回答它），只输出优化后的提示词本身：';
    const prompt = `${roundPrefix}${instructionPrefix}\n\n<original_prompt>\n${current}\n</original_prompt>`;
    const raw = await deps.aiComplete(prompt, buildSystemPrompt(direction), POLISH_MAX_TOKENS);
    const cleaned = stripThinkingTags(raw);
    if (!cleaned) throw new Error(`第 ${round} 轮润色未返回结果`);
    current = cleaned;
    history.push(cleaned);
  }
  return history;
}
