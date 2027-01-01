/**
 * 工具循环：模型 ↔ 工具 的闭环。
 *
 * 模型说要调工具 → 执行 → 结果回灌 → 再问模型，直到模型不再要工具、
 * 达到轮数上限、用户停止或出错。与具体模型、具体传输、具体界面都无关。
 * v1.1：新增流式工具参数增量回调（支持 HTML 实时预览）与 usage 汇总。
 */
import type { AiCallKind, AiCallTraceDoc, AiTraceModelResult, MsgBlock, StopReason, ToolCall, ToolCardData, ToolImage, ToolStatus, ToolTrace, Usage, UsageRecord, WireMessage } from './types.ts';
import type { ChatOptions, ChatResult, ToolSpec } from './providers/openai.ts';
import { ModelDetailRecorder } from './ai-trace.ts';
import type { AiTurnTraceRecorder } from './ai-trace.ts';

/** 工具的返回：文本给模型和界面，image 额外回灌给支持看图的模型，card 在消息流内嵌渲染 */
export interface ToolOutput {
  text: string;
  image?: ToolImage;
  card?: ToolCardData;
}

/** 工具执行期上下文：供交互表单等长挂起工具实时推送卡片状态与响应取消信号 */
export interface ToolRunContext {
  sessionId?: string;
  runId?: string;
  workspace?: string;
  callId: string;
  signal: AbortSignal;
  setCard: (card: ToolCardData) => void;
}

export interface ToolDef {
  name: string;
  /** 中文短名，用于界面展示 */
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  capability: string;
  /** 会改变手机/电脑/配置状态的工具：按审批策略可能先询问用户，且同轮内串行执行避免并发冲突 */
  mutating?: boolean;
  /** 允许短时间内以相同参数重复调用的轮询型工具（如后台任务 wait/output），豁免重复调用护栏 */
  repeatable?: boolean;
  /** 权限分类（供三档自主权限精准判定） */
  risk?: 'read' | 'safe-write' | 'config' | 'plugin' | 'computer';
  timeoutMs?: number;
  summary?: (args: Record<string, unknown>) => string;
  run: (args: Record<string, unknown>, ctx?: ToolRunContext) => Promise<string | ToolOutput>;
}

export type ModelFn = (messages: WireMessage[], opts: ChatOptions) => Promise<ChatResult>;

export interface LoopHooks {
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onToolStart?: (trace: ToolTrace) => void;
  onToolEnd?: (trace: ToolTrace) => void;
  onToolArgsDelta?: (trace: ToolTrace) => void;
  onBlocks?: (blocks: MsgBlock[]) => void;
  onUsage?: (usage: Usage) => void;
  onStepUsage?: (record: UsageRecord) => void;
  /** 返回 true 表示允许执行 */
  approve?: (trace: ToolTrace, tool: ToolDef) => Promise<boolean>;
  /** 每轮调用模型前触发（可用于跨应用人工接手时挂起循环而不丢上下文） */
  beforeStep?: (ctx: { step: number }) => Promise<void> | void;
  /** 每个工具即将执行前触发（可用于挂起等待用户交回控制权） */
  beforeTool?: (trace: ToolTrace, tool: ToolDef) => Promise<void> | void;
  /** 达到工具轮数上限、即将让模型做无工具收尾总结时触发 */
  onMaxStepsSummary?: (info: { maxSteps: number; toolCalls: number }) => void;
  /** 每次真实模型调用开始（beforeStep 更早，适合创建调用记录） */
  onModelCallStart?: (info: { callId: string; kind: AiCallKind; step: number }) => void;
  /** 每次真实模型调用结束 */
  onModelCallEnd?: (info: { result: AiTraceModelResult; error?: string }) => void;
}

export interface LoopConfig {
  maxSteps: number;
  maxResultChars: number;
  toolTimeoutMs: number;
  /** 多步循环内回灌给模型的工具截图滑动窗口上限（默认 2，更早截图自动降级为文字占位以防越跑越慢） */
  maxHistoryImages?: number;
  /** 达到 maxSteps 上限时自动追加一次无工具调用的收尾总结轮（默认 true） */
  summarizeOnMaxSteps?: boolean;
  /** 同参数重复调用护栏窗口（毫秒，默认 5000；0 表示关闭） */
  repeatWindowMs?: number;
  /** 同一工具连续失败达到该次数时附带换路诊断提示（默认 3；0 表示关闭） */
  consecutiveFailNudge?: number;
  /** 输出因 max_tokens/length 截断时自动续写次数上限（默认 2；0 表示关闭） */
  autoContinueOnLength?: number;
  /** 循环中途上下文接近窗口上限时的压缩钩子（就地修改 history 并返回 true 表示已压缩） */
  compactHistory?: (history: WireMessage[], lastPromptTokens: number) => Promise<boolean>;
  needsApproval: (tool: ToolDef, args: Record<string, unknown>) => boolean;
}

export interface LoopResult {
  text: string;
  reasoning: string;
  tools: ToolTrace[];
  blocks: MsgBlock[];
  steps: number;
  stopped: StopReason;
  usage?: Usage;
  durationMs: number;
  error?: string;
}

export class LoopCancelled extends Error {
  constructor() {
    super('已停止');
    this.name = 'LoopCancelled';
  }
}

export const DEFAULT_LOOP_CONFIG: LoopConfig = {
  maxSteps: 12,
  maxResultChars: 20000,
  /** 0 = 不限制工具执行时长，由用户主动停止或具体工具自行约束 */
  toolTimeoutMs: 0,
  maxHistoryImages: 2,
  summarizeOnMaxSteps: true,
  repeatWindowMs: 5000,
  consecutiveFailNudge: 3,
  autoContinueOnLength: 2,
  needsApproval: () => false,
};

const TOOL_IMG_TAG = '（上面这次工具调用返回的图片如下）';

/** 裁剪循环内较早轮次的工具截图，仅保留最近 maxKeep 张原图，显著降低多步操作延迟与 Token 膨胀 */
export function pruneHistoryImages(history: WireMessage[], maxKeep = 2): WireMessage[] {
  if (maxKeep < 0) return history;
  const toolImgIndices: number[] = [];
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    const isToolShot = m.content.some((p) => p.type === 'text' && p.text === TOOL_IMG_TAG)
      && m.content.some((p) => p.type === 'image_url');
    if (isToolShot) toolImgIndices.push(i);
  }
  if (toolImgIndices.length <= maxKeep) return history;
  const dropSet = new Set(toolImgIndices.slice(0, toolImgIndices.length - maxKeep));
  return history.map((m, idx) =>
    dropSet.has(idx)
      ? { role: 'user', content: '（较早步骤的工具屏幕截图已省略，仅保留最近画面以加快响应）' }
      : m,
  );
}

/** 解析模型的工具参数；合法对象返回对象，空串视为无参数，语法错误返回 null。 */
export function parseArgs(text: string): Record<string, unknown> | null {
  if (!text || !text.trim()) return {};
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function toToolSpec(tool: ToolDef): ToolSpec {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}

export function truncateText(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.7);
  const tail = Math.floor(max * 0.25);
  return `${s.slice(0, head)}\n…（中间省略 ${s.length - head - tail} 字）…\n${s.slice(s.length - tail)}`;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 合并多步工具调用的 usage：promptTokens 取最新一步（代表最新上下文占用），totalPromptTokens/completionTokens/cache* 全部同口径累加。 */
function mergeUsage(prev: Usage | undefined, next: Usage | undefined): Usage | undefined {
  if (!next) return prev;
  if (!prev) {
    return {
      ...next,
      ...(next.promptTokens !== undefined && next.totalPromptTokens === undefined ? { totalPromptTokens: next.promptTokens } : {}),
    };
  }
  const promptTokens = next.promptTokens ?? prev.promptTokens;
  const prevTotalIn = prev.totalPromptTokens ?? prev.promptTokens ?? 0;
  const nextTotalIn = next.totalPromptTokens ?? next.promptTokens ?? 0;
  const totalPromptTokens = prevTotalIn + nextTotalIn;
  const completionTokens = (prev.completionTokens ?? 0) + (next.completionTokens ?? 0);
  const cacheReadTokens = (prev.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0);
  const cacheWriteTokens = (prev.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0);
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(totalPromptTokens > 0 ? { totalPromptTokens } : {}),
    ...(completionTokens > 0 || next.completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalPromptTokens > 0 ? { totalTokens: totalPromptTokens + completionTokens } : next.totalTokens !== undefined ? { totalTokens: next.totalTokens } : {}),
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
  };
}

/** 给工具执行加上「用户停止」与「超时」两道闸。 */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (fn: () => void) => () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = settle(() => reject(new LoopCancelled()));
    if (timeoutMs > 0) {
      timer = setTimeout(
        settle(() => reject(new Error(`工具执行超时（${Math.round(timeoutMs / 1000)} 秒）`))),
        timeoutMs,
      );
    }
    signal.addEventListener('abort', onAbort);
    if (signal.aborted) return onAbort();
    p.then(
      (v) => settle(() => resolve(v))(),
      (e) => settle(() => reject(e))(),
    );
  });
}

/** 用户点停止时立刻不再等模型：哪怕底层传输不理会中止信号、迟迟不返回。 */
function cancelOnAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new LoopCancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
    if (signal.aborted) onAbort();
  });
}

export type ResolvedLoopToolCall =
  | { ok: true; tool: ToolDef; args: Record<string, unknown>; argsText: string; viaCap?: boolean }
  | { ok: false; error: string; displayName?: string };

export async function runAgentLoop(opts: {
  model: ModelFn;
  messages: WireMessage[];
  tools: ToolDef[];
  signal: AbortSignal;
  hooks?: LoopHooks;
  config?: Partial<LoopConfig>;
  /** 可选工具调用解包器（如把 cap_call 解包为内部真实 ToolDef，完整保留审批门、串并行调度与卡片身份） */
  resolveToolCall?: (call: ToolCall) => ResolvedLoopToolCall | null;
  /** 可选 AI 调用摘要记录器；详情由 controller 从 provider 采集 */
  traceRecorder?: AiTurnTraceRecorder;
  /** 可选每步 AI 原样详情采集器 */
  detailRecorder?: (detail: AiCallTraceDoc) => void;
  /** 本轮助手消息 ID，用于详情记录归属 */
  detailMessageId?: string;
  /** 本轮会话 ID，用于详情记录归属与级联清理 */
  detailSessionId?: string;
  owner?: Pick<ToolRunContext, 'sessionId' | 'runId' | 'workspace'>;
  checkTool?: (tool: ToolDef) => string | undefined;
}): Promise<LoopResult> {
  const cfg: LoopConfig = { ...DEFAULT_LOOP_CONFIG, ...(opts.config ?? {}) };
  const hooks = opts.hooks ?? {};
  const tools = new Map(opts.tools.map((t) => [t.name, t] as const));
  const specs = opts.tools.length ? opts.tools.map(toToolSpec) : undefined;
  const history = [...opts.messages];
  const traces: ToolTrace[] = [];
  const blocks: MsgBlock[] = [];
  const streamingTraces = new Map<string, ToolTrace>();
  let text = '';
  let reasoning = '';
  let steps = 0;
  let totalUsage: Usage | undefined;
  let lastPromptTokens = 0;
  let autoContinueLeft = Math.max(0, cfg.autoContinueOnLength ?? 2);
  // 纯文本轮空回（无正文无工具）重试额度：网关偶发 200 空流时救一把；每次循环重问模型前消耗一个额度，用完走 reasoning 降级/报错
  let emptyRetryLeft = 1;
  const recentCallStats = new Map<string, { at: number; count: number; hadImage: boolean }>();
  const consecutiveFails = new Map<string, number>();
  const loopStartedAt = Date.now();

  // onBlocks 在控制器合批之前逐片触发。文本块按写入替换，已发布的块可一直复用，不能就地校正旧快照。
  const snapshotBlocks = (): MsgBlock[] => blocks.map((b) => (b.type === 'tool' ? { type: 'tool', trace: { ...b.trace } } : b));
  const emitBlocks = (): void => {
    hooks.onBlocks?.(snapshotBlocks());
  };

  const appendBlockText = (kind: 'text' | 'thinking', chunk: string): void => {
    if (!chunk) return;
    const last = blocks[blocks.length - 1];
    if (last?.type === kind) {
      if (hooks.onBlocks) blocks[blocks.length - 1] = { type: kind, text: last.text + chunk };
      else last.text += chunk;
    } else blocks.push({ type: kind, text: chunk });
    emitBlocks();
  };

  const correctLastText = (value: string): void => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i].type !== 'text') continue;
      blocks[i] = { type: 'text', text: value };
      break;
    }
  };

  const finish = (stopped: StopReason, error?: string): LoopResult => ({
    text,
    reasoning,
    tools: traces,
    blocks: snapshotBlocks(),
    steps,
    stopped,
    ...(totalUsage ? { usage: totalUsage } : {}),
    durationMs: Math.max(1, Date.now() - loopStartedAt),
    error,
  });

  async function runTool(
    call: ToolCall,
    resolved: ResolvedLoopToolCall | null = null,
  ): Promise<{ id: string; content: string; image?: ToolImage }> {
    const tool = resolved ? (resolved.ok ? resolved.tool : undefined) : tools.get(call.name);
    const args = resolved ? (resolved.ok ? resolved.args : null) : parseArgs(call.argsText);
    const effectiveName = resolved
      ? resolved.ok
        ? resolved.tool.name
        : resolved.displayName || call.name
      : call.name;
    const effectiveArgsText = resolved && resolved.ok ? resolved.argsText : call.argsText;

    // 若在参数流式阶段已创建预览 trace，复用它避免重复插入
    let trace = streamingTraces.get(call.id);
    if (trace) {
      streamingTraces.delete(call.id);
      trace.name = effectiveName;
      trace.args = args ?? { 原始参数: effectiveArgsText.slice(0, 200) };
      trace.argsText = effectiveArgsText;
      trace.status = 'running';
      emitBlocks();
      hooks.onToolEnd?.(trace);
    } else {
      trace = {
        id: call.id,
        name: effectiveName,
        args: args ?? { 原始参数: effectiveArgsText.slice(0, 200) },
        argsText: effectiveArgsText,
        status: 'running',
        startedAt: Date.now(),
      };
      traces.push(trace);
      blocks.push({ type: 'tool', trace });
      emitBlocks();
      hooks.onToolStart?.(trace);
    }
    const end = (status: ToolStatus, result: string): { id: string; content: string; image?: ToolImage } => {
      trace!.status = status;
      trace!.result = result;
      emitBlocks();
      hooks.onToolEnd?.(trace!);
      return { id: call.id, content: result, image: trace!.image };
    };
    if (resolved && !resolved.ok) return end('error', resolved.error);
    if (!tool) return end('error', `没有名为 ${effectiveName} 的工具`);
    if (!args) return end('error', '参数不是合法的 JSON，请重新调用并给出合法的参数');
    // 重复相同调用护栏（排除 repeatable 轮询型工具；返回实时截图/画面类观察工具放宽）
    const repeatWin = cfg.repeatWindowMs ?? 5000;
    const callSig = `${effectiveName}::${effectiveArgsText.trim()}`;
    if (repeatWin > 0 && !tool.repeatable) {
      const prev = recentCallStats.get(callSig);
      if (prev && !prev.hadImage && Date.now() - prev.at <= repeatWin) {
        return end('error', `重复调用已跳过：你刚刚已经用完全相同的参数调用过 ${effectiveName}。请基于上一次返回的结果继续推进，或更换参数/方案，不要原地重试。`);
      }
    }
    const blocked = opts.checkTool?.(tool);
    if (blocked) return end('denied', blocked);
    if (hooks.beforeTool) {
      await hooks.beforeTool(trace, tool);
      if (opts.signal.aborted) throw new LoopCancelled();
    }
    if (cfg.needsApproval(tool, args)) {
      const allowed = await (hooks.approve ? hooks.approve(trace, tool) : Promise.resolve(true));
      if (opts.signal.aborted) throw new LoopCancelled();
      if (!allowed) return end('denied', '用户拒绝了这次操作。不要再尝试，直接向用户说明情况。');
    }
    // 审批可能跨越配置变更，授权只能缩小，不能复用已撤销的能力。
    const revoked = opts.checkTool?.(tool);
    if (revoked) return end('denied', revoked);
    const t0 = Date.now();
    const runCtx: ToolRunContext = {
      ...opts.owner,
      callId: call.id,
      signal: opts.signal,
      setCard: (card) => {
        trace!.card = card;
        emitBlocks();
        hooks.onToolEnd?.(trace!);
      },
    };
    try {
      const out = await raceAbort(tool.run(args, runCtx), opts.signal, tool.timeoutMs ?? cfg.toolTimeoutMs);
      consecutiveFails.set(effectiveName, 0);
      if (typeof out !== 'string') {
        if (out.image) trace.image = out.image;
        if (out.card) trace.card = out.card;
        return end('done', truncateText(out.text, cfg.maxResultChars));
      }
      return end('done', truncateText(out, cfg.maxResultChars));
    } catch (e) {
      if (e instanceof LoopCancelled || opts.signal.aborted) {
        trace.status = 'error';
        trace.result = '已停止';
        emitBlocks();
        hooks.onToolEnd?.(trace);
        throw e;
      }
      const fails = (consecutiveFails.get(effectiveName) ?? 0) + 1;
      consecutiveFails.set(effectiveName, fails);
      const elapsedMs = Date.now() - t0;
      const reason = errMsg(e);
      console.warn(`[agent-loop] tool "${effectiveName}" failed after ${elapsedMs}ms: ${reason}`);
      const nudgeThreshold = cfg.consecutiveFailNudge ?? 3;
      const nudge =
        nudgeThreshold > 0 && fails >= nudgeThreshold && fails % nudgeThreshold === 0
          ? `\n（诊断提示：${effectiveName} 已连续失败 ${fails} 次。请先分析失败根因——检查路径/行号/shell 语法或改用其他工具，不要原样重试。）`
          : '';
      return end('error', `工具执行出错：${reason}${nudge}`);
    } finally {
      trace.durationMs = Date.now() - t0;
    }
  }

  const recordStepUsage = (res: ChatResult, stepDurationMs: number): void => {
    if (!res.usage) return;
    totalUsage = mergeUsage(totalUsage, res.usage);
    if (totalUsage) hooks.onUsage?.(totalUsage);
    const inTok = res.usage.promptTokens ?? 0;
    const outTok = res.usage.completionTokens ?? 0;
    if (inTok > 0 || outTok > 0) {
      hooks.onStepUsage?.({
        at: Date.now(),
        inputTokens: inTok,
        outputTokens: outTok,
        durationMs: stepDurationMs,
        tps: outTok > 0 ? (outTok / stepDurationMs) * 1000 : 0,
        ...(res.usage.cacheReadTokens ? { cachedTokens: res.usage.cacheReadTokens } : {}),
        ...(res.usage.cacheWriteTokens ? { cacheCreationTokens: res.usage.cacheWriteTokens } : {}),
      });
    }
  };

  /** 无工具收尾调用：用于达到 maxSteps 时快速总结当前进展，或工具结束后空正文自愈 */
  const runNoToolTurn = async (promptText: string): Promise<string> => {
    history.push({ role: 'user', content: promptText });
    let stepText = '';
    let stepReasoning = '';
    let sepAdded = false;
    const stepStartBlockIdx = blocks.length;
    const stepT0 = Date.now();
    const wireMessages = pruneHistoryImages(history, cfg.maxHistoryImages ?? 2);
    const nextCallId = opts.traceRecorder?.beginCall('no_tool_summary', steps) ?? '';
    if (nextCallId && hooks.onModelCallStart) hooks.onModelCallStart({ callId: nextCallId, kind: 'no_tool_summary', step: steps });
    let detailRecorder: ModelDetailRecorder | null = null;
    if (opts.detailRecorder) detailRecorder = new ModelDetailRecorder();
    let res: ChatResult;
    try {
      res = await cancelOnAbort(
        opts.model(wireMessages, {
          traceRecorder: detailRecorder ?? undefined,
          onTraceSnapshot: detailRecorder
            ? () => {
                const call = opts.traceRecorder?.currentCall();
                const doc = detailRecorder!.doc({
                  sessionId: opts.detailSessionId ?? '',
                  messageId: opts.detailMessageId ?? '',
                  callId: nextCallId,
                  kind: 'no_tool_summary',
                  step: steps,
                  providerId: call?.providerId ?? '',
                  modelId: call?.modelId ?? '',
                  protocol: call?.protocol ?? 'openai',
                  startedAt: call?.startedAt ?? Date.now(),
                  durationMs: call?.durationMs ?? 0,
                });
                if (doc) opts.detailRecorder?.(doc);
              }
            : undefined,
          tools: undefined,
          signal: opts.signal,
          onDelta: (t) => {
            if (!t) return;
            if (!sepAdded) {
              sepAdded = true;
              if (text.trim() && !text.endsWith('\n')) {
                text += '\n\n';
                hooks.onDelta?.('\n\n');
              }
            }
            stepText += t;
            text += t;
            appendBlockText('text', t);
            hooks.onDelta?.(t);
          },
          onReasoning: (t) => {
            stepReasoning += t;
            reasoning += t;
            appendBlockText('thinking', t);
            hooks.onReasoning?.(t);
          },
        }),
        opts.signal,
      );
    } catch (e) {
      const errText = e instanceof Error ? e.message : String(e);
      if (opts.traceRecorder) {
        opts.traceRecorder.endCall({ text: '', reasoning: '', toolCalls: [], finishReason: null }, errText);
        if (hooks.onModelCallEnd) hooks.onModelCallEnd({ result: { text: '', reasoning: '', toolCalls: [], finishReason: null }, error: errText });
      }
      throw e;
    }
    if (opts.traceRecorder) {
      opts.traceRecorder.endCall(res);
      if (hooks.onModelCallEnd) hooks.onModelCallEnd({ result: res });
    }
    recordStepUsage(res, Math.max(1, Date.now() - stepT0));
    if (opts.signal.aborted) throw new LoopCancelled();
    if (res.reasoning !== stepReasoning) {
      reasoning = reasoning.slice(0, reasoning.length - stepReasoning.length) + res.reasoning;
      if (!stepReasoning && res.reasoning) blocks.splice(stepStartBlockIdx, 0, { type: 'thinking', text: res.reasoning });
    }
    if (res.text !== stepText) {
      if (!stepText && res.text) {
        if (text.trim() && !text.endsWith('\n')) {
          text += '\n\n';
          hooks.onDelta?.('\n\n');
        }
        text += res.text;
        blocks.push({ type: 'text', text: res.text });
        hooks.onDelta?.(res.text);
      } else if (res.text) {
        text = text.slice(0, text.length - stepText.length) + res.text;
        correctLastText(res.text);
      }
    }
    emitBlocks();
    return res.text || stepText;
  };

  try {
    for (;;) {
      if (opts.signal.aborted) return finish('cancelled');
      steps += 1;
      if (steps > cfg.maxSteps) {
        steps = cfg.maxSteps;
        const limitHead = `已连续调用 ${cfg.maxSteps} 轮工具${traces.length > 0 ? `（共 ${traces.length} 次）` : ''}`;
        if (cfg.summarizeOnMaxSteps !== false) {
          hooks.onMaxStepsSummary?.({ maxSteps: cfg.maxSteps, toolCalls: traces.length });
          try {
            const summaryText = await runNoToolTurn(
              `（系统：本轮任务已连续执行 ${cfg.maxSteps} 轮、共 ${traces.length} 次工具调用，达到当前单次轮数上限。` +
                '请立即停止继续调用工具，基于已获得的信息快速向用户总结：1）已完成的内容与关键结果；2）尚未完成的剩余步骤（若有）；3）简短询问用户是否需要继续执行。）',
            );
            if (opts.signal.aborted) return finish('cancelled');
            return finish(
              'max_steps',
              summaryText.trim() ? `${limitHead}，已为你汇总当前进度` : `${limitHead}，可点击继续执行`,
            );
          } catch (e) {
            if (e instanceof LoopCancelled || opts.signal.aborted) return finish('cancelled');
            return finish('max_steps', `${limitHead}，进度总结未完成，可点击继续执行`);
          }
        }
        return finish('max_steps', `已连续调用 ${cfg.maxSteps} 轮工具，先停在这里`);
      }
      if (hooks.beforeStep) {
        await hooks.beforeStep({ step: steps });
        if (opts.signal.aborted) return finish('cancelled');
      }
      // 循环中途自动上下文压缩：防止多步读写/调试中途撑爆窗口
      if (steps > 1 && cfg.compactHistory) {
        try {
          await cfg.compactHistory(history, lastPromptTokens);
        } catch {
          // 压缩失败非致命，保持原 history 继续
        }
        if (opts.signal.aborted) return finish('cancelled');
      }
      let stepText = '';
      let stepReasoning = '';
      const stepStartBlockIdx = blocks.length;
      const stepT0 = Date.now();
      const wireMessages = pruneHistoryImages(history, cfg.maxHistoryImages ?? 2);
      const callId = opts.traceRecorder?.beginCall('agent_step', steps) ?? '';
      if (callId && hooks.onModelCallStart) hooks.onModelCallStart({ callId, kind: 'agent_step', step: steps });
      let detailRecorder: ModelDetailRecorder | null = null;
      if (opts.detailRecorder) detailRecorder = new ModelDetailRecorder();
      let res: ChatResult;
      try {
        res = await cancelOnAbort(
          opts.model(wireMessages, {
            traceRecorder: detailRecorder ?? undefined,
            onTraceSnapshot: detailRecorder
              ? () => {
                  const call = opts.traceRecorder?.currentCall();
                  const doc = detailRecorder!.doc({
                    sessionId: opts.detailSessionId ?? '',
                    messageId: opts.detailMessageId ?? '',
                    callId,
                    kind: 'agent_step',
                    step: steps,
                    providerId: call?.providerId ?? '',
                    modelId: call?.modelId ?? '',
                    protocol: call?.protocol ?? 'openai',
                    startedAt: call?.startedAt ?? Date.now(),
                    durationMs: call?.durationMs ?? 0,
                  });
                  if (doc) opts.detailRecorder?.(doc);
                }
              : undefined,
            tools: specs,
            signal: opts.signal,
            onDelta: (t) => {
              stepText += t;
              text += t;
              appendBlockText('text', t);
              hooks.onDelta?.(t);
            },
            onReasoning: (t) => {
              stepReasoning += t;
              reasoning += t;
              appendBlockText('thinking', t);
              hooks.onReasoning?.(t);
            },
            onToolArgsDelta: (tcCallId, name, partialArgs) => {
              let st = streamingTraces.get(tcCallId);
              if (!st) {
                st = {
                  id: tcCallId,
                  name,
                  args: {},
                  argsText: partialArgs,
                  status: 'running',
                  startedAt: Date.now(),
                };
                streamingTraces.set(tcCallId, st);
                traces.push(st);
                blocks.push({ type: 'tool', trace: st });
                hooks.onToolStart?.(st);
              } else {
                st.name = name || st.name;
                st.argsText = partialArgs;
              }
              emitBlocks();
              hooks.onToolArgsDelta?.(st);
            },
          }),
          opts.signal,
        );
      } catch (e) {
        const errText = e instanceof Error ? e.message : String(e);
        if (opts.traceRecorder) {
          opts.traceRecorder.endCall({ text: '', reasoning: '', toolCalls: [], finishReason: null }, errText);
          if (hooks.onModelCallEnd) hooks.onModelCallEnd({ result: { text: '', reasoning: '', toolCalls: [], finishReason: null }, error: errText });
        }
        throw e;
      }
      if (opts.traceRecorder) {
        opts.traceRecorder.endCall(res);
        if (hooks.onModelCallEnd) hooks.onModelCallEnd({ result: res });
      }
      recordStepUsage(res, Math.max(1, Date.now() - stepT0));
      if (res.usage?.promptTokens) lastPromptTokens = res.usage.promptTokens;
      if (opts.signal.aborted) return finish('cancelled');
      // 以模型返回的文本为准：没有逐字回调（或回调与结果不一致）时，补齐这一步的块序列与总串
      if (res.reasoning !== stepReasoning) {
        reasoning = reasoning.slice(0, reasoning.length - stepReasoning.length) + res.reasoning;
        if (!stepReasoning && res.reasoning) blocks.splice(stepStartBlockIdx, 0, { type: 'thinking', text: res.reasoning });
      }
      if (res.text !== stepText) {
        text = text.slice(0, text.length - stepText.length) + res.text;
        if (!stepText && res.text) blocks.push({ type: 'text', text: res.text });
        else if (res.text) correctLastText(res.text);
      }
      emitBlocks();
      stepText = res.text;
      const hitLength = res.finishReason === 'length' || res.finishReason === 'max_tokens';
      if (!res.toolCalls.length) {
        // 输出被 max_tokens/length 截断时自动续写（上限 autoContinueLeft）。
        // 思考模型常把全部输出预算烧在 reasoning 上、正文一字未出（text 为空但 reasoning 非空），
        // 旧条件 `stepText.trim()` 会把这种续聊常见空回误判成终态报错，因此只要本轮有实质产出（正文或思考）即续写。
        // 思考量以 res.reasoning 为准：非流式或回调未触发时 stepReasoning 可能为空，res 里才是权威值
        if (hitLength && autoContinueLeft > 0 && (stepText.trim() || res.reasoning.trim()) && !opts.signal.aborted) {
          autoContinueLeft -= 1;
          history.push({ role: 'assistant', content: stepText || null });
          history.push({
            role: 'user',
            content: '（系统：上一条输出因达到单次长度上限被截断，请紧接上文继续输出剩余内容，不要重复已写部分。）',
          });
          continue;
        }
        if (!text.trim()) {
          // 自愈一：本轮已执行过工具 → 追一次无工具收尾轮，逼模型给正文
          if (traces.length > 0 && !opts.signal.aborted) {
            try {
              await runNoToolTurn(
                '（系统：工具已执行完毕，但上一条响应没有给用户任何正文。请立即直接用一段话向用户报告结果或当前状态，不要再调用工具。）',
              );
              if (opts.signal.aborted) return finish('cancelled');
            } catch (e) {
              if (e instanceof LoopCancelled || opts.signal.aborted) return finish('cancelled');
            }
            if (!text.trim()) {
              const fallback = '（本轮工具已执行完毕，但模型未生成正文说明，发送「继续」可让我补充汇报结果。）';
              text = fallback;
              blocks.push({ type: 'text', text: fallback });
              hooks.onDelta?.(fallback);
              emitBlocks();
            }
            return finish('done');
          }
          // 自愈二：纯文本轮空回。重试可能救回（部分网关偶发 200 空流）；
          // 重试仍空时，若有思考则把思考过程以开头声明的方式降级为正文（思考模型只出了思考、正文为空的合法/截断形态），
          // 最后才报「模型没有返回任何内容」。
          if (!opts.signal.aborted && emptyRetryLeft > 0) {
            emptyRetryLeft -= 1;
            continue;
          }
          if (reasoning.trim()) {
            const degraded = `（模型本轮只输出了思考过程，未给出正文，以下为思考内容供参考。）\n\n${reasoning.trim()}`;
            text = degraded;
            blocks.push({ type: 'text', text: degraded });
            hooks.onDelta?.(degraded);
            emitBlocks();
            return finish('done');
          }
          return finish('error', '模型没有返回任何内容');
        }
        // 正文非空但可能不完整：两静默出口向用户追加可见提示（根因=半截回复被标成正常完成，UI 一个字提示都没有）
        // ① 续写额度耗尽仍撞长度上限：回复被截断；② 流中途断开（没收到 [DONE]/message_stop）：连接中断
        if (text.trim() && !opts.signal.aborted) {
          const notice = hitLength && autoContinueLeft <= 0
            ? '（回复已达单次输出长度上限被截断。发送「继续」可让我接着写。）'
            : res.streamIncomplete
              ? '（连接中断，回复可能不完整。点重试或发送「继续」可续写。）'
              : '';
          if (notice) {
            text += `\n\n${notice}`;
            blocks.push({ type: 'text', text: `\n\n${notice}` });
            hooks.onDelta?.(`\n\n${notice}`);
            emitBlocks();
          }
        }
        return finish('done');
      }
      // 输出长度截断导致工具参数 JSON 半截断：显式收敛坏参数并提示模型拆分后再调用
      if (hitLength && autoContinueLeft > 0 && res.toolCalls.some((c) => parseArgs(c.argsText) === null)) {
        autoContinueLeft -= 1;
        history.push({
          role: 'assistant',
          content: stepText || null,
          tool_calls: res.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.argsText || '{}' } })),
        });
        for (const c of res.toolCalls) {
          const st = streamingTraces.get(c.id);
          if (st) {
            streamingTraces.delete(c.id);
            st.status = 'error';
            st.result = '工具参数因输出长度上限被截断，已跳过执行';
            emitBlocks();
            hooks.onToolEnd?.(st);
          }
          history.push({
            role: 'tool',
            tool_call_id: c.id,
            content: '工具参数因达到单次输出长度上限而被截断（JSON 不完整）。请改用更小粒度的工具（如 computer_edit 局部替换而非整文件覆写）分步调用。',
          });
        }
        continue;
      }
      history.push({
        role: 'assistant',
        content: stepText || null,
        tool_calls: res.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.argsText || '{}' } })),
      });
      // 两阶段分派：只读免审工具并行提速，需审批或变更型工具串行执行（彻底根治并发审批死锁与同文件写竞态）
      const resolvedCalls: Array<ResolvedLoopToolCall | null> = res.toolCalls.map((c) =>
        opts.resolveToolCall ? opts.resolveToolCall(c) : null,
      );
      const results: Array<{ id: string; content: string; image?: ToolImage }> = new Array(res.toolCalls.length);
      const parallelIndices: number[] = [];
      const serialIndices: number[] = [];
      for (let i = 0; i < res.toolCalls.length; i += 1) {
        const c = res.toolCalls[i];
        const r = resolvedCalls[i];
        const t = r ? (r.ok ? r.tool : undefined) : tools.get(c.name);
        const parsed = r ? (r.ok ? r.args : null) : parseArgs(c.argsText);
        const isSerial = !!(t && (t.mutating || (parsed && cfg.needsApproval(t, parsed))));
        if (isSerial) serialIndices.push(i);
        else parallelIndices.push(i);
      }
      if (parallelIndices.length) {
        const parOut = await Promise.all(parallelIndices.map((idx) => runTool(res.toolCalls[idx], resolvedCalls[idx])));
        for (let k = 0; k < parallelIndices.length; k += 1) results[parallelIndices[k]] = parOut[k];
      }
      if (opts.signal.aborted) return finish('cancelled');
      for (const idx of serialIndices) {
        results[idx] = await runTool(res.toolCalls[idx], resolvedCalls[idx]);
        if (opts.signal.aborted) return finish('cancelled');
      }
      // 本步执行结束后记录指纹（供后续步骤检测重复调用；截屏等带图观察型调用自动标记 hadImage 放行连续观察）
      const nowAt = Date.now();
      for (let i = 0; i < res.toolCalls.length; i += 1) {
        const c = res.toolCalls[i];
        const r = resolvedCalls[i];
        const t = r ? (r.ok ? r.tool : undefined) : tools.get(c.name);
        const effName = r && r.ok ? r.tool.name : c.name;
        const effArgs = r && r.ok ? r.argsText : c.argsText;
        if (t && !t.repeatable) {
          const sig = `${effName}::${effArgs.trim()}`;
          const prev = recentCallStats.get(sig);
          recentCallStats.set(sig, {
            at: nowAt,
            count: (prev?.count ?? 0) + 1,
            hadImage: Boolean(results[i]?.image || prev?.hadImage),
          });
        }
      }
      for (const r of results) {
        history.push({ role: 'tool', tool_call_id: r.id, content: r.content });
        // 工具带回的图片以一条用户消息的形式补给模型（多数服务不接受 tool 消息里直接放图）
        if (r.image) {
          history.push({
            role: 'user',
            content: [
              { type: 'text', text: '（上面这次工具调用返回的图片如下）' },
              { type: 'image_url', image_url: { url: `data:${r.image.mime};base64,${r.image.data}` } },
            ],
          });
        }
      }
    }
  } catch (e) {
    if (e instanceof LoopCancelled || opts.signal.aborted) return finish('cancelled');
    return finish('error', errMsg(e));
  }
}
