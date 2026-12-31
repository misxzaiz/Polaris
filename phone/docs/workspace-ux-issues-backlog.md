# 横屏工作区体验问题清单（12.8.1 历史记录）

## 12.8.3 复核与实施入口

后续实施以 [Phone 体验修复与升级实施计划](phone-experience-repair-plan.md) 为准。下表按 `48b73e22` 的源码对照，不代表新一轮真机验收已通过。下方保留 12.8.1 的原始反馈、代码片段和验证记录，不直接作为当前待办。

| 原条目 | 12.8.3 现状 | 后续处理 |
|---|---|---|
| 1 浏览器两套体验 | 已有 `BrowserPane` 常驻地址栏和原生视口；首次竖屏链接及后台调用仍有独立路径。 | 1C、2D：保护前台网页，统一前台入口，不再新建浏览器组件。 |
| 2、3 悬浮尺寸 | 独立浏览器已增大默认尺寸并记忆几何；通用工作区挂载后按视口调整，旧初始值不代表实际尺寸。 | 2B：测量可用空间，区分键盘临时限制与用户偏好。 |
| 4、5 面板中心与设置 | 横屏选工具已可直达右栏；竖屏普通工具仍进面板详情，顶栏与抽屉的设置路径仍不同。 | 2A、2C：工作台只选工具，设置共享子页导航。 |
| 6、7 标题栏与页签 | 已改为图标、更多菜单和激活下划线；关闭页签在菜单中，旧的 18px 小叉描述不再适用。 | 保留已改交互，复测窄屏、触控热区和大字号。 |
| 8、9、10 分栏与空态 | 浏览器已单独取消内边距，普通工具仍有留白。最后一签关闭后隐藏工作区符合现有语义；设置已有独立标题。 | 第 2 批：统一内容区和再打开入口，不增加关闭确认。 |
| 11、12 悬浮球与避让 | 快捷双球默认关闭，但用户开启后仍可能与独立折叠入口并存；浮窗边界仍有固定 116px 避让。 | 0C、2B、2E：收纳应用内入口，按实际输入区和安全区避让，实测触摸归属。 |

## 以下为 12.8.1 原始记录

> 状态：**历史待办，部分已被后续版本处理**
> 记录时间：2026-12-31
> 背景：v12.8.1 已发布（phone-v12.8.1），横屏左右分栏**功能层**已修复可用（几何/旋转/保活经实机断言验证，见文末验证记录）。但用户实际使用后反馈**体验感不好**，本文档汇总全部已知体验问题，供后续 AI 接手。
> 相关 spec：`phone/docs/workspace-split-and-tabs-spec.md`
> 相关实现：`phone/src/app/FloatingWorkspaceHost.tsx`（工作区宿主）、`phone/src/app/ChatScreen.tsx`（分栏布局）、`phone/src/app/controller.ts`（workspacePanel 状态机）

## 用户原话（诉求锚点）

来自 2026-12-31 会话，用户对 v12.8.0 版本的反馈（部分已被 v12.8.1 修复，但**观感类问题全部仍在**）：

1. "ai 对话输入框应该归属左边面板" —— ✅ 已修复
2. "右边 ai 对话打开的面板，怎么在中间啊，很奇怪" —— ✅ 已修复
3. "交互 ui 看着都很奇怪" —— ❌ **未处理**，观感问题清单见下
4. "内置浏览器一个是功能面板一个是真的浏览器，我想要支持真的浏览器也可以作为一个面板" —— ❌ **部分未处理**
5. "还有很多很多问题" —— 本文尽力枚举

---

## P1 体验问题（功能形态层）

### 1. 轻浏览器仍是"两套体验"，不是"真浏览器面板"

**位置**：`phone/src/app/panels/PanelContent.tsx:672-673`

```tsx
{panelId === 'browser' && !webBrowserVisible && <LazyBrowserPanel />}
{panelId === 'browser' && webBrowserVisible && <LazyWebBrowserDock />}
```

**现状**：右栏 browser 页签的内容由全局 `webBrowser.visible && url` 状态决定——首次打开显示"网址输入 + B 站快捷站点"启动页（`LazyBrowserPanel`），输网址后才切换成真网页（`LazyWebBrowserDock`）。两者是两个完全不同的组件，视觉与交互不连续。

**用户想要**：右栏本身就是一个浏览器面板——顶部轻量工具栏（地址栏 / 返回 / 前进 / 刷新 / 页签数），下面是网页本体。空态（没有打开任何网页时）也应显示地址栏，而不是换成另一张"启动页"。

**建议方向**：合并 `BrowserPanel` 与 `WebBrowserDock` 为单一 `BrowserPane` 组件：工具栏常驻 + 内容区按 `webBrowser.url` 有无显示网页或空态提示。注意 `WebBrowserDock` 还有 floating/top/full 三模式与悬浮球逻辑（`phone/src/app/panels/BrowserPanel.tsx:63` 起），面板化时这些模式仅保留悬浮球入口，其余由工作区宿主承载。

### 2. 悬浮窗默认尺寸太小，横屏尤其明显

**位置**：`phone/src/app/FloatingWorkspaceHost.tsx:70-73`

```ts
return { w: Math.min(352, b.width - 16), h: Math.min(430, b.height - 176) };
```

**现状**：默认 352×430。横屏 844×390 下高度被钳到 ~214px，面板内容只剩两三行；竖屏下 430px 也只占屏高一半。用户每次都要手动拖拽缩放。

**建议**：按方向给默认值——横屏默认 70% 宽 × 80% 高；竖屏 92% 宽 × 60% 高。或记住用户上次尺寸（localStorage，参照 `ORB_POS_KEY` 的做法）。

### 3. WebBrowserDock 悬浮窗默认只有 258px 宽

**位置**：`phone/src/app/panels/BrowserPanel.tsx:68,73`

```ts
const defW = Math.min(258, Math.round(b.width * 0.68));
```

**现状**：竖屏 390px 屏上浏览器悬浮窗默认 258px 宽、16:9 高（约 200px），看网页/视频极小。这是旧"画中画"定位遗留的尺寸，现在用户预期它是"真浏览器"，默认尺寸应大幅提高（如 92% 宽）。

### 4. 工作台面板中心（Sheet）与右栏工作区双宿主并存，入口混乱

**现状**（v12.8.1 后的实际交互路径）：
- 竖屏：顶栏「工作台面板」→ 全屏 Sheet 面板中心 → 点工具卡片 → 详情页 → 点「悬浮」→ 悬浮工作区。**4 步**才能见到工具本体。
- 横屏：顶栏「工作台面板」→ Sheet → 点卡片 → 点「悬浮」→ 右栏。同样繁琐，且 Sheet 在横屏是全屏遮盖，与"左右分栏"心智冲突。

**建议**：横屏下 Sheet 应改为"面板选择器"形态（左滑或紧凑网格弹层，点击即直接进右栏，不进详情页）；竖屏保留 Sheet 但卡片点击直接尝试打开工具本体而非详情页（详情可通过长按/右键进入）。

### 5. 顶栏图标点击行为的方向性分支对用户不可预期

**位置**：`phone/src/app/ChatScreen.tsx:619-647`

**现状**：横屏点「设置」→ 右栏设置页签；竖屏点「设置」→ 全屏设置页。同一图标两个形态，用户旋转后找不到"刚才的设置去哪了"。

**建议**：设置统一进右栏工作区页签（竖屏时右栏退化为悬浮窗承载，复用现有旋转对账 `alignWorkspacePanelToOrientation`），保留全屏设置页仅作为悬浮窗内「全屏」按钮的目标。

---

## P2 观感问题（UI/UX 层）

### 6. 工作区标题栏文字按钮堆叠

**位置**：`phone/src/app/FloatingWorkspaceHost.tsx:321-342`

**现状**：36px 高的标题栏里，页签条 + 「折叠」「右侧栏/悬浮」「全屏」「×」四个**文字按钮**并排。中文按钮占宽大，3 个以上页签时页签条被挤到只剩不到一半宽度，且文字按钮无图标无 hover 提示，观感像调试界面。

**建议**：全部改 IconButton + aria-label + title（图标：折叠=chevron-down、切宿主=layout-panel-left、全屏=maximize、关闭=x）。仓内已有 `IconButton` 组件（`phone/src/app/ui.tsx`），图标库有 lucide 风格名。

### 7. 页签样式过密、缺层级

**位置**：`phone/src/styles.css:6147-6160`（`.pp-workspace-tab`：max-width 96px、font-size 11.5px、padding 4px 6px）

**现状**：页签间距 3px、字号 11.5px，4 个字以上的面板名（"轻浏览器""记忆中心"）被截断成省略号；关闭小叉 18px 命中区在移动端偏小（触控最低 24px）；激活态只有边框+底色微调，扫视时不够醒目。

**建议**：页签高度提到 30px+、关闭叉热区 24px、激活态加下划线或主题色描边、超长标题收进"更多"而非截断。

### 8. 右栏与左栏视觉不连贯

**位置**：`phone/src/styles.css:6203-6210`（`.pp-workspace-panel.is-right`）

**现状**：右栏内容区 `.pp-workspace-page` 有 8px padding + `surface-2` 底色，与左侧对话流（无 padding、`bg` 底色）拼接处形成明显色带；分栏边界只有 1px border，拖比例的把手 hover 才可见。

**建议**：右栏内容区底色与左栏一致（`--bg`），面板内部自带留白；分栏把手常显 4px 圆条（已有 `::after`，把 `background: var(--border)` 改为更明显的过渡色）。

### 9. 空态右栏缺引导

**现状**：右栏关闭后再次"打开"时若页签栈为空（用户全关了页签），宿主直接消失。复核结论：`closeWorkspacePanelTab` 在关闭最后一签时已正确置 `open=false`（`phone/src/app/controller.ts:6487`），此路径无 bug；但**用户把右栏所有页签逐个关掉**这个动作本身没有任何确认或"再开一个"引导，直接整栏消失，用户会困惑"刚才的栏怎么没了"。

---

## P3 小项（顺手修）

10. `panelTitle`（`FloatingWorkspaceHost.tsx:51-57`）对 settings 页签显示「设置」、对插件取插件名，但内置面板用 `shortTitle`——页签条出现「工具」（settings 的 fallback）这种含糊命名，应给 settings 单独 icon 或前缀。
11. 悬浮球折叠后 2.5s 自动半隐（`ORB_TUCK_MS`），贴边只露 35%——与 FloatingInteractiveHost/轻浏览器三个球若同时存在（三个不同悬浮系统），右缘会出现**三个球叠罗汉**，互相遮挡入口。需要统一悬浮球管理或互斥策略。
12. `screenBounds()` 用 `.pp-screen` 的 rect，但悬浮工作区拖拽边界用 `b.bottom - size.h - 116`（`FloatingWorkspaceHost.tsx:157`）——116px 是硬编码的"底栏避让"，多窗/收起键盘/竖屏安全区变化时会算错，出现面板被输入法压住或悬空过多。

---

## 已修复项（v12.8.1，供上下文参考，勿重复处理）

- ✅ 输入框归属左栏（Composer 移入 `pp-workspace-main`）
- ✅ 横屏默认 right 模式 + 旋转对账（`alignWorkspacePanelToOrientation`）
- ✅ 恢复 FloatingInteractiveHost / 竖屏 WebBrowserDock 宿主
- ✅ 默认分栏比例 38%
- ✅ 折叠/关闭/旋转全链路面板保活（iframe 实例不卸载）

## 实机验证配方（接手者复测用）

Dev server：`cd phone && pnpm dev`（5180 端口）。用 ego-browser + CDP 模拟旋转：

```js
await page.cdp("Emulation.setDeviceMetricsOverride", { width: 844, height: 390, deviceScaleFactor: 1, mobile: true }); // 横屏
await page.cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }); // 竖屏
```

几何断言要点：`.pp-composer-wrap` 须在 `.pp-workspace-main` 的水平范围内（`main.contains(composer)` 且 `composer.right <= main.right+1`）；右栏 `panel.x >= main.right-2`；旋转后 iframe 仍存活（`activePage.querySelector('iframe')` 非 null）。注意 ego-browser 每轮脚本独立，CDP override 不跨轮，需每轮重设。

测试：`cd phone && pnpm typecheck && pnpm test`（当前 395/395）。
