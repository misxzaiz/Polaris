# phone 多窗口对话（原生吸附轮播重构版）Spec

> 状态：已实施（v12.3 重构）
> 对标：桌面端 `MultiSessionGrid` + `SessionCell` + `viewStore.multiSessionIds`

## 一、设计原则（解决 v12.2 的六大痛点）

1. **顺序固定不乱跳**：`windowedSessionIds: string[]` 自身为唯一有序列表，渲染与手势严格按此数组顺序，发消息/收回复更新 `updatedAt` **绝不重排窗口**。
2. **所有窗口统一组件、零卸载零变形**：顶层 `memo` 组件 `SessionWindowCell` 统一承载激活与非激活窗口；激活态仅通过边框与顶栏色调高亮区分，所有窗口（含激活窗）均有 `×` 关闭、前置与流式停止钮。
3. **单一消息权威 + 首次贴底**：`messagesBySession[sid]` 统一存放所有已打开窗口与当前激活会话的完整消息（`state.messages` 为兼容同引用镜像）；所有写路径统一走 `setSessionMessages`；启动并发预加载；`useLayoutEffect` 在首次加载非空消息时同步贴底，杜绝"停在顶部显得缺内容"。
4. **原生 `scroll-snap` 零抢手**：容器使用 `scroll-snap-type: x mandatory` + `scroll-snap-stop: always`，配合 `userTouchingRef / programScrollUntilRef / skipNextAlignForRef` 双向同步状态机，用户手势划停后不反手强拽；点旁边窗口顶栏平滑切换，消息区自由阅读不抢手。
5. **历史对话与新对话永不被吞**：打开任意历史对话自动追加至窗口末尾（达上限 8 自动淘汰最早的非激活/非流式/非置顶窗口）；点「+ 新对话」在末尾呈现临时虚拟草稿格，发首条消息原地转正，未发划走自动消失。
6. **全入口一致**：抽屉（Drawer）与绿球（FloatingOrbs）均展示 `▦` 标记并提供多窗口开关。

## 二、状态与动作（`controller.ts`）

- `AppState.windowedSessionIds: string[]`：有序数组，上限 `MAX_WINDOWED_SESSIONS = 8`，持久化到 `kv` 键 `polaris-phone.windowed-sessions`。
- `AppState.messagesBySession: Record<string, Msg[]>`：单一消息权威缓存，离开窗口且非激活时自动 `pruneMessageCache` 回收。
- `selectSession(id)`：加载会话并确保纳入 `windowedSessionIds`（已在原位不动，不在则追加末尾，超上限淘汰最早非激活/非流式/非置顶项）。
- `moveWindowToFront(id)`：一键前置到 `windowedSessionIds[0]`；`togglePinSession` 置顶时若在窗口内同步联动前置。
- `closeWindowedSession(id)`：移出窗口并清缓存（不删会话、不断流式）；若关闭激活窗，自动切到相邻窗（优先右侧，无右则左侧，关空进新对话空态）。
- `toggleWindowedSession(id)`：抽屉/绿球开关，移出复用关窗逻辑，加入超上限 toast 提示。
- `regenerate(sid?)`：支持按窗口 `sid` 重新生成。

## 三、UI 与交互规范

| 文件 | 职责 |
|---|---|
| `src/app/SessionWindowCell.tsx` | 顶层 `memo` 统一窗口格：单窗口 `standalone=true` 零外框退化；多窗口统一 36px 紧凑顶栏（呼吸点/置顶标/标题/停/前置/`×`）+ 独立消息流与跟滚 + 审批直达条 |
| `src/app/ChatScreen.tsx` | 按 `windowedSessionIds` 固定顺序渲染、末尾虚拟草稿格 `__draft__`、`scrollend` + 160ms 防抖双向同步状态机 |
| `src/app/MessageItem.tsx` / `FollowupChips.tsx` | 接受可选 `sessionId` prop，隔离多窗口内编辑/删除/分叉/朗读/追问操作 |
| `src/app/useSessionSwipe.ts` | 多窗口下严格按 `windowedSessionIds` 固定顺序导航 |
| `src/app/FloatingOrbs.tsx` / `Drawer.tsx` | 统一展示 `▦` 标记与多窗口开关 |
| `src/styles.css` | `.pp-pager` 原生 `scroll-snap` + 隐藏滚动条 + 统一 `.pp-win-shell` 样式 |
