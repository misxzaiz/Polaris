# Polaris Link v1 — 三端配对与双向能力桥协议规范

> **状态**：已定稿并落地（v1.0，2026-12-22）  
> **适用端**：`desktop/`（`polaris-web` / Tauri 内嵌服务）、`lite/`（`companion-bridge` + `phone-agent`）、`phone/`（多主机客户端 + `phone-link-client`）

---

## 1. 协议分层与角色

| 通道 | 方向 | 传输方式 | 鉴权方式 |
|---|---|---|---|
| **配对握手** | Phone → Desktop / Lite / Companion | HTTP JSON | 一次性 6 位配对码（10min TTL、单次消费、IP 限速）→ 换发 64-hex 高熵 Link Bearer |
| **短效票据** | 客户端 → Desktop / Lite | `POST /api/link/ticket`（Desktop 复用 `POST /api/auth/ticket`） | `Authorization: Bearer <token>` → 换发 30s 一次性防重放 `ticket`（供 WS / SSE / 媒体使用，零 URL 长效 token） |
| **Phone 控制主机** | Phone → Desktop / Lite / Companion | HTTP JSON（兼容 Companion v0.2） | `Authorization: Bearer <token>` + 强制响应头 `X-Polaris-Companion: 0.2.0` |
| **主机 AI 调用手机** | Desktop / Lite AI → Phone（Phone 主动外连） | SSE + 35s 轮询兜底（Phone `LocalServer` 永远仅绑定 `127.0.0.1`） | Link Bearer + 手机端显式授权开关 `consent`（可随时撤销） |

---

## 2. 配对与设备管理端点

- `POST /api/link/pair-code`（需本机/已登录管理员鉴权）→ `{ ok: true, code: "123456", expiresIn: 600 }`
- `POST /api/link/pair`（免鉴权，限速防爆破）
  - 请求：`{ code: string, deviceName?: string, platform?: 'android' | 'ios' | 'web' | 'desktop' }`
  - 响应：`{ ok: true, deviceId: string, token: string, hostType: 'desktop' | 'lite' | 'companion', apiBase: '/api/companion' | '/api', info: HostInfo }`
- `POST /api/link/ticket`（需 Link Bearer 或管理员鉴权）
  - 请求：`{ scope?: 'ws' | 'sse' | 'file' | 'any' }`
  - 响应：`{ ticket: string, expiresIn: 30, scope: string }`
- `GET /api/link/devices` / `DELETE /api/link/devices/:id`（管理与吊销已配对设备；服务端磁盘仅存 `sha256(token)` 哈希，不落明文）。

---

## 3. Phone → 主机（Companion v0.2 兼容面）

Desktop 与 Lite 均在 `/api/companion/*` 暴露兼容路由，且所有响应附带 `X-Polaris-Companion: 0.2.0`：
- `GET /api/companion/ping` → `{ name, os, version, hostType, shell, caps, roots }`
- `GET /api/companion/context?cwd=...` → `{ cwd, shell, roots, docs }`
- `GET /api/companion/fs/list?path=...&depth=1..3`
- `GET /api/companion/fs/read?path=...&offset=&limit=&numbered=0|1`
- `POST /api/companion/fs/write`（原子写，路径强制落在授权根白名单内）
- `POST /api/companion/fs/edit`（精确替换 + `expectedMtimeMs` 乐观锁防并发覆盖）
- `POST /api/companion/exec`（带超时与输出截断）
- `POST /api/companion/git`（只读 `status`/`diff`/`log`/`branches`）

---

## 4. 主机 AI → Phone（反向外连信令面）

Desktop 挂载 `/api/phone-link/*`，Lite 沿用 `/api/phone/*`（同步放行 Link Bearer）：
- `GET .../hello` → `{ ok: true }`
- `POST .../consent` `{ deviceId, allow: boolean, name?, kind? }`
- `POST .../register` `{ deviceId, name, kind: 'phone', capabilities: string[] }`
- `GET .../poll?deviceId=...` → `{ deviceId, registered, serverTime, commands: Array<{ commandId, action, payload }> }`
- `POST .../result` `{ deviceId, commandId, ok, data, error? }`
- `POST .../command`（由主机 AI 工具调用）`{ deviceId?, action, payload, timeoutMs? }` → 挂起等待手机回传结果。

首批标准手机能力名：`phone_screenshot`、`phone_act`、`phone_notifications`、`phone_clipboard`、`phone_notify`。

---

## 5. DeepLink 安全规范

- 新版：`polaris-phone://computer?h=<host:port>&code=<6位一次性配对码>&type=<desktop|lite|companion>`
- 手机收到后自动调用 `POST /api/link/pair`（回退 `/api/pair`）换取持久 Link Bearer，杜绝二维码/DeepLink 明文暴露长效凭据。
