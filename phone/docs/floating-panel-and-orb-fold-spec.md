# Polaris Phone：默认悬浮可折叠球交互面板 + 内置浏览器悬浮球折叠 + 演播室能力融合规格

> 日期：2026-12-25  
> 范围：`phone/` Web 前端 + Android 原生壳（`BrowserEngine.java`）

## 一、目标与约束

1. **折叠一律悬浮球（Orb），严禁整行横条**：交互面板与内置轻浏览器折叠时均为 `46px` / `46dp` 可拖拽贴边圆形悬浮球，顶部占位 `reserveTop = 0`，底层 iframe / WebView 完整保活不卸载。
2. **交互面板为默认主角（`interactivePanelMode = 'floating'`）**：默认悬浮于对话区上方（支持标题栏拖拽与右下角缩放），完整承载学习主题包、盲区追踪、4 套高仿真原语与双向遥测。
3. **演播室能力解耦与双向无损互切**：工作台交互面板提供清晰「打开演播室」入口；悬浮面板 ↔ 演播室 ↔ 消息流内嵌卡片三态无损切换，不丢失画布进度与遥测。

## 二、多悬浮球错位与物理规范

统一复用 `src/core/floating-orbs.ts` 的 `clampPos`、`snapPos`、`nearEdge`、`CLICK_SLOP`：
- 安全区：顶让 `58px`，底让 `118px`，左右留 `8px`，距边缘 `≤56px` 自动贴边吸附，静止 2.5s 轻缩进 `35%`。
- 默认右侧错位 Y 锚点：
  - 交互面板折叠球：`36%`
  - 内置轻浏览器折叠球：`52%`
  - 语音朗读球（`VoiceFlowOrb`）：`68%`

## 三、核心状态与所有权

- **悬浮交互面板状态**（唯一写者：`AppController`）：
  `floatingPanel: FloatingPanelState | null`（`panelId: 'floating:stage'`，含 `open / collapsed / title / html / templateId / initialData / appId / packId / unitId / badgeText / badgeTone`）。
- **活跃画布路由**：`study_control` 与 `polaris:study-{report,poke,rewind}` 支持 `'study:stage'` 与 `'floating:stage'` 双目标；当悬浮仿真面板开启或存在绑定主题包时，即使 `studyActive === false` 也注入主题包与画布遥测上下文。
- **内置轻浏览器折叠态**：
  - Web 端：`BrowserPanel.tsx` 的 `isCollapsed` 渲染 46px 圆形悬浮球（隐藏 `.pp-webb-stage` 保活）；
  - Android 端：`BrowserEngine.java` 的 `"collapsed"` 隐藏 `shell`、显示 `46dp` 圆形 `collapsedOrb`、调用 `emitLayoutReserve(0)`，活跃 `WebView` 留在 `1280×800` `offscreenHost`。

## 四、验收标准

1. `cd phone && npm run typecheck` 零错误。
2. `cd phone && npm test` 全量通过（含悬浮交互面板状态机、互切保活、非演播室主题包注入、浏览器悬浮球折叠断言）。
3. `cd phone && node dev/e2e-study-sim.mjs` 真浏览器 390×844 验证：工作台主题包导入 → 默认悬浮打开仿真 → 压测 → 折叠为 46px 圆形球（非整行横条）→ 还原后状态保活 → 互切演播室 → Web 轻浏览器折叠为 46px 圆形球，0 运行时错误。
4. `cd phone && npm run apk` 编译 `BrowserEngine.java` 并成功产出 APK。
