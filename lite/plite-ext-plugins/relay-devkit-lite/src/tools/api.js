// tools/api.js — API 请求客户端：多 tab、集合/分组、环境变量、cURL 导入导出、跨域代理、响应渲染编排。
// import 时即绑定 #viewApi 内的事件；initApi() 负责载入状态并首渲染（由 main.js 调用）。
// 面板模式（宿主 http-gateway 可用）：发送走 capHttpRequest 经宿主转发目标 URL——禁发头（Cookie/UA/Referer）
// 直接携带、无 CORS/混合内容限制、二进制 base64 返回；非宿主环境回退原 fetch + /__proxy 代理。
import { $, $$, uid, esc, el, METHODS, bytes, ms, methodColor, setStatus, copy } from '../core/dom.js';
import { BINARY, tryJSON } from '../core/http.js';
import { capHttpRequest, hostCapHttpAvailable } from '../core/cap-http.js';
import { getByPath, collectPaths, viewRaw, viewObject, viewTable, toggleRawWrap, filterBar } from '../core/json-view.js';
import { currentView } from '../core/router.js';

/* ===================== 状态 + 持久化 ===================== */
const LS_TABS='relay.tabs.v2', LS_COL='relay.collections.v2', LS_ENV='relay.envs.v2', LS_UI='relay.ui.v2';
let state={ tabs:[], activeTab:null, collections:[], envs:[], activeEnv:null };
let ui={ sideCollapsed:false, layout:'v', reqH:240, reqW:520, proxyOn:false, timeoutMs:120000 };
// 面板模式：代理 URL 改为绝对地址（插件面板无同源后端）
let _panelMode=false, _proxyBase='http://127.0.0.1:9860';
export function setApiPanelMode(on,proxyBase){ _panelMode=!!on; if(proxyBase)_proxyBase=proxyBase; if(on&&!canUseCap())ui.proxyOn=true; }
// 面板模式 + 宿主 http-gateway 可用：经宿主转发目标，无需本地 /__proxy 中继
function canUseCap(){ return _panelMode && hostCapHttpAvailable(); }

/* http-gateway 返回 base64 二进制 → Blob（供 blobUrl 预览/下载） */
function b64ToBlob(b64, ct){
  try{
    const bin=atob(b64); const u8=new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++) u8[i]=bin.charCodeAt(i);
    return new Blob([u8],{type:ct||'application/octet-stream'});
  }catch(e){ return null; }
}
/* 响应字节数估算：base64 解码长度 / 文本 UTF-8 长度 */
function respSize(ct, body, isBase64){
  if(!body) return 0;
  if(isBase64){ const pad=(body.match(/=+$/)||[''])[0].length; return Math.floor(body.length*3/4)-pad; }
  return new TextEncoder().encode(body).length;
}

const blankRow = ()=>({id:uid(),on:true,k:'',v:''});

/* 浏览器 fetch 禁发头（forbidden header names + Sec- 前缀）。
 * 直连时这些头会被浏览器静默剥离（UI 无感知丢失）；代理模式下改道 X-Relay-H-<原名>，
 * 由本地中继还原为真实头转发，实现与 Apifox 等原生客户端等效的发送能力。 */
const BROWSER_STRIP=/^(cookie|cookie2|user-agent|referer|origin|host|date|dnt|set-cookie|te|trailer|transfer-encoding|upgrade|via|proxy-.*|sec-.*|accept-encoding|content-length)$/i;
function newTab(seed){
  return Object.assign({
    id:uid(), name:'未命名请求', savedId:null, dirty:false,
    method:'GET', url:'', params:[blankRow()], headers:[blankRow()],
    bodyType:'none', body:'', formBody:[blankRow()],
    reqTab:'params', respView:'object', respPath:'', respFilter:'', tableSel:null,
    prettyCells:true, colW:{}, treeOpen:'auto', hiddenCols:{}, sort:{}, colOrder:{},
    response:null
  }, seed||{});
}
const activeTab = ()=> state.tabs.find(t=>t.id===state.activeTab);

export function persist(){
  const tabs=state.tabs.map(t=>{const c={...t};delete c.response;return c;});
  try{
    localStorage.setItem(LS_TABS, JSON.stringify({tabs,activeTab:state.activeTab}));
    localStorage.setItem(LS_COL, JSON.stringify(state.collections));
    localStorage.setItem(LS_ENV, JSON.stringify({envs:state.envs,activeEnv:state.activeEnv}));
    localStorage.setItem(LS_UI, JSON.stringify(ui));
  }catch(e){ setStatus('本地保存失败：'+e.message,'err'); }
}
function load(){
  try{ const t=JSON.parse(localStorage.getItem(LS_TABS)||'null'); if(t&&t.tabs&&t.tabs.length){ state.tabs=t.tabs.map(x=>newTab(x)); state.activeTab=t.activeTab; } }catch(e){}
  try{ const c=JSON.parse(localStorage.getItem(LS_COL)||'null'); if(Array.isArray(c)) state.collections=c; }catch(e){}
  try{ const en=JSON.parse(localStorage.getItem(LS_ENV)||'null'); if(en){ state.envs=en.envs||[]; state.activeEnv=en.activeEnv||null; } }catch(e){}
  try{ const u=JSON.parse(localStorage.getItem(LS_UI)||'null'); if(u) ui=Object.assign(ui,u); }catch(e){}
  // 超时容错：历史存储可能无 timeuxMs 或类型异常，统一回落默认 120s
  if(typeof ui.timeoutMs!=='number' || !Number.isFinite(ui.timeoutMs) || ui.timeoutMs<0) ui.timeoutMs=120000;
  if(!state.collections.length || !state.envs.length) seed();
  if(!state.tabs.length){ const t=newTab(); state.tabs=[t]; state.activeTab=t.id; }
  if(!activeTab()) state.activeTab=state.tabs[0].id;
}
function sreq(name,method,url,extra){ return Object.assign({id:uid(),name,method,url,params:[blankRow()],headers:[blankRow()],bodyType:'none',body:'',formBody:[blankRow()]},extra||{}); }
function seed(){
  if(!state.envs.length){
    const demo={id:uid(),name:'Demo · jsonplaceholder',baseUrl:'https://jsonplaceholder.typicode.com',vars:[{id:uid(),on:true,k:'token',v:'demo-token-123'}]};
    const local={id:uid(),name:'本地 Local',baseUrl:'http://127.0.0.1:8080',vars:[blankRow()]};
    state.envs=[demo,local]; state.activeEnv=demo.id;
  }
  if(!state.collections.length){
    const g={ id:uid(), name:'示例 · DEMO', collapsed:false, requests:[
      sreq('GET 示例(数组→表格)','GET','https://jsonplaceholder.typicode.com/users'),
      sreq('用户列表 {{baseUrl}}','GET','{{baseUrl}}/users'),
      sreq('单个 Todo(对象)','GET','{{baseUrl}}/todos/1'),
      sreq('POST 示例(JSON)','POST','{{baseUrl}}/posts',{bodyType:'json',body:JSON.stringify({title:'relay',body:'hello',userId:1},null,2),
        headers:[{id:uid(),on:true,k:'Authorization',v:'Bearer {{token}}'},blankRow()]}),
    ]};
    state.collections=[g];
  }
}

/* ===================== 变量解析 ===================== */
function curEnv(){ return state.envs.find(e=>e.id===state.activeEnv); }
function resolveVars(str){
  if(str==null || String(str).indexOf('{{')<0) return str;
  const env=curEnv();
  return String(str).replace(/\{\{\s*([\w.\-]+)\s*\}\}/g,(m,key)=>{
    if(!env) return m;
    if(key==='baseUrl') return env.baseUrl||'';
    const v=(env.vars||[]).find(r=>r.on&&r.k===key);
    return v? v.v : m;
  });
}

/* ===================== 方法下拉（延迟到 initApi 绑定） ===================== */
function bindMethodMenu(){
  const menu=$('#methodMenu'); if(!menu)return;
  METHODS.forEach(m=>{ const b=el('button',methodColor(m),m); b.onclick=()=>{ const t=activeTab(); t.method=m; markDirty(t); $('#methodMenu').classList.remove('open'); renderRequestBar(); renderReqEditor(); persist(); }; menu.appendChild(b); });
}
function bindTopEvents(){
  const ms=$('#methodSel'); if(ms) ms.onclick=e=>{ e.stopPropagation(); $('#methodMenu').classList.toggle('open'); };
  const es=$('#envSel'); if(es) es.onclick=e=>{ e.stopPropagation(); $('#envMenu').classList.toggle('open'); };
  document.addEventListener('click',()=>{ const mm=$('#methodMenu'); if(mm)mm.classList.remove('open'); const em=$('#envMenu'); if(em)em.classList.remove('open'); $$('.path-menu').forEach(m=>m.classList.remove('open')); });
}

/* ===================== 侧栏 ===================== */
function renderSidebar(){
  const tree=$('#tree');
  const prevScroll=tree.scrollTop;   // 重建会重置 scrollTop，先记录
  tree.innerHTML='';
  const q=($('#search').value||'').toLowerCase().trim();
  let total=0, shown=0;
  if(!state.collections.length) tree.appendChild(el('div','tree-empty','还没有任何分组。<br>点击右上角 ＋ 新建一个。'));
  state.collections.forEach(g=>{
    const matched=g.requests.filter(r=>!q||r.name.toLowerCase().includes(q)||r.url.toLowerCase().includes(q));
    total+=g.requests.length;
    if(q && !matched.length && !g.name.toLowerCase().includes(q)) return;
    const list=q?matched:g.requests; shown+=list.length;
    const gEl=el('div','group'+(g.collapsed&&!q?' collapsed':''));
    const head=el('div','group-head');
    head.innerHTML=`<span class="caret">▼</span><span class="gname">${esc(g.name)}</span><span class="gcount">${g.requests.length}</span>`;
    const act=el('span','gact');
    const ren=el('button','x','✎'); ren.title='重命名'; ren.onclick=e=>{e.stopPropagation();renameGroup(g);};
    const del=el('button','x','🗑'); del.title='删除分组'; del.onclick=e=>{e.stopPropagation();deleteGroup(g);};
    act.append(ren,del); head.appendChild(act);
    head.onclick=()=>{ g.collapsed=!g.collapsed; persist(); renderSidebar(); };
    gEl.appendChild(head);
    const reqs=el('div','reqs');
    list.forEach(r=>{
      const item=el('div','req-item'+(activeTab()&&activeTab().savedId===r.id?' active':''));
      item.innerHTML=`<span class="mb ${methodColor(r.method)}">${r.method}</span><span class="rn">${esc(r.name)}</span>`;
      const x=el('button','rx','✕'); x.title='删除'; x.onclick=e=>{e.stopPropagation();deleteSaved(g,r);};
      item.appendChild(x); item.onclick=()=>openSaved(r); reqs.appendChild(item);
    });
    gEl.appendChild(reqs); tree.appendChild(gEl);
  });
  if(q && shown===0) tree.appendChild(el('div','tree-empty','没有匹配「'+esc(q)+'」的请求。'));
  if(prevScroll) tree.scrollTop=prevScroll;   // 恢复滚动位置（搜索/点击重建不打断浏览）
  $('#stSaved').textContent=total;
}

/* ===================== 环境切换 ===================== */
function renderEnv(){
  const env=curEnv();
  $('#envName').textContent=env?env.name:'无环境';
  $('#envSel').title=env&&env.baseUrl?('baseUrl: '+env.baseUrl):'未选择环境';
  const menu=$('#envMenu'); menu.innerHTML='';
  state.envs.forEach(e=>{
    const b=el('button','env-item'+(e.id===state.activeEnv?' on':''),`<span>${esc(e.name)}</span><small>${esc(e.baseUrl||'(无 baseUrl)')}</small>`);
    b.onclick=()=>{ state.activeEnv=e.id; persist(); renderEnv(); renderRequestBar(); $('#envMenu').classList.remove('open'); setStatus('已切换环境：'+e.name,'ok'); };
    menu.appendChild(b);
  });
  const none=el('button','env-item'+(!state.activeEnv?' on':''),'<span>无环境</span><small>不解析变量</small>');
  none.onclick=()=>{ state.activeEnv=null; persist(); renderEnv(); renderRequestBar(); $('#envMenu').classList.remove('open'); };
  menu.appendChild(none);
  const mng=el('button','env-item manage','<span>⚙ 管理环境与变量…</span>'); mng.onclick=()=>{ $('#envMenu').classList.remove('open'); openEnvManager(); };
  menu.appendChild(mng);
  const to=el('button','env-item manage','<span>⏱ 请求超时：'+esc(fmtTimeout(ui.timeoutMs))+'</span>'); to.onclick=()=>{ $('#envMenu').classList.remove('open'); openTimeoutSettings(); };
  menu.appendChild(to);
}
function openEnvManager(){
  const bg=$('#modalBg'); const m=el('div','modal wide');
  let selId=state.activeEnv || (state.envs[0]&&state.envs[0].id);
  function render(){
    const env=state.envs.find(e=>e.id===selId);
    m.innerHTML=`<h3>环境与变量</h3><div class="sub">每个环境含一个请求服务 <b>baseUrl</b>(ip+端口) 与一组变量；在 URL / Header / Body 中用 <b>{{baseUrl}}</b>、<b>{{变量名}}</b> 引用，发送时解析。</div>`;
    const tabs=el('div','env-tabs');
    state.envs.forEach(e=>{ const b=el('button','env-tab'+(e.id===selId?' on':''),esc(e.name)+(e.id===state.activeEnv?' ●':'')); b.onclick=()=>{selId=e.id;render();}; tabs.appendChild(b); });
    const add=el('button','env-tab add','＋ 新建环境'); add.onclick=()=>{ const ne={id:uid(),name:'环境 '+(state.envs.length+1),baseUrl:'',vars:[blankRow()]}; state.envs.push(ne); selId=ne.id; render(); };
    tabs.appendChild(add); m.appendChild(tabs);
    if(env){
      const f1=el('div','field'); f1.innerHTML='<label>环境名称</label>'; const i1=el('input'); i1.value=env.name; i1.oninput=()=>env.name=i1.value; f1.appendChild(i1); m.appendChild(f1);
      const f2=el('div','field'); f2.innerHTML='<label>请求服务 baseUrl（ip + 端口）</label>'; const i2=el('input'); i2.placeholder='http://127.0.0.1:8080'; i2.value=env.baseUrl||''; i2.oninput=()=>env.baseUrl=i2.value; f2.appendChild(i2); m.appendChild(f2);
      const f3=el('div','field'); f3.innerHTML='<label>变量</label>'; const host=el('div','env-vars'); if(!env.vars)env.vars=[blankRow()]; host.appendChild(kvEditor(env.vars,{kPlace:'变量名',vPlace:'值',onChange:()=>{}})); f3.appendChild(host); m.appendChild(f3);
    }else m.appendChild(el('div','field','还没有环境，点「＋ 新建环境」。'));
    const acts=el('div','acts');
    if(env){ const del=el('button','btn ghost danger','删除'); del.onclick=()=>{ if(confirm('删除环境「'+env.name+'」？')){ state.envs=state.envs.filter(e=>e.id!==env.id); if(state.activeEnv===env.id)state.activeEnv=state.envs[0]?state.envs[0].id:null; selId=state.envs[0]&&state.envs[0].id; render(); } }; acts.appendChild(del); }
    const sp=el('div'); sp.style.flex='1'; acts.appendChild(sp);
    if(env){ const use=el('button','btn',env.id===state.activeEnv?'✓ 当前环境':'设为当前'); use.onclick=()=>{ state.activeEnv=selId; persist(); renderEnv(); renderRequestBar(); render(); }; acts.appendChild(use); }
    const done=el('button','btn primary','完成'); done.onclick=close; acts.appendChild(done);
    m.appendChild(acts);
  }
  function close(){ state.envs.forEach(e=>{ if(e.vars)e.vars=e.vars.filter(r=>r.k||r.v); }); persist(); renderEnv(); renderRequestBar(); bg.classList.remove('open'); bg.innerHTML=''; }
  bg.innerHTML=''; bg.appendChild(m); bg.classList.add('open'); bg.onclick=e=>{if(e.target===bg)close();};
  render();
}

/* 超时配置：全局默认（持久化 ui.timeoutMs），独立窗口 fetch 路径由 AbortController 执行等价超时 */
function fmtTimeout(ms){
  if(ms==null) return '';
  if(ms<=0) return '无限制';
  return (ms/1000)+' 秒';
}
function timeoutOptions(){
  return [
    {label:'无限制（宿主护栏约 900s）', ms:0},
    {label:'15 秒', ms:15000},
    {label:'30 秒', ms:30000},
    {label:'60 秒', ms:60000},
    {label:'120 秒（默认）', ms:120000},
    {label:'300 秒', ms:300000},
  ];
}
function openTimeoutSettings(){
  const bg=$('#modalBg'); const m=el('div','modal');
  m.innerHTML='<h3>请求超时设置</h3><div class="sub">发送请求最长等待时间。面板模式经宿主 http-gateway 转发，受宿主 900s（约 15 分钟）总护栏约束；「无限制」实际等待上限仍为 900s。</div>';
  const opts=timeoutOptions();
  const f=el('div','field'); f.innerHTML='<label>超时</label>';
  const sel=el('select');
  // 预置选项；若当前值不在预置中，追加一个「自定义」占位显示（不改动用户值，保存时若未改动维持原值）
  if(!opts.some(o=>o.ms===ui.timeoutMs)){
    const op=el('option'); op.value=String(ui.timeoutMs); op.textContent='自定义 '+(ui.timeoutMs>0?(ui.timeoutMs/1000)+' 秒':'无限制'); sel.appendChild(op);
  }
  opts.forEach(o=>{ const op=el('option'); op.value=o.ms; op.textContent=o.label; sel.appendChild(op); });
  sel.value=String(ui.timeoutMs);
  f.appendChild(sel); m.appendChild(f);
  // 说明当前生效值
  const cur=el('div','sub'); cur.style.cssText='padding-top:0'; cur.innerHTML='当前值：<b>'+fmtTimeout(ui.timeoutMs)+'</b>';
  m.appendChild(cur);
  const acts=el('div','acts'); const sp=el('div'); sp.style.flex='1';
  const reset=el('button','btn ghost','恢复默认 120s'); reset.title='120 秒';
  reset.onclick=()=>{ ui.timeoutMs=120000; persist(); renderEnv(); close(); setStatus('请求超时已恢复默认 120 秒','ok'); };
  const ok=el('button','btn primary','保存'); ok.onclick=()=>{ const v=Number(sel.value); if(v!==ui.timeoutMs){ ui.timeoutMs=v; persist(); setStatus('请求超时已设为 '+fmtTimeout(v),'ok'); } close(); };
  acts.append(reset,sp,ok); m.appendChild(acts);
  bg.innerHTML=''; bg.appendChild(m); bg.classList.add('open');
  bg.onclick=e=>{ if(e.target===bg)close(); };
  function close(){ bg.classList.remove('open'); bg.innerHTML=''; }
}
/* ===================== tab 条 ===================== */
// 新建 tab 时置 true：新 tab unshift 到头部，需滚动到最左让用户看到；
// 其余场景（点击/关闭/保存等）应恢复重建前的滚动位置，避免整条 tab 栏跳回开头。
let _resetTabScroll=false;
function renderTabs(){
  const bar=$('#tabbar');
  const prevScroll=bar.scrollLeft;   // 重建会重置 scrollLeft，先记录点击前位置
  bar.innerHTML='';
  // 加号钉在左缘（position:sticky），先插入使其位于滚动起点
  const add=el('button','tab-add','+'); add.title='新建请求 tab'; add.onclick=()=>{ const nt=newTab(); state.tabs.unshift(nt); state.activeTab=nt.id; _resetTabScroll=true; renderAll(); persist(); };
  bar.appendChild(add);
  state.tabs.forEach(t=>{
    const tab=el('div','rtab'+(t.id===state.activeTab?' active':''));
    tab.innerHTML=`<span class="tm ${methodColor(t.method)}">${t.method}</span><span class="tn">${esc(t.name)}</span>`;
    if(t.dirty) tab.appendChild(el('span','dirty'));
    const x=el('button','tx','×'); x.title='关闭'; x.onclick=e=>{e.stopPropagation();closeTab(t);}; tab.appendChild(x);
    tab.onclick=()=>{ state.activeTab=t.id; renderAll(); persist(); };
    tab.oncontextmenu=e=>{ e.preventDefault(); e.stopPropagation(); showTabCtxMenu(e,t); };
    tab.querySelector('.tn').ondblclick=e=>{ e.stopPropagation(); const n=prompt('重命名 tab：',t.name); if(n!=null){ t.name=n.trim()||t.name; renderTabs(); persist(); } };
    bar.appendChild(tab);
  });
  // 新 tab 回到左缘，确保可见（加号 stick 后滚动起点即在窗口最左）；
  // 其他操作（点击/关闭/保存等）恢复重建前位置，避免点靠后 tab 时整条跳回开头。
  if(_resetTabScroll){ bar.scrollLeft=0; _resetTabScroll=false; }
  else if(prevScroll) bar.scrollLeft=prevScroll;
  updateTabFade();
  $('#stTabs').textContent=state.tabs.length;
}
/* 右缘溢出遮罩：有未滚出的 tab 时亮起（隐藏滚动条下的唯一"还有更多"提示） */
function updateTabFade(){
  const bar=$('#tabbar'); if(!bar) return;
  bar.classList.toggle('has-more', bar.scrollLeft+bar.clientWidth < bar.scrollWidth-1);
}

/* ===================== 请求栏 ===================== */
function renderRequestBar(){
  const t=activeTab();
  const lbl=$('#methodLabel'); lbl.textContent=t.method; lbl.className=methodColor(t.method);
  const urlIn=$('#url'); if(document.activeElement!==urlIn) urlIn.value=t.url;
  updateResolvedPreview();
}
function updateResolvedPreview(){
  const t=activeTab(); const box=$('#urlResolved');
  if(t.url && t.url.indexOf('{{')>=0){ const r=resolveVars(t.url); box.innerHTML='→ <b>'+esc(r)+'</b>'; }
  else box.innerHTML='';
}

/* ===================== 请求编辑区 ===================== */
const countRows = rows => rows.filter(r=>r.on&&(r.k||r.v)).length;
function renderReqEditor(){
  const t=activeTab();
  $$('#reqSubtabs .subtab').forEach(b=>b.classList.toggle('active',b.dataset.rt===t.reqTab));
  $('#bParams').textContent=countRows(t.params)||'';
  $('#bHeaders').textContent=countRows(t.headers)||'';
  $('#bBody').textContent=t.bodyType!=='none'?'•':'';
  const pane=$('#reqPane'); pane.innerHTML='';
  if(t.reqTab==='params'){
    pane.appendChild(kvEditor(t.params,{kPlace:'参数名',vPlace:'参数值',onChange:()=>{ markDirty(t); syncParamsToUrl(t); $('#bParams').textContent=countRows(t.params)||''; persist(); }}));
  }else if(t.reqTab==='headers'){
    pane.appendChild(kvEditor(t.headers,{kPlace:'Header 名',vPlace:'Header 值',onChange:()=>{ markDirty(t); $('#bHeaders').textContent=countRows(t.headers)||''; persist(); }}));
  }else renderBodyEditor(pane,t);
}
function kvEditor(rows,opts){
  const wrap=el('div','kv');
  function ensureBlank(){ if(!rows.length || rows[rows.length-1].k || rows[rows.length-1].v) rows.push(blankRow()); }
  function rowEl(r){
    const isLast=()=>rows[rows.length-1]===r;
    const row=el('div','kv-row'+((!r.k&&!r.v)?' blank':''));
    const ck=el('label','ck'); const cb=el('input'); cb.type='checkbox'; cb.checked=r.on; cb.onchange=()=>{r.on=cb.checked;opts.onChange();}; ck.appendChild(cb);
    const ki=el('input','k'); ki.type='text'; ki.placeholder=opts.kPlace; ki.value=r.k; ki.spellcheck=false;
    const vi=el('input','v'); vi.type='text'; vi.placeholder=opts.vPlace; vi.value=r.v; vi.spellcheck=false;
    const onInput=()=>{ r.k=ki.value; r.v=vi.value; row.classList.toggle('blank',!r.k&&!r.v); if((r.k||r.v)&&isLast()){ const nr=blankRow(); rows.push(nr); wrap.appendChild(rowEl(nr)); } opts.onChange(); };
    ki.addEventListener('input',onInput); vi.addEventListener('input',onInput);
    const rm=el('button','rm','✕'); rm.title='删除该行'; rm.onclick=()=>{ const i=rows.indexOf(r); if(i>-1)rows.splice(i,1); rebuild(); opts.onChange(); };
    row.append(ck,ki,vi,rm); return row;
  }
  function rebuild(){ wrap.innerHTML=''; ensureBlank(); rows.forEach(r=>wrap.appendChild(rowEl(r))); }
  rebuild(); return wrap;
}
function renderBodyEditor(pane,t){
  const bar=el('div','body-bar'); const seg=el('div','seg');
  [['none','无'],['json','JSON'],['text','文本'],['form','Form']].forEach(([v,l])=>{ const b=el('button',t.bodyType===v?'on':'',l); b.onclick=()=>{ t.bodyType=v; markDirty(t); persist(); renderReqEditor(); }; seg.appendChild(b); });
  bar.appendChild(seg); bar.appendChild(el('div','sp'));
  if(t.bodyType==='json'){ const fmt=el('button','tool','格式化'); fmt.onclick=()=>{ try{ t.body=JSON.stringify(JSON.parse(t.body),null,2); renderReqEditor(); persist(); setStatus('JSON 已格式化','ok'); }catch(e){ setStatus('JSON 无效：'+e.message,'err'); } }; bar.appendChild(fmt); }
  pane.appendChild(bar);
  if(t.bodyType==='none'){ pane.appendChild(el('div','body-none','该请求没有 Body。<br>选择 JSON / 文本 / Form 以编辑请求体。')); }
  else if(t.bodyType==='form'){ const host=el('div'); host.style.cssText='height:calc(100% - 49px);overflow:auto'; host.appendChild(kvEditor(t.formBody,{kPlace:'字段名',vPlace:'字段值',onChange:()=>{markDirty(t);persist();}})); pane.appendChild(host); }
  else{
    const ta=el('textarea','code'); ta.spellcheck=false; ta.placeholder=t.bodyType==='json'?'{\n  "key": "value"\n}':'原始请求体…'; ta.value=t.body; ta.style.height='calc(100% - 49px)';
    ta.addEventListener('input',()=>{ t.body=ta.value; markDirty(t); persist(); });
    ta.addEventListener('keydown',e=>{ if(e.key==='Tab'){ e.preventDefault(); const s=ta.selectionStart,en=ta.selectionEnd; ta.value=ta.value.slice(0,s)+'  '+ta.value.slice(en); ta.selectionStart=ta.selectionEnd=s+2; t.body=ta.value; } });
    pane.appendChild(ta);
  }
}
function splitUrl(url){ const i=url.indexOf('?'); return i<0?[url,'']:[url.slice(0,i),url.slice(i+1)]; }
function syncParamsToUrl(t){
  const [base]=splitUrl(t.url);
  const qs=t.params.filter(r=>r.on&&r.k).map(r=>encodeURIComponent(r.k)+'='+encodeURIComponent(r.v)).join('&');
  t.url = qs? base+'?'+qs : base;
  const urlIn=$('#url'); if(document.activeElement!==urlIn) urlIn.value=t.url;
  updateResolvedPreview();
}
function syncUrlToParams(t){
  const [,query]=splitUrl(t.url); const rows=[];
  if(query) query.split('&').forEach(p=>{ if(!p)return; const [k,...rest]=p.split('='); rows.push({id:uid(),on:true,k:decodeURIComponent(k||''),v:decodeURIComponent((rest.join('=')||'').replace(/\+/g,' '))}); });
  rows.push(blankRow()); t.params=rows;
}

/* ===================== 发送 ===================== */
async function send(){
  const t=activeTab();
  const seq=(t.sendSeq||0)+1;              // 竞态守卫序号：迟到响应不得覆盖新请求/已中断状态
  t.sendSeq=seq;
  t.stopped=false;                       // 新发送重置中断标记
  if(t.abortCtl) t.abortCtl.abort();     // 清理上个 in-flight（若还在）
  let url=resolveVars(t.url.trim());
  if(!url){ setStatus('请先输入 URL','warn'); $('#url').focus(); return; }
  if(!/^[a-zA-Z][a-zA-Z0-9+.\-]*:\/\//.test(url)) url='https://'+url;
  const headers={}; t.headers.filter(r=>r.on&&r.k).forEach(r=>headers[resolveVars(r.k)]=resolveVars(r.v));
  const viaCap=canUseCap();
  // 直连模式下含禁发头（如 Cookie）时阻断发送：浏览器会静默剥离这些头，发出必失败（目标常返回登录失效/403）。
  // 引导用户开启「🛡 代理」，由本地后端改道 X-Relay-H-* 还原真实头转发，才等效原生客户端。
  // cap.http 面板直发无需此限制（宿主 http-gateway 服务端直接携带禁发头）。
  if(!viaCap && !ui.proxyOn){
    const stripped=Object.keys(headers).filter(k=>BROWSER_STRIP.test(k));
    if(stripped.length){
      const names=stripped.map(k=>`<code>${esc(k)}</code>`).join('、');
      $('#resSubtabs').style.display='none'; $('#resStatus').style.display='none'; $('#resTools').style.display='none';
      $('#resPane').innerHTML=`<div class="res-err"><div class="ti">⚠ 请求被拦截：浏览器禁发头</div>`+
        `<div>当前为<code>直连</code>模式，以下头会被浏览器静默剥离、无法发送：<b>${names}</b>。`+
        `目标服务器收到缺少这些头的请求，通常会返回<span style="color:var(--warn)">登录失效 / 403 / 跨域错误</span>。</div>`+
        `<div class="hintbox">👉 点击顶栏 <b>「🛡 代理」</b> 开启跨域代理后重发。代理会由本地后端把 Cookie/UA/Referer 等头完整还原并转发，与 cURL 发送等效。</div>`+
        `<div style="margin-top:10px;color:var(--dimmer);font-size:11px">被拦截头：${esc(stripped.join(', '))}</div>`+
        (_panelMode?`<div style="margin-top:6px;color:var(--warn);font-size:11px">面板模式：请确认已运行 <code>node server.js</code> 且代理指向 ${esc(_proxyBase)}</div>`:'')+
        `</div>`;
      const btn=$('#sendBtn'); btn.disabled=false; btn.innerHTML='发送 <span class="k">⌘↵</span>';
      return;
    }
  }
  let body; const method=t.method;
  if(!['GET','HEAD'].includes(method)){
    if(t.bodyType==='json'){ body=resolveVars(t.body); if(!Object.keys(headers).some(h=>h.toLowerCase()==='content-type')) headers['Content-Type']='application/json'; }
    else if(t.bodyType==='text'){ body=resolveVars(t.body); }
    else if(t.bodyType==='form'){ body=t.formBody.filter(r=>r.on&&r.k).map(r=>encodeURIComponent(resolveVars(r.k))+'='+encodeURIComponent(resolveVars(r.v))).join('&'); if(!Object.keys(headers).some(h=>h.toLowerCase()==='content-type')) headers['Content-Type']='application/x-www-form-urlencoded'; }
  }
  // 超时：全局 ui.timeoutMs（默认 120s）；`0` = 无限制（http-gateway 传大值绕过宿主默认 15s，fetch 不设 timeout）
  const tmo = (typeof ui.timeoutMs==='number' && Number.isFinite(ui.timeoutMs)) ? ui.timeoutMs : 120000;
  const btn=$('#sendBtn');
  // 发送态：按钮变为可点击的「■ 停止」+ pulse 提示（改掉过去 disabled=true 的死路）
  btn.classList.add('stop-mode'); btn.disabled=false;
  btn.innerHTML='<span class="stop-ico"></span> 停止';
  btn.title='停止请求';
  $('#resSubtabs').style.display='none'; $('#resStatus').style.display='none'; $('#resTools').style.display='none';
  $('#resPane').innerHTML='<div class="res-loading"><span class="spin"></span> 请求发送中…<span class="wait-tick" id="waitTick"></span></div>';
  setStatus(method+' '+url+(viaCap?' · 宿主转发':(ui.proxyOn?' · 经代理':''))+' …');
  const t0=performance.now();
  // 等待计时
  const tick=setInterval(()=>{ const el=$('#waitTick'); if(el) el.textContent=' · 已等待 '+ms(performance.now()-t0); },1000);

  // 停止处理：只有 seq 匹配（未发生新发送）才生效
  const doStop=()=>{
    if(t.sendSeq!==seq) return;               // 已被新请求覆盖，忽略
    t.sendSeq++;                               // 推进序号，废止在途回调
    t.stopped=true;
    clearInterval(tick);
    if(t.abortCtl){ t.abortCtl.abort(); t.abortCtl=null; }   // fetch/代理路径真实中断
    btn.classList.remove('stop-mode'); btn.disabled=false; btn.innerHTML='发送 <span class="k">⌘↵</span>'; btn.title='';
    btn.onclick=send;   // 立即恢复为发送（不等 await 结束），避免再次点击又 cancel
    $('#resPane').innerHTML=`<div class="res-err"><div class="ti">⏹ 已手动中断</div><div>请求已停止。${viaCap?'<span style="color:var(--dimmer)">宿主 http-gateway 请求仍在后台继续，将被宿主护栏（约 900s）兜底终止。</span>':'已取消浏览器请求，连接正常终止。'}</div><div style="margin-top:10px;color:var(--dimmer);font-size:11px">耗时 ${ms(performance.now()-t0)} · ${esc(url)}</div></div>`;
    setStatus('请求已中断 · '+ms(performance.now()-t0),'err');
  };
  btn.onclick = (e)=>{ e.preventDefault(); e.stopPropagation(); doStop(); };   // 发送态 onClick 临时接管

  const abortCtl = (typeof AbortController!=='undefined') ? new AbortController() : null;
  t.abortCtl=abortCtl;
  try{
    let resp;
    if(viaCap){
      // 面板 http-gateway 转发：宿主服务端转发目标，携带全部头（含禁发头），无 CORS/混合内容限制。
      // 响应：文本直传 / 二进制 base64（isBase64:true）→ 转 Blob 供 blobUrl 预览与下载。
      // 超时：ui.timeoutMs 显式传给宿主；`0` 用防御大值绕过宿主默认 15s（宿主 900s IPC 护栏仍兜底）。
      const r=await capHttpRequest({ method, url, headers, body: body||'', bodyType:t.bodyType||'text', timeoutMs: tmo>0?tmo:86400000 });
      if(t.stopped||t.sendSeq!==seq){ if(r.blobUrl){ /* noop */ } return; }  // 停在途响应丢弃（含 blobUrl 无需回收，未进入渲染）
      const ct=r.contentType||'';
      const isBin=BINARY.test(ct)||!!r.isBase64;
      const text=r.body||'';
      let blobUrl=null;
      if(isBin&&r.isBase64&&text){ const blob=b64ToBlob(text,ct); if(blob) blobUrl=URL.createObjectURL(blob); }
      const parsed=isBin?{ok:false}:tryJSON(text);
      const t1=performance.now();
      resp={ status:r.status,statusText:r.statusText||'',ok:!!r.ok,timeMs:r.timeMs||(t1-t0),size:respSize(ct,text,r.isBase64)||0,contentType:ct,headers:r.headers||{},text,isBinary:isBin,blobUrl,url, parsed:parsed.ok?parsed.value:undefined };
    } else {
      let fetchUrl=url, fetchHeaders=headers;
      if(ui.proxyOn){
        // 浏览器禁发头（Cookie/UA/Referer 等 forbidden headers）改道 X-Relay-H-<原名>，由本地中继还原注入
        fetchHeaders={};
        for(const [k,v] of Object.entries(headers)){
          if(BROWSER_STRIP.test(k)) fetchHeaders['X-Relay-H-'+k]=v;
          else fetchHeaders[k]=v;
        }
        fetchHeaders['X-Relay-Target']=url;
        fetchUrl=_panelMode?_proxyBase+'/__proxy':'/__proxy';
        if(_panelMode) fetchHeaders['Access-Control-Request-Headers']||='X-Relay-Target';
      }
      // fetch 路径：AbortController 双职责 —— 手动停止 + 等价超时（tmo>0 时）
      let timer=null;
      const onAbort=()=>{ if(timer){ clearTimeout(timer); timer=null; } };
      const finish=()=>{
        if(abortCtl) abortCtl.signal.removeEventListener('abort',onAbort);
        if(timer){ clearTimeout(timer); timer=null; }
      };
      if(abortCtl) abortCtl.signal.addEventListener('abort',onAbort);
      // 超时：`0`/无限则不设 timer（等价超时由前端 setTimeout 驱动，向 abortCtl 发 abort）
      if(tmo>0 && abortCtl) timer=setTimeout(()=>{ if(abortCtl&&!abortCtl.signal.aborted) abortCtl.abort(); }, tmo);
      let res;
      try{
        res=await fetch(fetchUrl,{method,headers:fetchHeaders,body,redirect:'follow',signal:abortCtl?abortCtl.signal:undefined});
      }catch(e){
        finish();
        if(t.stopped||t.sendSeq!==seq) return;   // 手动停止/被覆盖：丢弃，不发渲染
        if(e&&e.name==='AbortError'){
          // 区分主动停止 vs 超时：主动停止已在 doStop 处理（sendSeq++），此时 sendSeq 应已废止；到这说明是超时 timer 触发 abort
          t.response={ error:'请求超时（超过 '+fmtTimeout(tmo)+' 等待上限）', timeMs: performance.now()-t0, url }; renderResponse();
          setStatus('请求超时（'+fmtTimeout(tmo)+'）','err');
          return;
        }
        throw e;
      }
      finish();
      if(t.stopped||t.sendSeq!==seq) return;
      const blob=await res.blob(); const t1=performance.now();
      const ct=res.headers.get('content-type')||''; const isBin=BINARY.test(ct);
      let text=''; if(!isBin) text=await blob.text();
      const resHeaders={}; res.headers.forEach((v,k)=>resHeaders[k]=v);
      const parsed=tryJSON(text);
      resp={ status:res.status,statusText:res.statusText,ok:res.ok,timeMs:t1-t0,size:blob.size,contentType:ct,headers:resHeaders,text,isBinary:isBin,blobUrl:isBin?URL.createObjectURL(blob):null,url, parsed:parsed.ok?parsed.value:undefined };
    }
    if(t.stopped||t.sendSeq!==seq){ if(resp&&resp.blobUrl) URL.revokeObjectURL(resp.blobUrl); return; }  // 在途响应丢弃
    t.response=resp;
    t.respPath=''; t.respFilter=''; t.tableSel=null; t.colW={}; t.treeOpen='auto'; t.hiddenCols={}; t.sort={};
    t.respView = resp.parsed!==undefined ? (Array.isArray(resp.parsed)?'table':'object') : /text\/html/i.test(resp.contentType)?'preview' : (resp.isBinary&&/^image\//i.test(resp.contentType))?'preview':'raw';
    renderResponse();
    setStatus(method+' '+resp.status+' '+resp.statusText+' · '+ms(resp.timeMs)+' · '+bytes(resp.size), resp.ok?'ok':'warn');
  }catch(err){
    if(t.stopped||t.sendSeq!==seq) return;   // 停止/被覆盖：吞吐异常
    const t1=performance.now(); t.response={error:err.message||String(err),timeMs:t1-t0,url}; renderResponse();
    setStatus('请求失败：'+(err.message||err),'err');
  }finally{
    clearInterval(tick);
    if(btn.classList.contains('stop-mode')){
      btn.classList.remove('stop-mode'); btn.disabled=false; btn.innerHTML='发送 <span class="k">⌘↵</span>'; btn.title='';
    }
    // 还原 onClick：绑定事件的 sendBtn 由 bindEvents 原生挂载，重启避免残留 stop 接管
    const sb=$('#sendBtn'); if(sb){ sb.onclick=send; }
    if(t.abortCtl===abortCtl) t.abortCtl=null;
  }
}

/* ===================== 路径下钻（响应态） ===================== */
function getDrilled(t){
  const r=t.response; const root=r&&!r.error?r.parsed:undefined;
  let data=root, drillErr=false;
  if(t.respPath && root!==undefined){ const g=getByPath(root,t.respPath); if(g.ok) data=g.value; else {drillErr=true; data=undefined;} }
  const hasJSON=data!==undefined;
  const canTable=hasJSON && (Array.isArray(data) || (data&&typeof data==='object'));
  const canPrev = !!r && !t.respPath && (/text\/html/i.test(r.contentType)||/^image\//i.test(r.contentType));
  return {data,drillErr,hasJSON,canTable,canPrev};
}
/** 收集当前钻取数据的顶层字段名（用于过滤栏提示） */
function apiResponseFields(data){
  if(!data) return [];
  if(Array.isArray(data)&&data.length&&data[0]&&typeof data[0]==='object'&&!Array.isArray(data[0])) return Object.keys(data[0]);
  if(data&&typeof data==='object'&&!Array.isArray(data)) return Object.keys(data);
  return [];
}

/* ===================== 响应渲染 ===================== */
function renderResponse(){
  const t=activeTab(); const r=t.response;
  const pane=$('#resPane'),sub=$('#resSubtabs'),sb=$('#resStatus'),tools=$('#resTools');
  if(!r){ sub.style.display='none'; sb.style.display='none'; tools.style.display='none';
    pane.innerHTML='<div class="res-idle"><div class="big">准备就绪</div>输入 URL 点「发送」，或从左侧集合载入一个请求。</div>'; return; }
  if(r.error){ sub.style.display='none'; sb.style.display='none'; tools.style.display='none';
    const corsHint=/Failed to fetch|NetworkError|load failed/i.test(r.error);
    pane.innerHTML=`<div class="res-err"><div class="ti">⚠ 请求失败</div><div>${esc(r.error)}</div>`+
      (corsHint?`<div class="hintbox"><b>可能原因：</b>${canUseCap()?'目标无响应、DNS 解析失败、连接被拒、TLS 握手失败或超时（http-gateway 转发已绕过浏览器 CORS/混合内容限制）。':'跨域 CORS、目标无响应、混合内容(HTTP/HTTPS)、或网络不可达。'}`+(canUseCap()?'':(ui.proxyOn?(_panelMode?`<br>代理已开启（指向 ${esc(_proxyBase)}），请确保已运行 <code>node server.js</code> 启动中继后端。`:`<br>代理已开启仍失败：多半是目标地址不可达，或后端未运行最新 server.js。`):(_panelMode?`<br>👉 点顶栏「🛡 代理」开启中继代理（需先运行 <code>node server.js</code>），可绕过 CORS 限制。`:`<br>👉 点顶栏「🛡 代理」开启本地后端转发，可绕过 CORS 与混合内容限制。`)))+`</div>`:'')+
      `<div style="margin-top:10px;color:var(--dimmer);font-size:11px">耗时 ${ms(r.timeMs)} · ${esc(r.url)}</div></div>`; return; }
  sb.style.display='flex';
  const cls=r.status>=500?'s5':r.status>=400?'s4':r.status>=300?'s3':'s2'; const color=`var(--${cls})`;
  sb.innerHTML=`<span class="status-chip" style="color:${color}"><span class="dotc" style="background:${color}"></span>${r.status} ${esc(r.statusText)}</span>`+
    `<span class="res-meta"><span>耗时 <b>${ms(r.timeMs)}</b></span><span>大小 <b>${bytes(r.size)}</b></span>`+(r.contentType?`<span>类型 <b>${esc(r.contentType.split(';')[0])}</b></span>`:'')+`</span>`;
  sub.style.display='flex';
  // 工具栏（路径下拉 + 手动 + 过滤）
  const baseHasJSON = r.parsed!==undefined;
  if(baseHasJSON){
    tools.style.display='flex';
    tools.innerHTML='';
    let pi=null;
    // 路径下拉（自动识别）
    const pths=collectPaths(r.parsed);
    const ddWrap=el('div','ti path'); ddWrap.innerHTML='<span class="lbl">路径</span>';
    const dd=el('div','pathdd');
    const ddBtn=el('button','pathdd-btn'); ddBtn.type='button';
    const setLbl=()=>{ ddBtn.innerHTML=`<span>${t.respPath?esc(t.respPath):'选择路径'}</span><span class="pcar">▼</span>`; };
    setLbl();
    const menu=el('div','path-menu');
    const fbox=el('input','path-filter'); fbox.placeholder='过滤路径 / 输入后回车应用'; fbox.spellcheck=false;
    const list=el('div','path-list');
    const apply=p=>{ t.respPath=p; if(pi)pi.value=p; persist(); setLbl(); menu.classList.remove('open'); renderRespBody(); };
    const fill=()=>{ list.innerHTML=''; const kw=fbox.value.toLowerCase().trim(); let n=0;
      pths.forEach(p=>{ if(n>=200)return; const lab=p.path===''?'(根)':p.path; if(kw&&!lab.toLowerCase().includes(kw))return; n++;
        const o=el('button','path-opt'+(p.path===t.respPath?' on':'')); o.type='button';
        o.innerHTML=`<span class="pp">${esc(lab)}</span><span class="pk ${p.kind}">${p.kind==='array'?'[ ] '+p.count:p.kind==='object'?'{ } '+p.count:'·'}</span>`;
        o.onclick=()=>apply(p.path); list.appendChild(o); });
      if(!n) list.innerHTML='<div class="path-empty">无匹配路径。<br>回车可直接应用输入的路径。</div>'; };
    fbox.addEventListener('input',fill);
    fbox.addEventListener('keydown',e=>{ if(e.key==='Enter') apply(fbox.value.trim()); if(e.key==='Escape') menu.classList.remove('open'); });
    ddBtn.onclick=e=>{ e.stopPropagation(); const willOpen=!menu.classList.contains('open'); $$('.path-menu').forEach(x=>x.classList.remove('open')); $('#methodMenu').classList.remove('open'); $('#envMenu').classList.remove('open'); if(willOpen){ menu.classList.add('open'); fbox.value=''; fill(); setTimeout(()=>fbox.focus(),0); } };
    menu.addEventListener('click',e=>e.stopPropagation());
    menu.append(fbox,list); dd.append(ddBtn,menu); ddWrap.appendChild(dd);
    // 手动输入（保留，供精确路径与快捷测试）
    const man=el('div','ti manual'); man.innerHTML='<span class="lbl">手动</span>'; pi=el('input'); pi.id='respPathIn'; pi.placeholder='如 data.items[0].name'; pi.value=t.respPath||''; pi.spellcheck=false;
    pi.addEventListener('input',()=>{ t.respPath=pi.value; persist(); setLbl(); renderRespBody(); }); man.appendChild(pi);
    // 过滤（增强版，支持字段匹配语法）
    const drilled=getDrilled(t);
    const apiFields=apiResponseFields(drilled.data);
    const flt=filterBar(t,()=>{ persist(); renderRespBody(); },apiFields);
    tools.append(ddWrap,man,flt);
  }else tools.style.display='none';
  $('#bResH').textContent=Object.keys(r.headers||{}).length||'';
  renderRespBody();
}
export function renderRespBody(){
  const t=activeTab(); const r=t.response; if(!r||r.error) return;
  const d=getDrilled(t);
  const caps={table:d.canTable,object:d.hasJSON,raw:true,preview:d.canPrev,headers:true};
  if(!caps[t.respView]) t.respView=d.hasJSON?'object':(d.canPrev?'preview':'raw');
  $$('#resSubtabs .subtab').forEach(b=>{ const v=b.dataset.rv; b.classList.toggle('active',v===t.respView); b.classList.toggle('disabled',!caps[v]); if(v==='preview') b.style.display=d.canPrev?'':'none'; });
  const isT=t.respView==='table', isO=t.respView==='object', isR=t.respView==='raw';
  const pretty=t.prettyCells!==false;
  $('#prettyBtn').style.display=(isT||isO)?'':'none'; $('#prettyBtn').style.color=pretty?'var(--brand)':''; $('#prettyBtn').innerHTML=pretty?'✦ 美化':'✦ 原始';
  $('#treeExpand').style.display=isO?'':'none'; $('#treeCollapse').style.display=isO?'':'none';
  $('#wrapBtn').style.display=isR?'':'none';
  const pane=$('#resPane'); pane.innerHTML='';
  if(d.drillErr){ pane.innerHTML='<div class="prev-none">路径 <b>'+esc(t.respPath)+'</b> 在响应中不存在。</div>'; return; }
  const v=t.respView;
  if(v==='raw') pane.appendChild(viewRaw(r,d.data));
  else if(v==='object') pane.appendChild(viewObject(d.data,t));
  else if(v==='table') pane.appendChild(viewTable(d.data,t));
  else if(v==='preview') pane.appendChild(viewPreview(r));
  else pane.appendChild(viewHeaders(r));
}

/* ---- 预览 / Headers ---- */
function viewPreview(r){
  if(/^image\//i.test(r.contentType)&&r.blobUrl){ const w=el('div','prev-img-wrap'); const img=el('img'); img.src=r.blobUrl; w.appendChild(img); return w; }
  if(/text\/html/i.test(r.contentType)){ const f=el('iframe','prev-frame'); f.sandbox=''; f.srcdoc=r.text; return f; }
  return el('div','prev-none','无可预览内容（仅支持 HTML 与图片预览）。');
}
function viewHeaders(r){
  const wrap=el('div','tbl-wrap'); const tbl=el('table','dt'); const keys=Object.keys(r.headers||{});
  tbl.innerHTML='<thead><tr><th>Header</th><th>Value</th></tr></thead>'; const tb=el('tbody');
  if(!keys.length) tb.innerHTML='<tr><td colspan="2" style="color:var(--dimmer)">（无可见响应头 — 浏览器可能限制了部分头）</td></tr>';
  keys.forEach(k=>{ const tr=el('tr'); tr.innerHTML=`<td style="color:var(--j-key);white-space:nowrap">${esc(k)}</td><td>${esc(r.headers[k])}</td>`; tb.appendChild(tr); });
  tbl.appendChild(tb); wrap.appendChild(tbl); return wrap;
}

/* ===================== cURL：导入 + 导出 ===================== */
function tokenizeCurl(s){
  s=s.replace(/\\\r?\n/g,' ');
  const out=[]; let cur='',q=null,started=false;
  for(let i=0;i<s.length;i++){ const c=s[i];
    if(q){ if(c==='\\'&&q==='"'){cur+=(s[++i]||'');} else if(c===q)q=null; else cur+=c; }
    else if(c==='"'||c==="'"){q=c;started=true;}
    else if(c===' '||c==='\t'||c==='\n'||c==='\r'){ if(started){out.push(cur);cur='';started=false;} }
    else { cur+=c; started=true; }
  }
  if(started) out.push(cur); return out;
}
function parseCurl(text){
  let toks=tokenizeCurl(text.trim());
  // 剥离 curl / curl.exe 等前缀
  if(toks.length&&/^curl(\.exe)?$/i.test(toks[0])) toks=toks.slice(1);
  // 拆分 --flag=value / -X=value 等号写法为独立 token
  const flat=[];
  for(const t of toks){
    if(t.startsWith('--')||(/^-[A-Za-z]/.test(t)&&t.length>2)){
      const idx=t.indexOf('=');
      if(idx>0){ flat.push(t.slice(0,idx)); flat.push(t.slice(idx+1)); continue; }
    }
    flat.push(t);
  }
  toks=flat;
  const headers=[], datas=[]; let method=null,url='',getFlag=false;
  const addH=h=>{ const i=h.indexOf(':'); if(i<0){headers.push({on:true,k:h.trim(),v:''});return;} headers.push({on:true,k:h.slice(0,i).trim(),v:h.slice(i+1).trim()}); };
  for(let i=0;i<toks.length;i++){ let t=toks[i]; const nx=()=>toks[++i];
    if(t==='-X'||t==='--request') method=nx();
    else if(t.startsWith('-X')&&t.length>2) method=t.slice(2);
    else if(t==='-H'||t==='--header') addH(nx());
    else if(t.startsWith('-H')&&t.length>2) addH(t.slice(2));
    else if(t==='-d'||t==='--data'||t==='--data-raw'||t==='--data-ascii'||t==='--data-binary'||t==='--data-urlencode') datas.push(nx());
    else if(t.startsWith('-d')&&t.length>2) datas.push(t.slice(2));
    else if(t==='--json'){
      datas.push(nx());
      if(!headers.some(h=>h.k.toLowerCase()==='content-type')) headers.push({on:true,k:'Content-Type',v:'application/json'});
    }
    else if(t==='-u'||t==='--user'){ try{ headers.push({on:true,k:'Authorization',v:'Basic '+btoa(nx())}); }catch(e){} }
    else if(t==='-b'||t==='--cookie') headers.push({on:true,k:'Cookie',v:nx()});
    else if(t==='-A'||t==='--user-agent') headers.push({on:true,k:'User-Agent',v:nx()});
    else if(t==='-e'||t==='--referer') headers.push({on:true,k:'Referer',v:nx()});
    else if(t==='-G'||t==='--get') getFlag=true;
    else if(t==='--url') url=nx();
    else if(['--compressed','-L','--location','-k','--insecure','-s','--silent','-S','--show-error','-i','--include','-v','--verbose','-f','--fail','-#','--progress-bar'].includes(t)) {}
    else if(t.startsWith('-')) {}
    else if(!url) url=t;
  }
  if(!method) method = (datas.length && !getFlag) ? 'POST' : 'GET';
  method=method.toUpperCase();
  let body=datas.join('&');
  if(getFlag && body){ url += (url.includes('?')?'&':'?')+body; body=''; }
  const ct=headers.find(h=>h.k.toLowerCase()==='content-type');
  let bodyType='none';
  if(body){ if(ct&&/json/i.test(ct.v)) bodyType='json'; else if(/^\s*[\[{]/.test(body)) bodyType='json'; else bodyType='text'; }
  if(bodyType==='json'){ try{ body=JSON.stringify(JSON.parse(body),null,2); }catch(e){} }
  return {method,url,headers,body,bodyType};
}
function openCurlImport(){
  const bg=$('#modalBg'); const m=el('div','modal');
  m.innerHTML='<h3>导入 cURL</h3><div class="sub">粘贴一条 curl 命令，解析为新的请求 tab（支持 -X -H -d --data-raw -u -b -G --json、--flag=value 等号写法、curl.exe 前缀）。</div>';
  const f=el('div','field'); f.innerHTML='<label>cURL 命令</label>'; const ta=el('textarea','curl-ta'); ta.placeholder="curl 'https://api.example.com/users' -H 'Authorization: Bearer xxx' -H 'Content-Type: application/json' --data-raw '{\"a\":1}'"; f.appendChild(ta); m.appendChild(f);
  const acts=el('div','acts'); const sp=el('div'); sp.style.flex='1';
  const c=el('button','btn ghost','取消'); c.onclick=close;
  const ok=el('button','btn primary','解析并新建');
  ok.onclick=()=>{ const txt=ta.value.trim(); if(!txt){ setStatus('请粘贴 curl 命令','warn'); return; }
    try{ const p=parseCurl(txt); if(!p.url){ setStatus('未能从命令中解析出 URL','err'); return; }
      const nt=newTab({ name:'cURL: '+shortUrl(p.url), method:p.method, url:p.url, bodyType:p.bodyType, body:p.body,
        headers:(p.headers.length?p.headers.map(h=>({id:uid(),on:true,k:h.k,v:h.v})):[]).concat([blankRow()]) });
      syncUrlToParams(nt); nt.dirty=true; state.tabs.unshift(nt); state.activeTab=nt.id; renderAll(); persist(); close(); setStatus('已从 cURL 导入：'+p.method+' '+p.url,'ok');
      // 检测禁发头：直连下会被浏览器剥离，主动提醒开代理；http-gateway 面板转发天然携带禁发头，无需提醒
      const fb=canUseCap()?[]:p.headers.filter(h=>BROWSER_STRIP.test(h.k));
      if(fb.length){
        setStatus('⚠ 导入含浏览器禁发头（'+fb.map(h=>h.k).join(', ')+'）——发送时需开启「🛡 代理」，否则这些头会被剥离','warn');
        if(!ui.proxyOn) setTimeout(()=>{ const pb=$('#proxyBtn'); if(pb){ pb.classList.add('pulse-hint'); pb.scrollIntoView({behavior:'smooth',block:'center'}); setTimeout(()=>pb.classList.remove('pulse-hint'),2400); } },300);
      }
    }catch(e){ setStatus('cURL 解析失败：'+e.message,'err'); }
  };
  acts.append(c,sp,ok); m.appendChild(acts);
  bg.innerHTML=''; bg.appendChild(m); bg.classList.add('open'); ta.focus(); bg.onclick=e=>{if(e.target===bg)close();};
  function close(){ bg.classList.remove('open'); bg.innerHTML=''; }
}
function toCurl(t){
  let url=resolveVars(t.url.trim()); if(!/^[a-zA-Z][a-zA-Z0-9+.\-]*:\/\//.test(url)) url='https://'+url;
  const Q=s=>"'"+String(s).replace(/'/g,"'\\''")+"'";
  const parts=['curl -X '+t.method+' '+Q(url)];
  const headers={}; t.headers.filter(r=>r.on&&r.k).forEach(r=>headers[resolveVars(r.k)]=resolveVars(r.v));
  let body=null;
  if(!['GET','HEAD'].includes(t.method)){
    if(t.bodyType==='json'){ body=resolveVars(t.body); if(!Object.keys(headers).some(h=>h.toLowerCase()==='content-type')) headers['Content-Type']='application/json'; }
    else if(t.bodyType==='text') body=resolveVars(t.body);
    else if(t.bodyType==='form'){ body=t.formBody.filter(r=>r.on&&r.k).map(r=>encodeURIComponent(resolveVars(r.k))+'='+encodeURIComponent(resolveVars(r.v))).join('&'); if(!Object.keys(headers).some(h=>h.toLowerCase()==='content-type')) headers['Content-Type']='application/x-www-form-urlencoded'; }
  }
  Object.entries(headers).forEach(([k,v])=>parts.push('-H '+Q(k+': '+v)));
  if(body) parts.push('--data-raw '+Q(body));
  return parts.join(' \\\n  ');
}

/* ===================== 保存 / 载入 / 分组 ===================== */
function markDirty(t){ if(!t.dirty){ t.dirty=true; renderTabs(); } }
function findSaved(id){ for(const g of state.collections){ const r=g.requests.find(x=>x.id===id); if(r) return {g,r}; } return null; }
function snapshot(t){ return { method:t.method,url:t.url,params:JSON.parse(JSON.stringify(t.params)),headers:JSON.parse(JSON.stringify(t.headers)),bodyType:t.bodyType,body:t.body,formBody:JSON.parse(JSON.stringify(t.formBody)) }; }
function shortUrl(u){ try{ const x=new URL(/^[a-z]+:\/\//i.test(u)?u:'https://'+u.replace(/^\{\{[^}]+\}\}/,'http://x')); return (x.pathname&&x.pathname.length>1)?x.pathname:x.hostname; }catch(e){ return String(u).slice(0,28); } }
function saveCurrent(){
  const t=activeTab();
  if(t.savedId){ const f=findSaved(t.savedId); if(f){ Object.assign(f.r,snapshot(t)); f.r.name=t.name; t.dirty=false; persist(); renderTabs(); renderSidebar(); setStatus('已更新「'+t.name+'」','ok'); return; } }
  const groupOpts=state.collections.map(g=>`<option value="${g.id}">${esc(g.name)}</option>`).join('');
  openModal('保存请求','把当前请求存入一个分组',[
    {label:'名称',id:'mName',type:'text',value:(t.url? t.method+' '+shortUrl(t.url):'未命名请求')},
    {label:'分组',id:'mGroup',type:'select',html:groupOpts+'<option value="__new">＋ 新建分组…</option>'},
  ],vals=>{
    let gid=vals.mGroup;
    if(gid==='__new'||!state.collections.length){ const gn=prompt('新分组名称：','新分组'); if(!gn) return false; const g={id:uid(),name:gn,collapsed:false,requests:[]}; state.collections.push(g); gid=g.id; }
    const g=state.collections.find(x=>x.id===gid); const r=Object.assign({id:uid(),name:vals.mName||'未命名请求'},snapshot(t)); g.requests.push(r);
    t.savedId=r.id; t.name=r.name; t.dirty=false; persist(); renderTabs(); renderSidebar(); setStatus('已保存到「'+g.name+'」','ok');
  });
}
function openSaved(r){
  const exist=state.tabs.find(t=>t.savedId===r.id); if(exist){ state.activeTab=exist.id; renderAll(); return; }
  const t=newTab({ name:r.name,savedId:r.id,method:r.method,url:r.url, params:JSON.parse(JSON.stringify(r.params||[blankRow()])), headers:JSON.parse(JSON.stringify(r.headers||[blankRow()])), bodyType:r.bodyType||'none',body:r.body||'',formBody:JSON.parse(JSON.stringify(r.formBody||[blankRow()])) });
  if(!t.params.length)t.params=[blankRow()]; if(!t.headers.length)t.headers=[blankRow()]; if(!t.formBody.length)t.formBody=[blankRow()];
  state.tabs.unshift(t); state.activeTab=t.id; renderAll(); persist(); setStatus('已载入「'+r.name+'」');
}
function deleteSaved(g,r){ if(!confirm('删除已保存的请求「'+r.name+'」？'))return; g.requests=g.requests.filter(x=>x.id!==r.id); state.tabs.forEach(t=>{ if(t.savedId===r.id){t.savedId=null;t.dirty=true;} }); persist(); renderSidebar(); renderTabs(); }
function renameGroup(g){ const n=prompt('分组名称：',g.name); if(n==null)return; g.name=n.trim()||g.name; persist(); renderSidebar(); }
function deleteGroup(g){ if(!confirm('删除分组「'+g.name+'」及其中 '+g.requests.length+' 个请求？'))return; const ids=g.requests.map(r=>r.id); state.collections=state.collections.filter(x=>x.id!==g.id); state.tabs.forEach(t=>{ if(ids.includes(t.savedId)){t.savedId=null;t.dirty=true;} }); persist(); renderSidebar(); renderTabs(); }

/* ===================== tab 操作 ===================== */
function closeTab(t){
  if(t.dirty&&(t.url||t.savedId)){ if(!confirm('该 tab 有未保存修改，仍要关闭？'))return; }
  const i=state.tabs.indexOf(t); state.tabs.splice(i,1);
  if(!state.tabs.length){ const nt=newTab(); state.tabs.unshift(nt); state.activeTab=nt.id; }
  else if(state.activeTab===t.id) state.activeTab=state.tabs[Math.max(0,i-1)].id;
  renderAll(); persist();
}
/* ---- 右键菜单（tab 上右键调出） ---- */
function closeOthers(t){ state.tabs=state.tabs.filter(x=>x===t); state.activeTab=t.id; renderAll(); persist(); }
function closeRight(t){ const i=state.tabs.indexOf(t); state.tabs=state.tabs.slice(0,i+1); state.activeTab=t.id; renderAll(); persist(); }
function closeLeft(t){ const i=state.tabs.indexOf(t); state.tabs=state.tabs.slice(i); state.activeTab=t.id; renderAll(); persist(); }
let _ctxTab=null; // 右键菜单当前关联的 tab
let _ctxMenuClose=null; // 关闭函数
function showTabCtxMenu(e,t){
  e.preventDefault(); e.stopPropagation();
  _ctxTab=t;
  // 关闭旧菜单
  if(_ctxMenuClose) _ctxMenuClose();
  const menu=el('div','ctx-menu');
  menu.style.cssText='position:fixed;z-index:10001;background:var(--bg-2, #1e1f26);border:1px solid var(--line, #2a2b32);border-radius:8px;padding:4px 0;min-width:160px;box-shadow:0 8px 24px rgba(0,0,0,.4)';
  menu.style.left=Math.min(e.clientX,innerWidth-180)+'px';
  menu.style.top=Math.min(e.clientY,innerHeight-8)+'px';
  document.body.appendChild(menu);
  // 先挂载再读高度，确保 offsetHeight 正确
  menu.style.top=Math.min(e.clientY,innerHeight-menu.offsetHeight-8)+'px';
  const items=[
    {label:'✕ 关闭',action:()=>{closeTab(t);closeMenu();}},
    {label:'关闭其他',action:()=>{closeOthers(t);closeMenu();}},
    {label:'关闭右侧',action:()=>{closeRight(t);closeMenu();}},
    {label:'关闭左侧',action:()=>{closeLeft(t);closeMenu();}},
    {sep:true},
    {label:'✎ 重命名',action:()=>{const n=prompt('重命名 tab：',t.name);if(n!=null){t.name=n.trim()||t.name;renderTabs();persist();}closeMenu();}},
    {label:'📋 复制 URL',action:()=>{copy(t.url||'','URL 已复制');closeMenu();}},
    {label:'cURL 复制',action:()=>{copy(toCurl(t),'cURL 已复制');closeMenu();}},
  ];
  items.forEach(item=>{
    if(item.sep){ const hr=el('div'); hr.style.cssText='height:1px;background:var(--line,#2a2b32);margin:4px 0'; menu.appendChild(hr); return; }
    const b=el('button');
    b.textContent=item.label;
    b.style.cssText='display:block;width:100%;padding:6px 14px;text-align:left;font-size:12px;color:var(--ink,#d8dae2);background:none;border:none;cursor:pointer;white-space:nowrap';
    b.onmouseenter=()=>b.style.background='var(--surface,#262830)';
    b.onmouseleave=()=>b.style.background='none';
    b.onclick=item.action;
    menu.appendChild(b);
  });
  function closeMenu(){
    menu.remove(); _ctxMenuClose=null;
    document.removeEventListener('keydown',_onKey);
    document.removeEventListener('mousedown',_onDoc);
  }
  _ctxMenuClose=closeMenu;
  function _onKey(e2){ if(e2.key==='Escape') closeMenu(); }
  function _onDoc(e2){ if(!menu.contains(e2.target)) closeMenu(); }
  // 延迟绑定，避免当前右键事件立即触发关闭
  setTimeout(()=>{ document.addEventListener('keydown',_onKey); document.addEventListener('mousedown',_onDoc); }, 0);
}

/* ===================== 通用模态 ===================== */
function openModal(title,sub,fields,onOk){
  const bg=$('#modalBg'); const m=el('div','modal');
  m.innerHTML=`<h3>${esc(title)}</h3>${sub?`<div class="sub">${esc(sub)}</div>`:''}`;
  fields.forEach(f=>{ const fd=el('div','field'); fd.innerHTML=`<label>${esc(f.label)}</label>`+(f.type==='select'?`<select id="${f.id}">${f.html}</select>`:`<input id="${f.id}" type="text" value="${esc(f.value||'')}" />`); m.appendChild(fd); });
  const acts=el('div','acts'); const sp=el('div'); sp.style.flex='1';
  const cancel=el('button','btn ghost','取消'); cancel.onclick=close;
  const ok=el('button','btn primary','确定'); ok.onclick=()=>{ const vals={}; fields.forEach(f=>vals[f.id]=$('#'+f.id,m).value); if(onOk(vals)!==false) close(); };
  acts.append(sp,cancel,ok); m.appendChild(acts);
  bg.innerHTML=''; bg.appendChild(m); bg.classList.add('open');
  const first=m.querySelector('input,select'); if(first){first.focus(); if(first.select)first.select();}
  m.addEventListener('keydown',e=>{ if(e.key==='Enter'&&e.target.tagName!=='SELECT')ok.click(); if(e.key==='Escape')close(); });
  bg.onclick=e=>{ if(e.target===bg)close(); };
  function close(){ bg.classList.remove('open'); bg.innerHTML=''; }
}

/* ===================== 导入 / 导出集合（延迟到 initApi 绑定） ===================== */
function bindImportExport(){
  const eb=$('#exportBtn'); if(eb) eb.onclick=()=>{ const data=JSON.stringify({relay:2,exportedAt:new Date().toISOString(),collections:state.collections,envs:state.envs},null,2); const a=el('a'); a.href=URL.createObjectURL(new Blob([data],{type:'application/json'})); a.download='relay-export.json'; a.click(); setStatus('已导出集合与环境','ok'); };
  const ib=$('#importBtn'); if(ib) ib.onclick=()=>$('#fileInput').click();
  const fi=$('#fileInput'); if(fi) fi.onchange=e=>{ const f=e.target.files[0]; if(!f)return; const rd=new FileReader();
    rd.onload=()=>{ try{ const d=JSON.parse(rd.result); const cols=Array.isArray(d)?d:d.collections; if(!Array.isArray(cols)) throw new Error('格式不符'); cols.forEach(g=>{ g.id=uid(); (g.requests||[]).forEach(r=>r.id=uid()); }); state.collections=state.collections.concat(cols); if(d.envs&&Array.isArray(d.envs)){ d.envs.forEach(en=>{en.id=uid();}); state.envs=state.envs.concat(d.envs); renderEnv(); } persist(); renderSidebar(); setStatus('已导入 '+cols.length+' 个分组','ok'); }catch(err){ setStatus('导入失败：'+err.message,'err'); } $('#fileInput').value=''; };
    rd.readAsText(f);
  };
}

/* ===================== 响应工具按钮 ===================== */
function downloadResp(){ const t=activeTab(); const r=t.response; if(!r||r.error)return; const d=getDrilled(t); let name='response'; try{ const u=new URL(r.url); name=(u.pathname.split('/').pop()||'response'); }catch(e){} let blobUrl,revoke=false; if(r.isBinary&&r.blobUrl&&!t.respPath){ blobUrl=r.blobUrl; } else { const text=d.hasJSON?JSON.stringify(d.data,null,2):r.text; if(!/\./.test(name)) name+= d.hasJSON?'.json':/html/.test(r.contentType)?'.html':'.txt'; blobUrl=URL.createObjectURL(new Blob([text],{type:r.contentType||'text/plain'})); revoke=true; } const a=el('a'); a.href=blobUrl; a.download=name; a.click(); if(revoke)setTimeout(()=>URL.revokeObjectURL(blobUrl),1000); setStatus('已下载 '+name,'ok'); }

/* ===================== 事件绑定（延迟到 initApi 调用） ===================== */
function bindEvents(){
  const sb=$('#sendBtn'); if(sb) sb.onclick=send;
  const sv=$('#saveBtn'); if(sv) sv.onclick=saveCurrent;
  const cb=$('#curlBtn'); if(cb) cb.onclick=()=>copy(toCurl(activeTab()),'cURL 已复制');
  const ci=$('#curlImportBtn'); if(ci) ci.onclick=openCurlImport;
  const cr=$('#copyResBtn'); if(cr) cr.onclick=()=>{ const t=activeTab(); const d=getDrilled(t); if(!t.response||t.response.error)return; copy(d.hasJSON?JSON.stringify(d.data,null,2):(t.response.text||''),'已复制'); };
  const dl=$('#dlBtn'); if(dl) dl.onclick=downloadResp;
  const wr=$('#wrapBtn'); if(wr) wr.onclick=()=>{ const on=toggleRawWrap(); $('#wrapBtn').style.color=on?'var(--brand)':''; renderRespBody(); };
  const pt=$('#prettyBtn'); if(pt) pt.onclick=()=>{ const t=activeTab(); t.prettyCells=(t.prettyCells===false); persist(); renderRespBody(); };
  const te=$('#treeExpand'); if(te) te.onclick=()=>{ activeTab().treeOpen='all'; renderRespBody(); };
  const tc=$('#treeCollapse'); if(tc) tc.onclick=()=>{ activeTab().treeOpen='none'; renderRespBody(); };
  const url=$('#url');
  if(url){
    url.addEventListener('input',e=>{ const t=activeTab(); t.url=e.target.value; markDirty(t); updateResolvedPreview(); });
    url.addEventListener('change',e=>{ const t=activeTab(); t.url=e.target.value; syncUrlToParams(t); if(t.reqTab==='params')renderReqEditor(); persist(); });
    url.addEventListener('keydown',e=>{ if((e.metaKey||e.ctrlKey)&&e.key==='Enter') send(); });
  }
  $$('#reqSubtabs .subtab').forEach(b=>b.onclick=()=>{ activeTab().reqTab=b.dataset.rt; renderReqEditor(); persist(); });
  $$('#resSubtabs .subtab').forEach(b=>b.onclick=()=>{ if(b.classList.contains('disabled'))return; activeTab().respView=b.dataset.rv; renderRespBody(); persist(); });
  const srch=$('#search'); if(srch) srch.addEventListener('input',renderSidebar);
  const ng=$('#newGroup'); if(ng) ng.onclick=()=>{ const n=prompt('新分组名称：','新分组'); if(!n)return; state.collections.push({id:uid(),name:n.trim(),collapsed:false,requests:[]}); persist(); renderSidebar(); };
  const ts=$('#toggleSide'); if(ts) ts.onclick=()=>{ ui.sideCollapsed=!ui.sideCollapsed; $('#main').classList.toggle('collapsed',ui.sideCollapsed); persist(); };
  const tb=$('#tabbar'); if(tb) tb.addEventListener('scroll',updateTabFade);
  const lb=$('#layoutBtn'); if(lb) lb.onclick=()=>{ ui.layout = ui.layout==='h'?'v':'h'; applyLayout(); persist(); };
  const pb=$('#proxyBtn'); if(pb) pb.onclick=()=>{ if(canUseCap()){ setStatus('面板模式为宿主 http-gateway 转发，无需本地代理','ok'); return; } ui.proxyOn=!ui.proxyOn; applyProxyBtn(); persist(); setStatus(ui.proxyOn?'已开启跨域代理 · 请求经本地后端 /__proxy 转发':'已关闭代理 · 浏览器直连','ok'); };
  document.addEventListener('keydown',e=>{ if(currentView()!=='api')return; if((e.metaKey||e.ctrlKey)&&e.key==='Enter'){ e.preventDefault(); send(); } if((e.metaKey||e.ctrlKey)&&(e.key==='s'||e.key==='S')){ e.preventDefault(); saveCurrent(); } });
}
function applyProxyBtn(){ const b=$('#proxyBtn'); if(!b)return; if(canUseCap()){ b.innerHTML='🛡 宿主转发'; b.style.color='var(--dim)'; b.style.borderColor=''; b.title='面板模式经宿主 http-gateway 转发目标，无 CORS/混合内容/禁发头限制'; return; } b.innerHTML=ui.proxyOn?(_panelMode?'🛡 代理: 开(中继)':'🛡 代理: 开'):'🛡 代理: 关'; b.style.color=ui.proxyOn?'var(--brand)':''; b.style.borderColor=ui.proxyOn?'var(--brand)':''; }

/* 分隔条拖拽（适配上下/左右，窄面板友好） */
function bindDividerDrag(){
  const div=$('#divider'), split=$('#split'); if(!div||!split)return;
  let dragging=false;
  div.addEventListener('mousedown',e=>{ dragging=true; document.body.style.cursor=ui.layout==='h'?'col-resize':'row-resize'; document.body.style.userSelect='none'; e.preventDefault(); });
  document.addEventListener('mousemove',e=>{ if(!dragging)return; const r=split.getBoundingClientRect();
    if(ui.layout==='h'){ const w=Math.max(160,Math.min(Math.max(60,r.width-180),e.clientX-r.left)); ui.reqW=w; split.style.setProperty('--reqW',w+'px'); }
    else{ const h=Math.max(80,Math.min(Math.max(80,r.height-120),e.clientY-r.top)); ui.reqH=h; split.style.setProperty('--reqH',h+'px'); } });
  document.addEventListener('mouseup',()=>{ if(dragging){ dragging=false; document.body.style.cursor=''; document.body.style.userSelect=''; persist(); } });
}
/* 表格单元格悬停浮层：显示完整内容（截断或较长时） */
function bindCellTooltip(){
  const tip=$('#cellTip'); if(!tip)return;
  let on=false;
  const wantShow=td=>{ const full=td.getAttribute('data-full'); if(full==null||full==='') return null; const truncated=td.scrollWidth>td.clientWidth+1; return (truncated||full.length>56)?full:null; };
  document.addEventListener('mouseover',e=>{ const x=e.target; if(!(x instanceof Element))return; const td=x.closest('td[data-full]'); if(!td){ if(on){tip.classList.remove('show');on=false;} return; } const full=wantShow(td); if(full==null){ if(on){tip.classList.remove('show');on=false;} return; } tip.textContent=full.length>2000?full.slice(0,2000)+'…':full; tip.classList.add('show'); on=true; });
  document.addEventListener('mousemove',e=>{ if(!on)return; const pad=14,w=tip.offsetWidth,h=tip.offsetHeight; let x=e.clientX+pad,y=e.clientY+pad; if(x+w>innerWidth-8)x=e.clientX-w-pad; if(y+h>innerHeight-8)y=e.clientY-h-pad; tip.style.left=Math.max(8,x)+'px'; tip.style.top=Math.max(8,y)+'px'; });
  document.addEventListener('mouseout',e=>{ const x=e.target; if(!(x instanceof Element))return; if(x.closest('td[data-full]')){ tip.classList.remove('show'); on=false; } });
}
function applyLayout(){ const split=$('#split'); if(!split)return; split.classList.toggle('h',ui.layout==='h'); const defH=_panelMode?180:240, defW=_panelMode?320:520; split.style.setProperty('--reqH',(ui.reqH||defH)+'px'); split.style.setProperty('--reqW',(ui.reqW||defW)+'px'); const lb=$('#layoutBtn'); if(lb) lb.innerHTML = ui.layout==='h'?'⇅ 上下':'⇄ 左右'; }

/* ===================== 总渲染 + 初始化 ===================== */
function renderAll(){ renderTabs(); renderRequestBar(); renderReqEditor(); renderResponse(); renderSidebar(); renderEnv(); }
export function initApi(){
  // 先绑定所有 DOM 事件（DOM 必须已就绪）
  bindMethodMenu();
  bindTopEvents();
  bindImportExport();
  bindEvents();
  bindDividerDrag();
  bindCellTooltip();
  // 加载状态并首渲染
  load();
  // 面板模式：侧栏默认折叠（窄面板友好），但布局偏好保留用户上次选择
  if(_panelMode && !localStorage.getItem(LS_UI)) ui.sideCollapsed=true;
  const main=$('#main'); if(main) main.classList.toggle('collapsed',ui.sideCollapsed);
  applyLayout();
  applyProxyBtn();
  renderAll();
}

/* ===================== 内部状态导出 ===================== */
export function getApiState() { return state; }
export { activeTab as getActiveTab };
