/**
 * 引导式演播台内置 4 套零延迟「真可玩」可视化原语（Shared Manipulative）：
 * 1. curve   — 参数曲线实验室（Retina Canvas 实时绘图 + 手指十字准星探针 + 多滑块 + AI 平滑动画调参）
 * 2. stepper — 机制与算法动态演播机（平滑柱状/SVG 拓扑动画 + 可拖时间轴 + 点击元素探查 + AI 跳帧演示）
 * 3. sandbox — 因果反馈沙盘（多变量滑块 + 实时指标仪 + 实时波动折线 + 场景预设 + AI 演示临界值）
 * 4. match   — 动手预测与拆解台（步骤排序 / 概念分桶 + 预测与真实对比可视化 + 静默回传偏差）
 *
 * 全部原生接入 window.polaris.study.{report, poke, onAction} 与宿主题色变量，零白屏、零外部依赖。
 */

import {
  BUILTIN_SIM_TEMPLATES,
  buildSimPresetStageHtml,
  type StudySimPresetKind,
  type StudySimPresetSpec,
} from './study-sim-presets.ts';

export type {
  BlueprintOption,
  BlueprintSimPresetSpec,
  BlueprintSlot,
  BlueprintWave,
  CaseAction,
  CaseDeskPresetSpec,
  CaseProbe,
  FlowNodeToggle,
  FlowSimNode,
  FlowSimPresetSpec,
  RoleplayArenaPresetSpec,
  RoleplayCharacter,
  RoleplayPoint,
  StudySimPresetKind,
  StudySimPresetSpec,
} from './study-sim-presets.ts';
export { BUILTIN_SIM_TEMPLATES, isSimPresetKind } from './study-sim-presets.ts';

export type StudyPresetKind = 'curve' | 'stepper' | 'sandbox' | 'match' | 'tree' | 'audio_lab' | StudySimPresetKind;

export interface PresetSlider {
  id: string;
  label: string;
  min: number;
  max: number;
  step?: number;
  value: number;
  unit?: string;
}

export interface CurvePresetSpec {
  kind: 'curve';
  title: string;
  challenge?: string;
  xLabel?: string;
  yLabel?: string;
  xMin?: number;
  xMax?: number;
  yMin?: number;
  yMax?: number;
  sliders: PresetSlider[];
  /** JS 表达式，可用变量 x、p.<sliderId> 与 Math，如 "p.principal * Math.pow(1 + p.rate/100, x)" */
  curves: Array<{ label: string; expr: string; color?: string; dashed?: boolean }>;
  target?: { x?: number; y: number; label?: string; tolerance?: number };
}

export interface StepperFrame {
  title: string;
  note?: string;
  bars?: Array<{ label: string; value: number; tone?: 'normal' | 'accent' | 'ok' | 'warn' | 'bad' }>;
  nodes?: Array<{ id: string; label: string; sub?: string; state?: 'idle' | 'active' | 'done' | 'warn' }>;
  edges?: Array<{ from: string; to: string; label?: string; active?: boolean }>;
  vars?: Record<string, string | number>;
}

export interface StepperPresetSpec {
  kind: 'stepper';
  title: string;
  challenge?: string;
  frames: StepperFrame[];
}

export interface SandboxPresetSpec {
  kind: 'sandbox';
  title: string;
  challenge?: string;
  sliders: PresetSlider[];
  metrics: Array<{
    id: string;
    label: string;
    /** JS 表达式，可用 p.<sliderId> 与 Math */
    expr: string;
    unit?: string;
    min?: number;
    max?: number;
    warnAbove?: number;
    warnBelow?: number;
  }>;
  scenarios?: Array<{ label: string; values: Record<string, number> }>;
}

export interface MatchPresetSpec {
  kind: 'match';
  title: string;
  challenge?: string;
  mode: 'order' | 'bucket';
  /** mode=order：正确顺序的条目（展示时自动打乱）；mode=bucket：待归类条目 */
  items: Array<{ id: string; text: string; bucket?: string; why?: string }>;
  buckets?: Array<{ id: string; label: string }>;
}

export interface TreePresetSpec {
  kind: 'tree';
  title: string;
  challenge?: string;
  /** 根节点名（如 "总人群 1000 人"） */
  rootLabel: string;
  /** 可调概率分支（如 发病率 / 阳性率 / 误报率） */
  branches: Array<{
    id: string;
    label: string;
    /** 初始占比 0~100 (%) */
    prob: number;
    /** 二级命中概率 0~100 (%)，如检测阳性率 */
    hitLabel: string;
    hitProb: number;
    missLabel?: string;
  }>;
  /** 高亮说明的目标指标名（如 "真阳性占比 P(病|阳)"） */
  highlightLabel?: string;
}

export interface AudioLabPresetSpec {
  kind: 'audio_lab';
  title: string;
  challenge?: string;
  waveform?: 'sine' | 'triangle' | 'square' | 'sawtooth';
  notes: Array<{ label: string; hz: number; active?: boolean }>;
  chords?: Array<{ label: string; hzList: number[] }>;
}

export type StudyPresetSpec =
  | CurvePresetSpec
  | StepperPresetSpec
  | SandboxPresetSpec
  | MatchPresetSpec
  | TreePresetSpec
  | AudioLabPresetSpec
  | StudySimPresetSpec;

export interface BuiltinTemplateMeta {
  id: StudyPresetKind;
  name: string;
  desc: string;
  dataHint: string;
  sampleTitle: string;
  sampleChallenge: string;
  sampleData: Record<string, unknown>;
}

export const BUILTIN_STUDY_TEMPLATES: BuiltinTemplateMeta[] = [
  {
    id: 'curve',
    name: '参数曲线实验室',
    desc: '数学/物理/金融公式曲线 + 滑块调参 + 目标线检测',
    dataHint: '{ xLabel, xMin, xMax, sliders:[{id,label,min,max,value,unit}], curves:[{label,expr}], target?:{x,y,label} }',
    sampleTitle: '复利为何后期暴涨',
    sampleChallenge: '拖动年化利率滑块，观察 20 年后突破 4 倍线的临界利率',
    sampleData: {
      xLabel: '年',
      xMin: 0,
      xMax: 20,
      sliders: [{ id: 'rate', label: '年化利率', min: 1, max: 15, step: 0.5, value: 5, unit: '%' }],
      curves: [
        { label: '复利倍数', expr: 'Math.pow(1 + p.rate/100, x)' },
        { label: '单利对比', expr: '1 + (p.rate/100)*x', dashed: true },
      ],
      target: { x: 20, y: 4, label: '4倍目标线' },
    },
  },
  {
    id: 'stepper',
    name: '算法与机制演播机',
    desc: '多帧柱状/节点动画 + 可拖时间轴 + 点击元素探查',
    dataHint: '{ frames:[{ title, note, bars?:[{label,value,tone}], nodes?:[{id,label,sub,state}], vars?:{} }] }',
    sampleTitle: '快速排序分区过程',
    sampleChallenge: '拖动时间轴，观察基准 5 如何一次就把数组劈成两堆',
    sampleData: {
      frames: [
        { title: '初始数组', note: '选最右侧 5 作为基准（Pivot）', bars: [{ label: '8', value: 8 }, { label: '2', value: 2 }, { label: '7', value: 7 }, { label: '3', value: 3 }, { label: '5', value: 5, tone: 'accent' }], vars: { pivot: 5 } },
        { title: '扫描小数前移', note: '2 和 3 比 5 小，挪到左侧区间', bars: [{ label: '2', value: 2, tone: 'ok' }, { label: '3', value: 3, tone: 'ok' }, { label: '8', value: 8 }, { label: '7', value: 7 }, { label: '5', value: 5, tone: 'accent' }], vars: { pivot: 5, leftCount: 2 } },
        { title: '基准落位', note: '5 与 8 交换落定最终位置，左右各自独立递归', bars: [{ label: '2', value: 2, tone: 'ok' }, { label: '3', value: 3, tone: 'ok' }, { label: '5', value: 5, tone: 'accent' }, { label: '7', value: 7, tone: 'warn' }, { label: '8', value: 8, tone: 'warn' }], vars: { pivotPos: 2 } },
      ],
    },
  },
  {
    id: 'sandbox',
    name: '因果反馈沙盘',
    desc: '多滑块实时驱动指标仪、预警与历史波形折线',
    dataHint: '{ sliders:[{id,label,min,max,value,unit}], metrics:[{id,label,expr,unit,min,max,warnAbove}], scenarios?:[{label,values}] }',
    sampleTitle: '定价与利润弹性沙盘',
    sampleChallenge: '拖动定价滑块，找到销量下滑前利润最高的黄金平衡点',
    sampleData: {
      sliders: [
        { id: 'price', label: '商品定价', min: 15, max: 110, step: 1, value: 35, unit: '元' },
        { id: 'cost', label: '单件成本', min: 5, max: 50, step: 1, value: 15, unit: '元' },
      ],
      metrics: [
        { id: 'sales', label: '预计销量', expr: 'Math.max(0, 120 - p.price)', unit: '件', min: 0, max: 120 },
        { id: 'profit', label: '总利润', expr: '(p.price - p.cost) * Math.max(0, 120 - p.price)', unit: '元', min: 0, max: 3000 },
      ],
      scenarios: [
        { label: '薄利多销', values: { price: 28, cost: 15 } },
        { label: '高溢价', values: { price: 95, cost: 15 } },
      ],
    },
  },
  {
    id: 'match',
    name: '动手预测与拆解台',
    desc: '步骤排序或概念分桶 + 预测验证 + 逐项解析',
    dataHint: '{ mode:"order"|"bucket", items:[{id,text,bucket?,why?}], buckets?:[{id,label}] }',
    sampleTitle: 'HTTP 请求生命周期预测',
    sampleChallenge: '先把这 4 步按真实先后顺序排好，再点击运行验证',
    sampleData: {
      mode: 'order',
      items: [
        { id: '1', text: 'DNS 解析域名拿到 IP', why: '浏览器必须先知道服务器地址' },
        { id: '2', text: 'TCP 三次握手建立连接', why: '可靠传输通道就绪后才能发请求' },
        { id: '3', text: '发送 HTTP 请求报文', why: '携带路径、头信息与参数' },
        { id: '4', text: '接收响应并解析渲染页面', why: '浏览器把 HTML/CSS/JS 绘到屏幕上' },
      ],
    },
  },
  {
    id: 'tree',
    name: '概率与因果决策树',
    desc: '可调分支概率 + 实时贝叶斯后验/联合概率计算',
    dataHint: '{ rootLabel, branches:[{id,label,prob,hitLabel,hitProb,missLabel?}], highlightLabel? }',
    sampleTitle: '贝叶斯体检直觉翻盘',
    sampleChallenge: '把真实患病率调到 1%，看看检测阳性时真正患病的概率有多低',
    sampleData: {
      rootLabel: '体检人群 100%',
      branches: [
        { id: 'sick', label: '真的患病', prob: 1, hitLabel: '检出阳性(真阳)', hitProb: 99, missLabel: '漏诊(假阴)' },
        { id: 'healthy', label: '其实健康', prob: 99, hitLabel: '误报阳性(假阳)', hitProb: 5, missLabel: '正常阴性' },
      ],
      highlightLabel: '检出阳性后真的患病 P(病|阳)',
    },
  },
  {
    id: 'audio_lab',
    name: '声学与乐理示波器',
    desc: 'WebAudio 真实发声 + 多频波形实时叠加示波器',
    dataHint: '{ waveform?:"sine"|"triangle"|"square", notes:[{label,hz,active?}], chords?:[{label,hzList}] }',
    sampleTitle: '大三和弦与波形叠加',
    sampleChallenge: '点亮 C4、E4、G4 三个音听和谐共振，再切换方波感受音色差异',
    sampleData: {
      waveform: 'sine',
      notes: [
        { label: 'C4 (Do)', hz: 261.6, active: true },
        { label: 'D4 (Re)', hz: 293.7 },
        { label: 'E4 (Mi)', hz: 329.6, active: true },
        { label: 'F4 (Fa)', hz: 349.2 },
        { label: 'G4 (Sol)', hz: 392.0, active: true },
        { label: 'A4 (La)', hz: 440.0 },
      ],
      chords: [
        { label: 'C 大三和弦', hzList: [261.6, 329.6, 392.0] },
        { label: '小二度不协和', hzList: [261.6, 277.2] },
      ],
    },
  },
  ...BUILTIN_SIM_TEMPLATES,
];

export function safeJson(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function escHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 注入沙箱内的零 eval / 零 new Function 数学表达式解析器（100% 兼容严格无 unsafe-eval 的 SANDBOX_CSP） */
export const SAFE_EXPR_RUNTIME = `
function evalSafeExpr(expr, scope){
  var s=String(expr||'0').replace(/Math\\./g,'');
  var i=0, n=s.length;
  function skip(){ while(i<n && /\\s/.test(s[i])) i++; }
  function peek(){ skip(); return s[i]||''; }
  function parseAdd(){
    var v=parseMul();
    while(true){
      var c=peek();
      if(c==='+'){ i++; v+=parseMul(); }
      else if(c==='-'){ i++; v-=parseMul(); }
      else break;
    }
    return v;
  }
  function parseMul(){
    var v=parsePow();
    while(true){
      var c=peek();
      if(c==='*' && s[i+1]!=='*'){ i++; v*=parsePow(); }
      else if(c==='/'){ i++; var d=parsePow(); v=d===0?NaN:v/d; }
      else if(c==='%'){ i++; var m=parsePow(); v=m===0?NaN:v%m; }
      else break;
    }
    return v;
  }
  function parsePow(){
    var v=parseUnary();
    skip();
    if(s[i]==='^'){ i++; return Math.pow(v, parsePow()); }
    if(s[i]==='*' && s[i+1]==='*'){ i+=2; return Math.pow(v, parsePow()); }
    return v;
  }
  function parseUnary(){
    var c=peek();
    if(c==='+'){ i++; return parseUnary(); }
    if(c==='-'){ i++; return -parseUnary(); }
    return parseAtom();
  }
  function parseAtom(){
    skip();
    if(s[i]==='('){ i++; var v=parseAdd(); if(peek()===')') i++; return v; }
    var mNum=s.slice(i).match(/^(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?/);
    if(mNum){ i+=mNum[0].length; return Number(mNum[0]); }
    var mId=s.slice(i).match(/^[A-Za-z_][A-Za-z0-9_.]*/);
    if(mId){
      i+=mId[0].length;
      var name=mId[0];
      if(peek()==='('){
        i++; var args=[];
        if(peek()!==')'){
          while(true){ args.push(parseAdd()); if(peek()===','){ i++; continue; } break; }
        }
        if(peek()===')') i++;
        var fn=Math[name];
        return typeof fn==='function'?fn.apply(Math,args):NaN;
      }
      if(name==='PI') return Math.PI;
      if(name==='E') return Math.E;
      if(name.indexOf('p.')===0) return Number(scope.p && scope.p[name.slice(2)]!=null ? scope.p[name.slice(2)] : 0);
      if(name==='x') return Number(scope.x!=null?scope.x:0);
      if(scope.p && scope.p[name]!=null) return Number(scope.p[name]);
      return 0;
    }
    return NaN;
  }
  try{ var r=parseAdd(); return Number.isFinite(r)?r:null; }catch(e){ return null; }
}
`;

const COMMON_CSS = `
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}
html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,'PingFang SC',sans-serif;overflow-x:hidden;}
body{padding:10px 12px 14px;display:flex;flex-direction:column;gap:10px;min-height:100vh;}
.head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;}
.title{font-size:14px;font-weight:700;line-height:1.35;}
.goal{font-size:12px;color:var(--accent);background:color-mix(in srgb,var(--accent) 12%,transparent);padding:6px 9px;border-radius:9px;line-height:1.45;}
.card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:10px;}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.grow{flex:1 1 auto;min-width:0;}
.sliders{display:flex;flex-direction:column;gap:8px;}
.srow{display:flex;flex-direction:column;gap:3px;}
.shead{display:flex;justify-content:space-between;font-size:12px;color:var(--muted);}
.shead strong{color:var(--text);font-variant-numeric:tabular-nums;}
input[type=range]{width:100%;accent-color:var(--accent);height:22px;margin:0;cursor:pointer;}
.btn{border:1px solid var(--border);background:var(--surface-2);color:var(--text);font-size:12px;padding:5px 10px;border-radius:8px;cursor:pointer;font-weight:600;}
.btn:active{transform:scale(0.97);}
.btn.on{background:var(--accent);color:#fff;border-color:var(--accent);}
.btn.ok{background:var(--ok);color:#fff;border-color:var(--ok);}
.pill{font-size:11px;padding:2px 7px;border-radius:999px;background:var(--surface-2);color:var(--muted);font-variant-numeric:tabular-nums;}
.pill.ok{background:color-mix(in srgb,var(--ok) 18%,transparent);color:var(--ok);font-weight:600;}
.pill.bad{background:color-mix(in srgb,var(--danger) 16%,transparent);color:var(--danger);font-weight:600;}
.canvas-wrap{position:relative;width:100%;height:185px;border-radius:10px;background:var(--surface-2);overflow:hidden;touch-action:none;}
canvas{width:100%;height:100%;display:block;}
.probe{position:absolute;top:6px;right:8px;font-size:11px;padding:2px 7px;border-radius:6px;background:color-mix(in srgb,var(--surface) 88%,transparent);border:1px solid var(--border);pointer-events:none;font-variant-numeric:tabular-nums;}
`;

function renderCurveHtml(spec: CurvePresetSpec): string {
  const payload = safeJson({
    xLabel: spec.xLabel ?? 'x',
    yLabel: spec.yLabel ?? 'y',
    xMin: Number.isFinite(spec.xMin) ? spec.xMin : 0,
    xMax: Number.isFinite(spec.xMax) ? spec.xMax : 20,
    yMin: Number.isFinite(spec.yMin) ? spec.yMin : null,
    yMax: Number.isFinite(spec.yMax) ? spec.yMax : null,
    sliders: (spec.sliders ?? []).slice(0, 6),
    curves: (spec.curves ?? []).slice(0, 3),
    target: spec.target ?? null,
  });

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${COMMON_CSS}
.legend{display:flex;gap:10px;flex-wrap:wrap;font-size:11.5px;color:var(--muted);}
.lg-item{display:inline-flex;align-items:center;gap:5px;}
.lg-dot{width:9px;height:9px;border-radius:50%;display:inline-block;}
</style></head><body>
${spec.challenge ? `<div class="goal">${escHtml(spec.challenge)}</div>` : ''}
<div class="card" style="display:flex;flex-direction:column;gap:8px;">
  <div class="row"><div class="legend" id="legend"></div><span class="grow"></span><span class="pill" id="statusPill">拖动下方滑块探索</span></div>
  <div class="canvas-wrap" id="cwrap"><canvas id="cv"></canvas><div class="probe" id="probe">轻触画布读值</div></div>
</div>
<div class="card sliders" id="sliders"></div>
<div class="row">
  <button type="button" class="btn" id="resetBtn">重置</button>
  <span class="grow"></span>
  <button type="button" class="btn on" id="askBtn">让导师点评当前画面</button>
</div>
<script>
(function(){
  var SPEC=${payload};
  var palette=['#4f5bff','#1f9a62','#e07b24','#dc3d43'];
  var params={};
  SPEC.sliders.forEach(function(s){ params[s.id]=Number(s.value); });
  var probeX=null;
  var cv=document.getElementById('cv'), ctx=cv.getContext('2d');
  var probeEl=document.getElementById('probe');
  var statusPill=document.getElementById('statusPill');
  var slidersEl=document.getElementById('sliders');
  var legendEl=document.getElementById('legend');

  ${SAFE_EXPR_RUNTIME}
  var fns=SPEC.curves.map(function(c,idx){
    return { label:c.label||('曲线'+(idx+1)), color:c.color||palette[idx%palette.length], dashed:!!c.dashed, expr:String(c.expr||'0') };
  });
  legendEl.innerHTML=fns.map(function(f){
    return '<span class="lg-item"><span class="lg-dot" style="background:'+f.color+'"></span>'+f.label+'</span>';
  }).join('');

  var inputs={}, inputTimer=null;
  function buildSliders(){
    slidersEl.innerHTML='';
    SPEC.sliders.forEach(function(s){
      var row=document.createElement('div'); row.className='srow';
      var head=document.createElement('div'); head.className='shead';
      var valEl=document.createElement('strong');
      valEl.textContent=params[s.id]+(s.unit||'');
      head.innerHTML='<span>'+s.label+'</span>'; head.appendChild(valEl);
      var inp=document.createElement('input');
      inp.type='range'; inp.min=String(s.min); inp.max=String(s.max);
      inp.step=String(s.step||((s.max-s.min)/100)||1);
      inp.value=String(params[s.id]);
      inp.dataset.paramId=s.id;
      inp.addEventListener('input',function(){
        params[s.id]=Number(inp.value);
        valEl.textContent=params[s.id]+(s.unit||'');
        draw();
        clearTimeout(inputTimer);
        inputTimer=setTimeout(function(){ reportState(); }, 180);
      });
      inp.addEventListener('change',function(){
        clearTimeout(inputTimer);
        reportState('将「'+s.label+'」调至 '+params[s.id]+(s.unit||''));
      });
      inputs[s.id]={ inp:inp, valEl:valEl, spec:s };
      row.appendChild(head); row.appendChild(inp); slidersEl.appendChild(row);
    });
  }

  function evalCurve(f,x){
    return evalSafeExpr(f.expr,{x:x,p:params});
  }

  function computeSummary(){
    var mid=(SPEC.xMin+SPEC.xMax)/2;
    var tx=SPEC.target && SPEC.target.x!=null ? SPEC.target.x : SPEC.xMax;
    var out={ params:Object.assign({},params), endValues:{}, midValues:{}, targetHit:false };
    fns.forEach(function(f){
      var ev=evalCurve(f,tx), mv=evalCurve(f,mid);
      if(ev!=null) out.endValues[f.label]=Number(ev.toFixed(2));
      if(mv!=null) out.midValues[f.label]=Number(mv.toFixed(2));
    });
    if(SPEC.target && fns[0]){
      var actual=evalCurve(fns[0],tx);
      var tol=SPEC.target.tolerance!=null?SPEC.target.tolerance:Math.max(0.5,Math.abs(SPEC.target.y)*0.06);
      out.targetHit=(actual!=null && Math.abs(actual-SPEC.target.y)<=tol);
      out.targetActual=actual!=null?Number(actual.toFixed(2)):null;
    }
    return out;
  }

  function reportState(actionText){
    var sum=computeSummary();
    if(window.polaris && window.polaris.study){
      window.polaris.study.report(sum, actionText);
    }
  }

  function draw(){
    var rect=cv.parentElement.getBoundingClientRect();
    var dpr=Math.min(2,window.devicePixelRatio||1);
    var W=Math.max(240,Math.round(rect.width)), H=Math.max(150,Math.round(rect.height));
    if(cv.width!==W*dpr||cv.height!==H*dpr){ cv.width=W*dpr; cv.height=H*dpr; }
    ctx.setTransform(dpr,0,0,dpr,0,0);
    var cs=getComputedStyle(document.documentElement);
    var border=cs.getPropertyValue('--border').trim()||'#ccc';
    var muted=cs.getPropertyValue('--muted').trim()||'#666';
    var okC=cs.getPropertyValue('--ok').trim()||'#1f9a62';
    ctx.clearRect(0,0,W,H);

    var padL=38,padR=14,padT=16,padB=24, pw=W-padL-padR, ph=H-padT-padB;
    var samples=80, ys=[];
    var pts=fns.map(function(f){
      var arr=[];
      for(var i=0;i<=samples;i++){
        var x=SPEC.xMin+(SPEC.xMax-SPEC.xMin)*(i/samples);
        var y=evalCurve(f,x);
        if(y!=null){ ys.push(y); arr.push([x,y]); }
      }
      return arr;
    });
    if(SPEC.target) ys.push(SPEC.target.y);
    var yMin=SPEC.yMin!=null?SPEC.yMin:(ys.length?Math.min.apply(null,ys):0);
    var yMax=SPEC.yMax!=null?SPEC.yMax:(ys.length?Math.max.apply(null,ys):10);
    if(yMax-yMin<1e-6){ yMin-=1; yMax+=1; }
    var span=(yMax-yMin)*0.1; yMin-=span; yMax+=span;

    var sx=function(x){ return padL+((x-SPEC.xMin)/(SPEC.xMax-SPEC.xMin))*pw; };
    var sy=function(y){ return padT+ph-((y-yMin)/(yMax-yMin))*ph; };

    // 网格与刻度
    ctx.strokeStyle=border; ctx.lineWidth=1; ctx.fillStyle=muted; ctx.font='10px system-ui';
    for(var g=0;g<=3;g++){
      var gy=padT+ph*(g/3);
      ctx.beginPath(); ctx.moveTo(padL,gy); ctx.lineTo(W-padR,gy); ctx.stroke();
      var yv=yMax-(yMax-yMin)*(g/3);
      ctx.fillText(Math.abs(yv)>=1000?(yv/1000).toFixed(1)+'k':yv.toFixed(1), 4, gy+3);
    }
    ctx.fillText(String(SPEC.xMin), padL, H-7);
    ctx.fillText(SPEC.xLabel+' → '+SPEC.xMax, W-padR-64, H-7);

    // 目标线
    if(SPEC.target){
      var ty=sy(SPEC.target.y);
      ctx.save(); ctx.setLineDash([4,4]); ctx.strokeStyle=okC; ctx.lineWidth=1.5;
      ctx.beginPath(); ctx.moveTo(padL,ty); ctx.lineTo(W-padR,ty); ctx.stroke();
      ctx.fillStyle=okC; ctx.fillText(SPEC.target.label||('目标 '+SPEC.target.y), padL+4, Math.max(12,ty-4));
      ctx.restore();
    }

    // 曲线
    fns.forEach(function(f,idx){
      var arr=pts[idx]; if(arr.length<2) return;
      ctx.save(); ctx.strokeStyle=f.color; ctx.lineWidth=2.4;
      if(f.dashed) ctx.setLineDash([5,4]);
      ctx.beginPath();
      arr.forEach(function(pt,k){ var px=sx(pt[0]),py=sy(pt[1]); k===0?ctx.moveTo(px,py):ctx.lineTo(px,py); });
      ctx.stroke(); ctx.restore();
    });

    // 十字探针
    if(probeX!=null){
      var px=sx(probeX);
      ctx.save(); ctx.strokeStyle=muted; ctx.setLineDash([3,3]); ctx.lineWidth=1;
      ctx.beginPath(); ctx.moveTo(px,padT); ctx.lineTo(px,padT+ph); ctx.stroke();
      var read=[];
      fns.forEach(function(f){
        var v=evalCurve(f,probeX);
        if(v!=null){
          ctx.fillStyle=f.color; ctx.beginPath(); ctx.arc(px,sy(v),4,0,Math.PI*2); ctx.fill();
          read.push(f.label+':'+v.toFixed(1));
        }
      });
      ctx.restore();
      probeEl.textContent=SPEC.xLabel+'='+probeX.toFixed(1)+' | '+read.join(' · ');
    }

    var sum=computeSummary();
    var askBtn=document.getElementById('askBtn');
    if(SPEC.target){
      statusPill.className='pill '+(sum.targetHit?'ok':'');
      statusPill.textContent=sum.targetHit?'已触达目标 ✓':('当前 '+sum.targetActual+' / 目标 '+SPEC.target.y);
      if(askBtn){
        askBtn.className='btn '+(sum.targetHit?'ok':'on');
        askBtn.textContent=sum.targetHit?'已达标 · 下一幕 →':'让导师点评当前画面';
      }
    } else if(fns[0]){
      var endV=sum.endValues[fns[0].label];
      statusPill.textContent='终点 '+endV;
    }
  }

  function handlePointer(ev){
    var rect=cv.getBoundingClientRect();
    var padL=38,padR=14, pw=rect.width-padL-padR;
    var ratio=Math.max(0,Math.min(1,(ev.clientX-rect.left-padL)/Math.max(1,pw)));
    probeX=SPEC.xMin+ratio*(SPEC.xMax-SPEC.xMin);
    draw();
  }
  cv.addEventListener('pointerdown',handlePointer);
  cv.addEventListener('pointermove',function(ev){ if(ev.buttons||ev.pointerType==='touch') handlePointer(ev); });

  document.getElementById('resetBtn').onclick=function(){
    SPEC.sliders.forEach(function(s){
      params[s.id]=Number(s.value);
      inputs[s.id].inp.value=String(params[s.id]);
      inputs[s.id].valEl.textContent=params[s.id]+(s.unit||'');
    });
    probeX=null; draw(); reportState('重置了所有参数');
  };
  document.getElementById('askBtn').onclick=function(){
    var sum=computeSummary();
    if(window.polaris && window.polaris.study){
      if(sum.targetHit){
        sum.completed=true;
        window.polaris.study.report(sum,'达成了当前曲线目标');
        window.polaris.study.poke('我调到目标线了，进入下一幕吧');
      } else {
        window.polaris.study.report(sum);
        window.polaris.study.poke('看看我现在调出来的曲线现象');
      }
    }
  };

  if(window.polaris && window.polaris.study){
    window.polaris.study.onAction(function(act,p){
      if(act==='setParam' && p && p.id && inputs[p.id]){
        var targetVal=Number(p.value);
        if(!Number.isFinite(targetVal)) return { ok:false };
        var start=params[p.id], t0=performance.now(), dur=380;
        function anim(now){
          var k=Math.min(1,(now-t0)/dur), ease=1-Math.pow(1-k,3);
          var cur=start+(targetVal-start)*ease;
          params[p.id]=Number(cur.toFixed(2));
          inputs[p.id].inp.value=String(params[p.id]);
          inputs[p.id].valEl.textContent=params[p.id]+(inputs[p.id].spec.unit||'');
          draw();
          if(k<1) requestAnimationFrame(anim);
          else { params[p.id]=targetVal; inputs[p.id].inp.value=String(targetVal); inputs[p.id].valEl.textContent=targetVal+(inputs[p.id].spec.unit||''); draw(); reportState(); }
        }
        requestAnimationFrame(anim);
        return { ok:true, id:p.id, value:targetVal };
      }
      if(act==='highlightX' && p && Number.isFinite(Number(p.x))){
        probeX=Number(p.x); draw(); return { ok:true, x:probeX };
      }
      if(act==='reset'){ document.getElementById('resetBtn').click(); return { ok:true }; }
      return { ok:false };
    });
  }

  buildSliders();
  window.addEventListener('resize',draw);
  draw();
  setTimeout(function(){ reportState(); }, 80);
})();
</script></body></html>`;
}

function renderStepperHtml(spec: StepperPresetSpec): string {
  const payload = safeJson({ frames: (spec.frames ?? []).slice(0, 20) });
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${COMMON_CSS}
.stage{min-height:152px;display:flex;flex-direction:column;justify-content:center;gap:10px;}
.bars{display:flex;align-items:flex-end;justify-content:center;gap:6px;height:132px;padding:8px 4px 0;}
.bar-col{flex:1 1 0;max-width:44px;display:flex;flex-direction:column;align-items:center;gap:4px;cursor:pointer;}
.bar-val{font-size:11px;font-weight:700;font-variant-numeric:tabular-nums;}
.bar-fill{width:100%;border-radius:7px 7px 3px 3px;background:var(--surface-2);border:1.5px solid var(--border);transition:height .32s cubic-bezier(.22,1,.36,1),background .2s,transform .2s;}
.bar-col.tone-accent .bar-fill{background:var(--accent);border-color:var(--accent);transform:translateY(-3px);}
.bar-col.tone-ok .bar-fill{background:var(--ok);border-color:var(--ok);}
.bar-col.tone-warn .bar-fill{background:#e07b24;border-color:#e07b24;}
.bar-col.tone-bad .bar-fill{background:var(--danger);border-color:var(--danger);}
.bar-lbl{font-size:10.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;}
.nodes{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;padding:6px 0;}
.node{min-width:78px;padding:8px 10px;border-radius:11px;border:1.5px solid var(--border);background:var(--surface-2);text-align:center;cursor:pointer;transition:all .22s;}
.node.st-active{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 16%,var(--surface));transform:scale(1.04);}
.node.st-done{border-color:var(--ok);background:color-mix(in srgb,var(--ok) 14%,var(--surface));}
.node.st-warn{border-color:#e07b24;background:color-mix(in srgb,#e07b24 14%,var(--surface));}
.node strong{display:block;font-size:12.5px;}
.node span{display:block;font-size:10.5px;color:var(--muted);margin-top:2px;}
.vars{display:flex;flex-wrap:wrap;gap:6px;}
.note{font-size:12.5px;line-height:1.5;color:var(--text);background:var(--surface-2);padding:8px 10px;border-radius:9px;}
</style></head><body>
${spec.challenge ? `<div class="goal">${escHtml(spec.challenge)}</div>` : ''}
<div class="card stage">
  <div class="row"><strong id="ftitle" style="font-size:13px;"></strong><span class="grow"></span><span class="pill" id="fidx"></span></div>
  <div id="viz"></div>
  <div class="vars" id="vars"></div>
  <div class="note" id="fnote"></div>
</div>
<div class="card" style="display:flex;flex-direction:column;gap:8px;">
  <input type="range" id="scrub" min="0" value="0" step="1">
  <div class="row">
    <button type="button" class="btn" id="prevBtn">← 上一步</button>
    <button type="button" class="btn on" id="playBtn">播放</button>
    <button type="button" class="btn" id="nextBtn">下一步 →</button>
    <span class="grow"></span>
    <button type="button" class="btn" id="askBtn">问这一步</button>
    <button type="button" class="btn ok" id="nextStageBtn" style="display:none;">下一幕 →</button>
  </div>
</div>
<script>
(function(){
  var FRAMES=${payload}.frames||[];
  var idx=0, timer=null;
  var scrub=document.getElementById('scrub');
  scrub.max=String(Math.max(0,FRAMES.length-1));

  function report(act){
    var f=FRAMES[idx]||{};
    if(window.polaris&&window.polaris.study){
      window.polaris.study.report({ frameIndex:idx, totalFrames:FRAMES.length, frameTitle:f.title||'', vars:f.vars||{} }, act);
    }
  }

  function render(){
    var f=FRAMES[idx]; if(!f) return;
    document.getElementById('ftitle').textContent=f.title||('第 '+(idx+1)+' 帧');
    document.getElementById('fidx').textContent=(idx+1)+' / '+FRAMES.length;
    document.getElementById('fnote').textContent=f.note||'点击元素或拖动时间轴观察状态变化。';
    scrub.value=String(idx);
    var nsb=document.getElementById('nextStageBtn');
    if(nsb) nsb.style.display=(FRAMES.length>0 && idx>=FRAMES.length-1)?'inline-block':'none';

    var viz=document.getElementById('viz'); viz.innerHTML='';
    if(Array.isArray(f.bars)&&f.bars.length){
      var maxV=Math.max.apply(null,f.bars.map(function(b){return Math.abs(Number(b.value)||0);}).concat([1]));
      var wrap=document.createElement('div'); wrap.className='bars';
      f.bars.forEach(function(b){
        var col=document.createElement('div'); col.className='bar-col tone-'+(b.tone||'normal');
        var h=Math.max(14,Math.round((Math.abs(Number(b.value)||0)/maxV)*92));
        col.innerHTML='<span class="bar-val">'+b.value+'</span><div class="bar-fill" style="height:'+h+'px"></div><span class="bar-lbl">'+(b.label||'')+'</span>';
        col.onclick=function(){ report('查看了第 '+(idx+1)+' 步元素「'+(b.label||b.value)+'」'); };
        wrap.appendChild(col);
      });
      viz.appendChild(wrap);
    } else if(Array.isArray(f.nodes)&&f.nodes.length){
      var nwrap=document.createElement('div'); nwrap.className='nodes';
      f.nodes.forEach(function(n,i){
        var el=document.createElement('div'); el.className='node st-'+(n.state||'idle');
        el.innerHTML='<strong>'+n.label+'</strong>'+(n.sub?'<span>'+n.sub+'</span>':'');
        el.onclick=function(){ report('点击了节点「'+n.label+'」'); };
        nwrap.appendChild(el);
        if(i<f.nodes.length-1){
          var arr=document.createElement('div'); arr.style.cssText='display:grid;place-items:center;color:var(--muted);font-weight:700;';
          arr.textContent='→'; nwrap.appendChild(arr);
        }
      });
      viz.appendChild(nwrap);
    }

    var varsEl=document.getElementById('vars'); varsEl.innerHTML='';
    if(f.vars){
      Object.keys(f.vars).forEach(function(k){
        var sp=document.createElement('span'); sp.className='pill'; sp.textContent=k+' = '+f.vars[k];
        varsEl.appendChild(sp);
      });
    }
  }

  function stop(){ if(timer){ clearInterval(timer); timer=null; } document.getElementById('playBtn').textContent='播放'; }
  function go(n,act){ idx=Math.max(0,Math.min(FRAMES.length-1,n)); render(); if(act) report(act); }

  scrub.oninput=function(){ stop(); go(Number(scrub.value)); };
  scrub.onchange=function(){ report('把动画时间轴拖到第 '+(idx+1)+' 步「'+(FRAMES[idx]?.title||'')+'」'); };
  document.getElementById('prevBtn').onclick=function(){ stop(); go(idx-1,'退回到第 '+Math.max(1,idx)+' 步'); };
  document.getElementById('nextBtn').onclick=function(){ stop(); go(idx+1,'前进到第 '+Math.min(FRAMES.length,idx+2)+' 步'); };
  document.getElementById('playBtn').onclick=function(){
    if(timer){ stop(); return; }
    document.getElementById('playBtn').textContent='暂停';
    timer=setInterval(function(){ if(idx>=FRAMES.length-1){ idx=0; } else idx++; render(); },1100);
  };
  document.getElementById('askBtn').onclick=function(){
    report();
    if(window.polaris&&window.polaris.study) window.polaris.study.poke('我对第 '+(idx+1)+' 步「'+(FRAMES[idx]?.title||'')+'」有点疑惑，帮我点破一下');
  };
  document.getElementById('nextStageBtn').onclick=function(){
    var f=FRAMES[idx]||{};
    if(window.polaris&&window.polaris.study){
      window.polaris.study.report({ frameIndex:idx, totalFrames:FRAMES.length, frameTitle:f.title||'', completed:true }, '看完了全部 '+FRAMES.length+' 步演示');
      window.polaris.study.poke('这一幕动画我看懂了，切下一幕吧');
    }
  };

  if(window.polaris&&window.polaris.study){
    window.polaris.study.onAction(function(act,p){
      if(act==='jump'&&p&&Number.isFinite(Number(p.index))){ stop(); go(Number(p.index)); report(); return { ok:true, index:idx }; }
      if(act==='play'){ if(!timer) document.getElementById('playBtn').click(); return { ok:true, playing:true }; }
      if(act==='pause'){ stop(); return { ok:true, playing:false }; }
      if(act==='next'){ stop(); go(idx+1); report(); return { ok:true, index:idx }; }
      if(act==='prev'){ stop(); go(idx-1); report(); return { ok:true, index:idx }; }
      return { ok:false };
    });
  }
  render(); setTimeout(function(){ report(); }, 80);
})();
</script></body></html>`;
}

function renderSandboxHtml(spec: SandboxPresetSpec): string {
  const payload = safeJson({
    sliders: (spec.sliders ?? []).slice(0, 6),
    metrics: (spec.metrics ?? []).slice(0, 4),
    scenarios: (spec.scenarios ?? []).slice(0, 4),
  });
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${COMMON_CSS}
.mgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;}
.mbox{padding:9px;border-radius:10px;background:var(--surface-2);border:1px solid var(--border);display:flex;flex-direction:column;gap:4px;}
.mbox.warn{border-color:var(--danger);background:color-mix(in srgb,var(--danger) 10%,var(--surface-2));}
.mlbl{font-size:11px;color:var(--muted);}
.mval{font-size:17px;font-weight:700;font-variant-numeric:tabular-nums;}
.mbar{height:5px;border-radius:999px;background:var(--surface);overflow:hidden;}
.mfill{height:100%;background:var(--accent);transition:width .2s ease;}
.mbox.warn .mfill{background:var(--danger);}
.spark{width:100%;height:56px;display:block;border-radius:8px;background:var(--surface-2);}
</style></head><body>
${spec.challenge ? `<div class="goal">${escHtml(spec.challenge)}</div>` : ''}
<div class="card" style="display:flex;flex-direction:column;gap:8px;">
  <div class="mgrid" id="metrics"></div>
  <canvas class="spark" id="spark"></canvas>
</div>
${spec.scenarios?.length ? '<div class="row" id="scenarios"></div>' : ''}
<div class="card sliders" id="sliders"></div>
<div class="row">
  <button type="button" class="btn" id="resetBtn">重置</button>
  <span class="grow"></span>
  <button type="button" class="btn on" id="askBtn">让导师分析这个状态</button>
</div>
<script>
(function(){
  var SPEC=${payload};
  var params={}, hist=[], inputs={};
  SPEC.sliders.forEach(function(s){ params[s.id]=Number(s.value); });
  ${SAFE_EXPR_RUNTIME}
  var mFns=SPEC.metrics.map(function(m){
    return { spec:m, expr:String(m.expr||'0') };
  });

  function calc(){
    var res={};
    mFns.forEach(function(m){
      var v=evalSafeExpr(m.expr,{p:params});
      res[m.spec.id]=v!=null?Number(v.toFixed(2)):0;
    });
    return res;
  }

  function report(act){
    if(window.polaris&&window.polaris.study){
      window.polaris.study.report({ params:Object.assign({},params), metrics:calc() }, act);
    }
  }

  function render(){
    var vals=calc();
    var mEl=document.getElementById('metrics'); mEl.innerHTML='';
    mFns.forEach(function(m,idx){
      var v=vals[m.spec.id];
      if(idx===0){ hist.push(v); if(hist.length>36) hist.shift(); }
      var lo=m.spec.min!=null?m.spec.min:0, hi=m.spec.max!=null?m.spec.max:Math.max(100,v*1.4);
      var pct=Math.max(4,Math.min(100,((v-lo)/Math.max(1e-6,hi-lo))*100));
      var warn=(m.spec.warnAbove!=null&&v>m.spec.warnAbove)||(m.spec.warnBelow!=null&&v<m.spec.warnBelow);
      var box=document.createElement('div'); box.className='mbox'+(warn?' warn':'');
      box.innerHTML='<span class="mlbl">'+m.spec.label+'</span><span class="mval">'+v+(m.spec.unit||'')+'</span><div class="mbar"><div class="mfill" style="width:'+pct+'%"></div></div>';
      mEl.appendChild(box);
    });
    var cv=document.getElementById('spark'), ctx=cv.getContext('2d');
    var dpr=Math.min(2,window.devicePixelRatio||1), W=cv.clientWidth||300, H=56;
    cv.width=W*dpr; cv.height=H*dpr; ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,W,H);
    if(hist.length>=2){
      var mn=Math.min.apply(null,hist), mx=Math.max.apply(null,hist);
      if(mx-mn<1e-6){ mn-=1; mx+=1; }
      ctx.strokeStyle=getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()||'#4f5bff';
      ctx.lineWidth=2; ctx.beginPath();
      hist.forEach(function(v,i){
        var x=8+(i/(hist.length-1))*(W-16), y=H-8-((v-mn)/(mx-mn))*(H-16);
        i===0?ctx.moveTo(x,y):ctx.lineTo(x,y);
      });
      ctx.stroke();
    }
  }

  var sEl=document.getElementById('sliders'), sbTimer=null;
  SPEC.sliders.forEach(function(s){
    var row=document.createElement('div'); row.className='srow';
    var head=document.createElement('div'); head.className='shead';
    var valEl=document.createElement('strong'); valEl.textContent=params[s.id]+(s.unit||'');
    head.innerHTML='<span>'+s.label+'</span>'; head.appendChild(valEl);
    var inp=document.createElement('input');
    inp.type='range'; inp.min=String(s.min); inp.max=String(s.max); inp.step=String(s.step||1); inp.value=String(params[s.id]);
    inp.oninput=function(){
      params[s.id]=Number(inp.value); valEl.textContent=params[s.id]+(s.unit||''); render();
      clearTimeout(sbTimer); sbTimer=setTimeout(function(){ report(); }, 180);
    };
    inp.onchange=function(){ clearTimeout(sbTimer); report('调整「'+s.label+'」至 '+params[s.id]+(s.unit||'')); };
    inputs[s.id]={ inp:inp, valEl:valEl, spec:s };
    row.appendChild(head); row.appendChild(inp); sEl.appendChild(row);
  });

  var scEl=document.getElementById('scenarios');
  if(scEl){
    SPEC.scenarios.forEach(function(sc){
      var b=document.createElement('button'); b.type='button'; b.className='btn'; b.textContent=sc.label;
      b.onclick=function(){
        Object.keys(sc.values||{}).forEach(function(k){
          if(inputs[k]){ params[k]=Number(sc.values[k]); inputs[k].inp.value=String(params[k]); inputs[k].valEl.textContent=params[k]+(inputs[k].spec.unit||''); }
        });
        render(); report('切换到场景「'+sc.label+'」');
      };
      scEl.appendChild(b);
    });
  }

  document.getElementById('resetBtn').onclick=function(){
    SPEC.sliders.forEach(function(s){ params[s.id]=Number(s.value); inputs[s.id].inp.value=String(params[s.id]); inputs[s.id].valEl.textContent=params[s.id]+(s.unit||''); });
    hist=[]; render(); report('重置沙盘参数');
  };
  document.getElementById('askBtn').onclick=function(){
    report();
    if(window.polaris&&window.polaris.study) window.polaris.study.poke('我调出了这个沙盘组合，帮我解释背后发生了什么');
  };

  if(window.polaris&&window.polaris.study){
    window.polaris.study.onAction(function(act,p){
      if(act==='setParam'&&p&&p.id&&inputs[p.id]){
        params[p.id]=Number(p.value); inputs[p.id].inp.value=String(params[p.id]); inputs[p.id].valEl.textContent=params[p.id]+(inputs[p.id].spec.unit||'');
        render(); report(); return { ok:true, id:p.id, value:params[p.id] };
      }
      if(act==='applyScenario'&&p&&p.label){
        var sc=SPEC.scenarios.find(function(x){return x.label===p.label;});
        if(!sc) return { ok:false, error:'未找到该场景' };
        Object.keys(sc.values||{}).forEach(function(k){
          if(inputs[k]){ params[k]=Number(sc.values[k]); inputs[k].inp.value=String(params[k]); inputs[k].valEl.textContent=params[k]+(inputs[k].spec.unit||''); }
        });
        render(); report('AI 演示场景「'+sc.label+'」'); return { ok:true, label:sc.label };
      }
      if(act==='reset'){ document.getElementById('resetBtn').click(); return { ok:true }; }
      return { ok:false };
    });
  }
  render(); setTimeout(function(){ report(); }, 80);
})();
</script></body></html>`;
}

function renderMatchHtml(spec: MatchPresetSpec): string {
  const payload = safeJson({
    mode: spec.mode === 'bucket' ? 'bucket' : 'order',
    items: (spec.items ?? []).slice(0, 8),
    buckets: (spec.buckets ?? []).slice(0, 4),
  });
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${COMMON_CSS}
.list{display:flex;flex-direction:column;gap:7px;}
.item{display:flex;align-items:center;gap:8px;padding:9px 10px;border-radius:10px;background:var(--surface-2);border:1.5px solid var(--border);font-size:13px;}
.item.ok{border-color:var(--ok);background:color-mix(in srgb,var(--ok) 12%,var(--surface));}
.item.bad{border-color:var(--danger);background:color-mix(in srgb,var(--danger) 12%,var(--surface));}
.why{font-size:11.5px;color:var(--muted);margin-top:3px;}
.btags{display:flex;gap:4px;flex-wrap:wrap;}
</style></head><body>
${spec.challenge ? `<div class="goal">${escHtml(spec.challenge)}</div>` : ''}
<div class="card list" id="list"></div>
<div class="row">
  <button type="button" class="btn on" id="checkBtn">运行验证</button>
  <button type="button" class="btn" id="resetBtn">重排</button>
  <button type="button" class="btn ok" id="nextStageBtn" style="display:none;">全对 · 下一幕 →</button>
  <span class="grow"></span>
  <span class="pill" id="resPill">先动手排好再验证</span>
</div>
<script>
(function(){
  var SPEC=${payload};
  var order=SPEC.items.map(function(x){return x;});
  // 确定性轻打乱（确保初始不等于答案）
  if(SPEC.mode==='order'&&order.length>1){ order=order.slice(1).concat([order[0]]); }
  var picked={};
  var checked=false;

  function render(){
    var el=document.getElementById('list'); el.innerHTML='';
    order.forEach(function(it,i){
      var cls='item';
      var right=false;
      if(checked){
        right=SPEC.mode==='order'?(SPEC.items[i]&&SPEC.items[i].id===it.id):(picked[it.id]===it.bucket);
        cls+=right?' ok':' bad';
      }
      var row=document.createElement('div'); row.className=cls;
      var body=document.createElement('div'); body.className='grow';
      body.innerHTML='<div>'+it.text+'</div>'+(checked&&it.why?'<div class="why">'+it.why+'</div>':'');
      row.appendChild(body);
      if(SPEC.mode==='order'){
        var up=document.createElement('button'); up.className='btn'; up.textContent='↑'; up.disabled=i===0;
        up.onclick=function(){ checked=false; var t=order[i-1]; order[i-1]=order[i]; order[i]=t; render(); };
        var dn=document.createElement('button'); dn.className='btn'; dn.textContent='↓'; dn.disabled=i===order.length-1;
        dn.onclick=function(){ checked=false; var t=order[i+1]; order[i+1]=order[i]; order[i]=t; render(); };
        row.appendChild(up); row.appendChild(dn);
      } else {
        var tags=document.createElement('div'); tags.className='btags';
        SPEC.buckets.forEach(function(b){
          var bt=document.createElement('button'); bt.className='btn'+(picked[it.id]===b.id?' on':''); bt.textContent=b.label;
          bt.onclick=function(){ checked=false; picked[it.id]=b.id; render(); };
          tags.appendChild(bt);
        });
        row.appendChild(tags);
      }
      el.appendChild(row);
    });
  }

  document.getElementById('checkBtn').onclick=function(){
    checked=true;
    var okCount=0, wrongItems=[];
    order.forEach(function(it,i){
      var r=SPEC.mode==='order'?(SPEC.items[i]&&SPEC.items[i].id===it.id):(picked[it.id]===it.bucket);
      if(r) okCount++; else wrongItems.push(it.text);
    });
    var pill=document.getElementById('resPill');
    var allRight=okCount===order.length;
    pill.className='pill '+(allRight?'ok':'bad');
    pill.textContent=allRight?'全部预测命中 ✓':('命中 '+okCount+'/'+order.length);
    var nsb=document.getElementById('nextStageBtn');
    if(nsb) nsb.style.display=allRight?'inline-block':'none';
    render();
    if(window.polaris&&window.polaris.study){
      window.polaris.study.report(
        { mode:SPEC.mode, correct:okCount, total:order.length, completed:allRight, wrongItems:wrongItems },
        allRight?'预测验证全对 ('+okCount+'/'+order.length+')':'预测验证命中 '+okCount+'/'+order.length+'，偏差项：'+wrongItems.join('、')
      );
    }
  };
  document.getElementById('nextStageBtn').onclick=function(){
    if(window.polaris&&window.polaris.study){
      window.polaris.study.poke('这一关预测全命中了，切下一幕吧');
    }
  };
  document.getElementById('resetBtn').onclick=function(){
    checked=false; picked={};
    var nsb=document.getElementById('nextStageBtn'); if(nsb) nsb.style.display='none';
    document.getElementById('resPill').textContent='已重置'; render();
  };
  if(window.polaris&&window.polaris.study){
    window.polaris.study.onAction(function(act){
      if(act==='check'){ document.getElementById('checkBtn').click(); return { ok:true }; }
      if(act==='reveal'){
        if(SPEC.mode==='order'){ order=SPEC.items.map(function(x){return x;}); }
        else { SPEC.items.forEach(function(it){ if(it.bucket) picked[it.id]=it.bucket; }); }
        document.getElementById('checkBtn').click();
        return { ok:true, revealed:true };
      }
      if(act==='reset'){ document.getElementById('resetBtn').click(); return { ok:true }; }
      return { ok:false };
    });
  }
  render();
})();
</script></body></html>`;
}

function renderTreeHtml(spec: TreePresetSpec): string {
  const payload = safeJson({
    rootLabel: spec.rootLabel || '总体 100%',
    branches: (spec.branches ?? []).slice(0, 4),
    highlightLabel: spec.highlightLabel || '首分支命中在总命中中的占比',
  });
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${COMMON_CSS}
.hero{padding:10px 12px;border-radius:11px;background:color-mix(in srgb,var(--accent) 14%,var(--surface));border:1px solid var(--accent);display:flex;align-items:baseline;justify-content:space-between;gap:8px;}
.hero strong{font-size:22px;color:var(--accent);font-variant-numeric:tabular-nums;}
.bcard{display:flex;flex-direction:column;gap:6px;padding:9px;border-radius:10px;background:var(--surface-2);border:1px solid var(--border);}
.bar{height:7px;border-radius:999px;background:var(--surface);overflow:hidden;display:flex;}
.bhit{background:var(--accent);height:100%;transition:width .2s;}
.bmiss{background:var(--border);height:100%;flex:1;}
</style></head><body>
${spec.challenge ? `<div class="goal">${escHtml(spec.challenge)}</div>` : ''}
<div class="hero"><span style="font-size:12px;font-weight:600;" id="hlbl"></span><strong id="hval">--</strong></div>
<div class="card" style="display:flex;flex-direction:column;gap:8px;" id="treeBox"></div>
<div class="row">
  <button type="button" class="btn" id="resetBtn">重置</button>
  <span class="grow"></span>
  <button type="button" class="btn on" id="nextBtn">看懂了 · 下一幕 →</button>
</div>
<script>
(function(){
  var SPEC=${payload};
  var state=SPEC.branches.map(function(b){ return Object.assign({},b); });
  var timer=null;
  document.getElementById('hlbl').textContent=SPEC.highlightLabel;

  function calc(){
    var sumP=state.reduce(function(a,b){return a+Math.max(0,b.prob);},0)||1;
    var rows=state.map(function(b){
      var p=Math.max(0,b.prob)/sumP;
      var hp=Math.max(0,Math.min(100,b.hitProb))/100;
      return { id:b.id, label:b.label, probPct:Number((p*100).toFixed(1)), hitProbPct:Math.round(hp*100), jointHit:Number((p*hp*100).toFixed(2)), jointMiss:Number((p*(1-hp)*100).toFixed(2)), hitLabel:b.hitLabel, missLabel:b.missLabel||'未命中' };
    });
    var totalHit=rows.reduce(function(a,r){return a+r.jointHit;},0);
    var posterior=totalHit>0&&rows[0]?Number(((rows[0].jointHit/totalHit)*100).toFixed(1)):0;
    return { rows:rows, totalHit:Number(totalHit.toFixed(2)), posterior:posterior };
  }

  function report(act){
    var c=calc();
    if(window.polaris&&window.polaris.study){
      window.polaris.study.report({ posteriorPct:c.posterior, totalHitPct:c.totalHit, branches:c.rows.map(function(r){return{label:r.label,prob:r.probPct,hit:r.hitProbPct,joint:r.jointHit};}) }, act);
    }
  }

  function render(){
    var c=calc();
    document.getElementById('hval').textContent=c.posterior+'%';
    var box=document.getElementById('treeBox'); box.innerHTML='';
    c.rows.forEach(function(r,idx){
      var el=document.createElement('div'); el.className='bcard';
      el.innerHTML='<div class="row"><strong style="font-size:12.5px;">'+r.label+' ('+r.probPct+'%)</strong><span class="grow"></span><span class="pill">'+r.hitLabel+': '+r.jointHit+'%</span></div>'
        +'<div class="bar"><div class="bhit" style="width:'+r.hitProbPct+'%"></div><div class="bmiss"></div></div>';
      var s1=document.createElement('div'); s1.className='srow';
      s1.innerHTML='<div class="shead"><span>先验占比</span><strong>'+state[idx].prob+'%</strong></div>';
      var inp1=document.createElement('input'); inp1.type='range'; inp1.min='1'; inp1.max='99'; inp1.value=String(state[idx].prob);
      inp1.oninput=function(){
        var v=Number(inp1.value); state[idx].prob=v;
        if(state.length===2){ state[1-idx].prob=100-v; }
        render(); clearTimeout(timer); timer=setTimeout(function(){report();},180);
      };
      inp1.onchange=function(){ report('调整「'+r.label+'」先验概率至 '+state[idx].prob+'% → 后验='+calc().posterior+'%'); };
      s1.appendChild(inp1); el.appendChild(s1);

      var s2=document.createElement('div'); s2.className='srow';
      s2.innerHTML='<div class="shead"><span>'+r.hitLabel+' 条件率</span><strong>'+state[idx].hitProb+'%</strong></div>';
      var inp2=document.createElement('input'); inp2.type='range'; inp2.min='0'; inp2.max='100'; inp2.value=String(state[idx].hitProb);
      inp2.oninput=function(){ state[idx].hitProb=Number(inp2.value); render(); clearTimeout(timer); timer=setTimeout(function(){report();},180); };
      inp2.onchange=function(){ report('调整「'+r.hitLabel+'」至 '+state[idx].hitProb+'% → 后验='+calc().posterior+'%'); };
      s2.appendChild(inp2); el.appendChild(s2);
      box.appendChild(el);
    });
  }

  document.getElementById('resetBtn').onclick=function(){ state=SPEC.branches.map(function(b){return Object.assign({},b);}); render(); report('重置决策树'); };
  document.getElementById('nextBtn').onclick=function(){ report(); if(window.polaris&&window.polaris.study) window.polaris.study.poke('这个概率决策树我看懂了，切下一幕吧'); };
  if(window.polaris&&window.polaris.study){
    window.polaris.study.onAction(function(act,p){
      if(act==='setProb'&&p&&p.id){
        var idx=state.findIndex(function(x){return x.id===p.id;});
        if(idx>=0){
          if(p.prob!=null){ state[idx].prob=Number(p.prob); if(state.length===2) state[1-idx].prob=100-state[idx].prob; }
          if(p.hitProb!=null) state[idx].hitProb=Number(p.hitProb);
          render(); report(); return { ok:true, posterior:calc().posterior };
        }
      }
      if(act==='reset'){ document.getElementById('resetBtn').click(); return { ok:true }; }
      return { ok:false };
    });
  }
  render(); setTimeout(function(){ report(); }, 80);
})();
</script></body></html>`;
}

function renderAudioLabHtml(spec: AudioLabPresetSpec): string {
  const payload = safeJson({
    waveform: spec.waveform || 'sine',
    notes: (spec.notes ?? []).slice(0, 12),
    chords: (spec.chords ?? []).slice(0, 4),
  });
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${COMMON_CSS}
.keys{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;}
.key{padding:11px 6px;border-radius:10px;border:1.5px solid var(--border);background:var(--surface-2);color:var(--text);font-size:12.5px;font-weight:700;cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:2px;}
.key span{font-size:10px;color:var(--muted);font-weight:500;}
.key.on{background:var(--accent);color:#fff;border-color:var(--accent);}
.key.on span{color:rgba(255,255,255,0.85);}
</style></head><body>
${spec.challenge ? `<div class="goal">${escHtml(spec.challenge)}</div>` : ''}
<div class="card" style="display:flex;flex-direction:column;gap:8px;">
  <div class="row">
    <strong style="font-size:12px;">实时合成波形</strong><span class="grow"></span>
    <div class="row" id="waves"></div>
  </div>
  <div class="canvas-wrap" style="height:126px;"><canvas id="osc"></canvas></div>
</div>
<div class="card keys" id="keys"></div>
<div class="row" id="chords"></div>
<div class="row">
  <button type="button" class="btn on" id="playBtn">播放当前叠加声</button>
  <span class="grow"></span>
  <button type="button" class="btn ok" id="nextBtn">听懂了 · 下一幕 →</button>
</div>
<script>
(function(){
  var SPEC=${payload};
  var wave=SPEC.waveform||'sine';
  var active=new Set();
  SPEC.notes.forEach(function(n,i){ if(n.active) active.add(i); });
  if(!active.size&&SPEC.notes.length) active.add(0);
  var ac=null;

  function activeFreqs(){
    var out=[]; active.forEach(function(i){ if(SPEC.notes[i]) out.push(SPEC.notes[i].hz); }); return out;
  }
  function report(act){
    if(window.polaris&&window.polaris.study){
      window.polaris.study.report({ waveform:wave, activeHz:activeFreqs() }, act);
    }
  }
  function playFreqs(list, dur){
    try{
      var AC=window.AudioContext||window.webkitAudioContext; if(!AC) return;
      if(!ac) ac=new AC(); if(ac.state==='suspended') ac.resume();
      var now=ac.currentTime, g=ac.createGain();
      g.gain.setValueAtTime(0.001,now);
      g.gain.exponentialRampToValueAtTime(0.22/Math.max(1,list.length),now+0.03);
      g.gain.exponentialRampToValueAtTime(0.001,now+(dur||0.85));
      g.connect(ac.destination);
      list.forEach(function(hz){
        var o=ac.createOscillator(); o.type=wave; o.frequency.value=hz; o.connect(g); o.start(now); o.stop(now+(dur||0.9));
      });
    }catch(e){}
  }
  function drawWave(){
    var cv=document.getElementById('osc'), ctx=cv.getContext('2d');
    var rect=cv.parentElement.getBoundingClientRect(), dpr=Math.min(2,window.devicePixelRatio||1);
    var W=Math.max(220,Math.round(rect.width)), H=126;
    cv.width=W*dpr; cv.height=H*dpr; ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,W,H);
    var cs=getComputedStyle(document.documentElement);
    ctx.strokeStyle=cs.getPropertyValue('--border').trim()||'#ccc';
    ctx.beginPath(); ctx.moveTo(0,H/2); ctx.lineTo(W,H/2); ctx.stroke();
    var hzList=activeFreqs(); if(!hzList.length) return;
    ctx.strokeStyle=cs.getPropertyValue('--accent').trim()||'#4f5bff';
    ctx.lineWidth=2.2; ctx.beginPath();
    for(var x=0;x<W;x++){
      var t=(x/W)*0.014, sum=0;
      for(var k=0;k<hzList.length;k++){
        var ph=2*Math.PI*hzList[k]*t;
        if(wave==='square') sum+=Math.sin(ph)>=0?1:-1;
        else if(wave==='triangle') sum+=(2/Math.PI)*Math.asin(Math.sin(ph));
        else if(wave==='sawtooth') sum+=2*((hzList[k]*t)%1)-1;
        else sum+=Math.sin(ph);
      }
      var y=H/2-(sum/hzList.length)*(H*0.38);
      x===0?ctx.moveTo(x,y):ctx.lineTo(x,y);
    }
    ctx.stroke();
  }
  function render(){
    var wEl=document.getElementById('waves'); wEl.innerHTML='';
    [['sine','正弦'],['triangle','三角'],['square','方波']].forEach(function(w){
      var b=document.createElement('button'); b.className='btn'+(wave===w[0]?' on':''); b.textContent=w[1];
      b.onclick=function(){ wave=w[0]; render(); playFreqs(activeFreqs(),0.6); report('切换波形为 '+w[1]); };
      wEl.appendChild(b);
    });
    var kEl=document.getElementById('keys'); kEl.innerHTML='';
    SPEC.notes.forEach(function(n,i){
      var b=document.createElement('button'); b.className='key'+(active.has(i)?' on':'');
      b.innerHTML=n.label+'<span>'+n.hz+'Hz</span>';
      b.onclick=function(){
        if(active.has(i)) active.delete(i); else active.add(i);
        render(); playFreqs([n.hz],0.55); report('切换音符 '+n.label);
      };
      kEl.appendChild(b);
    });
    var cEl=document.getElementById('chords'); cEl.innerHTML='';
    SPEC.chords.forEach(function(c){
      var b=document.createElement('button'); b.className='btn'; b.textContent='♪ '+c.label;
      b.onclick=function(){ playFreqs(c.hzList,1.0); report('试听和弦「'+c.label+'」'); };
      cEl.appendChild(b);
    });
    drawWave();
  }
  document.getElementById('playBtn').onclick=function(){ playFreqs(activeFreqs(),0.95); report('播放当前合成声'); };
  document.getElementById('nextBtn').onclick=function(){ report(); if(window.polaris&&window.polaris.study) window.polaris.study.poke('声音波形叠加我听懂了，切下一幕吧'); };
  if(window.polaris&&window.polaris.study){
    window.polaris.study.onAction(function(act,p){
      if(act==='playChord'&&p&&Array.isArray(p.hzList)){ playFreqs(p.hzList.map(Number),0.95); return { ok:true }; }
      if(act==='setWave'&&p&&p.waveform){ wave=String(p.waveform); render(); return { ok:true, wave:wave }; }
      return { ok:false };
    });
  }
  window.addEventListener('resize',drawWave);
  render(); setTimeout(function(){ report(); }, 80);
})();
</script></body></html>`;
}

/** 将结构化可玩原语编译为完整 HTML 字符串 */
export function buildPresetStageHtml(spec: StudyPresetSpec): string {
  switch (spec.kind) {
    case 'curve':
      return renderCurveHtml(spec);
    case 'stepper':
      return renderStepperHtml(spec);
    case 'sandbox':
      return renderSandboxHtml(spec);
    case 'match':
      return renderMatchHtml(spec);
    case 'tree':
      return renderTreeHtml(spec);
    case 'audio_lab':
      return renderAudioLabHtml(spec);
    case 'blueprint_sim':
    case 'case_desk':
    case 'flow_sim':
    case 'roleplay_arena':
      return buildSimPresetStageHtml(spec);
    default:
      throw new Error('不支持的演播台预设类型');
  }
}
