/**
 * 审批离线可达（2026-12-07）：全设备离线时审批不再 120s 逾期即「莫名失败」。
 *
 * 三个子改造的回归锁：
 * ① 审批发起即落档 —— reduceEventsToBlocks 对 tool.approval.required 产出 awaiting 工具卡
 *   （新建 / 已有 running 卡回填两种路径），换设备/刷新后从快照、整包都能看到待审批卡；
 * ② 超时窗口放宽到 10 分钟（600_000），且 resolved 超时帧带 autoRejected:true + timeout:true；
 * ③ 通知兜底 —— askApproval 挂起时 emit notification.required（interactive 不发）。
 *
 * 纯函数层（reduce-blocks）+ 源码契约（server.mjs / notification-center）两层断言，
 * 不起真实服务（服务端编排依赖 loopback 端点矩阵，单测以契约锁行为）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { reduceEventsToBlocks } from '../plugins/agent-runner/reduce-blocks.mjs';

const root = resolve(import.meta.dirname, '..');
const serverSrc = readFileSync(resolve(root, 'plugins/agent-runner/server.mjs'), 'utf8');
const ncSrc = readFileSync(resolve(root, 'plugins/notification-center/index.tsx'), 'utf8');
const liveTurnSrc = readFileSync(resolve(root, 'plugins/chat-lite/liveTurn.ts'), 'utf8');

/** 造事件（形状与 emitEvent 产出一致：seq/kind/payload/at） */
function ev(seq, kind, payload, at = 1700000000000 + seq) {
  return { seq, kind, payload, at };
}

// ── ① 审批发起即落档：tool.approval.required → awaiting 工具卡 ──────────────

test('reduce-blocks：approval.required 无卡时新建 awaiting 工具卡', () => {
  const { blocks } = reduceEventsToBlocks([
    ev(1, 'tool.approval.required', { callId: 'c9', name: 'bash', command: 'rm -rf /tmp/x', argsJson: '{"cmd":"rm -rf /tmp/x"}' }),
  ]);
  assert.equal(blocks.length, 1);
  const b = blocks[0];
  assert.equal(b.type, 'tool');
  assert.equal(b.card.callId, 'c9');
  assert.equal(b.card.name, 'bash');
  assert.equal(b.card.command, 'rm -rf /tmp/x');
  assert.equal(b.card.argsJson, '{"cmd":"rm -rf /tmp/x"}');
  assert.equal(b.card.status, 'awaiting');
  assert.equal(b.card.startedAt, 1700000000001);
});

test('reduce-blocks：approval.required 已有 running 卡时原卡改 awaiting（不新建）', () => {
  const { blocks } = reduceEventsToBlocks([
    ev(1, 'tool.card', { callId: 'c1', name: 'bash', command: 'ls', argsJson: '' }),
    ev(2, 'tool.approval.required', { callId: 'c1', name: 'bash', command: 'ls -la', argsJson: '{"x":1}' }),
  ]);
  assert.equal(blocks.length, 1, '同一 callId 不得出现第二张卡');
  const card = blocks[0].card;
  assert.equal(card.status, 'awaiting');
  assert.equal(card.command, 'ls -la', '回填审批帧的完整命令');
  assert.equal(card.argsJson, '{"x":1}');
  assert.equal(card.startedAt, 1700000000001, 'startedAt 保持首帧派发时刻');
});

test('reduce-blocks：awaiting 卡后续 resolved(deny, autoRejected) → denied', () => {
  const { blocks } = reduceEventsToBlocks([
    ev(1, 'tool.approval.required', { callId: 'c1', name: 'bash', command: 'ls' }),
    ev(2, 'tool.approval.resolved', { callId: 'c1', decision: 'deny', autoRejected: true, timeout: true }),
  ]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].card.status, 'denied');
});

test('reduce-blocks：approval.required 的卡被 tool.result 正常收口', () => {
  const { blocks } = reduceEventsToBlocks([
    ev(1, 'tool.approval.required', { callId: 'c1', name: 'bash', command: 'ls' }),
    ev(2, 'tool.approval.resolved', { callId: 'c1', decision: 'once' }),
    ev(3, 'tool.result', { callId: 'c1', status: 'done', stdout: 'ok', exitCode: 0 }),
  ]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].card.status, 'done');
  assert.equal(blocks[0].card.stdout, 'ok');
});

// ── ② 超时窗口放宽 + 超时帧带 timeout:true ─────────────────────────────────

test('server.mjs：审批超时常量放宽到 10 分钟，且支持 env 注入（测试/演练用）', () => {
  assert.match(serverSrc, /const APPROVAL_TIMEOUT_MS = Number\(process\.env\.PLITE_APPROVAL_TIMEOUT_MS \?\? 600_000\)/,
    'APPROVAL_TIMEOUT_MS 应为 600_000，并可用 PLITE_APPROVAL_TIMEOUT_MS 注入');
});

test('server.mjs：超时 deny 帧 autoRejected 与 timeout 双标志', () => {
  const m = serverSrc.match(/tool\.approval\.resolved'[\s\S]{0,240}/);
  assert.ok(m, '应存在 tool.approval.resolved 超时 emit');
  assert.match(m[0], /autoRejected: true/);
  assert.match(m[0], /timeout: true/);
});

test('liveTurn：前端超时拒绝文案覆盖 timeout 标志（与 autoRejected 同款）', () => {
  assert.match(liveTurnSrc, /inner\.timeout \|\| inner\.autoRejected/, 'timeout 应与 autoRejected 走同一「无人响应」文案分支');
});

// ── ③ 通知兜底：审批挂起发 notification.required；interactive 不发 ─────────

test('server.mjs：askApproval 挂起时 emit notification.required（含 title/body/sessionId）', () => {
  const m = serverSrc.match(/function askApproval[\s\S]{0,1800}?\n  \}/);
  assert.ok(m, '应能截取 askApproval 函数体');
  assert.match(m[0], /notification\.required/, '审批挂起必须发通知事件');
  assert.match(m[0], /需要你的审批/, '通知标题=需要你的审批');
  assert.match(m[0], /sessionId: run\.sessionId/);
  // 通知不得阻断审批挂起（try/catch 或 fire-and-forget）
  assert.match(m[0], /try|catch|void/, '通知发送需容错，不阻断审批');
});

test('server.mjs：askInteractive 不发 notification.required', () => {
  const m = serverSrc.match(/function askInteractive[\s\S]{0,1400}?\n  \}/);
  assert.ok(m, '应能截取 askInteractive 函数体');
  assert.doesNotMatch(m[0], /notification\.required/, '交互卡挂起不发通知（卡片本身可见，频繁通知扰人）');
});

test('notification-center：消费 notification.required 转系统通知（入收件箱+toast）', () => {
  assert.match(ncSrc, /notification\.required/, 'notification-center 应监听 notification.required');
  assert.match(ncSrc, /需要你的审批|审批/, '通知文案与审批相关');
  assert.match(ncSrc, /pushNotice/, '通知应入收件箱');
});

test('notification-center：审批 resolved 后撤掉 appr: 常驻等待 toast', () => {
  // 收敛事件必须有消费分支，且按 appr: 前缀撤（精确到 callId，缺失退化为会话前缀）
  assert.match(ncSrc, /tool\.approval\.resolved/, '应监听 tool.approval.resolved');
  const m = ncSrc.match(/tool\.approval\.resolved[\s\S]{0,420}/);
  assert.match(m[0], /markToastGone\(callId[\s\S]{0,120}appr:/s, 'resolved 时应按 appr: 前缀撤 toast');
  assert.match(m[0], /callId/, '优先用 callId 精确定位该审批的 toast');
});

test('server.mjs：审批挂起仍先 emit tool.approval.required（落档链路源头不变）', () => {
  const m = serverSrc.match(/function askApproval[\s\S]{0,1800}?\n  \}/);
  assert.match(m[0], /tool\.approval\.required/, '审批发起帧保持不变');
});
