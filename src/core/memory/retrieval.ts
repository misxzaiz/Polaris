/**
 * 纯端侧记忆检索、实体提取、近似去重与跨会话检索算法。
 *
 * 特点：
 * - 零外部依赖，适合 WebView / 手机端毫秒级执行；
 * - 修正 polaris-lite 的阈值 bug：Dice(>=0.72) 与短边覆盖(>=0.78) 独立判定，避免 min() 降低门槛；
 * - 四因子混合打分：0.40 词面(BM25-lite + CJK 2-gram) + 0.25 实体重合 + 0.20 时间衰减 + 0.15 召回热度。
 */
import type { MemoryItem } from './types.ts';
import type { SessionDoc } from '../types.ts';
import { contentToText } from '../sessions.ts';

const SIM_DICE_THRESHOLD = 0.72;
const SIM_COVER_THRESHOLD = 0.78;
const MIN_DEDUP_NORM_LEN = 6;
const HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000; // 30 天半衰期

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'not', 'but', 'are', 'was', 'were', 'you', 'your',
  '用户', '我们', '他们', '这个', '那个', '什么', '怎么', '可以', '需要', '已经', '因为', '所以', '如果', '但是',
  '就是', '还是', '以及', '或者', '自己', '进行', '使用', '希望', '目前', '现在', '一下', '一些', '非常', '比较',
]);

/** 去除空白、标点、符号并转小写，用于去重归一化。 */
export function normalizeMemText(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 生成字符 2-gram 集合（兼容中英文）。 */
export function charBigrams(norm: string): Set<string> {
  const out = new Set<string>();
  const chars = Array.from(norm);
  if (chars.length < 2) {
    if (chars.length === 1) out.add(chars[0]);
    return out;
  }
  for (let i = 0; i < chars.length - 1; i++) {
    out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

/** 提取文本中的关键实体/词项（英文标识 + 2-4字中文词段 + 数字型号/日期）。 */
export function extractEntities(text: string, limit = 16): string[] {
  const src = String(text ?? '').slice(0, 1500);
  const found = new Set<string>();

  // 1) ASCII 词/项目名/路径标识/数字型号（长度 >= 2）
  const asciiMatches = src.match(/[a-zA-Z0-9][a-zA-Z0-9_.-]{1,30}/g) ?? [];
  for (const raw of asciiMatches) {
    const w = raw.toLowerCase().replace(/^[._-]+|[._-]+$/g, '');
    if (w.length >= 2 && !STOPWORDS.has(w)) {
      found.add(w);
      if (found.size >= limit) return [...found];
    }
  }

  // 2) 引号/书名号内显式实体
  const quoted = src.match(/[「『《“"']([^」』》”"'\n]{2,20})[」』》”"']/g) ?? [];
  for (const q of quoted) {
    const inner = q.slice(1, -1).trim().toLowerCase();
    if (inner.length >= 2 && !STOPWORDS.has(inner)) {
      found.add(inner);
      if (found.size >= limit) return [...found];
    }
  }

  // 3) 连续中文段取 2-3 字词素（优先短语本身）
  const cjkRuns = src.match(/[\u4e00-\u9fff]{2,12}/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length <= 4) {
      if (!STOPWORDS.has(run)) found.add(run);
    } else {
      for (let i = 0; i <= run.length - 2; i += 2) {
        const seg = run.slice(i, i + 2);
        if (seg.length === 2 && !STOPWORDS.has(seg)) found.add(seg);
        if (found.size >= limit) return [...found];
      }
    }
    if (found.size >= limit) return [...found];
  }

  return [...found];
}

export interface SimilarityMetrics {
  exact: boolean;
  containment: boolean;
  dice: number;
  cover: number;
  score: number;
}

/** 计算两条记忆的归一化相似度（子串包含 / Dice / 短边覆盖率）。 */
export function computeSimilarity(a: string, b: string): SimilarityMetrics {
  const na = normalizeMemText(a);
  const nb = normalizeMemText(b);
  if (!na || !nb) return { exact: false, containment: false, dice: 0, cover: 0, score: 0 };
  if (na === nb) return { exact: true, containment: true, dice: 1, cover: 1, score: 1 };
  if (na.length < MIN_DEDUP_NORM_LEN || nb.length < MIN_DEDUP_NORM_LEN) {
    return { exact: false, containment: false, dice: 0, cover: 0, score: 0 };
  }
  if (na.includes(nb) || nb.includes(na)) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    return { exact: false, containment: true, dice: ratio, cover: 1, score: 1 };
  }
  const ba = charBigrams(na);
  const bb = charBigrams(nb);
  let inter = 0;
  for (const g of ba) if (bb.has(g)) inter++;
  const dice = ba.size + bb.size > 0 ? (2 * inter) / (ba.size + bb.size) : 0;
  const minSize = Math.min(ba.size, bb.size);
  const cover = minSize > 0 ? inter / minSize : 0;
  return { exact: false, containment: false, dice, cover, score: Math.max(dice, cover) };
}

/** 在指定作用域的活跃条目中寻找重复/近似记忆（排除 secret）。 */
export function findSimilarItem(
  items: MemoryItem[],
  text: string,
  scope: string,
  excludeId?: string,
): { item: MemoryItem; metrics: SimilarityMetrics } | null {
  let best: { item: MemoryItem; metrics: SimilarityMetrics } | null = null;
  for (const it of items) {
    if (it.id === excludeId) continue;
    if (it.scope !== scope) continue;
    if (it.status !== 'active' && it.status !== 'pending') continue;
    if (it.kind === 'secret') continue;
    const m = computeSimilarity(text, it.text);
    const matched = m.exact || m.containment || m.dice >= SIM_DICE_THRESHOLD || m.cover >= SIM_COVER_THRESHOLD;
    if (!matched) continue;
    if (!best || m.score > best.metrics.score) {
      best = { item: it, metrics: m };
    }
  }
  return best;
}

/** 判断条目当前是否处于可注入的活跃状态（排除 secret/非 active/过期 episode）。 */
export function isItemLive(it: MemoryItem, now = Date.now(), includeSecret = false): boolean {
  if (it.status !== 'active') return false;
  if (!includeSecret && it.kind === 'secret') return false;
  if (it.expiresAt && it.expiresAt > 0 && it.expiresAt <= now) return false;
  return true;
}

/** 从查询文本提取词面检索特征（ASCII 词 + CJK 2-gram + 实体）。 */
export function extractQueryTerms(query: string): { ascii: string[]; bigrams: string[]; entities: Set<string>; rawLower: string } {
  const src = String(query ?? '').slice(0, 2000);
  const rawLower = src.toLowerCase().trim();
  const asciiSet = new Set<string>();
  for (const w of src.match(/[a-zA-Z0-9][a-zA-Z0-9_.-]{1,30}/g) ?? []) {
    const low = w.toLowerCase();
    if (!STOPWORDS.has(low)) asciiSet.add(low);
    if (asciiSet.size >= 24) break;
  }
  const bgSet = new Set<string>();
  for (const run of src.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i < run.length - 1; i++) {
      const g = run.slice(i, i + 2);
      if (!STOPWORDS.has(g)) bgSet.add(g);
      if (bgSet.size >= 60) break;
    }
    if (bgSet.size >= 60) break;
  }
  return {
    ascii: [...asciiSet],
    bigrams: [...bgSet],
    entities: new Set(extractEntities(src, 20)),
    rawLower,
  };
}

export interface RankedMemory {
  item: MemoryItem;
  score: number;
  lexical: number;
  entity: number;
  recency: number;
  heat: number;
}

/**
 * 四因子本地混合检索排序：
 * - lexical (0.40): BM25-lite 词面命中率（英文词加权 2，中文 2-gram 加权 1，完整短语命中加成）
 * - entity  (0.25): 实体/标签 Jaccard/覆盖率
 * - recency (0.20): 指数半衰期时间衰减（参考 updatedAt 与 lastHitAt）
 * - heat    (0.15): 对数归一化的历史召回热度
 */
export function rankMemories(
  candidates: MemoryItem[],
  query: string,
  opts?: { now?: number; minLexical?: number; limit?: number },
): RankedMemory[] {
  const now = opts?.now ?? Date.now();
  const minLexical = opts?.minLexical ?? 0.05;
  const limit = opts?.limit ?? 10;
  const q = extractQueryTerms(query);
  const hasQuery = q.ascii.length > 0 || q.bigrams.length > 0 || q.rawLower.length >= 2;

  if (!candidates.length) return [];

  // 若无查询词，按置顶 > 更新时间倒序返回
  if (!hasQuery) {
    return candidates
      .slice()
      .sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt - a.updatedAt))
      .slice(0, limit)
      .map((item) => ({ item, score: item.pinned ? 1 : 0.5, lexical: 0, entity: 0, recency: 1, heat: 0 }));
  }

  // 计算简化 IDF：稀有词权更高
  const docCount = Math.max(1, candidates.length);
  const df = new Map<string, number>();
  const docLower = candidates.map((c) => `${c.text} ${c.reason ?? ''} ${(c.entities ?? []).join(' ')}`.toLowerCase());
  const allTerms = [...q.ascii, ...q.bigrams];
  for (const term of allTerms) {
    let cnt = 0;
    for (const d of docLower) if (d.includes(term)) cnt++;
    df.set(term, cnt);
  }
  const idf = (t: string): number => Math.log(1 + (docCount - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));

  const maxAsciiW = q.ascii.reduce((s, t) => s + 2 * idf(t), 0);
  const maxBgW = q.bigrams.reduce((s, t) => s + idf(t), 0);
  const maxLexW = Math.max(1, maxAsciiW + Math.min(maxBgW, 8));

  const scored: RankedMemory[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    const hay = docLower[i];

    // 1) Lexical
    let lexRaw = 0;
    for (const t of q.ascii) if (hay.includes(t)) lexRaw += 2 * idf(t);
    let bgRaw = 0;
    for (const t of q.bigrams) if (hay.includes(t)) bgRaw += idf(t);
    lexRaw += Math.min(bgRaw, 8);
    if (q.rawLower.length >= 2 && q.rawLower.length <= 40 && hay.includes(q.rawLower)) {
      lexRaw += maxLexW * 0.45;
    }
    const lexical = Math.min(1, lexRaw / maxLexW);

    // 2) Entity overlap
    const itemEnts = item.entities?.length ? item.entities : extractEntities(item.text, 12);
    let entHits = 0;
    for (const e of itemEnts) {
      if (q.entities.has(e) || (e.length >= 2 && q.rawLower.includes(e))) entHits++;
    }
    const entity = q.entities.size > 0 ? Math.min(1, entHits / Math.min(4, Math.max(1, q.entities.size))) : 0;

    if (lexical < minLexical && entity < 0.2) continue;

    // 3) Recency decay
    const refTs = Math.max(item.updatedAt || 0, item.lastHitAt || 0);
    const ageMs = Math.max(0, now - refTs);
    const recency = Math.pow(0.5, ageMs / HALF_LIFE_MS);

    // 4) Hit heat
    const heat = Math.min(1, Math.log1p(Math.max(0, item.hitCount || 0)) / Math.log1p(20));

    const score = 0.40 * lexical + 0.25 * entity + 0.20 * recency + 0.15 * heat;
    scored.push({ item, score, lexical, entity, recency, heat });
  }

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.item.updatedAt - a.item.updatedAt));
  return scored.slice(0, limit);
}

export interface SessionSearchHit {
  sessionId: string;
  title: string;
  updatedAt: number;
  score: number;
  snippet: string;
  matchedIn: 'title' | 'summary' | 'message';
}

/** 跨会话情景回忆：在历史 SessionDoc 的标题、压缩摘要与消息正文中检索相关片段。 */
export function searchSessionDocs(
  docs: SessionDoc[],
  query: string,
  opts?: { excludeSessionId?: string; limit?: number; now?: number },
): SessionSearchHit[] {
  const limit = opts?.limit ?? 6;
  const now = opts?.now ?? Date.now();
  const q = extractQueryTerms(query);
  if (!q.rawLower || (q.ascii.length === 0 && q.bigrams.length === 0 && q.rawLower.length < 2)) {
    return [];
  }

  const hits: SessionSearchHit[] = [];
  const scoreText = (txt: string): number => {
    const low = txt.toLowerCase();
    let pts = 0;
    if (q.rawLower.length >= 2 && q.rawLower.length <= 40 && low.includes(q.rawLower)) pts += 6;
    for (const a of q.ascii) if (low.includes(a)) pts += 2.5;
    let bg = 0;
    for (const b of q.bigrams) if (low.includes(b)) bg += 1;
    pts += Math.min(bg, 8);
    return pts;
  };

  const makeSnippet = (txt: string): string => {
    const clean = txt.replace(/\s+/g, ' ').trim();
    if (clean.length <= 180) return clean;
    const low = clean.toLowerCase();
    const anchor = q.rawLower.length <= 30 && low.includes(q.rawLower)
      ? low.indexOf(q.rawLower)
      : q.ascii.map((t) => low.indexOf(t)).find((idx) => idx >= 0) ??
        q.bigrams.map((t) => low.indexOf(t)).find((idx) => idx >= 0) ??
        0;
    const start = Math.max(0, anchor - 50);
    const end = Math.min(clean.length, start + 180);
    return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
  };

  for (const doc of docs) {
    if (opts?.excludeSessionId && doc.id === opts.excludeSessionId) continue;
    let bestScore = 0;
    let bestSnippet = '';
    let matchedIn: SessionSearchHit['matchedIn'] = 'message';

    const titlePts = scoreText(doc.title || '') * 1.4;
    if (titlePts > bestScore) {
      bestScore = titlePts;
      bestSnippet = doc.title || '新对话';
      matchedIn = 'title';
    }

    if (doc.compact?.summary) {
      const sumPts = scoreText(doc.compact.summary) * 1.15;
      if (sumPts > bestScore) {
        bestScore = sumPts;
        bestSnippet = makeSnippet(doc.compact.summary);
        matchedIn = 'summary';
      }
    }

    // 扫描最近 60 条消息（新到旧），避免超长会话阻塞主线程
    const msgs = doc.messages.slice(-60);
    for (let i = msgs.length - 1; i >= 0; i--) {
      const text = contentToText(msgs[i].content);
      if (!text) continue;
      const pts = scoreText(text);
      if (pts > bestScore) {
        bestScore = pts;
        bestSnippet = makeSnippet(text);
        matchedIn = 'message';
      }
    }

    if (bestScore < 2) continue;
    const ageDays = Math.max(0, (now - doc.updatedAt) / (24 * 60 * 60 * 1000));
    const timeBoost = 1 + 0.25 * Math.pow(0.5, ageDays / 30);
    hits.push({
      sessionId: doc.id,
      title: doc.title || '新对话',
      updatedAt: doc.updatedAt,
      score: bestScore * timeBoost,
      snippet: bestSnippet,
      matchedIn,
    });
  }

  hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.updatedAt - a.updatedAt));
  return hits.slice(0, limit);
}
