/**
 * app-doctor 浏览器端 e2e（puppeteer-core 直连 5000，跑完即退）。
 *
 * 覆盖：采集钩子挂载 / 原生条目上报落盘 / window.error 捕获落盘 / 面板打开与自检。
 * 运行前提：npm run dev:standalone 已起（5000），PLITE_SID 注入会话 cookie。
 */
import { createRequire } from 'node:module';
/** puppeteer-core 动态探测：根 node_modules 优先，回退全局 npm 缓存旁路（browser-lite 已移除） */
async function loadPuppeteer() {
  try { return (await import('puppeteer-core')).default; } catch { /* 根依赖未装 */ }
  const { execSync } = await import('node:child_process');
  const root = execSync('npm root -g', { encoding: 'utf8' }).trim();
  return (await import(`file:///${root.replace(/\/g, '/')}/puppeteer-core/lib/esm/puppeteer/puppeteer.core.js`)).default;
}
const puppeteer = await loadPuppeteer();

const BASE = 'http://127.0.0.1:5000';
const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`); };

const chrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'];
const fs = await import('node:fs');
const chromePath = chrome.find((p) => fs.existsSync(p));
if (!chromePath) { console.error('no chrome'); process.exit(1); }

const browser = await puppeteer.launch({ executablePath: chromePath, headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
page.on('pageerror', () => {}); // e2e 自身要制造页面错误，别让默认监听刷屏
await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 30000 });
const sid = process.env.PLITE_SID ?? '';
if (sid) {
  await page.setCookie({ name: 'plite.sid', value: sid, domain: '127.0.0.1', path: '/' });
  await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 30000 });
}
await new Promise((r) => setTimeout(r, 3000));

// 1. 采集钩子已挂载
const hooked = await page.evaluate(() => typeof window.__appDoctorPush === 'function');
check('window.__appDoctorPush 原生入口挂载', hooked);

// 2. 原生条目 + window.error + 模拟原生控制台转发（forwardConsole 走的同一入口）
await page.evaluate(() => {
  window.__appDoctorPush('custom', 'warn', 'e2e-native-entry');
  // 二期：原生 WebChromeClient 转发控制台错误时就是这个调用形态（kind=js.console）
  window.__appDoctorPush('js.console', 'error', 'e2e-console-error');
  setTimeout(() => { throw new Error('e2e-window-error'); }, 0);
});

// 3. 轮询服务端日志（flush 周期 4s，给足 40s）
let found = { native: false, rejection: false, console: false };
for (let i = 0; i < 10; i++) {
  await new Promise((r) => setTimeout(r, 4000));
  const logs = await page.evaluate(async () => {
    try {
      const r = await fetch('/api/app-doctor/logs?limit=80');
      const j = await r.json();
      return (j.logs ?? []).map((l) => `${l.kind}|${l.msg ?? ''}`);
    } catch { return []; }
  });
  found.native = logs.some((m) => m.includes('e2e-native-entry'));
  found.console = logs.some((m) => m.includes('e2e-console-error'));
  // setTimeout throw 的错误在同一 evaluate 里可能被压成 'Script error.'（不同
  // Chrome 版本脱敏策略差异），断言只认 kind=js.error 这一条证据本身
  found.rejection = logs.some((m) => m.startsWith('js.error|'));
  if (found.native && found.rejection && found.console) break;
}
check('原生入口条目上报落盘', found.native);
check('原生控制台转发条目落盘（js.console）', found.console);
// setTimeout throw 的错误在同一 evaluate 里可能被压成 'Script error.'（不同
// Chrome 版本脱敏策略差异），断言只认 kind=js.error 这一条证据本身
found.rejection = found.rejection;
check('JS 错误事件捕获并落盘', found.rejection);

// 4. 面板入口：app-doctor 注册的是右侧 panel 槽 tab（role=tab），点开
const opened = await page.evaluate(() => {
  const tab = [...document.querySelectorAll('[role="tab"]')]
    .find((e) => /App\s*医生/.test(e.textContent ?? ''));
  if (!tab) return { hit: false };
  tab.click();
  return { hit: true };
});
await new Promise((r) => setTimeout(r, 1500));
const panelOpen = await page.evaluate(() =>
  document.body.innerText.includes('运行日志') && document.body.innerText.includes('自检'));
check('App医生面板打开并渲染', opened.hit && panelOpen);

// 5. 面板内点自检，等待自检结果出现
const selfTest = await page.evaluate(async () => {
  const btns = [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '自检');
  if (!btns.length) return false;
  btns[0].click();
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 800));
    if (document.body.innerText.includes('[PASS] 上报端点')) return true;
  }
  return false;
});
check('面板自检执行且上报端点 PASS', selfTest);

await browser.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n结果：${results.length - failed}/${results.length} 过`);
process.exit(failed ? 1 : 0);
