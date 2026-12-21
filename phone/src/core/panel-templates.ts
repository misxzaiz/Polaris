/**
 * 交互面板共享模板引擎（纯数据零延迟渲染 + 原生接入 window.polaris 内置能力）：
 * - 内置 5 套高频日常交互模板（table / checklist / dashboard / timeline / calc），
 *   同时兼容复用演播台的 6 套可视化可玩模板（curve / stepper / sandbox / match / tree / audio_lab）
 *   以及共享自定义模板库（与演播台共用 plugin_kv['study']['templates']，两边完全互通）；
 * - 严格遵守沙箱安全红线：零 eval / 零 new Function / 零 fetch / 零 localStorage / 零 alert / 禁 min-height:100vh，
 *   适配 390px 移动端，支持亮暗色 CSS 变量与双向 panelRuntime RPC。
 */
import {
  BUILTIN_STUDY_TEMPLATES,
  SAFE_EXPR_RUNTIME,
  buildPresetStageHtml,
  escHtml,
  safeJson,
  type StudyPresetKind,
  type StudyPresetSpec,
} from './study-presets.ts';

export type PanelTemplateKind = 'table' | 'checklist' | 'dashboard' | 'timeline' | 'calc';

export interface PanelTemplateKv {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  del?(key: string): Promise<void>;
  keys?(): Promise<string[]>;
}

/** 共享自定义模板结构（与 StudyTemplate 字段完全同构，共用同一份存储） */
export interface SharedPanelTemplate {
  id: string;
  name: string;
  desc: string;
  dataHint: string;
  html: string;
  sampleData?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface TableTemplateSpec {
  kind: 'table';
  title: string;
  subtitle?: string;
  columns: Array<string | { key?: string; label: string; align?: 'left' | 'right' | 'center' }>;
  rows: Array<Array<string | number | boolean | null> | Record<string, unknown>>;
  exportName?: string;
  summary?: string;
}

export interface ChecklistItemSpec {
  id?: string;
  text: string;
  group?: string;
  note?: string;
  done?: boolean;
}

export interface ChecklistTemplateSpec {
  kind: 'checklist';
  title: string;
  subtitle?: string;
  items: ChecklistItemSpec[];
  allowAdd?: boolean;
  storageKey?: string;
}

export interface DashboardKpiSpec {
  label: string;
  value: string | number;
  unit?: string;
  delta?: string;
  tone?: 'ok' | 'warn' | 'bad' | 'accent';
  progress?: number;
}

export interface DashboardBarSpec {
  label: string;
  value: number;
  unit?: string;
  tone?: 'ok' | 'warn' | 'bad' | 'accent';
}

export interface DashboardTemplateSpec {
  kind: 'dashboard';
  title: string;
  subtitle?: string;
  kpis: DashboardKpiSpec[];
  bars?: DashboardBarSpec[];
  notes?: string[];
  /** 可选：绑定宿主白名单内置工具（如 map_weather / hot_radar / ledger / time_now），点刷新实时拉取 */
  refreshTool?: { name: string; args?: Record<string, unknown>; label?: string };
}

export interface TimelineStepSpec {
  id?: string;
  time?: string;
  title: string;
  detail?: string;
  tag?: string;
  location?: string;
  status?: 'todo' | 'doing' | 'done';
}

export interface TimelineTemplateSpec {
  kind: 'timeline';
  title: string;
  subtitle?: string;
  steps: TimelineStepSpec[];
  storageKey?: string;
}

export interface CalcFieldSpec {
  id: string;
  label: string;
  type?: 'range' | 'number' | 'select';
  min?: number;
  max?: number;
  step?: number;
  value: number;
  unit?: string;
  options?: Array<{ label: string; value: number }>;
}

export interface CalcOutputSpec {
  id: string;
  label: string;
  expr: string;
  unit?: string;
  digits?: number;
  warnAbove?: number;
  warnBelow?: number;
  highlight?: boolean;
}

export interface CalcTemplateSpec {
  kind: 'calc';
  title: string;
  subtitle?: string;
  fields: CalcFieldSpec[];
  outputs: CalcOutputSpec[];
  scenarios?: Array<{ label: string; values: Record<string, number> }>;
}

export type PanelTemplateSpec =
  | TableTemplateSpec
  | ChecklistTemplateSpec
  | DashboardTemplateSpec
  | TimelineTemplateSpec
  | CalcTemplateSpec;

export interface BuiltinPanelTemplateMeta {
  id: PanelTemplateKind;
  name: string;
  desc: string;
  category: 'panel';
  capabilities: string[];
  dataHint: string;
  sampleTitle: string;
  sampleData: Record<string, unknown>;
}

export interface UnifiedBuiltinTemplateMeta {
  id: string;
  name: string;
  desc: string;
  category: 'panel' | 'study';
  capabilities: string[];
  dataHint: string;
  sampleTitle: string;
  sampleChallenge?: string;
  sampleData: Record<string, unknown>;
}

export const SHARED_TEMPLATES_KEY = 'templates';

export const BUILTIN_PANEL_TEMPLATES: BuiltinPanelTemplateMeta[] = [
  {
    id: 'table',
    name: '交互数据表',
    desc: '支持即时搜索、点击表头排序、汇总统计与一键导出 Excel/CSV',
    category: 'panel',
    capabilities: ['polaris.media.buildSheet', 'polaris.files.save', 'polaris.host.ask'],
    dataHint: '{ subtitle?, columns: ["列1","列2"], rows: [[...]], exportName?, summary? }',
    sampleTitle: '本周高频开支明细',
    sampleData: {
      subtitle: '可搜索、点击表头排序，点右上角直接导出 Excel',
      columns: ['日期', '分类', '项目', '金额(元)'],
      rows: [
        ['12-16', '餐饮', '工作餐与咖啡', 58],
        ['12-17', '交通', '地铁通勤', 14],
        ['12-18', '购物', '桌面理线盒', 89],
        ['12-19', '餐饮', '朋友聚餐', 168],
        ['12-20', '学习', '技术电子书', 45],
      ],
      exportName: '本周开支明细',
      summary: '5 笔记录 · 合计 ¥374',
    },
  },
  {
    id: 'checklist',
    name: '持久化清单',
    desc: '可勾选、筛选、自由新增与进度统计，自动保存到本机 storage',
    category: 'panel',
    capabilities: ['polaris.storage.kv', 'polaris.host.ask'],
    dataHint: '{ subtitle?, items: [{ id?, text, group?, note?, done? }], allowAdd? }',
    sampleTitle: '出行打包检查清单',
    sampleData: {
      subtitle: '勾选状态自动持久保存，下次打开不丢失',
      allowAdd: true,
      items: [
        { id: 'c1', text: '身份证 / 充电宝 / 数据线', group: '必带', done: true },
        { id: 'c2', text: '换洗衣物与轻便外套', group: '衣物', done: false },
        { id: 'c3', text: '耳机与便携水杯', group: '随身', done: false },
        { id: 'c4', text: '核对车次与酒店入住时间', group: '行程', done: false },
      ],
    },
  },
  {
    id: 'dashboard',
    name: '指标看板',
    desc: 'KPI 卡片 + 水平对比柱状图，支持绑定宿主内置工具一键实时刷新',
    category: 'panel',
    capabilities: ['polaris.callTool', 'polaris.host.ask'],
    dataHint: '{ subtitle?, kpis: [{ label, value, unit?, delta?, tone?, progress? }], bars?: [{ label, value, unit?, tone? }], notes?: [...], refreshTool?: { name, args?, label? } }',
    sampleTitle: '今日个人效率看板',
    sampleData: {
      subtitle: '核心指标与时间分配一览，可绑定工具实时刷新',
      kpis: [
        { label: '深度专注', value: 3.5, unit: '小时', delta: '+0.8h', tone: 'ok', progress: 88 },
        { label: '已完成事项', value: '6/8', delta: '75%', tone: 'accent', progress: 75 },
        { label: '未读待办', value: 2, unit: '项', delta: '可控', tone: 'warn', progress: 25 },
      ],
      bars: [
        { label: '核心开发', value: 140, unit: '分钟', tone: 'accent' },
        { label: '方案梳理', value: 70, unit: '分钟', tone: 'ok' },
        { label: '沟通同步', value: 35, unit: '分钟', tone: 'warn' },
      ],
      notes: ['下午 16:00 前留出 45 分钟收尾关键任务。'],
      refreshTool: { name: 'time_now', args: {}, label: '同步当前时间' },
    },
  },
  {
    id: 'timeline',
    name: '行程与时间轴',
    desc: '阶段进度点击切换并持久化，带地点节点可一键调地图搜索',
    category: 'panel',
    capabilities: ['polaris.storage.kv', 'polaris.callTool(map_search)', 'polaris.host.ask'],
    dataHint: '{ subtitle?, steps: [{ id?, time?, title, detail?, tag?, location?, status?: "todo"|"doing"|"done" }] }',
    sampleTitle: '深圳周末半日漫游路线',
    sampleData: {
      subtitle: '点击状态胶囊切换进度并自动保存；带地点可直接查地图',
      steps: [
        { id: 's1', time: '09:30', title: '市民中心广场集合', detail: '地铁 2/4 号线出口步行 3 分钟', tag: '起点', location: '深圳市民中心', status: 'done' },
        { id: 's2', time: '10:30', title: '莲花山公园登顶看城景', detail: '轻松步道约 25 分钟，适合拍照', tag: '户外', location: '莲花山公园', status: 'doing' },
        { id: 's3', time: '12:30', title: '深业上城午餐与咖啡', detail: '室内休憩，顺便逛特色小店', tag: '美食', location: '深业上城', status: 'todo' },
      ],
    },
  },
  {
    id: 'calc',
    name: '多参数计算器',
    desc: '滑块/数字/选项联动多公式实时测算，支持场景预设与一键复制结果',
    category: 'panel',
    capabilities: ['polaris.device.clipboard', 'polaris.host.ask'],
    dataHint: '{ subtitle?, fields: [{ id, label, type?: "range"|"number"|"select", min?, max?, step?, value, unit?, options? }], outputs: [{ id, label, expr, unit?, digits?, warnAbove?, warnBelow?, highlight? }], scenarios?: [{ label, values }] }',
    sampleTitle: '房贷月供与总利息测算',
    sampleData: {
      subtitle: '拖动参数实时测算（纯公式零 eval），支持一键切换方案',
      fields: [
        { id: 'amount', label: '贷款总额', type: 'range', min: 20, max: 500, step: 5, value: 150, unit: '万' },
        { id: 'rate', label: '年利率', type: 'range', min: 2.0, max: 6.0, step: 0.05, value: 3.1, unit: '%' },
        { id: 'years', label: '贷款年限', type: 'range', min: 5, max: 30, step: 1, value: 30, unit: '年' },
      ],
      outputs: [
        {
          id: 'monthly',
          label: '等额本息月供',
          expr: '(p.amount*10000*(p.rate/1200)*pow(1+p.rate/1200,p.years*12))/(pow(1+p.rate/1200,p.years*12)-1)',
          unit: '元/月',
          digits: 0,
          highlight: true,
        },
        {
          id: 'interest',
          label: '累计总利息',
          expr: '((p.amount*10000*(p.rate/1200)*pow(1+p.rate/1200,p.years*12))/(pow(1+p.rate/1200,p.years*12)-1)*p.years*12 - p.amount*10000)/10000',
          unit: '万元',
          digits: 1,
        },
        {
          id: 'total',
          label: '本息合计',
          expr: '((p.amount*10000*(p.rate/1200)*pow(1+p.rate/1200,p.years*12))/(pow(1+p.rate/1200,p.years*12)-1)*p.years*12)/10000',
          unit: '万元',
          digits: 1,
        },
      ],
      scenarios: [
        { label: '公积金 2.85%', values: { rate: 2.85, years: 30 } },
        { label: '缩短 20 年', values: { years: 20 } },
        { label: '首套 100 万', values: { amount: 100, rate: 3.1, years: 30 } },
      ],
    },
  },
];

const PANEL_BUILTIN_IDS = new Set<string>(BUILTIN_PANEL_TEMPLATES.map((t) => t.id));
const STUDY_BUILTIN_IDS = new Set<string>(BUILTIN_STUDY_TEMPLATES.map((t) => t.id));

export function isBuiltinPanelTemplateId(id: string): id is PanelTemplateKind {
  return PANEL_BUILTIN_IDS.has(id.trim().toLowerCase());
}

export function isAnyBuiltinTemplateId(id: string): boolean {
  const k = id.trim().toLowerCase();
  return PANEL_BUILTIN_IDS.has(k) || STUDY_BUILTIN_IDS.has(k);
}

/** 聚合全部 11 套内置模板（日常交互 5 套 + 演播台可视化 6 套） */
export const ALL_BUILTIN_TEMPLATES: UnifiedBuiltinTemplateMeta[] = [
  ...BUILTIN_PANEL_TEMPLATES,
  ...BUILTIN_STUDY_TEMPLATES.map((t) => ({
    id: t.id,
    name: t.name,
    desc: t.desc,
    category: 'study' as const,
    capabilities: ['polaris.panel', 'polaris.study'],
    dataHint: t.dataHint,
    sampleTitle: t.sampleTitle,
    sampleChallenge: t.sampleChallenge,
    sampleData: t.sampleData,
  })),
];

const PANEL_COMMON_CSS = `
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}
html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,'PingFang SC',sans-serif;overflow-x:hidden;}
body{padding:10px 12px 14px;display:flex;flex-direction:column;gap:10px;}
.head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;}
.title{font-size:14px;font-weight:700;line-height:1.35;}
.sub{font-size:12px;color:var(--muted);line-height:1.45;}
.card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:10px;}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.grow{flex:1 1 auto;min-width:0;}
.btn{border:1px solid var(--border);background:var(--surface-2);color:var(--text);font-size:12px;padding:5px 10px;border-radius:8px;cursor:pointer;font-weight:600;white-space:nowrap;}
.btn:active{transform:scale(0.97);}
.btn.on{background:var(--accent);color:#fff;border-color:var(--accent);}
.btn.ok{background:var(--ok);color:#fff;border-color:var(--ok);}
.btn:disabled{opacity:0.55;cursor:default;}
.input,select{border:1px solid var(--border);background:var(--surface-2);color:var(--text);font-size:12px;padding:6px 9px;border-radius:8px;outline:none;min-width:0;}
.input:focus,select:focus{border-color:var(--accent);}
.pill{font-size:11px;padding:2px 7px;border-radius:999px;background:var(--surface-2);color:var(--muted);font-variant-numeric:tabular-nums;}
.pill.ok{background:color-mix(in srgb,var(--ok) 18%,transparent);color:var(--ok);font-weight:600;}
.pill.warn{background:color-mix(in srgb,#f59e0b 18%,transparent);color:#d97706;font-weight:600;}
.pill.bad{background:color-mix(in srgb,var(--danger) 16%,transparent);color:var(--danger);font-weight:600;}
.pill.accent{background:color-mix(in srgb,var(--accent) 16%,transparent);color:var(--accent);font-weight:600;}
.bar-bg{height:7px;border-radius:999px;background:var(--surface-2);overflow:hidden;}
.bar-fg{height:100%;border-radius:999px;background:var(--accent);transition:width 0.2s ease;}
.bar-fg.ok{background:var(--ok);}
.bar-fg.warn{background:#f59e0b;}
.bar-fg.bad{background:var(--danger);}
.muted{color:var(--muted);font-size:12px;}
`;

function renderTableHtml(spec: TableTemplateSpec): string {
  const rawCols = Array.isArray(spec.columns) ? spec.columns : [];
  const columns = rawCols.map((c, idx) =>
    typeof c === 'string'
      ? { key: String(idx), label: c, align: 'left' as const }
      : { key: c.key || c.label || String(idx), label: c.label || c.key || `列${idx + 1}`, align: c.align || 'left' },
  );
  const rawRows = Array.isArray(spec.rows) ? spec.rows : [];
  const rows: string[][] = rawRows.slice(0, 500).map((r) => {
    if (Array.isArray(r)) return columns.map((_, i) => (r[i] == null ? '' : String(r[i])));
    if (r && typeof r === 'object') {
      const obj = r as Record<string, unknown>;
      return columns.map((c) => {
        const v = obj[c.key] ?? obj[c.label];
        return v == null ? '' : String(v);
      });
    }
    return columns.map(() => '');
  });
  const payload = safeJson({
    title: spec.title || '数据表',
    columns,
    rows,
    exportName: spec.exportName || spec.title || 'data',
    summary: spec.summary || '',
  });
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${PANEL_COMMON_CSS}
.tbl-wrap{width:100%;overflow-x:auto;border:1px solid var(--border);border-radius:10px;background:var(--surface);}
table{width:100%;border-collapse:collapse;font-size:12px;}
th,td{padding:7px 9px;border-bottom:1px solid var(--border);text-align:left;white-space:nowrap;}
th{background:var(--surface-2);color:var(--muted);font-weight:700;cursor:pointer;user-select:none;position:sticky;top:0;}
th:hover{color:var(--text);}
tr:last-child td{border-bottom:none;}
tr:hover td{background:color-mix(in srgb,var(--accent) 6%,transparent);}
.num{text-align:right;font-variant-numeric:tabular-nums;}
</style></head><body>
<div class="head">
  <div class="grow">
    <div class="title">${escHtml(spec.title || '交互数据表')}</div>
    ${spec.subtitle ? `<div class="sub">${escHtml(spec.subtitle)}</div>` : ''}
  </div>
  <div class="row">
    <button class="btn on" id="exportBtn">导出表格</button>
    <button class="btn" id="askBtn">问 AI</button>
  </div>
</div>
<div class="row">
  <input class="input grow" id="qInput" placeholder="搜索任意列关键词…"/>
  <span class="pill" id="countPill"></span>
</div>
<div class="tbl-wrap"><table><thead><tr id="thead"></tr></thead><tbody id="tbody"></tbody></table></div>
<div class="muted" id="summaryEl"></div>
<script>
(function(){
  var SPEC=${payload};
  var query='', sortCol=-1, sortAsc=true;
  var thead=document.getElementById('thead'), tbody=document.getElementById('tbody');
  var countPill=document.getElementById('countPill'), summaryEl=document.getElementById('summaryEl');
  function toNum(v){ var n=Number(String(v||'').replace(/[,¥$%]/g,'')); return Number.isFinite(n)?n:null; }
  function getFiltered(){
    var q=query.trim().toLowerCase();
    var list=SPEC.rows.filter(function(r){ return !q || r.some(function(c){ return String(c).toLowerCase().indexOf(q)>=0; }); });
    if(sortCol>=0){
      list=list.slice().sort(function(a,b){
        var va=a[sortCol]||'', vb=b[sortCol]||'';
        var na=toNum(va), nb=toNum(vb);
        var d=(na!==null&&nb!==null)?(na-nb):String(va).localeCompare(String(vb),'zh-CN');
        return sortAsc?d:-d;
      });
    }
    return list;
  }
  function render(){
    thead.innerHTML='';
    SPEC.columns.forEach(function(col,i){
      var th=document.createElement('th');
      th.textContent=col.label+(sortCol===i?(sortAsc?' ↑':' ↓'):'');
      if(col.align==='right') th.className='num';
      th.onclick=function(){ if(sortCol===i) sortAsc=!sortAsc; else { sortCol=i; sortAsc=true; } render(); };
      thead.appendChild(th);
    });
    var rows=getFiltered();
    tbody.innerHTML='';
    if(!rows.length){
      var tr=document.createElement('tr'); var td=document.createElement('td');
      td.colSpan=Math.max(1,SPEC.columns.length); td.className='muted'; td.textContent='没有匹配的记录';
      tr.appendChild(td); tbody.appendChild(tr);
    } else {
      rows.forEach(function(r){
        var tr=document.createElement('tr');
        SPEC.columns.forEach(function(col,i){
          var td=document.createElement('td');
          td.textContent=r[i]==null?'':String(r[i]);
          if(col.align==='right'||(col.align!=='left'&&toNum(r[i])!==null&&String(r[i]).trim()!=='')) td.className='num';
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
    }
    countPill.textContent=rows.length+' / '+SPEC.rows.length+' 行';
    summaryEl.textContent=SPEC.summary||'';
    if(window.polaris&&window.polaris.panel){
      window.polaris.panel.setStateSnapshot({ totalRows:SPEC.rows.length, visibleRows:rows.length, query:query, sortCol:sortCol, sortAsc:sortAsc });
    }
  }
  document.getElementById('qInput').oninput=function(e){ query=e.target.value||''; render(); };
  document.getElementById('exportBtn').onclick=async function(){
    var btn=this; btn.disabled=true; btn.textContent='导出中…';
    try{
      var headers=SPEC.columns.map(function(c){ return c.label; });
      var rows=getFiltered();
      var fname=(SPEC.exportName||'table')+'.xlsx';
      if(window.polaris&&window.polaris.media&&window.polaris.media.buildSheet){
        var out=await window.polaris.media.buildSheet({ headers:headers, rows:rows, format:'xlsx', filename:fname, saveToTemp:true });
        if(out&&out.base64&&window.polaris.files&&window.polaris.files.save){
          await window.polaris.files.save(out.filename||fname, out.base64, { mime:out.mime||'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64:true });
        }
        window.polaris.host&&window.polaris.host.toast('已导出 '+fname+'（'+rows.length+' 行）');
      }
    }catch(err){
      window.polaris&&window.polaris.host&&window.polaris.host.toast('导出失败：'+(err&&err.message||err),'error');
    }finally{ btn.disabled=false; btn.textContent='导出表格'; }
  };
  document.getElementById('askBtn').onclick=function(){
    var rows=getFiltered();
    var msg='请帮我分析「'+SPEC.title+'」当前展示的 '+rows.length+' 行数据'+(query?'（筛选词：'+query+'）':'')+'，给出关键结论和建议。';
    if(window.polaris&&window.polaris.host) window.polaris.host.ask(msg,{send:true});
  };
  if(window.polaris&&window.polaris.panel){
    window.polaris.panel.registerActions([
      { name:'filter', description:'按关键词筛选表格 {query}' },
      { name:'sort', description:'按列索引排序 {colIndex, asc?}' },
      { name:'reset', description:'重置筛选和排序' }
    ], function(act,p){
      if(act==='filter'){ query=String((p&&p.query)||''); document.getElementById('qInput').value=query; render(); return { ok:true, visible:getFiltered().length }; }
      if(act==='sort'){ sortCol=Number(p&&p.colIndex!=null?p.colIndex:-1); sortAsc=!(p&&p.asc===false); render(); return { ok:true }; }
      if(act==='reset'){ query=''; sortCol=-1; sortAsc=true; document.getElementById('qInput').value=''; render(); return { ok:true }; }
      return { ok:false };
    });
  }
  render();
})();
</script></body></html>`;
}

function renderChecklistHtml(spec: ChecklistTemplateSpec): string {
  const items = (Array.isArray(spec.items) ? spec.items : []).slice(0, 120).map((it, i) => ({
    id: it.id || `item_${i + 1}`,
    text: String(it.text || ''),
    group: it.group ? String(it.group) : '',
    note: it.note ? String(it.note) : '',
    done: Boolean(it.done),
  }));
  const payload = safeJson({
    title: spec.title || '检查清单',
    items,
    allowAdd: spec.allowAdd !== false,
    storageKey: spec.storageKey || 'checklist_state_v1',
  });
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${PANEL_COMMON_CSS}
.item{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border:1px solid var(--border);border-radius:10px;background:var(--surface);}
.item.done{opacity:0.65;}
.item.done .it-text{text-decoration:line-through;}
.chk{width:18px;height:18px;margin:1px 0 0;accent-color:var(--ok);cursor:pointer;flex:0 0 auto;}
.it-text{font-size:13px;line-height:1.4;word-break:break-word;}
.it-note{font-size:11px;color:var(--muted);margin-top:2px;}
.del{border:none;background:transparent;color:var(--muted);font-size:14px;cursor:pointer;padding:0 4px;}
.del:hover{color:var(--danger);}
.list{display:flex;flex-direction:column;gap:6px;}
</style></head><body>
<div class="head">
  <div class="grow">
    <div class="title">${escHtml(spec.title || '持久化清单')}</div>
    ${spec.subtitle ? `<div class="sub">${escHtml(spec.subtitle)}</div>` : ''}
  </div>
  <span class="pill ok" id="pctPill">0%</span>
</div>
<div class="bar-bg"><div class="bar-fg ok" id="barFg" style="width:0%"></div></div>
<div class="row">
  <button class="btn on" data-f="all" id="fAll">全部</button>
  <button class="btn" data-f="todo" id="fTodo">待办</button>
  <button class="btn" data-f="done" id="fDone">已完成</button>
  <span class="grow"></span>
  <button class="btn" id="askBtn">同步给 AI</button>
</div>
<div class="list" id="list"></div>
<div class="row" id="addRow" style="display:none">
  <input class="input grow" id="newInput" placeholder="新增一条待办…"/>
  <button class="btn on" id="addBtn">添加</button>
</div>
<script>
(function(){
  var SPEC=${payload};
  var items=SPEC.items.slice();
  var filter='all';
  var listEl=document.getElementById('list'), barFg=document.getElementById('barFg'), pctPill=document.getElementById('pctPill');
  if(SPEC.allowAdd) document.getElementById('addRow').style.display='flex';
  async function persist(){
    try{
      if(window.polaris&&window.polaris.storage&&window.polaris.storage.kv){
        await window.polaris.storage.kv.set(SPEC.storageKey, { items:items, updatedAt:Date.now() });
      }
    }catch(e){}
  }
  function render(){
    var doneCount=items.filter(function(x){ return x.done; }).length;
    var pct=items.length?Math.round(doneCount*100/items.length):0;
    barFg.style.width=pct+'%';
    pctPill.textContent=doneCount+'/'+items.length+' ('+pct+'%)';
    ['all','todo','done'].forEach(function(f){
      var el=document.getElementById(f==='all'?'fAll':f==='todo'?'fTodo':'fDone');
      el.className='btn'+(filter===f?' on':'');
    });
    var shown=items.filter(function(x){ return filter==='all'||(filter==='done'?x.done:!x.done); });
    listEl.innerHTML='';
    if(!shown.length){
      var emp=document.createElement('div'); emp.className='card muted'; emp.textContent='当前筛选下没有条目';
      listEl.appendChild(emp);
    } else {
      shown.forEach(function(it){
        var row=document.createElement('div'); row.className='item'+(it.done?' done':'');
        var cb=document.createElement('input'); cb.type='checkbox'; cb.className='chk'; cb.checked=!!it.done;
        cb.onchange=function(){ it.done=cb.checked; render(); persist(); };
        var body=document.createElement('div'); body.className='grow';
        var t=document.createElement('div'); t.className='it-text'; t.textContent=it.text;
        body.appendChild(t);
        if(it.group||it.note){
          var meta=document.createElement('div'); meta.className='it-note';
          meta.textContent=[it.group?'['+it.group+']':'',it.note||''].filter(Boolean).join(' ');
          body.appendChild(meta);
        }
        var del=document.createElement('button'); del.className='del'; del.textContent='×'; del.title='删除';
        del.onclick=function(){ items=items.filter(function(x){ return x.id!==it.id; }); render(); persist(); };
        row.appendChild(cb); row.appendChild(body); row.appendChild(del);
        listEl.appendChild(row);
      });
    }
    if(window.polaris&&window.polaris.panel){
      window.polaris.panel.setStateSnapshot({ total:items.length, done:doneCount, pct:pct, remaining:items.filter(function(x){return !x.done;}).map(function(x){return x.text;}).slice(0,8) });
    }
  }
  document.getElementById('fAll').onclick=function(){ filter='all'; render(); };
  document.getElementById('fTodo').onclick=function(){ filter='todo'; render(); };
  document.getElementById('fDone').onclick=function(){ filter='done'; render(); };
  function addItem(){
    var inp=document.getElementById('newInput'); var txt=(inp.value||'').trim();
    if(!txt) return;
    items.push({ id:'u_'+Date.now().toString(36), text:txt, group:'自定义', note:'', done:false });
    inp.value=''; render(); persist();
  }
  document.getElementById('addBtn').onclick=addItem;
  document.getElementById('newInput').onkeydown=function(e){ if(e.key==='Enter') addItem(); };
  document.getElementById('askBtn').onclick=function(){
    var done=items.filter(function(x){return x.done;}).length;
    var todo=items.filter(function(x){return !x.done;}).map(function(x){return x.text;});
    var msg='我的清单「'+SPEC.title+'」已完成 '+done+'/'+items.length+' 项'+(todo.length?'，还剩：'+todo.slice(0,6).join('、')+'。请帮我安排下一步。':'，已全部完成！');
    if(window.polaris&&window.polaris.host) window.polaris.host.ask(msg,{send:true});
  };
  if(window.polaris&&window.polaris.panel){
    window.polaris.panel.registerActions([
      { name:'toggle', description:'切换条目勾选状态 {id, done?}' },
      { name:'add', description:'新增一条清单 {text, group?}' },
      { name:'reset', description:'重置为初始清单' }
    ], function(act,p){
      if(act==='toggle'&&p&&p.id){
        var hit=items.find(function(x){return x.id===p.id;});
        if(!hit) return { ok:false, error:'not found' };
        hit.done=typeof p.done==='boolean'?p.done:!hit.done; render(); persist(); return { ok:true, done:hit.done };
      }
      if(act==='add'&&p&&p.text){
        items.push({ id:'ai_'+Date.now().toString(36), text:String(p.text), group:String(p.group||''), note:'', done:false });
        render(); persist(); return { ok:true, total:items.length };
      }
      if(act==='reset'){ items=SPEC.items.map(function(x){return Object.assign({},x);}); render(); persist(); return { ok:true }; }
      return { ok:false };
    });
  }
  (async function init(){
    try{
      if(window.polaris&&window.polaris.storage&&window.polaris.storage.kv){
        var saved=await window.polaris.storage.kv.get(SPEC.storageKey);
        if(saved&&Array.isArray(saved.items)&&saved.items.length) items=saved.items;
      }
    }catch(e){}
    render();
  })();
})();
</script></body></html>`;
}

function renderDashboardHtml(spec: DashboardTemplateSpec): string {
  const payload = safeJson({
    title: spec.title || '指标看板',
    kpis: (Array.isArray(spec.kpis) ? spec.kpis : []).slice(0, 8),
    bars: (Array.isArray(spec.bars) ? spec.bars : []).slice(0, 12),
    notes: (Array.isArray(spec.notes) ? spec.notes : []).slice(0, 6),
    refreshTool: spec.refreshTool || null,
  });
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${PANEL_COMMON_CSS}
.kgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(108px,1fr));gap:8px;}
.kpi{background:var(--surface);border:1px solid var(--border);border-radius:11px;padding:9px 10px;display:flex;flex-direction:column;gap:4px;}
.k-lbl{font-size:11px;color:var(--muted);}
.k-val{font-size:20px;font-weight:800;line-height:1.15;font-variant-numeric:tabular-nums;}
.k-unit{font-size:11px;font-weight:500;color:var(--muted);margin-left:2px;}
.bar-row{display:flex;flex-direction:column;gap:3px;margin-bottom:7px;}
.bar-row:last-child{margin-bottom:0;}
.bar-head{display:flex;justify-content:space-between;font-size:12px;}
.live-box{background:var(--surface-2);border-radius:9px;padding:8px 10px;font-size:12px;line-height:1.45;white-space:pre-wrap;word-break:break-word;display:none;}
</style></head><body>
<div class="head">
  <div class="grow">
    <div class="title">${escHtml(spec.title || '指标看板')}</div>
    ${spec.subtitle ? `<div class="sub">${escHtml(spec.subtitle)}</div>` : ''}
  </div>
  <div class="row">
    <button class="btn on" id="refreshBtn" style="display:none">刷新数据</button>
    <button class="btn" id="askBtn">AI 解读</button>
  </div>
</div>
<div class="kgrid" id="kgrid"></div>
<div class="card" id="barsCard" style="display:none"></div>
<div class="live-box" id="liveBox"></div>
<div class="card muted" id="notesCard" style="display:none"></div>
<script>
(function(){
  var SPEC=${payload};
  var kgrid=document.getElementById('kgrid'), barsCard=document.getElementById('barsCard'), notesCard=document.getElementById('notesCard');
  var refreshBtn=document.getElementById('refreshBtn'), liveBox=document.getElementById('liveBox');
  function toneClass(t){ return (t==='ok'||t==='warn'||t==='bad'||t==='accent')?t:'accent'; }
  function render(){
    kgrid.innerHTML='';
    SPEC.kpis.forEach(function(k){
      var d=document.createElement('div'); d.className='kpi';
      var lbl=document.createElement('div'); lbl.className='k-lbl'; lbl.textContent=k.label||'';
      var val=document.createElement('div'); val.className='k-val';
      val.textContent=k.value==null?'-':String(k.value);
      if(k.unit){ var u=document.createElement('span'); u.className='k-unit'; u.textContent=k.unit; val.appendChild(u); }
      d.appendChild(lbl); d.appendChild(val);
      if(k.delta){ var p=document.createElement('span'); p.className='pill '+toneClass(k.tone); p.style.alignSelf='flex-start'; p.textContent=k.delta; d.appendChild(p); }
      if(typeof k.progress==='number'){
        var bg=document.createElement('div'); bg.className='bar-bg';
        var fg=document.createElement('div'); fg.className='bar-fg '+toneClass(k.tone);
        fg.style.width=Math.max(0,Math.min(100,k.progress))+'%';
        bg.appendChild(fg); d.appendChild(bg);
      }
      kgrid.appendChild(d);
    });
    if(SPEC.bars&&SPEC.bars.length){
      barsCard.style.display='block'; barsCard.innerHTML='';
      var maxV=Math.max(1, Math.max.apply(null, SPEC.bars.map(function(b){ return Number(b.value)||0; })));
      SPEC.bars.forEach(function(b){
        var r=document.createElement('div'); r.className='bar-row';
        var h=document.createElement('div'); h.className='bar-head';
        var s1=document.createElement('span'); s1.textContent=b.label||'';
        var s2=document.createElement('strong'); s2.textContent=String(b.value)+(b.unit?' '+b.unit:'');
        h.appendChild(s1); h.appendChild(s2);
        var bg=document.createElement('div'); bg.className='bar-bg';
        var fg=document.createElement('div'); fg.className='bar-fg '+toneClass(b.tone);
        fg.style.width=Math.max(3,Math.min(100,((Number(b.value)||0)/maxV)*100))+'%';
        bg.appendChild(fg); r.appendChild(h); r.appendChild(bg);
        barsCard.appendChild(r);
      });
    } else { barsCard.style.display='none'; }
    if(SPEC.notes&&SPEC.notes.length){
      notesCard.style.display='block';
      notesCard.textContent=SPEC.notes.join(' · ');
    } else { notesCard.style.display='none'; }
    if(SPEC.refreshTool&&SPEC.refreshTool.name){
      refreshBtn.style.display='inline-block';
      refreshBtn.textContent=SPEC.refreshTool.label||'实时刷新';
    }
    if(window.polaris&&window.polaris.panel){
      window.polaris.panel.setStateSnapshot({ kpis:SPEC.kpis.length, bars:(SPEC.bars||[]).length, refreshTool:SPEC.refreshTool&&SPEC.refreshTool.name||null });
    }
  }
  refreshBtn.onclick=async function(){
    if(!SPEC.refreshTool||!SPEC.refreshTool.name||!window.polaris||!window.polaris.callTool) return;
    refreshBtn.disabled=true; var oldTxt=refreshBtn.textContent; refreshBtn.textContent='拉取中…';
    try{
      var res=await window.polaris.callTool(SPEC.refreshTool.name, SPEC.refreshTool.args||{});
      liveBox.style.display='block';
      liveBox.textContent='['+SPEC.refreshTool.name+' 最新结果]\n'+String(typeof res==='string'?res:JSON.stringify(res,null,2)).slice(0,800);
      window.polaris.host&&window.polaris.host.toast('已实时拉取 '+SPEC.refreshTool.name);
    }catch(err){
      window.polaris.host&&window.polaris.host.toast('拉取失败：'+(err&&err.message||err),'error');
    }finally{ refreshBtn.disabled=false; refreshBtn.textContent=oldTxt; }
  };
  document.getElementById('askBtn').onclick=function(){
    var kText=SPEC.kpis.map(function(k){ return k.label+':'+k.value+(k.unit||''); }).join('，');
    var msg='请结合看板「'+SPEC.title+'」（'+kText+'）给我 2~3 条针对性的行动建议。';
    if(window.polaris&&window.polaris.host) window.polaris.host.ask(msg,{send:true});
  };
  if(window.polaris&&window.polaris.panel){
    window.polaris.panel.registerActions([
      { name:'update', description:'局部更新看板数据 {kpis?, bars?, notes?}' }
    ], function(act,p){
      if(act==='update'&&p){
        if(Array.isArray(p.kpis)) SPEC.kpis=p.kpis;
        if(Array.isArray(p.bars)) SPEC.bars=p.bars;
        if(Array.isArray(p.notes)) SPEC.notes=p.notes;
        render(); return { ok:true };
      }
      return { ok:false };
    });
  }
  render();
})();
</script></body></html>`;
}

function renderTimelineHtml(spec: TimelineTemplateSpec): string {
  const steps = (Array.isArray(spec.steps) ? spec.steps : []).slice(0, 60).map((s, i) => ({
    id: s.id || `step_${i + 1}`,
    time: s.time ? String(s.time) : '',
    title: String(s.title || `步骤 ${i + 1}`),
    detail: s.detail ? String(s.detail) : '',
    tag: s.tag ? String(s.tag) : '',
    location: s.location ? String(s.location) : '',
    status: s.status === 'done' || s.status === 'doing' ? s.status : 'todo',
  }));
  const payload = safeJson({
    title: spec.title || '时间轴',
    steps,
    storageKey: spec.storageKey || 'timeline_state_v1',
  });
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${PANEL_COMMON_CSS}
.tl{display:flex;flex-direction:column;gap:8px;position:relative;padding-left:16px;}
.tl::before{content:'';position:absolute;left:5px;top:6px;bottom:6px;width:2px;background:var(--border);}
.step{position:relative;background:var(--surface);border:1px solid var(--border);border-radius:11px;padding:9px 10px;}
.dot{position:absolute;left:-15px;top:13px;width:10px;height:10px;border-radius:999px;background:var(--muted);border:2px solid var(--bg);}
.step.doing .dot{background:var(--accent);}
.step.done .dot{background:var(--ok);}
.step.done .st-title{text-decoration:line-through;opacity:0.7;}
.st-title{font-size:13px;font-weight:700;line-height:1.35;}
.st-det{font-size:12px;color:var(--muted);margin-top:3px;line-height:1.45;}
.st-foot{display:flex;align-items:center;gap:6px;margin-top:6px;flex-wrap:wrap;}
.map-out{margin-top:6px;padding:6px 8px;border-radius:8px;background:var(--surface-2);font-size:11px;color:var(--text);white-space:pre-wrap;word-break:break-word;}
</style></head><body>
<div class="head">
  <div class="grow">
    <div class="title">${escHtml(spec.title || '行程与阶段时间轴')}</div>
    ${spec.subtitle ? `<div class="sub">${escHtml(spec.subtitle)}</div>` : ''}
  </div>
  <span class="pill ok" id="progPill"></span>
</div>
<div class="tl" id="tl"></div>
<script>
(function(){
  var SPEC=${payload};
  var steps=SPEC.steps.slice();
  var ORDER=['todo','doing','done'];
  var LABEL={ todo:'待办', doing:'进行中', done:'已完成' };
  var TONE={ todo:'', doing:'accent', done:'ok' };
  var tl=document.getElementById('tl'), progPill=document.getElementById('progPill');
  async function persist(){
    try{
      if(window.polaris&&window.polaris.storage&&window.polaris.storage.kv){
        var map={}; steps.forEach(function(s){ map[s.id]=s.status; });
        await window.polaris.storage.kv.set(SPEC.storageKey, map);
      }
    }catch(e){}
  }
  function render(){
    var done=steps.filter(function(s){ return s.status==='done'; }).length;
    progPill.textContent=done+'/'+steps.length+' 已完成';
    tl.innerHTML='';
    steps.forEach(function(s){
      var card=document.createElement('div'); card.className='step '+s.status;
      var dot=document.createElement('span'); dot.className='dot'; card.appendChild(dot);
      var top=document.createElement('div'); top.className='row';
      if(s.time){ var tm=document.createElement('span'); tm.className='pill'; tm.textContent=s.time; top.appendChild(tm); }
      if(s.tag){ var tg=document.createElement('span'); tg.className='pill accent'; tg.textContent=s.tag; top.appendChild(tg); }
      var stBtn=document.createElement('button'); stBtn.className='pill '+TONE[s.status]; stBtn.style.border='none'; stBtn.style.cursor='pointer';
      stBtn.textContent=LABEL[s.status];
      stBtn.onclick=function(){ s.status=ORDER[(ORDER.indexOf(s.status)+1)%ORDER.length]; render(); persist(); };
      top.appendChild(stBtn);
      card.appendChild(top);
      var ttl=document.createElement('div'); ttl.className='st-title'; ttl.style.marginTop='4px'; ttl.textContent=s.title; card.appendChild(ttl);
      if(s.detail){ var det=document.createElement('div'); det.className='st-det'; det.textContent=s.detail; card.appendChild(det); }
      var foot=document.createElement('div'); foot.className='st-foot';
      var mapOut=null;
      if(s.location){
        var mb=document.createElement('button'); mb.className='btn'; mb.textContent='查地图 · '+s.location;
        mb.onclick=async function(){
          if(!window.polaris||!window.polaris.callTool) return;
          mb.disabled=true;
          try{
            var res=await window.polaris.callTool('map_search',{ query:s.location });
            if(!mapOut){ mapOut=document.createElement('div'); mapOut.className='map-out'; card.appendChild(mapOut); }
            mapOut.textContent=String(res||'已查询').slice(0,320);
          }catch(err){
            window.polaris.host&&window.polaris.host.toast('地图查询失败：'+(err&&err.message||err),'error');
          }finally{ mb.disabled=false; }
        };
        foot.appendChild(mb);
      }
      var ab=document.createElement('button'); ab.className='btn'; ab.textContent='问 AI 细节';
      ab.onclick=function(){
        var msg='关于「'+SPEC.title+'」里的「'+s.title+'」'+(s.time?'（'+s.time+'）':'')+'，请给我更具体的注意事项或备选方案。';
        if(window.polaris&&window.polaris.host) window.polaris.host.ask(msg,{send:true});
      };
      foot.appendChild(ab);
      card.appendChild(foot);
      tl.appendChild(card);
    });
    if(window.polaris&&window.polaris.panel){
      window.polaris.panel.setStateSnapshot({ total:steps.length, done:done, doing:steps.filter(function(s){return s.status==='doing';}).map(function(s){return s.title;}) });
    }
  }
  if(window.polaris&&window.polaris.panel){
    window.polaris.panel.registerActions([
      { name:'setStatus', description:'设置某节点状态 {id, status: "todo"|"doing"|"done"}' }
    ], function(act,p){
      if(act==='setStatus'&&p&&p.id&&ORDER.indexOf(p.status)>=0){
        var hit=steps.find(function(s){return s.id===p.id;});
        if(!hit) return { ok:false, error:'not found' };
        hit.status=p.status; render(); persist(); return { ok:true };
      }
      return { ok:false };
    });
  }
  (async function init(){
    try{
      if(window.polaris&&window.polaris.storage&&window.polaris.storage.kv){
        var map=await window.polaris.storage.kv.get(SPEC.storageKey);
        if(map&&typeof map==='object'){
          steps.forEach(function(s){ if(ORDER.indexOf(map[s.id])>=0) s.status=map[s.id]; });
        }
      }
    }catch(e){}
    render();
  })();
})();
</script></body></html>`;
}

function renderCalcHtml(spec: CalcTemplateSpec): string {
  const payload = safeJson({
    title: spec.title || '参数计算器',
    fields: (Array.isArray(spec.fields) ? spec.fields : []).slice(0, 10),
    outputs: (Array.isArray(spec.outputs) ? spec.outputs : []).slice(0, 8),
    scenarios: (Array.isArray(spec.scenarios) ? spec.scenarios : []).slice(0, 6),
  });
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${PANEL_COMMON_CSS}
.ograd{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;}
.out{background:var(--surface);border:1px solid var(--border);border-radius:11px;padding:9px 10px;}
.out.hi{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 8%,var(--surface));}
.out.bad{border-color:var(--danger);background:color-mix(in srgb,var(--danger) 8%,var(--surface));}
.o-lbl{font-size:11px;color:var(--muted);}
.o-val{font-size:19px;font-weight:800;margin-top:3px;font-variant-numeric:tabular-nums;}
.o-unit{font-size:11px;font-weight:500;color:var(--muted);margin-left:2px;}
.fields{display:flex;flex-direction:column;gap:9px;}
.frow{display:flex;flex-direction:column;gap:4px;}
.fhead{display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--muted);}
.fhead strong{color:var(--text);font-variant-numeric:tabular-nums;}
input[type=range]{width:100%;accent-color:var(--accent);height:22px;margin:0;cursor:pointer;}
</style></head><body>
<div class="head">
  <div class="grow">
    <div class="title">${escHtml(spec.title || '多参数交互计算器')}</div>
    ${spec.subtitle ? `<div class="sub">${escHtml(spec.subtitle)}</div>` : ''}
  </div>
  <div class="row">
    <button class="btn" id="copyBtn">复制结果</button>
    <button class="btn on" id="askBtn">发给 AI</button>
  </div>
</div>
<div class="ograd" id="outputs"></div>
<div class="card fields" id="fields"></div>
<div class="row" id="scenarios"></div>
<script>
(function(){
  ${SAFE_EXPR_RUNTIME}
  var SPEC=${payload};
  var state={};
  SPEC.fields.forEach(function(f){ state[f.id]=Number(f.value)||0; });
  var outputsEl=document.getElementById('outputs'), fieldsEl=document.getElementById('fields'), scEl=document.getElementById('scenarios');
  function fmt(v,d){ if(v==null||!Number.isFinite(v)) return '—'; var dig=typeof d==='number'?d:2; return Number(v).toLocaleString('zh-CN',{ maximumFractionDigits:dig, minimumFractionDigits:dig>0&&Math.abs(v)<100?dig:0 }); }
  function computeAll(){
    var res={};
    SPEC.outputs.forEach(function(o){ res[o.id]=evalSafeExpr(o.expr,{ x:0, p:state }); });
    return res;
  }
  function renderOutputs(){
    var vals=computeAll();
    outputsEl.innerHTML='';
    SPEC.outputs.forEach(function(o){
      var v=vals[o.id];
      var warn=(v!=null&&((typeof o.warnAbove==='number'&&v>o.warnAbove)||(typeof o.warnBelow==='number'&&v<o.warnBelow)));
      var box=document.createElement('div');
      box.className='out'+(warn?' bad':(o.highlight?' hi':''));
      var lbl=document.createElement('div'); lbl.className='o-lbl'; lbl.textContent=o.label||'';
      var val=document.createElement('div'); val.className='o-val'; val.textContent=fmt(v,o.digits);
      if(o.unit){ var u=document.createElement('span'); u.className='o-unit'; u.textContent=o.unit; val.appendChild(u); }
      box.appendChild(lbl); box.appendChild(val); outputsEl.appendChild(box);
    });
    if(window.polaris&&window.polaris.panel){
      window.polaris.panel.setStateSnapshot({ params:Object.assign({},state), outputs:vals });
    }
    return vals;
  }
  function renderFields(){
    fieldsEl.innerHTML='';
    SPEC.fields.forEach(function(f){
      var wrap=document.createElement('div'); wrap.className='frow';
      var head=document.createElement('div'); head.className='fhead';
      var sp=document.createElement('span'); sp.textContent=f.label||f.id;
      var st=document.createElement('strong'); st.id='v_'+f.id; st.textContent=state[f.id]+(f.unit||'');
      head.appendChild(sp); head.appendChild(st); wrap.appendChild(head);
      if(f.type==='select'&&Array.isArray(f.options)&&f.options.length){
        var sel=document.createElement('select');
        f.options.forEach(function(op){
          var opt=document.createElement('option'); opt.value=String(op.value); opt.textContent=op.label;
          if(Number(op.value)===state[f.id]) opt.selected=true;
          sel.appendChild(opt);
        });
        sel.onchange=function(){ state[f.id]=Number(sel.value)||0; st.textContent=state[f.id]+(f.unit||''); renderOutputs(); };
        wrap.appendChild(sel);
      } else if(f.type==='number'){
        var inp=document.createElement('input'); inp.type='number'; inp.className='input';
        if(f.min!=null) inp.min=String(f.min);
        if(f.max!=null) inp.max=String(f.max);
        if(f.step!=null) inp.step=String(f.step);
        inp.value=String(state[f.id]);
        inp.oninput=function(){ state[f.id]=Number(inp.value)||0; st.textContent=state[f.id]+(f.unit||''); renderOutputs(); };
        wrap.appendChild(inp);
      } else {
        var rng=document.createElement('input'); rng.type='range';
        rng.min=String(f.min!=null?f.min:0); rng.max=String(f.max!=null?f.max:100); rng.step=String(f.step!=null?f.step:1);
        rng.value=String(state[f.id]);
        rng.oninput=function(){ state[f.id]=Number(rng.value)||0; st.textContent=state[f.id]+(f.unit||''); renderOutputs(); };
        wrap.appendChild(rng);
      }
      fieldsEl.appendChild(wrap);
    });
  }
  function renderScenarios(){
    scEl.innerHTML='';
    (SPEC.scenarios||[]).forEach(function(sc){
      var b=document.createElement('button'); b.className='btn'; b.textContent=sc.label;
      b.onclick=function(){
        Object.keys(sc.values||{}).forEach(function(k){ if(k in state) state[k]=Number(sc.values[k])||0; });
        renderFields(); renderOutputs();
      };
      scEl.appendChild(b);
    });
    if((SPEC.scenarios||[]).length){
      var rb=document.createElement('button'); rb.className='btn'; rb.textContent='重置';
      rb.onclick=function(){ SPEC.fields.forEach(function(f){ state[f.id]=Number(f.value)||0; }); renderFields(); renderOutputs(); };
      scEl.appendChild(rb);
    }
  }
  function buildSummaryText(){
    var vals=computeAll();
    var pStr=SPEC.fields.map(function(f){ return f.label+'='+state[f.id]+(f.unit||''); }).join('，');
    var oStr=SPEC.outputs.map(function(o){ return o.label+'='+fmt(vals[o.id],o.digits)+(o.unit||''); }).join('，');
    return '【'+SPEC.title+'】参数：'+pStr+'；测算结果：'+oStr;
  }
  document.getElementById('copyBtn').onclick=async function(){
    var txt=buildSummaryText();
    try{
      if(window.polaris&&window.polaris.device&&window.polaris.device.clipboard){
        await window.polaris.device.clipboard.write(txt);
        window.polaris.host&&window.polaris.host.toast('已复制测算结果');
      }
    }catch(e){
      window.polaris&&window.polaris.host&&window.polaris.host.toast('复制失败','error');
    }
  };
  document.getElementById('askBtn').onclick=function(){
    var msg=buildSummaryText()+'。请帮我评估这个方案是否合理，还有哪些优化空间？';
    if(window.polaris&&window.polaris.host) window.polaris.host.ask(msg,{send:true});
  };
  if(window.polaris&&window.polaris.panel){
    window.polaris.panel.registerActions([
      { name:'setParam', description:'调整单个参数 {id, value}' },
      { name:'applyScenario', description:'套用场景参数 {values}' },
      { name:'reset', description:'重置全部参数' }
    ], function(act,p){
      if(act==='setParam'&&p&&p.id&&(p.id in state)){ state[p.id]=Number(p.value)||0; renderFields(); return { ok:true, outputs:renderOutputs() }; }
      if(act==='applyScenario'&&p&&p.values){ Object.keys(p.values).forEach(function(k){ if(k in state) state[k]=Number(p.values[k])||0; }); renderFields(); return { ok:true, outputs:renderOutputs() }; }
      if(act==='reset'){ SPEC.fields.forEach(function(f){ state[f.id]=Number(f.value)||0; }); renderFields(); return { ok:true, outputs:renderOutputs() }; }
      return { ok:false };
    });
  }
  renderFields(); renderScenarios(); renderOutputs();
})();
</script></body></html>`;
}

/** 将 5 套日常交互面板模板编译为完整 HTML */
export function buildPanelTemplateHtml(spec: PanelTemplateSpec): string {
  switch (spec.kind) {
    case 'table':
      return renderTableHtml(spec);
    case 'checklist':
      return renderChecklistHtml(spec);
    case 'dashboard':
      return renderDashboardHtml(spec);
    case 'timeline':
      return renderTimelineHtml(spec);
    case 'calc':
      return renderCalcHtml(spec);
    default:
      throw new Error('不支持的交互面板内置模板类型');
  }
}

export async function loadSharedTemplates(kv: PanelTemplateKv): Promise<SharedPanelTemplate[]> {
  const raw = await kv.get(SHARED_TEMPLATES_KEY);
  return Array.isArray(raw) ? (raw as SharedPanelTemplate[]) : [];
}

/**
 * 统一解析交互面板模板（零延迟产出 HTML + initialData）：
 * 1) 优先匹配 5 套日常交互内置模板（table / checklist / dashboard / timeline / calc）；
 * 2) 其次兼容复用演播台 6 套可视化内置模板（curve / stepper / sandbox / match / tree / audio_lab）；
 * 3) 最后查找共享自定义模板库（与演播台互通，运行时通过 window.polaris.getData() 读入纯数据）。
 */
export async function resolvePanelTemplate(
  kv: PanelTemplateKv | undefined,
  templateId: string,
  title: string,
  data: Record<string, unknown>,
  challenge?: string,
): Promise<{
  html: string;
  templateId: string;
  source: 'panel-builtin' | 'study-builtin' | 'custom';
  presetKind?: StudyPresetKind;
  initialData: Record<string, unknown>;
}> {
  const tid = templateId.trim().toLowerCase();
  if (PANEL_BUILTIN_IDS.has(tid)) {
    const kind = tid as PanelTemplateKind;
    const spec = { ...data, kind, title } as PanelTemplateSpec;
    return {
      html: buildPanelTemplateHtml(spec),
      templateId: kind,
      source: 'panel-builtin',
      initialData: data,
    };
  }
  if (STUDY_BUILTIN_IDS.has(tid)) {
    const kind = tid as StudyPresetKind;
    const spec = { ...data, kind, title, ...(challenge ? { challenge } : {}) } as StudyPresetSpec;
    return {
      html: buildPresetStageHtml(spec),
      templateId: kind,
      source: 'study-builtin',
      presetKind: kind,
      initialData: data,
    };
  }
  if (kv) {
    const customs = await loadSharedTemplates(kv);
    const hit = customs.find((t) => t.id === tid);
    if (hit) {
      return {
        html: hit.html,
        templateId: hit.id,
        source: 'custom',
        initialData: { ...data, _title: title, ...(challenge ? { _challenge: challenge } : {}) },
      };
    }
  }
  const allIds = [...PANEL_BUILTIN_IDS, ...STUDY_BUILTIN_IDS].join('/');
  throw new Error(`找不到模板「${tid}」（可用内置模板：${allIds}，或先调用 panel_template 注册自定义模板）`);
}

/** 构造给常规对话的自定义模板精简索引（仅在存在自定义模板时注入，零浪费 Prompt Cache） */
export function buildCustomTemplatesPromptHint(customs: SharedPanelTemplate[]): string {
  if (!customs.length) return '';
  const rows = customs
    .slice(0, 20)
    .map((t) => `  · ${t.id}（${t.name}）：${t.desc ? `${t.desc} | ` : ''}data=${t.dataHint}`);
  return [
    '[已注册可复用交互面板模板（演播台与对话互通）]',
    '调用 render_html(title, templateId, data) 传纯 JSON 即可毫秒级复用以下自定义模板：',
    ...rows,
  ].join('\n');
}
