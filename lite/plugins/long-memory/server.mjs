/**
 * long-memory 插件的服务端半边（v2.1，plans/long-memory-v2-plan.md）。
 *
 * 职责四件事（存储全部复用 kv-store 的 service，不自建 sqlite）：
 * 1. service 表注册（id='long-memory'）：agent-runner 的 seedShadow 经
 *    registry.getService('long-memory').get(promptHint) 取注入段。v2.1 注入段为
 *    四层拼装：pinned 置顶原文（用户强调，永不截断）→ 编译记忆文档（全库重编译，
 *    summaryOn 关闭或未生成时自动退化为全量倒序）→ 保鲜层（上次编译后新条目，
 *    倒序）→ auto-recall（按本轮用户消息关键词扫描，命中条目附注）。
 *    开关关闭或无记忆时返回 null，调用方静默跳过。
 * 2. 工具注册（name='memory'）：save（带去重/pinned/kind）/ recall / forget / update。
 *    去重：save 前对现有条目做字符 bigram 相似度匹配，命中即更新旧条目并返回
 *    deduped:true——从源头消灭「大小周×3」式重复条目（2026-11-29 分析实锤）。
 *    kind 扩展：event（事件快照，默认 7 天后不再注入）/ secret（凭据类，永不注入）。
 * 3. 编译层：记忆条目攒批（≥5 条或 ≥800 字符新增）后后台重编译记忆总览文档
 *    （registry.getEngine('real').complete 同进程直调，非流式；与 agent-runner
 *    auto-compact 同款先例）。失败回落全量倒序注入，数据永不丢。
 * 4. HTTP 路由（/api/long-memory/*）：管理面板与 chat-lite 会话设置分区的读写
 *    通道（同源 cookie 硬门禁），另加 /compile（手动重新汇编）与 /preview（注入体检）。
 *
 * kv 键约定（与 UI 半边一致）：
 *   namespace='long-memory'
 *   key='settings'   → { enabled, injectLimit, summaryOn, reflectOn, summarizeModel }
 *   key='summary'    → { text, basedOn, updatedAt, chars }  编译记忆文档
 *   key='item.<id>'  → { id, text, kind, pinned?, reason, createdAt, updatedAt, expiresAt? }
 *
 * 关闭 ≠ 清空：关闭只停注入/写入，条目保留（「清空」是 HTTP clear，由 UI 二次确认）。
 * PLITE_LONG_MEMORY=0 一键禁用整插件：路由放行、service 返回 null、工具返回禁用错误。
 */

import { filterSyncableMemories, mergeMemorySets, normalizeMemoryItem } from '../../../packages/ai-core/src/memory.mjs';

const NS = 'long-memory';
const MAX_ITEMS = 200;               // 条目上限（防膨胀；超限先清过期 event 再拒绝）
const DEFAULT_INJECT_LIMIT = 12000;  // 注入段总字符上限（v2.1 由 2000 放宽，2026-11-29 分析）
const MAX_TEXT_LEN = 1000;           // 单条 text 上限
const BODY_LIMIT = 64 * 1024;        // HTTP body 上限
const EVENT_TTL_MS = 7 * 24 * 3600 * 1000;   // event 默认 7 天后不再注入
const SUMMARY_MAX_CHARS = 3000;      // 编译文档字符上限（prompt 侧约束 2500，落库放宽）
const COMPILE_MIN_PENDING = 5;       // 攒批阈值：未编译新条目数
const COMPILE_MIN_PENDING_CHARS = 800;
const COMPILE_COOLDOWN_MS = 30 * 1000;
const RECALL_MAX_HITS = 3;           // auto-recall 命中条数上限
const RECALL_MAX_CHARS = 1200;
const REFLECT_COOLDOWN_MS = 60 * 1000;
const KINDS = ['fact', 'config', 'event', 'secret'];

/** 组合逻辑唯一权威：settings 读 + 缺省合并（存储里只存用户改过的字段） */
function settingsOf(kv) {
  const s = kv?.get?.(NS, 'settings');
  const num = (v, dft) => (Number(v) > 0 ? Math.floor(Number(v)) : dft);
  return {
    enabled: !!(s && typeof s === 'object' && s.enabled === true),
    injectLimit: Math.min(num(s?.injectLimit, DEFAULT_INJECT_LIMIT), 30000),
    summaryOn: !(s && typeof s === 'object' && s.summaryOn === false),
    reflectOn: !(s && typeof s === 'object' && s.reflectOn === false),
    summarizeModel: (s && typeof s === 'object' && typeof s.summarizeModel === 'string') ? s.summarizeModel : '',
  };
}

/** 条目键列表（只取 item.*；kv-store 的 keys(ns) 不吃前缀参数，须用 keysWithPrefix） */
function itemKeys(kv) {
  if (typeof kv?.keysWithPrefix === 'function') return kv.keysWithPrefix(NS, 'item.');
  // 兜底：无 keysWithPrefix 的实现按旧口径（shape 过滤兜底非条目键）
  return (kv?.keys?.(NS) ?? []).filter((key) => String(key).startsWith('item.'));
}

/** 全部条目（按 createdAt 升序稳定输出） */
function itemsOf(kv) {
  const out = [];
  for (const key of itemKeys(kv)) {
    const it = kv.get(NS, key);
    if (it && typeof it === 'object' && typeof it.text === 'string' && it.text.trim()) out.push(it);
  }
  out.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  return out;
}

/** 活跃条目：剔除 secret（永不注入）与已过期 event（kind=event 且超 TTL）。
 *
 *  云同步（cloud-sync 插件）会把桌面端条目拉回本地，这里按规格 §5 同口径再剔两类（2026-12-26）：
 *  - 带 deletedAt 的软删条目（桌面端 forget = 置 deletedAt 的墓碑）；
 *  - status 存在且不为 'active'（superseded / archived / pending）——桌面端只注入 active。
 *  kind 不在 Lite 四类之内（profile / preference 等）的条目按普通条目（等同 fact）注入，不报错。 */
function liveItemsOf(kv, now) {
  return itemsOf(kv).filter((it) => {
    if (it.kind === 'secret') return false;
    if (it.deletedAt) return false;
    if (typeof it.status === 'string' && it.status !== 'active') return false;
    if (it.kind === 'event' && typeof it.expiresAt === 'number' && it.expiresAt < now) return false;
    return true;
  });
}

/** 对端胜出条目的落库形态：归一化条目 + 本地独有的装饰字段。跨端协议的归一化不带
 *  pinned/reason/expiresAt（对端无法表达置顶），对端没带这些字段时沿用本地的，带了则以对端为准。 */
function syncValueOf(prev, it) {
  if (!prev || typeof prev !== 'object') return it;
  const extra = {};
  for (const f of ['pinned', 'reason', 'expiresAt']) {
    if (prev[f] !== undefined && it[f] === undefined) extra[f] = prev[f];
  }
  return Object.keys(extra).length ? { ...it, ...extra } : it;
}

/** KV 级墓碑 → 形如条目的墓碑记录（deletedAt 即删除时间），供 /api/sync/memory 增量导出。
 *  KV v2 起 forget/删除由 kv-store 留墓碑（changes 可见）；此前删除对同步对端完全不可见。 */
function tombstoneItemsOf(kv, since) {
  if (typeof kv?.changes !== 'function') return [];
  const out = [];
  for (const c of kv.changes(NS, 0)) {
    if (!c.deletedAt || !c.key.startsWith('item.')) continue;
    if (since && !(c.deletedAt > since)) continue;
    out.push(normalizeMemoryItem({ id: c.key.slice('item.'.length), deletedAt: c.deletedAt, updatedAt: c.deletedAt, createdAt: c.deletedAt }));
  }
  return out;
}

/** 新条目 id：毫秒时间戳 + 随机后缀（同毫秒并发不碰撞） */
function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/* ---------------- 相似度（去重）：字符 bigram Dice，零依赖中文友好 ---------------- */

function normalizeText(s) {
  return String(s ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigramSet(s) {
  const t = normalizeText(s);
  const out = new Set();
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
  return out;
}

function similarity(a, b) {
  const A = bigramSet(a);
  const B = bigramSet(b);
  if (A.size === 0 || B.size === 0) return { dice: 0, coverMin: 0 };
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return {
    dice: (2 * inter) / (A.size + B.size),          // 对称相似度
    coverMin: inter / Math.min(A.size, B.size),      // 短边的覆盖率（长短句对更敏感）
  };
}

const SIM_DICE = 0.72;        // 对称阈值
const SIM_COVER_MIN = 0.75;   // 短边覆盖阈值（「大小周」句对 Dice 0.718 差线的实测教训）

/** 找与 text 高相似的既有条目（归一化包含 或 双指标超阈）；secret 不作为合并目标 */
function findSimilar(items, text) {
  const nt = normalizeText(text);
  if (nt.length < 6) return null;
  let best = null;
  let bestScore = 0;
  for (const it of items) {
    if (it.kind === 'secret') continue;
    const no = normalizeText(it.text);
    let score = 0;
    if (nt.includes(no) || no.includes(nt)) score = 1;
    else {
      const { dice, coverMin } = similarity(text, it.text);
      score = Math.max(dice, coverMin);
    }
    if (score > bestScore) { best = it; bestScore = score; }
  }
  if (!best) return null;
  return bestScore >= Math.min(SIM_DICE, SIM_COVER_MIN) ? best : null;
}

/* ---------------- 工具执行内核 ---------------- */

/**
 * 工具/HTTP 共用的执行内核。ctx 可选：{ scheduleCompile }（写操作后触发编译攒批检查）。
 */
function execToolAction(kv, args, ctx = {}) {
  const action = String(args.action ?? '');
  const { enabled } = settingsOf(kv);
  if (!enabled) return { ok: false, error: '长期记忆未开启（用户可在会话设置中开启）' };

  if (action === 'save') {
    const text = String(args.text ?? '').trim();
    if (!text) return { ok: false, error: 'text 不能为空' };
    if (text.length > MAX_TEXT_LEN) return { ok: false, error: `text 过长（>${MAX_TEXT_LEN} 字）` };
    const kind = KINDS.includes(args.kind) ? args.kind : 'fact';
    const pinned = args.pinned === true;
    const reason = String(args.reason ?? '').trim().slice(0, 200);
    const now = Date.now();
    let items = itemsOf(kv);

    // 去重：与既有条目高相似 → 更新旧条目（新说法为准），不再新增
    const similar = findSimilar(items, text);
    if (similar) {
      const next = {
        ...similar,
        text,
        kind: kind === 'secret' || similar.kind === 'secret'
          ? 'secret'
          : kind === 'config' || similar.kind === 'config'
            ? 'config'
            : kind === 'event' || similar.kind === 'event' ? 'event' : similar.kind,
        pinned: pinned || similar.pinned === true,
        reason: reason || similar.reason,
        updatedAt: now,
      };
      if (next.kind === 'event' && !next.expiresAt) next.expiresAt = now + EVENT_TTL_MS;
      kv.set(NS, `item.${similar.id}`, next);
      return { ok: true, stdout: JSON.stringify({ ok: true, updated: similar.id, deduped: true, total: items.length }) };
    }

    // 上限闸：先惰性清过期 event，仍满才拒绝
    if (items.length >= MAX_ITEMS) {
      let purged = 0;
      for (const it of items) {
        if (it.kind === 'event' && typeof it.expiresAt === 'number' && it.expiresAt < now) {
          kv.del(NS, `item.${it.id}`);
          purged += 1;
        }
      }
      if (purged === 0) return { ok: false, error: `记忆已达上限（${MAX_ITEMS} 条），先用 forget 清理` };
      items = itemsOf(kv);
    }

    const item = { id: newId(), text, kind, reason, createdAt: now, updatedAt: now };
    if (pinned) item.pinned = true;
    if (kind === 'event') item.expiresAt = now + EVENT_TTL_MS;
    kv.set(NS, `item.${item.id}`, item);
    ctx.scheduleCompile?.();
    return { ok: true, stdout: JSON.stringify({ ok: true, id: item.id, total: items.length + 1 }) };
  }

  if (action === 'recall') {
    const q = String(args.q ?? '').trim().toLowerCase();
    let items = itemsOf(kv);
    if (q) items = items.filter((it) => it.text.toLowerCase().includes(q) || String(it.reason ?? '').toLowerCase().includes(q));
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), MAX_ITEMS);
    const slim = items.slice(-limit).reverse()
      .map((it) => ({ id: it.id, text: it.text, kind: it.kind, pinned: it.pinned === true, reason: it.reason, createdAt: it.createdAt }));
    return { ok: true, stdout: JSON.stringify({ count: slim.length, items: slim }) };
  }

  if (action === 'forget') {
    const id = String(args.id ?? '').trim();
    if (!id) return { ok: false, error: 'id required（先 recall 拿 id）' };
    const it = kv.get(NS, `item.${id}`);
    if (!it) return { ok: false, error: `未找到记忆 ${id}（先 recall 拿 id）` };
    kv.del(NS, `item.${id}`);
    ctx.scheduleCompile?.({ force: true });
    return { ok: true, stdout: JSON.stringify({ ok: true, deleted: id }) };
  }

  if (action === 'update') {
    const id = String(args.id ?? '').trim();
    if (!id) return { ok: false, error: 'id required（先 recall 拿 id）' };
    const it = kv.get(NS, `item.${id}`);
    if (!it) return { ok: false, error: `未找到记忆 ${id}（先 recall 拿 id）` };
    const next = { ...it, updatedAt: Date.now() };
    if (args.text !== undefined) {
      const text = String(args.text ?? '').trim();
      if (!text) return { ok: false, error: 'text 不能为空' };
      if (text.length > MAX_TEXT_LEN) return { ok: false, error: `text 过长（>${MAX_TEXT_LEN} 字）` };
      next.text = text;
    }
    if (args.kind !== undefined) {
      if (!KINDS.includes(args.kind)) return { ok: false, error: 'kind 须为 fact/config/event/secret' };
      next.kind = args.kind;
      if (args.kind === 'event' && !next.expiresAt) next.expiresAt = Date.now() + EVENT_TTL_MS;
    }
    if (args.pinned !== undefined) {
      if (args.pinned === true) next.pinned = true;
      else delete next.pinned;
    }
    if (args.reason !== undefined) next.reason = String(args.reason ?? '').trim().slice(0, 200);
    kv.set(NS, `item.${id}`, next);
    ctx.scheduleCompile?.({ force: true });
    return { ok: true, stdout: JSON.stringify({ ok: true, updated: id }) };
  }

  return { ok: false, error: 'unknown action（可用：save/recall/forget/update）' };
}

/* ---------------- auto-recall：本轮消息关键词扫描（零依赖，≤200 条规模足够） ---------------- */

function extractKeywords(prompt) {
  const src = String(prompt ?? '').slice(0, 2000);
  const ascii = new Set();
  for (const m of src.matchAll(/[a-zA-Z0-9_]{3,}/g)) ascii.add(m[0].toLowerCase());
  const bigrams = new Set();
  for (const m of src.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0];
    for (let i = 0; i + 1 < seg.length; i++) bigrams.add(seg.slice(i, i + 2));
  }
  return { ascii: [...ascii].slice(0, 24), bigrams: [...bigrams].slice(0, 60) };
}

/** 返回与 promptHint 相关的条目（排除已注入的 excludeIds），按相关度取前几条 */
function autoRecallHits(items, promptHint, excludeIds) {
  if (!promptHint || !String(promptHint).trim()) return [];
  const kw = extractKeywords(promptHint);
  if (kw.ascii.length === 0 && kw.bigrams.length === 0) return [];
  const scored = [];
  for (const it of items) {
    if (excludeIds.has(it.id)) continue;
    const lower = it.text.toLowerCase();
    let score = 0;
    for (const w of kw.ascii) if (lower.includes(w)) score += 2;
    let bi = 0;
    for (const g of kw.bigrams) if (it.text.includes(g)) bi += 1;
    score += Math.min(bi, 6);
    // 命中即取（单关键词如「基金」也要能召回）；噪声由 RECALL_MAX_HITS/CHARS 双上限与
    // 「可能相关」的措辞兜底，排序把多命中排前面
    if (score >= 1) scored.push({ it, score });
  }
  scored.sort((a, b) => b.score - a.score || (b.it.createdAt ?? 0) - (a.it.createdAt ?? 0));
  const out = [];
  let used = 0;
  for (const { it } of scored) {
    const line = it.text.trim();
    if (used + line.length > RECALL_MAX_CHARS || out.length >= RECALL_MAX_HITS) break;
    out.push(it);
    used += line.length;
  }
  return out;
}

/* ---------------- 注入段拼装（四层） ---------------- */

/**
 * 构造注入段。层序：head → pinned（永不截断）→ 编译文档 → 保鲜层（倒序）→ auto-recall → tail。
 * summaryOn 关闭或尚无文档时，保鲜层自动变为「全量倒序」（v1 行为的倒序版，仍强于旧升序截断）。
 */
/**
 * 构造注入段（带分层标注）。层序：head → pinned（永不截断）→ 编译文档 → 保鲜层（倒序）→ auto-recall → tail。
 * summaryOn 关闭或尚无文档时，保鲜层自动变为「全量倒序」（v1 行为的倒序版，仍强于旧升序截断）。
 *
 * 返回 { text, allocation, basedOn }：allocation 为每条记忆所处层的标注
 * （置顶/已汇编进总览/汇编后新增/记忆条目/相关召回/未注入），供注入体检 UI 展示
 * 「每条记忆现在到底注没注入、以什么身份注入」。buildInjectText 是它的纯文本薄壳。
 */
function buildInjectDetailed(kv, promptHint) {
  const st = settingsOf(kv);
  if (!st.enabled) return null;
  const now = Date.now();
  const live = liveItemsOf(kv, now);
  if (live.length === 0) return null;

  const pinned = live.filter((it) => it.pinned === true);
  const rest = live.filter((it) => it.pinned !== true).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const summary = kv.get(NS, 'summary');
  const docText = st.summaryOn && summary && typeof summary.text === 'string' ? summary.text.trim() : '';
  const basedOn = docText ? Number(summary.basedOn) || 0 : 0;
  const fresh = docText ? rest.filter((it) => (it.createdAt ?? 0) > basedOn) : rest;

  const allocation = new Map(); // id → 层标签
  for (const it of pinned) allocation.set(it.id, '置顶');
  if (docText) {
    for (const it of rest) {
      if ((it.createdAt ?? 0) <= basedOn && !allocation.has(it.id)) allocation.set(it.id, '已汇编进总览');
    }
  }

  const head = '【长期记忆】以下是关于用户的既有记忆（过往对话记录与用户要求）：\n';
  const tail =
    '\n以上请遵照执行；标注「置顶」的是用户强调过的要求。记忆与上方「用户自定义指令」冲突时以自定义指令为准，与环境纪律冲突时以纪律为准。' +
    '值得长期记住的新信息（用户偏好/决定/规则）主动用 memory 工具保存；' +
    '用户强调或重复要求过的置顶 pinned:true；状态快照类存 kind:event；凭据类存 kind:secret（不注入）。' +
    '更多细节或过时清理可用 memory recall/forget（先 recall 拿 id）。';

  const parts = [head];
  let used = head.length + tail.length;

  // 1) pinned：用户强调条目，永不截断（预算不足也全量保留——这是本插件的立身之本）
  if (pinned.length > 0) {
    const lines = pinned.map((it) => `- [置顶] ${it.text.trim()}`);
    const seg = lines.join('\n') + '\n';
    parts.push(seg);
    used += seg.length;
  }

  // 2) 编译记忆文档
  if (docText) {
    const seg = `■ 记忆总览（AI 汇编，覆盖截至 ${new Date(basedOn).toLocaleDateString('zh-CN')}）：\n${docText}\n`;
    parts.push(seg);
    used += seg.length;
  }

  // 3) 保鲜层：文档未覆盖的新条目（无文档时 = 全量倒序），倒序注入、预算用尽即停
  let freshTruncated = false;
  if (fresh.length > 0) {
    const label = docText ? '■ 汇编后新增：\n' : '■ 记忆条目（新→旧）：\n';
    const layerName = docText ? '汇编后新增' : '记忆条目';
    const lines = [];
    for (const it of fresh) {
      const line = `- ${it.text.trim()}`;
      if (used + line.length + 1 > st.injectLimit) { freshTruncated = true; break; }
      lines.push(line);
      used += line.length + 1;
      allocation.set(it.id, layerName);
    }
    if (lines.length > 0) {
      const seg = label + lines.join('\n') + '\n';
      parts.push(seg);
      used += seg.length;
    }
  }

  // 4) auto-recall：与本轮消息相关、且未随上两层注入的条目
  const included = new Set([...pinned, ...fresh].map((it) => it.id));
  const hits = autoRecallHits(rest, promptHint, included);
  if (hits.length > 0 && used < st.injectLimit - 100) {
    const lines = hits.map((it) => `- ${it.text.trim()}`);
    const seg = '■ 与当前消息可能相关：\n' + lines.join('\n') + '\n';
    if (used + seg.length <= st.injectLimit + 200) { // recall 段允许小幅溢出（相关性优先）
      parts.push(seg);
      used += seg.length;
      for (const it of hits) allocation.set(it.id, '相关召回');
    }
  }

  if (freshTruncated) {
    parts.push(docText
      ? '（更早条目已汇编进记忆总览；找不到的信息用 memory recall 检索）\n'
      : '（条目较多已截断，更多记忆用 memory recall 检索）\n');
  }
  parts.push(tail);
  // 预算截断后没进保鲜层的、以及 recall 没命中的，统一标「未注入」
  for (const it of rest) {
    if (!allocation.has(it.id)) allocation.set(it.id, freshTruncated ? '未注入（预算截断）' : '未注入');
  }
  return {
    text: parts.join(''),
    allocation: [...allocation].map(([id, layer]) => ({ id, layer })),
    basedOn,
  };
}

/** 纯文本注入段（seedShadow 消费；分层版见 buildInjectDetailed） */
function buildInjectText(kv, promptHint) {
  const d = buildInjectDetailed(kv, promptHint);
  return d ? d.text : null;
}

/* ---------------- 编译层：全库重编译记忆总览文档 ---------------- */

const COMPILE_SYSTEM =
  '你在维护一个私人 AI 助手的用户长期记忆库。把全部原始记忆条目汇编成一篇结构化总览文档，供后续对话注入。要求：' +
  '1) 分节：【身份与基本事实】【行为规则与要求】【偏好与习惯】【项目与进行中的事】【其他】；' +
  '2)「行为规则与要求」一节必须逐条保留用户要求/规则的原意（这是最高优先级内容）；' +
  '3) 合并重复条目，删除过时内容与已解决的一次性事件；' +
  '4) 发现互相矛盾的条目时，在文末「矛盾待确认」一节列出双方原文；' +
  '5) 金额/日期/编号/地址等关键数字必须原样保留；' +
  '6) 简体中文，不超过 2500 字，直接输出文档正文，不要任何解释、前后缀或代码块标记。';

const REFLECT_SYSTEM =
  '你在维护用户的长期记忆。给定一轮对话与现有记忆清单，判断是否有值得长期记住的新信息' +
  '（用户偏好/决定/规则/重要事实）。输出严格 JSON 数组（不要代码块标记），每项为' +
  '{"action":"save","text":"...","pinned":true或false,"kind":"fact或config或event","reason":"一句话理由"}' +
  '或 {"action":"forget","id":"..."}；没有值得记的就输出 []。最多 3 条。' +
  '不要记录：闲聊寒暄、一次性执行细节、代码中间产物、与现有记忆重复的内容。';

export function createServerPart(options = {}) {
  const registry = options.registry;
  const getSession = options.getSession;
  const hardOff = process.env.PLITE_LONG_MEMORY === '0';
  const kv = () => registry?.getService?.('kv-store') ?? null;

  // ---- 记忆作用域（2026-11-30 桌宠独享记忆）----
  // scope 为空 → 原全局库（主对话行为完全不变，零回归）；
  // scope='pet.<petId>' → namespace 加后缀的独立库，见夏/见晚各记各的；
  // scope=SCOPE_OFF（隔离）→ service 直接拒绝注入/反思，不留任何数据。
  // 实现：包装 kv service，把 get/set/del/keys/keysWithPrefix 的 namespace 参数
  // （内部一律传模块常量 NS）自动替换为 NS+'.'+scope。上层所有函数（settingsOf/
  // itemsOf/buildInjectText/execToolAction…）零改动，只是收到不同的 kv 视图。
  const SCOPE_OFF = '__off__';
  const scopeNs = (scope) => `${NS}.${scope}`;
  function kvFor(scope) {
    const raw = kv();
    if (!raw || !scope || scope === SCOPE_OFF) return raw;
    const ns = scopeNs(scope);
    const call = (fn, args) => {
      if (typeof raw[fn] !== 'function') return undefined;
      const a = Array.from(args); // 兼容 arguments（类数组无 slice）
      if (a[0] === NS) a[0] = ns;
      return raw[fn].apply(raw, a);
    };
    return {
      get(namespace, key) {
        const v = call('get', [namespace, key]);
        // 独享库零配置即用：settings 缺失时给默认开启（全局库 settings 语义不变）
        if (key === 'settings' && !v) {
          return { enabled: true, injectLimit: DEFAULT_INJECT_LIMIT, summaryOn: true, reflectOn: true };
        }
        return v;
      },
      set: (...a) => call('set', a),
      del: (...a) => call('del', a),
      keys: (...a) => call('keys', a),
      keysWithPrefix: (...a) => call('keysWithPrefix', a),
    };
  }

  // 编译/反思的进程内节流（单实例单进程，无需分布式锁）
  const compileState = { running: false, lastAt: 0, lastError: '' };
  const reflectState = { running: false, lastAt: 0, lastError: '', lastApplied: 0 };

  // ---- 0. 内置纪律种子（幂等 + 惰性）----
  // v1（沿用）：环境/发版/协作/验证链四条照旧；v2（2026-11-29）：发版纪律对齐用户最新
  // 决定「AI 只 commit+push，禁止自行 release/deploy/restart，push 后发版本面板」。
  // v1 旧发版条与 v2 并存时以 v2 为准（9826 数据订正会清旧条）。幂等：标记键存在即跳过
  //（用户删除单条种子不会复活）。惰性：装配期绝不写 kv（测试 EPERM 教训），首次消费才种。
  let seedChecked = false;
  const ensureSeeded = () => {
    if (seedChecked) return;
    seedChecked = true;
    try {
      const k = kv();
      if (!k) return;
      const now = Date.now();
      const mk = (text, reason, pinned) => {
        const it = { id: newId(), text, kind: 'config', reason, createdAt: now, updatedAt: now };
        if (pinned) it.pinned = true;
        return it;
      };
      if (!k.get(NS, 'seed.env-discipline-v1')) {
        const seeds = [
          ['环境判别只看端口：5000=开发（root/1234，可随便改可重启）；9825=生产（只读观察，禁止写入/重启/写测试数据）；9826=钉住的分析实例（允许写入重启）。', false],
          ['发版只由用户执行 npm run release（commit→push→deploy:9826→build+restart 9825→三处一致终检）；AI 不执行 release/push/checkout/pm2 操作（bash 硬规则会拦）。', false],
          ['工作树常有用户未提交的 WIP：动手前先用 git 工具看 status/diff，不碰未跟踪文件；git 工具只读，提交/切分支走面板或 bash 审批链。', false],
          ['改完前端/插件的验证链：npm run typecheck → npm test → npm run build:plugins；改插件 server 源码后 dev 需重启实例才生效。', false],
        ];
        for (const [text] of seeds) {
          const it = mk(text, '内置种子 v1：环境纪律', false);
          k.set(NS, `item.${it.id}`, it);
        }
        k.set(NS, 'seed.env-discipline-v1', String(now));
      }
      if (!k.get(NS, 'seed.env-discipline-v2')) {
        const it = mk(
          '发版纪律（2026-11-29 用户定稿）：改完代码 AI 只做 commit + push；禁止自行执行 npm run release / deploy / restart——发版必须用户明确下令；push 完成后把版本面板发给用户核对。',
          '内置种子 v2：发版纪律（对齐用户 11-28/11-29 决定，覆盖 v1 的旧发版条）',
          true,
        );
        k.set(NS, `item.${it.id}`, it);
        k.set(NS, 'seed.env-discipline-v2', String(now));
      }
    } catch { /* 种子失败不阻塞消费 */ }
  };

  // ---- 编译：全库重编译（攒批触发；冷却/互斥；失败静默回落）----
  /** 编译活动流水（ring buffer，kv 持久化，面板「活动流水」展示）。只记真实尝试
   *  （冷却/互斥/关闭等空转不记，避免每次注入都刷一条）；手动编译无论成败都记。 */
  function pushCompileHistory(k, entry) {
    try {
      const prev = k.get(NS, 'compile-history');
      const list = Array.isArray(prev) ? prev : [];
      list.unshift({ at: Date.now(), ...entry });
      k.set(NS, 'compile-history', list.slice(0, 20));
    } catch { /* 历史失败不影响主流程 */ }
  }

  async function compileSummary({ force = false } = {}) {
    const k = kv();
    if (!k || hardOff) return { ok: false, skipped: 'off' };
    ensureSeeded(); // 工具路径触发的编译可能早于首次注入，先把种子种齐再取全库
    const st = settingsOf(k);
    if (!st.enabled || !st.summaryOn) return { ok: false, skipped: 'disabled' };
    if (compileState.running) return { ok: false, skipped: 'running' };
    if (!force && Date.now() - compileState.lastAt < COMPILE_COOLDOWN_MS) return { ok: false, skipped: 'cooldown' };

    const live = liveItemsOf(k, Date.now());
    const summary = k.get(NS, 'summary');
    const basedOn = Number(summary?.basedOn) || 0;
    const pending = live.filter((it) => (it.createdAt ?? 0) > basedOn);
    const pendingChars = pending.reduce((a, it) => a + it.text.length, 0);
    if (!force && pending.length < COMPILE_MIN_PENDING && pendingChars < COMPILE_MIN_PENDING_CHARS) {
      return { ok: false, skipped: 'not-enough' };
    }

    const engine = registry?.getEngine?.('real');
    const complete = engine?.complete;
    if (typeof complete !== 'function') return { ok: false, skipped: 'no-engine' };
    const model = engine.resolveModel?.(st.summarizeModel ? { modelId: st.summarizeModel } : {});
    if (!model) return { ok: false, skipped: 'no-model' };

    compileState.running = true;
    try {
      const body = pending.map((it) => `- ${it.text.trim()}`).join('\n');
      const user = pending.length < live.length
        ? `现有总览（保持其内容，除非与新条目矛盾/过时）：\n${String(summary?.text ?? '').slice(0, 4000)}\n\n新增条目（并入总览）：\n${body}`
        : `原始记忆条目（共 ${pending.length} 条）：\n${body}`;
      const r = await complete({ model, system: COMPILE_SYSTEM, user, maxTokens: 4096 });
      const text = String(r?.text ?? '').trim().replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
      if (!text) {
        compileState.lastError = 'empty';
        pushCompileHistory(k, { trigger: force ? '手动' : '自动', ok: false, error: '模型返回空' });
        return { ok: false, error: 'empty' };
      }
      const now = Date.now();
      const maxCreated = live.reduce((a, it) => Math.max(a, it.createdAt ?? 0), 0);
      k.set(NS, 'summary', {
        text: text.slice(0, SUMMARY_MAX_CHARS),
        basedOn: maxCreated,
        updatedAt: now,
        chars: text.length,
      });
      compileState.lastAt = now;
      compileState.lastError = '';
      pushCompileHistory(k, { trigger: force ? '手动' : '自动', ok: true, chars: text.length, pending: pending.length });
      return { ok: true, chars: text.length };
    } catch (e) {
      compileState.lastError = String(e?.message ?? e).slice(0, 160);
      pushCompileHistory(k, { trigger: force ? '手动' : '自动', ok: false, error: compileState.lastError });
      return { ok: false, error: compileState.lastError };
    } finally {
      compileState.running = false;
    }
  }

  const scheduleCompile = (opts = {}) => {
    compileSummary(opts).catch(() => { /* 后台任务失败静默（注入已有回落） */ });
  };

  // ---- 反思：会话结束后批量抽取（agent-runner fire-and-forget 调用）----
  // reflectState 记录 lastSkip/lastApplied/lastError：面板「活动流水」据此展示
  // 反思是否跑过、抽了几条、为什么没跑（此前全程静默，用户无从得知）。
  async function reflectOnce({ userText, assistantText } = {}, kArg) {
    const k = kArg ?? kv();
    if (!k || hardOff) return { ok: false, skipped: 'off' };
    const st = settingsOf(k);
    if (!st.enabled || !st.reflectOn) { reflectState.lastSkip = '已关闭'; return { ok: false, skipped: 'disabled' }; }
    if (reflectState.running || Date.now() - reflectState.lastAt < REFLECT_COOLDOWN_MS) return { ok: false, skipped: 'cooldown' };
    const u = String(userText ?? '').trim();
    const a = String(assistantText ?? '').trim();
    if (u.length < 6 || a.length < 4) { reflectState.lastSkip = '对话过短'; return { ok: false, skipped: 'too-short' }; }

    const engine = registry?.getEngine?.('real');
    const complete = engine?.complete;
    if (typeof complete !== 'function') { reflectState.lastSkip = '引擎不可用'; return { ok: false, skipped: 'no-engine' }; }
    const model = engine.resolveModel?.(st.summarizeModel ? { modelId: st.summarizeModel } : {});
    if (!model) { reflectState.lastSkip = '无可用模型'; return { ok: false, skipped: 'no-model' }; }

    reflectState.running = true;
    try {
      const items = itemsOf(k).filter((it) => it.kind !== 'secret').slice(-40);
      const user =
        `现有记忆：\n${items.map((it) => `- [${it.id}] ${it.text.trim().slice(0, 120)}`).join('\n') || '（空）'}` +
        `\n\n本轮对话：\n用户：${u.slice(0, 800)}\n助手：${a.slice(0, 800)}`;
      const r = await complete({ model, system: REFLECT_SYSTEM, user, maxTokens: 800 });
      const raw = String(r?.text ?? '');
      const start = raw.indexOf('[');
      const end = raw.lastIndexOf(']');
      if (start < 0 || end <= start) return { ok: true, applied: 0 };
      let ops;
      try { ops = JSON.parse(raw.slice(start, end + 1)); } catch { return { ok: true, applied: 0 }; }
      if (!Array.isArray(ops)) return { ok: true, applied: 0 };
      let applied = 0;
      for (const op of ops.slice(0, 3)) {
        if (!op || typeof op !== 'object') continue;
        if (op.action === 'save' && typeof op.text === 'string' && op.text.trim()) {
          execToolAction(k, {
            action: 'save',
            text: op.text,
            pinned: op.pinned === true,
            kind: KINDS.includes(op.kind) ? op.kind : 'fact',
            reason: typeof op.reason === 'string' ? op.reason : '会话结束反思抽取',
          }, {});
          applied += 1;
        } else if (op.action === 'forget' && typeof op.id === 'string') {
          execToolAction(k, { action: 'forget', id: op.id }, {});
          applied += 1;
        }
      }
      if (applied > 0) scheduleCompile();
      reflectState.lastAt = Date.now();
      reflectState.lastApplied = applied;
      reflectState.lastError = '';
      reflectState.lastSkip = applied > 0 ? '' : '本轮无可抽取项';
      return { ok: true, applied };
    } catch {
      reflectState.lastError = 'reflect-failed';
      return { ok: false, error: 'reflect-failed' };
    } finally {
      reflectState.running = false;
    }
  }

  // ---- 1. service 表注册（seedShadow 消费）----
  if (registry?.registerService && !registry.getService?.('long-memory')) {
    registry.registerService('long-memory', {
      /** 读注入段；promptHint 传本轮用户消息时启用 auto-recall。禁用/关闭/无记忆返回 null。
       *  scope 缺省/空=全局库；'pet.<id>'=独享库；'__off__'=隔离（不注入）。 */
      get(promptHint, scope) {
        try {
          if (hardOff || scope === SCOPE_OFF) return null;
          ensureSeeded();
          scheduleCompile(); // 攒批触达即后台检查（冷却+阈值内部把关，不阻塞注入）
          return buildInjectText(kvFor(scope), promptHint);
        } catch {
          return null;
        }
      },
      /** 开关/体检状态（面板与设置分区经 HTTP 查，service 形态留给同进程消费方） */
      settings() {
        try {
          if (hardOff) return { enabled: false, injectLimit: DEFAULT_INJECT_LIMIT, hardOff: true, count: 0 };
          ensureSeeded();
          const k = kv();
          const st = settingsOf(k);
          const all = itemsOf(k);
          const summary = k.get(NS, 'summary');
          return {
            ...st,
            count: all.length,
            pinned: all.filter((it) => it.pinned === true).length,
            secrets: all.filter((it) => it.kind === 'secret').length,
            events: all.filter((it) => it.kind === 'event').length,
            // summary 全文（压缩产物正文）：面板「记忆总览」viewer/editor 消费——
            // 此前只露字数，用户看不到压缩成了什么（可见性缺口 P0-2）。
            summary: summary
              ? { updatedAt: summary.updatedAt, chars: summary.chars ?? String(summary.text ?? '').length, basedOn: Number(summary.basedOn) || 0, text: String(summary.text ?? '') }
              : null,
            compile: {
              running: compileState.running,
              lastAt: compileState.lastAt,
              lastError: compileState.lastError,
              history: Array.isArray(k.get(NS, 'compile-history')) ? k.get(NS, 'compile-history') : [],
            },
            reflect: {
              running: reflectState.running,
              lastAt: reflectState.lastAt,
              lastApplied: reflectState.lastApplied ?? 0,
              lastError: reflectState.lastError ?? '',
              lastSkip: reflectState.lastSkip ?? '',
            },
          };
        } catch {
          return { enabled: false, injectLimit: DEFAULT_INJECT_LIMIT, count: 0 };
        }
      },
      /** 会话结束反思（agent-runner fire-and-forget；失败静默）。scope 同 get。 */
      reflect(input, scope) {
        if (scope === SCOPE_OFF) return Promise.resolve({ ok: false, skipped: 'isolated' });
        return reflectOnce(input, scope ? kvFor(scope) : kv());
      },
    });
  }

  // ---- 2. 工具注册 ----
  const toolDescriptor = (name, description) => ({
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['save', 'recall', 'forget', 'update'] },
          text: { type: 'string' },
          kind: { type: 'string', enum: ['fact', 'config', 'event', 'secret'] },
          pinned: { type: 'boolean' },
          reason: { type: 'string' },
          q: { type: 'string' },
          id: { type: 'string' },
          limit: { type: 'number' },
        },
        required: ['action'],
      },
    },
  });

  const toolInvoke = async ({ args }) => {
    const k = kv();
    if (!k) return { ok: false, stdout: '', stderr: '长期记忆服务不可用（kv-store 未装配）' };
    if (hardOff) return { ok: false, stdout: '', stderr: '长期记忆已被 PLITE_LONG_MEMORY=0 禁用' };
    const r = execToolAction(k, args, { scheduleCompile });
    return { ok: !!r.ok, stdout: r.stdout ?? '', stderr: r.ok ? '' : (r.error ?? '执行失败') };
  };

  if (registry?.registerTool) {
    registry.registerTool({
      name: 'memory',
      // 记忆写入不需要逐次审批：写错可 forget；与 ledger 同级信任（noApproval）
      noApproval: true,
      descriptor: toolDescriptor(
        'memory',
        '长期记忆存取。值得长期记住的用户偏好/决定/规则用 save（用户强调或重复要求过的必须 pinned:true；' +
        '状态快照 kind:event（7 天后不再注入）；凭据/手机号/API key 存 kind:secret（永不注入）；reason 必附一句话理由）。' +
        '相似条目会自动合并更新（返回 deduped:true 即已并入旧条目，无需重复保存）。' +
        '查找用 recall（关键词 q）；修改用 update（id+text/kind/pinned）；过时信息用 forget（先 recall 拿 id）。',
      ),
      invoke: toolInvoke,
    });
  }

  // ---- 3. HTTP 路由（管理面板 / chat-lite 设置分区）----
  return async function longMemoryApi(req, res, next) {
    if (hardOff) return next?.();
    const [pathname] = (req.url ?? '').split('?');
    // 路由匹配：管理接口 /api/long-memory/* + 跨端增量记忆同步 /api/sync/memory（W3-X4）
    const isSyncMemory = pathname === '/api/sync/memory';
    if (!pathname.startsWith('/api/long-memory/') && !isSyncMemory) return next?.();

    // 门禁：会话 cookie 或 Polaris Link Bearer（支持 Phone 跨端增量同步）
    const linkAuth = registry?.getService?.('polaris-link')?.verifyRequest?.(req, 'any');
    const session = getSession?.(req);
    if (!session && !linkAuth) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized', code: 'SESSION_REQUIRED' }));
    }

    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    const readBody = () => new Promise((r) => {
      let b = '';
      req.on('data', (c) => { b += c; if (b.length > BODY_LIMIT) req.destroy(); });
      req.on('end', () => r(b));
    });

    try {
      const k = kv();
      if (!k) return sendJson(503, { error: 'kv-store 未装配' });
      const url = new URL(req.url, 'http://x');

      // W3-X4：跨端记忆增量同步（GET/POST /api/sync/memory），硬红线 kind==='secret' 绝不出端
      if (isSyncMemory && req.method === 'GET') {
        const since = Number(url.searchParams.get('since') ?? 0) || 0;
        const live = filterSyncableMemories(itemsOf(k)).filter((it) => !since || it.updatedAt > since);
        // KV v2：本地删除留有墓碑，一并导出（规格 §6：含带 deletedAt 的墓碑条目），对端才能感知删除
        return sendJson(200, { ok: true, serverTime: Date.now(), items: [...live, ...tombstoneItemsOf(k, since)] });
      }
      if (isSyncMemory && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        const remote = Array.isArray(body.items) ? body.items : [];
        const localAll = itemsOf(k);
        const merged = mergeMemorySets(localAll, remote);
        const localRaw = new Map(localAll.map((it) => [String(it.id), it]));
        // 对端胜出的条目（与 mergeMemorySets 同口径：按 id 比 updatedAt/deletedAt，不覆盖本地 secret）。
        // 只落这些，本地条目原样不动（2026-12-26 修）。旧实现对 merged 全量 k.set，而归一化不带
        // pinned/reason/expiresAt——对端每推一次，本地全部条目的置顶与事件过期时间就被抹掉；
        // KV v2 下还会把全部本地条目的行时间戳刷成现在（行时间戳是云同步的版本号）。
        const remoteWon = new Set();
        for (const raw of remote) {
          const it = normalizeMemoryItem(raw);
          const prev = localRaw.get(it.id);
          if (!it.id || it.kind === 'secret') continue;
          if (!prev) { remoteWon.add(it.id); continue; }
          if (prev.kind === 'secret') continue;
          const p = normalizeMemoryItem(prev);
          if (Math.max(it.updatedAt, it.deletedAt ?? 0) > Math.max(p.updatedAt, p.deletedAt ?? 0)) remoteWon.add(it.id);
        }
        const mergedById = new Map(merged.map((it) => [it.id, it]));
        for (const id of remoteWon) {
          const it = mergedById.get(id);
          if (!it || it.kind === 'secret') continue;
          const key = `item.${id}`;
          const prev = localRaw.get(id);
          // 带 deletedAt 的是墓碑：本地按删除处理（旧实现会把它当活条目落库——被对端删掉的记忆
          // 反而留在本地并继续注入）。本地没有这条也落墓碑：删除意图可继续向下传播。
          if (typeof k.apply === 'function') {
            // 时间戳沿用条目自身的逻辑版本，由 KV apply「严格大于才覆盖」裁决——与云端列 updated_at 同源，
            // 不能用 k.set（会把行时间戳盖成现在，旧编辑经本机中转后反而赢过云端的新编辑）
            const ts = Math.max(it.updatedAt, it.deletedAt ?? 0);
            if (it.deletedAt) k.apply(NS, [], [{ key, deletedAt: ts }]);
            else k.apply(NS, [{ key, value: syncValueOf(prev, it), updatedAt: ts }], []);
          } else if (it.deletedAt) {
            k.del(NS, key); // 无 KV v2 的实现（旧 kv / 测试假件）
          } else {
            k.set(NS, key, syncValueOf(prev, it));
          }
        }
        return sendJson(200, { ok: true, serverTime: Date.now(), items: filterSyncableMemories(merged) });
      }

      // GET /api/long-memory/settings → 开关 + 注入体检
      if (pathname === '/api/long-memory/settings' && req.method === 'GET') {
        ensureSeeded();
        const st = settingsOf(k);
        const all = itemsOf(k);
        const summary = k.get(NS, 'summary');
        return sendJson(200, {
          ...st,
          count: all.length,
          pinned: all.filter((it) => it.pinned === true).length,
          secrets: all.filter((it) => it.kind === 'secret').length,
          events: all.filter((it) => it.kind === 'event').length,
          // summary 全文（压缩产物正文）+ basedOn：面板总览 viewer/editor 消费
          summary: summary ? { updatedAt: summary.updatedAt, chars: summary.chars ?? String(summary.text ?? '').length, basedOn: Number(summary.basedOn) || 0, text: String(summary.text ?? '') } : null,
          compile: {
            running: compileState.running,
            lastAt: compileState.lastAt,
            lastError: compileState.lastError,
            history: Array.isArray(k.get(NS, 'compile-history')) ? k.get(NS, 'compile-history') : [],
          },
          reflect: {
            running: reflectState.running,
            lastAt: reflectState.lastAt,
            lastApplied: reflectState.lastApplied ?? 0,
            lastError: reflectState.lastError ?? '',
            lastSkip: reflectState.lastSkip ?? '',
          },
        });
      }

      // POST /api/long-memory/settings { enabled?, injectLimit?, summaryOn?, reflectOn?, summarizeModel? }
      if (pathname === '/api/long-memory/settings' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        const cur = settingsOf(k);
        const next = {
          enabled: typeof body.enabled === 'boolean' ? body.enabled : cur.enabled,
          injectLimit: Number(body.injectLimit) > 0 ? Math.min(Math.floor(Number(body.injectLimit)), 30000) : cur.injectLimit,
          summaryOn: typeof body.summaryOn === 'boolean' ? body.summaryOn : cur.summaryOn,
          reflectOn: typeof body.reflectOn === 'boolean' ? body.reflectOn : cur.reflectOn,
          summarizeModel: typeof body.summarizeModel === 'string' ? body.summarizeModel.slice(0, 80) : cur.summarizeModel,
        };
        k.set(NS, 'settings', next);
        return sendJson(200, { ok: true, ...next, count: itemsOf(k).length });
      }

      // GET /api/long-memory/items?kind=&q=&pinned= → { items }
      if (pathname === '/api/long-memory/items' && req.method === 'GET') {
        const kind = url.searchParams.get('kind');
        const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
        const pinnedOnly = url.searchParams.get('pinned') === '1';
        let items = itemsOf(k);
        if (kind === 'fact' || kind === 'config' || kind === 'event' || kind === 'secret') items = items.filter((it) => it.kind === kind);
        if (pinnedOnly) items = items.filter((it) => it.pinned === true);
        if (q) items = items.filter((it) => it.text.toLowerCase().includes(q) || String(it.reason ?? '').toLowerCase().includes(q));
        return sendJson(200, { items: items.slice(-500).reverse() });
      }

      // POST /api/long-memory/items { text, kind, reason, pinned }（面板手动新增）
      if (pathname === '/api/long-memory/items' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        const r = execToolAction(k, {
          action: 'save',
          text: String(body.text ?? ''),
          kind: body.kind,
          pinned: body.pinned === true,
          reason: body.reason,
        }, { scheduleCompile });
        return r.ok ? sendJson(200, JSON.parse(r.stdout)) : sendJson(400, { error: r.error });
      }

      // POST /api/long-memory/update { id, text, kind, reason, pinned }
      if (pathname === '/api/long-memory/update' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        const r = execToolAction(k, { action: 'update', ...body }, { scheduleCompile });
        return r.ok ? sendJson(200, JSON.parse(r.stdout)) : sendJson(400, { error: r.error });
      }

      // POST /api/long-memory/delete { id }
      if (pathname === '/api/long-memory/delete' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        const id = String(body.id ?? '').trim();
        if (!id || !k.get(NS, `item.${id}`)) return sendJson(404, { error: `未找到记忆 ${id}` });
        k.del(NS, `item.${id}`);
        scheduleCompile({ force: true });
        return sendJson(200, { ok: true, deleted: id });
      }

      // POST /api/long-memory/clear（清空全部条目；二次确认由 UI 承担。
      // 只删 item.*——keys(ns) 不吃前缀参数，误用会把 settings/种子/总览一起抹掉）
      if (pathname === '/api/long-memory/clear' && req.method === 'POST') {
        await readBody();
        let n = 0;
        for (const key of itemKeys(k)) { k.del(NS, key); n++; }
        k.del(NS, 'summary');
        return sendJson(200, { ok: true, cleared: n });
      }

      // POST /api/long-memory/compile（手动重新汇编，面板按钮）
      if (pathname === '/api/long-memory/compile' && req.method === 'POST') {
        await readBody();
        const r = await compileSummary({ force: true });
        const summary = k.get(NS, 'summary');
        return sendJson(200, { ...r, summary: summary ? { updatedAt: summary.updatedAt, chars: summary.chars } : null });
      }

      // POST /api/long-memory/summary { text }：手工编辑记忆总览（压缩产物）。
      // 保持 basedOn 不变（保鲜层口径不被手工编辑打乱）；AI 重编译走 /compile。
      if (pathname === '/api/long-memory/summary' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        const text = String(body.text ?? '').trim();
        if (!text) return sendJson(400, { error: 'text required' });
        const prev = k.get(NS, 'summary');
        const now = Date.now();
        k.set(NS, 'summary', {
          text: text.slice(0, SUMMARY_MAX_CHARS),
          basedOn: Number(prev?.basedOn) || 0,
          updatedAt: now,
          chars: Math.min(text.length, SUMMARY_MAX_CHARS),
        });
        return sendJson(200, { ok: true, chars: Math.min(text.length, SUMMARY_MAX_CHARS) });
      }

      // GET /api/long-memory/preview?q=（注入体检）：返回注入段全文 + 每条记忆所处层
      // 的标注（置顶/已汇编进总览/汇编后新增/记忆条目/相关召回/未注入）。
      // AI 中枢/记忆面板「注入体检」消费；injected/chars 字段保持兼容（测试锁定）。
      if (pathname === '/api/long-memory/preview' && req.method === 'GET') {
        ensureSeeded();
        const detail = buildInjectDetailed(k, String(url.searchParams.get('q') ?? ''));
        return sendJson(200, {
          enabled: settingsOf(k).enabled,
          injected: detail ? detail.text : null,
          chars: detail ? detail.text.length : 0,
          allocation: detail ? detail.allocation : [],
          basedOn: detail ? detail.basedOn : 0,
        });
      }

      return sendJson(404, { error: 'not found' });
    } catch (e) {
      return sendJson(400, { error: String(e?.message ?? e) });
    }
  };
}
