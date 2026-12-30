# AI 调用追踪方案

## 目标

一轮助手回复可能包含多次模型调用（工具循环、自动续写、无工具收尾、上下文压缩）。本方案为每次模型调用保留原始请求与 SSE 响应，并提供消息级与会话级可视化。

## 所有者与边界

- Provider：记录 URL、请求体原文、HTTP 状态、SSE 原始事件、归一化 `ChatResult`；不记录任何请求头值。
- `runAgentLoop()`：记录每次模型调用的 step/kind、模型返回 tool_calls、工具执行结果和循环终态。
- Controller：把摘要写入助手消息，把原始详情写入 IndexedDB `ai_traces`。
- UI：消息操作入口查看单条；会话设置入口查看当前会话全部调用。

## 数据

- `Msg.aiTrace`：轻量摘要，跟随会话备份。
- `AiCallTraceDoc`：原样请求/响应详情，IndexedDB v5 新 store，按 `messageId + '\n' + callId` 主键。
- 默认开启 `basic`；异常时保留 raw；raw 内容按条数和大小滚动淘汰。

## 隐私

不记录 API Key、Authorization、自定义请求头值、base64 图片和截图。导出前提示可能包含对话原文。

## 验收

- 能看到一轮回复中的每次模型调用。
- 能查看请求体、SSE 原始事件、归一化结果和工具执行结果。
- 能区分模型未发 tool_calls、参数解析失败、工具失败、流中断、长度截断。
- 单条消息和当前会话都有入口。
