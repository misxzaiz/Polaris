# Phone 应用内更新方案

## 目标

Phone 支持从 GitHub Release 检查并安装同签名 APK。更新只由用户在「设置 → 关于」触发，不注册为 AI 工具；Android 的系统确认安装是平台硬约束，不做静默自装。

## 所有者与数据

- 意图来源：用户点击「检查更新」。
- 更新元数据：GitHub Release 的 `phone-update.json`，由发布流生成并上传。
- 下载与校验：Android 原生层是唯一写入路径，文件落在私有 cache `update/`。
- 版本事实：`PackageInfo.longVersionCode` 是唯一比较依据；`versionName` 只展示。

## 接口

原生动作：

- `app.update.status`：返回当前 `versionCode/versionName/variant/canInstallPackages`。
- `app.update.check`：读取 `https://github.com/misxzaiz/Polaris/releases/latest/download/phone-update.json`，仅接受 HTTPS，校验 `schema=1`、variant、`versionCode > 当前`、64 位 hex SHA-256。
- `app.update.run`：下载 APK、校验 SHA-256、通过 `FileProvider` 拉起系统安装器。下载进度经 `app-update` 事件广播。

`phone-update.json` 字段：`schema`、`version`、`versionCode`、`variant(light|full)`、`apkUrl`、`sha256`、`size`、`notes`。

## 验收

1. `phone-update.json` 中 `versionCode` 递增且 SHA-256 与 APK 一致；
2. 未开启未知来源时返回明确错误，用户可去系统设置后重试；
3. 下载中断/哈希不符/取消安装均保留旧 App 与本地数据；
4. 同签名覆盖安装后 WebView 缓存自动清理；
5. `npm run typecheck`、`npm test`、`npm run apk` 通过。
