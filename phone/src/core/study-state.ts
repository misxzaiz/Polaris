/**
 * 带学会话状态层（P3 首包拆分）：
 * 纯类型与 KV 读写（演播台会话状态、遥测、自定义模板注册表），零重运行时依赖。
 * controller 启动路径只 import 这里；提示词与工具层在 study.ts（模板引擎动态加载）。
 */
import type { StudyPresetSpec } from './study-presets.ts';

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
  const { isAnyBuiltinTemplateId } = await import('./panel-templates.ts');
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
