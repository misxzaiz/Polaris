#!/usr/bin/env node
/* eslint-disable no-console -- 构建脚手架脚本，过程日志走 stdout（AGENTS §六：协议数据流除外） */
/**
 * Polaris Lite 桌面壳打包前构建（tauri build 的 beforeBuildCommand 调用）。
 *
 * 产物布局（tauri.conf.json resources：../../polaris-lite-portable/ → portable/）：
 *   lite/polaris-lite-portable/     完整 Lite 便携宿主（make-portable 产物）
 *     ├─ dist/ server/ plugins/(server 半边) node_modules/undici …
 *     └─ runtime/node.exe           随包 Node 运行时（壳 node_executable() 定位点）
 *
 * 与 polaris-mobile/build-dist.mjs 的差异：那边拷前端 dist 快照进包；这边不进包——
 * 前端由本机宿主在运行时经 HTTP 提供（WebView 加载 http://127.0.0.1:<port>），
 * 壳自己的 ui/index.html（向导/等待页）由 frontendDist 直接内嵌。
 *
 * 流程：
 *   1. lite 仓根执行 `npm run build`（typecheck + check:plugins + vite build + sw/manifest）；
 *   2. `node scripts/make-portable.mjs --out <abs>/polaris-lite-portable`；
 *   3. 下载/复制钉版本的 win-x64 node.exe 到 portable/runtime/（已存在则跳过；
 *      PLITE_NODE_EXE 指向本地 node 可执行文件时直接复制，离线构建用）。
 */
import { execSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const liteRoot = resolve(__dirname, ".."); // lite/desktop → lite/
const portableDir = resolve(liteRoot, "polaris-lite-portable");

console.log(`[lite-desktop] lite 仓根: ${liteRoot}`);
console.log(`[lite-desktop] 便携包: ${portableDir}`);

// 1. 构建 Lite（最新源码 → dist + plugins 产物 + registry）
console.log("[lite-desktop] 在 lite/ 执行 npm run build ...");
execSync("npm run build", { cwd: liteRoot, stdio: "inherit" });

// 2. 生成便携宿主（--out 显式绝对路径：make-portable 的 outDir 相对其 cwd 解析；
//    --with-node = 随包 Node 运行时，壳打包形态用 portable/runtime/node.exe 拉起宿主）
console.log("[lite-desktop] 生成便携宿主（含 Node 运行时）...");
execSync(
  `node scripts/make-portable.mjs --out "${portableDir}" --with-node`,
  { cwd: liteRoot, stdio: "inherit" },
);

console.log("[lite-desktop] 构建完成：tauri build 将把 polaris-lite-portable/ 作为 resources 打入安装包");
