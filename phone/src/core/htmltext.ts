/**
 * HTML → 可读文本：给「读取网页」工具用，把页面压成模型好消化的纯文本。
 */

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', middot: '·',
  hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', times: '×',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

export function extractTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : '';
}

/** 去掉脚本、样式等与正文无关的块，再剥离标签。 */
export function htmlToText(html: string, maxChars = 12000): string {
  let s = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<title[\s\S]*?<\/title>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(br|hr)\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre|table|header|footer|nav|main)>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  // 压缩空白：行内多空格合一，连续空行合一
  s = s
    .split('\n')
    .map((l) => l.replace(/[ \t\f\v\u00a0]+/g, ' ').trim())
    .filter((l, idx, arr) => l !== '' || idx === 0 || arr[idx - 1] !== '')
    .join('\n')
    .trim();
  return s.length > maxChars ? `${s.slice(0, maxChars)}\n…（网页过长，已截断）` : s;
}

export function clipText(s: string, maxChars: number): string {
  return s.length > maxChars ? `${s.slice(0, maxChars)}\n…（过长，已截断，共 ${s.length} 字）` : s;
}

/** 从尚未闭合的工具参数 JSON 字符串中增量提取指定字符串字段（如 "html" / "title"）。 */
export function extractJsonStringField(partialJson: string, field: string): string {
  if (!partialJson) return '';
  const keyRe = new RegExp(`"${field}"\\s*:\\s*"`);
  const m = keyRe.exec(partialJson);
  if (!m) return '';
  let i = m.index + m[0].length;
  let out = '';
  while (i < partialJson.length) {
    const ch = partialJson[i];
    if (ch === '\\') {
      if (i + 1 >= partialJson.length) break;
      const nx = partialJson[i + 1];
      if (nx === 'n') out += '\n';
      else if (nx === 'r') out += '\r';
      else if (nx === 't') out += '\t';
      else if (nx === '"' || nx === '\\' || nx === '/') out += nx;
      else if (nx === 'u' && i + 5 < partialJson.length) {
        const hex = partialJson.slice(i + 2, i + 6);
        const code = parseInt(hex, 16);
        if (!Number.isNaN(code)) {
          out += String.fromCharCode(code);
          i += 6;
          continue;
        }
      } else {
        out += nx;
      }
      i += 2;
      continue;
    }
    if (ch === '"') break;
    out += ch;
    i++;
  }
  return out;
}

/**
 * 构建注入沙箱页的主题 CSS 变量 + 完整 v2.1 window.polaris 宿主能力总线 SDK + 运行时错误自愈上报：
 * 命名空间：
 * - polaris.files: pick({accept?,binary?}), save(name,content,{mime?,base64?}), saf.{pick,list,read,write,delete}, temp.{list,read,write,delete}
 * - polaris.net: http({url,method?,headers?,body?,timeoutMs?,responseType?}), search(query,opts?), fetchPage(url)（免 CORS 代理，保留 polaris.http 兼容）
 * - polaris.ai: complete({prompt?,messages?,system?,maxTokens?}), translate({text,from?,to?,engine?}), vision({prompt?,image?,tempPath?})
 * - polaris.media: draw({prompt,size?,n?,usePersona?,addToGallery?}), gallery.list(), takePhoto(), parseSheet({base64?,text?,tempPath?,name?}), buildSheet({sheets?,headers?,rows?,format?,filename?,saveToTemp?})
 * - polaris.device: info(), location(), clipboard.{read,write}(), notify(title,text), vibrate(msOrPattern), speak(text), openUrl(url), share({title?,text?,url?}), battery(), network(), hardware(action,args), sensors(action,args), schedule(action,args), saveFile(name,mime,textOrOpts)
 * - polaris.storage: kv.{get,set,del,keys,clear} + collection(name).{list,get,insert,update,remove,query} + onChange(fn)
 * - polaris.host: getTheme(), onThemeChange(fn), getViewport(), getLayoutMode(), isFullscreen(), setFullscreen(on), onLayoutChange(fn), openPanel(id), dockPanel(id,pos), ask(text,opts), memory.{list,add}(), session.current(), toast(), resize(), close()
 * - polaris.panel: registerActions(specs, handler), setStateSnapshot(obj), onCommand(fn), emitEvent(name, data), onEvent(name, fn)
 * - polaris.ui: confirm(title), prompt(title, placeholder)
 * - polaris.browser: open(url,opts), playVideo(opts), act(action,params), close()
 */
export function buildSandboxedDocument(rawHtml: string, initialData?: unknown, scheme: 'system' | 'light' | 'dark' = 'system'): string {
  const lightVars = '--bg:#f6f7fb;--surface:#ffffff;--surface-2:#eef0f6;--text:#14171f;--muted:#687082;--border:#e3e6ef;--accent:#4f5bff;--danger:#dc3d43;--ok:#1f9a62;color-scheme:light;';
  const darkVars = '--bg:#0d0f14;--surface:#151922;--surface-2:#1f2430;--text:#e8ebf2;--muted:#939bab;--border:#262b38;--accent:#7b86ff;--danger:#ff6b70;--ok:#46c98a;color-scheme:dark;';
  const baseCss = '*,*::before,*::after{box-sizing:border-box;}html,body{background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,\'PingFang SC\',sans-serif;margin:0;}html[data-pl-layout="fill"],html[data-pl-layout="fill"] body{height:100%;}';
  const themeStyle =
    scheme === 'dark'
      ? `<style>:root{${darkVars}}${baseCss}</style>`
      : scheme === 'light'
        ? `<style>:root{${lightVars}}${baseCss}</style>`
        : `<style>:root{${lightVars}}@media(prefers-color-scheme:dark){:root{${darkVars}}}${baseCss}</style>`;
  const serializedInit = JSON.stringify(initialData ?? null).replace(/</g, '\\u003c');
  const shim = `<script>(function(){if(window.polaris&&window.polaris.__v>=2)return;var seq=0,pend={},initData=${serializedInit},dataCbs=[],cmdCbs=[],evtCbs={},layoutCbs=[],themeCbs=[],storageCbs=[],actHandler=null,themeState='light',layoutMode='auto',fsState=false,autoTimer=0,lastAutoH=0,autoBurst=0,autoBurstTs=0,autoActive=false,ro=null,mo=null;var LIGHT={bg:'#f6f7fb',surface:'#ffffff','surface-2':'#eef0f6',text:'#14171f',muted:'#687082',border:'#e3e6ef',accent:'#4f5bff',danger:'#dc3d43',ok:'#1f9a62'};var DARK={bg:'#0d0f14',surface:'#151922','surface-2':'#1f2430',text:'#e8ebf2',muted:'#939bab',border:'#262b38',accent:'#7b86ff',danger:'#ff6b70',ok:'#46c98a'};function applyTheme(t){var mode=t==='dark'?'dark':'light';var changed=mode!==themeState;themeState=mode;var map=mode==='dark'?DARK:LIGHT;var r=document.documentElement;if(r){Object.keys(map).forEach(function(k){r.style.setProperty('--'+k,map[k]);});r.style.colorScheme=mode;r.setAttribute('data-pl-theme',mode);}if(changed){themeCbs.forEach(function(fn){try{fn(mode);}catch(err){}});}}function measureNaturalHeight(){var b=document.body;if(!b)return 0;var br=b.getBoundingClientRect();var cs=window.getComputedStyle?window.getComputedStyle(b):null;var pb=cs?parseFloat(cs.paddingBottom)||0:0;var maxB=0;var ch=b.children;for(var i=0;i<ch.length;i++){var el=ch[i];var tag=el.tagName;if(tag==='SCRIPT'||tag==='STYLE'||tag==='LINK')continue;var ecs=window.getComputedStyle?window.getComputedStyle(el):null;if(ecs&&(ecs.display==='none'||ecs.position==='fixed'))continue;var rect=el.getBoundingClientRect();var mb=ecs?parseFloat(ecs.marginBottom)||0:0;var bot=rect.bottom-br.top+mb;if(bot>maxB)maxB=bot;}var childH=Math.ceil(maxB+pb);var scrollH=Math.ceil(b.scrollHeight||0);var vh=window.innerHeight||0;if(childH>24&&scrollH>childH+100&&vh>0&&Math.abs(scrollH-vh)<=24)return childH;return Math.max(childH,scrollH>0&&childH===0?scrollH:childH);}function scheduleAutoMeasure(){if(layoutMode!=='auto')return;if(autoTimer)clearTimeout(autoTimer);autoTimer=setTimeout(function(){autoTimer=0;if(layoutMode!=='auto')return;var now=Date.now();if(now-autoBurstTs>2000){autoBurst=0;autoBurstTs=now;}if(autoBurst>=12)return;var h=measureNaturalHeight();if(h>=40&&Math.abs(h-lastAutoH)>8){lastAutoH=h;autoBurst++;parent.postMessage({type:'polaris:resize',height:h,auto:true},'*');}},120);}function setLayout(mode,fs){var nextMode=mode==='fill'?'fill':'auto';var nextFs=!!fs;var changed=nextMode!==layoutMode||nextFs!==fsState;layoutMode=nextMode;fsState=nextFs;if(document.documentElement)document.documentElement.setAttribute('data-pl-layout',layoutMode);if(layoutMode==='auto'){if(!autoActive&&document.body){autoActive=true;if(typeof ResizeObserver==='function'){ro=new ResizeObserver(scheduleAutoMeasure);ro.observe(document.body);}if(typeof MutationObserver==='function'){mo=new MutationObserver(scheduleAutoMeasure);mo.observe(document.body,{childList:true,subtree:true});}}lastAutoH=0;scheduleAutoMeasure();}else{if(autoTimer){clearTimeout(autoTimer);autoTimer=0;}}if(changed){layoutCbs.forEach(function(fn){try{fn({layoutMode:layoutMode,fullscreen:fsState});}catch(err){}});}}window.addEventListener('error',function(ev){try{parent.postMessage({type:'polaris:runtime-error',message:String(ev.message||'运行错误'),line:Number(ev.lineno)||0,col:Number(ev.colno)||0,stack:ev.error&&ev.error.stack?String(ev.error.stack).slice(0,800):''},'*');}catch(e){}});window.addEventListener('unhandledrejection',function(ev){try{var r=ev.reason;parent.postMessage({type:'polaris:runtime-error',message:String(r&&r.message?r.message:r||'未捕获的异步异常'),line:0,col:0,stack:r&&r.stack?String(r.stack).slice(0,800):''},'*');}catch(e){}});window.addEventListener('message',function(e){var d=e.data;if(!d||typeof d!=='object')return;if(d.type==='polaris:init'){if(d.theme)applyTheme(d.theme);if(d.layoutMode||d.fullscreen!==undefined)setLayout(d.layoutMode||'auto',!!d.fullscreen);if(d.data!==undefined&&d.data!==null)initData=d.data;dataCbs.forEach(function(fn){try{fn(initData,d);}catch(err){}});return;}if(d.type==='polaris:theme'){if(d.theme)applyTheme(d.theme);return;}if(d.type==='polaris:layout-change'){setLayout(d.layoutMode||layoutMode,d.fullscreen!==undefined?!!d.fullscreen:fsState);return;}if(d.type==='polaris:storage-changed'){storageCbs.forEach(function(fn){try{fn(d);}catch(err){}});try{window.dispatchEvent(new CustomEvent('polaris:storage-changed',{detail:d}));}catch(err){}return;}if(d.type==='polaris:panel-act'){var aid=d.actId,act=d.action,params=d.params||{};Promise.resolve().then(function(){if(typeof actHandler==='function')return actHandler(act,params);for(var i=0;i<cmdCbs.length;i++){var r=cmdCbs[i](act,params);if(r!==undefined)return r;}throw new Error('面板未注册该动作：'+act);}).then(function(res){parent.postMessage({type:'polaris:panel-act-reply',actId:aid,ok:true,result:res},'*');},function(err){parent.postMessage({type:'polaris:panel-act-reply',actId:aid,ok:false,error:err&&err.message?err.message:String(err)},'*');});return;}if(d.type==='polaris:event'){var list=evtCbs[d.event]||[];list.forEach(function(fn){try{fn(d.payload);}catch(err){}});return;}if(d.type!=='polaris:reply'||!d.reqId)return;var fn=pend[d.reqId];if(fn){delete pend[d.reqId];fn(d);}});function call(type,body,timeoutMs){return new Promise(function(res,rej){var id=++seq;var ms=typeof timeoutMs==='number'&&timeoutMs>=0?timeoutMs:120000;var timer=ms>0?setTimeout(function(){if(pend[id]){delete pend[id];rej(new Error('宿主调用超时：'+type));}},ms):0;pend[id]=function(r){if(timer)clearTimeout(timer);r.ok?res(r.value!==undefined?r.value:r.result):rej(new Error(r.error||'error'));};parent.postMessage(Object.assign({type:type,reqId:id},body||{}),'*');});}var kv={get:function(k){return call('polaris:kv.get',{key:k});},set:function(k,v){return call('polaris:kv.set',{key:k,value:v});},del:function(k){return call('polaris:kv.del',{key:k});},keys:function(){return call('polaris:kv.keys',{});},clear:function(){return call('polaris:kv.clear',{});}};function collection(name){return{list:function(){return call('polaris:col.op',{col:name,op:'list'});},get:function(id){return call('polaris:col.op',{col:name,op:'get',id:id});},insert:function(doc){return call('polaris:col.op',{col:name,op:'insert',doc:doc});},update:function(id,patch){return call('polaris:col.op',{col:name,op:'update',id:id,patch:patch});},remove:function(id){return call('polaris:col.op',{col:name,op:'remove',id:id});},query:function(filter){return call('polaris:col.op',{col:name,op:'query',filter:filter||{}});}};}var httpFn=function(req){var o=typeof req==='string'?{url:req}:(req||{});var t=typeof o.timeoutMs==='number'&&o.timeoutMs>0?o.timeoutMs+15000:135000;return call('polaris:http',{req:o},t);};var askFn=function(text,opts){var o=opts||{};parent.postMessage({type:'polaris:ask',text:String(text||''),send:!!o.send},'*');};var toastFn=function(text,kind){parent.postMessage({type:'polaris:toast',text:String(text||''),kind:kind||'info'},'*');};var resizeFn=function(h){parent.postMessage({type:'polaris:resize',height:Number(h)||0,auto:false},'*');};var closeFn=function(){parent.postMessage({type:'polaris:close'},'*');};window.polaris={__v:2,ask:askFn,toast:toastFn,resize:resizeFn,close:closeFn,http:httpFn,kv:kv,getData:function(){return initData;},onData:function(fn){if(typeof fn==='function'){dataCbs.push(fn);if(initData!==null)fn(initData);}},callTool:function(tool,args){return call('polaris:tool.call',{tool:tool,args:args||{}});},tool:function(tool,args){return call('polaris:tool.call',{tool:tool,args:args||{}});},storage:{kv:kv,collection:collection,onChange:function(fn){if(typeof fn==='function')storageCbs.push(fn);}},files:{pick:function(opts){return call('polaris:files.op',Object.assign({op:'pick'},opts||{}),600000);},save:function(name,content,opts){var o=opts||{};var payload=o.base64?{op:'save',name:String(name||'file.bin'),mime:String(o.mime||'application/octet-stream'),base64:String(typeof content==='string'&&content?content:o.base64)}:{op:'save',name:String(name||'file.txt'),mime:String(o.mime||'text/plain'),text:String(content!=null?content:'')};return call('polaris:files.op',payload,600000);},saf:{pick:function(){return call('polaris:files.op',{op:'saf.pick'},600000);},list:function(){return call('polaris:files.op',{op:'saf.list'});},read:function(name,opts){return call('polaris:files.op',Object.assign({op:'saf.read',name:String(name||'')},opts||{}));},write:function(name,data){var o=typeof data==='string'?{text:data}:(data||{});return call('polaris:files.op',Object.assign({op:'saf.write',name:String(name||'')},o));},delete:function(name){return call('polaris:files.op',{op:'saf.delete',name:String(name||'')});}},temp:{list:function(filter){return call('polaris:files.op',{op:'temp.list',filter:filter||{}});},read:function(path){return call('polaris:files.op',{op:'temp.read',path:String(path||'')});},write:function(opts){return call('polaris:files.op',Object.assign({op:'temp.write'},opts||{}));},delete:function(path){return call('polaris:files.op',{op:'temp.delete',path:String(path||'')});}}},net:{http:httpFn,search:function(query,opts){return call('polaris:tool.call',{tool:'web_search',args:Object.assign({query:String(query||'')},opts||{})});},fetchPage:function(url){return call('polaris:tool.call',{tool:'web_fetch',args:{url:String(url||'')}});}},ai:{complete:function(req){return call('polaris:ai.complete',{req:typeof req==='string'?{prompt:req}:(req||{})});},translate:function(req){return call('polaris:ai.translate',{req:typeof req==='string'?{text:req}:(req||{})});},vision:function(req){return call('polaris:ai.vision',{req:typeof req==='string'?{image:req}:(req||{})});}},media:{draw:function(opts){return call('polaris:media.draw',{opts:typeof opts==='string'?{prompt:opts}:(opts||{})},180000);},gallery:{list:function(){return call('polaris:media.gallery.list',{});}},takePhoto:function(){return call('polaris:media.op',{op:'takePhoto'},600000);},parseSheet:function(opts){return call('polaris:media.op',Object.assign({op:'parseSheet'},typeof opts==='string'?{tempPath:opts}:(opts||{})));},buildSheet:function(opts){return call('polaris:media.op',Object.assign({op:'buildSheet'},opts||{}));}},device:{info:function(){return call('polaris:device.op',{op:'info'});},location:function(){return call('polaris:device.op',{op:'location'});},clipboard:{read:function(){return call('polaris:device.op',{op:'clipboard.read'});},write:function(text){return call('polaris:device.op',{op:'clipboard.write',text:String(text||'')});}},notify:function(title,text){return call('polaris:device.op',{op:'notify',title:String(title||''),text:String(text||'')});},vibrate:function(msOrPattern){return call('polaris:device.op',Array.isArray(msOrPattern)?{op:'vibrate',pattern:msOrPattern}:{op:'vibrate',ms:Number(msOrPattern)||200});},speak:function(text){return call('polaris:device.op',{op:'speak',text:String(text||'')});},openUrl:function(url){return call('polaris:device.op',{op:'openUrl',url:String(url||'')});},share:function(opts){return call('polaris:device.op',Object.assign({op:'share'},typeof opts==='string'?{text:opts}:(opts||{})));},battery:function(){return call('polaris:device.op',{op:'battery'});},network:function(){return call('polaris:device.op',{op:'network'});},hardware:function(action,args){return call('polaris:device.op',Object.assign({op:'hardware',action:String(action||'')},args||{}));},sensors:function(action,args){return call('polaris:device.op',Object.assign({op:'sensors',action:String(action||'read')},args||{}));},schedule:function(action,args){return call('polaris:device.op',Object.assign({op:'schedule',action:String(action||'')},args||{}));},saveFile:function(name,mime,textOrOpts){var o=textOrOpts&&typeof textOrOpts==='object'?textOrOpts:{text:String(textOrOpts!=null?textOrOpts:'')};return call('polaris:device.op',Object.assign({op:'saveFile',name:String(name||'file.txt'),mime:String(mime||'text/plain')},o),600000);}},host:{getTheme:function(){return themeState;},onThemeChange:function(fn){if(typeof fn==='function'){themeCbs.push(fn);}},getViewport:function(){return{width:window.innerWidth,height:window.innerHeight};},getLayoutMode:function(){return layoutMode;},isFullscreen:function(){return fsState;},setFullscreen:function(on){parent.postMessage({type:'polaris:host.setFullscreen',on:!!on},'*');},onLayoutChange:function(fn){if(typeof fn==='function')layoutCbs.push(fn);},openPanel:function(panelId){parent.postMessage({type:'polaris:host.openPanel',panelId:String(panelId||'')},'*');},dockPanel:function(panelId,position){parent.postMessage({type:'polaris:host.dockPanel',panelId:String(panelId||''),position:String(position||'top')},'*');},ask:askFn,toast:toastFn,resize:resizeFn,close:closeFn,memory:{list:function(){return call('polaris:host.memory.list',{});},add:function(text){return call('polaris:host.memory.add',{text:String(text||'')});}},session:{current:function(){return call('polaris:host.session.current',{});}}},panel:{registerActions:function(specs,handler){actHandler=handler||null;parent.postMessage({type:'polaris:panel-register',actions:Array.isArray(specs)?specs:[]},'*');},setStateSnapshot:function(obj){parent.postMessage({type:'polaris:panel-state',state:obj||{}},'*');},onCommand:function(a,b){if(typeof a==='string'&&typeof b==='function'){cmdCbs.push(function(act,params){if(act===a)return b(params);});}else if(typeof a==='function'){cmdCbs.push(a);}},emitEvent:function(name,data){parent.postMessage({type:'polaris:panel-emit',event:String(name||''),payload:data},'*');},onEvent:function(name,fn){if(!evtCbs[name])evtCbs[name]=[];evtCbs[name].push(fn);}},study:{report:function(snapshot,actionText){parent.postMessage({type:'polaris:study-report',snapshot:snapshot||{},actionText:actionText?String(actionText):''},'*');},poke:function(summary){parent.postMessage({type:'polaris:study-poke',summary:String(summary||'')},'*');},rewind:function(note){parent.postMessage({type:'polaris:study-rewind',note:note?String(note):''},'*');},onAction:function(fn){if(typeof fn==='function'){actHandler=fn;parent.postMessage({type:'polaris:panel-register',actions:[{name:'setParam',description:'调参演示'},{name:'jump',description:'跳转帧'},{name:'play',description:'播放演示'},{name:'highlightX',description:'标出坐标'},{name:'reset',description:'重置'}]},'*');}}},browser:{open:function(url,opts){var o=opts||{};return call('polaris:tool.call',{tool:'browser_open',args:Object.assign({url:String(url||'')},o)});},playVideo:function(opts){var o=typeof opts==='string'?{url:opts}:(opts||{});return call('polaris:tool.call',{tool:'browser_open',args:o});},act:function(action,params){return call('polaris:tool.call',{tool:'browser_act',args:Object.assign({action:String(action||'')},params||{})});},close:function(){return call('polaris:tool.call',{tool:'browser_open',args:{mode:'hide'}});}},ui:{confirm:function(title){return call('polaris:ui.confirm',{title:String(title||'请确认')},600000);},prompt:function(title,placeholder){return call('polaris:ui.prompt',{title:String(title||'请输入'),placeholder:String(placeholder||'')},600000);}}};function fireReady(){parent.postMessage({type:'polaris:ready'},'*');}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',fireReady,{once:true});}else{setTimeout(fireReady,0);}window.addEventListener('load',function(){if(layoutMode==='auto')scheduleAutoMeasure();});})();</script>`;
  const headInject = `${themeStyle}${shim}`;
  if (/<head[^>]*>/i.test(rawHtml)) return rawHtml.replace(/<head[^>]*>/i, (m) => `${m}${headInject}`);
  if (/<html[^>]*>/i.test(rawHtml)) return rawHtml.replace(/<html[^>]*>/i, (m) => `${m}<head>${headInject}</head>`);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${headInject}</head><body>${rawHtml}</body></html>`;
}
