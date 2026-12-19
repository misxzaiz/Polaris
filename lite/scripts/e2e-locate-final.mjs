import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
async function loadPuppeteer(){
  try { return (await import('puppeteer-core')).default; } catch {}
  const fs0 = await import('node:fs');
  for (const p of ['C:/Users/28409/node_modules/puppeteer-core']) if (fs0.existsSync(p)) return (await import(`file:///${p}/lib/puppeteer/puppeteer-core.js`)).default;
  throw new Error('puppeteer-core not found');
}
const puppeteer = await loadPuppeteer();
const fs = await import('node:fs');
const chromePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(p=>fs.existsSync(p));
const SID = fs.readFileSync('/tmp/plite-sid.txt','utf8').trim();
const browser = await puppeteer.launch({ executablePath: chromePath, headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 420, height: 800, isMobile: true, hasTouch: true });
const tileReqs = [];
page.on('response', r => { if (r.url().includes('/api/locate/tiles')) tileReqs.push({ url: r.url(), status: r.status() }); });
await page.goto('http://127.0.0.1:5000/', { waitUntil: 'domcontentloaded', timeout: 30000 });
await page.setCookie({ name:'plite.sid', value:SID, domain:'127.0.0.1', path:'/' });
await page.goto('http://127.0.0.1:5000/', { waitUntil: 'domcontentloaded', timeout: 30000 });
await new Promise(r=>setTimeout(r,3000));
await page.evaluate(()=>{ localStorage.setItem('plite.slot.active.panel', 'locate-map:LocatePanel'); localStorage.removeItem('lm.search.hist'); });
await page.reload({ waitUntil: 'domcontentloaded' });
await new Promise(r=>setTimeout(r,3500));
const results=[]; const check=(n,ok,x='')=>{results.push(ok);console.log(`${ok?'✓':'✗'} ${n}${x?' — '+x:''}`);};
const hasPanel = await page.evaluate(()=>!!document.querySelector('.lm-tabs'));
check('面板挂载', hasPanel);
// 六 tab
const tabs = await page.$$eval('.lm-tab', els=>els.map(e=>e.textContent.trim()));
check('六 tab 含设置最后', tabs.length===6 && tabs[5]==='设置', tabs.join('|'));
// 地图页瓦片
await page.evaluate(()=>{const t=document.querySelectorAll('.lm-tab')[0]; if(t)t.click();});
await new Promise(r=>setTimeout(r,5000));
const mapInfo = await page.evaluate(()=>{
  const w=document.querySelector('.lm-mapwrap'); if(!w) return {has:false};
  const tiles=[...w.querySelectorAll('img.lm-tile')];
  return {has:true, imgs:tiles.length, loaded:tiles.filter(t=>t.complete&&t.naturalWidth>0).length};
});
check('地图瓦片加载', mapInfo.has && mapInfo.imgs>0 && mapInfo.loaded===mapInfo.imgs, `${mapInfo.imgs}/${mapInfo.loaded}`);
// 卫星图切换：点卫星图按钮，检查瓦片层含 sat+lbl
const satBtn = await page.$eval('.lm-btn', b=>b.textContent).catch(()=>'');
await page.evaluate(()=>{const b=[...document.querySelectorAll('.lm-btn')].find(x=>x.textContent.includes('卫星图')); if(b)b.click();});
await new Promise(r=>setTimeout(r,4000));
const satInfo = await page.evaluate(()=>{
  const w=document.querySelector('.lm-mapwrap'); if(!w) return {};
  const srcs=[...w.querySelectorAll('img.lm-tile')].map(t=>(t.src||'').split('layer=')[1]);
  return {hasSat:srcs.includes('sat'), hasLbl:srcs.includes('lbl')};
});
check('卫星图含 sat+lbl 双图层', satInfo.hasSat && satInfo.hasLbl, JSON.stringify(satInfo));
// 搜索历史：切到搜索 tab，输入关键词搜索两次
await page.evaluate(()=>{const t=document.querySelectorAll('.lm-tab')[1]; if(t)t.click();});
await new Promise(r=>setTimeout(r,500));
await page.evaluate(()=>{const i=document.querySelector(".lm-searchbar .lm-input"); if(i){const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set; s.call(i,"深圳北站"); i.dispatchEvent(new Event("input",{bubbles:true}));}});
await page.evaluate(()=>{const b=[...document.querySelectorAll('.lm-btn')].find(x=>x.textContent==='搜索'); if(b)b.click();});
await new Promise(r=>setTimeout(r,2500));
await page.evaluate(()=>{const i=document.querySelector('.lm-searchbar .lm-input'); if(i)i.value='';});
await page.evaluate(()=>{const i=document.querySelector(".lm-searchbar .lm-input"); if(i){const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set; s.call(i,"世界之窗"); i.dispatchEvent(new Event("input",{bubbles:true}));}});
await page.evaluate(()=>{const b=[...document.querySelectorAll('.lm-btn')].find(x=>x.textContent==='搜索'); if(b)b.click();});
await new Promise(r=>setTimeout(r,2500));
const histInfo = await page.evaluate(()=>{
  const chips=[...document.querySelectorAll('.lm-hist-chip')].map(c=>c.textContent.trim());
  return {count:chips.length, chips};
});
check('搜索历史记录', histInfo.count>=1, JSON.stringify(histInfo.chips.slice(0,3)));
check('历史含最新搜索', histInfo.chips[0]==='世界之窗' || histInfo.chips.includes('世界之窗'), histInfo.chips.join('|'));
// 清除历史
await page.evaluate(()=>{const b=[...document.querySelectorAll('.lm-hist-btn')].find(x=>x.textContent==='清除'); if(b)b.click();});
await new Promise(r=>setTimeout(r,500));
const histCleared = await page.evaluate(()=>document.querySelectorAll('.lm-hist-chip').length===0);
check('清除历史', histCleared);
console.log(`\n=== 结果: ${results.filter(Boolean).length}/${results.length} 过 ===`);
await browser.close();
