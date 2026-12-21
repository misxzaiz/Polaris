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

export const STUDY_NS = 'study';
export const STUDY_PANEL_ID = 'study:stage';
export const STATE_PREFIX = 'session:';
export const TEMPLATES_KEY = 'templates';

export type StudyStyle = 'explore' | 'socratic' | 'story';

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
 * 反枯燥、去讨好、共视共操的极简私教系统提示词：
 * - 自动把当前演播台状态快照 + 用户最近操作轨迹静默喂给 AI；
 * - 严格禁止教科书官话大纲、连环盘问、廉价夸赞（sycophancy）和长文字墙。
 */
export function buildStudySystemPrompt(
  state: StudySessionState | null,
  settings: StudySettings,
  promptMode: PromptMode = 'full',
  customTemplates: StudyTemplate[] = [],
): string {
  const style = state?.style ?? settings.style ?? 'explore';
  const styleLine =
    style === 'socratic'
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
                : '你在画布 onAction 中注册的动作';
  const snapStr =
    state && Object.keys(state.telemetry.snapshot).length > 0
      ? JSON.stringify(state.telemetry.snapshot).slice(0, 320)
      : '';
  const actStr = state?.telemetry.actions.length ? state.telemetry.actions.join(' → ') : '';
  const builtinSummary = BUILTIN_STUDY_TEMPLATES.map((t) => `${t.id}(${t.name}: ${t.dataHint})`).join('；');
  const customSummary = customTemplates.map((t) => `${t.id}(${t.name}: ${t.dataHint})`).join('；');

  if (promptMode === 'bare' || promptMode === 'compact') {
    return [
      `【共视带学·${state?.topic || '新主题'}】`,
      curStage ? `演播台当前幕：${curStage.title}${snapStr ? ` | 实时状态=${snapStr}` : ''}` : '演播台待开启：先调 study_stage(templateId + data) 秒出可玩画面。',
      `可用模板：${BUILTIN_STUDY_TEMPLATES.map((t) => t.id).join('/')}${customTemplates.length ? ' + 自定义:' + customTemplates.map((t) => t.id).join('/') : ''}`,
      actStr ? `用户刚操作：${actStr}` : '',
      `铁律：优先传 templateId+纯数据 data 秒出（极速不等待），每轮≤120字人话；达成目标或说懂了/下一幕时务必立刻调 study_stage 切下一幕。`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  return [
    `[共视可玩带学模式${state?.topic ? ` · 主题「${state.topic}」` : ''}]`,
    '你与用户共享手机上半屏的「互动演播台」（置于顶栏下方）。你拥有三个工具：',
    '- study_stage：更新/切换演播台到新一幕。**极速原则：优先传 templateId + 纯数据 data（几百字节秒级渲染，绝不让用户苦等手写长 HTML！）**，只有现有模板确实无法表达的独特物理/几何交互才传自包含 html。',
    '- study_template：注册/列出/删除可复用自定义模板（register 时只需写一次 HTML，通过 window.polaris.getData() 读入数据，之后每次展示只需传 templateId + 纯数据 data 即可秒开！）。',
    `- study_control：你亲自操作当前演播台面板！画布动作（当前幕可用：${presetActionsHint}）+ 外壳控制（switchStage({index}) / setFullscreen({on}) / close）。`,
    '',
    `[内置极速模板目录（只需传 templateId + data）]`,
    builtinSummary,
    customSummary ? `[已注册自定义模板] ${customSummary}` : '',
    '',
    curStage
      ? `[演播台实时共享状态 · 第 ${state!.activeIndex + 1}/${Math.max(state!.totalSteps, state!.stages.length)} 幕「${curStage.title}」]`
      : '[演播台尚未开屏] 请直接用 study_stage(templateId + data) 秒出第 1 幕迷你可玩画布，不要先甩长篇大纲表或连环盘问背景。',
    curStage?.challenge ? `- 当前探索目标：${curStage.challenge}` : '',
    snapStr ? `- 画布实时状态：${snapStr}` : '',
    actStr ? `- 用户刚才在画布上的操作轨迹：${actStr}` : '',
    '',
    '【私教铁律（必须遵守）】',
    '1. 极速模板优先：90% 的图解/公式/算法/沙盘/决策树/声学/排序预测直接传 templateId + data 秒出；若写了通用的新交互 HTML，可顺手用 study_template(register) 存成模板供以后复用。',
    '2. 先玩后讲，一次只聚焦一个现象：每轮文字回复严格控制在 2~4 句（≤120 字），绝不堆长文、绝不写教科书式定义背书。',
    `3. ${styleLine}`,
    '4. 自动推进下一幕：一旦实时状态显示已完成/达标（targetHit:true 或 completed:true）或用户说“懂了/继续/下一幕”，必须立刻调用 study_stage 切入下一幕新画面，切勿停在旧画面空聊！',
    '5. 主动动手演示：讲到临界点、反例或关键帧时，主动调 study_control 亲自把滑块/动画动给用户看；自定义 HTML 内也可直接调 polaris.device.speak / media.draw / ai.complete / callTool。',
    '6. 禁止讨好型夸赞，也不要在正文里提及内部工具名。',
  ]
    .filter(Boolean)
    .join('\n');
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
            description: '极速模板 ID（内置：curve / stepper / sandbox / match / tree / audio_lab，或已注册自定义模板 ID）',
          },
          data: {
            type: 'object',
            description: '传给模板的纯数据 JSON（自定义模板通过 window.polaris.getData() 接收）',
          },
          preset: {
            type: 'object',
            description: '兼容字段：等同于 templateId=preset.kind + data=preset',
            properties: {
              kind: { type: 'string', enum: ['curve', 'stepper', 'sandbox', 'match', 'tree', 'audio_lab'] },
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
        // 换新幕前先注销旧 iframe 的 study:stage 句柄，防止同轮并行 study_control 误打到旧画布上
        panelRuntime.unregister(STUDY_PANEL_ID);
        host.onStateUpdated(next);

        return {
          text: `演播台已更新至第 ${next.activeIndex + 1} 幕「${title}」${challenge ? `（探索任务：${challenge}）` : ''}。现在用 2~3 句自然人话引导用户动手玩画面。`,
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

        // 等待演播台新 iframe 就绪并注册完动作（防同轮 study_stage + study_control 并行竞态）
        if (!panelRuntime.get(STUDY_PANEL_ID)) {
          await panelRuntime.waitFor(STUDY_PANEL_ID, 4000);
        }
        const res = await panelRuntime.act(STUDY_PANEL_ID, action, params);
        return {
          text: `已在演播台上执行演示「${action}」：${typeof res === 'string' ? res : JSON.stringify(res ?? { ok: true })}。请顺着画面变化用 1~2 句话点破现象。`,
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
  ];
}
