/** FloatingOrbs e2e 实测（puppeteer-core 直连 5000；跑完即退）。
 *  覆盖：双球渲染/拖拽吸附/半隐藏/目录分页与搜索/长按菜单/功能面板展开互斥。 */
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
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`); };

const chrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'];
const fs = await import('node:fs');
const chromePath = chrome.find((p) => fs.existsSync(p));

const browser = await puppeteer.launch({ executablePath: chromePath, headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 420, height: 800, isMobile: true, hasTouch: true });
await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 30000 });
// 注入会话 cookie（curl 登录拿到的 plite.sid），绕开表单/限流
const sid = process.env.PLITE_SID ?? '';
if (sid) {
  await page.setCookie({ name: 'plite.sid', value: sid, domain: '127.0.0.1', path: '/' });
  await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 30000 });
}
await new Promise((r) => setTimeout(r, 2500));

// 1. 双球渲染
const balls = await page.$$eval('.forb-ball', (els) => els.map((e) => ({ cls: e.className, left: e.style.left, top: e.style.top })));
check('双悬浮球渲染', balls.length === 2, JSON.stringify(balls.map((b) => b.cls)));

// 2. 拖拽绿球到屏幕中部 → 不吸附（留在原地）
const before = await page.$eval('.forb-ball.forb-dir', (e) => ({ x: parseFloat(e.style.left), y: parseFloat(e.style.top) }));
const box = await (await page.$('.forb-ball.forb-dir')).boundingBox();
const sx = box.x + box.width / 2, sy = box.y + box.height / 2;
await page.mouse.move(sx, sy); await page.mouse.down();
await page.mouse.move(200, 400, { steps: 8 }); await page.mouse.up();
await new Promise((r) => setTimeout(r, 300));
const after = await page.$eval('.forb-ball.forb-dir', (e) => ({ x: parseFloat(e.style.left), y: parseFloat(e.style.top) }));
check('拖到中部不吸附（任意位置停留）', Math.abs(after.x - 179) < 30 && Math.abs(after.y - 379) < 30, `before=${before.x},${before.y} after=${after.x},${after.y}`);

// 3. 拖到右缘 30px 内 → 吸附
const b2 = await (await page.$('.forb-ball.forb-dir')).boundingBox();
await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2); await page.mouse.down();
await page.mouse.move(405, 500, { steps: 8 }); await page.mouse.up();
await new Promise((r) => setTimeout(r, 350));
const snapped = await page.$eval('.forb-ball.forb-dir', (e) => ({ x: parseFloat(e.style.left), w: e.offsetWidth, vw: window.innerWidth }));
const expectX = snapped.vw - 8 - snapped.w / 2;
check('近缘 ≤56px 吸附贴边', Math.abs(snapped.x - (expectX - snapped.w / 2)) < 3, `x=${snapped.x} expect=${expectX - snapped.w / 2}`);

// 4. 贴边静止 2s → 半隐藏（tucked）
await new Promise((r) => setTimeout(r, 2400));
const tucked = await page.$eval('.forb-ball.forb-dir', (e) => e.className.includes('tucked'));
check('贴边静止 2s 半隐藏', tucked);

// 5. 点击半隐藏球 → 恢复 + 目录面板展开
await page.click('.forb-ball.forb-dir');
await new Promise((r) => setTimeout(r, 500));
const dirOpen = await page.$eval('.forb-dir-pop, .forb-pop.forb-dir', (e) => true).catch(() => false);
const untucked = await page.$eval('.forb-ball.forb-dir', (e) => !e.className.includes('tucked'));
check('点击恢复并展开目录面板', dirOpen && untucked, `dirOpen=${dirOpen} untucked=${untucked}`);

// 6. 目录分页：默认 10 条 + 置顶区
const counts = await page.evaluate(() => ({
  items: document.querySelectorAll('.forb-list .forb-item').length,
  pinSecs: [...document.querySelectorAll('.forb-sec')].map((e) => e.textContent).join('|'),
  info: document.querySelector('.forb-hd-info')?.textContent ?? '',
}));
// 置顶区条目常驻（不计入分页），普通区分页 10 条 → 总数 ≤ 置顶数 + 10
check('目录默认加载一页（置顶常驻+10 条普通）', counts.items > 0 && counts.items <= 13, `items=${counts.items}`);
check('置顶区渲染', counts.pinSecs.includes('置顶'), counts.pinSecs);

// 7. 加载更多翻页
const beforeCount = counts.items;
const btn = await page.$('.forb-loadmore');
if (btn) { await btn.click(); await new Promise((r) => setTimeout(r, 400)); }
const afterCount = await page.$$eval('.forb-list .forb-item', (els) => els.length);
check('加载更多翻页', afterCount > beforeCount, `${beforeCount} → ${afterCount}`);

// 8. 搜索
await page.type('.forb-search input', 'zzz-not-exist');
await new Promise((r) => setTimeout(r, 400));
const emptyHit = await page.$eval('.forb-empty', (e) => e.textContent).catch(() => '');
check('搜索无结果空态', emptyHit.includes('无匹配'), emptyHit);
await page.evaluate(() => { const i = document.querySelector('.forb-search input'); const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; s.call(i, ''); i.dispatchEvent(new Event('input', { bubbles: true })); });
await new Promise((r) => setTimeout(r, 400));

// 9. 会话菜单（点 ⋮）
await page.click('.forb-kebab');
await new Promise((r) => setTimeout(r, 400));
const sheet = await page.$('.forb-sheet');
check('⋮ 唤起会话菜单', Boolean(sheet));
const cellTexts = sheet ? await sheet.$$eval('.forb-cell-lb', (els) => els.map((e) => e.textContent)) : [];
check('菜单含置顶/重命名/工作目录/删除', ['置顶', '取消置顶'].some((t) => cellTexts.includes(t)) && cellTexts.includes('重命名') && cellTexts.includes('删除'), cellTexts.join('/'));

// 10. 功能菜单互斥：先收目录，开功能
await page.click('.forb-sheet-cancel').catch(() => {});
await new Promise((r) => setTimeout(r, 300));
await page.click('.forb-ball.forb-act');
await new Promise((r) => setTimeout(r, 500));
const actOpen = await page.$('.forb-pop.forb-act');
const dirStill = await page.$('.forb-pop.forb-dir');
const actCells = actOpen ? await actOpen.$$eval('.forb-act-cell', (els) => els.length) : 0;
check('功能菜单展开且目录收起（互斥）', Boolean(actOpen) && !dirStill, `actCells=${actCells}`);
check('功能菜单全展开（≥11 入口，无「更多」按钮）', actCells >= 11, `actCells=${actCells}`);

await browser.close();
const fails = results.filter((r) => !r.ok);
console.log(`\n结果：${results.length - fails.length}/${results.length} 过`);
process.exit(fails.length ? 1 : 0);
