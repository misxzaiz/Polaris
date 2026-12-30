/**
 * Anthropic 原生协议（/v1/messages）的客户端。
 *
 * 与 openai.ts 暴露同一个 chat() 形状：上层（loop/controller）不感知协议差异。
 */
import { createSseParser, type SseEvent } from '../sse.ts';
import type { ToolCall, Usage, WireMessage } from '../types.ts';
import {
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  ModelError,
  readChunkWithIdleTimeout,
  type ChatOptions,
  type ChatResult,
  type ProviderConfig,
  type ToolSpec,
  type Transport,
} from './openai.ts';
import type { ModelTraceSnapshot } from './openai.ts';

type Raw = Record<string, unknown>;

const pickString = (v: unknown): string => (typeof v === 'string' ? v : '');

function errMessage(e: unknown): string {
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') {
    const o = e as Raw;
    return pickString(o.message) || JSON.stringify(e);
  }
  return String(e);
}

function brief(s: string, n = 400): string {
  const t = s.trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/** OpenAI 风格 tools → Anthropic tools（末尾工具加 ephemeral 缓存断点以复用工具 Schema 前缀） */
function toAnthropicTools(tools?: ToolSpec[], withCacheControl = true): Raw[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map((t, i) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
    ...(withCacheControl && i === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
  }));
}

/** 为 Anthropic 消息历史倒数第二条添加缓存断点（不污染当前轮最新 user 输入） */
function applyHistoryCacheBreakpoint(msgs: Raw[]): Raw[] {
  if (msgs.length < 3) return msgs;
  const targetIdx = msgs.length - 2;
  return msgs.map((m, idx) => {
    if (idx !== targetIdx || !Array.isArray(m.content) || m.content.length === 0) return m;
    const blocks = (m.content as Raw[]).map((b, bi, arr) =>
      bi === arr.length - 1 ? { ...b, cache_control: { type: 'ephemeral' } } : b,
    );
    return { ...m, content: blocks };
  });
}

function stripCacheControlFromBody(body: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...body };
  if (Array.isArray(next.system)) {
    next.system = (next.system as Raw[]).map((b) => {
      const { cache_control: _cc, ...rest } = b;
      return rest;
    });
  }
  if (Array.isArray(next.tools)) {
    next.tools = (next.tools as Raw[]).map((t) => {
      const { cache_control: _cc, ...rest } = t;
      return rest;
    });
  }
  if (Array.isArray(next.messages)) {
    next.messages = (next.messages as Raw[]).map((m) => {
      if (!Array.isArray(m.content)) return m;
      return {
        ...m,
        content: (m.content as Raw[]).map((b) => {
          const { cache_control: _cc, ...rest } = b;
          return rest;
        }),
      };
    });
  }
  return next;
}

/** WireMessage[] → Anthropic messages（system 抽出；tool 消息并入下一条 user 的 tool_result；图片转 source） */
function toAnthropicMessages(messages: WireMessage[]): { system?: string; messages: Raw[] } {
  let system = '';
  const out: Raw[] = [];
  const pushBlock = (role: string, block: Raw): void => {
    const last = out[out.length - 1];
    if (last && last.role === role && Array.isArray(last.content)) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  for (const m of messages) {
    if (m.role === 'system') {
      const t = typeof m.content === 'string' ? m.content : '';
      system = system ? `${system}\n\n${t}` : t;
      continue;
    }
    if (m.role === 'tool') {
      pushBlock('user', { type: 'tool_result', tool_use_id: m.tool_call_id ?? '', content: typeof m.content === 'string' ? m.content : '' });
      continue;
    }
    if (m.role === 'user') {
      if (typeof m.content === 'string') {
        pushBlock('user', { type: 'text', text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p.type === 'text') pushBlock('user', { type: 'text', text: p.text });
          else if (p.type === 'image_url') {
            const url = p.image_url.url;
            const m2 = /^data:([^;]+);base64,(.+)$/.exec(url);
            if (m2) pushBlock('user', { type: 'image', source: { type: 'base64', media_type: m2[1], data: m2[2] } });
          }
        }
      }
      continue;
    }
    if (m.role === 'assistant') {
      if (typeof m.content === 'string' && m.content) pushBlock('assistant', { type: 'text', text: m.content });
      for (const tc of m.tool_calls ?? []) {
        let parsedInput: Raw = {};
        try {
          parsedInput = JSON.parse(tc.function.arguments || '{}') as Raw;
        } catch {
          parsedInput = {};
        }
        pushBlock('assistant', { type: 'tool_use', id: tc.id, name: tc.function.name, input: parsedInput });
      }
    }
  }
  return { system: system || undefined, messages: out };
}

interface BlockAcc {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
}

interface AnthropicFinishState {
  reason: string | null;
  usage?: Usage;
  rawInputTokens?: number;
  done?: boolean;
}

function applyAnthropicUsage(u: Raw, finish: AnthropicFinishState): void {
  const prev = finish.usage ?? {};
  const rawInput = typeof u.input_tokens === 'number' ? u.input_tokens : finish.rawInputTokens;
  if (rawInput !== undefined) finish.rawInputTokens = rawInput;
  const cacheRead =
    typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : prev.cacheReadTokens;
  const cacheWrite =
    typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : prev.cacheWriteTokens;
  const completionTokens =
    typeof u.output_tokens === 'number' ? u.output_tokens : prev.completionTokens;
  // Anthropic 协议中 input_tokens 仅含未命中缓存的增量输入，实际总输入 = input_tokens + cache_read + cache_creation
  const hasAnyIn = rawInput !== undefined || cacheRead !== undefined || cacheWrite !== undefined;
  const promptTokens = hasAnyIn ? (rawInput ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) : prev.promptTokens;
  finish.usage = {
    ...prev,
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(promptTokens !== undefined || completionTokens !== undefined
      ? { totalTokens: (promptTokens ?? 0) + (completionTokens ?? 0) }
      : {}),
  };
}

/** 解析 SSE 事件（message_start / content_block_delta / message_delta / message_stop / error…） */
function eatEvent(ev: SseEvent, acc: BlockAcc, opts: ChatOptions, finish: AnthropicFinishState): void {
  opts.traceRecorder?.event(ev);
  if (ev.data.trim() === '[DONE]') {
    finish.done = true;
    return;
  }
  let obj: Raw;
  try {
    obj = JSON.parse(ev.data) as Raw;
  } catch {
    return;
  }
  const type = pickString(obj.type);
  if (type === 'error') throw new ModelError(`模型服务报错：${errMessage(obj.error)}`);
  if (type === 'message_stop') {
    finish.done = true;
    return;
  }
  if (type === 'message_start') {
    const msg = (obj.message ?? {}) as Raw;
    const u = msg.usage as Raw | undefined;
    if (u && typeof u === 'object') applyAnthropicUsage(u, finish);
    return;
  }
  if (type === 'content_block_start') {
    const cb = (obj.content_block ?? {}) as Raw;
    if (pickString(cb.type) === 'tool_use') {
      const id = pickString(cb.id);
      if (id) acc.toolCalls.push({ id, name: pickString(cb.name), argsText: '' });
    }
    return;
  }
  if (type === 'content_block_delta') {
    const d = (obj.delta ?? {}) as Raw;
    const dt = pickString(d.type);
    if (dt === 'text_delta') {
      const t = pickString(d.text);
      if (t) {
        acc.text += t;
        opts.onDelta?.(t);
      }
    } else if (dt === 'thinking_delta') {
      const t = pickString(d.thinking);
      if (t) {
        acc.reasoning += t;
        opts.onReasoning?.(t);
      }
    } else if (dt === 'input_json_delta') {
      const t = pickString(d.partial_json);
      const last = acc.toolCalls[acc.toolCalls.length - 1];
      if (last && t) {
        last.argsText += t;
        opts.onToolArgsDelta?.(last.id, last.name, last.argsText);
      }
    }
    return;
  }
  if (type === 'message_delta') {
    const d = (obj.delta ?? {}) as Raw;
    const st = pickString(d.stop_reason);
    if (st) finish.reason = st;
    const u = obj.usage as Raw | undefined;
    if (u && typeof u === 'object') applyAnthropicUsage(u, finish);
  }
}

/** 发起一轮对话（流式）。协议细节对上层透明。 */
export async function chat(
  cfg: ProviderConfig,
  transport: Transport,
  messages: WireMessage[],
  opts: ChatOptions = {},
): Promise<ChatResult> {
  const base = cfg.baseUrl.trim().replace(/\/+$/, '');
  const path = (cfg.chatPath?.trim() || '/v1/messages').replace(/^\/+/, '');
  const url = /\/(chat\/completions|responses|messages)(\?.*)?$/.test(base) ? base : `${base}/${path}`;
  const { system, messages: msgs } = toAnthropicMessages(messages);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(cfg.apiKey ? { 'x-api-key': cfg.apiKey } : {}),
    ...(cfg.headers ?? {}),
  };
  const toolsChars = opts.tools?.length ? JSON.stringify(opts.tools).length : 0;
  const cacheWorthyPrefix = (system?.length ?? 0) + toolsChars >= 1024;
  const systemPayload =
    system && cacheWorthyPrefix
      ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
      : system || undefined;
  const body: Record<string, unknown> = {
    model: cfg.model,
    max_tokens: cfg.maxTokens ?? 8192,
    stream: true,
    messages: cacheWorthyPrefix ? applyHistoryCacheBreakpoint(msgs) : msgs,
    ...(systemPayload ? { system: systemPayload } : {}),
    ...(opts.tools?.length ? { tools: toAnthropicTools(opts.tools, cacheWorthyPrefix)! } : {}),
    ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
    ...(cfg.topP !== undefined ? { top_p: cfg.topP } : {}),
    ...(cfg.extraBody ?? {}),
  };
  // Anthropic 协议硬约束：开启 thinking 时 max_tokens 必须大于 budget_tokens，且不能传非 1 temperature
  const th = body.thinking as { type?: string; budget_tokens?: number } | undefined;
  if (th && th.type === 'enabled' && typeof th.budget_tokens === 'number') {
    const curMax = Number(body.max_tokens) || 8192;
    if (curMax <= th.budget_tokens) {
      body.max_tokens = th.budget_tokens + 4096;
    }
    if (typeof body.temperature === 'number' && body.temperature !== 1) {
      delete body.temperature;
    }
  }
  const bodyRaw = JSON.stringify(body);
  opts.traceRecorder?.start({ url, method: 'POST', bodyRaw, headerNames: Object.keys(headers), tools: opts.tools });
  let res = await transport({ url, method: 'POST', headers, body: bodyRaw, signal: opts.signal, timeoutMs: opts.timeoutMs ?? 0 });
  opts.traceRecorder?.response(res.status);
  if (!res.ok) {
    let text = '';
    try {
      text = await res.text();
    } catch {
      /* 忽略 */
    }
    const thinkingErr = (res.status === 400 || res.status === 422) && 'thinking' in body && /thinking|budget_tokens|reasoning/i.test(text);
    const cacheErr = (res.status === 400 || res.status === 422) && /cache_control|ephemeral/i.test(text);
    if (thinkingErr || cacheErr) {
      let retryBody: Record<string, unknown> = { ...body };
      if (thinkingErr) delete retryBody.thinking;
      if (cacheErr) retryBody = stripCacheControlFromBody(retryBody);
      res = await transport({ url, method: 'POST', headers, body: JSON.stringify(retryBody), signal: opts.signal, timeoutMs: opts.timeoutMs ?? 0 });
      if (!res.ok) {
        let retryText = '';
        try {
          retryText = await res.text();
        } catch {
          /* 忽略 */
        }
        throw new ModelError(`模型服务返回 ${res.status}：${brief(retryText)}`, res.status, retryText);
      }
    } else {
      throw new ModelError(`模型服务返回 ${res.status}：${brief(text)}`, res.status, text);
    }
  }
  if (!res.body) throw new ModelError('模型服务没有返回内容');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser();
  const idleMs = opts.idleTimeoutMs !== undefined ? opts.idleTimeoutMs : DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const acc: BlockAcc = { text: '', reasoning: '', toolCalls: [] };
  const finish: AnthropicFinishState = { reason: null };
  try {
    for (;;) {
      const { done, value } = await readChunkWithIdleTimeout(reader, idleMs);
      if (done) break;
      for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
        eatEvent(ev, acc, opts, finish);
        if (finish.done) break;
      }
      if (finish.done) {
        // 收到 message_stop 立即退出并释放连接，不再死等代理关闭 TCP EOF
        void reader.cancel().catch(() => {});
        break;
      }
    }
    if (!finish.done) {
      for (const ev of parser.push(decoder.decode())) eatEvent(ev, acc, opts, finish);
      const last = parser.flush();
      if (last) eatEvent(last, acc, opts, finish);
    }
    const r = {
      text: acc.text,
      reasoning: acc.reasoning,
      toolCalls: acc.toolCalls.map((c) => ({ ...c, argsText: c.argsText || '{}' })),
      finishReason: finish.reason,
      usage: finish.usage,
      // 没收到 message_stop 连接即断：流被中途掐断，正文可能不完整
      streamIncomplete: !finish.done,
    };
    opts.traceRecorder?.finish(r);
    opts.onTraceSnapshot?.({
      request: {
        url,
        method: 'POST',
        bodyRaw,
        toolNames: (opts.tools ?? []).map((t) => t.function.name),
        headerNames: Object.keys(headers),
      },
      response: {
        httpStatus: res.status,
        rawEvents: opts.traceRecorder?.snapshot?.() ?? [],
        normalized: r,
      },
    } satisfies ModelTraceSnapshot);
    return r;
  } catch (e) {
    opts.traceRecorder?.fail(e);
    throw e;
  }
}
