import { diag } from './diagnostics.ts';
import type { AiCallKind, AiCallTraceDoc, AiCallTraceSummary, AiToolTraceSummary, AiTraceModelResult, AiTurnTrace, StopReason, ToolStatus } from './types.ts';
import type { ChatResult, ModelTraceRecorder } from './providers/openai.ts';

export class ModelDetailRecorder implements ModelTraceRecorder {
  private request: AiCallTraceDoc['request'] | null = null;
  private httpStatus = 0;
  private rawEvents: AiCallTraceDoc['response']['rawEvents'] = [];
  private normalized: AiCallTraceDoc['response']['normalized'] | null = null;
  private error?: string;

  start(request: Omit<AiCallTraceDoc['request'], 'toolNames'> & { tools?: unknown }): void {
    const { tools, ...rest } = request;
    this.request = {
      ...rest,
      toolNames: Array.isArray(tools)
        ? tools.map((t) => (t as { function?: { name?: string } }).function?.name ?? (t as { name?: string }).name ?? '')
        : [],
    };
    this.rawEvents = [];
    this.httpStatus = 0;
    this.normalized = null;
    this.error = undefined;
  }

  response(status: number): void {
    this.httpStatus = status;
  }

  snapshot(): AiCallTraceDoc['response']['rawEvents'] {
    return this.rawEvents;
  }

  event(ev: { event?: string | null; data: string }): void {
    if (this.rawEvents.length >= 2000) return;
    this.rawEvents.push({ ...(ev.event ? { event: ev.event } : {}), data: ev.data.slice(0, 20000) });
  }

  finish(result: ChatResult): void {
    this.normalized = {
      text: result.text,
      reasoning: result.reasoning,
      toolCalls: result.toolCalls,
      finishReason: result.finishReason,
      usage: result.usage,
      streamIncomplete: result.streamIncomplete,
    };
  }

  fail(error: unknown): void {
    this.error = error instanceof Error ? error.message : String(error);
  }

  doc(meta: Omit<AiCallTraceDoc, 'id' | 'request' | 'response' | 'execution'>): AiCallTraceDoc | null {
    if (!this.request || !this.normalized) return null;
    // 默认脱敏：请求体只留首部（含地址与方法），完整原文仅诊断开启时保留
    const keep = diag.enabled;
    const request: AiCallTraceDoc['request'] = keep
      ? this.request
      : { ...this.request, bodyRaw: '', bodyRawLength: this.request.bodyRaw?.length ?? 0 };
    const rawEvents = keep ? this.rawEvents : this.rawEvents.slice(0, 50).map((e) => ({ ...e, data: e.data.slice(0, 500) }));
    return {
      ...meta,
      id: `${meta.messageId}\n${meta.callId}`,
      request,
      response: {
        httpStatus: this.httpStatus,
        rawEvents,
        normalized: this.normalized,
      },
      ...(this.error ? { execution: { toolName: '__model__', status: 'error', argsRaw: '', resultRaw: this.error } } : {}),
    };
  }
}

export interface AiTraceModelMeta {
  providerId: string;
  modelId: string;
  protocol: 'openai' | 'anthropic';
}

export class AiTurnTraceRecorder {
  readonly turnId: string;
  private readonly messageId: string;
  private readonly meta: AiTraceModelMeta;
  private readonly calls: AiCallTraceSummary[] = [];
  constructor(turnId: string, messageId: string, meta: AiTraceModelMeta) {
    this.turnId = turnId;
    this.messageId = messageId;
    this.meta = meta;
  }

  beginCall(kind: AiCallKind, step: number): string {
    const callId = `${this.turnId}_c${this.calls.length + 1}`;
    this.calls.push({
      callId,
      kind,
      step,
      providerId: this.meta.providerId,
      modelId: this.meta.modelId,
      protocol: this.meta.protocol,
      startedAt: Date.now(),
      durationMs: 0,
      finishReason: null,
      streamIncomplete: false,
      toolCallCount: 0,
      textPreview: '',
      reasoningPreview: '',
      tools: [],
    });
    return callId;
  }

  currentCall(): AiCallTraceSummary | null {
    return this.calls[this.calls.length - 1] ?? null;
  }

  endCall(result: AiTraceModelResult, error?: string): void {
    const call = this.currentCall();
    if (!call) return;
    call.durationMs = Math.max(1, Date.now() - call.startedAt);
    call.finishReason = result.finishReason;
    call.streamIncomplete = !!result.streamIncomplete;
    call.toolCallCount = result.toolCalls.length;
    call.textPreview = result.text.length > 500 ? `${result.text.slice(0, 400)}…${result.text.slice(-100)}` : result.text;
    call.reasoningPreview = result.reasoning.length > 300 ? `${result.reasoning.slice(0, 240)}…${result.reasoning.slice(-60)}` : result.reasoning;
    if (error) call.error = error;
  }

  recordTool(summary: AiToolTraceSummary): void {
    const call = this.currentCall();
    if (!call) return;
    const idx = call.tools.findIndex((t) => t.callId === summary.callId);
    if (idx >= 0) call.tools[idx] = summary;
    else call.tools.push(summary);
  }

  build(stopped: StopReason): AiTurnTrace {
    return {
      version: 1,
      turnId: this.turnId,
      messageId: this.messageId,
      callCount: this.calls.length,
      toolCallCount: this.calls.reduce((n, c) => n + c.toolCallCount, 0),
      stopped,
      hasError: stopped === 'error' || this.calls.some((c) => !!c.error || c.tools.some((t) => t.status === 'error')),
      streamIncomplete: this.calls.some((c) => c.streamIncomplete),
      lengthTruncated: this.calls.some((c) => c.finishReason === 'length' || c.finishReason === 'max_tokens'),
      calls: this.calls.map((c) => ({ ...c, tools: c.tools.map((t) => ({ ...t })) })),
    };
  }
}

export function aiToolSummary(
  callId: string,
  name: string,
  status: ToolStatus,
  argsRaw: string,
  resultRaw: string,
  durationMs?: number,
): AiToolTraceSummary {
  let parsed = true;
  try {
    JSON.parse(argsRaw || '{}');
  } catch {
    parsed = false;
  }
  return {
    callId,
    name,
    status,
    durationMs,
    argsRaw: argsRaw.length > 4000 ? `${argsRaw.slice(0, 4000)}…` : argsRaw,
    parsed,
    resultPreview: resultRaw.length > 1200 ? `${resultRaw.slice(0, 1000)}…${resultRaw.slice(-200)}` : resultRaw,
  };
}
