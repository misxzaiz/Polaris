import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendRoomMessages,
  applyMessageReaction,
  buildChatroomTools,
  deleteRoomMessage,
  loadChatRoomBundle,
  loadRoomMessages,
  loadRoomMessagesPage,
  revertEvolutionEntry,
  searchRoomMessages,
  toggleMessageEmojiReaction,
  upgradeBuiltinPresets,
} from '../src/core/chatroom.ts';
import { DEFAULT_WEB_SEARCH } from '../src/core/web-search.ts';

function makeMemKv() {
  const map = new Map();
  return {
    async get(k) {
      await new Promise((r) => setTimeout(r, 1));
      return map.has(k) ? structuredClone(map.get(k)) : undefined;
    },
    async set(k, v) {
      await new Promise((r) => setTimeout(r, 1));
      map.set(k, structuredClone(v));
    },
    async keys() {
      return [...map.keys()];
    },
  };
}

test('seeds 3 distinct lively rooms & 4 personas out of the box', async () => {
  const kv = makeMemKv();
  const bundle = await loadChatRoomBundle(kv);
  assert.equal(bundle.rooms.length, 3);
  assert.equal(bundle.rooms[0].id, 'room_banter');
  assert.equal(bundle.rooms[0].mode, 'group');
  assert.equal(bundle.rooms[0].vibeLevel, 'lively');
  assert.equal(bundle.personas.length, 4);
  assert.ok(bundle.sources.length >= 6);
});

test('monthly bucket storage never truncates >300 msgs, migrates legacy key losslessly, paginates & searches', async () => {
  const kv = makeMemKv();
  await loadChatRoomBundle(kv);

  // 1. 模拟旧版单键存了跨两个月的消息，首次读取自动无损迁移至月桶
  const octTs = new Date(2026, 9, 12, 10, 0, 0).getTime();
  const novTs = new Date(2026, 10, 15, 14, 0, 0).getTime();
  const decTs = new Date(2026, 11, 18, 9, 0, 0).getTime();
  await kv.set('messages.room_banter', [
    { id: 'leg_1', roomId: 'room_banter', senderId: 'persona_aze', senderName: '阿泽', text: '十月份聊过杭州社保', at: octTs },
    { id: 'leg_2', roomId: 'room_banter', senderId: 'persona_linxia', senderName: '林夏', text: '十一月去露营太爽了', at: novTs },
  ]);

  // 再追加 320 条十二月消息（彻底突破旧版 300 条截断限制）
  const bulk = Array.from({ length: 320 }, (_, i) => ({
    id: `dec_${i}`,
    roomId: 'room_banter',
    senderId: 'persona_laozhou',
    senderName: '老周',
    text: `十二月记录第 ${i} 条`,
    at: decTs + i * 1000,
  }));
  await appendRoomMessages(kv, 'room_banter', bulk, { markUnread: false });

  const all = await loadRoomMessages(kv, 'room_banter');
  assert.equal(all.length, 322, '按月分桶不应截断旧消息');
  assert.equal(all[0].id, 'leg_1');
  assert.equal(await kv.get('messages.room_banter'), null, '旧单键应在迁移后清理');

  // 分页：首屏只拉最新月份，标记 hasMore=true，再向前翻页可拉到 11/10 月
  const p1 = await loadRoomMessagesPage(kv, 'room_banter', { limit: 60 });
  assert.equal(p1.hasMore, true);
  assert.deepEqual(p1.loadedMonths, ['2026-12']);
  const p2 = await loadRoomMessagesPage(kv, 'room_banter', { limit: 60, beforeMonth: p1.loadedMonths[0] });
  assert.equal(p2.messages.length, 2);
  assert.equal(p2.hasMore, false);

  // 跨月全历史搜索命中最早的 10 月记录
  const hits = await searchRoomMessages(kv, 'room_banter', '杭州社保');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'leg_1');

  // 删除单条消息
  const removed = await deleteRoomMessage(kv, 'room_banter', 'leg_2');
  assert.equal(removed, true);
  assert.equal((await loadRoomMessages(kv, 'room_banter')).length, 321);
});

test('concurrent appendRoomMessages & tool writes never overwrite each other', async () => {
  const kv = makeMemKv();
  await loadChatRoomBundle(kv);

  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      appendRoomMessages(
        kv,
        'room_banter',
        [{ id: `m_${i}`, roomId: 'room_banter', senderId: 'persona_aze', senderName: '阿泽', text: `消息 ${i}`, at: 1700000000000 + i }],
        { markUnread: true },
      ),
    ),
  );
  const msgs = await loadRoomMessages(kv, 'room_banter');
  assert.equal(msgs.length, 8);
  const bundle = await loadChatRoomBundle(kv);
  const mainRoom = bundle.rooms.find((r) => r.id === 'room_banter');
  assert.equal(mainRoom.unreadCount, 8);
});

test('emoji reactions toggle cleanly and silently update linked topic weight', async () => {
  const kv = makeMemKv();
  await loadChatRoomBundle(kv);
  await appendRoomMessages(kv, 'room_banter', [
    {
      id: 'rm_react_1',
      roomId: 'room_banter',
      senderId: 'persona_laozhou',
      senderName: '老周',
      text: '医保跨省直接结算新规刚落地',
      at: Date.now(),
      proactive: true,
      topicId: 'topic_policy',
    },
  ]);

  const w0 = (await loadChatRoomBundle(kv)).topics.find((t) => t.id === 'topic_policy').weight;
  const r1 = await toggleMessageEmojiReaction(kv, 'room_banter', 'rm_react_1', '🔥', 'user');
  assert.equal(r1.added, true);
  assert.equal(r1.newWeight, w0 + 6);

  // 再次点同一个表情则取消
  const r2 = await toggleMessageEmojiReaction(kv, 'room_banter', 'rm_react_1', '🔥', 'user');
  assert.equal(r2.added, false);

  // 显式少聊反馈
  const r3 = await applyMessageReaction(kv, 'room_banter', 'rm_react_1', 'boring');
  assert.equal(r3.newWeight, w0 + 6 - 12);
});

test('AI chatroom tools CRUD, locked protection, upgradeBuiltinPresets, and audit revert', async () => {
  const kv = makeMemKv();
  const tools = buildChatroomTools({
    kv,
    relay: async () => new Response('<rss><channel><item><title>测试条</title><link>https://a.example.com/1</link></item></channel></rss>'),
    getSearchConfig: () => DEFAULT_WEB_SEARCH,
    getTrustedLocalHosts: () => [],
  });
  const byName = new Map(tools.map((t) => [t.name, t]));

  await Promise.all([
    byName.get('chatroom_topic').run({ action: 'add', title: '杭州社保', keywords: ['杭州 社保 最新'], locked: true }),
    byName.get('chatroom_topic').run({ action: 'add', title: '周末露营', keywords: ['周边 露营 推荐'], ttlDays: 7 }),
    byName.get('chatroom_topic').run({ action: 'add', title: 'AI 新玩具', keywords: ['有趣 AI 工具'] }),
  ]);

  let bundle = await loadChatRoomBundle(kv);
  assert.equal(bundle.topics.length, 5);
  const lockedTopic = bundle.topics.find((t) => t.title === '杭州社保');
  assert.ok(lockedTopic && lockedTopic.locked);

  await assert.rejects(
    () => byName.get('chatroom_topic').run({ action: 'update', id: lockedTopic.id, weight: 10, actor: 'ai_auto' }),
    /锁定/,
  );

  // 修改房间氛围档位
  await byName.get('chatroom_room').run({ action: 'update', id: 'room_banter', vibeLevel: 'normal' });
  bundle = await loadChatRoomBundle(kv);
  assert.equal(bundle.rooms.find((r) => r.id === 'room_banter').vibeLevel, 'normal');

  // 一键撤销
  const latestLog = bundle.evolutionLog[0];
  const rev = await revertEvolutionEntry(kv, latestLog.id);
  assert.equal(rev.ok, true);
  bundle = await loadChatRoomBundle(kv);
  assert.equal(bundle.rooms.find((r) => r.id === 'room_banter').vibeLevel, 'lively');

  // 老用户升级补齐预设不重复增加
  const upg = await upgradeBuiltinPresets(kv);
  assert.equal(upg.addedRooms, 0);
  assert.equal(upg.addedPersonas, 0);
});
