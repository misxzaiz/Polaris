import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgentLoop, parseArgs, truncateText, toToolSpec, LoopCancelled } from '../src/core/loop.ts';
import { renderMarkdown } from '../src/core/markdown.ts';
import { htmlToText, extractTitle, decodeEntities, clipText } from '../src/core/htmltext.ts';

// ---------------- 工具循环 ----------------

const tool = (name, run, extra = {}) => ({ name, label: name, description: `${name} 的说明`, parameters: { type: 'object', properties: {} }, capability: 'test', run, ...extra });
const signal = () => new AbortController().signal;

test('纯对话：模型不再要工具就结束', async () => {
  const deltas = [];
  const r = await runAgentLoop({
    model: async (_m, o) => {
      o.onDelta('你好');
      o.onDelta('，世界');
      return { text: '你好，世界', reasoning: '', toolCalls: [], finishReason: 'stop' };
    },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    signal: signal(),
    hooks: { onDelta: (t) => deltas.push(t) },
  });
  assert.equal(r.stopped, 'done');
  assert.equal(r.text, '你好，世界');
  assert.equal(deltas.join(''), '你好，世界');
  assert.equal(r.steps, 1);
});

test('工具调用闭环：assistant(tool_calls) → tool 结果 → 最终回答', async () => {
  const seen = [];
  const r = await runAgentLoop({
    model: async (m) => {
      seen.push(structuredClone(m));
      if (m[m.length - 1].role !== 'tool') return { text: '', reasoning: '', toolCalls: [{ id: 'c1', name: 'add', argsText: '{"a":2,"b":3}' }], finishReason: 'tool_calls' };
      return { text: `答案是 ${m.at(-1).content}`, reasoning: '', toolCalls: [], finishReason: 'stop' };
    },
    messages: [{ role: 'system', content: 's' }, { role: 'user', content: '2+3?' }],
    tools: [tool('add', async (a) => String(a.a + a.b))],
    signal: signal(),
  });
  assert.equal(r.stopped, 'done');
  assert.equal(r.text, '答案是 5');
  assert.equal(r.tools.length, 1);
  assert.equal(r.tools[0].status, 'done');
  assert.equal(r.tools[0].durationMs >= 0, true);
  const second = seen[1];
  assert.equal(second[2].role, 'assistant');
  assert.deepEqual(JSON.parse(second[2].tool_calls[0].function.arguments), { a: 2, b: 3 });
  assert.deepEqual(second[3], { role: 'tool', tool_call_id: 'c1', content: '5' });
});

test('多个工具并行执行，结果顺序与调用顺序一致', async () => {
  const started = [];
  const slow = tool('slow', async () => {
    started.push('slow');
    await new Promise((r) => setTimeout(r, 40));
    return 'S';
  });
  const fast = tool('fast', async () => {
    started.push('fast');
    return 'F';
  });
  const order = [];
  await runAgentLoop({
    model: async (m) => (m.at(-1).role !== 'tool' ? { text: '', reasoning: '', toolCalls: [{ id: 'a', name: 'slow', argsText: '{}' }, { id: 'b', name: 'fast', argsText: '{}' }], finishReason: 'tool_calls' } : { text: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop' }),
    messages: [{ role: 'user', content: 'x' }],
    tools: [slow, fast],
    signal: signal(),
    hooks: { onToolEnd: (t) => order.push(t.name) },
  });
  assert.deepEqual(started, ['slow', 'fast'], '两个工具同时启动');
  assert.deepEqual(order, ['fast', 'slow'], '谁先完成谁先结束');
});

test('异常路径：未知工具、参数不是 JSON、工具抛错，都以结果文本回给模型而不是中断', async () => {
  const r = await runAgentLoop({
    model: async (m) => (m.at(-1).role !== 'tool' ? { text: '', reasoning: '', toolCalls: [{ id: '1', name: 'ghost', argsText: '{}' }, { id: '2', name: 'boom', argsText: '{坏的' }, { id: '3', name: 'boom', argsText: '{}' }], finishReason: 'tool_calls' } : { text: '处理完毕', reasoning: '', toolCalls: [], finishReason: 'stop' }),
    messages: [{ role: 'user', content: 'x' }],
    tools: [tool('boom', async () => { throw new Error('磁盘炸了'); })],
    signal: signal(),
  });
  assert.equal(r.stopped, 'done');
  assert.deepEqual(r.tools.map((t) => t.status), ['error', 'error', 'error']);
  assert.match(r.tools[0].result, /没有名为 ghost 的工具/);
  assert.match(r.tools[1].result, /合法的 JSON/);
  assert.match(r.tools[2].result, /磁盘炸了/);
  assert.deepEqual(r.tools[1].args, { 原始参数: '{坏的' });
});

test('审批：拒绝时不执行工具，并明确告诉模型不要再试', async () => {
  let ran = 0;
  const r = await runAgentLoop({
    model: async (m) => (m.at(-1).role !== 'tool' ? { text: '', reasoning: '', toolCalls: [{ id: '1', name: 'rm', argsText: '{"p":"x"}' }], finishReason: 'tool_calls' } : { text: '好的，我不再执行', reasoning: '', toolCalls: [], finishReason: 'stop' }),
    messages: [{ role: 'user', content: 'x' }],
    tools: [tool('rm', async () => { ran++; return 'done'; }, { mutating: true })],
    signal: signal(),
    hooks: { approve: async () => false },
    config: { needsApproval: (t) => !!t.mutating },
  });
  assert.equal(ran, 0);
  assert.equal(r.tools[0].status, 'denied');
  assert.match(r.tools[0].result, /用户拒绝/);
  assert.equal(r.text, '好的，我不再执行');
});

test('工具超时会报错，用户停止会中断循环并保留已有内容', async () => {
  const hang = tool('hang', () => new Promise(() => {}), { timeoutMs: 30 });
  const t = await runAgentLoop({
    model: async (m) => (m.at(-1).role !== 'tool' ? { text: '先查一下', reasoning: '', toolCalls: [{ id: '1', name: 'hang', argsText: '{}' }], finishReason: 'tool_calls' } : { text: '', reasoning: '', toolCalls: [], finishReason: 'stop' }),
    messages: [{ role: 'user', content: 'x' }],
    tools: [hang],
    signal: signal(),
  });
  assert.match(t.tools[0].result, /超时/);

  const ac = new AbortController();
  const p = runAgentLoop({
    model: async (_m, o) => {
      o.onDelta('已经输出的内容');
      ac.abort();
      return { text: '', reasoning: '', toolCalls: [{ id: '1', name: 'hang', argsText: '{}' }], finishReason: 'tool_calls' };
    },
    messages: [{ role: 'user', content: 'x' }],
    tools: [hang],
    signal: ac.signal,
  });
  const c = await p;
  assert.equal(c.stopped, 'cancelled');
  assert.equal(c.text, '已经输出的内容');
});

test('工具执行途中被停止：循环以 cancelled 结束', async () => {
  const ac = new AbortController();
  const r = await runAgentLoop({
    model: async () => ({ text: '', reasoning: '', toolCalls: [{ id: '1', name: 'hang', argsText: '{}' }], finishReason: 'tool_calls' }),
    messages: [{ role: 'user', content: 'x' }],
    tools: [tool('hang', () => new Promise(() => {}), { timeoutMs: 5000 })],
    signal: ac.signal,
    hooks: { onToolStart: () => setTimeout(() => ac.abort(), 10) },
  });
  assert.equal(r.stopped, 'cancelled');
  assert.equal(r.tools[0].status, 'error');
  assert.equal(r.tools[0].result, '已停止');
});

test('轮数上限：默认追加一次无工具收尾总结轮并提示是否继续', async () => {
  let n = 0;
  let summaryHookInfo = null;
  let finalCallTools = 'unset';
  let finalUserPrompt = '';
  const deltas = [];
  const r = await runAgentLoop({
    model: async (msgs, opts) => {
      n++;
      if (n <= 3) {
        return { text: '', reasoning: '', toolCalls: [{ id: `c${n}`, name: 'ping', argsText: '{}' }], finishReason: 'tool_calls' };
      }
      finalCallTools = opts.tools;
      finalUserPrompt = String(msgs.at(-1)?.content ?? '');
      const summary = '已完成 3 次 ping 检查，剩余 1 步未执行，是否继续？';
      opts.onDelta?.(summary);
      return { text: summary, reasoning: '', toolCalls: [], finishReason: 'stop' };
    },
    messages: [{ role: 'user', content: 'x' }],
    tools: [tool('ping', async () => 'pong')],
    signal: signal(),
    config: { maxSteps: 3 },
    hooks: {
      onDelta: (t) => deltas.push(t),
      onMaxStepsSummary: (info) => { summaryHookInfo = info; },
    },
  });
  assert.equal(n, 4, '3 轮工具 + 1 轮无工具收尾总结');
  assert.equal(r.steps, 3);
  assert.equal(r.stopped, 'max_steps');
  assert.equal(finalCallTools, undefined, '收尾总结轮不得再传 tools');
  assert.match(finalUserPrompt, /3 轮/);
  assert.deepEqual(summaryHookInfo, { maxSteps: 3, toolCalls: 3 });
  assert.match(r.text, /已完成 3 次 ping/);
  assert.equal(deltas.join(''), r.text);
  assert.match(r.error, /3 轮/);
  assert.match(r.error, /已为你汇总当前进度/);
});

test('轮数上限：收尾总结失败时优雅降级，保留已完成工具成果且不判 error', async () => {
  let n = 0;
  const r = await runAgentLoop({
    model: async () => {
      n++;
      if (n <= 2) {
        return { text: '先查一下', reasoning: '', toolCalls: [{ id: `c${n}`, name: 'ping', argsText: '{}' }], finishReason: 'tool_calls' };
      }
      throw new Error('临时网络波动');
    },
    messages: [{ role: 'user', content: 'x' }],
    tools: [tool('ping', async () => 'pong')],
    signal: signal(),
    config: { maxSteps: 2 },
  });
  assert.equal(n, 3);
  assert.equal(r.stopped, 'max_steps');
  assert.equal(r.tools.length, 2);
  assert.match(r.text, /先查一下/);
  assert.match(r.error, /可点击继续执行/);
});

test('轮数上限：显式关闭 summarizeOnMaxSteps 时直接停在上限轮', async () => {
  let n = 0;
  const r = await runAgentLoop({
    model: async () => {
      n++;
      return { text: '', reasoning: '', toolCalls: [{ id: `c${n}`, name: 'ping', argsText: '{}' }], finishReason: 'tool_calls' };
    },
    messages: [{ role: 'user', content: 'x' }],
    tools: [tool('ping', async () => 'pong')],
    signal: signal(),
    config: { maxSteps: 3, summarizeOnMaxSteps: false },
  });
  assert.equal(n, 3);
  assert.equal(r.stopped, 'max_steps');
  assert.match(r.error, /3 轮/);
});

test('工具执行完但模型返回空正文时自动自愈汇报，避免误报红错', async () => {
  let n = 0;
  let healTools = 'unset';
  const r = await runAgentLoop({
    model: async (_msgs, opts) => {
      n++;
      if (n === 1) return { text: '', reasoning: '', toolCalls: [{ id: 'c1', name: 'ping', argsText: '{}' }], finishReason: 'tool_calls' };
      if (n === 2) return { text: '', reasoning: '', toolCalls: [], finishReason: 'stop' };
      healTools = opts.tools;
      return { text: '检查完成，结果是 pong。', reasoning: '', toolCalls: [], finishReason: 'stop' };
    },
    messages: [{ role: 'user', content: '帮我测一下' }],
    tools: [tool('ping', async () => 'pong')],
    signal: signal(),
  });
  assert.equal(n, 3);
  assert.equal(healTools, undefined);
  assert.equal(r.stopped, 'done');
  assert.equal(r.text, '检查完成，结果是 pong。');
});

test('模型报错：以 error 结束并带上原因', async () => {
  const r = await runAgentLoop({
    model: async () => { throw new Error('HTTP 429：限流'); },
    messages: [{ role: 'user', content: 'x' }],
    tools: [],
    signal: signal(),
  });
  assert.equal(r.stopped, 'error');
  assert.equal(r.error, 'HTTP 429：限流');
});

test('工具带回的图片：记录在轨迹里，并以一条用户消息回灌给模型', async () => {
  const seen = [];
  const r = await runAgentLoop({
    model: async (m) => {
      seen.push(structuredClone(m));
      if (m.at(-1).role !== 'tool') return { text: '', reasoning: '', toolCalls: [{ id: '1', name: 'shot', argsText: '{}' }], finishReason: 'tool_calls' };
      return { text: '看到了', reasoning: '', toolCalls: [], finishReason: 'stop' };
    },
    messages: [{ role: 'user', content: '截个图' }],
    tools: [tool('shot', async () => ({ text: '截图完成', image: { mime: 'image/jpeg', data: 'AAAA' } }))],
    signal: signal(),
  });
  assert.deepEqual(r.tools[0].image, { mime: 'image/jpeg', data: 'AAAA' });
  const tail = seen[1];
  assert.equal(tail.at(-2).role, 'tool');
  assert.equal(tail.at(-1).role, 'user');
  assert.equal(tail.at(-1).content[1].image_url.url, 'data:image/jpeg;base64,AAAA');
});

test('结果过长时截断（保留头尾）', async () => {
  const r = await runAgentLoop({
    model: async (m) => (m.at(-1).role !== 'tool' ? { text: '', reasoning: '', toolCalls: [{ id: '1', name: 'big', argsText: '{}' }], finishReason: 'tool_calls' } : { text: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop' }),
    messages: [{ role: 'user', content: 'x' }],
    tools: [tool('big', async () => 'x'.repeat(5000))],
    signal: signal(),
    config: { maxResultChars: 1000 },
  });
  assert.ok(r.tools[0].result.length < 1100);
  assert.match(r.tools[0].result, /中间省略/);
  assert.equal(truncateText('短', 10), '短');
  assert.deepEqual(parseArgs(''), {});
  assert.deepEqual(parseArgs('{"a":1}'), { a: 1 });
  assert.equal(parseArgs('[1]'), null);
  assert.equal(parseArgs('nope'), null);
  assert.equal(LoopCancelled.name, 'LoopCancelled');
});

test('toToolSpec 生成 OpenAI 函数声明', () => {
  const spec = toToolSpec(tool('t', async () => ''));
  assert.deepEqual(spec, { type: 'function', function: { name: 't', description: 't 的说明', parameters: { type: 'object', properties: {} } } });
});

// ---------------- Markdown ----------------

test('Markdown：原始 HTML 一律转义，不存在注入路径', () => {
  const html = renderMarkdown('<script>alert(1)</script> <img src=x onerror=alert(1)> [点我](javascript:alert(1))');
  assert.ok(!html.includes('<script'));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('href="javascript'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('Markdown：代码块、行内代码、标题、列表、表格、引用、强调', () => {
  const out = renderMarkdown(['# 标题一', '', '段落 **粗体** *斜体* ~~删除~~ `a*b*`', '', '- 甲', '- 乙', '  乙的续行', '', '1. 一', '2. 二', '', '> 引用', '', '| a | b |', '| --- | --- |', '| 1 | 2 |', '', '```js', "const x = '<b>';", '```'].join('\n'));
  assert.ok(out.includes('<h3 class="md-h">标题一</h3>'));
  assert.ok(out.includes('<strong>粗体</strong>'));
  assert.ok(out.includes('<em>斜体</em>'));
  assert.ok(out.includes('<del>删除</del>'));
  assert.ok(out.includes('<code>a*b*</code>'), '代码里的星号不该被当斜体');
  assert.ok(out.includes('<ul class="md-list"><li>甲</li><li>乙<br>乙的续行</li></ul>'));
  assert.ok(out.includes('<ol class="md-list"><li>一</li><li>二</li></ol>'));
  assert.ok(out.includes('<blockquote class="md-quote">引用</blockquote>'));
  assert.ok(out.includes('<table class="md-table"><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody>'));
  assert.ok(out.includes('<pre class="md-code" data-lang="js"><code>const x = \'&lt;b&gt;\';</code></pre>'), '代码块内容转义且不做行内替换');
});

test('Markdown：链接只放行安全协议，裸链接自动可点', () => {
  const out = renderMarkdown('[安全](https://a.b/c?x=1&y=2) [坏](javascript:alert) 访问 https://example.com/Path 看看');
  assert.ok(out.includes('<a href="https://a.b/c?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">安全</a>'));
  assert.ok(!out.includes('href="javascript'));
  assert.ok(out.includes('<a href="https://example.com/Path"'));
  assert.equal(renderMarkdown(''), '');
  assert.equal(renderMarkdown(undefined), '');
});

// ---------------- 网页转文本 ----------------

test('htmlToText：去脚本样式、解实体、压空白、截断', () => {
  const html = '<html><head><title>极简 &amp; 好用</title><style>body{color:red}</style><script>var a="不会出现";</script></head><body><h1>标题&#20013;</h1><p>第一段&nbsp;内容</p><div>第二段</div><svg><text>x</text></svg></body></html>';
  const text = htmlToText(html);
  assert.equal(extractTitle(html), '极简 & 好用');
  assert.equal(text, '标题中\n第一段 内容\n第二段');
  assert.equal(decodeEntities('&#x1f680; &copy; &nbsp;x&unknown;'), '🚀 ©  x&unknown;');
  assert.ok(htmlToText('abcdef', 3).includes('已截断'));
  assert.equal(clipText('abc', 5), 'abc');
});
