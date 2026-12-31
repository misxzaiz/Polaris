# Phone 应用内更新方案

## 目标

Phone 支持从 GitHub Release 检查并安装同签名 APK。更新只由用户在「设置 → 关于」触发，不注册为 AI 工具；Android 的系统确认安装是平台硬约束，不做静默自装。

**双包分发（3E）**：同一 tag 同时发布轻量版（`polaris-phone-<版本>.apk`）与完整版（`polaris-phone-<版本>-full.apk`），各自带一份更新清单：`phone-update.json`（light，字段与旧版装机完全兼容）与 `phone-update-full.json`（full）。App 按 variant 各取所需，**禁止静默跨类型安装**。

## 所有者与数据

- 意图来源：用户点击「检查更新」。
- 更新元数据：GitHub Release 的 `phone-update.json`（light）/ `phone-update-full.json`（full），由发布流生成并上传。
- 下载与校验：Android 原生层是唯一写入路径，文件落在私有 cache `update/`。
- 版本事实：`PackageInfo.longVersionCode` 是唯一比较依据；`versionName` 只展示。
- 发行版事实：`R.bool.phone_full`（构建时由 Gradle `-PphoneFull` 注入）是 variant 的唯一判定来源，原生壳与网页共用。

## 接口

原生动作：

- `app.update.status`：返回当前 `versionCode/versionName/variant/canInstallPackages`。
- `app.update.check`：按 variant 读取 `https://github.com/misxzaiz/Polaris/releases/latest/download/phone-update.json`（light）或 `.../phone-update-full.json`（full），仅接受 HTTPS，校验 `schema=1`、variant 与本机一致、`versionCode > 当前`、64 位 hex SHA-256。
- `app.update.run`：下载 APK、校验 SHA-256、通过 `FileProvider` 拉起系统安装器。下载进度经 `app-update` 事件广播。
- `app.update.open_settings`：跳转系统「未知来源应用」设置。

**跨类型处理（不静默跨类型）**：check 读到 variant 不匹配的清单（`VariantMismatchException`）或本类型清单不存在（HTTP 404，`ManifestNotFoundException`，如旧 full 装机、full 清单尚未发布）时，返回 `unavailable` + 一次性手工升级说明（含 Release 页地址 `https://github.com/misxzaiz/Polaris/releases/latest`），明说应用内不支持跨类型自动更新；不会把对方类型的 APK 推给用户。run 路径继续由 `validateManifest` 硬性拒绝跨类型清单。

`phone-update.json` / `phone-update-full.json` 字段：`schema`、`version`、`versionCode`、`variant(light|full)`、`apkUrl`、`sha256`、`size`、`notes`。full 清单的 `apkUrl` 必须指向 `-full.apk` 产物，light 清单不得指向 `-full.apk`。

## 发布流（.github/workflows/release-phone.yml）

1. 同一 tag 触发：`npm run apk -- --online`（light）+ `npm run apk:full -- --online`（full，含内置工具箱）。
2. 逐包校验（`phone/scripts/verify-release-apk.sh <light|full>`，两变体共用同一脚本，仅 targetSdk / ABI 预期不同）：
   - 签名指纹 = 固定 debug.keystore（`EXPECTED_CERT_SHA256`，双包必须同签名才能互相覆盖安装）；
   - `versionName` = package.json = tag 版本；`versionCode` = build.gradle 声明值；
   - `targetSdk`：light=35、full=28（Android 10 起 targetSdk ≥ 29 不能执行数据目录里的程序，完整版必须停在 28）；
   - ABI：full 必须含 `arm64-v8a`（内置工具箱），light 必须无 `native-code`。
3. 生成双清单（`write_manifest` light/full）并上传 Release；上传前必过 `phone/scripts/verify-update-manifest.mjs` 门禁。

## 离线校验（不发布、不联网、不跑 Gradle）

- `phone/scripts/lib/verify-update-manifest-core.mjs`：清单校验规则的单一来源（与 `AppUpdateActions.validateManifest` 同源对齐）：schema=1、variant 与文件名约定（`*-full.json`→full）、versionCode 正整数、sha256 64 位 hex、size ∈ (0, 64MB]、apkUrl HTTPS + `github.com` + 产物名变体后缀、可选实文件 sha256/size 一致。
- `phone/scripts/verify-update-manifest.mjs`：CLI 门禁，CI「Verify update manifests」步骤调用，支持 `--expect-version/--expect-version-code/--expect-tag/--apk`。
- `phone/tests/phone-update-manifest.test.mjs`（`npm test` 内跑）：上述规则的逐分支用例 + AppUpdateActions / 发布工作流 / verify-release-apk.sh 的源码守门断言（防止校验规则被无意识删改）。

## 验收

1. 双清单 `versionCode` 一致且递增，各自 SHA-256 / size 与对应 APK 一致；
2. 未开启未知来源时返回明确错误，用户可去系统设置后重试；
3. 下载中断/哈希不符/取消安装均保留旧 App 与本地数据；
4. 同签名覆盖安装后 WebView 缓存自动清理；
5. light 装机只读 `phone-update.json`，full 装机只读 `phone-update-full.json`；跨类型清单与 404 均给出手工升级说明，不发生静默跨类型安装；
6. `npm run typecheck`、`npm test`（含 `tests/phone-update-manifest.test.mjs`）、`npm run apk`、`npm run apk:full` 通过；真机另测 full 的 targetSdk 28 安装限制。
