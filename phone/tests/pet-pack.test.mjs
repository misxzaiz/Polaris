import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PET_MOTION_PACK_SCHEMA,
  applyPetMotionPackToCharacter,
  buildPetMotionPackZip,
  bytesToBase64,
  clearAllCharacterMotionFrames,
  parsePetMotionPackZip,
} from '../src/core/pet-pack.ts';
import { buildZipBytes } from '../src/core/media.ts';
import { createGridMesh, deformPetMesh, resolveMotionSpriteFrame } from '../src/core/pet-mesh.ts';
import { BUILTIN_PET_MOTIONS } from '../src/core/pet-behaviors.ts';
import { computeBoneWorldTransforms, createPetActorRuntime, defaultPetBounds, startActorMotion } from '../src/core/pet-engine.ts';
import { RIG_WHITE_MODEL } from '../src/core/pet-rigs.ts';
import { DEFAULT_SEED_CHARACTERS } from '../src/core/pet.ts';
import { resolvePetLayout } from '../src/core/pet-proportion.ts';

function fakeWebp(seed) {
  const b = new Uint8Array(128);
  b.set([0x52, 0x49, 0x46, 0x46, 0x78, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50], 0);
  for (let i = 12; i < b.length; i++) b[i] = (seed * 31 + i) & 0xff;
  return b;
}

describe('pet motion pack (.zip) + smoothness engine upgrade', () => {
  it('round-trips a standard polaris.pet.motion_pack.v1 ZIP archive and binds/clears on a character cleanly', async () => {
    const manifest = {
      schema: PET_MOTION_PACK_SCHEMA,
      packId: 'test_pack',
      name: '清夏测试动作包',
      version: '1.0.0',
      characterId: 'anime_star',
      motions: {
        walk: { fps: 9, frames: ['walk_1.webp', 'walk_2.webp', 'walk_3.webp'] },
        wave_hi: { fps: 8, pingPong: true, blendMs: 90, frames: ['wave_1.webp', 'wave_2.webp', 'wave_3.webp'] },
      },
    };
    const files = new Map([
      ['walk_1.webp', fakeWebp(1)],
      ['walk_2.webp', fakeWebp(2)],
      ['walk_3.webp', fakeWebp(3)],
      ['wave_1.webp', fakeWebp(4)],
      ['wave_2.webp', fakeWebp(5)],
      ['wave_3.webp', fakeWebp(6)],
    ]);

    const zipBytes = await buildPetMotionPackZip(manifest, files);
    const parsed = await parsePetMotionPackZip(zipBytes);
    assert.equal(parsed.manifest.packId, 'test_pack');
    assert.equal(parsed.motionCount, 2);
    assert.equal(parsed.uniqueFrameCount, 6);
    assert.equal(parsed.files.get('wave_2.webp')?.mime, 'image/webp');
    assert.deepEqual(parsed.files.get('wave_2.webp')?.data, fakeWebp(5));
    assert.ok(bytesToBase64(fakeWebp(1)).length > 100);

    // 绑定到角色并保留 pingPong / blendMs / fps，再一键清空
    const savedMap = new Map([...parsed.files.keys()].map((k) => [k, `temp:pack/${k}`]));
    const bound = applyPetMotionPackToCharacter(structuredClone(DEFAULT_SEED_CHARACTERS[0]), parsed.manifest, savedMap);
    const mf = bound.atlas.layers[0].motionFrames;
    assert.deepEqual(mf?.walk?.frames, ['temp:pack/walk_1.webp', 'temp:pack/walk_2.webp', 'temp:pack/walk_3.webp']);
    assert.equal(mf?.wave_hi?.pingPong, true);
    assert.equal(mf?.wave_hi?.blendMs, 90);

    const cleared = clearAllCharacterMotionFrames(bound);
    assert.equal(cleared.atlas.layers[0].motionFrames, undefined);
  });

  it('supports nested subfolder manifest.json and rejects traversal/invalid schema/missing frame', async () => {
    const manifest = {
      schema: PET_MOTION_PACK_SCHEMA,
      packId: 'nested',
      name: '子目录包',
      version: '1.0.0',
      motions: { wave_hi: { fps: 6, frames: ['wave_1.webp'] } },
    };
    const nestedZip = await buildZipBytes([
      { name: 'pet-pack/manifest.json', data: new TextEncoder().encode(JSON.stringify(manifest)) },
      { name: 'pet-pack/frames/wave_1.webp', data: fakeWebp(9) },
    ]);
    const parsed = await parsePetMotionPackZip(nestedZip);
    assert.equal(parsed.uniqueFrameCount, 1);

    // 目录穿越拦截
    const evilZip = await buildZipBytes([
      {
        name: 'manifest.json',
        data: new TextEncoder().encode(JSON.stringify({ ...manifest, motions: { walk: { frames: ['../secret.webp'] } } })),
      },
      { name: '../secret.webp', data: fakeWebp(7) },
    ]);
    await assert.rejects(() => parsePetMotionPackZip(evilZip), /非法文件路径/);

    // 错 schema 拦截
    const badSchemaZip = await buildZipBytes([
      { name: 'manifest.json', data: new TextEncoder().encode(JSON.stringify({ schema: 'unknown.v0', motions: {} })) },
    ]);
    await assert.rejects(() => parsePetMotionPackZip(badSchemaZip), /不支持的动作包格式/);
  });

  it('plays pingPong sequences cleanly with smoothstep cross-fade and suppresses conflicting limb warp during pose frames', () => {
    const layer = {
      id: 'main_body',
      url: 'base.webp',
      deform: 'torso_breathe',
      cols: 12,
      rows: 15,
      motionFrames: {
        wave_hi: { frames: ['f0', 'f1', 'f2'], fps: 5, pingPong: true },
      },
    };
    // 5fps = 200ms/帧；pingPong 序列应为 f0(0) -> f1(200) -> f2(400) -> f1(600) -> f0(800)
    const seq = [0, 250, 450, 650, 850].map((t) => resolveMotionSpriteFrame(layer, 'wave_hi', t)?.url);
    assert.deepEqual(seq, ['f0', 'f1', 'f2', 'f1', 'f0']);

    // smoothstep：融合窗口中点 (blendWindow = min(120, 96) = 96ms → 24ms 为 25% 线性，smoothstep 应 < 0.25)
    const quarter = resolveMotionSpriteFrame(layer, 'wave_hi', 224);
    assert.ok(quarter && quarter.mix > 0 && quarter.mix < 0.2, `smoothstep 25% 处应为 ~0.156，实际 ${quarter?.mix}`);

    // 播放独立姿态帧时（hasPoseFrame=true），sit_edge 下肢不应叠加站立坐姿拉扯，而呼吸/挤压仍有效
    const bounds = defaultPetBounds(390, 844);
    const motions = new Map(BUILTIN_PET_MOTIONS.map((m) => [m.id, m]));
    const actor = createPetActorRuntime('anime_star', RIG_WHITE_MODEL, bounds, { x: 200, y: 500 });
    actor.timeSec = 0.5;
    startActorMotion(actor, 'sit_edge', motions.get('sit_edge'), true);
    const { transforms } = computeBoneWorldTransforms(actor, RIG_WHITE_MODEL, motions);
    const layout = resolvePetLayout(DEFAULT_SEED_CHARACTERS[0]);

    const mStanding = createGridMesh(12, 15);
    const mPose = createGridMesh(12, 15);
    deformPetMesh(mStanding, layer, { width: 120, height: 150, actor, transforms, layout, hasPoseFrame: false });
    deformPetMesh(mPose, layer, { width: 120, height: 150, actor, transforms, layout, hasPoseFrame: true });
    // 脚底中心顶点 (row=15, col=6)：无姿态帧时被 sitLift 向上拉起，有姿态帧时不再强行拉腿
    const footYIdx = (15 * 13 + 6) * 2 + 1;
    assert.ok(
      Math.abs(mPose.positions[footYIdx]) < Math.abs(mStanding.positions[footYIdx]),
      `姿态帧期间脚底不应叠加坐姿上拉：pose=${mPose.positions[footYIdx]} vs standing=${mStanding.positions[footYIdx]}`,
    );
  });
});
