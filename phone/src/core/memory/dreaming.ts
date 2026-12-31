/**
 * Dreaming 后台记忆整合引擎（静默反思 + 双时态冲突消解 + 画像总览编译）。
 *
 * 借鉴 Letta Dreaming + LangMem Background Formation + Zep 双时态失效，并严格适配手机端约束：
 * - 辅助 JSON 调用统一 maxTokens >= 2048（编译 4096）+ thinking='off'，防止思考模型截断 JSON；
 * - 严格 JSON 容错解析（自动剥离 markdown 围栏并抽取首尾数组/对象）；
 * - 增量编译与脏标记分离：summaryDirty=true 时强制全量重编活跃条目，根治 lite 的编辑/删除滞留 bug；
 * - 所有后台调用把 usage 回调给上层 token-ledger，开销完全透明。
 */
import { newId } from '../sessions.ts';
import type { UsageRecord } from '../types.ts';
import {
  GLOBAL_MEMORY_SCOPE,
  SUMMARY_MAX_CHARS,
  type MemoryConfig,
  type MemoryConflict,
  type MemoryKind,
} from './types.ts';
import type { MemoryStore } from './store.ts';
import { isItemLive } from './retrieval.ts';

export type DreamCompleteFn = (req: {
  system: string;
  user: string;
  maxTokens: number;
  tag: 'memory-reflect' | 'memory-compile';
}) => Promise<{ text: string; usage?: UsageRecord }>;

const COMPILE_MIN_PENDING = 5;
const COMPILE_MIN_PENDING_CHARS = 600;
const COMPILE_COOLDOWN_MS = 30_000;

const REFLECT_SYSTEM =
  '你是私人手机 AI 助手的后台记忆反思器。给定用户与助手的一段对话和已有记忆清单，判断是否存在值得长期记住的新信息（用户身份背景、明确行为规则/要求、习惯偏好、重要事实、近期持续进行中的项目/事件）或对旧记忆的更新/推翻。\n' +
  '只输出严格 JSON 数组（不要任何解释或代码块围栏），最多 3 条。每项为以下三种动作之一：\n' +
  '1) {"action":"save","text":"简洁原子陈述","kind":"rule|profile|preference|fact|episode","pinned":false,"reason":"一句话理由"}\n' +
  '2) {"action":"supersede","oldId":"已有记忆id","text":"更新后的最新事实","kind":"rule|profile|preference|fact|episode","reason":"旧事实已过时或被用户推翻"}\n' +
  '3) {"action":"forget","id":"已有记忆id","reason":"用户明确要求遗忘"}\n' +
  '规则：\n' +
  '- 用户明确强调"以后都要/别再/永远"等行为要求设 kind:"rule", pinned:true；\n' +
  '- 一次性闲聊、寒暄、代码报错细节、已经结束的普通问答不要记，无值得记的直接输出 []；\n' +
  '- 与现有记忆重复的不要再 save；如果新事实推翻旧记忆（如搬家、换设备、改习惯）优先用 supersede 而不是同时留两条。';

const COMPILE_SYSTEM =
  '你在维护一个手机 AI 助手的长期记忆总览文档。请将原始记忆条目汇编为结构化中文用户画像，供后续对话注入。\n' +
  '要求：\n' +
  '1) 固定五节：【身份背景】【行为规则与要求】【习惯偏好】【进行中的事】【其他】；空节可省略；\n' +
  '2) 「行为规则与要求」逐条完整保留用户原意；金额、日期、版本号、地址、型号等关键数字原样保留；\n' +
  '3) 合并语义重复条目，剔除已结束的一次性琐事；\n' +
  '4) 若发现两条活跃记忆互相矛盾，在文末单独输出一行标记 `CONFLICTS_JSON:` 后紧跟 JSON 数组 `[{"aId":"...","bId":"...","note":"矛盾点"}]`；无矛盾则不输出该行；\n' +
  `5) 正文简洁凝练，不超过 ${SUMMARY_MAX_CHARS - 200} 字，直接输出文档正文，不要代码块围栏或开场白。`;

/** 容错提取模型输出中的 JSON 数组 */
export function parseJsonArrayLoose(raw: string): unknown[] {
  const s = String(raw ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  if (!s) return [];
  try {
    const parsed = JSON.parse(s);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    const start = s.indexOf('[');
    const end = s.lastIndexOf(']');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(s.slice(start, end + 1));
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [];
  }
}

const VALID_KINDS = new Set<MemoryKind>(['rule', 'profile', 'preference', 'fact', 'episode']);

function normalizeKind(raw: unknown): MemoryKind {
  const s = String(raw ?? '').trim().toLowerCase() as MemoryKind;
  return VALID_KINDS.has(s) ? s : 'fact';
}

export interface ReflectInput {
  userText: string;
  assistantText: string;
  scope?: string;
  sessionId?: string;
  /** 压缩前抢救反思可跳过冷却限制 */
  force?: boolean;
  /** 可选自定义对话片段（如 pre-compact 传入整段被压缩对话） */
  transcript?: string;
}

export interface ReflectOutcome {
  ran: boolean;
  skippedReason?: string;
  addedIds: string[];
  supersededIds: Array<{ oldId: string; newId: string }>;
  forgottenIds: string[];
  error?: string;
}

export interface CompileOutcome {
  ran: boolean;
  skippedReason?: string;
  chars?: number;
  conflictsFound?: number;
  error?: string;
}

export class MemoryDreamer {
  private reflecting = new Set<string>();
  private compiling = new Set<string>();
  private store: MemoryStore;
  private getConfig: () => MemoryConfig;
  private complete: DreamCompleteFn;
  private onUsage?: (usage: UsageRecord) => void;

  constructor(opts: {
    store: MemoryStore;
    getConfig: () => MemoryConfig;
    complete: DreamCompleteFn;
    onUsage?: (usage: UsageRecord) => void;
  }) {
    this.store = opts.store;
    this.getConfig = opts.getConfig;
    this.complete = opts.complete;
    this.onUsage = opts.onUsage;
  }

  /** 对话结束或压缩前的静默反思提取 */
  async reflect(input: ReflectInput): Promise<ReflectOutcome> {
    const scope = input.scope || GLOBAL_MEMORY_SCOPE;
    const cfg = this.getConfig();
    const empty: ReflectOutcome = { ran: false, addedIds: [], supersededIds: [], forgottenIds: [] };

    if (!cfg.enabled || !cfg.reflectOn) {
      return { ...empty, skippedReason: 'disabled' };
    }
    if (this.reflecting.has(scope)) {
      return { ...empty, skippedReason: 'busy' };
    }
    const now = Date.now();
    const meta = this.store.getMeta(scope);
    if (!input.force && now - meta.lastReflectAt < cfg.reflectCooldownSec * 1000) {
      return { ...empty, skippedReason: 'cooldown' };
    }

    const userText = input.userText.trim();
    const assistantText = input.assistantText.trim();
    const hasTranscript = Boolean(input.transcript?.trim());
    if (!hasTranscript && (userText.length < 8 || assistantText.length < 4)) {
      return { ...empty, skippedReason: 'too-short' };
    }

    this.reflecting.add(scope);
    try {
      const snap = this.store.getSnapshot();
      const existing = snap.items
        .filter((it) => it.scope === scope && isItemLive(it, now))
        .slice(0, 40)
        .map((it) => `[${it.id}] (${it.kind}${it.pinned ? ',置顶' : ''}) ${it.text.slice(0, 120)}`)
        .join('\n');

      const dialogue = hasTranscript
        ? input.transcript!.slice(0, 3200)
        : `用户：${userText.slice(0, 1000)}\n助手：${assistantText.slice(0, 1000)}`;

      const prompt = `<已有记忆>\n${existing || '（暂无）'}\n</已有记忆>\n\n<最新对话>\n${dialogue}\n</最新对话>`;
      const res = await this.complete({
        system: REFLECT_SYSTEM,
        user: prompt,
        maxTokens: 2048,
        tag: 'memory-reflect',
      });
      if (res.usage) this.onUsage?.(res.usage);

      const ops = parseJsonArrayLoose(res.text).slice(0, 3);
      const addedIds: string[] = [];
      const supersededIds: Array<{ oldId: string; newId: string }> = [];
      const forgottenIds: string[] = [];
      const targetStatus = cfg.reviewMode ? 'pending' : 'active';

      for (const rawOp of ops) {
        if (!rawOp || typeof rawOp !== 'object') continue;
        const op = rawOp as Record<string, unknown>;
        const action = String(op.action ?? '').trim().toLowerCase();

        if (action === 'save') {
          const text = String(op.text ?? '').trim();
          if (text.length < 4) continue;
          const kind = normalizeKind(op.kind);
          const pinned = op.pinned === true || kind === 'rule';
          const reason = typeof op.reason === 'string' ? op.reason.trim() : '自动反思提取';
          const r = await this.store.saveItem({
            text,
            scope,
            kind,
            pinned,
            status: targetStatus,
            confidence: 0.82,
            source: 'reflect',
            sourceSessionId: input.sessionId,
            reason,
            ttlDays: cfg.episodeTtlDays,
          });
          if (r.ok && r.item && !r.deduped) addedIds.push(r.item.id);
        } else if (action === 'supersede') {
          const oldId = String(op.oldId ?? '').trim();
          const text = String(op.text ?? '').trim();
          if (!oldId || text.length < 4) continue;
          const oldItem = this.store.getItem(oldId);
          if (!oldItem || oldItem.scope !== scope || oldItem.status !== 'active') continue;
          const reason = typeof op.reason === 'string' ? op.reason.trim() : '自动反思更新旧事实';
          if (cfg.reviewMode) {
            // 审核模式下不直接替换旧条目，而是先入待审
            const r = await this.store.saveItem({
              text,
              scope,
              kind: normalizeKind(op.kind ?? oldItem.kind),
              pinned: oldItem.pinned,
              status: 'pending',
              confidence: 0.85,
              source: 'reflect',
              sourceSessionId: input.sessionId,
              reason: `拟替代「${oldItem.text.slice(0, 30)}」：${reason}`,
            });
            if (r.ok && r.item) addedIds.push(r.item.id);
          } else {
            const pair = await this.store.supersedeItem(oldId, {
              text,
              kind: normalizeKind(op.kind ?? oldItem.kind),
              source: 'reflect',
              sourceSessionId: input.sessionId,
              reason,
              ttlDays: cfg.episodeTtlDays,
            });
            if (pair) supersededIds.push({ oldId: pair.oldItem.id, newId: pair.newItem.id });
          }
        } else if (action === 'forget') {
          const id = String(op.id ?? '').trim();
          const existingItem = id ? this.store.getItem(id) : undefined;
          if (!existingItem || existingItem.scope !== scope) continue;
          // 反思不硬删，而是归档保留恢复路径
          const ok = await this.store.forgetItem(id, false);
          if (ok) forgottenIds.push(id);
        }
      }

      const changed = addedIds.length + supersededIds.length + forgottenIds.length;
      const detail =
        changed > 0
          ? `${cfg.reviewMode ? '待审' : '入库'} +${addedIds.length}，更新 ${supersededIds.length}，归档 ${forgottenIds.length}`
          : '无新增长期记忆';
      await this.store.appendHistory(
        scope,
        {
          at: Date.now(),
          kind: 'reflect',
          ok: true,
          detail,
          ...(addedIds.length ? { addedIds } : {}),
          ...(supersededIds.length ? { supersededIds } : {}),
          ...(forgottenIds.length ? { forgottenIds } : {}),
        },
        { touchReflectAt: true },
      );

      if (changed > 0) {
        void this.maybeCompile(scope);
      }

      return { ran: true, addedIds, supersededIds, forgottenIds };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await this.store.appendHistory(
        scope,
        { at: Date.now(), kind: 'reflect', ok: false, detail: `反思失败：${msg.slice(0, 120)}` },
        { touchReflectAt: true },
      );
      return { ...empty, ran: true, error: msg };
    } finally {
      this.reflecting.delete(scope);
    }
  }

  /** 判断是否达到编译阈值并异步触发编译 */
  async maybeCompile(scope = GLOBAL_MEMORY_SCOPE, force = false): Promise<CompileOutcome> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.summaryOn) return { ran: false, skippedReason: 'disabled' };
    if (this.compiling.has(scope)) return { ran: false, skippedReason: 'busy' };

    const now = Date.now();
    const meta = this.store.getMeta(scope);
    if (!force && now - meta.lastCompileAt < COMPILE_COOLDOWN_MS) {
      return { ran: false, skippedReason: 'cooldown' };
    }

    const snap = this.store.getSnapshot();
    const live = snap.items.filter((it) => it.scope === scope && isItemLive(it, now));
    if (live.length === 0) {
      if (meta.summary) {
        await this.store.saveSummary(scope, '', 0, []);
      }
      return { ran: false, skippedReason: 'empty' };
    }

    const pending = live.filter((it) => it.updatedAt > meta.summaryBasedOn);
    const pendingChars = pending.reduce((sum, it) => sum + it.text.length, 0);
    const needFull = force || meta.summaryDirty || !meta.summary.trim();

    if (!force && !meta.summaryDirty && pending.length < COMPILE_MIN_PENDING && pendingChars < COMPILE_MIN_PENDING_CHARS) {
      return { ran: false, skippedReason: 'below-threshold' };
    }

    this.compiling.add(scope);
    try {
      const formatLine = (it: typeof live[number]): string =>
        `- [${it.id}] (${it.kind}${it.pinned ? ',置顶' : ''}) ${it.text}`;

      const userPrompt = needFull
        ? `<全部活跃记忆（共 ${live.length} 条）>\n${live.map(formatLine).join('\n')}\n</全部活跃记忆>`
        : `<已有记忆总览>\n${meta.summary}\n</已有记忆总览>\n\n<新增条目（共 ${pending.length} 条）>\n${pending.map(formatLine).join('\n')}\n</新增条目>\n请将新增条目增量融合进已有记忆总览中，保持结构与字数上限。`;

      const res = await this.complete({
        system: COMPILE_SYSTEM,
        user: userPrompt,
        maxTokens: 4096,
        tag: 'memory-compile',
      });
      if (res.usage) this.onUsage?.(res.usage);

      const raw = res.text.trim();
      if (!raw) throw new Error('模型返回空总览');

      // 拆出可选的 CONFLICTS_JSON 行
      let docBody = raw;
      const conflicts: MemoryConflict[] = [];
      const markerIdx = raw.lastIndexOf('CONFLICTS_JSON:');
      if (markerIdx >= 0) {
        docBody = raw.slice(0, markerIdx).trim();
        const jsonPart = raw.slice(markerIdx + 'CONFLICTS_JSON:'.length).trim();
        const arr = parseJsonArrayLoose(jsonPart);
        const byId = new Map(live.map((it) => [it.id, it]));
        for (const c of arr) {
          if (!c || typeof c !== 'object') continue;
          const o = c as Record<string, unknown>;
          const aId = String(o.aId ?? '').trim();
          const bId = String(o.bId ?? '').trim();
          const aItem = byId.get(aId);
          const bItem = byId.get(bId);
          if (!aItem || !bItem || aId === bId) continue;
          conflicts.push({
            id: newId('mc'),
            aId,
            bId,
            aText: aItem.text,
            bText: bItem.text,
            note: String(o.note ?? '两条记忆存在矛盾').slice(0, 160),
            createdAt: Date.now(),
          });
        }
      }

      const maxUpdatedAt = live.reduce((mx, it) => Math.max(mx, it.updatedAt), 0);
      // 编译期间可能删除/转私密；只允许基于同一批原始条目的画像提交。
      const current = this.store.getSnapshot().items.filter((it) => it.scope === scope && isItemLive(it, Date.now()));
      if (!this.getConfig().enabled || !this.getConfig().summaryOn || current.length !== live.length ||
          current.some((item, index) => item !== live[index])) return { ran: false, skippedReason: 'busy' };
      await this.store.saveSummary(scope, docBody, maxUpdatedAt, conflicts);
      await this.store.appendHistory(scope, {
        at: Date.now(),
        kind: 'compile',
        ok: true,
        detail: `${needFull ? '全量' : '增量'}汇编完成（${docBody.length} 字${conflicts.length ? `，发现 ${conflicts.length} 处矛盾` : ''}）`,
      });
      return { ran: true, chars: docBody.length, conflictsFound: conflicts.length };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await this.store.appendHistory(scope, {
        at: Date.now(),
        kind: 'compile',
        ok: false,
        detail: `汇编失败：${msg.slice(0, 120)}`,
      });
      return { ran: true, error: msg };
    } finally {
      this.compiling.delete(scope);
    }
  }
}
