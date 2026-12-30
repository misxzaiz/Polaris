/**
 * OpenAI 兼容对话接口的客户端。
 *
 * 网络不直接发，而是交给传入的 transport：Android 壳里走本地中继（没有 CORS），
 * 浏览器里是直接 fetch，测试里可以是假实现。解析逻辑与传输方式无关。
 */
import { createSseParser, type SseEvent } from '../sse.ts';
import type { AiRawSseEvent, ToolCall, Usage, WireContentPart, WireMessage } from '../types.ts';

export interface TransportRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** 整个请求的上限（流式对话由调用方给足够长的值） */
  timeoutMs?: number;
}
export type Transport = (req: TransportRequest) => Promise<Response>;

export interface ProviderConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** 默认 /chat/completions；接口路径不同的服务可改 */
  chatPath?: string;
  /** 自定义请求头 */
  headers?: Record<string, string>;
  /** 追加到请求体的字段（服务特有的开关参数） */
  extraBody?: Record<string, unknown>;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
}

export interface ToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatOptions {
  tools?: ToolSpec[];
  signal?: AbortSignal;
  /** 请求超时毫秒数；0 或省略表示不限制 */
  timeoutMs?: number;
  /** 流式读取单次空闲超时（毫秒）：期间收不到任何字节/心跳即判定半开死链并断开；默认 180_000，0 表示禁用 */
  idleTimeoutMs?: number;
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  /** 流式工具调用参数增量（供 HTML 实时预览等在生成参数期间边收边渲染） */
  onToolArgsDelta?: (callId: string, name: string, partialArgs: string) => void;
  /** 可选：采集本次调用的请求原文与 SSE 原样事件；实现必须同步且无副作用 */
  traceRecorder?: ModelTraceRecorder;
  /** 可选：由 loop 层注入详情采集器，避免 provider 依赖 controller */
  onTraceSnapshot?: (snapshot: ModelTraceSnapshot) => void;
}

export interface ModelTraceSnapshot {
  request: {
    url: string;
    method: string;
    bodyRaw: string;
    toolNames: string[];
    headerNames: string[];
  };
  response: {
    httpStatus: number;
    rawEvents: AiRawSseEvent[];
    normalized: ChatResult;
  };
}

export interface ModelTraceRecorder {
  start(request: Omit<ModelTraceSnapshot['request'], 'toolNames' | 'headerNames'> & { headerNames: string[]; tools?: ToolSpec[] }): void;
  response(status: number): void;
  event(ev: SseEvent): void;
  finish(result: ChatResult): void;
  fail(error: unknown): void;
  snapshot?(): AiRawSseEvent[];
}

export interface ChatResult {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage?: Usage;
  /** 流未正常终止（没收到 [DONE]/message_stop 连接即断）：正文可能不完整，上层应向用户提示 */
  streamIncomplete?: boolean;
}

export class ModelError extends Error {
  status: number;
  body: string;
  constructor(message: string, status = 0, body = '') {
    super(message);
    this.name = 'ModelError';
    this.status = status;
    this.body = body;
  }
}

type Raw = Record<string, unknown>;

/** 聊天接口的完整地址：容忍用户把完整接口地址直接填进「接口地址」的情况。 */
export function chatUrl(base: string, chatPath = '/chat/completions'): string {
  const b = base.trim();
  if (!b) return '';
  if (/\/(chat\/completions|responses|messages)(\?.*)?$/.test(b)) return b;
  return b.replace(/\/+$/, '') + (chatPath.startsWith('/') ? chatPath : `/${chatPath}`);
}

export function modelsUrl(base: string): string {
  const b = base.trim().replace(/\/+$/, '');
  const m = /^(.*?\/v\d+)\/chat\/completions$/.exec(b);
  return `${m ? m[1] : b}/models`;
}

function pickString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** 兼容多家 OpenAI 网关的思考字段：reasoning_content / reasoning / thinking / reasoning_text / reasoning_details[] */
export function extractReasoningText(delta: Raw): string {
  const direct = pickString(delta.reasoning_content ?? delta.reasoning ?? delta.thinking ?? delta.reasoning_text);
  if (direct) return direct;
  if (Array.isArray(delta.reasoning_details)) {
    const parts: string[] = [];
    for (const item of delta.reasoning_details as Raw[]) {
      if (!item || typeof item !== 'object') continue;
      const t = pickString(item.text ?? item.summary ?? item.thinking);
      if (t) parts.push(t);
    }
    return parts.join('');
  }
  return '';
}

/** 默认流式读空闲上限（3 分钟无任何字节即判定网络半开假死） */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 180_000;

/** 带空闲超时保护的单次 reader.read()：只要持续有字节或 SSE 心跳即重置，不误杀长推理，但能打破半开死链 */
export async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
    return reader.read();
  }
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void reader.cancel().catch(() => {});
      const sec = Math.max(1, Math.round(idleTimeoutMs / 1000));
      reject(new ModelError(`模型响应已连续 ${sec} 秒无任何数据，连接可能已静默断开，请重试`));
    }, idleTimeoutMs);
    reader.read().then(
      (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function errMessage(e: unknown): string {
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') {
    const o = e as Raw;
    return pickString(o.message) || JSON.stringify(e);
  }
  return String(e);
}

function textOf(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (Array.isArray(content)) {
    const out: string[] = [];
    for (const p of content as Raw[]) {
      if (p && typeof p.text === 'string' && p.type !== 'image_url' && p.type !== 'image') out.push(p.text);
    }
    return out;
  }
  return [];
}

interface PartCall {
  id: string;
  name: string;
  args: string;
}

/** 把流式分片的 tool_call 合并进对应下标；兼容「id/name 只在首片出现」与「每片重发完整值」两种服务端。 */
function mergeToolCall(list: PartCall[], tc: unknown): PartCall | null {
  if (!tc || typeof tc !== 'object') return null;
  const o = tc as Raw;
  const idx = typeof o.index === 'number' ? o.index : 0;
  const part = (list[idx] ??= { id: '', name: '', args: '' });
  const id = pickString(o.id);
  if (id && id !== part.id) part.id = part.id && !id.startsWith(part.id) ? part.id + id : id;
  if (!part.id) part.id = genId();
  const fn = (o.function ?? {}) as Raw;
  const name = pickString(fn.name);
  if (name && name !== part.name) part.name = part.name && !name.startsWith(part.name) ? part.name + name : name;
  const a = fn.arguments;
  if (typeof a === 'string') part.args += a;
  else if (a != null) part.args += JSON.stringify(a);
  return part;
}

function genId(): string {
  return `call_${Math.random().toString(36).slice(2, 10)}`;
}

function normUsage(u: unknown): Usage | undefined {
  if (!u || typeof u !== 'object') return undefined;
  const o = u as Raw;
  const n = (k: string): number | undefined => (typeof o[k] === 'number' && Number.isFinite(o[k] as number) ? (o[k] as number) : undefined);
  const details = (
    o.prompt_tokens_details && typeof o.prompt_tokens_details === 'object'
      ? o.prompt_tokens_details
      : o.input_tokens_details && typeof o.input_tokens_details === 'object'
        ? o.input_tokens_details
        : null
  ) as Raw | null;
  const detailNum = (k: string): number | undefined =>
    details && typeof details[k] === 'number' && Number.isFinite(details[k] as number) ? (details[k] as number) : undefined;

  const cacheRead =
    detailNum('cached_tokens') ??
    n('prompt_cache_hit_tokens') ??
    n('cache_read_input_tokens') ??
    n('cached_tokens');
  const cacheWrite =
    n('cache_creation_input_tokens') ??
    detailNum('cache_creation_tokens') ??
    detailNum('cache_write_tokens');

  let promptTokens = n('prompt_tokens') ?? n('input_tokens');
  const completionTokens = n('completion_tokens') ?? n('output_tokens');
  // 兼容部分 Claude-via-OpenAI 中转：直接透传 Anthropic 增量 input_tokens（未包含 cache_read/cache_creation）
  const hasAnthropicSplit = n('cache_read_input_tokens') !== undefined || n('cache_creation_input_tokens') !== undefined;
  const cacheSum = (cacheRead ?? 0) + (cacheWrite ?? 0);
  if (promptTokens !== undefined && cacheSum > 0) {
    if (hasAnthropicSplit && promptTokens < cacheSum) {
      promptTokens = promptTokens + cacheSum;
    } else if (promptTokens < (cacheRead ?? 0)) {
      promptTokens = cacheRead;
    }
  } else if (promptTokens === undefined && cacheSum > 0) {
    promptTokens = cacheSum;
  }

  const usage: Usage = {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    totalTokens:
      promptTokens !== undefined && completionTokens !== undefined
        ? promptTokens + completionTokens
        : n('total_tokens'),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
  };
  return usage;
}

function resultFromChoice(choice: Raw | undefined, usage: unknown): ChatResult {
  const msg = (choice?.message ?? choice?.delta ?? {}) as Raw;
  const calls: PartCall[] = [];
  for (const tc of Array.isArray(msg.tool_calls) ? (msg.tool_calls as unknown[]) : []) mergeToolCall(calls, tc);
  return {
    text: textOf(msg.content).join(''),
    reasoning: extractReasoningText(msg),
    toolCalls: calls.map((c) => ({ id: c.id || genId(), name: c.name, argsText: c.args || '{}' })),
    finishReason: pickString(choice?.finish_reason) || null,
    usage: normUsage(usage),
  };
}

function brief(s: string, n = 400): string {
  const t = s.trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

async function readStream(body: ReadableStream<Uint8Array>, opts: ChatOptions): Promise<ChatResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser();
  const idleMs = opts.idleTimeoutMs !== undefined ? opts.idleTimeoutMs : DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  let text = '';
  let reasoning = '';
  let finish: string | null = null;
  let usage: Usage | undefined;
  let gotDone = false;
  const calls: PartCall[] = [];

  const eat = (ev: SseEvent): void => {
    opts.traceRecorder?.event(ev);
    if (ev.data.trim() === '[DONE]') {
      // 根因修复：收到 [DONE] 即标记流已完结，不再死等代理关闭 TCP EOF（防假死 + 立即归还 WebView 连接池槽位）
      gotDone = true;
      return;
    }
    let obj: Raw;
    try {
      obj = JSON.parse(ev.data) as Raw;
    } catch {
      return; // 半截或非 JSON 行：忽略
    }
    if (!obj || typeof obj !== 'object') return;
    if (obj.error) throw new ModelError(`模型服务报错：${errMessage(obj.error)}`);
    if (obj.usage) usage = normUsage(obj.usage);
    const choices = obj.choices as Raw[] | undefined;
    const choice = Array.isArray(choices) ? choices[0] : undefined;
    if (!choice) return;
    if (pickString(choice.finish_reason)) finish = pickString(choice.finish_reason);
    const delta = (choice.delta ?? choice.message ?? {}) as Raw;
    const r = extractReasoningText(delta);
    if (r) {
      reasoning += r;
      opts.onReasoning?.(r);
    }
    for (const t of textOf(delta.content)) {
      text += t;
      opts.onDelta?.(t);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const part = mergeToolCall(calls, tc);
        if (part && part.name && part.args) opts.onToolArgsDelta?.(part.id, part.name, part.args);
      }
    }
  };

  for (;;) {
    const { done, value } = await readChunkWithIdleTimeout(reader, idleMs);
    if (done) break;
    for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
      eat(ev);
      if (gotDone) break;
    }
    if (gotDone) {
      void reader.cancel().catch(() => {});
      break;
    }
  }
  if (!gotDone) {
    for (const ev of parser.push(decoder.decode())) eat(ev);
    const last = parser.flush();
    if (last) eat(last);
  }

  return {
    text,
    reasoning,
    toolCalls: calls.map((c) => ({ id: c.id || genId(), name: c.name, argsText: c.args || '{}' })),
    finishReason: finish,
    usage,
    // 没收到 [DONE] 连接即断：流被中途掐断（代理/网关超时、网络切换），正文可能不完整
    streamIncomplete: !gotDone,
  };
}

const EFFORT_RANK: Record<string, number> = {
  none: 0,
  off: 0,
  disabled: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  mid: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

/** 按「接口地址|模型」缓存上游实际支持的 reasoning_effort 集合，避免每轮重复试错 */
const learnedEffortCache = new Map<string, string[] | 'unsupported'>();

export function resetLearnedReasoningEfforts(): void {
  learnedEffortCache.clear();
}

/** 从上游 400 报错文本中提取允许的 reasoning_effort 枚举（如 "should be one of: low, high, max"） */
export function parseAllowedReasoningEfforts(errText: string): string[] | null {
  const s = String(errText || '');
  if (!/reasoning[_-]?effort|ReasoningEffort/i.test(s)) return null;
  const patterns = [
    /(?:should|must)\s+be\s+one\s+of\s*[:\s]+\[?([^\]"}\n.;]+)/i,
    /(?:valid|allowed|supported)\s+(?:values?|options?)\s*(?:are|:)\s*\[?([^\]"}\n.;]+)/i,
    /expected\s+one\s+of\s*[:\s]+\[?([^\]"}\n.;]+)/i,
    /enum\s*[:\s]*\[([^\]]+)\]/i,
  ];
  for (const re of patterns) {
    const m = re.exec(s);
    if (!m) continue;
    const rawItems = m[1]
      .split(/[,|/]|\bor\b/i)
      .map((x) => x.replace(/['"`\s]/g, '').toLowerCase())
      .filter((x) => x in EFFORT_RANK);
    const uniq = [...new Set(rawItems)];
    if (uniq.length) return uniq;
  }
  return null;
}

/** 把用户请求的思考强度映射到上游允许列表中最接近的合法档位 */
export function pickNearestEffort(requested: string, allowed: string[]): string | null {
  if (!allowed.length) return null;
  const req = requested.trim().toLowerCase();
  const exact = allowed.find((a) => a.toLowerCase() === req);
  if (exact) return exact;
  const targetRank = EFFORT_RANK[req] ?? 3;
  let best = allowed[0];
  let bestDist = Infinity;
  let bestRank = EFFORT_RANK[best.toLowerCase()] ?? 3;
  for (const cand of allowed) {
    const rank = EFFORT_RANK[cand.toLowerCase()] ?? 3;
    const dist = Math.abs(rank - targetRank);
    // 等距时：用户想降低/关闭(targetRank<=1)优先选低档，用户选 medium/high/max 优先选高档
    const preferTie = targetRank <= 1 ? rank < bestRank : rank > bestRank;
    if (dist < bestDist || (dist === bestDist && preferTie)) {
      best = cand;
      bestDist = dist;
      bestRank = rank;
    }
  }
  return best;
}

function isReasoningParamRejection(status: number, errText: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /reasoning[_-]?effort|ReasoningEffort|\bthinking\b/i.test(errText);
}

/** 发起一轮对话（默认流式），带 reasoning_effort / thinking 参数 400 自愈适配。 */
export async function chat(
  cfg: ProviderConfig,
  transport: Transport,
  messages: WireMessage[],
  opts: ChatOptions = {},
): Promise<ChatResult> {
  const url = chatUrl(cfg.baseUrl, cfg.chatPath);
  if (!url) throw new ModelError('没有填写模型接口地址');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
    ...(cfg.headers ?? {}),
  };
  const baseBody: Record<string, unknown> = {
    model: cfg.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(opts.tools?.length ? { tools: opts.tools, tool_choice: 'auto' } : {}),
    ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
    ...(cfg.topP !== undefined ? { top_p: cfg.topP } : {}),
    ...(cfg.maxTokens ? { max_tokens: cfg.maxTokens } : {}),
  };
  const payload: Record<string, unknown> = { ...baseBody, ...(cfg.extraBody ?? {}) };
  let finalPayload = payload;
  const cacheKey = `${url}|${cfg.model}`;
  const learned = learnedEffortCache.get(cacheKey);
  if (typeof payload.reasoning_effort === 'string' && learned) {
    if (learned === 'unsupported') {
      delete payload.reasoning_effort;
    } else {
      const mapped = pickNearestEffort(payload.reasoning_effort, learned);
      if (mapped) payload.reasoning_effort = mapped;
      else delete payload.reasoning_effort;
    }
  }

  const sendOnce = (p: Record<string, unknown>) =>
    (() => {
      finalPayload = p;
      const body = JSON.stringify(p);
      opts.traceRecorder?.start({
        url,
        method: 'POST',
        bodyRaw: body,
        headerNames: Object.keys(headers),
        tools: opts.tools,
      });
      return transport({
      url,
      method: 'POST',
      headers,
      body,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? 0,
      });
    })();

  let res = await sendOnce(payload);
  opts.traceRecorder?.response(res.status);
  if (!res.ok) {
    const text = await safeText(res);
    const hasReasoningField = 'reasoning_effort' in payload || 'thinking' in payload;
    if (hasReasoningField && isReasoningParamRejection(res.status, text)) {
      const retryPayload: Record<string, unknown> = { ...payload };
      let changed = false;
      const allowed = parseAllowedReasoningEfforts(text);
      if (allowed && typeof retryPayload.reasoning_effort === 'string') {
        learnedEffortCache.set(cacheKey, allowed);
        const mapped = pickNearestEffort(retryPayload.reasoning_effort, allowed);
        if (mapped && mapped !== retryPayload.reasoning_effort) {
          retryPayload.reasoning_effort = mapped;
          changed = true;
        } else {
          delete retryPayload.reasoning_effort;
          changed = true;
        }
      } else {
        if ('reasoning_effort' in retryPayload && /reasoning[_-]?effort|ReasoningEffort/i.test(text)) {
          learnedEffortCache.set(cacheKey, 'unsupported');
          delete retryPayload.reasoning_effort;
          changed = true;
        }
        if ('thinking' in retryPayload && /\bthinking\b/i.test(text)) {
          const wasDisabled =
            typeof retryPayload.thinking === 'object' &&
            retryPayload.thinking !== null &&
            (retryPayload.thinking as { type?: string }).type === 'disabled';
          delete retryPayload.thinking;
          // 禁用思考被 OpenAI 兼容网关拒绝时，优先改试 reasoning_effort: 'none'（避免退回上游默认长思考）
          if (wasDisabled && !('reasoning_effort' in retryPayload) && learnedEffortCache.get(cacheKey) !== 'unsupported') {
            const cachedAllowed = learnedEffortCache.get(cacheKey);
            retryPayload.reasoning_effort = Array.isArray(cachedAllowed)
              ? (pickNearestEffort('none', cachedAllowed) ?? 'none')
              : 'none';
          }
          changed = true;
        }
      }
      if (changed) {
        res = await sendOnce(retryPayload);
        if (!res.ok) {
          const retryText = await safeText(res);
          throw new ModelError(`模型服务返回 ${res.status}：${brief(retryText)}`, res.status, retryText);
        }
      } else {
        throw new ModelError(`模型服务返回 ${res.status}：${brief(text)}`, res.status, text);
      }
    } else {
      throw new ModelError(`模型服务返回 ${res.status}：${brief(text)}`, res.status, text);
    }
  }
  const ctype = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.body || ctype.includes('json')) {
    const raw = await res.text();
    const normalized = (() => {
      let json: Raw = {};
      try {
        json = JSON.parse(raw) as Raw;
      } catch {
        return null;
      }
      if (json.error) throw new ModelError(`模型服务报错：${errMessage(json.error)}`, res.status);
      const choices = json.choices as Raw[] | undefined;
      return resultFromChoice(Array.isArray(choices) ? choices[0] : undefined, json.usage);
    })();
    if (normalized) {
      opts.traceRecorder?.finish(normalized);
      return normalized;
    }
    opts.traceRecorder?.event({ event: '', data: raw });
    throw new ModelError(`模型服务返回了无法解析的内容：${brief(raw)}`, res.status, raw);
  }
  try {
    const r = await readStream(res.body, opts);
    opts.traceRecorder?.finish(r);
    opts.onTraceSnapshot?.({
      request: {
        url,
        method: 'POST',
        bodyRaw: JSON.stringify(finalPayload),
        toolNames: (opts.tools ?? []).map((t) => t.function.name),
        headerNames: Object.keys(headers),
      },
      response: {
        httpStatus: res.status,
        rawEvents: opts.traceRecorder?.snapshot?.() ?? [],
        normalized: r,
      },
    });
    return r;
  } catch (e) {
    opts.traceRecorder?.fail(e);
    throw e;
  }
}

/** 拉取模型列表（服务不支持时抛 ModelError，调用方允许用户手填）。 */
export async function listModels(cfg: ProviderConfig, transport: Transport, signal?: AbortSignal): Promise<string[]> {
  const headers: Record<string, string> = {
    ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
    ...(cfg.headers ?? {}),
  };
  const res = await transport({ url: modelsUrl(cfg.baseUrl), method: 'GET', headers, signal, timeoutMs: 20_000 });
  if (!res.ok) throw new ModelError(`获取模型列表失败（${res.status}）`, res.status, await safeText(res));
  const json = (await res.json()) as Raw;
  const data = Array.isArray(json.data) ? (json.data as Raw[]) : [];
  return [...new Set(data.map((m) => pickString(m?.id)).filter(Boolean))].sort();
}

// 供其它模块复用的内容类型
export type { WireContentPart, WireMessage };
