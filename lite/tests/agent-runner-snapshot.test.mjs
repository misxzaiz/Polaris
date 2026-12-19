/**
 * agent-runner 快照优先（SSE 订阅握手先发完整视图快照）——纯函数层测试。
 *
 * 覆盖 reduceEventsToBlocks 的归约规则（从 server.mjs syncTurnToSession 照抄的
 * 语义搬进独立纯函数）：
 * ① 混合事件流（delta + reasoning + tool.card + tool.result + interactive）归约正确；
 * ② 同 callId 重复 tool.card 幂等（回填参数，不新建第二块）；
 * ③ stream.error 落 text 块。
 *
 * 直接 import 纯函数，不起服务、不 import server.mjs（依赖零、毫秒级跑完）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { reduceEventsToBlocks } from '../plugins/agent-runner/reduce-blocks.mjs';

/** 造事件（形状与 emitEvent 产出一致：seq/kind/payload/at） */
function ev(seq, kind, payload, at = 1700000000000 + seq) {
  return { seq, kind, payload, at };
}

test('混合事件流归约：text/thinking 聚合、工具卡建卡回填、interactive 落卡', () => {
  const { blocks } = reduceEventsToBlocks([
    ev(1, 'message.reasoning', { delta: '思考A' }),
    ev(2, 'message.reasoning', { delta: '思考B' }),
    ev(3, 'message.delta', { delta: '你好' }),
    ev(4, 'tool.card', { callId: 'c1', name: 'bash', command: 'ls', argsJson: '' }),
    ev(5, 'tool.args.delta', { callId: 'c1', delta: '{"x":' }), // 忽略
    ev(6, 'tool.card', { callId: 'c1', name: 'bash', command: 'ls -la', argsJson: '{"x":1}' }),
    ev(7, 'tool.result', { callId: 'c1', status: 'done', stdout: 'out', stderr: '', exitCode: 0, durationMs: 12, truncated: false }),
    ev(8, 'message.delta', { delta: '，结果如下' }),
    ev(9, 'interactive.required', { callId: 'i1', kind: 'confirm', title: '继续吗', options: ['是', '否'], fields: [] }),
    ev(10, 'interactive.resolved', { callId: 'i1', answer: { confirm: true } }),
  ]);

  // 归约结果 5 块：thinking 聚合块 / 首段 text / 工具卡（两帧 card 幂等成一块）/ 工具后 text / interactive 卡（required+resolved 同卡回填）
  assert.equal(blocks.length, 5);
  // thinking 聚合进同一块
  assert.deepEqual(
    { type: blocks[0].type, text: blocks[0].text },
    { type: 'thinking', text: '思考A思考B' },
  );
  // 首段 text
  assert.deepEqual(
    { type: blocks[1].type, text: blocks[1].text },
    { type: 'text', text: '你好' },
  );
  // 工具卡：同 callId 两帧 card → 一块，参数回填、startedAt 取首帧
  assert.equal(blocks[2].type, 'tool');
  assert.equal(blocks[2].card.callId, 'c1');
  assert.equal(blocks[2].card.status, 'done');
  assert.equal(blocks[2].card.argsJson, '{"x":1}');
  assert.equal(blocks[2].card.stdout, 'out');
  assert.equal(blocks[2].card.exitCode, 0);
  assert.equal(blocks[2].card.durationMs, 12);
  assert.equal(blocks[2].card.startedAt, 1700000000004); // 首帧 at，不被第二帧覆盖
  // 工具后的 delta 开新 text 块
  assert.deepEqual(
    { type: blocks[3].type, text: blocks[3].text },
    { type: 'text', text: '，结果如下' },
  );
  // interactive 卡：awaiting → answered
  assert.equal(blocks[4].type, 'interactive');
  assert.equal(blocks[4].card.callId, 'i1');
  assert.equal(blocks[4].card.status, 'answered');
  assert.deepEqual(blocks[4].card.answer, { confirm: true });
  assert.deepEqual(blocks[4].card.payload, { options: ['是', '否'], fields: [] });
});

test('同 callId 重复 tool.card 幂等：只保留一块并回填非空字段', () => {
  const { blocks } = reduceEventsToBlocks([
    ev(1, 'tool.card', { callId: 'c1', name: 'files' }),
    ev(2, 'tool.card', { callId: 'c1', name: 'files', command: 'read', argsJson: '{"path":"a"}' }),
    ev(3, 'tool.card', { callId: 'c1', argsJson: '{"path":"a","head":5}' }),
  ]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'tool');
  assert.equal(blocks[0].card.callId, 'c1');
  assert.equal(blocks[0].card.name, 'files');
  assert.equal(blocks[0].card.command, 'read');
  assert.equal(blocks[0].card.argsJson, '{"path":"a","head":5}');
  assert.equal(blocks[0].card.status, 'running');
});

test('stream.error 落 text 块并同步进正文', () => {
  const { blocks } = reduceEventsToBlocks([
    ev(1, 'message.delta', { delta: '前半句' }),
    ev(2, 'stream.error', { message: '上游 402' }),
  ]);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, 'text');
  assert.equal(blocks[1].type, 'text');
  assert.equal(blocks[1].text, '上游 402');
});

test('审批拒绝与 tool.result 之外的辅助事件形状正确', () => {
  const { blocks } = reduceEventsToBlocks([
    ev(1, 'tool.card', { callId: 'c1', name: 'bash', command: 'rm x' }),
    ev(2, 'tool.approval.resolved', { callId: 'c1', decision: 'deny' }),
    ev(3, 'message.continued', { attempt: 2, max: 3 }),
    ev(4, 'message.truncated', { text: '被截断了' }),
    ev(5, 'artifact.created', { callId: 'a1', rendererType: 'html-preview', title: '预览', data: { previewId: 'p1' } }),
  ]);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].type, 'tool');
  assert.equal(blocks[0].card.status, 'denied'); // deny → running 卡改 denied
  assert.deepEqual(
    { type: blocks[1].type, text: blocks[1].text },
    { type: 'notice', text: '[已自动续写 2/3]' },
  );
  assert.deepEqual(
    { type: blocks[2].type, text: blocks[2].text },
    { type: 'truncated', text: '被截断了' },
  );
  assert.equal(blocks[3].type, 'artifact');
  assert.equal(blocks[3].card.rendererType, 'html-preview');
  assert.equal(blocks[3].card.status, 'ready');
});
