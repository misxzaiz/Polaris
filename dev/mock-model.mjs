#!/usr/bin/env node
/**
 * 开发/测试用的假模型服务（OpenAI 兼容）。
 *
 *   node dev/mock-model.mjs [--port 8791]
 *
 * 不需要任何 Key。按用户消息里的指令脚本化行为，用来在没有真实模型的情况下
 * 完整验证「流式渲染、工具调用、工具结果回灌」整条链路：
 *
 *   普通文本        → 流式返回一段带 Markdown 的回复（含 reasoning_content 思考过程）
 *   #call 名称 JSON  → 发起工具调用（可多行）；工具结果回来后给出总结
 *   #slow           → 很慢地流式输出（测「停止」）
 *   #error          → 返回 HTTP 500
 *   #empty          → 什么都不返回
 *
 * GET /__state 返回最近收到的请求，便于断言发给模型的上下文形状。
 */
import { createServer } from 'node:http';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let text = '';
    let images = 0;
    for (const p of content) {
      if (p.type === 'text') text += p.text;
      else if (p.type === 'image_url') images += 1;
    }
    return (images ? `[图片 ${images} 张] ` : '') + text;
  }
  return '';
}

export function createMockModel({ delayMs = 8, chunkBytes = 20, slowMs = 120 } = {}) {
  const state = { requests: [] };

  function plan(messages) {
    const last = messages[messages.length - 1];
    // 最后一条用户消息（跳过工具结果和工具回灌的图片）
    let lastUser = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        const t = textOf(messages[i].content);
        if (!t.startsWith('（上面这次工具调用返回的图片如下）') || !lastUser) lastUser = t;
        break;
      }
    }
    const user = lastUser ?? '';
    const afterTool = last?.role === 'tool' || (last?.role === 'user' && textOf(last.content).startsWith('（上面这次工具调用返回的图片'));
    const calls = [...user.matchAll(/^#call\s+([\w.]+)\s*(\{.*\})?\s*$/gm)].map((m) => {
      let args = {};
      try {
        args = JSON.parse(m[2] ?? '{}');
      } catch {
        args = {};
      }
      return { name: m[1], args };
    });
    if (calls.length && !afterTool) return { kind: 'calls', calls };
    const toolResults = messages.filter((m) => m.role === 'tool');
    if (afterTool && toolResults.length) {
      const r = toolResults[toolResults.length - 1];
      const summary = String(r.content ?? '').replace(/\s+/g, ' ').slice(0, 80);
      return { kind: 'text', reasoning: '工具已经返回了结果，我来据此回答。', text: `我调用了工具，结果是：${summary}\n\n以上是 Mock 模型根据工具结果整理的回答。` };
    }
    const sysText = messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n');
    if (sysText.includes('专业翻译引擎')) {
      const mLang = /翻译为([^\s，。]+)/.exec(sysText);
      const lang = mLang ? mLang[1] : '中文';
      return { kind: 'text', text: `[Mock译→${lang}] ${user.slice(0, 120)}` };
    }
    if (sysText.includes('专业网页翻译引擎')) {
      const blocks = [...user.matchAll(/<<<(\d+)>>>\n([\s\S]*?)(?=\n\n<<<\d+>>>|$)/g)];
      const body = blocks.map((b) => `<<<${b[1]}>>>\n[页译] ${b[2].trim().slice(0, 80)}`).join('\n');
      return { kind: 'text', text: body || `[页译] ${user.slice(0, 120)}` };
    }
    if (user.includes('#slow')) return { kind: 'text', text: '这是一段很慢的输出。'.repeat(40), slow: true };
    if (user.includes('#long-reply')) {
      const paras = Array.from({ length: 18 }, (_, i) => `### 第 ${i + 1} 节长回复段落\n这是用于验证长消息顶部跳转按钮与阅读进度的段落内容，确保整体高度远超手机半屏阈值。`);
      return { kind: 'text', text: paras.join('\n\n') };
    }
    if (user.includes('#long-think')) {
      return {
        kind: 'text',
        reasoning: `开头思考内容：${'正在仔细分析用户的复杂问题和上下文细节，'.repeat(8)}尾部最新结论在这里。`,
        text: '这是超长思考后的回答。',
      };
    }
    if (user.includes('#empty')) return { kind: 'empty' };
    if (user.includes('#error')) return { kind: 'error' };
    if (user.includes('继续对话建议') && user.includes('JSON 数组')) {
      return {
        kind: 'text',
        text: JSON.stringify([
          { text: '把重点整理成 3 条待办', disguise: false },
          { text: '换个更简单的说法解释', disguise: false },
          { text: '下一步在手机上怎么操作？', disguise: false },
          { text: '演绎：假如明天突然要上线演示', disguise: true },
        ]),
      };
    }
    return {
      kind: 'text',
      reasoning: '用户发来了一段话，我需要组织一个清晰的回答。',
      text: [
        `你好，这是 **Mock 模型** 的回复。`,
        '',
        `你说的是：「${user.replace(/\s+/g, ' ').slice(0, 120)}」`,
        '',
        '- 第一点：流式输出正常',
        '- 第二点：工具调用可用',
        '',
        '| 能力 | 状态 |',
        '| --- | --- |',
        '| 对话 | 正常 |',
        '| 工具 | 正常 |',
        '',
        '```js',
        'console.log("来自 Mock 模型");',
        '```',
        '',
        '参考 [示例链接](https://example.com) 与 <b>不会被当作 HTML 的标签</b>。',
      ].join('\n'),
    };
  }

  function sse(obj) {
    return `data: ${JSON.stringify(obj)}\n\n`;
  }

  function buildStream(p) {
    const id = `chatcmpl-mock-${Math.random().toString(36).slice(2, 8)}`;
    const ev = [];
    const chunk = (delta, finish = null) => ev.push(sse({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] }));
    if (p.kind === 'calls') {
      chunk({ role: 'assistant', content: '我需要先调用工具。' });
      p.calls.forEach((c, i) => {
        const args = JSON.stringify(c.args);
        chunk({ tool_calls: [{ index: i, id: `call_${i}_${Math.random().toString(36).slice(2, 6)}`, type: 'function', function: { name: c.name, arguments: args.slice(0, 1) } }] });
        chunk({ tool_calls: [{ index: i, function: { arguments: args.slice(1) } }] });
      });
      chunk({}, 'tool_calls');
      ev.push(sse({ id, choices: [], usage: { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 } }));
    } else {
      if (p.reasoning) {
        for (const piece of p.reasoning.match(/.{1,6}/gu) ?? []) chunk({ reasoning_content: piece });
      }
      // 按少量字符切片，保证前端能看到逐步渲染（也会把多字节字符切在不同网络分片里）
      const pieces = p.text.match(/[\s\S]{1,4}/gu) ?? [];
      pieces.forEach((piece) => chunk({ content: piece }));
      chunk({}, 'stop');
      ev.push(sse({ id, choices: [], usage: { prompt_tokens: 12, completion_tokens: pieces.length, total_tokens: 12 + pieces.length } }));
    }
    ev.push('data: [DONE]\n\n');
    return ev;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://mock');
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      return json(res, 200, { object: 'list', data: [{ id: 'mock-small' }, { id: 'mock-vision' }] });
    }
    if (req.method === 'POST' && url.pathname.endsWith('/images/generations')) {
      const body = await readJson(req);
      const n = Math.min(4, Math.max(1, Number(body.n ?? 1) || 1));
      const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwyBNAMDAwMABksD/3yXd3EAAAAASUVORK5CYII=';
      return json(res, 200, {
        created: Math.floor(Date.now() / 1000),
        data: Array.from({ length: n }, () => ({ b64_json: b64, revised_prompt: `MockImage: ${body.prompt || ''}` })),
      });
    }
    if (req.method === 'GET' && url.pathname === '/__state') return json(res, 200, state);
    if (req.method === 'POST' && url.pathname === '/__reset') {
      state.requests.length = 0;
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/') return json(res, 200, { service: 'polaris-phone-mock-model' });
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) return json(res, 404, { error: { message: 'not found' } });

    const body = await readJson(req);
    state.requests.push({ at: Date.now(), messages: body.messages, tools: body.tools ?? null });
    if (state.requests.length > 30) state.requests.shift();
    const p = plan(body.messages ?? []);
    if (p.kind === 'error') return json(res, 500, { error: { message: 'Mock 模型模拟的服务端错误', type: 'server_error' } });
    if (p.kind === 'empty') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
      return;
    }
    if (body.stream === false) {
      if (p.kind === 'calls') return json(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: p.calls.map((c, i) => ({ id: `call_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      return json(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content: p.text }, finish_reason: 'stop' }] });
    }

    const events = buildStream(p);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const buf = Buffer.from(events.join(''));
    const step = p.slow ? 6 : chunkBytes;
    const wait = p.slow ? slowMs : delayMs;
    for (let i = 0; i < buf.length; i += step) {
      if (res.destroyed) return;
      res.write(buf.subarray(i, i + step));
      await sleep(wait);
    }
    res.end();
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) json(res, 500, { error: { message: String(e?.message ?? e) } });
      else res.end();
    });
  });

  return {
    server,
    state,
    async start(port = 0, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      const p = server.address().port;
      return { port: p, url: `http://${host}:${p}` };
    },
    async stop() {
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      });
    },
  };
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('mock-model.mjs')) {
  const port = Number(process.argv[process.argv.indexOf('--port') + 1]) || 8791;
  const m = createMockModel({ delayMs: 6 });
  const a = await m.start(port);
  console.log(`Mock 模型服务已启动：${a.url}/v1   （接口地址填 ${a.url}/v1，Key 随意，模型 mock-small / mock-vision）`);
}
