# 定位地图（locate-map）

用户说「定位 / 看位置 / 我在哪 / 给我地图」等触发词时，按本技能执行：读手机位置 → 渲染地图卡片。

## 执行流程

1. 调 `phone` 工具 `action: location` 读当前坐标（设备离线时告知用户需打开 App 后重试，不要反复重试）。
2. 用 `render` 工具渲染下方 HTML 模板（**手机端适配，禁外链脚本，瓦片直连高德在线服务，不走后端**），替换占位符：
   - `{{LAT}}` = latitude（WGS84 原始值，保留 6 位小数）
   - `{{LNG}}` = longitude
   - `{{ACC}}` = accuracy（米；缺失填 0）
   - `{{Z}}` = 初始缩放级别，默认 16；用户说「看大范围」给 14-15，「看详细」给 17-18
3. 渲染完成后向用户简要说明：位置 + 精度 + 可切换卫星图。

## 技术要点（改模板时必读）

- 高德瓦片是 GCJ02（火星坐标），手机 GPS 返回 WGS84，模板内置 `w2g()` 纠偏，**替换坐标即可，不要删纠偏代码**，否则标记偏移几百米。
- 面板环境禁止外链 `<script src>`（会渲染失败），所以是手写 canvas 瓦片查看器，不依赖 Leaflet。
- 瓦片源（免 key）：标准 `webrd0{1-4}.is.autonavi.com/...style=8`；卫星 `webst0{1-4}.is.autonavi.com/...style=6`。
- 支持交互：拖拽 / 双指缩放 / 双击放大 / 滚轮 / ＋－按钮 / 输入任意坐标 / 复制坐标 / 卫星标准切换。
- 若用户报瓦片全空白：高德非官方接口可能限流，换源方案——腾讯瓦片 `rt{s}.map.gtimg.cn/realtimerender?z={z}&x={x}&y={y}&type=vector&style=0` 或天地图（需 key）。

## HTML 模板（整份复制进 render，只改占位符）

```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<title>坐标地图</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; -webkit-tap-highlight-color:transparent; }
  html,body { height:100%; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; background:#0f1419; overflow:hidden; }
  #app { display:flex; flex-direction:column; height:100%; }
  header { background:#1a2230; color:#e8edf2; padding:10px 12px; display:flex; align-items:center; gap:10px; border-bottom:1px solid #2a3648; z-index:10; }
  header .title { font-weight:600; font-size:14px; white-space:nowrap; }
  #coordText { font-family:ui-monospace,Consolas,monospace; font-size:12px; color:#7fd4a8; background:#0f1419; padding:4px 8px; border-radius:6px; flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; cursor:pointer; }
  #inputRow { display:none; background:#1a2230; border-bottom:1px solid #2a3648; padding:10px 12px; gap:8px; align-items:center; z-index:11; }
  #inputRow.show { display:flex; }
  #coordInput { flex:1; background:#0f1419; border:1px solid #3a4a60; border-radius:8px; color:#e8edf2; padding:10px; font-size:14px; font-family:ui-monospace,monospace; outline:none; min-width:0; }
  #coordInput:focus { border-color:#2a8f5e; }
  #mapWrap { flex:1; position:relative; overflow:hidden; background:#1a2430; touch-action:none; }
  #mapWrap canvas { position:absolute; inset:0; }
  #zoomBox { position:absolute; right:10px; bottom:14px; display:flex; flex-direction:column; gap:6px; z-index:5; }
  .zbtn { width:40px; height:40px; border-radius:8px; background:rgba(26,34,48,.92); color:#e8edf2; border:1px solid #3a4a60; font-size:20px; display:flex; align-items:center; justify-content:center; cursor:pointer; user-select:none; }
  .zbtn:active { background:#3a4a60; }
  #zoomLevel { position:absolute; left:10px; bottom:14px; z-index:5; background:rgba(15,20,25,.85); color:#9db4c8; font-size:11px; font-family:ui-monospace,monospace; padding:3px 8px; border-radius:6px; }
  footer { background:#1a2230; border-top:1px solid #2a3648; padding:10px 12px; display:flex; gap:8px; z-index:10; padding-bottom:calc(10px + env(safe-area-inset-bottom)); }
  .btn { flex:1; background:#2a3648; color:#e8edf2; border:1px solid #3a4a60; border-radius:8px; padding:10px 6px; font-size:13px; cursor:pointer; user-select:none; text-align:center; }
  .btn:active { background:#3a4a60; }
  .btn.primary { background:#1f6f4a; border-color:#2a8f5e; }
  #toast { position:absolute; left:50%; top:64px; transform:translateX(-50%); background:rgba(15,20,25,.92); color:#e8edf2; padding:8px 16px; border-radius:8px; font-size:13px; opacity:0; pointer-events:none; transition:opacity .25s; z-index:20; white-space:nowrap; max-width:90%; overflow:hidden; text-overflow:ellipsis; }
  #toast.show { opacity:1; }
</style>
</head>
<body>
<div id="app">
  <header>
    <span class="title">📍 坐标地图</span>
    <span id="coordText" title="点击复制">--</span>
  </header>
  <div id="inputRow">
    <input id="coordInput" placeholder="输入：22.5717, 113.8786" inputmode="decimal" autocomplete="off">
    <button class="btn" style="flex:0 0 64px" id="goBtn">前往</button>
  </div>
  <div id="mapWrap">
    <canvas id="cv"></canvas>
    <span id="zoomLevel">z16</span>
    <div id="zoomBox">
      <div class="zbtn" id="zIn">＋</div>
      <div class="zbtn" id="zOut">－</div>
    </div>
  </div>
  <footer>
    <button class="btn" id="toggleInput">输入坐标</button>
    <button class="btn primary" id="copyBtn">复制坐标</button>
    <button class="btn" id="layerBtn">卫星/标准</button>
  </footer>
</div>
<div id="toast"></div>
<script>
(function(){
'use strict';
// ============ WGS84 → GCJ02（高德瓦片为火星坐标） ============
function tLat(x,y){let r=-100+2*x+3*y+.2*y*y+.1*x*y+.2*Math.sqrt(Math.abs(x));r+=(20*Math.sin(6*x*Math.PI)+20*Math.sin(2*x*Math.PI))*2/3;r+=(20*Math.sin(y*Math.PI)+40*Math.sin(y/3*Math.PI))*2/3;r+=(160*Math.sin(y/12*Math.PI)+320*Math.sin(y*Math.PI/30))*2/3;return r;}
function tLng(x,y){let r=300+x+2*y+.1*x*x+.1*x*y+.1*Math.sqrt(Math.abs(x));r+=(20*Math.sin(6*x*Math.PI)+20*Math.sin(2*x*Math.PI))*2/3;r+=(20*Math.sin(x*Math.PI)+40*Math.sin(x/3*Math.PI))*2/3;r+=(150*Math.sin(x/12*Math.PI)+300*Math.sin(x/30*Math.PI))*2/3;return r;}
const A=6378245,EE=.00669342162296594323;
function outCN(lng,lat){return lng<72.004||lng>137.8347||lat<.8293||lat>55.8271;}
function w2g(lng,lat){
  if(outCN(lng,lat))return[lng,lat];
  let dl=tLat(lng-105,lat-35),dn=tLng(lng-105,lat-35);
  const rl=lat/180*Math.PI;let m=1-EE*Math.sin(rl)*Math.sin(rl);const sm=Math.sqrt(m);
  dl=dl*180/((A*(1-EE))/(m*sm)*Math.PI);dn=dn*180/(A/sm*Math.cos(rl)*Math.PI);
  return[lng+dn,lat+dl];
}
// ============ Web Mercator：经纬度(GCJ) → 世界像素 ============
const TILE=256;
function lng2px(lng,z){return (lng+180)/360*TILE*Math.pow(2,z);}
function lat2px(lat,z){const s=Math.sin(lat*Math.PI/180);return TILE*(0.5-Math.log((1+s)/(1-s))/(4*Math.PI))*Math.pow(2,z);}
function px2lng(px,z){return px/(TILE*Math.pow(2,z))*360-180;}
function px2lat(py,z){const n=Math.PI-2*Math.PI*py/(TILE*Math.pow(2,z));return 180/Math.PI*Math.atan(.5*(Math.exp(n)-Math.exp(-n)));}
// ============ 状态 ============
const qs=new URLSearchParams(location.hash.replace(/^#/,'')||location.search||'');
let latW=parseFloat(qs.get('lat'))||{{LAT}};   // WGS84（GPS 原始）
let lngW=parseFloat(qs.get('lng'))||{{LNG}};
let acc=parseFloat(qs.get('acc'))||{{ACC}};
let [gcjLng,gcjLat]=w2g(lngW,latW);            // 火星
let zoom=Math.min(19,Math.max(3,parseInt(qs.get('z'))||{{Z}}));
let sat=false;
let cx=lng2px(gcjLng,zoom), cy=lat2px(gcjLat,zoom);

const cv=document.getElementById('cv'),wrap=document.getElementById('mapWrap');
const ctx=cv.getContext('2d');
const tiles=new Map();
function tileURL(x,y,z){
  const s=1+(Math.abs(x+y)%4);
  return sat
    ?`https://webst0${s}.is.autonavi.com/appmaptile?style=6&x=${x}&y=${y}&z=${z}`
    :`https://webrd0${s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x=${x}&y=${y}&z=${z}`;
}
function getTile(x,y,z){
  const k=`${z}/${x}/${y}`;
  let t=tiles.get(k);
  if(!t){
    const img=new Image();img.crossOrigin='anonymous';
    t={img,loaded:false,failed:false};
    img.onload=()=>{t.loaded=true;draw();};
    img.onerror=()=>{t.failed=true;draw();};
    img.src=tileURL(x,y,z);
    tiles.set(k,t);
    if(tiles.size>400){const first=tiles.keys().next().value;tiles.delete(first);}
  }
  return t;
}
function resize(){
  const r=wrap.getBoundingClientRect(),d=window.devicePixelRatio||1;
  cv.width=Math.round(r.width*d);cv.height=Math.round(r.height*d);
  cv.style.width=r.width+'px';cv.style.height=r.height+'px';
  ctx.setTransform(d,0,0,d,0,0);
  draw();
}
function draw(){
  const w=cv.clientWidth,h=cv.clientHeight;
  ctx.fillStyle=sat?'#0a0f14':'#1a2430';ctx.fillRect(0,0,w,h);
  const n=Math.pow(2,zoom);
  const tlx=cx-w/2,tly=cy-h/2;
  const x0=Math.floor(tlx/TILE),x1=Math.floor((cx+w/2)/TILE);
  const y0=Math.floor(tly/TILE),y1=Math.floor((cy+h/2)/TILE);
  for(let x=x0;x<=x1;x++)for(let y=y0;y<=y1;y++){
    if(y<0||y>=n)continue;
    const tx=Math.floor(((x%n)+n)%n),ty=y;
    const t=getTile(tx,ty,zoom);
    const sx=x*TILE-tlx,sy=y*TILE-tly;
    if(t.loaded){
      try{ctx.drawImage(t.img,sx,sy,TILE+1,TILE+1);}catch(e){}
    }else if(!t.failed){
      ctx.fillStyle='#223042';ctx.fillRect(sx,sy,TILE+1,TILE+1);
      ctx.fillStyle='#3a4a60';ctx.font='11px monospace';
      ctx.fillText('…',sx+TILE/2-4,sy+TILE/2);
    }
  }
  const metersPerPx=156543.03392*Math.cos(gcjLat*Math.PI/180)/Math.pow(2,zoom);
  const rPx=acc/metersPerPx;
  if(rPx>4&&rPx<Math.max(w,h)){
    const px=w/2,py=h/2;
    ctx.beginPath();ctx.arc(px,py,rPx,0,2*Math.PI);
    ctx.fillStyle='rgba(47,142,90,.18)';ctx.fill();
    ctx.strokeStyle='rgba(80,210,140,.75)';ctx.lineWidth=1.5;ctx.stroke();
  }
  const px=w/2,py=h/2;
  ctx.beginPath();
  ctx.arc(px,py-9,9,Math.PI*0.85,Math.PI*0.15,false);
  ctx.lineTo(px,py+10);ctx.closePath();
  ctx.fillStyle='#e5484d';ctx.fill();
  ctx.strokeStyle='#fff';ctx.lineWidth=2;ctx.stroke();
  ctx.beginPath();ctx.arc(px,py-9,3.5,0,2*Math.PI);ctx.fillStyle='#fff';ctx.fill();
  document.getElementById('zoomLevel').textContent='z'+zoom;
  document.getElementById('coordText').textContent=latW.toFixed(6)+', '+lngW.toFixed(6)+(acc?' · ±'+Math.round(acc)+'m':'');
}
// ============ 交互 ============
let dragging=false,lx=0,ly=0,pinch=null,moved=0;
wrap.addEventListener('pointerdown',e=>{
  if(!wrap._pts)wrap._pts=new Map();
  wrap._pts.set(e.pointerId,{x:e.clientX,y:e.clientY});
  if(wrap._pts.size===1){dragging=true;lx=e.clientX;ly=e.clientY;moved=0;}
  else if(wrap._pts.size===2){
    const a=[...wrap._pts.values()];
    pinch={d:Math.hypot(a[0].x-a[1].x,a[0].y-a[1].y),cx,cy,zoom};
    dragging=false;
  }
});
wrap.addEventListener('pointermove',e=>{
  if(wrap._pts&&wrap._pts.has(e.pointerId))wrap._pts.set(e.pointerId,{x:e.clientX,y:e.clientY});
  if(pinch&&wrap._pts.size===2){
    const a=[...wrap._pts.values()];
    const d=Math.hypot(a[0].x-a[1].x,a[0].y-a[1].y);
    if(d>10){
      const nz=Math.min(19,Math.max(3,Math.round(pinch.zoom+Math.log2(d/pinch.d))));
      if(nz!==zoom){const k=Math.pow(2,nz-pinch.zoom);cx=pinch.cx*k;cy=pinch.cy*k;zoom=nz;}
      draw();
    }
    return;
  }
  if(!dragging)return;
  const dx=e.clientX-lx,dy=e.clientY-ly;
  moved+=Math.abs(dx)+Math.abs(dy);
  cx-=dx;cy-=dy;lx=e.clientX;ly=e.clientY;
  const n=TILE*Math.pow(2,zoom);
  cx=Math.max(0,Math.min(n,cx));cy=Math.max(0,Math.min(n,cy));
  draw();
});
function endPtr(e){
  if(wrap._pts)wrap._pts.delete(e.pointerId);
  if(wrap._pts&&wrap._pts.size<2)pinch=null;
  if(wrap._pts&&wrap._pts.size===0)dragging=false;
}
wrap.addEventListener('pointerup',endPtr);
wrap.addEventListener('pointercancel',endPtr);
wrap.addEventListener('wheel',e=>{
  e.preventDefault();
  zoomBy(e.deltaY<0?1:-1,e.clientX,e.clientY);
},{passive:false});
wrap.addEventListener('dblclick',e=>{zoomBy(1,e.clientX,e.clientY);});
function zoomBy(dz,px,py){
  const r=wrap.getBoundingClientRect();
  if(px===undefined){px=r.width/2;py=r.height/2;}
  const nz=Math.min(19,Math.max(3,zoom+dz));
  if(nz===zoom)return;
  const geoLng=px2lng(cx+(px-r.width/2),zoom),geoLat=px2lat(cy+(py-r.height/2),zoom);
  const k=Math.pow(2,nz-zoom);
  cx=lng2px(geoLng,nz)-(px-r.width/2);
  cy=lat2px(geoLat,nz)-(py-r.height/2);
  zoom=nz;draw();
}
document.getElementById('zIn').onclick=()=>zoomBy(1);
document.getElementById('zOut').onclick=()=>zoomBy(-1);
// ============ 工具条 ============
const toastEl=document.getElementById('toast');let tT;
function toast(m){toastEl.textContent=m;toastEl.classList.add('show');clearTimeout(tT);tT=setTimeout(()=>toastEl.classList.remove('show'),1600);}
document.getElementById('toggleInput').onclick=()=>{
  const r=document.getElementById('inputRow');r.classList.toggle('show');
  if(r.classList.contains('show')){document.getElementById('coordInput').focus();}
};
document.getElementById('copyBtn').onclick=()=>{
  const txt=latW.toFixed(6)+','+lngW.toFixed(6);
  (navigator.clipboard?navigator.clipboard.writeText(txt):Promise.reject())
    .then(()=>toast('已复制 '+txt))
    .catch(()=>toast(txt));
};
document.getElementById('layerBtn').onclick=function(){sat=!sat;tiles.clear();this.textContent=sat?'标准图':'卫星图';draw();};
document.getElementById('goBtn').onclick=()=>{
  const v=document.getElementById('coordInput').value.trim();
  const m=v.match(/(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?)/);
  if(!m){toast('格式：22.5717, 113.8786');return;}
  latW=parseFloat(m[1]);lngW=parseFloat(m[2]);
  [gcjLng,gcjLat]=w2g(lngW,latW);acc=0;
  cx=lng2px(gcjLng,zoom);cy=lat2px(gcjLat,zoom);
  draw();toast('已定位');document.getElementById('inputRow').classList.remove('show');
};
document.getElementById('coordInput').addEventListener('keydown',e=>{if(e.key==='Enter')document.getElementById('goBtn').click();});
document.getElementById('coordText').onclick=()=>{
  const txt=latW.toFixed(6)+','+lngW.toFixed(6);
  (navigator.clipboard?navigator.clipboard.writeText(txt):Promise.reject()).then(()=>toast('已复制')).catch(()=>toast(txt));
};
window.addEventListener('resize',resize);
resize();
})();
</script>
</body>
</html>
```
