/**
 * 通用可配置学习主题包与盲区循环引擎（100% 领域无关，配置驱动，零写死）：
 * - 用户可导入外部 JSON 包、让 AI 从电脑目录/上传文档/聊天大纲生成，或手动维护；
 * - 支持任意主题、任意教练人设、追问深度与自定义评分维度（rubric）；
 * - 内置极简 SM-2 间隔重复与盲区台账（零假游戏化，仅保留「待复习 / 薄弱项 / 已掌握」3 个真实信号）；
 * - 增量导入同 ID 主题包时无损保留已有掌握度与未解决盲区。
 */
import type { StudyPresetKind } from './study-presets.ts';

export const STUDY_PACK_FORMAT = 'polaris-study-pack';
export const STUDY_PACK_VERSION = 1;
export const PACKS_KEY = 'packs';
export const ACTIVE_PACK_KEY = 'activePackId';

export type StudyUnitStatus = 'new' | 'learning' | 'weak' | 'mastered';
export type StudyAttemptOutcome = 'pass' | 'partial' | 'fail';

export interface StudyWeakness {
  id: string;
  at: number;
  point: string;
  detail?: string;
  resolved?: boolean;
}

export interface StudyUnit {
  id: string;
  title: string;
  summary: string;
  keyPoints: string[];
  /** 推荐默认使用的仿真/可视化原语 */
  recommendedSim?: StudyPresetKind;
  /** 可选：内置现成仿真关卡纯数据 JSON（存在时点击即可 0.1 秒秒开，无需等待 AI 生成） */
  simPresetData?: Record<string, unknown>;
  status: StudyUnitStatus;
  intervalDays: number;
  ease: number;
  nextReviewAt: number;
  attempts: number;
  streak: number;
  weakNotes: StudyWeakness[];
  updatedAt: number;
}

export interface StudyCoachConfig {
  /** 自定义导师/对手风格，如「严谨工程评审：重原理与边界，不客套」 */
  persona?: string;
  /** 追问深度：1=基础检验，2=追原理与取舍，3=追极端异常与兜底 */
  drillDepth: 1 | 2 | 3;
  /** 自定义评估维度 */
  rubric: string[];
  /** 表达体检关注的口头禅列表 */
  fillerWords?: string[];
}

export interface StudyPackSourceRef {
  kind: 'manual' | 'computer' | 'file' | 'json' | 'ai';
  path?: string;
  note?: string;
}

export interface StudyPack {
  id: string;
  title: string;
  goal: string;
  tags: string[];
  coachConfig: StudyCoachConfig;
  sourceRef?: StudyPackSourceRef;
  units: StudyUnit[];
  createdAt: number;
  updatedAt: number;
}

export interface StudyPackBundle {
  format: typeof STUDY_PACK_FORMAT;
  version: typeof STUDY_PACK_VERSION;
  pack: StudyPack;
}

export interface StudyPackStats {
  total: number;
  due: number;
  weak: number;
  mastered: number;
  unresolvedWeaknesses: number;
}

export interface StudyPackKv {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

const VALID_PRESETS = new Set<string>([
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
]);

const DAY_MS = 24 * 60 * 60 * 1000;

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function cleanStr(v: unknown, max = 200): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function cleanStrList(v: unknown, maxItems = 12, maxLen = 120): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => cleanStr(x, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

function normalizeUnit(raw: unknown, existing?: StudyUnit, now = Date.now()): StudyUnit | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const title = cleanStr(r.title, 80);
  if (!title) return null;
  const id = cleanStr(r.id, 48) || existing?.id || makeId('u');
  const rawSim = cleanStr(r.recommendedSim, 32).toLowerCase();
  const recommendedSim = VALID_PRESETS.has(rawSim)
    ? (rawSim as StudyPresetKind)
    : existing?.recommendedSim;
  const simPresetData =
    r.simPresetData && typeof r.simPresetData === 'object' && !Array.isArray(r.simPresetData)
      ? (r.simPresetData as Record<string, unknown>)
      : existing?.simPresetData;

  const validStatus = r.status === 'new' || r.status === 'learning' || r.status === 'weak' || r.status === 'mastered';
  const rawWeaks = Array.isArray(r.weakNotes)
    ? (r.weakNotes as unknown[])
        .map((w): StudyWeakness | null => {
          if (!w || typeof w !== 'object') return null;
          const wr = w as Record<string, unknown>;
          const point = cleanStr(wr.point, 160);
          if (!point) return null;
          return {
            id: cleanStr(wr.id, 40) || makeId('wk'),
            at: Number.isFinite(Number(wr.at)) ? Number(wr.at) : now,
            point,
            ...(cleanStr(wr.detail, 240) ? { detail: cleanStr(wr.detail, 240) } : {}),
            resolved: !!wr.resolved,
          };
        })
        .filter((x): x is StudyWeakness => x !== null)
    : [];

  // 合并已有盲区，防止重导入时覆盖用户历史进度
  const mergedWeaks = existing ? [...existing.weakNotes] : [];
  for (const w of rawWeaks) {
    if (!mergedWeaks.some((x) => x.point === w.point && !x.resolved)) {
      mergedWeaks.push(w);
    }
  }

  return {
    id,
    title,
    summary: cleanStr(r.summary, 320) || existing?.summary || '',
    keyPoints: cleanStrList(r.keyPoints, 12, 160).length
      ? cleanStrList(r.keyPoints, 12, 160)
      : existing?.keyPoints ?? [],
    ...(recommendedSim ? { recommendedSim } : {}),
    ...(simPresetData ? { simPresetData } : {}),
    status: existing ? existing.status : validStatus ? (r.status as StudyUnitStatus) : 'new',
    intervalDays: existing
      ? existing.intervalDays
      : Number.isFinite(Number(r.intervalDays)) && Number(r.intervalDays) >= 0
        ? Number(r.intervalDays)
        : 0,
    ease: existing
      ? existing.ease
      : Number.isFinite(Number(r.ease))
        ? Math.max(1.3, Math.min(3.0, Number(r.ease)))
        : 2.3,
    nextReviewAt: existing
      ? existing.nextReviewAt
      : Number.isFinite(Number(r.nextReviewAt))
        ? Number(r.nextReviewAt)
        : 0,
    attempts: existing ? existing.attempts : Number.isFinite(Number(r.attempts)) ? Math.max(0, Math.round(Number(r.attempts))) : 0,
    streak: existing ? existing.streak : Number.isFinite(Number(r.streak)) ? Math.max(0, Math.round(Number(r.streak))) : 0,
    weakNotes: mergedWeaks.slice(-20),
    updatedAt: now,
  };
}

export function normalizeStudyPack(raw: unknown, existing?: StudyPack, now = Date.now()): StudyPack {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('主题包数据必须是 JSON 对象');
  }
  const top = raw as Record<string, unknown>;
  const r =
    top.format === STUDY_PACK_FORMAT && top.pack && typeof top.pack === 'object'
      ? (top.pack as Record<string, unknown>)
      : top;

  const title = cleanStr(r.title, 60);
  if (!title) throw new Error('主题包缺少标题（title）');
  const id = cleanStr(r.id, 48) || existing?.id || makeId('pack');
  const goal = cleanStr(r.goal, 260) || existing?.goal || '';
  const tags = cleanStrList(r.tags, 8, 24);
  const cc = r.coachConfig && typeof r.coachConfig === 'object' ? (r.coachConfig as Record<string, unknown>) : {};
  const rawDepth = Number(cc.drillDepth);
  const drillDepth: 1 | 2 | 3 = rawDepth === 1 || rawDepth === 2 || rawDepth === 3
    ? rawDepth
    : existing?.coachConfig.drillDepth ?? 2;
  const rubric = cleanStrList(cc.rubric, 6, 40);
  const fillerWords = cleanStrList(cc.fillerWords, 12, 24);
  const coachConfig: StudyCoachConfig = {
    ...(cleanStr(cc.persona, 200) ? { persona: cleanStr(cc.persona, 200) } : existing?.coachConfig.persona ? { persona: existing.coachConfig.persona } : {}),
    drillDepth,
    rubric: rubric.length ? rubric : existing?.coachConfig.rubric?.length ? existing.coachConfig.rubric : ['核心原理', '边界与异常', '表达结构'],
    ...(fillerWords.length ? { fillerWords } : existing?.coachConfig.fillerWords ? { fillerWords: existing.coachConfig.fillerWords } : {}),
  };

  const existingById = new Map<string, StudyUnit>((existing?.units ?? []).map((u) => [u.id, u]));
  const rawUnits = Array.isArray(r.units) ? r.units : [];
  const nextUnits: StudyUnit[] = [];
  const seen = new Set<string>();
  for (const ru of rawUnits) {
    const rid = ru && typeof ru === 'object' ? cleanStr((ru as Record<string, unknown>).id, 48) : '';
    const u = normalizeUnit(ru, rid ? existingById.get(rid) : undefined, now);
    if (u && !seen.has(u.id)) {
      seen.add(u.id);
      nextUnits.push(u);
    }
  }
  // 增量保留旧包中未被移除的单元（仅当导入未显式传 units 或为增量场景）
  if (rawUnits.length === 0 && existing?.units.length) {
    nextUnits.push(...existing.units);
  }

  const src = r.sourceRef && typeof r.sourceRef === 'object' ? (r.sourceRef as Record<string, unknown>) : null;
  const validSrcKind = src && (src.kind === 'manual' || src.kind === 'computer' || src.kind === 'file' || src.kind === 'json' || src.kind === 'ai');
  const sourceRef: StudyPackSourceRef | undefined = validSrcKind
    ? {
        kind: src.kind as StudyPackSourceRef['kind'],
        ...(cleanStr(src.path, 200) ? { path: cleanStr(src.path, 200) } : {}),
        ...(cleanStr(src.note, 160) ? { note: cleanStr(src.note, 160) } : {}),
      }
    : existing?.sourceRef;

  return {
    id,
    title,
    goal,
    tags: tags.length ? tags : existing?.tags ?? [],
    coachConfig,
    ...(sourceRef ? { sourceRef } : {}),
    units: nextUnits.slice(0, 80),
    createdAt: existing?.createdAt ?? (Number.isFinite(Number(r.createdAt)) ? Number(r.createdAt) : now),
    updatedAt: now,
  };
}

export async function loadStudyPacks(kv: StudyPackKv): Promise<StudyPack[]> {
  const raw = await kv.get(PACKS_KEY);
  return Array.isArray(raw) ? (raw as StudyPack[]) : [];
}

export async function saveStudyPacks(kv: StudyPackKv, packs: StudyPack[]): Promise<void> {
  await kv.set(PACKS_KEY, packs.slice(0, 30));
}

export async function loadActiveStudyPackId(kv: StudyPackKv): Promise<string | null> {
  const raw = await kv.get(ACTIVE_PACK_KEY);
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

export async function saveActiveStudyPackId(kv: StudyPackKv, packId: string | null): Promise<void> {
  await kv.set(ACTIVE_PACK_KEY, packId ?? '');
}

export async function upsertStudyPack(kv: StudyPackKv, rawPack: unknown, now = Date.now()): Promise<StudyPack> {
  const list = await loadStudyPacks(kv);
  const rawObj = rawPack && typeof rawPack === 'object' ? (rawPack as Record<string, unknown>) : {};
  const inner = rawObj.format === STUDY_PACK_FORMAT && rawObj.pack && typeof rawObj.pack === 'object'
    ? (rawObj.pack as Record<string, unknown>)
    : rawObj;
  const candidateId = cleanStr(inner.id, 48);
  const existing = candidateId ? list.find((p) => p.id === candidateId) : undefined;
  const normalized = normalizeStudyPack(rawPack, existing, now);
  const next = [normalized, ...list.filter((p) => p.id !== normalized.id)];
  await saveStudyPacks(kv, next);
  return normalized;
}

export async function upsertStudyPackUnits(
  kv: StudyPackKv,
  packId: string,
  rawUnits: unknown[],
  now = Date.now(),
): Promise<StudyPack> {
  const list = await loadStudyPacks(kv);
  const pack = list.find((p) => p.id === packId);
  if (!pack) throw new Error(`找不到主题包：${packId}`);
  const byId = new Map<string, StudyUnit>(pack.units.map((u) => [u.id, u]));
  const merged = [...pack.units];
  for (const ru of rawUnits) {
    const rid = ru && typeof ru === 'object' ? cleanStr((ru as Record<string, unknown>).id, 48) : '';
    const existing = rid ? byId.get(rid) : undefined;
    const u = normalizeUnit(ru, existing, now);
    if (!u) continue;
    const idx = merged.findIndex((x) => x.id === u.id);
    if (idx >= 0) merged[idx] = u;
    else merged.push(u);
    byId.set(u.id, u);
  }
  const updated: StudyPack = { ...pack, units: merged.slice(0, 80), updatedAt: now };
  await saveStudyPacks(kv, [updated, ...list.filter((p) => p.id !== packId)]);
  return updated;
}

export async function deleteStudyPack(kv: StudyPackKv, packId: string): Promise<boolean> {
  const list = await loadStudyPacks(kv);
  const next = list.filter((p) => p.id !== packId);
  if (next.length === list.length) return false;
  await saveStudyPacks(kv, next);
  const active = await loadActiveStudyPackId(kv);
  if (active === packId) {
    await saveActiveStudyPackId(kv, next[0]?.id ?? null);
  }
  return true;
}

/** 极简 SM-2 间隔重复 + 盲区沉淀 */
export function recordUnitAttempt(
  pack: StudyPack,
  unitId: string,
  input: { outcome: StudyAttemptOutcome; missedPoints?: string[]; note?: string; now?: number },
): { pack: StudyPack; unit: StudyUnit } {
  const now = input.now ?? Date.now();
  const idx = pack.units.findIndex((u) => u.id === unitId);
  if (idx < 0) throw new Error(`主题包「${pack.title}」中找不到知识单元：${unitId}`);
  const prev = pack.units[idx];
  const missed = cleanStrList(input.missedPoints, 8, 160);
  const detail = cleanStr(input.note, 220) || undefined;

  let intervalDays = prev.intervalDays;
  let ease = prev.ease;
  let streak = prev.streak;
  let status: StudyUnitStatus = prev.status;

  if (input.outcome === 'fail') {
    streak = 0;
    intervalDays = 1;
    ease = Math.max(1.3, Number((ease - 0.2).toFixed(2)));
    status = 'weak';
  } else if (input.outcome === 'partial') {
    streak = Math.max(0, streak);
    intervalDays = prev.intervalDays <= 1 ? 2 : Math.max(2, Math.round(prev.intervalDays * 1.2));
    ease = Math.max(1.3, Number((ease - 0.05).toFixed(2)));
    status = missed.length > 0 ? 'weak' : 'learning';
  } else {
    streak = prev.streak + 1;
    intervalDays = prev.intervalDays === 0 ? 1 : prev.intervalDays === 1 ? 3 : Math.min(30, Math.round(prev.intervalDays * ease));
    ease = Math.min(2.8, Number((ease + 0.1).toFixed(2)));
    status = streak >= 2 ? 'mastered' : 'learning';
  }

  const nextWeaks = [...prev.weakNotes];
  for (const pt of missed) {
    const dup = nextWeaks.find((w) => w.point === pt && !w.resolved);
    if (dup) {
      dup.at = now;
      if (detail) dup.detail = detail;
    } else {
      nextWeaks.push({ id: makeId('wk'), at: now, point: pt, ...(detail ? { detail } : {}), resolved: false });
    }
  }
  // 连续过关且本次无漏点时自动标记历史盲区已攻克
  if (input.outcome === 'pass' && missed.length === 0 && streak >= 2) {
    for (const w of nextWeaks) w.resolved = true;
  }

  const unit: StudyUnit = {
    ...prev,
    status,
    intervalDays,
    ease,
    nextReviewAt: now + intervalDays * DAY_MS,
    attempts: prev.attempts + 1,
    streak,
    weakNotes: nextWeaks.slice(-20),
    updatedAt: now,
  };
  const units = [...pack.units];
  units[idx] = unit;
  return { pack: { ...pack, units, updatedAt: now }, unit };
}

export function resolveWeaknessInPack(pack: StudyPack, unitId: string, weaknessId: string, resolved = true, now = Date.now()): StudyPack {
  const units = pack.units.map((u) => {
    if (u.id !== unitId) return u;
    const weakNotes = u.weakNotes.map((w) => (w.id === weaknessId ? { ...w, resolved } : w));
    const hasOpenWeak = weakNotes.some((w) => !w.resolved);
    const status: StudyUnitStatus = !hasOpenWeak && u.status === 'weak' ? 'learning' : u.status;
    return { ...u, weakNotes, status, updatedAt: now };
  });
  return { ...pack, units, updatedAt: now };
}

export function computePackStats(pack: StudyPack, now = Date.now()): StudyPackStats {
  let due = 0;
  let weak = 0;
  let mastered = 0;
  let unresolvedWeaknesses = 0;
  for (const u of pack.units) {
    if (u.status === 'weak') weak++;
    if (u.status === 'mastered') mastered++;
    if (u.nextReviewAt > 0 && u.nextReviewAt <= now && u.status !== 'mastered') due++;
    else if (u.nextReviewAt > 0 && u.nextReviewAt <= now && u.status === 'mastered') due++;
    unresolvedWeaknesses += u.weakNotes.filter((w) => !w.resolved).length;
  }
  return { total: pack.units.length, due, weak, mastered, unresolvedWeaknesses };
}

/** 按学习优先级排序：薄弱项 > 到期复习 > 学习中 > 新内容 > 已掌握 */
export function pickPrioritizedUnits(pack: StudyPack, now = Date.now()): StudyUnit[] {
  const rank = (u: StudyUnit): number => {
    if (u.status === 'weak') return 0;
    if (u.nextReviewAt > 0 && u.nextReviewAt <= now) return 1;
    if (u.status === 'learning') return 2;
    if (u.status === 'new') return 3;
    return 4;
  };
  return [...pack.units].sort((a, b) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return (a.nextReviewAt || 0) - (b.nextReviewAt || 0);
  });
}

export function exportStudyPackBundle(pack: StudyPack): StudyPackBundle {
  return {
    format: STUDY_PACK_FORMAT,
    version: STUDY_PACK_VERSION,
    pack,
  };
}

export function parseStudyPackJson(rawText: string): unknown {
  const text = rawText.trim();
  if (!text) throw new Error('导入内容为空');
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`JSON 格式错误：${e instanceof Error ? e.message : String(e)}`);
  }
}

export function buildStudyPackPromptContext(pack: StudyPack | null, activeUnitId?: string | null, now = Date.now()): string {
  if (!pack) return '';
  const stats = computePackStats(pack, now);
  const unit = (activeUnitId ? pack.units.find((u) => u.id === activeUnitId) : null) ?? pickPrioritizedUnits(pack, now)[0] ?? null;
  const openWeaks = unit ? unit.weakNotes.filter((w) => !w.resolved).map((w) => w.point) : [];
  const lines = [
    `[当前激活学习主题包 · 「${pack.title}」(id=${pack.id})]`,
    pack.goal ? `- 阶段目标：${pack.goal}` : '',
    `- 进度概览：共 ${stats.total} 个单元（薄弱 ${stats.weak} / 到期 ${stats.due} / 已掌握 ${stats.mastered}）`,
    `- 教练配置：追问深度=${pack.coachConfig.drillDepth} 层 | 评分维度=${pack.coachConfig.rubric.join(' / ')}${pack.coachConfig.persona ? ` | 风格=${pack.coachConfig.persona}` : ''}`,
    pack.coachConfig.fillerWords?.length ? `- 表达需留意口头禅：${pack.coachConfig.fillerWords.join('、')}` : '',
    unit
      ? `- 当前聚焦单元：「${unit.title}」(unitId=${unit.id}, 状态=${unit.status})${unit.summary ? ` — ${unit.summary}` : ''}`
      : '',
    unit?.keyPoints.length ? `- 核对要点：${unit.keyPoints.join('；')}` : '',
    openWeaks.length ? `- 历史未攻克盲区（本轮优先针对性检验）：${openWeaks.join('；')}` : '',
    `- 闭环要求：每完成一轮仿真压测、现场排障或对戏复盘，主动调用 study_pack(action="log_result", packId="${pack.id}", unitId="${unit?.id ?? ''}", outcome, missedPoints, note) 沉淀结果与盲区。`,
  ];
  return lines.filter(Boolean).join('\n');
}
