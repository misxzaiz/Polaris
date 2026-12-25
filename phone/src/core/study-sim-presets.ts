/**
 * 实战仿真学习引擎内置 4 套通用高仿真原语（100% 领域无关、配置驱动、零 eval、适配 390px 移动端）：
 * 1. blueprint_sim   — 场景蓝图与混沌压测台（纵向阶段槽位拼装方案 → 多波极端工况顺序轰炸 → 断梁高亮与事故后果 → 调优复测）
 * 2. case_desk       — 现场调查与处置台（实时健康态势条 + 行动步数约束 + 线索探查解锁 + 治标反噬陷阱 + 排查回放时间线）
 * 3. flow_sim        — 实时动态粒子流沙盒（rAF 离散事件流水线 + 排队堆积变红溢出 + 策略开关即时疏通 + 一键峰值故障注入）
 * 4. roleplay_arena  — 多角色对戏与表达体检台（1~3 位立场角色 + 实时疑虑/要点 HUD + 表达体检 + 锦囊 + 一键回退重说上一轮）
 */

export type StudySimPresetKind = 'blueprint_sim' | 'case_desk' | 'flow_sim' | 'roleplay_arena';

export interface BlueprintOption {
  id: string;
  label: string;
  tag?: string;
  desc?: string;
  cost: number;
  latency?: number;
  memory?: number;
  traits?: string[];
  drawback?: string;
}

export interface BlueprintSlot {
  id: string;
  label: string;
  desc?: string;
  selectedId?: string;
  options: BlueprintOption[];
}

export interface BlueprintWave {
  id?: string;
  name: string;
  desc: string;
  badge?: string;
  requireTraits?: string[];
  maxMemory?: number;
  maxLatency?: number;
  maxCost?: number;
  failSlotId?: string;
  failSymptom: string;
  passNote?: string;
}

export interface BlueprintSimPresetSpec {
  kind: 'blueprint_sim';
  title: string;
  challenge?: string;
  budgetMax?: number;
  budgetUnit?: string;
  slots: BlueprintSlot[];
  waves: BlueprintWave[];
}

export interface CaseProbe {
  id: string;
  label: string;
  category?: string;
  cost?: number;
  output: string;
  keyClue?: boolean;
  unlocks?: string[];
}

export interface CaseAction {
  id: string;
  label: string;
  desc?: string;
  kind: 'fix' | 'trap' | 'partial';
  requireProbes?: string[];
  effectHealth?: number;
  feedback: string;
  rebound?: string;
}

export interface CaseDeskPresetSpec {
  kind: 'case_desk';
  title: string;
  challenge?: string;
  alertTitle?: string;
  alertSummary: string;
  initialHealth?: number;
  maxSteps?: number;
  metrics?: Array<{ label: string; value: string; tone?: 'ok' | 'warn' | 'bad' }>;
  probes: CaseProbe[];
  actions: CaseAction[];
}

export interface FlowNodeToggle {
  id: string;
  label: string;
  on?: boolean;
  speedMult?: number;
  capMult?: number;
  desc?: string;
}

export interface FlowSimNode {
  id: string;
  label: string;
  speed: number;
  queueMax?: number;
  toggles?: FlowNodeToggle[];
}

export interface FlowSimPresetSpec {
  kind: 'flow_sim';
  title: string;
  challenge?: string;
  unitLabel?: string;
  arrivalRate?: number;
  maxRate?: number;
  spikeMult?: number;
  nodes: FlowSimNode[];
}

export interface RoleplayCharacter {
  id: string;
  name: string;
  role: string;
  stance?: string;
  avatar?: string;
}

export interface RoleplayPoint {
  id: string;
  label: string;
  status?: 'pending' | 'concern' | 'cleared';
  note?: string;
}

export interface RoleplayArenaPresetSpec {
  kind: 'roleplay_arena';
  title: string;
  challenge?: string;
  scene: string;
  openingPrompt?: string;
  maxRounds?: number;
  round?: number;
  activeRole?: string;
  characters: RoleplayCharacter[];
  points: RoleplayPoint[];
  hints?: string[];
  fillerWords?: string[];
}

export type StudySimPresetSpec =
  | BlueprintSimPresetSpec
  | CaseDeskPresetSpec
  | FlowSimPresetSpec
  | RoleplayArenaPresetSpec;

export interface SimTemplateMeta {
  id: StudySimPresetKind;
  name: string;
  desc: string;
  dataHint: string;
  sampleTitle: string;
  sampleChallenge: string;
  sampleData: Record<string, unknown>;
}

function safeJson(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const BUILTIN_SIM_TEMPLATES: SimTemplateMeta[] = [
  {
    id: 'blueprint_sim',
    name: '场景蓝图与混沌压测台',
    desc: '纵向槽位拼装业务/技术方案，启动多波压力与故障轰炸，直击脆弱环节',
    dataHint:
      '{ budgetMax?, budgetUnit?, slots:[{id,label,options:[{id,label,cost,memory?,latency?,traits?:[]}]}], waves:[{name,desc,requireTraits?:[],maxMemory?,maxLatency?,failSlotId?,failSymptom,passNote?}] }',
    sampleTitle: '大促订单履约与对账流程设计',
    sampleChallenge: '拼装 4 个阶段方案并在预算内扛住 4 波大促与断网压测',
    sampleData: {
      budgetMax: 10,
      budgetUnit: '成本点',
      slots: [
        {
          id: 'intake',
          label: '1. 入口接单',
          selectedId: 'direct',
          options: [
            { id: 'direct', label: '直接同步受理', tag: '最简', cost: 1, latency: 80, memory: 20, traits: ['basic'], drawback: '高峰重复提交无拦截' },
            { id: 'dedup_async', label: '防重令牌 + 异步工单', tag: '稳健', cost: 3, latency: 25, memory: 10, traits: ['async', 'dedup', 'rate_limit'] },
          ],
        },
        {
          id: 'batch',
          label: '2. 批量取数与打包',
          selectedId: 'full_load',
          options: [
            { id: 'full_load', label: '全量一次载入处理', tag: '省事', cost: 1, latency: 90, memory: 95, traits: ['basic'], drawback: '大单量极易爆内存' },
            { id: 'cursor_stream', label: '游标分批 + 流式写出', tag: '低内存', cost: 3, latency: 30, memory: 18, traits: ['cursor', 'stream'] },
          ],
        },
        {
          id: 'dispatch',
          label: '3. 外部渠道对接',
          selectedId: 'sync_inside',
          options: [
            { id: 'sync_inside', label: '主流程内同步直调', tag: '强耦合', cost: 1, latency: 120, memory: 15, traits: ['basic'], drawback: '外部慢会拖死主流程' },
            { id: 'outbox_async', label: '本地任务表 + 异步带幂等键推送', tag: '解耦', cost: 2, latency: 20, memory: 10, traits: ['decoupled', 'idempotent'] },
          ],
        },
        {
          id: 'recovery',
          label: '4. 异常与重跑兜底',
          selectedId: 'rerun_all',
          options: [
            { id: 'rerun_all', label: '失败后整批重跑', tag: '粗放', cost: 1, latency: 60, memory: 10, traits: ['basic'], drawback: '90% 中断被迫归零重算' },
            { id: 'checkpoint', label: '分片状态表 + 断点续跑 + 日终对账', tag: '可恢复', cost: 2, latency: 20, memory: 10, traits: ['checkpoint', 'reconcile'] },
          ],
        },
      ],
      waves: [
        { name: '第 1 波 · 常规日单', desc: '平时 500 单/小时平稳流转', badge: '常态', passNote: '常规流量顺利通过（注意：这正是“本地测试好好的”错觉）', failSymptom: '基础链路异常' },
        { name: '第 2 波 · 大促 20x 爆单', desc: '单次批量导出与打包达 20 万条记录', badge: '量级冲击', requireTraits: ['stream', 'cursor'], maxMemory: 60, failSlotId: 'batch', failSymptom: '批处理节点内存飙破红线发生溢出中断，整批任务崩盘！', passNote: '游标分批 + 流式处理稳住了内存水位' },
        { name: '第 3 波 · 多端并发狂点', desc: '100 名操作员同时触发并重复点击提交', badge: '并发撞车', requireTraits: ['async', 'dedup'], failSlotId: 'intake', failSymptom: '入口被重复长请求占满，正常查询全部卡死超时！', passNote: '防重令牌 + 异步排队护住了主入口' },
        { name: '第 4 波 · 外部超时 + 90% 断电', desc: '下游渠道卡顿 15 秒且任务在 90% 处意外中断', badge: '混沌故障', requireTraits: ['decoupled', 'idempotent', 'checkpoint'], failSlotId: 'dispatch', failSymptom: '主流程连接被外部慢响应拖死，重启后既重跑全量又发出重复脏单！', passNote: '异步解耦 + 幂等键 + 断点续跑全绿抗住混沌冲击！' },
      ],
    },
  },
  {
    id: 'case_desk',
    name: '现场调查与处置台',
    desc: '模拟突发告警现场：有限行动步数查证据、避开治标陷阱、体验处置反噬与复盘',
    dataHint:
      '{ alertTitle?, alertSummary, initialHealth?, maxSteps?, metrics?:[{label,value,tone}], probes:[{id,label,category?,cost?,output,keyClue?}], actions:[{id,label,kind:"fix"|"trap"|"partial",requireProbes?:[],feedback,rebound?}] }',
    sampleTitle: '冷链仓晚高峰出库严重积压调查',
    sampleChallenge: '在 6 步内用探查台揪出真正瓶颈，避开副作用陷阱完成根治',
    sampleData: {
      alertTitle: 'P1 告警 · 出库队列积压突破 480%',
      alertSummary: '19:20 起 3 号冷链仓出库单持续超时，现场操作员反馈扫码枪大面积转圈。',
      initialHealth: 42,
      maxSteps: 6,
      metrics: [
        { label: '出库积压', value: '1,420 单', tone: 'bad' },
        { label: '平均耗时', value: '18.4 s', tone: 'bad' },
        { label: '冷库温度', value: '2.1 ℃', tone: 'ok' },
      ],
      probes: [
        { id: 'p_temp', label: '查冷库温控与供电状态', category: '环境', cost: 1, output: '温控 2.1℃ 正常，三相供电稳定，无硬件跳闸记录。' },
        { id: 'p_queue', label: '查分拣通道占用明细', category: '核心', cost: 1, keyClue: true, output: '发现 20/20 个分拣通道全部处于「等待外部面单打印确认」挂起状态，平均占槽 45 秒！' },
        { id: 'p_upstream', label: '查上游批处理与配置变更', category: '核心', cost: 1, keyClue: true, output: '19:10 新上线「全单据强制同步校验外部接口」开关，把原本仅查库存的只读环节也锁进了长通道。' },
        { id: 'p_worker', label: '查扫码枪电池与 Wi-Fi 信号', category: '终端', cost: 1, output: '信号强度 -52dBm 良好，超时均来自后台接口无响应。' },
      ],
      actions: [
        {
          id: 'a_reboot',
          label: '立刻暴力重启全部分拣终端',
          desc: '最快操作，看似能清空状态',
          kind: 'trap',
          effectHealth: -18,
          feedback: '重启后前 10 秒队列短暂清空，但正在打包的 36 笔订单状态全部丢失引发人工盘点事故！',
          rebound: '15 秒后新请求涌入，20 个通道再次瞬间锁满，积压反而升至 1,680 单。',
        },
        {
          id: 'a_scale',
          label: '临时加开 10 条备用通道缓冲',
          desc: '先止损降压，不改根因',
          kind: 'partial',
          effectHealth: 18,
          feedback: '备用通道缓解了部分积压，但外部校验依旧耗时 45 秒，通道仍在持续缓慢爬升，需要彻底解除根因。',
        },
        {
          id: 'a_fix',
          label: '剥离只读校验与外部同步等待 + 滚动平滑恢复',
          desc: '针对长占槽根因彻底解耦',
          kind: 'fix',
          requireProbes: ['p_queue', 'p_upstream'],
          effectHealth: 58,
          feedback: '外部同步调用移出核心通道、只读环节免锁占用后，通道占用率 20 秒内回落至 18%，积压平稳清零且零丢单！',
        },
      ],
    },
  },
  {
    id: 'flow_sim',
    name: '实时动态粒子流沙盒',
    desc: '活着的流水线粒子仿真：亲眼看到队列爆红溢出，切换策略开关即时疏通',
    dataHint:
      '{ unitLabel?, arrivalRate?, maxRate?, spikeMult?, nodes:[{id,label,speed,queueMax?,toggles?:[{id,label,on?,speedMult?,capMult?,desc?}]}] }',
    sampleTitle: '早高峰饮品制作流水线仿真',
    sampleChallenge: '点击「注入峰值」看中间制作台如何堵死，再切换策略开关把丢单率降到 0%',
    sampleData: {
      unitLabel: '单/秒',
      arrivalRate: 2.4,
      maxRate: 8,
      spikeMult: 2.6,
      nodes: [
        {
          id: 'n_order',
          label: '点单入口',
          speed: 5.0,
          queueMax: 12,
          toggles: [{ id: 't_pre', label: '小程序预点分流', speedMult: 1.5, capMult: 1.4, desc: '分散现场排队压力' }],
        },
        {
          id: 'n_make',
          label: '核心制作台',
          speed: 2.2,
          queueMax: 10,
          toggles: [
            { id: 't_batch', label: '合并同类批处理', speedMult: 1.75, desc: '相同品类一次萃取提升吞吐' },
            { id: 't_split', label: '冷热饮双线隔离', speedMult: 1.55, capMult: 1.5, desc: '慢单不再阻塞快单' },
          ],
        },
        {
          id: 'n_pick',
          label: '打包出杯',
          speed: 4.5,
          queueMax: 12,
          toggles: [{ id: 't_async', label: '独立取餐缓冲架', capMult: 2.0, speedMult: 1.25, desc: '解耦出杯与顾客取走等待' }],
        },
      ],
    },
  },
  {
    id: 'roleplay_arena',
    name: '多角色对戏与表达体检台',
    desc: '1~3 位立场角色实时追问 + 疑虑状态灯 HUD + 表达体检 + 一键回退重说上一轮',
    dataHint:
      '{ scene, openingPrompt?, maxRounds?, characters:[{id,name,role,stance?,avatar?}], points:[{id,label,status?:"pending"|"concern"|"cleared",note?}], hints?:[], fillerWords?:[] }',
    sampleTitle: '跨部门新方案 3 分钟评审演练',
    sampleChallenge: '在下方直接语音或打字陈述方案，消除全部黄/灰灯疑虑；说卡壳随时点「回退重说」',
    sampleData: {
      scene: '你正向跨部门评审小组汇报一份新流程改造方案，限时 3 轮问答，需兼顾效率与风险底线。',
      openingPrompt: '评审会开始：请先用 60 秒给出你的核心改造结论与三点支撑，我会和风险顾问随后追问。',
      maxRounds: 4,
      round: 1,
      activeRole: 'c_biz',
      characters: [
        { id: 'c_biz', name: '林总监', role: '效率负责人', stance: '盯投入产出与上线周期', avatar: '🧭' },
        { id: 'c_risk', name: '周顾问', role: '风险审计', stance: '专抓极端异常与回滚底线', avatar: '🛡️' },
      ],
      points: [
        { id: 'pt_goal', label: '一句话清晰结论 + 分点结构', status: 'pending', note: '先结论后展开，不绕弯子' },
        { id: 'pt_edge', label: '极端工况与失败兜底方案', status: 'concern', note: '周顾问关注：中途中断怎么办？' },
        { id: 'pt_proof', label: '可验证的量化验收口径', status: 'pending', note: '林总监关注：如何证明改完更稳？' },
      ],
      hints: [
        '开场停顿 2 秒，先说“核心方案分三层：一……二……三……”再展开细节。',
        '遇到没实操过的追问别说“不太了解”，改从“原理上我会从 A 和 B 两步切入”作答。',
        '讲异常兜底时，把“先止损、保现场、再根治”说成完整闭环。',
      ],
      fillerWords: ['然后的话', '就是说', '那个', '不太了解'],
    },
  },
];

const SIM_COMMON_CSS = `
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}
html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,'PingFang SC',sans-serif;overflow-x:hidden;}
body{padding:10px 11px 14px;display:flex;flex-direction:column;gap:9px;min-height:100vh;}
.head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;}
.title{font-size:14px;font-weight:700;line-height:1.3;}
.sub{font-size:11.5px;color:var(--muted);line-height:1.4;margin-top:2px;}
.pill{font-size:10.5px;padding:2px 8px;border-radius:999px;background:var(--surface-2);color:var(--muted);border:1px solid var(--border);white-space:nowrap;flex-shrink:0;}
.pill.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 45%,var(--border));background:color-mix(in srgb,var(--ok) 12%,var(--surface));}
.pill.warn{color:#d98218;border-color:rgba(217,130,24,.45);background:rgba(217,130,24,.12);}
.pill.bad{color:var(--danger);border-color:color-mix(in srgb,var(--danger) 50%,var(--border));background:color-mix(in srgb,var(--danger) 12%,var(--surface));}
.card{background:var(--surface);border:1px solid var(--border);border-radius:11px;padding:9px 10px;}
.row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
.grow{flex:1 1 auto;min-width:0;}
.btn{border:1px solid var(--border);background:var(--surface);color:var(--text);border-radius:8px;padding:6px 10px;font-size:12px;cursor:pointer;font-weight:500;line-height:1.2;}
.btn:active{transform:scale(.97);}
.btn:disabled{opacity:.45;cursor:default;transform:none;}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600;}
.btn.danger{background:color-mix(in srgb,var(--danger) 12%,var(--surface));border-color:color-mix(in srgb,var(--danger) 45%,var(--border));color:var(--danger);}
.btn.on{background:color-mix(in srgb,var(--accent) 16%,var(--surface));border-color:var(--accent);color:var(--accent);font-weight:600;}
.meter{height:7px;border-radius:999px;background:var(--surface-2);overflow:hidden;border:1px solid var(--border);}
.meter-fill{height:100%;border-radius:999px;background:var(--accent);transition:width .25s ease,background .25s ease;}
.meter-fill.ok{background:var(--ok);}
.meter-fill.warn{background:#d98218;}
.meter-fill.bad{background:var(--danger);}
.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;}
`;

// ---------- 1. blueprint_sim: 场景蓝图与混沌压测台 ----------
function renderBlueprintSimHtml(rawSpec: BlueprintSimPresetSpec): string {
  const slots = Array.isArray(rawSpec.slots) && rawSpec.slots.length > 0
    ? rawSpec.slots.map((s, i) => {
        const opts = Array.isArray(s.options) && s.options.length > 0
          ? s.options.map((o, j) => ({
              id: String(o.id || `opt_${j}`),
              label: String(o.label || `方案 ${j + 1}`),
              tag: o.tag ? String(o.tag) : '',
              desc: o.desc ? String(o.desc) : '',
              cost: Number.isFinite(Number(o.cost)) ? Number(o.cost) : 1,
              latency: Number.isFinite(Number(o.latency)) ? Number(o.latency) : 30,
              memory: Number.isFinite(Number(o.memory)) ? Number(o.memory) : 20,
              traits: Array.isArray(o.traits) ? o.traits.map(String) : [],
              drawback: o.drawback ? String(o.drawback) : '',
            }))
          : [{ id: 'default', label: '默认实现', tag: '', desc: '', cost: 1, latency: 30, memory: 20, traits: [], drawback: '' }];
        const initSel = s.selectedId && opts.some((o) => o.id === s.selectedId) ? s.selectedId : opts[0].id;
        return {
          id: String(s.id || `slot_${i}`),
          label: String(s.label || `阶段 ${i + 1}`),
          desc: s.desc ? String(s.desc) : '',
          selectedId: initSel,
          options: opts,
        };
      })
    : [];

  const waves = Array.isArray(rawSpec.waves) && rawSpec.waves.length > 0
    ? rawSpec.waves.map((w, i) => ({
        id: String(w.id || `w_${i}`),
        name: String(w.name || `第 ${i + 1} 波压测`),
        desc: String(w.desc || ''),
        badge: w.badge ? String(w.badge) : `Wave ${i + 1}`,
        requireTraits: Array.isArray(w.requireTraits) ? w.requireTraits.map(String) : [],
        maxMemory: Number.isFinite(Number(w.maxMemory)) ? Number(w.maxMemory) : 0,
        maxLatency: Number.isFinite(Number(w.maxLatency)) ? Number(w.maxLatency) : 0,
        maxCost: Number.isFinite(Number(w.maxCost)) ? Number(w.maxCost) : 0,
        failSlotId: w.failSlotId ? String(w.failSlotId) : '',
        failSymptom: String(w.failSymptom || '该工况下当前方案出现瓶颈导致失败'),
        passNote: String(w.passNote || '平稳通过'),
      }))
    : [{ id: 'w_0', name: '基础压测', desc: '验证当前蓝图完整性', badge: '默认', requireTraits: [], maxMemory: 0, maxLatency: 0, maxCost: 0, failSlotId: '', failSymptom: '出现瓶颈', passNote: '顺利通过' }];

  const spec = {
    title: String(rawSpec.title || '场景蓝图压测'),
    challenge: rawSpec.challenge ? String(rawSpec.challenge) : '',
    budgetMax: Number.isFinite(Number(rawSpec.budgetMax)) ? Number(rawSpec.budgetMax) : 0,
    budgetUnit: String(rawSpec.budgetUnit || '成本'),
    slots,
    waves,
  };

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${SIM_COMMON_CSS}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;}
.stat{background:var(--surface);border:1px solid var(--border);border-radius:9px;padding:6px 8px;}
.stat-k{font-size:10.5px;color:var(--muted);}
.stat-v{font-size:13.5px;font-weight:700;margin-top:2px;font-variant-numeric:tabular-nums;}
.stat-v.bad{color:var(--danger);} .stat-v.ok{color:var(--ok);} .stat-v.warn{color:#d98218;}
.lane{display:flex;flex-direction:column;gap:6px;}
.slot{background:var(--surface);border:1.5px solid var(--border);border-radius:10px;padding:8px 9px;transition:border-color .2s,box-shadow .2s;}
.slot.open{border-color:var(--accent);}
.slot.testing{border-color:#d98218;box-shadow:0 0 0 2px rgba(217,130,24,.18);}
.slot.ok{border-color:var(--ok);}
.slot.bad{border-color:var(--danger);box-shadow:0 0 0 2px color-mix(in srgb,var(--danger) 25%,transparent);animation:shake .28s ease 2;}
@keyframes shake{0%,100%{transform:translateX(0)}33%{transform:translateX(-3px)}66%{transform:translateX(3px)}}
.slot-hd{display:flex;align-items:center;justify-content:space-between;gap:6px;cursor:pointer;}
.slot-lbl{font-size:11px;color:var(--muted);font-weight:600;}
.slot-sel{font-size:12.5px;font-weight:700;margin-top:2px;}
.slot-meta{font-size:10.5px;color:var(--muted);margin-top:2px;}
.opts{display:flex;flex-direction:column;gap:5px;margin-top:8px;padding-top:7px;border-top:1px dashed var(--border);}
.opt{border:1px solid var(--border);background:var(--surface-2);border-radius:8px;padding:7px 8px;text-align:left;color:var(--text);cursor:pointer;}
.opt.on{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 12%,var(--surface));}
.opt-top{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:12px;font-weight:600;}
.opt-sub{font-size:11px;color:var(--muted);margin-top:3px;line-height:1.35;}
.waves{display:flex;flex-direction:column;gap:5px;}
.wave{display:flex;align-items:flex-start;gap:7px;padding:7px 8px;border-radius:9px;border:1px solid var(--border);background:var(--surface);font-size:11.5px;}
.wave.run{border-color:#d98218;background:rgba(217,130,24,.09);}
.wave.pass{border-color:color-mix(in srgb,var(--ok) 45%,var(--border));background:color-mix(in srgb,var(--ok) 8%,var(--surface));}
.wave.fail{border-color:color-mix(in srgb,var(--danger) 55%,var(--border));background:color-mix(in srgb,var(--danger) 10%,var(--surface));}
.w-dot{width:18px;height:18px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:10.5px;font-weight:700;flex-shrink:0;background:var(--surface-2);color:var(--muted);}
.wave.pass .w-dot{background:var(--ok);color:#fff;}
.wave.fail .w-dot{background:var(--danger);color:#fff;}
.wave.run .w-dot{background:#d98218;color:#fff;}
.w-msg{font-size:11px;color:var(--muted);margin-top:2px;line-height:1.38;}
.wave.fail .w-msg{color:var(--danger);font-weight:600;}
.wave.pass .w-msg{color:var(--ok);}
.bar-foot{display:flex;gap:6px;flex-wrap:wrap;}
</style></head><body>
<div class="head">
  <div class="grow">
    <div class="title">${escHtml(spec.title)}</div>
    ${spec.challenge ? `<div class="sub">${escHtml(spec.challenge)}</div>` : ''}
  </div>
  <span id="statusPill" class="pill">待压测</span>
</div>
<div class="stats" id="stats"></div>
<div class="lane" id="lane"></div>
<div class="bar-foot">
  <button id="runBtn" class="btn primary grow">启动极限压测 (${spec.waves.length} 波)</button>
  <button id="resetBtn" class="btn">重置</button>
  <button id="pokeBtn" class="btn" style="display:none">请导师点评</button>
</div>
<div class="waves" id="waves"></div>
<script>
(function(){
  var SPEC=${safeJson(spec)};
  function E(x){ return String(x==null?'':x).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
  var sel={};
  SPEC.slots.forEach(function(s){ sel[s.id]=s.selectedId; });
  var openSlot=SPEC.slots[0]?SPEC.slots[0].id:'';
  var running=false, runToken=0;
  var waveStates=SPEC.waves.map(function(){ return { status:'idle', msg:'' }; });
  var slotStates={};

  function getSelectedOpt(slot){
    var id=sel[slot.id];
    for(var i=0;i<slot.options.length;i++){ if(slot.options[i].id===id) return slot.options[i]; }
    return slot.options[0];
  }
  function computeTotals(){
    var cost=0, mem=0, lat=0, traits={};
    SPEC.slots.forEach(function(s){
      var o=getSelectedOpt(s);
      cost+=o.cost; mem+=o.memory; lat+=o.latency;
      (o.traits||[]).forEach(function(t){ traits[t]=true; });
    });
    return { cost:cost, memory:mem, latency:lat, traits:traits };
  }
  function report(actionText){
    if(!window.polaris||!window.polaris.study) return;
    var tot=computeTotals();
    var passed=waveStates.filter(function(w){ return w.status==='pass'; }).length;
    var failed=waveStates.findIndex(function(w){ return w.status==='fail'; });
    var chosen={};
    SPEC.slots.forEach(function(s){ chosen[s.label]=getSelectedOpt(s).label; });
    window.polaris.study.report({
      kind:'blueprint_sim',
      chosen:chosen,
      cost:tot.cost,
      budgetMax:SPEC.budgetMax||null,
      memory:tot.memory,
      latency:tot.latency,
      passedWaves:passed,
      totalWaves:SPEC.waves.length,
      failedWave:failed>=0?SPEC.waves[failed].name:null,
      targetHit:passed===SPEC.waves.length && (!SPEC.budgetMax || tot.cost<=SPEC.budgetMax),
    }, actionText);
  }
  function render(){
    var tot=computeTotals();
    var overBudget=SPEC.budgetMax>0 && tot.cost>SPEC.budgetMax;
    var stEl=document.getElementById('stats');
    stEl.innerHTML=''
      +'<div class="stat"><div class="stat-k">方案总'+${safeJson(spec.budgetUnit)}+'</div><div class="stat-v '+(overBudget?'bad':'ok')+'">'+tot.cost+(SPEC.budgetMax?' / '+SPEC.budgetMax:'')+'</div></div>'
      +'<div class="stat"><div class="stat-k">峰值内存压</div><div class="stat-v '+(tot.memory>75?'bad':tot.memory>50?'warn':'ok')+'">'+tot.memory+'%</div></div>'
      +'<div class="stat"><div class="stat-k">链路延迟估</div><div class="stat-v '+(tot.latency>180?'bad':tot.latency>120?'warn':'ok')+'">'+tot.latency+'ms</div></div>';

    var lane=document.getElementById('lane'); lane.innerHTML='';
    SPEC.slots.forEach(function(s){
      var cur=getSelectedOpt(s);
      var st=slotStates[s.id]||'';
      var isOpen=openSlot===s.id && !running;
      var box=document.createElement('div');
      box.className='slot'+(isOpen?' open':'')+(st?' '+st:'');
      var hd=document.createElement('div'); hd.className='slot-hd';
      hd.innerHTML='<div class="grow"><div class="slot-lbl">'+E(s.label)+'</div><div class="slot-sel">'+E(cur.label)+(cur.tag?' <span class="pill">'+E(cur.tag)+'</span>':'')+'</div><div class="slot-meta">成本 '+cur.cost+' · 内存 '+cur.memory+'% · 延迟 '+cur.latency+'ms'+(cur.drawback?' · 隐患: '+E(cur.drawback):'')+'</div></div><span class="pill">'+(isOpen?'收起':'切换')+'</span>';
      hd.onclick=function(){ if(running) return; openSlot=(openSlot===s.id?'':s.id); render(); };
      box.appendChild(hd);
      if(isOpen){
        var list=document.createElement('div'); list.className='opts';
        s.options.forEach(function(o){
          var b=document.createElement('button'); b.type='button'; b.className='opt'+(o.id===cur.id?' on':'');
          b.innerHTML='<div class="opt-top"><span>'+E(o.label)+'</span><span class="pill">成本 '+o.cost+'</span></div><div class="opt-sub">'+E(o.desc||('内存 '+o.memory+'% · 延迟 '+o.latency+'ms'))+(o.drawback?' · ⚠ '+E(o.drawback):'')+'</div>';
          b.onclick=function(){
            sel[s.id]=o.id;
            slotStates={};
            waveStates=SPEC.waves.map(function(){ return { status:'idle', msg:'' }; });
            openSlot='';
            render();
            report('将「'+s.label+'」切换为「'+o.label+'」');
          };
          list.appendChild(b);
        });
        box.appendChild(list);
      }
      lane.appendChild(box);
    });

    var wEl=document.getElementById('waves'); wEl.innerHTML='';
    SPEC.waves.forEach(function(w, idx){
      var ws=waveStates[idx];
      var d=document.createElement('div'); d.className='wave'+(ws.status!=='idle'?' '+ws.status:'');
      var sym=ws.status==='pass'?'✓':ws.status==='fail'?'✕':ws.status==='run'?'⚡':String(idx+1);
      d.innerHTML='<div class="w-dot">'+sym+'</div><div class="grow"><div><strong>'+E(w.name)+'</strong> <span class="pill">'+E(w.badge)+'</span></div><div class="w-msg">'+E(ws.msg||w.desc)+'</div></div>';
      wEl.appendChild(d);
    });

    var pill=document.getElementById('statusPill');
    var passed=waveStates.filter(function(w){ return w.status==='pass'; }).length;
    var hasFail=waveStates.some(function(w){ return w.status==='fail'; });
    if(running){ pill.className='pill warn'; pill.textContent='压测轰炸中…'; }
    else if(hasFail){ pill.className='pill bad'; pill.textContent='已击穿 ('+passed+'/'+SPEC.waves.length+')'; }
    else if(passed===SPEC.waves.length){ pill.className='pill ok'; pill.textContent='全绿通关'; }
    else { pill.className='pill'; pill.textContent=overBudget?'预算超标':'待压测'; }

    document.getElementById('runBtn').disabled=running;
    document.getElementById('pokeBtn').style.display=(!running && (hasFail || passed===SPEC.waves.length))?'':'none';
  }

  function evalWave(idx){
    var w=SPEC.waves[idx], tot=computeTotals();
    var budgetLimit=w.maxCost||SPEC.budgetMax||0;
    if(budgetLimit>0 && tot.cost>budgetLimit){
      return { ok:false, slotId:SPEC.slots[0]?SPEC.slots[0].id:'', msg:'方案总成本 '+tot.cost+' 超出上限 '+budgetLimit+'，无法通过评审！' };
    }
    var missing=(w.requireTraits||[]).filter(function(t){ return !tot.traits[t]; });
    if(missing.length>0){
      return { ok:false, slotId:w.failSlotId||'', msg:w.failSymptom };
    }
    if(w.maxMemory>0 && tot.memory>w.maxMemory){
      return { ok:false, slotId:w.failSlotId||'', msg:'内存压达 '+tot.memory+'%（上限 '+w.maxMemory+'%）：'+w.failSymptom };
    }
    if(w.maxLatency>0 && tot.latency>w.maxLatency){
      return { ok:false, slotId:w.failSlotId||'', msg:'链路延迟 '+tot.latency+'ms（上限 '+w.maxLatency+'ms）：'+w.failSymptom };
    }
    return { ok:true, slotId:'', msg:w.passNote };
  }

  function runStress(singleIdx){
    if(running) return;
    running=true; openSlot='';
    var myTok=++runToken;
    slotStates={};
    waveStates=SPEC.waves.map(function(){ return { status:'idle', msg:'' }; });
    render();
    var list=typeof singleIdx==='number'?[singleIdx]:SPEC.waves.map(function(_,i){ return i; });
    var pos=0;
    function step(){
      if(myTok!==runToken) return;
      if(pos>=list.length){
        running=false;
        SPEC.slots.forEach(function(s){ if(!slotStates[s.id]) slotStates[s.id]='ok'; });
        render();
        report('完成全部 '+SPEC.waves.length+' 波压测并全绿通关！');
        return;
      }
      var idx=list[pos];
      waveStates[idx]={ status:'run', msg:'正在注入：'+SPEC.waves[idx].desc };
      SPEC.slots.forEach(function(s){ slotStates[s.id]='testing'; });
      render();
      setTimeout(function(){
        if(myTok!==runToken) return;
        var res=evalWave(idx);
        if(res.ok){
          waveStates[idx]={ status:'pass', msg:res.msg };
          SPEC.slots.forEach(function(s){ slotStates[s.id]='ok'; });
          render();
          pos++;
          setTimeout(step, 380);
        } else {
          waveStates[idx]={ status:'fail', msg:res.msg };
          SPEC.slots.forEach(function(s){ slotStates[s.id]=(res.slotId && s.id===res.slotId)?'bad':''; });
          if(!res.slotId && SPEC.slots[0]) slotStates[SPEC.slots[0].id]='bad';
          running=false;
          render();
          report('压测在第 '+(idx+1)+' 波「'+SPEC.waves[idx].name+'」被击穿：'+res.msg);
        }
      }, 420);
    }
    step();
  }

  document.getElementById('runBtn').onclick=function(){ runStress(); };
  document.getElementById('resetBtn').onclick=function(){
    runToken++; running=false;
    SPEC.slots.forEach(function(s){ sel[s.id]=s.selectedId; });
    slotStates={}; waveStates=SPEC.waves.map(function(){ return { status:'idle', msg:'' }; });
    openSlot=SPEC.slots[0]?SPEC.slots[0].id:'';
    render(); report('重置蓝图方案');
  };
  document.getElementById('pokeBtn').onclick=function(){
    var passed=waveStates.filter(function(w){ return w.status==='pass'; }).length;
    var failIdx=waveStates.findIndex(function(w){ return w.status==='fail'; });
    var msg=failIdx>=0
      ? '我在第 '+(failIdx+1)+' 波「'+SPEC.waves[failIdx].name+'」被击穿了（'+waveStates[failIdx].msg+'），请点拨我该补哪一层机制，别直接剧透全部答案'
      : '我的蓝图方案已经全绿扛住全部 '+passed+' 波极限压测，请针对我的设计取舍追问我 1~2 个边界问题';
    report();
    if(window.polaris&&window.polaris.study) window.polaris.study.poke(msg);
  };
  if(window.polaris&&window.polaris.study){
    window.polaris.study.onAction(function(act,p){
      if(act==='selectOption'&&p&&p.slotId&&p.optionId){
        sel[String(p.slotId)]=String(p.optionId);
        slotStates={}; render(); report('导师演示切换了组件');
        return { ok:true };
      }
      if(act==='runStress'){ runStress(); return { ok:true }; }
      if(act==='injectWave'&&p&&Number.isFinite(Number(p.index))){ runStress(Number(p.index)); return { ok:true }; }
      if(act==='reset'){ document.getElementById('resetBtn').click(); return { ok:true }; }
      return { ok:false };
    });
  }
  render(); setTimeout(function(){ report(); }, 80);
})();
</script></body></html>`;
}

// ---------- 2. case_desk: 交互式现场调查与处置台 ----------
function renderCaseDeskHtml(rawSpec: CaseDeskPresetSpec): string {
  const probes = Array.isArray(rawSpec.probes)
    ? rawSpec.probes.map((p, i) => ({
        id: String(p.id || `p_${i}`),
        label: String(p.label || `探查动作 ${i + 1}`),
        category: p.category ? String(p.category) : '线索',
        cost: Number.isFinite(Number(p.cost)) && Number(p.cost) > 0 ? Math.round(Number(p.cost)) : 1,
        output: String(p.output || '未发现明显异常。'),
        keyClue: !!p.keyClue,
      }))
    : [];
  const actions = Array.isArray(rawSpec.actions)
    ? rawSpec.actions.map((a, i) => ({
        id: String(a.id || `a_${i}`),
        label: String(a.label || `处置动作 ${i + 1}`),
        desc: a.desc ? String(a.desc) : '',
        kind: a.kind === 'fix' || a.kind === 'trap' || a.kind === 'partial' ? a.kind : 'partial',
        requireProbes: Array.isArray(a.requireProbes) ? a.requireProbes.map(String) : [],
        effectHealth: Number.isFinite(Number(a.effectHealth)) ? Number(a.effectHealth) : a.kind === 'fix' ? 55 : a.kind === 'trap' ? -15 : 15,
        feedback: String(a.feedback || '处置已执行。'),
        rebound: a.rebound ? String(a.rebound) : '',
      }))
    : [];
  const spec = {
    title: String(rawSpec.title || '突发故障现场调查'),
    challenge: rawSpec.challenge ? String(rawSpec.challenge) : '',
    alertTitle: String(rawSpec.alertTitle || '现场告警触发'),
    alertSummary: String(rawSpec.alertSummary || '系统出现异常，请先查明证据再执行止损与根治。'),
    initialHealth: Number.isFinite(Number(rawSpec.initialHealth)) ? Math.max(10, Math.min(90, Number(rawSpec.initialHealth))) : 45,
    maxSteps: Number.isFinite(Number(rawSpec.maxSteps)) ? Math.max(3, Math.min(12, Math.round(Number(rawSpec.maxSteps)))) : 6,
    metrics: Array.isArray(rawSpec.metrics) ? rawSpec.metrics.slice(0, 4) : [],
    probes,
    actions,
  };

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${SIM_COMMON_CSS}
.hud{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:8px 10px;display:flex;flex-direction:column;gap:6px;}
.tabs{display:grid;grid-template-columns:repeat(3,1fr);gap:5px;}
.tab{border:1px solid var(--border);background:var(--surface);color:var(--muted);border-radius:8px;padding:6px 4px;font-size:12px;font-weight:600;cursor:pointer;}
.tab.on{background:color-mix(in srgb,var(--accent) 15%,var(--surface));border-color:var(--accent);color:var(--accent);}
.metrics{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;}
.m-box{background:var(--surface-2);border-radius:8px;padding:6px 7px;}
.m-k{font-size:10px;color:var(--muted);}
.m-v{font-size:12.5px;font-weight:700;margin-top:2px;}
.m-v.bad{color:var(--danger);} .m-v.warn{color:#d98218;} .m-v.ok{color:var(--ok);}
.list{display:flex;flex-direction:column;gap:6px;}
.item{background:var(--surface);border:1px solid var(--border);border-radius:9px;padding:8px 9px;}
.item.done{border-color:color-mix(in srgb,var(--accent) 40%,var(--border));}
.item.clue{border-color:var(--ok);background:color-mix(in srgb,var(--ok) 7%,var(--surface));}
.item.trap-hit{border-color:var(--danger);background:color-mix(in srgb,var(--danger) 9%,var(--surface));}
.out{margin-top:6px;padding:6px 8px;border-radius:7px;background:var(--surface-2);font-size:11.5px;line-height:1.45;color:var(--text);}
.log{display:flex;flex-direction:column;gap:4px;max-height:150px;overflow:auto;}
.log-row{font-size:11px;line-height:1.4;padding:5px 7px;border-radius:7px;background:var(--surface-2);}
.log-row.bad{color:var(--danger);background:color-mix(in srgb,var(--danger) 10%,var(--surface));}
.log-row.ok{color:var(--ok);background:color-mix(in srgb,var(--ok) 10%,var(--surface));}
</style></head><body>
<div class="head">
  <div class="grow">
    <div class="title">${escHtml(spec.title)}</div>
    ${spec.challenge ? `<div class="sub">${escHtml(spec.challenge)}</div>` : ''}
  </div>
  <span id="statePill" class="pill bad">告警中</span>
</div>
<div class="hud">
  <div class="row">
    <span class="sub grow" style="margin:0"><strong id="healthTxt">系统健康度 45%</strong></span>
    <span id="stepTxt" class="pill">剩余步数 6</span>
  </div>
  <div class="meter"><div id="healthBar" class="meter-fill bad" style="width:45%"></div></div>
</div>
<div class="tabs">
  <button id="tabAlert" class="tab on" type="button">1. 态势与日志</button>
  <button id="tabProbe" class="tab" type="button">2. 探查台 (<span id="clueCount">0</span>)</button>
  <button id="tabAct" class="tab" type="button">3. 处置决策</button>
</div>
<div id="pane"></div>
<div class="row">
  <button id="resetBtn" class="btn">重开本案</button>
  <button id="pokeBtn" class="btn primary grow">请导师复盘我的排查路径</button>
</div>
<script>
(function(){
  var SPEC=${safeJson(spec)};
  function E(x){ return String(x==null?'':x).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
  var health=SPEC.initialHealth, stepsLeft=SPEC.maxSteps, tab='alert';
  var probed={}, acted={}, solved=false, logs=[{ tone:'bad', text:'[告警] '+SPEC.alertTitle+' — '+SPEC.alertSummary }];
  var trapHits=0;

  function keyProbesTotal(){ return SPEC.probes.filter(function(p){ return p.keyClue; }).length; }
  function keyProbesFound(){ return SPEC.probes.filter(function(p){ return p.keyClue && probed[p.id]; }).length; }

  function report(actionText){
    if(!window.polaris||!window.polaris.study) return;
    window.polaris.study.report({
      kind:'case_desk',
      health:health,
      stepsLeft:stepsLeft,
      probedIds:Object.keys(probed),
      keyCluesFound:keyProbesFound(),
      keyCluesTotal:keyProbesTotal(),
      trapHits:trapHits,
      solved:solved,
      targetHit:solved,
    }, actionText);
  }

  function runProbe(id){
    var p=SPEC.probes.find(function(x){ return x.id===id; });
    if(!p || probed[id] || solved) return;
    if(stepsLeft<p.cost){ logs.unshift({ tone:'bad', text:'行动步数已耗尽，请立即基于现有证据做处置或重开。' }); render(); return; }
    stepsLeft-=p.cost;
    probed[id]=true;
    if(!p.keyClue) health=Math.max(5, health-4);
    logs.unshift({ tone:p.keyClue?'ok':'', text:'[探查·'+p.label+'] '+p.output });
    render();
    report('执行探查「'+p.label+'」'+(p.keyClue?'（命中关键证据）':'（排除干扰项）'));
  }

  function runAction(id){
    var a=SPEC.actions.find(function(x){ return x.id===id; });
    if(!a || solved) return;
    if(stepsLeft<=0){ logs.unshift({ tone:'bad', text:'行动步数已耗尽，请重开本案。' }); render(); return; }
    stepsLeft=Math.max(0, stepsLeft-1);
    acted[id]=true;
    if(a.kind==='trap'){
      trapHits++;
      health=Math.min(72, health+18);
      logs.unshift({ tone:'bad', text:'[处置·'+a.label+'] '+a.feedback });
      render();
      setTimeout(function(){
        health=Math.max(5, health + a.effectHealth - 18);
        if(a.rebound) logs.unshift({ tone:'bad', text:'[反噬告警] '+a.rebound });
        render();
        report('触发治标陷阱「'+a.label+'」，出现次生事故与告警复发');
      }, 900);
      return;
    }
    if(a.kind==='fix'){
      var missing=(a.requireProbes||[]).filter(function(pid){ return !probed[pid]; });
      if(missing.length>0){
        health=Math.min(82, health+22);
        logs.unshift({ tone:'bad', text:'[盲操警告] 方向接近根治，但你尚未核实全部关键证据就动手！请补查缺失线索以确认根因。' });
        render();
        report('未查齐证据尝试根治「'+a.label+'」');
        return;
      }
      health=Math.min(100, Math.max(92, health+a.effectHealth));
      solved=true;
      logs.unshift({ tone:'ok', text:'[根治成功·'+a.label+'] '+a.feedback });
      tab='alert';
      render();
      report('查齐证据并成功根治「'+a.label+'」！');
      return;
    }
    health=Math.min(85, Math.max(10, health+a.effectHealth));
    logs.unshift({ tone:'', text:'[临时缓冲·'+a.label+'] '+a.feedback });
    render();
    report('执行临时止损「'+a.label+'」');
  }

  function render(){
    var bar=document.getElementById('healthBar');
    bar.style.width=health+'%';
    bar.className='meter-fill '+(health>=80?'ok':health>=45?'warn':'bad');
    document.getElementById('healthTxt').textContent='系统健康度 '+health+'%';
    document.getElementById('stepTxt').textContent='剩余行动步 '+stepsLeft+'/'+SPEC.maxSteps;
    document.getElementById('clueCount').textContent=String(Object.keys(probed).length)+'/'+SPEC.probes.length;
    var sp=document.getElementById('statePill');
    if(solved){ sp.className='pill ok'; sp.textContent='已根治破案'; }
    else if(stepsLeft===0){ sp.className='pill bad'; sp.textContent='步数耗尽'; }
    else { sp.className='pill '+(health>=65?'warn':'bad'); sp.textContent=health>=65?'暂稳待根治':'告警恶化中'; }

    document.getElementById('tabAlert').className='tab'+(tab==='alert'?' on':'');
    document.getElementById('tabProbe').className='tab'+(tab==='probe'?' on':'');
    document.getElementById('tabAct').className='tab'+(tab==='act'?' on':'');

    var pane=document.getElementById('pane'); pane.innerHTML='';
    if(tab==='alert'){
      var wrap=document.createElement('div'); wrap.className='list';
      if(SPEC.metrics.length){
        var mEl=document.createElement('div'); mEl.className='metrics';
        SPEC.metrics.forEach(function(m){
          var tone=solved?'ok':(m.tone||'warn');
          mEl.innerHTML+='<div class="m-box"><div class="m-k">'+E(m.label)+'</div><div class="m-v '+tone+'">'+E(solved&&m.tone==='bad'?'已恢复正常':m.value)+'</div></div>';
        });
        wrap.appendChild(mEl);
      }
      var lCard=document.createElement('div'); lCard.className='card';
      lCard.innerHTML='<div class="sub" style="margin:0 0 6px;font-weight:600">现场事件与排查时间线（关键线索 '+keyProbesFound()+'/'+keyProbesTotal()+'）</div>';
      var lBox=document.createElement('div'); lBox.className='log';
      logs.forEach(function(l){
        var r=document.createElement('div'); r.className='log-row'+(l.tone?' '+l.tone:'');
        r.textContent=l.text; lBox.appendChild(r);
      });
      lCard.appendChild(lBox);
      wrap.appendChild(lCard);
      pane.appendChild(wrap);
    } else if(tab==='probe'){
      var pList=document.createElement('div'); pList.className='list';
      SPEC.probes.forEach(function(p){
        var done=!!probed[p.id];
        var box=document.createElement('div');
        box.className='item'+(done?(p.keyClue?' clue':' done'):'');
        var top=document.createElement('div'); top.className='row';
        top.innerHTML='<div class="grow"><div style="font-size:12.5px;font-weight:600">'+E(p.label)+'</div><div class="sub" style="margin:0">'+E(p.category)+' · 消耗 '+p.cost+' 步</div></div>';
        var b=document.createElement('button'); b.type='button'; b.className='btn'+(done?'':' primary');
        b.textContent=done?(p.keyClue?'关键证据':'已查'):'执行探查';
        b.disabled=done||solved||stepsLeft<p.cost;
        b.onclick=function(){ runProbe(p.id); };
        top.appendChild(b); box.appendChild(top);
        if(done){
          var o=document.createElement('div'); o.className='out mono'; o.textContent=p.output;
          box.appendChild(o);
        }
        pList.appendChild(box);
      });
      pane.appendChild(pList);
    } else {
      var aList=document.createElement('div'); aList.className='list';
      SPEC.actions.forEach(function(a){
        var hit=!!acted[a.id];
        var box=document.createElement('div');
        box.className='item'+(hit&&a.kind==='trap'?' trap-hit':hit&&solved&&a.kind==='fix'?' clue':'');
        var top=document.createElement('div'); top.className='row';
        top.innerHTML='<div class="grow"><div style="font-size:12.5px;font-weight:600">'+E(a.label)+'</div>'+(a.desc?'<div class="sub" style="margin:0">'+E(a.desc)+'</div>':'')+'</div>';
        var b=document.createElement('button'); b.type='button'; b.className='btn'+(a.kind==='trap'&&hit?' danger':' primary');
        b.textContent=hit&&a.kind==='trap'?'已踩坑':solved&&a.kind==='fix'?'已根治':'执行处置';
        b.disabled=solved||stepsLeft<=0;
        b.onclick=function(){ runAction(a.id); };
        top.appendChild(b); box.appendChild(top);
        aList.appendChild(box);
      });
      pane.appendChild(aList);
    }
  }

  document.getElementById('tabAlert').onclick=function(){ tab='alert'; render(); };
  document.getElementById('tabProbe').onclick=function(){ tab='probe'; render(); };
  document.getElementById('tabAct').onclick=function(){ tab='act'; render(); };
  document.getElementById('resetBtn').onclick=function(){
    health=SPEC.initialHealth; stepsLeft=SPEC.maxSteps; tab='alert';
    probed={}; acted={}; solved=false; trapHits=0;
    logs=[{ tone:'bad', text:'[告警] '+SPEC.alertTitle+' — '+SPEC.alertSummary }];
    render(); report('重开本案现场调查');
  };
  document.getElementById('pokeBtn').onclick=function(){
    report();
    var msg=solved
      ? '我已经查齐关键证据并根治了这起现场事故（踩坑 '+trapHits+' 次，剩余 '+stepsLeft+' 步），请复盘我的排查路径是否最优，并追问我如何预防复发'
      : '我目前卡在现场调查（已查 '+Object.keys(probed).length+' 项，健康度 '+health+'%），请用 1 句启发式提示引导我下一步该查哪类证据';
    if(window.polaris&&window.polaris.study) window.polaris.study.poke(msg);
  };
  if(window.polaris&&window.polaris.study){
    window.polaris.study.onAction(function(act,p){
      if(act==='probe'&&p&&p.id){ runProbe(String(p.id)); return { ok:true }; }
      if(act==='act'&&p&&p.id){ runAction(String(p.id)); return { ok:true }; }
      if(act==='switchTab'&&p&&p.tab){ tab=String(p.tab); render(); return { ok:true }; }
      if(act==='reset'){ document.getElementById('resetBtn').click(); return { ok:true }; }
      return { ok:false };
    });
  }
  render(); setTimeout(function(){ report(); }, 80);
})();
</script></body></html>`;
}

// ---------- 3. flow_sim: 实时动态粒子流沙盒 ----------
function renderFlowSimHtml(rawSpec: FlowSimPresetSpec): string {
  const nodes = Array.isArray(rawSpec.nodes) && rawSpec.nodes.length > 0
    ? rawSpec.nodes.slice(0, 5).map((n, i) => ({
        id: String(n.id || `n_${i}`),
        label: String(n.label || `节点 ${i + 1}`),
        speed: Number.isFinite(Number(n.speed)) && Number(n.speed) > 0 ? Number(n.speed) : 2.5,
        queueMax: Number.isFinite(Number(n.queueMax)) && Number(n.queueMax) > 1 ? Math.round(Number(n.queueMax)) : 12,
        toggles: Array.isArray(n.toggles)
          ? n.toggles.map((t, j) => ({
              id: String(t.id || `tg_${i}_${j}`),
              label: String(t.label || `策略 ${j + 1}`),
              on: !!t.on,
              speedMult: Number.isFinite(Number(t.speedMult)) && Number(t.speedMult) > 0 ? Number(t.speedMult) : 1.4,
              capMult: Number.isFinite(Number(t.capMult)) && Number(t.capMult) > 0 ? Number(t.capMult) : 1.0,
              desc: t.desc ? String(t.desc) : '',
            }))
          : [],
      }))
    : [{ id: 'n_0', label: '处理节点', speed: 2.5, queueMax: 12, toggles: [] }];

  const spec = {
    title: String(rawSpec.title || '实时动态流仿真'),
    challenge: rawSpec.challenge ? String(rawSpec.challenge) : '',
    unitLabel: String(rawSpec.unitLabel || '个/秒'),
    arrivalRate: Number.isFinite(Number(rawSpec.arrivalRate)) ? Number(rawSpec.arrivalRate) : 2.2,
    maxRate: Number.isFinite(Number(rawSpec.maxRate)) ? Math.max(4, Number(rawSpec.maxRate)) : 8,
    spikeMult: Number.isFinite(Number(rawSpec.spikeMult)) ? Math.max(1.5, Number(rawSpec.spikeMult)) : 2.5,
    nodes,
  };

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${SIM_COMMON_CSS}
.dash{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;}
.kpi{background:var(--surface);border:1px solid var(--border);border-radius:9px;padding:6px 8px;}
.kpi-k{font-size:10px;color:var(--muted);}
.kpi-v{font-size:13.5px;font-weight:700;margin-top:2px;font-variant-numeric:tabular-nums;}
.kpi-v.ok{color:var(--ok);} .kpi-v.warn{color:#d98218;} .kpi-v.bad{color:var(--danger);}
#cv{width:100%;height:142px;display:block;border-radius:10px;background:var(--surface);border:1px solid var(--border);}
.ctrl{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:8px 10px;display:flex;flex-direction:column;gap:7px;}
.s-row{display:flex;align-items:center;gap:8px;font-size:12px;}
input[type=range]{flex:1;accent-color:var(--accent);}
.toggles{display:flex;flex-wrap:wrap;gap:6px;}
.tg{border:1px solid var(--border);background:var(--surface-2);color:var(--text);border-radius:8px;padding:5px 9px;font-size:11.5px;cursor:pointer;}
.tg.on{background:color-mix(in srgb,var(--ok) 15%,var(--surface));border-color:var(--ok);color:var(--ok);font-weight:600;}
</style></head><body>
<div class="head">
  <div class="grow">
    <div class="title">${escHtml(spec.title)}</div>
    ${spec.challenge ? `<div class="sub">${escHtml(spec.challenge)}</div>` : ''}
  </div>
  <span id="healthPill" class="pill ok">通畅</span>
</div>
<div class="dash">
  <div class="kpi"><div class="kpi-k">当前输入速率</div><div id="kIn" class="kpi-v">0</div></div>
  <div class="kpi"><div class="kpi-k">总排队积压</div><div id="kQ" class="kpi-v ok">0</div></div>
  <div class="kpi"><div class="kpi-k">溢出丢弃数</div><div id="kDrop" class="kpi-v ok">0</div></div>
</div>
<canvas id="cv"></canvas>
<div class="ctrl">
  <div class="s-row">
    <span>流量速率</span>
    <input id="rateSlider" type="range" min="0.5" max="${spec.maxRate}" step="0.2" value="${spec.arrivalRate}">
    <span id="rateVal" class="mono">${spec.arrivalRate}</span>
  </div>
  <div class="toggles" id="toggles"></div>
  <div class="row">
    <button id="spikeBtn" class="btn danger grow">⚡ 注入突发峰值 (${spec.spikeMult}x)</button>
    <button id="resetBtn" class="btn">重置</button>
    <button id="pokeBtn" class="btn">点拨原理</button>
  </div>
</div>
<script>
(function(){
  var SPEC=${safeJson(spec)};
  var rate=SPEC.arrivalRate, spike=false, dropped=0, completed=0;
  var tgState={};
  SPEC.nodes.forEach(function(n){
    n.toggles.forEach(function(t){ tgState[n.id+':'+t.id]=!!t.on; });
  });
  var queues=SPEC.nodes.map(function(){ return 0; });
  var procAcc=SPEC.nodes.map(function(){ return 0; });
  var spawnAcc=0;
  var particles=[];
  var cv=document.getElementById('cv');
  var ctx=cv.getContext('2d');

  function effNode(i){
    var n=SPEC.nodes[i], sp=n.speed, cap=n.queueMax;
    n.toggles.forEach(function(t){
      if(tgState[n.id+':'+t.id]){ sp*=t.speedMult; cap=Math.round(cap*t.capMult); }
    });
    return { speed:sp, cap:Math.max(4, cap) };
  }
  function cssVar(name, fb){
    var v=getComputedStyle(document.documentElement).getPropertyValue(name);
    return (v&&v.trim())||fb;
  }
  function report(actionText){
    if(!window.polaris||!window.polaris.study) return;
    var totalQ=queues.reduce(function(a,b){ return a+b; }, 0);
    var activeToggles=[];
    SPEC.nodes.forEach(function(n){ n.toggles.forEach(function(t){ if(tgState[n.id+':'+t.id]) activeToggles.push(t.label); }); });
    window.polaris.study.report({
      kind:'flow_sim',
      arrivalRate:Number((rate*(spike?SPEC.spikeMult:1)).toFixed(1)),
      spike:spike,
      totalQueue:totalQ,
      dropped:dropped,
      completed:completed,
      activeToggles:activeToggles,
      targetHit:spike && totalQ<=3 && dropped<5,
    }, actionText);
  }
  function renderControls(){
    document.getElementById('rateSlider').value=String(rate);
    document.getElementById('rateVal').textContent=(rate*(spike?SPEC.spikeMult:1)).toFixed(1)+' '+SPEC.unitLabel;
    var sb=document.getElementById('spikeBtn');
    sb.className='btn '+(spike?'primary':'danger')+' grow';
    sb.textContent=spike?'停止峰值脉冲':'⚡ 注入突发峰值 ('+SPEC.spikeMult+'x)';
    var tEl=document.getElementById('toggles'); tEl.innerHTML='';
    SPEC.nodes.forEach(function(n){
      n.toggles.forEach(function(t){
        var k=n.id+':'+t.id, on=!!tgState[k];
        var b=document.createElement('button'); b.type='button'; b.className='tg'+(on?' on':'');
        b.textContent=(on?'✓ ':'+ ')+n.label+' · '+t.label;
        if(t.desc) b.title=t.desc;
        b.onclick=function(){
          tgState[k]=!tgState[k];
          renderControls();
          report((tgState[k]?'开启':'关闭')+'策略「'+t.label+'」');
        };
        tEl.appendChild(b);
      });
    });
  }

  var lastTs=performance.now(), hudTick=0;
  function loop(ts){
    var dt=Math.min(0.1, Math.max(0.01, (ts-lastTs)/1000));
    lastTs=ts;
    var curRate=rate*(spike?SPEC.spikeMult:1);
    spawnAcc+=curRate*dt;
    while(spawnAcc>=1){
      spawnAcc-=1;
      var e0=effNode(0);
      if(queues[0]<e0.cap){
        queues[0]++;
        particles.push({ seg:0, prog:0, tone:'accent' });
      } else {
        dropped++;
        particles.push({ seg:0, prog:0.2, tone:'drop', vy:-1 });
      }
    }
    for(var i=0;i<SPEC.nodes.length;i++){
      var e=effNode(i);
      if(queues[i]>0){
        procAcc[i]+=e.speed*dt;
        while(procAcc[i]>=1 && queues[i]>0){
          procAcc[i]-=1;
          queues[i]--;
          if(i<SPEC.nodes.length-1){
            var en=effNode(i+1);
            if(queues[i+1]<en.cap){
              queues[i+1]++;
              particles.push({ seg:i+1, prog:0, tone:'ok' });
            } else {
              dropped++;
              particles.push({ seg:i+1, prog:0.3, tone:'drop', vy:-1 });
            }
          } else {
            completed++;
            particles.push({ seg:SPEC.nodes.length, prog:0, tone:'done' });
          }
        }
      } else {
        procAcc[i]=0;
      }
    }
    particles=particles.filter(function(p){
      p.prog+=dt*1.9;
      return p.prog<1.05;
    });

    // draw
    var dpr=Math.min(2, window.devicePixelRatio||1);
    var W=cv.clientWidth||340, H=cv.clientHeight||142;
    if(cv.width!==Math.round(W*dpr)||cv.height!==Math.round(H*dpr)){ cv.width=Math.round(W*dpr); cv.height=Math.round(H*dpr); }
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,W,H);
    var cBorder=cssVar('--border','#d9dde8'), cText=cssVar('--text','#14171f'), cMuted=cssVar('--muted','#687082'), cAccent=cssVar('--accent','#4f5bff'), cOk=cssVar('--ok','#1f9a62'), cBad=cssVar('--danger','#dc3d43'), cSurf=cssVar('--surface-2','#eef0f6');
    var N=SPEC.nodes.length, cy=H*0.54;
    var xs=[];
    for(var j=0;j<N;j++){ xs.push(W*(0.16 + (N===1?0.34:(j/(N-1))*0.68))); }
    // edges
    ctx.strokeStyle=cBorder; ctx.lineWidth=2.5;
    ctx.beginPath(); ctx.moveTo(10, cy); ctx.lineTo(W-10, cy); ctx.stroke();

    // particles
    particles.forEach(function(pt){
      var sx=pt.seg===0?10:xs[pt.seg-1], ex=pt.seg>=N?(W-10):xs[pt.seg];
      var x=sx+(ex-sx)*pt.prog;
      var y=pt.tone==='drop'?(cy-14-pt.prog*36):(cy+(pt.tone==='done'?0:Math.sin(pt.prog*6)*3));
      ctx.fillStyle=pt.tone==='drop'?cBad:pt.tone==='done'?cOk:cAccent;
      ctx.beginPath(); ctx.arc(x,y,pt.tone==='drop'?4:3.6,0,Math.PI*2); ctx.fill();
    });

    // nodes
    for(var k=0;k<N;k++){
      var nx=xs[k], ef=effNode(k), ratio=queues[k]/ef.cap;
      var bw=Math.min(92, (W-36)/N - 8), bh=56;
      var col=ratio>=0.85?cBad:ratio>=0.5?'#d98218':cOk;
      ctx.fillStyle=cSurf; ctx.strokeStyle=col; ctx.lineWidth=ratio>=0.85?2.5:1.6;
      ctx.beginPath(); ctx.roundRect(nx-bw/2, cy-bh/2, bw, bh, 9); ctx.fill(); ctx.stroke();
      ctx.fillStyle=cText; ctx.font='600 11px system-ui,sans-serif'; ctx.textAlign='center';
      ctx.fillText(SPEC.nodes[k].label.slice(0,7), nx, cy-9);
      ctx.fillStyle=cMuted; ctx.font='10px ui-monospace,monospace';
      ctx.fillText(ef.speed.toFixed(1)+'/s · Q '+queues[k]+'/'+ef.cap, nx, cy+7);
      // mini queue bar
      var barW=bw-14;
      ctx.fillStyle=cBorder; ctx.fillRect(nx-barW/2, cy+14, barW, 5);
      ctx.fillStyle=col; ctx.fillRect(nx-barW/2, cy+14, Math.min(barW, barW*ratio), 5);
    }

    hudTick+=dt;
    if(hudTick>=0.25){
      hudTick=0;
      var totalQ=queues.reduce(function(a,b){ return a+b; },0);
      document.getElementById('kIn').textContent=curRate.toFixed(1)+' '+SPEC.unitLabel;
      var kq=document.getElementById('kQ'); kq.textContent=String(totalQ); kq.className='kpi-v '+(totalQ>=12?'bad':totalQ>=5?'warn':'ok');
      var kd=document.getElementById('kDrop'); kd.textContent=String(dropped); kd.className='kpi-v '+(dropped>=10?'bad':dropped>0?'warn':'ok');
      var hp=document.getElementById('healthPill');
      if(totalQ>=12||dropped>=10){ hp.className='pill bad'; hp.textContent='队列雪崩'; }
      else if(totalQ>=5||dropped>0){ hp.className='pill warn'; hp.textContent='开始积压'; }
      else { hp.className='pill ok'; hp.textContent='平稳通畅'; }
    }
    requestAnimationFrame(loop);
  }

  document.getElementById('rateSlider').oninput=function(e){
    rate=Number(e.target.value)||1;
    renderControls();
  };
  document.getElementById('rateSlider').onchange=function(){ report('调整输入速率至 '+rate.toFixed(1)); };
  document.getElementById('spikeBtn').onclick=function(){
    spike=!spike;
    renderControls();
    report(spike?'注入突发峰值脉冲':'停止突发峰值');
  };
  document.getElementById('resetBtn').onclick=function(){
    rate=SPEC.arrivalRate; spike=false; dropped=0; completed=0;
    queues=SPEC.nodes.map(function(){ return 0; });
    particles=[];
    SPEC.nodes.forEach(function(n){ n.toggles.forEach(function(t){ tgState[n.id+':'+t.id]=!!t.on; }); });
    renderControls(); report('重置动态流沙盒');
  };
  document.getElementById('pokeBtn').onclick=function(){
    report();
    var totalQ=queues.reduce(function(a,b){ return a+b; },0);
    if(window.polaris&&window.polaris.study){
      window.polaris.study.poke('我刚在动态流沙盒观察了当前状态（积压 '+totalQ+'，丢弃 '+dropped+'），请用 2 句话点破瓶颈本质与下一步优化方向');
    }
  };
  if(window.polaris&&window.polaris.study){
    window.polaris.study.onAction(function(act,p){
      if(act==='setRate'&&p&&Number.isFinite(Number(p.value))){ rate=Number(p.value); renderControls(); return { ok:true }; }
      if(act==='toggle'&&p&&p.nodeId&&p.toggleId){ tgState[String(p.nodeId)+':'+String(p.toggleId)]=(p.on!==false); renderControls(); return { ok:true }; }
      if(act==='injectSpike'){ spike=(p&&p.on!==undefined)?!!p.on:!spike; renderControls(); return { ok:true, spike:spike }; }
      if(act==='reset'){ document.getElementById('resetBtn').click(); return { ok:true }; }
      return { ok:false };
    });
  }
  renderControls();
  requestAnimationFrame(loop);
  setTimeout(function(){ report(); }, 100);
})();
</script></body></html>`;
}

// ---------- 4. roleplay_arena: 多角色对戏与表达体检台 ----------
function renderRoleplayArenaHtml(rawSpec: RoleplayArenaPresetSpec): string {
  const characters = Array.isArray(rawSpec.characters) && rawSpec.characters.length > 0
    ? rawSpec.characters.slice(0, 3).map((c, i) => ({
        id: String(c.id || `c_${i}`),
        name: String(c.name || `角色 ${i + 1}`),
        role: String(c.role || '评审者'),
        stance: c.stance ? String(c.stance) : '',
        avatar: c.avatar ? String(c.avatar) : ['🧭', '🛡️', '🔍'][i % 3],
      }))
    : [{ id: 'c_0', name: '资深评审', role: '核心把关人', stance: '追问原理与边界', avatar: '🧭' }];

  const points = Array.isArray(rawSpec.points) && rawSpec.points.length > 0
    ? rawSpec.points.slice(0, 8).map((pt, i) => ({
        id: String(pt.id || `pt_${i}`),
        label: String(pt.label || `考核要点 ${i + 1}`),
        status: pt.status === 'cleared' || pt.status === 'concern' ? pt.status : 'pending',
        note: pt.note ? String(pt.note) : '',
      }))
    : [{ id: 'pt_0', label: '核心结论清晰', status: 'pending', note: '' }];

  const spec = {
    title: String(rawSpec.title || '沉浸式多角色对戏演练'),
    challenge: rawSpec.challenge ? String(rawSpec.challenge) : '',
    scene: String(rawSpec.scene || '请在下方直接用语音或文字回应当前角色，演练真实场景下的表达与抗压能力。'),
    openingPrompt: rawSpec.openingPrompt ? String(rawSpec.openingPrompt) : '',
    maxRounds: Number.isFinite(Number(rawSpec.maxRounds)) ? Math.max(2, Math.min(8, Math.round(Number(rawSpec.maxRounds)))) : 4,
    round: Number.isFinite(Number(rawSpec.round)) ? Math.max(1, Math.round(Number(rawSpec.round))) : 1,
    activeRole: rawSpec.activeRole ? String(rawSpec.activeRole) : characters[0].id,
    characters,
    points,
    hints: Array.isArray(rawSpec.hints) && rawSpec.hints.length > 0 ? rawSpec.hints.map(String) : ['先用一句话给核心结论，再按 1、2、3 分点展开。'],
    fillerWords: Array.isArray(rawSpec.fillerWords) ? rawSpec.fillerWords.map(String) : ['然后的话', '就是说', '不太了解'],
  };

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${SIM_COMMON_CSS}
.roles{display:flex;gap:6px;overflow-x:auto;}
.role{flex:1 1 0;min-width:110px;background:var(--surface);border:1.5px solid var(--border);border-radius:10px;padding:7px 8px;display:flex;align-items:center;gap:7px;}
.role.on{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 10%,var(--surface));}
.av{font-size:18px;line-height:1;}
.r-name{font-size:12px;font-weight:700;}
.r-sub{font-size:10.5px;color:var(--muted);line-height:1.3;}
.pts{display:flex;flex-direction:column;gap:5px;}
.pt{display:flex;align-items:flex-start;gap:7px;padding:6px 8px;border-radius:8px;border:1px solid var(--border);background:var(--surface);font-size:11.5px;}
.pt.cleared{border-color:color-mix(in srgb,var(--ok) 45%,var(--border));background:color-mix(in srgb,var(--ok) 8%,var(--surface));}
.pt.concern{border-color:rgba(217,130,24,.55);background:rgba(217,130,24,.09);}
.lamp{width:9px;height:9px;border-radius:50%;margin-top:4px;flex-shrink:0;background:var(--muted);}
.pt.cleared .lamp{background:var(--ok);} .pt.concern .lamp{background:#d98218;}
.hint-box{background:color-mix(in srgb,var(--accent) 10%,var(--surface));border:1px dashed var(--accent);border-radius:9px;padding:7px 9px;font-size:11.5px;line-height:1.45;}
.coach{display:flex;gap:6px;align-items:center;font-size:11px;color:var(--muted);flex-wrap:wrap;}
</style></head><body>
<div class="head">
  <div class="grow">
    <div class="title">${escHtml(spec.title)}</div>
    <div class="sub">${escHtml(spec.scene)}</div>
  </div>
  <span id="roundPill" class="pill">第 1/${spec.maxRounds} 轮</span>
</div>
<div class="roles" id="roles"></div>
<div class="card">
  <div class="row" style="margin-bottom:6px">
    <span style="font-size:11.5px;font-weight:700" class="grow">实时疑虑与覆盖 HUD</span>
    <span id="covPill" class="pill">0/${spec.points.length} 绿灯</span>
  </div>
  <div class="pts" id="pts"></div>
  <div class="coach" id="coachBar" style="margin-top:7px"></div>
</div>
<div id="hintBox" class="hint-box" style="display:none"></div>
<div class="row">
  <button id="hintBtn" class="btn">💡 锦囊</button>
  <button id="rewindBtn" class="btn danger">⏪ 回退重说</button>
  <button id="startBtn" class="btn primary grow">🎤 开场 / 下一追问</button>
  <button id="endBtn" class="btn">结束复盘</button>
</div>
<script>
(function(){
  var SPEC=${safeJson(spec)};
  function E(x){ return String(x==null?'':x).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
  var round=SPEC.round, activeRole=SPEC.activeRole;
  var points=SPEC.points.map(function(x){ return Object.assign({}, x); });
  var fillerCount=0, structureOk=null, liveTip='', hintIdx=-1, started=false;

  function report(actionText){
    if(!window.polaris||!window.polaris.study) return;
    var cleared=points.filter(function(p){ return p.status==='cleared'; }).length;
    var concerns=points.filter(function(p){ return p.status==='concern'; }).map(function(p){ return p.label; });
    window.polaris.study.report({
      kind:'roleplay_arena',
      round:round,
      maxRounds:SPEC.maxRounds,
      activeRole:activeRole,
      clearedCount:cleared,
      totalPoints:points.length,
      concerns:concerns,
      fillerCount:fillerCount,
      targetHit:cleared===points.length,
    }, actionText);
  }

  function render(){
    var cleared=points.filter(function(p){ return p.status==='cleared'; }).length;
    document.getElementById('roundPill').textContent='第 '+round+'/'+SPEC.maxRounds+' 轮';
    var cp=document.getElementById('covPill');
    cp.textContent=cleared+'/'+points.length+' 绿灯';
    cp.className='pill '+(cleared===points.length?'ok':points.some(function(p){ return p.status==='concern'; })?'warn':'');

    var rEl=document.getElementById('roles'); rEl.innerHTML='';
    SPEC.characters.forEach(function(c){
      var d=document.createElement('div'); d.className='role'+(c.id===activeRole?' on':'');
      d.innerHTML='<span class="av">'+E(c.avatar)+'</span><div class="grow"><div class="r-name">'+E(c.name)+' · '+E(c.role)+'</div>'+(c.stance?'<div class="r-sub">'+E(c.stance)+'</div>':'')+'</div>';
      rEl.appendChild(d);
    });

    var pEl=document.getElementById('pts'); pEl.innerHTML='';
    points.forEach(function(pt){
      var d=document.createElement('div'); d.className='pt '+(pt.status||'pending');
      var stText=pt.status==='cleared'?'已消除':pt.status==='concern'?'有疑虑':'待覆盖';
      d.innerHTML='<span class="lamp"></span><div class="grow"><div><strong>'+E(pt.label)+'</strong> <span class="pill '+(pt.status==='cleared'?'ok':pt.status==='concern'?'warn':'')+'">'+stText+'</span></div>'+(pt.note?'<div class="sub" style="margin:2px 0 0">'+E(pt.note)+'</div>':'')+'</div>';
      pEl.appendChild(d);
    });

    var cb=document.getElementById('coachBar');
    cb.innerHTML='<span>口头禅监测: <strong>'+fillerCount+'</strong> 次</span>'
      +(structureOk!==null?'<span>· 结构清晰: <strong>'+(structureOk?'✓ 结论先行':'⚠ 建议先给结论')+'</strong></span>':'')
      +(liveTip?'<span>· '+E(liveTip)+'</span>':'');

    var hb=document.getElementById('hintBox');
    if(hintIdx>=0 && SPEC.hints.length){
      hb.style.display='';
      hb.textContent='💡 锦囊 '+(hintIdx+1)+'/'+SPEC.hints.length+'：'+SPEC.hints[hintIdx];
    } else {
      hb.style.display='none';
    }
    document.getElementById('startBtn').textContent=started?'🎤 继续下一追问':'🎤 请角色开场发问';
  }

  document.getElementById('hintBtn').onclick=function(){
    hintIdx=(hintIdx+1)%SPEC.hints.length;
    render();
    report('查看锦囊提示 #'+(hintIdx+1));
  };
  document.getElementById('rewindBtn').onclick=function(){
    if(window.polaris&&window.polaris.study&&window.polaris.study.rewind){
      window.polaris.study.rewind('上一轮已回退，可直接修改或按住语音重说');
      report('触发回退重说上一轮');
    } else if(window.polaris&&window.polaris.toast){
      window.polaris.toast('当前环境暂不支持回退重说','info');
    }
  };
  document.getElementById('startBtn').onclick=function(){
    started=true;
    var role=SPEC.characters.find(function(c){ return c.id===activeRole; })||SPEC.characters[0];
    var msg=SPEC.openingPrompt && round===1
      ? '演练开始，请以「'+role.name+'（'+role.role+'）」身份直接向我发问，并在我每次回答后调用 study_control(updateHud) 刷新上方疑虑状态灯。'
      : '请继续按角色人设针对我的回答发起下一轮深度追问，并刷新上方疑虑状态灯。';
    render(); report('请求角色发问');
    if(window.polaris&&window.polaris.study) window.polaris.study.poke(msg);
  };
  document.getElementById('endBtn').onclick=function(){
    report('结束对戏请求结构化复盘');
    if(window.polaris&&window.polaris.study){
      window.polaris.study.poke('本次对戏演练结束：请跳出角色，给出结构化复盘（高光点、未消除的疑虑漏点、表达改进示范），并调用 study_pack(log_result) 把我的薄弱点记录下来。');
    }
  };
  if(window.polaris&&window.polaris.study){
    window.polaris.study.onAction(function(act,p){
      if(act==='updateHud'&&p&&typeof p==='object'){
        if(Number.isFinite(Number(p.round))) round=Math.max(1, Math.round(Number(p.round)));
        if(p.activeRole) activeRole=String(p.activeRole);
        if(Number.isFinite(Number(p.fillerCount))) fillerCount=Math.max(0, Math.round(Number(p.fillerCount)));
        if(typeof p.structureOk==='boolean') structureOk=p.structureOk;
        if(typeof p.tip==='string') liveTip=p.tip.slice(0,80);
        if(Array.isArray(p.points)){
          p.points.forEach(function(up){
            var hit=points.find(function(x){ return x.id===up.id||x.label===up.label; });
            if(hit){
              if(up.status==='cleared'||up.status==='concern'||up.status==='pending') hit.status=up.status;
              if(typeof up.note==='string') hit.note=up.note;
            }
          });
        }
        started=true;
        render(); report('演练 HUD 已刷新');
        return { ok:true, round:round };
      }
      if(act==='showHint'){ hintIdx=(hintIdx+1)%SPEC.hints.length; render(); return { ok:true }; }
      if(act==='reset'){
        round=1; fillerCount=0; structureOk=null; liveTip=''; hintIdx=-1; started=false;
        points=SPEC.points.map(function(x){ return Object.assign({}, x); });
        render(); return { ok:true };
      }
      return { ok:false };
    });
  }
  render(); setTimeout(function(){ report(); }, 80);
})();
</script></body></html>`;
}

export function isSimPresetKind(kind: string): kind is StudySimPresetKind {
  return kind === 'blueprint_sim' || kind === 'case_desk' || kind === 'flow_sim' || kind === 'roleplay_arena';
}

export function buildSimPresetStageHtml(spec: StudySimPresetSpec): string {
  switch (spec.kind) {
    case 'blueprint_sim':
      return renderBlueprintSimHtml(spec);
    case 'case_desk':
      return renderCaseDeskHtml(spec);
    case 'flow_sim':
      return renderFlowSimHtml(spec);
    case 'roleplay_arena':
      return renderRoleplayArenaHtml(spec);
    default:
      throw new Error('不支持的仿真原语类型');
  }
}
