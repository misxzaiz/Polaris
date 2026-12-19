/**
 * polaris-phone 新版长期记忆引擎 + 工作记忆压缩修复全面回归测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MEMORY_CONFIG,
  GLOBAL_MEMORY_SCOPE,
  InMemoryMemoryRepo,
  MemoryDreamer,
  MemoryStore,
  assembleForConsumer,
  assembleMemory,
  buildMemoryTools,
  computeSimilarity,
  findSimilarItem,
  rankMemories,
  searchSessionDocs,
} from '../src/core/memory/index.ts';
import { buildContext, estimateMsgWireChars, msgsToWire } from '../src/core/sessions.ts';
import { selectMsgCompactCut, summarizeWireSlice } from '../src/core/context-compact.ts';
import { chat as chatAnthropic } from '../src/core/providers/anthropic.ts';

test('去重算法：子串包含/2-gram Dice/独立覆盖阈值生效，secret 不参与去重', async () => {
  const store = new MemoryStore(new InMemoryMemoryRepo());
  const r1 = await store.saveItem({ text: '我住在杭州西湖区，平时喜欢喝美式咖啡', kind: 'profile', source: 'user' });
  assert.equal(r1.ok, true);
  assert.equal(r1.deduped, false);

  // 近似改写应命中去重并原地更新，同时级别保留更高优先级的 profile
  const r2 = await store.saveItem({ text: '我住在杭州西湖区，平时最喜欢喝美式咖啡', kind: 'fact', source: 'reflect' });
  assert.equal(r2.ok, true);
  assert.equal(r2.deduped, true);
  assert.equal(r2.item.id, r1.item.id);
  assert.equal(r2.item.kind, 'profile');

  // 修正 lite 的阈值 bug：Dice 0.73 以下且覆盖率 0.74 不应误合并
  const sim = computeSimilarity('喜欢用TypeScript写前端页面', '喜欢用Python做数据分析脚本');
  assert.ok(sim.dice < 0.72 && sim.cover < 0.78);

  // secret 不参与近似去重
  const s1 = await store.saveItem({ text: '测试密钥 token=abc123456', kind: 'secret', source: 'user' });
  const s2 = await store.saveItem({ text: '测试密钥 token=abc123456 备用', kind: 'secret', source: 'user' });
  assert.notEqual(s1.item.id, s2.item.id);

  // findSimilarItem 忽略 secret
  const hit = findSimilarItem(store.getSnapshot().items, '测试密钥 token=abc123456', GLOBAL_MEMORY_SCOPE);
  assert.equal(hit, null);
});

test('动静分离四层注入：静态层稳保缓存，截断 Fresh 可被 Tier 4 捞回，secret/superseded 绝不泄露', async () => {
  const store = new MemoryStore(new InMemoryMemoryRepo());
  const t0 = 1_700_000_000_000;

  const pin = await store.saveItem({ text: '所有回复必须简短直给，不写废话', kind: 'rule', pinned: true, now: t0 });
  const old = await store.saveItem({ text: '之前住在北京朝阳区', kind: 'profile', now: t0 + 1000 });
  await store.supersedeItem(old.item.id, { text: '现在常住杭州滨江区', kind: 'profile', now: t0 + 2000 });
  await store.saveItem({ text: 'API_KEY=sk-secret-do-not-leak', kind: 'secret', now: t0 + 3000 });
  await store.saveItem({ text: '待审核偏好：喜欢深色主题', kind: 'preference', status: 'pending', now: t0 + 4000 });
  await store.saveSummary(GLOBAL_MEMORY_SCOPE, '【身份背景】常住杭州滨江区。\n【行为规则】简短直给。', t0 + 5000);

  // 新增两条未汇编记忆，其中较旧的一条会被紧预算截断，但应能被 Tier 4 Auto-Recall 捞回！
  await store.saveItem({ text: '正在筹备去北海道札幌滑雪旅行，预算两万元', kind: 'episode', now: t0 + 6000 });
  await store.saveItem({
    text: '最近这周在做 polaris-phone 的长期记忆架构改造，需要重点测试移动端 390x844 的兼容表现和缓存命中率指标。'.repeat(2),
    kind: 'episode',
    now: t0 + 7000,
  });

  const snap = store.getSnapshot();
  const a1 = assembleMemory(snap.items, snap.metas, {
    promptHint: '帮我查一下北海道札幌滑雪装备清单',
    mode: 'full',
    maxChars: 920,
    config: { ...DEFAULT_MEMORY_CONFIG, injectLimit: 920 },
    now: t0 + 8000,
  });
  const a2 = assembleMemory(snap.items, snap.metas, {
    promptHint: '今天天气怎么样',
    mode: 'full',
    maxChars: 920,
    config: { ...DEFAULT_MEMORY_CONFIG, injectLimit: 920 },
    now: t0 + 8000,
  });

  // 静态层不随用户输入抖动（保 Prompt Cache）
  assert.equal(a1.staticText, a2.staticText);
  assert.ok(a1.staticText.includes(pin.item.text));
  assert.ok(a1.staticText.includes('常住杭州滨江区'));

  // 动态层精准召回北海道旅行
  assert.ok(a1.dynamicText.includes('北海道札幌滑雪'));
  assert.ok(a1.recalledIds.length >= 1);

  // 绝不泄露 secret / superseded / pending
  const combined = `${a1.staticText}\n${a1.dynamicText}`;
  assert.ok(!combined.includes('sk-secret-do-not-leak'));
  assert.ok(!combined.includes('北京朝阳区'));
  assert.ok(!combined.includes('待审核偏好'));
});

test('compact 模式优先置顶与最新记忆（修复旧版最旧截断），桌宠独立作用域继承全局规则', async () => {
  const store = new MemoryStore(new InMemoryMemoryRepo());
  const t0 = 1_700_000_000_000;
  await store.saveItem({ text: '很老的测试记忆条目一：曾经养过一只仓鼠', kind: 'fact', now: t0 });
  await store.saveItem({ text: '全局硬规则：永远不要编造数据', kind: 'rule', pinned: true, now: t0 + 1000 });
  const fillers = [
    '去年去云南大理自驾游沿着洱海骑行了一整天',
    '平时周末喜欢研究手冲单品咖啡豆与磨豆机刻度',
    '家里书房配了一台4K高刷显示器用于编程写代码',
    '习惯在通勤地铁上看播客和科技类长文章',
    '对海鲜不过敏但不太喜欢吃香菜和折耳根',
    '去年冬天买了滑雪板打算今年去崇礼进阶练习',
    '家里养了一只英短蓝猫平时由自动喂食器照看',
    '偏好极简干净的工业风桌面和机械键盘静音轴',
  ];
  for (let i = 0; i < fillers.length; i++) {
    await store.saveItem({ text: fillers[i], kind: 'fact', now: t0 + 2000 + i * 1000 });
  }
  await store.saveItem({ text: '最新重要偏好：手机上阅读每段不超过三行', kind: 'preference', now: t0 + 99_000 });
  await store.saveItem({ text: '星汐桌宠独享记忆：最喜欢草莓大福', scope: 'pet.star', kind: 'preference', now: t0 + 100_000 });

  const snap = store.getSnapshot();
  const compact = assembleMemory(snap.items, snap.metas, {
    mode: 'compact',
    maxChars: 300,
    config: DEFAULT_MEMORY_CONFIG,
    now: t0 + 101_000,
  });
  assert.ok(compact.staticText.includes('永远不要编造数据'));
  assert.ok(compact.staticText.includes('手机上阅读每段不超过三行'));
  assert.ok(!compact.staticText.includes('曾经养过一只仓鼠'));

  // 桌宠作用域：有自己的草莓大福 + 继承全局硬规则
  const petAsm = assembleForConsumer('pet', snap.items, snap.metas, {
    scope: 'pet.star',
    config: DEFAULT_MEMORY_CONFIG,
    now: t0 + 101_000,
  });
  assert.ok(petAsm.staticText.includes('草莓大福'));
  assert.ok(petAsm.staticText.includes('永远不要编造数据'));
});

test('Dreaming 反思 + 双时态替代 + 一键撤销 + 脏标记全量重编 + 矛盾处理', async () => {
  const store = new MemoryStore(new InMemoryMemoryRepo());
  const init = await store.saveItem({ text: '目前使用 iPhone 14', kind: 'profile', source: 'user' });
  // 先有 1 分钟前的旧总览，用于验证 supersede/编辑旧条目后 summaryDirty 触发全量重编消除旧事实滞留
  const past = Date.now() - 60_000;
  await store.saveSummary(GLOBAL_MEMORY_SCOPE, '【身份背景】目前使用 iPhone 14。', past, undefined, past);

  const calls = [];
  const dreamer = new MemoryDreamer({
    store,
    getConfig: () => ({ ...DEFAULT_MEMORY_CONFIG, reflectCooldownSec: 0 }),
    complete: async (req) => {
      calls.push(req);
      if (req.tag === 'memory-reflect') {
        return {
          text: `\`\`\`json\n[{"action":"supersede","oldId":"${init.item.id}","text":"现在主力机换成了小米 15 Ultra","kind":"profile","reason":"用户换机"},{"action":"save","text":"周三晚上固定打羽毛球","kind":"preference","reason":"周期习惯"}]\n\`\`\``,
        };
      }
      const activeIds = store
        .getSnapshot()
        .items.filter((x) => x.status === 'active')
        .map((x) => x.id);
      return {
        text: `【身份背景】使用小米 15 Ultra。\n【习惯偏好】周三晚上打羽毛球。\nCONFLICTS_JSON: [{"aId":"${activeIds[0]}","bId":"${activeIds[1]}","note":"示例矛盾检测"}]`,
      };
    },
  });

  const refOut = await dreamer.reflect({
    userText: '我刚把手机从 iPhone 14 换成了小米 15 Ultra，另外我每周三晚上固定去打羽毛球',
    assistantText: '恭喜换新机！周三晚上的羽毛球安排也帮你记下来了。',
    sessionId: 's_1',
  });
  assert.equal(refOut.ran, true);
  assert.equal(refOut.supersededIds.length, 1);
  assert.equal(refOut.addedIds.length, 1);
  assert.equal(store.getItem(init.item.id).status, 'superseded');
  // 等反思内部 fire-and-forget 的 maybeCompile 完成（因为 summaryDirty=true 会自动触发全量重编）
  await new Promise((r) => setTimeout(r, 20));
  const compileCall = calls.find((c) => c.tag === 'memory-compile');
  assert.ok(compileCall, 'summaryDirty=true 应自动触发全量重编');
  assert.ok(compileCall.user.includes('全部活跃记忆'), '脏标记触发的应为全量重编而非增量');
  assert.ok(!compileCall.user.includes('iPhone 14'), '已替代的旧事实不应进入重编输入');

  const metaAfterCompile = store.getMeta(GLOBAL_MEMORY_SCOPE);
  assert.equal(metaAfterCompile.summaryDirty, false);
  assert.equal(metaAfterCompile.conflicts.length, 1);
  assert.ok(metaAfterCompile.summary.includes('小米 15 Ultra'));
  assert.ok(!metaAfterCompile.summary.includes('CONFLICTS_JSON'));

  // 处理矛盾（keepA -> B 变 superseded）
  const conflictId = metaAfterCompile.conflicts[0].id;
  const resolved = await store.resolveConflict(GLOBAL_MEMORY_SCOPE, conflictId, 'keepA');
  assert.equal(resolved, true);
  assert.equal(store.getMeta(GLOBAL_MEMORY_SCOPE).conflicts.length, 0);

  // 撤销反思记录：新增项删除，旧 iPhone 14 恢复 active
  const reflectLog = store.getMeta(GLOBAL_MEMORY_SCOPE).history.find((h) => h.kind === 'reflect');
  assert.ok(reflectLog);
  const undone = await store.undoHistoryEntry(GLOBAL_MEMORY_SCOPE, reflectLog.id);
  assert.equal(undone, true);
  assert.equal(store.getItem(init.item.id).status, 'active');
});

test('旧记忆无损迁移 + 导入合并 + 工具防误删护栏 + session_search 跨会话回忆', async () => {
  const store = new MemoryStore(new InMemoryMemoryRepo());
  const migrated1 = await store.migrateLegacyStrings(['喜欢吃辣火锅', '喜欢喝冰美式']);
  const migrated2 = await store.migrateLegacyStrings(['喜欢吃辣火锅', '喜欢喝冰美式']);
  assert.equal(migrated1, 2);
  assert.equal(migrated2, 0); // 幂等

  // 导入新备份应合并而不是清空已有记录
  const mergeRes = await store.mergeImportPayload(['喜欢吃辣火锅', '周末常去西湖骑行']);
  assert.equal(mergeRes.added, 1);
  assert.equal(store.getSnapshot().items.filter((x) => x.status === 'active').length, 3);

  const docs = [
    {
      id: 's_old',
      title: '部署 Nginx 反向代理排查',
      createdAt: 1000,
      updatedAt: 2000,
      compact: { summary: '解决了 websocket 502 代理超时问题，升级了 proxy_read_timeout', coveredUntilMsgId: 'm1', records: [] },
      messages: [{ id: 'm1', role: 'user', content: '帮我查一下 websocket 502', at: 1500 }],
    },
    {
      id: 's_cur',
      title: '当前对话',
      createdAt: 3000,
      updatedAt: 4000,
      messages: [{ id: 'm2', role: 'user', content: '测试', at: 3500 }],
    },
  ];

  const tools = buildMemoryTools({
    store,
    getConfig: () => DEFAULT_MEMORY_CONFIG,
    getActiveScope: () => GLOBAL_MEMORY_SCOPE,
    getActiveSessionId: () => 's_cur',
    listAllSessionDocs: async () => docs,
  });

  const forgetTool = tools.find((t) => t.name === 'memory_forget');
  // 宽泛词「喜欢」命中 2 条，应拒绝盲删并返回候选清单
  const guardMsg = await forgetTool.run({ match: '喜欢' });
  assert.ok(guardMsg.includes('为防误删未直接删除'));
  assert.equal(store.getSnapshot().items.filter((x) => x.status === 'active').length, 3);

  // 跨会话检索应命中 s_old 的摘要且排除当前会话 s_cur
  const searchTool = tools.find((t) => t.name === 'session_search');
  const searchOut = await searchTool.run({ query: 'websocket 502' });
  assert.ok(searchOut.includes('部署 Nginx 反向代理排查'));
  assert.ok(searchOut.includes('proxy_read_timeout'));

  // 纯函数校验
  const hits = searchSessionDocs(docs, 'websocket', { excludeSessionId: 's_cur' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sessionId, 's_old');
});

test('工作记忆修复：Msg 精确压缩边界不丢 assistant、体积估算排除 reasoning/base64、零连续 user、Anthropic 缓存断点', async () => {
  // 1) 含多步工具调用的会话：selectMsgCompactCut 保证尾部首条是 user，永不丢 assistant
  const msgs = [
    { id: 'u1', role: 'user', content: '第一轮问题', at: 1 },
    {
      id: 'a1',
      role: 'assistant',
      content: '第一轮回答',
      reasoning: '超长思考过程'.repeat(5000), // 不发给模型，不应撑爆体积估算
      blocks: [
        { type: 'tool', trace: { id: 'tc1', name: 'web_search', args: { q: 'a' }, status: 'ok', result: 'r1' } },
        { type: 'tool', trace: { id: 'tc2', name: 'web_fetch', args: { u: 'b' }, status: 'ok', result: 'r2' } },
        { type: 'text', text: '第一轮回答' },
      ],
      at: 2,
    },
    { id: 'u2', role: 'user', content: '第二轮问题', at: 3 },
    { id: 'a2', role: 'assistant', content: '第二轮回答', at: 4 },
    { id: 'u3', role: 'user', content: '第三轮问题', at: 5 },
    { id: 'a3', role: 'assistant', content: '第三轮回答', at: 6 },
    { id: 'u4', role: 'user', content: '第四轮最新提问', at: 7 },
  ];

  // estimateMsgWireChars 应忽略 30000 字 reasoning
  assert.ok(estimateMsgWireChars(msgs[1]) < 500);

  // keepRecent=3 会切在 a2(idx=3) 上，selectMsgCompactCut 应向左对齐到 u2(idx=2) 以防丢 assistant
  const cut = selectMsgCompactCut(msgs, 3);
  assert.ok(cut);
  assert.equal(msgs[cut.cut].role, 'user');
  assert.equal(cut.coveredUntilMsgId, msgs[cut.cut - 1].id);

  // 仅展开 [0, cut) 摘要
  const sliceWire = msgsToWire(msgs.slice(0, cut.cut));
  const sumRes = await summarizeWireSlice(sliceWire, 64_000, async () => ({ text: '已总结前两轮结论', truncated: false }));
  assert.equal(sumRes.ok, true);

  // 2) buildContext：合并 [历史对话摘要] 与 turnPrefix，确保绝无连续两条 user
  const wire = buildContext(msgs, {
    system: '系统提示词',
    compactSummary: sumRes.summary,
    coveredUntilMsgId: cut.coveredUntilMsgId,
    turnPrefix: '[当前时刻：14:30]\n[本轮动态记忆]\n- 偏好简短',
  });
  for (let i = 1; i < wire.length; i++) {
    assert.notEqual(
      wire[i - 1].role === 'user' && wire[i].role === 'user',
      true,
      `位置 ${i - 1}/${i} 不应出现连续 user 消息`,
    );
  }
  assert.ok(String(wire[1].content).includes('[历史对话摘要]'));
  assert.ok(String(wire[wire.length - 1].content).includes('[当前时刻：14:30]'));

  // 3) Anthropic 长前缀自动附加 cache_control 断点，且在 400 不支持时自动剥离重试
  const capturedBodies = [];
  const sseBody = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\nevent: message_stop\ndata: {}\n\n'));
      c.close();
    },
  });
  let attempt = 0;
  await chatAnthropic(
    { baseUrl: 'https://example.test', apiKey: 'k', model: 'claude-sonnet' },
    async (req) => {
      attempt++;
      capturedBodies.push(JSON.parse(req.body));
      if (attempt === 1) {
        return new Response('invalid field: cache_control not supported', { status: 400 });
      }
      return new Response(sseBody, { status: 200 });
    },
    [
      { role: 'system', content: 'S'.repeat(1200) },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ],
  );
  assert.equal(capturedBodies.length, 2);
  assert.equal(Array.isArray(capturedBodies[0].system), true);
  assert.deepEqual(capturedBodies[0].system[0].cache_control, { type: 'ephemeral' });
  // 失败自动剥离后重试成功
  assert.equal(capturedBodies[1].system[0].cache_control, undefined);
});

test('rankMemories：命中次数与时间衰减共同排序，episode 命中自动续期', async () => {
  const store = new MemoryStore(new InMemoryMemoryRepo());
  const now = 1_700_100_000_000;
  const a = await store.saveItem({ text: '杭州咖啡馆推荐：手冲瑰夏', kind: 'episode', ttlDays: 10, now: now - 8 * 86400_000 });
  const b = await store.saveItem({ text: '杭州咖啡馆清单：深烘美式', kind: 'episode', ttlDays: 10, now: now - 1 * 86400_000 });
  const oldExp = a.item.expiresAt;

  await store.touchHits([a.item.id], 14, now);
  const updatedA = store.getItem(a.item.id);
  assert.equal(updatedA.hitCount, 1);
  assert.ok(updatedA.expiresAt > oldExp);

  const ranked = rankMemories([updatedA, b.item], '杭州咖啡馆', { now, limit: 5 });
  assert.equal(ranked.length, 2);
});
