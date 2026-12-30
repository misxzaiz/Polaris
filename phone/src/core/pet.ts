/**
 * Polaris Phone 桌宠总控存储与 5 大 AI 自主造宠工具（v4.0）：
 * - 存储全量落 plugin_kv（命名空间 PET_NS='pet'），自动随整机备份导出/导入；
 * - 内置 3 只不同白模的出厂种子角色（北极星见夏 chibi_human / 星灵团子 blob_spirit / 橘糖小狐 critter_quad）；
 * - 提供 5 个高内聚 AI 工具：
 *   1) pet_character：创建/更新/切换角色 + 任意部位穿戴(equip)/卸下(unequip)/穿搭方案保存与切换；
 *   2) pet_part：注册/管理自定义矢量 SVG 或 AI 贴图部件（自动严格净化）；
 *   3) pet_rig：查看/注册自定义白模（骨骼拓扑 + 槽位表 + 弹簧参数）；
 *   4) pet_motion：查看/注册/实时播放关键帧动作；
 *   5) pet_behavior：注册/开关行为规则 + 对话中实时 react 表演。
 * - 提供静默遥测上下文构造器 buildPetSystemPrompt，供主对话自然带入桌宠状态（面向未来自主意识无缝扩展）。
 */
import type { ToolDef, ToolOutput } from './loop.ts';
import { BUILTIN_PET_MOTIONS, BUILTIN_PET_RULES } from './pet-behaviors.ts';
import { BUILTIN_PET_PARTS, sanitizePetSvg } from './pet-parts.ts';
import { BUILTIN_PET_RIGS, PET_ID_RE, validatePetRig } from './pet-rigs.ts';
import {
  DEFAULT_CHIBI_HEAD_RATIO,
  DEFAULT_LEGACY_CHIBI_HEAD_RATIO,
  DEFAULT_NORMAL_HEAD_RATIO,
  resolvePetLayout,
} from './pet-proportion.ts';
import {
  DEFAULT_PET_PREFS,
  type EquippedPart,
  type PetBehaviorRule,
  type PetCharacterDoc,
  type PetIntent,
  type PetMotionClip,
  type PetMotionSpriteFrames,
  type PetPalette,
  type PetPartAsset,
  type PetPrefs,
  type PetProportion,
  type PetRigDef,
  type PetStoreBundle,
  type PetTriggerKind,
} from './pet-types.ts';

export const PET_NS = 'pet';
const KEY_PREFS = 'prefs';
const KEY_CHARS = 'characters';
const KEY_RIGS = 'custom_rigs';
const KEY_PARTS = 'custom_parts';
const KEY_MOTIONS = 'custom_motions';
const KEY_RULES = 'rules';

export interface PetKv {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  keys(): Promise<string[]>;
}

export const PET_SEED_ASSET_VERSION = 5;

export const DEFAULT_SEED_CHARACTERS: PetCharacterDoc[] = [
  {
    id: 'anime_star',
    name: '清夏',
    rigId: 'white_model',
    renderMode: 'atlas_mesh',
    proportion: 'chibi',
    headRatio: DEFAULT_CHIBI_HEAD_RATIO,
    persona: '优雅利落的新中式 Q 版少女，银白渐变绯红长发配赤红发带，黑色立领金盘扣云纹短褂与金浪马面裙、黑靴，从容灵动，随时陪你高效推进每件事',
    palette: {
      skin: '#FFE8DC',
      hair: '#E5E7EB',
      primary: '#1F2430',
      secondary: '#F8FAFC',
      accent: '#D97706',
      eye: '#D97706',
      blush: '#FDA4AF',
      outline: '#18181B',
    },
    atlas: {
      width: 120,
      height: 150,
      avatarUrl: `./pet/anime_star/avatar.png?v=${PET_SEED_ASSET_VERSION}`,
      layers: [
        {
          id: 'main_body',
          url: `./pet/anime_star/base.webp?v=${PET_SEED_ASSET_VERSION}`,
          variants: {
            blink: `./pet/anime_star/blink.webp?v=${PET_SEED_ASSET_VERSION}`,
            sleepy: `./pet/anime_star/blink.webp?v=${PET_SEED_ASSET_VERSION}`,
            happy: `./pet/anime_star/happy.webp?v=${PET_SEED_ASSET_VERSION}`,
            shy: `./pet/anime_star/happy.webp?v=${PET_SEED_ASSET_VERSION}`,
            wink: `./pet/anime_star/happy.webp?v=${PET_SEED_ASSET_VERSION}`,
          },
          deform: 'torso_breathe',
          cols: 12,
          rows: 15,
          zIndex: 10,
          springStrength: 0.9,
        },
      ],
    },
    equipped: {},
    outfits: [{ id: 'pure', name: '原装立绘', equipped: {} }],
    activeOutfitId: 'pure',
    phrases: {
      tap: ['清夏在线，今天想先拿下哪件事？', '节奏不错，偶尔也记得抬头歇一会。', '长按我可以快速切动作、换角色，或打开工坊导入动作扩展包。'],
    },
    drives: { mood: 92, energy: 95, affection: 75, curiosity: 88 },
    memoryScope: 'pet.anime_star',
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'anime_boy',
    name: '凌川',
    rigId: 'white_model',
    renderMode: 'atlas_mesh',
    proportion: 'chibi',
    headRatio: DEFAULT_CHIBI_HEAD_RATIO,
    persona: '沉稳炫酷的国潮赛博 Q 版青年，黑发红光挑染、暖琥珀眼眸，身着黑色发光云纹盘扣赛博唐装、机械护臂与作战靴，冷静敏锐、关键时刻永远靠谱',
    palette: {
      skin: '#FFE8DC',
      hair: '#18181B',
      primary: '#18181B',
      secondary: '#E2E8F0',
      accent: '#EF4444',
      eye: '#D97706',
      blush: '#FDA4AF',
      outline: '#0F172A',
    },
    atlas: {
      width: 120,
      height: 150,
      avatarUrl: `./pet/anime_boy/avatar.png?v=${PET_SEED_ASSET_VERSION}`,
      layers: [
        {
          id: 'main_body',
          url: `./pet/anime_boy/base.webp?v=${PET_SEED_ASSET_VERSION}`,
          variants: {
            blink: `./pet/anime_boy/blink.webp?v=${PET_SEED_ASSET_VERSION}`,
            sleepy: `./pet/anime_boy/blink.webp?v=${PET_SEED_ASSET_VERSION}`,
            happy: `./pet/anime_boy/happy.webp?v=${PET_SEED_ASSET_VERSION}`,
            shy: `./pet/anime_boy/happy.webp?v=${PET_SEED_ASSET_VERSION}`,
            wink: `./pet/anime_boy/happy.webp?v=${PET_SEED_ASSET_VERSION}`,
          },
          deform: 'torso_breathe',
          cols: 12,
          rows: 15,
          zIndex: 10,
          springStrength: 0.85,
        },
      ],
    },
    equipped: {},
    outfits: [{ id: 'pure', name: '原装立绘', equipped: {} }],
    activeOutfitId: 'pure',
    phrases: {
      tap: ['凌川在线，随时待命。', '盯着屏幕太久了，起来活动一下。', '有事直说，我帮你盯着进度。'],
    },
    drives: { mood: 88, energy: 96, affection: 70, curiosity: 84 },
    memoryScope: 'pet.anime_boy',
    createdAt: 2,
    updatedAt: 2,
  },
  {
    id: 'white_normal',
    name: '白模 · 6头身',
    rigId: 'normal_anime',
    renderMode: 'white_model',
    proportion: 'normal',
    headRatio: DEFAULT_NORMAL_HEAD_RATIO,
    persona: '正常 6 头身 2D 标准素体白模，16 根真实骨架关节可测试挥手、迈步、坐底栏与自定义动作',
    palette: {
      skin: '#F8FAFC',
      hair: '#CBD5E1',
      primary: '#E2E8F0',
      secondary: '#FFFFFF',
      accent: '#6366F1',
      eye: '#475569',
      blush: '#FDA4AF',
      outline: '#64748B',
    },
    equipped: {},
    outfits: [{ id: 'clean', name: '纯净素体', equipped: {} }],
    activeOutfitId: 'clean',
    phrases: {
      tap: ['正常 6 头身 2D 素体就绪！', '试试点挥手、迈步、坐底栏看骨骼动作～'],
    },
    drives: { mood: 86, energy: 100, affection: 65, curiosity: 85 },
    memoryScope: 'pet.white_normal',
    createdAt: 3,
    updatedAt: 3,
  },
  {
    id: 'white_chibi',
    name: '白模 · Q版',
    rigId: 'white_model',
    renderMode: 'white_model',
    proportion: 'chibi',
    headRatio: DEFAULT_LEGACY_CHIBI_HEAD_RATIO,
    persona: 'Q 版 2.5 头身 2D 标准素体白模，与正常 6 头身共用全部动作与物理弹簧系统',
    palette: {
      skin: '#F8FAFC',
      hair: '#CBD5E1',
      primary: '#E2E8F0',
      secondary: '#FFFFFF',
      accent: '#6366F1',
      eye: '#475569',
      blush: '#FDA4AF',
      outline: '#64748B',
    },
    equipped: {},
    outfits: [{ id: 'clean', name: '纯净素体', equipped: {} }],
    activeOutfitId: 'clean',
    phrases: {
      tap: ['Q 版 2.5 头身白模就绪！', '可以拎起抛我测试弹簧物理～'],
    },
    drives: { mood: 88, energy: 98, affection: 68, curiosity: 82 },
    memoryScope: 'pet.white_chibi',
    createdAt: 4,
    updatedAt: 4,
  },
];

/** 手机端 AI 按规范产出 2D 可动漫级角色、多姿态动作帧、装饰件、动作与行为规则的官方说明书 */
export const PET_AI_AUTHORING_SPEC = `# Polaris Phone 桌宠 AI 创作规范（2D 多姿态动作 + 网格混合引擎）

## 1. 一键产出 2D 可动漫级二次元角色（最推荐）
\`pet_character({ action: "create_anime", name: "角色名", appearancePrompt: "外貌/发型/瞳色/穿搭描述", gender: "female" | "male", proportion: "normal" | "chibi", persona: "性格设定", generateExpressions: true })\`
- 自动调用手机已配画图模型生成纯绿幕立绘，本地离线 BFS 抠透明 + 去绿边 + 512×640 归一化 + 128px 跨应用头像裁切；
- 自动以主图生成闭眼与开心笑眼表情（仅羽化融合面部区域，身体发梢零抖动），交由 **WebGL2 12×15/16 网格** 实时驱动呼吸、2.5D 视线视差、发尾弹簧飘动、挥手/迈步/坐底栏动作（chibi 默认 3.5 头身非幼态 Q 版）！

## 2. 给任意 2D 角色绑定 Shimeji 多姿态动作帧或导入标准 .zip 动作包
\`pet_character({ action: "set_motion_frames", id?: "角色id", motionId: "wave_hi" | "walk" | "sit_edge" | "drag_dangle" | "sleep_zzz", frames: ["temp:..."], fps?: 8, pingPong?: true, offsetY?: 0 })\`
- 绑定后播放该动作时会自动按帧率播放透明姿态序列，带 smoothstep 跨帧融合、base↔动作帧 120ms 淡入淡出与可选 pingPong 往返循环；传空数组 \`frames: []\` 可恢复默认站立图。
- 也可在桌宠工坊「动作 · 姿态帧」直接导入标准 \`.zip\` 动作包（规范 \`polaris.pet.motion_pack.v1\`，见 \`phone/docs/pet-authoring-guide.md\`）。

## 2b. 【按形象图生成动作帧】无需现成帧，直接让画图模型按当前角色生成
\`pet_character({ action: "generate_motion_frames", id?: "角色id", motionId: "wave_hi", poseDesc: "waving hello with one hand, gentle smile", frameCount?: 4, fps?: 8, pingPong?: true })\`
- 以当前角色主立绘为参考图走 img2img，prompt 明确「参考图只定身份与画风、输出必须纯绿幕」，逐帧本地离线去绿并对齐立绘目标宽高（举手/下蹲不再忽大忽小），第 2 帧起参考上一帧保证道具与姿势连续；生成后自动绑定并试播。
- \`poseDesc\` 用英文描述动作姿态；走路/挥手等往复动作建议 \`frameCount\` 4~6 并默认 pingPong；需要配置画图模型（画廊或设置 → 模型服务）。

## 3. 已有立绘（相册/画廊/temp:）转 2D 可动桌宠
\`pet_character({ action: "create", name: "角色名", spriteUrl: "temp:... 或 https://...", proportion: "normal" | "chibi" })\`

## 4. 编排通用骨骼动作（pet_motion）
\`pet_motion({ action: "register", id, name, durationMs, loop, face?, particles?, keyframes: [{ t: 0..1, bones: { body, head, armL, armR, legL, legR } }] })\`
- 统一驱动 2D 漫级网格与正常 6 头身 / Q 版 2.5 头身双白模，自动 200ms 交叉融合与弹簧跟随。

## 5. 注册事件行为规则与实时表演（pet_behavior）
\`pet_behavior({ action: "react", motionId: "wave_hi", face: "happy", say: "台词", particles: "sparkle" })\`
- 支持注册零 Token 事件规则（\`ai.thinking / ai.done / pet.tap / pet.pat_head / chat.keyword / phone.notification\`）。`;

/** 给 2D 图集角色的指定动作绑定或清除多姿态动作帧 */
export function setCharacterMotionFrames(
  char: PetCharacterDoc,
  motionId: string,
  spec: PetMotionSpriteFrames | null,
): PetCharacterDoc {
  const cleanFrames = (spec?.frames ?? []).map((u) => u.trim()).filter(Boolean).slice(0, 16);
  const layout = resolvePetLayout(char);
  const baseAtlas = char.atlas ?? (char.spriteBase?.idleUrl
    ? {
        width: layout.atlasWidth,
        height: layout.atlasHeight,
        avatarUrl: char.spriteBase.idleUrl,
        layers: [{ id: 'main_body', url: char.spriteBase.idleUrl, deform: 'torso_breathe' as const, cols: 12, rows: layout.meshRows, zIndex: 10, springStrength: 1 }],
      }
    : null);
  if (!baseAtlas || !baseAtlas.layers.length) return char;

  const layers = baseAtlas.layers.map((l, i) => {
    if (i !== 0) return l;
    const nextMap = { ...(l.motionFrames ?? {}) };
    if (cleanFrames.length > 0) {
      nextMap[motionId] = {
        frames: cleanFrames,
        ...(spec?.fps ? { fps: Math.max(1, Math.min(24, Number(spec.fps))) } : {}),
        ...(spec?.pingPong === true ? { pingPong: true } : {}),
        ...(typeof spec?.blendMs === 'number' && Number.isFinite(spec.blendMs) ? { blendMs: Math.max(0, Math.min(400, Number(spec.blendMs))) } : {}),
        ...(typeof spec?.offsetY === 'number' && Number.isFinite(spec.offsetY) ? { offsetY: spec.offsetY } : {}),
      };
    } else {
      delete nextMap[motionId];
    }
    return { ...l, motionFrames: nextMap };
  });

  return {
    ...char,
    renderMode: 'atlas_mesh',
    atlas: { ...baseAtlas, layers },
    updatedAt: Date.now(),
  };
}

/** 生成供画图模型产出高一致绿幕立绘的标准英文 Prompt（支持 6.5 头身正常比例与 3.5 头身非幼态 Q 版） */
export function buildAnimeSpriteGenPrompt(
  appearancePrompt: string,
  gender?: 'female' | 'male' | 'neutral',
  proportion: PetProportion = 'normal',
): string {
  const isChibi = proportion === 'chibi';
  if (isChibi) {
    const subj =
      gender === 'male'
        ? 'a super-deformed SD chibi character, 3.5 heads tall with slightly longer legs, an oversized head, a small compact body, a handsome young man, delicate anime face with sharp almond-shaped eyes, defined jawline, small firm chin and visible neck'
        : gender === 'female'
          ? 'a super-deformed SD chibi character, 3.5 heads tall with slightly longer legs, an oversized head, a small compact body, a beautiful young woman, delicate anime face with warm almond-shaped eyes, slim cheeks, small chin and visible neck'
          : 'a super-deformed SD chibi character, 3.5 heads tall with slightly longer legs, an oversized head, a small compact body, a stylish young adult, delicate anime face with almond-shaped eyes, defined jawline and visible neck';
    return (
      `Masterpiece official chibi character key art of a top-tier anime gacha game, splash-art quality, glossy finish, gentle rim lighting, ${subj}, ` +
      `standing in a graceful composed stance facing the viewer, feet on the ground, ${appearancePrompt.trim()}, ` +
      `razor-sharp anime lineart, rich cel shading, clean silhouette readable at small size, full body head to boots completely inside frame with generous clean margin, ` +
      `NOT child, NOT toddler, NOT baby face, NOT loli, NOT shota, NO floating objects, NO floating particles, NO text, NO watermark, NO floor shadow, ` +
      `isolated cleanly on solid flat pure chroma-key green background #00FF00.`
    );
  }
  const subj =
    gender === 'male'
      ? 'strikingly handsome and cool young man around 22 years old (mature sculpted anime face, sharp charismatic gaze, NOT chibi, NOT child, NOT shota, tall athletic 6.5-head-tall proportions)'
      : gender === 'female'
        ? 'stunningly cool and stylish young woman around 22 years old (mature elegant anime face, sharp luminous eyes, NOT chibi, NOT child, NOT loli, graceful 6.5-head-tall proportions)'
        : 'strikingly cool and stylish young adult around 22 years old (mature elegant anime face, NOT chibi, NOT child, 6.5-head-tall proportions)';
  return (
    `Masterpiece AAA modern anime game standing character illustration (Arknights / Wuthering Waves / Honkai Star Rail visual quality), ${subj}, ` +
    `relaxed stylish front-facing standing pose with composed confident charm, ${appearancePrompt.trim()}, ` +
    `razor-sharp anime lineart, rich cel shading with cool rim lighting and warm key light, full body head to boots completely inside frame with generous clean margin, ` +
    `NO text, NO watermark, NO floor shadow, isolated cleanly on solid flat pure chroma-key green background #00FF00.`
  );
}

/** 把单张立绘（相册上传 / 画廊 / 直出画图 temp:）一键封装成 2D WebGL2 网格桌宠（严格 3:4 或 4:5 等比零拉伸） */
export function buildAnimeMeshCharacter(opts: {
  id?: string;
  name: string;
  imageUrl: string;
  avatarUrl?: string;
  blinkUrl?: string;
  happyUrl?: string;
  persona?: string;
  proportion?: PetProportion;
  headRatio?: number;
}): PetCharacterDoc {
  const id = opts.id && PET_ID_RE.test(opts.id) ? opts.id : `anime_${Date.now().toString(36)}`;
  const now = Date.now();
  const proportion: PetProportion = opts.proportion === 'chibi' ? 'chibi' : 'normal';
  const headRatio =
    typeof opts.headRatio === 'number' && Number.isFinite(opts.headRatio) && opts.headRatio > 0
      ? opts.headRatio
      : proportion === 'chibi'
        ? DEFAULT_CHIBI_HEAD_RATIO
        : DEFAULT_NORMAL_HEAD_RATIO;
  const layout = resolvePetLayout({ proportion, headRatio });
  return {
    id,
    name: opts.name.trim().slice(0, 24) || '我的桌宠',
    rigId: layout.rigId,
    renderMode: 'atlas_mesh',
    proportion,
    headRatio: layout.headRatio,
    persona: (opts.persona || '专属定制的二次元桌宠伙伴').trim().slice(0, 200),
    palette: { ...DEFAULT_PALETTE },
    atlas: {
      width: layout.atlasWidth,
      height: layout.atlasHeight,
      avatarUrl: opts.avatarUrl || opts.imageUrl,
      layers: [
        {
          id: 'main_body',
          url: opts.imageUrl,
          ...(opts.blinkUrl || opts.happyUrl
            ? {
                variants: {
                  ...(opts.blinkUrl ? { blink: opts.blinkUrl, sleepy: opts.blinkUrl } : {}),
                  ...(opts.happyUrl ? { happy: opts.happyUrl, shy: opts.happyUrl, wink: opts.happyUrl } : {}),
                },
              }
            : {}),
          deform: 'torso_breathe',
          cols: 12,
          rows: layout.meshRows,
          zIndex: 10,
          springStrength: 0.9,
        },
      ],
    },
    equipped: {},
    outfits: [],
    drives: { mood: 90, energy: 95, affection: 65, curiosity: 85 },
    memoryScope: `pet.${id}`,
    createdAt: now,
    updatedAt: now,
  };
}

/** 安全删除任意角色（内置角色记入 deletedSeedIds 防止刷新复活；至少保留 1 个角色） */
export function removeCharacterFromBundle(bundle: PetStoreBundle, targetId: string): PetStoreBundle {
  if (bundle.characters.length <= 1) throw new Error('至少需要保留 1 个桌宠角色');
  const hit = bundle.characters.find((c) => c.id === targetId);
  if (!hit) throw new Error(`找不到桌宠角色：${targetId}`);
  const rest = bundle.characters.filter((c) => c.id !== targetId);
  const deletedSeeds = new Set(bundle.prefs.deletedSeedIds ?? []);
  if (CURATED_SEED_IDS.has(targetId)) deletedSeeds.add(targetId);
  const nextActive = bundle.prefs.activeCharacterId === targetId ? rest[0].id : bundle.prefs.activeCharacterId;
  return {
    ...bundle,
    prefs: {
      ...bundle.prefs,
      activeCharacterId: nextActive,
      deletedSeedIds: [...deletedSeeds],
    },
    characters: rest,
  };
}

/** 一键恢复全部被删除的内置默认角色（保留用户自建角色与已有姿态帧） */
export function restoreDefaultSeedsInBundle(bundle: PetStoreBundle): PetStoreBundle {
  const existingMap = new Map(bundle.characters.map((c) => [c.id, c]));
  const userCreated = bundle.characters.filter((c) => !CURATED_SEED_IDS.has(c.id));
  const mergedSeeds = DEFAULT_SEED_CHARACTERS.map((seed) => existingMap.get(seed.id) ?? structuredClone(seed));
  return {
    ...bundle,
    prefs: {
      ...bundle.prefs,
      deletedSeedIds: [],
      seedAssetVersion: PET_SEED_ASSET_VERSION,
    },
    characters: [...mergedSeeds, ...userCreated],
  };
}

const LEGACY_UGLY_SEED_IDS = new Set(['polaris_star', 'mochi_spirit', 'yuzu_fox', 'white_model', 'vrm_girl', 'vrm_boy']);
const CURATED_SEED_IDS = new Set(['anime_star', 'anime_boy', 'white_normal', 'white_chibi']);
const OLD_SEED_NAMES = new Set(['星汐 · 女', '星汐 · 漫级', '星汐 · Q版2D轻图', '林清夏 · 女大', '凌风 · 男', '凌风 · 漫级', '周明轩 · 男大']);
const OLD_SEED_PERSONAS = new Set([
  '干练清冷又不失温柔的都市风二次元少女，银紫层次长发、短款机能西装外套配百褶裙与长靴，从容利落，随时陪你高效推进每件事',
  '沉稳凌厉又可靠的现代都市风二次元青年，黑蓝层次短发、琥珀金眸配利落深海军蓝风衣外套与长靴，冷静敏锐、关键时刻永远靠谱',
]);

export async function loadPetBundle(kv: PetKv): Promise<PetStoreBundle> {
  const [rawPrefs, rawChars, rawRigs, rawParts, rawMotions, rawRules] = await Promise.all([
    kv.get(KEY_PREFS),
    kv.get(KEY_CHARS),
    kv.get(KEY_RIGS),
    kv.get(KEY_PARTS),
    kv.get(KEY_MOTIONS),
    kv.get(KEY_RULES),
  ]);
  const prefs: PetPrefs = {
    ...DEFAULT_PET_PREFS,
    ...(rawPrefs && typeof rawPrefs === 'object' ? (rawPrefs as Partial<PetPrefs>) : {}),
  };
  prefs.scale = Math.max(0.5, Math.min(2.2, Number(prefs.scale) || 1));
  const deletedSeeds = new Set(Array.isArray(prefs.deletedSeedIds) ? prefs.deletedSeedIds : []);
  const needSeedAssetUpgrade = (prefs.seedAssetVersion ?? 0) < PET_SEED_ASSET_VERSION;

  // 平滑迁移：保留用户自建角色、尊重用户已删内置角色，且绝不覆盖用户上传的 motionFrames/自定义贴图
  let characters: PetCharacterDoc[];
  if (Array.isArray(rawChars) && rawChars.length > 0) {
    const existing = rawChars as PetCharacterDoc[];
    const userCreated = existing.filter((c) => c && c.id && !LEGACY_UGLY_SEED_IDS.has(c.id) && !CURATED_SEED_IDS.has(c.id));
    const mergedSeeds: PetCharacterDoc[] = [];
    for (const seed of DEFAULT_SEED_CHARACTERS) {
      if (deletedSeeds.has(seed.id)) continue;
      const hit = existing.find((c) => c?.id === seed.id);
      if (!hit) {
        mergedSeeds.push(structuredClone(seed));
        continue;
      }
      // 保留用户对该角色绑定的自定义贴图与改名；资产版本升级且未自定义立绘时同步新立绘/比例；
      // 比例变化（如 v3 6.5头身 → v5 3.5头身 Q版）时清空旧的不兼容 motionFrames；
      // v4→v5 瘦身主包时，自动剔除指向已移除内置 ./pet/<id>/ 动作帧的失效路径，保留用户自导的 temp:/data:/https: 帧
      const hitLayer0 = hit.atlas?.layers?.[0];
      const seedLayer0 = seed.atlas?.layers?.[0];
      const stripQ = (u?: string) => (u || '').split('?')[0];
      const userCustomizedUrl = Boolean(hitLayer0?.url && seedLayer0?.url && stripQ(hitLayer0.url) !== stripQ(seedLayer0.url));
      const proportionChanged = (hit.proportion ?? 'normal') !== seed.proportion;
      const bundledPrefix = `./pet/${seed.id}/`;
      let nextAtlas = hit.atlas ? structuredClone(hit.atlas) : seed.atlas ? structuredClone(seed.atlas) : undefined;
      if (needSeedAssetUpgrade && seed.atlas && nextAtlas && !userCustomizedUrl) {
        nextAtlas = {
          ...structuredClone(seed.atlas),
          layers: seed.atlas.layers.map((sl, i) => {
            const seedMf = sl.motionFrames ? structuredClone(sl.motionFrames) : undefined;
            let hitMf: Partial<Record<string, PetMotionSpriteFrames>> | undefined;
            const rawHitMf = !proportionChanged ? hit.atlas?.layers?.[i]?.motionFrames : undefined;
            if (rawHitMf) {
              const kept: Partial<Record<string, PetMotionSpriteFrames>> = {};
              for (const [mid, spec] of Object.entries(rawHitMf)) {
                if (!spec?.frames?.length) continue;
                const liveFrames = spec.frames.filter((u) => !u.startsWith(bundledPrefix));
                if (liveFrames.length > 0) {
                  kept[mid] = { ...structuredClone(spec), frames: liveFrames };
                }
              }
              if (Object.keys(kept).length > 0) hitMf = kept;
            }
            const mergedMf = seedMf || hitMf ? { ...(seedMf ?? {}), ...(hitMf ?? {}) } : undefined;
            return {
              ...structuredClone(sl),
              ...(mergedMf ? { motionFrames: mergedMf } : {}),
            };
          }),
        };
      }
      const upgradeName = needSeedAssetUpgrade && OLD_SEED_NAMES.has(hit.name) ? seed.name : hit.name;
      const upgradePersona = needSeedAssetUpgrade && !userCustomizedUrl && OLD_SEED_PERSONAS.has(hit.persona) ? seed.persona : hit.persona;
      const upgradePalette = needSeedAssetUpgrade && !userCustomizedUrl ? structuredClone(seed.palette) : hit.palette;
      mergedSeeds.push({
        ...structuredClone(seed),
        ...hit,
        name: upgradeName,
        persona: upgradePersona,
        palette: upgradePalette,
        rigId: needSeedAssetUpgrade && !userCustomizedUrl ? seed.rigId : hit.rigId || seed.rigId,
        renderMode: seed.renderMode,
        proportion: needSeedAssetUpgrade && !userCustomizedUrl ? seed.proportion : hit.proportion ?? seed.proportion,
        headRatio: needSeedAssetUpgrade && !userCustomizedUrl ? seed.headRatio : hit.headRatio ?? seed.headRatio,
        atlas: nextAtlas,
      });
    }
    characters = [...mergedSeeds, ...userCreated];
    if (characters.length === 0) {
      characters = [structuredClone(DEFAULT_SEED_CHARACTERS[0])];
    }
  } else {
    characters = DEFAULT_SEED_CHARACTERS.filter((c) => !deletedSeeds.has(c.id)).map((c) => structuredClone(c));
    if (characters.length === 0) characters = [structuredClone(DEFAULT_SEED_CHARACTERS[0])];
  }
  prefs.seedAssetVersion = PET_SEED_ASSET_VERSION;

  const customRigs = Array.isArray(rawRigs) ? (rawRigs as PetRigDef[]) : [];
  const customParts = Array.isArray(rawParts) ? (rawParts as PetPartAsset[]) : [];
  const customMotions = Array.isArray(rawMotions) ? (rawMotions as PetMotionClip[]) : [];

  // 合并内置规则（保留用户自定义与开关状态）
  const storedRules = Array.isArray(rawRules) ? (rawRules as PetBehaviorRule[]) : [];
  const ruleMap = new Map<string, PetBehaviorRule>();
  for (const r of BUILTIN_PET_RULES) ruleMap.set(r.id, structuredClone(r));
  for (const r of storedRules) {
    if (r && r.id) ruleMap.set(r.id, r);
  }
  const rules = [...ruleMap.values()];

  if (!characters.some((c) => c.id === prefs.activeCharacterId)) {
    prefs.activeCharacterId = characters[0].id;
  }
  return { prefs, characters, customRigs, customParts, customMotions, rules };
}

export async function savePetPrefs(kv: PetKv, prefs: PetPrefs): Promise<void> {
  await kv.set(KEY_PREFS, prefs);
}

export async function savePetCharacters(kv: PetKv, chars: PetCharacterDoc[]): Promise<void> {
  await kv.set(KEY_CHARS, chars);
}

export async function savePetCustomRigs(kv: PetKv, rigs: PetRigDef[]): Promise<void> {
  await kv.set(KEY_RIGS, rigs);
}

export async function savePetCustomParts(kv: PetKv, parts: PetPartAsset[]): Promise<void> {
  await kv.set(KEY_PARTS, parts);
}

export async function savePetCustomMotions(kv: PetKv, motions: PetMotionClip[]): Promise<void> {
  await kv.set(KEY_MOTIONS, motions);
}

export async function savePetRules(kv: PetKv, rules: PetBehaviorRule[]): Promise<void> {
  await kv.set(KEY_RULES, rules);
}

export function getAllRigs(bundle: PetStoreBundle): PetRigDef[] {
  const map = new Map<string, PetRigDef>();
  for (const r of BUILTIN_PET_RIGS) map.set(r.id, r);
  for (const r of bundle.customRigs) map.set(r.id, r);
  return [...map.values()];
}

export function getAllParts(bundle: PetStoreBundle): PetPartAsset[] {
  const map = new Map<string, PetPartAsset>();
  for (const p of BUILTIN_PET_PARTS) map.set(p.id, p);
  for (const p of bundle.customParts) map.set(p.id, p);
  return [...map.values()];
}

export function getAllMotions(bundle: PetStoreBundle): PetMotionClip[] {
  const map = new Map<string, PetMotionClip>();
  for (const m of BUILTIN_PET_MOTIONS) map.set(m.id, m);
  for (const m of bundle.customMotions) map.set(m.id, m);
  return [...map.values()];
}

/** 对角色某个部位槽位执行装配（单槽位替换、multi 槽位叠戴或原地微调） */
export function equipPartOnCharacter(
  char: PetCharacterDoc,
  rig: PetRigDef,
  slotId: string,
  part: EquippedPart,
  mode: 'replace' | 'add' | 'update' = 'replace',
): PetCharacterDoc {
  const slot = rig.slots.find((s) => s.id === slotId);
  const allowMulti = Boolean(slot?.multi);
  const existing = [...(char.equipped[slotId] ?? [])];

  let nextList: EquippedPart[];
  if (mode === 'update') {
    const idx = existing.findIndex((e) => e.partId === part.partId);
    if (idx >= 0) {
      existing[idx] = { ...existing[idx], ...part };
      nextList = existing;
    } else {
      nextList = allowMulti ? [...existing, part] : [part];
    }
  } else if (mode === 'add' && allowMulti) {
    const idx = existing.findIndex((e) => e.partId === part.partId);
    if (idx >= 0) {
      existing[idx] = { ...existing[idx], ...part };
      nextList = existing;
    } else {
      nextList = [...existing, part].slice(-6);
    }
  } else {
    nextList = [part];
  }

  return {
    ...char,
    equipped: { ...char.equipped, [slotId]: nextList },
    updatedAt: Date.now(),
  };
}

export function unequipPartOnCharacter(char: PetCharacterDoc, slotId: string, partId?: string): PetCharacterDoc {
  const next = { ...char.equipped };
  if (!partId) {
    delete next[slotId];
  } else {
    const kept = (next[slotId] ?? []).filter((e) => e.partId !== partId);
    if (kept.length) next[slotId] = kept;
    else delete next[slotId];
  }
  return { ...char, equipped: next, updatedAt: Date.now() };
}

/** 动静分离结果：static 进 system prompt（吃 Prompt Cache），dynamic 进当轮 user 前缀（每轮可变零击穿） */
export interface PetPromptParts {
  static: string;
  dynamic: string;
}

/**
 * 构造桌宠提示词的动静两层：
 * - static：角色身份/人设/装扮/造宠工具指引（只在用户换装或改人设时变）；
 * - dynamic：情绪内驱数值与最近互动（每轮随桌宠状态变化）。
 */
export function buildPetSystemPromptParts(bundle: PetStoreBundle, recentActions: string[] = []): PetPromptParts {
  if (!bundle.prefs.enabled) return { static: '', dynamic: '' };
  const active = bundle.characters.find((c) => c.id === bundle.prefs.activeCharacterId) ?? bundle.characters[0];
  if (!active) return { static: '', dynamic: '' };
  const rig = getAllRigs(bundle).find((r) => r.id === active.rigId);
  const equippedSummary = Object.entries(active.equipped)
    .filter(([, list]) => list.length > 0)
    .map(([slot, list]) => `${slot}=${list.map((x) => x.partId).join('+')}`)
    .slice(0, 8)
    .join(', ');
  const staticLines = [
    `[当前桌面宠物伴随状态] 角色「${active.name}」（id=${active.id}，白模=${rig?.name || active.rigId}）`,
    `人设：${active.persona}`,
    ...(equippedSummary ? [`当前装扮：${equippedSummary}`] : []),
    `提示：如需给桌宠换装/造新装饰/注册动作或规则，使用 pet_character / pet_part / pet_motion / pet_behavior；如需一键生成全新漫级二次元角色，直接调用 pet_character(action="create_anime", name, appearancePrompt, gender?, persona?, generateExpressions?)（自动生图+手机离线去绿幕抠图+WebGL2网格绑定）；若要按当前形象图生成动作帧（无需现成帧图），调用 pet_character(action="generate_motion_frames", motionId, poseDesc, frameCount?, fps?, pingPong?)（img2img 按立绘生成+本地去绿+比例对齐）；需查完整造宠规范可调 pet_character(action="spec")。`,
  ];
  const dynamicLines = [
    `当前情绪内驱：心情 ${active.drives.mood}/100 · 精力 ${active.drives.energy}/100 · 亲密度 ${active.drives.affection}/100`,
    ...(recentActions.length ? [`用户最近桌宠互动：${recentActions.slice(-3).join(' → ')}`] : []),
  ];
  return { static: staticLines.join('\n'), dynamic: dynamicLines.join('\n') };
}

/** 构造静默系统提示词摘要（仅当桌宠开启时注入，不污染聊天记录）；旧签名 = static + '\n' + dynamic，保持逐字节兼容 */
export function buildPetSystemPrompt(bundle: PetStoreBundle, recentActions: string[] = []): string {
  const parts = buildPetSystemPromptParts(bundle, recentActions);
  if (!parts.static) return '';
  return [parts.static, parts.dynamic].filter(Boolean).join('\n');
}

// ============================================================ 5 大高内聚 AI 工具

export interface PetToolsHost {
  getBundle: () => Promise<PetStoreBundle>;
  commitBundle: (next: PetStoreBundle) => Promise<void>;
  dispatchIntents: (intents: PetIntent[], characterId?: string) => void;
  openPetStudio?: () => void;
  /** 手机端一站式生图 + 纯前端自动绿幕抠像 + 可选闭眼/笑眼表情融合 */
  generateAnimeSprite?: (opts: {
    name: string;
    appearancePrompt: string;
    gender?: 'female' | 'male' | 'neutral';
    proportion?: PetProportion;
    referenceImage?: string;
    generateExpressions?: boolean;
  }) => Promise<{ basePath: string; blinkPath?: string; happyPath?: string; avatarPath?: string }>;
  /** 按当前角色主立绘为参考，经画图模型 img2img + 本地去绿生成对齐的多姿态动作帧 */
  generateMotionPoseFrames?: (opts: {
    character: PetCharacterDoc;
    motionId: string;
    poseDesc: string;
    frameCount?: number;
    fps?: number;
    pingPong?: boolean;
  }) => Promise<{ framePaths: string[]; fps: number; pingPong: boolean }>;
}

const DEFAULT_PALETTE: PetPalette = {
  skin: '#FFE6D5',
  hair: '#3B4275',
  primary: '#6366F1',
  secondary: '#EEF2FF',
  accent: '#F472B6',
  eye: '#4F46E5',
  blush: '#FDA4AF',
  outline: '#27293D',
};

export function buildPetTools(host: PetToolsHost): ToolDef[] {
  const petCharacter: ToolDef = {
    name: 'pet_character',
    capability: 'pet',
    label: '桌宠角色与自由换装',
    description:
      '管理桌宠角色与全部位自由换装拼装。action 支持：' +
      'spec（查看完整的手机端 AI 造宠与装饰/动作规范）、' +
      'create_anime（【最推荐】一站式生成漫级二次元角色：传 name + appearancePrompt + gender?(female/male/neutral) + persona? + generateExpressions?，自动调用画图模型生成绿幕立绘并本地离线抠透明、生成眨眼/笑眼表情、绑定 WebGL2 网格并召唤登场）、' +
      'generate_motion_frames（【按形象图生成动作】传 motionId + poseDesc + frameCount?，以当前角色主立绘为参考图经画图模型 img2img 生成 1~16 帧动作姿态，自动去绿幕并对齐立绘比例，链式参考保证连续，绑定后试播）、' +
      'list（查看全部角色与当前装扮）、create（用已有 spriteUrl 或白模创建角色）、' +
      'update（改名/人设/配色/白模/立绘）、select（切换活跃桌宠并显示）、' +
      'equip（给指定槽位 slot 穿戴或叠戴 partId，支持 offsetX/offsetY/scale/rotation/colorOverride 微调）、' +
      'unequip（卸下某槽位或指定 partId）、save_outfit（保存穿搭方案）、switch_outfit（一键换穿搭）、remove（删除角色）。',
    risk: 'safe-write',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['spec', 'create_anime', 'generate_motion_frames', 'list', 'create', 'update', 'select', 'equip', 'unequip', 'save_outfit', 'switch_outfit', 'set_motion_frames', 'remove'] },
        id: { type: 'string', description: '角色 id（create 可省略自动生成）' },
        name: { type: 'string', description: '角色名字' },
        appearancePrompt: { type: 'string', description: 'create_anime 必填：外貌/发型/瞳色/穿搭详细英文或中文描述（无需写绿幕，引擎会自动拼接规范模板）' },
        gender: { type: 'string', enum: ['female', 'male', 'neutral'], description: 'create_anime 可选：角色性别（female/male/neutral）' },
        generateExpressions: { type: 'boolean', description: 'create_anime 可选：是否同时生成闭眼与开心笑眼表情图（默认 true）' },
        rigId: { type: 'string', description: '白模 ID：white_model / normal_anime 或自定义白模' },
        persona: { type: 'string', description: '角色性格设定' },
        palette: { type: 'object', description: '配色对象 {skin,hair,primary,secondary,accent,eye,blush,outline}' },
        equipped: { type: 'object', description: '初始装配表 { slotId: [{ partId, scale?, colorOverride? }] }' },
        slot: { type: 'string', description: 'equip/unequip 目标部位槽位（如 hat/ears/faceAcc/collar/wingBack/tail/propL/propR/aura）' },
        partId: { type: 'string', description: '部件 ID（先用 pet_part(action="list") 查看全部可用部件）' },
        mode: { type: 'string', enum: ['replace', 'add', 'update'], description: 'equip 模式：replace 替换 / add 叠戴 / update 微调' },
        offsetX: { type: 'number' },
        offsetY: { type: 'number' },
        scale: { type: 'number' },
        rotation: { type: 'number' },
        colorOverride: { type: 'string', description: '单件专属覆色（十六进制）' },
        outfitId: { type: 'string', description: '穿搭方案 ID' },
        outfitName: { type: 'string', description: '穿搭方案名称' },
        spriteUrl: { type: 'string', description: '可选：2D 立绘 URL 或 temp:... 路径（传入即封装为 2D 漫级网格角色）' },
        proportion: { type: 'string', enum: ['normal', 'chibi'], description: '身材比例：normal（正常 6.5 头身）或 chibi（非幼态 Q 版 3.5 头身）' },
        motionId: { type: 'string', description: 'set_motion_frames / generate_motion_frames 必填：目标动作 ID（如 wave_hi / walk / sit_edge / drag_dangle / sleep_zzz）' },
        frames: { type: 'array', items: { type: 'string' }, description: 'set_motion_frames 必填：透明姿态帧图片 URL/temp: 列表（空数组表示清除）' },
        fps: { type: 'number', description: 'set_motion_frames / generate_motion_frames 可选：帧切换速率（默认 5 fps）' },
        poseDesc: { type: 'string', description: 'generate_motion_frames 必填：动作姿态的英文描述（如 "waving hello with one hand, gentle smile"）' },
        frameCount: { type: 'number', description: 'generate_motion_frames 可选：生成帧数 1~16（默认 1；走路等循环动作建议 4~6）' },
        pingPong: { type: 'boolean', description: 'generate_motion_frames 可选：是否往返循环（默认帧数>=3 时开启）' },
      },
      required: ['action'],
    },
    summary: (a) => {
      const act = String(a.action ?? '');
      if (act === 'create_anime') return `漫级造宠 · ${a.name ?? ''}`;
      if (act === 'generate_motion_frames') return `按形象生成动作帧 · ${a.motionId ?? ''}`;
      if (act === 'equip') return `换装 · ${a.slot ?? ''} ← ${a.partId ?? ''}`;
      if (act === 'create') return `创建桌宠 · ${a.name ?? a.rigId ?? ''}`;
      return `桌宠角色 · ${act}`;
    },
    run: async (args): Promise<ToolOutput> => {
      const bundle = await host.getBundle();
      const act = String(args.action ?? '');
      const rigs = getAllRigs(bundle);
      const parts = getAllParts(bundle);

      if (act === 'spec') {
        return { text: PET_AI_AUTHORING_SPEC };
      }

      if (act === 'create_anime') {
        if (!host.generateAnimeSprite) {
          throw new Error('当前环境未配置画图模型，请先在「设置 → 模型服务」或「画廊」配置画图模型，或在 /pet 工坊手动导入透明立绘。');
        }
        const name = String(args.name ?? '新漫级宠').trim().slice(0, 24) || '新漫级宠';
        const appearancePrompt = String(args.appearancePrompt ?? args.persona ?? '').trim();
        if (!appearancePrompt) throw new Error('create_anime 需要提供 appearancePrompt（外貌/发型/穿搭描述）');
        const gender = args.gender === 'male' || args.gender === 'female' ? args.gender : 'neutral';
        const proportion: PetProportion = args.proportion === 'chibi' ? 'chibi' : 'normal';
        const generateExpressions = args.generateExpressions !== false;
        const gen = await host.generateAnimeSprite({ name, appearancePrompt, gender, proportion, generateExpressions });
        const rawId = typeof args.id === 'string' && PET_ID_RE.test(args.id.trim()) ? args.id.trim() : undefined;
        const doc = buildAnimeMeshCharacter({
          id: rawId,
          name,
          imageUrl: gen.basePath,
          avatarUrl: gen.avatarPath,
          blinkUrl: gen.blinkPath,
          happyUrl: gen.happyPath,
          proportion,
          persona: String(args.persona ?? `${name}，按你的审美定制的二次元小伙伴`),
        });
        const next: PetStoreBundle = {
          ...bundle,
          prefs: { ...bundle.prefs, enabled: true, activeCharacterId: doc.id },
          characters: [...bundle.characters.filter((c) => c.id !== doc.id), doc],
        };
        await host.commitBundle(next);
        host.dispatchIntents([{ type: 'play_motion', motionId: 'wave_hi' }, { type: 'say', text: `你好呀，我是 ${doc.name}！`, durationMs: 3600 }], doc.id);
        return {
          text: `已按漫级规范生成并召唤桌宠「${doc.name}」（id=${doc.id}，主立绘=${gen.basePath}${gen.blinkPath ? '，已含眨眼/笑眼平滑表情' : ''}），已自动完成绿幕抠透明并绑定 WebGL2 12×14 网格！`,
        };
      }

      if (act === 'list') {
        const lines = bundle.characters.map(
          (c) =>
            `- [${c.id}] ${c.name}（白模:${c.rigId}${c.id === bundle.prefs.activeCharacterId ? ' · 当前活跃' : ''}）心情${c.drives.mood} · 装扮:${Object.keys(c.equipped).join('/')}`,
        );
        return { text: `桌宠开关：${bundle.prefs.enabled ? '已开启' : '未开启'}\n共 ${bundle.characters.length} 个角色：\n${lines.join('\n')}` };
      }

      if (act === 'create') {
        const proportion: PetProportion = args.proportion === 'normal' ? 'normal' : 'chibi';
        const defaultRigId = proportion === 'normal' ? 'normal_anime' : 'white_model';
        const rigId = typeof args.rigId === 'string' && rigs.some((r) => r.id === args.rigId) ? args.rigId : defaultRigId;
        const rawId = typeof args.id === 'string' && PET_ID_RE.test(args.id.trim()) ? args.id.trim() : `pet_${Date.now().toString(36)}`;
        const name = String(args.name ?? '新星宠').trim().slice(0, 24) || '新星宠';
        const spriteUrl = typeof args.spriteUrl === 'string' ? args.spriteUrl.trim() : '';
        let doc: PetCharacterDoc;
        if (spriteUrl) {
          doc = buildAnimeMeshCharacter({
            id: rawId,
            name,
            imageUrl: spriteUrl,
            proportion,
            persona: String(args.persona ?? '专属漫级二次元桌宠'),
          });
          if (args.equipped && typeof args.equipped === 'object') {
            doc.equipped = args.equipped as Record<string, EquippedPart[]>;
          }
        } else {
          const palette: PetPalette = { ...DEFAULT_PALETTE, ...(args.palette && typeof args.palette === 'object' ? (args.palette as Partial<PetPalette>) : {}) };
          const equipped =
            args.equipped && typeof args.equipped === 'object' ? (args.equipped as Record<string, EquippedPart[]>) : {};
          const now = Date.now();
          doc = {
            id: rawId,
            name,
            rigId,
            renderMode: 'white_model',
            proportion,
            persona: String(args.persona ?? '活泼可爱的 2D 桌面小伙伴').trim().slice(0, 200),
            palette,
            equipped,
            outfits: [],
            drives: { mood: 88, energy: 92, affection: 60, curiosity: 80 },
            memoryScope: `pet.${rawId}`,
            createdAt: now,
            updatedAt: now,
          };
        }
        const next: PetStoreBundle = {
          ...bundle,
          prefs: { ...bundle.prefs, enabled: true, activeCharacterId: doc.id },
          characters: [doc, ...bundle.characters.filter((c) => c.id !== doc.id)],
        };
        await host.commitBundle(next);
        host.dispatchIntents([{ type: 'play_motion', motionId: 'wave_hi' }, { type: 'say', text: `你好呀，我是 ${doc.name}！`, durationMs: 3600 }], doc.id);
        return { text: `已创建并召唤 2D 桌宠「${doc.name}」（id=${doc.id}，模式=${doc.renderMode}，比例=${doc.proportion ?? 'chibi'}），已在屏幕中登场。` };
      }

      const targetId = String(args.id ?? bundle.prefs.activeCharacterId).trim();
      const idx = bundle.characters.findIndex((c) => c.id === targetId);
      if (idx < 0) throw new Error(`找不到桌宠角色：${targetId}`);
      const cur = bundle.characters[idx];

      if (act === 'select') {
        await host.commitBundle({ ...bundle, prefs: { ...bundle.prefs, enabled: true, activeCharacterId: cur.id } });
        host.dispatchIntents([{ type: 'play_motion', motionId: 'wave_hi' }], cur.id);
        return { text: `已切换活跃桌宠为「${cur.name}」并显示在屏幕上。` };
      }

      if (act === 'update') {
        const nextChar: PetCharacterDoc = {
          ...cur,
          ...(typeof args.name === 'string' && args.name.trim() ? { name: args.name.trim().slice(0, 24) } : {}),
          ...(typeof args.persona === 'string' && args.persona.trim() ? { persona: args.persona.trim().slice(0, 200) } : {}),
          ...(typeof args.rigId === 'string' && rigs.some((r) => r.id === args.rigId) ? { rigId: args.rigId } : {}),
          ...(args.proportion === 'normal' || args.proportion === 'chibi' ? { proportion: args.proportion } : {}),
          ...(args.palette && typeof args.palette === 'object' ? { palette: { ...cur.palette, ...(args.palette as Partial<PetPalette>) } } : {}),
          ...(typeof args.spriteUrl === 'string' ? { spriteBase: args.spriteUrl.trim() ? { idleUrl: args.spriteUrl.trim() } : undefined } : {}),
          updatedAt: Date.now(),
        };
        const chars = [...bundle.characters];
        chars[idx] = nextChar;
        await host.commitBundle({ ...bundle, characters: chars });
        return { text: `已更新桌宠「${nextChar.name}」的外观/属性。` };
      }

      if (act === 'set_motion_frames') {
        const motionId = String(args.motionId ?? '').trim();
        if (!motionId) throw new Error('set_motion_frames 需要提供 motionId');
        const frames = Array.isArray(args.frames) ? args.frames.map((x) => String(x)).filter(Boolean) : [];
        const updated = setCharacterMotionFrames(
          cur,
          motionId,
          frames.length
            ? {
                frames,
                ...(typeof args.fps === 'number' ? { fps: args.fps } : {}),
                ...(typeof args.offsetY === 'number' ? { offsetY: args.offsetY } : {}),
              }
            : null,
        );
        const chars = [...bundle.characters];
        chars[idx] = updated;
        await host.commitBundle({ ...bundle, characters: chars });
        if (frames.length) host.dispatchIntents([{ type: 'play_motion', motionId }], updated.id);
        return {
          text: frames.length
            ? `已为「${updated.name}」的动作 ${motionId} 绑定 ${frames.length} 张 2D 姿态帧并试播。`
            : `已清除「${updated.name}」的动作 ${motionId} 独立姿态帧（恢复站立网格动画）。`,
        };
      }

      if (act === 'generate_motion_frames') {
        if (!host.generateMotionPoseFrames) {
          throw new Error('当前环境未配置画图模型，无法按形象图生成动作帧；请先在「画廊 → 配置」或「设置 → 模型服务」添加画图模型，或在 /pet 工坊手动上传姿态帧。');
        }
        const motionId = String(args.motionId ?? '').trim();
        if (!motionId) throw new Error('generate_motion_frames 需要提供 motionId');
        const poseDesc = String(args.poseDesc ?? '').trim();
        if (!poseDesc) throw new Error('generate_motion_frames 需要提供 poseDesc（动作姿态描述）');
        const gen = await host.generateMotionPoseFrames({
          character: cur,
          motionId,
          poseDesc,
          ...(typeof args.frameCount === 'number' ? { frameCount: args.frameCount } : {}),
          ...(typeof args.fps === 'number' ? { fps: args.fps } : {}),
          ...(typeof args.pingPong === 'boolean' ? { pingPong: args.pingPong } : {}),
        });
        const updated = setCharacterMotionFrames(cur, motionId, {
          frames: gen.framePaths,
          fps: gen.fps,
          ...(gen.pingPong ? { pingPong: true } : {}),
        });
        const chars = [...bundle.characters];
        chars[idx] = updated;
        await host.commitBundle({ ...bundle, characters: chars });
        host.dispatchIntents([{ type: 'play_motion', motionId }], updated.id);
        return {
          text: `已按「${cur.name}」的主立绘为参考生成 ${gen.framePaths.length} 帧「${motionId}」动作（自动去绿幕并对齐立绘比例${gen.pingPong ? ' · 往返循环' : ''}），已绑定并试播。`,
        };
      }

      if (act === 'equip') {
        const slot = String(args.slot ?? '').trim();
        const partId = String(args.partId ?? '').trim();
        if (!slot || !partId) throw new Error('equip 需要提供 slot 与 partId');
        const asset = parts.find((p) => p.id === partId);
        if (!asset) throw new Error(`部件库中找不到部件：${partId}（请先用 pet_part(action="list") 查询或 register 注册）`);
        const rig = rigs.find((r) => r.id === cur.rigId) ?? rigs[0];
        const eq: EquippedPart = {
          partId,
          ...(typeof args.offsetX === 'number' ? { offsetX: args.offsetX } : {}),
          ...(typeof args.offsetY === 'number' ? { offsetY: args.offsetY } : {}),
          ...(typeof args.scale === 'number' ? { scale: Math.max(0.2, Math.min(3, args.scale)) } : {}),
          ...(typeof args.rotation === 'number' ? { rotation: args.rotation } : {}),
          ...(typeof args.colorOverride === 'string' && args.colorOverride.trim() ? { colorOverride: args.colorOverride.trim() } : {}),
        };
        const mode = (args.mode === 'add' || args.mode === 'update' ? args.mode : 'replace') as 'replace' | 'add' | 'update';
        const updated = equipPartOnCharacter(cur, rig, slot, eq, mode);
        const chars = [...bundle.characters];
        chars[idx] = updated;
        await host.commitBundle({ ...bundle, prefs: { ...bundle.prefs, enabled: true }, characters: chars });
        host.dispatchIntents([{ type: 'spawn_particles', kind: 'sparkle', count: 5 }], updated.id);
        return { text: `已为「${updated.name}」的 ${slot} 槽位装配「${asset.name}」（${partId}）。` };
      }

      if (act === 'unequip') {
        const slot = String(args.slot ?? '').trim();
        if (!slot) throw new Error('unequip 需要提供 slot');
        const updated = unequipPartOnCharacter(cur, slot, typeof args.partId === 'string' ? args.partId.trim() : undefined);
        const chars = [...bundle.characters];
        chars[idx] = updated;
        await host.commitBundle({ ...bundle, characters: chars });
        return { text: `已卸下「${updated.name}」的 ${slot} 槽位装饰。` };
      }

      if (act === 'save_outfit') {
        const oid = String(args.outfitId ?? `fit_${Date.now().toString(36)}`).trim();
        const oName = String(args.outfitName ?? '我的穿搭').trim().slice(0, 20);
        const preset = { id: oid, name: oName, palette: { ...cur.palette }, equipped: structuredClone(cur.equipped) };
        const updated: PetCharacterDoc = {
          ...cur,
          outfits: [...cur.outfits.filter((o) => o.id !== oid), preset],
          activeOutfitId: oid,
          updatedAt: Date.now(),
        };
        const chars = [...bundle.characters];
        chars[idx] = updated;
        await host.commitBundle({ ...bundle, characters: chars });
        return { text: `已为「${updated.name}」保存穿搭方案「${oName}」（id=${oid}）。` };
      }

      if (act === 'switch_outfit') {
        const oid = String(args.outfitId ?? '').trim();
        const hit = cur.outfits.find((o) => o.id === oid || o.name === oid);
        if (!hit) throw new Error(`找不到穿搭方案：${oid}`);
        const updated: PetCharacterDoc = {
          ...cur,
          palette: hit.palette ? { ...cur.palette, ...hit.palette } : cur.palette,
          equipped: structuredClone(hit.equipped),
          activeOutfitId: hit.id,
          updatedAt: Date.now(),
        };
        const chars = [...bundle.characters];
        chars[idx] = updated;
        await host.commitBundle({ ...bundle, characters: chars });
        host.dispatchIntents([{ type: 'play_motion', motionId: 'poke_happy' }], updated.id);
        return { text: `已切换「${updated.name}」的穿搭为「${hit.name}」。` };
      }

      if (act === 'remove') {
        const next = removeCharacterFromBundle(bundle, cur.id);
        await host.commitBundle(next);
        return { text: `已删除桌宠角色「${cur.name}」。` };
      }

      throw new Error(`未知 pet_character action：${act}`);
    },
  };

  const petPart: ToolDef = {
    name: 'pet_part',
    capability: 'pet',
    label: '桌宠部位装饰库',
    description:
      '查看或向共享部件库注册新部位装饰件（支持净化 SVG 矢量片段，基准坐标 -50~50，支持 var(--primary)/var(--accent)/var(--hair)/var(--skin) 自动联动配色；或传入贴图 imageUrl）。注册后所有角色都可自由拼装。',
    risk: 'safe-write',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'register', 'remove'] },
        slot: { type: 'string', description: '筛选或绑定的部位槽位（hat/ears/faceAcc/hairFront/hairBack/eyes/mouth/outfit/collar/wingBack/tail/propL/propR/aura）' },
        id: { type: 'string', description: '部件 ID（小写字母/数字/下划线）' },
        name: { type: 'string', description: '部件名称' },
        svg: { type: 'string', description: '矢量 SVG 片段（原点 0,0，范围 -50..50，可用 var(--primary) 等调色变量）' },
        imageUrl: { type: 'string', description: '贴图地址（temp:... / data:image/... / https://...），与 svg 二选一' },
        scale: { type: 'number', description: '默认缩放（默认 1）' },
      },
      required: ['action'],
    },
    summary: (a) => `桌宠部件 · ${a.action ?? ''}${a.name ? ` ${a.name}` : ''}`,
    run: async (args): Promise<ToolOutput> => {
      const bundle = await host.getBundle();
      const act = String(args.action ?? '');
      if (act === 'list') {
        const filterSlot = typeof args.slot === 'string' ? args.slot.trim() : '';
        const list = getAllParts(bundle).filter((p) => !filterSlot || p.slot === filterSlot);
        const bySlot = new Map<string, string[]>();
        for (const p of list) {
          const arr = bySlot.get(p.slot) ?? [];
          arr.push(`${p.id}(${p.name})`);
          bySlot.set(p.slot, arr);
        }
        const text = [...bySlot.entries()].map(([s, items]) => `- ${s}: ${items.join('、')}`).join('\n');
        return { text: `共 ${list.length} 个可用部位装饰件：\n${text || '暂无'}` };
      }
      if (act === 'register') {
        const id = String(args.id ?? '').trim();
        if (!PET_ID_RE.test(id)) throw new Error('部件 id 需为 2~36 位小写字母/数字/下划线，且以字母开头');
        const slot = String(args.slot ?? '').trim();
        if (!slot) throw new Error('缺少部位槽位 slot');
        const name = String(args.name ?? id).trim().slice(0, 24);
        const rawSvg = typeof args.svg === 'string' ? sanitizePetSvg(args.svg) : '';
        const imageUrl = typeof args.imageUrl === 'string' ? args.imageUrl.trim() : '';
        if (!rawSvg && !imageUrl) throw new Error('请提供 svg 矢量片段或 imageUrl 贴图');
        const asset: PetPartAsset = {
          id,
          name,
          slot,
          kind: rawSvg ? 'svg' : 'image',
          ...(rawSvg ? { svg: rawSvg } : { imageUrl }),
          scale: Number.isFinite(Number(args.scale)) ? Math.max(0.2, Math.min(3, Number(args.scale))) : 1,
          createdAt: Date.now(),
        };
        const nextParts = [asset, ...bundle.customParts.filter((p) => p.id !== id)].slice(0, 120);
        await host.commitBundle({ ...bundle, customParts: nextParts });
        return { text: `已注册装饰部件「${name}」（id=${id}，槽位=${slot}），现在可用 pet_character(action="equip", slot="${slot}", partId="${id}") 直接穿戴。` };
      }
      if (act === 'remove') {
        const id = String(args.id ?? '').trim();
        const nextParts = bundle.customParts.filter((p) => p.id !== id);
        if (nextParts.length === bundle.customParts.length) throw new Error(`未找到自定义部件：${id}`);
        await host.commitBundle({ ...bundle, customParts: nextParts });
        return { text: `已删除自定义部件 ${id}。` };
      }
      throw new Error(`未知 pet_part action：${act}`);
    },
  };

  const petRig: ToolDef = {
    name: 'pet_rig',
    capability: 'pet',
    label: '桌宠白模定义',
    description: '查看现有白模骨骼与槽位表，或注册全新的自定义骨骼白模（bones 骨骼树 + slots 挂接槽位表 + spring 物理参数）。',
    risk: 'safe-write',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'register', 'remove'] },
        id: { type: 'string', description: '白模 ID' },
        rig: { type: 'object', description: '完整 PetRigDef 对象 { id, name, desc, width, height, bones:[...], slots:[...] }' },
      },
      required: ['action'],
    },
    summary: (a) => `桌宠白模 · ${a.action ?? ''}`,
    run: async (args): Promise<ToolOutput> => {
      const bundle = await host.getBundle();
      const act = String(args.action ?? '');
      if (act === 'list') {
        const rigs = getAllRigs(bundle);
        return {
          text: rigs
            .map((r) => `- [${r.id}] ${r.name}（${r.bones.length} 骨 / ${r.slots.length} 槽位：${r.slots.map((s) => s.id).join(',')}）${r.desc ? ` — ${r.desc}` : ''}`)
            .join('\n'),
        };
      }
      if (act === 'register') {
        const v = validatePetRig(args.rig ?? args);
        if (v.error || !v.rig) throw new Error(v.error || '白模定义无效');
        const nextRigs = [v.rig, ...bundle.customRigs.filter((r) => r.id !== v.rig!.id)].slice(0, 30);
        await host.commitBundle({ ...bundle, customRigs: nextRigs });
        return { text: `已注册自定义白模「${v.rig.name}」（id=${v.rig.id}，${v.rig.bones.length} 骨，${v.rig.slots.length} 槽位）。` };
      }
      if (act === 'remove') {
        const id = String(args.id ?? '').trim();
        const nextRigs = bundle.customRigs.filter((r) => r.id !== id);
        if (nextRigs.length === bundle.customRigs.length) throw new Error(`未找到自定义白模：${id}`);
        await host.commitBundle({ ...bundle, customRigs: nextRigs });
        return { text: `已删除自定义白模 ${id}。` };
      }
      throw new Error(`未知 pet_rig action：${act}`);
    },
  };

  const petMotion: ToolDef = {
    name: 'pet_motion',
    capability: 'pet',
    label: '桌宠动作注册与播放',
    description:
      '查看、注册或立即播放桌宠动作。注册新动作只需提供 2~8 个关键帧 JSON（t: 0..1, bones: { head/body/armL/armR/legL/legR/tail: { rot, x, y, sx, sy } }），引擎自动 60fps 缓动插值、200ms 交叉融合与弹簧跟随，跨同白模角色全部通用。',
    risk: 'safe-write',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'register', 'play', 'remove'] },
        id: { type: 'string', description: '动作 ID' },
        name: { type: 'string', description: '动作名称' },
        durationMs: { type: 'number', description: '单次循环时长毫秒（默认 1000）' },
        loop: { type: 'boolean', description: '是否循环播放' },
        easing: { type: 'string', enum: ['linear', 'easeInOut', 'easeOutBack', 'bounce'] },
        face: { type: 'string', enum: ['normal', 'happy', 'shy', 'think', 'work', 'sleepy', 'surprised', 'dizzy', 'wink'] },
        particles: { type: 'string', enum: ['heart', 'sparkle', 'zzz', 'music', 'sweat', 'alert', 'star'] },
        keyframes: { type: 'array', description: '关键帧数组 [{ t: 0..1, bones: { armR: { rot: -140 }, ... } }]' },
      },
      required: ['action'],
    },
    summary: (a) => `桌宠动作 · ${a.action ?? ''} ${a.id ?? a.name ?? ''}`.trim(),
    run: async (args): Promise<ToolOutput> => {
      const bundle = await host.getBundle();
      const act = String(args.action ?? '');
      const all = getAllMotions(bundle);
      if (act === 'list') {
        return { text: all.map((m) => `- [${m.id}] ${m.name}（${m.durationMs}ms${m.loop ? ' · 循环' : ''}）`).join('\n') };
      }
      if (act === 'play') {
        const id = String(args.id ?? '').trim();
        const hit = all.find((m) => m.id === id);
        if (!hit) throw new Error(`找不到动作：${id}`);
        host.dispatchIntents([{ type: 'play_motion', motionId: hit.id, ...(typeof args.loop === 'boolean' ? { loop: args.loop } : {}) }]);
        return { text: `已让桌宠播放动作「${hit.name}」（${hit.id}）。` };
      }
      if (act === 'register') {
        const id = String(args.id ?? '').trim();
        if (!PET_ID_RE.test(id)) throw new Error('动作 id 需为 2~36 位小写字母/数字/下划线，且以字母开头');
        const kfs = Array.isArray(args.keyframes) ? args.keyframes : [];
        if (kfs.length < 2) throw new Error('至少需要 2 个关键帧（t: 0 到 t: 1）');
        const clip: PetMotionClip = {
          id,
          name: String(args.name ?? id).trim().slice(0, 24),
          durationMs: Math.max(180, Math.min(10_000, Number(args.durationMs) || 1000)),
          loop: args.loop === true,
          easing: (['linear', 'easeInOut', 'easeOutBack', 'bounce'].includes(String(args.easing)) ? args.easing : 'easeInOut') as PetMotionClip['easing'],
          ...(typeof args.face === 'string' ? { face: args.face as PetMotionClip['face'] } : {}),
          ...(typeof args.particles === 'string' ? { particles: args.particles as PetMotionClip['particles'] } : {}),
          keyframes: (kfs as Array<Record<string, unknown>>)
            .map((k) => ({
              t: Math.max(0, Math.min(1, Number(k.t) || 0)),
              bones: k.bones && typeof k.bones === 'object' ? (k.bones as PetMotionClip['keyframes'][number]['bones']) : {},
              ...(typeof k.face === 'string' ? { face: k.face as PetMotionClip['face'] } : {}),
            }))
            .sort((a, b) => a.t - b.t),
        };
        const nextMotions = [clip, ...bundle.customMotions.filter((m) => m.id !== id)].slice(0, 80);
        await host.commitBundle({ ...bundle, customMotions: nextMotions });
        host.dispatchIntents([{ type: 'play_motion', motionId: clip.id }]);
        return { text: `已注册新动作「${clip.name}」（id=${clip.id}，${clip.keyframes.length} 帧）并立即试播。` };
      }
      if (act === 'remove') {
        const id = String(args.id ?? '').trim();
        const nextMotions = bundle.customMotions.filter((m) => m.id !== id);
        if (nextMotions.length === bundle.customMotions.length) throw new Error(`未找到自定义动作：${id}`);
        await host.commitBundle({ ...bundle, customMotions: nextMotions });
        return { text: `已删除自定义动作 ${id}。` };
      }
      throw new Error(`未知 pet_motion action：${act}`);
    },
  };

  const petBehavior: ToolDef = {
    name: 'pet_behavior',
    capability: 'pet',
    label: '桌宠行为规则与实时表演',
    description:
      '注册/管理事件行为规则（trigger 如 ai.thinking/ai.done/pet.tap/pet.pat_head/phone.notification/chat.keyword/time.period → actions 动作/台词/粒子/换装序列），或调 action="react" 让桌宠立即在屏幕上做表情、播动作、说气泡台词。',
    risk: 'safe-write',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'register', 'toggle', 'remove', 'react'] },
        id: { type: 'string' },
        name: { type: 'string' },
        trigger: { type: 'string', description: '触发事件类型（ai.thinking/ai.tool_start/ai.done/ai.error/ai.interactive/pet.tap/pet.pat_head/phone.notification/chat.keyword/time.period 等）' },
        condition: { type: 'object', description: '可选触发条件 { keyword?, timePeriod?, minMood?, maxMood?, characterId? }' },
        priority: { type: 'number' },
        cooldownMs: { type: 'number' },
        enabled: { type: 'boolean' },
        actions: { type: 'array', description: 'PetIntent 动作数组，如 [{type:"play_motion",motionId:"celebrate"},{type:"say",text:"太棒啦"}]' },
        motionId: { type: 'string', description: 'react 快捷参数：立即播放的动作 ID' },
        face: { type: 'string', description: 'react 快捷参数：临时表情' },
        say: { type: 'string', description: 'react 快捷参数：气泡台词' },
        particles: { type: 'string', description: 'react 快捷参数：粒子类型' },
      },
      required: ['action'],
    },
    summary: (a) => (a.action === 'react' ? `桌宠表演 · ${a.say || a.motionId || ''}` : `桌宠行为 · ${a.action ?? ''}`),
    run: async (args): Promise<ToolOutput> => {
      const bundle = await host.getBundle();
      const act = String(args.action ?? '');

      if (act === 'react') {
        const intents: PetIntent[] = [];
        if (typeof args.motionId === 'string' && args.motionId.trim()) {
          intents.push({ type: 'play_motion', motionId: args.motionId.trim() });
        }
        if (typeof args.face === 'string' && args.face.trim()) {
          intents.push({ type: 'set_face', face: args.face.trim() as PetIntent & { type: 'set_face' } extends { face: infer F } ? F : never, durationMs: 3600 });
        }
        if (typeof args.say === 'string' && args.say.trim()) {
          intents.push({ type: 'say', text: args.say.trim().slice(0, 80), durationMs: 4200 });
        }
        if (typeof args.particles === 'string' && args.particles.trim()) {
          intents.push({ type: 'spawn_particles', kind: args.particles.trim() as 'heart', count: 5 });
        }
        if (Array.isArray(args.actions)) {
          for (const it of args.actions as PetIntent[]) intents.push(it);
        }
        if (!intents.length) throw new Error('react 至少需要提供 motionId / face / say / particles / actions 之一');
        host.dispatchIntents(intents);
        return { text: `已触发桌宠实时表演（${intents.length} 个动作意图）。` };
      }

      if (act === 'list') {
        return {
          text: bundle.rules
            .map((r) => `- [${r.id}] ${r.enabled ? '✅' : '⏸'} ${r.name}（触发:${r.trigger} · 优先级:${r.priority} · 动作:${r.actions.map((a) => a.type).join('+')}）`)
            .join('\n'),
        };
      }

      if (act === 'register') {
        const id = String(args.id ?? `rule_${Date.now().toString(36)}`).trim();
        if (!PET_ID_RE.test(id)) throw new Error('规则 id 格式不合法');
        const trigger = String(args.trigger ?? '').trim() as PetTriggerKind;
        const actions = Array.isArray(args.actions) ? (args.actions as PetIntent[]) : [];
        if (!trigger || !actions.length) throw new Error('register 需要提供 trigger 与非空 actions 数组');
        const rule: PetBehaviorRule = {
          id,
          name: String(args.name ?? id).trim().slice(0, 32),
          enabled: args.enabled !== false,
          trigger,
          ...(args.condition && typeof args.condition === 'object' ? { condition: args.condition as PetBehaviorRule['condition'] } : {}),
          priority: Number.isFinite(Number(args.priority)) ? Number(args.priority) : 20,
          cooldownMs: Math.max(0, Number(args.cooldownMs) || 2000),
          actions,
        };
        const nextRules = [rule, ...bundle.rules.filter((r) => r.id !== id)].slice(0, 80);
        await host.commitBundle({ ...bundle, rules: nextRules });
        return { text: `已注册行为规则「${rule.name}」（当 ${rule.trigger} 时执行 ${rule.actions.length} 个动作）。` };
      }

      if (act === 'toggle') {
        const id = String(args.id ?? '').trim();
        const hit = bundle.rules.find((r) => r.id === id);
        if (!hit) throw new Error(`找不到规则：${id}`);
        const enabled = typeof args.enabled === 'boolean' ? args.enabled : !hit.enabled;
        const nextRules = bundle.rules.map((r) => (r.id === id ? { ...r, enabled } : r));
        await host.commitBundle({ ...bundle, rules: nextRules });
        return { text: `行为规则「${hit.name}」已${enabled ? '启用' : '暂停'}。` };
      }

      if (act === 'remove') {
        const id = String(args.id ?? '').trim();
        const nextRules = bundle.rules.filter((r) => r.id !== id);
        if (nextRules.length === bundle.rules.length) throw new Error(`找不到规则：${id}`);
        await host.commitBundle({ ...bundle, rules: nextRules });
        return { text: `已删除行为规则 ${id}。` };
      }

      throw new Error(`未知 pet_behavior action：${act}`);
    },
  };

  return [petCharacter, petPart, petRig, petMotion, petBehavior];
}
