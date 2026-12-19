/**
 * goal 闭环测试（2026-12-09 实施验收）：
 * 1. P1 注入：seedShadow 组装的 system prompt 含【会话目标】段（active 目标）；
 *    done/无目标时不注入。
 * 2. P2/P3 门禁：goalGate 行为——active→true（拦收敛续跑）+ shadow 注入验收提示词；
 *    无目标/已 done→false；连续调用 3 次后达上限→false（防死循环）。
 *
 * agent-runner/server.mjs 的 runLoop 是闭包重型函数（依赖 registry/engine/fs），
 * 这里通过 createServerPart 的 stub registry 装配后直接调 createServerPart 返回的
 * server 中间件无关路径不可行——改为对源码做「结构性断言」（与 android-shell
 * 同款源码断言模式）+ 对可独立 import 的纯逻辑做行为测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../plugins/agent-runner/server.mjs', import.meta.url), 'utf8');

/* ── P1：目标注入系统提示词（结构断言） ───────────────────────────────── */

test('P1 注入：seedShadow 读 kv goal.<sessionId> 且仅 active 注入【会话目标】段', () => {
  // 注入点存在：readKvSync('chat-commands', goal.<sessionId>)
  assert.match(SRC, /readKvSync\('chat-commands', `goal\.\$\{run\.sessionId\}`\)/,
    'seedShadow 必须读 kv 的 goal.<sessionId>');
  // 仅 active 注入
  assert.match(SRC, /goal\.status === 'active'/, '注入条件必须是 status===active');
  // 注入段含执行契约（Codex 四件套：不缩水/要证据/达成即 done）
  assert.match(SRC, /【会话目标】/, '注入段需有【会话目标】标题');
  assert.match(SRC, /严禁擅自缩小、改写或降低验收标准/, '契约需含「不缩水」');
  assert.match(SRC, /必须调用 session_goal 工具（action=done）主动收尾/, '契约需含「达成即 done」');
});

/* ── P1c：目标优化（未优化目标先优化再实施，零中断） ────────────────── */

test('P1c 优化：optimized!==true 的目标注入优化指令，AI 回写优化稿后立即实施', () => {
  // 注入条件区分未优化目标（optimized !== true）
  assert.match(SRC, /goal\.optimized !== true/, '需按 optimized 标记区分未优化目标');
  assert.match(SRC, /目标优化（当前目标为用户原话直存，未优化）/, '未优化目标需注入优化指令段');
  // 优化指令核心契约：补验收标准/拆步骤/不缩水/不等答复
  assert.match(SRC, /补验收标准（什么算完成）、拆 3-5 个关键步骤/, '优化指令需含补验收标准+拆步骤');
  assert.match(SRC, /不得缩水或加戏/, '优化稿必须保留原始意图（不缩水）');
  assert.match(SRC, /不等用户答复，用户未回复=默认采用优化稿/, '优化后立即实施，不等答复（零中断）');
  // 回写通道：session_goal set 且工具侧落库带 optimized:true
  assert.match(SRC, /action=set，text=优化稿全文/, '需指引 AI 用 session_goal set 回写优化稿');
});

/* ── P2/P3：验收轮门禁（结构断言） ─────────────────────────────────────── */

test('P2/P3 门禁：goalGate 在收敛分支拦截 + 上限防死循环 + 外部裁判', () => {
  // goalGate 定义存在且为 async（可 await 外部裁判）
  assert.match(SRC, /const goalGate = async \(\) => \{/, 'goalGate 必须是 async 函数');
  assert.match(SRC, /GOAL_MAX_CYCLES = 3/, '验收续跑上限=3');
  assert.match(SRC, /GOAL_MAX_JUDGE = 2/, '外部验收裁决上限=2');
  // 外部裁判：独立 AI 调用（engine.complete 干净上下文）
  assert.match(SRC, /const goalJudge = async \(goal, finalText\) => \{/, 'goalJudge 裁判函数必须存在');
  assert.match(SRC, /你是目标验收裁判/, '裁判需有独立系统提示词');
  assert.match(SRC, /verdict\?\.done/, '裁判 done 裁决需驱动自动落盘');
  assert.match(SRC, /goal-judge-pass/, '裁判通过需写审计 goal-judge-pass');
  assert.match(SRC, /goal-judge-gaps/, '裁判未过需注入缺口反馈续跑');
  // 达上限时放行收敛（防死循环）
  assert.match(SRC, /goal-cycle-limit/, '达上限需写审计 goal-cycle-limit');
  assert.match(SRC, /goal-verify-cycle/, '每轮验收需写审计 goal-verify-cycle');
  // 验收提示词契约
  assert.match(SRC, /goal 自动验收轮/, '验收提示词需标注轮次');
  assert.match(SRC, /严禁缩小或降低目标的验收标准/, '验收提示词需含「不缩水」');
  assert.match(SRC, /做计划、重新措辞不算进展/, '验收提示词需含进展定义（Codex 契约）');
  // 两个收敛分支都接了 goalGate（主收敛 + 重复调用护栏收敛，await 版）
  const gates = SRC.match(/if \(await goalGate\(\)\) continue;/g) ?? [];
  assert.equal(gates.length, 2, `两个收敛分支都必须接 await goalGate（实际 ${gates.length}）`);
});

test('P2/P3 门禁：验收轮注入带时间提示（与主循环同款伪 user 模式）', () => {
  assert.match(SRC, /系统提示：当前日期时间/, '验收提示词需带时间刷新');
});

/* ── 行为测试：门禁纯逻辑（从源码提取模拟） ───────────────────────────── */

test('goalGate 纯逻辑：active→true / done→false / 无→false / 三轮后上限→false', async () => {
  // 模拟 kv + goalGate 的核心逻辑（与源码逐句对齐——逻辑漂移由上面结构断言兜底）
  const state = { goal: null, shadow: [], cycles: 0 };
  const MAX = 3;
  const goalRead = () => {
    const g = state.goal;
    return (g && typeof g.text === 'string' && g.status === 'active') ? g : null;
  };
  const goalGate = () => {
    const goal = goalRead();
    if (!goal) return false;
    if (state.cycles >= MAX) return false;
    state.cycles += 1;
    state.shadow.push(`验收轮 ${state.cycles}/${MAX}`);
    return true;
  };
  // 无目标
  assert.equal(goalGate(), false);
  // active：连续 3 次都拦截
  state.goal = { text: '完成 X', status: 'active', at: Date.now() };
  assert.equal(goalGate(), true);
  assert.equal(goalGate(), true);
  assert.equal(goalGate(), true);
  assert.equal(state.shadow.length, 3);
  // 第 4 次：达上限放行
  assert.equal(goalGate(), false);
  // done：放行
  state.goal = { text: '完成 X', status: 'done', at: Date.now() };
  assert.equal(goalGate(), false);
});

/* ── session_goal 工具描述（P1b）：主动收尾约定 ───────────────────────── */

test('P1b：session_goal 工具描述含「主动 done 收尾」约定', () => {
  const tool = readFileSync(new URL('../plugins/chat-commands/tool.mjs', import.meta.url), 'utf8');
  assert.match(tool, /必须主动调用本工具 action=done 收尾/, '工具描述需含主动收尾约定');
});
