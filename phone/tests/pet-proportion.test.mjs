import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CHIBI_HEAD_RATIO,
  DEFAULT_LEGACY_CHIBI_HEAD_RATIO,
  DEFAULT_NORMAL_HEAD_RATIO,
  resolveAvatarCropRect,
  resolveHeadRatio,
  resolvePetLayout,
} from '../src/core/pet-proportion.ts';
import { createGridMesh, deformPetMesh } from '../src/core/pet-mesh.ts';
import { BUILTIN_PET_MOTIONS } from '../src/core/pet-behaviors.ts';
import { computeBoneWorldTransforms, createPetActorRuntime, defaultPetBounds, startActorMotion } from '../src/core/pet-engine.ts';
import { RIG_NORMAL_ANIME, RIG_WHITE_MODEL } from '../src/core/pet-rigs.ts';
import {
  DEFAULT_SEED_CHARACTERS,
  PET_SEED_ASSET_VERSION,
  buildAnimeMeshCharacter,
  buildAnimeSpriteGenPrompt,
  loadPetBundle,
} from '../src/core/pet.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

function makePetKv() {
  const m = new Map();
  return {
    async get(k) { return m.get(k); },
    async set(k, v) { m.set(k, structuredClone(v)); },
    async keys() { return [...m.keys()]; },
  };
}

describe('pet-proportion layout & v4 seed migration', () => {
  it('matches legacy 6.5-head normal and 2.5-head chibi constants exactly at both anchors (zero regression)', () => {
    const normal = resolvePetLayout({ proportion: 'normal' });
    assert.equal(normal.headRatio, DEFAULT_NORMAL_HEAD_RATIO);
    assert.equal(normal.t, 0);
    assert.equal(normal.headCut, 0.25);
    assert.equal(normal.headSpan, 0.13);
    assert.equal(normal.chestCenter, 0.34);
    assert.equal(normal.armCenter, 0.40);
    assert.equal(normal.legStart, 0.54);
    assert.equal(normal.sitLift, 12);
    assert.equal(normal.meshRows, 16);
    assert.equal(normal.faceCyFrac, 0.17);
    assert.equal(normal.faceROuterFrac, 0.19);
    assert.equal(normal.canvasWidth, 540);
    assert.equal(normal.canvasHeight, 720);
    assert.equal(normal.avatarCropSize, 240);
    assert.deepEqual(resolveAvatarCropRect(normal, 20), { left: 150, top: 14, size: 240 });

    // 旧 chibi 文档未显式存 headRatio 时必须回落 2.5 头身锚点
    assert.equal(resolveHeadRatio({ proportion: 'chibi' }), DEFAULT_LEGACY_CHIBI_HEAD_RATIO);
    const legacyChibi = resolvePetLayout({ proportion: 'chibi' });
    assert.equal(legacyChibi.headRatio, 2.5);
    assert.equal(legacyChibi.t, 1);
    assert.equal(legacyChibi.headCut, 0.54);
    assert.equal(legacyChibi.headSpan, 0.22);
    assert.equal(legacyChibi.chestCenter, 0.55);
    assert.equal(legacyChibi.armCenter, 0.60);
    assert.equal(legacyChibi.legStart, 0.72);
    assert.equal(legacyChibi.sitLift, 8);
    assert.equal(legacyChibi.meshRows, 14);
    assert.equal(legacyChibi.faceCyFrac, 0.35);
    assert.equal(legacyChibi.faceROuterFrac, 0.17);
    assert.equal(legacyChibi.canvasWidth, 512);
    assert.equal(legacyChibi.canvasHeight, 640);
    assert.equal(legacyChibi.avatarCropSize, 340);
    assert.deepEqual(resolveAvatarCropRect(legacyChibi, 20), { left: 86, top: 28, size: 340 });

    // 网格变形在两锚点处与缺省 layout 逐顶点完全一致
    const bounds = defaultPetBounds(390, 844);
    const motions = new Map(BUILTIN_PET_MOTIONS.map((m) => [m.id, m]));
    for (const [rig, layout, w, h, rows] of [
      [RIG_NORMAL_ANIME, normal, 132, 176, 16],
      [RIG_WHITE_MODEL, legacyChibi, 120, 150, 14],
    ]) {
      const actor = createPetActorRuntime('test', rig, bounds, { x: 200, y: 500 });
      actor.gazeX = 0.6;
      actor.gazeY = -0.2;
      actor.springs.hairBack = { angle: 12, vel: 10 };
      actor.timeSec = 0.9;
      startActorMotion(actor, 'sit_edge', motions.get('sit_edge'), true);
      const { transforms } = computeBoneWorldTransforms(actor, rig, motions);
      const layer = { id: 'main', url: 'x', deform: 'torso_breathe', cols: 12, rows, springStrength: 0.9 };

      const mLegacy = createGridMesh(12, rows);
      const mLayout = createGridMesh(12, rows);
      deformPetMesh(mLegacy, layer, { width: w, height: h, actor, transforms });
      deformPetMesh(mLayout, layer, { width: w, height: h, actor, transforms, layout });
      assert.deepEqual(Array.from(mLayout.positions), Array.from(mLegacy.positions));
    }
  });

  it('interpolates 3.5-head non-infantile chibi monotonically between the two anchors', () => {
    const n = resolvePetLayout({ proportion: 'normal', headRatio: 6.5 });
    const mid = resolvePetLayout({ proportion: 'chibi', headRatio: DEFAULT_CHIBI_HEAD_RATIO });
    const c = resolvePetLayout({ proportion: 'chibi', headRatio: 2.5 });

    for (const key of ['headCut', 'headSpan', 'chestCenter', 'armCenter', 'legStart', 'faceCyFrac', 'avatarCropSize']) {
      assert.ok(mid[key] > n[key] && mid[key] < c[key], `${key}=${mid[key]} 应落在 (${n[key]}, ${c[key]}) 内`);
    }
    assert.equal(mid.meshRows, 15);
    assert.equal(mid.rigId, 'white_model');
    assert.equal(mid.atlasWidth, 120);
    assert.equal(mid.atlasHeight, 150);

    const created = buildAnimeMeshCharacter({ name: '测试Q版', imageUrl: 'temp:x.png', proportion: 'chibi' });
    assert.equal(created.headRatio, 3.5);
    assert.equal(created.atlas.layers[0].rows, 15);
  });

  it('handles v3→v5 and v4→v5 migration states accurately (prunes removed bundled frames, preserves user temp: frames)', async () => {
    const v3Star = {
      id: 'anime_star',
      name: '清夏',
      rigId: 'normal_anime',
      renderMode: 'atlas_mesh',
      proportion: 'normal',
      persona: '干练清冷又不失温柔的都市风二次元少女，银紫层次长发、短款机能西装外套配百褶裙与长靴，从容利落，随时陪你高效推进每件事',
      palette: { skin: '#FFE8DC', hair: '#C4B5FD', primary: '#27273A', secondary: '#F8FAFC', accent: '#818CF8', eye: '#6366F1', blush: '#FDA4AF', outline: '#1E1B2E' },
      atlas: {
        width: 132,
        height: 176,
        avatarUrl: './pet/anime_star/avatar.png?v=3',
        layers: [{ id: 'main_body', url: './pet/anime_star/base.webp?v=3', deform: 'torso_breathe', cols: 12, rows: 16 }],
      },
      equipped: {},
      outfits: [],
      drives: { mood: 92, energy: 95, affection: 75, curiosity: 88 },
      memoryScope: 'pet.anime_star',
      createdAt: 1,
      updatedAt: 1,
    };

    // 状态 1 & 4：未改过默认立绘 + 已删除 anime_boy
    const kv1 = makePetKv();
    await kv1.set('prefs', { enabled: true, activeCharacterId: 'anime_star', scale: 1.2, seedAssetVersion: 3, deletedSeedIds: ['anime_boy'] });
    await kv1.set('characters', [v3Star]);
    const b1 = await loadPetBundle(kv1);
    const s1 = b1.characters.find((c) => c.id === 'anime_star');
    assert.equal(s1.proportion, 'chibi');
    assert.equal(s1.headRatio, 3.5);
    assert.equal(s1.rigId, 'white_model');
    assert.equal(s1.atlas.width, 120);
    assert.equal(s1.atlas.height, 150);
    assert.ok(s1.atlas.layers[0].url.includes(`?v=${PET_SEED_ASSET_VERSION}`));
    assert.equal(s1.atlas.layers[0].motionFrames, undefined);
    assert.ok(s1.persona.includes('新中式'), '未自定义人设应同步升级为新中式设定');
    assert.equal(b1.characters.some((c) => c.id === 'anime_boy'), false, '用户删除过的内置角色升级后仍保持删除');
    assert.equal(b1.prefs.scale, 1.2);

    // 状态 2：用户替换过自定义立绘 → 原样保留，不强改比例与贴图
    const kv2 = makePetKv();
    await kv2.set('prefs', { enabled: true, activeCharacterId: 'anime_star', scale: 1, seedAssetVersion: 3 });
    await kv2.set('characters', [
      {
        ...structuredClone(v3Star),
        persona: '用户自定义人设',
        atlas: {
          width: 132,
          height: 176,
          avatarUrl: 'temp:custom_av.png',
          layers: [{ id: 'main_body', url: 'temp:custom_base.png', deform: 'torso_breathe', cols: 12, rows: 16, motionFrames: { wave_hi: { frames: ['temp:my_wave.png'], fps: 4 } } }],
        },
      },
    ]);
    const b2 = await loadPetBundle(kv2);
    const s2 = b2.characters.find((c) => c.id === 'anime_star');
    assert.equal(s2.proportion, 'normal');
    assert.equal(s2.atlas.layers[0].url, 'temp:custom_base.png');
    assert.deepEqual(s2.atlas.layers[0].motionFrames.wave_hi.frames, ['temp:my_wave.png']);
    assert.equal(s2.persona, '用户自定义人设');

    // 状态 3：v3 正常比例绑过旧姿态帧 → 升级到 chibi 后丢弃不兼容帧
    const kv3 = makePetKv();
    await kv3.set('prefs', { enabled: true, activeCharacterId: 'anime_star', scale: 1, seedAssetVersion: 3 });
    const v3WithFrames = structuredClone(v3Star);
    v3WithFrames.atlas.layers[0].motionFrames = { wave_hi: { frames: ['temp:old_normal_wave.png'], fps: 5 } };
    await kv3.set('characters', [v3WithFrames]);
    const b3 = await loadPetBundle(kv3);
    const s3 = b3.characters.find((c) => c.id === 'anime_star');
    assert.equal(s3.proportion, 'chibi');
    assert.equal(s3.atlas.layers[0].motionFrames, undefined);

    // 状态 5：v4(11.6.0) 升级到 v5 → 剔除已从主包移除的 ./pet/anime_star/*.webp，保留用户自导的 temp: 动作包帧
    const kv4 = makePetKv();
    await kv4.set('prefs', { enabled: true, activeCharacterId: 'anime_star', scale: 1, seedAssetVersion: 4 });
    const v4Star = structuredClone(DEFAULT_SEED_CHARACTERS[0]);
    v4Star.atlas.layers[0].url = './pet/anime_star/base.webp?v=4';
    v4Star.atlas.layers[0].motionFrames = {
      walk: { frames: ['./pet/anime_star/walk_1.webp?v=4', './pet/anime_star/walk_2.webp?v=4'], fps: 7 },
      wave_hi: { frames: ['temp:user_pack_wave_1.webp', 'temp:user_pack_wave_2.webp'], fps: 8, pingPong: true },
    };
    await kv4.set('characters', [v4Star]);
    const b4 = await loadPetBundle(kv4);
    const s4 = b4.characters.find((c) => c.id === 'anime_star');
    assert.equal(s4.atlas.layers[0].motionFrames?.walk, undefined, '已移除的内置动作帧路径必须被自动清理，避免 404');
    assert.deepEqual(s4.atlas.layers[0].motionFrames?.wave_hi?.frames, ['temp:user_pack_wave_1.webp', 'temp:user_pack_wave_2.webp']);
    assert.equal(s4.atlas.layers[0].motionFrames?.wave_hi?.pingPong, true);
  });

  it('ships lean 4-piece v5 static assets on disk (base/blink/happy/avatar) without bundled motion frames', () => {
    for (const id of ['anime_star', 'anime_boy']) {
      const seed = DEFAULT_SEED_CHARACTERS.find((c) => c.id === id);
      assert.ok(seed, `missing seed ${id}`);
      const layer = seed.atlas.layers[0];
      assert.equal(layer.motionFrames, undefined, `${id} 主包不应内置动作帧`);
      const urls = [
        seed.atlas.avatarUrl,
        layer.url,
        ...Object.values(layer.variants ?? {}),
      ];
      for (const u of urls) {
        assert.ok(u.endsWith(`?v=${PET_SEED_ASSET_VERSION}`), `资源 URL 必须带 ?v=${PET_SEED_ASSET_VERSION}: ${u}`);
        const rel = u.split('?')[0].replace(/^\.\//, '');
        const full = path.join(PUBLIC_DIR, rel);
        assert.ok(fs.existsSync(full), `缺失静态资源文件：${full}`);
        assert.ok(fs.statSync(full).size > 1024, `静态资源异常过小：${full}`);
      }
      const onDisk = fs.readdirSync(path.join(PUBLIC_DIR, 'pet', id)).sort();
      assert.deepEqual(onDisk, ['avatar.png', 'base.webp', 'blink.webp', 'happy.webp']);
    }

    const p = buildAnimeSpriteGenPrompt('new-Chinese jacket', 'female', 'chibi');
    assert.ok(p.includes('NOT child') && p.includes('NOT loli') && p.includes('NO floating objects'));
  });
});
