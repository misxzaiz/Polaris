# phone 默认主题改为「暖沙阅读 · 浅色」

> 状态：已实施（2026-12-19）。范围：`phone/`（纯手机端），不涉及 desktop / lite。

## 目标

- 出厂外观（新安装、从未存过设置）= 主题 `sand`（暖沙阅读）+ 明暗 `light`（浅色）：纸感护眼，且不随系统深色变暗。
- 老用户已保存的外观选择原样保留，不迁移。
- 新老用户冷启动都不闪错主题。

## 需求理解

原话「默认主题改为“暖沙阅读”-“线色”」。外观设置只有两个维度：主题（极光靛 / 曜石极简 / 暖沙阅读 / 翡翠森林）与明暗模式（自动 / 浅色 / 深色）；不存在「线色」，按形近字「浅色」理解。

## 所有者

- 默认值单源：`phone/src/core/settings.ts` 的 `DEFAULT_APPEARANCE`。
- 首屏预置 `phone/public/boot-theme.js` 是唯一复制默认值的地方，由测试与 `DEFAULT_APPEARANCE` 对账。

## 改动与依据

1. `DEFAULT_APPEARANCE`：`aurora / system` → `sand / light`。`normalizeSettings` 只在未存或存了非法值时回落默认，老用户不受影响。
2. `controller.ts` store 初始 `settings` 由 `normalizeSettings(null)` 改为 `loadSettings(LOCAL_KV)`。根因：启动画面到 `init` 完成之间用的是这份初始值，若为纯默认，默认主题一旦与用户保存的不同，每次冷启动都会先闪默认主题再跳回。`init` 仍按注入的 kv 重读，语义不变。
3. `index.html` 头部同步加载 `public/boot-theme.js`，样式生效前按 localStorage 打上 `data-theme` / `data-scheme`。根因：默认明暗是「强制浅色」而首屏无主题属性时跟随系统，深色系统手机会先深后浅闪一下。必须是外置文件：APK 外壳 `LocalServer` 的 CSP 为 `script-src 'self'`，内联脚本会被拦；带 `?v=` 是因为外壳对非入口文件 `immutable` 长缓存。
4. `styles.css` 强制浅色块补齐 `--accent / --danger / --ok / --warn` 及 soft 变体。根因：这些 token 只在文件头的 `@media (prefers-color-scheme: dark)` 里切深色，不受 `data-scheme` 约束，系统深色 + 手动浅色时残留深色值，放到浅色纸面上对比度不足。主题自带的强调色在后面声明，同特异性后者胜出，不受影响。
5. `theme-color` meta 改为暖沙页面底色 `#f6f2ea`。

## 边界（不做）

- 不迁移老用户；要换主题需在「设置 → 界面外观」里手动选。
- 不改 Android 原生 `window_bg`（`#F4F5F9`，与暖沙底色肉眼几乎无差）。
- 不处理「强制深色 + 系统浅色」的对称缺口（极光靛强调色对比度略低），与本次无关。

## 验收

- `phone/tests/v13-craft.test.mjs`：默认外观为 `sand / light`；boot 脚本在无存储、坏存储、非法值时回落默认，有合法存储时按存储；入口页确实外链了它；控制器初始状态等于已存外观；强制浅色块含全部语义色 token。
- 新档案 + 系统深色模拟：首屏即暖沙浅色，`--danger` 等为浅色值。
- 已存 `aurora / dark` 的档案：首屏属性与启动完成后一致。
