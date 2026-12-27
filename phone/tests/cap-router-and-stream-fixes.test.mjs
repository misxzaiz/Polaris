/**
 * Cap 总线 + Skill 渐进披露 + 能力三态暴露 + 传输层思考卡顿修复专项测试。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';
import { runAgentLoop, toToolSpec } from '../src/core/loop.ts';
import {
  CAP_CALL_TOOL_NAME,
  CAP_HELP_TOOL_NAME,
  CAP_SKILLS,
  buildActiveModelTools,
  buildCapDirectoryPrompt,
  estimateCapSchemaCost,
  resolveCapExposure,
  resolveCapToolCall,
} from '../src/core/cap-router.ts';
import { DEFAULT_SETTINGS, capEnabled, normalizeSettings } from '../src/core/settings.ts';
import { chat as chatOpenai, extractReasoningText } from '../src/core/providers/openai.ts';
import { chat as chatAnthropic } from '../src/core/providers/anthropic.ts';

function installNodeGlobals() {
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
    };
  }
  if (typeof globalThis.document === 'undefined') {
    globalThis.document = {
      visibilityState: 'visible',
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
    };
  }
}

function memKv() {
  const m = new Map();
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => m.set(k, v),
    remove: (k) => m.delete(k),
  };
}

test('三态暴露解析与归一化：兼容旧 caps:false、支持 direct/cap/off、场景提升与 compact 精简', () => {
  const s = normalizeSettings({
    caps: { map: false },
    capExposure: { pet: 'direct', web: 'cap', map: 'direct', bogus: 'invalid' },
  });
  assert.deepEqual(s.capExposure, { pet: 'direct', web: 'cap', map: 'direct' });
  // 旧 caps:false 优先级最高，绝不被 capExposure.direct 或场景提升突破
  assert.equal(resolveCapExposure(s, 'map'), 'off');
  assert.equal(capEnabled(s, 'map'), false);
  assert.equal(resolveCapExposure(s, 'pet'), 'direct');
  assert.equal(resolveCapExposure(s, 'web'), 'cap');
  assert.equal(resolveCapExposure(s, 'ledger'), 'cap'); // 低频默认 cap
  assert.equal(resolveCapExposure(s, 'interactive'), 'direct'); // 高频默认 direct

  // 场景自动临时提升
  assert.equal(resolveCapExposure(DEFAULT_SETTINGS, 'computer', { workMode: 'general' }), 'cap');
  assert.equal(resolveCapExposure(DEFAULT_SETTINGS, 'computer', { workMode: 'computer' }), 'direct');
  assert.equal(resolveCapExposure(DEFAULT_SETTINGS, 'study', { studyActive: false }), 'cap');
  assert.equal(resolveCapExposure(DEFAULT_SETTINGS, 'study', { studyActive: true }), 'direct');
  // off 禁令下场景不得突破
  const studyOff = normalizeSettings({ capExposure: { study: 'off' } });
  assert.equal(resolveCapExposure(studyOff, 'study', { studyActive: true }), 'off');
  assert.equal(capEnabled(studyOff, 'study'), false);

  // compact 模式仅保留超轻核心（web/time）直出
  const compact = normalizeSettings({ promptMode: 'compact' });
  assert.equal(resolveCapExposure(compact, 'web'), 'direct');
  assert.equal(resolveCapExposure(compact, 'time'), 'direct');
  assert.equal(resolveCapExposure(compact, 'html_preview'), 'cap');
  assert.equal(resolveCapExposure(compact, 'interactive'), 'cap');
});

test('AppController 常驻工具体积大幅削减：full 模式 <15KB，compact <4KB，且支持三态动态切换与外部插件', async () => {
  installNodeGlobals();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 404 });
  const ctrl = new AppController();
  try {
    await ctrl.init(new MemoryRepo(), memKv());

    const fullTools = ctrl.activeTools(true, true, 'general');
    const fullChars = JSON.stringify(fullTools.map(toToolSpec)).length;
    assert.ok(fullTools.some((t) => t.name === CAP_HELP_TOOL_NAME), 'full 模式应包含 cap_help');
    assert.ok(fullTools.some((t) => t.name === CAP_CALL_TOOL_NAME), 'full 模式应包含 cap_call');
    assert.ok(!fullTools.some((t) => t.name === 'pet_character'), '低频 pet 默认应折叠进 cap');
    assert.ok(fullChars < 15_000, `常驻工具 Schema 应远小于 15KB（原 69KB），实际 ${fullChars}`);

    // 手动把 pet 切为 direct，立即出现在直出列表
    ctrl.setCapExposure('pet', 'direct');
    const withPet = ctrl.activeTools(true, true, 'general');
    assert.ok(withPet.some((t) => t.name === 'pet_character'), '用户将 pet 设为直出后应直接出现在 tools[]');

    // 手动把 web 切为 cap，移出直出列表但仍可经 cap 调用
    ctrl.setCapExposure('web', 'cap');
    const withoutWeb = ctrl.activeTools(true, true, 'general');
    assert.ok(!withoutWeb.some((t) => t.name === 'web_search'), '将 web 设为按需后不再占直出槽位');

    // compact 模式大幅瘦身
    ctrl.updateSettings({ promptMode: 'compact' });
    const compactTools = ctrl.activeTools(true, true, 'general');
    const compactChars = JSON.stringify(compactTools.map(toToolSpec)).length;
    assert.ok(compactChars < 4_000, `compact 模式工具应 <4KB，实际 ${compactChars}`);

    // bare 模式零工具
    ctrl.updateSettings({ promptMode: 'bare' });
    assert.equal(ctrl.activeTools(true, true, 'general').length, 0);
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});

test('cap_help 渐进披露：无参仅返轻目录、按 cap 返 Skill+参数摘要、按 tool 返完整 Schema、关闭能力不露出', async () => {
  const sampleCaps = [
    {
      id: 'pet',
      title: '桌宠工坊',
      desc: '骨骼、部位与动作帧定制',
      tools: [
        {
          name: 'pet_character',
          label: '桌宠角色',
          description: '查看或新建桌宠角色',
          parameters: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['list', 'create'], description: '动作类型' },
              name: { type: 'string', description: '角色名称' },
            },
            required: ['action'],
          },
          capability: 'pet',
          run: async () => 'ok',
        },
      ],
      status: async () => ({ available: true, detail: 'ok' }),
    },
    {
      id: 'map',
      title: '地图与出行',
      desc: '路线与天气',
      tools: [
        {
          name: 'map_route',
          label: '查路线',
          description: '规划路线',
          parameters: {
            type: 'object',
            properties: { from: { type: 'string' }, to: { type: 'string' } },
            required: ['from', 'to'],
          },
          capability: 'map',
          run: async () => 'route-ok',
        },
      ],
      status: async () => ({ available: true, detail: 'ok' }),
    },
  ];

  const settings = normalizeSettings({ capExposure: { map: 'off' } });
  const ctx = {
    caps: sampleCaps,
    capStatus: { pet: { available: true, detail: 'ok' }, map: { available: true, detail: 'ok' } },
    settings,
    vision: true,
    toolsAllowed: true,
    workMode: 'general',
  };

  const tools = buildActiveModelTools(ctx);
  const capHelp = tools.find((t) => t.name === CAP_HELP_TOOL_NAME);
  assert.ok(capHelp);

  // 1) 无参仅返回轻量目录，不倾倒 JSON Schema，且不含已关闭的 map
  const idx = await capHelp.run({});
  assert.ok(String(idx).includes('pet（桌宠工坊）'));
  assert.ok(!String(idx).includes('完整 JSON Schema'));
  assert.ok(!String(idx).includes('map_route'), '已关闭的 map 不应出现在目录中');

  // 2) 查 cap 返回对应 Skill + 精简参数定义
  const petHelp = await capHelp.run({ cap: 'pet' });
  assert.ok(String(petHelp).includes(CAP_SKILLS.pet.split('\n')[0]));
  assert.ok(String(petHelp).includes('pet_character'));
  assert.ok(String(petHelp).includes('枚举[list|create]'));

  // 3) 查单工具返回完整 JSON Schema
  const toolHelp = await capHelp.run({ tool: 'pet_character' });
  assert.ok(String(toolHelp).includes('完整 JSON Schema:'));
  assert.ok(String(toolHelp).includes('"required":["action"]'));

  // 4) 查已关闭能力给出明确提示
  const closedHelp = await capHelp.run({ cap: 'map' });
  assert.ok(String(closedHelp).includes('已在设置中关闭'));

  // 5) 目录提示词与估算函数正常
  const dirPrompt = buildCapDirectoryPrompt(ctx);
  assert.ok(dirPrompt.includes('cap_help') && dirPrompt.includes('cap_call'));
  assert.ok(estimateCapSchemaCost(sampleCaps[0]).tokens > 0);

  // 6) 多关键词 query：按词切分、任一词命中即匹配（模型常把「bash 终端 命令」拼成一句 query，整串匹配会全落空）
  const multiHit = await capHelp.run({ query: '桌宠 定制' });
  assert.ok(String(multiHit).includes('pet_character'), '多词 query 任一词命中就应返回工具');
  const noneHit = await capHelp.run({ query: '不存在的词汇' });
  assert.ok(String(noneHit).includes('未搜索到'), '全部词都不命中才提示未搜索到');
});

test('cap_call 经 loop.ts 原生解包：审批门不绕过、串并行保真、Trace 身份穿透、缺失参数自愈', async () => {
  const execLog = [];
  let inFlightRead = 0;
  let maxConcurrentRead = 0;

  const caps = [
    {
      id: 'demo_ops',
      title: '演示能力',
      desc: '含只读与高危变更工具',
      tools: [
        {
          name: 'demo_read',
          label: '只读查询',
          description: '只读工具',
          parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
          capability: 'demo_ops',
          risk: 'read',
          run: async (args) => {
            inFlightRead += 1;
            maxConcurrentRead = Math.max(maxConcurrentRead, inFlightRead);
            await new Promise((r) => setTimeout(r, 25));
            inFlightRead -= 1;
            execLog.push(`read:${args.key}`);
            return `val:${args.key}`;
          },
        },
        {
          name: 'demo_mutate',
          label: '高危修改',
          description: '需要审批的变更工具',
          parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
          capability: 'demo_ops',
          mutating: true,
          risk: 'config',
          run: async (args) => {
            execLog.push(`mutate:${args.target}`);
            return `mutated:${args.target}`;
          },
        },
      ],
      status: async () => ({ available: true, detail: 'ok' }),
    },
    {
      id: 'disabled_cap',
      title: '已关闭能力',
      desc: '测试门禁',
      tools: [
        {
          name: 'secret_tool',
          label: '秘密',
          description: '',
          parameters: { type: 'object', properties: {} },
          capability: 'disabled_cap',
          run: async () => 'should-not-run',
        },
      ],
      status: async () => ({ available: true, detail: 'ok' }),
    },
  ];

  const settings = normalizeSettings({ capExposure: { demo_ops: 'cap', disabled_cap: 'off' } });
  const routerCtx = {
    caps,
    capStatus: { demo_ops: { available: true, detail: 'ok' }, disabled_cap: { available: true, detail: 'ok' } },
    settings,
    vision: true,
    toolsAllowed: true,
    workMode: 'general',
  };
  const modelTools = buildActiveModelTools(routerCtx);
  const approvalSeen = [];

  let round = 0;
  const res = await runAgentLoop({
    tools: modelTools,
    messages: [{ role: 'user', content: '执行测试' }],
    signal: new AbortController().signal,
    resolveToolCall: (call) => resolveCapToolCall(call, routerCtx),
    config: {
      needsApproval: (tool) => tool.risk === 'config',
    },
    hooks: {
      approve: async (trace, tool) => {
        approvalSeen.push({ traceName: trace.name, toolName: tool.name, risk: tool.risk });
        return false; // 拒绝高危变更
      },
    },
    model: async (msgs) => {
      round += 1;
      if (round === 1) {
        return {
          text: '',
          reasoning: '',
          finishReason: 'tool_calls',
          toolCalls: [
            // 两条只读 cap_call（应并发执行）
            { id: 'c1', name: CAP_CALL_TOOL_NAME, argsText: JSON.stringify({ tool: 'demo_read', args: { key: 'A' } }) },
            { id: 'c2', name: CAP_CALL_TOOL_NAME, argsText: JSON.stringify({ tool: 'demo_read', args: '{"key":"B"}' }) }, // 容错字符串化 args
            // 一条需审批的高危变更（必须触发 approve 并被拒绝）
            { id: 'c3', name: CAP_CALL_TOOL_NAME, argsText: JSON.stringify({ tool: 'demo_mutate', args: { target: 'sys' } }) },
            // 一条已关闭能力（必须拦截）
            { id: 'c4', name: CAP_CALL_TOOL_NAME, argsText: JSON.stringify({ tool: 'secret_tool', args: {} }) },
            // 一条缺失必填参数（必须自愈附带 Schema）
            { id: 'c5', name: CAP_CALL_TOOL_NAME, argsText: JSON.stringify({ tool: 'demo_read', args: {} }) },
          ],
        };
      }
      const toolMsgs = msgs.filter((m) => m.role === 'tool').map((m) => String(m.content));
      assert.ok(toolMsgs.some((t) => t.includes('val:A')));
      assert.ok(toolMsgs.some((t) => t.includes('val:B')));
      assert.ok(toolMsgs.some((t) => t.includes('用户拒绝了这次操作')));
      assert.ok(toolMsgs.some((t) => t.includes('已在设置中关闭')));
      assert.ok(toolMsgs.some((t) => t.includes('缺少必填参数：key') && t.includes('demo_read')));
      return { text: '全部验证完成', reasoning: '', finishReason: 'stop', toolCalls: [] };
    },
  });

  assert.equal(res.stopped, 'done');
  assert.equal(res.text, '全部验证完成');
  assert.equal(maxConcurrentRead, 2, '多条只读 cap_call 应并行执行');
  assert.deepEqual(approvalSeen, [{ traceName: 'demo_mutate', toolName: 'demo_mutate', risk: 'config' }], '审批门应拿到解包后的真实工具与风险级别');
  assert.ok(!execLog.some((x) => x.startsWith('mutate:')), '被拒绝的变更工具绝不可执行');
  // Trace 身份穿透验证
  const traceNames = res.tools.map((t) => t.name);
  assert.ok(traceNames.includes('demo_read') && traceNames.includes('demo_mutate') && !traceNames.includes(CAP_CALL_TOOL_NAME));
});

test('传输层修复：SSE 收到 [DONE] / message_stop 即使底层流不 EOF 也立即返回并释放', async () => {
  const enc = new TextEncoder();

  // 1) OpenAI: 发完 [DONE] 后故意永不 close，验证不会挂死且立刻 cancel
  let openaiCancelled = false;
  const openaiRes = await chatOpenai(
    { baseUrl: 'https://mock.local/v1', model: 'm1' },
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              enc.encode(
                'data: {"choices":[{"delta":{"thinking":"先分析一下"}}]}\n\n' +
                  'data: {"choices":[{"delta":{"reasoning_details":[{"text":"再核对细节"}]}}]}\n\n' +
                  'data: {"choices":[{"delta":{"content":"最终回答"},"finish_reason":"stop"}]}\n\n' +
                  'data: [DONE]\n\n',
              ),
            );
            // 故意不 close()，模拟不主动断链的代理
          },
          cancel() {
            openaiCancelled = true;
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    [{ role: 'user', content: 'hi' }],
    { idleTimeoutMs: 5000 },
  );
  assert.equal(openaiRes.text, '最终回答');
  assert.equal(openaiRes.reasoning, '先分析一下再核对细节');
  assert.equal(openaiCancelled, true, '收到 [DONE] 后应主动 cancel 释放底层连接');

  // 2) Anthropic: 发完 message_stop 后故意永不 close
  let anthCancelled = false;
  const anthRes = await chatAnthropic(
    { baseUrl: 'https://mock.local', model: 'claude-sonnet-4' },
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              enc.encode(
                'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"想一想"}}\n\n' +
                  'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"好了"}}\n\n' +
                  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
                  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
              ),
            );
          },
          cancel() {
            anthCancelled = true;
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    [{ role: 'user', content: 'hi' }],
    { idleTimeoutMs: 5000 },
  );
  assert.equal(anthRes.text, '好了');
  assert.equal(anthRes.reasoning, '想一想');
  assert.equal(anthCancelled, true, '收到 message_stop 后应主动 cancel 释放底层连接');
});

test('传输层修复：流空闲看门狗打破半开死链，且 thinking:disabled 400 自动降级 reasoning_effort:none', async () => {
  // 1) 空闲看门狗
  await assert.rejects(
    () =>
      chatOpenai(
        { baseUrl: 'https://mock.local/v1', model: 'm1' },
        async () =>
          new Response(
            new ReadableStream({
              start() {
                // 永远不发任何数据，模拟移动网半开死链
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        [{ role: 'user', content: 'hi' }],
        { idleTimeoutMs: 60 },
      ),
    /无任何数据/,
  );

  // 2) extractReasoningText 单元测试
  assert.equal(extractReasoningText({ thinking: 'A' }), 'A');
  assert.equal(extractReasoningText({ reasoning_text: 'B' }), 'B');
  assert.equal(extractReasoningText({ reasoning_details: [{ summary: 'C' }, { text: 'D' }] }), 'CD');

  // 3) thinking:{type:'disabled'} 400 后优先降级为 reasoning_effort:'none'
  const sentPayloads = [];
  const res = await chatOpenai(
    { baseUrl: 'https://mock.local/v1', model: 'compat-reasoner', extraBody: { thinking: { type: 'disabled' } } },
    async (req) => {
      const body = JSON.parse(req.body);
      sentPayloads.push(body);
      if (sentPayloads.length === 1) {
        return new Response('invalid field: thinking is not supported', { status: 400 });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
    [{ role: 'user', content: 'hi' }],
  );
  assert.equal(res.text, 'OK');
  assert.equal(sentPayloads.length, 2);
  assert.equal('thinking' in sentPayloads[1], false);
  assert.equal(sentPayloads[1].reasoning_effort, 'none');
});

test('端到端闭环：AppController.send 经 cap_help + cap_call 调用按需能力（含外部插件）', async () => {
  installNodeGlobals();
  const repo = new MemoryRepo();
  const doc = createSession('Cap 总线闭环测试');
  await repo.put(doc);

  let llmRound = 0;
  const capturedToolNames = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/~native/')) return new Response('nope', { status: 404 });
    if (u.includes('example.test/rate')) {
      return new Response(JSON.stringify({ rate: 7.25 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    llmRound += 1;
    if (llmRound === 1) {
      capturedToolNames.push(...(body.tools ?? []).map((t) => t.function.name));
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call_help_1',
                    type: 'function',
                    function: { name: CAP_HELP_TOOL_NAME, arguments: JSON.stringify({ cap: 'rate' }) },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (llmRound === 2) {
      const helpResp = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_help_1');
      assert.ok(helpResp && String(helpResp.content).includes('rate__query'), 'cap_help 应返回插件工具名');
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call_cap_2',
                    type: 'function',
                    function: { name: CAP_CALL_TOOL_NAME, arguments: JSON.stringify({ tool: 'rate__query', args: { pair: 'USDCNY' } }) },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    const callResp = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_cap_2');
    assert.ok(callResp && String(callResp.content).includes('7.25'), 'cap_call 应成功执行外部插件工具');
    return new Response(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '当前汇率 7.25' } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const ctrl = new AppController();
  try {
    await ctrl.init(repo, memKv());
    ctrl.updateSettings({
      providers: [{ id: 'p1', name: 'Test', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'gpt-4o' }],
      activeProvider: 'p1',
    });
    const inst = ctrl.installPlugin({
      id: 'rate',
      name: '汇率插件',
      version: '1.0.0',
      tools: [
        {
          name: 'query',
          label: '查汇率',
          description: '查询汇率',
          parameters: { type: 'object', properties: { pair: { type: 'string' } }, required: ['pair'] },
          http: { url: 'https://example.test/rate?p={pair}', method: 'GET' },
        },
      ],
    });
    assert.equal(inst.ok, true);
    await ctrl.selectSession(doc.id);

    await ctrl.send('查一下 USDCNY 汇率');
    assert.ok(!capturedToolNames.includes('rate__query'), '新装插件默认按需 Cap，不占常驻 tools[]');
    assert.ok(capturedToolNames.includes(CAP_HELP_TOOL_NAME) && capturedToolNames.includes(CAP_CALL_TOOL_NAME));

    const saved = await repo.get(doc.id);
    const lastAsst = [...saved.messages].reverse().find((m) => m.role === 'assistant');
    assert.equal(lastAsst?.content, '当前汇率 7.25');
    assert.ok(lastAsst?.tools?.some((t) => t.name === 'rate__query' && t.status === 'done'), 'Trace 应穿透记录真实插件工具名');
  } finally {
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});
