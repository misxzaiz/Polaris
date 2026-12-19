# 插件自定义命令契约（chat-commands）

> 对话输入框命令系统（`chat-commands` 插件）允许任意插件往 `/` 命令面板登记自定义命令。
> 通道常量在 `plugins/sdk/index.ts`（`CHANNEL_CHAT_COMMANDS` / `CHANNEL_CHAT_COMMANDS_EVENT`），
> 构建/单测双门禁禁裸写字面量。

## 登记（插件 setup 内三行）

```ts
import { CHANNEL_CHAT_COMMANDS, CHANNEL_CHAT_COMMANDS_EVENT, type ChatCommandContribution } from '@sdk';

const cmd: ChatCommandContribution = {
  id: 'myplugin.review',          // 全局唯一，建议 '<pluginId>.<name>'
  title: '/review',               // 列表显示名
  hint: '对当前文件发起 review',   // 副文本
  group: '插件',                  // 分组（缺省「插件」）
  keywords: ['审查', 'review'],    // 额外匹配词（中文别名）
  kind: 'action',
  run: (arg) => { /* ... */ },
};

const w = window as unknown as Record<string, unknown>;
const reg = w[CHANNEL_CHAT_COMMANDS] as Map<string, ChatCommandContribution> | undefined
  ?? (w[CHANNEL_CHAT_COMMANDS] = new Map());
reg.set(cmd.id, cmd);
window.dispatchEvent(new CustomEvent(CHANNEL_CHAT_COMMANDS_EVENT));
```

注销：`reg.delete(id)` 后派发同一事件。重复登记同 id = 覆盖。

## 三种 kind（命令只是命令，各有各的执行语义）

| kind | 选中后行为 | 附加字段 |
|---|---|---|
| `insert` | 把命令 token 带入输入框，用户继续补参数后自行发送（如 `/goal `、技能名） | `token`（缺省用 title） |
| `text` | 把 `template` 展开文本插入输入框；`{{var}}` 变量先弹表单补全；`{{date}}/{{time}}/{{weekday}}/{{timeOfDay}}` 为自动变量免填 | `template` |
| `action` | 立即执行 `run(arg)`，不碰输入框（切面板/开关/发事件皆可） | `run` |

## 用户侧触发

输入框敲 `/` → 浮窗（↑↓/Enter/Esc，IME 安全）；继续输入按 title/keywords 过滤；
最近使用自动置顶。带二级补全的内建命令：`/面板` `/会话` `/文件` `/mcp` `/提示词`。

## /goal 命令族（内建）

- 发送 `/goal <目标>` → 前端旁听 user.prompt 登记（kv：namespace `chat-commands`，key `goal.<sessionId>`）并 toast 确认；AI 侧经 `session_goal` 工具协议（描述即约定）读到目标后立即实施——**零自动监督**（goal-keeper v3/v4 教训：不弹检查卡、不无人值守）。
- `/goal` 查看、`/goal-done` 完成、`/goal-abandon`（或 `/goal-clear`）放弃；面板内也有对应动作条目。
