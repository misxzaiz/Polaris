/**
 * 多源语音合成（TTS）核心层（纯逻辑，零 React 依赖，前后端与单测共用）：
 * - native  ：Android 原生 TextToSpeech（零流量、支持词级 onRangeStart）
 * - openai  ：OpenAI 兼容 /v1/audio/speech（覆盖 OpenAI / 中转 / SiliconFlow / 局域网 Kokoro / CosyVoice / ChatTTS / Fish-Speech）
 * - mimo    ：小米 MiMo TTS (/chat/completions, audio.format=wav)
 * - custom  ：通用自定义 HTTP 模板（binary 或 json-base64 嵌套路径提取，覆盖 Fish Audio / 火山 / MiniMax / Azure）
 * - browser ：浏览器 speechSynthesis（纯网页兜底）
 *
 * 所有外部请求走 bridge.relay（Android LocalServer 中继零 CORS），不做盲目 400 重试。
 */
import type { NativeBridge } from './bridge.ts';
import { bytesToBase64 } from './stt.ts';

export type TtsProviderType = 'native' | 'openai' | 'mimo' | 'custom' | 'browser';
export type TtsAudioFormat = 'mp3' | 'opus' | 'wav' | 'aac';
export type TtsCodeBlockPolicy = 'announce' | 'skip' | 'read';
export type TtsHighlightMode = 'sentence' | 'block' | 'off';
export type TtsOrbMode = 'auto' | 'always' | 'off';

export interface TtsReplacementRule {
  pattern: string;
  replace: string;
}

export interface TtsProviderConfig {
  id: string;
  name: string;
  type: TtsProviderType;
  baseUrl: string;
  apiKey: string;
  model: string;
  voice: string;
  format: TtsAudioFormat;
  /** 自定义 HTTP 模板专用字段 */
  method?: string;
  headers?: Record<string, string>;
  bodyTemplate?: string;
  responseType?: 'binary' | 'json-base64';
  responsePath?: string;
}

export interface TtsConfig {
  activeProviderId: string;
  providers: TtsProviderConfig[];
  rate: number;
  pitch: number;
  volume: number;
  sentencePauseMs: number;
  paragraphPauseMs: number;
  prefetchDepth: number;
  style: string;
  includeUser: boolean;
  userVoice: string;
  codeBlockPolicy: TtsCodeBlockPolicy;
  skipTables: boolean;
  skipSceneTags: boolean;
  customReplacements: TtsReplacementRule[];
  highlightMode: TtsHighlightMode;
  autoScroll: boolean;
  continuous: boolean;
  tapToPlay: boolean;
  autoPlayNewTurns: boolean;
  sleepMinutes: number;
  sleepRounds: number;
  /** 语音×无限模式悬浮球显隐策略：auto=播/跑时现身 | always=对话页常驻 | off=关闭 */
  orbMode: TtsOrbMode;
  roleVoices: Record<string, { providerId?: string; voice?: string; rate?: number }>;
}

export const TTS_PRESETS: Array<{
  name: string;
  hint: string;
  patch: Partial<TtsProviderConfig>;
}> = [
  {
    name: '小米 MiMo',
    hint: '中文自然、支持风格指令（需 MiMo Key）',
    patch: { type: 'mimo', baseUrl: 'https://api.xiaomimimo.com/v1', model: 'mimo-v2.5-tts', voice: '冰糖', format: 'wav' },
  },
  {
    name: '硅基流动 CosyVoice',
    hint: 'SiliconFlow OpenAI 兼容 /audio/speech',
    patch: { type: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/CosyVoice2-0.5B', voice: 'FunAudioLLM/CosyVoice2-0.5B:anna', format: 'mp3' },
  },
  {
    name: 'OpenAI TTS',
    hint: 'OpenAI 官方或兼容中转',
    patch: { type: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'tts-1', voice: 'nova', format: 'mp3' },
  },
  {
    name: '本地 Kokoro',
    hint: '局域网自建 Kokoro-FastAPI（免 Key）',
    patch: { type: 'openai', baseUrl: 'http://192.168.1.100:8880/v1', model: 'kokoro', voice: 'zf_xiaobei', format: 'mp3' },
  },
  {
    name: '自定义 HTTP',
    hint: '适配 Fish Audio / 火山 / MiniMax / Azure 等任意接口',
    patch: {
      type: 'custom',
      baseUrl: 'http://192.168.1.100:9000/tts',
      model: '',
      voice: 'default',
      format: 'mp3',
      method: 'POST',
      headers: { Authorization: 'Bearer {{apiKey}}' },
      bodyTemplate: '{"text":"{{text}}","voice":"{{voice}}","speed":{{speed}}}',
      responseType: 'binary',
      responsePath: 'audio',
    },
  },
];

export const DEFAULT_TTS_PROVIDERS: TtsProviderConfig[] = [
  {
    id: 'native',
    name: '手机系统语音（离线）',
    type: 'native',
    baseUrl: '',
    apiKey: '',
    model: '',
    voice: '',
    format: 'mp3',
  },
  {
    id: 'openai',
    name: 'OpenAI 兼容 / 本地 TTS',
    type: 'openai',
    baseUrl: '',
    apiKey: '',
    model: 'tts-1',
    voice: 'nova',
    format: 'mp3',
  },
  {
    id: 'mimo',
    name: '小米 MiMo TTS',
    type: 'mimo',
    baseUrl: 'https://api.xiaomimimo.com/v1',
    apiKey: '',
    model: 'mimo-v2.5-tts',
    voice: '冰糖',
    format: 'wav',
  },
];

export const DEFAULT_TTS: TtsConfig = {
  activeProviderId: 'native',
  providers: DEFAULT_TTS_PROVIDERS.map((p) => ({ ...p })),
  rate: 1.0,
  pitch: 1.0,
  volume: 1.0,
  sentencePauseMs: 220,
  paragraphPauseMs: 420,
  prefetchDepth: 2,
  style: '',
  includeUser: false,
  userVoice: '',
  codeBlockPolicy: 'announce',
  skipTables: true,
  skipSceneTags: true,
  customReplacements: [],
  highlightMode: 'sentence',
  autoScroll: true,
  continuous: true,
  tapToPlay: false,
  autoPlayNewTurns: false,
  sleepMinutes: 0,
  sleepRounds: 0,
  orbMode: 'auto',
  roleVoices: {},
};

export function formatToMime(fmt: string): string {
  const f = String(fmt || 'mp3').toLowerCase();
  if (f === 'wav') return 'audio/wav';
  if (f === 'opus') return 'audio/ogg; codecs=opus';
  if (f === 'aac') return 'audio/aac';
  return 'audio/mpeg';
}

export function getByPath(obj: unknown, pathStr: string): unknown {
  if (!pathStr || !obj || typeof obj !== 'object') return undefined;
  let cur: unknown = obj;
  for (const seg of pathStr.split('.').filter(Boolean)) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

export function renderTtsTemplate(tpl: string, vars: Record<string, string>, escapeJson = false): string {
  return String(tpl ?? '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, k: string) => {
    const val = String(vars[k] ?? '');
    if (!escapeJson) return val;
    return JSON.stringify(val).slice(1, -1);
  });
}

/** FNV-1a 64-bit 组合哈希（同步、零依赖，用于句级音频缓存键） */
export function ttsCacheKey(params: {
  providerId: string;
  type: string;
  baseUrl: string;
  model: string;
  voice: string;
  style: string;
  speed: number;
  format: string;
  text: string;
}): string {
  const raw = [
    params.providerId,
    params.type,
    params.baseUrl,
    params.model,
    params.voice,
    params.style,
    String(params.speed),
    params.format,
    params.text,
  ].join('|');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export interface SynthAudioResult {
  base64: string;
  mime: string;
  ext: TtsAudioFormat;
  bytes: number;
  cached?: boolean;
}

export async function synthesizeExternalTts(
  provider: TtsProviderConfig,
  req: { text: string; voice?: string; style?: string; speed?: number; format?: TtsAudioFormat; signal?: AbortSignal },
  relay: NativeBridge['relay'],
): Promise<SynthAudioResult> {
  const text = String(req.text ?? '').trim();
  if (!text) throw new Error('合成文本不能为空');
  const voice = String(req.voice || provider.voice || '').trim();
  const style = String(req.style ?? '').trim().slice(0, 500);
  const speed = Math.max(0.25, Math.min(4.0, Number(req.speed ?? 1.0) || 1.0));
  const ext: TtsAudioFormat = req.format || provider.format || (provider.type === 'mimo' ? 'wav' : 'mp3');

  if (provider.type === 'mimo') {
    const base = provider.baseUrl.trim().replace(/\/+$/g, '') || 'https://api.xiaomimimo.com/v1';
    if (!provider.apiKey.trim()) throw new Error('请先填写 MiMo API Key');
    const messages: Array<{ role: string; content: string }> = [];
    if (style) messages.push({ role: 'user', content: style });
    messages.push({ role: 'assistant', content: text });
    const resp = await relay({
      url: `${base}/chat/completions`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: provider.model.trim() || 'mimo-v2.5-tts',
        messages,
        audio: { format: 'wav', voice: voice || 'mimo_default' },
        stream: false,
      }),
      signal: req.signal,
      timeoutMs: 90_000,
    });
    const raw = await resp.text();
    if (!resp.ok) throw new Error(`MiMo TTS 失败 (${resp.status}): ${raw.slice(0, 180)}`);
    const j = JSON.parse(raw) as { choices?: Array<{ message?: { audio?: { data?: string } } }> };
    const b64 = j.choices?.[0]?.message?.audio?.data;
    if (!b64) throw new Error('MiMo 响应缺少 audio.data');
    return { base64: b64, mime: 'audio/wav', ext: 'wav', bytes: Math.floor((b64.length * 3) / 4) };
  }

  if (provider.type === 'openai') {
    const rawBase = provider.baseUrl.trim().replace(/\/+$/g, '');
    if (!rawBase) throw new Error('请先填写外部 TTS 接口地址（baseUrl）');
    const url = rawBase.endsWith('/audio/speech') ? rawBase : `${rawBase}/audio/speech`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (provider.apiKey.trim()) headers.Authorization = `Bearer ${provider.apiKey.trim()}`;
    const payload: Record<string, unknown> = {
      model: provider.model.trim() || 'tts-1',
      input: text,
      voice: voice || 'alloy',
      response_format: ext,
      speed,
    };
    if (style) payload.instructions = style;
    const resp = await relay({
      url,
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: req.signal,
      timeoutMs: 90_000,
    });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      throw new Error(`外部 TTS 失败 (${resp.status}): ${errTxt.slice(0, 180)}`);
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.length < 32) throw new Error('外部 TTS 返回空音频');
    return { base64: bytesToBase64(bytes), mime: formatToMime(ext), ext, bytes: bytes.length };
  }

  if (provider.type === 'custom') {
    const vars: Record<string, string> = {
      text,
      voice,
      speed: String(speed),
      style,
      format: ext,
      model: provider.model || '',
      apiKey: provider.apiKey || '',
    };
    const url = renderTtsTemplate(provider.baseUrl, vars, false).trim();
    if (!url) throw new Error('自定义 TTS 缺少请求地址');
    const method = (provider.method || 'POST').toUpperCase();
    const headers: Record<string, string> = {};
    if (provider.headers) {
      for (const [k, v] of Object.entries(provider.headers)) {
        if (k.trim()) headers[k.trim()] = renderTtsTemplate(v, vars, false);
      }
    }
    if (!headers['Content-Type'] && !headers['content-type'] && method !== 'GET') {
      headers['Content-Type'] = 'application/json';
    }
    const body = method !== 'GET' && method !== 'HEAD'
      ? renderTtsTemplate(provider.bodyTemplate || '{"text":"{{text}}","voice":"{{voice}}"}', vars, true)
      : undefined;
    const resp = await relay({ url, method, headers, body, signal: req.signal, timeoutMs: 90_000 });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      throw new Error(`自定义 TTS 失败 (${resp.status}): ${errTxt.slice(0, 180)}`);
    }
    if (provider.responseType === 'json-base64') {
      const j = await resp.json();
      const hit = getByPath(j, provider.responsePath || 'audio');
      if (typeof hit !== 'string' || !hit) throw new Error(`响应未找到音频字段 (${provider.responsePath || 'audio'})`);
      const clean = hit.includes(',') ? hit.slice(hit.indexOf(',') + 1) : hit;
      return { base64: clean, mime: formatToMime(ext), ext, bytes: Math.floor((clean.length * 3) / 4) };
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.length < 32) throw new Error('自定义 TTS 返回空音频');
    return { base64: bytesToBase64(bytes), mime: formatToMime(ext), ext, bytes: bytes.length };
  }

  throw new Error(`不支持的外部 TTS 类型: ${provider.type}`);
}

/** 轻量 IndexedDB 句级音频 LRU 缓存（上限 80MB / 400 条，重听零流量；无 IDB 时退化内存 Map） */
const DB_NAME = 'polaris-tts-cache-v1';
const STORE_NAME = 'clips';
const MAX_CACHE_BYTES = 80 * 1024 * 1024;
const MAX_CACHE_ITEMS = 400;

interface CacheRecord {
  key: string;
  base64: string;
  mime: string;
  ext: TtsAudioFormat;
  bytes: number;
  at: number;
}

export class TtsAudioCache {
  private mem = new Map<string, CacheRecord>();
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  private openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve) => {
        try {
          const req = indexedDB.open(DB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME, { keyPath: 'key' });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return this.dbPromise;
  }

  async get(key: string): Promise<SynthAudioResult | null> {
    const hitMem = this.mem.get(key);
    if (hitMem) {
      hitMem.at = Date.now();
      return { base64: hitMem.base64, mime: hitMem.mime, ext: hitMem.ext, bytes: hitMem.bytes, cached: true };
    }
    const db = await this.openDb();
    if (!db) return null;
    return await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => {
          const rec = req.result as CacheRecord | undefined;
          if (!rec?.base64) { resolve(null); return; }
          this.mem.set(key, { ...rec, at: Date.now() });
          if (this.mem.size > 40) {
            const oldest = this.mem.keys().next().value;
            if (oldest) this.mem.delete(oldest);
          }
          resolve({ base64: rec.base64, mime: rec.mime, ext: rec.ext, bytes: rec.bytes, cached: true });
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async put(key: string, audio: SynthAudioResult): Promise<void> {
    const rec: CacheRecord = { key, base64: audio.base64, mime: audio.mime, ext: audio.ext, bytes: audio.bytes, at: Date.now() };
    this.mem.set(key, rec);
    if (this.mem.size > 40) {
      const oldest = this.mem.keys().next().value;
      if (oldest) this.mem.delete(oldest);
    }
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(rec);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
    void this.evict(db);
  }

  private async evict(db: IDBDatabase): Promise<void> {
    try {
      const items: Array<{ key: string; bytes: number; at: number }> = await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () => {
          const all = (req.result as CacheRecord[]) ?? [];
          resolve(all.map((r) => ({ key: r.key, bytes: r.bytes || 0, at: r.at || 0 })));
        };
        req.onerror = () => resolve([]);
      });
      let total = items.reduce((s, x) => s + x.bytes, 0);
      if (total <= MAX_CACHE_BYTES && items.length <= MAX_CACHE_ITEMS) return;
      items.sort((a, b) => a.at - b.at);
      const toDelete: string[] = [];
      let count = items.length;
      for (const it of items) {
        if (total <= MAX_CACHE_BYTES && count <= MAX_CACHE_ITEMS) break;
        toDelete.push(it.key);
        total -= it.bytes;
        count -= 1;
      }
      if (!toDelete.length) return;
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const k of toDelete) store.delete(k);
    } catch { /* ignore */ }
  }
}

export const ttsAudioCache = new TtsAudioCache();
