/**
 * Polaris Phone 桌宠核心类型契约（v4.0）：
 * 五层完全解耦：
 * 1) 白模与全部位自由拼装（PetRigDef / PetSlotDef / PetPartAsset / EquippedPart / PetOutfit）；
 * 2) 60fps 动画与物理（PetBonePose / PetMotionClip / PetActorRuntime / PetParticle）；
 * 3) 行为规则与事件（PetTriggerKind / PetBehaviorRule / PetIntent）；
 * 4) 世界感知与可插拔决策大脑（WorldPercept / PetDrives / PetBrain，预留 Phase 3 世界与 AI 自主意识零重构接入）。
 */

export type PetFaceKind = 'normal' | 'happy' | 'shy' | 'think' | 'work' | 'sleepy' | 'surprised' | 'dizzy' | 'wink';

export type PetSlotId =
  | 'hairBack'
  | 'headBase'
  | 'ears'
  | 'eyes'
  | 'eyebrows'
  | 'mouth'
  | 'cheek'
  | 'hairFront'
  | 'faceAcc'
  | 'hat'
  | 'outfit'
  | 'collar'
  | 'wingBack'
  | 'tail'
  | 'propL'
  | 'propR'
  | 'shoes'
  | 'aura'
  | string;

export interface PetSpringConfig {
  /** 弹簧刚度（越大回弹越快，建议 60~260） */
  stiffness: number;
  /** 阻尼系数（建议 8~22） */
  damping: number;
  /** 最大偏转角（度） */
  maxAngle: number;
  /** 跟随父速度敏感度（正/负控制甩动方向） */
  inertia?: number;
}

export interface PetBoneShape {
  kind: 'circle' | 'ellipse' | 'capsule' | 'roundedRect' | 'blob' | 'none';
  w: number;
  h: number;
  ox?: number;
  oy?: number;
  radius?: number;
  fillToken?: 'skin' | 'primary' | 'secondary' | 'accent' | 'hair' | 'outline' | string;
  stroke?: boolean;
}

export interface PetBoneDef {
  id: string;
  parent: string | null;
  /** 相对父骨骼的本地锚点（基准坐标系：角色高约 120 单位，原点在脚底中心 (0, 0)，向上为负 Y） */
  pivot: [number, number];
  /** 语义标签，跨白模复用通用动作（root/body/head/armL/armR/legL/legR/tail/earL/earR/hairBack/hairFront/wing） */
  tag?: string;
  length: number;
  zIndex: number;
  baseShape?: PetBoneShape;
  spring?: PetSpringConfig;
}

export interface PetSlotDef {
  id: PetSlotId;
  label: string;
  category: 'head' | 'face' | 'acc' | 'body' | 'back' | 'prop';
  boneId: string;
  anchor: [number, number];
  zOffset: number;
  /** 是否允许同槽位多件叠戴（例如 hat / faceAcc / aura） */
  multi?: boolean;
  defaultScale?: number;
}

/** 可定义白模蓝图（内置 3 套 + 用户/AI 自定义注册） */
export interface PetRigDef {
  id: string;
  name: string;
  desc: string;
  builtin?: boolean;
  /** 基准包围盒尺寸（逻辑单位） */
  width: number;
  height: number;
  /** 软体挤压拉伸倍率（团子白模更高） */
  squashFactor?: number;
  bones: PetBoneDef[];
  slots: PetSlotDef[];
}

export interface PetPalette {
  skin: string;
  hair: string;
  primary: string;
  secondary: string;
  accent: string;
  eye: string;
  blush: string;
  outline: string;
}

/** 共享部件资产：支持矢量绘制原语 / 净化 SVG 片段 / 贴图(temp: 或 dataUrl) */
export interface PetPartAsset {
  id: string;
  name: string;
  slot: PetSlotId;
  /** 适用的白模白名单；省略或空数组表示全部白模通用 */
  compatibleRigs?: string[];
  kind: 'builtin' | 'svg' | 'image';
  /** kind='builtin' 时指向 pet-parts.ts 里的矢量绘制器 key */
  rendererKey?: string;
  /** kind='svg' 时的已净化 SVG 片段（基准 viewBox -50 -50 100 100，支持 var(--primary)/--accent/--hair/--skin/--eye） */
  svg?: string;
  /** kind='image' 时的贴图路径（temp:... / data:image/... / https://...） */
  imageUrl?: string;
  /** 部件默认缩放 */
  scale?: number;
  builtin?: boolean;
  createdAt?: number;
}

/** 挂在某个槽位上的实例（支持单件精细微调位置/缩放/旋转/前后层级/专属改色） */
export interface EquippedPart {
  partId: string;
  offsetX?: number;
  offsetY?: number;
  scale?: number;
  rotation?: number;
  zBias?: number;
  flipX?: boolean;
  colorOverride?: string;
  visible?: boolean;
}

export interface PetOutfitPreset {
  id: string;
  name: string;
  palette?: Partial<PetPalette>;
  equipped: Record<string, EquippedPart[]>;
}

/** 轻量生理与情绪内驱（供 RuleBrain 条件判断与 Phase 3 AI 自主意识大脑决策） */
export interface PetDrives {
  /** 0~100 心情 */
  mood: number;
  /** 0~100 精力 */
  energy: number;
  /** 0~100 亲密度 */
  affection: number;
  /** 0~100 好奇心 */
  curiosity: number;
}

/** 单个动作绑定的 2D 多姿态透明帧序列（Shimeji 风格 + WebGL2 网格混合） */
export interface PetMotionSpriteFrames {
  /** 该动作对应的透明帧序列（1 帧静态姿态或 2~16 帧循环动画，如走路/挥手/坐姿/拎起挣扎） */
  frames: string[];
  /** 帧切换速率（默认 5 fps） */
  fps?: number;
  /** 是否往返循环（0→1→…→n-1→n-2→…→1，适合挥手/摸头/坐底栏/拎起/思考/睡觉等往复动作） */
  pingPong?: boolean;
  /** 跨帧柔和融合窗口（毫秒，默认 120ms，上限为单帧时长的 48%） */
  blendMs?: number;
  /** 姿态锚点垂直偏移（像素，如坐底栏时微调下沉） */
  offsetY?: number;
}

export interface PetMeshLayerDef {
  id: string;
  url: string;
  /** 表情替换贴图（如 blink / happy / shy / sleepy，复用同一网格零位移） */
  variants?: Partial<Record<PetFaceKind | 'blink', string>>;
  /** 按 motionId 绑定的真实 2D 多姿态动作帧序列（优先于默认站立帧，带 120ms 柔和跨帧融合） */
  motionFrames?: Partial<Record<string, PetMotionSpriteFrames>>;
  deform: 'torso_breathe' | 'bend_ribbon' | 'face_parallax' | 'rigid';
  /** 网格细分数（默认 12x14） */
  cols?: number;
  rows?: number;
  zIndex?: number;
  zDepth?: number;
  springStrength?: number;
}

export interface PetLayeredAtlas {
  /** 逻辑绘制尺寸（脚底中心为原点 (0,0)，向上为 -height） */
  width: number;
  height: number;
  /** 跨应用悬浮窗 128px 透明头像路径 */
  avatarUrl?: string;
  layers: PetMeshLayerDef[];
}

export type PetProportion = 'normal' | 'chibi';
export type PetRenderMode = 'atlas_mesh' | 'white_model';

export interface PetCharacterDoc {
  id: string;
  name: string;
  rigId: string;
  /** 身材比例：normal = 正常动漫 6.5 头身；chibi = Q 版（新建默认 3.5 头身，旧数据缺省 2.5 头身） */
  proportion?: PetProportion;
  /** 头身数（用于精细解析网格分区与表情/头像裁切；缺省时 normal→6.5、旧 chibi→2.5） */
  headRatio?: number;
  /** 渲染模式：atlas_mesh = 2D 漫级网格+多姿态帧；white_model = 2D 骨骼素体白模 */
  renderMode?: PetRenderMode;
  persona: string;
  palette: PetPalette;
  /** 槽位装配表：slotId -> 已穿戴部件数组（支持多件叠戴与单独微调） */
  equipped: Record<string, EquippedPart[]>;
  /** 命名穿搭方案（如 日常 / 睡衣 / 工作装） */
  outfits: PetOutfitPreset[];
  activeOutfitId?: string;
  /** 漫级分层网格图集（2D 轻量模式） */
  atlas?: PetLayeredAtlas;
  /** 可选：单图立绘弹簧混合态 */
  spriteBase?: {
    idleUrl: string;
    faces?: Partial<Record<PetFaceKind, string>>;
  };
  /** 角色专属台词池（按事件分组） */
  phrases?: Partial<Record<string, string[]>>;
  drives: PetDrives;
  /** 独立记忆作用域（预留角色隔离记忆空间 pet.<id>） */
  memoryScope: string;
  createdAt: number;
  updatedAt: number;
}

// ============================================================ 动作片段（Motion Clip）

export interface PetBoneTransform {
  rot?: number; // 角度（度）
  x?: number;
  y?: number;
  sx?: number;
  sy?: number;
}

export interface PetMotionKeyframe {
  /** 归一化时间 0..1 */
  t: number;
  /** 键可以是具体 boneId 或语义 tag（head/body/armL/armR/legL/legR/tail/earL/earR） */
  bones: Record<string, PetBoneTransform>;
  face?: PetFaceKind;
}

export interface PetMotionClip {
  id: string;
  name: string;
  durationMs: number;
  loop: boolean;
  easing?: 'linear' | 'easeInOut' | 'easeOutBack' | 'bounce';
  face?: PetFaceKind;
  /** 动作期间可选临时装备的道具（动作结束后自动卸下） */
  tempParts?: Array<{ slot: PetSlotId; partId: string }>;
  /** 动作触发的粒子特效 */
  particles?: 'heart' | 'sparkle' | 'zzz' | 'music' | 'sweat' | 'alert' | 'star';
  nextMotionId?: string;
  keyframes: PetMotionKeyframe[];
  builtin?: boolean;
}

// ============================================================ 行为规则、意图与世界/大脑接口

export type PetTriggerKind =
  | 'ai.thinking'
  | 'ai.tool_start'
  | 'ai.done'
  | 'ai.error'
  | 'ai.interactive'
  | 'pet.tap'
  | 'pet.double_tap'
  | 'pet.pat_head'
  | 'pet.drag_start'
  | 'pet.throw_land'
  | 'pet.idle_timeout'
  | 'phone.notification'
  | 'phone.battery_low'
  | 'phone.charging'
  | 'phone.shake'
  | 'chat.keyword'
  | 'time.period';

/** 躯体唯一消费的标准意图指令（无论来自用户手势、规则机还是未来 AI 自主大脑） */
export type PetIntent =
  | { type: 'play_motion'; motionId: string; loop?: boolean }
  | { type: 'set_face'; face: PetFaceKind; durationMs?: number }
  | { type: 'say'; text: string; durationMs?: number }
  | { type: 'spawn_particles'; kind: 'heart' | 'sparkle' | 'zzz' | 'music' | 'sweat' | 'alert' | 'star'; count?: number }
  | { type: 'equip_part'; slot: PetSlotId; part: EquippedPart }
  | { type: 'unequip_slot'; slot: PetSlotId; partId?: string }
  | { type: 'switch_outfit'; outfitId: string }
  | { type: 'move_to'; target: 'left_edge' | 'right_edge' | 'center' | 'random' | { x: number; y: number } }
  | { type: 'vibrate'; ms?: number }
  | { type: 'speak'; text: string }
  | { type: 'open_panel'; panelId: string }
  | { type: 'ask_ai'; prompt: string };

export interface PetBehaviorCondition {
  /** chat.keyword 关键词或 phone.notification 匹配文本 */
  keyword?: string;
  /** time.period 时段（morning / noon / afternoon / evening / night） */
  timePeriod?: 'morning' | 'noon' | 'afternoon' | 'evening' | 'night';
  /** 仅当心情/精力满足范围时触发 */
  minMood?: number;
  maxMood?: number;
  maxEnergy?: number;
  /** 仅特定角色生效（省略=全部角色通用） */
  characterId?: string;
}

export interface PetBehaviorRule {
  id: string;
  name: string;
  enabled: boolean;
  trigger: PetTriggerKind;
  condition?: PetBehaviorCondition;
  priority: number;
  cooldownMs: number;
  /** 触发后对生理内驱的微调 */
  driveDelta?: Partial<PetDrives>;
  actions: PetIntent[];
  builtin?: boolean;
}

export interface WorldEvent {
  kind: PetTriggerKind;
  at: number;
  detail?: string;
  actorId?: string;
  meta?: Record<string, unknown>;
}

export interface WorldObjectRef {
  id: string;
  kind: string;
  label: string;
  x: number;
  y: number;
  interactable?: boolean;
}

/** 面向未来的世界感知快照（应用浮层 = worldId:'overlay'，未来可扩展为 room/town 多角色世界） */
export interface WorldPercept {
  worldId: string;
  now: number;
  timePeriod: 'morning' | 'noon' | 'afternoon' | 'evening' | 'night';
  bounds: { width: number; height: number; topSafe: number; bottomSafe: number };
  objects: WorldObjectRef[];
  otherActors: Array<{ id: string; name: string; x: number; y: number; motionId: string }>;
  recentEvents: WorldEvent[];
}

/** 可插拔决策脑接口（Phase 1 = RuleBrain；Phase 3 = AutonomousBrain） */
export interface PetBrain {
  readonly id: string;
  onEvent(actor: PetCharacterDoc, ev: WorldEvent, percept: WorldPercept): PetIntent[];
  onHeartbeat?(actor: PetCharacterDoc, percept: WorldPercept): Promise<PetIntent[]> | PetIntent[];
}

/** 持久化在 plugin_kv('pet') 里的配置与偏好 */
export interface PetPrefs {
  enabled: boolean;
  activeCharacterId: string;
  /** 应用内宠物默认缩放 0.5 ~ 2.2 */
  scale: number;
  /** 白模模式下是否显示工程骨骼连线与关节标尺 */
  showSkeletonOverlay?: boolean;
  /** 是否在设置页/工坊打开时自动退让隐藏 */
  autoHideOnPanels: boolean;
  /** 是否开启物理重力与抛掷弹跳 */
  physicsEnabled: boolean;
  /** 贴边静置是否自动扒边探头 */
  edgePeek: boolean;
  /** 是否允许弹出对话气泡 */
  bubblesEnabled: boolean;
  /** Android 跨应用系统悬浮球是否替换为迷你桌宠外观 */
  nativeOverlayPet: boolean;
  /** 预留 Phase 3：AI 自主意识心跳开关（Phase 1 默认关闭，零额外 Token 消耗） */
  autonomousMindEnabled: boolean;
  /** 用户手动删除的内置角色 ID 列表（刷新不复活，可在工坊一键恢复默认） */
  deletedSeedIds?: string[];
  /** 内置种子立绘版本号（升级默认男女大学生立绘时自动迁移未自定义过的种子尺寸/路径） */
  seedAssetVersion?: number;
  /** 持久化应用内坐标 */
  pos?: { x: number; y: number };
}

export const DEFAULT_PET_PREFS: PetPrefs = {
  enabled: false,
  activeCharacterId: 'anime_star',
  scale: 1,
  showSkeletonOverlay: true,
  autoHideOnPanels: true,
  physicsEnabled: true,
  edgePeek: true,
  bubblesEnabled: true,
  nativeOverlayPet: true,
  autonomousMindEnabled: false,
};

export interface PetStoreBundle {
  prefs: PetPrefs;
  characters: PetCharacterDoc[];
  customRigs: PetRigDef[];
  customParts: PetPartAsset[];
  customMotions: PetMotionClip[];
  rules: PetBehaviorRule[];
}
