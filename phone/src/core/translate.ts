/**
 * 多语翻译纯核心：
 * - 默认支持「当前已配大模型直译」（免额外部署 Key，开箱即用，可指定专用快模型）；
 * - 同时支持「百度翻译 API」（内置纯 JS MD5 签名，经 /~relay 直连免 CORS）；
 * - 支持单段翻译 + 整页批量分段翻译（LRU 译文缓存、2 路并发、思考标签清洗与单段容错降级）；
 * - 自动检测中英方向，保留最近 50 条历史于 IDB plugin_kv（namespace='translate'）。
 */
import type { RelayRequest } from './bridge.ts';
import type { ToolDef, ToolOutput } from './loop.ts';
import type { LedgerKv } from './ledger.ts';

export const TRANSLATE_NS = 'translate';

export interface TranslateHistoryItem {
  id: string;
  src: string;
  dst: string;
  from: string;
  to: string;
  engine: 'llm' | 'baidu';
  at: number;
}

export interface BaiduTranslateConfig {
  appId: string;
  secretKey: string;
}

export interface TranslateDefaults {
  defaultTarget?: string;
  engine?: 'auto' | 'llm' | 'baidu';
}

export const TRANSLATE_LANGS: Array<{ code: string; label: string }> = [
  { code: 'auto', label: '自动检测' },
  { code: 'zh', label: '中文' },
  { code: 'en', label: '英文' },
  { code: 'jp', label: '日语' },
  { code: 'kor', label: '韩语' },
  { code: 'fra', label: '法语' },
  { code: 'de', label: '德语' },
  { code: 'spa', label: '西班牙语' },
  { code: 'ru', label: '俄语' },
];

export function langLabelOf(code: string): string {
  return TRANSLATE_LANGS.find((l) => l.code === code)?.label ?? code;
}

/** 剥离推理模型可能附带的 <think>...</think> 思考块与多余首尾空白 */
export function stripThinkingTags(raw: string): string {
  return String(raw ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
    .trim();
}

/** 零依赖纯 JS MD5（供百度翻译签名使用，无 Node crypto 依赖） */
export function md5Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const len = bytes.length;
  const wordCount = (((len + 8) >> 6) + 1) << 4;
  const x = new Int32Array(wordCount);
  for (let i = 0; i < len; i++) x[i >> 2] |= bytes[i] << ((i & 3) * 8);
  x[len >> 2] |= 0x80 << ((len & 3) * 8);
  x[wordCount - 2] = len * 8;

  const rotl = (v: number, s: number): number => (v << s) | (v >>> (32 - s));
  const add = (a: number, b: number): number => (a + b) | 0;
  const cmn = (q: number, a: number, b: number, v: number, s: number, t: number): number => add(rotl(add(add(a, q), add(v, t)), s), b);
  const ff = (a: number, b: number, c: number, d: number, v: number, s: number, t: number): number => cmn((b & c) | (~b & d), a, b, v, s, t);
  const gg = (a: number, b: number, c: number, d: number, v: number, s: number, t: number): number => cmn((b & d) | (c & ~d), a, b, v, s, t);
  const hh = (a: number, b: number, c: number, d: number, v: number, s: number, t: number): number => cmn(b ^ c ^ d, a, b, v, s, t);
  const ii = (a: number, b: number, c: number, d: number, v: number, s: number, t: number): number => cmn(c ^ (b | ~d), a, b, v, s, t);

  let a = 1732584193;
  let b = -271733879;
  let c = -1732584194;
  let d = 271733878;

  for (let i = 0; i < wordCount; i += 16) {
    const oa = a, ob = b, oc = c, od = d;
    a = ff(a, b, c, d, x[i + 0], 7, -680876936); d = ff(d, a, b, c, x[i + 1], 12, -389564586);
    c = ff(c, d, a, b, x[i + 2], 17, 606105819); b = ff(b, c, d, a, x[i + 3], 22, -1044525330);
    a = ff(a, b, c, d, x[i + 4], 7, -176418897); d = ff(d, a, b, c, x[i + 5], 12, 1200080426);
    c = ff(c, d, a, b, x[i + 6], 17, -1473231341); b = ff(b, c, d, a, x[i + 7], 22, -45705983);
    a = ff(a, b, c, d, x[i + 8], 7, 1770035416); d = ff(d, a, b, c, x[i + 9], 12, -1958414417);
    c = ff(c, d, a, b, x[i + 10], 17, -42063); b = ff(b, c, d, a, x[i + 11], 22, -1990404162);
    a = ff(a, b, c, d, x[i + 12], 7, 1804603682); d = ff(d, a, b, c, x[i + 13], 12, -40341101);
    c = ff(c, d, a, b, x[i + 14], 17, -1502002290); b = ff(b, c, d, a, x[i + 15], 22, 1236535329);

    a = gg(a, b, c, d, x[i + 1], 5, -165796510); d = gg(d, a, b, c, x[i + 6], 9, -1069501632);
    c = gg(c, d, a, b, x[i + 11], 14, 643717713); b = gg(b, c, d, a, x[i + 0], 20, -373897302);
    a = gg(a, b, c, d, x[i + 5], 5, -701558691); d = gg(d, a, b, c, x[i + 10], 9, 38016083);
    c = gg(c, d, a, b, x[i + 15], 14, -660478335); b = gg(b, c, d, a, x[i + 4], 20, -405537848);
    a = gg(a, b, c, d, x[i + 9], 5, 568446438); d = gg(d, a, b, c, x[i + 14], 9, -1019803690);
    c = gg(c, d, a, b, x[i + 3], 14, -187363961); b = gg(b, c, d, a, x[i + 8], 20, 1163531501);
    a = gg(a, b, c, d, x[i + 13], 5, -1444681467); d = gg(d, a, b, c, x[i + 2], 9, -51403784);
    c = gg(c, d, a, b, x[i + 7], 14, 1735328473); b = gg(b, c, d, a, x[i + 12], 20, -1926607734);

    a = hh(a, b, c, d, x[i + 5], 4, -378558); d = hh(d, a, b, c, x[i + 8], 11, -2022574463);
    c = hh(c, d, a, b, x[i + 11], 16, 1839030562); b = hh(b, c, d, a, x[i + 14], 23, -35309556);
    a = hh(a, b, c, d, x[i + 1], 4, -1530992060); d = hh(d, a, b, c, x[i + 4], 11, 1272893353);
    c = hh(c, d, a, b, x[i + 7], 16, -155497632); b = hh(b, c, d, a, x[i + 10], 23, -1094730640);
    a = hh(a, b, c, d, x[i + 13], 4, 681279174); d = hh(d, a, b, c, x[i + 0], 11, -358537222);
    c = hh(c, d, a, b, x[i + 3], 16, -722521979); b = hh(b, c, d, a, x[i + 6], 23, 76029189);
    a = hh(a, b, c, d, x[i + 9], 4, -640364487); d = hh(d, a, b, c, x[i + 12], 11, -421815835);
    c = hh(c, d, a, b, x[i + 15], 16, 530742520); b = hh(b, c, d, a, x[i + 2], 23, -995338651);

    a = ii(a, b, c, d, x[i + 0], 6, -198630844); d = ii(d, a, b, c, x[i + 7], 10, 1126891415);
    c = ii(c, d, a, b, x[i + 14], 15, -1416354905); b = ii(b, c, d, a, x[i + 5], 21, -57434055);
    a = ii(a, b, c, d, x[i + 12], 6, 1700485571); d = ii(d, a, b, c, x[i + 3], 10, -1894986606);
    c = ii(c, d, a, b, x[i + 10], 15, -1051523); b = ii(b, c, d, a, x[i + 1], 21, -2054922799);
    a = ii(a, b, c, d, x[i + 8], 6, 1873313359); d = ii(d, a, b, c, x[i + 15], 10, -30611744);
    c = ii(c, d, a, b, x[i + 6], 15, -1560198380); b = ii(b, c, d, a, x[i + 13], 21, 1309151649);
    a = ii(a, b, c, d, x[i + 4], 6, -145523070); d = ii(d, a, b, c, x[i + 11], 10, -1120210379);
    c = ii(c, d, a, b, x[i + 2], 15, 718787259); b = ii(b, c, d, a, x[i + 9], 21, -343485551);

    a = add(a, oa); b = add(b, ob); c = add(c, oc); d = add(d, od);
  }
  const toHex = (n: number): string => {
    let out = '';
    for (let i = 0; i < 4; i++) out += ((n >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    return out;
  };
  return toHex(a) + toHex(b) + toHex(c) + toHex(d);
}

export function detectTargetLang(text: string, to?: string): string {
  if (to && to !== 'auto') return to;
  const zhCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return zhCount > text.length * 0.25 ? 'en' : 'zh';
}

/** 轻量判断一段文本是否已主要属于目标语种（用于整页翻译跳过无需翻译的同语种段落） */
export function isLikelyTargetLang(text: string, to: string): boolean {
  const s = text.trim();
  if (!s) return true;
  const letters = s.replace(/[\s\d\p{P}\p{S}]/gu, '');
  if (letters.length < 2) return true;
  const zh = (letters.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const jp = (letters.match(/[\u3040-\u30ff]/g) ?? []).length;
  const kr = (letters.match(/[\uac00-\ud7af]/g) ?? []).length;
  const latin = (letters.match(/[A-Za-z]/g) ?? []).length;
  const ratio = (n: number) => n / letters.length;
  if (to === 'zh') return ratio(zh) >= 0.65 && jp === 0 && kr === 0;
  if (to === 'en') return ratio(latin) >= 0.85 && zh === 0 && jp === 0 && kr === 0;
  if (to === 'jp') return ratio(jp) >= 0.3;
  if (to === 'kor') return ratio(kr) >= 0.5;
  return false;
}

/** 内存 LRU 译文缓存（切回原文再译 0 延迟、0 Token） */
const CACHE_LIMIT = 300;
const translateCache = new Map<string, string>();

function cacheGet(key: string): string | undefined {
  const v = translateCache.get(key);
  if (v === undefined) return undefined;
  translateCache.delete(key);
  translateCache.set(key, v);
  return v;
}

function cacheSet(key: string, val: string): void {
  if (translateCache.has(key)) translateCache.delete(key);
  translateCache.set(key, val);
  if (translateCache.size > CACHE_LIMIT) {
    const oldest = translateCache.keys().next().value;
    if (oldest !== undefined) translateCache.delete(oldest);
  }
}

export function clearTranslateCache(): void {
  translateCache.clear();
}

export interface TranslateDeps {
  kv: LedgerKv;
  relay: (req: RelayRequest) => Promise<Response>;
  aiComplete: (prompt: string, system: string, maxTokens?: number) => Promise<string>;
  getDefaults?: () => TranslateDefaults;
  translatePage?: (params: { url?: string; to?: string }) => Promise<string | ToolOutput>;
}

async function callBaiduRaw(
  relay: TranslateDeps['relay'],
  cfg: BaiduTranslateConfig,
  q: string,
  from: string,
  to: string,
): Promise<string[]> {
  const salt = String(Date.now()) + String(Math.floor(Math.random() * 1000));
  const sign = md5Hex(`${cfg.appId}${q}${salt}${cfg.secretKey}`);
  const qs = new URLSearchParams({
    q,
    from,
    to,
    appid: cfg.appId,
    salt,
    sign,
  });
  const res = await relay({
    url: `https://fanyi-api.baidu.com/api/trans/vip/translate?${qs.toString()}`,
    method: 'GET',
    headers: { Accept: 'application/json' },
    timeoutMs: 15_000,
  });
  if (!res.ok) throw new Error(`百度翻译返回 HTTP ${res.status}`);
  const j = (await res.json()) as { error_code?: string; error_msg?: string; trans_result?: Array<{ dst?: string }> };
  if (j.error_code) throw new Error(`百度翻译报错(${j.error_code})：${j.error_msg || '请检查 AppID/密钥或余额'}`);
  return (j.trans_result ?? []).map((x) => (x.dst ?? '').trim());
}

export async function runTranslate(
  deps: TranslateDeps,
  params: {
    text: string;
    from?: string;
    to?: string;
    engine?: 'auto' | 'llm' | 'baidu';
    saveHistory?: boolean;
  },
): Promise<TranslateHistoryItem> {
  const src = params.text.trim();
  if (!src) throw new Error('翻译文本不能为空');
  const defaults = deps.getDefaults?.() ?? {};
  const from = params.from || 'auto';
  const requestedTo = params.to && params.to !== 'auto' ? params.to : defaults.defaultTarget || 'auto';
  const to = detectTargetLang(src, requestedTo);
  const requestedEngine = params.engine && params.engine !== 'auto' ? params.engine : defaults.engine || 'auto';
  const cfg = (await deps.kv.get('baiduConfig')) as Partial<BaiduTranslateConfig> | undefined;
  const hasBaidu = !!(cfg?.appId && cfg?.secretKey);
  const useBaidu = requestedEngine === 'baidu' || (requestedEngine !== 'llm' && hasBaidu);

  const engine: 'llm' | 'baidu' = useBaidu ? 'baidu' : 'llm';
  const cKey = `${engine}|${to}|${src}`;
  let dst = cacheGet(cKey) ?? '';

  if (!dst) {
    if (useBaidu) {
      if (!hasBaidu) throw new Error('未配置百度翻译 AppID 与密钥');
      const lines = await callBaiduRaw(deps.relay, { appId: cfg!.appId!, secretKey: cfg!.secretKey! }, src, from, to);
      dst = lines.join('\n').trim();
    } else {
      const langName = langLabelOf(to);
      const raw = await deps.aiComplete(
        src,
        `你是专业翻译引擎。将用户输入精准自然地翻译为${langName}，只输出译文本身，不要加任何解释、前缀或引号。`,
        2048,
      );
      dst = stripThinkingTags(raw);
    }
    if (!dst) throw new Error('翻译未返回结果');
    cacheSet(cKey, dst);
  }

  const item: TranslateHistoryItem = {
    id: `tr_${Date.now().toString(36)}`,
    src,
    dst,
    from,
    to,
    engine,
    at: Date.now(),
  };
  if (params.saveHistory !== false) {
    const prev = await deps.kv.get('history');
    const list = [item, ...(Array.isArray(prev) ? (prev as TranslateHistoryItem[]) : [])].slice(0, 50);
    await deps.kv.set('history', list);
  }
  return item;
}

export interface BatchTranslateItem {
  id: string;
  text: string;
}

export interface BatchTranslateResult {
  id: string;
  src: string;
  dst: string;
  skipped?: boolean;
}

/** 解析大模型批量编号译文 `<<<1>>>\n...` */
export function parseNumberedTranslations(raw: string, expected: number): string[] | null {
  const clean = stripThinkingTags(raw);
  if (!clean) return null;
  const out = new Array<string>(expected).fill('');
  const re = /<<<\s*(\d+)\s*>>>([\s\S]*?)(?=<<<\s*\d+\s*>>>|$)/g;
  let hits = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    const idx = Number(m[1]) - 1;
    if (idx >= 0 && idx < expected && !out[idx]) {
      const body = m[2].trim();
      if (body) {
        out[idx] = body;
        hits += 1;
      }
    }
  }
  if (hits === expected) return out;
  return null;
}

/**
 * 批量分段翻译（用于整页双语/替换翻译与网址阅读）：
 * - 命中 LRU 缓存秒出；
 * - 跳过已属于目标语言的段落；
 * - 按 6~8 段 / <=1600 字分批，2 路并发，每完成一批立刻通过 onBatchDone 回调回填页面；
 * - 批量解析不匹配时自动单段降级，不拖垮整页。
 */
export async function runTranslateBatch(
  deps: TranslateDeps,
  items: BatchTranslateItem[],
  opts: {
    to?: string;
    engine?: 'auto' | 'llm' | 'baidu';
    skipSameLang?: boolean;
    signal?: AbortSignal;
    onBatchDone?: (batch: BatchTranslateResult[]) => void;
  } = {},
): Promise<{ results: BatchTranslateResult[]; to: string; engine: 'llm' | 'baidu' }> {
  const defaults = deps.getDefaults?.() ?? {};
  const sampleText = items.map((x) => x.text).join(' ').slice(0, 600);
  const requestedTo = opts.to && opts.to !== 'auto' ? opts.to : defaults.defaultTarget || 'auto';
  const to = detectTargetLang(sampleText || 'hello', requestedTo);
  const requestedEngine = opts.engine && opts.engine !== 'auto' ? opts.engine : defaults.engine || 'auto';
  const cfg = (await deps.kv.get('baiduConfig')) as Partial<BaiduTranslateConfig> | undefined;
  const hasBaidu = !!(cfg?.appId && cfg?.secretKey);
  const useBaidu = requestedEngine === 'baidu' || (requestedEngine !== 'llm' && hasBaidu);
  const engine: 'llm' | 'baidu' = useBaidu ? 'baidu' : 'llm';

  if (useBaidu && !hasBaidu) throw new Error('未配置百度翻译 AppID 与密钥');

  const results: BatchTranslateResult[] = [];
  const pending: BatchTranslateItem[] = [];
  const immediateBatch: BatchTranslateResult[] = [];

  for (const it of items) {
    const clean = it.text.trim();
    if (!clean) continue;
    if (opts.skipSameLang !== false && isLikelyTargetLang(clean, to)) {
      const skipped: BatchTranslateResult = { id: it.id, src: clean, dst: clean, skipped: true };
      results.push(skipped);
      continue;
    }
    const cached = cacheGet(`${engine}|${to}|${clean}`);
    if (cached) {
      const hit: BatchTranslateResult = { id: it.id, src: clean, dst: cached };
      results.push(hit);
      immediateBatch.push(hit);
      continue;
    }
    pending.push({ id: it.id, text: clean });
  }

  if (immediateBatch.length > 0) opts.onBatchDone?.(immediateBatch);

  // 分批：每批最多 7 段且字符数 <= 1500
  const chunks: BatchTranslateItem[][] = [];
  let cur: BatchTranslateItem[] = [];
  let curLen = 0;
  for (const it of pending) {
    if (cur.length >= 7 || (cur.length > 0 && curLen + it.text.length > 1500)) {
      chunks.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(it);
    curLen += it.text.length;
  }
  if (cur.length) chunks.push(cur);

  const langName = langLabelOf(to);
  const translateChunk = async (chunk: BatchTranslateItem[]): Promise<BatchTranslateResult[]> => {
    if (opts.signal?.aborted) return [];
    let translated: string[] | null = null;
    if (useBaidu) {
      const joined = chunk.map((c) => c.text.replace(/\r?\n+/g, ' ')).join('\n');
      try {
        const lines = await callBaiduRaw(deps.relay, { appId: cfg!.appId!, secretKey: cfg!.secretKey! }, joined, 'auto', to);
        if (lines.length === chunk.length) translated = lines;
      } catch {
        translated = null;
      }
    } else if (chunk.length > 1) {
      const prompt = chunk.map((c, i) => `<<<${i + 1}>>>\n${c.text}`).join('\n\n');
      const system =
        `你是专业网页翻译引擎。将下面带编号 <<<1>>> ~ <<<${chunk.length}>>> 的段落分别精准自然地翻译为${langName}。` +
        `严格按原编号格式输出（每段以 <<<序号>>> 独占一行开头，紧跟该段译文），禁止合并/遗漏编号，不要输出任何额外解释。`;
      try {
        const raw = await deps.aiComplete(prompt, system, 4096);
        translated = parseNumberedTranslations(raw, chunk.length);
      } catch {
        translated = null;
      }
    }

    const out: BatchTranslateResult[] = [];
    if (translated && translated.length === chunk.length) {
      for (let i = 0; i < chunk.length; i++) {
        const dst = translated[i].trim() || chunk[i].text;
        cacheSet(`${engine}|${to}|${chunk[i].text}`, dst);
        out.push({ id: chunk[i].id, src: chunk[i].text, dst });
      }
      return out;
    }

    // 单段容错降级
    for (const c of chunk) {
      if (opts.signal?.aborted) break;
      try {
        const one = await runTranslate(deps, { text: c.text, to, engine, saveHistory: false });
        out.push({ id: c.id, src: c.text, dst: one.dst });
      } catch {
        out.push({ id: c.id, src: c.text, dst: c.text, skipped: true });
      }
    }
    return out;
  };

  // 2 路并发消费批次，避免打满上游限流
  let cursor = 0;
  const workers = Array.from({ length: Math.min(2, chunks.length) }, async () => {
    while (cursor < chunks.length && !opts.signal?.aborted) {
      const idx = cursor++;
      const batchRes = await translateChunk(chunks[idx]);
      if (batchRes.length > 0 && !opts.signal?.aborted) {
        results.push(...batchRes);
        opts.onBatchDone?.(batchRes);
      }
    }
  });
  await Promise.all(workers);

  return { results, to, engine };
}

/** 将网页纯文本/长文档切分为适合双语对照展示的语义段落 */
export function splitReadableBlocks(rawText: string, maxBlocks = 60): BatchTranslateItem[] {
  const lines = String(rawText ?? '')
    .replace(/\r\n/g, '\n')
    .split(/\n{1,}/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 6);

  const merged: string[] = [];
  for (const ln of lines) {
    if (ln.length > 520) {
      const pieces = ln.match(/[^.!?。！？]+[.!?。！？]?/g) ?? [ln];
      let buf = '';
      for (const p of pieces) {
        if (buf && buf.length + p.length > 420) {
          merged.push(buf.trim());
          buf = p;
        } else {
          buf += p;
        }
      }
      if (buf.trim()) merged.push(buf.trim());
    } else {
      merged.push(ln);
    }
    if (merged.length >= maxBlocks) break;
  }

  return merged.slice(0, maxBlocks).map((text, i) => ({ id: `blk_${i + 1}`, text }));
}

export function buildTranslateTool(deps: TranslateDeps): ToolDef {
  return {
    name: 'translate',
    label: '多语翻译',
    description:
      '将文本在中文、英文、日语、韩语、法语、德语、西班牙语、俄语之间互译（自动遵循用户的默认目标语言与引擎偏好），或直接翻译指定网页/当前轻浏览器页面。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要翻译的文本（若仅翻译当前网页或指定 url 可省略）' },
        url: { type: 'string', description: '可选：要整页翻译的网址，或传 "current" 翻译当前已打开的轻浏览器网页' },
        to: { type: 'string', description: '目标语种代码：zh/en/jp/kor/fra/de/spa/ru（省略则采用用户默认翻译语言）' },
        from: { type: 'string', description: '源语种代码，默认 auto' },
      },
    },
    capability: 'translate',
    risk: 'read',
    summary: (a) => String(a.url ? `译页 ${a.url}` : a.text ?? '').slice(0, 40),
    run: async (a): Promise<ToolOutput> => {
      if (typeof a.url === 'string' && a.url.trim() && deps.translatePage) {
        const out = await deps.translatePage({
          url: a.url.trim(),
          to: typeof a.to === 'string' ? a.to : undefined,
        });
        return typeof out === 'string' ? { text: out } : out;
      }
      const r = await runTranslate(deps, {
        text: String(a.text ?? ''),
        from: typeof a.from === 'string' ? a.from : 'auto',
        to: typeof a.to === 'string' ? a.to : undefined,
      });
      return {
        text: r.dst,
        card: {
          kind: 'kv',
          title: `翻译（${r.engine === 'baidu' ? '百度' : '大模型'} → ${langLabelOf(r.to)}）`,
          data: {
            entries: [
              { label: '原文', value: r.src.slice(0, 200) },
              { label: '译文', value: r.dst.slice(0, 600) },
            ],
          },
        },
      };
    },
  };
}
