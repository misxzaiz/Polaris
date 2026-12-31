/**
 * 校验 Polaris Phone 更新清单的 CLI 门禁（3E 双清单：phone-update.json / phone-update-full.json）。
 *
 * 用法：node scripts/verify-update-manifest.mjs <manifest.json> [more.json ...]
 *          [--expect-version <v>] [--expect-version-code <n>] [--expect-tag <tag>] [--apk <path>]
 *
 * 校验规则在 scripts/lib/verify-update-manifest-core.mjs（与 AppUpdateActions.validateManifest
 * 的原生校验同源，一处规则、双端对齐）；本文件只做参数解析、输出与退出码。
 * 只读清单与产物，不联网；tests/phone-update-manifest.test.mjs 用合成清单离线覆盖各分支。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateManifest } from './lib/verify-update-manifest-core.mjs';

const argv = process.argv.slice(2);

function argValue(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

const EXPECT_VERSION = argValue('--expect-version');
const EXPECT_VERSION_CODE = argValue('--expect-version-code');
const EXPECT_TAG = argValue('--expect-tag');
const APK_PATH = argValue('--apk');

// 位置参数即清单路径（跳过 flag 及其值）
const flagWithValues = new Set(['--expect-version', '--expect-version-code', '--expect-tag', '--apk']);
const paths = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) {
    if (flagWithValues.has(argv[i])) i++;
    continue;
  }
  paths.push(argv[i]);
}

if (!paths.length) {
  console.error(
    '用法: node scripts/verify-update-manifest.mjs <manifest.json> [...] '
      + '[--expect-version v] [--expect-version-code n] [--expect-tag phone-vX.Y.Z] [--apk <path>]',
  );
  process.exit(2);
}

const expect = {
  version: EXPECT_VERSION,
  versionCode: EXPECT_VERSION_CODE,
  tag: EXPECT_TAG,
  apkPath: APK_PATH ? resolve(APK_PATH) : null,
};

let failed = false;
for (const file of paths) {
  const abs = resolve(file);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (e) {
    console.error(`FAIL ${file}: 无法解析 JSON：${e.message}`);
    failed = true;
    continue;
  }
  const errors = [];
  const ok = validateManifest(parsed, abs, (m) => errors.push(m), expect);
  if (ok) {
    console.log(
      `PASS ${file} (variant=${parsed.variant} version=${parsed.version} `
        + `versionCode=${parsed.versionCode} sha256=${parsed.sha256} size=${parsed.size})`,
    );
  } else {
    for (const e of errors) console.error(`FAIL ${e}`);
    failed = true;
  }
}

if (failed) process.exit(1);
console.log('PASS: 全部更新清单校验通过');
