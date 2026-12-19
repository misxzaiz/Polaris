#!/usr/bin/env bash
# =============================================================================
# 生成精简 Release Notes（Monorepo 四条发布链共用，Markdown 输出到 stdout）
#
# 用法：bash scripts/release-notes.sh <desktop|lite|phone> [tag]
#   tag 缺省取 $GITHUB_REF_NAME；非 tag 触发（workflow_dispatch）或找不到
#   上一版 tag 时，退化为「该产品最近提交」口径（不输出统计数字）。
#
# 设计约束（v11.3.0 的教训：逐条罗列全量提交把说明撑到 42KB，下载区要拉很久）：
#   1. 正文只留「产品简介 + 下载/安装指引 + 一行变更概览」，展开前一屏可见；
#   2. 提交记录折叠进 <details>，feat / fix 优先，数量有上限；
#   3. 只统计、只罗列改动本产品子目录的提交，不夹带其他端的历史。
#
# 运行环境：ubuntu / macos / Windows Git Bash 均可（macos 自带 bash 3.2，
#          故不使用 mapfile / 关联数组等 4.x 特性），仅依赖 git / grep / sed / awk。
# 注意：GitHub Actions 默认用 `bash -e -o pipefail` 执行——零匹配的 grep、
#       被 head 提前关闭的管道都会返回非零，因此命令替换一律带 `|| true`。
# =============================================================================
set -euo pipefail

PRODUCT="${1:-}"
TAG="${2:-${GITHUB_REF_NAME:-}}"

case "$PRODUCT" in
  desktop)
    TAG_PREFIX="v"
    # 严格 semver：排除 v0.4.5-plite.1 / archive/* / backup/* 这类同仓异系 tag
    TAG_RE='^v[0-9]+\.[0-9]+\.[0-9]+$'
    PATHS="desktop/ polaris-mobile/"
    MAX_ITEMS=20
    VERSION_FILE="desktop/package.json"
    SUBTREE_ROOT=""
    ;;
  lite)
    TAG_PREFIX="lite-v"
    TAG_RE='^lite-v[0-9]+\.[0-9]+\.[0-9]+'
    PATHS="lite/"
    MAX_ITEMS=15
    VERSION_FILE="lite/package.json"
    SUBTREE_ROOT="lite"
    ;;
  phone)
    TAG_PREFIX="phone-v"
    TAG_RE='^phone-v[0-9]+\.[0-9]+\.[0-9]+'
    PATHS="phone/"
    MAX_ITEMS=15
    VERSION_FILE="phone/package.json"
    SUBTREE_ROOT="phone"
    ;;
  *)
    echo "usage: $0 <desktop|lite|phone> [tag]" >&2
    exit 2
    ;;
esac

REPO_URL="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-misxzaiz/Polaris}"
REV="${TAG:-HEAD}"

# ---- 版本号 ------------------------------------------------------------------
VERSION="${TAG#"$TAG_PREFIX"}"
IS_TAG=false
case "$TAG" in
  "${TAG_PREFIX}"[0-9]*) IS_TAG=true ;;
esac
if [ "$IS_TAG" = false ]; then
  # 非 tag 触发：回退到各端 package.json 的版本号
  VERSION="$(node -p "require('./${VERSION_FILE}').version")"
  REV="HEAD"
fi

# ---- 上一版 tag（同系 tag 中创建时间最近的一个）------------------------------
PREV_TAG=""
if [ "$IS_TAG" = true ]; then
  PREV_TAG="$(git tag --sort=-creatordate \
    | grep -E "$TAG_RE" | grep -v "^${TAG}\$" | head -n 1 || true)"
fi

# ---- 提交采集 ----------------------------------------------------------------
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

collect() {
  # PATHS 需要按空格拆成多个 pathspec，故意不加引号
  # shellcheck disable=SC2086
  git log --no-merges --format='%h %s' "$@" -- $PATHS
}

SCOPE=""
if [ -n "$PREV_TAG" ]; then
  collect "${PREV_TAG}..${TAG}" > "$WORK/commits.txt" || true
  SCOPE="自 \`${PREV_TAG}\` 起"
fi
if [ ! -s "$WORK/commits.txt" ]; then
  # 没有（可用的）上一版 tag：退化为「并入 Monorepo 前后的最近提交」口径
  SCOPE=""
  collect -n 100 "$REV" > "$WORK/commits.txt" || true
  if [ -n "$SUBTREE_ROOT" ]; then
    # 经 git subtree 并入的子项目：并入前的历史里路径不带目录前缀，按 pathspec
    # 过滤看不到，需先定位「并入提交」，再沿其第二父提交回溯子项目自身的历史
    SUBTREE_MERGE="$(git log --merges --format='%H' "$REV" -- "$SUBTREE_ROOT" \
      | tail -n 1 || true)"
    if [ -n "$SUBTREE_MERGE" ]; then
      git log --no-merges --format='%h %s' -n 100 "${SUBTREE_MERGE}^2" \
        >> "$WORK/commits.txt" || true
    fi
  fi
fi

# ---- 分类：按 conventional commit 前缀 ----------------------------------------
FEAT_RE='^[0-9a-f]+[[:space:]]+feat(\([^)]*\))?:'
FIX_RE='^[0-9a-f]+[[:space:]]+fix(\([^)]*\))?:'
grep -E "$FEAT_RE" "$WORK/commits.txt" > "$WORK/feat.txt" || true
grep -E "$FIX_RE" "$WORK/commits.txt" > "$WORK/fix.txt" || true
grep -Ev "$FEAT_RE|$FIX_RE" "$WORK/commits.txt" > "$WORK/other.txt" || true

count_lines() {
  grep -c '' "$1" || true
}
N_TOTAL="$(count_lines "$WORK/commits.txt")"
N_FEAT="$(count_lines "$WORK/feat.txt")"
N_FIX="$(count_lines "$WORK/fix.txt")"
N_OTHER="$(count_lines "$WORK/other.txt")"

# NR 跨文件累计：等价于三段拼接后取前 MAX_ITEMS 行，且不会触发 SIGPIPE
awk -v max="$MAX_ITEMS" 'NR <= max { print }' \
  "$WORK/feat.txt" "$WORK/fix.txt" "$WORK/other.txt" > "$WORK/top.txt"

# ---- 输出正文 ----------------------------------------------------------------
{
  case "$PRODUCT" in
    desktop)
      cat <<DESKTOP_EOF
## Polaris Desktop v${VERSION}

全功能桌面工作台：多引擎 CLI、多会话网格、编辑器、Git、终端、内置浏览器与 MCP 工具链，自带 \`0.0.0.0\` + Token 远程 Web 访问，并附无 GUI 独立 Web 服务与 Android 伴生端。文档见 [desktop/README.md](${REPO_URL}/blob/main/desktop/README.md)。

**下载指引**（\`.sig\` 与 \`latest.json\` 仅供桌面端自动更新校验，手动安装无需下载）

- Windows：\`polaris_${VERSION}_x64-setup.exe\`（推荐）或 \`polaris_${VERSION}_x64_en-US.msi\`
- Linux：\`polaris_${VERSION}_amd64.AppImage\` / \`polaris_${VERSION}_amd64.deb\` / \`polaris-${VERSION}-*.rpm\`
- 独立 Web 服务（无 GUI）：\`polaris-web-${VERSION}-{win-x64.zip, linux-x86_64.tar.gz, macos-arm64.tar.gz}\`
- Android 伴生端：\`polaris-mobile-${VERSION}.apk\`
DESKTOP_EOF
      ;;
    lite)
      cat <<LITE_EOF
## Polaris Lite v${VERSION}

零业务微核轻量 Web 工作台：核心零业务、一切皆插件（UI + Server 双入口），无需 Rust / 桌面壳，手机与电脑浏览器即开即用，适合轻量化自托管。文档见 [lite/README.md](${REPO_URL}/blob/main/lite/README.md)。

**快速启动**：解压 \`polaris-lite-${VERSION}-portable.tar.gz\`，执行 \`npm ci --omit=dev && npm start\`（默认端口 9825，可用环境变量 \`PORT\` 修改）。
LITE_EOF
      ;;
    phone)
      cat <<PHONE_EOF
## Polaris Phone v${VERSION}

本地优先独立 Android AI 助手与工作台：约 1 MB 纯 Java 原生壳，无需电脑与自建后端，直连 OpenAI / Anthropic 协议，内置 13 个离线工作台面板与 Phone Use 手机自动化。文档见 [phone/README.md](${REPO_URL}/blob/main/phone/README.md)。

**安装**：下载 \`polaris-phone-${VERSION}.apk\` 直接安装即可；电脑伴生服务为可选能力。
PHONE_EOF
      ;;
  esac

  if [ -n "$SCOPE" ]; then
    echo
    echo "**变更概览**（${SCOPE}共 ${N_TOTAL} 个提交）：新增 ${N_FEAT} · 修复 ${N_FIX} · 其他 ${N_OTHER}"
    SUMMARY="展开提交记录（新增 / 修复优先，最多 ${MAX_ITEMS} 条）"
  else
    SUMMARY="展开最近提交记录（新增 / 修复优先，最多 ${MAX_ITEMS} 条）"
  fi
  echo
  echo '<details>'
  echo "<summary>${SUMMARY}</summary>"
  echo
  if [ -s "$WORK/top.txt" ]; then
    # hash 套代码格式；行内 @账号 改全角，避免提交标题误 @ 到无关用户
    sed -E \
      -e 's/^([0-9a-f]+)[[:space:]]+/- `\1` /' \
      -e 's/(^|[^A-Za-z0-9])@([A-Za-z0-9])/\1＠\2/g' \
      "$WORK/top.txt"
  else
    echo '- 暂无可展示的提交记录'
  fi
  echo
  echo '</details>'
}
