/**
 * 语音转文字（STT）纯核心：
 * - 纯字节构造标准 multipart/form-data（不依赖浏览器 FormData，Node 与 Android WebView 零差异）
 * - 通过 bridge.relay({ bodyBase64 }) 调用 OpenAI 兼容 /audio/transcriptions（免 CORS，支持硅基流动免费 SenseVoiceSmall / 智谱 / OpenAI / 本地 Whisper）
 */
import type { RelayRequest } from './bridge.ts';
import type { SttConfig } from './settings.ts';

export interface SttPreset {
  name: string;
  baseUrl: string;
  model: string;
  hint: string;
}

export const STT_PRESETS: SttPreset[] = [
  {
    name: '硅基流动（免费 SenseVoice）',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'FunAudioLLM/SenseVoiceSmall',
    hint: '中文识别精准且免费额度充裕',
  },
  {
    name: '智谱 GLM-ASR',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-asr',
    hint: '智谱开放平台语音识别',
  },
  {
    name: 'OpenAI Whisper',
    baseUrl: 'https://api.openai.com/v1',
    model: 'whisper-1',
    hint: '标准 OpenAI / 中转站接口',
  },
  {
    name: '本地 Whisper / Faster-Whisper',
    baseUrl: 'http://192.168.1.10:8000/v1',
    model: 'whisper-1',
    hint: '局域网自部署服务（API Key 可留空）',
  },
];

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 将 Float32 音频帧降采样并量化为 16-bit 小端 PCM Int16Array（供浏览器端实时切片封装 WAV 使用） */
export function downsampleToPcm16(input: Float32Array, srcRate: number, dstRate = 16_000): Int16Array {
  if (!input.length) return new Int16Array(0);
  if (srcRate <= 0 || srcRate === dstRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return out;
  }
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  let pos = 0;
  for (let i = 0; i < outLen; i++) {
    const nextPos = Math.min(input.length, Math.round((i + 1) * ratio));
    let sum = 0;
    let cnt = 0;
    for (let j = pos; j < nextPos; j++) {
      sum += input[j];
      cnt += 1;
    }
    pos = nextPos;
    const avg = cnt > 0 ? sum / cnt : 0;
    const s = Math.max(-1, Math.min(1, avg));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/** 给原始 16-bit Mono PCM 字节拼装标准 44 字节 RIFF/WAV 头（零外部依赖，Whisper/SenseVoice/GLM-ASR 原生支持） */
export function encodePcm16ToWav(pcmBytes: Uint8Array, sampleRate = 16_000, channels = 1): Uint8Array {
  const dataLen = pcmBytes.byteLength;
  const buf = new ArrayBuffer(44 + dataLen);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string): void => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) >> 3;
  const byteRate = sampleRate * blockAlign;

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, 'data');
  view.setUint32(40, dataLen, true);
  new Uint8Array(buf, 44).set(pcmBytes);
  return new Uint8Array(buf);
}

export interface MultipartAudioInput {
  bytes: Uint8Array;
  filename: string;
  mime: string;
  model: string;
  language?: string;
  boundary?: string;
}

/** 组装标准 multipart/form-data 二进制请求体（用于 /audio/transcriptions）。 */
export function buildMultipartAudioBody(input: MultipartAudioInput): {
  contentType: string;
  bytes: Uint8Array;
  base64: string;
} {
  const boundary = input.boundary || `----PolarisAudio${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const enc = new TextEncoder();
  const safeName = (input.filename || 'voice.m4a').replace(/["\r\n]/g, '_');
  const mime = input.mime || 'audio/mp4';
  const chunks: Uint8Array[] = [];

  const pushTextField = (name: string, value: string): void => {
    chunks.push(
      enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
    );
  };

  chunks.push(
    enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mime}\r\n\r\n`,
    ),
  );
  chunks.push(input.bytes);
  chunks.push(enc.encode('\r\n'));

  if (input.model.trim()) pushTextField('model', input.model.trim());
  if (input.language?.trim()) pushTextField('language', input.language.trim());
  pushTextField('response_format', 'json');
  chunks.push(enc.encode(`--${boundary}--\r\n`));

  const total = chunks.reduce((a, c) => a + c.length, 0);
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.length;
  }
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    bytes: merged,
    base64: bytesToBase64(merged),
  };
}

export function sttUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/audio\/transcriptions(\?.*)?$/i.test(clean)) return clean;
  return `${clean}/audio/transcriptions`;
}

/** 清洗 SenseVoice / Whisper 等 STT 偶发夹带的控制/情感标签与多余空白 */
export function cleanSttText(raw: string): string {
  return String(raw ?? '')
    .replace(/<\|[^|>]{1,24}\|>/g, '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** 滑窗分段拼接去重：消除相邻音频重叠窗（240~320ms）导致的首尾 1~6 字重复与多余标点 */
export function mergeOverlapText(committed: string, nextPiece: string): string {
  const a = cleanSttText(committed);
  const b = cleanSttText(nextPiece);
  if (!a) return b;
  if (!b) return a;

  const stripTailPunc = (s: string): string => s.replace(/[，。！？、,.!?;；:\s]+$/u, '');
  const aCore = stripTailPunc(a);
  const maxOverlap = Math.min(8, aCore.length, b.length);
  let overlap = 0;
  for (let len = maxOverlap; len >= 1; len--) {
    const suffix = aCore.slice(-len).toLowerCase();
    const prefix = b.slice(0, len).toLowerCase();
    if (suffix === prefix) {
      overlap = len;
      break;
    }
  }
  const rest = overlap > 0 ? b.slice(overlap).replace(/^[，。！？、,.!?;；\s]+/u, '') : b;
  if (!rest) return a;
  const needSpace = /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(rest);
  return needSpace ? `${a} ${rest}` : `${a}${rest}`;
}

export async function transcribeAudio(
  cfg: SttConfig,
  relay: (req: RelayRequest) => Promise<Response>,
  audio: { bytes: Uint8Array; filename: string; mime: string },
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  const url = sttUrl(cfg.baseUrl);
  if (!url) throw new Error('尚未配置语音识别（STT）接口地址');
  if (!audio.bytes.length) throw new Error('录音内容为空');

  const { contentType, base64 } = buildMultipartAudioBody({
    bytes: audio.bytes,
    filename: audio.filename,
    mime: audio.mime,
    model: cfg.model || 'FunAudioLLM/SenseVoiceSmall',
    language: cfg.language || 'zh',
  });

  const headers: Record<string, string> = {
    'Content-Type': contentType,
    Accept: 'application/json',
  };
  if (cfg.apiKey.trim()) headers.Authorization = `Bearer ${cfg.apiKey.trim()}`;

  const res = await relay({
    url,
    method: 'POST',
    headers,
    bodyBase64: base64,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs ?? 0,
  });
  const raw = await res.text().catch(() => '');
  if (!res.ok) {
    let detail = raw.slice(0, 180);
    try {
      const j = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
      detail = (typeof j.error === 'string' ? j.error : j.error?.message) || j.message || detail;
    } catch { /* 保留原文 */ }
    throw new Error(`语音转写返回 ${res.status}：${detail || '服务报错'}`);
  }
  try {
    const j = JSON.parse(raw) as { text?: string; result?: string };
    const text = cleanSttText(String(j.text ?? j.result ?? ''));
    if (!text) throw new Error('没有识别到有效语音内容');
    return text;
  } catch (e) {
    if (e instanceof Error && e.message === '没有识别到有效语音内容') throw e;
    const plain = cleanSttText(raw);
    if (plain) return plain;
    throw new Error('语音转写返回内容为空');
  }
}
