/**
 * 会话相邻切换纯函数回归（chat-input-session-nav-plan §5.2）。
 * 纯函数零依赖，直接 node:test 跑 TS 源。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { neighbors, sessionLabel } from '../plugins/chat-lite/session-nav.ts';
import { createAttachmentDraftStore } from '../plugins/chat-lite/draft-attachments.ts';
import { findMentionAtCaret, applyMentionAtRange } from '../plugins/chat-lite/mention-utils.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const mk = (id, title, opts = {}) => ({
  id, title, createdAt: 0, messages: opts.messages ?? [],
  ...(opts.streaming ? { streamingMsg: true } : {}),
});
// sessions[0] 是最新（createSession 头插），[n] 最旧
const fixture = [
  mk('s-new', '新会话', { messages: [{ content: '最新的一条提问' }] }),
  mk('s-mid', '中间会话'),
  mk('s-old', '新会话', { messages: [{ content: '最早会话的首条消息内容很长会被截断' }] }),
];

test('相邻切换：next 更新 / prev 更旧，方向与下标口径一致', () => {
  const nav = neighbors(fixture, 's-mid');
  assert.equal(nav.next, 's-new');
  assert.equal(nav.prev, 's-old');
  assert.ok(nav.canNext && nav.canPrev);
});

test('到头即停：最新会话没有 next，最旧会话没有 prev（不循环）', () => {
  const newest = neighbors(fixture, 's-new');
  assert.equal(newest.next, null);
  assert.equal(newest.prev, 's-mid');
  assert.ok(!newest.canNext && newest.canPrev);
  const oldest = neighbors(fixture, 's-old');
  assert.equal(oldest.prev, null);
  assert.equal(oldest.next, 's-mid');
  assert.ok(!oldest.canPrev && oldest.canNext);
});

test('空列表 / 未知 activeId：返回空导航不抛错', () => {
  assert.deepEqual(neighbors([], 'x'), { prev: null, next: null, canPrev: false, canNext: false, label: '', streaming: false });
  assert.equal(neighbors(fixture, 'not-exist').label, '');
});

test('标题口径与侧栏一致：默认标题取首条消息前 18 字', () => {
  assert.equal(sessionLabel(fixture[0]), '最新的一条提问');
  assert.equal(sessionLabel(fixture[1]), '中间会话');
  const long = neighbors(fixture, 's-old');
  assert.equal(long.label, '最早会话的首条消息内容很长会被截断'.slice(0, 18));
});

test('streaming 标记：当前会话任一消息在流式即 true', () => {
  const withStreaming = [
    mk('a', 'A', { messages: [{ content: 'q' }, { content: '...', streaming: true }] }),
    mk('b', 'B'),
  ];
  assert.equal(neighbors(withStreaming, 'a').streaming, true);
  assert.equal(neighbors(withStreaming, 'b').streaming, false);
  assert.equal(neighbors(fixture, 's-mid').streaming, false);
});

// ---- 会话列表排序（多设备共享 spec：按最后活跃时间新→旧） ----
// sortSessions 是纯函数，但 store.ts 依赖无扩展名相对导入（node 解析不了），
// 这里从源码提取函数体自证（与 reasoning.test.mjs 的源码级断言同风格）。
const storeSrc = readFileSync(resolve(root, 'plugins/chat-lite/store.ts'), 'utf8');
const fnStart = storeSrc.indexOf('export function sortSessions');
// v3 起函数体含多行比较器（内部就有 "  }"），且泛型签名 <T extends {...}> 内含 "{"：
// 先跳过泛型段（剥到函数体开括号），再闭括号配平提取完整函数体。
const fnSrc = (() => {
  if (fnStart < 0) return null;
  const genericEnd = storeSrc.indexOf('>(sessions', fnStart);
  if (genericEnd < 0) return null;
  let depth = 0;
  for (let i = genericEnd; i < storeSrc.length; i++) {
    if (storeSrc[i] === '{') depth++;
    else if (storeSrc[i] === '}') { depth--; if (depth === 0) return storeSrc.slice(fnStart, i + 1); }
  }
  return null;
})();
assert.ok(fnSrc, 'store.ts 必须导出 sortSessions');
// new Function 不吃 TS 泛型参数——剥掉 <T extends ...> 再求值（仅本测试的运行时自证）
// v3 签名 <T extends { createdAt: number; pinned?: boolean }> 含内层 ">"，
// 简单的 [^>]* 剥不干净——用大括号配平找到 extends {...} 的结束再剥。
const jsFn = (() => {
  let s = fnSrc.replace(/^export function/, 'function');
  const m = s.match(/<T extends /);
  if (m) {
    const gStart = s.indexOf('{', m.index);
    let depth = 0;
    for (let i = gStart; i < s.length; i++) {
      if (s[i] === '{') depth++;
      else if (s[i] === '}') { depth--; if (depth === 0) { s = s.slice(0, m.index) + s.slice(i + 1); break; } }
    }
  }
  // 剥掉泛型段后残留的孤立 ">"（签名 <T extends {...}> 的收尖括号）一并清除
  s = s.replace(/^function\s+sortSessions>*/, 'function sortSessions');
  return s.replace(/\(sessions: T\[\]\)/, '(sessions)').replace(/\)\s*:\s*T\[\]\s*\{/, ') {');
})();
const sortSessions = new Function(`return (${jsFn})`)();

test('sortSessions：按 lastActiveAt 倒序，缺省回退 createdAt', () => {
  const list = [
    { id: 'old', createdAt: 100, lastActiveAt: 100 },
    { id: 'new', createdAt: 300, lastActiveAt: 300 },
    { id: 'mid', createdAt: 200, lastActiveAt: 200 },
    { id: 'legacy', createdAt: 250 },
  ];
  const sorted = sortSessions(list);
  assert.deepEqual(sorted.map((s) => s.id), ['new', 'legacy', 'mid', 'old']);
});

test('sortSessions：不修改入参数组（纯函数）', () => {
  const list = [{ id: 'a', createdAt: 1 }, { id: 'b', createdAt: 2 }];
  const copy = [...list];
  sortSessions(list);
  assert.deepEqual(list, copy);
});

test('sortSessions v3：置顶组常驻最前，组内仍按 createdAt 倒序；非置顶保持原有顺序', () => {
  const list = [
    { id: 'old-pin', createdAt: 100, pinned: true },
    { id: 'new', createdAt: 500 },
    { id: 'new-pin', createdAt: 400, pinned: true },
    { id: 'mid', createdAt: 300 },
  ];
  const sorted = sortSessions(list);
  assert.deepEqual(sorted.map((s) => s.id), ['new-pin', 'old-pin', 'new', 'mid']);
});

// ---- 服务端快照合并不得污染排序（回归：拉取导致的列表颠倒） ----
// 成因：applyServerSnapshot 曾对每条拉回的快照 touch()——拉取按索引（新→旧）逐条
// 进行，晚拉到的旧会话反而拿到更大的本地时间戳，列表整体颠倒（最新沉底）。
// 修复后：合并保留服务端权威 lastActiveAt。此处断言源码不再含 touch 合并。
test('applyServerSnapshot：合并保留服务端 lastActiveAt，不做本地 touch（排序不颠倒回归）', () => {
  const snapStart = storeSrc.indexOf('function applyServerSnapshot');
  assert.ok(snapStart >= 0, 'store.ts 必须含 applyServerSnapshot');
  // 边界查找 CRLF/LF 兼容（与上方 sortSessions 提取同一修法）：
const snapEnd = (() => {
  const crlf = storeSrc.indexOf("\r\n}\r\n", snapStart);
  if (crlf > snapStart) return crlf + 2;
  return storeSrc.indexOf("\n}\n", snapStart);
})();
  const snapSrc = storeSrc.slice(snapStart, snapEnd);
  assert.ok(!/\btouch\s*\(/.test(snapSrc),
    'applyServerSnapshot 不得调用 touch()——拉取逐条进行，touch 会把后拉的旧会话排到最前（bug：最新会话沉底）');
});

// ---- W0-L1 回归：切会话附件隔离 + 流式期间保留停止按钮与附件可用 ----
test('W0-L1：AttachmentDraftStore 按 sessionId 隔离附件，切会话不串台且支持异步归位', () => {
  const store = createAttachmentDraftStore();
  const a1 = { id: 'a1', name: 'chart.png' };
  const a2 = { id: 'a2', name: 'spec.md' };
  const b1 = { id: 'b1', name: 'log.txt' };

  store.append('sess-A', [a1]);
  assert.deepEqual(store.get('sess-A').map((x) => x.id), ['a1']);
  // 切到会话 B：不得看到 A 的附件
  assert.deepEqual(store.get('sess-B'), []);

  // 模拟在 A 发起读文件后已切到 B，异步完成仍追加到 A，不影响 B
  store.append('sess-A', [a2]);
  store.append('sess-B', [b1]);
  assert.deepEqual(store.get('sess-A').map((x) => x.id), ['a1', 'a2']);
  assert.deepEqual(store.get('sess-B').map((x) => x.id), ['b1']);

  // 删除/清空只影响目标会话
  store.remove('sess-A', 'a1');
  assert.deepEqual(store.get('sess-A').map((x) => x.id), ['a2']);
  store.clear('sess-A');
  assert.deepEqual(store.get('sess-A'), []);
  assert.deepEqual(store.get('sess-B').map((x) => x.id), ['b1']);

  // 无会话（null/undefined）使用独立兜底桶，与具名会话互不干扰
  store.append(null, [a1]);
  assert.deepEqual(store.get(undefined).map((x) => x.id), ['a1']);
  assert.deepEqual(store.get('sess-A'), []);
});

test('W0-L1：ChatInput 流式有草稿时停止与排队并排，且流式期允许添加附件', () => {
  const inputSrc = readFileSync(resolve(root, 'plugins/chat-lite/ChatInput.tsx'), 'utf8');
  // 附件按钮不得在 streaming 时被禁用
  const attachBtnMatch = inputSrc.match(/<button[\s\S]*?className="chat-send attach"[\s\S]*?>/);
  assert.ok(attachBtnMatch, 'ChatInput.tsx 必须含 chat-send attach 按钮');
  assert.ok(!/disabled=\{streaming\}/.test(attachBtnMatch[0]), '流式期附件按钮不得 disabled={streaming}');

  // streaming 分支内 .chat-send.stop 不得被 canSend ? queue : stop 互斥替代
  const streamBranchStart = inputSrc.indexOf('{streaming ? (');
  assert.ok(streamBranchStart >= 0, 'ChatInput.tsx 必须含 {streaming ? ( 分支');
  const streamBranch = inputSrc.slice(streamBranchStart, streamBranchStart + 700);
  const stopIdx = streamBranch.indexOf('chat-send stop');
  const queueIdx = streamBranch.indexOf('chat-send queue');
  assert.ok(stopIdx >= 0 && queueIdx >= 0, 'streaming 分支必须同时包含 stop 与 queue 按钮');
  assert.ok(
    stopIdx < queueIdx && !/canSend\s*\?\s*\([\s\S]*chat-send queue[\s\S]*:\s*\([\s\S]*chat-send stop/.test(streamBranch),
    '流式+有草稿时必须保留停止按钮并与排队按钮并排，不得用排队替换停止',
  );
});

// ---- W0-L2 回归：@ 光标探测/邮箱防误触 + Portal 统一挂 #plite-overlay-root + 主题令牌 + SlashPalette autoFocus ----
test('W0-L2：findMentionAtCaret 与 applyMentionAtRange 按光标精准替换且不误触邮箱/包名', () => {
  // 邮箱与 scoped 包名不触发
  assert.equal(findMentionAtCaret('联系我 user@example.com', '联系我 user@example.com'.length), null);
  assert.equal(findMentionAtCaret('安装 @types/node', '安装 @types/node'.length), null);

  // 句中光标位置精准替换，不破坏后文（包括后文另有 @邮箱）
  const src = '请问 @小 帮我看看 a@b.com';
  const caret = '请问 @小'.length;
  const range = findMentionAtCaret(src, caret);
  assert.deepEqual(range, { start: 3, end: 5, query: '小' });
  const applied = applyMentionAtRange(src, range, '小明');
  assert.equal(applied.text, '请问 @小明  帮我看看 a@b.com');
  assert.equal(applied.caret, '请问 @小明 '.length);

  // 行首触发
  const head = findMentionAtCaret('@ab', 3);
  assert.deepEqual(head, { start: 0, end: 3, query: 'ab' });
});

test('W0-L2：ChatInput / AttachMenu / chat.css / SlashPalette 浮层与令牌合规', () => {
  const inputSrc = readFileSync(resolve(root, 'plugins/chat-lite/ChatInput.tsx'), 'utf8');
  const attachSrc = readFileSync(resolve(root, 'plugins/chat-lite/AttachMenu.tsx'), 'utf8');
  const cssSrc = readFileSync(resolve(root, 'plugins/chat-lite/chat.css'), 'utf8');
  const slashSrc = readFileSync(resolve(root, 'plugins/chat-commands/SlashPalette.tsx'), 'utf8');

  // AttachMenu 不再被外层 createPortal 二次包裹，且统一指向 #plite-overlay-root
  assert.ok(!/createPortal\(\s*<AttachMenu/.test(inputSrc), 'ChatInput 不得再对 AttachMenu 套第二层 createPortal');
  assert.ok(attachSrc.includes("getElementById('plite-overlay-root')"), 'AttachMenu 必须挂载至 #plite-overlay-root');
  assert.ok(inputSrc.includes("getElementById('plite-overlay-root')"), 'ChatInput 浮层必须挂载至 #plite-overlay-root');
  assert.ok(inputSrc.includes('?sid='), '@ 提及成员与绑定探测必须按当前 activeId 查询 /api/house/state?sid=');

  // mention-pop 样式不得引用未定义幽灵令牌 --panel / --accent-dim
  const mentionCssStart = cssSrc.indexOf('.mention-pop');
  assert.ok(mentionCssStart >= 0, 'chat.css 必须含 .mention-pop 样式');
  const mentionCss = cssSrc.slice(mentionCssStart);
  assert.ok(!mentionCss.includes('var(--panel'), '.mention-pop 不得引用未定义令牌 --panel');
  assert.ok(!mentionCss.includes('var(--accent-dim'), '.mention-pop 不得引用未定义令牌 --accent-dim');

  // SlashPalette 模板表单不得给所有输入框裸加 autoFocus
  assert.ok(!/\bautoFocus\s*\n/.test(slashSrc), 'SlashPalette 不得对每个变量输入框都加无条件 autoFocus');
  assert.ok(slashSrc.includes('autoFocus={idx === 0}'), 'SlashPalette 应仅聚焦首项输入框');
});
