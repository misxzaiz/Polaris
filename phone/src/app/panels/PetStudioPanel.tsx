/**
 * 桌宠工坊面板（/pet · PetStudioPanel v5.1 纯 2D 多姿态动作 + 自主创作台）：
 * - 顶部 60fps 2D 实时预览舞台（支持循环试播，上传动作帧与调节帧率即刻可见）；
 * - 4 标签页：
 *   1) 动作·姿态帧：试播动作（默认循环试播开关）、上传/预览/删单帧 2D 姿态帧（兼容安卓空 MIME）、
 *      不经对话 AI 直连画图模型生成本动作姿态帧、手动新建/删除自定义动作；
 *   2) 角色·创作：
 *      - 三模式建新角色：① 表单直出（直连画图模型，免经聊天 AI，支持可选参考图）② 本地上传（零 AI 手动传主图+可选眨眼/笑眼）③ 交给对话 AI（可选）；
 *      - 完整角色列表：一键切换、原地编辑（改名/人设/比例/替换立绘与表情）、手动删除（防复活）与「恢复默认角色」；
 *   3) 饰品拼装：自由叠戴与微调、穿搭方案保存；
 *   4) 行为·设置：零 Token 事件规则、桌面尺寸/物理/跨应用头像开关。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  computeBoneWorldTransforms,
  createPetActorRuntime,
  renderPetActor,
  setPetCanvasTempResolver,
  startActorMotion,
  stepPetActor,
  triggerActorSquash,
  type PetActorRuntime,
} from '../../core/pet-engine.ts';
import { PetWebGLRenderer } from '../../core/pet-renderer-webgl.ts';
import { autoCutoutSpriteDataUrl } from '../../core/pet-cutout.ts';
import {
  PET_MOTION_PACK_RELEASE_URL,
  applyPetMotionPackToCharacter,
  bytesToBase64,
  clearAllCharacterMotionFrames,
  parsePetMotionPackZip,
} from '../../core/pet-pack.ts';
import { isStoredAssetUrl } from '../../core/backup.ts';
import { DEFAULT_CHIBI_HEAD_RATIO, DEFAULT_NORMAL_HEAD_RATIO, resolvePetLayout } from '../../core/pet-proportion.ts';
import {
  PET_AI_AUTHORING_SPEC,
  buildAnimeMeshCharacter,
  equipPartOnCharacter,
  getAllMotions,
  getAllParts,
  getAllRigs,
  setCharacterMotionFrames,
  unequipPartOnCharacter,
} from '../../core/pet.ts';
import { resolveImageGenConfig } from '../../core/settings.ts';
import type { EquippedPart, PetCharacterDoc, PetFaceKind, PetMotionClip, PetProportion } from '../../core/pet-types.ts';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { usePanelVisible } from '../usePanelVisible.ts';
import { Button, Toggle } from '../ui.tsx';

type StudioTab = 'motion' | 'rig' | 'dress' | 'behavior';
type CreateMode = 'direct_gen' | 'manual_upload' | 'via_ai';
type MotionCurvePreset = 'wave' | 'bounce' | 'sway' | 'sit';

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || IMAGE_EXT_RE.test(file.name || '');
}

function splitBase64(dataUrl: string): string {
  const i = dataUrl.indexOf(',');
  return i >= 0 ? dataUrl.slice(i + 1) : dataUrl;
}

async function fileToDataUrl(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const mime = file.type && file.type.startsWith('image/') ? file.type : 'image/png';
  return `data:${mime};base64,${btoa(bin)}`;
}

const APPEARANCE_PRESETS: Array<{ label: string; gender: 'female' | 'male'; prompt: string; persona: string }> = [
  {
    label: '云扣新中式少女',
    gender: 'female',
    prompt: '银白渐变绯红长发半扎配赤红发带，暖琥珀杏眼，黑色立领金盘扣云纹新中式短褂配白内搭、黑金波浪纹马面裙与黑靴，优雅利落',
    persona: '优雅利落的新中式 Q 版少女，从容灵动，随时陪你高效推进每件事',
  },
  {
    label: '霓虹赛博唐装青年',
    gender: 'male',
    prompt: '黑发红光挑染，暖琥珀锐利杏眼，黑色发光赤红云纹盘扣赛博唐装夹克、暗色机能背心、发光机械护臂、束脚工装裤与作战靴，炫酷干练',
    persona: '沉稳炫酷的国潮赛博 Q 版青年，冷静敏锐、关键时刻永远靠谱',
  },
  {
    label: '银紫机能风少女',
    gender: 'female',
    prompt: '银紫层次长发配极简金属发夹，锐利紫蓝眼眸，深灰短款机能西装外套配白衬衫、高腰暗色百褶裙与长靴，又美又酷',
    persona: '干练清冷又不失温柔的都市风二次元伙伴，从容高效',
  },
  {
    label: '黑蓝风衣冷峻青年',
    gender: 'male',
    prompt: '黑蓝微挑层次短发，琥珀金冷峻眼眸，深海军蓝立领都市风衣外套配暗色半高领针织衫、利落长裤与黑皮靴',
    persona: '沉稳凌厉又可靠的都市风伙伴，关键时刻永远靠谱',
  },
];

const POSE_DESC_BY_MOTION: Record<string, string> = {
  wave_hi: 'raising right arm happily and waving hello toward the viewer with a bright welcoming smile',
  walk: 'natural mid-stride walking pose stepping forward with arms swinging gently',
  sit_edge: 'sitting casually on a ledge with knees bent and legs dangling down comfortably',
  dance_bounce: 'cheerful rhythmic dancing pose with both hands lifted playfully and joyful expression',
  think_chin: 'thoughtful pose with one hand gently resting near chin and head slightly tilted',
  drag_dangle: 'playfully lifted in mid-air with arms raised and feet dangling slightly off ground, surprised cute expression',
  sleep_zzz: 'drowsy cozy resting pose with eyes peacefully closed',
  celebrate: 'celebrating happily with both arms raised high and beaming smile',
};

function buildManualMotionKeyframes(preset: MotionCurvePreset): PetMotionClip['keyframes'] {
  if (preset === 'wave') {
    return [
      { t: 0, bones: { head: { rot: -5 }, armR: { rot: -135 }, armL: { rot: 12 } } },
      { t: 0.35, bones: { head: { rot: 5 }, armR: { rot: -162 }, body: { y: -4 } } },
      { t: 0.7, bones: { head: { rot: -5 }, armR: { rot: -125 }, body: { y: 0 } } },
      { t: 1, bones: { head: { rot: 0 }, armR: { rot: -10 }, armL: { rot: 8 }, body: { y: 0 } } },
    ];
  }
  if (preset === 'bounce') {
    return [
      { t: 0, bones: { body: { y: 4, sx: 1.1, sy: 0.9 } } },
      { t: 0.45, bones: { body: { y: -18, sx: 0.95, sy: 1.08 }, armL: { rot: 120 }, armR: { rot: -120 } } },
      { t: 1, bones: { body: { y: 0, sx: 1, sy: 1 }, armL: { rot: 6 }, armR: { rot: -6 } } },
    ];
  }
  if (preset === 'sit') {
    return [
      { t: 0, bones: { body: { y: 12, rot: -2 }, head: { rot: -3 }, legL: { rot: 22 }, legR: { rot: -16 } } },
      { t: 0.5, bones: { body: { y: 10, rot: 2 }, head: { rot: 3 }, legL: { rot: -16 }, legR: { rot: 22 } } },
      { t: 1, bones: { body: { y: 12, rot: -2 }, head: { rot: -3 }, legL: { rot: 22 }, legR: { rot: -16 } } },
    ];
  }
  return [
    { t: 0, bones: { body: { rot: -8, y: 0 }, head: { rot: -6 }, armL: { rot: 45 }, armR: { rot: -18 } } },
    { t: 0.5, bones: { body: { rot: 8, y: -5 }, head: { rot: 6 }, armL: { rot: 18 }, armR: { rot: -45 } } },
    { t: 1, bones: { body: { rot: -8, y: 0 }, head: { rot: -6 }, armL: { rot: 45 }, armR: { rot: -18 } } },
  ];
}

/** 异步解析 pet-asset: / temp: / 静态路径的图片缩略图组件 */
function PetImageThumb({ src, alt = '', className }: { src: string; alt?: string; className?: string }) {
  const [url, setUrl] = useState(isStoredAssetUrl(src) ? '' : src);
  useEffect(() => {
    if (!src) {
      setUrl('');
      return;
    }
    if (!isStoredAssetUrl(src)) {
      setUrl(src);
      return;
    }
    let alive = true;
    void app.resolvePetImageDataUrl(src).then((u) => {
      if (alive) setUrl(u || '');
    });
    return () => {
      alive = false;
    };
  }, [src]);

  if (!url) return <span className={className}>✦</span>;
  return <img src={url} alt={alt} className={className} />;
}

export function PetStudioPanel({ visible = true }: { visible?: boolean } = {}): React.JSX.Element {
  // P4 可见性契约：隐藏时 rAF 预览停摆（省电），实例保留；恢复后从当前帧继续
  const panelVisible = usePanelVisible(visible);
  const bundle = useStore(app.store, (s) => s.petBundle);
  const settings = useStore(app.store, (s) => s.settings);
  const [tab, setTab] = useState<StudioTab>('motion');
  const [selectedSlot, setSelectedSlot] = useState<string>('hat');
  const [previewMotion, setPreviewMotion] = useState<string>('wave_hi');
  const [loopPreview, setLoopPreview] = useState<boolean>(true);
  const [poseFps, setPoseFps] = useState<number>(5);
  const [posePrompt, setPosePrompt] = useState<string>('');
  const [genFrameCount, setGenFrameCount] = useState<number>(1);
  const [poseBusy, setPoseBusy] = useState<boolean>(false);
  const [packBusy, setPackBusy] = useState<boolean>(false);

  // 新建自定义动作表单（免经 AI）
  const [newMotionOpen, setNewMotionOpen] = useState(false);
  const [newMotionName, setNewMotionName] = useState('');
  const [newMotionDur, setNewMotionDur] = useState(1200);
  const [newMotionLoop, setNewMotionLoop] = useState(true);
  const [newMotionPreset, setNewMotionPreset] = useState<MotionCurvePreset>('wave');
  const [newMotionFace, setNewMotionFace] = useState<PetFaceKind>('happy');

  // 角色创作三模式表单
  const [createMode, setCreateMode] = useState<CreateMode>('direct_gen');
  const [formName, setFormName] = useState('');
  const [formGender, setFormGender] = useState<'female' | 'male' | 'neutral'>('female');
  const [formProportion, setFormProportion] = useState<PetProportion>('normal');
  const [formAppearance, setFormAppearance] = useState('');
  const [formPersona, setFormPersona] = useState('');
  const [formGenExpr, setFormGenExpr] = useState(true);
  const [formAutoCutout, setFormAutoCutout] = useState(true);
  const [formRefDataUrl, setFormRefDataUrl] = useState('');
  const [formBaseFile, setFormBaseFile] = useState<{ name: string; dataUrl: string } | null>(null);
  const [formBlinkFile, setFormBlinkFile] = useState<{ name: string; dataUrl: string } | null>(null);
  const [formHappyFile, setFormHappyFile] = useState<{ name: string; dataUrl: string } | null>(null);
  const [genBusy, setGenBusy] = useState(false);
  const [genStage, setGenStage] = useState('');
  const [genError, setGenError] = useState('');

  // 原地编辑角色
  const [editingCharId, setEditingCharId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editPersona, setEditPersona] = useState('');
  const [editProportion, setEditProportion] = useState<PetProportion>('normal');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [outfitName, setOutfitName] = useState('');

  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const glRendererRef = useRef<PetWebGLRenderer | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewActorRef = useRef<PetActorRuntime | null>(null);
  const poseInRef = useRef<HTMLInputElement | null>(null);
  const packInRef = useRef<HTMLInputElement | null>(null);
  const refImgInRef = useRef<HTMLInputElement | null>(null);
  const manualBaseInRef = useRef<HTMLInputElement | null>(null);
  const manualBlinkInRef = useRef<HTMLInputElement | null>(null);
  const manualHappyInRef = useRef<HTMLInputElement | null>(null);
  const replaceBaseInRef = useRef<HTMLInputElement | null>(null);

  const imageGenCfg = useMemo(() => resolveImageGenConfig(settings), [settings]);

  const activeChar = useMemo(() => {
    if (!bundle) return null;
    return bundle.characters.find((c) => c.id === bundle.prefs.activeCharacterId) ?? bundle.characters[0] ?? null;
  }, [bundle]);

  const rigs = useMemo(() => (bundle ? getAllRigs(bundle) : []), [bundle]);
  const parts = useMemo(() => (bundle ? getAllParts(bundle) : []), [bundle]);
  const motions = useMemo(() => (bundle ? getAllMotions(bundle) : []), [bundle]);
  const partsMap = useMemo(() => new Map(parts.map((p) => [p.id, p])), [parts]);
  const motionsMap = useMemo(() => new Map(motions.map((m) => [m.id, m])), [motions]);
  const activeRig = useMemo(() => rigs.find((r) => r.id === activeChar?.rigId) ?? rigs[0], [rigs, activeChar?.rigId]);

  useEffect(() => {
    setPetCanvasTempResolver(async (tempPath) => {
      const res = await app.readTempFileItem(tempPath);
      if (!res?.content?.data) return null;
      return `data:${res.meta.mime || 'image/png'};base64,${res.content.data}`;
    });
  }, []);

  useEffect(() => {
    if (!activeRig) return;
    if (!activeRig.slots.some((s) => s.id === selectedSlot)) {
      setSelectedSlot(activeRig.slots[0]?.id ?? 'hat');
    }
  }, [activeRig, selectedSlot]);

  // 顶部 60fps 2D 双层实时预览舞台
  useEffect(() => {
    if (!activeChar || !activeRig) return;
    if (glCanvasRef.current && !glRendererRef.current) {
      glRendererRef.current = new PetWebGLRenderer(glCanvasRef.current, async (tempPath) => {
        const res = await app.readTempFileItem(tempPath);
        if (!res?.content?.data) return null;
        return `data:${res.meta.mime || 'image/png'};base64,${res.content.data}`;
      });
    }
    const bounds = { width: 280, height: 248, topSafe: 0, bottomSafe: 0 };
    if (!previewActorRef.current) {
      previewActorRef.current = createPetActorRuntime(activeChar.id, activeRig, bounds, { x: 140, y: 228, scale: 1 });
    }
    const actor = previewActorRef.current;
    actor.characterId = activeChar.id;
    const visualH = activeChar.atlas?.height ?? activeRig.height;
    actor.scale = visualH > 170 ? 1.06 : 1.15;

    let rafId = 0;
    let last = performance.now();
    const loop = (now: number) => {
      // P4：不可见（收起/切后台/非活跃页签）停摆展示循环，恢复时用真实 dt 追平，不累积跳帧
      if (!panelVisible) {
        last = now;
        rafId = requestAnimationFrame(loop);
        return;
      }
      rafId = requestAnimationFrame(loop);
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      const cv = canvasRef.current;
      if (!cv) return;
      const dpr = Math.min(1.75, window.devicePixelRatio || 1);
      const cssW = cv.clientWidth || 280;
      const cssH = cv.clientHeight || 248;
      if (cv.width !== Math.round(cssW * dpr) || cv.height !== Math.round(cssH * dpr)) {
        cv.width = Math.round(cssW * dpr);
        cv.height = Math.round(cssH * dpr);
      }
      stepPetActor(actor, activeRig, motionsMap, bounds, dt, { physicsEnabled: false, edgePeek: false, nowMs: Date.now() });

      const originX = cssW / 2;
      const originY = cssH - 14;
      let atlasDrawnByWebGL = false;
      const glr = glRendererRef.current;
      if (glr && glr.available) {
        glr.clear(cssW, cssH, dpr);
        if (activeChar.atlas?.layers.length) {
          const { transforms, face } = computeBoneWorldTransforms(actor, activeRig, motionsMap, false);
          atlasDrawnByWebGL = glr.drawAtlas(activeChar.atlas, actor, transforms, face, {
            cssW,
            cssH,
            originX,
            originY,
            layout: resolvePetLayout(activeChar),
          });
        }
      }

      const ctx = cv.getContext('2d');
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cssW, cssH);
        renderPetActor(ctx, actor, {
          character: activeChar,
          rig: activeRig,
          partsMap,
          motions: motionsMap,
          atlasDrawnByWebGL,
          showSkeletonOverlay: bundle?.prefs.showSkeletonOverlay !== false,
          origin: { x: originX, y: originY },
        });
      }
    };
    rafId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafId);
  }, [activeChar, activeRig, partsMap, motionsMap, bundle?.prefs.showSkeletonOverlay, panelVisible]);

  useEffect(() => {
    return () => {
      glRendererRef.current?.dispose();
      glRendererRef.current = null;
    };
  }, []);

  if (!bundle || !activeChar || !activeRig) {
    return <div className="pp-card pp-muted">正在加载桌宠工坊…</div>;
  }

  // 始终读取最新 store.petBundle，避免异步 cutout/生图后旧闭包覆盖
  const updateCharacterById = async (charId: string, updater: (c: PetCharacterDoc) => PetCharacterDoc) => {
    const latest = app.state.petBundle ?? bundle;
    const nextChars = latest.characters.map((c) => (c.id === charId ? updater(c) : c));
    await app.savePetBundle({ ...latest, characters: nextChars });
  };

  const updateActiveChar = (updater: (c: PetCharacterDoc) => PetCharacterDoc) => {
    void updateCharacterById(activeChar.id, updater);
  };

  const slotDef = activeRig.slots.find((s) => s.id === selectedSlot) ?? activeRig.slots[0];
  const slotEquipped = activeChar.equipped[selectedSlot] ?? [];
  const slotParts = parts.filter((p) => p.slot === selectedSlot);
  const firstEq: EquippedPart | undefined = slotEquipped[slotEquipped.length - 1];
  const curMotionFrames = activeChar.atlas?.layers[0]?.motionFrames?.[previewMotion];
  const activeMotionClip = motionsMap.get(previewMotion);

  const togglePart = (partId: string) => {
    const isWearing = slotEquipped.some((e) => e.partId === partId);
    if (isWearing) {
      updateActiveChar((c) => unequipPartOnCharacter(c, selectedSlot, partId));
    } else {
      updateActiveChar((c) =>
        equipPartOnCharacter(c, activeRig, selectedSlot, { partId }, slotDef?.multi ? 'add' : 'replace'),
      );
      if (previewActorRef.current) triggerActorSquash(previewActorRef.current, 1.12, 0.9);
    }
  };

  const playMotionEverywhere = (motionId: string, forceLoopInStage?: boolean) => {
    setPreviewMotion(motionId);
    const clip = motionsMap.get(motionId);
    const shouldLoop = forceLoopInStage ?? loopPreview;
    if (previewActorRef.current) {
      // 强制从 t=0 重新起播，确保点按钮或调帧率后立刻直观重播
      previewActorRef.current.motionId = '__reset__';
      startActorMotion(previewActorRef.current, motionId, clip, shouldLoop ? true : clip?.loop);
    }
    app.dispatchPetIntents([{ type: 'play_motion', motionId }]);
  };

  const askAiInChat = (prompt: string) => {
    app.closePanelHub();
    window.dispatchEvent(new CustomEvent('polaris:ask', { detail: prompt }));
  };

  // 修复版动作姿态帧上传：兼容安卓空 MIME、全链路 try/catch、预热纹理后循环试播、支持追加到现有帧
  const onImportMotionFrames = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawFiles = [...(e.target.files ?? [])];
    e.target.value = '';
    if (!rawFiles.length) return;
    const files = rawFiles.filter(isImageFile).slice(0, 6);
    if (!files.length) {
      app.toast('未识别到有效图片文件，请选择 PNG / WebP / JPG 格式', 'error');
      return;
    }
    if (!activeChar.atlas?.layers.length) {
      app.toast('当前是素体白模（由骨骼直接驱动），请切换到 2D 立绘角色后再上传动作帧', 'info');
      return;
    }
    const targetCharId = activeChar.id;
    const targetMotionId = previewMotion;
    const proportion: PetProportion = activeChar.proportion === 'chibi' ? 'chibi' : 'normal';
    setPoseBusy(true);
    try {
      const uploadedPaths: string[] = [];
      for (let i = 0; i < files.length; i++) {
        const rawUrl = await fileToDataUrl(files[i]);
        const cut = await autoCutoutSpriteDataUrl(rawUrl, null, { proportion, headRatio: activeChar.headRatio });
        const saved = await app.writePetAssetItem({
          name: `${targetCharId}_${targetMotionId}_f${Date.now().toString(36)}_${i}.png`,
          mime: 'image/png',
          data: splitBase64(cut.spriteDataUrl),
        });
        uploadedPaths.push(saved.path);
      }
      const existing = curMotionFrames?.frames ?? [];
      const mergedFrames = [...existing, ...uploadedPaths].slice(0, 16);
      const nextFps = curMotionFrames?.fps ?? poseFps;
      await updateCharacterById(targetCharId, (c) =>
        setCharacterMotionFrames(c, targetMotionId, {
          frames: mergedFrames,
          fps: nextFps,
          ...(curMotionFrames?.offsetY ? { offsetY: curMotionFrames.offsetY } : {}),
        }),
      );
      // 先预热 WebGL 纹理，确保首帧已就绪再循环试播
      await glRendererRef.current?.preloadUrls(mergedFrames);
      setLoopPreview(true);
      playMotionEverywhere(targetMotionId, true);
      app.toast(`已为「${motionsMap.get(targetMotionId)?.name || targetMotionId}」绑定 ${mergedFrames.length} 张姿态帧并循环预览`, 'info');
    } catch (err) {
      app.toast(`姿态帧上传失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setPoseBusy(false);
    }
  };

  // 不经对话 AI，直连画图模型按当前角色立绘生成 1~N 张本动作姿态帧（与对话工具共用同一实现）
  const onDirectGenMotionFrame = async () => {
    if (!activeChar.atlas?.layers.length) {
      app.toast('请先切换到 2D 立绘角色', 'info');
      return;
    }
    const targetCharId = activeChar.id;
    const targetMotionId = previewMotion;
    const desc = posePrompt.trim() || POSE_DESC_BY_MOTION[targetMotionId] || `${activeMotionClip?.name || targetMotionId} lively anime pose`;
    setPoseBusy(true);
    try {
      const gen = await app.generateMotionPoseFrames({
        character: activeChar,
        motionId: targetMotionId,
        poseDesc: desc,
        frameCount: genFrameCount,
        fps: curMotionFrames?.fps ?? poseFps,
        ...(genFrameCount >= 3 && curMotionFrames?.pingPong === false ? { pingPong: false } : {}),
        onProgress: (stage) => app.toast(stage, 'info'),
      });
      const existing = curMotionFrames?.frames ?? [];
      const mergedFrames = [...existing, ...gen.framePaths].slice(0, 16);
      await updateCharacterById(targetCharId, (c) =>
        setCharacterMotionFrames(c, targetMotionId, {
          frames: mergedFrames,
          fps: gen.fps,
          ...(gen.pingPong ? { pingPong: true } : {}),
          ...(curMotionFrames?.offsetY ? { offsetY: curMotionFrames.offsetY } : {}),
        }),
      );
      await glRendererRef.current?.preloadUrls(mergedFrames);
      setLoopPreview(true);
      playMotionEverywhere(targetMotionId, true);
      app.toast(`已按「${activeChar.name}」立绘直出 ${gen.framePaths.length} 帧「${activeMotionClip?.name || targetMotionId}」动作（去绿幕+比例对齐）`, 'info');
    } catch (err) {
      app.toast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setPoseBusy(false);
    }
  };

  const removeSingleMotionFrame = async (index: number) => {
    if (!curMotionFrames) return;
    const rest = curMotionFrames.frames.filter((_, i) => i !== index);
    await updateCharacterById(activeChar.id, (c) =>
      setCharacterMotionFrames(c, previewMotion, rest.length ? { ...curMotionFrames, frames: rest } : null),
    );
    playMotionEverywhere(previewMotion, true);
  };

  // 一键导入标准 .zip 动作扩展包（polaris.pet.motion_pack.v1，零依赖本地解压落 temp:）
  const onImportMotionPackZip = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!activeChar.atlas?.layers.length) {
      app.toast('当前是素体白模，请切换到 2D 立绘角色后再导入动作包', 'info');
      return;
    }
    const targetCharId = activeChar.id;
    setPackBusy(true);
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const parsed = await parsePetMotionPackZip(buf);
      const savedPathByFile = new Map<string, string>();
      const stamp = Date.now().toString(36);
      let idx = 0;
      for (const [relPath, entry] of parsed.files.entries()) {
        const safeName = relPath.replace(/[^A-Za-z0-9._-]+/g, '_');
        const saved = await app.writePetAssetItem({
          name: `${targetCharId}_pack_${stamp}_${idx++}_${safeName}`,
          mime: entry.mime,
          data: bytesToBase64(entry.data),
        });
        savedPathByFile.set(relPath, saved.path);
      }
      await updateCharacterById(targetCharId, (c) =>
        applyPetMotionPackToCharacter(c, parsed.manifest, savedPathByFile),
      );
      const firstMotion = Object.keys(parsed.manifest.motions)[0] || previewMotion;
      const firstUrls = (parsed.manifest.motions[firstMotion]?.frames ?? [])
        .map((rel) => savedPathByFile.get(rel))
        .filter((u): u is string => Boolean(u));
      if (firstUrls.length) await glRendererRef.current?.preloadUrls(firstUrls);
      setLoopPreview(true);
      playMotionEverywhere(firstMotion, true);
      app.toast(
        `已导入动作包「${parsed.manifest.name}」：${parsed.motionCount} 个动作 / ${parsed.uniqueFrameCount} 张姿态帧`,
        'info',
      );
    } catch (err) {
      app.toast(`导入动作包失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setPackBusy(false);
    }
  };

  const onClearAllMotionPacks = async () => {
    if (!activeChar.atlas?.layers.length) return;
    await updateCharacterById(activeChar.id, (c) => clearAllCharacterMotionFrames(c));
    playMotionEverywhere('idle', true);
    app.toast('已清空本角色全部动作扩展帧（恢复轻量眨眼/笑眼模式）', 'info');
  };

  // 手动新建自定义动作（免经 AI）
  const onCreateManualMotion = async () => {
    const name = newMotionName.trim().slice(0, 20);
    if (!name) {
      app.toast('请输入动作名称', 'error');
      return;
    }
    const id = `act_${Date.now().toString(36)}`;
    const clip: PetMotionClip = {
      id,
      name,
      durationMs: Math.max(300, Math.min(8000, Number(newMotionDur) || 1200)),
      loop: newMotionLoop,
      easing: 'easeInOut',
      face: newMotionFace,
      keyframes: buildManualMotionKeyframes(newMotionPreset),
    };
    const latest = app.state.petBundle ?? bundle;
    await app.savePetBundle({ ...latest, customMotions: [clip, ...latest.customMotions] });
    setNewMotionName('');
    setNewMotionOpen(false);
    setPreviewMotion(id);
    if (previewActorRef.current) startActorMotion(previewActorRef.current, id, clip, true);
    app.toast(`已注册自定义动作「${name}」，可继续上传姿态帧`, 'info');
  };

  const onDeleteCustomMotion = async (motionId: string) => {
    const latest = app.state.petBundle ?? bundle;
    const nextMotions = latest.customMotions.filter((m) => m.id !== motionId);
    await app.savePetBundle({ ...latest, customMotions: nextMotions });
    if (previewMotion === motionId) setPreviewMotion('wave_hi');
    app.toast('已删除自定义动作', 'info');
  };

  // 模式①：表单直出（直连画图模型，完全不经过对话 AI）
  const onDirectGenerateCharacter = async () => {
    const name = formName.trim() || (formGender === 'male' ? '新学长' : '新学姐');
    const appearance = formAppearance.trim();
    if (!appearance) {
      setGenError('请填写外貌、发型与穿搭描述（或点上方预设快速填入）');
      return;
    }
    setGenError('');
    setGenBusy(true);
    setGenStage('准备连接画图模型…');
    try {
      const gen = await app.generateAnimePetSprite({
        name,
        appearancePrompt: appearance,
        gender: formGender,
        proportion: formProportion,
        ...(formRefDataUrl ? { referenceImage: formRefDataUrl } : {}),
        generateExpressions: formGenExpr,
        onProgress: (st) => setGenStage(st),
      });
      const doc = buildAnimeMeshCharacter({
        name,
        imageUrl: gen.basePath,
        avatarUrl: gen.avatarPath,
        blinkUrl: gen.blinkPath,
        happyUrl: gen.happyPath,
        proportion: formProportion,
        persona: formPersona.trim() || `${name}，专属定制的二次元伙伴`,
      });
      const latest = app.state.petBundle ?? bundle;
      await app.savePetBundle({
        ...latest,
        prefs: { ...latest.prefs, enabled: true, activeCharacterId: doc.id },
        characters: [...latest.characters, doc],
      });
      setFormName('');
      setFormAppearance('');
      setFormPersona('');
      setFormRefDataUrl('');
      app.toast(`已生成并切换角色「${doc.name}」${gen.blinkPath ? '（含眨眼/笑眼）' : ''}`, 'info');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setGenError(msg);
      app.toast(msg, 'error');
    } finally {
      setGenBusy(false);
      setGenStage('');
    }
  };

  // 模式②：纯手动上传创建新角色（零 AI 调用）
  const onManualUploadCreate = async () => {
    if (!formBaseFile) {
      setGenError('请先选择一张主立绘图片');
      return;
    }
    setGenError('');
    setGenBusy(true);
    setGenStage(formAutoCutout ? '正在本地离线抠透明并裁切头像…' : '正在保存透明立绘…');
    try {
      const stem = (formName.trim() || formBaseFile.name.replace(/\.[^.]+$/, '')).slice(0, 18) || 'pet';
      const formHeadRatio = formProportion === 'chibi' ? DEFAULT_CHIBI_HEAD_RATIO : DEFAULT_NORMAL_HEAD_RATIO;
      const cutBase = await autoCutoutSpriteDataUrl(formBaseFile.dataUrl, null, {
        proportion: formProportion,
        headRatio: formHeadRatio,
        skipCutout: !formAutoCutout,
      });
      const saveB64 = async (fileName: string, dataUrl: string) => {
        const saved = await app.writePetAssetItem({
          name: fileName,
          mime: 'image/png',
          data: splitBase64(dataUrl),
        });
        return saved.path;
      };
      const basePath = await saveB64(`${stem}_base_${Date.now().toString(36)}.png`, cutBase.spriteDataUrl);
      const avatarPath = await saveB64(`${stem}_avatar_${Date.now().toString(36)}.png`, cutBase.avatarDataUrl);
      let blinkPath: string | undefined;
      let happyPath: string | undefined;
      if (formBlinkFile) {
        const cutB = await autoCutoutSpriteDataUrl(formBlinkFile.dataUrl, formAutoCutout ? cutBase.box : null, {
          proportion: formProportion,
          headRatio: formHeadRatio,
          skipCutout: !formAutoCutout,
        });
        blinkPath = await saveB64(`${stem}_blink_${Date.now().toString(36)}.png`, cutB.spriteDataUrl);
      }
      if (formHappyFile) {
        const cutH = await autoCutoutSpriteDataUrl(formHappyFile.dataUrl, formAutoCutout ? cutBase.box : null, {
          proportion: formProportion,
          headRatio: formHeadRatio,
          skipCutout: !formAutoCutout,
        });
        happyPath = await saveB64(`${stem}_happy_${Date.now().toString(36)}.png`, cutH.spriteDataUrl);
      }
      const doc = buildAnimeMeshCharacter({
        name: formName.trim() || stem,
        imageUrl: basePath,
        avatarUrl: avatarPath,
        blinkUrl: blinkPath,
        happyUrl: happyPath,
        proportion: formProportion,
        persona: formPersona.trim() || '用户手动上传的专属 2D 桌宠',
      });
      const latest = app.state.petBundle ?? bundle;
      await app.savePetBundle({
        ...latest,
        prefs: { ...latest.prefs, enabled: true, activeCharacterId: doc.id },
        characters: [...latest.characters, doc],
      });
      setFormName('');
      setFormPersona('');
      setFormBaseFile(null);
      setFormBlinkFile(null);
      setFormHappyFile(null);
      app.toast(`已手动创建角色「${doc.name}」（零 AI 调用）`, 'info');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setGenError(msg);
      app.toast(msg, 'error');
    } finally {
      setGenBusy(false);
      setGenStage('');
    }
  };

  // 编辑已有角色：替换主立绘
  const onReplaceCharacterSprite = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !editingCharId) return;
    if (!isImageFile(file)) {
      app.toast('请选择有效的图片文件', 'error');
      return;
    }
    try {
      const rawUrl = await fileToDataUrl(file);
      const editHeadRatio = editProportion === 'chibi' ? DEFAULT_CHIBI_HEAD_RATIO : DEFAULT_NORMAL_HEAD_RATIO;
      const editLayout = resolvePetLayout({ proportion: editProportion, headRatio: editHeadRatio });
      const cut = await autoCutoutSpriteDataUrl(rawUrl, null, { proportion: editProportion, headRatio: editHeadRatio });
      const savedBase = await app.writePetAssetItem({
        name: `${editingCharId}_replace_${Date.now().toString(36)}.png`,
        mime: 'image/png',
        data: splitBase64(cut.spriteDataUrl),
      });
      const savedAvatar = await app.writePetAssetItem({
        name: `${editingCharId}_avatar_${Date.now().toString(36)}.png`,
        mime: 'image/png',
        data: splitBase64(cut.avatarDataUrl),
      });
      await updateCharacterById(editingCharId, (c) => {
        const prevMotionFrames = c.atlas?.layers?.[0]?.motionFrames;
        return {
          ...c,
          renderMode: 'atlas_mesh',
          proportion: editProportion,
          headRatio: editLayout.headRatio,
          rigId: editLayout.rigId,
          atlas: {
            width: editLayout.atlasWidth,
            height: editLayout.atlasHeight,
            avatarUrl: savedAvatar.path,
            layers: [
              {
                id: 'main_body',
                url: savedBase.path,
                ...(prevMotionFrames ? { motionFrames: prevMotionFrames } : {}),
                deform: 'torso_breathe',
                cols: 12,
                rows: editLayout.meshRows,
                zIndex: 10,
                springStrength: 0.95,
              },
            ],
          },
          updatedAt: Date.now(),
        };
      });
      app.toast('已替换角色主立绘并保留动作姿态帧', 'info');
    } catch (err) {
      app.toast(`替换立绘失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const openEditChar = (c: PetCharacterDoc) => {
    setEditingCharId(c.id);
    setEditName(c.name);
    setEditPersona(c.persona);
    setEditProportion(c.proportion === 'chibi' ? 'chibi' : 'normal');
    setConfirmDeleteId(null);
  };

  const saveEditChar = async () => {
    if (!editingCharId) return;
    const editHeadRatio = editProportion === 'chibi' ? DEFAULT_CHIBI_HEAD_RATIO : DEFAULT_NORMAL_HEAD_RATIO;
    const editLayout = resolvePetLayout({ proportion: editProportion, headRatio: editHeadRatio });
    await updateCharacterById(editingCharId, (c) => ({
      ...c,
      name: editName.trim().slice(0, 24) || c.name,
      persona: editPersona.trim().slice(0, 200) || c.persona,
      proportion: editProportion,
      headRatio: c.proportion === editProportion && c.headRatio ? c.headRatio : editLayout.headRatio,
      rigId: editLayout.rigId,
      ...(c.atlas ? { atlas: { ...c.atlas, width: editLayout.atlasWidth, height: editLayout.atlasHeight } } : {}),
      updatedAt: Date.now(),
    }));
    setEditingCharId(null);
    app.toast('已保存角色信息', 'info');
  };

  const handleDeleteChar = async (c: PetCharacterDoc) => {
    if (bundle.characters.length <= 1) {
      app.toast('至少需要保留 1 个桌宠角色', 'info');
      return;
    }
    try {
      await app.deletePetCharacter(c.id);
      if (editingCharId === c.id) setEditingCharId(null);
      setConfirmDeleteId(null);
      app.toast(`已删除角色「${c.name}」`, 'info');
    } catch (err) {
      app.toast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const engineLabel = activeChar.atlas
    ? activeChar.proportion === 'chibi'
      ? '2D 漫级网格 · Q版'
      : '2D 漫级网格 · 正常比例'
    : activeChar.proportion === 'normal'
      ? '2D 素体白模 · 6头身'
      : '2D 素体白模 · Q版';

  const hasDeletedSeeds = (bundle.prefs.deletedSeedIds?.length ?? 0) > 0;

  return (
    <div className="pp-stack" data-testid="pet-studio-panel">
      {/* 顶部 60fps 2D 实时预览舞台 + 角色快切 */}
      <div className="pp-card pp-pet-stage-card">
        <div className="pp-row pp-wrap-row">
          <div className="pp-grow">
            <div className="pp-card-title">
              {activeChar.name}
              <span className="pp-muted pp-small" style={{ marginLeft: 6, fontWeight: 400 }}>
                {engineLabel}
              </span>
            </div>
            <div className="pp-muted pp-small">
              心情 {activeChar.drives.mood} · 精力 {activeChar.drives.energy} · 亲密 {activeChar.drives.affection}
            </div>
          </div>
          <span className="pp-small pp-muted">屏幕显示</span>
          <Toggle
            on={bundle.prefs.enabled}
            onChange={(on) => {
              void app.updatePetPrefs({ enabled: on });
              app.toast(on ? `已召唤桌宠「${activeChar.name}」` : '桌宠已收起休息', 'info');
            }}
          />
        </div>

        <div className="pp-tags-wrap" style={{ gap: 5 }} data-testid="pet-character-switcher">
          {bundle.characters.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`pp-mini-btn${c.id === activeChar.id ? ' on' : ''}`}
              onClick={() => void app.updatePetPrefs({ activeCharacterId: c.id })}
            >
              {c.name}
            </button>
          ))}
        </div>

        <div
          className="pp-pet-preview-stage"
          data-testid="pet-preview-stage"
          onClick={() => {
            if (previewActorRef.current) {
              triggerActorSquash(previewActorRef.current, 1.14, 0.88);
              startActorMotion(previewActorRef.current, 'poke_happy', motionsMap.get('poke_happy'), false);
            }
          }}
        >
          <canvas ref={glCanvasRef} className="pp-pet-preview-canvas is-gl" data-testid="pet-studio-gl-canvas" />
          <canvas ref={canvasRef} className="pp-pet-preview-canvas" />
          <div className="pp-pet-stage-actions">
            <button
              type="button"
              className="pp-mini-btn"
              onClick={(e) => {
                e.stopPropagation();
                playMotionEverywhere('wave_hi');
              }}
            >
              挥手
            </button>
            <button
              type="button"
              className="pp-mini-btn"
              onClick={(e) => {
                e.stopPropagation();
                playMotionEverywhere('walk');
              }}
            >
              小跑
            </button>
            <button
              type="button"
              className="pp-mini-btn"
              onClick={(e) => {
                e.stopPropagation();
                playMotionEverywhere('sit_edge');
              }}
            >
              坐底栏
            </button>
            <button
              type="button"
              className="pp-mini-btn"
              onClick={(e) => {
                e.stopPropagation();
                playMotionEverywhere('dance_bounce');
              }}
            >
              跳舞
            </button>
          </div>
        </div>
      </div>

      <div className="pp-seg">
        {([
          ['motion', `动作 (${motions.length})`],
          ['rig', `角色 (${bundle.characters.length})`],
          ['dress', '饰品拼装'],
          ['behavior', `行为 (${bundle.rules.length})`],
        ] as const).map(([id, label]) => (
          <button key={id} type="button" className={tab === id ? 'is-on' : ''} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>

      {/* 1. 动作库 + 姿态帧绑定（支持上传多图、缩略图预览、单帧删除、直连生动作帧、手动新建动作） */}
      {tab === 'motion' && (
        <div className="pp-stack">
          <div className="pp-card pp-stack">
            <div className="pp-row pp-wrap-row">
              <strong className="pp-small pp-grow">点击动作试播与编辑</strong>
              <span className="pp-small pp-muted">循环试播</span>
              <Toggle
                on={loopPreview}
                onChange={(v) => {
                  setLoopPreview(v);
                  playMotionEverywhere(previewMotion, v);
                }}
              />
              <button
                type="button"
                className="pp-mini-btn on"
                onClick={() => setNewMotionOpen((o) => !o)}
              >
                {newMotionOpen ? '收起新建' : '+ 手动新建动作'}
              </button>
            </div>

            {newMotionOpen && (
              <div className="pp-pet-tweak-box pp-stack" data-testid="pet-manual-motion-form">
                <div className="pp-small"><strong>手动注册新动作（无需经过 AI）</strong></div>
                <div className="pp-row">
                  <input
                    className="pp-input pp-grow"
                    placeholder="动作名称，如：比心、伸懒腰…"
                    value={newMotionName}
                    onChange={(e) => setNewMotionName(e.target.value)}
                  />
                  <input
                    className="pp-input"
                    type="number"
                    min={300}
                    max={8000}
                    step={100}
                    style={{ width: 82 }}
                    value={newMotionDur}
                    onChange={(e) => setNewMotionDur(Number(e.target.value))}
                    title="单次时长(ms)"
                  />
                  <span className="pp-small pp-muted">ms</span>
                </div>
                <div className="pp-tags-wrap">
                  {([
                    ['wave', '挥手曲线'],
                    ['bounce', '开心跳跃'],
                    ['sway', '轻快摇摆'],
                    ['sit', '坐姿晃腿'],
                  ] as const).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={`pp-mini-btn${newMotionPreset === id ? ' on' : ''}`}
                      onClick={() => setNewMotionPreset(id)}
                    >
                      {label}
                    </button>
                  ))}
                  {([
                    ['happy', '开心脸'],
                    ['normal', '正常脸'],
                    ['shy', '害羞脸'],
                    ['sleepy', '困倦脸'],
                  ] as const).map(([f, label]) => (
                    <button
                      key={f}
                      type="button"
                      className={`pp-mini-btn${newMotionFace === f ? ' on' : ''}`}
                      onClick={() => setNewMotionFace(f)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="pp-row">
                  <span className="pp-small pp-grow">循环播放</span>
                  <Toggle on={newMotionLoop} onChange={setNewMotionLoop} />
                  <Button small variant="primary" onClick={() => void onCreateManualMotion()}>
                    保存动作
                  </Button>
                </div>
              </div>
            )}

            <div className="pp-tags-wrap">
              {motions.map((m) => {
                const frameCnt = activeChar.atlas?.layers[0]?.motionFrames?.[m.id]?.frames?.length ?? 0;
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={`pp-mini-btn${previewMotion === m.id ? ' on' : ''}`}
                    onClick={() => playMotionEverywhere(m.id)}
                  >
                    {m.name}{frameCnt > 0 ? ` · ${frameCnt}帧` : ''}{m.loop ? ' ↻' : ''}
                  </button>
                );
              })}
            </div>

            {activeMotionClip && !activeMotionClip.builtin && (
              <div className="pp-row" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="pp-mini-btn danger"
                  onClick={() => void onDeleteCustomMotion(activeMotionClip.id)}
                >
                  删除自定义动作「{activeMotionClip.name}」
                </button>
              </div>
            )}
          </div>

          {activeChar.atlas ? (
            <>
              <div className="pp-card pp-stack" data-testid="pet-motion-pack-card">
                {(() => {
                  const mfMap = activeChar.atlas?.layers[0]?.motionFrames ?? {};
                  const boundMotions = Object.values(mfMap).filter((m) => (m?.frames?.length ?? 0) > 0).length;
                  const boundFrames = Object.values(mfMap).reduce((sum, m) => sum + (m?.frames?.length ?? 0), 0);
                  return (
                    <>
                      <div className="pp-row">
                        <strong className="pp-small pp-grow">
                          动作扩展包（.zip）
                          {boundFrames > 0 ? ` · 已装 ${boundMotions} 动作 / ${boundFrames} 帧` : ' · 轻量默认（仅眨眼/笑眼）'}
                        </strong>
                        {boundFrames > 0 && (
                          <button
                            type="button"
                            className="pp-mini-btn danger"
                            disabled={packBusy}
                            onClick={() => void onClearAllMotionPacks()}
                          >
                            清空动作包
                          </button>
                        )}
                      </div>
                      <div className="pp-muted pp-small">
                        默认安装包只含立绘与眨眼/笑眼以保持轻量；可按需下载官方全动作包（GitHub Releases <a href={PET_MOTION_PACK_RELEASE_URL} target="_blank" rel="noreferrer">pet-packs-v1</a>）或自制标准 .zip 动作包一键导入。
                      </div>
                      <div className="pp-row pp-wrap-row">
                        <Button small variant="primary" disabled={packBusy || poseBusy} onClick={() => packInRef.current?.click()}>
                          {packBusy ? '正在导入动作包…' : '导入动作包 (.zip)'}
                        </Button>
                        <input
                          ref={packInRef}
                          type="file"
                          accept=".zip,application/zip,application/x-zip-compressed"
                          data-testid="pet-motion-pack-input"
                          style={{ display: 'none' }}
                          onChange={(e) => void onImportMotionPackZip(e)}
                        />
                      </div>
                    </>
                  );
                })()}
              </div>

              <div className="pp-card pp-stack" data-testid="pet-motion-frames-card">
              <div className="pp-row">
                <strong className="pp-small pp-grow">
                  单动作姿态帧：{activeMotionClip?.name || previewMotion}
                  {curMotionFrames?.frames.length ? `（已绑定 ${curMotionFrames.frames.length} 帧）` : '（未绑定 · 当前走网格动画）'}
                </strong>
                {curMotionFrames?.frames.length ? (
                  <button
                    type="button"
                    className="pp-mini-btn danger"
                    onClick={() => {
                      updateActiveChar((c) => setCharacterMotionFrames(c, previewMotion, null));
                      app.toast('已清除本动作全部姿态帧', 'info');
                    }}
                  >
                    清除本动作
                  </button>
                ) : null}
              </div>
              <div className="pp-muted pp-small">
                上传 1~16 张本动作的透明或绿幕/纯色底姿态图，自动本地抠图并以 smoothstep 柔和过渡播放；也可用「按立绘直出」让画图模型以当前角色形象图生成姿态帧，自动去绿幕并对齐立绘比例（不经对话 AI）。
              </div>

              {curMotionFrames?.frames.length ? (
                <div className="pp-pet-frame-strip" data-testid="pet-motion-frame-thumbs">
                  {curMotionFrames.frames.map((frameUrl, idx) => (
                    <div key={`${frameUrl}-${idx}`} className="pp-pet-frame-item">
                      <PetImageThumb src={frameUrl} alt={`第 ${idx + 1} 帧`} />
                      <span className="pp-pet-frame-idx">#{idx + 1}</span>
                      <button
                        type="button"
                        className="pp-pet-frame-del"
                        aria-label={`删除第 ${idx + 1} 帧`}
                        onClick={() => void removeSingleMotionFrame(idx)}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}

              <div className="pp-pet-slider-row">
                <span>播放帧率</span>
                <input
                  type="range"
                  min={2}
                  max={12}
                  step={1}
                  value={curMotionFrames?.fps ?? poseFps}
                  onChange={(e) => {
                    const nextFps = Number(e.target.value);
                    setPoseFps(nextFps);
                    if (curMotionFrames?.frames.length) {
                      void updateCharacterById(activeChar.id, (c) =>
                        setCharacterMotionFrames(c, previewMotion, { ...curMotionFrames, fps: nextFps }),
                      ).then(() => playMotionEverywhere(previewMotion, true));
                    }
                  }}
                />
                <span>{curMotionFrames?.fps ?? poseFps} fps</span>
              </div>

              <div className="pp-pet-slider-row">
                <span>上下微调</span>
                <input
                  type="range"
                  min={-30}
                  max={30}
                  step={2}
                  value={curMotionFrames?.offsetY ?? 0}
                  onChange={(e) => {
                    const nextY = Number(e.target.value);
                    if (curMotionFrames?.frames.length) {
                      void updateCharacterById(activeChar.id, (c) =>
                        setCharacterMotionFrames(c, previewMotion, { ...curMotionFrames, offsetY: nextY }),
                      );
                    }
                  }}
                />
                <span>{curMotionFrames?.offsetY ?? 0}px</span>
              </div>

              {curMotionFrames && curMotionFrames.frames.length >= 3 && (
                <div className="pp-row">
                  <span className="pp-grow pp-small">往返循环（ping-pong，首尾顺滑折返）</span>
                  <Toggle
                    on={Boolean(curMotionFrames.pingPong)}
                    onChange={(v) => {
                      void updateCharacterById(activeChar.id, (c) =>
                        setCharacterMotionFrames(c, previewMotion, { ...curMotionFrames, pingPong: v }),
                      ).then(() => playMotionEverywhere(previewMotion, true));
                    }}
                  />
                </div>
              )}

              <div className="pp-row pp-wrap-row">
                <Button small variant="primary" disabled={poseBusy} onClick={() => poseInRef.current?.click()}>
                  {poseBusy ? '处理中…' : '上传动作图片（可多选）'}
                </Button>
                <input
                  ref={poseInRef}
                  type="file"
                  multiple
                  accept="image/*,.png,.webp,.jpg,.jpeg"
                  data-testid="pet-motion-frame-input"
                  style={{ display: 'none' }}
                  onChange={(e) => void onImportMotionFrames(e)}
                />
                <span className="pp-small">帧数</span>
                <input
                  type="number"
                  min={1}
                  max={16}
                  step={1}
                  value={genFrameCount}
                  aria-label="按立绘直出帧数"
                  data-testid="pet-gen-frame-count"
                  style={{ width: 56 }}
                  onChange={(e) => setGenFrameCount(Math.max(1, Math.min(16, Number(e.target.value) || 1)))}
                />
                <Button
                  small
                  disabled={poseBusy || !imageGenCfg}
                  onClick={() => void onDirectGenMotionFrame()}
                >
                  按立绘直出（免对话AI）
                </Button>
              </div>
              <input
                className="pp-input"
                value={posePrompt}
                placeholder={`可选：本动作姿态描述（英文，如 "waving hello with one hand"；留空按「${activeMotionClip?.name || previewMotion}」默认生成）`}
                onChange={(e) => setPosePrompt(e.target.value)}
              />
            </div>
            </>
          ) : (
            <div className="pp-card pp-small pp-muted">
              当前角色为 2D 骨骼素体白模，动作由 16 根骨架实时驱动。切到任意立绘角色可上传或直出自定义动作姿态帧。
            </div>
          )}
        </div>
      )}

      {/* 2. 角色管理（编辑/手动删除/恢复默认）+ 三模式自主创作（表单直出 / 本地上传 / 交给AI） */}
      {tab === 'rig' && (
        <div className="pp-stack">
          {/* 角色创作台：清晰选择是否经过 AI */}
          <div className="pp-card pp-stack" data-testid="pet-create-studio">
            <div className="pp-card-title">创建新角色（可自由选择是否经过 AI）</div>
            <div className="pp-seg">
              <button
                type="button"
                className={createMode === 'direct_gen' ? 'is-on' : ''}
                onClick={() => { setCreateMode('direct_gen'); setGenError(''); }}
              >
                表单直出（免对话AI）
              </button>
              <button
                type="button"
                className={createMode === 'manual_upload' ? 'is-on' : ''}
                onClick={() => { setCreateMode('manual_upload'); setGenError(''); }}
              >
                本地上传（零AI）
              </button>
              <button
                type="button"
                className={createMode === 'via_ai' ? 'is-on' : ''}
                onClick={() => { setCreateMode('via_ai'); setGenError(''); }}
              >
                交给对话 AI
              </button>
            </div>

            {/* 公共基础字段：名字 + 身材比例 */}
            <div className="pp-row">
              <input
                className="pp-input pp-grow"
                data-testid="pet-create-name"
                value={formName}
                placeholder="角色昵称（如：林清夏、顾明远…）"
                onChange={(e) => setFormName(e.target.value)}
              />
              <button
                type="button"
                className={`pp-mini-btn${formProportion === 'normal' ? ' on' : ''}`}
                onClick={() => setFormProportion('normal')}
              >
                正常比例
              </button>
              <button
                type="button"
                className={`pp-mini-btn${formProportion === 'chibi' ? ' on' : ''}`}
                onClick={() => setFormProportion('chibi')}
              >
                Q版 · 3.5头身
              </button>
            </div>

            {createMode === 'direct_gen' && (
              <div className="pp-stack">
                <div className="pp-muted pp-small">
                  直接调用手机已配画图模型（{imageGenCfg ? `当前：${imageGenCfg.model}` : '未配置，请在「画廊 → 配置」或「设置 → 模型服务」添加'}），完全不经过聊天大模型，不会出现 AI 拒画或漏调工具。
                </div>
                <div className="pp-tags-wrap">
                  {([
                    ['female', '女性'],
                    ['male', '男性'],
                    ['neutral', '中性'],
                  ] as const).map(([g, label]) => (
                    <button
                      key={g}
                      type="button"
                      className={`pp-mini-btn${formGender === g ? ' on' : ''}`}
                      onClick={() => setFormGender(g)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="pp-tags-wrap">
                  {APPEARANCE_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      className="pp-mini-btn"
                      onClick={() => {
                        setFormGender(p.gender);
                        setFormAppearance(p.prompt);
                        if (!formPersona.trim()) setFormPersona(p.persona);
                        if (!formName.trim()) setFormName(p.label);
                      }}
                    >
                      套用：{p.label}
                    </button>
                  ))}
                </div>
                <textarea
                  className="pp-input"
                  rows={2}
                  data-testid="pet-create-appearance"
                  value={formAppearance}
                  placeholder="外貌/发型/瞳色/穿搭描述（中英文皆可，如：黑长直、浅米针织开衫配白衬衫与百褶裙…）"
                  onChange={(e) => setFormAppearance(e.target.value)}
                />
                <input
                  className="pp-input"
                  value={formPersona}
                  placeholder="性格人设（可选，如：温润元气的建筑系学姐）"
                  onChange={(e) => setFormPersona(e.target.value)}
                />
                <div className="pp-row pp-wrap-row">
                  <Button small onClick={() => refImgInRef.current?.click()}>
                    {formRefDataUrl ? '更换参考形象图' : '+ 附加参考图（可选）'}
                  </Button>
                  <input
                    ref={refImgInRef}
                    type="file"
                    accept="image/*,.png,.webp,.jpg,.jpeg"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f && isImageFile(f)) void fileToDataUrl(f).then(setFormRefDataUrl);
                    }}
                  />
                  <span className="pp-small pp-muted pp-grow">同时生成眨眼与笑眼</span>
                  <Toggle on={formGenExpr} onChange={setFormGenExpr} />
                </div>
                {formRefDataUrl && (
                  <div className="pp-pet-ref-preview">
                    <img src={formRefDataUrl} alt="参考图" />
                    <span className="pp-small pp-muted pp-grow">已附加参考图（图生图将保持长相与风格）</span>
                    <button type="button" className="pp-mini-btn danger" onClick={() => setFormRefDataUrl('')}>移除</button>
                  </div>
                )}
                {genError && <div className="pp-note pp-note-error">{genError}</div>}
                {genStage && <div className="pp-small pp-muted">{genStage}</div>}
                <Button
                  variant="primary"
                  disabled={genBusy || !imageGenCfg}
                  data-testid="pet-direct-gen-btn"
                  onClick={() => void onDirectGenerateCharacter()}
                >
                  {genBusy ? '生成中…' : '立即生成并召唤（不经对话AI）'}
                </Button>
              </div>
            )}

            {createMode === 'manual_upload' && (
              <div className="pp-stack">
                <div className="pp-muted pp-small">
                  纯本地操作、零 AI 调用：上传你准备好的透明 PNG/WebP 或绿幕/纯色底立绘，可选一并上传眨眼图和笑眼图。
                </div>
                <input
                  className="pp-input"
                  value={formPersona}
                  placeholder="性格人设（可选）"
                  onChange={(e) => setFormPersona(e.target.value)}
                />
                <div className="pp-row pp-wrap-row">
                  <Button small variant={formBaseFile ? 'soft' : 'primary'} onClick={() => manualBaseInRef.current?.click()}>
                    {formBaseFile ? `✓ 主立绘：${formBaseFile.name.slice(0, 12)}` : '1. 选主立绘（必填）'}
                  </Button>
                  <Button small onClick={() => manualBlinkInRef.current?.click()}>
                    {formBlinkFile ? '✓ 已选眨眼图' : '2. 眨眼图（可选）'}
                  </Button>
                  <Button small onClick={() => manualHappyInRef.current?.click()}>
                    {formHappyFile ? '✓ 已选笑眼图' : '3. 笑眼图（可选）'}
                  </Button>
                  <input
                    ref={manualBaseInRef}
                    type="file"
                    accept="image/*,.png,.webp,.jpg,.jpeg"
                    data-testid="pet-manual-base-input"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f && isImageFile(f)) void fileToDataUrl(f).then((dataUrl) => setFormBaseFile({ name: f.name, dataUrl }));
                    }}
                  />
                  <input
                    ref={manualBlinkInRef}
                    type="file"
                    accept="image/*,.png,.webp,.jpg,.jpeg"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f && isImageFile(f)) void fileToDataUrl(f).then((dataUrl) => setFormBlinkFile({ name: f.name, dataUrl }));
                    }}
                  />
                  <input
                    ref={manualHappyInRef}
                    type="file"
                    accept="image/*,.png,.webp,.jpg,.jpeg"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f && isImageFile(f)) void fileToDataUrl(f).then((dataUrl) => setFormHappyFile({ name: f.name, dataUrl }));
                    }}
                  />
                </div>
                {formBaseFile && (
                  <div className="pp-pet-ref-preview">
                    <img src={formBaseFile.dataUrl} alt="主立绘预览" />
                    <span className="pp-small pp-muted pp-grow">{formBaseFile.name}</span>
                    <button type="button" className="pp-mini-btn danger" onClick={() => setFormBaseFile(null)}>重选</button>
                  </div>
                )}
                <div className="pp-row">
                  <span className="pp-small pp-grow">自动离线去背景（绿幕 / 纯色底）</span>
                  <Toggle on={formAutoCutout} onChange={setFormAutoCutout} />
                </div>
                {genError && <div className="pp-note pp-note-error">{genError}</div>}
                {genStage && <div className="pp-small pp-muted">{genStage}</div>}
                <Button
                  variant="primary"
                  disabled={genBusy || !formBaseFile}
                  data-testid="pet-manual-create-btn"
                  onClick={() => void onManualUploadCreate()}
                >
                  {genBusy ? '保存中…' : '创建并召唤角色（零AI）'}
                </Button>
              </div>
            )}

            {createMode === 'via_ai' && (
              <div className="pp-stack">
                <div className="pp-muted pp-small">
                  想让主对话 AI 帮你一起构思外貌、性格、动作与行为规则时，再走此入口。
                </div>
                <textarea
                  className="pp-input"
                  rows={2}
                  value={formAppearance}
                  placeholder="补充你想要的风格或人设想法（可选）…"
                  onChange={(e) => setFormAppearance(e.target.value)}
                />
                <div className="pp-row">
                  <Button
                    small
                    variant="primary"
                    onClick={() =>
                      askAiInChat(
                        `请按 2D 桌宠规范调用 pet_character(action="create_anime", proportion="${formProportion}", gender="${formGender}"${formName.trim() ? `, name="${formName.trim()}"` : ''}) 为我生成一只${formProportion === 'chibi' ? '非幼态 3.5 头身 Q版' : '风华正茂的青年正常比例'}桌宠${formAppearance.trim() ? `，要求：${formAppearance.trim()}` : ''}，并配 1 个专属动作！`,
                      )
                    }
                  >
                    发给对话 AI 协同创作
                  </Button>
                  <button
                    type="button"
                    className="pp-mini-btn"
                    onClick={() =>
                      void navigator.clipboard?.writeText(PET_AI_AUTHORING_SPEC).then(() => app.toast('已复制 2D 造宠规范', 'info'))
                    }
                  >
                    复制规范
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 已有角色管理列表：切换 / 编辑 / 手动删除 / 恢复默认 */}
          <div className="pp-card pp-stack" data-testid="pet-character-manager">
            <div className="pp-row">
              <strong className="pp-small pp-grow">全部形象管理（共 {bundle.characters.length} 个）</strong>
              {hasDeletedSeeds && (
                <button
                  type="button"
                  className="pp-mini-btn"
                  data-testid="pet-restore-seeds-btn"
                  onClick={() =>
                    void app.restoreDefaultPetCharacters().then(() => app.toast('已恢复全部内置默认形象', 'info'))
                  }
                >
                  恢复默认形象
                </button>
              )}
            </div>

            {bundle.characters.map((c) => {
              const isAct = c.id === activeChar.id;
              const isEdit = editingCharId === c.id;
              const isConfirmDel = confirmDeleteId === c.id;
              const avatarUrl = c.atlas?.avatarUrl || c.atlas?.layers?.[0]?.url || c.spriteBase?.idleUrl || '';
              const frameTotal = Object.values(c.atlas?.layers?.[0]?.motionFrames ?? {}).reduce(
                (acc, mf) => acc + (mf?.frames?.length ?? 0),
                0,
              );
              return (
                <div key={c.id} className="pp-stack" style={{ gap: 6 }}>
                  <div className={`pp-pet-char-card${isAct ? ' is-active' : ''}`} data-testid={`pet-char-row-${c.id}`}>
                    <PetImageThumb src={avatarUrl} alt={c.name} className="pp-pet-char-thumb" />
                    <div className="pp-grow" style={{ minWidth: 0 }}>
                      <div className="pp-small">
                        <strong>{c.name}</strong>
                        {isAct && <span className="pp-muted" style={{ marginLeft: 6 }}>当前使用</span>}
                      </div>
                      <div className="pp-muted pp-small" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {c.atlas ? (c.proportion === 'chibi' ? '2D Q版' : '2D 正常比例') : c.proportion === 'normal' ? '6头身白模' : 'Q版白模'}
                        {frameTotal > 0 ? ` · ${frameTotal}张动作帧` : ''}
                      </div>
                    </div>
                    {!isAct && (
                      <button
                        type="button"
                        className="pp-mini-btn on"
                        onClick={() => void app.updatePetPrefs({ activeCharacterId: c.id })}
                      >
                        启用
                      </button>
                    )}
                    <button
                      type="button"
                      className="pp-mini-btn"
                      onClick={() => (isEdit ? setEditingCharId(null) : openEditChar(c))}
                    >
                      {isEdit ? '收起' : '编辑'}
                    </button>
                    {bundle.characters.length > 1 && !isConfirmDel && (
                      <button
                        type="button"
                        className="pp-mini-btn danger"
                        data-testid={`pet-char-del-${c.id}`}
                        onClick={() => setConfirmDeleteId(c.id)}
                      >
                        删除
                      </button>
                    )}
                    {isConfirmDel && (
                      <button
                        type="button"
                        className="pp-mini-btn danger"
                        data-testid={`pet-char-del-confirm-${c.id}`}
                        onClick={() => void handleDeleteChar(c)}
                      >
                        确认删
                      </button>
                    )}
                  </div>

                  {isEdit && (
                    <div className="pp-pet-tweak-box pp-stack">
                      <div className="pp-row">
                        <input
                          className="pp-input pp-grow"
                          value={editName}
                          placeholder="角色名称"
                          onChange={(e) => setEditName(e.target.value)}
                        />
                        <button
                          type="button"
                          className={`pp-mini-btn${editProportion === 'normal' ? ' on' : ''}`}
                          onClick={() => setEditProportion('normal')}
                        >
                          正常比例
                        </button>
                        <button
                          type="button"
                          className={`pp-mini-btn${editProportion === 'chibi' ? ' on' : ''}`}
                          onClick={() => setEditProportion('chibi')}
                        >
                          Q版
                        </button>
                      </div>
                      <textarea
                        className="pp-input"
                        rows={2}
                        value={editPersona}
                        placeholder="性格与人设描述"
                        onChange={(e) => setEditPersona(e.target.value)}
                      />
                      <div className="pp-row pp-wrap-row">
                        <Button small onClick={() => replaceBaseInRef.current?.click()}>
                          替换主立绘图片
                        </Button>
                        <input
                          ref={replaceBaseInRef}
                          type="file"
                          accept="image/*,.png,.webp,.jpg,.jpeg"
                          style={{ display: 'none' }}
                          onChange={(e) => void onReplaceCharacterSprite(e)}
                        />
                        <span className="pp-grow" />
                        <Button small onClick={() => setEditingCharId(null)}>取消</Button>
                        <Button small variant="primary" onClick={() => void saveEditChar()}>保存修改</Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            <div className="pp-row" style={{ marginTop: 4 }}>
              <span className="pp-grow pp-small">白模显示工程骨骼连线与关节点</span>
              <Toggle
                on={bundle.prefs.showSkeletonOverlay !== false}
                onChange={(v) => void app.updatePetPrefs({ showSkeletonOverlay: v })}
              />
            </div>
          </div>
        </div>
      )}

      {/* 3. 饰品拼装 */}
      {tab === 'dress' && (
        <div className="pp-stack">
          <div className="pp-card pp-stack">
            <div className="pp-row">
              <strong className="pp-small pp-grow">部位槽位（{slotDef?.multi ? '支持叠戴' : '单件替换'}）</strong>
              {slotEquipped.length > 0 && (
                <button
                  type="button"
                  className="pp-mini-btn danger"
                  onClick={() => updateActiveChar((c) => unequipPartOnCharacter(c, selectedSlot))}
                >
                  卸下本部位
                </button>
              )}
            </div>
            <div className="pp-tags-wrap">
              {activeRig.slots.map((s) => {
                const cnt = activeChar.equipped[s.id]?.length ?? 0;
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={`pp-mini-btn${selectedSlot === s.id ? ' on' : ''}`}
                    onClick={() => setSelectedSlot(s.id)}
                  >
                    {s.label}{cnt > 0 ? ` (${cnt})` : ''}
                  </button>
                );
              })}
            </div>

            <div className="pp-tags-wrap" style={{ marginTop: 4 }}>
              {slotParts.map((p) => {
                const on = slotEquipped.some((e) => e.partId === p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`pp-mini-btn${on ? ' on' : ''}`}
                    onClick={() => togglePart(p.id)}
                  >
                    {on ? '✓ ' : ''}{p.name}
                  </button>
                );
              })}
            </div>

            {firstEq && (
              <div className="pp-pet-tweak-box pp-stack">
                <div className="pp-small pp-muted">
                  精细微调：{partsMap.get(firstEq.partId)?.name || firstEq.partId}
                </div>
                <div className="pp-pet-slider-row">
                  <span>缩放</span>
                  <input
                    type="range"
                    min={0.5}
                    max={1.8}
                    step={0.05}
                    value={firstEq.scale ?? 1}
                    onChange={(e) =>
                      updateActiveChar((c) =>
                        equipPartOnCharacter(c, activeRig, selectedSlot, { ...firstEq, scale: Number(e.target.value) }, 'update'),
                      )
                    }
                  />
                  <span>{(firstEq.scale ?? 1).toFixed(2)}×</span>
                </div>
                <div className="pp-pet-slider-row">
                  <span>上下</span>
                  <input
                    type="range"
                    min={-28}
                    max={28}
                    step={1}
                    value={firstEq.offsetY ?? 0}
                    onChange={(e) =>
                      updateActiveChar((c) =>
                        equipPartOnCharacter(c, activeRig, selectedSlot, { ...firstEq, offsetY: Number(e.target.value) }, 'update'),
                      )
                    }
                  />
                  <span>{firstEq.offsetY ?? 0}px</span>
                </div>
                <div className="pp-pet-slider-row">
                  <span>左右</span>
                  <input
                    type="range"
                    min={-28}
                    max={28}
                    step={1}
                    value={firstEq.offsetX ?? 0}
                    onChange={(e) =>
                      updateActiveChar((c) =>
                        equipPartOnCharacter(c, activeRig, selectedSlot, { ...firstEq, offsetX: Number(e.target.value) }, 'update'),
                      )
                    }
                  />
                  <span>{firstEq.offsetX ?? 0}px</span>
                </div>
                <div className="pp-pet-slider-row">
                  <span>旋转</span>
                  <input
                    type="range"
                    min={-45}
                    max={45}
                    step={3}
                    value={firstEq.rotation ?? 0}
                    onChange={(e) =>
                      updateActiveChar((c) =>
                        equipPartOnCharacter(c, activeRig, selectedSlot, { ...firstEq, rotation: Number(e.target.value) }, 'update'),
                      )
                    }
                  />
                  <span>{firstEq.rotation ?? 0}°</span>
                </div>
              </div>
            )}
          </div>

          <div className="pp-card pp-stack">
            <div className="pp-card-title">穿搭方案（一键换装）</div>
            <div className="pp-tags-wrap">
              {activeChar.outfits.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  className={`pp-mini-btn${activeChar.activeOutfitId === o.id ? ' on' : ''}`}
                  onClick={() => {
                    updateActiveChar((c) => ({
                      ...c,
                      equipped: structuredClone(o.equipped),
                      activeOutfitId: o.id,
                      updatedAt: Date.now(),
                    }));
                    app.toast(`已切换穿搭「${o.name}」`, 'info');
                  }}
                >
                  {o.name}
                </button>
              ))}
            </div>
            <div className="pp-row">
              <input
                className="pp-input pp-grow"
                value={outfitName}
                placeholder="保存当前组合为新穿搭…"
                onChange={(e) => setOutfitName(e.target.value)}
              />
              <Button
                small
                variant="primary"
                disabled={!outfitName.trim()}
                onClick={() => {
                  const name = outfitName.trim().slice(0, 20);
                  const id = `fit_${Date.now().toString(36)}`;
                  updateActiveChar((c) => ({
                    ...c,
                    outfits: [...c.outfits, { id, name, equipped: structuredClone(c.equipped) }],
                    activeOutfitId: id,
                    updatedAt: Date.now(),
                  }));
                  setOutfitName('');
                  app.toast(`已保存穿搭「${name}」`, 'info');
                }}
              >
                保存
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* 4. 行为规则与设置 */}
      {tab === 'behavior' && (
        <div className="pp-stack">
          <div className="pp-card pp-stack">
            <div className="pp-row">
              <strong className="pp-small pp-grow">事件行为规则（零 Token 实时响应）</strong>
              <button
                type="button"
                className="pp-mini-btn on"
                onClick={() => askAiInChat('请用 pet_behavior(action="register") 注册一条新行为规则：当对话提到「加班」或「累了」时，让桌宠鼓励我！')}
              >
                + AI 注册规则
              </button>
            </div>
            {bundle.rules.map((r) => (
              <div key={r.id} className="pp-row" style={{ gap: 8, padding: '4px 0', borderBottom: '1px solid var(--border)' }}>
                <div className="pp-grow">
                  <div className="pp-small"><strong>{r.name}</strong></div>
                  <div className="pp-muted pp-small">触发：{r.trigger} → {r.actions.map((a) => a.type).join(' + ')}</div>
                </div>
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => app.emitPetEvent({ kind: r.trigger, at: Date.now(), detail: '工坊测试触发' })}
                >
                  试一下
                </button>
                <Toggle
                  on={r.enabled}
                  onChange={(on) => {
                    const nextRules = bundle.rules.map((x) => (x.id === r.id ? { ...x, enabled: on } : x));
                    void app.savePetBundle({ ...bundle, rules: nextRules });
                  }}
                />
              </div>
            ))}
          </div>

          <div className="pp-card pp-stack">
            <div className="pp-card-title">手感、跨应用与未来世界扩展</div>
            <div className="pp-pet-slider-row">
              <span>桌面尺寸</span>
              <input
                type="range"
                min={0.55}
                max={1.8}
                step={0.05}
                value={bundle.prefs.scale}
                onChange={(e) => void app.updatePetPrefs({ scale: Number(e.target.value) })}
              />
              <span>{Math.round(bundle.prefs.scale * 100)}%</span>
            </div>
            <div className="pp-row">
              <span className="pp-grow pp-small">抛掷重力与弹跳物理</span>
              <Toggle on={bundle.prefs.physicsEnabled} onChange={(v) => void app.updatePetPrefs({ physicsEnabled: v })} />
            </div>
            <div className="pp-row">
              <span className="pp-grow pp-small">贴边静置自动探头</span>
              <Toggle on={bundle.prefs.edgePeek} onChange={(v) => void app.updatePetPrefs({ edgePeek: v })} />
            </div>
            <div className="pp-row">
              <span className="pp-grow pp-small">显示台词气泡</span>
              <Toggle on={bundle.prefs.bubblesEnabled} onChange={(v) => void app.updatePetPrefs({ bubblesEnabled: v })} />
            </div>
            <div className="pp-row">
              <span className="pp-grow pp-small">打开工坊/设置时自动避让隐藏</span>
              <Toggle on={bundle.prefs.autoHideOnPanels} onChange={(v) => void app.updatePetPrefs({ autoHideOnPanels: v })} />
            </div>
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-small">Android 跨应用悬浮球显示为漫级迷你桌宠</div>
                <div className="pp-muted pp-small">切出 Polaris 时替代 ✦ 圆球陪伴，点开即展开快捷浮窗</div>
              </div>
              <Toggle on={bundle.prefs.nativeOverlayPet} onChange={(v) => void app.updatePetPrefs({ nativeOverlayPet: v })} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
