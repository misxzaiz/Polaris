# Polaris Phone 工作区分栏与面板页签原型规格

> 状态：已实施（通用悬浮工作区第一阶段）
> 范围：`phone/` 横屏工作区、悬浮面板页签、AI 视觉与操作目标选择、桌面端交互样式复用
> 原型：`phone/docs/prototypes/workspace-split-tabs-prototype.html`

## 1. 目标

1. 横屏时提供应用内左右分栏：左侧主对话，右侧承载轻浏览器、终端、地图、插件等工具面板；比例可拖动并持久化。
2. 悬浮功能区提供页签式面板栈：切换页签只隐藏显示层，不销毁实例；关闭悬浮球后重新打开恢复页面与滚动状态。
3. AI 屏幕理解与操作支持明确目标选择：`workspace.left`、`workspace.right`、浏览器页签、终端会话、电脑伴生 GUI、手机其他应用。
4. 手机竖屏、手机横屏、桌面端共享同一工作区状态模型，只切换布局形态，不重建业务状态。

## 2. 核心状态模型

```ts
type WorkspaceLayout =
  | { kind: 'portrait'; primary: PaneId; sidePanelOpen: boolean }
  | { kind: 'landscape'; left: PaneId; right: PaneId | null; splitRatio: number }
  | { kind: 'desktop'; left: PaneId; right: PaneId | null; splitRatio: number };

interface WorkspaceState {
  layout: WorkspaceLayout;
  panes: Record<PaneId, PaneState>;
  floatingStack: FloatingTab[];
  activeFloatingTabId: string | null;
  sidePanelOpen: boolean;
}

interface FloatingTab {
  id: string;
  panelId: 'browser' | 'terminal' | 'map' | `plugin:${string}`;
  title: string;
  snapshot?: Record<string, unknown>;
  keepAlive: boolean;
}
```

### 所有权

- `AppController` 是工作区状态唯一写者。
- React 只按状态渲染，不直接修改分栏比例、活跃页签或面板实例。
- 原生 `BrowserEngine` / 终端引擎保留实例；Web 端 iframe / 插件面板隐藏时设置 `display: none`，禁止卸载重建。
- 状态持久化沿用现有 `kv`，建议键：`polaris-phone.workspace-state.v1`。

## 3. 布局与交互

### 3.1 横屏分栏

- 左侧固定主对话流，右侧为工具面板。
- 分栏比例范围 30%–70%，拖动把手实时更新，保存节流 300ms。
- 右侧可为空；空态提供常用面板入口。
- 侧栏支持“停靠 / 悬浮 / 全屏”三态切换。

### 3.2 竖屏侧板

- 竖屏不使用同屏双栏或上下堆叠：主对话占据全屏，工具面板从右侧边缘滑出。
- 侧板宽度建议 82%–88%，保留左侧可点击的对话边缘，用于关闭侧板回到 AI 对话。
- 侧板打开时仍显示同一页签栈；关闭只执行 `sidePanelOpen = false`，不销毁面板实例。
- 打开入口包括右侧边缘把手和悬浮球；重新打开恢复最后活跃页签、滚动位置与面板内部状态。
- 需要沉浸阅读时支持侧板全屏，但退出全屏仍回到侧板态，而不是重置工作区。

### 3.3 悬浮页签

- 悬浮面板顶部为页签条，支持横向滚动、长按拖动排序、关闭单页签。
- 页签切换只修改 `activeFloatingTabId`，不改变栈内其他面板。
- 折叠为悬浮球时全部面板继续保活；重新展开显示最后活跃页签。
- 后台面板有状态时显示轻量角标，例如浏览器页签数、终端运行任务数。

### 3.4 AI 目标选择

- 工具层输出先带 `paneId` / `panelId` / `tabId`，再执行动作。
- 默认目标：右侧活跃面板；无右侧面板时为主对话。
- 目标选择器可显式锁定，避免连续操作期间被用户切换页签干扰。
- 浏览器优先复用 `browser_inspect` / `browser_act`；桌面 GUI 走电脑伴生 `screenshot` / `gui.act`；手机其他应用走现有自动化与虚拟副屏能力。

## 4. 状态时序

```text
用户切换页签
  → controller.setActiveFloatingTab(id)
  → 更新 activeFloatingTabId
  → React 仅隐藏旧面板、显示新面板
  → 原生 WebView / iframe 实例保持存活

用户折叠悬浮面板
  → controller.collapseFloatingStack()
  → 只隐藏宿主，不调用面板销毁
  → 展开时按 activeFloatingTabId 还原
```

```text
AI 操作指定目标
  → resolveTarget(paneId)
  → 校验面板存活 / 权限 / 能力
  → browser / terminal / plugin / desktop / phone adapter
  → 返回执行前后状态摘要与必要截图
```

## 5. 第一阶段实施边界

- 已新增 `AppState.workspacePanel`，作为通用工具工作区唯一状态源。
- 已新增 `FloatingWorkspaceHost`：承载 `PanelContent` 全量内置/插件面板，支持拖拽、缩放、全屏、多页签、折叠为可移动悬浮球。
- 第二阶段已支持同一工作区在 `floating`（可移动悬浮窗）与 `right`（固定右侧栏）之间无损切换；`workspaceRatio` 持久化 30%–70%。
- `AppearancePage` 提供默认宿主与右侧栏宽度设置。
- `app_state` 暴露 `workspace.right` 的打开、折叠、宿主、比例、页签与活跃面板。
- `app_act` 支持 `workspace.open / close / collapse / set_mode / set_ratio / select`。
- 系统提示词注入当前 `workspace.left/right` 目标，避免 AI 误操作主对话区。
- `PanelHub` 单面板视图提供「悬浮」入口，用户可把任意工作台面板转为悬浮工作区。
- 关闭/折叠仅更新显示状态，不卸载面板；页签栈保留，重新打开恢复最后活跃页签。
- 横屏/桌面端的系统级左右分栏已实施：`ChatScreen` 的 `pp-workspace-split` 在横屏 right 模式下渲染为真 flex 左右分栏（左=对话流+输入框，右=工具面板宿主），不再覆盖或挤压对话流。
- 横屏打开工作区面板（`openWorkspacePanel`）默认进入 right 模式；竖屏沿用用户宿主设置（默认悬浮窗）。旋转对账：竖→横自动升级为右栏，横→竖自动退回悬浮（`alignWorkspacePanelToOrientation`，幂等）。
- 右栏默认宽度比例 38%（30%–70% 可拖，`workspaceRatio` 持久化）。

## 6. 验收标准

1. 横屏原型中左右分栏可拖动，主对话与右侧面板均可见可交互。
2. 页签切换、折叠、重开后，右侧面板滚动位置与页签状态保持不变。
3. AI 目标选择器能区分左侧对话、右侧面板、浏览器页签、终端、电脑屏幕。
4. 手机横屏与桌面浏览器均展示同一 workspace 状态的不同布局形态。
5. 原型无运行时错误；后续实现时 `cd phone && npm run typecheck`、`npm test` 全量通过。
