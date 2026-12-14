/**
 * real-engine 插件：真实模型供应商引擎（OpenAI 兼容 /chat/completions 流式）。
 *
 * 架构变更（2026-11 密钥下沉）：
 * - 引擎**不再接触 API Key**：中继接受 {providerId, body}，由服务端注入 key 与上游地址；
 * - 供应商信息经 cap.model.admin/resolveActive 取得（masked 视图：id / activeModel / 能力表）；
 * - 因此本插件不再依赖 cap.config，也不再在浏览器里存放任何密钥；
 * - 对外提供 cap.ai.chat.real / cap.ai.chat.real.interrupt（流式，message.delta → message.done）；
 *   核心分派器把公共 cap.ai.chat 按 engineId 路由到这里，消费方无需认识本引擎。
 *
 * 其它约定：
 * - running map 按 sessionId::messageId 精确中断（并发流互不误伤）；
 * - 中断路径必须补发 message.done，否则 UI 的「停止」按钮永远不回位。
 */
import { type CapabilityHandler, type LitePlugin, type SlotHostApi, type StreamCapabilityHandler } from '@sdk';
import { buildUsagePayload, createSseReader, isUpstreamDisconnectFrame, aggregateToolCallDelta, classifyLimitError, type WireUsage as KitWireUsage } from '../engine-kit';

const RELAY_URL = '/api/model-relay'; // 宿主内嵌中继（同源；会话 cookie 自动携带）

interface ModelCaps {
  maxInputTokens: number;
  maxOutputTokens: number;
  effort: 'minimal' | 'low' | 'medium' | 'high' | null;
  vision: boolean;
  /** 上游确认过 thinking:{type:'disabled'} 不报错（model-admin 探测回填）；关闭思考时据此选用 */
  canDisableThinking?: boolean;
}

/** ai.usage 事件载荷（spec：docs/context-insight-plan.md §4.1；v2 增缓存字段） */

/**
 * OpenAI 兼容 usage 块（流末帧；字段名按协议，camelCase 由本层转换）。
 * 缓存字段提取链对齐 simple_ai stream.rs：标准 `prompt_tokens_details.cached_tokens`，
 * 兼容 DeepSeek/GLM 变体 `prompt_cache_hit_tokens`；缓存写入取
 * `prompt_tokens_details.cache_creation_tokens` / 变体 `prompt_cache_miss_tokens`。
 */
type WireUsage = KitWireUsage;

/** 引擎视角的供应商（masked：服务端只回这些字段，无 apiKey） */
interface ActiveProvider {
  id: string;
  name: string;
  baseURL: string;
  models: { id: string; capabilities?: ModelCaps }[];
  activeModel: string;
  enabled: boolean;
  isDefault: boolean;
  hasKey: boolean;
  /** 自定义请求头（Claude 协议标记：x-api-key / anthropic-version 存在即走 /messages） */
  headers?: Record<string, string>;
  /** 上游出口代理（走 ProxyAgent） */
  proxy?: string;
}

const running = new Map<string, () => void>();
let currentProvider: ActiveProvider | null = null;
/** cap.model.admin/list 的 masked 供应商行（会话级模型覆盖解析用） */
interface ProviderListEntry {
  id: string;
  name: string;
  baseURL: string;
  hasKey: boolean;
  enabled: boolean;
  isDefault: boolean;
  activeModel: string;
  models: { id: string; capabilities?: ModelCaps }[];
}
/** 会话级覆盖要按 id 找任意供应商（resolveActive 只给默认那个）：setup 装配，模块级桥接同 refreshProvider */
let listProviderConfigs: () => Promise<{ configs: ProviderListEntry[] } | null> = async () => null;
/** 刷新供应商配置的函数引用（setup 时注入，流式调用前兜底重试） */
let refreshProvider: () => Promise<void> = async () => {};

/**
 * 中继请求。sessionId 供浏览器层取证插件（transcript-share netTap）按会话归因
 * API 调用轨迹——服务端不消费该 header，纯旁路标记，不改变请求行为。
 * path 可选：Claude 协议（/messages）传 '/messages'，缺省 OpenAI '/chat/completions'。
 */
async function relayFetch(body: unknown, providerId: string, sessionId: string, signal?: AbortSignal, path?: string): Promise<Response> {
  return fetch(RELAY_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(sessionId && sessionId !== 'unknown' ? { 'X-Plite-Session': sessionId } : {}),
    },
    body: JSON.stringify({ providerId, body, ...(path ? { path } : {}) }),
    signal,
  });
}

/**
 * 判断供应商走 Claude 原生协议（/v1/messages）还是 OpenAI 兼容（/chat/completions）。
 * 依据：provider.headers 存在 Claude 协议标记（x-api-key 或 anthropic-version）。
 * 中继透传这些头 + path='/messages' 即构成 Claude 调用；引擎据此改请求体与 SSE 解析。
 */
function isAnthropicProtocol(provider: ActiveProvider): boolean {
  const h = provider.headers ?? {};
  return Boolean(h['x-api-key'] || h['anthropic-version']);
}

function pickProvider(): ActiveProvider | null {
  return currentProvider && currentProvider.enabled && currentProvider.hasKey ? currentProvider : null;
}

function activeCaps(provider: ActiveProvider): ModelCaps | undefined {
  return provider.models.find((m) => m.id === provider.activeModel)?.capabilities
    ?? provider.models[0]?.capabilities;
}

/** 能力表缺失时的输出上限兜底（思考模型的上游小默认值会高频触发 length 截断；
 *  严格网关若拒绝 8192 会走 400 自愈回填真实上限——见 relayPath classifyLimit） */
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;

/** 拒绝 stream_options 的供应商方言（400 实测后拉黑，本会话不再发送） */
const streamOptionsBlocked = new Set<string>();

/** 运行时自愈回填（服务端 note-probe；失败静默——自愈是增益不是门槛） */
async function noteProbeLimits(providerId: string, modelId: string, patch: { maxOutputTokens?: number; maxInputTokens?: number }): Promise<void> {
  try {
    await fetch('/api/providers/note-probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ id: providerId, modelId, patch }),
    });
  } catch { /* 回填失败不影响本次请求 */ }
}

/** 自愈后同步内存供应商视图，让本次重试立刻用上修正值 */
function applyHealedCap(provider: ActiveProvider, patch: { maxOutputTokens?: number; maxInputTokens?: number }): void {
  const model = provider.models.find((m) => m.id === provider.activeModel) ?? provider.models[0];
  if (!model) return;
  const caps = { maxInputTokens: 0, maxOutputTokens: 0, effort: null as 'minimal' | 'low' | 'medium' | 'high' | null, vision: false, ...model.capabilities };
  if (patch.maxOutputTokens) caps.maxOutputTokens = patch.maxOutputTokens;
  if (patch.maxInputTokens) caps.maxInputTokens = patch.maxInputTokens;
  model.capabilities = caps;
}

/** 按供应商方言把能力字段拼进请求体（宁缺毋错传：未知字段不发送） */
/** 会话级思考档位覆盖模型能力表默认：off=尽量关思考（模型探测确认支持时发
 *  thinking:{type:'disabled'}，否则降 minimal 保底不报错），指定档位直传 reasoning_effort；
 *  缺省（undefined/auto）完全维持原行为，零回归。 */
function buildCapabilityParams(provider: ActiveProvider, thinking?: string): Record<string, unknown> {
  const caps = activeCaps(provider);
  const out: Record<string, unknown> = {};
  // 输出上限：能力表权威（识别自动回填）；未知时给保守下限，不再让上游小默认值掐断回复
  out.max_tokens = caps && caps.maxOutputTokens > 0 ? caps.maxOutputTokens : DEFAULT_MAX_OUTPUT_TOKENS;
  if (thinking === 'off') {
    if (caps?.canDisableThinking) out.thinking = { type: 'disabled' };
    else out.reasoning_effort = 'minimal';
  } else if (thinking === 'minimal' || thinking === 'low' || thinking === 'medium' || thinking === 'high') {
    out.reasoning_effort = thinking;
  } else if (caps?.effort) {
    out.reasoning_effort = caps.effort;
  }
  return out;
}

const streamHandler: StreamCapabilityHandler = async (req, emit) => {
  const payload = (req.payload ?? {}) as {
    sessionId?: string;
    messageId?: string;
    prompt?: string;
    history?: { role: string; content: unknown }[];
    attachments?: { name?: string; mime?: string; content?: string; textContent?: string }[];
    /**
     * agent-loop 直传的完整协议消息（含 assistant.tool_calls / tool 角色消息）。
     * 提供时忽略 prompt/history/attachments——引擎做纯管道，不理解工具语义。
     */
    messages?: { role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string; name?: string }[];
    /** OpenAI function 工具定义（agent-loop 传入，透传给上游） */
    tools?: { type: 'function'; function: { name: string; description: string; parameters: unknown } }[];
    toolChoice?: 'auto' | 'none';
    /** 会话级模型覆盖（会话设置面板写入，经 chat-lite/agent-loop 透传；缺省=跟随全局默认） */
    providerId?: string;
    modelId?: string;
    /** 会话级思考档位（覆盖模型能力表默认；缺省=跟随） */
    thinking?: string;
  };
  const sessionId = payload.sessionId ?? 'unknown';
  const messageId = payload.messageId ?? 'unknown';
  const streamKey = `${sessionId}::${messageId}`;

  // 兜底：流式调用前再刷一次配置（登录后/面板保存后的时序问题都能自愈）
  if (!pickProvider()) {
    try { await refreshProvider(); } catch { /* 下方统一报错 */ }
  }
  let provider = pickProvider();

  // ---- 会话级模型覆盖（会话设置面板写入 session.providerId/modelId）----
  // 未设置=跟随全局默认，行为完全不变。设置了但目标失效（供应商被删/停用/缺 Key、
  // 模型不在列表）时明确报错、绝不静默回落——静默回落会让「会话里选的模型」看起来
  // 生效、实际没生效（与 transcript-share format 白名单同一原则）。
  if (payload.providerId || payload.modelId) {
    const list = await listProviderConfigs();
    const target = payload.providerId ? list?.configs.find((c) => c.id === payload.providerId) : undefined;
    if (!payload.providerId || !target || !target.enabled || !target.hasKey) {
      emit({
        kind: 'stream.error',
        payload: {
          sessionId, messageId,
          message: '会话设置的模型供应商不可用（已删除 / 停用 / 缺 Key）：请打开「会话设置」重新选择。',
        },
      });
      return;
    }
    const wantModel = payload.modelId;
    const activeModel = wantModel
      ? (target.models.find((m) => m.id === wantModel)?.id ?? '')
      : (target.activeModel || target.models[0]?.id || '');
    if (wantModel && !activeModel) {
      emit({
        kind: 'stream.error',
        payload: {
          sessionId, messageId,
          message: `会话设置的模型 ${wantModel} 不在供应商「${target.name || target.id}」的模型列表里：请重新选择。`,
        },
      });
      return;
    }
    provider = {
      id: target.id,
      name: target.name,
      baseURL: target.baseURL,
      models: target.models.map((m) => ({ id: m.id, ...(m.capabilities ? { capabilities: m.capabilities } : {}) })),
      activeModel,
      enabled: target.enabled,
      isDefault: target.isDefault,
      hasKey: target.hasKey,
    };
  }

  if (!provider) {
    emit({
      kind: 'stream.error',
      payload: { sessionId, messageId, message: '没有可用的模型供应商：请在「模型供应商管理」面板填写 API Key 并启用。' },
    });
    return;
  }

  // Anthropic 原生接口是 /v1/messages（SSE 结构也不同），当前引擎只实现 OpenAI 兼容协议：
  // 明确拒绝而不是让上游回 404，避免"看起来能配、其实不通"。
  if (provider.baseURL.includes('api.anthropic.com')) {
    emit({
      kind: 'stream.error',
      payload: {
        sessionId,
        messageId,
        message: 'Anthropic 原生接口未适配（需 /v1/messages 协议）：请改用 OpenAI 兼容中转地址。',
      },
    });
    return;
  }

  let cancelled = false;
  const abort = new AbortController();
  running.set(streamKey, () => {
    cancelled = true;
    abort.abort();
  });

  // usage 采集（spec §4.1）：流末帧 usage 是上下文水位与压缩触发的真相源；
  // 中断/出错路径数据不完整，不 emit（避免污染 agent-loop 的水位基准）。
  const startedAt = Date.now();
  let wireUsage: WireUsage | null = null;
  let responseModel: string | undefined;

  try {
    // agent-loop 直传协议消息时按原样透传（含 tool_calls / role:'tool'）；
    // 否则走常规 prompt+history 组装。二者互斥，直传路径不做附件拼装。
    const messages = payload.messages
      ? payload.messages.map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.tool_calls !== undefined ? { tool_calls: m.tool_calls } : {}),
          ...(m.tool_call_id !== undefined ? { tool_call_id: m.tool_call_id } : {}),
          ...(m.name !== undefined ? { name: m.name } : {}),
        }))
      : [
          ...(payload.history ?? []).map((m) => ({ role: m.role as 'user' | 'assistant' | 'system', content: m.content })),
          { role: 'user' as const, content: payload.prompt ?? '' },
        ];
    // 附件：图片进 content（base64 data URL），文本拼进 prompt；
    // vision=false 的模型把图片附件降级为文本说明（不向上游发送会被拒的 image_url）
    const attachments = payload.attachments ?? [];
    const caps = activeCaps(provider);
    const visionOk = caps?.vision !== false; // 缺省（未知）按支持处理，宁放行不误杀
    const lastUser = messages[messages.length - 1] as { role: string; content: unknown };
    if (attachments.length > 0 && lastUser?.role === 'user') {
      const parts: { type: string; text?: string; image_url?: { url: string } }[] = [];
      let textContent = typeof lastUser.content === 'string' ? lastUser.content : '';
      let imageBlocked = 0;
      for (const att of attachments) {
        if (att.content && att.mime?.startsWith('image/')) {
          if (visionOk) parts.push({ type: 'image_url', image_url: { url: att.content } });
          else imageBlocked += 1; // 能力表明确不支持图片：降级为文本说明
        } else if (att.textContent) {
          textContent += `\n\n[附件: ${att.name ?? 'file'}]\n${att.textContent}`;
        }
      }
      if (imageBlocked > 0) {
        textContent += `\n\n[系统提示：当前模型 ${provider.activeModel} 不支持图片输入，已跳过 ${imageBlocked} 张图片附件]`;
      }
      if (parts.length > 0) {
        parts.unshift({ type: 'text', text: textContent });
        lastUser.content = parts;
      } else if (textContent !== lastUser.content) {
        lastUser.content = textContent;
      }
    }

    // 断流自动重试（2026-11-20「对话突然中断」修复）：上游/中继中途断流不再报错
    // 收敛——先在页面提示「正在重试 N/10」，把已生成正文作为尾随 assistant 消息
    // 喂回上游续写（OpenAI 兼容协议的标准续写形态，避免重生成造成正文重复），
    // 最多 10 次；全部失败才报错。此前中继吞错 + 引擎装正常结束，用户只看到
    // 「说到一半突然停、零报错」。
    const MAX_STREAM_RETRIES = 10;
    let attempt = 0;
    let carriedText = ''; // 跨尝试累积的正文（重试时喂回续写；UI 侧 delta 连续追加）
    let healRetried = false; // 400 自愈重试只做一次（方言守卫/限值回填）

    while (true) {
      attempt += 1;
      wireUsage = null;
      responseModel = undefined;
      // 续写形态：已生成半截回复时作为最后一条 assistant 消息喂回，模型自然接续；
      // 首试或断流时尚无正文时按原消息直发（模型从头生成，UI 无重复风险）。
      const attemptMessages = carriedText
        ? [...messages, { role: 'assistant' as const, content: carriedText }]
        : messages;

      const anthropic = isAnthropicProtocol(provider);
      // Claude 原生协议：system 提示词提到顶层 system 字段（messages 内不允许 role:'system'），
      // max_tokens 必填，不支持 reasoning_effort/stream_options；OpenAI 兼容：messages 原样，
      // max_tokens 由能力表兜底。工具调用在 Claude 分支暂不开启（Claude 的 tools 格式是
      // {name,description,input_schema}，与 OpenAI 的 {type:'function'} 不同；agent-loop 编排
      // 走纯文本对话不受影响，需要工具时上游会拒绝该帧，不阻塞正文流）。
      const claudeMessages = anthropic
        ? attemptMessages
            .filter((m) => (m as { role?: string }).role !== 'system')
            .map((m) => ({ role: (m as { role?: string }).role, content: (m as { content?: unknown }).content }))
        : attemptMessages;
      const claudeSystem = anthropic
        ? attemptMessages.filter((m) => (m as { role?: string }).role === 'system')
            .map((m) => (m as { content?: unknown }).content)
            .filter((c): c is string => typeof c === 'string' && c.length > 0)
            .join('\n\n')
        : undefined;
      const capsParams = buildCapabilityParams(provider, payload.thinking);
      const relayBody: Record<string, unknown> = {
        model: provider.activeModel || (provider.models[0]?.id ?? ''),
        stream: true,
        ...(anthropic
          ? {
              max_tokens: capsParams.max_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
              ...(claudeSystem ? { system: claudeSystem } : {}),
            }
          : {}),
        messages: claudeMessages,
        // 工具定义透传（agent-loop 编排；引擎不理解语义，仅管道）——仅 OpenAI 分支
        ...(!anthropic && payload.tools?.length
          ? { tools: payload.tools, tool_choice: payload.toolChoice ?? 'auto' }
          : {}),
        // 思考/能力参数：Claude 分支不用 reasoning_effort（Anthropic 无此字段）
        ...(anthropic ? {} : capsParams),
      };
      // usage 帧主动索取（被动校准与用量归因依赖真实 usage；方言拒绝时拉黑本会话不再发）
      // Claude 原生协议不支持 stream_options，跳过。
      if (!anthropic && !streamOptionsBlocked.has(provider.id)) relayBody.stream_options = { include_usage: true };

      const resp = await relayFetch(relayBody, provider.id, sessionId, abort.signal, anthropic ? '/messages' : undefined);

      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        let msg = `HTTP ${resp.status}`;
        try {
          const j = JSON.parse(text);
          msg = j.error?.message ?? j.message ?? j.error ?? msg;
        } catch { /* 保留 HTTP 状态描述 */ }
        if (resp.status === 401) msg = '登录已过期，请重新登录';
        // ---- 400 自愈（每请求一次）：方言守卫 + 限值回填 + 修正值重试 ----
        if (resp.status === 400 && !healRetried) {
          healRetried = true;
          if (/stream_options|include_usage/i.test(String(msg))) {
            streamOptionsBlocked.add(provider.id); // 老网关不认该字段：拉黑后重试
            continue;
          }
          const cls = classifyLimitError(String(msg));
          if (cls.kind === 'output' && cls.limit) {
            // 输出上限真实值揭示：回填能力表（服务端）+ 内存视图，修正值立即重试
            applyHealedCap(provider, { maxOutputTokens: cls.limit });
            void noteProbeLimits(provider.id, provider.activeModel, { maxOutputTokens: cls.limit });
            continue;
          }
          if (cls.kind === 'input' && cls.limit) {
            // 输入超限：本请求重试无意义（消息不会变小），但真实窗口回填后，
            // agent-loop 的压缩水位从此按正确分母工作
            applyHealedCap(provider, { maxInputTokens: cls.limit });
            void noteProbeLimits(provider.id, provider.activeModel, { maxInputTokens: cls.limit });
            msg = `上下文超限（输入超过该模型上限 ${cls.limit} tokens）：请开新会话或精简历史。`;
          }
        }
        emit({ kind: 'stream.error', payload: { sessionId, messageId, message: String(msg) } });
        return;
      }

      const reader = resp.body!.getReader();
      const decoder = new TextDecoder();
      const sse = createSseReader();
      // 工具调用聚合：按 OpenAI 规范 delta.tool_calls 可能分片（index 维度拼接
      // id / function.name / function.arguments），也可能整块一次到齐（MOSI 实测）。
      // 每次尝试独立聚合——断流尝试的半截 tool_calls 不跨尝试拼接（协议不成对）。
      const toolAcc = new Map<number, { id: string; name: string; arguments: string }>();
      let finishReason = '';
      // 正常结束标记：data:[DONE] 或末帧 finish_reason（部分中转只发其一）。
      // 两者都没有、body 却结束 = 中途断流，进入重试。
      let sawDoneMarker = false;
      let broke = false;
      let attemptText = '';
      pump: for (;;) {
        if (cancelled) {
          emit({ kind: 'message.done', payload: { sessionId, messageId, interrupted: true } });
          return;
        }
        const { done, value } = await reader.read();
        if (done) break;
        for (const frame of sse.push(decoder.decode(value, { stream: true }))) {
          if (frame.done) { sawDoneMarker = true; continue; }
          const data = frame.data;
          if (!data) continue;
          try {
            const json = JSON.parse(data);
            // 中继注入的上游断流错误帧（relay-core 对 text/event-stream 追加）：
            // 进入重试流程，不装正常结束
            if (isUpstreamDisconnectFrame(json)) {
              broke = true;
              break pump;
            }
            if (anthropic) {
              // ---- Claude 原生协议 SSE 帧（type 区分）：----
              // message_start → responseModel；content_block_delta(text_delta)→正文；
              // thinking_delta→思考；content_block_start(tool_use)→工具开始；
              // content_block_delta(input_json_delta)→工具参数增量；
              // message_delta(stop_reason)→结束原因；message_stop→正常结束标记。
              const t = (json as { type?: string }).type;
              if (t === 'message_start') {
                const model = (json as { message?: { model?: string } }).message?.model;
                if (typeof model === 'string' && model) responseModel = model;
              } else if (t === 'content_block_start') {
                const block = (json as { content_block?: { type?: string; id?: string; name?: string } }).content_block;
                if (block?.type === 'tool_use') {
                  const idx = Number((json as { index?: number }).index ?? toolAcc.size);
                  toolAcc.set(idx, { id: block.id ?? '', name: block.name ?? '', arguments: '' });
                }
              } else if (t === 'content_block_delta') {
                const delta = (json as { delta?: { type?: string; text?: string; thinking?: string; partial_json?: string } }).delta;
                const idx = Number((json as { index?: number }).index ?? 0);
                if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
                  attemptText += delta.text;
                  emit({ kind: 'message.delta', payload: { sessionId, messageId, delta: delta.text } });
                } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
                  emit({ kind: 'message.reasoning', payload: { sessionId, messageId, delta: delta.thinking } });
                } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string' && delta.partial_json) {
                  const slot = toolAcc.get(idx);
                  const cid = slot?.id || '';
                  if (cid) emit({ kind: 'tool.args.delta', payload: { sessionId, messageId, callId: cid, delta: delta.partial_json } });
                }
              } else if (t === 'message_delta') {
                const stop = (json as { delta?: { stop_reason?: string } }).delta?.stop_reason;
                if (stop) { finishReason = String(stop); }
              } else if (t === 'message_stop') {
                sawDoneMarker = true;
                sse.markDone();
              }
              continue;
            }
            const choice = json.choices?.[0];
            // usage：流式协议下通常在最后一个 data 帧（stream_options.include_usage）。
            // 逐帧覆盖，最后一条非空 usage 为准（兼容逐帧都带的供应商）。
            if (json.usage && typeof json.usage === 'object') wireUsage = json.usage as WireUsage;
            if (typeof json.model === 'string' && json.model) responseModel = json.model;
            // 推理模型的「思考流」：reasoning_content 是独立于 content 的增量。
            // 必须以 message.reasoning 转发（chat-lite 渲染为思考块），否则长思考期间
            // UI 全程静默，用户会误以为「不回复」（实测 nex-n2.6 思考 30s+ 无任何 content）。
            const reasoning: string | undefined = choice?.delta?.reasoning_content;
            if (reasoning) emit({ kind: 'message.reasoning', payload: { sessionId, messageId, delta: reasoning } });
            // 常规正文增量
            const delta: string | undefined = choice?.delta?.content;
            if (delta) {
              attemptText += delta;
              emit({ kind: 'message.delta', payload: { sessionId, messageId, delta } });
            }
            // 工具调用增量聚合（index 维度）；同时透传参数增量（tool.args.delta）——
            // render 等大参数工具的前端流式预览数据源（chat-live-preview 特性）。
            // 按 index 找到对应 callId（先到先注册），未注册帧丢弃（等整帧兜底）。
            if (Array.isArray(choice?.delta?.tool_calls)) {
              for (const tc of choice.delta.tool_calls as { index?: unknown; id?: unknown; function?: { arguments?: unknown } }[]) {
                const argsDelta = tc?.function?.arguments;
                if (typeof argsDelta !== 'string' || !argsDelta) continue;
                const idx = Number(tc?.index ?? 0);
                const slot = toolAcc.get(idx);
                const cid = slot?.id || '';
                if (!cid) continue; // id 未到（首帧常只有 arguments）：无法定位 callId，跳过
                emit({ kind: 'tool.args.delta', payload: { sessionId, messageId, callId: cid, delta: argsDelta } });
              }
            }
            aggregateToolCallDelta(toolAcc, choice?.delta?.tool_calls);
            if (choice?.finish_reason) { finishReason = String(choice.finish_reason); sawDoneMarker = true; sse.markDone(); }
          } catch { /* 跳过不完整行 */ }
        }
      }
      if (cancelled) {
        emit({ kind: 'message.done', payload: { sessionId, messageId, interrupted: true } });
        return;
      }
      if (!sawDoneMarker) broke = true; // 干净 EOF 但无结束标记：同样是中途断流

      if (!broke) {
        // 上游要求调用工具：聚合结果整体发出，由编排方（agent-loop）决策执行。
        // OpenAI stop_reason='tool_calls'；Claude stop_reason='tool_use'（同语义）。
        const toolStop = finishReason === 'tool_calls' || finishReason === 'tool_use';
        if (toolStop && toolAcc.size > 0) {
          const toolCalls = [...toolAcc.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, v]) => ({ id: v.id, name: v.name, arguments: v.arguments }));
          emit({ kind: 'tool.calls', payload: { sessionId, messageId, toolCalls } });
        }
        // ai.usage：优先真实 usage；供应商不回时按本次 messages 估算兜底（estimated 标记）
        emit({ kind: 'ai.usage', payload: buildUsagePayload({ sessionId, messageId, messages: attemptMessages, wireUsage, model: responseModel, maxInputTokens: activeCaps(provider)?.maxInputTokens, startedAt }) });
        // length 截断时聚合中的半截 tool_calls 上报编排层（不再静默丢弃）：
        // 模型想调工具的意图是重要信号，编排层据此自动 nudge 重试
        const partialToolCalls = finishReason && !toolStop ? toolAcc.size : 0;
        emit({
          kind: 'message.done',
          payload: {
            sessionId, messageId,
            ...(finishReason ? { finishReason } : {}),
            ...(partialToolCalls > 0 ? { partialToolCalls } : {}),
          },
        });
        return;
      }

      // 断流：累积正文 → 未达上限则页面提示后自动续写；达上限如实报错
      carriedText += attemptText;
      if (attempt >= MAX_STREAM_RETRIES) {
        emit({
          kind: 'stream.error',
          payload: {
            sessionId, messageId,
            message: `上游连接反复中断（已自动重试 ${MAX_STREAM_RETRIES} 次，共生成 ${carriedText.length} 字）。请检查网络后重试，或换个模型。`,
          },
        });
        return;
      }
      emit({
        kind: 'stream.retry',
        payload: { sessionId, messageId, attempt, maxAttempts: MAX_STREAM_RETRIES, chars: carriedText.length },
      });
      // 小退避：避免对上游连环重击（500ms × 已试次数，封顶 4.5s）
      await new Promise((r) => setTimeout(r, Math.min(500 * attempt, 4500)));
      if (cancelled) {
        emit({ kind: 'message.done', payload: { sessionId, messageId, interrupted: true } });
        return;
      }
    }
  } catch (err) {
    if (cancelled) {
      // 中断：必须补发 done，否则 chat-lite 的按钮永远停在「停止」态
      emit({ kind: 'message.done', payload: { sessionId, messageId, interrupted: true } });
    } else {
      emit({
        kind: 'stream.error',
        payload: { sessionId, messageId, message: err instanceof Error ? err.message : String(err) },
      });
    }
  } finally {
    running.delete(streamKey);
  }
};

const interruptHandler: CapabilityHandler = (req) => {
  const payload = (req.payload ?? {}) as { sessionId?: string; messageId?: string };
  if (payload.sessionId && payload.messageId) {
    const key = `${payload.sessionId}::${payload.messageId}`;
    running.get(key)?.();
    return { ok: true, found: running.has(key) };
  }
  if (payload.sessionId) {
    let found = false;
    for (const key of [...running.keys()]) {
      if (key.startsWith(`${payload.sessionId}::`)) {
        running.get(key)?.();
        found = true;
      }
    }
    return { ok: true, found };
  }
  return { ok: false, found: false };
};

export const realEnginePlugin: LitePlugin = {
  manifest: {
    id: 'real-engine',
    name: '真实模型引擎',
    version: '0.4.0',
    capabilities: ['cap.model.admin'],
    /** 依赖供应商管理：装配顺序由声明驱动（面板先于引擎） */
    requires: ['cap.model.admin'],
    events: ['model-config-changed', 'auth-changed'],
    provides: ['cap.ai.chat.real', 'cap.ai.chat.real.interrupt'],
    /** 引擎身份声明：核心分派器与会话设置面板只认这些字段，不认具体厂商 */
    aiEngine: {
      id: 'real',
      displayName: '应用模型',
      kind: 'chat',
      modelSource: 'hybrid',
      default: true,
      features: { supportsTools: true, slashSkills: true },
    },
    contributes: { slots: [] },
  },
  setup(api: SlotHostApi) {
    const refresh = async () => {
      const res = await api.dispatch<{ config?: ActiveProvider }>({ target: 'cap.model.admin', action: 'resolveActive' });
      currentProvider = res.ok && res.data?.config ? res.data.config : null;
    };
    refreshProvider = refresh;

    // 会话级模型覆盖的解析数据源：cap.model.admin/list（masked，引擎永不接触 key）
    listProviderConfigs = async () => {
      const res = await api.dispatch<{ configs?: ProviderListEntry[] }>({ target: 'cap.model.admin', action: 'list' });
      return res.ok && res.data?.configs ? { configs: res.data.configs } : null;
    };

    // 配置热更新：面板保存后广播 model-config-changed；登录态变化后重取（未登录时 resolveActive 会 401）
    api.listen('model-config-changed', () => void refresh());
    api.listen('auth-changed', () => void refresh());

    api.registerCapability.registerStreaming('cap.ai.chat.real', streamHandler);
    api.registerCapability.register('cap.ai.chat.real.interrupt', interruptHandler);
  },
};

export default realEnginePlugin;
