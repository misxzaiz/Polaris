/**
 * Polaris Mobile · 独立引擎 · mini agent-loop
 *
 * 定位（docs/polaris-mobile-plan.md Q1/D3）：WebView 内 TS 迷你编排器——
 * 模型流式对话 + 少量手机工具 + 多轮工具循环，数百行可控，宿主 loop 零改动。
 *
 * 传输注入式设计（跨环境关键）：
 *   callModel(req, signal) 由宿主环境注入——
 *     浏览器/WebView：fetch 流；原生桥：JS↔原生桥中继（S-a 验证点）；Node 测试：mock。
 *   工具经 tools 表注入（手机原生工具经桥注册，见 D7 逐能力授权）。
 */

import { sseDataChunks } from './sse.mjs';

/** OpenAI 兼容流式响应 → 增量事件（text delta / tool_call 增量 / done / error） */
export async function* streamOpenAICompat(callModel, body, signal) {
  const resp = await callModel(body, signal); // { stream: asyncIterable }
  for await (const data of sseDataChunks(resp.stream)) {
    if (data === '[DONE]') { yield { type: 'done' }; return; }
    let j;
    try { j = JSON.parse(data); } catch { continue; }
    const err = j?.error;
    if (err) { yield { type: 'error', message: err.message || String(err) }; return; }
    const choice = j?.choices?.[0];
    if (!choice) continue;
    const d = choice.delta ?? {};
    if (d.content) yield { type: 'text', text: d.content };
    // 工具调用增量：按 index 聚合 id/name/arguments 分片
    for (const tc of d.tool_calls ?? []) {
      yield {
        type: 'tool_delta',
        index: tc.index ?? 0,
        id: tc.id || null,
        name: tc.function?.name || null,
        argsFragment: tc.function?.arguments ?? '',
      };
    }
    if (choice.finish_reason) yield { type: 'finish', reason: choice.finish_reason };
  }
  yield { type: 'done' };
}

/** 聚合 tool_delta 流 → 完整 tool_calls 数组（assistant 消息形态） */
export function aggregateToolCalls(deltas) {
  const byIndex = new Map();
  for (const d of deltas) {
    const cur = byIndex.get(d.index) ?? { id: '', name: '', args: '' };
    if (d.id) cur.id = d.id;
    if (d.name) cur.name = d.name;
    cur.args += d.argsFragment;
    byIndex.set(d.index, cur);
  }
  return [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => ({
    id: v.id, type: 'function', function: { name: v.name, arguments: v.args },
  }));
}

/**
 * mini agent 主循环。
 * @param {object} opts
 *   messages   初始消息（OpenAI 形态）
 *   tools      [{ name, description, parameters, invoke(args, ctx) }]（手机工具经桥注册）
 *   callModel(body, signal) → { stream }（注入式传输）
 *   onEvent(ev) 侧信道回调（渲染层订阅：text/tool_delta/tool_start/tool_end/finish/error）
 *   maxSteps   工具循环上限（默认 6，防失控）
 */
export async function miniAgent(opts) {
  const { messages, tools = [], callModel, onEvent = () => {}, maxSteps = 6, signal } = opts;
  const msgs = messages.map((m) => ({ ...m }));
  const toolSpecs = tools.map(({ name, description, parameters }) => ({
    type: 'function', function: { name, description, parameters },
  }));

  for (let step = 0; step <= maxSteps; step++) {
    // 1. 一轮流式调用
    const body = {
      model: opts.model,
      messages: msgs,
      stream: true,
      ...(toolSpecs.length ? { tools: toolSpecs, tool_choice: 'auto' } : {}),
    };
    let text = '';
    const toolDeltas = [];
    let finishReason = null;
    let streamErr = null;
    try {
      for await (const ev of streamOpenAICompat(callModel, body, signal)) {
        if (ev.type === 'text') { text += ev.text; onEvent(ev); }
        else if (ev.type === 'tool_delta') { toolDeltas.push(ev); onEvent(ev); }
        else if (ev.type === 'finish') { finishReason = ev.reason; onEvent(ev); }
        else if (ev.type === 'done') { onEvent(ev); }
        else if (ev.type === 'error') { streamErr = ev; break; }
      }
    } catch (e) {
      // 传输层异常（fetch reject / 桥断开）→ 统一走错误出口，不裸崩
      streamErr = { type: 'error', message: String(e?.message ?? e) };
    }
    if (streamErr) { onEvent(streamErr); return { ok: false, error: streamErr.message, messages: msgs }; }

    // 2. 组装 assistant 消息（text 与 tool_calls 可并存）
    const toolCalls = aggregateToolCalls(toolDeltas);
    const assistant = { role: 'assistant' };
    if (text) assistant.content = text;
    if (toolCalls.length) {
      assistant.tool_calls = toolCalls;
      if (!('content' in assistant)) assistant.content = null;
    }
    msgs.push(assistant);

    // 3. 无工具调用 → 本轮对话结束
    if (!toolCalls.length) return { ok: true, messages: msgs, text };

    // 4. 逐个执行工具（D7：调用可感知——onEvent 暴露 start/end）
    for (const tc of toolCalls) {
      const tool = tools.find((t) => t.name === tc.function.name);
      onEvent({ type: 'tool_start', id: tc.id, name: tc.function.name, args: tc.function.arguments });
      let result;
      if (!tool) {
        result = { ok: false, error: `unknown tool: ${tc.function.name}` };
      } else {
        let args = {};
        try { args = JSON.parse(tc.function.arguments || '{}'); } catch { result = { ok: false, error: 'bad tool args json' }; }
        if (!result) {
          try { result = await tool.invoke(args, { signal, onEvent }); }
          catch (e) { result = { ok: false, error: String(e?.message ?? e) }; }
        }
      }
      onEvent({ type: 'tool_end', id: tc.id, name: tc.function.name, result });
      // 工具结果回填（错误也如实回填，让模型自行解释——对齐 lite 的转述不重试纪律）
      msgs.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(result).slice(0, 8192),
      });
    }
    // 5. 进入下一轮，让模型基于工具结果继续
  }
  return { ok: false, error: 'max tool steps exceeded', messages: msgs };
}
