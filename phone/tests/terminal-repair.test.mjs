import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TerminalService } from '../src/core/terminal.ts';
import { buildTerminalCapability, environmentLabel, resolveDistro, terminalPromptLine } from '../src/core/terminal-capability.ts';
import { normalizeSettings } from '../src/core/settings.ts';

const ready = { abi: 'arm64-v8a', backend: 'toolbox', bootstrap: 'ready', toolbox: { proot: true, tmux: true }, distro: { catalog: [{ id: 'alpine', title: 'Alpine', installed: false }] } };
const settings = normalizeSettings({});
function service(actions) {
  return new TerminalService({ native: async (action, args) => {
    if (action in actions) return actions[action](args);
    if (action === 'term.status') return ready;
    throw new Error(`unexpected ${action}`);
  } }, () => true);
}
function capability(terminal) {
  return buildTerminalCapability({ terminal, settings: () => settings, getCurrentChatId() { throw new Error('不能读前台会话'); } });
}

test('状态按真实阶段发布；降级不误报，默认发行版被删除后拒绝静默切换', async () => {
  let state;
  const svc = service({ 'term.status': () => state });
  const cap = capability(svc);
  const seen = [];
  const off = svc.onStatus(s => seen.push(s.bootstrap));
  for (const [phase, label] of [['needed', /未准备/], ['running', /准备中/], ['missing', /架构/], ['ready', /执行受限/], ['failed', /失败/]]) {
    state = { ...ready, backend: 'degraded', bootstrap: phase };
    assert.match((await cap.status()).detail, label);
    assert.match(terminalPromptLine(svc.latestStatus(), settings), label);
  }
  off();
  state = ready;
  const st = await svc.status(true);
  assert.deepEqual(seen, ['needed', 'running', 'missing', 'ready', 'failed']);
  assert.throws(() => resolveDistro(undefined, normalizeSettings({ terminal: { defaultEnv: 'linux', defaultDistro: 'alpine' } }), st), /未安装|没有安装/);
});

test('environmentLabel：六种环境状态各有可区分的文案（面板状态条与 AI 同一口径）', () => {
  const base = { ...ready, distro: { catalog: [] } };
  assert.match(environmentLabel({ ...base, bootstrap: 'needed' }), /未准备/);
  assert.match(environmentLabel({ ...base, bootstrap: 'running' }), /准备中/);
  assert.match(environmentLabel({ ...base, bootstrap: 'ready', backend: 'toolbox' }), /就绪/);
  assert.match(environmentLabel({ ...base, bootstrap: 'missing' }), /架构/);
  assert.match(environmentLabel({ ...base, bootstrap: 'ready', backend: 'degraded' }), /执行受限/);
  assert.match(environmentLabel({ ...base, bootstrap: 'failed' }), /失败/);
});

const readSrc = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

test('1C-3：未安装发行版的按钮可点进入安装，disabled 只用于安装中/降级', () => {
  const src = readSrc('../src/app/panels/TerminalPanel.tsx');
  // disabled 条件只有「正在装这个发行版」和「降级（无工具箱装不了）」两种；未安装本身不禁用
  assert.match(src, /disabled=\{installing === d\.id \|\| \(!d\.installed && degraded\)\}/);
  // 未安装 → 点击进入 installDistro（而不是被禁用挡住）
  assert.match(src, /d\.installed \? void newSession\(d\.id\) : void installDistro\(d\.id\)/);
});

test('1C-3：命令发送仅在原生成功回执后清空输入（忙碌/断连/失败保留）', () => {
  const src = readSrc('../src/app/panels/TerminalPanel.tsx');
  // sendInput 返回布尔成功位，清空输入以回执为条件
  assert.match(src, /sendInput\(draft\)\.then\(\(ok\) => \{\s*\n\s*if \(ok\) setInput\(''\);/);
  // 管道会话忙碌时 sendInput 直接拒绝（不清空）
  assert.match(src, /view\.info\.mode === 'pipe' && view\.info\.busy\) return false/);
  // 写入失败返回 false，输入保留
  assert.match(src, /app\.toast\(e instanceof Error \? e\.message : String\(e\), 'error'\);\s*\n\s*return false;/);
});

test('3B：PTY 按容器实测行列调用 ptyResize，快捷键只在 PTY 会话显示', () => {
  const src = readSrc('../src/app/panels/TerminalPanel.tsx');
  assert.match(src, /ResizeObserver/, '容器尺寸变化应由 ResizeObserver 捕获');
  assert.match(src, /measureGrid\(/, '行列应来自容器实测而非整屏猜算');
  assert.match(src, /term\.ptyResize\(activeId, grid\.cols, grid\.rows\)/);
  // 旧的全屏列数估算（按 innerWidth 猜）不应再被用于开新会话
  assert.ok(!src.includes('function estimateCols'), '不应再保留按整屏宽猜列数的 estimateCols');
  // 快捷键只在 PTY 会话渲染
  assert.match(src, /active\?\.info\.mode === 'pty' && \(\s*\n\s*<div className="pt-keys">/);
  assert.match(src, /if \(view\.info\.mode !== 'pty'\) return;/);
});

test('3B/3D：多视图增量读取、不可见暂停轮询、回显内存有上限、后台作业可见', () => {
  const src = readSrc('../src/app/panels/TerminalPanel.tsx');
  // 不可见暂停：usePanelVisible 参与轮询 effect 的早退条件（本地可见性由宿主经 visible prop 传入）
  assert.match(src, /usePanelVisible\(visible\)/);
  assert.match(src, /if \(!term \|\| !activeId \|\| !panelVisible\) return;/);
  // 恢复时立即补一轮（tick 先跑再挂 interval），从各自游标增量读
  assert.match(src, /void tick\(\);/);
  assert.match(src, /readSession\(view\.info\.sessionId, view\.next, 4000\)/);
  // 回显上限
  assert.match(src, /ECHO_KEEP_CHARS/);
  assert.match(src, /function clipEcho/, '超出上限的回显要裁剪');
  // 后台作业：列表 / 增量日志 / 停止 / 运行中计数
  assert.match(src, /pt-jobs-toggle/);
  assert.match(src, /term\.stopJob\(jobId\)/);
  assert.match(src, /term\.jobOutput\(j\.jobId, since, 0, JOB_LOG_CHARS\)/);
  assert.match(src, /runningJobs\.length/, '运行中作业数应可见');
});

test('3A：usePanelVisible 叠加 document 前后台，导出为公共 hook', () => {
  const src = readSrc('../src/app/usePanelVisible.ts');
  assert.match(src, /export function usePanelVisible/);
  assert.match(src, /document\.hidden/, '必须叠加 document 前后台状态');
  assert.match(src, /visibilitychange/);
  assert.match(src, /localVisible && docVisible/, '本地可见性与前后台取与');
});

test('3A：终端 CSS 拆为组件按需 import 的专用文件（轻量版不打包）', () => {
  const tsx = readSrc('../src/app/panels/TerminalPanel.tsx');
  assert.match(tsx, /import '\.\/terminal\.css'/, 'TerminalPanel 应 import 专用 css');
  assert.ok(fs.existsSync(new URL('../src/app/panels/terminal.css', import.meta.url)), 'terminal.css 应存在');
  const css = readSrc('../src/app/panels/terminal.css');
  assert.match(css, /\.pt-env-label/, '环境状态标签样式');
  assert.match(css, /\.pt-jobs\b/, '后台作业面板样式');
  // 主样式表里不应再残留终端 pt- 专属规则
  const main = readSrc('../src/styles.css');
  assert.ok(!/\.pt-root \{/.test(main), 'styles.css 不应再含 .pt-root（已拆到 terminal.css）');
});

test('3A：BehaviorPage 终端段落显示 environmentLabel 同口径环境状态', () => {
  const src = readSrc('../src/app/settings/BehaviorPage.tsx');
  assert.match(src, /environmentLabel\(termStatus\)/);
  assert.match(src, /检测中…/, '状态没拿到之前不能装成就绪');
});
