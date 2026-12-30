import assert from 'node:assert/strict';
import test from 'node:test';
import { runAgentLoop } from '../src/core/loop.ts';
import { AiTurnTraceRecorder, ModelDetailRecorder } from '../src/core/ai-trace.ts';

test('records each model call in one assistant turn', () => {
  const rec = new AiTurnTraceRecorder('t1', 'm1', { providerId: 'p', modelId: 'gpt', protocol: 'openai' });
  const c1 = rec.beginCall('agent_step', 1);
  rec.endCall({ text: '调用工具', reasoning: '', toolCalls: [{ id: 'x', name: 'study_stage', argsText: '{}' }], finishReason: 'tool_calls' });
  const c2 = rec.beginCall('agent_step', 2);
  rec.endCall({ text: '完成', reasoning: '', toolCalls: [], finishReason: 'stop' });
  const trace = rec.build('done');
  assert.equal(c1, 't1_c1');
  assert.equal(c2, 't1_c2');
  assert.equal(trace.callCount, 2);
  assert.equal(trace.toolCallCount, 1);
  assert.equal(trace.lengthTruncated, false);
});

test('auto continue records the next real model call instead of a placeholder', async () => {
  const recorder = new AiTurnTraceRecorder('t2', 'm2', { providerId: 'p', modelId: 'gpt', protocol: 'openai' });
  const details = [];
  let calls = 0;
  await runAgentLoop({
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    signal: new AbortController().signal,
    traceRecorder: recorder,
    detailRecorder: (doc) => details.push(doc),
    detailMessageId: 'm2',
    detailSessionId: 's2',
    model: async () => {
      calls += 1;
      return calls === 1
        ? { text: 'a', reasoning: '', toolCalls: [], finishReason: 'length', usage: undefined }
        : { text: 'b', reasoning: '', toolCalls: [], finishReason: 'stop', usage: undefined };
    },
  });
  const trace = recorder.build('done');
  assert.equal(trace.callCount, 2);
  assert.equal(trace.calls[0].kind, 'agent_step');
  assert.equal(trace.calls[1].kind, 'agent_step');
  assert.equal(details.length, 0);
});

test('captures raw request and normalized response without header values', () => {
  const rec = new ModelDetailRecorder();
  rec.start({
    url: 'https://api.test/v1/messages',
    method: 'POST',
    bodyRaw: '{"model":"x"}',
    headerNames: ['Content-Type', 'Authorization'],
    tools: [{ type: 'function', function: { name: 'study_stage', description: '', parameters: {} } }],
  });
  rec.response(200);
  rec.event({ event: 'message_start', data: '{"type":"message_start"}' });
  rec.finish({ text: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop', usage: undefined });
  const doc = rec.doc({ sessionId: 's1', messageId: 'm1', callId: 'c1', kind: 'agent_step', step: 1, providerId: 'p', modelId: 'x', protocol: 'anthropic', startedAt: 1, durationMs: 2 });
  assert.ok(doc);
  assert.equal(doc.request.headerNames.length, 2);
  assert.equal(doc.request.toolNames[0], 'study_stage');
  assert.equal(doc.response.normalized.text, 'ok');
  assert.equal(doc.response.rawEvents[0].data, '{"type":"message_start"}');
});
