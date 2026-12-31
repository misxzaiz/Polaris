#!/usr/bin/env bash
# =============================================================================
# 校验 Polaris Phone 发布 APK（3E 双包分发：light / full 逐包校验）。
#
# 用法：bash verify-release-apk.sh <light|full> <release目录> <package.json路径> [tag版本]
#   light → 产物 polaris-phone-<版本>.apk，期望 targetSdk 35，不含 arm64-v8a 工具箱
#   full  → 产物 polaris-phone-<版本>-full.apk，期望 targetSdk 28（Android 10 起必须，
#           否则不能执行数据目录里的程序），必须包含 arm64-v8a（内置工具箱）
#
# 校验项（每个变体独立跑一遍）：
#   1. 产物存在；
#   2. 签名指纹 = EXPECTED_CERT_SHA256 环境变量（固定 debug.keystore，两包必须同签名，
#      否则互相无法覆盖安装）；
#   3. versionName = package.json 版本；若给了 tag 版本（refs/tags/phone-v*）也须一致；
#   4. versionCode 与 build.gradle 中的一致；
#   5. aapt2 badging 的 targetSdkVersion 符合变体预期（variant 差异真实存在的证据）；
#   6. native-code ABI 符合变体预期（full 必须含 arm64-v8a，light 不含 native-code）。
#
# 运行环境：GitHub Actions ubuntu（依赖 apksigner.jar / aapt2 / java / node），仅读产物，不联网。
# 离线自检：tests/phone-update-manifest.test.mjs 会解析本脚本内容，校验双变体参数不漂移。
# =============================================================================
set -euo pipefail

VARIANT="${1:?usage: verify-release-apk.sh <light|full> <release_dir> <package_json> [tag_version]}"
RELEASE_DIR="${2:?missing release dir}"
PKG_JSON="${3:?missing package.json path}"
TAG_VERSION="${4:-}"

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
GRADLE_FILE="$REPO_ROOT/phone/android/app/build.gradle"

case "$VARIANT" in
  light)
    EXPECTED_TARGET_SDK=35
    EXPECTED_ABI_PATTERN="^native-code: none$"
    EXPECTED_ABI_DESC="无 native-code（不含内置工具箱）"
    ;;
  full)
    EXPECTED_TARGET_SDK=28
    EXPECTED_ABI_PATTERN="arm64-v8a"
    EXPECTED_ABI_DESC="arm64-v8a（内置工具箱随包）"
    ;;
  *)
    echo "FAIL: 未知 variant：$VARIANT（可选 light / full）" >&2
    exit 2
    ;;
esac

# node 的 require 只认 Windows 盘符路径，Git Bash 传 /d/… 形式会挂；双端统一
VERSION="$(node -p "require(require('path').resolve('$PKG_JSON')).version")"
# 注意：set -e 下 `$([ a = b ] && cmd)` 形式的命令替换在条件为假时返回非零，
# 会把整行赋值的退出码变成 1 而终止脚本（light 变体必挂）。改用 if 显式拼接。
APK="$RELEASE_DIR/polaris-phone-${VERSION}.apk"
if [ "$VARIANT" = full ]; then APK="$RELEASE_DIR/polaris-phone-${VERSION}-full.apk"; fi

echo "=== 校验 ${VARIANT} APK ==="
test -f "$APK" || { echo "FAIL: 未找到产物 $APK"; ls -la "$RELEASE_DIR" || true; exit 1; }
echo "APK: $APK ($(stat -c '%s' "$APK") bytes)"

APKSIGNER="${ANDROID_HOME}/build-tools/35.0.0/lib/apksigner.jar"
AAPT2="${ANDROID_HOME}/build-tools/35.0.0/aapt2"

# --- 1. 签名指纹（与固定 keystore 一致，双包同签名才能互相覆盖安装）---
CERT_OUT="$(java -jar "$APKSIGNER" verify --print-certs "$APK")"
echo "=== APK certificate ==="
printf '%s\n' "$CERT_OUT"

ACTUAL_FP="$(printf '%s\n' "$CERT_OUT" \
  | awk '/Signer #1 certificate SHA-256 digest/ && !done { sub(/.*digest:[[:space:]]*/, ""); gsub(/[ \r\n]/, ""); print tolower($0); done=1 }')"
echo "expected sha256: ${EXPECTED_CERT_SHA256:-<unset>}"
echo "actual   sha256: ${ACTUAL_FP:-<empty>}"
if [ -z "${EXPECTED_CERT_SHA256:-}" ]; then
  echo "FAIL: 缺少 EXPECTED_CERT_SHA256 环境变量"
  exit 1
fi
if [ -z "$ACTUAL_FP" ] || [ "$ACTUAL_FP" != "$EXPECTED_CERT_SHA256" ]; then
  echo "FAIL: $VARIANT APK 签名指纹与固定 keystore 不一致，将无法覆盖安装"
  exit 1
fi
echo "PASS: $VARIANT APK 签名指纹与固定 keystore 一致"

# --- 2. versionName / versionCode / targetSdk / ABI（aapt2 badging）---
BADGING_ALL="$("$AAPT2" dump badging "$APK")"
BADGING="$(printf '%s\n' "$BADGING_ALL" | awk '/^package:/ && !done { print; done=1 }')"
echo "=== APK package ==="
echo "$BADGING"

ACTUAL_VN="$(printf '%s\n' "$BADGING" | sed -n "s/.*versionName='\([^']*\)'.*/\1/p")"
if [ "$ACTUAL_VN" != "$VERSION" ]; then
  echo "FAIL: $VARIANT build.gradle versionName (${ACTUAL_VN:-<empty>}) 与 package.json ($VERSION) 不一致"
  exit 1
fi
if [ -n "$TAG_VERSION" ] && [ "$TAG_VERSION" != "$VERSION" ]; then
  echo "FAIL: tag 版本 ($TAG_VERSION) 与 package.json ($VERSION) 不一致"
  exit 1
fi

ACTUAL_VC="$(printf '%s\n' "$BADGING" | sed -n "s/.*versionCode='\([0-9]*\)'.*/\1/p")"
GRADLE_VC="$(sed -n "s/.*versionCode \([0-9][0-9]*\).*/\1/p" "$GRADLE_FILE" | head -1)"
if [ -z "$ACTUAL_VC" ] || [ "$ACTUAL_VC" != "$GRADLE_VC" ]; then
  echo "FAIL: $VARIANT APK versionCode (${ACTUAL_VC:-<empty>}) 与 build.gradle ($GRADLE_VC) 不一致"
  exit 1
fi

# aapt2 badging 输出的字段名是 targetSdkVersion:'35'（不是 sdkVersion），别与 minSdkVersion 行混淆
ACTUAL_SDK="$(printf '%s\n' "$BADGING_ALL" | sed -n "s/^targetSdkVersion:'\(.*\)'.*/\1/p" | head -1)"
if [ "$ACTUAL_SDK" != "$EXPECTED_TARGET_SDK" ]; then
  echo "FAIL: $VARIANT targetSdk=$ACTUAL_SDK，期望 $EXPECTED_TARGET_SDK（完整版必须 28：Android 10 起 targetSdk ≥ 29 不能执行数据目录程序）"
  exit 1
fi

# 变体差异的真实证据在 assets/toolbox/（工具箱不在 lib/，badging 不报 native-code）。
# grep 无匹配时返回 1，set -e/pipefail 下会借命令替换把整行赋值变成致命错误（light 必挂），须兜底。
TOOLBOX_LINE="$(unzip -l "$APK" 'assets/toolbox/*' 2>/dev/null | grep -E 'arm64-v8a\.zip|toolbox\.json' | awk '{print $4}' | tr '\n' ' ' || true)"
if [ "$VARIANT" = full ]; then
  printf '%s\n' "$TOOLBOX_LINE" | grep -Eq "$EXPECTED_ABI_PATTERN" || {
    echo "FAIL: full 包缺少内置工具箱（期望 $EXPECTED_ABI_DESC，实际 assets：$TOOLBOX_LINE）"
    exit 1
  }
else
  [ -z "$TOOLBOX_LINE" ] || { echo "FAIL: light 包不应携带工具箱（实际 assets：$TOOLBOX_LINE）"; exit 1; }
fi

echo "PASS: $VARIANT APK versionName=$ACTUAL_VN versionCode=$ACTUAL_VC targetSdk=$ACTUAL_SDK toolbox=${TOOLBOX_LINE:-none}"
