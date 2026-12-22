#!/usr/bin/env node
/**
 * make-portable.mjs —— 生成「免安装便携包」。
 *
 * 背景：polaris-lite 运行时只需要 Node ≥20 + 极少外部依赖：
 *   - 服务端（server/*.mjs + 全部插件 server.mjs）只用 Node 内置模块；
 *   - 根依赖运行时只用 undici（AI 中继）。
 * 因此无需在新机器上 clone / npm install / build——把「dist + server + plugins(server 半边)
 * + undici」打进一个目录即可直接 `node server/prod-server.mjs` 运行。
 *
 * 打包内容：
 *   dist/                                 前端 + 插件 UI 产物 + grants（整体拷，防版本错位）
 *   server/                               宿主服务端 8 个 .mjs
 *   plugins/server-registry.mjs           服务端插件清单
 *   plugins/relay-hosts.json              上游白名单（upstream-policy 读取）
 *   plugins/<id>/server.mjs 等            各插件 server 半边（按依赖闭包收集）
 *   node_modules/undici                   根运行时依赖（裁剪 docs/types）
 *   package.json / package-lock.json      供 createRequire 解析 undici
 *   start.cmd / start.sh / README.md      启动脚本与说明
 *   plite-<ver>-release.apk               手机端（存在则附带）
 *
 * 用法：
 *   node scripts/make-portable.mjs                # 打包到 polaris-lite-portable/
 *   node scripts/make-portable.mjs --out D:/tmp/p # 指定输出目录
 *   node scripts/make-portable.mjs --zip          # 额外生成同名 zip（需系统 zip/PowerShell）
 */
import {
  cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : true;
};

const outDir = resolve(String(opt('out', 'polaris-lite-portable')));
const wantZip = args.includes('--zip');

// ── 前置校验：必须先 build（dist 是运行形态）────────────────────────────
if (!existsSync(join(repoRoot, 'dist', 'index.html'))) {
  console.error('[portable] 缺少 dist/index.html —— 请先 npm run build 再打包');
  process.exit(1);
}
if (!existsSync(join(repoRoot, 'node_modules', 'undici', 'package.json'))) {
  console.error('[portable] 缺少 node_modules/undici —— 请先 npm install');
  process.exit(1);
}
// ── 输出目录准备 ─────────────────────────────────────────────────────────
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const copied = [];
function cp(src, destRel) {
  const dest = join(outDir, destRel);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true });
  copied.push(destRel);
}

// ── 1. dist 整体拷（含 grants.json + plugins 产物，保证版本一致）──────────
cp(join(repoRoot, 'dist'), 'dist');

// ── 2. server 宿主（8 个 .mjs，纯内置模块）───────────────────────────────
cp(join(repoRoot, 'server'), 'server');

// ── 3. plugins：registry + enabled 清单 + relay-hosts + 各插件 server 半边（依赖闭包）───
cp(join(repoRoot, 'plugins', 'server-registry.mjs'), 'plugins/server-registry.mjs');
// server-registry 顶层 import './plugin-list.mjs'（enabled 单一来源）；漏拷会启动即 ERR_MODULE_NOT_FOUND
cp(join(repoRoot, 'plugins', 'plugin-list.mjs'), 'plugins/plugin-list.mjs');
cp(join(repoRoot, 'plugins', 'relay-hosts.json'), 'plugins/relay-hosts.json');
// agent-runner 运行时直接 import ../shared/*.ts（Node ≥22.18 默认类型擦除）——
// 这些 .ts 必须随包，否则服务端起不来
cp(join(repoRoot, 'plugins', 'shared'), 'plugins/shared');

// 服务端会消费到的非模块伴生文件（json/文本等；.mjs/.cjs 由下面按目录自动收）
const SERVER_EXTRA = {};

// server-registry.mjs 里的 id 清单（避免手工维护两份）
const registrySrc = readFileSync(join(repoRoot, 'plugins', 'server-registry.mjs'), 'utf8');
const ids = [...registrySrc.matchAll(/id:\s*'([^']+)'/g)].map((m) => m[1]);
for (const id of ids) {
  const dir = join(repoRoot, 'plugins', id);
  if (!existsSync(dir)) throw new Error(`server-registry 引用的插件目录不存在：${id}`);
  // 插件目录顶层的 .mjs/.cjs 全收：服务端 sibling import 无法静态穷举，
  // 逐个登记曾连续漏掉 tool-adapters / bgm / core-constants（启动即 ERR_MODULE_NOT_FOUND）。
  const siblings = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && /\.(mjs|cjs)$/.test(e.name))
    .map((e) => e.name);
  for (const f of new Set(['server.mjs', ...siblings, ...(SERVER_EXTRA[id] ?? [])])) {
    if (existsSync(join(dir, f))) cp(join(dir, f), `plugins/${id}/${f}`);
  }
  // server 半边 import './lib/core.mjs'（video-player / study-buddy 实证）：lib/ 目录
  // 的 .mjs/.cjs 整目录收（漏收 = 便携包启动即 MODULE_NOT_FOUND，2026-12-22 桌面档烟测）。
  const libDir = join(dir, 'lib');
  if (existsSync(libDir)) {
    for (const f of readdirSync(libDir)) {
      if (/\.(mjs|cjs)$/.test(f)) cp(join(libDir, f), `plugins/${id}/lib/${f}`);
    }
  }
}

// ── 3b. 跨插件引用依赖（server 半边运行时 require/import ../<id>/xxx，但该插件未在
//        server-registry 登记——例如 agent-runner require('../pocket-ledger/ledger-core.cjs')）。
//        只收被引用的插件目录顶层 .cjs/.mjs（纯 server 侧），不拖 UI/ts/node_modules。
//        漏收的表现是包启动即 MODULE_NOT_FOUND。
const DEP_IDS = new Set();
for (const id of ids) {
  const srcDir = join(repoRoot, 'plugins', id);
  if (!existsSync(srcDir)) continue;
  for (const f of readdirSync(srcDir)) {
    if (!/\.(mjs|cjs)$/.test(f)) continue;
    const src = readFileSync(join(srcDir, f), 'utf8');
    for (const m of src.matchAll(/\.\.\/([A-Za-z0-9_-]+)\//g)) {
      const dep = m[1];
      if (dep !== id) DEP_IDS.add(dep); // 跨插件引用（../shared 等也被捕获，但 shared 已单独收，幂等跳过）
    }
  }
}
for (const dep of DEP_IDS) {
  if (dep === 'shared') continue; // 上面已整体复制
  const dir = join(repoRoot, 'plugins', dep);
  if (!existsSync(dir)) continue; // 可能是相对路径片段，非插件目录
  const files = readdirSync(dir)
    .filter((e) => /\.(cjs|mjs)$/.test(e))
    .filter((e) => existsSync(join(dir, e)));
  for (const f of files) cp(join(dir, f), `plugins/${dep}/${f}`);
  console.log(`[portable] 跨插件依赖收包：${dep} (${files.length} 个 .cjs/.mjs)`);
}

// ── 4'. 根运行时依赖 undici（必需）
// server/relay-core.mjs 顶层 import 'undici'，必须带上，
// 否则包里起服务直接 ERR_MODULE_NOT_FOUND（2026-11-26 实测发现并修正）。
cp(join(repoRoot, 'node_modules', 'undici'), 'node_modules/undici');
for (const p of ['docs', 'types', 'scripts']) {
  rmSync(join(outDir, 'node_modules/undici', p), { recursive: true, force: true });
}
cp(join(repoRoot, 'package.json'), 'package.json');
cp(join(repoRoot, 'package-lock.json'), 'package-lock.json');

// ── 4'''a. monorepo 共享包（@polaris/ai-core / chat-ui / map-engine …）。
// server 半边与插件 lib 以相对路径 import ../../packages/<pkg>/src/*.mjs
// （例：provider-store.mjs → ai-core/provider-keys；html-preview → chat-ui/templates；
//  locate-map → map-engine/geo）。漏收的表现 = 便携包启动即 ERR_MODULE_NOT_FOUND
// 指向仓库根 packages/（2026-12-22 桌面档烟测实证）。共享包是纯源码（.mjs + .d.mts
// + package.json），按被引用的子树整目录收，不做文件级闭包（包内相对 import 不可穷举）。
const PACKAGES_USED = new Set();
for (const srcFiles of [readdirSync(join(repoRoot, 'server')).filter((f) => f.endsWith('.mjs')).map((f) => join(repoRoot, 'server', f))]) {
  for (const f of srcFiles) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\.\.\/\.\.\/packages\/([A-Za-z0-9_-]+)\//g)) PACKAGES_USED.add(m[1]);
  }
}
// server 半边与插件顶层/一级 lib 里再扫一遍（../.. 数量随嵌套层级变化，用通配捕获）
const scanRoots = [
  join(repoRoot, 'plugins'),
  join(repoRoot, 'server'),
];
for (const root of scanRoots) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const candidates = entry.isFile() ? [join(root, entry.name)] : [];
    if (entry.isDirectory()) {
      // 插件目录与 lib/ 子目录各扫一层（locate-map/lib 在两级）
      for (const sub of readdirSync(join(root, entry.name), { withFileTypes: true })) {
        if (sub.isFile() && /\.(mjs|cjs)$/.test(sub.name)) candidates.push(join(root, entry.name, sub.name));
        if (sub.isDirectory() && sub.name === 'lib') {
          for (const f of readdirSync(join(root, entry.name, sub.name))) {
            if (/\.(mjs|cjs)$/.test(f)) candidates.push(join(root, entry.name, sub.name, f));
          }
        }
      }
    }
    for (const f of candidates) {
      if (!/\.(mjs|cjs)$/.test(f)) continue;
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/(?:\.\.\/)+packages\/([A-Za-z0-9_-]+)\//g)) PACKAGES_USED.add(m[1]);
    }
  }
}
for (const pkg of PACKAGES_USED) {
  // packages 在 monorepo 仓库根（lite 的上一级），不在 lite 内——
  // server/provider-store.mjs 的 ../../packages/ 即从 lite/server 出发指向仓库根。
  const src = join(repoRoot, '..', 'packages', pkg);
  if (!existsSync(src)) throw new Error(`引用的共享包不存在：packages/${pkg}（仓库根 = ${join(repoRoot, '..')}）`);
  cp(src, `packages/${pkg}`);
  console.log(`[portable] 共享包收包：packages/${pkg}`);
}

// 路径深度修正：源码里 ../../packages/…（lite/server → 仓库根 packages）在包内
// 变成 ../packages/…（portable/server → portable/packages）。同理插件侧
// ../../../packages → ../../packages。只改写实际收包文件的 import 语句，
// 逐份替换并保留原语义（../../… 每深一层就多去掉一个 ../）。
function rewritePackagesImports(fileAbs) {
  let src = readFileSync(fileAbs, 'utf8');
  const before = src;
  // 匹配 (from ')(../..)(/packages/…) 形态，逐层收敛到包内正确相对深度
  src = src.replace(/(\.\.\/)+packages\//g, (m) => {
    const ups = m.match(/\.\.\//g).length;
    return '../'.repeat(ups - 1) + 'packages/';
  });
  if (src !== before) writeFileSync(fileAbs, src, 'utf8');
}
for (const f of readdirSync(join(outDir, 'server')).filter((x) => x.endsWith('.mjs'))) {
  rewritePackagesImports(join(outDir, 'server', f));
}
for (const entry of readdirSync(join(outDir, 'plugins'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const top = readdirSync(join(outDir, 'plugins', entry.name), { withFileTypes: true });
  for (const f of top.filter((x) => x.isFile() && /\.(mjs|cjs)$/.test(x.name))) {
    rewritePackagesImports(join(outDir, 'plugins', entry.name, f.name));
  }
  for (const d of top.filter((x) => x.isDirectory())) {
    for (const f of readdirSync(join(outDir, 'plugins', entry.name, d.name))) {
      if (/\.(mjs|cjs)$/.test(f)) rewritePackagesImports(join(outDir, 'plugins', entry.name, d.name, f));
    }
  }
}

// ── 4''. 便携包自更新 worker（R4）：只带这一个脚本，不拖整个 scripts/
// 依赖仅 node 内置模块，可独立拷；随包才能让 /api/deploy/run 在便携包上找到它。
cp(join(repoRoot, 'scripts', 'portable-updater-worker.mjs'), 'scripts/portable-updater-worker.mjs');

// ── 5. 启动脚本 + README ────────────────────────────────────────────────
const ver = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version;
writeFileSync(join(outDir, 'start.cmd'), `@echo off
rem polaris-lite portable v${ver} —— 一键启动（需 Node.js ≥22.13）
rem 自更新循环：退出码 75 = 服务端文件已更新，自动重新拉起跑在新代码上。
setlocal
cd /d "%~dp0"
if not defined PORT set PORT=9825
if not defined PLITE_UPDATER set PLITE_UPDATER=1
echo [polaris-lite] http://127.0.0.1:%PORT%  (data: %cd%\\.polaris-lite)
:loop
node server/prod-server.mjs
if "%ERRORLEVEL%"=="75" (
  echo [polaris-lite] 更新完成，重新拉起…
  goto loop
)
pause
`);
writeFileSync(join(outDir, 'start.sh'), `#!/usr/bin/env bash
# polaris-lite portable v${ver} —— 一键启动（需 Node.js ≥22.13）
# 自更新循环：退出码 75 = 服务端文件已更新，自动重新拉起跑在新代码上。
cd "$(dirname "$0")"
export PORT="\${PORT:-9825}"
export PLITE_UPDATER="\${PLITE_UPDATER:-1}"
echo "[polaris-lite] http://127.0.0.1:$PORT  (data: $PWD/.polaris-lite)"
while :; do
  node server/prod-server.mjs
  code=$?
  if [ "$code" = "75" ]; then
    echo "[polaris-lite] 更新完成，重新拉起…"
    continue
  fi
  break
done
`);
writeFileSync(join(outDir, 'README.md'), `# polaris-lite 便携包 v${ver}

免安装运行包：无需拉代码、无需 npm install、无需构建。只需要 **Node.js ≥22.13**（node:sqlite 免 flag 下限）。

## 启动

- Windows：双击 \`start.cmd\`（或命令行 \`node server/prod-server.mjs\`）
- Linux/macOS：\`bash start.sh\`

启动后浏览器打开 http://127.0.0.1:9825 ，**首次登录的账号即注册为 owner**（无需单独注册步骤，密码 ≥4 位）。

## 常用环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| PORT | 9825 | 监听端口 |
| PLITE_DATA_DIR | .polaris-lite | 数据目录（账号/会话/供应商密钥） |
| PLITE_UPSTREAM_STRICT | 未设 | =1 恢复上游白名单防线 |
| PLITE_COOKIE_SECURE | 未设 | =1 走 HTTPS 反代时开启 |

## 说明

- 数据（含会话、供应商 API key）全部落在本目录 \`.polaris-lite/\`，随目录走、删目录即清空；
- 局域网访问：防火墙放行 PORT 后，其他设备访问 \`http://<本机IP>:PORT\`；
- 升级：重新生成便携包整体替换（不要只覆盖部分文件，grants/插件必须成套）。
`);

// ── 6. APK（存在则附带）─────────────────────────────────────────────────
const apk = join(repoRoot, `plite-${ver}-release.apk`);
if (existsSync(apk)) cp(apk, `plite-${ver}-release.apk`);

// ── 6b. 随包 Node 运行时（桌面档；--with-node 或 env 指定）──────────────
// lite/desktop 壳在打包形态用 portable/runtime/node.exe 拉起宿主（不依赖用户装 Node）。
// 幂等：runtime/node.exe 已存在则跳过（rmSync 重建 outDir 会连带删掉，故每次重建后需重放）。
const wantNode = args.includes('--with-node') || process.env.PLITE_PORTABLE_NODE === '1';
const nodeExe = join(outDir, 'runtime', 'node.exe');
if (wantNode) {
  mkdirSync(join(outDir, 'runtime'), { recursive: true });
  if (process.env.PLITE_NODE_EXE) {
    cpSync(resolve(process.env.PLITE_NODE_EXE), nodeExe);
    console.log('[portable] Node 运行时：复制本地（PLITE_NODE_EXE）');
  } else if (existsSync(nodeExe)) {
    console.log('[portable] Node 运行时：已存在，跳过');
  } else {
    // 钉版本：与本仓 engines (>=22.13) 对齐的 LTS；升级须同步 lite/package.json engines。
    const NODE_VERSION = '22.22.0';
    execFileSync('curl', ['-fL', '-o', nodeExe, `https://nodejs.org/dist/v${NODE_VERSION}/win-x64/node.exe`], { stdio: 'inherit' });
    console.log(`[portable] Node 运行时：已下载 v${NODE_VERSION} (win-x64)`);
  }
}

// ── 体积统计 ────────────────────────────────────────────────────────────
function dirSize(p) {
  let n = 0;
  for (const f of readdirSync(p, { withFileTypes: true })) {
    const fp = join(p, f.name);
    n += f.isDirectory() ? dirSize(fp) : statSync(fp).size;
  }
  return n;
}
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)}MB`;
console.log(`[portable] 输出目录 ${outDir}`);
console.log(`[portable] 共 ${copied.length} 项，总大小 ${mb(dirSize(outDir))}`);

// ── 可选 zip ────────────────────────────────────────────────────────────
if (wantZip) {
  const zipPath = `${outDir}.zip`;
  rmSync(zipPath, { force: true });
  try {
    execFileSync('powershell', ['-NoProfile', '-Command',
      `Compress-Archive -Path '${outDir}\\*' -DestinationPath '${zipPath}' -Force`], { stdio: 'inherit' });
    console.log(`[portable] zip: ${zipPath}（${mb(statSync(zipPath).size)}）`);
  } catch (e) {
    console.error(`[portable] zip 失败（可手动压缩目录）: ${e.message}`);
  }
}
console.log('[portable] 完成。新机器：装 Node ≥22.13 → 解压 → 运行 start.cmd / start.sh');
