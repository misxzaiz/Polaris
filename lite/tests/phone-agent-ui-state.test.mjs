/**
 * 手机端点面板状态机回归（2026-12-06）：治「允许 ↔ 已允许」无限抖动。
 *
 * 现象：用户点「允许」后，面板在「允许」按钮与「已允许」之间反复跳动；
 * 有时干脆只显示「连接通道建立中…」。功能其实是通的（审计日志有 command/result），
 * 坏的是 UI 状态机。
 *
 * 根因（审计日志实证，10 分钟内 sse-connect 59 次 / sse-close 58 次）：
 *   ① SSE `registered` 处理器无条件写 `consented: false`，每次重连都把面板打回
 *      「允许」，等 register() 异步返回才变回「已允许」→ 59 次重连 = 59 次翻转；
 *   ② 看门狗 setInterval 写在 connect() 内部，每次重连注册一个且从不 clearInterval
 *      → 定时器累积，重连越来越密（同一秒 7 次 sse-connect，寿命仅 3~143ms）；
 *   ③ pollTimer 是单变量，只 clearTimeout 最后一个 → 多条轮询链并存（同一秒 5 次 poll）；
 *   ④ register() 无去重 → 重连风暴时并发几十次。
 *
 * 源码级断言（与 reasoning.test.mjs / unattended.test.mjs 同风格）：行为跨浏览器
 * 闭包（EventSource / localStorage / visibilitychange），直接实例化成本高。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(resolve(root, 'plugins/phone-agent/index.tsx'), 'utf8');

test('registered 不得无条件重置 consented（抖动根因 ①）', () => {
  // 旧代码：`channelState = { deviceId: id, consented: false, online: true }`
  assert.doesNotMatch(
    src,
    /channelState = \{ deviceId: id, consented: false, online: true \}/,
    'registered 处理器不得硬编码 consented:false——每次 SSE 重连都会把面板打回「允许」',
  );
  assert.match(
    src,
    /const prevConsented = channelState\?\.deviceId === id \? channelState\.consented : false/,
    '必须保留同一设备的既有 consented，真实状态交给 register() 收敛',
  );
});

test('register() 必须处理 consentRequired（收敛到服务端真相）', () => {
  assert.match(
    src,
    /data\?\.consentRequired && channelState\?\.deviceId === deviceId/,
    '服务端说未授权时必须收敛到 false；旧代码什么都不做，状态会停在过期的「已允许」',
  );
});

test('consent() 必须用 force 拿提交后的新状态', () => {
  assert.match(
    src,
    /await register\(state\.deviceId, \{ force: true \}\)/,
    '用户点完「允许」后必须拿 consent 提交之后的状态，不能复用在途的旧请求',
  );
  assert.match(
    src,
    /if \(!opts\.force\) \{[\s\S]*?registerInFlight\.get\(deviceId\)/,
    '非 force 时才走 in-flight 去重',
  );
});

/** 按花括号配对提取从 startIdx 起的函数体（跳过字符串/注释里的括号） */
function extractBody(source, startIdx) {
  let depth = 0;
  let started = false;
  for (let i = startIdx; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') {
      depth--;
      if (started && depth === 0) return source.slice(startIdx, i + 1);
    }
  }
  return '';
}

test('看门狗 setInterval 只能在 startChannel 注册一次（抖动放大器 ②）', () => {
  // 注意：旧代码里 setInterval 也只有 1 处，但它在 connect() **内部**——每次重连
  // 都注册一个且从不 clearInterval。所以不能只数出现次数，必须断言它不在 connect 体内。
  const connectAt = src.indexOf('const connect = () => {');
  assert.ok(connectAt > 0, '应能找到 connect 定义');
  const connectBody = extractBody(src, connectAt);
  assert.ok(connectBody.length > 0, '应能提取 connect 函数体');
  assert.doesNotMatch(
    connectBody,
    /setInterval/,
    'connect() 体内不得有 setInterval——旧代码看门狗写在这里，每次重连泄漏一个定时器',
  );
  assert.match(src, /window\.setInterval\(/, '看门狗仍须存在，只是提到 startChannel 顶层');
  assert.match(
    src,
    /watchdog: no server signal[\s\S]*?connect\(\);[\s\S]*?\}, 10_000\);/,
    '看门狗必须在 startChannel 顶层注册一次',
  );
});

test('轮询链必须有 epoch 代数守卫（并发链 ③）', () => {
  assert.match(src, /let pollEpoch = 0/, '必须声明轮询链代数');
  assert.match(src, /pollEpoch \+= 1;[\s\S]*?const myEpoch = pollEpoch;/, 'connect() 必须递增代数并捕获本次代数');
  assert.match(
    src,
    /if \(myEpoch !== pollEpoch\) \{[\s\S]*?poll chain superseded, stop[\s\S]*?return;/,
    'pollOnce 发现代数过期必须立刻终止，不再排下一拍',
  );
});

test('register() 必须有 in-flight 去重（并发 ④）', () => {
  assert.match(src, /const registerInFlight = new Map<string, Promise<void>>\(\)/, '必须声明 in-flight 表');
  assert.match(src, /registerInFlight\.delete\(deviceId\)/, '完成后必须清理，否则永久去重');
});

// ---------------------------------------------------------------------------
// 第三轮（08:52 手机完全静默，面板永远「连接通道建立中…」）
//
// 旧启动路径：setup 时 dispatch cap.auth/status → 该 action **同步读 sessionStorage 镜像**。
// 安卓壳冷启动/被系统回收后重建时镜像必为空 → unauthenticated → 通道不启动；只能等
// mock-auth 启动对账补齐镜像时发的**那一次** auth-changed，而对账在
// `/api/auth/status` 请求失败时 `if (!s) return` 静默放弃、不重试。
// 结果：通道永不启动（state 为 null 且无错误 → 面板「建立中」），
// 「重新连接/清空连接」两个闭包从未赋值 → 死按钮；回前台也不自愈
// （visibilitychange 监听注册在 startChannel 内部）。服务端看到手机完全静默。
// ---------------------------------------------------------------------------

test('通道启动不得依赖本地镜像：必须有服务端权威的幂等启动闸', () => {
  const ensureAt = src.indexOf('function ensureChannelStarted(): void {');
  assert.ok(ensureAt > 0, '必须有幂等启动闸 ensureChannelStarted');
  const body = extractBody(src, src.indexOf('{', ensureAt));
  assert.match(body, /fetch\('\/api\/auth\/status'/, '启动闸必须直接问服务端会话（权威），不读镜像');
  assert.doesNotMatch(body, /api\.dispatch/, '启动闸不得走 cap.auth/status——它同步读 sessionStorage，冷启动必为空');
  assert.match(body, /if \(started \|\| startProbeInFlight\) return;/, '必须幂等且并发去重');
});

test('未启动期间必须有兜底重试 + 回前台触发（治「对账静默失败不重试」）', () => {
  assert.match(
    src,
    /window\.setInterval\(\(\) => \{ if \(!started\) ensureChannelStarted\(\); \}, 10_000\);/,
    '未启动期必须每 10s 问一次服务端',
  );
  assert.match(
    src,
    /document\.addEventListener\('visibilitychange', \(\) => \{[\s\S]{0,200}?if \(!started\) ensureChannelStarted\(\);/,
    '回前台也要试——未启动时 startChannel 内部的 visibilitychange 监听还不存在',
  );
});

test('「重新连接」在通道未启动时不得是死按钮', () => {
  assert.doesNotMatch(
    src,
    /onClick=\{\(\) => forceReconnectFn\?\.\(\)\}>重新连接/,
    'forceReconnectFn 未启动时为 null，旧写法点击毫无反应',
  );
  assert.match(
    src,
    /forceReconnectFn \? forceReconnectFn\(\) : ensureChannelStarted\(\)/,
    '未启动时必须回落到幂等启动闸',
  );
});

test('启动遥测：setup 必须发 boot 自报告，且节流按 reason 独立', () => {
  assert.match(src, /reportClientState\('boot'\)/, '页面一加载就发 boot——服务端据此区分「页面没加载」与「加载了通道没启动」');
  assert.match(src, /const lastReportAt = new Map<string, number>\(\)/, '节流时间戳必须按 reason 存');
  assert.match(src, /lastReportAt\.get\(reason\)/, '必须按 reason 判断节流');
  // 全局单时间戳会让紧随 boot 之后的失败报告被吞掉
  assert.doesNotMatch(src, /if \(now - lastReportAt < 60_000\) return;/, '不得用全局单时间戳节流');
  assert.match(src, /\n\s+started,\r?\n\s+channelError,/, '自报告必须带 started 字段');
});

// ---------------------------------------------------------------------------
// 第四轮（面板「在线 / 离线」一直跳）
//
// 日志签名（09:15–09:16，单页面实例、壳是单 WebView）：每轮 ≈12s，内容为
//   [poll + sse-connect] → sse-close(≈7ms) → sse-close(≈50ms) → ~3s 后一次**不带 poll** 的 sse-connect
// 逐条对上两个缺陷：
//   A. `es.onerror` 里写的是 `es?.close()`——关的是「此刻的 es」而不是「出错的那条」。旧连接被
//      服务端顶掉后，它迟到的 error 把刚建好的新连接关掉（出生 ~50ms 即死）；自己没被 close，
//      处于 CONNECTING 的它被浏览器每 ~3s 自动重连（= 不带 poll 的 sse-connect），再顶掉当前
//      连接，自持成风暴。
//   B. 每次 onerror 都把面板置「离线」——把「在线」等同于「SSE 此刻连着」。而轮询一直正常、
//      命令一直送达（日志 command/result 成对），所以面板在在线/离线之间乱跳。
// ---------------------------------------------------------------------------

test('SSE 事件处理器必须绑定自己的 source，不得再用共享的 es（A）', () => {
  assert.match(src, /const source = new EventSource\(/, '每条连接用局部常量持有');
  assert.doesNotMatch(src, /\bes\.addEventListener\(/, '事件监听不得挂在共享变量 es 上');
  assert.match(src, /es = source; \/\/ 仅供建下一连接前统一关闭/, 'es 只供建下一连接前统一关闭');
});

/** 去掉行注释与块注释，便于断言「第一条语句」而不被说明文字干扰 */
function stripComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

test('onerror 只关出错的那条、忽略迟到错误、且不得置离线（A + B）', () => {
  const at = src.indexOf('es.onerror = () => {');
  assert.ok(at > 0, '应能找到 onerror');
  const body = stripComments(extractBody(src, src.indexOf('{', at)));
  const firstStatement = body.replace(/^\{/, '').trimStart();
  assert.ok(firstStatement.startsWith('source.close();'), '第一条语句必须是 source.close()——关的是出错的那条');
  assert.doesNotMatch(body, /es\?\.close\(\)/, '不得写 es?.close()（会关掉刚建好的新连接）');
  assert.match(body, /if \(es !== source\) \{[\s\S]{0,120}?return;/, '迟到的旧连接错误必须直接忽略');
  assert.doesNotMatch(body, /online: false/, 'SSE 断开不得把面板置离线——在线由往返新鲜度统一判定');
});

test('建新 SSE 前必关旧的；hello 在途的重复 connect 作废（防并存）', () => {
  const supersededAt = src.indexOf('connect superseded before SSE, skip');
  const closeAt = src.indexOf('try { es?.close(); } catch { /* 已断 */ }\n      const source = new EventSource(');
  assert.ok(supersededAt > 0, 'hello 返回后必须先校验代数');
  assert.ok(closeAt > 0, '建新连接前必须先关旧连接');
  assert.ok(supersededAt < closeAt, '先判代数过期、再关旧建新');
});

test('在线判定按「最近 35s 内有无成功往返」，与发送端 isOnline 同口径（B）', () => {
  assert.match(src, /const ONLINE_STALE_MS = 35_000;/, '离线阈值必须是 35s（= 服务端 POLL_FRESH_MS）');
  assert.match(src, /channelState\?\.online && Date\.now\(\) - lastServerSignalAt > ONLINE_STALE_MS/, '必须由定时器按往返新鲜度判离线');
  assert.match(src, /const markOnline = \(\): void => \{/, '必须有幂等的 markOnline');
  // poll 成功、SSE 事件都要能恢复在线
  const pollAt = src.indexOf('const pollOnce = async () => {');
  const pollBody = extractBody(src, src.indexOf('{', pollAt));
  assert.match(pollBody, /lastServerSignalAt = Date\.now\(\);[\s\S]{0,80}?markOnline\(\);/, 'poll 成功必须 markOnline');
  assert.match(src, /const touchSse = \(\): void => \{[\s\S]{0,160}?markOnline\(\);/, 'SSE 事件必须 markOnline');
  // 回前台 / 手动重连不得强制标离线（否则每次回前台闪一下）
  const visAt = src.indexOf("document.addEventListener('visibilitychange'");
  assert.doesNotMatch(extractBody(src, src.indexOf('{', visAt)), /online: false/, 'visibilitychange 不得强制离线');
  const forceAt = src.indexOf('forceReconnectFn = () => {');
  assert.doesNotMatch(extractBody(src, src.indexOf('{', forceAt)), /online: false/, '手动重连不得强制离线');
});

test('轮询间隔按 SSE 是否真活决定；看门狗阈值与轮询间隔拉开', () => {
  // 旧写法 `idle = now - lastServerSignalAt > 15s` 在刚刷新完信号的瞬间计算，恒为 false，
  // SSE 死了也一直 30s 一拍 → 命令最坏等 30s。
  assert.match(src, /const sseFresh = Date\.now\(\) - lastSseEventAt < SSE_SILENT_MS;/, '按最近 SSE 事件判活');
  assert.match(src, /pollTimer = window\.setTimeout\(pollOnce, sseFresh \? 30_000 : 5_000\);/, 'SSE 死则 5s 轮询');
  assert.match(src, /const SSE_SILENT_MS = 20_000;/, 'SSE 静默阈值 20s（服务端 ping 15s）');
  assert.doesNotMatch(src, /const idle = Date\.now\(\) - lastServerSignalAt > 15_000;/, '旧的 idle 写法必须移除');
  // 轮询 30s 一拍，看门狗 30s 会在「下一次 poll 尚未返回」的瞬间误判 → 多余 connect
  assert.match(src, /Date\.now\(\) - lastServerSignalAt > 45_000/, '看门狗阈值应为 45s');
});

test('剪贴板读取必须原生桥优先（安卓 WebView 网页读取恒被拒）', () => {
  assert.match(src, /function readClipboardNatively\(\): string \| null \{/, '必须有原生桥读取');
  assert.match(src, /g\.PolarisNative\.readClipboard\(g\.__pliteNativeToken\)/, '必须带主框架令牌调用壳桥');
  const execAt = src.indexOf("'clipboard.read': async () => {");
  const execBody = extractBody(src, src.indexOf('{', src.indexOf('=>', execAt)));
  const nativeAt = execBody.indexOf('readClipboardNatively()');
  const webAt = execBody.indexOf('navigator.clipboard.readText()');
  assert.ok(nativeAt > 0 && webAt > nativeAt, '先试原生，再退回网页 API');
});
