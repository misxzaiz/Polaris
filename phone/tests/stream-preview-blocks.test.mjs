import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgentLoop } from '../src/core/loop.ts';

const options = () => ({ messages: [{ role: 'user', content: '继续' }], tools: [], signal: new AbortController().signal });

test('主聊逐片通知并保留每个旧快照；思考结束后正文与终态校正不再复制思考块', async (t) => {
  const frames = [];
  const events = [];
  const result = await runAgentLoop({
    ...options(),
    model: async (_messages, call) => {
      for (let i = 0; i < 40; i++) call.onReasoning('思');
      for (let i = 0; i < 40; i++) call.onDelta('字');
      return { reasoning: '思'.repeat(40), text: '最终校正', finishReason: 'stop', toolCalls: [] };
    },
    hooks: {
      onBlocks: (blocks) => { frames.push(blocks); events.push('块'); },
      onDelta: (d) => events.push(d),
      onReasoning: (d) => events.push(d),
    },
  });
  assert.equal(result.stopped, 'done');
  assert.equal(events.join(''), '块思'.repeat(40) + '块字'.repeat(40) + '块');
  for (let i = 0; i < 40; i++) {
    assert.deepEqual(frames[i], [{ type: 'thinking', text: '思'.repeat(i + 1) }]);
    assert.deepEqual(frames[i + 40], [
      { type: 'thinking', text: '思'.repeat(40) }, { type: 'text', text: '字'.repeat(i + 1) },
    ]);
  }
  assert.equal(frames.at(-1)[1].text, '最终校正');
  assert.deepEqual(result.blocks, frames.at(-1));
  const unique = new Set(frames.flat()).size;
  t.diagnostic(`80 分片：${frames.length} 次发布，${frames.flat().length} 个块位置，${unique} 个不同块`);
  assert.equal(unique, 81, '每个分片和最后一次正文校正只需一个新块');
  assert.ok(frames.slice(40).every((frame) => frame[0] === frames[39][0]));
});
