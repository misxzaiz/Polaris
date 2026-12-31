/**
 * 更新清单校验的核心规则（3E 双清单：phone-update.json / phone-update-full.json）。
 *
 * 与 AppUpdateActions.validateManifest 的原生校验同源（3E 纪律：一处规则、双端对齐，
 * 本文件改动须同步 android/.../AppUpdateActions.java 与 tests/phone-update-manifest.test.mjs）：
 *   1. schema === 1；
 *   2. variant ∈ {light, full}，且与清单文件名约定一致（*-full.json → full，否则 light）；
 *   3. versionCode 为正整数；
 *   4. sha256 为 64 位十六进制；
 *   5. size 为正数且不超过 64 MB（MAX_APK_BYTES，与原生常量一致）；
 *   6. apkUrl 必须是 https、指向本仓 Release 域名（github.com）；
 *   7. apkUrl 产物名带变体后缀（full → *-full.apk；light 不得指向 -full.apk）；
 *   8. （可选）磁盘 APK 的实际 sha256 / size 与清单一致。
 *
 * 纯函数、只读输入，不联网；CLI 入口见 scripts/verify-update-manifest.mjs。
 */
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';

export const MAX_APK_BYTES = 64 * 1024 * 1024;
export const RELEASE_HOST = 'github.com';
export const APK_NAME_RE = /^polaris-phone-\d+(\.\d+){2}(-full)?\.apk$/;

/** 变体与文件名约定：*-full.json 是 full 清单，其余（phone-update.json）是 light 清单。 */
export function variantForFile(file) {
  return basename(file).endsWith('-full.json') ? 'full' : 'light';
}

/**
 * 校验单个清单对象。error(message) 收集失败项（由调用方决定输出/退出码）。
 * 返回 true 表示通过。expect 可选：{ version, versionCode, tag, apkPath } 用于发布链一致性断言。
 */
export function validateManifest(manifest, file, error, expect = {}) {
  const expectedVariant = variantForFile(file);
  let ok = true;
  const fail = (message) => {
    ok = false;
    error(`${file}: ${message}`);
  };

  if (manifest == null || typeof manifest !== 'object') {
    fail('清单必须是 JSON 对象');
    return false;
  }

  if (manifest.schema !== 1) fail(`schema 必须为 1，实际 ${JSON.stringify(manifest.schema)}`);
  if (manifest.variant !== expectedVariant) {
    fail(`variant 必须为 ${expectedVariant}（按文件名约定），实际 ${JSON.stringify(manifest.variant)}`);
  }
  if (!(Number.isInteger(manifest.versionCode) && manifest.versionCode > 0)) {
    fail(`versionCode 必须为正整数，实际 ${JSON.stringify(manifest.versionCode)}`);
  }
  if (!/^[0-9a-fA-F]{64}$/.test(String(manifest.sha256 ?? ''))) {
    fail(`sha256 必须为 64 位十六进制，实际 ${JSON.stringify(manifest.sha256)}`);
  }
  const size = manifest.size;
  if (!(Number.isFinite(size) && size > 0 && size <= MAX_APK_BYTES)) {
    fail(`size 必须为 (0, ${MAX_APK_BYTES}]，实际 ${JSON.stringify(size)}`);
  }

  let url;
  try {
    url = new URL(String(manifest.apkUrl ?? ''));
  } catch {
    fail(`apkUrl 不是合法 URL：${JSON.stringify(manifest.apkUrl)}`);
    return ok;
  }
  if (url.protocol !== 'https:') fail(`apkUrl 必须为 HTTPS，实际 ${url.protocol}`);
  if (url.hostname !== RELEASE_HOST) fail(`apkUrl 必须指向 ${RELEASE_HOST}，实际 ${url.hostname}`);
  const apkName = decodeURIComponent(url.pathname.split('/').pop() ?? '');
  if (!APK_NAME_RE.test(apkName)) fail(`apkUrl 产物名不符合约定：${apkName}`);
  if (manifest.variant === 'full' && !/-full\.apk$/.test(apkName)) {
    fail(`full 清单的 apkUrl 必须指向 -full.apk，实际 ${apkName}`);
  }
  if (manifest.variant === 'light' && /-full\.apk$/.test(apkName)) {
    fail(`light 清单的 apkUrl 不得指向 -full.apk，实际 ${apkName}`);
  }

  if (expect.version != null && manifest.version !== expect.version) {
    fail(`version 应为 ${expect.version}，实际 ${JSON.stringify(manifest.version)}`);
  }
  if (expect.versionCode != null && manifest.versionCode !== Number(expect.versionCode)) {
    fail(`versionCode 应为 ${expect.versionCode}，实际 ${manifest.versionCode}`);
  }
  if (expect.tag != null && !String(manifest.apkUrl).includes(`/releases/download/${expect.tag}/`)) {
    fail(`apkUrl 应指向 tag ${expect.tag}，实际 ${manifest.apkUrl}`);
  }

  if (expect.apkPath) {
    if (!existsSync(expect.apkPath)) {
      fail(`待校验 APK 不存在：${expect.apkPath}`);
    } else {
      const raw = readFileSync(expect.apkPath);
      const actualSha = createHash('sha256').update(raw).digest('hex');
      if (actualSha !== String(manifest.sha256).toLowerCase()) {
        fail(`sha256 与 APK 不一致（清单 ${manifest.sha256}，实际 ${actualSha}）`);
      }
      if (raw.length !== manifest.size) {
        fail(`size 与 APK 不一致（清单 ${manifest.size}，实际 ${raw.length}）`);
      }
    }
  }

  return ok;
}
