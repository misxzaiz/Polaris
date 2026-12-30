# Phone Landscape Workspace Split

## Goal
Landscape phone uses a real left/right workspace: AI chat stays on the left, any dockable tool or settings section stays on the right. Portrait behavior remains a single full-screen column.

## Owners
- `phone/src/app/ChatScreen.tsx` owns the chat main pane and workspace container.
- `phone/src/app/FloatingWorkspaceHost.tsx` owns panel tabs and right-pane chrome.
- `phone/src/app/controller.ts` owns workspace mode, ratio, tabs, and settings navigation.

## Behavior
- Landscape detection: viewport width exceeds height.
- Landscape + `workspaceMode === right` + open panel: flex row; chat is `workspace.left`, panel is `workspace.right`.
- Portrait + right mode: no squeeze; panel remains a movable/floating surface and closing it returns to normal chat.
- Ratio remains 0.30–0.70 and the splitter resizes only the two panes.
- Panel tabs are keep-alive: close/collapse the host preserves tab instances.
- Tool actions (`workspace.open`) and floating action menu actions use the workspace in landscape instead of replacing the chat screen.

## 浏览器归属与操作密度（12.8.2 后）
- 根因：旧工作区只管外框，Android 原生浮层和 Web fixed iframe 仍按屏幕定位。修复需改 Phone 宿主与原生桥，插件无法调整 Activity 覆盖层。
- 在手机、平板边聊天边浏览时，工作台选工具直接开横屏页签；页签、更多、收起常驻，切换窗口形态、全屏和关闭页签收进更多。浏览器常驻地址和高频导航；竖屏不挤聊天。延用 Phone 主题、图标、触摸与读屏标签，不叠加第二套窗口按钮。
- Controller 负责前台浏览器归属，工作区只有一个稳定挂载点。用户/AI 打开 → 浏览器页签 → Web 内容原位显示；Android `browser.open(workspace:true)` → `browser.viewport` 按内容区相对宿主 WebView 的矩形布局同一原生 WebView。折叠、切签、弹层、关闭工作区 → 隐藏，不销毁；恢复、旋转、调整比例 → 重测。明确关闭浏览器页签才退出。独立窗口与后台调用保留。
- 验收：左右边界不重叠、输入可用；切签/折叠/重开/旋转保持页面实例；更多不被网页遮住；Web 和 Android 分别验证。

## Acceptance
- Landscape screenshot: no empty panel margins; chat and panel occupy the full width.
- Portrait screenshot: chat is unchanged and no right margin is applied.
- `pnpm test -- workspace-floating-panel.test.mjs`
- `pnpm typecheck`
