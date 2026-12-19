// 最终完整 e2e：拖拽保存位置 → 重载校验记忆 → 面板/菜单全交互
import { createRequire } from 'node:module';
/** puppeteer-core 动态探测：根 node_modules 优先，回退全局 npm 缓存旁路（browser-lite 已移除） */
async function loadPuppeteer() {
  try { return (await import('puppeteer-core')).default; } catch { /* 根依赖未装 */ }
  const { execSync } = await import('node:child_process');
  const root = execSync('npm root -g', { encoding: 'utf8' }).trim();
  return (await import(`file:///${root.replace(/\/g, '/')}/puppeteer-core/lib/esm/puppeteer/puppeteer.core.js`)).default;
}
const puppeteer = await loadPuppeteer();
const fs = await import('node:fs');
const chromePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(p=>fs.existsSync(p));
const browser = await puppeteer.launch({ executablePath: chromePath, headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 420, height: 800, isMobile: true, hasTouch: true });
await page.goto('http://127.0.0.1:5000/', { waitUntil: 'networkidle2', timeout: 30000 });
await page.setCookie({ name:'plite.sid', value:process.env.PLITE_SID, domain:'127.0.0.1', path:'/' });
await page.goto('http://127.0.0.1:5000/', { waitUntil: 'networkidle2', timeout: 30000 });
await new Promise(r=>setTimeout(r,2500));
const results=[]; const check=(n,ok,x='')=>{results.push({ok});console.log(`${ok?'✓':'✗'} ${n}${x?' — '+x:''}`);};
const poke = async (sel) => page.evaluate((s)=>{const b=document.querySelector(s);const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};}, sel).then(p=>{page.mouse.move(p.x,p.y);page.mouse.down();page.mouse.up();});

// 1. 双球 + 不重叠
const balls = await page.$$eval('.forb-ball', els=>els.map(e=>({left:e.style.left,top:e.style.top})));
check('双悬浮球渲染', balls.length===2);
check('两球初始不重叠', balls.length===2 && balls[0].top!==balls[1].top, balls.map(b=>b.top).join(' vs '));

// 2. 拖到中部 → 任意位置停留 + localStorage 记忆
const b0 = await page.evaluate(()=>{const r=document.querySelector('.forb-ball.forb-dir').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};});
await page.mouse.move(b0.x,b0.y); await page.mouse.down();
await page.mouse.move(200,350,{steps:8}); await page.mouse.up();
await new Promise(r=>setTimeout(r,450));
const after = await page.$eval('.forb-ball.forb-dir', e=>({x:parseFloat(e.style.left),y:parseFloat(e.style.top)}));
check('拖到中部不吸附（任意位置停留）', Math.abs(after.x-179)<30 && Math.abs(after.y-329)<40, JSON.stringify(after));
const saved1 = await page.evaluate(()=>localStorage.getItem('chat-lite.fab.pos.v1'));
check('位置 localStorage 记忆（dir）', Boolean(saved1&&saved1.includes('"dir"')), (saved1??'').slice(0,50));

// 3. 刷新后位置还原
await page.reload({ waitUntil:'networkidle2' });
await new Promise(r=>setTimeout(r,2000));
const restored = await page.$eval('.forb-ball.forb-dir', e=>({x:parseFloat(e.style.left),y:parseFloat(e.style.top)}));
check('刷新后位置还原', Math.abs(restored.x-after.x)<2 && Math.abs(restored.y-after.y)<2, JSON.stringify(restored));

// 4. 拖到右缘 ≤56px → 吸附
const b1 = await page.evaluate(()=>{const r=document.querySelector('.forb-ball.forb-dir').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};});
await page.mouse.move(b1.x,b1.y); await page.mouse.down();
await page.mouse.move(405,500,{steps:8}); await page.mouse.up();
await new Promise(r=>setTimeout(r,400));
const sn = await page.$eval('.forb-ball.forb-dir', e=>({x:parseFloat(e.style.left),w:e.offsetWidth,vw:innerWidth}));
check('近缘≤56px 吸附贴边', Math.abs(sn.x-(sn.vw-8-sn.w))<3, `x=${sn.x}`);
const ballXBeforeOpen = sn.x; // 开面板前的吸附位（第 6 步球应保持这里不动）

// 5. 贴边静止 2s 半隐藏
await new Promise(r=>setTimeout(r,2400));
check('贴边静止 2s 半隐藏', await page.$eval('.forb-ball.forb-dir', e=>e.className.includes('tucked')));

// 6. 点击恢复+展开目录（球保持原位；面板锚定球旁：球在面板左缘外 6px，面板顶部 1/4 对准球心）
await poke('.forb-ball.forb-dir');
await new Promise(r=>setTimeout(r,600));
const popBox = await page.evaluate(()=>{const p=document.querySelector('.forb-pop.forb-dir');if(!p)return null;const r=p.getBoundingClientRect();return {l:r.left,r:r.right,t:r.top,b:r.bottom};});
const ballBox = await page.evaluate(()=>{const b=document.querySelector('.forb-ball.forb-dir');if(!b)return null;const r=b.getBoundingClientRect();return {l:r.left,r:r.right,t:r.top,b:r.bottom};});
check('点击恢复并展开目录', popBox!==null && await page.$eval('.forb-ball.forb-dir', e=>!e.className.includes('tucked')));
check('球保持原位（不被面板吸走）', !!popBox&&!!ballBox && Math.abs(ballBox.l - ballXBeforeOpen) < 2, `ballL=${ballBox?.l.toFixed(0)} before=${ballXBeforeOpen}`);
check('面板贴球左缘外≈6px（球在面板右侧）', !!popBox&&!!ballBox && Math.abs(popBox.r - ballBox.l + 6) < 10, `gap=${(ballBox.l-popBox.r).toFixed(1)}`);
// 面板顶部 1/4 对准球心：panelTop = ballCy - H/4，越出底部安全区（vh-90-H）时钳制
{
  const vh=await page.evaluate(()=>innerHeight);
  const panelH=Math.min(540, vh*0.74);
  const ballCy=(ballBox.t+ballBox.b)/2;
  const expectTop=Math.min(ballCy - panelH/4, vh-90-panelH);
  check('面板顶部1/4对准球心（越界按底部安全区钳制）', Math.abs(popBox.t-expectTop)<12, `panelTop=${popBox.t.toFixed(0)} expectTop=${expectTop.toFixed(0)}`);
}

// 7. 分页
const c0 = await page.$$eval('.forb-list .forb-item', els=>els.length);
check('首屏=置顶常驻+10 条', c0>10&&c0<=13, `items=${c0}`);
await page.evaluate(()=>{const b=document.querySelector('.forb-loadmore');if(b)b.click();});
await new Promise(r=>setTimeout(r,450));
const c1 = await page.$$eval('.forb-list .forb-item', els=>els.length);
check('加载更多翻页', c1>c0, `${c0}→${c1}`);

// 8. 搜索
await page.type('.forb-search input','zzz-not-exist');
await new Promise(r=>setTimeout(r,450));
check('搜索空态', (await page.$eval('.forb-empty',e=>e.textContent).catch(()=>'')).includes('无匹配'));
await page.evaluate(()=>{const i=document.querySelector('.forb-search input');const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;s.call(i,'');i.dispatchEvent(new Event('input',{bubbles:true}));});
await new Promise(r=>setTimeout(r,450));

// 9. ⋮ 菜单
await page.evaluate(()=>document.querySelector('.forb-kebab').click());
await new Promise(r=>setTimeout(r,450));
const cells = await page.$$eval('.forb-sheet .forb-cell-lb', els=>els.map(e=>e.textContent)).catch(()=>[]);
check('⋮ 唤起菜单且能力齐', cells.length>=4 && cells.some(t=>t==='置顶'||t==='取消置顶') && cells.includes('重命名') && cells.includes('删除'), cells.join('/'));
await page.evaluate(()=>{const c=document.querySelector('.forb-sheet-cancel');if(c)c.click();});
await new Promise(r=>setTimeout(r,350));

// 10. 长按
const lp = await page.evaluate(()=>{const i=document.querySelector('.forb-list .forb-item');const r=i.getBoundingClientRect();return {x:r.x+20,y:r.y+10};});
await page.mouse.move(lp.x,lp.y); await page.mouse.down();
await new Promise(r=>setTimeout(r,750)); await page.mouse.up();
await new Promise(r=>setTimeout(r,450));
check('长按唤起菜单', await page.$('.forb-sheet')!==null);
// 10b. 菜单必须盖住目录面板（2026-12-07 回归：菜单曾 portal 到 overlay-root 被 overlay-global 里的面板挡住）
const sheetOnTop = await page.evaluate(()=>{
  const s=document.querySelector('.forb-sheet'); if(!s) return false;
  const r=s.getBoundingClientRect();
  const hit=document.elementFromPoint(r.x+r.width/2, r.y+8);
  return Boolean(hit && s.contains(hit));
});
check('菜单不被目录面板挡住（命中检测）', sheetOnTop);
await page.evaluate(()=>{const c=document.querySelector('.forb-sheet-cancel');if(c)c.click();});
await new Promise(r=>setTimeout(r,350));

// 11. 功能菜单互斥
await poke('.forb-ball.forb-act');
await new Promise(r=>setTimeout(r,900));
const actOpen = await page.$('.forb-pop.forb-act');
const dirGone = await page.$('.forb-pop.forb-dir');
const actCells = actOpen? await actOpen.$$eval('.forb-act-cell', els=>els.length):0;
const gridCols = actOpen? await actOpen.$eval('.forb-act-grid', el=>getComputedStyle(el).gridTemplateColumns.split(' ').length):0;
check('功能菜单展开且目录收起（互斥）', Boolean(actOpen)&&!dirGone, `cells=${actCells}`);
check('全展开 ≥11 项且一行三格', actCells>=11&&gridCols===3, `cells=${actCells} cols=${gridCols}`);
// 防重叠：球在右缘时功能面板不得与球相交
const noOverlap = await page.evaluate(()=>{
  const b=document.querySelector('.forb-ball.forb-act'); const p=document.querySelector('.forb-pop.forb-act');
  if(!b||!p) return false;
  const br=b.getBoundingClientRect(), pr=p.getBoundingClientRect();
  return pr.right <= br.left + 0.5 || pr.left >= br.right - 0.5;
});
check('面板不压球（防重叠）', noOverlap);
await page.evaluate(()=>document.querySelector('.forb-act-cell').click());
await new Promise(r=>setTimeout(r,300));

await browser.close();
const fails=results.filter(r=>!r.ok).length;
console.log(`\n结果：${results.length-fails}/${results.length} 过`);
process.exit(fails?1:0);
