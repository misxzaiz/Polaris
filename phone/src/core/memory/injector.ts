/**
 * 动静分离四层记忆注入器 + 多消费端适配。
 *
 * 解决 polaris-phone 旧实现与 polaris-lite 的全部注入痛点：
 * 1) 动静分离保 Prompt Cache：
 *    - staticText（放入 system 尾部）：Tier 1 置顶规则 + Tier 2 编译画像总览（无总览时用稳定快照），整周期 byte-for-byte 稳定；
 *    - dynamicText（附在当轮最后一条 user 前缀）：Tier 3 汇编后保鲜层（倒序最新） + Tier 4 本地四因子自动召回；
 * 2) 修正 polaris-lite 已知双坑：
 *    - 严格单次累计字符预算（不再双重记账）；
 *    - included 仅记实际写入正文 ID，被预算截断的 Fresh 仍可被 Tier 4 精准捞回；
 * 3) 统一消费端出口：主对话（full/compact/bare）、聊天室、桌宠（pet.<id> + 全局规则继承）、追问建议、Android 后台快照。
 */
import {
  GLOBAL_MEMORY_SCOPE,
  MEMORY_KIND_PRIORITY,
  type AllocationLayer,
  type AssembledMemory,
  type MemoryConfig,
  type MemoryItem,
  type MemoryScopeMeta,
} from './types.ts';
import { isItemLive, rankMemories } from './retrieval.ts';

export type PromptBudgetMode = 'full' | 'compact' | 'bare';

export interface AssembleOptions {
  scope?: string;
  /** 可选继承全局置顶/画像规则（例如桌宠 pet.<id> 场景） */
  inheritGlobalRules?: boolean;
  promptHint?: string;
  mode?: PromptBudgetMode;
  maxChars?: number;
  config: MemoryConfig;
  now?: number;
}

const RECALL_MAX_CHARS = 700;

function formatDateShort(ts: number): string {
  try {
    return new Date(ts).toLocaleDateString('zh-CN');
  } catch {
    return '';
  }
}

/** 估算中英混合文本 token 数（与 context-compact 默认口径一致） */
function estTokens(chars: number): number {
  return Math.ceil(chars * 0.45);
}

/** 标注非活跃条目（便于注入体检 UI 一目了然） */
function markNonLive(items: MemoryItem[], now: number, map: Map<string, AllocationLayer>): void {
  for (const it of items) {
    if (it.kind === 'secret') {
      map.set(it.id, '隐私不注入');
    } else if (it.status === 'superseded') {
      map.set(it.id, '已替代');
    } else if (it.status === 'archived') {
      map.set(it.id, '已归档');
    } else if (it.status === 'pending') {
      map.set(it.id, '待审核');
    } else if (it.expiresAt && it.expiresAt > 0 && it.expiresAt <= now) {
      map.set(it.id, '已过期');
    }
  }
}

/**
 * 构建动静分离的四层记忆注入结果。
 */
export function assembleMemory(
  allItems: MemoryItem[],
  metas: Record<string, MemoryScopeMeta>,
  opts: AssembleOptions,
): AssembledMemory {
  const scope = opts.scope || GLOBAL_MEMORY_SCOPE;
  const mode = opts.mode ?? 'full';
  const now = opts.now ?? Date.now();
  const cfg = opts.config;

  const empty: AssembledMemory = {
    staticText: '',
    dynamicText: '',
    recalledIds: [],
    allocation: [],
    staticChars: 0,
    dynamicChars: 0,
    estimatedTokens: 0,
    basedOn: 0,
  };

  if (!cfg.enabled || mode === 'bare') return empty;

  const scopedAll = allItems.filter((it) => it.scope === scope);
  const inheritedRules =
    opts.inheritGlobalRules && scope !== GLOBAL_MEMORY_SCOPE
      ? allItems.filter(
          (it) =>
            it.scope === GLOBAL_MEMORY_SCOPE &&
            isItemLive(it, now) &&
            (it.pinned || it.kind === 'rule' || it.kind === 'profile'),
        )
      : [];

  const allocation = new Map<string, AllocationLayer>();
  markNonLive(scopedAll, now, allocation);

  const live = scopedAll.filter((it) => isItemLive(it, now));
  const combinedLive = [...inheritedRules, ...live];
  if (combinedLive.length === 0) {
    return { ...empty, allocation: [...allocation].map(([id, layer]) => ({ id, layer })) };
  }

  const compact = mode === 'compact';
  const totalBudget =
    typeof opts.maxChars === 'number' && opts.maxChars > 0
      ? Math.min(cfg.injectLimit, opts.maxChars)
      : compact
        ? Math.min(cfg.injectLimit, 700)
        : cfg.injectLimit;

  const meta = metas[scope];
  const docText = !compact && cfg.summaryOn && !meta?.summaryDirty && meta?.summary?.trim() ? meta.summary.trim() : '';
  const basedOn = docText ? Number(meta?.summaryBasedOn) || 0 : 0;

  // Tier 1：置顶规则（按 rule > profile > preference > updatedAt 排序）
  const pinned = combinedLive
    .filter((it) => it.pinned)
    .sort((a, b) => {
      const pa = MEMORY_KIND_PRIORITY[a.kind] ?? 0;
      const pb = MEMORY_KIND_PRIORITY[b.kind] ?? 0;
      return pa !== pb ? pb - pa : b.updatedAt - a.updatedAt;
    });

  // 其余活跃条目：按更新时间倒序（最新优先）
  const rest = combinedLive
    .filter((it) => !it.pinned)
    .sort((a, b) => b.updatedAt - a.updatedAt);

  if (docText) {
    for (const it of rest) {
      if (it.updatedAt <= basedOn && !allocation.has(it.id)) {
        allocation.set(it.id, '已汇编进总览');
      }
    }
  }

  const staticParts: string[] = [];
  const dynamicParts: string[] = [];
  const includedInText = new Set<string>();
  let usedStatic = 0;

  const staticBudget = compact ? Math.floor(totalBudget * 0.55) : Math.floor(totalBudget * 0.72);
  const dynamicBudget = Math.max(240, totalBudget - staticBudget);

  // ---------- 静态层（放入 system 尾部，保 Prompt Cache） ----------
  const staticHead = compact
    ? '[长期记忆（精简）]'
    : '[长期记忆 · 用户画像与规则]';
  const staticTail = compact
    ? '以上记忆供参考，冲突时以用户自定义指令为准。'
    : '以上规则与画像请遵照执行；标注「置顶」为最高优先级。与用户自定义指令冲突时以自定义指令为准。值得长期记住的新信息用 memory_save 保存，修改/删除先 memory_recall 拿 ID，回顾过往对话用 session_search。';
  usedStatic += staticHead.length + staticTail.length + 4;

  // Tier 1: Pinned
  const pinnedLines: string[] = [];
  for (const it of pinned) {
    const line = `- [置顶] ${it.text.trim()}`;
    if (compact && usedStatic + line.length + 1 > staticBudget) break;
    pinnedLines.push(line);
    usedStatic += line.length + 1;
    includedInText.add(it.id);
    allocation.set(it.id, '置顶');
  }
  if (pinnedLines.length) {
    staticParts.push(pinnedLines.join('\n'));
  }

  // Tier 2: Compiled Summary（或无总览时的倒序稳定快照保底）
  if (docText) {
    const header = `■ 记忆总览（截至 ${formatDateShort(basedOn) || '最近'}）：\n`;
    const body = header + docText;
    staticParts.push(body);
    usedStatic += body.length + 1;
  } else if (rest.length > 0) {
    // 尚未编译总览时，在静态层放入稳定排序的最新快照（不随当轮查询抖动）
    const snapLines: string[] = [];
    const label = compact ? '■ 近期记忆：\n' : '■ 近期记忆（新→旧）：\n';
    usedStatic += label.length;
    for (const it of rest) {
      const line = `- ${it.text.trim()}`;
      if (usedStatic + line.length + 1 > staticBudget) break;
      snapLines.push(line);
      usedStatic += line.length + 1;
      includedInText.add(it.id);
      allocation.set(it.id, '快照保底');
    }
    if (snapLines.length) {
      staticParts.push(label + snapLines.join('\n'));
    }
  }

  const staticText =
    staticParts.length > 0
      ? [staticHead, ...staticParts, staticTail].join('\n')
      : '';

  // ---------- 动态层（附在当轮最后一条 user 前缀，不动 system 缓存） ----------
  let usedDynamic = 0;

  // Tier 3: Fresh（仅在有编译总览时，把总览之后的全新条目倒序塞进动态保鲜层）
  let freshTruncated = false;
  if (docText && !compact) {
    const fresh = rest.filter((it) => it.updatedAt > basedOn);
    if (fresh.length > 0) {
      const label = '■ 近期新增记忆（未汇编）：\n';
      const lines: string[] = [];
      let segUsed = label.length;
      for (const it of fresh) {
        const line = `- ${it.text.trim()}`;
        if (usedDynamic + segUsed + line.length + 1 > dynamicBudget - 120) {
          freshTruncated = true;
          break;
        }
        lines.push(line);
        segUsed += line.length + 1;
        includedInText.add(it.id);
        allocation.set(it.id, '汇编后新增');
      }
      if (lines.length) {
        const seg = label + lines.join('\n');
        dynamicParts.push(seg);
        usedDynamic += seg.length + 1; // 单次计费，不再重复累加
      }
    }
  }

  // Tier 4: Auto-Recall（在未被正文直接覆盖的所有活跃条目中跑四因子本地检索）
  const recalledIds: string[] = [];
  const promptHint = (opts.promptHint ?? '').trim();
  if (promptHint) {
    const recallPool = rest.filter((it) => !includedInText.has(it.id));
    const maxHits = compact ? 2 : 3;
    const hits = rankMemories(recallPool, promptHint, { now, minLexical: 0.08, limit: maxHits });
    if (hits.length > 0) {
      const label = '■ 与本轮相关的长期记忆：\n';
      const lines: string[] = [];
      let segUsed = label.length;
      const cap = Math.min(dynamicBudget + 160, usedDynamic + RECALL_MAX_CHARS);
      for (const h of hits) {
        const line = `- ${h.item.text.trim()}`;
        if (usedDynamic + segUsed + line.length + 1 > cap) break;
        lines.push(line);
        segUsed += line.length + 1;
        recalledIds.push(h.item.id);
        includedInText.add(h.item.id);
        allocation.set(h.item.id, '相关召回');
      }
      if (lines.length) {
        const seg = label + lines.join('\n');
        dynamicParts.push(seg);
        usedDynamic += seg.length + 1;
      }
    }
  }

  const dynamicText = dynamicParts.length > 0 ? `[本轮动态记忆]\n${dynamicParts.join('\n')}` : '';

  // 补齐剩余未注入条目标注
  for (const it of rest) {
    if (!allocation.has(it.id)) {
      allocation.set(it.id, freshTruncated || !docText ? '未注入（预算截断）' : '未注入');
    }
  }

  const staticChars = staticText.length;
  const dynamicChars = dynamicText.length;
  return {
    staticText,
    dynamicText,
    recalledIds,
    allocation: [...allocation].map(([id, layer]) => ({ id, layer })),
    staticChars,
    dynamicChars,
    estimatedTokens: estTokens(staticChars + dynamicChars),
    basedOn,
  };
}

export type MemoryConsumer = 'chat' | 'chatroom' | 'pet' | 'followup' | 'android-proactive';

/**
 * 统一消费端适配入口：消除聊天室/追问/桌宠/Android 各自截断不一致的问题。
 */
export function assembleForConsumer(
  consumer: MemoryConsumer,
  allItems: MemoryItem[],
  metas: Record<string, MemoryScopeMeta>,
  opts: {
    config: MemoryConfig;
    scope?: string;
    promptHint?: string;
    mode?: PromptBudgetMode;
    maxChars?: number;
    now?: number;
  },
): AssembledMemory {
  const now = opts.now ?? Date.now();
  const cfg = opts.config;

  // 禁用优先于所有消费端，包括离线画像。
  if (!cfg.enabled || consumer === 'chat') {
    return assembleMemory(allItems, metas, {
      scope: opts.scope || GLOBAL_MEMORY_SCOPE,
      promptHint: opts.promptHint,
      mode: opts.mode ?? 'full',
      maxChars: opts.maxChars,
      config: cfg,
      now,
    });
  }

  if (consumer === 'pet') {
    return assembleMemory(allItems, metas, {
      scope: opts.scope || GLOBAL_MEMORY_SCOPE,
      inheritGlobalRules: true,
      promptHint: opts.promptHint,
      mode: opts.mode ?? 'compact',
      maxChars: opts.maxChars ?? 1200,
      config: cfg,
      now,
    });
  }

  if (consumer === 'chatroom') {
    // 聊天室：精简画像 + 最新偏好/兴趣 + 话题相关召回（不再用最旧 slice(0, 10)）
    const meta = metas[GLOBAL_MEMORY_SCOPE];
    const live = allItems
      .filter((it) => it.scope === GLOBAL_MEMORY_SCOPE && isItemLive(it, now))
      .sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt - a.updatedAt));
    const maxChars = opts.maxChars ?? 900;
    const parts: string[] = [];
    let used = 0;

    if (cfg.summaryOn && !meta?.summaryDirty && meta?.summary?.trim()) {
      const clipped = meta.summary.trim().slice(0, Math.floor(maxChars * 0.55));
      parts.push(clipped);
      used += clipped.length;
    }

    const pickedIds = new Set<string>();
    const recentLines: string[] = [];
    for (const it of live.slice(0, 8)) {
      if (used + it.text.length + 3 > maxChars * 0.85) break;
      recentLines.push(`- ${it.text.trim()}`);
      used += it.text.length + 3;
      pickedIds.add(it.id);
    }
    if (recentLines.length) parts.push(recentLines.join('\n'));

    const recalledIds: string[] = [];
    if (opts.promptHint?.trim()) {
      const pool = live.filter((it) => !pickedIds.has(it.id));
      const hits = rankMemories(pool, opts.promptHint, { now, minLexical: 0.08, limit: 3 });
      const hitLines: string[] = [];
      for (const h of hits) {
        if (used + h.item.text.length + 3 > maxChars) break;
        hitLines.push(`- ${h.item.text.trim()}`);
        used += h.item.text.length + 3;
        recalledIds.push(h.item.id);
      }
      if (hitLines.length) parts.push(`相关背景：\n${hitLines.join('\n')}`);
    }

    const staticText = parts.join('\n');
    return {
      staticText,
      dynamicText: '',
      recalledIds,
      allocation: [],
      staticChars: staticText.length,
      dynamicChars: 0,
      estimatedTokens: estTokens(staticText.length),
      basedOn: meta?.summaryBasedOn ?? 0,
    };
  }

  // followup / android-proactive：极简画像摘要（≤ 420 字）
  const cap = opts.maxChars ?? (consumer === 'android-proactive' ? 380 : 420);
  const meta = metas[GLOBAL_MEMORY_SCOPE];
  const live = allItems
    .filter((it) => it.scope === GLOBAL_MEMORY_SCOPE && isItemLive(it, now))
    .sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt - a.updatedAt));

  const pieces: string[] = [];
  let used = 0;
  if (cfg.summaryOn && !meta?.summaryDirty && meta?.summary?.trim()) {
    const flat = meta.summary.replace(/\s+/g, ' ').trim().slice(0, Math.floor(cap * 0.65));
    pieces.push(flat);
    used += flat.length;
  }
  for (const it of live) {
    const seg = it.text.replace(/\s+/g, ' ').trim();
    if (!seg) continue;
    if (used + seg.length + 2 > cap) {
      if (pieces.length === 0) pieces.push(seg.slice(0, cap));
      break;
    }
    pieces.push(seg);
    used += seg.length + 2;
    if (pieces.length >= 6) break;
  }
  const text = pieces.join('；');
  return {
    staticText: text,
    dynamicText: '',
    recalledIds: [],
    allocation: [],
    staticChars: text.length,
    dynamicChars: 0,
    estimatedTokens: estTokens(text.length),
    basedOn: meta?.summaryBasedOn ?? 0,
  };
}
