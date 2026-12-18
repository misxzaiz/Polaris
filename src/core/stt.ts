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
    const text = String(j.text ?? j.result ?? '').trim();
    if (!text) throw new Error('没有识别到有效语音内容');
    return text;
  } catch (e) {
    if (e instanceof Error && e.message === '没有识别到有效语音内容') throw e;
    const plain = raw.trim();
    if (plain) return plain;
    throw new Error('语音转写返回内容为空');
  }
}
