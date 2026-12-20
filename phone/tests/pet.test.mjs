import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TOP_SAFE } from '../src/core/floating-orbs.ts';
import { BUILTIN_PET_RIGS, RIG_NORMAL_ANIME, RIG_WHITE_MODEL, validatePetRig } from '../src/core/pet-rigs.ts';
import { BUILTIN_PET_PARTS, buildColoredSvgDataUrl, sanitizePetSvg } from '../src/core/pet-parts.ts';
import { createGridMesh, deformPetMesh, resolveMotionSpriteFrame } from '../src/core/pet-mesh.ts';
import { cutoutRgbaBuffer, resolveCutoutFitScale } from '../src/core/pet-cutout.ts';
import {
  clampPetPosition,
  computeBoneWorldTransforms,
  createPetActorRuntime,
  defaultPetBounds,
  startActorMotion,
  stepPetActor,
} from '../src/core/pet-engine.ts';
import { BUILTIN_PET_MOTIONS, BUILTIN_PET_RULES, RuleBrain } from '../src/core/pet-behaviors.ts';
import {
  DEFAULT_SEED_CHARACTERS,
  PET_AI_AUTHORING_SPEC,
  PET_SEED_ASSET_VERSION,
  buildAnimeMeshCharacter,
  buildAnimeSpriteGenPrompt,
  buildPetSystemPrompt,
  buildPetTools,
  equipPartOnCharacter,
  loadPetBundle,
  removeCharacterFromBundle,
  restoreDefaultSeedsInBundle,
  savePetCharacters,
  savePetCustomMotions,
  savePetCustomParts,
  savePetCustomRigs,
  savePetPrefs,
  savePetRules,
  setCharacterMotionFrames,
  unequipPartOnCharacter,
} from '../src/core/pet.ts';

function makePetKv() {
  const m = new Map();
  return {
    async get(k) { return m.get(k); },
    async set(k, v) { m.set(k, structuredClone(v)); },
    async keys() { return [...m.keys()]; },
  };
}

describe('desktop pet engine v5.5 (slim 4-piece Chinese chibi seeds + .zip motion packs + smoothness upgrade)', () => {
  it('provides 3.5-head Chinese Q-version seeds (清夏/凌川) with lean 4-piece assets + dual white rigs and migrates legacy seeds cleanly', async () => {
    assert.equal(BUILTIN_PET_RIGS.length, 2);
    assert.equal(BUILTIN_PET_RIGS[0].id, 'normal_anime');
    assert.equal(BUILTIN_PET_RIGS[1].id, 'white_model');
    assert.ok(RIG_NORMAL_ANIME.height > RIG_WHITE_MODEL.height, '正常 6 头身骨架应高于 Q 版白模');

    assert.equal(DEFAULT_SEED_CHARACTERS.length, 4);
    assert.equal(DEFAULT_SEED_CHARACTERS[0].id, 'anime_star');
    assert.equal(DEFAULT_SEED_CHARACTERS[0].name, '清夏');
    assert.equal(DEFAULT_SEED_CHARACTERS[0].proportion, 'chibi');
    assert.equal(DEFAULT_SEED_CHARACTERS[0].headRatio, 3.5);
    assert.equal(DEFAULT_SEED_CHARACTERS[0].rigId, 'white_model');
    assert.equal(DEFAULT_SEED_CHARACTERS[0].atlas.width, 120);
    assert.equal(DEFAULT_SEED_CHARACTERS[0].atlas.height, 150);
    assert.equal(DEFAULT_SEED_CHARACTERS[0].atlas.layers[0].motionFrames, undefined, '主包默认仅带 4 件套，动作帧走外部 .zip 扩展包');
    assert.equal(DEFAULT_SEED_CHARACTERS[1].id, 'anime_boy');
    assert.equal(DEFAULT_SEED_CHARACTERS[1].name, '凌川');
    assert.equal(DEFAULT_SEED_CHARACTERS[1].proportion, 'chibi');
    assert.equal(DEFAULT_SEED_CHARACTERS[1].headRatio, 3.5);
    assert.equal(DEFAULT_SEED_CHARACTERS[1].atlas.layers[0].motionFrames, undefined);

    const kv = makePetKv();
    await kv.set('prefs', { enabled: true, activeCharacterId: 'vrm_girl', scale: 1 });
    await kv.set('characters', [
      { id: 'vrm_girl', name: '旧3D女', rigId: 'normal_anime', palette: {}, equipped: {}, outfits: [], drives: { mood: 80, energy: 80, affection: 50, curiosity: 50 }, memoryScope: 'pet.vrm_girl', createdAt: 1, updatedAt: 1 },
      { id: 'my_custom', name: '自建2D宠', rigId: 'normal_anime', palette: {}, equipped: {}, outfits: [], drives: { mood: 80, energy: 80, affection: 50, curiosity: 50 }, memoryScope: 'pet.my_custom', createdAt: 2, updatedAt: 2 },
    ]);
    const migrated = await loadPetBundle(kv);
    assert.equal(migrated.characters.some((c) => c.id === 'vrm_girl'), false);
    assert.equal(migrated.characters.some((c) => c.id === 'anime_star'), true);
    assert.equal(migrated.characters.some((c) => c.id === 'my_custom'), true);
    assert.equal(migrated.prefs.activeCharacterId, 'anime_star');
    assert.equal(migrated.prefs.seedAssetVersion, PET_SEED_ASSET_VERSION);
  });

  it('regression: preserves uploaded motionFrames on built-in seeds across reload and does NOT resurrect deleted built-in seeds', async () => {
    const kv = makePetKv();
    let bundle = await loadPetBundle(kv);

    // 1) 给内置角色 anime_star 绑定动作姿态帧并落盘
    const updatedStar = setCharacterMotionFrames(bundle.characters[0], 'wave_hi', {
      frames: ['temp:wave_1.png', 'temp:wave_2.png'],
      fps: 6,
      offsetY: -4,
    });
    bundle = {
      ...bundle,
      characters: bundle.characters.map((c) => (c.id === 'anime_star' ? updatedStar : c)),
    };
    await savePetPrefs(kv, bundle.prefs);
    await savePetCharacters(kv, bundle.characters);

    // 模拟刷新重载：motionFrames 必须原样保留（修复此前 mergeSeed 覆盖清空 bug）
    const reloaded1 = await loadPetBundle(kv);
    const starAfterReload = reloaded1.characters.find((c) => c.id === 'anime_star');
    assert.deepEqual(starAfterReload?.atlas?.layers?.[0]?.motionFrames?.wave_hi?.frames, ['temp:wave_1.png', 'temp:wave_2.png']);
    assert.equal(starAfterReload?.atlas?.layers?.[0]?.motionFrames?.wave_hi?.fps, 6);

    // 2) 手动删除内置角色 anime_boy，刷新重载后绝不复活
    const afterDelete = removeCharacterFromBundle(reloaded1, 'anime_boy');
    await savePetPrefs(kv, afterDelete.prefs);
    await savePetCharacters(kv, afterDelete.characters);

    const reloaded2 = await loadPetBundle(kv);
    assert.equal(reloaded2.characters.some((c) => c.id === 'anime_boy'), false, '删除的内置角色刷新后绝不能复活');
    assert.ok(reloaded2.prefs.deletedSeedIds?.includes('anime_boy'));

    // 3) 一键恢复默认角色后找回 anime_boy，同时不丢失 anime_star 的 motionFrames
    const restored = restoreDefaultSeedsInBundle(reloaded2);
    assert.equal(restored.characters.some((c) => c.id === 'anime_boy'), true);
    assert.deepEqual(
      restored.characters.find((c) => c.id === 'anime_star')?.atlas?.layers?.[0]?.motionFrames?.wave_hi?.frames,
      ['temp:wave_1.png', 'temp:wave_2.png'],
    );
  });

  it('resolves Shimeji multi-pose motionFrames cleanly (no wrap-around glitch on frame 0) and supports pet_character(set_motion_frames)', async () => {
    const base = structuredClone(DEFAULT_SEED_CHARACTERS[0]);
    const bound = setCharacterMotionFrames(base, 'wave_hi', {
      frames: ['temp:wave_1.png', 'temp:wave_2.png'],
      fps: 5,
      offsetY: 4,
    });
    const layer = bound.atlas.layers[0];
    assert.equal(layer.motionFrames?.wave_hi?.frames.length, 2);

    // rawIdx === 0 时不应回绕混入最后一帧（mix=1, prevUrl=frames[0]）
    const f0 = resolveMotionSpriteFrame(layer, 'wave_hi', 40);
    const f1 = resolveMotionSpriteFrame(layer, 'wave_hi', 240);
    assert.equal(f0?.url, 'temp:wave_1.png');
    assert.equal(f0?.prevUrl, 'temp:wave_1.png');
    assert.equal(f0?.mix, 1);
    assert.equal(f0?.offsetY, 4);
    assert.equal(f1?.url, 'temp:wave_2.png');
    assert.equal(f1?.prevUrl, 'temp:wave_1.png');
    assert.ok((f1?.mix ?? 0) > 0 && (f1?.mix ?? 1) < 1, '切入第 2 帧初期应处于 120ms 柔和融合窗口');
    assert.equal(resolveMotionSpriteFrame(layer, 'idle', 0), null, '未绑定姿态帧的动作应返回 null 回落网格动画');

    const kv = makePetKv();
    let bundle = await loadPetBundle(kv);
    const dispatched = [];
    const tools = buildPetTools({
      getBundle: async () => bundle,
      commitBundle: async (next) => { bundle = next; },
      dispatchIntents: (intents) => dispatched.push(...intents),
    });
    const charTool = tools.find((t) => t.name === 'pet_character');
    const res = await charTool.run({
      action: 'set_motion_frames',
      id: 'anime_star',
      motionId: 'sit_edge',
      frames: ['temp:sit_1.png'],
      fps: 4,
      offsetY: 8,
    });
    assert.ok(res.text.includes('1 张 2D 姿态帧'));
    const star = bundle.characters.find((c) => c.id === 'anime_star');
    assert.equal(star.atlas.layers[0].motionFrames?.sit_edge?.frames[0], 'temp:sit_1.png');
    assert.ok(dispatched.some((i) => i.type === 'play_motion' && i.motionId === 'sit_edge'));

    await charTool.run({ action: 'set_motion_frames', id: 'anime_star', motionId: 'sit_edge', frames: [] });
    const cleared = bundle.characters.find((c) => c.id === 'anime_star');
    assert.equal(cleared.atlas.layers[0].motionFrames?.sit_edge, undefined);
  });

  it('defaults anime generation prompt to cool stylish young-adult proportions (not chibi) while keeping chibi optional', async () => {
    const normalPrompt = buildAnimeSpriteGenPrompt('silver violet hair, dark jacket', 'female');
    assert.ok(normalPrompt.includes('NOT chibi') && normalPrompt.includes('6.5-head-tall'));
    assert.ok(normalPrompt.includes('#00FF00'));

    const chibiPrompt = buildAnimeSpriteGenPrompt('white hair', 'male', 'chibi');
    assert.ok(chibiPrompt.includes('3.5 heads tall') && chibiPrompt.includes('NOT baby face') && chibiPrompt.includes('NO floating objects'));

    const w = 24;
    const h = 24;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const inChar = x >= 8 && x < 16 && y >= 8 && y < 16;
        rgba[i] = inChar ? 60 : 0;
        rgba[i + 1] = inChar ? 100 : 255;
        rgba[i + 2] = inChar ? 230 : 0;
        rgba[i + 3] = 255;
      }
    }
    const cut = cutoutRgbaBuffer(rgba, w, h);
    assert.equal(cut.mode, 'chroma_green');
    assert.equal(cut.rgba[3], 0);
    assert.equal(cut.rgba[(12 * w + 12) * 4 + 3], 255);

    assert.ok(PET_AI_AUTHORING_SPEC.includes('set_motion_frames'));

    const kv = makePetKv();
    let bundle = await loadPetBundle(kv);
    const tools = buildPetTools({
      getBundle: async () => bundle,
      commitBundle: async (next) => { bundle = next; },
      dispatchIntents: () => {},
      generateAnimeSprite: async (opts) => ({
        basePath: `temp:2026-12-18/${opts.name}_base.png`,
        blinkPath: `temp:2026-12-18/${opts.name}_blink.png`,
        happyPath: `temp:2026-12-18/${opts.name}_happy.png`,
        avatarPath: `temp:2026-12-18/${opts.name}_avatar.png`,
      }),
    });
    const charTool = tools.find((t) => t.name === 'pet_character');
    const animeOut = await charTool.run({
      action: 'create_anime',
      name: '青岚',
      gender: 'male',
      appearancePrompt: 'short black hair, slate overshirt, white tee',
      persona: '沉稳可靠的学长',
    });
    assert.ok(animeOut.text.includes('青岚'));
    const created = bundle.characters.find((c) => c.name === '青岚');
    assert.equal(created.renderMode, 'atlas_mesh');
    assert.equal(created.proportion, 'normal');
    assert.ok(created.atlas.layers[0].variants.blink.includes('_blink.png'));
  });

  it('deforms 2D mesh smoothly for tall normal-proportion college sprites without NaN', () => {
    const mesh = createGridMesh(12, 16);
    const bounds = defaultPetBounds(390, 844);
    const motions = new Map(BUILTIN_PET_MOTIONS.map((m) => [m.id, m]));
    const actor = createPetActorRuntime('anime_star', RIG_NORMAL_ANIME, bounds, { x: 200, y: 500 });
    actor.gazeX = 0.8;
    actor.gazeY = -0.3;
    actor.springs.hairBack = { angle: 16, vel: 25 };
    actor.timeSec = 1.25;
    startActorMotion(actor, 'sit_edge', motions.get('sit_edge'), true);
    const { transforms } = computeBoneWorldTransforms(actor, RIG_NORMAL_ANIME, motions);
    const layer = DEFAULT_SEED_CHARACTERS[0].atlas.layers[0];
    deformPetMesh(mesh, layer, { width: 132, height: 176, actor, transforms });

    for (let i = 0; i < mesh.positions.length; i++) {
      assert.ok(Number.isFinite(mesh.positions[i]), `顶点 ${i} 必须是有限数值`);
    }
    // 6 头身脸部区域在顶部约 row=2, col=6
    const faceIdx = (2 * 13 + 6) * 2;
    assert.ok(mesh.positions[faceIdx] > 0.4, 'gazeX>0 时正常比例脸部中心应产生 2.5D 视差右移');
  });

  it('validates custom rigs, rejects cyclic bone graphs, and enforces TOP_SAFE clamping below .pp-topbar for both proportions', () => {
    const badCycle = validatePetRig({
      id: 'bad_rig',
      name: 'Cycle',
      bones: [
        { id: 'a', parent: 'b', pivot: [0, 0], length: 10, zIndex: 1 },
        { id: 'b', parent: 'a', pivot: [0, 0], length: 10, zIndex: 2 },
      ],
      slots: [],
    });
    assert.ok(badCycle.error && badCycle.error.includes('环路'));

    const bounds = defaultPetBounds(390, 844);
    for (const rig of [RIG_NORMAL_ANIME, RIG_WHITE_MODEL]) {
      const clamped = clampPetPosition(200, 10, rig, 1, bounds);
      assert.ok(clamped.y - rig.height >= TOP_SAFE, `${rig.id} 头顶绝不能覆盖顶栏 .pp-topbar`);
    }
  });

  it('sanitizes custom SVG parts strictly and supports multi-stacking & micro-tweaks per slot', async () => {
    const dirty = '<g onclick="alert(1)"><script>evil()</script><circle r="10" fill="var(--primary)"/><a href="javascript:bad()">x</a></g>';
    const clean = sanitizePetSvg(dirty);
    assert.ok(!clean.includes('<script'));
    assert.ok(!clean.includes('onclick'));
    assert.ok(!clean.includes('javascript:'));
    const dataUrl = buildColoredSvgDataUrl(clean, DEFAULT_SEED_CHARACTERS[0].palette);
    assert.ok(dataUrl.startsWith('data:image/svg+xml'));
    assert.ok(BUILTIN_PET_PARTS.length >= 10 && BUILTIN_PET_PARTS.length <= 16);

    const ch = structuredClone(DEFAULT_SEED_CHARACTERS[0]);
    let updated = equipPartOnCharacter(ch, RIG_NORMAL_ANIME, 'hat', { partId: 'hat_halo', scale: 1.1 }, 'add');
    updated = equipPartOnCharacter(updated, RIG_NORMAL_ANIME, 'hat', { partId: 'hat_crown', scale: 1.2, offsetY: -4 }, 'add');
    assert.equal(updated.equipped.hat.length, 2);
    updated = equipPartOnCharacter(updated, RIG_NORMAL_ANIME, 'hat', { partId: 'hat_crown', rotation: 15 }, 'update');
    assert.equal(updated.equipped.hat.find((x) => x.partId === 'hat_crown')?.rotation, 15);
    updated = unequipPartOnCharacter(updated, 'hat', 'hat_crown');
    assert.equal(updated.equipped.hat.length, 1);
  });

  it('steps FK bones, cross-fade blending, second-order springs, and runs all 5 AI tools', async () => {
    const bounds = defaultPetBounds(390, 844);
    const motions = new Map(BUILTIN_PET_MOTIONS.map((m) => [m.id, m]));
    const a1 = createPetActorRuntime('anime_star', RIG_NORMAL_ANIME, bounds, { x: 180, y: 300 });
    a1.vx = 520;
    a1.vy = -220;
    startActorMotion(a1, 'wave_hi', motions.get('wave_hi'));
    let landed = false;
    for (let i = 0; i < 90; i++) {
      const r = stepPetActor(a1, RIG_NORMAL_ANIME, motions, bounds, 1 / 60, { physicsEnabled: true });
      if (r.landed) landed = true;
    }
    assert.equal(landed, true);
    assert.equal(a1.blendAlpha, 1);

    const kv = makePetKv();
    let bundle = await loadPetBundle(kv);
    const dispatched = [];
    const tools = buildPetTools({
      getBundle: async () => bundle,
      commitBundle: async (next) => {
        bundle = next;
        await Promise.all([
          savePetPrefs(kv, next.prefs),
          savePetCharacters(kv, next.characters),
          savePetCustomRigs(kv, next.customRigs),
          savePetCustomParts(kv, next.customParts),
          savePetCustomMotions(kv, next.customMotions),
          savePetRules(kv, next.rules),
        ]);
      },
      dispatchIntents: (intents) => dispatched.push(...intents),
    });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    const cRes = await byName.pet_character.run({
      action: 'create',
      id: 'nova_anime',
      name: '诺娃漫级',
      spriteUrl: 'temp:2026-12-18/nova.png',
      persona: '星夜伴侣',
    });
    assert.ok(cRes.text.includes('atlas_mesh'));
    const created = bundle.characters.find((c) => c.id === 'nova_anime');
    assert.equal(created.renderMode, 'atlas_mesh');
    assert.equal(created.atlas.layers[0].url, 'temp:2026-12-18/nova.png');

    const quick = buildAnimeMeshCharacter({ name: '导入测试', imageUrl: 'temp:2026-12-18/x.png' });
    assert.equal(quick.renderMode, 'atlas_mesh');
    assert.equal(quick.proportion, 'normal');

    await byName.pet_behavior.run({
      action: 'register',
      id: 'rule_overtime',
      name: '加班鼓励',
      trigger: 'chat.keyword',
      condition: { keyword: '加班' },
      priority: 50,
      cooldownMs: 5000,
      actions: [{ type: 'say', text: '辛苦啦！' }],
    });
    const brain = new RuleBrain(() => bundle.rules);
    const percept = { worldId: 'overlay', now: 10000, timePeriod: 'evening', bounds, objects: [], otherActors: [], recentEvents: [] };
    assert.equal(brain.onEvent(created, { kind: 'chat.keyword', at: 10000, detail: '加班中' }, percept).length, 1);
    assert.equal(brain.onEvent(created, { kind: 'chat.keyword', at: 11000, detail: '还在加班' }, percept).length, 0);

    const prompt = buildPetSystemPrompt(bundle, ['摸了摸头']);
    assert.ok(prompt.includes('诺娃漫级'));
    assert.ok(BUILTIN_PET_RULES.length >= 10);
    assert.ok(dispatched.length >= 1);
  });

  it('resolveCutoutFitScale keeps legacy golden scale without alignToBox and aligns frames to the base box when provided', () => {
    const outW = 512;
    const outH = 640;
    const pad = 32;
    const baseBox = { left: 60, top: 40, width: 392, height: 568 };
    const tallBox = { left: 40, top: 10, width: 432, height: 620 }; // 举手：更高
    const squatBox = { left: 120, top: 220, width: 272, height: 300 }; // 下蹲：更矮

    // 历史公式（金标）：不传 alignToBox 时逐顶点不变
    const legacy = (box) => Math.min((outW - pad) / Math.max(1, box.width), (outH - pad) / Math.max(1, box.height));
    assert.equal(resolveCutoutFitScale(tallBox, outW, outH, pad), legacy(tallBox));
    assert.equal(resolveCutoutFitScale(squatBox, outW, outH, pad), legacy(squatBox));
    assert.equal(resolveCutoutFitScale(tallBox, outW, outH, pad, null), legacy(tallBox));
    // 历史公式下举手/下蹲的缩放差异明显 → 正是旧版「忽大忽小」的根因
    assert.ok(legacy(tallBox) < legacy(squatBox));

    // 对齐后：所有帧渲染出的身高恒等于主立绘身高（fitScale 随本帧 box 变化是预期行为）
    const renderedHeight = (box) => Math.round(box.height * resolveCutoutFitScale(box, outW, outH, pad, baseBox));
    const targetH = Math.min(baseBox.height, outH - pad);
    assert.equal(renderedHeight(baseBox), targetH);
    assert.equal(renderedHeight(tallBox), targetH, '举手帧渲染身高应与主立绘一致，不再被缩小');
    assert.equal(renderedHeight(squatBox), targetH, '下蹲帧渲染身高应与主立绘一致，不再被放大');
    // 对齐后身高落在画布可用区内
    assert.ok(targetH <= outH - pad);
    // 无效 box 自动回退历史公式
    assert.equal(resolveCutoutFitScale(tallBox, outW, outH, pad, { left: 0, top: 0, width: 0, height: 0 }), legacy(tallBox));
    assert.equal(resolveCutoutFitScale(tallBox, outW, outH, pad, null), legacy(tallBox));
  });

  it('pet_character(generate_motion_frames) generates aligned pose frames from the active character and binds + plays them', async () => {
    assert.ok(PET_AI_AUTHORING_SPEC.includes('generate_motion_frames'));

    const kv = makePetKv();
    let bundle = await loadPetBundle(kv);
    const dispatched = [];
    const genCalls = [];
    const tools = buildPetTools({
      getBundle: async () => bundle,
      commitBundle: async (next) => { bundle = next; },
      dispatchIntents: (intents) => dispatched.push(...intents),
      generateMotionPoseFrames: async (opts) => {
        genCalls.push(opts);
        const paths = Array.from({ length: opts.frameCount ?? 1 }, (_, i) => `temp:gen_${opts.motionId}_${i + 1}.png`);
        return { framePaths: paths, fps: opts.fps ?? 6, pingPong: opts.pingPong ?? true };
      },
    });
    const charTool = tools.find((t) => t.name === 'pet_character');

    const res = await charTool.run({
      action: 'generate_motion_frames',
      id: 'anime_star',
      motionId: 'walk',
      poseDesc: 'walking forward with a gentle smile',
      frameCount: 4,
      fps: 6,
      pingPong: true,
    });
    assert.ok(res.text.includes('4 帧'));
    assert.equal(genCalls.length, 1);
    assert.equal(genCalls[0].motionId, 'walk');
    assert.equal(genCalls[0].poseDesc, 'walking forward with a gentle smile');
    assert.equal(genCalls[0].character.id, 'anime_star', '必须把当前角色主立绘交给生帧函数作参考');
    const bound = bundle.characters.find((c) => c.id === 'anime_star');
    const frames = bound.atlas.layers[0].motionFrames.walk;
    assert.equal(frames.frames.length, 4);
    assert.deepEqual(frames.frames, ['temp:gen_walk_1.png', 'temp:gen_walk_2.png', 'temp:gen_walk_3.png', 'temp:gen_walk_4.png']);
    assert.equal(frames.fps, 6);
    assert.equal(frames.pingPong, true);
    assert.ok(dispatched.some((i) => i.type === 'play_motion' && i.motionId === 'walk'));

    // 缺参校验
    await assert.rejects(() => charTool.run({ action: 'generate_motion_frames', motionId: 'wave_hi' }), /poseDesc/);
    await assert.rejects(() => charTool.run({ action: 'generate_motion_frames', poseDesc: 'wave' }), /motionId/);
  });

  it('pet_character(generate_motion_frames) reports a clear error when no image model callback is configured', async () => {
    const kv = makePetKv();
    let bundle = await loadPetBundle(kv);
    const tools = buildPetTools({
      getBundle: async () => bundle,
      commitBundle: async (next) => { bundle = next; },
      dispatchIntents: () => {},
    });
    const charTool = tools.find((t) => t.name === 'pet_character');
    await assert.rejects(
      () => charTool.run({ action: 'generate_motion_frames', motionId: 'walk', poseDesc: 'walking' }),
      /未配置画图模型/,
    );
  });
});
