/**
 * 独立图片识别引擎（look 识图工具）：
 * - 当当前对话模型不支持看图（如 DeepSeek / 纯文本模型），或 AI 需要查看临时文件/画廊/截屏/网络图片时，
 *   通过 look(path, prompt?) 调用独立的视觉模型识别图片并返回纯文本描述；
 * - 支持独立配置专用视觉模型（settings.vision：可选任意已配供应商下的模型，或独立自定义端点/Key）；
 * - 未指定时自动从已启用供应商中优选所有 capabilities.vision === true 的模型，并带失败软冷却退避（10→20→40 分钟）自动切候选；
 * - 原生兼容 OpenAI 与 Anthropic 双协议，经 bridge.relay 转发零 CORS 限制。
 */
import type { RelayRequest } from './bridge.ts';
import type { ToolDef, ToolOutput } from './loop.ts';
import { chat as chatOpenai } from './providers/openai.ts';
import { chat as chatAnthropic } from './providers/anthropic.ts';
import { runWithKeyFailover } from './provider-keys.ts';
import { inferModelCapabilities } from './model-catalog.ts';
import {
  DEFAULT_FAILOVER_STATUS_CODES,
  DEFAULT_VISION_CONFIG,
  effectiveProtocol,
  getProviderModels,
  normalizeProviderKeys,
  toModelConfig,
  type Provider,
  type Settings,
  type VisionConfig,
} from './settings.ts';
import type { GalleryItemDoc, WireMessage } from './types.ts';
import { readTempFile, type TempKv } from './temp-files.ts';

export { DEFAULT_VISION_CONFIG, type VisionConfig };

export interface VisionCandidate {
  key: string;
  label: string;
  protocol: 'openai' | 'anthropic';
  provider: Provider;
  modelId: string;
}

const COOL_BASE_MS = 10 * 60 * 1000;
const COOL_MAX_MS = 40 * 60 * 1000;
const coolMap = new Map<string, { until: number; streak: number }>();

export function resetVisionCooldown(): void {
  coolMap.clear();
}

function isSoftFail(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const st = Number((err as { status?: number }).status || 0);
    if (st === 401 || st === 402 || st === 403 || st === 429) return true;
  }
  const msg = err instanceof Error
    ? `${err.message} ${String((err as { body?: string }).body || '')}`
    : String(err);
  return /余额不足|无可用资源包|insufficient|billing|限额|限流|频繁|rate.?limit|配额|quota|401|403|429|密[钥匙]/i.test(msg);
}

function noteFail(key: string, err: unknown): void {
  if (!isSoftFail(err)) return;
  const prev = coolMap.get(key);
  const streak = (prev?.streak ?? 0) + 1;
  coolMap.set(key, { streak, until: Date.now() + Math.min(COOL_MAX_MS, COOL_BASE_MS * 2 ** (streak - 1)) });
}

function noteOk(key: string): void {
  coolMap.delete(key);
}

/** 按优先级列出全部可用视觉模型候选：显式指定 > 独立自定义视觉端点 > 供应商激活模型带 vision > 其余带 vision 的模型 */
export function resolveVisionCandidates(settings: Settings): VisionCandidate[] {
  const out: VisionCandidate[] = [];
  const seen = new Set<string>();
  const push = (c: VisionCandidate): void => {
    if (seen.has(c.key)) return;
    seen.add(c.key);
    out.push(c);
  };

  const vc = settings.vision ?? DEFAULT_VISION_CONFIG;

  // 1. 显式指定供应商 + 模型
  if (vc.providerId && vc.modelId) {
    const p = settings.providers.find((x) => x.id === vc.providerId && x.enabled !== false && !!x.baseUrl);
    if (p) {
      const m = getProviderModels(p).find((x) => x.id === vc.modelId);
      push({
        key: `${p.baseUrl}|${vc.modelId}`,
        label: m?.label || vc.modelId,
        protocol: effectiveProtocol(p, m),
        provider: p,
        modelId: vc.modelId,
      });
    }
  }

  // 2. 独立自定义视觉接口
  if (vc.baseUrl.trim() && vc.model.trim()) {
    const customKeys = normalizeProviderKeys(undefined, vc.apiKey.trim());
    const customProvider: Provider = {
      id: '__vision_custom__',
      name: '自定义识图服务',
      baseUrl: vc.baseUrl.trim(),
      apiKey: vc.apiKey.trim(),
      apiKeys: customKeys,
      activeKeyId: customKeys[0]?.id,
      keyFailover: { enabled: false, statusCodes: [...DEFAULT_FAILOVER_STATUS_CODES] },
      model: vc.model.trim(),
      activeModel: vc.model.trim(),
      models: [vc.model.trim()],
      modelConfigs: [],
      vision: true,
      protocol: 'openai',
      chatPath: '/chat/completions',
      headers: {},
      extraBody: {},
      enabled: true,
    };
    push({
      key: `${customProvider.baseUrl}|${customProvider.model}`,
      label: customProvider.model,
      protocol: 'openai',
      provider: customProvider,
      modelId: customProvider.model,
    });
  }

  // 3. 自动扫描：优先 active 模型带 vision 的，再补其余带 vision 的模型
  const actives: VisionCandidate[] = [];
  const rest: VisionCandidate[] = [];
  for (const p of settings.providers) {
    if (p.enabled === false || !p.baseUrl.trim()) continue;
    const models = getProviderModels(p).filter((m) => m.kind !== 'image' && m.capabilities.vision);
    for (const m of models) {
      const cand: VisionCandidate = {
        key: `${p.baseUrl}|${m.id}`,
        label: m.label || m.id,
        protocol: effectiveProtocol(p, m),
        provider: p,
        modelId: m.id,
      };
      if (m.id === (p.activeModel || p.model)) actives.push(cand);
      else rest.push(cand);
    }
  }
  for (const c of [...actives, ...rest]) push(c);

  // 冷却表排序：未在冷却期内的排前面
  const now = Date.now();
  const hot: VisionCandidate[] = [];
  const cooled: VisionCandidate[] = [];
  for (const c of out) {
    const ent = coolMap.get(c.key);
    if (ent && ent.until > now) cooled.push(c);
    else hot.push(c);
  }
  return [...hot, ...cooled];
}

export function describeActiveVisionModel(settings: Settings): string {
  const cands = resolveVisionCandidates(settings);
  if (!cands.length) return '未配置（无看图模型）';
  const vc = settings.vision ?? DEFAULT_VISION_CONFIG;
  const isManual = !!(vc.providerId && vc.modelId) || !!(vc.baseUrl.trim() && vc.model.trim());
  return isManual ? cands[0].label : `自动 · ${cands[0].label}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(s);
}

/** 嗅探图片魔数，缺省返回 null */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (!bytes || bytes.length < 12) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  return null;
}

export interface VisionHost {
  getSettings: () => Settings;
  relay: (req: RelayRequest) => Promise<Response>;
  tempKv: TempKv;
  getGalleryItems: () => GalleryItemDoc[];
}

/** 根据 path（temp:... / gallery:<id> / data:image/... / https://...）解析出图片 mime + base64 */
async function resolveImageInput(host: VisionHost, rawPath: string): Promise<{ mime: string; b64: string; label: string }> {
  const p = rawPath.trim();
  if (!p) throw new Error('缺少图片路径 path');

  // 1. data:image/...;base64,...
  if (/^data:image\/[^;]+;base64,/i.test(p)) {
    const m = /^data:(image\/[^;]+);base64,(.+)$/i.exec(p);
    if (!m) throw new Error('data URL 格式不正确');
    return { mime: m[1].toLowerCase(), b64: m[2], label: '内联图片' };
  }

  // 2. gallery:<id>
  if (p.startsWith('gallery:')) {
    const gid = p.slice(8).trim();
    const item = host.getGalleryItems().find((x) => x.id === gid);
    if (!item) throw new Error(`画廊中找不到图片：${gid}`);
    const m = /^data:(image\/[^;]+);base64,(.+)$/i.exec(item.dataUrl);
    if (!m) throw new Error('画廊图片数据格式异常');
    return { mime: m[1].toLowerCase(), b64: m[2], label: item.scene || gid };
  }

  // 3. https://... 网络图片经中继拉取并转 base64
  if (/^https?:\/\//i.test(p)) {
    const resp = await host.relay({ url: p, method: 'GET', headers: {}, timeoutMs: 25_000 });
    if (!resp.ok) throw new Error(`下载图片失败 HTTP ${resp.status}`);
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength > 15 * 1024 * 1024) throw new Error('网络图片超过 15MB 上限');
    const mime = sniffImageMime(buf) || (resp.headers.get('content-type') || '').split(';')[0].trim() || 'image/jpeg';
    if (!mime.startsWith('image/')) throw new Error(`该链接不是图片（${mime}）`);
    return { mime, b64: bytesToBase64(buf), label: p };
  }

  // 4. 默认按 temp:... 临时文件空间读取
  const found = await readTempFile(host.tempKv, p);
  if (!found) throw new Error(`找不到临时图片：${p}（可先用 temp_files(action="list", kind="image") 查看可用路径）`);
  if (found.meta.kind !== 'image' || !found.content.data) {
    throw new Error(`「${found.meta.path}」不是有效的图片文件（${found.meta.mime}）`);
  }
  return { mime: found.meta.mime || 'image/jpeg', b64: found.content.data, label: found.meta.path };
}

/** 调用独立视觉模型识别图片（带多候选失败切换） */
export async function runVisionLook(
  host: VisionHost,
  input: { path: string; prompt?: string; signal?: AbortSignal },
): Promise<{ text: string; model: string; label: string }> {
  const settings = host.getSettings();
  const candidates = resolveVisionCandidates(settings);
  if (!candidates.length) {
    throw new Error('没有可用的视觉识图模型：请在「设置 → 模型服务」中为某个模型勾选「看图」能力，或单独指定一个「图片识别模型(look)」。');
  }

  const img = await resolveImageInput(host, input.path);
  const askText = (input.prompt || '').trim() || '请详细准确地描述这张图片的内容，包含关键文字、数字、图表数据或界面信息。';
  const wire: WireMessage[] = [
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.b64}` } },
        { type: 'text', text: askText },
      ],
    },
  ];

  let lastErr = '';
  for (const cand of candidates) {
    try {
      const mCfg = getProviderModels(cand.provider).find((x) => x.id === cand.modelId);
      const modelTarget = mCfg ?? { id: cand.modelId, protocol: 'inherit' as const, capabilities: { ...inferModelCapabilities(cand.modelId), vision: true } };
      const chatFn = cand.protocol === 'anthropic' ? chatAnthropic : chatOpenai;
      const res = await runWithKeyFailover(
        cand.provider,
        (keyCand) => {
          const cfg = toModelConfig(cand.provider, modelTarget, 'off', keyCand.isKeyless ? '' : keyCand.key);
          return chatFn(
            { ...cfg, maxTokens: Math.min(2048, cfg.maxTokens || 2048) },
            (req) => host.relay(req),
            wire,
            { signal: input.signal, timeoutMs: 90_000 },
          );
        },
        { signal: input.signal },
      );
      const text = (res.text || '').trim();
      if (!text) throw new Error('视觉模型返回空内容');
      noteOk(cand.key);
      return { text, model: cand.label, label: img.label };
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
      noteFail(cand.key, e);
    }
  }
  throw new Error(`视觉模型识别失败：${lastErr || '所有候选均不可用'}`);
}

/** 构造 look 识图 AI 工具 */
export function buildLookTool(host: VisionHost): ToolDef {
  return {
    name: 'look',
    capability: 'vision',
    label: '识别图片内容',
    description:
      '调用独立配置的视觉模型识别一张图片并返回纯文本详细描述（识别图中文字/OCR/物体/界面/图表/代码皆可）。' +
      '即使当前对话模型不支持直接看图，也能通过本工具查看用户上传的图片附件（temp:... 路径）、画廊图（gallery:<id>）或网络图片 URL。',
    mutating: false,
    risk: 'read',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '图片路径：临时文件路径（如 temp:2026-12-17/photo_a1b2.jpg）、gallery:<id> 或 https:// 图片链接',
        },
        prompt: {
          type: 'string',
          description: '想重点识别或追问的问题（可选，缺省=全面描述全图与图中文字）',
        },
      },
      required: ['path'],
    },
    summary: (a) => `看图 · ${String(a.path ?? '').split('/').pop()?.slice(0, 26) || '图片'}`,
    run: async (args, ctx): Promise<ToolOutput> => {
      const path = typeof args.path === 'string' ? args.path.trim() : '';
      if (!path) throw new Error('缺少 path 参数');
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : undefined;
      const r = await runVisionLook(host, { path, prompt, signal: ctx?.signal });
      return {
        text: `[图片识别结果]（模型：${r.model}）\n${r.text}`,
      };
    },
  };
}
