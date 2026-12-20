/**
 * 纯手机端直连画图模型客户端（兼容 OpenAI /images/generations 协议）：
 * - 零电脑服务依赖：直接经宿主 /~relay 调用上游生图接口；
 * - 兼容 b64_json 与 url 两种返回格式（url 自动经中继下载转 dataUrl 落本地 IDB）；
 * - 支持参考图图生图（同时兼容 reference_image / image 参考图字段，适配主流聚合网关与 CogView/Flux 等图生图管线）。
 */
import type { RelayRequest } from './bridge.ts';
import { bytesToBase64 } from './capabilities.ts';
import { ModelError } from './providers/openai.ts';

export type ImageRefFieldMode = 'reference_image' | 'image' | 'both';

export interface ImageGenConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  size?: string;
  /** 图生图参考图字段：默认 reference_image（兼容主流中转网关），可切 image（直连原生图生图接口）或 both */
  refImageField?: ImageRefFieldMode;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface ImageGenRequest {
  prompt: string;
  size?: string;
  n?: number;
  /** 可选参考图 dataUrl（data:image/...;base64,...），启用图生图保持形象一致 */
  referenceImage?: string;
  signal?: AbortSignal;
}

export interface GeneratedImage {
  dataUrl: string;
  mime: string;
  revisedPrompt?: string;
}

export function imagesEndpointUrl(baseUrl: string): string {
  const b = baseUrl.trim().replace(/\/+$/, '');
  if (!b) return '';
  if (/\/images\/generations(\?.*)?$/i.test(b)) return b;
  if (/\/(chat\/completions|responses|messages)(\?.*)?$/i.test(b)) {
    return b.replace(/\/(chat\/completions|responses|messages)(\?.*)?$/i, '/images/generations');
  }
  return `${b}/images/generations`;
}

export async function generateImages(
  cfg: ImageGenConfig,
  relay: (req: RelayRequest) => Promise<Response>,
  req: ImageGenRequest,
): Promise<GeneratedImage[]> {
  const url = imagesEndpointUrl(cfg.baseUrl);
  if (!url) throw new Error('尚未配置画图模型接口地址（请在「画廊 → 配置」或「模型服务」中选择/填写画图模型）');
  const prompt = req.prompt.trim();
  if (!prompt) throw new Error('缺少画面描述 prompt');

  const n = Math.min(4, Math.max(1, Math.round(req.n ?? 1)));
  const size = (req.size || cfg.size || '1024x1024').trim();
  const refField: ImageRefFieldMode = cfg.refImageField ?? 'reference_image';
  const refPayload: Record<string, unknown> = req.referenceImage
    ? refField === 'image'
      ? { image: req.referenceImage }
      : refField === 'both'
        ? { image: req.referenceImage, reference_image: req.referenceImage }
        : { reference_image: req.referenceImage }
    : {};
  const modelName = cfg.model.trim() || 'dall-e-3';
  const body: Record<string, unknown> = {
    model: modelName,
    prompt,
    n,
    ...(size ? { size } : {}),
    response_format: 'b64_json',
    ...refPayload,
  };

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
    ...(cfg.headers ?? {}),
  };

  const resp = await relay({
    url,
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: req.signal,
    // 默认 120 秒兜底，防止生图上游半开连接永久挂死；用户配置了正数超时时按用户配置执行
    timeoutMs: cfg.timeoutMs && cfg.timeoutMs > 0 ? cfg.timeoutMs : 120_000,
  });
  const raw = await resp.text();
  if (!resp.ok) {
    let detail = raw.slice(0, 200);
    try {
      const j = JSON.parse(raw) as { error?: { message?: string }; message?: string };
      detail = j.error?.message || j.message || detail;
    } catch {
      /* ignore */
    }
    const meta = `${url} · model=${modelName}${req.referenceImage ? ` · ref=${refField}` : ''}`;
    throw new ModelError(`画图模型返回 HTTP ${resp.status}：${detail} [${meta}]`, resp.status, raw);
  }

  let parsed: { data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }> };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`画图模型返回了无法解析的响应：${raw.slice(0, 120)}`);
  }

  const out: GeneratedImage[] = [];
  for (const item of parsed.data ?? []) {
    if (item.b64_json) {
      out.push({
        dataUrl: item.b64_json.startsWith('data:') ? item.b64_json : `data:image/png;base64,${item.b64_json}`,
        mime: 'image/png',
        revisedPrompt: item.revised_prompt,
      });
    } else if (item.url) {
      const imgRes = await relay({ url: item.url, method: 'GET', headers: {}, signal: req.signal, timeoutMs: 60_000 });
      if (!imgRes.ok) throw new Error(`下载生成图片失败 HTTP ${imgRes.status}`);
      const mime = (imgRes.headers.get('content-type') || 'image/png').split(';')[0].trim();
      const buf = new Uint8Array(await imgRes.arrayBuffer());
      out.push({
        dataUrl: `data:${mime};base64,${bytesToBase64(buf)}`,
        mime,
        revisedPrompt: item.revised_prompt,
      });
    }
  }
  if (!out.length) throw new Error('画图模型没有返回有效图片数据');
  return out;
}
