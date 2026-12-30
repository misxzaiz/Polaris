# Computer Companion v0.3

## 目标

在 `phone/computer/companion.mjs` 上原地扩展，继续默认监听 `7797`，完整保留既有 token、限流、一次性配对、能力开关、路径沙箱与全部 v0.2 API。

## 兼容原则

- 不改默认端口、默认 host、token 存储、`/api/pair` 与既有 API。
- `ping.caps` 只新增字段，不改变旧字段语义。
- 新增能力默认开启，但只暴露只读 Codex 线程与本地 Web 控制台；不新增任意命令执行面。

## 新增接口

- `GET /api/codex/threads`：读取 `session_index.jsonl`，返回最近线程列表。
- `GET /`：本地控制台页面；同源 fetch 复用 Bearer token。
- `GET /api/operations?limit=`：返回最近操作记录。
- `GET /api/events`：SSE 推送操作记录；连接建立时按 `Last-Event-ID` 回放后续记录。

## 操作记录

新增 append-only `~/.polaris-phone/companion-operations.jsonl`：

- `at` / `actor` / `source`
- `provider` / `action`
- `risk`
- `request`
- `result`
- `durationMs`
- `correlationId`

目前先记录 Codex 线程读取；后续版本在对应 API 内补充命令执行、文件读写、任务操作与 GUI 操作，避免一次性扩大记录范围。

## 权限

- Codex 线程读取是只读低风险，继续要求现有 Bearer token。
- v0.3 不新增审批状态机；敏感操作仍由 Phone 端既有确认策略处理。
- 控制台只作为可视化，不提供额外权限绕过。

## 验收

1. 旧 companion 测试全部通过，默认端口仍是 `7797`。
2. 无 token 请求 `GET /api/codex/threads` 返回 401。
3. 有 token 请求返回线程列表，且写入操作记录。
4. `GET /` 返回控制台页面。
5. `GET /api/events` 收到 JSONL 操作记录事件。
