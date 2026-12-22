# phone 多窗口对话（轮播页）Spec

> 状态：已实施（v12.2.0）
> 来源：用户需求——phone 像桌面端窄屏模式那样同时摆多个 AI 对话：一格占 ~90% 宽、露出相邻格边缘、划一下切换；可选择哪些对话显示、支持关闭、历史对话默认不进窗口、位置调整复用置顶。

## 一、目标与边界

**做什么**：phone 对话主屏（ChatScreen）从「单会话全屏」升级为「横向轮播 pager」：

- 居中格 = 激活会话（完整消息流 + Composer 输入），非居中格 = 轻量预览格（标题 + 最近消息预览 + 状态点）。
- 格宽 `calc(100% - 28px)`，右缘露出下格边缘（复刻桌面窄屏 MultiSessionGrid 的「格子宽 ÷ 容器宽 ≈ 90%」效果）。
- 滚动像素对齐到格宽整数倍（对齐桌面 `scrollTo(index * cellWidth)` 做法，不用 CSS scroll-snap）。

**不做什么**：

- 不做 2 行网格（桌面 2 行模式不移植手机）。
- 非居中格不加载全量消息（`state.messages` 只存激活会话消息的既有数据模型不动）。
- chatroom / 聊天室形态不动。
- 不做悬浮小窗自由拖放（用户已确认位置调整结合置顶即可）。
- 顶栏 / 抽屉 / 绿球列表 / 待办提醒条（pp-attn-bar）等既有入口全部保留不动。

## 二、状态模型（唯一权威）

```
AppState.windowedSessionIds: string[]   // pager 中显示的会话 id 集合（不含顺序语义），上限 5
```

- **排序即位置**：pager 顺序 = 窗口集合内 `pinned 优先 → updatedAt 降序`（复用 `sessions.ts:191` 现有排序，位置调整 = 现有置顶操作，零新代码）。
- **持久化**：IndexedDB `kv` store，键 `polaris-phone.windowed-sessions`（JSON 数组）。启动时对账：剔除已删除/不存在的会话 id。
- **写路径唯一**：只有 `toggleWindowedSession` / `closeWindowedSession` / 新会话自动加入 / 对账剔除 四个写入点，全部走 controller，组件不直接改。

## 三、动作语义（controller 新增，只加不改既有 selectSession）

| 动作 | 语义 |
|---|---|
| `toggleWindowedSession(id)` | 开关某会话的窗口显示（Drawer 菜单项）。加入时若超上限 5，拒绝并提示。**不切换激活会话** |
| `closeWindowedSession(id)` | pager 格上的 × 关闭：仅移出集合，**不删会话、不断流式**；关的是居中格时自动滚到相邻格（优先右侧） |
| pager 滚动停格 | 调既有 `selectSession(id)` 切换激活会话（滚到哪格哪格激活，与桌面一致） |
| 新会话创建 | 自动加入窗口集合并滚过去 |
| 历史恢复 / 继续上次 | 只设激活会话，**不**加入窗口集合（有意偏离桌面行为，适配小屏） |
| 会话删除 | 对账时从集合剔除（复用既有 deleteSession 路径补一行） |

## 四、UI 落点

| 文件 | 改动 |
|---|---|
| `src/app/ChatScreen.tsx` | `pp-list-wrap` 外套 pager 横滚容器；居中格渲染现有完整消息流；非居中格渲染 `WindowCell`（新建轻量组件：标题 / 最近消息预览 / 流式转圈 / 等审批红点 / 关闭 × / 置顶标记） |
| `src/app/Composer.tsx` | 保持固定在 pager 外（不随格滚动）；滑切手势继续挂 Composer |
| `src/app/useSessionSwipe.ts` | 切换目标从 sessions 全表改为「窗口集合内相邻项」；无窗口集合时回退全表相邻（行为兜底） |
| `src/app/Drawer.tsx` | 会话项操作菜单加「窗口显示」开关项 |
| `src/app/styles.css` | `.pp-pager` / `.pp-pager-cell` / `.pp-win-cell` 样式 |

## 五、既有设施配合（已核实，无需改语义）

- 草稿 per-session 隔离（`Composer.tsx draftKey(sid)`）——翻页不丢草稿。
- 发送/排队/停止三态只看激活会话 `activeTurn`——天然跟随居中格。
- `turns` 按 sessionId 严格隔离——非居中格状态点直接订阅 `turns[sid]`。
- 审批卡 `respondApproval` 带 sessionId——非居中格迷你审批条可直达。
- 贴底跟滚只对居中格生效（非居中格无消息流）。
- 语音长按/录音时 `swipeBlocked` 屏蔽滑切——pager 手势同样被屏蔽。
- Android 返回键栈不涉及（pager 不是 overlay，不 pushState）。

## 六、边界情况

- 窗口集合为空/1 个：pager 退化为现状全屏单格，无感。
- 窗口中的会话被流式中关闭窗口：流式继续跑完（关闭只影响显示）。
- 集合只有居中格一个时点 ×：等价关闭全部窗口，回到空态/新会话。

## 七、验收

- typecheck + 全量 vitest（node --test）通过；新增 controller 窗口集合单测。
- 手动冒烟：开 3 个会话、第 2 个不开窗 → pager 只见 1/3；关居中格自动滚相邻；历史恢复不开窗；置顶改变格序；× 关闭不删会话。
