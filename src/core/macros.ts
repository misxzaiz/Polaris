/**
 * 高频流程技能宏引擎（Macro Recorder & Deterministic Replay, v3.8）：
 * - 零 DOM 依赖，既供 AI 工具 `action_macro` 调用，也供面板可视化管理与一键秒级回放；
 * - 支持自动从当前会话成功执行过的 `browser_open` / `browser_act` / `phone_share_launch` / `phone_automate`
 *   工具轨迹中抽取确定性动作序列（自动剔除纯观察步骤与高敏支付词条）；
 * - 回放时跳过逐帧大模型推理，直接高速按序执行；遇页面变化或失败步骤立即停下并回报失败点，无缝交回 AI 接管。
 */
import type { ToolDef, ToolOutput } from './loop.ts';
import type { ToolTrace } from './types.ts';
import { isSensitivePhoneAutomate } from './phone-control.ts';

export const MACROS_NS = 'action-macros';
export const MACROS_KEY = 'list_v1';

export type MacroTarget = 'browser' | 'phone' | 'mixed';

export interface MacroStep {
  tool: 'browser_open' | 'browser_act' | 'phone_share_launch' | 'phone_automate';
  args: Record<string, unknown>;
  /** 可选：该步执行后的停顿毫秒数（默认 160ms） */
  delayMs?: number;
  note?: string;
}

export interface ActionMacro {
  id: string;
  name: string;
  description?: string;
  target: MacroTarget;
  steps: MacroStep[];
  createdAt: number;
  updatedAt: number;
  runCount: number;
  lastRunAt?: number;
  lastOk?: boolean;
}

export interface MacroKv {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

const READONLY_BROWSER_ACTS = new Set(['find', 'extract', 'tabs']);
const READONLY_PHONE_ACTS = new Set(['status', 'tree', 'screenshot', 'handoff', 'nfc_last', 'vd_status', 'vd_screenshot']);
const REPLAYABLE_TOOLS = new Set(['browser_open', 'browser_act', 'phone_share_launch', 'phone_automate']);

function cleanId(raw?: string): string {
  const s = (raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return s || `macro_${Date.now().toString(36)}`;
}

export function inferMacroTarget(steps: MacroStep[]): MacroTarget {
  let hasBrowser = false;
  let hasPhone = false;
  for (const s of steps) {
    if (s.tool === 'browser_open' || s.tool === 'browser_act') hasBrowser = true;
    else hasPhone = true;
  }
  if (hasBrowser && hasPhone) return 'mixed';
  return hasBrowser ? 'browser' : 'phone';
}

/** 从一段历史 ToolTrace 中提取可确定性回放的高频动作序列 */
export function extractMacroStepsFromTraces(traces: ToolTrace[]): MacroStep[] {
  const out: MacroStep[] = [];
  for (const t of traces) {
    if (t.status !== 'done') continue;
    if (!REPLAYABLE_TOOLS.has(t.name)) continue;
    const args = t.args && typeof t.args === 'object' ? { ...t.args } : {};

    if (t.name === 'browser_act') {
      const act = String(args.action ?? '').trim();
      if (!act || READONLY_BROWSER_ACTS.has(act)) continue;
      out.push({ tool: 'browser_act', args, note: `浏览器 ${act}` });
      continue;
    }
    if (t.name === 'browser_open') {
      if (!args.url && !args.bvid) continue;
      out.push({ tool: 'browser_open', args, note: `打开 ${String(args.title || args.bvid || args.url).slice(0, 30)}` });
      continue;
    }
    if (t.name === 'phone_share_launch') {
      if (args.action !== 'app_launch') continue;
      out.push({ tool: 'phone_share_launch', args, note: `启动 ${String(args.query || '')}` });
      continue;
    }
    if (t.name === 'phone_automate') {
      const act = String(args.action ?? '').trim();
      if (!act || READONLY_PHONE_ACTS.has(act)) continue;
      // 跳过高敏支付/转账/删除动作，避免宏回放误操作资金或破坏性操作
      if (isSensitivePhoneAutomate(args)) continue;
      out.push({ tool: 'phone_automate', args, note: `手机 ${act}` });
    }
  }
  return out.slice(0, 24);
}

export function normalizeMacroSteps(raw: unknown): MacroStep[] {
  if (!Array.isArray(raw)) return [];
  const out: MacroStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const tool = String(o.tool ?? '').trim();
    if (!REPLAYABLE_TOOLS.has(tool)) continue;
    const args = o.args && typeof o.args === 'object' ? { ...(o.args as Record<string, unknown>) } : {};
    if (tool === 'phone_automate' && isSensitivePhoneAutomate(args)) continue;
    const delayMs = typeof o.delayMs === 'number' && Number.isFinite(o.delayMs)
      ? Math.max(0, Math.min(5000, Math.round(o.delayMs)))
      : undefined;
    out.push({
      tool: tool as MacroStep['tool'],
      args,
      ...(delayMs !== undefined ? { delayMs } : {}),
      ...(typeof o.note === 'string' && o.note.trim() ? { note: o.note.trim().slice(0, 60) } : {}),
    });
    if (out.length >= 24) break;
  }
  return out;
}

export async function loadMacros(kv: MacroKv): Promise<ActionMacro[]> {
  const raw = await kv.get(MACROS_KEY);
  if (!Array.isArray(raw)) return [];
  return (raw as ActionMacro[]).filter((m) => m && typeof m.id === 'string' && typeof m.name === 'string' && Array.isArray(m.steps));
}

export async function saveMacros(kv: MacroKv, list: ActionMacro[]): Promise<void> {
  await kv.set(MACROS_KEY, list.slice(0, 60));
}

export async function upsertMacro(
  kv: MacroKv,
  input: { id?: string; name: string; description?: string; steps: MacroStep[] },
): Promise<ActionMacro> {
  const name = input.name.trim().slice(0, 48);
  if (!name) throw new Error('技能宏名称不能为空');
  const steps = normalizeMacroSteps(input.steps);
  if (steps.length === 0) throw new Error('没有可保存的有效操作步骤（纯查询与高敏支付步会自动过滤）');

  const list = await loadMacros(kv);
  const now = Date.now();
  const id = input.id ? cleanId(input.id) : cleanId(name);
  const existingIdx = list.findIndex((m) => m.id === id || m.name === name);
  const prev = existingIdx >= 0 ? list[existingIdx] : null;
  const saved: ActionMacro = {
    id: prev?.id ?? id,
    name,
    ...(input.description?.trim() ? { description: input.description.trim().slice(0, 120) } : prev?.description ? { description: prev.description } : {}),
    target: inferMacroTarget(steps),
    steps,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
    runCount: prev?.runCount ?? 0,
    ...(prev?.lastRunAt ? { lastRunAt: prev.lastRunAt } : {}),
    ...(prev?.lastOk !== undefined ? { lastOk: prev.lastOk } : {}),
  };
  const next = existingIdx >= 0 ? list.map((m, i) => (i === existingIdx ? saved : m)) : [saved, ...list];
  await saveMacros(kv, next);
  return saved;
}

export async function deleteMacro(kv: MacroKv, idOrName: string): Promise<boolean> {
  const key = idOrName.trim().toLowerCase();
  if (!key) return false;
  const list = await loadMacros(kv);
  const next = list.filter((m) => m.id.toLowerCase() !== key && m.name.toLowerCase() !== key);
  if (next.length === list.length) return false;
  await saveMacros(kv, next);
  return true;
}

export interface MacroReplayResult {
  ok: boolean;
  macroId: string;
  macroName: string;
  executed: number;
  total: number;
  durationMs: number;
  failedStep?: number;
  error?: string;
  lastOutput?: string;
  stepOutputs: Array<{ step: number; tool: string; ok: boolean; output: string }>;
}

/** 确定性高速回放宏（零逐帧 LLM 推理），遇异常立即停止并报告精确失败步供 AI 接管 */
export async function replayMacro(
  macro: ActionMacro,
  executeTool: (toolName: string, args: Record<string, unknown>) => Promise<string | ToolOutput>,
  opts?: {
    signal?: AbortSignal;
    defaultDelayMs?: number;
    onProgress?: (stepIndex: number, total: number, step: MacroStep) => void;
  },
): Promise<MacroReplayResult> {
  const t0 = Date.now();
  const total = macro.steps.length;
  const stepOutputs: MacroReplayResult['stepOutputs'] = [];
  const defaultDelay = opts?.defaultDelayMs ?? 150;

  for (let i = 0; i < total; i++) {
    if (opts?.signal?.aborted) {
      return {
        ok: false,
        macroId: macro.id,
        macroName: macro.name,
        executed: i,
        total,
        durationMs: Math.max(1, Date.now() - t0),
        failedStep: i + 1,
        error: '回放已被用户中止',
        stepOutputs,
      };
    }
    const step = macro.steps[i];
    opts?.onProgress?.(i + 1, total, step);
    try {
      const raw = await executeTool(step.tool, step.args);
      const text = typeof raw === 'string' ? raw : raw.text;
      stepOutputs.push({ step: i + 1, tool: step.tool, ok: true, output: text.slice(0, 320) });
      const wait = step.delayMs ?? defaultDelay;
      if (wait > 0 && i + 1 < total) {
        await new Promise((r) => setTimeout(r, wait));
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      stepOutputs.push({ step: i + 1, tool: step.tool, ok: false, output: msg.slice(0, 320) });
      return {
        ok: false,
        macroId: macro.id,
        macroName: macro.name,
        executed: i,
        total,
        durationMs: Math.max(1, Date.now() - t0),
        failedStep: i + 1,
        error: msg,
        lastOutput: stepOutputs[stepOutputs.length - 1]?.output,
        stepOutputs,
      };
    }
  }

  return {
    ok: true,
    macroId: macro.id,
    macroName: macro.name,
    executed: total,
    total,
    durationMs: Math.max(1, Date.now() - t0),
    lastOutput: stepOutputs[stepOutputs.length - 1]?.output,
    stepOutputs,
  };
}

export interface MacroToolHost {
  kv: MacroKv;
  getRecentTraces: () => ToolTrace[];
  executeTool: (toolName: string, args: Record<string, unknown>) => Promise<string | ToolOutput>;
  onMacrosChanged?: () => void;
  onReplayProgress?: (macroName: string, step: number, total: number, note: string) => void;
}

const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function buildMacroTools(host: MacroToolHost): ToolDef[] {
  return [
    {
      name: 'action_macro',
      capability: 'phone_control',
      label: '高频技能宏录制与秒级回放',
      description:
        '把已跑通的浏览器或手机多步操作保存为可复用技能宏，重复任务跳过大模型逐帧推理直接秒级回放：list(列出已保存宏)、record_from_last(自动从本会话最近成功的浏览器/手机工具轨迹提取并保存为宏)、save(显式传入 steps 保存宏)、run(按 id 或名称秒级回放，遇页面变化失败时会返回精确失败步交回你接管)、delete(删除宏)。',
      mutating: true,
      risk: 'safe-write',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'record_from_last', 'save', 'run', 'delete'] },
          id: { type: 'string', description: '宏 ID（可选，run/delete 可传 id 或 name）' },
          name: { type: 'string', description: '宏名称（如 每日刷GitHub趋势 / 打开高德回家）' },
          description: { type: 'string', description: '简短说明' },
          delayMs: { type: 'number', description: 'run 回放默认步间停顿毫秒（默认 150）' },
          steps: {
            type: 'array',
            description: 'save 时显式提供的步骤数组：[{ tool: "browser_open"|"browser_act"|"phone_share_launch"|"phone_automate", args: {...}, delayMs? }]',
            items: { type: 'object' },
          },
        },
        required: ['action'],
      },
      summary: (a) => `技能宏 · ${str(a.action, 18)} ${str(a.name || a.id, 24)}`.trim(),
      run: async (args, ctx): Promise<ToolOutput> => {
        const act = str(args.action, 20);
        if (act === 'list') {
          const list = await loadMacros(host.kv);
          if (!list.length) return { text: '暂未保存任何技能宏。完成一次浏览器或手机多步操作后，可调用 record_from_last 一键存成宏。' };
          return {
            text:
              `已保存 ${list.length} 个高频技能宏：\n` +
              list
                .map(
                  (m, i) =>
                    `${i + 1}. 「${m.name}」(id=${m.id} · ${m.target} · ${m.steps.length}步 · 已跑 ${m.runCount} 次${m.lastOk === false ? ' · 上次失败' : ''})${m.description ? ` — ${m.description}` : ''}`,
                )
                .join('\n'),
          };
        }
        if (act === 'record_from_last') {
          const name = str(args.name, 48);
          if (!name) throw new Error('record_from_last 需要提供宏名称 name');
          const steps = extractMacroStepsFromTraces(host.getRecentTraces());
          if (!steps.length) {
            throw new Error('最近会话里没有可录制的成功浏览器或手机操作步骤（请先实际跑通一次流程）');
          }
          const saved = await upsertMacro(host.kv, { name, description: str(args.description, 120), steps });
          host.onMacrosChanged?.();
          return {
            text: `已将最近 ${saved.steps.length} 步成功操作保存为技能宏「${saved.name}」(id=${saved.id}，类型=${saved.target})，以后可直接 action_macro(action="run", name="${saved.name}") 秒级回放。`,
          };
        }
        if (act === 'save') {
          const saved = await upsertMacro(host.kv, {
            id: str(args.id, 40) || undefined,
            name: str(args.name, 48),
            description: str(args.description, 120),
            steps: normalizeMacroSteps(args.steps),
          });
          host.onMacrosChanged?.();
          return { text: `已保存技能宏「${saved.name}」(id=${saved.id}，共 ${saved.steps.length} 步)。` };
        }
        if (act === 'delete') {
          const target = str(args.id || args.name, 48);
          const ok = await deleteMacro(host.kv, target);
          if (ok) host.onMacrosChanged?.();
          return { text: ok ? `已删除技能宏「${target}」。` : `未找到技能宏「${target}」。` };
        }
        if (act === 'run') {
          const target = str(args.id || args.name, 48).toLowerCase();
          if (!target) throw new Error('run 需要指定宏 id 或 name');
          const list = await loadMacros(host.kv);
          const macro = list.find((m) => m.id.toLowerCase() === target || m.name.toLowerCase() === target);
          if (!macro) throw new Error(`未找到名为「${target}」的技能宏`);
          const delayMs = typeof args.delayMs === 'number' && Number.isFinite(args.delayMs) ? Math.max(0, Math.min(3000, args.delayMs)) : 150;
          const res = await replayMacro(macro, host.executeTool, {
            signal: ctx?.signal,
            defaultDelayMs: delayMs,
            onProgress: (step, total, st) => host.onReplayProgress?.(macro.name, step, total, st.note || st.tool),
          });
          const updated = list.map((m) =>
            m.id === macro.id ? { ...m, runCount: m.runCount + 1, lastRunAt: Date.now(), lastOk: res.ok } : m,
          );
          await saveMacros(host.kv, updated);
          host.onMacrosChanged?.();
          if (res.ok) {
            return {
              text: `技能宏「${macro.name}」高速回放完成（共 ${res.executed}/${res.total} 步，耗时 ${(res.durationMs / 1000).toFixed(1)}s）。\n末步结果：\n${res.lastOutput || '完成'}`,
            };
          }
          return {
            text: `技能宏「${macro.name}」在第 ${res.failedStep}/${res.total} 步中断（已完成 ${res.executed} 步，耗时 ${(res.durationMs / 1000).toFixed(1)}s）：${res.error || '未知原因'}。界面可能已变化，请观察当前页面/屏幕后由你接管完成后续步骤。`,
          };
        }
        throw new Error(`不支持的技能宏动作：${act}`);
      },
    },
  ];
}
