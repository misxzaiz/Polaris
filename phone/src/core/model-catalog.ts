/**
 * 模型能力目录与自动推断：
 * - 区分 chat（对话模型）与 image（画图模型），画图模型可直接被画廊与 draw 工具选用
 * - 支持常见模型家族的合理默认能力（vision / tools / thinking / maxInputTokens / maxOutputTokens）
 * - 支持人类友好的 token 数量写法（如 "128k"、"1m"、"200000"）
 */
import type { ThinkingEffort } from './types.ts';

export type CapabilityProvenance = 'builtin' | 'upstream' | 'probe' | 'manual';
export type ModelKind = 'chat' | 'image';

export interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  thinking: boolean;
  canDisableThinking: boolean;
  effort: ThinkingEffort | null;
  maxInputTokens: number;
  maxOutputTokens: number;
  temperature?: number;
  topP?: number;
  extraBody?: Record<string, unknown>;
  detected?: CapabilityProvenance;
}

export interface ModelConfig {
  id: string;
  label?: string;
  /** chat = 对话模型（默认）；image = 画图/生图模型（供画廊与 draw 工具直连） */
  kind?: ModelKind;
  protocol?: 'inherit' | 'openai' | 'anthropic';
  capabilities: ModelCapabilities;
}

export const DEFAULT_MODEL_CAPABILITIES: ModelCapabilities = {
  vision: false,
  tools: true,
  thinking: false,
  canDisableThinking: false,
  effort: null,
  maxInputTokens: 64_000,
  maxOutputTokens: 8_192,
  detected: 'builtin',
};

const IMAGE_MODEL_RE = /(dall-e|gpt-image|cogview|flux|imagen|kolors|stable-diffusion|\bsdxl\b|\bsd3\b|seedream|ideogram|midjourney|wanx|qwen-image|jimeng|recraft|nano-banana|grok-(?:2|imagine)-image)/i;

/** 按模型 ID 推断是否属于画图模型 */
export function inferModelKind(modelId: string): ModelKind {
  return IMAGE_MODEL_RE.test((modelId || '').trim()) ? 'image' : 'chat';
}

/** 解析 "128k" / "1m" / "200000" 等 token 数量写法，非法返回 undefined。 */
export function parseTokenCount(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase().replace(/[,_\s]/g, '');
  const m = /^(\d+(?:\.\d+)?)([km])?$/.exec(s);
  if (!m) return undefined;
  const base = Number(m[1]);
  if (!Number.isFinite(base) || base <= 0) return undefined;
  const mult = m[2] === 'm' ? 1_000_000 : m[2] === 'k' ? 1_000 : 1;
  return Math.round(base * mult);
}

/** 格式化 token 数（如 128000 -> "128K"，1000000 -> "1M"） */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1)}K`;
  return String(Math.round(n));
}

interface FamilyRule {
  test: RegExp;
  caps: Partial<ModelCapabilities>;
}

const FAMILY_RULES: FamilyRule[] = [
  {
    test: /claude[-_.]?(4|opus|sonnet|3[._-]?7)/i,
    caps: { vision: true, tools: true, thinking: true, canDisableThinking: true, maxInputTokens: 200_000, maxOutputTokens: 16_384 },
  },
  {
    test: /claude[-_.]?(3[._-]?5|haiku|3)/i,
    caps: { vision: true, tools: true, thinking: false, canDisableThinking: false, maxInputTokens: 200_000, maxOutputTokens: 8_192 },
  },
  {
    test: /\b(o1|o3|o4|gpt-5)/i,
    caps: { vision: true, tools: true, thinking: true, canDisableThinking: false, maxInputTokens: 200_000, maxOutputTokens: 32_768 },
  },
  {
    test: /\bgpt-4[._-]?1/i,
    caps: { vision: true, tools: true, thinking: false, maxInputTokens: 1_000_000, maxOutputTokens: 32_768 },
  },
  {
    test: /\bgpt-4o|gpt-4-turbo|gpt-4-vision/i,
    caps: { vision: true, tools: true, thinking: false, maxInputTokens: 128_000, maxOutputTokens: 16_384 },
  },
  {
    test: /gemini[-_.]?(2[._-]?5|3|4)/i,
    caps: { vision: true, tools: true, thinking: true, canDisableThinking: true, maxInputTokens: 1_000_000, maxOutputTokens: 65_536 },
  },
  {
    test: /gemini/i,
    caps: { vision: true, tools: true, thinking: false, maxInputTokens: 1_000_000, maxOutputTokens: 8_192 },
  },
  {
    test: /deepseek[-_.]?(r1|reasoner)/i,
    caps: { vision: false, tools: true, thinking: true, canDisableThinking: false, maxInputTokens: 128_000, maxOutputTokens: 16_384 },
  },
  {
    test: /deepseek/i,
    caps: { vision: false, tools: true, thinking: true, canDisableThinking: true, maxInputTokens: 128_000, maxOutputTokens: 8_192 },
  },
  {
    test: /glm[-_.]?(4[._-]?5|4[._-]?6|5)/i,
    caps: { vision: true, tools: true, thinking: true, canDisableThinking: true, maxInputTokens: 128_000, maxOutputTokens: 16_384 },
  },
  {
    test: /glm[-_.]?4v/i,
    caps: { vision: true, tools: true, thinking: false, maxInputTokens: 64_000, maxOutputTokens: 4_096 },
  },
  {
    test: /glm/i,
    caps: { vision: false, tools: true, thinking: false, maxInputTokens: 128_000, maxOutputTokens: 8_192 },
  },
  {
    test: /qwen.*vl|qvq/i,
    caps: { vision: true, tools: true, thinking: false, maxInputTokens: 128_000, maxOutputTokens: 8_192 },
  },
  {
    test: /qwq|qwen[-_.]?3/i,
    caps: { vision: false, tools: true, thinking: true, canDisableThinking: true, maxInputTokens: 128_000, maxOutputTokens: 16_384 },
  },
  {
    test: /qwen/i,
    caps: { vision: false, tools: true, thinking: false, maxInputTokens: 128_000, maxOutputTokens: 8_192 },
  },
  {
    test: /kimi[-_.]?k2|moonshot/i,
    caps: { vision: false, tools: true, thinking: false, maxInputTokens: 128_000, maxOutputTokens: 16_384 },
  },
  {
    test: /vision|vl\b|multimodal|omni/i,
    caps: { vision: true, tools: true, maxInputTokens: 64_000, maxOutputTokens: 8_192 },
  },
  {
    test: /thinking|reason/i,
    caps: { thinking: true, tools: true, maxInputTokens: 128_000, maxOutputTokens: 16_384 },
  },
];

export function inferModelCapabilities(modelId: string, base?: Partial<ModelCapabilities>): ModelCapabilities {
  const id = (modelId || '').trim();
  let matched: Partial<ModelCapabilities> = {};
  for (const rule of FAMILY_RULES) {
    if (rule.test.test(id)) {
      matched = rule.caps;
      break;
    }
  }
  const visionHint = /vl\b|vision|4o|gemini|claude|multimodal/i.test(id);
  const thinkingHint = /thinking|reasoner|\br1\b|qwq|qvq|o1|o3|o4/i.test(id);
  return {
    ...DEFAULT_MODEL_CAPABILITIES,
    ...matched,
    ...(visionHint && matched.vision === undefined ? { vision: true } : {}),
    ...(thinkingHint && matched.thinking === undefined ? { thinking: true } : {}),
    ...(base ?? {}),
    detected: base?.detected ?? 'builtin',
  };
}

const VALID_EFFORTS = new Set<ThinkingEffort>(['off', 'minimal', 'low', 'medium', 'high', 'max']);
const VALID_DETECTED = new Set<CapabilityProvenance>(['builtin', 'upstream', 'probe', 'manual']);

export function normalizeModelConfig(raw: unknown, fallbackVision = false): ModelConfig | null {
  if (typeof raw === 'string') {
    const id = raw.trim();
    if (!id) return null;
    const inferred = inferModelCapabilities(id);
    return {
      id,
      kind: inferModelKind(id),
      protocol: 'inherit',
      capabilities: { ...inferred, vision: inferred.vision || fallbackVision },
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === 'string' ? o.id.trim() : '';
  if (!id) return null;
  const inferred = inferModelCapabilities(id);
  const c = (o.capabilities && typeof o.capabilities === 'object' && !Array.isArray(o.capabilities)
    ? o.capabilities
    : o) as Record<string, unknown>;
  const effort = typeof c.effort === 'string' && VALID_EFFORTS.has(c.effort as ThinkingEffort)
    ? (c.effort as ThinkingEffort)
    : null;
  const maxIn = parseTokenCount(c.maxInputTokens) ?? inferred.maxInputTokens;
  const maxOut = parseTokenCount(c.maxOutputTokens) ?? inferred.maxOutputTokens;
  const extraBody = c.extraBody && typeof c.extraBody === 'object' && !Array.isArray(c.extraBody)
    ? (c.extraBody as Record<string, unknown>)
    : undefined;
  const detected = typeof c.detected === 'string' && VALID_DETECTED.has(c.detected as CapabilityProvenance)
    ? (c.detected as CapabilityProvenance)
    : 'builtin';
  const proto = o.protocol === 'openai' || o.protocol === 'anthropic' ? o.protocol : 'inherit';
  const kind: ModelKind = o.kind === 'image' || o.kind === 'chat' ? o.kind : inferModelKind(id);
  return {
    id,
    ...(typeof o.label === 'string' && o.label.trim() ? { label: o.label.trim() } : {}),
    kind,
    protocol: proto,
    capabilities: {
      vision: typeof c.vision === 'boolean' ? c.vision : (fallbackVision || inferred.vision),
      tools: typeof c.tools === 'boolean' ? c.tools : inferred.tools,
      thinking: typeof c.thinking === 'boolean' ? c.thinking : inferred.thinking,
      canDisableThinking: typeof c.canDisableThinking === 'boolean' ? c.canDisableThinking : inferred.canDisableThinking,
      effort,
      maxInputTokens: Math.min(4_000_000, Math.max(2_048, maxIn)),
      maxOutputTokens: Math.min(256_000, Math.max(256, maxOut)),
      ...(typeof c.temperature === 'number' && Number.isFinite(c.temperature) ? { temperature: Math.min(2, Math.max(0, c.temperature)) } : {}),
      ...(typeof c.topP === 'number' && Number.isFinite(c.topP) ? { topP: Math.min(1, Math.max(0, c.topP)) } : {}),
      ...(extraBody && Object.keys(extraBody).length ? { extraBody } : {}),
      detected,
    },
  };
}
