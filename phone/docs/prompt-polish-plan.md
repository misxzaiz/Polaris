# phone 提示词润色（草稿润色）方案

> 状态：已定案，MVP 实施中
> 关联：桌面端 `desktop/src/services/promptOptimizeService.ts` + `desktop/docs/prompt-optimize-enhance-prd.md`
> 落点：会话设置面板第三个「提示词」tab（唯一入口）

## 1. 目标

把桌面端已有的「提示词润色」能力移植到 phone：把输入框草稿交给大模型重写，使其更清晰、具体、结构化，同时严格保留原意图、语言与特殊标记（`@路径`、`/斜杠命令`、代码块、文件/URL）。产出的文本在面板内预览、可编辑，由用户确认后回填输入框。

phone 是独立 subtree（v12.0.0），不复用桌面端的会话基建（静默会话 / 版本栈 / kernel 流式订阅）。本方案复用 phone 已有的「一次性 LLM 调用」通道——与翻译功能同构。

## 2. 为什么不用插件形态（AGENTS.md 治理要求）

全局「新功能默认插件形态」针对桌面主仓的 cap 总线插件体系。phone 的润色**必须读取 Composer 组件私有草稿 state 并经 `fillComposer` 回填输入框**，而沙箱插件只暴露受限宿主接口、无草稿读写通道，做不到这条闭环。与翻译、快捷短语等同类文本变换能力一致，属于既有核心模式的延续，故在核心内实现。

## 3. 架构与数据流

```
Composer 私有 state: text
  └─ prop draftText ──> SessionSettingsSheet (prompt tab)
                          ├─ 选方向（结构化/精炼/扩写/发散）
                          ├─ app.polishText({text, direction})  →  pluginAiComplete → stripThinkingTags
                          ├─ 面板内预览（可编辑） + 撤销回原文
                          └─ 回填：先 app.closeSessionSettings() 再 app.fillComposer(result)
                                    └─ compose-fill 事件 → Composer.onFill → setText + sessionStorage + focus + 光标到行尾
```

**所有者与写入路径**：草稿的唯一所有者是 Composer 的 `text` state（+ sessionStorage 镜像）；回填只有一条写入路径 `fillComposer`，不新增 store 或事件。润色期间草稿不被自动覆盖（面板为遮罩层，输入不可编辑），用户点「回填」才写入。

## 4. 接口定义

### 4.1 核心纯函数 `phone/src/core/promptPolish.ts`

```ts
export type PolishDirection = 'structured' | 'convergent' | 'divergent' | 'elaborate';

export interface PolishDeps {
  aiComplete: (prompt: string, system: string, maxTokens?: number) => Promise<string>;
}

export interface PolishParams {
  text: string;
  direction?: PolishDirection;   // 缺省 structured
}

export const POLISH_DIRECTIONS: ReadonlyArray<{ id: PolishDirection; label: string }>;

export async function runPolish(deps: PolishDeps, params: PolishParams): Promise<string>;
```

- 移植桌面端 `PROMPT_OPTIMIZE_SYSTEM_PROMPT`（基础约束）+ `DIRECTION_INSTRUCTIONS`（四方向指令，去掉 custom/深度模式）。
- user message 用 instruction prefix + `<original_prompt>` 包裹草稿（对齐桌面端 `executeSingleRound`）。
- 空文本或 `/` 开头草稿：调用方禁用，核心层也做防御性拒绝。
- 结果用 `stripThinkingTags()` 清洗推理块；空结果抛错。
- `maxTokens` 2048（与翻译一致）。

### 4.2 controller

```ts
async polishText(req: { text: string; direction?: PolishDirection }): Promise<string>;
```

薄封装 `pluginAiComplete({ prompt, system, maxTokens: 2048, modelRef })`，`modelRef` 跟随当前会话模型（传 null 走全局默认）。`app` 是 `AppController` 实例，方法直接挂类上即暴露给组件，无需改 API 清单。

### 4.3 面板

`SessionSettingsSheet` 新增 `draftText: string` prop（现仅收 `onClose`），由 `Composer.tsx:887` 传 `text`。

## 5. 实现约束（源码核对结论）

| # | 约束 | 位置 | 处理 |
|---|---|---|---|
| 1 | 工具栏为 6 键硬约束（聊天室 4 键、360dp 不挤压），不新增第 7 个按钮 | `Composer.tsx:809` / `styles.css:2465` | 唯一入口为会话设置 tab，工具栏不动 |
| 2 | tab 双层类型：controller `SessionSettingsTab` 含 prompt，但组件内部 `ActiveTab='model'\|'session'` 且 `:63` 兜底会把 prompt 降级成 session，`:157` 渲染数组仅两项 | `SessionSettingsSheet.tsx:22/63/157` | 三处同步改：类型加 prompt、兜底改为白名单判定、渲染数组加第三项 |
| 3 | Sheet 遮罩挡 focus，回填须先关面板 | `ui.tsx:169` / `controller.ts:4450` | 回填顺序：先 `closeSessionSettings()` 再 `fillComposer()` |
| 4 | `/` 开头草稿触发 SlashMenu | `Composer.tsx:618` | 润色按钮在草稿空或 `/` 开头时禁用 |

## 6. 验收标准

- [ ] 会话设置面板出现第三个「提示词」tab，可正常切换、不失焦降级。
- [ ] 草稿为空或以 `/` 开头时，润色按钮禁用。
- [ ] 选方向后点润色，面板内显示结果（可编辑）；失败有明确 toast。
- [ ] 「撤销回原文」恢复草稿快照；「回填输入框」后草稿更新、面板关闭、光标到行尾。
- [ ] 附件不受影响（润色只处理文本，fillComposer 只覆盖文字）。
- [ ] 聊天室 adapter 场景不渲染本面板，本次不覆盖。
- [ ] `pnpm typecheck` 通过；`pnpm test` 无新增失败。

## 7. 明确不做（MVP 边界）

深度模式（读项目上下文，手机端链路长收益低）、自定义方向——保留接口，后续按需增补。

---

## 8. 改造增强（v12.0.2 后，四项评估后落地 3 项）

四项能力评估结论（见项目日志 2026-12-21）：结合项目润色（深度模式）因手机经电脑伴生读文件链路长、收益低，**明确不做**；其余三项落地。

### 8.1 原文快照可编辑
- 现状：`SessionSettingsSheet` 原文快照是只读 `<div>`，润色基线恒为 prop `draftText`。
- 改造：快照改 `<textarea>` + `polishSource` state（初值 = draftText）；润色输入源改 `polishSource`；新增「重置为输入框草稿」入口；「撤销回原文」改为撤销到编辑后的快照。

### 8.2 多轮优化 + 版本栈
- 桌面端 `runPromptOptimize` 链式静默会话 1~5 轮，上一轮结果作下一轮输入，版本栈 undo/redo。
- phone 简化实现：`polishText()` 是纯 async 一次性调用，直接在面板内串行 `await` 循环 N 轮（上一轮结果喂下一轮），无需静默会话；版本栈用 `history: string[] + cursor` 自建，撤销/重做即游标移动。轮次 1~5 可选，默认 1；整体 loading 与失败中断；清空/回填基于当前游标版本。

### 8.3 润色专用模型配置
- 桌面端三级选择（引擎+供应商 Profile+模型）；phone 底层 `pluginAiComplete.modelRef` 已支持，`settings.ts` 的 translate/followup 已有 `providerId/modelId` 现成模式。
- 改造：新增 `PolishConfig { providerId, modelId, iterations, direction }` 子配置（仿 FollowupConfig），纳入 `Settings` / `DEFAULT_SETTINGS` / `normalizeSettings`；`polishText` 接受可选 `modelRef` 传给 `pluginAiComplete`；prompt tab 加供应商+模型下拉（复刻 `ChatRoomConfigSheet` 的 `modelChoices` / `refToVal` / `valToRef`），「跟随当前默认模型」= 留空。

### 8.4 验收（改造）
- [ ] 原文快照可编辑，润色以编辑后文本为输入；「重置为输入框草稿」恢复 prop 值。
- [ ] 选 N 轮后逐轮串行润色，进度可见；失败中断并保留已完成版本。
- [ ] 版本栈撤销/重做在历史版本间正确移动；回填/清空作用于当前游标版本。
- [ ] 选专用模型后润色走该模型；留空跟随当前会话模型。
- [ ] 配置持久化（localStorage）重载后保留；`typecheck` + `test` 通过。
