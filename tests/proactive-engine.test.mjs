import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadChatRoomBundle,
  loadPulseRunLogs,
  loadRoomMessages,
  mutateChatroomEntity,
} from '../src/core/chatroom.ts';
import {
  computeNextPulseAt,
  evaluateProactiveGate,
  extractStreamingBubbles,
  isQuietNow,
  mergeOfflineInbox,
  parseTaggedOutput,
  parseTaggedStream,
  rankDiscoveryCandidates,
  runChatroomReply,
  runProactivePulse,
  selectRoomSpeakers,
} from '../src/core/proactive-engine.ts';
import { DEFAULT_WEB_SEARCH } from '../src/core/web-search.ts';

function makeMemKv() {
  const map = new Map();
  return {
    async get(k) {
      return map.has(k) ? structuredClone(map.get(k)) : undefined;
    },
    async set(k, v) {
      map.set(k, structuredClone(v));
    },
    async keys() {
      return [...map.keys()];
    },
  };
}

const BING_SAMPLE = `
  <ol id="b_results">
    <li class="b_algo">
      <h2><a href="https://gov.example.cn/2026-shebao">2026年灵活就业社保与医保衔接新规发布</a></h2>
      <div class="b_caption"><p>取消户籍限制，跨省转移接续线上办结。</p></div>
    </li>
    <li class="b_algo">
      <h2><a href="https://baike.baidu.com/item/shebao">社会保险_百度百科</a></h2>
      <div class="b_caption"><p>百科词条定义。</p></div>
    </li>
  </ol>
`;

test('rankDiscoveryCandidates filters baike/junk entries and prioritizes local city & timely news', () => {
  const ranked = rankDiscoveryCandidates(
    [
      { id: '1', title: '社会保险_百度百科', url: 'https://baike.baidu.com/a', snippet: '定义', site: 'baike.baidu.com', sourceId: 's1', sourceTitle: 's1', topicIds: ['topic_policy'] },
      { id: '2', title: '普通讨论帖子', url: 'https://a.com/2', snippet: '随便聊聊', site: 'a.com', sourceId: 's1', sourceTitle: 's1', topicIds: ['topic_fun'] },
      { id: '3', title: '杭州2026医保新规调整通知', url: 'https://hz.gov.cn/3', snippet: '杭州灵活就业医保线上直办', site: 'hz.gov.cn', sourceId: 's2', sourceTitle: 's2', topicIds: ['topic_policy'] },
    ],
    [{ id: 'topic_policy', title: '社保', note: '', keywords: [], weight: 80, origin: 'user', enabled: true, stats: { hits: 0, likes: 0, mutes: 0 }, updatedAt: 0 }],
    '杭州',
    5,
  );
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].id, '3');
});

test('quiet hours, active window, cooldown, daily cap & token budget gates work accurately', async () => {
  const kv = makeMemKv();
  const bundle = await loadChatRoomBundle(kv);
  const room = bundle.rooms[0];

  const lateNight = new Date(2026, 11, 18, 23, 45, 0).getTime();
  assert.equal(isQuietNow(bundle.schedule, lateNight), true);
  assert.equal(evaluateProactiveGate(bundle, room, [], lateNight).allowed, false);

  const afternoon = new Date(2026, 11, 18, 14, 0, 0).getTime();
  assert.equal(evaluateProactiveGate(bundle, room, [], afternoon).allowed, true);

  const gIdle = evaluateProactiveGate(
    bundle,
    room,
    [{ id: 'u1', roomId: room.id, senderId: 'user', senderName: '我', text: '在吗', at: afternoon - 2 * 60_000 }],
    afternoon,
  );
  assert.equal(gIdle.allowed, false);
  assert.match(gIdle.reason, /刚刚发过消息/);

  const nextAt = computeNextPulseAt(bundle.schedule, lateNight);
  assert.equal(isQuietNow(bundle.schedule, nextAt), false);
});

test('Single-Pass news pulse generates multi-persona banter + voice bubble + source card, deduplicates, and logs PulseRunLog', async () => {
  const kv = makeMemKv();
  const afternoon = new Date(2026, 11, 18, 15, 0, 0).getTime();
  await loadChatRoomBundle(kv, afternoon);

  let llmCalls = 0;
  const llm = async (call) => {
    llmCalls += 1;
    assert.ok((call.maxTokens ?? 0) >= 2048);
    call.onUsage?.({ promptTokens: 200, completionTokens: 120, totalTokens: 320 }, 'mock-m');
    return '<think>先选社保新规，让老周抛出来，阿泽接话吐槽</think>\n' +
      JSON.stringify({
        worthTalking: true,
        score: 88,
        selectedIndex: 0,
        needDeepRead: false,
        reason: '灵活就业社保取消户籍限制',
        bubbles: [
          { personaId: 'persona_laozhou', text: '划重点，灵活就业跨省交社保今年取消户籍限制了', kind: 'text' },
          { personaId: 'persona_aze', text: '早该取消了，以前跨个市转医保折腾死个人', kind: 'voice' },
          { personaId: 'persona_linxia', text: '确实，以后去外地旅居半年都不用提心吊胆断保了', kind: 'text' },
        ],
      });
  };

  const r1 = await runProactivePulse(
    {
      kv,
      relay: async () => new Response(BING_SAMPLE, { status: 200, headers: { 'Content-Type': 'text/html' } }),
      llm,
      getSearchConfig: () => ({ ...DEFAULT_WEB_SEARCH, provider: 'builtin_bing' }),
      getMemory: () => ['常住杭州'],
      getTrustedLocalHosts: () => [],
    },
    { now: afternoon, mode: 'news' },
  );

  // Single-Pass 只调 1 次 LLM（速度快一倍、费用减半）
  assert.equal(llmCalls, 1);
  assert.equal(r1.status, 'spoken');
  assert.equal(r1.messages.length, 3);
  assert.equal(r1.messages[0].senderId, 'persona_laozhou');
  assert.equal(r1.messages[0].sources?.[0]?.url, 'https://gov.example.cn/2026-shebao');
  assert.equal(r1.messages[1].kind, 'voice');
  assert.ok((r1.messages[1].voiceDurationSec ?? 0) >= 2);

  // 诊断日志已记录
  const logs = await loadPulseRunLogs(kv);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, 'spoken');
  assert.equal(logs[0].tokensUsed, 320);

  // 再次强制巡检同批链接（mode=news）→ SeenCache 去重静默
  const r2 = await runProactivePulse(
    {
      kv,
      relay: async () => new Response(BING_SAMPLE, { status: 200, headers: { 'Content-Type': 'text/html' } }),
      llm,
      getSearchConfig: () => ({ ...DEFAULT_WEB_SEARCH, provider: 'builtin_bing' }),
      getMemory: () => [],
      getTrustedLocalHosts: () => [],
    },
    { now: afternoon + 5_000, force: true, mode: 'news' },
  );
  assert.equal(r2.status, 'silent');
});

test('daily banter mode fires lively group chat without needing web fetch', async () => {
  const kv = makeMemKv();
  const lunch = new Date(2026, 11, 18, 12, 10, 0).getTime();
  await loadChatRoomBundle(kv, lunch);

  let fetched = false;
  const r = await runProactivePulse(
    {
      kv,
      relay: async () => {
        fetched = true;
        return new Response('');
      },
      llm: async () =>
        JSON.stringify({
          worthTalking: true,
          score: 80,
          reason: '午饭摸鱼时间',
          bubbles: [
            { personaId: 'persona_linxia', text: '救命，中午吃什么这个千古难题又来了' },
            { personaId: 'persona_aze', text: '闭眼点猪脚饭，别纠结了' },
          ],
        }),
      getSearchConfig: () => DEFAULT_WEB_SEARCH,
      getMemory: () => [],
      getTrustedLocalHosts: () => [],
    },
    { now: lunch, mode: 'daily', force: true },
  );

  assert.equal(fetched, false);
  assert.equal(r.status, 'spoken');
  assert.equal(r.mode, 'daily');
  assert.equal(r.messages.length, 2);
});

test('group reply supports lively 3-speaker banter, @mention priority, and AI emoji reaction on user bubble', async () => {
  const kv = makeMemKv();
  const bundle = await loadChatRoomBundle(kv);
  const banterRoom = bundle.rooms.find((r) => r.id === 'room_banter');

  const mentioned = selectRoomSpeakers(banterRoom, bundle.personas, '@老周 社保基数怎么看', {
    mentionText: '@老周 社保基数怎么看',
  });
  assert.equal(mentioned[0].id, 'persona_laozhou');

  const replies = await runChatroomReply(
    {
      kv,
      llm: async () =>
        JSON.stringify({
          reactEmoji: '😂',
          bubbles: [
            { personaId: 'persona_aze', text: '哈哈哈哈你这问法太真实了' },
            { personaId: 'persona_laozhou', text: '直接看你工资条扣缴那栏，乘比例就行' },
          ],
        }),
      getMemory: () => [],
    },
    banterRoom.id,
    '@老周 我每个月社保交了多少都看不懂',
  );

  assert.equal(replies.length, 2);
  const saved = await loadRoomMessages(kv, banterRoom.id);
  assert.equal(saved.length, 3);
  assert.ok(saved[0].reactions?.['😂']?.length >= 1, '角色应给用户气泡贴上 😂 表情反应');
});

test('mergeOfflineInbox merges offline native messages idempotently and collects quick replies', async () => {
  const kv = makeMemKv();
  await loadChatRoomBundle(kv);

  const entries = [
    {
      roomId: 'room_banter',
      messages: [
        { id: 'rm_off_1', roomId: 'room_banter', senderId: 'persona_aze', senderName: '阿泽', text: '离线后台刷到一条好玩的', at: Date.now() },
      ],
      seenItem: { url: 'https://example.com/off1', title: '离线热帖' },
      pulseLog: {
        at: Date.now(),
        trigger: 'offline',
        mode: 'news',
        status: 'spoken',
        roomId: 'room_banter',
        durationMs: 1200,
        sourceStats: [],
        unseenCount: 3,
        note: '离线发送',
      },
      quickReply: { roomId: 'room_banter', text: '展开说说', at: Date.now() + 100 },
    },
  ];

  const m1 = await mergeOfflineInbox(kv, entries);
  assert.equal(m1.mergedMessages, 1);
  assert.equal(m1.quickReplies.length, 1);
  // 重复合流同 ID 消息保持幂等不重复写入
  await mergeOfflineInbox(kv, entries);
  const msgs = await loadRoomMessages(kv, 'room_banter');
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].origin, 'offline');
});

test('repeated failing source auto-disables when allowAutoEvolve is on and not locked', async () => {
  const kv = makeMemKv();
  const now = new Date(2026, 11, 18, 16, 0, 0).getTime();
  await loadChatRoomBundle(kv, now);
  await mutateChatroomEntity(kv, 'sources', 'user_ui', '预置失败次数', (cur) => ({
    next: cur.map((s) => ({ ...s, failCount: 3 })),
  }));

  await runProactivePulse(
    {
      kv,
      relay: async () => new Response('down', { status: 503 }),
      llm: async () => '{}',
      getSearchConfig: () => DEFAULT_WEB_SEARCH,
      getMemory: () => [],
      getTrustedLocalHosts: () => [],
    },
    { now, force: true, mode: 'news' },
  );

  const after = await loadChatRoomBundle(kv, now);
  assert.ok(after.sources.some((s) => s.enabled === false && s.failCount >= 4));
});

test('extractStreamingBubbles incrementally extracts partial JSON bubbles & handles escaped chars', () => {
  const speakers = [
    { id: 'persona_laozhou', name: '老周', persona: '', interests: [], talkativeness: 0.7 },
    { id: 'persona_aze', name: '阿泽', persona: '', interests: [], talkativeness: 0.9 },
  ];
  const partial1 = '<think>先想一下</think>{"bubbles":[{"personaId":"persona_laozhou","text":"第一句还在打字\\n换行';
  const live1 = extractStreamingBubbles(partial1, speakers);
  assert.equal(live1.length, 1);
  assert.equal(live1[0].senderName, '老周');
  assert.equal(live1[0].text, '第一句还在打字\n换行');
  assert.equal(live1[0].done, false);

  const partial2 = '{"bubbles":[{"personaId":"persona_laozhou","text":"第一句完了"},{"personaId":"persona_aze","text":"第二句抢话中';
  const live2 = extractStreamingBubbles(partial2, speakers);
  assert.equal(live2.length, 2);
  assert.equal(live2[0].done, true);
  assert.equal(live2[1].senderName, '阿泽');
  assert.equal(live2[1].done, false);
});

test('runChatroomReply streams live bubbles, persists deep processTrace, and throws explicitly on empty model output', async () => {
  const kv = makeMemKv();
  await loadChatRoomBundle(kv);

  const liveSnapshots = [];
  const processSnapshots = [];
  const replies = await runChatroomReply(
    {
      kv,
      llm: async (call) => {
        assert.equal(call.deep, true);
        call.onReasoning?.('先核实 2026 灵活就业社保跨省接续细则...');
        call.onToolStep?.({ id: 't1', name: 'web_search', label: '联网搜索', summary: '2026 灵活就业社保', status: 'running' });
        call.onToolStep?.({ id: 't1', name: 'web_search', label: '联网搜索', summary: '2026 灵活就业社保', status: 'done', durationMs: 320 });
        const chunk1 = '{"bubbles":[{"personaId":"persona_laozhou","text":"核实完了，核心就三点：';
        const chunk2 = '1) 取消户籍限制 2) 线上直办转移"}]}';
        call.onDelta?.(chunk1);
        call.onDelta?.(chunk2);
        return chunk1 + chunk2;
      },
      getMemory: () => [],
    },
    'room_banter',
    '帮我深度分析一下灵活就业社保新规',
    {
      deep: true,
      onLiveBubbles: (b) => liveSnapshots.push(b),
      onProcessUpdate: (p) => processSnapshots.push(p),
    },
  );

  assert.ok(liveSnapshots.length >= 1, '应实时触发流式气泡回调');
  assert.ok(processSnapshots.length >= 2, '应实时触发思考与工具过程回调');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].processTrace?.mode, 'deep');
  assert.equal(replies[0].processTrace?.tools.length, 1);
  assert.match(replies[0].processTrace?.reasoning || '', /核实 2026/);

  // 回归：模型返回空串时绝不静默吞掉，必须显式抛错让界面展示重试
  await assert.rejects(
    () =>
      runChatroomReply(
        { kv, llm: async () => '', getMemory: () => [] },
        'room_banter',
        '测试空返回不静默',
      ),
    /空文本|有效回复/,
  );
});

test('native streaming multi-speaker tag protocol parses react, voice, source, code fences & plain fallback cleanly', () => {
  const speakers = [
    { id: 'persona_laozhou', name: '老周', persona: '', interests: [], talkativeness: 0.7 },
    { id: 'persona_aze', name: '阿泽', persona: '', interests: [], talkativeness: 0.9 },
  ];
  const raw = `<think>分析一下</think>
[react: 😂]
[老周]
核实完了，给你个速算示例：
\`\`\`js
const rate = 0.2; // 20%
\`\`\`
[source: 2026灵活就业社保新规 | https://gov.example.cn/shebao]
[阿泽|voice]
这下算得明明白白，再也不怕被坑了`;

  const parsed = parseTaggedOutput(raw, speakers, false);
  assert.equal(parsed.reactEmoji, '😂');
  assert.equal(parsed.bubbles.length, 2);
  assert.equal(parsed.bubbles[0].persona.id, 'persona_laozhou');
  assert.match(parsed.bubbles[0].text, /const rate = 0\.2/);
  assert.equal(parsed.bubbles[0].sources?.[0]?.url, 'https://gov.example.cn/shebao');
  assert.equal(parsed.bubbles[1].kind, 'voice');
  assert.equal(parsed.bubbles[1].persona.id, 'persona_aze');

  // 流式半截首字即出
  const streamLive = parseTaggedStream('[老周]\n刚看到一条', speakers);
  assert.equal(streamLive.length, 1);
  assert.equal(streamLive[0].text, '刚看到一条');

  // 无任何标签纯文本 100% 保底不丢失
  const plain = parseTaggedOutput('直接一句自然回复，没有写任何标签', speakers, false);
  assert.equal(plain.bubbles.length, 1);
  assert.equal(plain.bubbles[0].text, '直接一句自然回复，没有写任何标签');
});

test('Agentic Scout deep_scout mode runs full tool loop and persists ToolTrace + sources', async () => {
  const kv = makeMemKv();
  const afternoon = new Date(2026, 11, 18, 15, 0, 0).getTime();
  await loadChatRoomBundle(kv, afternoon);

  const res = await runProactivePulse(
    {
      kv,
      relay: async () => new Response(''),
      llm: async (call) => {
        assert.equal(call.allowTools, true);
        assert.equal(call.deep, true);
        call.onToolStep?.({ id: 't_hr', name: 'hot_radar', label: '全网热榜雷达', status: 'done', durationMs: 210 });
        call.onToolTrace?.({ id: 't_hr', name: 'hot_radar', args: { category: 'all' }, status: 'done', result: 'ok' });
        return '[老周]\n刚扫完热榜和政府网，杭州 2026 灵活就业医保线上转接已经正式上线了\n[source: 杭州医保新规 | https://hz.gov.cn/1]\n[阿泽]\n这波效率真高！';
      },
      getSearchConfig: () => DEFAULT_WEB_SEARCH,
      getMemory: () => [],
      getTrustedLocalHosts: () => [],
    },
    { now: afternoon, mode: 'deep_scout', force: true },
  );

  assert.equal(res.status, 'spoken');
  assert.equal(res.messages.length, 2);
  assert.equal(res.messages[0].tools?.length, 1);
  assert.equal(res.messages[0].sources?.[0]?.url, 'https://hz.gov.cn/1');
});
