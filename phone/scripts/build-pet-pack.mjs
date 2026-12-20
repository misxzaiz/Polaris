// 桌宠标准 .zip 动作包打包与校验工具（零第三方依赖，直接复用 src/core/pet-pack.ts）
// 用法：node --experimental-strip-types scripts/build-pet-pack.mjs <源目录(含manifest.json与帧图)> <输出.zip>
import fs from 'node:fs';
import path from 'node:path';
import {
  PET_MOTION_PACK_SCHEMA,
  buildPetMotionPackZip,
  parsePetMotionPackZip,
} from '../src/core/pet-pack.ts';

const [, , srcDirArg, outZipArg] = process.argv;
if (!srcDirArg || !outZipArg) {
  console.error('用法：node --experimental-strip-types scripts/build-pet-pack.mjs <源目录> <输出.zip>');
  process.exit(2);
}

const srcDir = path.resolve(srcDirArg);
const outZip = path.resolve(outZipArg);
const manifestPath = path.join(srcDir, 'manifest.json');
if (!fs.existsSync(manifestPath)) {
  console.error(`找不到 manifest.json：${manifestPath}`);
  process.exit(2);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (manifest.schema !== PET_MOTION_PACK_SCHEMA) {
  console.error(`manifest.schema 必须为 ${PET_MOTION_PACK_SCHEMA}，实际：${manifest.schema}`);
  process.exit(2);
}

const files = new Map();
for (const [motionId, def] of Object.entries(manifest.motions || {})) {
  for (const rel of def?.frames || []) {
    if (files.has(rel)) continue;
    const direct = path.join(srcDir, rel);
    const inFrames = path.join(srcDir, 'frames', rel);
    const hit = fs.existsSync(direct) ? direct : fs.existsSync(inFrames) ? inFrames : null;
    if (!hit) {
      console.error(`动作 ${motionId} 引用的帧图不存在：${rel}`);
      process.exit(1);
    }
    const buf = fs.readFileSync(hit);
    files.set(rel, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  }
}

const zipBytes = await buildPetMotionPackZip(manifest, files);
fs.mkdirSync(path.dirname(outZip), { recursive: true });
fs.writeFileSync(outZip, zipBytes);

const verified = await parsePetMotionPackZip(zipBytes);
console.log(
  `打包并校验通过：${outZip} (${(zipBytes.length / 1024).toFixed(1)} KB, ${verified.motionCount} 动作, ${verified.uniqueFrameCount} 独立帧)`,
);
