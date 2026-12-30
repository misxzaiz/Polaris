/**
 * 引导式可视化学习引擎（v2 重构版 — 「共视可玩演播台 + 共操私教」）：
 * - 零假游戏化（无 XP / 连击 / 打卡）、零伪图形文字卡片、零工程黑话泄露；
 * - 仅 2 个高内聚工具：
 *   1. study_stage   — 驱动唯一主角「互动演播台」（支持 4 套零延迟可玩原语 curve/stepper/sandbox/match，或自由 html）；
 *   2. study_control — AI 反向操控画布（滑块平滑演示 / 动画跳帧 / 高亮临界点），实现人机共操；
 * - 静默行为感知：用户在画布上的实时参数快照 + 最近 6 条操作轨迹自动注入系统提示词。
 */
import type { ToolDef, ToolOutput } from './loop.ts';
import type { PromptMode } from './settings.ts';
import { panelRuntime } from './panel-runtime.ts';
import { newId } from './sessions.ts';
import { BUILTIN_STUDY_TEMPLATES, buildPresetStageHtml, type StudyPresetKind, type StudyPresetSpec } from './study-presets.ts';
import {
  buildPanelTemplateHtml,
  isAnyBuiltinTemplateId,
  isBuiltinPanelTemplateId,
  type PanelTemplateSpec,
} from './panel-templates.ts';
import {
  buildStudyPackPromptContext,
  computePackStats,
  deleteStudyPack,
  loadActiveStudyPackId,
  loadStudyPacks,
  pickPrioritizedUnits,
  recordUnitAttempt,
  resolveWeaknessInPack,
  saveActiveStudyPackId,
  saveStudyPacks,
  upsertStudyPack,
  upsertStudyPackUnits,
  type StudyAttemptOutcome,
  type StudyPack,
} from './study-packs.ts';

export const STUDY_NS = 'study';
export const STUDY_PANEL_ID = 'study:stage';
export const FLOATING_PANEL_ID = 'floating:stage';
export const STATE_PREFIX = 'session:';
export const TEMPLATES_KEY = 'templates';

export interface StudyOrbBadge {
  text: string;
  tone: 'accent' | 'ok' | 'warn' | 'bad';
}

/** 从画布遥测快照中提炼悬浮折叠球微标（极简高信息密度） */
export function deriveBadgeFromTelemetry(snapshot?: Record<string, unknown> | null): StudyOrbBadge | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const kind = String(snapshot.kind ?? '');
  if (kind === 'blueprint_sim') {
    const passed = Number(snapshot.passedWaves ?? 0);
    const total = Number(snapshot.totalWaves ?? 0);
    if (snapshot.targetHit === true) return { text: '✓', tone: 'ok' };
    if (snapshot.failedWave) return { text: `${passed}/${total || '?'}`, tone: 'bad' };
    if (passed > 0 && total > 0) return { text: `${passed}/${total}`, tone: 'warn' };
    return null;
  }
  if (kind === 'case_desk') {
    if (snapshot.solved === true) return { text: '✓', tone: 'ok' };
    const h = Number(snapshot.health);
    if (Number.isFinite(h)) return { text: `${Math.round(h)}%`, tone: h >= 75 ? 'ok' : h >= 45 ? 'warn' : 'bad' };
    return null;
  }
  if (kind === 'flow_sim') {
    const q = Number(snapshot.totalQueue ?? 0);
    const drop = Number(snapshot.dropped ?? 0);
    if (q >= 12 || drop >= 10) return { text: `Q${q}`, tone: 'bad' };
    if (q >= 5 || drop > 0) return { text: `Q${q}`, tone: 'warn' };
    return { text: 'OK', tone: 'ok' };
  }
  if (kind === 'roleplay_arena') {
    const cleared = Number(snapshot.clearedCount ?? 0);
    const total = Number(snapshot.totalPoints ?? 0);
    const concerns = Array.isArray(snapshot.concerns) ? snapshot.concerns.length : 0;
    if (total > 0) {
      return { text: `${cleared}/${total}`, tone: cleared === total ? 'ok' : concerns > 0 ? 'warn' : 'accent' };
    }
    return null;
  }
  if (snapshot.targetHit === true || snapshot.completed === true) {
    return { text: '✓', tone: 'ok' };
  }
  return null;
}

export type StudyStyle = 'sim' | 'explore' | 'socratic' | 'story';

export interface StudySettings {
  style: StudyStyle;
  /** 上半区演播台默认占屏比例（0.35 ~ 0.75，默认 0.56） */
  splitRatio: number;
}

export const DEFAULT_STUDY_SETTINGS: StudySettings = {
  style: 'explore',
  splitRatio: 0.56,
};

export const STUDY_STYLE_META: Record<StudyStyle, { label: string; desc: string }> = {
  sim: { label: '实战仿真', desc: '直接拉起高压蓝图压测、突发故障现场、动态粒子流或多角色对戏，真做真错再复盘' },
  explore: { label: '动手实验', desc: '先抛可玩画布和反直觉小挑战，边调参边点破原理' },
  socratic: { label: '苏格拉底', desc: '少给直接结论，顺着画面现象用 1 句追问引导自己发现' },
  story: { label: '故事直觉', desc: '用生活类比串联每个可玩画面，通俗直观' },
};

export interface StudyTemplate {
  id: string;
  name: string;
  desc: string;
  /** 给 AI 看的纯数据 JSON 格式提示，如 "{ nodes: [...], edges: [...] }" */
  dataHint: string;
  /** 可复用自包含 HTML 模板：通过 window.polaris.getData() / onData(fn) 接收本次纯数据 */
  html: string;
  sampleData?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface StudyStageDoc {
  id: string;
  title: string;
  challenge?: string;
  presetKind?: StudyPresetSpec['kind'];
  /** 若由模板渲染，记录模板 ID 与传入的纯数据（供 SandboxedAppFrame initialData 注入） */
  templateId?: string;
  stageData?: Record<string, unknown>;
  html: string;
  createdAt: number;
}

export interface StudyTelemetry {
  snapshot: Record<string, unknown>;
  /** 压缩后的用户最近操作轨迹（最多 6 条，静默供 AI 感知） */
  actions: string[];
  updatedAt: number;
}

export interface StudySessionState {
  sessionId: string;
  topic: string;
  style: StudyStyle;
  /** 可选：关联的自定义学习主题包与当前演练单元 ID */
  packId?: string;
  unitId?: string;
  /** 当前展示的幕序号（0-based） */
  activeIndex: number;
  /** 预计总幕数（仅用于极简圆点指示 ● ● ○ ○） */
  totalSteps: number;
  stages: StudyStageDoc[];
  telemetry: StudyTelemetry;
  updatedAt: number;
}

export interface StudyKv {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  del?(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export interface StudyToolHost {
  kv: StudyKv;
  getCurrentSessionId: () => string | null;
  getStudySettings: () => StudySettings;
  ensureStudySession: (topic?: string) => Promise<string>;
  onStateUpdated: (state: StudySessionState) => void;
  /** 可选：非演播室模式下优先路由到悬浮交互面板展示；返回 true 表示已由悬浮面板接管，不再强开演播室 */
  onStageFloating?: (doc: StudyStageDoc, state: StudySessionState) => boolean;
  /** 可选：返回当前活跃画布的 panelRuntime ID（'study:stage' 或 'floating:stage'） */
  getActiveStagePanelId?: () => string;
  onPacksUpdated?: () => void;
  selectStageIndex?: (index: number) => Promise<void>;
  setStudioFullscreen?: (on: boolean) => void;
  closeStudio?: () => void;
}

export function emptyTelemetry(): StudyTelemetry {
  return { snapshot: {}, actions: [], updatedAt: 0 };
}

export function createStudyState(sessionId: string, topic = '自由探索', style: StudyStyle = 'explore'): StudySessionState {
  return {
    sessionId,
    topic: topic.trim() || '自由探索',
    style,
    activeIndex: 0,
    totalSteps: 4,
    stages: [],
    telemetry: emptyTelemetry(),
    updatedAt: Date.now(),
  };
}

/** 合并一次画布静默上报：更新最新快照，并去重压缩保留最近 6 条操作轨迹 */
export function mergeStudyTelemetry(
  cur: StudyTelemetry,
  snapshot?: Record<string, unknown>,
  actionText?: string,
  now = Date.now(),
): StudyTelemetry {
  const nextSnap =
    snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
      ? { ...cur.snapshot, ...snapshot }
      : { ...cur.snapshot };
  const actions = [...cur.actions];
  const cleanAct = typeof actionText === 'string' ? actionText.trim().slice(0, 120) : '';
  if (cleanAct && actions[actions.length - 1] !== cleanAct) {
    actions.push(cleanAct);
    if (actions.length > 6) actions.splice(0, actions.length - 6);
  }
  return { snapshot: nextSnap, actions, updatedAt: now };
}

export async function loadStudyState(kv: StudyKv, sessionId: string): Promise<StudySessionState | null> {
  if (!sessionId) return null;
  const raw = await kv.get(`${STATE_PREFIX}${sessionId}`);
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as StudySessionState;
  if (!s.sessionId || !Array.isArray(s.stages)) return null;
  return {
    ...s,
    telemetry: s.telemetry && typeof s.telemetry === 'object'
      ? {
          snapshot: s.telemetry.snapshot ?? {},
          actions: Array.isArray(s.telemetry.actions) ? s.telemetry.actions.slice(-6) : [],
          updatedAt: s.telemetry.updatedAt ?? 0,
        }
      : emptyTelemetry(),
  };
}

export async function saveStudyState(kv: StudyKv, state: StudySessionState): Promise<void> {
  await kv.set(`${STATE_PREFIX}${state.sessionId}`, state);
}

export async function deleteStudyState(kv: StudyKv, sessionId: string): Promise<void> {
  if (kv.del) await kv.del(`${STATE_PREFIX}${sessionId}`);
  else await kv.set(`${STATE_PREFIX}${sessionId}`, null);
}

// ---------- 自定义可视化模板注册表（纯数据秒渲染，彻底告别每次重写 HTML 等待） ----------

const TEMPLATE_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const BUILTIN_IDS = new Set<string>(BUILTIN_STUDY_TEMPLATES.map((t) => t.id));

export async function loadStudyTemplates(kv: StudyKv): Promise<StudyTemplate[]> {
  const raw = await kv.get(TEMPLATES_KEY);
  return Array.isArray(raw) ? (raw as StudyTemplate[]) : [];
}

export async function saveStudyTemplates(kv: StudyKv, list: StudyTemplate[]): Promise<void> {
  await kv.set(TEMPLATES_KEY, list.slice(0, 60));
}

export async function upsertStudyTemplate(
  kv: StudyKv,
  input: { id: string; name: string; desc?: string; dataHint?: string; html: string; sampleData?: Record<string, unknown> },
): Promise<StudyTemplate> {
  const id = input.id.trim().toLowerCase();
  if (!TEMPLATE_ID_RE.test(id)) throw new Error('模板 ID 需为小写字母开头的 2~32 位字母/数字/下划线/连字符');
  if (isAnyBuiltinTemplateId(id)) throw new Error(`「${id}」是内置模板 ID，请换一个自定义 ID`);
  const html = (input.html || '').trim();
  if (!html) throw new Error('模板 HTML 不能为空');
  const now = Date.now();
  const list = await loadStudyTemplates(kv);
  const prev = list.find((t) => t.id === id);
  const item: StudyTemplate = {
    id,
    name: (input.name || id).trim().slice(0, 40),
    desc: (input.desc || '').trim().slice(0, 120),
    dataHint: (input.dataHint || '任意 JSON 对象，模板内用 window.polaris.getData() 读取').trim().slice(0, 240),
    html,
    ...(input.sampleData && typeof input.sampleData === 'object' ? { sampleData: input.sampleData } : prev?.sampleData ? { sampleData: prev.sampleData } : {}),
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  };
  const next = [item, ...list.filter((t) => t.id !== id)];
  await saveStudyTemplates(kv, next);
  return item;
}

export async function removeStudyTemplate(kv: StudyKv, id: string): Promise<boolean> {
  const list = await loadStudyTemplates(kv);
  const next = list.filter((t) => t.id !== id);
  if (next.length === list.length) return false;
  await saveStudyTemplates(kv, next);
  return true;
}

/** 统一解析模板 ID + 纯数据，零延迟产出可直接渲染的 html 与 stageData（互通演播台 6 套 + 交互面板 5 套 + 自定义模板库） */
export async function resolveTemplateStage(
  kv: StudyKv,
  templateId: string,
  title: string,
  challenge: string | undefined,
  data: Record<string, unknown>,
): Promise<{ html: string; presetKind?: StudyPresetKind; stageData?: Record<string, unknown> }> {
  const tid = templateId.trim().toLowerCase();
  if (BUILTIN_IDS.has(tid)) {
    const kind = tid as StudyPresetKind;
    const spec = { ...data, kind, title, challenge } as StudyPresetSpec;
    return { html: buildPresetStageHtml(spec), presetKind: kind, stageData: data };
  }
  if (isBuiltinPanelTemplateId(tid)) {
    const spec = { ...data, kind: tid, title, ...(challenge && !data.subtitle ? { subtitle: challenge } : {}) } as PanelTemplateSpec;
    return { html: buildPanelTemplateHtml(spec), stageData: data };
  }
  const customs = await loadStudyTemplates(kv);
  const hit = customs.find((t) => t.id === tid);
  if (!hit) {
    throw new Error(`找不到模板「${tid}」（可用内置模板：${[...BUILTIN_IDS].join('/')} 或 table/checklist/dashboard/timeline/calc，或先调 study_template 注册）`);
  }
  return { html: hit.html, stageData: { ...data, _title: title, ...(challenge ? { _challenge: challenge } : {}) } };
}

/**
 * 反枯燥、去讨好、共视共操的极简私教系统提示词（动静分离版）：
 * - static：风格/工具说明/模板目录/铁律（同配置下逐字节稳定，进 system 吃 Prompt Cache）；
 * - dynamic：演播台实时状态（幕次/快照/操作轨迹/当前幕动作提示，进当轮 user 前缀）。
 */
export interface StudyPromptParts {
  static: string;
  dynamic: string;
}

export function buildStudySystemPromptParts(
  state: StudySessionState | null,
  settings: StudySettings,
  promptMode: PromptMode = 'full',
  customTemplates: StudyTemplate[] = [],
  activePack: StudyPack | null = null,
): StudyPromptParts {
  const style = state?.style ?? settings.style ?? 'explore';
  const styleLine =
    style === 'sim'
      ? '默认采用高仿真演练：优先用 blueprint_sim（场景蓝图 4 波压测）、case_desk（突发故障现场调查与反噬陷阱）、flow_sim（实时粒子流排队雪崩）或 roleplay_arena（多角色追问对戏 HUD）直接把用户丢进真实工况里动手解决，绝不做枯燥背书式讲解！'
      : style === 'socratic'
        ? '多顺着画面反问 1 句，让用户自己点出规律，别急着剧透答案。'
        : style === 'story'
          ? '用生动生活类比解释画面里的变化，通俗有画面感。'
          : '用可调参数的互动画面制造“咦？怎么跟想的不一样”的直觉冲突，再点破原理。';

  const curStage = state?.stages[state.activeIndex] ?? null;
  const presetActionsHint =
    curStage?.presetKind === 'curve'
      ? 'setParam({id,value}) / highlightX({x}) / reset'
      : curStage?.presetKind === 'stepper'
        ? 'jump({index}) / play / pause / next / prev'
        : curStage?.presetKind === 'sandbox'
          ? 'setParam({id,value}) / applyScenario({label}) / reset'
          : curStage?.presetKind === 'match'
            ? 'check / reveal / reset'
            : curStage?.presetKind === 'tree'
              ? 'setProb({id,prob?,hitProb?}) / reset'
              : curStage?.presetKind === 'audio_lab'
                ? 'playChord({hzList}) / setWave({waveform})'
                : curStage?.presetKind === 'blueprint_sim'
                  ? 'selectOption({slotId,optionId}) / runStress / injectWave({index}) / reset'
                  : curStage?.presetKind === 'case_desk'
                    ? 'probe({id}) / act({id}) / switchTab({tab}) / reset'
                    : curStage?.presetKind === 'flow_sim'
                      ? 'setRate({value}) / toggle({nodeId,toggleId,on}) / injectSpike({on}) / reset'
                      : curStage?.presetKind === 'roleplay_arena'
                        ? 'updateHud({round?,activeRole?,points?,fillerCount?,structureOk?,tip?}) / showHint / reset'
                        : '你在画布 onAction 中注册的动作';
  const snapStr =
    state && Object.keys(state.telemetry.snapshot).length > 0
      ? JSON.stringify(state.telemetry.snapshot).slice(0, 320)
      : '';
  const actStr = state?.telemetry.actions.length ? state.telemetry.actions.join(' → ') : '';
  const packCtx = buildStudyPackPromptContext(activePack, state?.unitId);
  const builtinSummary = BUILTIN_STUDY_TEMPLATES.map((t) => `${t.id}(${t.name}: ${t.dataHint})`).join('；');
  const customSummary = customTemplates.map((t) => `${t.id}(${t.name}: ${t.dataHint})`).join('；');

  if (promptMode === 'bare' || promptMode === 'compact') {
    return {
      static: [
        `【共视带学·${state?.topic || '新主题'}】`,
        packCtx,
        '演播台待开启：先调 study_stage(templateId + data) 秒出可玩或仿真画面。',
        `可用模板：${BUILTIN_STUDY_TEMPLATES.map((t) => t.id).join('/')}${customTemplates.length ? ' + 自定义:' + customTemplates.map((t) => t.id).join('/') : ''}`,
        `铁律：优先传 templateId+纯数据 data 秒出（极速不等待），每轮≤120字人话；对戏模式每轮回答后调 study_control(updateHud) 刷新疑虑灯；完成一轮后调 study_pack(log_result) 沉淀盲区。`,
      ]
        .filter(Boolean)
        .join('\n'),
      dynamic: [
        curStage ? `演播台当前幕：${curStage.title}${snapStr ? ` | 实时状态=${snapStr}` : ''}` : '',
        actStr ? `用户刚操作：${actStr}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }

  return {
    static: [
      `[共视可玩与实战仿真学习模式${state?.topic ? ` · 主题「${state.topic}」` : ''}]`,
      packCtx,
      '你与用户共享手机上半屏的「演播台」（置于顶栏下方）。你拥有四个工具：',
      '- study_stage：更新/切换演播台到新一幕。**极速原则：优先传 templateId + 纯数据 data（秒级渲染，绝不让用户苦等手写长 HTML！）**。涉及方案设计优先用 blueprint_sim，涉及排查/诊断优先用 case_desk，涉及并发/队列/流程演化优先用 flow_sim，涉及口头表达/方案评审/多角色追问优先用 roleplay_arena。',
      '- study_template：注册/列出/删除可复用自定义模板。',
      '- study_control：你亲自操作当前演播台面板！画布动作 + 外壳控制（switchStage({index}) / setFullscreen({on}) / close）。',
      '- study_pack：管理用户的可配置学习主题包（导入/拆分知识单元、记录练习结果与盲区、按间隔重复推进复习）。当用户提供任意资料、大纲或电脑目录内容让你整理学习包时，主动调用 study_pack(upsert_pack / upsert_units) 落库。',
      '',
      `[内置极速模板目录（只需传 templateId + data）]`,
      builtinSummary,
      customSummary ? `[已注册自定义模板] ${customSummary}` : '',
      '',
      '【私教与仿真铁律（必须遵守）】',
      '1. 极速模板优先：方案设计用 blueprint_sim、现场排障用 case_desk、实时流水线用 flow_sim、多角色口头追问用 roleplay_arena、数理/机制演示用 curve/stepper/sandbox/match/tree/audio_lab。',
      '2. 先演练后点拨，绝不枯燥说教：每轮文字回复简洁有力（通常 2~4 句），严禁堆砌教科书定义墙。',
      `3. ${styleLine}`,
      '4. 自动推进与 HUD 同步：在 roleplay_arena 模式下，每听完用户一轮发言必须调 study_control(action="updateHud", params={...}) 更新疑虑灯与表达体检；达成目标或用户要求推进时立刻调 study_stage 切下一幕。',
      '5. 主动动手演示与盲区沉淀：讲到临界点或反例时主动调 study_control 亲自演示；若当前绑定了学习主题包，单轮仿真/复盘结束时主动调 study_pack(action="log_result") 记录漏点与掌握度。',
      '6. 禁止讨好型夸赞，也不要在正文里提及内部工具名。',
    ]
      .filter(Boolean)
      .join('\n'),
    dynamic: [
      curStage
        ? `[演播台实时共享状态 · 第 ${state!.activeIndex + 1}/${Math.max(state!.totalSteps, state!.stages.length)} 幕「${curStage.title}」]\n当前幕画布动作：${presetActionsHint}`
        : '[演播台尚未开屏] 请直接用 study_stage(templateId + data) 秒出第 1 幕仿真或可玩画布，不要先甩长篇大纲表或连环盘问背景。',
      curStage?.challenge ? `- 当前探索目标：${curStage.challenge}` : '',
      snapStr ? `- 画布实时状态：${snapStr}` : '',
      actStr ? `- 用户刚才在画布上的操作轨迹：${actStr}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/**
 * 反枯燥、去讨好、共视共操的极简私教系统提示词：
 * - 自动把当前演播台状态快照 + 用户最近操作轨迹静默喂给 AI；
 * - 严格禁止教科书官话大纲、连环盘问、廉价夸赞（sycophancy）和长文字墙。
 */
export function buildStudySystemPrompt(
  state: StudySessionState | null,
  settings: StudySettings,
  promptMode: PromptMode = 'full',
  customTemplates: StudyTemplate[] = [],
  activePack: StudyPack | null = null,
): string {
  const parts = buildStudySystemPromptParts(state, settings, promptMode, customTemplates, activePack);
  if (!parts.static) return '';
  return [parts.static, parts.dynamic].filter(Boolean).join('\n');
}

function str(v: unknown, max = 200): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

/** 构造精简双工具：study_stage + study_control */
export function buildStudyTools(host: StudyToolHost): ToolDef[] {
  return [
    {
      name: 'study_stage',
      capability: 'study',
      label: '更新演播台画布',
      description:
        '在手机上半屏「互动演播台」呈现可玩画布。极速模式：传 templateId（内置 curve/stepper/sandbox/match/tree/audio_lab 或已注册自定义模板ID）+ 纯数据 data 即可秒开；仅无合适模板时才传自定义 html。',
      mutating: true,
      risk: 'safe-write',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: '本课主题（首次调用时传入）' },
          title: { type: 'string', description: '当前这一幕的简短标题（≤16字）' },
          challenge: { type: 'string', description: '一句话可操作探索提示' },
          totalSteps: { type: 'number', description: '预计总幕数（3~6）' },
          templateId: {
            type: 'string',
            description:
              '极速模板 ID（仿真：blueprint_sim / case_desk / flow_sim / roleplay_arena；可视化：curve / stepper / sandbox / match / tree / audio_lab；或已注册自定义模板 ID）',
          },
          data: {
            type: 'object',
            description: '传给模板的纯数据 JSON（自定义模板通过 window.polaris.getData() 接收）',
          },
          preset: {
            type: 'object',
            description: '兼容字段：等同于 templateId=preset.kind + data=preset',
            properties: {
              kind: {
                type: 'string',
                enum: [
                  'curve',
                  'stepper',
                  'sandbox',
                  'match',
                  'tree',
                  'audio_lab',
                  'blueprint_sim',
                  'case_desk',
                  'flow_sim',
                  'roleplay_arena',
                ],
              },
            },
          },
          html: {
            type: 'string',
            description: '可选：无合适模板时传自定义自包含 HTML',
          },
        },
        required: ['title'],
      },
      summary: (a) => `演播台 · ${str(a.title, 30) || str(a.templateId, 20) || '互动画面'}`,
      run: async (args): Promise<ToolOutput> => {
        const topicArg = str(args.topic, 60);
        const title = str(args.title, 60) || topicArg || '互动实验';
        const challenge = str(args.challenge, 140) || undefined;
        let html = typeof args.html === 'string' ? args.html.trim() : '';
        let presetKind: StudyPresetKind | undefined;
        let templateId = str(args.templateId, 40).toLowerCase() || undefined;
        let stageData: Record<string, unknown> | undefined;

        if (!html && templateId) {
          const dataObj = args.data && typeof args.data === 'object' && !Array.isArray(args.data)
            ? (args.data as Record<string, unknown>)
            : {};
          const resolved = await resolveTemplateStage(host.kv, templateId, title, challenge, dataObj);
          html = resolved.html;
          presetKind = resolved.presetKind;
          stageData = resolved.stageData;
        } else if (!html && args.preset && typeof args.preset === 'object') {
          const rawPreset = args.preset as Record<string, unknown>;
          const kind = str(rawPreset.kind, 32).toLowerCase();
          if (kind) {
            const resolved = await resolveTemplateStage(host.kv, kind, title, challenge, rawPreset);
            html = resolved.html;
            presetKind = resolved.presetKind;
            templateId = kind;
            stageData = resolved.stageData;
          }
        }
        if (!html) {
          throw new Error('请传入 templateId + data（推荐，秒出）或自定义 html');
        }

        const sid = await host.ensureStudySession(topicArg || title);
        const settings = host.getStudySettings();
        const existing = (await loadStudyState(host.kv, sid)) ?? createStudyState(sid, topicArg || title, settings.style);

        const doc: StudyStageDoc = {
          id: newId('stg'),
          title,
          challenge,
          presetKind,
          templateId,
          stageData,
          html,
          createdAt: Date.now(),
        };
        const stages = [...existing.stages, doc].slice(-12);
        const totalSteps = Number.isFinite(Number(args.totalSteps))
          ? Math.max(stages.length, Math.min(8, Math.round(Number(args.totalSteps))))
          : Math.max(existing.totalSteps, stages.length);

        const next: StudySessionState = {
          ...existing,
          topic: topicArg || existing.topic || title,
          stages,
          activeIndex: stages.length - 1,
          totalSteps,
          telemetry: emptyTelemetry(),
          updatedAt: Date.now(),
        };
        await saveStudyState(host.kv, next);
        // 换新幕前先注销旧 iframe 句柄，防止同轮并行 study_control 误打到旧画布上
        const routedToFloat = host.onStageFloating?.(doc, next) === true;
        panelRuntime.unregister(routedToFloat ? FLOATING_PANEL_ID : STUDY_PANEL_ID);
        if (!routedToFloat) {
          host.onStateUpdated(next);
        }

        return {
          text: `${routedToFloat ? '悬浮交互面板' : '演播台'}已更新至「${title}」${challenge ? `（任务：${challenge}）` : ''}。现在用 2~3 句自然人话引导用户动手操作。`,
        };
      },
    },

    {
      name: 'study_control',
      capability: 'study',
      label: '操控演播台演示',
      description:
        'AI 直接反向操控演播台：既可操作画布内部（setParam / highlightX / jump / play / pause / next / prev / applyScenario / check / reveal / reset），也可控制演播台外壳（switchStage / setFullscreen / close）。',
      mutating: false,
      risk: 'safe-write',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description:
              '动作名：画布动作(setParam/highlightX/jump/play/pause/next/prev/applyScenario/check/reveal/reset) 或外壳动作(switchStage/setFullscreen/close)',
          },
          params: { type: 'object', description: '动作参数（如 {"id":"rate","value":12} / {"index":1} / {"on":true}）' },
        },
        required: ['action'],
      },
      summary: (a) => `演示动作 · ${str(a.action, 24)}`,
      run: async (args): Promise<ToolOutput> => {
        const action = str(args.action, 40);
        if (!action) throw new Error('缺少 action 参数');
        const params =
          args.params && typeof args.params === 'object' && !Array.isArray(args.params)
            ? (args.params as Record<string, unknown>)
            : {};

        // 演播台外壳级控制
        if (action === 'switchStage' && Number.isFinite(Number(params.index))) {
          await host.selectStageIndex?.(Number(params.index));
          return { text: `已将演播台切换到第 ${Number(params.index) + 1} 幕。` };
        }
        if (action === 'setFullscreen') {
          host.setStudioFullscreen?.(params.on !== false);
          return { text: params.on !== false ? '已将演播台切至全屏。' : '已还原演播台分屏。' };
        }
        if (action === 'close') {
          host.closeStudio?.();
          return { text: '已收起演播台回到普通对话。' };
        }

        // 优先操作当前活跃画布（演播室或悬浮交互面板双目标无缝支持）
        const targetPanelId = host.getActiveStagePanelId?.() || STUDY_PANEL_ID;
        if (!panelRuntime.get(targetPanelId)) {
          await panelRuntime.waitFor(targetPanelId, 4000);
        }
        const res = await panelRuntime.act(targetPanelId, action, params);
        return {
          text: `已在当前交互画布执行演示「${action}」：${typeof res === 'string' ? res : JSON.stringify(res ?? { ok: true })}。请顺着画面变化用 1~2 句话点破现象。`,
        };
      },
    },

    {
      name: 'study_template',
      capability: 'study',
      label: '管理教学可视化模板',
      description:
        '注册/列出/删除可复用的数据驱动教学可视化模板。注册时提供一次自包含 html（内部通过 window.polaris.getData() 读数据并渲染），以后调用 study_stage(templateId, data) 只需传紧凑 JSON 数据即可秒开！',
      mutating: true,
      risk: 'safe-write',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'register', 'remove'] },
          id: { type: 'string', description: '模板 ID（小写字母开头，如 circuit_sim / molecule_3d）' },
          name: { type: 'string', description: '模板中文名' },
          desc: { type: 'string', description: '适用场景简介' },
          dataHint: { type: 'string', description: 'data JSON 字段格式说明' },
          html: { type: 'string', description: '模板 HTML 源码（内用 window.polaris.getData() 读入每次数据）' },
          sampleData: { type: 'object', description: '可选：用于一键试玩的样例 data' },
        },
        required: ['action'],
      },
      summary: (a) => `教学模板 · ${str(a.action, 12)} ${str(a.id || a.name, 20)}`.trim(),
      run: async (args): Promise<ToolOutput> => {
        const act = str(args.action, 16);
        if (act === 'list') {
          const customs = await loadStudyTemplates(host.kv);
          const lines = [
            '【内置模板（开箱即用）】',
            ...BUILTIN_STUDY_TEMPLATES.map((t) => `- ${t.id}（${t.name}）：${t.desc} | data=${t.dataHint}`),
            customs.length ? '\n【自定义已注册模板】' : '\n暂无自定义模板，可用 study_template(action="register") 注册。',
            ...customs.map((t) => `- ${t.id}（${t.name}）：${t.desc} | data=${t.dataHint}`),
          ];
          return { text: lines.join('\n') };
        }
        if (act === 'register') {
          const saved = await upsertStudyTemplate(host.kv, {
            id: str(args.id, 32),
            name: str(args.name, 40),
            desc: str(args.desc, 120),
            dataHint: str(args.dataHint, 240),
            html: typeof args.html === 'string' ? args.html : '',
            sampleData: args.sampleData && typeof args.sampleData === 'object' ? (args.sampleData as Record<string, unknown>) : undefined,
          });
          return {
            text: `已注册可复用教学模板「${saved.name}」（id=${saved.id}）。之后调用 study_stage({ templateId: "${saved.id}", title: "...", data: {...} }) 只需传纯数据即可秒开！`,
          };
        }
        if (act === 'remove') {
          const id = str(args.id, 32);
          const ok = await removeStudyTemplate(host.kv, id);
          return { text: ok ? `已删除自定义模板「${id}」。` : `未找到自定义模板「${id}」。` };
        }
        throw new Error(`不支持的模板操作：${act}`);
      },
    },

    {
      name: 'study_pack',
      capability: 'study',
      label: '管理学习主题包与盲区',
      description:
        '管理通用可配置学习主题包（导入/拆分任意资料为知识单元与仿真关卡、查询到期/薄弱项、记录练习结果与盲区并自动按间隔重复排期）。',
      mutating: true,
      risk: 'safe-write',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'get', 'upsert_pack', 'upsert_units', 'log_result', 'resolve_weakness', 'delete_pack'],
          },
          packId: { type: 'string', description: '主题包 ID（省略时自动取当前激活包）' },
          unitId: { type: 'string', description: '知识单元 ID' },
          weaknessId: { type: 'string', description: '盲区记录 ID（resolve_weakness 用）' },
          pack: {
            type: 'object',
            description: 'upsert_pack 时传入的主题包对象：{ id?, title, goal?, tags?, coachConfig?:{persona?,drillDepth?,rubric?,fillerWords?}, units?:[...] }',
          },
          units: {
            type: 'array',
            description: 'upsert_units 时传入的知识单元数组：[{ id?, title, summary?, keyPoints?:[], recommendedSim?, simPresetData? }]',
          },
          outcome: { type: 'string', enum: ['pass', 'partial', 'fail'], description: 'log_result 本轮演练结果' },
          missedPoints: { type: 'array', items: { type: 'string' }, description: '本轮漏掉或卡壳的关键要点列表' },
          note: { type: 'string', description: '简短复盘备注（可选）' },
          activate: { type: 'boolean', description: 'upsert_pack 时是否设为当前激活包（默认 true）' },
        },
        required: ['action'],
      },
      summary: (a) => `学习主题包 · ${str(a.action, 16)} ${str(a.packId || a.unitId, 18)}`.trim(),
      run: async (args): Promise<ToolOutput> => {
        const act = str(args.action, 24);
        const now = Date.now();
        if (act === 'list') {
          const [packs, activeId] = await Promise.all([loadStudyPacks(host.kv), loadActiveStudyPackId(host.kv)]);
          if (!packs.length) {
            return { text: '当前暂无学习主题包。你可以根据用户资料调用 study_pack(action="upsert_pack") 新建，或提醒用户在演播台「主题包」中导入 JSON。' };
          }
          const lines = packs.map((p) => {
            const st = computePackStats(p, now);
            return `- ${p.id === activeId ? '★ ' : ''}${p.title} (id=${p.id})：共 ${st.total} 单元（薄弱 ${st.weak} / 到期 ${st.due} / 已掌握 ${st.mastered}）`;
          });
          return { text: `【学习主题包列表】\n${lines.join('\n')}` };
        }
        if (act === 'get') {
          const [packs, activeId] = await Promise.all([loadStudyPacks(host.kv), loadActiveStudyPackId(host.kv)]);
          const pid = str(args.packId, 48) || activeId || packs[0]?.id;
          const p = packs.find((x) => x.id === pid);
          if (!p) throw new Error('未找到指定学习主题包');
          const ordered = pickPrioritizedUnits(p, now);
          const lines = ordered.map((u) => {
            const weaks = u.weakNotes.filter((w) => !w.resolved).map((w) => w.point);
            return `- [${u.status}] ${u.title} (unitId=${u.id}${u.recommendedSim ? `, sim=${u.recommendedSim}` : ''})${weaks.length ? ` | 未攻克盲区：${weaks.join('；')}` : ''}`;
          });
          return { text: `【${p.title}】目标：${p.goal || '无'}\n教练：追问${p.coachConfig.drillDepth}层 / 维度=${p.coachConfig.rubric.join('、')}\n${lines.join('\n')}` };
        }
        if (act === 'upsert_pack') {
          if (!args.pack || typeof args.pack !== 'object') throw new Error('upsert_pack 缺少 pack 对象');
          const saved = await upsertStudyPack(host.kv, args.pack, now);
          if (args.activate !== false) await saveActiveStudyPackId(host.kv, saved.id);
          host.onPacksUpdated?.();
          return { text: `已保存学习主题包「${saved.title}」（id=${saved.id}，共 ${saved.units.length} 个知识单元）并设为当前激活包。` };
        }
        if (act === 'upsert_units') {
          const activeId = await loadActiveStudyPackId(host.kv);
          const pid = str(args.packId, 48) || activeId || '';
          if (!pid) throw new Error('缺少 packId 且当前无激活主题包');
          if (!Array.isArray(args.units) || !args.units.length) throw new Error('units 必须为非空数组');
          const saved = await upsertStudyPackUnits(host.kv, pid, args.units, now);
          host.onPacksUpdated?.();
          return { text: `已向主题包「${saved.title}」更新/新增单元，当前共 ${saved.units.length} 个单元。` };
        }
        if (act === 'log_result') {
          const [packs, activeId] = await Promise.all([loadStudyPacks(host.kv), loadActiveStudyPackId(host.kv)]);
          const pid = str(args.packId, 48) || activeId || packs[0]?.id;
          const pack = packs.find((x) => x.id === pid);
          if (!pack) throw new Error('未找到目标学习主题包');
          const uid = str(args.unitId, 48) || pickPrioritizedUnits(pack, now)[0]?.id;
          if (!uid) throw new Error('主题包内暂无知识单元');
          const outcome = (str(args.outcome, 12) || 'partial') as StudyAttemptOutcome;
          if (outcome !== 'pass' && outcome !== 'partial' && outcome !== 'fail') {
            throw new Error('outcome 必须是 pass / partial / fail');
          }
          const missedPoints = Array.isArray(args.missedPoints) ? args.missedPoints.map((x) => String(x)) : [];
          const { pack: nextPack, unit } = recordUnitAttempt(pack, uid, {
            outcome,
            missedPoints,
            note: str(args.note, 220),
            now,
          });
          await saveStudyPacks(host.kv, [nextPack, ...packs.filter((x) => x.id !== nextPack.id)]);
          host.onPacksUpdated?.();
          return {
            text: `已记录「${unit.title}」本轮演练结果（${outcome}）：当前状态=${unit.status}，下次复习间隔=${unit.intervalDays}天，未攻克盲区=${unit.weakNotes.filter((w) => !w.resolved).length}项。`,
          };
        }
        if (act === 'resolve_weakness') {
          const [packs, activeId] = await Promise.all([loadStudyPacks(host.kv), loadActiveStudyPackId(host.kv)]);
          const pid = str(args.packId, 48) || activeId || '';
          const pack = packs.find((x) => x.id === pid);
          if (!pack) throw new Error('未找到学习主题包');
          const uid = str(args.unitId, 48);
          const wid = str(args.weaknessId, 48);
          if (!uid || !wid) throw new Error('resolve_weakness 需传入 unitId 与 weaknessId');
          const nextPack = resolveWeaknessInPack(pack, uid, wid, true, now);
          await saveStudyPacks(host.kv, [nextPack, ...packs.filter((x) => x.id !== nextPack.id)]);
          host.onPacksUpdated?.();
          return { text: '已标记该盲区为已攻克。' };
        }
        if (act === 'delete_pack') {
          const pid = str(args.packId, 48);
          if (!pid) throw new Error('缺少 packId');
          const ok = await deleteStudyPack(host.kv, pid);
          host.onPacksUpdated?.();
          return { text: ok ? `已删除主题包「${pid}」。` : `未找到主题包「${pid}」。` };
        }
        throw new Error(`不支持的主题包操作：${act}`);
      },
    },
  ];
}
