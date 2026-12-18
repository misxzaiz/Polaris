/**
 * 多语翻译纯核心：
 * - 默认支持「当前已配大模型直译」（免额外部署 Key，开箱即用）；
 * - 同时支持「百度翻译 API」（内置纯 JS MD5 签名，经 /~relay 直连免 CORS）；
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

export interface TranslateDeps {
  kv: LedgerKv;
  relay: (req: RelayRequest) => Promise<Response>;
  aiComplete: (prompt: string, system: string) => Promise<string>;
}

export async function runTranslate(
  deps: TranslateDeps,
  params: { text: string; from?: string; to?: string; engine?: 'auto' | 'llm' | 'baidu' },
): Promise<TranslateHistoryItem> {
  const src = params.text.trim();
  if (!src) throw new Error('翻译文本不能为空');
  const from = params.from || 'auto';
  const to = detectTargetLang(src, params.to);
  const cfg = (await deps.kv.get('baiduConfig')) as Partial<BaiduTranslateConfig> | undefined;
  const hasBaidu = !!(cfg?.appId && cfg?.secretKey);
  const useBaidu = params.engine === 'baidu' || (params.engine !== 'llm' && hasBaidu);

  let dst = '';
  let engine: 'llm' | 'baidu' = 'llm';

  if (useBaidu) {
    if (!hasBaidu) throw new Error('未配置百度翻译 AppID 与密钥');
    const salt = String(Date.now());
    const sign = md5Hex(`${cfg!.appId}${src}${salt}${cfg!.secretKey}`);
    const qs = new URLSearchParams({
      q: src,
      from,
      to,
      appid: cfg!.appId!,
      salt,
      sign,
    });
    const res = await deps.relay({
      url: `https://fanyi-api.baidu.com/api/trans/vip/translate?${qs.toString()}`,
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeoutMs: 15_000,
    });
    if (!res.ok) throw new Error(`百度翻译返回 HTTP ${res.status}`);
    const j = (await res.json()) as { error_code?: string; error_msg?: string; trans_result?: Array<{ dst?: string }> };
    if (j.error_code) throw new Error(`百度翻译报错(${j.error_code})：${j.error_msg || '请检查 AppID/密钥或余额'}`);
    dst = (j.trans_result ?? []).map((x) => x.dst ?? '').join('\n').trim();
    engine = 'baidu';
  } else {
    const langName = TRANSLATE_LANGS.find((l) => l.code === to)?.label ?? to;
    dst = (await deps.aiComplete(
      src,
      `你是专业翻译引擎。将用户输入精准自然地翻译为${langName}，只输出译文本身，不要加任何解释、前缀或引号。`,
    )).trim();
    engine = 'llm';
  }

  if (!dst) throw new Error('翻译未返回结果');
  const item: TranslateHistoryItem = {
    id: `tr_${Date.now().toString(36)}`,
    src,
    dst,
    from,
    to,
    engine,
    at: Date.now(),
  };
  const prev = await deps.kv.get('history');
  const list = [item, ...(Array.isArray(prev) ? (prev as TranslateHistoryItem[]) : [])].slice(0, 50);
  await deps.kv.set('history', list);
  return item;
}

export function buildTranslateTool(deps: TranslateDeps): ToolDef {
  return {
    name: 'translate',
    label: '多语翻译',
    description: '将文本在中文、英文、日语、韩语、法语、德语、西班牙语、俄语之间互译（自动支持百度翻译或大模型直译），并存入历史。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要翻译的文本' },
        to: { type: 'string', description: '目标语种代码：zh/en/jp/kor/fra/de/spa/ru（省略则中英自动互译）' },
        from: { type: 'string', description: '源语种代码，默认 auto' },
      },
      required: ['text'],
    },
    capability: 'translate',
    risk: 'read',
    summary: (a) => String(a.text ?? '').slice(0, 40),
    run: async (a): Promise<ToolOutput> => {
      const r = await runTranslate(deps, {
        text: String(a.text ?? ''),
        from: typeof a.from === 'string' ? a.from : 'auto',
        to: typeof a.to === 'string' ? a.to : undefined,
      });
      return {
        text: r.dst,
        card: {
          kind: 'kv',
          title: `翻译（${r.engine === 'baidu' ? '百度' : '大模型'} → ${r.to}）`,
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
