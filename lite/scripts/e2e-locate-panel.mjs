// locate-map 新面板 e2e 冒烟：六 tab 渲染 + 切换 + 地图引擎挂载
// 用法：先登录拿 SID 存 /tmp/plite-sid.txt，再 node scripts/e2e-locate-panel.mjs
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
async function loadPuppeteer() {
  try { return (await import('puppeteer-core')).default; } catch {}
  const fs0 = await import('node:fs');
  const cands = [
    'C:/Users/28409/node_modules/puppeteer-core',
    'C:/Users/28409/AppData/Roaming/npm/node_modules/puppeteer-core',
  ];
  for (const p of cands) {
    if (fs0.existsSync(p)) {
      return (await import(`file:///${p}/lib/puppeteer/puppeteer-core.js`)).default;
    }
  }
  throw new Error('puppeteer-core not found');
}
const puppeteer = await loadPuppeteer();
const fs = await import('node:fs');
const chromePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(p=>fs.existsSync(p));
const browser = await puppeteer.launch({ executablePath: chromePath, headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 420, height: 800, isMobile: true, hasTouch: true });
const SID = fs.readFileSync('/tmp/plite-sid.txt','utf8').trim();
await page.goto('http://127.0.0.1:5000/', { waitUntil: 'networkidle2', timeout: 30000 });
await page.setCookie({ name:'plite.sid', value:SID, domain:'127.0.0.1', path:'/' });
await page.goto('http://127.0.0.1:5000/', { waitUntil: 'networkidle2', timeout: 30000 });
await new Promise(r=>setTimeout(r,2500));

const results=[]; const check=(n,ok,x='')=>{results.push({ok});console.log(`${ok?'✓':'✗'} ${n}${x?' — '+x:''}`);};

// 打开 locate-map 面板：设置 localStorage 激活 key + 刷新
await page.evaluate(()=>{
  localStorage.setItem('plite.slot.active.panel', 'locate-map:LocatePanel');
});
await page.reload({ waitUntil: 'networkidle2' });
await new Promise(r=>setTimeout(r,3000));
const hasLm = await page.evaluate(()=>!!document.querySelector('.lm-tabs'));
check('locate-map 面板挂载', hasLm);

// 六 tab
const tabs = await page.$$eval('.lm-tab', els=>els.map(e=>e.textContent.trim()));
check('六 tab 渲染', tabs.length===6, tabs.join('|'));
check('tab 顺序含设置最后', tabs[5]==='设置', tabs[5]||'');

// 切换各 tab
for(let i=0;i<6;i++){
  await page.evaluate((idx)=>{const t=document.querySelectorAll('.lm-tab')[idx]; if(t) t.click();}, i);
  await new Promise(r=>setTimeout(r,300));
  const active = await page.$eval('.lm-tab.on', e=>e.textContent.trim()).catch(()=>'');
  check(`tab 切到 ${tabs[i]||i}`, active===tabs[i], active);
}

// 地图页地图容器
await page.evaluate(()=>{const t=document.querySelectorAll('.lm-tab')[0]; if(t)t.click();});
await new Promise(r=>setTimeout(r,1000));
const hasMapWrap = await page.$eval('.lm-mapwrap', e=>!!e).catch(()=>false);
check('地图页地图容器存在', hasMapWrap);

console.log(`\n=== 结果: ${results.filter(r=>r.ok).length}/${results.length} 过 ===`);
await browser.close();
